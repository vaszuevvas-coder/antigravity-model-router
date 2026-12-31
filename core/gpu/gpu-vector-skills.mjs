/**
 * @file gpu-vector-skills.mjs
 * @description Int8 MRL workspace vector store, semantic code search, and semantic skill matcher.
 */

import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path, { join } from 'node:path';
import { extractFileSymbolsWithRanges } from '../repo-mapper.mjs';
import { atomicWriteJsonSync, safeReadJsonSync, sleepSync, withFileLockSync } from '../safe-json.mjs';
import { normalizeLang, readActiveUiLanguage } from '../i18n.mjs';
import {
  CODE_DOC_SKIP_EXT,
  DEFAULT_GPU_CONFIG,
  PLUGIN_ROOT,
  getGpuCacheDir,
  gpuRuntime,
  isGpuChatEnabled,
  isGpuEmbedEnabled,
  isGpuModelDisabled,
  loadGpuConfig,
  ollamaHttpJson,
  parseStrictBackgroundJson,
  ramSkillVectorCache,
  ramVectorCache,
  recordGpuTelemetryPatch,
  resolveNativeMrlDimensions,
  sameEmbedModel,
} from './gpu-shared-state.mjs';
import { formatTriageEmbedInput, loadSemanticTriageStore, peekWarmSemanticTriage } from '../semantic-triage.mjs';
import {
  VRAM_CAP_TOLERANCE_MB,
  ensureOllamaRunning,
  estimateModelVramMb,
  evaluateGpuThermalAndLoadGuard,
  evaluateVramModelFit,
  getCachedOrFetchOllamaTagMap,
  normalizeOllamaTag,
  probeNvidiaGpu,
  reconcileLoadedModelsVram,
  resolveResidentNumCtx,
  unloadModelsExceedingBudget,
} from './gpu-vram-runtime.mjs';

const ASYNC_IO_CONCURRENCY = 6;
const TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE', 'ENOTEMPTY']);
const NON_RETRYABLE_READ_ERROR_CODES = new Set(['ENOENT', 'EISDIR', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG', 'ELOOP']);
const UNRECOVERABLE_MKDIR_ERROR_CODES = new Set(['ENOTDIR', 'EROFS', 'EINVAL', 'ENAMETOOLONG']);
const TMP_ARTIFACT_SUFFIX_LOCAL_RE = /^\d+\.[a-z0-9]{4,16}\.tmp$/;
const PROTO_SAFE_REVIVER_LOCAL = (key, value) => (key === '__proto__' ? undefined : value);
const inProcessAsyncLocks = new Map();

function sleepAsync(ms) {
  const delay = Number.isFinite(Number(ms)) && Number(ms) > 0 ? Math.round(Number(ms)) : 0;
  return new Promise((resolve) => setTimeout(resolve, delay));
}

async function runWithConcurrency(items, concurrency = ASYNC_IO_CONCURRENCY, worker) {
  const list = Array.isArray(items) ? items : Array.from(items || []);
  if (list.length === 0) return [];
  const limit = Math.max(
    1,
    Math.min(
      list.length,
      Number.isFinite(Number(concurrency)) && Number(concurrency) > 0 ? Math.floor(Number(concurrency)) : ASYNC_IO_CONCURRENCY
    )
  );
  const results = new Array(list.length);
  let nextIdx = 0;
  const runWorker = async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

async function statOrNullAsync(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    return await fsp.stat(filePath);
  } catch {
    return null;
  }
}

async function pathExistsAsync(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isUnrecoverableMkdirErrorAsync(err, dir) {
  if (!err) return false;
  if (UNRECOVERABLE_MKDIR_ERROR_CODES.has(err.code)) return true;
  if (err.code === 'ENOENT') {
    try {
      const rootPath = path.parse(path.resolve(dir)).root;
      if (rootPath && !(await pathExistsAsync(rootPath))) return true;
    } catch {}
  }
  return false;
}

async function removePathWithRetryAsync(targetPath, { recursive = false } = {}) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (recursive) {
        await fsp.rm(targetPath, { recursive: true, force: true });
      } else {
        await fsp.unlink(targetPath);
      }
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return true;
      if (attempt < 3 && TRANSIENT_FS_ERROR_CODES.has(err?.code)) {
        await sleepAsync(5 * attempt);
        continue;
      }
      return false;
    }
  }
  return false;
}

async function sweepOrphanArtifactsAsync(targetPath, minAgeMs = 30000) {
  try {
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const stalePrefix = `${base}.lock.stale.`;
    const staleFbPrefix = `${base}.lock.fb.stale.`;
    const tmpPrefix = `${base}.`;
    const cutoff = Date.now() - Math.max(30000, Number(minAgeMs) || 30000);
    const entries = await fsp.readdir(dir);
    for (const name of entries) {
      const isStaleLock = name.startsWith(stalePrefix) || name.startsWith(staleFbPrefix);
      const isTmpFile =
        !isStaleLock &&
        name.startsWith(tmpPrefix) &&
        TMP_ARTIFACT_SUFFIX_LOCAL_RE.test(name.slice(tmpPrefix.length));
      if (!isStaleLock && !isTmpFile) continue;
      const fullPath = join(dir, name);
      const st = await statOrNullAsync(fullPath);
      if (st && st.mtimeMs < cutoff) {
        await removePathWithRetryAsync(fullPath, { recursive: isStaleLock });
      }
    }
  } catch {}
}

async function readFileWithWinRetryAsync(filePath, encoding = undefined) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return encoding ? await fsp.readFile(filePath, encoding) : await fsp.readFile(filePath);
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 2) {
        await sleepAsync(25 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

async function renameWithWinRetryAsync(srcPath, destPath, maxAttempts = 3, baseDelayMs = 25) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fsp.rename(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT_FS_ERROR_CODES.has(err?.code)) {
        throw err;
      }
      if (attempt === 0 && (err.code === 'EPERM' || err.code === 'EACCES')) {
        try {
          if ((await fsp.stat(destPath)).isDirectory()) {
            throw err;
          }
        } catch (stErr) {
          if (stErr === err) throw err;
        }
      }
      if (attempt + 1 < maxAttempts) {
        await sleepAsync(Math.min(60, baseDelayMs * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
}

function parseJsonProtoSafeLocal(rawText) {
  return rawText.includes('__proto__') || rawText.includes('\\u')
    ? JSON.parse(rawText, PROTO_SAFE_REVIVER_LOCAL)
    : JSON.parse(rawText);
}

async function safeReadJsonNoHealAsync(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return null;
  }
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const cleaned = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
      if (cleaned.trim()) {
        try {
          return parseJsonProtoSafeLocal(cleaned);
        } catch {
          // Possible torn write — retry before giving up
        }
      }
    } catch (err) {
      if (err && (err.code === 'ENOENT' || NON_RETRYABLE_READ_ERROR_CODES.has(err.code))) {
        return null;
      }
    }
    if (attempt < maxAttempts) {
      await sleepAsync(4 * attempt);
    }
  }
  return null;
}

async function atomicWriteJsonAsync(filePath, data, { spaces = 0 } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    throw new TypeError('Invalid filePath');
  }
  const dir = path.dirname(filePath);
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch {}
  const payload = data === undefined ? null : data;
  let jsonStr = JSON.stringify(payload, null, spaces);
  if (jsonStr === undefined) jsonStr = 'null';
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let renamed = false;
  try {
    await fsp.writeFile(tmpPath, jsonStr, 'utf8');
    await renameWithWinRetryAsync(tmpPath, filePath, 16, 6);
    renamed = true;
  } finally {
    if (!renamed) {
      const cleaned = await removePathWithRetryAsync(tmpPath, { recursive: false });
      if (!cleaned) {
        await sweepOrphanArtifactsAsync(filePath, 30000);
      }
    }
  }
}

async function acquireAndRunFileLockAsync(targetPath, primaryLockDir, fn, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxWaitMs = Number.isFinite(Number(opts.maxWaitMs)) && Number(opts.maxWaitMs) > 0
    ? Number(opts.maxWaitMs)
    : 5000;
  const staleLockMs = Number.isFinite(Number(opts.staleLockMs)) && Number(opts.staleLockMs) > 0
    ? Number(opts.staleLockMs)
    : 6000;
  const createDir = opts.createDir !== false;

  const dir = path.dirname(targetPath);
  if (createDir) {
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch (mkdirErr) {
      if (await isUnrecoverableMkdirErrorAsync(mkdirErr, dir)) {
        throw mkdirErr;
      }
    }
  }

  let activeLockDir = primaryLockDir;
  let activeOwnerFile = join(activeLockDir, 'owner');
  let usingFallback = false;
  let zombieProbeCount = 0;
  let firstZombieProbeAt = 0;
  let staleEvictFailCount = 0;
  let consecutiveEnoentCount = 0;
  const ownerToken = `${process.pid}:${Date.now()}:${randomBytes(3).toString('hex')}`;
  const startTime = Date.now();
  let acquired = false;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      await fsp.mkdir(activeLockDir);
      consecutiveEnoentCount = 0;
      try {
        await fsp.writeFile(activeOwnerFile, ownerToken, { encoding: 'utf8', flag: 'wx' });
        acquired = true;
        break;
      } catch (writeErr) {
        if (writeErr && (writeErr.code === 'EEXIST' || writeErr.code === 'ENOENT' || writeErr.code === 'EINVAL')) {
          if (writeErr.code === 'EEXIST' || await pathExistsAsync(dir)) {
            await sleepAsync(3 + Math.floor(Math.random() * 5));
            continue;
          }
          throw writeErr;
        }
        try {
          await fsp.rmdir(activeLockDir);
        } catch {}
        throw writeErr;
      }
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EBUSY')) {
        consecutiveEnoentCount = 0;
        if (err.code === 'EPERM' || err.code === 'EACCES') {
          if (!firstZombieProbeAt) firstZombieProbeAt = Date.now();
          zombieProbeCount++;
        }
        try {
          const st = await fsp.stat(activeLockDir);
          if (!st.isDirectory()) {
            const corruptPath = `${activeLockDir}.stale.${process.pid}.${Date.now()}.${randomBytes(2).toString('hex')}`;
            let removedCorrupt = false;
            try {
              await fsp.rename(activeLockDir, corruptPath);
              removedCorrupt = true;
              await removePathWithRetryAsync(corruptPath, { recursive: false });
            } catch {
              removedCorrupt = await removePathWithRetryAsync(activeLockDir, { recursive: false });
            }
            if (removedCorrupt) continue;
            if (!firstZombieProbeAt) firstZombieProbeAt = Date.now();
            staleEvictFailCount++;
          } else {
            let effectiveStaleMs = staleLockMs;
            try {
              const ownerRaw = await fsp.readFile(activeOwnerFile, 'utf8');
              const parts = String(ownerRaw || '').split(':');
              const ownerPid = Number(parts[0]);
              const ownerTs = Number(parts[1]) || st.mtimeMs;
              if (Number.isInteger(ownerPid) && ownerPid > 0) {
                try {
                  process.kill(ownerPid, 0);
                  effectiveStaleMs = Math.max(staleLockMs, 60000);
                } catch (killErr) {
                  if (killErr?.code === 'ESRCH') {
                    effectiveStaleMs = Math.min(staleLockMs, 50);
                  } else if (killErr?.code === 'EPERM' && Date.now() - ownerTs < 15000) {
                    effectiveStaleMs = Math.max(staleLockMs, 60000);
                  }
                }
              }
            } catch (ownerErr) {
              if (ownerErr?.code === 'ENOENT') {
                effectiveStaleMs = Math.min(staleLockMs, 350);
              } else if (ownerErr?.code === 'EPERM' || ownerErr?.code === 'EACCES') {
                if (!firstZombieProbeAt) firstZombieProbeAt = Date.now();
                zombieProbeCount++;
              }
            }
            if (Date.now() - st.mtimeMs > effectiveStaleMs) {
              const stalePath = `${activeLockDir}.stale.${process.pid}.${Date.now()}.${randomBytes(2).toString('hex')}`;
              try {
                await fsp.rename(activeLockDir, stalePath);
                await removePathWithRetryAsync(stalePath, { recursive: true });
                await sweepOrphanArtifactsAsync(targetPath, Math.max(staleLockMs, 30000));
                continue;
              } catch (evictErr) {
                if (evictErr && (evictErr.code === 'EPERM' || evictErr.code === 'EACCES' || evictErr.code === 'EBUSY')) {
                  if (!firstZombieProbeAt) firstZombieProbeAt = Date.now();
                  staleEvictFailCount++;
                }
              }
            }
          }
        } catch (statErr) {
          if (statErr?.code === 'EPERM' || statErr?.code === 'EACCES' || statErr?.code === 'EBUSY') {
            if (!firstZombieProbeAt) firstZombieProbeAt = Date.now();
            zombieProbeCount++;
          }
        }
        if (!usingFallback && firstZombieProbeAt > 0 && Date.now() - firstZombieProbeAt >= 60) {
          let isDirUnreadableEperm = false;
          if (zombieProbeCount >= 4) {
            try {
              await fsp.readdir(activeLockDir);
            } catch (rdErr) {
              isDirUnreadableEperm = rdErr?.code === 'EPERM' || rdErr?.code === 'EACCES' || rdErr?.code === 'EBUSY';
            }
          }
          if ((zombieProbeCount >= 4 && isDirUnreadableEperm) || staleEvictFailCount >= 4) {
            usingFallback = true;
            activeLockDir = `${targetPath}.lock.fb`;
            activeOwnerFile = join(activeLockDir, 'owner');
            zombieProbeCount = 0;
            firstZombieProbeAt = 0;
            staleEvictFailCount = 0;
            continue;
          }
        }
        await sleepAsync(3 + Math.floor(Math.random() * 6));
      } else if (err && (err.code === 'ENOENT' || err.code === 'ENOTEMPTY')) {
        if (err.code === 'ENOENT' && !createDir) throw err;
        if (err.code === 'ENOENT') consecutiveEnoentCount++;
        if (createDir) {
          try {
            await fsp.mkdir(dir, { recursive: true });
          } catch (mkdirErr) {
            if (await isUnrecoverableMkdirErrorAsync(mkdirErr, dir)) {
              throw mkdirErr;
            }
          }
        }
        if (err.code === 'ENOENT' && consecutiveEnoentCount >= 5) throw err;
        await sleepAsync(4);
      } else {
        throw err;
      }
    }
  }

  if (!acquired) {
    throw new Error(`Lock acquisition timeout (${maxWaitMs}ms) for ${targetPath}`);
  }

  try {
    return await fn();
  } finally {
    const isStillOwnedAsync = async () => {
      try {
        return (await fsp.readFile(activeOwnerFile, 'utf8')) === ownerToken;
      } catch {
        return false;
      }
    };
    if (await isStillOwnedAsync()) {
      const releasedPath = `${activeLockDir}.stale.${process.pid}.${Date.now()}.${randomBytes(2).toString('hex')}`;
      let releasedViaRename = false;
      let alreadyEvicted = false;
      try {
        await fsp.rename(activeLockDir, releasedPath);
        releasedViaRename = true;
      } catch (renameErr) {
        releasedViaRename = false;
        if (renameErr?.code === 'ENOENT') alreadyEvicted = true;
      }
      if (releasedViaRename) {
        if (!(await removePathWithRetryAsync(releasedPath, { recursive: true }))) {
          await sweepOrphanArtifactsAsync(targetPath, 30000);
        }
      } else if (!alreadyEvicted && (await isStillOwnedAsync())) {
        if (!(await removePathWithRetryAsync(activeLockDir, { recursive: true })) && (await isStillOwnedAsync())) {
          try {
            await fsp.unlink(activeOwnerFile);
            await fsp.rmdir(activeLockDir);
          } catch {}
        }
      }
    }
  }
}

async function withFileLockAsync(targetPath, fn, options = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new TypeError('Invalid targetPath');
  }
  const primaryLockDir = `${targetPath}.lock`;
  const absLock = path.resolve(primaryLockDir);
  const primaryLockKey = process.platform === 'win32' ? absLock.toLowerCase() : absLock;

  const prevTail = inProcessAsyncLocks.get(primaryLockKey) || Promise.resolve();
  let releaseQueue = null;
  const nextTail = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  inProcessAsyncLocks.set(primaryLockKey, nextTail);

  await prevTail;
  try {
    return await acquireAndRunFileLockAsync(targetPath, primaryLockDir, fn, options);
  } finally {
    if (inProcessAsyncLocks.get(primaryLockKey) === nextTail) {
      inProcessAsyncLocks.delete(primaryLockKey);
    }
    releaseQueue();
  }
}

function resolveMrlTargetDim(nativeLen, model, cfg) {
  if (!Number.isFinite(nativeLen) || nativeLen <= 0) return 0;
  if (/qwen3/i.test(model || '') && nativeLen >= 512) {
    return Math.min(nativeLen, Number(cfg?.gpuEmbedDim) || 512);
  }
  return nativeLen;
}

function resolveObservedNativeDim(res, embLen, model, cfg) {
  if (res && typeof res === 'object' && Object.hasOwn(res, 'nativeDim')) {
    const explicit = Number(res.nativeDim || 0);
    return Number.isFinite(explicit) && explicit > 0 ? Math.round(explicit) : 0;
  }
  const len = Number(embLen || 0);
  if (!Number.isFinite(len) || len <= 0) return 0;
  const mrlDim = resolveNativeMrlDimensions(model, cfg);
  if (mrlDim > 0 && len === mrlDim) return 0;
  return Math.round(len);
}

function isVectorStoreDimCompatible(entry, embedModel, cfg) {
  const expectedMrlDim = /qwen3/i.test(embedModel || '') ? (Number(cfg?.gpuEmbedDim) || 512) : 0;
  if (!expectedMrlDim) return true;
  const storedDim = Number(entry?.dim || 0);
  if (!storedDim) return true;
  const storedNativeDim = Number(entry?.nativeDim || 0);
  const storedConfiguredDim = Number(entry?.configuredDim || 0);
  // Preserve tiny synthetic test fixtures (dim < 64 with no MRL metadata)
  if (storedDim < 64 && !storedConfiguredDim && !storedNativeDim) return true;
  // A stored nativeDim equal to both configuredDim and storedDim may be server-side MRL truncation
  // rather than the model's authentic native width; treat as unknown so gpuEmbedDim increases reset cleanly.
  const hasAuthenticNativeDim =
    storedNativeDim > 0 &&
    !(storedConfiguredDim > 0 && storedNativeDim === storedConfiguredDim && storedNativeDim === storedDim);
  const resolvedExpectedDim = hasAuthenticNativeDim
    ? resolveMrlTargetDim(storedNativeDim, embedModel, cfg)
    : expectedMrlDim;
  if (storedDim === resolvedExpectedDim) return true;
  if (storedConfiguredDim === expectedMrlDim && storedDim <= expectedMrlDim) return true;
  return false;
}

/**
 * Нормализует вектор (с опциональным MRL-усечением Matryoshka) к единичной длине (L2 norm = 1).
 */
function normalizeVector(arr, targetDim = 0) {
  if (!arr || typeof arr.length !== 'number' || arr.length === 0) return new Float32Array(0);
  const len = targetDim > 0 && targetDim < arr.length ? targetDim : arr.length;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = Number(arr[i]) || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq) || 1;
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = (Number(arr[i]) || 0) / norm;
  }
  return out;
}

export function quantizeUnitToInt8(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return new Int8Array(0);
  if (vec instanceof Int8Array) return vec;
  const out = new Int8Array(vec.length);
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(Number(vec[i]) || 0);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs === 0) return out;
  const invScale = 127 / maxAbs;
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round((Number(vec[i]) || 0) * invScale)));
  }
  return out;
}

export function dotProductPrefix(a, b, prefixLen) {
  const len = Math.min(prefixLen, a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let sumA2 = 0;
  let sumB2 = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    sumA2 += av * av;
    sumB2 += bv * bv;
  }
  const denom = Math.sqrt(sumA2 * sumB2);
  return denom > 0 ? dot / denom : 0;
}

