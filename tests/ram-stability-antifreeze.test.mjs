import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeTempDir, closeServerSafely, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  isIgnoredDirName,
  isLikelyMinifiedAsset,
  isEphemeralWorkspacePath,
} from '../core/ram/ram-index-helpers.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { SqliteKnowledgeHub } from '../core/sqlite-knowledge-hub.mjs';
import { dispatchIpcRouteWithDeps } from '../core/ram/ram-ipc-router.mjs';
import { maintainCacheDir } from '../install.js';
import { querySingleRamDaemon } from '../sidecars/panel/lib/panel-state-skills.mjs';
import {
  invalidateRamCacheStatusCache,
  safeGetRamCacheStatus,
} from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeMinifiedJs(targetBytes = 40 * 1024) {
  const chunk = 'function a(x){return x+1;}var b=a(42);';
  return chunk.repeat(Math.ceil(targetBytes / chunk.length));
}

function makeNormalJs(lineCount = 1400) {
  const lines = [];
  for (let i = 0; i < lineCount; i++) {
    lines.push(`export function computeItem${i}(x) { return x + ${i}; }`);
  }
  return lines.join('\n') + '\n';
}

async function getUnusedLocalPort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await closeServerSafely(srv);
  return port;
}

// ============================================================================
// Part 1: Bundle & Ephemeral Workspace Filtering
// ============================================================================

test('1a. isIgnoredDirName filters static + dist-variant dirs without false positives on distributed/distance', () => {
  for (const ignored of [
    '.git',
    'node_modules',
    'dist',
    'DIST',
    'workbench-dist',
    'dist-ssr',
    'web_dist',
    'app.dist',
    'dist.prod',
    'Frontend-Dist',
    'build',
    '.next',
  ]) {
    assert.equal(isIgnoredDirName(ignored), true, `Expected ${ignored} to be ignored`);
  }

  for (const allowed of [
    'distributed',
    'distance',
    'distill',
    'redistribution',
    'src',
    'core',
    'components',
    '',
  ]) {
    assert.equal(isIgnoredDirName(allowed), false, `Expected ${allowed} NOT to be ignored`);
  }

  const ws = makeTempDir('amr-stab-dir-');
  fs.mkdirSync(path.join(ws, 'workbench-dist'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'dist-ssr'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'distributed'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'distance'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'workbench-dist', 'bundle.js'), 'export const skip1 = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'dist-ssr', 'server.js'), 'export const skip2 = 2;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'distributed', 'worker.js'), 'export const keep1 = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'distance', 'calc.js'), 'export const keep2 = 2;\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 512, defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    assert.equal(engine.shouldIndexFile('workbench-dist/bundle.js', 64), false);
    assert.equal(engine.shouldIndexFile('dist-ssr/server.js', 64), false);
    assert.equal(engine.shouldIndexFile('distributed/worker.js', 64), true);
    assert.equal(engine.shouldIndexFile('distance/calc.js', 64), true);

    const res = engine.warmWorkspace(ws, { startWatcher: false });
    assert.equal(res.ok, true);
    const wsSlot = engine.getOrCreateWorkspace(ws);
    assert.equal(wsSlot.files.has('workbench-dist/bundle.js'), false);
    assert.equal(wsSlot.files.has('dist-ssr/server.js'), false);
    assert.equal(wsSlot.files.has('distributed/worker.js'), true);
    assert.equal(wsSlot.files.has('distance/calc.js'), true);
  } finally {
    engine.close();
  }
});

