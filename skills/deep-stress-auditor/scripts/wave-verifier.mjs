#!/usr/bin/env node
/**
 * @file wave-verifier.mjs
 * @description Deterministic Layer-3 verification & workflow-lease manager for run-wave-fixer.py.
 *              Checks diff scope, detects test tampering (removed assertions / .skip), validates
 *              syntax & cross-file contracts, discovers & runs impacted/full tests, and manages
 *              PID+TTL-scoped workflow-wave-lease.json atomically.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTunnelCacheDir } from '../../../core/cache-dir.mjs';
import { atomicWriteJsonSync, safeReadJsonSync } from '../../../core/safe-json.mjs';
import { discoverImpactedTests } from '../../../core/auto-verifier.mjs';
import { auditFileItem } from './lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from './lib/graph-and-contracts.mjs';
import { collectAndDetectStack } from './lib/stack-detector.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..', '..');
const INSTALLED_PLUGIN_ROOT = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router');
const MAX_LEASE_TTL_MS = 45 * 60 * 1000;
const TEST_FILE_RE = /(?:^|\/)(?:tests?\/.*|[^/]+\.(?:test|spec)\.[a-z0-9]+)$/i;
const ASSERTION_LINE_RE = /\b(?:assert(?:\.[a-zA-Z0-9_]+)?|expect)\s*\(/;
const TEST_DEF_LINE_RE = /^\s*(?:test|it|describe)\s*\(/;
const SKIP_GUARD_RE = /\b(?:test|it|describe)\.(?:skip|todo)\s*\(|\{\s*skip\s*:\s*true\b|\{\s*todo\s*:\s*true\b/;

function normalizeRel(raw = '') {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function compareKey(rel = '') {
  const n = normalizeRel(rel);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

export function isTestRelPath(relPath = '') {
  return TEST_FILE_RE.test(normalizeRel(relPath));
}

function sameResolvedPath(a = '', b = '') {
  const ra = resolve(String(a || ''));
  const rb = resolve(String(b || ''));
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function resolveLeasePath(cacheDir = '') {
  const base = cacheDir ? resolve(cacheDir) : resolveTunnelCacheDir(PLUGIN_ROOT);
  return join(base, 'workflow-wave-lease.json');
}

export function resolveLeasePaths(cacheDir = '', { installedPluginRoot = INSTALLED_PLUGIN_ROOT } = {}) {
  const primary = resolveLeasePath(cacheDir);
  if (cacheDir || (typeof process.env.TUNNEL_CACHE_DIR === 'string' && process.env.TUNNEL_CACHE_DIR.trim())) {
    return [primary];
  }
  const paths = [primary];
  const candidateRoot = typeof installedPluginRoot === 'string' ? installedPluginRoot.trim() : '';
  if (candidateRoot && !sameResolvedPath(candidateRoot, PLUGIN_ROOT) && existsSync(candidateRoot)) {
    const mirror = join(resolveTunnelCacheDir(candidateRoot), 'workflow-wave-lease.json');
    if (!sameResolvedPath(mirror, primary)) {
      paths.push(mirror);
    }
  }
  return paths;
}

export function acquireWorkflowLease({
  workspaceRoot = process.cwd(),
  leaseId = '',
  pid = process.pid,
  allowedFiles = [],
  allowTests = true,
  ttlMs = 20 * 60 * 1000,
  cacheDir = '',
  installedPluginRoot = INSTALLED_PLUGIN_ROOT,
} = {}) {
  const absWs = resolve(workspaceRoot || process.cwd());
  const cleanFiles = [...new Set((Array.isArray(allowedFiles) ? allowedFiles : String(allowedFiles || '').split(','))
    .map(normalizeRel)
    .filter((f) => f && !f.startsWith('..') && !f.includes('/../') && !isAbsolute(f)))];
  if (cleanFiles.length === 0) {
    throw new Error('acquireWorkflowLease requires at least one allowed relative file');
  }
  const safePid = Number(pid);
  if (!Number.isInteger(safePid) || safePid <= 0) {
    throw new Error('acquireWorkflowLease requires a positive integer pid');
  }
  const clampedTtl = Math.max(30_000, Math.min(MAX_LEASE_TTL_MS, Math.floor(Number(ttlMs) || 20 * 60 * 1000)));
  const now = Date.now();
  const token = randomBytes(16).toString('hex');
  const lease = {
    leaseId: String(leaseId || `wave-${now}`).trim(),
    token,
    pid: safePid,
    workspaceRoot: absWs,
    allowedFiles: cleanFiles,
    allowTests: allowTests !== false,
    createdAt: now,
    expiresAt: now + clampedTtl,
  };
  const leasePaths = resolveLeasePaths(cacheDir, { installedPluginRoot });
  for (const p of leasePaths) {
    atomicWriteJsonSync(p, lease, { spaces: 2 });
  }
  return { ok: true, leasePath: leasePaths[0], leasePaths, lease };
}

export function releaseWorkflowLease({
  leaseId = '',
  token = '',
  cacheDir = '',
  installedPluginRoot = INSTALLED_PLUGIN_ROOT,
} = {}) {
  const leasePaths = resolveLeasePaths(cacheDir, { installedPluginRoot });
  let removed = false;
  let skippedMismatch = false;
  for (const leasePath of leasePaths) {
    if (!existsSync(leasePath)) continue;
    if (leaseId || token) {
      const cur = safeReadJsonSync(leasePath, () => null, { selfHeal: false });
      if (cur && typeof cur === 'object') {
        if (token && String(cur.token || '').toLowerCase() !== String(token).toLowerCase()) {
          skippedMismatch = true;
          continue;
        }
        if (!token && leaseId && String(cur.leaseId || '') !== String(leaseId)) {
          skippedMismatch = true;
          continue;
        }
      }
    }
    try {
      rmSync(leasePath, { force: true, maxRetries: 4, retryDelay: 30 });
      removed = true;
    } catch {}
  }
  return {
    ok: true,
    removed,
    ...(skippedMismatch && !removed ? { skippedMismatch: true } : {}),
    leasePath: leasePaths[0],
    leasePaths,
  };
}

function runGit(targetDir, args, timeoutMs = 15_000) {
  return execFileSync('git', args, {
    cwd: targetDir,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function getChangedFilesFromGit(targetDir, baseRef = 'HEAD') {
  const absRoot = resolve(targetDir || process.cwd());
  const trackedRaw = runGit(absRoot, ['diff', '--name-only', baseRef]);
  const stagedRaw = runGit(absRoot, ['diff', '--cached', '--name-only']);
  const statusRaw = runGit(absRoot, ['status', '--porcelain=v1', '-z']);

  const modified = new Set();
  const untracked = new Set();
  for (const line of `${trackedRaw}\n${stagedRaw}`.split(/\r?\n/)) {
    const rel = normalizeRel(line);
    if (rel) modified.add(rel);
  }
  const entries = statusRaw.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const code = entry.slice(0, 2);
    const filePath = normalizeRel(entry.slice(3));
    if (!filePath) continue;
    if (code === '??') {
      untracked.add(filePath);
    } else {
      modified.add(filePath);
      if (code.includes('R') || code.includes('C')) i++;
    }
  }
  const all = [...new Set([...modified, ...untracked])].sort();
  return { modified: [...modified].sort(), untracked: [...untracked].sort(), all };
}

/**
 * Inspects unified git diff text for test tampering:
 *  - Net deletion of assertions in a modified test file
 *  - Net deletion of test()/it()/describe() blocks in a modified test file
 *  - Newly added .skip() / .todo() / { skip: true } guards
 */
