import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const COLOR_PALETTE_JS_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '09-color-palette.js');
const STYLES_CSS_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'styles.css');
const BUILT_UI_HTML_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html');

function makeClassList(initialClasses = []) {
  const classes = new Set(initialClasses);
  return {
    add: (c) => classes.add(c),
    remove: (c) => classes.delete(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (classes.has(c)) {
          classes.delete(c);
          return false;
        }
        classes.add(c);
        return true;
      }
      if (force) classes.add(c);
      else classes.delete(c);
      return Boolean(force);
    },
    contains: (c) => classes.has(c),
    toArray: () => Array.from(classes),
  };
}

function makeMockElement(id, tagName = 'DIV') {
  const attrs = new Map();
  const styles = new Map();
  const classes = makeClassList();
  return {
    id,
    tagName,
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    classList: classes,
    style: {
      setProperty: (k, v) => styles.set(k, String(v)),
      removeProperty: (k) => styles.delete(k),
      getPropertyValue: (k) => styles.get(k) || '',
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function parsePresetButtonsHtml(html, docRef) {
  const buttons = [];
  const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let match;
  while ((match = btnRe.exec(String(html || ''))) !== null) {
    const rawAttrs = match[1] || '';
    const inner = match[2] || '';
    const btn = makeMockElement('', 'BUTTON');
    const attrRe = /([a-z0-9_-]+)="([^"]*)"/gi;
    let am;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      const name = am[1];
      const val = am[2];
      if (name === 'class') {
        val.split(/\s+/).filter(Boolean).forEach((c) => btn.classList.add(c));
      } else {
        btn.setAttribute(name, val);
      }
    }
    const labelMatch =
      inner.match(/<span\b[^>]*class="[^"]*\bcolor-preset-name\b[^"]*"[^>]*>([^<]*)<\/span>/i) ||
      inner.match(/<span>([^<]*)<\/span>\s*$/i);
    btn.textContent = labelMatch ? labelMatch[1] : inner.replace(/<[^>]+>/g, '');
    let checkNode = /class="[^"]*\bcolor-preset-check\b[^"]*"/i.test(inner)
      ? makeMockElement('', 'SPAN')
      : null;
    if (checkNode) {
      checkNode.className = 'color-preset-check';
      checkNode.textContent = '✓';
      checkNode.parentNode = btn;
      checkNode.remove = () => {
        if (checkNode && checkNode.parentNode === btn) checkNode = null;
      };
    }
    btn.querySelector = (sel) => (String(sel || '') === '.color-preset-check' ? checkNode : null);
    btn.appendChild = (child) => {
      if (child && String(child.className || '').includes('color-preset-check')) {
        checkNode = child;
        child.parentNode = btn;
        child.remove = () => {
          if (checkNode === child) checkNode = null;
        };
      }
      return child;
    };
    btn.removeChild = (child) => {
      if (checkNode === child) checkNode = null;
      return child;
    };
    btn.focus = () => {
      docRef.activeElement = btn;
    };
    buttons.push(btn);
  }
  return buttons;
}

