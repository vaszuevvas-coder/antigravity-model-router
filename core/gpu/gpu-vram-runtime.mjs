/**
 * @file gpu-vram-runtime.mjs
 * @description VRAM budgeting, Ollama lifecycle, host RAM warmup, status snapshot, and cascade model pulls.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, statfsSync, unlinkSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { normalizeLang, readActiveUiLanguage } from '../i18n.mjs';
import { HF_GGUF_FALLBACK_MAP, buildGpuCascadeBundleForHardware, resolveGpuModelPairForVramCap } from '../hardware-profiler.mjs';
import {
  buildCatalogFallbackMap,
  buildCatalogVramMap,
  findCatalogModelEntry,
  getModelCatalogMeta,
  isCatalogModelOptInMoe,
  loadEffectiveModelCatalog,
  selectDowngradeModelFromCatalog,
  selectOptimalModelPairFromCatalog,
} from './gpu-model-catalog.mjs';
import { atomicWriteJsonSync, safeReadJsonSync, sleepSync } from '../safe-json.mjs';
import {
  DEFAULT_GPU_CONFIG,
  GPU_MODEL_DISABLED,
  getGpuCacheDir,
  getGpuPullStatusFile,
  getOllamaInstallStatusFile,
  HOST_RAM_WARM_COOLDOWN_MS,
  OLLAMA_BIN_TTL_MS,
  OLLAMA_SPAWN_COOLDOWN_MS,
  OLLAMA_TAGS_TTL_MS,
  clampInt,
  computeOllamaSpeedMetrics,
  destroyOllamaKeepAliveAgents,
  getGpuLiveActivity,
  getGpuTelemetry,
  gpuRuntime,
  isGpuModelDisabled,
  isLocalChatActive,
  isProcessAliveSafe,
  keepAliveHttpAgent,
  keepAliveHttpsAgent,
  loadGpuConfig,
  normalizeGpuKvCacheType,
  ollamaHttpJson,
  probeNvidiaGpu,
  probeNvidiaGpuAsync,
  ramDistillCache,
  recordGpuTelemetryPatch,
  resolveDefaultGpuModelsDir,
  sameEmbedModel,
} from './gpu-shared-state.mjs';
export { probeNvidiaGpu, probeNvidiaGpuAsync };

export function normalizeOllamaTag(name = '') {
  const clean = String(name || '').trim().toLowerCase();
  if (!clean) return '';
  return clean.includes(':') ? clean : `${clean}:latest`;
}

function updateOllamaTagsCache(endpoint, rawTagModels = []) {
  if (!Array.isArray(rawTagModels)) return gpuRuntime.ollamaTagsCache.map;
  const nextMap = new Map();
  for (const m of rawTagModels) {
    const norm = normalizeOllamaTag(m?.name || m?.model || '');
    const bytes = Number(m?.size) > 0
      ? Number(m.size)
      : Math.round((Number(m?.sizeGb) || 0) * (1024 ** 3));
    if (norm && bytes > 0) {
      nextMap.set(norm, bytes);
    }
  }
  gpuRuntime.ollamaTagsCache = {
    ts: Date.now(),
    endpoint: String(endpoint || ''),
    map: nextMap,
  };
  return nextMap;
}

export async function getCachedOrFetchOllamaTagMap(cfg) {
  const endpoint = String(cfg?.gpuEndpoint || DEFAULT_GPU_CONFIG.gpuEndpoint);
  if (
    gpuRuntime.ollamaTagsCache.map.size > 0 &&
    gpuRuntime.ollamaTagsCache.endpoint === endpoint &&
    (Date.now() - gpuRuntime.ollamaTagsCache.ts) < OLLAMA_TAGS_TTL_MS
  ) {
    return gpuRuntime.ollamaTagsCache.map;
  }
  const tagsRes = await ollamaHttpJson('GET', '/api/tags', null, 700, endpoint);
  if (tagsRes.ok && Array.isArray(tagsRes.data?.models)) {
    return updateOllamaTagsCache(endpoint, tagsRes.data.models);
  }
  return gpuRuntime.ollamaTagsCache.endpoint === endpoint ? gpuRuntime.ollamaTagsCache.map : new Map();
}

/**
 * Reconciles Ollama /api/ps VRAM figures with /api/tags total model size and physical GPU usage.
 * Workaround for Ollama llamacpp runner reporting only KV/draft buffer (~0.85 GB) for multimodal models.
 * @param {Array<object>} [psModels=[]]
 * @param {Array<object>|Map<string, number>|null} [tagModelsOrMap=null]
 * @param {object|null} [hw=null]
 */
export function reconcileLoadedModelsVram(psModels = [], tagModelsOrMap = null, hw = null) {
  const tagBytesMap = new Map();
  if (tagModelsOrMap instanceof Map) {
    for (const [k, v] of tagModelsOrMap.entries()) {
      const norm = normalizeOllamaTag(k);
      const bytes = Math.max(0, Number(v) || 0);
      if (norm && bytes > 0) tagBytesMap.set(norm, bytes);
    }
  } else if (Array.isArray(tagModelsOrMap) && tagModelsOrMap.length > 0) {
    for (const m of tagModelsOrMap) {
      const norm = normalizeOllamaTag(m?.name || m?.model || '');
      const bytes = Number(m?.size) > 0
        ? Number(m.size)
        : Math.round((Number(m?.sizeGb) || 0) * (1024 ** 3));
      if (norm && bytes > 0) tagBytesMap.set(norm, bytes);
    }
  }
  if (tagBytesMap.size === 0 && gpuRuntime.ollamaTagsCache.map.size > 0) {
    for (const [k, v] of gpuRuntime.ollamaTagsCache.map.entries()) {
      tagBytesMap.set(k, v);
    }
  }

  const list = Array.isArray(psModels) ? psModels : [];
  const items = list.map((m) => {
    const name = String(m?.name || m?.model || '');
    const normTag = normalizeOllamaTag(name);
    const psSize = Math.max(0, Number(m?.size) || 0);
    const psVram = Math.max(0, Number(m?.size_vram) || 0);
    const rawVramMb = typeof m?.rawVramMb === 'number'
      ? m.rawVramMb
      : (psVram > 0 ? Math.round(psVram / (1024 * 1024)) : Math.max(0, Number(m?.vramMb) || 0));
    const expiresAt = m?.expiresAt || m?.expires_at || null;

    if (m?.reconciledVram === true && typeof m?.vramMb === 'number') {
      return {
        name,
        vramMb: m.vramMb,
        rawVramMb,
        reconciledCandidate: m.vramMb > rawVramMb,
        expiresAt,
      };
    }

    const tagSize = tagBytesMap.get(normTag) || 0;
    const isUnderReported = tagSize > 0 && psVram > 0 && psSize > 0 && psSize < tagSize * 0.85;
    let vramMb = rawVramMb;
    if (isUnderReported) {
      const offloadRatio = Math.min(1, Math.max(0, psVram / psSize));
      vramMb = Math.max(rawVramMb, Math.round(((tagSize + psSize) * offloadRatio) / (1024 * 1024)));
    }

    return {
      name,
      vramMb,
      rawVramMb,
      reconciledCandidate: isUnderReported && vramMb > rawVramMb,
      expiresAt,
    };
  });

  if (hw?.available && hw?.vramReliable && Number(hw.usedMb) > 0) {
    let fixedMb = 0;
    let reconciledSumMb = 0;
    let rawReconciledSum = 0;
    for (const item of items) {
      if (item.reconciledCandidate) {
        reconciledSumMb += item.vramMb;
        rawReconciledSum += item.rawVramMb;
      } else {
        fixedMb += item.vramMb;
      }
    }
    if (fixedMb + reconciledSumMb > Number(hw.usedMb) && reconciledSumMb > 0) {
      const availForReconciled = Math.max(0, Number(hw.usedMb) - fixedMb);
      const targetCap = Math.max(rawReconciledSum, availForReconciled);
      let adjustedSum = 0;
      for (const item of items) {
        if (!item.reconciledCandidate) continue;
        const scaled = Math.round((item.vramMb / reconciledSumMb) * availForReconciled);
        item.vramMb = Math.max(Math.min(item.rawVramMb, availForReconciled), scaled);
        adjustedSum += item.vramMb;
      }
      if (adjustedSum > targetCap) {
        let excess = adjustedSum - targetCap;
        const candidates = items
          .filter((item) => item.reconciledCandidate && item.vramMb > 0)
          .sort((a, b) => b.vramMb - a.vramMb);
        for (const item of candidates) {
          if (excess <= 0) break;
          const floor = Math.min(item.rawVramMb, availForReconciled);
          const reducible = Math.max(0, item.vramMb - floor);
          const cut = Math.min(excess, reducible);
          item.vramMb -= cut;
          excess -= cut;
        }
      }
    }
  }

  const loadedModels = items.map((item) => ({
    name: item.name,
    vramMb: item.vramMb,
    rawVramMb: item.rawVramMb,
    reconciledVram: Boolean(item.vramMb > item.rawVramMb),
    expiresAt: item.expiresAt,
  }));
  const loadedVramMb = loadedModels.reduce((sum, m) => sum + (m.vramMb || 0), 0);
  return { loadedModels, loadedVramMb };
}

export const VRAM_CAP_TOLERANCE_MB = 128;

export function isOllamaEmbedModel(name = '', configuredEmbed = '') {
  const raw = String(name || '').trim();
  if (!raw) return false;
  const activeEmbed = isGpuModelDisabled(configuredEmbed) ? '' : configuredEmbed;
  if (activeEmbed && sameEmbedModel(raw, activeEmbed)) return true;
  return /(?:^|[/:_-])(?:embed|embedding|bge|nomic|mxbai|snowflake|minilm|e5)/i.test(raw);
}

function buildTagBytesMapFromSource(tagModelsOrMap = null) {
  const map = new Map();
  if (tagModelsOrMap instanceof Map) {
    for (const [k, v] of tagModelsOrMap.entries()) {
      const norm = normalizeOllamaTag(k);
      const bytes = Math.max(0, Number(v) || 0);
      if (norm && bytes > 0) map.set(norm, { name: String(k), bytes });
    }
    return { map, hasExplicitList: map.size > 0 };
  }
  if (Array.isArray(tagModelsOrMap)) {
    for (const m of tagModelsOrMap) {
      const rawName = String(m?.name || m?.model || '').trim();
      const norm = normalizeOllamaTag(rawName);
      const bytes = Number(m?.size) > 0
        ? Number(m.size)
        : Math.round((Number(m?.sizeGb) || 0) * (1024 ** 3));
      if (norm && bytes > 0) map.set(norm, { name: rawName || norm, bytes });
    }
    return { map, hasExplicitList: true };
  }
  if (gpuRuntime.ollamaTagsCache.map.size > 0) {
    for (const [k, v] of gpuRuntime.ollamaTagsCache.map.entries()) {
      map.set(k, { name: k, bytes: Math.max(0, Number(v) || 0) });
    }
  }
  return { map, hasExplicitList: false };
}

/**
 * Estimates total VRAM footprint (MB) for an Ollama model using live /api/ps, /api/tags, or parameter tag heuristic.
 */
export function estimateModelVramMb(modelName = '', tagModelsOrMap = null, reconciledLoaded = [], configuredEmbed = '') {
  if (isGpuModelDisabled(modelName)) return 0;
  const norm = normalizeOllamaTag(modelName);
  if (!norm) return 0;

  if (Array.isArray(reconciledLoaded)) {
    const warm = reconciledLoaded.find((m) => normalizeOllamaTag(m?.name || m?.model || '') === norm);
    if (warm && Number(warm.vramMb) > 0) {
      return Math.round(Number(warm.vramMb));
    }
  }

  const { map } = buildTagBytesMapFromSource(tagModelsOrMap);
  const tagEntry = map.get(norm);
  const isEmbed = isOllamaEmbedModel(modelName, configuredEmbed);

  if (tagEntry && tagEntry.bytes > 0) {
    const diskMb = tagEntry.bytes / (1024 * 1024);
    if (norm === 'qwen3.5:9b' && diskMb <= 6800) {
      // Ollama /api/tags includes vision projector bytes (~6.2 GB total), while resident LLM VRAM is ~5.5 GB
      return Math.max(5120, Math.min(5800, Math.round(diskMb * 0.88 + 150)));
    }
    return isEmbed
      ? Math.max(256, Math.round(diskMb * 1.15 + 250))
      : Math.max(512, Math.round(diskMb * 1.12 + 220));
  }

  // Known curated model VRAM profiles (~Q4_K_M + KV baseline) driven by models-catalog.json when /api/tags is unavailable
  const catalogVramMap = buildCatalogVramMap();
  if (Object.hasOwn(catalogVramMap, norm) && catalogVramMap[norm] > 0) {
    return catalogVramMap[norm];
  }

  // Fallback parameter-count heuristic when Ollama is sleeping or model is not yet pulled
  const paramMatch = /(?:^|[:_-])e?(\d+(?:\.\d+)?)b(?=$|[:_-])/i.exec(modelName);
  if (paramMatch) {
    const paramsB = Number(paramMatch[1]);
    if (Number.isFinite(paramsB) && paramsB > 0) {
      return isEmbed
        ? Math.max(256, Math.round(paramsB * 1100 + 250))
        : Math.max(600, Math.round(paramsB * 680 + 450));
    }
  }
  return 0;
}

export function recommendPullModelForCap(capMb = 4096) {
  const pair = resolveGpuModelPairForVramCap(capMb);
  return pair?.gpuChatModel || ((Number(capMb) || 4096) < 11264 ? 'qwen3:4b' : 'gemma4:12b');
}

/**
 * Selects the optimal installed Chat + Embed model pair for the configured VRAM budget (MB).
 * @param {{ capMb?: number, tagModels?: Array|Map|null, loadedModels?: Array, hw?: object|null, preferredChat?: string, embedDisabled?: boolean }} [opts={}]
 */
export function selectBestInstalledPairForCap({
  capMb = 4096,
  tagModels = null,
  loadedModels = [],
  hw = null,
  preferredChat = '',
  embedDisabled = false,
} = {}) {
  const cap = clampInt(capMb, 2048, 32768, 4096);
  const ideal = resolveGpuModelPairForVramCap(cap);
  const { loadedModels: recLoaded } = reconcileLoadedModelsVram(loadedModels, tagModels, hw);
  const { map: tagBytesMap } = buildTagBytesMapFromSource(tagModels);

  if (tagBytesMap.size === 0) {
    return {
      gpuChatModel: ideal.gpuChatModel,
      gpuEmbedModel: embedDisabled ? GPU_MODEL_DISABLED : ideal.gpuEmbedModel,
      gpuContextTokens: ideal.gpuContextTokens,
      idealChat: ideal.gpuChatModel,
      idealEmbed: ideal.gpuEmbedModel,
      ...(embedDisabled ? { chatBudgetMb: cap, embedEstMb: 0 } : {}),
      hasInventory: false,
    };
  }

  let chosenEmbed = '';
  let embedEstMb = 0;
  if (embedDisabled) {
    chosenEmbed = GPU_MODEL_DISABLED;
    embedEstMb = 0;
  } else {
    let embedPriority = ['qwen3-embedding:0.6b', 'qwen3-embedding:4b'];
    if (cap >= 20480) {
      embedPriority = ['qwen3-embedding:8b', 'qwen3-embedding:4b', 'qwen3-embedding:0.6b'];
    } else if ((cap >= 8192 && cap < 12288) || cap >= 14336) {
      embedPriority = ['qwen3-embedding:4b', 'qwen3-embedding:0.6b'];
    }

    const maxEmbedVramMb = Math.max(1200, cap - 1400);
    const downloadedEmbeds = [];
    for (const [, entry] of tagBytesMap.entries()) {
      if (!isOllamaEmbedModel(entry.name)) continue;
      const estVramMb = estimateModelVramMb(entry.name, tagModels, recLoaded, entry.name);
      if (estVramMb > 0 && estVramMb <= maxEmbedVramMb) {
        downloadedEmbeds.push({ name: entry.name, norm: normalizeOllamaTag(entry.name), estVramMb });
      }
    }

    for (const pref of embedPriority) {
      const hit = downloadedEmbeds.find((m) => m.norm === normalizeOllamaTag(pref));
      if (hit) {
        chosenEmbed = hit.name;
        break;
      }
    }
    if (!chosenEmbed && downloadedEmbeds.length > 0) {
      downloadedEmbeds.sort((a, b) => a.estVramMb - b.estVramMb);
      chosenEmbed = downloadedEmbeds[0].name;
    }
    if (!chosenEmbed) {
      chosenEmbed = ideal.gpuEmbedModel;
    }

    embedEstMb = estimateModelVramMb(chosenEmbed, tagModels, recLoaded, chosenEmbed) || 950;
  }
  const chatBudgetMb = Math.max(1280, cap - Math.min(cap - 1280, embedEstMb));
  const activeEmbedHint = embedDisabled ? '' : chosenEmbed;

  const downloadedChats = [];
  for (const [, entry] of tagBytesMap.entries()) {
    if (isOllamaEmbedModel(entry.name, activeEmbedHint)) continue;
    const estVramMb = estimateModelVramMb(entry.name, tagModels, recLoaded, activeEmbedHint);
    if (estVramMb > 0 && estVramMb <= (chatBudgetMb + VRAM_CAP_TOLERANCE_MB)) {
      downloadedChats.push({ name: entry.name, norm: normalizeOllamaTag(entry.name), estVramMb });
    }
  }

  const preferredChatNorm = preferredChat ? normalizeOllamaTag(preferredChat) : '';
  const preferredHit = preferredChatNorm ? downloadedChats.find((m) => m.norm === preferredChatNorm) : null;
  const idealChatNorm = normalizeOllamaTag(ideal.gpuChatModel);
  const idealHit = downloadedChats.find((m) => m.norm === idealChatNorm);
  let chosenChat = preferredHit ? preferredHit.name : (idealHit ? idealHit.name : '');
  if (!chosenChat && downloadedChats.length > 0) {
    const familyScore = (n) => {
      if (/^qwen3\.5:9b$/i.test(n)) return 2;
      if (/^(?:qwen3|gemma4|qwen2\.5-coder)/i.test(n)) return 1;
      return 0;
    };
    downloadedChats.sort((a, b) => {
      if (Math.abs(b.estVramMb - a.estVramMb) > 128) return b.estVramMb - a.estVramMb;
      const fsDiff = familyScore(b.name) - familyScore(a.name);
      return fsDiff !== 0 ? fsDiff : b.estVramMb - a.estVramMb;
    });
    chosenChat = downloadedChats[0].name;
  }
  if (!chosenChat) {
    chosenChat = ideal.gpuChatModel;
  }

  return {
    gpuChatModel: chosenChat,
    gpuEmbedModel: chosenEmbed,
    gpuContextTokens: ideal.gpuContextTokens,
    idealChat: ideal.gpuChatModel,
    idealEmbed: ideal.gpuEmbedModel,
    chatBudgetMb,
    embedEstMb,
    hasInventory: true,
  };
}

/**
 * Evaluates whether configured chat/embed models and loaded VRAM fit within gpuMaxVramMb.
 */
export function evaluateVramModelFit({ cfg = {}, tagModels = null, loadedModels = [], hw = null } = {}) {
  const mergedCfg = { ...DEFAULT_GPU_CONFIG, ...(cfg || {}) };
  const capMb = clampInt(mergedCfg.gpuMaxVramMb, 2048, 32768, DEFAULT_GPU_CONFIG.gpuMaxVramMb);
  const capGb = Math.max(2, Math.round(capMb / 1024));
  const { loadedModels: recLoaded, loadedVramMb } = reconcileLoadedModelsVram(loadedModels, tagModels, hw);

  const { map: tagBytesMap, hasExplicitList } = buildTagBytesMapFromSource(tagModels);
  const downloadedList = [];
  for (const [normTag, entry] of tagBytesMap.entries()) {
    downloadedList.push({
      name: entry.name || normTag,
      normTag,
      sizeBytes: entry.bytes,
      sizeGb: Number((entry.bytes / (1024 ** 3)).toFixed(2)),
    });
  }

  const chatModelDisabled = isGpuModelDisabled(mergedCfg.gpuChatModel);
  const embedModelDisabled = isGpuModelDisabled(mergedCfg.gpuEmbedModel);
  const activeEmbedModel = embedModelDisabled ? '' : mergedCfg.gpuEmbedModel;

  let embedReserveMb = 0;
  if (mergedCfg.gpuSemanticSearch !== false && !embedModelDisabled && mergedCfg.gpuEmbedModel) {
    const embedEst = estimateModelVramMb(mergedCfg.gpuEmbedModel, tagModels, recLoaded, mergedCfg.gpuEmbedModel) || 950;
    const maxEmbedShareMb = Math.max(1536, Math.round(capMb * 0.45));
    embedReserveMb = embedEst <= capMb ? Math.min(maxEmbedShareMb, embedEst) : 0;
  }
  const chatVramBudgetMb = Math.max(1280, capMb - embedReserveMb);

  const selectedChatModel = chatModelDisabled
    ? GPU_MODEL_DISABLED
    : String(mergedCfg.gpuChatModel || DEFAULT_GPU_CONFIG.gpuChatModel).trim();
  const selectedChatNorm = chatModelDisabled ? '' : normalizeOllamaTag(selectedChatModel);
  const selectedChatDownloaded = chatModelDisabled
    ? true
    : downloadedList.some((m) => m.normTag === selectedChatNorm);
  const selectedChatEstVramMb = chatModelDisabled
    ? 0
    : estimateModelVramMb(selectedChatModel, tagModels, recLoaded, activeEmbedModel);
  const selectedSizeFits = chatModelDisabled
    ? true
    : (selectedChatEstVramMb === 0 || selectedChatEstVramMb <= (chatVramBudgetMb + VRAM_CAP_TOLERANCE_MB));
  const tagsInventoryKnown = hasExplicitList || downloadedList.length > 0;
  const selectedChatFits = chatModelDisabled
    ? true
    : (selectedSizeFits && (!tagsInventoryKnown || selectedChatDownloaded));

  const compatibleChatModels = downloadedList
    .filter((m) => !isOllamaEmbedModel(m.name, activeEmbedModel))
    .map((m) => ({
      name: m.name,
      sizeGb: m.sizeGb,
      estVramMb: estimateModelVramMb(m.name, tagModels, recLoaded, activeEmbedModel),
    }))
    .filter((m) => m.estVramMb > 0 && m.estVramMb <= (chatVramBudgetMb + VRAM_CAP_TOLERANCE_MB))
    .sort((a, b) => b.estVramMb - a.estVramMb);

  const bestFallbackChatModel = compatibleChatModels[0]?.name || '';
  const overBudgetLoaded = loadedVramMb > (capMb + VRAM_CAP_TOLERANCE_MB);
  const needsModelDownload = Boolean(
    !chatModelDisabled &&
    mergedCfg.gpuEnabled !== false &&
    (!selectedSizeFits || (tagsInventoryKnown && !selectedChatDownloaded)) &&
    compatibleChatModels.length === 0
  );
  const recommendedPullModel = recommendPullModelForCap(capMb);

  let reasonRu = '';
  let reasonEn = '';
  if (!chatModelDisabled) {
    if (!selectedSizeFits && compatibleChatModels.length === 0) {
      const estGb = (selectedChatEstVramMb / 1024).toFixed(1);
      reasonRu = `Модель ${selectedChatModel} (~${estGb} ГБ в VRAM) превышает установленный лимит ${capGb} ГБ. Подходящей компактной модели в Ollama не найдено (рекомендуется ${recommendedPullModel}).`;
      reasonEn = `Model ${selectedChatModel} (~${estGb} GB VRAM) exceeds configured ${capGb} GB limit. No suitable compact model found in Ollama (recommended: ${recommendedPullModel}).`;
    } else if (!selectedSizeFits && bestFallbackChatModel) {
      const estGb = (selectedChatEstVramMb / 1024).toFixed(1);
      reasonRu = `Модель ${selectedChatModel} (~${estGb} ГБ в VRAM) превышает лимит ${capGb} ГБ — автопилот использует совместимую ${bestFallbackChatModel}.`;
      reasonEn = `Model ${selectedChatModel} (~${estGb} GB VRAM) exceeds ${capGb} GB limit — autopilot will use compatible ${bestFallbackChatModel}.`;
    } else if (tagsInventoryKnown && !selectedChatDownloaded && compatibleChatModels.length === 0) {
      reasonRu = `Модель ${selectedChatModel} не скачана в Ollama — требуется загрузка модели под лимит ${capGb} ГБ (например, ${recommendedPullModel}).`;
      reasonEn = `Model ${selectedChatModel} is not downloaded in Ollama — pull a model within the ${capGb} GB cap (e.g., ${recommendedPullModel}).`;
    }
  }

  return {
    capMb,
    capGb,
    chatVramBudgetMb,
    embedReserveMb,
    loadedVramMb,
    overBudgetLoaded,
    chatModelDisabled,
    embedModelDisabled,
    selectedChatModel,
    selectedChatDownloaded,
    selectedChatEstVramMb,
    selectedSizeFits,
    selectedChatFits,
    compatibleChatModels,
    bestFallbackChatModel,
    needsModelDownload,
    recommendedPullModel,
    reasonRu,
    reasonEn,
  };
}

