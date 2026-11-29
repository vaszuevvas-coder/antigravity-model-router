import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const UI_HTML_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html');

test('1. Mascot tour markup, actions, and step selectors exist in compiled ui.html without middot separators', () => {
  const uiHtml = fs.readFileSync(UI_HTML_PATH, 'utf8');
  assert.ok(uiHtml.includes('id="openMascotTourBtn"'), 'Missing #openMascotTourBtn in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourOverlay"'), 'Missing #tunnelTourOverlay in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourBackdrop"'), 'Missing #tunnelTourBackdrop in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourSpotlight"'), 'Missing #tunnelTourSpotlight in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourMascot"'), 'Missing #tunnelTourMascot in ui.html');
  assert.equal(uiHtml.includes('id="onboardingWizardModal"'), false, 'Legacy #onboardingWizardModal must stay absent');

  for (const action of [
    'openMascotTour',
    'closeMascotTour',
    'startMascotTourCourse',
    'nextMascotTourStep',
    'prevMascotTourStep',
    'skipMascotTourChapter',
  ]) {
    assert.ok(uiHtml.includes(`data-action="${action}"`), `Missing data-action="${action}" in markup`);
    assert.ok(uiHtml.includes(`case '${action}':`), `Missing dispatchPanelAction case '${action}'`);
  }

  const tourSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '08-mascot-tour.js'), 'utf8');
  const coursesMatch = /const MASCOT_TOUR_COURSES\s*=\s*(\{[\s\S]*?\n    \});/.exec(tourSrc);
  assert.ok(coursesMatch && coursesMatch[1], 'MASCOT_TOUR_COURSES must be defined in 08-mascot-tour.js');

  const courses = vm.runInNewContext(`(${coursesMatch[1]})`);
  assert.equal(courses.quick.length, 9, 'Quick course must have 9 steps');
  assert.equal(courses.full.length, 22, 'Full beginner course must have 22 steps');

  const checkSelectorInHtml = (sel) => {
    if (!sel) return true;
    if (sel.startsWith('#')) {
      return uiHtml.includes(`id="${sel.slice(1)}"`);
    }
    if (sel.startsWith('.')) {
      return uiHtml.includes(sel.slice(1));
    }
    return true;
  };

  for (const [courseName, steps] of Object.entries(courses)) {
    for (const step of steps) {
      assert.equal(checkSelectorInHtml(step.selector), true, `${courseName}/${step.id} selector "${step.selector}" missing in ui.html`);
      if (step.fallbackSelector) {
        assert.equal(checkSelectorInHtml(step.fallbackSelector), true, `${courseName}/${step.id} fallback "${step.fallbackSelector}" missing in ui.html`);
      }
      for (const field of ['titleRu', 'titleEn', 'bodyRu', 'bodyEn', 'chapterRu', 'chapterEn']) {
        if (step[field]) {
          assert.equal(step[field].includes('·'), false, `${courseName}/${step.id}.${field} must not contain middot "·"`);
        }
      }
    }
  }
});

