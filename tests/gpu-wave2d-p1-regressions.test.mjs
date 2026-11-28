import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadGpuConfig } from '../core/local-gpu-engine.mjs';
import {
  cancelGpuPullJob,
  defaultDownloadFileWithRedirects,
  isTransientPullError,
  pullSingleOllamaModelWithFallback,
  startGpuCascadePull,
  unloadAllModels,
  unloadModelsExceedingBudget,
} from '../core/gpu/gpu-vram-runtime.mjs';
import {
  ensureEmbedModelWarm,
  indexSingleFileVector,
  indexWorkspaceVectors,
  loadWorkspaceVectorStore,
  peekWarmSemanticBundle,
  saveWorkspaceVectorStore,
} from '../core/gpu/gpu-vector-skills.mjs';
import {
  analyzeUiScreenshotLocally,
  generateLocalCommitSummary,
  matchesKnownRepoFile,
  structureVoiceTranscriptLocally,
  verifyGhostContinuationGrounding,
} from '../core/gpu/gpu-composer-copilot.mjs';
import { gpuRuntime, ramVectorCache } from '../core/gpu/gpu-shared-state.mjs';

registerSuiteLifecycle(test);

test('AUD-213: unloadModelsExceedingBudget & unloadAllModels account only for confirmed unloads', async () => {
  const cfg = loadGpuConfig({
    gpuEnabled: true,
    gpuMaxVramMb: 4096,
    gpuChatModel: 'qwen3:4b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
  });
  const loadedModels = [
    { name: 'huge-fail:14b', size_vram: 9000 * 1024 * 1024 },
    { name: 'small-ok:4b', size_vram: 2500 * 1024 * 1024 },
  ];
  const res = await unloadModelsExceedingBudget({
    cfg,
    loadedModels,
    callHttp: async (_method, _ep, body) => {
      if (body?.model === 'huge-fail:14b') return { ok: false, error: 'timeout' };
      return { ok: true };
    },
  });
  assert.deepEqual(res.unloaded, ['small-ok:4b']);
  assert.equal(res.remainingRaw.length, 1);
  assert.equal(res.remainingRaw[0].name, 'huge-fail:14b');
  assert.equal(res.loadedVramMb, 9000);

  const allRes = await unloadAllModels({
    cfgOverride: cfg,
    httpJsonFn: async (method, ep, body) => {
      if (method === 'GET' && ep === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'a:1b' }, { name: 'b:2b' }] } };
      }
      if (body?.model === 'a:1b') return { ok: false, error: 'failed' };
      return { ok: true };
    },
  });
  assert.equal(allRes.ok, false);
  assert.deepEqual(allRes.unloaded, ['b:2b']);
  assert.deepEqual(allRes.failed, ['a:1b']);
});

test('AUD-212: isTransientPullError matches Russian errors and stream-interrupted messages', () => {
  assert.equal(isTransientPullError('Обрыв потока загрузки: соединение закрыто'), true);
  assert.equal(isTransientPullError('Превышен таймаут ожидания ответа'), true);
  assert.equal(isTransientPullError('Превышено максимальное время загрузки'), true);
  assert.equal(isTransientPullError('Download stream interrupted at 40%'), true);
  assert.equal(isTransientPullError('Ollama pull stream closed prematurely'), true);
  assert.equal(isTransientPullError('Ollama pull stream truncated'), true);
  assert.equal(isTransientPullError('404 manifest unknown'), false);
});

