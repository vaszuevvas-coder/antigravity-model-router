import { registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

import { CpuWorkerPool, shutdownCpuPool } from '../core/cpu-worker-pool.mjs';
import {
  cleanupDaemonFile,
  dispatchIpcRoute,
  executeMcpTool,
  getDaemonTimersCountForTest,
  getRegisteredWorkspacesSnapshotForTest,
  handleMcpDaemonExit,
  registerDaemonWorkspace,
  runMcpAsyncJobSubprocess,
} from '../core/ram-memory-mcp.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { BackgroundSentinel } from '../core/background-sentinel.mjs';
import {
  postRamDaemonJson,
  prioritizeRamDaemonCandidates,
  readRamDaemonCandidates,
} from '../sidecars/panel/lib/panel-state-skills.mjs';

registerSuiteLifecycle(test, { cleanupFns: [shutdownCpuPool] });

function makeMockWorker({ terminateDelayMs = 0, onTerminate = null } = {}) {
  const emitter = new EventEmitter();
  emitter.terminated = false;
  emitter.terminateCalls = 0;
  emitter.ref = () => {};
  emitter.unref = () => {};
  emitter.postMessage = () => {};
  emitter.terminate = () => {
    emitter.terminateCalls += 1;
    if (onTerminate) onTerminate();
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        emitter.terminated = true;
        resolve(0);
      }, terminateDelayMs);
      t.unref?.();
    });
  };
  return emitter;
}

// ============================================================================
// Step 1: core/cpu-worker-pool.mjs (AUD-023, AUD-024, AUD-025, SEAM-008)
// ============================================================================

test('AUD-023: cancelBatch awaits removeSlot worker termination on timeout and error', async () => {
  const pool = new CpuWorkerPool();
  const timedOutWorker = makeMockWorker({ terminateDelayMs: 60 });
  const siblingWorker = makeMockWorker({ terminateDelayMs: 10 });

  const slots = [
    { worker: timedOutWorker, busy: false, currentJob: null, jobTimer: null, lastUsedAt: Date.now() },
    { worker: siblingWorker, busy: false, currentJob: null, jobTimer: null, lastUsedAt: Date.now() },
  ];
  let spawnIdx = 0;
  pool.spawnSlot = () => {
    const s = slots[spawnIdx++];
    pool.slots.push(s);
    return s;
  };

  const batchState = { cancelled: false, error: null, terminatePromise: null, extraTerminations: [] };
  const p1 = pool.submit('syntaxCheckBatch', ['a'], 2, 35, batchState);
  const p2 = pool.submit('syntaxCheckBatch', ['b'], 2, 5000, batchState);
  p1.catch(() => {});
  p2.catch(() => {});

  // Wait for p1 timeout to trigger removeSlot + cancelBatch
  await assert.rejects(p1, /timed out/i);
  assert.ok(batchState.extraTerminations.length >= 1, 'Timed-out worker termination promise must be attached to batchState');
  await pool.cancelBatch(batchState, batchState.error);
  assert.equal(timedOutWorker.terminated, true, 'cancelBatch must await removeSlot terminate() before resolving');
  assert.equal(siblingWorker.terminated, true, 'Sibling worker must also finish terminate()');

  // Error path: attach removeSlot termination promise before cancelBatch
  const poolErr = new CpuWorkerPool();
  const errWorker = makeMockWorker({ terminateDelayMs: 50 });
  const errSlot = { worker: errWorker, busy: true, currentJob: null, jobTimer: null, lastUsedAt: Date.now() };
  poolErr.slots.push(errSlot);
  const errBatch = { cancelled: false, error: null, terminatePromise: null, extraTerminations: [] };
  const termP = poolErr.removeSlot(errSlot);
  poolErr.attachBatchTermination(errBatch, termP);
  await poolErr.cancelBatch(errBatch, new Error('worker crashed'));
  assert.equal(errWorker.terminated, true, 'Errored worker termination must complete before cancelBatch resolves');
});

