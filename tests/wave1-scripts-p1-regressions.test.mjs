/**
 * @file wave1-scripts-p1-regressions.test.mjs
 * @description Focused regression tests for wave-01-scripts P1 findings:
 *   - AUD-870: atempo deadband synchronization & afade cutoff in render-shorts-ru.mjs
 *   - AUD-869: buildShortsHtml() multi-scene linting compliance in render-shorts-ru.mjs
 *   - AUD-873: RFC 9110 suffix/empty HTTP Range parsing in render-showcase-8m-ru.mjs
 *   - AUD-874: SIGINT/SIGTERM cleanup of worker handles, server, staging MP4s & tmpDir
 */

import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  alignShortsTimeline,
  buildAtempoFilters,
  buildMasterAudioWav,
  buildShortsHtml,
  buildSubtitleTimeline,
} from '../scripts/render-shorts-ru.mjs';
import {
  installRenderSignalHandlers,
  runChapterWorkerPool,
  startStaticServer,
} from '../scripts/render-showcase-8m-ru.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { decodeMonoWavSamples } from '../scripts/lib/media-runtime.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {}
}

function httpGetWithHeaders(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method: 'GET', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buf,
            body: buf.toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function createToneMonoWav(durationSec, sampleRate = 48000, freqHz = 440) {
  const numSamples = Math.round(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.45;
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

function productOfAtempoFilters(filters) {
  return filters.reduce((acc, f) => acc * Number(f.replace(/^atempo=/, '')), 1.0);
}

// ============================================================================
// AUD-870: atempo deadband (1.0 < tempoRatio <= 1.015) & afade sync
// ============================================================================

test('AUD-870: buildAtempoFilters and alignShortsTimeline stay synchronized in (1.0, 1.015] without speech cutoff', () => {
  // Single-take 19.885s trimmed speech vs 19.64s maxWindow -> raw ratio ~1.01247
  const makeSingleTake = (trimStartMs, trimEndMs) => {
    const span = trimEndMs - trimStartMs;
    const segLen = span / 5;
    return Array.from({ length: 5 }, (_, i) => ({
      singleTake: true,
      audioPath: 'mock-mono.wav',
      engine: 'gemini',
      monologueSpeechStartMs: trimStartMs + 45,
      monologueSpeechEndMs: trimEndMs - 140,
      monologueDurationSec: (trimEndMs + 200) / 1000,
      speechStartMs: trimStartMs + 45 + i * segLen,
      speechEndMs: trimStartMs + 45 + (i + 1) * segLen - 40,
      words: [{ text: `w${i}`, offsetMs: trimStartMs + 45 + i * segLen, durationMs: 220 }],
    }));
  };

  // monoTrimStartSec = 0.055, monoTrimEndSec = 19.940 -> rawSpeechSum = 19.885s
  const singleRes = alignShortsTimeline(makeSingleTake(55, 19940), undefined, 20.0);
  assert.ok(singleRes.rawSpeechSum > 19.88 && singleRes.rawSpeechSum < 19.89);
  assert.ok(singleRes.tempoRatio > 1.01 && singleRes.tempoRatio < 1.015);

  const singleFilters = buildAtempoFilters(singleRes.tempoRatio);
  assert.ok(singleFilters.length > 0, 'Ratio ~1.0125 must emit an atempo filter instead of falling into deadband');
  assert.ok(
    Math.abs(productOfAtempoFilters(singleFilters) - singleRes.tempoRatio) < 1e-6,
    `Applied filter product (${productOfAtempoFilters(singleFilters)}) must match tempoRatio (${singleRes.tempoRatio})`
  );

  // Multi-segment mode in (1.0, 1.015] deadband
  const multiTts = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i + 1}`,
    engine: 'edge',
    audioPath: `seg-${i + 1}.wav`,
    durationSec: 4.5,
    speechStartMs: 100,
    speechEndMs: 3810, // trimmedDur = 3.855s -> 5 * 3.855 = 19.275s vs targetSpeechWindow 19.08s -> ratio ~1.0102
    words: [{ text: `seg${i}`, offsetMs: 100, durationMs: 250 }],
  }));
  const multiRes = alignShortsTimeline(multiTts, undefined, 20.0);
  assert.ok(multiRes.tempoRatio > 1.005 && multiRes.tempoRatio < 1.015);
  const multiFilters = buildAtempoFilters(multiRes.tempoRatio);
  assert.ok(multiFilters.length > 0, 'Multi-segment ratio ~1.0102 must emit an atempo filter');
  assert.ok(Math.abs(productOfAtempoFilters(multiFilters) - multiRes.tempoRatio) < 1e-6);

  // Boundary idempotency: buildAtempoFilters(productOfAtempoFilters(buildAtempoFilters(r))) must match exactly
  for (const probeRatio of [1.0, 1.00044, 1.00049, 1.0005, 1.00051, 1.00055, 0.99945, 0.99949, 0.9995, 0.99956, 1.0125, 2.00099, 0.49999]) {
    const firstPass = buildAtempoFilters(probeRatio);
    const effective = productOfAtempoFilters(firstPass);
    const secondPass = buildAtempoFilters(effective);
    assert.deepEqual(
      secondPass,
      firstPass,
      `buildAtempoFilters must be strictly idempotent at boundary ratio ${probeRatio} (effective=${effective})`
    );
  }

  // Verify actual FFmpeg single-take audio output has un-muted speech tail right up to ~19.58s
  const tmpDir = mkTempDir('amr-aud870-');
  try {
    const srcWavPath = path.join(tmpDir, 'mono-src.wav');
    fs.writeFileSync(srcWavPath, createToneMonoWav(20.2, 48000, 440));
    const liveSingle = makeSingleTake(55, 19940).map((s) => ({ ...s, audioPath: srcWavPath }));
    const aligned = alignShortsTimeline(liveSingle, undefined, 20.0);
    const outWavPath = path.join(tmpDir, 'master.wav');
    buildMasterAudioWav({
      alignedSegments: aligned.alignedSegments,
      chapters: aligned.chapters,
      sfxCues: [],
      lyriaResult: null,
      tmpDir,
      outWavPath,
    });

    const monoClean = decodeMonoWavSamples(fs.readFileSync(path.join(tmpDir, 'monologue-48k.wav')));
    const cleanDurSec = monoClean.length / 48000;
    const expectedDurSec = (aligned.alignedSegments[0].monologueTrimEndSec - aligned.alignedSegments[0].monologueTrimStartSec) / aligned.tempoRatio;
    assert.ok(
      Math.abs(cleanDurSec - expectedDurSec) < 0.08,
      `Stretched monologue duration (${cleanDurSec.toFixed(3)}s) must match expected (${expectedDurSec.toFixed(3)}s)`
    );

    // Check energy in the final 200ms window before the 40ms fade-out (e.g. [expectedDurSec - 0.25, expectedDurSec - 0.06])
    const startIdx = Math.floor((expectedDurSec - 0.25) * 48000);
    const endIdx = Math.min(monoClean.length, Math.floor((expectedDurSec - 0.06) * 48000));
    let peak = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const a = Math.abs(monoClean[i]);
      if (a > peak) peak = a;
    }
    assert.ok(peak > 0.05, `Final 200ms before fade-out must preserve audio energy (got peak=${peak.toFixed(4)})`);
  } finally {
    rmTempDir(tmpDir);
  }
});

// ============================================================================
// AUD-869: buildShortsHtml() passes lintVideoCompositionContent()
// ============================================================================

test('AUD-869: buildShortsHtml() marks each of 5 scenes with scene-view & data-scene and passes lintVideoCompositionContent()', () => {
  const chapters = [
    { id: 's1', start: 0, end: 3.1 },
    { id: 's2', start: 3.1, end: 6.8 },
    { id: 's3', start: 6.8, end: 11.8 },
    { id: 's4', start: 11.8, end: 16.7 },
    { id: 's5', start: 16.7, end: 20.0 },
  ];
  const subtitles = buildSubtitleTimeline([
    {
      id: 's1',
      startSec: 0.12,
      durationSec: 2.8,
      words: [{ text: 'Сливаешь', offsetMs: 0, durationMs: 400 }],
      displayGroups: [{ ttsCount: 1, words: ['Сливаешь', 'квоту?'] }],
    },
  ]);
  const clips = {
    cockpit: { frameCount: 90, milestones: {} },
    map: { frameCount: 120, milestones: {}, filesMeta: { fileNodes: 188, fileEdges: 419 } },
  };

  const html = buildShortsHtml({ version: '4.12.2', chapters, subtitles, clips });

  for (let i = 0; i < 5; i++) {
    assert.match(
      html,
      new RegExp(`<section\\s+class="scene\\s+scene-view"\\s+id="scene${i}"\\s+data-scene="${i}"`),
      `Scene ${i} must carry scene-view class and data-scene="${i}"`
    );
  }

  const lintRes = lintVideoCompositionContent(html, 'docs/demo/shorts-ru.html');
  assert.equal(lintRes.ok, true, `Expected lintVideoCompositionContent ok=true, got errors: ${JSON.stringify(lintRes.errors)}`);
  assert.equal(lintRes.errors.length, 0);

  const strictRes = lintVideoCompositionContent(html, 'docs/demo/shorts-ru.html', { strict: true });
  assert.equal(
    strictRes.errors.some((e) => e.ruleId === 'scene-text-overload'),
    false,
    `Strict lint must not report scene-text-overload, got: ${JSON.stringify(strictRes.errors)}`
  );
});

// ============================================================================
// AUD-873: RFC 9110 suffix (bytes=-N) & empty (bytes=- / bytes=-0) Range headers
// ============================================================================

test('AUD-873: render-showcase-8m-ru startStaticServer handles suffix (bytes=-N) and rejects empty/zero Range headers with 416', async () => {
  const tmpDocs = mkTempDir('amr-aud873-docs-');
  const tmpFrames = mkTempDir('amr-aud873-frames-');
  let srv = null;
  try {
    fs.mkdirSync(path.join(tmpDocs, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(tmpDocs, 'demo', 'showcase-8m-ru.html'), '<p>ok</p>', 'utf8');

    // 1000-byte payload where prefix ('A'x500) and suffix ('Z'x500) are unmistakably distinct
    const payload = 'A'.repeat(500) + 'Z'.repeat(500);
    fs.writeFileSync(path.join(tmpFrames, 'clip.mp4'), payload, 'utf8');
    fs.writeFileSync(path.join(tmpFrames, 'empty.mp4'), '', 'utf8');

    srv = await startStaticServer(tmpDocs, tmpFrames);

    // 1) Suffix range bytes=-500 -> LAST 500 bytes ('Z'x500)
    const suffixRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/clip.mp4', { Range: 'bytes=-500' });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers['content-range'], 'bytes 500-999/1000');
    assert.equal(suffixRes.headers['content-length'], '500');
    assert.equal(suffixRes.body, 'Z'.repeat(500));

    // 2) Suffix larger than total file size -> entire file [0..999]
    const oversuffixRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/clip.mp4', { Range: 'bytes=-5000' });
    assert.equal(oversuffixRes.status, 206);
    assert.equal(oversuffixRes.headers['content-range'], 'bytes 0-999/1000');
    assert.equal(oversuffixRes.headers['content-length'], '1000');
    assert.equal(oversuffixRes.body, payload);

    // 3) Empty range bytes=- -> 416
    const emptyRangeRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/clip.mp4', { Range: 'bytes=-' });
    assert.equal(emptyRangeRes.status, 416);
    assert.equal(emptyRangeRes.headers['content-range'], 'bytes */1000');

    // 4) Zero-length suffix bytes=-0 -> 416
    const zeroSuffixRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/clip.mp4', { Range: 'bytes=-0' });
    assert.equal(zeroSuffixRes.status, 416);
    assert.equal(zeroSuffixRes.headers['content-range'], 'bytes */1000');

    // 5) Standard start-end and open-ended ranges remain compliant
    const prefixRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/clip.mp4', { Range: 'bytes=0-9' });
    assert.equal(prefixRes.status, 206);
    assert.equal(prefixRes.headers['content-range'], 'bytes 0-9/1000');
    assert.equal(prefixRes.body, 'A'.repeat(10));

    const openEndRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/clip.mp4', { Range: 'bytes=990-' });
    assert.equal(openEndRes.status, 206);
    assert.equal(openEndRes.headers['content-range'], 'bytes 990-999/1000');
    assert.equal(openEndRes.body, 'Z'.repeat(10));

    // 6) Inverted range and suffix range on 0-byte file -> 416
    const invertedRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/clip.mp4', { Range: 'bytes=600-400' });
    assert.equal(invertedRes.status, 416);

    const emptyFileRes = await httpGetWithHeaders(srv.port, '/showcase-8m-frames/empty.mp4', { Range: 'bytes=-10' });
    assert.equal(emptyFileRes.status, 416);
    assert.equal(emptyFileRes.headers['content-range'], 'bytes */0');
  } finally {
    try { srv?.server?.close?.(); } catch {}
    try { srv?.server?.closeAllConnections?.(); } catch {}
    rmTempDir(tmpDocs);
    rmTempDir(tmpFrames);
  }
});

// ============================================================================
// AUD-874: SIGINT/SIGTERM cleanup of worker handles, server, staging & tmpDir
// ============================================================================

test('AUD-874: SIGINT/SIGTERM handler aborts active worker pool handles, closes server, and removes staging MP4s & tmpDir', async () => {
  const tmpDir = mkTempDir('amr-aud874-tmp-');
  const tmpDocs = mkTempDir('amr-aud874-docs-');
  const tmpFrames = mkTempDir('amr-aud874-frames-');
  const stagingPath = path.join(tmpFrames, 'ch01.mp4.tmp-12345-abcd.mp4');
  let srv = null;

  try {
    fs.mkdirSync(path.join(tmpDocs, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(tmpDocs, 'demo', 'showcase-8m-ru.html'), '<p>ok</p>', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'master-mix-raw.wav'), 'wav-stub', 'utf8');
    fs.writeFileSync(stagingPath, 'partial-mp4', 'utf8');

    srv = await startStaticServer(tmpDocs, tmpFrames);
    const mockProc = new EventEmitter();
    const abortController = new AbortController();
    const activeStagingFiles = new Set([stagingPath]);
    const exitCodes = [];

    const guard = installRenderSignalHandlers({
      targetProcess: mockProc,
      abortController,
      getStaticServer: () => srv,
      tmpDir,
      stagingFiles: activeStagingFiles,
      exitFn: (code) => exitCodes.push(code),
    });

    assert.equal(mockProc.listenerCount('SIGINT'), 1);
    assert.equal(mockProc.listenerCount('SIGTERM'), 1);

    const closedHandles = [];
    const abortedHandles = [];
    let workersReady = 0;
    let resolveBothReady;
    const bothReady = new Promise((r) => { resolveBothReady = r; });

    const poolPromise = runChapterWorkerPool([{ id: 'ch1' }, { id: 'ch2' }], {
      concurrency: 2,
      signal: abortController.signal,
      renderJob: async (job, _wId, ctx) => {
        let releaseJob;
        const jobWait = new Promise((r) => { releaseJob = r; });
        const fakeCdp = {
          close() {
            closedHandles.push(job.id);
            releaseJob();
          },
        };
        const fakeFf = {
          abort() {
            abortedHandles.push(job.id);
            releaseJob();
          },
        };
        ctx.registerHandle(fakeCdp);
        ctx.registerHandle(fakeFf);
        workersReady += 1;
        if (workersReady === 2) resolveBothReady();
        await jobWait;
        if (ctx.isAborted()) throw new Error(`Aborted ${job.id}`);
      },
    });

    await bothReady;

    // Emit 0-arg SIGINT (and a duplicate SIGTERM) to verify both exit code 130 mapping and idempotency
    mockProc.emit('SIGINT');
    mockProc.emit('SIGTERM');

    await assert.rejects(poolPromise, /Interrupted by SIGINT/);
    assert.equal(abortController.signal.aborted, true);
    assert.deepEqual(closedHandles.sort(), ['ch1', 'ch2']);
    assert.deepEqual(abortedHandles.sort(), ['ch1', 'ch2']);
    assert.equal(srv.server.listening, false, 'Static server must be closed on SIGINT');
    assert.equal(fs.existsSync(stagingPath), false, 'Staging .tmp-*.mp4 file must be removed on SIGINT');
    assert.equal(fs.existsSync(tmpDir), false, 'Temporary render directory must be removed on SIGINT');
    assert.deepEqual(exitCodes, [130], 'SIGINT must invoke exitFn(130) exactly once');

    guard.dispose();
    assert.equal(mockProc.listenerCount('SIGINT'), 0);
    assert.equal(mockProc.listenerCount('SIGTERM'), 0);

    // Verify 0-arg SIGTERM maps to exit code 143
    const termProc = new EventEmitter();
    const termCodes = [];
    const termGuard = installRenderSignalHandlers({
      targetProcess: termProc,
      abortController: new AbortController(),
      exitFn: (code) => termCodes.push(code),
    });
    termProc.emit('SIGTERM');
    assert.deepEqual(termCodes, [143]);
    termGuard.dispose();
    assert.equal(termProc.listenerCount('SIGTERM'), 0);

    // Verify main() wires installRenderSignalHandlers, AbortController signal, activeStagingFiles, Win32 EBUSY rmSync retries, and dispose()
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'render-showcase-8m-ru.mjs'), 'utf8');
    assert.match(src, /installRenderSignalHandlers\(\{/);
    assert.match(src, /signal:\s*abortController\.signal/);
    assert.match(src, /activeStagingFiles/);
    assert.match(src, /fs\.rmSync\(stagingPath,\s*\{\s*force:\s*true,\s*maxRetries:\s*5,\s*retryDelay:\s*120\s*\}\)/);
    assert.match(src, /signalGuard\.dispose\(\)/);
  } finally {
    try { srv?.server?.close?.(); } catch {}
    try { srv?.server?.closeAllConnections?.(); } catch {}
    rmTempDir(tmpDir);
    rmTempDir(tmpDocs);
    rmTempDir(tmpFrames);
  }
});
