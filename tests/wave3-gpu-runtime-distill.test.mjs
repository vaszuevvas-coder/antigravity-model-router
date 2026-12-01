import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  cancelGpuPullJob,
  startGpuCascadePull,
  verifyPulledModelRealityCheck,
} from '../core/gpu/gpu-vram-runtime.mjs';
import {
  loadBundledModelCatalog,
  selectOptimalModelPairFromCatalog,
} from '../core/gpu/gpu-model-catalog.mjs';
import { distillLocalFile } from '../core/gpu/gpu-distill.mjs';
import { gpuRuntime } from '../core/gpu/gpu-shared-state.mjs';

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      cancelGpuPullJob();
      if (gpuRuntime.distillCacheSaveTimer) {
        clearTimeout(gpuRuntime.distillCacheSaveTimer);
        gpuRuntime.distillCacheSaveTimer = null;
      }
    },
  ],
});

test('HIGH-24: cancelGpuPullJob + immediate startGpuCascadePull never resurrects cancelled loop or HF mirror', async () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const tmpCache = makeTempDir('amr-high24-');
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  try {
    const oldCalls = [];
    const newCalls = [];
    let releaseOldStep = null;

    // Job 1: qwen3:4b (has HF mirror fallback) + qwen3-embedding:0.6b
    const p1 = startGpuCascadePull({
      models: ['qwen3:4b', 'qwen3-embedding:0.6b'],
      installedTags: [],
      runRealityCheck: false,
      execStepFn: async (args) => {
        oldCalls.push(args.join(' '));
        await new Promise((resolve) => {
          releaseOldStep = resolve;
        });
        // Simulate process killed / stream error after cancel
        return { ok: false, error: 'connection reset by peer' };
      },
    });
    const st1 = await p1;
    assert.equal(st1.active, true);
    assert.equal(oldCalls.length, 1);
    assert.equal(oldCalls[0], 'pull qwen3:4b');

    // Cancel Job 1 while its step is still unwinding, then IMMEDIATELY start Job 2
    cancelGpuPullJob();
    const p2 = startGpuCascadePull({
      models: ['qwen2.5-coder:3b'],
      installedTags: [],
      awaitCompletion: true,
      runRealityCheck: false,
      execStepFn: async (args) => {
        newCalls.push(args.join(' '));
        return { ok: true };
      },
    });

    // Unblock Job 1's in-flight step AFTER Job 2 has entered startGpuCascadePull
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(newCalls.length, 0, 'Job 2 must wait for Job 1 loopPromise to unwind before starting');
    releaseOldStep();

    const st2 = await p2;
    assert.equal(st2.active, false);
    assert.equal(st2.cancelled, false);
    assert.equal(st2.completedCount, 1);
    assert.deepEqual(
      oldCalls,
      ['pull qwen3:4b'],
      'Cancelled Job 1 must NEVER fall back to HF mirror or continue to remaining models'
    );
    assert.deepEqual(newCalls, ['pull qwen2.5-coder:3b']);

    // Cancel Job 3 WHILE it is awaiting an unwinding Job 2b
    let releaseBlock = null;
    const jobA = startGpuCascadePull({
      models: ['qwen3:1.7b'],
      installedTags: [],
      runRealityCheck: false,
      execStepFn: async () => {
        await new Promise((resolve) => {
          releaseBlock = resolve;
        });
        return { ok: false, error: 'killed' };
      },
    });
    await jobA;
    cancelGpuPullJob();

    let jobBCalled = false;
    const jobB = startGpuCascadePull({
      models: ['qwen2.5-coder:3b'],
      installedTags: [],
      awaitCompletion: true,
      runRealityCheck: false,
      execStepFn: async () => {
        jobBCalled = true;
        return { ok: true };
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    cancelGpuPullJob();
    releaseBlock();
    const stB = await jobB;
    assert.equal(jobBCalled, false, 'Job cancelled during startup wait must not execute');
    assert.equal(stB.cancelled, true);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('HIGH-25: verifyPulledModelRealityCheck gates think:false by capabilities and retries on /think/i error', async () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const tmpCache = makeTempDir('amr-high25-');
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  try {
    // 1) Non-thinking model with explicit capabilities: ['completion'] -> must NOT send think:false
    for (const modelName of ['qwen2.5-coder:3b', 'llama3:8b', 'mistral:7b', 'phi4:14b']) {
      const genBodies = [];
      const res = await verifyPulledModelRealityCheck({
        modelName,
        role: 'chat',
        vramCapMb: 8192,
        persist: false,
        httpJsonFn: async (_method, urlPath, body) => {
          if (urlPath === '/api/show') {
            return { ok: true, data: { capabilities: ['completion'], model_info: { 'llm.context_length': 8192 } } };
          }
          if (urlPath === '/api/generate') {
            genBodies.push({ ...body });
            if (Object.hasOwn(body, 'think')) {
              return { ok: false, error: 'HTTP 400: model does not support thinking' };
            }
            return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 200_000_000 } };
          }
          if (urlPath === '/api/ps') {
            return { ok: true, data: { models: [{ name: modelName, size: 2400 * 1024 * 1024, size_vram: 2400 * 1024 * 1024 }] } };
          }
          return { ok: false };
        },
      });
      assert.equal(res.ok, true, `${modelName} should pass reality check`);
      assert.equal(res.status, 'ok');
      assert.equal(genBodies.length, 1);
      assert.equal(Object.hasOwn(genBodies[0], 'think'), false, `${modelName} must not receive think field`);
    }

    // 2) Thinking model with capabilities: ['completion', 'thinking'] -> SHOULD send think:false
    const thinkingBodies = [];
    const thinkRes = await verifyPulledModelRealityCheck({
      modelName: 'qwen3:4b',
      role: 'chat',
      vramCapMb: 8192,
      persist: false,
      httpJsonFn: async (_method, urlPath, body) => {
        if (urlPath === '/api/show') {
          return { ok: true, data: { capabilities: ['completion', 'thinking'] } };
        }
        if (urlPath === '/api/generate') {
          thinkingBodies.push({ ...body });
          return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 200_000_000 } };
        }
        if (urlPath === '/api/ps') {
          return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 3000 * 1024 * 1024, size_vram: 3000 * 1024 * 1024 }] } };
        }
        return { ok: false };
      },
    });
    assert.equal(thinkRes.ok, true);
    assert.equal(thinkingBodies.length, 1);
    assert.equal(thinkingBodies[0].think, false);

    // 3) Unknown capability (/api/show empty) on regex-matched model returning HTTP 400 /think/i -> retries cleanly without think
    const retryBodies = [];
    const retryRes = await verifyPulledModelRealityCheck({
      modelName: 'qwen3:4b',
      role: 'chat',
      vramCapMb: 8192,
      persist: false,
      httpJsonFn: async (_method, urlPath, body) => {
        if (urlPath === '/api/show') {
          return { ok: true, data: {} };
        }
        if (urlPath === '/api/generate') {
          retryBodies.push({ ...body });
          if (Object.hasOwn(body, 'think')) {
            return { ok: false, error: 'HTTP 400: "qwen3:4b" does not support thinking' };
          }
          return { ok: true, data: { response: 'OK', eval_count: 10, eval_duration: 250_000_000 } };
        }
        if (urlPath === '/api/ps') {
          return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 3000 * 1024 * 1024, size_vram: 3000 * 1024 * 1024 }] } };
        }
        return { ok: false };
      },
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.status, 'ok');
    assert.equal(retryBodies.length, 2);
    assert.equal(retryBodies[0].think, false);
    assert.equal(Object.hasOwn(retryBodies[1], 'think'), false);

    // 4) Unknown capability (/api/show fails) on non-reasoning model -> does NOT send think
    const unknownNonThinkBodies = [];
    const nonThinkRes = await verifyPulledModelRealityCheck({
      modelName: 'llama3:8b',
      role: 'chat',
      vramCapMb: 8192,
      persist: false,
      httpJsonFn: async (_method, urlPath, body) => {
        if (urlPath === '/api/show') return { ok: false, error: 'timeout' };
        if (urlPath === '/api/generate') {
          unknownNonThinkBodies.push({ ...body });
          return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 200_000_000 } };
        }
        if (urlPath === '/api/ps') {
          return { ok: true, data: { models: [{ name: 'llama3:8b', size: 4800 * 1024 * 1024, size_vram: 4800 * 1024 * 1024 }] } };
        }
        return { ok: false };
      },
    });
    assert.equal(nonThinkRes.ok, true);
    assert.equal(unknownNonThinkBodies.length, 1);
    assert.equal(Object.hasOwn(unknownNonThinkBodies[0], 'think'), false);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('HIGH-26: selectOptimalModelPairFromCatalog enforces minCapMb and combined VRAM invariant with downloadedModels', () => {
  const bundled = loadBundledModelCatalog(ROOT_DIR);

  // Core regression: 8192 MB cap with qwen3.5:9b (minCapMb 10240) + qwen3-embedding:4b downloaded
  const pair8g = selectOptimalModelPairFromCatalog(bundled, {
    vramCapMb: 8192,
    backendHint: 'cuda',
    downloadedModels: ['qwen3.5:9b', 'qwen3-embedding:4b'],
  });
  assert.equal(pair8g.gpuChatModel, 'qwen3:4b', 'Must NOT pick qwen3.5:9b for 8192 MB cap');
  assert.equal(pair8g.gpuEmbedModel, 'qwen3-embedding:4b');
  const chat8g = bundled.chatModels.find((m) => m.tag === pair8g.gpuChatModel);
  const embed8g = bundled.embedModels.find((m) => m.tag === pair8g.gpuEmbedModel);
  assert.ok(chat8g.minCapMb <= 8192);
  assert.ok(embed8g.minCapMb <= 8192);
  assert.ok(chat8g.estVramMb + (chat8g.kvHeadroomMb || 0) + embed8g.estVramMb <= 8192);

  // preferredChat violating minCapMb must also be rejected
  const prefViolating = selectOptimalModelPairFromCatalog(bundled, {
    vramCapMb: 8192,
    backendHint: 'cuda',
    downloadedModels: ['qwen3.5:9b', 'qwen3-embedding:4b'],
    preferredChat: 'qwen3.5:9b',
  });
  assert.equal(prefViolating.gpuChatModel, 'qwen3:4b');

  // Custom catalog: downloaded chat satisfies minCapMb, does NOT fit with bestPair.embed,
  // but DOES fit with a smaller compatible embedder -> picks smaller embedder and stays <= cap
  const customCatalog = {
    version: 1,
    updatedAt: '2026-12-01T00:00:00Z',
    source: 'test',
    chatModels: [
      { tag: 'ideal-chat:4b', role: 'chat', minCapMb: 4096, estVramMb: 3050, kvHeadroomMb: 0, qualityScore: 76, backends: ['cuda'] },
      { tag: 'heavy-chat:7b', role: 'chat', minCapMb: 8192, estVramMb: 5500, kvHeadroomMb: 600, qualityScore: 72, backends: ['cuda'] },
      { tag: 'too-huge:8b', role: 'chat', minCapMb: 8192, estVramMb: 7100, kvHeadroomMb: 600, qualityScore: 75, backends: ['cuda'] },
    ],
    embedModels: [
      { tag: 'big-embed:4b', role: 'embed', minCapMb: 8192, estVramMb: 3150, kvHeadroomMb: 0, qualityScore: 86, backends: ['cuda'] },
      { tag: 'small-embed:0.6b', role: 'embed', minCapMb: 2048, estVramMb: 950, kvHeadroomMb: 0, qualityScore: 72, backends: ['cuda'] },
    ],
  };

  // heavy-chat:7b (6100 MB) + big-embed:4b (3150 MB) = 9250 > 8192,
  // so it swaps embedder to small-embed:0.6b (950 MB) -> 7050 <= 8192
  const pairSwapped = selectOptimalModelPairFromCatalog(customCatalog, {
    vramCapMb: 8192,
    backendHint: 'cuda',
    downloadedModels: ['heavy-chat:7b', 'big-embed:4b'],
  });
  assert.equal(pairSwapped.gpuChatModel, 'heavy-chat:7b');
  assert.equal(pairSwapped.gpuEmbedModel, 'small-embed:0.6b');
  assert.ok(5500 + 600 + 950 <= 8192);

  // too-huge:8b (7700 MB) leaves only 492 MB -> NO embedder fits -> must NOT override bestPair.chat
  const pairNoFit = selectOptimalModelPairFromCatalog(customCatalog, {
    vramCapMb: 8192,
    backendHint: 'cuda',
    downloadedModels: ['too-huge:8b', 'big-embed:4b'],
  });
  assert.equal(pairNoFit.gpuChatModel, 'ideal-chat:4b');
  assert.equal(pairNoFit.gpuEmbedModel, 'big-embed:4b');

  // Exhaustive invariant sweep across all VRAM tiers with all bundled models installed
  const allBundledTags = [
    ...bundled.chatModels.map((m) => m.tag),
    ...bundled.embedModels.map((m) => m.tag),
  ];
  for (const cap of [4096, 6144, 8192, 10240, 12288, 14336, 16384, 20480, 24576]) {
    const res = selectOptimalModelPairFromCatalog(bundled, {
      vramCapMb: cap,
      backendHint: 'cuda',
      downloadedModels: allBundledTags,
    });
    const c = bundled.chatModels.find((m) => m.tag === res.gpuChatModel);
    const e = bundled.embedModels.find((m) => m.tag === res.gpuEmbedModel);
    assert.ok(c && e, `Pair must exist in catalog for cap=${cap}`);
    assert.ok(c.minCapMb <= cap, `chat ${c.tag} minCapMb=${c.minCapMb} must be <= ${cap}`);
    assert.ok(e.minCapMb <= cap, `embed ${e.tag} minCapMb=${e.minCapMb} must be <= ${cap}`);
    assert.ok(
      c.estVramMb + (c.kvHeadroomMb || 0) + e.estVramMb <= cap,
      `Combined VRAM+KV for ${c.tag}+${e.tag} exceeds cap=${cap}`
    );
  }
});