test('AUD-024 + SEAM-008: concurrent shutdown() calls share one shutdownPromise and reject active jobs only after terminate()', async () => {
  const pool = new CpuWorkerPool();
  const order = [];
  const slowWorker = makeMockWorker({
    terminateDelayMs: 70,
    onTerminate: () => order.push('terminate_started'),
  });
  const origTerminate = slowWorker.terminate.bind(slowWorker);
  slowWorker.terminate = async () => {
    const res = await origTerminate();
    order.push('terminate_done');
    return res;
  };

  const slot = { worker: slowWorker, busy: false, currentJob: null, jobTimer: null, lastUsedAt: Date.now() };
  pool.spawnSlot = () => {
    pool.slots.push(slot);
    return slot;
  };

  const batchState = { cancelled: false, error: null, terminatePromise: null, extraTerminations: [] };
  const jobPromise = pool.submit('syntaxCheckBatch', ['a'], 2, 5000, batchState).catch((err) => {
    order.push('job_rejected');
    return { rejected: true, isPoolShutdown: Boolean(err?.isPoolShutdown) };
  });

  const s1 = pool.shutdown();
  const s2 = pool.shutdown();
  assert.strictEqual(s1, s2, 'Concurrent shutdown() calls must deduplicate to the same promise');
  assert.equal(pool.shuttingDown, true, 'shuttingDown must remain true until termination finishes');

  const [jobRes] = await Promise.all([jobPromise, s1, s2]);
  assert.equal(jobRes.rejected, true);
  assert.equal(jobRes.isPoolShutdown, true);
  assert.equal(pool.shuttingDown, false, 'shuttingDown must reset only after all workers terminated');
  assert.equal(slowWorker.terminateCalls, 1, 'Worker must be terminated once');
  assert.ok(
    order.indexOf('terminate_done') < order.indexOf('job_rejected'),
    `Active job must reject AFTER worker.terminate() completes, got order: ${order.join(' -> ')}`
  );

  // Module-level shutdownCpuPool() deduplication
  const pA = shutdownCpuPool();
  const pB = shutdownCpuPool();
  assert.strictEqual(pA, pB, 'Concurrent shutdownCpuPool() calls must share _shutdownPromise');
  await Promise.all([pA, pB]);
});

test('AUD-025: drainQueue avoids head-of-line blocking with mixed budgets and submit respects queue fairness', async () => {
  const pool = new CpuWorkerPool();
  const dispatched = [];
  let workerId = 0;

  pool.spawnSlot = () => {
    const id = ++workerId;
    const worker = makeMockWorker();
    const slot = { worker, busy: false, currentJob: null, jobTimer: null, lastUsedAt: Date.now(), id };
    worker.postMessage = (msg) => {
      dispatched.push({ workerId: id, type: msg.type, items: msg.payload.items });
    };
    pool.slots.push(slot);
    return slot;
  };

  // Occupy 1 slot with an active job
  const jActive = pool.submit('activeJob', ['w0'], 1, 5000);
  assert.equal(dispatched.length, 1);

  // Queue small-budget job (budget=1 cannot run while busyCount=1)
  const jSmall = pool.submit('smallBudgetJob', ['s1'], 1, 5000);
  assert.equal(pool.pendingQueue.length, 1);

  // Push a larger-budget job (budget=4) directly behind jSmall and call drainQueue()
  let largeResolved = false;
  const jLarge = new Promise((resolve, reject) => {
    pool.pendingQueue.push({
      id: pool.nextTaskId++,
      type: 'largeBudgetJob',
      payload: { items: ['l1'] },
      budget: 4,
      timeoutMs: 5000,
      batchState: null,
      enqueuedAt: Date.now(),
      skips: 0,
      resolve: (v) => { largeResolved = true; resolve(v); },
      reject,
    });
  });

  pool.drainQueue();
  assert.equal(dispatched.length, 2, 'drainQueue must scan past blocked small-budget head job and dispatch larger-budget job');
  assert.equal(dispatched[1].type, 'largeBudgetJob');
  assert.equal(pool.pendingQueue.length, 1, 'Small-budget job remains queued with incremented skips');
  assert.equal(pool.pendingQueue[0].skips, 1);

  // Queue another budget=4 job when a budget=4 job is already queued — submit() must NOT bypass it
  pool.pendingQueue.push({
    id: pool.nextTaskId++,
    type: 'queuedLargeFirst',
    payload: { items: ['q1'] },
    budget: 4,
    timeoutMs: 5000,
    batchState: null,
    enqueuedAt: Date.now(),
    skips: 0,
    resolve: () => {},
    reject: () => {},
  });
  // Busy is 2, budget is 4, so acquireSlot(4) would succeed if submit bypassed queue;
  // drainQueue will dispatch queuedLargeFirst BEFORE the newly submitted budget=4 job.
  const jSubmittedSecond = pool.submit('submittedLargeSecond', ['q2'], 4, 5000);
  assert.equal(dispatched[2].type, 'queuedLargeFirst', 'Queued job with equal budget must dispatch before newly submitted job');
  assert.equal(dispatched[3].type, 'submittedLargeSecond');

  // Clean up mock slots & promises
  jActive.catch(() => {});
  jSmall.catch(() => {});
  jLarge.catch(() => {});
  jSubmittedSecond.catch(() => {});
  assert.equal(largeResolved, false);
  await pool.shutdown();
});

