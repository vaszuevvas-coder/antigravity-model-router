/**
 * @file cpu-worker-pool.mjs
 * @description Shared multi-core CPU worker pool on node:worker_threads with automatic scaling,
 * zero-hang unref() idle lifecycle, and 0 MB VRAM telemetry (.cache/cpu-telemetry.json).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import * as nodeModule from 'node:module';
import os from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { createBaseLiveActivityState, isPidAlive, resolveTunnelCacheDir } from './cache-dir.mjs';
import { resolveCpuTopology } from './hardware-profiler.mjs';
import { safeReadJsonSync, updateJsonAtomicSync } from './safe-json.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = join(__dirname, '..');
const STATE_FILE = join(PLUGIN_ROOT, 'router-state.json');
const getCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
const getCpuTelemetryFile = () => join(getCacheDir(), 'cpu-telemetry.json');
const getCpuLiveActivityFile = () => join(getCacheDir(), 'cpu-live-activity.json');

export const DEFAULT_CPU_CONFIG = {
  cpuMulticoreEnabled: true,
  cpuMaxThreads: 12,
  cpuTrigramIndex: true,
  cpuCrossRerank: true,
  cpuParallelVerify: true,
  cpuSotaEngines: true,
  ramSotaEngines: true,
};

const DEFAULT_IDLE_TIMEOUT_MS = 15000;
const DAEMON_IDLE_TIMEOUT_MS = 300000;
const SWEEP_INTERVAL_MS = 5000;
const CONFIG_TTL_MS = 2000;
const CPU_L3_BOUND_BATCH_TYPES = new Set([
  'parseMetadataBatch',
  'chunkVectorsBatch',
  'foldCodeBatch',
]);

let configCache = { ts: 0, cfg: null, stateFile: '', isolated: false };
let lazyExtractMeta = null;
let lazyChunkForVectors = null;
let lazyAuditFileItem = null;
let lazyCompressLogsMod = null;
let lazyFoldCodeMod = null;
let lazyGraphContractsMod = null;
let lazySbflHealerMod = null;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function defaultCpuTelemetry() {
  return {
    workerBatches: 0,
    workerItemsProcessed: 0,
    rerankCalls: 0,
    lastRerankMs: 0,
    lastBatchMs: 0,
    lastBatchType: '',
    peakWorkersUsed: 0,
    drainCompressedLogs: 0,
    jsonCrushedPayloads: 0,
    knapsackFoldedSlices: 0,
    deltaRereads: 0,
    mmrFilteredSlices: 0,
    pprBridgeQueries: 0,
    coChangeHints: 0,
    sbflLocalizations: 0,
    arityContractAlerts: 0,
    bitapHealedPatches: 0,
    astSkimmedBranches: 0,
    simhashClonesCaught: 0,
    zeroCopyTasks: 0,
    cpuSavedTokensEstimate: 0,
    lastAt: '',
  };
}

export function loadCpuConfig(override = {}) {
  const now = Date.now();
  const stateFile = typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()
    ? resolve(process.env.TUNNEL_TEST_STATE_PATH.trim())
    : STATE_FILE;
  const isIsolated = process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1';
  let disk = {};
  if (
    configCache.cfg &&
    configCache.stateFile === stateFile &&
    configCache.isolated === isIsolated &&
    now - configCache.ts < CONFIG_TTL_MS
  ) {
    disk = configCache.cfg;
  } else {
    disk = safeReadJsonSync(stateFile, () => ({}), { selfHeal: false }) || {};
    if (!isIsolated && disk && disk.hardwareProfiled === false && disk.onboardingCompleted === false && stateFile === STATE_FILE) {
      const globalStateFile = join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
      if (resolve(globalStateFile).toLowerCase() !== resolve(STATE_FILE).toLowerCase() && existsSync(globalStateFile)) {
        const globalSt = safeReadJsonSync(globalStateFile, () => null, { selfHeal: false });
        if (globalSt && typeof globalSt === 'object' && globalSt.hardwareProfiled === true) {
          disk = globalSt;
        }
      }
    }
    configCache = { ts: now, cfg: disk, stateFile, isolated: isIsolated };
  }
  const merged = { ...DEFAULT_CPU_CONFIG, ...disk, ...override };
  return {
    cpuMulticoreEnabled: merged.cpuMulticoreEnabled !== false,
    cpuMaxThreads: clampInt(merged.cpuMaxThreads, 1, 64, DEFAULT_CPU_CONFIG.cpuMaxThreads),
    cpuTrigramIndex: merged.cpuTrigramIndex !== false,
    cpuCrossRerank: merged.cpuCrossRerank !== false,
    cpuParallelVerify: merged.cpuParallelVerify !== false,
    cpuSotaEngines: merged.cpuSotaEngines !== false,
    ramSotaEngines: merged.ramSotaEngines !== false,
  };
}

export function resolveCpuThreadBudget(override = {}) {
  const cfg = loadCpuConfig(override);
  const logicalCores = Math.max(1, os.cpus()?.length || 4);
  const hwSafeCap = Math.max(2, logicalCores - 4);
  if (!cfg.cpuMulticoreEnabled) return 1;
  return Math.max(1, Math.min(cfg.cpuMaxThreads, hwSafeCap));
}

export function recordCpuTelemetryPatch(mutatorFn) {
  try {
    const cacheDir = getCacheDir();
    if (!existsSync(cacheDir)) {
      mkdirSync(cacheDir, { recursive: true });
    }
    return updateJsonAtomicSync(getCpuTelemetryFile(), defaultCpuTelemetry, (cur) => {
      const base = { ...defaultCpuTelemetry(), ...(cur && typeof cur === 'object' ? cur : {}) };
      const next = typeof mutatorFn === 'function' ? mutatorFn(base) : base;
      return { ...base, ...next };
    });
  } catch {
    return null;
  }
}

export function readCpuTelemetry() {
  return safeReadJsonSync(getCpuTelemetryFile(), defaultCpuTelemetry, { selfHeal: false }) || defaultCpuTelemetry();
}

const CPU_SAVING_KIND_MAP = Object.assign(Object.create(null), {
  drain: 'drainCompressedLogs',
  drain_logs: 'drainCompressedLogs',
  draincompressedlogs: 'drainCompressedLogs',
  log: 'drainCompressedLogs',
  logs: 'drainCompressedLogs',
  json: 'jsonCrushedPayloads',
  json_crush: 'jsonCrushedPayloads',
  crush: 'jsonCrushedPayloads',
  jsoncrushedpayloads: 'jsonCrushedPayloads',
  knapsack: 'knapsackFoldedSlices',
  ast_knapsack: 'knapsackFoldedSlices',
  fold: 'knapsackFoldedSlices',
  knapsackfoldedslices: 'knapsackFoldedSlices',
  delta: 'deltaRereads',
  delta_reread: 'deltaRereads',
  deltarereads: 'deltaRereads',
  mmr: 'mmrFilteredSlices',
  mmr_filter: 'mmrFilteredSlices',
  mmrfilteredslices: 'mmrFilteredSlices',
  ppr: 'pprBridgeQueries',
  ppr_bridge: 'pprBridgeQueries',
  cochange: 'coChangeHints',
  co_change: 'coChangeHints',
  sbfl: 'sbflLocalizations',
  ochiai: 'sbflLocalizations',
  arity: 'arityContractAlerts',
  arity_contract: 'arityContractAlerts',
  bitap: 'bitapHealedPatches',
  bitap_heal: 'bitapHealedPatches',
  ast_skim: 'astSkimmedBranches',
  skim: 'astSkimmedBranches',
  simhash: 'simhashClonesCaught',
  simhash_clone: 'simhashClonesCaught',
  zero_copy: 'zeroCopyTasks',
});

/**
 * Records a CPU-level context compression saving into .cache/cpu-telemetry.json.
 * @param {{ kind?: string, savedChars?: number, latencyMs?: number }} [params={}]
 */
