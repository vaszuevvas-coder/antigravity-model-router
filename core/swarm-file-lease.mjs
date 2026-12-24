/**
 * @file swarm-file-lease.mjs
 * @description Optimistic Concurrency Control (OCC) exclusive file leases for Swarm workers:
 * canonical absolute-path keying (safe for isolated workspace:"share" worktrees),
 * monotonic fence_token, TTL auto-eviction (avoiding short-lived hook-runner PID trap),
 * and SHA-1 drift detection against last read / last committed write.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix as posixPath, resolve, win32 as win32Path } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJsonSync, safeReadJsonSync, withFileLockSync } from './safe-json.mjs';
import { isPidAlive, resolveTunnelCacheDir, tryWinRealpathNative } from './cache-dir.mjs';
import { detectRemoteUncHost } from './security-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

export const DEFAULT_SWARM_LEASE_TTL_MS = 180_000;
const MAX_SWARM_LEASE_TTL_MS = 60 * 60 * 1000;
const MAX_ACTIVE_LEASES = 512;
const LEASE_LOCK_OPTIONS = Object.freeze({ maxWaitMs: 1200, staleLockMs: 4000 });
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_REL_RE = /^[A-Za-z]:(?![\\/])/;

const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

function getLeaseFilePath(cacheDir = '') {
  const explicit = typeof cacheDir === 'string' ? cacheDir.trim() : '';
  const dir = explicit ? resolve(explicit) : resolveTunnelCacheDir(PLUGIN_ROOT);
  return join(dir, 'swarm-file-leases.json');
}

function createInitialLeaseState() {
  return {
    version: 1,
    nextFenceToken: 0,
    leases: Object.create(null),
  };
}

function isUnsafeRawPath(raw) {
  if (!raw || UNSAFE_KEYS.has(raw) || /[\0\r\n]/.test(raw)) return true;
  if (/^[\\/]{2}/.test(raw) || detectRemoteUncHost(raw)) return true;
  if (WIN_DRIVE_REL_RE.test(raw)) return true;
  if (URI_SCHEME_RE.test(raw) && !WIN_DRIVE_ABS_RE.test(raw)) return true;
  return false;
}

function resolveSingleRealPath(p, platform) {
  if (platform === 'win32') {
    return tryWinRealpathNative(p, platform);
  }
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return p;
  }
}

function resolveRealPathWithAncestorFallback(resolvedAbsPath, platform) {
  if (platform !== process.platform) return resolvedAbsPath;
  if (existsSync(resolvedAbsPath)) {
    return resolveSingleRealPath(resolvedAbsPath, platform);
  }
  const tail = [];
  let cur = resolvedAbsPath;
  for (let depth = 0; depth < 64; depth++) {
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
    if (existsSync(cur)) {
      const realParent = resolveSingleRealPath(cur, platform);
      return join(realParent, ...tail);
    }
  }
  return resolvedAbsPath;
}

/**
 * Canonicalizes an absolute file path into a stable lease key.
 * Always resolves symlinks and Windows 8.3 short paths (including via existing ancestors for
 * not-yet-created files), lowercases on win32, and rejects empty, UNC, drive-relative, and
 * prototype-polluting inputs. Never keys by relative path so isolated worktrees stay independent.
 * @param {string} absPath
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
export function canonicalizeLeaseFileKey(absPath, platform = process.platform) {
  if (typeof absPath !== 'string') return '';
  const trimmed = absPath.trim();
  if (isUnsafeRawPath(trimmed)) return '';

  const effPlatform = typeof platform === 'string' && platform ? platform : process.platform;
  let resolved;
  try {
    if (effPlatform === process.platform) {
      resolved = resolve(trimmed);
    } else {
      const pathMod = effPlatform === 'win32' ? win32Path : posixPath;
      resolved = pathMod.resolve(trimmed);
    }
  } catch {
    return '';
  }

  let canonical;
  try {
    canonical = resolveRealPathWithAncestorFallback(resolved, effPlatform);
  } catch {
    canonical = resolved;
  }

  if (!canonical || /^[\\/]{2}/.test(canonical) || detectRemoteUncHost(canonical)) {
    return '';
  }

  let key = canonical;
  if (effPlatform === 'win32') {
    key = key.replace(/\//g, '\\');
    if (key.length > 3) {
      key = key.replace(/\\+$/, '');
    }
    key = key.toLowerCase();
  } else if (key.length > 1) {
    key = key.replace(/\/+$/, '');
  }

  if (!key || UNSAFE_KEYS.has(key)) return '';
  return key;
}

/**
 * Computes the SHA-1 digest of a file on disk without throwing on missing files,
 * directories, remote UNC targets, or unreadable paths.
 * @param {string} absPath
 * @returns {{ exists: boolean, sha1: string }}
 */