export function detectTestTamperingInDiff(unifiedDiff = '') {
  const violations = [];
  if (!unifiedDiff || typeof unifiedDiff !== 'string') return violations;

  const lines = unifiedDiff.split(/\r?\n/);
  let currentFile = '';
  const perFile = new Map();

  const ensureFile = (f) => {
    if (!perFile.has(f)) {
      perFile.set(f, {
        assertAdded: 0,
        assertRemoved: 0,
        testsAdded: 0,
        testsRemoved: 0,
        skipsAdded: [],
      });
    }
    return perFile.get(f);
  };

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      currentFile = normalizeRel(line.slice(6));
      continue;
    }
    if (!currentFile || !isTestRelPath(currentFile)) continue;
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;

    const bucket = ensureFile(currentFile);
    if (line.startsWith('+')) {
      const body = line.slice(1);
      if (ASSERTION_LINE_RE.test(body)) bucket.assertAdded++;
      if (TEST_DEF_LINE_RE.test(body)) bucket.testsAdded++;
      if (SKIP_GUARD_RE.test(body)) bucket.skipsAdded.push(body.trim().slice(0, 120));
    } else if (line.startsWith('-')) {
      const body = line.slice(1);
      if (ASSERTION_LINE_RE.test(body)) bucket.assertRemoved++;
      if (TEST_DEF_LINE_RE.test(body)) bucket.testsRemoved++;
    }
  }

  for (const [file, stats] of perFile.entries()) {
    if (stats.skipsAdded.length > 0) {
      violations.push({
        file,
        kind: 'test_skip_added',
        detail: `Added skip/todo guard in ${file}: ${stats.skipsAdded[0]}`,
      });
    }
    if (stats.testsRemoved > stats.testsAdded) {
      violations.push({
        file,
        kind: 'tests_deleted',
        detail: `Net test blocks decreased in ${file} (-${stats.testsRemoved}/+${stats.testsAdded})`,
      });
    }
    if (stats.assertRemoved > stats.assertAdded) {
      violations.push({
        file,
        kind: 'assertions_weakened',
        detail: `Net assertions decreased in ${file} (-${stats.assertRemoved}/+${stats.assertAdded})`,
      });
    }
  }

  return violations;
}

