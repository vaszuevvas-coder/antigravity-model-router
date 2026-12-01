import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  handlePostInvocation,
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleStop,
  queryRamDaemon,
  recordTurnCriticalCheck,
  resolveTestPitfallsFromCommand,
} from '../core/hook-runner.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { dispatchIpcRoute } from '../core/ram-memory-mcp.mjs';
import { EpisodicRepairIndex } from '../core/ram-sota-arena.mjs';
import { resolveSwarmIsolationKey } from '../core/swarm-controller.mjs';
import { getEditedFilesForConversation } from '../core/execution-tracker.mjs';
import { getSessionStubSummary, recordSessionFileStubs } from '../core/completion-gates.mjs';
import { getCircuitState } from '../core/circuit-breaker.mjs';
import { listPitfalls, recordPitfall } from '../core/pitfall-ledger.mjs';
import { getSessionHandoff } from '../core/session-handoff.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const SUITE_CACHE_DIR = makeTempDir('amr-wave3a-cache-');
const prevSuiteCacheDir = process.env.TUNNEL_CACHE_DIR;
process.env.TUNNEL_CACHE_DIR = SUITE_CACHE_DIR;

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      if (prevSuiteCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
      else process.env.TUNNEL_CACHE_DIR = prevSuiteCacheDir;
    },
  ],
});

function writeRamDaemonRegistry(cacheDir, instancesObj, primaryKey = null) {
  const keys = Object.keys(instancesObj);
  const first = primaryKey && instancesObj[primaryKey] ? instancesObj[primaryKey] : instancesObj[keys[0]];
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, 'ram-daemon.json'),
    JSON.stringify({
      pid: first?.pid ?? process.pid,
      port: first?.port ?? 0,
      token: first?.token ?? '',
      workspaces: first?.workspaces || [],
      startedAt: first?.startedAt || new Date().toISOString(),
      instances: instancesObj,
    }),
    'utf8'
  );
}

function startJsonServer(handler) {
  return new Promise((resolveSrv) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = body ? JSON.parse(body) : {}; } catch {}
        handler(req, res, parsed);
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      resolveSrv({ server: srv, port: srv.address().port });
    });
  });
}

function closeServer(srv) {
  return new Promise((resolveClose) => {
    try { srv.closeAllConnections?.(); } catch {}
    srv.close(() => resolveClose());
  });
}

