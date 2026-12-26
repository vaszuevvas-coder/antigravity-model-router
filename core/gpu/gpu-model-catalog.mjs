/**
 * @file gpu-model-catalog.mjs
 * @description Data-driven local Ollama model catalog loader, strict remote refresh validator,
 * passive local Ollama manifest scanner, and constraint-based optimal pair solver.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTunnelCacheDir } from '../cache-dir.mjs';
import { atomicWriteJsonSync, safeReadJsonSync } from '../safe-json.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(__dirname, '..', '..');

export const DEFAULT_CATALOG_REMOTE_URL =
  'https://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json';
export const CATALOG_CACHE_FILENAME = 'models-catalog-cache.json';
export const CATALOG_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CATALOG_REMOTE_TIMEOUT_MS = 1800;
export const MAX_CATALOG_BYTES = 256 * 1024;
const MAX_CATALOG_REDIRECTS = 3;
const CATALOG_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const ALLOWED_CATALOG_HOSTS = new Set([
  'raw.githubusercontent.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const SAFE_OLLAMA_TAG_RE = /^[a-z0-9][a-z0-9._:/-]{1,95}$/i;
const SAFE_HF_TAG_RE = /^hf\.co\/[a-z0-9._-]+\/[a-z0-9._-]+(?::[a-z0-9._-]+)?$/i;
const VALID_BACKENDS = new Set(['cuda', 'metal', 'rocm_or_vulkan', 'vulkan', 'cpu']);

const EMERGENCY_FALLBACK_CATALOG = Object.freeze({
  version: 1,
  updatedAt: '2026-12-01T00:00:00Z',
  source: 'fallback',
  chatModels: [
    {
      tag: 'gemma4:12b',
      family: 'gemma4',
      role: 'chat',
      minCapMb: 12288,
      estVramMb: 8900,
      kvHeadroomMb: 1200,
      approxDiskGb: 8.0,
      contextTokens: 16384,
      hfTag: '',
      qualityScore: 95,
      supportsThinking: true,
      vision: true,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Gemma 4 12B',
      labelEn: 'Gemma 4 12B',
    },
    {
      tag: 'qwen3.5:9b',
      family: 'qwen3.5',
      role: 'chat',
      minCapMb: 10240,
      estVramMb: 5600,
      kvHeadroomMb: 600,
      approxDiskGb: 5.5,
      contextTokens: 16384,
      hfTag: 'hf.co/Qwen/Qwen3.5-9B-GGUF:Q4_K_M',
      qualityScore: 88,
      supportsThinking: true,
      vision: true,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 3.5 9B',
      labelEn: 'Qwen 3.5 9B',
    },
    {
      tag: 'qwen3:4b',
      family: 'qwen3',
      role: 'chat',
      minCapMb: 4096,
      estVramMb: 3050,
      kvHeadroomMb: 0,
      approxDiskGb: 2.5,
      contextTokens: 8192,
      hfTag: 'hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M',
      qualityScore: 76,
      supportsThinking: true,
      vision: false,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 3 4B',
      labelEn: 'Qwen 3 4B',
    },
    {
      tag: 'qwen2.5-coder:3b',
      family: 'qwen2.5-coder',
      role: 'chat',
      minCapMb: 3072,
      estVramMb: 2400,
      kvHeadroomMb: 0,
      approxDiskGb: 1.9,
      contextTokens: 8192,
      hfTag: 'hf.co/Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:Q4_K_M',
      qualityScore: 68,
      supportsThinking: false,
      vision: false,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 2.5 Coder 3B',
      labelEn: 'Qwen 2.5 Coder 3B',
    },
    {
      tag: 'qwen3:1.7b',
      family: 'qwen3',
      role: 'chat',
      minCapMb: 2048,
      estVramMb: 1850,
      kvHeadroomMb: 0,
      approxDiskGb: 1.4,
      contextTokens: 4096,
      hfTag: 'hf.co/Qwen/Qwen3-1.7B-GGUF:Q4_K_M',
      qualityScore: 55,
      supportsThinking: true,
      vision: false,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 3 1.7B',
      labelEn: 'Qwen 3 1.7B',
    },
    {
      tag: 'gemma4:26b',
      family: 'gemma4',
      role: 'chat',
      minCapMb: 14336,
      estVramMb: 12288,
      kvHeadroomMb: 1024,
      approxDiskGb: 18.0,
      contextTokens: 16384,
      hfTag: '',
      qualityScore: 98,
      supportsThinking: true,
      vision: true,
      optInOnly: true,
      architecture: 'moe',
      recommendedEmbedTag: 'qwen3-embedding:0.6b',
      minFreeRamMb: 24000,
      minFreeDiskGb: 20,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Gemma 4 26B A4B (Opt-In MoE)',
      labelEn: 'Gemma 4 26B A4B (Opt-In MoE)',
    },
    {
      tag: 'qwen3.5:35b-a3b',
      family: 'qwen3.5',
      role: 'chat',
      minCapMb: 14336,
      estVramMb: 12288,
      kvHeadroomMb: 1024,
      approxDiskGb: 21.0,
      contextTokens: 16384,
      hfTag: '',
      qualityScore: 97,
      supportsThinking: true,
      vision: false,
      optInOnly: true,
      architecture: 'moe',
      recommendedEmbedTag: 'qwen3-embedding:0.6b',
      minFreeRamMb: 24000,
      minFreeDiskGb: 20,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 3.5 35B-A3B (Opt-In MoE)',
      labelEn: 'Qwen 3.5 35B-A3B (Opt-In MoE)',
    },
  ],
  embedModels: [
    {
      tag: 'qwen3-embedding:8b',
      family: 'qwen3-embedding',
      role: 'embed',
      minCapMb: 20480,
      estVramMb: 5650,
      kvHeadroomMb: 0,
      approxDiskGb: 4.7,
      mrlDim: 512,
      hfTag: 'hf.co/Qwen/Qwen3-Embedding-8B-GGUF:Q4_K_M',
      qualityScore: 94,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 3 Embedding 8B',
      labelEn: 'Qwen 3 Embedding 8B',
    },
    {
      tag: 'qwen3-embedding:4b',
      family: 'qwen3-embedding',
      role: 'embed',
      minCapMb: 8192,
      estVramMb: 3150,
      kvHeadroomMb: 0,
      approxDiskGb: 2.5,
      mrlDim: 512,
      hfTag: 'hf.co/Qwen/Qwen3-Embedding-4B-GGUF:Q4_K_M',
      qualityScore: 86,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 3 Embedding 4B',
      labelEn: 'Qwen 3 Embedding 4B',
    },
    {
      tag: 'qwen3-embedding:0.6b',
      family: 'qwen3-embedding',
      role: 'embed',
      minCapMb: 2048,
      estVramMb: 950,
      kvHeadroomMb: 0,
      approxDiskGb: 0.64,
      mrlDim: 512,
      hfTag: 'hf.co/Qwen/Qwen3-Embedding-0.6B-GGUF:Q8_0',
      qualityScore: 70,
      backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
      labelRu: 'Qwen 3 Embedding 0.6B',
      labelEn: 'Qwen 3 Embedding 0.6B',
    },
  ],
});

let memoryCatalogCache = { key: '', ts: 0, catalog: null };
const MEMORY_CATALOG_TTL_MS = 15_000;

export function clearModelCatalogMemoryCache() {
  memoryCatalogCache = { key: '', ts: 0, catalog: null };
}

export function normalizeCatalogTag(name = '') {
  const clean = String(name || '').trim().toLowerCase();
  if (!clean) return '';
  return clean.includes(':') ? clean : `${clean}:latest`;
}

export function isAllowedCatalogUrl(rawUrl = '') {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = String(u.hostname || '').toLowerCase();
    return ALLOWED_CATALOG_HOSTS.has(host);
  } catch {
    return false;
  }
}

function clampFinite(val, min, max, fallback) {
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
  return Math.max(min, Math.min(max, n));
}

function sanitizeCatalogEntry(raw, expectedRole) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const tag = String(raw.tag || '').trim();
  if (!tag || !SAFE_OLLAMA_TAG_RE.test(tag) || tag.includes('..') || /\s/.test(tag)) {
    return null;
  }
  const role = raw.role === 'embed' ? 'embed' : (raw.role === 'chat' ? 'chat' : expectedRole);
  if (role !== expectedRole) return null;

  const rawHfTag = String(raw.hfTag || '').trim();
  if (rawHfTag && !SAFE_HF_TAG_RE.test(rawHfTag)) {
    return null;
  }

  const rawEstVram = clampFinite(raw.estVramMb, -Infinity, Infinity, NaN);
  if (!Number.isFinite(rawEstVram) || rawEstVram < 256) return null;
  const estVramMb = Math.round(Math.min(48000, rawEstVram));

  const minCapMb = Math.round(clampFinite(raw.minCapMb, 2048, 65536, Math.max(2048, estVramMb)));
  const kvHeadroomMb = Math.round(clampFinite(raw.kvHeadroomMb, 0, 8192, 0));
  const approxDiskGb = Number(clampFinite(raw.approxDiskGb, 0.1, 64, Number((estVramMb / 1024).toFixed(2))).toFixed(2));
  const qualityScore = Math.round(clampFinite(raw.qualityScore, 1, 100, 50));
  const contextTokens = role === 'chat'
    ? Math.round(clampFinite(raw.contextTokens, 2048, 131072, 8192))
    : undefined;
  const mrlDim = role === 'embed'
    ? Math.round(clampFinite(raw.mrlDim, 128, 4096, 512))
    : undefined;
  const rawBackends = Array.isArray(raw.backends) ? raw.backends : ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'];
  const backends = rawBackends
    .map((b) => String(b || '').trim().toLowerCase())
    .filter((b) => VALID_BACKENDS.has(b));
  const family = String(raw.family || tag.split(':')[0] || '').trim().slice(0, 48);
  const optInOnly = raw.optInOnly === true;
  const rawArch = String(raw.architecture || '').trim().toLowerCase();
  const architecture = rawArch === 'moe' ? 'moe' : '';
  const rawRecEmbed = String(raw.recommendedEmbedTag || '').trim();
  const recommendedEmbedTag =
    rawRecEmbed && SAFE_OLLAMA_TAG_RE.test(rawRecEmbed) && !rawRecEmbed.includes('..') && !/\s/.test(rawRecEmbed)
      ? rawRecEmbed
      : '';
  const rawMinFreeRam = clampFinite(raw.minFreeRamMb, -Infinity, Infinity, 0);
  const minFreeRamMb = rawMinFreeRam > 0 ? Math.round(clampFinite(rawMinFreeRam, 1024, 524288, 0)) : 0;
  const rawMinFreeDisk = clampFinite(raw.minFreeDiskGb, -Infinity, Infinity, 0);
  const minFreeDiskGb = rawMinFreeDisk > 0 ? Math.round(clampFinite(rawMinFreeDisk, 1, 1024, 0)) : 0;

  return {
    tag,
    family,
    role,
    minCapMb,
    estVramMb,
    kvHeadroomMb,
    approxDiskGb,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(mrlDim !== undefined ? { mrlDim } : {}),
    hfTag: rawHfTag,
    qualityScore,
    ...(role === 'chat' ? { supportsThinking: Boolean(raw.supportsThinking), vision: Boolean(raw.vision) } : {}),
    ...(optInOnly ? { optInOnly: true } : {}),
    ...(architecture ? { architecture } : {}),
    ...(recommendedEmbedTag ? { recommendedEmbedTag } : {}),
    ...(minFreeRamMb > 0 ? { minFreeRamMb } : {}),
    ...(minFreeDiskGb > 0 ? { minFreeDiskGb } : {}),
    backends: backends.length > 0 ? backends : ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
    labelRu: String(raw.labelRu || tag).trim().slice(0, 120),
    labelEn: String(raw.labelEn || tag).trim().slice(0, 120),
  };
}

/**
 * Validates and normalizes an untrusted model catalog object (bundled, cached, or remote).
 * Rejects malformed schemas, shell metacharacters, invalid HF URLs, or empty role arrays.
 * @param {unknown} raw
 * @param {string} [sourceOverride='']
 */
