import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  compileStoryboardToTargets,
  createSampleStoryboard,
  estimateStoryboardCostAndVram,
  normalizeStoryboardIr,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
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
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
}

function runCompiledStoryboardRuntime(html) {
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length > 0, 'Expected inline <script> block in compiled storyboard HTML');
  const scriptCode = scriptMatches[scriptMatches.length - 1][1];

  const cfgMatch = /const CFG = (\{[\s\S]*?\});/.exec(scriptCode);
  assert.ok(cfgMatch, 'Expected CFG payload in compiled storyboard script');
  const cfg = JSON.parse(cfgMatch[1]);

  const beatEls = cfg.beats.map((b, idx) => {
    const bentoCell = makeMockElement(`b${idx}-cell-0`, { width: 300, height: 180 });
    const el = makeMockElement(`beat-layer-${idx}`, { width: cfg.width, height: cfg.height });
    el.querySelectorAll = (sel) => (sel === '.bento-cell' ? [bentoCell] : []);
    el._bentoCell = bentoCell;
    return el;
  });

  const elements = new Map([
    ['root', makeMockElement('root', { width: cfg.width, height: cfg.height })],
    ['camera', makeMockElement('camera', { width: cfg.width, height: cfg.height })],
    ['cursor-anchor-pin', makeMockElement('cursor-anchor-pin', { width: 0, height: 0 })],
    ['cursor', makeMockElement('cursor', { width: 32, height: 32 })],
    ['click-ripple', makeMockElement('click-ripple', { width: 48, height: 48 })],
    ['caption-pill', makeMockElement('caption-pill', { width: 400, height: 48 })],
  ]);

  const windowObj = {
    __timelines: undefined,
    __seekAsync: undefined,
  };

  const documentObj = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.beat-layer') return beatEls;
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
    Map,
    Set,
    Promise,
    console,
    isFinite,
    parseFloat,
    parseInt,
    JSON,
  };

  vm.runInNewContext(scriptCode, sandbox);
  const tl = windowObj.__timelines?.[cfg.compositionId];
  assert.ok(tl && typeof tl.seek === 'function', 'Expected registered timeline with seek()');
  return { cfg, tl, window: windowObj, elements, beatEls };
}

test('AUD-397: sanitizeOptionalScriptSrc blocks C0 controls, embedded tabs/newlines, and non-http(s) schemes', () => {
  const sample = createSampleStoryboard('product-demo');

  const maliciousInputs = [
    'da\tta:text/javascript,alert(1)',
    '\x00data:text/javascript,alert(1)',
    '\x01javascript:alert(1)',
    'java\nscript:alert(1)',
    'java\rscript:alert(1)',
    'j a v a s c r i p t : alert(1)',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.com/uuid',
    'https:alert(1)',
    'https://cdn.example.com/gsap\t.min.js',
    'https://cdn.example.com/gsap\x7f.min.js',
  ];

  for (const badSrc of maliciousInputs) {
    const res = compileStoryboardToTargets(sample, { formats: ['16:9'], gsapSrc: badSrc });
    assert.equal(res.ok, true);
    assert.equal(
      res.targets['16:9'].html.includes('<script src='),
      false,
      `Expected malicious gsapSrc ${JSON.stringify(badSrc)} to be stripped`
    );
  }

  const validInputs = [
    'https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js',
    'http://localhost:8080/vendor/gsap.min.js',
    './vendor/gsap.min.js',
    '/assets/v1:2/gsap.min.js',
  ];

  for (const goodSrc of validInputs) {
    const res = compileStoryboardToTargets(sample, { formats: ['16:9'], gsapSrc: goodSrc });
    assert.equal(res.ok, true);
    assert.equal(
      res.targets['16:9'].html.includes(`<script src="${goodSrc}"></script>`),
      true,
      `Expected valid gsapSrc ${JSON.stringify(goodSrc)} to be preserved`
    );
  }
});