export function recordCpuCompressionSaving({ kind = '', savedChars = 0, latencyMs = 0 } = {}) {
  const cleanChars = Math.max(0, Number(savedChars) || 0);
  const savedTokens = Math.max(0, Math.round(cleanChars / 3.8));
  const normKind = String(kind || '').trim().toLowerCase();
  const counterField = Object.hasOwn(CPU_SAVING_KIND_MAP, normKind) ? CPU_SAVING_KIND_MAP[normKind] : '';
  const cleanLatency = Math.max(0, Number(latencyMs) || 0);

  return recordCpuTelemetryPatch((cur) => {
    const patch = {
      cpuSavedTokensEstimate: (cur.cpuSavedTokensEstimate || 0) + savedTokens,
      lastAt: new Date().toISOString(),
    };
    if (counterField) {
      patch[counterField] = (cur[counterField] || 0) + 1;
    }
    if (cleanLatency > 0) {
      patch.lastRerankMs = Number(cleanLatency.toFixed(2));
    }
    return patch;
  });
}

const sharedUtf8Decoder = new TextDecoder('utf-8');

function resolveWorkerItemText(item, fallbackField = 'text') {
  if (
    item &&
    (item.sab instanceof SharedArrayBuffer || item.sab instanceof ArrayBuffer) &&
    Number.isInteger(item.byteOffset) &&
    Number.isInteger(item.byteLength) &&
    item.byteOffset >= 0 &&
    item.byteLength >= 0 &&
    item.byteOffset + item.byteLength <= item.sab.byteLength
  ) {
    return sharedUtf8Decoder.decode(new Uint8Array(item.sab, item.byteOffset, item.byteLength));
  }
  return String(item?.[fallbackField] ?? '');
}

async function runBatchTaskLocally(type, items = []) {
  if (!Array.isArray(items) || items.length === 0) return [];
  if (type === 'parseMetadataBatch') {
    if (!lazyExtractMeta) {
      const mod = await import('./repo-mapper.mjs');
      lazyExtractMeta = mod.extractFileAllMetadata;
    }
    return items.map((item) => {
      try {
        return {
          relPath: item?.relPath || '',
          meta: lazyExtractMeta(item?.ext || '', resolveWorkerItemText(item, 'text')),
        };
      } catch (err) {
        return { relPath: item?.relPath || '', meta: null, error: String(err?.message || err) };
      }
    });
  }
  if (type === 'chunkVectorsBatch') {
    if (!lazyChunkForVectors) {
      const mod = await import('./local-gpu-engine.mjs');
      lazyChunkForVectors = mod.chunkFileForVectors;
    }
    return items.map((item) => {
      try {
        const text = resolveWorkerItemText(item, 'text');
        return {
          relPath: item?.relPath || '',
          sha1: item?.sha1 || createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16),
          chunks: lazyChunkForVectors(item?.relPath || '', text, item?.opts || {}),
        };
      } catch (err) {
        return { relPath: item?.relPath || '', sha1: '', chunks: [], error: String(err?.message || err) };
      }
    });
  }
  if (type === 'syntaxCheckBatch') {
    const out = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        out.push({ file: '', ok: false, error: 'Invalid syntax check item' });
        continue;
      }
      const file = String(item.file || '');
      const ext = extname(file).toLowerCase();
      try {
        const rawCode = resolveWorkerItemText(item, 'code');
        const code = rawCode.charCodeAt(0) === 0xFEFF ? rawCode.slice(1) : rawCode;
        if (/\.d\.[cm]?ts$/i.test(file)) {
          out.push({ file, ok: true });
        } else if (ext === '.jsx' || ext === '.tsx') {
          out.push({ file, ok: null, needsSubprocessCheck: true });
        } else {
          const isTsExt = ext === '.ts' || ext === '.mts' || ext === '.cts';
          const isEsmSyntax = ext !== '.cjs' && (ext === '.mjs' || isTsExt || /\b(?:import|export)\b|\bawait\b/.test(code));
          if (!isEsmSyntax) {
            new Script(code, { filename: file });
            out.push({ file, ok: true });
          } else if (typeof nodeModule.stripTypeScriptTypes === 'function') {
            const stripped = nodeModule.stripTypeScriptTypes(code, { mode: 'strip' });
            if (!isTsExt && stripped !== code) {
              out.push({ file, ok: false, error: 'TypeScript syntax is not valid in JavaScript file' });
            } else {
              out.push({ file, ok: true });
            }
          } else {
            out.push({ file, ok: null, needsSubprocessCheck: true });
          }
        }
      } catch (err) {
        if (err?.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
          out.push({ file, ok: null, needsSubprocessCheck: true });
        } else {
          out.push({ file, ok: false, error: String(err?.message || err).slice(0, 160) });
        }
      }
    }
    return out;
  }
  if (type === 'auditFileBatch' || type === 'auditFilesBatch') {
    if (!lazyAuditFileItem) {
      const mod = await import('../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs');
      lazyAuditFileItem = mod.auditFileItem;
    }
    return items.map((item) => {
      try {
        return lazyAuditFileItem(item);
      } catch (err) {
        return {
          relPath: item?.relPath || '',
          ok: false,
          error: String(err?.message || err).slice(0, 180),
          findings: [],
        };
      }
    });
  }
  if (type === 'compressLogsBatch') {
    if (!lazyCompressLogsMod) {
      lazyCompressLogsMod = await import('./cpu-log-json-compressor.mjs');
    }
    return items.map((item) => {
      try {
        const text = resolveWorkerItemText(item, 'text');
        const mode = String(item?.mode || '').toLowerCase();
        if (mode === 'json' && lazyCompressLogsMod?.crushStructuredPayload) {
          return {
            id: item?.id ?? null,
            relPath: item?.relPath || '',
            ok: true,
            ...lazyCompressLogsMod.crushStructuredPayload(text, item?.opts || {}),
          };
        }
        return {
          id: item?.id ?? null,
          relPath: item?.relPath || '',
          ok: true,
          ...lazyCompressLogsMod.compressLogsDrain3(text, item?.opts || {}),
        };
      } catch (err) {
        return {
          id: item?.id ?? null,
          relPath: item?.relPath || '',
          ok: false,
          error: String(err?.message || err).slice(0, 180),
        };
      }
    });
  }
  if (type === 'foldCodeBatch') {
    if (!lazyFoldCodeMod) {
      lazyFoldCodeMod = await import('./cpu-ast-graph-compressor.mjs');
    }
    return items.map((item) => {
      try {
        const relPath = String(item?.relPath || '');
        const text = resolveWorkerItemText(item, item?.text !== undefined ? 'text' : 'sourceText');
        const ext = item?.ext || (relPath ? extname(relPath).toLowerCase() : '.mjs') || '.mjs';
        return {
          relPath,
          ...lazyFoldCodeMod.foldCodeWithKnapsack(text, {
            ext,
            ...(item?.opts || {}),
          }),
        };
      } catch (err) {
        return {
          relPath: item?.relPath || '',
          ok: false,
          error: String(err?.message || err).slice(0, 180),
        };
      }
    });
  }
  if (type === 'simhashIndexBatch') {
    if (!lazyGraphContractsMod) {
      lazyGraphContractsMod = await import('./cpu-graph-contracts.mjs');
    }
    return items.map((item) => {
      try {
        const relPath = String(item?.relPath || '');
        return {
          relPath,
          ok: true,
          hashes: lazyGraphContractsMod.computeFileSimHashes({
            relPath,
            ext: item?.ext || '',
            text: resolveWorkerItemText(item, 'text'),
            symbols: item?.symbols || null,
          }),
        };
      } catch (err) {
        return { relPath: item?.relPath || '', ok: false, hashes: [], error: String(err?.message || err).slice(0, 180) };
      }
    });
  }
  if (type === 'skimAstBatch') {
    if (!lazySbflHealerMod) {
      lazySbflHealerMod = await import('./cpu-sbfl-healer.mjs');
    }
    return items.map((item) => {
      try {
        return {
          relPath: String(item?.relPath || ''),
          ...lazySbflHealerMod.skimAstBranchesWithBraceBalance(
            resolveWorkerItemText(item, 'text'),
            String(item?.query || ''),
            item?.opts || {}
          ),
        };
      } catch (err) {
        return { relPath: item?.relPath || '', ok: false, error: String(err?.message || err).slice(0, 180) };
      }
    });
  }
  throw new Error(`Unknown CPU worker task type: ${type}`);
}