// ============================================================================
// Step 2: core/ram-memory-mcp.mjs (AUD-074..077, SEAM-008/009/011/017/025)
// ============================================================================

test('AUD-074: cleanupDaemonFile returns remainingLiveCount >= 1 on lock contention to protect shared Ollama VRAM', async () => {
  const tmpDir = makeTempDir('w3b-074-');
  const daemonFile = path.join(tmpDir, 'ram-daemon.json');
  const lockDir = `${daemonFile}.lock`;
  fs.writeFileSync(
    daemonFile,
    JSON.stringify({
      pid: process.pid,
      port: 49901,
      token: 'tok-self',
      instances: {
        [String(process.pid)]: { pid: process.pid, port: 49901, token: 'tok-self' },
      },
    }),
    'utf8'
  );
  // Hold live lock owned by current PID so withFileLockSync times out cleanly
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');

  try {
    const res = cleanupDaemonFile(daemonFile, { lockMaxWaitMs: 60 });
    assert.ok(res.remainingLiveCount >= 1, `Expected conservative remainingLiveCount >= 1 on lock contention, got ${res.remainingLiveCount}`);

    let unloadCalled = false;
    const exitRes = await handleMcpDaemonExit({
      cleanupFn: () => res,
      unloadFn: async () => {
        unloadCalled = true;
        return { ok: true, unloaded: ['model'] };
      },
      shutdownCpuPoolFn: async () => {},
      sentinelRef: null,
    });
    assert.equal(unloadCalled, false, 'Ollama VRAM must NOT be unloaded when lock contention implies peer daemon');
    assert.equal(exitRes.skipped, true);
    assert.equal(exitRes.reason, 'other_instances_alive');
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }
});

test('SEAM-008 + SEAM-009: handleMcpDaemonExit stops/preempts Sentinel before unload and unconditionally awaits shutdownCpuPool', async () => {
  const events = [];
  let releaseSentinelPass;
  const passPromise = new Promise((resolve) => { releaseSentinelPass = resolve; });

  const mockSentinel = {
    stopDaemonLoop() {
      events.push('sentinel_stop');
    },
    preempt(reason) {
      events.push(`sentinel_preempt:${reason}`);
      setTimeout(() => {
        events.push('sentinel_pass_settled');
        releaseSentinelPass();
      }, 25);
    },
    waitForIdlePass() {
      return passPromise;
    },
  };

  let cpuShutdownAwaited = false;
  const exitRes = await handleMcpDaemonExit({
    sentinelRef: mockSentinel,
    sentinelWaitMs: 500,
    cleanupFn: () => {
      events.push('cleanup_file');
      return { remainingLiveCount: 0 };
    },
    shutdownCpuPoolFn: async () => {
      events.push('cpu_shutdown_start');
      await new Promise((r) => setTimeout(r, 25));
      cpuShutdownAwaited = true;
      events.push('cpu_shutdown_done');
    },
    unloadFn: async () => {
      events.push('gpu_unload');
      return { ok: true, unloaded: [] };
    },
  });

  assert.equal(exitRes.ok, true);
  assert.equal(cpuShutdownAwaited, true, 'handleMcpDaemonExit must await shutdownCpuPool unconditionally');
  assert.ok(events.includes('sentinel_stop'));
  assert.ok(events.includes('sentinel_preempt:daemon_shutdown'));
  assert.ok(events.indexOf('sentinel_pass_settled') < events.indexOf('gpu_unload'), `Sentinel must settle before VRAM unload: ${events.join(' -> ')}`);
  assert.ok(events.indexOf('cpu_shutdown_done') < events.indexOf('gpu_unload'), `CPU pool shutdown must finish before VRAM unload: ${events.join(' -> ')}`);
});

