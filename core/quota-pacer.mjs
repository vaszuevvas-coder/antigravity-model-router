/**
 * @file quota-pacer.mjs
 * @description Предиктор скорости расхода квоты (`Quota Burn-Rate Pacer`) и аудитор стабильности префикса Gemini 4.
 * Анализирует скользящее окно вызовов за 30 и 60 минут с учётом тарифа (`pro` / `ultra`) и весов моделей,
 * а также отслеживает дрейф статического префикса `>=4096` токенов (не дублируя метрику `% Implicit Cache`).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJsonSync, safeReadJsonSync, withFileLockSync } from './safe-json.mjs';
import { pruneObjectMapByTimestamp, resolveTunnelCacheDir } from './cache-dir.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const getDefaultCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TIER_WEIGHTS = {
  helium: 0.75,
  hydrogen: 1.0,
  orchestrator: 1.35,
  orchestrator_neon: 1.35,
  orchestrator_carbon: 1.75,
  neon: 2.2,
  claude_sonnet: 2.2,
  carbon: 3.5,
  claude_opus: 3.8,
  unknown: 1.4,
};

const THINKING_MULTIPLIERS = {
  low: 0.78,
  medium: 1.0,
  high: 1.15,
  xhigh: 1.32,
};

function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

function asStr(val, maxLen = 1024) {
  if (typeof val !== 'string') return '';
  return val.replace(/\0/g, '').slice(0, maxLen);
}

function parseValidTimestamp(raw, fallback = Date.now()) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }
  return fallback;
}

function matchThinkingToken(str = '') {
  if (!str) return '';
  if (/(?:^|[^a-zа-яё])(xhigh|x-high|extra[\s_-]*high|extra|max|сверхвысокий)(?=$|[^a-zа-яё])/i.test(str)) return 'xhigh';
  if (/(?:^|[^a-zа-яё])(high|высокий)(?=$|[^a-zа-яё])/i.test(str)) return 'high';
  if (/(?:^|[^a-zа-яё])(low|minimal|низкий)(?=$|[^a-zа-яё])/i.test(str)) return 'low';
  if (/(?:^|[^a-zа-яё])(medium|средний)(?=$|[^a-zа-яё])/i.test(str)) return 'medium';
  return '';
}

function normalizeThinkingKey(rawThinking = '', fallbackStr = '') {
  const primary = matchThinkingToken(asStr(rawThinking, 32).toLowerCase());
  if (primary) return primary;
  return matchThinkingToken(asStr(fallbackStr, 96).toLowerCase());
}

function normalizeTierKey(rawTier = '') {
  const s = asStr(rawTier, 96).toLowerCase();
  if (!s) return 'unknown';
  if (s.includes('orchestrator') || s.includes('оркестратор')) {
    if (s.includes('carbon') || s.includes('карбон')) return 'orchestrator_carbon';
    if (s.includes('neon') || s.includes('неон')) return 'orchestrator_neon';
    return 'orchestrator';
  }
  if (s.includes('carbon') || s.includes('карбон')) return 'carbon';
  if (s.includes('neon') || s.includes('неон')) return 'neon';
  if (s.includes('helium') || s.includes('гелий')) return 'helium';
  if (s.includes('hydrogen') || s.includes('водород')) return 'hydrogen';
  if (s.includes('claude')) {
    if (s.includes('opus')) return 'claude_opus';
    if (s.includes('sonnet')) return 'claude_sonnet';
  }
  return 'unknown';
}

function canonicalizeCooldownKey(rawModelOrTier = '') {
  const trimmed = asStr(rawModelOrTier, 96).trim().toLowerCase();
  if (!trimmed || BLOCKED_KEYS.has(trimmed)) return trimmed;

  const tier = normalizeTierKey(trimmed);
  if (tier.startsWith('orchestrator')) return tier;

  const think = normalizeThinkingKey('', trimmed);
  if (tier === 'helium') {
    return think ? `gemini-helium-${think}` : 'helium';
  }
  if (tier === 'hydrogen' || tier === 'neon' || tier === 'carbon') {
    if (trimmed.includes('gemini') || think) {
      return `gemini-4-${tier}-${think || 'medium'}`;
    }
    return tier;
  }

  if (/^[a-z0-9_-]+$/.test(trimmed)) return trimmed;

  return trimmed
    .replace(/[().·•/]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || trimmed;
}

function resolveCachePaths(cacheDir = '', { createDir = true } = {}) {
  const baseCache = asStr(cacheDir, 1024).trim() ? resolve(asStr(cacheDir, 1024).trim()) : getDefaultCacheDir();
  if (createDir && !existsSync(baseCache)) mkdirSync(baseCache, { recursive: true });
  return {
    quotaFile: join(baseCache, 'quota-pacer.json'),
    prefixFile: join(baseCache, 'prefix-stability.json'),
    comboFile: join(baseCache, 'combo-cooldowns.json'),
  };
}

export const DEFAULT_COMBO_CHAINS = {
  deep_architect: ['orchestrator_carbon', 'orchestrator_neon', 'gemini-4-neon-high', 'gemini-helium-xhigh', 'gemini-helium-high', 'gemini-4-hydrogen-high'],
  daily_coding: ['gemini-helium-medium', 'gemini-helium-high', 'orchestrator_neon', 'gemini-4-neon-medium', 'gemini-4-hydrogen-medium'],
  swarm_worker: ['gemini-helium-medium', 'gemini-helium-high', 'gemini-4-neon-medium', 'gemini-4-hydrogen-medium'],
  budget_fast: ['gemini-helium-medium', 'gemini-helium-low', 'gemini-4-hydrogen-medium', 'local_ollama'],
};

const QUOTA_PACER_SCHEMA_VERSION = 2;
const QUOTA_WINDOW_HOURS = 5;
const QUOTA_WINDOW_MS = QUOTA_WINDOW_HOURS * 60 * 60 * 1000;

/**
 * Регистрирует ход пользователя в скользящем буфере последних 5 часов.
 * @param {object} [opts={}]
 * @returns {{ ok: boolean, samplesCount: number }}
 */
