import test from 'node:test';
import assert from 'node:assert/strict';

import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  analyzeUiScreenshotLocally,
  extractTerminalIdentifierFromExpr,
  generateLocalCommitSummary,
  generatePromptContinuation,
  isCompletedSentenceDraft,
  sanitizeGhostContinuation,
  structureVoiceTranscriptLocally,
  verifyGhostContinuationGrounding,
} from '../core/gpu/gpu-composer-copilot.mjs';
import { auditLocalChatAnswerGrounding } from '../core/gpu/gpu-critic-chat.mjs';
import { destroyOllamaKeepAliveAgents } from '../core/gpu/gpu-shared-state.mjs';
import { computeFastRamAutocomplete } from '../sidecars/panel/lib/panel-composer-engine.mjs';

registerSuiteLifecycle(test, { cleanupFns: [destroyOllamaKeepAliveAgents] });

// ---------------------------------------------------------------------------
// AUD-452: isCompletedSentenceDraft handles completed English sentences
// ---------------------------------------------------------------------------

test('AUD-452: isCompletedSentenceDraft recognizes completed English sentences while preserving paths, versions, and abbreviations', async () => {
  // Completed English sentences ending with a period and no trailing space
  assert.equal(isCompletedSentenceDraft('Fix the auth race condition.'), true);
  assert.equal(isCompletedSentenceDraft('Add unit tests for the parser.'), true);
  assert.equal(isCompletedSentenceDraft('Fix the bug.'), true);
  assert.equal(isCompletedSentenceDraft('Run 2 tests.'), true);

  // Incomplete paths, versions, filename stems, and abbreviations must remain false
  assert.equal(isCompletedSentenceDraft('open sidecars/panel/ui.'), false);
  assert.equal(isCompletedSentenceDraft('open ui.'), false);
  assert.equal(isCompletedSentenceDraft('edit index.'), false);
  assert.equal(isCompletedSentenceDraft('check server.'), false);
  assert.equal(isCompletedSentenceDraft('v3.22.'), false);
  assert.equal(isCompletedSentenceDraft('Upgrade to v3.22.'), false);
  assert.equal(isCompletedSentenceDraft('Use a helper, e.g.'), false);
  assert.equal(isCompletedSentenceDraft('e.g.'), false);
  assert.equal(isCompletedSentenceDraft('condition.'), false);

  // 1) generatePromptContinuation with default allowFollowUpSentence=false abstains without HTTP call
  let httpCalls = 0;
  const abstained = await generatePromptContinuation({
    draft: 'Fix the auth race condition.',
    _bypassCache: true,
    cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 16384, gpuChatModel: 'qwen3:4b' },
    httpJsonFn: async () => {
      httpCalls += 1;
      return { ok: true, data: {} };
    },
  });
  assert.equal(abstained.ok, false);
  assert.equal(abstained.abstainedCompletedSentence, true);
  assert.equal(httpCalls, 0);

  // 2) generatePromptContinuation with allowFollowUpSentence=true uses COMPLETED_FIRST_SENTENCE
  //    and sanitizeGhostContinuation inserts a leading space instead of gluing after '.'
  let capturedUserPrompt = '';
  const followUp = await generatePromptContinuation({
    draft: 'Fix the auth race condition.',
    allowFollowUpSentence: true,
    _bypassCache: true,
    lang: 'en',
    cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 16384, gpuChatModel: 'qwen3:4b' },
    hwProbeFn: () => ({ available: true, vramReliable: true, vendor: 'nvidia', totalMb: 16384, freeMb: 12000 }),
    httpJsonFn: async (method, reqPath, body) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3:4b', size_vram: 3000 * 1024 * 1024 }] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 3000 * 1024 * 1024 }] } };
      if (method === 'POST' && reqPath === '/api/chat') {
        capturedUserPrompt = body?.messages?.[1]?.content || '';
        return { ok: true, data: { message: { content: 'Also add regression tests for concurrent logins.' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(followUp.ok, true);
  assert.ok(
    capturedUserPrompt.includes('COMPLETED_FIRST_SENTENCE:'),
    `Expected COMPLETED_FIRST_SENTENCE prompt, got: ${capturedUserPrompt}`
  );
  assert.equal(followUp.continuation, ' Also add regression tests for concurrent logins.');
  assert.equal(
    sanitizeGhostContinuation('Fix the auth race condition.', 'Also add tests.'),
    ' Also add tests.'
  );

  // 3) computeFastRamAutocomplete stops on finished English sentences
  const fastRes = computeFastRamAutocomplete('Fix the auth race condition.', {
    touchedFiles: ['core/auth.mjs'],
    repoFiles: ['core/auth.mjs'],
    symbols: ['conditionCheck'],
    lang: 'en',
  });
  assert.equal(fastRes.source, 'none');
  assert.equal(fastRes.continuation, '');
});

// ---------------------------------------------------------------------------
// AUD-454: Backticked nested/chained calls without spaces cannot bypass grounding
// ---------------------------------------------------------------------------

test('AUD-454: extractTerminalIdentifierFromExpr, verifyGhostContinuationGrounding, and auditLocalChatAnswerGrounding catch nested/chained calls without spaces', () => {
  // Direct unit checks on extractTerminalIdentifierFromExpr
  assert.equal(
    extractTerminalIdentifierFromExpr('inventedOuter(inventedInner())', { allowArgs: true }),
    'inventedOuter'
  );
  assert.equal(
    extractTerminalIdentifierFromExpr('obj.fakeMethod().then()', { allowArgs: true }),
    'fakeMethod'
  );
  assert.equal(
    extractTerminalIdentifierFromExpr('Promise.resolve(inventedInner())', { allowArgs: true }),
    'inventedInner'
  );
  // Standard chained builtins remain standard (no false positives on receiver variables)
  assert.equal(
    extractTerminalIdentifierFromExpr('items.filter(fn).map(x)', { allowArgs: true }),
    'map'
  );
  // Unbalanced parens still return empty
  assert.equal(extractTerminalIdentifierFromExpr('inventedOuter(broken', { allowArgs: true }), '');

  const groundingCtx = {
    repoFiles: ['core/safe-json.mjs'],
    symbols: ['safeReadJsonSync'],
    symbolsByFile: { 'core/safe-json.mjs': ['safeReadJsonSync'] },
  };

  // Nested calls without whitespace inside backticks in verifyGhostContinuationGrounding
  const nestedGhost = verifyGhostContinuationGrounding(
    'Проверь вызов ',
    '`inventedOuter(inventedInner())`',
    groundingCtx
  );
  assert.equal(nestedGhost.valid, false);
  assert.equal(nestedGhost.reason, 'hallucinated_symbol');
  assert.ok(nestedGhost.unverified.includes('inventedOuter'));
  assert.ok(nestedGhost.unverified.includes('inventedInner'));

  // Valid outer + hallucinated inner without whitespace must still fail
  const mixedNestedGhost = verifyGhostContinuationGrounding(
    'Проверь вызов ',
    '`safeReadJsonSync(inventedInner())`',
    groundingCtx
  );
  assert.equal(mixedNestedGhost.valid, false);
  assert.equal(mixedNestedGhost.reason, 'hallucinated_symbol');
  assert.ok(mixedNestedGhost.unverified.includes('inventedInner'));

  // Chained call ending in standard `.then()` without whitespace must still catch `fakeMethod`
  const chainedGhost = verifyGhostContinuationGrounding(
    'Проверь вызов ',
    '`obj.fakeMethod().then()`',
    groundingCtx
  );
  assert.equal(chainedGhost.valid, false);
  assert.equal(chainedGhost.reason, 'hallucinated_symbol');
  assert.ok(chainedGhost.unverified.includes('fakeMethod'));

  // Single valid call with local camelCase argument must NOT produce false positives
  const validSingleCall = verifyGhostContinuationGrounding(
    'Проверь вызов ',
    '`safeReadJsonSync(targetFilePath)`',
    groundingCtx
  );
  assert.equal(validSingleCall.valid, true);

  // auditLocalChatAnswerGrounding (core/gpu/gpu-critic-chat.mjs:900) must also catch both
  const chatAuditNested = auditLocalChatAnswerGrounding(
    'Вызовите `inventedOuter(inventedInner())` для чтения файла.',
    groundingCtx
  );
  assert.equal(chatAuditNested.grounded, false);
  assert.ok(chatAuditNested.unverifiedSymbols.includes('inventedOuter'));

  const chatAuditChained = auditLocalChatAnswerGrounding(
    'Вызовите `obj.fakeMethod().then()` для обработки.',
    groundingCtx
  );
  assert.equal(chatAuditChained.grounded, false);
  assert.ok(chatAuditChained.unverifiedSymbols.includes('fakeMethod'));
});

// ---------------------------------------------------------------------------
// AUD-453: verifyGhostContinuationGrounding Step 6 mid-token files & duplicate basenames
// ---------------------------------------------------------------------------

test('AUD-453: verifyGhostContinuationGrounding enforces cross-file affinity on mid-token filenames and aggregates duplicate basenames', () => {
  // 1) Mid-token filename split across draft + continuation must NOT bypass Step 6
  const chimera = verifyGhostContinuationGrounding(
    'открой sidecars/panel/ui.',
    'html и вызови safeReadJsonSync',
    {
      repoFiles: ['sidecars/panel/ui.html', 'core/safe-json.mjs'],
      symbols: ['renderSmartComposerMirror', 'safeReadJsonSync'],
      symbolsByFile: {
        'sidecars/panel/ui.html': ['renderSmartComposerMirror'],
        'core/safe-json.mjs': ['safeReadJsonSync'],
      },
    }
  );
  assert.equal(chimera.valid, false);
  assert.equal(chimera.reason, 'cross_file_symbol_mismatch');
  assert.ok(chimera.unverified.includes('safeReadJsonSync'));

  // Valid mid-token filename + matching symbol from the same file passes
  const matchingMidToken = verifyGhostContinuationGrounding(
    'открой sidecars/panel/ui.',
    'html и вызови renderSmartComposerMirror',
    {
      repoFiles: ['sidecars/panel/ui.html', 'core/safe-json.mjs'],
      symbols: ['renderSmartComposerMirror', 'safeReadJsonSync'],
      symbolsByFile: {
        'sidecars/panel/ui.html': ['renderSmartComposerMirror'],
        'core/safe-json.mjs': ['safeReadJsonSync'],
      },
    }
  );
  assert.equal(matchingMidToken.valid, true);

  // 2) Duplicate unqualified basenames in symbolsByFile must aggregate all matching files
  const dupCtx = {
    repoFiles: ['core/utils.mjs', 'scripts/utils.mjs', 'core/other.mjs'],
    symbols: ['coreUtilFn', 'scriptUtilFn', 'unrelatedOtherFn'],
    symbolsByFile: {
      'core/utils.mjs': ['coreUtilFn'],
      'scripts/utils.mjs': ['scriptUtilFn'],
      'core/other.mjs': ['unrelatedOtherFn'],
    },
  };

  // Symbol from the second matching basename entry (`scripts/utils.mjs`) must be accepted
  const dupValid = verifyGhostContinuationGrounding(
    'Проверь utils.mjs и ',
    'вызови scriptUtilFn',
    dupCtx
  );
  assert.equal(dupValid.valid, true);

  // Unrelated symbol must still be rejected for `utils.mjs`
  const dupChimera = verifyGhostContinuationGrounding(
    'Проверь utils.mjs и ',
    'вызови unrelatedOtherFn',
    dupCtx
  );
  assert.equal(dupChimera.valid, false);
  assert.equal(dupChimera.reason, 'cross_file_symbol_mismatch');

  // Exact qualified path `core/utils.mjs` must still prioritize exact match and reject `scriptUtilFn`
  const exactMismatch = verifyGhostContinuationGrounding(
    'Проверь core/utils.mjs и ',
    'вызови scriptUtilFn',
    dupCtx
  );
  assert.equal(exactMismatch.valid, false);
  assert.equal(exactMismatch.reason, 'cross_file_symbol_mismatch');
});

// ---------------------------------------------------------------------------
// AUD-455: Live free-VRAM downgrade guard triggers when hw.freeMb === 0
// ---------------------------------------------------------------------------

test('AUD-455: live free-VRAM downgrade guard triggers when hw.freeMb === 0 in generatePromptContinuation and applyLiveFreeVramAndReserve callers', async () => {
  const hwZeroFree = {
    available: true,
    vramReliable: true,
    vendor: 'nvidia',
    totalMb: 16384,
    usedMb: 16384,
    freeMb: 0,
  };
  const tags = [
    { name: 'gemma4:12b', size: 8.5 * 1024 ** 3 },
    { name: 'qwen3:4b', size: 3.0 * 1024 ** 3 },
  ];
  const warmSmall = [{ name: 'qwen3:4b', model: 'qwen3:4b', size_vram: 3072 * 1024 * 1024 }];
  const cfgOverride = {
    gpuEnabled: true,
    gpuMaxVramMb: 16384,
    gpuChatModel: 'gemma4:12b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
  };

  const makeMock = () => {
    const unloaded = [];
    let chatModel = '';
    const fn = async (method, reqPath, body) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: warmSmall } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: tags } };
      if (reqPath === '/api/generate' && body?.keep_alive === 0) {
        unloaded.push(body?.model || '');
        return { ok: true, data: {} };
      }
      if (method === 'POST' && reqPath === '/api/chat') {
        chatModel = body?.model || '';
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                analysisRu: 'ok',
                defectsRu: [],
                promptPatchRu: 'fix padding',
                commitMessage: 'fix(core): reuse warm model',
                summaryRu: 'ок',
                summaryEn: 'ok',
                structuredPrompt: 'Fix auth module',
              }),
            },
          },
        };
      }
      return { ok: false };
    };
    return { fn, getChatModel: () => chatModel, unloaded };
  };

  // 1) generatePromptContinuation must reuse warm qwen3:4b and NOT evict it
  {
    let contModel = '';
    const unloaded = [];
    const res = await generatePromptContinuation({
      draft: 'Проверь работу кэша в',
      _bypassCache: true,
      cfgOverride,
      hwProbeFn: () => hwZeroFree,
      httpJsonFn: async (method, reqPath, body) => {
        if (reqPath === '/api/ps') return { ok: true, data: { models: warmSmall } };
        if (reqPath === '/api/tags') return { ok: true, data: { models: tags } };
        if (reqPath === '/api/generate' && body?.keep_alive === 0) {
          unloaded.push(body?.model || '');
          return { ok: true, data: {} };
        }
        if (method === 'POST' && reqPath === '/api/chat') {
          contModel = body?.model || '';
          return { ok: true, data: { message: { content: 'текущем модуле без лишней нагрузки.' } } };
        }
        return { ok: false };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(contModel, 'qwen3:4b', 'generatePromptContinuation must downgrade to warm qwen3:4b when freeMb === 0');
    assert.deepEqual(unloaded, [], 'warm qwen3:4b must not be evicted when freeMb === 0');
  }

  // 2) applyLiveFreeVramAndReserve callers must also downgrade to warm qwen3:4b when freeMb === 0
  const sampleB64 = Buffer.from('fake-png-bytes').toString('base64');
  for (const [label, runFn] of [
    ['analyzeUiScreenshotLocally', (m) => analyzeUiScreenshotLocally({ imageBase64: sampleB64, cfgOverride, httpJsonFn: m.fn, hwProbeFn: () => hwZeroFree, enforceVramGuard: true })],
    ['generateLocalCommitSummary', (m) => generateLocalCommitSummary({ diffText: '+ const x = 1;', changedFiles: ['a.mjs'], cfgOverride, httpJsonFn: m.fn, hwProbeFn: () => hwZeroFree, enforceVramGuard: true })],
    ['structureVoiceTranscriptLocally', (m) => structureVoiceTranscriptLocally({ rawTranscript: 'Поправь модуль авторизации в проекте', cfgOverride, httpJsonFn: m.fn, hwProbeFn: () => hwZeroFree, enforceVramGuard: true })],
  ]) {
    const mock = makeMock();
    const res = await runFn(mock);
    assert.equal(res.ok, true, `${label} should succeed`);
    assert.equal(mock.getChatModel(), 'qwen3:4b', `${label} must downgrade to warm qwen3:4b when freeMb === 0`);
    assert.deepEqual(mock.unloaded, [], `${label} must not evict warm qwen3:4b when freeMb === 0`);
  }
});

// ---------------------------------------------------------------------------
// AUD-456: analyzeUiScreenshotLocally, commit, and voice use resolveResidentNumCtx with live VRAM state
// ---------------------------------------------------------------------------

test('AUD-456: analyzeUiScreenshotLocally, generateLocalCommitSummary, and structureVoiceTranscriptLocally compute num_ctx via resolveResidentNumCtx(cfg, hw, postUnloadLoadedModels, tagSource)', async () => {
  const sampleB64 = Buffer.from('fake-png-bytes').toString('base64');

  const makeCaptureMock = ({ psModels = [], tagModels = [] } = {}) => {
    let capturedNumCtx = null;
    const fn = async (method, reqPath, body) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: psModels } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: tagModels } };
      if (reqPath === '/api/generate' && body?.keep_alive === 0) return { ok: true, data: {} };
      if (method === 'POST' && reqPath === '/api/chat') {
        capturedNumCtx = body?.options?.num_ctx ?? null;
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                analysisRu: 'ok',
                defectsRu: [],
                promptPatchRu: 'fix spacing',
                commitMessage: 'fix(ui): spacing',
                summaryRu: 'ок',
                summaryEn: 'ok',
                structuredPrompt: 'Fix spacing in panel',
              }),
            },
          },
        };
      }
      return { ok: false };
    };
    return { fn, getNumCtx: () => capturedNumCtx };
  };

  // Case 1: 4 GB GPU with gpuContextTokens=2048 -> analyzeUiScreenshotLocally must honor 2048 (not force 4096)
  {
    const mock = makeCaptureMock({
      tagModels: [{ name: 'qwen3:1.7b', size: 1500 * 1024 * 1024 }],
    });
    const res = await analyzeUiScreenshotLocally({
      imageBase64: sampleB64,
      cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 4096, gpuContextTokens: 2048, gpuChatModel: 'qwen3:1.7b' },
      hwProbeFn: () => ({ available: true, vramReliable: true, vendor: 'nvidia', totalMb: 4096, freeMb: 3500 }),
      httpJsonFn: mock.fn,
      enforceVramGuard: true,
    });
    assert.equal(res.ok, true);
    assert.equal(mock.getNumCtx(), 2048);
  }

  // Case 2: 16 GB GPU with gpuContextTokens=16384 -> analyzeUiScreenshotLocally must keep resident 16384 (not clamp to 8192)
  {
    const mock = makeCaptureMock({
      psModels: [{ name: 'gemma4:12b', size_vram: 8500 * 1024 * 1024 }],
      tagModels: [{ name: 'gemma4:12b', size: 8500 * 1024 * 1024 }],
    });
    const res = await analyzeUiScreenshotLocally({
      imageBase64: sampleB64,
      cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 16384, gpuContextTokens: 16384, gpuChatModel: 'gemma4:12b' },
      hwProbeFn: () => ({ available: true, vramReliable: true, vendor: 'nvidia', totalMb: 16384, freeMb: 6000 }),
      httpJsonFn: mock.fn,
      enforceVramGuard: true,
    });
    assert.equal(res.ok, true);
    assert.equal(mock.getNumCtx(), 16384);
  }

  // Case 3: External VRAM pressure (freeMb=5000, no loaded models, 16 GB cap, 16384 ctx) ->
  // all three helpers must shrink num_ctx to 4096 via live hw/loadedModels/tagSource (matching generatePromptContinuation)
  const pressuredHw = () => ({ available: true, vramReliable: true, vendor: 'nvidia', totalMb: 16384, freeMb: 5000 });
  const pressuredCfg = { gpuEnabled: true, gpuMaxVramMb: 16384, gpuContextTokens: 16384, gpuChatModel: 'qwen3:4b' };
  const pressuredTags = [{ name: 'qwen3:4b', size: 2800 * 1024 * 1024 }];

  for (const [label, runFn] of [
    ['analyzeUiScreenshotLocally', (m) => analyzeUiScreenshotLocally({ imageBase64: sampleB64, cfgOverride: pressuredCfg, hwProbeFn: pressuredHw, httpJsonFn: m.fn, enforceVramGuard: true })],
    ['generateLocalCommitSummary', (m) => generateLocalCommitSummary({ diffText: '+ const a = 1;', changedFiles: ['a.mjs'], cfgOverride: pressuredCfg, hwProbeFn: pressuredHw, httpJsonFn: m.fn, enforceVramGuard: true })],
    ['structureVoiceTranscriptLocally', (m) => structureVoiceTranscriptLocally({ rawTranscript: 'Поправь модуль авторизации в проекте', cfgOverride: pressuredCfg, hwProbeFn: pressuredHw, httpJsonFn: m.fn, enforceVramGuard: true })],
  ]) {
    const mock = makeCaptureMock({ tagModels: pressuredTags });
    const res = await runFn(mock);
    assert.equal(res.ok, true, `${label} should succeed under VRAM pressure`);
    assert.equal(
      mock.getNumCtx(),
      4096,
      `${label} must pass live hw/loadedModels/tagSource to resolveResidentNumCtx and clamp to 4096 under VRAM pressure`
    );
  }
});

