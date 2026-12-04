import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFfmpegAlphaMergeArgs,
  buildFfmpegXfadeNormalizeArgs,
  buildMediaRenderHarnessSpec,
  probeMediaRenderTools,
  validateComfyUiVramPlan,
} from '../skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs';
import {
  registerBackgroundGpuController,
  releaseForegroundGpuLease,
} from '../core/gpu/gpu-shared-state.mjs';
import {
  formatCreditsFooterLine,
  normalizeOpenverseResults,
  searchOpenMedia,
} from '../skills/ui-ux-design-system/scripts/fetch-open-media.mjs';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

// ============================================================================
// AUD-681: FFmpeg arg builders enforce finite even dimensions (>= 64)
// ============================================================================
test('AUD-681: buildFfmpegAlphaMergeArgs and buildFfmpegXfadeNormalizeArgs enforce finite even dimensions for yuv420p/yuva420p', () => {
  const alphaOdd = buildFfmpegAlphaMergeArgs({ width: 853, height: 481 });
  const alphaFilter = alphaOdd[alphaOdd.indexOf('-filter_complex') + 1];
  assert.match(alphaFilter, /scale=852:480:/);
  assert.match(alphaFilter, /crop=852:480/);

  const xfadeOdd = buildFfmpegXfadeNormalizeArgs({ inputs: ['a.mp4'], width: 1081, height: 1921 });
  const xfadeFilter = xfadeOdd[xfadeOdd.indexOf('-filter_complex') + 1];
  assert.match(xfadeFilter, /scale=1080:1920:/);
  assert.match(xfadeFilter, /crop=1080:1920/);

  for (const badDim of [Infinity, -Infinity, NaN, 'abc', 0, -100]) {
    const aArgs = buildFfmpegAlphaMergeArgs({ width: badDim, height: badDim, fps: Infinity, crf: Infinity });
    const aFilter = aArgs[aArgs.indexOf('-filter_complex') + 1];
    assert.doesNotMatch(aFilter, /Infinity|NaN/i);
    assert.match(aFilter, /scale=1920:1080:/);
    assert.match(aFilter, /fps=30/);
    assert.equal(aArgs[aArgs.indexOf('-crf') + 1], '18');

    const xArgs = buildFfmpegXfadeNormalizeArgs({ inputs: ['a.mp4'], width: badDim, height: badDim, fps: Infinity });
    const xFilter = xArgs[xArgs.indexOf('-filter_complex') + 1];
    assert.doesNotMatch(xFilter, /Infinity|NaN/i);
    assert.match(xFilter, /scale=1920:1080:/);
    assert.match(xFilter, /fps=30/);
  }

  // Minimum clamp at 64 (even) even for odd small positive values
  const smallOdd = buildFfmpegXfadeNormalizeArgs({ inputs: ['a.mp4'], width: 65, height: 63 });
  const smallFilter = smallOdd[smallOdd.indexOf('-filter_complex') + 1];
  assert.match(smallFilter, /scale=64:64:/);
});

// ============================================================================
// AUD-683: Null/non-plain-object options safety across exported functions
// ============================================================================
test('AUD-683: buildFfmpegXfadeNormalizeArgs, validateComfyUiVramPlan, probeMediaRenderTools, and buildMediaRenderHarnessSpec accept null/non-object options without throwing', () => {
  for (const badOpts of [null, undefined, [], 'bad', 42]) {
    const xfade = buildFfmpegXfadeNormalizeArgs(badOpts);
    assert.ok(Array.isArray(xfade) && xfade.includes('-filter_complex'));

    const vram = validateComfyUiVramPlan(badOpts);
    assert.equal(vram.ok, true);
    assert.equal(vram.exitCode, 0);

    const probe = probeMediaRenderTools(badOpts);
    assert.equal(probe.ok, true);
    assert.equal(probe.exitCode, 0);

    const blenderSpec = buildMediaRenderHarnessSpec('blender', badOpts);
    assert.equal(blenderSpec.ok, true);
    assert.equal(blenderSpec.exitCode, 0);

    const allSpec = buildMediaRenderHarnessSpec('all', badOpts);
    assert.equal(allSpec.ok, true);
    assert.equal(allSpec.exitCode, 0);
  }
});

