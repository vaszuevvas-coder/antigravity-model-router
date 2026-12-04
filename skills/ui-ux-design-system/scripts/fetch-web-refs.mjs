#!/usr/bin/env node
/**
 * @file fetch-web-refs.mjs
 * @description Zero-LLM token-efficient pipeline for open UI/UX web design references:
 *   1) Strict public URL & SSRF validation + non-bypass challenge/login/CAPTCHA detection;
 *   2) Platform fast-paths (CodePen /image/large.png + oEmbed) & HTTP og:image / CSS metadata;
 *   3) Dembrandt / DESIGN.md-style deterministic CSS token extraction (colors, fonts, radii, blur, motion);
 *   4) 7-day SHA-1 disk cache (.cache/web-refs/) + local headless Edge/Chrome screenshot fallback;
 *   5) Direct integration with build-showroom.mjs and optional local Ollama distillation.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeLang, readActiveUiLanguage } from '../../../core/i18n.mjs';
import {
  findHeadlessBrowserExecutable,
  generateShowroomHtml,
  generateShowroomVisualPreviews,
  openFileInDefaultBrowser,
  renderVariantPreviewPngBuffer,
} from './build-showroom.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CACHE_DIR = path.resolve(__dirname, '..', '..', '..', '.cache', 'web-refs');
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_CSS_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CSS_SCAN_CHARS = 350_000;

const GENERIC_FONT_SET = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  '-apple-system',
  'blinkmacsystemfont',
  'segoe ui',
  'roboto',
  'helvetica neue',
  'arial',
  'noto sans',
  'apple color emoji',
  'segoe ui emoji',
  'segoe ui symbol',
  'inherit',
  'initial',
  'unset',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
]);

function isPrivateOrLoopbackIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 127 || a === 0 || a === 10 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv6Groups(rawHost = '') {
  const noZone = String(rawHost || '').split('%')[0].toLowerCase();
  if (!noZone.includes(':')) return null;
  const dblParts = noZone.split('::');
  if (dblParts.length > 2) return null;

  const parseSegmentList = (segStr) => {
    if (!segStr) return [];
    const parts = segStr.split(':');
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p) return null;
      if (p.includes('.')) {
        if (i !== parts.length - 1) return null;
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(p);
        if (!m) return null;
        const octs = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
        if (octs.some((o) => o > 255)) return null;
        out.push((octs[0] << 8) | octs[1], (octs[2] << 8) | octs[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
        out.push(parseInt(p, 16));
      }
    }
    return out;
  };

  const head = parseSegmentList(dblParts[0]);
  if (!head) return null;
  if (dblParts.length === 1) {
    return head.length === 8 ? head : null;
  }
  const tail = parseSegmentList(dblParts[1]);
  if (!tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

function groupsToIpv4(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function isPrivateOrLoopbackHost(rawHost = '') {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (isPrivateOrLoopbackIpv4(host)) return true;
  if (host === '::1' || host === '::') return true;
  const groups = parseIpv6Groups(host);
  if (groups) {
    const isZero6 = groups.slice(0, 7).every((g) => g === 0) && groups[7] <= 1;
    if (isZero6) return true;
    // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    if ((groups[0] & 0xff00) === 0xff00) return true;
    // IPv4-compatible ::/96, IPv4-mapped ::ffff:0:0/96, IPv4-translated ::ffff:0:0:0/96
    const p5 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0;
    if (p5 && ((groups[4] === 0 && groups[5] === 0) || (groups[4] === 0 && groups[5] === 0xffff) || (groups[4] === 0xffff && groups[5] === 0))) {
      if (isPrivateOrLoopbackIpv4(groupsToIpv4(groups[6], groups[7]))) return true;
    }
    // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
    if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
      if (groups[2] === 1) return true;
      if (groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
        if (isPrivateOrLoopbackIpv4(groupsToIpv4(groups[6], groups[7]))) return true;
      }
    }
    // 6to4 2002::/16 embedding IPv4 in groups[1], groups[2]
    if (groups[0] === 0x2002) {
      if (isPrivateOrLoopbackIpv4(groupsToIpv4(groups[1], groups[2]))) return true;
    }
    return false;
  }
  if (/^(?:fc|fd)[0-9a-f]{2}:|^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return false;
}

/**
 * Validates that an external design reference URL is strictly public http(s) and non-SSRF.
 * @param {string} rawUrl
 * @returns {{ ok: boolean, url: string, host: string, hostname: string, reason?: string }}
 */
export function validatePublicRefUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, url: '', host: '', hostname: '', reason: 'invalid_url' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
    return { ok: false, url: '', host: '', hostname: '', reason: 'invalid_url' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, url: '', host: '', hostname: '', reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, url: '', host: '', hostname: '', reason: 'unsupported_scheme' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, url: '', host: '', hostname: '', reason: 'credentials_disallowed' };
  }
  const normHostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const host = normHostname.replace(/^www\./, '');
  if (isPrivateOrLoopbackHost(normHostname)) {
    return { ok: false, url: '', host, hostname: normHostname, reason: 'ssrf_private_host' };
  }
  return { ok: true, url: parsed.href, host, hostname: normHostname };
}

/**
 * Detects CAPTCHA, anti-bot gates, HTTP blocks, or login/paywall redirects.
 * Never attempts to solve or bypass any gate.
 * @param {{ status?: number, html?: string, finalUrl?: string }} [params]
 * @returns {{ blocked: boolean, reason: string }}
 */
export function detectAccessChallenge(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const { status = 200, html = '', finalUrl = '' } = safeOpts;
  const code = Number(status || 200);
  if (code === 401 || code === 407) {
    return { blocked: true, reason: 'auth_or_paywall' };
  }
  if (code === 403 || code === 429 || code === 451) {
    return { blocked: true, reason: `http_blocked_${code}` };
  }

  if (finalUrl) {
    try {
      const parsed = new URL(String(finalUrl));
      if (/\/(?:login|signin|sign-in|auth|paywall|subscribe|account\/login|challenge|cdn-cgi\/challenge)(?:\/|$)/i.test(parsed.pathname)) {
        return { blocked: true, reason: 'auth_or_paywall' };
      }
    } catch {}
  }

  const snippet = String(html || '').slice(0, 64_000);
  const titleMatch = /<title[^>]*>([^<]{0,200})<\/title>/i.exec(snippet);
  const titleText = titleMatch ? titleMatch[1] : '';
  if (/(?:just a moment|attention required!\s*\|\s*cloudflare|checking your browser)/i.test(titleText)) {
    return { blocked: true, reason: 'captcha_or_antibot' };
  }
  if (
    /(?:cf-turnstile|cf-chl-bypass|_cf_chl_opt|<altcha-widget|verify you are human|подтвердите, что вы человек|enable javascript and cookies to continue)/i.test(snippet) ||
    /class=["'][^"']{0,120}(?:g-recaptcha|h-captcha|cf-turnstile)[^"']{0,120}["']/i.test(snippet)
  ) {
    return { blocked: true, reason: 'captcha_or_antibot' };
  }

  return { blocked: false, reason: '' };
}

/**
 * Resolves platform-specific direct preview image / metadata API URLs without spinning up a browser.
 * @param {string} safeUrl
 * @returns {{ platform: 'codepen'|'generic', directImageUrl: string, oembedUrl: string }}
 */
export function resolveDirectPlatformPreview(safeUrl) {
  const str = String(safeUrl || '');
  const codepenMatch = /^https?:\/\/(?:www\.)?codepen\.io\/([a-zA-Z0-9_-]+)\/(?:pen|full|details|debug)\/([a-zA-Z0-9_-]+)/i.exec(str);
  if (codepenMatch) {
    const user = codepenMatch[1];
    const slug = codepenMatch[2];
    const canonicalPenUrl = `https://codepen.io/${user}/pen/${slug}`;
    return {
      platform: 'codepen',
      directImageUrl: `${canonicalPenUrl}/image/large.png`,
      oembedUrl: `https://codepen.io/api/oembed?format=json&url=${encodeURIComponent(canonicalPenUrl)}`,
    };
  }
  return { platform: 'generic', directImageUrl: '', oembedUrl: '' };
}

function decodeBasicHtmlEntities(text = '') {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaContent(headHtml, attrName, attrValues) {
  const tagRe = /<meta\b([^>]{1,600})>/gi;
  let m;
  while ((m = tagRe.exec(headHtml)) !== null) {
    const attrs = m[1];
    const nameMatch = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]{1,120})"|'([^']{1,120})'|([^\\s>]{1,120}))`, 'i').exec(attrs);
    const key = (nameMatch?.[1] || nameMatch?.[2] || nameMatch?.[3] || '').trim().toLowerCase();
    if (!attrValues.includes(key)) continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]{0,1000})"|'([^']{0,1000})'|([^\s>]{1,500}))/i.exec(attrs);
    const val = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? '';
    if (val) return decodeBasicHtmlEntities(val);
  }
  return '';
}

