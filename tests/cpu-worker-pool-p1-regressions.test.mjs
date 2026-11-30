import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  getCpuPoolStats,
  getSafeWorkerExecArgv,
  loadCpuConfig,
  runCpuBatch,
  shutdownCpuPool,
} from '../core/cpu-worker-pool.mjs';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AUD-004: loadCpuConfig isolates TUNNEL_TEST_ISOLATE_INSTALLED and keys cache by TUNNEL_TEST_STATE_PATH', (t) => {
  const tmpDir = mkTmp('amr-cpupool-cfg-');
  const tmpHome = path.join(tmpDir, 'fake-home');
  const globalDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'antigravity-model-router');
  const globalState = path.join(globalDir, 'router-state.json');
  const stateA = path.join(tmpDir, 'state-a.json');
  const stateB = path.join(tmpDir, 'state-b.json');

  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;

  try {
    fs.mkdirSync(globalDir, { recursive: true });
    fs.writeFileSync(globalState, JSON.stringify({ hardwareProfiled: true, cpuMulticoreEnabled: false, cpuMaxThreads: 3 }), 'utf8');
    fs.writeFileSync(stateA, JSON.stringify({ cpuMaxThreads: 5, cpuMulticoreEnabled: true }), 'utf8');
    fs.writeFileSync(stateB, JSON.stringify({ cpuMaxThreads: 9, cpuMulticoreEnabled: false }), 'utf8');

    // 1. Changing TUNNEL_TEST_STATE_PATH within 2000ms TTL must NOT serve stale cached config
    process.env.TUNNEL_TEST_STATE_PATH = stateA;
    const cfgA = loadCpuConfig();
    assert.equal(cfgA.cpuMaxThreads, 5);
    assert.equal(cfgA.cpuMulticoreEnabled, true);

    process.env.TUNNEL_TEST_STATE_PATH = stateB;
    const cfgB = loadCpuConfig();
    assert.equal(cfgB.cpuMaxThreads, 9);
    assert.equal(cfgB.cpuMulticoreEnabled, false);

    // 2. TUNNEL_TEST_ISOLATE_INSTALLED='1' without TUNNEL_TEST_STATE_PATH must NOT read user's global state
    t.mock.method(os, 'homedir', () => tmpHome);
    delete process.env.TUNNEL_TEST_STATE_PATH;
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
    const cfgIso = loadCpuConfig();
    assert.equal(cfgIso.cpuMulticoreEnabled, true);
    assert.notEqual(cfgIso.cpuMaxThreads, 3);
  } finally {
    t.mock.restoreAll();
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-003: getSafeWorkerExecArgv strips --expose-gc and --cpu-prof*/--heap-prof* flags', () => {
  const safe = getSafeWorkerExecArgv([
    '--expose-gc',
    '--cpu-prof',
    '--cpu-prof-dir', '/tmp/prof',
    '--cpu-prof-dir=/tmp/prof2',
    '--heap-prof',
    '--heap-prof-name', 'h.heapprofile',
    '--max-old-space-size', '4096',
    '--experimental-vm-modules',
  ]);
  assert.equal(safe.includes('--expose-gc'), false);
  assert.equal(safe.some((a) => a.startsWith('--cpu-prof')), false);
  assert.equal(safe.some((a) => a.startsWith('--heap-prof')), false);
  assert.equal(safe.includes('/tmp/prof'), false);
  assert.equal(safe.includes('h.heapprofile'), false);
  assert.equal(safe.includes('--experimental-vm-modules'), true);
  assert.equal(safe.includes('--no-warnings'), true);
});