test('AUD-394: normalizeStoryboardIr and compileStoryboardToTargets preserve string sfx, timeSec cues, and canonical sfxCues', () => {
  const board = {
    meta: {
      id: 'aud-394-sfx-test',
      title: 'SFX Normalization Regression',
      formatArchetype: 'product-demo',
      fps: 30,
    },
    scenes: [
      {
        id: 'beat-string-sfx',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'String SFX Beat',
        visualMetaphor: 'Cards lock into place with distinct staggered sound cues',
        transition: { type: 'cut' },
        sfx: ['scene_impact', 'cursor_click'],
      },
      {
        id: 'beat-timesec-sfx',
        archetype: 'data-viz-morph',
        durationSec: 2.5,
        title: 'TimeSec SFX Beat',
        visualMetaphor: 'Chart curve sweeps with absolute timeSec whoosh cue',
        transition: { type: 'cut' },
        sfx: [
          { offsetSec: null, timeSec: 3.5, kind: 'whoosh', label: 'abs_whoosh' },
          { offsetSec: '', timeSec: 4.1, kind: 'glass_ping', label: 'empty_offset_ping' },
        ],
      },
      {
        id: 'beat-canonical-sfxcues',
        archetype: 'ui-spotlight',
        durationSec: 2.0,
        title: 'Canonical sfxCues Beat',
        visualMetaphor: 'Metric badge locks while legacy sfx array is empty',
        transition: { type: 'cut' },
        sfx: [],
        sfxCues: [{ offsetSec: 0.5, type: 'metric_lock', label: 'canonical_lock' }],
      },
    ],
  };

  const norm = normalizeStoryboardIr(board);
  assert.equal(norm.ok, true);
  assert.deepEqual(norm.storyboard.scenes[0].sfx, norm.storyboard.scenes[0].sfxCues);
  assert.equal(norm.storyboard.scenes[0].sfx[0].type, 'scene_impact');
  assert.equal(norm.storyboard.scenes[0].sfx[0].offsetSec, 0);
  assert.equal(norm.storyboard.scenes[0].sfx[1].type, 'cursor_click');
  assert.equal(norm.storyboard.scenes[0].sfx[1].offsetSec, 0.4);

  assert.equal(norm.storyboard.scenes[1].sfxCues[0].offsetSec, 1.5);
  assert.equal(norm.storyboard.scenes[1].sfxCues[1].offsetSec, 2.1);

  assert.equal(norm.storyboard.scenes[2].sfxCues.length, 1);
  assert.equal(norm.storyboard.scenes[2].sfx.length, 1);
  assert.equal(norm.storyboard.scenes[2].sfxCues[0].type, 'metric_lock');

  const compiled = compileStoryboardToTargets(board, { formats: ['16:9'] });
  assert.equal(compiled.ok, true);

  const cues = compiled.sfxCues;
  assert.ok(
    cues.some((c) => c.timeSec === 0 && c.kind === 'scene_impact'),
    `Expected string cue scene_impact at 0s, got: ${JSON.stringify(cues)}`
  );
  assert.ok(
    cues.some((c) => c.timeSec === 0.4 && c.kind === 'cursor_click'),
    `Expected string cue cursor_click at 0.4s, got: ${JSON.stringify(cues)}`
  );
  assert.ok(
    cues.some((c) => c.timeSec === 3.5 && c.kind === 'whoosh' && c.label === 'abs_whoosh'),
    `Expected timeSec whoosh cue at 3.5s, got: ${JSON.stringify(cues)}`
  );
  assert.ok(
    cues.some((c) => c.timeSec === 4.1 && c.kind === 'glass_ping' && c.label === 'empty_offset_ping'),
    `Expected empty-offsetSec timeSec cue at 4.1s, got: ${JSON.stringify(cues)}`
  );
  assert.ok(
    cues.some((c) => c.timeSec === 5.0 && c.kind === 'success' && c.label === 'canonical_lock'),
    `Expected canonical sfxCues metric_lock (-> success) at 5.0s, got: ${JSON.stringify(cues)}`
  );
  assert.equal(
    cues.some((c) => c.label === 'beat_2'),
    false,
    'Canonical sfxCues must not be replaced by fallback beat_2 pop_out cue'
  );
});

