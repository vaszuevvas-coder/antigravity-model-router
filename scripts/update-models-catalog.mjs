#!/usr/bin/env node
/**
 * @file update-models-catalog.mjs
 * @description Automated curated Ollama/HuggingFace model catalog discovery & merger for The Tunnel.
 * Discovers newer stable tags in tracked model families, preserves hand-curated entries, validates via
 * core/gpu/gpu-model-catalog.mjs#validateModelCatalog, and optionally writes models-catalog.json + PR summary.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCatalogTag, validateModelCatalog } from '../core/gpu/gpu-model-catalog.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const DEFAULT_CATALOG_PATH = join(ROOT_DIR, 'models-catalog.json');

const ALLOWED_DISCOVERY_HOSTS = new Set([
  'ollama.com',
  'huggingface.co',
]);

export const TRACKED_FAMILIES = Object.freeze([
  // Next-gen & current flagship chat families
  { family: 'gemma5', role: 'chat', genBonus: 4, vision: true, supportsThinking: true, allowedSizes: ['4b', '9b', '12b', '26b', '27b'], hfAuthor: 'ggml-org' },
  { family: 'gemma4', role: 'chat', genBonus: 2, vision: true, supportsThinking: true, allowedSizes: ['4b', '9b', '12b', '26b'], hfAuthor: 'ggml-org' },
  { family: 'qwen4', role: 'chat', genBonus: 4, vision: true, supportsThinking: true, allowedSizes: ['1.7b', '4b', '8b', '9b', '14b', '30b-a3b'], hfAuthor: 'Qwen' },
  { family: 'qwen3.5', role: 'chat', genBonus: 2, vision: true, supportsThinking: true, allowedSizes: ['4b', '9b', '14b', '35b-a3b'], hfAuthor: 'Qwen' },
  { family: 'qwen3', role: 'chat', genBonus: 1, vision: false, supportsThinking: true, allowedSizes: ['1.7b', '4b', '8b', '14b'], hfAuthor: 'Qwen' },
  { family: 'qwen3-coder', role: 'chat', genBonus: 2, vision: false, supportsThinking: false, allowedSizes: ['3b', '7b', '14b'], hfAuthor: 'Qwen' },
  { family: 'qwen2.5-coder', role: 'chat', genBonus: 0, vision: false, supportsThinking: false, allowedSizes: ['3b', '7b'], hfAuthor: 'Qwen' },
  // Tracked MRL embedding families
  { family: 'qwen4-embedding', role: 'embed', genBonus: 4, allowedSizes: ['0.6b', '2b', '4b', '8b'], hfAuthor: 'Qwen' },
  { family: 'qwen3-embedding', role: 'embed', genBonus: 2, allowedSizes: ['0.6b', '4b', '8b'], hfAuthor: 'Qwen' },
]);

const VRAM_TIER_LADDER = [2048, 3072, 4096, 8192, 10240, 12288, 14336, 20480];

function isAllowedDiscoveryUrl(rawUrl = '') {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    return ALLOWED_DISCOVERY_HOSTS.has(String(u.hostname || '').toLowerCase());
  } catch {
    return false;
  }
}

export function defaultFetchText(urlStr, timeoutMs = 8000) {
  return new Promise((resolvePromise) => {
    if (!isAllowedDiscoveryUrl(urlStr)) {
      return resolvePromise({ ok: false, status: 0, error: 'disallowed_host', text: '' });
    }
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolvePromise({ ok: false, status: 0, error: 'invalid_url', text: '' });
    }
    let done = false;
    let req = null;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolvePromise(v);
    };
    const safeTimeout = Math.max(500, Math.min(20000, Number(timeoutMs) || 8000));
    timer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finish({ ok: false, status: 0, error: 'timeout', text: '' });
    }, safeTimeout);

    req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'The-Tunnel-Catalog-Updater/1.0',
          Accept: 'application/json, text/html;q=0.9',
        },
        timeout: safeTimeout,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400 && res.headers.location) {
          try {
            const nextUrl = new URL(res.headers.location, parsed).toString();
            res.resume();
            if (!isAllowedDiscoveryUrl(nextUrl)) {
              return finish({ ok: false, status, error: 'disallowed_redirect', text: '' });
            }
            return defaultFetchText(nextUrl, safeTimeout).then(finish);
          } catch {
            res.resume();
            return finish({ ok: false, status, error: 'invalid_redirect', text: '' });
          }
        }
        if (status !== 200) {
          res.resume();
          return finish({ ok: false, status, error: `http_${status}`, text: '' });
        }
        const chunks = [];
        let bytes = 0;
        const maxBytes = 2 * 1024 * 1024;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            try { req.destroy(); } catch {}
            return finish({ ok: false, status, error: 'response_too_large', text: '' });
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish({ ok: true, status, text: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    req.on('error', (err) => finish({ ok: false, status: 0, error: err?.code || err?.message || 'network_error', text: '' }));
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish({ ok: false, status: 0, error: 'timeout', text: '' });
    });
    req.end();
  });
}

/**
 * Extracts canonical Ollama `<family>:<size>` tags and approximate GB sizes from an Ollama tags HTML page.
 * @param {string} family
 * @param {string} html
 * @returns {Array<{ tag: string, sizeToken: string, approxDiskGb: number }>}
 */
