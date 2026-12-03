import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

registerSuiteLifecycle(test);

import {
  advanceTaskProgressOnPreTool,
  dismissStaleChats,
  getTaskProgressSnapshot,
  initTaskProgressFromPrompt,
  resetTaskProgress,
} from '../core/task-progress.mjs';
import { loadPluginChangelog } from '../core/changelog-parser.mjs';

function withIsolatedCache(fn) {
  const prev = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w20-cache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    return fn(cacheDir);
  } finally {
    if (prev === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prev;
  }
}

async function withIsolatedCacheAsync(fn) {
  const prev = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w20-cache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    return await fn(cacheDir);
  } finally {
    if (prev === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prev;
  }
}

function writeTranscript(brainDir, cid, entries, mtimeDate = null) {
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const trPath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(trPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  if (mtimeDate) {
    fs.utimesSync(trPath, mtimeDate, mtimeDate);
  }
  return trPath;
}

test('AUD-647: 2-step chat with both editedFiles and ranTestLabel does not ping-pong slot 1 or stay immortal', () => {
  withIsolatedCache((cacheDir) => {
    const ws = makeTempDir('amr-aud647-ws-');
    const brainDir = makeTempDir('amr-aud647-brain-');
    const cid = '11111111-aaaa-4444-bbbb-111111111111';
    const progressFile = path.join(cacheDir, 'task-progress.json');

    const t0 = Date.now() - 10_000;
    const tPath = writeTranscript(
      brainDir,
      cid,
      [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'Check demo module and run tests' },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'edit_file', args: { Path: path.join(ws, 'core', 'demo.mjs') } },
            { name: 'run_command', args: { CommandLine: 'node --test tests/demo.test.mjs' } },
          ],
        },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok 1 - demo' },
      ],
      new Date(t0)
    );

    const init = initTaskProgressFromPrompt({
      conversationId: cid,
      workspaceRoot: ws,
      transcriptPath: tPath,
      userPrompt: 'Explain core/demo.mjs',
      grade: 'S',
      isReadOnlyQuestion: true,
      brainDirs: [brainDir],
    });
    assert.equal(init.steps.length, 2, 'Read-only chat must start with 2 default steps');

    // Backdate initial chat.updatedAt to t0 so transcript activity timestamp is clean
    const rawInit = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    rawInit.chats[cid].updatedAt = t0;
    fs.writeFileSync(progressFile, JSON.stringify(rawInit, null, 2), 'utf8');

    // Poll 1: applies live signals once (slot 1 becomes test step)
    const snap1 = getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [brainDir], now: t0 + 1000 });
    const chat1 = snap1.activeChats.find((c) => c.conversationId === cid);
    assert.ok(chat1, 'Chat should still be active on poll 1');
    assert.equal(chat1.steps.length, 2);
    assert.equal(chat1.steps[1].kind, 'test');

    const rawAfterPoll1 = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    const updatedAfterPoll1 = rawAfterPoll1.chats[cid].updatedAt;
    const pastMtime = new Date(t0 - 5000);
    fs.utimesSync(progressFile, pastMtime, pastMtime);

    // Poll 2: identical transcript must NOT trigger ping-pong dirty write or bump updatedAt
    const snap2 = getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [brainDir], now: t0 + 5000 });
    const chat2 = snap2.activeChats.find((c) => c.conversationId === cid);
    assert.ok(chat2, 'Chat should remain active on poll 2');
    const stAfterPoll2 = fs.statSync(progressFile);
    assert.equal(
      Math.round(stAfterPoll2.mtimeMs),
      Math.round(pastMtime.getTime()),
      'Poll 2 must not rewrite task-progress.json when transcript signals did not change'
    );
    const rawAfterPoll2 = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    assert.equal(rawAfterPoll2.chats[cid].updatedAt, updatedAfterPoll1, 'Poll 2 must not bump chat.updatedAt');

    // Poll 3 after STALE_RUNNING_TTL_MS (>4m): chat must expire to idle (not remain immortal)
    const snap3 = getTaskProgressSnapshot({
      workspaceRoot: ws,
      brainDirs: [brainDir],
      now: t0 + 5 * 60 * 1000,
    });
    assert.equal(
      snap3.activeChats.some((c) => c.conversationId === cid),
      false,
      'Stale 2-step chat must expire to idle after TTL'
    );
  });
});

