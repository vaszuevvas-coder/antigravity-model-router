import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runLocalProjectChat } from '../core/gpu/gpu-critic-chat.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { findSymbolSlicesFastImpl } from '../core/ram/ram-slicer.mjs';
import {
  SEMANTIC_TRIAGE_CLASSES,
  SEMANTIC_TRIAGE_PROTOTYPES,
  evaluateSemanticTriagePolicy,
  mapLlmArbiterJsonToClass,
  normalizeUnitVector,
  peekWarmSemanticTriage,
  resetSemanticTriageCache,
  warmSemanticTriagePrototypes,
} from '../core/semantic-triage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

registerSuiteLifecycle(test, {
  cleanupFns: [() => resetSemanticTriageCache()],
});

function makeBasisVec(dim, hotIdx, jitter = 0) {
  const arr = new Float32Array(dim);
  arr[hotIdx % dim] = 1.0;
  if (jitter > 0) {
    arr[(hotIdx + 1) % dim] = jitter;
  }
  return normalizeUnitVector(arr);
}

test('AUD-720: runLocalProjectChat never leaks stale body.think into Hop 2 or Corrective Retry after thinkUnsupported', async () => {
  const baseCfg = {
    gpuEnabled: true,
    gpuChatModel: 'qwen3.5:9b',
    gpuMaxVramMb: 16384,
    gpuContextTokens: 8192,
    uiLanguage: 'en',
  };
  const hwProbeFn = () => ({ available: true, vramReliable: true, totalMb: 16384, freeMb: 14000 });

  // Scenario A: Hop 1 CoT-truncated fallback hits think-unsupported -> Hop 2 and Corrective Retry must NOT send `think`
  const callsA = [];
  let chatIdxA = 0;
  const resA = await runLocalProjectChat({
    query: 'Explain how entryHandler uses extraHelper',
    ragContext: '### `core/entry.mjs` [L1-L5]\n```\nL1: export function entryHandler() { return 1; }\n```',
    ragSources: [{ file: 'core/entry.mjs', startLine: 1, endLine: 5 }],
    repoFiles: ['core/entry.mjs', 'core/extra.mjs'],
    repoSymbols: ['entryHandler', 'extraHelper'],
    symbolsByFile: { 'core/entry.mjs': ['entryHandler'], 'core/extra.mjs': ['extraHelper'] },
    fetchExtraSlicesFn: async () => [
      {
        file: 'core/extra.mjs',
        startLine: 1,
        endLine: 3,
        symbol: 'extraHelper',
        snippetText: 'L1: export function extraHelper() { return 42; }',
      },
    ],
    enableThinking: true,
    allowCorrectiveRetry: true,
    timeoutMs: 30000,
    cfgOverride: baseCfg,
    hwProbeFn,
    httpJsonFn: async (method, ep, body) => {
      if (ep === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size_vram: 6000 * 1024 * 1024 }] } };
      if (ep === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6000 * 1024 * 1024 }] } };
      if (method === 'POST' && ep === '/api/chat') {
        chatIdxA += 1;
        callsA.push({
          idx: chatIdxA,
          hasThink: Object.hasOwn(body, 'think'),
          think: body.think,
        });
        if (chatIdxA === 1) {
          // Hop 1 with think:true returns unclosed CoT -> triggers noThinkBody fallback
          return { ok: true, data: { message: { content: '', thinking: 'still reasoning without final answer' } } };
        }
        if (chatIdxA === 2) {
          // Hop 1 noThinkBody fallback fails with think unsupported
          return { ok: false, error: 'HTTP 400: unsupported field think' };
        }
        if (chatIdxA === 3) {
          // Hop 1 retry without think references out-of-context symbol `extraHelper` + hallucinated `phantomMissingFn`
          return { ok: true, data: { message: { content: 'Function `entryHandler` calls `extraHelper` and `phantomMissingFn`.' } } };
        }
        if (chatIdxA === 4) {
          // Hop 2 answer still mentions hallucinated symbol -> triggers Corrective Retry
          return { ok: true, data: { message: { content: 'Function `entryHandler` calls `extraHelper` and `phantomMissingFn`.' } } };
        }
        // Corrective Retry clean answer
        return { ok: true, data: { message: { content: 'Function `entryHandler` calls `extraHelper`.' } } };
      }
      return { ok: false };
    },
  });

  assert.equal(resA.ok, true);
  assert.equal(callsA.length, 5, `Expected 5 chat calls (Hop1, noThink err, noThink retry, Hop2, Corrective), got ${JSON.stringify(callsA)}`);
  assert.equal(callsA[0].think, true, 'Initial Hop 1 request should send think: true');
  assert.equal(callsA[1].think, false, 'CoT fallback should attempt think: false');
  assert.equal(callsA[2].hasThink, false, 'CoT fallback retry must omit think');
  assert.equal(callsA[3].hasThink, false, 'Hop 2 must NOT inherit stale body.think after thinkUnsupported');
  assert.equal(callsA[4].hasThink, false, 'Corrective Retry must NOT inherit stale body.think after thinkUnsupported');

  // Scenario B: Hop 2 hits think-unsupported -> Corrective Retry must NOT send `think`
  const callsB = [];
  let chatIdxB = 0;
  const resB = await runLocalProjectChat({
    query: 'Explain how entryHandler uses extraHelper',
    ragContext: '### `core/entry.mjs` [L1-L5]\n```\nL1: export function entryHandler() { return 1; }\n```',
    ragSources: [{ file: 'core/entry.mjs', startLine: 1, endLine: 5 }],
    repoFiles: ['core/entry.mjs', 'core/extra.mjs'],
    repoSymbols: ['entryHandler', 'extraHelper'],
    symbolsByFile: { 'core/entry.mjs': ['entryHandler'], 'core/extra.mjs': ['extraHelper'] },
    fetchExtraSlicesFn: async () => [
      {
        file: 'core/extra.mjs',
        startLine: 1,
        endLine: 3,
        symbol: 'extraHelper',
        snippetText: 'L1: export function extraHelper() { return 42; }',
      },
    ],
    enableThinking: true,
    allowCorrectiveRetry: true,
    timeoutMs: 30000,
    cfgOverride: baseCfg,
    hwProbeFn,
    httpJsonFn: async (method, ep, body) => {
      if (ep === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size_vram: 6000 * 1024 * 1024 }] } };
      if (ep === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6000 * 1024 * 1024 }] } };
      if (method === 'POST' && ep === '/api/chat') {
        chatIdxB += 1;
        callsB.push({
          idx: chatIdxB,
          hasThink: Object.hasOwn(body, 'think'),
          think: body.think,
        });
        if (chatIdxB === 1) {
          return { ok: true, data: { message: { content: 'Function `entryHandler` calls `extraHelper` and `phantomMissingFn`.' } } };
        }
        if (chatIdxB === 2) {
          // Hop 2 fails with think unsupported
          return { ok: false, error: 'HTTP 400: think parameter not supported' };
        }
        if (chatIdxB === 3) {
          // Hop 2 retry without think still has hallucinated symbol -> triggers Corrective Retry
          return { ok: true, data: { message: { content: 'Function `entryHandler` calls `extraHelper` and `phantomMissingFn`.' } } };
        }
        return { ok: true, data: { message: { content: 'Function `entryHandler` calls `extraHelper`.' } } };
      }
      return { ok: false };
    },
  });

  assert.equal(resB.ok, true);
  assert.equal(callsB.length, 4, `Expected 4 chat calls (Hop1, Hop2 err, Hop2 retry, Corrective), got ${JSON.stringify(callsB)}`);
  assert.equal(callsB[0].think, true);
  assert.equal(callsB[1].think, false);
  assert.equal(callsB[2].hasThink, false, 'Hop 2 retry must omit think');
  assert.equal(callsB[3].hasThink, false, 'Corrective Retry must NOT inherit stale body.think after Hop 2 thinkUnsupported');
});