test('1. AUD-059 + SEAM-001: step 2+ PreInvocation CLI subprocess loads sessionHandoff and persists anchoredLedger & handoffGoal on compaction', () => {
  const wsDir = makeTempDir('amr-w3a-aud059-ws-');
  const isoCache = makeTempDir('amr-w3a-aud059-cache-');
  const statePath = path.join(isoCache, 'router-state.json');
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      uiLanguage: 'en',
      sessionHandoff: true,
      historyCompaction: true,
      compactionTokenThreshold: 1000,
      ramCacheEnabled: false,
      gpuEnabled: false,
      quotaPacerEnabled: false,
    }),
    'utf8'
  );

  const convoId = 'conv-aud059-step2';
  const isoKey = resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir });
  const userPrompt = 'Implement step 2 compaction ledger persistence cleanly';
  const turnHash = createHash('sha1').update(`${isoKey}::${userPrompt}`).digest('hex').slice(0, 16);

  // Pre-seed step-1 turn snapshot so the fresh CLI process takes the !isFirstStepOfTurn branch
  fs.writeFileSync(
    path.join(isoCache, 'pre-invocation-turn.json'),
    JSON.stringify({
      turns: {
        [isoKey]: {
          hash: turnHash,
          turnId: 'turn-aud059-1',
          ts: Date.now(),
          pendingPhaseTransition: 'explore_to_edit',
        },
      },
    }),
    'utf8'
  );

  const transcriptPath = path.join(isoCache, 'transcript.jsonl');
  const steps = [
    {
      type: 'USER_INPUT',
      content: 'Never break Frozen Prefix invariant. Rejected separate Redis broker. Still need to update hook-runner tests.',
      input_tokens: 60000,
      cache_read_tokens: 40000,
    },
    {
      type: 'PLANNER_RESPONSE',
      content: 'Reviewed core/hook-runner.mjs and core/session-handoff.mjs. Decision: keep lazy loader deterministic.',
      input_tokens: 80000,
      cache_read_tokens: 60000,
    },
    {
      type: 'TOOL_CALL',
      content: 'read_file core/hook-runner.mjs',
      input_tokens: 110000,
      cache_read_tokens: 70000,
    },
    {
      type: 'PLANNER_RESPONSE',
      content: 'Constraint: keep session-handoff loaded on step 2+. Open: run all Wave 3A tests.',
      input_tokens: 130000,
      cache_read_tokens: 80000,
    },
  ];
  fs.writeFileSync(transcriptPath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

  const proc = spawnSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'hook-runner.mjs'), 'PreInvocation'],
    {
      cwd: ROOT_DIR,
      input: JSON.stringify({
        conversationId: convoId,
        workspacePaths: [wsDir],
        transcriptPath,
        lastUserInput: userPrompt,
      }),
      encoding: 'utf8',
      env: {
        ...process.env,
        TUNNEL_CACHE_DIR: isoCache,
        TUNNEL_TEST_STATE_PATH: statePath,
      },
      timeout: 15000,
    }
  );
  assert.equal(proc.status, 0, `PreInvocation CLI failed: ${proc.stderr}`);

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = isoCache;
  try {
    const handoff = getSessionHandoff(wsDir, { createDir: false });
    assert.ok(handoff, 'session-handoff must be created on step 2+ compaction');
    assert.ok(
      Array.isArray(handoff.recentGoals) && handoff.recentGoals.some((g) => g.includes('compaction ledger persistence')),
      `Expected handoffGoal to be persisted on step 2+, got: ${JSON.stringify(handoff.recentGoals)}`
    );
    const ledger = handoff.anchoredLedger || {};
    const totalAnchored =
      (ledger.constraints?.length || 0) + (ledger.rejected?.length || 0) + (ledger.openItems?.length || 0);
    assert.ok(
      totalAnchored > 0,
      `Expected anchoredLedger items to be persisted on step 2+, got: ${JSON.stringify(ledger)}`
    );
  } finally {
    process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('2. AUD-060 + SEAM-004: nested/federated effectiveFileWs !== wsPath keeps executionTracker, completionGates & circuitBreaker aligned with wsPath + Stop isolates default workspace', async () => {
  // Use umbrella dir without .git/package.json containing nested project sub-app/package.json
  const umbrellaWs = makeTempDir('amr-w3a-umbrella-');
  const nestedApp = path.join(umbrellaWs, 'sub-app');
  fs.mkdirSync(nestedApp, { recursive: true });
  fs.writeFileSync(path.join(nestedApp, 'package.json'), JSON.stringify({ name: 'nested-sub-app', type: 'module' }), 'utf8');
  const targetFile = path.join(nestedApp, 'feature.mjs');
  fs.writeFileSync(targetFile, 'export function run() {\n  // TODO: implement feature\n  return 1;\n}\n', 'utf8');

  const convoId = `conv-aud060-${Date.now()}`;
  const isoKey = resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: umbrellaWs });
  const baseState = {
    uiLanguage: 'en',
    ramCacheEnabled: false,
    gpuEnabled: false,
    completionGates: true,
    circuitBreaker: true,
    selfVerify: true,
    cascadeVerify: true,
    testImpactVerify: false,
    pitfallLedger: false,
    sessionHandoff: false,
    quotaPacerEnabled: false,
    confirmBeforeRun: false,
  };

  // 2a) PostToolUse edit on nested file records executionTracker & completionGates under session wsPath (umbrellaWs)
  await handlePostToolUse(
    {
      conversationId: convoId,
      workspacePaths: [umbrellaWs],
      toolName: 'write_file',
      toolCall: {
        name: 'write_file',
        args: {
          Path: targetFile,
          Content: 'export function run() {\n  // TODO: implement feature\n  return 1;\n}\n',
        },
      },
    },
    baseState
  );

  const trackedEdits = getEditedFilesForConversation({ conversationId: isoKey, workspaceRoot: umbrellaWs });
  assert.ok(
    trackedEdits.length > 0,
    `executionTracker must find nested file edits under session wsPath (got ${JSON.stringify(trackedEdits)})`
  );

  const stubsForUmbrella = getSessionStubSummary({ conversationId: isoKey, workspaceRoot: umbrellaWs });
  assert.ok(
    stubsForUmbrella.totalIssues > 0,
    `completionGates must find stubs recorded under session wsPath (got ${JSON.stringify(stubsForUmbrella)})`
  );

  // 2b) CircuitBreaker tripped via PreToolUse on nested file is readable via session wsPath
  const cbConvo = `conv-aud060-cb-${Date.now()}`;
  const cbIsoKey = resolveSwarmIsolationKey({ conversationId: cbConvo, workspaceRoot: umbrellaWs });
  const badSyntax = 'export function broken( { return 1; }\n';
  for (let i = 0; i < 3; i++) {
    await handlePreToolUse(
      {
        conversationId: cbConvo,
        workspacePaths: [umbrellaWs],
        toolName: 'write_file',
        toolCall: {
          name: 'write_file',
          args: { Path: targetFile, Content: badSyntax },
        },
      },
      { ...baseState, transactionalPatch: true }
    );
  }
  const cbState = getCircuitState({ workspaceRoot: umbrellaWs, conversationId: cbIsoKey });
  assert.equal(cbState.status, 'TRIPPED', 'PreToolUse circuitBreaker must write under session wsPath so PreInvocation sees TRIPPED');

  // 2c) Stop passes workspaceRoot: wsPath into getSessionStubSummary so 'default' convoId does NOT bleed across workspaces
  const wsAlpha = path.join(ROOT_DIR, '.cache-test-non-ephemeral-alpha-' + process.pid);
  const wsBeta = path.join(ROOT_DIR, '.cache-test-non-ephemeral-beta-' + process.pid);
  fs.mkdirSync(wsAlpha, { recursive: true });
  fs.mkdirSync(wsBeta, { recursive: true });
  try {
    recordSessionFileStubs({
      conversationId: 'default',
      workspaceRoot: wsAlpha,
      filePath: path.join(wsAlpha, 'alpha.mjs'),
      issues: [{ line: 2, kind: 'todo', excerpt: '// TODO: alpha only' }],
    });
    const stopBeta = await handleStop(
      {
        conversationId: 'default',
        workspacePaths: [wsBeta],
        fullyIdle: true,
      },
      baseState
    );
    assert.deepEqual(
      stopBeta,
      {},
      'Stop in wsBeta with default conversationId must not inherit stubs from wsAlpha'
    );
  } finally {
    fs.rmSync(wsAlpha, { recursive: true, force: true });
    fs.rmSync(wsBeta, { recursive: true, force: true });
  }
});

