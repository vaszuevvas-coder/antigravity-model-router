import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { SqliteKnowledgeHub } from '../core/sqlite-knowledge-hub.mjs';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

registerSuiteLifecycle(test);

test('AUD-036: RamMemoryEngine allows workspace paths starting with ".." while still blocking parent escapes', () => {
  const parentDir = makeTempDir('amr-aud036-parent-');
  const wsDir = path.join(parentDir, 'workspace');
  const metaDir = path.join(wsDir, '..meta');
  fs.mkdirSync(metaDir, { recursive: true });

  const dotDotConfig = path.join(wsDir, '..config.json');
  const dotDotModule = path.join(metaDir, 'index.mjs');
  const outsideFile = path.join(parentDir, 'outside.mjs');

  fs.writeFileSync(dotDotConfig, '{"name":"dotdot-config"}\n', 'utf8');
  fs.writeFileSync(dotDotModule, 'export function dotDotHelper() { return 42; }\n', 'utf8');
  fs.writeFileSync(outsideFile, 'export const secretOutside = true;\n', 'utf8');

  const engine = new RamMemoryEngine({
    defaultStartWatcher: false,
    sqliteKnowledgeEnabled: false,
  });

  try {
    const upConfig = engine.upsertFile(wsDir, '..config.json', { rebuildDeps: false });
    assert.ok(upConfig, 'upsertFile must accept valid workspace file "..config.json"');
    assert.equal(upConfig.relPath, '..config.json');

    const upMod = engine.upsertFile(wsDir, dotDotModule, { rebuildDeps: false });
    assert.ok(upMod, 'upsertFile must accept valid workspace file "..meta/index.mjs"');
    assert.equal(upMod.relPath, '..meta/index.mjs');

    const resolvedCfg = engine.resolveWorkspaceEntry(wsDir, '..config.json');
    assert.ok(resolvedCfg, 'resolveWorkspaceEntry must resolve "..config.json"');
    assert.equal(resolvedCfg.relPath, '..config.json');

    const resolvedMod = engine.resolveWorkspaceEntry(wsDir, '..meta/index.mjs');
    assert.ok(resolvedMod, 'resolveWorkspaceEntry must resolve "..meta/index.mjs"');
    assert.equal(resolvedMod.relPath, '..meta/index.mjs');

    const sliceCfg = engine.slice(wsDir, '..config.json', 1, 5);
    assert.equal(sliceCfg.ok, true, `slice("..config.json") failed: ${sliceCfg.formatted}`);
    assert.match(sliceCfg.formatted, /dotdot-config/);

    const sliceMod = engine.slice(wsDir, '..meta/index.mjs', 1, 5);
    assert.equal(sliceMod.ok, true, `slice("..meta/index.mjs") failed: ${sliceMod.formatted}`);
    assert.match(sliceMod.formatted, /dotDotHelper/);

    // Escapes outside workspace must remain strictly blocked
    assert.equal(engine.upsertFile(wsDir, '../outside.mjs', { rebuildDeps: false }), null);
    assert.equal(engine.upsertFile(wsDir, outsideFile, { rebuildDeps: false }), null);
    assert.equal(engine.resolveWorkspaceEntry(wsDir, '../outside.mjs'), null);
    assert.equal(engine.resolveWorkspaceEntry(wsDir, '..'), null);

    const escapeSlice = engine.slice(wsDir, '../outside.mjs', 1, 5);
    assert.equal(escapeSlice.ok, false);
    assert.match(escapeSlice.formatted, /outside the workspace boundary/i);

    const dotDotOnlySlice = engine.slice(wsDir, '..', 1, 5);
    assert.equal(dotDotOnlySlice.ok, false);
    assert.match(dotDotOnlySlice.formatted, /outside the workspace boundary/i);
  } finally {
    engine.close();
  }
});

