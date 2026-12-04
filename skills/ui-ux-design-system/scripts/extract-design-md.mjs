#!/usr/bin/env node
/**
 * @file extract-design-md.mjs
 * @description Reverse-engineers a DESIGN.md specification from an existing CSS/HTML/JS/TS/Tailwind codebase
 *   at 0 LLM tokens (inspired by pbakaus/impeccable `/impeccable document`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const STYLE_EXT_RE = /\.(?:css|scss|html?|jsx|tsx|vue|svelte)$/i;
const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.cache', 'dist', 'build', 'coverage', 'releases', 'snapshots',
  '.next', '.nuxt', '.svelte-kit', '.turbo', 'out', 'target', 'vendor', '.venv', '__pycache__',
]);
const LOW_PRIORITY_DESIGN_DIRS = new Set([
  'docs', 'dev-docs', 'doc', 'docs_src', 'examples', 'example', 'playground', 'benchmarks',
  'fixtures', '__fixtures__', '__tests__', 'tests', 'test', 'tutorials', 'samples',
]);

function collectDesignFiles(absRoot, maxFiles = 120) {
  const acc = [];
  let st;
  try {
    st = fs.statSync(absRoot);
  } catch {
    return acc;
  }
  if (st.isFile()) {
    if (STYLE_EXT_RE.test(absRoot) || /tailwind\.config\./i.test(path.basename(absRoot))) acc.push(absRoot);
    return acc;
  }
  const primaryQueue = [{ dir: absRoot, depth: 0 }];
  const lowPriQueue = [];
  let pHead = 0;
  let lHead = 0;

  while ((pHead < primaryQueue.length || lHead < lowPriQueue.length) && acc.length < maxFiles) {
    const item = pHead < primaryQueue.length ? primaryQueue[pHead++] : lowPriQueue[lHead++];
    if (item.depth > 7) continue;
    let entries;
    try {
      entries = fs.readdirSync(item.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (acc.length >= maxFiles) break;
      const lowerName = ent.name.toLowerCase();
      if (IGNORE_DIRS.has(lowerName)) continue;
      if (ent.name.startsWith('.') && lowerName !== '.storybook') continue;
      const full = path.join(item.dir, ent.name);
      if (ent.isDirectory()) {
        if (LOW_PRIORITY_DESIGN_DIRS.has(lowerName)) {
          lowPriQueue.push({ dir: full, depth: item.depth + 1 });
        } else {
          primaryQueue.push({ dir: full, depth: item.depth + 1 });
        }
      } else if (ent.isFile() && (STYLE_EXT_RE.test(ent.name) || /tailwind\.config\./i.test(ent.name))) {
        acc.push(full);
      }
    }
  }
  return acc;
}

function hexAlpha(hex = '') {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 4) {
    return parseInt(clean[3] + clean[3], 16) / 255;
  }
  if (clean.length === 8) {
    return parseInt(clean.slice(6, 8), 16) / 255;
  }
  return 1;
}

function hexLuminance(hex = '') {
  const clean = hex.replace('#', '').trim();
  let r = 0, g = 0, b = 0;
  if (clean.length === 3 || clean.length === 4) {
    r = parseInt(clean[0] + clean[0], 16) / 255;
    g = parseInt(clean[1] + clean[1], 16) / 255;
    b = parseInt(clean[2] + clean[2], 16) / 255;
  } else if (clean.length === 6 || clean.length === 8) {
    r = parseInt(clean.slice(0, 2), 16) / 255;
    g = parseInt(clean.slice(2, 4), 16) / 255;
    b = parseInt(clean.slice(4, 6), 16) / 255;
  } else {
    return 0.5;
  }
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const ROOT_SINGLE_TOKEN_RE = /^(?::root|html|body|\.dark|\[data-theme(?:=[^\]]*)?\])(?:$|[.#:\[])/i;
const CSS_VAR_DECL_RE = /(?:^|[;{])\s*(--[a-zA-Z0-9_-]+)\s*:\s*([^;\n}]+)/g;

function readFileBoundedUtf8(filePath, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size <= 0) return '';
  if (st.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function stripCssComments(text, { stripLineComments = false, preserveStrings = false } = {}) {
  let out = '';
  let quote = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (preserveStrings) {
      if (quote) {
        if (ch === '\\' && i + 1 < n) {
          out += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += ch;
        if (ch === quote || ch === '\n' || ch === '\r') {
          quote = '';
        }
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
    }
    if (ch === '/' && i + 1 < n && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) {
        out += ' ';
        break;
      }
      out += ' ';
      i = close + 2;
      continue;
    }
    if (stripLineComments && ch === '/' && i + 1 < n && text[i + 1] === '/') {
      const prev = i > 0 ? text[i - 1] : '';
      if (prev !== ':' && prev !== '(') {
        const nl = text.indexOf('\n', i + 2);
        if (nl === -1) break;
        out += '\n';
        i = nl + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function extractMarkupStyleSnippets(raw = '') {
  const snippets = [];
  const lower = raw.toLowerCase();
  const n = raw.length;
  const styleRanges = [];
  let i = 0;

  while (i < n) {
    const open = lower.indexOf('<style', i);
    if (open === -1) break;
    const afterTag = lower[open + 6];
    if (afterTag && !/[\s>/]/.test(afterTag)) {
      i = open + 6;
      continue;
    }
    const gt = lower.indexOf('>', open + 6);
    if (gt === -1) break;
    const close = lower.indexOf('</style', gt + 1);
    const end = close === -1 ? n : close;
    const openTag = lower.slice(open, gt + 1);
    const body = raw.slice(gt + 1, end);
    const isScssBlock = /\blang\s*=\s*["']?(?:scss|sass|less)\b/i.test(openTag);
    snippets.push(stripCssComments(body, { stripLineComments: isScssBlock, preserveStrings: true }));
    styleRanges.push([open, close === -1 ? n : close + 8]);
    i = close === -1 ? n : close + 8;
  }

  const inStyleRange = (pos) => styleRanges.some(([s, e]) => pos >= s && pos < e);
  let pos = 0;
  while (pos < n) {
    const idx = lower.indexOf('style', pos);
    if (idx === -1) break;
    pos = idx + 5;
    if (inStyleRange(idx)) continue;
    if (idx === 0 || !/\s/.test(raw[idx - 1])) continue;
    let j = idx + 5;
    while (j < n && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n')) j++;
    if (j >= n || raw[j] !== '=') continue;
    j++;
    while (j < n && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n')) j++;
    if (j >= n) break;
    const q = raw[j];
    if (q !== '"' && q !== "'") continue;
    const closeQ = raw.indexOf(q, j + 1);
    if (closeQ === -1) break;
    snippets.push(stripCssComments(raw.slice(j + 1, closeQ), { preserveStrings: true }));
    pos = closeQ + 1;
  }

  return snippets.join('\n');
}

function sanitizeFontFamilyValue(raw = '') {
  const str = String(raw || '');
  let cut = str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '<' || ch === '>' || ch === '`') {
      cut = i;
      break;
    }
    if (ch === '/' && str[i + 1] === '*') {
      cut = i;
      break;
    }
  }
  const s = str.slice(0, cut);
  let i = 0;
  let outEnd = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const closeIdx = s.indexOf(ch, i + 1);
      if (closeIdx === -1) break;
      outEnd = closeIdx + 1;
      i = closeIdx + 1;
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
      if (i >= s.length) break;
      if (s[i] === ',') {
        i++;
        continue;
      }
      if (s.slice(i).toLowerCase().startsWith('!important')) {
        outEnd = i + '!important'.length;
        break;
      }
      break;
    }
    const segStart = i;
    let hitInvalid = false;
    while (i < s.length && s[i] !== ',') {
      if (s[i] === '"' || s[i] === "'") {
        hitInvalid = true;
        break;
      }
      i++;
    }
    if (i > segStart) outEnd = i;
    if (hitInvalid) break;
    if (i < s.length && s[i] === ',') i++;
  }
  return s.slice(0, outEnd).trim().replace(/,+\s*$/, '').replace(/\s+/g, ' ');
}

function isRootThemeSelector(rawSelector = '') {
  let cleaned = String(rawSelector || '').trim();
  const styleIdx = cleaned.toLowerCase().lastIndexOf('<style');
  if (styleIdx !== -1) {
    const gtIdx = cleaned.indexOf('>', styleIdx);
    if (gtIdx !== -1) cleaned = cleaned.slice(gtIdx + 1).trim();
  }
  const backtickIdx = cleaned.lastIndexOf('`');
  if (backtickIdx !== -1) {
    cleaned = cleaned.slice(backtickIdx + 1).trim();
  }
  if (!cleaned) return false;
  if (/^@theme(?:\s+inline)?$/i.test(cleaned)) return true;
  const parts = cleaned.split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    const tokens = part.split(/[\s>+~]+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((tok) => ROOT_SINGLE_TOKEN_RE.test(tok))) {
      return true;
    }
  }
  return false;
}

function extractCssBlocksLinear(text) {
  const blocks = [];
  const stack = [];
  let stmtStart = 0;
  let quote = '';
  let bracketDepth = 0;
  const n = text.length;

  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        i++;
        continue;
      }
      if (ch === quote || ch === '\n' || ch === '\r') {
        quote = '';
      }
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      bracketDepth = 0;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (stack.length > 0 || bracketDepth > 0) {
        quote = ch;
      }
      continue;
    }
    if (ch === ';') {
      bracketDepth = 0;
      if (stack.length === 0) {
        stmtStart = i + 1;
      }
      continue;
    }
    if (ch === '{') {
      bracketDepth = 0;
      let selectorTrimmed = '';
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        const rawSeg = text.slice(parent.partStart, i);
        const lastSemi = rawSeg.lastIndexOf(';');
        const selectorRaw = lastSemi >= 0 ? rawSeg.slice(lastSemi + 1) : rawSeg;
        if (lastSemi >= 0) {
          parent.declParts.push(rawSeg.slice(0, lastSemi + 1));
        }
        selectorTrimmed = selectorRaw.trim();
      } else {
        const selStart = Math.max(stmtStart, i - 512);
        selectorTrimmed = text.slice(selStart, i).trim();
      }
      const entry = { selector: selectorTrimmed, body: '' };
      blocks.push(entry);
      stack.push({ entry, declParts: [], partStart: i + 1 });
      continue;
    }
    if (ch === '}') {
      bracketDepth = 0;
      if (stack.length > 0) {
        const frame = stack.pop();
        frame.declParts.push(text.slice(frame.partStart, i));
        frame.entry.body = frame.declParts.join(';');
        if (stack.length > 0) {
          stack[stack.length - 1].partStart = i + 1;
        } else {
          stmtStart = i + 1;
        }
      } else {
        stmtStart = i + 1;
      }
    }
  }
  return blocks.filter((b) => b.body.trim());
}

function collectCustomPropertiesFromBody(body, cssVars, { skipVarRef = false, maxVars = Infinity } = {}) {
  CSS_VAR_DECL_RE.lastIndex = 0;
  let m;
  while ((m = CSS_VAR_DECL_RE.exec(body)) !== null && cssVars.size < maxVars) {
    const key = m[1].trim();
    const val = m[2].trim();
    if (!val) continue;
    if (skipVarRef && val.startsWith('var(')) continue;
    if (!cssVars.has(key)) cssVars.set(key, val);
  }
}

/**
 * Extracts CSS variables, recurring hex colors, font families, radii, and easings from workspace styles.
 * @param {string} [targetDir=process.cwd()]
 * @param {{ maxFiles?: number, maxFileBytes?: number }} [options={}]
 */
