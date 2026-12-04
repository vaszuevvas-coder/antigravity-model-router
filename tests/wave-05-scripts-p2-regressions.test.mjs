/**
 * @file wave-05-scripts-p2-regressions.test.mjs
 * @description Regression tests for wave-05-scripts verified P2 findings:
 *   - scripts/showcase-8m-html.mjs: AUD-831, AUD-830, AUD-829, AUD-827
 *   - scripts/benchmark-token-roi.mjs: AUD-865, AUD-866, AUD-867, AUD-868
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { buildShowcaseHtml } from '../scripts/showcase-8m-html.mjs';
import { SHOWCASE_META } from '../scripts/showcase-8m-data.mjs';
import { runTokenRoiBenchmark } from '../scripts/benchmark-token-roi.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function createShowcaseHtmlRuntime(html, { search = '' } = {}) {
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'Generated showcase HTML must contain inline <script>');

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
    };
  };

  const makeEl = (id) => {
    const attrs = new Map();
    const listeners = new Map();
    let currentTimeVal = 0;
    const el = {
      id,
      style: {
        setProperty(k, v) { this[k] = v; },
      },
      classList: makeClassList(),
      textContent: '',
      innerHTML: '',
      value: '0',
      complete: true,
      readyState: 0,
      duration: Number.NaN,
      error: null,
      offsetWidth: 1920,
      offsetHeight: 1080,
      src: '',
      get currentTime() { return currentTimeVal; },
      set currentTime(v) { currentTimeVal = Number(v); },
      load() {},
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : (k === 'src' ? el.src : null); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1920, height: 1080 }; },
      querySelectorAll() { return []; },
      addEventListener(type, fn, opts) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push({ fn, once: Boolean(opts?.once) });
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (!arr) return;
        const idx = arr.findIndex((item) => item.fn === fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(type) {
        const arr = [...(listeners.get(type) || [])];
        for (const item of arr) {
          if (item.once) el.removeEventListener(type, item.fn);
          item.fn({ target: el });
        }
      },
    };
    return el;
  };

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const documentMock = {
    body: { classList: makeClassList() },
    activeElement: null,
    getElementById: (id) => getEl(id),
    querySelectorAll: () => [],
  };
  const windowMock = {
    location: { search },
    innerWidth: 1920,
    innerHeight: 1080,
    addEventListener: () => {},
    requestAnimationFrame: (cb) => {
      cb(0);
      return 1;
    },
  };

  const runner = new Function('window', 'document', 'URLSearchParams', scriptMatch[1]);
  runner(windowMock, documentMock, URLSearchParams);
  const timeline = windowMock.__timelines?.[SHOWCASE_META.compositionId];
  assert.ok(timeline, 'Inline script must register window.__timelines[compositionId]');
  return { window: windowMock, document: documentMock, timeline, getEl };
}

// ============================================================================
// scripts/showcase-8m-html.mjs: AUD-831, AUD-830, AUD-829, AUD-827
// ============================================================================

test('AUD-831: buildShowcaseHtml escapes ln.line markup and preserves numeric 0', () => {
  const html = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 5,
      chapters: [{ id: 'ch01', title: 'Ch1', accent: '#14b8a6', musicAct: 0 }],
      scenes: [{
        id: 's1', chapterIndex: 0, title: 'S1', stageMode: 'ide_cockpit',
        initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 5, durationSec: 5,
      }],
    },
    subtitles: [],
    manifest: {
      rects: {},
      states: {},
      clips: {},
      codeExcerpts: {
        'src/test.ts': [
          { line: 0, text: 'const zero = 0;' },
          { line: '<img src=x onerror="alert(1)">', text: 'const x = 1;' },
          { line: '</script><script>alert(2)</script>', text: 'const y = 2;' },
          { line: null, text: 'const z = 3;' },
        ],
      },
    },
  });

  assert.ok(html.includes('<span class="ln">0</span>'), 'Numeric line 0 must not be dropped by escapeHtml');
  assert.ok(!html.includes('<img src=x onerror='), 'Raw HTML tag in ln.line must be escaped');
  assert.ok(
    html.includes('<span class="ln">&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</span>'),
    'Crafted ln.line must be HTML-escaped'
  );
  assert.ok(!html.includes('</script><script>alert(2)</script>'), 'Script breakout in ln.line must be escaped');
  assert.ok(html.includes('<span class="ln"></span>'), 'Null ln.line must render empty span safely');
});

test('AUD-830: updateCinemaSubtitle hands off consecutive cues without 120ms delay and keeps spoken words lit during tail', () => {
  const html = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 5,
      chapters: [{ id: 'ch01', title: 'Ch1', accent: '#14b8a6', musicAct: 0 }],
      scenes: [{
        id: 's1', chapterIndex: 0, title: 'S1', stageMode: 'ide_cockpit',
        initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 5, durationSec: 5,
      }],
    },
    subtitles: [
      {
        startMs: 1000,
        endMs: 2000,
        text: 'Первая фраза',
        words: [
          { text: 'Первая', startMs: 1000, endMs: 1450 },
          { text: 'фраза', startMs: 1480, endMs: 1900 },
        ],
      },
      {
        startMs: 2020,
        endMs: 3000,
        text: 'Вторая реплика',
        words: [
          { text: 'Вторая', startMs: 2020, endMs: 2480 },
          { text: 'реплика', startMs: 2500, endMs: 2900 },
        ],
      },
    ],
    manifest: { rects: {}, states: {}, clips: {}, codeExcerpts: {} },
  });

  const { timeline, getEl } = createShowcaseHtmlRuntime(html);
  const subBar = getEl('cinemaSubBar');

  // At cue 1 audio onset (2020ms), cue 1 must already be active (not blocked by cue 0 tail until 2140ms)
  timeline.seek(2.02);
  assert.ok(
    subBar.innerHTML.includes('Вторая'),
    `Expected cue 1 at 2020ms, got: ${subBar.innerHTML}`
  );
  assert.ok(
    !subBar.innerHTML.includes('Первая'),
    `Cue 0 must have handed off before cue 1 onset at 2020ms, got: ${subBar.innerHTML}`
  );

  // At cue 1 fade-in start (1980ms = startMs - 40), cue 1 fades in from 0 instead of popping in at full opacity
  timeline.seek(1.98);
  assert.ok(subBar.innerHTML.includes('Вторая'), 'Cue 1 must start fade-in at startMs - 40');
  assert.equal(subBar.style.opacity, '0.000');

  // At final cue tail (3050ms > lastWord.e + 80 = 2980ms, still before endMs + 140 = 3140ms):
  // spoken words must remain .spoken instead of flashing back to dim unspoken grey
  timeline.seek(3.05);
  assert.ok(subBar.innerHTML.includes('Вторая'), 'Final cue must remain visible during fade-out tail');
  assert.match(subBar.innerHTML, /<span class="cinema-sub-word spoken">Вторая<\/span>/);
  assert.match(subBar.innerHTML, /<span class="cinema-sub-word spoken">реплика<\/span>/);
});

test('AUD-829: chapter lookup aligns filtered chapter subsets via musicAct and survives empty/undefined chapters & scenes', () => {
  // 1. Filtered subset: chapters 1 & 2 only (compact array [ch02, ch03])
  const subsetHtml = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 10,
      chapters: [
        { id: 'ch02', title: 'Ch2', accent: '#112233', accentAlt: '#223344', musicAct: 1 },
        { id: 'ch03', title: 'Ch3', accent: '#aa00bb', accentAlt: '#bb11cc', musicAct: 2 },
      ],
      scenes: [
        {
          id: 's_ch2', chapterIndex: 1, title: 'S2', stageMode: 'ide_cockpit',
          initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 5, durationSec: 5,
        },
        {
          id: 's_ch3', chapterIndex: 2, title: 'S3', stageMode: 'ide_cockpit',
          initialFrameKey: 'cockpit_auto_ws', startSec: 5, endSec: 10, durationSec: 5,
        },
      ],
    },
    subtitles: [],
    manifest: { rects: {}, states: {}, clips: {}, codeExcerpts: {} },
  });

  const subsetRt = createShowcaseHtmlRuntime(subsetHtml);
  const root = subsetRt.getEl('root');

  subsetRt.timeline.seek(1.0);
  assert.equal(root.style['--accent'], '#112233', 'Chapter 1 scene must resolve ch02 accent');
  assert.equal(root.style['--accent-hi'], '#223344');

  subsetRt.timeline.seek(6.0);
  assert.equal(root.style['--accent'], '#aa00bb', 'Chapter 2 scene must resolve ch03 accent');
  assert.equal(root.style['--accent-hi'], '#bb11cc');

  // 2. Undefined chapters must not throw inside safeInlineJson or applyTime(0)
  const undefChaptersHtml = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 5,
      chapters: undefined,
      scenes: [{
        id: 's1', chapterIndex: 0, title: 'S1', stageMode: 'ide_cockpit',
        initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 5, durationSec: 5,
      }],
    },
    subtitles: [],
    manifest: { rects: {}, states: {}, clips: {}, codeExcerpts: {} },
  });
  const emptyChRt = createShowcaseHtmlRuntime(undefChaptersHtml);
  assert.equal(emptyChRt.getEl('root').style['--accent'], '#14b8a6');

  // 3. Empty scenes array must not throw inside applyTime(0)
  const emptyScenesHtml = buildShowcaseHtml({
    timeline: { totalDurationSec: 0, chapters: [], scenes: [] },
    subtitles: [],
    manifest: { rects: {}, states: {}, clips: {}, codeExcerpts: {} },
  });
  const emptyScenesRt = createShowcaseHtmlRuntime(emptyScenesHtml);
  assert.doesNotThrow(() => emptyScenesRt.timeline.seek(0));
});

test('AUD-827: syncActiveVideosReady does not stall 3.5s on errored/404 video clips and falls back cleanly', async () => {
  const html = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 10,
      chapters: [{ id: 'ch01', title: 'Ch1', accent: '#14b8a6', musicAct: 0 }],
      scenes: [{
        id: 's_err', chapterIndex: 0, title: 'ErrClip', stageMode: 'hero_cockpit',
        initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 10, durationSec: 10,
        viewSwitches: [
          { atP: 0.0, stageMode: 'hero_cockpit', frameKey: 'cockpit_auto_ws', liveClipKey: 'clip_missing', clipStartSec: 0 },
        ],
      }],
    },
    subtitles: [],
    manifest: {
      rects: {},
      states: { cockpit_auto_ws: 'states/cockpit_auto_ws.png' },
      clips: { clip_missing: { path: 'clips/missing-404.mp4', durationSec: 6.0 } },
      codeExcerpts: {},
    },
  });

  // Case 1: Error fires during frame 0 wait, then frame 1..2 reuse the same errored video element
  const rt = createShowcaseHtmlRuntime(html, { search: '?capture=1' });
  const vid = rt.getEl('heroCockpitVideo');
  assert.equal(vid.readyState, 0);

  const t0 = Date.now();
  const p0 = rt.window.__seekAsync(0.5);
  await new Promise((r) => setTimeout(r, 10));
  vid.error = { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
  vid.dispatch('error');
  await p0;
  const elapsed0 = Date.now() - t0;

  assert.ok(elapsed0 < 1000, `Frame 0 errored clip must finish promptly, took ${elapsed0}ms`);
  assert.equal(vid.classList.contains('active'), false, 'Errored video clip must remove .active to reveal PNG fallback');

  // Frame 1: vid.error is already set and data-clip-src matches -> must NOT wait 3500ms
  const t1 = Date.now();
  await rt.window.__seekAsync(1.0);
  const elapsed1 = Date.now() - t1;

  assert.ok(elapsed1 < 1000, `Subsequent frame with pre-existing vid.error must not stall 3.5s, took ${elapsed1}ms`);
  assert.equal(vid.classList.contains('active'), false, 'Subsequent frame with errored video must stay inactive');
});

// ============================================================================
// scripts/benchmark-token-roi.mjs: AUD-865, AUD-866, AUD-867, AUD-868
// ============================================================================

test('AUD-865: collectTranscriptMetrics respects TUNNEL_TEST_ISOLATE_INSTALLED=1 and does not leak host brain transcripts', () => {
  const fakeHome = makeTempDir('amr-aud865-home-');
  const logDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'host-session-1', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    JSON.stringify({ input_tokens: 500, cache_read_tokens: 250, output_tokens: 100, tool_calls: [{ name: 'ram_search' }] }) + '\n',
    'utf8'
  );

  const scriptPath = path.join(REPO_ROOT, 'scripts', 'benchmark-token-roi.mjs');

  const isolatedRes = spawnSync(process.execPath, [scriptPath, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      TUNNEL_TEST_ISOLATE_INSTALLED: '1',
    },
  });
  assert.equal(isolatedRes.status, 0, `Isolated CLI run failed: ${isolatedRes.stderr}`);
  const isolatedReport = JSON.parse(isolatedRes.stdout);
  assert.equal(isolatedReport.liveSessions.sessionsScanned, 0, 'TUNNEL_TEST_ISOLATE_INSTALLED=1 must not scan host ~/.gemini/*/brain');
  assert.equal(isolatedReport.liveSessions.totalInputTokens, 0);

  const nonIsolatedRes = spawnSync(process.execPath, [scriptPath, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      TUNNEL_TEST_ISOLATE_INSTALLED: '0',
    },
  });
  assert.equal(nonIsolatedRes.status, 0, `Non-isolated CLI run failed: ${nonIsolatedRes.stderr}`);
  const nonIsolatedReport = JSON.parse(nonIsolatedRes.stdout);
  assert.equal(nonIsolatedReport.liveSessions.sessionsScanned, 1, 'Non-isolated run should still scan brain transcripts');
  assert.equal(nonIsolatedReport.liveSessions.totalInputTokens, 500);
});