export function checkTouchedFilesSyntax(targetDir, relFiles = []) {
  const absRoot = resolve(targetDir || process.cwd());
  const errors = [];
  for (const rel of relFiles) {
    const abs = resolve(absRoot, rel);
    if (!existsSync(abs)) continue;
    const ext = extname(rel).toLowerCase();
    try {
      if (ext === '.mjs' || ext === '.js' || ext === '.cjs') {
        execFileSync(process.execPath, ['--check', abs], {
          cwd: absRoot,
          encoding: 'utf8',
          timeout: 15_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else if (ext === '.json') {
        JSON.parse(readFileSync(abs, 'utf8'));
      }
    } catch (err) {
      const msg = String(err?.stderr || err?.message || err).trim().slice(0, 400);
      errors.push({ file: rel, error: msg });
    }
  }
  return errors;
}

const BROKEN_CONTRACT_RULE_IDS = new Set([
  'BROKEN_RELATIVE_IMPORT',
  'BROKEN_NAMED_EXPORT',
  'MISSING_DEFAULT_EXPORT',
  'IMPORT_CASE_MISMATCH',
]);

export function checkTouchedContracts(targetDir, touchedFiles = []) {
  const absRoot = resolve(targetDir || process.cwd());
  const jsFiles = touchedFiles.filter((f) => /\.(?:mjs|cjs|js)$/i.test(f) && existsSync(resolve(absRoot, f)));
  if (jsFiles.length === 0) return { checked: false, brokenImports: [], arityIssues: [] };

  try {
    const stack = collectAndDetectStack(absRoot, { includeTests: true });
    const fileResults = (stack.files || []).map((f) => auditFileItem({ ...f, fuzzEnabled: false }));
    const touchedNorms = touchedFiles.map(normalizeRel).filter(Boolean);
    const touchedSet = new Set(touchedNorms.map(compareKey));
    const graph = analyzeCrossFileAndContracts({
      rootDir: stack.rootDir || absRoot,
      dirEntriesCache: stack.dirEntriesCache || new Map(),
      manifests: stack.manifests || { packageJsonPaths: [], tsconfigPaths: [], envExamplePaths: [] },
      rootPkg: stack.rootPkg || null,
      fileResults,
    });
    const brokenImports = [];
    const arityIssues = [];

    for (const item of graph.findings || []) {
      const fRel = normalizeRel(item.file || '');
      const refText = `${String(item.message || '')}\n${String(item.evidence || '')}`;
      const affectsTouched =
        touchedSet.has(compareKey(fRel)) ||
        touchedNorms.some((tf) => refText.includes(tf) || refText.includes(path.basename(tf)));
      if (!affectsTouched) continue;

      const ruleId = String(item.ruleId || '');
      const title =
        item.title ||
        (ruleId && item.message ? `${ruleId}: ${item.message}` : item.message || ruleId || 'Contract violation');
      const detail = item.detail || item.evidence || item.message || '';

      if (
        BROKEN_CONTRACT_RULE_IDS.has(ruleId) ||
        (item.category === 'contract' &&
          (item.severity === 'P0' || /missing export|unresolved import/i.test(String(item.title || ''))))
      ) {
        brokenImports.push({ file: fRel, title, detail });
      } else if (
        ruleId === 'ARITY_MISMATCH' ||
        (item.category === 'contract' && /arity/i.test(String(item.title || '')))
      ) {
        arityIssues.push({ file: fRel, title, detail });
      }
    }

    return { checked: true, brokenImports, arityIssues };
  } catch (err) {
    return { checked: false, error: String(err?.message || err), brokenImports: [], arityIssues: [] };
  }
}

export function evaluateWaveDiffGuard({
  targetDir = process.cwd(),
  baseRef = 'HEAD',
  allowedFiles = [],
  allowTests = true,
  checkContracts = true,
} = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const changed = getChangedFilesFromGit(absRoot, baseRef);
  const allowedSet = new Set(
    (Array.isArray(allowedFiles) ? allowedFiles : String(allowedFiles || '').split(','))
      .map(compareKey)
      .filter(Boolean)
  );

  const outOfScopeFiles = [];
  if (allowedSet.size > 0) {
    for (const rel of changed.all) {
      if (allowedSet.has(compareKey(rel))) continue;
      if (allowTests && isTestRelPath(rel)) continue;
      outOfScopeFiles.push(rel);
    }
  }

  let unifiedDiff = '';
  try {
    unifiedDiff = runGit(absRoot, ['diff', '--unified=0', baseRef]);
  } catch {}
  const tamperingViolations = detectTestTamperingInDiff(unifiedDiff);
  const syntaxErrors = checkTouchedFilesSyntax(absRoot, changed.all);
  const contracts = checkContracts ? checkTouchedContracts(absRoot, changed.all) : { checked: false, brokenImports: [], arityIssues: [] };

  const ok =
    outOfScopeFiles.length === 0 &&
    tamperingViolations.length === 0 &&
    syntaxErrors.length === 0 &&
    contracts.brokenImports.length === 0;

  return {
    ok,
    changedFiles: changed.all,
    modifiedFiles: changed.modified,
    untrackedFiles: changed.untracked,
    outOfScopeFiles,
    tamperingViolations,
    syntaxErrors,
    contracts,
  };
}

export function discoverWaveTestFiles({ targetDir = process.cwd(), touchedFiles = [], maxTests = 10 } = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const selected = new Set();

  for (const rel of touchedFiles) {
    const clean = normalizeRel(rel);
    if (!clean) continue;
    const abs = resolve(absRoot, clean);
    if (!existsSync(abs)) continue;
    if (isTestRelPath(clean) && /\.(?:mjs|js|cjs)$/i.test(clean)) {
      selected.add(clean);
      continue;
    }
    try {
      const impacted = discoverImpactedTests(absRoot, abs, [], maxTests);
      for (const tAbs of impacted || []) {
        const tRel = normalizeRel(relative(absRoot, tAbs));
        if (tRel && !tRel.startsWith('..') && existsSync(resolve(absRoot, tRel))) {
          selected.add(tRel);
        }
      }
    } catch {}
  }

  return [...selected].sort().slice(0, Math.max(1, Math.min(30, Number(maxTests) || 10)));
}

function collectAllRepoTestFiles(absRoot) {
  const testsDir = join(absRoot, 'tests');
  if (!existsSync(testsDir)) return [];
  const out = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === 'helpers' || ent.name === 'fixtures') continue;
        walk(full);
      } else if (ent.isFile() && /\.(?:test|spec)\.(?:mjs|js|cjs)$/i.test(ent.name)) {
        out.push(normalizeRel(relative(absRoot, full)));
      }
    }
  };
  walk(testsDir);
  return out.sort();
}