test('1b. isLikelyMinifiedAsset rejects large minified JS/CSS while preserving normal code, small files, and JSON/MD', async () => {
  const bigMinified = makeMinifiedJs(40 * 1024);
  const bigMinifiedBuf = Buffer.from(bigMinified, 'utf8');
  const smallMinifiedBuf = Buffer.from(makeMinifiedJs(10 * 1024), 'utf8');
  const bigNormalBuf = Buffer.from(makeNormalJs(1400), 'utf8');

  assert.equal(isLikelyMinifiedAsset(bigMinifiedBuf, '.js'), true);
  assert.equal(isLikelyMinifiedAsset(bigMinified, '.mjs', 1), true);
  assert.equal(isLikelyMinifiedAsset(bigMinifiedBuf, '.cjs', 2), true);
  assert.equal(isLikelyMinifiedAsset(bigMinifiedBuf, '.css'), true);

  // Counterfactuals
  assert.equal(isLikelyMinifiedAsset(smallMinifiedBuf, '.js'), false, '< 32 KB must not be flagged');
  assert.equal(isLikelyMinifiedAsset(bigNormalBuf, '.js'), false, 'normal multi-line JS must not be flagged');
  assert.equal(isLikelyMinifiedAsset(bigMinifiedBuf, '.json'), false, '.json must not be flagged');
  assert.equal(isLikelyMinifiedAsset(bigMinifiedBuf, '.md'), false, '.md must not be flagged');
  assert.equal(isLikelyMinifiedAsset(bigMinifiedBuf, '.txt'), false, '.txt must not be flagged');

  const ws = makeTempDir('amr-stab-min-');
  const normalPath = path.join(ws, 'normal.js');
  const chunkPath = path.join(ws, 'vendor-chunk.js');
  const cssPath = path.join(ws, 'vendor-styles.css');
  const jsonPath = path.join(ws, 'data.json');
  const replaceablePath = path.join(ws, 'replaceable.js');

  fs.writeFileSync(normalPath, makeNormalJs(40), 'utf8');
  fs.writeFileSync(chunkPath, bigMinified, 'utf8');
  fs.writeFileSync(cssPath, '.a{color:red}'.repeat(4000), 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify({ payload: 'x'.repeat(40 * 1024) }), 'utf8');
  fs.writeFileSync(replaceablePath, 'export const beforeMin = 1;\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 512, defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    const syncRes = engine.warmWorkspace(ws, { startWatcher: false });
    assert.equal(syncRes.ok, true);
    const wsSlot = engine.getOrCreateWorkspace(ws);
    assert.equal(wsSlot.files.has('normal.js'), true);
    assert.equal(wsSlot.files.has('data.json'), true);
    assert.equal(wsSlot.files.has('replaceable.js'), true);
    assert.equal(wsSlot.files.has('vendor-chunk.js'), false, 'Minified JS must be skipped in warmWorkspace');
    assert.equal(wsSlot.files.has('vendor-styles.css'), false, 'Minified CSS must be skipped in warmWorkspace');

    // Overwrite previously indexed file with minified bundle -> upsertFile must evict stale prev and return null
    fs.writeFileSync(replaceablePath, bigMinified, 'utf8');
    const upsertRes = engine.upsertFile(ws, replaceablePath);
    assert.equal(upsertRes, null);
    assert.equal(wsSlot.files.has('replaceable.js'), false, 'Stale entry must be removed when overwritten by minified bundle');

    // Verify warmWorkspaceAsync also skips minified assets before worker parse
    engine.evict(ws);
    const asyncRes = await engine.warmWorkspaceAsync(ws, { startWatcher: false });
    assert.equal(asyncRes.ok, true);
    const wsSlot2 = engine.getOrCreateWorkspace(ws);
    assert.equal(wsSlot2.files.has('normal.js'), true);
    assert.equal(wsSlot2.files.has('data.json'), true);
    assert.equal(wsSlot2.files.has('vendor-chunk.js'), false);
    assert.equal(wsSlot2.files.has('vendor-styles.css'), false);
    assert.equal(wsSlot2.files.has('replaceable.js'), false);
  } finally {
    engine.close();
  }
});

