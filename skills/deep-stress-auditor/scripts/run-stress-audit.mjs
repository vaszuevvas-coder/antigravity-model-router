#!/usr/bin/env node
/**
 * @file run-stress-audit.mjs
 * @description Universal Repo-Agnostic Polyglot Deep Stress Auditor (Contour A + Contour B + Sandboxed ddmin Fuzzing).
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCpuBatch, shutdownCpuPool } from '../../../core/cpu-worker-pool.mjs';
import { filterWithAllowList, readAllowListFile, runDeslopLint, writeAllowListFile } from './lib/deslop-lint.mjs';
import { auditFileItem } from './lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from './lib/graph-and-contracts.mjs';
import { runNativeCheckers } from './lib/native-runners.mjs';
import { buildAuditReport, formatCliMarkdownReport } from './lib/report-formatter.mjs';
import { runSandboxedPropertyFuzz } from './lib/sandbox-fuzzer.mjs';
import { collectAndDetectStack } from './lib/stack-detector.mjs';

const execFileAsync = promisify(execFile);

let activeAuditPoolUsers = 0;
let poolShutdownPromise = null;
let pendingPoolShutdown = false;
let pendingPoolShutdownFn = null;

const TS_SUBPROC_SKIP_EXTS = new Set(['.ts', '.mts', '.cts']);
const SUBPROC_TRANSIENT_ERROR_CODES = new Set(['ETIMEDOUT', 'ENOENT', 'EACCES', 'EPERM', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM']);

function isSubprocessSyntaxInfraError(err) {
  if (!err) return false;
  if (err.killed === true) return true;
  if (typeof err.code === 'string' && SUBPROC_TRANSIENT_ERROR_CODES.has(err.code)) return true;
  if (err.signal && typeof err.code !== 'number') return true;
  return false;
}

/**
 * Runs fallback `node --check` subprocess checks for files marked `needsSubprocessCheck`.
 * Skips TypeScript files when `node:module.stripTypeScriptTypes` is unavailable,
 * distinguishes timeout/spawn errors from real syntax failures, and marks `fr.syntaxOk = false`
 * when `node --check` confirms a syntax error so downstream T6 fuzzing skips broken modules.
 */
export async function runSubprocessSyntaxChecks(
  fileResults = [],
  {
    execFileFn = execFileAsync,
    hasStripTypeScriptTypes = typeof nodeModule.stripTypeScriptTypes === 'function',
    timeoutMs = 4000,
    concurrency = 4,
  } = {}
) {
  const findings = [];
  const subprocPending = [];
  for (const fr of Array.isArray(fileResults) ? fileResults : []) {
    if (!fr?.needsSubprocessCheck || !fr?.file) continue;
    const ext = String(fr.ext || extname(fr.file || fr.relPath || '')).toLowerCase();
    if (!hasStripTypeScriptTypes && TS_SUBPROC_SKIP_EXTS.has(ext)) {
      continue;
    }
    subprocPending.push(fr);
  }
  const chunkSize = Math.max(1, Math.floor(Number(concurrency) || 4));
  for (let i = 0; i < subprocPending.length; i += chunkSize) {
    const chunk = subprocPending.slice(i, i + chunkSize);
    await Promise.all(chunk.map(async (fr) => {
      try {
        await execFileFn(process.execPath, ['--check', fr.file], {
          encoding: 'utf8',
          timeout: timeoutMs,
          windowsHide: true,
        });
      } catch (err) {
        if (isSubprocessSyntaxInfraError(err)) {
          findings.push({
            tier: 'T1',
            ruleId: 'SYNTAX_CHECK_UNAVAILABLE',
            severity: 'INFO',
            cwe: 'CWE-1006',
            confidence: 0.7,
            file: fr.relPath || fr.file,
            line: 1,
            message: err?.killed || err?.code === 'ETIMEDOUT'
              ? 'Node syntax check timed out; skipped'
              : `Node syntax check could not run (${err?.code || err?.signal || 'spawn error'})`,
            evidence: String(err?.code || err?.signal || err?.message || err).slice(0, 160),
          });
          return;
        }
        fr.syntaxOk = false;
        findings.push({
          tier: 'T1',
          ruleId: 'SYNTAX_ERROR',
          severity: 'CRITICAL',
          cwe: 'CWE-1006',
          confidence: 0.99,
          file: fr.relPath,
          line: 1,
          message: 'Node syntax check failed',
          evidence: String(err?.stderr || err?.message || err).slice(0, 160),
        });
      }
    }));
  }
  return findings;
}

