import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { generateMotionScaffoldHtml } from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';

function makeMockElement(id, { width = 1920, height = 1080, children = [] } = {}) {
  const attrs = Object.create(null);
  return {
    id,
    style: {},
    children,
    offsetWidth: width,
    offsetHeight: height,
    clientWidth: width,
    clientHeight: height,
    textContent: '',
    parentElement: { clientWidth: 900, clientHeight: 480 },
    setAttribute(k, v) {
      attrs[k] = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width, height, right: width, bottom: height };
    },
    querySelectorAll() {
      return [];
    },
  };
}

function runGeneratedScaffoldRuntime(html, { gsap = null } = {}) {
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length > 0, 'Expected inline <script> block in generated scaffold HTML');
  const scriptCode = scriptMatches[scriptMatches.length - 1][1];

  const tourCardCount = (html.match(/<article class="tour-card">/g) || []).length;
  const elements = new Map([
    ['root', makeMockElement('root', { width: 1920, height: 1080 })],
    ['camera', makeMockElement('camera', { width: 1920, height: 1080 })],
    ['cursor-anchor-pin', makeMockElement('cursor-anchor-pin', { width: 0, height: 0 })],
    ['ui-shell', makeMockElement('ui-shell', { width: 1600, height: 900 })],
    ['hero-title', makeMockElement('hero-title', { width: 900, height: 80 })],
    ['spotlight-scrim', makeMockElement('spotlight-scrim', { width: 1600, height: 900 })],
    ['cta-btn', makeMockElement('cta-btn', { width: 220, height: 64 })],
    ['cta-sheen', makeMockElement('cta-sheen', { width: 220, height: 64 })],
    ['kpi-counter', makeMockElement('kpi-counter', { width: 200, height: 60 })],
    ['cursor', makeMockElement('cursor', { width: 32, height: 32 })],
    ['click-ripple', makeMockElement('click-ripple', { width: 48, height: 48 })],
    ['caption-pill', makeMockElement('caption-pill', { width: 400, height: 48 })],
  ]);

  if (html.includes('id="tour-track"')) {
    const cards = Array.from({ length: tourCardCount }, (_, i) => makeMockElement(`tour-card-${i}`));
    elements.set('tour-track', makeMockElement('tour-track', { width: 1600, height: 400, children: cards }));
  }

  const windowObj = {
    __timelines: undefined,
    __seekAsync: undefined,
  };
  if (gsap) windowObj.gsap = gsap;

  const documentObj = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    Math,
    Number,
    String,
    Array,
    Object,
    Promise,
    console,
    isFinite,
    parseFloat,
    parseInt,
    JSON,
  };

  vm.runInNewContext(scriptCode, sandbox);
  return { window: windowObj, elements };
}

function createGsap3StrictMock() {
  const seekLog = [];
  const gsap = {
    timeline() {
      const tweens = [];
      let curTime = 0;
      const tl = {
        fromTo(target, fromVars, toVars) {
          const duration = Number(toVars.duration) || 1;
          const fromT = Number(fromVars.t) || 0;
          const toT = Number(toVars.t) || duration;
          tweens.push({ target, fromT, toT, duration, onUpdate: toVars.onUpdate });
          // GSAP 3 fromTo immediateRender writes initial value at construction
          target.t = fromT;
          return tl;
        },
        seek(sec, suppressEvents = true) {
          seekLog.push({ sec, suppressEvents });
          curTime = Number(sec) || 0;
          for (const tw of tweens) {
            const p = Math.min(1, Math.max(0, curTime / tw.duration));
            tw.target.t = tw.fromT + (tw.toT - tw.fromT) * p;
            if (!suppressEvents && typeof tw.onUpdate === 'function') {
              tw.onUpdate();
            }
          }
          return tl;
        },
        time(sec, suppressEvents = true) {
          if (sec === undefined) return curTime;
          return tl.seek(sec, suppressEvents);
        },
        duration() {
          return tweens[0]?.duration || 0;
        },
      };
      return tl;
    },
  };
  return { gsap, seekLog };
}

