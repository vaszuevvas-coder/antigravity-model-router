import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sendCdpCommand } from '../skills/ui-ux-design-system/scripts/audit-ui.mjs';
import { escapeSrcdoc } from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';
import {
  buildCdpChromiumArgs,
  buildVlmRubricPacket,
  comparePngBuffers,
  decodePngRgba,
  deduplicateKeyframes,
  encodePngRgba,
  evaluateStageDomMetrics,
  normalizeRectToBirchBox,
} from '../skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs';
import {
  ALLOWED_TAILWIND_CDN,
  PREVIEW_POST_MESSAGE_TYPES,
  buildVideoPreviewHtml,
  validateEmbedPreviewHtml,
} from '../skills/programmatic-video-studio/scripts/build-video-preview.mjs';
import { generateMotionScaffoldHtml } from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  compileStoryboardToTargets,
  createSampleStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';

registerSuiteLifecycle(test);

function makeGradientRgba(width, height, shift = 0) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 19 + y * 7 + shift) & 0xff;
      rgba[idx + 1] = (x * 11 + y * 23 + shift * 2) & 0xff;
      rgba[idx + 2] = (x * 5 + y * 31 + shift * 3) & 0xff;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

test('audit-ui.mjs exports sendCdpCommand and build-showroom.mjs exports escapeSrcdoc', () => {
  assert.equal(typeof sendCdpCommand, 'function');
  assert.equal(typeof escapeSrcdoc, 'function');
  assert.equal(escapeSrcdoc('<div class="a&b">'), '<div class=&quot;a&amp;b&quot;>');
});

test('pure-Node node:zlib PNG decoder accurately reconstructs all 5 PNG scanline filters (None/Sub/Up/Average/Paeth)', () => {
  const w = 17;
  const h = 13;
  const expected = makeGradientRgba(w, h, 7);

  for (const filterType of [0, 1, 2, 3, 4]) {
    const encoded = encodePngRgba(w, h, expected, { filterType });
    const decoded = decodePngRgba(encoded);
    assert.equal(decoded.width, w);
    assert.equal(decoded.height, h);
    assert.equal(decoded.colorType, 6);
    assert.equal(decoded.bitDepth, 8);
    assert.deepEqual(decoded.rgba, expected, `Pixel mismatch for PNG filterType=${filterType}`);
  }
});

test('comparePngBuffers and deduplicateKeyframes filter static duplicates and retain changed frames', () => {
  const w = 16;
  const h = 16;
  const bufA1 = encodePngRgba(w, h, makeGradientRgba(w, h, 0), { filterType: 4 });
  const bufA2 = encodePngRgba(w, h, makeGradientRgba(w, h, 0), { filterType: 1 });
  const bufB = encodePngRgba(w, h, makeGradientRgba(w, h, 80), { filterType: 3 });

  const sameCmp = comparePngBuffers(bufA1, bufA2);
  assert.equal(sameCmp.sameDimensions, true);
  assert.equal(sameCmp.diffRatio, 0);
  assert.equal(sameCmp.isDuplicate, true);

  const diffCmp = comparePngBuffers(bufA1, bufB);
  assert.equal(diffCmp.isDuplicate, false);
  assert.ok(diffCmp.diffRatio > 0.5);

  const dedup = deduplicateKeyframes([
    { t: 0, pngBuffer: bufA1 },
    { t: 0.5, pngBuffer: bufA2 },
    { t: 1.5, pngBuffer: bufB },
    { t: 2.0, pngBuffer: bufB },
  ]);
  assert.equal(dedup.totalFrames, 4);
  assert.equal(dedup.uniqueCount, 2);
  assert.equal(dedup.dedupedCount, 2);
  assert.deepEqual(dedup.uniqueFrames.map((f) => f.t), [0, 1.5]);
  assert.equal(dedup.frames[1].duplicateOfT, 0);
  assert.equal(dedup.frames[3].duplicateOfT, 1.5);
});

