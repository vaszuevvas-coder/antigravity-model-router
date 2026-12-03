/**
 * @file wave2-scripts-p1-regressions.test.mjs
 * @description Focused regression tests for wave-02-scripts P1 findings:
 *   - AUD-892: Generated HTML passes lintVideoCompositionContent determinism gate without setTimeout
 *   - AUD-893: CDP Runtime.evaluate exceptionDetails detection in render-promo-video.mjs
 *   - AUD-894: SIGINT/SIGTERM teardown handler cleans up ffmpeg, CDP browser, HTTP server & tmpDir
 *   - AUD-947: pgSelectNodeById used instead of non-existent pgSelectNode in capture-live-media.mjs
 *   - AUD-948: Hotspots transition reloads global graph, awaits loading/churnLoading, and recomputes hub coords
 *   - AUD-951: SIGINT/SIGTERM during launchBrowserCdp() kills tracked browser process tree and removes tmpDir
 */

import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  assertCdpEvalResult,
  buildInteractiveVideoHtml,
  installPromoRenderSignalHandlers,
  startStaticDocsServer,
} from '../scripts/render-promo-video.mjs';
import {
  activateBlastLensAndSelectHubInPage,
  selectHubNodeInPage,
  transitionToGlobalHotspotsInPage,
} from '../scripts/capture-live-media.mjs';
import {
  createShortsCaptureSignalHandler,
  getTrackedBrowserCount,
  killBrowser,
  launchBrowserCdp,
} from '../scripts/capture-shorts-ru-media.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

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
// AUD-892: Generated HTML passes lintVideoCompositionContent without setTimeout
// ============================================================================

test('AUD-892: buildInteractiveVideoHtml passes lintVideoCompositionContent determinism gate with zero errors', () => {
  for (const metrics of [
    {},
    {
      telemetry: { version: '4.12.2', ramFiles: 180, ramMb: 24, testsPassed: 95 },
      projectGraph: { fileNodes: 110, fileEdges: 240 },
      clips: { cockpitFrameCount: 30, mapFrameCount: 40 },
    },
  ]) {
    const html = buildInteractiveVideoHtml(metrics);
    const lintRes = lintVideoCompositionContent(html, 'docs/demo/index.html');
    assert.equal(
      lintRes.ok,
      true,
      `Expected lintVideoCompositionContent ok=true, got errors: ${JSON.stringify(lintRes.errors)}`
    );
    assert.deepEqual(lintRes.errors, []);

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch && scriptMatch[1], 'Generated HTML must contain inline <script>');
    new Function(scriptMatch[1]);
    assert.doesNotMatch(scriptMatch[1], /\bsetTimeout\s*\(/, 'Generated render HTML must not embed setTimeout()');
    assert.match(scriptMatch[1], /waitVisibleImagesDecoded\(\)/);
    assert.match(scriptMatch[1], /img\.addEventListener\('load', onDone\)/);
    assert.match(scriptMatch[1], /img\.addEventListener\('error', onDone\)/);
  }
});

// ============================================================================
// AUD-893: CDP Runtime.evaluate exceptionDetails inspection
// ============================================================================

