import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

import {
  installDdminSignalHandlers,
  minimizeChunksParallel,
} from '../skills/delta-bug-minimizer/scripts/ddmin-runner.mjs';
import {
  PREVIEW_CHANNEL,
  buildVideoPreviewHtml,
  validateEmbedPreviewHtml,
} from '../skills/programmatic-video-studio/scripts/build-video-preview.mjs';
import { synthesizeProceduralWavBuffer } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import {
  compileStoryboardToTargets,
  createSampleStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import { encodePngRgba } from '../skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs';
import { generateMotionScaffoldHtml } from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  buildRenderFfmpegArgs,
  createRenderFfmpegPipe,
  renderVideoComposition,
} from '../skills/programmatic-video-studio/scripts/render-video.mjs';
import { findHeadlessBrowserExecutable } from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';

registerSuiteLifecycle(test);

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeScript(scriptAbsPath, args = [], opts = {}) {
  return execFileAsync(process.execPath, [scriptAbsPath, ...args], {
    cwd: REPO_ROOT,
    windowsHide: true,
    timeout: opts.timeout || 25_000,
    env: { ...process.env, ...(opts.env || {}) },
  })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }))
    .catch((err) => ({
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message || '',
    }));
}

// ============================================================================
// AUD-851: ddmin-runner signal cleanup & active child tracking
// ============================================================================

test('AUD-851: installDdminSignalHandlers runs cleanup once on SIGINT/SIGTERM with 130/143 exit codes and uninstalls cleanly', async () => {
  // SIGINT -> exit 130, re-entrant SIGTERM ignored
  const proc1 = new EventEmitter();
  let cleanupCalls1 = 0;
  const exits1 = [];
  const uninstall1 = installDdminSignalHandlers({
    targetProcess: proc1,
    onCleanup: () => { cleanupCalls1 += 1; },
    exitFn: (code) => exits1.push(code),
  });
  proc1.emit('SIGINT');
  proc1.emit('SIGTERM');
  assert.equal(cleanupCalls1, 1);
  assert.deepEqual(exits1, [130]);
  uninstall1();
  assert.equal(proc1.listenerCount('SIGINT'), 0);
  assert.equal(proc1.listenerCount('SIGTERM'), 0);

  // SIGTERM -> exit 143
  const proc2 = new EventEmitter();
  let cleanupCalls2 = 0;
  const exits2 = [];
  const uninstall2 = installDdminSignalHandlers({
    targetProcess: proc2,
    onCleanup: () => { cleanupCalls2 += 1; },
    exitFn: (code) => exits2.push(code),
  });
  proc2.emit('SIGTERM');
  assert.equal(cleanupCalls2, 1);
  assert.deepEqual(exits2, [143]);
  uninstall2();

  // Normal uninstall removes both handlers without firing cleanup
  const proc3 = new EventEmitter();
  let cleanupCalls3 = 0;
  const uninstall3 = installDdminSignalHandlers({
    targetProcess: proc3,
    onCleanup: () => { cleanupCalls3 += 1; },
    exitFn: () => { throw new Error('should not exit'); },
  });
  assert.equal(proc3.listenerCount('SIGINT'), 1);
  assert.equal(proc3.listenerCount('SIGTERM'), 1);
  uninstall3();
  assert.equal(proc3.listenerCount('SIGINT'), 0);
  assert.equal(proc3.listenerCount('SIGTERM'), 0);
  assert.equal(cleanupCalls3, 0);

  // AbortSignal passed to minimizeChunksParallel stops remaining rounds & aborts workers
  const ac = new AbortController();
  let sawAbort = false;
  let calls = 0;
  const items = Array.from({ length: 16 }, (_, i) => `row_${i}`);
  await minimizeChunksParallel(
    items,
    async (_subset, sig) => {
      calls += 1;
      if (calls === 1) ac.abort();
      if (sig?.aborted) sawAbort = true;
      return false;
    },
    { concurrency: 4, skipTelemetry: true, signal: ac.signal }
  );
  assert.equal(sawAbort, true, 'Expected outer AbortSignal to propagate into parallel workers');
  assert.ok(calls < 16, `Expected early abort to prevent full scan, got ${calls} calls`);
});

