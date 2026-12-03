import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function extractInlineScript(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.ok(matches.length > 0, `Expected inline <script> in ${htmlPath}`);
  return matches[matches.length - 1][1];
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cls) {
      for (const c of cls) set.add(c);
    },
    remove(...cls) {
      for (const c of cls) set.delete(c);
    },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) {
        set.add(c);
        return true;
      }
      set.delete(c);
      return false;
    },
    contains(c) {
      return set.has(c);
    },
    toArray() {
      return [...set];
    },
  };
}

function makeMockElement(id, opts = {}) {
  const attrs = Object.assign(Object.create(null), opts.attrs || {});
  const listeners = new Map();
  let _src = opts.src || '';
  const el = {
    id,
    tagName: (opts.tagName || 'DIV').toUpperCase(),
    style: {
      setProperty(k, v) {
        this[k] = String(v);
      },
    },
    textContent: '',
    innerHTML: '',
    value: '0',
    offsetWidth: opts.width || 1920,
    offsetHeight: opts.height || 1080,
    classList: makeClassList(opts.classes || []),
    listeners,
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'src') _src = String(v);
    },
    getAttribute(k) {
      if (k === 'src') return _src || (Object.prototype.hasOwnProperty.call(attrs, 'src') ? attrs.src : null);
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    removeAttribute(k) {
      delete attrs[k];
      if (k === 'src') _src = '';
    },
    get src() {
      return _src;
    },
    set src(v) {
      _src = String(v);
      attrs.src = _src;
      if (typeof opts.onSrcChange === 'function') opts.onSrcChange(el, _src);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: el.offsetWidth, height: el.offsetHeight, right: el.offsetWidth, bottom: el.offsetHeight };
    },
    addEventListener(type, fn, options) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      const entry = { fn, once: Boolean(options && typeof options === 'object' ? options.once : false) };
      listeners.get(type).add(entry);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.fn === fn) set.delete(entry);
      }
    },
    emit(type, ev = {}) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        entry.fn(ev);
      }
    },
    listenerCount(type) {
      const set = listeners.get(type);
      return set ? set.size : 0;
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
  };
  return el;
}

function makeMockImage(id, opts = {}) {
  const el = makeMockElement(id, { ...opts, tagName: 'IMG' });
  el.complete = opts.complete !== undefined ? opts.complete : true;
  el.naturalWidth = opts.naturalWidth !== undefined ? opts.naturalWidth : 1920;
  el.decodeCalls = 0;
  el.decode = () => {
    el.decodeCalls += 1;
    if (typeof opts.onDecode === 'function') return opts.onDecode(el);
    return Promise.resolve();
  };
  return el;
}

function makeMockVideo(id, opts = {}) {
  const el = makeMockElement(id, { ...opts, tagName: 'VIDEO' });
  let _currentTime = opts.initialTime || 0;
  el.readyState = opts.readyState !== undefined ? opts.readyState : 4;
  el.networkState = opts.networkState !== undefined ? opts.networkState : 1;
  el.duration = opts.duration !== undefined ? opts.duration : 6.0;
  el.error = opts.error || null;
  el.paused = opts.paused !== undefined ? opts.paused : true;
  el.loadCalls = 0;
  el.playCalls = 0;
  el.pauseCalls = 0;
  el.seekHistory = [];
  Object.defineProperty(el, 'currentTime', {
    get() {
      return _currentTime;
    },
    set(val) {
      _currentTime = Number(val);
      el.seekHistory.push(_currentTime);
      if (typeof opts.onSeek === 'function') opts.onSeek(el, _currentTime);
    },
    configurable: true,
  });
  el.load = () => {
    el.loadCalls += 1;
    if (typeof opts.onLoad === 'function') opts.onLoad(el);
  };
  el.play = () => {
    el.playCalls += 1;
    if (typeof opts.onPlay === 'function') return opts.onPlay(el);
    el.paused = false;
    return Promise.resolve();
  };
  el.pause = () => {
    el.pauseCalls += 1;
    el.paused = true;
  };
  return el;
}

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  const scheduled = [];
  return {
    active,
    scheduled,
    setTimeout(fn, ms = 0) {
      const id = nextId++;
      const rec = { id, fn, ms, cleared: false, fired: false };
      active.set(id, rec);
      scheduled.push(rec);
      return id;
    },
    clearTimeout(id) {
      const rec = active.get(id);
      if (rec) {
        rec.cleared = true;
        active.delete(id);
      }
    },
    flushAll() {
      for (const rec of [...active.values()]) {
        if (!rec.cleared) {
          rec.fired = true;
          active.delete(rec.id);
          rec.fn();
        }
      }
    },
    flushNext() {
      const first = active.values().next().value;
      if (!first) return false;
      first.fired = true;
      active.delete(first.id);
      first.fn();
      return true;
    },
  };
}

