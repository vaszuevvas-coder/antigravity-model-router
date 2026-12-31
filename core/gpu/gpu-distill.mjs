/**
 * @file gpu-distill.mjs
 * @description SimHash distill cache and local log/file distillation via Ollama.
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { hashShingle64 } from '../cpu-graph-contracts.mjs';
import { atomicWriteJsonSync, safeReadJsonSync, withFileLockSync } from '../safe-json.mjs';
import { checkFileSecurity, redactSecretsInText } from '../security-guard.mjs';
import { normalizeLang, readActiveUiLanguage } from '../i18n.mjs';
import {
  RAM_DISTILL_CACHE_MAX,
  RAM_DISTILL_CACHE_TTL_MS,
  clampInt,
  computeOllamaSpeedMetrics,
  getGpuDistillCacheFile,
  gpuRuntime,
  inFlightDistillMap,
  isGpuModelDisabled,
  loadGpuConfig,
  ollamaHttpJson,
  ramDistillCache,
  readFreshTtlLruEntry,
  recordGpuTelemetryPatch,
  stripReasoningTags,
} from './gpu-shared-state.mjs';
import {
  detectOllamaModelThinkingCapability,
  ensureOllamaRunning,
  estimateModelVramMb,
  evaluateGpuThermalAndLoadGuard,
  evaluateVramModelFit,
  getCachedOllamaModelThinkingCapability,
  getCachedOrFetchOllamaTagMap,
  normalizeOllamaTag,
  probeNvidiaGpu,
  reconcileLoadedModelsVram,
  resolveEffectiveKvCacheType,
  resolveMoeAwareTimeoutMs,
  resolveResidentNumCtx,
  unloadModelsExceedingBudget,
} from './gpu-vram-runtime.mjs';

function popcnt32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function hammingDistance64(aHi, aLo, bHi, bLo) {
  return popcnt32((aHi ^ bHi) >>> 0) + popcnt32((aLo ^ bLo) >>> 0);
}

function computeErrorLogSimHash64(text = '') {
  const norm = String(text || '')
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, ' <ts> ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, ' <uuid> ')
    .replace(/\b0x[0-9a-f]+\b/g, ' <hex> ');
  const tokens = norm.match(/[a-zа-яё0-9_]+/gi);
  if (!tokens || tokens.length < 6) return null;
  const weights = new Int32Array(64);
  for (let i = 0; i < tokens.length; i++) {
    const [hi, lo] = hashShingle64(tokens[i]);
    for (let b = 0; b < 32; b++) {
      weights[b] += ((lo >>> b) & 1) ? 1 : -1;
      weights[32 + b] += ((hi >>> b) & 1) ? 1 : -1;
    }
  }
  let lo = 0;
  let hi = 0;
  for (let b = 0; b < 32; b++) {
    if (weights[b] > 0) lo = (lo | (1 << b)) >>> 0;
    if (weights[32 + b] > 0) hi = (hi | (1 << b)) >>> 0;
  }
  return { hi: hi >>> 0, lo: lo >>> 0 };
}

export function ensureDistillCacheLoaded() {
  const cacheFile = getGpuDistillCacheFile();
  if (gpuRuntime.ramDistillCacheLoaded && gpuRuntime.ramDistillCachePath === cacheFile) return;
  if (gpuRuntime.ramDistillCachePath && gpuRuntime.ramDistillCachePath !== cacheFile) {
    if (gpuRuntime.distillCacheSaveTimer) {
      clearTimeout(gpuRuntime.distillCacheSaveTimer);
      gpuRuntime.distillCacheSaveTimer = null;
      persistDistillCacheNow(gpuRuntime.ramDistillCachePath);
    }
    ramDistillCache.clear();
  }
  gpuRuntime.ramDistillCacheLoaded = true;
  gpuRuntime.ramDistillCachePath = cacheFile;
  try {
    if (!existsSync(cacheFile)) return;
    const parsed = safeReadJsonSync(cacheFile, () => null, { selfHeal: false });
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    const now = Date.now();
    for (const item of entries) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, entry] = item;
      if (!key || !entry || typeof entry !== 'object') continue;
      if ((now - (entry.ts || 0)) >= RAM_DISTILL_CACHE_TTL_MS) continue;
      if (ramDistillCache.size >= RAM_DISTILL_CACHE_MAX) {
        const oldest = ramDistillCache.keys().next().value;
        if (oldest !== undefined) ramDistillCache.delete(oldest);
      }
      ramDistillCache.set(String(key), entry);
    }
  } catch {}
}

export function persistDistillCacheNow(targetFile = '') {
  try {
    if (targetFile && gpuRuntime.ramDistillCachePath && gpuRuntime.ramDistillCachePath !== targetFile) {
      return;
    }
    const cacheFile = targetFile || gpuRuntime.ramDistillCachePath || getGpuDistillCacheFile();
    const cacheDir = path.dirname(cacheFile);
    if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });
    withFileLockSync(cacheFile, () => {
      const now = Date.now();
      const merged = new Map();
      const existing = existsSync(cacheFile) ? safeReadJsonSync(cacheFile, () => null, { selfHeal: false }) : null;
      const diskEntries = Array.isArray(existing?.entries) ? existing.entries : [];
      for (const item of diskEntries) {
        if (!Array.isArray(item) || item.length !== 2) continue;
        const [k, e] = item;
        if (!k || !e || typeof e !== 'object') continue;
        if ((now - (e.ts || 0)) >= RAM_DISTILL_CACHE_TTL_MS) continue;
        merged.set(String(k), e);
      }
      for (const [key, entry] of ramDistillCache.entries()) {
        if (!entry || (now - (entry.ts || 0)) >= RAM_DISTILL_CACHE_TTL_MS) continue;
        const prev = merged.get(key);
        if (!prev || Number(entry.ts || 0) >= Number(prev.ts || 0)) {
          merged.set(key, entry);
        }
      }
      const entries = Array.from(merged.entries())
        .sort((a, b) => Number(a[1]?.ts || 0) - Number(b[1]?.ts || 0))
        .slice(-RAM_DISTILL_CACHE_MAX);
      atomicWriteJsonSync(cacheFile, { version: 1, entries }, { spaces: 0 });
    });
  } catch {}
}

function schedulePersistDistillCache() {
  if (gpuRuntime.distillCacheSaveTimer) return;
  const targetFile = gpuRuntime.ramDistillCachePath || getGpuDistillCacheFile();
  gpuRuntime.distillCacheSaveTimer = setTimeout(() => {
    gpuRuntime.distillCacheSaveTimer = null;
    if (gpuRuntime.ramDistillCachePath !== targetFile) return;
    persistDistillCacheNow(targetFile);
  }, 1200);
  if (typeof gpuRuntime.distillCacheSaveTimer.unref === 'function') {
    gpuRuntime.distillCacheSaveTimer.unref();
  }
}

export function getFreshDistillCacheEntry(key) {
  return readFreshTtlLruEntry(ramDistillCache, key, RAM_DISTILL_CACHE_TTL_MS);
}

export function setDistillCacheEntry(key, entry) {
  ensureDistillCacheLoaded();
  if (ramDistillCache.has(key)) {
    ramDistillCache.delete(key);
  } else if (ramDistillCache.size >= RAM_DISTILL_CACHE_MAX) {
    const oldestKey = ramDistillCache.keys().next().value;
    if (oldestKey !== undefined) ramDistillCache.delete(oldestKey);
  }
  ramDistillCache.set(key, entry);
  schedulePersistDistillCache();
}

const DISTILL_MAX_INPUT_CHARS_Q8_CAP = 84_000;
const DISTILL_MAX_INPUT_CHARS_Q4_CAP = 131_072;

/**
 * Computes safe distillation input character budget from resident `num_ctx` and KV quantization.
 * Expands proportionally at `residentNumCtx >= 32768` with `q4_0` KV-cache up to a hard cap
 * (protecting prefill latency < 25s) while keeping <32K and `q8_0` budgets conservative.
 * @param {number} residentNumCtx
 * @param {number} [maxOutputTokens=450]
 * @param {object} [cfg={}]
 * @returns {number}
 */