test('AUD-075 + SEAM-017: mutation_guard_check forwards totalBudgetMs < overallTimeoutMs and scales timeout from stepTimeoutMs', async () => {
  const tmpWs = makeTempDir('w3b-075-');
  const captured = [];
  const fakeRunAsyncJob = async (jobName, payload, overallTimeoutMs) => {
    captured.push({ jobName, payload, overallTimeoutMs });
    return { ok: true, killed: 1, survived: 0 };
  };

  // Default maxMutants=4, timeoutMs=15000 -> overall = (4+1)*15000 + 4000 = 79000, totalBudgetMs = 76500
  await executeMcpTool(
    'mutation_guard_check',
    { workspaceRoot: tmpWs, filePath: 'src/a.mjs' },
    { runAsyncJobFn: fakeRunAsyncJob }
  );
  assert.equal(captured.length, 1);
  assert.equal(captured[0].jobName, 'mutation_guard_check');
  assert.equal(captured[0].payload.timeoutMs, 15_000);
  assert.equal(captured[0].overallTimeoutMs, 79_000);
  assert.equal(captured[0].payload.totalBudgetMs, 76_500);
  assert.ok(captured[0].payload.totalBudgetMs < captured[0].overallTimeoutMs);

  // Explicit short overallTimeoutMs=5000 -> totalBudgetMs = 2500 < 5000
  await executeMcpTool(
    'mutation_guard_check',
    { workspaceRoot: tmpWs, filePath: 'src/a.mjs', maxMutants: 2, timeoutMs: 25_000, overallTimeoutMs: 5000 },
    { runAsyncJobFn: fakeRunAsyncJob }
  );
  assert.equal(captured[1].overallTimeoutMs, 5000);
  assert.equal(captured[1].payload.totalBudgetMs, 2500);
  assert.ok(captured[1].payload.totalBudgetMs < captured[1].overallTimeoutMs);
});

test('AUD-076: runMcpAsyncJobSubprocess tracks children and cleanupDaemonFile kills surviving process trees', async () => {
  const tmpDir = makeTempDir('w3b-076-');
  const daemonFile = path.join(tmpDir, 'ram-daemon.json');

  // POSIX path test
  const fakeChildPosix = new EventEmitter();
  fakeChildPosix.pid = 424242;
  fakeChildPosix.stdout = new EventEmitter();
  fakeChildPosix.stderr = new EventEmitter();
  fakeChildPosix.stdin = { on() {}, end() {}, destroy() {} };
  fakeChildPosix.kill = () => {};

  const killedPids = [];
  const jobP = runMcpAsyncJobSubprocess(
    'mutation_guard_check',
    { filePath: 'a.mjs' },
    30_000,
    {
      platform: 'linux',
      spawnFn: () => fakeChildPosix,
      killFn: (pid, sig) => killedPids.push({ pid, sig }),
    }
  );
  assert.ok(getDaemonTimersCountForTest().asyncJobChildren >= 1, 'In-flight async job child must be registered');

  cleanupDaemonFile(daemonFile);
  assert.deepEqual(killedPids, [{ pid: -424242, sig: 'SIGKILL' }], 'cleanupDaemonFile must kill POSIX process group -pid');
  assert.equal(getDaemonTimersCountForTest().asyncJobChildren, 0, 'Tracked async job children must be cleared');

  // Finish the hanging promise cleanly
  fakeChildPosix.emit('close', 137);
  await jobP;

  // Win32 path test
  const fakeChildWin = new EventEmitter();
  fakeChildWin.pid = 515151;
  fakeChildWin.stdout = new EventEmitter();
  fakeChildWin.stderr = new EventEmitter();
  fakeChildWin.stdin = { on() {}, end() {}, destroy() {} };
  fakeChildWin.kill = () => {};

  const taskkillCalls = [];
  const winJobP = runMcpAsyncJobSubprocess(
    'git_bisect_auto',
    {},
    30_000,
    {
      platform: 'win32',
      spawnFn: (cmd, args) => {
        if (cmd === 'taskkill') {
          taskkillCalls.push(args);
          return { on() {}, unref() {} };
        }
        return fakeChildWin;
      },
    }
  );
  cleanupDaemonFile(daemonFile);
  assert.equal(taskkillCalls.length, 1, 'cleanupDaemonFile must invoke taskkill /PID <pid> /T /F on win32');
  assert.deepEqual(taskkillCalls[0], ['/PID', '515151', '/T', '/F']);
  fakeChildWin.emit('close', 1);
  await winJobP;
});