export function recordQuotaTurnSample(opts = {}) {
  const safeOpts = asObj(opts);
  const { quotaFile } = resolveCachePaths(safeOpts.cacheDir);
  const nowMs = parseValidTimestamp(safeOpts.ts, Date.now());
  const rawModelRef = safeOpts.tier || safeOpts.modelTier || safeOpts.modelName || 'hydrogen';
  const tier = normalizeTierKey(rawModelRef);
  const thinkingLevel = normalizeThinkingKey(safeOpts.thinkingLevel, safeOpts.modelName || '');
  const convoId = asStr(safeOpts.convoId, 96).trim() || 'default';
  const tokens = Math.max(0, Math.round(Number(safeOpts.tokens) || 0));
  const isSubagent = Boolean(safeOpts.isSubagent);

  let count = 0;
  withFileLockSync(quotaFile, () => {
    const doc = safeReadJsonSync(
      quotaFile,
      () => ({ schemaVersion: QUOTA_PACER_SCHEMA_VERSION, samples: [] }),
      { selfHeal: false, throwOnIoError: true }
    );
    // Discard pre-v2 samples inflated by per-tool-step counting inside hook-runner
    const prev = doc?.schemaVersion === QUOTA_PACER_SCHEMA_VERSION && Array.isArray(doc?.samples) ? doc.samples : [];
    const cutoff = nowMs - QUOTA_WINDOW_MS;
    const kept = prev.filter((s) => s && typeof s.ts === 'number' && s.ts >= cutoff);
    const entry = thinkingLevel ? { ts: nowMs, tier, thinkingLevel, convoId, tokens } : { ts: nowMs, tier, convoId, tokens };
    if (isSubagent) entry.isSubagent = true;
    kept.push(entry);
    const bounded = kept.slice(-600);
    count = bounded.length;
    atomicWriteJsonSync(quotaFile, { schemaVersion: QUOTA_PACER_SCHEMA_VERSION, samples: bounded });
  });
  return { ok: true, samplesCount: count };
}

/**
 * Рассчитывает локальную оценку расхода квоты за скользящее 5-часовое окно (плюс темп за 30/60 мин)
 * и формирует честный прогноз на +1 час и совет на русском/английском.
 * @param {Array<object>|null} [eventsOrSamples=null]
 * @param {object} [state={}]
 * @returns {object}
 */
