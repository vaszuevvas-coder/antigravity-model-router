/**
 * @file semantic-triage.mjs
 * @description Hybrid Semantic Triage engine (Layer 1):
 * - Prototype k-NN + Class Centroid classifier over local Ollama embeddings (qwen3-embedding:4b / MRL 512d)
 * - Optional Grey-Zone Local LLM JSON Arbiter (warm qwen3.5:9b only, <= 450ms, zero cold VRAM spin-up)
 * - Safe-Upgrade policy: catches slang/metaphor/keyword-free complex bugs & conversational read-only queries
 *   while NEVER downgrading explicit deterministic/structural critical signals.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJsonSync, safeReadJsonSync } from './safe-json.mjs';
import {
  getGpuCacheDir,
  gpuRuntime,
  isGpuChatEnabled,
  isGpuEmbedEnabled,
  isGpuModelDisabled,
  loadGpuConfig,
  ollamaHttpJson,
  resolveNativeMrlDimensions,
  sameEmbedModel,
} from './gpu/gpu-shared-state.mjs';
import { resolveResidentNumCtx } from './gpu/gpu-vram-runtime.mjs';

export const SEMANTIC_TRIAGE_CLASSES = [
  'read_only',
  'small_s',
  'routine_m',
  'wide_routine',
  'narrow_deep',
  'arch_critical_xl',
];

export const SEMANTIC_TRIAGE_DEFAULTS = {
  knnWeight: 0.55,
  centroidWeight: 0.45,
  knnK: 3,
  greyZoneMargin: 0.04,
  greyZoneMinChars: 45,
  embedTimeoutMs: 160,
  llmTimeoutMs: 450,
  psCheckTimeoutMs: 80,
  psCacheTtlMs: 15000,
  minDeepConfidence: 0.55,
  minDeepMargin: 0.035,
  minReadOnlyConfidence: 0.60,
  minReadOnlyMargin: 0.035,
};

/**
 * Balanced bilingual (RU + EN) semantic prototype anchors.
 * Intentionally includes plain-language, conversational, and slang symptom descriptions
 * WITHOUT technical buzzwords so vector similarity generalizes beyond regex dictionaries.
 */
export const SEMANTIC_TRIAGE_PROTOTYPES = [
  // --- read_only (conceptual, diagnostic, status, conversational questions) ---
  { cls: 'read_only', text: 'Объясни простыми словами, как устроен этот механизм и почему он так работает, ничего не меняй' },
  { cls: 'read_only', text: 'Слушай, а расскажи вообще как это всё крутится под капотом и где хранятся данные?' },
  { cls: 'read_only', text: 'А если юзер нажмёт эту кнопку два раза, ничего не сломается? Просто проверь и скажи' },
  { cls: 'read_only', text: 'Покажи текущее состояние, логи и список файлов без редактирования кода' },
  { cls: 'read_only', text: 'Explain how this subsystem works and why this test is failing without editing any files' },
  { cls: 'read_only', text: 'Just wondering what happens when the cache expires and where the config values are read from' },

  // --- small_s (1-line micro-edits, typos, colors, comments, flags) ---
  { cls: 'small_s', text: 'Поправь опечатку в тексте кнопки или комментарии в одном файле' },
  { cls: 'small_s', text: 'Поменяй цвет, отступ, шрифт или одно дефолтное значение флага в одной строке' },
  { cls: 'small_s', text: 'Убери лишний неиспользуемый импорт или закомментированный лог на одной строчке' },
  { cls: 'small_s', text: 'Fix a small typo, swap one hex color, or toggle a single boolean flag in one file' },
  { cls: 'small_s', text: 'Rename a local variable or update an outdated link in a comment without touching logic' },
  { cls: 'small_s', text: 'Change the button label placeholder text or add a single line to .gitignore' },

  // --- routine_m (standard self-contained feature, unit test, release docs, UI card) ---
  { cls: 'routine_m', text: 'Напиши обычные юнит-тесты для готовой функции форматирования или валидации' },
  { cls: 'routine_m', text: 'Сверстай карточку компонента со стилями CSS или добавь ключи перевода локализации' },
  { cls: 'routine_m', text: 'Подготовь релиз на GitHub: обнови версию, допиши CHANGELOG и README' },
  { cls: 'routine_m', text: 'Add straightforward unit tests, update release notes and README, or add a simple CLI flag' },
  { cls: 'routine_m', text: 'Build a standard UI card component with styles or add missing i18n translation entries' },
  { cls: 'routine_m', text: 'Add basic empty-field form validation and mock fixtures for a simple endpoint' },

  // --- wide_routine (mechanical multi-file rename, import migration, mass codemod) ---
  { cls: 'wide_routine', text: 'Переименуй эту функцию или замени импорты однотипно во всех файлах проекта' },
  { cls: 'wide_routine', text: 'Массово проставь одинаковый заголовок, атрибут или замени цвет во всех 12 файлах по шаблону' },
  { cls: 'wide_routine', text: 'Механически конвертируй синтаксис импортов или вызовов во всех скриптах папки' },
  { cls: 'wide_routine', text: 'Run a mechanical codemod to rename a symbol or migrate imports across 15 files' },
  { cls: 'wide_routine', text: 'Replace deprecated helper calls or add license headers uniformly across all modules' },
  { cls: 'wide_routine', text: 'Bulk update CSS variables or test assertions identically across a dozen files' },

  // --- narrow_deep (hard bugs, concurrency, leaks, security, subtle perf in 1-2 files — WITH plain-language symptoms!) ---
  { cls: 'narrow_deep', text: 'Когда много людей одновременно жмут кнопку, данные двоятся, перезатирают друг друга и всё разъезжается' },
  { cls: 'narrow_deep', text: 'Программа со временем жрёт всё больше оперативки и через пару часов наглухо падает или зависает' },
  { cls: 'narrow_deep', text: 'Плавающий странный баг: то работает, то отваливается раз в пятьдесят запусков непонятно почему' },
  { cls: 'narrow_deep', text: 'Система намертво виснет, потоки ждут друг друга, файлы блокируются и не перезаписываются на диске' },
  { cls: 'narrow_deep', text: 'Пользователь может подделать запрос, обойти проверку прав, залезть в чужие данные или сломать парсер кривым вводом' },
  { cls: 'narrow_deep', text: 'Fix a subtle concurrency race, deadlock, memory/socket exhaustion, cryptographic flaw, or security bypass in a core module' },
  { cls: 'narrow_deep', text: 'Under heavy burst traffic the server hangs, leaks handles, runs out of memory, or corrupts shared state intermittently' },
  { cls: 'narrow_deep', text: 'Investigate why requests randomly drop or stall when two parallel workers write to the same resource' },

  // --- arch_critical_xl (full subsystem redesign, breaking migration, multi-service architecture overhaul) ---
  { cls: 'arch_critical_xl', text: 'Перепиши с нуля всю архитектуру ядра, разбей монолит на независимые подсистемы и переведи хранение на новую базу' },
  { cls: 'arch_critical_xl', text: 'Сделай полную ломающую миграцию формата данных, авторизации и биллинга через все сервисы без потери совместимости' },
  { cls: 'arch_critical_xl', text: 'Проведи сквозной глубокий аудит всей системы, найди все узкие места, дыры безопасности и перепроектируй ядро' },
  { cls: 'arch_critical_xl', text: 'Redesign the entire core architecture from scratch across multiple services with breaking schema migration and zero downtime' },
  { cls: 'arch_critical_xl', text: 'Overhaul multi-tenant authorization, distributed scheduler, and transactional ledger across backend, workers, and gateway' },
  { cls: 'arch_critical_xl', text: 'Decompose a huge monolithic critical system into resilient event-driven modules with full security and stress audit' },
];