test('evaluateStageDomMetrics detects safeZone overflow, captionZone overflow, HUD collisions, anchor drift, and blank canvas', () => {
  const clean916 = evaluateStageDomMetrics({
    width: 1080,
    height: 1920,
    format: '9:16',
    elements: {
      heroTitle: { x: 100, y: 210, width: 780, height: 120, opacity: 1, visible: true },
      calloutPill: { x: 180, y: 420, width: 300, height: 64, opacity: 1, visible: true },
      captionPill: { x: 120, y: 1410, width: 720, height: 80, opacity: 1, visible: true },
      cursorAnchorPin: { x: 540, y: 910, width: 0, height: 0, opacity: 0, visible: true },
      clickRipple: { x: 520, y: 890, width: 40, height: 40, opacity: 0.85, visible: true },
    },
    canvases: [
      { id: 'shader-canvas', width: 640, height: 360, visible: true, isBlank: false, uniqueColorCount: 42, variance: 210.5 },
    ],
  });
  assert.equal(clean916.ok, true, `Expected clean 9:16 snapshot, got ${JSON.stringify(clean916.findings)}`);
  assert.equal(clean916.findings.length, 0);
  assert.ok(clean916.anchors.length >= 4);
  for (const a of clean916.anchors) {
    assert.equal(a.box2d.length, 4);
    assert.ok(a.box2d.every((n) => n >= 0 && n <= 1000));
  }

  const defective = evaluateStageDomMetrics({
    width: 1080,
    height: 1920,
    format: '9:16',
    elements: {
      heroTitle: { x: 20, y: 110, width: 980, height: 120, opacity: 1, visible: true },
      calloutPill: { x: 100, y: 1420, width: 320, height: 70, opacity: 1, visible: true },
      captionPill: { x: 120, y: 1430, width: 780, height: 180, opacity: 1, visible: true },
      cursorAnchorPin: { x: 500, y: 900, width: 0, height: 0, opacity: 0, visible: true },
      clickRipple: { x: 492, y: 880, width: 40, height: 40, opacity: 0.9, visible: true },
    },
    canvases: [
      { id: 'dead-webgl', width: 640, height: 360, visible: true, isBlank: true, uniqueColorCount: 1, variance: 0 },
    ],
  });
  assert.equal(defective.ok, false);
  const ruleIds = new Set(defective.findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('safe-zone-overflow'));
  assert.ok(ruleIds.has('caption-zone-overflow'));
  assert.ok(ruleIds.has('hud-element-collision'));
  assert.ok(ruleIds.has('cursor-anchor-drift'));
  assert.ok(ruleIds.has('blank-webgl-canvas'));
});

test('buildCdpChromiumArgs keeps SwiftShader WebGL2 flags and buildVlmRubricPacket formats BIRCH anchors cleanly', () => {
  const args = buildCdpChromiumArgs({
    targetUrl: 'file:///C:/tmp/scene.html',
    width: 1920,
    height: 1080,
    profileDir: 'C:/tmp/prof',
  });
  assert.ok(args.includes('--use-angle=swiftshader'));
  assert.ok(args.includes('--enable-unsafe-swiftshader'));
  assert.ok(args.includes('--enable-webgl'));
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.equal(args.includes('--disable-gpu'), false);
  assert.equal(args.some((a) => a.startsWith('--screenshot=')), false);

  const box = normalizeRectToBirchBox({ x: 960, y: 540, width: 480, height: 270 }, 1920, 1080);
  assert.deepEqual(box, [500, 500, 750, 750]);

  const packet = buildVlmRubricPacket({
    ok: true,
    htmlPath: 'C:/tmp/scene.html',
    format: '16:9',
    width: 1920,
    height: 1080,
    totalFrames: 3,
    dedupedCount: 1,
    uniqueFrames: [
      {
        t: 0,
        path: 'C:/tmp/qa/keyframe-00-0s.png',
        diffRatioFromPrev: 1,
        birchAnchors: [{ id: '#hero-title', role: 'hero_title', box2d: [120, 100, 220, 700] }],
        findings: [],
      },
      {
        t: 1.5,
        path: 'C:/tmp/qa/keyframe-01-1_5s.png',
        diffRatioFromPrev: 0.34,
        birchAnchors: [{ id: '#callout-pill', role: 'callout_pill', box2d: [300, 420, 380, 620] }],
        findings: [],
      },
    ],
    findings: [],
  });

  assert.equal(packet.schemaVersion, 'vlm-qa-rubric/v1');
  assert.equal(packet.noLocalVlmDaemon, true);
  assert.equal(packet.rubricRef, 'references/vlm-qa-rubric.md');
  assert.equal(packet.uniqueFrames.length, 2);
  assert.equal(packet.birchAnchors.length, 2);
  assert.equal(packet.rubricCriteria.length, 5);
  assert.equal(packet.levelASummary.dedupedCount, 1);
});

