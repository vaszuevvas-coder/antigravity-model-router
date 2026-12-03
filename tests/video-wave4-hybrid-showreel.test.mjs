import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MEDIA_RENDER_HARNESS_PROFILES,
  buildFfmpegAlphaMergeArgs,
  buildFfmpegXfadeNormalizeArgs,
  buildMediaRenderHarnessSpec,
  probeMediaRenderTools,
  validateComfyUiVramPlan,
} from '../skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs';
import { registerBackgroundGpuController } from '../core/gpu/gpu-shared-state.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { generateMotionScaffoldHtml } from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  compileStoryboardToTargets,
  estimateStoryboardCostAndVram,
  validateStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import { auditSfxCueVariety } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import {
  buildVideoPreviewHtml,
  validateEmbedPreviewHtml,
} from '../skills/programmatic-video-studio/scripts/build-video-preview.mjs';
import { inspectVideoKeyframes } from '../skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs';

registerSuiteLifecycle(test);

function buildWave4ShowreelStoryboard() {
  return {
    meta: {
      id: 'wave4-mini-showreel',
      title: 'The Tunnel · 4-Aesthetic Video Engine',
      formatArchetype: 'youtube-essay',
      aesthetic: 'apple_bento',
      theme: 'tactile-editorial-2026',
      fps: 30,
    },
    voiceover: {
      language: 'ru',
      targetWps: 2.2,
      script:
        'Четыре визуальных движка работают из одной раскадровки. ' +
        'Тактильный бенто-интерфейс раскрывает ключевые метрики. ' +
        'Редакционная карта прокладывает маршрут без склеек. ' +
        'Шейдер и гибридный слой синхронно держат каждый кадр.',
    },
    beats: [
      {
        id: 'act-1-bento',
        archetype: 'apple-bento-morph',
        durationSec: 4.5,
        title: 'Apple Bento Morph',
        subtitle: 'Тактильная сетка с FLIP-перестройкой',
        visualMetaphor: 'Бенто-плитки раскрывают архитектуру и перестраиваются в фокус',
        targetXNorm: 0.48,
        targetYNorm: 0.5,
        zoom: 1.24,
        rotateX: 2,
        rotateY: -3,
        tier: 'tier1',
        transition: { type: 'j-cut', audioLeadMs: 220, audioTailMs: 0 },
        sfx: [{ offsetSec: 0.08, type: 'scene_impact', kind: 'sub_drop', label: 'act1_impact' }],
        broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
      },
      {
        id: 'act-2-editorial',
        archetype: 'editorial-doc-map',
        durationSec: 4.5,
        title: 'Vox Editorial Map',
        subtitle: 'Трёхслойный SVG-параллакс и маршрут',
        visualMetaphor: 'Пунктирный маршрут соединяет узлы графа поверх бумажной фактуры',
        targetXNorm: 0.54,
        targetYNorm: 0.48,
        zoom: 1.28,
        rotateX: 0,
        rotateY: 0,
        tier: 'tier1',
        transition: { type: 'whip-pan', audioLeadMs: 0, audioTailMs: 0 },
        sfx: [{ offsetSec: 0.15, type: 'camera_zoom', kind: 'scan_sweep', label: 'act2_sweep' }],
        broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
      },
      {
        id: 'act-3-webgl',
        archetype: 'webgl-shader-stage',
        durationSec: 4.5,
        title: 'Seek-Locked WebGL2',
        subtitle: 'Детерминированный uTime без rAF-дрейфа',
        visualMetaphor: 'Жидкая аврора и риббон отзываются строго на текущий seek-таймкод',
        targetXNorm: 0.5,
        targetYNorm: 0.52,
        zoom: 1.2,
        rotateX: 0,
        rotateY: 0,
        tier: 'tier1',
        transition: { type: 'cut', audioLeadMs: 0, audioTailMs: 0 },
        sfx: [{ offsetSec: 0.2, type: 'callout_reveal', kind: 'glass_ping', label: 'act3_ping' }],
        broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
      },
      {
        id: 'act-4-hybrid',
        archetype: 'hybrid-broll-overlay',
        durationSec: 4.5,
        title: 'Hybrid Alpha Composite',
        subtitle: 'Синхронный B-roll + чёткий векторный HUD',
        visualMetaphor: 'Тональный scrim и единое зерно объединяют подложку с типографикой',
        targetXNorm: 0.58,
        targetYNorm: 0.54,
        zoom: 1.32,
        rotateX: 2,
        rotateY: 2,
        tier: 'tier1',
        transition: { type: 'l-cut', audioLeadMs: 0, audioTailMs: 240 },
        sfx: [
          { offsetSec: 0.25, type: 'cursor_click', kind: 'magnetic_snap', label: 'act4_snap' },
          { offsetSec: 2.1, type: 'metric_lock', kind: 'success', label: 'act4_lock' },
        ],
        broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
      },
    ],
  };
}