function buildColorPaletteHarness({
  initialTheme = 'glass_teal',
  initialLang = 'ru',
  updateStateImpl = null,
} = {}) {
  const src = fs.readFileSync(COLOR_PALETTE_JS_PATH, 'utf8');
  const els = new Map();
  const docListeners = new Map();
  const storage = new Map();
  const appliedThemes = [];
  const flashes = [];

  const bodyEl = makeMockElement('body', 'BODY');
  const docEl = makeMockElement('html', 'HTML');
  const cardEl = makeMockElement('panelAppearanceCard', 'SECTION');

  const doc = {
    documentElement: docEl,
    body: bodyEl,
    activeElement: bodyEl,
    createElement: (tag) => makeMockElement('', String(tag || 'DIV').toUpperCase()),
    getElementById: (id) => els.get(id) || null,
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatch: (evName, target) => {
      const fns = docListeners.get(evName) || [];
      for (const fn of fns) fn({ target });
    },
  };

  let presetsHtml = '';
  let presetChildren = [];
  let presetsInnerHtmlWrites = 0;

  const presetsRow = makeMockElement('colorPalettePresetsRow', 'DIV');
  Object.defineProperty(presetsRow, 'innerHTML', {
    get: () => presetsHtml,
    set: (val) => {
      presetsInnerHtmlWrites += 1;
      const prevChildren = presetChildren;
      presetsHtml = String(val || '');
      presetChildren = parsePresetButtonsHtml(presetsHtml, doc);
      // Mirror real browser behavior: detaching the focused button drops focus to document.body
      if (prevChildren.includes(doc.activeElement)) {
        doc.activeElement = doc.body;
      }
    },
  });
  presetsRow.querySelectorAll = (sel) => {
    if (String(sel || '').includes('button')) return presetChildren.slice();
    return [];
  };

  const themeBtns = ['glass_teal', 'swiss_mono_light'].map((m) => {
    const b = makeMockElement('btn-theme-' + m, 'BUTTON');
    b.setAttribute('data-color-mode', m);
    return b;
  });

  const colorKeys = [
    'bgCanvas', 'shellBg', 'cardBg', 'textMain', 'textSub', 'borderColor',
    'accent', 'activeBg', 'statusOk', 'statusWarn', 'statusErr', 'statusInfo',
  ];
  const tokenRows = new Map();
  const resetOneBtns = new Map();
  for (const k of colorKeys) {
    const picker = makeMockElement('clr-' + k, 'INPUT');
    picker.setAttribute('data-color-key', k);
    els.set('clr-' + k, picker);

    const hexInp = makeMockElement('hex-' + k, 'INPUT');
    hexInp.setAttribute('data-color-hex', k);
    els.set('hex-' + k, hexInp);

    tokenRows.set(k, makeMockElement('row-' + k, 'DIV'));
    resetOneBtns.set(k, makeMockElement('reset-' + k, 'BUTTON'));
  }

  cardEl.querySelectorAll = (sel) => {
    if (String(sel || '').includes('data-color-mode')) return themeBtns;
    return [];
  };
  cardEl.querySelector = (sel) => {
    const rowM = String(sel || '').match(/data-color-row="([^"]+)"/);
    if (rowM) return tokenRows.get(rowM[1]) || null;
    const rstM = String(sel || '').match(/data-color-reset="([^"]+)"/);
    if (rstM) return resetOneBtns.get(rstM[1]) || null;
    return null;
  };

  els.set('panelAppearanceCard', cardEl);
  els.set('colorPaletteModeBadge', makeMockElement('colorPaletteModeBadge', 'SPAN'));
  els.set('btnResetThemeColors', makeMockElement('btnResetThemeColors', 'BUTTON'));
  els.set('btnResetAllColors', makeMockElement('btnResetAllColors', 'BUTTON'));
  els.set('colorPalettePresetsRow', presetsRow);
  els.set('colorPaletteContrastWarn', makeMockElement('colorPaletteContrastWarn', 'DIV'));
  els.set('colorPaletteContrastText', makeMockElement('colorPaletteContrastText', 'SPAN'));

  let activeLang = initialLang;

  const ctx = {
    Math, Number, String, Boolean, Array, Object, Set, Map, Promise, Error, JSON,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    currentState: { panelTheme: initialTheme, panelCustomColors: {} },
    _activePanelTheme: initialTheme,
    normalizeUiTheme: (t) => (String(t || '').trim() === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal'),
    getUiLanguage: () => activeLang,
    L: (ru, en) => (activeLang === 'en' ? en : ru),
    flashStatus: (msg) => flashes.push(String(msg || '')),
    applyPanelThemeDom: (rawTheme, syncStorage) => {
      const valid = ctx.normalizeUiTheme(rawTheme);
      const prevTheme = ctx._activePanelTheme;
      ctx._activePanelTheme = valid;
      docEl.setAttribute('data-panel-theme', valid);
      bodyEl.setAttribute('data-panel-theme', valid);
      if (syncStorage) {
        storage.set('tunnel.panelTheme', valid);
      }
      appliedThemes.push({ theme: valid, syncStorage: Boolean(syncStorage) });
      if (prevTheme !== valid && typeof ctx.applyPanelCustomColorsDom === 'function') {
        ctx.applyPanelCustomColorsDom(undefined, valid, false);
      }
      return valid;
    },
    updateState: (patch) => {
      if (typeof updateStateImpl === 'function') {
        return updateStateImpl(patch, ctx);
      }
      ctx.currentState = Object.assign({}, ctx.currentState, patch);
      return Promise.resolve(true);
    },
  };

  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: '09-color-palette.js' });

  return {
    ctx,
    doc,
    els,
    storage,
    flashes,
    appliedThemes,
    presetsRow,
    getPresetButtons: () => presetChildren.slice(),
    getPresetsInnerHtmlWrites: () => presetsInnerHtmlWrites,
    setUiLanguage: (lang) => { activeLang = lang; },
  };
}