async function unloadSingleOllamaModel(name, cfg, callHttp = ollamaHttpJson) {
  if (!name) return false;
  const configuredEmbed = isGpuModelDisabled(cfg?.gpuEmbedModel) ? '' : (cfg?.gpuEmbedModel || '');
  const isEmbed = isOllamaEmbedModel(name, configuredEmbed);
  const res = isEmbed
    ? await callHttp('POST', '/api/embed', { model: name, input: '', keep_alive: 0 }, 2500, cfg.gpuEndpoint)
    : await callHttp('POST', '/api/generate', { model: name, prompt: '', keep_alive: 0, stream: false }, 2500, cfg.gpuEndpoint);
  return Boolean(res?.ok !== false);
}

export async function unloadModelsExceedingBudget({
  cfg,
  loadedModels = [],
  tagModels = null,
  hw = null,
  callHttp = ollamaHttpJson,
  reserveForModel = null,
  forceUnloadModels = [],
} = {}) {
  const capMb = clampInt(cfg.gpuMaxVramMb, 2048, 32768, DEFAULT_GPU_CONFIG.gpuMaxVramMb);
  const rec = reconcileLoadedModelsVram(loadedModels, tagModels, hw);
  const fitPre = evaluateVramModelFit({ cfg, tagModels, loadedModels: rec.loadedModels, hw });

  const reserveTag = reserveForModel?.name ? normalizeOllamaTag(reserveForModel.name) : '';
  const reserveEstMb = Number(reserveForModel?.estVramMb) || 0;
  const reserveIsLoaded = Boolean(
    reserveTag && rec.loadedModels.some((m) => normalizeOllamaTag(m?.name || '') === reserveTag)
  );
  const incomingMb = reserveIsLoaded ? 0 : reserveEstMb;

  const toUnload = new Set();
  const kept = [];
  const chatDisabled = isGpuModelDisabled(cfg?.gpuChatModel);
  const embedDisabled = isGpuModelDisabled(cfg?.gpuEmbedModel);
  const activeChatNorm = chatDisabled ? '' : normalizeOllamaTag(cfg?.gpuChatModel);
  const activeEmbedNorm = embedDisabled ? '' : normalizeOllamaTag(cfg?.gpuEmbedModel);
  const activeEmbedCfg = embedDisabled ? '' : (cfg?.gpuEmbedModel || '');
  const forceUnloadNormSet = new Set();
  if (Array.isArray(forceUnloadModels)) {
    for (const rawName of forceUnloadModels) {
      if (!rawName || isGpuModelDisabled(rawName)) continue;
      const norm = normalizeOllamaTag(rawName);
      if (norm) forceUnloadNormSet.add(norm);
    }
  }

  for (const m of rec.loadedModels) {
    const normName = normalizeOllamaTag(m.name);
    const isEmbed = isOllamaEmbedModel(m.name, activeEmbedCfg);
    const isDisabledRole = (!isEmbed && chatDisabled) || (isEmbed && embedDisabled);
    const isForced = Boolean(normName && forceUnloadNormSet.has(normName));
    const exceedsSingle = m.vramMb > (capMb + VRAM_CAP_TOLERANCE_MB);
    const exceedsChatBudget = !isEmbed && m.vramMb > (fitPre.chatVramBudgetMb + VRAM_CAP_TOLERANCE_MB);
    const isStaleNonActive =
      !reserveTag &&
      Boolean(normName) &&
      normName !== activeChatNorm &&
      normName !== activeEmbedNorm &&
      (isEmbed || rec.loadedVramMb > (capMb * 0.75));
    if (isDisabledRole || isForced || exceedsSingle || exceedsChatBudget || isStaleNonActive) {
      toUnload.add(m.name);
    } else {
      kept.push(m);
    }
  }

  let keptSumMb = kept.reduce((s, m) => s + (m.vramMb || 0), 0);
  if ((keptSumMb + incomingMb) > (capMb + VRAM_CAP_TOLERANCE_MB) && kept.length > 0) {
    // Evict non-target models (chat models before embedder, largest first) until budget is met
    const evictOrder = kept
      .filter((m) => !reserveTag || normalizeOllamaTag(m.name) !== reserveTag)
      .sort((a, b) => {
        const aEmb = isOllamaEmbedModel(a.name, activeEmbedCfg) ? 1 : 0;
        const bEmb = isOllamaEmbedModel(b.name, activeEmbedCfg) ? 1 : 0;
        if (aEmb !== bEmb) return aEmb - bEmb;
        return (b.vramMb || 0) - (a.vramMb || 0);
      });
    for (const cand of evictOrder) {
      if ((keptSumMb + incomingMb) <= (capMb + VRAM_CAP_TOLERANCE_MB)) break;
      toUnload.add(cand.name);
      keptSumMb -= (cand.vramMb || 0);
    }
  }

  const unloaded = [];
  const actuallyUnloaded = new Set();
  const actuallyUnloadedNorm = new Set();
  if (toUnload.size > 0) {
    await Promise.all(
      Array.from(toUnload).map(async (name) => {
        const ok = await unloadSingleOllamaModel(name, cfg, callHttp);
        if (ok) {
          unloaded.push(name);
          actuallyUnloaded.add(name);
          const norm = normalizeOllamaTag(name);
          if (norm) actuallyUnloadedNorm.add(norm);
        }
      })
    );
  }

  const isUnloaded = (rawName = '') => {
    if (!rawName) return false;
    if (actuallyUnloaded.has(rawName)) return true;
    const norm = normalizeOllamaTag(rawName);
    return Boolean(norm && actuallyUnloadedNorm.has(norm));
  };

  const remainingRaw = Array.isArray(loadedModels)
    ? loadedModels.filter((m) => !isUnloaded(m?.name || m?.model || ''))
    : [];
  const remainingRec = rec.loadedModels.filter((m) => !isUnloaded(m.name));
  return {
    unloaded,
    remainingRaw,
    remainingRec,
    loadedVramMb: remainingRec.reduce((s, m) => s + (m.vramMb || 0), 0),
  };
}

/**
 * Unloads currently warm Ollama models that violate gpuMaxVramMb and returns updated VRAM fit status.
 */
export async function enforceVramCapInOllama({ cfgOverride = null, httpJsonFn = null, hwProbeFn = null, forceUnloadModels = [] } = {}) {
  const hw = hwProbeFn ? await hwProbeFn() : await probeNvidiaGpuAsync();
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const callHttp = httpJsonFn || ollamaHttpJson;

  const [psRes, tagsRes] = await Promise.all([
    callHttp('GET', '/api/ps', null, 800, cfg.gpuEndpoint),
    callHttp('GET', '/api/tags', null, 800, cfg.gpuEndpoint),
  ]);

  const tagModels = tagsRes?.ok && Array.isArray(tagsRes.data?.models) ? tagsRes.data.models : null;
  if (tagModels && !httpJsonFn) {
    updateOllamaTagsCache(cfg.gpuEndpoint, tagModels);
  }

  if (!psRes?.ok) {
    return {
      ok: true,
      ollamaRunning: false,
      unloaded: [],
      kept: [],
      vramFit: evaluateVramModelFit({ cfg, tagModels, loadedModels: [], hw }),
    };
  }

  const loadedModels = Array.isArray(psRes.data?.models) ? psRes.data.models : [];
  const res = await unloadModelsExceedingBudget({
    cfg,
    loadedModels,
    tagModels,
    hw,
    callHttp,
    forceUnloadModels,
  });

  const vramFit = evaluateVramModelFit({
    cfg,
    tagModels,
    loadedModels: res.remainingRaw,
    hw,
  });

  return {
    ok: true,
    ollamaRunning: true,
    unloaded: res.unloaded,
    kept: res.remainingRec,
    vramFit,
  };
}

// probeNvidiaGpu moved to ./gpu-shared-state.mjs to prevent circular dependency

export const GPU_THERMAL_THROTTLE_TEMP_C = 84;

export const GPU_EXTERNAL_BUSY_UTIL_PCT = 90;

/**
 * Evaluates real-time GPU thermal and external compute utilization guards
 * to prevent local LLM work during overheating or heavy external GPU workloads (games/render).
 * @param {object|null} [hw=null]
 * @param {object} [opts={}]
 */
export function evaluateGpuThermalAndLoadGuard(
  hw = null,
  {
    maxTempC = GPU_THERMAL_THROTTLE_TEMP_C,
    maxExternalUtilPct = GPU_EXTERNAL_BUSY_UTIL_PCT,
    isBackground = false,
    liveActivity = null,
  } = {}
) {
  if (!hw || !hw.available) {
    return { ok: true, throttled: false, reason: '', tempC: 0, utilPct: 0, message: '' };
  }
  const tempC = Number(hw.tempC) || 0;
  const utilPct = Number(hw.utilPct) || 0;
  if (tempC >= maxTempC) {
    return {
      ok: false,
      throttled: true,
      reason: 'thermal_throttle',
      tempC,
      utilPct,
      message: `GPU temperature ${tempC}°C >= ${maxTempC}°C — local GPU work paused`,
    };
  }
  if (isBackground && utilPct >= maxExternalUtilPct) {
    const live = liveActivity || getGpuLiveActivity();
    const ourGpuBusy = isLocalChatActive() || Number(live?.inFlightCount || 0) > 0;
    if (!ourGpuBusy) {
      return {
        ok: false,
        throttled: true,
        reason: 'external_gpu_busy',
        tempC,
        utilPct,
        message: `External GPU utilization ${utilPct}% >= ${maxExternalUtilPct}% — background GPU task deferred`,
      };
    }
  }
  return { ok: true, throttled: false, reason: '', tempC, utilPct, message: '' };
}

/**
 * Находит исполняемый файл Ollama на Windows / POSIX с мемоизацией на 5 минут.
 * @param {boolean} [force=false]
 * @param {object|null} [cfgOverride=null]
 * @returns {string|null}
 */
