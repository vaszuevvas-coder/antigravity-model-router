#!/usr/bin/env node
/**
 * @file audit-ledger.mjs
 * @description Deterministic, SHA-256 incremental per-file audit queue and bug-triage ledger.
 *              Persists scan state and verified findings outside the target repo to survive context loss.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path, { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditFileItem } from './lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from './lib/graph-and-contracts.mjs';
import { collectAndDetectStack } from './lib/stack-detector.mjs';

export const CODE_LANGUAGES = new Set([
  'javascript',
  'typescript',
  'python',
  'go',
  'rust',
  'c_cpp',
  'csharp',
  'java',
  'web',
  'sql',
  'shell',
  'ci_container',
]);

export const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2']);
export const VALID_FINDING_STATUSES = new Set([
  'raw',
  'verified',
  'false_positive',
  'fixed',
  'tested',
  'blocked',
  'wontfix',
]);
export const VALID_CATEGORIES = new Set([
  'bug',
  'race',
  'leak',
  'error_handling',
  'security',
  'contract',
  'test_flaw',
]);

const RETRYABLE_WIN_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_ARR = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.min(500, Math.floor(ms)));
  if (SLEEP_ARR) {
    try {
      Atomics.wait(SLEEP_ARR, 0, 0, waitMs);
      return;
    } catch {}
  }
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    // busy wait fallback when SharedArrayBuffer is unavailable
  }
}

function positiveInt(val, fallback) {
  if (typeof val === 'boolean' || val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  const floored = Math.floor(n);
  return Number.isFinite(n) && floored >= 1 ? floored : fallback;
}

function normalizePrefixList(raw) {
  if (!raw || typeof raw === 'boolean') return [];
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return arr
    .filter((s) => typeof s === 'string')
    .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(Boolean);
}

function matchesAnyPrefix(relPosix, prefixes) {
  for (const p of prefixes) {
    if (relPosix === p || relPosix.startsWith(`${p}/`)) return true;
  }
  return false;
}

export function sha256Text(text = '') {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function resolveDefaultLedgerPath(targetDir, options = {}) {
  if (typeof options.ledgerPath === 'string' && options.ledgerPath.trim()) {
    return resolve(options.ledgerPath.trim());
  }
  const absTarget = resolve(targetDir || process.cwd());
  const normKey = process.platform === 'win32' ? absTarget.toLowerCase() : absTarget;
  const hash = createHash('sha256').update(normKey, 'utf8').digest('hex').slice(0, 12);
  const envDir =
    (typeof options.envDir === 'string' && options.envDir.trim()) ||
    (typeof process.env.AUDIT_LEDGER_DIR === 'string' && process.env.AUDIT_LEDGER_DIR.trim()) ||
    join(os.homedir(), '.cache', 'deep-stress-auditor', 'ledgers');
  return join(resolve(envDir), `${hash}.json`);
}

const RESERVED_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function safeNormalizeRelPath(targetDir, rawFile) {
  if (typeof rawFile !== 'string' || !rawFile.trim()) {
    throw new Error('File path must be a non-empty string');
  }
  const absRoot = resolve(targetDir || process.cwd());
  const cleaned = rawFile.trim().replace(/\\/g, '/');
  const absFile = isAbsolute(cleaned) ? resolve(cleaned) : resolve(absRoot, cleaned);
  const rel = relative(absRoot, absFile);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error(`Path escapes targetRoot (${absRoot}): ${rawFile}`);
  }
  const normRel = rel.replace(/\\/g, '/');
  if (RESERVED_PROTO_KEYS.has(normRel)) {
    throw new Error(`Reserved prototype key is not allowed as file path: ${rawFile}`);
  }
  return normRel;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function parseLockOwner(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const parts = trimmed.split(':');
  if (parts.length < 3) return null;
  const pid = Number(parts[0]);
  const ts = Number(parts[1]);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(ts) || ts <= 0) return null;
  return { token: trimmed, pid, ts };
}

function inspectLockDirState(targetLockDir, targetOwnerFile, staleMs, emptyGraceMs = staleMs) {
  let st;
  try {
    st = statSync(targetLockDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { state: 'missing' };
    return { state: 'transient' };
  }

  let ownerRaw = null;
  let owner = null;
  try {
    ownerRaw = readFileSync(targetOwnerFile, 'utf8').trim();
    owner = parseLockOwner(ownerRaw);
  } catch (ownerErr) {
    if (ownerErr?.code !== 'ENOENT' && ownerErr?.code !== 'ENOTDIR') {
      return { state: 'transient' };
    }
  }

  if (owner) {
    if (isPidAlive(owner.pid)) {
      return { state: 'live', ownerRaw, owner };
    }
    const deadStaleMs = Math.min(staleMs, 50);
    const now = Date.now();
    const ageMs = Math.max(now - st.mtimeMs, now - owner.ts);
    return ageMs > deadStaleMs
      ? { state: 'stale', ownerRaw, owner }
      : { state: 'fresh', ownerRaw, owner };
  }

  const ageMs = Date.now() - st.mtimeMs;
  const threshold = ownerRaw === null ? emptyGraceMs : staleMs;
  return ageMs > threshold
    ? { state: 'stale', ownerRaw, owner: null }
    : { state: 'fresh', ownerRaw, owner: null };
}

function writeOwnerFileWithRetry(dirPath, ownerFilePath, token) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      writeFileSync(ownerFilePath, token, { encoding: 'utf8', flag: 'wx' });
      return { ok: true, retryable: false };
    } catch (writeErr) {
      if (writeErr?.code === 'ENOENT' || writeErr?.code === 'EEXIST') {
        return { ok: false, retryable: true };
      }
      if (RETRYABLE_WIN_CODES.has(writeErr?.code)) {
        if (attempt < 3) {
          sleepSync(10 * (attempt + 1));
          continue;
        }
        // Only remove if empty; never recursively delete a directory another holder may own.
        try { rmdirSync(dirPath); } catch {}
        return { ok: false, retryable: true };
      }
      try { rmdirSync(dirPath); } catch {}
      throw writeErr;
    }
  }
  try { rmdirSync(dirPath); } catch {}
  return { ok: false, retryable: true };
}

function releaseOwnedLockDir(dirPath, ownerFilePath, expectedToken) {
  let stillOwned = false;
  try {
    stillOwned = readFileSync(ownerFilePath, 'utf8').trim() === expectedToken;
  } catch {
    stillOwned = false;
  }
  if (!stillOwned) return;

  const releaseDir = `${dirPath}.release.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}`;
  let moved = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (readFileSync(ownerFilePath, 'utf8').trim() !== expectedToken) return;
      renameSync(dirPath, releaseDir);
      moved = true;
      break;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!RETRYABLE_WIN_CODES.has(err?.code) || attempt === 3) break;
      sleepSync(10 * (attempt + 1));
    }
  }
  if (moved) {
    try {
      rmSync(releaseDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    } catch {}
    return;
  }
  try {
    if (readFileSync(ownerFilePath, 'utf8').trim() === expectedToken) {
      unlinkSync(ownerFilePath);
      rmdirSync(dirPath);
    }
  } catch {}
}

function tryEvictStaleLock(lockDir, ownerFile, staleMs) {
  const emptyGraceMs = Math.max(staleMs, 50);
  const initial = inspectLockDirState(lockDir, ownerFile, staleMs, emptyGraceMs);
  if (initial.state !== 'stale') return false;

  // Serialize stale-lock eviction under an atomic guard directory so we never speculatively rename a live lockDir.
  const evictDir = `${lockDir}.evict`;
  const evictOwnerFile = join(evictDir, 'owner');
  const evictToken = `${process.pid}:${Date.now()}:${randomBytes(6).toString('hex')}`;
  let evictAcquired = false;

  try {
    mkdirSync(evictDir);
    const written = writeOwnerFileWithRetry(evictDir, evictOwnerFile, evictToken);
    if (!written.ok) return false;
    evictAcquired = true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const evictEmptyGraceMs = Math.max(staleMs, 1000);
      const evictState = inspectLockDirState(evictDir, evictOwnerFile, staleMs, evictEmptyGraceMs);
      if (evictState.state === 'stale') {
        const deadEvict = `${evictDir}.dead.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}`;
        try {
          renameSync(evictDir, deadEvict);
          rmSync(deadEvict, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
        } catch {}
      }
      return false;
    }
    if (RETRYABLE_WIN_CODES.has(err?.code)) return false;
    throw err;
  }

  try {
    // Re-stat and re-read lockDir/owner inside the eviction guard before touching lockDir.
    const confirmed = inspectLockDirState(lockDir, ownerFile, staleMs, emptyGraceMs);
    if (confirmed.state !== 'stale') return false;
    try {
      if (readFileSync(evictOwnerFile, 'utf8').trim() !== evictToken) return false;
    } catch {
      return false;
    }

    const staleDir = `${lockDir}.stale.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}`;
    try {
      renameSync(lockDir, staleDir);
    } catch {
      return false;
    }
    try {
      rmSync(staleDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    } catch {}
    return true;
  } finally {
    if (evictAcquired) {
      releaseOwnedLockDir(evictDir, evictOwnerFile, evictToken);
    }
  }
}

export function withLedgerLock(ledgerPath, fn, options = {}) {
  const timeoutMs = positiveInt(options.timeoutMs, 8000);
  const staleMs = positiveInt(options.staleMs, 30000);
  const lockDir = `${ledgerPath}.lock`;
  const ownerFile = join(lockDir, 'owner');
  const ownerToken = `${process.pid}:${Date.now()}:${randomBytes(6).toString('hex')}`;
  mkdirSync(dirname(ledgerPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      mkdirSync(lockDir);
      const written = writeOwnerFileWithRetry(lockDir, ownerFile, ownerToken);
      if (written.ok) {
        acquired = true;
        break;
      }
      sleepSync(10);
      continue;
    } catch (err) {
      if (RETRYABLE_WIN_CODES.has(err?.code)) {
        sleepSync(20);
        continue;
      }
      if (err?.code !== 'EEXIST') throw err;
      if (tryEvictStaleLock(lockDir, ownerFile, staleMs)) {
        continue;
      }
      sleepSync(20);
    }
  }
  if (!acquired) {
    throw new Error(`Timed out waiting for ledger lock: ${lockDir}`);
  }

  try {
    return fn();
  } finally {
    releaseOwnedLockDir(lockDir, ownerFile, ownerToken);
  }
}

export function atomicWriteLedger(ledgerPath, data) {
  const dir = dirname(ledgerPath);
  mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${ledgerPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, payload, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        renameSync(tmpPath, ledgerPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_WIN_CODES.has(err?.code) || attempt === 11) break;
        sleepSync(Math.min(60, 10 * (attempt + 1)));
      }
    }
    if (lastErr) {
      throw lastErr;
    }
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function readLedgerOrNull(ledgerPath) {
  if (!existsSync(ledgerPath)) return null;
  let raw = '';
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      raw = readFileSync(ledgerPath, 'utf8');
      lastErr = null;
      break;
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      lastErr = err;
      if (!RETRYABLE_WIN_CODES.has(err?.code) || attempt === 5) break;
      sleepSync(20 * (attempt + 1));
    }
  }
  if (lastErr) {
    throw new Error(`Audit ledger unreadable at ${ledgerPath}: ${lastErr?.message || lastErr}`);
  }
  const cleanRaw = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
  let parsed;
  try {
    parsed = JSON.parse(cleanRaw);
  } catch (err) {
    throw new Error(`Audit ledger contains invalid JSON at ${ledgerPath}: ${err?.message || err}. Use --fresh to reinitialize.`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.schemaVersion !== 1 ||
    !parsed.files ||
    typeof parsed.files !== 'object' ||
    Array.isArray(parsed.files)
  ) {
    throw new Error(`Audit ledger has invalid schema at ${ledgerPath}. Use --fresh to reinitialize.`);
  }
  if (!Array.isArray(parsed.findings)) parsed.findings = [];
  const safeFiles = Object.create(null);
  for (const [k, v] of Object.entries(parsed.files)) {
    if (!RESERVED_PROTO_KEYS.has(k)) safeFiles[k] = v;
  }
  parsed.files = safeFiles;
  return parsed;
}

function requireLedger(ledgerPath) {
  const ledger = readLedgerOrNull(ledgerPath);
  if (!ledger) {
    throw new Error(`Audit ledger not found or invalid at ${ledgerPath}. Run "init" first.`);
  }
  return ledger;
}

function createEmptyLedger(absRoot, config) {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    targetRoot: absRoot,
    createdAt: now,
    updatedAt: now,
    config,
    nextFindingSeq: 1,
    files: Object.create(null),
    findings: [],
  };
}

function countLines(text = '') {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

export function buildPendingBatches(ledger, options = {}) {
  if (!ledger || typeof ledger !== 'object') return [];
  const safeOpts = options && typeof options === 'object' ? options : {};
  const cfg = ledger?.config || {};
  const claimTtlMs = positiveInt(safeOpts.claimTtlMs ?? cfg.claimTtlMs, 1800000);
  const largeFileLines = positiveInt(safeOpts.largeFileLines ?? cfg.largeFileLines, 400);
  const batchSize = positiveInt(safeOpts.batchSize ?? cfg.batchSize, 1);
  const maxBatchLines = positiveInt(safeOpts.maxBatchLines ?? cfg.maxBatchLines, 700);
  const nowMs = Number.isFinite(safeOpts.nowMs) ? safeOpts.nowMs : Date.now();

  const candidates = [];
  for (const entry of Object.values(ledger.files || {})) {
    if (!entry) continue;
    if (entry.status === 'pending') {
      candidates.push(entry);
    } else if (entry.status === 'in_progress') {
      const claimedMs = entry.claimedAt ? Date.parse(entry.claimedAt) : 0;
      if (!Number.isFinite(claimedMs) || nowMs - claimedMs >= claimTtlMs) {
        candidates.push(entry);
      }
    }
  }

  const dirOf = (rel) => {
    const idx = rel.lastIndexOf('/');
    return idx === -1 ? '.' : rel.slice(0, idx);
  };

  candidates.sort((a, b) => {
    const tDiff = Number(Boolean(a.isTestFile)) - Number(Boolean(b.isTestFile));
    if (tDiff !== 0) return tDiff;
    const bDiff = (Number(b.blastScore) || 0) - (Number(a.blastScore) || 0);
    if (bDiff !== 0) return bDiff;
    const dDiff = dirOf(a.relPath).localeCompare(dirOf(b.relPath));
    if (dDiff !== 0) return dDiff;
    return a.relPath.localeCompare(b.relPath);
  });

  const batches = [];
  let curGroup = [];
  let curLines = 0;
  let curDir = '';

  const toBatchFile = (e) => ({
    relPath: e.relPath,
    absPath: resolve(ledger.targetRoot, e.relPath),
    lines: e.lines,
    sha256: e.sha256,
    language: e.language,
    isTestFile: Boolean(e.isTestFile),
    blastScore: Number(e.blastScore) || 0,
    imports: Array.isArray(e.imports) ? e.imports : [],
    importers: Array.isArray(e.importers) ? e.importers : [],
  });

  const flushGroup = () => {
    if (curGroup.length === 0) return;
    batches.push({
      batchId: '',
      totalLines: curLines,
      files: curGroup.map(toBatchFile),
    });
    curGroup = [];
    curLines = 0;
    curDir = '';
  };

  for (const entry of candidates) {
    if (entry.lines >= largeFileLines || batchSize === 1) {
      flushGroup();
      batches.push({
        batchId: '',
        totalLines: entry.lines,
        files: [toBatchFile(entry)],
      });
      continue;
    }
    const entryDir = dirOf(entry.relPath);
    if (
      curGroup.length > 0 &&
      (curGroup.length >= batchSize ||
        curLines + entry.lines > maxBatchLines ||
        curDir !== entryDir ||
        Boolean(curGroup[0].isTestFile) !== Boolean(entry.isTestFile))
    ) {
      flushGroup();
    }
    curGroup.push(entry);
    curLines += entry.lines;
    curDir = entryDir;
  }
  flushGroup();

  return batches.map((b, idx) => ({
    ...b,
    batchId: `B${String(idx + 1).padStart(3, '0')}`,
  }));
}

export function initLedger(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const config = {
    excludeTests: Boolean(options.excludeTests),
    allFiles: Boolean(options.allFiles),
    include: normalizePrefixList(options.include),
    exclude: normalizePrefixList(options.exclude),
    largeFileLines: positiveInt(options.largeFileLines, 400),
    batchSize: positiveInt(options.batchSize, 1),
    maxBatchLines: positiveInt(options.maxBatchLines, 700),
    claimTtlMs: positiveInt(options.claimTtlMs, 1800000),
  };

  const stack = collectAndDetectStack(absRoot, {
    skipFileText: false,
    maxFiles: positiveInt(options.maxFiles, 5000),
  });

  // Compute 1-hop dependency graph & Blast Radius scores via shared stress-auditor analyzer
  const importersByRel = new Map();
  const importsByRel = new Map();
  const blastByRel = new Map();
  try {
    const fileResults = (stack.files || []).map((f) => auditFileItem({ ...f, fuzzEnabled: false }));
    const crossRes = analyzeCrossFileAndContracts({
      rootDir: stack.rootDir || absRoot,
      dirEntriesCache: stack.dirEntriesCache || new Map(),
      manifests: stack.manifests || { packageJsonPaths: [], tsconfigPaths: [], envExamplePaths: [] },
      rootPkg: stack.rootPkg || null,
      fileResults,
    });
    if (crossRes?.adjMap instanceof Map) {
      for (const [fromRel, targets] of crossRes.adjMap.entries()) {
        const allTargets = Array.isArray(targets) ? targets : [];
        importsByRel.set(fromRel, allTargets.slice(0, 20));
        const seenTargets = new Set();
        for (const toRel of allTargets) {
          if (seenTargets.has(toRel)) continue;
          seenTargets.add(toRel);
          if (!importersByRel.has(toRel)) importersByRel.set(toRel, []);
          importersByRel.get(toRel).push(fromRel);
        }
      }
    }
    for (const hub of crossRes?.blastRadiusHubs || []) {
      if (hub?.file) {
        blastByRel.set(hub.file, Number(hub.hubScore ?? hub.score) || 0);
      }
    }
  } catch {}

  const activeFiles = [];
  for (const f of stack.files || []) {
    if (!f || f.readError) continue;
    if (!config.allFiles && !CODE_LANGUAGES.has(f.language)) continue;
    if (config.excludeTests && f.isTestFile) continue;
    const rel = String(f.relPath || '').replace(/\\/g, '/');
    if (!rel) continue;
    if (config.include.length > 0 && !matchesAnyPrefix(rel, config.include)) continue;
    if (config.exclude.length > 0 && matchesAnyPrefix(rel, config.exclude)) continue;
    const allImps = importersByRel.get(rel) || [];
    const imps = allImps.slice(0, 20);
    activeFiles.push({
      relPath: rel,
      language: f.language || 'text',
      isTestFile: Boolean(f.isTestFile),
      lines: countLines(f.text || ''),
      bytes: Number(f.size) || Buffer.byteLength(f.text || '', 'utf8'),
      sha256: sha256Text(f.text || ''),
      blastScore: blastByRel.has(rel) ? blastByRel.get(rel) : allImps.length,
      imports: importsByRel.get(rel) || [],
      importers: imps,
    });
  }

  return withLedgerLock(ledgerPath, () => {
    const prev = options.fresh ? null : readLedgerOrNull(ledgerPath);
    const ledger = prev || createEmptyLedger(absRoot, config);
    const now = new Date().toISOString();
    ledger.targetRoot = absRoot;
    ledger.updatedAt = now;
    ledger.config = config;

    let added = 0;
    let requeuedChanged = 0;
    let unchangedScanned = 0;
    let removed = 0;
    const seen = new Set();

    for (const item of activeFiles) {
      if (RESERVED_PROTO_KEYS.has(item.relPath)) continue;
      seen.add(item.relPath);
      const existing = Object.hasOwn(ledger.files, item.relPath) ? ledger.files[item.relPath] : null;
      if (!existing) {
        ledger.files[item.relPath] = {
          ...item,
          status: 'pending',
          revision: 1,
          claimedAt: null,
          scannedAt: null,
          scannedSha256: null,
        };
        added++;
      } else if (existing.status === 'removed') {
        if (existing.scannedSha256 && existing.scannedSha256 === item.sha256) {
          ledger.files[item.relPath] = {
            ...existing,
            ...item,
            status: 'scanned',
            claimedAt: null,
          };
          unchangedScanned++;
        } else if (existing.sha256 === item.sha256) {
          ledger.files[item.relPath] = {
            ...existing,
            ...item,
            status: 'pending',
            claimedAt: null,
          };
        } else {
          ledger.files[item.relPath] = {
            ...existing,
            ...item,
            status: 'pending',
            revision: (Number(existing.revision) || 1) + 1,
            claimedAt: null,
          };
          for (const fnd of ledger.findings) {
            if (fnd.file === item.relPath && (fnd.status === 'raw' || fnd.status === 'verified')) {
              fnd.staleFileChanged = true;
              fnd.updatedAt = now;
            }
          }
          requeuedChanged++;
        }
      } else if (existing.sha256 === item.sha256 && existing.status === 'scanned') {
        ledger.files[item.relPath] = {
          ...existing,
          ...item,
          status: 'scanned',
          claimedAt: null,
        };
        unchangedScanned++;
      } else if (
        existing.sha256 === item.sha256 &&
        (existing.status === 'pending' || existing.status === 'in_progress')
      ) {
        ledger.files[item.relPath] = {
          ...existing,
          ...item,
          status: existing.status,
        };
      } else {
        const contentChanged = existing.sha256 !== item.sha256;
        ledger.files[item.relPath] = {
          ...existing,
          ...item,
          status: 'pending',
          revision: contentChanged ? (Number(existing.revision) || 1) + 1 : (Number(existing.revision) || 1),
          claimedAt: null,
        };
        if (contentChanged) {
          for (const fnd of ledger.findings) {
            if (fnd.file === item.relPath && (fnd.status === 'raw' || fnd.status === 'verified')) {
              fnd.staleFileChanged = true;
              fnd.updatedAt = now;
            }
          }
          requeuedChanged++;
        }
      }
    }

    for (const [rel, entry] of Object.entries(ledger.files)) {
      if (!seen.has(rel) && entry.status !== 'removed') {
        entry.status = 'removed';
        entry.claimedAt = null;
        removed++;
      }
    }

    atomicWriteLedger(ledgerPath, ledger);
    const stats = summarizeLedger(ledger);
    return {
      ledgerPath,
      targetRoot: absRoot,
      added,
      requeuedChanged,
      unchangedScanned,
      removed,
      ...stats.files,
      batchesRemaining: buildPendingBatches(ledger).length,
    };
  });
}

export function unclaimFiles(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const files = Array.isArray(options.files) ? options.files : [];

  return withLedgerLock(ledgerPath, () => {
    const ledger = requireLedger(ledgerPath);
    const now = new Date().toISOString();
    const unclaimedFiles = [];

    for (const rawFile of files) {
      const rel = safeNormalizeRelPath(absRoot, rawFile);
      const entry = Object.hasOwn(ledger.files, rel) ? ledger.files[rel] : null;
      if (entry && entry.status === 'in_progress') {
        entry.status = 'pending';
        entry.claimedAt = null;
        unclaimedFiles.push(rel);
      }
    }

    if (unclaimedFiles.length > 0) {
      ledger.updatedAt = now;
      atomicWriteLedger(ledgerPath, ledger);
    }

    return {
      ledgerPath,
      unclaimedCount: unclaimedFiles.length,
      unclaimedFiles,
    };
  });
}

export function nextBatches(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const count = positiveInt(options.count, 1);
  const claim = Boolean(options.claim);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withLedgerLock(ledgerPath, () => {
    const ledger = requireLedger(ledgerPath);
    const allBatches = buildPendingBatches(ledger, { nowMs });
    const selected = allBatches.slice(0, count);

    if (claim && selected.length > 0) {
      for (const batch of selected) {
        for (const f of batch.files) {
          const entry = Object.hasOwn(ledger.files, f.relPath) ? ledger.files[f.relPath] : null;
          if (entry && entry.status !== 'removed') {
            entry.status = 'in_progress';
            entry.claimedAt = nowIso;
          }
        }
      }
      ledger.updatedAt = nowIso;
      atomicWriteLedger(ledgerPath, ledger);
    }

    return {
      ledgerPath,
      claimed: claim,
      remainingBatchesAfter: Math.max(0, allBatches.length - selected.length),
      batches: selected,
    };
  });
}

function normalizeTitleTokens(title = '') {
  return new Set(
    String(title)
      .toLowerCase()
      .replace(/[^a-zа-яё0-9_]+/gi, ' ')
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2)
  );
}

function isDuplicateFinding(existing, candidate) {
  if (existing.file !== candidate.file) return false;
  if (Math.abs((existing.lineStart || 0) - (candidate.lineStart || 0)) > 5) return false;
  const exTitle = String(existing.title || '').trim().toLowerCase();
  const caTitle = String(candidate.title || '').trim().toLowerCase();
  if (exTitle && exTitle === caTitle) return true;
  if (existing.category !== candidate.category) return false;
  const a = normalizeTitleTokens(exTitle);
  const b = normalizeTitleTokens(caTitle);
  if (a.size === 0 || b.size === 0) return false;
  let overlap = 0;
  for (const tok of a) {
    if (b.has(tok)) overlap++;
  }
  const union = new Set([...a, ...b]).size;
  return union > 0 && overlap / union >= 0.5;
}

function normalizePriority(raw) {
  const p = String(raw || 'P2').trim().toUpperCase();
  return VALID_PRIORITIES.has(p) ? p : 'P2';
}

function normalizeCategory(raw) {
  const c = String(raw || 'bug').trim().toLowerCase();
  return VALID_CATEGORIES.has(c) ? c : 'bug';
}

export function recordScanResult(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const files = Array.isArray(options.files) ? options.files : [];
  const findings = Array.isArray(options.findings) ? options.findings : [];

  return withLedgerLock(ledgerPath, () => {
    const ledger = requireLedger(ledgerPath);
    const now = new Date().toISOString();
    const recordedFiles = [];

    for (const rawFile of files) {
      const rel = safeNormalizeRelPath(absRoot, rawFile);
      const entry = Object.hasOwn(ledger.files, rel) ? ledger.files[rel] : null;
      if (entry && entry.status !== 'removed') {
        entry.status = 'scanned';
        entry.scannedAt = now;
        entry.scannedSha256 = entry.sha256;
        entry.claimedAt = null;
        recordedFiles.push(rel);
      }
    }

    const addedIds = [];
    let deduplicated = 0;

    for (const raw of findings) {
      if (!raw || typeof raw !== 'object') continue;
      const relFile = safeNormalizeRelPath(absRoot, raw.file);
      const lineStart = positiveInt(raw.lineStart ?? raw.line_start ?? raw.line, 1);
      const lineEnd = Math.max(lineStart, positiveInt(raw.lineEnd ?? raw.line_end ?? lineStart, lineStart));
      const candidate = {
        file: relFile,
        lineStart,
        lineEnd,
        priority: normalizePriority(raw.priority),
        category: normalizeCategory(raw.category),
        title: String(raw.title || 'Unspecified issue').trim(),
        scenario: String(raw.scenario || '').trim(),
        fixHint: String(raw.fixHint ?? raw.fix_hint ?? '').trim(),
        evidence: String(raw.evidence || '').trim(),
      };

      const currentFileSha = Object.hasOwn(ledger.files, relFile) ? (ledger.files[relFile]?.sha256 || '') : '';
      const existingActive = ledger.findings.find(
        (ex) => ex.status !== 'fixed' && ex.status !== 'tested' && isDuplicateFinding(ex, candidate)
      );
      if (existingActive) {
        if (existingActive.status === 'raw' || existingActive.status === 'verified') {
          if (existingActive.staleFileChanged) existingActive.staleFileChanged = false;
          if (currentFileSha && existingActive.fileSha256 !== currentFileSha) {
            existingActive.fileSha256 = currentFileSha;
          }
          existingActive.updatedAt = now;
        }
        deduplicated++;
        continue;
      }

      const id = `AUD-${String(ledger.nextFindingSeq || 1).padStart(3, '0')}`;
      ledger.nextFindingSeq = (Number(ledger.nextFindingSeq) || 1) + 1;
      ledger.findings.push({
        id,
        ...candidate,
        status: 'raw',
        fileSha256: currentFileSha,
        staleFileChanged: false,
        verifyNote: '',
        testRef: '',
        createdAt: now,
        updatedAt: now,
      });
      addedIds.push(id);
    }

    ledger.updatedAt = now;
    atomicWriteLedger(ledgerPath, ledger);
    return {
      ledgerPath,
      recordedFiles,
      addedFindings: addedIds.length,
      addedIds,
      deduplicated,
    };
  });
}

export function triageFindings(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const updates = Array.isArray(options.updates) ? options.updates : [];

  return withLedgerLock(ledgerPath, () => {
    const ledger = requireLedger(ledgerPath);
    const now = new Date().toISOString();
    const byId = new Map(ledger.findings.map((f) => [f.id, f]));
    let updatedCount = 0;
    const notFoundIds = [];

    for (const upd of updates) {
      if (!upd || typeof upd !== 'object' || !upd.id) continue;
      const target = byId.get(String(upd.id).trim());
      if (!target) {
        notFoundIds.push(String(upd.id));
        continue;
      }
      if (upd.status) {
        const st = String(upd.status).trim().toLowerCase();
        if (!VALID_FINDING_STATUSES.has(st)) {
          throw new Error(`Invalid finding status "${upd.status}". Allowed: ${[...VALID_FINDING_STATUSES].join(', ')}`);
        }
        target.status = st;
      }
      if (upd.priority !== undefined && upd.priority !== null && upd.priority !== '') {
        if (typeof upd.priority === 'boolean') {
          throw new Error(`Invalid finding priority "${upd.priority}". Allowed: ${[...VALID_PRIORITIES].join(', ')}`);
        }
        const pr = String(upd.priority).trim().toUpperCase();
        if (!VALID_PRIORITIES.has(pr)) {
          throw new Error(`Invalid finding priority "${upd.priority}". Allowed: ${[...VALID_PRIORITIES].join(', ')}`);
        }
        target.priority = pr;
      }
      if (typeof upd.note === 'string' && upd.note.trim()) {
        target.verifyNote = upd.note.trim();
      }
      if (typeof upd.testRef === 'string' && upd.testRef.trim()) {
        target.testRef = upd.testRef.trim();
      }
      target.updatedAt = now;
      updatedCount++;
    }

    ledger.updatedAt = now;
    atomicWriteLedger(ledgerPath, ledger);
    return { ledgerPath, updatedCount, notFoundIds };
  });
}

const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };

export function listFindings(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const filterStatus = options.status ? new Set(String(options.status).split(',').map((s) => s.trim().toLowerCase())) : null;
  const filterPrio = options.priority ? new Set(String(options.priority).split(',').map((s) => s.trim().toUpperCase())) : null;
  const filterFile = options.file
    ? String(options.file).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    : '';
  const includeStale = options.includeStale !== false;

  return withLedgerLock(ledgerPath, () => {
    const ledger = requireLedger(ledgerPath);
    return ledger.findings
      .filter((f) => {
        if (filterStatus && !filterStatus.has(f.status)) return false;
        if (filterPrio && !filterPrio.has(f.priority)) return false;
        if (filterFile && f.file !== filterFile && !f.file.startsWith(`${filterFile}/`)) return false;
        if (!includeStale && f.staleFileChanged) return false;
        return true;
      })
      .slice()
      .sort((a, b) => {
        const p = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
        if (p !== 0) return p;
        const f = a.file.localeCompare(b.file);
        if (f !== 0) return f;
        return (a.lineStart || 0) - (b.lineStart || 0);
      });
  });
}

function clampWaveInt(raw, fallback, minVal, maxVal) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(minVal, Math.min(maxVal, Math.floor(num)));
}

/**
 * Group eligible verified findings into locality-aware fix waves (by file & subsystem).
 * Keeps each wave scoped to 1..maxFilesPerWave files and 1..maxBugsPerWave findings
 * so an autonomous fixer agent inspects surrounding contracts deeply without cross-module sprawl.
 */
