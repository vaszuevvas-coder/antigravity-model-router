import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readPanelStylesBundle } from './helpers/source-bundle.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const COLOR_PALETTE_JS_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '09-color-palette.js');
const STYLES_CSS_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'styles.css');
const BUILT_UI_HTML_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html');

// =========================================================================
// Shared DOM / VM Harness for 09-color-palette.js (AUD-1077, AUD-1078)
// =========================================================================

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains: (c) => set.has(c),
    toArray: () => Array.from(set),
  };
}

function makeEl(id = '', tagName = 'DIV') {
  const attrs = new Map();
  const styleProps = new Map();
  const classList = makeClassList();
  return {
    id,
    tagName,
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    classList,
    style: {
      setProperty: (k, v) => styleProps.set(k, String(v)),
      removeProperty: (k) => styleProps.delete(k),
      getPropertyValue: (k) => styleProps.get(k) || '',
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function parsePresetButtons(html) {
  const buttons = [];
  const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let m;
  while ((m = btnRe.exec(String(html || ''))) !== null) {
    const rawAttrs = m[1] || '';
    const inner = m[2] || '';
    const btn = makeEl('', 'BUTTON');
    const attrRe = /([a-z0-9_-]+)="([^"]*)"/gi;
    let am;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      if (am[1] === 'class') {
        am[2].split(/\s+/).filter(Boolean).forEach((c) => btn.classList.add(c));
      } else {
        btn.setAttribute(am[1], am[2]);
      }
    }
    let checkEl = /class="[^"]*\bcolor-preset-check\b[^"]*"/i.test(inner) ? makeEl('', 'SPAN') : null;
    if (checkEl) {
      checkEl.className = 'color-preset-check';
      checkEl.parentNode = btn;
      checkEl.remove = () => {
        if (checkEl && checkEl.parentNode === btn) checkEl = null;
      };
    }
    btn.querySelector = (sel) => (sel === '.color-preset-check' ? checkEl : null);
    btn.appendChild = (child) => {
      if (child && String(child.className || '').includes('color-preset-check')) {
        checkEl = child;
        child.parentNode = btn;
        child.remove = () => {
          if (checkEl === child) checkEl = null;
        };
      }
      return child;
    };
    btn.removeChild = (child) => {
      if (checkEl === child) checkEl = null;
      return child;
    };
    buttons.push(btn);
  }
  return buttons;
}

