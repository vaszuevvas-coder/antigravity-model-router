import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart,
  handleStop,
} from '../core/hook-runner.mjs';
import { listPitfalls, recordPitfall } from '../core/pitfall-ledger.mjs';
import { pinSwarmRole } from '../core/swarm-controller.mjs';
import { knowledgeHub } from '../core/sqlite-knowledge-hub.mjs';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AUD-058: auditPrefixStability aligns convoId and staticPrefix between SessionStart and PreInvocation', async () => {
  const tmpDir = mkTmp('amr-hook-prefix-');
  const wsDir = path.join(tmpDir, 'project');
  const cacheDir = path.join(tmpDir, '.cache');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  try {
    // Inject non-empty pitfalls so full SessionStart message differs from static header
    recordPitfall({
      type: 'test_failure',
      fileName: 'foo.mjs',
      summary: 'Sample pitfall to ensure SessionStart dynamic tail does not cause false drift',
      workspaceRoot: wsDir,
    });

    const convoId = 'prefix-align-1';
    await handleSessionStart(
      { conversationId: convoId, workspacePaths: [wsDir] },
      { uiLanguage: 'ru', quotaPacerEnabled: true, pitfallLedger: true }
    );
    await handlePreInvocation(
      { conversationId: convoId, workspacePaths: [wsDir], lastUserInput: 'Исправь foo.mjs' },
      { uiLanguage: 'ru', quotaPacerEnabled: true, confirmBeforeRun: false }
    );

    const stability = JSON.parse(fs.readFileSync(path.join(cacheDir, 'prefix-stability.json'), 'utf8'));
    assert.ok(stability?.convos?.[convoId], 'Both SessionStart and PreInvocation must write under unified convoId');
    assert.equal(Object.keys(stability.convos).length, 1);
    assert.equal(stability.convos[convoId].driftCount, 0, 'Matching static header must yield zero false drift');

    // Genuine header change (uiLanguage ru -> en) must be detected as real prefix drift
    await handlePreInvocation(
      { conversationId: convoId, workspacePaths: [wsDir], lastUserInput: 'Fix bar.mjs now' },
      { uiLanguage: 'en', quotaPacerEnabled: true, confirmBeforeRun: false }
    );
    const stabilityAfter = JSON.parse(fs.readFileSync(path.join(cacheDir, 'prefix-stability.json'), 'utf8'));
    assert.equal(stabilityAfter.convos[convoId].driftCount, 1);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-057: hook handlers consistently accept userPrompt, workspaceRoot, toolArgs, and TargetFile', async () => {
  const tmpDir = mkTmp('amr-hook-fields-');
  const wsDir = path.join(tmpDir, 'workspace-app');
  const cacheDir = path.join(tmpDir, '.cache');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  try {
    const sampleFile = path.join(wsDir, 'broken.mjs');
    fs.writeFileSync(sampleFile, 'export function broken( { return 1; }\n', 'utf8');

    // 1. handlePreInvocation accepts userPrompt & workspaceRoot
    const convoId = 'fields-norm-1';
    const preInv = await handlePreInvocation(
      { conversationId: convoId, workspaceRoot: wsDir, userPrompt: 'Refactor broken.mjs carefully' },
      { uiLanguage: 'en', showBadge: true, confirmBeforeRun: false }
    );
    const ctxText = JSON.stringify(preInv || {});
    assert.match(ctxText, /\[Triage Summary|\[Pre-Task Gate|\[3D Triage/);

    // 2. handlePreToolUse accepts toolArgs.TargetFile & workspaceRoot (catches .env secret file)
    const preSec = await handlePreToolUse(
      {
        conversationId: convoId,
        workspaceRoot: wsDir,
        toolName: 'read_file',
        toolArgs: { TargetFile: path.join(wsDir, '.env') },
      },
      { securityGuard: true }
    );
    assert.equal(preSec.decision, 'deny');

    // 3. handlePostToolUse accepts toolArgs.TargetFile & workspaceRoot (runs syntax check & records pitfall for broken.mjs)
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspaceRoot: wsDir,
        toolName: 'edit_file',
        toolArgs: { TargetFile: sampleFile },
      },
      { selfVerify: true, cascadeVerify: true, pitfallLedger: true, testImpact: false, blastRadius: false, skillCrystallize: false }
    );
    const recordedPitfalls = listPitfalls(5, wsDir);
    assert.ok(
      recordedPitfalls.some((p) => p.type === 'syntax_error' && p.fileName === 'broken.mjs'),
      `AUD-057 must record syntax_error pitfall for TargetFile under workspaceRoot, got: ${JSON.stringify(recordedPitfalls)}`
    );
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-059: handleStop records episodic memory and evaluates completion gates for Swarm coordinator sessions', async () => {
  const tmpDir = mkTmp('amr-hook-stop-coord-');
  const wsDir = path.resolve('.cache', `coord-stop-probe-${process.pid}-${Date.now()}`);
  const cacheDir = path.join(tmpDir, '.cache');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  try {
    const stubFile = path.join(wsDir, 'feature.mjs');
    fs.writeFileSync(stubFile, 'export function wipFeature() {\n  // TODO: implement before release\n  return null;\n}\n', 'utf8');

    const convoId = 'coord-stop-1';
    const { resolveSwarmIsolationKey } = await import('../core/swarm-controller.mjs');
    const isoKey = resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir });
    pinSwarmRole(isoKey, 'coordinator', '');

    fs.mkdirSync(path.join(wsDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.agents', 'session-handoff.json'),
      JSON.stringify({
        recentGoals: ['Реализовать модуль аналитики в feature.mjs'],
        touchedFiles: [{ file: 'feature.mjs', action: 'created', ts: Date.now() }],
        pinnedDecisions: [],
        rationales: [],
      }),
      'utf8'
    );

    // Trigger stub detector on PostToolUse so Stop gate sees pending stubs
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        toolName: 'write_file',
        toolArgs: { TargetFile: stubFile },
      },
      { completionGates: true, selfVerify: false, testImpact: false, blastRadius: false, skillCrystallize: false }
    );

    const stopRes = await handleStop(
      { conversationId: convoId, workspacePaths: [wsDir], fullyIdle: true },
      { sessionHandoff: true, sqliteKnowledgeEnabled: true, completionGates: true }
    );

    // Completion gates must run for coordinator (catching TODO stub in feature.mjs)
    const stopText = JSON.stringify(stopRes || {});
    assert.match(stopText, /Completion Gates|feature\.mjs|stub/i);

    // Episodic memory must also be persisted for coordinator
    const episodes = knowledgeHub.searchSessionEpisodes({ workspaceRoot: wsDir, query: 'feature.mjs', limit: 5 });
    assert.ok((episodes?.items || []).length >= 1, 'Coordinator session episode must be persisted on Stop');

    // Negative control: swarm_worker must still skip Stop gates and episodic recording
    const workerConvoId = 'worker-stop-1';
    const workerIsoKey = resolveSwarmIsolationKey({ conversationId: workerConvoId, workspaceRoot: wsDir });
    pinSwarmRole(workerIsoKey, 'swarm_worker', 'coder');
    const workerStopRes = await handleStop(
      { conversationId: workerConvoId, workspacePaths: [wsDir], fullyIdle: true },
      { sessionHandoff: true, sqliteKnowledgeEnabled: true, completionGates: true }
    );
    assert.deepEqual(workerStopRes, {});
  } finally {
    knowledgeHub.close();
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