test('AUD-001 & AUD-002: warm idle pool respects smaller maxWorkers cap and timeout/failure cancels sibling & queued slices', async () => {
  const tmpDir = mkTmp('amr-cpupool-batch-');
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const stateFile = path.join(tmpDir, 'state.json');
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ cpuMulticoreEnabled: true, cpuMaxThreads: 8 }), 'utf8');
    process.env.TUNNEL_TEST_STATE_PATH = stateFile;

    // Warm up 4 idle worker slots
    const warmItems = Array.from({ length: 16 }, (_, i) => ({
      relPath: `warm_${i}.mjs`,
      text: `export const w${i} = ${i};\n`,
    }));
    const warmOut = await runCpuBatch('parseMetadataBatch', warmItems, {
      minItemsForWorkers: 1,
      maxWorkers: 4,
      skipTelemetry: true,
    });
    assert.equal(warmOut.length, 16);
    const afterWarm = getCpuPoolStats();
    assert.ok(afterWarm.idleWorkers >= 2);

    // AUD-001: run concurrent batches with maxWorkers=2 on a pool that already has >=4 idle slots
    const mkSyntaxItems = (n, tag) =>
      Array.from({ length: n }, (_, i) => ({
        file: `f_${tag}_${i}.mjs`,
        code: `export const v_${tag}_${i} = ${i};\n`,
      }));
    let runningCapTest = true;
    let maxObservedBusy = 0;
    const sampler = (async () => {
      while (runningCapTest) {
        const st = getCpuPoolStats();
        if (st.busyWorkers > maxObservedBusy) maxObservedBusy = st.busyWorkers;
        await new Promise((r) => setImmediate(r));
      }
    })();
    let b1;
    let b2;
    try {
      [b1, b2] = await Promise.all([
        runCpuBatch('syntaxCheckBatch', mkSyntaxItems(24, 'a'), { minItemsForWorkers: 1, maxWorkers: 2, skipTelemetry: true }),
        runCpuBatch('syntaxCheckBatch', mkSyntaxItems(24, 'b'), { minItemsForWorkers: 1, maxWorkers: 2, skipTelemetry: true }),
      ]);
    } finally {
      runningCapTest = false;
      await sampler;
    }
    assert.equal(b1.length, 24);
    assert.equal(b2.length, 24);
    assert.equal(b1.every((r) => r.ok === true && String(r.file || '').startsWith('f_a_') && String(r.file || '').endsWith('.mjs')), true);
    assert.equal(b2.every((r) => r.ok === true && String(r.file || '').startsWith('f_b_') && String(r.file || '').endsWith('.mjs')), true);
    assert.ok(maxObservedBusy <= 2, `AUD-001 budget cap violated on warm pool: maxObservedBusy=${maxObservedBusy}`);
    const statsAfterCap = getCpuPoolStats();
    assert.equal(statsAfterCap.busyWorkers, 0);
    assert.equal(statsAfterCap.queuedJobs, 0);

    // AUD-002: timeout in one slice cancels pending slices & terminates sibling workers cleanly
    const heavyLogs = Array.from({ length: 12 }, (_, idx) => ({
      id: `heavy_${idx}`,
      text: Array.from({ length: 15000 }, (__, j) => `2026-11-20T03:00:${String(j % 60).padStart(2, '0')}Z INFO worker=${idx} seq=${j} status=${j % 7}`).join('\n'),
    }));
    await assert.rejects(
      () => runCpuBatch('compressLogsBatch', heavyLogs, {
        minItemsForWorkers: 1,
        maxWorkers: 2,
        timeoutMs: 25,
        skipTelemetry: true,
      }),
      /timed out/i
    );
    const statsAfterTimeout = getCpuPoolStats();
    assert.equal(statsAfterTimeout.queuedJobs, 0, 'Unstarted sibling slices must be purged from pendingQueue');
    assert.equal(statsAfterTimeout.busyWorkers, 0, 'Sibling in-flight workers must be stopped before returning');

    // SEAM-025: concurrent runCpuBatch() during shutdownCpuPool() must reject cleanly without inline fallback or leaked workers
    const concurrentShut = runCpuBatch('syntaxCheckBatch', mkSyntaxItems(16, 'shut'), {
      minItemsForWorkers: 1,
      maxWorkers: 2,
      skipTelemetry: true,
    });
    const shutPromise = shutdownCpuPool();
    await assert.rejects(() => concurrentShut, /shut down/i);
    await shutPromise;
    const statsAfterShut = getCpuPoolStats();
    assert.equal(statsAfterShut.activeWorkers, 0, 'No worker must leak after shutdown()');
    assert.equal(statsAfterShut.queuedJobs, 0);
  } finally {
    try { await shutdownCpuPool(); } catch {}
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