test('3. SEAM-002: RepairKV strips __<8hex> swarm suffix consistently in EpisodicRepairIndex and fallback RepairKV while preserving workspace isolation', async () => {
  const wsA = makeTempDir('amr-w3a-rkv-a-');
  const wsB = makeTempDir('amr-w3a-rkv-b-');

  // 3a) EpisodicRepairIndex directly
  const idx = new EpisodicRepairIndex();
  idx.archiveFacts({
    convoId: 'chat-repair-42',
    wsPath: wsA,
    rawText: '- Decision: preserve verifyJwtContract signature in core/auth-guard.mjs because callers depend on it',
  });

  const recallSameWs = idx.recallFacts({
    convoId: 'chat-repair-42__a1b2c3d4',
    wsPath: wsA,
    query: 'verifyJwtContract auth-guard.mjs',
  });
  assert.ok(recallSameWs.recalled.length >= 1, 'Expected RepairKV recall hit across bare cid -> cid__<8hex> in same ws');
  assert.match(recallSameWs.formattedHint, /verifyJwtContract/);

  const recallOtherWs = idx.recallFacts({
    convoId: 'chat-repair-42__a1b2c3d4',
    wsPath: wsB,
    query: 'verifyJwtContract auth-guard.mjs',
  });
  assert.equal(recallOtherWs.recalled.length, 0, 'RepairKV must keep different workspaces strictly isolated');

  // 3b) Fallback RepairKV inside core/ram-memory-mcp.mjs
  fs.writeFileSync(path.join(wsA, 'auth-guard.mjs'), 'export function verifyJwtContract() { return true; }\n', 'utf8');
  fs.writeFileSync(path.join(wsB, 'other.mjs'), 'export const otherVal = 1;\n', 'utf8');
  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  await engine.warmWorkspaceAsync(wsA, { startWatcher: false });
  await engine.warmWorkspaceAsync(wsB, { startWatcher: false });
  const fallbackStub = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
    archiveCompactionFacts: undefined,
    recallCompactionFacts: undefined,
  });
  const settings = {
    enabled: true,
    budgetMb: 64,
    autoWarm: false,
    ramSotaEngines: true,
    gpuWarmHostRamCache: false,
    lspBridgeEnabled: false,
    sqliteKnowledgeEnabled: false,
  };
  try {
    const archRes = await dispatchIpcRoute(
      'POST',
      '/hook/compaction-archive',
      {
        convoId: 'chat-fb-99',
        wsPath: wsA,
        rawText: '- Invariant: fallbackTokenCheck in auth-guard.mjs must reject empty issuer',
      },
      { engine: fallbackStub, settings }
    );
    assert.equal(archRes.status, 200);

    const hitA = await dispatchIpcRoute(
      'POST',
      '/hook/pre-invocation',
      {
        convoId: 'chat-fb-99__deadbeef',
        wsPath: wsA,
        query: 'fallbackTokenCheck issuer',
        includeSemantic: false,
      },
      { engine: fallbackStub, settings }
    );
    assert.equal(hitA.status, 200);
    assert.match(String(hitA.body?.repairKvHint || ''), /fallbackTokenCheck/);

    const missB = await dispatchIpcRoute(
      'POST',
      '/hook/pre-invocation',
      {
        convoId: 'chat-fb-99__deadbeef',
        wsPath: wsB,
        query: 'fallbackTokenCheck issuer',
        includeSemantic: false,
      },
      { engine: fallbackStub, settings }
    );
    assert.equal(missB.status, 200);
    assert.equal(String(missB.body?.repairKvHint || ''), '', 'Fallback RepairKV must isolate wsB from wsA');
  } finally {
    engine.close();
  }
});

test('4. SEAM-003: empty payload without workspace fields produces identical isolationKey across PreInvocation, PostToolUse, and Stop', async () => {
  const convoId = `conv-unscoped-${Date.now()}`;
  const state = {
    uiLanguage: 'en',
    ramCacheEnabled: false,
    gpuEnabled: false,
    quotaPacerEnabled: false,
    sessionHandoff: false,
    historyCompaction: false,
    completionGates: false,
  };

  // PostToolUse with NO workspace fields writes askQuestionCancelledFallback under bare convoId
  const postRes = await handlePostToolUse(
    {
      conversationId: convoId,
      toolName: 'ask_question',
      error: 'user cancelled ask_question',
    },
    state
  );
  assert.match(String(postRes.systemMessage || ''), /ask_question Fallback/);

  const turnDoc = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'pre-invocation-turn.json'), 'utf8'));
  assert.ok(
    Object.hasOwn(turnDoc.turns, convoId),
    `Expected bare key '${convoId}' in pre-invocation-turn.json, got keys: ${Object.keys(turnDoc.turns).join(', ')}`
  );
  assert.equal(turnDoc.turns[convoId].askQuestionCancelledFallback, true);

  // PreInvocation with NO workspace fields reads that exact bare key
  const preRes = await handlePreInvocation(
    {
      conversationId: convoId,
      lastUserInput: 'Explain what happened next',
    },
    state
  );
  assert.ok(preRes && typeof preRes === 'object');

  // Stop with NO workspace fields resolves the exact same bare key (no error / no split key)
  const stopRes = await handleStop(
    {
      conversationId: convoId,
      fullyIdle: true,
    },
    state
  );
  assert.deepEqual(stopRes, {});
});

