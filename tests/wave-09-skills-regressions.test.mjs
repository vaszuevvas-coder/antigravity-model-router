import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  compileStoryboardToTargets,
  createSampleStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { gradeOutputsAgainstAssertions } from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';

registerSuiteLifecycle(test);

function makeMockElement(id, { width = 1920, height = 1080, attrs = {} } = {}) {
  const attrMap = Object.assign(Object.create(null), attrs);
  return {
    id,
    style: {},
    hidden: false,
    offsetWidth: width,
    offsetHeight: height,
    clientWidth: width,
    clientHeight: height,
    textContent: '',
    parentElement: { clientWidth: 900, clientHeight: 480 },
    setAttribute(k, v) {
      attrMap[k] = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrMap, k) ? attrMap[k] : null;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width, height, right: width, bottom: height };
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
}

function makeMockVideo({
  beatLayer = null,
  duration = 5,
  readyState = 4,
  initialTime = 0,
  error = null,
  onSeek = null,
} = {}) {
  let _currentTime = initialTime;
  const listeners = new Map();
  const seekHistory = [];

  const video = {
    duration,
    readyState,
    error,
    seekHistory,
    listeners,
    get currentTime() {
      return _currentTime;
    },
    set currentTime(val) {
      _currentTime = val;
      seekHistory.push(val);
      if (typeof onSeek === 'function') onSeek(video, val);
    },
    closest(selector) {
      if (selector === '[data-beat-start]') return beatLayer;
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (set) set.delete(fn);
    },
    emit(type) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of [...set]) {
        set.delete(fn);
        fn();
      }
    },
  };
  return video;
}

function compileTwoBeatVideoStoryboard() {
  const sb = createSampleStoryboard('product-demo');
  const beats = [
    {
      id: 'beat-1',
      archetype: 'hybrid-broll-overlay',
      title: 'Clip One',
      visualMetaphor: 'cinematic broll',
      durationSec: 3,
      broll: { src: 'https://cdn.example.com/clip-1.mp4' },
    },
    {
      id: 'beat-2',
      archetype: 'live-ui-capture',
      title: 'Clip Two',
      visualMetaphor: 'live ui walkthrough',
      durationSec: 3,
      transitionType: 'cross-scale',
      broll: { src: 'https://cdn.example.com/clip-2.mp4' },
    },
  ];
  sb.scenes = beats;
  sb.beats = beats;
  const compiled = compileStoryboardToTargets(sb, { formats: ['16:9'], strict: false });
  assert.equal(compiled.ok, true, `Storyboard compile failed: ${JSON.stringify(compiled.validation)}`);
  return compiled.targets['16:9'].html;
}

function runVideoStoryboardRuntime(html, createVideos) {
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length > 0, 'Expected inline <script> block in compiled HTML');
  const scriptCode = scriptMatches[scriptMatches.length - 1][1];
  const cfgMatch = /const CFG = (\{[\s\S]*?\});/.exec(scriptCode);
  assert.ok(cfgMatch, 'Expected CFG JSON in compiled script');
  const cfg = JSON.parse(cfgMatch[1]);

  const beatEls = cfg.beats.map((b, idx) =>
    makeMockElement(`beat-layer-${idx}`, {
      width: cfg.width,
      height: cfg.height,
      attrs: {
        'data-beat-idx': String(idx),
        'data-beat-start': String(b.startSec),
      },
    }),
  );

  const videos = createVideos(beatEls, cfg);

  const elements = new Map([
    ['root', makeMockElement('root', { width: cfg.width, height: cfg.height })],
    ['camera', makeMockElement('camera', { width: cfg.width, height: cfg.height })],
    ['cursor-anchor-pin', makeMockElement('cursor-anchor-pin', { width: 0, height: 0 })],
    ['cursor', makeMockElement('cursor', { width: 32, height: 32 })],
    ['click-ripple', makeMockElement('click-ripple', { width: 48, height: 48 })],
    ['caption-pill', makeMockElement('caption-pill', { width: 400, height: 48 })],
  ]);

  const scheduledTimers = new Map();
  const clearedTimers = [];
  let nextTimerId = 1;

  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    scheduledTimers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id) => {
    clearedTimers.push(id);
    scheduledTimers.delete(id);
  };
  const fakeRaf = (fn) => fakeSetTimeout(fn, 16);

  const windowObj = {
    __timelines: undefined,
    __seekAsync: undefined,
  };

  const documentObj = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.beat-layer') return beatEls;
      if (sel === 'video') return videos;
      return [];
    },
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    requestAnimationFrame: fakeRaf,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise,
    console,
    isFinite,
    parseFloat,
    parseInt,
    JSON,
  };

  vm.runInNewContext(scriptCode, sandbox);
  assert.equal(typeof windowObj.__seekAsync, 'function', 'Expected window.__seekAsync function');
  return {
    cfg,
    beatEls,
    videos,
    window: windowObj,
    scheduledTimers,
    clearedTimers,
    flushTimers() {
      for (const [id, entry] of [...scheduledTimers.entries()]) {
        scheduledTimers.delete(id);
        entry.fn();
      }
    },
  };
}

