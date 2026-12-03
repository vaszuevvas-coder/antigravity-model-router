import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARCHETYPES,
  FORMATS,
  THEMES,
  buildSyncedMotionSfxCues,
  computeCameraTransform,
  computeVelocityBlurPx,
  evaluateAnticipationOvershoot,
  evaluateSpring,
  evaluateSquashStretch,
  evaluateStaggerWave,
  generateMotionScaffoldHtml,
  getArchetypePresetEvents,
  sampleQuadraticBezierCursor,
} from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  buildHeadlessChromiumArgs,
  lintVideoCompositionContent,
} from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { auditSfxCueVariety, extractTimelineAudioCues } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';

registerSuiteLifecycle(test);

test('evaluateSpring is deterministic, 0 at t<=0, overshoots underdamped, and converges to 1', () => {
  assert.equal(evaluateSpring(-0.5), 0);
  assert.equal(evaluateSpring(0), 0);
  const mid = evaluateSpring(0.22, { stiffness: 240, damping: 14 });
  assert.ok(mid > 1.0, `Expected spring overshoot > 1.0 at t=0.22s, got ${mid}`);
  assert.equal(evaluateSpring(0.22, { stiffness: 240, damping: 14 }), mid);
  const settled = evaluateSpring(3.0, { stiffness: 240, damping: 14 });
  assert.ok(Math.abs(settled - 1) < 1e-4, `Expected convergence near 1, got ${settled}`);
  assert.equal(evaluateSpring(10), 1);
});

test('computeCameraTransform aligns focal target to anchor and clamps bounds for 16:9 and 9:16', () => {
  const cam16 = computeCameraTransform({
    stageWidth: 1920,
    stageHeight: 1080,
    targetX: 1200,
    targetY: 600,
    zoom: 1.6,
    anchorX: 960,
    anchorY: 540,
    clampToBounds: true,
  });
  assert.equal(cam16.origin, '0 0');
  assert.equal(cam16.scale, 1.6);
  assert.ok(cam16.tx <= 0 && cam16.tx >= 1920 * (1 - 1.6));
  assert.ok(cam16.ty <= 0 && cam16.ty >= 1080 * (1 - 1.6));
  assert.match(cam16.cssTransform, /^translate3d\(-?\d+(?:\.\d+)?px, -?\d+(?:\.\d+)?px, 0\) scale\(1\.6\)$/);

  // Unclamped exact centering check
  const exact = computeCameraTransform({
    stageWidth: 1080,
    stageHeight: 1920,
    targetX: 540,
    targetY: 900,
    zoom: 1.5,
    anchorX: 540,
    anchorY: 960,
    clampToBounds: false,
    rotateX: 4,
    rotateY: -6,
  });
  assert.equal(exact.hudTarget.x, 540);
  assert.equal(exact.hudTarget.y, 960);
  assert.match(exact.cssTransform, /perspective\(1400px\) rotateX\(4deg\) rotateY\(-6deg\)/);
});

test('sampleQuadraticBezierCursor preserves endpoints and curves cleanly at midpoint', () => {
  const p0 = sampleQuadraticBezierCursor({ x: 100, y: 400 }, { x: 700, y: 400 }, 0, { arcHeight: -100 });
  const pMid = sampleQuadraticBezierCursor({ x: 100, y: 400 }, { x: 700, y: 400 }, 0.5, { arcHeight: -100 });
  const p1 = sampleQuadraticBezierCursor({ x: 100, y: 400 }, { x: 700, y: 400 }, 1, { arcHeight: -100 });
  assert.equal(p0.x, 100);
  assert.equal(p0.y, 400);
  assert.equal(pMid.x, 400);
  assert.equal(pMid.y, 350);
  assert.equal(p1.x, 700);
  assert.equal(p1.y, 400);
});

