/**
 * @file wave3-scripts-p1-regressions.test.mjs
 * @description Focused regression tests for wave-03-scripts P1 findings in capture-showcase-8m-media.mjs:
 *   - AUD-957: Sidecar auth token env vars isolated and expectedToken='' passed to startSidecarPanel
 *   - AUD-960: --clips-only skips Cockpit PNG capture and fails fast without existing manifest.json
 *   - AUD-959: Settings safety rects and cockpit_safety_open switch to setSettingsTopView('safety')
 *   - AUD-956: pgSelectNodeById used across all 4 map/clip stages before custom camera offsets
 *   - AUD-958: Path A->B lens capture invokes pgQueryGraphPath() in both map_lens_path and Clip 2
 */

import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  activateBlastLensAndSelectHubInPage,
  activateClipOrbitBlastInPage,
  activatePathLensInPage,
  buildSidecarPanelStartOptions,
  captureSettingsCockpitSequence,
  createIsolatedSidecarAppClass,
  focusHubNodeInPage,
  focusTopSymbolNodeInPage,
  isolateCaptureEnv,
  resolveCaptureExecutionPlan,
  restoreCaptureEnv,
  shouldSkipCockpitSnap,
} from '../scripts/capture-showcase-8m-media.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CAPTURE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'capture-showcase-8m-media.mjs');

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {}
}

function evalInMockCdpPage(ctx, fn, ...args) {
  const expr = `(${fn.toString()})(...${JSON.stringify(args)})`;
  return vm.runInContext(expr, ctx);
}

// ============================================================================
// AUD-957: Sidecar token env var isolation & expectedToken: ''
// ============================================================================