function runDemoSandbox(htmlRelPath, { search = '?capture=1', elements = {}, timers = null } = {}) {
  const fullPath = path.join(REPO_ROOT, htmlRelPath);
  const scriptSrc = extractInlineScript(fullPath);
  const elMap = new Map(Object.entries(elements));
  const IMAGE_IDS = new Set(['cockpitImg', 'heroCockpitImg', 'mapImg', 'cockpitLiveImg', 'mapLiveImg']);
  const getOrCreateEl = (id) => {
    if (!elMap.has(id)) {
      elMap.set(id, IMAGE_IDS.has(id) ? makeMockImage(id) : makeMockElement(id));
    }
    return elMap.get(id);
  };

  const rafQueue = [];
  const winListeners = new Map();
  const bodyClassList = makeClassList();
  const document = {
    body: { classList: bodyClassList },
    activeElement: null,
    getElementById(id) {
      return getOrCreateEl(id);
    },
    querySelectorAll(sel) {
      if (sel === '.scene-view') {
        return [...elMap.values()].filter((e) => e.id && e.id.startsWith('view'));
      }
      return [];
    },
    querySelector() {
      return null;
    },
    createElement(tag) {
      return makeMockElement('created-' + tag, { tagName: tag });
    },
  };

  const locationObj = { search };
  const windowObj = {
    location: locationObj,
    innerWidth: 1920,
    innerHeight: 1080,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const s = winListeners.get(type);
      if (s) s.delete(fn);
    },
    requestAnimationFrame(cb) {
      const id = rafQueue.length + 1;
      rafQueue.push({ id, cb, cancelled: false });
      return id;
    },
    cancelAnimationFrame(id) {
      const item = rafQueue.find((x) => x.id === id);
      if (item) item.cancelled = true;
    },
    __rafQueue: rafQueue,
  };

  const warnings = [];
  const sandbox = {
    window: windowObj,
    document,
    location: locationObj,
    URLSearchParams,
    HTMLMediaElement: { NETWORK_EMPTY: 0, NETWORK_IDLE: 1, NETWORK_LOADING: 2, NETWORK_NO_SOURCE: 3 },
    console: {
      log() {},
      warn(...args) { warnings.push(args.join(' ')); },
      error(...args) { warnings.push(args.join(' ')); },
      debug() {},
    },
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    Promise,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Error,
  };
  sandbox.globalThis = windowObj;

  vm.runInNewContext(scriptSrc, sandbox, { filename: htmlRelPath });
  return { window: windowObj, document, elements: elMap, getEl: getOrCreateEl, rafQueue, warnings };
}

async function settleMicrotasks(n = 8) {
  for (let i = 0; i < n; i++) {
    await Promise.resolve();
  }
}