const VALID_FAIL_ON_VALUES = new Set(['critical', 'high', 'medium', 'none']);

function requireCliFlagValue(safeArgv, index, flagName) {
  if (index + 1 >= safeArgv.length) {
    throw new Error(`Missing value for ${flagName}`);
  }
  const next = safeArgv[index + 1];
  if (typeof next !== 'string' || !next.trim() || next.startsWith('-')) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return next;
}

export function parseAuditCliArgs(argv = []) {
  const safeArgv = Array.isArray(argv) ? argv : [];
  let targetDir = process.cwd();
  let dirSet = false;
  let fuzz = false;
  let deep = false;
  let native = false;
  let json = false;
  let help = false;
  let failOn = 'high';
  let output = '';
  let maxFiles = 0;
  let ratchetPath = '';
  let updateRatchet = false;
  let deslop = false;
  let allowPath = '';
  let updateAllow = false;

  for (let i = 0; i < safeArgv.length; i++) {
    const arg = safeArgv[i];
    if (typeof arg !== 'string' || !arg) continue;
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--fuzz') fuzz = true;
    else if (arg === '--deslop') deslop = true;
    else if (arg === '--update-allow') {
      updateAllow = true;
      deslop = true;
    } else if (arg.startsWith('--allow=')) {
      const val = arg.slice('--allow='.length);
      if (!val.trim()) throw new Error('Missing value for --allow=');
      allowPath = resolve(val);
      deslop = true;
    } else if (arg === '--allow') {
      allowPath = resolve(requireCliFlagValue(safeArgv, i, '--allow'));
      i++;
      deslop = true;
    } else if (arg === '--deep') {
      deep = true;
      fuzz = true;
      native = true;
      deslop = true;
    } else if (arg === '--native') native = true;
    else if (arg === '--json') json = true;
    else if (arg === '--update-ratchet') updateRatchet = true;
    else if (arg.startsWith('--ratchet=')) {
      const val = arg.slice('--ratchet='.length);
      if (!val.trim()) throw new Error('Missing value for --ratchet=');
      ratchetPath = resolve(val);
    } else if (arg === '--ratchet') {
      ratchetPath = resolve(requireCliFlagValue(safeArgv, i, '--ratchet'));
      i++;
    } else if (arg.startsWith('--fail-on=')) {
      const val = arg.slice('--fail-on='.length).trim().toLowerCase();
      if (!VALID_FAIL_ON_VALUES.has(val)) {
        throw new Error(`Invalid --fail-on value "${val}". Expected critical|high|medium|none`);
      }
      failOn = val;
    } else if (arg === '--fail-on') {
      const val = requireCliFlagValue(safeArgv, i, '--fail-on').trim().toLowerCase();
      i++;
      if (!VALID_FAIL_ON_VALUES.has(val)) {
        throw new Error(`Invalid --fail-on value "${val}". Expected critical|high|medium|none`);
      }
      failOn = val;
    } else if (arg.startsWith('--max-files=')) {
      const raw = arg.slice('--max-files='.length);
      const n = Number(raw);
      if (!raw.trim() || !Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --max-files value "${raw}". Expected a positive integer`);
      }
      maxFiles = Math.max(100, Math.min(50000, Math.floor(n)));
    } else if (arg === '--max-files') {
      const raw = requireCliFlagValue(safeArgv, i, '--max-files');
      i++;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --max-files value "${raw}". Expected a positive integer`);
      }
      maxFiles = Math.max(100, Math.min(50000, Math.floor(n)));
    } else if (arg.startsWith('--output=')) {
      const val = arg.slice('--output='.length);
      if (!val.trim()) throw new Error('Missing value for --output=');
      output = resolve(val);
    } else if (arg === '--output' || arg === '-o') {
      output = resolve(requireCliFlagValue(safeArgv, i, arg));
      i++;
    } else if (!arg.startsWith('-') && !dirSet) {
      targetDir = resolve(arg);
      dirSet = true;
    }
  }
  return { targetDir: resolve(targetDir), fuzz, deep, native, deslop, allowPath, updateAllow, json, help, failOn, output, maxFiles, ratchetPath, updateRatchet };
}