export function computeQuotaBurnForecast(eventsOrSamples = null, state = {}) {
  const safeState = asObj(state);
  const nowMs = parseValidTimestamp(safeState.nowMs, Date.now());
  let samples = [];

  if (Array.isArray(eventsOrSamples)) {
    samples = eventsOrSamples;
  } else if (eventsOrSamples !== null && eventsOrSamples !== undefined) {
    samples = [];
  } else {
    const baseCache = asStr(safeState.cacheDir, 1024).trim()
      ? resolve(asStr(safeState.cacheDir, 1024).trim())
      : getDefaultCacheDir();
    const qFile = join(baseCache, 'quota-pacer.json');
    if (existsSync(qFile)) {
      const doc = safeReadJsonSync(qFile, () => ({ schemaVersion: QUOTA_PACER_SCHEMA_VERSION, samples: [] }), { selfHeal: false });
      if (doc?.schemaVersion === QUOTA_PACER_SCHEMA_VERSION && Array.isArray(doc?.samples)) {
        samples = doc.samples;
      } else {
        // Migrate legacy bloated per-step cache file cleanly
        samples = [];
        try {
          withFileLockSync(qFile, () => {
            if (!existsSync(qFile)) return;
            const latest = safeReadJsonSync(qFile, () => null, { selfHeal: false, throwOnIoError: true });
            if (latest?.schemaVersion === QUOTA_PACER_SCHEMA_VERSION && Array.isArray(latest?.samples)) {
              samples = latest.samples;
              return;
            }
            atomicWriteJsonSync(qFile, { schemaVersion: QUOTA_PACER_SCHEMA_VERSION, samples: [] });
          }, { createDir: false });
        } catch {}
      }
    }
  }

  const win30Start = nowMs - 30 * 60 * 1000;
  const win60Start = nowMs - 60 * 60 * 1000;
  const win5hStart = nowMs - QUOTA_WINDOW_MS;
  let turnsLast30m = 0;
  let turnsLast60m = 0;
  let turnsLast5h = 0;
  let subagentTurnsLast60m = 0;
  let subagentTurnsLast5h = 0;
  let userTurnsLast60m = 0;
  let userTurnsLast5h = 0;
  let weight30m = 0;
  let weight60m = 0;
  let weight5h = 0;
  let oldestSampleTs = Infinity;
  const tierCounts = new Map();
  const rawSlots = Array.from({ length: 5 }, (_, index) => ({
    index,
    turns: 0,
    weight: 0,
    tiers: Object.create(null),
  }));

  for (const raw of samples) {
    if (!raw || typeof raw !== 'object') continue;
    const ts = Number(raw.ts || 0);
    if (!Number.isFinite(ts) || ts < win5hStart || ts > nowMs + 60_000) continue;
    if (ts < oldestSampleTs) oldestSampleTs = ts;
    const rawRef = raw.tier || raw.modelTier || raw.modelName || 'hydrogen';
    const tierKey = normalizeTierKey(rawRef);
    const thinkingKey = normalizeThinkingKey(raw.thinkingLevel, raw.modelName || '');
    const mult = thinkingKey && Object.hasOwn(THINKING_MULTIPLIERS, thinkingKey) ? THINKING_MULTIPLIERS[thinkingKey] : 1.0;
    const weight = (TIER_WEIGHTS[tierKey] || TIER_WEIGHTS.unknown) * mult;
    const isSub = Boolean(raw.isSubagent);
    turnsLast5h += 1;
    if (isSub) {
      subagentTurnsLast5h += 1;
    } else {
      userTurnsLast5h += 1;
    }
    weight5h += weight;
    tierCounts.set(tierKey, (tierCounts.get(tierKey) || 0) + 1);
    const slotIdx = Math.min(4, Math.max(0, Math.floor((ts - win5hStart) / 3_600_000)));
    rawSlots[slotIdx].turns += 1;
    rawSlots[slotIdx].weight += weight;
    if (!BLOCKED_KEYS.has(tierKey)) {
      rawSlots[slotIdx].tiers[tierKey] = (rawSlots[slotIdx].tiers[tierKey] || 0) + 1;
    }
    if (ts >= win60Start) {
      turnsLast60m += 1;
      if (isSub) {
        subagentTurnsLast60m += 1;
      } else {
        userTurnsLast60m += 1;
      }
      weight60m += weight;
    }
    if (ts >= win30Start) {
      turnsLast30m += 1;
      weight30m += weight;
    }
  }

  let dominantTier = 'hydrogen';
  let topCnt = 0;
  for (const [k, cnt] of tierCounts.entries()) {
    if (cnt > topCnt) {
      topCnt = cnt;
      dominantTier = k;
    }
  }

  const isUltra = safeState.subscriptionTier === 'ultra';
  // Realistic local turn-weight budgets over a 5h rolling window + 1h burst ceiling
  const hourlyCeiling = isUltra ? 95 : 38;
  const window5hCeiling = isUltra ? 240 : 75;
  const burnRatePerHour = Number(Math.max(weight60m, weight30m * 1.85).toFixed(1));
  const utilizationPct = Math.min(100, Math.round((weight5h / window5hCeiling) * 100));
  const projectedPct = turnsLast5h > 0
    ? Math.min(100, Math.max(utilizationPct, Math.round(((weight5h + burnRatePerHour) / window5hCeiling) * 100)))
    : 0;

  let status = 'calm';
  if (utilizationPct >= 80 || weight30m >= hourlyCeiling * 0.52 || burnRatePerHour >= hourlyCeiling * 0.95) {
    status = 'critical';
  } else if (utilizationPct >= 45 || projectedPct >= 75 || weight30m >= hourlyCeiling * 0.28) {
    status = 'elevated';
  }

  const remaining5hBudget = Math.max(0, window5hCeiling - weight5h);
  const nextRecoveryMinutes = turnsLast5h > 0 && Number.isFinite(oldestSampleTs)
    ? Math.max(1, Math.min(300, Math.ceil((oldestSampleTs + QUOTA_WINDOW_MS - nowMs) / 60_000)))
    : 0;
  const safeTurnsRemaining = Math.max(0, Math.floor(remaining5hBudget / TIER_WEIGHTS.hydrogen));
  const neonTurnsRemaining = Math.max(0, Math.floor(remaining5hBudget / TIER_WEIGHTS.neon));
  const carbonTurnsRemaining = Math.max(0, Math.floor(remaining5hBudget / TIER_WEIGHTS.carbon));
  const remainingWeight = Number(remaining5hBudget.toFixed(1));
  const hourlySlots = rawSlots.map((s) => ({
    index: s.index,
    turns: s.turns,
    weight: Number(s.weight.toFixed(1)),
    loadPct: s.turns > 0 ? Math.min(100, Math.max(4, Math.round((s.weight / hourlyCeiling) * 100))) : 0,
    tiers: { ...s.tiers },
  }));
  const tierBreakdown = Object.fromEntries(
    Array.from(tierCounts.entries()).sort((a, b) => b[1] - a[1])
  );
  const estimatedMinutesLeft = remaining5hBudget <= 0
    ? 0
    : (burnRatePerHour > 0
      ? Math.max(5, Math.min(300, Math.round((remaining5hBudget / burnRatePerHour) * 60)))
      : 300);

  let recommendationRu = 'Темп квоты спокойный — можно работать в обычном режиме.';
  let recommendationEn = 'Quota burn rate is calm — normal workflow pace is safe.';
  if (status === 'critical') {
    recommendationRu = isUltra
      ? 'Высокий темп расхода: перенесите рутинные S/M правки на Helium или сделайте паузу между тяжёлыми прогонами.'
      : 'Критический темп расхода на Pro: переключите рутину S/M на Helium / Orchestrator (Neon), чтобы сберечь лимит.';
    recommendationEn = isUltra
      ? 'High burn rate: offload routine S/M edits to Helium or pause between heavy runs.'
      : 'Critical burn rate on Pro: switch S/M routine work to Helium / Orchestrator (Neon) to protect quota.';
  } else if (status === 'elevated') {
    recommendationRu = isUltra
      ? 'Повышенный темп: Orchestrator (Carbon) экономит квоту на правках за счёт авто-передачи на Helium.'
      : 'Повышенный темп квоты: для мелких правок лучше использовать Helium вместо ручного Neon/Carbon.';
    recommendationEn = isUltra
      ? 'Elevated burn rate: Orchestrator (Carbon) saves quota by routing edits to Helium.'
      : 'Elevated burn rate: prefer Helium over manual Neon/Carbon for small edits.';
  }

  return {
    ok: true,
    status,
    windowHours: QUOTA_WINDOW_HOURS,
    window5hCeiling,
    weight5h: Number(weight5h.toFixed(1)),
    turnsLast30m,
    turnsLast60m,
    turnsLast5h,
    subagentTurnsLast60m,
    subagentTurnsLast5h,
    userTurnsLast60m,
    userTurnsLast5h,
    burnRatePerHour,
    utilizationPct,
    projectedPct,
    estimatedMinutesLeft,
    nextRecoveryMinutes,
    safeTurnsRemaining,
    neonTurnsRemaining,
    carbonTurnsRemaining,
    remainingWeight,
    hourlySlots,
    tierBreakdown,
    dominantTier,
    subscriptionTier: isUltra ? 'ultra' : 'pro',
    recommendationRu,
    recommendationEn,
  };
}