test('AUD-920: docs/demo/index.html skips img.decode() on stalled/broken images and bounds hanging decode()', async () => {
  // Case 1: Stalled image (complete stays false after timeout, decode() would hang forever)
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: false,
      naturalWidth: 0,
      onDecode: () => new Promise(() => {}), // never resolves
    });
    const env = runDemoSandbox('docs/demo/index.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });

    let settled = false;
    const p = env.window.__seekAsync(10.5).then(() => { settled = true; });
    await settleMicrotasks();
    assert.equal(settled, false, 'Should wait for load timeout while image is incomplete');
    assert.equal(timers.active.size, 1, 'Expected one bounded load timeout timer');

    // Fire the 4000ms load timeout while img.complete is STILL false
    timers.flushNext();
    await settleMicrotasks();

    assert.equal(cockpitImg.decodeCalls, 0, 'Must NOT call img.decode() when image is still incomplete after timeout');
    assert.equal(settled, true, '__seekAsync must resolve after timeout instead of hanging on img.decode()');
    assert.equal(timers.active.size, 0, 'No dangling timers should remain');
    await p;
  }

  // Case 2: Broken image (complete=true, naturalWidth=0) must skip img.decode()
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: true,
      naturalWidth: 0,
      onDecode: () => new Promise(() => {}),
    });
    const env = runDemoSandbox('docs/demo/index.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });
    await env.window.__seekAsync(10.5);
    assert.equal(cockpitImg.decodeCalls, 0, 'Must skip img.decode() when naturalWidth === 0');
    assert.equal(timers.active.size, 0);
  }

  // Case 3: Loaded image whose img.decode() stalls indefinitely must be bounded by timeout & clear timer
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: true,
      naturalWidth: 1920,
      onDecode: () => new Promise(() => {}), // stalls forever
    });
    const env = runDemoSandbox('docs/demo/index.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });

    let settled = false;
    const p = env.window.__seekAsync(10.5).then(() => { settled = true; });
    await settleMicrotasks();
    assert.equal(cockpitImg.decodeCalls, 1);
    assert.equal(settled, false);
    assert.equal(timers.active.size, 1, 'Expected bounded decode timeout timer');

    timers.flushNext();
    await settleMicrotasks();
    assert.equal(settled, true, '__seekAsync must resolve when decode timeout expires');
    assert.equal(timers.active.size, 0, 'Decode timeout timer must be cleared in finally');
    await p;
  }

  // Case 4: Fast img.decode() clears its timeout timer in finally
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: true,
      naturalWidth: 1920,
      onDecode: () => Promise.resolve(),
    });
    const env = runDemoSandbox('docs/demo/index.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });
    await env.window.__seekAsync(10.5);
    assert.equal(cockpitImg.decodeCalls, 1);
    assert.equal(timers.active.size, 0, 'Fast decode must clear its timeout timer');
  }
});