export function parseNodeTestSummary(output = '') {
  const text = String(output || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const pickLast = (re) => {
    let last = null;
    for (const m of text.matchAll(re)) last = Number(m[1]);
    return last;
  };
  const total = pickLast(/^\s*[#ℹi]\s*tests\s+(\d+)/gim);
  const pass = pickLast(/^\s*[#ℹi]\s*pass\s+(\d+)/gim);
  const fail = pickLast(/^\s*[#ℹi]\s*fail\s+(\d+)/gim);
  const skipped = pickLast(/^\s*[#ℹi]\s*skipped\s+(\d+)/gim);
  const cancelled = pickLast(/^\s*[#ℹi]\s*cancelled\s+(\d+)/gim);
  return {
    total: Number.isFinite(total) ? total : null,
    pass: Number.isFinite(pass) ? pass : null,
    fail: Number.isFinite(fail) ? fail : null,
    skipped: Number.isFinite(skipped) ? skipped : null,
    cancelled: Number.isFinite(cancelled) ? cancelled : null,
  };
}

function normalizeFailureFilePath(rawPath = '', absRoot = process.cwd(), knownMap = new Map()) {
  let text = String(rawPath || '').trim().replace(/^['"`(]+|['"`),]+$/g, '');
  if (!text) return '';
  text = text.replace(/:\d+(?::\d+)?$/, '');
  if (/^file:\/\//i.test(text)) {
    try {
      text = fileURLToPath(text);
    } catch {
      return '';
    }
  }
  const relCandidate = isAbsolute(text)
    ? normalizeRel(relative(absRoot, resolve(text)))
    : normalizeRel(text);
  if (!relCandidate || relCandidate.startsWith('..') || isAbsolute(relCandidate)) return '';
  const hit = knownMap.get(compareKey(relCandidate));
  if (hit) return hit;
  if (existsSync(resolve(absRoot, relCandidate))) return relCandidate;
  return '';
}

export function parseNodeTestFailures(output = '', absRoot = process.cwd(), knownFiles = [], maxTotalChars = 2500) {
  const clean = String(output || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const knownMap = new Map();
  for (const f of knownFiles || []) {
    const n = normalizeRel(f);
    if (n) knownMap.set(compareKey(n), n);
  }

  const failingHeaderMatch = clean.match(/^\s*[✖x]\s+failing tests:\s*$/im);
  const scopeText = failingHeaderMatch ? clean.slice(failingHeaderMatch.index + failingHeaderMatch[0].length) : clean;
  const lines = scopeText.split(/\r?\n/);

  const failures = [];
  const failedFilesSet = new Set();
  let pendingFile = '';
  let current = null;

  const flushCurrent = () => {
    if (!current) return;
    const excerptLines = current.excerptLines.slice(0, 8);
    let excerpt = excerptLines.join('\n').trim();
    if (excerpt.length > 420) excerpt = `${excerpt.slice(0, 417)}...`;
    failures.push({
      name: current.name,
      file: current.file || '',
      excerpt,
    });
    if (current.file) failedFilesSet.add(current.file);
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^[#ℹi]\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/i.test(trimmed)) {
      flushCurrent();
      pendingFile = '';
      continue;
    }

    const testAtMatch = trimmed.match(/^test at\s+(.+?)(?::\d+:\d+)?$/i);
    if (testAtMatch) {
      flushCurrent();
      pendingFile = normalizeFailureFilePath(testAtMatch[1], absRoot, knownMap);
      if (pendingFile) failedFilesSet.add(pendingFile);
      continue;
    }

    const failMarkMatch = trimmed.match(/^[✖]\s+(.+)$/);
    if (failMarkMatch) {
      const label = failMarkMatch[1].trim();
      if (/^failing tests:?$/i.test(label)) continue;
      flushCurrent();
      const labelAsFile = normalizeFailureFilePath(label.replace(/\s+\([\d.]+m?s\)\s*$/, ''), absRoot, knownMap);
      const file = pendingFile || labelAsFile;
      pendingFile = '';
      if (file) failedFilesSet.add(file);
      current = {
        name: label.replace(/\s+\([\d.]+m?s\)\s*$/, '').trim(),
        file,
        excerptLines: [],
      };
      continue;
    }

    if (current) {
      if (!trimmed) continue;
      if (/^[✔▶]\s+/.test(trimmed)) {
        flushCurrent();
        continue;
      }
      if (!current.file) {
        const stackFileMatch = trimmed.match(/(?:file:\/\/\/[^\s)]+|[A-Za-z]:\\[^\s:)]+\.(?:mjs|js|cjs)|(?:^|[\s(])tests[\\/][^\s:)]+\.(?:mjs|js|cjs))/i);
        if (stackFileMatch) {
          const detected = normalizeFailureFilePath(stackFileMatch[0], absRoot, knownMap);
          if (detected) {
            current.file = detected;
            failedFilesSet.add(detected);
          }
        }
      }
      if (current.excerptLines.length < 8) {
        current.excerptLines.push(trimmed);
      }
    }
  }
  flushCurrent();

  // Fallback file scan if a top-level import/syntax error did not emit standard "test at" lines
  if (failedFilesSet.size === 0 && knownFiles.length > 0) {
    const fileUrlMatches = scopeText.matchAll(/(?:file:\/\/\/[^\s:)]+\.(?:mjs|js|cjs)|tests[\\/][^\s:)]+\.(?:mjs|js|cjs))/gi);
    for (const m of fileUrlMatches) {
      const detected = normalizeFailureFilePath(m[0], absRoot, knownMap);
      if (detected) failedFilesSet.add(detected);
    }
  }

  // Enforce overall character budget (~2500 chars) on returned structured failure list
  const budgeted = [];
  let usedChars = 0;
  for (const item of failures.slice(0, 15)) {
    const headerLen = (item.file ? item.file.length + 3 : 0) + item.name.length + 8;
    const remaining = maxTotalChars - usedChars - headerLen;
    if (remaining <= 0) break;
    const clippedExcerpt = item.excerpt.length > remaining
      ? `${item.excerpt.slice(0, Math.max(0, remaining - 3))}...`
      : item.excerpt;
    budgeted.push({
      name: item.name,
      file: item.file,
      excerpt: clippedExcerpt,
    });
    usedChars += headerLen + clippedExcerpt.length;
  }

  return {
    failures: budgeted,
    failedFiles: [...failedFilesSet].sort(),
  };
}

function executeNodeTestBatch({ absRoot, files, timeoutMs, concurrency = 0 }) {
  const startMs = Date.now();
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  let timedOut = false;
  let spawnError = '';
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  const nodeArgs = ['--test', '--test-reporter=spec'];
  if (Number.isInteger(concurrency) && concurrency > 0) {
    nodeArgs.push(`--test-concurrency=${concurrency}`);
  }
  nodeArgs.push(...files);

  try {
    stdout = execFileSync(process.execPath, nodeArgs, {
      cwd: absRoot,
      env: childEnv,
      encoding: 'utf8',
      timeout: Math.max(10_000, Number(timeoutMs) || 180_000),
      maxBuffer: 24 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    exitCode = typeof err?.status === 'number' ? err.status : 1;
    stdout = String(err?.stdout || '');
    stderr = String(err?.stderr || '');
    timedOut = err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM' && !stdout && !stderr;
    if (!stdout.trim() && !stderr.trim()) {
      spawnError = String(err?.code || err?.signal || 'EXEC_FAILED');
    }
  }

  const combinedParts = [stdout, stderr].filter((part) => part && part.trim());
  if (combinedParts.length === 0 && spawnError) {
    combinedParts.push(`Node test runner error: ${spawnError}`);
  }
  const combined = combinedParts.join('\n').trim();
  const summary = parseNodeTestSummary(combined);
  const { failures, failedFiles } = parseNodeTestFailures(combined, absRoot, files);
  const hasZeroExecutedTests = summary.total === 0 || (summary.pass === 0 && summary.fail === 0);
  const ok =
    !timedOut &&
    exitCode === 0 &&
    (summary.fail === null || summary.fail === 0) &&
    (summary.cancelled === null || summary.cancelled === 0) &&
    !hasZeroExecutedTests;

  return {
    ok,
    timedOut,
    spawnError,
    exitCode,
    durationMs: Date.now() - startMs,
    summary,
    hasZeroExecutedTests,
    failures,
    failedFiles,
    tail: combined.slice(-3000),
  };
}

export function runWaveNodeTests({
  targetDir = process.cwd(),
  testFiles = [],
  fullSuite = false,
  timeoutMs = 180_000,
  concurrency = undefined,
  touchedFiles = [],
} = {}) {
  const absRoot = resolve(targetDir || process.cwd());
  const files = fullSuite
    ? collectAllRepoTestFiles(absRoot)
    : [...new Set((Array.isArray(testFiles) ? testFiles : String(testFiles || '').split(','))
        .map(normalizeRel)
        .filter((f) => f && existsSync(resolve(absRoot, f))))];

  if (files.length === 0) {
    return {
      ok: true,
      skipped: true,
      reason: 'no_matching_test_files',
      files: [],
      exitCode: 0,
      summary: { total: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0 },
      failures: [],
      failedFiles: [],
      flakyCleared: [],
      timedOut: false,
      tail: '',
    };
  }

  const rawConc = Number(concurrency);
  const effectiveConcurrency = Number.isInteger(rawConc) && rawConc > 0
    ? rawConc
    : (fullSuite && process.platform === 'win32' ? 4 : 0);

  const initial = executeNodeTestBatch({
    absRoot,
    files,
    timeoutMs,
    concurrency: effectiveConcurrency,
  });

  const touchedList = (Array.isArray(touchedFiles) ? touchedFiles : String(touchedFiles || '').split(','))
    .map(normalizeRel)
    .filter(Boolean);
  const touchedKeys = new Set(touchedList.map(compareKey));

  let finalRun = initial;
  let flakyCleared = [];

  // 1x isolated flaky-test retry on --full when 1..5 unrelated files failed under parallel load
  if (
    fullSuite &&
    !initial.ok &&
    !initial.timedOut &&
    initial.failedFiles.length >= 1 &&
    initial.failedFiles.length <= 5 &&
    initial.failedFiles.every((f) => !touchedKeys.has(compareKey(f)))
  ) {
    const retryTimeoutMs = Math.min(Math.max(30_000, Number(timeoutMs) || 180_000), 120_000);
    const retry = executeNodeTestBatch({
      absRoot,
      files: initial.failedFiles,
      timeoutMs: retryTimeoutMs,
      concurrency: 1,
    });
    if (retry.ok) {
      flakyCleared = [...initial.failedFiles];
      finalRun = {
        ...initial,
        ok: true,
        exitCode: 0,
        durationMs: initial.durationMs + retry.durationMs,
        failures: [],
        failedFiles: [],
      };
    } else {
      finalRun = {
        ...initial,
        ok: false,
        timedOut: retry.timedOut || initial.timedOut,
        exitCode: retry.exitCode || initial.exitCode,
        durationMs: initial.durationMs + retry.durationMs,
        failures: retry.failures.length > 0 ? retry.failures : initial.failures,
        failedFiles: retry.failedFiles.length > 0 ? retry.failedFiles : initial.failedFiles,
        tail: retry.tail || initial.tail,
      };
    }
  }

  return {
    ok: finalRun.ok,
    skipped: false,
    files,
    exitCode: finalRun.exitCode,
    durationMs: finalRun.durationMs,
    summary: finalRun.summary,
    hasZeroExecutedTests: finalRun.hasZeroExecutedTests,
    concurrency: effectiveConcurrency || null,
    timedOut: finalRun.timedOut,
    failures: finalRun.failures,
    failedFiles: finalRun.failedFiles,
    flakyCleared,
    tail: finalRun.tail,
  };
}

function parseCli(argv) {
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
  const positional = [];
  const flags = {};
  const boolFlags = new Set(['json', 'full', 'no-tests-allowed', 'no-contracts', 'help', 'h']);
  for (let i = cmd === argv[0] ? 1 : 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('-')) {
      positional.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    const key = (eq === -1 ? tok : tok.slice(0, eq)).replace(/^--?/, '');
    const inline = eq === -1 ? null : tok.slice(eq + 1);
    if (boolFlags.has(key)) {
      flags[key] = inline !== null ? !(inline === 'false' || inline === '0') : true;
    } else {
      flags[key] = inline !== null ? inline : argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : true;
    }
  }
  return { cmd, targetDir: positional[0] || process.cwd(), flags };
}

function runCli() {
  const { cmd, targetDir, flags } = parseCli(process.argv.slice(2));
  let out;
  if (cmd === 'lease-acquire') {
    out = acquireWorkflowLease({
      workspaceRoot: targetDir,
      leaseId: flags['lease-id'] || '',
      pid: Number(flags.pid || process.pid),
      allowedFiles: flags['allowed-files'] || '',
      allowTests: !flags['no-tests-allowed'],
      ttlMs: flags['ttl-ms'] ? Number(flags['ttl-ms']) : undefined,
      cacheDir: flags['cache-dir'] || '',
    });
  } else if (cmd === 'lease-release') {
    out = releaseWorkflowLease({
      leaseId: flags['lease-id'] || '',
      token: flags.token || '',
      cacheDir: flags['cache-dir'] || '',
    });
  } else if (cmd === 'check-diff') {
    out = evaluateWaveDiffGuard({
      targetDir,
      baseRef: flags['base-ref'] || 'HEAD',
      allowedFiles: flags['allowed-files'] || '',
      allowTests: !flags['no-tests-allowed'],
      checkContracts: !flags['no-contracts'],
    });
  } else if (cmd === 'discover-tests') {
    const touched = String(flags.files || '').split(',').map(normalizeRel).filter(Boolean);
    out = {
      targetDir: resolve(targetDir),
      testFiles: discoverWaveTestFiles({
        targetDir,
        touchedFiles: touched,
        maxTests: flags['max-tests'] ? Number(flags['max-tests']) : 10,
      }),
    };
  } else if (cmd === 'run-tests') {
    out = runWaveNodeTests({
      targetDir,
      testFiles: flags.files || '',
      fullSuite: Boolean(flags.full),
      timeoutMs: flags['timeout-ms'] ? Number(flags['timeout-ms']) : 180_000,
      concurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
      touchedFiles: flags['touched-files'] || '',
    });
  } else {
    throw new Error(`Unknown command: ${cmd}. Use: lease-acquire|lease-release|check-diff|discover-tests|run-tests`);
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
    process.stderr.write(`[wave-verifier] ERROR: ${err?.message || err}\n`);
    process.exit(1);
  }
}