test('AUD-393: estimateStoryboardCostAndVram reads canonical scenes[] IR without requiring legacy beats[]', () => {
  const canonicalIr = {
    meta: { id: 'canonical-cost-ir', fps: 30 },
    scenes: [
      { id: 's1', durationSec: 2.0, tier: 'tier1', broll: { provider: 'none', durationSec: 0 } },
      { id: 's2', durationSec: 3.0, tier: 'tier2', broll: { provider: 'veo-3.1', durationSec: 3.0 } },
      { id: 's3', durationSec: 2.0, tier: 'tier2', broll: { provider: 'comfyui-ltx', durationSec: 2.0 } },
    ],
  };

  const est = estimateStoryboardCostAndVram(canonicalIr);
  assert.equal(est.ok, true);
  assert.equal(est.tier1BeatCount, 1);
  assert.equal(est.tier2BeatCount, 2);
  assert.equal(est.estimatedCloudUsd, 1.2);
  assert.equal(est.peakLocalVramGb, 16);
  assert.equal(est.ollamaPreemptionRequired, true);
  assert.ok(est.warnings.some((w) => w.code === 'comfyui-ltx-frame-modulus'));
  assert.ok(est.warnings.some((w) => w.code === 'ollama-vram-preemption-required'));

  // Legacy beats[] fallback must still work when scenes[] is absent or empty
  const legacyOnly = {
    meta: { id: 'legacy-cost', fps: 30 },
    scenes: [],
    beats: [{ id: 'b1', durationSec: 4.0, broll: { provider: 'runway-gen4.5', durationSec: 4.0 } }],
  };
  const legacyEst = estimateStoryboardCostAndVram(legacyOnly);
  assert.equal(legacyEst.tier2BeatCount, 1);
  assert.equal(legacyEst.estimatedCloudUsd, 0.48);
});

