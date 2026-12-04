#!/usr/bin/env node
/**
 * @file audit-ui.mjs
 * @description Deterministic offline UI/UX linter inspired by pbakaus/impeccable & Leonxlnx/taste-skill.
 *   Scores 5 technical dimensions (0-4 each, max 20): antiSlop, accessibility, performance, responsive, tokens.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectFilesByExt, findHeadlessBrowserExecutable } from './build-showroom.mjs';

const __filename = fileURLToPath(import.meta.url);
const UI_EXT_RE = /\.(?:html?|css|scss|jsx|tsx|vue|svelte)$/i;
const IGNORE_DIRS = new Set(['node_modules', '.git', '.cache', 'dist', 'build', 'coverage']);

function findLineNumber(text, index) {
  if (index <= 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function parseHexColorRgb(hex = '') {
  const clean = String(hex || '').trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]+$/.test(clean)) return null;
  if (clean.length === 3 || clean.length === 4) {
    if (clean.length === 4 && parseInt(clean[3] + clean[3], 16) === 0) return null;
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (clean.length === 6 || clean.length === 8) {
    if (clean.length === 8 && parseInt(clean.slice(6, 8), 16) === 0) return null;
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return null;
}

function relativeLuminance([r8, g8, b8]) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r8) + 0.7152 * lin(g8) + 0.0722 * lin(b8);
}

/**
 * Computes WCAG 2.1 contrast ratio between two hex colors (#rgb / #rrggbb).
 * @param {string} hexA
 * @param {string} hexB
 * @returns {number|null}
 */
export function computeWcagContrastRatio(hexA = '', hexB = '') {
  const rgbA = parseHexColorRgb(hexA);
  const rgbB = parseHexColorRgb(hexB);
  if (!rgbA || !rgbB) return null;
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return Number(((bright + 0.05) / (dark + 0.05)).toFixed(2));
}

/**
 * Audits a single UI/CSS/markup file across 5 craft dimensions.
 * @param {string} content
 * @param {string} [filePath='ui.html']
 */