export function parseOllamaTagsHtml(family = '', html = '') {
  const cleanFam = String(family || '').trim().toLowerCase();
  if (!cleanFam || !html || typeof html !== 'string') return [];

  const escapedFam = cleanFam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagRe = new RegExp(`\\b(${escapedFam}:([0-9]+(?:\\.[0-9]+)?b(?:-a[0-9]+b)?))(?![a-z0-9._-])`, 'gi');
  const found = new Map();
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    const tag = `${cleanFam}:${String(match[2] || '').toLowerCase()}`;
    const sizeToken = String(match[2] || '').toLowerCase();
    // Look ahead up to 400 chars in the same HTML card for size like "5.6GB" or "639MB"
    const snippet = html.slice(match.index, Math.min(html.length, match.index + 450));
    const sizeMatch = snippet.match(/\b(\d+(?:\.\d+)?)\s*(GB|MB)\b/i);
    let approxDiskGb = 0;
    if (sizeMatch) {
      const val = Number(sizeMatch[1]);
      const unit = String(sizeMatch[2] || '').toUpperCase();
      if (Number.isFinite(val) && val > 0) {
        approxDiskGb = unit === 'MB' ? Number((val / 1024).toFixed(2)) : Number(val.toFixed(2));
      }
    }
    const prev = found.get(tag);
    if (!prev || (prev.approxDiskGb === 0 && approxDiskGb > 0)) {
      found.set(tag, { tag, sizeToken, approxDiskGb });
    }
  }
  return Array.from(found.values());
}

function parseParamBillions(sizeToken = '') {
  const m = String(sizeToken || '').match(/^(\d+(?:\.\d+)?)b/i);
  return m ? Number(m[1]) : 0;
}

function snapToVramTier(requiredMb) {
  for (const tier of VRAM_TIER_LADDER) {
    if (tier >= requiredMb) return tier;
  }
  return 20480;
}

function formatFamilyDisplayName(family = '') {
  return String(family || '')
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ');
}

/**
 * Builds a schema-valid catalog entry from a discovered Ollama tag & optional HF mirror tag.
 */