export function dotProductUnit(a, b) {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  if (a.length !== b.length) {
    return dotProductPrefix(a, b, len);
  }
  if (b instanceof Int8Array) {
    let dot = 0;
    let sumB2 = 0;
    for (let i = 0; i < len; i++) {
      const bv = b[i];
      dot += a[i] * bv;
      sumB2 += bv * bv;
    }
    return sumB2 > 0 ? dot / Math.sqrt(sumB2) : 0;
  }
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function formatEmbedInput(text, kind = 'document', model = '') {
  const clean = String(text || '').slice(0, 6500);
  if (/qwen3/i.test(model || '')) {
    if (kind === 'skill_query') {
      return `Instruct: Given a user software task or request, retrieve the specialized AI engineering skill profile whose capabilities best execute this task\nQuery: ${clean}`;
    }
    if (kind === 'query') {
      return `Instruct: Given a software engineering or code search query, retrieve relevant source code snippets, symbols, and documentation passages that answer the query\nQuery: ${clean}`;
    }
    return clean;
  }
  if (/nomic/i.test(model || '')) {
    const prefix = kind === 'document' ? 'search_document: ' : 'search_query: ';
    return prefix + clean;
  }
  return clean;
}

const EMBED_QUERY_CACHE_MAX = 384;
const EMBED_QUERY_CACHE_TTL_MS = 10 * 60 * 1000;
const embedQueryVectorCache = new Map();
let embedQueryCacheScope = '';

function isCacheableQueryEmbedKind(kind = '') {
  return kind === 'query' || kind === 'skill_query' || kind === 'triage_query';
}

function normalizeQueryCacheKeyText(text = '') {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function buildEmbedQueryCacheKey(model, dim, kind, text) {
  const normModel = normalizeOllamaTag(model || '');
  const safeDim = Number.isFinite(Number(dim)) && Number(dim) > 0 ? Math.round(Number(dim)) : 0;
  const scope = `${normModel}|${safeDim}`;
  const key = `${scope}|${kind}|${normalizeQueryCacheKeyText(text)}`;
  return { scope, key };
}

/**
 * Clears the in-RAM LRU cache of normalized query embedding vectors (for tests and model/dim resets).
 */
export function clearEmbedQueryVectorCache() {
  embedQueryVectorCache.clear();
  embedQueryCacheScope = '';
}

function getCachedEmbedQueryVector(model, dim, kind, text) {
  if (!isCacheableQueryEmbedKind(kind)) return null;
  const { scope, key } = buildEmbedQueryCacheKey(model, dim, kind, text);
  if (embedQueryCacheScope && embedQueryCacheScope !== scope) {
    embedQueryVectorCache.clear();
    embedQueryCacheScope = scope;
    return null;
  }
  const entry = embedQueryVectorCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > EMBED_QUERY_CACHE_TTL_MS) {
    embedQueryVectorCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  embedQueryVectorCache.delete(key);
  embedQueryVectorCache.set(key, entry);
  return new Float32Array(entry.vec);
}

function setCachedEmbedQueryVector(model, dim, kind, text, vec) {
  if (!isCacheableQueryEmbedKind(kind) || !vec || typeof vec.length !== 'number' || vec.length === 0) return;
  const { scope, key } = buildEmbedQueryCacheKey(model, dim, kind, text);
  if (embedQueryCacheScope && embedQueryCacheScope !== scope) {
    embedQueryVectorCache.clear();
  }
  embedQueryCacheScope = scope;
  if (embedQueryVectorCache.has(key)) {
    embedQueryVectorCache.delete(key);
  } else if (embedQueryVectorCache.size >= EMBED_QUERY_CACHE_MAX) {
    const oldestKey = embedQueryVectorCache.keys().next().value;
    if (oldestKey !== undefined) embedQueryVectorCache.delete(oldestKey);
  }
  embedQueryVectorCache.set(key, { ts: Date.now(), vec: new Float32Array(vec) });
}

async function postOllamaEmbedWithMrlFallback(payloadBase, timeoutMs, endpoint, mrlDim = 0, callHttp = ollamaHttpJson, httpOpts = null) {
  const reqOpts = httpOpts && typeof httpOpts === 'object' && (httpOpts.priority || httpOpts.signal)
    ? {
        ...(httpOpts.priority ? { priority: httpOpts.priority } : {}),
        ...(httpOpts.signal ? { signal: httpOpts.signal } : {}),
      }
    : null;
  let sentDimensions = mrlDim >= 64 ? mrlDim : 0;
  const payload = sentDimensions > 0 ? { ...payloadBase, dimensions: sentDimensions } : { ...payloadBase };
  let res = reqOpts
    ? await callHttp('POST', '/api/embed', payload, timeoutMs, endpoint, reqOpts)
    : await callHttp('POST', '/api/embed', payload, timeoutMs, endpoint);
  if (!res?.ok && !res?.aborted && sentDimensions > 0 && /dimension/i.test(String(res?.error || ''))) {
    sentDimensions = 0;
    const retryPayload = { ...payloadBase };
    res = reqOpts
      ? await callHttp('POST', '/api/embed', retryPayload, timeoutMs, endpoint, reqOpts)
      : await callHttp('POST', '/api/embed', retryPayload, timeoutMs, endpoint);
  }
  return res && typeof res === 'object' ? { ...res, sentDimensions } : res;
}

/**
 * Генерирует нормализованные векторы эмбеддингов через локальный /api/embed.
 * @param {string[]} texts
 * @param {'document'|'query'|'skill_query'|'triage_query'} [kind='document']
 * @param {object} [opts={}]
 */
export async function embedTexts(
  texts = [],
  kind = 'document',
  { model = '', timeoutMs = 20000, cfgOverride = null, bypassQueryCache = false, httpJsonFn = null, priority = '', signal = null } = {}
) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const targetModel = model || cfg.gpuEmbedModel;
  if (isGpuModelDisabled(targetModel)) {
    return { ok: false, disabled: true, error: 'GPU embed model disabled' };
  }
  if (!cfg.gpuEnabled || !cfg.gpuSemanticSearch) {
    return { ok: false, error: 'GPU semantic search disabled' };
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: 'Ollama request aborted' };
  }
  const list = Array.isArray(texts) ? texts.filter((t) => typeof t === 'string' && t.trim().length > 0) : [];
  if (list.length === 0) return { ok: true, embeddings: [] };

  const mrlDim = resolveNativeMrlDimensions(targetModel, cfg);
  const cacheDim = mrlDim || (Number(cfg?.gpuEmbedDim) || 0);
  const isSingleQuery = list.length === 1 && isCacheableQueryEmbedKind(kind);

  if (isSingleQuery && !bypassQueryCache) {
    const cachedVec = getCachedEmbedQueryVector(targetModel, cacheDim, kind, list[0]);
    if (cachedVec) {
      return {
        ok: true,
        model: targetModel,
        embeddings: [cachedVec],
        fromQueryCache: true,
      };
    }
  }

  const callHttp = typeof httpJsonFn === 'function' ? httpJsonFn : ollamaHttpJson;
  if (!httpJsonFn) {
    const ready = await ensureOllamaRunning(cfg);
    if (!ready.ok) return { ok: false, error: ready.error };
  }

  const estEmbedMb = estimateModelVramMb(targetModel, gpuRuntime.ollamaTagsCache.map, [], cfg.gpuEmbedModel);
  if (estEmbedMb > (cfg.gpuMaxVramMb + VRAM_CAP_TOLERANCE_MB)) {
    return {
      ok: false,
      skippedVramCap: true,
      error: `Embed model ${targetModel} (~${(estEmbedMb / 1024).toFixed(1)} GB) exceeds VRAM cap (${Math.round(cfg.gpuMaxVramMb / 1024)} GB)`,
    };
  }
  const formatted = list.map((t) =>
    kind === 'triage_query' ? formatTriageEmbedInput(t, 'query', targetModel) : formatEmbedInput(t, kind, targetModel)
  );

  const res = await postOllamaEmbedWithMrlFallback(
    {
      model: targetModel,
      input: formatted.length === 1 ? formatted[0] : formatted,
      truncate: true,
      keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
    },
    timeoutMs,
    cfg.gpuEndpoint,
    mrlDim,
    callHttp,
    (priority || signal) ? { ...(priority ? { priority } : {}), ...(signal ? { signal } : {}) } : null
  );

  if (!res.ok || !Array.isArray(res.data?.embeddings)) {
    return {
      ok: false,
      ...(res?.aborted ? { aborted: true } : {}),
      error: res.error || 'Ollama /api/embed failed',
    };
  }

  const sentDimensions = Number(res.sentDimensions || 0);
  let observedNativeDim = 0;
  const embeddings = res.data.embeddings.map((v) => {
    const rawLen = v?.length || 0;
    if (!observedNativeDim && rawLen > 0 && (sentDimensions === 0 || rawLen !== sentDimensions)) {
      observedNativeDim = rawLen;
    }
    return normalizeVector(v, resolveMrlTargetDim(rawLen, targetModel, cfg));
  });
  if (isSingleQuery && embeddings[0] && embeddings[0].length > 0) {
    setCachedEmbedQueryVector(targetModel, cacheDim, kind, list[0], embeddings[0]);
  }

  return {
    ok: true,
    model: targetModel,
    embeddings,
    nativeDim: observedNativeDim,
  };
}

function extractFileExportsQuick(content) {
  const out = [];
  const seen = new Set();
  const re = /^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(content)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      out.push(m[1]);
      if (out.length >= 8) break;
    }
  }
  return out;
}

function extractFirstSignature(lines, startLine1, endLine1) {
  const stop = Math.min(lines.length, startLine1 + 4, endLine1);
  for (let i = Math.max(0, startLine1 - 1); i < stop; i++) {
    const l = String(lines[i] || '').trim();
    if (!l || l.startsWith('//') || l.startsWith('*') || l.startsWith('/*')) continue;
    return l.replace(/\s+/g, ' ').slice(0, 110);
  }
  return '';
}

function resolveSentinelSymbolCardsPath(wsAbsRoot, cacheDir = '') {
  if (!wsAbsRoot || typeof wsAbsRoot !== 'string') return '';
  const absRoot = path.resolve(wsAbsRoot);
  const normWs = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const wsHash = createHash('sha1').update(normWs).digest('hex').slice(0, 16);
  const baseDir = cacheDir || getGpuCacheDir();
  return join(baseDir, 'symbol-cards', `${wsHash}.json`);
}

/**
 * Reads cached Background Sentinel symbol cards for a workspace (read-only, zero background spawns).
 * @param {string} wsAbsRoot
 * @param {{ cacheDir?: string }} [opts={}]
 * @returns {Record<string, object>|null}
 */
export function readCachedSentinelSymbolCards(wsAbsRoot, { cacheDir = '' } = {}) {
  try {
    const cardsFile = resolveSentinelSymbolCardsPath(wsAbsRoot, cacheDir);
    if (!cardsFile || !existsSync(cardsFile)) return null;
    const doc = safeReadJsonSync(cardsFile, () => null, { selfHeal: false });
    return doc?.files && typeof doc.files === 'object' && !Array.isArray(doc.files) ? doc.files : null;
  } catch {
    return null;
  }
}

async function readCachedSentinelSymbolCardsAsync(wsAbsRoot, { cacheDir = '' } = {}) {
  try {
    const cardsFile = resolveSentinelSymbolCardsPath(wsAbsRoot, cacheDir);
    if (!cardsFile) return null;
    const doc = await safeReadJsonNoHealAsync(cardsFile);
    return doc?.files && typeof doc.files === 'object' && !Array.isArray(doc.files) ? doc.files : null;
  } catch {
    return null;
  }
}

function formatSentinelRoleSummary(cardOrText) {
  if (!cardOrText) return '';
  if (typeof cardOrText === 'string') {
    return cardOrText.replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  if (typeof cardOrText !== 'object' || Array.isArray(cardOrText)) return '';
  const rawPurpose = String(cardOrText.purposeEn || cardOrText.purposeRu || '').replace(/\s+/g, ' ').trim();
  if (!rawPurpose) return '';
  let out = rawPurpose.slice(0, 120);
  if (Array.isArray(cardOrText.keyContracts) && cardOrText.keyContracts.length > 0) {
    const contracts = cardOrText.keyContracts
      .map((c) => String(c || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
    if (contracts && out.length + contracts.length + 3 <= 165) {
      out = `${out} (${contracts})`;
    }
  }
  return out;
}

/**
 * Contextual Retrieval header builder (Файл + экспорты + сигнатура + опциональная роль из кэша Sentinel) and safe windowed range splitter.
 */
export function formatContextualHeader(relPath, startLine, endLine, symbols = [], fileExports = [], sig = '', sentinelRole = '') {
  const symText = Array.isArray(symbols) && symbols.length > 0 ? symbols.slice(0, 6).join(', ') : 'module';
  const expPart = Array.isArray(fileExports) && fileExports.length > 0 ? ` | Exports: ${fileExports.join(', ')}` : '';
  const sigPart = sig ? ` | Sig: ${sig}` : '';
  const roleText = formatSentinelRoleSummary(sentinelRole);
  const rolePart = roleText ? ` | Role: ${roleText}` : '';
  return `File: ${relPath} [L${startLine}-L${endLine}] | Symbols: ${symText}${expPart}${sigPart}${rolePart}`;
}

function hashChunkBodySha256(body = '') {
  return createHash('sha256').update(String(body || ''), 'utf8').digest('hex');
}

function emitWindowedRange(
  relPath,
  lines,
  fromLine1,
  toLine1,
  contextSymbols,
  { maxLines, overlapLines, maxChars, fileExports = [], sentinelRole = '', overlapSpans = null },
  outChunks
) {
  const startIdx0 = Math.max(0, fromLine1 - 1);
  const stopIdx0 = Math.min(lines.length, toLine1);
  let idx = startIdx0;
  while (idx < stopIdx0) {
    let end = idx;
    let charAcc = 0;
    while (end < stopIdx0 && (end - idx) < maxLines) {
      const nextLen = lines[end].length + 1;
      if (charAcc > 0 && (charAcc + nextLen) > maxChars) break;
      charAcc += nextLen;
      end++;
    }
    if (end === idx) end = Math.min(stopIdx0, idx + 1);
    const body = lines.slice(idx, end).join('\n').trim();
    if (body.length >= 25) {
      const startLine = idx + 1;
      const endLine = end;
      let windowSymbols = contextSymbols;
      if (Array.isArray(overlapSpans) && overlapSpans.length > 0) {
        windowSymbols = Array.isArray(contextSymbols) ? [...contextSymbols] : [];
        for (const sp of overlapSpans) {
          if (sp.startLine > endLine) break;
          if (sp.endLine >= startLine && sp.name && !windowSymbols.includes(sp.name)) {
            windowSymbols.push(sp.name);
          }
        }
      }
      const sig = extractFirstSignature(lines, startLine, endLine);
      outChunks.push({
        relPath,
        startLine,
        endLine,
        chunkBodyHash: hashChunkBodySha256(body),
        textForEmbed: `${formatContextualHeader(relPath, startLine, endLine, windowSymbols, fileExports, sig, sentinelRole)}\n${body}`,
      });
    }
    if (end >= stopIdx0) break;
    // Safe forward advance (>= 50% of chunk height) avoids 1-line slide bloat on dense code
    const spanLen = end - idx;
    const safeOverlap = Math.min(overlapLines, Math.floor(spanLen / 3));
    const minNext = idx + Math.max(1, Math.floor(spanLen * 0.5));
    idx = Math.max(minNext, end - safeOverlap);
  }
}

/**
 * cAST-inspired structure-aware AST chunking with Contextual Retrieval headers.
 */
export function chunkFileForVectors(relPath, content, { maxLines = 55, overlapLines = 8, maxChars = 1700, sentinelRole = '' } = {}) {
  const rawText = String(content || '');
  const lines = rawText.split(/\r?\n/);
  if (lines.length === 0) return [];
  const ext = path.extname(String(relPath || '')).toLowerCase();
  const fileExports = extractFileExportsQuick(rawText);

  let rawSpans = [];
  if (ext && !ext.endsWith('.md') && !ext.endsWith('.txt') && !ext.endsWith('.json')) {
    try {
      rawSpans = extractFileSymbolsWithRanges(ext, rawText) || [];
    } catch {
      rawSpans = [];
    }
  }

  const spans = rawSpans
    .filter((s) => s && Number.isFinite(s.startLine) && Number.isFinite(s.endLine) && s.startLine >= 1 && s.endLine >= s.startLine && s.endLine <= lines.length)
    .sort((a, b) => a.startLine - b.startLine || (b.endLine - a.endLine))
    .filter((s, idx, arr) => idx === 0 || s.startLine > arr[idx - 1].startLine || s.endLine > arr[idx - 1].endLine);

  // Deduplicate nested spans contained strictly inside a parent span that already fits comfortably
  const topSpans = [];
  for (const s of spans) {
    const prev = topSpans[topSpans.length - 1];
    if (prev && s.startLine >= prev.startLine && s.endLine <= prev.endLine && (prev.endLine - prev.startLine + 1) <= maxLines) {
      if (s.name && prev.subNames && !prev.subNames.includes(s.name)) {
        prev.subNames.push(s.name);
      }
      continue;
    }
    topSpans.push({
      startLine: s.startLine,
      endLine: s.endLine,
      names: s.name ? [s.name] : [],
      subNames: s.name ? [s.name] : [],
    });
  }

  const chunks = [];
  const opts = { maxLines, overlapLines, maxChars, fileExports, sentinelRole };
  if (topSpans.length === 0) {
    emitWindowedRange(relPath, lines, 1, lines.length, [], opts, chunks);
    return chunks;
  }

  let cursorLine = 1;
  let i = 0;
  while (i < topSpans.length) {
    const span = topSpans[i];
    if (span.endLine < cursorLine) {
      i++;
      continue;
    }
    if (span.startLine > cursorLine) {
      emitWindowedRange(relPath, lines, cursorLine, span.startLine - 1, [], opts, chunks);
    }

    const effectiveStart = Math.max(cursorLine, span.startLine);
    let grpEnd = span.endLine;
    const grpSymbols = [...(span.subNames || span.names)];

    const spanHeight = grpEnd - effectiveStart + 1;
    const spanBody = lines.slice(effectiveStart - 1, grpEnd).join('\n');

    if (spanHeight > maxLines || spanBody.length > maxChars) {
      // Attach overlapping nested child symbols (e.g. methods inside an oversized class) per emitted window
      const overlapSpans = spans.filter((s) => s.name && s.startLine <= grpEnd && s.endLine >= effectiveStart);
      const baseSymbols = span.names && span.names.length > 0 ? span.names : grpSymbols;
      emitWindowedRange(relPath, lines, effectiveStart, grpEnd, baseSymbols, { ...opts, overlapSpans }, chunks);
      cursorLine = Math.max(cursorLine, grpEnd + 1);
      i++;
      continue;
    }

    // cAST sibling merge: combine small adjacent symbols within line & char budgets
    let j = i + 1;
    while (j < topSpans.length) {
      const nextSpan = topSpans[j];
      const gapLines = nextSpan.startLine - grpEnd - 1;
      const candidateEnd = Math.max(grpEnd, nextSpan.endLine);
      const mergedHeight = candidateEnd - effectiveStart + 1;
      if (gapLines > 6 || mergedHeight > maxLines) break;
      const mergedLen = lines.slice(effectiveStart - 1, candidateEnd).join('\n').length;
      if (mergedLen > maxChars) break;
      grpEnd = candidateEnd;
      for (const nm of nextSpan.subNames || nextSpan.names) {
        if (nm && !grpSymbols.includes(nm)) grpSymbols.push(nm);
      }
      j++;
    }

    const body = lines.slice(effectiveStart - 1, grpEnd).join('\n').trim();
    if (body.length >= 25) {
      const sig = extractFirstSignature(lines, effectiveStart, grpEnd);
      chunks.push({
        relPath,
        startLine: effectiveStart,
        endLine: grpEnd,
        chunkBodyHash: hashChunkBodySha256(body),
        textForEmbed: `${formatContextualHeader(relPath, effectiveStart, grpEnd, grpSymbols, fileExports, sig, sentinelRole)}\n${body}`,
      });
    }
    cursorLine = Math.max(cursorLine, grpEnd + 1);
    i = j;
  }

  if (cursorLine <= lines.length) {
    emitWindowedRange(relPath, lines, cursorLine, lines.length, [], opts, chunks);
  }
  return chunks;
}

export function getVectorStorePaths(wsAbsRoot, embedModel = '') {
  const safeRoot = path.resolve(typeof wsAbsRoot === 'string' && wsAbsRoot.trim() ? wsAbsRoot.trim() : process.cwd());
  const norm = process.platform === 'win32' ? safeRoot.toLowerCase() : safeRoot;
  const normEmbed = normalizeOllamaTag(embedModel || DEFAULT_GPU_CONFIG.gpuEmbedModel);
  const keyStr = (!normEmbed || normEmbed === DEFAULT_GPU_CONFIG.gpuEmbedModel)
    ? norm
    : `${norm}::embed=${normEmbed}`;
  const hash = createHash('sha1').update(keyStr).digest('hex').slice(0, 12);
  const cacheDir = getGpuCacheDir();
  return {
    legacyJsonPath: join(cacheDir, `gpu-vectors-${hash}.json`),
    metaPath: join(cacheDir, `gpu-vectors-${hash}.meta.json`),
    binPath: join(cacheDir, `gpu-vectors-${hash}.bin`),
  };
}

class TrackedVectorFilesMap extends Map {
  constructor(entries, onMutate = null) {
    super();
    this.version = 0;
    this._onMutate = typeof onMutate === 'function' ? onMutate : null;
    if (entries) {
      for (const [k, v] of entries) {
        super.set(k, v);
      }
    }
  }

  _bump() {
    this.version += 1;
    if (this._onMutate) {
      this._onMutate();
    }
  }

  set(key, value) {
    super.set(key, value);
    this._bump();
    return this;
  }

  delete(key) {
    const existed = super.delete(key);
    if (existed) this._bump();
    return existed;
  }

  clear() {
    if (this.size > 0) {
      super.clear();
      this._bump();
    }
  }
}

/**
 * Invalidates the cached SoA `flatIndex` on a workspace vector store so the next scan or save rebuilds it.
 * @param {object} store
 */
export function invalidateStoreFlatIndex(store) {
  if (store && typeof store === 'object') {
    store.flatIndex = null;
  }
}

/**
 * Builds a contiguous Structure-of-Arrays (`flatIndex`) over `store.files`:
 * - `matrix`: `Int8Array(chunkCount * dim)`
 * - `invNormFull`: `Float32Array(chunkCount)` (`1 / ||v||`)
 * - `invNormPrefix128`: `Float32Array(chunkCount)` (`1 / ||v[0..128)||` when `dim >= 256`, else `null`)
 * - `relPaths`: `string[]`, `fileIds`: `Uint32Array`, `startLines`: `Int32Array`, `endLines`: `Int32Array`
 * @param {object} store
 * @returns {object}
 */
export function buildStoreFlatIndex(store) {
  const filesMap = store?.files instanceof Map ? store.files : new Map();
  const filesVersion = typeof filesMap.version === 'number' ? filesMap.version : -1;
  let chunkCount = 0;
  let dim = 0;
  let heterogeneousDims = false;

  for (const val of filesMap.values()) {
    const chunks = val?.chunks;
    if (!Array.isArray(chunks)) continue;
    for (let i = 0; i < chunks.length; i++) {
      const vec = chunks[i]?.vec;
      const len = vec?.length || 0;
      if (len <= 0) continue;
      if (dim === 0) {
        dim = len;
      } else if (len !== dim) {
        heterogeneousDims = true;
      }
      chunkCount += 1;
    }
  }

  if (chunkCount === 0 || dim <= 0 || heterogeneousDims) {
    const emptyFlat = {
      matrix: new Int8Array(0),
      invNormFull: new Float32Array(0),
      invNormPrefix128: dim >= 256 ? new Float32Array(0) : null,
      relPaths: [],
      fileIds: new Uint32Array(0),
      startLines: new Int32Array(0),
      endLines: new Int32Array(0),
      chunkCount: 0,
      dim: Math.max(0, dim || Number(store?.dim) || 0),
      heterogeneousDims,
      _filesVersion: filesVersion,
      _filesSize: filesMap.size,
    };
    if (store && typeof store === 'object') {
      store.flatIndex = emptyFlat;
    }
    return emptyFlat;
  }

  const matrix = new Int8Array(chunkCount * dim);
  const invNormFull = new Float32Array(chunkCount);
  const hasPrefix128 = dim >= 256;
  const invNormPrefix128 = hasPrefix128 ? new Float32Array(chunkCount) : null;
  const relPaths = [];
  const fileIds = new Uint32Array(chunkCount);
  const startLines = new Int32Array(chunkCount);
  const endLines = new Int32Array(chunkCount);

  let cIdx = 0;
  for (const [rel, val] of filesMap.entries()) {
    const chunks = val?.chunks;
    if (!Array.isArray(chunks) || chunks.length === 0) continue;
    let fileId = -1;
    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i];
      const rawVec = ch?.vec;
      if (!rawVec || rawVec.length !== dim) continue;
      if (fileId === -1) {
        fileId = relPaths.length;
        relPaths.push(rel);
      }
      const qVec = rawVec instanceof Int8Array ? rawVec : quantizeUnitToInt8(rawVec);
      const base = cIdx * dim;
      matrix.set(qVec, base);

      let sumFull = 0;
      if (hasPrefix128) {
        let sumPref = 0;
        for (let d = 0; d < 128; d++) {
          const v = matrix[base + d];
          sumPref += v * v;
        }
        invNormPrefix128[cIdx] = sumPref > 0 ? 1 / Math.sqrt(sumPref) : 0;
        sumFull = sumPref;
        for (let d = 128; d < dim; d++) {
          const v = matrix[base + d];
          sumFull += v * v;
        }
      } else {
        for (let d = 0; d < dim; d++) {
          const v = matrix[base + d];
          sumFull += v * v;
        }
      }
      invNormFull[cIdx] = sumFull > 0 ? 1 / Math.sqrt(sumFull) : 0;
      fileIds[cIdx] = fileId;
      startLines[cIdx] = Number(ch.startLine) || 1;
      endLines[cIdx] = Number(ch.endLine) || startLines[cIdx];
      cIdx += 1;
    }
  }

  const flatIndex = {
    matrix,
    invNormFull,
    invNormPrefix128,
    relPaths,
    fileIds,
    startLines,
    endLines,
    chunkCount: cIdx,
    dim,
    heterogeneousDims: false,
    _filesVersion: filesVersion,
    _filesSize: filesMap.size,
  };
  if (store && typeof store === 'object') {
    store.flatIndex = flatIndex;
  }
  return flatIndex;
}

/**
 * Returns an up-to-date SoA `flatIndex` for `store`, rebuilding automatically if invalidated or mutated.
 * @param {object} store
 * @returns {object}
 */
export function ensureStoreFlatIndex(store) {
  if (!store || typeof store !== 'object') {
    return buildStoreFlatIndex({ files: new Map() });
  }
  const filesMap = store.files;
  const curVersion = typeof filesMap?.version === 'number' ? filesMap.version : -1;
  const curSize = filesMap instanceof Map ? filesMap.size : 0;
  const existing = store.flatIndex;
  if (
    existing &&
    existing._filesSize === curSize &&
    (curVersion < 0 || existing._filesVersion === curVersion)
  ) {
    return existing;
  }
  return buildStoreFlatIndex(store);
}

function packWorkspaceVectorStoreForSave(store) {
  let totalDims = 0;
  let firstVecDim = 0;
  for (const val of store.files.values()) {
    for (const c of val.chunks || []) {
      if (c?.vec?.length > 0) {
        totalDims += c.vec.length;
        if (!firstVecDim) firstVecDim = c.vec.length;
      }
    }
  }

  const packed = new Int8Array(totalDims);
  const metaFiles = {};
  let cursor = 0;
  let totalChunks = 0;

  for (const [rel, val] of store.files.entries()) {
    const chunkTuples = [];
    for (const c of val.chunks || []) {
      const len = c?.vec?.length || 0;
      if (!len) continue;
      const qVec = quantizeUnitToInt8(c.vec);
      c.vec = qVec;
      packed.set(qVec, cursor);
      chunkTuples.push([c.startLine, c.endLine, cursor, len]);
      cursor += len;
      totalChunks += 1;
    }
    if (chunkTuples.length > 0 || val.sha1) {
      metaFiles[rel] = { s: val.sha1 || '', c: chunkTuples };
    }
  }
  store.totalChunks = totalChunks;
  if (firstVecDim > 0) {
    store.dim = firstVecDim;
  }
  buildStoreFlatIndex(store);
  return { packed, cursor, firstVecDim, metaFiles };
}

function buildWorkspaceVectorMetaPayload(wsAbsRoot, store, firstVecDim, metaFiles) {
  return {
    format: 'i8bin-v2',
    workspace: wsAbsRoot,
    model: store.model,
    dim: firstVecDim || store.dim || 0,
    nativeDim: store.nativeDim || 0,
    configuredDim: store.configuredDim ?? (Number(loadGpuConfig().gpuEmbedDim || 0) || 0),
    updatedAt: new Date().toISOString(),
    files: metaFiles,
  };
}

export function saveWorkspaceVectorStore(wsAbsRoot, store, saveOpts = {}) {
  try {
    const targetDir = store?.metaPath ? path.dirname(store.metaPath) : getGpuCacheDir();
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    let saveError = null;
    withFileLockSync(store.metaPath, () => {
      if (saveOpts?.merge && typeof saveOpts.merge === 'object') {
        mergeExternalDiskVectorEntries(store, wsAbsRoot, saveOpts.merge.embedModel || store.model, {
          updatedRels: saveOpts.merge.updatedRels,
          removedRels: saveOpts.merge.removedRels,
          cacheDir: saveOpts.merge.cacheDir || targetDir,
          cfgOverride: saveOpts.merge.cfgOverride || null,
        });
      }

      const { packed, cursor, firstVecDim, metaFiles } = packWorkspaceVectorStoreForSave(store);

      const tmpBin = `${store.binPath}.${process.pid}.${Date.now()}.tmp`;
      const bakBin = `${store.binPath}.${process.pid}.${Date.now()}.bak`;
      let hadOldBin = false;
      try {
        if (existsSync(store.binPath)) {
          try {
            copyFileSync(store.binPath, bakBin);
            hadOldBin = true;
          } catch {}
        }
        writeFileSync(tmpBin, Buffer.from(packed.buffer, packed.byteOffset, cursor));
        let renameErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            renameSync(tmpBin, store.binPath);
            renameErr = null;
            break;
          } catch (err) {
            renameErr = err;
            if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 2) {
              sleepSync(25 * (attempt + 1));
              continue;
            }
            throw err;
          }
        }
        if (renameErr) throw renameErr;

        try {
          atomicWriteJsonSync(
            store.metaPath,
            buildWorkspaceVectorMetaPayload(wsAbsRoot, store, firstVecDim, metaFiles),
            { spaces: 0 }
          );
        } catch (metaErr) {
          // Restore previous .bin to keep .bin and .meta.json consistent on meta write failure
          if (hadOldBin && existsSync(bakBin)) {
            try {
              renameSync(bakBin, store.binPath);
            } catch {}
          } else if (!hadOldBin && existsSync(store.binPath)) {
            try {
              unlinkSync(store.binPath);
            } catch {}
          }
          throw metaErr;
        }
        try {
          store.metaMtimeMs = statSync(store.metaPath).mtimeMs;
        } catch {}

        if (store.legacyJsonPath && existsSync(store.legacyJsonPath)) {
          try {
            unlinkSync(store.legacyJsonPath);
          } catch {}
        }
      } catch (innerErr) {
        saveError = innerErr;
      } finally {
        if (existsSync(tmpBin)) {
          try {
            unlinkSync(tmpBin);
          } catch {}
        }
        if (existsSync(bakBin)) {
          try {
            unlinkSync(bakBin);
          } catch {}
        }
      }
    });
    if (saveError) {
      store.lastSaveError = saveError?.message || String(saveError);
      return { ok: false, error: store.lastSaveError };
    }
    store.lastSaveError = '';
    return { ok: true };
  } catch (err) {
    if (store && typeof store === 'object') {
      store.lastSaveError = err?.message || String(err);
    }
    return { ok: false, error: err?.message || String(err) };
  }
}