if (!isMainThread && parentPort) {
  parentPort.on('message', async (msg) => {
    const id = msg?.id;
    try {
      const result = await runBatchTaskLocally(msg?.type, msg?.payload?.items || []);
      parentPort.postMessage({ id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, error: String(err?.message || err) });
    }
  });
}

const WORKER_UNSAFE_FLAGS_WITH_VALUE = new Set([
  '--input-type',
  '-e',
  '--eval',
  '-p',
  '--print',
  '--max-old-space-size',
  '--max-semi-space-size',
  '--v8-pool-size',
  '--inspect-port',
  '--debug-port',
  '--title',
  '--use-largepages',
  '--trace-event-file-pattern',
  '--secure-heap',
  '--secure-heap-min',
  '--stack-trace-limit',
  '--tls-cipher-list',
  '--cpu-prof-dir',
  '--cpu-prof-name',
  '--cpu-prof-interval',
  '--heap-prof-dir',
  '--heap-prof-name',
  '--heap-prof-interval',
]);

const WORKER_UNSAFE_FLAG_PREFIXES = [
  '--input-type=',
  '--eval=',
  '--print=',
  '--max-old-space-size=',
  '--max-semi-space-size=',
  '--v8-pool-size=',
  '--inspect',
  '--debug-port=',
  '--prof',
  '--cpu-prof',
  '--heap-prof',
  '--expose-gc',
  '--title=',
  '--zero-fill-buffers',
  '--use-largepages=',
  '--trace-event-file-pattern=',
  '--node-snapshot',
  '--secure-heap',
  '--stack-trace-limit=',
  '--tls-cipher-list=',
];

