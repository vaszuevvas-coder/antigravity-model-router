import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  THEMES,
  computeWcagContrastRatio,
  createSeededRandom,
  evaluateAnticipation,
  evaluateOvershoot,
  generateMotionScaffoldHtml,
  seededRandomAt,
} from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  VISUAL_TYPES,
  chunkShortSubtitles,
  compileStoryboardToTargets,
  createSampleStoryboard,
  normalizeStoryboardIr,
  validateStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import {
  lintPreRenderGate,
  lintVideoCompositionContent,
} from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import {
  analyzePngFrameIntegrity,
  encodePngRgba,
  evaluateStageDomMetrics,
  evaluateVlmQaScorecard,
} from '../skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs';
import {
  auditMasteredAudioTrack,
  auditSfxCueVariety,
  buildFfmpegMixArgs,
  resolveTimelineCuesRoundRobin,
  synthesizeProceduralWavBuffer,
} from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import {
  buildRenderFfmpegArgs,
  parseRenderCliArgs,
  renderVideoComposition,
} from '../skills/programmatic-video-studio/scripts/render-video.mjs';

registerSuiteLifecycle(test);

test('1. Storyboard IR: scenes[] normalization, retention hook/cadence, balance, 9:16 safe-zone, ai_broll & raw-prompt ban', async () => {
  assert.deepEqual(VISUAL_TYPES, ['live_ui', 'motion_graphic', 'kinetic_type', 'ai_broll']);

  const rawPromptDenied = validateStoryboard({ prompt: 'Make a cool product video in one shot' }, { strict: true });
  assert.equal(rawPromptDenied.ok, false);
  assert.ok(rawPromptDenied.errors.some((e) => e.code === 'raw_prompt_single_pass_forbidden'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-raw-ban-'));
  try {
    const txtPromptPath = path.join(tmpDir, 'prompt.txt');
    fs.writeFileSync(txtPromptPath, 'Raw text prompt', 'utf8');
    const singlePassRes = await renderVideoComposition({ inputPath: txtPromptPath });
    assert.equal(singlePassRes.ok, false);
    assert.equal(singlePassRes.error, 'raw_prompt_single_pass_forbidden');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const badScenesBoard = {
    meta: { id: 'bad-ir-board', formatArchetype: 'product-demo', format: '9:16' },
    scenes: [
      {
        id: 'logo_intro',
        durationSec: 2.0,
        format: '9:16',
        visualType: 'logo_intro',
        cameraMove: 'none',
        onScreenText: 'Brand Logo',
        voiceoverText: 'Привет мир',
        sfxCues: [],
        layoutBox: { x: 20, y: 80, width: 1020, height: 1400 },
        subtitleChunks: ['Это слишком длинная фраза из семи слов для шортс'],
      },
      {
        id: 'static-slide-2',
        durationSec: 3.1,
        format: '9:16',
        visualType: 'static_slideshow',
        cameraMove: 'none',
        onScreenText: 'Slide 2',
        voiceoverText: '',
        sfxCues: [],
      },
      {
        id: 'ai-ui-scene',
        durationSec: 2.0,
        format: '9:16',
        visualType: 'ai_broll',
        cameraMove: 'drift',
        onScreenText: 'AI Clip',
        voiceoverText: '',
        sfxCues: [{ offsetSec: 0.1, type: 'pop_out' }],
        broll: { provider: 'veo-3.1-fast', durationSec: 2, renderUiText: true, prompt: 'render text dashboard screenshot' },
      },
    ],
  };

  const val = validateStoryboard(badScenesBoard, { strict: true });
  assert.equal(val.ok, false);
  const codes = new Set(val.errors.map((e) => e.code));
  assert.ok(codes.has('opening-hook-missing'));
  assert.ok(codes.has('safe-zone-9x16-violation'));
  assert.ok(codes.has('shorts-subtitle-word-limit'));
  assert.ok(codes.has('static-screenshot-slideshow'));
  assert.ok(codes.has('visual-accent-cadence-violation'));
  assert.ok(codes.has('ai-broll-ui-text-forbidden'));
  assert.ok(codes.has('product-demo-balance-violation'));

  const chunks = chunkShortSubtitles('Быстрый срез из памяти экономит треть квоты без потерь', { maxWords: 4 });
  assert.ok(chunks.length >= 2);
  for (const c of chunks) {
    const wc = c.split(/\s+/).filter(Boolean).length;
    assert.ok(wc >= 2 && wc <= 4, `Expected 2-4 words in chunk "${c}", got ${wc}`);
  }
  assert.deepEqual(chunkShortSubtitles('   '), []);

  const sample = createSampleStoryboard('product-demo');
  const norm = normalizeStoryboardIr(sample);
  assert.equal(norm.ok, true);
  assert.ok(Array.isArray(norm.storyboard.scenes) && norm.storyboard.scenes.length >= 4);
  for (const sc of norm.storyboard.scenes) {
    for (const field of ['id', 'startSec', 'durationSec', 'format', 'visualType', 'cameraMove', 'onScreenText', 'voiceoverText', 'sfxCues']) {
      assert.ok(field in sc, `Missing normalized IR field ${field}`);
    }
  }
});

test('2. Pre-Render Linter blocks nondeterminism, layout animations, linear ease, #00f2fe glow, text overload, 9:16 overflow & silent tracks', () => {
  const dirtyPortraitHtml = `<!doctype html>
  <html><head><style>
    .ui-shell { left: 10px; top: 40px; width: 1050px; transition: transform 0.3s ease; box-shadow: 0 0 60px #00f2fe; }
    @keyframes slide { from { left: 0px; } to { left: 120px; } }
  </style></head>
  <body>
    <div id="root" data-composition-id="bad-gate" data-width="1080" data-height="1920" data-duration="6" data-clean-canvas="true">
      <div class="beat-layer">
        <section class="ui-shell">
          <div id="hero-card">${'слово '.repeat(62)}</div>
        </section>
      </div>
    </div>
    <script>
      const r = Math.random();
      const t = Date.now() + performance.now();
      setInterval(() => {}, 16);
      document.getElementById('hero-card').style.top = '10px';
      const tl = gsap.timeline({ paused: true });
      tl.to('#hero-card', { x: 100, ease: 'linear', duration: 1 });
      tl.to('#hero-card', { left: 120, duration: 0.5, ease: 'power2.out' });
      tl.to({}, { duration: 3.0 });
      window.__timelines = { 'bad-gate': tl };
    </script>
  </body></html>`;

  const gate = lintPreRenderGate(dirtyPortraitHtml, 'bad-gate.html');
  assert.equal(gate.ok, false);
  assert.ok(Array.isArray(gate.errors) && gate.errors.length >= 10);
  assert.ok(Array.isArray(gate.warnings));

  const errIds = new Set(gate.errors.map((e) => e.ruleId));
  for (const expectedRule of [
    'nondeterministic-random',
    'nondeterministic-clock',
    'async-timer-in-render',
    'unmanaged-css-transition',
    'layout-property-animation',
    'layout-keyframe-animation',
    'gsap-layout-property',
    'video-linear-hero-ease',
    'repetitive-easing-or-static-hold',
    'ai-slop-neon-glow',
    'scene-text-overload',
    'safe-zone-9x16-violation',
    'missing-sfx-cues',
  ]) {
    assert.ok(errIds.has(expectedRule), `Expected blocking error ${expectedRule}, got ${JSON.stringify([...errIds])}`);
  }

  // Verify missing-sfx-cues is waived only when mute:true is explicitly set
  const minimalMutedHtml = `<!doctype html>
  <div id="root" data-composition-id="muted-ok" data-width="1920" data-height="1080" data-duration="4" data-clean-canvas="true">
    <div id="hero-title">Clean Silent Title</div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to('#hero-title', { y: 0, duration: 0.6, ease: 'power3.out' });
    window.__timelines = { 'muted-ok': tl };
  </script>`;
  assert.equal(lintPreRenderGate(minimalMutedHtml, 'muted.html', { mute: false }).errors.some((e) => e.ruleId === 'missing-sfx-cues'), true);
  assert.equal(lintPreRenderGate(minimalMutedHtml, 'muted.html', { mute: true }).ok, true);
});

test('3. Deterministic PRNG, physics curves, and 4 clean WCAG AA (>=4.5:1) design presets', () => {
  const rngA = createSeededRandom('studio-seed-42');
  const rngB = createSeededRandom('studio-seed-42');
  const seqA = [rngA(), rngA(), rngA(), rngA()];
  const seqB = [rngB(), rngB(), rngB(), rngB()];
  assert.deepEqual(seqA, seqB);
  assert.ok(seqA.every((n) => n >= 0 && n < 1));
  assert.equal(seededRandomAt('seed', 17), seededRandomAt('seed', 17));
  assert.notEqual(seededRandomAt('seed', 17), seededRandomAt('seed', 18));

  assert.equal(evaluateAnticipation(0, 0.5), 0);
  assert.ok(evaluateAnticipation(0.04, 0.5) < 0);
  assert.equal(evaluateAnticipation(0.5, 0.5), 1);
  assert.ok(evaluateOvershoot(0.38, 0.5) > 1.0);
  assert.equal(evaluateOvershoot(0.5, 0.5), 1);

  for (const presetId of ['clean-editorial', 'tactile-light', 'minimal-dark-studio', 'bento-product']) {
    const th = THEMES[presetId];
    assert.ok(th, `Missing theme preset ${presetId}`);
    assert.equal(th.gridLine, 'transparent');
    assert.ok(th.typographyScale && th.radii && th.spacing);
    const ratio = computeWcagContrastRatio(th.text, th.bg);
    assert.ok(ratio >= 4.5, `Theme ${presetId} contrast ${ratio} < 4.5:1`);
  }

  const scaffold = generateMotionScaffoldHtml({ archetype: 'apple-bento-morph', format: '16:9' });
  assert.equal(scaffold.theme, 'minimal-dark-studio');
  assert.doesNotMatch(scaffold.html, /\.stage-frame\s*\{[^}]*var\(--grid-line\)/);
  assert.equal(lintVideoCompositionContent(scaffold.html, 'clean-studio.html').ok, true);
});

test('4. Keyframe QA detects text overflow, zero-opacity stage, misaligned cursor, black PNG frame & VLM remediation', () => {
  const domBad = evaluateStageDomMetrics({
    width: 1080,
    height: 1920,
    format: '9:16',
    expectVisibleStage: true,
    t: 0.8,
    elements: {
      activeBeatVisible: false,
      heroTitle: { x: 100, y: 240, width: 600, height: 80, scrollWidth: 740, clientWidth: 600, opacity: 0, visible: true, present: true },
      ctaBtn: { x: 200, y: 700, width: 240, height: 64, opacity: 1, visible: true },
      clickRipple: { x: 300, y: 710, width: 40, height: 40, opacity: 0.7, visible: true },
      cursorAnchorPin: { x: 320, y: 730, width: 1, height: 1, opacity: 0, visible: true },
      cursor: { x: 800, y: 200, width: 38, height: 38, opacity: 1, visible: true },
    },
  });
  assert.equal(domBad.ok, false);
  const domRules = new Set(domBad.findings.map((f) => f.ruleId));
  assert.ok(domRules.has('zero-opacity-key-element'));
  assert.ok(domRules.has('cursor-target-misaligned'));

  const overflowDom = evaluateStageDomMetrics({
    width: 1920,
    height: 1080,
    format: '16:9',
    elements: {
      heroTitle: { x: 200, y: 200, width: 500, height: 80, scrollWidth: 680, clientWidth: 500, opacity: 1, visible: true },
    },
  });
  assert.equal(overflowDom.findings.some((f) => f.ruleId === 'text-container-overflow'), true);

  // Black PNG frame integrity check
  const blackRgba = new Uint8Array(16 * 16 * 4);
  for (let i = 3; i < blackRgba.length; i += 4) blackRgba[i] = 255;
  const blackPng = encodePngRgba(16, 16, blackRgba);
  const integrity = analyzePngFrameIntegrity(blackPng);
  assert.equal(integrity.ok, false);
  assert.equal(integrity.isBlackOrBlank, true);
  assert.equal(integrity.reason, 'solid_black_frame');

  const vlmFail = evaluateVlmQaScorecard({
    composition_and_safe_zones: 1,
    contrast_and_legibility: 4,
    motion_physics_and_pacing: 3,
    world_space_zero_drift: 4,
    anti_ai_slop_and_craft: 2,
  });
  assert.equal(vlmFail.ok, false);
  assert.equal(vlmFail.totalScore, 14);
  assert.equal(vlmFail.failedAxes.length, 1);
  assert.equal(vlmFail.remediationFixes.length, 1);
});

test('5. Audio Mix & Mastering: non-repeating round-robin SFX, loudnorm TP <= -1.2 dBTP, duration/clip/silence audit & pilot -crf 16', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-audio-hard-'));
  try {
    const packDir = path.join(tmpDir, 'pack');
    fs.mkdirSync(packDir, { recursive: true });
    // Even if sfx-pack has only ONE click.wav, round-robin must guarantee adjacent cues never use the same file!
    fs.writeFileSync(path.join(packDir, 'click_01.wav'), synthesizeProceduralWavBuffer('click', { stereo: true, variantIndex: 0 }));

    const resolved = resolveTimelineCuesRoundRobin(
      [
        { timeSec: 0.1, kind: 'click', label: 'c1' },
        { timeSec: 0.9, kind: 'click', label: 'c2' },
        { timeSec: 1.7, kind: 'whoosh', label: 'w1' },
        { timeSec: 2.5, kind: 'pop', label: 'p1' },
        { timeSec: 3.3, kind: 'success', label: 's1' },
      ],
      { outDir: path.join(tmpDir, 'sfx'), sfxPackDir: packDir, preferEarshot: false }
    );
    assert.notEqual(path.normalize(resolved[0].filePath), path.normalize(resolved[1].filePath));
    assert.equal(auditSfxCueVariety(resolved).ok, true);

    // Repeating same file back-to-back must fail auditSfxCueVariety
    const repeatedAudit = auditSfxCueVariety([
      { timeSec: 0.2, kind: 'click', variantIndex: 0, filePath: path.join(packDir, 'click_01.wav') },
      { timeSec: 1.5, kind: 'click', variantIndex: 1, filePath: path.join(packDir, 'click_01.wav') },
    ]);
    assert.equal(repeatedAudit.ok, false);
    assert.ok(repeatedAudit.issues.includes('consecutive_identical_sfx_file'));

    const mix = buildFfmpegMixArgs({
      cueFiles: resolved,
      voiceoverPath: path.join(tmpDir, 'vo.wav'),
      musicPath: path.join(tmpDir, 'music.wav'),
      outputWavPath: path.join(tmpDir, 'master.wav'),
      preset: 'shorts',
      durationSec: 10,
      padToDuration: true,
      truePeakDb: -0.5, // Clamped safely to <= -1.2 dBTP
    });
    assert.equal(mix.targetLufs, -14);
    assert.ok(mix.truePeakDb <= -1.2);
    const fc = mix.args.join(' ');
    assert.match(fc, /sidechaincompress/);
    assert.match(fc, /loudnorm=I=-14:TP=-1\.2/);
    assert.match(fc, /apad=whole_dur=10\.000/);

    // Master track audit: valid vs silent vs desynced
    const goodWav = synthesizeProceduralWavBuffer('riser', { stereo: true, durationSec: 2.0 });
    const goodAudit = auditMasteredAudioTrack(goodWav, { expectedDurationSec: 2.0, maxDesyncSec: 0.25 });
    assert.equal(goodAudit.ok, true);

    const desyncAudit = auditMasteredAudioTrack(goodWav, { expectedDurationSec: 6.0, maxDesyncSec: 0.25 });
    assert.equal(desyncAudit.ok, false);
    assert.ok(desyncAudit.issues.includes('audio_video_duration_desync'));

    const silentSamples = new Int16Array(48000 * 2);
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + silentSamples.byteLength, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(48000, 24);
    header.writeUInt32LE(48000 * 4, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(silentSamples.byteLength, 40);
    const silentWav = Buffer.concat([header, Buffer.from(silentSamples.buffer)]);
    const silentAudit = auditMasteredAudioTrack(silentWav, { expectedDurationSec: 1.0 });
    assert.equal(silentAudit.ok, false);
    assert.ok(silentAudit.issues.includes('silent_master_track'));

    // Pilot CLI & CRF 16 check
    const pilotCli = parseRenderCliArgs(['storyboard.json', '--pilot', '--out', 'pilot.mp4']);
    assert.equal(pilotCli.pilot, true);
    assert.equal(pilotCli.pilotSec, 12);
    assert.equal(pilotCli.scale, 0.5);
    const pilotFf = buildRenderFfmpegArgs({ isPilot: true, quality: 'web', scale: 0.5, fps: 30, outputMp4: 'pilot.mp4' });
    assert.equal(pilotFf.crf, 16);
    assert.ok(pilotFf.args.includes('yuv420p'));
    assert.ok(pilotFf.args.includes('+faststart'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