export function extractDesignTokensFromWorkspace(targetDir = process.cwd(), rawOpts = {}) {
  const { maxFiles = 120, maxFileBytes = DEFAULT_MAX_FILE_BYTES } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const safeMaxFileBytes = Number.isFinite(Number(maxFileBytes)) && Number(maxFileBytes) > 0
    ? Math.min(Math.floor(Number(maxFileBytes)), 4 * 1024 * 1024)
    : DEFAULT_MAX_FILE_BYTES;
  const absRoot = path.resolve(targetDir || process.cwd());
  if (!fs.existsSync(absRoot)) {
    return { ok: false, error: 'path_not_found', target: absRoot };
  }

  const files = collectDesignFiles(absRoot, maxFiles);
  const cssVars = new Map();
  const nonRootCssBodies = [];
  const colorCounts = new Map();
  const fonts = new Map();
  const radii = new Map();
  const easings = new Set();

  for (const f of files) {
    let raw = '';
    try {
      raw = readFileBoundedUtf8(f, safeMaxFileBytes);
    } catch {
      continue;
    }
    if (!raw) continue;

    const isCssLike = /\.(?:css|scss)$/i.test(f);
    const isScss = /\.scss$/i.test(f);
    const isMarkup = /\.(?:html?|vue|svelte)$/i.test(f);
    const clean = stripCssComments(raw, { stripLineComments: isScss, preserveStrings: isCssLike });
    const styleSource = isMarkup ? extractMarkupStyleSnippets(raw) : clean;
    const blocks = extractCssBlocksLinear(styleSource);
    for (const blk of blocks) {
      if (isRootThemeSelector(blk.selector)) {
        collectCustomPropertiesFromBody(blk.body, cssVars);
      } else if (isCssLike) {
        nonRootCssBodies.push(blk.body);
      }
    }

    for (const hex of clean.match(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g) || []) {
      const norm = hex.toLowerCase();
      colorCounts.set(norm, (colorCounts.get(norm) || 0) + 1);
    }

    let fm;
    const fontRx = /font-family\s*:\s*([^;}\n<>`]+)/gi;
    while ((fm = fontRx.exec(styleSource)) !== null) {
      const val = sanitizeFontFamilyValue(fm[1]);
      if (val && !val.startsWith('var(')) fonts.set(val, (fonts.get(val) || 0) + 1);
    }

    let rm;
    const radRx = /border-radius\s*:\s*([^;}\n"'`<>]+)/gi;
    while ((rm = radRx.exec(styleSource)) !== null) {
      const val = rm[1].trim();
      if (val && val !== '0' && val !== '0px') radii.set(val, (radii.get(val) || 0) + 1);
    }

    for (const em of styleSource.match(/cubic-bezier\([^)(\r\n]{1,80}\)/gi) || []) {
      easings.add(em.replace(/\s+/g, ' ').trim());
    }
  }

  // Second pass: capture component/theme custom property definitions (e.g. .excalidraw { --color-primary: ... })
  // only after all files' :root/@theme blocks have been collected.
  if (cssVars.size < 40) {
    for (const body of nonRootCssBodies) {
      if (cssVars.size >= 60) break;
      collectCustomPropertiesFromBody(body, cssVars, { skipVarRef: true, maxVars: 60 });
    }
  }

  const allColors = Array.from(colorCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([hex, count]) => ({ hex, count, luminance: Number(hexLuminance(hex).toFixed(3)) }));
  const topColors = allColors.slice(0, 16);
  const opaqueColors = allColors.filter((c) => hexAlpha(c.hex) >= 0.75);

  const sortedFonts = Array.from(fonts.entries()).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })).slice(0, 6);
  const sortedRadii = Array.from(radii.entries()).sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count })).slice(0, 8);

  const allVarEntries = Array.from(cssVars.entries()).map(([name, value]) => ({ name, value }));
  const varEntries = allVarEntries.slice(0, 40);
  const findVar = (rx) => allVarEntries.find((v) => rx.test(v.name))?.value || '';

  const lightCanvas = opaqueColors.find((c) => c.luminance >= 0.7)?.hex;
  const darkInk = opaqueColors.find((c) => c.luminance <= 0.15)?.hex;
  const accentHex = opaqueColors.find((c) => c.luminance > 0.12 && c.luminance < 0.72)?.hex;

  const summary = {
    bgCanvas: findVar(/^--(?:bg-canvas|bg-primary|bg-base|bg|canvas|surface-bg|default-bg-color)$/i) || lightCanvas || opaqueColors[0]?.hex || '#faf7f2',
    bgSurface: findVar(/^--(?:bg-surface|surface|surface-primary|card|bg-card|bg-elevated|island-bg-color)$/i) || '#ffffff',
    textPrimary: findVar(/^--(?:text-primary|text-main|fg-primary|fg|text|ink|color-text|color-text-primary|text-primary-color)$/i) || darkInk || '#18181b',
    accentPrimary: findVar(/^--(?:accent-primary|color-primary|accent|primary|brand|color-brand)$/i) || accentHex || '#2563eb',
    borderSubtle: findVar(/^--(?:border-subtle|border|divider|line|default-border-color)$/i) || '#e4e4e7',
    primaryFont: sortedFonts[0]?.name || 'system-ui, sans-serif',
  };

  return {
    ok: true,
    target: absRoot,
    filesScanned: files.length,
    summary,
    cssVariables: varEntries,
    topColors,
    fonts: sortedFonts,
    radii: sortedRadii,
    easings: Array.from(easings).slice(0, 6),
  };
}