test('2. Mascot tour runtime switches tabs/subtabs/accordions, computes dim+blur clip-path, and restores state on close', () => {
  const tourSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '08-mascot-tour.js'), 'utf8');

  const makeEl = (id, rect = { left: 20, top: 140, width: 300, height: 120 }, children = []) => {
    const cls = new Set();
    const attrs = new Map();
    const el = {
      id,
      hidden: false,
      style: {},
      textContent: '',
      disabled: false,
      children,
      classList: {
        add(c) { cls.add(c); },
        remove(c) { cls.delete(c); },
        contains(c) { return cls.has(c); },
        toggle(c, on) { if (on) cls.add(c); else cls.delete(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      getBoundingClientRect() {
        return {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          right: rect.left + rect.width,
          bottom: rect.top + rect.height,
        };
      },
      contains(other) { return other === el || children.includes(other); },
      scrollIntoView() { el._scrolled = true; },
      querySelector() { return null; },
    };
    return el;
  };

  const els = new Map([
    ['tunnelTourOverlay', makeEl('tunnelTourOverlay')],
    ['tunnelTourBackdrop', makeEl('tunnelTourBackdrop')],
    ['tunnelTourSpotlight', makeEl('tunnelTourSpotlight')],
    ['tunnelTourMascot', makeEl('tunnelTourMascot')],
    ['tunnelTourBubble', makeEl('tunnelTourBubble', { left: 0, top: 0, width: 320, height: 180 })],
    ['tunnelTourProgress', makeEl('tunnelTourProgress')],
    ['tunnelTourTitle', makeEl('tunnelTourTitle')],
    ['tunnelTourBody', makeEl('tunnelTourBody')],
    ['tunnelTourPicker', makeEl('tunnelTourPicker')],
    ['tunnelTourNav', makeEl('tunnelTourNav')],
    ['tunnelTourPrevBtn', makeEl('tunnelTourPrevBtn')],
    ['tunnelTourNextBtn', makeEl('tunnelTourNextBtn')],
    ['tunnelTourSkipChapterBtn', makeEl('tunnelTourSkipChapterBtn')],
    ['tunnelTourCloseBtn', makeEl('tunnelTourCloseBtn')],
    ['tunnelTourQuickBtn', makeEl('tunnelTourQuickBtn')],
    ['tunnelTourFullBtn', makeEl('tunnelTourFullBtn')],
    ['lgStickyHud', makeEl('lgStickyHud', { left: 0, top: 0, width: 520, height: 96 })],
    ['fullWorkspaceShell', makeEl('fullWorkspaceShell', { left: 0, top: 96, width: 520, height: 500 })],
    ['#agLiveProgressWrap', makeEl('agLiveProgressWrap', { left: 16, top: 38, width: 460, height: 52 })],
    ['#expertRamGpuFieldset', makeEl('expertRamGpuFieldset', { left: 110, top: 150, width: 380, height: 160 })],
    ['#bayesianWidget', makeEl('bayesianWidget', { left: 0, top: 0, width: 0, height: 0 })],
    ['#bugsSubTabsBar', makeEl('bugsSubTabsBar', { left: 110, top: 200, width: 360, height: 34 })],
    ['#expertPitfallsBox', makeEl('expertPitfallsBox', { left: 110, top: 180, width: 380, height: 140 })],
  ]);
  els.get('tunnelTourOverlay').hidden = true;
  els.get('lgStickyHud').contains = (other) => other === els.get('#agLiveProgressWrap');

  const bodyAttrs = new Map([
    ['data-ui-language', 'ru'],
    ['data-full-tab', 'cockpit'],
    ['data-bugs-subtab', 'snaps'],
    ['data-memory-subtab', 'recipes'],
  ]);
  const calls = { tabs: [], bugsSub: [], memSub: [], accordions: [] };
  const store = new Map();

  const ctx = {
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    navigator: { webdriver: true },
    localStorage: {
      getItem: (k) => store.get(k) || null,
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    window: {
      innerWidth: 520,
      innerHeight: 680,
      addEventListener: () => {},
    },
    document: {
      activeElement: null,
      body: {
        getAttribute: (k) => bodyAttrs.get(k) || null,
        setAttribute: (k, v) => bodyAttrs.set(k, String(v)),
      },
      getElementById: (id) => els.get(id) || els.get(`#${id}`) || null,
      querySelector: (sel) => els.get(sel) || makeEl(sel, { left: 110, top: 160, width: 360, height: 130 }),
      addEventListener: () => {},
    },
    currentUiLanguage: 'ru',
    setPanelFullTab: (t) => { calls.tabs.push(t); bodyAttrs.set('data-full-tab', t); },
    setBugsSubTab: (s) => { calls.bugsSub.push(s); bodyAttrs.set('data-bugs-subtab', s); },
    setMemorySubTab: (s) => { calls.memSub.push(s); bodyAttrs.set('data-memory-subtab', s); },
    setInlineSectionOpen: (id, open) => { calls.accordions.push([id, open]); },
  };
  ctx.window.requestAnimationFrame = ctx.requestAnimationFrame;

  vm.runInNewContext(tourSrc, ctx);

  // Open picker, then launch 22-step full course
  ctx.openMascotTour();
  assert.equal(els.get('tunnelTourOverlay').hidden, false);
  assert.equal(els.get('tunnelTourPicker').hidden, false);
  assert.equal(els.get('tunnelTourNav').hidden, true);

  ctx.startMascotTourCourse('full');
  assert.equal(els.get('tunnelTourPicker').hidden, true);
  assert.equal(els.get('tunnelTourNav').hidden, false);
  assert.equal(els.get('tunnelTourSkipChapterBtn').hidden, false);
  assert.equal(els.get('tunnelTourSpotlight').classList.contains('is-visible'), false, 'Step 1 welcome is centered without spotlight hole');

  // Step 2: #agLiveProgressWrap inside sticky HUD -> clip-path hole + visible spotlight
  ctx.nextMascotTourStep();
  assert.equal(els.get('tunnelTourSpotlight').classList.contains('is-visible'), true);
  assert.match(els.get('tunnelTourBackdrop').style.clipPath, /^polygon\(evenodd,/);

  // Jump to step 12 (Ollama accordion) -> opens hardware tab + expertRamGpuFieldset
  for (let i = 0; i < 10; i++) ctx.nextMascotTourStep();
  assert.ok(calls.tabs.includes('hardware'));
  assert.ok(calls.accordions.some(([id, open]) => id === 'expertRamGpuFieldset' && open === true));

  // Advance to step 16 (#bayesianWidget zero-size -> falls back to #bugsSubTabsBar)
  for (let i = 0; i < 4; i++) ctx.nextMascotTourStep();
  assert.ok(calls.bugsSub.includes('fragile'));
  assert.equal(els.get('tunnelTourSpotlight').classList.contains('is-visible'), true);
  assert.equal(els.get('tunnelTourProgress').textContent.includes('·'), false);

  // Skip chapter 6 -> lands directly on chapter 7 (step 18, memory tab)
  ctx.skipMascotTourChapter();
  assert.ok(calls.tabs.includes('memory'));
  assert.match(els.get('tunnelTourProgress').textContent, /Шаг 18 из 22/);

  // Close restores original tab/subtab & saves completion flag
  ctx.closeMascotTour();
  assert.equal(els.get('tunnelTourOverlay').hidden, true);
  assert.equal(bodyAttrs.get('data-full-tab'), 'cockpit');
  assert.equal(bodyAttrs.get('data-bugs-subtab'), 'snaps');
  assert.equal(store.get('ag_tunnel_mascot_tour_done_v1'), '1');
});
