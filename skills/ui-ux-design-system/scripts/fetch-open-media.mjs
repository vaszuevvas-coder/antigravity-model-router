#!/usr/bin/env node
/**
 * @file fetch-open-media.mjs
 * @description Zero-LLM openly-licensed photo & audio/SFX fetcher via Openverse API + Wikimedia Commons fallback.
 *   Enforces SSRF protection, 15 MB download cap, safe filename slugs, and single-line CREDITS attribution.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readResponseBufferLimited,
  readResponseJsonLimited,
  safeFetchWithRedirectGuard,
  validatePublicRefUrl,
} from './fetch-web-refs.mjs';

const __filename = fileURLToPath(import.meta.url);
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_API_JSON_BYTES = 2 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.svg', '.gif']);
const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac', '.webm']);
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml']);
const ALLOWED_AUDIO_MIMES = new Set(['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/flac', 'audio/x-flac', 'audio/mp4', 'audio/aac', 'audio/webm']);
const IMAGE_MIME_TO_EXT = Object.freeze({
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
});
const AUDIO_MIME_TO_EXT = Object.freeze({
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
});

function sanitizeCreditText(raw, fallback, { stripHtml = false, maxLen = 0 } = {}) {
  let text = String(raw ?? '');
  if (stripHtml) {
    text = text
      .replace(/<(?:br\s*\/?|\/(?:p|div|li|tr|h[1-6]))>/gi, ' ')
      .replace(/<[^>]+>/g, '');
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (maxLen > 0) text = text.slice(0, maxLen).trim();
  return text || fallback;
}

function slugifyFilePart(raw = '', fallback = 'media') {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || fallback;
}

/**
 * Builds a validated Openverse API v1 search URL (no API key required for anonymous tier).
 * @param {{ query: string, mediaType?: 'images'|'audio', license?: string, pageSize?: number, aspectRatio?: string }} [opts={}]
 * @returns {string}
 */
function clampInt(raw, min, max, fallback) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function buildOpenverseSearchUrl(opts = {}) {
  const safe = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const {
    query = '',
    mediaType = 'images',
    license = 'cc0,pdm,by',
    pageSize = 10,
    aspectRatio = '',
  } = safe;
  const cleanQuery = String(query || '').trim();
  const endpoint = mediaType === 'audio' ? 'audio' : 'images';
  const params = new URLSearchParams();
  params.set('q', cleanQuery);
  params.set('page_size', String(clampInt(pageSize, 1, 20, 10)));
  if (license) params.set('license', String(license).trim());
  if (endpoint === 'images' && aspectRatio) params.set('aspect_ratio', String(aspectRatio).trim());
  return `https://api.openverse.org/v1/${endpoint}/?${params.toString()}`;
}

/**
 * Normalizes Openverse API JSON payload into compact attribution-ready asset records.
 * @param {object} payload
 * @param {'images'|'audio'} [mediaType='images']
 */
export function normalizeOpenverseResults(payload = {}, mediaType = 'images') {
  const rows = Array.isArray(payload?.results) ? payload.results : [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const urlCheck = validatePublicRefUrl(row.url || '');
    if (!urlCheck.ok) continue;
    const license = sanitizeCreditText(row.license, 'cc-by').toUpperCase();
    const creator = sanitizeCreditText(row.creator, 'Unknown creator');
    const title = sanitizeCreditText(row.title, 'Untitled');
    const source = sanitizeCreditText(row.source, 'Openverse');
    const attributionLine = `${title} by ${creator} (${license}, via ${source})`;
    out.push({
      id: String(row.id || ''),
      mediaType: mediaType === 'audio' ? 'audio' : 'images',
      title,
      creator,
      license,
      licenseUrl: validatePublicRefUrl(row.license_url || '').url || '',
      url: urlCheck.url,
      thumbnail: validatePublicRefUrl(row.thumbnail || '').url || '',
      durationMs: Number.isFinite(Number(row.duration)) ? Number(row.duration) : 0,
      width: Number.isFinite(Number(row.width)) ? Number(row.width) : 0,
      height: Number.isFinite(Number(row.height)) ? Number(row.height) : 0,
      attributionLine,
    });
  }
  return out;
}