test('AUD-866: collectTranscriptMetrics ignores negative finite token sentinels and keeps cacheHitRatePct within [0, 100]', () => {
  const brainDir = makeTempDir('amr-aud866-brain-');
  const logDir = path.join(brainDir, 'sess-neg', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({ input_tokens: -50, cache_read_tokens: 100, output_tokens: -25 }),
      JSON.stringify({ input_tokens: 100, cache_read_tokens: -40, output_tokens: 20 }),
    ].join('\n') + '\n',
    'utf8'
  );

  const report = runTokenRoiBenchmark({ maxSessions: 5, brainDirs: [brainDir], skipGpuTelemetry: true });
  assert.equal(report.liveSessions.sessionsScanned, 1);
  assert.equal(report.liveSessions.totalInputTokens, 100);
  assert.equal(report.liveSessions.totalCacheReadTokens, 100);
  assert.equal(report.liveSessions.totalOutputTokens, 20);
  assert.equal(report.liveSessions.cacheHitRatePct, 50);

  // Single corrupted line with negative input_tokens and positive cache_read_tokens must not exceed 100%
  const brainDir2 = makeTempDir('amr-aud866-brain2-');
  const logDir2 = path.join(brainDir2, 'sess-neg2', '.system_generated', 'logs');
  fs.mkdirSync(logDir2, { recursive: true });
  fs.writeFileSync(
    path.join(logDir2, 'transcript.jsonl'),
    JSON.stringify({ input_tokens: -50, cache_read_tokens: 100, output_tokens: 10 }) + '\n',
    'utf8'
  );
  const report2 = runTokenRoiBenchmark({ maxSessions: 5, brainDirs: [brainDir2], skipGpuTelemetry: true });
  assert.equal(report2.liveSessions.totalInputTokens, 0);
  assert.equal(report2.liveSessions.totalCacheReadTokens, 100);
  assert.ok(report2.liveSessions.cacheHitRatePct >= 0 && report2.liveSessions.cacheHitRatePct <= 100);
  assert.equal(report2.liveSessions.cacheHitRatePct, 100);
});