test('HIGH-27: distillLocalFile handles >3 MB minified UTF-8 and UTF-16 files in O(N) within MAX_FULL_READ_BYTES', async () => {
  const tmpWs = makeTempDir('amr-high27-');
  const MAX_FULL_READ_BYTES = 2 * 1024 * 1024;
  const mockHw = () => ({ available: true, totalMb: 16384, freeMb: 12000, tempC: 50, utilPct: 5 });
  const cfgOverride = {
    gpuEnabled: true,
    gpuMaxVramMb: 12288,
    gpuChatModel: 'qwen3:4b',
    gpuEndpoint: 'http://127.0.0.1:11434',
  };

  const makeCapturingHttp = (captured) => async (_method, urlPath, body) => {
    if (urlPath === '/api/tags') {
      return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 2_500_000_000 }] } };
    }
    if (urlPath === '/api/ps') {
      return { ok: true, data: { models: [{ name: 'qwen3:4b', size_vram: 2_500_000_000 }] } };
    }
    if (urlPath === '/api/chat') {
      const userContent = body?.messages?.[1]?.content || '';
      captured.push(userContent);
      return {
        ok: true,
        data: {
          message: { content: 'Digest OK' },
          eval_count: 10,
          eval_duration: 100_000_000,
        },
      };
    }
    return { ok: false, error: 'unexpected endpoint' };
  };

  // 1) >3 MB single-line minified UTF-8 file (no newlines) with startLine: 1, endLine: 20
  const utf8MinFile = path.join(tmpWs, 'minified-utf8.js');
  const utf8Payload = 'var x="a";'.repeat(350_000); // ~3.5 MB single line
  fs.writeFileSync(utf8MinFile, utf8Payload, 'utf8');

  const capturedUtf8 = [];
  const t0 = Date.now();
  const resUtf8 = await distillLocalFile({
    filePath: utf8MinFile,
    workspaceRoot: tmpWs,
    startLine: 1,
    endLine: 20,
    cfgOverride,
    hwProbeFn: mockHw,
    httpJsonFn: makeCapturingHttp(capturedUtf8),
    skipThermalGuard: true,
    _bypassCache: true,
  });
  const elapsedUtf8 = Date.now() - t0;
  assert.equal(resUtf8.ok, true, `UTF-8 minified distill failed: ${resUtf8.error}`);
  assert.ok(elapsedUtf8 < 2000, `UTF-8 single-line 3.5MB slice took too long: ${elapsedUtf8}ms`);
  assert.equal(capturedUtf8.length, 1);
  const rawCharsMatchUtf8 = /\((\d+) chars\)/.exec(capturedUtf8[0]);
  assert.ok(rawCharsMatchUtf8, 'Captured prompt must contain raw char count');
  const rawCharsUtf8 = Number(rawCharsMatchUtf8[1]);
  assert.ok(
    rawCharsUtf8 <= MAX_FULL_READ_BYTES + 256,
    `UTF-8 rawText must stay bounded near MAX_FULL_READ_BYTES, got ${rawCharsUtf8}`
  );
  assert.ok(capturedUtf8[0].includes('TRUNCATED SLICE L1-L20'), 'Should mark truncated slice cleanly');

  // 2) >3 MB single-line minified UTF-16LE (with BOM) file with startLine: 1, endLine: 20
  const utf16MinFile = path.join(tmpWs, 'minified-utf16le.txt');
  const utf16Text = '0123456789'.repeat(250_000); // 2.5M chars = 5 MB in UTF-16LE
  const bomLe = Buffer.from([0xff, 0xfe]);
  fs.writeFileSync(utf16MinFile, Buffer.concat([bomLe, Buffer.from(utf16Text, 'utf16le')]));

  const capturedUtf16 = [];
  const t1 = Date.now();
  const resUtf16 = await distillLocalFile({
    filePath: utf16MinFile,
    workspaceRoot: tmpWs,
    startLine: 1,
    endLine: 20,
    cfgOverride,
    hwProbeFn: mockHw,
    httpJsonFn: makeCapturingHttp(capturedUtf16),
    skipThermalGuard: true,
    _bypassCache: true,
  });
  const elapsedUtf16 = Date.now() - t1;
  assert.equal(resUtf16.ok, true, `UTF-16LE minified distill failed: ${resUtf16.error}`);
  assert.ok(elapsedUtf16 < 2000, `UTF-16LE single-line 5MB slice took too long: ${elapsedUtf16}ms`);
  assert.equal(capturedUtf16.length, 1);
  const rawCharsMatch16 = /\((\d+) chars\)/.exec(capturedUtf16[0]);
  assert.ok(rawCharsMatch16);
  assert.ok(Number(rawCharsMatch16[1]) <= MAX_FULL_READ_BYTES + 256);
  assert.ok(capturedUtf16[0].includes('TRUNCATED SLICE L1-L20'));

  // 3) >3 MB UTF-8 file where line 1 is 2.6 MB (skipped pre-startLine) with CRLF boundary + target lines 2..3
  const skipFile = path.join(tmpWs, 'skip-huge-line1.log');
  // Place \r\n right on a 256 KB boundary to also verify split-CRLF handling
  const hugeLine1 = 'A'.repeat(256 * 1024 * 10 - 1) + '\r\n';
  const targetLines = 'TARGET_LINE_TWO_OK\r\nTARGET_LINE_THREE_OK\nIGNORED_LINE_FOUR\n';
  fs.writeFileSync(skipFile, hugeLine1 + targetLines, 'utf8');

  const capturedSkip = [];
  const t2 = Date.now();
  const resSkip = await distillLocalFile({
    filePath: skipFile,
    workspaceRoot: tmpWs,
    startLine: 2,
    endLine: 3,
    cfgOverride,
    hwProbeFn: mockHw,
    httpJsonFn: makeCapturingHttp(capturedSkip),
    skipThermalGuard: true,
    _bypassCache: true,
  });
  const elapsedSkip = Date.now() - t2;
  assert.equal(resSkip.ok, true, `Skip huge line 1 failed: ${resSkip.error}`);
  assert.ok(elapsedSkip < 2000, `Skipping 2.6MB line 1 took too long: ${elapsedSkip}ms`);
  assert.equal(capturedSkip.length, 1);
  assert.ok(capturedSkip[0].includes('TARGET_LINE_TWO_OK'));
  assert.ok(capturedSkip[0].includes('TARGET_LINE_THREE_OK'));
  assert.equal(capturedSkip[0].includes('IGNORED_LINE_FOUR'), false);
  assert.equal(capturedSkip[0].includes('AAAAAA'), false, 'Skipped line 1 must not leak into slice');
});
