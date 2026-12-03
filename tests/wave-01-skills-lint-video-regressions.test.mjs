/**
 * @file wave-01-skills-lint-video-regressions.test.mjs
 * @description Focused regression tests for wave-01-skills P1 findings in lint-video-composition.mjs:
 *   - AUD-111: Chained GSAP .to()/.from() scanning, non-GSAP .from() exclusion, no loop abort on first layout hit
 *   - AUD-108: Static empty-tween hold check (tl.to({}, { duration > 2.5 }))
 *   - AUD-109: scene-text-overload restricted to HTML markup (no raw JS/TS token false positives)
 *   - AUD-110: 9:16 safe-zone lookbehind (ignore padding-top/margin-left/border-width), negative coords, accurate inlineShell line
 *   - AUD-112: captureHtmlTimelineSnapshots strict partial-failure status, runRes.ok check, unlinkSync error reporting, empty timestampsSec
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

import {
  captureHtmlTimelineSnapshots,
  lintPreRenderGate,
  lintVideoCompositionContent,
} from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';

function makeTmpDir(prefix = 'wave01-lint-video-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ============================================================================
// AUD-111: Chained GSAP tweens, non-GSAP .from() exclusion, no early break
// ============================================================================

test('AUD-111: scans chained GSAP tweens without aborting on first layout hit and ignores Array/Buffer/TypedArray.from()', () => {
  const chainedHtml = `<!doctype html>
<html>
<body>
  <div id="root" data-composition-id="chain-demo" data-duration="6" data-sfx="whoosh">
    <div id="hero">Hero</div>
    <div id="card">Card</div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true })
      .to('#hero', { left: 120, ease: 'none', duration: 0.8 })
      .to('#card', { top: 40, duration: 0.6 }, '+=3.5');
    window.__timelines = { 'chain-demo': tl };
  </script>
</body>
</html>`;

  const res = lintPreRenderGate(chainedHtml, 'chain-demo.html');
  assert.equal(res.ok, false);

  const layoutHits = res.findings.filter((f) => f.ruleId === 'gsap-layout-property');
  assert.equal(layoutHits.length, 1, 'must detect gsap-layout-property on chained .to() and deduplicate via reportedLayout');

  assert.equal(
    res.findings.some((f) => f.ruleId === 'video-linear-hero-ease'),
    true,
    'must not abort loop on first layout hit; video-linear-hero-ease must still be reported'
  );
  assert.equal(
    res.findings.some((f) => f.ruleId === 'repetitive-easing-or-static-hold' && /\+=3\.5s/.test(f.message)),
    true,
    'must continue scanning subsequent chained tweens to catch +=3.5 timeline gap'
  );

  const nonGsapFromHtml = `<!doctype html>
<html>
<body>
  <div id="root" data-composition-id="non-gsap-from" data-duration="4" data-sfx="click">
    <div id="hero">Clean Copy</div>
  </div>
  <script>
    const els = document.querySelectorAll('.item');
    const boxes = Array.from(els, (el) => ({ width: el.offsetWidth, height: el.offsetHeight, left: 12, top: 8 }));
    const bytes = Buffer.from(JSON.stringify({ margin: 4, padding: 8 }));
    const u8 = Uint8Array.from([1, 2, 3], (v) => ({ width: v }).width);
    const tl = gsap.timeline({ paused: true });
    tl.to('#hero', { x: 40, duration: 0.6, ease: 'power3.out' });
    window.__timelines = { 'non-gsap-from': tl };
  </script>
</body>
</html>`;

  const cleanRes = lintPreRenderGate(nonGsapFromHtml, 'non-gsap-from.html');
  assert.equal(
    cleanRes.findings.some((f) => f.ruleId === 'gsap-layout-property'),
    false,
    `Array.from / Buffer.from / Uint8Array.from must not trigger gsap-layout-property, got: ${JSON.stringify(cleanRes.findings)}`
  );
  assert.equal(cleanRes.ok, true);
});

// ============================================================================
// AUD-108: Static empty-tween hold check (tl.to({}, { duration > 2.5 }))
// ============================================================================

test('AUD-108: detects static empty-tween holds >2.5s and allows short holds <=2.5s', () => {
  const longHoldHtml = `<!doctype html>
<html>
<body>
  <div id="root" data-composition-id="hold-demo" data-duration="6" data-sfx="hit">
    <div id="hero">Title</div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to('#hero', { x: 60, duration: 0.6, ease: 'power3.out' });
    tl.to({}, { duration: 4.0 });
    window.__timelines = { 'hold-demo': tl };
  </script>
</body>
</html>`;

  const softRes = lintVideoCompositionContent(longHoldHtml, 'hold-demo.html');
  assert.equal(
    softRes.findings.some(
      (f) => f.ruleId === 'repetitive-easing-or-static-hold' && f.severity === 'medium' && /4\.0s > 2\.5s/.test(f.message)
    ),
    true,
    `Expected static empty-tween hold warning, got: ${JSON.stringify(softRes.findings)}`
  );

  const strictRes = lintPreRenderGate(longHoldHtml, 'hold-demo.html');
  assert.equal(strictRes.ok, false);
  assert.equal(
    strictRes.errors.some(
      (f) => f.ruleId === 'repetitive-easing-or-static-hold' && /4\.0s > 2\.5s/.test(f.message)
    ),
    true
  );

  const shortHoldHtml = longHoldHtml.replace('duration: 4.0', 'duration: 1.5');
  const shortRes = lintPreRenderGate(shortHoldHtml, 'hold-ok.html');
  assert.equal(
    shortRes.findings.some((f) => f.ruleId === 'repetitive-easing-or-static-hold'),
    false,
    `Short empty-tween hold (1.5s) must pass, got: ${JSON.stringify(shortRes.findings)}`
  );
  assert.equal(shortRes.ok, true);
});

// ============================================================================
// AUD-109: scene-text-overload must not count raw JS/TS tokens
// ============================================================================

test('AUD-109: Remotion TSX and standalone JS/MJS modules do not trigger scene-text-overload while HTML still enforces word budget', () => {
  const remotionTsx = `
import React from 'react';
import { AbsoluteFill, Sequence, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';

registerSuiteLifecycle(test);

export const HeroPromo: React.FC<{ title?: string }> = ({ title = 'Hello World' }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const progress = spring({ frame, fps, config: { damping: 16, stiffness: 120, mass: 0.9 } });
  const translateY = interpolate(progress, [0, 1], [36, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const opacity = interpolate(frame, [0, 18], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const subtitleOpacity = interpolate(frame, [12, 30], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const badgeScale = interpolate(frame, [6, 24], [0.92, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const bgShift = interpolate(frame, [0, 90], [0, 24], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });

  return (
    <AbsoluteFill style={{ backgroundColor: '#f8fafc', justifyContent: 'center', alignItems: 'center', transformOrigin: '0 0' }}>
      <Sequence from={0} durationInFrames={90}>
        <div style={{ opacity, transform: \`translate3d(0, \${translateY}px, 0) scale(\${badgeScale})\` }}>
          <h1>{title}</h1>
          <p style={{ opacity: subtitleOpacity, transform: \`translate3d(\${bgShift}px, 0, 0)\` }}>Fast Launch</p>
        </div>
      </Sequence>
    </AbsoluteFill>
  );
};
`;

  const remotionRes = lintVideoCompositionContent(remotionTsx, 'src/HeroPromo.tsx');
  assert.equal(remotionRes.mode, 'remotion');
  assert.equal(
    remotionRes.findings.some((f) => f.ruleId === 'scene-text-overload'),
    false,
    `Remotion TSX must not fail scene-text-overload on JS/TS code tokens: ${JSON.stringify(remotionRes.findings)}`
  );
  assert.equal(remotionRes.ok, true);

  const standaloneTimelineMjs = `
export function buildTimeline(gsap, selectors) {
  const rootSelector = selectors.root || '#stage';
  const heroSelector = selectors.hero || '#hero';
  const metricOne = selectors.metricOne || '#m1';
  const metricTwo = selectors.metricTwo || '#m2';
  const metricThree = selectors.metricThree || '#m3';
  const metricFour = selectors.metricFour || '#m4';
  const metricFive = selectors.metricFive || '#m5';
  const tl = gsap.timeline({ paused: true });
  tl.to(rootSelector, { opacity: 1, duration: 0.4, ease: 'power3.out' }, 0);
  tl.to(heroSelector, { y: 0, opacity: 1, duration: 0.6, ease: 'power3.out' }, 0.2);
  tl.to(metricOne, { y: 0, opacity: 1, duration: 0.5, ease: 'power3.out' }, 0.6);
  tl.to(metricTwo, { y: 0, opacity: 1, duration: 0.5, ease: 'power3.out' }, 0.9);
  tl.to(metricThree, { y: 0, opacity: 1, duration: 0.5, ease: 'power3.out' }, 1.2);
  tl.to(metricFour, { y: 0, opacity: 1, duration: 0.5, ease: 'power3.out' }, 1.5);
  tl.to(metricFive, { y: 0, opacity: 1, duration: 0.5, ease: 'power3.out' }, 1.8);
  window.__timelines = { 'module-demo': tl };
  return tl;
}
`;

  const moduleRes = lintVideoCompositionContent(standaloneTimelineMjs, 'src/timeline.mjs');
  assert.equal(moduleRes.mode, 'hyperframes');
  assert.equal(
    moduleRes.findings.some((f) => f.ruleId === 'scene-text-overload'),
    false,
    `Standalone .mjs timeline module must not trigger scene-text-overload: ${JSON.stringify(moduleRes.findings)}`
  );
  assert.equal(moduleRes.ok, true);

  const overloadedHtml = `<!doctype html>
<html>
<body>
  <div id="root" data-composition-id="words-over" data-duration="5">
    <p>${'word '.repeat(95)}</p>
  </div>
</body>
</html>`;
  const htmlRes = lintVideoCompositionContent(overloadedHtml, 'overloaded.html');
  assert.equal(htmlRes.ok, false);
  assert.equal(htmlRes.errors.some((e) => e.ruleId === 'scene-text-overload'), true);
});

// ============================================================================
// AUD-110: 9:16 safe-zone lookbehind, negative coords, and inlineShell line
// ============================================================================

test('AUD-110: 9:16 safe-zone ignores padding-top/margin-left/border-width, catches negative coords, and reports accurate inlineShell line', () => {
  const safeWithHyphenPropsHtml = `<!doctype html>
<html>
<head>
  <style>
    .hero-card {
      padding-top: 24px;
      margin-top: 12px;
      border-top: 2px solid #cbd5e1;
      padding-left: 16px;
      margin-left: 8px;
      border-width: 2px;
      top: 240px;
      left: 64px;
      width: 860px;
    }
  </style>
</head>
<body>
  <div id="root" data-composition-id="safe-9x16" data-width="1080" data-height="1920" data-duration="4" data-sfx="whoosh">
    <div class="hero-card">Safe Portrait Layout</div>
  </div>
</body>
</html>`;

  const safeRes = lintPreRenderGate(safeWithHyphenPropsHtml, 'safe-9x16.html');
  assert.equal(
    safeRes.findings.some((f) => f.ruleId === 'safe-zone-9x16-violation'),
    false,
    `padding-top/margin-left/border-width must not false-positive safe-zone-9x16-violation: ${JSON.stringify(safeRes.findings)}`
  );
  assert.equal(safeRes.ok, true);

  const negCoordsHtml = `<!doctype html>
<html>
<head>
  <style>
    .hero-card {
      top: -60px;
      left: -100px;
      width: 860px;
    }
  </style>
</head>
<body>
  <div id="root" data-composition-id="neg-9x16" data-width="1080" data-height="1920" data-duration="4" data-sfx="whoosh">
    <div class="hero-card">Off-screen Portrait</div>
  </div>
</body>
</html>`;

  const negRes = lintPreRenderGate(negCoordsHtml, 'neg-9x16.html');
  assert.equal(negRes.ok, false);
  const negErr = negRes.errors.find((e) => e.ruleId === 'safe-zone-9x16-violation');
  assert.ok(negErr, 'negative top/left coordinates must trigger safe-zone-9x16-violation');
  assert.match(negErr.message, /left=-100px, top=-60px/);

  const inlineLines = [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <style>',
    '    body { margin: 0; }',
    '    .a { color: #111; }',
    '    .b { color: #222; }',
    '    .c { color: #333; }',
    '    .d { color: #444; }',
    '    .e { color: #555; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <div id="root" data-composition-id="inline-9x16" data-width="1080" data-height="1920" data-duration="4" data-sfx="click">',
    '    <section class="ui-shell" style="padding-top: 12px; top: 40px; left: 64px; width: 860px;">Unsafe Inline</section>',
    '  </div>',
    '</body>',
    '</html>',
  ];
  const expectedSectionLine = inlineLines.findIndex((l) => l.includes('<section class="ui-shell"')) + 1;
  const inlineRes = lintPreRenderGate(inlineLines.join('\n'), 'inline-9x16.html');
  const inlineErr = inlineRes.errors.find((e) => e.ruleId === 'safe-zone-9x16-violation');
  assert.ok(inlineErr, 'unsafe inline ui-shell must trigger safe-zone-9x16-violation');
  assert.equal(
    inlineErr.line,
    expectedSectionLine,
    `inlineShell line number must align with original text (expected L${expectedSectionLine}, got L${inlineErr.line})`
  );
});

// ============================================================================
// AUD-112: captureHtmlTimelineSnapshots partial failures, runRes.ok & unlinkSync
// ============================================================================

test('AUD-112: captureHtmlTimelineSnapshots fails on partial errors, rejects non-zero exit partial PNGs, reports unlinkSync failures, and normalizes empty timestampsSec', () => {
  const tmpDir = makeTmpDir('wave01-aud112-');
  try {
    const htmlFile = path.join(tmpDir, 'comp.html');
    fs.writeFileSync(
      htmlFile,
      '<!doctype html><html><body><div data-composition-id="snap-test">Hello</div></body></html>',
      'utf8'
    );

    const outDirPartial = path.join(tmpDir, 'out-partial');
    const fakePngBytes = Buffer.alloc(256, 0x89);

    // Case 1: t=0 succeeds (status 0 + file), t=1 fails (status 1 EVEN THOUGH partial >100B file written), t=2 times out (status 124)
    const partialRes = captureHtmlTimelineSnapshots(htmlFile, {
      timestampsSec: [0, 1, 2],
      outDir: outDirPartial,
      browserExe: 'mock-browser',
      runBrowserFn: (_exe, args) => {
        const shotArg = args.find((a) => a.startsWith('--screenshot='));
        const outPng = shotArg.slice('--screenshot='.length);
        if (outPng.endsWith('frame-0s.png')) {
          fs.writeFileSync(outPng, fakePngBytes);
          return { ok: true, status: 0, error: null };
        }
        if (outPng.endsWith('frame-1s.png')) {
          // Simulate partial/corrupt output left behind on failed browser exit
          fs.writeFileSync(outPng, fakePngBytes);
          return { ok: false, status: 1, error: null };
        }
        return { ok: false, status: 124, error: null };
      },
    });

    assert.equal(partialRes.ok, false, 'partial snapshot failures must return ok: false');
    assert.equal(partialRes.snapshots.length, 1, 'only t=0 with runRes.ok===true should be accepted');
    assert.equal(partialRes.snapshots[0].t, 0);
    assert.ok(Array.isArray(partialRes.errors) && partialRes.errors.length === 2);
    assert.equal(partialRes.errors[0].t, 1);
    assert.equal(partialRes.errors[1].t, 2);
    assert.equal(partialRes.errors[1].message, 'snapshot_capture_timeout');

    // Case 2: Pre-existing outPng cannot be unlinked (directory at frame-0s.png causes EPERM/EISDIR on unlinkSync)
    const outDirLocked = path.join(tmpDir, 'out-locked');
    fs.mkdirSync(path.join(outDirLocked, 'frame-0s.png'), { recursive: true });
    let browserCalledForLocked = false;
    const lockedRes = captureHtmlTimelineSnapshots(htmlFile, {
      timestampsSec: [0],
      outDir: outDirLocked,
      browserExe: 'mock-browser',
      runBrowserFn: () => {
        browserCalledForLocked = true;
        return { ok: true, status: 0, error: null };
      },
    });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.snapshots.length, 0);
    assert.equal(browserCalledForLocked, false, 'browser must not run when stale outPng cleanup fails');
    assert.ok(Array.isArray(lockedRes.errors) && lockedRes.errors.length === 1);
    assert.match(lockedRes.errors[0].message, /^snapshot_cleanup_failed:/);

    // Case 3: Empty timestampsSec normalizes to [0] and returns ok: true when capture succeeds
    const outDirEmptyTimes = path.join(tmpDir, 'out-empty-times');
    const emptyTimesRes = captureHtmlTimelineSnapshots(htmlFile, {
      timestampsSec: [],
      outDir: outDirEmptyTimes,
      browserExe: 'mock-browser',
      runBrowserFn: (_exe, args) => {
        const shotArg = args.find((a) => a.startsWith('--screenshot='));
        fs.writeFileSync(shotArg.slice('--screenshot='.length), fakePngBytes);
        return { ok: true, status: 0, error: null };
      },
    });
    assert.equal(emptyTimesRes.ok, true);
    assert.equal(emptyTimesRes.snapshots.length, 1);
    assert.equal(emptyTimesRes.snapshots[0].t, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