test('AUD-867: collectTranscriptMetrics uses token boundary matching for ram_/gpu_ tools', () => {
  const brainDir = makeTempDir('amr-aud867-brain-');
  const logDir = path.join(brainDir, 'sess-tools', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    JSON.stringify({
      input_tokens: 100,
      cache_read_tokens: 50,
      output_tokens: 25,
      tool_calls: [
        // Unrelated tools containing ram_ / gpu_ inside larger words (must NOT count)
        { name: 'program_slicer' },
        { name: 'param_get' },
        { name: 'diagram_render' },
        { name: 'telegram_send' },
        { name: 'mygpu_metric' },
        { name: 'call_mcp_tool', args: { ToolName: 'diagram_export' } },
        { name: 'call_mcp_tool', arguments: { ToolName: 'bgpu_info' } },
        // Real RAM / GPU tools (MUST count)
        { name: 'ram_search' },
        { name: 'mcp_antigravity-model-router_ram-memory_ram_slice' },
        { name: 'call_mcp_tool', args: { ToolName: 'ram_stats' } },
        { name: 'gpu_distill' },
        { name: 'mcp_antigravity-model-router_ram-memory_gpu_semantic_search' },
        { name: 'call_mcp_tool', arguments: { ToolName: 'gpu_status' } },
      ],
    }) + '\n',
    'utf8'
  );

  const report = runTokenRoiBenchmark({ maxSessions: 5, brainDirs: [brainDir], skipGpuTelemetry: true });
  assert.equal(report.liveSessions.ramToolCalls, 3, 'Unrelated program_/param_/diagram_/telegram_ tools must not increment ramToolCalls');
  assert.equal(report.liveSessions.gpuToolCalls, 3, 'Unrelated *gpu_ tools must not increment gpuToolCalls');
});