const PROTOTYPES_HASH = createHash('sha256')
  .update(JSON.stringify(SEMANTIC_TRIAGE_PROTOTYPES))
  .digest('hex')
  .slice(0, 16);

// In-process RAM cache for loaded prototype store & warm /api/ps probe
let ramTriageStore = null;
let ramTriageWarmInFlight = false;
let ramPsCache = { ts: 0, endpoint: '', loadedNames: [] };

export function resetSemanticTriageCache() {
  ramTriageStore = null;
  ramTriageWarmInFlight = false;
  ramPsCache = { ts: 0, endpoint: '', loadedNames: [] };
}

function resolveMrlDim(nativeLen, model, cfg) {
  if (!Number.isFinite(nativeLen) || nativeLen <= 0) return 0;
  if (/qwen3/i.test(model || '') && nativeLen >= 512) {
    return Math.min(nativeLen, Number(cfg?.gpuEmbedDim) || 512);
  }
  return nativeLen;
}

async function postTriageEmbedWithMrlFallback(doHttp, payloadBase, timeoutMs, endpoint, mrlDim = 0) {
  const payload = mrlDim >= 64 ? { ...payloadBase, dimensions: mrlDim } : { ...payloadBase };
  let res = await doHttp('POST', '/api/embed', payload, timeoutMs, endpoint);
  if (!res?.ok && Object.hasOwn(payload, 'dimensions') && /dimension/i.test(String(res?.error || ''))) {
    const retryPayload = { ...payloadBase };
    res = await doHttp('POST', '/api/embed', retryPayload, timeoutMs, endpoint);
  }
  return res;
}

/**
 * Normalizes a vector (with optional MRL truncation) to unit L2 length.
 * @param {ArrayLike<number>} arr
 * @param {number} [targetDim=0]
 * @returns {Float32Array}
 */
export function normalizeUnitVector(arr, targetDim = 0) {
  if (!arr || typeof arr.length !== 'number' || arr.length === 0) return new Float32Array(0);
  const len = targetDim > 0 && targetDim < arr.length ? targetDim : arr.length;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = Number(arr[i]) || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  const out = new Float32Array(len);
  if (norm === 0) return out;
  for (let i = 0; i < len; i++) {
    out[i] = (Number(arr[i]) || 0) / norm;
  }
  return out;
}

/**
 * Computes cosine similarity between two unit-normalized vectors.
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function cosineSim(a, b) {
  if (!a || !b) return 0;
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * Formats prompt/prototype text for Qwen3 / Nomic embedding models.
 * @param {string} text
 * @param {'query'|'document'} [kind='query']
 * @param {string} [model='']
 * @returns {string}
 */
