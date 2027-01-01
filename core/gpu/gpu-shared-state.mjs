/**
 * @file gpu-shared-state.mjs
 * @description Shared GPU config, runtime caches/state bag, preemption, live telemetry, and Ollama HTTP client.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeMaxVramCapMb, probeAnyGpu } from '../hardware-profiler.mjs';
import { createBaseLiveActivityState, isPidAlive, resolveTunnelCacheDir } from '../cache-dir.mjs';
import { safeReadJsonSync, updateJsonAtomicSync } from '../safe-json.mjs';
import { normalizeLang } from '../i18n.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const PLUGIN_ROOT = join(__dirname, '..', '..');

export const getGpuCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
export const getGpuTelemetryFile = () => join(getGpuCacheDir(), 'gpu-telemetry.json');
export const getGpuLiveActivityFile = () => join(getGpuCacheDir(), 'gpu-live-activity.json');
export const getGpuPullStatusFile = () => join(getGpuCacheDir(), 'gpu-pull-status.json');
export const getOllamaInstallStatusFile = () => join(getGpuCacheDir(), 'ollama-install-status.json');
export const getGpuDistillCacheFile = () => join(getGpuCacheDir(), 'gpu-distill-cache.json');

/** @deprecated Use getGpuCacheDir() for dynamic TUNNEL_CACHE_DIR support. */
export const CACHE_DIR = resolveTunnelCacheDir(PLUGIN_ROOT);

const STATE_FILE = join(PLUGIN_ROOT, 'router-state.json');

const GPU_TELEMETRY_FILE = join(CACHE_DIR, 'gpu-telemetry.json');

const GPU_LIVE_ACTIVITY_FILE = join(CACHE_DIR, 'gpu-live-activity.json');

/** @deprecated Use getGpuPullStatusFile() for dynamic TUNNEL_CACHE_DIR support. */
export const GPU_PULL_STATUS_FILE = join(CACHE_DIR, 'gpu-pull-status.json');

/** @deprecated Use getOllamaInstallStatusFile() for dynamic TUNNEL_CACHE_DIR support. */
export const OLLAMA_INSTALL_STATUS_FILE = join(CACHE_DIR, 'ollama-install-status.json');

/** @deprecated Use getGpuDistillCacheFile() for dynamic TUNNEL_CACHE_DIR support. */
export const GPU_DISTILL_CACHE_FILE = join(CACHE_DIR, 'gpu-distill-cache.json');

export const DEFAULT_GPU_CONFIG = {
  gpuEnabled: false,
  gpuEndpoint: 'http://127.0.0.1:11434',
  gpuMaxVramMb: 12288,
  gpuChatModel: 'gemma4:12b',
  gpuEmbedModel: 'qwen3-embedding:0.6b',
  gpuEmbedDim: 512,
  gpuKeepAlive: '15m',
  gpuEmbedKeepAlive: '90m',
  gpuContextTokens: 12288,
  gpuKvCacheType: 'auto',
  gpuModelsDir: '',
  gpuOllamaDir: '',
  gpuPreferHfMirror: false,
  gpuAutoStart: true,
  gpuAutoDistillLogs: true,
  gpuSemanticSearch: true,
  gpuShowPreTaskAdvice: true,
  gpuUnloadOnExit: true,
  gpuPostEditCritic: true,
  gpuWarmHostRamCache: true,
  gpuMoeOptIn: false,
};

export const GPU_MODEL_DISABLED = 'disabled';

export function isGpuModelDisabled(raw) {
  return typeof raw === 'string' && /^(?:disabled|off|none)$/i.test(raw.trim());
}

export function normalizeGpuModelSelection(raw, fallback = '') {
  if (isGpuModelDisabled(raw)) return GPU_MODEL_DISABLED;
  const clean = typeof raw === 'string' ? raw.trim() : '';
  return clean || fallback;
}

export function isGpuChatEnabled(cfg) {
  return Boolean(cfg && cfg.gpuEnabled && !isGpuModelDisabled(cfg.gpuChatModel));
}

export function isGpuEmbedEnabled(cfg) {
  return Boolean(cfg && cfg.gpuEnabled && cfg.gpuSemanticSearch !== false && !isGpuModelDisabled(cfg.gpuEmbedModel));
}

export function normalizeGpuKvCacheType(raw = 'auto') {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'q8_0' || val === 'q4_0') return val;
  return 'auto';
}

export function resolveDefaultGpuModelsDir(configuredDir = '', ollamaDir = '') {
  const configured = String(configuredDir || '').trim();
  const isAccessiblePath = (p) => {
    if (!p) return false;
    if (process.platform === 'win32') {
      const m = /^([A-Za-z]):[\\/]/.exec(p);
      if (m && !existsSync(`${m[1]}:\\`)) return false;
    }
    return true;
  };
  if (configured && isAccessiblePath(configured)) {
    return configured;
  }
  const customOllama = String(ollamaDir || '').trim();
  if (customOllama && isAccessiblePath(customOllama)) {
    const derived = join(customOllama, 'models');
    if (isAccessiblePath(derived)) return derived;
  }
  const envDir = String(process.env.OLLAMA_MODELS || '').trim();
  if (envDir && isAccessiblePath(envDir)) {
    return envDir;
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidates = [];
  if (home) candidates.push(join(home, '.ollama', 'models'));
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Ollama', 'models'));
  }
  for (const cand of candidates) {
    try {
      if (existsSync(cand)) return cand;
    } catch {}
  }
  return '';
}

export const CODE_DOC_SKIP_EXT = new Set(['.lock', '.min.js', '.min.css', '.map', '.svg', '.png', '.jpg', '.webp']);

export const OLLAMA_BIN_TTL_MS = 5 * 60 * 1000;

const OLLAMA_OFFLINE_BACKOFF_MS = 15 * 1000;

export const keepAliveHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

export const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });

export const OLLAMA_TAGS_TTL_MS = 60 * 1000;

export const gpuRuntime = {
  nvidiaProbeCache: { ts: 0, data: null },
  ollamaBinCache: { ts: 0, path: null, customDir: '' },
  ollamaTagsCache: { ts: 0, endpoint: '', map: new Map() },
  ollamaOfflineUntilTs: 0,
  ollamaOfflineEndpoint: '',
  ensureOllamaPromise: null,
  lastOllamaSpawnTs: 0,
  managedOllamaOrigin: '',
  managedOllamaKvCacheType: '',
  bgEmbedWarmInFlight: false,
  bgSkillIndexInFlight: false,
  lastSkillSyncCheckTs: 0,
  ramDistillCacheLoaded: false,
  distillCacheSaveTimer: null,
  lastHostRamWarmTs: 0,
  activeLocalChatCount: 0,
  lastForegroundGpuTs: 0,
  p0LeaseUntilTs: 0,
  p0LeaseReason: '',
};

export const inFlightDistillMap = new Map();

export const OLLAMA_SPAWN_COOLDOWN_MS = 10 * 1000;

export const ramVectorCache = new Map(); // wsAbsRoot -> { model, files: Map<relPath, { sha1, chunks }>, totalChunks, metaPath, binPath, legacyJsonPath }

export const ramSkillVectorCache = new Map(); // storeKey -> { model, dim, metaMtimeMs, skillsCount, entries: Map<slug, { sha1, chunks }> }

export const RAM_DISTILL_CACHE_MAX = 256;

export const RAM_DISTILL_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export const HOST_RAM_WARM_COOLDOWN_MS = 30 * 60 * 1000;