export function computeFileSha1Safe(absPath) {
  if (typeof absPath !== 'string') return { exists: false, sha1: '' };
  const trimmed = absPath.trim();
  if (isUnsafeRawPath(trimmed)) return { exists: false, sha1: '' };

  try {
    const target = resolve(trimmed);
    if (!existsSync(target)) {
      return { exists: false, sha1: '' };
    }
    const st = lstatSync(target);
    if (st.isSymbolicLink()) {
      const real = resolveSingleRealPath(target, process.platform);
      if (!real || /^[\\/]{2}/.test(real) || detectRemoteUncHost(real)) {
        return { exists: false, sha1: '' };
      }
      const realSt = lstatSync(real);
      if (!realSt.isFile()) return { exists: false, sha1: '' };
      const buf = readFileSync(real);
      return { exists: true, sha1: createHash('sha1').update(buf).digest('hex') };
    }
    if (!st.isFile()) {
      return { exists: false, sha1: '' };
    }
    const buf = readFileSync(target);
    return { exists: true, sha1: createHash('sha1').update(buf).digest('hex') };
  } catch {
    return { exists: false, sha1: '' };
  }
}

function sanitizeOwnerId(ownerId) {
  if (typeof ownerId !== 'string') return '';
  const trimmed = ownerId.trim();
  if (!trimmed || UNSAFE_KEYS.has(trimmed) || /[\0\r\n]/.test(trimmed)) return '';
  return trimmed.slice(0, 128);
}

function clampTtlMs(ttlMs) {
  const num = Number(ttlMs);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_SWARM_LEASE_TTL_MS;
  return Math.min(MAX_SWARM_LEASE_TTL_MS, Math.max(1, Math.trunc(num)));
}

function resolveNowMs(nowMs) {
  const num = Number(nowMs);
  return Number.isFinite(num) ? Math.trunc(num) : Date.now();
}

function hydrateAndPruneState(rawState, nowMs) {
  const leases = Object.create(null);
  let nextFenceToken = Number.isInteger(Number(rawState?.nextFenceToken)) && Number(rawState?.nextFenceToken) >= 0
    ? Number(rawState.nextFenceToken)
    : 0;
  let mutated = false;

  const rawLeases = rawState && typeof rawState.leases === 'object' && !Array.isArray(rawState.leases)
    ? rawState.leases
    : null;

  if (rawLeases) {
    for (const [k, entry] of Object.entries(rawLeases)) {
      if (!k || UNSAFE_KEYS.has(k) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        mutated = true;
        continue;
      }
      const ownerId = sanitizeOwnerId(entry.ownerId);
      const expiresAt = Number(entry.expiresAt || 0);
      if (!ownerId || !Number.isFinite(expiresAt) || expiresAt <= nowMs) {
        mutated = true;
        continue;
      }
      const pid = Number(entry.pid || 0);
      // Only check process liveness when an explicit positive long-lived PID was supplied (0 = TTL/Stop managed)
      if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
        mutated = true;
        continue;
      }
      const fenceToken = Number.isInteger(Number(entry.fenceToken)) && Number(entry.fenceToken) > 0
        ? Number(entry.fenceToken)
        : 0;
      if (fenceToken > nextFenceToken) {
        nextFenceToken = fenceToken;
      }
      leases[k] = {
        ownerId,
        workerKind: typeof entry.workerKind === 'string' ? entry.workerKind.slice(0, 48) : '',
        pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
        baseSha1: typeof entry.baseSha1 === 'string' ? entry.baseSha1 : '',
        lastWriteSha1: typeof entry.lastWriteSha1 === 'string' ? entry.lastWriteSha1 : '',
        fenceToken,
        acquiredAt: Number.isFinite(Number(entry.acquiredAt)) ? Math.trunc(Number(entry.acquiredAt)) : nowMs,
        expiresAt: Math.trunc(expiresAt),
      };
    }
  }

  const keys = Object.keys(leases);
  if (keys.length > MAX_ACTIVE_LEASES) {
    keys.sort((a, b) => leases[a].acquiredAt - leases[b].acquiredAt);
    const excess = keys.length - MAX_ACTIVE_LEASES;
    for (let i = 0; i < excess; i++) {
      delete leases[keys[i]];
    }
    mutated = true;
  }

  return { version: 1, nextFenceToken, leases, mutated };
}