async function saveWorkspaceVectorStoreAsync(wsAbsRoot, store, saveOpts = {}) {
  try {
    const targetDir = store?.metaPath ? path.dirname(store.metaPath) : getGpuCacheDir();
    await fsp.mkdir(targetDir, { recursive: true });
    let saveError = null;
    await withFileLockAsync(store.metaPath, async () => {
      if (saveOpts?.merge && typeof saveOpts.merge === 'object') {
        await mergeExternalDiskVectorEntriesAsync(store, wsAbsRoot, saveOpts.merge.embedModel || store.model, {
          updatedRels: saveOpts.merge.updatedRels,
          removedRels: saveOpts.merge.removedRels,
          cacheDir: saveOpts.merge.cacheDir || targetDir,
          cfgOverride: saveOpts.merge.cfgOverride || null,
          _alreadyLocked: true,
        });
      }

      const { packed, cursor, firstVecDim, metaFiles } = packWorkspaceVectorStoreForSave(store);

      const suffix = `${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}`;
      const tmpBin = `${store.binPath}.${suffix}.tmp`;
      const bakBin = `${store.binPath}.${suffix}.bak`;
      let hadOldBin = false;
      try {
        if (await pathExistsAsync(store.binPath)) {
          try {
            await fsp.copyFile(store.binPath, bakBin);
            hadOldBin = true;
          } catch {}
        }
        await fsp.writeFile(tmpBin, Buffer.from(packed.buffer, packed.byteOffset, cursor));
        await renameWithWinRetryAsync(tmpBin, store.binPath, 3, 25);

        try {
          await atomicWriteJsonAsync(
            store.metaPath,
            buildWorkspaceVectorMetaPayload(wsAbsRoot, store, firstVecDim, metaFiles),
            { spaces: 0 }
          );
        } catch (metaErr) {
          // Restore previous .bin to keep .bin and .meta.json consistent on meta write failure
          if (hadOldBin && await pathExistsAsync(bakBin)) {
            try {
              await renameWithWinRetryAsync(bakBin, store.binPath, 3, 25);
            } catch {
              try {
                await fsp.copyFile(bakBin, store.binPath);
              } catch {}
            }
          } else if (!hadOldBin && await pathExistsAsync(store.binPath)) {
            try {
              await removePathWithRetryAsync(store.binPath);
            } catch {}
          }
          throw metaErr;
        }
        const metaSt = await statOrNullAsync(store.metaPath);
        if (metaSt) store.metaMtimeMs = metaSt.mtimeMs;

        if (store.legacyJsonPath && await pathExistsAsync(store.legacyJsonPath)) {
          try {
            await fsp.unlink(store.legacyJsonPath);
          } catch {}
        }
      } catch (innerErr) {
        saveError = innerErr;
      } finally {
        if (await pathExistsAsync(tmpBin)) {
          try {
            await fsp.unlink(tmpBin);
          } catch {}
        }
        if (await pathExistsAsync(bakBin)) {
          try {
            await fsp.unlink(bakBin);
          } catch {}
        }
      }
    });
    if (saveError) {
      store.lastSaveError = saveError?.message || String(saveError);
      return { ok: false, error: store.lastSaveError };
    }
    store.lastSaveError = '';
    return { ok: true };
  } catch (err) {
    if (store && typeof store === 'object') {
      store.lastSaveError = err?.message || String(err);
    }
    return { ok: false, error: err?.message || String(err) };
  }
}

function readFileWithWinRetry(filePath) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return readFileSync(filePath);
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 2) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function resolveWorkspaceVectorStoreInfo(wsAbsRoot, embedModel, cacheDir = '') {
  const absRoot = path.resolve(typeof wsAbsRoot === 'string' && wsAbsRoot.trim() ? wsAbsRoot.trim() : process.cwd());
  const normEmbed = normalizeOllamaTag(embedModel || DEFAULT_GPU_CONFIG.gpuEmbedModel);
  const normWs = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const cacheKey = `${cacheDir ? `${cacheDir}::` : ''}${normWs}::${normEmbed}`;
  const basePaths = getVectorStorePaths(absRoot, embedModel);
  const paths = cacheDir
    ? {
        legacyJsonPath: join(cacheDir, path.basename(basePaths.legacyJsonPath)),
        metaPath: join(cacheDir, path.basename(basePaths.metaPath)),
        binPath: join(cacheDir, path.basename(basePaths.binPath)),
      }
    : basePaths;
  return { absRoot, cacheKey, paths };
}

function hydrateWorkspaceVectorFiles(meta, binBuf, files) {
  let totalChunks = 0;
  let storedDim = Number(meta.dim || 0);
  const storedNativeDim = Number(meta.nativeDim || 0);
  const storedConfiguredDim = Number(meta.configuredDim || 0);
  const ab = binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength);
  const allInt8 = new Int8Array(ab);

  for (const [rel, fData] of Object.entries(meta.files)) {
    const tuples = fData?.c;
    if (!fData || !Array.isArray(tuples)) continue;
    const chunks = [];
    for (const t of tuples) {
      if (!Array.isArray(t) || t.length < 4) continue;
      const [startLine, endLine, offset, len] = t;
      if (offset < 0 || len <= 0 || offset + len > allInt8.length) continue;
      if (!storedDim) storedDim = len;
      chunks.push({
        startLine,
        endLine,
        vec: allInt8.subarray(offset, offset + len),
      });
    }
    if (chunks.length > 0) {
      files.set(rel, { sha1: fData.s || '', chunks });
      totalChunks += chunks.length;
    }
  }
  return { totalChunks, storedDim, storedNativeDim, storedConfiguredDim };
}

export function loadWorkspaceVectorStore(wsAbsRoot, embedModel, { cacheDir = '', forceReload = false, skipCache = false, cfgOverride = null, skipPurgeOnMismatch = false } = {}) {
  const { cacheKey, paths } = resolveWorkspaceVectorStoreInfo(wsAbsRoot, embedModel, cacheDir);
  if (isGpuModelDisabled(embedModel)) {
    const emptyFiles = new TrackedVectorFilesMap();
    const emptySlot = {
      model: embedModel,
      dim: 0,
      nativeDim: 0,
      configuredDim: 0,
      metaMtimeMs: 0,
      files: emptyFiles,
      totalChunks: 0,
      flatIndex: null,
      metaPath: paths.metaPath,
      binPath: paths.binPath,
      legacyJsonPath: paths.legacyJsonPath,
    };
    buildStoreFlatIndex(emptySlot);
    return emptySlot;
  }
  let diskMetaMtimeMs = 0;
  try {
    if (existsSync(paths.metaPath)) {
      diskMetaMtimeMs = statSync(paths.metaPath).mtimeMs;
    }
  } catch {}

  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();

  if (!forceReload) {
    const mem = ramVectorCache.get(cacheKey);
    const memDimOk = isVectorStoreDimCompatible(mem, embedModel, cfg);
    if (mem && sameEmbedModel(mem.model, embedModel) && mem.metaMtimeMs === diskMetaMtimeMs && memDimOk) return mem;
  }

  let slot = null;
  const files = new TrackedVectorFilesMap(null, () => {
    if (slot) slot.flatIndex = null;
  });
  let totalChunks = 0;
  let storedDim = 0;
  let storedNativeDim = 0;
  let storedConfiguredDim = 0;
  let loadedFromBinary = false;
  let loadFailed = false;

  const metaExistsBefore = existsSync(paths.metaPath);
  const binExistsBefore = existsSync(paths.binPath);
  if (metaExistsBefore && binExistsBefore) {
    try {
      withFileLockSync(paths.metaPath, () => {
        if (!existsSync(paths.metaPath) || !existsSync(paths.binPath)) {
          if (existsSync(paths.metaPath) || existsSync(paths.binPath)) {
            loadFailed = true;
          } else {
            diskMetaMtimeMs = 0;
          }
          return;
        }
        try {
          diskMetaMtimeMs = statSync(paths.metaPath).mtimeMs;
        } catch {}
        const meta = safeReadJsonSync(paths.metaPath, () => null, { selfHeal: false });
        const dimCompatible = isVectorStoreDimCompatible(meta, embedModel, cfg);
        if (meta && meta.format === 'i8bin-v2' && sameEmbedModel(meta.model, embedModel) && dimCompatible && meta.files && typeof meta.files === 'object') {
          try {
            const binBuf = readFileWithWinRetry(paths.binPath);
            const hydrated = hydrateWorkspaceVectorFiles(meta, binBuf, files);
            totalChunks = hydrated.totalChunks;
            storedDim = hydrated.storedDim;
            storedNativeDim = hydrated.storedNativeDim;
            storedConfiguredDim = hydrated.storedConfiguredDim;
            loadedFromBinary = true;
          } catch {
            files.clear();
            totalChunks = 0;
            storedDim = 0;
            storedNativeDim = 0;
            storedConfiguredDim = 0;
            loadFailed = true;
          }
        } else if (!skipPurgeOnMismatch && meta && (meta.format !== 'i8bin-v2' || !sameEmbedModel(meta.model, embedModel) || !dimCompatible)) {
          // Stale vector store (old f32bin-v1, replaced embed model, or changed MRL dim): auto-purge so index rebuilds compact i8bin-v2
          for (const oldPath of [paths.binPath, paths.metaPath]) {
            try {
              if (existsSync(oldPath)) unlinkSync(oldPath);
            } catch {}
          }
          diskMetaMtimeMs = 0;
        } else {
          // Transient read/parse failure or unpurged mismatch: never poison RAM cache with real disk mtime
          loadFailed = true;
        }
      });
    } catch {
      files.clear();
      totalChunks = 0;
      storedDim = 0;
      storedNativeDim = 0;
      storedConfiguredDim = 0;
      loadFailed = true;
    }
  } else if (metaExistsBefore || binExistsBefore) {
    loadFailed = true;
  }

  if (loadFailed) {
    diskMetaMtimeMs = 0;
    storedDim = 0;
    storedNativeDim = 0;
    storedConfiguredDim = 0;
  }

  if (!loadedFromBinary && !loadFailed && existsSync(paths.legacyJsonPath)) {
    try {
      unlinkSync(paths.legacyJsonPath);
    } catch {}
  }

  slot = {
    model: embedModel,
    dim: storedDim,
    nativeDim: storedNativeDim,
    configuredDim: storedConfiguredDim || Number(cfg.gpuEmbedDim || 0) || 0,
    metaMtimeMs: diskMetaMtimeMs,
    files,
    totalChunks,
    flatIndex: null,
    metaPath: paths.metaPath,
    binPath: paths.binPath,
    legacyJsonPath: paths.legacyJsonPath,
  };
  buildStoreFlatIndex(slot);

  if (!skipCache && !loadFailed) {
    ramVectorCache.set(cacheKey, slot);
  }
  return slot;
}

async function loadWorkspaceVectorStoreAsync(wsAbsRoot, embedModel, { cacheDir = '', forceReload = false, skipCache = false, cfgOverride = null, skipPurgeOnMismatch = false, _alreadyLocked = false } = {}) {
  const { cacheKey, paths } = resolveWorkspaceVectorStoreInfo(wsAbsRoot, embedModel, cacheDir);
  if (isGpuModelDisabled(embedModel)) {
    const emptyFiles = new TrackedVectorFilesMap();
    const emptySlot = {
      model: embedModel,
      dim: 0,
      nativeDim: 0,
      configuredDim: 0,
      metaMtimeMs: 0,
      files: emptyFiles,
      totalChunks: 0,
      flatIndex: null,
      metaPath: paths.metaPath,
      binPath: paths.binPath,
      legacyJsonPath: paths.legacyJsonPath,
    };
    buildStoreFlatIndex(emptySlot);
    return emptySlot;
  }
  const preMetaStat = await statOrNullAsync(paths.metaPath);
  let diskMetaMtimeMs = preMetaStat ? preMetaStat.mtimeMs : 0;

  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();

  if (!forceReload) {
    const mem = ramVectorCache.get(cacheKey);
    const memDimOk = isVectorStoreDimCompatible(mem, embedModel, cfg);
    if (mem && sameEmbedModel(mem.model, embedModel) && mem.metaMtimeMs === diskMetaMtimeMs && memDimOk) return mem;
  }

  let slot = null;
  const files = new TrackedVectorFilesMap(null, () => {
    if (slot) slot.flatIndex = null;
  });
  let totalChunks = 0;
  let storedDim = 0;
  let storedNativeDim = 0;
  let storedConfiguredDim = 0;
  let loadedFromBinary = false;
  let loadFailed = false;

  const metaExistsBefore = Boolean(preMetaStat);
  const binExistsBefore = await pathExistsAsync(paths.binPath);
  if (metaExistsBefore && binExistsBefore) {
    const loadUnderLock = async () => {
      const [metaNow, binNow] = await Promise.all([
        statOrNullAsync(paths.metaPath),
        pathExistsAsync(paths.binPath),
      ]);
      if (!metaNow || !binNow) {
        if (metaNow || binNow) {
          loadFailed = true;
        } else {
          diskMetaMtimeMs = 0;
        }
        return;
      }
      diskMetaMtimeMs = metaNow.mtimeMs;
      const meta = await safeReadJsonNoHealAsync(paths.metaPath);
      const dimCompatible = isVectorStoreDimCompatible(meta, embedModel, cfg);
      if (meta && meta.format === 'i8bin-v2' && sameEmbedModel(meta.model, embedModel) && dimCompatible && meta.files && typeof meta.files === 'object') {
        try {
          const binBuf = await readFileWithWinRetryAsync(paths.binPath);
          const hydrated = hydrateWorkspaceVectorFiles(meta, binBuf, files);
          totalChunks = hydrated.totalChunks;
          storedDim = hydrated.storedDim;
          storedNativeDim = hydrated.storedNativeDim;
          storedConfiguredDim = hydrated.storedConfiguredDim;
          loadedFromBinary = true;
        } catch {
          files.clear();
          totalChunks = 0;
          storedDim = 0;
          storedNativeDim = 0;
          storedConfiguredDim = 0;
          loadFailed = true;
        }
      } else if (!skipPurgeOnMismatch && meta && (meta.format !== 'i8bin-v2' || !sameEmbedModel(meta.model, embedModel) || !dimCompatible)) {
        for (const oldPath of [paths.binPath, paths.metaPath]) {
          try {
            if (await pathExistsAsync(oldPath)) await fsp.unlink(oldPath);
          } catch {}
        }
        diskMetaMtimeMs = 0;
      } else {
        loadFailed = true;
      }
    };

    try {
      if (_alreadyLocked) {
        await loadUnderLock();
      } else {
        await withFileLockAsync(paths.metaPath, loadUnderLock);
      }
    } catch {
      files.clear();
      totalChunks = 0;
      storedDim = 0;
      storedNativeDim = 0;
      storedConfiguredDim = 0;
      loadFailed = true;
    }
  } else if (metaExistsBefore || binExistsBefore) {
    loadFailed = true;
  }

  if (loadFailed) {
    diskMetaMtimeMs = 0;
    storedDim = 0;
    storedNativeDim = 0;
    storedConfiguredDim = 0;
  }

  if (!loadedFromBinary && !loadFailed && await pathExistsAsync(paths.legacyJsonPath)) {
    try {
      await fsp.unlink(paths.legacyJsonPath);
    } catch {}
  }

  slot = {
    model: embedModel,
    dim: storedDim,
    nativeDim: storedNativeDim,
    configuredDim: storedConfiguredDim || Number(cfg.gpuEmbedDim || 0) || 0,
    metaMtimeMs: diskMetaMtimeMs,
    files,
    totalChunks,
    flatIndex: null,
    metaPath: paths.metaPath,
    binPath: paths.binPath,
    legacyJsonPath: paths.legacyJsonPath,
  };
  buildStoreFlatIndex(slot);

  if (!skipCache && !loadFailed) {
    ramVectorCache.set(cacheKey, slot);
  }
  return slot;
}

function mergeExternalDiskVectorEntries(store, wsAbsRoot, embedModel, { updatedRels = null, removedRels = null, cacheDir = '', cfgOverride = null } = {}) {
  try {
    if (!store?.metaPath || !existsSync(store.metaPath)) return;
    const curMtime = statSync(store.metaPath).mtimeMs;
    if (curMtime === store.metaMtimeMs) return;
    const effectiveCacheDir = cacheDir || (store.metaPath ? path.dirname(store.metaPath) : '');
    const diskStore = loadWorkspaceVectorStore(wsAbsRoot, embedModel, {
      cacheDir: effectiveCacheDir,
      forceReload: true,
      skipCache: true,
      cfgOverride,
      skipPurgeOnMismatch: true,
    });
    let mergedAny = false;
    for (const [rel, val] of diskStore.files.entries()) {
      if (updatedRels?.has(rel) || removedRels?.has(rel)) continue;
      store.files.set(rel, val);
      mergedAny = true;
    }
    if (mergedAny) {
      invalidateStoreFlatIndex(store);
    }
    store.metaMtimeMs = diskStore.metaMtimeMs;
  } catch {}
}

async function mergeExternalDiskVectorEntriesAsync(store, wsAbsRoot, embedModel, { updatedRels = null, removedRels = null, cacheDir = '', cfgOverride = null, _alreadyLocked = false } = {}) {
  try {
    if (!store?.metaPath) return;
    const st = await statOrNullAsync(store.metaPath);
    if (!st || st.mtimeMs === store.metaMtimeMs) return;
    const effectiveCacheDir = cacheDir || (store.metaPath ? path.dirname(store.metaPath) : '');
    const diskStore = await loadWorkspaceVectorStoreAsync(wsAbsRoot, embedModel, {
      cacheDir: effectiveCacheDir,
      forceReload: true,
      skipCache: true,
      cfgOverride,
      skipPurgeOnMismatch: true,
      _alreadyLocked,
    });
    let mergedAny = false;
    for (const [rel, val] of diskStore.files.entries()) {
      if (updatedRels?.has(rel) || removedRels?.has(rel)) continue;
      store.files.set(rel, val);
      mergedAny = true;
    }
    if (mergedAny) {
      invalidateStoreFlatIndex(store);
    }
    store.metaMtimeMs = diskStore.metaMtimeMs;
  } catch {}
}