/**
 * Formats a compact single-line footer credit + markdown CREDITS block (taste-skill House Rule #1).
 * @param {Array<object>} [items=[]]
 */
export function formatCreditsFooterLine(items = []) {
  const list = Array.isArray(items) ? items.filter((x) => x && x.attributionLine) : [];
  if (list.length === 0) {
    return { footerLine: '', creditsMarkdown: '' };
  }
  const footerLine = `Media credits: ${list.slice(0, 6).map((x) => sanitizeCreditText(x.attributionLine, '')).filter(Boolean).join(' · ')}`;
  const creditsMarkdown = [
    '# Media Credits',
    '',
    ...list.map((x) => {
      const safeTitle = sanitizeCreditText(x.title, 'Untitled');
      const safeCreator = sanitizeCreditText(x.creator, 'Unknown creator');
      const safeLicense = sanitizeCreditText(x.license, 'CC');
      return `- **${safeTitle}** — ${safeCreator} (${safeLicense}${x.licenseUrl ? `, [license](${x.licenseUrl})` : ''}) · ${x.url}`;
    }),
  ].join('\n');
  return { footerLine, creditsMarkdown };
}

function isAllowedMediaContentType(rawUrl = '', contentType = '', mediaType = 'images') {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const isAudio = mediaType === 'audio';
  const allowMimes = isAudio ? ALLOWED_AUDIO_MIMES : ALLOWED_IMAGE_MIMES;
  const allowExts = isAudio ? ALLOWED_AUDIO_EXTS : ALLOWED_IMAGE_EXTS;
  if (mime) {
    if (allowMimes.has(mime)) return true;
    if (mime === 'application/octet-stream') {
      try {
        const ext = path.extname(new URL(rawUrl).pathname).toLowerCase();
        return allowExts.has(ext);
      } catch {
        return false;
      }
    }
    return false;
  }
  try {
    const ext = path.extname(new URL(rawUrl).pathname).toLowerCase();
    return allowExts.has(ext);
  } catch {
    return false;
  }
}

async function releaseGuard(guard) {
  try {
    await guard?.res?.body?.cancel?.().catch(() => {});
  } finally {
    guard?.clearDeadline?.();
  }
}

function inferMediaExt(rawUrl = '', contentType = '', mediaType = 'images') {
  const isAudio = mediaType === 'audio';
  const allowExts = isAudio ? ALLOWED_AUDIO_EXTS : ALLOWED_IMAGE_EXTS;
  const mimeMap = isAudio ? AUDIO_MIME_TO_EXT : IMAGE_MIME_TO_EXT;
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (ct && ct !== 'application/octet-stream') {
    if (Object.hasOwn(mimeMap, ct)) return mimeMap[ct];
    if (!isAudio) {
      if (ct.includes('png')) return '.png';
      if (ct.includes('webp')) return '.webp';
      if (ct.includes('svg')) return '.svg';
      if (ct.includes('gif')) return '.gif';
      if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
    } else {
      if (ct.includes('flac')) return '.flac';
      if (ct.includes('wav')) return '.wav';
      if (ct.includes('ogg')) return '.ogg';
      if (ct.includes('mp4')) return '.m4a';
      if (ct.includes('aac')) return '.aac';
      if (ct.includes('webm')) return '.webm';
      if (ct.includes('mpeg') || ct.includes('mp3')) return '.mp3';
    }
  }
  try {
    const ext = path.extname(new URL(rawUrl).pathname).toLowerCase();
    if (allowExts.has(ext)) return ext;
  } catch {}
  return isAudio ? '.mp3' : '.jpg';
}