test('AUD-392: window.__seekAsync resolves via bounded timeout when readyState >= 2 and seeked stalls', async () => {
  const html = compileTwoBeatVideoStoryboard();

  // Lint gate must still pass with 0 findings (setTimeout whitelisted alongside removeEventListener('seeked', ...))
  const lint = lintVideoCompositionContent(html, 'aud-392-video.html');
  assert.equal(lint.ok, true, `Lint failed: ${JSON.stringify(lint.findings)}`);
  assert.equal(lint.findings.length, 0, `Expected 0 lint findings, got: ${JSON.stringify(lint.findings)}`);

  const rt = runVideoStoryboardRuntime(html, (beatEls) => [
    makeMockVideo({ beatLayer: beatEls[0], duration: 5, readyState: 4, initialTime: 0 }),
  ]);

  let resolved = false;
  const seekPromise = rt.window.__seekAsync(1.5).then(() => {
    resolved = true;
  });

  // Yield microtasks: seeked never fires, so a bounded timeout must be armed
  await Promise.resolve();
  assert.equal(resolved, false, 'Promise should await seeked or bounded fallback timer');
  assert.ok(
    rt.scheduledTimers.size >= 1,
    'window.__seekAsync must arm a bounded setTimeout fallback when readyState >= 2',
  );
  const timerEntry = [...rt.scheduledTimers.values()][0];
  assert.ok(timerEntry.ms > 0 && timerEntry.ms <= 1000, `Expected bounded timeout <=1000ms, got ${timerEntry.ms}`);

  // Fire the fallback timer -> promise must resolve and clean up all listeners
  rt.flushTimers();
  await seekPromise;
  assert.equal(resolved, true);
  assert.equal(rt.videos[0].listeners.get('seeked')?.size || 0, 0, 'seeked listener must be cleaned up');
  assert.equal(rt.videos[0].listeners.get('error')?.size || 0, 0, 'error listener must be cleaned up');
  assert.equal(rt.videos[0].listeners.get('abort')?.size || 0, 0, 'abort listener must be cleaned up');
});

function withTimeout(promise, ms, label) {
  let tid;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      tid = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(tid));
}

test('AUD-392: window.__seekAsync resolves immediately on error/abort, clears timeout, and skips pre-errored videos', async () => {
  const html = compileTwoBeatVideoStoryboard();

  for (const eventName of ['error', 'abort']) {
    const rt = runVideoStoryboardRuntime(html, (beatEls) => [
      makeMockVideo({
        beatLayer: beatEls[0],
        duration: 5,
        readyState: 4,
        initialTime: 0,
        onSeek(vid) {
          queueMicrotask(() => vid.emit(eventName));
        },
      }),
    ]);

    await withTimeout(rt.window.__seekAsync(1.2), 500, `__seekAsync(${eventName})`);
    assert.equal(rt.scheduledTimers.size, 0, `Pending timeout must be cleared when ${eventName} fires`);
    assert.ok(rt.clearedTimers.length >= 1, `clearTimeout must be called when ${eventName} fires`);
    assert.equal(rt.videos[0].listeners.get('seeked')?.size || 0, 0);
    assert.equal(rt.videos[0].listeners.get('error')?.size || 0, 0);
    assert.equal(rt.videos[0].listeners.get('abort')?.size || 0, 0);
  }

  // Already-errored video must be skipped without attempting a seek
  const rtErrored = runVideoStoryboardRuntime(html, (beatEls) => [
    makeMockVideo({
      beatLayer: beatEls[0],
      duration: 5,
      readyState: 4,
      initialTime: 0,
      error: { code: 3, message: 'MEDIA_ERR_DECODE' },
    }),
  ]);
  await withTimeout(rtErrored.window.__seekAsync(1.2), 500, '__seekAsync(pre-errored)');
  assert.equal(rtErrored.videos[0].seekHistory.length, 0, 'Pre-errored video should not be sought');
});

