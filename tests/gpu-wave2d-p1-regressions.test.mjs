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
import { distillLocalFile, distillText } from '../core/gpu/gpu-distill.mjs';
import {
  critiqueEditedDiffLocally,
  generateIdleModuleSymbolCard,
  reviewGitDiffHunkLocally,
  runLocalProjectChat,
  scanAddedIdentifiersForRefBugs,
} from '../core/gpu/gpu-critic-chat.mjs';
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

  // AUD-539: Simulate concurrent external write to b.mjs in the same custom cacheDir mid-indexing
  const ramFilesMap = new Map([
    ['a.mjs', { ext: '.mjs', sizeBytes: 48, buf: Buffer.from('export function alphaFn(x) {\n  return x + 1;\n}\n'), sha1: '111' }],
    ['c.mjs', { ext: '.mjs', sizeBytes: 54, buf: Buffer.from('export function computeGamma(x) {\n  return x * 3 + 1;\n}\n'), sha1: '333' }],
  ]);
  const idxRes = await indexWorkspaceVectors(wsDir, ramFilesMap, {
    cacheDir,
    skipThermalGuard: true,
    cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:0.6b', gpuEmbedDim: 512 },
    embedBatchFn: async (inputs) => {
      // Simulate concurrent writer adding b.mjs on disk while indexWorkspaceVectors awaits embeddings
      const extStore = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b', { cacheDir, forceReload: true, skipCache: true });
      const vecB = new Int8Array(512);
      vecB[1] = 127;
      extStore.files.set('b.mjs', { sha1: '222', chunks: [{ startLine: 1, endLine: 4, vec: vecB }] });
      saveWorkspaceVectorStore(wsDir, extStore);
      const futureSec = (Math.max(Date.now(), reloaded.metaMtimeMs) + 3000) / 1000;
      try {
        fs.utimesSync(reloaded.metaPath, futureSec, futureSec);
      } catch {}
      return {
        ok: true,
        embeddings: inputs.map(() => Array.from({ length: 512 }, (_, idx) => (idx === 2 ? 1 : 0))),
      };
    },
  });
  assert.equal(idxRes.ok, true);

  ramVectorCache.clear();
  const merged = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b', { cacheDir });
  assert.equal(merged.files.has('a.mjs'), true, 'must keep a.mjs');
  assert.equal(merged.files.has('b.mjs'), true, 'must merge external b.mjs from custom cacheDir');
  assert.equal(merged.files.has('c.mjs'), true, 'must persist newly indexed c.mjs');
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
  const prevProbeCache = gpuRuntime.nvidiaProbeCache;
  const prevBgInFlight = gpuRuntime.bgEmbedWarmInFlight;
  const pendingEmbedTimers = new Set();
  let psLoaded = true;
  let embedWarmCalled = 0;

  try {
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
          // Wide margin (1200ms vs 80ms timeoutMs) so --test-concurrency=8 jitter never misses deadline
          const timer = setTimeout(() => {
            pendingEmbedTimers.delete(timer);
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ embeddings: [[1, 0]] }));
          }, 1200);
          timer.unref?.();
          pendingEmbedTimers.add(timer);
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
      gpuRuntime.nvidiaProbeCache = {
        ts: Date.now(),
        data: { available: true, vendor: 'nvidia', isDiscrete: true, vramReliable: true, totalMb: 16384, freeMb: 12000, tempC: 45, utilPct: 5 },
      };
      const peekRes = await peekWarmSemanticBundle(wsDir, 'find semantic vector handler', {
        timeoutMs: 80,
        includeSkills: false,
        includeCode: true,
      });
      assert.equal(peekRes.skillIndexWarm, false);
      const waitStart = Date.now();
      while ((embedWarmCalled <= beforeWarmCalls || gpuRuntime.bgEmbedWarmInFlight) && (Date.now() - waitStart) < 2500) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(embedWarmCalled > beforeWarmCalls, 'Expected deadline error to trigger background ensureEmbedModelWarm');
    });
  } finally {
    for (const timer of pendingEmbedTimers) clearTimeout(timer);
    pendingEmbedTimers.clear();
    gpuRuntime.nvidiaProbeCache = prevProbeCache;
    gpuRuntime.bgEmbedWarmInFlight = prevBgInFlight;
  }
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