/**
 * Инкрементально индексирует файлы из RAM-кэша (только новые или изменённые по SHA1) в векторное хранилище GPU.
 * @param {string} wsAbsRoot
 * @param {Map<string, object>} ramFilesMap Map<relPath, { buf, ext }>
 * @param {object} [options={}]
 */
const inFlightWsVectorLocks = new Map();

export async function indexWorkspaceVectors(wsAbsRoot, ramFilesMap, options = {}) {
  const cfg = options?.cfgOverride ? loadGpuConfig(options.cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuEmbedModel)) {
    return { ok: false, disabled: true, error: 'GPU embed model disabled' };
  }
  if (!isGpuEmbedEnabled(cfg)) {
    return { ok: false, error: 'GPU semantic search disabled' };
  }
  const absRoot = path.resolve(wsAbsRoot);
  const lockKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const prev = inFlightWsVectorLocks.get(lockKey) || Promise.resolve();
  const runPromise = prev
    .catch(() => {})
    .then(() => indexWorkspaceVectorsLocked(absRoot, ramFilesMap, options));
  let lockTail;
  const tracked = runPromise.finally(() => {
    if (inFlightWsVectorLocks.get(lockKey) === lockTail) {
      inFlightWsVectorLocks.delete(lockKey);
    }
  });
  lockTail = tracked.catch(() => {});
  inFlightWsVectorLocks.set(lockKey, lockTail);
  return tracked;
}

const MAX_BLOB_CACHE_FILES = 3000;
const MAX_BLOB_CACHE_CHUNKS = 12000;
const ramBlobVectorCache = new Map(); // metaPath -> { model, dim, metaMtimeMs, metaPath, binPath, blobs: Map, chunks: Map }

export function getVectorBlobCachePaths(embedModel = '', dim = 0, { cacheDir = '' } = {}) {
  const normEmbed = normalizeOllamaTag(embedModel || DEFAULT_GPU_CONFIG.gpuEmbedModel);
  const dimPart = /qwen3/i.test(normEmbed)
    ? (Number(dim) > 0 ? Number(dim) : (Number(loadGpuConfig().gpuEmbedDim) || 512))
    : 'native';
  const keyHash = createHash('sha1').update(`${normEmbed}::dim=${dimPart}`).digest('hex').slice(0, 12);
  const dir = cacheDir || getGpuCacheDir();
  return {
    metaPath: join(dir, `gpu-vector-blobs-${keyHash}.meta.json`),
    binPath: join(dir, `gpu-vector-blobs-${keyHash}.bin`),
  };
}

function hydrateVectorBlobCache(meta, binBuf, maxDim, blobs, chunks) {
  const metaDim = Number(meta?.dim || 0);
  const ab = binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength);
  const allInt8 = new Int8Array(ab);
  let expectedVecLen = metaDim > 0 ? metaDim : 0;

  if (meta.blobs && typeof meta.blobs === 'object') {
    for (const [bHash, entry] of Object.entries(meta.blobs)) {
      if (!entry || !Array.isArray(entry.c)) continue;
      const restoredChunks = [];
      let dimMismatch = false;
      for (const t of entry.c) {
        if (!Array.isArray(t) || t.length < 4) continue;
        const [startLine, endLine, offset, len] = t;
        if (offset < 0 || len <= 0 || offset + len > allInt8.length) continue;
        if (maxDim > 0 && len > maxDim) {
          dimMismatch = true;
          break;
        }
        if (!expectedVecLen) expectedVecLen = len;
        if (len !== expectedVecLen) {
          dimMismatch = true;
          break;
        }
        restoredChunks.push({
          startLine,
          endLine,
          vec: allInt8.subarray(offset, offset + len),
        });
      }
      if (!dimMismatch && restoredChunks.length > 0 && restoredChunks.length === entry.c.length) {
        blobs.set(bHash, {
          nativeDim: Number(entry.d || 0),
          lastUsedMs: Number(entry.t || 0),
          chunks: restoredChunks,
        });
      }
    }
  }

  if (meta.chunks && typeof meta.chunks === 'object') {
    for (const [cHash, entry] of Object.entries(meta.chunks)) {
      const tuple = entry?.v;
      if (!Array.isArray(tuple) || tuple.length < 2) continue;
      const [offset, len] = tuple;
      if (offset < 0 || len <= 0 || offset + len > allInt8.length) continue;
      if (maxDim > 0 && len > maxDim) continue;
      if (!expectedVecLen) expectedVecLen = len;
      if (len !== expectedVecLen) continue;
      chunks.set(cHash, {
        lastUsedMs: Number(entry.t || 0),
        vec: allInt8.subarray(offset, offset + len),
      });
    }
  }
  return expectedVecLen || metaDim || 0;
}

function isVectorBlobMetaValid(meta, embedModel, maxDim) {
  const metaDim = Number(meta?.dim || 0);
  return Boolean(
    meta &&
    meta.format === 'i8blob-v1' &&
    sameEmbedModel(meta.model, embedModel) &&
    Number.isFinite(metaDim) &&
    metaDim >= 0 &&
    !(maxDim > 0 && metaDim > maxDim)
  );
}

async function loadVectorBlobCacheAsync(embedModel, dim = 0, { cacheDir = '' } = {}) {
  const paths = getVectorBlobCachePaths(embedModel, dim, { cacheDir });
  const preMetaStat = await statOrNullAsync(paths.metaPath);
  let diskMtime = preMetaStat ? preMetaStat.mtimeMs : 0;

  const mem = ramBlobVectorCache.get(paths.metaPath);
  if (mem && sameEmbedModel(mem.model, embedModel) && mem.metaMtimeMs === diskMtime) {
    return mem;
  }

  const blobs = new Map();
  const chunks = new Map();
  const maxDim = Number(dim) || 0;
  let storedDim = 0;
  let loadFailed = false;

  const metaExistsBefore = Boolean(preMetaStat);
  const binExistsBefore = await pathExistsAsync(paths.binPath);
  if (metaExistsBefore && binExistsBefore) {
    try {
      await withFileLockAsync(paths.metaPath, async () => {
        const [metaNow, binNow] = await Promise.all([
          statOrNullAsync(paths.metaPath),
          pathExistsAsync(paths.binPath),
        ]);
        if (!metaNow || !binNow) {
          if (metaNow || binNow) {
            loadFailed = true;
          } else {
            diskMtime = 0;
          }
          return;
        }
        diskMtime = metaNow.mtimeMs;
        const meta = await safeReadJsonNoHealAsync(paths.metaPath);
        if (!isVectorBlobMetaValid(meta, embedModel, maxDim)) {
          loadFailed = true;
          return;
        }
        const binBuf = await readFileWithWinRetryAsync(paths.binPath);
        storedDim = hydrateVectorBlobCache(meta, binBuf, maxDim, blobs, chunks);
      });
    } catch {
      blobs.clear();
      chunks.clear();
      loadFailed = true;
    }
  } else if (metaExistsBefore || binExistsBefore) {
    loadFailed = true;
  }

  if (loadFailed) {
    diskMtime = 0;
    storedDim = 0;
  }

  const slot = {
    model: embedModel,
    dim: storedDim,
    metaMtimeMs: diskMtime,
    metaPath: paths.metaPath,
    binPath: paths.binPath,
    blobs,
    chunks,
  };
  if (!loadFailed) {
    ramBlobVectorCache.set(paths.metaPath, slot);
  }
  return slot;
}

function pruneMapByTimestamp(mapObj, maxEntries) {
  if (!(mapObj instanceof Map) || mapObj.size <= maxEntries) return;
  const sorted = Array.from(mapObj.entries()).sort((a, b) => (a[1]?.lastUsedMs || 0) - (b[1]?.lastUsedMs || 0));
  const dropCount = mapObj.size - maxEntries;
  for (let i = 0; i < dropCount; i++) {
    mapObj.delete(sorted[i][0]);
  }
}

function packVectorBlobCacheForSave(blobCache) {
  pruneMapByTimestamp(blobCache.blobs, MAX_BLOB_CACHE_FILES);
  pruneMapByTimestamp(blobCache.chunks, MAX_BLOB_CACHE_CHUNKS);

  let totalDims = 0;
  let firstDim = 0;
  for (const b of blobCache.blobs.values()) {
    for (const c of b?.chunks || []) {
      if (c?.vec?.length > 0) {
        totalDims += c.vec.length;
        if (!firstDim) firstDim = c.vec.length;
      }
    }
  }
  for (const ch of blobCache.chunks.values()) {
    if (ch?.vec?.length > 0) {
      totalDims += ch.vec.length;
      if (!firstDim) firstDim = ch.vec.length;
    }
  }
  if (!firstDim) {
    firstDim = Number(blobCache.dim || 0);
  }

  const packed = new Int8Array(totalDims);
  let cursor = 0;
  const metaBlobs = {};
  for (const [bHash, b] of blobCache.blobs.entries()) {
    const tuples = [];
    for (const c of b?.chunks || []) {
      const len = c?.vec?.length || 0;
      if (!len) continue;
      const qVec = quantizeUnitToInt8(c.vec);
      c.vec = qVec;
      packed.set(qVec, cursor);
      tuples.push([c.startLine, c.endLine, cursor, len]);
      cursor += len;
    }
    if (tuples.length > 0) {
      metaBlobs[bHash] = { d: b.nativeDim || 0, t: b.lastUsedMs || Date.now(), c: tuples };
    }
  }

  const metaChunks = {};
  for (const [cHash, ch] of blobCache.chunks.entries()) {
    const len = ch?.vec?.length || 0;
    if (!len) continue;
    const qVec = quantizeUnitToInt8(ch.vec);
    ch.vec = qVec;
    packed.set(qVec, cursor);
    metaChunks[cHash] = { t: ch.lastUsedMs || Date.now(), v: [cursor, len] };
    cursor += len;
  }

  return { packed, cursor, firstDim, metaBlobs, metaChunks };
}

async function saveVectorBlobCacheAsync(blobCache) {
  if (!blobCache || !blobCache.metaPath || !blobCache.binPath) return;
  try {
    const dir = path.dirname(blobCache.metaPath);
    await fsp.mkdir(dir, { recursive: true });
    const { packed, cursor, firstDim, metaBlobs, metaChunks } = packVectorBlobCacheForSave(blobCache);

    let blobSaveErr = null;
    await withFileLockAsync(blobCache.metaPath, async () => {
      const suffix = `${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}`;
      const tmpBin = `${blobCache.binPath}.${suffix}.tmp`;
      const bakBin = `${blobCache.binPath}.${suffix}.bak`;
      let hadOldBin = false;
      try {
        if (await pathExistsAsync(blobCache.binPath)) {
          try {
            await fsp.copyFile(blobCache.binPath, bakBin);
            hadOldBin = true;
          } catch {}
        }
        await fsp.writeFile(tmpBin, Buffer.from(packed.buffer, packed.byteOffset, cursor));
        await renameWithWinRetryAsync(tmpBin, blobCache.binPath, 3, 25);
        try {
          await atomicWriteJsonAsync(
            blobCache.metaPath,
            {
              format: 'i8blob-v1',
              model: blobCache.model,
              dim: firstDim || 0,
              updatedAt: new Date().toISOString(),
              blobs: metaBlobs,
              chunks: metaChunks,
            },
            { spaces: 0 }
          );
        } catch (metaErr) {
          if (hadOldBin && await pathExistsAsync(bakBin)) {
            try {
              await renameWithWinRetryAsync(bakBin, blobCache.binPath, 3, 25);
            } catch {
              try { await fsp.copyFile(bakBin, blobCache.binPath); } catch {}
            }
          } else if (!hadOldBin && await pathExistsAsync(blobCache.binPath)) {
            try { await removePathWithRetryAsync(blobCache.binPath); } catch {}
          }
          throw metaErr;
        }
        const metaSt = await statOrNullAsync(blobCache.metaPath);
        if (metaSt) {
          blobCache.metaMtimeMs = metaSt.mtimeMs;
          blobCache.dim = firstDim || blobCache.dim || 0;
        }
      } catch (innerErr) {
        blobSaveErr = innerErr;
      } finally {
        if (await pathExistsAsync(tmpBin)) {
          try { await fsp.unlink(tmpBin); } catch {}
        }
        if (await pathExistsAsync(bakBin)) {
          try { await fsp.unlink(bakBin); } catch {}
        }
      }
    });
    if (blobCache && typeof blobCache === 'object') {
      blobCache.lastSaveError = blobSaveErr ? (blobSaveErr?.message || String(blobSaveErr)) : '';
    }
  } catch (err) {
    if (blobCache && typeof blobCache === 'object') {
      blobCache.lastSaveError = err?.message || String(err);
    }
  }
}

async function indexWorkspaceVectorsLocked(absRoot, ramFilesMap, options = {}) {
  const {
    maxNewFiles = 200,
    cacheDir = '',
    cfgOverride = null,
    embedBatchFn = null,
    cpuBatchFn = null,
    skipThermalGuard = false,
    priority = '',
    signal = null,
  } = options || {};
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (!cfg.gpuEnabled || !cfg.gpuSemanticSearch) {
    return { ok: false, error: 'GPU semantic search disabled' };
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: 'Workspace vector indexing aborted' };
  }
  const store = await loadWorkspaceVectorStoreAsync(absRoot, cfg.gpuEmbedModel, { cacheDir, cfgOverride });
  if (cfg.gpuEmbedDim) {
    store.configuredDim = Number(cfg.gpuEmbedDim) || 0;
  }
  const targetBlobDim = /qwen3/i.test(cfg.gpuEmbedModel || '') ? (Number(cfg.gpuEmbedDim) || 512) : Number(store.dim || 0);
  const blobCache = await loadVectorBlobCacheAsync(cfg.gpuEmbedModel, targetBlobDim, { cacheDir });
  const isIgnoredVecRel = (rel) => /^(?:scratch|\.cache|\.git|\.agents|backups|\.shadow)[\\/]/i.test(rel);

  // Collect stale/ignored entries without mutating store before persistence is ready
  const toRemove = [];
  for (const rel of store.files.keys()) {
    if (!ramFilesMap.has(rel) || isIgnoredVecRel(rel)) {
      toRemove.push(rel);
    }
  }

  // Находим изменившиеся или новые файлы
  const pendingFiles = [];
  for (const [rel, entry] of ramFilesMap.entries()) {
    if (CODE_DOC_SKIP_EXT.has(entry.ext)) continue;
    if (isIgnoredVecRel(rel)) continue;
    if (entry.sizeBytes > 400_000) continue; // пропускаем огромные дампы
    const buf = entry?.buf;
    if (!buf || buf.byteLength === 0) continue;
    const sha1 = entry.sha1 || createHash('sha1').update(buf).digest('hex').slice(0, 16);
    const existing = store.files.get(rel);
    if (!existing || existing.sha1 !== sha1) {
      const blobHash = entry.blobHash || createHash('sha256').update(buf).digest('hex');
      pendingFiles.push({ rel, entry, sha1, blobHash });
      if (pendingFiles.length >= maxNewFiles) break;
    }
  }

  if (pendingFiles.length === 0 && toRemove.length === 0) {
    return {
      ok: true,
      model: cfg.gpuEmbedModel,
      indexedNow: 0,
      blobCacheHits: 0,
      totalFiles: store.files.size,
      totalChunks: store.totalChunks,
      cached: true,
    };
  }

  if (pendingFiles.length === 0 && toRemove.length > 0) {
    const removedSetOnly = new Set(toRemove);
    for (const rel of toRemove) store.files.delete(rel);
    const saveRes = await saveWorkspaceVectorStoreAsync(absRoot, store, {
      merge: {
        embedModel: cfg.gpuEmbedModel,
        updatedRels: new Set(),
        removedRels: removedSetOnly,
        cacheDir,
        cfgOverride: cfg,
      },
    });
    return {
      ok: saveRes.ok !== false,
      ...(saveRes.ok === false ? { error: saveRes.error } : {}),
      model: cfg.gpuEmbedModel,
      indexedNow: 0,
      blobCacheHits: 0,
      removed: toRemove.length,
      totalFiles: store.files.size,
      totalChunks: store.totalChunks,
      cached: true,
    };
  }

  const t0 = Date.now();
  const updatedRels = new Set();
  const removedSet = new Set(toRemove);
  const pendingBlobHits = new Map();
  let pendingNativeDim = 0;
  const missPending = [];
  let blobCacheHits = 0;
  let chunkCacheHits = 0;
  let blobCacheDirty = false;
  const nowMs = Date.now();

  for (const pf of pendingFiles) {
    const cachedBlob = pf.blobHash ? blobCache.blobs.get(pf.blobHash) : null;
    if (cachedBlob && Array.isArray(cachedBlob.chunks) && cachedBlob.chunks.length > 0) {
      const clonedChunks = cachedBlob.chunks.map((c) => ({
        startLine: c.startLine,
        endLine: c.endLine,
        vec: new Int8Array(c.vec),
      }));
      const blobNative = Number(cachedBlob.nativeDim || 0);
      const isAuthenticBlobNative =
        blobNative > 0 && !(targetBlobDim > 0 && blobNative === targetBlobDim && /qwen3/i.test(cfg.gpuEmbedModel || ''));
      if (!store.nativeDim && !pendingNativeDim && isAuthenticBlobNative) {
        pendingNativeDim = blobNative;
      }
      pendingBlobHits.set(pf.rel, { sha1: pf.sha1, chunks: clonedChunks });
      cachedBlob.lastUsedMs = nowMs;
      updatedRels.add(pf.rel);
      blobCacheHits += 1;
      blobCacheDirty = true;
    } else {
      missPending.push(pf);
    }
  }

  const applyPendingStoreMutations = () => {
    if (!store.nativeDim && pendingNativeDim > 0) {
      store.nativeDim = pendingNativeDim;
    }
    for (const [rel, val] of pendingBlobHits.entries()) {
      store.files.set(rel, val);
    }
    let removedNow = 0;
    for (const rel of toRemove) {
      if (store.files.delete(rel)) removedNow++;
    }
    invalidateStoreFlatIndex(store);
    return removedNow;
  };

  // Fast 0-ms exit when all changed/moved files hit SHA-256 blob cache (zero Ollama calls!)
  if (missPending.length === 0) {
    const removed = applyPendingStoreMutations();
    const saveRes = await saveWorkspaceVectorStoreAsync(absRoot, store, {
      merge: {
        embedModel: cfg.gpuEmbedModel,
        updatedRels,
        removedRels: removedSet,
        cacheDir,
        cfgOverride: cfg,
      },
    });
    if (blobCacheDirty) await saveVectorBlobCacheAsync(blobCache);
    return {
      ok: saveRes.ok !== false,
      ...(saveRes.ok === false ? { error: saveRes.error } : {}),
      model: cfg.gpuEmbedModel,
      indexedNow: blobCacheHits,
      blobCacheHits,
      chunkCacheHits: 0,
      embeddedChunks: 0,
      removed,
      totalFiles: store.files.size,
      totalChunks: store.totalChunks,
      cached: true,
      elapsedMs: Date.now() - t0,
    };
  }

  const useCustomEmbed = typeof embedBatchFn === 'function';
  if (!useCustomEmbed && !skipThermalGuard) {
    const hwBg = probeNvidiaGpu();
    const bgGuard = evaluateGpuThermalAndLoadGuard(hwBg, { isBackground: true });
    if (bgGuard.throttled) {
      return {
        ok: false,
        skippedThermalGuard: true,
        thermalReason: bgGuard.reason,
        tempC: bgGuard.tempC,
        utilPct: bgGuard.utilPct,
        error: bgGuard.message,
      };
    }
  }

  if (!useCustomEmbed) {
    const ready = await ensureOllamaRunning(cfg);
    if (!ready.ok) {
      return { ok: false, error: ready.error };
    }
  }

  // Filter live buffers after async yields (entries may have been evicted via removeEntry/evict)
  const livePending = [];
  for (const pf of missPending) {
    const b = pf.entry?.buf;
    if (b && b.byteLength > 0) {
      livePending.push({ ...pf, text: b.toString('utf8') });
    }
  }

  if (livePending.length === 0) {
    const removed = applyPendingStoreMutations();
    let saveRes = { ok: true };
    if (removed > 0 || blobCacheHits > 0) {
      saveRes = await saveWorkspaceVectorStoreAsync(absRoot, store, {
        merge: {
          embedModel: cfg.gpuEmbedModel,
          updatedRels,
          removedRels: removedSet,
          cacheDir,
          cfgOverride: cfg,
        },
      });
    }
    return {
      ok: saveRes.ok !== false,
      ...(saveRes.ok === false ? { error: saveRes.error } : {}),
      model: cfg.gpuEmbedModel,
      indexedNow: blobCacheHits,
      blobCacheHits,
      chunkCacheHits: 0,
      embeddedChunks: 0,
      removed,
      totalFiles: store.files.size,
      totalChunks: store.totalChunks,
      cached: true,
      elapsedMs: Date.now() - t0,
    };
  }

  const sentinelCards = await readCachedSentinelSymbolCardsAsync(absRoot, { cacheDir });
  const embedPriorityOpts = {
    ...(priority ? { priority } : {}),
    ...(signal ? { signal } : {}),
  };
  const runEmbedBatch = useCustomEmbed
    ? (texts, kind, opts) => embedBatchFn(texts, kind, { ...(opts || {}), ...embedPriorityOpts })
    : (texts, kind, opts) => embedTexts(texts, kind, { ...(opts || {}), ...embedPriorityOpts, cfgOverride: cfg });

  // Нарезаем чанки (многопоточно на CPU worker_threads при пакете >= 8 файлов) и отправляем батчами по 12 штук
  const allChunkJobs = [];
  const tempFileMap = new Map();
  let chunkBatched = false;
  if (livePending.length >= 8) {
    try {
      const hasCustomCpuBatch = typeof cpuBatchFn === 'function';
      let runBatch = cpuBatchFn;
      let canUseWorkers = hasCustomCpuBatch;
      if (!hasCustomCpuBatch) {
        const { loadCpuConfig, runCpuBatch } = await import('../cpu-worker-pool.mjs');
        canUseWorkers = Boolean(loadCpuConfig().cpuMulticoreEnabled);
        runBatch = runCpuBatch;
      }
      if (canUseWorkers && typeof runBatch === 'function') {
        const batchInput = livePending.map((pf) => ({
          relPath: pf.rel,
          sha1: pf.sha1,
          text: pf.text,
          opts: { sentinelRole: sentinelCards?.[pf.rel] || '' },
        }));
        const chunkedRes = await runBatch('chunkVectorsBatch', batchInput, { minItemsForWorkers: 8 });
        if (Array.isArray(chunkedRes) && chunkedRes.length === livePending.length) {
          const stagedFileMap = new Map();
          const stagedJobs = [];
          const stagedTouchedChunks = [];
          let stagedChunkCacheHits = 0;

          for (let idx = 0; idx < chunkedRes.length; idx++) {
            const item = chunkedRes[idx];
            const pf = livePending[idx];
            let chunks = null;
            let sha1 = pf.sha1;
            if (item && typeof item === 'object' && !item.error && Array.isArray(item.chunks)) {
              chunks = item.chunks;
              if (typeof item.sha1 === 'string' && item.sha1) sha1 = item.sha1;
            } else {
              try {
                chunks = chunkFileForVectors(pf.rel, pf.text, { sentinelRole: sentinelCards?.[pf.rel] || '' });
              } catch {
                // Preserve prior store entry instead of recording expectedCount: 0 and deleting valid vectors
                continue;
              }
            }
            const slots = new Array(chunks.length);
            stagedFileMap.set(pf.rel, { sha1, blobHash: pf.blobHash, expectedCount: chunks.length, chunks: slots });
            for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
              const c = chunks[cIdx];
              const cachedChunk = c?.chunkBodyHash ? blobCache.chunks.get(c.chunkBodyHash) : null;
              if (cachedChunk && cachedChunk.vec?.length > 0) {
                slots[cIdx] = { startLine: c.startLine, endLine: c.endLine, vec: new Int8Array(cachedChunk.vec) };
                stagedTouchedChunks.push(cachedChunk);
                stagedChunkCacheHits += 1;
              } else {
                stagedJobs.push({ rel: pf.rel, chunkIdx: cIdx, chunk: c });
              }
            }
          }

          for (const [rel, entry] of stagedFileMap.entries()) {
            tempFileMap.set(rel, entry);
          }
          for (const job of stagedJobs) {
            allChunkJobs.push(job);
          }
          for (const cachedChunk of stagedTouchedChunks) {
            cachedChunk.lastUsedMs = nowMs;
          }
          chunkCacheHits += stagedChunkCacheHits;
          chunkBatched = true;
        }
      }
    } catch {}
  }
  if (!chunkBatched) {
    for (const pf of livePending) {
      const chunks = chunkFileForVectors(pf.rel, pf.text, { sentinelRole: sentinelCards?.[pf.rel] || '' });
      const slots = new Array(chunks.length);
      tempFileMap.set(pf.rel, { sha1: pf.sha1, blobHash: pf.blobHash, expectedCount: chunks.length, chunks: slots });
      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        const c = chunks[cIdx];
        const cachedChunk = c?.chunkBodyHash ? blobCache.chunks.get(c.chunkBodyHash) : null;
        if (cachedChunk && cachedChunk.vec?.length > 0) {
          slots[cIdx] = { startLine: c.startLine, endLine: c.endLine, vec: new Int8Array(cachedChunk.vec) };
          cachedChunk.lastUsedMs = nowMs;
          chunkCacheHits += 1;
        } else {
          allChunkJobs.push({ rel: pf.rel, chunkIdx: cIdx, chunk: c });
        }
      }
    }
  }

  const BATCH_SIZE = 12;
  let embeddedChunks = 0;
  let hitVramCap = false;
  let wasAborted = false;
  let lastEmbedError = '';

  for (let i = 0; i < allChunkJobs.length; i += BATCH_SIZE) {
    if (signal?.aborted) {
      wasAborted = true;
      lastEmbedError = 'Workspace vector indexing aborted';
      break;
    }
    const slice = allChunkJobs.slice(i, i + BATCH_SIZE);
    const res = await runEmbedBatch(slice.map((j) => j.chunk.textForEmbed), 'document', { model: cfg.gpuEmbedModel, timeoutMs: 25000 });
    if (res?.ok && Array.isArray(res.embeddings) && res.embeddings.length === slice.length) {
      for (let k = 0; k < slice.length; k++) {
        const job = slice[k];
        const obsNativeDim = resolveObservedNativeDim(res, res.embeddings[k]?.length || 0, cfg.gpuEmbedModel, cfg);
        if (!store.nativeDim && obsNativeDim > 0) {
          store.nativeDim = obsNativeDim;
        }
        const qVec = quantizeUnitToInt8(res.embeddings[k]);
        tempFileMap.get(job.rel).chunks[job.chunkIdx] = {
          startLine: job.chunk.startLine,
          endLine: job.chunk.endLine,
          vec: qVec,
        };
        if (job.chunk.chunkBodyHash && qVec.length > 0) {
          blobCache.chunks.set(job.chunk.chunkBodyHash, { lastUsedMs: nowMs, vec: qVec });
          blobCacheDirty = true;
        }
        embeddedChunks++;
      }
    } else {
      if (res?.error) lastEmbedError = String(res.error);
      if (res?.aborted === true || signal?.aborted) {
        wasAborted = true;
        break;
      }
      if (res?.skippedVramCap === true) {
        hitVramCap = true;
        break;
      }
      // Поштучный фолбэк при сбое батча
      for (const job of slice) {
        if (signal?.aborted) {
          wasAborted = true;
          lastEmbedError = 'Workspace vector indexing aborted';
          break;
        }
        const single = await runEmbedBatch([job.chunk.textForEmbed.slice(0, 3500)], 'document', { model: cfg.gpuEmbedModel, timeoutMs: 10000 });
        if (single?.ok && single.embeddings?.[0]) {
          const obsNativeDim = resolveObservedNativeDim(single, single.embeddings[0].length, cfg.gpuEmbedModel, cfg);
          if (!store.nativeDim && obsNativeDim > 0) {
            store.nativeDim = obsNativeDim;
          }
          const qVec = quantizeUnitToInt8(single.embeddings[0]);
          tempFileMap.get(job.rel).chunks[job.chunkIdx] = {
            startLine: job.chunk.startLine,
            endLine: job.chunk.endLine,
            vec: qVec,
          };
          if (job.chunk.chunkBodyHash && qVec.length > 0) {
            blobCache.chunks.set(job.chunk.chunkBodyHash, { lastUsedMs: nowMs, vec: qVec });
            blobCacheDirty = true;
          }
          embeddedChunks++;
        } else {
          if (single?.error) lastEmbedError = String(single.error);
          if (single?.aborted === true || signal?.aborted) {
            wasAborted = true;
            break;
          }
          if (single?.skippedVramCap === true) {
            hitVramCap = true;
            break;
          }
        }
      }
      if (hitVramCap || wasAborted) break;
    }
  }

  if (allChunkJobs.length > 0 && embeddedChunks === 0 && blobCacheHits === 0 && chunkCacheHits === 0 && toRemove.length === 0) {
    return {
      ok: false,
      ...(hitVramCap ? { skippedVramCap: true } : {}),
      ...(wasAborted ? { aborted: true } : {}),
      error: lastEmbedError || 'All embedding batches failed',
      model: cfg.gpuEmbedModel,
      indexedNow: 0,
      blobCacheHits: 0,
      chunkCacheHits: 0,
      embeddedChunks: 0,
      removed: 0,
      totalFiles: store.files.size,
      totalChunks: store.totalChunks,
      elapsedMs: Date.now() - t0,
    };
  }

  let removed = applyPendingStoreMutations();
  let indexedNow = blobCacheHits;
  for (const [rel, data] of tempFileMap.entries()) {
    const validChunks = data.chunks.filter(Boolean);
    if (data.expectedCount === 0) {
      if (store.files.delete(rel)) removed += 1;
      removedSet.add(rel);
    } else if (validChunks.length > 0 && validChunks.length === data.expectedCount) {
      store.files.set(rel, { sha1: data.sha1, chunks: validChunks });
      if (data.blobHash) {
        blobCache.blobs.set(data.blobHash, {
          nativeDim: store.nativeDim || 0,
          lastUsedMs: nowMs,
          chunks: validChunks.map((c) => ({ startLine: c.startLine, endLine: c.endLine, vec: new Int8Array(c.vec) })),
        });
        blobCacheDirty = true;
      }
      updatedRels.add(rel);
      indexedNow += 1;
    } else if (validChunks.length > 0) {
      // Частичная индексация при сбое батча: сохраняем доступные чанки, но сбрасываем sha1 для переиндексации
      store.files.set(rel, { sha1: '', chunks: validChunks });
      updatedRels.add(rel);
      indexedNow += 1;
    }
  }

  const saveRes = await saveWorkspaceVectorStoreAsync(absRoot, store, {
    merge: {
      embedModel: cfg.gpuEmbedModel,
      updatedRels,
      removedRels: removedSet,
      cacheDir,
      cfgOverride: cfg,
    },
  });
  if (blobCacheDirty) {
    await saveVectorBlobCacheAsync(blobCache);
  }

  recordGpuTelemetryPatch((cur) => ({
    ...cur,
    indexedFiles: store.files.size,
    indexedChunks: store.totalChunks,
    lastAt: new Date().toISOString(),
  }));

  return {
    ok: saveRes.ok !== false,
    ...(saveRes.ok === false ? { error: saveRes.error } : {}),
    model: cfg.gpuEmbedModel,
    indexedNow,
    blobCacheHits,
    chunkCacheHits,
    embeddedChunks,
    removed,
    totalFiles: store.files.size,
    totalChunks: store.totalChunks,
    elapsedMs: Date.now() - t0,
  };
}