function createColorPaletteHarness({ initialTheme = 'swiss_mono_light', initialLang = 'en' } = {}) {
  const src = fs.readFileSync(COLOR_PALETTE_JS_PATH, 'utf8');
  const els = new Map();
  const rowsByKey = new Map();
  const resetBtnsByKey = new Map();
  const listeners = new Map();
  const storage = new Map();
  const savedPatches = [];

  const bodyEl = makeEl('body', 'BODY');
  const docEl = makeEl('html', 'HTML');
  const cardEl = makeEl('panelAppearanceCard', 'SECTION');

  const doc = {
    documentElement: docEl,
    body: bodyEl,
    activeElement: bodyEl,
    createElement: (tag) => makeEl('', String(tag || 'DIV').toUpperCase()),
    getElementById: (id) => els.get(id) || null,
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch: (ev, target) => {
      for (const fn of listeners.get(ev) || []) fn({ target });
    },
  };

  let presetsHtml = '';
  let presetBtns = [];
  const presetsRow = makeEl('colorPalettePresetsRow', 'DIV');
  Object.defineProperty(presetsRow, 'innerHTML', {
    get: () => presetsHtml,
    set: (val) => {
      presetsHtml = String(val || '');
      presetBtns = parsePresetButtons(presetsHtml);
    },
  });
  presetsRow.querySelectorAll = (sel) =>
    String(sel || '').includes('applyPanelColorPreset') ? presetBtns.slice() : [];

  const modeBadge = makeEl('colorPaletteModeBadge', 'SPAN');
  const resetThemeBtn = makeEl('btnResetThemeColors', 'BUTTON');
  const resetAllBtn = makeEl('btnResetAllColors', 'BUTTON');
  const wcagBadge = makeEl('colorPaletteWcagBadge', 'SPAN');
  const contrastWarn = makeEl('colorPaletteContrastWarn', 'DIV');
  const contrastText = makeEl('colorPaletteContrastText', 'SPAN');

  const themeBtns = ['glass_teal', 'swiss_mono_light'].map((m) => {
    const b = makeEl('', 'BUTTON');
    b.setAttribute('data-color-mode', m);
    return b;
  });

  const colorKeys = [
    'bgCanvas',
    'shellBg',
    'cardBg',
    'textMain',
    'textSub',
    'borderColor',
    'accent',
    'activeBg',
    'statusOk',
    'statusWarn',
    'statusErr',
    'statusInfo',
  ];
  for (const k of colorKeys) {
    const picker = makeEl('clr-' + k, 'INPUT');
    picker.setAttribute('data-color-key', k);
    els.set(picker.id, picker);

    const hexInp = makeEl('hex-' + k, 'INPUT');
    hexInp.setAttribute('data-color-hex', k);
    els.set(hexInp.id, hexInp);

    const row = makeEl('row-' + k, 'DIV');
    row.setAttribute('data-color-row', k);
    rowsByKey.set(k, row);

    const resetOne = makeEl('reset-' + k, 'BUTTON');
    resetOne.setAttribute('data-color-reset', k);
    resetBtnsByKey.set(k, resetOne);
  }

  cardEl.querySelectorAll = (sel) =>
    String(sel || '').includes('colorPaletteThemeGroup') ? themeBtns.slice() : [];
  cardEl.querySelector = (sel) => {
    const rowM = String(sel || '').match(/data-color-row="([^"]+)"/);
    if (rowM) return rowsByKey.get(rowM[1]) || null;
    const rstM = String(sel || '').match(/data-color-reset="([^"]+)"/);
    if (rstM) return resetBtnsByKey.get(rstM[1]) || null;
    return null;
  };

  for (const el of [cardEl, presetsRow, modeBadge, resetThemeBtn, resetAllBtn, wcagBadge, contrastWarn, contrastText]) {
    els.set(el.id, el);
  }

  const sandbox = {
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: null,
    cancelAnimationFrame: null,
    _activePanelTheme: initialTheme,
    currentState: { panelTheme: initialTheme, panelCustomColors: {} },
    getUiLanguage: () => initialLang,
    L: (ru, en) => (initialLang === 'en' ? en : ru),
    normalizeUiTheme: (t) => (t === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal'),
    applyPanelThemeDom: (t) => {
      sandbox._activePanelTheme = t;
      bodyEl.setAttribute('data-panel-theme', t);
    },
    updateState: (patch) => {
      savedPatches.push(JSON.parse(JSON.stringify(patch)));
      sandbox.currentState = Object.assign({}, sandbox.currentState, patch);
      return Promise.resolve(true);
    },
    flashStatus: () => {},
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(src, ctx, { filename: '09-color-palette.js' });

  return {
    ctx,
    doc,
    els,
    rowsByKey,
    resetBtnsByKey,
    modeBadge,
    resetThemeBtn,
    resetAllBtn,
    storage,
    savedPatches,
    getPresetButtons: () => presetBtns.slice(),
    getActiveCustomColors: () => vm.runInContext('_activeCustomColors', ctx),
    getDefaults: () => vm.runInContext('PANEL_DEFAULT_PALETTES', ctx),
    getPresets: () => vm.runInContext('PANEL_COLOR_PRESETS', ctx),
  };
}

// =========================================================================
// Minimal CSS Parser, Specificity & Cascade Evaluator (AUD-987..AUD-994)
// =========================================================================

function stripCssComments(css) {
  return String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseCssRules(rawCss, viewportWidth = 1024) {
  const css = stripCssComments(rawCss);
  const rules = [];
  let order = 0;

  function mediaMatches(prelude) {
    const p = prelude.trim();
    if (/prefers-reduced-motion/i.test(p)) return false;
    const maxM = p.match(/max-width\s*:\s*(\d+(?:\.\d+)?)px/i);
    if (maxM && viewportWidth > Number(maxM[1])) return false;
    const minM = p.match(/min-width\s*:\s*(\d+(?:\.\d+)?)px/i);
    if (minM && viewportWidth < Number(minM[1])) return false;
    return true;
  }

  function parseDecls(body) {
    const decls = [];
    for (const part of body.split(';')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      const prop = part.slice(0, idx).trim().toLowerCase();
      let rawVal = part.slice(idx + 1).trim();
      if (!prop || !rawVal) continue;
      const important = /!important\s*$/i.test(rawVal);
      if (important) rawVal = rawVal.replace(/!important\s*$/i, '').trim();
      decls.push({ prop, value: rawVal, important });
    }
    return decls;
  }

  function parseBlock(text, start, end) {
    let i = start;
    while (i < end) {
      while (i < end && /\s/.test(text[i])) i += 1;
      if (i >= end) break;
      const braceIdx = text.indexOf('{', i);
      if (braceIdx === -1 || braceIdx >= end) break;
      const header = text.slice(i, braceIdx).trim();
      // Find matching closing brace
      let depth = 1;
      let j = braceIdx + 1;
      while (j < end && depth > 0) {
        if (text[j] === '{') depth += 1;
        else if (text[j] === '}') depth -= 1;
        j += 1;
      }
      const bodyStart = braceIdx + 1;
      const bodyEnd = j - 1;
      if (header.startsWith('@media')) {
        if (mediaMatches(header.slice(6))) {
          parseBlock(text, bodyStart, bodyEnd);
        }
      } else if (!header.startsWith('@')) {
        const decls = parseDecls(text.slice(bodyStart, bodyEnd));
        const selectors = splitTopLevelCommas(header);
        for (const sel of selectors) {
          const trimmed = sel.trim();
          if (trimmed) {
            rules.push({ selector: trimmed, decls, order: order++ });
          }
        }
      }
      i = j;
    }
  }

  parseBlock(css, 0, css.length);
  return rules;
}

function splitTopLevelCommas(str) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function calcSpecificity(selector) {
  let a = 0;
  let b = 0;
  let c = 0;
  let s = selector.trim();

  // Extract :not(...) / :is(...) / :where(...) arguments
  s = s.replace(/:not\(([^()]+)\)/gi, (_, inner) => {
    let best = [0, 0, 0];
    for (const part of splitTopLevelCommas(inner)) {
      const sp = calcSpecificity(part);
      if (compareSpec(sp, best) > 0) best = sp;
    }
    a += best[0];
    b += best[1];
    c += best[2];
    return '';
  });

  // Pseudo-elements ::before etc.
  s = s.replace(/::[a-z0-9_-]+/gi, () => {
    c += 1;
    return '';
  });
  // Attribute selectors [...]
  s = s.replace(/\[[^\]]+\]/g, () => {
    b += 1;
    return '';
  });
  // IDs #foo
  s = s.replace(/#[a-z0-9_-]+/gi, () => {
    a += 1;
    return '';
  });
  // Classes .foo
  s = s.replace(/\.[a-z0-9_-]+/gi, () => {
    b += 1;
    return '';
  });
  // Pseudo-classes :hover, :disabled, etc.
  s = s.replace(/:[a-z0-9_-]+(?:\([^)]*\))?/gi, () => {
    b += 1;
    return '';
  });
  // Type selectors
  for (const tok of s.split(/[\s>+~]+/).filter(Boolean)) {
    if (tok !== '*' && /^[a-z][a-z0-9_-]*$/i.test(tok)) c += 1;
  }
  return [a, b, c];
}