test('CA-3: buildFfmpegAlphaMergeArgs enforces libvpx-vp9, yuva420p, and -auto-alt-ref 0', () => {
  const args = buildFfmpegAlphaMergeArgs({
    rgbInput: 'pass rgb.mp4',
    matteInput: 'pass matte.mp4',
    outputPath: 'out alpha.webm',
    fps: 30,
    width: 1920,
    height: 1080,
  });
  assert.ok(Array.isArray(args));
  const fcIdx = args.indexOf('-filter_complex');
  assert.ok(fcIdx >= 0);
  assert.match(args[fcIdx + 1], /alphamerge/);
  assert.match(args[fcIdx + 1], /format=yuva420p/);
  assert.equal(args[args.indexOf('-c:v') + 1], 'libvpx-vp9');
  assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuva420p');
  assert.equal(args[args.indexOf('-auto-alt-ref') + 1], '0');
});

test('CA-3: buildFfmpegXfadeNormalizeArgs pre-normalizes scale, fps, and setsar=1 before xfade', () => {
  const args = buildFfmpegXfadeNormalizeArgs({
    inputs: ['a.mp4', 'b.mp4', 'c.mp4'],
    outputPath: 'merged.mp4',
    transition: 'wiperight',
    transitionDurationSec: 0.35,
    clipDurationsSec: [4.5, 4.5, 4.5],
    width: 1080,
    height: 1920,
    fps: 60,
  });
  const fc = args[args.indexOf('-filter_complex') + 1];
  assert.match(fc, /scale=1080:1920/);
  assert.match(fc, /fps=60/);
  assert.match(fc, /setsar=1/);
  assert.match(fc, /xfade=transition=wiperight:duration=0\.35/);
});

test('CA-3: buildMediaRenderHarnessSpec & probeMediaRenderTools support soft fallback when binaries absent', () => {
  assert.ok(MEDIA_RENDER_HARNESS_PROFILES.blender);
  assert.ok(MEDIA_RENDER_HARNESS_PROFILES.manim);
  assert.ok(MEDIA_RENDER_HARNESS_PROFILES.comfyui);

  const blenderSpec = buildMediaRenderHarnessSpec('blender');
  const manimSpec = buildMediaRenderHarnessSpec('manim');
  assert.equal(blenderSpec.ok, true);
  assert.equal(blenderSpec.shellFreeExecContract.shell, false);
  assert.equal(manimSpec.ok, true);
  assert.match(manimSpec.profile.windowsNotes, /MiKTeX/i);

  const probeEmptyPath = probeMediaRenderTools({ envPath: os.tmpdir() });
  assert.equal(probeEmptyPath.ok, true);
  assert.equal(probeEmptyPath.tools.blender.installed, false);
  assert.match(probeEmptyPath.tools.blender.fallbackTier1, /webgl-shader-stage/);
  assert.equal(probeEmptyPath.tools.manim.installed, false);
  assert.match(probeEmptyPath.tools.manim.fallbackTier1, /editorial-doc-map/);
});

test('IB-2: validateComfyUiVramPlan enforces LTX (N*8)+1 modulus and preempts Ollama on 16 GB VRAM', () => {
  const badMod = validateComfyUiVramPlan({ vramGb: 16, frames: 50, height: 720 });
  assert.equal(badMod.ok, false);
  assert.equal(badMod.errors[0].code, 'ltx_invalid_frame_modulus');
  assert.equal(badMod.nearestValidFrames, 49);

  const noPreempt = validateComfyUiVramPlan({ vramGb: 16, frames: 49, height: 720, ollamaActive: true, preemptOllama: false });
  assert.equal(noPreempt.ok, false);
  assert.equal(noPreempt.errors.some((e) => e.code === 'ollama_vram_contention'), true);

  const ctrl = new AbortController();
  const unreg = registerBackgroundGpuController(ctrl);
  try {
    const withPreempt = validateComfyUiVramPlan({ vramGb: 16, frames: 49, height: 720, ollamaActive: true, preemptOllama: true });
    assert.equal(withPreempt.ok, true);
    assert.equal(withPreempt.ollamaUnloadRequired, true);
    assert.equal(ctrl.signal.aborted, true);
    assert.ok(withPreempt.preempted.preemptedCount >= 1);
  } finally {
    unreg();
  }
});