test('1c. isEphemeralWorkspacePath catches worktrees & brain scratch without matching dev scratch or os.tmpdir', async () => {
  assert.equal(isEphemeralWorkspacePath('C:\\Users\\Vasili\\.gemini\\antigravity\\worktrees\\proj-1'), true);
  assert.equal(isEphemeralWorkspacePath('C:\\Users\\Vasili\\.gemini\\antigravity-ide\\worktrees\\proj-2'), true);
  assert.equal(isEphemeralWorkspacePath('/home/dev/.gemini/antigravity-cli/brain/conv-123/scratch'), true);
  assert.equal(isEphemeralWorkspacePath('/home/dev/.gemini/antigravity/brain/conv-123/scratch/sub'), true);

  // Critical counterfactuals: dev repos under /.gemini/antigravity/scratch/ and os.tmpdir() MUST NOT match
  assert.equal(isEphemeralWorkspacePath('C:\\Users\\Vasili\\.gemini\\antigravity\\scratch\\antigravity-model-router'), false);
  assert.equal(isEphemeralWorkspacePath('/home/dev/.gemini/antigravity/scratch/my-repo'), false);
  assert.equal(isEphemeralWorkspacePath(os.tmpdir()), false);
  assert.equal(isEphemeralWorkspacePath(path.join(os.tmpdir(), 'amr-test-unit')), false);
  assert.equal(isEphemeralWorkspacePath('C:\\Projects\\app'), false);

  // Verify warmWorkspace & warmWorkspaceAsync skip SQLite ast_meta_cache for ephemeral workspace
  const tmpBase = makeTempDir('amr-stab-eph-');
  const ephWs = path.join(tmpBase, '.gemini', 'antigravity', 'worktrees', 'ephemeral-wt-1');
  fs.mkdirSync(ephWs, { recursive: true });
  fs.writeFileSync(path.join(ephWs, 'index.mjs'), 'export function ephFn() { return 1; }\n', 'utf8');

  const dbPath = path.join(tmpBase, 'hub.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath });
  const engine = new RamMemoryEngine({
    budgetMb: 512,
    defaultStartWatcher: false,
    sqliteKnowledgeEnabled: true,
    knowledgeHub: hub,
  });
  let loadCalls = 0;
  let saveCalls = 0;
  const origLoad = hub.loadAstMetaMap.bind(hub);
  const origSave = hub.saveAstMetaBatch.bind(hub);
  hub.loadAstMetaMap = (...args) => { loadCalls += 1; return origLoad(...args); };
  hub.saveAstMetaBatch = (...args) => { saveCalls += 1; return origSave(...args); };

  try {
    const directSave = origSave(ephWs, [{ relPath: 'index.mjs', sha1: '1'.repeat(16), symbolsWithRanges: [] }]);
    assert.equal(directSave.ok, true);
    assert.equal(directSave.saved, 0);
    assert.equal(directSave.skipped, 'ephemeral');

    const w1 = engine.warmWorkspace(ephWs, { startWatcher: false });
    assert.equal(w1.ok, true);
    assert.equal(w1.filesLoaded, 1);
    assert.equal(loadCalls, 0, 'warmWorkspace must skip _loadCachedAstMap for ephemeral workspace');
    assert.equal(saveCalls, 0, 'warmWorkspace must skip saveAstMetaBatch for ephemeral workspace');

    engine.evict(ephWs);
    const w2 = await engine.warmWorkspaceAsync(ephWs, { startWatcher: false });
    assert.equal(w2.ok, true);
    assert.equal(w2.filesLoaded, 1);
    assert.equal(loadCalls, 0, 'warmWorkspaceAsync must skip _loadCachedAstMap for ephemeral workspace');
    assert.equal(saveCalls, 0, 'warmWorkspaceAsync must skip saveAstMetaBatch for ephemeral workspace');
    assert.equal(hub.getStats().astCachedFilesCount, 0);
  } finally {
    engine.close();
    hub.close();
  }
});

// ============================================================================
// Part 2: SQLite ast_meta_cache Prune, Compaction & Installer Maintenance
// ============================================================================

test('2a. pruneStaleAstMetaWorkspaces prunes ephemeral, missing, old, and over-quota workspaces + VACUUM + json_fallback + busy', () => {
  const tmpDir = makeTempDir('amr-stab-sql-');
  const dbPath = path.join(tmpDir, 'tunnel-knowledge.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath });

  const wsFresh1 = path.join(tmpDir, 'ws-fresh-1');
  const wsFresh2 = path.join(tmpDir, 'ws-fresh-2');
  const wsFresh3 = path.join(tmpDir, 'ws-fresh-3');
  const wsOld = path.join(tmpDir, 'ws-old');
  const wsMissing = path.join(tmpDir, 'ws-deleted-missing');
  const wsEph = path.join(tmpDir, '.gemini', 'antigravity', 'worktrees', 'wt-stale');
  for (const d of [wsFresh1, wsFresh2, wsFresh3, wsOld, wsEph]) {
    fs.mkdirSync(d, { recursive: true });
  }

  try {
    const db = hub._ensureDb();
    assert.ok(db, 'Expected SQLite backend to initialize');
    const now = Date.now();
    const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)).replace(/\\/g, '/').replace(/\/+$/, '');
    const insertStmt = db.prepare(
      'INSERT INTO ast_meta_cache (ws_key, rel_path, sha1, meta_json, updated_at) VALUES (?, ?, ?, ?, ?)'
    );
    const bigMeta = JSON.stringify({ symbolsWithRanges: [{ name: 'fn', startLine: 1, endLine: 2 }], pad: 'x'.repeat(2048) });

    insertStmt.run(norm(wsFresh1), 'a.mjs', 'a1', bigMeta, now);
    insertStmt.run(norm(wsFresh2), 'b.mjs', 'b1', bigMeta, now - 1000);
    insertStmt.run(norm(wsFresh3), 'c.mjs', 'c1', bigMeta, now - 2000); // rank 2 -> exceeds maxWorkspaces=2
    insertStmt.run(norm(wsOld), 'old.mjs', 'o1', bigMeta, now - 20 * 24 * 60 * 60 * 1000); // > 14d
    insertStmt.run(norm(wsMissing), 'gone.mjs', 'g1', bigMeta, now); // missing on disk
    insertStmt.run(norm(wsEph), 'eph.mjs', 'e1', bigMeta, now); // ephemeral path

    const pruneRes = hub.pruneStaleAstMetaWorkspaces({
      maxWorkspaces: 2,
      maxAgeMs: 14 * 24 * 60 * 60 * 1000,
      removeMissing: true,
      removeEphemeral: true,
      vacuum: true,
      nowMs: now,
    });
    assert.equal(pruneRes.ok, true);
    assert.equal(pruneRes.prunedWorkspaces, 4);
    assert.equal(pruneRes.deletedRows, 4);
    assert.equal(pruneRes.vacuumed, true);

    assert.equal(hub.loadAstMetaMap(wsFresh1).size, 1);
    assert.equal(hub.loadAstMetaMap(wsFresh2).size, 1);
    assert.equal(hub.loadAstMetaMap(wsFresh3).size, 0);
    assert.equal(hub.loadAstMetaMap(wsOld).size, 0);
    assert.equal(hub.loadAstMetaMap(wsMissing).size, 0);
    assert.equal(hub.loadAstMetaMap(wsEph).size, 0);

    // Second prune with nothing stale must not VACUUM
    const secondPrune = hub.pruneStaleAstMetaWorkspaces({ maxWorkspaces: 2, vacuum: true, nowMs: now });
    assert.equal(secondPrune.ok, true);
    assert.equal(secondPrune.deletedRows, 0);
    assert.equal(secondPrune.vacuumed, false);

    // maybeAutoPruneAstMeta rate-limiting & threshold check
    hub._lastAstPruneTs = 0;
    const autoLow = hub.maybeAutoPruneAstMeta({ rowThreshold: 30_000 });
    assert.equal(autoLow.ok, true);
    assert.equal(autoLow.skipped, 'below_threshold');
    const autoRate = hub.maybeAutoPruneAstMeta({ rowThreshold: 0 });
    assert.equal(autoRate.ok, true);
    assert.equal(autoRate.skipped, 'rate_limited');
  } finally {
    hub.close();
  }

  // json_fallback backend parity
  const fbHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'fb.sqlite'), forceFallback: true });
  try {
    const now = Date.now();
    fbHub.saveAstMetaBatch(wsFresh1, [{ relPath: 'a.mjs', sha1: 'a1', symbolsWithRanges: [] }]);
    fbHub.saveAstMetaBatch(wsFresh2, [{ relPath: 'b.mjs', sha1: 'b1', symbolsWithRanges: [] }]);
    fbHub.saveAstMetaBatch(wsMissing, [{ relPath: 'm.mjs', sha1: 'm1', symbolsWithRanges: [] }]);
    const fbPrune = fbHub.pruneStaleAstMetaWorkspaces({ maxWorkspaces: 1, removeMissing: true, nowMs: now + 5000 });
    assert.equal(fbPrune.ok, true);
    assert.equal(fbPrune.prunedWorkspaces, 2);
    assert.equal(fbPrune.deletedRows, 2);
    assert.equal(fbPrune.vacuumed, false);
  } finally {
    fbHub.close();
  }

  // Transient sqlite_busy handling
  const busyHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'busy.sqlite') });
  busyHub.backend = 'sqlite_wal';
  busyHub._ensureDb = () => ({
    prepare() {
      throw new Error('SQLITE_BUSY: database is locked');
    },
  });
  const busyRes = busyHub.pruneStaleAstMetaWorkspaces({ vacuum: true });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.error, 'sqlite_busy');
  assert.equal(busyRes.transient, true);
  assert.equal(busyRes.prunedWorkspaces, 0);
  assert.equal(busyRes.deletedRows, 0);
  assert.equal(busyRes.vacuumed, false);
});