function persistLeaseState(leaseFile, state) {
  atomicWriteJsonSync(
    leaseFile,
    {
      version: 1,
      nextFenceToken: state.nextFenceToken,
      leases: state.leases,
    },
    { raw: false }
  );
}

/**
 * Atomically checks exclusive ownership + OCC SHA-1 consistency and grants or renews a TTL file lease.
 * @param {object} [params={}]
 * @returns {object}
 */
export function acquireOrCheckSwarmFileLease({
  absPath = '',
  ownerId = '',
  workerKind = '',
  ownerPid = 0,
  expectedBaseSha1 = null,
  ttlMs = DEFAULT_SWARM_LEASE_TTL_MS,
  nowMs = Date.now(),
  cacheDir = '',
  checkOnly = false,
} = {}) {
  const key = canonicalizeLeaseFileKey(absPath);
  if (!key) {
    return { ok: false, conflict: 'invalid_path' };
  }
  const cleanOwner = sanitizeOwnerId(ownerId);
  if (!cleanOwner) {
    return { ok: false, conflict: 'invalid_owner' };
  }

  const effectiveNow = resolveNowMs(nowMs);
  const clampedTtl = clampTtlMs(ttlMs);
  const parsedPid = Number(ownerPid);
  const safePid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : 0;
  const normalizedExpected = typeof expectedBaseSha1 === 'string' && expectedBaseSha1.trim()
    ? expectedBaseSha1.trim().toLowerCase()
    : null;
  const leaseFile = getLeaseFilePath(cacheDir);

  const evaluateLease = (raw, isReadOnly) => {
    const state = hydrateAndPruneState(raw, effectiveNow);
    const existing = Object.hasOwn(state.leases, key) ? state.leases[key] : null;

    // 1. Exclusive ownership check
    if (existing && existing.ownerId !== cleanOwner) {
      if (!isReadOnly && state.mutated) persistLeaseState(leaseFile, state);
      const remainingMs = Math.max(0, existing.expiresAt - effectiveNow);
      return {
        ok: false,
        conflict: 'lease_held',
        holder: existing.ownerId,
        workerKind: existing.workerKind,
        expiresInSec: Math.max(1, Math.ceil(remainingMs / 1000)),
        fenceToken: existing.fenceToken,
      };
    }

    // 2. Current disk SHA-1 + OCC drift verification (skipped for new file creation where disk.exists === false)
    const disk = computeFileSha1Safe(absPath);
    if (disk.exists) {
      const hasOwnLastWrite =
        Boolean(existing) &&
        existing.ownerId === cleanOwner &&
        Boolean(existing.lastWriteSha1);
      if (hasOwnLastWrite) {
        // Once the holder committed a write on this lease, disk must still match that committed SHA-1
        // until refreshed by an explicit re-read — catches external ABA rollback (v1 -> v2 -> v1).
        if (disk.sha1 !== existing.lastWriteSha1) {
          if (!isReadOnly && state.mutated) persistLeaseState(leaseFile, state);
          return {
            ok: false,
            conflict: 'occ_sha1_mismatch',
            expectedSha1: existing.lastWriteSha1,
            actualSha1: disk.sha1,
          };
        }
      } else if (normalizedExpected !== null) {
        if (disk.sha1 !== normalizedExpected) {
          if (!isReadOnly && state.mutated) persistLeaseState(leaseFile, state);
          return {
            ok: false,
            conflict: 'occ_sha1_mismatch',
            expectedSha1: normalizedExpected,
            actualSha1: disk.sha1,
          };
        }
      } else if (
        existing &&
        existing.ownerId === cleanOwner &&
        existing.baseSha1 &&
        existing.baseSha1 !== disk.sha1
      ) {
        if (!isReadOnly && state.mutated) persistLeaseState(leaseFile, state);
        return {
          ok: false,
          conflict: 'occ_sha1_mismatch',
          expectedSha1: existing.baseSha1,
          actualSha1: disk.sha1,
        };
      }
    }

    if (isReadOnly) {
      return {
        ok: true,
        checkOnly: true,
        fenceToken: existing ? existing.fenceToken : 0,
        renewed: Boolean(existing),
        baseSha1: disk.sha1,
      };
    }

    // 3. Grant or renew lease with strictly monotonic fence token
    const fenceToken = state.nextFenceToken + 1;
    state.nextFenceToken = fenceToken;
    const preservedPid = safePid > 0
      ? safePid
      : (existing && existing.ownerId === cleanOwner && existing.pid > 0 ? existing.pid : 0);
    state.leases[key] = {
      ownerId: cleanOwner,
      workerKind: typeof workerKind === 'string' && workerKind.trim()
        ? workerKind.trim().slice(0, 48)
        : (existing?.workerKind || ''),
      pid: preservedPid,
      baseSha1: disk.sha1,
      lastWriteSha1: existing && existing.ownerId === cleanOwner ? existing.lastWriteSha1 : '',
      fenceToken,
      acquiredAt: effectiveNow,
      expiresAt: effectiveNow + clampedTtl,
    };

    persistLeaseState(leaseFile, state);
    return {
      ok: true,
      fenceToken,
      renewed: Boolean(existing),
      baseSha1: disk.sha1,
    };
  };

  if (checkOnly) {
    const raw = existsSync(leaseFile)
      ? safeReadJsonSync(leaseFile, createInitialLeaseState, { selfHeal: false })
      : createInitialLeaseState();
    return evaluateLease(raw, true);
  }

  return withFileLockSync(leaseFile, () => {
    const raw = safeReadJsonSync(leaseFile, createInitialLeaseState, { selfHeal: true, throwOnIoError: true });
    return evaluateLease(raw, false);
  }, LEASE_LOCK_OPTIONS);
}