function normalizeHexOrRgbToHex(rawColor = '') {
  const s = String(rawColor || '').trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  if (/^#[0-9a-f]{4}$/.test(s)) {
    const alpha = parseInt(`${s[4]}${s[4]}`, 16) / 255;
    if (!Number.isFinite(alpha) || alpha <= 0.05) return '';
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{8}$/.test(s)) {
    const alpha = parseInt(s.slice(7, 9), 16) / 255;
    if (!Number.isFinite(alpha) || alpha <= 0.05) return '';
    return s.slice(0, 7);
  }

  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (rgbMatch) {
    if (rgbMatch[4] !== undefined) {
      const alphaRaw = rgbMatch[4];
      const alpha = alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
      if (!Number.isFinite(alpha) || alpha <= 0.05) return '';
    }
    const r = Math.min(255, Number(rgbMatch[1]));
    const g = Math.min(255, Number(rgbMatch[2]));
    const b = Math.min(255, Number(rgbMatch[3]));
    return `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
  }
  return '';
}

function hexToRgbTuple(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

function computeColorMetrics(hex) {
  const rgb = hexToRgbTuple(hex);
  if (!rgb) return { L: 0.5, S: 0, rgb: [128, 128, 128] };
  const [r, g, b] = rgb.map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const S = max === 0 ? 0 : d / max;
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return { L, S, rgb };
}

function colorDistance(rgbA, rgbB) {
  const dr = rgbA[0] - rgbB[0];
  const dg = rgbA[1] - rgbB[1];
  const db = rgbA[2] - rgbB[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Extracts metadata and Dembrandt / DESIGN.md-style CSS design tokens from raw HTML & CSS.
 * @param {string} [html='']
 * @param {string} [extraCss='']
 * @returns {{ meta: object, tokens: object }}
 */
export function extractDesignTokensFromHtmlAndCss(html = '', extraCss = '') {
  const htmlStr = String(html || '');
  const headSlice = htmlStr.slice(0, 120_000);

  const rawTitleTag = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(headSlice)?.[1] || '';
  const title = extractMetaContent(headSlice, 'property', ['og:title']) ||
    extractMetaContent(headSlice, 'name', ['twitter:title']) ||
    decodeBasicHtmlEntities(rawTitleTag);
  const description = extractMetaContent(headSlice, 'property', ['og:description']) ||
    extractMetaContent(headSlice, 'name', ['description', 'twitter:description']);
  const ogImage = extractMetaContent(headSlice, 'property', ['og:image', 'og:image:secure_url']) ||
    extractMetaContent(headSlice, 'name', ['twitter:image', 'twitter:image:src']);
  const themeColor = normalizeHexOrRgbToHex(extractMetaContent(headSlice, 'name', ['theme-color']));

  const stylesheetHrefs = [];
  const linkRe = /<link\b([^>]{1,600})>/gi;
  let linkMatch;
  while ((linkMatch = linkRe.exec(headSlice)) !== null && stylesheetHrefs.length < 2) {
    const attrs = linkMatch[1];
    if (!/\brel\s*=\s*(?:"[^"]*stylesheet[^"]*"|'[^']*stylesheet[^']*'|stylesheet\b)/i.test(attrs)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]{1,500})"|'([^']{1,500})'|([^\s>]{1,500}))/i.exec(attrs);
    const href = hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '';
    if (href && !href.startsWith('data:')) {
      stylesheetHrefs.push(decodeBasicHtmlEntities(href));
    }
  }

  const styleChunks = [];
  const styleBlockRe = /<style\b[^>]{0,120}>([\s\S]{1,120000}?)<\/style>/gi;
  let sm;
  while ((sm = styleBlockRe.exec(htmlStr)) !== null && styleChunks.length < 12) {
    styleChunks.push(sm[1]);
  }
  const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]{1,600})"|'([^']{1,600})')/gi;
  let im;
  while ((im = inlineStyleRe.exec(headSlice)) !== null && styleChunks.length < 60) {
    styleChunks.push(im[1] || im[2] || '');
  }

  const extraCssStr = extraCss ? String(extraCss).slice(0, MAX_CSS_SCAN_CHARS) : '';
  const extraReserved = extraCssStr ? Math.min(extraCssStr.length, Math.floor(MAX_CSS_SCAN_CHARS / 2)) : 0;
  const inlineBudget = extraCssStr ? Math.max(0, MAX_CSS_SCAN_CHARS - extraReserved - 1) : MAX_CSS_SCAN_CHARS;
  const inlineCssText = styleChunks.join('\n').slice(0, inlineBudget);
  const cssText = extraCssStr ? `${inlineCssText}\n${extraCssStr}`.slice(0, MAX_CSS_SCAN_CHARS) : inlineCssText;

  // 1. Semantic CSS custom properties
  const cssVars = [];
  const seenVarNames = new Set();
  const varRe = /(--[a-zA-Z0-9_-]{2,48})\s*:\s*([^;}{]{1,90})/g;
  let vm;
  while ((vm = varRe.exec(cssText)) !== null && cssVars.length < 10) {
    const name = vm[1].trim();
    const val = vm[2].trim();
    if (!seenVarNames.has(name) && val) {
      seenVarNames.add(name);
      cssVars.push(`${name}: ${val}`);
    }
  }

  // 2. Color extraction & perceptual clustering
  const colorCounts = new Map();
  const addColorCount = (hex, weight = 1) => {
    if (!hex) return;
    colorCounts.set(hex, (colorCounts.get(hex) || 0) + weight);
  };
  if (themeColor) addColorCount(themeColor, 5);

  const colorTokenRe = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*[,/]\s*[\d.]{1,6}%?)?\s*\)/g;
  let cm;
  while ((cm = colorTokenRe.exec(cssText)) !== null) {
    addColorCount(normalizeHexOrRgbToHex(cm[0]), 1);
  }

  const sortedColors = Array.from(colorCounts.entries()).sort((a, b) => b[1] - a[1]);
  const clustered = [];
  for (const [hex, count] of sortedColors) {
    const metrics = computeColorMetrics(hex);
    const duplicate = clustered.some((item) => colorDistance(item.rgb, metrics.rgb) < 18);
    if (!duplicate) {
      clustered.push({ hex, count, ...metrics });
    }
    if (clustered.length >= 16) break;
  }

  const varBgHints = new Set();
  const varAccentHints = new Set();
  for (const entry of cssVars) {
    const [k, v] = entry.split(/:\s*(.+)/);
    const hex = normalizeHexOrRgbToHex(v || '');
    if (!hex) continue;
    if (/^--(?:bg|canvas|surface|paper|ground)/i.test(k)) varBgHints.add(hex);
    if (/^--(?:accent|primary|brand|cta|highlight)/i.test(k)) varAccentHints.add(hex);
  }

  const surfaces = [];
  const accents = [];
  for (const c of clustered) {
    if (surfaces.length < 3 && (varBgHints.has(c.hex) || c.L >= 0.82 || c.L <= 0.18)) {
      surfaces.push(c.hex);
    }
    if (accents.length < 3 && (varAccentHints.has(c.hex) || (c.S >= 0.28 && c.L > 0.08 && c.L < 0.90))) {
      accents.push(c.hex);
    }
  }
  const palette = clustered.slice(0, 6).map((c) => c.hex);

  // 3. Fonts
  const fontCounts = new Map();
  const fontRe = /font-family\s*:\s*([^;}{]{1,140})/gi;
  let fm;
  while ((fm = fontRe.exec(cssText)) !== null) {
    const parts = fm[1].split(',');
    for (const part of parts) {
      const cleaned = part.trim().replace(/^["']|["']$/g, '').trim();
      if (!cleaned || /^var\(/i.test(cleaned) || GENERIC_FONT_SET.has(cleaned.toLowerCase())) continue;
      fontCounts.set(cleaned, (fontCounts.get(cleaned) || 0) + 1);
      break;
    }
  }
  const fontFamilies = Array.from(fontCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name]) => name);

  // 4. Radii, glass blur, shadows, motion curves
  const radiusCounts = new Map();
  const radiusRe = /border-radius\s*:\s*([^;}{]{1,48})/gi;
  let rm;
  while ((rm = radiusRe.exec(cssText)) !== null) {
    const val = rm[1].trim().replace(/\s*!important$/i, '');
    if (val && val !== '0' && val !== '0px' && !/^var\(/i.test(val)) {
      radiusCounts.set(val, (radiusCounts.get(val) || 0) + 1);
    }
  }
  const radii = Array.from(radiusCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([val]) => val);

  const blurMatch = /(?:backdrop-filter|-webkit-backdrop-filter)\s*:\s*([^;}{]{1,80})/i.exec(cssText);
  const glassBlur = blurMatch && /blur\(/i.test(blurMatch[1]) ? blurMatch[1].trim() : '';

  const shadows = [];
  const shadowRe = /box-shadow\s*:\s*([^;}{]{4,120})/gi;
  let shm;
  while ((shm = shadowRe.exec(cssText)) !== null && shadows.length < 2) {
    const val = shm[1].trim();
    if (val !== 'none' && !shadows.includes(val)) shadows.push(val);
  }

  const motion = [];
  const motionRe = /(cubic-bezier\(\s*[-0-9.,\s]{3,40}\))/gi;
  let mm;
  while ((mm = motionRe.exec(cssText)) !== null && motion.length < 2) {
    const curve = mm[1].replace(/\s+/g, ' ').trim();
    if (!motion.includes(curve)) motion.push(curve);
  }

  return {
    meta: {
      title,
      description,
      ogImage,
      themeColor,
      stylesheetHrefs,
    },
    tokens: {
      cssVars,
      palette,
      surfaces,
      accents,
      fontFamilies,
      radii,
      glassBlur,
      shadows,
      motion,
    },
  };
}

/**
 * Formats extracted tokens into a concise Russian summary (<= 220 chars) for notes & preview cards.
 * @param {object} [tokens={}]
 * @returns {string}
 */
export function formatTokensNotesRu(tokens = {}, opts = {}) {
  const safeTokens = tokens && typeof tokens === 'object' ? tokens : {};
  const langArg = typeof opts === 'string' ? opts : opts?.lang;
  const isEn = normalizeLang(langArg || readActiveUiLanguage(), 'en') === 'en';
  const parts = [];
  const palette = Array.isArray(safeTokens.palette) ? safeTokens.palette : [];
  const accents = Array.isArray(safeTokens.accents) ? safeTokens.accents : [];
  const surfaces = Array.isArray(safeTokens.surfaces) ? safeTokens.surfaces : [];
  const fonts = Array.isArray(safeTokens.fontFamilies) ? safeTokens.fontFamilies : [];
  const radii = Array.isArray(safeTokens.radii) ? safeTokens.radii : [];

  const colorList = (surfaces.length > 0 ? surfaces.slice(0, 2) : palette.slice(0, 2));
  if (colorList.length > 0 || accents.length > 0) {
    const baseStr = colorList.join(', ');
    const accStr = accents[0] ? (baseStr ? (isEn ? `, accent ${accents[0]}` : `, акцент ${accents[0]}`) : accents[0]) : '';
    parts.push(`${isEn ? 'Palette' : 'Палитра'}: ${baseStr}${accStr}`);
  }
  if (fonts.length > 0) parts.push(`${isEn ? 'Fonts' : 'Шрифты'}: ${fonts.slice(0, 2).join(', ')}`);
  if (radii.length > 0) parts.push(`${isEn ? 'Radius' : 'Скругления'}: ${radii.slice(0, 2).join(', ')}`);
  if (safeTokens.glassBlur) parts.push(`${isEn ? 'Glass' : 'Стекло'}: ${safeTokens.glassBlur}`);
  if (Array.isArray(safeTokens.motion) && safeTokens.motion[0]) parts.push(`${isEn ? 'Motion' : 'Анимация'}: ${safeTokens.motion[0]}`);

  const full = parts.join(' • ');
  if (full.length <= 220) return full;
  return `${full.slice(0, 217)}...`;
}

function detectImageExtensionFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  // GIF: GIF8
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif';
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return '.webp';
  }
  return '';
}

const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

function normalizePositiveTimeoutMs(raw, maxMs = 60_000) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.min(maxMs, MAX_SAFE_TIMEOUT_MS), Math.floor(n));
}

export async function readResponseBufferLimited(res, maxBytes, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const timeoutMs = normalizePositiveTimeoutMs(safeOpts.timeoutMs, 60_000);
  const externalSignal = safeOpts.signal || null;

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    let timedOut = false;
    let abortedBySignal = false;
    let timer = null;
    const onTimeout = () => {
      timedOut = true;
      void reader.cancel().catch(() => {});
    };
    const onAbort = () => {
      abortedBySignal = true;
      void reader.cancel().catch(() => {});
    };
    try {
      if (externalSignal) {
        if (externalSignal.aborted) {
          await reader.cancel().catch(() => {});
          const err = new Error('Response body read aborted');
          err.name = 'AbortError';
          throw err;
        }
        externalSignal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timer = setTimeout(onTimeout, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      while (true) {
        const { done, value } = await reader.read();
        if (abortedBySignal || timedOut) {
          const err = new Error(abortedBySignal ? 'Response body read aborted' : 'Response body read timed out');
          err.name = 'AbortError';
          throw err;
        }
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value.byteLength >= remaining) {
          chunks.push(Buffer.from(value.byteLength === remaining ? value : value.subarray(0, remaining)));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(Buffer.from(value));
        total += value.byteLength;
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
      try { reader.releaseLock?.(); } catch {}
    }
    return Buffer.concat(chunks, total);
  }

  const hasArrayBuffer = typeof res?.arrayBuffer === 'function';
  const hasText = typeof res?.text === 'function';
  if (!hasArrayBuffer && !hasText) {
    throw new TypeError('Response does not provide body, arrayBuffer(), or text()');
  }
  if (externalSignal?.aborted) {
    const err = new Error('Response body read aborted');
    err.name = 'AbortError';
    throw err;
  }
  let timer = null;
  let onSignalAbort = null;
  const readPromise = hasArrayBuffer
    ? Promise.resolve(res.arrayBuffer()).then((ab) => Buffer.from(ab))
    : Promise.resolve(res.text()).then((txt) => Buffer.from(String(txt ?? ''), 'utf8'));
  void readPromise.catch(() => {});
  const raceList = [readPromise];
  if (externalSignal) {
    raceList.push(
      new Promise((_, reject) => {
        onSignalAbort = () => {
          const err = new Error('Response body read aborted');
          err.name = 'AbortError';
          reject(err);
        };
        externalSignal.addEventListener('abort', onSignalAbort, { once: true });
      })
    );
  }
  if (timeoutMs > 0) {
    raceList.push(
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error('Response body read timed out');
          err.name = 'AbortError';
          reject(err);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      })
    );
  }
  try {
    const buf = await Promise.race(raceList);
    if (buf.length > maxBytes) {
      return buf.subarray(0, maxBytes);
    }
    return buf;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onSignalAbort) externalSignal.removeEventListener('abort', onSignalAbort);
  }
}

export async function readResponseJsonLimited(res, maxBytes = 2 * 1024 * 1024, opts = {}) {
  if (!res?.body && typeof res?.arrayBuffer !== 'function' && typeof res?.text !== 'function' && typeof res?.json === 'function') {
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const timeoutMs = normalizePositiveTimeoutMs(safeOpts.timeoutMs, 60_000);
    const externalSignal = safeOpts.signal || null;
    if (externalSignal?.aborted) {
      const err = new Error('JSON response read aborted');
      err.name = 'AbortError';
      throw err;
    }
    let timer = null;
    let onSignalAbort = null;
    const jsonPromise = Promise.resolve(res.json());
    void jsonPromise.catch(() => {});
    const race = [jsonPromise];
    if (externalSignal) {
      race.push(
        new Promise((_, reject) => {
          onSignalAbort = () => {
            const err = new Error('JSON response read aborted');
            err.name = 'AbortError';
            reject(err);
          };
          externalSignal.addEventListener('abort', onSignalAbort, { once: true });
        })
      );
    }
    if (timeoutMs > 0) {
      race.push(
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error('JSON response read timed out');
            err.name = 'AbortError';
            reject(err);
          }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        })
      );
    }
    try {
      return await Promise.race(race);
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && onSignalAbort) externalSignal.removeEventListener('abort', onSignalAbort);
    }
  }
  const buf = await readResponseBufferLimited(res, maxBytes + 1, opts);
  if (buf.length > maxBytes) {
    await res?.body?.cancel?.().catch(() => {});
    throw new Error('JSON response exceeds size limit');
  }
  return JSON.parse(buf.toString('utf8'));
}

async function verifyResolvedHostIsPublic(rawUrl, lookupFn, remainingMs) {
  let cleanHost = '';
  try {
    cleanHost = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (!cleanHost) return { ok: false, reason: 'invalid_url' };
  if (net.isIP(cleanHost) !== 0) {
    return isPrivateOrLoopbackHost(cleanHost)
      ? { ok: false, reason: 'ssrf_private_ip_dns' }
      : { ok: true };
  }
  let timer = null;
  try {
    const lookupPromise = Promise.resolve(lookupFn(cleanHost));
    const records = await Promise.race([
      lookupPromise,
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error('dns_timeout')), Math.max(100, Math.min(3000, remainingMs)));
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    const list = Array.isArray(records) ? records : (records ? [records] : []);
    if (list.length === 0) return { ok: false, reason: 'dns_lookup_failed' };
    for (const rec of list) {
      const addr = String(rec?.address || '').trim();
      if (!addr || isPrivateOrLoopbackHost(addr)) {
        return { ok: false, reason: 'ssrf_private_ip_dns' };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'dns_lookup_failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function safeFetchWithRedirectGuard(rawUrl, rawOpts = {}) {
  const safeOpts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const fetchImpl = safeOpts.fetchImpl !== undefined ? safeOpts.fetchImpl : globalThis.fetch;
  const hasCustomLookup = typeof safeOpts.lookupImpl === 'function';
  const shouldCheckDns = hasCustomLookup || fetchImpl === globalThis.fetch;
  const lookupFn = hasCustomLookup
    ? safeOpts.lookupImpl
    : (h) => dns.lookup(h, { all: true });
  const rawTimeout = Number(safeOpts.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(60_000, Math.floor(rawTimeout)) : 5000;
  const accept = safeOpts.accept || '*/*';
  const maxRedirects = Number.isFinite(Number(safeOpts.maxRedirects)) ? Math.max(0, Math.floor(Number(safeOpts.maxRedirects))) : 3;

  if (typeof fetchImpl !== 'function') {
    return { ok: false, blocked: false, reason: 'fetch_unavailable', status: 0, finalUrl: rawUrl, res: null };
  }

  let currentUrl = rawUrl;
  const overallDeadline = Date.now() + timeoutMs;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const v = validatePublicRefUrl(currentUrl);
    if (!v.ok) {
      return { ok: false, blocked: true, reason: v.reason || 'invalid_url', status: 0, finalUrl: currentUrl, res: null };
    }
    const remainingMs = Math.max(1, overallDeadline - Date.now());
    if (shouldCheckDns) {
      const dnsVerdict = await verifyResolvedHostIsPublic(v.url, lookupFn, remainingMs);
      if (!dnsVerdict.ok) {
        return { ok: false, blocked: true, reason: dnsVerdict.reason || 'ssrf_private_ip_dns', status: 0, finalUrl: v.url, res: null };
      }
    }
    const fetchRemainingMs = Math.max(1, overallDeadline - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchRemainingMs);
    if (typeof timer.unref === 'function') timer.unref();
    let res;
    try {
      res = await fetchImpl(v.url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: accept,
          'User-Agent': 'Mozilla/5.0 (compatible; AntigravityDesignRefBot/1.0)',
        },
      });
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, blocked: false, reason: err?.name === 'AbortError' ? 'timeout' : 'network_error', status: 0, finalUrl: v.url, res: null };
    }

    const status = Number(res?.status || 0);
    if (status >= 300 && status < 400) {
      clearTimeout(timer);
      const loc = res?.headers?.get?.('location') || '';
      await res?.body?.cancel?.().catch(() => {});
      if (!loc || hop >= maxRedirects) {
        return { ok: false, blocked: true, reason: 'redirect_limit_or_empty', status, finalUrl: v.url, res: null };
      }
      let nextUrl = '';
      try {
        nextUrl = new URL(loc, v.url).href;
      } catch {
        return { ok: false, blocked: true, reason: 'invalid_redirect', status, finalUrl: v.url, res: null };
      }
      const nextChallenge = detectAccessChallenge({ status: 200, finalUrl: nextUrl });
      if (nextChallenge.blocked) {
        return { ok: false, blocked: true, reason: nextChallenge.reason, status, finalUrl: nextUrl, res: null };
      }
      currentUrl = nextUrl;
      continue;
    }

    const reportedUrl = res?.url ? String(res.url) : v.url;
    if (res?.url) {
      const repValid = validatePublicRefUrl(reportedUrl);
      if (!repValid.ok) {
        clearTimeout(timer);
        await res?.body?.cancel?.().catch(() => {});
        return { ok: false, blocked: true, reason: repValid.reason || 'ssrf_redirect', status, finalUrl: reportedUrl, res: null };
      }
      if (shouldCheckDns && repValid.hostname !== v.hostname) {
        const repDns = await verifyResolvedHostIsPublic(reportedUrl, lookupFn, Math.max(1, overallDeadline - Date.now()));
        if (!repDns.ok) {
          clearTimeout(timer);
          await res?.body?.cancel?.().catch(() => {});
          return { ok: false, blocked: true, reason: repDns.reason || 'ssrf_private_ip_dns', status, finalUrl: reportedUrl, res: null };
        }
      }
    }
    return {
      ok: true,
      blocked: false,
      reason: '',
      status,
      finalUrl: reportedUrl,
      res,
      signal: controller.signal,
      remainingTimeoutMs: Math.max(1, overallDeadline - Date.now()),
      clearDeadline: () => clearTimeout(timer),
    };
  }
  return { ok: false, blocked: true, reason: 'redirect_loop', status: 0, finalUrl: currentUrl, res: null };
}

function resolveAbsoluteCandidateUrl(candidate, baseUrl) {
  if (!candidate) return '';
  try {
    return new URL(String(candidate).trim(), baseUrl).href;
  } catch {
    return '';
  }
}

export function buildSafeHeadlessScreenshotArgs({ hostname, resolvedIp, tmpProfileDir, outPngPath, targetUrl }) {
  const formattedIp = resolvedIp && resolvedIp.includes(':') && !resolvedIp.startsWith('[')
    ? `[${resolvedIp}]`
    : resolvedIp;
  const hostRule = hostname && formattedIp
    ? `MAP ${hostname} ${formattedIp}, MAP * ~NOTFOUND`
    : 'MAP * ~NOTFOUND';
  return [
    '--headless',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--blink-settings=scriptEnabled=false',
    `--host-resolver-rules=${hostRule}`,
    `--user-data-dir=${tmpProfileDir}`,
    '--window-size=1280,800',
    `--screenshot=${outPngPath}`,
    targetUrl,
  ];
}

function isValidPngFile(filePath, minBytes = 1000) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size <= minBytes) return false;
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 12) return false;
    return (
      detectImageExtensionFromBuffer(header) === '.png' &&
      header[4] === 0x0d &&
      header[5] === 0x0a &&
      header[6] === 0x1a &&
      header[7] === 0x0a
    );
  } finally {
    fs.closeSync(fd);
  }
}

export async function tryCaptureHeadlessScreenshot(targetUrl, outPngPath, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const browserExe = typeof safeOpts.browserExe === 'string' && safeOpts.browserExe.trim()
    ? safeOpts.browserExe.trim()
    : findHeadlessBrowserExecutable();
  if (!browserExe) return false;
  const spawnFn = typeof safeOpts.spawnImpl === 'function' ? safeOpts.spawnImpl : spawn;
  const execFileSyncFn = typeof safeOpts.execFileSyncImpl === 'function' ? safeOpts.execFileSyncImpl : execFileSync;
  const killPidFn = typeof safeOpts.killPidImpl === 'function' ? safeOpts.killPidImpl : (pid, sig) => process.kill(pid, sig);
  const platform = typeof safeOpts.platform === 'string' && safeOpts.platform ? safeOpts.platform : process.platform;
  const isWin = platform === 'win32';
  const sigtermGraceMs = normalizePositiveTimeoutMs(safeOpts.sigtermGraceMs, 5000) || 400;
  const postKillGraceMs = normalizePositiveTimeoutMs(safeOpts.postKillGraceMs, 5000) || 500;

  const v = validatePublicRefUrl(targetUrl);
  if (!v.ok) return false;
  let parsed;
  try {
    parsed = new URL(v.url);
  } catch {
    return false;
  }
  const cleanHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!cleanHost || net.isIP(cleanHost) !== 0 || !/^[a-z0-9.-]+$/i.test(cleanHost)) {
    return false;
  }
  const safeTimeoutMs = normalizePositiveTimeoutMs(safeOpts.timeoutMs, 60_000) || 7000;
  const lookupFn = typeof safeOpts.lookupImpl === 'function' ? safeOpts.lookupImpl : (h) => dns.lookup(h, { all: true });
  let resolvedIp = '';
  let dnsTimer = null;
  try {
    const records = await Promise.race([
      Promise.resolve(lookupFn(cleanHost)),
      new Promise((_, rej) => {
        dnsTimer = setTimeout(() => rej(new Error('dns_timeout')), Math.max(100, Math.min(3000, safeTimeoutMs)));
        if (typeof dnsTimer.unref === 'function') dnsTimer.unref();
      }),
    ]);
    const list = Array.isArray(records) ? records : [records];
    if (list.length === 0) return false;
    for (const rec of list) {
      const addr = String(rec?.address || '').trim();
      if (!addr || isPrivateOrLoopbackHost(addr)) return false;
      if (!resolvedIp && net.isIPv4(addr)) resolvedIp = addr;
    }
    if (!resolvedIp) resolvedIp = String(list[0]?.address || '').trim();
    if (!resolvedIp || isPrivateOrLoopbackHost(resolvedIp)) return false;
  } catch {
    return false;
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }

  let tmpProfileDir = null;
  let proc = null;
  try {
    if (fs.existsSync(outPngPath)) {
      fs.rmSync(outPngPath, { force: true });
    }
    tmpProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webref-'));
    const args = buildSafeHeadlessScreenshotArgs({
      hostname: cleanHost,
      resolvedIp,
      tmpProfileDir,
      outPngPath,
      targetUrl: v.url,
    });
    const okExit = await new Promise((resolveDone) => {
      let settled = false;
      let timedOut = false;
      let exited = false;
      let timer = null;
      let sigkillTimer = null;
      let postKillTimer = null;

      proc = spawnFn(browserExe, args, {
        stdio: 'ignore',
        windowsHide: true,
        detached: !isWin,
      });

      const clearTimers = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (sigkillTimer) {
          clearTimeout(sigkillTimer);
          sigkillTimer = null;
        }
        if (postKillTimer) {
          clearTimeout(postKillTimer);
          postKillTimer = null;
        }
      };

      const isProcEnded = () => exited || proc.exitCode !== null || proc.signalCode !== null;

      const killProcessTree = (signal = 'SIGKILL') => {
        if (!proc?.pid) return;
        if (isWin) {
          try {
            execFileSyncFn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
              timeout: 2500,
            });
          } catch {
            // Expected when the browser process tree already exited cleanly.
          }
          if (!isProcEnded()) {
            try { proc.kill(); } catch {}
          }
          return;
        }
        let groupSignalled = false;
        try {
          killPidFn(-proc.pid, signal);
          groupSignalled = true;
        } catch {
          // Process group may already be gone; fall back to direct child signal below.
        }
        if (!groupSignalled && !isProcEnded()) {
          try { proc.kill(signal); } catch {}
        }
      };

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolveDone(ok);
      };

      const waitAfterKill = () => {
        if (isProcEnded()) {
          finish(false);
          return;
        }
        postKillTimer = setTimeout(() => {
          postKillTimer = null;
          finish(false);
        }, postKillGraceMs);
        if (typeof postKillTimer.unref === 'function') postKillTimer.unref();
      };

      timer = setTimeout(() => {
        timer = null;
        if (settled) return;
        timedOut = true;
        if (isWin) {
          killProcessTree('SIGKILL');
          waitAfterKill();
          return;
        }
        killProcessTree('SIGTERM');
        if (isProcEnded()) {
          killProcessTree('SIGKILL');
          finish(false);
          return;
        }
        sigkillTimer = setTimeout(() => {
          sigkillTimer = null;
          if (settled) return;
          killProcessTree('SIGKILL');
          waitAfterKill();
        }, sigtermGraceMs);
        if (typeof sigkillTimer.unref === 'function') sigkillTimer.unref();
      }, safeTimeoutMs);

      const onTerminate = (code) => {
        exited = true;
        if (settled) return;
        clearTimers();
        killProcessTree('SIGKILL');
        finish(!timedOut && code === 0);
      };

      proc.once('error', () => {
        exited = true;
        if (settled) return;
        clearTimers();
        killProcessTree('SIGKILL');
        finish(false);
      });
      proc.once('exit', onTerminate);
      proc.once('close', onTerminate);
    });
    const validPng = okExit && isValidPngFile(outPngPath, 1000);
    if (!validPng && fs.existsSync(outPngPath)) {
      try { fs.rmSync(outPngPath, { force: true }); } catch {}
    }
    return validPng;
  } catch {
    return false;
  } finally {
    if (tmpProfileDir) {
      try {
        fs.rmSync(tmpProfileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      } catch {}
    }
  }
}

function sha1Key(str) {
  return crypto.createHash('sha1').update(String(str || '')).digest('hex').slice(0, 16);
}

function resolveSafeCacheImagePath(cacheDir, rawImageFile) {
  if (typeof rawImageFile !== 'string' || rawImageFile.length === 0) return '';
  if (
    rawImageFile !== rawImageFile.trim() ||
    rawImageFile === '.' ||
    rawImageFile === '..' ||
    rawImageFile.includes('/') ||
    rawImageFile.includes('\\') ||
    rawImageFile.includes('\0') ||
    rawImageFile.includes(':') ||
    path.basename(rawImageFile) !== rawImageFile
  ) {
    return '';
  }
  const resolvedCacheDir = path.resolve(cacheDir);
  const resolvedImg = path.resolve(resolvedCacheDir, rawImageFile);
  const rel = path.relative(resolvedCacheDir, resolvedImg);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    path.isAbsolute(rel)
  ) {
    return '';
  }
  try {
    const st = fs.lstatSync(resolvedImg);
    if (!st.isFile() || st.isSymbolicLink()) return '';
  } catch (err) {
    if (err?.code !== 'ENOENT') return '';
  }
  return resolvedImg;
}

const CACHE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif']);

function normalizeCachePathKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function loadCachedReference(cacheDir, url, ttlMs, lang = 'en') {
  try {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return null;
    const key = sha1Key(`${lang || 'en'}|${url}`);
    const metaPath = path.join(cacheDir, `${key}.json`);
    if (!fs.existsSync(metaPath)) return null;
    const data = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const cachedAt = Number(data?.cachedAt);
    if (!data || !Number.isFinite(cachedAt) || cachedAt <= 0 || Date.now() - cachedAt >= ttlMs) return null;
    const imgPath = resolveSafeCacheImagePath(cacheDir, data.cachedImageFile);
    if (!imgPath || !fs.existsSync(imgPath)) return null;
    return { data, imgPath };
  } catch {
    return null;
  }
}

const MAX_CACHE_ENTRIES = 60;
const STALE_CACHE_TMP_MS = 30_000;

function atomicWriteFileSync(destPath, data, encoding = undefined) {
  const tmpPath = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    if (encoding !== undefined) {
      fs.writeFileSync(tmpPath, data, encoding);
    } else {
      fs.writeFileSync(tmpPath, data);
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function pruneWebRefCache(
  cacheDir,
  { ttlMs = DEFAULT_CACHE_TTL_MS, maxEntries = MAX_CACHE_ENTRIES, staleTmpMs = STALE_CACHE_TMP_MS } = {}
) {
  try {
    if (!fs.existsSync(cacheDir)) return;
    const entries = fs.readdirSync(cacheDir, { withFileTypes: true });
    const now = Date.now();
    const valid = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const metaPath = path.join(cacheDir, ent.name);
      try {
        const data = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const cachedAt = Number(data?.cachedAt);
        const rawImgFile = data?.cachedImageFile;
        const imgFile = rawImgFile ? resolveSafeCacheImagePath(cacheDir, rawImgFile) : '';
        const hasUnsafeImgRef = Boolean(rawImgFile) && !imgFile;
        const isExpired = !Number.isFinite(ttlMs) || ttlMs <= 0 || now - cachedAt >= ttlMs;
        if (!Number.isFinite(cachedAt) || cachedAt <= 0 || !imgFile || hasUnsafeImgRef || isExpired || !fs.existsSync(imgFile)) {
          try { fs.unlinkSync(metaPath); } catch {}
          if (imgFile) {
            try { fs.unlinkSync(imgFile); } catch {}
          }
        } else {
          valid.push({ metaPath, imgFile, cachedAt });
        }
      } catch {
        try { fs.unlinkSync(metaPath); } catch {}
      }
    }
    let kept = valid;
    if (valid.length > maxEntries) {
      valid.sort((a, b) => a.cachedAt - b.cachedAt);
      const evictCount = valid.length - maxEntries;
      const toEvict = valid.slice(0, evictCount);
      kept = valid.slice(evictCount);
      for (const item of toEvict) {
        try { fs.unlinkSync(item.metaPath); } catch {}
        if (item.imgFile) {
          try { fs.unlinkSync(item.imgFile); } catch {}
        }
      }
    }
    const referencedImages = new Set(kept.map((item) => normalizeCachePathKey(item.imgFile)));
    const safeStaleTmpMs = Number.isFinite(staleTmpMs) && staleTmpMs >= 0 ? staleTmpMs : STALE_CACHE_TMP_MS;
    for (const ent of entries) {
      if (!ent.isFile() || ent.name.endsWith('.json')) continue;
      const fullPath = path.join(cacheDir, ent.name);
      if (ent.name.endsWith('.tmp')) {
        try {
          const st = fs.statSync(fullPath);
          if (now - st.mtimeMs >= safeStaleTmpMs) {
            fs.unlinkSync(fullPath);
          }
        } catch {}
        continue;
      }
      const ext = path.extname(ent.name).toLowerCase();
      if (CACHE_IMAGE_EXTS.has(ext) && !referencedImages.has(normalizeCachePathKey(fullPath))) {
        try { fs.unlinkSync(fullPath); } catch {}
      }
    }
  } catch {}
}

function saveCachedReference(cacheDir, url, card, localImagePath, lang = 'en', ttlMs = DEFAULT_CACHE_TTL_MS) {
  try {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    const key = sha1Key(`${lang || 'en'}|${url}`);
    const ext = path.extname(localImagePath) || '.png';
    const cachedImageFile = `${key}${ext}`;
    const imgDest = path.join(cacheDir, cachedImageFile);
    const metaPath = path.join(cacheDir, `${key}.json`);
    let prevImgPath = '';
    try {
      if (fs.existsSync(metaPath)) {
        const prevData = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        prevImgPath = resolveSafeCacheImagePath(cacheDir, prevData?.cachedImageFile);
      }
    } catch {}
    const tmpImg = `${imgDest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.copyFileSync(localImagePath, tmpImg);
      fs.renameSync(tmpImg, imgDest);
    } catch (err) {
      try { if (fs.existsSync(tmpImg)) fs.unlinkSync(tmpImg); } catch {}
      throw err;
    }
    atomicWriteFileSync(
      metaPath,
      JSON.stringify({
        cachedAt: Date.now(),
        url,
        title: card.title,
        host: card.host,
        sourceUrl: card.sourceUrl,
        tokens: card.tokens,
        notesSummary: card.notesSummary,
        cachedImageFile,
      }, null, 2),
      'utf8'
    );
    if (prevImgPath && normalizeCachePathKey(prevImgPath) !== normalizeCachePathKey(imgDest)) {
      try { fs.unlinkSync(prevImgPath); } catch {}
    }
    pruneWebRefCache(cacheDir, { ttlMs });
  } catch {}
}