// ---------------------------------------------------------------------------
// AUD-457: generateLocalCommitSummary redacts secrets before 10 KB slicing
// ---------------------------------------------------------------------------

test('AUD-457: generateLocalCommitSummary redacts multi-line PEM private keys and API tokens spanning the 10 KB boundary', async () => {
  const padding = '+ ' + 'x'.repeat(9920) + '\n';
  const secretKeyPrefix = 'MIIEowIBAAKCAQEAtokenSecretBody';
  const secretKeyBody = `${secretKeyPrefix}LineAcrossBoundary1234567890`;
  const pemHeader = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
  const pemFooter = ['-----END', 'RSA PRIVATE KEY-----'].join(' ');
  const pemBlock = [
    `+ ${pemHeader}`,
    `+ ${secretKeyBody}`,
    '+ secondLineOfPrivateKeyBytesThatMustNeverLeak9876543210',
    `+ ${pemFooter}`,
  ].join('\n');

  let capturedDiffMsg = '';
  const pemRes = await generateLocalCommitSummary({
    diffText: padding + pemBlock,
    changedFiles: ['config/keys.pem'],
    lang: 'en',
    cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 16384, gpuChatModel: 'qwen3:4b' },
    httpJsonFn: async (method, reqPath, body) => {
      if (method === 'POST' && reqPath === '/api/chat') {
        capturedDiffMsg = body?.messages?.[1]?.content || '';
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                commitMessage: 'chore(config): update config',
                summaryEn: 'Updated config.',
                summaryRu: 'Обновлён конфиг.',
              }),
            },
          },
        };
      }
      return { ok: false };
    },
  });
  assert.equal(pemRes.ok, true);
  assert.equal(capturedDiffMsg.includes(secretKeyPrefix), false, 'PEM private key body crossing 10 KB must be redacted');
  assert.equal(capturedDiffMsg.includes('BEGIN RSA PRIVATE KEY'), false, 'PEM header crossing 10 KB must be redacted');

  // API token crossing the 10,000-character boundary (so truncation would make it shorter than regex min length)
  const tokenPad = '+ ' + 'y'.repeat(9975) + '\n+ token=';
  const apiToken = ['sk', 'proj', 'BoundarySecretToken1234567890ABCDEF'].join('-');
  let capturedTokenMsg = '';
  const tokRes = await generateLocalCommitSummary({
    diffText: tokenPad + apiToken + '\n',
    changedFiles: ['core/env.mjs'],
    lang: 'en',
    cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 16384, gpuChatModel: 'qwen3:4b' },
    httpJsonFn: async (method, reqPath, body) => {
      if (method === 'POST' && reqPath === '/api/chat') {
        capturedTokenMsg = body?.messages?.[1]?.content || '';
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                commitMessage: 'chore(env): update env',
                summaryEn: 'Updated env.',
                summaryRu: 'Обновлён env.',
              }),
            },
          },
        };
      }
      return { ok: false };
    },
  });
  assert.equal(tokRes.ok, true);
  assert.equal(capturedTokenMsg.includes('sk-proj-'), false, 'API token prefix crossing 10 KB must not leak');
  assert.equal(capturedTokenMsg.includes('Boundary'), false, 'API token payload crossing 10 KB must not leak');
});
