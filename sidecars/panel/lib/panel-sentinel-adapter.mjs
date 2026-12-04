/**
 * @file panel-sentinel-adapter.mjs
 * @description Background Sentinel panel status adapter and finding normalization.
 */

import { postRamDaemonJson, readRamDaemonCandidates } from './panel-state-skills.mjs';

const SENTINEL_PANEL_CACHE_TTL_MS = 2200;

export const sentinelPanelCache = { ts: 0, epoch: 0, wsKey: '', enabled: null, shadowTests: null, value: null };
const inFlightSentinelFetches = new Map();

export function invalidateSentinelPanelCache() {
  sentinelPanelCache.epoch = (Number(sentinelPanelCache.epoch) || 0) + 1;
  sentinelPanelCache.ts = 0;
  sentinelPanelCache.value = null;
  inFlightSentinelFetches.clear();
}

function resolveSentinelOverrideCacheKey(currentState = {}) {
  const st = currentState && typeof currentState === 'object' ? currentState : {};
  return {
    enabled: typeof st.sentinelEnabled === 'boolean' ? st.sentinelEnabled : null,
    shadowTests: typeof st.sentinelShadowTests === 'boolean' ? st.sentinelShadowTests : null,
  };
}

export function writeSentinelPanelCache(wsRoot, currentState = {}, value = null) {
  const { enabled, shadowTests } = resolveSentinelOverrideCacheKey(currentState);
  sentinelPanelCache.epoch = (Number(sentinelPanelCache.epoch) || 0) + 1;
  Object.assign(sentinelPanelCache, {
    ts: Date.now(),
    wsKey: normDaemonWsKey(wsRoot) || '',
    enabled,
    shadowTests,
    value,
  });
}

let coreBackgroundSentinel = null;

export async function getBackgroundSentinelMod() {
  if (coreBackgroundSentinel) return coreBackgroundSentinel;
  try {
    coreBackgroundSentinel = await import('../../../core/background-sentinel.mjs');
    return coreBackgroundSentinel;
  } catch {
    return null;
  }
}

function buildDefaultSentinelSnapshot(currentState = {}) {
  const st = currentState && typeof currentState === 'object' ? currentState : {};
  const enabled = st.sentinelEnabled !== false;
  return {
    ok: true,
    enabled,
    state: st.sentinelEnabled === false ? 'disabled' : 'idle',
    currentTaskRu: st.sentinelEnabled === false ? 'Выключен' : 'Ожидание простоя',
    currentTaskEn: st.sentinelEnabled === false ? 'Disabled' : 'Waiting for idle',
    preemptedCount: 0,
    speculativeHits: 0,
    shadowGuard: {
      status: 'healthy',
      errorCount: 0,
      warnCount: 0,
      cloneCount: 0,
      clonePairs: [],
      issues: [],
      coChangeAlerts: [],
    },
    bugBot: {
      findingsCount: 0,
      findings: [],
    },
    symbolCards: {
      indexedFiles: 0,
      totalEligibleFiles: 0,
      coveragePct: 0,
      lastFile: '',
    },
    shadowTests: {
      enabled: Boolean(st.sentinelShadowTests),
      lastStatus: 'idle',
      lastSummaryRu: 'Выкл (предохранитель)',
      lastSummaryEn: 'Off (safety guard)',
    },
  };
}

export function normalizeSentinelSnapshotPayload(rawSnap, currentState = {}) {
  const st = currentState && typeof currentState === 'object' ? currentState : {};
  const explicitDisabled = st.sentinelEnabled === false;
  const explicitEnabled = st.sentinelEnabled === true;
  const hasExplicitShadowTests = typeof st.sentinelShadowTests === 'boolean';
  const base = buildDefaultSentinelSnapshot(st);
  if (!rawSnap || typeof rawSnap !== 'object') return base;
  const src = rawSnap.sentinel && typeof rawSnap.sentinel === 'object' ? rawSnap.sentinel : rawSnap;
  const srcDisabled = src.enabled === false || String(src.state || '').trim().toLowerCase() === 'disabled';
  const overrideStaleDisabled = explicitEnabled && srcDisabled;
  const effectiveDisabled = explicitDisabled || (srcDisabled && !overrideStaleDisabled);
  const effectiveState = effectiveDisabled
    ? 'disabled'
    : (overrideStaleDisabled ? 'idle' : String(src.state || base.state || 'idle').trim().toLowerCase());
  const srcTaskRu = typeof src.currentTaskRu === 'string' && src.currentTaskRu.trim() ? src.currentTaskRu : '';
  const srcTaskEn = typeof src.currentTaskEn === 'string' && src.currentTaskEn.trim() ? src.currentTaskEn : '';

  let currentTaskRu = srcTaskRu;
  let currentTaskEn = srcTaskEn;
  if (effectiveDisabled) {
    currentTaskRu = 'Выключен';
    currentTaskEn = 'Disabled';
  } else if (overrideStaleDisabled) {
    currentTaskRu = 'Ожидание простоя';
    currentTaskEn = 'Waiting for idle';
  } else if (effectiveState === 'idle') {
    currentTaskRu = srcTaskRu || 'Ожидание простоя';
    currentTaskEn = srcTaskEn || 'Waiting for idle';
  }

  return {
    ...base,
    ...src,
    ok: true,
    ...(effectiveDisabled ? { enabled: false, state: 'disabled' } : {}),
    ...(overrideStaleDisabled ? { enabled: true, state: 'idle' } : {}),
    currentTaskRu,
    currentTaskEn,
    shadowGuard: {
      ...base.shadowGuard,
      ...(src.shadowGuard && typeof src.shadowGuard === 'object' ? src.shadowGuard : {}),
    },
    bugBot: {
      ...base.bugBot,
      ...(src.bugBot && typeof src.bugBot === 'object' ? src.bugBot : {}),
    },
    symbolCards: {
      ...base.symbolCards,
      ...(src.symbolCards && typeof src.symbolCards === 'object' ? src.symbolCards : {}),
    },
    shadowTests: {
      ...base.shadowTests,
      ...(src.shadowTests && typeof src.shadowTests === 'object' ? src.shadowTests : {}),
      ...(hasExplicitShadowTests ? { enabled: Boolean(st.sentinelShadowTests) } : {}),
    },
  };
}