/**
 * Minimal deterministic CSS cascade evaluator for testing `[hidden]` vs author `display` rules
 * on a target element with a given single class and the `hidden` attribute.
 */
function computeHiddenElementDisplay(cssText, className) {
  const cleaned = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  // User-Agent baseline: [hidden] { display: none; }
  let winner = { origin: 0, important: 0, specificity: 10, order: -1, value: 'none' };
  const ruleRe = /([^{}@]+)\{([^{}]+)\}/g;
  let match;
  let order = 0;

  while ((match = ruleRe.exec(cleaned)) !== null) {
    order += 1;
    const rawSelectors = match[1].trim();
    const rawBody = match[2].trim();
    if (!rawSelectors || !rawBody) continue;

    // Extract last display declaration in this rule block
    const declRe = /(?:^|;)\s*display\s*:\s*([^;!}]+?)(?:\s*(!important))?\s*(?=;|$)/gi;
    let dm;
    let displayDecl = null;
    while ((dm = declRe.exec(rawBody)) !== null) {
      displayDecl = {
        value: dm[1].trim().toLowerCase(),
        important: dm[2] ? 1 : 0,
      };
    }
    if (!displayDecl) continue;

    const selectors = rawSelectors.split(',').map((s) => s.trim()).filter(Boolean);
    for (const sel of selectors) {
      let specificity = -1;
      if (sel === '[hidden]' || sel === '*[hidden]') {
        specificity = 10;
      } else if (sel === `.${className}`) {
        specificity = 10;
      } else if (sel === `.${className}[hidden]` || sel === `[hidden].${className}`) {
        specificity = 20;
      } else {
        continue;
      }

      const candidate = {
        origin: 1, // author
        important: displayDecl.important,
        specificity,
        order,
        value: displayDecl.value,
      };

      const beats =
        candidate.important !== winner.important
          ? candidate.important > winner.important
          : candidate.origin !== winner.origin
            ? candidate.origin > winner.origin
            : candidate.specificity !== winner.specificity
              ? candidate.specificity > winner.specificity
              : candidate.order >= winner.order;

      if (beats) winner = candidate;
    }
  }

  return winner.value;
}

