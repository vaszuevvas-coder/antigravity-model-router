import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ARCHETYPES,
  FORMATS,
  THEMES,
  buildSyncedMotionSfxCues,
  computeCameraTransform,
  evaluateSpring,
  generateMotionScaffoldHtml,
  getArchetypePresetEvents,
  sampleQuadraticBezierCursor,
} from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { auditSfxCueVariety, extractTimelineAudioCues } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';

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
    const scriptPath = path.resolve('skills/programmatic-video-studio/scripts/motion-rig-kit.mjs');
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, '--scaffold', 'feature-tour', '--format', '9:16', '--theme', 'light-editorial', '--out', outHtml, '--sfx-out', outSfx, '--json'],
      { encoding: 'utf8', windowsHide: true }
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
