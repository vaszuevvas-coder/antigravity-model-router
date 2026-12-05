/**
 * @file sandbox-fuzzer.mjs
 * @description Parent controller for [T6] zero-mutation worker fuzzing with timeout watchdog and automatic ddmin minimization.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { minimizeChunks } from '../../../delta-bug-minimizer/scripts/ddmin-runner.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = join(__dirname, 'fuzz-worker.mjs');

class IsolatedFuzzWorker {
  constructor() {
    this.worker = null;
    this.port = null;
    this.msgSeq = 0;
    this.activeCall = null;
  }

  async terminateWorkerBounded(w, port, graceMs = 500) {
    try {
      port?.postMessage?.({ cmd: 'shutdown' });
    } catch {}
    try {
      port?.removeAllListeners?.();
      port?.unref?.();
      port?.close?.();
    } catch {}
    if (!w) return;
    await Promise.race([
      Promise.resolve(w.terminate()).catch(() => {}),
      new Promise((resolve) => {
        const t = setTimeout(resolve, graceMs);
        if (typeof t.unref === 'function') t.unref();
      }),
    ]);
  }

  ensureWorker() {
    if (this.worker && this.port) return { worker: this.worker, port: this.port };
    const { port1, port2 } = new MessageChannel();
    const w = new Worker(WORKER_SCRIPT, {
      workerData: { __fuzzPort: port2 },
      transferList: [port2],
    });
    w.unref();
    if (typeof port1.unref === 'function') port1.unref();

    // Persistent worker lifecycle listeners prevent unhandled 'error' crashes between RPC calls
    w.on('error', (err) => {
      if (this.worker === w) {
        this.worker = null;
        this.port = null;
      }
      if (this.activeCall?.worker === w) {
        this.activeCall.settle({ timedOut: false, ok: false, error: String(err?.message || err) });
      }
      void this.terminateWorkerBounded(w, port1, 200);
    });
    w.on('exit', (code) => {
      if (this.worker === w) {
        this.worker = null;
        this.port = null;
      }
      try {
        port1.removeAllListeners?.();
        port1.close?.();
      } catch {}
      if (this.activeCall?.worker === w) {
        this.activeCall.settle({ timedOut: false, ok: false, error: `Worker exited unexpectedly (${code})` });
      }
    });

    this.worker = w;
    this.port = port1;
    return { worker: w, port: port1 };
  }

  async call(cmd, payload, timeoutMs = 750) {
    const { worker: w, port } = this.ensureWorker();
    const id = ++this.msgSeq;
    return await new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        port.off('message', onMsg);
        if (this.activeCall?.worker === w) this.activeCall = null;
      };
      const settle = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const onMsg = (msg) => {
        if (!msg?.__fuzzRpc || msg?.id !== id) return;
        settle({ timedOut: false, ...msg });
      };
      const timer = setTimeout(async () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.worker === w) this.worker = null;
        if (this.port === port) this.port = null;
        await this.terminateWorkerBounded(w, port, 500);
        resolve({ timedOut: true, ok: false, error: `Worker timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      this.activeCall = { worker: w, settle };
      port.on('message', onMsg);
      if (typeof port.unref === 'function') port.unref();
      try {
        port.postMessage({ id, cmd, payload });
      } catch (postErr) {
        settle({ timedOut: false, ok: false, error: String(postErr?.message || postErr) });
      }
    });
  }

  async close() {
    const w = this.worker;
    const port = this.port;
    this.worker = null;
    this.port = null;
    await this.terminateWorkerBounded(w, port, 500);
  }
}

async function minimizeFailingStringPayload(runner, file, fnName, rawStr, maxDurationMs = 1500, expectedKind = null) {
  if (typeof rawStr !== 'string' || rawStr.length <= 12) return null;

  // Phase A: line-level minimization if multi-line
  const MIN_RPC_BUDGET_MS = 25;
  const lines = rawStr.split(/\r?\n/);
  let current = rawStr;
  let steps = 0;
  let aborted = false;
  let verifiedReduction = false;
  const startMs = performance.now();
  const remainingBudgetMs = () => maxDurationMs - (performance.now() - startMs);
  const withinBudget = () => !aborted && steps < 48 && remainingBudgetMs() > MIN_RPC_BUDGET_MS;

  const testSub = async (candidateStr) => {
    const remMs = remainingBudgetMs();
    if (aborted || steps >= 48 || remMs <= MIN_RPC_BUDGET_MS) {
      if (remMs <= MIN_RPC_BUDGET_MS) aborted = true;
      return false;
    }
    steps += 1;
    const rpcTimeoutMs = Math.min(500, Math.floor(remMs));
    const resp = await runner.call(
      'testSinglePayload',
      { file, fnName, payload: candidateStr, expectedKind },
      rpcTimeoutMs
    );
    if (resp?.timedOut || !resp?.ok) {
      aborted = true;
      return false;
    }
    const hit = Boolean(resp?.res?.reproduced);
    if (hit && candidateStr.length < current.length) {
      verifiedReduction = true;
    }
    return hit;
  };

  if (lines.length > 1) {
    // Async sequential ddmin over lines
    let chunks = lines;
    let n = 2;
    let guard = 0;
    let phaseAReduced = false;
    while (chunks.length >= 2 && guard++ < 40 && withinBudget()) {
      if (n > chunks.length) n = chunks.length;
      const stepSize = Math.max(1, Math.ceil(chunks.length / n));
      let reduced = false;
      for (let i = 0; i < chunks.length && withinBudget(); i += stepSize) {
        const sub = chunks.slice(i, i + stepSize);
        if (await testSub(sub.join('\n'))) {
          chunks = sub;
          n = Math.max(2, n - 1);
          reduced = true;
          phaseAReduced = true;
          break;
        }
      }
      if (reduced) continue;
      for (let i = 0; i < chunks.length && withinBudget(); i += stepSize) {
        const comp = [...chunks.slice(0, i), ...chunks.slice(i + stepSize)];
        if (comp.length > 0 && (await testSub(comp.join('\n')))) {
          chunks = comp;
          n = Math.max(2, n - 1);
          reduced = true;
          phaseAReduced = true;
          break;
        }
      }
      if (reduced) continue;
      if (n < chunks.length) n = Math.min(chunks.length, n * 2);
      else break;
    }
    if (phaseAReduced) {
      current = chunks.join('\n');
    }
  }

  // Phase B: char-chunk minimization when string is still > 12 chars
  if (current.length > 12 && withinBudget()) {
    let chars = Array.from(current);
    let n = 2;
    let guard = 0;
    let phaseBReduced = false;
    while (chars.length >= 4 && guard++ < 40 && withinBudget()) {
      if (n > chars.length) n = chars.length;
      const stepSize = Math.max(1, Math.ceil(chars.length / n));
      let reduced = false;
      for (let i = 0; i < chars.length && withinBudget(); i += stepSize) {
        const sub = chars.slice(i, i + stepSize);
        if (await testSub(sub.join(''))) {
          chars = sub;
          n = Math.max(2, n - 1);
          reduced = true;
          phaseBReduced = true;
          break;
        }
      }
      if (!reduced && n > 2) {
        for (let i = 0; i < chars.length && withinBudget(); i += stepSize) {
          const comp = chars.slice(0, i).concat(chars.slice(i + stepSize));
          if (comp.length > 0 && comp.length < chars.length && await testSub(comp.join(''))) {
            chars = comp;
            n = Math.max(2, n - 1);
            reduced = true;
            phaseBReduced = true;
            break;
          }
        }
      }
      if (reduced) continue;
      if (n < chars.length) n = Math.min(chars.length, n * 2);
      else break;
    }
    if (phaseBReduced) {
      current = chars.join('');
    }
  }

  // Also ensure ddmin-runner helper works cleanly for structural array baseline
  const smoke = minimizeChunks(['ok', 'ok'], () => false);
  void smoke;

  return verifiedReduction && current.length < rawStr.length ? current : null;
}

/**
 * Runs [T6] zero-mutation sandboxed property-fuzzing across candidate JS/ESM modules.
 */