export const ramDistillCache = new Map();

const activeBackgroundGpuControllers = new Set();

export const CONTINUATION_CACHE_MAX = 96;

export const CONTINUATION_CACHE_TTL_MS = 120 * 1000;

export const continuationCache = new Map();

/**
 * Registers a background AbortController so P0 foreground GPU requests can preempt it immediately.
 * @param {AbortController} controller
 * @returns {() => void}
 */
export function registerBackgroundGpuController(controller) {
  if (controller && typeof controller.abort === 'function') {
    activeBackgroundGpuControllers.add(controller);
  }
  return () => {
    activeBackgroundGpuControllers.delete(controller);
  };
}

/**
 * Acquires a short P0 foreground GPU lease (typically 2.5–4s) so background sentinel ticks
 * and debounced indexers do not grab the GPU between steps of a single PreInvocation.
 * @param {number} [durationMs=3000]
 * @param {string} [reason='foreground_p0']
 * @returns {{ active: boolean, leaseUntilTs: number, remainingMs: number, reason: string }}
 */
export function acquireForegroundGpuLease(durationMs = 3000, reason = 'foreground_p0') {
  const now = Date.now();
  const safeMs = Number.isFinite(Number(durationMs)) ? Math.max(0, Math.min(15000, Math.round(Number(durationMs)))) : 3000;
  if (safeMs <= 0) {
    gpuRuntime.p0LeaseUntilTs = 0;
    gpuRuntime.p0LeaseReason = '';
    return { active: false, leaseUntilTs: 0, remainingMs: 0, reason: '' };
  }
  const nextUntil = now + safeMs;
  gpuRuntime.p0LeaseUntilTs = Math.max(gpuRuntime.p0LeaseUntilTs || 0, nextUntil);
  gpuRuntime.p0LeaseReason = String(reason || 'foreground_p0');
  gpuRuntime.lastForegroundGpuTs = now;
  return {
    active: true,
    leaseUntilTs: gpuRuntime.p0LeaseUntilTs,
    remainingMs: Math.max(0, gpuRuntime.p0LeaseUntilTs - now),
    reason: gpuRuntime.p0LeaseReason,
  };
}

/**
 * Releases any active P0 foreground GPU lease (primarily for deterministic test cleanup).
 */
export function releaseForegroundGpuLease() {
  gpuRuntime.p0LeaseUntilTs = 0;
  gpuRuntime.p0LeaseReason = '';
}

/**
 * Returns remaining milliseconds on the active P0 foreground GPU lease (0 if expired/inactive).
 * @param {number} [now=Date.now()]
 * @returns {number}
 */
export function getForegroundGpuLeaseRemainingMs(now = Date.now()) {
  const until = Number(gpuRuntime.p0LeaseUntilTs || 0);
  return until > now ? Math.max(0, until - now) : 0;
}

/**
 * Reports whether a P0 foreground GPU lease is currently active.
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
export function isForegroundGpuLeaseActive(now = Date.now()) {
  return getForegroundGpuLeaseRemainingMs(now) > 0;
}

/**
 * Resolves native Ollama `/api/embed` Matryoshka (`dimensions`) parameter for MRL-capable models
 * (e.g. `qwen3-embedding`). Returns 0 when model is non-MRL or configured dimension is invalid (< 64).
 * @param {string} [model='']
 * @param {object} [cfg={}]
 * @returns {number}
 */
export function resolveNativeMrlDimensions(model = '', cfg = {}) {
  if (!/qwen3/i.test(String(model || ''))) return 0;
  const hasExplicit = cfg && typeof cfg === 'object' && Object.hasOwn(cfg, 'gpuEmbedDim') && cfg.gpuEmbedDim !== undefined;
  const raw = hasExplicit ? Number(cfg.gpuEmbedDim) : DEFAULT_GPU_CONFIG.gpuEmbedDim;
  if (!Number.isFinite(raw) || raw < 64) return 0;
  return Math.min(4096, Math.round(raw));
}

/**
 * Immediately aborts all active background GPU requests and records the foreground activity timestamp.
 * @param {string} [reason='foreground_p0']
 * @param {{ leaseMs?: number }} [opts={}]
 * @returns {{ preemptedCount: number, reason: string, ts: number, leaseUntilTs: number }}
 */
export function preemptBackgroundGpuWork(reason = 'foreground_p0', opts = {}) {
  gpuRuntime.lastForegroundGpuTs = Date.now();
  const requestedLeaseMs = typeof opts === 'number'
    ? opts
    : (opts && typeof opts === 'object' && opts.leaseMs !== undefined
        ? Number(opts.leaseMs)
        : (reason === 'pre_invocation' ? 3000 : 0));
  if (Number.isFinite(requestedLeaseMs) && requestedLeaseMs > 0) {
    acquireForegroundGpuLease(requestedLeaseMs, reason);
  }
  let preemptedCount = 0;
  for (const ctrl of Array.from(activeBackgroundGpuControllers)) {
    activeBackgroundGpuControllers.delete(ctrl);
    try {
      if (!ctrl.signal?.aborted) {
        ctrl.abort(reason);
        preemptedCount += 1;
      }
    } catch {}
  }
  activeBackgroundGpuControllers.clear();
  return {
    preemptedCount,
    reason,
    ts: gpuRuntime.lastForegroundGpuTs,
    leaseUntilTs: Number(gpuRuntime.p0LeaseUntilTs || 0),
  };
}

/**
 * Returns elapsed milliseconds since the last foreground GPU request (Infinity if none yet).
 * @returns {number}
 */
export function getMsSinceLastForegroundGpu() {
  return gpuRuntime.lastForegroundGpuTs > 0 ? Math.max(0, Date.now() - gpuRuntime.lastForegroundGpuTs) : Infinity;
}

/**
 * Reports whether a local interactive RAG chat call is currently active on the GPU.
 * Used by background debounce indexers to avoid VRAM/compute contention.
 * @returns {boolean}
 */
export function isLocalChatActive() {
  return gpuRuntime.activeLocalChatCount > 0;
}