export function findOllamaBinary(force = false, cfgOverride = null) {
  const customCfg = cfgOverride && typeof cfgOverride === 'object' ? cfgOverride : null;
  let customDir = String(customCfg?.gpuOllamaDir || '').trim();
  if (!customDir && !customCfg) {
    try {
      customDir = String(loadGpuConfig()?.gpuOllamaDir || '').trim();
    } catch {}
  }
  const customDirKey = customDir
    ? (process.platform === 'win32' ? customDir.toLowerCase() : customDir)
    : '';
  const customBinName = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  if (customDir) {
    const customCandidate = join(customDir, customBinName);
    if (existsSync(customCandidate)) {
      if (!customCfg) {
        gpuRuntime.ollamaBinCache = { ts: Date.now(), path: customCandidate, customDir: customDirKey };
      }
      return customCandidate;
    }
  }
  const now = Date.now();
  if (
    !force &&
    gpuRuntime.ollamaBinCache.ts > 0 &&
    String(gpuRuntime.ollamaBinCache.customDir || '') === customDirKey &&
    (now - gpuRuntime.ollamaBinCache.ts) < OLLAMA_BIN_TTL_MS &&
    (!gpuRuntime.ollamaBinCache.path || existsSync(gpuRuntime.ollamaBinCache.path))
  ) {
    return gpuRuntime.ollamaBinCache.path;
  }
  let resolvedPath = null;
  if (process.platform === 'win32') {
    const candidates = [
      join(os.homedir(), 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe'),
      'C:\\Program Files\\Ollama\\ollama.exe',
    ];
    for (const c of candidates) {
      if (existsSync(c)) {
        resolvedPath = c;
        break;
      }
    }
    if (!resolvedPath) {
      try {
        const resolved = execFileSync('where.exe', ['ollama'], { encoding: 'utf8', timeout: 800, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const first = resolved.split(/\r?\n/)[0]?.trim();
        if (first && existsSync(first)) resolvedPath = first;
      } catch {}
    }
  } else {
    try {
      const resolved = execFileSync('which', ['ollama'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      resolvedPath = resolved || null;
    } catch {}
  }
  if (!customCfg) {
    gpuRuntime.ollamaBinCache = { ts: now, path: resolvedPath, customDir: customDirKey };
  }
  return resolvedPath;
}

const MODEL_CAPS_CACHE_TTL_MS = 10 * 60 * 1000;
const FALLBACK_REASONING_MODEL_RE = /qwen3|gemma4|deepseek/i;
const modelCapabilitiesCache = new Map();

/**
 * Clears the cached `/api/show` model capability map (for tests).
 */
export function clearModelCapabilitiesCache() {
  modelCapabilitiesCache.clear();
}

/**
 * Synchronous cache lookup for previously probed `/api/show` thinking capability.
 * Returns `true`/`false` if fresh cached capability exists, or `null` on cache miss.
 * @param {string} [model='']
 * @param {string} [endpoint='']
 * @returns {boolean|null}
 */
export function getCachedOllamaModelThinkingCapability(model = '', endpoint = '') {
  const normTag = normalizeOllamaTag(model);
  if (!normTag) return null;
  const ep = String(endpoint || DEFAULT_GPU_CONFIG.gpuEndpoint).trim();
  const key = `${ep}|${normTag}`;
  const entry = modelCapabilitiesCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > MODEL_CAPS_CACHE_TTL_MS) {
    modelCapabilitiesCache.delete(key);
    return null;
  }
  return Boolean(entry.thinking);
}

/**
 * Detects whether an Ollama model supports `thinking` / `reasoning` via cached `/api/show`
 * (`capabilities` array) with fast timeout and regex fallback (`/qwen3|gemma4|deepseek/i`).
 * @param {string} [model='']
 * @param {object} [cfg={}]
 * @param {{ httpJsonFn?: Function|null, timeoutMs?: number }} [opts={}]
 * @returns {Promise<{ thinking: boolean, capabilities: string[], source: string }>}
 */
export async function detectOllamaModelThinkingCapability(
  model = '',
  cfg = {},
  { httpJsonFn = null, timeoutMs = 450 } = {}
) {
  const normTag = normalizeOllamaTag(model);
  const fallbackThinking = FALLBACK_REASONING_MODEL_RE.test(String(model || ''));
  if (!normTag) {
    return { thinking: false, capabilities: [], source: 'regex_fallback' };
  }
  const safeCfg = cfg && typeof cfg === 'object' ? cfg : {};
  const endpoint = String(safeCfg.gpuEndpoint || DEFAULT_GPU_CONFIG.gpuEndpoint).trim();
  const key = `${endpoint}|${normTag}`;

  const cached = modelCapabilitiesCache.get(key);
  if (cached && Date.now() - cached.ts <= MODEL_CAPS_CACHE_TTL_MS) {
    return {
      thinking: Boolean(cached.thinking),
      capabilities: Array.isArray(cached.capabilities) ? [...cached.capabilities] : [],
      source: 'cache',
    };
  }

  if (!httpJsonFn && gpuRuntime.ollamaOfflineUntilTs > Date.now()) {
    return { thinking: fallbackThinking, capabilities: [], source: 'regex_fallback' };
  }

  const callHttp = typeof httpJsonFn === 'function' ? httpJsonFn : ollamaHttpJson;
  const effectiveTimeout = clampInt(timeoutMs, 100, 3000, 450);
  try {
    const res = await callHttp('POST', '/api/show', { name: model, model }, effectiveTimeout, endpoint);
    if (res?.ok && res.data && typeof res.data === 'object' && Array.isArray(res.data.capabilities)) {
      const capabilities = res.data.capabilities
        .map((c) => String(c || '').trim().toLowerCase())
        .filter(Boolean);
      const thinking = capabilities.includes('thinking') || capabilities.includes('reasoning');
      if (modelCapabilitiesCache.size >= 64) {
        const oldestKey = modelCapabilitiesCache.keys().next().value;
        if (oldestKey !== undefined) modelCapabilitiesCache.delete(oldestKey);
      }
      modelCapabilitiesCache.set(key, { ts: Date.now(), thinking, capabilities });
      return { thinking, capabilities, source: 'api_show' };
    }
  } catch {}

  return { thinking: fallbackThinking, capabilities: [], source: 'regex_fallback' };
}

/**
 * Computes a single stable resident `num_ctx` bucket for the active `gpuChatModel`
 * so all local `/api/chat` callers reuse the same KV-cache allocation without thrashing.
 * Always caps by `cfg.gpuContextTokens` when configured.
 * @param {object} [cfg={}]
 * @param {object|null} [hw=null]
 * @param {Array<object>} [loadedModels=[]]
 * @param {Array<object>|Map<string, number>|null} [tagMap=null]
 * @returns {number}
 */
export function resolveResidentNumCtx(cfg = {}, hw = null, loadedModels = [], tagMap = null) {
  const safeCfg = cfg && typeof cfg === 'object' ? cfg : {};
  const configuredMaxVramMb = Number(safeCfg.gpuMaxVramMb) > 0 ? Number(safeCfg.gpuMaxVramMb) : 8192;
  const { loadedVramMb: ollamaLoadedMb } = reconcileLoadedModelsVram(loadedModels, tagMap, hw);
  let hwAvailCapMb = hw === null || hw === undefined ? configuredMaxVramMb : 4096;
  if (hw?.available) {
    const hasNvidiaFreeMb =
      hw.vendor === 'nvidia' &&
      hw.freeMb !== null &&
      hw.freeMb !== undefined &&
      hw.freeMb !== '' &&
      Number.isFinite(Number(hw.freeMb)) &&
      Number(hw.freeMb) >= 0;
    if (hasNvidiaFreeMb) {
      hwAvailCapMb = Number(hw.freeMb) + ollamaLoadedMb - 512;
    } else if (Number(hw.totalMb) > 0) {
      hwAvailCapMb = Math.max(2048, Number(hw.totalMb) - 1024);
    } else {
      hwAvailCapMb = configuredMaxVramMb;
    }
  }
  const effectiveBudgetMb = Math.min(configuredMaxVramMb, Math.max(2048, hwAvailCapMb));

  let vramCap = 4096;
  if (effectiveBudgetMb >= 20000) {
    vramCap = 32768;
  } else if (effectiveBudgetMb >= 12500) {
    vramCap = 16384;
  } else if (effectiveBudgetMb >= 11400) {
    vramCap = 12288;
  } else if (effectiveBudgetMb >= 9600) {
    vramCap = 8192;
  }

  const rawUserCtx = Number(safeCfg.gpuContextTokens);
  const kvMode = normalizeGpuKvCacheType(safeCfg.gpuKvCacheType);
  if (
    effectiveBudgetMb >= 12288 &&
    Number.isFinite(rawUserCtx) &&
    rawUserCtx >= 32768 &&
    (kvMode === 'q4_0' || kvMode === 'auto')
  ) {
    // q4_0 KV-cache quantization cuts context VRAM ~4x vs fp16, safely permitting up to 65536 on >= 12 GB VRAM
    vramCap = 65536;
  }

  const capCtx = Number.isFinite(rawUserCtx) && rawUserCtx > 0
    ? Math.min(Math.round(rawUserCtx), vramCap)
    : vramCap;
  return Math.max(512, capCtx);
}

/**
 * Resolves effective KV-cache quantization type (`q8_0` or `q4_0`).
 * Under `'auto'` (default), keeps high-precision `'q8_0'` for `num_ctx < 32768` and switches to `'q4_0'` only at `num_ctx >= 32768`.
 * @param {object} [cfg={}]
 * @param {number} [residentNumCtx=0]
 * @returns {'q8_0'|'q4_0'}
 */
export function resolveEffectiveKvCacheType(cfg = {}, residentNumCtx = 0) {
  const mode = normalizeGpuKvCacheType(cfg?.gpuKvCacheType);
  if (mode === 'q8_0' || mode === 'q4_0') return mode;
  const ctx = Number(residentNumCtx) > 0 ? Number(residentNumCtx) : resolveResidentNumCtx(cfg);
  return ctx >= 32768 ? 'q4_0' : 'q8_0';
}

/**
 * Scales llama.cpp / Ollama 0.40+ `LLAMA_ARG_FIT_TARGET` (per-device free VRAM safety margin in MiB)
 * to the configured VRAM ceiling to prevent driver swap thrashing.
 * @param {object} [cfg={}]
 * @returns {number}
 */
export function resolveLlamaFitTargetMb(cfg = {}) {
  const capMb = clampInt(cfg?.gpuMaxVramMb, 2048, 32768, DEFAULT_GPU_CONFIG.gpuMaxVramMb);
  if (cfg?.gpuMoeOptIn === true && capMb >= 14336 && capMb <= 16384) {
    // Reserve extra headroom for compact embedder + OS while Ollama native LLAMA_ARG_FIT offloads cold MoE experts to RAM
    return 1536;
  }
  if (capMb <= 6144) return 512;
  if (capMb <= 12288) return 768;
  if (capMb <= 16384) return 1024;
  return 1536;
}

export const MOE_PREFILL_TIMEOUT_MULTIPLIER = 1.8;
export const MOE_PREFILL_TIMEOUT_MAX_MS = 90_000;

/**
 * Scales prefill/generation timeout by 1.8x (capped at <= 90,000 ms) strictly when
 * `cfg.gpuMoeOptIn === true` AND the target model is an opt-in MoE catalog model.
 * Dense models and non-opt-in configs return `baseTimeoutMs` unchanged.
 * @param {number} baseTimeoutMs
 * @param {object} [cfg={}]
 * @param {string} [modelName='']
 * @param {object|null} [catalog=null]
 * @returns {number}
 */
export function resolveMoeAwareTimeoutMs(baseTimeoutMs, cfg = {}, modelName = '', catalog = null) {
  const numericBase = Number(baseTimeoutMs);
  if (!Number.isFinite(numericBase) || numericBase <= 0) {
    return baseTimeoutMs;
  }
  const safeCfg = cfg && typeof cfg === 'object' ? cfg : {};
  if (safeCfg.gpuMoeOptIn !== true) {
    return baseTimeoutMs;
  }
  const targetModel = String(modelName || safeCfg.gpuChatModel || '').trim();
  if (!targetModel) {
    return baseTimeoutMs;
  }
  const activeCatalog = catalog || loadEffectiveModelCatalog();
  if (!isCatalogModelOptInMoe(targetModel, activeCatalog)) {
    return baseTimeoutMs;
  }
  return Math.min(MOE_PREFILL_TIMEOUT_MAX_MS, Math.round(numericBase * MOE_PREFILL_TIMEOUT_MULTIPLIER));
}

/**
 * Softly diagnoses external Ollama drift/conflicts (foreign heavy models from other plugins, `context_length`
 * mismatch against `resolveResidentNumCtx`, and unconfirmed `q4_0` KV pressure at `>= 32768`) without terminating external processes.
 * @param {{ cfg?: object, psModels?: Array<object>, reconciledModels?: Array<object>, hw?: object|null, tagModels?: Array|Map|null, isExternalOllama?: boolean, kvCacheTypeConfirmed?: string }} [opts={}]
 */
export function diagnoseExternalOllamaDrift({
  cfg = {},
  psModels = [],
  reconciledModels = [],
  hw = null,
  tagModels = null,
  isExternalOllama = true,
  kvCacheTypeConfirmed = '',
} = {}) {
  const mergedCfg = { ...DEFAULT_GPU_CONFIG, ...(cfg || {}) };
  const rawPs = Array.isArray(psModels) ? psModels : [];
  const expectedContextLength = resolveResidentNumCtx(mergedCfg, hw, rawPs, tagModels);
  if (rawPs.length === 0) {
    return {
      hasDrift: false,
      foreignModels: [],
      heavyForeignModels: [],
      contextDrift: null,
      expectedContextLength,
      warningRu: '',
      warningEn: '',
      kvPressureRisk: false,
      kvPressureWarningRu: '',
      kvPressureWarningEn: '',
    };
  }

  const recList = Array.isArray(reconciledModels) && reconciledModels.length > 0
    ? reconciledModels
    : reconcileLoadedModelsVram(rawPs, tagModels, hw).loadedModels;
  const recVramMap = new Map();
  for (const rm of recList) {
    const norm = normalizeOllamaTag(rm?.name || '');
    if (norm) recVramMap.set(norm, Number(rm.vramMb) || 0);
  }

  const chatNorm = isGpuModelDisabled(mergedCfg.gpuChatModel) ? '' : normalizeOllamaTag(mergedCfg.gpuChatModel);
  const embedNorm = isGpuModelDisabled(mergedCfg.gpuEmbedModel) ? '' : normalizeOllamaTag(mergedCfg.gpuEmbedModel);
  const foreignModels = [];
  let contextDrift = null;
  let largestLoadedMb = 0;
  let largestLoadedName = '';
  let configuredChatLoadedMb = 0;
  let configuredChatLoadedName = '';

  for (const m of rawPs) {
    const rawName = String(m?.name || m?.model || '').trim();
    if (!rawName) continue;
    const norm = normalizeOllamaTag(rawName);
    const isConfiguredChat = Boolean(chatNorm && norm === chatNorm);
    const isConfiguredEmbed = Boolean(embedNorm && (norm === embedNorm || sameEmbedModel(rawName, mergedCfg.gpuEmbedModel)));
    const measuredVramMb = recVramMap.get(norm) || Math.round(Number(m?.size_vram || m?.size || 0) / (1024 * 1024));
    const modelVramMb = measuredVramMb > 0
      ? measuredVramMb
      : estimateModelVramMb(rawName, tagModels, recList, mergedCfg.gpuEmbedModel);
    if (modelVramMb > largestLoadedMb) {
      largestLoadedMb = modelVramMb;
      largestLoadedName = rawName;
    }

    if (!isConfiguredChat && !isConfiguredEmbed) {
      const vramMb = recVramMap.get(norm) || estimateModelVramMb(rawName, tagModels, recList, mergedCfg.gpuEmbedModel);
      foreignModels.push({
        name: rawName,
        vramMb,
        isHeavy: vramMb >= 2048,
      });
    }

    if (isConfiguredChat) {
      if (modelVramMb > configuredChatLoadedMb) {
        configuredChatLoadedMb = modelVramMb;
        configuredChatLoadedName = rawName;
      }
      const actualCtx = Number(m?.context_length || m?.details?.context_length || 0);
      if (Number.isFinite(actualCtx) && actualCtx > 0 && Math.abs(actualCtx - expectedContextLength) >= 1024) {
        contextDrift = {
          model: rawName,
          actualContextLength: Math.round(actualCtx),
          expectedContextLength,
        };
      }
    }
  }

  const heavyForeignModels = foreignModels.filter((m) => m.isHeavy);
  const hasDrift = heavyForeignModels.length > 0 || contextDrift !== null;
  const warningsRu = [];
  const warningsEn = [];
  if (heavyForeignModels.length > 0) {
    const names = heavyForeignModels.map((m) => m.name).join(', ');
    warningsRu.push(`В Ollama загружена сторонняя модель (${names}), возможна конкуренция за слоты VRAM.`);
    warningsEn.push(`External model loaded in Ollama (${names}); VRAM slot contention possible.`);
  }
  if (contextDrift) {
    warningsRu.push(
      `Контекст ${contextDrift.model} в Ollama (${contextDrift.actualContextLength}) отличается от целевого (${contextDrift.expectedContextLength}).`
    );
    warningsEn.push(
      `Active Ollama context_length for ${contextDrift.model} (${contextDrift.actualContextLength}) differs from target (${contextDrift.expectedContextLength}).`
    );
  }

  const effectiveKvCacheType = resolveEffectiveKvCacheType(mergedCfg, expectedContextLength);
  const confirmedKv = String(kvCacheTypeConfirmed || '').trim().toLowerCase();
  const hasLargeLoadedModel = configuredChatLoadedMb >= 4096 || largestLoadedMb >= 4096;
  const largeModelLabel = configuredChatLoadedMb >= 4096 ? configuredChatLoadedName : largestLoadedName;
  const hasKvMismatch =
    (isExternalOllama !== false && confirmedKv !== 'q4_0') ||
    (Boolean(confirmedKv) && confirmedKv !== 'q4_0');
  const kvPressureRisk = Boolean(
    expectedContextLength >= 32768 &&
    effectiveKvCacheType === 'q4_0' &&
    hasKvMismatch &&
    hasLargeLoadedModel
  );
  const isManagedKvRestartNeeded = isExternalOllama === false && Boolean(confirmedKv) && confirmedKv !== 'q4_0';
  const kvPressureWarningRu = kvPressureRisk
    ? (isManagedKvRestartNeeded
      ? `⚠️ Управляемый Ollama запущен с OLLAMA_KV_CACHE_TYPE=${confirmedKv} для крупной модели (${largeModelLabel}) при контексте ${expectedContextLength}. Перезапустите Ollama, чтобы применить OLLAMA_KV_CACHE_TYPE=q4_0 и снизить давление KV-кэша на VRAM.`
      : `⚠️ Внешний Ollama с крупной моделью (${largeModelLabel}) и контекстом ${expectedContextLength} без подтверждённого OLLAMA_KV_CACHE_TYPE=q4_0 может создать высокое давление KV-кэша на VRAM. Задайте OLLAMA_KV_CACHE_TYPE=q4_0 или уменьшите контекст.`)
    : '';
  const kvPressureWarningEn = kvPressureRisk
    ? (isManagedKvRestartNeeded
      ? `⚠️ Managed Ollama was started with OLLAMA_KV_CACHE_TYPE=${confirmedKv} for large model (${largeModelLabel}) at ${expectedContextLength} ctx. Restart Ollama so OLLAMA_KV_CACHE_TYPE=q4_0 applies and reduces KV-cache VRAM pressure.`
      : `⚠️ External Ollama running large model (${largeModelLabel}) at ${expectedContextLength} ctx without confirmed OLLAMA_KV_CACHE_TYPE=q4_0 may cause high KV-cache VRAM pressure. Set OLLAMA_KV_CACHE_TYPE=q4_0 or lower context length.`)
    : '';

  return {
    hasDrift,
    foreignModels,
    heavyForeignModels,
    contextDrift,
    expectedContextLength,
    warningRu: warningsRu.join(' '),
    warningEn: warningsEn.join(' '),
    kvPressureRisk,
    kvPressureWarningRu,
    kvPressureWarningEn,
  };
}

/**
 * Builds deterministic Ollama serve environment variables with single-slot parallel KV-cache
 * to avoid unnecessary 2-4x VRAM reservation.
 * @param {object} [cfg]
 * @param {string} [hostPort='127.0.0.1:11434']
 * @param {object} [baseEnv=process.env]
 */
export function buildOllamaSpawnEnv(cfg = {}, hostPort = '127.0.0.1:11434', baseEnv = process.env) {
  const resolved = cfg && typeof cfg === 'object' ? { ...DEFAULT_GPU_CONFIG, ...cfg } : loadGpuConfig();
  const safeBaseEnv = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const residentNumCtx = resolveResidentNumCtx(resolved);
  const kvCacheType = resolveEffectiveKvCacheType(resolved, residentNumCtx);
  const existingFitTarget =
    typeof safeBaseEnv.LLAMA_ARG_FIT_TARGET === 'string' && safeBaseEnv.LLAMA_ARG_FIT_TARGET.trim()
      ? safeBaseEnv.LLAMA_ARG_FIT_TARGET.trim()
      : '';
  const existingFitMode =
    typeof safeBaseEnv.LLAMA_ARG_FIT === 'string' && safeBaseEnv.LLAMA_ARG_FIT.trim()
      ? safeBaseEnv.LLAMA_ARG_FIT.trim()
      : '';
  const spawnEnv = {
    ...safeBaseEnv,
    OLLAMA_MAX_LOADED_MODELS: '2',
    OLLAMA_NUM_PARALLEL: '1',
    OLLAMA_KEEP_ALIVE: resolved.gpuKeepAlive,
    OLLAMA_CONTEXT_LENGTH: String(residentNumCtx),
    OLLAMA_FLASH_ATTENTION: '1',
    OLLAMA_KV_CACHE_TYPE: kvCacheType,
    LLAMA_ARG_FIT_TARGET: existingFitTarget || String(resolveLlamaFitTargetMb(resolved)),
    OLLAMA_HOST: hostPort,
  };
  if (resolved.gpuMoeOptIn === true) {
    // Guardrail 2: 100% native Ollama auto-fit (LLAMA_ARG_FIT) without any second LLM engine
    spawnEnv.LLAMA_ARG_FIT = existingFitMode || 'on';
  }
  if (resolved.gpuModelsDir) {
    spawnEnv.OLLAMA_MODELS = resolved.gpuModelsDir;
  }
  return spawnEnv;
}

/**
 * Builds platform-safe child_process.spawn options for `ollama serve`.
 * On Windows, `detached: true` sets Win32 DETACHED_PROCESS which overrides CREATE_NO_WINDOW (`windowsHide`)
 * and strips the hidden console handle, causing child `ollama runner` / `nvidia-smi` processes to flash CMD windows.
 * @param {object} [spawnEnv=process.env]
 * @param {string} [platform=process.platform]
 */
export function buildOllamaSpawnOpts(spawnEnv = process.env, platform = process.platform) {
  return {
    detached: platform !== 'win32',
    windowsHide: true,
    stdio: 'ignore',
    env: spawnEnv,
  };
}

const LOOPBACK_OLLAMA_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackOllamaHostname(hostname = '') {
  return LOOPBACK_OLLAMA_HOSTS.has(String(hostname || '').trim().toLowerCase());
}

const ensureOllamaPromises = new Map();

function buildEnsureOllamaCoalesceKey(cfg = {}) {
  const rawEndpoint = String(cfg?.gpuEndpoint || 'http://127.0.0.1:11434').trim() || 'http://127.0.0.1:11434';
  let endpointKey = '';
  try {
    endpointKey = new URL(rawEndpoint).origin.toLowerCase();
  } catch {
    endpointKey = `invalid:${rawEndpoint}`;
  }
  const enabledKey = cfg?.gpuEnabled ? '1' : '0';
  const autoStartKey = cfg?.gpuAutoStart ? '1' : '0';
  if (!cfg?.gpuAutoStart) {
    return `${endpointKey}|en:${enabledKey}|auto:${autoStartKey}`;
  }
  const normDir = (d) => {
    const clean = String(d || '').trim();
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  };
  return `${endpointKey}|en:${enabledKey}|auto:${autoStartKey}|bin:${normDir(cfg?.gpuOllamaDir)}|mod:${normDir(cfg?.gpuModelsDir)}`;
}

/**
 * Гарантирует, что локальный сервер Ollama запущен (при необходимости лениво поднимает процесс).
 * @param {object} [cfgInput]
 */
export async function ensureOllamaRunning(cfgInput = null) {
  const cfg = cfgInput || loadGpuConfig();
  const key = buildEnsureOllamaCoalesceKey(cfg);
  const existing = ensureOllamaPromises.get(key);
  if (existing) return existing;
  const pending = ensureOllamaRunningImpl(cfg).finally(() => {
    if (ensureOllamaPromises.get(key) === pending) {
      ensureOllamaPromises.delete(key);
    }
    if (gpuRuntime.ensureOllamaPromise === pending) {
      gpuRuntime.ensureOllamaPromise = null;
    }
  });
  ensureOllamaPromises.set(key, pending);
  gpuRuntime.ensureOllamaPromise = pending;
  return pending;
}

async function ensureOllamaRunningImpl(cfgInput = null) {
  const cfg = cfgInput || loadGpuConfig();
  if (!cfg.gpuEnabled) {
    return { ok: false, running: false, error: 'GPU engine disabled in router-state.json' };
  }
  if (isGpuModelDisabled(cfg.gpuChatModel) && isGpuModelDisabled(cfg.gpuEmbedModel)) {
    return {
      ok: false,
      running: false,
      started: false,
      reason: 'all_gpu_models_disabled',
      error: 'All local GPU models are disabled',
    };
  }

  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(cfg.gpuEndpoint || 'http://127.0.0.1:11434');
  } catch {
    return { ok: false, running: false, error: 'Invalid gpuEndpoint URL' };
  }
  if (
    (parsedEndpoint.protocol !== 'http:' && parsedEndpoint.protocol !== 'https:') ||
    !isLoopbackOllamaHostname(parsedEndpoint.hostname)
  ) {
    return {
      ok: false,
      running: false,
      error: 'Refused non-loopback gpuEndpoint (only 127.0.0.1, localhost, ::1 allowed)',
    };
  }
  const targetOrigin = parsedEndpoint.origin;
  if (
    !cfg.gpuAutoStart &&
    gpuRuntime.ollamaOfflineUntilTs > Date.now() &&
    (!targetOrigin || !gpuRuntime.ollamaOfflineEndpoint || gpuRuntime.ollamaOfflineEndpoint === targetOrigin)
  ) {
    return { ok: false, running: false, error: 'Ollama offline (backoff circuit active)' };
  }

  const probe = await ollamaHttpJson('GET', '/api/tags', null, 1200, cfg.gpuEndpoint, { bypassOfflineBackoff: true });
  if (probe.ok) {
    gpuRuntime.ollamaOfflineUntilTs = 0;
    gpuRuntime.ollamaOfflineEndpoint = '';
    return { ok: true, running: true, models: Array.isArray(probe.data?.models) ? probe.data.models : [] };
  }

  if (!cfg.gpuAutoStart) {
    return { ok: false, running: false, error: probe.error || 'Ollama offline (gpuAutoStart=false)' };
  }

  if (gpuRuntime.lastOllamaSpawnTs && (Date.now() - gpuRuntime.lastOllamaSpawnTs) < OLLAMA_SPAWN_COOLDOWN_MS) {
    return { ok: false, running: false, error: 'Ollama startup cooldown active (10s)' };
  }

  const bin = findOllamaBinary(false, cfg);
  if (!bin) {
    return { ok: false, running: false, installed: false, error: 'Ollama binary not found' };
  }

  const hostPort = parsedEndpoint.host || '127.0.0.1:11434';

  gpuRuntime.lastOllamaSpawnTs = Date.now();
  let spawnErr = null;
  let childExited = false;
  let childExitCode = null;
  let spawnKvCacheType = '';
  try {
    if (cfg.gpuModelsDir) {
      try { mkdirSync(cfg.gpuModelsDir, { recursive: true }); } catch {}
    }
    const spawnEnv = buildOllamaSpawnEnv(cfg, hostPort, process.env);
    spawnKvCacheType = String(spawnEnv.OLLAMA_KV_CACHE_TYPE || '').trim().toLowerCase();
    const child = spawn(bin, ['serve'], buildOllamaSpawnOpts(spawnEnv));
    child.on('error', (err) => { spawnErr = err; });
    const markExited = (code) => {
      if (!childExited) {
        childExited = true;
        childExitCode = code;
      }
      if (gpuRuntime.managedOllamaOrigin === targetOrigin) {
        gpuRuntime.managedOllamaOrigin = '';
        gpuRuntime.managedOllamaKvCacheType = '';
      }
    };
    child.on('exit', markExited);
    child.on('close', markExited);
    if (typeof child.unref === 'function') child.unref();
  } catch (err) {
    return { ok: false, running: false, error: `Failed to start ollama serve: ${err.message}` };
  }

  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 350));
    if (spawnErr) {
      return { ok: false, running: false, error: `Failed to start ollama serve: ${spawnErr.message}` };
    }
    const check = await ollamaHttpJson('GET', '/api/tags', null, 800, cfg.gpuEndpoint, { bypassOfflineBackoff: true });
    if (check.ok) {
      gpuRuntime.ollamaOfflineUntilTs = 0;
      gpuRuntime.ollamaOfflineEndpoint = '';
      gpuRuntime.managedOllamaOrigin = targetOrigin;
      gpuRuntime.managedOllamaKvCacheType = spawnKvCacheType;
      return { ok: true, running: true, startedNow: true, models: Array.isArray(check.data?.models) ? check.data.models : [] };
    }
    if (childExited) {
      return {
        ok: false,
        running: false,
        error: `Ollama serve exited early (code=${childExitCode ?? 'unknown'})`,
      };
    }
  }

  return { ok: false, running: false, error: 'Ollama did not become ready within 4.2s' };
}

function parseOllamaModelRef(rawModel = '') {
  const raw = String(rawModel || '').trim();
  if (!raw || raw.includes('..') || raw.includes('\\') || raw.includes('\0')) return null;
  const lastSlash = raw.lastIndexOf('/');
  const lastColon = raw.lastIndexOf(':');
  const hasTag = lastColon > lastSlash;
  const namePart = hasTag ? raw.slice(0, lastColon) : raw;
  const tag = (hasTag ? raw.slice(lastColon + 1) : 'latest') || 'latest';
  if (/[\\/:]/.test(tag) || tag === '.' || tag === '..') return null;
  const parts = namePart.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return null;
  let host = '';
  let namespace = 'library';
  let repo = '';
  if (parts.length === 1) {
    repo = parts[0];
  } else if (parts.length === 2) {
    namespace = parts[0];
    repo = parts[1];
  } else {
    host = parts[0];
    namespace = parts[1];
    repo = parts.slice(2).join('/');
  }
  return { host, namespace, repo, tag };
}

function collectManifestLayerBlobs(doc, blobsDir, outSet, visited = new Set()) {
  if (!doc || typeof doc !== 'object') return;
  const SAFE_DIGEST_RE = /^sha256:[a-zA-Z0-9_-]{4,128}$/;
  if (Array.isArray(doc.layers)) {
    for (const layer of doc.layers) {
      const digest = String(layer?.digest || '').trim();
      if (SAFE_DIGEST_RE.test(digest)) {
        outSet.add(digest.replace(':', '-'));
      }
    }
    return;
  }
  if (Array.isArray(doc.manifests)) {
    const ggufEntries = doc.manifests.filter((m) => m?.format === 'gguf' || m?.runner === 'llamacpp');
    const targets = ggufEntries.length > 0 ? ggufEntries : doc.manifests;
    for (const entry of targets) {
      const digest = String(entry?.digest || '').trim();
      if (!SAFE_DIGEST_RE.test(digest)) continue;
      const blobName = digest.replace(':', '-');
      if (visited.has(blobName)) continue;
      visited.add(blobName);
      try {
        const subRaw = readFileSync(join(blobsDir, blobName), 'utf8');
        collectManifestLayerBlobs(JSON.parse(subRaw), blobsDir, outSet, visited);
      } catch {}
    }
  }
}

/**
 * Resolves GGUF blob filenames from Ollama manifests/manifests-v2 so active chat/embed models warm first.
 * @param {string} modelsDir
 * @param {Array<string|{model:string,priority:number}>} priorityModels
 * @returns {Map<string, number>}
 */
export function resolveOllamaManifestBlobPriority(modelsDir, priorityModels = []) {
  const priorityMap = new Map();
  if (!modelsDir || !Array.isArray(priorityModels) || priorityModels.length === 0) return priorityMap;
  const blobsDir = join(modelsDir, 'blobs');

  priorityModels.forEach((item, idx) => {
    const modelName = typeof item === 'string' ? item : item?.model;
    const priority = typeof item === 'object' && Number.isFinite(item?.priority)
      ? Number(item.priority)
      : Math.max(1, priorityModels.length - idx);
    const ref = parseOllamaModelRef(modelName);
    if (!ref) return;

    const v2Hosts = ref.host ? [ref.host] : ['ollama.com', 'registry.ollama.ai'];
    const v1Hosts = ref.host ? [ref.host] : ['registry.ollama.ai', 'ollama.com'];
    const candidateManifests = [
      ...v2Hosts.map((h) => join(modelsDir, 'manifests-v2', h, ref.namespace, ref.repo, ref.tag)),
      ...v1Hosts.map((h) => join(modelsDir, 'manifests', h, ref.namespace, ref.repo, ref.tag)),
    ];

    const blobsForModel = new Set();
    for (const manifestPath of candidateManifests) {
      try {
        if (!existsSync(manifestPath)) continue;
        const doc = JSON.parse(readFileSync(manifestPath, 'utf8'));
        collectManifestLayerBlobs(doc, blobsDir, blobsForModel);
        if (blobsForModel.size > 0) break;
      } catch {}
    }

    for (const blobName of blobsForModel) {
      const prev = priorityMap.get(blobName) || 0;
      if (priority > prev) priorityMap.set(blobName, priority);
    }
  });

  return priorityMap;
}

/**
 * Streams Ollama GGUF model blobs into the OS DDR5 RAM page cache at 0 MB VRAM cost.
 * Prioritizes active chat and embed model blobs via Ollama manifests before falling back to recency.
 * @param {object} [opts]
 */
