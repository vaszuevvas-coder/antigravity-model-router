#!/usr/bin/env node
/**
 * @file ddmin-runner.mjs
 * @description Delta Debugging (ddmin) input minimizer & Elephant-Goldfish handoff card formatter.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginCpuLiveWork, endCpuLiveWork, resolveCpuThreadBudget } from '../../../core/cpu-worker-pool.mjs';

const activeOracleChildren = new Set();

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000,
      });
      return;
    } catch {}
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {}
  }
  try {
    child.kill('SIGKILL');
  } catch {}
}

export function installDdminSignalHandlers({
  targetProcess = process,
  onCleanup = () => {},
  exitFn = (code) => process.exit(code),
} = {}) {
  let terminating = false;
  const handleSignal = (exitCode) => {
    if (terminating) return;
    terminating = true;
    try {
      onCleanup();
    } catch {}
    exitFn(exitCode);
  };
  const onSigInt = () => handleSignal(130);
  const onSigTerm = () => handleSignal(143);
  targetProcess.once('SIGINT', onSigInt);
  targetProcess.once('SIGTERM', onSigTerm);
  return () => {
    targetProcess.off('SIGINT', onSigInt);
    targetProcess.off('SIGTERM', onSigTerm);
  };
}

function runOracleProcess(cmd, timeoutMs, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      resolvePromise({ code: null, exitSignal: null, timedOut: false, aborted: true });
      return;
    }
    let child = null;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;

    const cleanup = () => {
      if (child) {
        activeOracleChildren.delete(child);
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };

    try {
      child = spawn(cmd, {
        shell: true,
        windowsHide: true,
        stdio: 'ignore',
        detached: process.platform !== 'win32',
      });
    } catch (spawnErr) {
      rejectPromise(spawnErr);
      return;
    }

    activeOracleChildren.add(child);

    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (timeoutMs > 0 && !aborted) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    });

    child.once('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ code, exitSignal, timedOut, aborted });
    });
  });
}

/**
 * Splits array into n chunks.
 * @param {Array} arr
 * @param {number} n
 * @returns {Array<Array>}
 */
function splitChunks(arr, n) {
  if (!Array.isArray(arr) || n <= 0) return [];
  const count = Math.min(n, arr.length);
  const chunks = [];
  const len = arr.length;
  let start = 0;
  for (let i = 0; i < count; i++) {
    const end = Math.round(((i + 1) * len) / count);
    if (end > start) {
      chunks.push(arr.slice(start, end));
      start = end;
    }
  }
  return chunks;
}

/**
 * Minimizes an array of items using Zeller's ddmin algorithm.
 * Tests subsets and complements via testFn(subset) === true when failure reproduces.
 *
 * @param {Array} items Failing input array (e.g. lines, chunks)
 * @param {Function} testFn Evaluator returning true if subset reproduces failure
 * @returns {Array} Minimal reproducing subset
 */