test('2b. install.js maintainCacheDir prunes stale SQLite AST cache and reports astPruned', () => {
  const tmpDir = makeTempDir('amr-stab-inst-');
  const emptyCache = path.join(tmpDir, 'empty-cache');
  fs.mkdirSync(emptyCache, { recursive: true });
  const emptyRes = maintainCacheDir(emptyCache);
  assert.equal(emptyRes.astPruned, 0);
  assert.equal(fs.existsSync(path.join(emptyCache, 'tunnel-knowledge.sqlite')), false, 'Must not create DB when absent');

  const cacheDir = path.join(tmpDir, 'populated-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const dbPath = path.join(cacheDir, 'tunnel-knowledge.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath });
  const goneWs = path.join(tmpDir, 'removed-workspace');
  try {
    hub.saveAstMetaBatch(goneWs, [
      { relPath: 'a.mjs', sha1: '1111111111111111', symbolsWithRanges: [] },
      { relPath: 'b.mjs', sha1: '2222222222222222', symbolsWithRanges: [] },
    ]);
  } finally {
    hub.close();
  }

  const maintRes = maintainCacheDir(cacheDir);
  assert.equal(maintRes.astPruned, 2);
});

// ============================================================================
// Part 3: Non-Blocking Event Loop & Fast GET /health
// ============================================================================

