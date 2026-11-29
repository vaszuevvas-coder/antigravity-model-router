import { registerSuiteLifecycle, makeTempDir, ROOT_DIR, SUITE_CACHE_DIR } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  handlePostInvocation,
  handlePreToolUse,
  handleStop,
  recordTurnCriticalCheck,
} from '../core/hook-runner.mjs';
import { recordSessionFileStubs, clearSessionFileStubs } from '../core/completion-gates.mjs';

const tempDirs = [];
registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      for (const dir of tempDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
      }
    },
  ],
});

test('Stage 1.1: hooks.json registers PostInvocation with timeout 5', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'hooks.json'), 'utf8'));
  const postInv = hooksJson?.['model-router-engine']?.PostInvocation;
  assert.ok(Array.isArray(postInv) && postInv.length > 0, 'PostInvocation hook entry must exist');
  assert.equal(postInv[0].command, 'node ./core/hook-runner.mjs PostInvocation');
  assert.equal(postInv[0].timeout, 5);
});

test('Stage 1.2: handleStop returns {} immediately when continuationActive is true', async () => {
  const wsDir = makeTempDir('amr-v412-stop-');
  tempDirs.push(wsDir);
  const stubFile = path.join(wsDir, 'sample.mjs');
  fs.writeFileSync(stubFile, 'export function a() {\n  // TODO: finish\n  return 1;\n}\n', 'utf8');

  const convoId = `stop-guard-${process.pid}-${Date.now()}`;
  recordSessionFileStubs({
    conversationId: convoId,
    workspaceRoot: wsDir,
    filePath: stubFile,
    issues: [{ line: 2, kind: 'todo_stub', excerpt: '// TODO: finish' }],
  });

  try {
    const resCont = await handleStop(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        continuationActive: true,
        fullyIdle: true,
      },
      { completionGates: true, sessionHandoff: false, uiLanguage: 'ru' }
    );
    assert.deepEqual(resCont, {});
  } finally {
    clearSessionFileStubs({ conversationId: convoId, filePath: stubFile });
  }
});

test('Stage 1.3: PostInvocation is fast (<20ms), ignores read-only turns, and caps force_continue at <=1 per turn', () => {
  const wsDir = makeTempDir('amr-v412-postinv-');
  tempDirs.push(wsDir);
  const targetFile = path.join(wsDir, 'mod.mjs');
  fs.writeFileSync(targetFile, 'export const ok = 1;\n', 'utf8');

  // 1) Read-only / clean turn -> {} in <20ms
  const t0 = performance.now();
  const readOnlyRes = handlePostInvocation(
    { conversationId: 'conv-ro', workspacePaths: [wsDir], turnId: 'turn-ro-1' },
    { uiLanguage: 'ru' }
  );
  const elapsedMs = performance.now() - t0;
  assert.deepEqual(readOnlyRes, {});
  assert.ok(elapsedMs < 20, `Read-only PostInvocation must be <20ms, got ${elapsedMs.toFixed(2)}ms`);

  // 2) Critical LSP error in current turn -> 1st call returns force_continue, 2nd call in same turn returns {}
  const convoId = `conv-lsp-${process.pid}-${Date.now()}`;
  const turnKey = 'turn-1';
  recordTurnCriticalCheck({
    conversationId: convoId,
    turnKey,
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'lsp',
    summary: 'TS2304: Cannot find name missingSymbol',
    ok: false,
  });

  const t1 = performance.now();
  const firstPost = handlePostInvocation(
    { conversationId: convoId, workspacePaths: [wsDir], turnId: turnKey },
    { uiLanguage: 'ru' }
  );
  const hitElapsedMs = performance.now() - t1;
  assert.equal(firstPost.terminationBehavior, 'force_continue');
  assert.match(firstPost.systemMessage, /PostInvocation Guard/);
  assert.match(firstPost.systemMessage, /TS2304/);
  assert.ok(hitElapsedMs < 20, `Critical PostInvocation must be <20ms, got ${hitElapsedMs.toFixed(2)}ms`);

  const secondSameTurn = handlePostInvocation(
    { conversationId: convoId, workspacePaths: [wsDir], turnId: turnKey },
    { uiLanguage: 'ru' }
  );
  assert.deepEqual(secondSameTurn, {}, 'Must enforce <= 1 force_continue per conversationId + turn');

  // 3) continuationActive === true also returns {} even on a new turn with an error
  recordTurnCriticalCheck({
    conversationId: convoId,
    turnKey: 'turn-2',
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'lsp',
    summary: 'Still broken',
    ok: false,
  });
  const contGuard = handlePostInvocation(
    { conversationId: convoId, workspacePaths: [wsDir], turnId: 'turn-2', continuationActive: true },
    { uiLanguage: 'ru' }
  );
  assert.deepEqual(contGuard, {});

  // 4) Fixing error (ok: true) clears critical error -> returns {}
  recordTurnCriticalCheck({
    conversationId: convoId,
    turnKey: 'turn-2',
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'all',
    ok: true,
  });
  const afterFix = handlePostInvocation(
    { conversationId: convoId, workspacePaths: [wsDir], turnId: 'turn-2' },
    { uiLanguage: 'ru' }
  );
  assert.deepEqual(afterFix, {});

  // 5) Shadow Guard disk health alert matched to edited file in current turn
  const sgConvo = `conv-sg-${process.pid}-${Date.now()}`;
  const sgTurn = 'turn-sg-1';
  recordTurnCriticalCheck({
    conversationId: sgConvo,
    turnKey: sgTurn,
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'all',
    ok: true,
  });
  const absWs = path.resolve(wsDir);
  const wsKey = process.platform === 'win32' ? absWs.toLowerCase() : absWs;
  fs.writeFileSync(
    path.join(SUITE_CACHE_DIR, 'sentinel-health.json'),
    JSON.stringify({
      workspaces: {
        [wsKey]: {
          status: 'error',
          errorCount: 1,
          lastRunAt: new Date().toISOString(),
          issues: [{ severity: 'error', file: 'mod.mjs', type: 'arity_mismatch', detail: 'Expected 2 args, got 1' }],
        },
      },
    }),
    'utf8'
  );
  const sgRes1 = handlePostInvocation(
    { conversationId: sgConvo, workspacePaths: [wsDir], turnId: sgTurn },
    { uiLanguage: 'en' }
  );
  assert.equal(sgRes1.terminationBehavior, 'force_continue');
  assert.match(sgRes1.systemMessage, /shadow_guard/);
  const sgRes2 = handlePostInvocation(
    { conversationId: sgConvo, workspacePaths: [wsDir], turnId: sgTurn },
    { uiLanguage: 'en' }
  );
  assert.deepEqual(sgRes2, {});

  // 6) Subprocess CLI smoke check for PostInvocation
  const cliRes = spawnSync(process.execPath, [path.join(ROOT_DIR, 'core', 'hook-runner.mjs'), 'PostInvocation'], {
    input: JSON.stringify({ conversationId: 'cli-ro', workspacePaths: [wsDir], turnId: 'cli-1' }),
    encoding: 'utf8',
    env: { ...process.env, TUNNEL_CACHE_DIR: SUITE_CACHE_DIR },
    timeout: 4000,
  });
  assert.equal(cliRes.status, 0);
  assert.deepEqual(JSON.parse(cliRes.stdout.trim()), {});
});

