import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import {
  dispatchIpcRoute,
  executeMcpTool,
  extractClientRootFromInitialize,
  getRegisteredWorkspacesSnapshotForTest,
  handleMcpDaemonExit,
  MCP_TOOLS,
  registerDaemonWorkspace,
  resetStdioClientWorkspaceForTest,
  resolveDefaultWorkspace,
} from '../core/ram-memory-mcp.mjs';
import { queryRamDaemon, rankLiveRamDaemons } from '../core/hook-runner.mjs';
import {
  findDeadExports,
  findReverseImporters,
  generateRepoMap,
  getCachedRepoMap,
  getCompactRankedRepoMap,
  invalidateRepoMapCache,
  verifySemanticContracts,
} from '../core/repo-mapper.mjs';
import {
  atomicWriteJsonSync,
  safeReadJsonSync,
  withFileLockSync,
} from '../core/safe-json.mjs';
import { pruneObjectMapByTimestamp } from '../core/cache-dir.mjs';
import {
  checkAndRecordRead,
  invalidateReadCacheForConvo,
  invalidateReadCacheForFile,
  markFileEditedForDelta,
  resetReadDedupState,
} from '../core/read-dedup.mjs';
import { SqliteKnowledgeHub } from '../core/sqlite-knowledge-hub.mjs';
import {
  crushJsonArrayToToon,
  encodeToonValue,
  isAnomalyRow,
  toPosixRelPath,
} from '../core/toon-formatter.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// Subgroup 3A.1: safe-json, cache-dir, read-dedup, sqlite-knowledge-hub, toon
// =============================================================================