test('AUD-645: evaluateParentSubagentTermination resolves spawnedSubagentRoles for default author workers and avoids dirty-write loop', () => {
  withIsolatedCache((cacheDir) => {
    const ws = makeTempDir('amr-aud645-ws-');
    const brainDir = makeTempDir('amr-aud645-brain-');
    const progressFile = path.join(cacheDir, 'task-progress.json');
    const coordCid = '22222222-aaaa-4444-bbbb-222222222221';
    const monitorCid = '22222222-aaaa-4444-bbbb-222222222222';
    const coderCid = '22222222-aaaa-4444-bbbb-222222222223';
    const steadyAuthorCid = '22222222-aaaa-4444-bbbb-222222222224';

    const coordPath = writeTranscript(brainDir, coordCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'Run swarm audit' },
      { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"status":"added","name":"monitor","conversation_id":"${monitorCid}"}` },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"status":"added","name":"coder-1","conversation_id":"${coderCid}"}` },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'swarm', args: { action: 'kill', name: 'coder' } },
          { name: 'post_message', args: { text: '[done] All work merged and verified.' } },
        ],
      },
    ]);

    // Worker transcripts without explicit @name in SYSTEM_MESSAGE so their initial roleLabel falls back to 'author'
    const monitorPath = writeTranscript(brainDir, monitorCid, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=${coordCid} content=[swarm] new board message #1` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: 'core/task-progress.mjs' } }] },
    ]);
    const coderPath = writeTranscript(brainDir, coderCid, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=${coordCid} content=[swarm] new board message #2` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: 'core/changelog-parser.mjs' } }] },
    ]);
    const steadyPath = writeTranscript(brainDir, steadyAuthorCid, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=${coordCid} content=[swarm] new board message #3` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: 'core/safe-json.mjs' } }] },
    ]);

    initTaskProgressFromPrompt({
      conversationId: coordCid,
      workspaceRoot: ws,
      transcriptPath: coordPath,
      userPrompt: 'Run swarm audit',
      grade: 'XL',
      brainDirs: [brainDir],
    });

    // Seed all three workers with default fallback roleLabel: 'author' (matching swarm-controller default)
    for (const [subCid, subPath] of [
      [monitorCid, monitorPath],
      [coderCid, coderPath],
      [steadyAuthorCid, steadyPath],
    ]) {
      advanceTaskProgressOnPreTool({
        conversationId: subCid,
        workspaceRoot: path.join(ws, '.gemini', 'antigravity', 'worktrees', coordCid, `worker-${subCid.slice(-4)}`),
        transcriptPath: subPath,
        toolName: 'read_file',
        filePath: 'core/task-progress.mjs',
        swarmRole: 'swarm_worker',
        swarmWorkerKind: 'author',
        brainDirs: [brainDir],
      });
    }

    // Explicitly ensure roleLabel is 'author' and parentConversationId is coordCid on disk
    const seeded = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    for (const subCid of [monitorCid, coderCid, steadyAuthorCid]) {
      seeded.chats[subCid].isSubagent = true;
      seeded.chats[subCid].agentKind = 'swarm_worker';
      seeded.chats[subCid].parentConversationId = coordCid;
      seeded.chats[subCid].roleLabel = 'author';
    }
    fs.writeFileSync(progressFile, JSON.stringify(seeded, null, 2), 'utf8');

    const t1 = Date.now() + 200;
    const snap1 = getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [brainDir], now: t1 });
    const after1 = JSON.parse(fs.readFileSync(progressFile, 'utf8'));

    assert.equal(after1.chats[monitorCid].roleLabel, 'monitor', 'monitor worker must adopt roleLabel from parent spawnedSubagentRoles');
    assert.equal(after1.chats[monitorCid].status, 'completed', 'monitor worker must terminate when coordinatorPostedDone is true');
    assert.equal(after1.chats[coderCid].roleLabel, 'coder-1', 'coder-1 worker must adopt roleLabel from parent spawnedSubagentRoles');
    assert.equal(after1.chats[coderCid].status, 'completed', 'coder-1 worker must terminate when killedSwarmNames includes coder');
    assert.equal(after1.chats[steadyAuthorCid].status, 'running', 'Unkilled author worker must remain running');

    // Second poll: steadyAuthorCid still has roleLabel === 'author' and must NOT cause infinite dirty rewrites
    const pastMtime = new Date(Date.now() - 10_000);
    fs.utimesSync(progressFile, pastMtime, pastMtime);
    getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [brainDir], now: t1 + 500 });
    const stAfterSecondPoll = fs.statSync(progressFile);
    assert.equal(
      Math.round(stAfterSecondPoll.mtimeMs),
      Math.round(pastMtime.getTime()),
      'Steady author worker must not trigger repeated dirty writes on every poll'
    );
    assert.ok(snap1.activeChats.length >= 1);
  });
});

