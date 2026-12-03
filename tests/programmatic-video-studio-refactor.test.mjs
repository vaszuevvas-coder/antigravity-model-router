import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  EXTRA_ARCHETYPES,
  buildExtraArchetypeMarkup,
} from '../skills/programmatic-video-studio/scripts/lib/scene-archetypes.mjs';
import {
  computeFocusRectTransform,
  evaluateBeatTransition,
  evaluateCameraDrift,
  generateMotionScaffoldHtml,
} from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  compileStoryboardToTargets,
  createSampleStoryboard,
  validateStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import {
  analyzeWavBufferAcousticMetrics,
  auditSfxCueVariety,
  auditVoiceoverAudio,
  buildFfmpegMixArgs,
  findSfxPackSample,
  resolveCueAudioAsset,
  synthesizeProceduralWavBuffer,
} from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import {
  buildKeyframeCheckpoints,
  buildRenderFfmpegArgs,
  parseRenderCliArgs,
  runPreRenderGate,
} from '../skills/programmatic-video-studio/scripts/render-video.mjs';

registerSuiteLifecycle(test);

test('cleanCanvas removes hardcoded template placeholders and .window-bar while injecting beat data', () => {
  assert.ok(EXTRA_ARCHETYPES.includes('live-ui-capture'));
  assert.ok(EXTRA_ARCHETYPES.includes('frameless-kinetic'));

  const res = generateMotionScaffoldHtml({
    archetype: 'apple-bento-morph',
    format: '16:9',
    theme: 'tactile-editorial-2026',
    cleanCanvas: true,
    eyebrow: 'Живой поток',
    title: 'Точный фокус на интерфейсе',
    subtitle: 'Без карточного мусора',
    cards: [
      { badge: 'Ядро', value: '12 мс', label: 'Скорость среза' },
      { badge: 'Действие', ctaLabel: 'Запустить анализ' },
    ],
  });

  assert.equal(res.cleanCanvas, true);
  assert.match(res.html, /data-clean-canvas="true"/);
  assert.equal(res.html.includes('<div class="window-bar">'), false);
  for (const banned of ['APPLE BENTO · TACTILE RIG', 'Primary Core', 'Zero Drift', 'Inspect Motion', '60 FPS']) {
    assert.equal(res.html.includes(banned), false, `Found leaked placeholder "${banned}"`);
  }
  assert.match(res.html, /12 мс/);
  assert.match(res.html, /Запустить анализ/);
  assert.match(res.html, /Живой поток/);

  const lint = lintVideoCompositionContent(res.html, 'clean-bento.html');
  assert.equal(lint.ok, true);
  assert.equal(lint.findings.length, 0);
});