export function getSafeWorkerExecArgv(rawExecArgv = process.execArgv) {
  const out = [];
  const src = Array.isArray(rawExecArgv) ? rawExecArgv : [];
  for (let i = 0; i < src.length; i++) {
    const a = String(src[i] || '');
    if (!a) continue;
    if (WORKER_UNSAFE_FLAGS_WITH_VALUE.has(a)) {
      if (i + 1 < src.length && !String(src[i + 1] || '').startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (WORKER_UNSAFE_FLAG_PREFIXES.some((prefix) => a === prefix || a.startsWith(prefix))) {
      continue;
    }
    out.push(a);
  }
  if (!out.includes('--no-warnings')) {
    out.push('--no-warnings');
  }
  return out;
}

const DEFAULT_WORKER_TASK_TIMEOUT_MS = 25_000;
const QUEUE_MAX_SKIPS_BEFORE_AGE = 4;
const QUEUE_AGING_MS = 500;

function createPoolShutdownError() {
  const err = new Error('CPU worker pool shut down');
  err.isPoolShutdown = true;
  return err;
}

export class CpuWorkerPool {
  constructor() {
    this.slots = [];
    this.pendingQueue = [];
    this.nextTaskId = 1;
    this.sweepTimer = null;
    this.shuttingDown = false;
    this.shutdownPromise = null;
    this.daemonMode = false;
    this.idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
    this.stats = {
      spawnedTotal: 0,
      batchesRun: 0,
      inlineFallbacks: 0,
      workerErrors: 0,
      workerTimeouts: 0,
      peakBusyWorkers: 0,
    };
  }

  clearSlotTimer(slot) {
    if (slot && slot.jobTimer) {
      clearTimeout(slot.jobTimer);
      slot.jobTimer = null;
    }
  }

  setDaemonMode(enabled, { idleTimeoutMs = DAEMON_IDLE_TIMEOUT_MS } = {}) {
    const nextEnabled = Boolean(enabled);
    const nextTimeout = nextEnabled
      ? clampInt(idleTimeoutMs, 100, 3_600_000, DAEMON_IDLE_TIMEOUT_MS)
      : DEFAULT_IDLE_TIMEOUT_MS;
    const changed = this.daemonMode !== nextEnabled || this.idleTimeoutMs !== nextTimeout;
    this.daemonMode = nextEnabled;
    this.idleTimeoutMs = nextTimeout;
    if (!nextEnabled && this.slots.length > 0) {
      const now = Date.now();
      for (let i = this.slots.length - 1; i >= 0; i--) {
        const slot = this.slots[i];
        if (!slot.busy && now - slot.lastUsedAt >= this.idleTimeoutMs) {
          this.removeSlot(slot);
        }
      }
    }
    if (changed && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.slots.length > 0 && !this.sweepTimer) {
      this.startSweeper();
    }
    return { daemonMode: this.daemonMode, idleTimeoutMs: this.idleTimeoutMs };
  }

  startSweeper() {
    if (this.sweepTimer || !isMainThread) return;
    const sweepMs = Math.min(SWEEP_INTERVAL_MS, Math.max(50, Math.floor(this.idleTimeoutMs / 2)));
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (let i = this.slots.length - 1; i >= 0; i--) {
        const slot = this.slots[i];
        if (!slot.busy && now - slot.lastUsedAt >= this.idleTimeoutMs) {
          this.removeSlot(slot);
        }
      }
      if (this.slots.length === 0 && this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    }, sweepMs);
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  attachBatchTermination(batchState, termPromise) {
    if (!batchState || !termPromise) return;
    if (!Array.isArray(batchState.extraTerminations)) {
      batchState.extraTerminations = [];
    }
    batchState.extraTerminations.push(termPromise);
    if (batchState.terminatePromise) {
      batchState.terminatePromise = Promise.allSettled([batchState.terminatePromise, termPromise]);
    }
  }

  removeSlot(slot) {
    this.clearSlotTimer(slot);
    const idx = this.slots.indexOf(slot);
    if (idx !== -1) this.slots.splice(idx, 1);
    try {
      slot.worker.unref();
    } catch {}
    return Promise.resolve().then(() => slot.worker.terminate()).catch(() => {});
  }

  spawnSlot() {
    const worker = new Worker(__filename, { execArgv: getSafeWorkerExecArgv() });
    // Critical: never keep short-lived CLI/hook processes alive when idle
    worker.unref();
    const slot = {
      worker,
      busy: false,
      currentJob: null,
      jobTimer: null,
      lastUsedAt: Date.now(),
    };
    worker.on('message', (msg) => {
      this.clearSlotTimer(slot);
      const job = slot.currentJob;
      slot.currentJob = null;
      slot.busy = false;
      slot.lastUsedAt = Date.now();
      // Drop ref immediately so process exits cleanly if no further task starts
      try {
        worker.unref();
      } catch {}
      if (job) {
        if (msg?.ok) {
          job.resolve(msg.result);
        } else {
          const failErr = new Error(msg?.error || 'CPU worker failure');
          job.reject(failErr);
          if (job.batchState) void this.cancelBatch(job.batchState, failErr);
        }
      }
      this.drainQueue();
    });
    worker.on('error', (err) => {
      this.clearSlotTimer(slot);
      this.stats.workerErrors += 1;
      const job = slot.currentJob;
      slot.currentJob = null;
      slot.busy = false;
      const termPromise = this.removeSlot(slot);
      if (job?.batchState) {
        this.attachBatchTermination(job.batchState, termPromise);
      }
      if (job) {
        job.reject(err);
        if (job.batchState) void this.cancelBatch(job.batchState, err);
      }
      this.drainQueue();
    });
    worker.on('exit', () => {
      this.clearSlotTimer(slot);
      const job = slot.currentJob;
      slot.currentJob = null;
      slot.busy = false;
      const idx = this.slots.indexOf(slot);
      if (idx !== -1) this.slots.splice(idx, 1);
      if (job) {
        const exitErr = new Error('CPU worker exited unexpectedly');
        job.reject(exitErr);
        if (job.batchState) void this.cancelBatch(job.batchState, exitErr);
      }
      this.drainQueue();
    });
    this.slots.push(slot);
    this.stats.spawnedTotal += 1;
    this.startSweeper();
    return slot;
  }

  acquireSlot(budget) {
    if (this.shuttingDown) {
      throw createPoolShutdownError();
    }
    const effectiveBudget = Math.max(1, Number(budget) || 1);
    const busyCount = this.slots.reduce((acc, s) => acc + (s.busy ? 1 : 0), 0);
    if (busyCount >= effectiveBudget) {
      return null;
    }
    for (const slot of this.slots) {
      if (!slot.busy) return slot;
    }
    if (this.slots.length < effectiveBudget) {
      return this.spawnSlot();
    }
    return null;
  }

  cancelBatch(batchState, err) {
    if (!batchState) return Promise.resolve();
    if (batchState.terminatePromise) return batchState.terminatePromise;
    batchState.cancelled = true;
    batchState.error = err || new Error('CPU worker batch cancelled');

    for (let i = this.pendingQueue.length - 1; i >= 0; i--) {
      const qJob = this.pendingQueue[i];
      if (qJob && qJob.batchState === batchState) {
        this.pendingQueue.splice(i, 1);
        qJob.reject(batchState.error);
      }
    }

    const termPromises = Array.isArray(batchState.extraTerminations)
      ? [...batchState.extraTerminations]
      : [];
    for (const slot of this.slots.slice()) {
      if (slot.currentJob && slot.currentJob.batchState === batchState) {
        const sJob = slot.currentJob;
        slot.currentJob = null;
        slot.busy = false;
        this.clearSlotTimer(slot);
        const idx = this.slots.indexOf(slot);
        if (idx !== -1) this.slots.splice(idx, 1);
        try {
          slot.worker.unref();
        } catch {}
        termPromises.push(Promise.resolve().then(() => slot.worker.terminate()).catch(() => {}));
        sJob.reject(batchState.error);
      }
    }

    batchState.terminatePromise = Promise.allSettled(termPromises);
    this.drainQueue();
    return batchState.terminatePromise;
  }

  dispatchToSlot(slot, job) {
    this.clearSlotTimer(slot);
    slot.busy = true;
    slot.currentJob = job;
    slot.lastUsedAt = Date.now();
    const busyCount = this.slots.filter((s) => s.busy).length;
    if (busyCount > this.stats.peakBusyWorkers) {
      this.stats.peakBusyWorkers = busyCount;
    }
    // Keep Node alive only while actively awaiting an in-flight worker batch
    try {
      slot.worker.ref();
    } catch {}
    const effectiveTimeoutMs = Math.max(25, Number(job.timeoutMs) || DEFAULT_WORKER_TASK_TIMEOUT_MS);
    slot.jobTimer = setTimeout(() => {
      slot.jobTimer = null;
      if (slot.currentJob !== job) return;
      slot.currentJob = null;
      slot.busy = false;
      this.stats.workerErrors += 1;
      this.stats.workerTimeouts += 1;
      const termPromise = this.removeSlot(slot);
      if (job.batchState) {
        this.attachBatchTermination(job.batchState, termPromise);
      }
      const timeoutErr = new Error(`CPU worker task timed out after ${effectiveTimeoutMs}ms (${job.type})`);
      timeoutErr.isWorkerTimeout = true;
      job.reject(timeoutErr);
      if (job.batchState) void this.cancelBatch(job.batchState, timeoutErr);
      this.drainQueue();
    }, effectiveTimeoutMs);
    if (typeof slot.jobTimer.unref === 'function') {
      slot.jobTimer.unref();
    }
    try {
      slot.worker.postMessage({ id: job.id, type: job.type, payload: job.payload });
    } catch (err) {
      this.clearSlotTimer(slot);
      slot.busy = false;
      slot.currentJob = null;
      try { slot.worker.unref(); } catch {}
      this.stats.workerErrors += 1;
      job.reject(err);
      if (job.batchState) void this.cancelBatch(job.batchState, err);
      this.drainQueue();
    }
  }

  drainQueue() {
    if (this.shuttingDown) {
      while (this.pendingQueue.length > 0) {
        const job = this.pendingQueue.shift();
        job?.reject(createPoolShutdownError());
      }
      return;
    }
    while (this.pendingQueue.length > 0) {
      if (this.shuttingDown) break;
      const now = Date.now();
      let dispatched = false;
      let i = 0;
      while (i < this.pendingQueue.length) {
        if (this.shuttingDown) return;
        const nextJob = this.pendingQueue[i];
        if (!nextJob) {
          this.pendingQueue.splice(i, 1);
          continue;
        }
        if (nextJob.batchState?.cancelled) {
          this.pendingQueue.splice(i, 1);
          nextJob.reject(nextJob.batchState.error || new Error('CPU worker batch cancelled'));
          continue;
        }
        const budget = nextJob.budget > 0 ? nextJob.budget : resolveCpuThreadBudget();
        let slot = null;
        try {
          slot = this.acquireSlot(budget);
        } catch (err) {
          this.pendingQueue.splice(i, 1);
          this.stats.workerErrors += 1;
          nextJob.reject(err);
          if (nextJob.batchState) void this.cancelBatch(nextJob.batchState, err);
          continue;
        }
        if (slot) {
          for (let k = 0; k < i; k++) {
            const skippedJob = this.pendingQueue[k];
            if (skippedJob) skippedJob.skips = (skippedJob.skips || 0) + 1;
          }
          this.pendingQueue.splice(i, 1);
          this.dispatchToSlot(slot, nextJob);
          dispatched = true;
          break;
        }
        const waitedMs = now - (Number(nextJob.enqueuedAt) || now);
        if ((nextJob.skips || 0) >= QUEUE_MAX_SKIPS_BEFORE_AGE || waitedMs >= QUEUE_AGING_MS) {
          break;
        }
        i += 1;
      }
      if (!dispatched) break;
    }
  }

  submit(type, items, budget, timeoutMs = DEFAULT_WORKER_TASK_TIMEOUT_MS, batchState = null) {
    if (this.shuttingDown) {
      return Promise.reject(createPoolShutdownError());
    }
    if (batchState?.cancelled) {
      return Promise.reject(batchState.error || new Error('CPU worker batch cancelled'));
    }
    return new Promise((resolve, reject) => {
      if (this.shuttingDown) {
        reject(createPoolShutdownError());
        return;
      }
      const effectiveBudget = budget > 0 ? budget : resolveCpuThreadBudget();
      const now = Date.now();
      const job = {
        id: this.nextTaskId++,
        type,
        payload: { items },
        budget: effectiveBudget,
        timeoutMs,
        batchState,
        enqueuedAt: now,
        skips: 0,
        resolve,
        reject,
      };
      let mustQueue = false;
      for (const qJob of this.pendingQueue) {
        if (!qJob || qJob.batchState?.cancelled) continue;
        const qBudget = qJob.budget > 0 ? qJob.budget : resolveCpuThreadBudget();
        const qAge = now - (Number(qJob.enqueuedAt) || now);
        if (
          qBudget >= effectiveBudget ||
          (qJob.skips || 0) >= QUEUE_MAX_SKIPS_BEFORE_AGE ||
          qAge >= QUEUE_AGING_MS
        ) {
          mustQueue = true;
          break;
        }
      }
      if (mustQueue) {
        this.pendingQueue.push(job);
        this.drainQueue();
        return;
      }
      let slot = null;
      try {
        slot = this.acquireSlot(effectiveBudget);
      } catch (err) {
        this.stats.workerErrors += 1;
        reject(err);
        return;
      }
      if (slot) {
        for (const qJob of this.pendingQueue) {
          if (qJob && !qJob.batchState?.cancelled) {
            qJob.skips = (qJob.skips || 0) + 1;
          }
        }
        this.dispatchToSlot(slot, job);
      } else {
        this.pendingQueue.push(job);
      }
    });
  }

  getStats() {
    const busyWorkers = this.slots.filter((s) => s.busy).length;
    const rawSlots = this.slots.map((s) => ({
      busy: Boolean(s.busy),
      op: s.busy ? String(s.currentJob?.type || '') : '',
    }));
    return {
      activeWorkers: this.slots.length,
      busyWorkers,
      idleWorkers: this.slots.length - busyWorkers,
      queuedJobs: this.pendingQueue.length,
      daemonMode: this.daemonMode,
      idleTimeoutMs: this.idleTimeoutMs,
      rawSlots,
      ...this.stats,
    };
  }

  shutdown() {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shuttingDown = true;
    const run = (async () => {
      try {
        if (this.sweepTimer) {
          clearInterval(this.sweepTimer);
          this.sweepTimer = null;
        }
        while (this.pendingQueue.length > 0) {
          const job = this.pendingQueue.shift();
          job?.reject(createPoolShutdownError());
        }
        const toClose = [...this.slots];
        this.slots = [];
        await Promise.all(
          toClose.map(async (slot) => {
            this.clearSlotTimer(slot);
            const activeJob = slot.currentJob;
            slot.currentJob = null;
            slot.busy = false;
            try {
              slot.worker.unref();
            } catch {}
            const termPromise = Promise.resolve()
              .then(() => slot.worker.terminate())
              .catch(() => {});
            if (activeJob?.batchState) {
              this.attachBatchTermination(activeJob.batchState, termPromise);
            }
            await termPromise;
            if (activeJob) {
              activeJob.reject(createPoolShutdownError());
            }
          })
        );
      } finally {
        while (this.pendingQueue.length > 0) {
          const job = this.pendingQueue.shift();
          job?.reject(createPoolShutdownError());
        }
        this.shuttingDown = false;
        if (this.shutdownPromise === run) {
          this.shutdownPromise = null;
        }
      }
    })();
    this.shutdownPromise = run;
    return run;
  }
}

const poolSingleton = isMainThread ? new CpuWorkerPool() : null;

let _perCoreCpuPrev = { ts: 0, times: null, perCorePct: [] };

/**
 * Computes real per-logical-thread CPU utilization (0..100%) from os.cpus() deltas.
 * Guards against division-by-zero and short <80ms windows when multiple clients poll simultaneously.
 * @param {{ minWindowMs?: number, now?: number, cpusProvider?: Function }} [opts={}]
 * @returns {number[]}
 */
export function samplePerCoreCpuUsage({
  minWindowMs = 80,
  now = Date.now(),
  cpusProvider = os.cpus,
} = {}) {
  const cpus = (typeof cpusProvider === 'function' ? cpusProvider() : null) || [];
  if (!Array.isArray(cpus) || cpus.length === 0) return [];
  const safeMinWin = Math.max(0, Number(minWindowMs) || 0);
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const extractTimes = (c) => {
    const t = c?.times || {};
    return {
      user: Math.max(0, Number(t.user) || 0),
      nice: Math.max(0, Number(t.nice) || 0),
      sys: Math.max(0, Number(t.sys) || 0),
      irq: Math.max(0, Number(t.irq) || 0),
      idle: Math.max(0, Number(t.idle) || 0),
    };
  };
  const currentTimes = cpus.map(extractTimes);

  if (!_perCoreCpuPrev.times || _perCoreCpuPrev.times.length !== currentTimes.length) {
    _perCoreCpuPrev = {
      ts: safeNow,
      times: currentTimes,
      perCorePct: currentTimes.map(() => 0),
    };
    return _perCoreCpuPrev.perCorePct.slice();
  }

  const deltaMs = safeNow - _perCoreCpuPrev.ts;
  if (deltaMs < 0) {
    // Re-baseline after backward wall-clock steps (NTP/VM resume) so sampling never freezes on stale values
    _perCoreCpuPrev = {
      ts: safeNow,
      times: currentTimes,
      perCorePct: currentTimes.map(() => 0),
    };
    return _perCoreCpuPrev.perCorePct.slice();
  }

  if (safeMinWin > 0 && deltaMs < safeMinWin) {
    return _perCoreCpuPrev.perCorePct.slice();
  }

  const nextPct = currentTimes.map((cur, i) => {
    const prev = _perCoreCpuPrev.times[i];
    const dUser = Math.max(0, cur.user - prev.user);
    const dNice = Math.max(0, cur.nice - prev.nice);
    const dSys = Math.max(0, cur.sys - prev.sys);
    const dIrq = Math.max(0, cur.irq - prev.irq);
    const dIdle = Math.max(0, cur.idle - prev.idle);
    const busy = dUser + dNice + dSys + dIrq;
    const total = busy + dIdle;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((busy / total) * 100)));
  });

  _perCoreCpuPrev = {
    ts: safeNow,
    times: currentTimes,
    perCorePct: nextPct,
  };
  return nextPct.slice();
}