function compareSpec(s1, s2) {
  if (s1[0] !== s2[0]) return s1[0] - s2[0];
  if (s1[1] !== s2[1]) return s1[1] - s2[1];
  return s1[2] - s2[2];
}

function parseCompound(compoundStr) {
  let s = compoundStr.trim();
  const nots = [];
  s = s.replace(/:not\(([^()]+)\)/gi, (_, inner) => {
    nots.push(inner.trim());
    return '';
  });
  const attrs = [];
  s = s.replace(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi, (_, name, val) => {
    attrs.push({ name: name.toLowerCase(), val: val === undefined ? null : val });
    return '';
  });
  const ids = [];
  s = s.replace(/#([a-z0-9_-]+)/gi, (_, id) => {
    ids.push(id);
    return '';
  });
  const classes = [];
  s = s.replace(/\.([a-z0-9_-]+)/gi, (_, cls) => {
    classes.push(cls);
    return '';
  });
  const pseudos = [];
  s = s.replace(/:([a-z0-9_-]+)/gi, (_, ps) => {
    pseudos.push(ps.toLowerCase());
    return '';
  });
  const tag = /^[a-z][a-z0-9_-]*$/i.test(s.trim()) ? s.trim().toLowerCase() : null;
  return { tag, ids, classes, attrs, pseudos, nots };
}

function matchesCompound(node, comp) {
  if (!node) return false;
  if (comp.tag && node.tag !== comp.tag) return false;
  for (const id of comp.ids) if (node.id !== id) return false;
  for (const cls of comp.classes) if (!node.classes.includes(cls)) return false;
  for (const attr of comp.attrs) {
    if (!(attr.name in node.attrs)) return false;
    if (attr.val !== null && node.attrs[attr.name] !== attr.val) return false;
  }
  for (const ps of comp.pseudos) {
    if (!node.pseudos.includes(ps)) return false;
  }
  for (const notExpr of comp.nots) {
    if (matchesSelectorChain(node, notExpr)) return false;
  }
  return true;
}

function tokenizeSelectorChain(sel) {
  const tokens = [];
  let i = 0;
  let buf = '';
  let depth = 0;
  const flush = () => {
    if (buf.trim()) tokens.push({ type: 'compound', value: buf.trim() });
    buf = '';
  };
  while (i < sel.length) {
    const ch = sel[i];
    if (ch === '(' || ch === '[') {
      depth += 1;
      buf += ch;
      i += 1;
    } else if (ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      buf += ch;
      i += 1;
    } else if (depth === 0 && (ch === '>' || ch === '+' || ch === '~')) {
      flush();
      tokens.push({ type: 'comb', value: ch });
      i += 1;
    } else if (depth === 0 && /\s/.test(ch)) {
      flush();
      while (i < sel.length && /\s/.test(sel[i])) i += 1;
      if (i < sel.length && !['>', '+', '~'].includes(sel[i]) && tokens.length > 0 && tokens[tokens.length - 1].type !== 'comb') {
        tokens.push({ type: 'comb', value: ' ' });
      }
    } else {
      buf += ch;
      i += 1;
    }
  }
  flush();
  return tokens;
}

function matchesSelectorChain(targetNode, selectorStr) {
  if (/::/.test(selectorStr)) return false;
  const tokens = tokenizeSelectorChain(selectorStr);
  if (tokens.length === 0) return false;
  const last = tokens[tokens.length - 1];
  if (last.type !== 'compound') return false;
  if (!matchesCompound(targetNode, parseCompound(last.value))) return false;

  function matchPrev(tokIdx, curNode) {
    if (tokIdx < 0) return true;
    const comb = tokens[tokIdx];
    const prevCompTok = tokens[tokIdx - 1];
    if (!comb || comb.type !== 'comb' || !prevCompTok || prevCompTok.type !== 'compound') return false;
    const comp = parseCompound(prevCompTok.value);
    if (comb.value === '>') {
      return Boolean(curNode.parent) && matchesCompound(curNode.parent, comp) && matchPrev(tokIdx - 2, curNode.parent);
    }
    if (comb.value === ' ') {
      let anc = curNode.parent;
      while (anc) {
        if (matchesCompound(anc, comp) && matchPrev(tokIdx - 2, anc)) return true;
        anc = anc.parent;
      }
      return false;
    }
    return false;
  }

  return matchPrev(tokens.length - 2, targetNode);
}