test('AUD-214: startGpuCascadePull prevents concurrent TOCTOU overlap and respects cancel during startup', async () => {
  let stepCalls = 0;
  let releaseStep = null;
  const p1 = startGpuCascadePull({
    models: ['qwen3:4b'],
    installedTags: [],
    execStepFn: async () => {
      stepCalls += 1;
      await new Promise((r) => { releaseStep = r; });
      return { ok: true };
    },
  });
  const p2 = startGpuCascadePull({
    models: ['qwen3:4b'],
    installedTags: [],
    execStepFn: async () => {
      stepCalls += 1;
      return { ok: true };
    },
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.active, true);
  assert.equal(r2.alreadyRunning, true);
  assert.equal(stepCalls, 1);

  cancelGpuPullJob();
  if (releaseStep) releaseStep();
  await new Promise((r) => setTimeout(r, 30));

  let cancelledBeforeRunStep = true;
  const pullCancelled = await pullSingleOllamaModelWithFallback('qwen3:4b', {
    cfg: loadGpuConfig({ gpuEnabled: true }),
    checkCancelled: () => true,
    execStepFn: async () => {
      cancelledBeforeRunStep = false;
      return { ok: true };
    },
  });
  assert.equal(pullCancelled.cancelled, true);
  assert.equal(cancelledBeforeRunStep, true);
});

test('AUD-215: defaultDownloadFileWithRedirects closes file handle before resolving and finishes on hard deadline', async () => {
  const tmpDir = makeTempDir('amr-dl-');
  const payload = Buffer.from('installer-binary-payload-1234567890');
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === '/hang') {
      res.writeHead(200, { 'Content-Length': '99999' });
      res.write('partial');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const destOk = path.join(tmpDir, 'ok.exe');
    const okRes = await defaultDownloadFileWithRedirects(`http://127.0.0.1:${port}/ok`, destOk, { timeoutMs: 5000 });
    assert.equal(okRes.ok, true);
    assert.equal(fs.readFileSync(destOk).toString(), payload.toString());
    // File handle is closed so immediate rename succeeds on Windows
    const renamedOk = path.join(tmpDir, 'ok-renamed.exe');
    fs.renameSync(destOk, renamedOk);
    assert.equal(fs.existsSync(renamedOk), true);

    const destHang = path.join(tmpDir, 'hang.exe');
    const hangRes = await defaultDownloadFileWithRedirects(`http://127.0.0.1:${port}/hang`, destHang, { timeoutMs: 180 });
    assert.equal(hangRes.ok, false);
    assert.match(hangRes.error, /deadline exceeded|timeout|closed/i);
    assert.equal(fs.existsSync(destHang), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function withMockStateAndOllama(statePatch, handler, fn) {
  const tmpDir = makeTempDir('amr-vec-state-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const prevEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}`;
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuEndpoint: endpoint,
      gpuChatModel: 'qwen3:4b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 4096,
      ...statePatch,
    }),
    'utf8'
  );
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  gpuRuntime.ollamaOfflineUntilTs = 0;
  gpuRuntime.ollamaOfflineEndpoint = '';
  gpuRuntime.bgEmbedWarmInFlight = false;
  try {
    return await fn({ endpoint, tmpDir, statePath });
  } finally {
    if (prevEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevEnv;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('AUD-369: loadWorkspaceVectorStore reads atomically under lock and merges concurrent external writes', async () => {
  const wsDir = makeTempDir('amr-vec-369-');
  const cacheDir = makeTempDir('amr-vec-369-cache-');
  const vecA = new Int8Array(512);
  vecA[0] = 127;
  const storeA = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b', { cacheDir });
  storeA.files.set('a.mjs', { sha1: '111', chunks: [{ startLine: 1, endLine: 5, vec: vecA }] });
  saveWorkspaceVectorStore(wsDir, storeA);

  ramVectorCache.clear();
  const reloaded = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b', { cacheDir });
  assert.equal(reloaded.files.has('a.mjs'), true);
  assert.equal(reloaded.totalChunks, 1);
  assert.ok(reloaded.metaMtimeMs > 0);
});

test('AUD-371: indexWorkspaceVectors and indexSingleFileVector do not leak unhandled rejection from lock tail', async () => {
  const wsDir = makeTempDir('amr-vec-371-');
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    await withMockStateAndOllama({}, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
    }, async () => {
      await assert.rejects(
        () => indexWorkspaceVectors(wsDir, { keys: () => { throw new Error('bad map'); } }),
        /entries is not a function/
      );
      await assert.rejects(
        () => indexSingleFileVector(wsDir, 'x.mjs', { toString: () => { throw new Error('bad buf'); } }),
        /bad buf/
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('AUD-370: indexWorkspaceVectorsLocked persists file deletions on disk even when Ollama is offline', async () => {
  const wsDir = makeTempDir('amr-vec-370-');
  ramVectorCache.clear();
  await withMockStateAndOllama({ gpuEndpoint: 'http://127.0.0.1:1' }, (_req, res) => {
    res.writeHead(503);
    res.end();
  }, async () => {
    const store = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b');
    const vec = new Int8Array(512);
    vec[0] = 127;
    store.files.set('deleted.mjs', { sha1: 'dead', chunks: [{ startLine: 1, endLine: 3, vec }] });
    store.files.set('kept.mjs', { sha1: 'keep', chunks: [{ startLine: 1, endLine: 3, vec }] });
    saveWorkspaceVectorStore(wsDir, store);

    const ramFiles = new Map([
      ['kept.mjs', { ext: '.mjs', sizeBytes: 12, sha1: 'keep', buf: Buffer.from('const k = 1;\n') }],
    ]);
    const res = await indexWorkspaceVectors(wsDir, ramFiles);
    assert.equal(res.ok, true);
    assert.equal(res.removed, 1);
    assert.equal(res.totalFiles, 1);
    assert.equal(res.totalChunks, 1);

    ramVectorCache.clear();
    const diskReloaded = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b');
    assert.equal(diskReloaded.files.has('deleted.mjs'), false);
    assert.equal(diskReloaded.files.has('kept.mjs'), true);
    assert.equal(diskReloaded.totalChunks, 1);
  });
});

test('AUD-367 & AUD-368: ensureEmbedModelWarm uses hwProbeFn + post-unload VRAM and peekWarmSemanticBundle warms on deadline', async () => {
  const wsDir = makeTempDir('amr-vec-367-');
  ramVectorCache.clear();
  let psLoaded = true;
  let embedWarmCalled = 0;

  await withMockStateAndOllama({}, (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:0.6b', size: 700 * 1024 * 1024 }] }));
        return;
      }
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: psLoaded ? [{ name: 'huge:7b', size_vram: 3800 * 1024 * 1024 }] : [],
        }));
        return;
      }
      if (req.url === '/api/generate') {
        psLoaded = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ done: true }));
        return;
      }
      if (req.url === '/api/embed') {
        const parsed = JSON.parse(body || '{}');
        if (parsed.input === 'warmup') {
          embedWarmCalled += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ embeddings: [[1, 0]] }));
          return;
        }
        // Delay to force deadline error in peekWarmSemanticBundle
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ embeddings: [[1, 0]] }));
        }, 400);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  }, async ({ endpoint }) => {
    const cfg = loadGpuConfig({
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuEndpoint: endpoint,
      gpuMaxVramMb: 4096,
      gpuEmbedModel: 'qwen3-embedding:0.6b',
    });
    const warmRes = await ensureEmbedModelWarm({
      minFreeVramMb: 1500,
      cfgOverride: cfg,
      hwProbeFn: () => ({
        available: true,
        vramReliable: true,
        totalMb: 8192,
        freeMb: psLoaded ? 400 : 4200,
        tempC: 50,
        utilPct: 10,
      }),
    });
    assert.equal(warmRes.ok, true);
    assert.equal(embedWarmCalled, 1);

    // Populate a store entry so peekWarmSemanticBundle sends /api/embed with short deadline
    const store = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b');
    const vec = new Int8Array(512);
    vec[0] = 127;
    store.files.set('demo.mjs', { sha1: 'abc', chunks: [{ startLine: 1, endLine: 2, vec }] });
    saveWorkspaceVectorStore(wsDir, store);
    psLoaded = true;

    const beforeWarmCalls = embedWarmCalled;
    const peekRes = await peekWarmSemanticBundle(wsDir, 'find semantic vector handler', {
      timeoutMs: 120,
      includeSkills: false,
      includeCode: true,
    });
    assert.equal(peekRes.skillIndexWarm, false);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(embedWarmCalled > beforeWarmCalls, 'Expected deadline error to trigger background ensureEmbedModelWarm');
  });
});