export function formatTriageEmbedInput(text, kind = 'query', model = '') {
  const clean = String(text || '').trim().slice(0, 2000);
  if (/qwen3/i.test(model || '')) {
    if (kind === 'query') {
      return `Instruct: Given a developer prompt in Russian or English, classify whether it is a read-only question, a tiny micro-edit, a routine task, a mechanical multi-file sweep, a subtle deep bug/security/concurrency issue, or a major architectural overhaul\nQuery: ${clean}`;
    }
    return clean;
  }
  if (/nomic/i.test(model || '')) {
    return `${kind === 'document' ? 'search_document: ' : 'search_query: '}${clean}`;
  }
  return clean;
}

/**
 * Builds normalized class centroids from prototype items `{ cls, vec }`.
 * @param {Array<{ cls: string, vec: ArrayLike<number> }>} items
 * @returns {Record<string, Float32Array>}
 */
export function buildClassCentroids(items = []) {
  if (!Array.isArray(items)) return {};
  const sums = new Map();
  const counts = new Map();
  for (const item of items) {
    if (!item || !item.cls || !item.vec || item.vec.length === 0) continue;
    const v = item.vec;
    let acc = sums.get(item.cls);
    if (!acc) {
      acc = new Float64Array(v.length);
      sums.set(item.cls, acc);
      counts.set(item.cls, 0);
    }
    const len = Math.min(acc.length, v.length);
    for (let i = 0; i < len; i++) acc[i] += v[i];
    counts.set(item.cls, (counts.get(item.cls) || 0) + 1);
  }
  const centroids = {};
  for (const [cls, acc] of sums.entries()) {
    centroids[cls] = normalizeUnitVector(acc);
  }
  return centroids;
}

/**
 * Pure synchronous CPU classifier: 55% weighted top-k k-NN + 45% class centroid similarity.
 * Fully unit-testable offline with synthetic or precomputed vectors (<0.5 ms).
 * @param {ArrayLike<number>} queryVec
 * @param {{ items: Array<{ cls: string, vec: ArrayLike<number> }>, centroids?: Record<string, ArrayLike<number>> }} store
 * @param {object} [opts={}]
 */
export function classifyQueryVectorSemanticTriage(queryVec, store, opts = {}) {
  const qVec = queryVec instanceof Float32Array ? queryVec : normalizeUnitVector(queryVec);
  const items = Array.isArray(store?.items) ? store.items : [];
  const storeDim = Number(store?.dim || store?.embedDim || items[0]?.vec?.length || 0);
  if (qVec.length === 0 || items.length === 0 || (storeDim > 0 && qVec.length !== storeDim)) {
    return {
      ok: false,
      predictedClass: '',
      secondClass: '',
      topScore: 0,
      secondScore: 0,
      margin: 0,
      confidence: 0,
      isGreyZone: true,
      scores: {},
      source: 'none',
    };
  }

  const knnWeight = typeof opts.knnWeight === 'number' ? opts.knnWeight : SEMANTIC_TRIAGE_DEFAULTS.knnWeight;
  const centroidWeight = typeof opts.centroidWeight === 'number' ? opts.centroidWeight : SEMANTIC_TRIAGE_DEFAULTS.centroidWeight;
  const knnK = Math.max(1, Number(opts.knnK) || SEMANTIC_TRIAGE_DEFAULTS.knnK);
  const greyZoneMargin = typeof opts.greyZoneMargin === 'number' ? opts.greyZoneMargin : SEMANTIC_TRIAGE_DEFAULTS.greyZoneMargin;

  const centroids = store.centroids && Object.keys(store.centroids).length > 0
    ? store.centroids
    : buildClassCentroids(items);

  // Per-class top-k similarity average
  const perClassSims = new Map();
  for (const item of items) {
    if (!item?.cls || !item?.vec) continue;
    const sim = cosineSim(qVec, item.vec);
    let arr = perClassSims.get(item.cls);
    if (!arr) {
      arr = [];
      perClassSims.set(item.cls, arr);
    }
    arr.push(sim);
  }

  const scores = {};
  const ranked = [];
  for (const cls of SEMANTIC_TRIAGE_CLASSES) {
    const sims = perClassSims.get(cls);
    if (!sims || sims.length === 0) continue;
    sims.sort((a, b) => b - a);
    const topK = sims.slice(0, Math.min(knnK, sims.length));
    // Weighted average favoring the closest prototype slightly (weights: 1.0, 0.75, 0.55...)
    let wSum = 0;
    let vSum = 0;
    for (let i = 0; i < topK.length; i++) {
      const w = Math.pow(0.75, i);
      vSum += topK[i] * w;
      wSum += w;
    }
    const knnScore = wSum > 0 ? vSum / wSum : 0;
    const centScore = centroids[cls] ? cosineSim(qVec, centroids[cls]) : knnScore;
    const combined = Number((knnWeight * knnScore + centroidWeight * centScore).toFixed(4));
    scores[cls] = combined;
    ranked.push({ cls, score: combined, knnScore, centScore });
  }

  ranked.sort((a, b) => b.score - a.score);
  if (ranked.length === 0) {
    return {
      ok: false,
      predictedClass: '',
      secondClass: '',
      topScore: 0,
      secondScore: 0,
      margin: 0,
      confidence: 0,
      isGreyZone: true,
      scores: {},
      source: 'none',
    };
  }

  const top = ranked[0];
  const second = ranked[1] || { cls: '', score: 0 };
  const margin = Number(Math.max(0, top.score - second.score).toFixed(4));
  // Calibrated confidence combining raw cosine similarity and separation margin
  const marginBoost = Math.min(0.25, margin * 2.5);
  const confidence = Number(Math.max(0, Math.min(0.99, top.score * 0.85 + marginBoost)).toFixed(3));
  const isGreyZone = margin < greyZoneMargin;

  return {
    ok: true,
    predictedClass: top.cls,
    secondClass: second.cls,
    topScore: top.score,
    secondScore: second.score,
    margin,
    confidence,
    isGreyZone,
    scores,
    source: 'knn',
  };
}