test('AUD-160: generateMotionScaffoldHtml forwards chartData, popups, and annotations to extra archetypes', () => {
  const chartRes = generateMotionScaffoldHtml({
    archetype: 'data-chart-morph',
    format: '16:9',
    chartData: [
      { label: 'Q1 Alpha', value: 18, display: '18ms' },
      { label: 'Q2 Beta', value: 44, display: '44ms' },
      { label: 'Q3 Gamma', value: 91, display: '91ms', highlight: true },
    ],
  });
  assert.ok(chartRes.html.includes('Q1 Alpha'), 'chartData label Q1 Alpha must render');
  assert.ok(chartRes.html.includes('Q3 Gamma'), 'chartData label Q3 Gamma must render');
  assert.ok(chartRes.html.includes('91ms'), 'chartData display 91ms must render');
  assert.equal(chartRes.html.includes('>S1<'), false, 'Fallback S1 bar must not render when chartData is supplied');

  const popupRes = generateMotionScaffoldHtml({
    archetype: 'ui-popup-stack',
    format: '16:9',
    popups: [
      { badge: 'LIVE', title: 'Custom Webhook Sync', meta: 'Latency 12ms', value: '99.9%', accent: true },
      { badge: 'OK', title: 'Cache Warmed', meta: 'RAM buffer ready' },
    ],
  });
  assert.ok(popupRes.html.includes('Custom Webhook Sync'), 'Custom popup title must render');
  assert.ok(popupRes.html.includes('Latency 12ms'), 'Custom popup meta must render');
  assert.ok(popupRes.html.includes('Cache Warmed'), 'Second custom popup must render');

  const calloutRes = generateMotionScaffoldHtml({
    archetype: 'editorial-callout-board',
    format: '16:9',
    annotations: {
      lead: 'Zero-turn slicing beats full reads',
      highlight: '6.4x leaner',
      metricLabel: 'Context Saved',
      metricValue: '-84%',
      takeaway: 'Deterministic RAM pipeline',
    },
  });
  assert.ok(calloutRes.html.includes('Zero-turn slicing beats full reads'), 'Custom annotations.lead must render');
  assert.ok(calloutRes.html.includes('6.4x leaner'), 'Custom annotations.highlight must render');
  assert.ok(calloutRes.html.includes('Context Saved'), 'Custom annotations.metricLabel must render');
  assert.ok(calloutRes.html.includes('-84%'), 'Custom annotations.metricValue must render');
  assert.ok(calloutRes.html.includes('Deterministic RAM pipeline'), 'Custom annotations.takeaway must render');
});

test('AUD-161: ui-popup-stack fallback escapes title/subtitle/visualMetaphor exactly once without double-escaping or XSS', () => {
  const defaultRes = generateMotionScaffoldHtml({
    archetype: 'ui-popup-stack',
    format: '16:9',
  });
  assert.equal(defaultRes.html.includes('&amp;amp;'), false, 'Default subtitle must not be double-escaped as &amp;amp;');
  assert.ok(
    defaultRes.html.includes('<p class="popup-card-meta">Zero-bloat RAM slicing &amp; instant model routing</p>'),
    'Popup fallback meta must contain single-escaped &amp;'
  );

  const customRes = generateMotionScaffoldHtml({
    archetype: 'ui-popup-stack',
    format: '16:9',
    title: 'A & B "Quoted" <script>alert(1)</script>',
    subtitle: "It's fast & safe",
    visualMetaphor: 'Edge & "Safe" <img src=x>',
  });
  assert.equal(customRes.html.includes('<script>alert(1)</script>'), false, 'Raw script tag must never appear');
  assert.equal(customRes.html.includes('<img src=x>'), false, 'Raw img tag must never appear');
  assert.equal(customRes.html.includes('&amp;amp;'), false, 'Ampersand must not be double-escaped');
  assert.equal(customRes.html.includes('&amp;quot;'), false, 'Quote must not be double-escaped');
  assert.equal(customRes.html.includes('&amp;#39;'), false, 'Apostrophe must not be double-escaped');
  assert.equal(customRes.html.includes('&amp;lt;'), false, 'Less-than must not be double-escaped');
  assert.ok(
    customRes.html.includes('<h2 class="popup-card-title">A &amp; B &quot;Quoted&quot; &lt;script&gt;alert(1)&lt;/script&gt;</h2>'),
    'Popup fallback title must be single-escaped'
  );
  assert.ok(
    customRes.html.includes('<p class="popup-card-meta">Edge &amp; &quot;Safe&quot; &lt;img src=x&gt;</p>'),
    'Popup fallback meta must be single-escaped'
  );
  const lint = lintVideoCompositionContent(customRes.html, 'ui-popup-stack-escape.html');
  assert.equal(lint.findings.length, 0, `Expected 0 lint findings, got ${JSON.stringify(lint.findings)}`);
});

test('AUD-159: camera velocity blur is purely deterministic across direct, sequential, reverse, and repeated seeks', async () => {
  const res = generateMotionScaffoldHtml({
    archetype: 'ui-spotlight',
    format: '16:9',
    durationSec: 6.0,
    fps: 30,
  });
  assert.equal(res.html.includes('_prevCam'), false, 'Mutable _prevCam state must be removed');

  // Peak push-in velocity occurs around t = 1.375s (within [0.95, 1.80])
  const targetT = 1.375;
  const dt = 1 / 30;

  // 1. Direct sparse seek: 0 -> targetT
  const direct = runGeneratedScaffoldRuntime(res.html);
  await direct.window.__seekAsync(targetT);
  const directFilter = direct.elements.get('camera').style.filter;
  const directTransform = direct.elements.get('camera').style.transform;
  assert.match(directFilter, /^blur\([0-9.]+px\)$/, `Expected active velocity blur at peak push-in, got "${directFilter}"`);

  // 2. Sequential frame step: (targetT - dt) -> targetT
  const seq = runGeneratedScaffoldRuntime(res.html);
  await seq.window.__seekAsync(targetT - dt);
  await seq.window.__seekAsync(targetT);
  assert.equal(seq.elements.get('camera').style.filter, directFilter, 'Sequential seek blur must match direct seek');
  assert.equal(seq.elements.get('camera').style.transform, directTransform, 'Sequential seek transform must match direct seek');

  // 3. Reverse seek: 4.5s -> targetT
  const rev = runGeneratedScaffoldRuntime(res.html);
  await rev.window.__seekAsync(4.5);
  await rev.window.__seekAsync(targetT);
  assert.equal(rev.elements.get('camera').style.filter, directFilter, 'Reverse seek blur must match direct seek');

  // 4. Repeated seek to same timestamp (e.g. pause / scrub hold)
  await direct.window.__seekAsync(targetT);
  assert.equal(direct.elements.get('camera').style.filter, directFilter, 'Repeated seek to same timestamp must not clear blur');

  // 5. At t = 0, blur must be 'none'
  await direct.window.__seekAsync(0);
  assert.equal(direct.elements.get('camera').style.filter, 'none');
});