test('AUD-437: distillText credits freed VRAM after unloadModelsExceedingBudget', async () => {
  const res = await distillText({
    text: 'Error: connection reset\n'.repeat(30),
    query: 'why error?',
    minFreeVramMb: 5500,
    cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 4096, gpuChatModel: 'qwen3:4b' },
    hwProbeFn: () => ({ available: true, vramReliable: true, totalMb: 16384, freeMb: 2000, tempC: 50, utilPct: 10 }),
    httpJsonFn: async (method, ep) => {
      if (method === 'GET' && ep === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'heavy:14b', size_vram: 9000 * 1024 * 1024 }] } };
      }
      if (method === 'GET' && ep === '/api/tags') {
        return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 2600 * 1024 * 1024 }] } };
      }
      if (method === 'POST' && ep === '/api/generate') {
        return { ok: true, data: { done: true } };
      }
      if (method === 'POST' && ep === '/api/chat') {
        return { ok: true, data: { message: { content: 'Connection reset summary' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.skippedLowVram, undefined);
});

test('AUD-440, AUD-436, AUD-435: distillLocalFile checks symlink realpath, handles endLine-only/OOB, and slices UTF-8 BOM >2MB', async () => {
  const wsDir = makeTempDir('amr-distill-ws-');
  const secretEnv = path.join(wsDir, '.env');
  fs.writeFileSync(secretEnv, 'SECRET_TOKEN=supersecret\n', 'utf8');
  const linkPath = path.join(wsDir, 'innocent.log');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(secretEnv, linkPath, 'file');
    symlinkCreated = true;
  } catch {}
  if (symlinkCreated) {
    const blocked = await distillLocalFile({ filePath: 'innocent.log', workspaceRoot: wsDir });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
  }

  // Small file out-of-bounds and inverted range must return explicit error (not full file)
  const smallPath = path.join(wsDir, 'small.log');
  fs.writeFileSync(smallPath, 'L1\nL2\nL3\n', 'utf8');
  const oobSmall = await distillLocalFile({ filePath: 'small.log', workspaceRoot: wsDir, startLine: 100 });
  assert.equal(oobSmall.ok, false);
  assert.match(oobSmall.error, /out of bounds/i);
  const invSmall = await distillLocalFile({ filePath: 'small.log', workspaceRoot: wsDir, startLine: 3, endLine: 1 });
  assert.equal(invSmall.ok, false);
  assert.match(invSmall.error, /startLine.*endLine/i);

  // >2MB UTF-8 BOM file: endLine-only slice & OOB check
  const bigBomPath = path.join(wsDir, 'big-bom.log');
  const bom = Buffer.from([0xEF, 0xBB, 0xBF]);
  const line = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n';
  const linesCount = 36000; // ~2.3MB
  const fd = fs.openSync(bigBomPath, 'w');
  fs.writeSync(fd, bom);
  const chunk = Buffer.from(line.repeat(1000), 'utf8');
  for (let i = 0; i < 36; i++) fs.writeSync(fd, chunk);
  fs.closeSync(fd);

  let capturedPrompt = '';
  const sliceBom = await distillLocalFile({
    filePath: 'big-bom.log',
    workspaceRoot: wsDir,
    endLine: 4,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b' },
    httpJsonFn: async (method, ep, body) => {
      if (method === 'GET' && ep === '/api/ps') return { ok: true, data: { models: [] } };
      if (method === 'GET' && ep === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 2600 * 1024 * 1024 }] } };
      capturedPrompt = body?.messages?.[1]?.content || '';
      return { ok: true, data: { message: { content: 'Bom slice summary' } } };
    },
  });
  assert.equal(sliceBom.ok, true);
  assert.doesNotMatch(capturedPrompt, /TRUNCATED LARGE FILE/);

  const oobBom = await distillLocalFile({ filePath: 'big-bom.log', workspaceRoot: wsDir, startLine: linesCount + 500 });
  assert.equal(oobBom.ok, false);
  assert.match(oobBom.error, /out of bounds/i);
});

test('AUD-476: scanAddedIdentifiersForRefBugs catches undeclared calls, ASI imports, and re-exports', () => {
  const code = [
    "import './init.mjs'",
    'undeclaredCall(1);',
    "import { realDep } from './dep.mjs';",
    "export { foo as barAlias } from './other.mjs';",
    'class Demo {',
    '  validMethod(a) {',
    '    return a + realDep();',
    '  }',
    '}',
    'const x = barAlias();',
  ].join('\n');
  const res = scanAddedIdentifiersForRefBugs('', code, '.mjs');
  assert.equal(res.ok, false);
  const joinedIssues = res.issues.join('\n');
  assert.match(joinedIssues, /"undeclaredCall"/);
  assert.match(joinedIssues, /"barAlias"/);
  assert.doesNotMatch(joinedIssues, /"validMethod"/);
});