test('5. AUD-061: post-invocation-guard clears resolved sources independently (partial syntax fix) and prevents basename collisions across dirs', async () => {
  const wsDir = makeTempDir('amr-w3a-aud061-');
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'w3a-aud061', type: 'module' }), 'utf8');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'tests'), { recursive: true });
  const srcIndex = path.join(wsDir, 'src', 'index.mjs');
  const testIndex = path.join(wsDir, 'tests', 'index.mjs');
  fs.writeFileSync(srcIndex, 'export function calc(x) { return x + 1; }\n', 'utf8');
  fs.writeFileSync(testIndex, 'export const testMarker = true;\n', 'utf8');

  // 5a) Basename isolation: src/index.mjs vs tests/index.mjs
  const convoDir = `conv-aud061-dir-${Date.now()}`;
  const isoDir = resolveSwarmIsolationKey({ conversationId: convoDir, workspaceRoot: wsDir });
  recordTurnCriticalCheck({
    conversationId: isoDir,
    turnKey: 'turn-dir-1',
    workspaceRoot: wsDir,
    filePath: srcIndex,
    source: 'syntax',
    summary: 'Unexpected token in src/index.mjs',
    ok: false,
  });

  // Clearing tests/index.mjs MUST NOT erase src/index.mjs error
  recordTurnCriticalCheck({
    conversationId: isoDir,
    turnKey: 'turn-dir-1',
    workspaceRoot: wsDir,
    filePath: testIndex,
    source: 'all',
    ok: true,
  });

  const guardAfterOtherDir = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'post-invocation-guard.json'), 'utf8'));
  assert.equal(
    guardAfterOtherDir.conversations[isoDir].criticalErrors.length,
    1,
    'Clearing tests/index.mjs must not clear critical error in src/index.mjs'
  );
  assert.match(guardAfterOtherDir.conversations[isoDir].criticalErrors[0].summary, /src\/index\.mjs/);

  // Fallback by bare basename (no directory) still clears when only basename is provided
  recordTurnCriticalCheck({
    conversationId: isoDir,
    turnKey: 'turn-dir-1',
    workspaceRoot: wsDir,
    filePath: 'index.mjs',
    source: 'syntax',
    ok: true,
  });
  const guardAfterBare = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'post-invocation-guard.json'), 'utf8'));
  assert.equal(guardAfterBare.conversations[isoDir].criticalErrors.length, 0);

  // 5b) Partial fix: syntax fixed while impacted micro-test fails -> stale 'syntax' error must be cleared!
  const convoPartial = `conv-aud061-partial-${Date.now()}`;
  const isoPartial = resolveSwarmIsolationKey({ conversationId: convoPartial, workspaceRoot: wsDir });
  const modFile = path.join(wsDir, 'src', 'math-unit.mjs');
  const failingTestFile = path.join(wsDir, 'tests', 'math-unit.test.mjs');
  fs.writeFileSync(modFile, 'export function add(a, b) { return a + b; }\n', 'utf8');
  fs.writeFileSync(
    failingTestFile,
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math-unit.mjs';\ntest('fails', () => { assert.equal(add(1, 2), 999); });\n",
    'utf8'
  );

  recordTurnCriticalCheck({
    conversationId: isoPartial,
    turnKey: 'turn-partial-1',
    workspaceRoot: wsDir,
    filePath: modFile,
    source: 'syntax',
    summary: 'Old stale syntax error',
    ok: false,
  });

  await handlePostToolUse(
    {
      conversationId: convoPartial,
      turnId: 'turn-partial-1',
      workspacePaths: [wsDir],
      toolName: 'edit_file',
      toolCall: { name: 'edit_file', args: { Path: modFile } },
    },
    {
      uiLanguage: 'en',
      ramCacheEnabled: false,
      gpuEnabled: false,
      selfVerify: true,
      cascadeVerify: true,
      testImpactVerify: true,
      pitfallLedger: false,
      sessionHandoff: false,
      completionGates: false,
      quotaPacerEnabled: false,
    }
  );

  const guardAfterPartial = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'post-invocation-guard.json'), 'utf8'));
  assert.equal(
    guardAfterPartial.conversations[isoPartial].criticalErrors.length,
    0,
    'Fixing syntax while micro-test fails must clear stale syntax error in post-invocation-guard'
  );

  // 5c) Syntax fixed while new LSP error arrives -> stale 'syntax' cleared and criticalErrors[0].source === 'lsp'
  const lspSrv = await startJsonServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(
      JSON.stringify({
        ok: true,
        updated: true,
        dependents: [],
        blastRadiusHint: '',
        contractValid: true,
        contractAlert: '',
        brokenImports: [],
        semanticIssues: [],
        lspDiagnostics: [{ severity: 1, line: 1, message: 'TS2322: Type string is not assignable to number' }],
        lspAlert: '🧬 [LSP] TS2322: Type string is not assignable to number',
      })
    );
  });
  try {
    writeRamDaemonRegistry(SUITE_CACHE_DIR, {
      [String(process.pid)]: {
        pid: process.pid,
        port: lspSrv.port,
        token: 'tok-lsp',
        workspaces: [wsDir],
        startedAt: new Date().toISOString(),
      },
    });
    const convoLsp = `conv-aud061-lsp-${Date.now()}`;
    const isoLsp = resolveSwarmIsolationKey({ conversationId: convoLsp, workspaceRoot: wsDir });
    recordTurnCriticalCheck({
      conversationId: isoLsp,
      turnKey: 'turn-lsp-1',
      workspaceRoot: wsDir,
      filePath: srcIndex,
      source: 'syntax',
      summary: 'Old fixed syntax error',
      ok: false,
    });
    await handlePostToolUse(
      {
        conversationId: convoLsp,
        turnId: 'turn-lsp-1',
        workspacePaths: [wsDir],
        toolName: 'edit_file',
        toolCall: { name: 'edit_file', args: { Path: srcIndex } },
      },
      {
        uiLanguage: 'en',
        ramCacheEnabled: true,
        lspBridgeEnabled: true,
        gpuEnabled: false,
        selfVerify: true,
        cascadeVerify: true,
        testImpactVerify: false,
        pitfallLedger: false,
        sessionHandoff: false,
        completionGates: false,
        quotaPacerEnabled: false,
      }
    );
    const guardLsp = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'post-invocation-guard.json'), 'utf8'));
    const errs = guardLsp.conversations[isoLsp].criticalErrors;
    assert.equal(errs.length, 1, `Expected only active LSP error, got: ${JSON.stringify(errs)}`);
    assert.equal(errs[0].source, 'lsp');
    const postInvRes = handlePostInvocation(
      { conversationId: convoLsp, workspacePaths: [wsDir], turnId: 'turn-lsp-1' },
      { uiLanguage: 'en' }
    );
    assert.equal(postInvRes.terminationBehavior, 'force_continue');
    assert.match(postInvRes.systemMessage, /TS2322/);
  } finally {
    await closeServer(lspSrv.server);
    try { fs.rmSync(path.join(SUITE_CACHE_DIR, 'ram-daemon.json'), { force: true }); } catch {}
  }
});