export function getSemanticTriageStorePath(embedModel = '', cacheDir = '') {
  const dir = cacheDir || getGpuCacheDir();
  const safeModel = String(embedModel || 'default').replace(/[^a-z0-9._-]+/gi, '_').toLowerCase();
  return join(dir, `semantic-triage-prototypes.${safeModel}.json`);
}

export function loadSemanticTriageStore(embedModel = '', { cacheDir = '', forceReload = false, expectedDim = 0 } = {}) {
  if (!embedModel || isGpuModelDisabled(embedModel)) return null;
  const filePath = getSemanticTriageStorePath(embedModel, cacheDir);
  if (
    !forceReload &&
    ramTriageStore &&
    ramTriageStore.filePath === filePath &&
    ramTriageStore.prototypesHash === PROTOTYPES_HASH &&
    sameEmbedModel(ramTriageStore.embedModel, embedModel) &&
    (!expectedDim || ramTriageStore.dim === expectedDim)
  ) {
    return ramTriageStore;
  }

  if (!existsSync(filePath)) return null;

  const raw = safeReadJsonSync(filePath, null);
  if (
    !raw ||
    raw.prototypesHash !== PROTOTYPES_HASH ||
    !sameEmbedModel(raw.embedModel, embedModel) ||
    !Array.isArray(raw.items) ||
    raw.items.length === 0
  ) {
    return null;
  }

  const rawItems = raw.items
    .filter((it) => it && typeof it.cls === 'string' && Array.isArray(it.vec) && it.vec.length > 0)
    .map((it) => ({
      cls: it.cls,
      vec: Float32Array.from(it.vec),
    }));
  if (rawItems.length === 0) return null;

  const storeDim = Number(raw.embedDim) || rawItems[0].vec.length;
  if (expectedDim > 0 && storeDim !== expectedDim) return null;
  const items = rawItems.filter((it) => it.vec.length === storeDim);
  if (items.length === 0) return null;

  const store = {
    version: raw.version || '1.0',
    embedModel: raw.embedModel,
    embedDim: storeDim,
    filePath,
    prototypesHash: raw.prototypesHash,
    dim: storeDim,
    items,
    centroids: buildClassCentroids(items),
  };
  ramTriageStore = store;
  return store;
}

/**
 * Embeds all SEMANTIC_TRIAGE_PROTOTYPES via local Ollama /api/embed and persists the store atomically.
 * @param {object} [opts={}]
 */
export async function warmSemanticTriagePrototypes(rawOpts = {}) {
  const {
    cfgOverride = null,
    cacheDir = '',
    timeoutMs = 15000,
    httpFn = null,
  } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuEmbedModel)) {
    return { ok: false, disabled: true, error: 'GPU embedding model disabled' };
  }
  if (!httpFn && !isGpuEmbedEnabled(cfg)) {
    return { ok: false, error: 'GPU semantic search disabled' };
  }

  const model = cfg.gpuEmbedModel;
  const inputs = SEMANTIC_TRIAGE_PROTOTYPES.map((p) => formatTriageEmbedInput(p.text, 'document', model));
  const doHttp = httpFn || ollamaHttpJson;
  const mrlDim = resolveNativeMrlDimensions(model, cfg);
  const res = await postTriageEmbedWithMrlFallback(
    doHttp,
    {
      model,
      input: inputs,
      truncate: true,
      keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
    },
    timeoutMs,
    cfg.gpuEndpoint,
    mrlDim
  );

  if (!res?.ok || !Array.isArray(res.data?.embeddings) || res.data.embeddings.length !== SEMANTIC_TRIAGE_PROTOTYPES.length) {
    return { ok: false, error: res?.error || 'Failed to embed semantic triage prototypes' };
  }

  const items = [];
  const serializableItems = [];
  let embedDim = 0;
  const coveredClasses = new Set();
  for (let i = 0; i < SEMANTIC_TRIAGE_PROTOTYPES.length; i++) {
    const rawVec = res.data.embeddings[i];
    if (!rawVec || typeof rawVec.length !== 'number' || rawVec.length === 0) {
      return { ok: false, error: 'Incomplete prototype embeddings' };
    }
    const unit = normalizeUnitVector(rawVec, resolveMrlDim(rawVec.length, model, cfg));
    if (unit.length === 0) {
      return { ok: false, error: 'Incomplete prototype embeddings' };
    }
    let normSq = 0;
    let hasInvalidFloat = false;
    for (let j = 0; j < unit.length; j++) {
      const v = unit[j];
      if (!Number.isFinite(v)) {
        hasInvalidFloat = true;
        break;
      }
      normSq += v * v;
    }
    if (hasInvalidFloat || normSq <= 0) {
      return { ok: false, error: 'Incomplete prototype embeddings' };
    }
    if (embedDim === 0) {
      embedDim = unit.length;
    } else if (unit.length !== embedDim) {
      return { ok: false, error: 'Incomplete prototype embeddings' };
    }
    const cls = SEMANTIC_TRIAGE_PROTOTYPES[i].cls;
    coveredClasses.add(cls);
    items.push({ cls, vec: unit });
    serializableItems.push({
      cls,
      vec: Array.from(unit, (x) => Number(x.toFixed(5))),
    });
  }

  if (
    items.length !== SEMANTIC_TRIAGE_PROTOTYPES.length ||
    embedDim <= 0 ||
    !SEMANTIC_TRIAGE_CLASSES.every((c) => coveredClasses.has(c))
  ) {
    return { ok: false, error: 'Incomplete prototype embeddings' };
  }
  const filePath = getSemanticTriageStorePath(model, cacheDir);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    atomicWriteJsonSync(filePath, {
      version: '1.0',
      embedModel: model,
      embedDim,
      prototypesHash: PROTOTYPES_HASH,
      updatedAt: new Date().toISOString(),
      items: serializableItems,
    });
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to persist semantic triage store' };
  }

  const store = {
    version: '1.0',
    embedModel: model,
    embedDim,
    filePath,
    prototypesHash: PROTOTYPES_HASH,
    dim: embedDim,
    items,
    centroids: buildClassCentroids(items),
  };
  ramTriageStore = store;
  return { ok: true, count: items.length, dim: store.dim, store };
}

