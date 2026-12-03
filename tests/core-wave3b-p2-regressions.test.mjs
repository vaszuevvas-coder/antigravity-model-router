import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  continuationCache,
  getGpuDistillCacheFile,
  gpuRuntime,
  loadGpuConfig,
  probeNvidiaGpu,
  ramDistillCache,
  ramSkillVectorCache,
  ramVectorCache,
} from '../core/gpu/gpu-shared-state.mjs';
import { ensureOllamaRunning, findOllamaBinary } from '../core/gpu/gpu-vram-runtime.mjs';
import {
  computeSafeNumCtx,
  distillLocalFile,
  distillText,
  ensureDistillCacheLoaded,
  persistDistillCacheNow,
} from '../core/gpu/gpu-distill.mjs';
import {
  discoverSkillSemanticEntries,
  embedTexts,
  getVectorBlobCachePaths,
  getVectorStorePaths,
  indexSkillVectors,
  indexWorkspaceVectors,
  loadWorkspaceVectorStore,
  peekWarmSemanticBundle,
  saveWorkspaceVectorStore,
} from '../core/gpu/gpu-vector-skills.mjs';
import {
  generateIdleModuleSymbolCard,
  reviewGitDiffHunkLocally,
  runLocalProjectChat,
  verifyChatClaimsLocally,
} from '../core/gpu/gpu-critic-chat.mjs';
import {
  generatePromptContinuation,
  sanitizeGhostContinuation,
} from '../core/gpu/gpu-composer-copilot.mjs';
import {
  getHardwareProfile,
  probeAnyGpu,
  recommendHardwareSettings,
  syncMcpRamBudget,
} from '../core/hardware-profiler.mjs';
import {
  getCpuLiveActivity,
  getCpuPoolStats,
  runCpuBatch,
  shutdownCpuPool,
} from '../core/cpu-worker-pool.mjs';
import { rerankCandidates } from '../core/cpu-reranker.mjs';
import { saveReadSnapshot } from '../core/cpu-delta-reread.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// Subgroup 3B.1: AUD-062, AUD-052, AUD-063, AUD-157, AUD-325, AUD-326,
//                AUD-329, AUD-327, AUD-328, AUD-324, AUD-050
// =============================================================================

test('AUD-062: probeNvidiaGpu scans all CSV lines, skips 0/N/A VRAM, and picks max-VRAM adapter', () => {
  const prevCache = gpuRuntime.nvidiaProbeCache;
  try {
    const res = probeNvidiaGpu(true, () => [
      'Virtual Display, 0, 0, 0, [Not Supported], [N/A]',
      'NVIDIA GeForce RTX 3060, 12288, 1000, 11288, 45, 5',
      'NVIDIA GeForce RTX 4070 Ti SUPER, 16384, 512, 15872, 42, 2',
      'Broken Row, [N/A], 0, 0, 0, 0',
    ].join('\n'));
    assert.equal(res.available, true);
    assert.equal(res.vendor, 'nvidia');
    assert.equal(res.name, 'NVIDIA GeForce RTX 4070 Ti SUPER');
    assert.equal(res.totalMb, 16384);
    assert.equal(res.freeMb, 15872);

    // When all rows have 0 or non-numeric VRAM, falls back away from invalid NVIDIA row
    const invalidRes = probeNvidiaGpu(true, () => 'Ghost Adapter, [N/A], 0, 0, 0, 0\nZero Adapter, 0, 0, 0, 0, 0');
    assert.notEqual(invalidRes.name, 'Ghost Adapter');
    assert.notEqual(invalidRes.name, 'Zero Adapter');
  } finally {
    gpuRuntime.nvidiaProbeCache = prevCache;
  }
});

test('AUD-052 & AUD-063: loadGpuConfig preserves normalized uiLanguage and trims gpuEndpoint before slash strip', () => {
  const cfg = loadGpuConfig({
    gpuEnabled: true,
    gpuEndpoint: '  http://127.0.0.1:11435///  ',
    gpuChatModel: 'qwen3.5:9b',
    gpuEmbedModel: 'qwen3-embedding:4b',
    uiLanguage: 'ru-RU',
  });
  assert.equal(cfg.gpuEndpoint, 'http://127.0.0.1:11435');
  assert.equal(cfg.uiLanguage, 'ru');

  const emptyEndpointCfg = loadGpuConfig({
    gpuEnabled: true,
    gpuEndpoint: '   ///   ',
    gpuChatModel: 'qwen3.5:9b',
    gpuEmbedModel: 'qwen3-embedding:4b',
  });
  assert.equal(emptyEndpointCfg.gpuEndpoint, 'http://127.0.0.1:11434');
});

