/**
 * @file ram-mcp-apps.mjs
 * @description Zero-dependency MCP Apps (SEP-1865) resource provider and live telemetry snapshot
 * aggregator for the compact inline Context / RAM / GPU / CPU pill bar (`ui://tunnel/telemetry-pills.html`).
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGpuConfig } from '../gpu/gpu-shared-state.mjs';
import { normalizeLang } from '../i18n.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PILLS_HTML_PATH = join(__dirname, 'mcp-apps', 'telemetry-pills.html');

export const TELEMETRY_PILLS_RESOURCE_URI = 'ui://tunnel/telemetry-pills.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MAX_MCP_APP_HTML_BYTES = 10 * 1024 * 1024;
export const MAX_STRUCTURED_CONTENT_BYTES = 512 * 1024;

let cachedHistoryCompactorPromise = null;
let cachedQuotaPacerPromise = null;

function getHistoryCompactorLazy() {
  if (!cachedHistoryCompactorPromise) {
    cachedHistoryCompactorPromise = import('../history-compactor.mjs').catch(() => null);
  }
  return cachedHistoryCompactorPromise;
}

function getQuotaPacerLazy() {
  if (!cachedQuotaPacerPromise) {
    cachedQuotaPacerPromise = import('../quota-pacer.mjs').catch(() => null);
  }
  return cachedQuotaPacerPromise;
}

function toFiniteNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function clampNum(val, min, max, fallback = min) {
  const n = toFiniteNum(val, fallback);
  return Math.max(min, Math.min(max, n));
}

function buildAppResourceMeta() {
  return {
    ui: {
      prefersBorder: false,
    },
    'com.google.antigravity/ui': {
      scrollable: false,
    },
  };
}

/**
 * Lists all MCP App UI resources exposed by the RAM MCP server.
 */
export function listMcpAppResources() {
  return [
    {
      uri: TELEMETRY_PILLS_RESOURCE_URI,
      name: 'The Tunnel Telemetry Pills',
      description: 'Compact inline pill bar showing Context Window fill, KV-cache warmth, RAM, GPU VRAM, and CPU worker pool.',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: buildAppResourceMeta(),
    },
  ];
}

function resolveTelemetryPillsHtmlPath() {
  const overrideRaw = typeof process.env.TUNNEL_TELEMETRY_PILLS_HTML === 'string'
    ? process.env.TUNNEL_TELEMETRY_PILLS_HTML.trim()
    : '';
  if (overrideRaw) {
    const resolved = path.resolve(overrideRaw);
    if (resolved.toLowerCase().endsWith('.html') && existsSync(resolved)) {
      return resolved;
    }
  }
  return DEFAULT_PILLS_HTML_PATH;
}

/**
 * Reads an allowlisted MCP App `ui://` resource from disk on demand (supports hot UI iteration).
 * Strictly rejects any non-allowlisted URI (path traversal, `file://`, unknown schemes).
 *
 * @param {string} uri
 * @returns {{ ok: boolean, contents?: Array<object>, code?: number, message?: string }}
 */
export function readMcpAppResource(uri) {
  if (typeof uri !== 'string' || !uri.trim()) {
    return { ok: false, code: -32602, message: 'Invalid params: missing resource uri.' };
  }
  const cleanUri = uri.trim();
  if (cleanUri !== TELEMETRY_PILLS_RESOURCE_URI) {
    return { ok: false, code: -32002, message: `Resource not found: ${cleanUri}` };
  }

  const htmlPath = resolveTelemetryPillsHtmlPath();
  try {
    if (!existsSync(htmlPath)) {
      return { ok: false, code: -32002, message: `MCP App asset missing: ${cleanUri}` };
    }
    const st = statSync(htmlPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_MCP_APP_HTML_BYTES) {
      return { ok: false, code: -32002, message: `MCP App asset invalid size: ${cleanUri}` };
    }
    const text = readFileSync(htmlPath, 'utf8');
    if (!text.trim()) {
      return { ok: false, code: -32002, message: `MCP App asset empty: ${cleanUri}` };
    }
    return {
      ok: true,
      contents: [
        {
          uri: TELEMETRY_PILLS_RESOURCE_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text,
          _meta: buildAppResourceMeta(),
        },
      ],
    };
  } catch (err) {
    return {
      ok: false,
      code: -32603,
      message: `Failed to read MCP App resource ${cleanUri}: ${err?.message || 'unknown error'}`,
    };
  }
}

/**
 * Guards `structuredContent` payload size well below Antigravity's 1 MiB trajectory cap.
 *
 * @param {object} payload
 * @param {number} [maxBytes=524288]
 */