export function minimizeChunks(items, testFn) {
  if (!Array.isArray(items)) return [];
  if (typeof testFn !== 'function') return [...items];
  if (items.length <= 1) return [...items];

  let c = [...items];
  let n = 2;
  let guard = 0;

  const runTest = (subset) => {
    try {
      return testFn(subset) === true;
    } catch {
      return false;
    }
  };

  while (c.length >= 2 && guard++ < 500) {
    if (n > c.length) n = c.length;
    const chunks = splitChunks(c, n);
    let reduced = false;

    // 1. Test subsets
    for (let i = 0; i < chunks.length; i++) {
      if (runTest(chunks[i])) {
        c = chunks[i];
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    // 2. Test complements
    for (let i = 0; i < chunks.length; i++) {
      const complement = chunks.filter((_, idx) => idx !== i).flat();
      if (complement.length > 0 && runTest(complement)) {
        c = complement;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    // 3. Increase granularity
    if (n < c.length) {
      n = Math.min(c.length, n * 2);
    } else {
      break;
    }
  }

  return c;
}

/**
 * Evaluates subsets/complements in parallel batches with AbortController early cancellation.
 */
async function findFirstFailingCandidateParallel(
  candidates,
  asyncTestFn,
  concurrency,
  { signal: outerSignal = undefined, propagateErrors = false } = {}
) {
  if (!candidates || candidates.length === 0) return null;
  if (outerSignal?.aborted) return null;
  const ac = new AbortController();
  const onOuterAbort = () => ac.abort();
  if (outerSignal && typeof outerSignal.addEventListener === 'function') {
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let winningIdx = Infinity;
  let winner = null;
  let fatalErr = null;
  let nextIdx = 0;
  const settled = new Set();
  const workerTotal = Math.max(1, Math.min(concurrency, candidates.length));

  const tryAbortIfDeterministic = () => {
    if (winningIdx === Infinity) return;
    for (let k = 0; k < winningIdx; k++) {
      if (!settled.has(k)) return;
    }
    ac.abort();
  };

  try {
    await Promise.all(
      Array.from({ length: workerTotal }, async (_, slot) => {
        while (!ac.signal.aborted) {
          const idx = nextIdx++;
          if (idx >= candidates.length || idx >= winningIdx) break;
          const cand = candidates[idx];
          try {
            const hit = await asyncTestFn(cand, ac.signal, slot);
            if (hit === true && idx < winningIdx) {
              winningIdx = idx;
              winner = cand;
            }
          } catch (err) {
            if (propagateErrors) {
              if (!fatalErr) fatalErr = err;
              ac.abort();
            }
            // otherwise treat thrown evaluation error as non-reproducing
          } finally {
            settled.add(idx);
            tryAbortIfDeterministic();
          }
        }
      })
    );
  } finally {
    if (outerSignal && typeof outerSignal.removeEventListener === 'function') {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
  if (fatalErr) throw fatalErr;
  return winner;
}

/**
 * Multi-core parallel Zeller's ddmin input minimizer.
 * Evaluates independent subsets & complements concurrently across CPU cores.
 *
 * @param {Array} items Failing input array
 * @param {(subset: Array, signal?: AbortSignal, workerSlot?: number) => Promise<boolean>|boolean} asyncTestFn
 * @param {{ concurrency?: number, skipTelemetry?: boolean, signal?: AbortSignal, propagateErrors?: boolean }} [options={}]
 * @returns {Promise<Array>} Minimal reproducing subset
 */
export async function minimizeChunksParallel(
  items,
  asyncTestFn,
  { concurrency = 0, skipTelemetry = false, signal = undefined, propagateErrors = false } = {}
) {
  if (!Array.isArray(items)) return [];
  if (typeof asyncTestFn !== 'function') return [...items];
  if (items.length <= 1) return [...items];

  const t0 = Date.now();
  const defaultThreads = Math.max(2, Math.min(16, Math.max(2, (cpus()?.length || 8) - 4)));
  const maxThreads = Math.max(1, Number(concurrency) || resolveCpuThreadBudget?.() || defaultThreads);
  const liveTicket = !skipTelemetry
    ? beginCpuLiveWork({
        op: 'ddmin_parallel',
        workers: Math.min(maxThreads, items.length),
        items: items.length,
        detail: `Минимизация ddmin (${items.length} фрагм.)`,
        detailEn: `ddmin minimization (${items.length} chunks)`,
      })
    : null;
  let c = [...items];
  let n = 2;
  let guard = 0;

  try {
    while (c.length >= 2 && guard++ < 500) {
      if (signal?.aborted) break;
      if (n > c.length) n = c.length;
      const chunks = splitChunks(c, n);

      const subWinner = await findFirstFailingCandidateParallel(chunks, asyncTestFn, maxThreads, {
        signal,
        propagateErrors,
      });
      if (signal?.aborted) break;
      if (subWinner) {
        c = subWinner;
        n = Math.max(n - 1, 2);
        continue;
      }

      const complements = [];
      for (let i = 0; i < chunks.length; i++) {
        const comp = chunks.filter((_, idx) => idx !== i).flat();
        if (comp.length > 0) complements.push(comp);
      }
      const compWinner = await findFirstFailingCandidateParallel(complements, asyncTestFn, maxThreads, {
        signal,
        propagateErrors,
      });
      if (signal?.aborted) break;
      if (compWinner) {
        c = compWinner;
        n = Math.max(n - 1, 2);
        continue;
      }

      if (n < c.length) {
        n = Math.min(c.length, n * 2);
      } else {
        break;
      }
    }

    return c;
  } finally {
    if (liveTicket) {
      endCpuLiveWork(liveTicket.jobId, {
        op: 'ddmin_parallel',
        workers: Math.min(maxThreads, items.length),
        items: c.length,
        detail: `Минимизация ddmin (${items.length} → ${c.length})`,
        detailEn: `ddmin minimization (${items.length} → ${c.length})`,
        latencyMs: Date.now() - t0,
      });
    }
  }
}

/**
 * Formats a compact 5-line English Elephant-Goldfish handoff card (<=400 chars).
 *
 * @param {object} [card={}]
 * @param {string} [card.rootCause='']
 * @param {string} [card.invariant='']
 * @param {string} [card.minimalRepro='']
 * @param {Array<string>|string} [card.rejectedDeadEnds=[]]
 * @param {string} [card.patchSpec='']
 * @returns {string} 5-line handoff block
 */
export function formatElephantGoldfishCard(card = {}) {
  if (!card || typeof card !== 'object') card = {};
  const rootCause = String(card.rootCause || 'unknown').trim().slice(0, 90);
  const invariant = String(card.invariant || 'none').trim().slice(0, 90);
  const repro = String(card.minimalRepro || 'none').trim().slice(0, 80);

  let deadEnds = 'none';
  if (Array.isArray(card.rejectedDeadEnds)) {
    const list = card.rejectedDeadEnds.map((d) => String(d).trim()).filter(Boolean);
    deadEnds = list.length > 0 ? list.slice(0, 3).join(', ') : 'none';
  } else if (card.rejectedDeadEnds) {
    deadEnds = String(card.rejectedDeadEnds).trim();
  }
  deadEnds = deadEnds.slice(0, 80);

  const patch = String(card.patchSpec || 'none').trim().slice(0, 100);

  const lines = [
    `ROOT: ${rootCause}`,
    `INVARIANT: ${invariant}`,
    `REPRO: ${repro}`,
    `DEAD-ENDS: ${deadEnds}`,
    `PATCH: ${patch}`
  ];

  const result = lines.join('\n');
  return result.length > 400 ? `${result.slice(0, 397)}...` : result;
}

/**
 * CLI Execution Handler
 */
async function runCli() {
  const args = process.argv.slice(2);
  let outFile = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--output=')) outFile = resolve(args[i].slice('--output='.length));
    else if ((args[i] === '--output' || args[i] === '-o') && i + 1 < args.length) outFile = resolve(args[++i]);
  }
  const emitOutput = (obj) => {
    const text = JSON.stringify(obj);
    if (outFile) {
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, text + '\n', 'utf8');
    } else if (obj && obj.ok === false) {
      console.error(text);
    } else {
      console.log(text);
    }
  };

  if (args.includes('--self-test')) {
    let steps = 0;
    const testArr = Array.from({ length: 16 }, (_, i) => (i === 11 ? 'BUG_TOKEN' : `line_${i + 1}`));
    const minimized = minimizeChunks(testArr, (subset) => {
      steps++;
      return subset.includes('BUG_TOKEN');
    });

    let parallelSteps = 0;
    const parallelArr = Array.from({ length: 32 }, (_, i) => (i === 23 ? 'BUG_TOKEN' : `line_${i + 1}`));
    const minParallel = await minimizeChunksParallel(parallelArr, async (subset) => {
      parallelSteps++;
      return subset.includes('BUG_TOKEN');
    });

    const ok =
      Array.isArray(minimized) && minimized.length === 1 && minimized[0] === 'BUG_TOKEN' && steps <= 12
      && Array.isArray(minParallel) && minParallel.length === 1 && minParallel[0] === 'BUG_TOKEN';
    emitOutput({ ok, minimized, steps, minParallel, parallelSteps, threadsUsed: resolveCpuThreadBudget() });
    process.exit(ok ? 0 : 1);
  }

  const inputIdx = args.indexOf('--input');
  const cmdIdx = args.indexOf('--cmd');

  const hasArgVal = (idx) => idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('-');
  const getEqOrVal = (flag) => {
    const eq = args.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return hasArgVal(idx) ? args[idx + 1] : '';
  };

  const inputFile = getEqOrVal('--input');
  const cmdTemplate = getEqOrVal('--cmd');
  const rawTimeout = Number(getEqOrVal('--timeout'));
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : 15000;

  if (inputFile && cmdTemplate) {
    if (!/\{file\}/i.test(cmdTemplate)) {
      emitOutput({ ok: false, error: 'Command template (--cmd) must contain {FILE} placeholder' });
      process.exit(1);
    }

    if (!existsSync(inputFile)) {
      emitOutput({ ok: false, error: `File not found: ${inputFile}` });
      process.exit(1);
    }

    const lines = readFileSync(inputFile, 'utf8').split(/\r?\n/);
    const threadsUsed = resolveCpuThreadBudget();
    const leftoverTmpFiles = new Set();
    const runAbortController = new AbortController();
    let attemptSeq = 0;
    let steps = 0;

    const cleanupRunResources = () => {
      if (!runAbortController.signal.aborted) {
        runAbortController.abort();
      }
      for (const child of Array.from(activeOracleChildren)) {
        activeOracleChildren.delete(child);
        killProcessTree(child);
      }
      for (const fp of Array.from(leftoverTmpFiles)) {
        leftoverTmpFiles.delete(fp);
        try {
          if (existsSync(fp)) rmSync(fp, { force: true, maxRetries: 5, retryDelay: 40 });
        } catch {}
      }
    };

    const uninstallSignalHandlers = installDdminSignalHandlers({
      onCleanup: cleanupRunResources,
    });

    const testFn = async (subset, signal, slot = 0) => {
      if (signal?.aborted || runAbortController.signal.aborted) return false;
      steps++;
      const tmpFile = join(tmpdir(), `ddmin-${process.pid}-${slot}-${++attemptSeq}.tmp`);
      leftoverTmpFiles.add(tmpFile);
      try {
        writeFileSync(tmpFile, subset.join('\n'), 'utf8');
        if (signal?.aborted || runAbortController.signal.aborted) return false;
        const cmd = cmdTemplate.replace(/(["']?)\{file\}\1/gi, (_m, q) => {
          if (q === "'" && process.platform === 'win32') return `"${tmpFile}"`;
          return q ? `${q}${tmpFile}${q}` : `"${tmpFile}"`;
        });
        const res = await runOracleProcess(cmd, timeoutMs, signal || runAbortController.signal);
        if (res.aborted || signal?.aborted || runAbortController.signal.aborted) return false;
        if (res.timedOut) return true;
        if (res.exitSignal) return true;
        if (typeof res.code === 'number' && res.code !== 0) return true;
        return false;
      } finally {
        try {
          if (existsSync(tmpFile)) {
            rmSync(tmpFile, { force: true, maxRetries: 5, retryDelay: 40 });
          }
          leftoverTmpFiles.delete(tmpFile);
        } catch {}
      }
    };

    try {
      const initialFails = await testFn(lines, runAbortController.signal, 0);
      if (!initialFails) {
        emitOutput({ ok: false, error: 'Initial input did not reproduce failure (oracle exited 0)' });
        process.exitCode = 1;
        return;
      }
      const emptyFails = await testFn([], runAbortController.signal, 0);
      if (emptyFails) {
        emitOutput({ ok: false, error: 'Oracle command fails even on empty input; check --cmd syntax and executable paths' });
        process.exitCode = 1;
        return;
      }
      const minimized = await minimizeChunksParallel(lines, testFn, {
        concurrency: threadsUsed,
        signal: runAbortController.signal,
        propagateErrors: true,
      });
      emitOutput({ ok: true, minimized, steps, threadsUsed });
    } catch (err) {
      emitOutput({ ok: false, error: String(err?.message || err) });
      process.exitCode = 1;
    } finally {
      uninstallSignalHandlers();
      cleanupRunResources();
    }
    return;
  }

  console.log('Usage: node ddmin-runner.mjs --self-test | --input <file> --cmd "<cmd_with_{FILE}>" [--output <path>]');
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const arg = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  await runCli();
}