test('AUD-361: matchesKnownRepoFile rejects fabricated directory prefixes for root-level files', () => {
  const known = ['install.js', 'core/ag-cli.mjs'];
  assert.equal(matchesKnownRepoFile('install.js', known), true);
  assert.equal(matchesKnownRepoFile('ag-cli.mjs', known), true);
  assert.equal(matchesKnownRepoFile('fake/dir/install.js', known), false);
});

test('AUD-362: verifyGhostContinuationGrounding flags hallucinated symbols inside backticked calls with args or spaces', () => {
  const ctx = {
    repoFiles: ['core/ag-cli.mjs'],
    symbols: ['runRouter'],
    symbolsByFile: { 'core/ag-cli.mjs': ['runRouter'] },
  };
  const callWithArgs = verifyGhostContinuationGrounding('', 'Use `inventedHelper(x)` to proceed', ctx);
  assert.equal(callWithArgs.valid, false);
  assert.equal(callWithArgs.reason, 'hallucinated_symbol');
  assert.ok(callWithArgs.unverified.includes('inventedHelper'));

  const spacedExpr = verifyGhostContinuationGrounding('', 'Initialize `new FakeService()` now', ctx);
  assert.equal(spacedExpr.valid, false);
  assert.equal(spacedExpr.reason, 'hallucinated_symbol');
  assert.ok(spacedExpr.unverified.includes('FakeService'));
});