function resolveStyle(rules, targetNode, propName) {
  const prop = propName.toLowerCase();
  let winner = null;
  for (const r of rules) {
    if (!matchesSelectorChain(targetNode, r.selector)) continue;
    for (const d of r.decls) {
      if (d.prop !== prop) continue;
      const cand = {
        value: d.value,
        important: d.important,
        spec: calcSpecificity(r.selector),
        order: r.order,
        selector: r.selector,
      };
      if (!winner) {
        winner = cand;
      } else if (cand.important !== winner.important) {
        if (cand.important) winner = cand;
      } else {
        const cmp = compareSpec(cand.spec, winner.spec);
        if (cmp > 0 || (cmp === 0 && cand.order >= winner.order)) {
          winner = cand;
        }
      }
    }
  }
  return winner;
}

function makeChain(descriptors) {
  let parent = null;
  for (const d of descriptors) {
    const node = {
      tag: (d.tag || 'div').toLowerCase(),
      id: d.id || '',
      classes: d.classes || [],
      attrs: d.attrs || {},
      pseudos: d.pseudos || [],
      parent,
    };
    parent = node;
  }
  return parent;
}

function extractCssVars(rules, theme = 'dark') {
  const vars = {};
  const rootNode = makeChain([{ tag: 'html', pseudos: ['root'] }]);
  const bodyNode = makeChain([
    { tag: 'html', pseudos: ['root'] },
    { tag: 'body', attrs: theme === 'light' ? { 'data-panel-theme': 'swiss_mono_light' } : {} },
  ]);
  for (const r of rules) {
    const matches =
      r.selector === ':root' ||
      matchesSelectorChain(rootNode, r.selector) ||
      matchesSelectorChain(bodyNode, r.selector);
    if (!matches) continue;
    for (const d of r.decls) {
      if (d.prop.startsWith('--')) vars[d.prop] = d.value;
    }
  }
  return vars;
}