function normDaemonWsKey(raw = '') {
  const clean = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function prioritizeRamDaemonCandidatesForWorkspace(candidates = [], wsRoot = '') {
  const list = Array.isArray(candidates) ? candidates : [];
  const targetKey = normDaemonWsKey(wsRoot);
  if (!targetKey || list.length <= 1) return list;
  const matched = [];
  const rest = [];
  for (const inst of list) {
    if (!inst || typeof inst !== 'object') continue;
    const wsEntries = [];
    if (Array.isArray(inst.workspaces)) {
      for (const w of inst.workspaces) {
        if (typeof w === 'string') wsEntries.push(w);
        else if (w && typeof w === 'object') wsEntries.push(w.rootDir || w.workspaceRoot || w.path || '');
      }
    }
    if (typeof inst.workspaceRoot === 'string') wsEntries.push(inst.workspaceRoot);
    const ownsWs = wsEntries.some((entry) => normDaemonWsKey(entry) === targetKey);
    if (ownsWs) matched.push(inst);
    else rest.push(inst);
  }
  return matched.length > 0 ? [...matched, ...rest] : list;
}

export async function fetchSentinelPanelStatus(wsRoot, currentState = {}, { force = false } = {}) {
  const st = currentState && typeof currentState === 'object' ? currentState : {};
  const { enabled, shadowTests } = resolveSentinelOverrideCacheKey(st);
  const wsKey = normDaemonWsKey(wsRoot) || '';
  const now = Date.now();
  if (
    !force &&
    sentinelPanelCache.value &&
    sentinelPanelCache.wsKey === wsKey &&
    sentinelPanelCache.enabled === enabled &&
    sentinelPanelCache.shadowTests === shadowTests &&
    now - sentinelPanelCache.ts < SENTINEL_PANEL_CACHE_TTL_MS
  ) {
    return sentinelPanelCache.value;
  }

  if (force) {
    sentinelPanelCache.epoch = (Number(sentinelPanelCache.epoch) || 0) + 1;
    inFlightSentinelFetches.clear();
  }

  const startEpoch = Number(sentinelPanelCache.epoch) || 0;
  const startTs = Number(sentinelPanelCache.ts) || 0;
  const inflightKey = `${wsKey}|${enabled}|${shadowTests}|${startEpoch}`;
  if (!force && inFlightSentinelFetches.has(inflightKey)) {
    return inFlightSentinelFetches.get(inflightKey);
  }

  const commitIfFresh = (value) => {
    const curEpoch = Number(sentinelPanelCache.epoch) || 0;
    const curTs = Number(sentinelPanelCache.ts) || 0;
    if (curEpoch === startEpoch && (startTs === 0 ? curTs === 0 : curTs === startTs)) {
      sentinelPanelCache.epoch = curEpoch + 1;
      Object.assign(sentinelPanelCache, { ts: Date.now(), wsKey, enabled, shadowTests, value });
    }
  };

  const task = (async () => {
    if (!(process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1' && !process.env.TUNNEL_CACHE_DIR)) {
      try {
        const candidates = prioritizeRamDaemonCandidatesForWorkspace(readRamDaemonCandidates(), wsRoot);
        const daemonRes = await postRamDaemonJson('/sentinel/status', { wsPath: wsRoot }, 400, { candidates });
        if (daemonRes && daemonRes.ok) {
          const normalized = normalizeSentinelSnapshotPayload(daemonRes, st);
          commitIfFresh(normalized);
          return normalized;
        }
      } catch {}
    }

    try {
      const sentinelMod = await getBackgroundSentinelMod();
      const reader =
        sentinelMod?.readCachedSentinelSnapshot ||
        sentinelMod?.default?.readCachedSentinelSnapshot ||
        sentinelMod?.sentinel?.readCachedSentinelSnapshot;
      if (typeof reader === 'function') {
        const cachedSnap = await reader(wsRoot, st);
        if (cachedSnap && typeof cachedSnap === 'object') {
          const normalized = normalizeSentinelSnapshotPayload(cachedSnap, st);
          commitIfFresh(normalized);
          return normalized;
        }
      }
    } catch {}

    const fallback = buildDefaultSentinelSnapshot(st);
    commitIfFresh(fallback);
    return fallback;
  })();

  inFlightSentinelFetches.set(inflightKey, task);
  try {
    return await task;
  } finally {
    if (inFlightSentinelFetches.get(inflightKey) === task) {
      inFlightSentinelFetches.delete(inflightKey);
    }
  }
}
