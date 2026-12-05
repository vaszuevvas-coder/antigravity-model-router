/**
 * Regression tests for autonomous fix wave wave-02-docs (P2 bugs):
 *   docs/demo/index.html:
 *     - AUD-922: Inactive scenes use visibility:hidden + inert/aria-hidden and ignore lens clicks when #scene4 inactive
 *     - AUD-924: fitStage() clamps CSS scale to positive floor and spawnRipple() guards zero-sized bounding rect
 *     - AUD-921: #timeScrub resumes updating during playback after pointer release even while still focused
 *     - AUD-925: #btnSound UI stays synchronized as '🔇 Muted' when AudioContext is unavailable or throws
 *     - AUD-923: Pausing near end keeps currentTime/stage in sync; seek/jump clears stale '↻ Replay' label
 *   docs/demo/shorts-ru.html:
 *     - AUD-932: Unaccented karaoke .sub-word.active inherits var(--accent) with explicit .pain override
 *     - AUD-931: fitStage() clamps CSS scale to positive floor on small viewports
 *     - AUD-930: renderSubtitleAtMs uses half-open [startMs, endMs) on non-final words (no dual-active boundary)
 *     - AUD-928: #timeScrub resumes updating during playback after pointer release even while still focused
 *     - AUD-927: window.__timelines['the-tunnel-shorts-ru'].pause() stops active interactive RAF playback loop
 *     - AUD-929: Pausing within last 0.1s does not silently reset currentTime to 0; starting from end calls applyTime(0)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'docs', 'demo', 'index.html');
const SHORTS_HTML_PATH = path.join(REPO_ROOT, 'docs', 'demo', 'shorts-ru.html');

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

function makeElement(id, opts = {}) {
  const attrs = Object.assign(Object.create(null), opts.attrs || {});
  const listeners = new Map();
  let _src = opts.src || '';
  const el = {
    id,
    tagName: (opts.tagName || 'DIV').toUpperCase(),
    style: {},
    textContent: opts.textContent || '',
    innerHTML: '',
    value: opts.value !== undefined ? String(opts.value) : '0',
    inert: false,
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
    appendChild(child) { el.children.push(child); return child; },
    remove() {},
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

function mountDemoHtml(htmlPath, opts = {}) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptSrc = extractInlineScript(html);
  const elements = new Map();
  const jumpBtns = [];
  const winListeners = new Map();
  const rafQueue = new Map();
  let nextRafId = 1;
  let cancelledRafIds = [];

  if (opts.jumpValues) {
    for (const val of opts.jumpValues) {
      const btn = makeElement('jump-' + val, { tagName: 'BUTTON', attrs: { 'data-jump': String(val) } });
      jumpBtns.push(btn);
    }
  }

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
    querySelectorAll(sel) {
      if (sel === '[data-jump]') return jumpBtns;
      return [];
    },
    createElement(tag) {
      return makeElement('created-' + tag, { tagName: tag });
    },
  };

  const windowMock = {
    innerWidth: opts.innerWidth !== undefined ? opts.innerWidth : 1920,
    innerHeight: opts.innerHeight !== undefined ? opts.innerHeight : 1080,
    AudioContext: opts.AudioContext,
    webkitAudioContext: opts.webkitAudioContext,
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
    requestAnimationFrame(fn) {
      const id = nextRafId++;
      rafQueue.set(id, fn);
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
    location: { search: opts.search || '' },
    URLSearchParams,
    console,
    Math,
    Number,
    String,
    Set,
    Array,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(scriptSrc, ctx, { filename: path.basename(htmlPath) });

  function stepRaf(ts) {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of entries) fn(ts);
  }

  return {
    html,
    window: windowMock,
    document: documentMock,
    getEl,
    jumpBtns,
    rafQueue,
    cancelledRafIds,
    stepRaf,
  };
}

// ============================================================================
// docs/demo/index.html (AUD-922, AUD-924, AUD-921, AUD-925, AUD-923)
// ============================================================================

test('AUD-922: inactive scenes use visibility:hidden + inert/aria-hidden and ignore lens clicks off Scene 4', () => {
  const env = mountDemoHtml(INDEX_HTML_PATH, {
    initialElements: {
      btnPlayPause: { textContent: '▶ Play' },
      btnSound: { textContent: '🔊 SFX ON' },
    },
  });

  // CSS rules must hide inactive scenes from focus/AT and reveal active scenes
  assert.match(env.html, /\.scene\s*\{[^}]*visibility:\s*hidden\s*;/s);
  assert.match(env.html, /\.scene\.active\s*\{[^}]*visibility:\s*visible\s*;/s);

  // At t=0 (Scene 1 active), Scene 4 must be inert & aria-hidden="true"
  const scene1 = env.getEl('scene1');
  const scene4 = env.getEl('scene4');
  assert.equal(scene1.inert, false, 'Active scene1 must not be inert');
  assert.equal(scene1.getAttribute('aria-hidden'), 'false');
  assert.equal(scene4.inert, true, 'Hidden scene4 must be inert');
  assert.equal(scene4.getAttribute('aria-hidden'), 'true');

  // Clicking hidden #lensBtn2 while on Scene 1 must be ignored (must NOT lock Scene 4 to static PNG)
  env.getEl('lensBtn2').emit('click');

  // Advance into Scene 4 (17.0s): mapLiveImg must remain the live GIF, not a locked static PNG
  env.window.__seek(17.0);
  assert.equal(scene4.inert, false, 'Active scene4 must not be inert');
  assert.equal(scene4.getAttribute('aria-hidden'), 'false');
  assert.equal(scene1.inert, true, 'Inactive scene1 must become inert');
  assert.equal(env.getEl('mapLiveImg').src, '../media/demo-project-map.gif');

  // Clicking #lensBtn2 while Scene 4 IS active should still work
  env.getEl('lensBtn2').emit('click');
  assert.equal(env.getEl('mapLiveImg').src, '../media/project-map-hotspots.png');
});

test('AUD-924: index.html fitStage clamps CSS scale >= 0.05 and spawnRipple ignores zero-sized rect', () => {
  const env = mountDemoHtml(INDEX_HTML_PATH, {
    innerWidth: 10,
    innerHeight: 40,
  });

  const root = env.getEl('root');
  const match = String(root.style.transform || '').match(/scale\(([-0-9.eE]+)\)/);
  assert.ok(match, 'Expected scale(...) transform on #root');
  const scale = Number(match[1]);
  assert.ok(scale >= 0.05 && scale <= 1, `Expected positive clamped scale >= 0.05, got ${scale}`);

  // Zero-sized rect must not append ripple with NaN/Infinity coordinates
  root.rect = { left: 0, top: 0, width: 0, height: 0 };
  root.children.length = 0;
  root.emit('click', { clientX: 50, clientY: 50 });
  assert.equal(root.children.length, 0, 'spawnRipple must bail out when rect.width/height is 0');
});

test('AUD-921: index.html #timeScrub keeps advancing during playback after pointer release while still focused', () => {
  const env = mountDemoHtml(INDEX_HTML_PATH, {
    initialElements: {
      btnPlayPause: { textContent: '▶ Play' },
      btnSound: { textContent: '🔊 SFX ON' },
    },
  });

  const scrub = env.getEl('timeScrub');
  const btnPlay = env.getEl('btnPlayPause');

  // Start playback
  btnPlay.emit('click');
  env.stepRaf(1000);

  // User clicks/drags scrubber to 5.00s and releases pointer, leaving scrub focused
  env.document.activeElement = scrub;
  scrub.emit('pointerdown');
  scrub.value = '5.00';
  scrub.emit('input', { target: scrub });

  // While dragging, applyTime must not fight the drag thumb
  env.stepRaf(1050);
  assert.equal(scrub.value, '5.00', 'Scrubber should hold drag value while pointer is down');

  // Release pointer (input stays focused!)
  scrub.emit('pointerup');
  assert.equal(env.document.activeElement, scrub, 'Range input remains focused after release');

  // Next RAF frame advances time by 0.05s -> scrubber must follow playback!
  env.stepRaf(1100);
  assert.ok(Number(scrub.value) > 5.0, `Expected scrub.value to advance past 5.00 while focused, got ${scrub.value}`);
});

test('AUD-925: index.html #btnSound updates to Muted when AudioContext is missing or throws', () => {
  // Case 1: AudioContext missing
  {
    const env = mountDemoHtml(INDEX_HTML_PATH, {
      AudioContext: undefined,
      webkitAudioContext: undefined,
      initialElements: { btnSound: { textContent: '🔊 SFX ON' } },
    });
    const btnSound = env.getEl('btnSound');
    // First click toggles off -> Muted
    btnSound.emit('click');
    assert.equal(btnSound.textContent, '🔇 Muted');
    // Second click tries to turn ON -> ensureAudio fails -> must stay Muted (not stuck on SFX ON)
    btnSound.emit('click');
    assert.equal(btnSound.textContent, '🔇 Muted');
  }

  // Case 2: AudioContext constructor throws during Play click
  {
    const env = mountDemoHtml(INDEX_HTML_PATH, {
      AudioContext: function ThrowingAudioContext() { throw new Error('blocked'); },
      initialElements: {
        btnSound: { textContent: '🔊 SFX ON' },
        btnPlayPause: { textContent: '▶ Play' },
      },
    });
    const btnSound = env.getEl('btnSound');
    env.getEl('btnPlayPause').emit('click');
    assert.equal(btnSound.textContent, '🔇 Muted', 'Play click failing AudioContext init must sync btnSound to Muted');
    // Subsequent click on btnSound must also remain Muted
    btnSound.emit('click');
    assert.equal(btnSound.textContent, '🔇 Muted');
  }
});

test('AUD-923: index.html pausing near end does not desync currentTime, and seek/jump resets stale Replay label', () => {
  const env = mountDemoHtml(INDEX_HTML_PATH, {
    jumpValues: [0, 4.3, 16.1],
    initialElements: {
      btnPlayPause: { textContent: '▶ Play' },
      btnSound: { textContent: '🔊 SFX ON' },
    },
  });

  const btnPlay = env.getEl('btnPlayPause');
  const scrub = env.getEl('timeScrub');

  // Start playback and advance to 29.95s (within last 0.1s)
  btnPlay.emit('click');
  env.window.__seek(29.95);
  assert.equal(btnPlay.textContent, '⏸ Pause');

  // Pause at 29.95s -> internal currentTime must NOT reset to 0 behind rendered stage's back
  btnPlay.emit('click');
  assert.equal(env.window.__timelines['the-tunnel-v406'].time(), 29.95, 'Pausing near end must preserve currentTime');
  assert.equal(env.getEl('hudClock').textContent, '29.9s / 30.0s');

  // Let playback finish to 30.0s -> Replay label
  env.window.__seek(29.95);
  btnPlay.emit('click'); // starts from 0 because paused & >= 29.9 -> must render 0 immediately!
  assert.equal(env.window.__timelines['the-tunnel-v406'].time(), 0);
  assert.equal(env.getEl('hudClock').textContent, '00.0s / 30.0s');

  // Jump to end and finish via tick
  env.window.__seek(29.95);
  env.stepRaf(1000);
  env.stepRaf(1100); // next >= 30 -> ends, sets '↻ Replay'
  assert.equal(btnPlay.textContent, '↻ Replay');

  // Scrubbing earlier must change '↻ Replay' -> '▶ Play'
  scrub.value = '10.00';
  scrub.emit('input', { target: scrub });
  assert.equal(btnPlay.textContent, '▶ Play', 'Scrubbing earlier must clear stale Replay label');

  // End again, then click [data-jump="4.3"] -> must also clear '↻ Replay' -> '▶ Play'
  env.window.__seek(29.95);
  btnPlay.emit('click');
  env.window.__seek(29.95);
  env.stepRaf(2000);
  env.stepRaf(2100);
  assert.equal(btnPlay.textContent, '↻ Replay');

  env.jumpBtns[1].emit('click'); // data-jump="4.3"
  assert.equal(btnPlay.textContent, '▶ Play', 'Chapter jump must clear stale Replay label');
});

// ============================================================================
// docs/demo/shorts-ru.html (AUD-932, AUD-931, AUD-930, AUD-928, AUD-927, AUD-929)
// ============================================================================

test('AUD-932: shorts-ru.html .sub-word.active uses var(--accent) with explicit .pain override', () => {
  const html = fs.readFileSync(SHORTS_HTML_PATH, 'utf8');
  assert.match(
    html,
    /\.sub-word\.active\s*\{[^}]*background:\s*var\(--accent\)\s*;/,
    'Unaccented .sub-word.active must inherit var(--accent) instead of hardcoding crimson'
  );
  assert.match(
    html,
    /\.sub-word\.active\.pain\s*\{[^}]*background:\s*#ef4444\s*;/,
    'Explicit .sub-word.active.pain rule must preserve crimson pain highlight'
  );
});

test('AUD-931: shorts-ru.html fitStage clamps CSS scale to positive floor >= 0.05', () => {
  const env = mountDemoHtml(SHORTS_HTML_PATH, {
    innerWidth: 10,
    innerHeight: 40,
  });
  const root = env.getEl('root');
  const match = String(root.style.transform || '').match(/scale\(([-0-9.eE]+)\)/);
  assert.ok(match, 'Expected scale(...) transform on #root');
  const scale = Number(match[1]);
  assert.ok(scale >= 0.05 && scale <= 1, `Expected positive clamped scale >= 0.05, got ${scale}`);
});

test('AUD-930: shorts-ru.html renderSubtitleAtMs activates only one word at exact word boundaries', () => {
  const env = mountDemoHtml(SHORTS_HTML_PATH);
  const subPill = env.getEl('subPill');

  // Exact boundary timestamps shared by consecutive words in SUBTITLES
  const boundarySeconds = [8.52, 8.92, 9.32, 10.12, 14.70];
  for (const sec of boundarySeconds) {
    env.window.__seek(sec);
    const activeMatches = subPill.innerHTML.match(/class="sub-word active(?:\s[^"]*)?"/g) || [];
    assert.equal(
      activeMatches.length,
      1,
      `At t=${sec}s expected exactly 1 active karaoke word, got ${activeMatches.length}: ${subPill.innerHTML}`
    );
  }

  // At 14.70s: 'до' (14380..14700) must be spoken, 'правки.' (14700..15020) must be active
  env.window.__seek(14.70);
  assert.match(subPill.innerHTML, /<span class="sub-word spoken">до<\/span>/);
  assert.match(subPill.innerHTML, /<span class="sub-word active teal">правки\.<\/span>/);

  // At exact endMs of the last word (15.02s), last word remains active
  env.window.__seek(15.02);
  assert.match(subPill.innerHTML, /<span class="sub-word active teal">правки\.<\/span>/);
});

test('AUD-928: shorts-ru.html #timeScrub keeps advancing during playback after pointer release while still focused', () => {
  const env = mountDemoHtml(SHORTS_HTML_PATH, {
    initialElements: { btnPlayPause: { textContent: '▶ Play' } },
  });
  const scrub = env.getEl('timeScrub');
  const btnPlay = env.getEl('btnPlayPause');

  btnPlay.emit('click');
  env.stepRaf(1000);

  env.document.activeElement = scrub;
  scrub.emit('pointerdown');
  scrub.value = '4.00';
  scrub.emit('input', { target: scrub });

  env.stepRaf(1050);
  assert.equal(scrub.value, '4.00', 'Scrubber must not jump while user holds pointer down');

  scrub.emit('pointerup');
  assert.equal(env.document.activeElement, scrub);

  env.stepRaf(1100);
  assert.ok(Number(scrub.value) > 4.0, `Expected scrub.value to advance past 4.00 while focused, got ${scrub.value}`);
});

test('AUD-927: shorts-ru.html timeline.pause() cancels active interactive RAF playback loop and updates Play button', () => {
  const env = mountDemoHtml(SHORTS_HTML_PATH, {
    initialElements: { btnPlayPause: { textContent: '▶ Play' } },
  });
  const btnPlay = env.getEl('btnPlayPause');
  const tl = env.window.__timelines['the-tunnel-shorts-ru'];

  // Start interactive playback
  btnPlay.emit('click');
  assert.equal(btnPlay.textContent, '⏸ Pause');
  assert.equal(env.rafQueue.size, 1, 'Playback must schedule a RAF frame');

  // Call exported timeline.pause(6.5) while playing
  tl.pause(6.5);
  assert.equal(env.rafQueue.size, 0, 'timeline.pause() must cancel pending RAF frame');
  assert.ok(env.cancelledRafIds.length >= 1, 'timeline.pause() must call cancelAnimationFrame');
  assert.equal(btnPlay.textContent, '▶ Play', 'timeline.pause() must update #btnPlayPause label');
  assert.equal(env.getEl('ctlTime').textContent, '06.5 / 20.0s');

  // Advancing RAF ticks must NOT move playback forward
  env.stepRaf(2000);
  env.stepRaf(2100);
  assert.equal(env.getEl('ctlTime').textContent, '06.5 / 20.0s');
});

test('AUD-929: shorts-ru.html pausing within last 0.1s preserves currentTime and replaying from end renders 00.0s', () => {
  const env = mountDemoHtml(SHORTS_HTML_PATH, {
    initialElements: { btnPlayPause: { textContent: '▶ Play' } },
  });
  const btnPlay = env.getEl('btnPlayPause');

  // Start playback and move to 19.95s (within last 0.1s of 20s)
  btnPlay.emit('click');
  env.window.__seek(19.95);
  assert.equal(btnPlay.textContent, '⏸ Pause');

  // Click Pause at 19.95s -> must NOT reset currentTime to 0 silently
  btnPlay.emit('click');
  assert.equal(env.getEl('ctlTime').textContent, '19.9 / 20.0s');
  // Next Play click (while paused at >= 19.9) resets via applyTime(0) synchronously
  btnPlay.emit('click');
  assert.equal(btnPlay.textContent, '⏸ Pause');
  assert.equal(env.getEl('ctlTime').textContent, '00.0 / 20.0s', 'Starting from near-end must call applyTime(0)');
  assert.equal(env.getEl('timeScrub').value, '0.00');
});