export function planFixWaves(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const rawStatuses = options.status || options.statuses || 'verified';
  const filterStatus = new Set(
    (Array.isArray(rawStatuses) ? rawStatuses : String(rawStatuses).split(','))
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const rawPrios = options.priority || options.priorities || 'P1,P2';
  const filterPrio = new Set(
    (Array.isArray(rawPrios) ? rawPrios : String(rawPrios).split(','))
      .map((s) => String(s || '').trim().toUpperCase())
      .filter(Boolean)
  );
  const includePrefixes = normalizePrefixList(options.include);
  const excludePrefixes = normalizePrefixList(options.exclude);
  const excludeIds = new Set(
    (Array.isArray(options.excludeIds) ? options.excludeIds : String(options.excludeIds || '').split(','))
      .map((s) => String(s || '').trim())
      .filter(Boolean)
  );
  const includeStale = options.includeStale !== false;
  const maxBugsPerWave = clampWaveInt(options.maxBugsPerWave ?? options.maxBugs, 6, 1, 20);
  const maxFilesPerWave = clampWaveInt(options.maxFilesPerWave ?? options.maxFiles, 3, 1, 10);
  const countLimit = options.count === undefined || options.count === null ? 0 : Math.max(0, Math.floor(Number(options.count) || 0));

  return withLedgerLock(ledgerPath, () => {
    const ledger = requireLedger(ledgerPath);
    const eligible = (ledger.findings || []).filter((f) => {
      if (!f || !f.file) return false;
      if (filterStatus.size > 0 && !filterStatus.has(String(f.status || '').toLowerCase())) return false;
      if (filterPrio.size > 0 && !filterPrio.has(String(f.priority || '').toUpperCase())) return false;
      if (excludeIds.has(f.id)) return false;
      if (!includeStale && f.staleFileChanged) return false;
      if (includePrefixes.length > 0 && !includePrefixes.some((p) => f.file === p || f.file.startsWith(`${p}/`))) {
        return false;
      }
      if (excludePrefixes.length > 0 && excludePrefixes.some((p) => f.file === p || f.file.startsWith(`${p}/`))) {
        return false;
      }
      return true;
    });

    // Group by file first so bugs in the same file always stay together when possible.
    const byFile = new Map();
    for (const f of eligible) {
      if (!byFile.has(f.file)) byFile.set(f.file, []);
      byFile.get(f.file).push(f);
    }

    const fileGroups = [];
    for (const [relPath, items] of byFile.entries()) {
      items.sort((a, b) => {
        const p = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
        if (p !== 0) return p;
        return (a.lineStart || 0) - (b.lineStart || 0);
      });
      const meta = ledger.files && ledger.files[relPath] ? ledger.files[relPath] : {};
      const minPriorityRank = items.reduce((acc, it) => Math.min(acc, PRIORITY_RANK[it.priority] ?? 9), 9);
      fileGroups.push({
        relPath,
        absPath: join(ledger.targetRoot, relPath),
        subsystem: subsystemOf(relPath),
        lines: Number(meta.lines || 0),
        blastScore: Number(meta.blastScore || 0),
        imports: Array.isArray(meta.imports) ? meta.imports : [],
        importers: Array.isArray(meta.importers) ? meta.importers : [],
        minPriorityRank,
        findings: items,
      });
    }

    fileGroups.sort((a, b) => {
      if (a.minPriorityRank !== b.minPriorityRank) return a.minPriorityRank - b.minPriorityRank;
      const subCmp = a.subsystem.localeCompare(b.subsystem);
      if (subCmp !== 0) return subCmp;
      if (b.blastScore !== a.blastScore) return b.blastScore - a.blastScore;
      return a.relPath.localeCompare(b.relPath);
    });

    const waves = [];
    const flushWave = (buf) => {
      if (!buf || buf.findings.length === 0) return;
      const idx = waves.length + 1;
      waves.push({
        waveIndex: idx,
        waveId: `fix-wave-${String(idx).padStart(3, '0')}`,
        subsystem: buf.subsystem,
        priorities: [...new Set(buf.findings.map((f) => f.priority))].sort(
          (a, b) => (PRIORITY_RANK[a] ?? 9) - (PRIORITY_RANK[b] ?? 9)
        ),
        files: buf.files.map((g) => ({
          relPath: g.relPath,
          absPath: g.absPath,
          lines: g.lines,
          blastScore: g.blastScore,
          imports: g.imports,
          importers: g.importers,
        })),
        findings: buf.findings,
      });
    };

    let current = null;
    for (const group of fileGroups) {
      if (group.findings.length > maxBugsPerWave) {
        flushWave(current);
        current = null;
        for (let i = 0; i < group.findings.length; i += maxBugsPerWave) {
          flushWave({
            subsystem: group.subsystem,
            files: [group],
            findings: group.findings.slice(i, i + maxBugsPerWave),
          });
        }
        continue;
      }

      const canMerge =
        current !== null &&
        current.subsystem === group.subsystem &&
        current.files.length < maxFilesPerWave &&
        current.findings.length + group.findings.length <= maxBugsPerWave;

      if (!canMerge) {
        flushWave(current);
        current = {
          subsystem: group.subsystem,
          files: [group],
          findings: [...group.findings],
        };
      } else {
        current.files.push(group);
        current.findings.push(...group.findings);
      }
    }
    flushWave(current);

    const sliced = countLimit > 0 ? waves.slice(0, countLimit) : waves;
    return {
      ledgerPath,
      targetRoot: ledger.targetRoot,
      totalEligibleFindings: eligible.length,
      totalWaves: waves.length,
      waves: sliced,
    };
  });
}

function summarizeLedger(ledger) {
  const files = { total: 0, pending: 0, inProgress: 0, scanned: 0, removed: 0 };
  for (const entry of Object.values(ledger.files || {})) {
    if (entry.status === 'removed') {
      files.removed++;
      continue;
    }
    files.total++;
    if (entry.status === 'pending') files.pending++;
    else if (entry.status === 'in_progress') files.inProgress++;
    else if (entry.status === 'scanned') files.scanned++;
  }

  const byStatus = { raw: 0, verified: 0, false_positive: 0, fixed: 0, tested: 0, blocked: 0, wontfix: 0 };
  const activeByPriority = { P0: 0, P1: 0, P2: 0 };
  for (const f of ledger.findings || []) {
    byStatus[f.status] = (byStatus[f.status] || 0) + 1;
    if (f.status !== 'false_positive' && f.status !== 'wontfix') {
      activeByPriority[f.priority] = (activeByPriority[f.priority] || 0) + 1;
    }
  }

  return { files, findings: { total: ledger.findings.length, byStatus, activeByPriority } };
}

export function getLedgerStatus(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  return withLedgerLock(ledgerPath, () => {
    const ledger = requireLedger(ledgerPath);
    const stats = summarizeLedger(ledger);
    const batchesRemaining = buildPendingBatches(ledger).length;

    let recommendedNextStep = 'report';
    if (stats.files.pending > 0 || stats.files.inProgress > 0) {
      recommendedNextStep = 'next --claim (continue scanning pending files)';
    } else if (stats.findings.byStatus.raw > 0) {
      recommendedNextStep = 'list --status raw (verify raw findings against callers)';
    } else if (stats.findings.byStatus.verified > 0) {
      recommendedNextStep = 'list --status verified (fix verified findings)';
    }

    return {
      ledgerPath,
      targetRoot: ledger.targetRoot,
      updatedAt: ledger.updatedAt,
      ...stats,
      batchesRemaining,
      recommendedNextStep,
    };
  });
}

function subsystemOf(relPath = '') {
  const idx = relPath.indexOf('/');
  return idx === -1 ? '(root)' : relPath.slice(0, idx);
}

export function renderMarkdownReport(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const { ledger, stats } = withLedgerLock(ledgerPath, () => {
    const l = requireLedger(ledgerPath);
    return { ledger: l, stats: summarizeLedger(l) };
  });
  const includeFp = Boolean(options.includeFalsePositives);

  const visible = ledger.findings
    .filter((f) => includeFp || f.status !== 'false_positive')
    .slice()
    .sort((a, b) => {
      const p = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
      if (p !== 0) return p;
      const f = a.file.localeCompare(b.file);
      if (f !== 0) return f;
      return (a.lineStart || 0) - (b.lineStart || 0);
    });

  const lines = [
    '# Per-File Deep Audit Report',
    '',
    `- **Target:** \`${ledger.targetRoot}\``,
    `- **Ledger:** \`${ledgerPath}\``,
    `- **Updated:** ${ledger.updatedAt}`,
    `- **Files:** ${stats.files.scanned}/${stats.files.total} scanned (${stats.files.pending} pending, ${stats.files.inProgress} in_progress, ${stats.files.removed} removed)`,
    `- **Findings:** total=${stats.findings.total} | raw=${stats.findings.byStatus.raw} | verified=${stats.findings.byStatus.verified} | false_positive=${stats.findings.byStatus.false_positive} | fixed=${stats.findings.byStatus.fixed} | tested=${stats.findings.byStatus.tested} | blocked=${stats.findings.byStatus.blocked || 0}`,
    '',
  ];

  for (const prio of ['P0', 'P1', 'P2']) {
    const group = visible.filter((f) => f.priority === prio);
    if (group.length === 0) continue;
    lines.push(`## ${prio} (${group.length})`);
    lines.push('');

    const bySub = new Map();
    for (const item of group) {
      const sub = subsystemOf(item.file);
      if (!bySub.has(sub)) bySub.set(sub, []);
      bySub.get(sub).push(item);
    }

    for (const [sub, items] of bySub.entries()) {
      lines.push(`### ${sub}`);
      lines.push('');
      for (const f of items) {
        const range = f.lineEnd && f.lineEnd !== f.lineStart ? `${f.lineStart}-${f.lineEnd}` : `${f.lineStart}`;
        const staleTag = f.staleFileChanged ? ' [STALE-FILE-CHANGED]' : '';
        lines.push(`- **[${f.id}] [${f.status}]${staleTag}** \`${f.file}:${range}\` (${f.category}) — ${f.title}`);
        if (f.scenario) lines.push(`  - Scenario: ${f.scenario}`);
        if (f.fixHint) lines.push(`  - Fix: ${f.fixHint}`);
        if (f.evidence) lines.push(`  - Evidence: \`${f.evidence}\``);
        if (f.verifyNote) lines.push(`  - Verification: ${f.verifyNote}`);
        if (f.testRef) lines.push(`  - Test: ${f.testRef}`);
      }
      lines.push('');
    }
  }

  if (visible.length === 0) {
    lines.push('_No active findings recorded._', '');
  }

  const markdown = lines.join('\n');
  if (typeof options.outPath === 'string' && options.outPath.trim()) {
    const outAbs = resolve(options.outPath.trim());
    mkdirSync(dirname(outAbs), { recursive: true });
    writeFileSync(outAbs, markdown, 'utf8');
  }
  return markdown;
}

export function resetLedger(targetDir, options = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const ledgerPath = resolveDefaultLedgerPath(absRoot, options);
  const mode = options.pendingOnly ? 'pending_only' : 'delete';
  return withLedgerLock(ledgerPath, () => {
    if (options.pendingOnly) {
      const ledger = readLedgerOrNull(ledgerPath);
      if (!ledger) {
        return { ledgerPath, reset: false, mode };
      }
      let reclaimed = 0;
      for (const entry of Object.values(ledger.files || {})) {
        if (entry.status === 'in_progress') {
          entry.status = 'pending';
          entry.claimedAt = null;
          reclaimed++;
        }
      }
      ledger.updatedAt = new Date().toISOString();
      atomicWriteLedger(ledgerPath, ledger);
      return { ledgerPath, reset: true, mode, reclaimed };
    }
    if (!existsSync(ledgerPath)) {
      return { ledgerPath, reset: false, mode };
    }
    rmSync(ledgerPath, { force: true, maxRetries: 3, retryDelay: 25 });
    return { ledgerPath, reset: true, mode };
  });
}

const BOOLEAN_CLI_FLAGS = new Set([
  'claim',
  'json',
  'stdin',
  'fresh',
  'all-files',
  'exclude-tests',
  'no-tests',
  'exclude-stale',
  'include-fp',
  'pending-only',
  'help',
  'h',
]);

const VALUE_CLI_FLAGS = new Set([
  'ledger',
  'include',
  'exclude',
  'large-lines',
  'batch-size',
  'max-batch-lines',
  'count',
  'files',
  'findings-file',
  'batch-file',
  'findings-json',
  'id',
  'status',
  'priority',
  'note',
  'test',
  'file',
  'exclude-ids',
  'max-bugs',
  'max-files',
  'out',
]);

function isKnownCliFlagToken(tok) {
  if (typeof tok !== 'string' || !tok.startsWith('-') || tok === '-' || tok === '--') return false;
  const eqIdx = tok.indexOf('=');
  const candidateKey = (eqIdx === -1 ? tok : tok.slice(0, eqIdx)).replace(/^--?/, '');
  return BOOLEAN_CLI_FLAGS.has(candidateKey) || VALUE_CLI_FLAGS.has(candidateKey);
}

export function parseCliArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'status';
  const positional = [];
  const flags = {};
  const startIdx = argv[0] && !argv[0].startsWith('-') ? 1 : 0;

  for (let i = startIdx; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      for (let j = i + 1; j < argv.length; j++) positional.push(argv[j]);
      break;
    }
    if (!tok.startsWith('-') || tok === '-') {
      positional.push(tok);
      continue;
    }
    const eqIdx = tok.indexOf('=');
    const key = (eqIdx === -1 ? tok : tok.slice(0, eqIdx)).replace(/^--?/, '');
    const inlineVal = eqIdx === -1 ? null : tok.slice(eqIdx + 1);
    if (BOOLEAN_CLI_FLAGS.has(key)) {
      flags[key] = inlineVal !== null ? !(inlineVal === 'false' || inlineVal === '0') : true;
    } else if (VALUE_CLI_FLAGS.has(key)) {
      if (inlineVal !== null) {
        flags[key] = inlineVal;
      } else {
        const nextTok = argv[i + 1];
        if (nextTok === undefined || nextTok === '--' || isKnownCliFlagToken(nextTok)) {
          throw new Error(`Flag --${key} requires a value`);
        }
        flags[key] = argv[++i];
      }
    } else {
      const nextVal = inlineVal !== null ? inlineVal : argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : true;
      flags[key] = nextVal;
    }
  }
  return { cmd, targetDir: positional[0] || process.cwd(), flags };
}