/**
 * Checks whether the configured local chat model (e.g., qwen3.5:9b) is ALREADY warm in VRAM
 * via a fast cached /api/ps probe (<= 80ms) so grey-zone arbitration never causes a cold spin-up.
 */
async function isLocalChatModelWarm(cfg, { psTimeoutMs = SEMANTIC_TRIAGE_DEFAULTS.psCheckTimeoutMs, httpFn = null } = {}) {
  if (isGpuModelDisabled(cfg?.gpuChatModel)) return false;
  const targetModel = String(cfg?.gpuChatModel || '').trim().toLowerCase();
  if (!targetModel) return false;
  const now = Date.now();
  if (
    !httpFn &&
    ramPsCache.endpoint === cfg.gpuEndpoint &&
    now - ramPsCache.ts < SEMANTIC_TRIAGE_DEFAULTS.psCacheTtlMs
  ) {
    return ramPsCache.loadedNames.some((n) => sameEmbedModel(n, targetModel));
  }

  const doHttp = httpFn || ollamaHttpJson;
  const psRes = await doHttp('GET', '/api/ps', null, psTimeoutMs, cfg.gpuEndpoint);
  if (!psRes?.ok || !Array.isArray(psRes.data?.models)) {
    return false;
  }
  const loadedNames = psRes.data.models
    .map((m) => String(m?.name || m?.model || '').trim().toLowerCase())
    .filter(Boolean);
  if (!httpFn) {
    ramPsCache = { ts: now, endpoint: cfg.gpuEndpoint, loadedNames };
  }
  return loadedNames.some((n) => sameEmbedModel(n, targetModel));
}

/**
 * Maps structured JSON output from the local grey-zone LLM arbiter to a canonical triage class.
 * @param {object} parsed
 */
const VALID_ARBITER_INTENTS = new Set(['question', 'read_only', 'edit', 'code', 'mutation']);
const VALID_ARBITER_DEPTHS = new Set(['tiny', 'small', 'routine', 'medium', 'integrated', 'deep']);

export function mapLlmArbiterJsonToClass(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const intent = String(parsed.intent || '').trim().toLowerCase();
  const depth = String(parsed.depth || '').trim().toLowerCase();
  const scope = String(parsed.scope || '').trim().toLowerCase();
  const risk = String(parsed.risk || '').trim().toLowerCase();

  if (intent === 'question' || intent === 'read_only') {
    return { cls: 'read_only', confidence: 0.84 };
  }
  if (intent && !VALID_ARBITER_INTENTS.has(intent)) {
    return null;
  }
  if (!VALID_ARBITER_DEPTHS.has(depth)) {
    return null;
  }

  if (depth === 'deep' && scope === 'wide') {
    return { cls: 'arch_critical_xl', confidence: 0.86 };
  }
  if (depth === 'deep') {
    return { cls: 'narrow_deep', confidence: 0.84 };
  }
  if (scope === 'wide') {
    if (depth === 'tiny' || depth === 'small' || depth === 'routine') {
      return { cls: 'wide_routine', confidence: 0.8 };
    }
    if (depth === 'integrated' && risk === 'high') {
      return { cls: 'arch_critical_xl', confidence: 0.78 };
    }
    return { cls: 'wide_routine', confidence: 0.76 };
  }
  if (depth === 'tiny' || depth === 'small') {
    return { cls: 'small_s', confidence: 0.78 };
  }
  return { cls: 'routine_m', confidence: 0.76 };
}

/**
 * Grey-Zone Local LLM JSON Arbiter (warm qwen3.5:9b only, <= 450ms, no cold VRAM spin-up).
 * @param {string} promptText
 * @param {object} knnResult
 * @param {object} [opts={}]
 */