test('3a. warmWorkspaceAsync yields cooperatively to event loop and aborts cleanly on mid-flight eviction', async () => {
  const ws = makeTempDir('amr-stab-yield-');
  for (let d = 0; d < 6; d++) {
    const sub = path.join(ws, `mod_${d}`);
    fs.mkdirSync(sub, { recursive: true });
    for (let f = 0; f < 16; f++) {
      fs.writeFileSync(
        path.join(sub, `file_${f}.mjs`),
        `export function fn_${d}_${f}(v) {\n  const x = v + ${d + f};\n  return x * 2;\n}\n`.repeat(10),
        'utf8'
      );
    }
  }

  const engine = new RamMemoryEngine({ budgetMb: 512, defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    let ticksDuringWarm = 0;
    const timer = setInterval(() => {
      ticksDuringWarm += 1;
    }, 5);
    let warmRes;
    try {
      warmRes = await engine.warmWorkspaceAsync(ws, { startWatcher: false });
    } finally {
      clearInterval(timer);
    }
    assert.equal(warmRes.ok, true);
    assert.equal(warmRes.filesLoaded, 96);
    assert.ok(ticksDuringWarm >= 1, `Expected event-loop timer to fire during async warm, got ${ticksDuringWarm} ticks`);

    // Mid-flight eviction race test
    engine.evict(ws);
    const warmPromise = engine.warmWorkspaceAsync(ws, { startWatcher: false });
    await new Promise((r) => setImmediate(r));
    engine.evict(ws);
    const raceRes = await warmPromise;
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.evicted, true);
    const wsKey = process.platform === 'win32' ? path.resolve(ws).toLowerCase() : path.resolve(ws);
    assert.equal(engine.workspaces.has(wsKey), false, 'Evicted workspace must not re-appear after async warm race');
  } finally {
    engine.close();
  }
});