test('AUD-077: ram_stats eviction removes workspace from registeredWorkspaces and resets activeWorkspace', async () => {
  const wsA = makeTempDir('w3b-077-a-');
  const wsB = makeTempDir('w3b-077-b-');
  fs.writeFileSync(path.join(wsA, 'a.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(wsB, 'b.mjs'), 'export const b = 2;\n', 'utf8');

  const testEngine = new RamMemoryEngine({ budgetMb: 64 });
  await testEngine.warmWorkspaceAsync(wsA, { startWatcher: false });
  await testEngine.warmWorkspaceAsync(wsB, { startWatcher: false });

  registerDaemonWorkspace(wsA, { makeActive: true, allowEphemeralTest: true });
  registerDaemonWorkspace(wsB, { makeActive: true, allowEphemeralTest: true });

  const before = getRegisteredWorkspacesSnapshotForTest();
  assert.ok(before.workspaces.includes(path.resolve(wsA)));
  assert.ok(before.workspaces.includes(path.resolve(wsB)));

  // Evict wsB specifically
  await executeMcpTool('ram_stats', { evictTarget: wsB }, { engine: testEngine });
  const afterSingle = getRegisteredWorkspacesSnapshotForTest();
  assert.equal(afterSingle.workspaces.includes(path.resolve(wsB)), false, 'Evicted workspace must be removed from registeredWorkspaces');
  assert.equal(afterSingle.workspaces.includes(path.resolve(wsA)), true, 'Other workspace must remain registered');
  assert.notEqual(afterSingle.activeWorkspace, path.resolve(wsB), 'Evicted workspace must not remain latestActiveWorkspace');

  // Evict all
  await executeMcpTool('ram_stats', { evictTarget: 'all' }, { engine: testEngine });
  const afterAll = getRegisteredWorkspacesSnapshotForTest();
  assert.equal(afterAll.workspaces.length, 0);
  assert.equal(afterAll.activeWorkspace, '');
  testEngine.close();
});

test('SEAM-025: POST /graph/project-map forwards includeWorktrees to buildProjectGraphPayload', async () => {
  const tmpWs = makeTempDir('w3b-seam025-');
  fs.writeFileSync(path.join(tmpWs, 'index.mjs'), 'export const main = () => 1;\n', 'utf8');
  fs.mkdirSync(path.join(tmpWs, 'worktrees', 'wt-demo'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'worktrees', 'wt-demo', 'extra.mjs'), 'export const wt = 2;\n', 'utf8');

  const testEngine = new RamMemoryEngine({ budgetMb: 64 });
  await testEngine.warmWorkspaceAsync(tmpWs, { startWatcher: false });

  const resFalse = await dispatchIpcRoute(
    'POST',
    '/graph/project-map',
    { wsPath: tmpWs, includeWorktrees: false },
    { engine: testEngine, settings: { enabled: true, budgetMb: 64, autoWarm: false } }
  );
  const resTrue = await dispatchIpcRoute(
    'POST',
    '/graph/project-map',
    { wsPath: tmpWs, includeWorktrees: true },
    { engine: testEngine, settings: { enabled: true, budgetMb: 64, autoWarm: false } }
  );

  assert.equal(resFalse.status, 200);
  assert.equal(resTrue.status, 200);
  const idsFalse = (resFalse.body?.nodes || []).map((n) => n.id);
  const idsTrue = (resTrue.body?.nodes || []).map((n) => n.id);
  assert.equal(idsFalse.includes('worktrees/wt-demo/extra.mjs'), false, 'Worktree node must be excluded when includeWorktrees is false');
  assert.equal(idsTrue.includes('worktrees/wt-demo/extra.mjs'), true, 'Worktree node must be included when includeWorktrees is true');
  testEngine.close();
});

// ============================================================================
// Step 3: core/background-sentinel.mjs (SEAM-009, SEAM-011, AUD-412, AUD-413, AUD-416)
// ============================================================================

test('SEAM-011: searchSymbolCardsLexical calibrates score <= 0.78 with source=symbol_card', async () => {
  const tmpWs = makeTempDir('w3b-seam011-ws-');
  const tmpCache = makeTempDir('w3b-seam011-cache-');
  fs.writeFileSync(path.join(tmpWs, 'auth-router.mjs'), 'export function verifyAuthToken() {}\n', 'utf8');

  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelSymbolCards: true, sentinelSpeculativeWarm: true },
  });

  // Seed symbol cards cache directly with heavy multi-stem overlap
  const res = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    force: true,
    httpJsonFn: async () => ({
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            purposeRu: 'Аутентификация токенов роутера безопасности auth router token',
            purposeEn: 'Auth router token verification security guard module',
            keyContracts: 'verifyAuthToken(token) auth router security',
          }),
        },
      },
    }),
  });
  assert.equal(res.ok, true);

  const hits = sentinel.searchSymbolCardsLexical(tmpWs, 'auth router token security verify', { topK: 5 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].source, 'symbol_card');
  assert.ok(hits[0].score > 0 && hits[0].score <= 0.78, `Expected calibrated score <= 0.78, got ${hits[0].score}`);

  // Also check warmSpeculativeContextNow does not emit raw > 1.0 scores
  const warm = sentinel.warmSpeculativeContextNow(tmpWs, 'auth router token security verify');
  assert.equal(warm.ok, true);
  const spec = sentinel.consumeSpeculativeContext(tmpWs, 'auth router token security verify');
  assert.equal(spec.hit, true);
  for (const sf of spec.semanticFiles || []) {
    assert.ok(sf.score <= 0.78, `Speculative semanticFiles score must stay <= 0.78, got ${sf.score}`);
    assert.equal(sf.source, 'symbol_card');
  }
});