// ============================================================================
// AUD-679: xfade timeline offsets stay within stream duration on short/invalid clips
// ============================================================================
test('AUD-679: buildFfmpegXfadeNormalizeArgs tracks exact xfade output duration and sanitizes non-positive clip durations', () => {
  // Short middle clip (0.15s) with 0.1s transition:
  // stage 1: offset = 4.0 - 0.1 = 3.9, [vx1] duration = 3.9 + 0.15 = 4.05
  // stage 2: offset = 4.05 - 0.1 = 3.95 (must NOT drift to 4.1 > 4.05)
  const shortMidArgs = buildFfmpegXfadeNormalizeArgs({
    inputs: ['a.mp4', 'b.mp4', 'c.mp4'],
    clipDurationsSec: [4.0, 0.15, 4.0],
    transitionDurationSec: 0.1,
  });
  const shortMidFilter = shortMidArgs[shortMidArgs.indexOf('-filter_complex') + 1];
  assert.match(shortMidFilter, /\[v0\]\[v1\]xfade=transition=fade:duration=0\.1:offset=3\.9\[vx1\]/);
  assert.match(shortMidFilter, /\[vx1\]\[v2\]xfade=transition=fade:duration=0\.1:offset=3\.95\[vout\]/);

  // Clip 0 shorter than transitionDurationSec (0.2s < 0.4s): duration clamped safely, offset=0, next offset based on 0 + 4.0 = 4.0
  const shortFirstArgs = buildFfmpegXfadeNormalizeArgs({
    inputs: ['a.mp4', 'b.mp4', 'c.mp4'],
    clipDurationsSec: [0.2, 4.0, 4.0],
    transitionDurationSec: 0.4,
  });
  const shortFirstFilter = shortFirstArgs[shortFirstArgs.indexOf('-filter_complex') + 1];
  assert.match(shortFirstFilter, /\[v0\]\[v1\]xfade=transition=fade:duration=0\.2:offset=0\[vx1\]/);
  assert.match(shortFirstFilter, /\[vx1\]\[v2\]xfade=transition=fade:duration=0\.4:offset=3\.6\[vout\]/);

  // Negative, zero, NaN, and Infinity durations fall back to 4.0s; non-finite transitionDurationSec falls back to 0.4s
  const invalidDurArgs = buildFfmpegXfadeNormalizeArgs({
    inputs: ['a.mp4', 'b.mp4', 'c.mp4'],
    clipDurationsSec: [-5, 0, Infinity],
    transitionDurationSec: Infinity,
  });
  const invalidDurFilter = invalidDurArgs[invalidDurArgs.indexOf('-filter_complex') + 1];
  assert.doesNotMatch(invalidDurFilter, /Infinity|NaN/i);
  assert.match(invalidDurFilter, /\[v0\]\[v1\]xfade=transition=fade:duration=0\.4:offset=3\.6\[vx1\]/);
  assert.match(invalidDurFilter, /\[vx1\]\[v2\]xfade=transition=fade:duration=0\.4:offset=7\.2\[vout\]/);
});

// ============================================================================
// AUD-680: validateComfyUiVramPlan does not preempt background GPU work when validation fails
// ============================================================================
test('AUD-680: validateComfyUiVramPlan only calls preemptBackgroundGpuWork when preflight validation succeeds', () => {
  const failCtrl = new AbortController();
  const unregFail = registerBackgroundGpuController(failCtrl);
  try {
    const failedPlan = validateComfyUiVramPlan({
      vramGb: 8,
      frames: 50,
      ollamaActive: true,
      preemptOllama: true,
    });
    assert.equal(failedPlan.ok, false);
    assert.equal(failedPlan.exitCode, 3);
    assert.equal(failCtrl.signal.aborted, false, 'Background GPU controller must NOT be aborted when plan validation fails');
    assert.equal(failedPlan.preempted, null);
  } finally {
    unregFail();
    releaseForegroundGpuLease();
  }

  // Valid plan with ollamaActive + preemptOllama MUST preempt active background GPU work
  const okCtrl = new AbortController();
  const unregOk = registerBackgroundGpuController(okCtrl);
  try {
    const okPlan = validateComfyUiVramPlan({
      vramGb: 16,
      frames: 49,
      ollamaActive: true,
      preemptOllama: true,
    });
    assert.equal(okPlan.ok, true);
    assert.equal(okPlan.exitCode, 0);
    assert.equal(okCtrl.signal.aborted, true, 'Background GPU controller must be aborted when valid ComfyUI plan requests preemption');
    assert.equal(okPlan.preempted?.preemptedCount, 1);
  } finally {
    unregOk();
    releaseForegroundGpuLease();
  }
});