export async function warmGgufModelsInHostRam({
  cfgOverride = null,
  freeRamMbOverride = null,
  modelsDirOverride = '',
  maxBytesToWarm = 12 * 1024 * 1024 * 1024,
  chunkBytes = 4 * 1024 * 1024,
  minBlobBytes = 100 * 1024 * 1024,
  force = false,
} = {}) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const enabled = cfgOverride?.gpuEnabled !== undefined
    ? Boolean(cfgOverride.gpuEnabled) && cfg.gpuWarmHostRamCache !== false
    : (cfg.gpuEnabled && cfg.gpuWarmHostRamCache !== false);
  if (!enabled) {
    return { ok: false, skippedReason: 'disabled' };
  }

  const activePriorityTargets = [];
  if (!isGpuModelDisabled(cfg.gpuChatModel) && cfg.gpuChatModel) {
    activePriorityTargets.push({ model: cfg.gpuChatModel, priority: 2 });
  }
  if (!isGpuModelDisabled(cfg.gpuEmbedModel) && cfg.gpuEmbedModel) {
    activePriorityTargets.push({ model: cfg.gpuEmbedModel, priority: 1 });
  }
  if (activePriorityTargets.length === 0) {
    return { ok: false, skippedReason: 'all_models_disabled', blobsWarmed: 0, warmedMb: 0 };
  }

  const freeRamMb = freeRamMbOverride != null
    ? Number(freeRamMbOverride)
    : Math.round(os.freemem() / (1024 * 1024));
  if (!Number.isFinite(freeRamMb) || freeRamMb < 20480) {
    return { ok: false, skippedReason: 'low_free_ram', freeRamMb };
  }

  const now = Date.now();
  if (!force && gpuRuntime.lastHostRamWarmTs > 0 && (now - gpuRuntime.lastHostRamWarmTs) < HOST_RAM_WARM_COOLDOWN_MS) {
    return { ok: false, skippedReason: 'cooldown', freeRamMb };
  }
  if (gpuRuntime.hostRamWarmInFlight) {
    return { ok: false, skippedReason: 'in_progress', freeRamMb };
  }

  gpuRuntime.hostRamWarmInFlight = true;
  try {
    const modelsDir = modelsDirOverride || resolveDefaultGpuModelsDir(cfg.gpuModelsDir);
    if (!modelsDir) {
      return { ok: false, skippedReason: 'no_models_dir', freeRamMb, blobsWarmed: 0, warmedMb: 0 };
    }

    const blobsDir = join(modelsDir, 'blobs');
    let dirents;
    try {
      dirents = await fsPromises.readdir(blobsDir, { withFileTypes: true });
    } catch {
      return { ok: false, skippedReason: 'no_blobs_dir', freeRamMb, blobsWarmed: 0, warmedMb: 0 };
    }

    const priorityMap = resolveOllamaManifestBlobPriority(modelsDir, activePriorityTargets);
    const restrictToActivePair = priorityMap.size > 0;

    const minBytes = Math.max(1, Number(minBlobBytes) || (100 * 1024 * 1024));
    const candidates = [];
    for (const d of dirents) {
      if (!d.isFile()) continue;
      const blobPriority = priorityMap.get(d.name) || 0;
      if (restrictToActivePair && blobPriority <= 0) continue;
      const fullPath = join(blobsDir, d.name);
      try {
        const st = await fsPromises.stat(fullPath);
        if (st.isFile() && st.size >= minBytes) {
          candidates.push({
            name: d.name,
            path: fullPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
            priority: blobPriority,
          });
        }
      } catch {}
    }

    candidates.sort((a, b) => (b.priority - a.priority) || (b.mtimeMs - a.mtimeMs) || (b.size - a.size));

    const t0 = Date.now();
    const safeChunkBytes = Math.max(4096, Math.min(64 * 1024 * 1024, Number(chunkBytes) || (4 * 1024 * 1024)));
    const hasExplicitMaxBytes =
      maxBytesToWarm !== undefined &&
      maxBytesToWarm !== null &&
      typeof maxBytesToWarm !== 'boolean' &&
      !(typeof maxBytesToWarm === 'string' && !maxBytesToWarm.trim()) &&
      Number.isFinite(Number(maxBytesToWarm));
    const maxBytes = hasExplicitMaxBytes ? Math.max(0, Number(maxBytesToWarm)) : (12 * 1024 * 1024 * 1024);
    const buf = Buffer.allocUnsafe(safeChunkBytes);
    let totalBytesWarmed = 0;
    let blobsWarmed = 0;
    let bytesSinceYield = 0;
    const warmedFiles = [];

    for (const blob of candidates) {
      if (totalBytesWarmed >= maxBytes) break;
      let fh = null;
      let blobBytesRead = 0;
      try {
        fh = await fsPromises.open(blob.path, 'r');
        let offset = 0;
        while (totalBytesWarmed < maxBytes) {
          const remaining = maxBytes - totalBytesWarmed;
          const toRead = Math.min(safeChunkBytes, remaining);
          const { bytesRead } = await fh.read(buf, 0, toRead, offset);
          if (!bytesRead) break;
          offset += bytesRead;
          blobBytesRead += bytesRead;
          totalBytesWarmed += bytesRead;
          bytesSinceYield += bytesRead;
          if (bytesSinceYield >= 16 * 1024 * 1024) {
            bytesSinceYield = 0;
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
        if (blobBytesRead > 0) {
          blobsWarmed++;
          warmedFiles.push(blob.name);
        }
      } catch {
        // Skip unreadable or vanished blob safely
      } finally {
        if (fh) {
          try { await fh.close(); } catch {}
        }
      }
    }

    gpuRuntime.lastHostRamWarmTs = Date.now();
    const warmedMb = Number((totalBytesWarmed / (1024 * 1024)).toFixed(3));
    const elapsedMs = Date.now() - t0;

    recordGpuTelemetryPatch((cur) => ({
      ...cur,
      hostRamWarmedMb: warmedMb,
    }));

    return { ok: true, blobsWarmed, warmedMb, elapsedMs, warmedFiles };
  } finally {
    gpuRuntime.hostRamWarmInFlight = false;
  }
}

/**
 * Принудительно выгружает все модели Ollama из видеопамяти (освобождает 100% VRAM под игры или рендер).
 */
export async function unloadAllModels({ cfgOverride = null, httpJsonFn = null } = {}) {
  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const callHttp = httpJsonFn || ollamaHttpJson;
  const psRes = await callHttp('GET', '/api/ps', null, 1000, cfg.gpuEndpoint);
  if (!psRes?.ok) {
    return { ok: true, unloaded: [], note: 'Ollama already offline' };
  }
  const loaded = Array.isArray(psRes.data?.models) ? psRes.data.models : [];
  const unloaded = [];
  const failed = [];
  await Promise.all(
    loaded.map(async (m) => {
      const name = m?.name || m?.model;
      if (!name) return;
      const ok = await unloadSingleOllamaModel(name, cfg, callHttp);
      if (ok) unloaded.push(name);
      else failed.push(name);
    })
  );
  return { ok: failed.length === 0, unloaded, ...(failed.length > 0 ? { failed } : {}) };
}

/**
 * Безопасно выгружает модели Ollama из VRAM при закрытии приложения (с жёстким таймаутом).
 */
export async function unloadModelsOnAppExit({
  force = false,
  timeoutMs = 1800,
  closeAgents = false,
  loadConfigFn = loadGpuConfig,
  unloadFn = unloadAllModels,
} = {}) {
  let timer = null;
  try {
    const cfg = loadConfigFn();
    if (!force && (!cfg?.gpuEnabled || cfg.gpuUnloadOnExit === false)) {
      return {
        ok: true,
        skipped: true,
        reason: !cfg?.gpuEnabled ? 'gpu_disabled' : 'unload_on_exit_disabled',
        unloaded: [],
      };
    }
    const waitMs = clampInt(timeoutMs, 200, 10000, 1800);
    const unloadPromise = Promise.resolve()
      .then(() => unloadFn())
      .catch((err) => ({ ok: false, error: err?.message || String(err), unloaded: [] }));
    const res = await Promise.race([
      unloadPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true, unloaded: [] }), waitMs);
      }),
    ]);
    return res || { ok: true, unloaded: [] };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), unloaded: [] };
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (closeAgents) {
      destroyOllamaKeepAliveAgents();
    }
  }
}

function isOllamaProbeConnRefused(res) {
  if (!res || res.ok) return false;
  return (
    res.code === 'ECONNREFUSED' ||
    /ECONNREFUSED/i.test(String(res.error || ''))
  );
}

/**
 * Возвращает полный снимок состояния локальной GPU, Ollama, скачанных моделей и сэкономленных токенов.
 */
export async function getGpuStatusSnapshot(opts = {}) {
  const hw = typeof opts?.hwProbeFn === 'function'
    ? await opts.hwProbeFn(Boolean(opts?.forceHardware))
    : await probeNvidiaGpuAsync(Boolean(opts?.forceHardware));
  const cfg = loadGpuConfig();
  const installedBinary = findOllamaBinary(false);
  const probeTimeoutMs = clampInt(opts?.probeTimeoutMs, 300, 5000, 2500);
  const [tagsRes, psRes] = await Promise.all([
    ollamaHttpJson('GET', '/api/tags', null, probeTimeoutMs, cfg.gpuEndpoint, { bypassOfflineBackoff: true }),
    ollamaHttpJson('GET', '/api/ps', null, probeTimeoutMs, cfg.gpuEndpoint, { bypassOfflineBackoff: true }),
  ]);
  const tagsProbeOk = Boolean(tagsRes.ok);
  const psProbeOk = Boolean(psRes.ok);
  const probeConnRefused = Boolean(isOllamaProbeConnRefused(tagsRes) && isOllamaProbeConnRefused(psRes));
  const ollamaRunning = Boolean(tagsProbeOk || psProbeOk);

  if (tagsProbeOk) {
    updateOllamaTagsCache(cfg.gpuEndpoint, tagsRes.data?.models);
  }

  const downloadedModels = Array.isArray(tagsRes.data?.models)
    ? tagsRes.data.models.map((m) => ({
        name: m.name,
        sizeGb: Number(((Number(m.size) || 0) / (1024 ** 3)).toFixed(2)),
      }))
    : [];

  const { loadedModels, loadedVramMb: ollamaLoadedVramMb } = reconcileLoadedModelsVram(
    psRes.data?.models || [],
    tagsRes.data?.models || [],
    hw
  );

  const vramFit = evaluateVramModelFit({
    cfg,
    tagModels: tagsProbeOk ? (tagsRes.data?.models || []) : null,
    loadedModels,
    hw,
  });

  let statusEndpointOrigin = '';
  try {
    statusEndpointOrigin = new URL(cfg.gpuEndpoint || 'http://127.0.0.1:11434').origin;
  } catch {}
  if (probeConnRefused || !ollamaRunning) {
    if (!statusEndpointOrigin || gpuRuntime.managedOllamaOrigin === statusEndpointOrigin) {
      gpuRuntime.managedOllamaOrigin = '';
      gpuRuntime.managedOllamaKvCacheType = '';
    }
  }
  const isManagedOllama = Boolean(
    statusEndpointOrigin &&
    gpuRuntime.managedOllamaOrigin === statusEndpointOrigin &&
    gpuRuntime.managedOllamaKvCacheType
  );
  const ollamaDrift = diagnoseExternalOllamaDrift({
    cfg,
    psModels: psRes.data?.models || [],
    reconciledModels: loadedModels,
    hw,
    tagModels: tagsProbeOk ? (tagsRes.data?.models || []) : null,
    isExternalOllama: !isManagedOllama,
    kvCacheTypeConfirmed: isManagedOllama ? gpuRuntime.managedOllamaKvCacheType : '',
  });

  const liveActivity = getGpuLiveActivity();
  const thermalGuard = evaluateGpuThermalAndLoadGuard(hw, { isBackground: true, liveActivity });

  const cascadeBundle = buildGpuCascadeBundleForHardware(Number(hw?.totalMb) || 0, {
    mode: 'cascade',
    selectedCapMb: cfg.gpuMaxVramMb,
    downloadedModels,
  });
  const cascadeStatus = {
    totalCount: cascadeBundle.models.length,
    missingCount: tagsProbeOk ? cascadeBundle.missingModels.length : 0,
    approxMissingDiskGb: tagsProbeOk ? cascadeBundle.approxMissingDiskGb : 0,
    missingModels: tagsProbeOk ? cascadeBundle.missingModels.map((m) => m.name) : [],
  };

  return {
    config: cfg,
    hardware: hw,
    thermalGuard,
    ollama: {
      installed: Boolean(installedBinary || ollamaRunning),
      binaryPath: installedBinary || null,
      running: ollamaRunning,
      tagsProbeOk,
      psProbeOk,
      probeConnRefused,
      downloadedModels,
      loadedModels,
      loadedVramMb: ollamaLoadedVramMb,
      drift: ollamaDrift,
    },
    ollamaDrift,
    vramFit,
    cascadeStatus,
    modelCatalog: getModelCatalogMeta(),
    realityCheck: getLastRealityCheckReport(),
    pullStatus: getGpuPullJobStatus(),
    ollamaInstallStatus: getOllamaInstallJobStatus(),
    telemetry: {
      ...getGpuTelemetry(),
      distillCacheEntries: ramDistillCache.size,
    },
    liveActivity,
  };
}

// --- Устойчивая каскадная загрузка моделей Ollama с автофоллбэком на Hugging Face ---

const SAFE_OLLAMA_TAG_RE = /^[a-z0-9][a-z0-9._:/-]{1,127}$/i;

function isSafeOllamaTag(tag = '') {
  const clean = String(tag || '').trim();
  return Boolean(clean && SAFE_OLLAMA_TAG_RE.test(clean) && !clean.includes('..'));
}
const OLLAMA_INSTALLER_WIN_URL = 'https://ollama.com/download/OllamaSetup.exe';

let activePullJob = {
  active: false,
  starting: false,
  cancelRequested: false,
  token: null,
  loopPromise: null,
  childProc: null,
  status: {
    active: false,
    pid: 0,
    startedAt: 0,
    updatedAt: 0,
    finishedAt: 0,
    totalCount: 0,
    completedCount: 0,
    currentIndex: -1,
    currentModel: '',
    currentPercent: 0,
    source: '',
    mirrorMode: 'auto',
    statusText: '',
    statusTextRu: '',
    statusTextEn: '',
    cancelled: false,
    dismissed: false,
    error: '',
    items: [],
  },
};

function persistPullStatus(statusObj, force = false) {
  const now = Date.now();
  if (!force && statusObj._lastDiskWriteAt && (now - statusObj._lastDiskWriteAt) < 400) return;
  statusObj._lastDiskWriteAt = now;
  const clean = {
    active: Boolean(statusObj.active),
    pid: Number(statusObj.pid) || 0,
    startedAt: Number(statusObj.startedAt) || 0,
    updatedAt: Number(statusObj.updatedAt) || now,
    finishedAt: Number(statusObj.finishedAt) || 0,
    totalCount: Number(statusObj.totalCount) || 0,
    completedCount: Number(statusObj.completedCount) || 0,
    currentIndex: Number.isInteger(statusObj.currentIndex) ? statusObj.currentIndex : -1,
    currentModel: String(statusObj.currentModel || ''),
    currentPercent: Number(statusObj.currentPercent) || 0,
    source: String(statusObj.source || ''),
    mirrorMode: String(statusObj.mirrorMode || 'auto'),
    statusText: String(statusObj.statusText || ''),
    statusTextRu: String(statusObj.statusTextRu || ''),
    statusTextEn: String(statusObj.statusTextEn || ''),
    cancelled: Boolean(statusObj.cancelled),
    dismissed: Boolean(statusObj.dismissed),
    error: String(statusObj.error || ''),
    realityCheck: statusObj.realityCheck && typeof statusObj.realityCheck === 'object' ? statusObj.realityCheck : null,
    items: Array.isArray(statusObj.items) ? statusObj.items.map((it) => ({ ...it })) : [],
  };
  try {
    const cacheDir = getGpuCacheDir();
    if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });
    atomicWriteJsonSync(getGpuPullStatusFile(), clean, { spaces: 0 });
  } catch {}
}

export function clearGpuPullErrorStatus() {
  if (activePullJob.active) return getGpuPullJobStatus();
  activePullJob.status = {
    active: false,
    pid: 0,
    startedAt: 0,
    updatedAt: Date.now(),
    finishedAt: 0,
    totalCount: 0,
    completedCount: 0,
    currentIndex: -1,
    currentModel: '',
    currentPercent: 0,
    source: '',
    mirrorMode: 'auto',
    statusText: '',
    statusTextRu: '',
    statusTextEn: '',
    cancelled: false,
    dismissed: true,
    error: '',
    items: [],
  };
  persistPullStatus(activePullJob.status, true);
  return getGpuPullJobStatus();
}

export function getGpuPullJobStatus() {
  if (activePullJob.active) {
    return {
      ...activePullJob.status,
      items: activePullJob.status.items.map((it) => ({ ...it })),
    };
  }
  const disk = safeReadJsonSync(getGpuPullStatusFile(), () => null, { selfHeal: false });
  if (disk && typeof disk === 'object') {
    if (disk.active) {
      const stale = (Date.now() - Number(disk.updatedAt || 0)) > 15 * 60 * 1000 || (disk.pid && !isProcessAliveSafe(disk.pid));
      if (stale) {
        const isEnStale = readActiveUiLanguage() === 'en';
        return {
          ...disk,
          active: false,
          statusText: disk.statusText || (isEnStale ? 'Download interrupted' : 'Загрузка прервана'),
          statusTextRu: disk.statusTextRu || 'Загрузка прервана',
          statusTextEn: disk.statusTextEn || 'Download interrupted',
        };
      }
    }
    return disk;
  }
  return { ...activePullJob.status, items: [] };
}

export function cancelGpuPullJob() {
  activePullJob.cancelRequested = true;
  activePullJob.startToken = null;
  activePullJob.token = null;
  if (activePullJob.childProc && !activePullJob.childProc.killed) {
    try {
      activePullJob.childProc.kill();
    } catch {}
  }
  if (activePullJob.active || activePullJob.starting) {
    activePullJob.status.cancelled = true;
    activePullJob.status.active = false;
    activePullJob.status.finishedAt = Date.now();
    activePullJob.status.updatedAt = Date.now();
    activePullJob.status.currentIndex = -1;
    activePullJob.status.currentModel = '';
    if (Array.isArray(activePullJob.status.items)) {
      for (const it of activePullJob.status.items) {
        if (it && it.status === 'downloading') {
          it.status = 'cancelled';
        }
      }
    }
    activePullJob.status.statusText = readActiveUiLanguage() === 'en' ? 'Download cancelled by user' : 'Загрузка отменена пользователем';
    activePullJob.status.statusTextRu = 'Загрузка отменена пользователем';
    activePullJob.status.statusTextEn = 'Download cancelled by user';
    activePullJob.active = false;
    persistPullStatus(activePullJob.status, true);
  }
  return getGpuPullJobStatus();
}

function formatCompactPullError(rawLine = '', maxLen = 220) {
  const cleaned = String(rawLine || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const shortened = cleaned.replace(/https?:\/\/([^/\s"']+)([^\s"']*)/gi, (full, host, rest) => {
    if (rest && rest.length > 16) {
      const protoEnd = full.indexOf('://');
      return `${full.slice(0, protoEnd + 3)}${host}/...`;
    }
    return full;
  });
  if (shortened.length <= maxLen) return shortened;
  const headLen = Math.max(40, Math.floor(maxLen * 0.55));
  const tailLen = Math.max(30, maxLen - headLen - 3);
  return `${shortened.slice(0, headLen)}...${shortened.slice(-tailLen)}`;
}

function isTransientPullError(errText = '') {
  const s = String(errText || '');
  if (!s) return false;
  if (/\b(?:401|403|404|not found|unauthorized|invalid|no space|manifest unknown)\b/i.test(s)) return false;
  if (/\b(?:timeout|timed out|eof|reset|broken pipe|tls|handshake|head\s+"https?:|get\s+"https?:|429|502|503|504|temporar|unreachable|wsarecv|interrupted|closed prematurely|truncated)\b/i.test(s)) {
    return true;
  }
  return /(?<![a-zа-яё0-9_])(?:обрыв|таймаут|превышено\s+максимальное\s+время)(?![a-zа-яё0-9_])/i.test(s);
}

export { formatCompactPullError, isTransientPullError };

/**
 * Executes Ollama model management (`pull`, `cp`, `rm`) purely over loopback HTTP API
 * so zero `ollama.exe` CLI subprocesses or Windows console windows are ever spawned.
 */
async function execDefaultOllamaHttpStep(
  args = [],
  { cfg = null, onLine = null, manifestTimeoutMs = 20000, totalTimeoutMs = 30 * 60 * 1000, checkCancelled = null, lang = '' } = {}
) {
  const resolvedCfg = cfg || loadGpuConfig();
  const isEnStep = normalizeLang(lang || resolvedCfg?.uiLanguage || readActiveUiLanguage(), 'en') === 'en';
  const endpoint = resolvedCfg.gpuEndpoint || 'http://127.0.0.1:11434';
  const cmd = String(args[0] || '').toLowerCase();

  let url;
  try {
    url = new URL('/api/pull', endpoint);
    const h = String(url.hostname || '').toLowerCase();
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, code: -1, sawDownloadProgress: false, error: 'Unsupported gpuEndpoint protocol' };
    }
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
      return { ok: false, code: -1, sawDownloadProgress: false, error: 'gpuEndpoint must target localhost/loopback' };
    }
  } catch (err) {
    return { ok: false, code: -1, sawDownloadProgress: false, error: err.message };
  }

  if (cmd === 'cp') {
    const res = await ollamaHttpJson('POST', '/api/copy', { source: args[1], destination: args[2] }, manifestTimeoutMs, endpoint);
    return { ok: Boolean(res?.ok), code: res?.ok ? 0 : 1, sawDownloadProgress: true, error: res?.error || '' };
  }
  if (cmd === 'rm') {
    const res = await ollamaHttpJson('DELETE', '/api/delete', { model: args[1] }, manifestTimeoutMs, endpoint);
    return { ok: Boolean(res?.ok), code: res?.ok ? 0 : 1, sawDownloadProgress: true, error: res?.error || '' };
  }
  if (cmd !== 'pull') {
    return execDefaultOllamaCliStep(args, { cfg: resolvedCfg, onLine, manifestTimeoutMs, totalTimeoutMs, checkCancelled, lang });
  }

  return new Promise((resolvePromise) => {
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const payloadStr = JSON.stringify({ model: String(args[1] || ''), stream: true });
    let settled = false;
    let sawDownloadProgress = false;
    let sawSuccess = false;
    let lastActivityAt = Date.now();
    let lastErrorLine = '';
    let lineBuf = '';
    let reqRef = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      clearTimeout(hardTimer);
      if (activePullJob.childProc && activePullJob.childProc._httpReq === reqRef) {
        activePullJob.childProc = null;
      }
      resolvePromise({ sawDownloadProgress, ...res });
    };

    const processJsonLine = (rawLine) => {
      const trimmed = String(rawLine || '').trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg?.error) {
        lastErrorLine = formatCompactPullError(String(msg.error), 220);
        return;
      }
      const statusStr = String(msg?.status || '').trim();
      const total = Number(msg?.total) || 0;
      const completed = Number(msg?.completed) || 0;
      let pct = null;
      if (/^success$/i.test(statusStr)) {
        sawSuccess = true;
      }
      if (total > 0 && completed >= 0) {
        pct = Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
      } else if (sawSuccess) {
        pct = 100;
      }
      if ((pct !== null && pct > 0) || total > 0 || /\b(?:verifying|writing manifest|success)\b/i.test(statusStr)) {
        sawDownloadProgress = true;
        lastActivityAt = Date.now();
      } else if (statusStr) {
        lastActivityAt = Date.now();
      }
      onLine?.(statusStr || trimmed, pct);
    };

    const req = mod.request(
      {
        hostname: url.hostname,
        port: Number(url.port) || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        agent: isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr, 'utf8'),
        },
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          lineBuf += chunk;
          let nlIdx;
          while ((nlIdx = lineBuf.indexOf('\n')) !== -1) {
            const line = lineBuf.slice(0, nlIdx);
            lineBuf = lineBuf.slice(nlIdx + 1);
            processJsonLine(line);
          }
        });
        res.on('error', (err) => {
          if (checkCancelled?.() || activePullJob.cancelRequested) {
            finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
            return;
          }
          finish({ ok: false, code: res.statusCode || 1, error: err?.message || 'Ollama pull stream error' });
        });
        res.on('close', () => {
          if (settled) return;
          if (checkCancelled?.() || activePullJob.cancelRequested) {
            finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
            return;
          }
          if (!res.complete) {
            finish({ ok: false, code: res.statusCode || 1, error: lastErrorLine || 'Ollama pull stream closed prematurely' });
          }
        });
        res.on('end', () => {
          if (lineBuf.trim()) {
            processJsonLine(lineBuf);
            lineBuf = '';
          }
          if (res.complete && res.statusCode >= 200 && res.statusCode < 300 && sawSuccess && !lastErrorLine) {
            finish({ ok: true, code: 0 });
          } else {
            if (checkCancelled?.() || activePullJob.cancelRequested) {
              finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
              return;
            }
            const non2xx = !(res.statusCode >= 200 && res.statusCode < 300);
            finish({
              ok: false,
              code: res.statusCode || 1,
              error:
                lastErrorLine ||
                (non2xx
                  ? `HTTP ${res.statusCode}`
                  : (!res.complete ? 'Ollama pull stream truncated' : 'Ollama pull did not confirm success')),
            });
          }
        });
      }
    );
    reqRef = req;
    activePullJob.childProc = {
      _httpReq: req,
      kill() {
        try { req.destroy(); } catch {}
      },
    };

    const watchdog = setInterval(() => {
      if (checkCancelled?.() || activePullJob.cancelRequested) {
        try { req.destroy(); } catch {}
        finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
        return;
      }
      const idleMs = Date.now() - lastActivityAt;
      const limitMs = sawDownloadProgress ? 90_000 : manifestTimeoutMs;
      if (idleMs > limitMs) {
        try { req.destroy(); } catch {}
        finish({
          ok: false,
          code: -1,
          error: lastErrorLine || (sawDownloadProgress
            ? (isEnStep ? 'Download stream interrupted' : 'Обрыв потока загрузки')
            : (isEnStep ? 'Ollama registry timeout (TLS/manifest timeout)' : 'Таймаут реестра Ollama (TLS/manifest timeout)')),
        });
      }
    }, 1000);

    const hardTimer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish({ ok: false, code: -1, error: isEnStep ? 'Maximum model download timeout exceeded' : 'Превышено максимальное время загрузки модели' });
    }, totalTimeoutMs);
    watchdog.unref?.();
    hardTimer.unref?.();

    req.on('error', (err) => {
      if (checkCancelled?.() || activePullJob.cancelRequested) {
        finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
        return;
      }
      finish({ ok: false, code: -1, error: lastErrorLine || err?.message || (isEnStep ? 'HTTP model download error' : 'Ошибка HTTP-загрузки модели') });
    });

    req.on('close', () => {
      if (!settled && (checkCancelled?.() || activePullJob.cancelRequested)) {
        finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
      }
    });

    req.write(payloadStr);
    req.end();
  });
}