test('AUD-157: ensureOllamaRunningImpl passes cfg to findOllamaBinary(false, cfg)', async () => {
  const tmpDir = makeTempDir('amr-w3b-157-');
  const binName = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  const dummyBin = path.join(tmpDir, binName);
  fs.writeFileSync(dummyBin, 'not-a-valid-executable', 'utf8');

  const srv = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });

  const prevSpawnTs = gpuRuntime.lastOllamaSpawnTs;
  const prevOfflineTs = gpuRuntime.ollamaOfflineUntilTs;
  const prevOfflineEp = gpuRuntime.ollamaOfflineEndpoint;
  const prevBinCache = gpuRuntime.ollamaBinCache;
  try {
    gpuRuntime.lastOllamaSpawnTs = 0;
    gpuRuntime.ollamaOfflineUntilTs = 0;
    gpuRuntime.ollamaOfflineEndpoint = '';
    gpuRuntime.ollamaBinCache = { ts: 0, path: null };

    const found = findOllamaBinary(false, { gpuOllamaDir: tmpDir });
    assert.equal(found, dummyBin);

    const res = await ensureOllamaRunning({
      gpuEnabled: true,
      gpuAutoStart: true,
      gpuEndpoint: `http://127.0.0.1:${port}`,
      gpuChatModel: 'qwen3.5:9b',
      gpuEmbedModel: 'qwen3-embedding:4b',
      gpuOllamaDir: tmpDir,
      gpuModelsDir: '',
    });
    assert.equal(res.ok, false);
    assert.notEqual(res.error, 'Ollama binary not found');
    assert.match(String(res.error || ''), /Failed to start ollama serve|exited early/i);
  } finally {
    gpuRuntime.lastOllamaSpawnTs = prevSpawnTs;
    gpuRuntime.ollamaOfflineUntilTs = prevOfflineTs;
    gpuRuntime.ollamaOfflineEndpoint = prevOfflineEp;
    gpuRuntime.ollamaBinCache = prevBinCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-325 & AUD-326: dynamic TUNNEL_CACHE_DIR reloads distill cache and persistDistillCacheNow merges sibling entries', () => {
  const tmpA = makeTempDir('amr-w3b-325a-');
  const tmpB = makeTempDir('amr-w3b-325b-');
  const prevEnv = process.env.TUNNEL_CACHE_DIR;
  const prevLoaded = gpuRuntime.ramDistillCacheLoaded;
  const prevPath = gpuRuntime.ramDistillCachePath;
  const prevCacheEntries = Array.from(ramDistillCache.entries());
  try {
    const now = Date.now();
    fs.writeFileSync(
      path.join(tmpA, 'gpu-distill-cache.json'),
      JSON.stringify({ version: 1, entries: [['keyA', { kind: 'distill', ts: now, res: { ok: true, digest: 'A' } }]] }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpB, 'gpu-distill-cache.json'),
      JSON.stringify({ version: 1, entries: [['keyB', { kind: 'distill', ts: now, res: { ok: true, digest: 'B' } }]] }),
      'utf8'
    );

    ramDistillCache.clear();
    gpuRuntime.ramDistillCacheLoaded = false;
    gpuRuntime.ramDistillCachePath = '';

    process.env.TUNNEL_CACHE_DIR = tmpA;
    ensureDistillCacheLoaded();
    assert.equal(getGpuDistillCacheFile(), path.join(tmpA, 'gpu-distill-cache.json'));
    assert.equal(ramDistillCache.has('keyA'), true);
    assert.equal(ramDistillCache.has('keyB'), false);

    // Switch TUNNEL_CACHE_DIR -> must reload from tmpB and clear stale tmpA keys
    process.env.TUNNEL_CACHE_DIR = tmpB;
    ensureDistillCacheLoaded();
    assert.equal(getGpuDistillCacheFile(), path.join(tmpB, 'gpu-distill-cache.json'));
    assert.equal(ramDistillCache.has('keyA'), false);
    assert.equal(ramDistillCache.has('keyB'), true);

    // AUD-326: sibling process writes keySibling to disk while RAM has keyLocal
    fs.writeFileSync(
      path.join(tmpB, 'gpu-distill-cache.json'),
      JSON.stringify({
        version: 1,
        entries: [
          ['keyB', { kind: 'distill', ts: now, res: { ok: true, digest: 'B' } }],
          ['keySibling', { kind: 'distill', ts: now + 10, res: { ok: true, digest: 'S' } }],
        ],
      }),
      'utf8'
    );
    ramDistillCache.set('keyLocal', { kind: 'distill', ts: now + 20, res: { ok: true, digest: 'L' } });
    persistDistillCacheNow();
    const mergedDisk = JSON.parse(fs.readFileSync(path.join(tmpB, 'gpu-distill-cache.json'), 'utf8'));
    const keys = new Set((mergedDisk.entries || []).map((e) => e[0]));
    assert.equal(keys.has('keySibling'), true);
    assert.equal(keys.has('keyLocal'), true);
  } finally {
    if (prevEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevEnv;
    ramDistillCache.clear();
    for (const [k, v] of prevCacheEntries) ramDistillCache.set(k, v);
    gpuRuntime.ramDistillCacheLoaded = prevLoaded;
    gpuRuntime.ramDistillCachePath = prevPath;
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

test('AUD-329: computeSafeNumCtx treats NVIDIA hw.freeMb === 0 as 0 free VRAM instead of totalMb - 1024', () => {
  const ctxBusy = computeSafeNumCtx(
    { gpuMaxVramMb: 16384, gpuContextTokens: 16384 },
    { available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 0 },
    [],
    25000
  );
  assert.equal(ctxBusy, 4096);

  const ctxFree = computeSafeNumCtx(
    { gpuMaxVramMb: 16384, gpuContextTokens: 16384 },
    { available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14000 },
    [],
    25000
  );
  assert.equal(ctxFree, 16384);
});

test('AUD-327 & AUD-328: @file delegation forwards cache/thermal flags and distillText honors cfgOverride.uiLanguage', async () => {
  const tmpDir = makeTempDir('amr-w3b-327-');
  const logFile = path.join(tmpDir, 'sample.log');
  fs.writeFileSync(logFile, 'ERROR: timeout in module A\n'.repeat(5), 'utf8');

  try {
    let chatCalls = 0;
    const mockHttp = async (_method, reqPath) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
      if (reqPath === '/api/chat') {
        chatCalls += 1;
        return { ok: true, data: { message: { content: `digest-${chatCalls}` } } };
      }
      return { ok: false };
    };

    // High temp/util would block unless skipThermalGuard=true is forwarded across @file: -> distillLocalFile -> distillText
    const hotHw = () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14000, tempC: 95, utilPct: 99 });
    const res1 = await distillText({
      text: `@file:${logFile}`,
      workspaceRoot: tmpDir,
      useDistillCache: true,
      skipThermalGuard: true,
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384 },
      hwProbeFn: hotHw,
      httpJsonFn: mockHttp,
    });
    assert.equal(res1.ok, true);
    assert.equal(chatCalls, 1);

    // Second call with _bypassCache: true must NOT hit RAM cache (must invoke chat again)
    const res2 = await distillText({
      text: `@file:${logFile}`,
      workspaceRoot: tmpDir,
      useDistillCache: true,
      _bypassCache: true,
      skipThermalGuard: true,
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384 },
      hwProbeFn: hotHw,
      httpJsonFn: mockHttp,
    });
    assert.equal(res2.ok, true);
    assert.equal(chatCalls, 2);

    // AUD-328: cfgOverride.uiLanguage='ru' produces Russian VRAM cap error even when global state is EN
    const capRes = await distillText({
      text: 'some log input that triggers vram cap check',
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuMaxVramMb: 4096, uiLanguage: 'ru' },
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 4096, freeMb: 3500 }),
      httpJsonFn: async (_m, reqPath) => {
        if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
        if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8e9 }] } };
        return { ok: false };
      },
    });
    assert.equal(capRes.ok, false);
    assert.equal(capRes.skippedVramCap, true);
    assert.match(capRes.error, /[А-Яа-яЁё]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-324: distillText handles NaN timeoutMs in non-strict mode and guards strictTimeout retry budget', async () => {
  const timeouts = [];
  const resNonStrict = await distillText({
    text: 'hello log line for timeout check',
    timeoutMs: Number.NaN,
    strictTimeout: false,
    _bypassCache: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384 },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14000 }),
    httpJsonFn: async (_m, reqPath, _b, tMs) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
      if (reqPath === '/api/chat') {
        timeouts.push(tMs);
        return { ok: true, data: { message: { content: 'ok' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(resNonStrict.ok, true);
  assert.ok(timeouts[0] >= 55000, `Expected >=55000ms for cold non-strict NaN timeout, got ${timeouts[0]}`);

  // strictTimeout: first call consumes entire budget -> retry must be skipped (< 1000ms left)
  let strictChatCalls = 0;
  const strictRes = await distillText({
    text: 'strict timeout log line',
    timeoutMs: 1500,
    strictTimeout: true,
    _bypassCache: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384 },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14000 }),
    httpJsonFn: async (_m, reqPath) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
      if (reqPath === '/api/chat') {
        strictChatCalls += 1;
        await new Promise((r) => setTimeout(r, 700));
        return { ok: false, error: 'unsupported field think' };
      }
      return { ok: false };
    },
  });
  assert.equal(strictRes.ok, false);
  assert.equal(strictChatCalls, 1, 'Retry must be skipped when <1000ms remains in strictTimeout budget');
});