// ============================================================================
// AUD-682: buildMediaRenderHarnessSpec propagates failed comfyui vramPlan to top-level ok/exitCode
// ============================================================================
test('AUD-682: buildMediaRenderHarnessSpec propagates failed comfyui vramPlan status in comfyui and all modes', () => {
  const comfyFail = buildMediaRenderHarnessSpec('comfyui', { vramGb: 8, frames: 50 });
  assert.equal(comfyFail.vramPlan.ok, false);
  assert.equal(comfyFail.vramPlan.exitCode, 3);
  assert.equal(comfyFail.ok, false);
  assert.equal(comfyFail.exitCode, 3);

  const allFail = buildMediaRenderHarnessSpec('all', { vramGb: 8, frames: 50 });
  assert.equal(allFail.profiles.blender.ok, true);
  assert.equal(allFail.profiles.manim.ok, true);
  assert.equal(allFail.profiles.comfyui.ok, false);
  assert.equal(allFail.ok, false);
  assert.equal(allFail.exitCode, 3);

  // Valid comfyui plan still returns ok: true, exitCode: 0
  const comfyOk = buildMediaRenderHarnessSpec('comfyui', { vramGb: 16, frames: 49 });
  assert.equal(comfyOk.ok, true);
  assert.equal(comfyOk.exitCode, 0);
});

// ============================================================================
// AUD-698: inferMediaExt prefers explicit HTTP Content-Type over URL pathname extension
// ============================================================================
test('AUD-698: searchOpenMedia saves downloaded assets using explicit Content-Type extension over stale URL extension', async () => {
  const tmpDir = makeTempDir('wave14-aud698-');
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.startsWith('https://api.openverse.org/v1/images/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() {
          return JSON.stringify({
            results: [
              { id: '1', title: 'Transcoded WebP', creator: 'Alice', license: 'cc0', url: 'https://cdn.example.org/photo.jpg?format=webp' },
              { id: '2', title: 'Rasterized SVG', creator: 'Bob', license: 'cc0', url: 'https://cdn.example.org/icon.svg' },
              { id: '3', title: 'Octet Fallback', creator: 'Cara', license: 'cc0', url: 'https://cdn.example.org/raw-asset.png' },
            ],
          });
        },
      };
    }
    if (u.includes('photo.jpg')) {
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/webp; charset=binary' }), async arrayBuffer() { return Buffer.from('RIFFWEBP'); } };
    }
    if (u.includes('icon.svg')) {
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }), async arrayBuffer() { return Buffer.from('PNGDATA'); } };
    }
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/octet-stream' }), async arrayBuffer() { return Buffer.from('OCTETPNG'); } };
  };

  const res = await searchOpenMedia({
    query: 'architecture',
    mediaType: 'images',
    download: true,
    outDir: tmpDir,
    fetchImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.downloadedFiles.length, 3);
  assert.equal(path.extname(res.downloadedFiles[0]), '.webp', `Expected .webp from Content-Type, got ${res.downloadedFiles[0]}`);
  assert.equal(path.extname(res.downloadedFiles[1]), '.png', `Expected .png from Content-Type, got ${res.downloadedFiles[1]}`);
  assert.equal(path.extname(res.downloadedFiles[2]), '.png', `Expected .png fallback for application/octet-stream, got ${res.downloadedFiles[2]}`);
});