export function buildCatalogEntryFromDiscovery(spec, discovered, hfTag = '') {
  const paramsB = parseParamBillions(discovered.sizeToken);
  const isMoe = /-a\d+b$/i.test(discovered.sizeToken) || paramsB >= 24;
  const approxDiskGb = discovered.approxDiskGb > 0
    ? Number(Math.max(0.4, Math.min(48, discovered.approxDiskGb)).toFixed(2))
    : Number(Math.max(0.5, paramsB * 0.65).toFixed(2));

  const role = spec.role === 'embed' ? 'embed' : 'chat';
  const estVramMb = isMoe
    ? 12288
    : Math.max(700, Math.min(20480, Math.round(approxDiskGb * 1024 * (role === 'embed' ? 1.2 : 1.1))));
  const kvHeadroomMb = role === 'chat'
    ? (estVramMb >= 7500 ? 1200 : (estVramMb >= 4500 ? 600 : 0))
    : 0;
  const minCapMb = isMoe
    ? 14336
    : snapToVramTier(estVramMb + kvHeadroomMb + (role === 'chat' ? 950 : 1200));

  const baseScore = role === 'embed'
    ? Math.round(68 + Math.min(24, Math.log2(Math.max(0.5, paramsB) * 2) * 6.5))
    : Math.round(54 + Math.min(38, Math.log2(Math.max(1, paramsB)) * 9.5));
  const qualityScore = Math.max(40, Math.min(99, baseScore + Number(spec.genBonus || 0)));

  const dispFam = formatFamilyDisplayName(spec.family);
  const dispSize = String(discovered.sizeToken || '').toUpperCase();
  const baseEntry = {
    tag: discovered.tag,
    family: spec.family,
    role,
    minCapMb,
    estVramMb,
    kvHeadroomMb,
    approxDiskGb,
    hfTag: hfTag || '',
    qualityScore,
    backends: ['cuda', 'metal', 'rocm_or_vulkan', 'vulkan'],
  };

  if (role === 'embed') {
    return {
      ...baseEntry,
      mrlDim: 512,
      labelRu: `${dispFam} ${dispSize} · Авто-обновлённая модель эмбеддингов`,
      labelEn: `${dispFam} ${dispSize} · Auto-discovered embedding model`,
    };
  }

  return {
    ...baseEntry,
    contextTokens: estVramMb >= 4500 ? 16384 : (estVramMb >= 2200 ? 8192 : 4096),
    supportsThinking: Boolean(spec.supportsThinking),
    vision: Boolean(spec.vision),
    ...(isMoe
      ? {
          optInOnly: true,
          architecture: 'moe',
          recommendedEmbedTag: 'qwen3-embedding:0.6b',
          minFreeRamMb: 24000,
          minFreeDiskGb: Math.max(20, Math.ceil(approxDiskGb + 2)),
        }
      : {}),
    labelRu: `${dispFam} ${dispSize}${isMoe ? ' (Opt-In MoE)' : ''} · Авто-обновлённая модель Ollama`,
    labelEn: `${dispFam} ${dispSize}${isMoe ? ' (Opt-In MoE)' : ''} · Auto-discovered Ollama model`,
  };
}

/**
 * Matches a canonical Hugging Face GGUF repository ID for a discovered tag (e.g. `hf.co/Qwen/Qwen4-9B-GGUF:Q4_K_M`).
 */