const stripUtf8Bom = (s) => (typeof s === 'string' && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);

export function readJsonPayloadFromFlags(flags) {
  if (flags.stdin) {
    const raw = stripUtf8Bom(readFileSync(0, 'utf8')).trim();
    return raw ? JSON.parse(raw) : {};
  }
  if (typeof flags['findings-file'] === 'string') {
    return JSON.parse(stripUtf8Bom(readFileSync(resolve(flags['findings-file']), 'utf8')));
  }
  if (typeof flags['batch-file'] === 'string') {
    return JSON.parse(stripUtf8Bom(readFileSync(resolve(flags['batch-file']), 'utf8')));
  }
  if (typeof flags['findings-json'] === 'string') {
    return JSON.parse(stripUtf8Bom(flags['findings-json']));
  }
  return null;
}

const CLI_USAGE = [
  'Usage: node audit-ledger.mjs <command> [targetDir] [options]',
  '',
  'Commands:',
  '  init     Scan targetDir and initialize/update the audit ledger',
  '  status   Show ledger summary and recommended next step',
  '  next     Fetch next pending batches (--count N, --claim)',
  '  record   Record scanned files and raw findings (--stdin | --findings-file | --findings-json)',
  '  unclaim  Release claimed in_progress files (--stdin | --files a,b)',
  '  triage   Update finding statuses/notes (--stdin | --id AUD-001 --status verified)',
  '  list          List findings (--status, --priority, --file, --exclude-stale)',
  '  next-fix-wave Plan locality-grouped fix waves (--priority P1,P2 --max-bugs 6 --max-files 3 --count 1)',
  '  report        Render Markdown audit report (--out <path>, --include-fp, --json)',
  '  reset    Reset ledger (--pending-only to only reclaim in_progress)',
  '',
  'Common options: --ledger <path> --json --help|-h',
].join('\n');

