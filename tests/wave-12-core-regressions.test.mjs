import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { closeServerSafely, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  decodeTextBufferAutoUtf,
  distillLocalFile,
  distillText,
  ensureDistillCacheLoaded,
  persistDistillCacheNow,
  setDistillCacheEntry,
} from '../core/gpu/gpu-distill.mjs';
import {
  gpuRuntime,
  inFlightDistillMap,
  ramDistillCache,
} from '../core/gpu/gpu-shared-state.mjs';

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      if (gpuRuntime.distillCacheSaveTimer) {
        clearTimeout(gpuRuntime.distillCacheSaveTimer);
        gpuRuntime.distillCacheSaveTimer = null;
      }
      inFlightDistillMap.clear();
    },
  ],
});

function makeMockHttp(chatHandler, { tags = [{ name: 'qwen3:4b', size: 2_500_000_000 }], ps = [] } = {}) {
  return async (_method, reqPath, body) => {
    if (reqPath === '/api/ps') return { ok: true, data: { models: ps } };
    if (reqPath === '/api/tags') return { ok: true, data: { models: tags } };
    if (reqPath === '/api/chat') return chatHandler(body);
    return { ok: false, error: `unexpected ${reqPath}` };
  };
}

test('AUD-538: distill cache persist timer neither cross-contaminates nor drops entries across TUNNEL_CACHE_DIR switches', async () => {
  const dirA = makeTempDir('amr-w12-538a-');
  const dirB = makeTempDir('amr-w12-538b-');
  const dirC = makeTempDir('amr-w12-538c-');
  const prevEnv = process.env.TUNNEL_CACHE_DIR;
  const prevLoaded = gpuRuntime.ramDistillCacheLoaded;
  const prevPath = gpuRuntime.ramDistillCachePath;
  const prevEntries = Array.from(ramDistillCache.entries());

  try {
    if (gpuRuntime.distillCacheSaveTimer) {
      clearTimeout(gpuRuntime.distillCacheSaveTimer);
      gpuRuntime.distillCacheSaveTimer = null;
    }
    ramDistillCache.clear();
    gpuRuntime.ramDistillCacheLoaded = false;
    gpuRuntime.ramDistillCachePath = '';

    // Case (a): write in dirA, switch env to dirB WITHOUT ensureDistillCacheLoaded(), let 1200ms timer fire
    process.env.TUNNEL_CACHE_DIR = dirA;
    setDistillCacheEntry('keyOnlyA', { kind: 'distill', ts: Date.now(), res: { ok: true, summary: 'from-A' } });
    assert.ok(gpuRuntime.distillCacheSaveTimer, 'Persist timer must be armed after setDistillCacheEntry');

    process.env.TUNNEL_CACHE_DIR = dirB;
    await new Promise((resolve) => setTimeout(resolve, 1350));

    const fileA = path.join(dirA, 'gpu-distill-cache.json');
    const fileB = path.join(dirB, 'gpu-distill-cache.json');
    assert.equal(fs.existsSync(fileB), false, 'Timer for dirA must NEVER write dirA entries into dirB');
    assert.equal(fs.existsSync(fileA), true, 'Timer for dirA must persist dirA entries to dirA');
    const diskA = JSON.parse(fs.readFileSync(fileA, 'utf8'));
    assert.ok(diskA.entries.some(([k]) => k === 'keyOnlyA'), 'dirA cache file must contain keyOnlyA');

    // Case (b): write in dirB (timer pending), switch env to dirC WITH ensureDistillCacheLoaded()
    ensureDistillCacheLoaded();
    setDistillCacheEntry('keyPendingB', { kind: 'distill', ts: Date.now(), res: { ok: true, summary: 'from-B' } });
    assert.ok(gpuRuntime.distillCacheSaveTimer, 'Persist timer must be armed for dirB');

    process.env.TUNNEL_CACHE_DIR = dirC;
    ensureDistillCacheLoaded();
    assert.equal(gpuRuntime.distillCacheSaveTimer, null, 'Switching cache dir must flush & clear previous timer');
    assert.equal(ramDistillCache.has('keyPendingB'), false, 'dirC RAM cache must not retain dirB keys');
    assert.equal(fs.existsSync(fileB), true, 'dirB unflushed entry must be flushed before clearing RAM cache');
    const diskB = JSON.parse(fs.readFileSync(fileB, 'utf8'));
    assert.ok(diskB.entries.some(([k]) => k === 'keyPendingB'), 'dirB cache file must contain flushed keyPendingB');

    // Now add entry in dirC and flush explicitly -> dirC must contain ONLY keyC
    setDistillCacheEntry('keyOnlyC', { kind: 'distill', ts: Date.now(), res: { ok: true, summary: 'from-C' } });
    persistDistillCacheNow();
    const fileC = path.join(dirC, 'gpu-distill-cache.json');
    const diskC = JSON.parse(fs.readFileSync(fileC, 'utf8'));
    const keysC = new Set(diskC.entries.map(([k]) => k));
    assert.equal(keysC.has('keyOnlyC'), true);
    assert.equal(keysC.has('keyPendingB'), false);
    assert.equal(keysC.has('keyOnlyA'), false);
  } finally {
    if (gpuRuntime.distillCacheSaveTimer) {
      clearTimeout(gpuRuntime.distillCacheSaveTimer);
      gpuRuntime.distillCacheSaveTimer = null;
    }
    if (prevEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevEnv;
    ramDistillCache.clear();
    for (const [k, v] of prevEntries) ramDistillCache.set(k, v);
    gpuRuntime.ramDistillCacheLoaded = prevLoaded;
    gpuRuntime.ramDistillCachePath = prevPath;
  }
});

test('AUD-541: distill exact and SimHash caches normalize maxOutputTokens before clamping', async () => {
  const tmpCache = makeTempDir('amr-w12-541-');
  const prevEnv = process.env.TUNNEL_CACHE_DIR;
  const prevLoaded = gpuRuntime.ramDistillCacheLoaded;
  const prevPath = gpuRuntime.ramDistillCachePath;
  const prevEntries = Array.from(ramDistillCache.entries());

  try {
    process.env.TUNNEL_CACHE_DIR = tmpCache;
    ramDistillCache.clear();
    gpuRuntime.ramDistillCacheLoaded = false;
    gpuRuntime.ramDistillCachePath = '';

    let chatCalls = 0;
    const mockHttp = makeMockHttp(() => {
      chatCalls += 1;
      return { ok: true, data: { message: { content: `distilled-${chatCalls}` } } };
    });
    const baseOpts = {
      mode: 'error_log',
      useDistillCache: true,
      skipThermalGuard: true,
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b', gpuMaxVramMb: 12288 },
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 12288, freeMb: 10000 }),
      httpJsonFn: mockHttp,
    };

    const log1 = '2026-12-04T10:00:01Z ERROR Worker crash at 0x1a2b3c4d in pipeline runner stage init timeout';
    const log1Near = '2026-12-04T10:05:59Z ERROR Worker crash at 0x9f8e7d6c in pipeline runner stage init timeout';

    // 1) NaN clamps to 450 -> subsequent 450, '450', and SimHash-similar NaN must all hit RAM cache
    const rNan = await distillText({ ...baseOpts, text: log1, maxOutputTokens: Number.NaN });
    assert.equal(rNan.ok, true);
    assert.equal(chatCalls, 1);

    const r450 = await distillText({ ...baseOpts, text: log1, maxOutputTokens: 450 });
    assert.equal(r450.ok, true);
    assert.equal(r450.fromRamCache, true, '450 must match cached NaN (clamped to 450)');
    assert.equal(chatCalls, 1);

    const rStr450 = await distillText({ ...baseOpts, text: log1, maxOutputTokens: '450' });
    assert.equal(rStr450.ok, true);
    assert.equal(rStr450.fromRamCache, true, "'450' must match cached 450");
    assert.equal(chatCalls, 1);

    const rSimHashNan = await distillText({ ...baseOpts, text: log1Near, maxOutputTokens: Number.NaN });
    assert.equal(rSimHashNan.ok, true);
    assert.equal(rSimHashNan.fromRamCache, true, 'SimHash lookup must hit for NaN maxOutputTokens');
    assert.equal(chatCalls, 1);

    for (const entry of ramDistillCache.values()) {
      assert.equal(entry.maxOutputTokens, 450, 'Cached entry must store clamped numeric maxOutputTokens');
    }

    // 2) Out-of-range 4096 clamps to 2048 -> subsequent 2048 must hit exact cache
    const rHigh = await distillText({ ...baseOpts, text: log1, maxOutputTokens: 4096 });
    assert.equal(rHigh.ok, true);
    assert.equal(chatCalls, 2);

    const r2048 = await distillText({ ...baseOpts, text: log1, maxOutputTokens: 2048 });
    assert.equal(r2048.ok, true);
    assert.equal(r2048.fromRamCache, true, '2048 must match cached 4096 (clamped to 2048)');
    assert.equal(chatCalls, 2);
  } finally {
    if (gpuRuntime.distillCacheSaveTimer) {
      clearTimeout(gpuRuntime.distillCacheSaveTimer);
      gpuRuntime.distillCacheSaveTimer = null;
    }
    if (prevEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevEnv;
    ramDistillCache.clear();
    for (const [k, v] of prevEntries) ramDistillCache.set(k, v);
    gpuRuntime.ramDistillCacheLoaded = prevLoaded;
    gpuRuntime.ramDistillCachePath = prevPath;
  }
});

