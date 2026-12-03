import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  buildExtraArchetypeMarkup,
  getExtraArchetypeRuntimeJs,
} from '../skills/programmatic-video-studio/scripts/lib/scene-archetypes.mjs';
import { generateMotionScaffoldHtml } from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  compileStoryboardToTargets,
  createSampleStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import {
  extractDesignTokensFromWorkspace,
  generateDesignMdFromCode,
} from '../skills/ui-ux-design-system/scripts/extract-design-md.mjs';

registerSuiteLifecycle(test);

function extractBarHeights(html) {
  return Array.from(html.matchAll(/data-role="chart-bar"[^>]*style="height:\s*(\d+)%;"/g), (m) => Number(m[1]));
}

function runLiveUiCaptureFrame(focusRect, { t = 2.0, stageW = 1280, stageH = 720 } = {}) {
  const mediaEl = { style: { transform: '' } };
  const focusBox = { style: { strokeDashoffset: '' } };
  const mediaStage = {
    clientWidth: stageW,
    clientHeight: stageH,
    getAttribute(name) {
      if (name === 'data-focus-rect') return JSON.stringify(focusRect);
      return '';
    },
  };
  const documentMock = {
    getElementById() {
      return null;
    },
    querySelector(sel) {
      if (sel === '[data-role="live-media-stage"]') return mediaStage;
      if (sel === '.live-media-el') return mediaEl;
      if (sel === '[data-role="live-focus-box"]') return focusBox;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, p) => a + (b - a) * clamp(p, 0, 1);
  const easeOutCubic = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
  const easeInOutCubic = (x) => {
    const p = clamp(x, 0, 1);
    return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
  };
  const runtimeSrc = getExtraArchetypeRuntimeJs();
  const fn = new Function(
    'document',
    `${runtimeSrc}\nreturn applyExtraArchetypeFrame;`
  );
  const applyFrame = fn(documentMock);
  applyFrame(t, 'live-ui-capture', { clamp, lerp, easeOutCubic, easeInOutCubic });
  return { transform: mediaEl.style.transform, focusOffset: focusBox.style.strokeDashoffset };
}

test('AUD-764: data-chart-morph scales values >100 proportionally, parses unit strings, and ignores null/empty pct', () => {
  const largeMarkup = buildExtraArchetypeMarkup('data-chart-morph', {
    title: 'Latency Drop',
    chartData: [
      { label: 'Before', value: 1200 },
      { label: 'Mid', value: 450 },
      { label: 'After', value: 120 },
    ],
  });
  const largeHeights = extractBarHeights(largeMarkup);
  assert.deepEqual(largeHeights, [86, 32, 14]);

  const mixedMarkup = buildExtraArchetypeMarkup('data-chart-morph', {
    title: 'Units and Null Pct',
    chartData: [
      { label: 'A', value: '25%' },
      { label: 'B', value: '90%' },
      { label: 'C', value: 85, pct: null },
      { label: 'D', value: '1,200ms', pct: '' },
    ],
  });
  const mixedHeights = extractBarHeights(mixedMarkup);
  // maxVal = 1200 -> 25/1200 (14 floor), 90/1200 (14 floor), 85/1200 (14 floor), 1200/1200 (86)
  assert.equal(mixedHeights[3], 86);

  const unitPctMarkup = buildExtraArchetypeMarkup('data-chart-morph', {
    title: 'Percent Strings',
    chartData: [
      { label: 'A', value: '25%' },
      { label: 'B', value: '90%' },
      { label: 'C', value: 85, pct: null },
    ],
  });
  assert.deepEqual(extractBarHeights(unitPctMarkup), [24, 86, 81]);

  const explicitZeroPctMarkup = buildExtraArchetypeMarkup('data-chart-morph', {
    title: 'Explicit Zero Pct',
    chartData: [
      { label: 'Zero', value: 85, pct: 0 },
      { label: 'Full', value: 100 },
    ],
  });
  assert.deepEqual(extractBarHeights(explicitZeroPctMarkup), [14, 86]);

  const metricsMarkup = buildExtraArchetypeMarkup('data-chart-morph', {
    title: 'Metrics Scale',
    metrics: [
      { label: 'Before', value: '1200ms' },
      { label: 'After', value: '240ms' },
    ],
  });
  assert.deepEqual(extractBarHeights(metricsMarkup), [86, 17]);
});

test('AUD-763: ui-popup-stack fallback does not double-escape pre-escaped title, subtitle, or visualMetaphor', () => {
  // Direct call with pre-escaped title/subtitle/visualMetaphor (matching caller contract) and raw eyebrow
  const directMarkup = buildExtraArchetypeMarkup('ui-popup-stack', {
    title: 'Fast &amp; &quot;Smart&quot;',
    subtitle: 'A &lt; B',
    eyebrow: 'Live & <New>',
  });
  assert.equal(directMarkup.includes('&amp;amp;'), false);
  assert.equal(directMarkup.includes('&amp;quot;'), false);
  assert.equal(directMarkup.includes('&amp;lt;'), false);
  assert.ok(directMarkup.includes('<span class="badge-chip" data-steps="true">Live &amp; &lt;New&gt;</span>'));
  assert.ok(directMarkup.includes('<h2 class="popup-card-title">Fast &amp; &quot;Smart&quot;</h2>'));
  assert.ok(directMarkup.includes('<p class="popup-card-meta">A &lt; B</p>'));

  // End-to-end via director-storyboard (which passes pre-escaped title/subtitle/visualMetaphor and no popups)
  const sb = createSampleStoryboard('product-demo');
  const customBeats = [
    {
      id: 'popup-fallback-beat',
      archetype: 'ui-popup-stack',
      durationSec: 3.0,
      eyebrow: 'Step <1>',
      title: 'Fast & "Smart"',
      subtitle: 'A < B',
      visualMetaphor: 'Edge & "Safe" <tag>',
    },
  ];
  sb.scenes = customBeats;
  sb.beats = customBeats;
  const compiled = compileStoryboardToTargets(sb, { formats: ['16:9'], strict: false });
  assert.equal(compiled.ok, true);
  const sbHtml = compiled.targets['16:9'].html;
  assert.equal(sbHtml.includes('&amp;amp;'), false);
  assert.equal(sbHtml.includes('&amp;quot;'), false);
  assert.equal(sbHtml.includes('&amp;lt;'), false);
  assert.ok(sbHtml.includes('<h2 class="popup-card-title">Fast &amp; &quot;Smart&quot;</h2>'));
  assert.ok(sbHtml.includes('<p class="popup-card-meta">Edge &amp; &quot;Safe&quot; &lt;tag&gt;</p>'));
  assert.ok(sbHtml.includes('<span class="badge-chip" data-steps="true">Step &amp;lt;1&amp;gt;</span>') === false);
  assert.ok(sbHtml.includes('<span class="badge-chip" data-steps="true">Step &lt;1&gt;</span>'));

  // End-to-end via motion-rig-kit remains single-escaped
  const rigRes = generateMotionScaffoldHtml({
    archetype: 'ui-popup-stack',
    format: '16:9',
    title: 'Fast & "Smart"',
    subtitle: 'A < B',
  });
  assert.equal(rigRes.html.includes('&amp;amp;'), false);
  assert.ok(rigRes.html.includes('<h2 class="popup-card-title">Fast &amp; &quot;Smart&quot;</h2>'));
  assert.ok(rigRes.html.includes('<p class="popup-card-meta">A &lt; B</p>'));
});

test('AUD-765: live-ui-capture runtime never emits NaN transforms on partial, null, or malformed focusRect', () => {
  const invalidRects = [
    { x: 0.2, y: 0.2, w: 0.5 },
    { x: 0.2, y: 0.2, w: 0.5, h: null },
    { x: 0.2, y: 0.2, w: 0.5, h: '' },
    { x: 0.2, y: 0.2, w: 0.5, h: 0 },
    { x: 'bad', y: 0.2, w: 0.5, h: 0.4 },
    { x: 0.2, y: 0.2, w: true, h: true },
    [0.2, 0.2, 0.5, 0.4],
  ];

  for (const rect of invalidRects) {
    const { transform } = runLiveUiCaptureFrame(rect, { t: 2.0 });
    assert.equal(transform.includes('NaN'), false, `Transform must not contain NaN for ${JSON.stringify(rect)}: ${transform}`);
    assert.equal(transform, 'scale(1.0600)', `Invalid focusRect ${JSON.stringify(rect)} should fall back to scale(1.0600)`);
  }

  // Omitted x/y defaults to 0 with normalized w/h
  const defaultedOrigin = runLiveUiCaptureFrame({ w: 0.5, h: 0.4 }, { t: 2.0 });
  assert.equal(defaultedOrigin.transform.includes('NaN'), false);
  assert.match(defaultedOrigin.transform, /^translate3d\(-?\d+\.\d{2}px, -?\d+\.\d{2}px, 0\) scale\(\d+\.\d{4}\)$/);

  // Negative pixel x with pixel w/h stays in pixel space (not misclassified as normalized)
  const negPixel = runLiveUiCaptureFrame({ x: -20, y: 40, w: 400, h: 300 }, { t: 2.0 });
  assert.equal(negPixel.transform.includes('NaN'), false);
  assert.match(negPixel.transform, /^translate3d\(-?\d+\.\d{2}px, -?\d+\.\d{2}px, 0\) scale\(\d+\.\d{4}\)$/);

  // Pixel w=400 with h=1 stays in pixel space (does not treat h=1 as 100% stageH)
  const mixedPixel = runLiveUiCaptureFrame({ x: 0, y: 0, w: 400, h: 1 }, { t: 2.0 });
  assert.equal(mixedPixel.transform.includes('NaN'), false);
  assert.match(mixedPixel.transform, /scale\(2\.2000\)/);
});

test('AUD-772: extract-design-md avoids quadratic ReDoS and enforces bounded file reads', () => {
  const tmpDir = makeTempDir('wave06-redos-');
  const pathologicalHtml =
    'body '.repeat(60_000) +
    '[data-theme '.repeat(4_000) +
    'cubic-bezier('.repeat(4_000);
  fs.writeFileSync(path.join(tmpDir, 'generated.html'), pathologicalHtml, 'utf8');
  fs.writeFileSync(
    path.join(tmpDir, 'tokens.css'),
    ':root { --bg-canvas: #faf7f2; --accent-primary: #2563eb; }\n',
    'utf8'
  );

  const t0 = performance.now();
  const res = extractDesignTokensFromWorkspace(tmpDir);
  const elapsedMs = performance.now() - t0;

  assert.equal(res.ok, true);
  assert.equal(res.summary.bgCanvas, '#faf7f2');
  assert.equal(res.summary.accentPrimary, '#2563eb');
  assert.ok(elapsedMs < 500, `Expected linear scan under 500ms, took ${elapsedMs.toFixed(1)}ms`);

  // Bounded file read: tokens past the 512 KB cap in a multi-MB bundle must not be read into memory
  const bigDir = makeTempDir('wave06-bigfile-');
  const bigCss =
    ':root { --bg-canvas: #f8fafc; }\n' +
    '/* ' + 'x'.repeat(700_000) + ' */\n' +
    ':root { --accent-primary: #ff00ff; }\n';
  fs.writeFileSync(path.join(bigDir, 'bundle.css'), bigCss, 'utf8');
  const bigRes = extractDesignTokensFromWorkspace(bigDir);
  assert.equal(bigRes.ok, true);
  assert.equal(bigRes.summary.bgCanvas, '#f8fafc');
  assert.notEqual(bigRes.summary.accentPrimary, '#ff00ff', 'Bytes beyond maxFileBytes cap must not be read');
});

test('AUD-771: extract-design-md ignores BEM modifier pseudo-classes, strips comments, and prioritizes :root across files', () => {
  const tmpDir = makeTempDir('wave06-bem-');
  // Sorts alphabetically BEFORE theme.css
  fs.writeFileSync(
    path.join(tmpDir, 'a-components.css'),
    [
      '/* :root { --accent-primary: #ff0000; } */',
      '.btn--primary:hover { background: #1d4ed8; }',
      '.card--surface:focus { outline: 2px solid #2563eb; }',
      '.panel--border:active { border-color: #94a3b8; }',
      'body .btn--primary:hover { color: #ffffff; }',
      '.component-local { --accent-primary: #999999; }',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpDir, 'theme.css'),
    [
      ':root {',
      '  --bg-canvas: #faf7f2;',
      '  --bg-surface: #ffffff;',
      '  --text-primary: #18181b;',
      '  --accent-primary: #2563eb;',
      '  --border-subtle: #e4e4e7;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const extracted = extractDesignTokensFromWorkspace(tmpDir);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.summary.bgCanvas, '#faf7f2');
  assert.equal(extracted.summary.bgSurface, '#ffffff');
  assert.equal(extracted.summary.textPrimary, '#18181b');
  assert.equal(extracted.summary.accentPrimary, '#2563eb');
  assert.equal(extracted.summary.borderSubtle, '#e4e4e7');
  assert.equal(
    extracted.cssVariables.some((v) => v.name === '--primary' || v.value.includes('hover') || v.value.includes('{')),
    false,
    `BEM pseudo-class leaked into cssVariables: ${JSON.stringify(extracted.cssVariables)}`
  );

  const mdRes = generateDesignMdFromCode(tmpDir, { write: false });
  assert.equal(mdRes.ok, true);
  assert.equal(mdRes.markdown.includes('hover {'), false);
  assert.ok(mdRes.markdown.includes('`#2563eb`'));

  // Non-root component custom properties still work in pass 2 without BEM corruption
  const nonRootDir = makeTempDir('wave06-nonroot-');
  fs.writeFileSync(
    path.join(nonRootDir, 'app.css'),
    [
      '.btn--primary:hover { background: #1d4ed8; }',
      '.app-shell { --bg-canvas: #f8fafc; --accent-primary: #0ea5e9; }',
    ].join('\n'),
    'utf8'
  );
  const nonRootRes = extractDesignTokensFromWorkspace(nonRootDir);
  assert.equal(nonRootRes.ok, true);
  assert.equal(nonRootRes.summary.bgCanvas, '#f8fafc');
  assert.equal(nonRootRes.summary.accentPrimary, '#0ea5e9');
  assert.equal(nonRootRes.cssVariables.some((v) => v.name === '--primary'), false);
});