export function capStructuredContent(payload, maxBytes = MAX_STRUCTURED_CONTENT_BYTES) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const limit = Math.max(1024, Math.min(MAX_STRUCTURED_CONTENT_BYTES, toFiniteNum(maxBytes, MAX_STRUCTURED_CONTENT_BYTES)));
  try {
    const raw = JSON.stringify(payload);
    if (Buffer.byteLength(raw, 'utf8') <= limit) {
      return payload;
    }
    return {
      kind: typeof payload.kind === 'string' ? payload.kind : 'truncated_payload',
      truncated: true,
      maxBytes: limit,
    };
  } catch {
    return { kind: 'invalid_payload', truncated: true, maxBytes: limit };
  }
}

/**
 * Collects a fast, non-blocking telemetry snapshot for the compact Context / RAM / GPU / CPU pills.
 *
 * @param {object} [opts={}]
 */
export async function collectTelemetryPillsSnapshot(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const rawState = typeof safeOpts.loadRawState === 'function'
    ? (safeOpts.loadRawState() || {})
    : (safeOpts.rawState && typeof safeOpts.rawState === 'object' ? safeOpts.rawState : {});
  const lang = normalizeLang(rawState?.uiLanguage, 'ru');
  const wsRoot = typeof safeOpts.wsRoot === 'string' ? safeOpts.wsRoot : '';
  const cacheDir = typeof safeOpts.cacheDir === 'string' ? safeOpts.cacheDir : '';
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT);

  // 1. Context window fill + KV-prefix warmth
  const thresholdTokens = clampNum(rawState?.compactionTokenThreshold, 16_000, 1_000_000, 120_000);
  let context = {
    available: false,
    tokens: 0,
    thresholdTokens,
    fillPercent: 0,
    epoch: 1,
    kvStatus: 'cold',
    kvRemainingSec: 0,
    driftCount: 0,
  };

  try {
    let checkCompactionFn = typeof safeOpts.checkHistoryCompaction === 'function'
      ? safeOpts.checkHistoryCompaction
      : null;
    if (!checkCompactionFn && !isTestEnv) {
      const compMod = await getHistoryCompactorLazy();
      if (typeof compMod?.checkHistoryCompaction === 'function') {
        checkCompactionFn = compMod.checkHistoryCompaction;
      }
    }
    if (checkCompactionFn) {
      const comp = await checkCompactionFn({
        readOnly: true,
        thresholdTokens,
        workspaceRoot: wsRoot,
      });
      if (comp && typeof comp === 'object') {
        const tokens = Math.max(0, Math.round(toFiniteNum(comp.tokensInEpoch ?? comp.lastPromptTokens, 0)));
        const effThresh = clampNum(comp.thresholdTokens, 16_000, 1_000_000, thresholdTokens);
        const fillPercent = clampNum(
          comp.fillPercent ?? (effThresh > 0 ? Math.round((tokens / effThresh) * 100) : 0),
          0,
          100,
          0
        );
        context = {
          ...context,
          available: tokens > 0 || Number(comp.lastPromptTokens || 0) > 0,
          tokens,
          thresholdTokens: effThresh,
          fillPercent,
          epoch: Math.max(1, Math.round(toFiniteNum(comp.epoch, 1))),
        };
      }
    }
  } catch {}

  try {
    let warmthFn = typeof safeOpts.computeCacheWarmthStatus === 'function'
      ? safeOpts.computeCacheWarmthStatus
      : null;
    if (!warmthFn && !isTestEnv) {
      const qpMod = await getQuotaPacerLazy();
      if (typeof qpMod?.computeCacheWarmthStatus === 'function') {
        warmthFn = qpMod.computeCacheWarmthStatus;
      }
    }
    if (warmthFn) {
      const warmth = warmthFn({ cacheDir });
      if (warmth && typeof warmth === 'object') {
        context.kvStatus = warmth.status === 'warm' || warmth.status === 'cooling' ? warmth.status : 'cold';
        context.kvRemainingSec = Math.max(0, Math.round(toFiniteNum(warmth.remainingSeconds, 0)));
        context.driftCount = Math.max(0, Math.round(toFiniteNum(warmth.driftCount, 0)));
      }
    }
  } catch {}

  // 2. RAM cache metrics
  const rawRam = safeOpts.ramStats && typeof safeOpts.ramStats === 'object'
    ? safeOpts.ramStats
    : (typeof safeOpts.engine?.getStats === 'function' ? safeOpts.engine.getStats() : {});
  const workspacesArr = Array.isArray(rawRam?.workspaces) ? rawRam.workspaces : [];
  const filesCount = workspacesArr.reduce((acc, w) => acc + Math.max(0, Math.round(toFiniteNum(w?.filesCount ?? w?.files, 0))), 0);
  const ramUsedMb = Number(Math.max(0, toFiniteNum(rawRam?.cacheUsedMb ?? rawRam?.usedMb, 0)).toFixed(1));
  const ramBudgetMb = Math.max(512, Math.round(toFiniteNum(rawRam?.budgetMb, 4096)));
  const rawHitRate = toFiniteNum(rawRam?.hitRatePercent ?? rawRam?.hitRatePct ?? rawRam?.hitRate, 0);
  const hitRatePct = rawHitRate > 0 && rawHitRate <= 1
    ? Math.round(rawHitRate * 100)
    : clampNum(Math.round(rawHitRate), 0, 100, 0);
  const ram = {
    enabled: rawState?.ramCacheEnabled !== false,
    usedMb: ramUsedMb,
    budgetMb: ramBudgetMb,
    hitRatePct,
    workspacesCount: workspacesArr.length,
    filesCount,
  };

  // 3. GPU VRAM & Ollama status (non-blocking)
  const gpuCfg = loadGpuConfig(rawState);
  let gpu = {
    enabled: Boolean(gpuCfg?.gpuEnabled),
    available: false,
    model: String(gpuCfg?.gpuChatModel || ''),
    usedMb: 0,
    totalMb: Math.max(0, Math.round(toFiniteNum(gpuCfg?.gpuMaxVramMb, 0))),
    tempC: 0,
    utilPct: 0,
    loadedModels: [],
  };
  try {
    let gpuSnap = null;
    if (typeof safeOpts.getGpuStatusSnapshot === 'function') {
      gpuSnap = await safeOpts.getGpuStatusSnapshot({ probeTimeoutMs: 350 });
    } else if (!isTestEnv && gpu.enabled && typeof safeOpts.getLocalGpu === 'function') {
      const localGpu = await safeOpts.getLocalGpu();
      if (typeof localGpu?.getGpuStatusSnapshot === 'function') {
        gpuSnap = await localGpu.getGpuStatusSnapshot({ probeTimeoutMs: 350 });
      }
    }
    if (gpuSnap && typeof gpuSnap === 'object') {
      const hw = gpuSnap.hardware && typeof gpuSnap.hardware === 'object' ? gpuSnap.hardware : {};
      const live = gpuSnap.liveStream?.latest && typeof gpuSnap.liveStream.latest === 'object' ? gpuSnap.liveStream.latest : {};
      const loaded = Array.isArray(gpuSnap.loadedModels)
        ? gpuSnap.loadedModels.map((m) => String(m?.name || m?.model || m || '')).filter(Boolean).slice(0, 4)
        : [];
      const totalMb = Math.max(0, Math.round(toFiniteNum(live.totalMb ?? hw.totalMb ?? gpuCfg?.gpuMaxVramMb, 0)));
      const usedMb = Math.max(0, Math.round(toFiniteNum(live.usedMb ?? hw.usedMb ?? gpuSnap.ollamaLoadedVramMb, 0)));
      gpu = {
        enabled: gpuSnap.enabled !== undefined ? Boolean(gpuSnap.enabled) : gpu.enabled,
        available: Boolean(hw.available || gpuSnap.ollamaRunning || loaded.length > 0),
        model: loaded[0] || String(gpuSnap.chatModel || gpuCfg?.gpuChatModel || ''),
        usedMb,
        totalMb,
        tempC: Math.max(0, Math.round(toFiniteNum(live.tempC ?? hw.tempC, 0))),
        utilPct: clampNum(Math.round(toFiniteNum(live.utilPct ?? hw.utilPct, 0)), 0, 100, 0),
        loadedModels: loaded,
      };
    }
  } catch {}

  // 4. CPU worker pool metrics (0 VRAM)
  let cpu = {
    activeWorkers: 0,
    maxThreads: 1,
    logicalCores: 1,
    avgLoadPct: 0,
    queueDepth: 0,
  };
  try {
    if (typeof safeOpts.getCpuStatusSnapshot === 'function') {
      const snap = safeOpts.getCpuStatusSnapshot(rawState);
      if (snap && typeof snap === 'object') {
        const hw = snap.hardware && typeof snap.hardware === 'object' ? snap.hardware : {};
        const pool = snap.pool && typeof snap.pool === 'object' ? snap.pool : {};
        const perCore = Array.isArray(hw.perCorePct) ? hw.perCorePct.filter((n) => Number.isFinite(Number(n))) : [];
        const avgLoadPct = perCore.length > 0
          ? clampNum(Math.round(perCore.reduce((s, n) => s + Number(n), 0) / perCore.length), 0, 100, 0)
          : 0;
        cpu = {
          activeWorkers: Math.max(0, Math.round(toFiniteNum(pool.busyWorkers ?? pool.activeWorkers ?? pool.workers, 0))),
          maxThreads: Math.max(1, Math.round(toFiniteNum(hw.effectiveMaxThreads ?? pool.maxThreads, 1))),
          logicalCores: Math.max(1, Math.round(toFiniteNum(hw.logicalCores, 1))),
          avgLoadPct,
          queueDepth: Math.max(0, Math.round(toFiniteNum(pool.queueLength ?? pool.queuedTasks, 0))),
        };
      }
    }
  } catch {}

  return {
    kind: 'tunnel_telemetry_pills',
    version: 1,
    lang,
    updatedAt: new Date().toISOString(),
    context,
    ram,
    gpu,
    cpu,
  };
}