/**
 * Проверяет неизменность статического префикса диалога (Gemini 4 `>=4096` Implicit Cache Floor)
 * и отсутствие динамических меток времени внутри статической головы.
 * @param {object} [opts={}]
 * @returns {object}
 */
export function auditPrefixStability(opts = {}) {
  const isEn = String(opts?.lang || '').trim().toLowerCase() === 'en';
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    return { ok: false, stable: false, error: isEn ? 'Invalid auditPrefixStability arguments' : 'Некорректные параметры auditPrefixStability' };
  }
  const safeOpts = asObj(opts);
  const rawConvo = asStr(safeOpts.convoId, 96).trim();
  const convoId = rawConvo || 'default';
  if (BLOCKED_KEYS.has(convoId)) {
    return { ok: false, stable: false, error: isEn ? 'Invalid convoId' : 'Некорректный convoId' };
  }
  const staticPrefix = asStr(safeOpts.staticPrefix, 24_000);
  const dynamicTail = asStr(safeOpts.dynamicTail, 24_000);
  const prefixHash = createHash('sha1').update(staticPrefix).digest('hex').slice(0, 16);
  const hasVolatileLeak = /\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}|\b(?:updated|timestamp)\s*:\s*\d{6,}/i.test(staticPrefix);

  const { prefixFile } = resolveCachePaths(safeOpts.cacheDir);
  let drifted = false;
  let streakTurns = 1;
  let driftCount = 0;

  const prefixNowMs = parseValidTimestamp(safeOpts.nowMs, Date.now());
  withFileLockSync(prefixFile, () => {
    const doc = safeReadJsonSync(prefixFile, () => ({ convos: {} }), { selfHeal: false, throwOnIoError: true });
    const rawConvos = doc?.convos && typeof doc.convos === 'object' ? doc.convos : {};
    const convos = pruneObjectMapByTimestamp(rawConvos, {
      maxEntries: 64,
      maxAgeMs: 6 * 60 * 60 * 1000,
      now: prefixNowMs,
      getTs: (v) => Number(v?.ts || 0),
    });
    const prev = Object.hasOwn(convos, convoId) ? convos[convoId] : null;
    if (prev && prev.hash && prev.hash !== prefixHash) {
      drifted = true;
      streakTurns = 1;
      driftCount = Number(prev.driftCount || 0) + 1;
    } else if (prev) {
      streakTurns = Number(prev.streakTurns || 0) + 1;
      driftCount = Number(prev.driftCount || 0);
    }
    convos[convoId] = { hash: prefixHash, streakTurns, driftCount, ts: prefixNowMs };
    atomicWriteJsonSync(prefixFile, { convos });
  });

  const stable = !drifted && !hasVolatileLeak;
  let warningEn = '';
  if (hasVolatileLeak) {
    warningEn = 'Static prefix contains volatile timestamp/counter; move dynamic values to tail to preserve Implicit Cache.';
  } else if (drifted) {
    warningEn = `Static prefix hash drifted (drift #${driftCount}); keep head block immutable across turns.`;
  }

  return {
    ok: true,
    stable,
    drifted,
    hasVolatileLeak,
    prefixHash,
    prefixChars: staticPrefix.length,
    tailChars: dynamicTail.length,
    streakTurns,
    driftCount,
    warningEn,
  };
}