export function _resetCpuUsageSamplerForTest() {
  _perCoreCpuPrev = { ts: 0, times: null, perCorePct: [] };
}

function buildWorkerSlotsSnapshot(rawSlots, effectiveMaxThreads, liveActivity = null) {
  const maxSlots = Math.max(1, Math.min(64, Math.round(Number(effectiveMaxThreads) || resolveCpuThreadBudget())));
  const local = Array.isArray(rawSlots) ? rawSlots : [];
  const slots = Array.from({ length: maxSlots }, (_, idx) => {
    const item = local[idx];
    if (!item) return { idx, state: 'off', op: '' };
    return {
      idx,
      state: item.busy ? 'busy' : 'warm',
      op: item.busy ? String(item.op || '') : '',
    };
  });

  // Sync cross-process worker activity (e.g. MCP daemon workers observed by sidecar panel)
  if (liveActivity && typeof liveActivity === 'object') {
    const remoteActive = Math.min(maxSlots, Math.max(0, Math.round(Number(liveActivity.activeThreads) || 0)));
    const activeJobs = Array.isArray(liveActivity.activeJobs) ? liveActivity.activeJobs : [];
    const jobOps = [];
    for (const job of activeJobs) {
      const op = String(job?.op || liveActivity.currentOp || '');
      const count = Math.max(1, Math.min(maxSlots, Math.round(Number(job?.workers) || 1)));
      for (let k = 0; k < count && jobOps.length < maxSlots; k++) {
        jobOps.push(op);
      }
    }
    let currentBusy = 0;
    for (const s of slots) {
      if (s.state === 'busy') currentBusy += 1;
    }
    if (remoteActive > currentBusy) {
      let opCursor = 0;
      const nextOp = () => {
        const op = jobOps[opCursor] || String(liveActivity.currentOp || '');
        opCursor += 1;
        return op;
      };
      // Promote warm slots first, then off slots
      for (const targetState of ['warm', 'off']) {
        for (const s of slots) {
          if (currentBusy >= remoteActive) break;
          if (s.state === targetState) {
            s.state = 'busy';
            s.op = nextOp();
            currentBusy += 1;
          }
        }
      }
    }
  }
  return slots;
}