/**
 * Complexity Ratchet (inspired by OmniRoute eslint.complexity-ratchets):
 * Prevents new edits from increasing per-file cyclomatic complexity above a saved baseline JSON.
 * @param {Array<object>} fileResults
 * @param {string} baselinePath
 * @param {{ updateBaseline?: boolean, newFileCeiling?: number }} [opts={}]
 */
export function evaluateComplexityRatchet(fileResults = [], baselinePath = '', { updateBaseline = false, newFileCeiling = 35 } = {}) {
  const currentMap = {};
  for (const fr of Array.isArray(fileResults) ? fileResults : []) {
    const rel = String(fr?.relPath || '').replace(/\\/g, '/');
    const cc = Number(fr?.cyclomaticComplexity ?? fr?.cyclomatic ?? 0);
    if (rel && cc > 0) currentMap[rel] = cc;
  }

  const findings = [];
  if (updateBaseline && baselinePath) {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(
      baselinePath,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), files: currentMap }, null, 2) + '\n',
      'utf8'
    );
    return { ok: true, updated: true, trackedFiles: Object.keys(currentMap).length, findings: [] };
  }

  if (baselinePath) {
    if (!existsSync(baselinePath)) {
      findings.push({
        tier: 'T1',
        ruleId: 'INVALID_RATCHET_BASELINE',
        severity: 'HIGH',
        cwe: 'CWE-1006',
        confidence: 0.99,
        file: baselinePath,
        line: 1,
        message: 'Complexity ratchet baseline file not found; fix --ratchet path or initialize with --update-ratchet',
        evidence: `missing baseline: ${baselinePath}`.slice(0, 140),
      });
      return { ok: false, trackedFiles: Object.keys(currentMap).length, findings };
    }
    try {
      const raw = readFileSync(baselinePath, 'utf8');
      const cleanRaw = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
      const prevDoc = JSON.parse(cleanRaw);
      if (!prevDoc || typeof prevDoc !== 'object' || Array.isArray(prevDoc) || !prevDoc.files || typeof prevDoc.files !== 'object' || Array.isArray(prevDoc.files)) {
        throw new Error('Baseline JSON must contain a plain "files" object');
      }
      const prevFiles = prevDoc.files;
      for (const [rel, cc] of Object.entries(currentMap)) {
        const hasPrev = Object.hasOwn(prevFiles, rel);
        const rawPrev = hasPrev ? prevFiles[rel] : null;
        const isNumericPrev =
          typeof rawPrev === 'number' ||
          (typeof rawPrev === 'string' && rawPrev.trim() !== '');
        const parsedPrev = isNumericPrev ? Number(rawPrev) : NaN;
        let prevCc = null;
        if (hasPrev) {
          if (Number.isFinite(parsedPrev) && parsedPrev >= 0) {
            prevCc = parsedPrev;
          } else {
            findings.push({
              tier: 'T1',
              ruleId: 'INVALID_RATCHET_BASELINE',
              severity: 'HIGH',
              cwe: 'CWE-1006',
              confidence: 0.99,
              file: baselinePath,
              line: 1,
              message: `Non-numeric complexity ratchet baseline entry for "${rel}"`,
              evidence: `${rel}=${JSON.stringify(rawPrev)}`.slice(0, 140),
            });
          }
        }
        if (prevCc !== null && cc > prevCc) {
          findings.push({
            tier: 'T2',
            ruleId: 'COMPLEXITY_RATCHET_REGRESSION',
            severity: 'HIGH',
            cwe: 'CWE-1121',
            confidence: 0.95,
            file: rel,
            line: 1,
            message: `Cyclomatic complexity regressed from baseline ${prevCc} -> ${cc} (+${cc - prevCc})`,
            evidence: `baseline=${prevCc}, current=${cc}`,
          });
        } else if (prevCc === null && cc > newFileCeiling) {
          findings.push({
            tier: 'T2',
            ruleId: 'COMPLEXITY_RATCHET_NEW_FILE',
            severity: 'MEDIUM',
            cwe: 'CWE-1121',
            confidence: 0.9,
            file: rel,
            line: 1,
            message: `New file exceeds complexity ratchet ceiling (${cc} > ${newFileCeiling})`,
            evidence: `ceiling=${newFileCeiling}, current=${cc}`,
          });
        }
      }
    } catch (err) {
      findings.push({
        tier: 'T1',
        ruleId: 'INVALID_RATCHET_BASELINE',
        severity: 'HIGH',
        cwe: 'CWE-1006',
        confidence: 0.99,
        file: baselinePath,
        line: 1,
        message: 'Failed to read or parse complexity ratchet baseline',
        evidence: String(err?.message || 'invalid baseline JSON').slice(0, 140),
      });
    }
  }

  return { ok: findings.length === 0, trackedFiles: Object.keys(currentMap).length, findings };
}