export function validateModelCatalog(raw, sourceOverride = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'catalog_not_object' };
  }
  const version = Number(raw.version);
  if (!Number.isInteger(version) || version < 1 || version > 5) {
    return { ok: false, error: 'unsupported_catalog_version' };
  }
  if (!Array.isArray(raw.chatModels) || !Array.isArray(raw.embedModels)) {
    return { ok: false, error: 'missing_model_arrays' };
  }
  if (raw.chatModels.length === 0 || raw.embedModels.length === 0) {
    return { ok: false, error: 'empty_model_arrays' };
  }
  if (raw.chatModels.length > 64 || raw.embedModels.length > 32) {
    return { ok: false, error: 'catalog_too_large' };
  }

  const chatModels = [];
  const seenChat = new Set();
  for (const item of raw.chatModels) {
    const clean = sanitizeCatalogEntry(item, 'chat');
    if (!clean) return { ok: false, error: `invalid_chat_entry:${String(item?.tag || '')}` };
    const norm = normalizeCatalogTag(clean.tag);
    if (seenChat.has(norm)) continue;
    seenChat.add(norm);
    chatModels.push(clean);
  }

  const embedModels = [];
  const seenEmbed = new Set();
  for (const item of raw.embedModels) {
    const clean = sanitizeCatalogEntry(item, 'embed');
    if (!clean) return { ok: false, error: `invalid_embed_entry:${String(item?.tag || '')}` };
    const norm = normalizeCatalogTag(clean.tag);
    if (seenEmbed.has(norm)) continue;
    seenEmbed.add(norm);
    embedModels.push(clean);
  }

  if (chatModels.length === 0 || embedModels.length === 0) {
    return { ok: false, error: 'no_valid_entries' };
  }

  const updatedAtRaw = String(raw.updatedAt || '').trim();
  const updatedAt = updatedAtRaw && Number.isFinite(Date.parse(updatedAtRaw))
    ? new Date(Date.parse(updatedAtRaw)).toISOString()
    : new Date(0).toISOString();

  return {
    ok: true,
    catalog: {
      version,
      updatedAt,
      source: sourceOverride || String(raw.source || 'bundled').trim() || 'bundled',
      chatModels,
      embedModels,
    },
  };
}