test('AUD-926: docs/demo/shorts-ru.html rejects on image load/decode failure, bounds stalls, and cancels superseded seeks cleanly', async () => {
  // CHAPTERS[2] (cockpitLiveImg) runs 7.17..11.57
  // Case 1: Image error event (404) rejects __seekAsync instead of silently baking broken frame
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: false,
      naturalWidth: 0,
    });
    const env = runDemoSandbox('docs/demo/shorts-ru.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });
    const p = env.window.__seekAsync(8.2);
    await settleMicrotasks();
    cockpitImg.emit('error');
    await assert.rejects(p, /Failed to load|frame image|error/i);
    assert.equal(cockpitImg.listenerCount('load'), 0);
    assert.equal(cockpitImg.listenerCount('error'), 0);
    assert.equal(timers.active.size, 0);
  }

  // Case 2: complete=true with naturalWidth=0 rejects
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: true,
      naturalWidth: 0,
    });
    const env = runDemoSandbox('docs/demo/shorts-ru.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });
    await assert.rejects(env.window.__seekAsync(8.2), /broken|empty|naturalWidth|frame image/i);
  }

  // Case 3: img.decode() failure rejects instead of swallowing
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: true,
      naturalWidth: 1080,
      onDecode: () => Promise.reject(new Error('corrupt png')),
    });
    const env = runDemoSandbox('docs/demo/shorts-ru.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });
    await assert.rejects(env.window.__seekAsync(8.2), /corrupt png|decode/i);
    assert.equal(timers.active.size, 0);
  }

  // Case 4: Stalled load rejects on timeout and removes listeners
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: false,
      naturalWidth: 0,
    });
    const env = runDemoSandbox('docs/demo/shorts-ru.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });
    const p = env.window.__seekAsync(8.2);
    await settleMicrotasks();
    assert.equal(timers.active.size, 1, 'Expected bounded load timeout');
    timers.flushNext();
    await assert.rejects(p, /Timed out|timeout/i);
    assert.equal(cockpitImg.listenerCount('load'), 0);
    assert.equal(cockpitImg.listenerCount('error'), 0);
  }

  // Case 5: Concurrent superseded __seekAsync cancels prior load cleanly with zero listener leaks
  {
    const timers = createFakeTimers();
    const cockpitImg = makeMockImage('cockpitLiveImg', {
      complete: false,
      naturalWidth: 0,
      onSrcChange(el) {
        el.complete = false;
        el.naturalWidth = 0;
      },
    });
    const env = runDemoSandbox('docs/demo/shorts-ru.html', {
      search: '?capture=1',
      elements: { cockpitLiveImg: cockpitImg },
      timers,
    });

    let firstSettled = false;
    const p1 = env.window.__seekAsync(8.2).then(() => { firstSettled = true; });
    await settleMicrotasks();
    assert.equal(cockpitImg.listenerCount('load'), 1);

    // Supersede with a newer frame before the first image finishes loading
    const p2 = env.window.__seekAsync(9.5);
    await settleMicrotasks();
    assert.equal(firstSettled, true, 'Superseded __seekAsync must abort cleanly without hanging');
    assert.equal(cockpitImg.listenerCount('load'), 1, 'Prior load listener must be removed, never accumulated');
    assert.equal(cockpitImg.listenerCount('error'), 1, 'Prior error listener must be removed, never accumulated');

    // Now finish loading the second frame
    cockpitImg.complete = true;
    cockpitImg.naturalWidth = 1080;
    cockpitImg.emit('load');
    await Promise.all([p1, p2]);
    assert.equal(cockpitImg.listenerCount('load'), 0);
    assert.equal(cockpitImg.listenerCount('error'), 0);
    assert.equal(timers.active.size, 0);
  }
});