test('6. AUD-062: querySingleRamDaemon rejects HTTP 401/500 for failover to next live daemon & PostToolUse falls back to distillText when !distillRes?.ok', async () => {
  const wsDir = makeTempDir('amr-w3a-aud062-');
  let srv1Hits = 0;
  let srv2Hits = 0;
  const srv401 = await startJsonServer((_req, res) => {
    srv1Hits += 1;
    res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized stale token' }));
  });
  const srv500 = await startJsonServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ ok: false, error: 'Internal error' }));
  });
  const srvOk = await startJsonServer((_req, res) => {
    srv2Hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ ok: true, daemon: 'secondary-healthy' }));
  });

  try {
    // 6a) Primary returns 401 -> fails over to secondary healthy daemon
    writeRamDaemonRegistry(
      SUITE_CACHE_DIR,
      {
        [String(process.pid)]: {
          pid: process.pid,
          port: srv401.port,
          token: 'stale-tok',
          workspaces: [wsDir],
          startedAt: '2026-12-02T00:00:10.000Z',
        },
        [`${process.pid}_b`]: {
          pid: process.pid,
          port: srvOk.port,
          token: 'good-tok',
          workspaces: [wsDir],
          startedAt: '2026-12-02T00:00:05.000Z',
        },
      },
      String(process.pid)
    );

    const res401Failover = await queryRamDaemon('/hook/post-edit', { wsPath: wsDir, filePath: 'a.mjs' }, 600);
    assert.equal(srv1Hits, 1, 'Primary daemon should be tried first');
    assert.equal(srv2Hits, 1, 'Secondary daemon must be tried after 401');
    assert.deepEqual(res401Failover, { ok: true, daemon: 'secondary-healthy' });

    // 6b) Primary returns 500 -> also fails over
    srv2Hits = 0;
    writeRamDaemonRegistry(
      SUITE_CACHE_DIR,
      {
        [String(process.pid)]: {
          pid: process.pid,
          port: srv500.port,
          token: 'err-tok',
          workspaces: [wsDir],
          startedAt: '2026-12-02T00:00:10.000Z',
        },
        [`${process.pid}_b`]: {
          pid: process.pid,
          port: srvOk.port,
          token: 'good-tok',
          workspaces: [wsDir],
          startedAt: '2026-12-02T00:00:05.000Z',
        },
      },
      String(process.pid)
    );
    const res500Failover = await queryRamDaemon('/hook/post-edit', { wsPath: wsDir, filePath: 'a.mjs' }, 600);
    assert.equal(srv2Hits, 1, 'Secondary daemon must be tried after 500');
    assert.deepEqual(res500Failover, { ok: true, daemon: 'secondary-healthy' });

    // 6c) PostToolUse auto-distill fallback runs when daemon returns 200 { ok: false }
    let distillDaemonHits = 0;
    const srvDistillFalse = await startJsonServer((req, res) => {
      if (req.url === '/gpu/distill') {
        distillDaemonHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ ok: false, error: 'gpu_busy' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: true, warm: false, slices: [] }));
    });
    const hookSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'hook-runner.mjs'), 'utf8');
    assert.match(
      hookSrc,
      /if\s*\(!distillRes\?\.ok\s*&&\s*localGpuMod\?\.distillText/,
      'handlePostToolUse must fall back to localGpuMod.distillText when !distillRes?.ok'
    );
    try {
      writeRamDaemonRegistry(SUITE_CACHE_DIR, {
        [String(process.pid)]: {
          pid: process.pid,
          port: srvDistillFalse.port,
          token: 'tok-df',
          workspaces: [wsDir],
          startedAt: new Date().toISOString(),
        },
      });
      // Exercise the branch with a large failing log (>4096 chars) — should not throw and should hit /gpu/distill
      const bigErr = 'AssertionError: boom\n' + 'x'.repeat(4500);
      await handlePostToolUse(
        {
          conversationId: `conv-aud062-distill-${Date.now()}`,
          workspacePaths: [wsDir],
          toolName: 'run_command',
          error: 'Command exited with code 1',
          exitCode: 1,
          stderr: bigErr,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test tests/failing.test.mjs' } },
        },
        {
          uiLanguage: 'en',
          ramCacheEnabled: true,
          gpuEnabled: true,
          gpuAutoDistillLogs: true,
          gpuEndpoint: 'http://127.0.0.1:1', // instant ECONNREFUSED on local fallback
          obsMasking: true,
          sqliteKnowledgeEnabled: false,
          completionGates: false,
          circuitBreaker: false,
        }
      );
      assert.equal(distillDaemonHits, 1, 'Expected PostToolUse to query /gpu/distill before falling back on !distillRes?.ok');
    } finally {
      await closeServer(srvDistillFalse.server);
    }
  } finally {
    await closeServer(srv401.server);
    await closeServer(srv500.server);
    await closeServer(srvOk.server);
    try { fs.rmSync(path.join(SUITE_CACHE_DIR, 'ram-daemon.json'), { force: true }); } catch {}
  }
});