export function computeDistillMaxInputChars(residentNumCtx, maxOutputTokens = 450, cfg = {}) {
  const safeOut = clampInt(maxOutputTokens, 64, 2048, 450);
  const ctx = Number.isFinite(Number(residentNumCtx)) && Number(residentNumCtx) > 0
    ? Math.round(Number(residentNumCtx))
    : 4096;
  const usableTokens = Math.max(1000, ctx - safeOut - 500);
  const kvCacheType = resolveEffectiveKvCacheType(cfg, ctx);
  if (ctx >= 32768 && kvCacheType === 'q4_0') {
    return Math.min(DISTILL_MAX_INPUT_CHARS_Q4_CAP, Math.max(4000, Math.floor(usableTokens * 2.75)));
  }
  return Math.min(DISTILL_MAX_INPUT_CHARS_Q8_CAP, Math.max(4000, Math.floor(usableTokens * 2.6)));
}

/**
 * Вычисляет стабильный резидентный размер контекста num_ctx, делегируя в resolveResidentNumCtx
 * (сохраняет обратную совместимость сигнатуры computeSafeNumCtx).
 */
export function computeSafeNumCtx(cfg = {}, hw = null, loadedModels = [], _estimatedPromptChars = 4000, tagMap = null) {
  return resolveResidentNumCtx(cfg, hw, loadedModels, tagMap);
}

/**
 * Умная обрезка сверхдлинного текста перед отправкой в локальную LLM (сохраняет шапку + строки с ошибками/совпадениями + хвост).
 */
function prepareBoundedInput(rawText, query, maxChars) {
  const text = String(rawText || '');
  const safeMaxChars = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : 4000;
  if (text.length <= safeMaxChars) return { text, truncated: false };

  const lines = text.split(/\r?\n/);
  // Reserve headroom for section markers so tail is never clipped
  const markerOverhead = 68;
  const effectiveBudget = Math.max(0, safeMaxChars - markerOverhead);
  const headBudget = Math.floor(effectiveBudget * 0.25);
  const tailBudget = Math.floor(effectiveBudget * 0.45);
  const midBudget = Math.max(0, effectiveBudget - headBudget - tailBudget);

  const head = text.slice(0, headBudget);
  const tail = text.slice(text.length - tailBudget);

  // Отбираем ключевые строки из середины (ошибки, исключения, слова из query)
  const keywords = String(query || '').toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  const midMatches = [];
  let midLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isImportant = /(?:error|exception|fail|failed|fatal|warn|traceback|at\s+\S+:\d+)/i.test(line)
      || (keywords.length > 0 && keywords.some((k) => line.toLowerCase().includes(k)));
    if (isImportant) {
      const tagged = /^L\d+:\s/.test(line) ? line.slice(0, 260) : `L${i + 1}: ${line.slice(0, 260)}`;
      const extra = (midMatches.length > 0 ? 1 : 0) + tagged.length;
      if (midLen + extra > midBudget) break;
      midMatches.push(tagged);
      midLen += extra;
    }
  }

  const combined = `${head}\n\n... [KEY LINES SAMPLED: ${midMatches.length}] ...\n${midMatches.join('\n')}\n\n... [TAIL] ...\n${tail}`;
  return { text: combined.length > safeMaxChars ? combined.slice(0, safeMaxChars) : combined, truncated: true };
}

function buildDistillSystemPrompt(mode = 'general') {
  switch (mode) {
    case 'error_log':
      return 'You are a concise technical log distiller. Extract: 1) Exact root error/exit code, 2) Exact file path and line numbers if present, 3) Failed assertion/command, 4) One-line cause. NEVER invent paths or symbols. Reply strictly in <= 12 compact bullets.';
    case 'docs':
      return 'You are a precise documentation distiller. Extract only actionable APIs, exact signatures, flags, limits, and constraints relevant to the user question. Preserve exact symbol names and URLs verbatim. Be ultra concise.';
    case 'code_digest':
      return 'You are a code reader assistant. Summarize exact responsibilities, exported functions, side effects, and dependencies with verbatim file:line citations. Omit boilerplate.';
    case 'qa':
      return 'Answer the user question strictly from the provided text with exact citations and zero filler.';
    default:
      return 'Compress the provided raw text into concise, high-signal technical facts. Preserve all file paths, symbol names, numbers, and error messages verbatim. No fluff.';
  }
}