test('AUD-391: non-cut beat boundaries composite outgoing beat underneath with zero blank 1-frame flash', () => {
  const transitionBoard = {
    meta: {
      id: 'aud-391-transitions',
      title: 'Zero Blank Flash Transitions',
      formatArchetype: 'product-demo',
      fps: 30,
    },
    scenes: [
      {
        id: 'b0-intro',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'Beat 0',
        visualMetaphor: 'Opening bento stage',
        transition: { type: 'cut' },
      },
      {
        id: 'b1-cross',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'Beat 1 Cross-Scale',
        visualMetaphor: 'Cross-scale beat',
        transition: { type: 'cross-scale' },
      },
      {
        id: 'b2-wipe',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'Beat 2 Wipe',
        visualMetaphor: 'Directional wipe beat',
        transition: { type: 'directional-wipe' },
      },
      {
        id: 'b3-whip',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'Beat 3 Whip-Pan',
        visualMetaphor: 'Whip-pan beat',
        transition: { type: 'whip-pan' },
      },
      {
        id: 'b4-depth',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'Beat 4 Depth-Zoom',
        visualMetaphor: 'Depth-zoom beat',
        transition: { type: 'depth-zoom' },
      },
      {
        id: 'b5-cut',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'Beat 5 Hard Cut',
        visualMetaphor: 'Hard cut beat',
        transition: { type: 'cut' },
      },
    ],
  };

  const compiled = compileStoryboardToTargets(transitionBoard, { formats: ['16:9'] });
  assert.equal(compiled.ok, true);
  const html = compiled.targets['16:9'].html;
  const lint = lintVideoCompositionContent(html, 'aud-391.html', { strict: true });
  assert.equal(lint.ok, true, `Lint failed: ${JSON.stringify(lint.findings)}`);

  const { cfg, tl, beatEls } = runCompiledStoryboardRuntime(html);

  // Direct seek to every non-cut boundary must show outgoing beat at full opacity underneath
  for (let i = 1; i <= 4; i++) {
    const boundarySec = cfg.beats[i].startSec;
    tl.seek(boundarySec);
    const prevOp = parseFloat(beatEls[i - 1].style.opacity || '0');
    const prevClip = beatEls[i - 1].style.clipPath;
    const prevInternalOp = parseFloat(beatEls[i - 1]._bentoCell.style.opacity || '0');
    assert.equal(prevOp, 1, `Beat ${i - 1} must stay at opacity 1 at boundary t=${boundarySec}s (${cfg.beats[i].transitionType})`);
    assert.equal(prevClip, 'none', `Outgoing beat ${i - 1} must be unclipped at boundary t=${boundarySec}s`);
    assert.ok(prevInternalOp > 0.9, `Outgoing beat ${i - 1} internal content must be populated on direct seek`);
    assert.equal(beatEls[i - 1].style.zIndex, '1');
    assert.equal(beatEls[i].style.zIndex, '2');

    // Mid-transition (localT = 0.1s): both outgoing and incoming are composited
    tl.seek(boundarySec + 0.1);
    const midPrevOp = parseFloat(beatEls[i - 1].style.opacity || '0');
    const midCurrOp = parseFloat(beatEls[i].style.opacity || '0');
    if (cfg.beats[i].transitionType === 'directional-wipe') {
      assert.equal(midPrevOp, 1, 'Outgoing beat stays opaque underneath directional-wipe');
      assert.equal(midCurrOp, 1, 'Incoming beat is opaque while wiping across');
      assert.notEqual(beatEls[i].style.clipPath, 'inset(0 100.00% 0 0)');
    } else {
      assert.ok(midPrevOp > 0.05 && midCurrOp > 0.05, `Expected crossfade overlap at t=${boundarySec + 0.1}s`);
    }

    // After 0.25s transition window: outgoing beat is hidden, incoming is fully opaque
    tl.seek(boundarySec + 0.3);
    assert.equal(parseFloat(beatEls[i - 1].style.opacity || '0'), 0);
    assert.equal(parseFloat(beatEls[i].style.opacity || '0'), 1);
  }

  // Hard cut (beat 5) hides beat 4 immediately and displays beat 5 at opacity 1
  tl.seek(cfg.beats[5].startSec);
  assert.equal(parseFloat(beatEls[4].style.opacity || '0'), 0);
  assert.equal(parseFloat(beatEls[5].style.opacity || '0'), 1);

  // Verify all 4 built-in sample storyboards have a visible beat layer at every 30fps boundary
  for (const archetype of ['viral-shorts', 'product-demo', 'youtube-essay', 'cinema-promo']) {
    const sb = createSampleStoryboard(archetype);
    const res = compileStoryboardToTargets(sb, { formats: ['16:9'] });
    assert.equal(res.ok, true);
    const rt = runCompiledStoryboardRuntime(res.targets['16:9'].html);
    for (const beat of rt.cfg.beats) {
      rt.tl.seek(beat.startSec);
      const maxVisibleOpacity = Math.max(
        ...rt.beatEls
          .filter((el) => el.style.clipPath !== 'inset(0 100.00% 0 0)')
          .map((el) => parseFloat(el.style.opacity || '0'))
      );
      assert.ok(
        maxVisibleOpacity >= 0.4,
        `Blank boundary flash detected in ${archetype} at t=${beat.startSec}s (maxVisibleOpacity=${maxVisibleOpacity})`
      );
    }
  }
});