// ============================================================================
// AUD-850: ddmin-runner infra errors propagate & do not return ok:true unminimized
// ============================================================================

test('AUD-850: minimizeChunksParallel propagates infra errors when propagateErrors=true and runCli fails cleanly on writeFileSync error', async () => {
  // 1) Unit: propagateErrors=true rejects & aborts sibling workers
  let siblingAborted = false;
  const items = Array.from({ length: 16 }, (_, i) => `line_${i}`);
  await assert.rejects(
    minimizeChunksParallel(
      items,
      async (_subset, sig, slot) => {
        if (slot === 0) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        await new Promise((resolve) => {
          if (sig?.aborted) {
            siblingAborted = true;
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 1500);
          sig?.addEventListener('abort', () => {
            siblingAborted = true;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return false;
      },
      { concurrency: 4, skipTelemetry: true, propagateErrors: true }
    ),
    /ENOSPC/
  );
  assert.equal(siblingAborted, true, 'Sibling workers must be aborted when a fatal infra error occurs');

  // 2) E2E CLI: tmpdir becomes unwritable right after emptyFails so parallel writeFileSync fails
  const tmpDir = makeTempDir('amr-aud850-');
  const customTmpDir = path.join(tmpDir, 'ddmin-work-tmp');
  fs.mkdirSync(customTmpDir, { recursive: true });
  try {
    const inputPath = path.join(tmpDir, 'input.txt');
    const oraclePath = path.join(tmpDir, 'oracle.mjs');
    const outPath = path.join(tmpDir, 'result.json');
    const counterPath = path.join(tmpDir, 'count.txt');
    const lines = Array.from({ length: 12 }, (_, i) => (i === 5 ? 'BOOM_LINE' : `ok_${i}`));
    fs.writeFileSync(inputPath, lines.join('\n'), 'utf8');
    fs.writeFileSync(
      oraclePath,
      [
        "import fs from 'node:fs';",
        `const counterPath = ${JSON.stringify(counterPath)};`,
        `const customTmpDir = ${JSON.stringify(customTmpDir)};`,
        'const n = (fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0) + 1;',
        'fs.writeFileSync(counterPath, String(n), "utf8");',
        'const text = fs.readFileSync(process.argv[2], "utf8");',
        // Call 1 (initialFails) fails; Call 2 (emptyFails) removes customTmpDir and replaces it with a file so parallel writeFileSync fails!
        'if (n === 2) { fs.rmSync(customTmpDir, { recursive: true, force: true }); fs.writeFileSync(customTmpDir, "blocked", "utf8"); process.exit(0); }',
        'if (text.includes("BOOM_LINE")) process.exit(1);',
        'process.exit(0);',
      ].join('\n'),
      'utf8'
    );

    const runnerPath = path.join(REPO_ROOT, 'skills', 'delta-bug-minimizer', 'scripts', 'ddmin-runner.mjs');
    const res = await runNodeScript(
      runnerPath,
      ['--input', inputPath, '--cmd', `"${process.execPath}" "${oraclePath}" {FILE}`, '--output', outPath],
      { env: { TMP: customTmpDir, TEMP: customTmpDir, TMPDIR: customTmpDir } }
    );

    assert.notEqual(res.code, 0, 'ddmin-runner CLI must exit non-zero when parallel writeFileSync fails');
    assert.equal(fs.existsSync(outPath), true, 'Output JSON must still be emitted on failure');
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.ok, false, 'Must NOT return ok:true with unminimized input');
    assert.match(String(parsed.error || ''), /ENOENT|ENOTDIR|EACCES|EPERM|EISDIR/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-857: render-video.mjs image2pipe must not use -shortest & must survive non-integer-frame WAV durations
// ============================================================================

test('AUD-857: buildRenderFfmpegArgs omits -shortest on image2pipe and real FFmpeg completes 62 frames @ 30fps with 2.050s WAV without EPIPE', async () => {
  const tmpDir = makeTempDir('amr-aud857-');
  try {
    const wavPath = path.join(tmpDir, 'short-2_050s.wav');
    const outMp4 = path.join(tmpDir, 'out-62f.mp4');
    // 2.05s @ 30fps rounds to 62 frames = 2.066667s, which is LONGER than a 2.050s WAV
    const wavBuf = synthesizeProceduralWavBuffer('riser', { stereo: true, durationSec: 2.05 });
    fs.writeFileSync(wavPath, wavBuf);

    const ffPlan = buildRenderFfmpegArgs({
      fps: 30,
      width: 64,
      height: 64,
      scale: 1.0,
      quality: 'web',
      audioPath: wavPath,
      durationSec: 2.05,
      totalFrames: 62,
      outputMp4: outMp4,
    });

    assert.equal(ffPlan.args.includes('-shortest'), false, 'image2pipe FFmpeg args must never include -shortest');
    const audioInputIdx = ffPlan.args.indexOf(path.resolve(wavPath));
    assert.ok(audioInputIdx >= 3, 'Expected resolved audio path in FFmpeg args');
    assert.equal(ffPlan.args[audioInputIdx - 3], '-t', 'Expected input-level -t before audio -i');
    assert.equal(Number(ffPlan.args[audioInputIdx - 2]).toFixed(4), (62 / 30).toFixed(4));
    assert.ok(ffPlan.args.some((a) => String(a).includes('apad=whole_dur=')), 'Expected audio pad/trim filter to align with exact frame grid');

    // Pipe 62 real PNG frames into real FFmpeg with the 2.050s WAV
    const rgba = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 40;
      rgba[i + 1] = 160;
      rgba[i + 2] = 220;
      rgba[i + 3] = 255;
    }
    const pngFrame = encodePngRgba(64, 64, rgba);

    const ff = spawn('ffmpeg', ffPlan.args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    const ffPipe = createRenderFfmpegPipe(ff, { writeTimeoutMs: 15000, finishTimeoutMs: 30000 });
    try {
      for (let f = 0; f < 62; f++) {
        await ffPipe.writeFrame(pngFrame);
      }
      await ffPipe.finish();
    } catch (err) {
      ffPipe.abort();
      throw err;
    }

    assert.equal(fs.existsSync(outMp4), true, 'Expected MP4 output file to be created');
    assert.ok(fs.statSync(outMp4).size > 1000, 'Expected non-empty valid MP4 output');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-856 & AUD-858: Runtime.evaluate exception handling, multi-timeline seek, BOM/malformed JSON, CLI --json contract
// ============================================================================

test('AUD-858: renderVideoComposition handles malformed JSON, UTF-8 BOM JSON, browser launch errors, and CLI --json always outputs valid JSON', async () => {
  const tmpDir = makeTempDir('amr-aud858-');
  try {
    // 1) Malformed JSON returns structured { ok: false, error: 'invalid_storyboard_json' } instead of throwing
    const brokenJsonPath = path.join(tmpDir, 'broken.json');
    fs.writeFileSync(brokenJsonPath, '{ "meta": [ broken json', 'utf8');
    const brokenRes = await renderVideoComposition({ inputPath: brokenJsonPath, mute: true, browserExe: '' });
    assert.equal(brokenRes.ok, false);
    assert.equal(brokenRes.error, 'invalid_storyboard_json');
    assert.ok(typeof brokenRes.message === 'string' && brokenRes.message.length > 0);
    assert.equal(brokenRes.gate, null);

    // 2) CLI --json on broken.json emits valid JSON on stdout and exits 1 (no raw uncaught stack crash)
    const renderScript = path.join(REPO_ROOT, 'skills', 'programmatic-video-studio', 'scripts', 'render-video.mjs');
    const cliBroken = await runNodeScript(renderScript, [brokenJsonPath, '--json']);
    assert.equal(cliBroken.code, 1);
    const cliParsed = JSON.parse(cliBroken.stdout);
    assert.equal(cliParsed.ok, false);
    assert.equal(cliParsed.error, 'invalid_storyboard_json');

    // 3) UTF-8 BOM JSON parses cleanly without throwing SyntaxError
    const bomJsonPath = path.join(tmpDir, 'bom-storyboard.json');
    const sampleSb = createSampleStoryboard();
    fs.writeFileSync(bomJsonPath, `\uFEFF${JSON.stringify(sampleSb, null, 2)}`, 'utf8');
    const bomRes = await renderVideoComposition({
      inputPath: bomJsonPath,
      format: '16:9',
      mute: true,
      browserExe: '',
    });
    assert.equal(bomRes.ok, false);
    assert.equal(bomRes.error, 'headless_browser_unavailable', `BOM JSON must parse cleanly and reach browser check, got: ${JSON.stringify(bomRes)}`);
    assert.equal(bomRes.gate?.ok, true);

    // 4) Non-existent browserExe inside captureCdpFramesToFfmpeg returns structured { ok: false, error, message, gate }
    const scaffold = generateMotionScaffoldHtml({ archetype: 'ui-spotlight', format: '16:9', durationSec: 1.0 });
    const htmlPath = path.join(tmpDir, 'scene.html');
    fs.writeFileSync(htmlPath, scaffold.html, 'utf8');
    const missingExe = path.join(tmpDir, 'nonexistent-chromium-binary.exe');
    const spawnFailRes = await renderVideoComposition({
      inputPath: htmlPath,
      format: '16:9',
      mute: true,
      force: true,
      browserExe: missingExe,
    });
    assert.equal(spawnFailRes.ok, false);
    assert.ok(typeof spawnFailRes.error === 'string' && spawnFailRes.error.length > 0);
    assert.ok(typeof spawnFailRes.message === 'string' && spawnFailRes.message.length > 0);
    assert.ok(spawnFailRes.gate && typeof spawnFailRes.gate === 'object');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-856: captureCdpFramesToFfmpeg checks Runtime.evaluate exceptionDetails and seeks all window.__timelines', async () => {
  const renderSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'programmatic-video-studio', 'scripts', 'render-video.mjs'),
    'utf8'
  );
  // Structural verification of multi-timeline loop and exceptionDetails check
  assert.match(renderSrc, /for\s*\(\s*const\s+tl\s+of\s+tls\s*\)/, 'Fallback branch must iterate all timelines in window.__timelines');
  assert.match(renderSrc, /if\s*\(\s*evalRes\?\.exceptionDetails\s*\)/, 'Must inspect Runtime.evaluate exceptionDetails');

  // Real headless browser E2E test when Chromium/Edge is installed
  const browserExe = findHeadlessBrowserExecutable();
  if (!browserExe) return;

  const tmpDir = makeTempDir('amr-aud856-');
  try {
    // 1) Throwing window.__seekAsync must fail renderVideoComposition with runtime_seek_exception_at_frame_*
    const throwingHtmlPath = path.join(tmpDir, 'throw-seek.html');
    const outMp4Fail = path.join(tmpDir, 'fail.mp4');
    fs.writeFileSync(
      throwingHtmlPath,
      `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>body{margin:0;width:320px;height:180px;background:#111;color:#fff;}</style></head>
<body>
  <div id="root" data-composition-id="throw-test" data-duration="0.2" data-width="320" data-height="180">
    <h1 id="hero-title">Hello</h1>
  </div>
  <script>
    window.__timelines = { main: { duration: () => 0.2, seek() {} } };
    window.__seekAsync = async (t) => {
      if (t >= 0.03) throw new Error('deliberate_seek_boom');
    };
  </script>
</body>
</html>`,
      'utf8'
    );

    const failRes = await renderVideoComposition({
      inputPath: throwingHtmlPath,
      outputMp4: outMp4Fail,
      format: '16:9',
      fps: 30,
      scale: 0.25,
      pilotSec: 0.2,
      mute: true,
      force: true,
      saveKeyframes: false,
      browserExe,
    });
    assert.equal(failRes.ok, false, `Expected throwing __seekAsync to fail render, got: ${JSON.stringify(failRes)}`);
    assert.match(String(failRes.error || ''), /runtime_seek_exception_at_frame_/);
    assert.match(String(failRes.message || ''), /deliberate_seek_boom/);

    // 2) Secondary timeline without __seekAsync must also be seeked (test via DOM mutation on secondary timeline)
    const dualTlHtmlPath = path.join(tmpDir, 'dual-timelines.html');
    const outMp4Ok = path.join(tmpDir, 'ok-dual.mp4');
    fs.writeFileSync(
      dualTlHtmlPath,
      `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>body{margin:0;width:320px;height:180px;background:#111;color:#fff;}</style></head>
<body>
  <div id="root" data-composition-id="dual-tl" data-duration="0.1" data-width="320" data-height="180">
    <h1 id="hero-title">Dual</h1>
  </div>
  <script>
    let secondaryHits = 0;
    window.__timelines = {
      primary: { duration: () => 0.1, seek() {} },
      secondary: {
        duration: () => 0.1,
        seek(t) {
          secondaryHits += 1;
          if (t > 0.02) throw new Error('secondary_timeline_was_seeked');
        },
      },
    };
  </script>
</body>
</html>`,
      'utf8'
    );

    const dualRes = await renderVideoComposition({
      inputPath: dualTlHtmlPath,
      outputMp4: outMp4Ok,
      format: '16:9',
      fps: 30,
      scale: 0.25,
      pilotSec: 0.1,
      mute: true,
      force: true,
      saveKeyframes: false,
      browserExe,
    });
    assert.equal(dualRes.ok, false);
    assert.match(String(dualRes.message || ''), /secondary_timeline_was_seeked/, 'Secondary timeline seek() must be invoked');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-880: build-video-preview.mjs aspect switch preserves playback position & avoids duplicate load listeners
// ============================================================================

function createPreviewControllerHarness(previewHtml) {
  const modelMatch = previewHtml.match(/<script id="pvs-preview-model" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(modelMatch, 'Expected embedded preview model JSON');
  const scriptMatches = [...previewHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 1, 'Expected inline controller script');
  const controllerScript = scriptMatches[scriptMatches.length - 1][1];

  const makeEmitterElement = (attrs = {}) => {
    const listeners = new Map();
    return {
      style: {},
      textContent: '',
      className: '',
      value: '0',
      max: '6',
      clientWidth: 640,
      clientHeight: 360,
      attrs: { ...attrs },
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getBoundingClientRect() { return { width: 640, height: 360 }; },
      getContext() { return null; },
      addEventListener(type, fn, opts) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        listeners.set(type, list.filter((e) => e.fn !== fn));
      },
      listenerCount(type) {
        return (listeners.get(type) || []).length;
      },
      dispatch(type, event = {}) {
        const list = [...(listeners.get(type) || [])];
        for (const entry of list) {
          if (entry.once) this.removeEventListener(type, entry.fn);
          entry.fn(event);
        }
      },
    };
  };

  const postedMessages = [];
  const frameEl = makeEmitterElement();
  frameEl.contentWindow = {
    postMessage(msg) {
      postedMessages.push(msg);
    },
  };
  let currentSrcdoc = '';
  let srcdocSetCount = 0;
  Object.defineProperty(frameEl, 'srcdoc', {
    get() { return currentSrcdoc; },
    set(val) {
      currentSrcdoc = String(val);
      srcdocSetCount += 1;
    },
  });

  const modelEl = makeEmitterElement();
  modelEl.textContent = modelMatch[1];
  const viewportEl = makeEmitterElement();
  const stageBoxEl = makeEmitterElement();
  const overlayEl = makeEmitterElement();
  const playBtn = makeEmitterElement();
  const masksBtn = makeEmitterElement();
  const scrubberEl = makeEmitterElement();
  const timeReadoutEl = makeEmitterElement();
  const badgeEl = makeEmitterElement();
  const speedBtns = [
    makeEmitterElement({ 'data-speed': '0.5' }),
    makeEmitterElement({ 'data-speed': '1' }),
    makeEmitterElement({ 'data-speed': '2' }),
  ];
  const aspectBtns = [
    makeEmitterElement({ 'data-aspect': '16:9' }),
    makeEmitterElement({ 'data-aspect': '9:16' }),
  ];

  const byId = {
    'pvs-preview-model': modelEl,
    'stage-viewport': viewportEl,
    'stage-box': stageBoxEl,
    'stage-frame': frameEl,
    'safezone-overlay': overlayEl,
    'btn-play': playBtn,
    'btn-masks': masksBtn,
    'timeline-scrubber': scrubberEl,
    'time-readout': timeReadoutEl,
    'aspect-badge': badgeEl,
  };

  const windowListeners = new Map();
  const winObj = {
    devicePixelRatio: 1,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchMessage(data) {
      for (const fn of [...(windowListeners.get('message') || [])]) {
        fn({ data });
      }
    },
  };

  const docObj = {
    documentElement: { classList: { contains: () => false } },
    getElementById(id) { return byId[id] || null; },
    querySelectorAll(sel) {
      if (sel === '.speed-btn') return speedBtns;
      if (sel === '.aspect-btn') return aspectBtns;
      return [];
    },
  };

  vm.runInNewContext(controllerScript, {
    window: winObj,
    document: docObj,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    Number,
    String,
    Math,
    JSON,
    Set,
    Boolean,
  });

  return {
    winObj,
    frameEl,
    scrubberEl,
    timeReadoutEl,
    playBtn,
    aspect16x9Btn: aspectBtns[0],
    aspect9x16Btn: aspectBtns[1],
    postedMessages,
    getSrcdocSetCount: () => srcdocSetCount,
  };
}

test('AUD-880: aspect-ratio switch preserves playback time across DOMContentLoaded STATE(0) race and avoids duplicate load listeners', () => {
  const compiled = compileStoryboardToTargets(createSampleStoryboard('viral-shorts'), { formats: ['16:9', '9:16'] });
  // Give 9:16 a shorter duration than 16:9 to also catch stale spec.durationSec on rapid toggles
  compiled.targets['16:9'].durationSec = 8.0;
  compiled.targets['9:16'].durationSec = 5.0;

  const preview = buildVideoPreviewHtml(compiled, { title: 'Dual Aspect Race Check', initialAspect: '16:9' });
  assert.equal(preview.ok, true);
  assert.equal(validateEmbedPreviewHtml(preview.html).ok, true);

  const h = createPreviewControllerHarness(preview.html);

  // Scenario 1: Scrub to 3.5s, play, switch to 9:16, receive DOMContentLoaded STATE(0) BEFORE iframe load
  h.scrubberEl.value = '3.5';
  h.scrubberEl.dispatch('input');
  h.playBtn.dispatch('click');
  h.postedMessages.length = 0;

  h.aspect9x16Btn.dispatch('click');
  assert.equal(h.getSrcdocSetCount(), 1);
  // Simulate child iframe DOMContentLoaded firing applySeek(0) -> STATE(0) before parent load event
  h.winObj.dispatchMessage({ channel: PREVIEW_CHANNEL, type: 'STATE', timeSec: 0, durationSec: 5.0, playing: false });
  // Now iframe finishes loading
  h.frameEl.dispatch('load');

  const seekMsgs1 = h.postedMessages.filter((m) => m.type === 'SEEK');
  assert.equal(seekMsgs1.length, 1, 'Expected exactly one SEEK after aspect load');
  assert.equal(seekMsgs1[0].timeSec, 3.5, 'Aspect switch must preserve 3.5s instead of resetting to 0s');
  assert.equal(h.postedMessages.some((m) => m.type === 'PLAY'), true, 'Playing state must resume after aspect switch');

  // Scenario 2: At t=6.2s on 16:9, rapidly toggle 9:16 (dur=5.0s) -> 16:9 (dur=8.0s) BEFORE first load completes
  h.aspect16x9Btn.dispatch('click');
  h.frameEl.dispatch('load');
  h.scrubberEl.value = '6.2';
  h.scrubberEl.dispatch('input');
  h.postedMessages.length = 0;

  h.aspect9x16Btn.dispatch('click');
  h.aspect16x9Btn.dispatch('click');
  assert.equal(h.frameEl.listenerCount('load'), 1, 'Rapid aspect toggles must not leak duplicate load listeners');

  // Simulate DOMContentLoaded STATE(0) and single load completion for 16:9
  h.winObj.dispatchMessage({ channel: PREVIEW_CHANNEL, type: 'STATE', timeSec: 0, durationSec: 8.0, playing: false });
  h.frameEl.dispatch('load');

  const seekMsgs2 = h.postedMessages.filter((m) => m.type === 'SEEK');
  assert.equal(seekMsgs2.length, 1, 'Rapid 9:16 -> 16:9 toggle must emit only ONE SEEK on final load');
  assert.equal(seekMsgs2[0].timeSec, 6.2, 'Final 16:9 load must seek to 6.2s without stale 5.0s clamp from superseded 9:16 click');
});