function findLayoutKeyframeMatch(text) {
  const kfHeaderRe = /@keyframes\s+[A-Za-z0-9_-]+\s*\{/gi;
  let m;
  while ((m = kfHeaderRe.exec(text)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') depth--;
      i++;
    }
    const blockBody = text.slice(m.index + m[0].length, Math.max(m.index + m[0].length, i - 1));
    const propHit = /(?<![-\w])(?:width|height|top|left|margin|padding)\s*:/i.exec(blockBody);
    if (propHit) {
      return { index: m.index + m[0].length + propHit.index };
    }
  }
  return null;
}

export function auditUiContent(content = '', filePath = 'ui.html') {
  const rawText = typeof content === 'string' ? content : String(content || '');
  const isMarkupFile = /\.(?:html?|jsx|tsx|vue|svelte)$/i.test(filePath);
  const scrubPreserveNewlines = (m) => m.replace(/[^\n]/g, ' ');
  const styleAndMarkupText = isMarkupFile
    ? rawText
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, scrubPreserveNewlines)
        .replace(/<!--[\s\S]*?-->/g, scrubPreserveNewlines)
        .replace(/\/\*[\s\S]*?\*\//g, scrubPreserveNewlines)
        .replace(/data:image\/[^"'\s)]+/gi, 'data:image/scrubbed')
    : rawText.replace(/\/\*[\s\S]*?\*\//g, scrubPreserveNewlines);
  const text = styleAndMarkupText;
  const findings = [];
  const deductions = { antiSlop: 0, accessibility: 0, performance: 0, responsive: 0, tokens: 0 };

  const add = (dimension, severity, ruleId, line, message, penalty = 1) => {
    findings.push({ dimension, severity, ruleId, line, message, file: filePath });
    deductions[dimension] = Math.min(4, (deductions[dimension] || 0) + penalty);
  };

  // 1. Anti-Slop (Impeccable & Taste clichés)
  const aiPurpleGlow = text.match(/linear-gradient\([^)]*(?:#(?:6366f1|8b5cf6|a855f7|00f2fe|7c3aed)|indigo-\d00|purple-\d00)[^)]*(?:#(?:a855f7|ec4899|06b6d4|38ef7d|0d1117)|purple-\d00|pink-\d00|cyan-\d00)/i);
  if (aiPurpleGlow) {
    add('antiSlop', 'medium', 'cliche-ai-gradient', findLineNumber(text, aiPurpleGlow.index), 'Generic AI indigo/purple/cyber gradient detected; derive domain palette via query-ux-matrix.mjs.', 2);
  }
  const cyberHud = text.match(/#0d1117[\s\S]{0,400}#00f2fe|#00f2fe[\s\S]{0,400}#0d1117/i);
  if (cyberHud) {
    add('antiSlop', 'high', 'legacy-preset-clone', findLineNumber(text, cyberHud.index), 'Cloned legacy #0d1117 + #00f2fe preset detected; synthesize fresh domain tokens.', 2);
  }
  const emojiIconMatches = text.match(/<(?:button|a|span|div)[^>]*class\s*=\s*['"][^'"]*\bicon\b[^'"]*['"][^>]*>\s*[\u{1F300}-\u{1FAFF}]/gu) || [];
  if (emojiIconMatches.length >= 3) {
    add('antiSlop', 'low', 'emoji-as-ui-icons', 1, 'Using multiple raw emojis inside .icon containers; prefer crisp SVG icons for studio polish.', 1);
  }
  // Second-gen AI tells (frontend-design) & copywriting/structural slop (taste-skill 2.5 copy-lint)
  const claudePaletteHit = text.match(/#f[45]f[12]e[ab][\s\S]{0,600}#d97757|#d97757[\s\S]{0,600}#f[45]f[12]e[ab]/i);
  if (claudePaletteHit) {
    add('antiSlop', 'low', 'cliche-claude-terracotta', findLineNumber(text, claudePaletteHit.index), 'Templated cream + terracotta (#f4f1ea + #d97757) AI tell detected; derive palette from the brief.', 1);
  }
  const arrowButtons = text.match(/<(?:a|button)\b[^>]*>[^<\n]{1,80}→\s*<\/(?:a|button)>/gi) || [];
  if (arrowButtons.length >= 4) {
    add('antiSlop', 'low', 'template-arrow-buttons', 1, `${arrowButtons.length} buttons/links append decorative "→"; keep CTAs direct without template chrome.`, 1);
  }
  const loremHit = text.match(/\b(?:lorem\s+ipsum|dolor\s+sit\s+amet|consectetur\s+adipiscing)\b/i);
  if (loremHit) {
    add('antiSlop', 'medium', 'placeholder-lorem-copy', findLineNumber(text, loremHit.index), 'Placeholder Lorem ipsum copy detected; ship real domain copy instead.', 1);
  }
  const eyebrowNodes = text.match(/<(?:div|span|p)\b[^>]*\bclass\s*=\s*['"][^'"]*\b(?:eyebrow|kicker|overline|section-label)\b[^'"]*['"][^>]*>/gi) || [];
  if (eyebrowNodes.length >= 4 && /text-transform\s*:\s*uppercase/i.test(text)) {
    add('antiSlop', 'low', 'eyebrow-caps-spam', 1, `${eyebrowNodes.length} uppercase eyebrow labels detected; avoid repeating tracked-out ALL-CAPS tags above every block.`, 1);
  }
  const fakeSeqHits = text.match(/<(?:div|span|p|h[2-6])\b(?![^>]*data-(?:steps|timeline))[^>]*>\s*0[1-9](?:\s*<\/|\s*[./—-])?/gi) || [];
  if (fakeSeqHits.length >= 3) {
    add('antiSlop', 'low', 'decorative-fake-numbering', 1, 'Decorative 01/02/03 numbering on non-sequential elements; reserve step numbers for real sequences or <ol>.', 1);
  }
  // Taste 2.5 contact hygiene & Emil Kowalski micro-interaction craft
  const fakeContactHit = text.match(/\b(?:hello|info|contact|support)@(?:acme|company|brand|startup|mycorp)\.(?:com|io|co)\b|\+1\s*\(?555\)?[\s.-]\d{3}[\s.-]\d{4}/i);
  if (fakeContactHit) {
    add('antiSlop', 'low', 'invented-contact-data', findLineNumber(text, fakeContactHit.index), 'Invented placeholder email/phone detected; use RFC .example domains and never real-format placeholder phone numbers.', 1);
  }
  const scaleZeroHit = text.match(/transform\s*:\s*[^;}\n]*\bscale\(\s*0(?:\.0+)?\s*\)/i);
  if (scaleZeroHit) {
    add('antiSlop', 'low', 'motion-scale-zero', findLineNumber(text, scaleZeroHit.index), 'Animating from scale(0) pops unnaturally; start from scale(0.95) with opacity: 0.', 1);
  }

function scanOpeningTagEnd(s, startIdx) {
  let i = startIdx;
  let inQuote = null;
  let esc = false;
  let braceDepth = 0;
  while (i < s.length) {
    const ch = s[i];
    if (inQuote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inQuote) inQuote = null;
    } else if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === '>' && braceDepth === 0) {
      break;
    }
    i++;
  }
  return i;
}

function maskOpeningTagAttributeValues(tag) {
  let out = '';
  let inQuote = null;
  let esc = false;
  let braceDepth = 0;
  for (let i = 0; i < tag.length; i++) {
    const ch = tag[i];
    if (inQuote) {
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === inQuote) {
        inQuote = null;
        if (braceDepth === 0) out += ch;
      }
      continue;
    }
    if (braceDepth > 0) {
      if (ch === '\'' || ch === '"' || ch === '`') {
        inQuote = ch;
      } else if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth--;
        if (braceDepth === 0) out += '}';
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
      out += ch;
    } else if (ch === '{') {
      braceDepth = 1;
      out += '{';
    } else {
      out += ch;
    }
  }
  return out;
}

function findClickableNonSemanticTag(text) {
  const s = String(text || '');
  const openTagRe = /<(div|span)\b/gi;
  let m;
  while ((m = openTagRe.exec(s)) !== null) {
    const endIdx = scanOpeningTagEnd(s, m.index + m[0].length);
    const tag = s.slice(m.index, Math.min(s.length, endIdx + 1));
    if (/(?:\bon[cC]lick\s*=|@click\s*=)/.test(tag)) {
      const hasRoleButton = /\brole\s*=\s*(?:['"]button['"]|\{\s*['"]button['"]\s*\})/i.test(tag);
      const hasTabIndex = /\btabindex\s*=/i.test(tag);
      if (!hasRoleButton || !hasTabIndex) {
        return { index: m.index, tag };
      }
    }
  }
  return null;
}

function findImgMissingAltTag(text) {
  const s = String(text || '');
  const openImgRe = /<img(?=[\s/>])/gi;
  let m;
  while ((m = openImgRe.exec(s)) !== null) {
    const endIdx = scanOpeningTagEnd(s, m.index + m[0].length);
    const tag = s.slice(m.index, Math.min(s.length, endIdx + 1));
    const maskedTag = maskOpeningTagAttributeValues(tag);
    if (!/(?<![-\w])alt\s*=/i.test(maskedTag)) {
      return { index: m.index, tag };
    }
    openImgRe.lastIndex = Math.min(s.length, endIdx + 1);
  }
  return null;
}
  const outlineNone = text.match(/outline\s*:\s*(?:none|0)\b/i);
  if (outlineNone && !/:focus-visible\b/i.test(text)) {
    add('accessibility', 'high', 'missing-focus-visible', findLineNumber(text, outlineNone.index), 'outline: none/0 used without any :focus-visible replacement indicator.', 2);
  }
  const reducedMotionKill = text.match(/@media\s*\(\s*prefers-reduced-motion[\s\S]{0,280}animation-duration\s*:\s*0\.0+1m?s/i);
  if (reducedMotionKill) {
    add('accessibility', 'medium', 'blanket-motion-kill', findLineNumber(text, reducedMotionKill.index), 'Blanket 0.01ms prefers-reduced-motion kill removes intentional state feedback; swap to crisp opacity/instant transitions.', 1);
  }
  const clickableDiv = findClickableNonSemanticTag(text);
  if (clickableDiv) {
    add('accessibility', 'high', 'clickable-non-semantic', findLineNumber(text, clickableDiv.index), 'Clickable <div>/<span> lacks semantic <button> or role="button" + tabindex.', 2);
  }
  const imgNoAlt = findImgMissingAltTag(text);
  if (imgNoAlt) {
    add('accessibility', 'medium', 'img-missing-alt', findLineNumber(text, imgNoAlt.index), '<img> element missing alt attribute.', 1);
  }

  // 3. Performance
  const transAll = text.match(/transition\s*:\s*all\b/i);
  if (transAll) {
    add('performance', 'medium', 'transition-all', findLineNumber(text, transAll.index), 'transition: all animates layout properties; restrict to transform and opacity.', 1);
  }
  const easeInUi = text.match(/transition(?:-timing-function)?\s*:[^;}\n]*\bease-in\b(?!-out)/i);
  if (easeInUi) {
    add('performance', 'low', 'motion-ease-in-ui', findLineNumber(text, easeInUi.index), 'ease-in makes UI transitions feel sluggish on start; use strong ease-out (e.g. cubic-bezier(0.23, 1, 0.32, 1)).', 1);
  }
  const layoutAnim = findLayoutKeyframeMatch(text);
  if (layoutAnim) {
    add('performance', 'high', 'layout-keyframe-animation', findLineNumber(text, layoutAnim.index), 'Keyframe animates layout-thrashing property (width/height/top/left/margin/padding); use transform.', 2);
  }
  const heavyBlurMatches = text.match(/backdrop-filter\s*:\s*blur\(\s*(?:2[5-9]|[3-9]\d|\d{3,})px\)/gi) || [];
  if (heavyBlurMatches.length >= 2) {
    add('performance', 'low', 'excessive-backdrop-blur', 1, 'Multiple heavy backdrop-filter blurs (>=25px) risk GPU frame drops; cap blur or surface count.', 1);
  }

  // 4. Responsive & Overflow
  const raw100vh = text.match(/\b100vh\b/i);
  if (raw100vh && !/\b100dvh\b/i.test(text)) {
    add('responsive', 'low', 'vh-instead-of-dvh', findLineNumber(text, raw100vh.index), '100vh used without 100dvh mobile viewport fallback.', 1);
  }
  const ellipsisNoMinWidth = text.match(/text-overflow\s*:\s*ellipsis\b/i);
  if (ellipsisNoMinWidth && !/min-width\s*:\s*0\b/i.test(text)) {
    add('responsive', 'medium', 'ellipsis-missing-min-width', findLineNumber(text, ellipsisNoMinWidth.index), 'text-overflow: ellipsis without min-width: 0 can break flex truncation.', 1);
  }
  const fixedWideWidth = text.match(/(?<![-\w])width\s*:\s*(?:7[6-9]\d|[89]\d\d|\d{4,})px\b/i);
  if (fixedWideWidth && !/max-width\s*:/i.test(text)) {
    add('responsive', 'medium', 'fixed-wide-px-width', findLineNumber(text, fixedWideWidth.index), 'Large fixed px width without max-width causes horizontal overflow on narrow viewports.', 2);
  }

  // 5. Token & System Hygiene + WCAG Root Contrast + Localized Overflow
  const rootRe = /:root\s*\{[\s\S]*?\}/g;
  const rootBlocks = [];
  let rm;
  while ((rm = rootRe.exec(styleAndMarkupText)) !== null) {
    rootBlocks.push({ text: rm[0], index: rm.index });
  }
  if (rootBlocks.length > 0) {
    const mergedVarMap = new Map();
    const bgKeys = ['--bg-canvas', '--bg-primary', '--bg', '--bg-surface', '--surface'];
    const fgKeys = ['--text-primary', '--fg', '--text', '--fg-primary', '--ink'];
    let reportedLowContrast = false;
    for (const blk of rootBlocks) {
      const localMap = new Map();
      const varRx = /(--[a-zA-Z0-9_-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\b/g;
      let vm;
      while ((vm = varRx.exec(blk.text)) !== null) {
        if (parseHexColorRgb(vm[2]) !== null) {
          const k = vm[1].toLowerCase();
          localMap.set(k, vm[2]);
          mergedVarMap.set(k, vm[2]);
        }
      }
      if (!reportedLowContrast) {
        const bgEntry = bgKeys.map((k) => [k, localMap.get(k)]).find(([, v]) => Boolean(v));
        const fgEntry = fgKeys.map((k) => [k, localMap.get(k)]).find(([, v]) => Boolean(v));
        if (bgEntry && fgEntry) {
          const ratio = computeWcagContrastRatio(bgEntry[1], fgEntry[1]);
          if (ratio !== null && ratio < 4.5) {
            reportedLowContrast = true;
            add('accessibility', 'high', 'low-root-contrast', findLineNumber(styleAndMarkupText, blk.index), `Low WCAG contrast (${ratio}:1 < 4.5:1) between ${bgEntry[0]} (${bgEntry[1]}) and ${fgEntry[0]} (${fgEntry[1]}).`, 2);
          }
        }
      }
    }
    if (!reportedLowContrast) {
      const bgEntry = bgKeys.map((k) => [k, mergedVarMap.get(k)]).find(([, v]) => Boolean(v));
      const fgEntry = fgKeys.map((k) => [k, mergedVarMap.get(k)]).find(([, v]) => Boolean(v));
      if (bgEntry && fgEntry) {
        const ratio = computeWcagContrastRatio(bgEntry[1], fgEntry[1]);
        if (ratio !== null && ratio < 4.5) {
          add('accessibility', 'high', 'low-root-contrast', findLineNumber(styleAndMarkupText, rootBlocks[rootBlocks.length - 1].index), `Low WCAG contrast (${ratio}:1 < 4.5:1) between ${bgEntry[0]} (${bgEntry[1]}) and ${fgEntry[0]} (${fgEntry[1]}).`, 2);
        }
      }
    }
  }
  const nowrapClipMatch = /\{[^}]*white-space\s*:\s*nowrap[^}]*(?<![-\w])width\s*:\s*(?:[1-9]\d|1[0-7]\d)px\b[^}]*\}|\{[^}]*(?<![-\w])width\s*:\s*(?:[1-9]\d|1[0-7]\d)px\b[^}]*white-space\s*:\s*nowrap[^}]*\}/i.exec(styleAndMarkupText);
  if (nowrapClipMatch && !/text-overflow\s*:\s*ellipsis|overflow\s*:\s*hidden/i.test(nowrapClipMatch[0])) {
    add('responsive', 'low', 'nowrap-fixed-width-clip', findLineNumber(styleAndMarkupText, nowrapClipMatch.index), 'Fixed narrow px width with white-space: nowrap risks clipping localized RU/DE labels; use min-width or ellipsis.', 1);
  }
  const bodyWithoutRoot = styleAndMarkupText
    .replace(/:root\s*\{[\s\S]*?\}/g, '')
    .replace(/--[a-zA-Z0-9_-]+\s*:\s*[^;\n}]+/g, '');
  const rawHexes = bodyWithoutRoot.match(/(?<!&)#[0-9a-fA-F]{3,8}\b/g) || [];
  const uniqNonVarHex = new Set(rawHexes.map((h) => h.toLowerCase()));
  const usesCssVars = /var\(--[a-z0-9-]+/i.test(styleAndMarkupText);
  if (uniqNonVarHex.size >= 10 && !usesCssVars) {
    add('tokens', 'medium', 'untokenized-hardcoded-colors', 1, `${uniqNonVarHex.size} hardcoded hex colors with no CSS custom properties (:root var(--...)).`, 2);
  } else if (uniqNonVarHex.size >= 18) {
    add('tokens', 'low', 'excess-raw-hex-drift', 1, `${uniqNonVarHex.size} un-tokenized raw hex literals outside :root.`, 1);
  }
  const radii = new Set(
    (styleAndMarkupText.match(/border-radius\s*:\s*([^;}\n]+)/gi) || [])
      .map((r) => r.replace(/\s*!important/gi, '').toLowerCase().trim())
      .filter((r) => !/border-radius\s*:\s*0(?:px)?$/.test(r))
  );
  if (radii.size >= 7) {
    add('tokens', 'low', 'border-radius-drift', 1, `${radii.size} distinct border-radius values; consolidate into a coherent token scale.`, 1);
  }

  const dimensions = {
    antiSlop: Math.max(0, 4 - deductions.antiSlop),
    accessibility: Math.max(0, 4 - deductions.accessibility),
    performance: Math.max(0, 4 - deductions.performance),
    responsive: Math.max(0, 4 - deductions.responsive),
    tokens: Math.max(0, 4 - deductions.tokens),
  };
  const totalScore = Object.values(dimensions).reduce((a, b) => a + b, 0);

  return {
    ok: findings.every((f) => f.severity !== 'high'),
    file: filePath,
    score: totalScore,
    maxScore: 20,
    dimensions,
    findings,
  };
}

export function auditUiPath(targetPath = process.cwd(), options = {}) {
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: 'path_not_found', target: abs, filesScanned: 0, averageScore: 0, results: [], findings: [] };
  }
  const readFile = typeof options?.readFileSync === 'function' ? options.readFileSync : fs.readFileSync;
  const files = collectFilesByExt(abs, UI_EXT_RE, IGNORE_DIRS);
  const results = [];
  const unreadableFiles = [];
  for (const f of files) {
    const relName = path.relative(abs, f) || path.basename(f);
    let content;
    try {
      content = readFile(f, 'utf8');
    } catch (err) {
      unreadableFiles.push({
        file: relName,
        code: String(err?.code || 'READ_ERROR'),
        message: String(err?.message || 'unreadable_file'),
      });
      continue;
    }
    results.push(auditUiContent(content, relName));
  }
  const allFindings = results.flatMap((r) => r.findings);
  const allUnreadable = files.length > 0 && results.length === 0 && unreadableFiles.length > 0;
  const avg = results.length > 0
    ? Number((results.reduce((s, r) => s + r.score, 0) / results.length).toFixed(1))
    : (allUnreadable ? 0 : 20);
  const report = {
    ok: !allUnreadable && allFindings.every((f) => f.severity !== 'high'),
    target: abs,
    filesScanned: results.length,
    averageScore: avg,
    maxScore: 20,
    results,
    findings: allFindings,
  };
  if (unreadableFiles.length > 0) {
    report.unreadableFiles = unreadableFiles;
    report.unreadableCount = unreadableFiles.length;
  }
  return report;
}

export function formatUiAuditReport(report = {}) {
  const safeRep = report && typeof report === 'object' ? report : {};
  if (safeRep.error) return `❌ [UI Audit] ${safeRep.error}: ${safeRep.target || ''}`;
  const lines = [
    `🎨 [UI/UX Craft Audit] Files: ${safeRep.filesScanned ?? 1} | Score: ${safeRep.averageScore ?? safeRep.score}/20 | Status: ${safeRep.ok ? 'PASS' : 'NEEDS POLISH'}`,
  ];
  for (const f of (safeRep.findings || []).slice(0, 18)) {
    lines.push(`  - [${String(f.severity).toUpperCase()} · ${f.dimension}/${f.ruleId}] ${f.file}:L${f.line} — ${f.message}`);
  }
  if (Array.isArray(safeRep.unreadableFiles) && safeRep.unreadableFiles.length > 0) {
    const sample = safeRep.unreadableFiles.slice(0, 3).map((u) => `${u.file} (${u.code || 'READ_ERROR'})`).join(', ');
    lines.push(`  ⚠️ Unreadable files skipped: ${safeRep.unreadableFiles.length} (${sample})`);
  }
  if ((safeRep.findings || []).length === 0 && (!safeRep.viewports || safeRep.viewports.skipped || (safeRep.viewports.ok && !safeRep.viewports.error))) {
    lines.push('  ✅ Zero anti-slop, a11y, performance, responsive, or token issues found.');
  }
  if (safeRep.viewports && !safeRep.viewports.skipped) {
    const vpResults = Array.isArray(safeRep.viewports.results) ? safeRep.viewports.results : [];
    const failedVp = vpResults.filter((r) => !r.ok);
    const vpError = safeRep.viewports.error ? String(safeRep.viewports.error) : '';
    if (vpError && vpResults.length === 0) {
      lines.push(`  📐 Viewports: ERROR (${vpError})`);
    } else {
      lines.push(`  📐 Viewports: ${vpResults.length} checked, ${failedVp.length} failed${vpError ? ` | ERROR (${vpError})` : ''}`);
    }
    for (const r of failedVp.slice(0, 6)) {
      const overflowPx = Number(r.overflowPx ?? 0);
      const hasOverflow = Boolean(r.hasHorizontalOverflow) || overflowPx > 2;
      lines.push(`    - [${r.width}px] overflow=${hasOverflow} (${overflowPx}px) brokenImgs=${r.brokenImages ?? 0} emptySections=${r.emptySections ?? 0}${r.error ? ` error=${r.error}` : ''}`);
    }
  }
  return lines.join('\n');
}

export function sendCdpCommand(ws, id, method, params = {}, cmdTimeoutMs = 5000) {
  if (!ws || ws.readyState !== 1) {
    return Promise.reject(new Error(`CDP socket closed: ${method}`));
  }
  const effectiveTimeout = Math.max(250, Number(cmdTimeoutMs) || 5000);
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onErr);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new Error(`CDP timeout: ${method}`));
    }, effectiveTimeout);
    function onClose() {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new Error(`CDP socket closed: ${method}`));
    }
    function onErr(ev) {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(ev?.error || new Error(`CDP socket error: ${method}`));
    }
    function onMsg(ev) {
      let msg;
      try { msg = JSON.parse(String(ev?.data ?? '')); } catch { return; }
      if (msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id === id) {
        if (settled) return;
        settled = true;
        cleanup();
        if (msg.error) rejectPromise(new Error(msg.error.message || method));
        else resolvePromise(msg.result || {});
      }
    }
    ws.addEventListener('message', onMsg);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onErr);
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        rejectPromise(err);
      }
    }
  });
}

function isBlockedMetadataIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

function parseIpv6Hextets(rawHost = '') {
  const clean = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!clean.includes(':')) return null;
  const dblParts = clean.split('::');
  if (dblParts.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tok);
        if (!m) return null;
        const octs = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
        if (octs.some((o) => o > 255)) return null;
        out.push((octs[0] << 8) | octs[1], (octs[2] << 8) | octs[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        out.push(parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const head = parsePart(dblParts[0]);
  if (!head) return null;
  if (dblParts.length === 1) {
    return head.length === 8 ? head : null;
  }
  const tail = parsePart(dblParts[1]);
  if (!tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function isBlockedMetadataHost(rawHostname = '') {
  const host = String(rawHostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.goog') ||
    host === 'metadata' ||
    host === 'instance-data' ||
    host === 'metadata.azure.com' ||
    host === 'metadata.tencentyun.com' ||
    host === 'fd00:ec2::254'
  ) {
    return true;
  }
  if (isBlockedMetadataIpv4(host)) return true;
  const h = parseIpv6Hextets(host);
  if (h) {
    // Link-local fe80::/10
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    // AWS IPv6 IMDS fd00:ec2::254 in any expanded form
    if (
      h[0] === 0xfd00 && h[1] === 0x0ec2 &&
      h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254
    ) {
      return true;
    }
    // IPv4-compatible ::/96 (excluding :: and ::1), IPv4-mapped ::ffff:0:0/96, IPv4-translated ::ffff:0:0:0/96
    const p4 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0;
    const isV4Compat = p4 && h[4] === 0 && h[5] === 0 && !(h[6] === 0 && h[7] <= 1);
    const isV4Mapped = p4 && h[4] === 0 && h[5] === 0xffff;
    const isV4Translated = p4 && h[4] === 0xffff && h[5] === 0;
    // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48 (RFC 8215)
    const isNat64WellKnown = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    const isNat64Local = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001;
    if (isV4Compat || isV4Mapped || isV4Translated || isNat64WellKnown || isNat64Local) {
      if (isBlockedMetadataIpv4(hextetsToIpv4(h[6], h[7]))) return true;
    }
    // 6to4 2002::/16 embedding IPv4 in h[1], h[2]
    if (h[0] === 0x2002 && isBlockedMetadataIpv4(hextetsToIpv4(h[1], h[2]))) {
      return true;
    }
  }
  return false;
}

export function extractDevToolsWsUrl(stderrBuf = '') {
  const m = /DevTools listening on (ws:\/\/[^\s]+)[ \t]*\r?\n/i.exec(String(stderrBuf || ''));
  return m ? m[1] : null;
}

export async function terminateBrowserProcess(
  proc,
  {
    platform = process.platform,
    termTimeoutMs = 400,
    killTimeoutMs = 400,
    execFileSyncFn = execFileSync,
  } = {}
) {
  if (!proc || !proc.pid) return;
  const isAlive = () => proc.exitCode === null && proc.signalCode === null;
  const waitForExit = (timeoutMs) => new Promise((res) => {
    if (!isAlive()) {
      res(true);
      return;
    }
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (typeof proc.off === 'function') proc.off('exit', onExit);
      else if (typeof proc.removeListener === 'function') proc.removeListener('exit', onExit);
      res(false);
    }, timeoutMs);
    proc.once('exit', onExit);
  });

  if (platform === 'win32' && isAlive()) {
    try {
      execFileSyncFn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2000,
      });
    } catch {}
  }
  if (!isAlive()) return;
  try { proc.kill('SIGTERM'); } catch {}
  const exitedAfterTerm = await waitForExit(termTimeoutMs);
  if (!exitedAfterTerm && platform !== 'win32' && isAlive()) {
    try { proc.kill('SIGKILL'); } catch {}
    await waitForExit(killTimeoutMs);
  }
}

