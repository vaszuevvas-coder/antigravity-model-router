import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findHeadlessBrowserExecutable } from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';
import {
  analyzePngFrameIntegrity,
  buildDomProbeExpression,
  deduplicateKeyframes,
  encodePngRgba,
  evaluateStageDomMetrics,
  inspectVideoKeyframes,
} from '../skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs';

registerSuiteLifecycle(test);

function makePatternRgba(width, height, shift = 0) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 23 + y * 11 + shift) & 0xff;
      rgba[idx + 1] = (x * 13 + y * 29 + shift * 2) & 0xff;
      rgba[idx + 2] = (x * 7 + y * 17 + shift * 3) & 0xff;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function makeMockNode({
  id = '',
  classes = [],
  attrs = {},
  rect = { left: 0, top: 0, width: 100, height: 40 },
  style = {},
  parentElement = null,
  children = [],
} = {}) {
  const node = {
    nodeType: 1,
    id,
    classes,
    attrs,
    parentElement,
    children,
    scrollWidth: rect.width,
    scrollHeight: rect.height,
    clientWidth: rect.width,
    clientHeight: rect.height,
    _style: {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflowX: 'visible',
      overflowY: 'visible',
      transform: 'none',
      ...style,
    },
    getBoundingClientRect() {
      return { ...rect };
    },
    matches(singleSel) {
      const s = singleSel.trim();
      if (!s) return false;
      if (s.startsWith('#')) return node.id === s.slice(1);
      if (s.startsWith('.')) return node.classes.includes(s.slice(1));
      const attrMatch = /^\[([\w-]+)="([^"]*)"\]$/.exec(s);
      if (attrMatch) return String(node.attrs[attrMatch[1]] ?? '') === attrMatch[2];
      return false;
    },
    querySelectorAll(sel) {
      const parts = sel.split(',').map((p) => p.trim()).filter(Boolean);
      const out = [];
      const walk = (cur) => {
        for (const ch of cur.children) {
          if (parts.some((p) => ch.matches(p))) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
    querySelector(sel) {
      return node.querySelectorAll(sel)[0] || null;
    },
  };
  for (const ch of children) ch.parentElement = node;
  return node;
}

function runDomProbe(rootNode, { width = 1920, height = 1080 } = {}) {
  const doc = {
    body: rootNode,
    getElementById(id) {
      return rootNode.id === id ? rootNode : rootNode.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return rootNode.querySelector(sel);
    },
    querySelectorAll(sel) {
      return rootNode.querySelectorAll(sel);
    },
  };
  const win = { innerWidth: width, innerHeight: height };
  const getComputedStyle = (el) => el._style;
  const fn = new Function('document', 'window', 'getComputedStyle', `return ${buildDomProbeExpression()};`);
  return fn(doc, win, getComputedStyle);
}

test('AUD-755: analyzePngFrameIntegrity and deduplicateKeyframes handle empty, 32-byte, and corrupt PNG buffers without throwing or losing findings', () => {
  const emptyCheck = analyzePngFrameIntegrity(Buffer.alloc(0));
  assert.equal(emptyCheck.ok, false);
  assert.equal(emptyCheck.isBlackOrBlank, true);
  assert.equal(emptyCheck.reason, 'empty_png_buffer');

  const truncated32 = Buffer.alloc(32, 0x89);
  const truncCheck = analyzePngFrameIntegrity(truncated32);
  assert.equal(truncCheck.ok, false);
  assert.equal(truncCheck.isBlackOrBlank, true);
  assert.equal(truncCheck.reason, 'invalid_png_buffer');

  const corrupt64 = Buffer.alloc(64, 0xab);
  const corruptCheck = analyzePngFrameIntegrity(corrupt64);
  assert.equal(corruptCheck.ok, false);
  assert.equal(corruptCheck.isBlackOrBlank, true);
  assert.equal(corruptCheck.reason, 'invalid_png_buffer');

  const validPngA = encodePngRgba(16, 16, makePatternRgba(16, 16, 5), { filterType: 1 });
  const validPngA2 = encodePngRgba(16, 16, makePatternRgba(16, 16, 5), { filterType: 4 });
  const validPngB = encodePngRgba(16, 16, makePatternRgba(16, 16, 95), { filterType: 2 });

  // Corrupt/empty leading and middle frames must never throw, must preserve findings,
  // and must not poison lastUniqueBuf for subsequent valid frames.
  const dedup = deduplicateKeyframes([
    {
      t: 0,
      pngBuffer: Buffer.alloc(0),
      findings: [{ severity: 'high', ruleId: 'blank-or-black-frame', message: 'empty frame', t: 0 }],
    },
    { t: 0.25, pngBuffer: corrupt64, findings: [{ severity: 'high', ruleId: 'blank-or-black-frame', message: 'corrupt', t: 0.25 }] },
    { t: 0.5, pngBuffer: validPngA, findings: [] },
    { t: 0.75, pngBuffer: truncated32, findings: [] },
    { t: 1.0, pngBuffer: validPngA2, findings: [] },
    { t: 1.5, pngBuffer: validPngB, findings: [] },
  ]);

  assert.equal(dedup.totalFrames, 6);
  assert.equal(dedup.frames[0].isDuplicate, false);
  assert.equal(dedup.frames[0].pngError, 'empty_png_buffer');
  assert.equal(dedup.frames[0].findings.length, 1);
  assert.equal(dedup.frames[0].findings[0].ruleId, 'blank-or-black-frame');

  assert.equal(dedup.frames[1].isDuplicate, false);
  assert.ok(dedup.frames[1].pngError);

  assert.equal(dedup.frames[2].isDuplicate, false);
  assert.equal(dedup.frames[2].pngError, undefined);

  assert.equal(dedup.frames[3].isDuplicate, false);
  assert.equal(dedup.frames[3].pngError, 'invalid_png_buffer');

  assert.equal(dedup.frames[4].isDuplicate, true);
  assert.equal(dedup.frames[4].duplicateOfT, 0.5);

  assert.equal(dedup.frames[5].isDuplicate, false);
  assert.equal(dedup.dedupedCount, 1);
});

test('AUD-756: evaluateStageDomMetrics does not coerce null/undefined canvas metrics to 0 and aligns blank predicate with &&', () => {
  const unreadableCanvases = evaluateStageDomMetrics({
    width: 1920,
    height: 1080,
    format: '16:9',
    canvases: [
      { id: 'tainted-2d', width: 640, height: 360, visible: true, isBlank: false, uniqueColorCount: null, variance: null },
      { id: 'offscreen-gl', width: 640, height: 360, visible: true, uniqueColorCount: undefined, variance: undefined },
      { id: 'subtle-grad', width: 640, height: 360, visible: true, isBlank: false, uniqueColorCount: 1, variance: 3.4 },
      { id: 'isoluminant', width: 640, height: 360, visible: true, isBlank: false, uniqueColorCount: 9, variance: 0.1 },
    ],
  });

  assert.equal(unreadableCanvases.ok, true, `Unexpected findings: ${JSON.stringify(unreadableCanvases.findings)}`);
  assert.equal(unreadableCanvases.findings.some((f) => f.ruleId === 'blank-webgl-canvas'), false);
  assert.equal(unreadableCanvases.metrics.blankCanvasCount, 0);

  const trulyBlank = evaluateStageDomMetrics({
    width: 1920,
    height: 1080,
    format: '16:9',
    canvases: [
      { id: 'uniform-gl', width: 640, height: 360, visible: true, isBlank: false, uniqueColorCount: 1, variance: 0.2 },
    ],
  });
  assert.equal(trulyBlank.ok, false);
  assert.equal(trulyBlank.findings.some((f) => f.ruleId === 'blank-webgl-canvas' && f.elementId === '#uniform-gl'), true);
});

test('AUD-758: buildDomProbeExpression keeps .beat-layer scoping strict and propagates ancestor visibility/opacity', () => {
  // Multi-beat composition: Beat 0 (opacity: 0) has cta-btn; Beat 1 (opacity: 1) does NOT.
  const beat0Cta = makeMockNode({
    id: 'b0-cta-btn',
    attrs: { 'data-role': 'cta-btn' },
    rect: { left: 100, top: 100, width: 180, height: 48 },
    style: { opacity: '1' },
  });
  const beat0Hero = makeMockNode({
    id: 'b0-hero-title',
    classes: ['hero-title'],
    rect: { left: 10, top: 10, width: 400, height: 60 },
    style: { opacity: '1' },
  });
  const beat0 = makeMockNode({
    id: 'beat-layer-0',
    classes: ['beat-layer'],
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    style: { opacity: '0' },
    children: [beat0Hero, beat0Cta],
  });

  const beat1Hero = makeMockNode({
    id: 'b1-hero-title',
    classes: ['hero-title'],
    rect: { left: 220, top: 140, width: 600, height: 80 },
    style: { opacity: '1' },
  });
  const beat1 = makeMockNode({
    id: 'beat-layer-1',
    classes: ['beat-layer'],
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    style: { opacity: '1' },
    children: [beat1Hero],
  });

  const camera = makeMockNode({
    id: 'camera',
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    style: { transform: 'matrix(1.5, 0, 0, 1.5, 0, 0)' },
    children: [
      beat0,
      beat1,
      makeMockNode({
        id: 'cursor-anchor-pin',
        rect: { left: 960, top: 540, width: 1, height: 1 },
        style: { opacity: '0' },
      }),
      makeMockNode({
        id: 'click-ripple',
        rect: { left: 936, top: 516, width: 48, height: 48 },
        style: { opacity: '0.85' },
      }),
    ],
  });

  const hud = makeMockNode({
    id: 'hud',
    children: [
      makeMockNode({
        id: 'cursor',
        rect: { left: 955, top: 536, width: 38, height: 38 },
        style: { opacity: '1' },
      }),
    ],
  });

  const root = makeMockNode({
    id: 'root',
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    children: [camera, hud],
  });

  const snap = runDomProbe(root);
  assert.equal(snap.cameraZoom, 1.5);
  assert.equal(snap.elements.activeBeatVisible, true);
  assert.equal(snap.elements.ctaBtn, null, 'Inactive Beat 0 CTA button must not leak into Beat 1 probe');
  assert.equal(snap.elements.heroTitle.x, 220, 'Hero title must come from active Beat 1');

  const evalRes = evaluateStageDomMetrics({ ...snap, format: '16:9', t: 2.0 });
  assert.equal(evalRes.ok, true, `Unexpected findings: ${JSON.stringify(evalRes.findings)}`);
  assert.equal(evalRes.findings.some((f) => f.ruleId === 'cursor-target-misaligned'), false);

  // When all beat layers are opacity: 0, activeBeatVisible must be false and beat elements null
  beat1._style.opacity = '0';
  const allHiddenSnap = runDomProbe(root);
  assert.equal(allHiddenSnap.elements.activeBeatVisible, false);
  assert.equal(allHiddenSnap.elements.heroTitle, null);
  assert.equal(allHiddenSnap.elements.ctaBtn, null);
  const allHiddenEval = evaluateStageDomMetrics({ ...allHiddenSnap, format: '16:9', t: 2.0 });
  assert.equal(allHiddenEval.ok, false);
  assert.equal(allHiddenEval.findings.some((f) => f.ruleId === 'zero-opacity-key-element'), true);

  // Ancestor opacity & display propagation on document-scoped element
  const hiddenAncestor = makeMockNode({
    id: 'wrapper',
    style: { opacity: '0' },
    children: [
      makeMockNode({
        id: 'caption-pill',
        rect: { left: 200, top: 900, width: 400, height: 60 },
        style: { opacity: '1' },
      }),
    ],
  });
  const halfAncestor = makeMockNode({
    id: 'half-wrap',
    style: { opacity: '0.5' },
    children: [
      makeMockNode({
        id: 'hero-title',
        rect: { left: 200, top: 150, width: 400, height: 60 },
        style: { opacity: '0.5' },
      }),
    ],
  });
  const docRoot = makeMockNode({
    id: 'root',
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    children: [hiddenAncestor, halfAncestor],
  });
  const ancestorSnap = runDomProbe(docRoot);
  assert.equal(ancestorSnap.elements.captionPill.visible, false);
  assert.equal(ancestorSnap.elements.captionPill.opacity, 0);
  assert.equal(ancestorSnap.elements.heroTitle.visible, true);
  assert.equal(ancestorSnap.elements.heroTitle.opacity, 0.25);
});

test('AUD-754: inspectVideoKeyframes fails closed on browser crash/spawn errors and I/O errors while keeping unavailable-browser skip', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-aud754-unit-'));
  try {
    const htmlPath = path.join(tmpDir, 'scene.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body><div id="root"></div></body></html>', 'utf8');

    // Unavailable browser -> legitimate skip
    const skipped = await inspectVideoKeyframes(htmlPath, { browserExe: null, timestampsSec: [0] });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'no_headless_browser');

    // Browser exits immediately with error (using node executable with Chromium flags) -> fail closed
    const crashed = await inspectVideoKeyframes(htmlPath, {
      browserExe: process.execPath,
      timestampsSec: [0],
      timeoutMs: 4000,
    });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.skipped, false);
    assert.ok(crashed.error && crashed.error.length > 0, `Expected error string, got ${JSON.stringify(crashed)}`);

    // File I/O error: outDir points to an existing regular file -> fail closed
    const blockingFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockingFile, 'blocker', 'utf8');
    const ioErr = await inspectVideoKeyframes(htmlPath, {
      browserExe: process.execPath,
      outDir: blockingFile,
      savePngs: true,
      timestampsSec: [0],
    });
    assert.equal(ioErr.ok, false);
    assert.equal(ioErr.skipped, false);
    assert.ok(ioErr.error && ioErr.error.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

test('AUD-757 & AUD-754 (CDP): uncaught seek/probe JS exceptions fail QA and timeoutMs is forwarded to sendCdpCommand', async () => {
  const browserExe = findHeadlessBrowserExecutable();
  assert.ok(browserExe, 'Headless browser executable is required for CDP regression checks');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-aud757-cdp-'));
  try {
    // 1. Uncaught exception in window.__seekAsync
    const seekThrowHtml = path.join(tmpDir, 'seek-throw.html');
    fs.writeFileSync(
      seekThrowHtml,
      `<!doctype html><html><body style="margin:0;background:linear-gradient(135deg,#1e293b,#0ea5e9);">
        <div id="root" style="width:1280px;height:720px;position:relative;">
          <h1 id="hero-title" style="position:absolute;left:120px;top:120px;color:#fff;font-size:48px;">Seek Error Test</h1>
        </div>
        <script>
          window.__seekAsync = async () => { throw new Error('seek_boom_aud757'); };
        </script>
      </body></html>`,
      'utf8'
    );
    const seekRes = await inspectVideoKeyframes(seekThrowHtml, {
      browserExe,
      timestampsSec: [0.5],
      width: 1280,
      height: 720,
      timeoutMs: 10000,
    });
    assert.equal(seekRes.skipped, false);
    assert.equal(seekRes.ok, false);
    assert.equal(
      seekRes.findings.some((f) => f.ruleId === 'runtime-seek-exception' && f.severity === 'high' && f.message.includes('seek_boom_aud757')),
      true,
      `Expected runtime-seek-exception, got ${JSON.stringify(seekRes.findings)}`
    );

    // 2. Uncaught exception during DOM probe execution
    const probeThrowHtml = path.join(tmpDir, 'probe-throw.html');
    fs.writeFileSync(
      probeThrowHtml,
      `<!doctype html><html><body style="margin:0;background:linear-gradient(135deg,#1e293b,#22c55e);">
        <div id="root" style="width:1280px;height:720px;position:relative;">
          <h1 id="hero-title" style="position:absolute;left:120px;top:120px;color:#fff;font-size:48px;">Probe Error Test</h1>
        </div>
        <script>
          window.__seekAsync = async () => {
            document.querySelectorAll = () => { throw new Error('probe_boom_aud757'); };
          };
        </script>
      </body></html>`,
      'utf8'
    );
    const probeRes = await inspectVideoKeyframes(probeThrowHtml, {
      browserExe,
      timestampsSec: [0.5],
      width: 1280,
      height: 720,
      timeoutMs: 10000,
    });
    assert.equal(probeRes.skipped, false);
    assert.equal(probeRes.ok, false);
    assert.equal(
      probeRes.findings.some((f) => f.ruleId === 'dom-probe-exception' && f.severity === 'high' && f.message.includes('probe_boom_aud757')),
      true,
      `Expected dom-probe-exception, got ${JSON.stringify(probeRes.findings)}`
    );

    // 3. Slow seek (>5s hardcoded default) succeeds when timeoutMs > 5000 is forwarded
    const slowSeekHtml = path.join(tmpDir, 'slow-seek.html');
    fs.writeFileSync(
      slowSeekHtml,
      `<!doctype html><html><body style="margin:0;background:linear-gradient(135deg,#0f172a,#38bdf8);">
        <div id="root" style="width:1280px;height:720px;position:relative;">
          <h1 id="hero-title" style="position:absolute;left:140px;top:120px;color:#fff;font-size:48px;">Slow WebGL Frame</h1>
        </div>
        <script>
          window.__seekAsync = () => new Promise((resolve) => setTimeout(resolve, 5300));
        </script>
      </body></html>`,
      'utf8'
    );
    const slowRes = await inspectVideoKeyframes(slowSeekHtml, {
      browserExe,
      timestampsSec: [0],
      width: 1280,
      height: 720,
      timeoutMs: 12000,
    });
    assert.equal(slowRes.skipped, false, `Slow frame should not skip: ${JSON.stringify(slowRes)}`);
    assert.equal(slowRes.ok, true, `Slow frame should pass with timeoutMs=12000: ${JSON.stringify(slowRes.findings)}`);
    assert.equal(slowRes.totalFrames, 1);

    // 4. Hanging seek exceeds timeoutMs and fails closed (ok: false, skipped: false)
    const hangSeekHtml = path.join(tmpDir, 'hang-seek.html');
    fs.writeFileSync(
      hangSeekHtml,
      `<!doctype html><html><body style="margin:0;background:#1e293b;">
        <div id="root" style="width:1280px;height:720px;"></div>
        <script>
          window.__seekAsync = () => new Promise(() => {});
        </script>
      </body></html>`,
      'utf8'
    );
    const hangRes = await inspectVideoKeyframes(hangSeekHtml, {
      browserExe,
      timestampsSec: [0],
      width: 1280,
      height: 720,
      timeoutMs: 4000,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.skipped, false);
    assert.match(String(hangRes.error || ''), /CDP timeout/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