test('3b. getStats({ skipFsProbe }) throttles existsSync and GET /health caches sentinelSnap for 5s', async () => {
  const ws = makeTempDir('amr-stab-health-');
  fs.writeFileSync(path.join(ws, 'app.mjs'), 'export const alive = true;\n', 'utf8');
  const engine = new RamMemoryEngine({ budgetMb: 512, defaultStartWatcher: false, sqliteKnowledgeEnabled: false });

  try {
    engine.warmWorkspace(ws, { startWatcher: false });
    const wsSlot = engine.getOrCreateWorkspace(ws);
    assert.ok(wsSlot);

    // Delete directory on disk
    fs.rmSync(ws, { recursive: true, force: true });

    // skipFsProbe: true within 15s keeps cached stats without probing disk
    const fastStats = engine.getStats({ skipFsProbe: true });
    assert.equal(fastStats.workspaces.length, 1, 'skipFsProbe:true must throttle existsSync within 15s');

    // Backdating _lastExistsCheckTs > 15s triggers probe & eviction even with skipFsProbe: true
    wsSlot._lastExistsCheckTs = Date.now() - 16_000;
    const probedStats = engine.getStats({ skipFsProbe: true });
    assert.equal(probedStats.workspaces.length, 0, 'skipFsProbe:true must probe after 15s throttle expires');

    // Default getStats() (skipFsProbe=false) immediately evicts missing dir
    const ws2 = makeTempDir('amr-stab-health2-');
    fs.writeFileSync(path.join(ws2, 'b.mjs'), 'export const b = 2;\n', 'utf8');
    engine.warmWorkspace(ws2, { startWatcher: false });
    fs.rmSync(ws2, { recursive: true, force: true });
    const immediateStats = engine.getStats();
    assert.equal(immediateStats.workspaces.length, 0, 'Default getStats() must evict missing dir immediately');
  } finally {
    engine.close();
  }

  // GET /health router checks: passes { skipFsProbe: true } & caches sentinelSnap
  const getStatsCalls = [];
  const mockEngine = {
    getStats(opts) {
      getStatsCalls.push(opts);
      return { budgetMb: 512, cacheUsedMb: 1, workspaces: [] };
    },
  };
  let sentinelCalls = 0;
  const mockSentinel = {
    currentState: 'idle',
    lastPreemptTs: 0,
    lastActivityTs: 1000,
    async getStatusSnapshot(wsRoot) {
      sentinelCalls += 1;
      return { ok: true, state: this.currentState, wsRoot, seq: sentinelCalls };
    },
  };

  const deps = {
    resolveDefaultWorkspace: () => 'C:\\repo\\alpha',
    getCpuStatusSnapshot: () => ({ workers: 4 }),
  };

  const h1 = await dispatchIpcRouteWithDeps('GET', '/health', {}, { engine: mockEngine, sentinel: mockSentinel }, deps);
  const h2 = await dispatchIpcRouteWithDeps('GET', '/health', {}, { engine: mockEngine, sentinel: mockSentinel }, deps);
  assert.equal(h1.status, 200);
  assert.equal(h1.body.ok, true);
  assert.equal(h1.body.pid, process.pid);
  assert.deepEqual(h1.body.cpu, { workers: 4 });
  assert.equal(sentinelCalls, 1, 'Second GET /health within 5s must reuse cached sentinelSnap');
  assert.deepEqual(h2.body.sentinel, h1.body.sentinel);
  assert.deepEqual(getStatsCalls[0], { skipFsProbe: true });
  assert.deepEqual(getStatsCalls[1], { skipFsProbe: true });

  // Changing sentinel activity invalidates cache immediately
  mockSentinel.lastActivityTs = 2000;
  const h3 = await dispatchIpcRouteWithDeps('GET', '/health', {}, { engine: mockEngine, sentinel: mockSentinel }, deps);
  assert.equal(sentinelCalls, 2, 'Sentinel state/activity change must invalidate /health cache');
  assert.equal(h3.body.sentinel.seq, 2);
});