/**
 * Records a temporary cooldown for a model/provider that hit HTTP 429 or quota exhaustion (OmniRoute Combo pattern).
 */
export function recordComboProviderCooldown(opts = {}) {
  const {
    modelOrTier = '',
    reason = 'quota_429',
    cooldownMs = 15 * 60 * 1000,
    cacheDir = '',
    nowMs = Date.now(),
  } = asObj(opts);
  const rawModelKey = asStr(modelOrTier, 96).trim().toLowerCase();
  const modelKey = canonicalizeCooldownKey(rawModelKey);
  if (!rawModelKey || !modelKey || BLOCKED_KEYS.has(rawModelKey) || BLOCKED_KEYS.has(modelKey)) {
    return { ok: false, error: 'invalid_model_key' };
  }
  const safeNow = parseValidTimestamp(nowMs, Date.now());
  const safeCooldownMs = Math.max(1000, Math.min(24 * 60 * 60 * 1000, Number(cooldownMs) || 15 * 60 * 1000));
  const until = safeNow + safeCooldownMs;
  const cleanReason = asStr(reason, 64).trim() || 'quota_429';
  const { comboFile } = resolveCachePaths(cacheDir);

  withFileLockSync(comboFile, () => {
    const doc = safeReadJsonSync(comboFile, () => ({ cooldowns: {} }), { selfHeal: false, throwOnIoError: true });
    const next = {};
    for (const [k, v] of Object.entries(doc?.cooldowns && typeof doc.cooldowns === 'object' ? doc.cooldowns : {})) {
      const entryUntil = Number(v?.until);
      if (!k || BLOCKED_KEYS.has(k) || !v || !Number.isFinite(entryUntil) || entryUntil <= safeNow) continue;
      next[k] = v;
    }
    next[modelKey] = { model: modelKey, reason: cleanReason, hitAt: safeNow, until };
    atomicWriteJsonSync(comboFile, { cooldowns: next });
  });

  return { ok: true, model: modelKey, reason: cleanReason, hitAt: safeNow, until, cooldownMs: safeCooldownMs };
}

/**
 * Clears expired (or all, when resetAll=true) provider cooldown entries.
 */
export function clearExpiredComboCooldowns({ cacheDir = '', nowMs = Date.now(), resetAll = false } = {}) {
  const safeNow = parseValidTimestamp(nowMs, Date.now());
  const { comboFile } = resolveCachePaths(cacheDir, { createDir: false });
  if (!existsSync(comboFile)) {
    return { ok: true, activeCooldowns: [], clearedCount: 0 };
  }

  let clearedCount = 0;
  let activeCooldowns = [];
  withFileLockSync(comboFile, () => {
    if (!existsSync(comboFile)) {
      return;
    }
    const doc = safeReadJsonSync(comboFile, () => ({ cooldowns: {} }), { selfHeal: false, throwOnIoError: true });
    const prev = doc?.cooldowns && typeof doc.cooldowns === 'object' ? doc.cooldowns : {};
    const next = {};
    for (const [k, v] of Object.entries(prev)) {
      if (!k || BLOCKED_KEYS.has(k) || !v) continue;
      const entryUntil = Number(v?.until);
      if (resetAll || !Number.isFinite(entryUntil) || entryUntil <= safeNow) {
        clearedCount += 1;
      } else {
        next[k] = v;
      }
    }
    activeCooldowns = Object.values(next);
    if (clearedCount > 0) {
      atomicWriteJsonSync(comboFile, { cooldowns: next });
    }
  }, { createDir: false });

  return { ok: true, activeCooldowns, clearedCount };
}

/**
 * Resolves the highest-priority healthy model in an ordered failover combo chain.
 */