test('AUD-162: feature-tour clamps horizontal slide steps to rendered card count so 1-2 card tours stay visible', async () => {
  // 1-card default tour must never shift off-screen (shiftX === 0)
  const oneCardRes = generateMotionScaffoldHtml({
    archetype: 'feature-tour',
    format: '16:9',
  });
  const oneCard = runGeneratedScaffoldRuntime(oneCardRes.html);
  await oneCard.window.__seekAsync(5.0);
  assert.equal(
    oneCard.elements.get('tour-track').style.transform,
    'translate3d(0.00px, 0, 0)',
    '1-card feature-tour must not translate off-screen'
  );

  // 2-card tour must cap at 1 stride (-652px in 16:9, -812px in 9:16)
  const twoCardRes = generateMotionScaffoldHtml({
    archetype: 'feature-tour',
    format: '16:9',
    cards: [
      { title: 'Step 1', label: 'First card' },
      { title: 'Step 2', label: 'Second card' },
    ],
  });
  const twoCard = runGeneratedScaffoldRuntime(twoCardRes.html);
  await twoCard.window.__seekAsync(5.0);
  assert.equal(
    twoCard.elements.get('tour-track').style.transform,
    'translate3d(-652.00px, 0, 0)',
    '2-card 16:9 feature-tour must cap at 1 stride (-652px)'
  );

  // 3-card tour still translates full 2 strides (-1304px in 16:9)
  const threeCardRes = generateMotionScaffoldHtml({
    archetype: 'feature-tour',
    format: '16:9',
    cards: [
      { title: 'Step 1', label: 'First' },
      { title: 'Step 2', label: 'Second' },
      { title: 'Step 3', label: 'Third' },
    ],
  });
  const threeCard = runGeneratedScaffoldRuntime(threeCardRes.html);
  await threeCard.window.__seekAsync(5.0);
  assert.equal(
    threeCard.elements.get('tour-track').style.transform,
    'translate3d(-1304.00px, 0, 0)',
    '3-card 16:9 feature-tour must still traverse 2 strides (-1304px)'
  );
});

test('AUD-158: GSAP timeline bridge updates DOM on seek() even when suppressEvents defaults to true', async () => {
  const res = generateMotionScaffoldHtml({
    archetype: 'ui-spotlight',
    format: '16:9',
    durationSec: 6.0,
    fps: 30,
    gsapSrc: 'https://cdn.example.com/gsap.min.js',
  });
  const { gsap, seekLog } = createGsap3StrictMock();
  const rt = runGeneratedScaffoldRuntime(res.html, { gsap });
  const tl = rt.window.__timelines[res.compositionId];
  assert.ok(tl, 'Expected registered timeline on window.__timelines');

  const initialCameraTransform = rt.elements.get('camera').style.transform;

  // Direct GSAP seek(sec) with default suppressEvents=true (as render-video.mjs / build-video-preview.mjs fallback does)
  tl.seek(2.5);
  const at25Transform = rt.elements.get('camera').style.transform;
  assert.notEqual(
    at25Transform,
    initialCameraTransform,
    'Direct tl.seek(2.5) with default suppressEvents=true must update DOM instead of freezing at t=0'
  );
  assert.notEqual(
    rt.elements.get('spotlight-scrim').style.opacity,
    '0.000',
    'Spotlight scrim must animate when tl.seek(2.5) is called with suppressEvents=true'
  );

  // window.__seekAsync(sec) must also pass suppressEvents=false and update DOM
  await rt.window.__seekAsync(1.5);
  const lastSeek = seekLog[seekLog.length - 1];
  assert.equal(lastSeek.sec, 1.5);
  assert.equal(lastSeek.suppressEvents, false, 'window.__seekAsync must pass suppressEvents=false to registered.seek');
  assert.notEqual(
    rt.elements.get('camera').style.transform,
    at25Transform,
    'window.__seekAsync(1.5) must move camera transform to t=1.5'
  );
});
