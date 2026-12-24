/**
 * @file cache-dir.mjs
 * @description Shared cache path resolver (`TUNNEL_CACHE_DIR` override) and bounded LRU/TTL pruning helpers.
 */

import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val) || ArrayBuffer.isView(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function parsePositiveNumber(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function normalizeWinDriveRoot(p, platform = process.platform) {
  return platform === 'win32' && /^[A-Za-z]:$/.test(p) ? `${p}\\` : p;
}

function ensureVerifiedTempDir(dir, { isPosix, uid, fsOps }) {
  const inspect = () => {
    try {
      return fsOps.lstatSync(dir);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  };

  const isSafeStat = (st) => {
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (isPosix && uid !== null && typeof st.uid === 'number' && st.uid !== uid) return false;
    return true;
  };

  let st = inspect();
  if (st) {
    if (!isSafeStat(st)) return false;
  } else {
    fsOps.mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = inspect();
    if (!isSafeStat(st)) return false;
  }

  if (isPosix && typeof st.mode === 'number' && (st.mode & 0o077) !== 0) {
    try {
      fsOps.chmodSync(dir, 0o700);
    } catch {
      if ((st.mode & 0o022) !== 0) return false;
    }
  }
  return true;
}

/**
 * Resolves the `.cache` directory for a plugin root, respecting `process.env.TUNNEL_CACHE_DIR`
 * so isolated tests never pollute production `.cache/*.json`.
 * @param {string} [pluginRoot=process.cwd()]
 * @returns {string}
 */
export function resolveTunnelCacheDir(pluginRoot = process.cwd()) {
  const override = typeof process.env.TUNNEL_CACHE_DIR === 'string' ? process.env.TUNNEL_CACHE_DIR.trim() : '';
  if (override) return resolve(normalizeWinDriveRoot(override));
  const trimmedRoot = typeof pluginRoot === 'string' ? pluginRoot.trim() : '';
  const root = trimmedRoot ? normalizeWinDriveRoot(trimmedRoot) : process.cwd();
  return join(root, '.cache');
}

/**
 * Ensures the resolved cache directory exists.
 * @param {string} cacheDir
 * @returns {string}
 */
export function ensureTunnelCacheDir(cacheDir) {
  const trimmed = typeof cacheDir === 'string' ? cacheDir.trim() : '';
  if (!trimmed) return '';
  const normalized = normalizeWinDriveRoot(trimmed);
  try {
    if (lstatSync(normalized).isDirectory()) return normalized;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  mkdirSync(normalized, { recursive: true });
  return normalized;
}

/**
 * Alias for `ensureTunnelCacheDir` providing a concise shared directory-creation helper.
 * @param {string} cacheDir
 * @returns {string}
 */
export function ensureCacheDir(cacheDir) {
  return ensureTunnelCacheDir(cacheDir);
}

/**
 * Resolves and ensures the dedicated temporary sandbox root for The Tunnel (`%TEMP%/antigravity-model-router`),
 * respecting `process.env.TUNNEL_TEMP_DIR` so users can add a single folder to antivirus exclusions.
 * On POSIX, creates directories with mode `0o700`, verifies via `lstatSync` (no symlinks / foreign UID),
 * and falls back to a UID-scoped directory when the default shared name is unsafe.
 * @returns {string}
 */
export function tryWinRealpathNative(dir, platform = process.platform, hasCustomFs = false) {
  if (platform !== 'win32' || hasCustomFs) return dir;
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(dir) : realpathSync(dir);
  } catch {
    return dir;
  }
}

export function resolveTunnelTempDir(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isPosix = platform !== 'win32';
  const hasCustomFs = Boolean(opts.lstatSync || opts.mkdirSync || opts.chmodSync);
  const uidFn = typeof opts.getuid === 'function'
    ? opts.getuid
    : (typeof process.getuid === 'function' ? () => process.getuid() : null);
  const rawUid = isPosix && uidFn ? uidFn() : null;
  const uid = typeof rawUid === 'number' && Number.isInteger(rawUid) && rawUid >= 0 ? rawUid : null;
  const fsOps = {
    lstatSync: typeof opts.lstatSync === 'function' ? opts.lstatSync : lstatSync,
    mkdirSync: typeof opts.mkdirSync === 'function' ? opts.mkdirSync : mkdirSync,
    chmodSync: typeof opts.chmodSync === 'function' ? opts.chmodSync : chmodSync,
  };
  const rawBaseTmp = typeof opts.tmpdir === 'string' && opts.tmpdir.trim() ? opts.tmpdir.trim() : tmpdir();
  const baseTmp = opts.tmpdir ? rawBaseTmp : tryWinRealpathNative(rawBaseTmp, platform, hasCustomFs);
  const override = typeof opts.override === 'string'
    ? opts.override.trim()
    : (typeof process.env.TUNNEL_TEMP_DIR === 'string' ? process.env.TUNNEL_TEMP_DIR.trim() : '');
  const primaryDir = override
    ? resolve(normalizeWinDriveRoot(override, platform))
    : join(baseTmp, 'antigravity-model-router');

  let primarySafe = false;
  let primaryErr = null;
  try {
    primarySafe = ensureVerifiedTempDir(primaryDir, { isPosix, uid, fsOps });
  } catch (err) {
    primaryErr = err;
  }
  if (primarySafe) return opts.override ? primaryDir : tryWinRealpathNative(primaryDir, platform, hasCustomFs);

  if (!override) {
    const uidSuffix = uid !== null ? String(uid) : String(process.pid);
    const fallbackDir = join(baseTmp, `antigravity-model-router-${uidSuffix}`);
    if (ensureVerifiedTempDir(fallbackDir, { isPosix, uid, fsOps })) {
      return tryWinRealpathNative(fallbackDir, platform, hasCustomFs);
    }
    throw new Error(`Refusing to use unsafe temp directory: ${fallbackDir}`);
  }

  if (primaryErr) throw primaryErr;
  throw new Error(`Refusing to use unsafe TUNNEL_TEMP_DIR: ${primaryDir}`);
}

/**
 * Prunes a plain key->record map by TTL and LRU max-entries cap while preserving pinned records.
 * @template T
 * @param {Record<string, T>} mapObj
 * @param {{
 *   maxEntries?: number,
 *   maxAgeMs?: number,
 *   ttlMs?: number,
 *   now?: number,
 *   getTs?: (val: T, key: string) => number,
 *   keepPredicate?: (key: string, val: T) => boolean,
 * }} [options={}]
 * @returns {Record<string, T>}
 */
export function pruneObjectMapByTimestamp(mapObj, options = {}) {
  if (!isPlainObject(mapObj)) return {};

  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const defaultGetTs = (val) => parsePositiveNumber(val?.ts) ?? parsePositiveNumber(val?.updatedAtMs) ?? 0;
  const getTs = typeof opts.getTs === 'function' ? opts.getTs : defaultGetTs;
  const keepPredicate = typeof opts.keepPredicate === 'function' ? opts.keepPredicate : null;

  const rawNow = opts.now ?? opts.nowMs;
  const now = typeof rawNow === 'number' && Number.isFinite(rawNow) ? rawNow : Date.now();

  const maxAgeMs = parsePositiveNumber(opts.maxAgeMs ?? opts.ttlMs) ?? DEFAULT_MAX_AGE_MS;
  const parsedMaxEntries = parsePositiveNumber(opts.maxEntries);
  const limit = parsedMaxEntries !== null ? Math.max(1, Math.round(parsedMaxEntries)) : DEFAULT_MAX_ENTRIES;

  const pinned = [];
  const regular = [];

  for (const [k, v] of Object.entries(mapObj)) {
    if (!k || UNSAFE_KEYS.has(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;

    let rawTs = 0;
    try {
      rawTs = Number(getTs(v, k));
    } catch {
      continue;
    }
    const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0;

    let isPinned = false;
    if (keepPredicate) {
      try {
        isPinned = Boolean(keepPredicate(k, v));
      } catch {
        isPinned = false;
      }
    }

    if (isPinned) {
      pinned.push({ k, v, ts });
      continue;
    }

    if (maxAgeMs > 0) {
      if (!ts || now - ts > maxAgeMs) continue;
    }
    regular.push({ k, v, ts });
  }

  if (pinned.length > limit) {
    pinned.sort((a, b) => b.ts - a.ts);
  }
  const keptPinnedCount = Math.min(pinned.length, limit);
  const allowedRegular = Math.max(0, limit - keptPinnedCount);

  if (regular.length > allowedRegular) {
    regular.sort((a, b) => b.ts - a.ts);
  }

  const out = {};
  for (let i = 0; i < keptPinnedCount; i++) {
    out[pinned[i].k] = pinned[i].v;
  }
  for (let i = 0; i < regular.length && i < allowedRegular; i++) {
    out[regular[i].k] = regular[i].v;
  }
  return out;
}

/**
 * Checks whether a process PID is alive via signal 0 probe.
 * @param {number|string} pid
 * @param {{ treatSelfAsAlive?: boolean }} [options]
 * @returns {boolean}
 */
export function isPidAlive(pid, options = {}) {
  if (typeof pid !== 'number' && (typeof pid !== 'string' || !pid.trim())) return false;
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  if (opts.treatSelfAsAlive && num === process.pid) return true;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Builds the shared live-activity telemetry structure for CPU/GPU coprocessors.
 * @param {Record<string, unknown>} [extra={}]
 * @returns {Record<string, unknown>}
 */
export function createBaseLiveActivityState(extra = {}) {
  const safeExtra = isPlainObject(extra) ? extra : {};
  return {
    opSeq: 0,
    inFlight: [],
    lastCompletedAt: 0,
    lastOp: '',
    lastDetail: '',
    lastLatencyMs: 0,
    ...safeExtra,
  };
}