/**
 * Executes universal polyglot stress audit against any targetDir without project-specific assumptions.
 */
export async function runStressAudit(targetDir, options = {}) {
  const t0 = performance.now();
  const absTarget = resolve(targetDir || process.cwd());
  const fuzzEnabled = Boolean(options.fuzz || options.deep);
  const nativeEnabled = Boolean(options.native || options.deep);
  const deepEnabled = Boolean(options.deep);
  const failOn = options.failOn || 'high';
  const profile = deepEnabled ? 'deep' : (fuzzEnabled ? 'fuzz' : (nativeEnabled ? 'native' : 'fast'));

  let isDir = false;
  try {
    isDir = existsSync(absTarget) && statSync(absTarget).isDirectory();
  } catch {
    isDir = false;
  }
  if (!existsSync(absTarget) || !isDir) {
    const missing = !existsSync(absTarget);
    return buildAuditReport({
      targetDir: absTarget,
      profile,
      elapsedMs: performance.now() - t0,
      scannedFiles: 0,
      rawFindings: [{
        tier: 'T0',
        ruleId: missing ? 'TARGET_NOT_FOUND' : 'TARGET_NOT_DIRECTORY',
        severity: 'CRITICAL',
        confidence: 1,
        file: absTarget,
        line: 1,
        message: missing ? `Target directory does not exist: ${absTarget}` : `Target path is not a directory: ${absTarget}`,
      }],
      failOn,
    });
  }

  // 1. Discover files, BOM/encoding & stack
  const defaultMaxFiles = deepEnabled ? 8000 : 5000;
  const effectiveMaxFiles = Number(options.maxFiles) > 0
    ? Math.max(100, Math.min(50000, Math.floor(Number(options.maxFiles))))
    : defaultMaxFiles;
  const workspace = collectAndDetectStack(absTarget, {
    maxDepth: deepEnabled ? 12 : 10,
    maxFiles: effectiveMaxFiles,
  });

  // 2. Contour A: Parallel per-file analysis via CpuWorkerPool (or local when < 20 files)
  const shouldShutdownPool = options.shutdownPool === true;
  const runCpuBatchFn = typeof options._runCpuBatch === 'function' ? options._runCpuBatch : runCpuBatch;
  const shutdownCpuPoolFn = typeof options._shutdownCpuPool === 'function' ? options._shutdownCpuPool : shutdownCpuPool;
  while (poolShutdownPromise) {
    await poolShutdownPromise;
  }
  activeAuditPoolUsers++;
  if (shouldShutdownPool) {
    pendingPoolShutdown = true;
    pendingPoolShutdownFn = shutdownCpuPoolFn;
  }
  try {
    const batchPayload = workspace.files.map((f) => ({
      ...f,
      fuzzEnabled,
    }));

    const workerTimeoutMs =
      Number.isFinite(Number(options.workerTimeoutMs)) && Number(options.workerTimeoutMs) > 0
        ? Math.floor(Number(options.workerTimeoutMs))
        : Math.max(25_000, Math.min(180_000, batchPayload.length * 40));
    const auditFileItemFn = typeof options._auditFileItem === 'function' ? options._auditFileItem : auditFileItem;
    const fileResults = batchPayload.length >= 20
      ? await runCpuBatchFn('auditFileBatch', batchPayload, { minItemsForWorkers: 20, skipTelemetry: true, timeoutMs: workerTimeoutMs })
      : batchPayload.map((item) => {
          try {
            return auditFileItemFn(item);
          } catch (err) {
            return {
              relPath: item?.relPath || '',
              file: item?.file || item?.relPath || '',
              ok: false,
              error: String(err?.message || err).slice(0, 180),
              findings: [],
            };
          }
        });

    const allFindings = [];
    for (const fr of fileResults) {
      if (Array.isArray(fr?.findings)) allFindings.push(...fr.findings);
      if (fr?.ok === false && fr?.error && (!Array.isArray(fr.findings) || fr.findings.length === 0)) {
        allFindings.push({
          tier: 'T1',
          ruleId: 'FILE_AUDIT_ERROR',
          severity: 'HIGH',
          cwe: 'CWE-755',
          confidence: 0.99,
          file: fr.relPath || fr.file || '<unknown>',
          line: 1,
          message: `Per-file audit crashed: ${String(fr.error).slice(0, 180)}`,
          evidence: String(fr.error).slice(0, 180),
        });
      }
    }
    const subprocFindings = await runSubprocessSyntaxChecks(fileResults, {
      ...(typeof options._execFileFn === 'function' ? { execFileFn: options._execFileFn } : {}),
      ...(typeof options._hasStripTypeScriptTypes === 'boolean' ? { hasStripTypeScriptTypes: options._hasStripTypeScriptTypes } : {}),
    });
    allFindings.push(...subprocFindings);

    // 3. Cross-file graph, exports, cycles, orphans, Blast Radius, .env drift & UI-API contracts
    const crossRes = analyzeCrossFileAndContracts({
      rootDir: workspace.rootDir,
      dirEntriesCache: workspace.dirEntriesCache,
      manifests: workspace.manifests,
      rootPkg: workspace.rootPkg,
      fileResults,
    });
    allFindings.push(...crossRes.findings);

    // 3b. [T2] Ousterhout structural linter (deslop-please: module-cycle, tangle, shallow-module, wide-directory, long-file + .allow)
    const deslopEnabled = Boolean(options.deslop || options.deep || options.allowPath || options.updateAllow);
    let deslopSuppressed = 0;
    if (deslopEnabled) {
      const deslopRes = runDeslopLint({
        fileResults,
        adjMap: crossRes.adjMap,
        thresholds: options.deslopThresholds,
      });
      const effectiveAllowPath = options.allowPath || (options.updateAllow ? resolve(workspace.rootDir, '.deslop.allow') : '');
      if (options.updateAllow && effectiveAllowPath) {
        writeAllowListFile(effectiveAllowPath, deslopRes.findings);
      }
      if (effectiveAllowPath && !options.updateAllow) {
        const parsedAllow = readAllowListFile(effectiveAllowPath);
        if (!parsedAllow.ok) {
          allFindings.push({
            tier: 'T1',
            ruleId: 'INVALID_ALLOWLIST',
            severity: 'MEDIUM',
            cwe: 'CWE-1006',
            confidence: 0.99,
            file: effectiveAllowPath,
            line: parsedAllow.invalidLine || 1,
            message: `Invalid .allow baseline entry at line ${parsedAllow.invalidLine || 1}`,
            evidence: parsedAllow.error || 'expected "<lint> <key>"',
          });
          allFindings.push(...deslopRes.findings);
        } else {
          const filtered = filterWithAllowList(deslopRes.findings, parsedAllow.entries);
          deslopSuppressed = filtered.suppressedCount;
          allFindings.push(...filtered.kept);
        }
      } else {
        allFindings.push(...deslopRes.findings);
      }
    }

    // 4. Contour B (optional/auto on --deep): native compilers/linters
    let nativeTools = [];
    if (nativeEnabled) {
      const natRes = await runNativeCheckers({
        rootDir: workspace.rootDir,
        stack: workspace.stack,
        manifests: workspace.manifests,
        files: workspace.files,
      });
      nativeTools = natRes.tools;
      allFindings.push(...natRes.findings);
    }

    // 5. [T6] Isolated zero-mutation property-fuzzing + ddmin auto-minimization
    if (fuzzEnabled) {
      const fuzzFindings = await runSandboxedPropertyFuzz(fileResults, {
        maxModules: deepEnabled ? 120 : 60,
      });
      allFindings.push(...fuzzFindings);
    }

    // 5b. Optional Complexity Ratchet baseline comparison
    const effectiveRatchetPath = options.ratchetPath || (options.updateRatchet ? resolve(workspace.rootDir, '.complexity-ratchet.json') : '');
    if (effectiveRatchetPath) {
      const ratchetRes = evaluateComplexityRatchet(fileResults, effectiveRatchetPath, {
        updateBaseline: Boolean(options.updateRatchet),
      });
      allFindings.push(...ratchetRes.findings);
    }

    const report = buildAuditReport({
      targetDir: workspace.rootDir,
      profile,
      elapsedMs: performance.now() - t0,
      scannedFiles: workspace.files.length,
      truncated: Boolean(workspace.truncated),
      maxFiles: workspace.maxFiles,
      stack: workspace.stack,
      blastRadiusHubs: crossRes.blastRadiusHubs,
      nativeTools,
      rawFindings: allFindings,
      failOn,
    });
    if (deslopSuppressed > 0) {
      report.deslopSuppressed = deslopSuppressed;
    }

    return report;
  } finally {
    let shutdownToAwait = null;
    activeAuditPoolUsers = Math.max(0, activeAuditPoolUsers - 1);
    if (activeAuditPoolUsers === 0 && pendingPoolShutdown) {
      const fn = pendingPoolShutdownFn || shutdownCpuPoolFn;
      pendingPoolShutdown = false;
      pendingPoolShutdownFn = null;
      if (poolShutdownPromise) {
        shutdownToAwait = poolShutdownPromise;
      } else {
        const run = Promise.resolve()
          .then(() => fn())
          .catch(() => {})
          .finally(() => {
            if (poolShutdownPromise === run) {
              poolShutdownPromise = null;
            }
          });
        poolShutdownPromise = run;
        shutdownToAwait = run;
      }
    }
    if (shutdownToAwait) {
      await shutdownToAwait;
    }
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const arg = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

if (isMain) {
  process.removeAllListeners('warning');
  process.on('warning', (w) => {
    if (w?.name !== 'ExperimentalWarning') console.warn(w);
  });
  (async () => {
    try {
      const opts = parseAuditCliArgs(process.argv.slice(2));
      if (opts.help) {
        console.log('Usage: node run-stress-audit.mjs [targetDir] [--deslop] [--allow <path>] [--update-allow] [--fuzz] [--deep] [--native] [--json] [--output <path>] [--fail-on=critical|high|medium|none]');
        process.exitCode = 0;
        return;
      }
      const report = await runStressAudit(opts.targetDir, { ...opts, shutdownPool: true });
      const rendered = opts.json ? JSON.stringify(report, null, 2) : formatCliMarkdownReport(report);
      if (opts.output) {
        mkdirSync(dirname(opts.output), { recursive: true });
        writeFileSync(opts.output, rendered + '\n', 'utf8');
      } else {
        console.log(rendered);
      }
      process.exitCode = report.status === 'PASSED' ? 0 : 1;
    } catch (err) {
      await shutdownCpuPool().catch(() => {});
      console.error(JSON.stringify({ status: 'FAILED', error: String(err?.message || err) }));
      process.exitCode = 1;
    }
  })();
}