function execDefaultOllamaCliStep(
  args = [],
  { cfg = null, onLine = null, manifestTimeoutMs = 20000, totalTimeoutMs = 30 * 60 * 1000, checkCancelled = null, lang = '', spawnFn = null } = {}
) {
  const isEnStep = normalizeLang(lang || cfg?.uiLanguage || readActiveUiLanguage(), 'en') === 'en';
  return new Promise((resolvePromise) => {
    let ollamaHost = '';
    const rawEndpoint = String(cfg?.gpuEndpoint || '').trim();
    if (rawEndpoint) {
      let parsedEndpoint;
      try {
        parsedEndpoint = new URL(rawEndpoint);
      } catch {
        resolvePromise({ ok: false, code: -1, sawDownloadProgress: false, error: 'Invalid gpuEndpoint URL' });
        return;
      }
      if (
        (parsedEndpoint.protocol !== 'http:' && parsedEndpoint.protocol !== 'https:') ||
        !isLoopbackOllamaHostname(parsedEndpoint.hostname)
      ) {
        resolvePromise({
          ok: false,
          code: -1,
          sawDownloadProgress: false,
          error: 'Refused non-loopback gpuEndpoint (only 127.0.0.1, localhost, ::1 allowed)',
        });
        return;
      }
      ollamaHost = parsedEndpoint.host || '';
    }
    const bin = findOllamaBinary(false, cfg);
    if (!bin) {
      resolvePromise({ ok: false, code: -1, error: isEnStep ? 'Ollama is not installed on this PC' : 'Ollama не установлена на этом ПК' });
      return;
    }
    const env = { ...process.env };
    if (cfg?.gpuModelsDir) env.OLLAMA_MODELS = cfg.gpuModelsDir;
    if (ollamaHost) env.OLLAMA_HOST = ollamaHost;

    const spawner = typeof spawnFn === 'function' ? spawnFn : spawn;
    const child = spawner(bin, args, { env, detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activePullJob.childProc = child;

    let settled = false;
    let sawDownloadProgress = args[0] !== 'pull';
    let lastActivityAt = Date.now();
    let lastErrorLine = '';

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      clearTimeout(hardTimer);
      if (activePullJob.childProc === child) activePullJob.childProc = null;
      resolvePromise({ sawDownloadProgress, ...res });
    };

    const handleChunk = (buf) => {
      const txt = String(buf || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      const parts = txt.split(/[\r\n]+/);
      for (const raw of parts) {
        const line = raw.trim();
        if (!line) continue;
        if (/\b(?:error|failed|timeout)\b/i.test(line)) {
          lastErrorLine = formatCompactPullError(line, 220);
        }
        const pctMatch = /\b(\d{1,3})%/.exec(line);
        const pct = pctMatch ? Math.max(0, Math.min(100, Number(pctMatch[1]))) : null;
        if ((pct !== null && pct > 0) || /\b(?:MB\/s|GB\/s|KB\/s|verifying|writing manifest|success)\b/i.test(line)) {
          sawDownloadProgress = true;
          lastActivityAt = Date.now();
        }
        onLine?.(line, pct);
      }
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    const watchdog = setInterval(() => {
      if (checkCancelled?.() || activePullJob.cancelRequested) {
        try { child.kill(); } catch {}
        finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
        return;
      }
      const idleMs = Date.now() - lastActivityAt;
      const limitMs = sawDownloadProgress ? 90_000 : manifestTimeoutMs;
      if (idleMs > limitMs) {
        try { child.kill(); } catch {}
        finish({
          ok: false,
          code: -1,
          error: lastErrorLine || (sawDownloadProgress
            ? (isEnStep ? 'Download stream interrupted' : 'Обрыв потока загрузки')
            : (isEnStep ? 'Ollama registry timeout (TLS/manifest timeout)' : 'Таймаут реестра Ollama (TLS/manifest timeout)')),
        });
      }
    }, 1000);

    const hardTimer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, code: -1, error: isEnStep ? 'Maximum model download timeout exceeded' : 'Превышено максимальное время загрузки модели' });
    }, totalTimeoutMs);
    watchdog.unref?.();
    hardTimer.unref?.();

    child.on('error', (err) => {
      if (checkCancelled?.() || activePullJob.cancelRequested) {
        finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
        return;
      }
      finish({ ok: false, code: -1, error: err?.message || (isEnStep ? 'Failed to launch ollama' : 'Ошибка запуска ollama') });
    });

    child.on('close', (code) => {
      if (checkCancelled?.() || activePullJob.cancelRequested) {
        finish({ ok: false, code: -1, cancelled: true, error: isEnStep ? 'Cancelled by user' : 'Отменено пользователем' });
        return;
      }
      if (code === 0) {
        finish({ ok: true, code: 0 });
      } else {
        const numericCode = typeof code === 'number' && Number.isFinite(code) ? code : -1;
        finish({ ok: false, code: numericCode, error: lastErrorLine || `ollama exited with code ${code}` });
      }
    });
  });
}

/**
 * Downloads a single Ollama model with automatic fallback to official Hugging Face GGUF mirror.
 * Supports `preferMirror: 'huggingface'` to try Hugging Face GGUF mirror first when available.
 * @param {string} modelName
 * @param {object} [opts={}]
 */
export async function pullSingleOllamaModelWithFallback(
  modelName,
  { cfg = null, onProgress = null, execStepFn = null, checkCancelled = null, hfMaxAttempts = 3, retryDelayMs = null, lang = '', preferMirror = '', spawnFn = null } = {}
) {
  const resolvedCfg = cfg || loadGpuConfig();
  const isEn = normalizeLang(lang || resolvedCfg?.uiLanguage || readActiveUiLanguage(), 'en') === 'en';
  const cleanName = String(modelName || '').trim();
  if (isGpuModelDisabled(cleanName)) {
    return { ok: false, disabled: true, model: cleanName, hfAvailable: false, error: isEn ? 'Model is disabled' : 'Модель отключена' };
  }
  if (!isSafeOllamaTag(cleanName)) {
    return { ok: false, model: cleanName, hfAvailable: false, error: isEn ? 'Invalid model name' : 'Некорректное имя модели' };
  }
  const cancelledMsg = isEn ? 'Cancelled by user' : 'Отменено пользователем';
  const norm = normalizeOllamaTag(cleanName);
  const dynamicFallbackMap = buildCatalogFallbackMap();
  const hfMeta = dynamicFallbackMap[norm] || HF_GGUF_FALLBACK_MAP[norm];
  const hfTag = hfMeta?.hfTag || '';
  const hfAvailable = Boolean(hfTag);
  let useHttpDaemon = false;
  if (!execStepFn) {
    const ready = await ensureOllamaRunning({ ...resolvedCfg, gpuEnabled: true, gpuAutoStart: true });
    useHttpDaemon = Boolean(ready?.ok);
  }
  if (checkCancelled?.()) {
    return { ok: false, cancelled: true, model: cleanName, hfAvailable, error: cancelledMsg };
  }
  const runStep = execStepFn || ((args, opts) => (
    useHttpDaemon
      ? execDefaultOllamaHttpStep(args, { ...opts, cfg: resolvedCfg, checkCancelled, lang: isEn ? 'en' : 'ru' })
      : execDefaultOllamaCliStep(args, { ...opts, cfg: resolvedCfg, checkCancelled, lang: isEn ? 'en' : 'ru', spawnFn })
  ));
  const waitMs = Number.isFinite(retryDelayMs) ? Math.max(0, Number(retryDelayMs)) : (execStepFn ? 5 : 1800);
  const pauseBeforeRetry = () => new Promise((r) => setTimeout(r, waitMs));

  const mirrorPref = (preferMirror === 'huggingface' || preferMirror === 'auto')
    ? preferMirror
    : (resolvedCfg?.gpuPreferHfMirror ? 'huggingface' : 'auto');

  const tryOllamaRegistry = async (allowTransientRetry) => {
    if (checkCancelled?.()) {
      return { ok: false, cancelled: true, model: cleanName, hfAvailable, error: cancelledMsg };
    }
    onProgress?.({
      percent: 0,
      source: 'ollama',
      statusText: isEn ? `Downloading ${cleanName} from Ollama...` : `Скачивание ${cleanName} из Ollama...`,
    });
    let r = await runStep(['pull', cleanName], {
      manifestTimeoutMs: 20000,
      onLine: (_line, pct) => {
        if (pct !== null) {
          onProgress?.({ percent: pct, source: 'ollama', statusText: `Ollama: ${cleanName} (${pct}%)` });
        }
      },
    });
    if (r?.ok) {
      return { ok: true, model: cleanName, source: 'ollama', hfAvailable };
    }
    if (checkCancelled?.() || r?.cancelled) {
      return { ok: false, cancelled: true, model: cleanName, hfAvailable, error: cancelledMsg };
    }
    if (allowTransientRetry && r?.sawDownloadProgress && isTransientPullError(r?.error)) {
      if (waitMs > 0) await pauseBeforeRetry();
      if (checkCancelled?.()) {
        return { ok: false, cancelled: true, model: cleanName, hfAvailable, error: cancelledMsg };
      }
      onProgress?.({
        percent: 0,
        source: 'ollama',
        statusText: isEn ? `Retrying Ollama: ${cleanName}...` : `Повтор Ollama: ${cleanName}...`,
      });
      r = await runStep(['pull', cleanName], {
        manifestTimeoutMs: 25000,
        onLine: (_line, pct) => {
          if (pct !== null) {
            onProgress?.({ percent: pct, source: 'ollama', statusText: `Ollama: ${cleanName} (${pct}%)` });
          }
        },
      });
      if (r?.ok) {
        return { ok: true, model: cleanName, source: 'ollama', hfAvailable };
      }
      if (checkCancelled?.() || r?.cancelled) {
        return { ok: false, cancelled: true, model: cleanName, hfAvailable, error: cancelledMsg };
      }
    }
    return {
      ok: false,
      model: cleanName,
      source: 'ollama',
      hfAvailable,
      error: formatCompactPullError(r?.error || (isEn ? 'Failed to download model' : 'Не удалось скачать модель'), 240),
    };
  };

  const tryHfMirror = async () => {
    const maxAttempts = Math.max(1, Number(hfMaxAttempts) || 3);
    let r2 = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (checkCancelled?.()) {
        return { ok: false, cancelled: true, model: cleanName, hfAvailable: true, error: cancelledMsg };
      }
      const statusLabel = attempt === 1
        ? (isEn ? `Hugging Face mirror: ${cleanName}...` : `Зеркало Hugging Face: ${cleanName}...`)
        : (isEn ? `Hugging Face retry (${attempt}/${maxAttempts}): ${cleanName}...` : `Повтор Hugging Face (${attempt}/${maxAttempts}): ${cleanName}...`);
      onProgress?.({ percent: 0, source: 'huggingface', statusText: statusLabel });
      r2 = await runStep(['pull', hfTag], {
        manifestTimeoutMs: 45000,
        onLine: (_line, pct) => {
          if (pct !== null) {
            onProgress?.({ percent: pct, source: 'huggingface', statusText: `Hugging Face: ${cleanName} (${pct}%)` });
          }
        },
      });
      if (r2?.ok) break;
      if (checkCancelled?.() || r2?.cancelled) {
        return { ok: false, cancelled: true, model: cleanName, hfAvailable: true, error: cancelledMsg };
      }
      if (attempt < maxAttempts && isTransientPullError(r2?.error)) {
        if (waitMs > 0) await pauseBeforeRetry();
        if (checkCancelled?.()) {
          return { ok: false, cancelled: true, model: cleanName, hfAvailable: true, error: cancelledMsg };
        }
        continue;
      }
      break;
    }
    if (!r2?.ok) {
      return {
        ok: false,
        cancelled: Boolean(r2?.cancelled),
        model: cleanName,
        source: 'huggingface',
        hfAvailable: true,
        hfTag,
        error: formatCompactPullError(r2?.error || (isEn ? 'Hugging Face download failed' : 'Ошибка загрузки с Hugging Face'), 240),
      };
    }
    if (checkCancelled?.()) {
      return { ok: false, cancelled: true, model: cleanName, hfAvailable: true, error: cancelledMsg };
    }
    const rCp = await runStep(['cp', hfTag, cleanName], { manifestTimeoutMs: 30000 });
    if (!rCp?.ok) {
      return {
        ok: false,
        model: cleanName,
        source: 'huggingface',
        hfAvailable: true,
        hfTag,
        error: rCp?.error || (isEn ? 'Failed to register model tag' : 'Не удалось зарегистрировать тег модели'),
      };
    }
    await runStep(['rm', hfTag], { manifestTimeoutMs: 15000 }).catch(() => {});
    return { ok: true, model: cleanName, source: 'huggingface', hfTag, hfAvailable: true };
  };

  if (mirrorPref === 'huggingface' && hfTag) {
    const hfFirst = await tryHfMirror();
    if (hfFirst.ok || hfFirst.cancelled) return hfFirst;
    const olFallback = await tryOllamaRegistry(true);
    if (olFallback.ok || olFallback.cancelled) return olFallback;
    return {
      ok: false,
      model: cleanName,
      source: 'huggingface',
      hfAvailable: true,
      hfTag,
      error: formatCompactPullError(hfFirst.error || olFallback.error, 240),
    };
  }

  const olFirst = await tryOllamaRegistry(!hfTag);
  if (olFirst.ok || olFirst.cancelled || !hfTag) {
    return olFirst;
  }
  const hfFallback = await tryHfMirror();
  if (hfFallback.ok || hfFallback.cancelled) return hfFallback;
  return {
    ok: false,
    cancelled: Boolean(hfFallback.cancelled),
    model: cleanName,
    source: 'huggingface',
    hfAvailable: true,
    hfTag,
    error: formatCompactPullError(hfFallback.error || olFirst.error, 240),
  };
}

/**
 * Starts sequential background download of a deduplicated model cascade.
 * @param {object} [opts={}]
 */