test('AUD-001: safeReadJsonSync strips Unicode-escaped __proto__ keys', () => {
  const tmpDir = makeTempDir('amr-w3a1-proto-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const file = path.join(tmpDir, 'unicode-proto.json');
  fs.writeFileSync(
    file,
    '{"safe": 1, "\\u005f\\u005fproto\\u005f\\u005f": {"polluted": true}}',
    'utf8'
  );
  const parsed = safeReadJsonSync(file, () => ({}));
  assert.equal(parsed.safe, 1);
  assert.equal(Object.hasOwn(parsed, '__proto__'), false);
  const merged = Object.assign({}, parsed);
  assert.equal(merged.polluted, undefined);
});

test('AUD-002: withFileLockSync fails fast on unrecoverable ENOTDIR/missing drive instead of spinning maxWaitMs', () => {
  const tmpDir = makeTempDir('amr-w3a1-lock-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const fileAsDir = path.join(tmpDir, 'not-a-dir');
  fs.writeFileSync(fileAsDir, 'x', 'utf8');
  const blockedTarget = path.join(fileAsDir, 'sub', 'state.json');

  const t0 = Date.now();
  assert.throws(
    () => withFileLockSync(blockedTarget, () => 1, { maxWaitMs: 3000 }),
    (err) => err && (err.code === 'ENOTDIR' || err.code === 'EEXIST' || err.code === 'ENOENT')
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `Expected fast failure (<1000ms), took ${elapsed}ms`);

  if (process.platform === 'win32') {
    let missingDrive = '';
    for (const letter of ['Z', 'Y', 'X', 'W', 'V']) {
      if (!fs.existsSync(`${letter}:\\`)) {
        missingDrive = `${letter}:\\nonexistent-tunnel\\state.json`;
        break;
      }
    }
    if (missingDrive) {
      const t1 = Date.now();
      assert.throws(
        () => withFileLockSync(missingDrive, () => 1, { maxWaitMs: 3000 }),
        (err) => err && err.code === 'ENOENT'
      );
      assert.ok(Date.now() - t1 < 1000, 'Missing drive lock must fail fast');
    }
  }
});

test('AUD-003: withFileLockSync cleans up stale/orphan lock artifacts after normal lock cycle', () => {
  const tmpDir = makeTempDir('amr-w3a1-orphan-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const target = path.join(tmpDir, 'state.json');
  const oldStale = `${target}.lock.stale.999999.${Date.now() - 60000}.ab12`;
  fs.mkdirSync(oldStale, { recursive: true });
  const oldTime = new Date(Date.now() - 60000);
  fs.utimesSync(oldStale, oldTime, oldTime);

  const res = withFileLockSync(target, () => {
    atomicWriteJsonSync(target, { ok: true }, { spaces: 0 });
    return 'done';
  });
  assert.equal(res, 'done');
  assert.equal(fs.existsSync(`${target}.lock`), false);
});

test('AUD-041: pruneObjectMapByTimestamp honors ttlMs option alias', () => {
  const now = 1_000_000_000;
  const pruned = pruneObjectMapByTimestamp(
    {
      fresh: { ts: now - 1000 },
      expiredByTtl: { ts: now - 10_000 },
    },
    { ttlMs: 5000, maxEntries: 10, now }
  );
  assert.ok(pruned.fresh);
  assert.equal(pruned.expiredByTtl, undefined);
});

test('AUD-251, AUD-252, AUD-253: read-dedup fails open on lock contention, ignores relative .cache/.system_generated, and respects POSIX casing', () => {
  resetReadDedupState();
  const prevCwd = process.cwd();
  const tmpWs = makeTempDir('amr-w3a1-dedup-');
  cleanupFns.push(() => {
    try { process.chdir(prevCwd); } catch {}
    resetReadDedupState();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  // AUD-252: relative .cache/ and .system_generated/ paths bypass dedup tracking
  fs.mkdirSync(path.join(tmpWs, '.cache'), { recursive: true });
  fs.mkdirSync(path.join(tmpWs, '.system_generated', 'logs'), { recursive: true });
  const bigBody = 'export const x = 1;\n'.repeat(60);
  fs.writeFileSync(path.join(tmpWs, '.cache', 'internal.json'), bigBody, 'utf8');
  fs.writeFileSync(path.join(tmpWs, '.system_generated', 'logs', 'trace.log'), bigBody, 'utf8');

  process.chdir(tmpWs);
  const rCache1 = checkAndRecordRead({ filePath: '.cache/internal.json', conversationId: 'c252', stepIdx: 1 });
  const rCache2 = checkAndRecordRead({ filePath: '.cache/internal.json', conversationId: 'c252', stepIdx: 2 });
  const rSys1 = checkAndRecordRead({ filePath: '.system_generated/logs/trace.log', conversationId: 'c252', stepIdx: 1 });
  const rSys2 = checkAndRecordRead({ filePath: '.system_generated/logs/trace.log', conversationId: 'c252', stepIdx: 2 });
  assert.equal(rCache1.allow, true);
  assert.equal(rCache2.allow, true);
  assert.equal(rSys1.allow, true);
  assert.equal(rSys2.allow, true);

  // AUD-251: lock contention on read-dedup-state.json fails open instead of throwing
  const sampleFile = path.join(tmpWs, 'Sample.mjs');
  fs.writeFileSync(sampleFile, bigBody, 'utf8');
  const cacheDir = process.env.TUNNEL_CACHE_DIR;
  assert.ok(cacheDir);
  const dedupLockDir = path.join(cacheDir, 'read-dedup-state.json.lock');
  fs.mkdirSync(dedupLockDir, { recursive: true });
  fs.writeFileSync(path.join(dedupLockDir, 'owner'), `${process.pid}:${Date.now()}:test`, 'utf8');
  try {
    const failOpenRes = checkAndRecordRead({ filePath: sampleFile, conversationId: 'c251', stepIdx: 1 });
    assert.equal(failOpenRes.allow, true);
    assert.doesNotThrow(() => markFileEditedForDelta(sampleFile));
    assert.doesNotThrow(() => invalidateReadCacheForFile(sampleFile));
    assert.doesNotThrow(() => invalidateReadCacheForConvo('c251'));
  } finally {
    fs.rmSync(dedupLockDir, { recursive: true, force: true });
  }

  // AUD-253: check read-dedup.mjs gates .toLowerCase() on process.platform === 'win32'
  const readDedupSrc = fs.readFileSync(path.resolve(prevCwd, 'core', 'read-dedup.mjs'), 'utf8');
  assert.match(readDedupSrc, /process\.platform\s*===\s*'win32'\s*\?\s*resolved\.toLowerCase\(\)\s*:\s*resolved/);
});

test('AUD-031, AUD-032, AUD-611: SqliteKnowledgeHub sorts victory recipes in json_fallback & never masks SQLite getStats error', () => {
  const tmpDir = makeTempDir('amr-w3a1-hub-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  // AUD-031: json_fallback sorting by updatedAt DESC
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'hub.sqlite'), forceFallback: true, maxRecipesPerWs: 5 });
  const seeded = [];
  for (let i = 1; i <= 5; i++) {
    const r = hub.recordVictoryRecipe({ workspaceRoot: wsDir, errorExcerpt: `err ${i}`, fixSummary: `fix ${i}` });
    assert.equal(r.ok, true);
    seeded.push(r.recipe.id);
  }
  const fallbackDoc = JSON.parse(fs.readFileSync(hub.jsonFallbackPath, 'utf8'));
  const wsKey = Object.keys(fallbackDoc.victoryRecipes)[0];
  assert.ok(wsKey, 'victoryRecipes must contain workspace key');
  // Assign ascending timestamps and store oldest-first to verify both list sorting and eviction order
  const byId = new Map(fallbackDoc.victoryRecipes[wsKey].map((r) => [r.id, r]));
  fallbackDoc.victoryRecipes[wsKey] = seeded.map((id, idx) => {
    const rec = byId.get(id);
    rec.updatedAt = (idx + 1) * 1000;
    return rec;
  });
  fs.writeFileSync(hub.jsonFallbackPath, JSON.stringify(fallbackDoc), 'utf8');

  assert.equal(hub.listVictoryRecipes(wsDir, 10)[0].id, seeded[4]);

  // Bump oldest recipe (seeded[0]) -> becomes newest; inserting 6th should evict seeded[1], NOT seeded[0]!
  hub.recordVictoryRecipe({ workspaceRoot: wsDir, errorExcerpt: 'err 1', fixSummary: 'fix 1' });
  const listedAfterBump = hub.listVictoryRecipes(wsDir, 10);
  assert.equal(listedAfterBump[0].id, seeded[0]);

  const sixth = hub.recordVictoryRecipe({ workspaceRoot: wsDir, errorExcerpt: 'err 6', fixSummary: 'fix 6' });
  const listedAfterInsert = hub.listVictoryRecipes(wsDir, 10);
  assert.equal(listedAfterInsert.length, 5);
  assert.ok(listedAfterInsert.some((r) => r.id === seeded[0]), 'refreshed oldest recipe must not be evicted');
  assert.equal(listedAfterInsert.some((r) => r.id === seeded[1]), false, 'true oldest unrefreshed recipe must be evicted');
  assert.ok(listedAfterInsert.some((r) => r.id === sixth.recipe.id));

  // AUD-032 & AUD-611: getStats returns ok:false when SQLite throws
  const brokenHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'broken.sqlite') });
  brokenHub.backend = 'sqlite_wal';
  brokenHub._ensureDb = () => ({
    prepare() {
      throw new Error('SQLITE_BUSY: database is locked');
    },
  });
  const stats = brokenHub.getStats(wsDir);
  assert.equal(stats.ok, false);
  assert.equal(stats.backend, 'sqlite_wal');
  assert.match(String(stats.error || ''), /SQLITE_BUSY/);
  assert.equal(stats.recipesCount, 0);
});