test('buildSyncedMotionSfxCues maps stereo pan and passes auditSfxCueVariety across all archetypes', () => {
  for (const arch of ARCHETYPES) {
    for (const fmt of Object.keys(FORMATS)) {
      const events = getArchetypePresetEvents(arch, fmt);
      const cues = buildSyncedMotionSfxCues(events, { stageWidth: FORMATS[fmt].width });
      assert.ok(cues.length >= 6, `Expected >=6 cues for ${arch} (${fmt})`);
      for (const c of cues) {
        assert.equal(c.stereo, true);
        assert.ok(c.pan >= -0.35 && c.pan <= 0.35);
      }
      const audit = auditSfxCueVariety(cues);
      assert.equal(audit.ok, true, `Variety audit failed for ${arch}/${fmt}: ${JSON.stringify(audit)}`);
    }
  }
});

test('generateMotionScaffoldHtml produces clean, lint-zero, XSS-safe compositions across all 12 presets', () => {
  for (const archetype of ARCHETYPES) {
    for (const format of Object.keys(FORMATS)) {
      for (const theme of Object.keys(THEMES)) {
        const res = generateMotionScaffoldHtml({
          archetype,
          format,
          theme,
          title: 'Demo <script>alert(1)</script>',
          subtitle: 'Fast & crisp',
        });
        assert.equal(res.ok, true);
        assert.equal(res.html.includes('<script>alert(1)</script>'), false);
        assert.equal(res.html.includes('window.__timelines'), true);
        assert.equal(res.html.includes('transform-origin: 0 0;'), true);
        assert.equal(res.html.includes('class="camera-rig"'), true);
        assert.equal(res.html.includes('class="hud-layer"'), true);

        const lint = lintVideoCompositionContent(res.html, `${archetype}-${format}.html`);
        assert.equal(lint.ok, true, `Lint failed for ${archetype}/${format}/${theme}: ${JSON.stringify(lint.findings)}`);
        assert.equal(lint.findings.length, 0, `Expected 0 lint findings for ${archetype}/${format}/${theme}, got ${JSON.stringify(lint.findings)}`);

        const extracted = extractTimelineAudioCues(res.html, `${archetype}.html`);
        assert.ok(extracted.cues.length >= 6, `Expected SFX manifest cues to extract for ${archetype}`);
      }
    }
  }
});

test('motion-rig-kit CLI writes HTML scaffold and SFX cues JSON cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-rig-cli-'));
  try {
    const outHtml = path.join(tmpDir, 'short.html');
    const outSfx = path.join(tmpDir, 'cues.json');
    const scriptPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs'
    );
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, '--scaffold', 'feature-tour', '--format', '9:16', '--theme', 'light-editorial', '--out', outHtml, '--sfx-out', outSfx, '--json'],
      { encoding: 'utf8', timeout: 10000, windowsHide: true }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.format, '9:16');
    assert.equal(parsed.width, 1080);
    assert.equal(parsed.height, 1920);
    assert.equal(parsed.theme, 'light-editorial');
    assert.equal(fs.existsSync(outHtml), true);
    assert.equal(fs.existsSync(outSfx), true);
    const sfxJson = JSON.parse(fs.readFileSync(outSfx, 'utf8'));
    assert.ok(Array.isArray(sfxJson.cues) && sfxJson.cues.length >= 6);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('lintVideoCompositionContent emits soft medium/low warnings for GSAP layout properties and missing transform-origin', () => {
  const sampleHtml = `<!doctype html>
  <div id="root" data-composition-id="zoom-test" data-duration="4">
    <div id="camera"></div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to('#camera', { scale: 1.65, left: 120, duration: 0.8 }, 0.5);
    window.__timelines = { 'zoom-test': tl };
  </script>`;
  const res = lintVideoCompositionContent(sampleHtml, 'zoom-test.html');
  assert.equal(res.ok, true, 'Soft warnings must not break ok:true');
  assert.ok(res.findings.some((f) => f.ruleId === 'gsap-layout-property' && f.severity === 'medium'));
  assert.ok(res.findings.some((f) => f.ruleId === 'camera-missing-transform-origin' && f.severity === 'low'));
});