test('AUD-724: 2nd-hop self-grounding redacts secrets from fetchExtraSlicesFn before Hop 2, Corrective Retry, and Claim Verification', async () => {
  const secretGhp = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
  const secretOpenAi = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('-');
  const capturedPayloads = [];
  let chatCalls = 0;

  const res = await runLocalProjectChat({
    query: 'Explain how loadClient uses secretConnector',
    ragContext: '### `core/client.mjs` [L1-L3]\n```\nL1: export function loadClient() { return true; }\n```',
    ragSources: [{ file: 'core/client.mjs', startLine: 1, endLine: 3 }],
    repoFiles: ['core/client.mjs', 'core/connector.mjs'],
    repoSymbols: ['loadClient', 'secretConnector'],
    symbolsByFile: {
      'core/client.mjs': ['loadClient'],
      'core/connector.mjs': ['secretConnector'],
    },
    fetchExtraSlicesFn: async () => [
      {
        file: 'core/connector.mjs',
        startLine: 1,
        endLine: 4,
        symbol: 'secretConnector',
        snippetText: [
          `L1: export function secretConnector() {`,
          `L2:   const ghToken = '${secretGhp}';`,
          `L3:   const apiKey = '${secretOpenAi}';`,
          `L4:   return { ghToken, apiKey }; }`,
        ].join('\n'),
      },
    ],
    enableThinking: false,
    allowCorrectiveRetry: true,
    enableClaimVerifier: true,
    timeoutMs: 30000,
    cfgOverride: {
      gpuEnabled: true,
      gpuChatModel: 'qwen3.5:9b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 8192,
      uiLanguage: 'en',
    },
    hwProbeFn: () => ({ available: true, vramReliable: true, totalMb: 16384, freeMb: 14000 }),
    httpJsonFn: async (method, ep, body) => {
      if (ep === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size_vram: 6000 * 1024 * 1024 }] } };
      if (ep === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 6000 * 1024 * 1024 }] } };
      if (method === 'POST' && ep === '/api/chat') {
        chatCalls += 1;
        capturedPayloads.push(JSON.stringify(body));
        if (body.format && typeof body.format === 'object') {
          // Claim verifier call
          return { ok: true, data: { message: { content: JSON.stringify({ verified: true, unsupportedClaims: [] }) } } };
        }
        if (chatCalls === 1) {
          // Hop 1 mentions out-of-context secretConnector + hallucinated ghostFn
          return { ok: true, data: { message: { content: '`loadClient` calls `secretConnector` and `ghostFn`.' } } };
        }
        if (chatCalls === 2) {
          // Hop 2 still mentions ghostFn -> triggers Corrective Retry
          return { ok: true, data: { message: { content: '`loadClient` calls `secretConnector` and `ghostFn`.' } } };
        }
        // Corrective Retry clean answer -> proceeds to Claim Verification
        return { ok: true, data: { message: { content: '`loadClient` calls `secretConnector`.' } } };
      }
      return { ok: false };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(capturedPayloads.length, 4, 'Expected Hop 1, Hop 2, Corrective Retry, and Claim Verification calls');
  for (let i = 0; i < capturedPayloads.length; i++) {
    assert.equal(capturedPayloads[i].includes(secretGhp), false, `Payload #${i + 1} must not leak raw GitHub token`);
    assert.equal(capturedPayloads[i].includes(secretOpenAi), false, `Payload #${i + 1} must not leak raw OpenAI key`);
  }
  // Hop 2, Corrective Retry, and Claim Verification must still include the extra slice with redaction marker
  for (const idx of [1, 2, 3]) {
    assert.match(capturedPayloads[idx], /secretConnector/, `Payload #${idx + 1} should contain the fetched symbol`);
    assert.match(capturedPayloads[idx], /REDACTED/i, `Payload #${idx + 1} should contain redacted secret placeholder`);
  }
});