// ============================================================================
// Part 4: Panel RAM Status Resilience (timeout vs ECONNREFUSED)
// ============================================================================

test('4a. querySingleRamDaemon sets metaOut.reason accurately while always returning null on failures', async () => {
  // 1. Dead PID
  const metaDead = {};
  const resDead = await querySingleRamDaemon({ pid: 99999999, port: 12345, token: 'tok' }, 200, metaDead);
  assert.equal(resDead, null);
  assert.equal(metaDead.reason, 'dead_pid');

  // 2. ECONNREFUSED on closed port
  const closedPort = await getUnusedLocalPort();
  const metaRefused = {};
  const resRefused = await querySingleRamDaemon({ pid: process.pid, port: closedPort, token: 'tok' }, 400, metaRefused);
  assert.equal(resRefused, null);
  assert.equal(metaRefused.reason, 'conn_refused');

  // 3. Timeout on stalled server
  const stalledSrv = http.createServer((_req, _res) => {
    // intentionally never respond
  });
  await new Promise((r) => stalledSrv.listen(0, '127.0.0.1', r));
  try {
    const metaTimeout = {};
    const resTimeout = await querySingleRamDaemon(
      { pid: process.pid, port: stalledSrv.address().port, token: 'tok' },
      120,
      metaTimeout
    );
    assert.equal(resTimeout, null);
    assert.equal(metaTimeout.reason, 'timeout');
  } finally {
    await closeServerSafely(stalledSrv);
  }

  // 4. HTTP 500 error
  const errSrv = http.createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((r) => errSrv.listen(0, '127.0.0.1', r));
  try {
    const metaHttp = {};
    const resHttp = await querySingleRamDaemon(
      { pid: process.pid, port: errSrv.address().port, token: 'tok' },
      400,
      metaHttp
    );
    assert.equal(resHttp, null);
    assert.equal(metaHttp.reason, 'http_error');
  } finally {
    await closeServerSafely(errSrv);
  }

  // 5. Invalid JSON -> parse_error
  const badJsonSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('{not-json');
  });
  await new Promise((r) => badJsonSrv.listen(0, '127.0.0.1', r));
  try {
    const metaParse = {};
    const resParse = await querySingleRamDaemon(
      { pid: process.pid, port: badJsonSrv.address().port, token: 'tok' },
      400,
      metaParse
    );
    assert.equal(resParse, null);
    assert.equal(metaParse.reason, 'parse_error');
  } finally {
    await closeServerSafely(badJsonSrv);
  }
});

