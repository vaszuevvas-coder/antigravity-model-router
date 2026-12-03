import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PILOT_HTML_PATH = path.join(REPO_ROOT, 'docs', 'demo', 'showcase-pilot-40s-ru.html');

function extractInlineScript(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.ok(matches.length > 0, `Expected inline <script> in ${htmlPath}`);
  return matches[matches.length - 1][1];
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cls) {
      for (const c of cls) set.add(c);
    },
    remove(...cls) {
      for (const c of cls) set.delete(c);
    },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) {
        set.add(c);
        return true;
      }
      set.delete(c);
      return false;
    },
    contains(c) {
      return set.has(c);
    },
  };
}

function parseTranslate3d(transformStr) {
  const m = /translate3d\(\s*([+-]?\d+(?:\.\d+)?)px\s*,\s*([+-]?\d+(?:\.\d+)?)px/.exec(String(transformStr || ''));
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]) };
}

function parseCameraTransform(transformStr) {
  const s = String(transformStr || '');
  const tr = parseTranslate3d(s);
  const sc = /scale\(\s*([+-]?\d+(?:\.\d+)?)\s*\)/.exec(s);
  const rx = /rotateX\(\s*([+-]?\d+(?:\.\d+)?)deg\s*\)/.exec(s);
  const ry = /rotateY\(\s*([+-]?\d+(?:\.\d+)?)deg\s*\)/.exec(s);
  return {
    tx: tr ? tr.x : NaN,
    ty: tr ? tr.y : NaN,
    zoom: sc ? Number(sc[1]) : NaN,
    tiltX: rx ? Number(rx[1]) : NaN,
    tiltY: ry ? Number(ry[1]) : NaN,
  };
}

function makeMockElement(id, opts = {}) {
  const attrs = Object.assign(Object.create(null), opts.attrs || {});
  const listeners = new Map();
  let _src = opts.src || '';
  const el = {
    id,
    tagName: (opts.tagName || 'DIV').toUpperCase(),
    dataset: {},
    style: {
      setProperty(k, v) {
        this[k] = String(v);
      },
    },
    textContent: '',
    innerHTML: '',
    value: '0',
    offsetWidth: opts.width || 1920,
    offsetHeight: opts.height || 1080,
    classList: makeClassList(opts.classes || []),
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'src') _src = String(v);
    },
    getAttribute(k) {
      if (k === 'src') return _src || (Object.prototype.hasOwnProperty.call(attrs, 'src') ? attrs.src : null);
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    removeAttribute(k) {
      delete attrs[k];
      if (k === 'src') _src = '';
    },
    get src() {
      return _src;
    },
    set src(v) {
      _src = String(v);
      attrs.src = _src;
    },
    getBoundingClientRect() {
      if (id === 'cursorAnchorPin') {
        const pt = parseTranslate3d(el.style.transform) || { x: 0, y: 0 };
        return { left: pt.x, top: pt.y, width: 1, height: 1, right: pt.x + 1, bottom: pt.y + 1 };
      }
      return { left: 0, top: 0, width: el.offsetWidth, height: el.offsetHeight, right: el.offsetWidth, bottom: el.offsetHeight };
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (set) set.delete(fn);
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
  };
  return el;
}