test('AUD-649: getTaskProgressSnapshot bounds lock contention wait and avoids same-ms lost-update and duplicate-key merge races', async () => {
  await withIsolatedCacheAsync(async (cacheDir) => {
    const ws = makeTempDir('amr-aud649-ws-');
    const progressFile = path.join(cacheDir, 'task-progress.json');
    const lockDir = `${progressFile}.lock`;
    const cidA = '33333333-aaaa-4444-bbbb-333333333331';
    const cidStale = '33333333-aaaa-4444-bbbb-333333333332';
    const cidB = '33333333-aaaa-4444-bbbb-333333333333';

    // Part A: Lock contention must be bounded (~350ms), never blocking the event loop for 5000ms
    const nowA = Date.now();
    fs.writeFileSync(
      progressFile,
      JSON.stringify({
        version: '4.12.2',
        activeConversationId: cidStale,
        workspaceRoot: ws,
        projectName: path.basename(ws),
        status: 'running',
        percent: 30,
        chats: {
          [cidStale]: {
            conversationId: cidStale,
            projectName: path.basename(ws),
            workspaceRoot: ws,
            status: 'running',
            percent: 30,
            currentStep: 1,
            totalSteps: 3,
            steps: [],
            updatedAt: nowA - 10 * 60 * 1000, // stale -> forces dirty = true
          },
        },
        chatRegistry: {},
        updatedAt: nowA - 10 * 60 * 1000,
      }),
      'utf8'
    );
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner'), `${process.pid}:${Date.now()}:active-holder`, 'utf8');
    let elapsedMs = 0;
    try {
      const start = Date.now();
      getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [], now: nowA });
      elapsedMs = Date.now() - start;
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
    assert.ok(elapsedMs < 1500, `Expected bounded lock wait (<1500ms, maxWaitMs:350), got ${elapsedMs}ms`);

    // Part B: Same-ms concurrent update + un-normalized key in latestChats + activeCid sweep
    const sameTs = Date.now();
    const initialDoc = {
      version: '4.12.2',
      activeConversationId: cidA,
      workspaceRoot: ws,
      projectName: path.basename(ws),
      status: 'running',
      percent: 25,
      chats: {
        [cidA]: {
          conversationId: cidA,
          projectName: path.basename(ws),
          workspaceRoot: ws,
          status: 'running',
          percent: 25,
          highWaterPercent: 25,
          currentStep: 1,
          totalSteps: 3,
          stepTitle: 'Initial step',
          steps: [],
          startedAt: sameTs - 1000,
          updatedAt: sameTs,
        },
        [cidStale]: {
          conversationId: cidStale,
          projectName: path.basename(ws),
          workspaceRoot: ws,
          status: 'running',
          percent: 20,
          currentStep: 1,
          totalSteps: 3,
          steps: [],
          startedAt: sameTs - 10 * 60 * 1000,
          updatedAt: sameTs - 10 * 60 * 1000, // stale -> forces dirty = true write-back
        },
      },
      chatRegistry: {},
      updatedAt: sameTs,
    };
    fs.writeFileSync(progressFile, JSON.stringify(initialDoc, null, 2), 'utf8');

    // Hold lock from a Worker thread while main thread enters getTaskProgressSnapshot,
    // then perform a same-ms hook write + un-normalized key write and release the lock.
    const sab = new SharedArrayBuffer(8);
    const signal = new Int32Array(sab);
    const workerCode = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { workerData } = require('node:worker_threads');
      const { progressFile, lockDir, cidA, cidB, ws, sameTs, sab } = workerData;
      const sig = new Int32Array(sab);
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, 'owner'), process.pid + ':' + Date.now() + ':worker', 'utf8');
      Atomics.store(sig, 0, 1);
      Atomics.notify(sig, 0);
      // Give main thread ~60ms to read initialDoc and block on updateJsonAtomicSync lock
      Atomics.wait(sig, 1, 0, 60);
      const cur = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      // 1) Same-ms hook update on cidA (identical updatedAt === sameTs!)
      cur.chats[cidA].percent = 84;
      cur.chats[cidA].highWaterPercent = 84;
      cur.chats[cidA].stepTitle = 'Hook same-ms edit';
      // 2) Un-normalized duplicate key alongside cidA + new un-normalized key cidB__deadbeef
      cur.chats[cidB + '__deadbeef'] = {
        conversationId: cidB + '__deadbeef',
        projectName: require('node:path').basename(ws),
        workspaceRoot: ws,
        status: 'running',
        percent: 55,
        highWaterPercent: 55,
        currentStep: 2,
        totalSteps: 3,
        stepTitle: 'Concurrent chat B',
        steps: [],
        startedAt: sameTs,
        updatedAt: sameTs,
      };
      fs.writeFileSync(progressFile, JSON.stringify(cur, null, 2), 'utf8');
      fs.rmSync(lockDir, { recursive: true, force: true });
    `;
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { progressFile, lockDir, cidA, cidB, ws, sameTs, sab },
    });
    const workerExitPromise = new Promise((resolve, reject) => {
      worker.once('exit', () => resolve());
      worker.once('error', reject);
    });
    Atomics.wait(signal, 0, 0, 2000);

    try {
      const mergedSnap = getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [], now: sameTs + 500 });
      await workerExitPromise;

      const persisted = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      assert.equal(persisted.chats[cidA]?.percent, 84, 'Same-ms concurrent hook update on cidA must not be clobbered');
      assert.equal(persisted.chats[cidA]?.stepTitle, 'Hook same-ms edit');
      assert.equal(Object.hasOwn(persisted.chats, `${cidB}__deadbeef`), false, 'Un-normalized key must not be persisted');
      assert.ok(persisted.chats[cidB], 'Normalized cidB must be preserved');
      assert.equal(persisted.chats[cidB].conversationId, cidB);
      assert.ok(mergedSnap.activeChats.some((c) => c.conversationId === cidA && c.percent === 84));
      assert.ok(mergedSnap.activeChats.some((c) => c.conversationId === cidB));
    } finally {
      await worker.terminate().catch(() => {});
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  });
});

test('AUD-648: dismissStaleChats preserves surviving active chat on disk for Floating HUD and dismisses grandchild subagents & un-normalized keys', () => {
  withIsolatedCache((cacheDir) => {
    const ws = makeTempDir('amr-aud648-ws-');
    const progressFile = path.join(cacheDir, 'task-progress.json');
    const chatA = '44444444-aaaa-4444-bbbb-444444444441';
    const chatB = '44444444-aaaa-4444-bbbb-444444444442';
    const sub1 = '44444444-aaaa-4444-bbbb-444444444443';
    const sub2Grandchild = '44444444-aaaa-4444-bbbb-444444444444';
    const now = Date.now();
    const proj = path.basename(ws);

    const doc = {
      version: '4.12.2',
      activeConversationId: chatA,
      workspaceRoot: ws,
      projectName: proj,
      status: 'running',
      percent: 40,
      currentStep: 2,
      totalSteps: 3,
      stepTitle: 'Chat A working',
      formattedText: 'Этап 2 из 3 · Chat A working',
      inFlightTool: true,
      inFlightToolName: 'edit_file',
      activeChats: [],
      activeProjects: [{ projectName: proj, status: 'running' }],
      recentProjects: [{ projectName: proj, status: 'running' }],
      chats: {
        [`${chatA}__cafe1234`]: {
          conversationId: `${chatA}__cafe1234`,
          chatNumber: 1,
          projectName: proj,
          workspaceRoot: ws,
          isSubagent: false,
          status: 'running',
          percent: 40,
          highWaterPercent: 40,
          currentStep: 2,
          totalSteps: 3,
          stepTitle: 'Chat A working',
          formattedText: 'Этап 2 из 3 · Chat A working',
          steps: [],
          inFlightTool: true,
          inFlightToolName: 'edit_file',
          startedAt: now - 5000,
          updatedAt: now - 500,
        },
        [sub1]: {
          conversationId: sub1,
          projectName: proj,
          workspaceRoot: ws,
          isSubagent: true,
          parentConversationId: `${chatA}__cafe1234`,
          status: 'running',
          percent: 50,
          currentStep: 1,
          totalSteps: 2,
          stepTitle: 'Child subagent',
          steps: [],
          startedAt: now - 4000,
          updatedAt: now - 400,
        },
        [sub2Grandchild]: {
          conversationId: sub2Grandchild,
          projectName: proj,
          workspaceRoot: ws,
          isSubagent: true,
          parentConversationId: sub1,
          status: 'running',
          percent: 60,
          currentStep: 1,
          totalSteps: 2,
          stepTitle: 'Grandchild subagent',
          steps: [],
          startedAt: now - 3000,
          updatedAt: now - 300,
        },
        [chatB]: {
          conversationId: chatB,
          chatNumber: 2,
          projectName: proj,
          workspaceRoot: ws,
          isSubagent: false,
          status: 'running',
          percent: 72,
          highWaterPercent: 72,
          currentStep: 2,
          totalSteps: 3,
          stepTitle: 'Chat B running',
          formattedText: 'Этап 2 из 3 · Chat B running',
          steps: [],
          inFlightTool: false,
          startedAt: now - 2000,
          updatedAt: now - 100,
        },
      },
      chatRegistry: {},
      updatedAt: now - 100,
    };
    fs.writeFileSync(progressFile, JSON.stringify(doc, null, 2), 'utf8');

    const res = dismissStaleChats({
      conversationId: chatA,
      workspaceRoot: ws,
      brainDirs: [],
      now,
    });

    // Read directly from disk (the exact file Floating HUD polls)
    const persisted = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    assert.equal(persisted.status, 'running', 'Disk status must reflect surviving chatB (not idle)');
    assert.equal(persisted.percent, 72, 'Disk percent must reflect surviving chatB (not 0)');
    assert.equal(persisted.activeConversationId, chatB, 'Disk activeConversationId must switch to surviving chatB');
    assert.equal(persisted.activeChats.length, 1, 'Disk activeChats must contain only surviving chatB');
    assert.equal(persisted.activeChats[0].conversationId, chatB);
    assert.equal(persisted.chats[chatA]?.status, 'idle', 'Normalized chatA must be dismissed');
    assert.equal(persisted.chats[sub1]?.status, 'idle', 'Direct child subagent must be dismissed');
    assert.equal(persisted.chats[sub2Grandchild]?.status, 'idle', 'Grandchild subagent (depth 2) must also be dismissed');
    assert.equal(Object.hasOwn(persisted.chats, `${chatA}__cafe1234`), false, 'Un-normalized key must be normalized');

    // Subsequent snapshot must NOT resurrect chatA via grandchild subagent
    const followUp = getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [], now: now + 500 });
    assert.equal(followUp.activeChats.length, 1);
    assert.equal(followUp.activeChats[0].conversationId, chatB);
    assert.equal(res.activeChats.length, 1);
  });
});

test('AUD-710: loadPluginChangelog ignores already-installed, older, failed, or non-update remoteRelease and sets semver on genuine updates', () => {
  // 1) Lagging CHANGELOG.md (4.12.1) while running 4.12.2
  const laggingRoot = makeTempDir('amr-aud710-lag-');
  fs.writeFileSync(path.join(laggingRoot, 'package.json'), JSON.stringify({ name: 'test-plugin', version: '4.12.2' }), 'utf8');
  fs.writeFileSync(
    path.join(laggingRoot, 'CHANGELOG.md'),
    '# Changelog\n\n## [4.12.1] — 2026-11-20\n### Fixed\n- Older fix\n',
    'utf8'
  );

  // Routine checkForPluginUpdate response with updateAvailable: false
  const noUpdateRes = loadPluginChangelog({
    pluginRoot: laggingRoot,
    lang: 'en',
    currentVersion: '4.12.2',
    remoteRelease: { ok: true, updateAvailable: false, latestVersion: '4.12.2', releaseNotes: '### Fixed\n- Same version' },
  });
  assert.equal(noUpdateRes.versions.length, 1, 'updateAvailable:false must not prepend already-installed version');
  assert.equal(noUpdateRes.versions.some((v) => v.isRemotePending), false);

  // Same installed version even if updateAvailable flag is omitted
  const sameVerRes = loadPluginChangelog({
    pluginRoot: laggingRoot,
    lang: 'en',
    currentVersion: '4.12.2',
    remoteRelease: { ok: true, latestVersion: '4.12.2' },
  });
  assert.equal(sameVerRes.versions.length, 1, 'remoteVer === currentVersion must not prepend as pending update');

  // Local dev build ahead of remote release
  const devBuildRes = loadPluginChangelog({
    pluginRoot: laggingRoot,
    lang: 'en',
    currentVersion: '4.13.0',
    remoteRelease: { ok: true, latestVersion: '4.12.2' },
  });
  assert.equal(devBuildRes.versions.length, 1, 'Older remoteVer than local dev build must not prepend');

  // Failed or skipped remote check
  const failedRes = loadPluginChangelog({
    pluginRoot: laggingRoot,
    lang: 'en',
    currentVersion: '4.12.2',
    remoteRelease: { ok: false, latestVersion: '4.99.0' },
  });
  assert.equal(failedRes.versions.length, 1, 'ok:false remoteRelease must be ignored');

  const skippedRes = loadPluginChangelog({
    pluginRoot: laggingRoot,
    lang: 'en',
    currentVersion: '4.12.2',
    remoteRelease: { ok: true, skipped: true, latestVersion: '4.99.0' },
  });
  assert.equal(skippedRes.versions.length, 1, 'skipped:true remoteRelease must be ignored');

  // 2) Empty CHANGELOG.md (topLocalVer === '0.0.0') must still reject already-installed remoteRelease
  const emptyRoot = makeTempDir('amr-aud710-empty-');
  fs.writeFileSync(path.join(emptyRoot, 'package.json'), JSON.stringify({ name: 'test-plugin', version: '4.12.2' }), 'utf8');
  fs.writeFileSync(path.join(emptyRoot, 'CHANGELOG.md'), '# Changelog\n\nNo releases yet.\n', 'utf8');
  const emptySameVer = loadPluginChangelog({
    pluginRoot: emptyRoot,
    lang: 'en',
    currentVersion: '4.12.2',
    remoteRelease: { ok: true, updateAvailable: false, latestVersion: '4.12.2' },
  });
  assert.equal(emptySameVer.versions.length, 0, 'Empty changelog must not prepend already-installed version as pending');

  // 3) Genuine newer update MUST be prepended with semver, isCurrent: false, isRemotePending: true
  const genuineUpdate = loadPluginChangelog({
    pluginRoot: laggingRoot,
    lang: 'en',
    currentVersion: '4.12.2',
    remoteRelease: {
      ok: true,
      updateAvailable: true,
      latestVersion: 'v4.13.0',
      releaseNotes: '### Added\n- **New Feature**: real update',
      publishedAt: '2026-12-03T00:00:00Z',
    },
  });
  assert.equal(genuineUpdate.versions.length, 2);
  assert.equal(genuineUpdate.versions[0].version, '4.13.0');
  assert.equal(genuineUpdate.versions[0].semver, '4.13.0');
  assert.equal(genuineUpdate.versions[0].isCurrent, false);
  assert.equal(genuineUpdate.versions[0].isRemotePending, true);
});