test('4b. safeGetRamCacheStatus reports active+busy on timeout with live PID and active:false on ECONNREFUSED', async () => {
  const collectorsSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'sidecars', 'panel', 'lib', 'panel-telemetry-collectors.mjs'),
    'utf8'
  );
  assert.match(collectorsSrc, /const RAM_STATUS_GRACE_MS = 90_000;/);

  const tmpCache = makeTempDir('amr-stab-panel-');
  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  invalidateRamCacheStatusCache();

  let serverMode = 'hang';
  const srv = http.createServer((_req, res) => {
    if (serverMode === 'hang') return;
    if (serverMode === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          stats: {
            budgetMb: 4096,
            cacheUsedMb: 12.5,
            hits: 5,
            misses: 1,
            searches: 2,
            slices: 3,
            workspaces: [{ workspace: 'C:\\repo\\demo', files: 42, symbols: 100, cacheMb: 12.5, watching: true }],
          },
        })
      );
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const srvPort = srv.address().port;
  const closedPort = await getUnusedLocalPort();

  try {
    const daemonFile = path.join(tmpCache, 'ram-daemon.json');

    // Case 1: Cold start (no prior grace snap) + live PID + /health timeout -> active:true, busy:true, _isGraceSnap:true
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({
        pid: process.pid,
        port: srvPort,
        token: 'secret-tok',
        workspaces: ['C:\\repo\\demo'],
      }),
      'utf8'
    );
    const coldBusy = await safeGetRamCacheStatus({ ramCacheEnabled: true }, { timeoutMs: 120 });
    assert.equal(coldBusy.active, true);
    assert.equal(coldBusy.busy, true);
    assert.equal(coldBusy._isGraceSnap, true);
    assert.equal(coldBusy.instancesCount, 1);
    assert.equal(coldBusy.workspaces.length, 1);
    assert.equal(coldBusy.workspaces[0].workspace, 'C:\\repo\\demo');

    // Case 2: Live response primes grace snap -> subsequent timeout preserves cached stats + busy:true
    serverMode = 'ok';
    const liveSnap = await safeGetRamCacheStatus({ ramCacheEnabled: true }, { timeoutMs: 500 });
    assert.equal(liveSnap.active, true);
    assert.equal(liveSnap.cacheUsedMb, 12.5);

    serverMode = 'hang';
    const warmBusy = await safeGetRamCacheStatus({ ramCacheEnabled: true }, { timeoutMs: 120 });
    assert.equal(warmBusy.active, true);
    assert.equal(warmBusy.busy, true);
    assert.equal(warmBusy._isGraceSnap, true);
    assert.equal(warmBusy.cacheUsedMb, 12.5, 'Grace snap must preserve cached telemetry while busy');

    // Case 3: Counterfactual — ECONNREFUSED on closed port with no grace snap MUST return active:false
    invalidateRamCacheStatusCache();
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({
        pid: process.pid,
        port: closedPort,
        token: 'secret-tok',
        workspaces: ['C:\\repo\\demo'],
      }),
      'utf8'
    );
    const refusedSnap = await safeGetRamCacheStatus({ ramCacheEnabled: true }, { timeoutMs: 300 });
    assert.equal(refusedSnap.active, false, 'ECONNREFUSED must return active:false without grace snap');
    assert.notEqual(refusedSnap.busy, true);

    // Case 4: Counterfactual — HTTP 500 with no grace snap MUST return active:false
    invalidateRamCacheStatusCache();
    serverMode = 'error500';
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({
        pid: process.pid,
        port: srvPort,
        token: 'secret-tok',
      }),
      'utf8'
    );
    const httpErrSnap = await safeGetRamCacheStatus({ ramCacheEnabled: true }, { timeoutMs: 300 });
    assert.equal(httpErrSnap.active, false, 'HTTP 500 must return active:false without grace snap');
  } finally {
    invalidateRamCacheStatusCache();
    await closeServerSafely(srv);
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
  }
});