test('AUD-477, AUD-474, AUD-475: critic/chat handle tag check, think fallback, 2nd-hop preservation, and keptHistoryTokens', async () => {
  const prevTags = new Map(gpuRuntime.ollamaTagsCache.map);
  const prevEndpoint = gpuRuntime.ollamaTagsCache.endpoint;
  gpuRuntime.ollamaTagsCache = {
    ts: Date.now(),
    endpoint: 'http://127.0.0.1:11434',
    map: new Map([['qwen3:4b', 2500 * 1024 * 1024]]),
  };
  try {
    // AUD-477: critiqueEditedDiffLocally skips unpulled model and retries on think error
    const criticCalls = [];
    const criticRes = await critiqueEditedDiffLocally({
      oldText: 'const a = 1;\n',
      newText: 'const a = 1;\nconst b = a + 2;\nconst c = b * 3;\n',
      filePath: 'demo.mjs',
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'unpulled:14b', gpuMaxVramMb: 16384 },
      httpJsonFn: async (_m, _ep, body) => {
        criticCalls.push({ model: body.model, hasThink: Object.hasOwn(body, 'think') });
        if (Object.hasOwn(body, 'think')) return { ok: false, error: 'think not supported' };
        return { ok: true, data: { message: { content: 'OK' } } };
      },
    });
    assert.equal(criticRes.ok, true);
    assert.equal(criticCalls[0].model, 'qwen3:4b');
    assert.equal(criticCalls[0].hasThink, true);
    assert.equal(criticCalls[1].hasThink, false);

    // AUD-477: symbolCard & bugbot gate think on reasoning models and retry on think error
    let cardRetries = 0;
    const cardRes = await generateIdleModuleSymbolCard({
      relPath: 'a.mjs',
      codeText: 'export function alpha() { return 1; }\n',
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b' },
      httpJsonFn: async (_m, _ep, body) => {
        cardRetries += 1;
        if (Object.hasOwn(body, 'think')) return { ok: false, error: 'think unsupported' };
        return { ok: true, data: { message: { content: '{"purposeRu":"А","purposeEn":"A","keyContracts":"alpha"}' } } };
      },
    });
    assert.equal(cardRes.ok, true);
    assert.equal(cardRetries, 2);

    let bugRetries = 0;
    const bugRes = await reviewGitDiffHunkLocally({
      relPath: 'a.mjs',
      diffText: '+export function beta() { return 1; }\n',
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b' },
      httpJsonFn: async (_m, _ep, body) => {
        bugRetries += 1;
        if (Object.hasOwn(body, 'think')) return { ok: false, error: 'think unsupported' };
        return { ok: true, data: { message: { content: '{"findings":[]}' } } };
      },
    });
    assert.equal(bugRes.ok, true);
    assert.equal(bugRetries, 2);
  } finally {
    gpuRuntime.ollamaTagsCache = { ts: 0, endpoint: prevEndpoint, map: prevTags };
  }

  // AUD-474 & AUD-475 & AUD-477 in runLocalProjectChat
  const chatBodies = [];
  const hugeRag = 'const fillerLine = 1;\n'.repeat(600);
  const longHistory = [
    { role: 'user', content: 'H'.repeat(3000) },
    { role: 'assistant', content: 'A'.repeat(3000) },
  ];
  const chatRes = await runLocalProjectChat({
    query: 'Explain helperTarget',
    ragContext: hugeRag,
    ragSources: [{ file: 'core/a.mjs', startLine: 1, endLine: 20, score: 0.9 }],
    repoFiles: ['core/a.mjs', 'core/b.mjs'],
    repoSymbols: ['helperTarget', 'secondHopSym'],
    symbolsByFile: { 'core/a.mjs': ['helperTarget'], 'core/b.mjs': ['secondHopSym'] },
    messages: longHistory,
    enableThinking: false,
    enableClaimVerifier: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b', gpuContextTokens: 4096 },
    fetchExtraSlicesFn: async () => [
      { file: 'core/b.mjs', startLine: 10, endLine: 15, symbol: 'secondHopSym', snippetText: 'export function secondHopSym() { return 42; }' },
    ],
    httpJsonFn: async (method, ep, body) => {
      if (method === 'GET' && ep === '/api/ps') return { ok: true, data: { models: [] } };
      if (method === 'GET' && ep === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 2500 * 1024 * 1024 }] } };
      chatBodies.push(body);
      if (Object.hasOwn(body, 'think')) return { ok: false, error: 'think unsupported' };
      if (chatBodies.length === 2) {
        return { ok: true, data: { message: { content: 'Call `secondHopSym()` in `core/a.mjs`' } } };
      }
      if (body?.format) {
        return { ok: true, data: { message: { content: '{"verified":true,"unsupportedClaims":[]}' } } };
      }
      return { ok: true, data: { message: { content: 'Found `secondHopSym` in `core/b.mjs`' } } };
    },
  });
  assert.equal(chatRes.ok, true);
  // Hop 2 & claim verifier must contain 2nd-hop slice even with large base RAG
  const hop2Req = chatBodies.find((b) => String(b?.messages?.at(-1)?.content || '').includes('secondHopSym() { return 42; }'));
  assert.ok(hop2Req, 'Expected 2nd-hop slice to survive capStringByCharsOnLine in hopTurnContent');
  // Hop 2 num_ctx must account for keptHistoryTokens (not underestimate below Hop 1 num_ctx)
  assert.ok(hop2Req.options.num_ctx >= chatBodies[0].options.num_ctx);
  // Verifier request must also receive 2nd-hop slice
  const verifierReq = chatBodies.find((b) => b?.format && String(b?.messages?.[1]?.content || '').includes('secondHopSym() { return 42; }'));
  assert.ok(verifierReq, 'Expected verifyChatClaimsLocally to receive 2nd-hop slice');
  // Once think failed in Hop 1, Hop 2 should not re-add think
  assert.equal(Object.hasOwn(hop2Req, 'think'), false);
});