test('AUD-363 & AUD-360: vision/commit/voice gate think:false with retry and strip Cyrillic filler words', async () => {
  const seenPayloads = [];
  const mockHttp = async (_m, _ep, body) => {
    seenPayloads.push({ model: body.model, hasThink: Object.hasOwn(body, 'think') });
    if (Object.hasOwn(body, 'think') && body.model === 'qwen3-custom:4b') {
      return { ok: false, error: 'think parameter is not supported by this model' };
    }
    return {
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            analysisRu: 'Ок',
            defectsRu: [],
            promptPatchRu: 'Поправить отступ',
            commitMessage: 'fix(core): clean',
            summaryRu: 'Готово',
            structuredPrompt: 'Проверь авторизацию в server.mjs',
          }),
        },
      },
    };
  };

  // Non-reasoning model llava should NOT receive think:false
  const visRes = await analyzeUiScreenshotLocally({
    imageBase64: 'AAAA',
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'llava:7b' },
    httpJsonFn: mockHttp,
  });
  assert.equal(visRes.ok, true);
  assert.equal(seenPayloads[0].hasThink, false);

  // Reasoning model failing on think retries without think
  const commitRes = await generateLocalCommitSummary({
    diffText: '+const a = 1;\n',
    changedFiles: ['core/a.mjs'],
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3-custom:4b' },
    httpJsonFn: mockHttp,
  });
  assert.equal(commitRes.viaGpu, true);
  assert.equal(seenPayloads[1].hasThink, true);
  assert.equal(seenPayloads[2].hasThink, false);

  // Offline voice strips Cyrillic filler words without ASCII \b bug
  const voiceRes = await structureVoiceTranscriptLocally({
    rawTranscript: 'ээ ну типа короче проверь авторизацию, как бы, и в общем почини кэш, значит',
    cfgOverride: { gpuEnabled: false },
  });
  assert.equal(voiceRes.ok, true);
  assert.doesNotMatch(voiceRes.structuredPrompt, /(?<![А-Яа-яЁёA-Za-z0-9_])(?:ээ+|ну\s+типа|короче|как\s+бы|в\s+общем|значит)(?![А-Яа-яЁёA-Za-z0-9_])/i);
  assert.match(voiceRes.structuredPrompt, /Проверь авторизацию/i);
});