test('AUD-934: docs/demo/showcase-8m-ru.html updates and plays/pauses active clip videos in interactive mode and sync seek()', async () => {
  // s07 starts at 113.76, duration 20.67; vsw[1] atP=0.22 activates clip_composer_typing on heroCockpitVideo
  const heroVideo = makeMockVideo('heroCockpitVideo', { readyState: 4, duration: 8.0, initialTime: 0 });
  const env = runDemoSandbox('docs/demo/showcase-8m-ru.html', {
    search: '', // interactive mode (!isCapture)
    elements: { heroCockpitVideo: heroVideo },
  });

  // 1) Synchronous timeline seek() into s07 at p=0.30 (~1.65s into clip)
  const s07MidT = 113.76 + 20.67 * 0.30;
  env.window.__timelines['tunnel-showcase-8m'].seek(s07MidT);
  assert.equal(heroVideo.classList.contains('active'), true);
  assert.ok(heroVideo.currentTime > 1.0 && heroVideo.currentTime < 2.5, `Expected sync seek() to advance video currentTime near 1.65s, got ${heroVideo.currentTime}`);

  // 2) Timeline scrubber input moves video currentTime further (~3.72s into clip)
  const s07LateT = 113.76 + 20.67 * 0.40;
  const scrub = env.getEl('timeScrub');
  scrub.emit('input', { target: { value: String(s07LateT) } });
  assert.ok(heroVideo.currentTime > 3.0, `Expected timeScrub to update video currentTime past 3.0s, got ${heroVideo.currentTime}`);

  // 3) Interactive Play/Pause starts playback on active clip video and pauses it on Pause
  const btnPlay = env.getEl('btnPlayPause');
  btnPlay.emit('click');
  const nextFrame = env.rafQueue.find((r) => !r.cancelled);
  assert.ok(nextFrame, 'Play should schedule requestAnimationFrame tick');
  nextFrame.cb(1000);
  const nextFrame2 = env.rafQueue[env.rafQueue.length - 1];
  nextFrame2.cb(1050);
  assert.ok(heroVideo.playCalls >= 1, 'Interactive playback should invoke play() on active clip video');

  btnPlay.emit('click'); // Pause
  assert.equal(heroVideo.paused, true, 'Pausing interactive player must pause active clip video');

  // 4) When readyState < 2 at seek time (including spec-compliant load() resetting networkState=3, readyState=0, error=null),
  //    valid clip is NOT falsely blacklisted as data-clip-failed and loadedmetadata applies queued currentTime
  const lazyVideo = makeMockVideo('heroCockpitVideo', {
    readyState: 0,
    networkState: 0,
    duration: NaN,
    initialTime: 0,
    onLoad(v) {
      // WHATWG HTMLMediaElement load() synchronously sets NETWORK_NO_SOURCE (3), HAVE_NOTHING (0), error=null
      v.networkState = 3;
      v.readyState = 0;
      v.error = null;
      v.duration = NaN;
    },
  });
  const env2 = runDemoSandbox('docs/demo/showcase-8m-ru.html', {
    search: '',
    elements: { heroCockpitVideo: lazyVideo },
  });
  env2.window.__timelines['tunnel-showcase-8m'].seek(s07MidT);
  assert.equal(lazyVideo.loadCalls, 1, 'Fresh clip src should invoke video.load()');
  assert.equal(lazyVideo.networkState, 3, 'Spec-compliant load() synchronously sets networkState=NETWORK_NO_SOURCE (3)');
  assert.equal(lazyVideo.getAttribute('data-clip-failed'), null, 'Fresh valid clip must NOT be blacklisted on synchronous NETWORK_NO_SOURCE');
  assert.equal(lazyVideo.classList.contains('active'), true, 'Fresh valid clip must remain active while loading');
  assert.equal(lazyVideo.currentTime, 0, 'Should wait for metadata when readyState < 2');
  lazyVideo.duration = 8.0;
  lazyVideo.networkState = 2;
  lazyVideo.readyState = 1;
  lazyVideo.emit('loadedmetadata');
  assert.ok(lazyVideo.currentTime > 1.0, `Expected loadedmetadata to seek video to target time, got ${lazyVideo.currentTime}`);
  // Interactive Play + loadeddata starts playback on the spec-loaded clip
  const btnPlay2 = env2.getEl('btnPlayPause');
  btnPlay2.emit('click');
  lazyVideo.readyState = 4;
  lazyVideo.networkState = 1;
  lazyVideo.emit('loadeddata');
  assert.ok(lazyVideo.playCalls >= 1, 'Spec-loaded valid clip must play in interactive mode once data arrives');
  btnPlay2.emit('click');
  assert.equal(lazyVideo.paused, true, 'Pausing interactive player must pause spec-loaded clip');
});