export function clampInt(val, min, max, fallback) {
  if (
    val === null ||
    val === undefined ||
    typeof val === 'boolean' ||
    typeof val === 'object' ||
    (typeof val === 'string' && !val.trim())
  ) {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Читает актуальную конфигурацию локального GPU из router-state.json (без лишнего дискового I/O, если full override уже передан).
 * @param {object} [override={}]
 */
function parseNvidiaSmiCsvLine(line) {
  const parts = String(line || '').split(',').map((s) => s.trim());
  if (parts.length < 4) return null;
  const name = parts[0];
  const totalMb = Number(parts[1]);
  if (!name || !Number.isFinite(totalMb) || totalMb <= 0) return null;
  const toNum = (raw) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  return {
    available: true,
    vendor: 'nvidia',
    isDiscrete: true,
    backendHint: 'cuda',
    vramReliable: true,
    name,
    totalMb,
    usedMb: toNum(parts[2]),
    freeMb: toNum(parts[3]),
    tempC: toNum(parts[4]),
    utilPct: Math.min(100, toNum(parts[5])),
  };
}

/**
 * Зондирует видеокарту NVIDIA через nvidia-smi с кэшированием на 2 секунды.
 * @param {boolean} [force=false]
 */
export function probeNvidiaGpu(force = false, execFn = execFileSync) {
  const now = Date.now();
  const isCustomExec = typeof execFn === 'function' && execFn !== execFileSync;
  const cachedData = gpuRuntime.nvidiaProbeCache.data;
  const cacheTtlMs = cachedData && cachedData.vendor && cachedData.vendor !== 'nvidia' ? 60_000 : 2000;
  if (!force && !isCustomExec && cachedData && (now - gpuRuntime.nvidiaProbeCache.ts) < cacheTtlMs) {
    return cachedData;
  }
  const runExec = typeof execFn === 'function' ? execFn : execFileSync;
  try {
    const out = String(
      runExec(
        'nvidia-smi',
        [
          '--query-gpu=name,memory.total,memory.used,memory.free,temperature.gpu,utilization.gpu',
          '--format=csv,noheader,nounits',
        ],
        { encoding: 'utf8', timeout: 1000, windowsHide: true }
      ) ?? ''
    ).trim();
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let best = null;
    for (const line of lines) {
      const candidate = parseNvidiaSmiCsvLine(line);
      if (!candidate) continue;
      if (!best || candidate.totalMb > best.totalMb) {
        best = candidate;
      }
    }
    if (best) {
      if (!isCustomExec) gpuRuntime.nvidiaProbeCache = { ts: now, data: best };
      return best;
    }
  } catch {}
  const anyGpu = isCustomExec
    ? probeAnyGpu({ force: Boolean(force), execProbeFn: runExec, nvidiaProbeFn: () => null })
    : probeAnyGpu({ force: Boolean(force) });
  if (anyGpu && anyGpu.vendor && anyGpu.vendor !== 'none') {
    if (!isCustomExec) gpuRuntime.nvidiaProbeCache = { ts: now, data: anyGpu };
    return anyGpu;
  }
  const fallback = {
    available: false,
    vendor: 'none',
    isDiscrete: false,
    backendHint: 'cpu',
    vramReliable: false,
    name: 'No discrete GPU detected',
    totalMb: 0,
    usedMb: 0,
    freeMb: 0,
    tempC: 0,
    utilPct: 0,
  };
  if (!isCustomExec) gpuRuntime.nvidiaProbeCache = { ts: now, data: fallback };
  return fallback;
}

let nvidiaProbeAsyncInFlight = null;

function defaultExecFileAsync(cmd, args, opts) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(cmd, args, opts, (err, stdout) => {
      if (err) {
        rejectPromise(err);
        return;
      }
      resolvePromise({ stdout: String(stdout ?? '') });
    });
  });
}

let _defaultNvidiaExecFileAsync = defaultExecFileAsync;

/**
 * Overrides the default async exec runner used by probeNvidiaGpuAsync (for unit tests only).
 * @param {Function|null} [fn=null]
 */
export function _setNvidiaExecFileAsyncForTest(fn = null) {
  _defaultNvidiaExecFileAsync = typeof fn === 'function' ? fn : defaultExecFileAsync;
  nvidiaProbeAsyncInFlight = null;
}

/**
 * Non-blocking async NVIDIA GPU probe sharing gpuRuntime.nvidiaProbeCache with probeNvidiaGpu.
 * Deduplicates concurrent default calls and preserves cached NVIDIA metadata on transient timeouts.
 * @param {boolean} [force=false]
 * @param {Function|null} [execFileAsyncFn=null]
 */