export async function startGpuCascadePull({
  models = [],
  mode = 'cascade',
  mirrorMode = '',
  totalVramMb = 0,
  selectedCapMb = 0,
  installedTags = null,
  lang = '',
  cfgOverride = null,
  execStepFn = null,
  httpJsonFn = null,
  runRealityCheck = null,
  awaitCompletion = false,
} = {}) {
  if (activePullJob.active || activePullJob.starting) {
    return { ...getGpuPullJobStatus(), alreadyRunning: true };
  }
  const startToken = Symbol('pull-start');
  activePullJob.startToken = startToken;
  activePullJob.starting = true;
  // Invalidate any unwinding previous runLoop before awaiting its loopPromise
  activePullJob.token = null;

  let cfg;
  let pullLang;
  let isEnPull;
  let effectiveMirrorMode;
  let items;
  let now;
  try {
    if (activePullJob.loopPromise) {
      await activePullJob.loopPromise.catch(() => {});
    }
    if (activePullJob.startToken !== startToken) {
      return getGpuPullJobStatus();
    }
    // Only clear cancelRequested after the previous loopPromise has fully unwound
    activePullJob.cancelRequested = false;
    cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
    pullLang = normalizeLang(lang || cfg.uiLanguage || readActiveUiLanguage(), 'en');
    isEnPull = pullLang === 'en';
    effectiveMirrorMode = (mirrorMode === 'huggingface' || mirrorMode === 'auto')
      ? mirrorMode
      : (cfg.gpuPreferHfMirror ? 'huggingface' : 'auto');
    const rawExplicitModels = Array.isArray(models)
      ? models.map((m) => String(m || '').trim()).filter(Boolean)
      : [];
    const hadExplicitDisabled = rawExplicitModels.some((m) => isGpuModelDisabled(m));
    let candidateList = rawExplicitModels.filter((m) => !isGpuModelDisabled(m) && isSafeOllamaTag(m));
    if (candidateList.length === 0 && !hadExplicitDisabled) {
      const hwVram = Number(totalVramMb) || (await probeNvidiaGpuAsync())?.totalMb || 0;
      const bundle = buildGpuCascadeBundleForHardware(hwVram, {
        mode: mode === 'active_only' ? 'active_only' : 'cascade',
        selectedCapMb: Number(selectedCapMb) || cfg.gpuMaxVramMb || 4096,
      });
      candidateList = bundle.models
        .map((m) => String(m?.name || '').trim())
        .filter((m) => !isGpuModelDisabled(m) && isSafeOllamaTag(m));
    }

    const deduped = [];
    const seen = new Set();
    for (const m of candidateList.slice(0, 8)) {
      if (isGpuModelDisabled(m)) continue;
      const norm = normalizeOllamaTag(m);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      deduped.push(m);
    }

    if (deduped.length === 0) {
      const noModelsText = isEnPull ? 'No enabled models to pull' : 'Нет включённых моделей для загрузки';
      return {
        ok: false,
        disabled: true,
        active: false,
        pid: process.pid,
        startedAt: 0,
        updatedAt: Date.now(),
        finishedAt: Date.now(),
        totalCount: 0,
        completedCount: 0,
        currentIndex: -1,
        currentModel: '',
        currentPercent: 0,
        source: '',
        mirrorMode: effectiveMirrorMode,
        statusText: noModelsText,
        statusTextRu: 'Нет включённых моделей для загрузки',
        statusTextEn: 'No enabled models to pull',
        cancelled: false,
        dismissed: false,
        error: 'No enabled models to pull',
        items: [],
      };
    }

    const installedSet = new Set();
    if (Array.isArray(installedTags)) {
      for (const t of installedTags) {
        const norm = normalizeOllamaTag(typeof t === 'string' ? t : (t?.name || t?.model || ''));
        if (norm) installedSet.add(norm);
      }
    } else if (!execStepFn) {
      const tagsRes = await ollamaHttpJson('GET', '/api/tags', null, 800, cfg.gpuEndpoint);
      const list = Array.isArray(tagsRes?.data?.models) ? tagsRes.data.models : [];
      for (const t of list) {
        const norm = normalizeOllamaTag(t?.name || t?.model || '');
        if (norm) installedSet.add(norm);
      }
    }
    if (activePullJob.cancelRequested || activePullJob.startToken !== startToken) {
      return getGpuPullJobStatus();
    }

    const dynamicFallbackMap = buildCatalogFallbackMap();
    items = deduped.map((name) => {
      const normName = normalizeOllamaTag(name);
      const isInstalled = installedSet.has(normName);
      const hfAvailable = Boolean((dynamicFallbackMap[normName] || HF_GGUF_FALLBACK_MAP[normName])?.hfTag);
      return {
        name,
        status: isInstalled ? 'skipped' : 'pending',
        percent: isInstalled ? 100 : 0,
        source: isInstalled ? 'installed' : '',
        hfAvailable,
        error: '',
      };
    });

    now = Date.now();
    const initialDone = items.filter((it) => it.status === 'skipped').length;
    if (initialDone === items.length) {
      const readyStatus = {
        active: false,
        pid: process.pid,
        startedAt: now,
        updatedAt: now,
        finishedAt: now,
        totalCount: items.length,
        completedCount: items.length,
        currentIndex: -1,
        currentModel: '',
        currentPercent: 100,
        source: 'installed',
        mirrorMode: effectiveMirrorMode,
        statusText: isEnPull ? 'All cascade models are already installed ✓' : 'Все модели каскада уже установлены ✓',
        statusTextRu: 'Все модели каскада уже установлены ✓',
        statusTextEn: 'All cascade models are already installed ✓',
        cancelled: false,
        dismissed: false,
        error: '',
        items,
      };
      activePullJob.status = readyStatus;
      persistPullStatus(activePullJob.status, true);
      return getGpuPullJobStatus();
    }

    activePullJob.active = true;
    activePullJob.status = {
      active: true,
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      finishedAt: 0,
      totalCount: items.length,
      completedCount: initialDone,
      currentIndex: -1,
      currentModel: '',
      currentPercent: 0,
      source: effectiveMirrorMode === 'huggingface' ? 'huggingface' : '',
      mirrorMode: effectiveMirrorMode,
      statusText: isEnPull ? 'Preparing cascade model download...' : 'Подготовка каскадной загрузки моделей...',
      statusTextRu: 'Подготовка каскадной загрузки моделей...',
      statusTextEn: 'Preparing cascade model download...',
      cancelled: false,
      dismissed: false,
      error: '',
      items,
    };
    persistPullStatus(activePullJob.status, true);
  } finally {
    activePullJob.starting = false;
  }

  const jobToken = {};
  activePullJob.token = jobToken;
  const runLoop = async () => {
    const errors = [];
    try {
      for (let i = 0; i < items.length; i++) {
        if (activePullJob.cancelRequested || activePullJob.token !== jobToken) break;
        const item = items[i];
        if (item.status === 'skipped') continue;

        item.status = 'downloading';
        activePullJob.status.currentIndex = i;
        activePullJob.status.currentModel = item.name;
        activePullJob.status.currentPercent = 0;
        activePullJob.status.updatedAt = Date.now();
        persistPullStatus(activePullJob.status, true);

        const res = await pullSingleOllamaModelWithFallback(item.name, {
          cfg,
          lang: pullLang,
          preferMirror: effectiveMirrorMode,
          execStepFn,
          checkCancelled: () => activePullJob.cancelRequested || activePullJob.token !== jobToken,
          onProgress: ({ percent, source, statusText }) => {
            if (!activePullJob.active || activePullJob.token !== jobToken) return;
            item.percent = Number(percent) || 0;
            if (source) item.source = source;
            activePullJob.status.currentPercent = item.percent;
            activePullJob.status.source = source || activePullJob.status.source;
            activePullJob.status.statusText = statusText || activePullJob.status.statusText;
            activePullJob.status.statusTextRu = statusText || activePullJob.status.statusTextRu;
            activePullJob.status.statusTextEn = statusText || activePullJob.status.statusTextEn;
            activePullJob.status.updatedAt = Date.now();
            persistPullStatus(activePullJob.status, false);
          },
        });
        if (activePullJob.token !== jobToken) break;

        if (res.ok) {
          item.status = 'done';
          item.percent = 100;
          item.source = res.source || 'ollama';
          activePullJob.status.completedCount = items.filter((x) => x.status === 'done' || x.status === 'skipped').length;
          activePullJob.status.currentPercent = 100;
          activePullJob.status.statusText = isEnPull ? `Installed: ${item.name}` : `Установлено: ${item.name}`;
          activePullJob.status.statusTextRu = `Установлено: ${item.name}`;
          activePullJob.status.statusTextEn = `Installed: ${item.name}`;
        } else {
          item.status = res.cancelled ? 'cancelled' : 'error';
          item.error = res.error || (isEnPull ? 'Download error' : 'Ошибка загрузки');
          if (!res.cancelled) errors.push(`${item.name}: ${item.error}`);
        }
        activePullJob.status.updatedAt = Date.now();
        persistPullStatus(activePullJob.status, true);
      }
    } catch (loopErr) {
      const errMsg = loopErr?.message || String(loopErr || 'Pull job failed');
      errors.push(errMsg);
      for (const it of items) {
        if (it && it.status === 'downloading') {
          it.status = 'error';
          it.error = errMsg;
        }
      }
    } finally {
      if (!execStepFn) {
        const refreshTags = await ollamaHttpJson('GET', '/api/tags', null, 800, cfg.gpuEndpoint).catch(() => null);
        if (refreshTags?.ok) updateOllamaTagsCache(cfg.gpuEndpoint, refreshTags.data?.models);
      }
      if (activePullJob.token !== jobToken) return;
      let realityCheckRes = null;
      if (!activePullJob.cancelRequested && errors.length === 0) {
        const shouldVerify = runRealityCheck === true || (runRealityCheck !== false && !execStepFn);
        if (shouldVerify) {
          const chatCandidate = items
            .filter((it) => it && (it.status === 'done' || it.status === 'skipped') && !isOllamaEmbedModel(it.name))
            .map((it) => it.name)
            .pop();
          if (chatCandidate) {
            activePullJob.status.currentModel = chatCandidate;
            activePullJob.status.statusText = isEnPull
              ? `Verifying VRAM & throughput: ${chatCandidate}...`
              : `Проверка VRAM и скорости: ${chatCandidate}...`;
            activePullJob.status.statusTextRu = `Проверка VRAM и скорости: ${chatCandidate}...`;
            activePullJob.status.statusTextEn = `Verifying VRAM & throughput: ${chatCandidate}...`;
            activePullJob.status.updatedAt = Date.now();
            persistPullStatus(activePullJob.status, true);
            try {
              const rc = await verifyPulledModelRealityCheck({
                modelName: chatCandidate,
                role: 'chat',
                vramCapMb: Number(selectedCapMb) || cfg.gpuMaxVramMb || 4096,
                cfg,
                httpJsonFn,
                lang: pullLang,
              });
              if (activePullJob.token !== jobToken) return;
              realityCheckRes = rc;
            } catch {}
          }
        }
      }
      if (activePullJob.token !== jobToken) return;
      activePullJob.active = false;
      activePullJob.status.active = false;
      activePullJob.status.finishedAt = Date.now();
      activePullJob.status.updatedAt = Date.now();
      activePullJob.status.currentIndex = -1;
      activePullJob.status.currentModel = '';
      if (activePullJob.cancelRequested) {
        activePullJob.status.cancelled = true;
        activePullJob.status.statusText = isEnPull ? 'Download cancelled' : 'Загрузка отменена';
        activePullJob.status.statusTextRu = 'Загрузка отменена';
        activePullJob.status.statusTextEn = 'Download cancelled';
      } else if (errors.length > 0) {
        activePullJob.status.error = formatCompactPullError(errors.join('; '), 320);
        activePullJob.status.statusText = isEnPull
          ? `Completed with errors (${activePullJob.status.completedCount}/${items.length})`
          : `Завершено с ошибками (${activePullJob.status.completedCount}/${items.length})`;
        activePullJob.status.statusTextRu = `Завершено с ошибками (${activePullJob.status.completedCount}/${items.length})`;
        activePullJob.status.statusTextEn = `Completed with errors (${activePullJob.status.completedCount}/${items.length})`;
      } else {
        if (realityCheckRes) {
          activePullJob.status.realityCheck = realityCheckRes;
        }
        activePullJob.status.statusText = isEnPull
          ? `Done: downloaded ${activePullJob.status.completedCount}/${items.length} models ✓`
          : `Готово: загружено ${activePullJob.status.completedCount}/${items.length} моделей ✓`;
        activePullJob.status.statusTextRu = `Готово: загружено ${activePullJob.status.completedCount}/${items.length} моделей ✓`;
        activePullJob.status.statusTextEn = `Done: downloaded ${activePullJob.status.completedCount}/${items.length} models ✓`;
      }
      persistPullStatus(activePullJob.status, true);
    }
  };

  const loopPromise = runLoop()
    .catch(() => {})
    .finally(() => {
      if (activePullJob.loopPromise === loopPromise) {
        activePullJob.loopPromise = null;
      }
    });
  activePullJob.loopPromise = loopPromise;
  if (awaitCompletion) {
    await loopPromise;
  }
  return getGpuPullJobStatus();
}

// --- Пост-проверка реального VRAM и скорости после установки (Reality Check) ---

const REALITY_CHECK_FILE_NAME = 'gpu-reality-check.json';
const REALITY_CHECK_SPILL_PCT_THRESHOLD = 15;
const REALITY_CHECK_MIN_CHAT_TPS = 8;

function getRealityCheckFilePath() {
  return join(getGpuCacheDir(), REALITY_CHECK_FILE_NAME);
}

export function getLastRealityCheckReport() {
  const raw = safeReadJsonSync(getRealityCheckFilePath(), () => null, { selfHeal: false });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.dismissed === true) return null;
  return raw;
}

export function clearRealityCheckReport() {
  const checkedAt = new Date().toISOString();
  try {
    const file = getRealityCheckFilePath();
    const dir = getGpuCacheDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    atomicWriteJsonSync(file, { dismissed: true, checkedAt }, { spaces: 0 });
  } catch {}
  try {
    if (activePullJob?.status?.realityCheck && typeof activePullJob.status.realityCheck === 'object') {
      activePullJob.status.realityCheck = { ...activePullJob.status.realityCheck, dismissed: true, checkedAt };
    }
    const pullFile = getGpuPullStatusFile();
    if (existsSync(pullFile)) {
      const disk = safeReadJsonSync(pullFile, () => null, { selfHeal: false });
      if (disk && typeof disk === 'object' && !Array.isArray(disk) && disk.realityCheck) {
        const nextDisk = {
          ...disk,
          realityCheck: { ...disk.realityCheck, dismissed: true, checkedAt },
        };
        atomicWriteJsonSync(pullFile, nextDisk, { spaces: 0 });
      }
    }
  } catch {}
  return { ok: true, dismissed: true };
}

/**
 * Verifies real VRAM residency (/api/ps), model metadata (/api/show), and warm throughput (tok/s)
 * for a pulled Ollama model. Detects RAM spill (>15%) or slow inference (<8 tok/s for chat) and
 * proposes the next smaller fitting model from models-catalog.json.
 */
export async function verifyPulledModelRealityCheck({
  modelName = '',
  role = '',
  vramCapMb = 0,
  cfg = null,
  httpJsonFn = null,
  catalog = null,
  lang = '',
  persist = true,
} = {}) {
  const resolvedCfg = cfg ? loadGpuConfig(cfg) : loadGpuConfig();
  const cleanName = String(modelName || (role === 'embed' ? resolvedCfg.gpuEmbedModel : resolvedCfg.gpuChatModel) || '').trim();
  const normName = normalizeOllamaTag(cleanName);
  const resolvedLang = normalizeLang(lang || resolvedCfg.uiLanguage || readActiveUiLanguage(), 'ru');
  const isEn = resolvedLang === 'en';
  const effectiveRole = role === 'embed' ? 'embed' : (role === 'chat' ? 'chat' : (isOllamaEmbedModel(cleanName) ? 'embed' : 'chat'));
  const capMb = Math.max(2048, Number(vramCapMb) || Number(resolvedCfg.gpuMaxVramMb) || 4096);
  const checkedAt = new Date().toISOString();

  if (isGpuModelDisabled(cleanName)) {
    return {
      ok: false,
      disabled: true,
      status: 'disabled',
      model: GPU_MODEL_DISABLED,
      role: effectiveRole,
      checkedAt,
      error: isEn ? 'Local GPU model is disabled' : 'Локальная GPU-модель отключена',
      suggestedDowngrade: null,
    };
  }

  if (!isSafeOllamaTag(cleanName)) {
    return {
      ok: false,
      status: 'probe_failed',
      model: cleanName,
      role: effectiveRole,
      checkedAt,
      error: isEn ? 'Invalid model tag' : 'Некорректный тег модели',
      suggestedDowngrade: null,
    };
  }

  const callHttp = httpJsonFn || ((method, urlPath, body, timeoutMs) => ollamaHttpJson(method, urlPath, body, timeoutMs, resolvedCfg.gpuEndpoint));

  // 1) Inspect model capabilities & context via /api/show
  let contextLength = 0;
  let embeddingLength = 0;
  let capabilities = [];
  try {
    const showRes = await callHttp('POST', '/api/show', { model: cleanName }, 2500);
    if (showRes?.ok && showRes.data && typeof showRes.data === 'object') {
      if (Array.isArray(showRes.data.capabilities)) {
        capabilities = showRes.data.capabilities.map((c) => String(c || '').toLowerCase()).filter(Boolean);
      }
      const mi = showRes.data.model_info && typeof showRes.data.model_info === 'object' ? showRes.data.model_info : {};
      for (const [k, v] of Object.entries(mi)) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) continue;
        if (!contextLength && /context_length$/i.test(k)) contextLength = Math.round(n);
        if (!embeddingLength && /embedding_length$/i.test(k)) embeddingLength = Math.round(n);
      }
    }
  } catch {}

  // 2) Run tiny warm probe to measure actual throughput & force residency in /api/ps
  let tokPerSec = 0;
  let prefillTokPerSec = 0;
  let latencyMs = 0;
  let probeOk = false;
  let probeError = '';
  const startedAt = Date.now();
  try {
    if (effectiveRole === 'embed') {
      const embRes = await callHttp('POST', '/api/embed', { model: cleanName, input: 'ping', keep_alive: '3m' }, 12000);
      latencyMs = Math.max(1, Date.now() - startedAt);
      probeOk = Boolean(embRes?.ok && Array.isArray(embRes?.data?.embeddings));
      if (probeOk && !embeddingLength && Array.isArray(embRes.data.embeddings[0])) {
        embeddingLength = embRes.data.embeddings[0].length;
      }
      if (!probeOk) probeError = String(embRes?.error || 'embed_probe_failed');
    } else {
      const supportsThinking = capabilities.length > 0
        ? (capabilities.includes('thinking') || capabilities.includes('reasoning'))
        : FALLBACK_REASONING_MODEL_RE.test(cleanName);
      const genBody = {
        model: cleanName,
        prompt: 'Reply OK',
        stream: false,
        options: { num_predict: 8, temperature: 0 },
        keep_alive: '3m',
      };
      if (supportsThinking) {
        genBody.think = false;
      }
      let attemptStartedAt = Date.now();
      let genRes = await callHttp('POST', '/api/generate', genBody, 15000);
      if (!genRes?.ok && Object.hasOwn(genBody, 'think') && /think/i.test(String(genRes?.error || ''))) {
        const { think: _omitThink, ...retryBody } = genBody;
        attemptStartedAt = Date.now();
        genRes = await callHttp('POST', '/api/generate', retryBody, 15000);
      }
      latencyMs = Math.max(1, Date.now() - attemptStartedAt);
      probeOk = Boolean(genRes?.ok && genRes?.data);
      if (probeOk) {
        const speed = computeOllamaSpeedMetrics(genRes.data);
        prefillTokPerSec = Number(speed.prefillTokPerSec || 0);
        const evalCount = Number(genRes.data.eval_count || 0);
        const evalDurNs = Number(genRes.data.eval_duration || 0);
        if (speed.decodeTokPerSec > 0) {
          tokPerSec = speed.decodeTokPerSec;
        } else if (evalCount > 0 && evalDurNs > 0) {
          tokPerSec = Number((evalCount / (evalDurNs / 1e9)).toFixed(1));
        } else if (evalCount > 0 && latencyMs > 0) {
          tokPerSec = Number((evalCount / (latencyMs / 1000)).toFixed(1));
        }
      } else {
        probeError = String(genRes?.error || 'generate_probe_failed');
      }
    }
  } catch (err) {
    latencyMs = Math.max(1, Date.now() - startedAt);
    probeError = err?.message || 'probe_exception';
  }

  // 3) Inspect live /api/ps residency to detect RAM spill (size_vram vs size)
  let totalSizeMb = 0;
  let actualVramMb = 0;
  let ramSpillPct = 0;
  let tagModels = null;
  try {
    const psRes = await callHttp('GET', '/api/ps', null, 1500);
    const list = Array.isArray(psRes?.data?.models) ? psRes.data.models : [];
    const entry = list.find((m) => normalizeOllamaTag(m?.name || m?.model || '') === normName) || null;
    if (entry) {
      const rawSizeBytes = Number(entry.size || 0);
      const sizeBytes = Number.isFinite(rawSizeBytes) && rawSizeBytes > 0 ? rawSizeBytes : 0;
      const rawVramBytes = entry.size_vram == null ? sizeBytes : Number(entry.size_vram);
      const vramBytes = Number.isFinite(rawVramBytes) ? rawVramBytes : sizeBytes;
      if (sizeBytes > 0) {
        totalSizeMb = Math.round(sizeBytes / (1024 * 1024));
        actualVramMb = Math.max(0, Math.round(vramBytes / (1024 * 1024)));
        ramSpillPct = Math.max(0, Math.min(100, Math.round(((sizeBytes - Math.min(sizeBytes, Math.max(0, vramBytes))) / sizeBytes) * 100)));
      }
      // Reconcile multimodal KV/draft-only /api/ps reporting against /api/tags
      try {
        const tagsRes = await callHttp('GET', '/api/tags', null, 1000);
        if (tagsRes?.ok && Array.isArray(tagsRes?.data?.models)) {
          tagModels = tagsRes.data.models;
        }
      } catch {}
      const { loadedModels: reconciledPs } = reconcileLoadedModelsVram([entry], tagModels, null);
      const reconciledEntry = reconciledPs[0] || null;
      if (reconciledEntry?.reconciledVram && reconciledEntry.vramMb > actualVramMb) {
        actualVramMb = reconciledEntry.vramMb;
        if (totalSizeMb < actualVramMb) {
          const offloadRatio = sizeBytes > 0 ? Math.min(1, Math.max(0, vramBytes / sizeBytes)) : 1;
          totalSizeMb = offloadRatio > 0 && offloadRatio < 1
            ? Math.max(actualVramMb, Math.round(actualVramMb / offloadRatio))
            : actualVramMb;
        }
      }
    }
  } catch {}

  const activeCatalog = catalog || loadEffectiveModelCatalog();
  const isOptInMoe = effectiveRole === 'chat' && isCatalogModelOptInMoe(cleanName, activeCatalog);

  let status = 'ok';
  if (!probeOk) {
    status = 'probe_failed';
  } else if (isOptInMoe) {
    // Opt-In MoE intentionally offloads cold experts via LLAMA_ARG_FIT; gate strictly on live tok/s thresholds
    const slowDecode = tokPerSec < MOE_PREFLIGHT_MIN_DECODE_TPS;
    const slowPrefill = prefillTokPerSec > 0 && prefillTokPerSec < MOE_PREFLIGHT_MIN_PREFILL_TPS;
    if (slowDecode || slowPrefill) {
      status = 'slow';
    }
  } else if (ramSpillPct > REALITY_CHECK_SPILL_PCT_THRESHOLD) {
    status = 'ram_spill';
  } else if (effectiveRole === 'chat' && tokPerSec > 0 && tokPerSec < REALITY_CHECK_MIN_CHAT_TPS) {
    status = 'slow';
  }

  let suggestedDowngrade = null;
  if (status === 'ram_spill' || status === 'slow') {
    const estimatedVramMb = estimateModelVramMb(cleanName, tagModels, [], resolvedCfg.gpuEmbedModel);
    const catalogEstVramMb = Number(findCatalogModelEntry(cleanName, activeCatalog)?.estVramMb) || 0;
    const downgradeFootprintMb = Math.max(totalSizeMb, actualVramMb, estimatedVramMb, catalogEstVramMb);
    const smaller = selectDowngradeModelFromCatalog({
      currentModel: cleanName,
      role: effectiveRole,
      currentVramMb: downgradeFootprintMb,
      vramCapMb: capMb,
      catalog: activeCatalog,
    });
    if (smaller) {
      suggestedDowngrade = {
        tag: smaller.tag,
        role: effectiveRole,
        estVramMb: smaller.estVramMb,
        approxDiskGb: smaller.approxDiskGb,
        hfTag: smaller.hfTag || '',
        labelRu: smaller.labelRu,
        labelEn: smaller.labelEn,
        reasonRu: status === 'ram_spill'
          ? `Обнаружен своп в ОЗУ (${ramSpillPct}% вне VRAM) — рекомендуем перейти на ${smaller.tag} (~${(smaller.estVramMb / 1024).toFixed(1)} ГБ)`
          : isOptInMoe
            ? `MoE-профиль не прошёл порог скорости (${tokPerSec} decode / ${prefillTokPerSec} prefill tok/s) — откат на плотную модель ${smaller.tag}`
            : `Низкая скорость генерации (${tokPerSec} tok/s) — рекомендуем более быструю модель ${smaller.tag}`,
        reasonEn: status === 'ram_spill'
          ? `RAM spill detected (${ramSpillPct}% outside VRAM) — step down to ${smaller.tag} (~${(smaller.estVramMb / 1024).toFixed(1)} GB)`
          : isOptInMoe
            ? `MoE profile failed speed gate (${tokPerSec} decode / ${prefillTokPerSec} prefill tok/s) — roll back to dense ${smaller.tag}`
            : `Slow generation speed (${tokPerSec} tok/s) — step down to faster ${smaller.tag}`,
      };
    }
  }

  const minTpsLabel = isOptInMoe ? MOE_PREFLIGHT_MIN_DECODE_TPS : REALITY_CHECK_MIN_CHAT_TPS;
  const summaryRu = status === 'ok'
    ? `Проверка пройдена: ${cleanName} в VRAM (${actualVramMb || totalSizeMb} МБ, своп ${ramSpillPct}%${tokPerSec ? `, ${tokPerSec} tok/s` : ''})`
    : status === 'ram_spill'
      ? `Своп в ОЗУ (${ramSpillPct}%): ${cleanName} не влезает полностью в VRAM (${actualVramMb}/${totalSizeMb} МБ)`
      : status === 'slow'
        ? `Медленный отклик: ${cleanName} выдаёт ${tokPerSec} tok/s (< ${minTpsLabel} tok/s)`
        : `Не удалось проверить ${cleanName}: ${probeError || 'Ollama недоступна'}`;

  const summaryEn = status === 'ok'
    ? `Reality Check passed: ${cleanName} resident in VRAM (${actualVramMb || totalSizeMb} MB, spill ${ramSpillPct}%${tokPerSec ? `, ${tokPerSec} tok/s` : ''})`
    : status === 'ram_spill'
      ? `RAM spill detected (${ramSpillPct}%): ${cleanName} exceeds VRAM (${actualVramMb}/${totalSizeMb} MB)`
      : status === 'slow'
        ? `Slow throughput: ${cleanName} runs at ${tokPerSec} tok/s (< ${minTpsLabel} tok/s)`
        : `Could not verify ${cleanName}: ${probeError || 'Ollama unreachable'}`;

  const report = {
    ok: status === 'ok',
    status,
    model: cleanName,
    role: effectiveRole,
    isOptInMoe,
    vramCapMb: capMb,
    actualVramMb,
    totalSizeMb,
    ramSpillPct,
    tokPerSec,
    decodeTokPerSec: tokPerSec,
    prefillTokPerSec,
    latencyMs,
    contextLength,
    embeddingLength,
    capabilities,
    suggestedDowngrade,
    summaryRu,
    summaryEn,
    summary: isEn ? summaryEn : summaryRu,
    error: probeError,
    checkedAt,
    dismissed: false,
  };

  if (persist) {
    try {
      const dir = getGpuCacheDir();
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      atomicWriteJsonSync(getRealityCheckFilePath(), report, { spaces: 0 });
    } catch {}
  }

  return report;
}

// --- Stage C (Wave 5): Opt-In Native MoE GPU+RAM Guardrails & Pre-Flight Benchmark ---

export const MOE_MIN_VRAM_CAP_MB = 14336;
export const MOE_MIN_FREE_RAM_MB = 24000;
export const MOE_MIN_FREE_DISK_GB = 20;
export const MOE_PREFLIGHT_MIN_DECODE_TPS = 25;
export const MOE_PREFLIGHT_MIN_PREFILL_TPS = 120;