/**
 * Commits a completed write to the active lease (updating baseSha1 + lastWriteSha1 and renewing TTL)
 * so back-to-back edits by the same worker succeed without false OCC self-conflicts.
 * @param {object} [params={}]
 * @returns {object}
 */
export function commitSwarmFileLeaseWrite({
  absPath = '',
  ownerId = '',
  newSha1 = '',
  nowMs = Date.now(),
  ttlMs = DEFAULT_SWARM_LEASE_TTL_MS,
  cacheDir = '',
} = {}) {
  const key = canonicalizeLeaseFileKey(absPath);
  const cleanOwner = sanitizeOwnerId(ownerId);
  if (!key || !cleanOwner) {
    return { ok: false };
  }

  const effectiveNow = resolveNowMs(nowMs);
  const clampedTtl = clampTtlMs(ttlMs);
  const explicitSha1 = typeof newSha1 === 'string' && newSha1.trim() ? newSha1.trim().toLowerCase() : '';
  const leaseFile = getLeaseFilePath(cacheDir);

  return withFileLockSync(leaseFile, () => {
    const raw = safeReadJsonSync(leaseFile, createInitialLeaseState, { selfHeal: true, throwOnIoError: true });
    const state = hydrateAndPruneState(raw, effectiveNow);
    const existing = Object.hasOwn(state.leases, key) ? state.leases[key] : null;

    if (existing && existing.ownerId !== cleanOwner) {
      if (state.mutated) persistLeaseState(leaseFile, state);
      return { ok: false, conflict: 'lease_held', holder: existing.ownerId };
    }

    const effectiveSha1 = explicitSha1 || computeFileSha1Safe(absPath).sha1;
    let fenceToken;
    if (existing) {
      fenceToken = existing.fenceToken;
      existing.baseSha1 = effectiveSha1;
      existing.lastWriteSha1 = effectiveSha1;
      existing.expiresAt = effectiveNow + clampedTtl;
    } else {
      fenceToken = state.nextFenceToken + 1;
      state.nextFenceToken = fenceToken;
      state.leases[key] = {
        ownerId: cleanOwner,
        workerKind: '',
        pid: 0,
        baseSha1: effectiveSha1,
        lastWriteSha1: effectiveSha1,
        fenceToken,
        acquiredAt: effectiveNow,
        expiresAt: effectiveNow + clampedTtl,
      };
    }

    persistLeaseState(leaseFile, state);
    return {
      ok: true,
      fenceToken,
      baseSha1: effectiveSha1,
      lastWriteSha1: effectiveSha1,
    };
  }, LEASE_LOCK_OPTIONS);
}