test('7. AUD-063: node --test summary `ℹ fail 2` / `ℹ cancelled 1` without exit-code does NOT clear test_failure pitfalls or set verify_passed', async () => {
  const wsDir = makeTempDir('amr-w3a-aud063-');
  const convoId = `conv-aud063-${Date.now()}`;
  const isoKey = resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir });

  recordPitfall({
    type: 'test_failure',
    fileName: 'sample.test.mjs',
    summary: 'Test-Impact fail (sample.test.mjs): expected 2 === 3',
    workspaceRoot: wsDir,
  });
  assert.equal(listPitfalls(10, wsDir).length, 1);

  const failingSummaryOnly = 'ℹ tests 5\nℹ suites 1\nℹ pass 3\nℹ fail 2\nℹ cancelled 0\n';
  const cancelledSummaryOnly = 'ℹ tests 5\nℹ suites 1\nℹ pass 4\nℹ fail 0\nℹ cancelled 1\n';
  const passingSummaryOnly = 'ℹ tests 5\nℹ suites 1\nℹ pass 5\nℹ fail 0\nℹ cancelled 0\n';

  // 7a) Direct resolveTestPitfallsFromCommand rejects `ℹ fail 2` and `ℹ cancelled 1`
  const rFail = resolveTestPitfallsFromCommand({
    commandLine: 'node --test tests/sample.test.mjs | Select-Object -Last 8',
    output: failingSummaryOnly,
    workspaceRoot: wsDir,
    pitfallLedgerMod: { listPitfalls, resolvePitfallsForFile: (await import('../core/pitfall-ledger.mjs')).resolvePitfallsForFile },
  });
  assert.equal(rFail.resolved, 0, 'ℹ fail 2 must NOT resolve active test_failure pitfall');
  assert.equal(listPitfalls(10, wsDir).length, 1);

  const rCancel = resolveTestPitfallsFromCommand({
    commandLine: 'node --test tests/sample.test.mjs | Select-Object -Last 8',
    output: cancelledSummaryOnly,
    workspaceRoot: wsDir,
    pitfallLedgerMod: { listPitfalls, resolvePitfallsForFile: (await import('../core/pitfall-ledger.mjs')).resolvePitfallsForFile },
  });
  assert.equal(rCancel.resolved, 0, 'ℹ cancelled 1 must NOT resolve active test_failure pitfall');
  assert.equal(listPitfalls(10, wsDir).length, 1);

  // 7b) handlePostToolUse without payload.error must NOT set pendingPhaseTransition: 'verify_passed' when output has `ℹ fail 2`
  await handlePostToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolName: 'run_command',
      output: failingSummaryOnly,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'node --test tests/sample.test.mjs | Select-Object -Last 8' },
      },
    },
    {
      uiLanguage: 'en',
      pitfallLedger: true,
      sqliteKnowledgeEnabled: false,
      ramCacheEnabled: false,
      gpuEnabled: false,
      completionGates: false,
      circuitBreaker: false,
    }
  );
  assert.equal(listPitfalls(10, wsDir).length, 1, 'PostToolUse must keep pitfall when piped output reports ℹ fail 2');
  const turnFile = path.join(SUITE_CACHE_DIR, 'pre-invocation-turn.json');
  if (fs.existsSync(turnFile)) {
    const tDoc = JSON.parse(fs.readFileSync(turnFile, 'utf8'));
    assert.notEqual(
      tDoc?.turns?.[isoKey]?.pendingPhaseTransition,
      'verify_passed',
      'pendingPhaseTransition must NOT be set to verify_passed when output reports ℹ fail 2'
    );
  }

  // 7c) Contrast: passing `ℹ fail 0` clears pitfall and sets verify_passed
  await handlePostToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolName: 'run_command',
      output: passingSummaryOnly,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'node --test tests/sample.test.mjs | Select-Object -Last 8' },
      },
    },
    {
      uiLanguage: 'en',
      pitfallLedger: true,
      sqliteKnowledgeEnabled: false,
      ramCacheEnabled: false,
      gpuEnabled: false,
      completionGates: false,
      circuitBreaker: false,
    }
  );
  assert.equal(listPitfalls(10, wsDir).length, 0, 'Passing test output must clear test_failure pitfall');
  const tDocAfterPass = JSON.parse(fs.readFileSync(turnFile, 'utf8'));
  assert.equal(tDocAfterPass?.turns?.[isoKey]?.pendingPhaseTransition, 'verify_passed');
});