export async function classifyGreyZoneWithLocalLlm(
  promptText,
  knnResult,
  {
    cfgOverride = null,
    timeoutMs = SEMANTIC_TRIAGE_DEFAULTS.llmTimeoutMs,
    psTimeoutMs = SEMANTIC_TRIAGE_DEFAULTS.psCheckTimeoutMs,
    requireWarm = true,
    httpFn = null,
  } = {}
) {
  const clean = String(promptText || '').trim();
  if (clean.length < SEMANTIC_TRIAGE_DEFAULTS.greyZoneMinChars) {
    return { ok: false, skipped: 'prompt_too_short' };
  }
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuChatModel)) {
    return { ok: false, skipped: 'chat_model_disabled' };
  }
  if (!httpFn && !isGpuChatEnabled(cfg)) {
    return { ok: false, skipped: 'gpu_disabled' };
  }

  const budgetMs = Number(timeoutMs);
  if (!Number.isFinite(budgetMs) || budgetMs < 120) {
    return { ok: false, skipped: 'timeout_budget_exhausted' };
  }

  const t0 = Date.now();
  if (requireWarm) {
    const basePsTimeoutMs =
      Number.isFinite(Number(psTimeoutMs)) && Number(psTimeoutMs) > 0
        ? Number(psTimeoutMs)
        : SEMANTIC_TRIAGE_DEFAULTS.psCheckTimeoutMs;
    const effectivePsTimeoutMs = Math.min(basePsTimeoutMs, Math.max(20, budgetMs - 120));
    const warm = await isLocalChatModelWarm(cfg, { psTimeoutMs: effectivePsTimeoutMs, httpFn });
    if (!warm) {
      return { ok: false, skipped: 'chat_model_cold' };
    }
  }

  const remainingMs = budgetMs - (Date.now() - t0);
  if (remainingMs < 120) {
    return { ok: false, skipped: 'timeout_budget_exhausted' };
  }

  const sysPrompt =
    'Classify developer prompt into strict JSON: {"intent":"question"|"edit","depth":"tiny"|"routine"|"integrated"|"deep","scope":"narrow"|"wide","risk":"clear"|"high"}. ' +
    'Use depth="deep" for concurrency races, memory/handle leaks, security bypasses, deadlocks, subtle perf bugs, or architecture redesigns even if described in slang without technical terms.';
  const doHttp = httpFn || ollamaHttpJson;
  const res = await doHttp(
    'POST',
    '/api/chat',
    {
      model: cfg.gpuChatModel,
      stream: false,
      think: false,
      format: 'json',
      keep_alive: cfg.gpuKeepAlive,
      options: { temperature: 0, num_predict: 48, num_ctx: resolveResidentNumCtx(cfg) },
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: clean.slice(0, 700) },
      ],
    },
    remainingMs,
    cfg.gpuEndpoint
  );

  if (!res?.ok) {
    return { ok: false, skipped: 'llm_http_error', error: res?.error || '' };
  }

  const rawContent = String(res.data?.message?.content || '').trim();
  let parsed = null;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    const m = rawContent.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        parsed = JSON.parse(m[0]);
      } catch {}
    }
  }
  const mapped = mapLlmArbiterJsonToClass(parsed);
  if (!mapped) {
    return { ok: false, skipped: 'llm_invalid_json' };
  }

  return {
    ok: true,
    predictedClass: mapped.cls,
    secondClass: knnResult?.predictedClass || '',
    topScore: knnResult?.topScore || 0,
    secondScore: knnResult?.secondScore || 0,
    margin: 0.12,
    confidence: mapped.confidence,
    isGreyZone: false,
    scores: knnResult?.scores || {},
    source: 'llm_9b',
    model: cfg.gpuChatModel,
    latencyMs: Date.now() - t0,
    rawJson: parsed,
  };
}

/**
 * Main non-blocking PreInvocation entry point for Hybrid Semantic Triage:
 * 1) Fast k-NN + Centroid classification on warm local embedding model (~20-50ms)
 * 2) Optional warm-only 9B JSON arbiter if embedding margin < 0.04 on prompts >= 45 chars (<= 450ms)
 * 3) Graceful silent fallback ({ ok: false }) when Ollama is offline or prototypes are warming.
 * @param {string} promptText
 * @param {object} [opts={}]
 */
const WARMUP_LOCK_FILE_NAME = 'semantic-triage-warm.lock';
const WARMUP_LOCK_STALE_MS = 60_000;

function releaseWarmupLock(lockFile) {
  if (!lockFile) return;
  try {
    unlinkSync(lockFile);
  } catch {}
}

function acquireWarmupLock(lockFile, staleMs = WARMUP_LOCK_STALE_MS) {
  const tryExclusiveCreate = () => {
    try {
      writeFileSync(lockFile, `${process.pid}:${Date.now()}`, { encoding: 'utf8', flag: 'wx' });
      return 'acquired';
    } catch (err) {
      if (err && err.code === 'EEXIST') return 'exists';
      return 'error';
    }
  };

  const first = tryExclusiveCreate();
  if (first === 'acquired') return true;
  if (first !== 'exists') return false;

  try {
    const ageMs = Date.now() - Number(statSync(lockFile).mtimeMs || 0);
    if (ageMs > -5000 && ageMs < staleMs) return false;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return false;
    return tryExclusiveCreate() === 'acquired';
  }

  releaseWarmupLock(lockFile);
  return tryExclusiveCreate() === 'acquired';
}

