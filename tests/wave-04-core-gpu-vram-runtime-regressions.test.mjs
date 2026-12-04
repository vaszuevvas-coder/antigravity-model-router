/**
 * @file wave-04-core-gpu-vram-runtime-regressions.test.mjs
 * @description Focused regression tests for wave-04-core findings in core/gpu/gpu-vram-runtime.mjs:
 *   AUD-233, AUD-236, AUD-231, AUD-230, AUD-234, AUD-232.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  cancelGpuPullJob,
  ensureOllamaRunning,
  pullSingleOllamaModelWithFallback,
  runMoePreflightBenchmark,
  startGpuCascadePull,
  unloadModelsOnAppExit,
  verifyPulledModelRealityCheck,
} from '../core/gpu/gpu-vram-runtime.mjs';
import { gpuRuntime } from '../core/gpu/gpu-shared-state.mjs';
import {
  closeServerSafely,
  makeTempDir,
  registerSuiteLifecycle,
} from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

async function resetPullCancelFlag() {
  await startGpuCascadePull({
    models: ['qwen3:4b'],
    installedTags: ['qwen3:4b'],
    awaitCompletion: true,
    runRealityCheck: false,
  });
}

// =============================================================================
// AUD-233: ensureOllamaRunning isolates concurrent calls across incompatible configs
// =============================================================================
test('AUD-233: ensureOllamaRunning keys in-flight coalescing by endpoint and gpuEnabled/gpuAutoStart', async () => {
  let slowServerHits = 0;
  const slowOfflineServer = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      slowServerHits += 1;
      setTimeout(() => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'offline-probe' }));
      }, 120);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let healthyServerHits = 0;
  const healthyServer = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      healthyServerHits += 1;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3:4b' }] }));
      }, 40);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => slowOfflineServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => healthyServer.listen(0, '127.0.0.1', resolve));
  const slowEndpoint = `http://127.0.0.1:${slowOfflineServer.address().port}`;
  const healthyEndpoint = `http://127.0.0.1:${healthyServer.address().port}`;

  const tmpDir = makeTempDir('amr-w04-233-');
  const binName = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  fs.writeFileSync(path.join(tmpDir, binName), 'not-a-valid-binary', 'utf8');

  const prevSpawnTs = gpuRuntime.lastOllamaSpawnTs;
  const prevOfflineTs = gpuRuntime.ollamaOfflineUntilTs;
  const prevOfflineEp = gpuRuntime.ollamaOfflineEndpoint;
  const prevBinCache = gpuRuntime.ollamaBinCache;

  try {
    gpuRuntime.lastOllamaSpawnTs = 0;
    gpuRuntime.ollamaOfflineUntilTs = 0;
    gpuRuntime.ollamaOfflineEndpoint = '';
    gpuRuntime.ollamaBinCache = { ts: 0, path: null, customDir: '' };

    // 1) Concurrent gpuAutoStart:false probe vs gpuAutoStart:true caller on same offline endpoint
    //    AND concurrent healthy endpoint caller must NOT coalesce into the failing probe.
    const pAutoFalse = ensureOllamaRunning({
      gpuEnabled: true,
      gpuAutoStart: false,
      gpuEndpoint: slowEndpoint,
    });
    const pAutoTrue = ensureOllamaRunning({
      gpuEnabled: true,
      gpuAutoStart: true,
      gpuEndpoint: slowEndpoint,
      gpuOllamaDir: tmpDir,
      gpuModelsDir: '',
    });
    const pOtherEndpoint = ensureOllamaRunning({
      gpuEnabled: true,
      gpuAutoStart: false,
      gpuEndpoint: healthyEndpoint,
    });
    const pDisabled = ensureOllamaRunning({
      gpuEnabled: false,
      gpuAutoStart: false,
      gpuEndpoint: healthyEndpoint,
    });

    const [resFalse, resTrue, resHealthy, resDisabled] = await Promise.all([
      pAutoFalse,
      pAutoTrue,
      pOtherEndpoint,
      pDisabled,
    ]);

    assert.equal(resFalse.ok, false);
    assert.equal(resTrue.ok, false);
    assert.match(
      String(resTrue.error || ''),
      /Failed to start ollama serve|exited early/i,
      'gpuAutoStart:true must attempt spawn instead of inheriting gpuAutoStart:false probe failure'
    );
    assert.equal(slowServerHits, 2, 'Incompatible gpuAutoStart callers must not coalesce');
    assert.equal(resHealthy.ok, true, 'Different endpoint caller must succeed independently');
    assert.equal(resHealthy.running, true);
    assert.equal(resDisabled.ok, false);
    assert.match(String(resDisabled.error || ''), /disabled/i);

    // 2) Identical concurrent configs MUST still coalesce to a single probe
    const hitsBefore = healthyServerHits;
    const [c1, c2] = await Promise.all([
      ensureOllamaRunning({ gpuEnabled: true, gpuAutoStart: false, gpuEndpoint: healthyEndpoint }),
      ensureOllamaRunning({ gpuEnabled: true, gpuAutoStart: false, gpuEndpoint: `${healthyEndpoint}/` }),
    ]);
    assert.equal(c1.ok, true);
    assert.equal(c2.ok, true);
    assert.equal(healthyServerHits - hitsBefore, 1, 'Identical normalized configs should coalesce');
  } finally {
    gpuRuntime.lastOllamaSpawnTs = prevSpawnTs;
    gpuRuntime.ollamaOfflineUntilTs = prevOfflineTs;
    gpuRuntime.ollamaOfflineEndpoint = prevOfflineEp;
    gpuRuntime.ollamaBinCache = prevBinCache;
    await closeServerSafely(slowOfflineServer);
    await closeServerSafely(healthyServer);
  }
});

// =============================================================================
// AUD-236: unloadModelsOnAppExit catches post-timeout rejections and clears timer on early throw
// =============================================================================
test('AUD-236: unloadModelsOnAppExit never emits unhandledRejection after timeout and clears timer on early reject', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1) unloadFn hangs past timeoutMs and rejects afterward -> no unhandledRejection
    let rejectLate;
    const resTimedOut = await unloadModelsOnAppExit({
      force: true,
      timeoutMs: 200,
      closeAgents: false,
      loadConfigFn: () => ({ gpuEnabled: true, gpuUnloadOnExit: true }),
      unloadFn: () => new Promise((_resolve, reject) => {
        rejectLate = reject;
      }),
    });
    assert.equal(resTimedOut.ok, false);
    assert.equal(resTimedOut.timedOut, true);
    assert.deepEqual(resTimedOut.unloaded, []);

    rejectLate(new Error('keep-alive socket destroyed after timeout'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandled.length, 0, 'Late rejection after timeout must not emit unhandledRejection');

    // 2) Early rejection before timeout resolves cleanly with error and clears timer
    const startedAt = Date.now();
    const resEarlyErr = await unloadModelsOnAppExit({
      force: true,
      timeoutMs: 5000,
      closeAgents: false,
      loadConfigFn: () => ({ gpuEnabled: true, gpuUnloadOnExit: true }),
      unloadFn: async () => {
        throw new Error('early unload failure');
      },
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(resEarlyErr.ok, false);
    assert.equal(resEarlyErr.error, 'early unload failure');
    assert.deepEqual(resEarlyErr.unloaded, []);
    assert.ok(elapsedMs < 1000, `Early throw should settle immediately (took ${elapsedMs}ms)`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// =============================================================================
// AUD-231: SAFE_OLLAMA_TAG_RE rejects leading hyphens and '..' segments
// =============================================================================
test('AUD-231: model tag validation rejects CLI flag injection (leading hyphen) and ".." traversal', async () => {
  const badTags = ['--insecure', '-h', '--help', '-v', 'qwen3/../evil:latest', '../escape', 'foo..bar:latest'];
  let execStepCalled = 0;

  for (const tag of badTags) {
    const pullRes = await pullSingleOllamaModelWithFallback(tag, {
      lang: 'en',
      execStepFn: async () => {
        execStepCalled += 1;
        return { ok: true };
      },
    });
    assert.equal(pullRes.ok, false, `pullSingleOllamaModelWithFallback must reject "${tag}"`);
    assert.match(String(pullRes.error || ''), /invalid/i);

    const rcRes = await verifyPulledModelRealityCheck({
      modelName: tag,
      persist: false,
      lang: 'en',
      httpJsonFn: async () => {
        throw new Error('httpJsonFn must not be called for invalid tag');
      },
    });
    assert.equal(rcRes.ok, false, `verifyPulledModelRealityCheck must reject "${tag}"`);
    assert.equal(rcRes.status, 'probe_failed');

    const moeRes = await runMoePreflightBenchmark({
      modelName: tag,
      persist: false,
      lang: 'en',
      httpJsonFn: async () => {
        throw new Error('httpJsonFn must not be called for invalid tag');
      },
    });
    assert.equal(moeRes.ok, false, `runMoePreflightBenchmark must reject "${tag}"`);
    assert.equal(moeRes.status, 'invalid_model');
  }
  assert.equal(execStepCalled, 0);

  // startGpuCascadePull must filter out unsafe tags while keeping valid tags
  const cascadeRes = await startGpuCascadePull({
    models: ['--insecure', 'qwen3/../evil:latest', 'qwen3:4b'],
    installedTags: ['qwen3:4b'],
    awaitCompletion: true,
    runRealityCheck: false,
    execStepFn: async () => ({ ok: true }),
  });
  const names = (cascadeRes.items || []).map((it) => it.name);
  assert.deepEqual(names, ['qwen3:4b']);
});

// =============================================================================
// AUD-230: Pull HTTP stream & CLI close handlers honor cancelGpuPullJob immediately
// =============================================================================
test('AUD-230: HTTP pull stream cancellation resolves immediately with cancelled:true and does not retry or fall back to HF', async () => {
  let pullCalls = 0;
  let notifyFirstChunk;
  const firstChunkSent = new Promise((resolve) => {
    notifyFirstChunk = resolve;
  });

  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/pull') {
      pullCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ status: 'downloading', total: 1000, completed: 200 })}\n`);
      notifyFirstChunk?.();
      // Keep stream open until client destroys it via cancelGpuPullJob()
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  try {
    await resetPullCancelFlag();
    // qwen3:4b has an HF fallback tag; call directly WITHOUT an external checkCancelled callback
    const pullPromise = pullSingleOllamaModelWithFallback('qwen3:4b', {
      cfg: { gpuEnabled: true, gpuAutoStart: false, gpuEndpoint: endpoint },
      retryDelayMs: 5,
      lang: 'en',
    });

    await firstChunkSent;
    await new Promise((r) => setTimeout(r, 25));
    const cancelStartedAt = Date.now();
    cancelGpuPullJob();

    const res = await pullPromise;
    const cancelElapsedMs = Date.now() - cancelStartedAt;

    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true, 'Cancelled HTTP stream must return cancelled:true');
    assert.equal(pullCalls, 1, 'Cancelled pull must NOT retry or fall back to Hugging Face');
    assert.ok(cancelElapsedMs < 800, `Cancel should resolve before 1s watchdog (took ${cancelElapsedMs}ms)`);
  } finally {
    await resetPullCancelFlag();
    await closeServerSafely(server);
  }
});

test('AUD-230 & AUD-234: CLI fallback sets OLLAMA_HOST, rejects non-loopback endpoint, and handles cancel/null exit code', async () => {
  const tmpDir = makeTempDir('amr-w04-cli-');
  const binName = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  const fakeBin = path.join(tmpDir, binName);
  fs.writeFileSync(fakeBin, 'fake-ollama', 'utf8');

  // Grab a closed loopback port so ensureOllamaRunning fails and pull falls back to execDefaultOllamaCliStep
  const deadSrv = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  await new Promise((resolve) => deadSrv.listen(0, '127.0.0.1', resolve));
  const deadPort = deadSrv.address().port;
  await closeServerSafely(deadSrv);
  const customEndpoint = `http://127.0.0.1:${deadPort}`;

  const prevSpawnTs = gpuRuntime.lastOllamaSpawnTs;
  const prevOfflineTs = gpuRuntime.ollamaOfflineUntilTs;
  const prevOfflineEp = gpuRuntime.ollamaOfflineEndpoint;
  const prevBinCache = gpuRuntime.ollamaBinCache;

  try {
    // Cooldown prevents ensureOllamaRunning from attempting to spawn the fake binary
    gpuRuntime.lastOllamaSpawnTs = Date.now();
    gpuRuntime.ollamaOfflineUntilTs = 0;
    gpuRuntime.ollamaOfflineEndpoint = '';
    gpuRuntime.ollamaBinCache = { ts: 0, path: null, customDir: '' };

    // 1) AUD-234: CLI step sets env.OLLAMA_HOST from cfg.gpuEndpoint
    //    AND AUD-230: cancelGpuPullJob() killing CLI child -> close(null) immediately yields cancelled:true (no HF fallback)
    await resetPullCancelFlag();
    const spawnCalls = [];
    let activeChild = null;
    let notifySpawned;
    const childSpawned = new Promise((resolve) => {
      notifySpawned = resolve;
    });

    const cliCancelPromise = pullSingleOllamaModelWithFallback('qwen3:4b', {
      cfg: {
        gpuEnabled: true,
        gpuAutoStart: true,
        gpuEndpoint: customEndpoint,
        gpuOllamaDir: tmpDir,
        gpuModelsDir: path.join(tmpDir, 'models'),
      },
      retryDelayMs: 5,
      lang: 'en',
      spawnFn: (bin, args, opts) => {
        spawnCalls.push({ bin, args, env: opts?.env || {} });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          process.nextTick(() => child.emit('close', null));
          return true;
        };
        activeChild = child;
        notifySpawned?.();
        return child;
      },
    });

    await childSpawned;
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].bin, fakeBin);
    assert.equal(spawnCalls[0].env.OLLAMA_HOST, `127.0.0.1:${deadPort}`, 'CLI step must pass OLLAMA_HOST from cfg.gpuEndpoint');
    assert.equal(spawnCalls[0].env.OLLAMA_MODELS, path.join(tmpDir, 'models'));

    const cancelStart = Date.now();
    cancelGpuPullJob();
    const cancelRes = await cliCancelPromise;
    const cancelMs = Date.now() - cancelStart;

    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.cancelled, true, 'Killed CLI subprocess must return cancelled:true');
    assert.equal(spawnCalls.length, 1, 'Cancelled CLI pull must NOT retry or fall back to HF');
    assert.ok(cancelMs < 800, `CLI cancel should resolve immediately before 1s watchdog (took ${cancelMs}ms)`);
    assert.ok(activeChild?.killed);

    // 2) AUD-234: Non-loopback gpuEndpoint is refused before spawning ollama CLI
    await resetPullCancelFlag();
    let nonLoopbackSpawned = 0;
    const refusedRes = await pullSingleOllamaModelWithFallback('custom-local-model:latest', {
      cfg: {
        gpuEnabled: true,
        gpuAutoStart: true,
        gpuEndpoint: 'http://192.0.2.10:11434',
        gpuOllamaDir: tmpDir,
      },
      retryDelayMs: 5,
      lang: 'en',
      spawnFn: () => {
        nonLoopbackSpawned += 1;
        throw new Error('must not spawn for non-loopback endpoint');
      },
    });
    assert.equal(refusedRes.ok, false);
    assert.equal(nonLoopbackSpawned, 0);
    assert.match(String(refusedRes.error || ''), /non-loopback/i);
  } finally {
    await resetPullCancelFlag();
    gpuRuntime.lastOllamaSpawnTs = prevSpawnTs;
    gpuRuntime.ollamaOfflineUntilTs = prevOfflineTs;
    gpuRuntime.ollamaOfflineEndpoint = prevOfflineEp;
    gpuRuntime.ollamaBinCache = prevBinCache;
  }
});

// =============================================================================
// AUD-232: verifyPulledModelRealityCheck reconciles multimodal /api/ps sizes & guards NaN size_vram
// =============================================================================
test('AUD-232: verifyPulledModelRealityCheck reconciles under-reported multimodal /api/ps VRAM and guards non-numeric size_vram', async () => {
  const prevTagsCache = gpuRuntime.ollamaTagsCache;
  try {
    gpuRuntime.ollamaTagsCache = { ts: 0, endpoint: '', map: new Map() };

    // 1) Multimodal gemma4:12b reports only 850 MB KV buffer in /api/ps while slow (<8 tok/s), with /api/tags available
    const withTagsRes = await verifyPulledModelRealityCheck({
      modelName: 'gemma4:12b',
      role: 'chat',
      vramCapMb: 12288,
      persist: false,
      lang: 'en',
      httpJsonFn: async (_method, urlPath) => {
        if (urlPath === '/api/show') return { ok: true, data: { capabilities: ['completion', 'thinking'] } };
        if (urlPath === '/api/generate') {
          return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 2_000_000_000 } }; // 4 tok/s -> slow
        }
        if (urlPath === '/api/ps') {
          return {
            ok: true,
            data: {
              models: [{ name: 'gemma4:12b', size: 850 * 1024 * 1024, size_vram: 850 * 1024 * 1024 }],
            },
          };
        }
        if (urlPath === '/api/tags') {
          return {
            ok: true,
            data: {
              models: [{ name: 'gemma4:12b', size: 8_500 * 1024 * 1024 }],
            },
          };
        }
        return { ok: false };
      },
    });

    assert.equal(withTagsRes.ok, false);
    assert.equal(withTagsRes.status, 'slow');
    assert.ok(withTagsRes.actualVramMb >= 8000, `Expected reconciled VRAM >= 8000 MB, got ${withTagsRes.actualVramMb}`);
    assert.ok(withTagsRes.suggestedDowngrade, 'Slow multimodal model must suggest a downgrade instead of null');
    assert.notEqual(withTagsRes.suggestedDowngrade.tag, 'gemma4:12b');

    // 2) Multimodal qwen3.5:9b reports only 850 MB in /api/ps AND /api/tags is unavailable -> still suggests downgrade
    const noTagsRes = await verifyPulledModelRealityCheck({
      modelName: 'qwen3.5:9b',
      role: 'chat',
      vramCapMb: 8192,
      persist: false,
      lang: 'en',
      httpJsonFn: async (_method, urlPath) => {
        if (urlPath === '/api/show') return { ok: true, data: { capabilities: ['completion', 'thinking'] } };
        if (urlPath === '/api/generate') {
          return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 2_000_000_000 } }; // 4 tok/s -> slow
        }
        if (urlPath === '/api/ps') {
          return {
            ok: true,
            data: {
              models: [{ name: 'qwen3.5:9b', size: 850 * 1024 * 1024, size_vram: 850 * 1024 * 1024 }],
            },
          };
        }
        return { ok: false };
      },
    });

    assert.equal(noTagsRes.ok, false);
    assert.equal(noTagsRes.status, 'slow');
    assert.ok(noTagsRes.suggestedDowngrade, 'Slow qwen3.5:9b must suggest downgrade even when /api/tags is unavailable');
    assert.equal(noTagsRes.suggestedDowngrade.tag, 'qwen3:4b');

    // 3) Non-numeric size_vram in /api/ps must NOT produce NaN actualVramMb or ramSpillPct
    const nanGuardRes = await verifyPulledModelRealityCheck({
      modelName: 'qwen3:4b',
      role: 'chat',
      vramCapMb: 8192,
      persist: false,
      lang: 'en',
      httpJsonFn: async (_method, urlPath) => {
        if (urlPath === '/api/show') return { ok: true, data: { capabilities: ['completion', 'thinking'] } };
        if (urlPath === '/api/generate') {
          return { ok: true, data: { response: 'OK', eval_count: 10, eval_duration: 200_000_000 } }; // 50 tok/s -> ok
        }
        if (urlPath === '/api/ps') {
          return {
            ok: true,
            data: {
              models: [{ name: 'qwen3:4b', size: 3000 * 1024 * 1024, size_vram: 'invalid-bytes' }],
            },
          };
        }
        return { ok: false };
      },
    });

    assert.equal(nanGuardRes.ok, true);
    assert.equal(Number.isFinite(nanGuardRes.actualVramMb), true, 'actualVramMb must be finite');
    assert.equal(Number.isFinite(nanGuardRes.ramSpillPct), true, 'ramSpillPct must be finite');
    assert.equal(nanGuardRes.actualVramMb, 3000);
    assert.equal(nanGuardRes.ramSpillPct, 0);
  } finally {
    gpuRuntime.ollamaTagsCache = prevTagsCache;
  }
});