test('AUD-957: isolateCaptureEnv clears sidecar tokens, restoreCaptureEnv restores them, and isolated panel allows /api/state under host SIDECAR_TOKEN', async () => {
  const fakeEnv = {
    TUNNEL_TEST_STATE_PATH: '/orig/state.json',
    TUNNEL_TEST_ISOLATE_INSTALLED: undefined,
    SIDECAR_TOKEN: 'host-token-123',
    ANTIGRAVITY_SIDECAR_UI_TOKEN: 'host-ui-token-456',
  };
  const saved = isolateCaptureEnv(fakeEnv, {
    statePath: '/iso/state.json',
    cacheDir: '/iso/cache',
  });
  assert.equal(fakeEnv.TUNNEL_TEST_STATE_PATH, '/iso/state.json');
  assert.equal(fakeEnv.TUNNEL_CACHE_DIR, '/iso/cache');
  assert.equal(fakeEnv.TUNNEL_TEST_ISOLATE_INSTALLED, '1');
  assert.equal('SIDECAR_TOKEN' in fakeEnv, false, 'SIDECAR_TOKEN must be deleted during capture');
  assert.equal(
    'ANTIGRAVITY_SIDECAR_UI_TOKEN' in fakeEnv,
    false,
    'ANTIGRAVITY_SIDECAR_UI_TOKEN must be deleted during capture'
  );

  restoreCaptureEnv(fakeEnv, saved);
  assert.equal(fakeEnv.TUNNEL_TEST_STATE_PATH, '/orig/state.json');
  assert.equal('TUNNEL_CACHE_DIR' in fakeEnv, false);
  assert.equal('TUNNEL_TEST_ISOLATE_INSTALLED' in fakeEnv, false);
  assert.equal(fakeEnv.SIDECAR_TOKEN, 'host-token-123');
  assert.equal(fakeEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN, 'host-ui-token-456');

  const SidecarAppCls = createIsolatedSidecarAppClass();
  const startOpts = buildSidecarPanelStartOptions(SidecarAppCls);
  assert.equal(startOpts.expectedToken, '', 'startSidecarPanel must receive explicit expectedToken: ""');
  assert.equal(startOpts.port, 0);
  assert.equal(startOpts.SidecarAppClass, SidecarAppCls);

  // Live sidecar check: even when host env has SIDECAR_TOKEN / ANTIGRAVITY_SIDECAR_UI_TOKEN set,
  // buildSidecarPanelStartOptions() disables token enforcement so headless Chromium /api/* requests succeed.
  const tmpDir = mkTempDir('amr-aud957-');
  const isoStatePath = path.join(tmpDir, 'router-state.json');
  const isoCacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(isoCacheDir, { recursive: true });
  fs.writeFileSync(
    isoStatePath,
    fs.readFileSync(path.join(REPO_ROOT, 'router-state.json'), 'utf8'),
    'utf8'
  );

  const origRealEnv = {
    TUNNEL_TEST_STATE_PATH: process.env.TUNNEL_TEST_STATE_PATH,
    TUNNEL_CACHE_DIR: process.env.TUNNEL_CACHE_DIR,
    TUNNEL_TEST_ISOLATE_INSTALLED: process.env.TUNNEL_TEST_ISOLATE_INSTALLED,
    SIDECAR_TOKEN: process.env.SIDECAR_TOKEN,
    ANTIGRAVITY_SIDECAR_UI_TOKEN: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
  };
  let app = null;
  let leakyApp = null;
  try {
    process.env.TUNNEL_TEST_STATE_PATH = isoStatePath;
    process.env.TUNNEL_CACHE_DIR = isoCacheDir;
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
    process.env.SIDECAR_TOKEN = 'host-active-sidecar-secret';
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'host-active-ui-secret';

    // Counterfactual: omitting expectedToken while host SIDECAR_TOKEN is set causes 403 Forbidden origin
    leakyApp = await startSidecarPanel({ port: 0, SidecarAppClass: createIsolatedSidecarAppClass() });
    const leakyOrigin = `http://127.0.0.1:${leakyApp.port}`;
    const leakyRes = await fetch(`${leakyOrigin}/api/state?sections=none`, {
      method: 'GET',
      headers: {
        Origin: leakyOrigin,
        'x-router-panel': 'antigravity-v37',
      },
    });
    assert.equal(leakyRes.status, 403, 'Without expectedToken:"", host SIDECAR_TOKEN rejects /api/state with 403');
    await leakyApp.close();
    leakyApp = null;

    // Fixed path: buildSidecarPanelStartOptions passes expectedToken: '' so headless Chromium /api/* succeeds
    app = await startSidecarPanel(buildSidecarPanelStartOptions(createIsolatedSidecarAppClass()));
    const origin = `http://127.0.0.1:${app.port}`;
    const res = await fetch(`${origin}/api/state?sections=none`, {
      method: 'GET',
      headers: {
        Origin: origin,
        'x-router-panel': 'antigravity-v37',
      },
    });
    assert.equal(
      res.status,
      200,
      `Expected /api/state HTTP 200 without token when expectedToken='', got ${res.status}`
    );
    const body = await res.json();
    assert.ok(body && typeof body.state === 'object', 'GET /api/state must return state payload');
  } finally {
    try {
      await leakyApp?.close?.();
    } catch {}
    try {
      await app?.close?.();
    } catch {}
    restoreCaptureEnv(process.env, origRealEnv);
    rmTempDir(tmpDir);
  }

  // Verify main() wires isolateCaptureEnv, buildSidecarPanelStartOptions, and restoreCaptureEnv
  const src = fs.readFileSync(CAPTURE_SCRIPT_PATH, 'utf8');
  const mainBody = src.slice(src.indexOf('async function main()'));
  assert.match(mainBody, /isolateCaptureEnv\(process\.env,/);
  assert.match(mainBody, /startSidecarPanel\(buildSidecarPanelStartOptions\(/);
  assert.match(mainBody, /restoreCaptureEnv\(process\.env,\s*prevEnv\)/);
});

// ============================================================================
// AUD-960: --clips-only skips Cockpit PNG capture & fails fast without manifest
// ============================================================================

test('AUD-960: --clips-only fails fast without manifest.json, skips Cockpit/Map PNG capture, and guards snapCockpit', () => {
  const tmpOut = mkTempDir('amr-aud960-');
  try {
    // 1. Missing manifest.json -> fail fast before touching disk or launching browser
    assert.throws(
      () => resolveCaptureExecutionPlan(['node', 'script.mjs', '--clips-only'], tmpOut),
      /--clips-only.*manifest\.json/i
    );

    // 2. Contradictory flags -> fail fast
    assert.throws(
      () => resolveCaptureExecutionPlan(['node', 'script.mjs', '--clips-only', '--states-only'], tmpOut),
      /--clips-only.*--states-only/i
    );

    // 3. Existing manifest.json -> --clips-only preserves states and skips Cockpit + Map PNG capture
    const existing = {
      generatedAt: '2026-01-01T00:00:00.000Z',
      states: {
        cockpit_auto_ws: 'states/cockpit_auto_ws.png',
        map_folders: 'states/map_folders.png',
      },
      rects: { 'cockpit:safetyPresetGroup': { x: 10, y: 20, w: 100, h: 30, cx: 60, cy: 35 } },
      clips: { clip_map_orbit_blast: { path: 'clips/clip_map_orbit_blast.mp4', durationSec: 6, fps: 30 } },
    };
    fs.writeFileSync(path.join(tmpOut, 'manifest.json'), JSON.stringify(existing), 'utf8');

    const clipsPlan = resolveCaptureExecutionPlan(['node', 'script.mjs', '--clips-only'], tmpOut);
    assert.equal(clipsPlan.clipsOnlyMode, true);
    assert.equal(clipsPlan.shouldCleanOutRoot, false);
    assert.equal(clipsPlan.shouldCaptureCockpitStates, false);
    assert.equal(clipsPlan.shouldCaptureMapStates, false);
    assert.deepEqual(clipsPlan.existingManifest.states, existing.states);
    assert.deepEqual(clipsPlan.existingManifest.rects, existing.rects);

    // 4. --states-only still captures Cockpit & Map states and preserves existing clips
    const statesPlan = resolveCaptureExecutionPlan(['node', 'script.mjs', '--states-only'], tmpOut);
    assert.equal(statesPlan.statesOnlyMode, true);
    assert.equal(statesPlan.shouldCleanOutRoot, false);
    assert.equal(statesPlan.shouldCaptureCockpitStates, true);
    assert.equal(statesPlan.shouldCaptureMapStates, true);
    assert.deepEqual(statesPlan.existingManifest.clips, existing.clips);

    // 5. Full run cleans OUT_ROOT and captures everything
    const fullPlan = resolveCaptureExecutionPlan(['node', 'script.mjs'], tmpOut);
    assert.equal(fullPlan.shouldCleanOutRoot, true);
    assert.equal(fullPlan.shouldCaptureCockpitStates, true);
    assert.equal(fullPlan.shouldCaptureMapStates, true);
    assert.equal(fullPlan.existingManifest, null);

    // 6. snapCockpit guard must skip in BOTH clipsOnlyMode and composerClipOnlyMode
    assert.equal(shouldSkipCockpitSnap({ clipsOnlyMode: true, composerClipOnlyMode: false }), true);
    assert.equal(shouldSkipCockpitSnap({ clipsOnlyMode: false, composerClipOnlyMode: true }), true);
    assert.equal(shouldSkipCockpitSnap({ clipsOnlyMode: false, composerClipOnlyMode: false }), false);

    // 7. Verify main() wires resolveCaptureExecutionPlan, shouldSkipCockpitSnap, and block guards
    const src = fs.readFileSync(CAPTURE_SCRIPT_PATH, 'utf8');
    const mainBody = src.slice(src.indexOf('async function main()'));
    assert.match(mainBody, /resolveCaptureExecutionPlan\(process\.argv,\s*OUT_ROOT\)/);
    assert.match(mainBody, /if\s*\(\s*shouldSkipCockpitSnap\(\{\s*clipsOnlyMode,\s*composerClipOnlyMode\s*\}\)\s*\)\s*return;/);
    assert.match(mainBody, /if\s*\(\s*shouldCaptureCockpitStates\s*\)\s*\{/);
    assert.match(mainBody, /if\s*\(\s*shouldCaptureMapStates\s*\)\s*\{/);
  } finally {
    rmTempDir(tmpOut);
  }
});

// ============================================================================
// AUD-959: Settings safety sub-tab switched before safety rects & safety_open
// ============================================================================

test('AUD-959: captureSettingsCockpitSequence switches to safety sub-tab before collecting safety rects and snapping cockpit_safety_open, then returns to profile', async () => {
  const uiState = {
    fullTab: 'cockpit',
    settingsView: 'profile',
    safetyContoursOpen: false,
    uiLanguage: 'ru',
    uiScale: 'auto',
  };

  const ctx = vm.createContext({
    setTimeout: (fn) => {
      fn();
      return 0;
    },
    setPanelFullTab(tab) {
      uiState.fullTab = tab;
    },
    setSettingsTopView(view) {
      uiState.settingsView = view;
    },
    toggleInlineSection(id) {
      if (id === 'safetyContoursSection') {
        uiState.safetyContoursOpen = !uiState.safetyContoursOpen;
      }
    },
    async setUiLanguage(lang) {
      uiState.uiLanguage = lang;
    },
    applyPanelUiScaleDom(scale) {
      uiState.uiScale = scale;
    },
  });

  const cdp = {
    async evaluate(fn, ...args) {
      return await evalInMockCdpPage(ctx, fn, ...args);
    },
  };

  const collectedRects = {};
  const rectMap = {
    '#settingsLanguageGroup': { view: 'profile', rect: { x: 24, y: 120, w: 320, h: 38, cx: 184, cy: 139 } },
    '#settingsLanguageGroup [data-lang="ru"]': { view: 'profile', rect: { x: 24, y: 120, w: 160, h: 38, cx: 104, cy: 139 } },
    '#settingsLanguageGroup [data-lang="en"]': { view: 'profile', rect: { x: 184, y: 120, w: 160, h: 38, cx: 264, cy: 139 } },
    '#safetyPresetGroup': { view: 'safety', rect: { x: 24, y: 210, w: 340, h: 36, cx: 194, cy: 228 } },
    '#safetyContoursSection .tune-section-head': { view: 'safety', rect: { x: 24, y: 270, w: 420, h: 34, cx: 234, cy: 287 } },
  };

  // Mimics collectDomRects(): elements hidden by body[data-settings-view] CSS have 0x0 rects and are skipped
  const collectCockpitRects = async (selectorsMap) => {
    for (const [key, sel] of Object.entries(selectorsMap)) {
      const entry = rectMap[sel];
      if (!entry) continue;
      if (uiState.fullTab === 'settings' && uiState.settingsView === entry.view) {
        collectedRects[key] = { ...entry.rect };
      }
    }
  };

  const snapshots = [];
  const snapCockpit = async (key) => {
    snapshots.push({ key, ...uiState });
  };

  await captureSettingsCockpitSequence({ cdp, collectCockpitRects, snapCockpit });

  // Both profile language rects AND safety rects must be collected (non-empty)
  assert.ok(collectedRects['cockpit:settingsLanguageGroup'], 'cockpit:settingsLanguageGroup rect must be collected');
  assert.ok(collectedRects['cockpit:langRuBtn'], 'cockpit:langRuBtn rect must be collected');
  assert.ok(collectedRects['cockpit:langEnBtn'], 'cockpit:langEnBtn rect must be collected');
  assert.ok(collectedRects['cockpit:safetyPresetGroup'], 'cockpit:safetyPresetGroup rect must be collected on safety view');
  assert.ok(collectedRects['cockpit:safetyContoursBtn'], 'cockpit:safetyContoursBtn rect must be collected on safety view');

  const byKey = Object.fromEntries(snapshots.map((s) => [s.key, s]));
  assert.deepEqual(
    snapshots.map((s) => s.key),
    ['cockpit_tab_settings', 'cockpit_safety_open', 'cockpit_settings_en', 'cockpit_scale_115']
  );

  assert.equal(byKey.cockpit_tab_settings.settingsView, 'profile');
  assert.equal(byKey.cockpit_tab_settings.safetyContoursOpen, false);

  assert.equal(
    byKey.cockpit_safety_open.settingsView,
    'safety',
    'cockpit_safety_open must be snapped while body[data-settings-view="safety"] is active'
  );
  assert.equal(byKey.cockpit_safety_open.safetyContoursOpen, true);

  assert.equal(
    byKey.cockpit_settings_en.settingsView,
    'profile',
    'cockpit_settings_en must switch back to profile view'
  );
  assert.equal(byKey.cockpit_settings_en.safetyContoursOpen, false);
  assert.equal(byKey.cockpit_settings_en.uiLanguage, 'en');

  assert.equal(byKey.cockpit_scale_115.settingsView, 'profile');
  assert.equal(byKey.cockpit_scale_115.uiLanguage, 'ru');
  assert.equal(byKey.cockpit_scale_115.uiScale, '115');

  // Cleanup restores auto scale and cockpit tab
  assert.equal(uiState.uiScale, 'auto');
  assert.equal(uiState.fullTab, 'cockpit');
});

// ============================================================================
// AUD-956: pgSelectNodeById used across all 4 map/clip stages before cam offsets
// ============================================================================

test('AUD-956: all 4 map/clip stages call pgSelectNodeById (never pgSelectNode) and preserve custom camera offsets', async () => {
  const src = fs.readFileSync(CAPTURE_SCRIPT_PATH, 'utf8');
  assert.doesNotMatch(src, /\bpgSelectNode\s*\(/, 'Must not call non-existent pgSelectNode()');
  assert.doesNotMatch(src, /typeof\s+pgSelectNode\b/, 'Must not check typeof pgSelectNode');
  assert.match(src, /typeof\s+pgSelectNodeById\s*===\s*'function'/);

  const hubId = 'packages/vite/src/node/config.ts';
  const hubNode = { id: hubId, x: 300, y: 200, inDeg: 18, outDeg: 7, isFolder: false };
  const otherNode = { id: 'packages/vite/src/node/cli.ts', x: 100, y: 80, inDeg: 2, outDeg: 5, isFolder: false };
  const symTop = { id: 'sym:resolveConfig', x: 420, y: 160, inDeg: 11, outDeg: 6 };
  const symLow = { id: 'sym:helper', x: 150, y: 90, inDeg: 1, outDeg: 1 };

  const selectLog = [];
  let tooltipTarget = null;
  let drawCalls = 0;

  const pgState = {
    nodes: [hubNode, otherNode],
    nodeById: new Map([
      [hubId, hubNode],
      [otherNode.id, otherNode],
    ]),
    selectedNodeId: '',
    lens: 'arch',
    camX: 0,
    camY: 0,
    camScale: 1,
    width: 1440,
    height: 840,
    blastFileWaveMap: new Map(),
  };

  function recomputeBlast() {
    if (pgState.lens === 'blast' && pgState.selectedNodeId) {
      pgState.blastFileWaveMap = new Map([
        [pgState.selectedNodeId, 0],
        [otherNode.id, 1],
      ]);
    } else {
      pgState.blastFileWaveMap = new Map();
    }
  }

  const ctx = vm.createContext({
    pgState,
    setTimeout: (fn) => {
      fn();
      return 0;
    },
    document: {
      getElementById: (id) =>
        id === 'projectGraphCanvas' ? { getBoundingClientRect: () => ({ left: 10, top: 20 }) } : null,
    },
    // Real UI exposes pgSelectNodeById (which centers camX/camY on the node) — NOT pgSelectNode!
    pgSelectNodeById(nodeId) {
      const node = pgState.nodeById.get(nodeId);
      if (!node) return;
      selectLog.push(nodeId);
      pgState.selectedNodeId = node.id;
      pgState.camX = node.x;
      pgState.camY = node.y;
      recomputeBlast();
    },
    async pgSetLens(lens) {
      pgState.lens = lens;
      recomputeBlast();
    },
    pgUpdateHoverTooltip(node, sx, sy) {
      tooltipTarget = node ? { id: node.id, sx, sy } : null;
    },
    pgDrawGraph() {
      drawCalls += 1;
    },
  });

  // Stage 1: focusHubNodeInPage selects hub BEFORE setting camX = hub.x - 40
  const hubInfo = evalInMockCdpPage(ctx, focusHubNodeInPage);
  assert.equal(pgState.selectedNodeId, hubId);
  assert.equal(hubInfo?.hubId, hubId);
  assert.equal(pgState.camX, hubNode.x - 40, 'Custom camX offset (-40) must not be clobbered by pgSelectNodeById');
  assert.equal(pgState.camY, hubNode.y);
  assert.ok(pgState.camScale >= 1.65);
  assert.equal(tooltipTarget?.id, hubId);
  assert.ok(drawCalls >= 1);

  // Stage 2: activateBlastLensAndSelectHubInPage populates blastFileWaveMap
  pgState.selectedNodeId = '';
  pgState.blastFileWaveMap = new Map();
  await evalInMockCdpPage(ctx, activateBlastLensAndSelectHubInPage, hubId);
  assert.equal(pgState.lens, 'blast');
  assert.equal(pgState.selectedNodeId, hubId);
  assert.ok(
    pgState.blastFileWaveMap.size >= 2,
    'Blast wave must be computed when hub is selected via pgSelectNodeById'
  );

  // Stage 3: focusTopSymbolNodeInPage selects highest-degree symbol BEFORE camX = hub.x - 40
  pgState.nodes = [symLow, symTop];
  pgState.nodeById = new Map([
    [symLow.id, symLow],
    [symTop.id, symTop],
  ]);
  pgState.selectedNodeId = '';
  pgState.camScale = 1;
  evalInMockCdpPage(ctx, focusTopSymbolNodeInPage);
  assert.equal(pgState.selectedNodeId, symTop.id);
  assert.equal(pgState.camX, symTop.x - 40, 'Custom symbol camX offset (-40) must not be clobbered');
  assert.equal(pgState.camY, symTop.y);

  // Stage 4: activateClipOrbitBlastInPage selects hub and activates blast wave at frame 84
  pgState.nodes = [hubNode, otherNode];
  pgState.nodeById = new Map([
    [hubId, hubNode],
    [otherNode.id, otherNode],
  ]);
  pgState.selectedNodeId = '';
  pgState.lens = 'arch';
  pgState.blastFileWaveMap = new Map();
  await evalInMockCdpPage(ctx, activateClipOrbitBlastInPage, hubId);
  assert.equal(pgState.selectedNodeId, hubId);
  assert.equal(pgState.lens, 'blast');
  assert.ok(pgState.blastFileWaveMap.size >= 2, 'Clip 1 blast switch must compute non-empty blast wave');
  assert.deepEqual(selectLog, [hubId, hubId, symTop.id, hubId]);
});

// ============================================================================
// AUD-958: Path A->B lens invokes pgQueryGraphPath() in both stages
// ============================================================================

test('AUD-958: activatePathLensInPage calls pgQueryGraphPath() to populate pathResult, pathNodeSet, and pathEdgeSet', async () => {
  const fromId = 'packages/vite/src/node/cli.ts';
  const toId = 'packages/vite/src/node/config.ts';
  const pgState = {
    nodes: [
      { id: 'packages/vite/src/node', isFolder: true },
      { id: fromId, isFolder: false },
      { id: toId, isFolder: false },
    ],
    lens: 'hotspots',
    pathFrom: '',
    pathTo: '',
    pathResult: null,
    pathNodeSet: new Set(),
    pathEdgeSet: new Set(),
  };

  const queryCalls = [];
  let setLensOnlyCalls = 0;

  const ctx = vm.createContext({
    pgState,
    setTimeout: (fn) => {
      fn();
      return 0;
    },
    // Matches 07b-project-graph-lenses.js: pgSetLens('path') NEVER fetches /api/project-graph/path
    async pgSetLens(lens) {
      setLensOnlyCalls += 1;
      pgState.lens = lens;
    },
    // Matches 07b-project-graph-lenses.js: pgQueryGraphPath fetches and populates pathResult & highlight sets
    async pgQueryGraphPath(a, b) {
      queryCalls.push([a, b]);
      pgState.pathFrom = a;
      pgState.pathTo = b;
      pgState.lens = 'path';
      pgState.pathResult = {
        ok: true,
        found: true,
        from: a,
        to: b,
        hops: 1,
        path: [{ file: a }, { file: b }],
        edges: [{ from: a, to: b }],
      };
      pgState.pathNodeSet = new Set([a, b]);
      pgState.pathEdgeSet = new Set([`${a}->${b}`]);
    },
  });

  await evalInMockCdpPage(ctx, activatePathLensInPage, 0);

  assert.deepEqual(queryCalls, [[fromId, toId]]);
  assert.equal(setLensOnlyCalls, 0, 'Must use pgQueryGraphPath instead of calling pgSetLens("path") alone');
  assert.equal(pgState.lens, 'path');
  assert.equal(pgState.pathResult?.found, true);
  assert.equal(pgState.pathNodeSet.size, 2);
  assert.equal(pgState.pathEdgeSet.size, 1);

  // Verify main() wires activatePathLensInPage in both map_lens_path and Clip 2 (frame 104)
  const src = fs.readFileSync(CAPTURE_SCRIPT_PATH, 'utf8');
  const mainBody = src.slice(src.indexOf('async function main()'));
  const matches = mainBody.match(/cdp\.evaluate\(activatePathLensInPage,/g) || [];
  assert.equal(
    matches.length,
    2,
    `Expected activatePathLensInPage to be used in both map_lens_path and Clip 2, found ${matches.length}`
  );
  assert.doesNotMatch(
    mainBody,
    /pgState\.pathFrom\s*=/,
    'main() must not manually set pgState.pathFrom without calling pgQueryGraphPath()'
  );
});
