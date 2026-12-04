#!/usr/bin/env node
/**
 * @file query-ux-matrix.mjs
 * @description Pure Node.js query engine over skills/ui-ux-design-system/references/ux-matrix.json
 *   Combines UI/UX Pro Max (MIT), Impeccable surface modes (Apache-2.0), and Taste three dials (MIT).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandRuQueryToEnTerms } from '../../../core/ru-en-lexicon.mjs';
import { safeReadJsonSync, updateJsonAtomicSync } from '../../../core/safe-json.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REFERENCES_DIR = path.resolve(__dirname, '..', 'references');
const MATRIX_PATH = path.join(REFERENCES_DIR, 'ux-matrix.json');
const TEMPLATE_PATH = path.join(REFERENCES_DIR, 'design-md-template.md');

let cachedMatrix = null;

export function loadUxMatrix(customPath = MATRIX_PATH) {
  const validPath =
    typeof customPath === 'string' && customPath.trim().length > 0 && !customPath.includes('\0')
      ? customPath.trim()
      : MATRIX_PATH;
  if (validPath === MATRIX_PATH && cachedMatrix) return cachedMatrix;
  const raw = fs.readFileSync(validPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid UX matrix JSON at ${validPath}: expected a JSON object`);
  }
  if (validPath === MATRIX_PATH) cachedMatrix = parsed;
  return parsed;
}

const RU_UX_DOMAIN_SUPPLEMENTS = [
  [/(?<![а-яё])(?:финтех|финанс|банк|кошел|платеж|крипт|трейд)/i, ['fintech', 'finance', 'banking', 'crypto', 'dashboard']],
  [/(?<![а-яё])(?:аналит|дашборд|метрик|телеметр|график|диаграмм|отчет|отчёт|консол|админ|панел)/i, ['analytics', 'dashboard', 'chart', 'admin', 'console', 'operate']],
  [/(?<![а-яё])(?:магазин|маркет(?!инг|олог)|товар|корзин|каталог|коммерц|оплат|заказ)/i, ['ecommerce', 'store', 'shop', 'product', 'checkout']],
  [/(?<![а-яё])(?:медиц|клиник|здоров|врач|пациент|аптек)/i, ['healthcare', 'medical', 'clinic', 'wellness']],
  [/(?<![а-яё])(?:образован|курс|обучен|школ|урок|студент)/i, ['education', 'learning', 'course', 'edtech']],
  [/(?<![а-яё])(?:портфолио|галере|витрин|шоукейс|креатив|студи|агентств)/i, ['portfolio', 'gallery', 'showcase', 'agency', 'experience']],
  [/(?<![а-яё])(?:лендинг|промо|маркетинг|стартап|геро|онбординг|главн)/i, ['landing', 'marketing', 'hero', 'saas', 'persuade']],
  [/(?<![а-яё])(?:документ|блог|стать|справк|руковод|вики|база\s+знан)/i, ['docs', 'article', 'blog', 'manual', 'read']],
  [/(?<![а-яё])(?:недвиж|аренд|бронир|отел|путешест)/i, ['real estate', 'booking', 'travel', 'property']],
  [/(?<![а-яё])(?:чат|мессендж|ии(?![а-яё])|нейросет|ассистент|бот(?:[ауые]|ом|ов|ам|ах|ами)?(?![а-яё]))/i, ['ai', 'chat', 'assistant', 'copilot']],
  [/(?<![а-яё])(?:игр|гейм|лобби|инвентар)/i, ['game', 'gaming', 'hud']],
];

function expandBilingualUxQuery(rawText = '') {
  const base = String(rawText || '').trim();
  if (!base || !/[а-яё]/i.test(base)) {
    return { expandedText: base, extraTokens: [], supplementTokens: [] };
  }
  const extra = new Set();
  const supplement = new Set();
  const lex = expandRuQueryToEnTerms(base, { maxTerms: 24 });
  for (const term of lex.enTerms || []) extra.add(term.toLowerCase());
  const normBase = base.toLowerCase().replace(/ё/g, 'е');
  for (const [rx, terms] of RU_UX_DOMAIN_SUPPLEMENTS) {
    if (rx.test(normBase)) {
      for (const t of terms) {
        const lowerT = t.toLowerCase();
        extra.add(lowerT);
        supplement.add(lowerT);
      }
    }
  }
  const extraTokens = Array.from(extra);
  const supplementTokens = Array.from(supplement);
  const expandedText = extraTokens.length > 0 ? `${base} ${extraTokens.join(' ')}` : base;
  return { expandedText, extraTokens, supplementTokens };
}

function tokenize(text = '') {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-zа-яё0-9]+/i)
    .filter((t) => t.length >= 2);
}

const STACK_ALIASES = {
  react: 'react',
  reactjs: 'react',
  next: 'nextjs',
  nextjs: 'nextjs',
  vue: 'vue',
  vuejs: 'vue',
  nuxt: 'vue',
  svelte: 'svelte',
  sveltekit: 'svelte',
  tailwind: 'tailwind',
  tailwindcss: 'tailwind',
  vanilla: 'vanilla',
  html: 'vanilla',
  css: 'vanilla',
};

function matchStackGuidelines(stacks = [], rawStack = '', limit = 3) {
  if (!Array.isArray(stacks) || stacks.length === 0) return [];
  const rawTokens = tokenize(rawStack);
  if (rawTokens.length === 0) return [];
  const targetStacks = new Set();
  for (const tok of rawTokens) {
    targetStacks.add(STACK_ALIASES[tok] || tok);
  }
  return stacks.filter((s) => targetStacks.has(String(s?.stack || '').toLowerCase())).slice(0, limit);
}

function collectValueStrings(val, out = []) {
  if (val === null || val === undefined) return out;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    out.push(String(val));
    return out;
  }
  if (Array.isArray(val)) {
    for (const el of val) collectValueStrings(el, out);
    return out;
  }
  if (typeof val === 'object') {
    for (const v of Object.values(val)) collectValueStrings(v, out);
  }
  return out;
}

const SHORT_TOKEN_RE_CACHE = new Map();

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesHaystack(hay, needle) {
  if (!needle) return false;
  if (needle.length <= 3) {
    let re = SHORT_TOKEN_RE_CACHE.get(needle);
    if (!re) {
      if (SHORT_TOKEN_RE_CACHE.size >= 256) SHORT_TOKEN_RE_CACHE.clear();
      re = new RegExp(`(?<![a-zа-яё0-9])${escapeRegExp(needle)}(?![a-zа-яё0-9])`, 'i');
      SHORT_TOKEN_RE_CACHE.set(needle, re);
    }
    return re.test(hay);
  }
  return hay.includes(needle);
}

function scoreItem(item, tokens, queryLower) {
  const hay = collectValueStrings(item).join(' ').toLowerCase();
  let score = 0;
  if (queryLower && matchesHaystack(hay, queryLower)) score += 6;
  for (const tok of tokens) {
    if (matchesHaystack(hay, tok)) score += 2;
  }
  return score;
}

function normalizeHistoryPath(historyPath = '') {
  if (typeof historyPath !== 'string' || historyPath.includes('\0')) return '';
  return historyPath.trim();
}

function readDealHistory(historyPath = '') {
  const cleanHistory = normalizeHistoryPath(historyPath);
  if (!cleanHistory) return { palettes: [], typography: [] };
  const absHistory = path.resolve(cleanHistory);
  try {
    const parsed = safeReadJsonSync(absHistory, () => ({ palettes: [], typography: [] }), {
      selfHeal: true,
      throwOnIoError: false,
    });
    return {
      palettes: Array.isArray(parsed?.palettes) ? parsed.palettes.map(String) : [],
      typography: Array.isArray(parsed?.typography) ? parsed.typography.map(String) : [],
    };
  } catch {
    return { palettes: [], typography: [] };
  }
}

function writeDealHistory(historyPath = '', _history = { palettes: [], typography: [] }, chosenPalette = null, chosenType = null) {
  const cleanHistory = normalizeHistoryPath(historyPath);
  if (!cleanHistory) return;
  const pKey = chosenPalette ? String(chosenPalette.productType || chosenPalette.primary || '') : '';
  const tKey = chosenType ? String(chosenType.name || chosenType.heading || '') : '';
  if (!pKey && !tKey) return;
  try {
    updateJsonAtomicSync(
      path.resolve(cleanHistory),
      () => ({ palettes: [], typography: [] }),
      (current) => {
        const curPalettes = Array.isArray(current?.palettes) ? current.palettes.map(String) : [];
        const curTypography = Array.isArray(current?.typography) ? current.typography.map(String) : [];
        return {
          palettes: pKey ? [...curPalettes.filter((x) => x !== pKey), pKey].slice(-12) : curPalettes,
          typography: tKey ? [...curTypography.filter((x) => x !== tKey), tKey].slice(-12) : curTypography,
        };
      }
    );
  } catch {
    // Non-fatal: history persistence should never block matrix queries
  }
}

function pickTop(items = [], tokens = [], queryLower = '', limit = 3, recentKeys = [], keyFn = null) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const recentRank = new Map();
  if (Array.isArray(recentKeys)) {
    for (let i = 0; i < recentKeys.length; i++) {
      const k = String(recentKeys[i] ?? '');
      if (k) recentRank.set(k, i);
    }
  }
  const applyHistoryOrder = (list) => {
    if (recentRank.size === 0 || typeof keyFn !== 'function') return list;
    const fresh = [];
    const used = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const key = String(keyFn(item) || '');
      if (recentRank.has(key)) {
        used.push({ item, recency: recentRank.get(key), rank: i });
      } else {
        fresh.push(item);
      }
    }
    used.sort((a, b) => a.recency - b.recency || a.rank - b.rank);
    return [...fresh, ...used.map((u) => u.item)];
  };
  if (tokens.length === 0 && !queryLower) return applyHistoryOrder(items).slice(0, limit);
  const scored = items
    .map((item, idx) => ({ item, idx, score: scoreItem(item, tokens, queryLower) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);
  const ordered = scored.length > 0 ? scored.map((r) => r.item) : items;
  return applyHistoryOrder(ordered).slice(0, limit);
}

/**
 * Queries curated UI/UX design matrix for reasoning rules, palettes, typography, charts, and Taste dials.
 * @param {object} [params={}]
 */