function resolveCatalogCachePath(pluginRoot = DEFAULT_PLUGIN_ROOT, cacheDir = '') {
  const dir = cacheDir ? resolve(String(cacheDir)) : resolveTunnelCacheDir(pluginRoot);
  return join(dir, CATALOG_CACHE_FILENAME);
}

export function loadBundledModelCatalog(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  const root = pluginRoot ? resolve(String(pluginRoot)) : DEFAULT_PLUGIN_ROOT;
  const bundledPath = join(root, 'models-catalog.json');
  if (existsSync(bundledPath)) {
    const parsed = safeReadJsonSync(bundledPath, () => null, { selfHeal: false });
    const checked = validateModelCatalog(parsed, 'bundled');
    if (checked.ok) return checked.catalog;
  }
  const fallbackPath = join(DEFAULT_PLUGIN_ROOT, 'models-catalog.json');
  if (fallbackPath !== bundledPath && existsSync(fallbackPath)) {
    const parsed = safeReadJsonSync(fallbackPath, () => null, { selfHeal: false });
    const checked = validateModelCatalog(parsed, 'bundled');
    if (checked.ok) return checked.catalog;
  }
  return EMERGENCY_FALLBACK_CATALOG;
}

/**
 * Loads the effective catalog synchronously: uses a valid remote cache if it is at least as fresh
 * as the bundled catalog, otherwise falls back cleanly to bundled models-catalog.json.
 */
export function loadEffectiveModelCatalog(rawOptions = {}) {
  const { pluginRoot = DEFAULT_PLUGIN_ROOT, cacheDir = '', bypassMemoryCache = false } =
    rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
  const root = pluginRoot ? resolve(String(pluginRoot)) : DEFAULT_PLUGIN_ROOT;
  const cachePath = resolveCatalogCachePath(root, cacheDir);
  const cacheKey = `${root}::${cachePath}`;
  const now = Date.now();
  if (!bypassMemoryCache && memoryCatalogCache.catalog && memoryCatalogCache.key === cacheKey && (now - memoryCatalogCache.ts) < MEMORY_CATALOG_TTL_MS) {
    return memoryCatalogCache.catalog;
  }

  const bundled = loadBundledModelCatalog(root);
  let effective = bundled;
  if (existsSync(cachePath)) {
    const cachedRaw = safeReadJsonSync(cachePath, () => null, { selfHeal: false });
    const payload = cachedRaw?.catalog || cachedRaw;
    const checked = validateModelCatalog(payload, 'remote_cache');
    if (checked.ok) {
      const bundledTs = Date.parse(bundled.updatedAt) || 0;
      const cachedTs = Date.parse(checked.catalog.updatedAt) || 0;
      if (cachedTs >= bundledTs) {
        effective = {
          ...checked.catalog,
          fetchedAt: typeof cachedRaw?.fetchedAt === 'string' ? cachedRaw.fetchedAt : '',
        };
      }
    }
  }

  memoryCatalogCache = { key: cacheKey, ts: now, catalog: effective };
  return effective;
}