test('lintVideoCompositionContent detects 3D-tilt 2D projection drift, cursor-badge clutter, and static-screenshot-only stage cleanly', () => {
  const dirtyHtml = `<!doctype html>
  <div id="root" data-composition-id="drift-test" data-duration="5" style="transform-origin:0 0">
    <div id="camera" style="transform: perspective(1400px) rotateY(-8deg) scale(1.4)">
      <img src="shot.png" />
    </div>
    <div class="cursor-badge" id="cursorBadge">Click</div>
  </div>
  <script>
    function stageToHud(sx, sy, cam) { return { x: sx * cam.zoom + cam.tx, y: sy * cam.zoom + cam.ty }; }
    window.__timelines = { 'drift-test': { seek() {} } };
  </script>`;
  const dirtyRes = lintVideoCompositionContent(dirtyHtml, 'drift-test.html');
  assert.equal(dirtyRes.ok, true);
  assert.ok(dirtyRes.findings.some((f) => f.ruleId === 'hud-2d-projection-under-3d-tilt' && f.severity === 'low'));
  assert.ok(dirtyRes.findings.some((f) => f.ruleId === 'cursor-badge-clutter' && f.severity === 'low'));
  assert.ok(dirtyRes.findings.some((f) => f.ruleId === 'static-screenshot-only-stage' && f.severity === 'low'));

  const cleanWorldSpaceHtml = `<!doctype html>
  <div id="root" data-composition-id="clean-cinema" data-duration="5" style="transform-origin:0 0">
    <div id="camera" style="transform: perspective(1400px) rotateY(-8deg) scale(1.4)">
      <video src="live-map.webm"></video>
      <div id="worldHoverRing"></div>
      <div id="cursorAnchorPin"></div>
    </div>
  </div>
  <script>
    function projectPin(el) { return el.getBoundingClientRect(); }
    window.__timelines = { 'clean-cinema': { seek() {} } };
  </script>`;
  const cleanRes = lintVideoCompositionContent(cleanWorldSpaceHtml, 'clean-cinema.html');
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.findings.length, 0, `Expected 0 findings on clean World-Space live video, got ${JSON.stringify(cleanRes.findings)}`);
});

test('12-principles physics helpers are deterministic, bounded, and area-preserving', () => {
  assert.equal(evaluateAnticipationOvershoot(0, 0.55), 0);
  assert.equal(evaluateAnticipationOvershoot(0.55, 0.55), 1);
  const dip = evaluateAnticipationOvershoot(0.04, 0.55);
  assert.ok(dip < 0, `Expected negative anticipation dip, got ${dip}`);
  const peak = evaluateAnticipationOvershoot(0.45, 0.55);
  assert.ok(peak > 1.0, `Expected overshoot > 1.0, got ${peak}`);

  const sq = evaluateSquashStretch(0.8, { maxDeform: 0.14 });
  assert.ok(sq.scaleX > 1 && sq.scaleY < 1);
  assert.ok(Math.abs(sq.scaleX * sq.scaleY - 1) < 0.01, `Expected area preservation, got ${sq.scaleX * sq.scaleY}`);

  assert.equal(evaluateStaggerWave(2, 0.1, { stepSec: 0.06 }), 0);
  assert.ok(evaluateStaggerWave(0, 0.2, { stepSec: 0.06 }) > evaluateStaggerWave(2, 0.2, { stepSec: 0.06 }));
  assert.equal(evaluateStaggerWave(2, 1.0, { stepSec: 0.06, durationSec: 0.45 }), 1);

  assert.equal(computeVelocityBlurPx(0, 5, 1 / 60), 0);
  const blur = computeVelocityBlurPx(0, 40, 1 / 60);
  assert.ok(blur > 0 && blur <= 12, `Expected positive clamped blur, got ${blur}`);
});

test('generated scaffold places click-ripple and anchor pin in World-Space #camera and exposes __seekAsync', () => {
  const res = generateMotionScaffoldHtml({ archetype: 'ui-spotlight', format: '16:9', theme: 'dark-tech-glass' });
  const cameraIdx = res.html.indexOf('<div id="camera"');
  const hudIdx = res.html.indexOf('<div id="hud"');
  const rippleIdx = res.html.indexOf('id="click-ripple"');
  const pinIdx = res.html.indexOf('id="cursor-anchor-pin"');
  assert.ok(cameraIdx > 0 && hudIdx > cameraIdx);
  assert.ok(rippleIdx > cameraIdx && rippleIdx < hudIdx, 'click-ripple must live inside World-Space #camera');
  assert.ok(pinIdx > cameraIdx && pinIdx < hudIdx, 'cursor-anchor-pin must live inside World-Space #camera');
  assert.match(res.html, /getBoundingClientRect\s*\(\)/);
  assert.match(res.html, /window\.__seekAsync\s*=/);
});