test('AUD-1076: syncColorPaletteUi updates preset chips in place without replacing innerHTML or dropping focus', () => {
  const h = buildColorPaletteHarness({ initialTheme: 'glass_teal', initialLang: 'ru' });

  // Fast-boot already rendered initial dark/ru presets once
  assert.equal(h.getPresetsInnerHtmlWrites(), 1);
  const initialButtons = h.getPresetButtons();
  assert.ok(initialButtons.length >= 2, 'Expected preset buttons to be rendered');

  const defaultBtn = initialButtons.find((b) => b.getAttribute('data-arg') === 'default');
  const cobaltBtn = initialButtons.find((b) => b.getAttribute('data-arg') === 'cobalt');
  assert.ok(defaultBtn && cobaltBtn);
  assert.equal(defaultBtn.classList.contains('active'), true);
  assert.equal(defaultBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(cobaltBtn.classList.contains('active'), false);
  assert.equal(cobaltBtn.getAttribute('aria-pressed'), 'false');

  // Focus a preset chip (simulating mousedown / keyboard focus before click)
  cobaltBtn.focus();
  assert.equal(h.doc.activeElement, cobaltBtn);

  // Trigger #hex-* change with invalid input (blurring HEX input when clicking a preset chip)
  const hexAccent = h.els.get('hex-accent');
  hexAccent.value = 'not-a-hex';
  h.doc.dispatch('change', hexAccent);

  // innerHTML must NOT have been replaced; button node identity and focus must stay intact
  assert.equal(h.getPresetsInnerHtmlWrites(), 1, 'syncColorPaletteUi must not overwrite presetsRow.innerHTML on same mode+lang');
  assert.equal(h.getPresetButtons().find((b) => b.getAttribute('data-arg') === 'cobalt'), cobaltBtn);
  assert.equal(h.doc.activeElement, cobaltBtn, 'Focused preset button must not be detached to document.body');

  // Clicking/applying a preset updates active/aria-pressed in place without detaching the focused chip
  h.ctx.applyPanelColorPreset('cobalt');
  assert.equal(h.getPresetsInnerHtmlWrites(), 1, 'Applying a preset must update active state in place');
  assert.equal(h.doc.activeElement, cobaltBtn);
  assert.equal(cobaltBtn.classList.contains('active'), true);
  assert.equal(cobaltBtn.getAttribute('aria-pressed'), 'true');
  assert.ok(cobaltBtn.querySelector('.color-preset-check'), 'Active preset chip must receive .color-preset-check in place');
  assert.equal(defaultBtn.classList.contains('active'), false);
  assert.equal(defaultBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(defaultBtn.querySelector('.color-preset-check'), null, 'Inactive preset chip must remove .color-preset-check in place');

  // Background telemetry poll sync in same mode+lang still preserves nodes and focus
  h.ctx.syncColorPaletteUi(h.ctx.currentState.panelCustomColors, 'glass_teal');
  assert.equal(h.getPresetsInnerHtmlWrites(), 1);
  assert.equal(h.doc.activeElement, cobaltBtn);

  // Changing UI language rebuilds presetsRow with localized labels
  h.setUiLanguage('en');
  h.ctx.syncColorPaletteUi(undefined, 'glass_teal');
  assert.equal(h.getPresetsInnerHtmlWrites(), 2, 'Language change must rebuild preset labels');
  const enCobaltBtn = h.getPresetButtons().find((b) => b.getAttribute('data-arg') === 'cobalt');
  assert.equal(enCobaltBtn.textContent, 'Cobalt');

  // Changing theme mode rebuilds presetsRow for light presets
  h.ctx.syncColorPaletteUi(undefined, 'swiss_mono_light');
  assert.equal(h.getPresetsInnerHtmlWrites(), 3, 'Theme mode change must rebuild preset chips');
});

test('AUD-1075 (race 1): rapid Light -> Dark setPanelThemeMode ignores superseded POST #1 resolution', async () => {
  const deferred = [];
  const h = buildColorPaletteHarness({
    initialTheme: 'glass_teal',
    initialLang: 'en',
    updateStateImpl: (patch, ctx) => {
      ctx.currentState = Object.assign({}, ctx.currentState, patch);
      return new Promise((resolve, reject) => {
        deferred.push({ patch, resolve, reject });
      });
    },
  });

  // User clicks Light (POST #1), then immediately clicks Dark (POST #2)
  h.ctx.setPanelThemeMode('swiss_mono_light');
  h.ctx.setPanelThemeMode('glass_teal');

  // Allow Promise.resolve().then(...) microtasks to enqueue updateState calls
  await Promise.resolve();
  assert.equal(deferred.length, 2);
  assert.equal(h.ctx._activePanelTheme, 'glass_teal');

  // POST #1 (Light) resolves ok=true while POST #2 (Dark) is still in-flight
  deferred[0].resolve(true);
  await Promise.resolve();
  await Promise.resolve();

  // Superseded POST #1 must NOT revert DOM, _activePanelTheme, localStorage, or flash stale status
  assert.equal(h.ctx._activePanelTheme, 'glass_teal', 'Stale POST #1 must not revert active theme to Light');
  assert.equal(h.doc.body.getAttribute('data-panel-theme'), 'glass_teal');
  assert.equal(h.storage.get('tunnel.panelTheme'), undefined, 'Stale POST #1 must not write Light to localStorage');
  assert.equal(h.flashes.length, 0, 'Stale POST #1 must not flash Light theme status');

  // POST #2 (Dark) resolves ok=true
  deferred[1].resolve(true);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.ctx._activePanelTheme, 'glass_teal');
  assert.equal(h.storage.get('tunnel.panelTheme'), 'glass_teal');
  assert.equal(h.flashes.length, 1);
  assert.match(h.flashes[0], /Dark/);
});

test('AUD-1075 (race 2): failed batched Dark+Light switches roll back to confirmed server currentState.panelTheme', async () => {
  const waiters = [];
  const h = buildColorPaletteHarness({
    initialTheme: 'swiss_mono_light',
    initialLang: 'en',
    updateStateImpl: (patch, ctx) => {
      // Simulate updateState optimistic mutation onto shared currentState
      ctx.currentState = Object.assign({}, ctx.currentState, patch);
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
  });

  // Confirmed server state is swiss_mono_light.
  // Call #2 switches to glass_teal (optimistically sets currentState.panelTheme = 'glass_teal').
  // Call #3 switches back to swiss_mono_light (captures validCur = 'glass_teal' from optimistic currentState).
  h.ctx.setPanelThemeMode('glass_teal');
  await Promise.resolve();
  h.ctx.setPanelThemeMode('swiss_mono_light');
  await Promise.resolve();
  assert.equal(waiters.length, 2);

  // Batched POST fails: flushPendingStateUpdates restores rollbackSnap (server truth = swiss_mono_light)
  // and resolves both waiters with ok=false.
  h.ctx.currentState = Object.assign({}, h.ctx.currentState, { panelTheme: 'swiss_mono_light' });
  waiters.forEach((resolve) => resolve(false));
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(
    h.ctx._activePanelTheme,
    'swiss_mono_light',
    'Failure rollback must follow restored server currentState.panelTheme, not stale optimistic validCur'
  );
  assert.equal(h.doc.body.getAttribute('data-panel-theme'), 'swiss_mono_light');
  assert.equal(h.storage.get('tunnel.panelTheme'), 'swiss_mono_light');
});

test('AUD-1075 (rejection): rejected updateState Promise is caught and rolls back theme cleanly', async () => {
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const h = buildColorPaletteHarness({
      initialTheme: 'glass_teal',
      initialLang: 'en',
      updateStateImpl: () => Promise.reject(new Error('network failure')),
    });

    h.ctx.setPanelThemeMode('swiss_mono_light');
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(unhandled, null, 'setPanelThemeMode must attach a .catch() handler');
    assert.equal(h.ctx._activePanelTheme, 'glass_teal');
    assert.equal(h.doc.body.getAttribute('data-panel-theme'), 'glass_teal');
    assert.equal(h.storage.get('tunnel.panelTheme'), 'glass_teal');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('AUD-985 & AUD-986: CSS [hidden] hides .skill-item and .tunnel-tour-setup-row despite author display:flex', () => {
  const stylesCss = fs.readFileSync(STYLES_CSS_PATH, 'utf8');
  assert.equal(
    computeHiddenElementDisplay(stylesCss, 'skill-item'),
    'none',
    'styles.css: .skill-item[hidden] must resolve to display:none so Skills filter hides non-matching items'
  );
  assert.equal(
    computeHiddenElementDisplay(stylesCss, 'tunnel-tour-setup-row'),
    'none',
    'styles.css: .tunnel-tour-setup-row[hidden] must resolve to display:none so GPU mode row stays hidden when VRAM < 4 GB'
  );

  // Also verify compiled sidecars/panel/ui.html stays in sync
  const uiHtml = fs.readFileSync(BUILT_UI_HTML_PATH, 'utf8');
  const styleMatch = uiHtml.match(/<style[^>]*>([\s\S]*?)<\/style>/i);
  assert.ok(styleMatch, 'sidecars/panel/ui.html must contain a <style> block');
  assert.equal(
    computeHiddenElementDisplay(styleMatch[1], 'skill-item'),
    'none',
    'ui.html: .skill-item[hidden] must resolve to display:none'
  );
  assert.equal(
    computeHiddenElementDisplay(styleMatch[1], 'tunnel-tour-setup-row'),
    'none',
    'ui.html: .tunnel-tour-setup-row[hidden] must resolve to display:none'
  );
});