function runCli() {
  const { cmd, targetDir, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || flags.h) {
    process.stdout.write(`${CLI_USAGE}\n`);
    return;
  }
  const ledgerPath = typeof flags.ledger === 'string' ? flags.ledger : '';
  const asJson = Boolean(flags.json);

  let out;
  if (cmd === 'init') {
    out = initLedger(targetDir, {
      ledgerPath,
      excludeTests: Boolean(flags['exclude-tests'] || flags['no-tests']),
      allFiles: Boolean(flags['all-files']),
      include: flags.include,
      exclude: flags.exclude,
      largeFileLines: flags['large-lines'],
      batchSize: flags['batch-size'],
      maxBatchLines: flags['max-batch-lines'],
      fresh: Boolean(flags.fresh),
    });
  } else if (cmd === 'status') {
    out = getLedgerStatus(targetDir, { ledgerPath });
  } else if (cmd === 'next') {
    out = nextBatches(targetDir, {
      ledgerPath,
      count: flags.count || 1,
      claim: Boolean(flags.claim),
    });
  } else if (cmd === 'record') {
    const payload = readJsonPayloadFromFlags(flags) || {};
    const files = Array.isArray(payload.scanned_files)
      ? payload.scanned_files
      : Array.isArray(payload.files)
        ? payload.files
        : typeof flags.files === 'string'
          ? flags.files.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
    const findings = Array.isArray(payload) ? payload : Array.isArray(payload.findings) ? payload.findings : [];
    out = recordScanResult(targetDir, { ledgerPath, files, findings });
  } else if (cmd === 'unclaim') {
    const payload = readJsonPayloadFromFlags(flags) || {};
    const files = Array.isArray(payload.files)
      ? payload.files
      : Array.isArray(payload.scanned_files)
        ? payload.scanned_files
        : typeof flags.files === 'string'
          ? flags.files.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
    out = unclaimFiles(targetDir, { ledgerPath, files });
  } else if (cmd === 'triage') {
    const payload = readJsonPayloadFromFlags(flags);
    let updates = [];
    if (Array.isArray(payload)) {
      updates = payload;
    } else if (payload && Array.isArray(payload.verdicts)) {
      updates = payload.verdicts;
    } else if (payload && Array.isArray(payload.updates)) {
      updates = payload.updates;
    } else if (typeof flags.id === 'string') {
      updates = [
        {
          id: flags.id,
          status: flags.status,
          priority: flags.priority,
          note: flags.note,
          testRef: flags.test,
        },
      ];
    }
    out = triageFindings(targetDir, { ledgerPath, updates });
  } else if (cmd === 'list') {
    out = listFindings(targetDir, {
      ledgerPath,
      status: flags.status,
      priority: flags.priority,
      file: flags.file,
      includeStale: !flags['exclude-stale'],
    });
  } else if (cmd === 'next-fix-wave') {
    out = planFixWaves(targetDir, {
      ledgerPath,
      status: flags.status || 'verified',
      priority: flags.priority || 'P1,P2',
      include: flags.include,
      exclude: flags.exclude,
      excludeIds: flags['exclude-ids'],
      includeStale: !flags['exclude-stale'],
      maxBugsPerWave: flags['max-bugs'],
      maxFilesPerWave: flags['max-files'],
      count: flags.count !== undefined ? flags.count : 1,
    });
  } else if (cmd === 'report') {
    const md = renderMarkdownReport(targetDir, {
      ledgerPath,
      includeFalsePositives: Boolean(flags['include-fp']),
      outPath: typeof flags.out === 'string' ? flags.out : '',
    });
    if (asJson) {
      out = { ledgerPath: resolveDefaultLedgerPath(targetDir, { ledgerPath }), markdown: md };
    } else {
      process.stdout.write(md);
      return;
    }
  } else if (cmd === 'reset') {
    out = resetLedger(targetDir, { ledgerPath, pendingOnly: Boolean(flags['pending-only']) });
  } else {
    throw new Error(`Unknown command: ${cmd}. Use: init|status|next|record|unclaim|triage|list|next-fix-wave|report|reset`);
  }

  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const argPath = resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argPath.toLowerCase()
    : selfPath === argPath;
})();
if (isMain) {
  try {
    runCli();
  } catch (err) {
    process.stderr.write(`${err?.message || err}\n`);
    process.exit(1);
  }
}