test('AUD-035: warmWorkspaceAsync frees already-staged SharedRamArena slices if staging loop throws mid-batch', async () => {
  const wsDir = makeTempDir('amr-aud035-');
  for (let i = 1; i <= 4; i++) {
    fs.writeFileSync(
      path.join(wsDir, `mod${i}.mjs`),
      `export function fn${i}(x) { return x + ${i}; }\n`,
      'utf8'
    );
  }

  const engine = new RamMemoryEngine({
    defaultStartWatcher: false,
    sqliteKnowledgeEnabled: false,
  });

  try {
    const ws = engine.getOrCreateWorkspace(wsDir);
    assert.ok(ws?.arena, 'Workspace must initialize SharedRamArena');

    const origWriteBuffer = ws.arena.writeBuffer.bind(ws.arena);
    let stageWrites = 0;
    ws.arena.writeBuffer = (key, buf) => {
      if (String(key).startsWith('\0stage:')) {
        stageWrites += 1;
        if (stageWrites === 3) {
          throw new RangeError('Simulated SharedArrayBuffer OOM during staging');
        }
      }
      return origWriteBuffer(key, buf);
    };

    await assert.rejects(
      () => engine.warmWorkspaceAsync(wsDir, { startWatcher: false }),
      /Simulated SharedArrayBuffer OOM during staging/
    );

    const leakedStageKeys = Array.from(ws.arena.files.keys()).filter((k) => String(k).startsWith('\0stage:'));
    assert.deepEqual(leakedStageKeys, [], 'All staged arena slices must be freed on mid-loop throw');
    assert.equal(ws._warmAsyncPromise, null, 'Pending warmAsyncPromise must be cleared in finally');
  } finally {
    engine.close();
  }
});