const MOE_PREFLIGHT_FILE_NAME = 'gpu-moe-preflight.json';
const MOE_PREFLIGHT_BENCHMARK_PROMPT = [
  'Analyze the following Node.js cache guard snippet and summarize in one short sentence what invariant it enforces:',
  '```js',
  'export function enforceBudget(entries, maxBytes) {',
  '  let total = 0;',
  '  for (const e of entries) total += e.bytes;',
  '  while (total > maxBytes && entries.length > 0) {',
  '    const victim = entries.shift();',
  '    total -= victim.bytes;',
  '  }',
  '  return { count: entries.length, totalBytes: total };',
  '}',
  '```',
  'Reply with one concise sentence.',
].join('\n');

function getMoePreflightFilePath() {
  return join(getGpuCacheDir(), MOE_PREFLIGHT_FILE_NAME);
}

export function getLastMoePreflightReport() {
  const raw = safeReadJsonSync(getMoePreflightFilePath(), () => null, { selfHeal: false });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw;
}

/**
 * Probes available free disk space (GB) for Ollama model storage via Node `fs.statfsSync`.
 * Fails closed (`0`) if filesystem statistics are unavailable.
 * @param {string} [targetDir='']
 * @returns {number}
 */
export function probeFreeDiskGbSync(targetDir = '') {
  if (typeof statfsSync !== 'function') return 0;
  let probePath = String(targetDir || '').trim() || resolveDefaultGpuModelsDir() || os.homedir();
  try {
    probePath = resolve(probePath);
    while (probePath && !existsSync(probePath)) {
      const parent = dirname(probePath);
      if (!parent || parent === probePath) break;
      probePath = parent;
    }
    if (!probePath || !existsSync(probePath)) {
      probePath = os.homedir();
    }
    const stat = statfsSync(probePath);
    const blockSize = Number(stat?.bsize || 0);
    const availBlocks = Number(stat?.bavail ?? stat?.bfree ?? 0);
    if (blockSize > 0 && availBlocks > 0) {
      return Number(((blockSize * availBlocks) / (1024 ** 3)).toFixed(1));
    }
  } catch {}
  return 0;
}

/**
 * Evaluates Guardrails 1, 3, and 4 for Opt-In Native MoE GPU+RAM profile in Ollama:
 * - Guardrail 1: `gpuMoeOptIn` strictly false by default.
 * - Guardrail 3: Hardware floor (`gpuMaxVramMb >= 14336 && freeRamMb >= 24000 && freeDiskGb >= 20`).
 * - Guardrail 4: Embedder pairing control (`qwen3-embedding:0.6b` recommended on 16 GB VRAM; explicit RAM-spill warning for `4b`/`8b`).
 */
export function evaluateMoeProfileGuardrails({
  cfg = null,
  chatModel = '',
  embedModel = '',
  vramCapMb = null,
  freeRamMb = null,
  freeDiskGb = null,
  modelsDir = '',
  catalog = null,
  lang = '',
} = {}) {
  const resolvedCfg = cfg ? loadGpuConfig(cfg) : loadGpuConfig();
  const activeCatalog = catalog || loadEffectiveModelCatalog();
  const resolvedLang = normalizeLang(lang || resolvedCfg.uiLanguage || readActiveUiLanguage(), 'ru');
  const isEn = resolvedLang === 'en';

  const targetChat = String(chatModel || resolvedCfg.gpuChatModel || '').trim();
  const rawEmbed = String(embedModel || resolvedCfg.gpuEmbedModel || '').trim();
  const embedDisabled = isGpuModelDisabled(rawEmbed) || resolvedCfg.gpuSemanticSearch === false;
  const targetEmbed = isGpuModelDisabled(rawEmbed)
    ? GPU_MODEL_DISABLED
    : (rawEmbed || 'qwen3-embedding:0.6b');
  const optInEnabled = resolvedCfg.gpuMoeOptIn === true;
  const chatEntry = findCatalogModelEntry(targetChat, activeCatalog);
  const embedEntry = embedDisabled ? null : findCatalogModelEntry(targetEmbed, activeCatalog);
  const isMoeModel = isCatalogModelOptInMoe(chatEntry || targetChat, activeCatalog);

  const effectiveVramCapMb = Number.isFinite(Number(vramCapMb)) && Number(vramCapMb) > 0
    ? Math.round(Number(vramCapMb))
    : Math.max(0, Number(resolvedCfg.gpuMaxVramMb) || 0);
  const effectiveFreeRamMb = freeRamMb !== null && freeRamMb !== undefined && Number.isFinite(Number(freeRamMb))
    ? Math.max(0, Math.round(Number(freeRamMb)))
    : Math.max(0, Math.round(os.freemem() / (1024 * 1024)));
  const effectiveFreeDiskGb = freeDiskGb !== null && freeDiskGb !== undefined && Number.isFinite(Number(freeDiskGb))
    ? Math.max(0, Number(Number(freeDiskGb).toFixed(1)))
    : probeFreeDiskGbSync(modelsDir || resolvedCfg.gpuModelsDir || '');

  const minVramCapMb = Math.max(MOE_MIN_VRAM_CAP_MB, Number(chatEntry?.minCapMb || MOE_MIN_VRAM_CAP_MB));
  const minFreeRamMb = Math.max(MOE_MIN_FREE_RAM_MB, Number(chatEntry?.minFreeRamMb || MOE_MIN_FREE_RAM_MB));
  const minFreeDiskGb = Math.max(MOE_MIN_FREE_DISK_GB, Number(chatEntry?.minFreeDiskGb || MOE_MIN_FREE_DISK_GB));

  const hardwareBlockedReasons = [];
  if (effectiveVramCapMb < minVramCapMb) hardwareBlockedReasons.push('vram_below_floor');
  if (effectiveFreeRamMb < minFreeRamMb) hardwareBlockedReasons.push('ram_below_floor');
  if (effectiveFreeDiskGb < minFreeDiskGb) hardwareBlockedReasons.push('disk_below_floor');

  const hardwarePassed = hardwareBlockedReasons.length === 0;
  const blockedReasons = optInEnabled ? [...hardwareBlockedReasons] : ['opt_in_disabled', ...hardwareBlockedReasons];
  const eligible = optInEnabled && hardwarePassed;

  // Guardrail 4: On <= 16 GB VRAM cap with MoE, recommend compact qwen3-embedding:0.6b and warn on 4b/8b spill
  const recommendedEmbedModel = String(chatEntry?.recommendedEmbedTag || 'qwen3-embedding:0.6b');
  const embedEstMb = embedDisabled
    ? 0
    : Number(embedEntry?.estVramMb || (/(?:^|[:_-])(?:4b|8b)/i.test(targetEmbed) ? 3150 : 950));
  const isHeavyEmbed = !embedDisabled && (embedEstMb >= 2500 || /(?:^|[:_-])(?:4b|8b)(?:$|[._-])/i.test(targetEmbed));
  const spillRisk = !embedDisabled && effectiveVramCapMb <= 16384 && isHeavyEmbed;
  const warningRu = spillRisk
    ? `⚠️ На 16 ГБ VRAM связка MoE (${targetChat || 'MoE'}) + ${targetEmbed} (~${(embedEstMb / 1024).toFixed(1)} ГБ) вызовет дополнительный спилл слоёв в ОЗУ. Рекомендуем переключить эмбеддер на ${recommendedEmbedModel} (~0.7 ГБ).`
    : '';
  const warningEn = spillRisk
    ? `⚠️ On 16 GB VRAM, pairing MoE (${targetChat || 'MoE'}) with ${targetEmbed} (~${(embedEstMb / 1024).toFixed(1)} GB) will cause extra RAM spill. Recommend switching embedder to ${recommendedEmbedModel} (~0.7 GB).`
    : '';

  const summaryRu = eligible
    ? `Аппаратный ценз MoE пройден (VRAM ${effectiveVramCapMb} МБ, свободная RAM ${effectiveFreeRamMb} МБ, диск ${effectiveFreeDiskGb} ГБ).`
    : !optInEnabled
      ? 'Opt-In MoE отключён (`gpuMoeOptIn: false`). Автоподбор использует плотные модели.'
      : `Аппаратный ценз MoE не пройден (${hardwareBlockedReasons.join(', ')}): требуется VRAM >= ${minVramCapMb} МБ, свободная RAM >= ${minFreeRamMb} МБ, диск >= ${minFreeDiskGb} ГБ.`;
  const summaryEn = eligible
    ? `MoE hardware gate passed (VRAM ${effectiveVramCapMb} MB, free RAM ${effectiveFreeRamMb} MB, disk ${effectiveFreeDiskGb} GB).`
    : !optInEnabled
      ? 'Opt-In MoE is disabled (`gpuMoeOptIn: false`). Auto-selection uses dense models.'
      : `MoE hardware gate failed (${hardwareBlockedReasons.join(', ')}): requires VRAM >= ${minVramCapMb} MB, free RAM >= ${minFreeRamMb} MB, disk >= ${minFreeDiskGb} GB.`;

  return {
    eligible,
    optInEnabled,
    hardwarePassed,
    isMoeModel,
    chatModel: targetChat,
    blockedReasons,
    hardwareBlockedReasons,
    hardware: {
      vramCapMb: effectiveVramCapMb,
      freeRamMb: effectiveFreeRamMb,
      freeDiskGb: effectiveFreeDiskGb,
      minVramCapMb,
      minFreeRamMb,
      minFreeDiskGb,
    },
    embedderCheck: {
      currentEmbedModel: targetEmbed,
      recommendedEmbedModel,
      embedEstMb,
      disabled: embedDisabled,
      spillRisk,
      warningRu,
      warningEn,
      warning: isEn ? warningEn : warningRu,
    },
    summaryRu,
    summaryEn,
    summary: isEn ? summaryEn : summaryRu,
  };
}

/**
 * Guardrail 5: Pre-Flight Live Benchmark (`tok/s` Gate) for Opt-In Native MoE profile in Ollama.
 * Requires `decodeTokPerSec >= 25` AND `prefillTokPerSec >= 120` without timeout.
 * On hardware gate failure, slow throughput, or timeout, computes a safe dense rollback pair and
 * optionally applies rollback via `onRollback(rollbackPatch)`.
 */
export async function runMoePreflightBenchmark({
  modelName = '',
  cfg = null,
  httpJsonFn = null,
  catalog = null,
  vramCapMb = null,
  freeRamMb = null,
  freeDiskGb = null,
  modelsDir = '',
  downloadedModels = [],
  timeoutMs = 15000,
  forceProbe = false,
  autoRollback = true,
  onRollback = null,
  persist = true,
  lang = '',
} = {}) {
  const resolvedCfg = cfg ? loadGpuConfig(cfg) : loadGpuConfig();
  const activeCatalog = catalog || loadEffectiveModelCatalog();
  const resolvedLang = normalizeLang(lang || resolvedCfg.uiLanguage || readActiveUiLanguage(), 'ru');
  const isEn = resolvedLang === 'en';
  const checkedAt = new Date().toISOString();
  const cleanModel = String(modelName || resolvedCfg.gpuChatModel || 'gemma4:26b').trim();
  if (isGpuModelDisabled(cleanModel)) {
    return {
      ok: false,
      passed: false,
      disabled: true,
      status: 'disabled',
      model: GPU_MODEL_DISABLED,
      decodeTokPerSec: 0,
      prefillTokPerSec: 0,
      thresholds: { minDecodeTokPerSec: MOE_PREFLIGHT_MIN_DECODE_TPS, minPrefillTokPerSec: MOE_PREFLIGHT_MIN_PREFILL_TPS },
      guardrails: null,
      embedderCheck: null,
      rollbackRecommended: false,
      rollbackApplied: false,
      rollbackPatch: null,
      summaryRu: 'Чат-модель GPU отключена («Отключено» в настройках моделей).',
      summaryEn: 'GPU chat model is disabled ("Disabled" in model settings).',
      summary: isEn
        ? 'GPU chat model is disabled ("Disabled" in model settings).'
        : 'Чат-модель GPU отключена («Отключено» в настройках моделей).',
      error: 'Model is disabled',
      checkedAt,
    };
  }
  const normModel = normalizeOllamaTag(cleanModel);

  const guardrails = evaluateMoeProfileGuardrails({
    cfg: resolvedCfg,
    chatModel: cleanModel,
    embedModel: resolvedCfg.gpuEmbedModel,
    vramCapMb,
    freeRamMb,
    freeDiskGb,
    modelsDir,
    catalog: activeCatalog,
    lang: resolvedLang,
  });

  const buildDenseRollbackPatch = () => {
    const embedDisabled = isGpuModelDisabled(resolvedCfg.gpuEmbedModel);
    const densePair = selectOptimalModelPairFromCatalog(activeCatalog, {
      vramCapMb: Math.max(4096, guardrails.hardware.vramCapMb || resolvedCfg.gpuMaxVramMb || 14336),
      downloadedModels,
      allowOptInMoe: false,
      gpuMoeOptIn: false,
    });
    return {
      gpuMoeOptIn: false,
      gpuChatModel: densePair.gpuChatModel,
      gpuEmbedModel: embedDisabled ? GPU_MODEL_DISABLED : densePair.gpuEmbedModel,
      gpuContextTokens: densePair.gpuContextTokens,
    };
  };

  const maybeApplyRollback = async (patch) => {
    if (!autoRollback || !patch || typeof onRollback !== 'function') return false;
    try {
      await onRollback(patch);
      return true;
    } catch {
      return false;
    }
  };

  const persistReport = (rep) => {
    if (!persist) return;
    try {
      const dir = getGpuCacheDir();
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      atomicWriteJsonSync(getMoePreflightFilePath(), rep, { spaces: 0 });
    } catch {}
  };

  if (!isSafeOllamaTag(cleanModel)) {
    return {
      ok: false,
      passed: false,
      status: 'invalid_model',
      model: cleanModel,
      decodeTokPerSec: 0,
      prefillTokPerSec: 0,
      thresholds: { minDecodeTokPerSec: MOE_PREFLIGHT_MIN_DECODE_TPS, minPrefillTokPerSec: MOE_PREFLIGHT_MIN_PREFILL_TPS },
      guardrails,
      embedderCheck: guardrails.embedderCheck,
      rollbackRecommended: false,
      rollbackApplied: false,
      rollbackPatch: null,
      summaryRu: 'Некорректный тег MoE-модели для pre-flight бенчмарка.',
      summaryEn: 'Invalid MoE model tag for pre-flight benchmark.',
      summary: isEn ? 'Invalid MoE model tag for pre-flight benchmark.' : 'Некорректный тег MoE-модели для pre-flight бенчмарка.',
      error: 'invalid_model_tag',
      checkedAt,
    };
  }

  if (!guardrails.optInEnabled && !forceProbe) {
    const rep = {
      ok: false,
      passed: false,
      status: 'opt_in_disabled',
      model: cleanModel,
      decodeTokPerSec: 0,
      prefillTokPerSec: 0,
      thresholds: { minDecodeTokPerSec: MOE_PREFLIGHT_MIN_DECODE_TPS, minPrefillTokPerSec: MOE_PREFLIGHT_MIN_PREFILL_TPS },
      guardrails,
      embedderCheck: guardrails.embedderCheck,
      rollbackRecommended: false,
      rollbackApplied: false,
      rollbackPatch: null,
      summaryRu: guardrails.summaryRu,
      summaryEn: guardrails.summaryEn,
      summary: guardrails.summary,
      error: 'opt_in_disabled',
      checkedAt,
    };
    persistReport(rep);
    return rep;
  }

  if (!guardrails.hardwarePassed) {
    const rollbackPatch = buildDenseRollbackPatch();
    const rollbackApplied = await maybeApplyRollback(rollbackPatch);
    const rep = {
      ok: false,
      passed: false,
      status: 'hardware_blocked',
      model: cleanModel,
      decodeTokPerSec: 0,
      prefillTokPerSec: 0,
      thresholds: { minDecodeTokPerSec: MOE_PREFLIGHT_MIN_DECODE_TPS, minPrefillTokPerSec: MOE_PREFLIGHT_MIN_PREFILL_TPS },
      guardrails,
      embedderCheck: guardrails.embedderCheck,
      rollbackRecommended: true,
      rollbackApplied,
      rollbackPatch,
      summaryRu: `${guardrails.summaryRu} Авто-откат на плотную пару: ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`,
      summaryEn: `${guardrails.summaryEn} Auto-rollback to dense pair: ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`,
      summary: isEn
        ? `${guardrails.summaryEn} Auto-rollback to dense pair: ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`
        : `${guardrails.summaryRu} Авто-откат на плотную пару: ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`,
      error: guardrails.hardwareBlockedReasons.join(','),
      checkedAt,
    };
    persistReport(rep);
    return rep;
  }

  const callHttp = httpJsonFn || ((method, urlPath, body, ms) => ollamaHttpJson(method, urlPath, body, ms, resolvedCfg.gpuEndpoint));
  const safeTimeoutMs = clampInt(timeoutMs, 1000, 60000, 15000);
  const genBody = {
    model: cleanModel,
    prompt: MOE_PREFLIGHT_BENCHMARK_PROMPT,
    stream: false,
    options: { num_predict: 24, temperature: 0 },
    keep_alive: '3m',
  };
  const chatEntry = findCatalogModelEntry(cleanModel, activeCatalog);
  if (chatEntry?.supportsThinking || FALLBACK_REASONING_MODEL_RE.test(cleanModel)) {
    genBody.think = false;
  }

  let probeOk = false;
  let probeError = '';
  let decodeTokPerSec = 0;
  let prefillTokPerSec = 0;
  let latencyMs = 0;
  const startedAt = Date.now();
  try {
    let genRes = await callHttp('POST', '/api/generate', genBody, safeTimeoutMs);
    if (!genRes?.ok && Object.hasOwn(genBody, 'think') && /think/i.test(String(genRes?.error || ''))) {
      const { think: _omitThink, ...retryBody } = genBody;
      genRes = await callHttp('POST', '/api/generate', retryBody, safeTimeoutMs);
    }
    latencyMs = Math.max(1, Date.now() - startedAt);
    probeOk = Boolean(genRes?.ok && genRes?.data);
    if (probeOk) {
      const speed = computeOllamaSpeedMetrics(genRes.data);
      decodeTokPerSec = Number(speed.decodeTokPerSec || 0);
      prefillTokPerSec = Number(speed.prefillTokPerSec || 0);
      if (decodeTokPerSec <= 0) {
        const evalCount = Number(genRes.data.eval_count || 0);
        if (evalCount > 0 && latencyMs > 0) {
          decodeTokPerSec = Number((evalCount / (latencyMs / 1000)).toFixed(1));
        }
      }
    } else {
      probeError = String(genRes?.error || 'preflight_probe_failed');
    }
  } catch (err) {
    latencyMs = Math.max(1, Date.now() - startedAt);
    probeError = String(err?.message || 'preflight_exception');
  }

  let totalSizeMb = 0;
  let actualVramMb = 0;
  let ramSpillPct = 0;
  try {
    const psRes = await callHttp('GET', '/api/ps', null, 1500);
    const list = Array.isArray(psRes?.data?.models) ? psRes.data.models : [];
    const entry = list.find((m) => normalizeOllamaTag(m?.name || m?.model || '') === normModel) || null;
    if (entry) {
      const rawSizeBytes = Number(entry.size || 0);
      const sizeBytes = Number.isFinite(rawSizeBytes) && rawSizeBytes > 0 ? rawSizeBytes : 0;
      const rawVramBytes = entry.size_vram == null ? sizeBytes : Number(entry.size_vram);
      const vramBytes = Number.isFinite(rawVramBytes) ? rawVramBytes : sizeBytes;
      if (sizeBytes > 0) {
        totalSizeMb = Math.round(sizeBytes / (1024 * 1024));
        actualVramMb = Math.max(0, Math.round(vramBytes / (1024 * 1024)));
        ramSpillPct = Math.max(0, Math.min(100, Math.round(((sizeBytes - Math.min(sizeBytes, Math.max(0, vramBytes))) / sizeBytes) * 100)));
      }
    }
  } catch {}

  let status = 'passed';
  if (!probeOk) {
    status = /timeout|timed?\s*out|abort/i.test(probeError) ? 'timeout' : 'probe_failed';
  } else if (decodeTokPerSec < MOE_PREFLIGHT_MIN_DECODE_TPS) {
    status = 'slow_decode';
  } else if (prefillTokPerSec < MOE_PREFLIGHT_MIN_PREFILL_TPS) {
    status = 'slow_prefill';
  }

  const passed = status === 'passed';
  let rollbackPatch = null;
  let rollbackApplied = false;
  if (!passed) {
    rollbackPatch = buildDenseRollbackPatch();
    rollbackApplied = await maybeApplyRollback(rollbackPatch);
  }

  const summaryRu = passed
    ? `Pre-flight MoE пройден: ${cleanModel} (${decodeTokPerSec} decode tok/s, ${prefillTokPerSec} prefill tok/s${totalSizeMb ? `, VRAM ${actualVramMb}/${totalSizeMb} МБ` : ''}).${guardrails.embedderCheck.warningRu ? ` ${guardrails.embedderCheck.warningRu}` : ''}`
    : status === 'slow_decode'
      ? `Pre-flight MoE отклонён: decode ${decodeTokPerSec} tok/s < ${MOE_PREFLIGHT_MIN_DECODE_TPS} tok/s. Откат на плотную пару ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`
      : status === 'slow_prefill'
        ? `Pre-flight MoE отклонён: prefill ${prefillTokPerSec} tok/s < ${MOE_PREFLIGHT_MIN_PREFILL_TPS} tok/s. Откат на плотную пару ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`
        : status === 'timeout'
          ? `Pre-flight MoE прерван по таймауту (${safeTimeoutMs} мс). Откат на плотную пару ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`
          : `Pre-flight MoE завершился ошибкой (${probeError || 'probe_failed'}). Откат на плотную пару ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`;

  const summaryEn = passed
    ? `MoE pre-flight passed: ${cleanModel} (${decodeTokPerSec} decode tok/s, ${prefillTokPerSec} prefill tok/s${totalSizeMb ? `, VRAM ${actualVramMb}/${totalSizeMb} MB` : ''}).${guardrails.embedderCheck.warningEn ? ` ${guardrails.embedderCheck.warningEn}` : ''}`
    : status === 'slow_decode'
      ? `MoE pre-flight rejected: decode ${decodeTokPerSec} tok/s < ${MOE_PREFLIGHT_MIN_DECODE_TPS} tok/s. Rolling back to dense pair ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`
      : status === 'slow_prefill'
        ? `MoE pre-flight rejected: prefill ${prefillTokPerSec} tok/s < ${MOE_PREFLIGHT_MIN_PREFILL_TPS} tok/s. Rolling back to dense pair ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`
        : status === 'timeout'
          ? `MoE pre-flight timed out (${safeTimeoutMs} ms). Rolling back to dense pair ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`
          : `MoE pre-flight failed (${probeError || 'probe_failed'}). Rolling back to dense pair ${rollbackPatch.gpuChatModel} + ${rollbackPatch.gpuEmbedModel}.`;

  const report = {
    ok: passed,
    passed,
    status,
    model: cleanModel,
    decodeTokPerSec,
    prefillTokPerSec,
    latencyMs,
    actualVramMb,
    totalSizeMb,
    ramSpillPct,
    thresholds: {
      minDecodeTokPerSec: MOE_PREFLIGHT_MIN_DECODE_TPS,
      minPrefillTokPerSec: MOE_PREFLIGHT_MIN_PREFILL_TPS,
    },
    guardrails,
    embedderCheck: guardrails.embedderCheck,
    rollbackRecommended: !passed,
    rollbackApplied,
    rollbackPatch,
    summaryRu,
    summaryEn,
    summary: isEn ? summaryEn : summaryRu,
    error: passed ? '' : (probeError || status),
    checkedAt,
  };

  persistReport(report);
  return report;
}