test('AUD-412: prepare_commit passes lockfile exclusions + 16 MiB maxBuffer and blocks commit on git diff overflow/error', async () => {
  const tmpWs = makeTempDir('w3b-412-ws-');
  const tmpCache = makeTempDir('w3b-412-cache-');
  fs.writeFileSync(path.join(tmpWs, 'app.mjs'), 'export const ok = 1;\n', 'utf8');

  const capturedCalls = [];
  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelLocalBugBot: false, gpuEnabled: false },
    execFileSyncFn: (bin, args, opts) => {
      capturedCalls.push({ bin, args, opts });
      if (args.includes('status')) return ' M app.mjs\n';
      const err = new Error('stdout maxBuffer length exceeded');
      err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      throw err;
    },
  });

  const prep = await sentinel.runAction({
    action: 'prepare_commit',
    wsPath: tmpWs,
    lang: 'en',
    httpJsonFn: async () => ({ ok: false, error: 'offline' }),
  });

  const diffCalls = capturedCalls.filter((c) => c.args.includes('diff'));
  assert.ok(diffCalls.length >= 1, 'Expected git diff invocations');
  for (const dc of diffCalls) {
    assert.equal(dc.opts.maxBuffer, 16 * 1024 * 1024, 'git diff must use 16 MiB maxBuffer');
    assert.ok(dc.args.includes(':(exclude)*lock*'), 'git diff must exclude lockfiles');
    assert.ok(dc.args.includes(':(exclude)package-lock.json'), 'git diff must exclude package-lock.json');
  }

  assert.equal(prep.preCommit.readyToCommit, false, 'prepare_commit must NOT report readyToCommit: true when git diff fails/overflows');
  assert.ok(
    prep.preCommit.blockers.some((b) => /git diff failed|maxBuffer/i.test(b)),
    `Expected git diff blocker, got: ${JSON.stringify(prep.preCommit.blockers)}`
  );
});

test('AUD-413: runIdleLocalBugBotPass preserves bugBotDirty and sentinel-bugbot.json findings on git diff failure', async () => {
  const tmpWs = makeTempDir('w3b-413-ws-');
  const tmpCache = makeTempDir('w3b-413-cache-');
  fs.mkdirSync(path.join(tmpWs, '.git'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'index.mjs'), 'export const x = 1;\n', 'utf8');

  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelLocalBugBot: true, gpuEnabled: true },
  });

  // Seed an existing BugBot finding in sentinel-bugbot.json
  const wsState = sentinel._getOrCreateWsState(tmpWs);
  wsState.bugBotDirty = true;
  const bugBotFile = path.join(tmpCache, 'sentinel-bugbot.json');
  fs.writeFileSync(
    bugBotFile,
    JSON.stringify({
      workspaces: {
        [wsState.wsKey]: {
          reviewedDiffHash: 'oldhash123',
          findingsCount: 1,
          findings: [{ file: 'index.mjs', severity: 'high', issueEn: 'Pre-existing critical finding' }],
          lastRunAt: new Date().toISOString(),
        },
      },
    }),
    'utf8'
  );

  const seenCalls = [];
  const res = await sentinel.runIdleLocalBugBotPass(tmpWs, null, {
    httpJsonFn: async () => ({ ok: true, data: {} }),
    execFileFn: async (bin, args, opts) => {
      seenCalls.push({ bin, args, opts });
      return { ok: false, aborted: false, errorCode: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: '', stderr: '', error: 'maxBuffer exceeded' };
    },
  });

  assert.equal(res.ok, false, 'BugBot pass must return ok: false when all git diff calls fail');
  assert.equal(res.gitDiffFailed, true);
  assert.equal(wsState.bugBotDirty, true, 'wsState.bugBotDirty must remain true after git diff failure');
  assert.ok(seenCalls.length === 3, 'Expected 3 git diff fallback attempts');
  for (const c of seenCalls) {
    assert.equal(c.opts.maxBuffer, 16 * 1024 * 1024);
    assert.ok(c.args.includes(':(exclude)*lock*'));
    assert.ok(c.opts.signal instanceof AbortSignal, 'git diff must receive AbortSignal for P0 preemption');
  }

  const persisted = JSON.parse(fs.readFileSync(bugBotFile, 'utf8'));
  assert.equal(persisted.workspaces[wsState.wsKey].findingsCount, 1, 'Existing findings in sentinel-bugbot.json must NOT be wiped');
});