test('buildHeadlessChromiumArgs enables WebGL2 SwiftShader and excludes --disable-gpu', () => {
  const args = buildHeadlessChromiumArgs({ outPng: 'C:/tmp/out.png', snapHtml: 'C:/tmp/in.html', width: 1920, height: 1080, profileDir: 'C:/tmp/prof' });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--use-angle=swiftshader'));
  assert.ok(args.includes('--enable-unsafe-swiftshader'));
  assert.ok(args.includes('--enable-webgl'));
  assert.equal(args.includes('--disable-gpu'), false);
});

test('lintVideoCompositionContent bridges anti-slop rules and catches linear hero ease & unbound WebGL', () => {
  const sloppyHtml = `<!doctype html>
  <div id="root" data-composition-id="slop-test" data-duration="5" style="background:#0d1117;color:#00f2fe;transform-origin:0 0">
    <canvas id="gl"></canvas>
    <div id="hero-card" style="transform:scale(0)"></div>
  </div>
  <script>
    const gl = document.getElementById('gl').getContext('webgl2');
    const tl = gsap.timeline({ paused: true });
    tl.to('#hero-card', { x: 200, ease: 'none', duration: 1 });
    window.__timelines = { 'slop-test': tl };
  </script>`;
  const res = lintVideoCompositionContent(sloppyHtml, 'slop-test.html');
  assert.ok(res.findings.some((f) => f.ruleId === 'legacy-preset-clone'));
  assert.ok(res.findings.some((f) => f.ruleId === 'motion-scale-zero'));
  assert.ok(res.findings.some((f) => f.ruleId === 'video-linear-hero-ease'));
  assert.ok(res.findings.some((f) => f.ruleId === 'webgl-missing-seek-uniform'));
});

test('showCursor defaults to true only on ui-spotlight and targets real ctaEl bounds', () => {
  const uiSpot = generateMotionScaffoldHtml({ archetype: 'ui-spotlight', format: '16:9' });
  assert.match(uiSpot.html, /"showCursor":true/);
  assert.match(uiSpot.html, /ctaEl\.getBoundingClientRect\s*\(\)/);

  const webgl = generateMotionScaffoldHtml({ archetype: 'webgl-shader-stage', format: '16:9' });
  assert.match(webgl.html, /"showCursor":false/);

  const forced = generateMotionScaffoldHtml({ archetype: 'editorial-doc-map', format: '16:9', showCursor: true });
  assert.match(forced.html, /"showCursor":true/);
});

test('data-chart-morph, ui-popup-stack, and editorial-callout-board pass lint cleanly with showCursor=false', () => {
  const newArchetypes = [
    { arch: 'data-chart-morph', roleRe: /data-role="chart-bar"[\s\S]*data-role="chart-line"/ },
    { arch: 'ui-popup-stack', roleRe: /data-role="popup-card"[\s\S]*data-role="popup-beam"|data-role="popup-beam"[\s\S]*data-role="popup-card"/ },
    { arch: 'editorial-callout-board', roleRe: /data-role="rough-highlight"[\s\S]*data-role="rough-circle"[\s\S]*data-role="rough-underline"/ },
  ];
  for (const { arch, roleRe } of newArchetypes) {
    assert.ok(ARCHETYPES.includes(arch), `ARCHETYPES missing ${arch}`);
    for (const fmt of ['16:9', '9:16']) {
      const res = generateMotionScaffoldHtml({ archetype: arch, format: fmt, theme: 'light-editorial' });
      assert.equal(res.ok, true);
      assert.match(res.html, /"showCursor":false/);
      assert.match(res.html, roleRe);
      const lint = lintVideoCompositionContent(res.html, `${arch}-${fmt}.html`);
      assert.equal(lint.findings.length, 0, `Lint failed for ${arch}/${fmt}: ${JSON.stringify(lint.findings)}`);
    }
  }
});