test('8. SEAM-035: /hook/post-edit serializes SimHash cloneWarning and handlePostToolUse enqueues it with deduplication', async () => {
  const wsDir = makeTempDir('amr-w3a-seam035-');
  const fnA = [
    'export function acquireLockRetry(lockPath, maxMs) {',
    '  const start = Date.now();',
    '  let tries = 0;',
    '  while (Date.now() - start < maxMs) {',
    '    if (!lockPath) {',
    '      return { ok: false, reason: "missing" };',
    '    }',
    '    tries += 1;',
    '    if (tries > 3) {',
    '      break;',
    '    }',
    '  }',
    '  return { ok: true, retries: tries };',
    '}',
  ].join('\n');
  const fnB = [
    'export function grabMutexWrapper(lockFile, timeoutLimit) {',
    '  const startedAt = Date.now();',
    '  let attempts = 0;',
    '  while (Date.now() - startedAt < timeoutLimit) {',
    '    if (!lockFile) {',
    '      return { ok: false, reason: "missing" };',
    '    }',
    '    attempts += 1;',
    '    if (attempts > 3) {',
    '      break;',
    '    }',
    '  }',
    '  return { ok: true, retries: attempts };',
    '}',
  ].join('\n');

  const fileA = path.join(wsDir, 'lock-a.mjs');
  const fileB = path.join(wsDir, 'lock-b.mjs');
  fs.writeFileSync(fileA, fnA, 'utf8');
  fs.writeFileSync(fileB, fnB, 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  await engine.warmWorkspaceAsync(wsDir, { startWatcher: false });
  const settings = {
    enabled: true,
    budgetMb: 64,
    autoWarm: false,
    ramSotaEngines: true,
    lspBridgeEnabled: false,
    sqliteKnowledgeEnabled: false,
  };

  let ipcSrv = null;
  try {
    // 8a) Verify dispatchIpcRoute /hook/post-edit includes cloneWarning
    const ipcRes = await dispatchIpcRoute(
      'POST',
      '/hook/post-edit',
      { wsPath: wsDir, filePath: fileB },
      { engine, settings }
    );
    assert.equal(ipcRes.status, 200);
    assert.equal(ipcRes.body.ok, true);
    assert.match(String(ipcRes.body.cloneWarning || ''), /\[CPU SimHash Reuse Radar\]/);

    // 8b) Verify handlePostToolUse enqueues cloneWarning into post-cmd-hints.json and deduplicates repeats
    ipcSrv = await startJsonServer(async (req, res, body) => {
      const out = await dispatchIpcRoute(req.method, req.url, body, { engine, settings });
      res.writeHead(out.status || 200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(out.body || {}));
    });
    writeRamDaemonRegistry(SUITE_CACHE_DIR, {
      [String(process.pid)]: {
        pid: process.pid,
        port: ipcSrv.port,
        token: 'tok-simhash',
        workspaces: [wsDir],
        startedAt: new Date().toISOString(),
      },
    });

    const convoId = `conv-seam035-${Date.now()}`;
    const isoKey = resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir });
    const postPayload = {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolName: 'edit_file',
      toolCall: { name: 'edit_file', args: { Path: fileB } },
    };
    const postState = {
      uiLanguage: 'en',
      ramCacheEnabled: true,
      lspBridgeEnabled: false,
      gpuEnabled: false,
      selfVerify: false,
      testImpactVerify: false,
      pitfallLedger: false,
      sessionHandoff: false,
      completionGates: false,
      quotaPacerEnabled: false,
    };

    await handlePostToolUse(postPayload, postState);
    await handlePostToolUse(postPayload, postState);

    const hintsFile = path.join(SUITE_CACHE_DIR, 'post-cmd-hints.json');
    assert.ok(fs.existsSync(hintsFile), 'post-cmd-hints.json must exist after cloneWarning enqueue');
    const hintsDoc = JSON.parse(fs.readFileSync(hintsFile, 'utf8'));
    const q = hintsDoc?.queues?.[isoKey] || [];
    const simHints = q.filter((it) => /\[CPU SimHash Reuse Radar\]/.test(String(it?.text || '')));
    assert.equal(simHints.length, 1, `Expected exactly 1 deduplicated SimHash hint, got ${simHints.length}`);
  } finally {
    if (ipcSrv) await closeServer(ipcSrv.server);
    engine.close();
    try { fs.rmSync(path.join(SUITE_CACHE_DIR, 'ram-daemon.json'), { force: true }); } catch {}
  }
});