test('AUD-868: benchmark-token-roi CLI handles directory and unwritable --output paths with clean stderr error', () => {
  const tmpDir = makeTempDir('amr-aud868-out-');
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'benchmark-token-roi.mjs');

  // 1. Existing directory target
  const dirRes = spawnSync(process.execPath, [scriptPath, '--json', '--output', tmpDir], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, TUNNEL_TEST_ISOLATE_INSTALLED: '1' },
  });
  assert.equal(dirRes.status, 1);
  assert.match(dirRes.stderr, /Output error:/i);
  assert.doesNotMatch(dirRes.stderr, /EISDIR|at writeFileSync|node:fs/);

  // 2. Path whose parent is an existing regular file (mkdirSync/writeFileSync I/O failure)
  const blockerFile = path.join(tmpDir, 'not-a-dir.txt');
  fs.writeFileSync(blockerFile, 'blocker', 'utf8');
  const badTarget = path.join(blockerFile, 'report.json');
  const ioRes = spawnSync(process.execPath, [scriptPath, '--json', '--output', badTarget], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, TUNNEL_TEST_ISOLATE_INSTALLED: '1' },
  });
  assert.equal(ioRes.status, 1);
  assert.match(ioRes.stderr, /Output error:/i);
  assert.doesNotMatch(ioRes.stderr, /at mkdirSync|at writeFileSync|node:fs/);
});