export function resolveComboFailoverTarget(opts = {}) {
  const {
    combo = 'daily_coding',
    customChain = null,
    cacheDir = '',
    nowMs = Date.now(),
    localGpuAvailable = false,
    subscriptionTier = '',
  } = asObj(opts);
  const safeNow = parseValidTimestamp(nowMs, Date.now());
  const comboName = asStr(combo, 48).trim() || 'daily_coding';
  const isProSub = asStr(subscriptionTier, 16).trim().toLowerCase() === 'pro';
  const rawChain = Array.isArray(customChain) && customChain.length > 0
    ? customChain.map((m) => asStr(m, 96).trim()).filter(Boolean)
    : (Object.hasOwn(DEFAULT_COMBO_CHAINS, comboName) ? [...DEFAULT_COMBO_CHAINS[comboName]] : [...DEFAULT_COMBO_CHAINS.daily_coding]);
  const filteredChain = isProSub ? rawChain.filter((c) => !c.toLowerCase().includes('carbon')) : rawChain;
  const chain = filteredChain.length > 0 ? filteredChain : ['gemini-4-neon-high', 'gemini-helium-medium'];

  const baseCache = asStr(cacheDir, 1024).trim() ? resolve(asStr(cacheDir, 1024).trim()) : getDefaultCacheDir();
  const comboFile = join(baseCache, 'combo-cooldowns.json');
  const activeMap = new Map();

  if (existsSync(comboFile)) {
    const doc = safeReadJsonSync(comboFile, () => ({ cooldowns: {} }), { selfHeal: false });
    for (const [k, v] of Object.entries(doc?.cooldowns && typeof doc.cooldowns === 'object' ? doc.cooldowns : {})) {
      const entryUntil = Number(v?.until);
      if (k && !BLOCKED_KEYS.has(k) && v && Number.isFinite(entryUntil) && entryUntil > safeNow) {
        const rawLow = k.toLowerCase();
        const canon = canonicalizeCooldownKey(rawLow);
        activeMap.set(rawLow, v);
        if (canon && !BLOCKED_KEYS.has(canon) && !activeMap.has(canon)) {
          activeMap.set(canon, v);
        }
      }
    }
  }

  const skippedOnCooldown = [];
  let selected = '';
  for (const candidate of chain) {
    const low = candidate.toLowerCase();
    if (low === 'local_ollama' && !localGpuAvailable) {
      continue;
    }
    const canon = canonicalizeCooldownKey(low);
    const tierKey = normalizeTierKey(low);
    const hit = activeMap.get(low) || activeMap.get(canon) || (tierKey !== 'unknown' ? activeMap.get(tierKey) : null);
    if (hit) {
      skippedOnCooldown.push({ model: candidate, reason: hit.reason || 'quota_429', until: hit.until });
      continue;
    }
    selected = candidate;
    break;
  }

  const allExhausted = !selected;
  const localOfflineFallback = allExhausted && localGpuAvailable ? 'local_ollama' : '';
  if (allExhausted) {
    const firstCloud = chain.find((c) => c.toLowerCase() !== 'local_ollama');
    selected = localOfflineFallback || firstCloud || chain[0] || 'gemini-helium-medium';
  }

  return {
    ok: true,
    combo: comboName,
    selected,
    chain,
    skippedOnCooldown,
    activeCooldowns: Array.from(new Set(activeMap.values())),
    allExhausted,
    localOfflineFallback,
  };
}

/**
 * Stateless Per-Turn Effort Pinning (OmniRoute `adaptiveEffort.ts` / Hermes pattern).
 * Resolves `low | medium | high` strictly from turn-entry signals (before mid-turn tool results)
 * so reasoning depth never flips mid-loop and never invalidates prompt prefix caches.
 */
export function resolveStatelessTurnEffort(opts = {}) {
  const {
    userChars = 0,
    estimatedContextTokens = 0,
    priorToolResultsCount = 0,
    explicitEffort = '',
  } = asObj(opts);
  const explicitKey = normalizeThinkingKey(explicitEffort);
  if (explicitKey) {
    return { effort: explicitKey, pinnedStateless: true, source: 'explicit' };
  }
  const uChars = Math.max(0, Number(userChars) || 0);
  const ctxTok = Math.max(0, Number(estimatedContextTokens) || 0);
  const priorTools = Math.max(0, Number(priorToolResultsCount) || 0);

  if (uChars <= 160 && ctxTok <= 4000 && priorTools === 0) {
    return { effort: 'low', pinnedStateless: true, source: 'stateless_trivial_band' };
  }
  if (ctxTok >= 60000 || priorTools >= 6 || uChars >= 4000) {
    return { effort: 'high', pinnedStateless: true, source: 'stateless_heavy_band' };
  }
  return { effort: 'medium', pinnedStateless: true, source: 'stateless_balanced_band' };
}

/**
 * Evaluates Implicit Prompt Cache warmth & TTL countdown (Caveman v4 `Waste fixes` pattern).
 */
export function computeCacheWarmthStatus(opts = {}) {
  const safeOpts = asObj(opts);
  const convoId = asStr(safeOpts.convoId, 96).trim() || 'default';
  const safeNow = parseValidTimestamp(safeOpts.nowMs, Date.now());
  const ttlMs = Math.max(30_000, Number(safeOpts.ttlMs) || 5 * 60 * 1000);
  const { prefixFile } = resolveCachePaths(safeOpts.cacheDir, { createDir: false });

  if (!existsSync(prefixFile)) {
    return { ok: true, status: 'cold', remainingSeconds: 0, streakTurns: 0, driftCount: 0 };
  }
  const doc = safeReadJsonSync(prefixFile, () => ({ convos: {} }), { selfHeal: false });
  const convos = doc?.convos && typeof doc.convos === 'object' ? doc.convos : {};
  let entry = Object.hasOwn(convos, convoId) ? convos[convoId] : null;
  if (!entry && convoId === 'default') {
    const newest = Object.values(convos)
      .filter((v) => v && parseValidTimestamp(v.ts, 0) > 0)
      .sort((a, b) => parseValidTimestamp(b.ts, 0) - parseValidTimestamp(a.ts, 0))[0];
    if (newest) entry = newest;
  }
  const entryTs = parseValidTimestamp(entry?.ts, 0);
  if (!entry || entryTs <= 0) {
    return { ok: true, status: 'cold', remainingSeconds: 0, streakTurns: 0, driftCount: 0 };
  }
  const elapsedMs = Math.max(0, safeNow - entryTs);
  const remainingMs = Math.max(0, ttlMs - elapsedMs);
  const remainingSeconds = Math.round(remainingMs / 1000);
  const status = remainingSeconds <= 0 ? 'cold' : remainingSeconds <= 60 ? 'cooling' : 'warm';

  return {
    ok: true,
    status,
    remainingSeconds,
    streakTurns: Number(entry.streakTurns || 0),
    driftCount: Number(entry.driftCount || 0),
    prefixHash: String(entry.hash || ''),
  };
}