function spawnDetachedPrototypeWarmup({ cacheDir = '', spawnFn = null } = {}) {
  let lockFile = '';
  let lockAcquired = false;
  try {
    const targetCacheDir = cacheDir || getGpuCacheDir();
    mkdirSync(targetCacheDir, { recursive: true });
    lockFile = join(targetCacheDir, WARMUP_LOCK_FILE_NAME);
    lockAcquired = acquireWarmupLock(lockFile);
    if (!lockAcquired) return false;
    const scriptPath = fileURLToPath(import.meta.url);
    const args = [scriptPath, '--warm', ...(cacheDir ? ['--cache-dir', cacheDir] : [])];
    const sp = typeof spawnFn === 'function' ? spawnFn : spawn;
    const child = sp(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ...(cacheDir ? { TUNNEL_CACHE_DIR: cacheDir } : {}),
      },
    });
    if (child && typeof child.on === 'function') {
      child.on('error', () => {
        releaseWarmupLock(lockFile);
      });
    }
    child?.unref?.();
    return true;
  } catch {
    if (lockAcquired) {
      releaseWarmupLock(lockFile);
    }
    return false;
  }
}

export async function peekWarmSemanticTriage(
  promptText,
  {
    cfgOverride = null,
    cacheDir = '',
    embedTimeoutMs = SEMANTIC_TRIAGE_DEFAULTS.embedTimeoutMs,
    llmTimeoutMs = SEMANTIC_TRIAGE_DEFAULTS.llmTimeoutMs,
    allowGreyZoneLlm = true,
    requireWarmLlm = true,
    detachedWarm = true,
    spawnFn = null,
    httpFn = null,
    precomputedQueryVec = null,
  } = {}
) {
  const clean = String(promptText || '').trim();
  const empty = {
    ok: false,
    predictedClass: '',
    confidence: 0,
    margin: 0,
    isGreyZone: false,
    source: 'none',
    latencyMs: 0,
  };
  if (clean.length < 10) return empty;
  if (!httpFn && gpuRuntime.ollamaOfflineUntilTs > Date.now()) {
    return empty;
  }

  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (isGpuModelDisabled(cfg.gpuEmbedModel) || (!httpFn && !isGpuEmbedEnabled(cfg))) {
    return empty;
  }

  const triggerWarmup = () => {
    if (ramTriageWarmInFlight || httpFn) return;
    if (detachedWarm && (typeof spawnFn === 'function' || !process.env.NODE_TEST_CONTEXT)) {
      ramTriageWarmInFlight = true;
      spawnDetachedPrototypeWarmup({ cacheDir, spawnFn });
      ramTriageWarmInFlight = false;
    } else {
      ramTriageWarmInFlight = true;
      warmSemanticTriagePrototypes({ cfgOverride: cfg, cacheDir }).catch(() => {}).finally(() => {
        ramTriageWarmInFlight = false;
      });
    }
  };

  const t0 = Date.now();
  const store = loadSemanticTriageStore(cfg.gpuEmbedModel, { cacheDir });
  if (!store) {
    triggerWarmup();
    return { ...empty, warming: true };
  }

  try {
    let qVec = null;
    if (precomputedQueryVec && typeof precomputedQueryVec.length === 'number' && precomputedQueryVec.length > 0) {
      qVec = precomputedQueryVec instanceof Float32Array
        ? precomputedQueryVec
        : normalizeUnitVector(precomputedQueryVec, resolveMrlDim(precomputedQueryVec.length, cfg.gpuEmbedModel, cfg));
    } else {
      const doHttp = httpFn || ollamaHttpJson;
      const mrlDim = resolveNativeMrlDimensions(cfg.gpuEmbedModel, cfg);
      const res = await postTriageEmbedWithMrlFallback(
        doHttp,
        {
          model: cfg.gpuEmbedModel,
          input: formatTriageEmbedInput(clean, 'query', cfg.gpuEmbedModel),
          truncate: true,
          keep_alive: cfg.gpuEmbedKeepAlive || cfg.gpuKeepAlive,
        },
        embedTimeoutMs,
        cfg.gpuEndpoint,
        mrlDim
      );

      if (!res?.ok || !Array.isArray(res.data?.embeddings) || !Array.isArray(res.data.embeddings[0])) {
        return empty;
      }

      const rawVec = res.data.embeddings[0];
      qVec = normalizeUnitVector(rawVec, resolveMrlDim(rawVec.length, cfg.gpuEmbedModel, cfg));
    }
    if (store.dim > 0 && qVec.length !== store.dim) {
      ramTriageStore = null;
      triggerWarmup();
      return { ...empty, warming: true };
    }
    const knnRes = classifyQueryVectorSemanticTriage(qVec, store);
    if (!knnRes.ok) return empty;
    knnRes.latencyMs = Date.now() - t0;
    knnRes.model = cfg.gpuEmbedModel;

    // Grey-zone escalation to warm 9B JSON arbiter ONLY on substantive prompts with tiny margin
    if (
      allowGreyZoneLlm &&
      knnRes.isGreyZone &&
      clean.length >= SEMANTIC_TRIAGE_DEFAULTS.greyZoneMinChars
    ) {
      try {
        const llmRes = await classifyGreyZoneWithLocalLlm(clean, knnRes, {
          cfgOverride: cfg,
          timeoutMs: llmTimeoutMs,
          requireWarm: requireWarmLlm,
          httpFn,
        });
        if (llmRes?.ok) {
          return {
            ...llmRes,
            knnFallback: knnRes,
            latencyMs: Date.now() - t0,
          };
        }
      } catch {}
    }

    return knnRes;
  } catch {
    return empty;
  }
}

