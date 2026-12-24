import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { SqliteKnowledgeHub, knowledgeHub } from '../core/sqlite-knowledge-hub.mjs';
import {
  TRACE_HALF_LIFE_DAYS,
  classifyQueryRoutingProfile,
  commitVerifiedEditTrace,
  computeTraceDecayedScore,
  isEphemeralWorkspace,
  recordSessionFileTouch,
} from '../core/trace-feedback.mjs';
import {
  mineGitCoChangeGraph,
  queryCoChangePartners,
} from '../core/cpu-graph-contracts.mjs';
import { rerankCandidates } from '../core/cpu-reranker.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import * as ramSearchMod from '../core/ram/ram-search.mjs';
import { handlePreToolUse } from '../core/hooks/pre-tool.mjs';
import { handlePostToolUse } from '../core/hooks/post-tool.mjs';
import { executeMcpToolWithDeps } from '../core/ram/ram-mcp-tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

registerSuiteLifecycle(test);

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  } catch {}
}

function makeNonEphemeralWs(label) {
  const dir = path.join(ROOT_DIR, '.cache', `trace-live-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ============================================================================
// 1. SQLite DDL/WAL, persistence, decay math, path validation, quotas & fallback
// ============================================================================
test('1. SqliteKnowledgeHub interaction_traces: WAL DDL, persistence, decay math, validation, quotas & JSON fallback', () => {
  const tmpDir = makeTempDir('amr-trace-hub-');
  const wsDir = makeTempDir('amr-trace-ws-');
  const dbPath = path.join(tmpDir, 'traces.sqlite');
  const t0 = 1_750_000_000_000;
  const DAY = 86_400_000;

  let hub = new SqliteKnowledgeHub({ dbPath, maxTracesPerWs: 12, maxTracesGlobal: 20 });
  try {
    // Pure decay math edge guards
    assert.equal(TRACE_HALF_LIFE_DAYS, 14);
    assert.equal(computeTraceDecayedScore(2.0, t0, t0, 14), 2.0);
    assert.ok(Math.abs(computeTraceDecayedScore(2.0, t0, t0 + 14 * DAY, 14) - 1.0) < 1e-9);
    assert.equal(computeTraceDecayedScore(2.0, t0 + 10_000, t0, 14), 2.0, 'clock skew must not amplify weight');
    assert.equal(computeTraceDecayedScore(-3, t0, t0, 14), 0);
    assert.equal(computeTraceDecayedScore(NaN, t0, t0, 14), 0);
    assert.equal(computeTraceDecayedScore(1.0, NaN, t0, 14), 0);
    const zeroHl = computeTraceDecayedScore(1.0, t0, t0 + 14 * DAY, 0);
    assert.ok(Number.isFinite(zeroHl) && Math.abs(zeroHl - 0.5) < 1e-9, 'zero halfLife must fall back safely');
    const negHl = computeTraceDecayedScore(1.0, t0, t0 + 14 * DAY, -7);
    assert.ok(Number.isFinite(negHl) && Math.abs(negHl - 0.5) < 1e-9, 'negative halfLife must fall back safely');

    // Record valid traces + verify unsafe paths & self-loops rejected
    const rec = hub.recordInteractionTrace({
      workspaceRoot: wsDir,
      openedFiles: [
        'core\\auth.mjs',
        './core/session.mjs',
        'core/target.mjs', // self-loop -> rejected
        '__proto__',
        'constructor/a.mjs',
        'prototype/b.mjs',
        '../outside.mjs',
        'core/../escape.mjs',
        '/etc/passwd',
        'C:\\Windows\\system.ini',
        'C:relative.mjs',
        '\\\\remote\\share\\secret.mjs',
        '//remote/share/secret.mjs',
        'file://C:/repo/secret.mjs',
        'file:///etc/passwd',
        'http://example.com/a.mjs',
      ],
      editedFile: 'core/target.mjs',
      weightDelta: 1.5,
      nowMs: t0,
      allowEphemeral: true,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.recorded, 2, 'Only valid non-self-loop POSIX paths should be recorded');

    // Verify SQLite WAL mode, table, and indexes
    const db = hub._ensureDb();
    assert.ok(db, 'SQLite DB handle must open');
    const jm = db.prepare('PRAGMA journal_mode').get();
    assert.equal(String(jm?.journal_mode || '').toLowerCase(), 'wal');
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='interaction_traces'").all().map((r) => r.name);
    assert.ok(indexes.includes('idx_traces_ws_edited'));
    assert.ok(indexes.includes('idx_traces_ws_opened'));

    // Decay-before-increment after 14 days (1 half-life: 1.5 * 0.5 + 1.0 = 1.75)
    const rec2 = hub.recordInteractionTrace({
      workspaceRoot: wsDir,
      openedFiles: ['core/auth.mjs'],
      editedFile: 'core/target.mjs',
      weightDelta: 1.0,
      nowMs: t0 + 14 * DAY,
      allowEphemeral: true,
    });
    assert.equal(rec2.ok, true);
    const rowAfter = db
      .prepare('SELECT weight, success_count FROM interaction_traces WHERE opened_rel = ? AND edited_rel = ?')
      .get('core/auth.mjs', 'core/target.mjs');
    assert.ok(Math.abs(Number(rowAfter.weight) - 1.75) < 1e-4, `Expected ~1.75, got ${rowAfter.weight}`);
    assert.equal(Number(rowAfter.success_count), 2);

    // Persistence across close() + reopen
    hub.close();
    hub = new SqliteKnowledgeHub({ dbPath, maxTracesPerWs: 12, maxTracesGlobal: 20 });

    // Bidirectional query with anchorFiles (excludes anchor itself)
    const fwdBoosts = hub.queryInteractionTraceBoosts({
      workspaceRoot: wsDir,
      anchorFiles: ['core/auth.mjs'],
      nowMs: t0 + 14 * DAY,
    });
    assert.ok(fwdBoosts instanceof Map);
    assert.ok(!fwdBoosts.has('core/auth.mjs'), 'Anchor file must be excluded from boosts');
    assert.ok((fwdBoosts.get('core/target.mjs') || 0) > 0, 'Forward edge (opened -> edited) must boost edited file');

    const revBoosts = hub.queryInteractionTraceBoosts({
      workspaceRoot: wsDir,
      anchorFiles: ['core/target.mjs'],
      nowMs: t0 + 14 * DAY,
    });
    assert.ok(!revBoosts.has('core/target.mjs'));
    assert.ok((revBoosts.get('core/auth.mjs') || 0) > 0, 'Reverse edge must boost opened partner');

    // Empty anchorFiles: soft recency boost strictly capped <= 0.35
    const emptyAnchorBoosts = hub.queryInteractionTraceBoosts({
      workspaceRoot: wsDir,
      anchorFiles: [],
      nowMs: t0 + 14 * DAY,
    });
    assert.ok(emptyAnchorBoosts.size > 0);
    for (const val of emptyAnchorBoosts.values()) {
      assert.ok(val > 0 && val <= 0.35, `Empty-anchor boost ${val} must be <= 0.35`);
    }

    // Hard per-workspace & global quota enforcement
    const wsDir2 = makeTempDir('amr-trace-ws2-');
    for (let i = 0; i < 18; i++) {
      hub.recordInteractionTrace({
        workspaceRoot: wsDir,
        openedFiles: [`src/open-${i}.mjs`],
        editedFile: `src/edit-${i}.mjs`,
        weightDelta: 1.0,
        nowMs: t0 + 15 * DAY + i * 1000,
        allowEphemeral: true,
      });
    }
    const wsCnt = Number(hub._ensureDb().prepare('SELECT COUNT(*) AS cnt FROM interaction_traces WHERE ws_key = ?').get(rec.wsKey).cnt);
    assert.ok(wsCnt <= 12, `Per-ws row count ${wsCnt} exceeded quota 12`);

    for (let i = 0; i < 15; i++) {
      hub.recordInteractionTrace({
        workspaceRoot: wsDir2,
        openedFiles: [`pkg/open-${i}.mjs`],
        editedFile: `pkg/edit-${i}.mjs`,
        weightDelta: 1.0,
        nowMs: t0 + 16 * DAY + i * 1000,
        allowEphemeral: true,
      });
    }
    const globalCnt = Number(hub._ensureDb().prepare('SELECT COUNT(*) AS cnt FROM interaction_traces').get().cnt);
    assert.ok(globalCnt <= 20, `Global row count ${globalCnt} exceeded quota 20`);

    // JSON fallback mode parity
    const fbHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'fb.sqlite'), forceFallback: true });
    const fbRec = fbHub.recordInteractionTrace({
      workspaceRoot: wsDir,
      openedFiles: ['core/a.mjs'],
      editedFile: 'core/b.mjs',
      weightDelta: 2.0,
      nowMs: t0,
      allowEphemeral: true,
    });
    assert.equal(fbRec.ok, true);
    const fbBoosts = fbHub.queryInteractionTraceBoosts({
      workspaceRoot: wsDir,
      anchorFiles: ['core/a.mjs'],
      nowMs: t0,
    });
    assert.ok((fbBoosts.get('core/b.mjs') || 0) > 0, 'JSON fallback must serve bidirectional trace boosts');
    rmSafe(wsDir2);
  } finally {
    try { hub.close(); } catch {}
    rmSafe(tmpDir);
    rmSafe(wsDir);
  }
});

// ============================================================================
// 2. Defects 2, 3a/3c, 6: Strict ephemeral guard (even with custom TUNNEL_CACHE_DIR),
//    Windows mixed-case SQLite/JSON-fallback parity, URI/UNC/drive-relative & junction canonicalization
// ============================================================================
test('2. Strict ephemeral guard (custom TUNNEL_CACHE_DIR/dbPath), Windows case parity & path canonicalization', () => {
  const tmpDir = makeTempDir('amr-trace-strict-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  const customHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'custom.sqlite') });
  const fbHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'custom-fb.sqlite'), forceFallback: true });
  const liveWs = makeNonEphemeralWs('case-parity');
  const junctionDir = path.join(ROOT_DIR, '.cache', `trace-junc-${process.pid}-${Date.now()}`);
  const ephemJunction = path.join(ROOT_DIR, '.cache', `trace-ephem-junc-${process.pid}-${Date.now()}`);

  try {
    // Defect 3c: Custom TUNNEL_CACHE_DIR + custom dbPath MUST STILL reject ephemeral workspace when allowEphemeral is false
    const ephemWs = path.join(os.tmpdir(), `amr-blocked-even-custom-${Date.now()}`);
    const blocked = customHub.recordInteractionTrace({
      workspaceRoot: ephemWs,
      openedFiles: ['a.mjs'],
      editedFile: 'b.mjs',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.skipped, true);
    assert.equal(blocked.reason, 'ephemeral_workspace');
    assert.equal(customHub.db, null, 'Rejected ephemeral trace must not open DB');

    // Defect 3a: recordSessionFileTouch rejects ephemeral & brain workspaces without creating trace-session-window.json
    const touchWindowFile = path.join(tmpDir, 'trace-session-window.json');
    const ephemTouch = recordSessionFileTouch({
      conversationId: 'ephem-convo',
      workspaceRoot: ephemWs,
      relPath: 'a.mjs',
      cacheDir: tmpDir,
    });
    assert.equal(ephemTouch.ok, false);
    assert.equal(ephemTouch.skipped, true);
    assert.equal(fs.existsSync(touchWindowFile), false, 'Ephemeral touch must not create trace-session-window.json');

    const brainWs = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', '11111111-2222-3333-4444-555555555555');
    assert.equal(isEphemeralWorkspace(brainWs), true);
    const brainTouch = recordSessionFileTouch({
      conversationId: 'brain-convo',
      workspaceRoot: brainWs,
      relPath: 'plan.md',
      cacheDir: tmpDir,
    });
    assert.equal(brainTouch.skipped, true);

    // Defect 6: Reject file:// URI, UNC, and drive-relative workspaceRoot / relPath
    for (const badWs of ['file:///C:/repo', '\\\\server\\share\\repo', '//server/share/repo', 'C:relative']) {
      const rBad = customHub.recordInteractionTrace({
        workspaceRoot: badWs,
        openedFiles: ['a.mjs'],
        editedFile: 'b.mjs',
        allowEphemeral: true,
      });
      assert.equal(rBad.ok, false, `Must reject unsafe workspaceRoot: ${badWs}`);
    }
    for (const badRel of ['file://C:/repo/a.mjs', 'file:///etc/passwd', '\\\\host\\share\\a.mjs', 'C:foo.mjs']) {
      const tBad = recordSessionFileTouch({
        conversationId: 'bad-path',
        workspaceRoot: liveWs,
        relPath: badRel,
        cacheDir: tmpDir,
      });
      assert.equal(tBad.ok, false, `recordSessionFileTouch must reject unsafe path: ${badRel}`);
    }

    // Defect 2: Windows mixed-case upsert/lookup deduplication & SQLite vs JSON fallback parity
    const t0 = 1_760_000_000_000;
    for (const targetHub of [customHub, fbHub]) {
      const r1 = targetHub.recordInteractionTrace({
        workspaceRoot: liveWs,
        openedFiles: ['src/Open.mjs'],
        editedFile: 'src/Auth.mjs',
        weightDelta: 1.0,
        nowMs: t0,
      });
      const r2 = targetHub.recordInteractionTrace({
        workspaceRoot: process.platform === 'win32' ? liveWs.toUpperCase() : liveWs,
        openedFiles: [process.platform === 'win32' ? 'src/open.mjs' : 'src/Open.mjs'],
        editedFile: process.platform === 'win32' ? 'src/auth.mjs' : 'src/Auth.mjs',
        weightDelta: 1.0,
        nowMs: t0 + 1000,
      });
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
    }

    if (process.platform === 'win32') {
      const rowCount = Number(
        customHub._ensureDb().prepare('SELECT COUNT(*) AS cnt FROM interaction_traces').get().cnt
      );
      assert.equal(rowCount, 1, 'Mixed-case src/Auth.mjs vs src/auth.mjs must NOT create duplicate rows on win32');
      const row = customHub._ensureDb().prepare('SELECT weight, success_count FROM interaction_traces').get();
      assert.equal(Number(row.success_count), 2);
      assert.ok(Math.abs(Number(row.weight) - 2.0) < 0.01);
    }

    const queryAnchor = process.platform === 'win32' ? 'SRC/OPEN.MJS' : 'src/Open.mjs';
    const sqlBoosts = customHub.queryInteractionTraceBoosts({
      workspaceRoot: process.platform === 'win32' ? liveWs.toLowerCase() : liveWs,
      anchorFiles: [queryAnchor],
      nowMs: t0 + 2000,
    });
    const fbBoosts = fbHub.queryInteractionTraceBoosts({
      workspaceRoot: process.platform === 'win32' ? liveWs.toLowerCase() : liveWs,
      anchorFiles: [queryAnchor],
      nowMs: t0 + 2000,
    });
    assert.deepEqual(
      Array.from(sqlBoosts.entries()),
      Array.from(fbBoosts.entries()),
      'SQLite and JSON fallback must return identical mixed-case trace boosts'
    );
    assert.ok((sqlBoosts.get('src/Auth.mjs') || 0) > 0);

    // Defect 6: Junction / symlink canonicalization aligns ws_key & detects symlinked temp dir as ephemeral
    let symlinkCreated = false;
    try {
      fs.symlinkSync(liveWs, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync(tmpDir, ephemJunction, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      const viaJunction = customHub.queryInteractionTraceBoosts({
        workspaceRoot: junctionDir,
        anchorFiles: ['src/Open.mjs'],
        nowMs: t0 + 2000,
      });
      assert.ok((viaJunction.get('src/Auth.mjs') || 0) > 0, 'Junction/symlink workspace must resolve to canonical ws_key');
      assert.equal(isEphemeralWorkspace(ephemJunction), true, 'Junction/symlink pointing into temp dir must be detected as ephemeral');
    }
  } finally {
    customHub.close();
    fbHub.close();
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    rmSafe(junctionDir);
    rmSafe(ephemJunction);
    rmSafe(liveWs);
    rmSafe(tmpDir);
  }
});

// ============================================================================
// 3. Anti-Stale-Hub + Defect 7: 30+ distinct 90-day-old edges MUST NOT saturate 0.35 cap
//    and 100 edits 90 days ago MUST NOT outrank exact lexical match
// ============================================================================
test('3. Anti-Stale-Hub & Defect 7: 90-day-old hub with 30 distinct edges never saturates 0.35 or beats exact match', () => {
  const tmpWs = makeTempDir('amr-trace-antistale-');
  const tmpDbDir = makeTempDir('amr-trace-antistale-db-');
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDbDir, 'hub.sqlite') });
  const fbHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDbDir, 'hub-fb.sqlite'), forceFallback: true });
  const ram = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, knowledgeHub: hub, sqliteKnowledgeEnabled: true });

  try {
    fs.writeFileSync(
      path.join(tmpWs, 'stale-hub.mjs'),
      [
        '// central dispatcher helper mentioning quantum token loosely',
        'export function dispatchLegacy() {',
        '  return "flux";',
        '}',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpWs, 'exact-target.mjs'),
      [
        'export function computeQuantumFlux(input) {',
        '  const quantumFlux = Number(input || 0) * 2;',
        '  return quantumFlux;',
        '}',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpWs, 'anchor.mjs'),
      'export const anchorRef = "quantum";\n',
      'utf8'
    );

    const nowMs = Date.now();
    const ninetyDaysAgo = nowMs - 90 * 86_400_000;
    const thirtyOpeners = Array.from({ length: 30 }, (_, i) => `src/opener-${i}.mjs`);
    for (let repeat = 0; repeat < 4; repeat++) {
      for (const targetHub of [hub, fbHub]) {
        targetHub.recordInteractionTrace({
          workspaceRoot: tmpWs,
          openedFiles: [...thirtyOpeners, 'anchor.mjs', 'exact-target.mjs'],
          editedFile: 'stale-hub.mjs',
          weightDelta: 4.0,
          nowMs: ninetyDaysAgo + repeat * 60_000,
          allowEphemeral: true,
        });
      }
    }

    // Defect 7: Empty-anchor query MUST use Math.max (not sum across 30 edges -> stays << 0.35!)
    const emptySql = hub.queryInteractionTraceBoosts({ workspaceRoot: tmpWs, anchorFiles: [], nowMs });
    const emptyFb = fbHub.queryInteractionTraceBoosts({ workspaceRoot: tmpWs, anchorFiles: [], nowMs });
    const staleEmptySql = emptySql.get('stale-hub.mjs') || 0;
    const staleEmptyFb = emptyFb.get('stale-hub.mjs') || 0;
    assert.ok(staleEmptySql < 0.05, `30 distinct 90-day-old edges must NOT saturate 0.35 cap (SQLite got ${staleEmptySql})`);
    assert.ok(staleEmptyFb < 0.05, `30 distinct 90-day-old edges must NOT saturate 0.35 cap (Fallback got ${staleEmptyFb})`);
    assert.ok(Math.abs(staleEmptySql - staleEmptyFb) < 1e-6, 'SQLite and JSON fallback empty-anchor scores must match');

    // Decayed boost after 90 days must be tiny
    const decayedBoosts = hub.queryInteractionTraceBoosts({
      workspaceRoot: tmpWs,
      anchorFiles: ['anchor.mjs'],
      nowMs,
    });
    assert.ok((decayedBoosts.get('stale-hub.mjs') || 0) < 0.1, '90-day-old trace must decay heavily');

    ram.warmWorkspace(tmpWs, { startWatcher: false });
    const searchRes = ram.search(tmpWs, 'computeQuantumFlux', { maxResults: 5 });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.results[0]?.file, 'exact-target.mjs', 'Exact lexical/symbol match MUST rank #1 over 90-day-old hub');

    // Also verify in fuseHybridCandidates directly
    const ws = ram.getOrCreateWorkspace(tmpWs);
    const fused = ramSearchMod.fuseHybridCandidates(ws, {
      query: 'computeQuantumFlux',
      queryProfile: classifyQueryRoutingProfile('computeQuantumFlux'),
      lexLists: [[
        { file: 'exact-target.mjs', line: 1, startLine: 1, endLine: 4, score: 18, bm25fScore: 18 },
        { file: 'stale-hub.mjs', line: 1, startLine: 1, endLine: 4, score: 2, bm25fScore: 2 },
      ]],
      semList: [
        { relPath: 'stale-hub.mjs', startLine: 1, endLine: 4, similarity: 0.42 },
        { relPath: 'exact-target.mjs', startLine: 1, endLine: 4, similarity: 0.65 },
      ],
      traceBoostByFile: decayedBoosts,
      useRerank: true,
      skipRerankTelemetry: true,
    });
    assert.equal(fused.top[0]?.relPath, 'exact-target.mjs', 'Hybrid RRF + CPU rerank MUST keep exact match #1');
  } finally {
    ram.close();
    hub.close();
    fbHub.close();
    rmSafe(tmpWs);
    rmSafe(tmpDbDir);
  }
});

// ============================================================================
// 4. Co-Change cacheOnly: true never spawns git on cold cache, works when warm
// ============================================================================
test('4. queryCoChangePartners({ cacheOnly: true }) skips git on cold cache and returns warm partners after mining', () => {
  assert.equal(mineGitCoChangeGraph.length, 1, 'mineGitCoChangeGraph fn.length must remain 1');
  assert.equal(queryCoChangePartners.length, 1, 'queryCoChangePartners fn.length must remain 1');

  const tmpGit = makeTempDir('amr-trace-cochange-');
  try {
    execFileSync('git', ['init'], { cwd: tmpGit, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpGit, windowsHide: true });

    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(tmpGit, 'alpha.mjs'), `export const alpha = ${i};\n`, 'utf8');
      fs.writeFileSync(path.join(tmpGit, 'beta.mjs'), `export const beta = ${i};\n`, 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tmpGit, windowsHide: true });
      execFileSync('git', ['commit', '-m', `pair ${i}`], { cwd: tmpGit, windowsHide: true });
    }

    // Defect 5: Cold cache cacheOnly MUST miss with headMtimeMs === 0 (zero .git FS syscalls!)
    const coldGraph = mineGitCoChangeGraph(tmpGit, { cacheOnly: true });
    assert.equal(coldGraph.ok, false);
    assert.equal(coldGraph.cacheMiss, true);
    assert.equal(coldGraph.headMtimeMs, 0, 'Cold cacheOnly must skip getGitHeadMtimeMs FS statSync calls');

    const coldPartners = queryCoChangePartners(tmpGit, 'alpha.mjs', { cacheOnly: true, minSupport: 2, minConfidence: 0.4 });
    assert.equal(coldPartners.ok, false);
    assert.deepEqual(coldPartners.partners, []);

    // Warm cache explicitly
    const warmed = mineGitCoChangeGraph(tmpGit, { maxCommits: 50 });
    assert.equal(warmed.ok, true);
    assert.ok(warmed.headMtimeMs > 0);

    // Warm cacheOnly MUST hit and return partner beta.mjs
    const warmPartners = queryCoChangePartners(tmpGit, 'alpha.mjs', { cacheOnly: true, minSupport: 2, minConfidence: 0.4 });
    assert.equal(warmPartners.ok, true);
    assert.ok(warmPartners.partners.some((p) => p.file === 'beta.mjs'), 'Warm cacheOnly query must return beta.mjs');
  } finally {
    rmSafe(tmpGit);
  }
});

// ============================================================================
// 5. Defects 3a, 3b, 4, 8: Ring buffer weights, per-ws mcp_default bucketing,
//    effectiveFileWs alignment, PostToolUse syntax + contract (verifyAllOk) gating
// ============================================================================
test('5. Defects 3/4/8: ring buffer weights, per-ws mcp_default isolation, effectiveFileWs alignment & verifyAllOk gating', async () => {
  const tmpCache = makeTempDir('amr-trace-hook-cache-');
  const liveWs = makeNonEphemeralWs('post-hook');
  const liveWsOther = makeNonEphemeralWs('mcp-other');
  const umbrellaWs = makeNonEphemeralWs('umbrella');
  const nestedRepoWs = path.join(umbrellaWs, 'subrepo');
  const ephemWs = makeTempDir('amr-trace-ephem-post-');

  fs.mkdirSync(path.join(liveWs, 'src'), { recursive: true });
  fs.mkdirSync(path.join(liveWsOther, 'src'), { recursive: true });
  fs.mkdirSync(path.join(nestedRepoWs, '.git'), { recursive: true });
  fs.mkdirSync(path.join(nestedRepoWs, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ephemWs, 'src'), { recursive: true });

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpCache;

  const ram = new RamMemoryEngine({ budgetMb: 32, startWatcher: false, sqliteKnowledgeEnabled: true });

  try {
    // 5a. Direct ring-buffer recency weight check (7 opened files: first 2 -> 0.5, last 5 -> 1.0)
    const unitHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpCache, 'unit-ring.sqlite') });
    const t0 = 1_760_000_000_000;
    for (let i = 1; i <= 7; i++) {
      recordSessionFileTouch({
        conversationId: 'ring-convo',
        workspaceRoot: liveWs,
        relPath: `src/open-${i}.mjs`,
        kind: 'read',
        nowMs: t0 + i * 1000,
        cacheDir: tmpCache,
      });
    }
    const commitRes = commitVerifiedEditTrace({
      conversationId: 'ring-convo',
      workspaceRoot: liveWs,
      editedRelPath: 'src/edited.mjs',
      nowMs: t0 + 10_000,
      cacheDir: tmpCache,
      hub: unitHub,
    });
    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.recorded, 7);
    const db = unitHub._ensureDb();
    const wOld = db.prepare('SELECT weight FROM interaction_traces WHERE opened_rel = ?').get('src/open-1.mjs')?.weight;
    const wRecent = db.prepare('SELECT weight FROM interaction_traces WHERE opened_rel = ?').get('src/open-7.mjs')?.weight;
    assert.equal(Number(wOld), 0.5, 'Earlier opened file (>5 back) must get weightDelta 0.5');
    assert.equal(Number(wRecent), 1.0, 'Last-5 opened file must get weightDelta 1.0');

    // 5b. Defect 3b: 30 touches under 'mcp_default' in liveWsOther MUST NOT evict 'mcp_default' touches in liveWs
    recordSessionFileTouch({
      conversationId: 'mcp_default',
      workspaceRoot: liveWs,
      relPath: 'src/keep-me.mjs',
      kind: 'ram_slice',
      nowMs: t0 + 20_000,
      cacheDir: tmpCache,
    });
    for (let i = 0; i < 30; i++) {
      recordSessionFileTouch({
        conversationId: 'mcp_default',
        workspaceRoot: liveWsOther,
        relPath: `src/noise-${i}.mjs`,
        kind: 'ram_slice',
        nowMs: t0 + 21_000 + i * 100,
        cacheDir: tmpCache,
      });
    }
    const keepCommit = commitVerifiedEditTrace({
      conversationId: 'brand-new-convo',
      workspaceRoot: liveWs,
      editedRelPath: 'src/after-noise.mjs',
      nowMs: t0 + 30_000,
      cacheDir: tmpCache,
      hub: unitHub,
    });
    assert.equal(keepCommit.ok, true);
    assert.ok(keepCommit.recorded >= 1);
    const keptBoost = unitHub.queryInteractionTraceBoosts({
      workspaceRoot: liveWs,
      anchorFiles: ['src/keep-me.mjs'],
      nowMs: t0 + 31_000,
    });
    assert.ok((keptBoost.get('src/after-noise.mjs') || 0) > 0, 'Other-workspace mcp_default touches must NOT evict liveWs touches');
    unitHub.close();

    // 5c. Live PreToolUse(read_file) + MCP ram_slice -> PostToolUse syntax + contract (verifyAllOk) gating
    const openedReadFile = path.join(liveWs, 'src', 'reader.mjs');
    const slicedFile = path.join(liveWs, 'src', 'sliced.mjs');
    const brokenFile = path.join(liveWs, 'src', 'broken.mjs');
    const providerFile = path.join(liveWs, 'src', 'provider.mjs');
    const consumerFile = path.join(liveWs, 'src', 'consumer.mjs');
    const validFile = path.join(liveWs, 'src', 'valid.mjs');

    fs.writeFileSync(openedReadFile, 'export const readerVal = 1;\n', 'utf8');
    fs.writeFileSync(slicedFile, 'export const slicedVal = 2;\n', 'utf8');
    fs.writeFileSync(brokenFile, 'export function badSyntax( {\n', 'utf8');
    fs.writeFileSync(providerFile, 'export function requiredApi() { return 1; }\n', 'utf8');
    fs.writeFileSync(consumerFile, "import { requiredApi } from './provider.mjs';\nexport const useApi = () => requiredApi();\n", 'utf8');
    fs.writeFileSync(validFile, 'export function goodSyntax() { return 42; }\n', 'utf8');

    const convoId = `convo-post-${process.pid}-${Date.now()}`;
    const hookState = {
      selfVerify: true,
      cascadeVerify: true,
      testImpactVerify: false,
      ramCacheEnabled: false,
      sessionHandoff: false,
      readDedup: false,
      securityGuard: false,
      sqliteKnowledgeEnabled: true,
      uiLanguage: 'en',
    };

    // Defect 3a: sqliteKnowledgeEnabled: false skips PreToolUse & ram_slice recording
    const disabledConvo = `convo-disabled-${Date.now()}`;
    await handlePreToolUse(
      { conversationId: disabledConvo, workspacePaths: [liveWs], toolCall: { name: 'read_file', args: { Path: openedReadFile } } },
      { ...hookState, sqliteKnowledgeEnabled: false }
    );
    ram.warmWorkspace(liveWs, { startWatcher: false });
    await executeMcpToolWithDeps(
      'ram_slice',
      { workspaceRoot: liveWs, filePath: 'src/sliced.mjs', startLine: 1, endLine: 5, conversationId: disabledConvo },
      { engine: ram, settings: { enabled: true, sqliteKnowledgeEnabled: false } },
      { loadRamSettings: () => ({ enabled: true, sqliteKnowledgeEnabled: false }) }
    );
    const windowDoc = JSON.parse(fs.readFileSync(path.join(tmpCache, 'trace-session-window.json'), 'utf8'));
    assert.equal(
      Object.keys(windowDoc.sessions || {}).some((k) => k.startsWith(`${disabledConvo}|`)),
      false,
      'sqliteKnowledgeEnabled:false must skip recording into trace-session-window.json'
    );

    const preRes = await handlePreToolUse(
      {
        conversationId: convoId,
        workspacePaths: [liveWs],
        toolCall: { name: 'read_file', args: { Path: openedReadFile } },
      },
      hookState
    );
    assert.equal(preRes.decision, 'allow');

    const mcpSliceRes = await executeMcpToolWithDeps(
      'ram_slice',
      { workspaceRoot: liveWs, filePath: 'src/sliced.mjs', startLine: 1, endLine: 5, conversationId: convoId },
      { engine: ram, settings: { enabled: true, sqliteKnowledgeEnabled: true } },
      { loadRamSettings: () => ({ enabled: true, sqliteKnowledgeEnabled: true }) }
    );
    assert.equal(mcpSliceRes.isError, false);

    // Case 1: Syntax error -> PostToolUse MUST NOT commit trace
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspacePaths: [liveWs],
        toolCall: { name: 'write_file', args: { Path: brokenFile, Content: 'export function badSyntax( {\n' } },
      },
      hookState
    );
    const afterBroken = knowledgeHub.queryInteractionTraceBoosts({
      workspaceRoot: liveWs,
      anchorFiles: ['src/reader.mjs'],
    });
    assert.equal(afterBroken.has('src/broken.mjs'), false, 'Broken syntax edit MUST NOT be committed to interaction_traces');

    // Case 2 (Defect 8): Valid syntax BUT broken import contract -> verifyAllOk=false -> MUST NOT commit trace!
    fs.writeFileSync(providerFile, 'export function renamedApi() { return 1; }\n', 'utf8');
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspacePaths: [liveWs],
        toolCall: { name: 'write_file', args: { Path: providerFile, Content: 'export function renamedApi() { return 1; }\n' } },
      },
      hookState
    );
    const afterBrokenContract = knowledgeHub.queryInteractionTraceBoosts({
      workspaceRoot: liveWs,
      anchorFiles: ['src/reader.mjs'],
    });
    assert.equal(afterBrokenContract.has('src/provider.mjs'), false, 'Valid syntax with broken import contract MUST NOT commit trace');

    // Restore valid export -> verifyAllOk=true -> MUST commit trace!
    fs.writeFileSync(providerFile, 'export function requiredApi() { return 2; }\n', 'utf8');
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspacePaths: [liveWs],
        toolCall: { name: 'write_file', args: { Path: providerFile, Content: 'export function requiredApi() { return 2; }\n' } },
      },
      hookState
    );
    const afterFixedContract = knowledgeHub.queryInteractionTraceBoosts({
      workspaceRoot: liveWs,
      anchorFiles: ['src/reader.mjs'],
    });
    assert.ok((afterFixedContract.get('src/provider.mjs') || 0) > 0, 'Restored valid contract edit MUST commit trace');

    // Case 3: Valid edit commits edges from both read_file and ram_slice
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspacePaths: [liveWs],
        toolCall: { name: 'write_file', args: { Path: validFile, Content: 'export function goodSyntax() { return 42; }\n' } },
      },
      hookState
    );
    const afterValidFromRead = knowledgeHub.queryInteractionTraceBoosts({
      workspaceRoot: liveWs,
      anchorFiles: ['src/reader.mjs'],
    });
    assert.ok((afterValidFromRead.get('src/valid.mjs') || 0) > 0, 'Valid edit after read_file MUST commit trace');
    const afterValidFromSlice = knowledgeHub.queryInteractionTraceBoosts({
      workspaceRoot: liveWs,
      anchorFiles: ['src/sliced.mjs'],
    });
    assert.ok((afterValidFromSlice.get('src/valid.mjs') || 0) > 0, 'Valid edit after ram_slice MUST commit trace');

    // Case 4 (Defect 4): Umbrella wsPath vs nested git subrepo effectiveFileWs alignment between PreToolUse & PostToolUse
    const nestedRead = path.join(nestedRepoWs, 'src', 'sub-read.mjs');
    const nestedEdit = path.join(nestedRepoWs, 'src', 'sub-edit.mjs');
    fs.writeFileSync(nestedRead, 'export const subRead = 1;\n', 'utf8');
    fs.writeFileSync(nestedEdit, 'export const subEdit = 2;\n', 'utf8');
    const subConvo = `convo-subrepo-${Date.now()}`;
    await handlePreToolUse(
      { conversationId: subConvo, workspacePaths: [umbrellaWs], toolCall: { name: 'read_file', args: { Path: nestedRead } } },
      hookState
    );
    await handlePostToolUse(
      { conversationId: subConvo, workspacePaths: [umbrellaWs], toolCall: { name: 'write_file', args: { Path: nestedEdit, Content: 'export const subEdit = 2;\n' } } },
      hookState
    );
    const subRepoBoosts = knowledgeHub.queryInteractionTraceBoosts({
      workspaceRoot: nestedRepoWs,
      anchorFiles: ['src/sub-read.mjs'],
    });
    assert.ok((subRepoBoosts.get('src/sub-edit.mjs') || 0) > 0, 'PreToolUse & PostToolUse must align on nested effectiveFileWs');

    // Case 5: Ephemeral workspace -> PostToolUse skips committing trace
    const ephemRead = path.join(ephemWs, 'src', 'open.mjs');
    const ephemEdit = path.join(ephemWs, 'src', 'edit.mjs');
    fs.writeFileSync(ephemRead, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(ephemEdit, 'export const b = 2;\n', 'utf8');
    await handlePreToolUse(
      { conversationId: convoId, workspacePaths: [ephemWs], toolCall: { name: 'read_file', args: { Path: ephemRead } } },
      hookState
    );
    await handlePostToolUse(
      { conversationId: convoId, workspacePaths: [ephemWs], toolCall: { name: 'write_file', args: { Path: ephemEdit, Content: 'export const b = 2;\n' } } },
      hookState
    );
    const ephemBoosts = knowledgeHub.queryInteractionTraceBoosts({
      workspaceRoot: ephemWs,
      anchorFiles: ['src/open.mjs'],
    });
    assert.equal(ephemBoosts.size, 0, 'PostToolUse must skip trace commit for ephemeral workspaces');
  } finally {
    ram.close();
    knowledgeHub.close();
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    rmSafe(liveWs);
    rmSafe(liveWsOther);
    rmSafe(umbrellaWs);
    rmSafe(ephemWs);
    rmSafe(tmpCache);
  }
});

// ============================================================================
// 6. Query profiles, RRF boost caps, cold-AST safety, cpu-reranker cap & exports
// ============================================================================
test('6. Query profiles, fuseHybridCandidates RRF caps, cold-AST safety, cpu-reranker cap & backward-compatible exports', () => {
  // Backward compatibility of all 6 ram-search exports
  for (const name of [
    'toBucketKey40',
    'mergeHybridSourcesIntoMap',
    'fuseHybridCandidates',
    'searchWorkspace',
    'searchWorkspaceSemantic',
    'buildHybridGoldContextImpl',
  ]) {
    assert.equal(typeof ramSearchMod[name], 'function', `Missing export ${name}`);
  }
  assert.equal(ramSearchMod.toBucketKey40.length, 2);
  assert.equal(ramSearchMod.mergeHybridSourcesIntoMap.length, 1);
  assert.equal(ramSearchMod.fuseHybridCandidates.length, 1);
  assert.equal(ramSearchMod.searchWorkspace.length, 2);
  assert.equal(ramSearchMod.searchWorkspaceSemantic.length, 2);
  assert.equal(ramSearchMod.buildHybridGoldContextImpl.length, 2);

  // Deterministic query routing profiles (0 LLM, 0 VRAM)
  assert.equal(classifyQueryRoutingProfile('fuseHybridCandidates'), 'exact_symbol');
  assert.equal(classifyQueryRoutingProfile('core/ram/ram-search.mjs'), 'exact_symbol');
  assert.equal(classifyQueryRoutingProfile('TypeError: Cannot read properties of undefined at core/ram/ram-search.mjs:241'), 'error_trace');
  assert.equal(classifyQueryRoutingProfile('SQLITE_BUSY lock error'), 'error_trace');
  assert.equal(classifyQueryRoutingProfile('how does the hybrid RRF ranking architecture pipeline work'), 'conceptual_arch');
  assert.equal(classifyQueryRoutingProfile('как устроена архитектура ранжирования и пайплайн кэша'), 'conceptual_arch');
  assert.equal(classifyQueryRoutingProfile('cache ttl'), 'balanced');
  assert.equal(classifyQueryRoutingProfile(''), 'balanced');

  const tmpWs = makeTempDir('amr-trace-rrf-');
  const tmpDbDir = makeTempDir('amr-trace-rrf-db-');
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDbDir, 'rrf.sqlite') });
  const ram = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, knowledgeHub: hub, sqliteKnowledgeEnabled: true });

  try {
    // Defect 1 [CRITICAL]: Equal-length files with identical BM25F score so fileA.mjs beats fileB.mjs BEFORE traces!
    fs.writeFileSync(path.join(tmpWs, 'fileA.mjs'), 'export function processPipelineOne() { return 1; }\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'fileB.mjs'), 'export function processPipelineTwo() { return 2; }\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'bridge.mjs'), 'export function helperBridge() { return 3; }\n', 'utf8');

    ram.warmWorkspace(tmpWs, { startWatcher: false });
    const ws = ram.getOrCreateWorkspace(tmpWs);

    // Cold AST check: searchWorkspace MUST NOT trigger cold symbolGraph build
    assert.equal(ws.symbolGraph, null);
    const beforeTraceSearch = ram.search(tmpWs, 'processPipeline');
    assert.equal(beforeTraceSearch.ok, true);
    assert.equal(ws.symbolGraph, null, 'searchWorkspace must NEVER build cold symbolGraph');
    assert.equal(
      beforeTraceSearch.results[0]?.file,
      'fileA.mjs',
      'Baseline BEFORE trace recording MUST rank fileA.mjs #1 ahead of equal-length fileB.mjs'
    );

    // Record (fileA.mjs -> fileB.mjs) when BOTH fileA.mjs & fileB.mjs are top-5 candidates
    hub.recordInteractionTrace({
      workspaceRoot: tmpWs,
      openedFiles: ['fileA.mjs'],
      editedFile: 'fileB.mjs',
      weightDelta: 3.0,
      nowMs: Date.now(),
      allowEphemeral: true,
    });

    // Verify excludeAnchors default (true) vs excludeAnchors: false
    const exclTrue = hub.queryInteractionTraceBoosts({
      workspaceRoot: tmpWs,
      anchorFiles: ['fileA.mjs', 'fileB.mjs'],
      excludeAnchors: true,
    });
    assert.equal(exclTrue.size, 0, 'excludeAnchors:true must exclude anchors for standalone callers');
    const exclFalse = hub.queryInteractionTraceBoosts({
      workspaceRoot: tmpWs,
      anchorFiles: ['fileA.mjs', 'fileB.mjs'],
      excludeAnchors: false,
    });
    assert.ok(
      (exclFalse.get('fileB.mjs') || 0) > (exclFalse.get('fileA.mjs') || 0),
      'excludeAnchors:false must boost edited target fileB.mjs stronger than reverse anchor fileA.mjs'
    );

    // Now ram.search MUST promote fileB.mjs to #1 strictly AFTER trace recording (no self-suppression!)
    const afterTraceSearch = ram.search(tmpWs, 'processPipeline');
    assert.equal(afterTraceSearch.ok, true);
    assert.equal(
      afterTraceSearch.results[0]?.file,
      'fileB.mjs',
      'Fresh verified trace (fileA -> fileB) MUST promote fileB.mjs to #1 even when both are top-5 candidates'
    );

    // Hard caps AFTER profile scaling (even with extreme boost inputs = 99) + win32 case-insensitive lookup
    const extremeMap = new Map([[process.platform === 'win32' ? 'fileb.mjs' : 'fileB.mjs', 99]]);
    for (const profile of ['exact_symbol', 'error_trace', 'conceptual_arch', 'balanced']) {
      const fused = ramSearchMod.fuseHybridCandidates(ws, {
        query: 'processPipeline',
        queryProfile: profile,
        lexLists: [[
          { file: 'fileA.mjs', line: 1, startLine: 1, endLine: 1, score: 5, bm25fScore: 5 },
          { file: 'fileB.mjs', line: 1, startLine: 1, endLine: 1, score: 5, bm25fScore: 5 },
        ]],
        semList: [
          { relPath: 'fileA.mjs', startLine: 1, endLine: 1, similarity: 0.7 },
          { relPath: 'fileB.mjs', startLine: 1, endLine: 1, similarity: 0.7 },
        ],
        graphBoostByFile: extremeMap,
        coChangeBoostByFile: extremeMap,
        traceBoostByFile: extremeMap,
        useRerank: false,
        applyMmr: false,
      });
      const candB = fused.chosen.find((c) => c.relPath === 'fileB.mjs');
      assert.ok(candB, `Missing fileB.mjs for profile ${profile}`);
      assert.ok(candB.graphBoost > 0 && candB.graphBoost <= 0.012, `graphBoost ${candB.graphBoost} exceeded 0.012 on ${profile}`);
      assert.ok(candB.coChangeBoost > 0 && candB.coChangeBoost <= 0.009, `coChangeBoost ${candB.coChangeBoost} exceeded 0.009 on ${profile}`);
      assert.ok(candB.traceBoost > 0 && candB.traceBoost <= 0.014, `traceBoost ${candB.traceBoost} exceeded 0.014 on ${profile}`);
    }

    // Profile scaling difference: conceptual_arch boosts sem + PPR stronger than exact_symbol
    const midBoost = new Map([['fileB.mjs', 0.5]]);
    const exactRes = ramSearchMod.fuseHybridCandidates(ws, {
      query: 'processPipeline',
      queryProfile: 'exact_symbol',
      lexLists: [[{ file: 'fileA.mjs', line: 1, startLine: 1, endLine: 1, score: 5, bm25fScore: 5 }]],
      semList: [{ relPath: 'fileB.mjs', startLine: 1, endLine: 1, similarity: 0.7 }],
      graphBoostByFile: midBoost,
      coChangeBoostByFile: midBoost,
      traceBoostByFile: midBoost,
      useRerank: false,
      applyMmr: false,
    });
    const archRes = ramSearchMod.fuseHybridCandidates(ws, {
      query: 'how does process pipeline architecture work',
      queryProfile: 'conceptual_arch',
      lexLists: [[{ file: 'fileA.mjs', line: 1, startLine: 1, endLine: 1, score: 5, bm25fScore: 5 }]],
      semList: [{ relPath: 'fileB.mjs', startLine: 1, endLine: 1, similarity: 0.7 }],
      graphBoostByFile: midBoost,
      coChangeBoostByFile: midBoost,
      traceBoostByFile: midBoost,
      useRerank: false,
      applyMmr: false,
    });
    const exactB = exactRes.chosen.find((c) => c.relPath === 'fileB.mjs');
    const archB = archRes.chosen.find((c) => c.relPath === 'fileB.mjs');
    assert.ok(archB.graphBoost > exactB.graphBoost, 'conceptual_arch must apply higher PPR multiplier than exact_symbol');
    assert.ok(archB.rrfScore > exactB.rrfScore, 'conceptual_arch must boost semantic RRF weight');
    assert.ok(archB.traceBoost > exactB.traceBoost, 'conceptual_arch must apply higher trace multiplier than exact_symbol');

    // cpu-reranker traceBoost strictly capped <= 0.08 and inactive when traceBoost <= 0
    const baseCand = {
      relPath: 'fileA.mjs',
      rrfScore: 0.02,
      bm25fScore: 5,
      similarity: 0.5,
      snippetText: 'export function processPipelineOne() { return 1; }',
      symbols: [],
      exportedSymbols: ['processPipelineOne'],
      reverseDepsCount: 0,
    };
    const rNone = rerankCandidates('processPipelineOne', [{ ...baseCand, traceBoost: 0 }], { skipTelemetry: true });
    const rNeg = rerankCandidates('processPipelineOne', [{ ...baseCand, traceBoost: -5 }], { skipTelemetry: true });
    const rMax = rerankCandidates('processPipelineOne', [{ ...baseCand, traceBoost: 99 }], { skipTelemetry: true });
    assert.equal(rNone.results[0].rerankScore, rNeg.results[0].rerankScore, 'Negative traceBoost must behave identically to 0');
    const delta = rMax.results[0].rerankScore - rNone.results[0].rerankScore;
    assert.ok(delta > 0, 'Positive traceBoost must increase rerankScore');
    assert.ok(delta <= 0.08 + 1e-6, `cpu-reranker traceSignal delta ${delta} exceeded 0.08 cap`);
  } finally {
    ram.close();
    hub.close();
    rmSafe(tmpWs);
    rmSafe(tmpDbDir);
  }
});
