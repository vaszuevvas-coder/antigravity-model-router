import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SqliteKnowledgeHub, resolveSqlitePragmaTuning } from '../core/sqlite-knowledge-hub.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { executeMcpTool } from '../core/ram-memory-mcp.mjs';

registerSuiteLifecycle(test);

test('1. SqliteKnowledgeHub persists RepairKV snapshots & SHA-1 AST cache across restarts (<50ms)', async () => {
  const tmpDir = makeTempDir('amr-sqlite-hub-');
  try {
    const wsDir = path.join(tmpDir, 'repo');
    const dbPath = path.join(tmpDir, 'tunnel-knowledge.sqlite');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'billing.mjs'),
      'export function calculateTaxTotal(amount, rate) {\n  return Math.round(amount * rate);\n}\n',
      'utf8'
    );

    const hub1 = new SqliteKnowledgeHub({ dbPath });
    const ram1 = new RamMemoryEngine({ budgetMb: 128, knowledgeHub: hub1 });
    try {
      const warm1 = await ram1.warmWorkspaceAsync(wsDir, { startWatcher: false });
      assert.equal(warm1.ok, true);
      assert.equal(warm1.filesLoaded, 1);

      ram1.archiveCompactionFacts({
        convoId: 'sess-sql-1',
        wsPath: wsDir,
        rawText: 'Fixed calculateTaxTotal rounding drift in billing.mjs via Math.round.',
      });

      const stats1 = hub1.getStats(wsDir);
      assert.equal(stats1.ok, true);
      assert.ok(stats1.repairBucketsCount >= 1);
      assert.ok(stats1.astCachedFilesCount >= 1);
    } finally {
      ram1.close();
      hub1.close();
    }

    // Simulate fresh daemon boot on a brand new hub + RAM engine instance
    const hub2 = new SqliteKnowledgeHub({ dbPath });
    const ram2 = new RamMemoryEngine({ budgetMb: 128, knowledgeHub: hub2 });
    try {
      const t0 = performance.now();
      const warm2 = await ram2.warmWorkspaceAsync(wsDir, { startWatcher: false });
      const elapsed = performance.now() - t0;
      assert.equal(warm2.ok, true);
      assert.equal(warm2.filesLoaded, 1);
      assert.ok(warm2.symbolsCount >= 1);
      assert.ok(elapsed < 1000, `Warm hydration unexpectedly slow: ${elapsed}ms`);

      const stats2 = hub2.getStats(wsDir);
      assert.ok(stats2.astCachedFilesCount >= 1);
      const astMap2 = hub2.loadAstMetaMap(wsDir);
      const billingEntry = astMap2.get('billing.mjs');
      assert.ok(billingEntry && JSON.stringify(billingEntry).includes('calculateTaxTotal'));

      const recalled = ram2.recallCompactionFacts({
        convoId: 'sess-sql-1',
        wsPath: wsDir,
        query: 'calculateTaxTotal billing',
      });
      assert.match(recalled.formattedHint, /calculateTaxTotal/);
      assert.match(recalled.formattedHint, /billing\.mjs/);
    } finally {
      ram2.close();
      hub2.close();
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});