test('AUD-893: assertCdpEvalResult throws on exceptionDetails and main() inspects both Runtime.evaluate calls', () => {
  const okRes = { result: { type: 'undefined' } };
  assert.strictEqual(assertCdpEvalResult(okRes, 'test-ok'), okRes);
  assert.strictEqual(assertCdpEvalResult(null, 'test-null'), null);

  assert.throws(
    () =>
      assertCdpEvalResult(
        {
          exceptionDetails: {
            text: 'Uncaught',
            exception: { description: 'ReferenceError: window.__seekAsync is not a function' },
          },
        },
        'window.__seekAsync(1.5)'
      ),
    /CDP window\.__seekAsync\(1\.5\) failed: ReferenceError: window\.__seekAsync is not a function/
  );

  assert.throws(
    () =>
      assertCdpEvalResult(
        {
          exceptionDetails: {
            text: 'Uncaught (in promise) TypeError: image decode rejected',
          },
        },
        'initial image decode wait'
      ),
    /CDP initial image decode wait failed: Uncaught \(in promise\) TypeError: image decode rejected/
  );

  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'render-promo-video.mjs'), 'utf8');
  const mainBody = src.slice(src.indexOf('async function main()'));
  const evalCalls = mainBody.match(/cdp\.send\('Runtime\.evaluate'/g) || [];
  const assertCalls = mainBody.match(/assertCdpEvalResult\(/g) || [];
  assert.equal(evalCalls.length, 2, 'Expected exactly 2 Runtime.evaluate calls in main()');
  assert.equal(assertCalls.length, 2, 'Both Runtime.evaluate calls in main() must pass through assertCdpEvalResult()');
  assert.match(mainBody, /assertCdpEvalResult\(initImgEval,/);
  assert.match(mainBody, /assertCdpEvalResult\(seekEval,/);
});

// ============================================================================
// AUD-894: SIGINT/SIGTERM teardown handler in render-promo-video.mjs
// ============================================================================

test('AUD-894: installPromoRenderSignalHandlers cleans up ffmpeg, CDP, server, and tmpDir idempotently on SIGINT/SIGTERM', async () => {
  const tmpDir = mkTempDir('amr-aud894-tmp-');
  const tmpDocs = mkTempDir('amr-aud894-docs-');
  const tmpFrames = mkTempDir('amr-aud894-frames-');
  let srv = null;
  try {
    fs.writeFileSync(path.join(tmpDir, 'partial.mp4'), 'partial', 'utf8');
    fs.mkdirSync(path.join(tmpDocs, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(tmpDocs, 'demo', 'index.html'), '<h1>promo</h1>', 'utf8');
    srv = await startStaticDocsServer(tmpDocs, tmpFrames);

    let ffAborts = 0;
    let cdpCloses = 0;
    let closeCalls = 0;
    let closeAllCalls = 0;
    const origClose = srv.server.close.bind(srv.server);
    const origCloseAll = srv.server.closeAllConnections?.bind(srv.server);
    srv.server.close = (...a) => {
      closeCalls += 1;
      return origClose(...a);
    };
    srv.server.closeAllConnections = (...a) => {
      closeAllCalls += 1;
      return origCloseAll?.(...a);
    };

    const fakeProc = new EventEmitter();
    const exitCodes = [];
    const guard = installPromoRenderSignalHandlers({
      targetProcess: fakeProc,
      getFfCtrl: () => ({ abort() { ffAborts += 1; } }),
      getCdp: () => ({ close() { cdpCloses += 1; } }),
      getStaticServer: () => srv,
      tmpDir,
      exitFn: (code) => exitCodes.push(code),
    });

    assert.equal(fakeProc.listenerCount('SIGINT'), 1);
    assert.equal(fakeProc.listenerCount('SIGTERM'), 1);

    fakeProc.emit('SIGINT');
    // Second signal and repeated cleanupResources() must be idempotent
    fakeProc.emit('SIGINT');
    guard.cleanupResources();

    assert.deepEqual(exitCodes, [130]);
    assert.equal(ffAborts, 1);
    assert.equal(cdpCloses, 1);
    assert.equal(closeCalls, 1);
    assert.equal(closeAllCalls, 1);
    assert.equal(fs.existsSync(tmpDir), false, 'tmpDir must be deleted on SIGINT');

    guard.dispose();
    assert.equal(fakeProc.listenerCount('SIGINT'), 0);
    assert.equal(fakeProc.listenerCount('SIGTERM'), 0);

    // Verify SIGTERM maps to exit code 143 and cleans up its tmpDir even if a getter throws
    const termTmp = mkTempDir('amr-aud894-term-');
    const termProc = new EventEmitter();
    const termCodes = [];
    let termCdpCloses = 0;
    const termGuard = installPromoRenderSignalHandlers({
      targetProcess: termProc,
      getFfCtrl: () => { throw new Error('getter boom'); },
      getCdp: () => ({ close() { termCdpCloses += 1; } }),
      tmpDir: termTmp,
      exitFn: (code) => termCodes.push(code),
    });
    termProc.emit('SIGTERM');
    assert.deepEqual(termCodes, [143]);
    assert.equal(termCdpCloses, 1, 'Throwing getFfCtrl must not block CDP teardown');
    assert.equal(fs.existsSync(termTmp), false, 'tmpDir must be deleted on SIGTERM');
    termGuard.dispose();
    assert.equal(termProc.listenerCount('SIGTERM'), 0);

    // Verify main() wires installPromoRenderSignalHandlers and disposes in finally
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'render-promo-video.mjs'), 'utf8');
    const mainBody = src.slice(src.indexOf('async function main()'));
    assert.match(mainBody, /installPromoRenderSignalHandlers\(\{/);
    assert.match(mainBody, /signalGuard\.dispose\(\)/);
    assert.match(mainBody, /signalGuard\.cleanupResources\(\)/);
  } finally {
    try { srv?.server?.close?.(); } catch {}
    try { srv?.server?.closeAllConnections?.(); } catch {}
    rmTempDir(tmpDir);
    rmTempDir(tmpDocs);
    rmTempDir(tmpFrames);
  }
});

// ============================================================================
// AUD-947: pgSelectNodeById called instead of non-existent pgSelectNode
// ============================================================================

test('AUD-947: capture-live-media uses pgSelectNodeById so Scene 3, Scene 4 Blast, and Scene 5 Focus select the hub node', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-live-media.mjs'), 'utf8');
  assert.doesNotMatch(src, /\bpgSelectNode\s*\(/, 'Must not call non-existent pgSelectNode()');
  assert.doesNotMatch(src, /typeof\s+pgSelectNode\b/, 'Must not check typeof pgSelectNode');
  assert.match(src, /typeof\s+pgSelectNodeById\s*===\s*'function'/);

  const hubId = 'core/ram-memory-engine.mjs';
  const hubNode = { id: hubId, x: 320, y: 180 };
  let tooltipCalls = 0;
  let drawCalls = 0;
  let blastWaveComputedFor = '';

  const pgState = {
    nodes: [hubNode, { id: 'core/safe-json.mjs', x: 100, y: 90 }],
    nodeById: new Map([
      [hubId, hubNode],
      ['core/safe-json.mjs', { id: 'core/safe-json.mjs', x: 100, y: 90 }],
    ]),
    selectedNodeId: '',
    lens: 'arch',
    blastUseGitDiff: true,
    camX: 200,
    camY: 120,
    camScale: 1.5,
    width: 1280,
    height: 760,
  };

  // Expose ONLY pgSelectNodeById (matching sidecars/panel/ui-src/js/07-project-graph.js — no pgSelectNode)
  const ctx = vm.createContext({
    pgState,
    setTimeout,
    document: {
      getElementById(id) {
        if (id === 'projectGraphCanvas') {
          return { getBoundingClientRect: () => ({ left: 40, top: 60 }) };
        }
        return null;
      },
    },
    pgSelectNodeById(nodeId) {
      const node = pgState.nodeById.get(nodeId);
      if (!node) return;
      pgState.selectedNodeId = node.id;
      if (pgState.lens === 'blast') {
        pgState.blastUseGitDiff = false;
        blastWaveComputedFor = node.id;
      }
      pgState.camX = node.x;
      pgState.camY = node.y;
    },
    pgUpdateHoverTooltip(node, sx, sy) {
      if (node && Number.isFinite(sx) && Number.isFinite(sy)) tooltipCalls += 1;
    },
    pgDrawGraph() {
      drawCalls += 1;
    },
    async pgSetLens(lens) {
      pgState.lens = lens;
      if (lens === 'blast' && !pgState.selectedNodeId) {
        pgState.blastUseGitDiff = true;
      }
    },
  });

  // Scene 3: selectHubNodeInPage selects hub via pgSelectNodeById and returns canvas point
  const pt = evalInMockCdpPage(ctx, selectHubNodeInPage, hubId);
  assert.equal(pgState.selectedNodeId, hubId);
  assert.equal(tooltipCalls, 1);
  assert.equal(drawCalls, 1);
  assert.equal(pt?.x, 40 + 1280 / 2);
  assert.equal(pt?.y, 60 + 760 / 2);

  // Simulate cleared selection before Scene 4 -> activateBlastLensAndSelectHubInPage must re-select hubId
  pgState.selectedNodeId = '';
  pgState.blastUseGitDiff = true;
  await evalInMockCdpPage(ctx, activateBlastLensAndSelectHubInPage, hubId);
  assert.equal(pgState.lens, 'blast');
  assert.equal(pgState.selectedNodeId, hubId);
  assert.equal(pgState.blastUseGitDiff, false);
  assert.equal(blastWaveComputedFor, hubId);
});

// ============================================================================
// AUD-948: Hotspots transition reloads global graph & recomputes hub coords
// ============================================================================

test('AUD-948: transitionToGlobalHotspotsInPage reloads global graph, awaits loading/churnLoading, and returns fresh hub coordinates', async () => {
  const hubId = 'core/ram-memory-engine.mjs';
  const localNodes = [
    { id: hubId, x: 12, y: 24 },
    { id: 'core/cache-dir.mjs', x: 50, y: 60 },
  ];
  const globalNodes = [
    { id: hubId, x: 485, y: 310 },
    { id: 'core/cache-dir.mjs', x: 110, y: 140 },
    { id: 'core/safe-json.mjs', x: 220, y: 260 },
    { id: 'core/hook-runner.mjs', x: 640, y: 190 },
  ];

  const events = [];
  const pgState = {
    mode: 'local',
    focusFile: hubId,
    lens: 'blast',
    loading: false,
    churnLoading: false,
    churnLoaded: false,
    nodes: localNodes,
    nodeById: new Map(localNodes.map((n) => [n.id, n])),
    camX: 12,
    camY: 24,
    camScale: 1.8,
  };

  const ctx = vm.createContext({
    pgState,
    Date,
    setTimeout,
    pgSetGraphMode(mode) {
      events.push(`mode:${mode}`);
      pgState.mode = mode;
      if (mode === 'global') pgState.focusFile = '';
      // Mirrors 07-project-graph.js:4710 fire-and-forget void pgLoadGraph({ silent: true })
      pgState.loading = true;
      setTimeout(() => {
        pgState.nodes = globalNodes;
        pgState.nodeById = new Map(globalNodes.map((n) => [n.id, n]));
        pgState.camX = 300;
        pgState.camY = 210;
        pgState.camScale = 1.05;
        pgState.loading = false;
        events.push('graphLoaded');
      }, 30);
    },
    pgSetLens(lens) {
      events.push(`lens:${lens}:nodes=${pgState.nodes.length}`);
      pgState.lens = lens;
      if (lens === 'hotspots' && !pgState.churnLoaded) {
        pgState.churnLoading = true;
        setTimeout(() => {
          pgState.churnLoaded = true;
          pgState.churnLoading = false;
          events.push('churnLoaded');
        }, 35);
      }
    },
    pgDrawGraph() {
      events.push(`draw:nodes=${pgState.nodes.length}:churn=${pgState.churnLoaded}`);
    },
  });

  const res = await evalInMockCdpPage(ctx, transitionToGlobalHotspotsInPage, hubId, {
    timeoutMs: 2000,
    pollMs: 10,
  });

  assert.equal(res.mode, 'global');
  assert.equal(res.lens, 'hotspots');
  assert.equal(res.loading, false);
  assert.equal(res.churnLoading, false);
  assert.equal(res.nodeCount, 4, 'Must render full global graph, not local 2-node focus subgraph');
  assert.equal(res.hubX, 485, 'Must return fresh global hub X coordinate');
  assert.equal(res.hubY, 310, 'Must return fresh global hub Y coordinate');
  assert.deepEqual(events, [
    'mode:global',
    'graphLoaded',
    'lens:hotspots:nodes=4',
    'churnLoaded',
    'draw:nodes=4:churn=true',
  ]);

  // Verify bounded deadline prevents hanging if churnLoading never clears
  const stuckState = {
    mode: 'local',
    focusFile: hubId,
    lens: 'arch',
    loading: false,
    churnLoading: false,
    nodes: [],
    nodeById: new Map(),
    camX: 0,
    camY: 0,
    camScale: 1,
  };
  const stuckCtx = vm.createContext({
    pgState: stuckState,
    Date,
    setTimeout,
    pgSetGraphMode(mode) { stuckState.mode = mode; },
    pgSetLens(lens) {
      stuckState.lens = lens;
      stuckState.churnLoading = true;
    },
    pgDrawGraph() {},
  });
  const t0 = Date.now();
  const stuckRes = await evalInMockCdpPage(stuckCtx, transitionToGlobalHotspotsInPage, hubId, {
    timeoutMs: 120,
    pollMs: 15,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `Expected bounded deadline exit, took ${elapsed}ms`);
  assert.equal(stuckRes.churnLoading, true);
  assert.equal(stuckRes.hubX, null);
  assert.equal(stuckRes.hubY, null);

  // Verify capture-live-media.mjs uses transitionToGlobalHotspotsInPage and recomputes hub target coords
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-live-media.mjs'), 'utf8');
  assert.match(src, /cdp\.evaluate\(transitionToGlobalHotspotsInPage,\s*filesMeta\.hubId\)/);
  assert.match(src, /const hotTargetX = Number\.isFinite\(hotCam\.hubX\) \? hotCam\.hubX : filesMeta\.hubX;/);
  assert.match(src, /const hotTargetY = Number\.isFinite\(hotCam\.hubY\) \? hotCam\.hubY : filesMeta\.hubY;/);
});

// ============================================================================
// AUD-951: SIGINT/SIGTERM during launchBrowserCdp() kills browser & cleans tmpDir
// ============================================================================

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForCondition(predicate, timeoutMs = 4000, pollMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return Boolean(predicate());
}

test('AUD-951: SIGINT/SIGTERM during launchBrowserCdp() kills tracked browser process tree and removes locked tmpDir', async () => {
  // Part 1: SIGINT during Stage 1 (DevTools stderr wait) while cdp is still null and child locks tmpDir/profile
  const tmpDir1 = mkTempDir('amr-aud951-sigint-');
  const profileDir1 = path.join(tmpDir1, 'profile');
  const lockFile1 = path.join(profileDir1, 'profile.lock');
  let spawnedProc1 = null;

  try {
    const launchAbort1 = new AbortController();
    let cdp1 = null;
    let appCloses1 = 0;
    const exitCodes1 = [];
    const onSignal1 = createShortsCaptureSignalHandler({
      getCdp: () => cdp1,
      getApp: () => ({ close() { appCloses1 += 1; } }),
      launchAbortController: launchAbort1,
      tmpDir: tmpDir1,
      exitFn: (code) => exitCodes1.push(code),
    });

    const childScript1 = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const lockPath = process.argv[1];',
      'fs.mkdirSync(path.dirname(lockPath), { recursive: true });',
      "const fd = fs.openSync(lockPath, 'w');",
      "fs.writeSync(fd, 'locked');",
      "process.stderr.write('PROFILE_LOCK_READY\\n');",
      'const timer = setInterval(() => {}, 30000);',
      'timer.ref();',
    ].join(' ');

    const tStart1 = Date.now();
    const launchPromise1 = launchBrowserCdp(process.execPath, profileDir1, {
      signal: launchAbort1.signal,
      onSpawn: (proc) => {
        spawnedProc1 = proc;
      },
      spawnFn: (_bin, _args, opts) => spawn(process.execPath, ['-e', childScript1, lockFile1], opts),
    });

    const lockReady = await waitForCondition(
      () => Boolean(spawnedProc1?.pid) && fs.existsSync(lockFile1),
      4000
    );
    assert.equal(lockReady, true, 'Child process must create and hold lock file inside tmpDir/profile');
    assert.equal(cdp1, null, 'cdp must still be null during launchBrowserCdp() handshake');
    assert.ok(getTrackedBrowserCount() >= 1, 'Spawned browser process must be tracked immediately after spawn()');
    assert.equal(isPidAlive(spawnedProc1.pid), true, 'Spawned child process must be alive before SIGINT');

    onSignal1('SIGINT');
    // Duplicate signal must be idempotent
    onSignal1('SIGINT');

    await assert.rejects(launchPromise1, /Interrupted by SIGINT|aborted|exited early/i);
    assert.ok(Date.now() - tStart1 < 5000, 'Aborted launchBrowserCdp() must reject promptly without 15s timeout');
    assert.deepEqual(exitCodes1, [130]);
    assert.equal(appCloses1, 1);
    assert.equal(getTrackedBrowserCount(), 0, 'Tracked browser Set must be empty after SIGINT teardown');

    const dead1 = await waitForCondition(() => !isPidAlive(spawnedProc1.pid), 1000, 20);
    assert.equal(dead1, true, 'Spawned browser process must be terminated on SIGINT even when cdp is null');
    assert.equal(
      fs.existsSync(tmpDir1),
      false,
      'tmpDir must be deleted after killing the browser process that locked tmpDir/profile'
    );
  } finally {
    try { killBrowser(spawnedProc1); } catch {}
    rmTempDir(tmpDir1);
  }

  // Part 2: SIGTERM during Stage 2 (/json/list polling) kills browser process and deletes tmpDir promptly
  const tmpDir2 = mkTempDir('amr-aud951-sigterm-');
  const profileDir2 = path.join(tmpDir2, 'profile');
  let spawnedProc2 = null;
  let pollCount = 0;
  const fakeCdpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      pollCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise((resolve) => fakeCdpServer.listen(0, '127.0.0.1', resolve));
    const cdpPort = fakeCdpServer.address().port;

    const launchAbort2 = new AbortController();
    const exitCodes2 = [];
    const onSignal2 = createShortsCaptureSignalHandler({
      getCdp: () => null,
      getApp: () => null,
      launchAbortController: launchAbort2,
      tmpDir: tmpDir2,
      exitFn: (code) => exitCodes2.push(code),
    });

    const childScript2 = [
      'const port = process.argv[1];',
      'process.stderr.write(`DevTools listening on ws://127.0.0.1:${port}/devtools/browser/fake\\n`);',
      'const timer = setInterval(() => {}, 30000);',
      'timer.ref();',
    ].join(' ');

    const tStart2 = Date.now();
    const launchPromise2 = launchBrowserCdp(process.execPath, profileDir2, {
      signal: launchAbort2.signal,
      onSpawn: (proc) => {
        spawnedProc2 = proc;
      },
      spawnFn: (_bin, _args, opts) => spawn(process.execPath, ['-e', childScript2, String(cdpPort)], opts),
    });

    const enteredPollLoop = await waitForCondition(() => pollCount >= 1, 4000);
    assert.equal(enteredPollLoop, true, 'launchBrowserCdp must reach /json/list polling loop');
    assert.ok(spawnedProc2?.pid && isPidAlive(spawnedProc2.pid), 'Child process must be alive during /json/list polling');

    onSignal2('SIGTERM');

    await assert.rejects(launchPromise2, /Interrupted by SIGTERM|aborted|No CDP page target/i);
    assert.ok(Date.now() - tStart2 < 5000, 'SIGTERM during /json/list polling must exit fast without 8s loop');
    assert.deepEqual(exitCodes2, [143]);
    assert.equal(getTrackedBrowserCount(), 0);

    const dead2 = await waitForCondition(() => !isPidAlive(spawnedProc2.pid), 1000, 20);
    assert.equal(dead2, true, 'Spawned browser process must be terminated on SIGTERM during /json/list');
    assert.equal(fs.existsSync(tmpDir2), false, 'tmpDir must be removed on SIGTERM during /json/list');
  } finally {
    try { killBrowser(spawnedProc2); } catch {}
    try { fakeCdpServer.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => fakeCdpServer.close(() => resolve()));
    rmTempDir(tmpDir2);
  }

  // Part 3: Pre-aborted signal avoids spawning and main() wires tracked-browser signal teardown
  let spawnCalls = 0;
  const preAborted = new AbortController();
  preAborted.abort(new Error('already aborted'));
  await assert.rejects(
    launchBrowserCdp(process.execPath, path.join(os.tmpdir(), 'amr-aud951-never'), {
      signal: preAborted.signal,
      spawnFn: () => {
        spawnCalls += 1;
        throw new Error('must not spawn');
      },
    }),
    /already aborted/
  );
  assert.equal(spawnCalls, 0);
  assert.equal(getTrackedBrowserCount(), 0);

  const shortsSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-shorts-ru-media.mjs'), 'utf8');
  const mainBody = shortsSrc.slice(shortsSrc.indexOf('async function main()'));
  assert.match(mainBody, /createShortsCaptureSignalHandler\(\{/);
  assert.match(mainBody, /launchBrowserCdp\(browserExe,\s*path\.join\(tmpDir,\s*'profile'\),\s*\{\s*signal:\s*launchAbortController\.signal/);
  assert.match(mainBody, /killTrackedBrowsers\(\)/);
});