export function queryUxMatrix(opts = {}) {
  const {
    domain = '',
    mode = '',
    stack = '',
    includeCharts = false,
    limit = 3,
    matrixPath = MATRIX_PATH,
    historyPath = '',
  } = opts && typeof opts === 'object' ? opts : {};
  const matrix = loadUxMatrix(matrixPath);
  const cleanHistoryPath = normalizeHistoryPath(historyPath);
  const history = readDealHistory(cleanHistoryPath);
  const queryText = [domain, stack].filter(Boolean).join(' ').trim();
  const { expandedText, extraTokens, supplementTokens } = expandBilingualUxQuery(queryText);
  const { supplementTokens: domainSupplements } = expandBilingualUxQuery(domain);
  const phraseLower = String(domain || '').trim().toLowerCase().replace(/ё/g, 'е');
  const surfaceSource = [phraseLower, ...domainSupplements, ...supplementTokens].filter(Boolean).join(' ').toLowerCase();
  const tokens = Array.from(new Set([...tokenize(expandedText), ...extraTokens]));
  const safeLimit = Math.max(1, Math.min(10, Number(limit) || 3));

  const surfaceModes =
    matrix.surfaceModes && typeof matrix.surfaceModes === 'object' && !Array.isArray(matrix.surfaceModes)
      ? matrix.surfaceModes
      : null;
  const normMode = String(mode || '').trim().toLowerCase();
  const surfaceKey = surfaceModes && Object.hasOwn(surfaceModes, normMode)
    ? normMode
    : (/\b(?:landing|marketing|hero|store|shop|e[- ]?commerce|persuade)\b/i.test(surfaceSource)
        ? 'persuade'
        : /\b(?:docs|article|blog|guide|manual|read)\b/i.test(surfaceSource)
          ? 'read'
          : /\b(?:portfolio|gallery|showcase|3d|webgl|experience)\b/i.test(surfaceSource)
            ? 'experience'
            : 'operate');

  const rawSurfaceMode = surfaceModes && Object.hasOwn(surfaceModes, surfaceKey) ? surfaceModes[surfaceKey] : null;
  const surfaceMode =
    rawSurfaceMode && typeof rawSurfaceMode === 'object' && !Array.isArray(rawSurfaceMode)
      ? rawSurfaceMode
      : {
          label: 'Operate',
          description: 'Scanability, consistent tokens, restraint.',
          recommendedDials: { DESIGN_VARIANCE: 3, MOTION_INTENSITY: 3, VISUAL_DENSITY: 8 },
        };

  const stackGuidelines = matchStackGuidelines(matrix.stacks, stack || '', Math.min(3, safeLimit));

  const palettes = pickTop(
    matrix.palettes,
    tokens,
    phraseLower,
    safeLimit,
    history.palettes,
    (p) => p?.productType || p?.primary || ''
  );
  const typography = pickTop(
    matrix.typography,
    tokens,
    phraseLower,
    safeLimit,
    history.typography,
    (t) => t?.name || t?.heading || ''
  );
  if (cleanHistoryPath) {
    writeDealHistory(cleanHistoryPath, history, palettes[0], typography[0]);
  }

  return {
    ok: true,
    query: queryText || '(general)',
    expandedTerms: extraTokens,
    surfaceModeKey: surfaceKey,
    surfaceMode,
    tasteDials: surfaceMode.recommendedDials,
    reasoning: pickTop(matrix.reasoning, tokens, phraseLower, safeLimit),
    palettes,
    typography,
    uxGuidelines: pickTop(matrix.uxGuidelines, tokens, phraseLower, Math.max(3, safeLimit)),
    stackGuidelines,
    motion: pickTop(matrix.motion, tokens, phraseLower, 2),
    charts: includeCharts ? pickTop(matrix.charts, tokens, phraseLower, safeLimit) : [],
  };
}