function buildCompactMarkdownPreview(cards = [], rawOpts = {}) {
  if (!Array.isArray(cards) || cards.length === 0) return '';
  const { lang = '' } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const isEn = normalizeLang(lang || readActiveUiLanguage(), 'en') === 'en';
  return cards
    .map((card, i) => {
      const normImg = String(card.imagePath || '').replace(/\\/g, '/');
      const imgMdPath = normImg.startsWith('/') ? normImg : `/${normImg}`;
      const lines = [
        `### ${i + 1}. ${card.title || card.host} (\`${card.host}\`)`,
        `![${card.title || card.host}](${imgMdPath})`,
        `- **${isEn ? 'Source' : 'Источник'}:** [${card.host}](${card.sourceUrl})`,
      ];
      if (card.notesSummary) {
        lines.push(`- **${isEn ? 'CSS tokens & patterns' : 'CSS-токены и приёмы'}:** ${card.notesSummary}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

/**
 * Fetches up to `limit` open UI/UX web design references with zero LLM browser loops.
 * @param {string[]} [urls=[]]
 * @param {object} [options={}]
 */
export async function fetchWebReferencesBatch(urls = [], rawOpts = {}) {
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const batchLang = normalizeLang(options.lang || readActiveUiLanguage(), 'en');
  const isEnBatch = batchLang === 'en';
  const artifactDir = path.resolve(options.artifactDir || path.join(process.cwd(), '.cache', 'web-refs-out'));
  const cacheDir = path.resolve(options.cacheDir || DEFAULT_CACHE_DIR);
  const rawTtl = options.cacheTtlMs === undefined || options.cacheTtlMs === null ? NaN : Number(options.cacheTtlMs);
  const cacheTtlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : DEFAULT_CACHE_TTL_MS;
  const noCache = Boolean(options.noCache);
  const rawLimit = options.limit === undefined || options.limit === null || options.limit === '' ? 3 : Number(options.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(5, Math.floor(rawLimit))) : 3;
  const rawTimeout = options.timeoutMs === undefined || options.timeoutMs === null || options.timeoutMs === '' ? 4500 : Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(800, Math.min(60_000, Math.floor(rawTimeout))) : 4500;
  const allowHeadlessFallback = options.allowHeadlessFallback !== false;
  const fastPng = Boolean(options.fastPng);
  const buildShowroom = Boolean(options.buildShowroom);
  const openShowroom = Boolean(options.openShowroom);
  const gpuDistill = Boolean(options.gpuDistill);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;

  fs.mkdirSync(artifactDir, { recursive: true });

  const uniqueInputUrls = Array.from(new Set((Array.isArray(urls) ? urls : []).map((u) => String(u || '').trim()).filter(Boolean)));
  const seenCanonicalUrls = new Set();
  const cards = [];
  const skipped = [];
  let cacheHits = 0;

  for (const rawUrl of uniqueInputUrls) {
    if (cards.length >= limit) break;

    const valid = validatePublicRefUrl(rawUrl);
    if (!valid.ok) {
      skipped.push({ url: rawUrl, reason: valid.reason || 'invalid_url' });
      continue;
    }
    if (seenCanonicalUrls.has(valid.url)) continue;
    seenCanonicalUrls.add(valid.url);

    const idx = cards.length + 1;

    if (!noCache) {
      const cached = loadCachedReference(cacheDir, valid.url, cacheTtlMs, batchLang);
      if (cached) {
        const ext = path.extname(cached.imgPath) || '.png';
        const outImgPath = path.join(artifactDir, `ref-${idx}${ext}`);
        let copiedFromCache = false;
        try {
          fs.copyFileSync(cached.imgPath, outImgPath);
          copiedFromCache = true;
        } catch (err) {
          const code = err?.code;
          if (code !== 'ENOENT' && code !== 'EBUSY' && code !== 'EPERM') {
            throw err;
          }
        }
        if (copiedFromCache) {
          cacheHits++;
          cards.push({
            id: String(idx),
            title: cached.data.title || valid.host,
            host: cached.data.host || valid.host,
            sourceUrl: cached.data.sourceUrl || valid.url,
            imagePath: outImgPath,
            fromCache: true,
            tokens: cached.data.tokens || {},
            notesSummary: cached.data.notesSummary || '',
          });
          continue;
        }
      }
    }

    const platformHint = resolveDirectPlatformPreview(valid.url);
    let oembedTitle = '';
    let oembedImage = '';

    if (platformHint.oembedUrl && typeof fetchImpl === 'function') {
      const oe = await safeFetchWithRedirectGuard(platformHint.oembedUrl, {
        fetchImpl,
        lookupImpl: options.lookupImpl,
        timeoutMs: Math.min(timeoutMs, 3000),
        accept: 'application/json',
      });
      try {
        if (oe.ok && oe.res?.ok) {
          const oeJson = await readResponseJsonLimited(oe.res, 512 * 1024, {
            timeoutMs: oe.remainingTimeoutMs || Math.min(timeoutMs, 3000),
            signal: oe.signal,
          });
          if (oeJson?.title) oembedTitle = String(oeJson.title).trim();
          if (oeJson?.thumbnail_url) oembedImage = String(oeJson.thumbnail_url).trim();
        } else {
          await oe.res?.body?.cancel?.().catch(() => {});
        }
      } catch {
      } finally {
        oe.clearDeadline?.();
      }
    }

    if (typeof fetchImpl !== 'function') {
      skipped.push({ url: valid.url, reason: 'fetch_unavailable' });
      continue;
    }

    const pageFetch = await safeFetchWithRedirectGuard(valid.url, {
      fetchImpl,
      lookupImpl: options.lookupImpl,
      timeoutMs,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    });

    if (!pageFetch.ok || !pageFetch.res) {
      skipped.push({ url: valid.url, reason: pageFetch.reason || 'fetch_failed' });
      continue;
    }

    const status = Number(pageFetch.status || pageFetch.res.status || 200);
    let html = '';
    try {
      const htmlBuf = await readResponseBufferLimited(pageFetch.res, MAX_HTML_BYTES, {
        timeoutMs: pageFetch.remainingTimeoutMs || timeoutMs,
        signal: pageFetch.signal,
      });
      html = htmlBuf.toString('utf8');
    } catch {
      skipped.push({ url: valid.url, reason: 'read_body_failed' });
      continue;
    } finally {
      pageFetch.clearDeadline?.();
    }

    const challenge = detectAccessChallenge({ status, html, finalUrl: pageFetch.finalUrl });
    if (challenge.blocked) {
      skipped.push({ url: valid.url, reason: challenge.reason });
      continue;
    }
    if (status < 200 || status >= 400) {
      skipped.push({ url: valid.url, reason: `http_status_${status}` });
      continue;
    }

    let extracted = extractDesignTokensFromHtmlAndCss(html);
    if (extracted.tokens.palette.length < 2 && extracted.meta.stylesheetHrefs.length > 0) {
      const cssUrl = resolveAbsoluteCandidateUrl(extracted.meta.stylesheetHrefs[0], pageFetch.finalUrl);
      if (cssUrl) {
        const cssFetch = await safeFetchWithRedirectGuard(cssUrl, {
          fetchImpl,
          lookupImpl: options.lookupImpl,
          timeoutMs: Math.min(timeoutMs, 2500),
          accept: 'text/css,*/*;q=0.1',
        });
        try {
          if (cssFetch.ok && cssFetch.res && cssFetch.status >= 200 && cssFetch.status < 300) {
            const cssBuf = await readResponseBufferLimited(cssFetch.res, MAX_CSS_BYTES, {
              timeoutMs: cssFetch.remainingTimeoutMs || Math.min(timeoutMs, 2500),
              signal: cssFetch.signal,
            });
            extracted = extractDesignTokensFromHtmlAndCss(html, cssBuf.toString('utf8'));
          } else {
            await cssFetch.res?.body?.cancel?.().catch(() => {});
          }
        } catch {
        } finally {
          cssFetch.clearDeadline?.();
        }
      }
    }

    const candidateImgUrls = Array.from(
      new Set(
        [platformHint.directImageUrl, oembedImage, extracted.meta.ogImage]
          .map((u) => resolveAbsoluteCandidateUrl(u, pageFetch.finalUrl))
          .filter(Boolean)
      )
    );

    let savedImgPath = '';
    for (const candidateImgUrl of candidateImgUrls) {
      const imgFetch = await safeFetchWithRedirectGuard(candidateImgUrl, {
        fetchImpl,
        lookupImpl: options.lookupImpl,
        timeoutMs,
        accept: 'image/png,image/jpeg,image/webp,image/gif,*/*;q=0.5',
      });
      try {
        if (imgFetch.ok && imgFetch.res && imgFetch.status >= 200 && imgFetch.status < 300) {
          const imgBuf = await readResponseBufferLimited(imgFetch.res, MAX_IMAGE_BYTES + 1, {
            timeoutMs: imgFetch.remainingTimeoutMs || timeoutMs,
            signal: imgFetch.signal,
          });
          if (imgBuf.length === 0 || imgBuf.length > MAX_IMAGE_BYTES) {
            await imgFetch.res?.body?.cancel?.().catch(() => {});
            continue;
          }
          const ext = detectImageExtensionFromBuffer(imgBuf);
          if (ext) {
            savedImgPath = path.join(artifactDir, `ref-${idx}${ext}`);
            fs.writeFileSync(savedImgPath, imgBuf);
            break;
          }
        } else {
          await imgFetch.res?.body?.cancel?.().catch(() => {});
        }
      } catch {
      } finally {
        imgFetch.clearDeadline?.();
      }
    }

    if (!savedImgPath) {
      const pngTarget = path.join(artifactDir, `ref-${idx}.png`);
      const captured = allowHeadlessFallback && !fastPng
        ? await tryCaptureHeadlessScreenshot(pageFetch.finalUrl, pngTarget, { timeoutMs, lookupImpl: options.lookupImpl })
        : false;
      if (captured) {
        savedImgPath = pngTarget;
      } else {
        const swatchBuf = renderVariantPreviewPngBuffer(
          {
            id: String(idx),
            label: oembedTitle || extracted.meta.title || valid.host,
            subtitle: valid.host,
            stageBg: extracted.tokens.surfaces[0] || '#12141a',
            accentColor: extracted.tokens.accents[0] || extracted.tokens.palette[0] || '#3b82f6',
            notes: formatTokensNotesRu(extracted.tokens, { lang: batchLang }),
          },
          idx - 1,
          600,
          340,
          batchLang
        );
        fs.writeFileSync(pngTarget, swatchBuf);
        savedImgPath = pngTarget;
      }
    }

    let notesSummary = formatTokensNotesRu(extracted.tokens, { lang: batchLang });
    const hasDistillSource = Boolean(
      String(extracted.meta.title || '').trim() ||
      String(extracted.meta.description || '').trim() ||
      (Array.isArray(extracted.tokens.cssVars) && extracted.tokens.cssVars.length > 0)
    );
    if (gpuDistill && !notesSummary && hasDistillSource) {
      try {
        const gpuMod = options.gpuModImpl && typeof options.gpuModImpl === 'object'
          ? options.gpuModImpl
          : await import('../../../core/local-gpu-engine.mjs');
        if (typeof gpuMod?.distillText === 'function') {
          const d = await gpuMod.distillText({
            text: `Title: ${extracted.meta.title}\nDesc: ${extracted.meta.description}\nVars: ${extracted.tokens.cssVars.join('; ')}`,
            mode: 'docs',
            lang: batchLang,
            timeoutMs: Math.min(timeoutMs, 15_000),
            maxOutputTokens: 120,
          });
          if (d?.ok && d.digest) {
            notesSummary = String(d.digest).replace(/\s+/g, ' ').trim().slice(0, 220);
          }
        }
      } catch {}
    }

    const card = {
      id: String(idx),
      title: (oembedTitle || extracted.meta.title || valid.host).slice(0, 90),
      host: valid.host,
      sourceUrl: valid.url,
      imagePath: savedImgPath,
      fromCache: false,
      tokens: extracted.tokens,
      notesSummary: notesSummary || extracted.meta.description?.slice(0, 180) || '',
    };

    if (!noCache && cacheTtlMs > 0) {
      saveCachedReference(cacheDir, valid.url, card, savedImgPath, batchLang, cacheTtlMs);
    }
    cards.push(card);
  }

  const variants = cards.map((card, i) => ({
    id: String.fromCharCode(65 + i),
    label: card.title,
    subtitle: card.host,
    stageBg: card.tokens?.surfaces?.[0] || '#14171f',
    accentColor: card.tokens?.accents?.[0] || '#3b82f6',
    referenceImage: card.imagePath,
    sourceUrl: card.sourceUrl,
    notes: card.notesSummary,
  }));

  const spec = {
    lang: batchLang,
    title: options.title || (isEnBatch ? 'Open web design references' : 'Подборка открытых веб-референсов'),
    variants,
  };
  let specPath = '';
  if (variants.length > 0) {
    specPath = path.join(artifactDir, 'web-refs-spec.json');
    fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');
  }

  let showroomPath = '';
  let overviewScreenshot = '';
  if (buildShowroom && variants.length > 0) {
    const htmlRes = generateShowroomHtml(spec);
    if (htmlRes.ok) {
      showroomPath = path.join(artifactDir, 'preview-showroom.html');
      fs.writeFileSync(showroomPath, htmlRes.html, 'utf8');
      const previews = generateShowroomVisualPreviews(spec, artifactDir, { fastPng, lang: batchLang });
      overviewScreenshot = previews.overviewScreenshot || '';
      if (openShowroom) {
        openFileInDefaultBrowser(showroomPath);
      }
    }
  }

  return {
    ok: cards.length > 0,
    count: cards.length,
    cacheHits,
    cards,
    skipped,
    specPath,
    showroomPath,
    overviewScreenshot,
    markdownPreview: buildCompactMarkdownPreview(cards, { lang: batchLang }),
  };
}

// CLI Runner
const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(fileURLToPath(import.meta.url));
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

if (isMain) {
  const args = process.argv.slice(2);
  const urls = [];
  const opts = {};

  const failCliArg = (error) => {
    console.log(JSON.stringify({ ok: false, error }));
    process.exit(1);
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const readNextValue = (flag) => {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        failCliArg(`Missing value for ${flag}`);
      }
      i += 1;
      return next;
    };
    if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node fetch-web-refs.mjs <url...> [--artifact-dir <dir>] [--limit N] [--timeout ms] [--title str] [--lang en|ru] [--no-cache] [--fast-png] [--no-headless] [--build-showroom] [--open] [--gpu-distill]'
      );
      process.exit(0);
    } else if (a === '--artifact-dir') opts.artifactDir = readNextValue('--artifact-dir');
    else if (a.startsWith('--artifact-dir=')) {
      const val = a.slice('--artifact-dir='.length);
      if (!val) failCliArg('Missing value for --artifact-dir');
      opts.artifactDir = val;
    } else if (a === '--cache-dir') opts.cacheDir = readNextValue('--cache-dir');
    else if (a.startsWith('--cache-dir=')) {
      const val = a.slice('--cache-dir='.length);
      if (!val) failCliArg('Missing value for --cache-dir');
      opts.cacheDir = val;
    } else if (a === '--limit') opts.limit = Number(readNextValue('--limit'));
    else if (a.startsWith('--limit=')) {
      const val = a.slice('--limit='.length);
      if (!val) failCliArg('Missing value for --limit');
      opts.limit = Number(val);
    } else if (a === '--timeout') opts.timeoutMs = Number(readNextValue('--timeout'));
    else if (a.startsWith('--timeout=')) {
      const val = a.slice('--timeout='.length);
      if (!val) failCliArg('Missing value for --timeout');
      opts.timeoutMs = Number(val);
    } else if (a === '--title') opts.title = readNextValue('--title');
    else if (a.startsWith('--title=')) {
      const val = a.slice('--title='.length);
      if (!val) failCliArg('Missing value for --title');
      opts.title = val;
    } else if (a === '--lang') opts.lang = readNextValue('--lang');
    else if (a.startsWith('--lang=')) {
      const val = a.slice('--lang='.length);
      if (!val) failCliArg('Missing value for --lang');
      opts.lang = val;
    } else if (a === '--no-cache') opts.noCache = true;
    else if (a === '--fast-png') opts.fastPng = true;
    else if (a === '--no-headless') opts.allowHeadlessFallback = false;
    else if (a === '--build-showroom') opts.buildShowroom = true;
    else if (a === '--open') opts.openShowroom = true;
    else if (a === '--gpu-distill') opts.gpuDistill = true;
    else if (!a.startsWith('-')) urls.push(a);
  }

  const res = await fetchWebReferencesBatch(urls, opts);
  console.log(JSON.stringify(res));
  if (!res.ok) process.exit(1);
}
