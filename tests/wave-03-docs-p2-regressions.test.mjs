/**
 * Regression tests for autonomous fix wave wave-03-docs (P2 bugs):
 *   docs/demo/showcase-8m-ru.html:
 *     - AUD-941: SUBTITLES[61] uses "быстрой" instead of corrupted "быстSwarm"
 *     - AUD-939: Camera zoom has no discontinuities at exact hard-cut or interior non-cut keyframe boundaries
 *     - AUD-937: Subtitle cues do not overlap by 120ms, words fit in [startMs, endMs], spoken words stay marked
 *     - AUD-933: Thousands-separator regexes in hero_ide_storm and kinetic_slate properly escape \B and \d
 *     - AUD-938: Cursor and hoverRing do not bleed across stage-mode switches onto wrong coordinate boxes
 *     - AUD-940: Play/pause cancels pending requestAnimationFrame to prevent duplicate tick loops
 *   docs/demo/showcase-pilot-40s-ru.html:
 *     - AUD-945: Subtitle cues preempt on next startMs, Cue 1 final word is reachable, spoken words stay marked
 *     - AUD-946: #timeScrub resumes advancing during playback after pointer release even while still focused
 *     - AUD-942: Thousands-separator regexes in hero_ide_storm and kinetic_slate properly escape \B and \d
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SHOWCASE_8M_PATH = path.join(REPO_ROOT, 'docs', 'demo', 'showcase-8m-ru.html');
const SHOWCASE_PILOT_PATH = path.join(REPO_ROOT, 'docs', 'demo', 'showcase-pilot-40s-ru.html');

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.ok(matches.length > 0, 'Expected inline <script>');
  return matches[matches.length - 1][1];
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cls) { for (const c of cls) set.add(c); },
    remove(...cls) { for (const c of cls) set.delete(c); },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) { set.add(c); return true; }
      set.delete(c); return false;
    },
    contains(c) { return set.has(c); },
  };
}

function makeStyle() {
  const props = Object.create(null);
  return new Proxy(props, {
    get(target, prop) {
      if (prop === 'setProperty') return (k, v) => { target[k] = String(v); };
      if (prop === 'getPropertyValue') return (k) => target[k] || '';
      return target[prop];
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
}

function makeElement(id, opts = {}) {
  const attrs = Object.assign(Object.create(null), opts.attrs || {});
  const listeners = new Map();
  let _src = opts.src || '';
  const el = {
    id,
    tagName: (opts.tagName || 'DIV').toUpperCase(),
    style: makeStyle(),
    dataset: Object.create(null),
    textContent: opts.textContent || '',
    innerHTML: '',
    value: opts.value !== undefined ? String(opts.value) : '0',
    offsetWidth: opts.offsetWidth !== undefined ? opts.offsetWidth : 1920,
    offsetHeight: opts.offsetHeight !== undefined ? opts.offsetHeight : 1080,
    paused: true,
    readyState: 4,
    duration: 5,
    currentTime: 0,
    complete: true,
    classList: makeClassList(opts.classes || []),
    children: [],
    listeners,
    rect: opts.rect || { left: 0, top: 0, width: 1920, height: 1080 },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'src') _src = String(v);
    },
    getAttribute(k) {
      if (k === 'src') return _src || (Object.prototype.hasOwnProperty.call(attrs, 'src') ? attrs.src : null);
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    removeAttribute(k) { delete attrs[k]; },
    get src() { return _src; },
    set src(v) { _src = String(v); attrs.src = _src; },
    getBoundingClientRect() { return el.rect; },
    querySelectorAll() { return []; },
    pause() { el.paused = true; },
    play() { el.paused = false; return Promise.resolve(); },
    load() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (set) set.delete(fn);
    },
    emit(type, ev = {}) {
      const set = listeners.get(type);
      if (!set) return;
      const eventObj = {
        target: el,
        currentTarget: el,
        stopPropagation() {},
        preventDefault() {},
        ...ev,
      };
      for (const fn of [...set]) fn(eventObj);
    },
  };
  return el;
}

function mountShowcaseHtml(htmlPath, opts = {}) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptSrc = extractInlineScript(html);
  const elements = new Map();
  const winListeners = new Map();
  const rafQueue = new Map();
  let nextRafId = 1;
  const cancelledRafIds = [];

  const getEl = (id) => {
    if (!elements.has(id)) {
      const init = (opts.initialElements && opts.initialElements[id]) || {};
      elements.set(id, makeElement(id, init));
    }
    return elements.get(id);
  };

  const documentMock = {
    body: { classList: makeClassList() },
    activeElement: null,
    getElementById: getEl,
    querySelectorAll() { return []; },
    createElement(tag) {
      return makeElement('created-' + tag, { tagName: tag });
    },
  };

  const windowMock = {
    innerWidth: opts.innerWidth !== undefined ? opts.innerWidth : 1920,
    innerHeight: opts.innerHeight !== undefined ? opts.innerHeight : 1080,
    location: { search: opts.search || '' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = winListeners.get(type);
      if (set) set.delete(fn);
    },
    emit(type, ev = {}) {
      const set = winListeners.get(type);
      if (!set) return;
      for (const fn of [...set]) fn(ev);
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      cancelledRafIds.push(id);
      rafQueue.delete(id);
    },
  };

  const sandbox = {
    window: windowMock,
    document: documentMock,
    URLSearchParams,
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Promise,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: windowMock.requestAnimationFrame,
    cancelAnimationFrame: windowMock.cancelAnimationFrame,
  };
  vm.createContext(sandbox);
  vm.runInContext(scriptSrc, sandbox, { filename: path.basename(htmlPath) });

  return {
    html,
    window: windowMock,
    document: documentMock,
    getEl,
    rafQueue,
    cancelledRafIds,
    stepRaf(ts) {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(ts);
      return entries.length;
    },
  };
}

function parseScaleFromTransform(transformStr) {
  const m = String(transformStr || '').match(/scale\(([-0-9.eE]+)\)/);
  assert.ok(m, `Expected scale(...) in transform "${transformStr}"`);
  return Number(m[1]);
}

function parseSubtitleSpans(innerHTML) {
  return [...String(innerHTML || '').matchAll(/<span class="([^"]+)">([^<]*)<\/span>/g)].map((m) => ({
    cls: m[1],
    text: m[2],
  }));
}

// ---------------------------------------------------------------------------
// docs/demo/showcase-8m-ru.html
// ---------------------------------------------------------------------------

test('AUD-941: showcase-8m-ru.html SUBTITLES[61] renders "быстрой" instead of corrupted "быстSwarm"', () => {
  const env = mountShowcaseHtml(SHOWCASE_8M_PATH);
  assert.equal(env.html.includes('быстSwarm'), false, 'HTML must not contain corrupted "быстSwarm"');

  const subM = env.html.match(/const SUBTITLES = (\[.*?\]);/);
  assert.ok(subM, 'Expected embedded SUBTITLES array');
  const subs = JSON.parse(subM[1]);
  assert.equal(subs[61].text, 'файлов отдаёт быстрой модели Hydrogen,');
  assert.equal(subs[61].words[2].t, 'быстрой');

  // Render cue 61 at 143.5s
  env.window.__timelines['tunnel-showcase-8m'].seek(143.5);
  const subBar = env.getEl('cinemaSubBar');
  assert.ok(subBar.innerHTML.includes('быстрой'), 'Rendered subtitle must include "быстрой"');
  assert.equal(subBar.innerHTML.includes('быстSwarm'), false, 'Rendered subtitle must not include "быстSwarm"');
});

test('AUD-939: showcase-8m-ru.html camera zoom has no discontinuities at exact hard-cut or interior non-cut boundaries', () => {
  const env = mountShowcaseHtml(SHOWCASE_8M_PATH);
  const tl = env.window.__timelines['tunnel-showcase-8m'];
  const rig = env.getEl('cameraRig');

  // s01 durationSec = 19.51, startSec = 0
  // Hard cut keyframe kfs[1]: atP=0.13, zoom=1.05, cut=true (prev kfs[0]: atP=0, zoom=1.0)
  const s01Dur = 19.51;
  tl.seek(0.13 * s01Dur);
  const scaleAtCut = parseScaleFromTransform(rig.style.transform);
  tl.seek(0.1305 * s01Dur);
  const scaleJustAfterCut = parseScaleFromTransform(rig.style.transform);

  // At exact cut timestamp, must already be on kfs[1] with 1.04x cut-punch (~1.05 * 1.04 = 1.092), not old 1.028x hold
  assert.ok(
    scaleAtCut >= 1.085,
    `Expected scale at exact hard-cut boundary p=0.13 to include k1 cut-punch (~1.092), got ${scaleAtCut}`,
  );
  assert.ok(
    Math.abs(scaleJustAfterCut - scaleAtCut) < 0.01,
    `Expected smooth continuation right after exact hard-cut boundary, got ${scaleAtCut} -> ${scaleJustAfterCut}`,
  );

  // Interior non-cut boundary kfs[4]: atP=0.56, zoom=1.24 (between kfs[3] atP=0.44 cut and kfs[5] atP=0.64 cut)
  tl.seek(0.5595 * s01Dur);
  const scaleBeforeNonCut = parseScaleFromTransform(rig.style.transform);
  tl.seek(0.56 * s01Dur);
  const scaleAtNonCut = parseScaleFromTransform(rig.style.transform);

  assert.ok(
    Math.abs(scaleAtNonCut - scaleBeforeNonCut) < 0.005,
    `Expected continuous zoom across interior non-cut boundary p=0.56, got ${scaleBeforeNonCut} -> ${scaleAtNonCut}`,
  );
});

test('AUD-937: showcase-8m-ru.html subtitle cues do not overlap, words fit in cue window, and spoken words stay marked', () => {
  const env = mountShowcaseHtml(SHOWCASE_8M_PATH);
  const tl = env.window.__timelines['tunnel-showcase-8m'];
  const subBar = env.getEl('cinemaSubBar');

  // 1) Cue 0 ends 2728ms, Cue 1 starts 2748ms. At 2808ms (60ms into Cue 1), Cue 1 must already be active with fade-in.
  tl.seek(2.808);
  const spansAt2808 = parseSubtitleSpans(subBar.innerHTML);
  assert.equal(spansAt2808[0]?.text, 'на', `Expected Cue 1 at 2.808s, got "${spansAt2808.map((s) => s.text).join(' ')}"`);
  const opAt2808 = Number(subBar.style.opacity);
  assert.ok(opAt2808 > 0.1 && opAt2808 < 0.95, `Expected Cue 1 fade-in opacity at 2.808s, got ${opAt2808}`);

  // 2) Cue 1 final word "нейросеть" must become active within Cue 1 [2748ms..4942ms]
  let sawLastWordActive = false;
  for (let ms = 4200; ms <= 4940; ms += 30) {
    tl.seek(ms / 1000);
    const spans = parseSubtitleSpans(subBar.innerHTML);
    if (spans.some((s) => s.text === 'нейросеть' && s.cls.includes('active'))) {
      sawLastWordActive = true;
      break;
    }
  }
  assert.equal(sawLastWordActive, true, 'Final word "нейросеть" in Cue 1 must highlight before cue endMs');

  // 3) Final cue (Cue 192: endMs=476576, last word e=476466): at 476600ms (> 476466 + 80), words must stay spoken
  tl.seek(476.600);
  const spansTail = parseSubtitleSpans(subBar.innerHTML);
  assert.ok(spansTail.length > 0, 'Expected final cue words during tail fade-out');
  assert.ok(
    spansTail.every((s) => s.cls.includes('spoken') || s.cls.includes('active')),
    `Expected all words to stay spoken/active during tail fade-out, got ${JSON.stringify(spansTail)}`,
  );
});

test('AUD-933: showcase-8m-ru.html formats hero_ide_storm and kinetic_slate counters with space thousands separator', () => {
  const env = mountShowcaseHtml(SHOWCASE_8M_PATH);
  const tl = env.window.__timelines['tunnel-showcase-8m'];

  // hero_ide_storm in s01 (p=0.13..0.28, startSec=0, durationSec=19.51) -> t=3.2s
  tl.seek(3.2);
  const pillText = env.getEl('stormTokPill').textContent;
  assert.match(pillText, /^\+\d{2,3} \d{3} токенов$/, `Expected space-grouped token count, got "${pillText}"`);

  // kinetic_slate in s02 (startSec=19.51, p=0..0.13) -> t=21.2s
  tl.seek(21.2);
  const slateText = env.getEl('slateCountVal').textContent;
  assert.match(slateText, /^\d \d{3}$/, `Expected space-grouped file count (e.g. "3 018"), got "${slateText}"`);
});

test('AUD-938: showcase-8m-ru.html hides cursor and hoverRing across stage-mode switches instead of bleeding stale targets', () => {
  const env = mountShowcaseHtml(SHOWCASE_8M_PATH);
  const tl = env.window.__timelines['tunnel-showcase-8m'];
  const hudCursor = env.getEl('hudCursor');
  const hoverRing = env.getEl('hoverRing');

  // s01 (0..19.51s): at p=0.66 -> ide_cockpit right after 0.64 cut from project_map (stale map:hubNodeScreen ended 0.58)
  tl.seek(0.66 * 19.51);
  assert.equal(hudCursor.style.opacity, '0', 's01 p=0.66 ide_cockpit must not bleed stale map cursor');
  assert.equal(hoverRing.style.opacity, '0', 's01 p=0.66 ide_cockpit must not bleed stale map hoverRing');

  // s02 (startSec=19.51, durationSec=19.44): check s02 duration from embedded JSON
  const scenes = JSON.parse(env.html.match(/const SCENES = (\[.*?\]);/)[1]);
  const s02 = scenes.find((s) => s.id === 's02');
  assert.ok(s02, 'Expected s02 scene');

  // s02 p=0.69 -> project_map right after 0.68 cut from hero_cockpit (stale cockpit:topRamLivePill ended 0.59)
  tl.seek(s02.startSec + 0.69 * s02.durationSec);
  assert.equal(hudCursor.style.opacity, '0', 's02 p=0.69 project_map must not bleed stale cockpit cursor');
  assert.equal(hoverRing.style.opacity, '0', 's02 p=0.69 project_map must not bleed stale cockpit hoverRing');

  // s02 p=0.86 -> ide_cockpit right after 0.85 cut from project_map (stale map:hubNodeScreen ended 0.81)
  tl.seek(s02.startSec + 0.86 * s02.durationSec);
  assert.equal(hudCursor.style.opacity, '0', 's02 p=0.86 ide_cockpit must not bleed stale map cursor');
  assert.equal(hoverRing.style.opacity, '0', 's02 p=0.86 ide_cockpit must not bleed stale map hoverRing');

  // Compatible action in s02 p=0.80 (project_map with map:hubNodeScreen 0.70..0.81) must still render
  tl.seek(s02.startSec + 0.80 * s02.durationSec);
  assert.equal(hudCursor.style.opacity, '1', 'Compatible map cursor action must remain visible');
  assert.equal(hoverRing.style.opacity, '1', 'Compatible map hoverRing must remain visible');
});

test('AUD-940: showcase-8m-ru.html cancels pending requestAnimationFrame on rapid play/pause toggles', () => {
  const env = mountShowcaseHtml(SHOWCASE_8M_PATH, {
    initialElements: { btnPlayPause: { textContent: '▶ Смотреть' } },
  });
  const btn = env.getEl('btnPlayPause');

  // Rapid play -> pause -> play within a single frame (<16ms, before any RAF callback fires)
  btn.emit('click'); // play -> queues rAF #1
  btn.emit('click'); // pause -> must cancel rAF #1
  btn.emit('click'); // play -> queues rAF #2

  assert.equal(env.rafQueue.size, 1, `Expected exactly 1 active rAF loop after rapid toggle, got ${env.rafQueue.size}`);
  assert.ok(env.cancelledRafIds.length >= 1, 'Expected cancelAnimationFrame to be called on pause/restart');

  // Verify stepping two frames runs only 1 tick per frame
  const ran1 = env.stepRaf(1000);
  const ran2 = env.stepRaf(1050);
  assert.equal(ran1, 1, 'Expected single tick callback on frame 1');
  assert.equal(ran2, 1, 'Expected single tick callback on frame 2');
});

// ---------------------------------------------------------------------------
// docs/demo/showcase-pilot-40s-ru.html
// ---------------------------------------------------------------------------

test('AUD-945: showcase-pilot-40s-ru.html preempts outgoing cue, reaches Cue 1 final word, and keeps spoken words styled', () => {
  const env = mountShowcaseHtml(SHOWCASE_PILOT_PATH);
  const tl = env.window.__timelines['tunnel-showcase-8m'];
  const subBar = env.getEl('cinemaSubBar');

  // 1) Cue 0 ends 2728ms, Cue 1 starts 2748ms -> at 2808ms Cue 1 must already be active with fade-in
  tl.seek(2.808);
  const spansAt2808 = parseSubtitleSpans(subBar.innerHTML);
  assert.equal(spansAt2808[0]?.text, 'на', `Expected Cue 1 at 2.808s, got "${spansAt2808.map((s) => s.text).join(' ')}"`);
  const opAt2808 = Number(subBar.style.opacity);
  assert.ok(opAt2808 > 0.1 && opAt2808 < 0.95, `Expected Cue 1 fade-in opacity at 2.808s, got ${opAt2808}`);

  // 2) Cue 1 final word "нейросеть" must highlight inside [2748ms..4942ms]
  let sawNeuroActive = false;
  for (let ms = 4200; ms <= 4940; ms += 30) {
    tl.seek(ms / 1000);
    const spans = parseSubtitleSpans(subBar.innerHTML);
    if (spans.some((s) => s.text === 'нейросеть' && s.cls.includes('active'))) {
      sawNeuroActive = true;
      break;
    }
  }
  assert.equal(sawNeuroActive, true, 'Cue 1 final word "нейросеть" must highlight before Cue 1 endMs');

  // 3) Cue 7 tail (19340ms > last word e 19242 + 80) and Cue 14 tail (39250ms > 39081 + 80) keep all words spoken
  for (const tSec of [19.340, 39.250]) {
    tl.seek(tSec);
    const spans = parseSubtitleSpans(subBar.innerHTML);
    assert.ok(spans.length > 0, `Expected subtitle words at t=${tSec}s`);
    assert.ok(
      spans.every((s) => s.cls.includes('spoken') || s.cls.includes('active')),
      `Expected all words at t=${tSec}s to stay spoken/active, got ${JSON.stringify(spans)}`,
    );
  }
});

test('AUD-946: showcase-pilot-40s-ru.html #timeScrub keeps advancing during playback after pointer release while focused', () => {
  const env = mountShowcaseHtml(SHOWCASE_PILOT_PATH, {
    initialElements: { btnPlayPause: { textContent: '▶ Смотреть' } },
  });
  const scrub = env.getEl('timeScrub');
  const btnPlay = env.getEl('btnPlayPause');

  // Start playback
  btnPlay.emit('click');
  env.stepRaf(1000);

  // User clicks/drags scrubber to 5.00s, leaving input focused after release
  env.document.activeElement = scrub;
  scrub.emit('pointerdown');
  scrub.value = '5.00';
  scrub.emit('input', { target: scrub });

  // While dragging, scrubber holds drag position
  env.stepRaf(1050);
  assert.equal(scrub.value, '5.00', 'Scrubber should hold drag value while pointer is down');

  // Release pointer while input stays focused
  scrub.emit('pointerup');
  assert.equal(env.document.activeElement, scrub, 'Range input remains focused after release');

  // Next frame advances playback -> scrubber must resume tracking time
  env.stepRaf(1100);
  assert.ok(Number(scrub.value) > 5.0, `Expected scrub.value to advance past 5.00 while focused, got ${scrub.value}`);
});

test('AUD-942: showcase-pilot-40s-ru.html formats hero_ide_storm and kinetic_slate counters with space thousands separator', () => {
  const env = mountShowcaseHtml(SHOWCASE_PILOT_PATH);
  const tl = env.window.__timelines['tunnel-showcase-8m'];

  // hero_ide_storm in s01 (t=3.2s)
  tl.seek(3.2);
  const pillText = env.getEl('stormTokPill').textContent;
  assert.match(pillText, /^\+\d{2,3} \d{3} токенов$/, `Expected space-grouped token count, got "${pillText}"`);

  // kinetic_slate in s02 (t=21.2s)
  tl.seek(21.2);
  const slateText = env.getEl('slateCountVal').textContent;
  assert.match(slateText, /^\d \d{3}$/, `Expected space-grouped file count (e.g. "3 018"), got "${slateText}"`);
});