test('AUD-936: docs/demo/showcase-8m-ru.html preserves cockpit cursorScript state across ide<->hero reframes and aligns s15 click with cockpit view', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'docs/demo/showcase-8m-ru.html'), 'utf8');
  const m = html.match(/const SCENES = (\[.*\]);/);
  assert.ok(m, 'SCENES JSON must exist');
  const scenes = JSON.parse(m[1]);
  const byId = new Map(scenes.map((s) => [s.id, s]));

  const env = runDemoSandbox('docs/demo/showcase-8m-ru.html', { search: '?capture=1' });
  const seek = env.window.__timelines['tunnel-showcase-8m'].seek;
  const cockpitImg = env.getEl('cockpitImg');
  const heroCockpitImg = env.getEl('heroCockpitImg');
  const hudCursor = env.getEl('hudCursor');

  // s05: cs[0] (0.14..0.28 -> cockpit_tab_behavior), vsw[1] reframe ide->hero at p=0.32
  const s05 = byId.get('s05');
  seek(s05.startSec + s05.durationSec * 0.35);
  assert.match(
    heroCockpitImg.getAttribute('data-state-src') || '',
    /cockpit_tab_behavior|tab_behavior/,
    `s05 at p=0.35 should keep Behavior tab across ide->hero reframe, got ${heroCockpitImg.getAttribute('data-state-src')}`
  );

  // s17: cs[1] (0.48..0.64 -> cockpit_guard_doctor), vsw[2] reframe hero->ide at p=0.78
  const s17 = byId.get('s17');
  seek(s17.startSec + s17.durationSec * 0.82);
  assert.match(
    cockpitImg.getAttribute('data-state-src') || '',
    /cockpit_guard_doctor|guard_doctor/,
    `s17 at p=0.82 should keep Guard Doctor across hero->ide reframe, got ${cockpitImg.getAttribute('data-state-src')}`
  );

  // s23: cs[0] (0.42..0.58 -> cockpit_update_toast), vsw[2] reframe hero->ide at p=0.78
  const s23 = byId.get('s23');
  seek(s23.startSec + s23.durationSec * 0.82);
  assert.match(
    cockpitImg.getAttribute('data-state-src') || '',
    /cockpit_update_toast|update_toast/,
    `s23 at p=0.82 should keep Update Toast across hero->ide reframe, got ${cockpitImg.getAttribute('data-state-src')}`
  );

  // s15: cursorScript[1] (cockpit_hw_engines) must run during an active cockpit view (NOT iso_hw_stack)
  const s15 = byId.get('s15');
  const cs1 = s15.cursorScript[1];
  assert.ok(cs1 && cs1.nextStateKey === 'cockpit_hw_engines');
  const midClickP = (cs1.startP + cs1.endP) * 0.5;
  seek(s15.startSec + s15.durationSec * midClickP);
  assert.equal(hudCursor.style.opacity, '1', 's15 cursorScript[1] click must be visible on an active cockpit view, not hidden in iso_hw_stack');
  const afterClickP = Math.min(0.98, cs1.endP + 0.04);
  seek(s15.startSec + s15.durationSec * afterClickP);
  const renderedAfterClick = env.getEl('viewHeroCockpit').classList.contains('active')
    ? heroCockpitImg.getAttribute('data-state-src')
    : cockpitImg.getAttribute('data-state-src');
  assert.match(
    renderedAfterClick || '',
    /cockpit_hw_engines|hw_engines/,
    `s15 after cursorScript[1] must transition to cockpit_hw_engines, got ${renderedAfterClick}`
  );
});