test('AUD-037: overlapping synchronous ensureWarm during warmWorkspaceAsync avoids duplicate rebuildReverseDeps and cache wipe', async () => {
  const wsDir = makeTempDir('amr-aud037-');
  fs.writeFileSync(path.join(wsDir, 'c.mjs'), 'export const C = 3;\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'b.mjs'), "import { C } from './c.mjs';\nexport const B = C + 2;\n", 'utf8');
  fs.writeFileSync(path.join(wsDir, 'a.mjs'), "import { B } from './b.mjs';\nexport function runA() { return B + 1; }\n", 'utf8');

  const engine = new RamMemoryEngine({
    defaultStartWatcher: false,
    sqliteKnowledgeEnabled: false,
  });

  try {
    const ws = engine.getOrCreateWorkspace(wsDir);
    let rebuildCalls = 0;
    const origRebuild = engine.rebuildReverseDeps.bind(engine);
    engine.rebuildReverseDeps = (targetWs) => {
      rebuildCalls += 1;
      return origRebuild(targetWs);
    };

    // Start async warm; it yields at await import('./cpu-worker-pool.mjs') / await runCpuBatch(...)
    const asyncWarmPromise = engine.warmWorkspaceAsync(wsDir, { startWatcher: false });

    // Before async warm finishes, a foreground call triggers synchronous ensureWarm
    assert.equal(ws.warmedAt, 0, 'Workspace should still be cold before async warm completes');
    engine.ensureWarm(wsDir, { startWatcher: false });
    assert.ok(ws.warmedAt > 0, 'Synchronous ensureWarm must warm the workspace');
    assert.equal(ws.files.size, 3);
    assert.equal(rebuildCalls, 1);

    // Populate derived caches built after sync warm
    ws.repoMapCache.set('__aud037_sentinel__', { text: 'kept', builtAt: Date.now() });
    const sentinelSymbolGraph = { nodes: new Map([['runA', {}]]), sentinel: true };
    ws.symbolGraph = sentinelSymbolGraph;

    const asyncRes = await asyncWarmPromise;
    assert.equal(asyncRes.ok, true, 'Async warm must still report ok:true when superseded by sync warm');
    assert.equal(asyncRes.filesLoaded, 3);
    assert.equal(rebuildCalls, 1, 'Async warm must NOT run a duplicate rebuildReverseDeps after sync warm completed');
    assert.equal(ws.repoMapCache.get('__aud037_sentinel__')?.text, 'kept', 'repoMapCache must not be wiped');
    assert.equal(ws.symbolGraph, sentinelSymbolGraph, 'symbolGraph must not be wiped');
  } finally {
    engine.close();
  }
});

test('AUD-034: warmWorkspaceAsync prunes entries replaced by directory/symlink and warmWorkspace keeps regular files beyond maxFiles', async () => {
  const wsDir = makeTempDir('amr-aud034-');
  const outsideDir = makeTempDir('amr-aud034-outside-');
  const srcDir = path.join(wsDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  const fooPath = path.join(srcDir, 'foo.mjs');
  const barPath = path.join(srcDir, 'bar.mjs');
  const linkPath = path.join(srcDir, 'link.mjs');
  const outsideTarget = path.join(outsideDir, 'target.mjs');

  fs.writeFileSync(fooPath, 'export const foo = 1;\n', 'utf8');
  fs.writeFileSync(barPath, 'export const bar = 2;\n', 'utf8');
  fs.writeFileSync(linkPath, 'export const linkOrig = 3;\n', 'utf8');
  fs.writeFileSync(outsideTarget, 'export const outside = 99;\n', 'utf8');

  const engine = new RamMemoryEngine({
    defaultStartWatcher: false,
    sqliteKnowledgeEnabled: false,
  });

  try {
    const firstWarm = await engine.warmWorkspaceAsync(wsDir, { startWatcher: false });
    assert.equal(firstWarm.ok, true);
    const ws = engine.getOrCreateWorkspace(wsDir);
    assert.equal(ws.files.has('src/foo.mjs'), true);
    assert.equal(ws.files.has('src/bar.mjs'), true);
    assert.equal(ws.files.has('src/link.mjs'), true);

    // Replace src/foo.mjs with a directory
    fs.unlinkSync(fooPath);
    fs.mkdirSync(fooPath);

    // Replace src/link.mjs with a symlink if OS permits (fallback: junction directory)
    fs.unlinkSync(linkPath);
    let replacedWithSymlink = false;
    try {
      fs.symlinkSync(outsideTarget, linkPath, 'file');
      replacedWithSymlink = true;
    } catch {
      try {
        fs.symlinkSync(outsideDir, linkPath, 'junction');
        replacedWithSymlink = true;
      } catch {
        replacedWithSymlink = false;
      }
    }

    const secondWarm = await engine.warmWorkspaceAsync(wsDir, { startWatcher: false });
    assert.equal(secondWarm.ok, true);
    assert.equal(ws.files.has('src/foo.mjs'), false, 'Cached file replaced by directory must be pruned');
    assert.equal(ws.files.has('src/bar.mjs'), true, 'Unchanged regular file must remain cached');
    if (replacedWithSymlink) {
      assert.equal(ws.files.has('src/link.mjs'), false, 'Cached file replaced by symlink must be pruned');
    }

    // Synchronous warmWorkspace with truncated maxFiles must keep valid regular files already cached
    const extra1 = path.join(srcDir, 'extra1.mjs');
    const extra2 = path.join(srcDir, 'extra2.mjs');
    const deletedLater = path.join(srcDir, 'deleted.mjs');
    fs.writeFileSync(extra1, 'export const e1 = 1;\n', 'utf8');
    fs.writeFileSync(extra2, 'export const e2 = 2;\n', 'utf8');
    fs.writeFileSync(deletedLater, 'export const d1 = 3;\n', 'utf8');

    const fullSyncWarm = engine.warmWorkspace(wsDir, { maxFiles: 20, startWatcher: false });
    assert.equal(fullSyncWarm.ok, true);
    assert.equal(ws.files.size, 4);

    // Delete one file from disk, then run warmWorkspace with maxFiles=2 (truncating discovery)
    fs.unlinkSync(deletedLater);
    const cappedSyncWarm = engine.warmWorkspace(wsDir, { maxFiles: 2, startWatcher: false });
    assert.equal(cappedSyncWarm.ok, true);
    assert.equal(ws.files.has('src/deleted.mjs'), false, 'Deleted file must still be pruned under maxFiles cap');
    assert.equal(ws.files.has('src/bar.mjs'), true, 'Valid regular file beyond maxFiles cap must not be evicted');
    assert.equal(ws.files.has('src/extra1.mjs'), true, 'Valid regular file beyond maxFiles cap must not be evicted');
    assert.equal(ws.files.has('src/extra2.mjs'), true, 'Valid regular file beyond maxFiles cap must not be evicted');
  } finally {
    engine.close();
  }
});

test('AUD-044: SqliteKnowledgeHub._ensureDb() catches mkdirSync errors and degrades cleanly to json_fallback without throwing', () => {
  const tmpDir = makeTempDir('amr-aud044-');
  const blockerFile = path.join(tmpDir, 'not-a-directory');
  fs.writeFileSync(blockerFile, 'blocking file content', 'utf8');

  // Parent directory path traverses through a regular file -> mkdirSync throws EEXIST/ENOTDIR
  const blockedDbPath = path.join(blockerFile, 'nested', 'tunnel-knowledge.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath: blockedDbPath });

  try {
    assert.doesNotThrow(() => {
      const db = hub._ensureDb();
      assert.equal(db, null);
    });
    assert.equal(hub.backend, 'json_fallback');

    const listed = hub.listInstincts({ workspaceRoot: tmpDir });
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.items, []);

    const saved = hub.saveRepairKvBuckets(tmpDir, new Map([['default|', [{ text: 'fact' }]]]));
    assert.equal(saved.ok, false);
  } finally {
    hub.close();
  }
});

test('AUD-046: repair_kv_snapshots isolates unscoped bucket keys across workspaces (fresh DB and legacy migration)', () => {
  const tmpDir = makeTempDir('amr-aud046-');
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  // 1. Fresh DB with composite PRIMARY KEY (ws_key, bucket_key)
  const freshDbPath = path.join(tmpDir, 'fresh.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath: freshDbPath });
  try {
    const resA = hub.saveRepairKvBuckets(wsA, new Map([
      ['default|', [{ text: 'workspace A default fact' }]],
      ['plain-bucket', [{ text: 'workspace A plain fact' }]],
    ]));
    assert.equal(resA.ok, true);
    assert.equal(resA.savedBuckets, 2);

    const resB = hub.saveRepairKvBuckets(wsB, new Map([
      ['default|', [{ text: 'workspace B default fact' }]],
      ['plain-bucket', [{ text: 'workspace B plain fact' }]],
    ]));
    assert.equal(resB.ok, true);
    assert.equal(resB.savedBuckets, 2);

    const loadedA = hub.loadRepairKvBuckets(wsA);
    const loadedB = hub.loadRepairKvBuckets(wsB);
    assert.equal(loadedA.get('default|')?.[0]?.text, 'workspace A default fact');
    assert.equal(loadedA.get('plain-bucket')?.[0]?.text, 'workspace A plain fact');
    assert.equal(loadedB.get('default|')?.[0]?.text, 'workspace B default fact');
    assert.equal(loadedB.get('plain-bucket')?.[0]?.text, 'workspace B plain fact');
  } finally {
    hub.close();
  }

  // 2. Legacy DB with single-column `bucket_key TEXT PRIMARY KEY` migrates safely without losing wsA rows
  if (DatabaseSync) {
    const legacyDbPath = path.join(tmpDir, 'legacy.sqlite');
    const rawDb = new DatabaseSync(legacyDbPath);
    try {
      const wsKeyA = process.platform === 'win32'
        ? path.resolve(wsA).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        : path.resolve(wsA).replace(/\\/g, '/').replace(/\/+$/, '');
      rawDb.exec(`
        CREATE TABLE repair_kv_snapshots (
          bucket_key TEXT PRIMARY KEY,
          ws_key TEXT NOT NULL,
          items_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      rawDb.prepare('INSERT INTO repair_kv_snapshots (bucket_key, ws_key, items_json, updated_at) VALUES (?, ?, ?, ?)')
        .run('default|', wsKeyA, JSON.stringify([{ text: 'legacy wsA fact' }]), Date.now());
    } finally {
      rawDb.close();
    }

    const migratedHub = new SqliteKnowledgeHub({ dbPath: legacyDbPath });
    try {
      const resB = migratedHub.saveRepairKvBuckets(wsB, new Map([
        ['default|', [{ text: 'new wsB fact' }]],
      ]));
      assert.equal(resB.ok, true);

      assert.equal(migratedHub.loadRepairKvBuckets(wsA).get('default|')?.[0]?.text, 'legacy wsA fact');
      assert.equal(migratedHub.loadRepairKvBuckets(wsB).get('default|')?.[0]?.text, 'new wsB fact');
    } finally {
      migratedHub.close();
    }
  }
});

test('AUD-040: decayInstincts runs SELECT inside BEGIN IMMEDIATE and does not delete concurrently reinforced or promoted instincts', () => {
  if (!DatabaseSync) return;
  const tmpDir = makeTempDir('amr-aud040-');
  const wsDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const dbPath = path.join(tmpDir, 'instincts.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath });

  try {
    const now = Date.now();
    const staleTs = now - (90 * 86_400_000); // 90 days ago -> heavily decayed below 0.15

    const recReinforce = hub.recordInstinct({
      workspaceRoot: wsDir,
      pattern: 'Always run targeted unit tests before merge',
      category: 'recipe',
      confidence: 0.3,
      nowMs: staleTs,
    });
    const recPromote = hub.recordInstinct({
      workspaceRoot: wsDir,
      pattern: 'Keep SQLite schema migrations atomic inside BEGIN IMMEDIATE',
      category: 'invariant',
      confidence: 0.3,
      nowMs: staleTs,
    });
    const recDoomed = hub.recordInstinct({
      workspaceRoot: wsDir,
      pattern: 'Stale unreinforced instinct that should decay away',
      category: 'recipe',
      confidence: 0.25,
      nowMs: staleTs,
    });

    assert.equal(recReinforce.ok, true);
    assert.equal(recPromote.ok, true);
    assert.equal(recDoomed.ok, true);

    const db = hub._ensureDb();
    assert.ok(db, 'Expected sqlite_wal DB handle');

    // Simulate a concurrent writer committing right BEFORE decayInstincts acquires BEGIN IMMEDIATE:
    // if SELECT ran outside BEGIN IMMEDIATE, decayInstincts would hold stale rows and delete both updated instincts.
    const origExec = db.exec.bind(db);
    let injectedConcurrentUpdate = false;
    db.exec = (sql) => {
      if (!injectedConcurrentUpdate && String(sql).trim().toUpperCase().startsWith('BEGIN IMMEDIATE')) {
        injectedConcurrentUpdate = true;
        const writer = new DatabaseSync(dbPath);
        try {
          writer.exec('PRAGMA busy_timeout = 750;');
          writer.prepare('UPDATE project_instincts SET confidence = ?, updated_at = ? WHERE id = ?')
            .run(0.95, now, recReinforce.id);
          writer.prepare('UPDATE project_instincts SET promoted_skill = ?, updated_at = ? WHERE id = ?')
            .run('atomic-migrations', now, recPromote.id);
        } finally {
          writer.close();
        }
      }
      return origExec(sql);
    };

    const decayRes = hub.decayInstincts({ workspaceRoot: wsDir, minKeepConfidence: 0.15, nowMs: now });
    assert.equal(decayRes.ok, true);
    assert.equal(injectedConcurrentUpdate, true);
    assert.equal(decayRes.removed, 1, 'Only the genuinely stale instinct must be deleted');

    const keptReinforced = hub.getInstinctById(recReinforce.id, wsDir, now);
    const keptPromoted = hub.getInstinctById(recPromote.id, wsDir, now);
    const deletedDoomed = hub.getInstinctById(recDoomed.id, wsDir, now);

    assert.ok(keptReinforced, 'Concurrently reinforced instinct must survive decayInstincts');
    assert.equal(keptReinforced.confidence, 0.95);
    assert.ok(keptPromoted, 'Concurrently promoted instinct must survive decayInstincts');
    assert.equal(keptPromoted.promotedSkill, 'atomic-migrations');
    assert.equal(deletedDoomed, null, 'Stale unreinforced instinct must be removed');
  } finally {
    hub.close();
  }
});

test('AUD-043: retrieveCcrBlob supports non-capturing (?:...) regexes and stops with truncated:true on regexDeadline expiry', () => {
  const tmpDir = makeTempDir('amr-aud043-');
  const wsDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'ccr.sqlite') });

  try {
    const logLines = [
      'L1 INFO startup complete',
      'L2 ERROR database connection failed',
      'L3 INFO heartbeat ok',
      'L4 WARN slow query detected',
      'L5 INFO literal text re:(?:error|warn) should not be the only hit',
      'L6 INFO spacer',
      'L7 INFO spacer',
      'L8 INFO spacer',
      'L9 INFO spacer',
      'L10 INFO literal text /error|timeout/i should never match after deadline',
      'L11 TIMEOUT late event after deadline',
    ];
    const saved = hub.storeCcrBlob({
      workspaceRoot: wsDir,
      source: 'terminal',
      commandHint: 'npm test',
      text: logLines.join('\n'),
    });
    assert.equal(saved.ok, true);

    // 1. Non-capturing group (?:error|warn) must execute as regex, not fall back to literal "re:(?:error|warn)"
    const nonCapRes = hub.retrieveCcrBlob({ hash: saved.hash, query: 're:(?:error|warn)' });
    assert.equal(nonCapRes.ok, true);
    assert.equal(nonCapRes.truncated, false);
    assert.ok(nonCapRes.matchCount >= 2, `Expected >=2 regex matches for (?:error|warn), got ${nonCapRes.matchCount}`);
    assert.match(nonCapRes.text, /L2 ERROR database connection failed/);
    assert.match(nonCapRes.text, /L4 WARN slow query detected/);

    // 2. Catastrophic ReDoS inside non-capturing group and lookarounds must still be rejected cleanly
    const redosRes = hub.retrieveCcrBlob({ hash: saved.hash, query: 're:(?:(a|aa))+$' });
    assert.equal(redosRes.ok, true);
    assert.equal(redosRes.matchCount, 0);

    const lookaheadRes = hub.retrieveCcrBlob({ hash: saved.hash, query: 're:(?=ERROR)ERROR' });
    assert.equal(lookaheadRes.ok, true);
    assert.equal(lookaheadRes.matchCount, 0);

    // 3. When regexDeadline expires mid-scan, stop scanning and mark truncated:true instead of literal fallback
    const origDateNow = Date.now;
    let nowCalls = 0;
    const baseNow = origDateNow();
    Date.now = () => {
      nowCalls += 1;
      // Call 1: regexDeadline = baseNow + 40; Call 2 (i=0): baseNow; Call 3 (i=4): baseNow + 100 (> deadline)
      if (nowCalls <= 2) return baseNow;
      return baseNow + 100;
    };
    let deadlineRes;
    try {
      deadlineRes = hub.retrieveCcrBlob({ hash: saved.hash, query: '/error|timeout/i', nowMs: baseNow });
    } finally {
      Date.now = origDateNow;
    }

    assert.equal(deadlineRes.ok, true);
    assert.equal(deadlineRes.truncated, true, 'Deadline expiry must set truncated=true');
    assert.equal(deadlineRes.matchCount, 1, 'Must keep pre-deadline regex match without falling back to literal /error|timeout/i');
    assert.match(deadlineRes.text, /L2 ERROR database connection failed/);
    assert.doesNotMatch(deadlineRes.text, /literal text \/error\|timeout\/i/);
  } finally {
    hub.close();
  }
});

test('AUD-045: _loadEpisodesForWorkspace and listInstincts propagate transient SQLITE_BUSY and non-busy SQLite errors', () => {
  if (!DatabaseSync) return;
  const tmpDir = makeTempDir('amr-aud045-');
  const wsDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'errors.sqlite') });

  try {
    const db = hub._ensureDb();
    assert.ok(db, 'Expected sqlite_wal DB handle');

    // 1. Transient SQLITE_BUSY when _ensureDb fails soft without latching json_fallback
    const origEnsureDb = hub._ensureDb.bind(hub);
    hub._ensureDb = () => {
      hub.backend = 'sqlite_wal';
      return null;
    };

    const busySearch = hub.searchSessionEpisodes({ workspaceRoot: wsDir, query: 'auth' });
    assert.deepEqual(busySearch, { ok: false, error: 'sqlite_busy', transient: true, items: [] });

    const busyTimeline = hub.getSessionEpisodeTimeline({ workspaceRoot: wsDir, anchorId: 'ep_1' });
    assert.deepEqual(busyTimeline, { ok: false, error: 'sqlite_busy', transient: true, anchorId: 'ep_1', items: [] });

    const busyDetails = hub.getSessionEpisodesByIds({ workspaceRoot: wsDir, ids: ['ep_1'] });
    assert.deepEqual(busyDetails, { ok: false, error: 'sqlite_busy', transient: true, items: [] });

    const busyInstincts = hub.listInstincts({ workspaceRoot: wsDir });
    assert.deepEqual(busyInstincts, { ok: false, error: 'sqlite_busy', transient: true, items: [] });

    // formatSessionMemoryIndexForStart must stay non-throwing and return empty string on error
    assert.equal(hub.formatSessionMemoryIndexForStart(wsDir), '');

    // 2. Non-busy SQLite error (e.g., corruption / missing table / IO error) must NOT return ok:true or anchor_not_found
    hub._ensureDb = origEnsureDb;
    const origPrepare = hub._prepare.bind(hub);
    hub._prepare = () => {
      throw new Error('SQLITE_CORRUPT: database disk image is malformed');
    };
    try {
      const errInstincts = hub.listInstincts({ workspaceRoot: wsDir });
      assert.equal(errInstincts.ok, false);
      assert.match(String(errInstincts.error || ''), /SQLITE_CORRUPT/i);
      assert.deepEqual(errInstincts.items, []);

      const errSearch = hub.searchSessionEpisodes({ workspaceRoot: wsDir, query: 'auth' });
      assert.equal(errSearch.ok, false);
      assert.match(String(errSearch.error || ''), /SQLITE_CORRUPT/i);
      assert.deepEqual(errSearch.items, []);

      const errTimeline = hub.getSessionEpisodeTimeline({ workspaceRoot: wsDir, anchorId: 'ep_1' });
      assert.equal(errTimeline.ok, false);
      assert.notEqual(errTimeline.error, 'anchor_not_found', 'DB error must not be misreported as anchor_not_found');
      assert.match(String(errTimeline.error || ''), /SQLITE_CORRUPT/i);
      assert.deepEqual(errTimeline.items, []);

      const errDetails = hub.getSessionEpisodesByIds({ workspaceRoot: wsDir, ids: ['ep_1'] });
      assert.equal(errDetails.ok, false);
      assert.match(String(errDetails.error || ''), /SQLITE_CORRUPT/i);
      assert.deepEqual(errDetails.items, []);
    } finally {
      hub._prepare = origPrepare;
    }
  } finally {
    hub.close();
  }
});