test('live-ui-capture and frameless-kinetic render real media slots, focusRect, and frameless typography cleanly', () => {
  const liveMarkup = buildExtraArchetypeMarkup('live-ui-capture', {
    title: 'Реальная запись UI',
    mediaSrc: 'clips/ui-walkthrough.mp4',
    focusRect: { x: 0.2, y: 0.25, w: 0.5, h: 0.4 },
    eyebrow: 'Live UI',
  });
  assert.match(liveMarkup, /<video[^>]+src="clips\/ui-walkthrough\.mp4"/);
  assert.match(liveMarkup, /data-focus-rect=/);
  assert.match(liveMarkup, /ui-shell--frameless/);

  const framelessRes = generateMotionScaffoldHtml({
    archetype: 'frameless-kinetic',
    format: '16:9',
    title: 'Минус треть квоты',
    metrics: [{ value: '-35%', label: 'Токенов за сессию' }],
  });
  assert.equal(lintVideoCompositionContent(framelessRes.html, 'frameless.html').findings.length, 0);
  assert.match(framelessRes.html, /-35%/);

  const drift = evaluateCameraDrift(1.25);
  assert.ok(Number.isFinite(drift.dx) && Number.isFinite(drift.dz));
  const wipe = evaluateBeatTransition(0.5, 'directional-wipe');
  assert.match(wipe.clipPath, /^inset\(/);
  const focusCam = computeFocusRectTransform({ x: 0.2, y: 0.2, w: 0.4, h: 0.4 }, 1920, 1080);
  assert.ok(focusCam.zoom > 1.0);
});

test('validateStoryboard strict mode promotes rhythm, slideshow, and product-demo balance issues to errors', () => {
  const sampleDemo = createSampleStoryboard('product-demo');
  const strictOk = validateStoryboard(sampleDemo, { strict: true });
  assert.equal(strictOk.ok, true, `product-demo sample should pass strict mode: ${JSON.stringify(strictOk.errors)}`);
  assert.ok(strictOk.metrics.contentMix.live_ui >= 0.4);
  assert.ok(strictOk.metrics.contentMix.motion_graphic >= 0.35);
  assert.ok(strictOk.metrics.contentMix.kinetic_type <= 0.25);

  const slideshowBad = {
    meta: { id: 'slideshow-fail', formatArchetype: 'product-demo' },
    voiceover: {
      targetWps: 2.2,
      script: 'Один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать двадцать двадцатьодин двадцатьдва',
    },
    beats: [
      { id: 'b1', archetype: 'editorial-callout-board', durationSec: 3.8, zoom: 1.2, visualMetaphor: 'A' },
      { id: 'b2', archetype: 'editorial-callout-board', durationSec: 2.0, zoom: 1.2, visualMetaphor: 'B' },
      { id: 'b3', archetype: 'editorial-callout-board', durationSec: 2.0, zoom: 1.2, visualMetaphor: 'C' },
    ],
  };
  const nonStrict = validateStoryboard(slideshowBad, { strict: false });
  assert.equal(nonStrict.ok, true);
  assert.ok(nonStrict.warnings.some((w) => w.code === 'slideshow-stagnation'));

  const strictFail = validateStoryboard(slideshowBad, { strict: true });
  assert.equal(strictFail.ok, false);
  assert.ok(strictFail.errors.some((e) => e.code === 'retention-beat-too-long'));
  assert.ok(strictFail.errors.some((e) => e.code === 'slideshow-stagnation'));
  assert.ok(strictFail.errors.some((e) => e.code === 'product-demo-balance-violation'));
  assert.ok(strictFail.errors.some((e) => e.code === 'vo-atempo-exceeded'));

  const compiledFail = compileStoryboardToTargets(slideshowBad, { strict: true });
  assert.equal(compiledFail.ok, false);
});

test('lintVideoCompositionContent detects template-placeholder-leak, repetitive-easing-or-static-hold, and dirty-cinema-chrome', () => {
  const dirtyHtml = `<!doctype html>
  <div id="root" data-composition-id="dirty-1" data-duration="6" data-clean-canvas="true">
    <div class="window-bar"><div class="dots"></div><span>APPLE BENTO · TACTILE RIG</span></div>
    <div id="hero" class="hero">Primary Core</div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to('#hero', { x: 120, duration: 0.6, ease: 'none' });
    tl.to({}, { duration: 3.1 });
    window.__timelines = { 'dirty-1': tl };
  </script>`;
  const res = lintVideoCompositionContent(dirtyHtml, 'dirty.html');
  assert.equal(res.ok, false);
  assert.ok(res.findings.some((f) => f.ruleId === 'template-placeholder-leak' && f.severity === 'high'));
  assert.ok(res.findings.some((f) => f.ruleId === 'dirty-cinema-chrome' && f.severity === 'high'));
  assert.ok(res.findings.some((f) => f.ruleId === 'repetitive-easing-or-static-hold' && f.severity === 'medium'));
});

test('compose-video-sfx forwards stereo/variantIndex/pan/gain, supports --sfx-pack round-robin, and builds 3-bus FFmpeg mix', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-sfx-3bus-'));
  try {
    const packDir = path.join(tmpDir, 'pack');
    fs.mkdirSync(packDir, { recursive: true });
    const wavSample1 = synthesizeProceduralWavBuffer('click', { stereo: true, variantIndex: 0, pan: -0.2 });
    const wavSample2 = synthesizeProceduralWavBuffer('click', { stereo: true, variantIndex: 1, pan: 0.2 });
    fs.writeFileSync(path.join(packDir, 'click_01.wav'), wavSample1);
    fs.writeFileSync(path.join(packDir, 'click_02.wav'), wavSample2);

    const pick0 = findSfxPackSample(packDir, 'click', 0);
    const pick1 = findSfxPackSample(packDir, 'click', 1);
    assert.ok(pick0.endsWith('click_01.wav'));
    assert.ok(pick1.endsWith('click_02.wav'));

    const fromPack = resolveCueAudioAsset(
      { timeSec: 0.5, kind: 'click', label: 'c1', pan: -0.25, gain: 0.85 },
      { outDir: tmpDir, sfxPackDir: packDir, variantIndex: 1, preferEarshot: false }
    );
    assert.equal(fromPack.engine, 'sfx_pack');
    assert.equal(fromPack.stereo, true);
    assert.equal(fromPack.variantIndex, 1);
    assert.equal(fromPack.pan, -0.25);

    const synthStereo = resolveCueAudioAsset(
      { timeSec: 1.2, kind: 'whoosh', label: 'w1', pan: 0.3, gain: 0.7 },
      { outDir: tmpDir, sfxPackDir: packDir, variantIndex: 2, preferEarshot: false }
    );
    assert.equal(synthStereo.engine, 'builtin_pcm_synth');
    assert.equal(synthStereo.stereo, true);
    assert.equal(synthStereo.variantIndex, 2);
    assert.equal(synthStereo.pan, 0.3);
    assert.equal(synthStereo.metrics.channels, 2);

    const voWav = path.join(tmpDir, 'vo.wav');
    fs.writeFileSync(voWav, synthesizeProceduralWavBuffer('riser', { stereo: true, durationSec: 1.5 }));
    const voAudit = auditVoiceoverAudio(voWav, { expectedAtempo: 1.0 });
    assert.equal(voAudit.ok, true);
    assert.equal(auditVoiceoverAudio(voWav, { expectedAtempo: 1.15 }).ok, false);

    const mixShorts = buildFfmpegMixArgs({
      cueFiles: [fromPack, synthStereo],
      voiceoverPath: voWav,
      musicPath: path.join(tmpDir, 'music.wav'),
      outputWavPath: path.join(tmpDir, 'mix.wav'),
      preset: 'shorts',
      durationSec: 10,
    });
    assert.equal(mixShorts.ok, true);
    assert.equal(mixShorts.targetLufs, -14);
    assert.equal(mixShorts.truePeakDb, -1.2);
    const fc = mixShorts.args.join(' ');
    assert.match(fc, /asplit=2\[vo_mix\]\[vo_sc\]/);
    assert.match(fc, /sidechaincompress/);
    assert.match(fc, /afade=t=in/);
    assert.match(fc, /loudnorm=I=-14:TP=-1\.2/);

    const mixCinema = buildFfmpegMixArgs({
      cueFiles: [synthStereo],
      outputWavPath: path.join(tmpDir, 'cinema.wav'),
      preset: 'cinema',
    });
    assert.equal(mixCinema.targetLufs, -16);
    assert.equal(mixCinema.truePeakDb, -1.5);

    // Silent output without --mute must fail in CLI
    const silentHtml = path.join(tmpDir, 'silent.html');
    fs.writeFileSync(silentHtml, '<div id="root" data-composition-id="silent" data-duration="2"></div>', 'utf8');
    let silentFailed = false;
    try {
      execFileSync(
        process.execPath,
        [path.resolve('skills/programmatic-video-studio/scripts/compose-video-sfx.mjs'), '--cues', silentHtml, '--out-dir', tmpDir, '--json'],
        { encoding: 'utf8', windowsHide: true }
      );
    } catch (err) {
      silentFailed = true;
      const parsed = JSON.parse(String(err.stdout || '{}'));
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error, 'silent_output_without_mute');
    }
    assert.equal(silentFailed, true);

    const mutedStdout = execFileSync(
      process.execPath,
      [path.resolve('skills/programmatic-video-studio/scripts/compose-video-sfx.mjs'), '--cues', silentHtml, '--out-dir', tmpDir, '--mute', '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(JSON.parse(mutedStdout).ok, true);
    assert.equal(auditSfxCueVariety([fromPack, synthStereo]).ok, true);
    assert.ok(analyzeWavBufferAcousticMetrics(wavSample1).ok);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('render-video.mjs parses CLI flags, computes even scaled FFmpeg args, and enforces Pre-Render Gate', async () => {
  const cli = parseRenderCliArgs([
    'storyboard.json',
    '--out', 'out.mp4',
    '--format', '9:16',
    '--fps', '60',
    '--quality', 'master',
    '--pilot-sec', '8',
    '--scale', '0.5',
    '--strict',
    '--json',
  ]);
  assert.equal(cli.inputPath, 'storyboard.json');
  assert.equal(cli.format, '9:16');
  assert.equal(cli.fps, 60);
  assert.equal(cli.quality, 'master');
  assert.equal(cli.pilotSec, 8);
  assert.equal(cli.scale, 0.5);
  assert.equal(cli.strict, true);

  const checkpoints = buildKeyframeCheckpoints(8.0, [{ durationSec: 2.5 }, { durationSec: 2.5 }, { durationSec: 3.0 }], 8);
  assert.ok(checkpoints.length >= 6 && checkpoints.length <= 8);
  assert.equal(checkpoints[0], 0);

  const ffPlan = buildRenderFfmpegArgs({
    fps: 60,
    width: 1081,
    height: 1921,
    scale: 0.5,
    quality: 'master',
    audioPath: 'mix.wav',
    outputMp4: 'pilot.mp4',
  });
  assert.equal(ffPlan.outWidth % 2, 0);
  assert.equal(ffPlan.outHeight % 2, 0);
  assert.equal(ffPlan.crf, 16);
  assert.ok(ffPlan.args.includes('image2pipe'));
  assert.ok(ffPlan.args.includes('-movflags'));
  assert.ok(ffPlan.args.includes('+faststart'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-gate-'));
  try {
    const badHtmlPath = path.join(tmpDir, 'bad.html');
    const badHtml = '<div id="root" data-composition-id="bad" data-duration="4" data-clean-canvas="true"><div class="window-bar">Primary Core</div></div><script>window.__timelines={bad:{seek(){}}};</script>';
    fs.writeFileSync(badHtmlPath, badHtml, 'utf8');

    const blocked = await runPreRenderGate({
      htmlPath: badHtmlPath,
      htmlContent: badHtml,
      format: '16:9',
      durationSec: 4,
      force: false,
      browserExe: '',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.stage, 'lint');

    const forced = await runPreRenderGate({
      htmlPath: badHtmlPath,
      htmlContent: badHtml,
      format: '16:9',
      durationSec: 4,
      force: true,
      browserExe: '',
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.forced, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