export async function probeNvidiaGpuAsync(force = false, execFileAsyncFn = null) {
  const now = Date.now();
  const isCustomExec = typeof execFileAsyncFn === 'function';
  const cachedData = gpuRuntime.nvidiaProbeCache.data;
  const cacheTtlMs = cachedData && cachedData.vendor && cachedData.vendor !== 'nvidia' ? 60_000 : 2000;
  if (!force && !isCustomExec && cachedData && (now - gpuRuntime.nvidiaProbeCache.ts) < cacheTtlMs) {
    return cachedData;
  }
  if (!force && !isCustomExec && nvidiaProbeAsyncInFlight) {
    return await nvidiaProbeAsyncInFlight;
  }

  const runExec = isCustomExec ? execFileAsyncFn : _defaultNvidiaExecFileAsync;
  const execPromise = (async () => {
    let lastErr = null;
    try {
      const rawRes = await runExec(
        'nvidia-smi',
        [
          '--query-gpu=name,memory.total,memory.used,memory.free,temperature.gpu,utilization.gpu',
          '--format=csv,noheader,nounits',
        ],
        { encoding: 'utf8', timeout: 1500, windowsHide: true }
      );
      const rawStdout = typeof rawRes === 'string'
        ? rawRes
        : (rawRes && typeof rawRes === 'object' && 'stdout' in rawRes ? rawRes.stdout : '');
      const out = String(rawStdout ?? '').trim();
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let best = null;
      for (const line of lines) {
        const candidate = parseNvidiaSmiCsvLine(line);
        if (!candidate) continue;
        if (!best || candidate.totalMb > best.totalMb) {
          best = candidate;
        }
      }
      if (best) {
        if (!isCustomExec) gpuRuntime.nvidiaProbeCache = { ts: Date.now(), data: best };
        return best;
      }
    } catch (err) {
      lastErr = err;
      const isTimeoutOrBusy = Boolean(
        err &&
        err.code !== 'ENOENT' &&
        (err.killed || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM')
      );
      if (isTimeoutOrBusy && !isCustomExec) {
        if (cachedData && cachedData.vendor === 'nvidia') {
          const preserved =
            gpuRuntime.nvidiaProbeCache.data && gpuRuntime.nvidiaProbeCache.data.vendor === 'nvidia'
              ? gpuRuntime.nvidiaProbeCache.data
              : cachedData;
          gpuRuntime.nvidiaProbeCache = { ts: Date.now(), data: preserved };
          return preserved;
        }
        // Cold-boot nvidia-smi timeout: skip sync WMI/PowerShell fallback to avoid blocking event loop; retry after 2s
        const busyFallback = {
          available: false,
          vendor: 'none',
          isDiscrete: false,
          backendHint: 'cpu',
          vramReliable: false,
          name: 'No discrete GPU detected',
          totalMb: 0,
          usedMb: 0,
          freeMb: 0,
          tempC: 0,
          utilPct: 0,
        };
        gpuRuntime.nvidiaProbeCache = { ts: Date.now() - (60_000 - 2000), data: busyFallback };
        return busyFallback;
      }
    }

    const anyGpu = isCustomExec
      ? probeAnyGpu({
          force: Boolean(force),
          execProbeFn: () => {
            throw lastErr || new Error('ENOENT');
          },
          nvidiaProbeFn: () => null,
        })
      : probeAnyGpu({ force: Boolean(force) });
    if (anyGpu && anyGpu.vendor && anyGpu.vendor !== 'none') {
      if (!isCustomExec) gpuRuntime.nvidiaProbeCache = { ts: Date.now(), data: anyGpu };
      return anyGpu;
    }
    const fallback = {
      available: false,
      vendor: 'none',
      isDiscrete: false,
      backendHint: 'cpu',
      vramReliable: false,
      name: 'No discrete GPU detected',
      totalMb: 0,
      usedMb: 0,
      freeMb: 0,
      tempC: 0,
      utilPct: 0,
    };
    if (!isCustomExec) gpuRuntime.nvidiaProbeCache = { ts: Date.now(), data: fallback };
    return fallback;
  })();

  if (!force && !isCustomExec) {
    nvidiaProbeAsyncInFlight = execPromise;
    try {
      return await execPromise;
    } finally {
      if (nvidiaProbeAsyncInFlight === execPromise) {
        nvidiaProbeAsyncInFlight = null;
      }
    }
  }
  return await execPromise;
}

const GPU_LIVE_HISTORY_MAX = 60;
const GPU_LIVE_FAIL_COOLDOWN_MS = 15_000;
const GPU_LIVE_DEFAULT_LEASE_MS = 4500;
const GPU_LIVE_DEFAULT_INTERVAL_MS = 250;

const gpuLiveStreamState = {
  child: null,
  streaming: false,
  leaseTimer: null,
  leaseUntilTs: 0,
  intervalMs: GPU_LIVE_DEFAULT_INTERVAL_MS,
  startedAt: 0,
  samplesInCurrentRun: 0,
  cooldownUntilTs: 0,
  stdoutBuf: '',
  history: [],
  latest: null,
  latestDeviceName: '',
  exitHookBound: false,
};

function clearGpuLiveLeaseTimer() {
  if (gpuLiveStreamState.leaseTimer) {
    clearTimeout(gpuLiveStreamState.leaseTimer);
    gpuLiveStreamState.leaseTimer = null;
  }
}

function recordGpuLiveSample(candidate, now = Date.now()) {
  if (!candidate || !candidate.available) return;
  const point = {
    ts: now,
    utilPct: Math.max(0, Math.min(100, Math.round(Number(candidate.utilPct) || 0))),
    tempC: Math.max(0, Math.round(Number(candidate.tempC) || 0)),
    usedMb: Math.max(0, Math.round(Number(candidate.usedMb) || 0)),
    totalMb: Math.max(0, Math.round(Number(candidate.totalMb) || 0)),
    freeMb: Math.max(0, Math.round(Number(candidate.freeMb) || 0)),
  };
  // Multi-GPU split-chunk guard: keep the highest-VRAM adapter within a single tick window
  const prev = gpuLiveStreamState.latest;
  const sameTickWindow = prev && (now - prev.ts) <= Math.min(60, Math.max(25, Math.floor(gpuLiveStreamState.intervalMs / 3)));
  const isDifferentDevice = prev && (
    gpuLiveStreamState.latestDeviceName !== candidate.name ||
    prev.totalMb !== point.totalMb
  );
  if (sameTickWindow && isDifferentDevice) {
    if (point.totalMb > prev.totalMb) {
      if (gpuLiveStreamState.history.length > 0) {
        gpuLiveStreamState.history[gpuLiveStreamState.history.length - 1] = point;
      } else {
        gpuLiveStreamState.history.push(point);
      }
      gpuLiveStreamState.latest = point;
      gpuLiveStreamState.latestDeviceName = candidate.name;
      gpuRuntime.nvidiaProbeCache = { ts: now, data: candidate };
    }
    return;
  }
  gpuRuntime.nvidiaProbeCache = { ts: now, data: candidate };
  gpuLiveStreamState.history.push(point);
  if (gpuLiveStreamState.history.length > GPU_LIVE_HISTORY_MAX) {
    gpuLiveStreamState.history.splice(0, gpuLiveStreamState.history.length - GPU_LIVE_HISTORY_MAX);
  }
  gpuLiveStreamState.latest = point;
  gpuLiveStreamState.latestDeviceName = candidate.name;
  gpuLiveStreamState.samplesInCurrentRun += 1;
}

function scheduleGpuLiveLease(leaseMs) {
  clearGpuLiveLeaseTimer();
  const safeLease = clampInt(leaseMs, 500, 60_000, GPU_LIVE_DEFAULT_LEASE_MS);
  gpuLiveStreamState.leaseUntilTs = Date.now() + safeLease;
  const t = setTimeout(() => {
    gpuLiveStreamState.leaseTimer = null;
    stopGpuLiveStream();
  }, safeLease);
  if (typeof t.unref === 'function') t.unref();
  gpuLiveStreamState.leaseTimer = t;
}

/**
 * Stops the active nvidia-smi live stream child process and clears its lease timer.
 * Keeps collected 60-sample history in memory for instant redraw on panel reopen.
 */
export function stopGpuLiveStream() {
  clearGpuLiveLeaseTimer();
  gpuLiveStreamState.leaseUntilTs = 0;
  gpuLiveStreamState.streaming = false;
  gpuLiveStreamState.stdoutBuf = '';
  const child = gpuLiveStreamState.child;
  gpuLiveStreamState.child = null;
  if (child) {
    try {
      if (child.stdout) {
        child.stdout.removeAllListeners?.();
        child.stdout.on?.('error', () => {});
      }
      child.removeAllListeners?.();
      // Keep a no-op error listener so deferred async spawn ENOENT cannot crash the process
      child.on?.('error', () => {});
    } catch {}
    try {
      const isRealChild = typeof child.spawnfile === 'string' || Array.isArray(child.spawnargs);
      const hasValidPid = Number.isInteger(child.pid) && child.pid > 0;
      // Guard Node 22 POSIX libuv kill(0, SIGTERM) when spawn failed with ENOENT (pid === undefined)
      if (!isRealChild || hasValidPid) {
        child.kill();
      }
    } catch {}
  }
}

/**
 * Extends the lease on the singleton `nvidia-smi -lms <intervalMs>` stream (4 Hz default).
 * Gracefully degrades with a 15s cooldown on non-NVIDIA hosts or spawn errors.
 * @param {number} [leaseMs=4500]
 * @param {number} [intervalMs=250]
 * @param {{ spawnFn?: Function, probeFn?: Function }} [opts={}]
 */
export function touchGpuLiveStream(leaseMs = GPU_LIVE_DEFAULT_LEASE_MS, intervalMs = GPU_LIVE_DEFAULT_INTERVAL_MS, opts = {}) {
  const now = Date.now();
  const safeLeaseMs = clampInt(leaseMs, 500, 60_000, GPU_LIVE_DEFAULT_LEASE_MS);
  const safeIntervalMs = clampInt(intervalMs, 100, 5000, GPU_LIVE_DEFAULT_INTERVAL_MS);
  const customSpawn = typeof opts?.spawnFn === 'function' ? opts.spawnFn : null;
  const runProbe = typeof opts?.probeFn === 'function' ? opts.probeFn : probeNvidiaGpu;

  // Already running: just extend lease (zero respawn on quick close -> reopen)
  if (gpuLiveStreamState.child && gpuLiveStreamState.streaming) {
    scheduleGpuLiveLease(safeLeaseMs);
    return getGpuLiveStreamSnapshot();
  }

  // Cooldown guard against respawn loops on non-NVIDIA or broken driver hosts
  if (now < gpuLiveStreamState.cooldownUntilTs) {
    const cached = runProbe(false);
    return getGpuLiveStreamSnapshot(cached);
  }

  // Skip spawning nvidia-smi if cached hardware probe already confirmed non-NVIDIA host
  const cachedHw = gpuRuntime.nvidiaProbeCache.data;
  if (
    !customSpawn &&
    cachedHw &&
    cachedHw.vendor &&
    cachedHw.vendor !== 'nvidia' &&
    (now - gpuRuntime.nvidiaProbeCache.ts) < 60_000
  ) {
    gpuLiveStreamState.cooldownUntilTs = now + GPU_LIVE_FAIL_COOLDOWN_MS;
    return getGpuLiveStreamSnapshot(cachedHw);
  }

  const spawner = customSpawn || spawn;
  let child = null;
  try {
    child = spawner(
      'nvidia-smi',
      [
        '--query-gpu=name,memory.total,memory.used,memory.free,temperature.gpu,utilization.gpu',
        '--format=csv,noheader,nounits',
        '-lms',
        String(safeIntervalMs),
      ],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
  } catch {
    gpuLiveStreamState.cooldownUntilTs = now + GPU_LIVE_FAIL_COOLDOWN_MS;
    const cached = runProbe(false);
    return getGpuLiveStreamSnapshot(cached);
  }

  if (!child || !child.stdout) {
    try {
      child?.on?.('error', () => {});
      child?.kill?.();
    } catch {}
    gpuLiveStreamState.cooldownUntilTs = now + GPU_LIVE_FAIL_COOLDOWN_MS;
    const cached = runProbe(false);
    return getGpuLiveStreamSnapshot(cached);
  }

  gpuLiveStreamState.child = child;
  gpuLiveStreamState.streaming = true;
  gpuLiveStreamState.intervalMs = safeIntervalMs;
  gpuLiveStreamState.startedAt = now;
  gpuLiveStreamState.samplesInCurrentRun = 0;
  gpuLiveStreamState.stdoutBuf = '';

  if (!gpuLiveStreamState.exitHookBound) {
    gpuLiveStreamState.exitHookBound = true;
    process.once('exit', () => {
      stopGpuLiveStream();
    });
  }

  const runStartedAt = now;
  const handleFailure = (isError) => {
    if (gpuLiveStreamState.child !== child) return;
    const samplesInRun = gpuLiveStreamState.samplesInCurrentRun;
    gpuLiveStreamState.child = null;
    gpuLiveStreamState.streaming = false;
    gpuLiveStreamState.stdoutBuf = '';
    gpuLiveStreamState.leaseUntilTs = 0;
    clearGpuLiveLeaseTimer();
    const failNow = Date.now();
    const elapsed = failNow - runStartedAt;
    if (isError || (samplesInRun === 0 && elapsed < 2000)) {
      gpuLiveStreamState.cooldownUntilTs = failNow + GPU_LIVE_FAIL_COOLDOWN_MS;
    }
  };

  child.stdout.on?.('error', () => {});
  child.stdout.on('data', (chunk) => {
    if (gpuLiveStreamState.child !== child) return;
    gpuLiveStreamState.stdoutBuf += String(chunk || '');
    // Bound buffer in case of malformed stream without newlines
    if (gpuLiveStreamState.stdoutBuf.length > 65536) {
      gpuLiveStreamState.stdoutBuf = gpuLiveStreamState.stdoutBuf.slice(-16384);
    }
    const lines = gpuLiveStreamState.stdoutBuf.split(/\r?\n/);
    gpuLiveStreamState.stdoutBuf = lines.pop() || '';
    let bestInChunk = null;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const cand = parseNvidiaSmiCsvLine(trimmed);
      if (!cand) continue;
      if (!bestInChunk || cand.totalMb > bestInChunk.totalMb) {
        bestInChunk = cand;
      }
    }
    if (bestInChunk) {
      recordGpuLiveSample(bestInChunk, Date.now());
    }
  });

  child.on('error', () => handleFailure(true));
  child.on('exit', (code) => handleFailure(code !== 0 && code !== null));

  scheduleGpuLiveLease(safeLeaseMs);
  return getGpuLiveStreamSnapshot();
}

/**
 * Returns the current GPU live stream snapshot (60-sample ring buffer + latest point).
 * @param {object|null} [fallbackHw=null]
 */
export function getGpuLiveStreamSnapshot(fallbackHw = null) {
  const latest = gpuLiveStreamState.latest
    ? { ...gpuLiveStreamState.latest }
    : (fallbackHw && fallbackHw.available
        ? {
            ts: gpuRuntime.nvidiaProbeCache.ts || Date.now(),
            utilPct: Math.max(0, Math.min(100, Math.round(Number(fallbackHw.utilPct) || 0))),
            tempC: Math.max(0, Math.round(Number(fallbackHw.tempC) || 0)),
            usedMb: Math.max(0, Math.round(Number(fallbackHw.usedMb) || 0)),
            totalMb: Math.max(0, Math.round(Number(fallbackHw.totalMb) || 0)),
            freeMb: Math.max(0, Math.round(Number(fallbackHw.freeMb) || 0)),
          }
        : null);
  return {
    streaming: Boolean(gpuLiveStreamState.streaming && gpuLiveStreamState.child),
    history: gpuLiveStreamState.history.map((p) => ({ ...p })),
    latest,
  };
}

/**
 * Resets GpuLiveStream internal state (for unit tests only).
 */
export function _resetGpuLiveStreamForTest() {
  stopGpuLiveStream();
  gpuLiveStreamState.cooldownUntilTs = 0;
  gpuLiveStreamState.history = [];
  gpuLiveStreamState.latest = null;
  gpuLiveStreamState.latestDeviceName = '';
  gpuLiveStreamState.samplesInCurrentRun = 0;
  gpuLiveStreamState.startedAt = 0;
}

export function loadGpuConfig(override = {}) {
  const hasFullRouterState =
    override &&
    typeof override === 'object' &&
    Object.hasOwn(override, 'gpuEnabled') &&
    Object.hasOwn(override, 'gpuEndpoint') &&
    Object.hasOwn(override, 'gpuChatModel') &&
    Object.hasOwn(override, 'gpuEmbedModel');
  const activeStateFile =
    typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()
      ? path.resolve(process.env.TUNNEL_TEST_STATE_PATH.trim())
      : STATE_FILE;
  let st = hasFullRouterState ? {} : safeReadJsonSync(activeStateFile, () => ({}), { selfHeal: false });
  // Fallback to calibrated global plugin state when running CLI tools inside uncalibrated repo checkout
  if (
    !process.env.TUNNEL_TEST_STATE_PATH &&
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1' &&
    !hasFullRouterState &&
    st &&
    st.hardwareProfiled === false &&
    st.onboardingCompleted === false
  ) {
    const globalStateFile = join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
    if (path.resolve(globalStateFile).toLowerCase() !== path.resolve(STATE_FILE).toLowerCase() && existsSync(globalStateFile)) {
      const globalSt = safeReadJsonSync(globalStateFile, () => null, { selfHeal: false });
      if (globalSt && typeof globalSt === 'object' && globalSt.hardwareProfiled === true) {
        st = globalSt;
      }
    }
  }
  const merged = { ...DEFAULT_GPU_CONFIG, ...st, ...override };
  const hasExplicitTestVram =
    Boolean(typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()) &&
    Boolean(st && typeof st === 'object' && Object.hasOwn(st, 'gpuMaxVramMb'));
  const enforceHwVramCap =
    !hasFullRouterState &&
    !(override && Object.hasOwn(override, 'gpuMaxVramMb')) &&
    !hasExplicitTestVram;
  let maxVramCapMb = 32768;
  if (enforceHwVramCap) {
    try {
      maxVramCapMb = computeMaxVramCapMb(probeNvidiaGpu(false));
    } catch {
      maxVramCapMb = 4096;
    }
  }
  const rawEndpoint = String(merged.gpuEndpoint || '').trim();
  const cleanedEndpoint = rawEndpoint.replace(/\/+$/, '');
  const rawUiLang = typeof merged.uiLanguage === 'string' ? merged.uiLanguage.trim() : '';
  const resolvedMaxVramMb = clampInt(
    merged.gpuMaxVramMb,
    2048,
    maxVramCapMb,
    Math.min(DEFAULT_GPU_CONFIG.gpuMaxVramMb, maxVramCapMb)
  );
  const resolvedKvCacheType = normalizeGpuKvCacheType(merged.gpuKvCacheType);
  const maxContextTokens =
    resolvedMaxVramMb >= 12288 && (resolvedKvCacheType === 'q4_0' || resolvedKvCacheType === 'auto')
      ? 65536
      : 32768;
  return {
    gpuEnabled: Boolean(merged.gpuEnabled),
    gpuEndpoint: cleanedEndpoint || DEFAULT_GPU_CONFIG.gpuEndpoint,
    ...(rawUiLang ? { uiLanguage: normalizeLang(rawUiLang, 'en') } : {}),
    gpuMaxVramMb: resolvedMaxVramMb,
    gpuChatModel: normalizeGpuModelSelection(merged.gpuChatModel, DEFAULT_GPU_CONFIG.gpuChatModel),
    gpuEmbedModel: normalizeGpuModelSelection(merged.gpuEmbedModel, DEFAULT_GPU_CONFIG.gpuEmbedModel),
    gpuEmbedDim: clampInt(merged.gpuEmbedDim, 128, 2048, DEFAULT_GPU_CONFIG.gpuEmbedDim),
    gpuKeepAlive: String(merged.gpuKeepAlive || DEFAULT_GPU_CONFIG.gpuKeepAlive).trim(),
    gpuEmbedKeepAlive: String(merged.gpuEmbedKeepAlive || DEFAULT_GPU_CONFIG.gpuEmbedKeepAlive).trim(),
    gpuContextTokens: clampInt(merged.gpuContextTokens, 2048, maxContextTokens, DEFAULT_GPU_CONFIG.gpuContextTokens),
    gpuKvCacheType: resolvedKvCacheType,
    gpuOllamaDir: String(merged.gpuOllamaDir || DEFAULT_GPU_CONFIG.gpuOllamaDir || '').trim(),
    gpuModelsDir: resolveDefaultGpuModelsDir(
      merged.gpuModelsDir || DEFAULT_GPU_CONFIG.gpuModelsDir,
      merged.gpuOllamaDir || DEFAULT_GPU_CONFIG.gpuOllamaDir || ''
    ),
    gpuPreferHfMirror: Boolean(merged.gpuPreferHfMirror),
    gpuAutoStart: merged.gpuAutoStart !== false,
    gpuAutoDistillLogs: merged.gpuAutoDistillLogs !== false,
    gpuSemanticSearch: merged.gpuSemanticSearch !== false,
    gpuShowPreTaskAdvice: merged.gpuShowPreTaskAdvice !== false,
    gpuUnloadOnExit: merged.gpuUnloadOnExit !== false,
    gpuPostEditCritic: merged.gpuPostEditCritic !== false,
    gpuWarmHostRamCache: merged.gpuWarmHostRamCache !== false,
    gpuMoeOptIn: merged.gpuMoeOptIn === true,
  };
}

/**
 * Выполняет HTTP/HTTPS JSON-запрос к локальному API Ollama с HTTP Keep-Alive и circuit breaker на ECONNREFUSED.
 * @param {string} method
 * @param {string} urlPath
 * @param {object|null} bodyObj
 * @param {number} [timeoutMs=15000]
 * @param {string} [endpoint='http://127.0.0.1:11434']
 */
export function isProcessAliveSafe(pid) {
  return isPidAlive(pid, { treatSelfAsAlive: true });
}

function defaultGpuLiveState() {
  return createBaseLiveActivityState({ lastModel: '' });
}

/**
 * Reads a fresh entry from a Map-backed TTL+LRU cache and refreshes its recency.
 * @template T
 * @param {Map<string, T & { ts?: number }>} cacheMap
 * @param {string} key
 * @param {number} ttlMs
 * @returns {(T & { ts?: number }) | null}
 */
export function readFreshTtlLruEntry(cacheMap, key, ttlMs) {
  const entry = cacheMap.get(key);
  if (!entry) return null;
  if ((Date.now() - (entry.ts || 0)) >= ttlMs) {
    cacheMap.delete(key);
    return null;
  }
  cacheMap.delete(key);
  cacheMap.set(key, entry);
  return entry;
}

/**
 * Classifies whether an Ollama HTTP request is real GPU inference/embedding work
 * (excluding /api/ps, /api/tags, keep_alive=0 unloads, and silent 'warmup' pings).
 */
export function classifyOllamaWorkRequest(method, urlPath, bodyObj = null) {
  if (String(method || '').toUpperCase() !== 'POST') return null;
  const cleanPath = String(urlPath || '').split('?')[0].toLowerCase();
  if (!/^\/api\/(generate|chat|embed|embeddings)$/.test(cleanPath)) return null;
  if (!bodyObj || typeof bodyObj !== 'object') return null;

  const isUnload =
    bodyObj.keep_alive === 0 &&
    !bodyObj.prompt &&
    !bodyObj.input &&
    (!Array.isArray(bodyObj.messages) || bodyObj.messages.length === 0);
  if (isUnload) return null;

  if ((cleanPath === '/api/embed' || cleanPath === '/api/embeddings') && bodyObj.input === 'warmup') {
    return null;
  }

  const model = String(bodyObj.model || '').trim();
  if (cleanPath === '/api/generate' || cleanPath === '/api/chat') {
    return {
      op: 'distill',
      model,
      detail: model ? `Дистилляция на ${model}` : 'Генерация / сжатие на GPU',
    };
  }
  const batchLen = Array.isArray(bodyObj.input) ? bodyObj.input.length : 1;
  if (batchLen > 1) {
    return {
      op: 'vector_index',
      model,
      detail: `Индексация векторов (${batchLen} фрагм.)`,
    };
  }
  return {
    op: 'semantic_embed',
    model,
    detail: model ? `Семантический поиск (${model})` : 'Семантический поиск на GPU',
  };
}

export function beginGpuLiveWork({ op = 'inference', model = '', detail = '', activityFile = '' } = {}) {
  const now = Date.now();
  const jobId = `${process.pid}-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const targetFile = activityFile || getGpuLiveActivityFile();
  const targetDir = dirname(targetFile);
  try {
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    updateJsonAtomicSync(targetFile, defaultGpuLiveState, (cur) => {
      const base = cur && typeof cur === 'object' ? cur : defaultGpuLiveState();
      const freshJobs = (Array.isArray(base.inFlight) ? base.inFlight : []).filter(
        (j) => j && j.id && (now - Number(j.startedAt || 0) < 95_000) && isProcessAliveSafe(j.pid)
      );
      freshJobs.push({
        id: jobId,
        pid: process.pid,
        op: String(op || 'inference'),
        model: String(model || '').slice(0, 64),
        detail: String(detail || '').slice(0, 96),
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

export function endGpuLiveWork(jobId, { op = '', model = '', detail = '', latencyMs = 0, activityFile = '' } = {}) {
  const now = Date.now();
  const targetFile = activityFile || getGpuLiveActivityFile();
  const targetDir = dirname(targetFile);
  try {
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    updateJsonAtomicSync(targetFile, defaultGpuLiveState, (cur) => {
      const base = cur && typeof cur === 'object' ? cur : defaultGpuLiveState();
      const prevJobs = Array.isArray(base.inFlight) ? base.inFlight : [];
      const finishedJob = prevJobs.find((j) => j && j.id === jobId) || null;
      const remaining = prevJobs.filter(
        (j) => j && j.id !== jobId && (now - Number(j.startedAt || 0) < 95_000) && isProcessAliveSafe(j.pid)
      );
      const elapsed = latencyMs > 0
        ? Math.round(latencyMs)
        : (finishedJob?.startedAt ? Math.max(1, now - Number(finishedJob.startedAt)) : 0);
      return {
        ...base,
        opSeq: Number(base.opSeq || 0) + 1,
        inFlight: remaining,
        lastCompletedAt: now,
        lastOp: String(op || finishedJob?.op || base.lastOp || ''),
        lastModel: String(model || finishedJob?.model || base.lastModel || '').slice(0, 64),
        lastDetail: String(detail || finishedJob?.detail || base.lastDetail || '').slice(0, 96),
        lastLatencyMs: elapsed,
      };
    });
  } catch {}
}

export function getGpuLiveActivity({ now = Date.now(), afterglowMs = 2400, activityFile = '' } = {}) {
  const targetFile = activityFile || getGpuLiveActivityFile();
  try {
    if (!existsSync(targetFile)) {
      return {
        inFlightCount: 0,
        activeJobs: [],
        isWorking: false,
        isAfterglow: false,
        afterglowRatio: 0,
        opSeq: 0,
        currentOp: '',
        currentModel: '',
        currentDetail: '',
        lastCompletedAt: null,
        msSinceLast: null,
        lastLatencyMs: 0,
      };
    }
    const raw = safeReadJsonSync(targetFile, defaultGpuLiveState, { selfHeal: false }) || defaultGpuLiveState();
    const activeJobs = (Array.isArray(raw.inFlight) ? raw.inFlight : []).filter(
      (j) => j && j.id && (now - Number(j.startedAt || 0) < 95_000) && isProcessAliveSafe(j.pid)
    );
    const lastCompletedAt = Number(raw.lastCompletedAt || 0);
    const msSinceLast = lastCompletedAt > 0 ? Math.max(0, now - lastCompletedAt) : null;
    const isWorking = activeJobs.length > 0;
    const safeAfterglowMs = Number.isFinite(Number(afterglowMs)) ? Math.max(0, Number(afterglowMs)) : 2400;
    const isAfterglow = !isWorking && safeAfterglowMs > 0 && msSinceLast !== null && msSinceLast <= safeAfterglowMs;
    const afterglowRatio = isWorking
      ? 1
      : (isAfterglow ? Number(Math.max(0, 1 - msSinceLast / safeAfterglowMs).toFixed(3)) : 0);
    const headJob = activeJobs[activeJobs.length - 1] || null;
    return {
      inFlightCount: activeJobs.length,
      activeJobs,
      isWorking,
      isAfterglow,
      afterglowRatio,
      opSeq: Number(raw.opSeq || 0),
      currentOp: headJob?.op || raw.lastOp || '',
      currentModel: headJob?.model || raw.lastModel || '',
      currentDetail: headJob?.detail || raw.lastDetail || '',
      lastCompletedAt: lastCompletedAt || null,
      msSinceLast,
      lastLatencyMs: Number(raw.lastLatencyMs || 0),
    };
  } catch {
    return {
      inFlightCount: 0,
      activeJobs: [],
      isWorking: false,
      isAfterglow: false,
      afterglowRatio: 0,
      opSeq: 0,
      currentOp: '',
      currentModel: '',
      currentDetail: '',
      lastCompletedAt: null,
      msSinceLast: null,
      lastLatencyMs: 0,
    };
  }
}

export function ollamaHttpJson(method, urlPath, bodyObj = null, timeoutMs = 15000, endpoint = 'http://127.0.0.1:11434', opts = {}) {
  return new Promise((resolve) => {
    const extSignal = opts?.signal && typeof opts.signal.addEventListener === 'function' ? opts.signal : null;
    if (extSignal?.aborted) {
      return resolve({ ok: false, aborted: true, error: 'Ollama request aborted' });
    }
    let url;
    try {
      url = new URL(urlPath, endpoint);
      const h = String(url.hostname || '').toLowerCase();
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return resolve({ ok: false, error: 'Unsupported gpuEndpoint protocol' });
      }
      if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
        return resolve({ ok: false, error: 'gpuEndpoint must target localhost/loopback' });
      }
    } catch (err) {
      return resolve({ ok: false, error: err.message });
    }
    if (
      opts?.bypassOfflineBackoff !== true &&
      gpuRuntime.ollamaOfflineUntilTs > Date.now() &&
      (!gpuRuntime.ollamaOfflineEndpoint || gpuRuntime.ollamaOfflineEndpoint === url.origin)
    ) {
      return resolve({
        ok: false,
        code: 'ECONNREFUSED',
        offlineBackoff: true,
        error: 'Ollama offline backoff active (ECONNREFUSED)',
      });
    }
    const isBackground = opts?.priority === 'background';
    const workInfo = opts?.workInfoOverride || classifyOllamaWorkRequest(method, urlPath, bodyObj);
    if (!isBackground && workInfo) {
      preemptBackgroundGpuWork('p0_ollama_foreground');
    }

    const rawTimeout = Number(timeoutMs);
    const safeTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(50, Math.min(2_147_483_647, Math.round(rawTimeout)))
      : 5000;

    let payloadStr = '';
    let headers = {};
    if (bodyObj !== null && bodyObj !== undefined) {
      try {
        payloadStr = JSON.stringify(bodyObj);
        if (typeof payloadStr !== 'string') {
          return resolve({ ok: false, error: 'Ollama request body is not JSON-serializable' });
        }
        headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payloadStr, 'utf8') };
      } catch (serErr) {
        return resolve({ ok: false, error: `Invalid Ollama request body: ${serErr?.message || String(serErr)}` });
      }
    }

    let bgController = null;
    let unregisterBg = null;
    let onExtAbort = null;
    if (isBackground && !opts?._skipBgRegister) {
      bgController = new AbortController();
      unregisterBg = registerBackgroundGpuController(bgController);
      if (extSignal) {
        onExtAbort = () => {
          try { bgController.abort(); } catch {}
        };
        extSignal.addEventListener('abort', onExtAbort, { once: true });
      }
    }
    const signal = bgController ? bgController.signal : extSignal;
    if (signal?.aborted) {
      if (unregisterBg) unregisterBg();
      if (extSignal && onExtAbort) {
        try { extSignal.removeEventListener('abort', onExtAbort); } catch {}
      }
      return resolve({ ok: false, aborted: true, error: 'Ollama request aborted' });
    }

    const liveTicket = workInfo ? beginGpuLiveWork(workInfo) : null;
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;

    let settled = false;
    let onAbort = null;
    let hardTimer = null;
    let reqRef = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (unregisterBg) {
        try { unregisterBg(); } catch {}
        unregisterBg = null;
      }
      if (extSignal && onExtAbort && typeof extSignal.removeEventListener === 'function') {
        try { extSignal.removeEventListener('abort', onExtAbort); } catch {}
      }
      if (signal && onAbort && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      if (liveTicket) {
        endGpuLiveWork(liveTicket.jobId, {
          op: workInfo.op,
          model: workInfo.model,
          detail: workInfo.detail,
          latencyMs: Date.now() - liveTicket.startedAt,
        });
      }
      resolve(val);
    };

    try {
      hardTimer = setTimeout(() => {
        try { reqRef?.destroy(); } catch {}
        finish({ ok: false, error: `Ollama request deadline (${safeTimeoutMs}ms)` });
      }, safeTimeoutMs);
      if (typeof hardTimer.unref === 'function') hardTimer.unref();

      const req = mod.request(
        {
          hostname: url.hostname,
          port: Number(url.port) || (isHttps ? 443 : 80),
          path: url.pathname + url.search,
          method,
          agent: isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent,
          headers,
          timeout: safeTimeoutMs,
        },
        (res) => {
          gpuRuntime.ollamaOfflineUntilTs = 0;
          gpuRuntime.ollamaOfflineEndpoint = '';
          let raw = '';
          let rawBytes = 0;
          const MAX_OLLAMA_JSON_BYTES = 32 * 1024 * 1024;
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            rawBytes += Buffer.byteLength(chunk, 'utf8');
            if (rawBytes > MAX_OLLAMA_JSON_BYTES) {
              try { req.destroy(); } catch {}
              finish({ ok: false, status: res.statusCode, error: 'Ollama response exceeded 32MB limit' });
              return;
            }
            raw += chunk;
          });
          res.on('error', (err) => {
            finish({ ok: false, status: res.statusCode, error: err?.message || 'Ollama response stream error' });
          });
          res.on('close', () => {
            if (!settled && !res.complete) {
              finish({ ok: false, status: res.statusCode, error: 'Ollama response closed prematurely' });
            }
          });
          res.on('end', () => {
            try {
              const parsed = raw ? JSON.parse(raw) : {};
              if (res.statusCode >= 200 && res.statusCode < 300) {
                finish({ ok: true, status: res.statusCode, data: parsed });
              } else {
                finish({ ok: false, status: res.statusCode, error: parsed?.error || `HTTP ${res.statusCode}` });
              }
            } catch (err) {
              finish({ ok: false, status: res.statusCode, error: `Invalid JSON: ${err.message}` });
            }
          });
        }
      );
      reqRef = req;

      if (signal) {
        onAbort = () => {
          try { req.destroy(); } catch {}
          finish({ ok: false, aborted: true, error: 'Ollama request aborted' });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('timeout', () => {
        try { req.destroy(); } catch {}
        finish({ ok: false, error: `Ollama request timeout (${safeTimeoutMs}ms)` });
      });
      req.on('error', (err) => {
        const subErrors = Array.isArray(err?.errors) ? err.errors : [];
        const isConnRefused =
          err?.code === 'ECONNREFUSED' ||
          /ECONNREFUSED/i.test(String(err?.message || '')) ||
          subErrors.some((e) => e?.code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(String(e?.message || '')));
        if (isConnRefused) {
          gpuRuntime.ollamaOfflineUntilTs = Date.now() + OLLAMA_OFFLINE_BACKOFF_MS;
          gpuRuntime.ollamaOfflineEndpoint = url.origin;
        }
        const errCode = err?.code || subErrors.find((e) => e?.code)?.code || (isConnRefused ? 'ECONNREFUSED' : undefined);
        const errMsg =
          String(err?.message || '').trim() ||
          subErrors.map((e) => String(e?.message || e?.code || '').trim()).filter(Boolean).join('; ') ||
          errCode ||
          'Ollama request error';
        finish({ ok: false, code: errCode, error: errMsg });
      });

      if (payloadStr) req.write(payloadStr);
      req.end();
    } catch (reqErr) {
      try { reqRef?.destroy(); } catch {}
      finish({ ok: false, code: reqErr?.code, error: reqErr?.message || String(reqErr) });
    }
  });
}

/**
 * Computes Ollama prefill (prompt eval) and decode (generation) speed in tok/s
 * from response nanosecond duration counters.
 * @param {object|null} [data=null]
 * @returns {{ prefillTokPerSec: number, decodeTokPerSec: number }}
 */
export function computeOllamaSpeedMetrics(data = null) {
  const safe = data && typeof data === 'object' ? data : {};
  const promptCount = Number(safe.prompt_eval_count || 0);
  const promptDurNs = Number(safe.prompt_eval_duration || 0);
  const evalCount = Number(safe.eval_count || 0);
  const evalDurNs = Number(safe.eval_duration || 0);
  const prefillTokPerSec =
    Number.isFinite(promptCount) && promptCount > 0 && Number.isFinite(promptDurNs) && promptDurNs > 0
      ? Number((promptCount / (promptDurNs / 1e9)).toFixed(1))
      : 0;
  const decodeTokPerSec =
    Number.isFinite(evalCount) && evalCount > 0 && Number.isFinite(evalDurNs) && evalDurNs > 0
      ? Number((evalCount / (evalDurNs / 1e9)).toFixed(1))
      : 0;
  return { prefillTokPerSec, decodeTokPerSec };
}

export function defaultGpuTelemetry() {
  return {
    distillCalls: 0,
    distillCacheHits: 0,
    distillCacheEntries: ramDistillCache.size,
    hostRamWarmedMb: 0,
    semanticSearches: 0,
    indexedFiles: 0,
    indexedChunks: 0,
    rawCharsProcessed: 0,
    distilledCharsReturned: 0,
    savedChars: 0,
    savedTokensEstimate: 0,
    lastLatencyMs: 0,
    lastPrefillTokPerSec: 0,
    lastDecodeTokPerSec: 0,
    lastModel: '',
    lastMode: '',
    lastAt: null,
  };
}

/**
 * Читает и обновляет накопительную статистику экономии токенов локальной GPU.
 */
export function getGpuTelemetry() {
  const base = defaultGpuTelemetry();
  const stored = safeReadJsonSync(
    getGpuTelemetryFile(),
    () => base,
    { selfHeal: true }
  );
  return {
    ...base,
    ...(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}),
    distillCacheEntries: ramDistillCache.size,
  };
}

export function recordGpuTelemetryPatch(mutator) {
  try {
    const cacheDir = getGpuCacheDir();
    if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });
    updateJsonAtomicSync(getGpuTelemetryFile(), defaultGpuTelemetry, (cur) => {
      const base = {
        ...defaultGpuTelemetry(),
        ...(cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {}),
      };
      const next = typeof mutator === 'function' ? mutator(base) : base;
      return next && typeof next === 'object' && !Array.isArray(next)
        ? { ...base, ...next }
        : base;
    });
  } catch {}
}

export function sameEmbedModel(a, b) {
  if (isGpuModelDisabled(a) || isGpuModelDisabled(b)) return false;
  const norm = (x) => {
    const s = String(x || '').trim().toLowerCase();
    return s && !s.includes(':') ? `${s}:latest` : s;
  };
  return Boolean(a && b) && norm(a) === norm(b);
}

/**
 * Закрывает keep-alive HTTP/HTTPS-пулы подключений к Ollama перед завершением процесса.
 */
export function destroyOllamaKeepAliveAgents() {
  try { keepAliveHttpAgent.destroy(); } catch {}
  try { keepAliveHttpsAgent.destroy(); } catch {}
}

export function stripReasoningTags(text = '') {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .replace(/<\|channel>thought[\s\S]*?(?:<channel\|>|$)/gi, '')
    .replace(/<\|thought\|?>[\s\S]*?(?:<\|\/?thought\|>|<channel\|>|<\/thought>|$)/gi, '')
    .replace(/^[\s\S]*?<\/(?:think|thought)>/i, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<thought>[\s\S]*$/gi, '')
    .trim();
}

export function parseStrictBackgroundJson(rawText = '') {
  const cleaned = stripReasoningTags(String(rawText || ''))
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  if (!cleaned) return null;
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
    return null;
  } catch {}
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const sub = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (sub && typeof sub === 'object' && !Array.isArray(sub)) return sub;
    } catch {}
  }
  return null;
}