export function getCpuPoolStats(opts = {}) {
  const base = poolSingleton
    ? poolSingleton.getStats()
    : {
        activeWorkers: 0,
        busyWorkers: 0,
        idleWorkers: 0,
        queuedJobs: 0,
        daemonMode: false,
        idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
        rawSlots: [],
      };
  const { rawSlots, ...rest } = base;
  const effectiveMaxThreads = opts?.effectiveMaxThreads || resolveCpuThreadBudget();
  const liveActivity = opts?.liveActivity !== undefined ? opts.liveActivity : getCpuLiveActivity();
  const workerSlots = buildWorkerSlotsSnapshot(rawSlots, effectiveMaxThreads, liveActivity);
  return {
    ...rest,
    workerSlots,
  };
}

/**
 * Toggles warm daemon mode for long-lived MCP daemon processes while preserving short 15s idle timeout for CLI/hooks/tests.
 * @param {boolean} enabled
 * @param {{ idleTimeoutMs?: number }} [opts={}]
 */
export function setCpuPoolDaemonMode(enabled, opts = {}) {
  if (!poolSingleton) {
    return { daemonMode: false, idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS };
  }
  return poolSingleton.setDaemonMode(enabled, opts);
}

let _shutdownPromise = null;

export function shutdownCpuPool() {
  if (_shutdownPromise) {
    return _shutdownPromise;
  }
  if (!poolSingleton) {
    return Promise.resolve();
  }
  const run = poolSingleton.shutdown().finally(() => {
    if (_shutdownPromise === run) {
      _shutdownPromise = null;
    }
  });
  _shutdownPromise = run;
  return run;
}

function isProcessAliveSafe(pid) {
  return isPidAlive(pid, { treatSelfAsAlive: true });
}

function defaultCpuLiveState() {
  return createBaseLiveActivityState({
    lastDetailEn: '',
    lastWorkers: 0,
    lastItems: 0,
  });
}

function describeCpuBatchDetailRu(type, count = 0) {
  const n = Math.max(0, Number(count) || 0);
  const suffix = n > 0 ? ` (${n} ф.)` : '';
  if (type === 'parseMetadataBatch') return `Разбор AST и триграмм${suffix}`;
  if (type === 'chunkVectorsBatch') return `Нарезка чанков векторов${suffix}`;
  if (type === 'syntaxCheckBatch') return `Проверка синтаксиса${suffix}`;
  if (type === 'auditFilesBatch' || type === 'auditFileBatch') return `Стресс-аудит кода${suffix}`;
  if (type === 'compressLogsBatch') return `Сжатие логов и JSON (Drain3)${suffix}`;
  if (type === 'foldCodeBatch') return `AST-свертка кода (Knapsack)${suffix}`;
  if (type === 'simhashIndexBatch') return `Индексация SimHash дублей${suffix}`;
  if (type === 'skimAstBatch') return `Скимминг AST-ветвей${suffix}`;
  return `Пакетная задача CPU${suffix}`;
}

function describeCpuBatchDetailEn(type, count = 0) {
  const n = Math.max(0, Number(count) || 0);
  const suffix = n > 0 ? ` (${n} f.)` : '';
  if (type === 'parseMetadataBatch') return `Parsing AST & trigrams${suffix}`;
  if (type === 'chunkVectorsBatch') return `Chunking vector slices${suffix}`;
  if (type === 'syntaxCheckBatch') return `Syntax verification${suffix}`;
  if (type === 'auditFilesBatch' || type === 'auditFileBatch') return `Code stress audit${suffix}`;
  if (type === 'compressLogsBatch') return `Compressing logs & JSON (Drain3)${suffix}`;
  if (type === 'foldCodeBatch') return `AST code folding (Knapsack)${suffix}`;
  if (type === 'simhashIndexBatch') return `Indexing SimHash duplicates${suffix}`;
  if (type === 'skimAstBatch') return `Skimming AST branches${suffix}`;
  return `CPU batch task${suffix}`;
}