/**
 * Composite Score-Driven Combo Router (OmniRoute auto-score + Quota Family + Cache-Warmth affinity).
 */
export function resolveScoreDrivenComboTarget(opts = {}) {
  const {
    combo = 'daily_coding',
    customChain = null,
    cacheDir = '',
    nowMs = Date.now(),
    localGpuAvailable = false,
    subscriptionTier = '',
    warmTier = '',
    domainScores = {},
  } = asObj(opts);
  const base = resolveComboFailoverTarget({
    combo,
    customChain,
    cacheDir,
    nowMs,
    localGpuAvailable,
    subscriptionTier,
  });
  const cooledSet = new Set();
  const cooledFamilies = new Set();
  for (const s of base.skippedOnCooldown || []) {
    const low = String(s?.model || '').toLowerCase();
    if (low) {
      cooledSet.add(low);
      cooledSet.add(canonicalizeCooldownKey(low));
      const tk = normalizeTierKey(low);
      if (tk !== 'unknown') cooledFamilies.add(tk);
    }
  }
  for (const c of base.activeCooldowns || []) {
    const rawM = String(c?.model || '').toLowerCase();
    const canonM = canonicalizeCooldownKey(rawM);
    if (rawM) cooledSet.add(rawM);
    if (canonM) cooledSet.add(canonM);
    const tk = normalizeTierKey(canonM || rawM);
    if (tk !== 'unknown') cooledFamilies.add(tk);
  }
  const warmKey = normalizeTierKey(warmTier);

  const scored = base.chain
    .filter((m) => m.toLowerCase() !== 'local_ollama' || localGpuAvailable)
    .map((model, idx) => {
      const low = model.toLowerCase();
      const canon = canonicalizeCooldownKey(low);
      const tier = normalizeTierKey(low);
      const onCooldown = cooledSet.has(low) || cooledSet.has(canon) || (tier !== 'unknown' && cooledSet.has(tier));
      const siblingFamilyCooled = !onCooldown && tier !== 'unknown' && cooledFamilies.has(tier);
      const priorityBase = Math.max(0.1, 1.0 - idx * 0.14);
      const cacheAffinityBonus = warmKey && warmKey !== 'unknown' && tier === warmKey ? 0.22 : 0;
      const rawDomainScore = Number(domainScores?.[tier]);
      const clampedDomainScore = Number.isFinite(rawDomainScore) ? Math.max(0, Math.min(5, rawDomainScore)) : 0;
      const domainRel = clampedDomainScore * 0.2;
      const familyPenalty = siblingFamilyCooled ? 0.35 : 0;
      const cooldownPenalty = onCooldown ? 2.0 : 0;
      const score = Number((priorityBase + cacheAffinityBonus + domainRel - familyPenalty - cooldownPenalty).toFixed(3));
      return { model, tier, score, onCooldown, siblingFamilyCooled };
    })
    .sort((a, b) => {
      if (a.onCooldown !== b.onCooldown) return a.onCooldown ? 1 : -1;
      return b.score - a.score;
    });

  const hasHealthyCandidate = scored.some((s) => !s.onCooldown);
  const selected = !hasHealthyCandidate && base.allExhausted && base.localOfflineFallback
    ? base.localOfflineFallback
    : ((hasHealthyCandidate ? (scored.find((s) => !s.onCooldown) || scored[0]) : scored[0])?.model || base.selected);

  return {
    ...base,
    selected,
    scoredCandidates: scored,
  };
}

const AGY_CREDITS_KEYWORDS = [
  'google_one_ai',
  'insufficient credit',
  'insufficient credits',
  'not enough credit',
  'billing',
];

const AGY_QUOTA_EXHAUSTED_KEYWORDS = [
  'quota_exhausted',
  'quota exhausted',
  'quota reached',
  'enable overages',
  'individual quota',
  'daily limit',
  'weekly limit',
  'plan limit reached',
];

const AGY_RATE_LIMIT_KEYWORDS = [
  'rate_limit_exceeded',
  'rate limit exceeded',
  'per minute',
  'requests per minute',
  'rpm',
  'too many requests',
  'resource_exhausted',
  '429',
];

const AGY_SOFT_LIMIT_KEYWORDS = [
  'temporarily overloaded',
  'overloaded',
  'try again shortly',
  'burst limit',
  'capacity',
  '503',
  '529',
];