test('9. SEAM-037: router-cli.mjs skills/learn and hook-runner.mjs PreInvocation discover & evolve workspace-local .agents/skills/', async () => {
  const wsDir = makeTempDir('amr-w3a-seam037-');
  const slug = `local-w3a-skill-${process.pid}`;
  const wsSkillDir = path.join(wsDir, '.agents', 'skills', slug);
  const wsSkillFile = path.join(wsSkillDir, 'SKILL.md');
  fs.mkdirSync(wsSkillDir, { recursive: true });
  fs.writeFileSync(
    wsSkillFile,
    [
      '---',
      `name: ${slug}`,
      'description: Workspace-local billing reconciliation and invoice settlement skill for Wave 3A verification',
      '---',
      '',
      `# ${slug}`,
      '- Keep invoice reconciliation idempotent.',
      '',
    ].join('\n'),
    'utf8'
  );

  const globalDupDir = path.join(os.homedir(), '.gemini', 'config', 'skills', slug);
  try {
    // 9a) router-cli.mjs skills (via cwd and via --dir) lists local workspace skill
    const skillsCwdProc = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, 'core', 'router-cli.mjs'), 'skills'],
      { cwd: wsDir, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(skillsCwdProc.status, 0, `router-cli skills (cwd) failed: ${skillsCwdProc.stderr}`);
    assert.ok(
      skillsCwdProc.stdout.includes(slug),
      `Expected router-cli skills (cwd) to list '${slug}', got:\n${skillsCwdProc.stdout}`
    );

    const skillsDirProc = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, 'core', 'router-cli.mjs'), 'skills', '--dir', wsDir],
      { cwd: ROOT_DIR, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(skillsDirProc.status, 0, `router-cli skills (--dir) failed: ${skillsDirProc.stderr}`);
    assert.ok(
      skillsDirProc.stdout.includes(slug),
      `Expected router-cli skills (--dir) to list '${slug}', got:\n${skillsDirProc.stdout}`
    );

    // 9b) router-cli.mjs learn merges into <ws>/.agents/skills/<slug>/SKILL.md instead of duplicating globally
    const learnedLesson = 'Always validate wave3a reconciliation checksum before committing ledger';
    const learnProc = spawnSync(
      process.execPath,
      [
        path.join(ROOT_DIR, 'core', 'router-cli.mjs'),
        'learn',
        '--dir',
        wsDir,
        '--skill',
        slug,
        '--pattern',
        learnedLesson,
        '--category',
        'invariant',
      ],
      {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        env: { ...process.env, TUNNEL_CACHE_DIR: SUITE_CACHE_DIR },
        timeout: 15000,
      }
    );
    assert.equal(learnProc.status, 0, `router-cli learn failed: ${learnProc.stderr}`);
    assert.match(learnProc.stdout, /merged/i, `Expected merged action into workspace skill, got:\n${learnProc.stdout}`);
    const updatedSkillMd = fs.readFileSync(wsSkillFile, 'utf8');
    assert.ok(updatedSkillMd.includes(learnedLesson), 'Learned pattern must be written into workspace SKILL.md');
    assert.equal(
      fs.existsSync(globalDupDir),
      false,
      `router-cli learn must NOT create duplicate global skill at ${globalDupDir}`
    );

    // 9c) hook-runner.mjs handlePreInvocation forwards workspaceRoot: wsPath into evaluateCrystallizationGateAi
    const preRes = await handlePreInvocation(
      {
        conversationId: `conv-seam037-${Date.now()}`,
        workspacePaths: [wsDir],
        lastUserInput: `/learn crystallize skill ${slug} for billing reconciliation and invoice settlement`,
        _forceFullPreInvocation: true,
      },
      {
        uiLanguage: 'en',
        skillCrystallizer: true,
        ramCacheEnabled: false,
        gpuEnabled: false,
        confirmBeforeRun: false,
        quotaPacerEnabled: false,
        sessionHandoff: false,
        historyCompaction: false,
      }
    );
    const injectedText = (preRes?.injectSteps || [])
      .map((s) => s?.ephemeralMessage || s?.systemMessage?.systemMessage || '')
      .join('\n');
    assert.match(
      injectedText,
      /Skill Crystallizer|crystalliz/i,
      `Expected PreInvocation to emit Skill Crystallizer hint, got:\n${injectedText}`
    );
    const hookSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'hook-runner.mjs'), 'utf8');
    assert.match(
      hookSrc,
      /gateFn\(\{[\s\S]{0,220}workspaceRoot:\s*wsPath/,
      'handlePreInvocation must pass workspaceRoot: wsPath into evaluateCrystallizationGateAi'
    );
  } finally {
    if (fs.existsSync(globalDupDir)) {
      fs.rmSync(globalDupDir, { recursive: true, force: true });
    }
  }
});