export function beginCpuLiveWork({
  op = 'worker_batch',
  workers = 1,
  items = 0,
  detail = '',
  detailEn = '',
  activityFile = '',
} = {}) {
  const now = Date.now();
  const jobId = `${process.pid}-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const targetFile = activityFile || getCpuLiveActivityFile();
  const targetDir = dirname(targetFile);
  try {
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    updateJsonAtomicSync(targetFile, defaultCpuLiveState, (cur) => {
      const base = cur && typeof cur === 'object' ? cur : defaultCpuLiveState();
      const freshJobs = (Array.isArray(base.inFlight) ? base.inFlight : []).filter(
        (j) => j && j.id && (now - Number(j.startedAt || 0) < 90_000) && isProcessAliveSafe(j.pid)
      );
      freshJobs.push({
        id: jobId,
        pid: process.pid,
        op: String(op || 'worker_batch'),
        workers: clampInt(workers, 1, 64, 1),
        items: Math.max(0, Number(items) || 0),
        detail: String(detail || '').slice(0, 96),
        detailEn: String(detailEn || '').slice(0, 96),
        startedAt: now,
      });
      return {
        ...base,
        opSeq: Number(base.opSeq || 0) + 1,
        inFlight: freshJobs.slice(-12),
      };
    });
  } catch {}
  return { jobId, startedAt: now };
}

export function endCpuLiveWork(
  jobId,
  { op = '', workers = 0, items = 0, detail = '', detailEn = '', latencyMs = 0, activityFile = '' } = {}
) {
  const now = Date.now();
  const targetFile = activityFile || getCpuLiveActivityFile();
  const targetDir = dirname(targetFile);
  try {
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    updateJsonAtomicSync(targetFile, defaultCpuLiveState, (cur) => {
      const base = cur && typeof cur === 'object' ? cur : defaultCpuLiveState();
      const prevJobs = Array.isArray(base.inFlight) ? base.inFlight : [];
      const finishedJob = prevJobs.find((j) => j && j.id === jobId) || null;
      const remaining = prevJobs.filter(
        (j) => j && j.id !== jobId && (now - Number(j.startedAt || 0) < 90_000) && isProcessAliveSafe(j.pid)
      );
      const elapsed = latencyMs > 0
        ? Number(Number(latencyMs).toFixed(2))
        : (finishedJob?.startedAt ? Math.max(1, now - Number(finishedJob.startedAt)) : 0);
      return {
        ...base,
        opSeq: Number(base.opSeq || 0) + 1,
        inFlight: remaining,
        lastCompletedAt: now,
        lastOp: String(op || finishedJob?.op || base.lastOp || ''),
        lastDetail: String(detail || finishedJob?.detail || base.lastDetail || '').slice(0, 96),
        lastDetailEn: String(detailEn || finishedJob?.detailEn || base.lastDetailEn || '').slice(0, 96),
        lastWorkers: clampInt(workers || finishedJob?.workers || base.lastWorkers || 1, 1, 64, 1),
        lastItems: Math.max(0, Number(items || finishedJob?.items || base.lastItems || 0)),
        lastLatencyMs: elapsed,
      };
    });
  } catch {}
}

export function recordCpuInstantWork({
  op = 'cross_rerank',
  workers = 1,
  items = 0,
  detail = '',
  detailEn = '',
  latencyMs = 0,
  activityFile = '',
} = {}) {
  const now = Date.now();
  const targetFile = activityFile || getCpuLiveActivityFile();
  const targetDir = dirname(targetFile);
  try {
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    updateJsonAtomicSync(targetFile, defaultCpuLiveState, (cur) => {
      const base = cur && typeof cur === 'object' ? cur : defaultCpuLiveState();
      const freshJobs = (Array.isArray(base.inFlight) ? base.inFlight : []).filter(
        (j) => j && j.id && (now - Number(j.startedAt || 0) < 90_000) && isProcessAliveSafe(j.pid)
      );
      return {
        ...base,
        opSeq: Number(base.opSeq || 0) + 1,
        inFlight: freshJobs,
        lastCompletedAt: now,
        lastOp: String(op || 'cross_rerank'),
        lastDetail: String(detail || '').slice(0, 96),
        lastDetailEn: String(detailEn || '').slice(0, 96),
        lastWorkers: clampInt(workers, 1, 64, 1),
        lastItems: Math.max(0, Number(items) || 0),
        lastLatencyMs: Math.max(0, Number(Number(latencyMs || 0).toFixed(2)) || 0),
      };
    });
  } catch {}
}

export function getCpuLiveActivity({
  now = Date.now(),
  afterglowMs = 2800,
  activityFile = '',
} = {}) {
  const targetFile = activityFile || getCpuLiveActivityFile();
  const localBusy = poolSingleton ? Number(poolSingleton.getStats().busyWorkers || 0) : 0;
  try {
    if (!existsSync(targetFile)) {
      return {
        inFlightCount: localBusy > 0 ? 1 : 0,
        activeThreads: localBusy,
        recentThreads: localBusy,
        activeJobs: [],
        isWorking: localBusy > 0,
        isAfterglow: false,
        afterglowRatio: localBusy > 0 ? 1 : 0,
        opSeq: 0,
        currentOp: '',
        currentDetail: '',
        currentDetailEn: '',
        currentItems: 0,
        lastCompletedAt: null,
        msSinceLast: null,
        lastLatencyMs: 0,
      };
    }
    const raw = safeReadJsonSync(targetFile, defaultCpuLiveState, { selfHeal: false }) || defaultCpuLiveState();
    const activeJobs = (Array.isArray(raw.inFlight) ? raw.inFlight : []).filter(
      (j) => j && j.id && (now - Number(j.startedAt || 0) < 90_000) && isProcessAliveSafe(j.pid)
    );
    const jobThreads = activeJobs.reduce((acc, j) => acc + Math.max(1, Number(j.workers || 1)), 0);
    const activeThreads = Math.min(64, Math.max(localBusy, jobThreads));
    const lastCompletedAt = Number(raw.lastCompletedAt || 0);
    const msSinceLast = lastCompletedAt > 0 ? Math.max(0, now - lastCompletedAt) : null;
    const isWorking = activeJobs.length > 0 || localBusy > 0;
    const parsedAfterglowMs = Number(afterglowMs);
    const safeAfterglowMs = Number.isFinite(parsedAfterglowMs) && parsedAfterglowMs > 0 ? parsedAfterglowMs : 0;
    const isAfterglow = !isWorking && safeAfterglowMs > 0 && msSinceLast !== null && msSinceLast <= safeAfterglowMs;
    const afterglowRatio = isWorking
      ? 1
      : (isAfterglow ? Number(Math.max(0, 1 - msSinceLast / safeAfterglowMs).toFixed(3)) : 0);
    const headJob = activeJobs[activeJobs.length - 1] || null;
    const recentThreads = isWorking
      ? Math.max(1, activeThreads)
      : (isAfterglow ? Math.max(1, Number(raw.lastWorkers || 1)) : 0);
    return {
      inFlightCount: activeJobs.length,
      activeThreads,
      recentThreads,
      activeJobs,
      isWorking,
      isAfterglow,
      afterglowRatio,
      opSeq: Number(raw.opSeq || 0),
      currentOp: headJob?.op || raw.lastOp || '',
      currentDetail: headJob?.detail || raw.lastDetail || '',
      currentDetailEn: headJob?.detailEn || raw.lastDetailEn || headJob?.detail || raw.lastDetail || '',
      currentItems: headJob ? Number(headJob.items || 0) : Number(raw.lastItems || 0),
      lastCompletedAt: lastCompletedAt || null,
      msSinceLast,
      lastLatencyMs: Number(raw.lastLatencyMs || 0),
    };
  } catch {
    return {
      inFlightCount: 0,
      activeThreads: localBusy,
      recentThreads: localBusy,
      activeJobs: [],
      isWorking: localBusy > 0,
      isAfterglow: false,
      afterglowRatio: localBusy > 0 ? 1 : 0,
      opSeq: 0,
      currentOp: '',
      currentDetail: '',
      currentDetailEn: '',
      currentItems: 0,
      lastCompletedAt: null,
      msSinceLast: null,
      lastLatencyMs: 0,
    };
  }
}

/**
 * Estimates relative processing weight of a worker item without decoding SharedArrayBuffer payloads.
 * @param {object} item
 * @returns {number}
 */
export function estimateWorkerItemWeight(item) {
  if (!item || typeof item !== 'object') return 1;
  if (Number.isInteger(item.byteLength) && item.byteLength > 0) return item.byteLength;
  if (typeof item.text === 'string') return Math.max(1, item.text.length);
  if (typeof item.code === 'string') return Math.max(1, item.code.length);
  if (typeof item.sourceText === 'string') return Math.max(1, item.sourceText.length);
  if ((item.sab instanceof SharedArrayBuffer || item.sab instanceof ArrayBuffer) && item.sab.byteLength > 0) {
    return item.sab.byteLength;
  }
  return 1;
}

/**
 * Distributes batch items across worker buckets using Longest Processing Time first (LPT)
 * while tracking original item indices so exact input ordering is restored upon completion.
 * @param {Array<object>} [items=[]]
 * @param {number} [bucketCount=2]
 * @returns {Array<{ items: Array<object>, origIndices: Array<number>, totalWeight: number }>}
 */
export function partitionItemsLpt(items = [], bucketCount = 2) {
  const n = Array.isArray(items) ? items.length : 0;
  if (n === 0) return [];
  const k = Math.max(1, Math.min(n, Math.round(Number(bucketCount) || 1)));
  const weights = new Float64Array(n);
  const sortedIndices = new Array(n);
  for (let i = 0; i < n; i++) {
    weights[i] = estimateWorkerItemWeight(items[i]);
    sortedIndices[i] = i;
  }
  sortedIndices.sort((a, b) => (weights[b] - weights[a]) || (a - b));

  const buckets = Array.from({ length: k }, () => ({
    items: [],
    origIndices: [],
    totalWeight: 0,
  }));

  for (let s = 0; s < n; s++) {
    const origIdx = sortedIndices[s];
    let minIdx = 0;
    let minWeight = buckets[0].totalWeight;
    for (let b = 1; b < k; b++) {
      if (buckets[b].totalWeight < minWeight) {
        minWeight = buckets[b].totalWeight;
        minIdx = b;
      }
    }
    buckets[minIdx].items.push(items[origIdx]);
    buckets[minIdx].origIndices.push(origIdx);
    buckets[minIdx].totalWeight += weights[origIdx];
  }

  return buckets.filter((b) => b.items.length > 0);
}

/**
 * Resolves per-batch worker thread ceiling: caps CPU/L3-bound AST/chunking batches at `physicalCores`
 * (avoiding SMT cache/CCD thrashing on Zen 4), uses full `rawBudget` for I/O/syntax/audit batches,
 * and honors explicit `maxWorkers > 0`.
 * @param {string} type
 * @param {{ rawBudget?: number, physicalCores?: number, maxWorkers?: number, cpusOverride?: Array<object>|null }} [opts={}]
 * @returns {number}
 */
export function resolveCpuBatchBudget(
  type,
  { rawBudget = 0, physicalCores = 0, maxWorkers = 0, cpusOverride = null } = {}
) {
  const baseBudget = rawBudget > 0 ? Math.max(1, Math.round(rawBudget)) : resolveCpuThreadBudget();
  if (maxWorkers > 0) {
    return Math.max(1, Math.min(baseBudget, Math.round(maxWorkers)));
  }
  if (CPU_L3_BOUND_BATCH_TYPES.has(type)) {
    let phys = Number(physicalCores) > 0 ? Math.round(Number(physicalCores)) : 0;
    if (phys <= 0) {
      const cpus = Array.isArray(cpusOverride) && cpusOverride.length > 0 ? cpusOverride : (os.cpus() || []);
      const logical = Math.max(1, cpus.length || 4);
      phys = resolveCpuTopology(cpus[0]?.model || '', logical).physicalCores;
    }
    return Math.max(1, Math.min(baseBudget, phys));
  }
  return baseBudget;
}

/**
 * Executes a batch across the shared node:worker_threads pool, falling back inline for small batches.
 * @param {'parseMetadataBatch'|'chunkVectorsBatch'|'syntaxCheckBatch'} type
 * @param {Array<object>} items
 * @param {{ minItemsForWorkers?: number, maxWorkers?: number, skipTelemetry?: boolean, timeoutMs?: number, fallbackInlineOnError?: boolean, cpusOverride?: Array<object>|null }} [options={}]
 */
export async function runCpuBatch(
  type,
  items = [],
  {
    minItemsForWorkers = 25,
    maxWorkers = 0,
    skipTelemetry = false,
    timeoutMs = DEFAULT_WORKER_TASK_TIMEOUT_MS,
    fallbackInlineOnError = true,
    cpusOverride = null,
  } = {}
) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const t0 = performance.now();
  const cfg = loadCpuConfig();
  const rawBudget = Array.isArray(cpusOverride) && cpusOverride.length > 0
    ? (!cfg.cpuMulticoreEnabled ? 1 : Math.max(1, Math.min(cfg.cpuMaxThreads, Math.max(2, cpusOverride.length - 4))))
    : resolveCpuThreadBudget(cfg);
  const budget = resolveCpuBatchBudget(type, { rawBudget, maxWorkers, cpusOverride });
  const detailRu = describeCpuBatchDetailRu(type, items.length);
  const detailEn = describeCpuBatchDetailEn(type, items.length);
  const zeroCopyCount = items.reduce(
    (acc, item) => acc + (item && (item.sab instanceof SharedArrayBuffer || item.sab instanceof ArrayBuffer) ? 1 : 0),
    0
  );

  if (!isMainThread || !poolSingleton || !cfg.cpuMulticoreEnabled || budget <= 1 || items.length < minItemsForWorkers) {
    if (poolSingleton) poolSingleton.stats.inlineFallbacks += 1;
    const res = await runBatchTaskLocally(type, items);
    if (!skipTelemetry && (items.length >= 10 || zeroCopyCount > 0)) {
      const elapsedInline = Number((performance.now() - t0).toFixed(2));
      recordCpuTelemetryPatch((cur) => ({
        ...cur,
        ...(zeroCopyCount > 0 ? { zeroCopyTasks: (cur.zeroCopyTasks || 0) + zeroCopyCount } : {}),
        ...(items.length >= 10
          ? {
              lastBatchMs: elapsedInline,
              lastBatchType: `${type}:inline`,
            }
          : {}),
        lastAt: new Date().toISOString(),
      }));
      if (items.length >= 10) {
        recordCpuInstantWork({
          op: `${type}:inline`,
          workers: 1,
          items: items.length,
          detail: detailRu,
          detailEn,
          latencyMs: elapsedInline,
        });
      }
    }
    return res;
  }

  const targetBuckets = Math.max(2, Math.min(budget, Math.ceil(items.length / 4), items.length));
  const lptBuckets = partitionItemsLpt(items, targetBuckets);
  const workerCount = lptBuckets.length;

  const liveTicket = !skipTelemetry
    ? beginCpuLiveWork({ op: type, workers: workerCount, items: items.length, detail: detailRu, detailEn })
    : null;
  const batchState = { cancelled: false, error: null, terminatePromise: null, extraTerminations: [] };
  let elapsedMs = 0;
  try {
    poolSingleton.stats.batchesRun += 1;
    const partResults = await Promise.all(
      lptBuckets.map((bucket) => poolSingleton.submit(type, bucket.items, budget, timeoutMs, batchState))
    );
    const ordered = new Array(items.length);
    for (let bIdx = 0; bIdx < lptBuckets.length; bIdx++) {
      const chunkRes = partResults[bIdx];
      const origIndices = lptBuckets[bIdx].origIndices;
      if (!Array.isArray(chunkRes) || chunkRes.length !== origIndices.length) {
        throw new Error(`CPU worker batch length mismatch (${chunkRes?.length ?? 'non-array'} !== ${origIndices.length})`);
      }
      for (let j = 0; j < origIndices.length; j++) {
        ordered[origIndices[j]] = chunkRes[j];
      }
    }
    elapsedMs = Number((performance.now() - t0).toFixed(2));
    if (!skipTelemetry) {
      recordCpuTelemetryPatch((cur) => ({
        ...cur,
        workerBatches: (cur.workerBatches || 0) + 1,
        workerItemsProcessed: (cur.workerItemsProcessed || 0) + items.length,
        zeroCopyTasks: (cur.zeroCopyTasks || 0) + zeroCopyCount,
        peakWorkersUsed: Math.max(cur.peakWorkersUsed || 0, workerCount),
        lastBatchMs: elapsedMs,
        lastBatchType: type,
        lastAt: new Date().toISOString(),
      }));
    }
    return ordered;
  } catch (err) {
    await poolSingleton.cancelBatch(batchState, err);
    if (
      err?.isWorkerTimeout ||
      err?.isPoolShutdown ||
      /timed out|pool shut down/i.test(err?.message || '') ||
      fallbackInlineOnError === false
    ) {
      throw err;
    }
    poolSingleton.stats.inlineFallbacks += 1;
    const fallbackRes = await runBatchTaskLocally(type, items);
    if (!skipTelemetry && zeroCopyCount > 0) {
      recordCpuTelemetryPatch((cur) => ({
        ...cur,
        zeroCopyTasks: (cur.zeroCopyTasks || 0) + zeroCopyCount,
        lastAt: new Date().toISOString(),
      }));
    }
    return fallbackRes;
  } finally {
    if (liveTicket) {
      const finalMs = elapsedMs > 0 ? elapsedMs : Number((performance.now() - t0).toFixed(2));
      endCpuLiveWork(liveTicket.jobId, {
        op: type,
        workers: workerCount,
        items: items.length,
        detail: detailRu,
        detailEn,
        latencyMs: finalMs,
      });
    }
  }
}

export function getCpuStatusSnapshot(stateOverride = {}, extraStats = {}) {
  const cfg = loadCpuConfig(stateOverride);
  const cpus = os.cpus() || [];
  const logicalCores = Math.max(1, cpus.length);
  const cpuModel = String(cpus[0]?.model || 'Unknown CPU').trim();
  const { physicalCores, smtEnabled } = resolveCpuTopology(cpuModel, logicalCores);
  const effectiveMaxThreads = resolveCpuThreadBudget(cfg);
  const liveActivity = getCpuLiveActivity();
  const perCorePct = samplePerCoreCpuUsage();
  return {
    config: cfg,
    hardware: {
      model: cpuModel,
      logicalCores,
      physicalCores,
      smtEnabled,
      effectiveMaxThreads,
      perCorePct,
      vramUsedMb: 0,
    },
    pool: getCpuPoolStats({ effectiveMaxThreads, liveActivity }),
    telemetry: readCpuTelemetry(),
    liveActivity,
    ...extraStats,
  };
}