/**
 * Прогоняет объёмный текст, лог или документацию через локальную LLM на RTX 4070 Ti SUPER.
 * @param {object} params
 * @param {string} params.text Исходный сырой текст
 * @param {string} [params.query=''] Конкретный вопрос / фокус сжатия
 * @param {string} [params.mode='general'] error_log | docs | code_digest | qa | general
 * @param {number} [params.maxOutputTokens=450]
 * @param {number} [params.timeoutMs=35000]
 * @param {string} [params.model]
 */
export async function distillText(rawParams = {}) {
  const {
    text = '',
    query = '',
    mode = 'general',
    maxOutputTokens = 450,
    timeoutMs = 35000,
    model = '',
    minFreeVramMb = 0,
    strictTimeout = false,
    workspaceRoot = '',
    _skipAtFile = false,
    lang = '',
    cfgOverride = null,
    httpJsonFn = null,
    hwProbeFn = null,
    useDistillCache = false,
    skipThermalGuard = false,
    _bypassCache = false,
  } = (rawParams && typeof rawParams === 'object' ? rawParams : {});
  const rawText = String(text || '');
  const trimmedText = rawText.trim();
  if (!trimmedText) {
    return { ok: false, error: 'Empty input text' };
  }
  const cleanQuery = typeof query === 'string'
    ? query.trim()
    : (query == null ? '' : String(query).trim());

  if (!_skipAtFile && !trimmedText.includes('\n') && trimmedText.startsWith('@file:')) {
    const extractedPath = trimmedText.slice(6).trim().replace(/^["']|["']$/g, '');
    if (!extractedPath) {
      return { ok: false, error: 'Empty @file: path' };
    }
    return distillLocalFile({
      filePath: extractedPath,
      workspaceRoot,
      query: cleanQuery,
      mode,
      maxOutputTokens,
      timeoutMs,
      model,
      minFreeVramMb,
      strictTimeout,
      lang,
      cfgOverride,
      httpJsonFn,
      hwProbeFn,
      useDistillCache,
      skipThermalGuard,
      _bypassCache,
    });
  }

  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  if (!cfg.gpuEnabled) {
    return { ok: false, error: 'GPU engine disabled' };
  }

  const callHttp = httpJsonFn || ollamaHttpJson;
  const requestedModel = model || cfg.gpuChatModel;
  if (isGpuModelDisabled(requestedModel)) {
    return { ok: false, disabled: true, error: 'GPU chat/distill model disabled' };
  }
  const requestedTag = normalizeOllamaTag(requestedModel);
  const allowCache = !_bypassCache && (!httpJsonFn || useDistillCache);
  const safeMaxOutputTokens = clampInt(maxOutputTokens, 64, 2048, 450);
  const normalizedText = rawText.replace(/\r\n/g, '\n').trim();
  const exactCacheKey = allowCache
    ? createHash('sha256')
        .update(`${requestedTag}|${mode}|${safeMaxOutputTokens}|${cleanQuery}|${normalizedText}`)
        .digest('hex')
    : '';
  const errorSimHash = allowCache && mode === 'error_log' ? computeErrorLogSimHash64(normalizedText) : null;

  if (allowCache) {
    ensureDistillCacheLoaded();
    let hitEntry = getFreshDistillCacheEntry(exactCacheKey);
    if (!hitEntry && mode === 'error_log' && errorSimHash) {
      const now = Date.now();
      for (const [k, entry] of ramDistillCache.entries()) {
        if (!entry || entry.kind !== 'distill') continue;
        if ((now - (entry.ts || 0)) >= RAM_DISTILL_CACHE_TTL_MS) continue;
        if (
          entry.requestedTag !== requestedTag ||
          entry.mode !== 'error_log' ||
          entry.maxOutputTokens !== safeMaxOutputTokens ||
          entry.query !== cleanQuery ||
          entry.simhashHi == null ||
          entry.simhashLo == null
        ) {
          continue;
        }
        const lenRatio = normalizedText.length / Math.max(1, entry.textLen || 1);
        if (lenRatio < 0.9 || lenRatio > 1.1) continue;
        if (hammingDistance64(errorSimHash.hi, errorSimHash.lo, entry.simhashHi, entry.simhashLo) <= 2) {
          hitEntry = getFreshDistillCacheEntry(k);
          break;
        }
      }
    }
    if (hitEntry && hitEntry.res) {
      recordGpuTelemetryPatch((cur) => ({
        ...cur,
        distillCacheHits: (cur.distillCacheHits || 0) + 1,
        savedTokensEstimate: (cur.savedTokensEstimate || 0) + (hitEntry.res.savedTokensEstimate || 0),
      }));
      return { ...hitEntry.res, fromRamCache: true, latencyMs: 0.2 };
    }
  }

  const effectiveLang = normalizeLang(lang || cfgOverride?.uiLanguage || cfg.uiLanguage || readActiveUiLanguage(), 'en');
  const safeMinFreeVramMb = Math.max(0, Number(minFreeVramMb) || 0);
  const safeTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Math.round(Number(timeoutMs)) : 35000;
  const rawHash = createHash('sha1').update(rawText).digest('hex');
  const dedupKey = createHash('sha1')
    .update(`${requestedTag}|${Boolean(model)}|${Boolean(allowCache)}|${effectiveLang}|${cfg.gpuMaxVramMb}|${cfg.gpuEndpoint || ''}|${mode}|${safeMaxOutputTokens}|${safeMinFreeVramMb}|${Boolean(strictTimeout)}|${Boolean(skipThermalGuard)}|${safeTimeoutMs}|${cleanQuery}|${rawText.length}|${rawHash}`)
    .digest('hex')
    .slice(0, 20);
  if (!httpJsonFn && inFlightDistillMap.has(dedupKey)) {
    return inFlightDistillMap.get(dedupKey).then((res) => (res && typeof res === 'object' ? { ...res } : res));
  }

  const runPromise = (async () => {
    const hw = hwProbeFn ? hwProbeFn() : probeNvidiaGpu();
    if (!skipThermalGuard) {
      const thermalGuard = evaluateGpuThermalAndLoadGuard(hw, { isBackground: false });
      if (thermalGuard.throttled) {
        return {
          ok: false,
          skippedThermalGuard: true,
          thermalReason: thermalGuard.reason,
          tempC: thermalGuard.tempC,
          utilPct: thermalGuard.utilPct,
          error: thermalGuard.message,
        };
      }
    }

    if (!httpJsonFn) {
      const ready = await ensureOllamaRunning(cfg);
      if (!ready.ok) {
        return { ok: false, error: ready.error || 'Ollama not reachable' };
      }
    }

    const psRes = await callHttp('GET', '/api/ps', null, 800, cfg.gpuEndpoint);
    let loadedModels = Array.isArray(psRes?.data?.models) ? psRes.data.models : [];

    let tagSource = null;
    if (httpJsonFn) {
      const tagsRes = await callHttp('GET', '/api/tags', null, 800, cfg.gpuEndpoint);
      tagSource = tagsRes?.ok && Array.isArray(tagsRes.data?.models) ? tagsRes.data.models : null;
    } else {
      tagSource = await getCachedOrFetchOllamaTagMap(cfg);
    }

    const fit = evaluateVramModelFit({
      cfg: { ...cfg, gpuChatModel: requestedModel },
      tagModels: tagSource,
      loadedModels,
      hw,
    });
    const tagInventoryKnown = Array.isArray(tagSource) || (tagSource instanceof Map && tagSource.size > 0);

    let targetModel = requestedModel;
    if (fit.selectedSizeFits && (!tagInventoryKnown || fit.selectedChatDownloaded)) {
      targetModel = requestedModel;
    } else if (!model && fit.bestFallbackChatModel) {
      targetModel = fit.bestFallbackChatModel;
    } else {
      await unloadModelsExceedingBudget({ cfg, loadedModels, tagModels: tagSource, hw, callHttp });
      const isEn = effectiveLang === 'en';
      if (tagInventoryKnown && !fit.selectedChatDownloaded && fit.selectedSizeFits) {
        return {
          ok: false,
          needsModelDownload: fit.needsModelDownload,
          recommendedPullModel: fit.recommendedPullModel,
          error: isEn
            ? (fit.reasonEn || `Model ${requestedModel} is not downloaded in Ollama`)
            : (fit.reasonRu || `Модель ${requestedModel} не скачана в Ollama`),
        };
      }
      const explicitPinnedWithFallback = Boolean(model && fit.bestFallbackChatModel);
      const estGb = (fit.selectedChatEstVramMb / 1024).toFixed(1);
      return {
        ok: false,
        skippedVramCap: true,
        needsModelDownload: fit.needsModelDownload,
        recommendedPullModel: fit.recommendedPullModel,
        error: explicitPinnedWithFallback
          ? (isEn
            ? `Model ${requestedModel} (~${estGb} GB VRAM) exceeds the ${fit.capGb} GB VRAM limit (explicitly requested; fallback ${fit.bestFallbackChatModel} not used)`
            : `Модель ${requestedModel} (~${estGb} ГБ в VRAM) превышает лимит ${fit.capGb} ГБ VRAM (задана явно; совместимая ${fit.bestFallbackChatModel} не использована)`)
          : (isEn
            ? (fit.reasonEn || fit.reasonRu || `Model ${requestedModel} exceeds the ${fit.capGb} GB VRAM limit`)
            : (fit.reasonRu || fit.reasonEn || `Модель ${requestedModel} превышает лимит ${fit.capGb} ГБ VRAM`)),
      };
    }

    const targetTag = normalizeOllamaTag(targetModel);
    const targetEstVramMb = estimateModelVramMb(targetModel, tagSource, [], cfg.gpuEmbedModel);
    const preUnloadOllamaMb = reconcileLoadedModelsVram(loadedModels, tagSource, hw).loadedVramMb || 0;
    const unloadRes = await unloadModelsExceedingBudget({
      cfg,
      loadedModels,
      tagModels: tagSource,
      hw,
      callHttp,
      reserveForModel: { name: targetModel, estVramMb: targetEstVramMb, isEmbed: false },
    });
    loadedModels = unloadRes.remainingRaw;
    const ollamaLoadedMb = unloadRes.loadedVramMb;
    const freedVramMb = Math.max(0, preUnloadOllamaMb - ollamaLoadedMb);
    let effectiveHw = hw;
    if (unloadRes.unloaded?.length > 0 && hw?.available) {
      if (!hwProbeFn) {
        const reprobed = probeNvidiaGpu(true);
        const creditedFree = Math.min(Number(hw.totalMb || Infinity), (Number(hw.freeMb) || 0) + freedVramMb);
        effectiveHw = {
          ...(reprobed?.available ? reprobed : hw),
          freeMb: Math.max(Number(reprobed?.freeMb || 0), creditedFree),
        };
      } else if (freedVramMb > 0) {
        effectiveHw = {
          ...hw,
          freeMb: Math.min(Number(hw.totalMb || Infinity), (Number(hw.freeMb) || 0) + freedVramMb),
        };
      }
    }
    const isModelWarm = loadedModels.some((m) => normalizeOllamaTag(m?.name || m?.model || '') === targetTag);

    if (minFreeVramMb > 0 && !isModelWarm && effectiveHw?.available && (effectiveHw.freeMb + ollamaLoadedMb) < minFreeVramMb) {
      return {
        ok: false,
        skippedLowVram: true,
        error: `Insufficient free VRAM (${effectiveHw.freeMb}MB + ${ollamaLoadedMb}MB < ${minFreeVramMb}MB)`,
      };
    }

    const numCtx = computeSafeNumCtx(cfg, effectiveHw, loadedModels, rawText.length + cleanQuery.length, tagSource);
    const clampedTimeoutMs = clampInt(timeoutMs, 1500, 120000, 35000);
    const baseTimeoutMs = strictTimeout
      ? clampInt(timeoutMs, 1500, 60000, 11500)
      : (isModelWarm ? Math.max(clampedTimeoutMs, 20000) : Math.max(clampedTimeoutMs, 55000));
    const effectiveTimeoutMs = strictTimeout
      ? baseTimeoutMs
      : Math.max(baseTimeoutMs, resolveMoeAwareTimeoutMs(baseTimeoutMs, cfg, targetModel));
    const maxInputChars = computeDistillMaxInputChars(numCtx, safeMaxOutputTokens, cfg);
    const bounded = prepareBoundedInput(rawText, cleanQuery, maxInputChars);

    const userMsg = cleanQuery
      ? `FOCUS QUESTION: ${cleanQuery}\n\nRAW INPUT (${rawText.length} chars):\n${bounded.text}`
      : `Compress and extract key technical facts from this input (${rawText.length} chars):\n${bounded.text}`;

    const body = {
      model: targetModel,
      stream: false,
      keep_alive: cfg.gpuKeepAlive,
      messages: [
        { role: 'system', content: buildDistillSystemPrompt(mode) },
        { role: 'user', content: userMsg },
      ],
      options: {
        num_ctx: numCtx,
        num_predict: safeMaxOutputTokens,
        temperature: 0.1,
      },
    };
    const isThinkingModel = httpJsonFn
      ? (getCachedOllamaModelThinkingCapability(targetModel, cfg.gpuEndpoint) ?? /qwen3|gemma4|deepseek/i.test(targetModel))
      : Boolean((await detectOllamaModelThinkingCapability(targetModel, cfg, { timeoutMs: 450 }))?.thinking);
    if (isThinkingModel) {
      body.think = false;
    }

    const t0 = Date.now();
    let chatRes = await callHttp('POST', '/api/chat', body, effectiveTimeoutMs, cfg.gpuEndpoint);
    if (!chatRes.ok && Object.hasOwn(body, 'think') && /think/i.test(String(chatRes.error || ''))) {
      const retryTimeoutMs = strictTimeout
        ? effectiveTimeoutMs - (Date.now() - t0)
        : effectiveTimeoutMs;
      if (!strictTimeout || retryTimeoutMs >= 1000) {
        delete body.think;
        chatRes = await callHttp('POST', '/api/chat', body, retryTimeoutMs, cfg.gpuEndpoint);
      }
    }
    const latencyMs = Date.now() - t0;

    if (!chatRes.ok) {
      return { ok: false, error: chatRes.error || 'Ollama /api/chat failed', latencyMs };
    }

    const distilled = stripReasoningTags(String(chatRes.data?.message?.content || '')).trim();
    if (!distilled) {
      return { ok: false, error: 'Ollama /api/chat returned empty content', latencyMs };
    }
    const savedChars = Math.max(0, rawText.length - distilled.length);
    const savedTokensEstimate = Math.round(savedChars / 3.8);
    const speedMetrics = computeOllamaSpeedMetrics(chatRes.data);

    if (!httpJsonFn) {
      recordGpuTelemetryPatch((cur) => ({
        ...cur,
        distillCalls: (cur.distillCalls || 0) + 1,
        rawCharsProcessed: (cur.rawCharsProcessed || 0) + rawText.length,
        distilledCharsReturned: (cur.distilledCharsReturned || 0) + distilled.length,
        savedChars: (cur.savedChars || 0) + savedChars,
        savedTokensEstimate: (cur.savedTokensEstimate || 0) + savedTokensEstimate,
        lastLatencyMs: latencyMs,
        ...(speedMetrics.prefillTokPerSec > 0 ? { lastPrefillTokPerSec: speedMetrics.prefillTokPerSec } : {}),
        ...(speedMetrics.decodeTokPerSec > 0 ? { lastDecodeTokPerSec: speedMetrics.decodeTokPerSec } : {}),
        lastModel: targetModel,
        lastMode: mode,
        lastAt: new Date().toISOString(),
      }));
    }

    const resultObj = {
      ok: true,
      model: targetModel,
      autoSwitchedFrom: targetModel !== requestedModel ? requestedModel : undefined,
      mode,
      numCtx,
      truncatedInput: bounded.truncated,
      originalChars: rawText.length,
      distilledChars: distilled.length,
      savedChars,
      savedTokensEstimate,
      latencyMs,
      promptEvalCount: chatRes.data?.prompt_eval_count || 0,
      evalCount: chatRes.data?.eval_count || 0,
      prefillTokPerSec: speedMetrics.prefillTokPerSec,
      decodeTokPerSec: speedMetrics.decodeTokPerSec,
      summary: distilled,
    };

    if (allowCache) {
      setDistillCacheEntry(exactCacheKey, {
        kind: 'distill',
        ts: Date.now(),
        requestedTag,
        mode,
        maxOutputTokens: safeMaxOutputTokens,
        query: cleanQuery,
        textLen: normalizedText.length,
        simhashHi: errorSimHash ? errorSimHash.hi : null,
        simhashLo: errorSimHash ? errorSimHash.lo : null,
        res: resultObj,
      });
    }

    return { ...resultObj };
  })();

  if (httpJsonFn) {
    return runPromise;
  }
  inFlightDistillMap.set(dedupKey, runPromise);
  try {
    return await runPromise;
  } finally {
    if (inFlightDistillMap.get(dedupKey) === runPromise) {
      inFlightDistillMap.delete(dedupKey);
    }
  }
}

/**
 * Читает локальный файл/лог с диска с проверкой Security Guard и прогоняет через локальную GPU-модель
 * без траты облачных входных или выходных токенов на передачу сырого текста.
 * @param {object} params
 */
/**
 * Decodes a text buffer while transparently supporting UTF-16LE/BE (with or without BOM)
 * and UTF-8 BOM, rejecting true binary buffers containing NUL bytes.
 * @param {Buffer} buf
 * @param {number} [maxProbe=4096]
 * @returns {{ ok: boolean, encoding?: string, text?: string, error?: string }}
 */
export function decodeTextBufferAutoUtf(buf, maxProbe = 4096) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { ok: true, encoding: 'utf8', text: '' };
  }
  const probeLen = Math.min(buf.length, Math.max(16, Number(maxProbe) || 4096));

  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return {
      ok: true,
      encoding: 'utf16le',
      text: buf.subarray(2).toString('utf16le').replace(/^\uFEFF/, ''),
    };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    for (let i = 0; i + 1 < body.length; i += 2) {
      const tmp = body[i];
      body[i] = body[i + 1];
      body[i + 1] = tmp;
    }
    return {
      ok: true,
      encoding: 'utf16be',
      text: body.toString('utf16le').replace(/^\uFEFF/, ''),
    };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const afterBom = buf.subarray(3);
    if (afterBom.subarray(0, Math.min(afterBom.length, probeLen)).includes(0)) {
      return { ok: false, error: 'Binary file detected (NUL bytes in header); distillation skipped' };
    }
    return {
      ok: true,
      encoding: 'utf8-bom',
      text: afterBom.toString('utf8'),
    };
  }

  const probe = buf.subarray(0, probeLen);
  if (probe.includes(0)) {
    if (buf.length >= 4 && buf.length % 2 === 0) {
      let evenZeros = 0;
      let oddZeros = 0;
      const evenProbeLen = probe.length - (probe.length % 2);
      const pairs = evenProbeLen / 2;
      for (let i = 0; i < evenProbeLen; i += 2) {
        if (probe[i] === 0) evenZeros++;
        if (probe[i + 1] === 0) oddZeros++;
      }
      const minZeros = Math.max(1, Math.ceil(pairs * 0.4));
      if (pairs >= 2 && evenZeros === 0 && oddZeros >= minZeros) {
        return {
          ok: true,
          encoding: 'utf16le',
          text: buf.toString('utf16le').replace(/^\uFEFF/, ''),
        };
      }
      if (pairs >= 2 && oddZeros === 0 && evenZeros >= minZeros) {
        const swapped = Buffer.from(buf);
        for (let i = 0; i + 1 < swapped.length; i += 2) {
          const tmp = swapped[i];
          swapped[i] = swapped[i + 1];
          swapped[i + 1] = tmp;
        }
        return {
          ok: true,
          encoding: 'utf16be',
          text: swapped.toString('utf16le').replace(/^\uFEFF/, ''),
        };
      }
    }
    return { ok: false, error: 'Binary file detected (NUL bytes in header); distillation skipped' };
  }

  return { ok: true, encoding: 'utf8', text: buf.toString('utf8') };
}