/**
 * Multi-viewport headless browser gate (1440/1024/768/390) verifying overflow and broken hero/image slots.
 * @param {string} targetUrlOrHtmlPath
 * @param {{ widths?: number[], timeoutMs?: number }} [options={}]
 */
export async function auditUiViewports(targetUrlOrHtmlPath = '', rawOpts = {}) {
  const { widths = [1440, 1024, 768, 390], timeoutMs = 12000 } =
    rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const raw = String(targetUrlOrHtmlPath || '').trim();
  if (!raw) return { ok: false, skipped: false, error: 'missing_target', results: [] };
  if (!Array.isArray(widths) || widths.length === 0) {
    return { ok: false, skipped: false, error: 'invalid_widths', results: [] };
  }
  const normalizedWidths = [];
  for (const wRaw of widths) {
    const w = Number(wRaw);
    if (!Number.isInteger(w) || w <= 0) {
      return { ok: false, skipped: false, error: 'invalid_widths', results: [] };
    }
    normalizedWidths.push(w);
  }
  const safeTimeoutMs = Math.max(500, Number(timeoutMs) || 12000);
  const cdpCmdTimeoutMs = Math.min(5000, safeTimeoutMs);

  let targetUrl = raw;
  let localPathToValidate = '';
  let fileUrlSuffix = '';
  if (/^https?:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return { ok: false, skipped: false, error: 'invalid_url', target: raw, results: [] };
    }
    if (isBlockedMetadataHost(parsed.hostname)) {
      return { ok: false, skipped: false, error: 'blocked_metadata_url', target: raw, results: [] };
    }
    targetUrl = parsed.href;
  } else if (/^file:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
        return { ok: false, skipped: false, error: 'invalid_url', target: raw, results: [] };
      }
      if (parsed.hostname.toLowerCase() === 'localhost') {
        const localParsed = new URL(parsed.href);
        localParsed.hostname = '';
        localPathToValidate = fileURLToPath(localParsed);
      } else {
        localPathToValidate = fileURLToPath(parsed);
      }
      fileUrlSuffix = `${parsed.search || ''}${parsed.hash || ''}`;
    } catch {
      return { ok: false, skipped: false, error: 'invalid_url', target: raw, results: [] };
    }
  } else {
    localPathToValidate = raw;
  }

  if (localPathToValidate) {
    const abs = path.resolve(localPathToValidate);
    if (!fs.existsSync(abs)) {
      return { ok: false, skipped: false, error: 'target_not_found', target: abs, results: [] };
    }
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      return { ok: false, skipped: false, error: 'target_not_found', target: abs, results: [] };
    }
    if (st.isDirectory()) {
      const indexCand = path.join(abs, 'index.html');
      let htmlEntry = '';
      try {
        if (fs.statSync(indexCand).isFile()) htmlEntry = indexCand;
      } catch {}
      if (!htmlEntry) {
        const htmlFiles = collectFilesByExt(abs, /\.html?$/i, IGNORE_DIRS);
        if (htmlFiles[0]) htmlEntry = htmlFiles[0];
      }
      if (!htmlEntry) {
        return { ok: true, skipped: true, reason: 'non_html_target', target: abs, results: [] };
      }
      targetUrl = `${pathToFileURL(htmlEntry).href}${fileUrlSuffix}`;
    } else if (!/\.html?$/i.test(abs)) {
      return { ok: true, skipped: true, reason: 'non_html_target', target: abs, results: [] };
    } else {
      targetUrl = `${pathToFileURL(abs).href}${fileUrlSuffix}`;
    }
  }

  const browserExe = findHeadlessBrowserExecutable();
  if (!browserExe || typeof globalThis.WebSocket !== 'function') {
    return { ok: true, skipped: true, reason: 'no_headless_browser', target: targetUrl, results: [] };
  }

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-viewports-'));
  let proc = null;
  let ws = null;
  let connected = false;
  try {
    proc = spawn(
      browserExe,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${tmpProfile}`,
        targetUrl,
      ],
      { detached: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
    );

    const wsBaseUrl = await new Promise((resolveUrl, rejectUrl) => {
      let buf = '';
      let settled = false;
      const cleanupProc = () => {
        clearTimeout(t);
        proc.stderr?.off('data', onData);
        proc.stderr?.resume();
        proc.off('exit', onExit);
        proc.off('error', onErr);
      };
      const t = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupProc();
        rejectUrl(new Error('devtools_listen_timeout'));
      }, Math.min(6000, safeTimeoutMs));
      const onData = (chunk) => {
        if (settled) return;
        buf += chunk.toString('utf8');
        if (buf.length > 65536) buf = buf.slice(-16384);
        const wsUrl = extractDevToolsWsUrl(buf);
        if (wsUrl) {
          settled = true;
          cleanupProc();
          resolveUrl(wsUrl);
        }
      };
      const onExit = (code) => {
        if (settled) return;
        settled = true;
        cleanupProc();
        rejectUrl(new Error(`browser_exited_${code}`));
      };
      const onErr = (err) => {
        if (settled) return;
        settled = true;
        cleanupProc();
        rejectUrl(err || new Error('browser_spawn_error'));
      };
      proc.stderr?.on('data', onData);
      proc.once('exit', onExit);
      proc.once('error', onErr);
    });
    proc.on('error', () => {});

    const httpBase = wsBaseUrl.replace(/^ws:/i, 'http:').replace(/\/devtools\/browser\/.*$/, '');
    let pageTarget = null;
    const targetDeadline = Date.now() + Math.min(3000, safeTimeoutMs);
    while (Date.now() <= targetDeadline) {
      try {
        const targetsRes = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(1500) });
        const targets = await targetsRes.json();
        const pageTargets = (Array.isArray(targets) ? targets : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        pageTarget = pageTargets.find((t) => t.url && t.url !== 'about:blank') || pageTargets[0] || null;
        if (pageTarget) break;
      } catch {}
      if (proc.exitCode !== null || proc.signalCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageTarget) {
      return { ok: true, skipped: true, reason: 'no_page_target', target: targetUrl, results: [] };
    }

    ws = new globalThis.WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws_open_timeout')), Math.min(3000, safeTimeoutMs));
      ws.addEventListener('open', () => { clearTimeout(t); res(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); rej(e?.error || new Error('ws_error')); }, { once: true });
    });
    connected = true;

    let seq = 1;
    await sendCdpCommand(ws, seq++, 'Page.enable', {}, cdpCmdTimeoutMs);
    await sendCdpCommand(ws, seq++, 'Runtime.enable', {}, cdpCmdTimeoutMs);
    const isTargetAboutBlank = /^about:blank(?:[?#].*)?$/i.test(targetUrl);
    const isErrorPageUrl = (u) => /^chrome-error:\/\//i.test(String(u || ''));
    const loadDeadline = Date.now() + Math.min(5000, safeTimeoutMs);
    let committedTarget = false;
    while (Date.now() <= loadDeadline) {
      if (ws.readyState !== 1 || proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error('cdp_connection_lost');
      }
      let navFailed = false;
      let pageReady = false;
      try {
        const frameTreeRes = await sendCdpCommand(ws, seq++, 'Page.getFrameTree', {}, cdpCmdTimeoutMs);
        const frame = frameTreeRes?.frameTree?.frame || null;
        const frameUrl = String(frame?.url || '');
        if (frame?.unreachableUrl || isErrorPageUrl(frameUrl)) {
          navFailed = true;
        } else {
          const readyRes = await sendCdpCommand(ws, seq++, 'Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => ({
              href: String(window.location?.href || ''),
              docUrl: String(document.URL || ''),
              ready: document.readyState === 'complete' && Array.from(document.images).every((im) => im.complete),
            }))()`,
          }, cdpCmdTimeoutMs);
          const probe = readyRes?.result?.value;
          const href = String(probe?.href || '');
          const docUrl = String(probe?.docUrl || '');
          if (isErrorPageUrl(href) || isErrorPageUrl(docUrl)) {
            navFailed = true;
          } else {
            const effectiveUrl = href || docUrl || frameUrl;
            const stillBlank = !isTargetAboutBlank && (!effectiveUrl || effectiveUrl === 'about:blank' || frameUrl === 'about:blank');
            if (!stillBlank) {
              committedTarget = true;
              if (probe?.ready === true) {
                pageReady = true;
              }
            }
          }
        }
      } catch (pollErr) {
        if (ws.readyState !== 1 || proc.exitCode !== null || proc.signalCode !== null) {
          throw pollErr;
        }
      }
      if (navFailed) throw new Error('navigation_failed');
      if (pageReady) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!committedTarget) {
      throw new Error('navigation_failed');
    }

    const results = [];
    for (const w of normalizedWidths) {
      await sendCdpCommand(ws, seq++, 'Emulation.setDeviceMetricsOverride', {
        width: w,
        height: 900,
        deviceScaleFactor: 1,
        mobile: w <= 480,
      }, cdpCmdTimeoutMs);
      await new Promise((r) => setTimeout(r, 120));
      const evalRes = await sendCdpCommand(ws, seq++, 'Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const docEl = document.documentElement;
          const overflowPx = Math.max(0, Math.round((docEl?.scrollWidth || 0) - window.innerWidth));
          const imgs = Array.from(document.querySelectorAll('img'));
          const brokenImages = imgs.filter((im) => !im.complete || im.naturalWidth === 0).length;
          const emptySections = Array.from(document.querySelectorAll('section, main')).filter((el) => el.getBoundingClientRect().height < 4 && el.children.length === 0).length;
          return {
            href: String(window.location?.href || ''),
            docUrl: String(document.URL || ''),
            width: window.innerWidth,
            overflowPx,
            brokenImages,
            emptySections,
          };
        })()`,
      }, cdpCmdTimeoutMs);
      if (evalRes?.exceptionDetails || !evalRes?.result?.value || typeof evalRes.result.value !== 'object') {
        const evalErr = String(
          evalRes?.exceptionDetails?.exception?.description ||
          evalRes?.exceptionDetails?.text ||
          'runtime_evaluate_failed'
        );
        results.push({
          width: w,
          overflowPx: 0,
          brokenImages: 0,
          emptySections: 0,
          ok: false,
          error: evalErr,
        });
        continue;
      }
      const { href: evalHref, docUrl: evalDocUrl, ...metrics } = evalRes.result.value;
      if (
        isErrorPageUrl(evalHref) ||
        isErrorPageUrl(evalDocUrl) ||
        (!isTargetAboutBlank && (evalHref === 'about:blank' || evalDocUrl === 'about:blank'))
      ) {
        throw new Error('navigation_failed');
      }
      const overflowPx = Number(metrics.overflowPx ?? 0);
      const brokenImages = Number(metrics.brokenImages ?? 0);
      const emptySections = Number(metrics.emptySections ?? 0);
      results.push({
        ...metrics,
        ok: overflowPx <= 2 && brokenImages === 0 && emptySections === 0,
      });
    }

    return {
      ok: results.every((r) => r.ok),
      skipped: false,
      target: targetUrl,
      results,
    };
  } catch (err) {
    if (connected) {
      return {
        ok: false,
        skipped: false,
        error: err?.message || 'viewport_probe_error',
        target: targetUrl,
        results: [],
      };
    }
    return {
      ok: true,
      skipped: true,
      reason: err?.message || 'viewport_probe_error',
      target: targetUrl,
      results: [],
    };
  } finally {
    if (ws && ws.readyState === 1) {
      let closeTimer = null;
      try {
        await Promise.race([
          sendCdpCommand(ws, 9999, 'Browser.close', {}, 500),
          new Promise((r) => {
            closeTimer = setTimeout(r, 300);
          }),
        ]);
      } catch {} finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
    }
    try { ws?.close(); } catch {}
    await terminateBrowserProcess(proc);
    try { fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
  }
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
    console.log('Usage: node audit-ui.mjs <file-or-dir> [--viewports] [--json]');
    process.exit(0);
  }
  const asJson = args.includes('--json');
  const checkViewports = args.includes('--viewports');
  const target = args.find((a) => !a.startsWith('-')) || process.cwd();
  const isHttpTarget = /^https?:\/\//i.test(target);
  const isFileUrlTarget = /^file:\/\//i.test(target);
  let staticAuditTarget = target;
  if (isFileUrlTarget) {
    try {
      staticAuditTarget = fileURLToPath(target);
    } catch {
      staticAuditTarget = target;
    }
  }
  const report = checkViewports && isHttpTarget
    ? { ok: true, target, filesScanned: 0, averageScore: 20, maxScore: 20, results: [], findings: [] }
    : auditUiPath(staticAuditTarget);
  if (checkViewports && (isHttpTarget || !report.error)) {
    report.viewports = await auditUiViewports(target);
    if (report.viewports && !report.viewports.skipped && !report.viewports.ok) {
      report.ok = false;
    }
  }
  console.log(asJson ? JSON.stringify(report, null, 2) : formatUiAuditReport(report));
  if (!report.ok) {
    process.exitCode = 1;
  }
}