function loadPilotRuntime({ search = '?capture=1' } = {}) {
  const scriptSrc = extractInlineScript(PILOT_HTML_PATH);
  const elMap = new Map();

  const getOrCreateEl = (id) => {
    if (!elMap.has(id)) {
      const isImg = /Img$/.test(id);
      const isVid = /Video$/.test(id);
      const el = makeMockElement(id, { tagName: isImg ? 'IMG' : isVid ? 'VIDEO' : 'DIV' });
      if (isImg) {
        el.complete = true;
        el.decode = () => Promise.resolve();
      }
      if (isVid) {
        el.readyState = 4;
        el.duration = 6;
        el.currentTime = 0;
        el.load = () => {};
      }
      elMap.set(id, el);
    }
    return elMap.get(id);
  };

  for (const id of [
    'root',
    'cameraRig',
    'auroraA',
    'auroraB',
    'ideWindowBox',
    'cockpitFrameBox',
    'cockpitImg',
    'heroCockpitImg',
    'mapImg',
    'cockpitVideo',
    'heroCockpitVideo',
    'mapVideo',
    'outroBgVideo',
    'cursorAnchorPin',
    'cinemaSubBar',
    'hoverRing',
    'hudCursor',
    'cursorArrowSvg',
    'cursorHandSvg',
    'clickRipple',
    'clickRippleOuter',
    'spotlightScrim',
    'spotlightCard',
    'spotlightSheen',
    'spotKicker',
    'spotVal',
    'spotLabel',
    'cutFlashLayer',
    'codeLaserBar',
    'codeLaserTag',
    'mapRadarPulseA',
    'mapRadarPulseB',
    'ideEditorFileLabel',
    'ideTreeConfig',
    'ideTreeServer',
    'ideTreePlugin',
    'btnPlayPause',
    'timeScrub',
    'ctlClock',
  ]) {
    getOrCreateEl(id);
  }

  const documentObj = {
    body: { classList: makeClassList() },
    activeElement: null,
    getElementById(id) {
      return getOrCreateEl(id);
    },
    querySelectorAll(sel) {
      if (sel === '.scene-view') {
        return [...elMap.values()].filter((e) => e.id && e.id.startsWith('view'));
      }
      return [];
    },
    querySelector() {
      return null;
    },
  };

  const windowObj = {
    innerWidth: 1920,
    innerHeight: 1080,
    location: { search },
    document: documentObj,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(fn) {
      return setTimeout(() => fn(Date.now()), 0);
    },
    cancelAnimationFrame(id) {
      clearTimeout(id);
    },
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    URLSearchParams,
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(scriptSrc, sandbox, { filename: PILOT_HTML_PATH });

  const timeline = windowObj.__timelines['tunnel-showcase-8m'];
  assert.ok(timeline && typeof timeline.seek === 'function', 'Expected tunnel-showcase-8m timeline');

  const seekSceneP = (sceneStartSec, sceneDurSec, p) => {
    timeline.seek(sceneStartSec + p * sceneDurSec);
  };

  return {
    timeline,
    seekSceneP,
    el: getOrCreateEl,
    camera: () => parseCameraTransform(getOrCreateEl('cameraRig').style.transform),
    anchorPt: () => parseTranslate3d(getOrCreateEl('cursorAnchorPin').style.transform),
  };
}

// Scene timing constants from docs/demo/showcase-pilot-40s-ru.html
const S01_START = 0;
const S01_DUR = 19.51;
const S02_START = 19.51;
const S02_DUR = 19.84;

test('AUD-943: non-cut camera keyframes hold k0 across segment and arrive smoothly at k1 without zoom snap', () => {
  const rt = loadPilotRuntime();

  // s02 kf[2] (atP=0.28, zoom=1.96, tiltY=-4.5, btnPanelWorkspace) -> kf[3] (atP=0.48, zoom=1.92, tiltY=+3, topRamLivePill)
  // During cs[1] click window [0.30..0.41], camera must still hold kf[2] (btnPanelWorkspace), NOT already pan to kf[3].
  rt.seekSceneP(S02_START, S02_DUR, 0.35);
  const camHold = rt.camera();
  assert.ok(
    camHold.zoom >= 1.96 && camHold.zoom <= 2.02,
    `Expected camera to hold kf[2] zoom (~1.96..2.02) at s02 p=0.35, got ${camHold.zoom}`
  );
  assert.ok(
    camHold.tiltY < -4.0,
    `Expected camera tiltY to remain on kf[2] (-4.5deg) at s02 p=0.35 before pan, got ${camHold.tiltY}`
  );

  // Across non-cut boundary p=0.48, zoom and position must be continuous (no 2.8% holdProgress snap).
  rt.seekSceneP(S02_START, S02_DUR, 0.4799);
  const camBeforeBoundary = rt.camera();
  rt.seekSceneP(S02_START, S02_DUR, 0.48);
  const camAtBoundary = rt.camera();
  assert.ok(
    Math.abs(camAtBoundary.zoom - camBeforeBoundary.zoom) < 0.01,
    `Expected continuous zoom across s02 p=0.48 (no 2.8% snap): before=${camBeforeBoundary.zoom}, at=${camAtBoundary.zoom}`
  );
  assert.ok(
    Math.abs(camAtBoundary.zoom - 1.92) < 0.005,
    `Expected exact arrival at kf[3] zoom=1.92 at s02 p=0.48, got ${camAtBoundary.zoom}`
  );
  assert.ok(
    Math.abs(camAtBoundary.tx - camBeforeBoundary.tx) < 5 && Math.abs(camAtBoundary.ty - camBeforeBoundary.ty) < 5,
    `Expected continuous camera translation across s02 p=0.48: before=(${camBeforeBoundary.tx},${camBeforeBoundary.ty}), at=(${camAtBoundary.tx},${camAtBoundary.ty})`
  );

  // s01 kf[3] (atP=0.44, zoom=1.72) -> kf[4] (atP=0.56, zoom=1.24): close-up must hold through p=0.50
  rt.seekSceneP(S01_START, S01_DUR, 0.50);
  const s01CloseUp = rt.camera();
  assert.ok(
    s01CloseUp.zoom >= 1.72,
    `Expected s01 kf[3] close-up to hold zoom >= 1.72 at p=0.50, got ${s01CloseUp.zoom}`
  );

  // s02 kf[4] (atP=0.68, zoom=1.60) -> kf[5] (atP=0.80, zoom=1.16): close-up must hold through p=0.74
  rt.seekSceneP(S02_START, S02_DUR, 0.74);
  const s02MapCloseUp = rt.camera();
  assert.ok(
    s02MapCloseUp.zoom >= 1.60,
    `Expected s02 kf[4] map close-up to hold zoom >= 1.60 at p=0.74, got ${s02MapCloseUp.zoom}`
  );

  // s02 kf[6] (atP=0.85, zoom=1.54, fx=460, ide_cockpit) -> kf[7] (atP=1.0, zoom=1.12, fx=960):
  // close-up AND optical rack-focus (blurring cockpitFrameBox) must stay active through p=0.93.
  rt.seekSceneP(S02_START, S02_DUR, 0.93);
  const s02IdeCloseUp = rt.camera();
  assert.ok(
    s02IdeCloseUp.zoom >= 1.54,
    `Expected s02 kf[6] ide_cockpit close-up to hold zoom >= 1.54 at p=0.93, got ${s02IdeCloseUp.zoom}`
  );
  assert.match(
    rt.el('cockpitFrameBox').style.filter,
    /blur\(/,
    `Expected ide_cockpit rack-focus blur on cockpitFrameBox at s02 p=0.93, got "${rt.el('cockpitFrameBox').style.filter}"`
  );
  assert.equal(rt.el('ideWindowBox').style.filter, 'none');

  // Exact cut boundary p === kfs[i+1].atP must evaluate the NEW segment (k0.cut punch-in 1.04x, holdProgress=0),
  // not the previous segment at holdProgress=1 (1.028x).
  // (s01 startSec=0 so (0.64 * 19.51) / 19.51 === 0.64 exact in IEEE-754.)
  rt.seekSceneP(S01_START, S01_DUR, 0.64);
  const camAtCut = rt.camera();
  assert.ok(
    Math.abs(camAtCut.zoom - 1.76 * 1.04) < 0.005,
    `Expected s01 p=0.64 exact cut boundary to evaluate new segment kf[5] with 1.04x cut punch (${(1.76 * 1.04).toFixed(4)}), got ${camAtCut.zoom}`
  );
  rt.seekSceneP(S01_START, S01_DUR, 0.44);
  const camAtCut44 = rt.camera();
  assert.ok(
    Math.abs(camAtCut44.zoom - 1.72 * 1.04) < 0.005,
    `Expected s01 p=0.44 exact cut boundary to evaluate new segment kf[3] with 1.04x cut punch (${(1.72 * 1.04).toFixed(4)}), got ${camAtCut44.zoom}`
  );

  // End of scene p=1.0 must land continuously on last keyframe zoom=1.12
  rt.seekSceneP(S02_START, S02_DUR, 0.9999);
  const camNearEnd = rt.camera();
  rt.seekSceneP(S02_START, S02_DUR, 1.0);
  const camAtEnd = rt.camera();
  assert.ok(
    Math.abs(camAtEnd.zoom - 1.12) < 0.005 && Math.abs(camAtEnd.zoom - camNearEnd.zoom) < 0.01,
    `Expected smooth landing at s02 p=1.0 (zoom=1.12): nearEnd=${camNearEnd.zoom}, end=${camAtEnd.zoom}`
  );
});

test('AUD-944: cursorScript, hoverRing, and ripples do not bleed across viewSwitches or render before first action startP', () => {
  const rt = loadPilotRuntime();

  const assertCursorHidden = (label) => {
    assert.equal(rt.el('hudCursor').style.opacity, '0', `${label}: hudCursor must be hidden`);
    assert.equal(rt.el('hoverRing').style.opacity, '0', `${label}: hoverRing must be hidden`);
    assert.equal(rt.el('clickRipple').style.opacity, '0', `${label}: clickRipple must be hidden`);
    assert.equal(rt.el('clickRippleOuter').style.opacity, '0', `${label}: clickRippleOuter must be hidden`);
  };

  // 1. Before first action startP (p=0.13..0.15) in both scenes: cursor must be hidden, not rendered at (880, 620)
  rt.seekSceneP(S01_START, S01_DUR, 0.14);
  assertCursorHidden('s01 p=0.14 (before cs[0].startP=0.15)');

  rt.seekSceneP(S02_START, S02_DUR, 0.14);
  assertCursorHidden('s02 p=0.14 (before cs[0].startP=0.15)');

  // 2. Across hard viewSwitches, previous view's cursor/hoverRing must not bleed into new view before next action startP
  // s01: project_map (0.44) -> ide_cockpit (0.64), map:hubNodeScreen ended at 0.58 (+0.12 = 0.70), next action cs[2] starts at 0.68
  rt.seekSceneP(S01_START, S01_DUR, 0.65);
  assertCursorHidden('s01 p=0.65 (ide_cockpit after project_map cut, before cs[2].startP=0.68)');
  rt.seekSceneP(S01_START, S01_DUR, 0.675);
  assertCursorHidden('s01 p=0.675 (ide_cockpit before cs[2].startP=0.68)');

  // s02: hero_cockpit (0.28) -> project_map (0.68), cockpit:topRamLivePill ended at 0.59 (+0.12 = 0.71), next action cs[3] starts at 0.70
  rt.seekSceneP(S02_START, S02_DUR, 0.69);
  assertCursorHidden('s02 p=0.69 (project_map after hero_cockpit cut, before cs[3].startP=0.70)');

  // s02: project_map (0.68) -> ide_cockpit (0.85), map:hubNodeScreen ended at 0.81 (+0.12 = 0.93), next action cs[4] starts at 0.87
  rt.seekSceneP(S02_START, S02_DUR, 0.86);
  assertCursorHidden('s02 p=0.86 (ide_cockpit after project_map cut, before cs[4].startP=0.87)');

  // 3. First action in a new viewSwitch segment must NOT inherit fromPt from an action in a previous viewSwitch
  // s02 cs[3] starts at 0.70 (endP=0.81, moveStartP ~ 0.793), so at p=0.70 uMove=0 -> stage point must be default (880, 620),
  // NOT cockpit:topRamLivePill from the previous hero_cockpit viewSwitch.
  rt.seekSceneP(S02_START, S02_DUR, 0.70);
  assert.equal(rt.el('hudCursor').style.opacity, '1', 's02 p=0.70: cs[3] should now be active');
  const mapEntryPt = rt.anchorPt();
  assert.deepEqual(
    mapEntryPt,
    { x: 880, y: 620 },
    `s02 p=0.70: first action in project_map must start from default (880,620), not previous cockpit view; got ${JSON.stringify(mapEntryPt)}`
  );

  // s02 cs[4] starts at 0.87 (endP=0.96, moveStartP ~ 0.943), so at p=0.87 uMove=0 -> must start from (880, 620), not map:hubNodeScreen.
  rt.seekSceneP(S02_START, S02_DUR, 0.87);
  assert.equal(rt.el('hudCursor').style.opacity, '1', 's02 p=0.87: cs[4] should now be active');
  const ideEntryPt = rt.anchorPt();
  assert.deepEqual(
    ideEntryPt,
    { x: 880, y: 620 },
    `s02 p=0.87: first action in ide_cockpit must start from default (880,620), not previous map view; got ${JSON.stringify(ideEntryPt)}`
  );

  // 4. Positive check: consecutive actions inside the SAME viewSwitch segment (s02 hero_cockpit: cs[1] -> cs[2])
  // MUST still chain fromPt from cs[1] (cockpit:btnPanelWorkspace) and render hoverRing on arrival.
  rt.seekSceneP(S02_START, S02_DUR, 0.41);
  assert.equal(rt.el('hudCursor').style.opacity, '1', 's02 p=0.41: cs[1] active on btnPanelWorkspace');
  assert.equal(rt.el('hoverRing').style.opacity, '1', 's02 p=0.41: hoverRing visible on btnPanelWorkspace');
  assert.equal(rt.el('cursorHandSvg').style.display, 'block', 's02 p=0.41: hand cursor visible on btnPanelWorkspace');
  const btnWorkspacePt = rt.anchorPt();

  rt.seekSceneP(S02_START, S02_DUR, 0.49);
  assert.equal(rt.el('hudCursor').style.opacity, '1', 's02 p=0.49: cs[2] active in same hero_cockpit view');
  const cs2StartPt = rt.anchorPt();
  assert.ok(
    Math.abs(cs2StartPt.x - btnWorkspacePt.x) < 1 && Math.abs(cs2StartPt.y - btnWorkspacePt.y) < 1,
    `s02 p=0.49: cs[2] in same viewSwitch must inherit fromPt from cs[1] ${JSON.stringify(btnWorkspacePt)}, got ${JSON.stringify(cs2StartPt)}`
  );
});