test('buildVideoPreviewHtml generates CSP-compliant <=450px <agent-embed> preview for single and dual-aspect targets', () => {
  const single = generateMotionScaffoldHtml({ archetype: 'apple-bento-morph', format: '16:9', theme: 'tactile-editorial-2026' });
  const singlePreview = buildVideoPreviewHtml(single, { title: 'Single 16:9 Preview' });
  assert.equal(singlePreview.ok, true);
  assert.ok(singlePreview.maxHeightPx <= 450);
  const singleVal = validateEmbedPreviewHtml(singlePreview.html);
  assert.equal(singleVal.ok, true, `Single preview failed validation: ${JSON.stringify(singleVal.violations)}`);

  const compiled = compileStoryboardToTargets(createSampleStoryboard('viral-shorts'), { formats: ['16:9', '9:16'] });
  const dualPreview = buildVideoPreviewHtml(compiled, { title: 'Dual Aspect Shorts Preview' });
  assert.equal(dualPreview.ok, true);
  assert.deepEqual(dualPreview.availableFormats, ['16:9', '9:16']);
  const dualVal = validateEmbedPreviewHtml(dualPreview.html);
  assert.equal(dualVal.ok, true, `Dual preview failed validation: ${JSON.stringify(dualVal.violations)}`);

  assert.match(dualPreview.html, new RegExp(ALLOWED_TAILWIND_CDN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  for (const msgType of PREVIEW_POST_MESSAGE_TYPES) {
    assert.ok(dualPreview.html.includes(msgType), `Missing postMessage command ${msgType}`);
  }
});

test('validateEmbedPreviewHtml rejects disallowed CDN, 100vh/height:100%, :root fallbacks, --vscode tokens, and missing themechange', () => {
  const good = buildVideoPreviewHtml(
    generateMotionScaffoldHtml({ archetype: 'ui-spotlight', format: '9:16', theme: 'dark-tech-glass' })
  ).html;

  const badCdn = good.replace(ALLOWED_TAILWIND_CDN, 'https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js');
  assert.equal(validateEmbedPreviewHtml(badCdn).ok, false);

  const badVh = good.replace('data-max-height="440"', 'data-max-height="440" style="min-height: 100vh"');
  assert.equal(validateEmbedPreviewHtml(badVh).ok, false);

  const badRoot = good.replace('</head>', '<style>:root { --card: #111; }</style></head>');
  assert.equal(validateEmbedPreviewHtml(badRoot).ok, false);

  const badVscode = good.replace('var(--foreground)', 'var(--vscode-editor-foreground)');
  assert.equal(validateEmbedPreviewHtml(badVscode).ok, false);

  const badThemeSync = good.replace("window.addEventListener('themechange', drawOverlay);", '');
  assert.equal(validateEmbedPreviewHtml(badThemeSync).ok, false);
});

test('CLI smoke: build-video-preview.mjs compiles storyboard dir and lint-video-composition.mjs --help exposes --vlm-rubric', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-wave3-cli-'));
  try {
    const sbOutDir = path.join(tmpDir, 'sb');
    const previewOut = path.join(tmpDir, 'preview.html');

    execFileSync(
      process.execPath,
      [
        path.resolve('skills/programmatic-video-studio/scripts/director-storyboard.mjs'),
        '--sample', 'viral-shorts',
        '--out-dir', sbOutDir,
        '--json',
      ],
      { encoding: 'utf8' }
    );

    const previewStdout = execFileSync(
      process.execPath,
      [
        path.resolve('skills/programmatic-video-studio/scripts/build-video-preview.mjs'),
        '--storyboard-dir', sbOutDir,
        '--out', previewOut,
        '--json',
      ],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(previewStdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.availableFormats, ['16:9', '9:16']);
    assert.equal(fs.existsSync(previewOut), true);
    assert.equal(validateEmbedPreviewHtml(fs.readFileSync(previewOut, 'utf8')).ok, true);

    const lintHelp = execFileSync(
      process.execPath,
      [path.resolve('skills/programmatic-video-studio/scripts/lint-video-composition.mjs'), '--help'],
      { encoding: 'utf8' }
    );
    assert.match(lintHelp, /--vlm-rubric/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