export function getModelCatalogMeta(rawOpts = {}) {
  const opts = rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts) ? rawOpts : {};
  const catalog = loadEffectiveModelCatalog(opts);
  const root = opts.pluginRoot ? resolve(String(opts.pluginRoot)) : DEFAULT_PLUGIN_ROOT;
  const cachePath = resolveCatalogCachePath(root, opts.cacheDir || '');
  let fetchedAt = catalog.fetchedAt || '';
  if (!fetchedAt && existsSync(cachePath)) {
    const raw = safeReadJsonSync(cachePath, () => null, { selfHeal: false });
    if (typeof raw?.fetchedAt === 'string') fetchedAt = raw.fetchedAt;
  }
  const fetchedMs = fetchedAt ? (Date.parse(fetchedAt) || 0) : 0;
  const stale = !fetchedMs || (Date.now() - fetchedMs) > CATALOG_REFRESH_TTL_MS;
  const updatedMs = catalog.updatedAt ? (Date.parse(catalog.updatedAt) || 0) : 0;
  const ageDays = updatedMs > 0 ? Math.max(0, Math.floor((Date.now() - updatedMs) / (24 * 60 * 60 * 1000))) : 0;
  const toUiSummary = (m) => ({
    tag: m.tag,
    role: m.role,
    minCapMb: m.minCapMb,
    estVramMb: m.estVramMb,
    approxDiskGb: m.approxDiskGb,
    qualityScore: m.qualityScore,
    hasHfMirror: Boolean(m.hfTag),
    ...(m.optInOnly ? { optInOnly: true } : {}),
    ...(m.architecture ? { architecture: m.architecture } : {}),
    labelRu: m.labelRu || m.tag,
    labelEn: m.labelEn || m.tag,
  });
  return {
    version: catalog.version,
    source: catalog.source || 'bundled',
    updatedAt: catalog.updatedAt,
    fetchedAt: fetchedAt || '',
    stale,
    ageDays,
    chatCount: catalog.chatModels.length,
    embedCount: catalog.embedModels.length,
    modelCount: catalog.chatModels.length + catalog.embedModels.length,
    chatModels: catalog.chatModels.map(toUiSummary),
    embedModels: catalog.embedModels.map(toUiSummary),
  };
}

export function fetchCatalogJsonWithRedirects(urlStr, opts = {}) {
  const {
    timeoutMs = CATALOG_REMOTE_TIMEOUT_MS,
    maxRedirects = MAX_CATALOG_REDIRECTS,
    requestImpl = https.request,
    _redirectDepth = 0,
    _deadlineMs = 0,
  } = opts && typeof opts === 'object' ? opts : {};

  return new Promise((resolvePromise) => {
    if (!isAllowedCatalogUrl(urlStr)) {
      return resolvePromise({
        ok: false,
        error: _redirectDepth > 0 ? 'disallowed_catalog_redirect' : 'disallowed_catalog_url',
      });
    }
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolvePromise({ ok: false, error: 'invalid_url' });
    }
    const baseTimeout = Math.max(200, Math.min(10_000, Number(timeoutMs) || CATALOG_REMOTE_TIMEOUT_MS));
    const deadlineMs = _deadlineMs > 0 ? _deadlineMs : (Date.now() + baseTimeout);
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      return resolvePromise({ ok: false, error: 'timeout' });
    }
    const safeTimeout = Math.max(50, remainingMs);
    let done = false;
    let req = null;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolvePromise(v);
    };
    timer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finish({ ok: false, error: 'timeout' });
    }, safeTimeout);
    if (typeof timer.unref === 'function') timer.unref();

    req = requestImpl(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port) || 443,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'antigravity-model-router-catalog/1',
        },
        timeout: safeTimeout,
      },
      (res) => {
        res.on('error', (err) => finish({ ok: false, error: err?.code || err?.message || 'stream_error' }));
        res.on('close', () => {
          if (!done && !res.complete) {
            finish({ ok: false, error: 'aborted' });
          }
        });
        const statusCode = Number(res.statusCode || 0);
        if (CATALOG_REDIRECT_STATUSES.has(statusCode)) {
          const rawLoc = typeof res.headers?.location === 'string' ? res.headers.location.trim() : '';
          res.resume();
          if (!rawLoc) {
            return finish({ ok: false, error: `http_${statusCode}` });
          }
          if (_redirectDepth >= Math.max(0, Number(maxRedirects) || 0)) {
            return finish({ ok: false, error: 'too_many_redirects' });
          }
          let nextUrl = '';
          try {
            nextUrl = new URL(rawLoc, parsed).toString();
          } catch {
            return finish({ ok: false, error: 'invalid_redirect_url' });
          }
          if (!isAllowedCatalogUrl(nextUrl)) {
            return finish({ ok: false, error: 'disallowed_catalog_redirect' });
          }
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          done = true;
          fetchCatalogJsonWithRedirects(nextUrl, {
            timeoutMs: baseTimeout,
            maxRedirects,
            requestImpl,
            _redirectDepth: _redirectDepth + 1,
            _deadlineMs: deadlineMs,
          }).then(resolvePromise);
          return;
        }
        if (statusCode !== 200) {
          res.resume();
          return finish({ ok: false, error: `http_${statusCode}` });
        }
        let body = '';
        let bytes = 0;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (done) return;
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > MAX_CATALOG_BYTES) {
            try { res.destroy(); } catch {}
            try { req.destroy(); } catch {}
            return finish({ ok: false, error: 'catalog_payload_too_large' });
          }
          body += chunk;
        });
        res.on('end', () => {
          if (done) return;
          try {
            const data = JSON.parse(body);
            finish({ ok: true, data });
          } catch {
            finish({ ok: false, error: 'invalid_json' });
          }
        });
      }
    );
    req.on('error', (err) => finish({ ok: false, error: err?.code || err?.message || 'network_error' }));
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish({ ok: false, error: 'timeout' });
    });
    req.end();
  });
}

function defaultFetchHttpsJson(urlStr, timeoutMs = CATALOG_REMOTE_TIMEOUT_MS) {
  return fetchCatalogJsonWithRedirects(urlStr, { timeoutMs });
}

/**
 * Fetches fresh models-catalog.json from GitHub raw URL (TTL 7 days, strict schema validation,
 * offline fallback to cached/bundled catalog).
 */