export function matchHfMirrorTag(tag = '', hfModels = []) {
  if (!tag || !Array.isArray(hfModels) || hfModels.length === 0) return '';
  const [fam, sizeRaw] = String(tag).toLowerCase().split(':');
  if (!fam || !sizeRaw) return '';
  const normFam = fam.replace(/[^a-z0-9]/g, '');
  const normSize = sizeRaw.replace(/[^a-z0-9.]/g, '');
  for (const item of hfModels) {
    const id = String(item?.id || item?.modelId || '').trim();
    if (!id || !/gguf/i.test(id)) continue;
    const lowerRepo = (id.split('/')[1] || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
    if (lowerRepo.includes(normFam) && lowerRepo.includes(normSize)) {
      const quant = /embedding.*0\.6b/i.test(tag) ? 'Q8_0' : 'Q4_K_M';
      return `hf.co/${id}:${quant}`;
    }
  }
  return '';
}

/**
 * Merges newly discovered validated entries into an existing catalog without mutating hand-curated models.
 * @param {object} currentCatalog
 * @param {Array<object>} discoveredEntries
 * @param {{ nowIso?: string, hfBackfills?: Map<string, string> }} [opts={}]
 */
export function mergeDiscoveredModelsIntoCatalog(currentCatalog, discoveredEntries = [], opts = {}) {
  const baseCheck = validateModelCatalog(currentCatalog, 'bundled');
  if (!baseCheck.ok) {
    return { ok: false, error: baseCheck.error || 'invalid_base_catalog', changed: false, added: [], backfilledHf: [], catalog: null };
  }

  const next = {
    version: currentCatalog.version || 1,
    updatedAt: currentCatalog.updatedAt || new Date().toISOString(),
    source: 'bundled',
    notes: currentCatalog.notes || 'Curated local Ollama model catalog for The Tunnel (antigravity-model-router). Refreshed remotely from GitHub with strict schema validation and offline fallback.',
    chatModels: currentCatalog.chatModels.map((m) => ({ ...m })),
    embedModels: currentCatalog.embedModels.map((m) => ({ ...m })),
  };

  const existingChat = new Set(next.chatModels.map((m) => normalizeCatalogTag(m.tag)));
  const existingEmbed = new Set(next.embedModels.map((m) => normalizeCatalogTag(m.tag)));
  const added = [];
  const backfilledHf = [];

  const hfBackfills = opts.hfBackfills instanceof Map ? opts.hfBackfills : new Map();
  for (const list of [next.chatModels, next.embedModels]) {
    for (const entry of list) {
      if (!entry.hfTag) {
        const candidateHf = hfBackfills.get(normalizeCatalogTag(entry.tag));
        if (candidateHf) {
          entry.hfTag = candidateHf;
          backfilledHf.push({ tag: entry.tag, hfTag: candidateHf });
        }
      }
    }
  }

  for (const cand of discoveredEntries || []) {
    if (!cand || typeof cand !== 'object' || !cand.tag) continue;
    const norm = normalizeCatalogTag(cand.tag);
    if (!norm) continue;
    if (cand.role === 'embed') {
      if (existingEmbed.has(norm)) continue;
      existingEmbed.add(norm);
      next.embedModels.push(cand);
      added.push(cand.tag);
    } else {
      if (existingChat.has(norm)) continue;
      existingChat.add(norm);
      next.chatModels.push(cand);
      added.push(cand.tag);
    }
  }

  const changed = added.length > 0 || backfilledHf.length > 0;
  if (changed) {
    const rawNow = opts.nowIso || new Date().toISOString();
    const d = new Date(rawNow);
    next.updatedAt = Number.isFinite(d.getTime())
      ? `${d.toISOString().slice(0, 10)}T00:00:00Z`
      : new Date().toISOString();
  }

  const finalCheck = validateModelCatalog(next, 'bundled');
  if (!finalCheck.ok) {
    return {
      ok: false,
      error: finalCheck.error || 'merged_catalog_invalid',
      changed: false,
      added: [],
      backfilledHf: [],
      catalog: null,
    };
  }

  return {
    ok: true,
    changed,
    added,
    backfilledHf,
    catalog: next,
  };
}

export function formatPrSummaryMarkdown(result = {}) {
  const lines = ['## Автоматическое обновление `models-catalog.json`', ''];
  if (Array.isArray(result.added) && result.added.length > 0) {
    lines.push('### Новые модели из отслеживаемых семейств:');
    for (const tag of result.added) lines.push(`- \`${tag}\``);
    lines.push('');
  }
  if (Array.isArray(result.backfilledHf) && result.backfilledHf.length > 0) {
    lines.push('### Добавлены зеркала Hugging Face GGUF:');
    for (const item of result.backfilledHf) lines.push(`- \`${item.tag}\` → \`${item.hfTag}\``);
    lines.push('');
  }
  if (Array.isArray(result.checkedFamilies) && result.checkedFamilies.length > 0) {
    lines.push(`Проверенные семейства: ${result.checkedFamilies.map((f) => `\`${f}\``).join(', ')}`);
  }
  lines.push('Валидация схемы (`validateModelCatalog`): **OK** ✓');
  return lines.join('\n') + '\n';
}

export async function runCatalogUpdate(options = {}) {
  const catalogPath = resolve(String(options.catalogPath || DEFAULT_CATALOG_PATH));
  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : defaultFetchText;
  const families = Array.isArray(options.families) ? options.families : TRACKED_FAMILIES;
  const write = options.write === true;

  if (!existsSync(catalogPath)) {
    return { ok: false, error: `catalog_not_found:${catalogPath}`, changed: false, added: [], backfilledHf: [] };
  }

  let currentCatalog;
  try {
    currentCatalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `catalog_parse_error:${err?.message || 'invalid_json'}`, changed: false, added: [], backfilledHf: [] };
  }

  if (options.validateOnly) {
    const checked = validateModelCatalog(currentCatalog, 'bundled');
    return { ok: checked.ok, error: checked.error || '', changed: false, added: [], backfilledHf: [], checkedFamilies: [] };
  }

  // Fetch recent GGUF repos from official authors on Hugging Face (best-effort)
  const hfAuthors = Array.from(new Set(families.map((f) => f.hfAuthor).filter(Boolean)));
  const hfByAuthor = new Map();
  for (const author of hfAuthors) {
    const hfUrl = `https://huggingface.co/api/models?author=${encodeURIComponent(author)}&search=GGUF&sort=lastModified&direction=-1&limit=40`;
    const res = await Promise.resolve(fetchFn(hfUrl, 8000)).catch(() => ({ ok: false, text: '' }));
    if (res && res.ok && res.text) {
      try {
        const parsed = JSON.parse(res.text);
        if (Array.isArray(parsed)) hfByAuthor.set(author, parsed);
      } catch {}
    }
  }

  const discoveredEntries = [];
  const hfBackfills = new Map();
  const checkedFamilies = [];
  const warnings = [];

  for (const spec of families) {
    checkedFamilies.push(spec.family);
    const url = `https://ollama.com/library/${encodeURIComponent(spec.family)}/tags`;
    const res = await Promise.resolve(fetchFn(url, 8000)).catch((err) => ({ ok: false, error: err?.message || 'fetch_error', text: '' }));
    if (!res || !res.ok || !res.text) {
      if (res?.status !== 404) {
        warnings.push(`${spec.family}: ${res?.error || 'unreachable'}`);
      }
      continue;
    }

    const parsedTags = parseOllamaTagsHtml(spec.family, res.text);
    const allowedSet = new Set((spec.allowedSizes || []).map((s) => String(s).toLowerCase()));
    const authorModels = hfByAuthor.get(spec.hfAuthor) || [];

    for (const item of parsedTags) {
      if (allowedSet.size > 0 && !allowedSet.has(item.sizeToken)) continue;
      const hfTag = matchHfMirrorTag(item.tag, authorModels);
      if (hfTag) hfBackfills.set(normalizeCatalogTag(item.tag), hfTag);
      discoveredEntries.push(buildCatalogEntryFromDiscovery(spec, item, hfTag));
    }
  }

  const merged = mergeDiscoveredModelsIntoCatalog(currentCatalog, discoveredEntries, {
    nowIso: options.nowIso,
    hfBackfills,
  });

  if (!merged.ok) {
    return { ...merged, checkedFamilies, warnings };
  }

  if (write && merged.changed) {
    writeFileSync(catalogPath, `${JSON.stringify(merged.catalog, null, 2)}\n`, 'utf8');
  }

  const summaryMarkdown = formatPrSummaryMarkdown({ ...merged, checkedFamilies });
  if (options.summaryFile) {
    writeFileSync(resolve(String(options.summaryFile)), summaryMarkdown, 'utf8');
  }

  return {
    ...merged,
    checkedFamilies,
    warnings,
    summaryMarkdown,
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const arg = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const write = argv.includes('--write');
  const validateOnly = argv.includes('--validate-only');
  const sumIdx = argv.indexOf('--summary-file');
  const summaryFile = sumIdx >= 0 && argv[sumIdx + 1] ? argv[sumIdx + 1] : '';

  const res = await runCatalogUpdate({ write, validateOnly, summaryFile });
  if (!res.ok) {
    console.error(`[✗] Catalog update failed: ${res.error || 'unknown_error'}`);
    process.exit(1);
  }
  if (validateOnly) {
    console.log('[✓] models-catalog.json schema validation passed');
    process.exit(0);
  }
  if (res.changed) {
    console.log(`[✓] Catalog ${write ? 'updated' : 'changes detected (dry-run)'}: +${res.added.length} models, ${res.backfilledHf.length} HF mirrors`);
    if (res.added.length > 0) console.log(`    Added: ${res.added.join(', ')}`);
  } else {
    console.log(`[✓] Catalog is already up to date (checked ${res.checkedFamilies.length} families)`);
  }
  if (res.warnings && res.warnings.length > 0) {
    console.warn(`[!] Warnings: ${res.warnings.join('; ')}`);
  }
}