function hexToRgb(hex) {
  const h = hex.trim().replace(/^#/, '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function relLuminance([r, g, b]) {
  const lin = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatioRgb(rgb1, rgb2) {
  const l1 = relLuminance(rgb1);
  const l2 = relLuminance(rgb2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function compositeRgbaOver(fgRgb, alpha, bgRgb) {
  return [
    Math.round(fgRgb[0] * alpha + bgRgb[0] * (1 - alpha)),
    Math.round(fgRgb[1] * alpha + bgRgb[1] * (1 - alpha)),
    Math.round(fgRgb[2] * alpha + bgRgb[2] * (1 - alpha)),
  ];
}

function getStylesheets() {
  const stylesCss = readPanelStylesBundle(ROOT_DIR);
  const uiHtml = fs.readFileSync(BUILT_UI_HTML_PATH, 'utf8');
  const m = uiHtml.match(/<style[^>]*>([\s\S]*?)<\/style>/i);
  assert.ok(m, 'sidecars/panel/ui.html must contain an inline <style> block');
  return [
    { label: 'styles.css', css: stylesCss },
    { label: 'ui.html', css: m[1] },
  ];
}

// =========================================================================
// AUD-1078: Presets & fixPanelColorContrast strip default-identical keys
// =========================================================================

test('AUD-1078: applyPanelColorPreset and fixPanelColorContrast never persist default-identical colors', () => {
  const h = createColorPaletteHarness({ initialTheme: 'swiss_mono_light', initialLang: 'en' });
  const defaults = h.getDefaults();
  const presets = h.getPresets();

  // 0) No preset definition in dark or light may duplicate default palette values
  for (const mode of ['dark', 'light']) {
    for (const preset of presets[mode]) {
      for (const [k, v] of Object.entries(preset.colors || {})) {
        assert.notEqual(
          v.toLowerCase(),
          defaults[mode][k].toLowerCase(),
          `Preset ${mode}.${preset.id} must not declare default-identical ${k}=${v}`
        );
      }
    }
  }

  // 1) Selecting Nordic Blue in Light mode marks only the 8 non-default tokens as customized
  h.ctx.applyPanelColorPreset('scandi_blue');
  const activeAfterPreset = h.getActiveCustomColors();
  assert.ok(activeAfterPreset.light, 'scandi_blue must populate light bucket');
  assert.equal(Object.keys(activeAfterPreset.light).length, 8, 'scandi_blue must have 8 customized keys, not 10');
  assert.equal(Object.hasOwn(activeAfterPreset.light, 'cardBg'), false, 'default-matching cardBg must not be persisted');
  assert.equal(Object.hasOwn(activeAfterPreset.light, 'statusInfo'), false, 'default-matching statusInfo must not be persisted');
  assert.equal(h.modeBadge.textContent, 'Light theme · customized: 8');
  assert.equal(h.rowsByKey.get('cardBg').classList.contains('is-customized'), false);
  assert.equal(h.resetBtnsByKey.get('cardBg').disabled, true);
  assert.equal(h.resetBtnsByKey.get('statusInfo').disabled, true);

  const scandiBtn = h.getPresetButtons().find((b) => b.getAttribute('data-arg') === 'scandi_blue');
  assert.ok(scandiBtn, 'Nordic Blue preset button must exist');
  assert.equal(scandiBtn.classList.contains('active'), true, 'Nordic Blue must be highlighted as active');
  assert.equal(scandiBtn.getAttribute('aria-pressed'), 'true');

  // Calling resetSinglePanelColor on unchanged cardBg is a no-op and keeps Nordic Blue highlighted
  h.ctx.resetSinglePanelColor('cardBg');
  assert.equal(scandiBtn.classList.contains('active'), true, 'Resetting default cardBg must not break Nordic Blue match');

  // Lavender & Graphite also omit default-matching keys and highlight cleanly
  h.ctx.applyPanelColorPreset('lavender');
  assert.equal(Object.hasOwn(h.getActiveCustomColors().light || {}, 'cardBg'), false);
  assert.equal(
    h.getPresetButtons().find((b) => b.getAttribute('data-arg') === 'lavender').classList.contains('active'),
    true
  );

  h.ctx.applyPanelColorPreset('graphite');
  assert.equal(Object.hasOwn(h.getActiveCustomColors().light || {}, 'activeBg'), false);
  assert.equal(
    h.getPresetButtons().find((b) => b.getAttribute('data-arg') === 'graphite').classList.contains('active'),
    true
  );

  // Legacy persisted default-identical entries are also stripped by sanitizeClientCustomColors
  const sanitizedLegacy = h.ctx.sanitizeClientCustomColors({
    light: { cardBg: '#FFFFFF', statusInfo: '#0284c7' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(sanitizedLegacy)), {});

  // 2) Light mode: setting textMain to low-contrast #eeeeee then clicking Fix contrast clears bucket to default
  h.ctx.resetPanelColorsTheme();
  h.ctx.setSinglePanelColor('textMain', '#eeeeee', true);
  assert.equal(Object.keys(h.getActiveCustomColors().light || {}).length, 1);
  assert.equal(h.doc.body.getAttribute('data-custom-colors'), 'on');

  h.ctx.fixPanelColorContrast();
  const afterFix = h.getActiveCustomColors();
  assert.equal(Object.hasOwn(afterFix, 'light'), false, 'fixPanelColorContrast must delete empty light bucket when ink equals default #09090b');
  assert.equal(h.modeBadge.textContent, 'Light theme · default');
  assert.equal(h.doc.body.hasAttribute('data-custom-colors'), false, 'data-custom-colors must be removed when back to defaults');
  const defaultBtn = h.getPresetButtons().find((b) => b.getAttribute('data-arg') === 'default');
  assert.equal(defaultBtn.classList.contains('active'), true, 'Swiss Light (default) preset must match after fixing contrast');
});

// =========================================================================
// AUD-1077: Invalid HEX input committed while focused reverts on change
// =========================================================================

test('AUD-1077: invalid HEX input committed via change while focused reverts directly to active hex', () => {
  const h = createColorPaletteHarness({ initialTheme: 'glass_teal', initialLang: 'en' });
  const defaults = h.getDefaults();

  // Case A: customized token (accent = #3b82f6), user edits to invalid '#123' and triggers change while focused
  h.ctx.setSinglePanelColor('accent', '#3b82f6', true);
  const accentHex = h.els.get('hex-accent');
  assert.equal(accentHex.value, '#3b82f6');
  h.doc.activeElement = accentHex;
  accentHex.value = '#123';
  h.doc.dispatch('change', accentHex);
  assert.equal(accentHex.value, '#3b82f6', 'Focused invalid HEX must revert to active custom color on change');

  // Case B: default token (cardBg), user edits to 'zzz' and triggers change while focused
  const cardHex = h.els.get('hex-cardBg');
  h.doc.activeElement = cardHex;
  cardHex.value = 'zzz';
  h.doc.dispatch('change', cardHex);
  assert.equal(cardHex.value, defaults.dark.cardBg, 'Focused invalid HEX must revert to theme default color on change');
});

// =========================================================================
// AUD-992: .win-btn hover & light-theme rules not shadowed by base !important
// =========================================================================

test('AUD-992: swiss_mono_light .win-btn and #unifiedPresetGroup hover overrides win cleanly', () => {
  for (const { label, css } of getStylesheets()) {
    const rules = parseCssRules(css, 1024);

    // 1) Inactive segmented .win-btn in light theme stays transparent, hover uses --border-rgb tint (not hardcoded white)
    const segBtnLight = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'div', classes: ['win-btn-group', 'has-sliding-pill'] },
      { tag: 'button', classes: ['win-btn'] },
    ]);
    assert.equal(resolveStyle(rules, segBtnLight, 'background')?.value, 'transparent', `${label}: light segmented .win-btn bg`);

    const segBtnLightHover = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'div', classes: ['win-btn-group', 'has-sliding-pill'] },
      { tag: 'button', classes: ['win-btn'], pseudos: ['hover'] },
    ]);
    assert.equal(
      resolveStyle(rules, segBtnLightHover, 'background')?.value,
      'rgba(var(--border-rgb), 0.05)',
      `${label}: light segmented .win-btn:hover must use border-rgb tint, not white`
    );
    assert.equal(
      resolveStyle(rules, segBtnLightHover, 'border-color')?.value,
      'transparent',
      `${label}: light segmented .win-btn:hover keeps transparent border`
    );

    // 1b) Light-theme .win-btn-group WITHOUT .has-sliding-pill (e.g. Custom / no active button) also gets hover feedback
    const segNoPillLightHover = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'div', classes: ['win-btn-group'] },
      { tag: 'button', classes: ['win-btn'], pseudos: ['hover'] },
    ]);
    assert.equal(
      resolveStyle(rules, segNoPillLightHover, 'background')?.value,
      'rgba(var(--border-rgb), 0.05)',
      `${label}: light .win-btn-group without .has-sliding-pill must still get hover background`
    );
    assert.equal(
      resolveStyle(rules, segNoPillLightHover, 'color')?.value,
      'var(--text-main)',
      `${label}: light .win-btn-group without .has-sliding-pill must switch hover color to var(--text-main)`
    );
    assert.equal(
      resolveStyle(rules, segNoPillLightHover, 'border-color')?.value,
      'transparent',
      `${label}: light .win-btn-group without .has-sliding-pill keeps transparent hover border`
    );

    // 2) #unifiedPresetGroup inactive button hover in light theme gets rgba(var(--border-rgb), 0.05)
    const presetHoverLight = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'aside', classes: ['full-left-rail'] },
      { tag: 'div', id: 'unifiedPresetGroup', classes: ['win-btn-group', 'unified-preset-group', 'has-sliding-pill'] },
      { tag: 'button', classes: ['win-btn'], pseudos: ['hover'] },
    ]);
    assert.equal(
      resolveStyle(rules, presetHoverLight, 'background')?.value,
      'rgba(var(--border-rgb), 0.05)',
      `${label}: light #unifiedPresetGroup .win-btn:hover must not be shadowed by white !important`
    );
    assert.equal(resolveStyle(rules, presetHoverLight, 'color')?.value, 'var(--text-main)');

    // 3) Dark segmented .win-btn:hover keeps transparent border (not shadowed by dark border-strong !important)
    const segBtnDarkHover = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'div', classes: ['win-btn-group', 'has-sliding-pill'] },
      { tag: 'button', classes: ['win-btn'], pseudos: ['hover'] },
    ]);
    assert.equal(resolveStyle(rules, segBtnDarkHover, 'background')?.value, 'rgba(255, 255, 255, 0.05)');
    assert.equal(resolveStyle(rules, segBtnDarkHover, 'border-color')?.value, 'transparent');

    // 4) Standalone .win-btn in light theme gets light card bg and border-strong on hover
    const standaloneLight = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'div', classes: ['actions'] },
      { tag: 'button', classes: ['win-btn'] },
    ]);
    assert.equal(resolveStyle(rules, standaloneLight, 'background')?.value, 'var(--glass-card)');

    const standaloneLightHover = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'div', classes: ['actions'] },
      { tag: 'button', classes: ['win-btn'], pseudos: ['hover'] },
    ]);
    assert.equal(resolveStyle(rules, standaloneLightHover, 'background')?.value, 'var(--glass-card-active)');
    assert.equal(resolveStyle(rules, standaloneLightHover, 'border-color')?.value, 'var(--border-strong)');
  }
});