/**
 * Refreshes baseSha1 on an already-owned lease when the holder explicitly re-reads the file.
 * Never acquires a new lease and never modifies leases held by other owners.
 * @param {object} [params={}]
 * @returns {{ ok: boolean, refreshed: boolean, baseSha1?: string }}
 */
export function syncSwarmLeaseBaseOnRead({
  absPath = '',
  ownerId = '',
  nowMs = Date.now(),
  cacheDir = '',
} = {}) {
  const key = canonicalizeLeaseFileKey(absPath);
  const cleanOwner = sanitizeOwnerId(ownerId);
  if (!key || !cleanOwner) return { ok: false, refreshed: false };

  const leaseFile = getLeaseFilePath(cacheDir);
  if (!existsSync(leaseFile)) return { ok: true, refreshed: false };

  const effectiveNow = resolveNowMs(nowMs);
  return withFileLockSync(leaseFile, () => {
    const raw = safeReadJsonSync(leaseFile, createInitialLeaseState, { selfHeal: true, throwOnIoError: true });
    const state = hydrateAndPruneState(raw, effectiveNow);
    const existing = Object.hasOwn(state.leases, key) ? state.leases[key] : null;
    if (!existing || existing.ownerId !== cleanOwner) {
      if (state.mutated) persistLeaseState(leaseFile, state);
      return { ok: true, refreshed: false };
    }
    const disk = computeFileSha1Safe(absPath);
    if (!disk.exists) {
      if (state.mutated) persistLeaseState(leaseFile, state);
      return { ok: true, refreshed: false, baseSha1: existing.baseSha1 };
    }
    const alreadySynced =
      existing.baseSha1 === disk.sha1 &&
      (!existing.lastWriteSha1 || existing.lastWriteSha1 === disk.sha1);
    if (alreadySynced) {
      if (state.mutated) persistLeaseState(leaseFile, state);
      return { ok: true, refreshed: false, baseSha1: existing.baseSha1 };
    }
    existing.baseSha1 = disk.sha1;
    existing.lastWriteSha1 = disk.sha1;
    persistLeaseState(leaseFile, state);
    return { ok: true, refreshed: true, baseSha1: disk.sha1 };
  }, LEASE_LOCK_OPTIONS);
}