test('AUD-935: docs/demo/showcase-8m-ru.html avoids 3.5s stall on failed video clips and isolates pendingVideoSeeks snapshots across overlapping __seekAsync calls', async () => {
  // Case 1: Video already has vid.error (or NETWORK_NO_SOURCE) before syncActiveVideosReady runs
  {
    const timers = createFakeTimers();
    const heroVideo = makeMockVideo('heroCockpitVideo', {
      readyState: 0,
      networkState: 3, // NETWORK_NO_SOURCE
      error: { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' },
      duration: NaN,
    });
    const env = runDemoSandbox('docs/demo/showcase-8m-ru.html', {
      search: '?capture=1',
      elements: { heroCockpitVideo: heroVideo },
      timers,
    });

    const s07ClipT = 113.76 + 20.67 * 0.45;
    let done1 = false;
    const p1 = env.window.__seekAsync(s07ClipT).then(() => { done1 = true; });
    await settleMicrotasks();
    // Flush RAF if queued
    for (const r of env.rafQueue) {
      if (!r.cancelled) { r.cancelled = true; r.cb(16); }
    }
    await settleMicrotasks();

    assert.equal(timers.scheduled.length, 0, 'Must NOT schedule 3500ms wait timer when vid.error / NETWORK_NO_SOURCE is already set');
    assert.equal(done1, true, '__seekAsync must finish immediately on already-failed video');
    assert.equal(heroVideo.classList.contains('active'), false, 'Failed video overlay must be hidden so fallback <img> shows cleanly');
    await p1;

    // Subsequent frame on the same failed clip must also complete with 0 timers
    let done2 = false;
    const p2 = env.window.__seekAsync(s07ClipT + 0.033).then(() => { done2 = true; });
    await settleMicrotasks();
    for (const r of env.rafQueue) {
      if (!r.cancelled) { r.cancelled = true; r.cb(33); }
    }
    await settleMicrotasks();
    assert.equal(timers.scheduled.length, 0, 'Subsequent frames on failed video must not stall 3500ms');
    assert.equal(done2, true);
    await p2;
  }

  // Case 1b: Early-error race where video errors DURING waitVisibleImagesReady() before syncActiveVideosReady() runs
  {
    const timers = createFakeTimers();
    let resolveImgDecode;
    const heroImg = makeMockImage('heroCockpitImg', {
      complete: true,
      naturalWidth: 1840,
      onDecode: () => new Promise((r) => { resolveImgDecode = r; }),
    });
    const heroVideo = makeMockVideo('heroCockpitVideo', {
      readyState: 0,
      networkState: 2,
      error: null,
      duration: NaN,
    });
    const env = runDemoSandbox('docs/demo/showcase-8m-ru.html', {
      search: '?capture=1',
      elements: { heroCockpitImg: heroImg, heroCockpitVideo: heroVideo },
      timers,
    });

    const s07ClipT = 113.76 + 20.67 * 0.45;
    let done = false;
    const p = env.window.__seekAsync(s07ClipT).then(() => { done = true; });
    await settleMicrotasks();

    // Simulate video failing mid-waitVisibleImagesReady() before syncActiveVideosReady() attaches listeners
    heroVideo.error = { code: 4, message: '404 Not Found' };
    heroVideo.networkState = 3;
    heroVideo.emit('error');

    resolveImgDecode();
    await settleMicrotasks();
    for (const r of env.rafQueue) {
      if (!r.cancelled) { r.cancelled = true; r.cb(16); }
    }
    await settleMicrotasks();

    assert.equal(timers.scheduled.length, 0, 'Early-error race must not stall 3500ms in syncActiveVideosReady');
    assert.equal(done, true);
    assert.equal(heroVideo.classList.contains('active'), false, 'Failed video overlay must be hidden for fallback <img>');
    await p;
  }

  // Case 1c: Spec-compliant fresh video load() (synchronously sets networkState=3, readyState=0, error=null)
  //          must NOT be falsely blacklisted; __seekAsync waits for loadeddata and seeks cleanly
  {
    const timers = createFakeTimers();
    const heroVideo = makeMockVideo('heroCockpitVideo', {
      readyState: 0,
      networkState: 0,
      error: null,
      duration: NaN,
      onLoad(v) {
        // WHATWG HTMLMediaElement §4.8.11.5: load() synchronously sets networkState=3, readyState=0, error=null
        v.networkState = 3;
        v.readyState = 0;
        v.error = null;
        v.duration = NaN;
      },
      onSeek(v) {
        Promise.resolve().then(() => v.emit('seeked'));
      },
    });
    const env = runDemoSandbox('docs/demo/showcase-8m-ru.html', {
      search: '?capture=1',
      elements: { heroCockpitVideo: heroVideo },
      timers,
    });

    const s07ClipT = 113.76 + 20.67 * 0.30; // ~1.65s into clip
    let done = false;
    const p = env.window.__seekAsync(s07ClipT).then(() => { done = true; });
    await settleMicrotasks();

    assert.equal(heroVideo.loadCalls, 1);
    assert.equal(heroVideo.networkState, 3);
    assert.equal(heroVideo.getAttribute('data-clip-failed'), null, 'Valid fresh clip must NOT be marked failed on synchronous NETWORK_NO_SOURCE');
    assert.equal(heroVideo.classList.contains('active'), true, 'Valid fresh clip must remain active while awaiting loadeddata');
    assert.equal(done, false, '__seekAsync must wait for loadeddata before completing');

    // Browser finishes fetching clip metadata/data asynchronously
    heroVideo.networkState = 1;
    heroVideo.readyState = 4;
    heroVideo.duration = 8.0;
    heroVideo.emit('loadeddata');
    await settleMicrotasks();
    for (const r of env.rafQueue) {
      if (!r.cancelled) { r.cancelled = true; r.cb(16); }
    }
    await settleMicrotasks();
    await p;

    assert.equal(done, true);
    assert.equal(heroVideo.classList.contains('active'), true, 'Valid clip must stay active after loadeddata + seeked');
    assert.ok(heroVideo.currentTime > 1.0 && heroVideo.currentTime < 2.5, `Expected __seekAsync to seek spec-loaded clip near 1.65s, got ${heroVideo.currentTime}`);
    assert.equal(timers.active.size, 0, 'All load/seek timers must be cleaned up');
  }

  // Case 2: Overlapping __seekAsync calls snapshot pendingVideoSeeks locally without race/mutation
  {
    const timers = createFakeTimers();
    let resolveImg1;
    const heroImg = makeMockImage('heroCockpitImg', {
      complete: true,
      naturalWidth: 1840,
      onDecode: () => {
        if (!resolveImg1) {
          return new Promise((r) => { resolveImg1 = r; });
        }
        return Promise.resolve();
      },
    });
    const heroVideo = makeMockVideo('heroCockpitVideo', {
      readyState: 4,
      duration: 8.0,
      initialTime: 0,
      onSeek(v) {
        Promise.resolve().then(() => v.emit('seeked'));
      },
    });
    const env = runDemoSandbox('docs/demo/showcase-8m-ru.html', {
      search: '?capture=1',
      elements: { heroCockpitImg: heroImg, heroCockpitVideo: heroVideo },
      timers,
    });

    const t1 = 113.76 + 20.67 * 0.28; // earlier clip time (~1.24s)
    const t2 = 113.76 + 20.67 * 0.40; // later clip time (~3.72s)

    // Start seek 1 (pauses inside waitVisibleImagesReady)
    const p1 = env.window.__seekAsync(t1);
    await settleMicrotasks();

    // Start seek 2 while seek 1 is still awaiting images
    const p2 = env.window.__seekAsync(t2);
    await settleMicrotasks();
    for (const r of env.rafQueue) {
      if (!r.cancelled) { r.cancelled = true; r.cb(16); }
    }
    await p2;
    const timeAfterSeek2 = heroVideo.currentTime;
    assert.ok(timeAfterSeek2 > 3.0, `Expected seek 2 to land near later clip time (~3.72s), got ${timeAfterSeek2}`);

    // Now unblock seek 1's image decode: seek 1 must NOT overwrite seek 2's currentTime
    resolveImg1();
    await settleMicrotasks();
    for (const r of env.rafQueue) {
      if (!r.cancelled) { r.cancelled = true; r.cb(33); }
    }
    await p1;
    assert.equal(heroVideo.currentTime, timeAfterSeek2, 'Superseded seek 1 must not clobber seek 2 video currentTime');
  }
});

test('All modified docs/demo HTML inline scripts compile with valid JS syntax', () => {
  for (const rel of ['docs/demo/index.html', 'docs/demo/shorts-ru.html', 'docs/demo/showcase-8m-ru.html']) {
    const src = extractInlineScript(path.join(REPO_ROOT, rel));
    assert.doesNotThrow(() => new vm.Script(src, { filename: rel }), `${rel} inline script must parse cleanly`);
  }
});