// =========================================================================
// AUD-989: .ag-bgtasks-see-all-btn:hover readable WCAG contrast in light theme
// =========================================================================

test('AUD-989: .ag-bgtasks-see-all-btn:hover uses var(--text-main) with WCAG AA+ contrast in light theme', () => {
  for (const { label, css } of getStylesheets()) {
    const rules = parseCssRules(css, 1024);
    const lightVars = extractCssVars(rules, 'light');
    const btnHover = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'button', classes: ['ag-bgtasks-see-all-btn'], pseudos: ['hover'] },
    ]);
    const color = resolveStyle(rules, btnHover, 'color')?.value;
    assert.equal(color, 'var(--text-main)', `${label}: .ag-bgtasks-see-all-btn:hover must use var(--text-main), not var(--c-white)`);

    const errRgb = lightVars['--err-rgb'].split(',').map((n) => Number(n.trim()));
    const compositedBg = compositeRgbaOver(errRgb, 0.22, [255, 255, 255]);
    const textRgb = hexToRgb(lightVars['--text-main']);
    const ratio = contrastRatioRgb(textRgb, compositedBg);
    assert.ok(ratio >= 7.0, `${label}: expected >= 7.0:1 contrast in light theme, got ${ratio.toFixed(2)}:1`);
  }
});

// =========================================================================
// AUD-987: .pg-btn-half scales with --panel-ui-scale in Project Graph inspector
// =========================================================================

test('AUD-987: .pg-btn-half and .pg-insp-util-row .pg-btn-half respect --panel-ui-scale', () => {
  for (const { label, css } of getStylesheets()) {
    const rules = parseCssRules(css, 1024);

    const primaryHalf = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'div', classes: ['pg-overlay'] },
      { tag: 'div', classes: ['pg-insp-actions'] },
      { tag: 'button', classes: ['win-btn', 'pg-btn-half'] },
    ]);
    assert.equal(
      resolveStyle(rules, primaryHalf, 'font-size')?.value,
      'calc(10.5px * var(--panel-ui-scale, 1))',
      `${label}: .pg-overlay .pg-btn-half must scale with --panel-ui-scale`
    );

    const utilHalf = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'div', classes: ['pg-overlay'] },
      { tag: 'div', classes: ['pg-insp-util-row'] },
      { tag: 'button', classes: ['win-btn', 'pg-btn-half', 'pg-btn-util'] },
    ]);
    assert.equal(
      resolveStyle(rules, utilHalf, 'font-size')?.value,
      'calc(10px * var(--panel-ui-scale, 1))',
      `${label}: .pg-overlay .pg-insp-util-row .pg-btn-half must scale with --panel-ui-scale`
    );
  }
});