test('Stage 1.4: PreToolUse.overwrite caps unbounded read_file on >300L files and leaves run_command untouched', async () => {
  const wsDir = makeTempDir('amr-v412-readcap-');
  tempDirs.push(wsDir);
  const bigFile = path.join(wsDir, 'big.mjs');
  const smallFile = path.join(wsDir, 'small.mjs');
  const envFile = path.join(wsDir, '.env');

  fs.writeFileSync(bigFile, Array.from({ length: 340 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n', 'utf8');
  fs.writeFileSync(smallFile, 'export const small = true;\n'.repeat(20), 'utf8');
  fs.writeFileSync(envFile, 'API_KEY=secret\n', 'utf8');

  const convoId = `conv-readcap-${process.pid}-${Date.now()}`;
  const hookState = { securityGuard: true, readDedup: true, uiLanguage: 'ru' };

  // 1) Unbounded read_file on >300L file -> allow + overwrite { StartLine: 1, EndLine: 150 } + systemMessage
  const bigRes = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolCall: { name: 'read_file', args: { Path: bigFile } },
    },
    hookState
  );
  assert.equal(bigRes.decision, 'allow');
  assert.deepEqual(bigRes.overwrite, { StartLine: 1, EndLine: 150 });
  assert.match(bigRes.systemMessage, /ram_slice/);

  // 2) Follow-up explicit range L151-L300 must succeed without overwrite and without readDedup false block
  const followUpRes = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolCall: { name: 'read_file', args: { Path: bigFile, StartLine: 151, EndLine: 300 } },
    },
    hookState
  );
  assert.equal(followUpRes.decision, 'allow');
  assert.equal(followUpRes.overwrite, undefined);

  // 3) Small <=300L file -> allow without overwrite
  const smallRes = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolCall: { name: 'read_file', args: { Path: smallFile } },
    },
    hookState
  );
  assert.equal(smallRes.decision, 'allow');
  assert.equal(smallRes.overwrite, undefined);

  // 4) Sensitive .env still denied by Security Guard before overwrite logic
  const envRes = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolCall: { name: 'read_file', args: { Path: envFile } },
    },
    hookState
  );
  assert.equal(envRes.decision, 'deny');

  // 5) run_command must never get overwrite
  const cmdRes = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    },
    hookState
  );
  assert.equal(cmdRes.decision, 'allow');
  assert.equal(cmdRes.overwrite, undefined);
});