/**
 * Инкрементально переиндексирует один изменённый файл в векторном хранилище GPU (для фонового debounce после edit/write).
 * @param {string} wsAbsRoot
 * @param {string} relPath
 * @param {Buffer|string} bufOrText
 */
export async function indexSingleFileVector(wsAbsRoot, relPath, bufOrText, options = {}) {
  const { cacheDir = '', cfgOverride = null, embedBatchFn = null, skipThermalGuard = false, priority = '', signal = null } = options || {};
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuEmbedModel)) {
    return { ok: false, disabled: true, error: 'GPU embed model disabled' };
  }
  if (!isGpuEmbedEnabled(cfg) || !wsAbsRoot || !relPath) {
    return { ok: false, error: 'GPU semantic search disabled' };
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: 'Single-file vector indexing aborted' };
  }
  const cleanRel = String(relPath).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (/^(?:scratch|\.cache|\.git|\.agents|backups|\.shadow)\//i.test(cleanRel)) {
    return { ok: true, skipped: true };
  }
  const ext = path.extname(cleanRel).toLowerCase();
  if (CODE_DOC_SKIP_EXT.has(ext)) return { ok: true, skipped: true };

  const buf = Buffer.isBuffer(bufOrText) ? bufOrText : Buffer.from(String(bufOrText || ''), 'utf8');
  if (buf.length === 0 || buf.length > 400_000) return { ok: true, skipped: true };

  const absRoot = path.resolve(wsAbsRoot);
  const lockKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const prev = inFlightWsVectorLocks.get(lockKey) || Promise.resolve();
  const runPromise = prev
    .catch(() => {})
    .then(async () => {
      const store = await loadWorkspaceVectorStoreAsync(absRoot, cfg.gpuEmbedModel, { cacheDir, cfgOverride });
      if (cfg.gpuEmbedDim) {
        store.configuredDim = Number(cfg.gpuEmbedDim) || 0;
      }
      const sha1 = createHash('sha1').update(buf).digest('hex').slice(0, 16);
      const existing = store.files.get(cleanRel);
      if (existing && existing.sha1 === sha1) {
        return { ok: true, skipped: true, cached: true };
      }

      const targetBlobDim = /qwen3/i.test(cfg.gpuEmbedModel || '') ? (Number(cfg.gpuEmbedDim) || 512) : Number(store.dim || 0);
      const blobCache = await loadVectorBlobCacheAsync(cfg.gpuEmbedModel, targetBlobDim, { cacheDir });
      const blobHash = createHash('sha256').update(buf).digest('hex');
      const nowMs = Date.now();
      const cachedBlob = blobCache.blobs.get(blobHash);
      if (cachedBlob && Array.isArray(cachedBlob.chunks) && cachedBlob.chunks.length > 0) {
        const clonedChunks = cachedBlob.chunks.map((c) => ({
          startLine: c.startLine,
          endLine: c.endLine,
          vec: new Int8Array(c.vec),
        }));
        const blobNative = Number(cachedBlob.nativeDim || 0);
        const isAuthenticBlobNative =
          blobNative > 0 && !(targetBlobDim > 0 && blobNative === targetBlobDim && /qwen3/i.test(cfg.gpuEmbedModel || ''));
        if (!store.nativeDim && isAuthenticBlobNative) {
          store.nativeDim = blobNative;
        }
        store.files.set(cleanRel, { sha1, chunks: clonedChunks });
        const saveRes = await saveWorkspaceVectorStoreAsync(absRoot, store, {
          merge: {
            embedModel: cfg.gpuEmbedModel,
            updatedRels: new Set([cleanRel]),
            removedRels: new Set(),
            cacheDir,
            cfgOverride: cfg,
          },
        });
        cachedBlob.lastUsedMs = nowMs;
        await saveVectorBlobCacheAsync(blobCache);
        return {
          ok: saveRes.ok !== false,
          ...(saveRes.ok === false ? { error: saveRes.error } : {}),
          file: cleanRel,
          indexedChunks: clonedChunks.length,
          totalChunks: store.totalChunks,
          blobCacheHit: true,
        };
      }

      const useCustomEmbed = typeof embedBatchFn === 'function';
      if (!useCustomEmbed && !skipThermalGuard) {
        const hw = probeNvidiaGpu();
        const singleGuard = evaluateGpuThermalAndLoadGuard(hw, { isBackground: true });
        if (singleGuard.throttled) {
          return {
            ok: false,
            skippedThermalGuard: true,
            thermalReason: singleGuard.reason,
            tempC: singleGuard.tempC,
            utilPct: singleGuard.utilPct,
            error: singleGuard.message,
          };
        }
        if (hw?.available && hw.vramReliable && hw.freeMb < 1200) {
          let alreadyResident = false;
          try {
            const psOpts = (priority || signal)
              ? { ...(priority ? { priority } : {}), ...(signal ? { signal } : {}) }
              : undefined;
            const psRes = psOpts
              ? await ollamaHttpJson('GET', '/api/ps', null, 800, cfg.gpuEndpoint, psOpts)
              : await ollamaHttpJson('GET', '/api/ps', null, 800, cfg.gpuEndpoint);
            const loadedModels = Array.isArray(psRes?.data?.models) ? psRes.data.models : [];
            alreadyResident = loadedModels.some((m) => sameEmbedModel(m?.name || m?.model || '', cfg.gpuEmbedModel));
          } catch {}
          if (!alreadyResident) {
            return { ok: false, skippedLowVram: true, error: 'Insufficient free VRAM for single-file indexing' };
          }
        }
      }

      const sentinelCards = await readCachedSentinelSymbolCardsAsync(absRoot, { cacheDir });
      const chunks = chunkFileForVectors(cleanRel, buf.toString('utf8'), { sentinelRole: sentinelCards?.[cleanRel] || '' });
      if (chunks.length === 0) {
        store.files.delete(cleanRel);
        const saveRes = await saveWorkspaceVectorStoreAsync(absRoot, store, {
          merge: {
            embedModel: cfg.gpuEmbedModel,
            updatedRels: new Set(),
            removedRels: new Set([cleanRel]),
            cacheDir,
            cfgOverride: cfg,
          },
        });
        return {
          ok: saveRes.ok !== false,
          ...(saveRes.ok === false ? { error: saveRes.error } : {}),
          indexedChunks: 0,
        };
      }

      const embedPriorityOpts = {
        ...(priority ? { priority } : {}),
        ...(signal ? { signal } : {}),
      };
      const runEmbedBatch = useCustomEmbed
        ? (texts, kind, opts) => embedBatchFn(texts, kind, { ...(opts || {}), ...embedPriorityOpts })
        : (texts, kind, opts) => embedTexts(texts, kind, { ...(opts || {}), ...embedPriorityOpts, cfgOverride: cfg });

      const packedChunks = new Array(chunks.length);
      const missIndices = [];
      for (let idx = 0; idx < chunks.length; idx++) {
        const ch = chunks[idx];
        const cachedChunk = ch?.chunkBodyHash ? blobCache.chunks.get(ch.chunkBodyHash) : null;
        if (cachedChunk && cachedChunk.vec?.length > 0) {
          packedChunks[idx] = { startLine: ch.startLine, endLine: ch.endLine, vec: new Int8Array(cachedChunk.vec) };
          cachedChunk.lastUsedMs = nowMs;
        } else {
          missIndices.push(idx);
        }
      }

      if (missIndices.length > 0) {
        const res = await runEmbedBatch(
          missIndices.map((idx) => chunks[idx].textForEmbed),
          'document',
          { model: cfg.gpuEmbedModel, timeoutMs: 12000 }
        );
        if (!res?.ok || !Array.isArray(res.embeddings) || res.embeddings.length !== missIndices.length) {
          return {
            ok: false,
            ...(res?.aborted ? { aborted: true } : {}),
            error: res?.error || 'Single-file embed failed',
          };
        }
        const obsNativeDim = resolveObservedNativeDim(res, res.embeddings[0]?.length || 0, cfg.gpuEmbedModel, cfg);
        if (!store.nativeDim && obsNativeDim > 0) {
          store.nativeDim = obsNativeDim;
        }
        for (let k = 0; k < missIndices.length; k++) {
          const idx = missIndices[k];
          const ch = chunks[idx];
          const qVec = quantizeUnitToInt8(res.embeddings[k]);
          packedChunks[idx] = { startLine: ch.startLine, endLine: ch.endLine, vec: qVec };
          if (ch.chunkBodyHash && qVec.length > 0) {
            blobCache.chunks.set(ch.chunkBodyHash, { lastUsedMs: nowMs, vec: qVec });
          }
        }
      }

      blobCache.blobs.set(blobHash, {
        nativeDim: store.nativeDim || 0,
        lastUsedMs: nowMs,
        chunks: packedChunks.map((c) => ({ startLine: c.startLine, endLine: c.endLine, vec: new Int8Array(c.vec) })),
      });
      await saveVectorBlobCacheAsync(blobCache);

      store.files.set(cleanRel, { sha1, chunks: packedChunks });
      const saveRes = await saveWorkspaceVectorStoreAsync(absRoot, store, {
        merge: {
          embedModel: cfg.gpuEmbedModel,
          updatedRels: new Set([cleanRel]),
          removedRels: new Set(),
          cacheDir,
          cfgOverride: cfg,
        },
      });

      recordGpuTelemetryPatch((cur) => ({
        ...cur,
        indexedFiles: store.files.size,
        indexedChunks: store.totalChunks,
        lastAt: new Date().toISOString(),
      }));

      return {
        ok: saveRes.ok !== false,
        ...(saveRes.ok === false ? { error: saveRes.error } : {}),
        file: cleanRel,
        indexedChunks: packedChunks.length,
        totalChunks: store.totalChunks,
        blobCacheHit: false,
      };
    });
  let lockTail;
  const tracked = runPromise.finally(() => {
    if (inFlightWsVectorLocks.get(lockKey) === lockTail) {
      inFlightWsVectorLocks.delete(lockKey);
    }
  });
  lockTail = tracked.catch(() => {});
  inFlightWsVectorLocks.set(lockKey, lockTail);
  return tracked;
}

/**
 * Ищет наиболее близкие по смыслу фрагменты проекта через GPU-эмбеддинги с двухступенчатым MRL рескорингом.
 * @param {string} wsAbsRoot
 * @param {string} query
 * @param {number} [topK=8]
 */