// ============================================================================
// AUD-699: Wikimedia Artist HTML & Openverse metadata collapse newlines and apply post-strip fallbacks
// ============================================================================
test('AUD-699: Wikimedia HTML and Openverse credits collapse newlines and apply fallbacks after sanitization', async () => {
  const wikiFetch = async (url) => {
    if (String(url).startsWith('https://api.openverse.org/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() { return JSON.stringify({ results: [] }); },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      async text() {
        return JSON.stringify({
          query: {
            pages: {
              1: {
                pageid: 1,
                title: 'File:Alpine\nPeak.jpg',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/alpine.jpg',
                  mime: 'image/jpeg',
                  extmetadata: {
                    LicenseShortName: { value: 'CC\nBY 4.0' },
                    Artist: { value: '<div>\n<a href="https://commons.wikimedia.org">Jane</a>\n<span>Doe</span>\n</div>' },
                  },
                }],
              },
              2: {
                pageid: 2,
                title: 'File:   ',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/icon.png',
                  mime: 'image/png',
                  extmetadata: {
                    LicenseShortName: { value: 'CC0' },
                    Artist: { value: '<a href="https://commons.wikimedia.org"><img src="avatar.png"/></a>' },
                  },
                }],
              },
            },
          },
        });
      },
    };
  };

  const wikiRes = await searchOpenMedia({ query: 'alpine', fetchImpl: wikiFetch });
  assert.equal(wikiRes.ok, true);
  assert.equal(wikiRes.source, 'wikimedia_commons');
  assert.equal(wikiRes.items.length, 2);

  assert.equal(wikiRes.items[0].creator, 'Jane Doe');
  assert.equal(wikiRes.items[0].title, 'Alpine Peak.jpg');
  assert.equal(wikiRes.items[0].license, 'CC BY 4.0');
  assert.equal(wikiRes.items[1].creator, 'Wikimedia Contributor');
  assert.equal(wikiRes.items[1].title, 'Media');

  assert.doesNotMatch(wikiRes.footerLine, /[\r\n]/, 'footerLine must stay single-line');
  assert.doesNotMatch(wikiRes.footerLine, /by\s+\(/, 'footerLine must not contain empty creator');
  const creditBullets = wikiRes.creditsMarkdown.split('\n').filter((line) => line.startsWith('- '));
  assert.equal(creditBullets.length, 2);

  // Openverse newline & whitespace-only fields also collapse and fall back cleanly
  const ovItems = normalizeOpenverseResults({
    results: [
      {
        id: 'ov-1',
        title: 'Hero\n\tBanner',
        creator: '   \n\t  ',
        source: 'Flickr\nCommons',
        license: 'cc0',
        url: 'https://cdn.example.org/hero.jpg',
      },
    ],
  });
  assert.equal(ovItems.length, 1);
  assert.equal(ovItems[0].title, 'Hero Banner');
  assert.equal(ovItems[0].creator, 'Unknown creator');
  assert.equal(ovItems[0].source, undefined);
  assert.doesNotMatch(ovItems[0].attributionLine, /[\r\n]/);
  assert.match(ovItems[0].attributionLine, /Hero Banner by Unknown creator \(CC0, via Flickr Commons\)/);

  const formatted = formatCreditsFooterLine(ovItems);
  assert.doesNotMatch(formatted.footerLine, /[\r\n]/);
});

// ============================================================================
// AUD-697: Missing outDir with download:true and FS errors on outDir/CREDITS.md return structured { ok: false, error }
// ============================================================================
test('AUD-697: searchOpenMedia returns missing_out_dir when download:true lacks outDir and catches outDir/CREDITS.md FS errors cleanly', async () => {
  let fetchCalled = 0;
  const mockFetch = async (url) => {
    fetchCalled += 1;
    if (String(url).startsWith('https://api.openverse.org/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() {
          return JSON.stringify({
            results: [
              { id: '1', title: 'Sky Photo', creator: 'Ada', license: 'cc0', url: 'https://cdn.example.org/sky.png' },
            ],
          });
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      async arrayBuffer() { return Buffer.from('PNG_BYTES'); },
    };
  };

  // 1) download: true with empty or whitespace outDir must fail cleanly with missing_out_dir
  for (const blankOut of ['', '   ', null, undefined]) {
    const res = await searchOpenMedia({
      query: 'sky',
      download: true,
      outDir: blankOut,
      fetchImpl: mockFetch,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'missing_out_dir');
    assert.deepEqual(res.downloadedFiles, []);
  }
  assert.equal(fetchCalled, 0, 'missing_out_dir should fail fast before making network calls');

  // 2) outDir points to an existing regular file -> mkdirSync throws EEXIST -> structured error, no rejection
  const tmpRoot = makeTempDir('wave14-aud697-');
  const blockingFile = path.join(tmpRoot, 'already-a-file');
  fs.writeFileSync(blockingFile, 'not a directory', 'utf8');

  const mkdirErrRes = await searchOpenMedia({
    query: 'sky',
    download: true,
    outDir: blockingFile,
    fetchImpl: mockFetch,
  });
  assert.equal(mkdirErrRes.ok, false);
  assert.match(String(mkdirErrRes.error || ''), /out_dir_error/i);
  assert.deepEqual(mkdirErrRes.downloadedFiles, []);

  // 3) CREDITS.md path is an existing directory -> writeFileSync throws EISDIR -> structured error, no rejection
  const creditsBlockDir = path.join(tmpRoot, 'credits-blocked');
  fs.mkdirSync(path.join(creditsBlockDir, 'CREDITS.md'), { recursive: true });

  const creditsErrRes = await searchOpenMedia({
    query: 'sky',
    download: true,
    outDir: creditsBlockDir,
    fetchImpl: mockFetch,
  });
  assert.equal(creditsErrRes.ok, false);
  assert.match(String(creditsErrRes.error || ''), /credits_write_error/i);
  assert.equal(creditsErrRes.downloadedFiles.length, 1);
});