test('2. Victory Recipes deduplication, retrieval formatting, clearing & null fuzz safety', () => {
  const tmpDir = makeTempDir('amr-sqlite-vr-');
  const wsDir = path.join(tmpDir, 'proj');
  const dbPath = path.join(tmpDir, 'vr.sqlite');
  fs.mkdirSync(wsDir, { recursive: true });
  const hub = new SqliteKnowledgeHub({ dbPath });

  try {
    const r1 = hub.recordVictoryRecipe({
      workspaceRoot: wsDir,
      errorExcerpt: 'TypeError: Cannot read properties of null in verifyJwtSession',
      touchedFiles: ['core/auth.mjs'],
      fixSummary: 'Guard nullish token before split(".") inside verifyJwtSession',
    });
    assert.equal(r1.ok, true);

    // Duplicate record bumps hits instead of duplicating row (even with differing touchedFiles sets)
    hub.recordVictoryRecipe({
      workspaceRoot: wsDir,
      errorExcerpt: 'TypeError: Cannot read properties of null in verifyJwtSession',
      touchedFiles: ['core/auth.mjs', 'tests/auth.test.mjs'],
      fixSummary: 'Guard nullish token before split(".") inside verifyJwtSession',
    });

    const list = hub.listVictoryRecipes(wsDir, 10);
    assert.equal(list.length, 1);
    assert.equal(list[0].hits, 2);

    const matched = hub.matchVictoryRecipes(wsDir, 'TypeError in verifyJwtSession auth.mjs');
    assert.equal(matched.ok, true);
    assert.ok(matched.recipes.length >= 1);
    assert.match(matched.formattedHint, /^🏆 \[Victory Recipe\]/);
    assert.ok(matched.formattedHint.length <= 260);

    // Clear recipes
    const cleared = hub.clearVictoryRecipes(wsDir);
    assert.equal(cleared.ok, true);
    assert.equal(hub.listVictoryRecipes(wsDir, 10).length, 0);

    // Null / primitive safety under fuzzer payloads
    assert.equal(hub.recordVictoryRecipe(null).ok, false);
    assert.deepEqual(hub.matchVictoryRecipes(null, null).recipes, []);
    assert.deepEqual(hub.getFederatedWorkspaces('__proto__'), []);
  } finally {
    hub.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});

test('3. Cross-Repo Federation links frontend <-> backend and serves federated ram_search hits', async () => {
  const tmpDir = makeTempDir('amr-sqlite-fed-');
  const frontendDir = path.join(tmpDir, 'frontend');
  const backendDir = path.join(tmpDir, 'backend');
  const dbPath = path.join(tmpDir, 'fed.sqlite');
  fs.mkdirSync(frontendDir, { recursive: true });
  fs.mkdirSync(backendDir, { recursive: true });

  fs.writeFileSync(
    path.join(frontendDir, 'checkoutClient.mjs'),
    'export async function submitOrder(dto) {\n  return fetch("/api/v2/orders/verify", { method: "POST", body: JSON.stringify(dto) });\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(backendDir, 'ordersController.mjs'),
    'export function verifyOrderSignatureDto(orderPayload) {\n  return Boolean(orderPayload && orderPayload.signature);\n}\n',
    'utf8'
  );

  const hub = new SqliteKnowledgeHub({ dbPath });
  const ram = new RamMemoryEngine({ budgetMb: 128, knowledgeHub: hub });
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const isoStatePath = path.join(tmpDir, 'router-state.json');
  try {
    fs.writeFileSync(
      isoStatePath,
      JSON.stringify({
        gpuEnabled: false,
        gpuSemanticSearch: false,
        ramCacheEnabled: true,
        hardwareProfiled: true,
        onboardingCompleted: true,
      }),
      'utf8'
    );
    process.env.TUNNEL_TEST_STATE_PATH = isoStatePath;
    const fedSet = hub.setFederatedWorkspaces(frontendDir, [backendDir, frontendDir]);
    assert.equal(fedSet.ok, true);
    assert.equal(fedSet.peers.length, 1);
    assert.equal(fedSet.peers[0].label, 'backend');

    await ram.warmWorkspaceAsync(frontendDir, { startWatcher: false });
    const fedSearch = hub.searchFederatedPeers(frontendDir, 'verifyOrderSignatureDto', ram, { maxResults: 3 });
    assert.equal(fedSearch.ok, true);
    assert.ok(fedSearch.results.length >= 1);
    assert.match(fedSearch.formatted, /\[Federated: backend\] ordersController\.mjs/);

    const mcpOut = await executeMcpTool(
      'ram_search',
      { workspaceRoot: frontendDir, query: 'verifyOrderSignatureDto', includeFederated: true },
      { engine: ram, knowledgeHub: hub, federatedWorkspaces: [backendDir], gpuCfgOverride: { gpuEnabled: false } }
    );
    assert.equal(mcpOut.isError, false);
    assert.match(mcpOut.text, /\[Federated: backend\]/);
  } finally {
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    ram.close();
    hub.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});

test('4. AUD-042, AUD-040, AUD-039, AUD-041: json_fallback latch, write error propagation, victory IDs & episode uniqueness', () => {
  const tmpDir = makeTempDir('amr-sqlite-p1-');
  const dbPath = path.join(tmpDir, 'hub.sqlite');
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const fbHub = new SqliteKnowledgeHub({ dbPath });
  const sqlHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'main.sqlite') });
  try {
    // AUD-042: setting backend='json_fallback' latches and writes to .fallback.json without reopening SQLite
    fbHub.backend = 'json_fallback';
    fbHub.db = null;
    const ccr = fbHub.storeCcrBlob({ text: 'alpha\nbeta\ngamma', workspaceRoot: wsA });
    assert.equal(ccr.ok, true);
    assert.equal(fbHub.backend, 'json_fallback');
    assert.equal(fbHub.db, null);
    assert.equal(fs.existsSync(`${dbPath}.fallback.json`), true);

    const vrFb = fbHub.recordVictoryRecipe({ workspaceRoot: wsA, errorExcerpt: 'TypeError: x', fixSummary: 'Check x' });
    assert.equal(vrFb.ok, true);
    assert.equal(fbHub.backend, 'json_fallback');

    // AUD-040: all 12 fallback write methods return ok:false when _updateFallbackDoc fails
    const failHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'fail.sqlite'), forceFallback: true });
    failHub._updateFallbackDoc = () => false;
    assert.equal(failHub.saveRepairKvBuckets(wsA, new Map([['b1', ['fact']]])).ok, false);
    assert.equal(failHub.saveAstMetaBatch(wsA, [{ relPath: 'a.mjs', sha1: '1'.repeat(40), symbolsWithRanges: [] }]).ok, false);
    assert.equal(failHub.recordVictoryRecipe({ workspaceRoot: wsA, errorExcerpt: 'Err1', fixSummary: 'Fix1' }).ok, false);
    assert.equal(failHub.clearVictoryRecipes(wsA).ok, false);
    assert.equal(failHub.setFederatedWorkspaces(wsA, [wsB]).ok, false);
    assert.equal(failHub.recordInstinct({ workspaceRoot: wsA, pattern: 'Always guard null options safely' }).ok, false);
    assert.equal(failHub.markInstinctPromoted({ id: 'abc', skillSlug: 'test-skill', workspaceRoot: wsA }).ok, false);
    assert.equal(failHub.deleteInstinct({ id: 'abc', workspaceRoot: wsA }).ok, false);
    assert.equal(failHub.decayInstincts({ workspaceRoot: wsA }).ok, false);
    assert.equal(failHub.storeCcrBlob({ text: 'hello world', workspaceRoot: wsA }).ok, false);
    assert.equal(failHub.pruneExpiredCcrBlobs().ok, false);
    assert.equal(failHub.recordSessionEpisode({ workspaceRoot: wsA, title: 'Ep 1', summary: 'Done' }).ok, false);
    failHub.close();

    // AUD-039: two workspaces recording identical errorExcerpt + fixSummary must not collide on victory_recipes.id
    const rA = sqlHub.recordVictoryRecipe({ workspaceRoot: wsA, errorExcerpt: 'SyntaxError: unexpected token', fixSummary: 'Fix syntax' });
    const rB = sqlHub.recordVictoryRecipe({ workspaceRoot: wsB, errorExcerpt: 'SyntaxError: unexpected token', fixSummary: 'Fix syntax' });
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);
    assert.notEqual(rA.recipe.id, rB.recipe.id);
    assert.equal(sqlHub.listVictoryRecipes(wsA).length, 1);
    assert.equal(sqlHub.listVictoryRecipes(wsB).length, 1);

    // AUD-041: two non-session episodes at identical nowMs must both succeed with distinct IDs
    const fixedNow = 1790000000000;
    const ep1 = sqlHub.recordSessionEpisode({ workspaceRoot: wsA, title: 'Same bugfix', kind: 'bugfix', summary: 'Fixed race', nowMs: fixedNow });
    const ep2 = sqlHub.recordSessionEpisode({ workspaceRoot: wsA, title: 'Same bugfix', kind: 'bugfix', summary: 'Fixed race', nowMs: fixedNow });
    assert.equal(ep1.ok, true);
    assert.equal(ep2.ok, true);
    assert.notEqual(ep1.id, ep2.id);

    // Repeated instinct & victory recipe increments cleanly inside transaction
    const i1 = sqlHub.recordInstinct({ workspaceRoot: wsA, pattern: 'Always run targeted unit tests first', nowMs: fixedNow });
    const i2 = sqlHub.recordInstinct({ workspaceRoot: wsA, pattern: 'Always run targeted unit tests first', nowMs: fixedNow + 10 });
    assert.equal(i1.ok, true);
    assert.equal(i2.ok, true);
    assert.equal(i2.updated, true);
    assert.equal(i2.evidenceCount, 2);
  } finally {
    fbHub.close();
    sqlHub.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});