/**
 * Generates DESIGN.md from extracted codebase tokens.
 */
export function generateDesignMdFromCode(targetDir = process.cwd(), rawOpts = {}) {
  const { outPath = '', overwrite = false, write = true, maxFiles, maxFileBytes } =
    rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const absRoot = path.resolve(targetDir || process.cwd());
  const extractOpts = {};
  if (maxFiles !== undefined) extractOpts.maxFiles = maxFiles;
  if (maxFileBytes !== undefined) extractOpts.maxFileBytes = maxFileBytes;
  const extracted = extractDesignTokensFromWorkspace(absRoot, extractOpts);
  if (!extracted.ok) return extracted;

  let baseOutDir = absRoot;
  try {
    baseOutDir = fs.statSync(absRoot).isFile() ? path.dirname(absRoot) : absRoot;
  } catch (err) {
    return {
      ok: false,
      error: err?.code || 'stat_failed',
      reason: err?.message || 'Failed to inspect target path',
      target: absRoot,
    };
  }
  const targetFile = outPath ? path.resolve(outPath) : path.join(baseOutDir, 'DESIGN.md');

  const s = extracted.summary;
  const varsLines = extracted.cssVariables.length
    ? extracted.cssVariables.slice(0, 18).map((v) => `- \`${v.name}\`: \`${v.value}\``)
    : ['- _(No explicit `:root` custom properties found yet — migrate hardcoded hexes into `:root` tokens.)_'];

  const markdown = [
    `# DESIGN.md — ${path.basename(absRoot)} (Extracted Blueprint)`,
    '',
    `- **Extracted From**: ${extracted.filesScanned} style/component file(s)`,
    `- **Surface Mode**: Operate / Product UI (document derived tokens before adding new screens)`,
    '',
    '## Core Palette Tokens',
    `- **Canvas (\`--bg-canvas\`)**: \`${s.bgCanvas}\``,
    `- **Surface (\`--bg-surface\`)**: \`${s.bgSurface}\``,
    `- **Primary Text (\`--text-primary\`)**: \`${s.textPrimary}\``,
    `- **Accent (\`--accent-primary\`)**: \`${s.accentPrimary}\``,
    `- **Border (\`--border-subtle\`)**: \`${s.borderSubtle}\``,
    '',
    '## Typography, Radii & Motion',
    `- **Primary Font Stack**: ${s.primaryFont}`,
    `- **Radii Scale**: ${extracted.radii.map((r) => `\`${r.value}\``).join(', ') || '`6px`, `10px`, `14px`'}`,
    `- **Custom Easings**: ${extracted.easings.map((e) => `\`${e}\``).join(', ') || '`cubic-bezier(0.22, 1, 0.36, 1)`'}`,
    '',
    '## Discovered `:root` Custom Properties',
    ...varsLines,
    '',
  ].join('\n');

  if (write) {
    try {
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    } catch (err) {
      return {
        ok: false,
        error: err?.code || 'mkdir_failed',
        reason: err?.message || 'Failed to create output directory',
        outPath: targetFile,
      };
    }
    try {
      fs.writeFileSync(targetFile, markdown, { encoding: 'utf8', flag: overwrite ? 'w' : 'wx' });
    } catch (err) {
      if (err?.code === 'EEXIST') {
        let isDir = false;
        try {
          isDir = fs.statSync(targetFile).isDirectory();
        } catch {}
        if (isDir) {
          return {
            ok: false,
            error: 'EISDIR',
            reason: `Output path is a directory: ${targetFile}`,
            outPath: targetFile,
          };
        }
        return { ok: false, exists: true, outPath: targetFile, reason: 'DESIGN.md already exists' };
      }
      return {
        ok: false,
        error: err?.code || 'write_failed',
        reason: err?.message || 'Failed to write DESIGN.md',
        outPath: targetFile,
      };
    }
  }

  return {
    ok: true,
    outPath: targetFile,
    written: Boolean(write),
    filesScanned: extracted.filesScanned,
    summary: extracted.summary,
    markdown,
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
    console.log('Usage: node extract-design-md.mjs [targetDir] [--write] [--overwrite] [--out <DESIGN.md>] [--json]');
    process.exit(0);
  }
  const doWrite = args.includes('--write');
  const overwrite = args.includes('--overwrite');
  const asJson = args.includes('--json');
  let outPath = '';
  let hasOut = false;
  let target = '';
  let cliError = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--out=')) {
      const val = a.slice('--out='.length).trim();
      if (!val || val.startsWith('-')) {
        cliError = 'Missing or invalid path value for --out';
        break;
      }
      outPath = val;
      hasOut = true;
    } else if (a === '--out') {
      const next = i + 1 < args.length ? args[i + 1] : '';
      if (!next || !next.trim() || next.startsWith('-')) {
        cliError = 'Missing or invalid path value for --out';
        break;
      }
      outPath = args[++i].trim();
      hasOut = true;
    } else if (!a.startsWith('-') && !target) {
      target = a;
    }
  }
  if (!cliError && overwrite && !doWrite && !hasOut) {
    cliError = '--overwrite requires --write or --out';
  }
  const shouldWrite = doWrite || hasOut;
  target = target || process.cwd();
  const res = cliError
    ? { ok: false, error: 'invalid_cli_arg', reason: cliError }
    : (shouldWrite
        ? generateDesignMdFromCode(target, { outPath, overwrite, write: true })
        : extractDesignTokensFromWorkspace(target));
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
  } else if (res.ok) {
    console.log(
      shouldWrite
        ? `🎨 [DESIGN.md Extracted] Written to ${res.outPath} (${res.filesScanned} files scanned)`
        : `🎨 [DESIGN Tokens] Scanned ${res.filesScanned} files | canvas=${res.summary.bgCanvas} text=${res.summary.textPrimary} accent=${res.summary.accentPrimary} vars=${res.cssVariables.length}`
    );
  } else {
    console.error(`❌ [extract-design-md] ${res.reason || res.error}`);
    process.exit(1);
  }
}