test('IB-1: lintVideoCompositionContent flags webgl-unconditional-raf but passes deterministic webgl-shader-stage', () => {
  const badWebglHtml = `<!doctype html><html><body data-composition-id="bad-gl">
    <canvas id="gl"></canvas>
    <script>
      window.__timelines = { 'bad-gl': gsap.timeline({ paused: true }) };
      const gl = document.getElementById('gl').getContext('webgl2');
      let uTime = 0;
      function loop(ts) {
        uTime = ts * 0.001;
        gl.clear(gl.COLOR_BUFFER_BIT);
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    </script>
  </body></html>`;
  const badLint = lintVideoCompositionContent(badWebglHtml, 'bad-webgl.html');
  assert.equal(badLint.findings.some((f) => f.ruleId === 'webgl-unconditional-raf'), true);

  const goodScaffold = generateMotionScaffoldHtml({
    archetype: 'webgl-shader-stage',
    format: '16:9',
    theme: 'dark-tech-glass',
  });
  const goodLint = lintVideoCompositionContent(goodScaffold.html, 'good-webgl.html');
  assert.equal(goodLint.ok, true);
  assert.equal(goodLint.findings.length, 0);
});

test('Wave 4 E2E: 18s 4-aesthetic showreel compiles to 16:9 & 9:16, passes lint, SFX variety, preview, and CDP WebGL2 probe', async () => {
  const sb = buildWave4ShowreelStoryboard();
  const val = validateStoryboard(sb);
  assert.equal(val.ok, true, `Validation errors: ${JSON.stringify(val.errors)}`);
  assert.equal(val.metrics.totalDurationSec, 18);
  assert.equal(val.warnings.length, 0, `Unexpected storyboard warnings: ${JSON.stringify(val.warnings)}`);

  const cost = estimateStoryboardCostAndVram(sb);
  assert.equal(cost.estimatedCloudUsd, 0);
  assert.equal(cost.tier1BeatCount, 4);
  assert.equal(cost.tier2BeatCount, 0);

  const compiled = compileStoryboardToTargets(sb, { formats: ['16:9', '9:16'] });
  assert.equal(compiled.ok, true);
  for (const fmt of ['16:9', '9:16']) {
    const html = compiled.targets[fmt].html;
    const lint = lintVideoCompositionContent(html, `wave4-showreel-${fmt}.html`);
    assert.equal(lint.ok, true, `Lint failed for ${fmt}: ${JSON.stringify(lint.findings)}`);
    assert.equal(lint.findings.length, 0, `Expected 0 findings for ${fmt}, got ${JSON.stringify(lint.findings)}`);
  }

  const sfxAudit = auditSfxCueVariety(compiled.sfxCues);
  assert.equal(sfxAudit.ok, true, `SFX variety failed: ${JSON.stringify(sfxAudit)}`);

  const preview = buildVideoPreviewHtml(
    {
      title: sb.meta.title,
      html16x9: compiled.targets['16:9'].html,
      html9x16: compiled.targets['9:16'].html,
    },
    { title: sb.meta.title }
  );
  const previewValid = validateEmbedPreviewHtml(preview.html);
  assert.equal(previewValid.ok, true, `Preview validation failed: ${JSON.stringify(previewValid.violations)}`);

  // Headless Chromium SwiftShader WebGL2 smoke check when local browser is available
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-gl-probe-'));
  try {
    const glScaffold = generateMotionScaffoldHtml({
      archetype: 'webgl-shader-stage',
      format: '16:9',
      theme: 'dark-tech-glass',
      durationSec: 4,
    });
    const glHtmlPath = path.join(tmpDir, 'webgl-stage.html');
    fs.writeFileSync(glHtmlPath, glScaffold.html, 'utf8');
    const qa = await inspectVideoKeyframes(glHtmlPath, {
      timestampsSec: [0, 0.75],
      outDir: path.join(tmpDir, 'qa'),
      savePngs: true,
    });
    assert.equal(qa.ok, true, `WebGL2 CDP QA findings: ${JSON.stringify(qa.findings)}`);
    if (!qa.skipped) {
      assert.equal(qa.totalFrames, 2);
      assert.equal(qa.uniqueCount, 2, 'WebGL2 stage at t=0 and t=0.75 should render distinct keyframes');
      assert.equal(qa.findings.some((f) => f.ruleId === 'blank-webgl-canvas'), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