test('AUD-730: findSymbolSlicesFastImpl does not mislabel neighboring helper or nested method as requested large symbol', () => {
  const tmpWs = makeTempDir('amr-w21-aud730-');
  const engine = new RamMemoryEngine({ budgetMb: 64 });
  try {
    // File 1: Large function validateAndSaveConfig (280 lines) followed immediately by 2-line helper save()
    const fnBodyLines = [];
    fnBodyLines.push('export function validateAndSaveConfig(config) {');
    for (let i = 1; i <= 278; i++) {
      fnBodyLines.push(`  const step${i} = config.step${i} ?? ${i};`);
    }
    fnBodyLines.push('  return step1;');
    fnBodyLines.push('}');
    fnBodyLines.push('');
    fnBodyLines.push('export function save(payload) {');
    fnBodyLines.push('  return payload;');
    fnBodyLines.push('}');
    fs.writeFileSync(path.join(tmpWs, 'config-service.mjs'), `${fnBodyLines.join('\n')}\n`, 'utf8');

    // File 2: Large class BigController (240 lines) containing short method control() whose name is a substring of BigController
    const clsLines = [];
    clsLines.push('export class BigController {');
    clsLines.push('  control() {');
    clsLines.push('    return "nested-control";');
    clsLines.push('  }');
    for (let i = 1; i <= 235; i++) {
      clsLines.push(`  // padding line ${i}`);
    }
    clsLines.push('}');
    fs.writeFileSync(path.join(tmpWs, 'big-controller.mjs'), `${clsLines.join('\n')}\n`, 'utf8');

    const slices = findSymbolSlicesFastImpl(engine, tmpWs, ['validateAndSaveConfig', 'BigController'], {
      maxSlices: 3,
      maxLinesPerSlice: 24,
    });

    const cfgSlice = slices.find((s) => s.symbol === 'validateAndSaveConfig');
    assert.ok(cfgSlice, 'Expected slice for validateAndSaveConfig');
    assert.equal(cfgSlice.startLine, 1, `Expected validateAndSaveConfig to start at L1, got L${cfgSlice.startLine}`);
    assert.match(cfgSlice.snippetText, /export function validateAndSaveConfig/);
    assert.doesNotMatch(cfgSlice.snippetText, /export function save\(payload\)/);

    const clsSlice = slices.find((s) => s.symbol === 'BigController');
    assert.ok(clsSlice, 'Expected slice for BigController');
    assert.equal(clsSlice.startLine, 1, `Expected BigController to start at L1, got L${clsSlice.startLine}`);
    assert.match(clsSlice.snippetText, /export class BigController/);

    // Short exact symbol lookup still slices only the requested helper cleanly
    const saveSlices = findSymbolSlicesFastImpl(engine, tmpWs, ['save'], { maxSlices: 2, maxLinesPerSlice: 24 });
    assert.equal(saveSlices.length, 1);
    assert.equal(saveSlices[0].symbol, 'save');
    assert.equal(saveSlices[0].startLine, 283);
    assert.equal(saveSlices[0].endLine, 285);
    assert.match(saveSlices[0].snippetText, /export function save\(payload\)/);
  } finally {
    engine.close();
  }
});