function decodeTailSliceWithEncoding(buf, encoding = 'utf8') {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (encoding === 'utf16le') {
    const evenLen = buf.length - (buf.length % 2);
    return buf.subarray(0, evenLen).toString('utf16le');
  }
  if (encoding === 'utf16be') {
    const evenLen = buf.length - (buf.length % 2);
    const copy = Buffer.from(buf.subarray(0, evenLen));
    for (let i = 0; i + 1 < copy.length; i += 2) {
      const tmp = copy[i];
      copy[i] = copy[i + 1];
      copy[i + 1] = tmp;
    }
    return copy.toString('utf16le');
  }
  return buf.toString('utf8');
}

export async function distillLocalFile(rawOpts = {}) {
  const {
    filePath = '',
    workspaceRoot = '',
    startLine = 0,
    endLine = 0,
    query = '',
    mode = 'general',
    maxOutputTokens = 450,
    timeoutMs = 35000,
    model = '',
    minFreeVramMb = 0,
    strictTimeout = false,
    lang = '',
    cfgOverride = null,
    httpJsonFn = null,
    hwProbeFn = null,
    useDistillCache = false,
    skipThermalGuard = false,
    _bypassCache = false,
  } = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {});
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return { ok: false, error: 'Invalid filePath' };
  }
  const cleanFilePath = filePath.trim();
  const wsRoot = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  const absPath = path.isAbsolute(cleanFilePath) ? path.resolve(cleanFilePath) : path.resolve(wsRoot, cleanFilePath);

  const sec = checkFileSecurity({ filePath: absPath, workspaceRoot: wsRoot, toolName: 'gpu_distill', enforceWorkspaceBoundary: true });
  if (!sec.allow) {
    return { ok: false, blocked: true, error: sec.reason || 'Access denied by Security Guard' };
  }

  const cfgPre = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const requestedModel = model || cfgPre.gpuChatModel;
  if (isGpuModelDisabled(requestedModel)) {
    return { ok: false, disabled: true, error: 'GPU chat/distill model disabled', sourceFile: absPath };
  }

  let realAbsPath = absPath;
  let st;
  try {
    if (!existsSync(absPath)) {
      return { ok: false, error: `File not found: ${absPath}` };
    }
    realAbsPath = realpathSync(absPath);
    if (realAbsPath !== absPath) {
      const realSec = checkFileSecurity({ filePath: realAbsPath, workspaceRoot: wsRoot, toolName: 'gpu_distill', enforceWorkspaceBoundary: true });
      if (!realSec.allow) {
        return { ok: false, blocked: true, error: realSec.reason || 'Access denied by Security Guard' };
      }
    }
    st = statSync(realAbsPath);
    if (!st.isFile()) {
      return { ok: false, error: `Not a regular file: ${realAbsPath}` };
    }
  } catch (err) {
    return { ok: false, error: `Cannot stat file: ${err.message}` };
  }

  const MAX_FULL_READ_BYTES = 2 * 1024 * 1024;
  let rawText = '';
  let lineStartOffset = 1;
  let usedChunkedSlice = false;
  let chunkedSliceFooter = '';
  try {
    if (st.size <= MAX_FULL_READ_BYTES) {
      const buf = readFileSync(realAbsPath);
      const decoded = decodeTextBufferAutoUtf(buf, 4096);
      if (!decoded.ok) {
        return { ok: false, error: decoded.error || 'Binary file detected (NUL bytes in header); distillation skipped' };
      }
      rawText = decoded.text;
    } else {
      const wantSlice = Number(startLine) > 0 || Number(endLine) > 0;
      const headBytes = 512 * 1024;
      const tailBytes = 1536 * 1024;
      const fd = openSync(realAbsPath, 'r');
      try {
        let chunkedSliceAttempted = false;
        let sliceOutOfRange = false;
        let sliceRangeLabel = '';
        if (wantSlice) {
          const sReq = Math.max(1, Math.trunc(Number(startLine) || 1));
          const hasEnd = Number(endLine) > 0;
          const eReq = hasEnd ? Math.trunc(Number(endLine)) : sReq + 500;
          if (hasEnd && sReq > eReq) {
            return { ok: false, error: `Invalid line range: startLine (${sReq}) > endLine (${eReq})` };
          }
          sliceRangeLabel = `L${sReq}-L${eReq}`;
          const CHUNK_SIZE = 256 * 1024;
          const readBuf = Buffer.alloc(CHUNK_SIZE);
          let pos = 0;
          const sliceUtf8ToMaxBytes = (str, maxBytes) => {
            if (maxBytes <= 0 || !str) return '';
            const totalBytes = Buffer.byteLength(str, 'utf8');
            if (totalBytes <= maxBytes) return str;
            if (totalBytes === str.length) return str.slice(0, maxBytes);
            const buf = Buffer.from(str, 'utf8');
            let cut = Math.min(maxBytes, buf.length);
            while (cut > 0 && (buf[cut] & 0xc0) === 0x80) {
              cut--;
            }
            return buf.subarray(0, cut).toString('utf8');
          };
          const createBoundedLineCollector = () => {
            let curLine = 1;
            const carryParts = [];
            let carryBytes = 0;
            const collected = [];
            let collectedBytes = 0;
            let truncated = false;
            let pendingCr = false;

            const flushCurrentLine = (addNewlineByte) => {
              const lineStr = carryParts.length === 0
                ? ''
                : (carryParts.length === 1 ? carryParts[0] : carryParts.join(''));
              collected.push(lineStr);
              collectedBytes += carryBytes + (addNewlineByte ? 1 : 0);
              carryParts.length = 0;
              carryBytes = 0;
              if (collectedBytes >= MAX_FULL_READ_BYTES) {
                truncated = true;
              }
            };

            const appendToCarry = (seg) => {
              if (!seg || truncated) return;
              const remaining = MAX_FULL_READ_BYTES - (collectedBytes + carryBytes);
              if (remaining <= 0) {
                if (carryParts.length > 0) flushCurrentLine(false);
                truncated = true;
                return;
              }
              const segBytes = Buffer.byteLength(seg, 'utf8');
              if (segBytes <= remaining) {
                carryParts.push(seg);
                carryBytes += segBytes;
                return;
              }
              const clipped = sliceUtf8ToMaxBytes(seg, remaining);
              if (clipped) {
                carryParts.push(clipped);
                carryBytes += Buffer.byteLength(clipped, 'utf8');
              }
              if (carryParts.length > 0) {
                flushCurrentLine(false);
              }
              truncated = true;
            };

            const pushChunk = (chunkStr) => {
              if (!chunkStr || curLine > eReq || truncated) return;
              const len = chunkStr.length;
              let idx = 0;
              if (pendingCr) {
                pendingCr = false;
                if (chunkStr.charCodeAt(0) === 10) {
                  if (curLine >= sReq) {
                    flushCurrentLine(true);
                  }
                  curLine++;
                  idx = 1;
                } else if (curLine >= sReq) {
                  appendToCarry('\r');
                }
              }
              while (idx < len && curLine <= eReq && !truncated) {
                const nl = chunkStr.indexOf('\n', idx);
                if (nl === -1) {
                  let tailEnd = len;
                  if (chunkStr.charCodeAt(len - 1) === 13) {
                    pendingCr = true;
                    tailEnd = len - 1;
                  }
                  // Discard skipped pre-startLine chunks instead of buffering in carry
                  if (curLine >= sReq && tailEnd > idx) {
                    appendToCarry(chunkStr.slice(idx, tailEnd));
                  }
                  break;
                }
                const segEnd = (nl > idx && chunkStr.charCodeAt(nl - 1) === 13) ? nl - 1 : nl;
                if (curLine >= sReq) {
                  if (segEnd > idx) {
                    appendToCarry(chunkStr.slice(idx, segEnd));
                  }
                  if (!truncated) {
                    flushCurrentLine(true);
                  }
                }
                curLine++;
                idx = nl + 1;
              }
            };

            const finish = () => {
              if (pendingCr && !truncated) {
                pendingCr = false;
                if (curLine >= sReq && curLine <= eReq) {
                  appendToCarry('\r');
                }
              }
              if (!truncated && carryParts.length > 0 && curLine >= sReq && curLine <= eReq) {
                flushCurrentLine(false);
              }
            };

            return {
              pushChunk,
              finish,
              isDone: () => curLine > eReq || truncated,
              getResult: () => ({ collected, truncated }),
            };
          };

          const probeBytes = readSync(fd, readBuf, 0, Math.min(4096, st.size), 0);
          const probeRes = decodeTextBufferAutoUtf(readBuf.subarray(0, probeBytes), 4096);
          if (!probeRes.ok) {
            return { ok: false, error: probeRes.error || 'Binary file detected (NUL bytes in header); distillation skipped' };
          }
          if (probeRes.encoding === 'utf8' || probeRes.encoding === 'utf8-bom') {
            chunkedSliceAttempted = true;
            pos = probeRes.encoding === 'utf8-bom' ? 3 : 0;
            const decoder = new StringDecoder('utf8');
            const collector = createBoundedLineCollector();
            while (pos < st.size && !collector.isDone()) {
              const n = readSync(fd, readBuf, 0, Math.min(CHUNK_SIZE, st.size - pos), pos);
              if (n <= 0) break;
              pos += n;
              const chunkStr = decoder.write(readBuf.subarray(0, n)) + (pos >= st.size ? decoder.end() : '');
              collector.pushChunk(chunkStr);
            }
            if (!collector.isDone()) {
              const trailing = decoder.end();
              if (trailing) collector.pushChunk(trailing);
            }
            collector.finish();
            const { collected, truncated } = collector.getResult();
            if (collected.length === 0) {
              sliceOutOfRange = true;
            } else {
              rawText = collected.join('\n');
              if (truncated) {
                chunkedSliceFooter = `... [TRUNCATED SLICE ${sliceRangeLabel}: exceeded ${MAX_FULL_READ_BYTES} bytes] ...`;
              }
              lineStartOffset = sReq;
              usedChunkedSlice = true;
            }
          } else if (probeRes.encoding === 'utf16le' || probeRes.encoding === 'utf16be') {
            chunkedSliceAttempted = true;
            const isBe = probeRes.encoding === 'utf16be';
            const hasBom =
              probeBytes >= 2 &&
              ((!isBe && readBuf[0] === 0xff && readBuf[1] === 0xfe) ||
                (isBe && readBuf[0] === 0xfe && readBuf[1] === 0xff));
            pos = hasBom ? 2 : 0;
            const decoder = new StringDecoder('utf16le');
            const collector = createBoundedLineCollector();
            let oddByteCarry = null;
            while (pos < st.size && !collector.isDone()) {
              const n = readSync(fd, readBuf, 0, Math.min(CHUNK_SIZE, st.size - pos), pos);
              if (n <= 0) break;
              pos += n;
              let rawChunk = readBuf.subarray(0, n);
              if (oddByteCarry) {
                rawChunk = Buffer.concat([oddByteCarry, rawChunk]);
                oddByteCarry = null;
              }
              if (rawChunk.length % 2 !== 0 && pos < st.size) {
                oddByteCarry = Buffer.from([rawChunk[rawChunk.length - 1]]);
                rawChunk = rawChunk.subarray(0, rawChunk.length - 1);
              }
              const evenLen = rawChunk.length - (rawChunk.length % 2);
              let decodeSlice = rawChunk.subarray(0, evenLen);
              if (isBe && evenLen > 0) {
                const swapped = Buffer.from(decodeSlice);
                for (let bi = 0; bi + 1 < swapped.length; bi += 2) {
                  const tmp = swapped[bi];
                  swapped[bi] = swapped[bi + 1];
                  swapped[bi + 1] = tmp;
                }
                decodeSlice = swapped;
              }
              const chunkStr = decoder.write(decodeSlice) + (pos >= st.size ? decoder.end() : '');
              collector.pushChunk(chunkStr);
            }
            if (!collector.isDone()) {
              const trailing = decoder.end();
              if (trailing) collector.pushChunk(trailing);
            }
            collector.finish();
            const { collected, truncated } = collector.getResult();
            if (collected.length === 0) {
              sliceOutOfRange = true;
            } else {
              rawText = collected.join('\n');
              if (truncated) {
                chunkedSliceFooter = `... [TRUNCATED SLICE ${sliceRangeLabel}: exceeded ${MAX_FULL_READ_BYTES} bytes] ...`;
              }
              lineStartOffset = sReq;
              usedChunkedSlice = true;
            }
          } else {
            return { ok: false, error: `Line-range slicing is not supported for >2MB file encoding: ${probeRes.encoding}` };
          }
        }
        if (chunkedSliceAttempted && sliceOutOfRange) {
          return { ok: false, error: `Line range ${sliceRangeLabel} is out of bounds` };
        }
        if (!chunkedSliceAttempted && !rawText) {
          const headBuf = Buffer.alloc(headBytes);
          const headRead = readSync(fd, headBuf, 0, headBytes, 0);
          const headDecoded = decodeTextBufferAutoUtf(headBuf.subarray(0, headRead), 4096);
          if (!headDecoded.ok) {
            return { ok: false, error: headDecoded.error || 'Binary file detected (NUL bytes in header); distillation skipped' };
          }
          const tailBuf = Buffer.alloc(tailBytes);
          let tailPos = Math.max(headRead, st.size - tailBytes);
          if ((headDecoded.encoding === 'utf16le' || headDecoded.encoding === 'utf16be') && (tailPos % 2 !== 0)) {
            tailPos = Math.max(headRead, tailPos - 1);
          }
          const tailRead = readSync(fd, tailBuf, 0, tailBytes, tailPos);
          const tailText = decodeTailSliceWithEncoding(tailBuf.subarray(0, tailRead), headDecoded.encoding);
          rawText = `${headDecoded.text}\n\n... [TRUNCATED LARGE FILE: ${st.size} bytes] ...\n\n${tailText}`;
        }
      } finally {
        try { closeSync(fd); } catch {}
      }
    }
  } catch (err) {
    return { ok: false, error: `Failed to read file: ${err.message}` };
  }

  if (st.size <= MAX_FULL_READ_BYTES && (Number(startLine) > 0 || Number(endLine) > 0)) {
    const allLines = rawText.split(/\r?\n/);
    const s = Math.max(1, Math.trunc(Number(startLine) || 1));
    const hasEnd = Number(endLine) > 0;
    const eRaw = hasEnd ? Math.trunc(Number(endLine)) : allLines.length;
    if (hasEnd && s > eRaw) {
      return { ok: false, error: `Invalid line range: startLine (${s}) > endLine (${eRaw})` };
    }
    if (s > allLines.length) {
      return { ok: false, error: `Line range L${s}-L${eRaw} is out of bounds (file has ${allLines.length} lines)` };
    }
    const e = Math.min(allLines.length, eRaw);
    rawText = allLines.slice(s - 1, e).join('\n');
    lineStartOffset = s;
  }

  const ext = path.extname(realAbsPath).toLowerCase();
  let effectiveMode = mode && mode !== 'general' ? mode : 'general';
  if (effectiveMode === 'general') {
    if (['.log', '.err', '.out'].includes(ext)) effectiveMode = 'error_log';
    else if (['.md', '.txt', '.rst'].includes(ext)) effectiveMode = 'docs';
    else if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.cpp', '.c'].includes(ext)) {
      effectiveMode = 'code_digest';
    }
  }

  let formattedContent = redactSecretsInText(rawText);
  if ((st.size <= MAX_FULL_READ_BYTES || usedChunkedSlice) && (effectiveMode === 'code_digest' || effectiveMode === 'error_log')) {
    const lines = formattedContent.split(/\r?\n/);
    if (lines.length <= 2500) {
      formattedContent = lines.map((line, idx) => `L${lineStartOffset + idx}: ${line}`).join('\n');
    }
  }
  if (chunkedSliceFooter) {
    formattedContent = `${formattedContent}\n${chunkedSliceFooter}`;
  }

  const res = await distillText({
    text: formattedContent,
    query,
    mode: effectiveMode,
    maxOutputTokens,
    timeoutMs,
    model,
    minFreeVramMb,
    strictTimeout,
    lang,
    workspaceRoot: wsRoot,
    _skipAtFile: true,
    cfgOverride,
    httpJsonFn,
    hwProbeFn,
    useDistillCache,
    skipThermalGuard,
    _bypassCache,
  });

  return { ...res, sourceFile: absPath };
}