export function formatUxBrief(res = {}) {
  if (!res || !res.ok) return 'No UX matrix results.';
  const d = res.tasteDials || {};
  const lines = [
    `🎨 [UI/UX Pro Max + Taste + Impeccable Brief] Query: "${res.query}"`,
    `- Surface Mode: ${res.surfaceMode?.label || res.surfaceModeKey} — ${res.surfaceMode?.description || ''}`,
    `- Taste Dials (1..10): DESIGN_VARIANCE=${d.DESIGN_VARIANCE ?? 4}, MOTION_INTENSITY=${d.MOTION_INTENSITY ?? 4}, VISUAL_DENSITY=${d.VISUAL_DENSITY ?? 6}`,
  ];
  if (res.reasoning?.[0]) {
    const r = res.reasoning[0];
    lines.push(`- Pattern (${r.category}): ${r.pattern} | Style: ${r.style} | Avoid: ${r.antiPatterns}`);
  }
  if (res.palettes?.[0]) {
    const p = res.palettes[0];
    lines.push(`- Palette (${p.productType}): primary=${p.primary}, accent=${p.accent}, bg=${p.bg}, fg=${p.fg}, card=${p.card}, border=${p.border}`);
  }
  if (res.typography?.[0]) {
    const t = res.typography[0];
    lines.push(`- Typography (${t.name}): heading="${t.heading}" + body="${t.body}" (${t.mood})`);
  }
  if (res.uxGuidelines?.length) {
    lines.push(`- Key UX Rules: ${res.uxGuidelines.slice(0, 3).map((u) => `[${u.category}] ${u.doRule}`).join(' | ')}`);
  }
  if (res.stackGuidelines?.length) {
    const uniqueStacks = new Set(res.stackGuidelines.map((s) => String(s?.stack || 'unknown')));
    if (uniqueStacks.size === 1) {
      lines.push(`- Stack Rules (${res.stackGuidelines[0].stack}): ${res.stackGuidelines.map((s) => s.doRule).join(' | ')}`);
    } else {
      lines.push(`- Stack Rules: ${res.stackGuidelines.map((s) => `[${s.stack}] ${s.doRule}`).join(' | ')}`);
    }
  }
  if (res.charts?.length) {
    lines.push(`- Chart Guidance: ${res.charts.slice(0, 2).map((c) => `${c.dataType} -> ${c.bestChart} (a11y: ${c.a11yFallback})`).join(' | ')}`);
  }
  return lines.join('\n');
}