test('AUD-392: window.__seekAsync skips videos in inactive beat layers while seeking active/outgoing layers', async () => {
  const html = compileTwoBeatVideoStoryboard();

  const rt = runVideoStoryboardRuntime(html, (beatEls) => [
    makeMockVideo({
      beatLayer: beatEls[0],
      duration: 5,
      readyState: 4,
      initialTime: 0,
      onSeek(vid) {
        queueMicrotask(() => vid.emit('seeked'));
      },
    }),
    makeMockVideo({
      beatLayer: beatEls[1],
      duration: 5,
      readyState: 4,
      initialTime: 2.0,
      onSeek(vid) {
        queueMicrotask(() => vid.emit('seeked'));
      },
    }),
  ]);

  // At t=1.0s, beat 0 is active (zIndex=2) and beat 1 is inactive (zIndex=0)
  await withTimeout(rt.window.__seekAsync(1.0), 500, '__seekAsync(1.0)');
  assert.equal(rt.videos[0].seekHistory.length, 1, 'Active beat 0 video must be sought at t=1.0s');
  assert.equal(rt.videos[1].seekHistory.length, 0, 'Inactive beat 1 video must be skipped at t=1.0s even with non-zero initialTime');

  // At t=3.05s (inside beat 1 cross-scale transition window), beat 0 is outgoing (zIndex=1) and beat 1 is active (zIndex=2)
  await withTimeout(rt.window.__seekAsync(3.05), 500, '__seekAsync(3.05)');
  assert.equal(rt.videos[0].seekHistory.length, 2, 'Outgoing beat 0 video must still be sought during transition window');
  assert.equal(rt.videos[1].seekHistory.length, 1, 'Incoming active beat 1 video must be sought during transition window');

  // At t=4.5s (well past transition window), beat 1 is active and beat 0 is inactive
  await withTimeout(rt.window.__seekAsync(4.5), 500, '__seekAsync(4.5)');
  assert.equal(rt.videos[0].seekHistory.length, 2, 'Inactive beat 0 video must be skipped at t=4.5s');
  assert.equal(rt.videos[1].seekHistory.length, 2, 'Active beat 1 video must be sought at t=4.5s');
  assert.ok(Math.abs(rt.videos[1].currentTime - 1.5) < 0.02, `Expected beat 1 local time ~1.5s, got ${rt.videos[1].currentTime}`);
});

test('AUD-480: isUnsafeRedosPattern rejects variable {0,1}/{1,2}/{2,3} nested quantifiers while allowing safe patterns', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave09-redos-'));
  try {
    // 28 chars stays fast if unguarded (~30ms) while still proving rejection via evidence check;
    // when fixed, returns instantaneously in <5ms regardless of input length.
    fs.writeFileSync(path.join(tmpDir, 'out.txt'), `${'a'.repeat(28)}!\nv12.34\nabb\nabcd\n`, 'utf8');

    const unsafePatterns = [
      '(a{1,2})+$',
      '(a{0,1}a)+$',
      '([a-z]{1,2})+$',
      '(a{1,2}){1,30}$',
      '((a{2,3}))+$',
    ];

    const t0 = performance.now();
    const unsafeGraded = gradeOutputsAgainstAssertions(
      tmpDir,
      unsafePatterns.map((p) => `regex:${p}`),
    );
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 250, `ReDoS guard should reject immediately, took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(unsafeGraded.assertion_results.length, unsafePatterns.length);
    for (let i = 0; i < unsafePatterns.length; i++) {
      const r = unsafeGraded.assertion_results[i];
      assert.equal(r.passed, false, `Pattern ${unsafePatterns[i]} must fail`);
      assert.match(
        r.evidence,
        /Rejected potentially unsafe ReDoS/i,
        `Pattern ${unsafePatterns[i]} must be rejected as ReDoS, got: ${r.evidence}`,
      );
    }

    // Safe patterns: non-nested {0,1}/{1,2} and exact-width {2}/{2,2} inside quantified groups
    const safePatterns = [
      '^v\\d{1,2}\\.\\d{1,2}$',
      '^a{0,1}b{1,2}$',
      '^([a-z]{2})+$',
      '^(a{2,2})+$',
    ];
    fs.writeFileSync(path.join(tmpDir, 'safe.txt'), 'v12.34\nabb\nabcd\naaaa\n', 'utf8');
    const safeGraded = gradeOutputsAgainstAssertions(
      tmpDir,
      safePatterns.map((p) => `regex:${p}`),
    );
    assert.equal(safeGraded.assertion_results.length, safePatterns.length);
    for (let i = 0; i < safePatterns.length; i++) {
      const r = safeGraded.assertion_results[i];
      assert.equal(r.passed, true, `Safe pattern ${safePatterns[i]} should pass, got: ${r.evidence}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