/**
 * Releases all active leases owned by a specific worker (called on Stop hook).
 * When matchPrefix is true (for Stop payloads without workspaceRoot), also releases
 * workspace-suffixed keys `<ownerId>__<wsHash>` while refusing wildcard matches on `default`.
 * @param {object} [params={}]
 * @returns {{ ok: boolean, released: number }}
 */
export function releaseSwarmOwnerLeases({ ownerId = '', matchPrefix = false, cacheDir = '' } = {}) {
  const cleanOwner = sanitizeOwnerId(ownerId);
  if (!cleanOwner) {
    return { ok: true, released: 0 };
  }

  const leaseFile = getLeaseFilePath(cacheDir);
  if (!existsSync(leaseFile)) {
    return { ok: true, released: 0 };
  }

  const allowPrefixMatch = Boolean(matchPrefix) && cleanOwner !== 'default' && !cleanOwner.includes('__');
  const prefixToken = allowPrefixMatch ? `${cleanOwner}__` : '';
  const sanitizedConvo = allowPrefixMatch ? cleanOwner.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) : '';
  const normPrefixToken =
    allowPrefixMatch && sanitizedConvo && sanitizedConvo !== 'default' && !sanitizedConvo.includes('__')
      ? `${sanitizedConvo}__`
      : '';

  return withFileLockSync(leaseFile, () => {
    const raw = safeReadJsonSync(leaseFile, createInitialLeaseState, { selfHeal: true, throwOnIoError: true });
    const rawLeases = raw && typeof raw.leases === 'object' && !Array.isArray(raw.leases)
      ? raw.leases
      : {};
    const leases = Object.create(null);
    let nextFenceToken = Number.isInteger(Number(raw?.nextFenceToken)) && Number(raw?.nextFenceToken) >= 0
      ? Number(raw.nextFenceToken)
      : 0;
    let released = 0;
    let mutated = false;

    for (const [k, entry] of Object.entries(rawLeases)) {
      if (!k || UNSAFE_KEYS.has(k) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        mutated = true;
        continue;
      }
      const token = Number(entry.fenceToken || 0);
      if (Number.isInteger(token) && token > nextFenceToken) {
        nextFenceToken = token;
      }
      const entryOwner = sanitizeOwnerId(entry.ownerId);
      const isMatch =
        entryOwner === cleanOwner ||
        (allowPrefixMatch &&
          (entryOwner.startsWith(prefixToken) ||
            (normPrefixToken && entryOwner.startsWith(normPrefixToken))));
      if (isMatch) {
        released += 1;
        mutated = true;
        continue;
      }
      leases[k] = entry;
    }

    if (released > 0 || mutated) {
      persistLeaseState(leaseFile, { version: 1, nextFenceToken, leases });
    }
    return { ok: true, released };
  }, LEASE_LOCK_OPTIONS);
}

/**
 * Lists all active (non-expired, non-dead-PID) Swarm file leases for telemetry and diagnostics.
 * @param {object} [params={}]
 * @returns {Array<object>}
 */
export function listActiveSwarmLeases({ cacheDir = '', nowMs = Date.now() } = {}) {
  const leaseFile = getLeaseFilePath(cacheDir);
  if (!existsSync(leaseFile)) return [];

  const effectiveNow = resolveNowMs(nowMs);
  const raw = safeReadJsonSync(leaseFile, createInitialLeaseState, { selfHeal: false });
  const state = hydrateAndPruneState(raw, effectiveNow);

  return Object.entries(state.leases)
    .map(([key, entry]) => ({
      key,
      ownerId: entry.ownerId,
      workerKind: entry.workerKind,
      pid: entry.pid,
      baseSha1: entry.baseSha1,
      lastWriteSha1: entry.lastWriteSha1,
      fenceToken: entry.fenceToken,
      acquiredAt: entry.acquiredAt,
      expiresAt: entry.expiresAt,
      expiresInSec: Math.max(1, Math.ceil(Math.max(0, entry.expiresAt - effectiveNow) / 1000)),
    }))
    .sort((a, b) => a.fenceToken - b.fenceToken);
}