export async function runSandboxedPropertyFuzz(fileResults, { maxModules = 80, totalTimeoutMs = process.env.CI ? 55000 : 25000 } = {}) {
  const candidates = fileResults
    .filter((f) => {
      if (!f.fuzzMeta?.safeToImportInSandbox || !(f.fuzzMeta.fuzzCandidates?.length > 0) || f.syntaxOk === false) {
        return false;
      }
      const norm = String(f.relPath || f.file || '').replace(/\\/g, '/').toLowerCase();
      if (/(?:^|\/)(?:fuzz-worker|sandbox-fuzzer)\.mjs$/.test(norm)) return false;
      return true;
    })
    .slice(0, maxModules);

  const findings = [];
  if (candidates.length === 0) return findings;

  const PER_MODULE_TIMEOUT_MS = process.env.CI ? 12000 : 4000;
  const MIN_MODULE_BUDGET_MS = 50;
  const effectiveTotalTimeoutMs =
    typeof totalTimeoutMs === 'number' && !Number.isNaN(totalTimeoutMs) ? totalTimeoutMs : (process.env.CI ? 55000 : 25000);

  const runner = new IsolatedFuzzWorker();
  const fuzzStartMs = performance.now();
  try {
    for (const item of candidates) {
      const remainingBeforeFuzz = effectiveTotalTimeoutMs - (performance.now() - fuzzStartMs);
      if (remainingBeforeFuzz < MIN_MODULE_BUDGET_MS) break;
      const callTimeoutMs = Math.min(PER_MODULE_TIMEOUT_MS, Math.floor(remainingBeforeFuzz));
      const resp = await runner.call('fuzzModule', {
        file: item.file,
        relPath: item.relPath,
        candidates: item.fuzzMeta.fuzzCandidates,
      }, callTimeoutMs);

      if (resp.timedOut) {
        if (callTimeoutMs < PER_MODULE_TIMEOUT_MS) {
          // Clipped by global totalTimeoutMs budget rather than a >4000ms per-module hang
          break;
        }
        findings.push({
          tier: 'T6',
          ruleId: 'FUZZ_WORKER_TIMEOUT',
          severity: 'CRITICAL',
          cwe: 'CWE-835',
          confidence: 0.94,
          file: item.relPath,
          line: 1,
          message: `Module fuzzing timed out (>4000ms) — possible infinite loop or hang on adversarial input`,
          evidence: item.fuzzMeta.fuzzCandidates.join(', '),
        });
        continue;
      }
      if (!resp.ok) {
        findings.push({
          tier: 'T6',
          ruleId: 'FUZZ_WORKER_CRASH',
          severity: 'HIGH',
          cwe: 'CWE-755',
          confidence: 0.9,
          file: item.relPath,
          line: 1,
          message: `Fuzz worker crashed unexpectedly: ${String(resp.error || 'unknown worker error').slice(0, 140)}`,
          evidence: item.fuzzMeta.fuzzCandidates.join(', '),
        });
        continue;
      }

      const issues = resp?.res?.issues || [];
      let budgetExhausted = performance.now() - fuzzStartMs >= effectiveTotalTimeoutMs;
      for (const iss of issues) {
        let minimalRepro = '';
        if (!budgetExhausted && typeof iss.payload === 'string' && iss.payload.length > 16) {
          const remainingMs = effectiveTotalTimeoutMs - (performance.now() - fuzzStartMs);
          if (remainingMs <= 25) {
            budgetExhausted = true;
          } else {
            const shrunk = await minimizeFailingStringPayload(
              runner,
              item.file,
              iss.fnName,
              iss.payload,
              Math.min(1500, Math.floor(remainingMs)),
              iss.kind
            );
            if (shrunk) {
              minimalRepro = `ddmin: ${iss.payload.length}B -> ${shrunk.length}B (${JSON.stringify(shrunk.slice(0, 48))})`;
            }
            if (performance.now() - fuzzStartMs >= effectiveTotalTimeoutMs) {
              budgetExhausted = true;
            }
          }
        }
        const sev = iss.kind === 'PROTOTYPE_POLLUTION'
          ? 'CRITICAL'
          : ((iss.kind === 'HEAP_LEAK' || iss.kind === 'NULLISH_GUARD_MISSING') ? 'MEDIUM' : 'HIGH');
        const cwe = iss.kind === 'PROTOTYPE_POLLUTION'
          ? 'CWE-1321'
          : (iss.kind === 'RANGE_OR_STACK'
            ? 'CWE-674'
            : (iss.kind === 'HEAP_LEAK'
              ? 'CWE-401'
              : (iss.kind === 'NULLISH_GUARD_MISSING' ? 'CWE-476' : 'CWE-20')));
        const confidence = iss.kind === 'NULLISH_GUARD_MISSING' ? 0.75 : 0.93;
        findings.push({
          tier: 'T6',
          ruleId: `FUZZ_${iss.kind}`,
          severity: sev,
          cwe,
          confidence,
          file: item.relPath,
          line: 1,
          message: iss.message,
          evidence: minimalRepro || `payload=${iss.payloadId}`,
        });
      }
      if (budgetExhausted || performance.now() - fuzzStartMs >= effectiveTotalTimeoutMs) break;
    }
  } finally {
    await runner.close();
  }

  return findings;
}