export async function refreshModelCatalogFromRemote(rawOptions = {}) {
  const {
    pluginRoot = DEFAULT_PLUGIN_ROOT,
    cacheDir = '',
    remoteUrl = '',
    force = false,
    timeoutMs = CATALOG_REMOTE_TIMEOUT_MS,
    fetchFn = null,
    allowInTests = false,
  } = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
  const root = pluginRoot ? resolve(String(pluginRoot)) : DEFAULT_PLUGIN_ROOT;
  const cachePath = resolveCatalogCachePath(root, cacheDir);
  const current = loadEffectiveModelCatalog({ pluginRoot: root, cacheDir, bypassMemoryCache: true });

  const isTestCtx = Boolean(process.env.NODE_TEST_CONTEXT);
  const disableNetwork = process.env.TUNNEL_DISABLE_UPDATE_CHECK === '1';
  if (!fetchFn && (disableNetwork || (isTestCtx && !allowInTests))) {
    return {
      ok: true,
      refreshed: false,
      changed: false,
      skippedReason: disableNetwork ? 'update_check_disabled' : 'test_context',
      catalog: current,
      meta: getModelCatalogMeta({ pluginRoot: root, cacheDir }),
    };
  }

  if (!force && existsSync(cachePath)) {
    const existing = safeReadJsonSync(cachePath, () => null, { selfHeal: false });
    const fetchedMs = existing?.fetchedAt ? (Date.parse(existing.fetchedAt) || 0) : 0;
    if (fetchedMs > 0 && (Date.now() - fetchedMs) < CATALOG_REFRESH_TTL_MS) {
      return {
        ok: true,
        refreshed: false,
        changed: false,
        skippedReason: 'cache_fresh',
        catalog: current,
        meta: getModelCatalogMeta({ pluginRoot: root, cacheDir }),
      };
    }
  }

  const targetUrl = String(remoteUrl || process.env.TUNNEL_MODELS_CATALOG_URL || DEFAULT_CATALOG_REMOTE_URL).trim();
  if (!fetchFn && !isAllowedCatalogUrl(targetUrl)) {
    return {
      ok: false,
      refreshed: false,
      changed: false,
      error: 'disallowed_catalog_url',
      catalog: current,
      meta: getModelCatalogMeta({ pluginRoot: root, cacheDir }),
    };
  }

  const res = fetchFn
    ? await Promise.resolve(fetchFn(targetUrl, { timeoutMs })).catch((e) => ({ ok: false, error: e?.message || 'fetch_error' }))
    : await defaultFetchHttpsJson(targetUrl, timeoutMs);

  if (!res || !res.ok || !res.data) {
    return {
      ok: false,
      refreshed: false,
      changed: false,
      error: res?.error || 'fetch_failed',
      catalog: current,
      meta: getModelCatalogMeta({ pluginRoot: root, cacheDir }),
    };
  }

  const checked = validateModelCatalog(res.data, 'remote');
  if (!checked.ok) {
    return {
      ok: false,
      refreshed: false,
      changed: false,
      error: checked.error || 'invalid_remote_catalog',
      catalog: current,
      meta: getModelCatalogMeta({ pluginRoot: root, cacheDir }),
    };
  }

  const fetchedAt = new Date().toISOString();
  const prevSig = JSON.stringify({
    updatedAt: current.updatedAt,
    chat: current.chatModels.map((m) => m.tag),
    embed: current.embedModels.map((m) => m.tag),
  });

  try {
    const dir = dirname(cachePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    atomicWriteJsonSync(cachePath, {
      fetchedAt,
      remoteUrl: targetUrl,
      catalog: checked.catalog,
    }, { spaces: 2 });
  } catch {
    return {
      ok: false,
      refreshed: false,
      changed: false,
      error: 'cache_write_failed',
      catalog: current,
      meta: getModelCatalogMeta({ pluginRoot: root, cacheDir }),
    };
  }

  clearModelCatalogMemoryCache();
  const effective = loadEffectiveModelCatalog({ pluginRoot: root, cacheDir, bypassMemoryCache: true });
  const effectiveSig = JSON.stringify({
    updatedAt: effective.updatedAt,
    chat: effective.chatModels.map((m) => m.tag),
    embed: effective.embedModels.map((m) => m.tag),
  });
  return {
    ok: true,
    refreshed: true,
    changed: prevSig !== effectiveSig,
    catalog: effective,
    meta: getModelCatalogMeta({ pluginRoot: root, cacheDir }),
  };
}

export function buildCatalogFallbackMap(catalog = null) {
  const cat = catalog || loadEffectiveModelCatalog();
  const out = {};
  for (const item of [...(cat.chatModels || []), ...(cat.embedModels || [])]) {
    const norm = normalizeCatalogTag(item.tag);
    if (!norm) continue;
    out[norm] = {
      hfTag: item.hfTag || '',
      approxDiskGb: Number(item.approxDiskGb || 0),
      role: item.role,
    };
  }
  return out;
}

export function buildCatalogVramMap(catalog = null) {
  const cat = catalog || loadEffectiveModelCatalog();
  const out = {};
  for (const item of [...(cat.chatModels || []), ...(cat.embedModels || [])]) {
    const norm = normalizeCatalogTag(item.tag);
    if (!norm) continue;
    out[norm] = Number(item.estVramMb || 0);
  }
  return out;
}

export function findCatalogModelEntry(modelName = '', catalog = null) {
  const norm = normalizeCatalogTag(modelName);
  if (!norm) return null;
  const cat = catalog || loadEffectiveModelCatalog();
  for (const item of [...(cat.chatModels || []), ...(cat.embedModels || [])]) {
    if (normalizeCatalogTag(item.tag) === norm) return item;
  }
  return null;
}

/**
 * Returns true if the catalog entry (or tag looked up in catalog) is an opt-in native MoE model.
 * @param {string|object} modelOrEntry
 * @param {object|null} [catalog=null]
 * @returns {boolean}
 */
export function isCatalogModelOptInMoe(modelOrEntry, catalog = null) {
  if (!modelOrEntry) return false;
  const entry = typeof modelOrEntry === 'object' ? modelOrEntry : findCatalogModelEntry(modelOrEntry, catalog);
  if (!entry || typeof entry !== 'object') return false;
  return entry.optInOnly === true && entry.architecture === 'moe';
}

/**
 * Constraint-based solver picking the highest-quality Chat + Embed model pair from the catalog
 * that fits strictly inside `vramCapMb` without RAM swap (or opt-in native Ollama MoE when explicitly allowed).
 */
export function selectOptimalModelPairFromCatalog(catalogInput = null, rawOptions = {}) {
  const {
    vramCapMb = 4096,
    backendHint = '',
    downloadedModels = [],
    preferredChat = '',
    allowOptInMoe = false,
    gpuMoeOptIn = false,
    freeRamMb = null,
    freeDiskGb = null,
  } = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
  const hasValidCatalogInput = Boolean(
    catalogInput &&
    typeof catalogInput === 'object' &&
    Array.isArray(catalogInput.chatModels) &&
    catalogInput.chatModels.length > 0 &&
    Array.isArray(catalogInput.embedModels) &&
    catalogInput.embedModels.length > 0
  );
  const catalog = hasValidCatalogInput ? catalogInput : loadEffectiveModelCatalog();
  const cap = Math.max(2048, Math.round(Number(vramCapMb) || 4096));
  const cleanBackend = String(backendHint || '').trim().toLowerCase();
  const optInAllowed = allowOptInMoe === true || gpuMoeOptIn === true;
  const hasFreeRam = freeRamMb !== null && freeRamMb !== undefined && Number.isFinite(Number(freeRamMb));
  const hasFreeDisk = freeDiskGb !== null && freeDiskGb !== undefined && Number.isFinite(Number(freeDiskGb));
  const numericFreeRamMb = hasFreeRam ? Math.max(0, Number(freeRamMb)) : null;
  const numericFreeDiskGb = hasFreeDisk ? Math.max(0, Number(freeDiskGb)) : null;

  const isAllowedByOptInGate = (m) => {
    if (!m?.optInOnly) return true;
    if (!optInAllowed) return false;
    if (cap < Math.max(14336, Number(m.minCapMb || 14336))) return false;
    const reqRam = Number(m.minFreeRamMb || 24000);
    const reqDisk = Number(m.minFreeDiskGb || 20);
    if (numericFreeRamMb !== null && numericFreeRamMb < reqRam) return false;
    if (numericFreeDiskGb !== null && numericFreeDiskGb < reqDisk) return false;
    return true;
  };

  const matchesBackend = (m) => {
    if (!cleanBackend || cleanBackend === 'cpu' || !Array.isArray(m.backends) || m.backends.length === 0) return true;
    return m.backends.includes(cleanBackend);
  };

  const eligibleChats = catalog.chatModels.filter(isAllowedByOptInGate);
  const eligibleEmbeds = catalog.embedModels.filter(isAllowedByOptInGate);
  const chats = eligibleChats.filter(matchesBackend);
  const embeds = eligibleEmbeds.filter(matchesBackend);
  const denseChatsFallback = catalog.chatModels.filter((m) => !m.optInOnly);
  const denseEmbedsFallback = catalog.embedModels.filter((m) => !m.optInOnly);
  const chatPool = chats.length > 0 ? chats : (eligibleChats.length > 0 ? eligibleChats : denseChatsFallback);
  const embedPool = embeds.length > 0 ? embeds : (eligibleEmbeds.length > 0 ? eligibleEmbeds : denseEmbedsFallback);

  let bestPair = null;
  for (const chat of chatPool) {
    if (chat.minCapMb > cap) continue;
    const chatFootprint = chat.estVramMb + (chat.kvHeadroomMb || 0);
    for (const embed of embedPool) {
      if (embed.minCapMb > cap) continue;
      const totalRequired = chatFootprint + embed.estVramMb;
      if (totalRequired > cap) continue;
      // Weight chat quality 3x over embedder size (BM25F + CPU reranker already boosts compact MRL embedders).
      // When user explicitly opted into native MoE and passed hardware floors, prefer eligible MoE + compact embedder over dense.
      const moeOptInBonus = (optInAllowed && chat.optInOnly && chat.architecture === 'moe') ? 24 : 0;
      const score = chat.qualityScore * 3 + embed.qualityScore + moeOptInBonus;
      const estTotalVramMb = chat.estVramMb + embed.estVramMb;
      if (
        !bestPair ||
        score > bestPair.score ||
        (score === bestPair.score && (
          totalRequired < bestPair.totalRequiredMb ||
          (totalRequired === bestPair.totalRequiredMb && estTotalVramMb < bestPair.estTotalVramMb)
        ))
      ) {
        bestPair = {
          chat,
          embed,
          score,
          estTotalVramMb,
          totalRequiredMb: totalRequired,
        };
      }
    }
  }

  const hasValidPair = Boolean(bestPair);

  if (!bestPair) {
    const smallestChat = [...chatPool].sort((a, b) => a.estVramMb - b.estVramMb)[0];
    const smallestEmbed = [...embedPool].sort((a, b) => a.estVramMb - b.estVramMb)[0];
    bestPair = {
      chat: smallestChat,
      embed: smallestEmbed,
      score: (smallestChat?.qualityScore || 50) * 3 + (smallestEmbed?.qualityScore || 50),
      estTotalVramMb: (smallestChat?.estVramMb || 1850) + (smallestEmbed?.estVramMb || 950),
      totalRequiredMb: (smallestChat?.estVramMb || 1850) + (smallestEmbed?.estVramMb || 950),
    };
  }

  const downloadedList = Array.isArray(downloadedModels) ? downloadedModels : [];
  const downloadedSet = new Set(
    downloadedList
      .map((m) => normalizeCatalogTag(typeof m === 'string' ? m : (m?.name || m?.model || '')))
      .filter(Boolean)
  );

  let chosenChat = bestPair.chat;
  let chosenEmbed = bestPair.embed;

  const getChatFootprintMb = (c) => (c?.estVramMb || 0) + (c?.kvHeadroomMb || 0);
  const fitsWithinCap = (c, e) => Boolean(
    c && e &&
    (c.minCapMb || 0) <= cap &&
    (e.minCapMb || 0) <= cap &&
    getChatFootprintMb(c) + (e.estVramMb || 0) <= cap
  );
  const pickCompatibleEmbedForChat = (chatCandidate) => {
    const remaining = cap - getChatFootprintMb(chatCandidate);
    if (remaining <= 0) return null;
    // Prefer already-downloaded compatible embedder, then best-scoring catalog embedder
    const downloadedCompat = embedPool
      .filter((e) => (e.minCapMb || 0) <= cap && downloadedSet.has(normalizeCatalogTag(e.tag)) && e.estVramMb <= remaining)
      .sort((a, b) => (b.qualityScore - a.qualityScore) || (a.estVramMb - b.estVramMb));
    if (downloadedCompat.length > 0) return downloadedCompat[0];
    if (fitsWithinCap(chatCandidate, bestPair.embed)) return bestPair.embed;
    const catalogCompat = embedPool
      .filter((e) => (e.minCapMb || 0) <= cap && e.estVramMb <= remaining)
      .sort((a, b) => (b.qualityScore - a.qualityScore) || (a.estVramMb - b.estVramMb));
    return catalogCompat.length > 0 ? catalogCompat[0] : null;
  };

  // Respect already-downloaded compatible catalog models to avoid redundant multi-GB downloads
  if (downloadedSet.size > 0 && hasValidPair) {
    const idealChatInstalled = downloadedSet.has(normalizeCatalogTag(bestPair.chat.tag));
    if (!idealChatInstalled) {
      const prefNorm = preferredChat ? normalizeCatalogTag(preferredChat) : '';
      const prefCandidate = prefNorm
        ? chatPool.find((c) => normalizeCatalogTag(c.tag) === prefNorm && downloadedSet.has(prefNorm) && (c.minCapMb || 0) <= cap)
        : null;
      const prefEmbed = prefCandidate
        ? (fitsWithinCap(prefCandidate, bestPair.embed) ? bestPair.embed : pickCompatibleEmbedForChat(prefCandidate))
        : null;
      if (prefCandidate && prefEmbed && fitsWithinCap(prefCandidate, prefEmbed)) {
        chosenChat = prefCandidate;
        chosenEmbed = prefEmbed;
      } else {
        const installedCatalogChats = chatPool
          .filter((c) => downloadedSet.has(normalizeCatalogTag(c.tag)) && (c.minCapMb || 0) <= cap)
          .sort((a, b) => b.qualityScore - a.qualityScore);
        for (const candidate of installedCatalogChats) {
          if ((bestPair.chat.qualityScore - candidate.qualityScore) > 12) break;
          const compatEmbed = fitsWithinCap(candidate, bestPair.embed)
            ? bestPair.embed
            : pickCompatibleEmbedForChat(candidate);
          if (!compatEmbed || !fitsWithinCap(candidate, compatEmbed)) continue;
          const candidateScore = candidate.qualityScore * 3 + compatEmbed.qualityScore;
          if ((bestPair.score - candidateScore) > 36) continue;
          chosenChat = candidate;
          chosenEmbed = compatEmbed;
          break;
        }
      }
    }

    const chosenEmbedInstalled = downloadedSet.has(normalizeCatalogTag(chosenEmbed.tag));
    if (!chosenEmbedInstalled) {
      const remainingForEmbed = cap - getChatFootprintMb(chosenChat);
      const installedCatalogEmbeds = embedPool
        .filter((e) => (e.minCapMb || 0) <= cap && downloadedSet.has(normalizeCatalogTag(e.tag)) && e.estVramMb <= remainingForEmbed)
        .sort((a, b) => (b.qualityScore - a.qualityScore) || (a.estVramMb - b.estVramMb));
      if (installedCatalogEmbeds.length > 0) {
        chosenEmbed = installedCatalogEmbeds[0];
      }
    }

    // Invariant guard: never exceed vramCapMb or minCapMb when a valid catalog pair exists
    if (!fitsWithinCap(chosenChat, chosenEmbed)) {
      chosenChat = bestPair.chat;
      chosenEmbed = bestPair.embed;
    }
  }

  let tierKey = 'compact_4_6gb';
  let contextTokens = chosenChat.contextTokens || 8192;
  if (cap >= 20480) {
    tierKey = 'ultra_20gb_plus';
    contextTokens = Math.max(16384, chosenChat.contextTokens || 16384);
  } else if (cap >= 14336) {
    tierKey = 'workstation_14_16gb';
    contextTokens = Math.max(16384, chosenChat.contextTokens || 16384);
  } else if (cap >= 12288) {
    tierKey = 'large_chat_12gb';
    contextTokens = Math.min(12288, chosenChat.contextTokens || 12288);
  } else if (cap >= 8192) {
    tierKey = 'balanced_8_10gb';
    contextTokens = Math.max(12288, chosenChat.contextTokens || 12288);
  }

  const labelRu = `${tierKey === 'ultra_20gb_plus' ? 'Ультра (20+ ГБ)' : tierKey === 'workstation_14_16gb' ? 'Максимум 16 ГБ (14–16 ГБ)' : tierKey === 'large_chat_12gb' ? 'Крупный чат (12 ГБ)' : tierKey === 'balanced_8_10gb' ? 'Средний (8–10 ГБ)' : 'Компакт (4–6 ГБ)'}: ${chosenChat.tag} + ${chosenEmbed.tag}`;
  const labelEn = `${tierKey === 'ultra_20gb_plus' ? 'Ultra (20+ GB)' : tierKey === 'workstation_14_16gb' ? 'Max 16 GB (14–16 GB)' : tierKey === 'large_chat_12gb' ? 'Large Chat (12 GB)' : tierKey === 'balanced_8_10gb' ? 'Balanced (8–10 GB)' : 'Compact (4–6 GB)'}: ${chosenChat.tag} + ${chosenEmbed.tag}`;

  const upgradeAvailable =
    normalizeCatalogTag(chosenChat.tag) !== normalizeCatalogTag(bestPair.chat.tag) ||
    normalizeCatalogTag(chosenEmbed.tag) !== normalizeCatalogTag(bestPair.embed.tag);

  return {
    vramCapMb: cap,
    tierKey,
    labelRu,
    labelEn,
    gpuChatModel: chosenChat.tag,
    gpuEmbedModel: chosenEmbed.tag,
    gpuContextTokens: contextTokens,
    estTotalVramMb: chosenChat.estVramMb + chosenEmbed.estVramMb,
    idealChatModel: bestPair.chat.tag,
    idealEmbedModel: bestPair.embed.tag,
    upgradeAvailable,
    isOptInMoe: Boolean(chosenChat?.optInOnly && chosenChat?.architecture === 'moe'),
    catalogSource: catalog.source || 'bundled',
    catalogUpdatedAt: catalog.updatedAt || '',
  };
}

/**
 * Picks the next smaller fitting dense catalog model for a given role when Reality Check detects
 * RAM spill or unacceptable inference speed on the current model. Never downgrades into an optInOnly MoE model.
 */
export function selectDowngradeModelFromCatalog(rawOptions = {}) {
  const {
    currentModel = '',
    role = 'chat',
    currentVramMb = 0,
    vramCapMb = 4096,
    catalog = null,
  } = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
  const cat = catalog || loadEffectiveModelCatalog();
  const cap = Math.max(2048, Number(vramCapMb) || 4096);
  const effectiveRole = role === 'embed' ? 'embed' : 'chat';
  const roleList = effectiveRole === 'embed' ? cat.embedModels : cat.chatModels;
  const list = roleList.filter((m) => !m?.optInOnly);
  const curNorm = normalizeCatalogTag(currentModel);
  const curEntry = roleList.find((m) => normalizeCatalogTag(m.tag) === curNorm) || null;
  const curFootprint = Number(currentVramMb) > 0
    ? Number(currentVramMb)
    : (curEntry ? curEntry.estVramMb : cap);

  const fitsBudget = (m) => {
    const requiredMb = m.estVramMb + (effectiveRole === 'chat' ? (m.kvHeadroomMb || 0) : 0);
    return (m.minCapMb || 0) <= cap && requiredMb <= cap;
  };
  const byQuality = (a, b) => b.qualityScore - a.qualityScore || b.estVramMb - a.estVramMb;

  const strictCandidates = list
    .filter((m) => normalizeCatalogTag(m.tag) !== curNorm && fitsBudget(m) && m.estVramMb < curFootprint - 256)
    .sort(byQuality);
  if (strictCandidates.length > 0) return strictCandidates[0];

  if (curFootprint > cap) {
    const fittingCandidates = list
      .filter((m) => normalizeCatalogTag(m.tag) !== curNorm && fitsBudget(m) && m.estVramMb < curFootprint)
      .sort(byQuality);
    if (fittingCandidates.length > 0) return fittingCandidates[0];
  }

  return null;
}

/**
 * Passive zero-network, zero-spawn scanner of Ollama local manifest files on disk (<2ms).
 * Used during synchronous `install.js` first-run calibration so already-installed models are respected.
 */
export function scanLocalOllamaManifestsSync(rawOptions = {}) {
  const { modelsDir = '', env = process.env } =
    rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
  const dirsToCheck = [];
  const pushDir = (d) => {
    const clean = String(d || '').trim();
    if (clean && !dirsToCheck.includes(clean)) dirsToCheck.push(clean);
  };
  pushDir(modelsDir);
  pushDir(env?.OLLAMA_MODELS || '');
  pushDir(join(os.homedir(), '.ollama', 'models'));

  const found = [];
  const seen = new Set();

  for (const baseDir of dirsToCheck) {
    const libraryDir = join(baseDir, 'manifests', 'registry.ollama.ai', 'library');
    if (!existsSync(libraryDir)) continue;
    let modelDirs = [];
    try {
      modelDirs = readdirSync(libraryDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirEnt of modelDirs) {
      if (!dirEnt.isDirectory() || dirEnt.name.startsWith('.')) continue;
      const modelName = dirEnt.name;
      const tagsDir = join(libraryDir, modelName);
      let tagFiles = [];
      try {
        tagFiles = readdirSync(tagsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const tagEnt of tagFiles) {
        if (!tagEnt.isFile() || tagEnt.name.startsWith('.')) continue;
        const fullTag = `${modelName}:${tagEnt.name}`;
        const norm = normalizeCatalogTag(fullTag);
        if (!norm || seen.has(norm) || !SAFE_OLLAMA_TAG_RE.test(fullTag)) continue;
        let sizeBytes = 0;
        let validManifest = false;
        try {
          const manifestPath = join(tagsDir, tagEnt.name);
          if (statSync(manifestPath).size <= 256 * 1024) {
            const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
            const hasLayers = Array.isArray(parsed?.layers);
            const hasConfig = Boolean(parsed?.config && typeof parsed.config === 'object' && !Array.isArray(parsed.config));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (hasLayers || hasConfig)) {
              validManifest = true;
              if (hasLayers) {
                for (const layer of parsed.layers) {
                  const s = Number(layer?.size || 0);
                  if (Number.isFinite(s) && s > 0) sizeBytes += s;
                }
              }
              if (hasConfig) {
                const cfgSize = Number(parsed.config.size || 0);
                if (Number.isFinite(cfgSize) && cfgSize > 0) sizeBytes += cfgSize;
              }
            }
          }
        } catch {
          continue;
        }
        if (!validManifest) continue;
        seen.add(norm);
        found.push({
          name: fullTag,
          sizeBytes,
          sizeGb: sizeBytes > 0 ? Number((sizeBytes / (1024 ** 3)).toFixed(2)) : 0,
        });
      }
    }
    if (found.length > 0) break;
  }

  return found;
}