/**
 * Evaluates Safe-Upgrade policy for integrating Semantic Triage into computeTask3DMatrix / detectPromptIntentSignals.
 * Never downgrades explicit deterministic critical/deep signals!
 * @param {object|null} semanticTriage
 * @returns {{
 *   active: boolean,
 *   upgradeToDeep: boolean,
 *   upgradeToXlHighBlast: boolean,
 *   protectReadOnly: boolean,
 *   predictedClass: string,
 *   confidence: number,
 *   margin: number,
 *   source: string,
 *   model: string
 * }}
 */
export function evaluateSemanticTriagePolicy(semanticTriage = null) {
  if (!semanticTriage || !semanticTriage.ok || !semanticTriage.predictedClass) {
    return {
      active: false,
      upgradeToDeep: false,
      upgradeToXlHighBlast: false,
      protectReadOnly: false,
      predictedClass: '',
      confidence: 0,
      margin: 0,
      source: 'none',
      model: '',
    };
  }

  const cls = semanticTriage.predictedClass;
  const conf = Number(semanticTriage.confidence || 0);
  const margin = Number(semanticTriage.margin || 0);
  const isLlm = semanticTriage.source === 'llm_9b';

  // When both top-1 and top-2 are deep classes (narrow_deep vs arch_critical_xl),
  // measure separation against the strongest non-deep class so security/arch bugs aren't suppressed.
  let effectiveDeepMargin = margin;
  if (
    (cls === 'narrow_deep' || cls === 'arch_critical_xl') &&
    (semanticTriage.secondClass === 'narrow_deep' || semanticTriage.secondClass === 'arch_critical_xl') &&
    semanticTriage.scores &&
    typeof semanticTriage.scores === 'object'
  ) {
    const nonDeepMax = Math.max(
      0,
      ...Object.entries(semanticTriage.scores)
        .filter(([k]) => k !== 'narrow_deep' && k !== 'arch_critical_xl')
        .map(([, v]) => Number(v) || 0)
    );
    effectiveDeepMargin = Math.max(margin, Number(semanticTriage.topScore || 0) - nonDeepMax);
  }

  const upgradeToDeep =
    (cls === 'narrow_deep' || cls === 'arch_critical_xl') &&
    conf >= SEMANTIC_TRIAGE_DEFAULTS.minDeepConfidence &&
    (isLlm || effectiveDeepMargin >= SEMANTIC_TRIAGE_DEFAULTS.minDeepMargin);

  const upgradeToXlHighBlast =
    cls === 'arch_critical_xl' &&
    conf >= (isLlm ? 0.80 : 0.70) &&
    (isLlm || margin >= 0.055);

  const protectReadOnly =
    cls === 'read_only' &&
    conf >= SEMANTIC_TRIAGE_DEFAULTS.minReadOnlyConfidence &&
    (isLlm || margin >= SEMANTIC_TRIAGE_DEFAULTS.minReadOnlyMargin);

  return {
    active: upgradeToDeep || protectReadOnly,
    upgradeToDeep,
    upgradeToXlHighBlast,
    protectReadOnly,
    predictedClass: cls,
    confidence: conf,
    margin,
    source: semanticTriage.source || 'knn',
    model: semanticTriage.model || '',
  };
}

/**
 * Formats a compact diagnostic line ONLY when the semantic layer actually influenced the routing verdict.
 * @param {object} info
 */
export function formatSemanticTriageHint(info = null) {
  if (!info || !info.applied || !info.predictedClass) return '';
  const pct = Math.round(Math.max(0, Math.min(1, Number(info.confidence) || 0)) * 100);
  const via = info.source === 'llm_9b' ? (info.model || 'local-9B') : 'k-NN';
  const action = info.reason || info.predictedClass;
  return `🧠 [Semantic Triage: ${info.predictedClass} · ${pct}% via ${via} -> ${action}]`;
}

const isMainEntry = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = resolve(process.argv[1]);
    const b = resolve(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();

if (isMainEntry && process.argv.includes('--warm')) {
  const cdIdx = process.argv.indexOf('--cache-dir');
  const cliCacheDir = cdIdx >= 0 ? String(process.argv[cdIdx + 1] || '').trim() : '';
  const targetCacheDir = cliCacheDir || getGpuCacheDir();
  const lockFile = join(targetCacheDir, WARMUP_LOCK_FILE_NAME);
  let exitCode = 1;
  warmSemanticTriagePrototypes({ cacheDir: cliCacheDir })
    .then((res) => {
      exitCode = res?.ok ? 0 : 1;
    })
    .catch(() => {
      exitCode = 1;
    })
    .finally(() => {
      releaseWarmupLock(lockFile);
      process.exit(exitCode);
    });
}