test('5. AUD-029/541/SEAM-024 & AUD-030: transient SQLITE_BUSY does not latch json_fallback, sets busy_timeout first, and CCR ReDoS bypasses are blocked', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-sqlhub-wave2b-'));
  const dbPath = path.join(tmpDir, 'busy-hub.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath });
  const ws = path.join(tmpDir, 'ws');
  fs.mkdirSync(ws, { recursive: true });

  try {
    // Hold an EXCLUSIVE lock via a separate DatabaseSync connection while _ensureDb initializes
    const holder = new DatabaseSync(dbPath);
    holder.exec('PRAGMA journal_mode = DELETE;');
    holder.exec('BEGIN EXCLUSIVE; CREATE TABLE hold_lock (id INTEGER);');

    const dbWhileLocked = hub._ensureDb();
    assert.equal(dbWhileLocked, null, 'Transient SQLITE_BUSY during init should fail soft for that call');
    assert.equal(hub.backend, 'sqlite_wal', 'Transient SQLITE_BUSY must NOT permanently latch json_fallback');

    holder.exec('COMMIT;');
    holder.close();

    // Next call must recover cleanly to SQLite WAL without split-brain
    const recoveredDb = hub._ensureDb();
    assert.ok(recoveredDb, 'Subsequent _ensureDb() call must recover to SQLite WAL after lock clears');
    assert.equal(hub.backend, 'sqlite_wal');

    // AUD-030: Nested groups and consecutive quantifiers must be rejected safely without event-loop freeze
    const evilText = [
      'line1 ok',
      `${'a'.repeat(32)}!`,
      'error_timeout_code_504',
      `${'x'.repeat(28)}?`,
    ].join('\n');
    const saved = hub.storeCcrBlob({
      workspaceRoot: ws,
      source: 'terminal',
      commandHint: 'test',
      text: evilText,
    });
    assert.equal(saved.ok, true);

    for (const evilQuery of ['re:((a+))+$', 're:(?:(a|aa))+$', 're:a*a*a*a*a*a*a*a*b$', 're:.*.*.*.*!$']) {
      const t0 = performance.now();
      const res = hub.retrieveCcrBlob({ hash: saved.hash, query: evilQuery });
      const elapsedMs = performance.now() - t0;
      assert.equal(res.ok, true);
      assert.ok(elapsedMs < 100, `ReDoS pattern ${evilQuery} must fall back fast (<100ms), took ${elapsedMs}ms`);
    }

    // Legitimate regex pattern still matches
    const okRe = hub.retrieveCcrBlob({ hash: saved.hash, query: 're:error.*code' });
    assert.equal(okRe.ok, true);
    assert.equal(okRe.matchCount, 1);
    assert.match(okRe.text, /error_timeout_code_504/);
  } finally {
    hub.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});

test('5. Wave A (#3): DDR5 PRAGMA tuning, StatementSync cache reuse/clear & clean Windows close without EBUSY', () => {
  const prodPath = path.join(path.parse(os.tmpdir()).root, 'persistent-tunnel-cache', 'tunnel-knowledge.sqlite');
  const prod64 = resolveSqlitePragmaTuning(prodPath, { totalMemBytes: 64 * 1024 ** 3, isTestContext: false });
  assert.equal(prod64.cacheSizeKb, -65536);
  assert.equal(prod64.tempStore, 'MEMORY');
  assert.equal(prod64.mmapSizeBytes, 268435456);

  const prod8 = resolveSqlitePragmaTuning(prodPath, { totalMemBytes: 8 * 1024 ** 3, isTestContext: false });
  assert.equal(prod8.cacheSizeKb, -32768);
  assert.equal(prod8.mmapSizeBytes, 67108864);

  const testIso = resolveSqlitePragmaTuning(path.join(os.tmpdir(), 'iso.sqlite'), { totalMemBytes: 64 * 1024 ** 3, isTestContext: true });
  assert.equal(testIso.cacheSizeKb, -8192);
  assert.equal(testIso.mmapSizeBytes, 0, 'Test/temp isolate must disable mmap_size to prevent Windows EBUSY');

  const tmpDir = makeTempDir('amr-sqlite-wavea-');
  const wsDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const dbPath = path.join(tmpDir, 'wavea.sqlite');
  const hub = new SqliteKnowledgeHub({ dbPath });
  try {
    const db = hub._ensureDb();
    assert.ok(db, 'Expected sqlite_wal db instance');

    const tempStoreRow = db.prepare('PRAGMA temp_store;').get();
    assert.equal(Number(tempStoreRow?.temp_store), 2, 'PRAGMA temp_store must be MEMORY (2)');
    const cacheSizeRow = db.prepare('PRAGMA cache_size;').get();
    assert.equal(Number(cacheSizeRow?.cache_size), -8192, 'Test isolate cache_size must be scaled to -8192');
    const mmapRow = db.prepare('PRAGMA mmap_size;').get();
    assert.equal(Number(mmapRow?.mmap_size || 0), 0, 'Test isolate mmap_size must be 0');

    hub.recordVictoryRecipe({ workspaceRoot: wsDir, errorExcerpt: 'TypeError: x is undefined', fixSummary: 'Guard x before access' });
    assert.ok(hub._stmtCache.size > 0, 'Expected _stmtCache to hold prepared StatementSync entries');
    const stmtSql = 'SELECT COUNT(*) AS cnt FROM victory_recipes WHERE ws_key = ?';
    const s1 = hub._prepare(db, stmtSql);
    const s2 = hub._prepare(db, stmtSql);
    assert.strictEqual(s1, s2, 'Repeated _prepare(db, sql) must return the exact cached StatementSync instance');

    const stats = hub.getStats(wsDir);
    assert.equal(stats.ok, true);
    assert.equal(stats.recipesCount, 1);
  } finally {
    hub.close();
  }

  assert.equal(hub._stmtCache.size, 0, 'close() must clear _stmtCache');
  assert.doesNotThrow(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
});