// =========================================================================
// AUD-990: .pg-hop-badge.hop-1 and .hop-2 WCAG contrast in light theme
// =========================================================================

test('AUD-990: .pg-hop-badge.hop-1 and .hop-2 achieve WCAG AA+ contrast in swiss_mono_light', () => {
  for (const { label, css } of getStylesheets()) {
    const rules = parseCssRules(css, 1024);
    const lightVars = extractCssVars(rules, 'light');

    const hop1 = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'span', classes: ['pg-hop-badge', 'hop-1'] },
    ]);
    const hop2 = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'span', classes: ['pg-hop-badge', 'hop-2'] },
    ]);

    const resolveVar = (val) => {
      const m = String(val || '').match(/^var\((--[^,)]+)\)$/);
      return m ? lightVars[m[1]] : val;
    };

    const hop1Bg = resolveVar(resolveStyle(rules, hop1, 'background')?.value);
    const hop1Fg = resolveVar(resolveStyle(rules, hop1, 'color')?.value);
    const hop2Bg = resolveVar(resolveStyle(rules, hop2, 'background')?.value);
    const hop2Fg = resolveVar(resolveStyle(rules, hop2, 'color')?.value);

    const hop1Ratio = contrastRatioRgb(hexToRgb(hop1Fg), hexToRgb(hop1Bg));
    const hop2Ratio = contrastRatioRgb(hexToRgb(hop2Fg), hexToRgb(hop2Bg));
    assert.ok(hop1Ratio >= 4.5, `${label}: hop-1 light contrast must be >= 4.5:1 (got ${hop1Ratio.toFixed(2)}:1)`);
    assert.ok(hop2Ratio >= 4.5, `${label}: hop-2 light contrast must be >= 4.5:1 (got ${hop2Ratio.toFixed(2)}:1)`);
  }
});

// =========================================================================
// AUD-994: @media (max-width: 420px) narrow-rail rules win over later styles
// =========================================================================

test('AUD-994: @media (max-width: 420px) compact rail & preset-bar spacing wins at narrow viewports', () => {
  for (const { label, css } of getStylesheets()) {
    const narrowRules = parseCssRules(css, 380);
    const desktopRules = parseCssRules(css, 800);

    for (const themeAttrs of [{}, { 'data-panel-theme': 'swiss_mono_light' }]) {
      const themeTag = themeAttrs['data-panel-theme'] || 'dark';
      const rail = makeChain([
        { tag: 'body', attrs: themeAttrs },
        { tag: 'aside', classes: ['full-left-rail'] },
      ]);
      const divider = makeChain([
        { tag: 'body', attrs: themeAttrs },
        { tag: 'aside', classes: ['full-left-rail'] },
        { tag: 'div', classes: ['full-rail-divider'] },
      ]);
      const railBtn = makeChain([
        { tag: 'body', attrs: themeAttrs },
        { tag: 'aside', classes: ['full-left-rail'] },
        { tag: 'button', classes: ['full-rail-btn'] },
      ]);
      const presetBar = makeChain([
        { tag: 'body', attrs: themeAttrs },
        { tag: 'aside', classes: ['full-left-rail'] },
        { tag: 'div', classes: ['unified-preset-bar'] },
      ]);
      const presetBtn = makeChain([
        { tag: 'body', attrs: themeAttrs },
        { tag: 'aside', classes: ['full-left-rail'] },
        { tag: 'div', classes: ['unified-preset-bar'] },
        { tag: 'div', id: 'unifiedPresetGroup', classes: ['win-btn-group', 'unified-preset-group'] },
        { tag: 'button', classes: ['win-btn'] },
      ]);

      assert.equal(resolveStyle(narrowRules, rail, 'gap')?.value, '4px', `${label} (${themeTag}): narrow .full-left-rail gap`);
      assert.equal(resolveStyle(narrowRules, rail, 'padding')?.value, '4px', `${label} (${themeTag}): narrow .full-left-rail padding`);
      assert.equal(resolveStyle(narrowRules, divider, 'margin')?.value, '0 2px', `${label} (${themeTag}): narrow .full-rail-divider margin`);
      assert.equal(resolveStyle(narrowRules, railBtn, 'padding')?.value, '4px 7px', `${label} (${themeTag}): narrow .full-rail-btn padding`);
      assert.equal(resolveStyle(narrowRules, presetBar, 'padding')?.value, '0', `${label} (${themeTag}): narrow .unified-preset-bar padding`);
      assert.equal(resolveStyle(narrowRules, presetBtn, 'padding')?.value, '3px 6px', `${label} (${themeTag}): narrow #unifiedPresetGroup .win-btn padding`);
      assert.equal(resolveStyle(narrowRules, presetBtn, 'font-size')?.value, '9.5px', `${label} (${themeTag}): narrow #unifiedPresetGroup .win-btn font-size`);

      // Desktop (> 420px) keeps desktop spacing intact
      assert.equal(resolveStyle(desktopRules, rail, 'padding')?.value, '5px 4px', `${label} (${themeTag}): desktop .full-left-rail padding`);
      assert.equal(resolveStyle(desktopRules, presetBar, 'padding')?.value, '6px 4px 5px', `${label} (${themeTag}): desktop .unified-preset-bar padding`);
      assert.equal(resolveStyle(desktopRules, presetBtn, 'padding')?.value, '4px 2px', `${label} (${themeTag}): desktop #unifiedPresetGroup .win-btn padding`);
      assert.equal(resolveStyle(desktopRules, presetBtn, 'font-size')?.value, '9px', `${label} (${themeTag}): desktop #unifiedPresetGroup .win-btn font-size`);
    }
  }
});

