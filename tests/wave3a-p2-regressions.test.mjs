import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { runCpuBatch, shutdownCpuPool } from '../core/cpu-worker-pool.mjs';
import { detectOsLocale, readActiveUiLanguage } from '../core/i18n.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import {
  diffRepoChronos,
  extractGoldContextSlices,
  findDeadExports,
  generateRepoMap,
  getCompactRankedRepoMap,
} from '../core/repo-mapper.mjs';
import {
  atomicWriteJsonSync,
  safeReadJsonSync,
  updateJsonAtomicSync,
  withFileLockSync,
} from '../core/safe-json.mjs';
import { checkCommandSecurity, checkFileSecurity } from '../core/security-guard.mjs';
import { estimateCodebaseScope, estimateTaskGradeAndThinkingBudget } from '../core/tool-pruner.mjs';
import { SqliteKnowledgeHub } from '../core/sqlite-knowledge-hub.mjs';
import { inspectSubagentTranscriptMeta, peekActiveModelFromTranscript } from '../core/model-profile.mjs';
import {
  cleanupDaemonFile,
  dispatchIpcRoute,
  getRegisteredWorkspacesSnapshotForTest,
  registerDaemonWorkspace,
  resetStdioClientWorkspaceForTest,
} from '../core/ram-memory-mcp.mjs';
import { handlePostToolUse, handlePreInvocation, handlePreToolUse, handleStop } from '../core/hook-runner.mjs';
import { extractTopFaultCodePin, maskTerminalOutput, maskTerminalOutputSmart } from '../core/obs-masker.mjs';
import {
  buildSymbolCallGraph,
  findShortestGraphPath,
  foldCodeWithKnapsack,
  queryAffectedBlastGraph,
} from '../core/cpu-ast-graph-compressor.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';
import { expandQueryBilingualStems, rerankCandidates } from '../core/cpu-reranker.mjs';

const cleanupFns = [async () => { await shutdownCpuPool().catch(() => {}); }];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// Subgroup 1: AUD-005..AUD-029
// =============================================================================

test('AUD-005 & AUD-006: syntaxCheckBatch guards null/TS/JSX & compressLogsBatch/skimAstBatch read SAB', async () => {
  const synRes = await runCpuBatch(
    'syntaxCheckBatch',
    [
      null,
      { file: 'bad.ts', code: 'export const x: number = 1;' },
      { file: 'comp.tsx', code: 'export const Comp = () => <div />;' },
      { file: 'bad-ts-in-js.mjs', code: 'import { a } from "./a.mjs"; const x: number = 1;' },
      { file: 'good.mjs', code: 'import { a } from "./a.mjs"; export const y = a + 1;' },
    ],
    { minItemsForWorkers: 999 }
  );
  assert.equal(synRes.length, 5);
  assert.equal(synRes[0].ok, false);
  assert.equal(synRes[1].ok, true);
  assert.equal(synRes[2].ok, null);
  assert.equal(synRes[2].needsSubprocessCheck, true);
  assert.equal(synRes[3].ok, false);
  assert.equal(synRes[4].ok, true);

  const enc = new TextEncoder();
  const logBytes = enc.encode('INFO start\n'.repeat(12) + 'ERROR boom\n');
  const sabLog = new SharedArrayBuffer(logBytes.byteLength);
  new Uint8Array(sabLog).set(logBytes);

  const drainRes = await runCpuBatch(
    'compressLogsBatch',
    [{ id: 'sab1', relPath: 'run.log', sab: sabLog, byteOffset: 0, byteLength: logBytes.byteLength }],
    { minItemsForWorkers: 999 }
  );
  assert.equal(drainRes[0].ok, true);
  assert.ok(String(drainRes[0].compressed || '').includes('ERROR boom') || drainRes[0].originalLines > 5);

  const codeBytes = enc.encode('function targetFn(x) {\n  if (x > 0) return x;\n  return 0;\n}\n');
  const sabCode = new SharedArrayBuffer(codeBytes.byteLength);
  new Uint8Array(sabCode).set(codeBytes);

  const skimRes = await runCpuBatch(
    'skimAstBatch',
    [{ relPath: 'target.js', sab: sabCode, byteOffset: 0, byteLength: codeBytes.byteLength, query: 'targetFn' }],
    { minItemsForWorkers: 999 }
  );
  assert.equal(skimRes[0].ok, true);
  assert.ok(String(skimRes[0].formatted || '').includes('targetFn'));
});