test('AUD-539: inFlightDistillMap separates explicit-model, cache-bypass, and lang calls and clones results', async () => {
  const tmpCache = makeTempDir('amr-w12-539-');
  const prevEnv = process.env.TUNNEL_CACHE_DIR;
  const prevLoaded = gpuRuntime.ramDistillCacheLoaded;
  const prevPath = gpuRuntime.ramDistillCachePath;
  const prevEntries = Array.from(ramDistillCache.entries());

  let tagsPayload = [
    { name: 'gemma4:12b', size: 8_000_000_000 },
    { name: 'qwen3:4b', size: 2_500_000_000 },
  ];
  let chatCalls = 0;

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.6.0' }));
        return;
      }
      if (req.url === '/api/ps') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models: [] }));
        }, 50);
        return;
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: tagsPayload }));
        return;
      }
      if (req.url === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ capabilities: ['completion'] }));
        return;
      }
      if (req.url === '/api/chat') {
        chatCalls += 1;
        const parsed = JSON.parse(raw || '{}');
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: { content: `ok-${parsed.model}-${chatCalls}` } }));
        }, 80);
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}`;
  const hwProbeFn = () => ({ available: true, vendor: 'nvidia', totalMb: 12288, freeMb: 10000 });

  try {
    process.env.TUNNEL_CACHE_DIR = tmpCache;
    ramDistillCache.clear();
    gpuRuntime.ramDistillCacheLoaded = false;
    gpuRuntime.ramDistillCachePath = '';
    gpuRuntime.ollamaTagsCache = { ts: 0, endpoint: '', map: new Map() };

    // 1) Explicit model pin vs default fallback under 4GB cap must NOT coalesce
    const capCfg = {
      gpuEnabled: true,
      gpuAutoStart: false,
      gpuEndpoint: endpoint,
      gpuChatModel: 'gemma4:12b',
      gpuMaxVramMb: 4096,
      gpuSemanticSearch: false,
    };
    const [resExplicit, resFallback] = await Promise.all([
      distillText({ text: 'concurrent pin vs fallback payload', model: 'gemma4:12b', _bypassCache: true, skipThermalGuard: true, cfgOverride: capCfg, hwProbeFn }),
      distillText({ text: 'concurrent pin vs fallback payload', _bypassCache: true, skipThermalGuard: true, cfgOverride: capCfg, hwProbeFn }),
    ]);
    assert.equal(resExplicit.ok, false, 'Explicit pinned oversized model must be rejected');
    assert.equal(resExplicit.skippedVramCap, true);
    assert.equal(resFallback.ok, true, 'Default model call must auto-fallback to compatible qwen3:4b');
    assert.equal(resFallback.model, 'qwen3:4b');

    // 2) Concurrent _bypassCache:true and _bypassCache:false must NOT suppress cache population
    const smallCfg = {
      gpuEnabled: true,
      gpuAutoStart: false,
      gpuEndpoint: endpoint,
      gpuChatModel: 'qwen3:4b',
      gpuMaxVramMb: 12288,
      gpuSemanticSearch: false,
    };
    const [resBypass, resCached] = await Promise.all([
      distillText({ text: 'concurrent cache bypass vs allow payload', _bypassCache: true, skipThermalGuard: true, cfgOverride: smallCfg, hwProbeFn }),
      distillText({ text: 'concurrent cache bypass vs allow payload', _bypassCache: false, skipThermalGuard: true, cfgOverride: smallCfg, hwProbeFn }),
    ]);
    assert.equal(resBypass.ok, true);
    assert.equal(resCached.ok, true);
    const resAfter = await distillText({ text: 'concurrent cache bypass vs allow payload', _bypassCache: false, skipThermalGuard: true, cfgOverride: smallCfg, hwProbeFn });
    assert.equal(resAfter.fromRamCache, true, 'Allow-cache caller must populate RAM cache even with concurrent _bypassCache:true');

    // 3) Concurrent identical calls that DO coalesce must return distinct shallow copies (cannot mutate cache or peer)
    const [cloneA, cloneB] = await Promise.all([
      distillText({ text: 'shared in-flight isolation payload', _bypassCache: false, skipThermalGuard: true, cfgOverride: smallCfg, hwProbeFn }),
      distillText({ text: 'shared in-flight isolation payload', _bypassCache: false, skipThermalGuard: true, cfgOverride: smallCfg, hwProbeFn }),
    ]);
    assert.equal(cloneA.ok, true);
    assert.equal(cloneB.ok, true);
    assert.notEqual(cloneA, cloneB, 'Coalesced callers must not share mutable result object reference');
    const origSummary = cloneB.summary;
    cloneA.summary = 'CORRUPTED_BY_CALLER_A';
    assert.equal(cloneB.summary, origSummary, 'Mutating caller A result must not affect caller B');
    const cloneC = await distillText({ text: 'shared in-flight isolation payload', _bypassCache: false, skipThermalGuard: true, cfgOverride: smallCfg, hwProbeFn });
    assert.equal(cloneC.fromRamCache, true);
    assert.equal(cloneC.summary, origSummary, 'Mutating caller A result must not corrupt cached entry');

    // 4) Concurrent EN vs RU VRAM-cap rejection must NOT coalesce into one language
    tagsPayload = [{ name: 'gemma4:12b', size: 8_000_000_000 }];
    gpuRuntime.ollamaTagsCache = { ts: 0, endpoint: '', map: new Map() };
    const [resEn, resRu] = await Promise.all([
      distillText({ text: 'concurrent lang separation payload', lang: 'en', _bypassCache: true, skipThermalGuard: true, cfgOverride: capCfg, hwProbeFn }),
      distillText({ text: 'concurrent lang separation payload', lang: 'ru', _bypassCache: true, skipThermalGuard: true, cfgOverride: capCfg, hwProbeFn }),
    ]);
    assert.equal(resEn.ok, false);
    assert.equal(resRu.ok, false);
    assert.equal(/[А-Яа-яЁё]/.test(resEn.error), false, `EN call got Russian error: ${resEn.error}`);
    assert.match(resRu.error, /[А-Яа-яЁё]/, `RU call must get Russian error, got: ${resRu.error}`);
  } finally {
    await closeServerSafely(server);
    if (gpuRuntime.distillCacheSaveTimer) {
      clearTimeout(gpuRuntime.distillCacheSaveTimer);
      gpuRuntime.distillCacheSaveTimer = null;
    }
    if (prevEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevEnv;
    ramDistillCache.clear();
    for (const [k, v] of prevEntries) ramDistillCache.set(k, v);
    gpuRuntime.ramDistillCacheLoaded = prevLoaded;
    gpuRuntime.ramDistillCachePath = prevPath;
    gpuRuntime.ollamaTagsCache = { ts: 0, endpoint: '', map: new Map() };
  }
});

test('AUD-542: explicit model rejection distinguishes not-downloaded models from VRAM cap overflow', async () => {
  const hwProbeFn = () => ({ available: true, vendor: 'nvidia', totalMb: 12288, freeMb: 10000 });

  // 1) Model fits VRAM cap (12GB) but is NOT downloaded while qwen3:4b is installed
  const mockHttpFits = makeMockHttp(() => ({ ok: true, data: { message: { content: 'never' } } }), {
    tags: [{ name: 'qwen3:4b', size: 2_500_000_000 }],
  });
  const missingEn = await distillText({
    text: 'sample error text for missing explicit model',
    model: 'missing-small:4b',
    lang: 'en',
    _bypassCache: true,
    skipThermalGuard: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b', gpuMaxVramMb: 12288, gpuSemanticSearch: false },
    hwProbeFn,
    httpJsonFn: mockHttpFits,
  });
  assert.equal(missingEn.ok, false);
  assert.notEqual(missingEn.skippedVramCap, true, 'Missing model that fits VRAM must not set skippedVramCap:true');
  assert.match(missingEn.error, /not downloaded/i);
  assert.equal(/exceeds/i.test(missingEn.error), false, `Must not report VRAM overflow: ${missingEn.error}`);

  const missingRu = await distillText({
    text: 'sample error text for missing explicit model ru',
    model: 'missing-small:4b',
    lang: 'ru',
    _bypassCache: true,
    skipThermalGuard: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b', gpuMaxVramMb: 12288, gpuSemanticSearch: false },
    hwProbeFn,
    httpJsonFn: mockHttpFits,
  });
  assert.equal(missingRu.ok, false);
  assert.notEqual(missingRu.skippedVramCap, true);
  assert.match(missingRu.error, /не скачана/i);

  // 2) Explicit oversized model with compatible fallback installed must report explicit rejection, NOT "autopilot will use"
  const mockHttpOverflow = makeMockHttp(() => ({ ok: true, data: { message: { content: 'never' } } }), {
    tags: [
      { name: 'gemma4:12b', size: 8_000_000_000 },
      { name: 'qwen3:4b', size: 2_500_000_000 },
    ],
  });
  const overEn = await distillText({
    text: 'sample text for oversized explicit model',
    model: 'gemma4:12b',
    lang: 'en',
    _bypassCache: true,
    skipThermalGuard: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuMaxVramMb: 4096, gpuSemanticSearch: false },
    hwProbeFn,
    httpJsonFn: mockHttpOverflow,
  });
  assert.equal(overEn.ok, false);
  assert.equal(overEn.skippedVramCap, true);
  assert.match(overEn.error, /exceeds/i);
  assert.equal(/autopilot will use/i.test(overEn.error), false, `Must not claim autopilot will use fallback on failed explicit pin: ${overEn.error}`);

  const overRu = await distillText({
    text: 'sample text for oversized explicit model ru',
    model: 'gemma4:12b',
    lang: 'ru',
    _bypassCache: true,
    skipThermalGuard: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuMaxVramMb: 4096, gpuSemanticSearch: false },
    hwProbeFn,
    httpJsonFn: mockHttpOverflow,
  });
  assert.equal(overRu.ok, false);
  assert.equal(overRu.skippedVramCap, true);
  assert.match(overRu.error, /превышает лимит/i);
  assert.equal(/автопилот использует/i.test(overRu.error), false, `Must not claim autopilot will use fallback in RU: ${overRu.error}`);
});

test('AUD-540: distillText coerces non-string truthy query values without throwing TypeError', async () => {
  const captured = [];
  const mockHttp = makeMockHttp((body) => {
    captured.push(String(body?.messages?.[1]?.content || ''));
    return { ok: true, data: { message: { content: 'ok' } } };
  });
  const baseOpts = {
    text: 'sample log text for query coercion test',
    _bypassCache: true,
    skipThermalGuard: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b', gpuMaxVramMb: 12288 },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 12288, freeMb: 10000 }),
    httpJsonFn: mockHttp,
  };

  const rNum = await distillText({ ...baseOpts, query: 42 });
  assert.equal(rNum.ok, true);
  assert.ok(captured[0].includes('FOCUS QUESTION: 42'));

  const rArr = await distillText({ ...baseOpts, query: ['root', 'cause'] });
  assert.equal(rArr.ok, true);
  assert.ok(captured[1].includes('FOCUS QUESTION: root,cause'));

  const rBool = await distillText({ ...baseOpts, query: true });
  assert.equal(rBool.ok, true);
  assert.ok(captured[2].includes('FOCUS QUESTION: true'));

  const rSpaces = await distillText({ ...baseOpts, query: '   ' });
  assert.equal(rSpaces.ok, true);
  assert.equal(captured[3].includes('FOCUS QUESTION:'), false);
});

test('AUD-536: decodeTextBufferAutoUtf blocks 4-5 byte binary bypass and supports BOM-less UTF-16BE', () => {
  // 5-byte binary buffer with trailing NUL at even index 4 must be rejected
  const bin5 = decodeTextBufferAutoUtf(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x00]));
  assert.equal(bin5.ok, false, '5-byte binary buffer with trailing NUL must be rejected');

  // 6-byte binary buffer with only 1 NUL out of 3 pairs (< ceil(3*0.4)=2) must be rejected
  const bin6 = decodeTextBufferAutoUtf(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x00]));
  assert.equal(bin6.ok, false, '6-byte binary buffer with sparse NUL must be rejected');

  // Odd-length buffer even with LE-like prefix must be rejected
  const oddLen = decodeTextBufferAutoUtf(Buffer.from([0x41, 0x00, 0x42, 0x00, 0x05]));
  assert.equal(oddLen.ok, false, 'Odd-length buffer with NUL must be rejected');

  // Valid BOM-less UTF-16BE must be decoded cleanly
  const be6 = decodeTextBufferAutoUtf(Buffer.from([0x00, 0x41, 0x00, 0x42, 0x00, 0x43]));
  assert.equal(be6.ok, true);
  assert.equal(be6.encoding, 'utf16be');
  assert.equal(be6.text, 'ABC');

  const be4 = decodeTextBufferAutoUtf(Buffer.from([0x00, 0x58, 0x00, 0x59]));
  assert.equal(be4.ok, true);
  assert.equal(be4.encoding, 'utf16be');
  assert.equal(be4.text, 'XY');

  // Valid BOM-less UTF-16LE continues to work
  const le6 = decodeTextBufferAutoUtf(Buffer.from([0x41, 0x00, 0x42, 0x00, 0x43, 0x00]));
  assert.equal(le6.ok, true);
  assert.equal(le6.encoding, 'utf16le');
  assert.equal(le6.text, 'ABC');
});

test('AUD-537: distillLocalFile prefixes >2MB chunked slices with true L<n>: numbers without numbering truncation footer', async () => {
  const ws = makeTempDir('amr-w12-537-');
  const bigLog = path.join(ws, 'big-service.log');
  const pad = 'P'.repeat(90);
  const lines = [];
  for (let i = 1; i <= 25000; i++) {
    lines.push(`ROW_${String(i).padStart(5, '0')}_${pad}`);
  }
  fs.writeFileSync(bigLog, lines.join('\n'), 'utf8');
  assert.ok(fs.statSync(bigLog).size > 2 * 1024 * 1024, 'Test fixture must exceed 2MB');

  const captured = [];
  const mockHttp = makeMockHttp((body) => {
    captured.push(String(body?.messages?.[1]?.content || ''));
    return { ok: true, data: { message: { content: 'sliced ok' } } };
  });
  const commonOpts = {
    workspaceRoot: ws,
    _bypassCache: true,
    skipThermalGuard: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b', gpuMaxVramMb: 12288 },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 12288, freeMb: 10000 }),
    httpJsonFn: mockHttp,
  };

  // 1) Normal >2MB chunked slice at lines 20000..20002
  const resSlice = await distillLocalFile({
    ...commonOpts,
    filePath: bigLog,
    startLine: 20000,
    endLine: 20002,
  });
  assert.equal(resSlice.ok, true, `Chunked slice failed: ${resSlice.error}`);
  assert.ok(captured[0].includes('L20000: ROW_20000_'), `Expected L20000 prefix in prompt, got: ${captured[0].slice(0, 300)}`);
  assert.ok(captured[0].includes('L20001: ROW_20001_'));
  assert.ok(captured[0].includes('L20002: ROW_20002_'));

  // 2) Truncated >2MB chunked slice on .js file: line 1 gets L1:, truncation footer must NOT get L2:
  const hugeMinJs = path.join(ws, 'bundle.js');
  fs.writeFileSync(hugeMinJs, 'const a=1;'.repeat(260_000), 'utf8');
  const resTrunc = await distillLocalFile({
    ...commonOpts,
    filePath: hugeMinJs,
    startLine: 1,
    endLine: 5,
  });
  assert.equal(resTrunc.ok, true);
  assert.ok(captured[1].includes('L1: const a=1;'), 'Truncated .js slice must still number real line L1');
  assert.ok(captured[1].includes('... [TRUNCATED SLICE L1-L5:'), 'Must include truncation footer');
  assert.equal(
    /L2:\s*\.\.\.\s*\[TRUNCATED SLICE/.test(captured[1]),
    false,
    'Truncation footer must NOT receive a fake L2: source line prefix'
  );
});