export function initDesignMd(targetDir = process.cwd(), rawOpts = {}) {
  const { domain = 'App UI', mode = '', stack = '', historyPath = '', overwrite = false } =
    rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (typeof targetDir !== 'string' || targetDir.trim().length === 0 || targetDir.includes('\0')) {
    return {
      ok: false,
      error: 'invalid_target_dir',
      reason: 'targetDir must be a non-empty path string without NUL bytes',
    };
  }
  const cleanDir = targetDir.trim();
  const dirAbs = path.resolve(cleanDir);
  const outPath = path.join(dirAbs, 'DESIGN.md');
  if (fs.existsSync(outPath) && !overwrite) {
    return { ok: false, exists: true, outPath, reason: 'DESIGN.md already exists' };
  }
  const tpl = fs.existsSync(TEMPLATE_PATH)
    ? fs.readFileSync(TEMPLATE_PATH, 'utf8')
    : '# DESIGN.md\n\n- Surface Mode: {{SURFACE_MODE}}\n- Taste Dials: {{TASTE_DIALS}}\n';
  const res = queryUxMatrix({ domain, mode, stack, historyPath });
  const p = res.palettes?.[0] || {};
  const t = res.typography?.[0] || {};
  const r = res.reasoning?.[0] || {};
  const d = res.tasteDials || {};
  const templateVars = {
    DOMAIN: domain || 'Product UI',
    SURFACE_MODE: `${res.surfaceMode?.label || 'Operate'} (${res.surfaceMode?.description || ''})`,
    TASTE_DIALS: `DESIGN_VARIANCE=${d.DESIGN_VARIANCE ?? 4}, MOTION_INTENSITY=${d.MOTION_INTENSITY ?? 4}, VISUAL_DENSITY=${d.VISUAL_DENSITY ?? 6}`,
    PRIMARY: p.primary || '#2563EB',
    ACCENT: p.accent || '#EA580C',
    BG_CANVAS: p.bg || '#F8FAFC',
    TEXT_PRIMARY: p.fg || '#1E293B',
    BG_SURFACE: p.card || '#FFFFFF',
    BORDER_SUBTLE: p.border || '#E2E8F0',
    HEADING_FONT: t.heading || 'Plus Jakarta Sans',
    BODY_FONT: t.body || 'Inter',
    ANTI_PATTERNS: r.antiPatterns || 'No cliché AI purple gradients, no uncalibrated nesting',
  };
  const rendered = tpl.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) =>
    Object.hasOwn(templateVars, key) ? String(templateVars[key]) : match
  );

  fs.mkdirSync(dirAbs, { recursive: true });
  if (overwrite) {
    fs.writeFileSync(outPath, rendered, 'utf8');
  } else {
    try {
      fs.writeFileSync(outPath, rendered, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        return { ok: false, exists: true, outPath, reason: 'DESIGN.md already exists' };
      }
      throw err;
    }
  }
  return { ok: true, outPath, surfaceMode: res.surfaceModeKey };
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
    console.log('Usage: node query-ux-matrix.mjs [domain] [--mode persuade|operate|read|experience] [--stack <name>] [--limit 3] [--charts] [--init-design-md <dir>] [--overwrite] [--json]');
    process.exit(0);
  }
  let domain = '';
  let explicitDomain = false;
  const positional = [];
  let mode = '';
  let stack = '';
  let limit = 3;
  let includeCharts = false;
  let asJson = false;
  let initDir = '';
  let initRequested = false;
  let historyPath = '';
  let overwrite = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--domain=')) {
      explicitDomain = true;
      domain = a.slice('--domain='.length);
    } else if (a === '--domain' && i + 1 < args.length && !args[i + 1].startsWith('-')) {
      explicitDomain = true;
      domain = args[++i];
    } else if (a.startsWith('--mode=')) mode = a.slice('--mode='.length);
    else if (a === '--mode' && i + 1 < args.length && !args[i + 1].startsWith('-')) mode = args[++i];
    else if (a.startsWith('--stack=')) stack = a.slice('--stack='.length);
    else if (a === '--stack' && i + 1 < args.length && !args[i + 1].startsWith('-')) stack = args[++i];
    else if (a.startsWith('--limit=')) limit = Number(a.slice('--limit='.length)) || 3;
    else if (a === '--limit' && i + 1 < args.length && !args[i + 1].startsWith('-')) limit = Number(args[++i]) || 3;
    else if (a.startsWith('--history=')) historyPath = a.slice('--history='.length).trim();
    else if (a === '--history' && i + 1 < args.length && !args[i + 1].startsWith('-')) historyPath = args[++i].trim();
    else if (a.startsWith('--init-design-md=')) {
      initRequested = true;
      initDir = a.slice('--init-design-md='.length).trim();
    } else if (a === '--init-design-md') {
      initRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        initDir = args[++i].trim();
      }
    } else if (a === '--charts') includeCharts = true;
    else if (a === '--json') asJson = true;
    else if (a === '--overwrite') overwrite = true;
    else if (!a.startsWith('-')) positional.push(a);
  }
  if (!explicitDomain && positional.length > 0) {
    domain = positional.join(' ');
  }
  if (initRequested) {
    if (!initDir) {
      console.error(JSON.stringify({ ok: false, error: 'missing_init_dir', message: '--init-design-md requires a target directory path' }));
      process.exit(1);
    }
    if (initDir.includes('\0')) {
      console.error(JSON.stringify({ ok: false, error: 'invalid_target_dir', message: '--init-design-md target directory must not contain NUL bytes' }));
      process.exit(1);
    }
    const initRes = initDesignMd(initDir, { domain: domain || 'App UI', mode, stack, historyPath, overwrite });
    console.log(JSON.stringify(initRes, null, 2));
    process.exit(initRes.ok ? 0 : 1);
  }
  const res = queryUxMatrix({ domain, mode, stack, includeCharts, limit, historyPath });
  console.log(asJson ? JSON.stringify(res, null, 2) : formatUxBrief(res));
}