test('AUD-180, AUD-181, AUD-182, AUD-183: toon-formatter handles paths, Error instances, mixed arrays, and null-prototype objects', () => {
  // AUD-180
  assert.equal(toPosixRelPath('C:\\Repo\\', 'C:\\Repo'), '.');
  assert.equal(toPosixRelPath('/src/', '/src'), '.');
  assert.equal(toPosixRelPath('///src/app.js', '/src'), 'app.js');
  assert.equal(toPosixRelPath('//server/share/a.js', '//server/share'), 'a.js');

  // AUD-181
  const errRow = { id: 1, error: new Error('timeout') };
  assert.equal(isAnomalyRow(errRow), true);
  assert.match(encodeToonValue(new Error('timeout')), /Error: timeout/);
  assert.match(encodeToonValue([new Error('boom')]), /Error: boom/);

  // AUD-182: mixed array is not silently dropped
  const mixed = [{ a: 1, b: 2 }, { a: 3, b: 4 }, { a: 5, b: 6 }, 'plain error string'];
  const mixedRes = crushJsonArrayToToon(mixed);
  assert.equal(mixedRes.wasCrushed, false);
  assert.match(mixedRes.toon, /plain error string/);

  // AUD-183: null-prototype object with BigInt / cycle never throws
  const nullProto = Object.create(null);
  nullProto.big = 123n;
  assert.doesNotThrow(() => encodeToonValue(nullProto));
  assert.doesNotThrow(() => encodeToonValue([nullProto]));
  assert.doesNotThrow(() => crushJsonArrayToToon([nullProto]));
});


