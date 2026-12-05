import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTunnelTempDir } from '../../core/cache-dir.mjs';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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

const createdTempDirs = new Set();

function cleanupCreatedTempDirs() {
  for (const dir of Array.from(createdTempDirs)) {
    createdTempDirs.delete(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  }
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
