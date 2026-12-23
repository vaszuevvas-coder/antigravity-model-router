import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTunnelTempDir } from '../../core/cache-dir.mjs';
import { removePathWithRetry } from '../../core/safe-json.mjs';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const STALE_RELEASE_DIST_PREFIX = 'amr-release-dist-';
const STALE_RELEASE_PARENT_PREFIX = 'amr-release-';
const STALE_RELEASE_DIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function removeDirBestEffort(targetDir) {
  try {
    if (!removePathWithRetry(targetDir, { recursive: true })) {
      fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
  } catch {}
}

export function cleanupStaleReleaseDistDirs({
  roots = null,
  maxAgeMs = STALE_RELEASE_DIST_MAX_AGE_MS,
  now = Date.now(),
} = {}) {
  const safeMaxAgeMs = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0
    ? Number(maxAgeMs)
    : STALE_RELEASE_DIST_MAX_AGE_MS;
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const searchRoots = new Set();
  if (Array.isArray(roots)) {
    for (const r of roots) {
      if (typeof r === 'string' && r.trim()) searchRoots.add(r.trim());
    }
  } else {
    try {
      const tempDir = resolveTunnelTempDir();
      if (tempDir) searchRoots.add(tempDir);
    } catch {}
    searchRoots.add(path.join(ROOT_DIR, '.cache'));
  }

  const isStaleDir = (fullPath) => {
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
      return Number.isFinite(st.mtimeMs) && (safeNow - st.mtimeMs) > safeMaxAgeMs;
    } catch {
      return false;
    }
  };

  for (const root of searchRoots) {
    let entries;
    try {
      if (!fs.existsSync(root)) continue;
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of entries) {
      const name = dirent?.name || '';
      if (!name) continue;
      const full = path.join(root, name);
      if (name.startsWith(STALE_RELEASE_DIST_PREFIX)) {
        if (isStaleDir(full)) {
          removeDirBestEffort(full);
        }
        continue;
      }
      // Also clean stale nested amr-release-dist-* left under amr-release-* temp roots
      if (name.startsWith(STALE_RELEASE_PARENT_PREFIX)) {
        let parentWasStale = false;
        let subEntries;
        try {
          const parentSt = fs.lstatSync(full);
          if (!parentSt.isDirectory() || parentSt.isSymbolicLink()) continue;
          parentWasStale = Number.isFinite(parentSt.mtimeMs) && (safeNow - parentSt.mtimeMs) > safeMaxAgeMs;
          subEntries = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          continue;
        }
        let removedAny = false;
        for (const sub of subEntries) {
          const subName = sub?.name || '';
          if (!subName.startsWith(STALE_RELEASE_DIST_PREFIX)) continue;
          const subFull = path.join(full, subName);
          if (isStaleDir(subFull)) {
            removeDirBestEffort(subFull);
            removedAny = true;
          }
        }
        if (removedAny && parentWasStale) {
          try {
            if (fs.readdirSync(full).length === 0) {
              removeDirBestEffort(full);
            }
          } catch {}
        }
      }
    }
  }
}

function isPidAliveSafe(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

process.env.TUNNEL_TEST_ISOLATE_INSTALLED ??= '1';
delete process.env.ANTIGRAVITY_LS_ADDRESS;
delete process.env.ANTIGRAVITY_CSRF_TOKEN;
delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
delete process.env.ANTIGRAVITY_PROJECT_ID;
delete process.env.SIDECAR_TOKEN;
delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;

function cleanupOwnedSuiteCacheDir() {
  const dir = ownedSuiteCacheDir;
  if (!dir) return;
  ownedSuiteCacheDir = '';
  if (process.env.TUNNEL_CACHE_DIR === dir) {
    delete process.env.TUNNEL_CACHE_DIR;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {}
}

let ownedSuiteCacheDir = '';
if (!process.env.TUNNEL_CACHE_DIR) {
  const suiteTempRoot = resolveTunnelTempDir();
  // Best-effort sweep of prior exited suite caches whose v8-compile-cache was locked until exit on Windows
  try {
    const cutoff = Date.now() - 1_800_000;
    for (const name of fs.readdirSync(suiteTempRoot)) {
      if (!name.startsWith('amr-suite-cache-')) continue;
      const pidMatch = /^amr-suite-cache-(\d+)-/.exec(name);
      if (pidMatch && isPidAliveSafe(Number(pidMatch[1]))) continue;
      const full = path.join(suiteTempRoot, name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
  ownedSuiteCacheDir = fs.mkdtempSync(path.join(suiteTempRoot, `amr-suite-cache-${process.pid}-`));
  process.env.TUNNEL_CACHE_DIR = ownedSuiteCacheDir;
  process.once('exit', cleanupOwnedSuiteCacheDir);
}

export const SUITE_CACHE_DIR = process.env.TUNNEL_CACHE_DIR;

// Best-effort sweep of stale (>24h) amr-release-dist-* leftovers from prior runs
try {
  cleanupStaleReleaseDistDirs();
} catch {}

const createdTempDirs = new Set();

function cleanupCreatedTempDirs() {
  for (const dir of Array.from(createdTempDirs)) {
    createdTempDirs.delete(dir);
    removeDirBestEffort(dir);
  }
  try {
    cleanupStaleReleaseDistDirs();
  } catch {}
}

process.once('exit', cleanupCreatedTempDirs);

export function makeTempDir(prefix = 'amr-test-') {
  const rawDir = fs.mkdtempSync(path.join(resolveTunnelTempDir(), prefix));
  let dir = rawDir;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      dir = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawDir) : fs.realpathSync(rawDir);
    } catch {}
  }
  createdTempDirs.add(dir);
  return dir;
}

export async function closeServerSafely(server, timeoutMs = 2000) {
  if (!server || typeof server.close !== 'function') return;
  if (server.listening === false) {
    try { server.closeAllConnections?.(); } catch {}
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, Math.max(100, Number(timeoutMs) || 2000));
    timer.unref?.();
    try {
      server.close(done);
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    } catch {
      done();
    }
  });
}

export function registerSuiteLifecycle(testRunner, { cleanupFns = [] } = {}) {
  testRunner.after(async () => {
    for (const fn of cleanupFns) {
      if (typeof fn !== 'function') continue;
      try {
        await fn();
      } catch {}
    }
    try {
      const { knowledgeHub } = await import('../../core/sqlite-knowledge-hub.mjs');
      knowledgeHub?.close?.();
    } catch {}
    cleanupCreatedTempDirs();
  });
}