test('AUD-416 + SEAM-009: P0 lease blocks BugBot/SymbolCards after async work and stopDaemonLoop preempts active passes', async () => {
  const tmpWs = makeTempDir('w3b-416-ws-');
  const tmpCache = makeTempDir('w3b-416-cache-');
  fs.mkdirSync(path.join(tmpWs, '.git'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'mod.mjs'), 'export function calc(a) { return a + 1; }\n', 'utf8');

  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelLocalBugBot: true, sentinelSymbolCards: true, gpuEnabled: true },
  });

  // 1) BugBot TOCTOU: P0 lease arrives during git diff before GPU inference
  let gpuCalledBugBot = false;
  const bbRes = await sentinel.runIdleLocalBugBotPass(tmpWs, null, {
    execFileFn: async () => {
      // Simulate P0 preemption arriving mid-diff
      sentinel.p0LeaseUntilTs = Date.now() + 5000;
      return { ok: true, aborted: false, stdout: 'diff --git a/mod.mjs b/mod.mjs\n+++ b/mod.mjs\n@@ -1 +1 @@\n+export const z = 2;\n', stderr: '' };
    },
    httpJsonFn: async () => {
      gpuCalledBugBot = true;
      return { ok: true, data: { message: { content: '[]' } } };
    },
  });
  assert.equal(bbRes.skippedP0Lease, true, 'BugBot must re-check P0 lease before starting GPU inference');
  assert.equal(gpuCalledBugBot, false, 'GPU inference must NOT start when P0 lease activated during git diff');

  // 2) Symbol Cards TOCTOU: P0 lease arrives during _resolveWorkspaceFiles
  sentinel.p0LeaseUntilTs = 0;
  let gpuCalledCards = false;
  const origResolve = sentinel._resolveWorkspaceFiles.bind(sentinel);
  sentinel._resolveWorkspaceFiles = async (...args) => {
    const out = await origResolve(...args);
    sentinel.p0LeaseUntilTs = Date.now() + 5000;
    return out;
  };
  const cardsRes = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    httpJsonFn: async () => {
      gpuCalledCards = true;
      return { ok: true, data: { message: { content: '{}' } } };
    },
  });
  assert.equal(cardsRes.skippedP0Lease, true, 'SymbolCards must re-check P0 lease after _resolveWorkspaceFiles');
  assert.equal(gpuCalledCards, false, 'GPU inference must NOT start when P0 lease activated during file resolution');

  // 3) SEAM-009: stopDaemonLoop sets _stopped, aborts active controllers, kills active children, and skips _withPassLock ticks
  sentinel.p0LeaseUntilTs = 0;
  const ac = new AbortController();
  let childKilled = false;
  sentinel.activeAbortControllers.add(ac);
  sentinel.activeChildProcs.add({ kill() { childKilled = true; } });

  sentinel.stopDaemonLoop();
  assert.equal(ac.signal.aborted, true, 'stopDaemonLoop must abort activeAbortControllers');
  assert.equal(childKilled, true, 'stopDaemonLoop must kill activeChildProcs');

  let lockRan = false;
  const skipped = await sentinel._withPassLock(async () => {
    lockRan = true;
    return { ok: true };
  });
  assert.equal(lockRan, false, '_withPassLock must skip background passes after stopDaemonLoop()');
  assert.equal(skipped.stopped, true);
});