// --- Автоматическая установка Ollama с выбором папки ---

let activeInstallJob = {
  active: false,
  status: {
    active: false,
    pid: 0,
    phase: 'idle',
    percent: 0,
    startedAt: 0,
    updatedAt: 0,
    finishedAt: 0,
    installDir: '',
    modelsDir: '',
    installedBinary: '',
    statusText: '',
    statusTextRu: '',
    statusTextEn: '',
    error: '',
    pullTriggered: false,
    dismissed: false,
  },
};

function persistInstallStatus(statusObj, force = false) {
  const now = Date.now();
  if (!force && statusObj._lastDiskWriteAt && (now - statusObj._lastDiskWriteAt) < 350) return;
  statusObj._lastDiskWriteAt = now;
  const clean = {
    active: Boolean(statusObj.active),
    pid: Number(statusObj.pid) || 0,
    phase: String(statusObj.phase || 'idle'),
    percent: Math.max(0, Math.min(100, Number(statusObj.percent) || 0)),
    startedAt: Number(statusObj.startedAt) || 0,
    updatedAt: Number(statusObj.updatedAt) || now,
    finishedAt: Number(statusObj.finishedAt) || 0,
    installDir: String(statusObj.installDir || ''),
    modelsDir: String(statusObj.modelsDir || ''),
    installedBinary: String(statusObj.installedBinary || ''),
    statusText: String(statusObj.statusText || ''),
    statusTextRu: String(statusObj.statusTextRu || ''),
    statusTextEn: String(statusObj.statusTextEn || ''),
    error: String(statusObj.error || ''),
    pullTriggered: Boolean(statusObj.pullTriggered),
    dismissed: Boolean(statusObj.dismissed),
  };
  try {
    const cacheDir = getGpuCacheDir();
    if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });
    atomicWriteJsonSync(getOllamaInstallStatusFile(), clean, { spaces: 0 });
  } catch {}
}

export function getOllamaInstallJobStatus() {
  if (activeInstallJob.active) {
    return { ...activeInstallJob.status };
  }
  const disk = safeReadJsonSync(getOllamaInstallStatusFile(), () => null, { selfHeal: false });
  if (disk && typeof disk === 'object') {
    if (disk.active) {
      const stale = (Date.now() - Number(disk.updatedAt || 0)) > 20 * 60 * 1000 || (disk.pid && !isProcessAliveSafe(disk.pid));
      if (stale) {
        return {
          ...disk,
          active: false,
          phase: 'error',
          statusText: disk.statusText || 'Ollama setup interrupted',
          statusTextRu: disk.statusTextRu || 'Установка Ollama прервана',
          statusTextEn: disk.statusTextEn || 'Ollama setup interrupted',
          error: disk.error || 'Setup process interrupted',
        };
      }
    }
    return disk;
  }
  return { ...activeInstallJob.status };
}

export function clearOllamaInstallJobStatus() {
  if (activeInstallJob.active) return getOllamaInstallJobStatus();
  activeInstallJob.status = {
    active: false,
    pid: 0,
    phase: 'idle',
    percent: 0,
    startedAt: 0,
    updatedAt: Date.now(),
    finishedAt: 0,
    installDir: '',
    modelsDir: '',
    installedBinary: '',
    statusText: '',
    statusTextRu: '',
    statusTextEn: '',
    error: '',
    pullTriggered: false,
    dismissed: true,
  };
  persistInstallStatus(activeInstallJob.status, true);
  return getOllamaInstallJobStatus();
}

function validateAndPrepareDir(rawDir, isEn, plat = process.platform) {
  const clean = String(rawDir || '').trim();
  if (!clean) return { ok: true, dir: '' };
  if (
    clean.length > 512 ||
    /^(?:\\\\|\/\/)/.test(clean) ||
    clean.split(/[\\/]/).includes('..') ||
    /[\r\n\0<>|"?*:]/.test(clean.replace(/^[A-Za-z]:/, ''))
  ) {
    return { ok: false, error: isEn ? 'Invalid folder path' : 'Некорректный путь к папке' };
  }
  if (plat === 'win32') {
    const drv = /^([A-Za-z]):/.exec(clean);
    if (drv && !existsSync(`${drv[1]}:\\`)) {
      return { ok: false, error: isEn ? `Drive ${drv[1]}: not found` : `Диск ${drv[1]}: не найден` };
    }
  }
  const abs = resolve(clean);
  try {
    mkdirSync(abs, { recursive: true });
    return { ok: true, dir: abs };
  } catch (err) {
    return { ok: false, error: err?.message || (isEn ? 'Folder is not writable' : 'Нет прав на запись в выбранную папку') };
  }
}

export function defaultDownloadFileWithRedirects(
  urlStr,
  destPath,
  { onProgress = null, redirectsLeft = 5, timeoutMs = 180000, _initialWasHttpLoopback = null, _initialWasLoopbackHost = null } = {}
) {
  const startedAt = Date.now();
  const totalTimeoutMs = Math.max(100, Number(timeoutMs) || 180000);
  const unlinkWithRetry = (p) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (!existsSync(p)) return;
        unlinkSync(p);
        return;
      } catch (err) {
        if ((err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') && attempt < 2) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        return;
      }
    }
  };
  return new Promise((resolvePromise) => {
    const isLoopbackHost = (h = '') => {
      const low = String(h || '').toLowerCase();
      return low === '127.0.0.1' || low === 'localhost' || low === '::1' || low === '[::1]';
    };
    const isTrustedInstallerHttpsHost = (h = '') => {
      const low = String(h || '').toLowerCase();
      return (
        low === 'ollama.com' ||
        low.endsWith('.ollama.com') ||
        low === 'github.com' ||
        low.endsWith('.githubusercontent.com') ||
        low.endsWith('.cloudflarestorage.com')
      );
    };
    let parsed;
    try {
      parsed = new URL(urlStr);
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
        resolvePromise({ ok: false, error: 'Installer download requires HTTPS (or loopback HTTP)' });
        return;
      }
    } catch (err) {
      resolvePromise({ ok: false, error: err?.message || 'Invalid URL' });
      return;
    }
    const initialWasHttpLoopback = _initialWasHttpLoopback === null
      ? (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
      : Boolean(_initialWasHttpLoopback);
    const initialWasLoopbackHost = _initialWasLoopbackHost === null
      ? isLoopbackHost(parsed.hostname)
      : Boolean(_initialWasLoopbackHost);

    const mod = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let fileStream = null;
    let hardTimer = null;
    let req = null;
    let pendingSuccess = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (res?.ok) {
        resolvePromise(res);
        return;
      }
      try {
        if (req && !req.destroyed) req.destroy();
      } catch {}
      const finalizeFail = () => {
        unlinkWithRetry(destPath);
        resolvePromise(res);
      };
      if (fileStream && !fileStream.closed) {
        let done = false;
        const onceDone = () => {
          if (done) return;
          done = true;
          finalizeFail();
        };
        const closeWait = setTimeout(onceDone, 300);
        fileStream.once('close', () => {
          clearTimeout(closeWait);
          onceDone();
        });
        try { fileStream.destroy(); } catch { onceDone(); }
      } else {
        finalizeFail();
      }
    };

    hardTimer = setTimeout(() => {
      try { req?.destroy(new Error('OllamaSetup.exe download deadline exceeded')); } catch {}
      finish({ ok: false, error: 'OllamaSetup.exe download deadline exceeded' });
    }, totalTimeoutMs);

    const idleTimeoutMs = Math.min(30000, totalTimeoutMs);
    req = mod.get(parsed, { timeout: idleTimeoutMs }, (res) => {
      const code = Number(res.statusCode) || 0;
      if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && res.headers?.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          finish({ ok: false, error: 'Too many redirects while downloading OllamaSetup.exe' });
          return;
        }
        let nextParsed;
        try {
          nextParsed = new URL(res.headers.location, parsed);
        } catch (err) {
          finish({ ok: false, error: err?.message || 'Invalid redirect URL' });
          return;
        }
        const allowHttpRedirect = nextParsed.protocol === 'http:' && initialWasHttpLoopback && isLoopbackHost(nextParsed.hostname);
        const allowHttpsRedirect = nextParsed.protocol === 'https:' && (
          isTrustedInstallerHttpsHost(nextParsed.hostname) ||
          (initialWasLoopbackHost && isLoopbackHost(nextParsed.hostname))
        );
        if (!allowHttpRedirect && !allowHttpsRedirect) {
          finish({
            ok: false,
            error: nextParsed.protocol === 'http:'
              ? 'Refusing insecure redirect downgrade during installer download'
              : `Refusing redirect to untrusted installer host: ${nextParsed.hostname}`,
          });
          return;
        }
        settled = true;
        if (hardTimer) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
        try { req.setTimeout(0); } catch {}
        const remainingMs = Math.max(100, totalTimeoutMs - (Date.now() - startedAt));
        defaultDownloadFileWithRedirects(nextParsed.toString(), destPath, {
          onProgress,
          redirectsLeft: redirectsLeft - 1,
          timeoutMs: remainingMs,
          _initialWasHttpLoopback: initialWasHttpLoopback,
          _initialWasLoopbackHost: initialWasLoopbackHost,
        }).then(resolvePromise);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        finish({ ok: false, error: `HTTP ${code} from ollama.com` });
        return;
      }
      const totalBytes = Number(res.headers?.['content-length']) || 0;
      let downloaded = 0;
      fileStream = createWriteStream(destPath);
      fileStream.on('error', (err) => finish({ ok: false, error: err?.message || 'Disk write error' }));
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        if (totalBytes > 0) {
          const frac = Math.max(0, Math.min(1, downloaded / totalBytes));
          onProgress?.(frac, downloaded, totalBytes);
        }
      });
      res.on('error', (err) => finish({ ok: false, error: err?.message || 'Download stream error' }));
      res.on('close', () => {
        if (!settled && !res.complete) {
          finish({ ok: false, error: 'Download connection closed before EOF' });
        }
      });
      fileStream.on('finish', () => {
        if (!res.complete || (totalBytes > 0 && downloaded < totalBytes)) {
          finish({ ok: false, error: 'Incomplete OllamaSetup.exe download' });
          return;
        }
        pendingSuccess = { ok: true, path: destPath, bytes: downloaded };
        if (fileStream.closed) {
          finish(pendingSuccess);
        }
      });
      fileStream.on('close', () => {
        if (pendingSuccess) {
          finish(pendingSuccess);
        } else if (!settled && !res.complete) {
          finish({ ok: false, error: 'Download stream closed before completion' });
        }
      });
      res.pipe(fileStream);
    });

    req.setTimeout(idleTimeoutMs, () => {
      try { req.destroy(new Error('OllamaSetup.exe download timeout')); } catch {}
      finish({ ok: false, error: 'OllamaSetup.exe download timeout' });
    });
    req.on('error', (err) => finish({ ok: false, error: err?.message || 'Network download error' }));
  });
}

function defaultRunInstallerBinary(binPath, args = [], { timeoutMs = 10 * 60 * 1000, env = process.env } = {}) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(res);
    };
    const child = spawn(binPath, args, { detached: false, windowsHide: true, stdio: 'ignore', env });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, code: -1, error: 'Ollama installer timed out' });
    }, timeoutMs);
    child.on('error', (err) => finish({ ok: false, code: -1, error: err?.message || 'Failed to launch installer' }));
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true, code: 0 });
      else finish({ ok: false, code: Number(code), error: `Installer exited with code ${code}` });
    });
  });
}

/**
 * Downloads and installs Ollama into a chosen folder, binds OLLAMA_MODELS, starts the daemon,
 * and optionally triggers model cascade download right after installation.
 * @param {object} [opts={}]
 */
export async function startOllamaInstallJob({
  installDir = '',
  modelsDir = '',
  pullModeAfter = '',
  selectedCapMb = 4096,
  mirrorMode = 'auto',
  lang = '',
  cfgOverride = null,
  downloadFn = null,
  execInstallFn = null,
  verifyBinaryFn = null,
  ensureRunningFn = null,
  startPullFn = null,
  platform = process.platform,
  allowInTests = false,
  awaitCompletion = false,
} = {}) {
  if (activeInstallJob.active) {
    return { ...getOllamaInstallJobStatus(), alreadyRunning: true };
  }

  const cfg = cfgOverride ? loadGpuConfig(cfgOverride) : loadGpuConfig();
  const installLang = normalizeLang(lang || cfg.uiLanguage || readActiveUiLanguage(), 'en');
  const isEn = installLang === 'en';

  if (process.env.NODE_TEST_CONTEXT && !allowInTests && !downloadFn && !execInstallFn) {
    return {
      ok: false,
      active: false,
      phase: 'error',
      error: isEn ? 'Installer disabled in test mode without mocks' : 'Установщик отключён в тестовой среде без моков',
    };
  }

  const dirCheckInstall = validateAndPrepareDir(installDir || cfg.gpuOllamaDir || '', isEn, platform);
  if (!dirCheckInstall.ok) {
    return { ok: false, active: false, phase: 'error', error: dirCheckInstall.error };
  }
  const cleanInstallDir = dirCheckInstall.dir;
  const derivedModels = String(modelsDir || '').trim() || (cleanInstallDir ? join(cleanInstallDir, 'models') : String(cfg.gpuModelsDir || '').trim());
  const dirCheckModels = validateAndPrepareDir(derivedModels, isEn, platform);
  if (!dirCheckModels.ok) {
    return { ok: false, active: false, phase: 'error', error: dirCheckModels.error };
  }
  const cleanModelsDir = dirCheckModels.dir;

  const setStatus = (patch, force = false) => {
    Object.assign(activeInstallJob.status, patch, { updatedAt: Date.now() });
    persistInstallStatus(activeInstallJob.status, force);
  };

  const now = Date.now();
  activeInstallJob.active = true;
  activeInstallJob.status = {
    active: true,
    pid: process.pid,
    phase: 'preparing',
    percent: 4,
    startedAt: now,
    updatedAt: now,
    finishedAt: 0,
    installDir: cleanInstallDir,
    modelsDir: cleanModelsDir,
    installedBinary: '',
    statusText: isEn ? 'Preparing Ollama setup...' : 'Подготовка установки Ollama...',
    statusTextRu: 'Подготовка установки Ollama...',
    statusTextEn: 'Preparing Ollama setup...',
    error: '',
    pullTriggered: false,
    dismissed: false,
  };
  persistInstallStatus(activeInstallJob.status, true);

  const runInstall = async () => {
    let tempInstaller = '';
    try {
      const updatedCfg = {
        ...cfg,
        gpuEnabled: true,
        gpuAutoStart: true,
        gpuOllamaDir: cleanInstallDir,
        gpuModelsDir: cleanModelsDir || cfg.gpuModelsDir,
      };
      const checkBin = () => (
        typeof verifyBinaryFn === 'function'
          ? verifyBinaryFn(cleanInstallDir)
          : findOllamaBinary(true, updatedCfg)
      );

      let binPath = checkBin();
      const isInsideInstallDir = (candidateBin, targetDir) => {
        if (!candidateBin || !targetDir) return false;
        const absTarget = resolve(candidateBin);
        const absBase = resolve(targetDir);
        const rel = relative(
          process.platform === 'win32' ? absBase.toLowerCase() : absBase,
          process.platform === 'win32' ? absTarget.toLowerCase() : absTarget
        );
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
      };
      const customTargetMissing = Boolean(
        cleanInstallDir &&
        (!binPath || !isInsideInstallDir(binPath, cleanInstallDir))
      );

      if (!binPath || customTargetMissing) {
        if (platform !== 'win32' && !downloadFn && !execInstallFn) {
          if (platform === 'darwin') {
            setStatus({
              phase: 'installing',
              percent: 45,
              statusText: isEn ? 'Installing Ollama via Homebrew...' : 'Установка Ollama через Homebrew...',
              statusTextRu: 'Установка Ollama через Homebrew...',
              statusTextEn: 'Installing Ollama via Homebrew...',
            }, true);
            const brewRes = await defaultRunInstallerBinary('brew', ['install', 'ollama'], { timeoutMs: 8 * 60 * 1000 });
            if (!brewRes.ok) {
              throw new Error(isEn ? 'Install Ollama from https://ollama.com/download (brew install ollama failed)' : 'Установите Ollama с https://ollama.com/download (brew не сработал)');
            }
            binPath = checkBin();
          } else {
            throw new Error(isEn ? 'On Linux install Ollama from https://ollama.com/download' : 'Для Linux установите Ollama с https://ollama.com/download');
          }
        } else {
          tempInstaller = join(os.tmpdir(), `OllamaSetup-tunnel-${Date.now()}.exe`);
          setStatus({
            phase: 'downloading',
            percent: 8,
            statusText: isEn ? 'Downloading OllamaSetup.exe from ollama.com...' : 'Скачивание OllamaSetup.exe с ollama.com...',
            statusTextRu: 'Скачивание OllamaSetup.exe с ollama.com...',
            statusTextEn: 'Downloading OllamaSetup.exe from ollama.com...',
          }, true);
          const dlRes = typeof downloadFn === 'function'
            ? await downloadFn(OLLAMA_INSTALLER_WIN_URL, tempInstaller, {
                onProgress: (frac) => {
                  const pct = 8 + Math.round(frac * 52);
                  setStatus({
                    phase: 'downloading',
                    percent: pct,
                    statusText: isEn ? `Downloading OllamaSetup.exe (${pct}%)...` : `Скачивание OllamaSetup.exe (${pct}%)...`,
                    statusTextRu: `Скачивание OllamaSetup.exe (${pct}%)...`,
                    statusTextEn: `Downloading OllamaSetup.exe (${pct}%)...`,
                  });
                },
              })
            : await defaultDownloadFileWithRedirects(OLLAMA_INSTALLER_WIN_URL, tempInstaller, {
                onProgress: (frac) => {
                  const pct = 8 + Math.round(frac * 52);
                  setStatus({
                    phase: 'downloading',
                    percent: pct,
                    statusText: isEn ? `Downloading OllamaSetup.exe (${pct}%)...` : `Скачивание OllamaSetup.exe (${pct}%)...`,
                    statusTextRu: `Скачивание OllamaSetup.exe (${pct}%)...`,
                    statusTextEn: `Downloading OllamaSetup.exe (${pct}%)...`,
                  });
                },
              });
          if (!dlRes?.ok) {
            throw new Error(dlRes?.error || (isEn ? 'Failed to download OllamaSetup.exe' : 'Не удалось скачать OllamaSetup.exe'));
          }

          setStatus({
            phase: 'installing',
            percent: 65,
            statusText: cleanInstallDir
              ? (isEn ? `Installing Ollama into ${cleanInstallDir}...` : `Установка Ollama в ${cleanInstallDir}...`)
              : (isEn ? 'Installing Ollama...' : 'Установка Ollama...'),
            statusTextRu: cleanInstallDir ? `Установка Ollama в ${cleanInstallDir}...` : 'Установка Ollama...',
            statusTextEn: cleanInstallDir ? `Installing Ollama into ${cleanInstallDir}...` : 'Installing Ollama...',
          }, true);
          const instArgs = ['/VERYSILENT', '/NORESTART'];
          if (cleanInstallDir) instArgs.push(`/DIR=${cleanInstallDir}`);
          const instEnv = { ...process.env };
          if (cleanModelsDir) instEnv.OLLAMA_MODELS = cleanModelsDir;
          const instRes = typeof execInstallFn === 'function'
            ? await execInstallFn(dlRes.path || tempInstaller, instArgs, { installDir: cleanInstallDir, modelsDir: cleanModelsDir, env: instEnv })
            : await defaultRunInstallerBinary(dlRes.path || tempInstaller, instArgs, { env: instEnv });
          if (!instRes?.ok) {
            throw new Error(instRes?.error || (isEn ? 'Ollama installer failed' : 'Ошибка установщика Ollama'));
          }

          if (cleanModelsDir && platform === 'win32' && !execInstallFn && !process.env.NODE_TEST_CONTEXT) {
            process.env.OLLAMA_MODELS = cleanModelsDir;
            try {
              execFileSync('setx', ['OLLAMA_MODELS', cleanModelsDir], { windowsHide: true, timeout: 4000, stdio: 'ignore' });
            } catch {}
          }
          gpuRuntime.ollamaBinCache = { ts: 0, path: null };
          binPath = checkBin() || (!verifyBinaryFn ? findOllamaBinary(true) : '');
        }
      }

      if (!binPath) {
        throw new Error(isEn ? 'Ollama binary was not found after installation' : 'Исполняемый файл Ollama не найден после установки');
      }

      setStatus({
        phase: 'starting',
        percent: 90,
        installedBinary: binPath,
        statusText: isEn ? 'Starting local Ollama service...' : 'Запуск локального сервиса Ollama...',
        statusTextRu: 'Запуск локального сервиса Ollama...',
        statusTextEn: 'Starting local Ollama service...',
      }, true);

      const starter = typeof ensureRunningFn === 'function' ? ensureRunningFn : ensureOllamaRunning;
      const runRes = await starter(updatedCfg);
      if (runRes && runRes.ok === false && runRes.error) {
        throw new Error(runRes.error);
      }

      let pullTriggered = false;
      if (pullModeAfter === 'cascade' || pullModeAfter === 'active_only') {
        const puller = typeof startPullFn === 'function' ? startPullFn : startGpuCascadePull;
        await puller({
          mode: pullModeAfter,
          selectedCapMb: Number(selectedCapMb || updatedCfg.gpuMaxVramMb || 4096),
          mirrorMode,
          lang: installLang,
          cfgOverride: updatedCfg,
        });
        pullTriggered = true;
      }

      setStatus({
        active: false,
        phase: 'done',
        percent: 100,
        finishedAt: Date.now(),
        installedBinary: binPath,
        pullTriggered,
        error: '',
        statusText: pullTriggered
          ? (isEn ? 'Ollama installed ✓ Downloading models...' : 'Ollama установлена ✓ Запускаем загрузку моделей...')
          : (isEn ? 'Ollama installed and running ✓' : 'Ollama установлена и запущена ✓'),
        statusTextRu: pullTriggered ? 'Ollama установлена ✓ Запускаем загрузку моделей...' : 'Ollama установлена и запущена ✓',
        statusTextEn: pullTriggered ? 'Ollama installed ✓ Downloading models...' : 'Ollama installed and running ✓',
      }, true);
    } catch (err) {
      const msg = formatCompactPullError(err?.message || (isEn ? 'Ollama installation failed' : 'Ошибка установки Ollama'), 260);
      setStatus({
        active: false,
        phase: 'error',
        finishedAt: Date.now(),
        error: msg,
        statusText: isEn ? `Install error: ${msg}` : `Ошибка установки: ${msg}`,
        statusTextRu: `Ошибка установки: ${msg}`,
        statusTextEn: `Install error: ${msg}`,
      }, true);
    } finally {
      activeInstallJob.active = false;
      if (tempInstaller) {
        try { if (existsSync(tempInstaller)) unlinkSync(tempInstaller); } catch {}
      }
    }
  };

  const p = runInstall().catch(() => {});
  if (awaitCompletion) {
    await p;
  }
  return { ok: !activeInstallJob.status.error, ...getOllamaInstallJobStatus() };
}