test('AUD-715: mapLlmArbiterJsonToClass rejects invalid/missing edit depth and avoids escalating clear non-deep wide edits', async () => {
  // 1) Valid schema non-deep wide edits with clear risk must NOT become arch_critical_xl / upgradeToDeep
  for (const sample of [
    { intent: 'edit', depth: 'integrated', scope: 'wide', risk: 'clear' },
    { intent: 'edit', depth: 'tiny', scope: 'wide', risk: 'clear' },
    { intent: 'edit', depth: 'small', scope: 'wide', risk: 'clear' },
    { intent: 'edit', depth: 'routine', scope: 'wide', risk: 'clear' },
    { intent: 'edit', depth: 'medium', scope: 'wide', risk: 'clear' },
  ]) {
    const mapped = mapLlmArbiterJsonToClass(sample);
    assert.ok(mapped, `Expected valid mapping for ${JSON.stringify(sample)}`);
    assert.equal(mapped.cls, 'wide_routine', `Expected wide_routine for ${JSON.stringify(sample)}, got ${mapped.cls}`);
    const policy = evaluateSemanticTriagePolicy({
      ok: true,
      predictedClass: mapped.cls,
      confidence: mapped.confidence,
      margin: 0.12,
      source: 'llm_9b',
    });
    assert.equal(policy.upgradeToDeep, false, `Must not upgradeToDeep for ${JSON.stringify(sample)}`);
    assert.equal(policy.upgradeToXlHighBlast, false, `Must not upgradeToXlHighBlast for ${JSON.stringify(sample)}`);
  }

  // 2) High-risk wide integrated and wide deep edits still escalate appropriately
  const wideIntHigh = mapLlmArbiterJsonToClass({ intent: 'edit', depth: 'integrated', scope: 'wide', risk: 'high' });
  assert.equal(wideIntHigh.cls, 'arch_critical_xl');
  assert.equal(
    evaluateSemanticTriagePolicy({ ok: true, predictedClass: wideIntHigh.cls, confidence: wideIntHigh.confidence, margin: 0.12, source: 'llm_9b' }).upgradeToDeep,
    true
  );

  const wideDeep = mapLlmArbiterJsonToClass({ intent: 'edit', depth: 'deep', scope: 'wide', risk: 'clear' });
  assert.equal(wideDeep.cls, 'arch_critical_xl');
  assert.equal(wideDeep.confidence, 0.86);

  // 3) Unrecognized or missing depth on edit intent must return null (never degrade to routine_m)
  assert.equal(mapLlmArbiterJsonToClass({ intent: 'edit', depth: 'complex', risk: 'high' }), null);
  assert.equal(mapLlmArbiterJsonToClass({ intent: 'edit' }), null);
  assert.equal(mapLlmArbiterJsonToClass({ scope: 'wide' }), null);
  assert.equal(mapLlmArbiterJsonToClass({ intent: 'unknown_intent', depth: 'deep' }), null);
  // Read-only intents still map without requiring depth
  assert.deepEqual(mapLlmArbiterJsonToClass({ intent: 'question' }), { cls: 'read_only', confidence: 0.84 });

  // 4) End-to-end: grey-zone k-NN narrow_deep vs arch_critical_xl tie must NOT be overridden when 9B returns invalid depth
  resetSemanticTriageCache();
  const tmpCache = makeTempDir('amr-w21-aud715-');
  const classIdx = Object.fromEntries(SEMANTIC_TRIAGE_CLASSES.map((c, i) => [c, i]));
  const mockHttp = async (_method, reqPath, body) => {
    if (reqPath === '/api/embed' && Array.isArray(body.input)) {
      return {
        ok: true,
        data: {
          embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((p) => Array.from(makeBasisVec(12, classIdx[p.cls] * 2, 0.05))),
        },
      };
    }
    if (reqPath === '/api/ps') {
      return { ok: true, data: { models: [{ name: 'qwen3.5:9b' }] } };
    }
    if (reqPath === '/api/chat') {
      return {
        ok: true,
        data: { message: { content: '{"intent":"edit","depth":"complex","risk":"high"}' } },
      };
    }
    return { ok: false };
  };

  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: 'qwen3-embedding:4b',
    gpuChatModel: 'qwen3.5:9b',
  };
  await warmSemanticTriagePrototypes({ cfgOverride, cacheDir: tmpCache, httpFn: mockHttp });

  // Tie between narrow_deep (hotIdx 8) and arch_critical_xl (hotIdx 10) -> isGreyZone === true
  const tieVec = new Float32Array(12);
  tieVec[classIdx.narrow_deep * 2] = 0.715;
  tieVec[classIdx.arch_critical_xl * 2] = 0.70;

  const peekRes = await peekWarmSemanticTriage(
    'Investigate subtle concurrent lock corruption across worker pool writes under load',
    {
      cfgOverride,
      cacheDir: tmpCache,
      precomputedQueryVec: normalizeUnitVector(tieVec),
      allowGreyZoneLlm: true,
      requireWarmLlm: true,
      httpFn: mockHttp,
    }
  );
  assert.equal(peekRes.ok, true);
  assert.equal(peekRes.source, 'knn', 'Invalid arbiter depth must fall back to k-NN instead of llm_9b routine_m');
  assert.equal(peekRes.predictedClass, 'narrow_deep');
  assert.equal(evaluateSemanticTriagePolicy(peekRes).upgradeToDeep, true);
});

