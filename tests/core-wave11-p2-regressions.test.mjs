import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  TTL_MS,
  consumeTaskExecutionHint,
  extractFaultFrame,
  formatBlackboardForSubagent,
  getEditedFilesForConversation,
  getTaskCrystallizationSignals,
  recordTaskStep,
  resetExecutionTracker,
  updateTaskBlackboard,
} from '../core/execution-tracker.mjs';
import { applyHealthDoctorFix, diagnoseRuntimeHealth } from '../core/health-doctor.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// AUD-789: extractFaultFrame preserves closing Markdown code fence within 650 chars
// =============================================================================

test('AUD-789: extractFaultFrame truncates inner code body before closing triple-backtick fence', () => {
  const ws = makeTempDir('amr-w11-aud789-');
  const longLines = Array.from(
    { length: 15 },
    (_, i) => `export const valueNumber_${String(i + 1).padStart(2, '0')} = "abcdefghijklmnopqrstuvwxyz0123456789_padding_${i + 1}";`
  );
  const srcFile = path.join(ws, 'long-module.mjs');
  fs.writeFileSync(srcFile, longLines.join('\n'), 'utf8');

  const frame = extractFaultFrame(`TypeError: boom\n    at fn (${srcFile}:8:5)`, ws);
  assert.ok(frame.length > 0, 'Expected non-empty fault frame');
  assert.ok(frame.length <= 650, `Expected frame.length <= 650, got ${frame.length}`);
  assert.ok(frame.endsWith('\n```'), `Fault frame must end with closing code fence, got tail: ${JSON.stringify(frame.slice(-20))}`);
  const fences = frame.match(/```/g) || [];
  assert.equal(fences.length, 2, `Expected balanced open+close code fences, got ${fences.length}`);
  assert.ok(frame.includes('🔬 [Fault Frame: long-module.mjs:L3-L13]'));

  // Even with a deeply nested file path, closing fence and 650-char ceiling still hold
  const deepDir = path.join(ws, 'a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50));
  fs.mkdirSync(deepDir, { recursive: true });
  const deepFile = path.join(deepDir, 'nested-long-module.mjs');
  fs.writeFileSync(deepFile, longLines.join('\n'), 'utf8');
  const deepFrame = extractFaultFrame(`ReferenceError: nope\n    at run (${deepFile}:8:1)`, ws);
  assert.ok(deepFrame.length <= 650, `Expected deepFrame.length <= 650, got ${deepFrame.length}`);
  assert.ok(deepFrame.endsWith('\n```'), 'Deep-path fault frame must still end with closing fence');
  assert.equal((deepFrame.match(/```/g) || []).length, 2);
});

// =============================================================================
// AUD-788: Unrelated clean edit must NOT wipe active brokenContractAlert or unconsumed faultFrame
// =============================================================================

test('AUD-788: recordTaskStep preserves brokenContractAlert and unconsumed faultFrame across unrelated clean edits', () => {
  resetExecutionTracker();
  const ws = makeTempDir('amr-w11-aud788-');
  const cid = 'cid-aud-788';
  const providerFile = path.join(ws, 'provider.mjs');
  const consumerFile = path.join(ws, 'consumer.mjs');
  const helperFile = path.join(ws, 'helper.mjs');

  fs.writeFileSync(providerFile, 'export function provide() {\n  return brokenCall();\n}\n', 'utf8');
  fs.writeFileSync(consumerFile, 'import { provide } from "./provider.mjs";\nprovide();\n', 'utf8');
  fs.writeFileSync(helperFile, 'export const helper = () => 42;\n', 'utf8');

  // Edit #1: provider breaks consumer and produces a faultFrame
  recordTaskStep({
    workspaceRoot: ws,
    conversationId: cid,
    filePath: providerFile,
    brokenDependents: ['consumer.mjs'],
    brokenContractAlert: '⚠️ Broken export provide() in consumer.mjs',
    verifyOk: false,
    errorText: `ReferenceError: brokenCall is not defined\n    at provide (${providerFile}:2:10)`,
  });

  // Edit #2 (same turn): unrelated clean edit on helper.mjs must NOT wipe provider's alert or faultFrame
  recordTaskStep({
    workspaceRoot: ws,
    conversationId: cid,
    filePath: helperFile,
    brokenDependents: [],
    brokenContractAlert: '',
    verifyOk: true,
    errorText: '',
  });

  // Edit #3 (same turn): failing verification without errorText must NOT wipe unconsumed faultFrame
  recordTaskStep({
    workspaceRoot: ws,
    conversationId: cid,
    filePath: helperFile,
    verifyOk: false,
    errorText: '',
  });

  const hint = consumeTaskExecutionHint({ workspaceRoot: ws, conversationId: cid });
  assert.ok(hint.includes('Broken dependents to fix: consumer.mjs'), `Expected pending dependent in hint: ${hint}`);
  assert.ok(hint.includes('⚠️ Broken export provide() in consumer.mjs'), `Expected preserved brokenContractAlert in hint: ${hint}`);
  assert.ok(hint.includes('🔬 [Fault Frame: provider.mjs:'), `Expected preserved faultFrame in hint: ${hint}`);

  // Subsequent edit on provider.mjs that fails again, then provider.mjs re-verified cleanly DOES clear its own faultFrame & alert
  recordTaskStep({
    workspaceRoot: ws,
    conversationId: cid,
    filePath: providerFile,
    brokenDependents: ['consumer.mjs'],
    brokenContractAlert: '⚠️ Broken export provide() in consumer.mjs',
    verifyOk: false,
    errorText: `ReferenceError: brokenCall is not defined\n    at provide (${providerFile}:2:10)`,
  });
  recordTaskStep({
    workspaceRoot: ws,
    conversationId: cid,
    filePath: providerFile,
    brokenDependents: [],
    brokenContractAlert: '',
    verifyOk: true,
    errorText: '',
  });
  const afterFixHint = consumeTaskExecutionHint({ workspaceRoot: ws, conversationId: cid });
  assert.ok(!afterFixHint.includes('⚠️ Broken export provide()'), `Alert should clear when provider is fixed: ${afterFixHint}`);
  assert.ok(!afterFixHint.includes('🔬 [Fault Frame:'), `Fault frame should clear when failing file is re-verified cleanly: ${afterFixHint}`);
  assert.ok(afterFixHint.includes('Contracts intact ✓'), `Expected intact contracts after fix: ${afterFixHint}`);
});

// =============================================================================
// AUD-787: Read paths normalize corrupt persisted task.edited / task.pendingDependents
// =============================================================================

test('AUD-787: execution-tracker read paths handle malformed task.edited and task.pendingDependents without crashing', () => {
  resetExecutionTracker();
  const ws = makeTempDir('amr-w11-aud787-');
  const trackerFile = path.join(process.env.TUNNEL_CACHE_DIR, 'execution-tracker.json');
  const now = Date.now();

  fs.writeFileSync(
    trackerFile,
    JSON.stringify({
      version: '3.0.0',
      tasks: {
        'cid-null-edited': {
          edited: { 'a.mjs': null, 'b.mjs': { verifyOk: true, ts: now } },
          pendingDependents: 'not-an-array',
          brokenDependentsByProvider: ['bad'],
          dirty: true,
          ts: now,
          workspaceRoot: ws,
          goal: 'Handle corrupt null edited entry',
          hadBarrier: true,
          barrierActive: false,
          failedFiles: ['a.mjs'],
        },
        'cid-array-edited': {
          edited: ['bad'],
          pendingDependents: 'not-an-array',
          dirty: true,
          ts: now,
          workspaceRoot: ws,
          goal: 'Handle corrupt array edited field',
        },
      },
    }),
    'utf8'
  );

  // 1) formatBlackboardForSubagent must not throw on null edited entries or array edited
  const bbNull = formatBlackboardForSubagent({ workspaceRoot: ws, conversationId: 'cid-null-edited', role: 'subagent' });
  assert.ok(bbNull.includes('a.mjs(✗)'), `Expected a.mjs(✗) in blackboard: ${bbNull}`);
  assert.ok(bbNull.includes('b.mjs(✓)'), `Expected b.mjs(✓) in blackboard: ${bbNull}`);

  const bbArr = formatBlackboardForSubagent({ workspaceRoot: ws, conversationId: 'cid-array-edited', role: 'subagent' });
  assert.ok(bbArr.includes('Handle corrupt array edited field'));
  assert.ok(!bbArr.includes('0('), `Corrupt array edited must not emit index 0 in blackboard: ${bbArr}`);

  // 2) getEditedFilesForConversation must return [] for array edited (never ['0'])
  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: ws, conversationId: 'cid-array-edited' }), []);
  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: ws, conversationId: 'cid-null-edited' }).sort(), ['a.mjs', 'b.mjs']);

  // 3) getTaskCrystallizationSignals must not crash or count array indices as files
  const sigArr = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: 'cid-array-edited', consume: false });
  assert.equal(sigArr.verifiedFilesCount, 0);
  assert.deepEqual(sigArr.editedFiles, []);

  const sigNull = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: 'cid-null-edited', consume: false });
  assert.equal(sigNull.verifiedFilesCount, 1);
  assert.equal(sigNull.overcameBarrier, false);

  // 4) consumeTaskExecutionHint must not throw on null edited entry or string pendingDependents
  const hintNull = consumeTaskExecutionHint({ workspaceRoot: ws, conversationId: 'cid-null-edited' });
  assert.ok(hintNull.includes('a.mjs(✗)'), `Expected a.mjs(✗) in hint: ${hintNull}`);
  assert.ok(hintNull.includes('b.mjs(✓)'), `Expected b.mjs(✓) in hint: ${hintNull}`);
  assert.ok(hintNull.includes('Contracts intact ✓'));

  const hintArr = consumeTaskExecutionHint({ workspaceRoot: ws, conversationId: 'cid-array-edited' });
  assert.equal(hintArr, '');
});

// =============================================================================
// AUD-785: formatBlackboardForSubagent falls back when direct scopeKey entry is expired or wrong workspace
// =============================================================================

test('AUD-785: formatBlackboardForSubagent falls back to active workspace task when direct scopeKey is expired or mismatched', () => {
  resetExecutionTracker();
  const wsA = makeTempDir('amr-w11-aud785-a-');
  const wsB = makeTempDir('amr-w11-aud785-b-');
  const trackerFile = path.join(process.env.TUNNEL_CACHE_DIR, 'execution-tracker.json');

  // Create a workspace-scoped default entry in wsA, then expire it on disk
  updateTaskBlackboard({
    workspaceRoot: wsA,
    conversationId: 'default',
    goal: 'Old expired workspace goal',
  });
  // Create a fresh active conversation in wsA
  updateTaskBlackboard({
    workspaceRoot: wsA,
    conversationId: 'cid-active-123',
    goal: 'Active workspace mission in wsA',
    activeContracts: ['runPipeline'],
  });
  // Create an active task under 'sub-shared-key' in wsB (different workspace)
  updateTaskBlackboard({
    workspaceRoot: wsB,
    conversationId: 'sub-shared-key',
    goal: 'Foreign workspace mission in wsB',
  });

  // Backdate the ws_<hash> entry beyond TTL_MS
  const raw = JSON.parse(fs.readFileSync(trackerFile, 'utf8'));
  const wsKey = Object.keys(raw.tasks).find((k) => k.startsWith('ws_'));
  assert.ok(wsKey, 'Expected ws_<hash> entry in tracker');
  raw.tasks[wsKey].ts = Date.now() - (TTL_MS + 60_000);
  fs.writeFileSync(trackerFile, JSON.stringify(raw), 'utf8');

  // Subagent spawned with conversationId='default' must skip expired ws_<hash> and find cid-active-123
  const subDefault = formatBlackboardForSubagent({
    workspaceRoot: wsA,
    conversationId: 'default',
    role: 'subagent',
  });
  assert.ok(subDefault.includes('Active workspace mission in wsA'), `Expected fallback to active task, got: ${subDefault}`);
  assert.ok(!subDefault.includes('Old expired workspace goal'));

  // Subagent whose direct conversationId belongs to another workspace (wsB) must fall back to wsA's active task
  const subMismatched = formatBlackboardForSubagent({
    workspaceRoot: wsA,
    conversationId: 'sub-shared-key',
    role: 'subagent',
  });
  assert.ok(subMismatched.includes('Active workspace mission in wsA'), `Expected fallback on ws mismatch, got: ${subMismatched}`);
  assert.ok(!subMismatched.includes('Foreign workspace mission in wsB'));

  // Standalone chat still must NOT receive cross-chat fallback
  const standaloneExpired = formatBlackboardForSubagent({
    workspaceRoot: wsA,
    conversationId: 'default',
    role: 'standalone',
  });
  assert.equal(standaloneExpired, '');
});

// =============================================================================
// AUD-786: Read-only/no-op crystallization and hint queries avoid lock & rewrite; mutations use bounded wait
// =============================================================================

test('AUD-786: getTaskCrystallizationSignals(consume:false) and no-op consume paths skip file lock and bound mutation wait', () => {
  resetExecutionTracker();
  const ws = makeTempDir('amr-w11-aud786-');
  const cid = 'cid-aud-786';
  const trackerFile = path.join(process.env.TUNNEL_CACHE_DIR, 'execution-tracker.json');
  const lockDir = `${trackerFile}.lock`;
  const fileA = path.join(ws, 'a.mjs');
  fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');

  // Create an overcoming barrier state, then consume hint so dirty === false
  recordTaskStep({ workspaceRoot: ws, conversationId: cid, filePath: fileA, verifyOk: false, errorText: 'err' });
  recordTaskStep({ workspaceRoot: ws, conversationId: cid, filePath: fileA, verifyOk: true });
  const initialHint = consumeTaskExecutionHint({ workspaceRoot: ws, conversationId: cid });
  assert.ok(initialHint.includes('a.mjs(✓)'));

  const beforeStat = fs.statSync(trackerFile);

  // Hold an active external lock on trackerFile with live PID so any lock attempt would block/fail
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'owner'), `${process.pid}:${Date.now()}:external`, 'utf8');

  try {
    // 1) consume:false must NOT touch the lock or rewrite the file
    const t0 = Date.now();
    const roSignals = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid, consume: false });
    assert.equal(roSignals.overcameBarrier, true);
    assert.equal(roSignals.recoveredFilesCount, 1);
    assert.ok(Date.now() - t0 < 200, 'Read-only crystallization query must not wait on lock');

    // 2) no-op consumeTaskExecutionHint (dirty === false) must NOT touch the lock
    const t1 = Date.now();
    const noOpHint = consumeTaskExecutionHint({ workspaceRoot: ws, conversationId: cid });
    assert.equal(noOpHint, '');
    assert.ok(Date.now() - t1 < 200, 'No-op consumeTaskExecutionHint must not wait on lock');

    // 3) consume:true when overcame === false (another clean-only conversation) must NOT touch the lock
    const t2 = Date.now();
    const noOpCrys = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: 'cid-missing', consume: true });
    assert.equal(noOpCrys.overcameBarrier, false);
    assert.ok(Date.now() - t2 < 200, 'No-op consume:true must not wait on lock');

    // File mtime must be untouched by all read-only / no-op queries
    const afterStat = fs.statSync(trackerFile);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'Read-only queries must not rewrite execution-tracker.json');

    // 4) Real mutation (consume:true with overcameBarrier === true) must fail fast with bounded wait (~300ms, not 5000ms)
    const t3 = Date.now();
    assert.throws(
      () => getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid, consume: true }),
      /lock|timeout/i
    );
    const lockElapsed = Date.now() - t3;
    assert.ok(lockElapsed < 2000, `Expected bounded lock wait (~300ms), took ${lockElapsed}ms`);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }

  // After lock is released, consume:true consumes overcameBarrier once
  const consumed = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid, consume: true });
  assert.equal(consumed.overcameBarrier, true);
  const second = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid, consume: true });
  assert.equal(second.overcameBarrier, false);
});

// =============================================================================
// AUD-794: Falsy nowMs (null/''/false/0) and out-of-range nowMs fall back to Date.now()
// =============================================================================

test('AUD-794: health-doctor resolves falsy and out-of-range nowMs safely instead of epoch 0 or RangeError', async () => {
  const ws = makeTempDir('amr-w11-aud794-ws-');
  const cacheDir = makeTempDir('amr-w11-aud794-cache-');
  const staleLock = path.join(cacheDir, 'old.lock');
  fs.writeFileSync(staleLock, '99999', 'utf8');
  const oldTime = new Date(Date.now() - 15 * 60 * 1000);
  fs.utimesSync(staleLock, oldTime, oldTime);

  const expiredWt = [{ id: 'wt-old', path: ws, exists: true, createdAt: Date.now() - 48 * 60 * 60 * 1000 }];

  for (const badNow of [null, '', '   ', false, true, 0, -1000, Number.NaN, Number.POSITIVE_INFINITY, 1e16]) {
    const diag = diagnoseRuntimeHealth({
      workspaceRoot: ws,
      cacheDir,
      worktrees: expiredWt,
      nowMs: badNow,
    });
    assert.equal(diag.ok, true);
    assert.notEqual(diag.checkedAt, '1970-01-01T00:00:00.000Z', `nowMs=${String(badNow)} must not resolve to epoch 0`);
    assert.equal(diag.checks.staleLocksCount, 1, `stale lock must be detected for nowMs=${String(badNow)}`);
    assert.equal(diag.checks.orphanWorktreesCount, 1, `expired worktree must be detected for nowMs=${String(badNow)}`);
  }

  // applyHealthDoctorFix must also handle falsy/out-of-range nowMs and still remove stale lock
  const fixRes = await applyHealthDoctorFix({
    fixAction: 'clean_stale_locks',
    workspaceRoot: ws,
    cacheDir,
    nowMs: '',
  });
  assert.equal(fixRes.ok, true);
  assert.equal(fixRes.applied, 1);
  assert.equal(fs.existsSync(staleLock), false, 'Stale lock must be cleaned when nowMs is empty string');

  // Explicit valid positive numeric string nowMs is still honored
  const explicitTs = Date.now() - 1000;
  const diagExplicit = diagnoseRuntimeHealth({
    workspaceRoot: ws,
    cacheDir,
    nowMs: String(explicitTs),
  });
  assert.equal(diagExplicit.checkedAt, new Date(explicitTs).toISOString());
});

// =============================================================================
// AUD-791: VRAM mismatch without installed fallback must report unhealthy and not auto-fix
// =============================================================================

test('AUD-791: diagnoseRuntimeHealth emits non-autofixable vram_mismatch when no fallback model is installed', async () => {
  const ws = makeTempDir('amr-w11-aud791-');
  const cacheDir = makeTempDir('amr-w11-aud791-cache-');

  const noFallbackGpu = {
    ollama: { installed: true, running: true },
    vramFit: {
      selectedChatFits: false,
      bestFallbackChatModel: '',
      needsModelDownload: true,
      recommendedPullModel: 'qwen3.5:4b',
      reasonRu: 'Модель превышает 6 ГБ VRAM',
      reasonEn: 'Selected model exceeds 6 GB VRAM cap',
    },
  };

  const diag = diagnoseRuntimeHealth({
    workspaceRoot: ws,
    cacheDir,
    state: { gpuEnabled: true, ramCacheEnabled: false },
    gpuStatus: noFallbackGpu,
  });

  assert.equal(diag.checks.vramFitOk, false);
  assert.equal(diag.healthy, false, 'healthy must be false when vramFitOk is false');
  assert.ok(diag.score < 100, `score must be < 100, got ${diag.score}`);
  const issue = diag.issues.find((i) => i.id === 'vram_mismatch');
  assert.ok(issue, 'Expected vram_mismatch issue even when bestFallbackChatModel is empty');
  assert.equal(issue.canAutoFix, false);
  assert.equal(issue.fixAction, '');
  assert.equal(issue.meta?.recommendedPullModel, 'qwen3.5:4b');
  assert.ok(issue.detailEn.includes('6 GB VRAM cap'));

  // Whitespace-only bestFallbackChatModel must also be treated as non-autofixable
  const wsOnlyDiag = diagnoseRuntimeHealth({
    workspaceRoot: ws,
    cacheDir,
    state: { gpuEnabled: true, ramCacheEnabled: false },
    gpuStatus: {
      ollama: { installed: true, running: true },
      vramFit: { selectedChatFits: false, bestFallbackChatModel: '   ', recommendedPullModel: 'gemma3:4b' },
    },
  });
  const wsOnlyIssue = wsOnlyDiag.issues.find((i) => i.id === 'vram_mismatch');
  assert.ok(wsOnlyIssue);
  assert.equal(wsOnlyIssue.canAutoFix, false);
  assert.equal(wsOnlyIssue.fixAction, '');

  // fix_all must skip non-autofixable vram_mismatch issues
  let saveCalled = false;
  const fixAllRes = await applyHealthDoctorFix({
    fixAction: 'fix_all',
    workspaceRoot: ws,
    cacheDir,
    state: { gpuEnabled: true, ramCacheEnabled: false },
    gpuStatus: noFallbackGpu,
    saveStateFn: () => {
      saveCalled = true;
    },
  });
  assert.equal(fixAllRes.ok, true);
  assert.equal(fixAllRes.applied, 0);
  assert.equal(saveCalled, false);
  assert.deepEqual(fixAllRes.log, []);
});

// =============================================================================
// AUD-792: applyHealthDoctorFix awaits async removeStaleItemFn without unhandled rejections
// =============================================================================

test('AUD-792: clean_stale_locks awaits async removeStaleItemFn rejections and boolean returns cleanly', async () => {
  const ws = makeTempDir('amr-w11-aud792-');
  const cacheDir = makeTempDir('amr-w11-aud792-cache-');
  const staleLock = path.join(cacheDir, 'async-locked.lock');
  fs.writeFileSync(staleLock, '12345', 'utf8');
  const oldTime = new Date(Date.now() - 15 * 60 * 1000);
  fs.utimesSync(staleLock, oldTime, oldTime);

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1) Async rejection with EPERM must be caught and counted as failed (not removed)
    const errRes = await applyHealthDoctorFix({
      fixAction: 'clean_stale_locks',
      workspaceRoot: ws,
      cacheDir,
      removeStaleItemFn: async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
      },
    });
    assert.equal(errRes.applied, 0);
    assert.equal(errRes.log[0]?.ok, false);
    assert.equal(errRes.log[0]?.removed, 0);
    assert.equal(errRes.log[0]?.failed, 1);

    // 2) Async rejection with ENOENT must be classified as already removed
    const enoentRes = await applyHealthDoctorFix({
      fixAction: 'clean_stale_locks',
      workspaceRoot: ws,
      cacheDir,
      removeStaleItemFn: async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
      },
    });
    assert.equal(enoentRes.applied, 1);
    assert.equal(enoentRes.log[0]?.ok, true);
    assert.equal(enoentRes.log[0]?.removed, 1);
    assert.equal(enoentRes.log[0]?.failed, 0);

    // 3) Async return false must not count as removed
    const falseRes = await applyHealthDoctorFix({
      fixAction: 'clean_stale_locks',
      workspaceRoot: ws,
      cacheDir,
      removeStaleItemFn: async () => false,
    });
    assert.equal(falseRes.applied, 0);
    assert.equal(falseRes.log[0]?.removed, 0);
    assert.equal(falseRes.log[0]?.failed, 0);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, `Unexpected unhandled rejections: ${unhandled.map(String).join(', ')}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// =============================================================================
// AUD-793: prune_orphan_worktrees surfaces partial failures and res.error even when pruned >= 1
// =============================================================================

test('AUD-793: prune_orphan_worktrees reports partial failures and explicit res.error when pruned >= 1', async () => {
  const ws = makeTempDir('amr-w11-aud793-');
  const cacheDir = makeTempDir('amr-w11-aud793-cache-');
  const orphans = [
    { id: 'wt-1', path: path.join(ws, 'missing-1'), exists: false },
    { id: 'wt-2', path: path.join(ws, 'missing-2'), exists: false },
    { id: 'wt-3', path: path.join(ws, 'missing-3'), exists: false },
  ];

  // 1) Partial prune without explicit res.error: 1 pruned, 2 failed -> ok: false
  const partialRes = await applyHealthDoctorFix({
    fixAction: 'prune_orphan_worktrees',
    workspaceRoot: ws,
    cacheDir,
    worktrees: orphans,
    pruneWorktreesFn: async () => ({ pruned: 1 }),
  });
  assert.equal(partialRes.applied, 1);
  assert.equal(partialRes.log[0]?.ok, false);
  assert.equal(partialRes.log[0]?.pruned, 1);
  assert.equal(partialRes.log[0]?.failed, 2);
  assert.match(partialRes.log[0]?.messageEn || '', /Partially pruned.*1.*failed: 2/i);

  // 2) Partial prune WITH explicit res.error -> ok: false and error surfaced
  const partialErrRes = await applyHealthDoctorFix({
    fixAction: 'prune_orphan_worktrees',
    workspaceRoot: ws,
    cacheDir,
    worktrees: orphans,
    pruneWorktreesFn: async () => ({ pruned: 1, error: 'EBUSY on wt-2' }),
  });
  assert.equal(partialErrRes.applied, 1);
  assert.equal(partialErrRes.log[0]?.ok, false);
  assert.equal(partialErrRes.log[0]?.pruned, 1);
  assert.equal(partialErrRes.log[0]?.failed, 2);
  assert.ok(partialErrRes.log[0]?.messageEn.includes('EBUSY on wt-2'));

  // 3) All pruned count met, but res.error is non-empty -> ok: false and error surfaced
  const warnErrRes = await applyHealthDoctorFix({
    fixAction: 'prune_orphan_worktrees',
    workspaceRoot: ws,
    cacheDir,
    worktrees: orphans,
    pruneWorktreesFn: async () => ({ pruned: 3, error: 'git worktree prune warning' }),
  });
  assert.equal(warnErrRes.log[0]?.ok, false);
  assert.equal(warnErrRes.log[0]?.pruned, 3);
  assert.equal(warnErrRes.log[0]?.failed, 0);
  assert.ok(warnErrRes.log[0]?.messageEn.includes('git worktree prune warning'));

  // 4) Full clean prune -> ok: true, pruned: 3, failed: 0
  const okRes = await applyHealthDoctorFix({
    fixAction: 'prune_orphan_worktrees',
    workspaceRoot: ws,
    cacheDir,
    worktrees: orphans,
    pruneWorktreesFn: async () => ({ pruned: 3 }),
  });
  assert.equal(okRes.applied, 1);
  assert.equal(okRes.log[0]?.ok, true);
  assert.equal(okRes.log[0]?.pruned, 3);
  assert.equal(okRes.log[0]?.failed, 0);
});