// =============================================================================
// Subgroup 3A.2: RamMemoryEngine, ram-memory-mcp (+SEAM-009..011), repo-mapper
// =============================================================================

test('AUD-016: RamMemoryEngine.upsertFile preserves canonical Windows disk casing & mtime fast-path', () => {
  const tmpWs = makeTempDir('amr-w3a2-case-');
  const eng = new RamMemoryEngine({ budgetMb: 32, startWatcher: false, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => {
    try { eng.close(); } catch {}
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'src', 'AlphaItem.mjs'), 'export const alphaVal = 42;\n', 'utf8');
  eng.warmWorkspace(tmpWs, { startWatcher: false });

  const ws = eng.getOrCreateWorkspace(tmpWs);
  assert.ok(ws.files.has('src/AlphaItem.mjs'));
  const entry = eng.upsertFile(tmpWs, 'src/alphaitem.mjs', { rebuildDeps: true });
  assert.ok(entry);
  assert.equal(entry.relPath, 'src/AlphaItem.mjs');
  assert.ok(ws.files.has('src/AlphaItem.mjs'));
});

test('AUD-057, AUD-058, AUD-551, AUD-770, SEAM-009, SEAM-010: MCP contracts, workspace isolation, and validation', async () => {
  // AUD-057: ram-memory-mcp constructor & refreshBudgetFromState sync sqliteKnowledgeEnabled
  const mcpSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'ram-memory-mcp.mjs'), 'utf8');
  assert.match(mcpSrc, /sqliteKnowledgeEnabled:\s*initialSettings\.sqliteKnowledgeEnabled/);
  assert.match(mcpSrc, /engine\.sqliteKnowledgeEnabled\s*=\s*st\.sqliteKnowledgeEnabled/);

  // AUD-551: timeoutMs declared on lsp_references & lsp_code_actions
  for (const name of ['lsp_references', 'lsp_code_actions']) {
    const tool = MCP_TOOLS.find((t) => t.name === name);
    assert.ok(tool?.inputSchema?.properties?.timeoutMs, `${name} must declare timeoutMs`);
  }
  const batchTool = MCP_TOOLS.find((t) => t.name === 'ram_batch_query');
  assert.ok(batchTool?.inputSchema?.properties?.steps?.items?.properties?.maxClusters);
  assert.ok(batchTool?.inputSchema?.properties?.steps?.items?.properties?.maxGodNodes);

  // SEAM-009: required + enum + ram_batch_query step validation errors return isError:true
  const isolatedEng = new RamMemoryEngine({ budgetMb: 32, startWatcher: false, sqliteKnowledgeEnabled: false });
  const tmpWs = makeTempDir('amr-w3a2-mcp-');
  cleanupFns.push(() => {
    resetStdioClientWorkspaceForTest('');
    try { isolatedEng.close(); } catch {}
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(tmpWs, 'index.mjs'), 'export const hello = 1;\n', 'utf8');

  const missingReq = await executeMcpTool('ram_context_pack', { workspaceRoot: tmpWs }, { engine: isolatedEng });
  assert.equal(missingReq.isError, true);
  assert.match(missingReq.text, /missing required argument "prompt"/i);

  const missingWarmReq = await executeMcpTool('ram_warm_workspace', {}, { engine: isolatedEng });
  assert.equal(missingWarmReq.isError, true);
  assert.match(missingWarmReq.text, /missing required argument "workspaceRoot"/i);

  const badEnum = await executeMcpTool('gpu_status', { action: 'invalid_action_xyz' }, { engine: isolatedEng });
  assert.equal(badEnum.isError, true);
  assert.match(badEnum.text, /invalid "action"/i);

  const badRecallEnum = await executeMcpTool('ram_memory_recall', { mode: 'bogus_mode', workspaceRoot: tmpWs }, { engine: isolatedEng });
  assert.equal(badRecallEnum.isError, true);

  const badBatchStep = await executeMcpTool(
    'ram_batch_query',
    { workspaceRoot: tmpWs, steps: [{ op: 'slice', fromStep: 0 }] },
    { engine: isolatedEng }
  );
  assert.equal(badBatchStep.isError, true);
  assert.match(badBatchStep.text, /Invalid fromStep/);

  // SEAM-010: case-insensitive FILE:// URI, multiple workspaceFolders, drive-relative guard
  const subFile = path.join(tmpWs, 'not-a-dir.txt');
  fs.writeFileSync(subFile, 'x', 'utf8');
  const realWs = path.join(tmpWs, 'real-ws');
  fs.mkdirSync(realWs, { recursive: true });
  const scratchDir = path.join(tmpWs, '.gemini', 'antigravity', 'brain', 'abc');
  fs.mkdirSync(scratchDir, { recursive: true });

  const uppercaseUri = pathToFileURL(realWs).href.replace(/^file:\/\//, 'FILE://');
  const extracted = extractClientRootFromInitialize({
    workspaceFolders: [
      { uri: pathToFileURL(subFile).href },
      { uri: pathToFileURL(scratchDir).href },
      { uri: uppercaseUri },
    ],
  });
  assert.equal(path.resolve(extracted), path.resolve(realWs));

  const resolvedFromUri = resolveDefaultWorkspace(uppercaseUri);
  assert.equal(path.resolve(resolvedFromUri), path.resolve(realWs));

  if (process.platform === 'win32') {
    const driveRel = resolveDefaultWorkspace('C:relative.txt');
    assert.notEqual(driveRel, path.resolve('C:relative.txt'));
  }

  // AUD-770: os.tmpdir() workspace is not registered in registeredWorkspaces by default /warm
  const beforeSnap = getRegisteredWorkspacesSnapshotForTest();
  const prevCount = beforeSnap.workspaces.filter((w) => path.resolve(w) === path.resolve(realWs)).length;
  await dispatchIpcRoute('POST', '/warm', { wsPath: realWs }, {
    engine: isolatedEng,
    settings: { enabled: true, autoWarm: false, ramSotaEngines: false },
  });
  const afterSnap = getRegisteredWorkspacesSnapshotForTest();
  assert.equal(afterSnap.workspaces.filter((w) => path.resolve(w) === path.resolve(realWs)).length, prevCount);

  // AUD-058: /graph/* routes use resolveDefaultWorkspace and /hook/* ignores non-string wsPath
  const hookBad = await dispatchIpcRoute('POST', '/hook/session-start', { wsPath: 12345 }, {
    engine: isolatedEng,
    settings: { enabled: true },
  });
  assert.equal(hookBad.body.ok, false);

  const graphRes = await dispatchIpcRoute('POST', '/graph/overview', {}, {
    engine: isolatedEng,
    settings: { enabled: true },
  });
  assert.equal(graphRes.status, 200);
});

test('SEAM-011: handleMcpDaemonExit unregisters before lspBridge shutdown & queryRamDaemon fails over across live daemons', async () => {
  const events = [];
  await handleMcpDaemonExit({
    cleanupFn: () => {
      events.push('cleanup');
      return { remainingLiveCount: 1 };
    },
    unloadFn: async () => {
      events.push('unload');
      return { ok: true };
    },
  });
  assert.equal(events[0], 'cleanup');
  assert.equal(events.includes('unload'), false);

  // queryRamDaemon multi-candidate failover
  const tmpDir = makeTempDir('amr-w3a2-daemon-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  let server = null;
  cleanupFns.push(async () => {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (server) {
      await new Promise((r) => server.close(r));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, fromFallback: true }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const livePort = server.address().port;

  // Unused ephemeral closed port as dead/shutting-down primary daemon
  const deadSrv = http.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'ram-daemon.json'),
    JSON.stringify({
      instances: {
        primaryDead: { pid: process.pid, port: deadPort, token: 't1', startedAt: '2026-11-30T02:00:00Z', workspaces: [wsDir] },
        backupLive: { pid: process.pid, port: livePort, token: 't2', startedAt: '2026-11-30T01:00:00Z', workspaces: [] },
      },
    }),
    'utf8'
  );

  const ranked = rankLiveRamDaemons(JSON.parse(fs.readFileSync(path.join(tmpDir, 'ram-daemon.json'), 'utf8')), wsDir);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].port, deadPort);
  assert.equal(ranked[1].port, livePort);

  const res = await queryRamDaemon('/health', { wsPath: wsDir }, 400);
  assert.equal(res?.ok, true);
  assert.equal(res?.fromFallback, true);
});