export async function semanticSearchWorkspace(wsAbsRoot, query, topK = 8, { cfgOverride = null, cacheDir = '', httpJsonFn = null } = {}) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuEmbedModel)) {
    return { ok: false, disabled: true, error: 'GPU embed model disabled', hits: [] };
  }
  if (!isGpuEmbedEnabled(cfg)) {
    return { ok: false, error: 'GPU semantic search disabled', hits: [] };
  }
  const absRoot = path.resolve(wsAbsRoot);
  const store = await loadWorkspaceVectorStoreAsync(absRoot, cfg.gpuEmbedModel, { cacheDir, cfgOverride: cfg });
  if (store.files.size === 0) {
    return { ok: true, empty: true, hits: [] };
  }

  const t0 = Date.now();
  const qRes = await embedTexts([query], 'query', {
    model: cfg.gpuEmbedModel,
    timeoutMs: 8000,
    cfgOverride: cfg,
    httpJsonFn,
  });
  if (!qRes.ok || !qRes.embeddings[0]) {
    return { ok: false, error: qRes.error || 'Failed to embed query', hits: [] };
  }
  const qVec = qRes.embeddings[0];
  const flat = ensureStoreFlatIndex(store);

  if (!flat.heterogeneousDims && flat.chunkCount > 0 && qVec.length >= flat.dim) {
    const { matrix, invNormFull, invNormPrefix128, relPaths, fileIds, startLines, endLines, chunkCount, dim } = flat;
    let qDimInvNorm = 1;
    if (qVec.length > dim) {
      let sumQDim2 = 0;
      for (let i = 0; i < dim; i++) {
        const qv = qVec[i];
        sumQDim2 += qv * qv;
      }
      qDimInvNorm = sumQDim2 > 0 ? 1 / Math.sqrt(sumQDim2) : 0;
    }
    let candidateIndices = null;

    if (chunkCount > 96 && dim >= 256 && invNormPrefix128) {
      let sumQPref2 = 0;
      for (let i = 0; i < 128; i++) {
        const qv = qVec[i];
        sumQPref2 += qv * qv;
      }
      const qPrefixInvNorm = sumQPref2 > 0 ? 1 / Math.sqrt(sumQPref2) : 0;
      const coarseSims = new Float32Array(chunkCount);
      const order = new Array(chunkCount);
      for (let c = 0; c < chunkCount; c++) {
        const off = c * dim;
        let dot = 0;
        for (let i = 0; i < 128; i++) {
          dot += qVec[i] * matrix[off + i];
        }
        coarseSims[c] = dot * qPrefixInvNorm * invNormPrefix128[c];
        order[c] = c;
      }
      order.sort((a, b) => coarseSims[b] - coarseSims[a]);
      candidateIndices = order.slice(0, Math.max(64, topK * 8));
    }

    const scored = [];
    if (candidateIndices) {
      for (let k = 0; k < candidateIndices.length; k++) {
        const c = candidateIndices[k];
        const off = c * dim;
        let dot = 0;
        for (let i = 0; i < dim; i++) {
          dot += qVec[i] * matrix[off + i];
        }
        scored.push({
          relPath: relPaths[fileIds[c]],
          startLine: startLines[c],
          endLine: endLines[c],
          similarity: Number((dot * qDimInvNorm * invNormFull[c]).toFixed(4)),
        });
      }
    } else {
      for (let c = 0; c < chunkCount; c++) {
        const off = c * dim;
        let dot = 0;
        for (let i = 0; i < dim; i++) {
          dot += qVec[i] * matrix[off + i];
        }
        scored.push({
          relPath: relPaths[fileIds[c]],
          startLine: startLines[c],
          endLine: endLines[c],
          similarity: Number((dot * qDimInvNorm * invNormFull[c]).toFixed(4)),
        });
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    const hits = scored.slice(0, topK);

    recordGpuTelemetryPatch((cur) => ({
      ...cur,
      semanticSearches: (cur.semanticSearches || 0) + 1,
      lastLatencyMs: Date.now() - t0,
      lastModel: cfg.gpuEmbedModel,
      lastMode: 'semantic_search',
      lastAt: new Date().toISOString(),
    }));

    return {
      ok: true,
      model: cfg.gpuEmbedModel,
      totalChunksSearched: chunkCount,
      elapsedMs: Date.now() - t0,
      hits,
    };
  }

  const allEntries = [];
  for (const [rel, fData] of store.files.entries()) {
    for (const chunk of fData.chunks) {
      if (chunk.vec && chunk.vec.length > 0) {
        allEntries.push({ rel, chunk });
      }
    }
  }

  let candidates = allEntries;
  if (allEntries.length > 96 && qVec.length >= 256) {
    const MRL_COARSE = 128;
    const coarseScored = allEntries.map((item) => ({
      item,
      coarseSim: dotProductPrefix(qVec, item.chunk.vec, MRL_COARSE),
    }));
    coarseScored.sort((a, b) => b.coarseSim - a.coarseSim);
    candidates = coarseScored.slice(0, Math.max(64, topK * 8)).map((x) => x.item);
  }

  const scored = candidates.map(({ rel, chunk }) => ({
    relPath: rel,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    similarity: Number(dotProductUnit(qVec, chunk.vec).toFixed(4)),
  }));

  scored.sort((a, b) => b.similarity - a.similarity);
  const hits = scored.slice(0, topK);

  recordGpuTelemetryPatch((cur) => ({
    ...cur,
    semanticSearches: (cur.semanticSearches || 0) + 1,
    lastLatencyMs: Date.now() - t0,
    lastModel: cfg.gpuEmbedModel,
    lastMode: 'semantic_search',
    lastAt: new Date().toISOString(),
  }));

  return {
    ok: true,
    model: cfg.gpuEmbedModel,
    totalChunksSearched: allEntries.length,
    elapsedMs: Date.now() - t0,
    hits,
  };
}

/**
 * Гарантирует прогрев лёгкой модели эмбеддингов (qwen3-embedding:0.6b, <1 ГБ VRAM) в видеопамяти.
 * @param {object} [opts={}]
 */
export async function ensureEmbedModelWarm({ minFreeVramMb = 1500, cfgOverride = null, hwProbeFn = null, isBackground = false, noAutostart = false, priority = '', signal = null } = {}) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuEmbedModel)) {
    return { ok: false, disabled: true, error: 'GPU embed model disabled' };
  }
  if (!isGpuEmbedEnabled(cfg)) {
    return { ok: false, error: 'GPU semantic search disabled' };
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: 'Warmup embed aborted' };
  }
  const effectivePriority = priority || (isBackground ? 'background' : '');
  const httpOpts = (effectivePriority || signal)
    ? {
        ...(effectivePriority ? { priority: effectivePriority } : {}),
        ...(signal ? { signal } : {}),
      }
    : null;
  const preHw = hwProbeFn ? hwProbeFn() : probeNvidiaGpu();
  const warmGuard = evaluateGpuThermalAndLoadGuard(preHw, { isBackground });
  if (warmGuard.throttled) {
    return {
      ok: false,
      skippedThermalGuard: true,
      thermalReason: warmGuard.reason,
      tempC: warmGuard.tempC,
      utilPct: warmGuard.utilPct,
      error: warmGuard.message,
    };
  }
  const ready = await ensureOllamaRunning(noAutostart ? { ...cfg, gpuAutoStart: false } : cfg);
  if (!ready.ok) {
    return { ok: false, error: ready.error || 'Ollama not reachable' };
  }

  const psRes = httpOpts
    ? await ollamaHttpJson('GET', '/api/ps', null, 800, cfg.gpuEndpoint, httpOpts)
    : await ollamaHttpJson('GET', '/api/ps', null, 800, cfg.gpuEndpoint);
  if (psRes?.aborted) {
    return { ok: false, aborted: true, error: psRes.error || 'Warmup embed aborted' };
  }
  const tagMap = await getCachedOrFetchOllamaTagMap(cfg);
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: 'Warmup embed aborted' };
  }
  const loadedModels = Array.isArray(psRes.data?.models) ? psRes.data.models : [];
  const targetTag = normalizeOllamaTag(cfg.gpuEmbedModel);
  const estEmbedMb = estimateModelVramMb(cfg.gpuEmbedModel, tagMap, [], cfg.gpuEmbedModel) || 950;
  if (estEmbedMb > (cfg.gpuMaxVramMb + VRAM_CAP_TOLERANCE_MB)) {
    return {
      ok: false,
      skippedVramCap: true,
      error: `Embed model ${cfg.gpuEmbedModel} exceeds VRAM cap (${Math.round(cfg.gpuMaxVramMb / 1024)} GB)`,
    };
  }

  const alreadyWarm = loadedModels.some((m) => {
    const name = m?.name || m?.model || '';
    return normalizeOllamaTag(name) === targetTag || sameEmbedModel(name, cfg.gpuEmbedModel);
  });
  if (alreadyWarm) {
    return { ok: true, alreadyWarm: true, model: cfg.gpuEmbedModel };
  }

  let hw = hwProbeFn ? hwProbeFn() : probeNvidiaGpu(true);
  const preUnloadMb = reconcileLoadedModelsVram(loadedModels, tagMap, hw).loadedVramMb || 0;
  const unloadRes = await unloadModelsExceedingBudget({
    cfg,
    loadedModels,
    tagModels: tagMap,
    hw,
    reserveForModel: { name: cfg.gpuEmbedModel, estVramMb: estEmbedMb, isEmbed: true },
  });
  if (unloadRes?.unloaded?.length > 0) {
    const nextHw = hwProbeFn ? hwProbeFn() : probeNvidiaGpu(true);
    const freedMb = Math.max(0, preUnloadMb - (unloadRes.loadedVramMb || 0));
    if (nextHw) {
      hw = nextHw.freeMb === hw?.freeMb && freedMb > 0
        ? { ...nextHw, freeMb: Math.min(Number(nextHw.totalMb || Infinity), (Number(nextHw.freeMb) || 0) + freedMb) }
        : nextHw;
    }
  }
  if (hw?.available && hw.vramReliable && hw.freeMb < minFreeVramMb) {
    return { ok: false, skippedLowVram: true, error: `Insufficient free VRAM (${hw.freeMb}MB < ${minFreeVramMb}MB)` };
  }

  const res = httpOpts
    ? await ollamaHttpJson(
        'POST',
        '/api/embed',
        {
          model: cfg.gpuEmbedModel,
          input: 'warmup',
          keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
        },
        12000,
        cfg.gpuEndpoint,
        httpOpts
      )
    : await ollamaHttpJson(
        'POST',
        '/api/embed',
        {
          model: cfg.gpuEmbedModel,
          input: 'warmup',
          keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
        },
        12000,
        cfg.gpuEndpoint
      );
  return {
    ok: Boolean(res.ok),
    alreadyWarm: false,
    model: cfg.gpuEmbedModel,
    ...(res?.aborted ? { aborted: true } : {}),
    error: res.ok ? '' : (res.error || 'Warmup embed failed'),
  };
}