test('AUD-050: distillLocalFile slices >2MB UTF-16LE/BE files by startLine/endLine instead of head+tail fallback', async () => {
  const tmpDir = makeTempDir('amr-w3b-050-');
  const utf16LePath = path.join(tmpDir, 'big-le.log');
  const utf16BePath = path.join(tmpDir, 'big-be.log');

  try {
    const linePrefix = 'PAYLOAD-LINE-';
    const padding = 'X'.repeat(80);
    const totalLines = 12000; // ~2.2+ MB in UTF-16
    const lines = [];
    for (let i = 1; i <= totalLines; i++) {
      lines.push(`${linePrefix}${String(i).padStart(5, '0')}-${padding}`);
    }
    const text = lines.join('\n');
    const leBody = Buffer.from(text, 'utf16le');
    const leFileBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), leBody]);
    fs.writeFileSync(utf16LePath, leFileBuf);

    const beBody = Buffer.from(leBody);
    for (let i = 0; i + 1 < beBody.length; i += 2) {
      const t = beBody[i];
      beBody[i] = beBody[i + 1];
      beBody[i + 1] = t;
    }
    fs.writeFileSync(utf16BePath, Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));

    for (const filePath of [utf16LePath, utf16BePath]) {
      let sentPrompt = '';
      const res = await distillLocalFile({
        filePath,
        workspaceRoot: tmpDir,
        startLine: 6000,
        endLine: 6002,
        cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384 },
        hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14000 }),
        httpJsonFn: async (_m, reqPath, body) => {
          if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
          if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
          if (reqPath === '/api/chat') {
            sentPrompt = String(body?.messages?.[1]?.content || '');
            return { ok: true, data: { message: { content: 'sliced ok' } } };
          }
          return { ok: false };
        },
      });
      assert.equal(res.ok, true);
      assert.ok(sentPrompt.includes('PAYLOAD-LINE-06000-'), `Expected L6000 in ${path.basename(filePath)}`);
      assert.ok(sentPrompt.includes('PAYLOAD-LINE-06002-'), `Expected L6002 in ${path.basename(filePath)}`);
      assert.equal(sentPrompt.includes('TRUNCATED LARGE FILE'), false, 'Must not fall back to head+tail truncation');
      assert.equal(sentPrompt.includes('PAYLOAD-LINE-00001-'), false, 'Must not include line 1 when slicing L6000-L6002');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


