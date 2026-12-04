/**
 * @file wave-07-scripts-p2-regressions.test.mjs
 * @description Focused regression tests for wave-07-scripts P2 findings:
 *   - AUD-950: SIGINT/SIGTERM cleanup in capture-live-media.mjs tears down browser, hub, env & tmpDir
 *   - AUD-949: __demoCursor.centerOf() returns null for hidden/zero-size elements instead of { x: 0, y: 0 }
 *   - AUD-953: CDP /json/list poll in capture-shorts-ru-media.mjs exits fast on proc.signalCode with descriptive error
 *   - AUD-955: Unified GPU redaction regex anonymizes NVIDIA RTX/GTX, AMD Radeon, and Intel Arc models
 *   - AUD-952: Empty/timed-out Project Graph in capture-shorts-ru-media.mjs throws instead of exiting 0
 *   - AUD-954: Hotspots git-churn poll stops immediately when pgState.churnError is set
 *   - AUD-963: capture-showcase-8m-media.mjs launches headless browser with SwiftShader WebGL2 flags
 *   - AUD-961: Map toolbar rect collection opens #pgViewPopover before measuring #pgToggleWebglBtn & #pgLimitSelect
 *   - AUD-962: setNodeLimitAndAwaitGraphInPage validates #pgLimitSelect options and awaits async pgLoadGraph completion
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  createLiveCaptureSignalHandler,
  getTrackedBrowserCount as getLiveTrackedBrowserCount,
  installDemoCursorInPage,
  killBrowser as killLiveBrowser,
  launchBrowserCdp as launchLiveBrowserCdp,
} from '../scripts/capture-live-media.mjs';
import {
  activateHotspotsAndAwaitChurnInPage,
  GPU_MODEL_REDACTION_RE,
  launchBrowserCdp as launchShortsBrowserCdp,
  redactGpuModelText,
  waitForProjectGraphReadyInPage,
} from '../scripts/capture-shorts-ru-media.mjs';
import {
  buildShowcaseBrowserArgs,
  collectMapToolbarRectsSequence,
  setNodeLimitAndAwaitGraphInPage,
  VALID_PG_NODE_LIMIT_OPTIONS,
} from '../scripts/capture-showcase-8m-media.mjs';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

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

function evalInMockCdpPage(ctx, fn, ...args) {
  const expr = `(${fn.toString()})(...${JSON.stringify(args)})`;
  return vm.runInContext(expr, ctx);
}

// ============================================================================
// AUD-950: SIGINT/SIGTERM cleanup in scripts/capture-live-media.mjs
// ============================================================================

test('AUD-950: capture-live-media SIGINT/SIGTERM handler tears down browser tree, knowledgeHub, env, and locked tmpDir', async () => {
  const tmpDir = mkTempDir('amr-aud950-sigint-');
  const profileDir = path.join(tmpDir, 'profile');
  const lockFile = path.join(profileDir, 'profile.lock');
  let spawnedProc = null;

  try {
    const launchAbort = new AbortController();
    let appClosed = 0;
    let hubClosed = 0;
    let ollamaDestroyed = 0;
    const exitCodes = [];
    const fakeEnv = {
      TUNNEL_TEST_STATE_PATH: '/iso/state.json',
      TUNNEL_CACHE_DIR: '/iso/cache',
      TUNNEL_TEST_ISOLATE_INSTALLED: '1',
    };
    const prevEnv = {
      TUNNEL_TEST_STATE_PATH: '/orig/state.json',
      TUNNEL_CACHE_DIR: undefined,
      TUNNEL_TEST_ISOLATE_INSTALLED: undefined,
      SIDECAR_TOKEN: 'orig-secret-token',
    };

    const onSignal = createLiveCaptureSignalHandler({
      getCdp: () => null,
      getApp: () => ({ close() { appClosed += 1; } }),
      getKnowledgeHub: () => ({ close() { hubClosed += 1; } }),
      getDestroyOllamaKeepAliveAgents: () => () => { ollamaDestroyed += 1; },
      launchAbortController: launchAbort,
      tmpDir,
      prevEnv,
      envObj: fakeEnv,
      exitFn: (code) => exitCodes.push(code),
    });

    const childScript = [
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

    const tStart = Date.now();
    const launchPromise = launchLiveBrowserCdp(process.execPath, profileDir, {
      signal: launchAbort.signal,
      onSpawn: (proc) => {
        spawnedProc = proc;
      },
      spawnFn: (_bin, _args, opts) => spawn(process.execPath, ['-e', childScript, lockFile], opts),
    });

    const lockReady = await waitForCondition(
      () => Boolean(spawnedProc?.pid) && fs.existsSync(lockFile),
      4000
    );
    assert.equal(lockReady, true, 'Child process must hold lock file inside tmpDir/profile');
    assert.ok(getLiveTrackedBrowserCount() >= 1, 'Spawned browser must be tracked immediately');
    assert.equal(isPidAlive(spawnedProc.pid), true, 'Browser child must be alive before SIGINT');

    onSignal('SIGINT');
    // Second signal must be ignored (one-shot idempotent teardown)
    onSignal('SIGTERM');

    await assert.rejects(launchPromise, /Interrupted by SIGINT|aborted|exited early/i);
    assert.ok(Date.now() - tStart < 5000, 'Aborted launchBrowserCdp must reject promptly');
    assert.deepEqual(exitCodes, [130], 'SIGINT must exit with code 130 exactly once');
    assert.equal(appClosed, 1);
    assert.equal(hubClosed, 1);
    assert.equal(ollamaDestroyed, 1);
    assert.equal(getLiveTrackedBrowserCount(), 0);
    assert.equal(fakeEnv.TUNNEL_TEST_STATE_PATH, '/orig/state.json');
    assert.equal('TUNNEL_CACHE_DIR' in fakeEnv, false);
    assert.equal(fakeEnv.SIDECAR_TOKEN, 'orig-secret-token');

    const dead = await waitForCondition(() => !isPidAlive(spawnedProc.pid), 1000, 20);
    assert.equal(dead, true, 'Browser child process tree must be terminated on SIGINT');
    assert.equal(fs.existsSync(tmpDir), false, 'Locked tmpDir must be removed on SIGINT');

    // Verify SIGTERM exits with 143 and closes cdp handle
    let cdpClosed = 0;
    const termCodes = [];
    const onTerm = createLiveCaptureSignalHandler({
      getCdp: () => ({ close() { cdpClosed += 1; } }),
      exitFn: (code) => termCodes.push(code),
    });
    onTerm('SIGTERM');
    assert.equal(cdpClosed, 1);
    assert.deepEqual(termCodes, [143]);

    // Verify main() wires SIGINT/SIGTERM listeners and cleans them up in finally
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-live-media.mjs'), 'utf8');
    const mainBody = src.slice(src.indexOf('async function main()'));
    assert.match(mainBody, /process\.on\('SIGINT',\s*onSignal\)/);
    assert.match(mainBody, /process\.on\('SIGTERM',\s*onSignal\)/);
    assert.match(mainBody, /process\.off\('SIGINT',\s*onSignal\)/);
    assert.match(mainBody, /process\.off\('SIGTERM',\s*onSignal\)/);
  } finally {
    try { killLiveBrowser(spawnedProc); } catch {}
    rmTempDir(tmpDir);
  }
});

// ============================================================================
// AUD-949: __demoCursor.centerOf() returns null for hidden/zero-size elements
// ============================================================================

test('AUD-949: __demoCursor.centerOf() returns null for hidden or zero-dimension elements instead of { x: 0, y: 0 }', () => {
  const elementsBySel = new Map([
    [
      '#pgActionFocusBtn',
      {
        // Hidden via display:none ancestor -> empty client rects and all-zero bounding rect
        getClientRects: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
      },
    ],
    [
      '#collapsedZeroWidth',
      {
        getClientRects: () => [{ left: 50, top: 60, width: 0, height: 24 }],
        getBoundingClientRect: () => ({ left: 50, top: 60, width: 0, height: 24 }),
      },
    ],
    [
      '#collapsedZeroHeight',
      {
        getClientRects: () => [{ left: 50, top: 60, width: 120, height: 0 }],
        getBoundingClientRect: () => ({ left: 50, top: 60, width: 120, height: 0 }),
      },
    ],
    [
      '#visibleBtn',
      {
        getClientRects: () => [{ left: 100, top: 200, width: 80, height: 30 }],
        getBoundingClientRect: () => ({ left: 100, top: 200, width: 80, height: 30 }),
      },
    ],
  ]);

  const created = new Map();
  const makeNode = (tag) => ({
    tag,
    id: '',
    textContent: '',
    innerHTML: '',
    style: {},
  });
  const win = {};
  const ctx = vm.createContext({
    window: win,
    Math,
    String,
    document: {
      head: {
        appendChild(el) {
          if (el.id) created.set(el.id, el);
        },
      },
      body: {
        appendChild(el) {
          if (el.id) created.set(el.id, el);
        },
      },
      createElement: makeNode,
      getElementById(id) {
        return created.get(id) || null;
      },
      querySelector(sel) {
        return elementsBySel.get(sel) || null;
      },
    },
  });

  evalInMockCdpPage(ctx, installDemoCursorInPage);
  assert.ok(win.__demoCursor, 'window.__demoCursor must be installed');
  assert.equal(win.__demoCursor.centerOf('#pgActionFocusBtn'), null, 'Hidden display:none element must return null');
  assert.equal(win.__demoCursor.centerOf('#collapsedZeroWidth'), null, 'Zero-width element must return null');
  assert.equal(win.__demoCursor.centerOf('#collapsedZeroHeight'), null, 'Zero-height element must return null');
  assert.equal(win.__demoCursor.centerOf('#missing'), null, 'Missing element must return null');
  const visiblePt = win.__demoCursor.centerOf('#visibleBtn');
  assert.deepEqual({ x: visiblePt?.x, y: visiblePt?.y }, { x: 140, y: 215 });
});

// ============================================================================
// AUD-953: CDP /json/list poll stops immediately on proc.signalCode
// ============================================================================

test('AUD-953: capture-shorts-ru-media launchBrowserCdp exits immediately on proc.signalCode with descriptive error', async () => {
  let pollCount = 0;
  let fakeProc = null;

  const fakeCdpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      pollCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
      // After first poll returns empty list, simulate OS signal crash (exitCode stays null, signalCode = 'SIGSEGV')
      if (pollCount === 1 && fakeProc) {
        setTimeout(() => {
          fakeProc.signalCode = 'SIGSEGV';
          fakeProc.emit('exit', null, 'SIGSEGV');
        }, 15);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise((resolve) => fakeCdpServer.listen(0, '127.0.0.1', resolve));
    const cdpPort = fakeCdpServer.address().port;

    const tStart = Date.now();
    await assert.rejects(
      launchShortsBrowserCdp(process.execPath, path.join(os.tmpdir(), 'amr-aud953-profile'), {
        killFn: () => {},
        spawnFn: () => {
          const proc = new EventEmitter();
          proc.pid = 0;
          proc.exitCode = null;
          proc.signalCode = null;
          proc.killed = false;
          proc.stdout = new EventEmitter();
          proc.stdout.resume = () => {};
          proc.stderr = new EventEmitter();
          proc.stderr.resume = () => {};
          proc.kill = () => {};
          fakeProc = proc;
          setImmediate(() => {
            proc.stderr.emit(
              'data',
              Buffer.from(`DevTools listening on ws://127.0.0.1:${cdpPort}/devtools/browser/fake\n`)
            );
          });
          return proc;
        },
      }),
      /Browser terminated before CDP page target became ready.*signal=SIGSEGV/i
    );
    const elapsed = Date.now() - tStart;
    assert.ok(elapsed < 2000, `Expected immediate exit on SIGSEGV without 8s stall, took ${elapsed}ms`);
    assert.ok(pollCount <= 2, `Expected at most 2 /json/list polls after signal termination, got ${pollCount}`);
  } finally {
    try { fakeCdpServer.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => fakeCdpServer.close(() => resolve()));
  }
});

// ============================================================================
// AUD-955: Unified GPU redaction regex covers RTX/GTX, Radeon, and Intel Arc
// ============================================================================

test('AUD-955: GPU redaction anonymizes NVIDIA RTX/GTX (all generations), AMD Radeon, and Intel Arc models', () => {
  const cases = [
    ['NVIDIA GeForce RTX 4090 (24 GB)', 'Локальный Ollama GPU (24 GB)'],
    ['NVIDIA RTX 3090', 'Локальный Ollama GPU'],
    ['RTX 5090', 'Локальный Ollama GPU'],
    ['RTX 4070 Ti SUPER', 'Локальный Ollama GPU'],
    ['NVIDIA GeForce GTX 1080 Ti', 'Локальный Ollama GPU'],
    ['GeForce GTX 1660 SUPER', 'Локальный Ollama GPU'],
    ['AMD Radeon RX 7900 XTX', 'Локальный Ollama GPU'],
    ['Radeon RX 6800 XT', 'Локальный Ollama GPU'],
    ['Radeon RX 7900 GRE', 'Локальный Ollama GPU'],
    ['Intel Arc A770', 'Локальный Ollama GPU'],
    ['Intel Arc B580', 'Локальный Ollama GPU'],
    ['Локальный Ollama GPU · 16 ГБ VRAM', 'Локальный Ollama GPU · 16 ГБ VRAM'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(
      redactGpuModelText(input),
      expected,
      `Failed to redact "${input}"`
    );
    // Also verify fresh RegExp built from exported source/flags (same path used inside cdp.evaluate)
    const re = new RegExp(GPU_MODEL_REDACTION_RE.source, GPU_MODEL_REDACTION_RE.flags);
    assert.equal(input.replace(re, 'Локальный Ollama GPU'), expected);
  }

  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-shorts-ru-media.mjs'), 'utf8');
  assert.doesNotMatch(src, /RTX\\s\*40\\d\\d\|GeForce\|Radeon/, 'Mismatched RTX 40xx-only guard must be removed');
});

// ============================================================================
// AUD-952: Empty/timed-out Project Graph throws instead of silently exiting 0
// ============================================================================

test('AUD-952: waitForProjectGraphReadyInPage throws on timeout or empty graph and succeeds when nodes load', async () => {
  // 1. Empty graph after load completes -> must throw explicitly
  const emptyCtx = vm.createContext({
    Date,
    setTimeout,
    pgState: { nodes: [], edges: [], loading: false, error: 'HTTP 500' },
    document: { getElementById: () => ({ textContent: '0 узлов' }) },
    async openProjectGraphModal() {},
  });
  await assert.rejects(
    evalInMockCdpPage(emptyCtx, waitForProjectGraphReadyInPage, { timeoutMs: 120, pollMs: 20, settleMs: 10 }),
    /Project Graph load timed out or returned empty graph.*nodes=0.*error=HTTP 500/i
  );

  // 2. Stuck loading=true with nodes -> must throw explicitly
  const stuckLoadingCtx = vm.createContext({
    Date,
    setTimeout,
    pgState: { nodes: [{ id: 'core/a.mjs' }], edges: [], loading: true },
    document: { getElementById: () => ({ textContent: '' }) },
    async openProjectGraphModal() {},
  });
  await assert.rejects(
    evalInMockCdpPage(stuckLoadingCtx, waitForProjectGraphReadyInPage, { timeoutMs: 120, pollMs: 20, settleMs: 10 }),
    /Project Graph load timed out or returned empty graph.*loading=true/i
  );

  // 3. Async load succeeds before deadline -> returns real folder counts
  const liveState = { nodes: [], edges: [], loading: true };
  const okCtx = vm.createContext({
    Date,
    setTimeout,
    pgState: liveState,
    document: { getElementById: () => ({ textContent: '2 узла · 1 связь' }) },
    async openProjectGraphModal() {
      setTimeout(() => {
        liveState.nodes = [{ id: 'folder:core' }, { id: 'folder:scripts' }];
        liveState.edges = [{ from: 'folder:scripts', to: 'folder:core' }];
        liveState.loading = false;
      }, 30);
    },
  });
  const meta = await evalInMockCdpPage(okCtx, waitForProjectGraphReadyInPage, {
    timeoutMs: 1000,
    pollMs: 15,
    settleMs: 10,
  });
  assert.deepEqual({ ...meta }, {
    folderNodes: 2,
    folderEdges: 1,
    stats: '2 узла · 1 связь',
  });
});

// ============================================================================
// AUD-954: Hotspots git-churn poll stops immediately on pgState.churnError
// ============================================================================

test('AUD-954: activateHotspotsAndAwaitChurnInPage stops polling immediately when churn fails with churnError', async () => {
  // 1. Failed churn fetch: churnLoading true -> false, churnLoaded stays false, churnError set
  const failState = {
    mode: 'local',
    focusFile: 'core/a.mjs',
    churnLoaded: false,
    churnLoading: false,
    churnError: '',
  };
  const failCtx = vm.createContext({
    Date,
    setTimeout,
    pgState: failState,
    async pgSetLens(lens) {
      failState.lens = lens;
      failState.churnLoading = true;
      setTimeout(() => {
        failState.churnLoaded = false;
        failState.churnError = 'HTTP 500: git unavailable';
        failState.churnLoading = false;
      }, 30);
    },
  });

  const t0 = Date.now();
  const failRes = await evalInMockCdpPage(failCtx, activateHotspotsAndAwaitChurnInPage, {
    timeoutMs: 8000,
    pollMs: 20,
    settleMs: 10,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `Expected immediate exit when churnError is set (not 8s stall), took ${elapsed}ms`);
  assert.equal(failRes.churnLoaded, false);
  assert.equal(failRes.churnLoading, false);
  assert.equal(failRes.churnError, 'HTTP 500: git unavailable');

  // 2. Successful churn fetch: waits until churnLoaded=true and churnLoading=false
  const okState = {
    mode: 'local',
    focusFile: 'core/a.mjs',
    churnLoaded: false,
    churnLoading: false,
    churnError: 'stale error from previous attempt',
  };
  const okCtx = vm.createContext({
    Date,
    setTimeout,
    pgState: okState,
    async pgSetLens(lens) {
      okState.lens = lens;
      okState.churnLoading = true;
      setTimeout(() => {
        okState.churnError = '';
        okState.churnLoaded = true;
        okState.churnLoading = false;
      }, 35);
    },
  });
  const okRes = await evalInMockCdpPage(okCtx, activateHotspotsAndAwaitChurnInPage, {
    timeoutMs: 2000,
    pollMs: 15,
    settleMs: 10,
  });
  assert.deepEqual({ ...okRes }, { churnLoaded: true, churnLoading: false, churnError: '' });
});

// ============================================================================
// AUD-963: SwiftShader WebGL2 flags in capture-showcase-8m-media.mjs
// ============================================================================

test('AUD-963: buildShowcaseBrowserArgs enables SwiftShader WebGL2 and removes --disable-gpu', () => {
  const args = buildShowcaseBrowserArgs('/tmp/showcase-profile');
  assert.equal(args.includes('--disable-gpu'), false, 'Must not pass --disable-gpu without SwiftShader');
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--use-angle=swiftshader'));
  assert.ok(args.includes('--enable-unsafe-swiftshader'));
  assert.ok(args.includes('--enable-webgl'));
  assert.ok(args.includes('--user-data-dir=/tmp/showcase-profile'));

  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-showcase-8m-media.mjs'), 'utf8');
  assert.doesNotMatch(src, /'--disable-gpu'/, 'capture-showcase-8m-media.mjs must not keep --disable-gpu');
  assert.match(src, /spawn\(browserExe,\s*buildShowcaseBrowserArgs\(userDataDir\)/);
});

// ============================================================================
// AUD-961: #pgViewPopover opened before measuring #pgToggleWebglBtn & #pgLimitSelect
// ============================================================================

test('AUD-961: collectMapToolbarRectsSequence opens #pgViewPopover to measure hidden controls and closes it afterwards', async () => {
  const events = [];
  const pgState = { openPopover: '' };
  const popoverEl = { hidden: true };

  const visibleSelectors = new Set([
    '#pgLevelFoldersBtn',
    '#pgLevelFilesBtn',
    '#pgLevelSymbolsBtn',
    '#pgLensArchBtn',
    '#pgLensBlastBtn',
    '#pgLensCyclesBtn',
    '#pgLensHotspotsBtn',
    '#pgLensPathBtn',
    '#pgViewPopoverBtn',
  ]);
  const popoverSelectors = new Set(['#pgToggleWebglBtn', '#pgLimitSelect']);

  const ctx = vm.createContext({
    pgState,
    setTimeout,
    pgCloseToolbarPopovers() {
      events.push('close');
      pgState.openPopover = '';
      popoverEl.hidden = true;
    },
    pgToggleToolbarPopover(which) {
      const target = which === 'export' ? 'export' : 'view';
      const next = pgState.openPopover === target ? '' : target;
      events.push(`toggle:${which}->${next || 'closed'}`);
      pgState.openPopover = next;
      popoverEl.hidden = next !== 'view';
    },
  });

  const cdp = {
    async evaluate(fn, ...args) {
      return evalInMockCdpPage(ctx, fn, ...args);
    },
  };

  const rects = {};
  const collectCockpitRects = async (selectorsMap) => {
    for (const [key, sel] of Object.entries(selectorsMap)) {
      const isVisible = visibleSelectors.has(sel) || (popoverSelectors.has(sel) && !popoverEl.hidden);
      if (isVisible) {
        rects[key] = { x: 10, y: 20, w: 90, h: 28, cx: 55, cy: 34 };
      }
    }
  };

  await collectMapToolbarRectsSequence({ cdp, collectCockpitRects });

  assert.ok(rects['map:pgToggleWebglBtn'], 'map:pgToggleWebglBtn rect must be captured while #pgViewPopover is open');
  assert.ok(rects['map:pgLimitSelect'], 'map:pgLimitSelect rect must be captured while #pgViewPopover is open');
  assert.ok(rects['map:pgViewPopoverBtn'], 'map:pgViewPopoverBtn rect must be captured');
  assert.equal(popoverEl.hidden, true, '#pgViewPopover must be closed again before snapping map_folders');
  assert.equal(pgState.openPopover, '');
  assert.deepEqual(events, ['toggle:view->view', 'close']);

  // Counterfactual: if popover was ALREADY open, sequence must NOT toggle it closed before measuring
  pgState.openPopover = 'view';
  popoverEl.hidden = false;
  events.length = 0;
  const rectsAlreadyOpen = {};
  await collectMapToolbarRectsSequence({
    cdp,
    collectCockpitRects: async (selectorsMap) => {
      for (const [key, sel] of Object.entries(selectorsMap)) {
        const isVisible = visibleSelectors.has(sel) || (popoverSelectors.has(sel) && !popoverEl.hidden);
        if (isVisible) rectsAlreadyOpen[key] = { x: 10, y: 20, w: 90, h: 28, cx: 55, cy: 34 };
      }
    },
  });
  assert.ok(rectsAlreadyOpen['map:pgToggleWebglBtn'], 'Must still capture #pgToggleWebglBtn if popover started open');
  assert.equal(popoverEl.hidden, true, 'Must always close popover in finally');
  assert.deepEqual(events, ['close']);
});

// ============================================================================
// AUD-962: Valid #pgLimitSelect options & awaiting async pgLoadGraph reload
// ============================================================================

test('AUD-962: setNodeLimitAndAwaitGraphInPage rejects invalid limit "400" and awaits async pgLoadGraph before view/lens updates', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-showcase-8m-media.mjs'), 'utf8');
  assert.doesNotMatch(src, /sel\.value\s*=\s*'400'/, 'Must not set invalid #pgLimitSelect option "400"');
  assert.doesNotMatch(src, /pgChangeNodeLimit\('400'\)/, 'Must not pass invalid option "400" to pgChangeNodeLimit');

  const events = [];
  const selectEl = {
    value: '1500',
    options: VALID_PG_NODE_LIMIT_OPTIONS.map((v) => ({ value: v })),
  };
  const pgState = {
    mode: 'global',
    viewLevel: 'symbols',
    lens: 'path',
    maxNodes: 1500,
    loading: false,
    webglActive: false,
    renderMode: '2d',
    nodes: Array.from({ length: 1500 }, (_, i) => ({ id: `stale-${i}.ts`, x: 999, y: 999 })),
  };

  const ctx = vm.createContext({
    Date,
    setTimeout,
    Array,
    Number,
    String,
    Boolean,
    pgState,
    document: {
      getElementById(id) {
        return id === 'pgLimitSelect' ? selectEl : null;
      },
    },
    pgSetViewLevel(lvl) {
      events.push(`viewLevel:${lvl}:nodes=${pgState.nodes.length}:loading=${pgState.loading}`);
      pgState.viewLevel = lvl;
    },
    pgSetLens(lens) {
      events.push(`lens:${lens}:nodes=${pgState.nodes.length}:loading=${pgState.loading}`);
      pgState.lens = lens;
    },
    pgToggleFilter(kind) {
      events.push(`toggle:${kind}:nodes=${pgState.nodes.length}:loading=${pgState.loading}`);
      if (kind === 'webgl') {
        pgState.renderMode = 'webgl2';
        pgState.webglActive = true;
      }
    },
    // Mirrors 07-project-graph.js synchronous fire-and-forget pgChangeNodeLimit -> void pgLoadGraph()
    pgChangeNodeLimit(val) {
      const cap = Number(val);
      pgState.maxNodes = cap;
      events.push(`changeLimit:${cap}:viewLevel=${pgState.viewLevel}`);
      if (pgState.mode === 'global' && pgState.viewLevel !== 'symbols') {
        pgState.loading = true;
        setTimeout(() => {
          pgState.nodes = Array.from({ length: cap }, (_, i) => ({ id: `fresh-${cap}-${i}.ts`, x: i, y: i }));
          pgState.loading = false;
          events.push(`loadDone:${cap}`);
        }, 40);
      }
    },
  });

  // 1. Invalid option '400' must throw
  await assert.rejects(
    evalInMockCdpPage(ctx, setNodeLimitAndAwaitGraphInPage, '400', { viewLevel: 'files', lens: 'arch' }),
    /Invalid #pgLimitSelect option: "400"/i
  );

  // 2. Valid option '220' switches out of symbols, triggers reload, awaits loadDone BEFORE final viewLevel/lens
  const res220 = await evalInMockCdpPage(ctx, setNodeLimitAndAwaitGraphInPage, '220', {
    viewLevel: 'files',
    lens: 'arch',
    timeoutMs: 2000,
    pollMs: 10,
    settleMs: 10,
  });
  assert.equal(selectEl.value, '220');
  assert.equal(res220.limit, 220);
  assert.equal(res220.nodes, 220);
  assert.equal(res220.loading, false);
  assert.deepEqual(events, [
    'viewLevel:files:nodes=1500:loading=false',
    'changeLimit:220:viewLevel=files',
    'loadDone:220',
    'viewLevel:files:nodes=220:loading=false',
    'lens:arch:nodes=220:loading=false',
  ]);

  // 3. Valid option '1500' with enableWebgl=true awaits reload before toggling WebGL2
  events.length = 0;
  const res1500 = await evalInMockCdpPage(ctx, setNodeLimitAndAwaitGraphInPage, '1500', {
    viewLevel: 'files',
    enableWebgl: true,
    timeoutMs: 2000,
    pollMs: 10,
    settleMs: 10,
  });
  assert.equal(res1500.nodes, 1500);
  assert.equal(res1500.renderMode, 'webgl2');
  assert.deepEqual(events, [
    'changeLimit:1500:viewLevel=files',
    'loadDone:1500',
    'viewLevel:files:nodes=1500:loading=false',
    'toggle:webgl:nodes=1500:loading=false',
  ]);

  // 4. Timeout while pgState.loading remains true must throw explicitly
  const stuckState = { mode: 'global', viewLevel: 'files', loading: false, nodes: [] };
  const stuckCtx = vm.createContext({
    Date,
    setTimeout,
    Array,
    Number,
    String,
    Boolean,
    pgState: stuckState,
    document: { getElementById: () => ({ value: '220', options: [{ value: '220' }] }) },
    pgChangeNodeLimit() {
      stuckState.loading = true;
    },
  });
  await assert.rejects(
    evalInMockCdpPage(stuckCtx, setNodeLimitAndAwaitGraphInPage, '220', {
      timeoutMs: 100,
      pollMs: 15,
      settleMs: 0,
    }),
    /timed out or returned empty graph/i
  );
});