const RETRY_AFTER_UNIT_PATTERN =
  '(?:(milliseconds|millisecond|msecs|msec|ms|seconds|second|secs|sec|s|minutes|minute|mins|min|m|hours|hour|hrs|hr|h)(?=$|[^a-z]))?';
const RETRY_AFTER_HEADER_RE = new RegExp(`retry[\\s_-]*after[:\\s=]+(\\d+(?:\\.\\d+)?)[ \\t]*${RETRY_AFTER_UNIT_PATTERN}`, 'i');
const TRY_AGAIN_IN_RE = new RegExp(`try\\s+again\\s+in\\s+(\\d+(?:\\.\\d+)?)[ \\t]*${RETRY_AFTER_UNIT_PATTERN}`, 'i');

function parseRetryAfterMsFromText(text = '') {
  const s = String(text || '');
  const m = RETRY_AFTER_HEADER_RE.exec(s) || TRY_AGAIN_IN_RE.exec(s);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = String(m[2] || 's').toLowerCase();
  if (unit === 'ms' || unit === 'msec' || unit === 'msecs' || unit === 'millisecond' || unit === 'milliseconds') {
    return Math.round(val);
  }
  if (unit.startsWith('h')) return Math.round(val * 3600 * 1000);
  if (unit.startsWith('m')) return Math.round(val * 60 * 1000);
  return Math.round(val * 1000);
}

/**
 * Antigravity 429 & Quota Classifier (inspired by OmniRoute `antigravity429Engine.ts`).
 * Distinguishes burst soft-limits, per-minute RPM caps, daily/plan quota exhaustion, and billing/credits limits,
 * returning deterministic cooldown windows and localized recovery actions.
 * @param {string} [rawErrorText='']
 * @param {{ lang?: 'ru'|'en', retryAfterMs?: number }} [opts={}]
 */
export function classifyAntigravity429(rawErrorText = '', opts = {}) {
  const text = asStr(rawErrorText, 2000);
  const low = text.toLowerCase();
  const isEn = String(opts?.lang || 'ru').toLowerCase() === 'en';
  const parsedRetryMs = Number.isFinite(Number(opts?.retryAfterMs)) && Number(opts.retryAfterMs) > 0
    ? Number(opts.retryAfterMs)
    : parseRetryAfterMsFromText(text);

  const hasAny = (list) =>
    list.some((k) => {
      if (/^[a-z0-9]{2,4}$/.test(k)) {
        return new RegExp(`(?:^|[^a-z0-9])${k}(?=$|[^a-z0-9])`, 'i').test(low);
      }
      return low.includes(k);
    });

  if (hasAny(AGY_CREDITS_KEYWORDS)) {
    return {
      category: 'credits_exhausted',
      decision: 'full_quota_exhausted',
      cooldownMs: parsedRetryMs || 24 * 60 * 60 * 1000,
      shouldSwitchModel: true,
      recommendation: isEn
        ? 'Credits/billing cap reached: switch to a lighter tier or local Ollama GPU until credits reset.'
        : 'Достигнут лимит кредитов: переключитесь на более лёгкую модель или локальную GPU Ollama до обновления лимита.',
    };
  }

  if (hasAny(AGY_QUOTA_EXHAUSTED_KEYWORDS)) {
    return {
      category: 'quota_exhausted',
      decision: 'full_quota_exhausted',
      cooldownMs: parsedRetryMs || 24 * 60 * 60 * 1000,
      shouldSwitchModel: true,
      recommendation: isEn
        ? 'Plan/daily quota exhausted for this model family: switch to a fallback family (e.g. Hydrogen or Orchestrator).'
        : 'Дневная/тарифная квота семейства исчерпана: переключитесь на резервное семейство (например, Hydrogen или Оркестратор).',
    };
  }

  if (hasAny(AGY_SOFT_LIMIT_KEYWORDS)) {
    return {
      category: 'soft_rate_limit',
      decision: 'soft_retry',
      cooldownMs: parsedRetryMs || 12_000,
      shouldSwitchModel: false,
      recommendation: isEn
        ? 'Temporary burst/capacity limit: wait ~12s and retry on the same model.'
        : 'Временный всплеск нагрузки: подождите ~12 сек и повторите запрос на той же модели.',
    };
  }

  if (hasAny(AGY_RATE_LIMIT_KEYWORDS)) {
    return {
      category: 'rate_limited',
      decision: 'short_cooldown_switch_auth',
      cooldownMs: parsedRetryMs || 5 * 60 * 1000,
      shouldSwitchModel: true,
      recommendation: isEn
        ? 'Per-minute RPM rate limit (429): apply 5m cooldown or switch to a sibling tier in the combo chain.'
        : 'Минутный лимит RPM (429): пауза 5 мин или переключение на соседнюю модель из комбо-цепочки.',
    };
  }

  return {
    category: 'unknown',
    decision: 'soft_retry',
    cooldownMs: parsedRetryMs || 30_000,
    shouldSwitchModel: false,
    recommendation: isEn
      ? 'Unclassified throttling error: retry with exponential backoff (30s).'
      : 'Неклассифицированный троттлинг: повторите с экспоненциальной задержкой (30 сек).',
  };
}