test('AUD-007 & AUD-009: i18n C.UTF-8 skip and Win32 case-insensitive default root matching', () => {
  assert.equal(detectOsLocale({ LC_ALL: 'C.UTF-8', LANG: 'ru_RU.UTF-8' }, []), 'ru');
  assert.equal(detectOsLocale({ LC_ALL: 'POSIX.UTF-8', LANG: 'en_US.UTF-8' }, []), 'en');

  const tmpDir = makeTempDir('amr-i18n-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const statePath = path.join(tmpDir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'ru' }), 'utf8');

  const prevTestState = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  try {
    const variedRoot = process.platform === 'win32' ? ROOT_DIR.toLowerCase() : ROOT_DIR;
    assert.equal(readActiveUiLanguage(variedRoot), 'ru');
  } finally {
    if (prevTestState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevTestState;
  }
});

test('AUD-011 & AUD-012: RamMemoryEngine warmWorkspaceAsync avoids ghost resurrection and upsertFile preserves cold partialLazyLoad', async () => {
  const wsDir = makeTempDir('amr-ram-p2-');
  cleanupFns.push(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  const aPath = path.join(wsDir, 'a.mjs');
  const bPath = path.join(wsDir, 'b.mjs');
  fs.writeFileSync(aPath, 'export function alpha() { return 1; }\n', 'utf8');
  fs.writeFileSync(bPath, 'export function beta() { return 2; }\n', 'utf8');

  const engine = new RamMemoryEngine({ defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => engine.evict('all'));

  // AUD-012: cold slice sets partialLazyLoad=true; subsequent upsertFile before full warm must not mark workspace warm
  const sliceRes = engine.slice(wsDir, 'a.mjs', { startLine: 1, endLine: 2 });
  assert.equal(sliceRes.ok, true);
  assert.equal(engine.hasWarmWorkspace(wsDir), false);
  engine.upsertFile(wsDir, bPath);
  assert.equal(engine.hasWarmWorkspace(wsDir), false);
  engine.ensureWarm(wsDir, { startWatcher: false });
  assert.equal(engine.hasWarmWorkspace(wsDir), true);

  // AUD-011: file deleted during warmWorkspaceAsync (while worker parses) must not be resurrected by stale preloadedBuf
  const wsDir2 = makeTempDir('amr-ram-ghost-');
  cleanupFns.push(() => fs.rmSync(wsDir2, { recursive: true, force: true }));
  const keepFile = path.join(wsDir2, 'keep.mjs');
  const ghostFile = path.join(wsDir2, 'ghost.mjs');
  fs.writeFileSync(keepFile, 'export const keep = 1;\n', 'utf8');
  fs.writeFileSync(ghostFile, 'export const ghost = 2;\n', 'utf8');
  for (let i = 0; i < 26; i++) {
    fs.writeFileSync(path.join(wsDir2, `f${i}.mjs`), `export function fn${i}() { return ${i}; }\n`, 'utf8');
  }

  const engine2 = new RamMemoryEngine({ defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => engine2.evict('all'));
  const ws2 = engine2.getOrCreateWorkspace(wsDir2);
  const origWriteBuf = ws2.arena.writeBuffer.bind(ws2.arena);
  let unlinkedDuringStage = false;
  ws2.arena.writeBuffer = function spyWriteBuffer(key, buf) {
    if (!unlinkedDuringStage && String(key).endsWith(':ghost.mjs')) {
      unlinkedDuringStage = true;
      try { fs.unlinkSync(ghostFile); } catch {}
    }
    return origWriteBuf(key, buf);
  };
  const warmRes = await engine2.warmWorkspaceAsync(wsDir2, { startWatcher: false });
  assert.equal(warmRes.ok, true);
  assert.equal(unlinkedDuringStage, true);
  assert.equal(engine2.resolveWorkspaceEntry(wsDir2, 'ghost.mjs'), null);
});

test('AUD-017 & AUD-019: repo-mapper live Chronos/DeadExports, shrunk slices, and maxChars cap', () => {
  const wsDir = makeTempDir('amr-rmap-p2-');
  cleanupFns.push(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  const modFile = path.join(wsDir, 'mod.mjs');
  fs.writeFileSync(modFile, 'export function liveOne() { return 1; }\nexport function unusedOne() { return 2; }\n', 'utf8');

  const d0 = diffRepoChronos(wsDir, { resetBaseline: true });
  assert.equal(d0.ok, true);
  fs.writeFileSync(
    modFile,
    'export function liveOne() { return 1; }\nexport function addedLive() { return 3; }\n',
    'utf8'
  );
  const d1 = diffRepoChronos(wsDir);
  assert.equal(d1.ok, true);
  assert.ok(d1.addedSymbols.some((s) => s.symbol === 'addedLive'));
  assert.ok(d1.removedSymbols.some((s) => s.symbol === 'unusedOne'));

  const dead = findDeadExports(wsDir);
  assert.equal(dead.ok, true);
  assert.ok(dead.deadExports.some((d) => d.symbol === 'addedLive'));

  // AUD-019: shrunk file must not emit empty/negative-line slice
  const bigLines = Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`).join('\n');
  fs.writeFileSync(modFile, `export function topFn() {\n  return 1;\n}\n${bigLines}\nexport function bottomFn() {\n  return 2;\n}\n`, 'utf8');
  const mapWarm = generateRepoMap(wsDir);
  assert.ok(mapWarm.filesIndex.length > 0);
  // Shrink file on disk after map was cached
  fs.writeFileSync(modFile, 'export function topFn() { return 1; }\n', 'utf8');
  const gold = extractGoldContextSlices(wsDir, [
    {
      file: 'mod.mjs',
      matchedSymbols: [{ name: 'bottomFn', signature: 'function bottomFn()', startLine: 35, endLine: 45 }],
    },
  ]);
  assert.equal(gold.slices.length, 0);

  // AUD-019: tight maxChars must cap even first section
  const capped1 = generateRepoMap(wsDir, { maxChars: 130 });
  assert.ok(capped1.markdown.length <= 135, `Expected <= 135 chars, got ${capped1.markdown.length}`);
  const capped2 = getCompactRankedRepoMap(wsDir, 130);
  assert.ok(capped2.markdown.length <= 135, `Expected <= 135 chars, got ${capped2.markdown.length}`);
});

test('AUD-021 & AUD-022: safe-json string JSON preservation & non-dir lock eviction backoff', () => {
  const tmpDir = makeTempDir('amr-sjson-p2-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const strFile = path.join(tmpDir, 'str.json');

  // AUD-022: self-heal with string default and updateJsonAtomicSync returning string must keep valid JSON
  fs.writeFileSync(strFile, '{corrupt', 'utf8');
  const healed = safeReadJsonSync(strFile, () => 'hello', { selfHeal: true, backupCorrupt: false });
  assert.equal(healed, 'hello');
  assert.equal(JSON.parse(fs.readFileSync(strFile, 'utf8')), 'hello');

  const updated = updateJsonAtomicSync(strFile, () => 'hello', () => 'world');
  assert.equal(updated, 'world');
  assert.equal(JSON.parse(fs.readFileSync(strFile, 'utf8')), 'world');

  // AUD-021: corrupt non-dir lock file is cleanly evicted without hang
  const targetFile = path.join(tmpDir, 'data.json');
  atomicWriteJsonSync(targetFile, { ok: true });
  fs.writeFileSync(`${targetFile}.lock`, 'corrupt-file-lock', 'utf8');
  const res = withFileLockSync(targetFile, () => 'acquired', { maxWaitMs: 500 });
  assert.equal(res, 'acquired');
});

test('AUD-028 & AUD-029: security-guard backtick-quote escape & .agentignore dir/case/ADS checks', () => {
  // AUD-028: backtick before closing quote followed by shell operator must NOT swallow chained dangerous command
  const chained = checkCommandSecurity('echo "hello`" && git reset --hard #"');
  assert.equal(chained.allow, false);
  const chainedRm = checkCommandSecurity('echo "hello`" && rm -rf / #"');
  assert.equal(chainedRm.allow, false);

  // AUD-029: .agentignore dir* vs dir*/ and NTFS ADS stripping
  const wsDir = makeTempDir('amr-sec-p2-');
  cleanupFns.push(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(wsDir, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.agentignore'), 'dir*/\nsecrets/\n', 'utf8');

  // dir*/ must NOT match a plain file named dir1
  const plainFile = checkFileSecurity({ filePath: path.join(wsDir, 'dir1'), workspaceRoot: wsDir, toolName: 'read_file' });
  assert.equal(plainFile.allow, true);

  // dir*/ MUST match file inside dir1/
  const insideDir = checkFileSecurity({ filePath: path.join(wsDir, 'dir1', 'a.txt'), workspaceRoot: wsDir, toolName: 'read_file' });
  assert.equal(insideDir.allow, false);

  // NTFS ADS suffix must not bypass .agentignore
  const adsBypass = checkFileSecurity({ filePath: path.join(wsDir, 'secrets', 'token.txt:$DATA'), workspaceRoot: wsDir, toolName: 'read_file' });
  assert.equal(adsBypass.allow, false);

  if (process.platform === 'win32') {
    const caseRes = checkFileSecurity({ filePath: path.join(wsDir, 'SECRETS', 'token.txt'), workspaceRoot: wsDir, toolName: 'read_file' });
    assert.equal(caseRes.allow, false);
  }
});

// =============================================================================
// Subgroup 2: AUD-037..AUD-062
// =============================================================================

test('AUD-037 & AUD-038: tool-pruner case-dedup on Win32 & Two-Phase Plan Gate honors isDeepAuditOrArch under XL threshold', () => {
  const fakeMapper = {
    rankRepoByPageRank: () => ({
      rankedFiles: [
        { file: 'core/Foo.mjs', seedHits: 2, directScore: 10, isUtilityHub: false, matchedSymbols: [] },
      ],
    }),
    getCachedRepoMap: () => ({
      filesIndex: [{ file: 'core/Foo.mjs', symbolsWithRanges: [{ name: 'a', startLine: 1, endLine: 30 }] }],
    }),
    findReverseImporters: () => ({ dependents: [] }),
  };
  const scope = estimateCodebaseScope('fix Foo logic', {
    wsPath: ROOT_DIR,
    repoMapper: fakeMapper,
    semanticFiles: [{ file: 'core/foo.mjs', score: 0.92 }],
  });
  if (process.platform === 'win32') {
    assert.equal(scope.matchedFiles.length, 1);
  } else {
    assert.ok(scope.matchedFiles.length >= 1);
  }

  const gateRes = estimateTaskGradeAndThinkingBudget(
    'запускай',
    { confirmBeforeRun: true, confirmThreshold: 'XL' },
    {
      prevAskQuestionCalled: false,
      prevModelSwitchPending: false,
      prevWasReadOnly: true,
      prevTurnGrade: 'M',
      prevTurnMatrix: { isDeepAuditOrArch: true, grade: 'M', tensorId: 'narrow_deep_clear' },
    }
  );
  assert.equal(gateRes.requiresTwoPhaseGate, true);
});

test('AUD-043, AUD-044 & AUD-045: SqliteKnowledgeHub instinct math/alias, cap pruning, and relative extraPeers', () => {
  const tmpDir = makeTempDir('amr-hub-p2-');
  let hub = null;
  let fbHub = null;
  let ram = null;
  cleanupFns.push(() => {
    try { ram?.evict?.('all'); } catch {}
    try { fbHub?.close?.(); } catch {}
    try { hub?.close?.(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  });
  const wsPrimary = path.join(tmpDir, 'primary');
  const wsPeer = path.join(tmpDir, 'peer-repo');
  fs.mkdirSync(wsPrimary, { recursive: true });
  fs.mkdirSync(wsPeer, { recursive: true });
  fs.writeFileSync(path.join(wsPeer, 'auth.mjs'), 'export function verifyToken() { return true; }\n', 'utf8');

  hub = new SqliteKnowledgeHub({
    dbPath: path.join(tmpDir, 'hub.sqlite'),
    maxBucketsPerWs: 2,
    maxAstRowsPerWs: 50,
    maxInstinctsPerWs: 10,
  });

  // AUD-043: confidenceDelta alias + finiteNum guards
  const nowBase = Date.now();
  const r1 = hub.recordInstinct({
    workspaceRoot: wsPrimary,
    pattern: 'Always validate token signature first',
    initialConfidence: Number.NaN,
    confidenceDelta: 0.25,
    nowMs: nowBase,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.confidence, 0.35);
  const r2 = hub.recordInstinct({
    workspaceRoot: wsPrimary,
    pattern: 'Always validate token signature first',
    confidenceDelta: 0.25,
    nowMs: nowBase + 1000,
  });
  assert.equal(r2.confidence, 0.6);
  const listBad = hub.listInstincts({ workspaceRoot: wsPrimary, minConfidence: Number.NaN, nowMs: Number.NaN });
  assert.equal(listBad.ok, true);
  assert.equal(listBad.items.length, 1);

  // AUD-044: promoted instincts (>= maxInstinctsPerWs) must not evict newly added unpromoted instincts
  hub.markInstinctPromoted({ id: r2.id, skillSlug: 'token-skill', workspaceRoot: wsPrimary });
  for (let pi = 0; pi < 10; pi++) {
    const pRec = hub.recordInstinct({ workspaceRoot: wsPrimary, pattern: `Promoted invariant rule #${pi} check`, nowMs: nowBase + 2000 + pi });
    hub.markInstinctPromoted({ id: pRec.id, skillSlug: `skill-${pi}`, workspaceRoot: wsPrimary });
  }
  const unp = hub.recordInstinct({ workspaceRoot: wsPrimary, pattern: 'Fresh unpromoted instinct stays alive', nowMs: nowBase + 3000 });
  assert.equal(unp.ok, true);
  assert.ok(hub.getInstinctById(unp.id, wsPrimary), 'New unpromoted instinct must not be immediately pruned');

  // AUD-044: saveAstMetaBatch returns saved <= maxAstRowsPerWs and prunes older rows
  const astRows = Array.from({ length: 55 }, (_, i) => ({
    relPath: `f${i}.mjs`,
    sha1: String(i).padStart(40, '0'),
    symbolsWithRanges: [],
  }));
  const astRes = hub.saveAstMetaBatch(wsPrimary, astRows);
  assert.equal(astRes.ok, true);
  assert.equal(astRes.saved, 50);
  assert.equal(hub.loadAstMetaMap(wsPrimary).size, 50);

  // Fallback bucket pruning
  fbHub = new SqliteKnowledgeHub({
    dbPath: path.join(tmpDir, 'fb.sqlite'),
    forceFallback: true,
    maxBucketsPerWs: 2,
    maxAstRowsPerWs: 2,
    maxInstinctsPerWs: 2,
  });
  fbHub.saveRepairKvBuckets(wsPrimary, new Map([['k1', ['v1']], ['k2', ['v2']], ['k3', ['v3']]]));
  assert.equal(fbHub.loadRepairKvBuckets(wsPrimary).size, 2);

  // AUD-045: relative extraPeers resolved from primaryWs (not process.cwd())
  ram = new RamMemoryEngine({ defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  const fed = hub.searchFederatedPeers(wsPrimary, 'verifyToken', ram, { extraPeers: ['../peer-repo'] });
  assert.equal(fed.ok, true);
  assert.equal(fed.peerCount, 1);
  assert.ok(fed.results.some((r) => r.file === 'auth.mjs'));
});

test('AUD-048, AUD-049 & AUD-050: model-profile PLANNER_RESPONSE fallback, truncated step 1 subagent, and short readSync', () => {
  const tmpDir = makeTempDir('amr-mprof-p2-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // AUD-048: transcript with PLANNER_RESPONSE only (no USER_SETTINGS_CHANGE)
  const trPlanner = path.join(tmpDir, 'planner.jsonl');
  fs.writeFileSync(
    trPlanner,
    JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high' }) + '\n',
    'utf8'
  );
  const prof = peekActiveModelFromTranscript(trPlanner, 'conv-planner-only');
  assert.equal(prof.isNeon, true);

  // AUD-049: >64KB step 0 + step 1 where step 0 is SYSTEM_SDK and step 1 is truncated at 64KB
  const trSub = path.join(tmpDir, 'subagent-big.jsonl');
  const bigStep0 = JSON.stringify({ source: 'SYSTEM_SDK', content: 'x'.repeat(60000) });
  const bigStep1 = JSON.stringify({
    type: 'USER_INPUT',
    content: '[Message] sender="parent-conv-123" body="' + 'y'.repeat(10000) + '"',
  });
  fs.writeFileSync(trSub, `${bigStep0}\n${bigStep1}\n`, 'utf8');
  const subMeta = inspectSubagentTranscriptMeta(trSub);
  assert.equal(subMeta.isSubagent, true);
  assert.equal(subMeta.parentConversationId, 'parent-conv-123');

  // AUD-050: multi-chunk (>131KB) reverse scan handles carryBuf cleanly without Buffer.allocUnsafe garbage
  const trBig = path.join(tmpDir, 'big-tail.jsonl');
  const settingLine = JSON.stringify({
    type: 'USER_INPUT',
    content: '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Carbon (High).\n</USER_SETTINGS_CHANGE>',
  });
  const filler = JSON.stringify({ type: 'PLANNER_RESPONSE', text: 'z'.repeat(4000) });
  const fillerBlock = Array.from({ length: 40 }, () => filler).join('\n');
  fs.writeFileSync(trBig, `${settingLine}\n${fillerBlock}\n`, 'utf8');
  const bigProf = peekActiveModelFromTranscript(trBig, 'conv-big-tail');
  assert.equal(bigProf.isCarbon, true);
});

test('AUD-051, AUD-055 & AUD-056: ram-memory-mcp makeActive:false eviction, TUNNEL_CACHE_DIR, and injected engine/hub', async () => {
  const tmpDir = makeTempDir('amr-mcp-p2-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const customCache = path.join(tmpDir, 'custom-cache');
  process.env.TUNNEL_CACHE_DIR = customCache;
  try {
    // AUD-055: cleanupDaemonFile default path resolves TUNNEL_CACHE_DIR dynamically
    fs.mkdirSync(customCache, { recursive: true });
    const daemonJson = path.join(customCache, 'ram-daemon.json');
    fs.writeFileSync(daemonJson, JSON.stringify({ instances: { [String(process.pid)]: { pid: process.pid } } }), 'utf8');
    cleanupDaemonFile();
    assert.equal(fs.existsSync(daemonJson), false);

    // AUD-051: registering >32 workspaces with makeActive:false must not self-evict the new workspace
    const wsDirs = [];
    for (let i = 0; i < 33; i++) {
      const d = path.join(tmpDir, `ws-${i}`);
      fs.mkdirSync(d, { recursive: true });
      wsDirs.push(d);
    }
    for (let i = 0; i < 32; i++) registerDaemonWorkspace(wsDirs[i], { makeActive: true, allowEphemeralTest: true });
    registerDaemonWorkspace(wsDirs[32], { makeActive: false, allowEphemeralTest: true });
    const snap = getRegisteredWorkspacesSnapshotForTest();
    assert.ok(snap.workspaces.length <= 32, `Expected registered workspaces <= 32, got ${snap.workspaces.length}`);
    assert.equal(
      snap.workspaces.includes(path.resolve(wsDirs[32])),
      true,
      'wsDirs[32] registered with makeActive:false must not be self-evicted'
    );
    assert.equal(
      snap.workspaces[snap.workspaces.length - 1],
      path.resolve(wsDirs[31]),
      'Active LRU tail must remain wsDirs[31]'
    );

    // AUD-056: dispatchIpcRoute uses injected opts.engine & opts.knowledgeHub
    let warmedCustom = false;
    let savedHubWs = '';
    const customEngine = {
      getOrCreateWorkspace: () => ({ files: new Map(), partialLazyLoad: false }),
      warmWorkspaceAsync: async () => { warmedCustom = true; return { ok: true }; },
    };
    const customHub = {
      saveRepairKvBuckets: (ws) => { savedHubWs = ws; return { ok: true }; },
    };
    await dispatchIpcRoute('POST', '/hook/session-start', { wsPath: wsDirs[0] }, {
      engine: customEngine,
      knowledgeHub: customHub,
      settings: { enabled: true, autoWarm: true },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(warmedCustom, true);

    await dispatchIpcRoute('POST', '/hook/compaction-archive', {
      convoId: 'c1',
      wsPath: wsDirs[0],
      rawText: 'Fixed TypeError in core/foo.mjs:10',
    }, {
      engine: {},
      knowledgeHub: customHub,
      settings: { enabled: true, ramSotaEngines: true, sqliteKnowledgeEnabled: true },
    });
    assert.equal(savedHubWs, wsDirs[0]);
  } finally {
    resetStdioClientWorkspaceForTest('');
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
});

test('AUD-060, AUD-061 & AUD-062: hook-runner modelSwitchPending exit_plan_mode, write_file stub persistence, and taskProgress cid sync', async () => {
  const tmpDir = makeTempDir('amr-hook-p2-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const wsDir = path.join(tmpDir, 'proj');
  fs.mkdirSync(wsDir, { recursive: true });

  const { resolveTunnelCacheDir } = await import('../core/cache-dir.mjs');
  const { resolveSwarmIsolationKey } = await import('../core/swarm-controller.mjs');
  const cacheDir = resolveTunnelCacheDir(ROOT_DIR);
  const cid = 'convo-wave3a-hook-test';
  const isoKey = resolveSwarmIsolationKey({ conversationId: cid, workspaceRoot: wsDir });

  // AUD-060: exit_plan_mode with modelSwitchPending must emit Model-Switch Gate Guard, not ask_question prompt
  const turnFile = path.join(cacheDir, 'pre-invocation-turn.json');
  updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (cur) => ({
    turns: {
      ...(cur?.turns || {}),
      [isoKey]: {
        ts: Date.now(),
        grade: 'L',
        wasReadOnly: false,
        askQuestionCalled: false,
        planHandedOff: false,
        preTaskGateRequired: true,
        modelSwitchPending: true,
        selectorRecommended: 'Orchestrator (Carbon · Высокий)',
      },
    },
  }));
  const exitGuard = await handlePreToolUse(
    {
      toolCall: { name: 'exit_plan_mode', arguments: { plan: 'test plan' } },
      conversationId: cid,
      workspaceRoot: wsDir,
    },
    { confirmBeforeRun: true, uiLanguage: 'ru' }
  );
  assert.equal(exitGuard.decision, 'deny');
  assert.match(exitGuard.reason, /Model-Switch Gate Guard/);

  // AUD-061: write_file must NOT clear existing session stubs if stub still remains in written file
  const stubFile = path.join(wsDir, 'stubbed.mjs');
  const withStub = 'export function demo() {\n  // TODO: implement later\n  return 1;\n}\n';
  fs.writeFileSync(stubFile, withStub, 'utf8');
  const { recordSessionFileStubs, getSessionStubSummary } = await import('../core/completion-gates.mjs');
  recordSessionFileStubs({
    conversationId: isoKey,
    workspaceRoot: wsDir,
    filePath: stubFile,
    issues: [{ line: 2, kind: 'todo_stub', excerpt: '// TODO: implement later' }],
  });
  await handlePostToolUse(
    {
      toolCall: { name: 'write_file', arguments: { TargetFile: stubFile, CodeContent: withStub } },
      conversationId: cid,
      workspaceRoot: wsDir,
    },
    { completionGates: true, ramCacheEnabled: false }
  );
  const snapAfterStub = getSessionStubSummary({ conversationId: isoKey });
  assert.equal(snapAfterStub.files.length, 1);

  // AUD-062: PreInvocation & Stop pass raw conversationId to taskProgress matching PreToolUse/PostToolUse
  const tpCid = 'user.convo/special:id#' + 'x'.repeat(50);
  await handlePreInvocation(
    { prompt: 'fix bug in core/i18n.mjs', conversationId: tpCid, workspaceRoot: wsDir },
    { ramCacheEnabled: false, thinkingLimiter: false, gpuEnabled: false }
  );
  await handleStop(
    { conversationId: tpCid, workspaceRoot: wsDir, terminationReason: 'COMPLETED' },
    { ramCacheEnabled: false, sessionHandoff: false }
  );
  const tpFile = path.join(cacheDir, 'task-progress.json');
  const tpData = safeReadJsonSync(tpFile, () => ({ chats: {} }), { selfHeal: false });
  const convMap = tpData?.chats || {};
  const keys = Object.keys(convMap);
  assert.ok(keys.includes(tpCid), `Expected raw conversationId key in task-progress, got: ${keys.join(', ')}`);
});

// =============================================================================
// Subgroup 3: AUD-070..AUD-094
// =============================================================================

test('AUD-070..AUD-074: obs-masker fault pin >40L, negative maxErrorLines, CLI BOM/state/numeric arg', async () => {
  const wsDir = makeTempDir('amr-obs-p2-');
  cleanupFns.push(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  const srcFile = path.join(wsDir, 'app.mjs');
  fs.writeFileSync(srcFile, 'const ok = 1;\nthrow new Error("deep failure");\nconst tail = 3;\n', 'utf8');

  // AUD-070: fault frame at line 55 (past 40L head, before tail) is still pinned
  const headNoise = Array.from({ length: 50 }, (_, i) => `log line ${i}`).join('\n');
  const tailNoise = Array.from({ length: 70 }, (_, i) => `after line ${i}`).join('\n');
  const bigErrLog = `${headNoise}\nError: boom\n    at main (${srcFile}:2:1)\n${tailNoise}`;
  const pin = extractTopFaultCodePin(bigErrLog, wsDir);
  assert.match(pin, /deep failure/);

  // AUD-072: negative maxErrorLines falls back to 25 instead of dropping all error lines
  const maskedNeg = maskTerminalOutput(bigErrLog, 1, { maxErrorLines: -5, workspaceRoot: wsDir });
  assert.match(maskedNeg.masked, /deep failure|Error: boom/);

  // AUD-073 & AUD-074: CLI honors TUNNEL_TEST_STATE_PATH with UTF-8 BOM and handles single numeric arg without stdin hang
  const statePath = path.join(wsDir, 'state-bom.json');
  fs.writeFileSync(statePath, '\uFEFF' + JSON.stringify({ obsMasking: false }), 'utf8');
  const cliOut = execFileSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'obs-masker.mjs'), '--no-gpu', '404'],
    {
      cwd: wsDir,
      env: { ...process.env, TUNNEL_TEST_STATE_PATH: statePath },
      encoding: 'utf8',
      input: '',
      timeout: 5000,
    }
  ).trim();
  assert.equal(cliOut, '404');

  // AUD-071: maskTerminalOutputSmart preserves Fault Pin / tail when base.masked > 650 chars (via local node:http Ollama mock)
  const prevTestState = process.env.TUNNEL_TEST_STATE_PATH;
  const gpuStatePath = path.join(wsDir, 'gpu-on.json');
  const mockOllama = http.createServer((req, res) => {
    const u = req.url || '';
    if (u.startsWith('/api/tags')) {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b' }] }));
      return;
    }
    if (u.startsWith('/api/ps')) {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size_vram: 4e9 }] }));
      return;
    }
    if (u.startsWith('/api/generate') || u.startsWith('/api/chat')) {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ response: 'Distilled summary', message: { content: 'Distilled summary' }, eval_count: 10 }));
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end('{}');
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaPort = mockOllama.address().port;
  fs.writeFileSync(
    gpuStatePath,
    JSON.stringify({
      gpuEnabled: true,
      gpuAutoDistillLogs: true,
      gpuAutoStart: false,
      gpuEndpoint: `http://127.0.0.1:${ollamaPort}`,
      gpuChatModel: 'qwen3.5:9b',
      gpuMaxVramMb: 16384,
      obsMasking: true,
    }),
    'utf8'
  );
  process.env.TUNNEL_TEST_STATE_PATH = gpuStatePath;
  try {
    const hugeErr = Array.from({ length: 45 }, (_, i) => `ERR_LINE_${i}: ${'x'.repeat(30)}`).join('\n') + `\n    at main (${srcFile}:2:1)\n`;
    const smartRes = await maskTerminalOutputSmart(hugeErr, 1, {
      workspaceRoot: wsDir,
      minFreeVramMb: 0,
      maxErrorLines: 45,
    });
    assert.equal(smartRes.gpuDistilled, true, 'Expected live local HTTP Ollama mock to perform GPU distillation');
    assert.match(smartRes.masked, /Verbatim Fault\/Tail/i);
    assert.match(smartRes.masked, /deep failure/);
  } finally {
    await new Promise((r) => { mockOllama.close(r); mockOllama.closeAllConnections?.(); });
    if (prevTestState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevTestState;
  }
});

test('AUD-082..AUD-085: cpu-ast-graph-compressor skips stdlib bridges, keeps class closing braces, multi-line imports, and forwardDeps', () => {
  // AUD-082 & AUD-085: stdlib readFileSync must not bridge A -> B; >220-char multi-line import gets EXTRACTED
  const files = new Map([
    [
      'core/a.mjs',
      `import {\n  veryLongHelperIdentifierOne,\n  veryLongHelperIdentifierTwo,\n  veryLongHelperIdentifierThree,\n  veryLongHelperIdentifierFour,\n  veryLongHelperIdentifierFive,\n  veryLongHelperIdentifierSix,\n  veryLongHelperIdentifierSeven,\n  sharedTarget\n} from './c.mjs';\nexport function fnA() {\n  readFileSync('x');\n  return sharedTarget();\n}\n`,
    ],
    [
      'core/b.mjs',
      `export function fnB() {\n  readFileSync('y');\n  return 2;\n}\n`,
    ],
    [
      'core/c.mjs',
      `export function sharedTarget() { return 42; }\n`,
    ],
  ]);
  const symGraph = buildSymbolCallGraph(files);
  const stdlibBridge = findShortestGraphPath(symGraph, 'fnA', 'fnB', { maxDepth: 4 });
  assert.equal(stdlibBridge.found, false);

  const aEdges = Array.from(symGraph.calleesOf.get('fnA')?.values() || []);
  const sharedEdge = aEdges.find((e) => e.name === 'sharedTarget');
  assert.ok(sharedEdge);
  assert.equal(sharedEdge.confidence, 'EXTRACTED');

  // AUD-083: folding class methods + trailing function must not swallow closing brace `}` of the class
  const classCode = [
    'export class BigBox {',
    ...Array.from({ length: 12 }, (_, i) => `  method${i}() {\n    const a${i} = ${i};\n    return a${i};\n  }`),
    '}',
    'export function focusTarget() {',
    '  return 999;',
    '}',
    ...Array.from({ length: 10 }, (_, i) => `export function trailing${i}() {\n  return ${i};\n}`),
  ].join('\n');
  const folded = foldCodeWithKnapsack(classCode, { query: 'focusTarget', maxChars: 650, ext: '.mjs' });
  const withoutComments = folded.formatted
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const opens = (withoutComments.match(/\{/g) || []).length;
  const closes = (withoutComments.match(/\}/g) || []).length;
  assert.equal(opens, closes, `Brace imbalance in foldedCode: {=${opens} vs }=${closes}`);

  // AUD-084: multi-line import/export-from, ignoring .md docs, and honoring forwardDeps
  const blastFiles = new Map([
    ['core/base.mjs', 'export const x = 1;\nexport const y = 2;\n'],
    ['core/consumer.mjs', 'import {\n  x,\n  y\n} from "./base.mjs";\nexport { x } from "./base.mjs";\n'],
    ['docs/guide.md', '```js\nimport { x } from "../core/base.mjs";\n```\n'],
    ['core/fwd-only.mjs', '// linked only via forwardDeps\n'],
  ]);
  const blastRes = queryAffectedBlastGraph(blastFiles, 'core/base.mjs', {
    forwardDeps: new Map([['core/fwd-only.mjs', new Set(['core/base.mjs'])]]),
  });
  const hitFiles = blastRes.affected.map((h) => h.file);
  assert.ok(hitFiles.includes('core/consumer.mjs'));
  assert.ok(hitFiles.includes('core/fwd-only.mjs'));
  assert.equal(hitFiles.includes('docs/guide.md'), false);
});

test('AUD-088..AUD-090: cpu-reranker NaN clamping, word boundaries on RU_EN_CONCEPTS, and token+stem group dedup', () => {
  // AUD-089: 'params', 'trigram', 'программа', 'система' must not falsely trigger ram/theme synonyms
  const q1 = expandQueryBilingualStems('params trigram программа система');
  assert.equal(q1.synonymTerms.includes('cache'), false);
  assert.equal(q1.synonymTerms.includes('panel'), false);

  // AUD-090: single token + its own stem share one concept group ID (not 2 distinct concepts with minSpan=0)
  const q2 = expandQueryBilingualStems('caching');
  const uniqueGroups = new Set(q2.conceptGroupIds);
  assert.equal(uniqueGroups.size <= 1 || q2.conceptGroupIds[0] === q2.conceptGroupIds[1], true);

  // AUD-088: NaN / negative reverseDepsCount must never produce NaN rerankScore or corrupt sort
  const ranked = rerankCandidates(
    'caching',
    [
      { relPath: 'a.mjs', rrfScore: Number.NaN, bm25fScore: -5, similarity: Number.NaN, reverseDepsCount: -2, snippetText: 'const a = 1;' },
      { relPath: 'b.mjs', rrfScore: 0.5, bm25fScore: 1.2, similarity: 0.8, reverseDepsCount: 3, snippetText: 'function caching() { return 1; }' },
    ],
    { skipTelemetry: true }
  );
  assert.equal(ranked.ok, true);
  assert.equal(Number.isFinite(ranked.results[0].rerankScore), true);
  assert.equal(Number.isFinite(ranked.results[1].rerankScore), true);
  assert.equal(ranked.results[0].relPath, 'b.mjs');
});

test('AUD-091..AUD-094: panel-ui-builder rejects </script>, </style>, inline onload=, incomplete ui-src, and allows JS el.onclick', () => {
  const makeUiSandbox = ({ html, css, js }) => {
    const dir = makeTempDir('amr-uibld-');
    cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const src = path.join(dir, 'sidecars', 'panel', 'ui-src');
    fs.mkdirSync(path.join(src, 'js'), { recursive: true });
    if (html !== null) fs.writeFileSync(path.join(src, 'head-body.html'), html, 'utf8');
    if (css !== null) fs.writeFileSync(path.join(src, 'styles.css'), css, 'utf8');
    if (js !== null) fs.writeFileSync(path.join(src, 'js', '00-main.js'), js, 'utf8');
    return dir;
  };

  // Valid JS with `el.onclick = ...` (AUD-093 false positive fix) compiles cleanly & atomically
  const okDir = makeUiSandbox({
    html: '<!doctype html><html><head><style>/*__PANEL_STYLES__*/</style></head><body><button id="b">Hi</button><script>/*__PANEL_SCRIPT__*/</script></body></html>',
    css: 'body { color: #111; }',
    js: 'document.getElementById("b").onclick = function () { return 1; };',
  });
  const okRes = buildPanelUi({ repoRoot: okDir });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.skipped, false);

  // AUD-092: </script> inside JS string rejected
  const badScriptDir = makeUiSandbox({
    html: '<html><head><style>/*__PANEL_STYLES__*/</style></head><body><script>/*__PANEL_SCRIPT__*/</script></body></html>',
    css: 'body{}',
    js: 'const s = "</script><script>alert(1)";',
  });
  assert.throws(() => buildPanelUi({ repoRoot: badScriptDir }), /<\/script>/i);

  // AUD-092: </style> inside CSS rejected
  const badCssDir = makeUiSandbox({
    html: '<html><head><style>/*__PANEL_STYLES__*/</style></head><body><script>/*__PANEL_SCRIPT__*/</script></body></html>',
    css: 'body{} </style><script>alert(1)</script>',
    js: 'const x = 1;',
  });
  assert.throws(() => buildPanelUi({ repoRoot: badCssDir }), /<\/style>/i);

  // AUD-093: inline onload= in HTML rejected
  const badHtmlDir = makeUiSandbox({
    html: '<html><head><style>/*__PANEL_STYLES__*/</style></head><body onload="evil()"><script>/*__PANEL_SCRIPT__*/</script></body></html>',
    css: 'body{}',
    js: 'const x = 1;',
  });
  assert.throws(() => buildPanelUi({ repoRoot: badHtmlDir }), /CSP guard/i);

  // AUD-094: incomplete ui-src (missing styles.css) throws instead of silent skip
  const partialDir = makeUiSandbox({
    html: '<html><head><style>/*__PANEL_STYLES__*/</style></head><body><script>/*__PANEL_SCRIPT__*/</script></body></html>',
    css: null,
    js: 'const x = 1;',
  });
  assert.throws(() => buildPanelUi({ repoRoot: partialDir }), /Incomplete ui-src/i);
});