// =============================================================================
// Subgroup 3B.2: SEAM-030, AUD-053, AUD-220, AUD-221, AUD-218, AUD-219, AUD-222,
//                AUD-051, AUD-360, AUD-355, AUD-357, AUD-049, AUD-212, AUD-213
// =============================================================================

test('AUD-220: embedTexts includes truncate:true in /api/embed JSON payload', async () => {
  let receivedBody = null;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:0.6b', size: 600e6 }] }));
        return;
      }
      if (req.url === '/api/embed') {
        receivedBody = JSON.parse(raw || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: [Array(512).fill(0.1)] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const res = await embedTexts(['hello world'], 'document', {
      cfgOverride: {
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEndpoint: `http://127.0.0.1:${port}`,
        gpuEmbedModel: 'qwen3-embedding:0.6b',
        gpuMaxVramMb: 8192,
      },
    });
    assert.equal(res.ok, true);
    assert.equal(receivedBody?.truncate, true);
  } finally {
    await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
  }
});

test('AUD-221: getVectorStorePaths/loadWorkspaceVectorStore normalize relative wsRoot and invalidate RAM cache on gpuEmbedDim change', () => {
  const tmpDir = makeTempDir('amr-w3b-221-');
  const cacheDir = path.join(tmpDir, 'cache');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  const prevCwd = process.cwd();
  try {
    process.chdir(tmpDir);
    const pRel = getVectorStorePaths('./ws', 'qwen3-embedding:4b');
    const pAbs = getVectorStorePaths(wsDir, 'qwen3-embedding:4b');
    assert.equal(pRel.metaPath, pAbs.metaPath);

    const store = loadWorkspaceVectorStore('./ws', 'qwen3-embedding:4b', {
      cacheDir,
      cfgOverride: { gpuEnabled: true, gpuEmbedModel: 'qwen3-embedding:4b', gpuEmbedDim: 512 },
    });
    const vec512 = new Int8Array(512);
    vec512[0] = 100;
    store.dim = 512;
    store.nativeDim = 2560;
    store.configuredDim = 512;
    store.files.set('a.mjs', { sha1: 'aaa', chunks: [{ startLine: 1, endLine: 3, vec: vec512 }] });
    const saveRes = saveWorkspaceVectorStore(wsDir, store);
    assert.equal(saveRes.ok, true);

    // Changing gpuEmbedDim to 1024 must NOT return stale 512-dim RAM cache slot
    const reloaded1024 = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:4b', {
      cacheDir,
      cfgOverride: { gpuEnabled: true, gpuEmbedModel: 'qwen3-embedding:4b', gpuEmbedDim: 1024 },
    });
    assert.equal(reloaded1024.files.size, 0);
  } finally {
    process.chdir(prevCwd);
    ramVectorCache.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-218 & AUD-219: indexWorkspaceVectors fails fast on skippedVramCap/total failure and uses stable native blob cache key for non-Qwen3', async () => {
  const tmpDir = makeTempDir('amr-w3b-218-');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  try {
    // AUD-219: non-Qwen3 blob cache paths are identical regardless of dim (0 vs 768)
    const p0 = getVectorBlobCachePaths('nomic-embed-text:latest', 0, { cacheDir });
    const p768 = getVectorBlobCachePaths('nomic-embed-text:latest', 768, { cacheDir });
    assert.equal(p0.metaPath, p768.metaPath);
    assert.equal(p0.binPath, p768.binPath);

    // AUD-218: skippedVramCap aborts immediately without per-chunk fallback and returns ok:false
    const ramFilesMap = new Map([
      ['src/a.mjs', { buf: Buffer.from('export function alpha() { return 1; }\n'.repeat(10)), ext: '.mjs', sizeBytes: 380 }],
      ['src/b.mjs', { buf: Buffer.from('export function beta() { return 2; }\n'.repeat(10)), ext: '.mjs', sizeBytes: 370 }],
    ]);
    let embedCalls = 0;
    const vramFail = await indexWorkspaceVectors(tmpDir, ramFilesMap, {
      cacheDir,
      skipThermalGuard: true,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'nomic-embed-text' },
      embedBatchFn: async () => {
        embedCalls += 1;
        return { ok: false, skippedVramCap: true, error: 'Embed model exceeds VRAM cap' };
      },
    });
    assert.equal(vramFail.ok, false);
    assert.equal(vramFail.skippedVramCap, true);
    assert.equal(embedCalls, 1, 'Must break without per-chunk fallback on skippedVramCap');

    // AUD-218: generic total batch + per-chunk failure returns ok:false
    const totalFail = await indexWorkspaceVectors(tmpDir, ramFilesMap, {
      cacheDir,
      skipThermalGuard: true,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'nomic-embed-text' },
      embedBatchFn: async () => ({ ok: false, error: 'HTTP 500 embed down' }),
    });
    assert.equal(totalFail.ok, false);
    assert.match(String(totalFail.error || ''), /HTTP 500 embed down/);
  } finally {
    ramVectorCache.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SEAM-030 & AUD-222 & AUD-053: dynamic cache dir + locked skill vector store + symlinked/junction skill dirs', async () => {
  const tmpDir = makeTempDir('amr-w3b-seam030-');
  const cacheA = path.join(tmpDir, 'cacheA');
  const cacheB = path.join(tmpDir, 'cacheB');
  const realSkillDir = path.join(tmpDir, 'real-skill');
  const skillsRoot = path.join(tmpDir, 'skills-root');
  fs.mkdirSync(cacheA, { recursive: true });
  fs.mkdirSync(cacheB, { recursive: true });
  fs.mkdirSync(realSkillDir, { recursive: true });
  fs.mkdirSync(skillsRoot, { recursive: true });

  fs.writeFileSync(
    path.join(realSkillDir, 'SKILL.md'),
    '---\nname: linked-demo-skill\ndescription: Skill loaded through symlink or junction directory.\n---\n\n## Steps\nVerify linked skill discovery and locked skill store persistence.\n',
    'utf8'
  );
  const linkPath = path.join(skillsRoot, 'linked-demo-skill');
  fs.symlinkSync(realSkillDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  try {
    const discovered = discoverSkillSemanticEntries(skillsRoot);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].slug, 'linked-demo-skill');

    process.env.TUNNEL_CACHE_DIR = cacheA;
    const resA = await indexSkillVectors({
      wsAbsRoot: tmpDir,
      discoveryOptions: { homeDir: path.join(tmpDir, 'empty-home'), extraDirs: [skillsRoot] },
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:0.6b', gpuEmbedDim: 512 },
      embedBatchFn: async (texts) => texts.map(() => Array(512).fill(0.05)),
    });
    assert.equal(resA.ok, true);
    assert.ok(resA.store.storePath.startsWith(cacheA));
    assert.equal(fs.existsSync(resA.store.storePath), true);

    process.env.TUNNEL_CACHE_DIR = cacheB;
    const resB = await indexSkillVectors({
      wsAbsRoot: tmpDir,
      discoveryOptions: { homeDir: path.join(tmpDir, 'empty-home'), extraDirs: [skillsRoot] },
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:0.6b', gpuEmbedDim: 512 },
      embedBatchFn: async (texts) => texts.map(() => Array(512).fill(0.05)),
    });
    assert.equal(resB.ok, true);
    assert.ok(resB.store.storePath.startsWith(cacheB));
    assert.equal(fs.existsSync(resB.store.storePath), true);
  } finally {
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    ramSkillVectorCache.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-051: peekWarmSemanticBundle respects SKILL_SYNC_CHECK_TTL_MS on empty skill store and never cold-starts Ollama', async () => {
  const tmpDir = makeTempDir('amr-w3b-051-');
  const binDir = path.join(tmpDir, 'fake-ollama');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, process.platform === 'win32' ? 'ollama.exe' : 'ollama'), 'fake', 'utf8');

  const srv = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });

  const prevEnv = process.env.TUNNEL_CACHE_DIR;
  const prevSpawnTs = gpuRuntime.lastOllamaSpawnTs;
  const prevOfflineTs = gpuRuntime.ollamaOfflineUntilTs;
  const prevCheckMap = gpuRuntime.lastSkillSyncCheckByScope;
  const prevInFlightMap = gpuRuntime.bgSkillIndexInFlightByScope;
  try {
    process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, 'cache');
    fs.mkdirSync(process.env.TUNNEL_CACHE_DIR, { recursive: true });
    gpuRuntime.lastOllamaSpawnTs = 0;
    gpuRuntime.ollamaOfflineUntilTs = 0;
    gpuRuntime.lastSkillSyncCheckByScope = new Map();
    gpuRuntime.bgSkillIndexInFlightByScope = new Map();
    ramSkillVectorCache.clear();

    const cfgOverride = {
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuAutoStart: true,
      gpuOllamaDir: binDir,
      gpuEndpoint: `http://127.0.0.1:${port}`,
      gpuEmbedModel: 'qwen3-embedding:0.6b',
    };

    const res1 = await peekWarmSemanticBundle(tmpDir, 'check skill routing and indexing', {
      includeCode: false,
      includeSkills: true,
      cfgOverride,
    });
    assert.equal(res1.skillIndexWarm, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(gpuRuntime.lastOllamaSpawnTs, 0, 'peekWarmSemanticBundle must never cold-start Ollama');

    const scopeTs1 = Array.from(gpuRuntime.lastSkillSyncCheckByScope.values())[0];
    assert.ok(scopeTs1 > 0);
    // Reset offline backoff to ensure second call within TTL still caches negative/empty scan timestamp
    gpuRuntime.ollamaOfflineUntilTs = 0;
    await peekWarmSemanticBundle(tmpDir, 'another query within ttl', {
      includeCode: false,
      includeSkills: true,
      cfgOverride,
    });
    const scopeTs2 = Array.from(gpuRuntime.lastSkillSyncCheckByScope.values())[0];
    assert.equal(scopeTs2, scopeTs1, 'Empty skill scan timestamp must remain cached within SKILL_SYNC_CHECK_TTL_MS');
  } finally {
    if (prevEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevEnv;
    gpuRuntime.lastOllamaSpawnTs = prevSpawnTs;
    gpuRuntime.ollamaOfflineUntilTs = prevOfflineTs;
    gpuRuntime.lastSkillSyncCheckByScope = prevCheckMap;
    gpuRuntime.bgSkillIndexInFlightByScope = prevInFlightMap;
    ramSkillVectorCache.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-355, AUD-357, AUD-049 & AUD-360: critic-chat model fallback, uiLanguage, ragSources formatting, and remaining retry budget', async () => {
  // AUD-355: verifyChatClaimsLocally respects cfg.gpuChatModel instead of hardcoded gemma4:12b
  let verifierModel = '';
  const verRes = await verifyChatClaimsLocally({
    answer: 'Uses `foo` from `core/a.mjs`.',
    ragContext: 'export function foo() { return 1; }',
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' },
    httpJsonFn: async (_m, _ep, body) => {
      verifierModel = body?.model || '';
      return { ok: true, data: { message: { content: JSON.stringify({ verified: true, unsupportedClaims: [] }) } } };
    },
  });
  assert.equal(verRes.ok, true);
  assert.equal(verifierModel, 'qwen3.5:9b');

  // AUD-357: runLocalProjectChat uses cfgOverride.uiLanguage before detectTextLanguage
  let capturedSysPrompt = '';
  const langRes = await runLocalProjectChat({
    query: 'Explain how helper works',
    ragContext: '### `core/a.mjs` [L1-L2]\n```\nexport function helper() { return 1; }\n```',
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384, uiLanguage: 'ru' },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (_m, reqPath, body) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
      if (reqPath === '/api/chat') {
        capturedSysPrompt = String(body?.messages?.[0]?.content || '');
        return { ok: true, data: { message: { content: 'В `core/a.mjs` функция `helper` возвращает 1.' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(langRes.ok, true);
  assert.match(capturedSysPrompt, /Russian/i);

  // AUD-049: validRangesHint handles string ragSources and partial objects without :Lundefined-undefined
  let retryPrompt = '';
  let chatCallIdx = 0;
  const ragRes = await runLocalProjectChat({
    query: 'Where is helper?',
    ragContext: '### `core/a.mjs` [L1-L2]\n```\nexport function helper() { return 1; }\n```',
    ragSources: ['core/a.mjs', { file: 'core/b.mjs' }, { file: 'core/c.mjs', startLine: 10, endLine: 20 }],
    repoFiles: ['core/a.mjs', 'core/b.mjs', 'core/c.mjs'],
    repoSymbols: ['helper'],
    symbolsByFile: { 'core/a.mjs': ['helper'] },
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384, uiLanguage: 'en' },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (_m, reqPath, body) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
      if (reqPath === '/api/chat') {
        chatCallIdx += 1;
        if (chatCallIdx === 1) {
          return { ok: true, data: { message: { content: 'Check `fake/missing.mjs` and `inventedSym`.' } } };
        }
        retryPrompt = String(body?.messages?.[body.messages.length - 1]?.content || '');
        return { ok: true, data: { message: { content: 'Only `helper` in `core/a.mjs`.' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(ragRes.ok, true);
  assert.equal(retryPrompt.includes('undefined'), false, `Unexpected undefined in retryPrompt: ${retryPrompt}`);
  assert.ok(retryPrompt.includes('core/a.mjs'));
  assert.ok(retryPrompt.includes('core/c.mjs:L10-20'));

  // AUD-360: generateIdleModuleSymbolCard & reviewGitDiffHunkLocally clamp timeoutMs and skip retry when <1000ms left
  let cardCalls = 0;
  const cardRes = await generateIdleModuleSymbolCard({
    relPath: 'core/a.mjs',
    codeText: 'export function a() { return 1; }',
    timeoutMs: 1500,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' },
    httpJsonFn: async (_m, reqPath) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
      cardCalls += 1;
      await new Promise((r) => setTimeout(r, 700));
      return { ok: false, error: 'think not supported' };
    },
  });
  assert.equal(cardRes.ok, false);
  assert.equal(cardCalls, 1);

  let bugCalls = 0;
  const bugRes = await reviewGitDiffHunkLocally({
    relPath: 'core/a.mjs',
    diffText: '+const x = 1;',
    timeoutMs: 1500,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' },
    httpJsonFn: async (_m, reqPath) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
      bugCalls += 1;
      await new Promise((r) => setTimeout(r, 700));
      return { ok: false, error: 'think not supported' };
    },
  });
  assert.equal(bugRes.ok, false);
  assert.equal(bugCalls, 1);
});

test('AUD-212 & AUD-213: Russian-draft leak guard rejects English sentences with punctuation, and continuation cacheKey separates contLang', async () => {
  // AUD-212: English sentence ending with period or containing colon/dash must still be rejected in RU draft
  const leakedWithDot = sanitizeGhostContinuation(
    'Проверь пожалуйста этот модуль ',
    'I will now explain how this function works.'
  );
  assert.equal(leakedWithDot, '');

  const leakedWithColon = sanitizeGhostContinuation(
    'Проверь пожалуйста этот модуль ',
    'Note: this function returns the active configuration.'
  );
  assert.equal(leakedWithColon, '');

  // Legitimate code/file path continuation is still allowed
  const validCode = sanitizeGhostContinuation(
    'Проверь пожалуйста ',
    'модуль `core/gpu/gpu-distill.mjs` на ошибки'
  );
  assert.ok(validCode.includes('core/gpu/gpu-distill.mjs'));

  // AUD-213: continuation cacheKey isolates RU vs EN completions
  continuationCache.clear();
  let chatCalls = 0;
  const mockHttp = async (_m, reqPath, body) => {
    if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
    if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6e9 }] } };
    if (reqPath === '/api/chat') {
      chatCalls += 1;
      const sys = String(body?.messages?.[0]?.content || '');
      const text = /Russian by default/i.test(sys) ? 'авторизации в модуле' : 'authentication in module';
      return { ok: true, data: { message: { content: text } } };
    }
    return { ok: false };
  };
  const baseOpts = {
    draft: 'Check ',
    allowFollowUpSentence: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b', gpuMaxVramMb: 16384 },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: mockHttp,
  };
  const enRes = await generatePromptContinuation({ ...baseOpts, lang: 'en' });
  const ruRes = await generatePromptContinuation({ ...baseOpts, lang: 'ru' });
  assert.equal(enRes.ok, true);
  assert.equal(ruRes.ok, true);
  assert.notEqual(enRes.continuation, ruRes.continuation);
  assert.equal(chatCalls, 2, 'Different contLang must not collide on cached continuation');
  continuationCache.clear();
});


// =============================================================================
// Subgroup 3B.3: AUD-090, AUD-088, AUD-089, AUD-087, AUD-017, AUD-018,
//                AUD-083, AUD-194
// =============================================================================

test('AUD-090: probeWindowsWmiAndRegistryGpu PowerShell script falls back to MemorySize and Win32_VideoController on 0-byte registry rows', () => {
  let capturedPs = '';
  const gpu = probeAnyGpu({
    force: true,
    platformOverride: 'win32',
    execProbeFn: (bin, args) => {
      if (bin === 'nvidia-smi') throw new Error('no nvidia-smi');
      capturedPs = String(args?.[args.length - 1] || '');
      return JSON.stringify([{ name: 'AMD Radeon RX 7800 XT', bytes: 16 * 1024 ** 3 }]);
    },
  });
  assert.ok(capturedPs.includes('HardwareInformation.MemorySize'));
  assert.ok(capturedPs.includes('$hasValidVram'));
  assert.ok(capturedPs.includes('if($reg.Count -eq 0 -or -not $hasValidVram)'));
  assert.equal(gpu.vendor, 'amd');
  assert.equal(gpu.totalMb, 16384);
});

test('AUD-088: recommendHardwareSettings fills ramMaxBudgetMb, cpuMaxThreads, and isLowPowerCpu on partial system input', () => {
  const rec = recommendHardwareSettings({
    system: { totalRamMb: 16384, logicalCores: 16 },
    gpu: { available: false, vendor: 'none', isDiscrete: false, totalMb: 0 },
    ollama: { installed: false, running: false, downloadedModels: [] },
    subscriptionTier: 'pro',
  });
  assert.equal(typeof rec.recommendedPatch.ramMaxBudgetMb, 'number');
  assert.ok(rec.recommendedPatch.ramMaxBudgetMb > 0);
  assert.equal(typeof rec.recommendedPatch.cpuMaxThreads, 'number');
  assert.ok(rec.recommendedPatch.cpuMaxThreads > 0);
  assert.equal(rec.recommendedPatch.cpuMulticoreEnabled, true);
});

test('AUD-089: syncMcpRamBudget writes an absolute ram-memory-mcp.mjs path even when pluginRoot is relative', () => {
  const tmpDir = makeTempDir('amr-w3b-089-');
  const pluginDir = path.join(tmpDir, 'rel-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  fs.writeFileSync(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        'ram-memory': {
          command: 'node',
          args: ['--max-old-space-size=2048', 'core/ram-memory-mcp.mjs'],
        },
      },
    }),
    'utf8'
  );

  const prevCwd = process.cwd();
  try {
    process.chdir(tmpDir);
    const ok = syncMcpRamBudget('./rel-plugin', 8192, { resolveAbsoluteEntry: true });
    assert.equal(ok, true);
    const updated = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    const entryArg = updated.mcpServers['ram-memory'].args.find((a) => /ram-memory-mcp\.mjs$/i.test(a));
    assert.ok(entryArg);
    assert.equal(path.isAbsolute(entryArg), true, `Expected absolute entry path, got ${entryArg}`);
    assert.equal(entryArg, path.resolve(pluginDir, 'core', 'ram-memory-mcp.mjs'));
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-087: getHardwareProfile bypasses reading and writing disk cache when override/mock/endpoint options are passed', async () => {
  const tmpDir = makeTempDir('amr-w3b-087-');
  const cacheDir = path.join(tmpDir, '.cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, 'hardware-profile.json');
  const stalePayload = {
    scannedAt: new Date().toISOString(),
    system: { totalRamMb: 4096, logicalCores: 2, isLowPowerCpu: true, recommendedRamBudgetMb: 1024, recommendedCpuThreads: 2 },
    gpu: { available: false, vendor: 'none', isDiscrete: false, totalMb: 0 },
    ollama: { installed: false, running: false, downloadedModels: [] },
  };
  fs.writeFileSync(cacheFile, JSON.stringify(stalePayload), 'utf8');

  try {
    const prof = await getHardwareProfile({
      pluginRoot: tmpDir,
      force: false,
      cpusOverride: Array.from({ length: 16 }, () => ({ model: 'Mock Ryzen 9' })),
      totalMemBytesOverride: 32 * 1024 ** 3,
      nvidiaProbeFn: () => ({ available: true, name: 'Mock RTX', totalMb: 16384, usedMb: 512, freeMb: 15872 }),
      binaryProbeFn: () => null,
      httpProbeFn: async () => ({ ok: false }),
    });
    assert.equal(prof.fromCache, false);
    assert.equal(prof.system.logicalCores, 16);
    assert.equal(prof.gpu.totalMb, 16384);

    // Disk cache must still hold the original stale payload (not overwritten by mock override run)
    const afterDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(afterDisk.system.logicalCores, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-017 & AUD-018: syntaxCheckBatch parses .cjs in CJS mode and runCpuBatch rejects without inline fallback on shutdown', async () => {
  // AUD-017: .cjs containing `import` or `await` must fail vm.Script syntax check in CJS mode
  const cjsRes = await runCpuBatch(
    'syntaxCheckBatch',
    [
      { file: 'bad.cjs', code: "import fs from 'node:fs';\nexport const x = 1;\n" },
      { file: 'good.cjs', code: "const path = require('node:path');\nmodule.exports = { path };\n" },
    ],
    { minItemsForWorkers: 99, skipTelemetry: true }
  );
  assert.equal(cjsRes[0].ok, false);
  assert.equal(cjsRes[1].ok, true);

  // AUD-018: explicit shutdownCpuPool() rejects in-flight runCpuBatch with isPoolShutdown=true and zero inlineFallbacks
  const tmpDir = makeTempDir('amr-w3b-018-');
  const statePath = path.join(tmpDir, 'router-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ cpuMulticoreEnabled: true, cpuMaxThreads: 2 }), 'utf8');
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  try {
    const beforeFallbacks = getCpuPoolStats().inlineFallbacks;
    const items = Array.from({ length: 12 }, (_, i) => ({
      file: `f${i}.mjs`,
      code: `export const v${i} = ${i};\n`,
    }));
    const batchPromise = runCpuBatch('syntaxCheckBatch', items, { minItemsForWorkers: 1, maxWorkers: 2, skipTelemetry: true });
    const shutPromise = shutdownCpuPool();
    let caughtErr = null;
    try {
      await batchPromise;
    } catch (err) {
      caughtErr = err;
    }
    await shutPromise;
    assert.ok(caughtErr, 'Expected runCpuBatch to reject on shutdown');
    assert.equal(caughtErr.isPoolShutdown, true);
    assert.equal(getCpuPoolStats().inlineFallbacks, beforeFallbacks);
  } finally {
    try { await shutdownCpuPool(); } catch {}
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-083: rerankCandidates emits English detailEn in recordCpuInstantWork', () => {
  const tmpDir = makeTempDir('amr-w3b-083-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ cpuCrossRerank: true }), 'utf8');

  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    const res = rerankCandidates(
      'auth token refresh',
      [
        { relPath: 'core/auth.mjs', snippetText: 'export function refreshAuthToken() {}', rrfScore: 0.9 },
        { relPath: 'core/other.mjs', snippetText: 'export function noop() {}', rrfScore: 0.2 },
      ],
      { topK: 2, skipTelemetry: false }
    );
    assert.equal(res.ok, true);
    const live = getCpuLiveActivity({ activityFile: path.join(cacheDir, 'cpu-live-activity.json') });
    assert.equal(live.currentDetailEn, 'Cross-Reranker · 2 cand.');
  } finally {
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-194: saveReadSnapshot retries transient Windows EPERM/EBUSY/EACCES on renameSync', () => {
  const tmpDir = makeTempDir('amr-w3b-194-');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    const text = Array.from({ length: 70 }, (_, i) => `export const line${i} = ${i};`).join('\n');
    let attempts = 0;
    const ok = saveReadSnapshot({
      sha1: 'a'.repeat(40),
      text,
      filePath: path.join(tmpDir, 'sample.mjs'),
      convoKey: 'conv-194',
      renameFn: (src, dst) => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('transient lock');
          err.code = attempts === 1 ? 'EPERM' : 'EBUSY';
          throw err;
        }
        fs.renameSync(src, dst);
      },
    });
    assert.equal(ok, true);
    assert.equal(attempts, 3);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