function scoreWorkspaceCodeTargets(qVec, store, { topK = 6, minSim = 0.40 } = {}) {
  const flat = ensureStoreFlatIndex(store);
  if (!flat.heterogeneousDims && flat.chunkCount > 0 && qVec.length >= flat.dim) {
    const { matrix, invNormFull, invNormPrefix128, relPaths, fileIds, startLines, endLines, chunkCount, dim } = flat;
    let qDimInvNorm = 1;
    if (qVec.length > dim) {
      let sumQDim2 = 0;
      for (let i = 0; i < dim; i++) {
        const qv = qVec[i];
        sumQDim2 += qv * qv;
      }
      qDimInvNorm = sumQDim2 > 0 ? 1 / Math.sqrt(sumQDim2) : 0;
    }
    const fileCount = relPaths.length;
    const bestSimByFile = new Float64Array(fileCount);
    bestSimByFile.fill(-2);
    const bestChunkByFile = new Int32Array(fileCount);
    bestChunkByFile.fill(-1);

    const useCoarse = qVec.length >= 256 && dim >= 256 && invNormPrefix128 !== null && chunkCount > 120;
    const coarseFloor = minSim - 0.14;
    let qPrefixInvNorm = 0;
    if (useCoarse) {
      let sumQPref2 = 0;
      for (let i = 0; i < 128; i++) {
        const qv = qVec[i];
        sumQPref2 += qv * qv;
      }
      qPrefixInvNorm = sumQPref2 > 0 ? 1 / Math.sqrt(sumQPref2) : 0;
    }

    for (let c = 0; c < chunkCount; c++) {
      const off = c * dim;
      let dot = 0;
      if (useCoarse) {
        for (let i = 0; i < 128; i++) {
          dot += qVec[i] * matrix[off + i];
        }
        if (dot * qPrefixInvNorm * invNormPrefix128[c] < coarseFloor) continue;
        for (let i = 128; i < dim; i++) {
          dot += qVec[i] * matrix[off + i];
        }
      } else {
        for (let i = 0; i < dim; i++) {
          dot += qVec[i] * matrix[off + i];
        }
      }
      const sim = dot * qDimInvNorm * invNormFull[c];
      const fId = fileIds[c];
      if (sim > bestSimByFile[fId]) {
        bestSimByFile[fId] = sim;
        bestChunkByFile[fId] = c;
      }
    }

    const bestByFile = new Map();
    for (let fId = 0; fId < fileCount; fId++) {
      const bestC = bestChunkByFile[fId];
      const bestSim = bestSimByFile[fId];
      if (bestC < 0 || bestSim < minSim) continue;
      const cleanFile = relPaths[fId].replace(/\\/g, '/');
      const score = Number(bestSim.toFixed(4));
      const prev = bestByFile.get(cleanFile);
      if (!prev || score > prev.score) {
        bestByFile.set(cleanFile, {
          file: cleanFile,
          score,
          startLine: startLines[bestC],
          endLine: endLines[bestC],
        });
      }
    }

    return Array.from(bestByFile.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  const bestByFile = new Map();
  for (const [rel, fData] of store.files.entries()) {
    let bestSim = -1;
    let bestChunk = null;
    for (const chunk of fData.chunks) {
      if (!chunk.vec || chunk.vec.length === 0) continue;
      if (qVec.length >= 256 && chunk.vec.length >= 256 && store.totalChunks > 120) {
        const coarse = dotProductPrefix(qVec, chunk.vec, 128);
        if (coarse < (minSim - 0.14)) continue;
      }
      const sim = dotProductUnit(qVec, chunk.vec);
      if (sim > bestSim) {
        bestSim = sim;
        bestChunk = chunk;
      }
    }
    if (bestChunk && bestSim >= minSim) {
      const cleanFile = rel.replace(/\\/g, '/');
      bestByFile.set(cleanFile, {
        file: cleanFile,
        score: Number(bestSim.toFixed(4)),
        startLine: bestChunk.startLine,
        endLine: bestChunk.endLine,
      });
    }
  }
  return Array.from(bestByFile.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/**
 * Быстрый неблокирующий поиск целевых файлов по прогретому векторному индексу (<150 мс для хука PreInvocation и MCP).
 * Не запускает холодный старт Ollama и не индексирует файлы на лету — работает только если модель уже теплая в VRAM.
 * @param {string} wsAbsRoot
 * @param {string} query
 * @param {object} [opts={}]
 */
export async function peekWarmSemanticTargets(wsAbsRoot, query, { topK = 6, minSim = 0.40, timeoutMs = 85, recordTelemetry = false, cfgOverride = null } = {}) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (!isGpuEmbedEnabled(cfg)) {
    return [];
  }
  const bundle = await peekWarmSemanticBundle(wsAbsRoot, query, {
    topK,
    minSim,
    timeoutMs,
    recordTelemetry,
    includeCode: true,
    includeSkills: false,
    cfgOverride,
  });
  return bundle.semanticFiles;
}

// --- Семантический векторный индекс скиллов (qwen3-embedding:0.6b + контрастные якоря + gemma4:12b фоллбэк) ---

const CONTRASTIVE_SKILL_ANCHORS = [
  'General conversation, greetings, weather, casual chat, simple factual Q&A unrelated to specialized engineering workflows.',
  'Standard backend API, SQL database schema, system design of queues/databases, migrations, REST/GraphQL CRUD, git commands, config files, basic bug fixes.',
  'Simple code explanation, reading a file, answering how a function works without specialized tooling.',
];

const UNSAFE_SKILL_SLUGS = new Set(['__proto__', 'constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty']);

const INTERNAL_AUTO_SKIP_SLUGS = new Set(['swarm_monitor', 'swarm_narrator', 'swarm_pane', 'native_swarm']);
const SKILL_SYNC_CHECK_TTL_MS = 60_000;

function normalizeSkillSlug(raw = '') {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!slug || UNSAFE_SKILL_SLUGS.has(slug) || slug === 'proto') return '';
  return slug;
}

function parseSkillFrontmatterSimple(content = '') {
  const text = String(content || '');
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return { name: '', description: '', body: text };

  const body = text.slice(fmMatch[0].length);
  const lines = fmMatch[1].split(/\r?\n/);
  let name = '';
  let description = '';

  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const rawVal = kv[2].trim();
    let val = '';
    if (/^[>|]-?$/.test(rawVal)) {
      const folded = rawVal.startsWith('>');
      const block = [];
      let j = i + 1;
      while (j < lines.length) {
        if (/^\s+\S/.test(lines[j])) {
          block.push(lines[j].trim());
          j++;
        } else if (!lines[j].trim()) {
          block.push('');
          j++;
        } else {
          break;
        }
      }
      i = j - 1;
      val = folded ? block.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim();
    } else {
      val = rawVal.replace(/^['"]|['"]$/g, '').trim();
    }
    if (key === 'name') name = val;
    if (key === 'description') description = val;
  }

  return { name, description, body };
}

function isDirectoryOrSymlinkDir(parentDir, entry) {
  if (!entry || !entry.name) return false;
  if (entry.isDirectory?.()) return true;
  if (entry.isSymbolicLink?.()) {
    try {
      return statSync(join(parentDir, entry.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

async function isDirectoryOrSymlinkDirAsync(parentDir, entry) {
  if (!entry || !entry.name) return false;
  if (entry.isDirectory?.()) return true;
  if (entry.isSymbolicLink?.()) {
    const st = await statOrNullAsync(join(parentDir, entry.name));
    return Boolean(st?.isDirectory());
  }
  return false;
}

function resolveSkillDiscoveryDirs(customRoot = '', options = {}) {
  if (customRoot) {
    return [path.resolve(customRoot)];
  }
  const homeDir = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const candidates = [];
  const seen = new Set();
  const pushDir = (dirPath) => {
    if (!dirPath || typeof dirPath !== 'string') return;
    const resolved = path.resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(resolved);
  };

  if (!options?.homeDir) {
    pushDir(join(PLUGIN_ROOT, 'skills'));
  }
  pushDir(join(homeDir, '.gemini', 'config', 'plugins', 'antigravity-model-router', 'skills'));

  if (options?.wsAbsRoot) {
    const wsRoot = path.resolve(options.wsAbsRoot);
    pushDir(join(wsRoot, '.agents', 'skills'));
    pushDir(join(wsRoot, '.gemini', 'skills'));
  }

  let cfgPlugins = null;
  const configPath = options?.configPath || join(homeDir, '.gemini', 'config', 'config.json');
  if (existsSync(configPath)) {
    try {
      const parsedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
      if (parsedCfg?.plugins && typeof parsedCfg.plugins === 'object') {
        cfgPlugins = parsedCfg.plugins;
      }
    } catch {}
  }

  const pluginsDir = options?.pluginsDir || join(homeDir, '.gemini', 'config', 'plugins');
  if (existsSync(pluginsDir)) {
    try {
      const pluginEntries = readdirSync(pluginsDir, { withFileTypes: true })
        .filter((p) => isDirectoryOrSymlinkDir(pluginsDir, p))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const p of pluginEntries) {
        const pluginDir = join(pluginsDir, p.name);
        if (!existsSync(join(pluginDir, 'plugin.json'))) continue;
        if (cfgPlugins && Object.hasOwn(cfgPlugins, p.name) && cfgPlugins[p.name]?.enabled === false) {
          continue;
        }
        pushDir(join(pluginDir, 'skills'));
      }
    } catch {}
  }

  pushDir(join(homeDir, '.gemini', 'config', 'skills'));
  pushDir(join(homeDir, '.gemini', 'antigravity', 'skills'));

  const builtinSkillsDir = options?.builtinSkillsDir || join(homeDir, '.gemini', 'antigravity', 'builtin', 'skills');
  pushDir(builtinSkillsDir);

  const builtinPluginsDir = options?.builtinPluginsDir || join(homeDir, '.gemini', 'antigravity', 'builtin', 'plugins');
  if (existsSync(builtinPluginsDir)) {
    try {
      const bpEntries = readdirSync(builtinPluginsDir, { withFileTypes: true })
        .filter((bp) => isDirectoryOrSymlinkDir(builtinPluginsDir, bp))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const bp of bpEntries) {
        pushDir(join(builtinPluginsDir, bp.name, 'skills'));
      }
    } catch {}
  }

  if (Array.isArray(options?.extraDirs)) {
    for (const extra of options.extraDirs) {
      pushDir(extra);
    }
  }

  return candidates;
}

async function resolveSkillDiscoveryDirsAsync(customRoot = '', options = {}) {
  if (customRoot) {
    return [path.resolve(customRoot)];
  }
  const homeDir = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const candidates = [];
  const seen = new Set();
  const pushDir = (dirPath) => {
    if (!dirPath || typeof dirPath !== 'string') return;
    const resolved = path.resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(resolved);
  };

  if (!options?.homeDir) {
    pushDir(join(PLUGIN_ROOT, 'skills'));
  }
  pushDir(join(homeDir, '.gemini', 'config', 'plugins', 'antigravity-model-router', 'skills'));

  if (options?.wsAbsRoot) {
    const wsRoot = path.resolve(options.wsAbsRoot);
    pushDir(join(wsRoot, '.agents', 'skills'));
    pushDir(join(wsRoot, '.gemini', 'skills'));
  }

  const configPath = options?.configPath || join(homeDir, '.gemini', 'config', 'config.json');
  const pluginsDir = options?.pluginsDir || join(homeDir, '.gemini', 'config', 'plugins');
  const builtinPluginsDir = options?.builtinPluginsDir || join(homeDir, '.gemini', 'antigravity', 'builtin', 'plugins');

  const [cfgPlugins, pluginDirEntries, builtinPluginEntries] = await Promise.all([
    (async () => {
      try {
        const parsedCfg = JSON.parse(await fsp.readFile(configPath, 'utf8'));
        return parsedCfg?.plugins && typeof parsedCfg.plugins === 'object' ? parsedCfg.plugins : null;
      } catch {
        return null;
      }
    })(),
    (async () => {
      try {
        const raw = await fsp.readdir(pluginsDir, { withFileTypes: true });
        const checked = await runWithConcurrency(raw, ASYNC_IO_CONCURRENCY, async (p) =>
          (await isDirectoryOrSymlinkDirAsync(pluginsDir, p)) ? p : null
        );
        const sorted = checked.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
        const withManifest = await runWithConcurrency(sorted, ASYNC_IO_CONCURRENCY, async (p) => {
          const pluginDir = join(pluginsDir, p.name);
          return (await pathExistsAsync(join(pluginDir, 'plugin.json'))) ? { name: p.name, pluginDir } : null;
        });
        return withManifest.filter(Boolean);
      } catch {
        return [];
      }
    })(),
    (async () => {
      try {
        const raw = await fsp.readdir(builtinPluginsDir, { withFileTypes: true });
        const checked = await runWithConcurrency(raw, ASYNC_IO_CONCURRENCY, async (bp) =>
          (await isDirectoryOrSymlinkDirAsync(builtinPluginsDir, bp)) ? bp : null
        );
        return checked.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return [];
      }
    })(),
  ]);

  for (const p of pluginDirEntries) {
    if (cfgPlugins && Object.hasOwn(cfgPlugins, p.name) && cfgPlugins[p.name]?.enabled === false) {
      continue;
    }
    pushDir(join(p.pluginDir, 'skills'));
  }

  pushDir(join(homeDir, '.gemini', 'config', 'skills'));
  pushDir(join(homeDir, '.gemini', 'antigravity', 'skills'));

  const builtinSkillsDir = options?.builtinSkillsDir || join(homeDir, '.gemini', 'antigravity', 'builtin', 'skills');
  pushDir(builtinSkillsDir);

  for (const bp of builtinPluginEntries) {
    pushDir(join(builtinPluginsDir, bp.name, 'skills'));
  }

  if (Array.isArray(options?.extraDirs)) {
    for (const extra of options.extraDirs) {
      pushDir(extra);
    }
  }

  return candidates;
}

function buildSkillSemanticEntry(entryName, folder, skillFile, rawSkillMd, rawEvals = '') {
  const fm = parseSkillFrontmatterSimple(rawSkillMd);
  const slug = normalizeSkillSlug(fm.name) || normalizeSkillSlug(entryName);
  if (!slug || INTERNAL_AUTO_SKIP_SLUGS.has(slug)) return null;

  const cleanBody = fm.body.replace(/```[\s\S]*?```/g, '');
  const chunks = [
    { kind: 'desc', text: `${slug}: ${fm.description || fm.name || entryName}` },
  ];

  const sections = cleanBody
    .split(/^##+\s+/m)
    .map((s) => s.split(/\r?\n/).filter((l) => !l.trim().startsWith('|')).join('\n').trim())
    .filter((s) => s.length > 30)
    .slice(0, 5);
  for (const sec of sections) {
    chunks.push({ kind: 'sec', text: `${slug} — ${sec.slice(0, 420)}` });
  }

  if (rawEvals) {
    try {
      const parsedEvals = JSON.parse(rawEvals);
      const posList = Array.isArray(parsedEvals?.positive) ? parsedEvals.positive.slice(0, 4) : [];
      for (const item of posList) {
        if (typeof item === 'string' && item.trim()) {
          chunks.push({ kind: 'sec', text: `${slug} — ${item.trim().slice(0, 320)}` });
        }
      }
      const negList = Array.isArray(parsedEvals?.negative) ? parsedEvals.negative.slice(0, 4) : [];
      for (const item of negList) {
        if (typeof item === 'string' && item.trim()) {
          chunks.push({ kind: 'neg', text: item.trim().slice(0, 320) });
        }
      }
    } catch {}
  }

  const sha1 = createHash('sha1')
    .update(`${slug}\n${rawSkillMd}\n${rawEvals}`)
    .digest('hex')
    .slice(0, 16);

  return {
    slug,
    name: fm.name || entryName,
    description: fm.description || '',
    path: folder,
    skillFile: skillFile.replace(/\\/g, '/'),
    sha1,
    chunks,
  };
}

/**
 * Сканирует каталоги скиллов (текущий плагин, воркспейс, активные плагины, личные и встроенные)
 * и формирует мульти-секционные текстовые профили (desc + sections + evals).
 * При указании customRoot читает ТОЛЬКО его.
 * @param {string} [customRoot='']
 * @param {object} [options={}]
 */
export function discoverSkillSemanticEntries(customRoot = '', options = {}) {
  const dirs = resolveSkillDiscoveryDirs(customRoot, options);

  const bySlug = new Map();
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    let subEntries = [];
    try {
      subEntries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of subEntries) {
      if (!isDirectoryOrSymlinkDir(dir, entry)) continue;

      const folder = join(dir, entry.name);
      const skillFile = join(folder, 'SKILL.md');
      if (!existsSync(skillFile)) continue;

      let rawSkillMd = '';
      try {
        rawSkillMd = readFileSync(skillFile, 'utf8');
      } catch {
        continue;
      }

      let rawEvals = '';
      const evalsFile = join(folder, 'evals', 'evals.json');
      if (existsSync(evalsFile)) {
        try {
          rawEvals = readFileSync(evalsFile, 'utf8');
        } catch {}
      }

      const parsed = buildSkillSemanticEntry(entry.name, folder, skillFile, rawSkillMd, rawEvals);
      if (!parsed || bySlug.has(parsed.slug)) continue;
      bySlug.set(parsed.slug, parsed);
    }
  }

  return Array.from(bySlug.values());
}

async function discoverSkillSemanticEntriesAsync(customRoot = '', options = {}) {
  const dirs = await resolveSkillDiscoveryDirsAsync(customRoot, options);
  const perDirFolders = await runWithConcurrency(dirs, ASYNC_IO_CONCURRENCY, async (dir) => {
    if (!dir) return [];
    let subEntries = [];
    try {
      subEntries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const validEntries = await runWithConcurrency(subEntries, ASYNC_IO_CONCURRENCY, async (entry) =>
      (await isDirectoryOrSymlinkDirAsync(dir, entry)) ? entry : null
    );
    return validEntries
      .filter(Boolean)
      .map((entry) => {
        const folder = join(dir, entry.name);
        return {
          entryName: entry.name,
          folder,
          skillFile: join(folder, 'SKILL.md'),
          evalsFile: join(folder, 'evals', 'evals.json'),
        };
      });
  });

  const candidateFolders = [];
  for (const list of perDirFolders) {
    for (const item of list) {
      candidateFolders.push(item);
    }
  }

  const parsedEntries = await runWithConcurrency(candidateFolders, ASYNC_IO_CONCURRENCY, async (cand) => {
    let rawSkillMd = '';
    try {
      rawSkillMd = await fsp.readFile(cand.skillFile, 'utf8');
    } catch {
      return null;
    }
    let rawEvals = '';
    try {
      rawEvals = await fsp.readFile(cand.evalsFile, 'utf8');
    } catch {}
    return buildSkillSemanticEntry(cand.entryName, cand.folder, cand.skillFile, rawSkillMd, rawEvals);
  });

  const bySlug = new Map();
  for (const item of parsedEntries) {
    if (!item || bySlug.has(item.slug)) continue;
    bySlug.set(item.slug, item);
  }
  return Array.from(bySlug.values());
}

function getSkillVectorStoreMeta(embedModel, customRoot = '', wsAbsRoot = '') {
  const normTag = normalizeOllamaTag(embedModel);
  let scopeKey = '__default__';
  let wsHash = '';
  if (customRoot) {
    scopeKey = path.resolve(customRoot);
  } else if (wsAbsRoot) {
    const absWs = path.resolve(wsAbsRoot);
    const normWs = process.platform === 'win32' ? absWs.toLowerCase() : absWs;
    scopeKey = `ws::${normWs}`;
    wsHash = createHash('sha1').update(normWs).digest('hex').slice(0, 10);
  }
  const cacheScope = process.platform === 'win32' ? scopeKey.toLowerCase() : scopeKey;
  const cacheKey = `${cacheScope}::${normTag}`;
  if (customRoot) {
    return { cacheKey, scopeKey: cacheScope, storePath: '' };
  }
  const modelHash = createHash('sha1').update(normTag || 'default').digest('hex').slice(0, 12);
  const fileSuffix = wsHash ? `-${wsHash}` : '';
  return {
    cacheKey,
    scopeKey: cacheScope,
    storePath: join(getGpuCacheDir(), `gpu-skill-vectors-${modelHash}${fileSuffix}.json`),
  };
}

function countRealSkills(entriesMap) {
  let count = 0;
  for (const slug of entriesMap.keys()) {
    if (slug !== '__none__') count++;
  }
  return count;
}

function hydrateSkillVectorEntries(raw, entries) {
  let dim = Number(raw.dim || 0);
  const nativeDim = Number(raw.nativeDim || 0);
  const storedConfiguredDim = Number(raw.configuredDim || 0);
  for (const [slug, val] of Object.entries(raw.entries)) {
    if (!val || !Array.isArray(val.chunks)) continue;
    const hydratedChunks = [];
    for (const c of val.chunks) {
      if (!c || !Array.isArray(c.vec) || c.vec.length === 0) continue;
      if (!dim) dim = c.vec.length;
      hydratedChunks.push({
        kind: String(c.kind || 'sec'),
        vec: Int8Array.from(c.vec),
      });
    }
    if (hydratedChunks.length > 0) {
      entries.set(slug, {
        sha1: String(val.sha1 || ''),
        skillFile: typeof val.skillFile === 'string' ? val.skillFile : '',
        chunks: hydratedChunks,
      });
    }
  }
  return { dim, nativeDim, storedConfiguredDim };
}

function serializeSkillVectorStorePayload(store) {
  const serialized = {};
  for (const [slug, val] of store.entries.entries()) {
    serialized[slug] = {
      sha1: val.sha1 || '',
      skillFile: val.skillFile || '',
      chunks: (val.chunks || []).map((c) => ({
        kind: c.kind || 'sec',
        vec: Array.from(c.vec || []),
      })),
    };
  }
  return {
    format: 'skill-i8-v1',
    model: store.model,
    dim: store.dim || 0,
    nativeDim: store.nativeDim || 0,
    configuredDim: Number(store.configuredDim || loadGpuConfig().gpuEmbedDim || 0) || 0,
    updatedAt: new Date().toISOString(),
    entries: serialized,
  };
}

async function loadSkillVectorStoreAsync(embedModel, customRoot = '', { wsAbsRoot = '', cfgOverride = null } = {}) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const { cacheKey, scopeKey, storePath } = getSkillVectorStoreMeta(embedModel, customRoot, wsAbsRoot);
  if (isGpuModelDisabled(embedModel)) {
    return {
      cacheKey,
      scopeKey,
      storePath,
      model: embedModel,
      dim: 0,
      nativeDim: 0,
      configuredDim: 0,
      metaMtimeMs: 0,
      skillsCount: 0,
      entries: new Map(),
    };
  }
  const preStat = storePath ? await statOrNullAsync(storePath) : null;
  let diskMtimeMs = preStat ? preStat.mtimeMs : 0;

  const mem = ramSkillVectorCache.get(cacheKey);
  const memDimOk = isVectorStoreDimCompatible(mem, embedModel, cfg);
  if (mem && sameEmbedModel(mem.model, embedModel) && (!storePath || mem.metaMtimeMs === diskMtimeMs) && memDimOk) {
    return mem;
  }

  const entries = new Map();
  let dim = 0;
  let nativeDim = 0;
  let storedConfiguredDim = 0;
  let loadFailed = false;
  if (storePath && preStat) {
    try {
      await withFileLockAsync(storePath, async () => {
        const stNow = await statOrNullAsync(storePath);
        if (!stNow) {
          diskMtimeMs = 0;
          return;
        }
        diskMtimeMs = stNow.mtimeMs;
        const raw = await safeReadJsonNoHealAsync(storePath);
        const dimOk = isVectorStoreDimCompatible(raw, embedModel, cfg);
        if (raw && raw.format === 'skill-i8-v1' && sameEmbedModel(raw.model, embedModel) && dimOk && raw.entries && typeof raw.entries === 'object') {
          const hydrated = hydrateSkillVectorEntries(raw, entries);
          dim = hydrated.dim;
          nativeDim = hydrated.nativeDim;
          storedConfiguredDim = hydrated.storedConfiguredDim;
        } else {
          loadFailed = true;
        }
      });
    } catch {
      entries.clear();
      dim = 0;
      nativeDim = 0;
      storedConfiguredDim = 0;
      loadFailed = true;
    }
  }

  if (loadFailed) {
    diskMtimeMs = 0;
    dim = 0;
    nativeDim = 0;
    storedConfiguredDim = 0;
  }

  const slot = {
    cacheKey,
    scopeKey,
    storePath,
    model: embedModel,
    dim,
    nativeDim,
    configuredDim: storedConfiguredDim || Number(cfg.gpuEmbedDim || 0) || 0,
    metaMtimeMs: diskMtimeMs,
    skillsCount: countRealSkills(entries),
    entries,
  };
  if (!loadFailed) {
    ramSkillVectorCache.set(cacheKey, slot);
  }
  return slot;
}

async function saveSkillVectorStoreAsync(store) {
  if (!store || !store.storePath) {
    return { ok: false, error: 'Missing skill vector storePath' };
  }
  try {
    const storeDir = path.dirname(store.storePath);
    await fsp.mkdir(storeDir, { recursive: true });
    await withFileLockAsync(store.storePath, async () => {
      await atomicWriteJsonAsync(store.storePath, serializeSkillVectorStorePayload(store), { spaces: 0 });
      const st = await statOrNullAsync(store.storePath);
      if (st) store.metaMtimeMs = st.mtimeMs;
    });
    store.lastSaveError = '';
    return { ok: true };
  } catch (err) {
    const errMsg = err?.message || String(err);
    store.lastSaveError = errMsg;
    return { ok: false, error: errMsg };
  }
}

function hasSkillIndexDriftAgainstEntries(skillStore, entries) {
  if (!skillStore || !skillStore.entries || skillStore.skillsCount === 0) return true;
  if (skillStore.skillsCount !== entries.length) return true;
  for (const e of entries) {
    const cached = skillStore.entries.get(e.slug);
    if (!cached || cached.sha1 !== e.sha1 || (cached.skillFile || '') !== (e.skillFile || '') || !Array.isArray(cached.chunks) || cached.chunks.length === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Проверяет, разошёлся ли кэш векторов скиллов с текущими установленными SKILL.md (новые, удалённые, изменённые или без skillFile).
 * @param {object} skillStore
 * @param {object} [opts={}]
 */
export function hasSkillIndexDrift(skillStore, { wsAbsRoot = '', discoveryOptions = null } = {}) {
  if (!skillStore || !skillStore.entries || skillStore.skillsCount === 0) return true;
  const entries = discoverSkillSemanticEntries('', { wsAbsRoot, ...(discoveryOptions || {}) });
  return hasSkillIndexDriftAgainstEntries(skillStore, entries);
}

async function hasSkillIndexDriftAsync(skillStore, { wsAbsRoot = '', discoveryOptions = null } = {}) {
  if (!skillStore || !skillStore.entries || skillStore.skillsCount === 0) return true;
  const entries = await discoverSkillSemanticEntriesAsync('', { wsAbsRoot, ...(discoveryOptions || {}) });
  return hasSkillIndexDriftAgainstEntries(skillStore, entries);
}

/**
 * Инкрементально строит и кэширует мульти-секционный векторный индекс скиллов в памяти/на диске
 * с контрастными анти-якорями __none__ (поддерживает инъекцию embedBatchFn для оффлайн-тестов).
 * @param {object} [opts={}]
 */
export async function indexSkillVectors({
  customRoot = '',
  wsAbsRoot = '',
  discoveryOptions = null,
  cfgOverride = null,
  timeoutMs = 15000,
  embedBatchFn = null,
  noAutostart = false,
  priority = 'background',
  isBackground = false,
  hwProbeFn = null,
  skipThermalGuard = false,
  signal = null,
} = {}) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuEmbedModel)) {
    return { ok: false, disabled: true, error: 'GPU embed model disabled' };
  }
  if (!embedBatchFn && !isGpuEmbedEnabled(cfg)) {
    return { ok: false, error: 'GPU semantic search disabled' };
  }
  const effectivePriority = priority || (isBackground ? 'background' : '');
  const effectiveBackground = Boolean(isBackground || effectivePriority === 'background');

  const [skillEntries, store] = await Promise.all([
    discoverSkillSemanticEntriesAsync(customRoot, { wsAbsRoot, ...(discoveryOptions || {}) }),
    loadSkillVectorStoreAsync(cfg.gpuEmbedModel, customRoot, { wsAbsRoot, cfgOverride: cfg }),
  ]);

  if (skillEntries.length === 0) {
    store.configuredDim = Number(cfg.gpuEmbedDim || 0) || 0;
    const hadEntries = store.entries.size > 0;
    store.entries.clear();
    store.skillsCount = 0;
    let saveRes = { ok: true };
    if (store.storePath && (hadEntries || await pathExistsAsync(store.storePath))) {
      saveRes = await saveSkillVectorStoreAsync(store);
    }
    return {
      ok: saveRes.ok !== false,
      ...(saveRes.ok === false ? { error: saveRes.error } : {}),
      skillsCount: 0,
      chunksCount: 0,
      updatedCount: 0,
      store,
    };
  }

  const anchorSha1 = createHash('sha1').update(CONTRASTIVE_SKILL_ANCHORS.join('\n')).digest('hex').slice(0, 16);
  const desiredEntries = [
    ...skillEntries,
    {
      slug: '__none__',
      sha1: anchorSha1,
      skillFile: '',
      chunks: CONTRASTIVE_SKILL_ANCHORS.map((text) => ({ kind: 'anchor', text })),
    },
  ];
  const validSlugs = new Set(desiredEntries.map((e) => e.slug));

  const prunedSlugs = [];
  for (const existingSlug of store.entries.keys()) {
    if (!validSlugs.has(existingSlug)) {
      prunedSlugs.push(existingSlug);
    }
  }

  const skillFileUpdates = [];
  const toEmbedEntries = [];
  for (const e of desiredEntries) {
    const cached = store.entries.get(e.slug);
    if (!cached || cached.sha1 !== e.sha1 || !Array.isArray(cached.chunks) || cached.chunks.length === 0) {
      toEmbedEntries.push(e);
    } else if ((cached.skillFile || '') !== (e.skillFile || '')) {
      skillFileUpdates.push({ slug: e.slug, skillFile: e.skillFile || '' });
    }
  }

  let grouped = null;
  let pendingNativeDim = 0;
  let pendingDim = 0;
  if (toEmbedEntries.length > 0) {
    if (!embedBatchFn) {
      if (!skipThermalGuard) {
        const hwBg = typeof hwProbeFn === 'function' ? hwProbeFn() : probeNvidiaGpu();
        const bgGuard = evaluateGpuThermalAndLoadGuard(hwBg, { isBackground: effectiveBackground });
        if (bgGuard.throttled) {
          return {
            ok: false,
            skippedThermalGuard: true,
            thermalReason: bgGuard.reason,
            tempC: bgGuard.tempC,
            utilPct: bgGuard.utilPct,
            error: bgGuard.message,
          };
        }
      }
      const estEmbedMb = estimateModelVramMb(cfg.gpuEmbedModel, gpuRuntime.ollamaTagsCache.map, [], cfg.gpuEmbedModel);
      if (estEmbedMb > (cfg.gpuMaxVramMb + VRAM_CAP_TOLERANCE_MB)) {
        return {
          ok: false,
          skippedVramCap: true,
          error: `Embed model ${cfg.gpuEmbedModel} (~${(estEmbedMb / 1024).toFixed(1)} GB) exceeds VRAM cap (${Math.round(cfg.gpuMaxVramMb / 1024)} GB)`,
        };
      }
      const ready = await ensureOllamaRunning(noAutostart ? { ...cfg, gpuAutoStart: false } : cfg);
      if (!ready.ok) {
        return { ok: false, error: ready.error || 'Ollama not reachable' };
      }
    }

    const flatItems = [];
    for (const e of toEmbedEntries) {
      for (const ch of e.chunks) {
        flatItems.push({ slug: e.slug, sha1: e.sha1, skillFile: e.skillFile || '', kind: ch.kind, text: ch.text });
      }
    }

    const rawEmbeddings = [];
    const batchSize = 48;
    const skillHttpOpts = (effectivePriority || signal)
      ? {
          ...(effectivePriority ? { priority: effectivePriority } : {}),
          ...(signal ? { signal } : {}),
        }
      : null;
    for (let i = 0; i < flatItems.length; i += batchSize) {
      if (signal?.aborted) {
        return { ok: false, aborted: true, error: 'Skill embed aborted' };
      }
      const slice = flatItems.slice(i, i + batchSize);
      const texts = slice.map((item) => item.text);
      if (embedBatchFn) {
        const out = await embedBatchFn(texts, 'document');
        const list = Array.isArray(out) ? out : (Array.isArray(out?.embeddings) ? out.embeddings : null);
        if (!list || list.length !== slice.length) {
          return { ok: false, error: 'Custom embedBatchFn returned mismatched embeddings' };
        }
        rawEmbeddings.push(...list);
      } else {
        const embedPayload = {
          model: cfg.gpuEmbedModel,
          input: texts.map((t) => formatEmbedInput(t, 'document', cfg.gpuEmbedModel)),
          truncate: true,
          keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
        };
        const res = skillHttpOpts
          ? await ollamaHttpJson('POST', '/api/embed', embedPayload, timeoutMs, cfg.gpuEndpoint, skillHttpOpts)
          : await ollamaHttpJson('POST', '/api/embed', embedPayload, timeoutMs, cfg.gpuEndpoint);
        if (!res.ok || !Array.isArray(res.data?.embeddings) || res.data.embeddings.length !== slice.length) {
          return {
            ok: false,
            ...(res?.aborted ? { aborted: true } : {}),
            error: res.error || 'Skill embed batch failed',
          };
        }
        rawEmbeddings.push(...res.data.embeddings);
      }
    }

    grouped = new Map();
    const skillMrlDim = resolveNativeMrlDimensions(cfg.gpuEmbedModel, cfg);
    for (let i = 0; i < flatItems.length; i++) {
      const metaItem = flatItems[i];
      const rawEmb = rawEmbeddings[i];
      const rawLen = rawEmb?.length || 0;
      const obsSkillNativeDim = !embedBatchFn
        ? rawLen
        : (rawLen > 0 && (skillMrlDim === 0 || rawLen !== skillMrlDim) ? rawLen : 0);
      if (!store.nativeDim && !pendingNativeDim && obsSkillNativeDim > 0) {
        pendingNativeDim = obsSkillNativeDim;
      }
      const normVec = normalizeVector(rawEmb, resolveMrlTargetDim(rawLen, cfg.gpuEmbedModel, cfg));
      if (!store.dim && !pendingDim && normVec.length > 0) pendingDim = normVec.length;
      const qVec = quantizeUnitToInt8(normVec);
      if (!grouped.has(metaItem.slug)) {
        grouped.set(metaItem.slug, { sha1: metaItem.sha1, skillFile: metaItem.skillFile || '', chunks: [] });
      }
      grouped.get(metaItem.slug).chunks.push({ kind: metaItem.kind, vec: qVec });
    }
  }

  // Apply all live store mutations atomically only after embedding succeeds
  store.configuredDim = Number(cfg.gpuEmbedDim || 0) || 0;
  if (!store.nativeDim && pendingNativeDim > 0) store.nativeDim = pendingNativeDim;
  if (!store.dim && pendingDim > 0) store.dim = pendingDim;
  for (const slug of prunedSlugs) {
    store.entries.delete(slug);
  }
  for (const upd of skillFileUpdates) {
    const cached = store.entries.get(upd.slug);
    if (cached) cached.skillFile = upd.skillFile;
  }
  if (grouped) {
    for (const [slug, val] of grouped.entries()) {
      store.entries.set(slug, val);
    }
  }

  const prunedCount = prunedSlugs.length;
  const metaDirty = skillFileUpdates.length > 0;
  store.skillsCount = countRealSkills(store.entries);
  ramSkillVectorCache.set(store.cacheKey, store);
  let saveRes = { ok: true };
  if (store.storePath && (toEmbedEntries.length > 0 || prunedCount > 0 || metaDirty)) {
    saveRes = await saveSkillVectorStoreAsync(store);
  }

  let chunksCount = 0;
  for (const val of store.entries.values()) {
    chunksCount += val.chunks?.length || 0;
  }
  return {
    ok: saveRes.ok !== false,
    ...(saveRes.ok === false ? { error: saveRes.error } : {}),
    skillsCount: store.skillsCount,
    chunksCount,
    updatedCount: toEmbedEntries.length,
    store,
  };
}

/**
 * Ранжирует скиллы по косинусному сходству к вектору задачи относительно контрастных анти-якорей __none__.
 * @param {Float32Array|number[]} qSkillVec
 * @param {object} skillStore
 * @param {object} [opts={}]
 */
export function scoreSkillVectorsWithQueryVec(
  qSkillVec,
  skillStore,
  { topK = 3, minScore = 0.46, minDeltaVsNone = 0.04, minMargin = 0.02 } = {}
) {
  if (!qSkillVec || qSkillVec.length === 0 || !skillStore?.entries || skillStore.entries.size === 0) {
    return { warm: false, bestNoneSim: 0, candidates: [], rawTop: [] };
  }

  let bestNoneSim = 0;
  const anchorEntry = skillStore.entries.get('__none__');
  if (anchorEntry?.chunks?.length > 0) {
    bestNoneSim = -1;
    for (const ch of anchorEntry.chunks) {
      if (!ch?.vec || ch.vec.length === 0) continue;
      const sim = dotProductUnit(qSkillVec, ch.vec);
      if (sim > bestNoneSim) bestNoneSim = sim;
    }
    if (bestNoneSim < -0.99) bestNoneSim = 0;
  }

  const rawScores = [];
  for (const [slug, entry] of skillStore.entries.entries()) {
    if (slug === '__none__' || !Array.isArray(entry?.chunks)) continue;
    let descSim = -1;
    let maxSecSim = -1;
    let maxNegSim = -1;

    for (const ch of entry.chunks) {
      if (!ch?.vec || ch.vec.length === 0) continue;
      const sim = dotProductUnit(qSkillVec, ch.vec);
      if (ch.kind === 'desc') {
        if (sim > descSim) descSim = sim;
      } else if (ch.kind === 'neg') {
        if (sim > maxNegSim) maxNegSim = sim;
      } else {
        if (sim > maxSecSim) maxSecSim = sim;
      }
    }

    if (descSim < 0 && maxSecSim < 0) continue;
    const effectiveDesc = descSim >= 0 ? descSim : maxSecSim;
    let baseScore = maxSecSim > 0
      ? (0.55 * Math.max(effectiveDesc, maxSecSim) + 0.45 * effectiveDesc)
      : effectiveDesc;
    if (maxNegSim > 0.55 && maxNegSim > baseScore - 0.03) {
      baseScore -= (maxNegSim - baseScore + 0.06);
    }

    rawScores.push({
      slug,
      skillFile: entry.skillFile || '',
      score: Number(baseScore.toFixed(4)),
      descSim: Number(effectiveDesc.toFixed(4)),
      maxSecSim: Number((maxSecSim > 0 ? maxSecSim : effectiveDesc).toFixed(4)),
    });
  }

  rawScores.sort((a, b) => b.score - a.score);
  const ranked = rawScores.map((item, idx) => {
    const nextScore = rawScores[idx + 1]?.score ?? 0;
    const deltaVsNone = Number((item.score - bestNoneSim).toFixed(4));
    const margin = Number((item.score - nextScore).toFixed(4));
    return {
      ...item,
      deltaVsNone,
      margin,
      confident: item.score >= 0.48 && deltaVsNone >= 0.05 && margin >= minMargin,
      source: 'vector',
    };
  });

  const candidates = ranked
    .filter((item) => item.score >= minScore && item.deltaVsNone >= minDeltaVsNone)
    .slice(0, topK);

  return {
    warm: true,
    bestNoneSim: Number(bestNoneSim.toFixed(4)),
    candidates,
    rawTop: ranked.slice(0, topK),
  };
}

/**
 * Единый горячий пакетный запрос (<150 мс): за один вызов /api/embed получает цели кода И семантические скиллы.
 * @param {string} wsAbsRoot
 * @param {string} query
 * @param {object} [opts={}]
 */
export async function peekWarmSemanticBundle(
  wsAbsRoot,
  query,
  {
    topK = 6,
    minSim = 0.38,
    skillTopK = 3,
    timeoutMs = 150,
    recordTelemetry = false,
    includeCode = true,
    includeSkills = true,
    includeTriage = false,
    triageCacheDir = '',
    cfgOverride = null,
    httpJsonFn = null,
  } = {}
) {
  const empty = { semanticFiles: [], semanticSkills: [], skillIndexWarm: false, semanticTriage: null };
  try {
    if (!httpJsonFn && gpuRuntime.ollamaOfflineUntilTs > Date.now()) {
      return empty;
    }
    const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
    if (!isGpuEmbedEnabled(cfg) || !query || String(query).trim().length < 5) {
      return empty;
    }

    const [codeStore, skillStore] = await Promise.all([
      includeCode && wsAbsRoot
        ? loadWorkspaceVectorStoreAsync(path.resolve(wsAbsRoot), cfg.gpuEmbedModel, { cfgOverride: cfg })
        : Promise.resolve(null),
      includeSkills
        ? loadSkillVectorStoreAsync(cfg.gpuEmbedModel, '', { wsAbsRoot, cfgOverride: cfg })
        : Promise.resolve(null),
    ]);
    const triageStore = includeTriage && String(query).trim().length >= 10
      ? loadSemanticTriageStore(cfg.gpuEmbedModel, { cacheDir: triageCacheDir })
      : null;

    let pendingBgSkillSyncScope = '';
    if (includeSkills && skillStore) {
      const scopeKey = skillStore.scopeKey || skillStore.cacheKey || '__default__';
      if (!(gpuRuntime.lastSkillSyncCheckByScope instanceof Map)) {
        gpuRuntime.lastSkillSyncCheckByScope = new Map();
      }
      if (!(gpuRuntime.bgSkillIndexInFlightByScope instanceof Map)) {
        gpuRuntime.bgSkillIndexInFlightByScope = new Map();
      }
      if (!gpuRuntime.bgSkillIndexInFlightByScope.get(scopeKey)) {
        const nowTs = Date.now();
        const lastCheckTs = gpuRuntime.lastSkillSyncCheckByScope.get(scopeKey) || 0;
        const needsEmptyWarm = skillStore.skillsCount === 0;
        const shouldCheckDrift = nowTs - lastCheckTs >= SKILL_SYNC_CHECK_TTL_MS;
        if (shouldCheckDrift) {
          gpuRuntime.lastSkillSyncCheckByScope.set(scopeKey, nowTs);
          gpuRuntime.lastSkillSyncCheckTs = nowTs;
          if (needsEmptyWarm || await hasSkillIndexDriftAsync(skillStore, { wsAbsRoot })) {
            pendingBgSkillSyncScope = scopeKey;
          }
        }
      }
    }

    const scheduleDeferredBgSkillSync = () => {
      if (!pendingBgSkillSyncScope) return;
      const scopeKey = pendingBgSkillSyncScope;
      pendingBgSkillSyncScope = '';
      if (gpuRuntime.bgSkillIndexInFlightByScope.get(scopeKey)) return;
      gpuRuntime.bgSkillIndexInFlightByScope.set(scopeKey, true);
      gpuRuntime.bgSkillIndexInFlight = true;
      indexSkillVectors({
        wsAbsRoot,
        cfgOverride: { ...cfg, gpuAutoStart: false },
        noAutostart: true,
        isBackground: true,
        priority: 'background',
      })
        .catch(() => {})
        .finally(() => {
          if (gpuRuntime.bgSkillIndexInFlightByScope instanceof Map) {
            gpuRuntime.bgSkillIndexInFlightByScope.delete(scopeKey);
            gpuRuntime.bgSkillIndexInFlight = gpuRuntime.bgSkillIndexInFlightByScope.size > 0;
          } else {
            gpuRuntime.bgSkillIndexInFlight = false;
          }
        });
    };

    try {
      const hasCode = Boolean(codeStore && codeStore.files.size > 0);
      const hasSkills = Boolean(skillStore && skillStore.skillsCount > 0);
      const hasTriage = Boolean(triageStore && Array.isArray(triageStore.items) && triageStore.items.length > 0);
      if (!hasCode && !hasSkills && !hasTriage) {
        return { ...empty, skillIndexWarm: false };
      }

      const mrlDim = resolveNativeMrlDimensions(cfg.gpuEmbedModel, cfg);
      const cacheDim = mrlDim || (Number(cfg?.gpuEmbedDim) || 0);
      let qCodeVec = hasCode ? getCachedEmbedQueryVector(cfg.gpuEmbedModel, cacheDim, 'query', query) : null;
      let qSkillVec = hasSkills ? getCachedEmbedQueryVector(cfg.gpuEmbedModel, cacheDim, 'skill_query', query) : null;
      let qTriageVec = hasTriage ? getCachedEmbedQueryVector(cfg.gpuEmbedModel, cacheDim, 'triage_query', query) : null;

      const inputs = [];
      let codeIdx = -1;
      let skillIdx = -1;
      let triageIdx = -1;
      if (hasCode && !qCodeVec) {
        codeIdx = inputs.length;
        inputs.push(formatEmbedInput(query, 'query', cfg.gpuEmbedModel));
      }
      if (hasSkills && !qSkillVec) {
        skillIdx = inputs.length;
        inputs.push(formatEmbedInput(query, 'skill_query', cfg.gpuEmbedModel));
      }
      if (hasTriage && !qTriageVec) {
        triageIdx = inputs.length;
        inputs.push(formatTriageEmbedInput(query, 'query', cfg.gpuEmbedModel));
      }

      const t0 = Date.now();
      if (inputs.length > 0) {
        const callHttp = typeof httpJsonFn === 'function' ? httpJsonFn : ollamaHttpJson;
        const res = await postOllamaEmbedWithMrlFallback(
          {
            model: cfg.gpuEmbedModel,
            input: inputs.length === 1 ? inputs[0] : inputs,
            truncate: true,
            keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
          },
          timeoutMs,
          cfg.gpuEndpoint,
          mrlDim,
          callHttp
        );
        if (!res.ok || !Array.isArray(res.data?.embeddings) || res.data.embeddings.length === 0) {
          if (!httpJsonFn && !res.ok && /(?:timeout|deadline)/i.test(String(res.error || '')) && !gpuRuntime.bgEmbedWarmInFlight) {
            gpuRuntime.bgEmbedWarmInFlight = true;
            ensureEmbedModelWarm({ cfgOverride: { ...cfg, gpuAutoStart: false }, noAutostart: true, isBackground: true }).catch(() => {}).finally(() => {
              gpuRuntime.bgEmbedWarmInFlight = false;
            });
          }
          return { ...empty, skillIndexWarm: false };
        }

        if (codeIdx >= 0 && Array.isArray(res.data.embeddings[codeIdx])) {
          const rawCode = res.data.embeddings[codeIdx];
          qCodeVec = normalizeVector(rawCode, resolveMrlTargetDim(rawCode.length, cfg.gpuEmbedModel, cfg));
          if (qCodeVec.length > 0) setCachedEmbedQueryVector(cfg.gpuEmbedModel, cacheDim, 'query', query, qCodeVec);
        }
        if (skillIdx >= 0 && Array.isArray(res.data.embeddings[skillIdx])) {
          const rawSkill = res.data.embeddings[skillIdx];
          qSkillVec = normalizeVector(rawSkill, resolveMrlTargetDim(rawSkill.length, cfg.gpuEmbedModel, cfg));
          if (qSkillVec.length > 0) setCachedEmbedQueryVector(cfg.gpuEmbedModel, cacheDim, 'skill_query', query, qSkillVec);
        }
        if (triageIdx >= 0 && Array.isArray(res.data.embeddings[triageIdx])) {
          const rawTriage = res.data.embeddings[triageIdx];
          qTriageVec = normalizeVector(rawTriage, resolveMrlTargetDim(rawTriage.length, cfg.gpuEmbedModel, cfg));
          if (qTriageVec.length > 0) setCachedEmbedQueryVector(cfg.gpuEmbedModel, cacheDim, 'triage_query', query, qTriageVec);
        }
      }

      let semanticFiles = [];
      if (hasCode && qCodeVec && qCodeVec.length > 0) {
        semanticFiles = scoreWorkspaceCodeTargets(qCodeVec, codeStore, { topK, minSim });
      }

      let semanticSkills = [];
      let skillScoredOk = false;
      if (hasSkills && qSkillVec && qSkillVec.length > 0) {
        const scored = scoreSkillVectorsWithQueryVec(qSkillVec, skillStore, { topK: skillTopK });
        semanticSkills = scored.candidates;
        skillScoredOk = true;
      }

      let semanticTriage = null;
      if (hasTriage && qTriageVec && qTriageVec.length > 0) {
        try {
          const remLlmMs = Math.max(80, Math.min(220, timeoutMs - (Date.now() - t0)));
          const triRes = await peekWarmSemanticTriage(query, {
            cfgOverride: cfg,
            cacheDir: triageCacheDir,
            precomputedQueryVec: qTriageVec,
            allowGreyZoneLlm: true,
            requireWarmLlm: true,
            llmTimeoutMs: remLlmMs,
            detachedWarm: false,
            httpFn: httpJsonFn,
          });
          if (triRes?.ok) {
            semanticTriage = triRes;
          }
        } catch {}
      }

      if (recordTelemetry && (semanticFiles.length > 0 || semanticSkills.length > 0 || semanticTriage?.ok)) {
        recordGpuTelemetryPatch((cur) => ({
          ...cur,
          semanticSearches: (cur.semanticSearches || 0) + 1,
          lastLatencyMs: Date.now() - t0,
          lastModel: cfg.gpuEmbedModel,
          lastMode: 'pre_invocation_warm',
          lastAt: new Date().toISOString(),
        }));
      }

      return { semanticFiles, semanticSkills, skillIndexWarm: hasSkills && skillScoredOk, semanticTriage };
    } finally {
      scheduleDeferredBgSkillSync();
    }
  } catch {
    return empty;
  }
}

/**
 * Прямой быстрый поиск семантических скиллов по тёплому индексу (<180 мс).
 * @param {string} query
 * @param {object} [opts={}]
 */
export async function peekWarmSemanticSkills(
  query,
  { topK = 3, timeoutMs = 180, wsAbsRoot = '', includeTriage = false, triageCacheDir = '', cfgOverride = null } = {}
) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (!isGpuEmbedEnabled(cfg)) {
    return { semanticSkills: [], skillIndexWarm: false };
  }
  const bundle = await peekWarmSemanticBundle(wsAbsRoot, query, {
    skillTopK: topK,
    timeoutMs,
    includeCode: false,
    includeSkills: true,
    includeTriage,
    triageCacheDir,
    cfgOverride,
  });
  return {
    semanticSkills: bundle.semanticSkills,
    skillIndexWarm: bundle.skillIndexWarm,
    ...(bundle.semanticTriage ? { semanticTriage: bundle.semanticTriage } : {}),
  };
}

/**
 * Генеративный фоллбэк-классификатор на локальной gemma4:12b (для серой зоны или оффлайн CLI).
 * Возвращает строгий JSON {"slug": "<exact_slug_or_none>", "confidence": 0.0}.
 * @param {string} queryText
 * @param {Array<object>} [skillsList=[]]
 * @param {object} [opts={}]
 */
export async function classifySkillWithLlm(
  queryText,
  skillsList = [],
  { timeoutMs = 12000, model = '', cfgOverride = null, chatHttpFn = null, tagModels = null, hwProbeFn = null, lang = '' } = {}
) {
  const cleanQuery = String(queryText || '').trim();
  const list = Array.isArray(skillsList) ? skillsList.filter((s) => s && s.slug) : [];
  if (!cleanQuery || list.length === 0) {
    return { ok: false, slug: '', confidence: 0 };
  }

  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const isEn = normalizeLang(lang || cfg.uiLanguage || readActiveUiLanguage(), 'en') === 'en';
  const requestedModel = model || cfg.gpuChatModel;
  if (isGpuModelDisabled(requestedModel)) {
    return {
      ok: false,
      disabled: true,
      skipped: true,
      reason: 'chat_model_disabled',
      slug: '',
      confidence: 0,
      error: 'GPU chat model disabled',
    };
  }
  if (!chatHttpFn && !isGpuChatEnabled(cfg)) {
    return { ok: false, slug: '', confidence: 0, error: 'GPU engine disabled' };
  }
  if (!chatHttpFn) {
    const ready = await ensureOllamaRunning(cfg);
    if (!ready.ok) {
      return { ok: false, slug: '', confidence: 0, error: ready.error || 'Ollama not reachable' };
    }
  }

  let targetModel = requestedModel;
  const shouldCheckVram = Boolean(!chatHttpFn || cfgOverride || tagModels);

  if (shouldCheckVram) {
    const hw = hwProbeFn ? hwProbeFn() : (!chatHttpFn ? probeNvidiaGpu() : null);
    let loadedModels = [];
    let tagSource = tagModels;
    if (!chatHttpFn) {
      const psRes = await ollamaHttpJson('GET', '/api/ps', null, 800, cfg.gpuEndpoint);
      loadedModels = Array.isArray(psRes?.data?.models) ? psRes.data.models : [];
      if (!tagSource) {
        tagSource = await getCachedOrFetchOllamaTagMap(cfg);
      }
    }
    const fit = evaluateVramModelFit({
      cfg: { ...cfg, gpuChatModel: requestedModel },
      tagModels: tagSource,
      loadedModels,
      hw,
    });
    const tagInventoryKnown = Array.isArray(tagSource) || (tagSource instanceof Map && tagSource.size > 0);
    if (fit.selectedSizeFits && (!tagInventoryKnown || fit.selectedChatDownloaded)) {
      targetModel = requestedModel;
    } else if (!model && fit.bestFallbackChatModel) {
      targetModel = fit.bestFallbackChatModel;
    } else {
      if (!chatHttpFn && loadedModels.length > 0) {
        await unloadModelsExceedingBudget({ cfg, loadedModels, tagModels: tagSource, hw });
      }
      return {
        ok: false,
        skippedVramCap: true,
        needsModelDownload: fit.needsModelDownload,
        recommendedPullModel: fit.recommendedPullModel,
        slug: '',
        confidence: 0,
        error: isEn
          ? (fit.reasonEn || fit.reasonRu || `Model ${requestedModel} exceeds ${fit.capGb} GB VRAM limit`)
          : (fit.reasonRu || `Модель ${requestedModel} превышает лимит ${fit.capGb} ГБ VRAM`),
      };
    }

    if (!chatHttpFn) {
      const estMb = estimateModelVramMb(targetModel, tagSource, [], cfg.gpuEmbedModel);
      await unloadModelsExceedingBudget({
        cfg,
        loadedModels,
        tagModels: tagSource,
        hw,
        reserveForModel: { name: targetModel, estVramMb: estMb, isEmbed: false },
      });
    }
  }

  const cappedCatalog = list.slice(0, 20);
  const catalogText = cappedCatalog
    .map((s) => `- ${s.slug}: ${String(s.description || s.name || s.slug).replace(/\s+/g, ' ').slice(0, 220)}`)
    .join('\n');
  const allowedSlugEnum = Array.from(new Set([...cappedCatalog.map((s) => s.slug), 'none']));
  const skillJsonSchema = {
    type: 'object',
    properties: {
      slug: { type: 'string', enum: allowedSlugEnum },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
    },
    required: ['slug', 'confidence'],
    additionalProperties: false,
  };

  const body = {
    model: targetModel,
    stream: false,
    keep_alive: cfg.gpuKeepAlive,
    format: skillJsonSchema,
    messages: [
      {
        role: 'system',
        content:
          'You are an intent classifier for engineering AI skills. Pick the single exact skill slug from the provided list ONLY if the task genuinely needs that specialized workflow; otherwise return "none" (e.g. generic CRUD, SQL design, git commands, simple Q&A or casual chat). Output strict JSON: {"slug":"<exact_slug_or_none>","confidence":0.0}.',
      },
      {
        role: 'user',
        content: `Task:\n${cleanQuery.slice(0, 1200)}\n\nAvailable skills:\n${catalogText}`,
      },
    ],
    options: {
      temperature: 0,
      num_predict: 96,
      num_ctx: resolveResidentNumCtx(cfg),
    },
  };
  if (/qwen3|gemma4/i.test(targetModel)) {
    body.think = false;
  }

  const invokeChat = async (payload) => {
    if (chatHttpFn) return chatHttpFn(payload);
    return ollamaHttpJson('POST', '/api/chat', payload, timeoutMs, cfg.gpuEndpoint);
  };

  let activeBody = body;
  let chatRes = await invokeChat(activeBody);
  if (!chatRes?.ok && Object.hasOwn(activeBody, 'think') && /think/i.test(String(chatRes?.error || ''))) {
    activeBody = { ...activeBody };
    delete activeBody.think;
    chatRes = await invokeChat(activeBody);
  }
  if (!chatRes?.ok && typeof activeBody.format === 'object' && /format|schema|json/i.test(String(chatRes?.error || ''))) {
    activeBody = { ...activeBody, format: 'json' };
    chatRes = await invokeChat(activeBody);
  }
  if (!chatRes?.ok) {
    return { ok: false, slug: '', confidence: 0, error: chatRes?.error || 'LLM classification failed' };
  }

  const rawContent = String(chatRes.data?.message?.content || chatRes.data?.response || '').trim();
  const parsed = parseStrictBackgroundJson(rawContent);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, slug: '', confidence: 0, error: 'Malformed JSON from LLM classifier' };
  }

  try {
    const rawSlug = String(parsed?.slug || '').trim().toLowerCase();
    const confidence = Number(parsed?.confidence ?? 0);
    if (!rawSlug || rawSlug === 'none') {
      return { ok: true, slug: '', confidence: Number.isFinite(confidence) ? confidence : 0, model: targetModel };
    }
    const matched = list.find((s) => s.slug.toLowerCase() === rawSlug);
    if (!matched || !Number.isFinite(confidence) || confidence < 0.55) {
      return { ok: true, slug: '', confidence: Number.isFinite(confidence) ? confidence : 0, model: targetModel };
    }
    return {
      ok: true,
      slug: matched.slug,
      confidence: Number(confidence.toFixed(4)),
      model: targetModel,
    };
  } catch {
    return { ok: false, slug: '', confidence: 0, error: 'JSON parse error from LLM classifier' };
  }
}

/**
 * Двухступенчатый AI-классификатор скиллов: Stage 1 векторы qwen3-embedding:0.6b -> Stage 2 gemma4:12b.
 * @param {string} queryText
 * @param {object} [opts={}]
 */
export async function matchSkillsAi(
  queryText,
  {
    customRoot = '',
    wsAbsRoot = '',
    allowLlmFallback = true,
    topK = 3,
    embedTimeoutMs = 5000,
    llmTimeoutMs = 12000,
    embedQueryFn = null,
    embedBatchFn = null,
    llmJudgeFn = null,
    cfgOverride = null,
  } = {}
) {
  const cleanQuery = String(queryText || '').trim();
  const skills = await discoverSkillSemanticEntriesAsync(customRoot, { wsAbsRoot });
  if (!cleanQuery || skills.length === 0) {
    return { ok: true, source: 'empty', bestSlug: '', candidates: [] };
  }

  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  let scored = null;
  let embedSkippedVramCap = false;

  if (!isGpuModelDisabled(cfg.gpuEmbedModel)) {
    try {
      const idxRes = await indexSkillVectors({
        customRoot,
        wsAbsRoot,
        cfgOverride: cfg,
        timeoutMs: embedTimeoutMs,
        embedBatchFn,
      });
      if (idxRes?.skippedVramCap) {
        embedSkippedVramCap = true;
      }

      if (idxRes?.ok && idxRes.store && idxRes.store.skillsCount > 0) {
        let rawQueryEmb = null;
        if (embedQueryFn) {
          const qOut = await embedQueryFn(cleanQuery);
          rawQueryEmb = Array.isArray(qOut) || ArrayBuffer.isView(qOut)
            ? qOut
            : (Array.isArray(qOut?.embeddings?.[0]) ? qOut.embeddings[0] : null);
        } else if (isGpuEmbedEnabled(cfg)) {
          const estEmbedMb = estimateModelVramMb(cfg.gpuEmbedModel, gpuRuntime.ollamaTagsCache.map, [], cfg.gpuEmbedModel);
          if (estEmbedMb > (cfg.gpuMaxVramMb + VRAM_CAP_TOLERANCE_MB)) {
            embedSkippedVramCap = true;
          } else {
            const embRes = await ollamaHttpJson(
              'POST',
              '/api/embed',
              {
                model: cfg.gpuEmbedModel,
                input: formatEmbedInput(cleanQuery, 'skill_query', cfg.gpuEmbedModel),
                truncate: true,
                keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
              },
              embedTimeoutMs,
              cfg.gpuEndpoint
            );
            if (embRes.ok && Array.isArray(embRes.data?.embeddings?.[0])) {
              rawQueryEmb = embRes.data.embeddings[0];
            }
          }
        }

        if (rawQueryEmb && rawQueryEmb.length > 0) {
          const qSkillVec = normalizeVector(
            rawQueryEmb,
            resolveMrlTargetDim(rawQueryEmb.length, cfg.gpuEmbedModel, cfg)
          );
          scored = scoreSkillVectorsWithQueryVec(qSkillVec, idxRes.store, { topK });

          if (scored.candidates[0]?.confident) {
            return {
              ok: true,
              source: 'vector',
              bestSlug: scored.candidates[0].slug,
              candidates: scored.candidates,
            };
          }

          const topRaw = scored.rawTop[0];
          if (topRaw && (topRaw.score - scored.bestNoneSim) <= -0.03) {
            return {
              ok: true,
              source: 'vector_none',
              bestSlug: '',
              candidates: [],
            };
          }
        }
      }
    } catch {}
  }

  if (allowLlmFallback && !isGpuModelDisabled(cfg.gpuChatModel)) {
    const bySlug = new Map(skills.map((s) => [s.slug, s]));
    const candidateMetas = scored?.rawTop?.length > 0
      ? scored.rawTop.slice(0, 5).map((r) => bySlug.get(r.slug)).filter(Boolean)
      : skills.slice(0, 20);
    if (candidateMetas.length > 0) {
      const llmRes = llmJudgeFn
        ? await llmJudgeFn(cleanQuery, candidateMetas)
        : await classifySkillWithLlm(cleanQuery, candidateMetas, { timeoutMs: llmTimeoutMs, cfgOverride: cfg });
      if (llmRes?.ok && llmRes.slug) {
        const conf = Number(llmRes.confidence || 0.7);
        return {
          ok: true,
          source: 'llm_fallback',
          bestSlug: llmRes.slug,
          candidates: [
            {
              slug: llmRes.slug,
              score: Number(conf.toFixed(4)),
              confident: true,
              source: 'llm_fallback',
            },
          ],
        };
      }
    }
  }

  return {
    ok: true,
    source: 'none',
    bestSlug: '',
    candidates: scored?.candidates || [],
    ...(embedSkippedVramCap ? { skippedVramCap: true } : {}),
  };
}