// ============================================================================
// Step 4: sidecars/panel/lib/panel-state-skills.mjs (AUD-104 / SEAM-010)
// ============================================================================

test('AUD-104 / SEAM-010: readRamDaemonCandidates preserves workspaces/startedAt and postRamDaemonJson routes by wsPath affinity and startedAt fallback', async () => {
  const wsAlpha = makeTempDir('w3b-104-alpha-');
  const wsBeta = makeTempDir('w3b-104-beta-');
  const wsGamma = makeTempDir('w3b-104-gamma-');

  // Start two live local mock daemon HTTP servers
  const hitsAlpha = [];
  const hitsBeta = [];
  const srvAlpha = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hitsAlpha.push({ url: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, daemon: 'alpha' }));
    });
  });
  const srvBeta = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hitsBeta.push({ url: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, daemon: 'beta' }));
    });
  });

  await new Promise((r) => srvAlpha.listen(0, '127.0.0.1', r));
  await new Promise((r) => srvBeta.listen(0, '127.0.0.1', r));
  const portAlpha = srvAlpha.address().port;
  const portBeta = srvBeta.address().port;

  // Test readRamDaemonCandidates preserves workspaces & startedAt with ascending PID keys
  const tmpCache = makeTempDir('w3b-104-cache-');
  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  try {
    const daemonJson = {
      pid: process.pid,
      port: portBeta,
      token: 'tok-beta',
      startedAt: '2026-12-02T05:00:00.000Z',
      workspaces: [wsBeta],
      instances: {
        // Lower numeric PID = alpha (older), higher PID = beta (newer)
        '100': { pid: process.pid, port: portAlpha, token: 'tok-alpha', startedAt: '2026-12-02T04:00:00.000Z', workspaces: [wsAlpha] },
        '200': { pid: process.pid, port: portBeta, token: 'tok-beta', startedAt: '2026-12-02T05:00:00.000Z', workspaces: [wsBeta] },
      },
    };
    fs.writeFileSync(path.join(tmpCache, 'ram-daemon.json'), JSON.stringify(daemonJson), 'utf8');

    const cands = readRamDaemonCandidates();
    assert.equal(cands.length, 2);
    const alphaCand = cands.find((c) => c.port === portAlpha);
    const betaCand = cands.find((c) => c.port === portBeta);
    assert.deepEqual(alphaCand.workspaces, [wsAlpha]);
    assert.equal(alphaCand.startedAt, '2026-12-02T04:00:00.000Z');
    assert.deepEqual(betaCand.workspaces, [wsBeta]);
    assert.equal(betaCand.startedAt, '2026-12-02T05:00:00.000Z');
    assert.equal(betaCand.isPrimary, true);

    // 1) Request for wsBeta must route to srvBeta despite alpha having lower PID key
    const resBeta = await postRamDaemonJson('/test-route', { wsPath: wsBeta }, 3000, { stopOnResponse: true });
    assert.equal(resBeta?.daemon, 'beta', 'postRamDaemonJson must prefer daemon owning body.wsPath');
    assert.equal(hitsBeta.length, 1);
    assert.equal(hitsAlpha.length, 0);

    // 2) Request for wsAlpha must route to srvAlpha despite beta being newer/primary
    const resAlpha = await postRamDaemonJson('/test-route', { wsPath: wsAlpha }, 3000, { stopOnResponse: true });
    assert.equal(resAlpha?.daemon, 'alpha', 'postRamDaemonJson must route wsAlpha to daemon owning wsAlpha');
    assert.equal(hitsAlpha.length, 1);

    // 3) Request for unknown wsGamma must fall back to newest startedAt (beta)
    const rankedFallback = prioritizeRamDaemonCandidates(cands, wsGamma);
    assert.equal(rankedFallback[0].port, portBeta, 'Fallback order must pick newest startedAt / primary daemon first');
    const resGamma = await postRamDaemonJson('/test-route', { wsPath: wsGamma }, 3000, { stopOnResponse: true });
    assert.equal(resGamma?.daemon, 'beta');
  } finally {
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    try { srvAlpha.closeAllConnections?.(); } catch {}
    try { srvBeta.closeAllConnections?.(); } catch {}
    await new Promise((r) => srvAlpha.close(r));
    await new Promise((r) => srvBeta.close(r));
  }
});