// =========================================================================
// AUD-988: Dark-theme .compaction-bar gradient & .is-crit selector contract
// =========================================================================

test('AUD-988: .compaction-bar renders dark gradient and matches JS .is-crit/.is-warn classes', () => {
  for (const { label, css } of getStylesheets()) {
    const rules = parseCssRules(css, 1024);

    // Dark theme
    const darkOk = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'div', id: 'compactionBar', classes: ['compaction-bar', 'is-ok'] },
    ]);
    const darkWarn = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'div', id: 'compactionBar', classes: ['compaction-bar', 'is-warn'] },
    ]);
    const darkCrit = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'div', id: 'compactionBar', classes: ['compaction-bar', 'is-crit'] },
    ]);
    assert.equal(
      resolveStyle(rules, darkOk, 'background')?.value,
      'linear-gradient(90deg, var(--status-ok) 0%, var(--swiss-teal-bright) 100%)',
      `${label}: dark .compaction-bar must render teal gradient, not shadowed by !important`
    );
    assert.equal(resolveStyle(rules, darkWarn, 'background')?.value, 'var(--status-warn)');
    assert.equal(resolveStyle(rules, darkCrit, 'background')?.value, 'var(--status-err)');

    // No stale .compaction-bar.is-danger selector left behind
    assert.equal(/\.compaction-bar\.is-danger\b/.test(css), false, `${label}: stale .compaction-bar.is-danger must be replaced with .is-crit`);

    // Light theme keeps solid accent/warn/err fills
    const lightOk = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'div', id: 'compactionBar', classes: ['compaction-bar', 'is-ok'] },
    ]);
    const lightCrit = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'div', id: 'compactionBar', classes: ['compaction-bar', 'is-crit'] },
    ]);
    assert.equal(resolveStyle(rules, lightOk, 'background')?.value, 'var(--accent-primary)');
    assert.equal(resolveStyle(rules, lightCrit, 'background')?.value, 'var(--status-err)');
  }
});

// =========================================================================
// AUD-991: #smartComposerCard .composer-kbd-hint light-theme override wins
// =========================================================================

test('AUD-991: #smartComposerCard .composer-kbd-hint uses light surface in swiss_mono_light', () => {
  for (const { label, css } of getStylesheets()) {
    const rules = parseCssRules(css, 1024);

    const kbdLight = makeChain([
      { tag: 'body', attrs: { 'data-panel-theme': 'swiss_mono_light' } },
      { tag: 'section', id: 'smartComposerCard', classes: ['lg-card'] },
      { tag: 'kbd', classes: ['composer-kbd-hint'] },
    ]);
    assert.equal(resolveStyle(rules, kbdLight, 'background')?.value, 'var(--glass-card)', `${label}: light kbd bg`);
    assert.equal(resolveStyle(rules, kbdLight, 'color')?.value, 'var(--ui-active-bg)', `${label}: light kbd color`);
    assert.equal(resolveStyle(rules, kbdLight, 'border-color')?.value, 'rgba(var(--border-rgb), 0.22)', `${label}: light kbd border`);

    const kbdDark = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'section', id: 'smartComposerCard', classes: ['lg-card'] },
      { tag: 'kbd', classes: ['composer-kbd-hint'] },
    ]);
    assert.equal(resolveStyle(rules, kbdDark, 'background')?.value, 'rgba(255, 255, 255, 0.06)', `${label}: dark kbd bg`);
    assert.equal(resolveStyle(rules, kbdDark, 'color')?.value, 'var(--text-main)', `${label}: dark kbd color`);
  }
});

// =========================================================================
// AUD-993: @media (max-width: 560px) .bmx-cells left-aligns despite (0,3,0) base
// =========================================================================

test('AUD-993: @media (max-width: 560px) .bmx-cells resolves to justify-content: flex-start', () => {
  for (const { label, css } of getStylesheets()) {
    const narrowRules = parseCssRules(css, 480);
    const wideRules = parseCssRules(css, 800);

    const bmxCells = makeChain([
      { tag: 'body', attrs: {} },
      { tag: 'section', classes: ['editorial-section'] },
      { tag: 'div', classes: ['editorial-matrix-wrap'] },
      { tag: 'div', classes: ['bmx-cells'] },
    ]);

    assert.equal(
      resolveStyle(narrowRules, bmxCells, 'justify-content')?.value,
      'flex-start',
      `${label}: narrow <=560px .bmx-cells must align flex-start`
    );
    assert.equal(
      resolveStyle(wideRules, bmxCells, 'justify-content')?.value,
      'center',
      `${label}: wide >560px .bmx-cells keeps centered alignment`
    );
  }
});
