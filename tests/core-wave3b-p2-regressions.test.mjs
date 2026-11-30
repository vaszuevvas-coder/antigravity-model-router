import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  getGpuDistillCacheFile,
  gpuRuntime,
  loadGpuConfig,
  probeNvidiaGpu,
  ramDistillCache,
} from '../core/gpu/gpu-shared-state.mjs';
import { ensureOllamaRunning, findOllamaBinary } from '../core/gpu/gpu-vram-runtime.mjs';
import {
  computeSafeNumCtx,
  distillLocalFile,
  distillText,
  ensureDistillCacheLoaded,
  persistDistillCacheNow,
} from '../core/gpu/gpu-distill.mjs';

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
  await new Promise((r) => srv.close(r));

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