function matchesRequestedWikimediaLicense(itemLicense = '', requestedLicense = '') {
  const lic = String(itemLicense || '').toLowerCase().trim();
  if (!lic || lic === 'cc') return false;
  if (/\b(?:gfdl|fair\s*use|non-?free|copyrighted|all\s*rights\s*reserved)\b/i.test(lic)) {
    return false;
  }
  const reqTokens = String(requestedLicense || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (/\bcc[\s-]*by\b/i.test(lic)) {
    if (reqTokens.length === 0) return true;
    const hasSa = /(?:^|[\s-])sa\b/i.test(lic);
    const hasNc = /(?:^|[\s-])nc\b/i.test(lic);
    const hasNd = /(?:^|[\s-])nd\b/i.test(lic);
    const parts = ['by'];
    if (hasNc) parts.push('nc');
    if (hasNd) parts.push('nd');
    if (hasSa) parts.push('sa');
    return reqTokens.includes(parts.join('-'));
  }
  if (/(?:cc0|cc-zero|public\s*domain|no\s*restrictions|\bpd\b|pd-)/i.test(lic)) {
    if (reqTokens.length === 0) return true;
    return reqTokens.includes('cc0') || reqTokens.includes('pdm');
  }
  return false;
}

async function fetchWikimediaFallbackImages({ query, limit = 6, license = '', fetchImpl, timeoutMs }) {
  const apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(query)}&gsrlimit=${Math.max(1, Math.min(12, limit))}&prop=imageinfo&iiprop=url|size|mime|extmetadata&format=json`;
  const guard = await safeFetchWithRedirectGuard(apiUrl, { fetchImpl, timeoutMs, accept: 'application/json' });
  if (!guard.ok || !guard.res?.ok) {
    const errReason = !guard.ok
      ? (guard.reason || 'wikimedia_fetch_failed')
      : `wikimedia_http_${guard.status || guard.res?.status || 'error'}`;
    await releaseGuard(guard);
    return { items: [], error: errReason };
  }
  let data;
  try {
    data = await readResponseJsonLimited(guard.res, MAX_API_JSON_BYTES, {
      timeoutMs: guard.remainingTimeoutMs || timeoutMs,
      signal: guard.signal,
    });
  } finally {
    guard.clearDeadline?.();
  }
  const pages = Object.values(data?.query?.pages || {});
  const out = [];
  for (const p of pages) {
    const info = Array.isArray(p?.imageinfo) ? p.imageinfo[0] : null;
    const urlCheck = validatePublicRefUrl(info?.url || '');
    if (!urlCheck.ok) continue;
    const infoMime = String(info?.mime || '').toLowerCase();
    if (infoMime && !ALLOWED_IMAGE_MIMES.has(infoMime)) continue;
    if (!infoMime && !isAllowedMediaContentType(urlCheck.url, '', 'images')) continue;
    const meta = info?.extmetadata || {};
    const itemLicense = sanitizeCreditText(meta.LicenseShortName?.value, 'CC', { stripHtml: true });
    if (!matchesRequestedWikimediaLicense(itemLicense, license)) continue;
    const creator = sanitizeCreditText(meta.Artist?.value, 'Wikimedia Contributor', { stripHtml: true, maxLen: 80 });
    const title = sanitizeCreditText(String(p?.title || '').replace(/^File:/i, ''), 'Media');
    out.push({
      id: String(p?.pageid || out.length + 1),
      mediaType: 'images',
      title,
      creator,
      license: itemLicense,
      licenseUrl: validatePublicRefUrl(meta.LicenseUrl?.value || '').url || '',
      url: urlCheck.url,
      thumbnail: '',
      durationMs: 0,
      width: Number(info?.width || 0),
      height: Number(info?.height || 0),
      attributionLine: `${title} by ${creator} (${itemLicense}, via Wikimedia Commons)`,
    });
  }
  return { items: out, error: '' };
}

/**
 * Queries Openverse REST API (with Wikimedia image fallback), optionally downloads vetted files, and returns credits.
 */
export async function searchOpenMedia(opts = {}) {
  const safe = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const {
    query = '',
    mediaType = 'images',
    license = 'cc0,pdm,by',
    limit = 6,
    aspectRatio = '',
    outDir = '',
    download = false,
    fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
  } = safe;
  const cleanQuery = String(query || '').trim();
  const cleanOutDir = String(outDir || '').trim();
  const safeLimit = clampInt(limit, 1, 20, 6);
  const safeTimeoutMs = clampInt(timeoutMs, 500, 60_000, 8000);
  if (!cleanQuery) {
    return { ok: false, error: 'empty_query', source: 'none', query: cleanQuery, items: [], downloadedFiles: [], footerLine: '', creditsMarkdown: '' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch_unavailable', source: 'none', query: cleanQuery, items: [], downloadedFiles: [], footerLine: '', creditsMarkdown: '' };
  }
  if (download && !cleanOutDir) {
    return {
      ok: false,
      error: 'missing_out_dir',
      source: 'none',
      query: cleanQuery,
      mediaType: mediaType === 'audio' ? 'audio' : 'images',
      items: [],
      downloadedFiles: [],
      footerLine: '',
      creditsMarkdown: '',
    };
  }

  const searchUrl = buildOpenverseSearchUrl({ query: cleanQuery, mediaType, license, pageSize: safeLimit, aspectRatio });
  let items = [];
  let source = 'openverse';
  const providerErrors = [];

  try {
    const guard = await safeFetchWithRedirectGuard(searchUrl, {
      fetchImpl,
      timeoutMs: safeTimeoutMs,
      accept: 'application/json',
    });
    try {
      if (guard.ok && guard.res?.ok) {
        const json = await readResponseJsonLimited(guard.res, MAX_API_JSON_BYTES, {
          timeoutMs: guard.remainingTimeoutMs || safeTimeoutMs,
          signal: guard.signal,
        });
        items = normalizeOpenverseResults(json, mediaType).slice(0, safeLimit);
      } else {
        providerErrors.push(
          !guard.ok
            ? (guard.reason || 'openverse_fetch_failed')
            : `openverse_http_${guard.status || guard.res?.status || 'error'}`
        );
        await guard.res?.body?.cancel?.().catch(() => {});
      }
    } finally {
      guard.clearDeadline?.();
    }
  } catch (err) {
    providerErrors.push(err?.message || 'openverse_error');
  }

  if (items.length === 0 && mediaType !== 'audio') {
    try {
      const wikiRes = await fetchWikimediaFallbackImages({ query: cleanQuery, limit: safeLimit, license, fetchImpl, timeoutMs: safeTimeoutMs });
      if (wikiRes.items.length > 0) {
        items = wikiRes.items;
        source = 'wikimedia_commons';
      } else if (wikiRes.error) {
        providerErrors.push(wikiRes.error);
      }
    } catch (err) {
      providerErrors.push(err?.message || 'wikimedia_error');
    }
  }

  const downloadedFiles = [];
  const downloadErrors = [];
  let fsError = '';
  if (download && cleanOutDir && items.length > 0) {
    let absOut = '';
    try {
      absOut = path.resolve(cleanOutDir);
      fs.mkdirSync(absOut, { recursive: true });
    } catch (err) {
      fsError = `out_dir_error:${err?.code || err?.message || 'mkdir_failed'}`;
    }
    if (!fsError) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        let assetGuard = null;
        try {
          assetGuard = await safeFetchWithRedirectGuard(item.url, { fetchImpl, timeoutMs: safeTimeoutMs });
          if (!assetGuard.ok || !assetGuard.res?.ok) {
            downloadErrors.push({
              url: item.url,
              reason: !assetGuard.ok
                ? (assetGuard.reason || 'fetch_failed')
                : `http_${assetGuard.status || assetGuard.res?.status || 'error'}`,
            });
            await releaseGuard(assetGuard);
            continue;
          }
          const ct = String(assetGuard.res.headers?.get?.('content-type') || '').toLowerCase();
          const resolvedUrl = assetGuard.finalUrl || item.url;
          if (!isAllowedMediaContentType(resolvedUrl, ct, mediaType)) {
            downloadErrors.push({
              url: item.url,
              reason: `disallowed_content_type:${ct || 'unknown'}`,
            });
            await releaseGuard(assetGuard);
            continue;
          }
          const buf = await readResponseBufferLimited(assetGuard.res, MAX_MEDIA_BYTES + 1, {
            timeoutMs: assetGuard.remainingTimeoutMs || safeTimeoutMs,
            signal: assetGuard.signal,
          });
          if (buf.length === 0 || buf.length > MAX_MEDIA_BYTES) {
            downloadErrors.push({
              url: item.url,
              reason: buf.length === 0 ? 'empty_response' : 'size_limit_exceeded',
            });
            continue;
          }
          const ext = inferMediaExt(resolvedUrl, ct, mediaType);
          const fileName = `${String(i + 1).padStart(2, '0')}-${slugifyFilePart(item.title, 'asset')}${ext}`;
          const destPath = path.join(absOut, fileName);
          fs.writeFileSync(destPath, buf);
          item.localPath = destPath;
          downloadedFiles.push(destPath);
        } catch (err) {
          downloadErrors.push({
            url: item.url,
            reason: err?.message || 'download_error',
          });
        } finally {
          assetGuard?.clearDeadline?.();
        }
      }
    }
  }

  const creditItems = download && cleanOutDir ? items.filter((x) => x.localPath) : items;
  const credits = formatCreditsFooterLine(creditItems);
  if (download && cleanOutDir && !fsError && downloadedFiles.length > 0 && credits.creditsMarkdown) {
    try {
      fs.writeFileSync(path.join(path.resolve(cleanOutDir), 'CREDITS.md'), credits.creditsMarkdown, 'utf8');
    } catch (err) {
      fsError = `credits_write_error:${err?.code || err?.message || 'write_failed'}`;
    }
  }

  const downloadFailedAll = Boolean(download && cleanOutDir && !fsError && items.length > 0 && downloadedFiles.length === 0);
  const ok = items.length > 0 && !downloadFailedAll && !fsError;
  const error = fsError
    || (downloadFailedAll
      ? 'all_downloads_failed'
      : (items.length === 0 && providerErrors.length > 0 ? providerErrors.join('; ') : ''));

  return {
    ok,
    ...(error ? { error } : {}),
    ...(downloadErrors.length > 0 ? { downloadErrors } : {}),
    source,
    query: cleanQuery,
    mediaType: mediaType === 'audio' ? 'audio' : 'images',
    items,
    downloadedFiles,
    ...credits,
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node fetch-open-media.mjs <query> [--type images|audio] [--license cc0,pdm,by] [--limit 6] [--aspect-ratio <ratio>] [--out <dir>] [--json]');
    process.exit(0);
  }
  let query = '';
  let mediaType = 'images';
  let license = 'cc0,pdm,by';
  let limit = 6;
  let aspectRatio = '';
  let outDir = '';
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--query' && i + 1 < args.length && !args[i + 1].startsWith('-')) query = args[++i];
    else if (a === '--type' && i + 1 < args.length && !args[i + 1].startsWith('-')) mediaType = args[++i];
    else if (a === '--license' && i + 1 < args.length && !args[i + 1].startsWith('-')) license = args[++i];
    else if (a === '--limit' && i + 1 < args.length && !args[i + 1].startsWith('-')) {
      const parsedLimit = Number(args[++i]);
      if (Number.isFinite(parsedLimit)) limit = parsedLimit;
    }
    else if (a === '--aspect-ratio' && i + 1 < args.length && !args[i + 1].startsWith('-')) aspectRatio = args[++i];
    else if (a === '--out' && i + 1 < args.length && !args[i + 1].startsWith('-')) outDir = args[++i];
    else if (a === '--json') asJson = true;
    else if (!a.startsWith('-') && !query) query = a;
  }

  const res = await searchOpenMedia({ query, mediaType, license, limit, aspectRatio, outDir, download: Boolean(outDir) });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`🌐 [OpenMedia/${res.source}] "${res.query}" -> ${res.items.length} results`);
    for (const item of res.items) {
      console.log(`  - ${item.attributionLine} -> ${item.localPath || item.url}`);
    }
    if (!res.ok && res.error) {
      console.error(`❌ [OpenMedia] Error: ${res.error}`);
    }
    if (res.footerLine) console.log(`\n${res.footerLine}`);
  }
  if (!res.ok) process.exit(1);
}