test('AUD-395: camera velocity blur is pure/seek-deterministic and never blurs beat cuts', () => {
  const board = {
    meta: {
      id: 'aud-395-camera-determinism',
      title: 'Deterministic Pure Camera Blur',
      formatArchetype: 'product-demo',
      fps: 30,
    },
    scenes: [
      {
        id: 'beat-left',
        archetype: 'ui-spotlight',
        durationSec: 2.0,
        title: 'Left Focus',
        visualMetaphor: 'Camera zooms tightly into far left corner',
        targetXNorm: 0.15,
        targetYNorm: 0.18,
        zoom: 1.85,
        transition: { type: 'cut' },
      },
      {
        id: 'beat-right-fast',
        archetype: 'ui-spotlight',
        durationSec: 0.8,
        title: 'Right Fast Push',
        visualMetaphor: 'Camera cuts to far right and pushes in rapidly',
        targetXNorm: 0.85,
        targetYNorm: 0.82,
        zoom: 2.2,
        transition: { type: 'cut' },
      },
    ],
  };

  const compiled = compileStoryboardToTargets(board, { formats: ['16:9'] });
  assert.equal(compiled.ok, true);
  const html = compiled.targets['16:9'].html;
  assert.equal(html.includes('_prevCam'), false, 'Mutable _prevCam state must be removed');

  const dt = 1 / 30;

  // 1. Sequential 30fps stepping across the beat cut at t = 2.0s must NOT blur the cut frame
  const seqRt = runCompiledStoryboardRuntime(html);
  const cutFrameIdx = Math.round(2.0 * 30);
  for (let f = 0; f <= cutFrameIdx; f++) {
    seqRt.tl.seek(f * dt);
  }
  const seqCutTransform = seqRt.elements.get('camera').style.transform;
  const seqCutFilter = seqRt.elements.get('camera').style.filter;
  assert.equal(seqCutFilter, 'none', `Beat cut at t=2.0s must not trigger spurious motion blur, got ${seqCutFilter}`);

  // 2. Direct sparse seek to beat cut t = 2.0s must match sequential stepping bit-for-bit
  const directRt = runCompiledStoryboardRuntime(html);
  directRt.tl.seek(2.0);
  assert.equal(directRt.elements.get('camera').style.transform, seqCutTransform);
  assert.equal(directRt.elements.get('camera').style.filter, seqCutFilter);

  // 3. Peak mid-beat velocity (t = 2.26s on beat 1): direct seek, sequential seek, reverse seek, and double seek must all match
  const fastT = 2.26;
  const rtDirectFast = runCompiledStoryboardRuntime(html);
  rtDirectFast.tl.seek(fastT);
  const directFastTransform = rtDirectFast.elements.get('camera').style.transform;
  const directFastFilter = rtDirectFast.elements.get('camera').style.filter;
  assert.match(directFastFilter, /^blur\(\d+\.\d+px\)$/, `Expected deterministic mid-beat velocity blur at t=${fastT}s, got ${directFastFilter}`);

  // Double-seek same timestamp must NOT clear blur
  rtDirectFast.tl.seek(fastT);
  assert.equal(rtDirectFast.elements.get('camera').style.transform, directFastTransform);
  assert.equal(rtDirectFast.elements.get('camera').style.filter, directFastFilter);

  // Reverse seek from end of beat back to fastT must match identically
  rtDirectFast.tl.seek(2.75);
  rtDirectFast.tl.seek(fastT);
  assert.equal(rtDirectFast.elements.get('camera').style.transform, directFastTransform);
  assert.equal(rtDirectFast.elements.get('camera').style.filter, directFastFilter);

  // Sequential stepping from beat boundary to fastT must match identically
  const rtSeqFast = runCompiledStoryboardRuntime(html);
  for (let t = 2.0; t <= fastT + 1e-6; t += dt) {
    rtSeqFast.tl.seek(Math.min(fastT, t));
  }
  rtSeqFast.tl.seek(fastT);
  assert.equal(rtSeqFast.elements.get('camera').style.transform, directFastTransform);
  assert.equal(rtSeqFast.elements.get('camera').style.filter, directFastFilter);
});