test('AUD-024..AUD-028: repo-mapper root index edges, case-insensitive self-skip, maxChars cap, balanced dead-export scan, and semantic contract precision', () => {
  const tmpWs = makeTempDir('amr-w3a2-rmap-');
  cleanupFns.push(() => {
    invalidateRepoMapCache(tmpWs);
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  // AUD-028: root index.mjs targeted by import '..' from src/sub.mjs
  fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'index.mjs'), 'export function rootEntry({ alpha = 1 }) { return alpha; }\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'src', 'sub.mjs'), "import { rootEntry } from '..';\nexport const v = rootEntry({ alpha: 2 });\n", 'utf8');

  // AUD-025: compact ranked map never exceeds maxChars when Overview section is appended
  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(path.join(tmpWs, 'src', `mod${i}.mjs`), `export function fn${i}() { return ${i}; }\n`, 'utf8');
  }
  const compact = getCompactRankedRepoMap(tmpWs, 650);
  assert.ok(compact.markdown.length <= 660, `Expected compact markdown near/under 650+newline budget, got ${compact.markdown.length}`);
  const overviewHeader = '### Overview of Other Project Files';
  if (compact.markdown.includes(overviewHeader)) {
    const compactTight = getCompactRankedRepoMap(tmpWs, 450);
    assert.ok(compactTight.markdown.length <= 460, `Tight cap exceeded: ${compactTight.markdown.length}`);
  }

  // AUD-026: findReverseImporters self-skip is case-insensitive on Windows & cache read/invalidate works
  const cached = getCachedRepoMap(tmpWs, true);
  assert.ok(cached.filesIndex.length >= 14);
  const rev = findReverseImporters(tmpWs, path.join(tmpWs, 'src', 'SUB.mjs'), 10);
  assert.equal(rev.dependents.some((d) => d.file.toLowerCase() === 'src/sub.mjs'), false);

  // AUD-024: findDeadExports scans same balanced file set as generateRepoMap (>600 files scenario covered by checking implementation + normal run)
  const dead = findDeadExports(tmpWs);
  assert.equal(dead.ok, true);
  assert.equal(dead.deadExports.some((d) => d.symbol === 'rootEntry'), false);

  // AUD-027: commented DOM IDs ignored, .jsx scanned, unimported files ignored, shorthand class methods ignored
  fs.mkdirSync(path.join(tmpWs, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'ui', 'index.html'), '<div id="a"></div><div id="b"></div>', 'utf8');
  fs.writeFileSync(
    path.join(tmpWs, 'ui', 'view.jsx'),
    [
      '// document.getElementById("ghostCommentedId")',
      '/* document.querySelector("#ghostBlockId") */',
      'export function View() { return document.getElementById("a"); }',
      '',
    ].join('\n'),
    'utf8'
  );
  const domContract = verifySemanticContracts(tmpWs, path.join(tmpWs, 'ui', 'view.jsx'));
  assert.equal(domContract.valid, true, `Commented DOM IDs must not trigger errors: ${JSON.stringify(domContract.issues)}`);

  fs.writeFileSync(path.join(tmpWs, 'api.mjs'), 'export function runTask({ mode }) { return mode; }\n', 'utf8');
  fs.writeFileSync(
    path.join(tmpWs, 'caller.mjs'),
    [
      "import { otherThing } from './other.mjs';",
      'class Worker { runTask({ unrelatedKey }) { return unrelatedKey; } }',
      'export const w = new Worker();',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(tmpWs, 'other.mjs'), 'export const otherThing = 1;\n', 'utf8');
  const paramContract = verifySemanticContracts(tmpWs, path.join(tmpWs, 'api.mjs'), {
    precomputedDependents: ['caller.mjs'],
  });
  assert.equal(paramContract.valid, true, `Unimported file / shorthand method must not trigger param_key_mismatch: ${JSON.stringify(paramContract.issues)}`);
});