test('AUD-716: detached warmup uses atomic lock, cleans lock on spawn throw / child error / CLI exit, and handles async child errors', async () => {
  resetSemanticTriageCache();
  const tmpCache = makeTempDir('amr-w21-aud716-');
  const lockFile = path.join(tmpCache, 'semantic-triage-warm.lock');
  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: 'qwen3-embedding:4b',
  };
  const prompt = 'Investigate subtle concurrency race condition in cache lock across workers';

  // 1) Synchronous throw from spawn must unlink the lockfile so retries are not locked out for 60s
  let spawnAttempts = 0;
  const throwRes = await peekWarmSemanticTriage(prompt, {
    cfgOverride,
    cacheDir: tmpCache,
    detachedWarm: true,
    spawnFn: () => {
      spawnAttempts += 1;
      throw new Error('EAGAIN simulated spawn failure');
    },
  });
  assert.equal(throwRes.warming, true);
  assert.equal(spawnAttempts, 1);
  assert.equal(fs.existsSync(lockFile), false, 'Lockfile must be removed when spawn throws');

  // 2) Asynchronous child 'error' event must NOT crash the parent and must release the lockfile
  const fakeChild = new EventEmitter();
  let unrefCalled = false;
  fakeChild.unref = () => {
    unrefCalled = true;
  };
  const errEventRes = await peekWarmSemanticTriage(prompt, {
    cfgOverride,
    cacheDir: tmpCache,
    detachedWarm: true,
    spawnFn: () => {
      spawnAttempts += 1;
      return fakeChild;
    },
  });
  assert.equal(errEventRes.warming, true);
  assert.equal(spawnAttempts, 2);
  assert.equal(unrefCalled, true);
  assert.equal(fs.existsSync(lockFile), true, 'Lockfile should exist while detached child is active');
  assert.ok(fakeChild.listenerCount('error') >= 1, 'Detached child must have an error listener attached');

  // While lock is fresh, another concurrent call must NOT spawn a duplicate worker
  await peekWarmSemanticTriage(prompt, {
    cfgOverride,
    cacheDir: tmpCache,
    detachedWarm: true,
    spawnFn: () => {
      spawnAttempts += 1;
      return { unref: () => {} };
    },
  });
  assert.equal(spawnAttempts, 2, 'Active fresh lock must block duplicate detached warmup spawns');

  // Emitting 'error' must not throw unhandled error and must unlink lockfile
  assert.doesNotThrow(() => {
    fakeChild.emit('error', new Error('ENOENT simulated async spawn error'));
  });
  assert.equal(fs.existsSync(lockFile), false, 'Lockfile must be removed on async child error event');

  // 3) Stale lock (>= 60s) is recovered and replaced
  fs.writeFileSync(lockFile, '99999:0', 'utf8');
  const staleDate = new Date(Date.now() - 120_000);
  fs.utimesSync(lockFile, staleDate, staleDate);
  await peekWarmSemanticTriage(prompt, {
    cfgOverride,
    cacheDir: tmpCache,
    detachedWarm: true,
    spawnFn: () => {
      spawnAttempts += 1;
      return { unref: () => {} };
    },
  });
  assert.equal(spawnAttempts, 3, 'Stale lock (>=60s) must be cleared and allow a fresh spawn');
  assert.equal(fs.existsSync(lockFile), true);

  // 4) --warm CLI entrypoint must clean up semantic-triage-warm.lock before exiting (even when GPU is disabled -> exit 1 per AUD-717)
  const statePath = path.join(tmpCache, 'disabled-router-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ gpuEnabled: false, gpuSemanticSearch: false }), 'utf8');
  const scriptPath = path.join(REPO_ROOT, 'core', 'semantic-triage.mjs');
  const warmCliRes = spawnSync(process.execPath, [scriptPath, '--warm', '--cache-dir', tmpCache], {
    env: {
      ...process.env,
      TUNNEL_CACHE_DIR: tmpCache,
      TUNNEL_TEST_STATE_PATH: statePath,
    },
    timeout: 15000,
    stdio: 'ignore',
    windowsHide: true,
  });
  assert.equal(warmCliRes.error, undefined);
  assert.equal(warmCliRes.status, 1, '--warm CLI must exit non-zero when GPU is disabled');
  assert.equal(fs.existsSync(lockFile), false, '--warm CLI must remove semantic-triage-warm.lock in finally before exit');
});
