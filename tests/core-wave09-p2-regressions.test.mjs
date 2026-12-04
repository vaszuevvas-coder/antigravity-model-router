import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  auditLocalChatAnswerGrounding,
  consolidateMemoryEpisodesLocally,
  critiqueEditedDiffLocally,
  generateIdleModuleSymbolCard,
  reviewGitDiffHunkLocally,
  runLocalProjectChat,
  scanAddedIdentifiersForRefBugs,
  verifyChatClaimsLocally,
} from '../core/gpu/gpu-critic-chat.mjs';
import { persistDistillCacheNow } from '../core/gpu/gpu-distill.mjs';
import { isLocalChatActive } from '../core/gpu/gpu-shared-state.mjs';

registerSuiteLifecycle(test);

test('AUD-725: scanAddedIdentifiersForRefBugs handles Windows CRLF/CR semicolon-less ESM imports and declarations', () => {
  const oldCrlf = "import { myHelper } from './helper.mjs'\r\n";
  const newCrlf = "import { myHelper } from './helper.mjs'\r\nconst val = myHelper()\r\n";
  const resCrlf = scanAddedIdentifiersForRefBugs(oldCrlf, newCrlf, '.mjs');
  assert.equal(resCrlf.ok, true, `Expected no false ReferenceError on CRLF import, got: ${resCrlf.issues.join('; ')}`);
  assert.deepEqual(resCrlf.issues, []);

  // Multi-line CRLF semicolon-less import
  const oldMulti = "import {\r\n  alphaHelper,\r\n  betaHelper,\r\n} from './helpers.mjs'\r\n";
  const newMulti = `${oldMulti}const combined = alphaHelper() + betaHelper()\r\n`;
  const resMulti = scanAddedIdentifiersForRefBugs(oldMulti, newMulti, '.mjs');
  assert.equal(resMulti.ok, true, `Expected no false ReferenceError on multi-line CRLF import, got: ${resMulti.issues.join('; ')}`);

  // Bare CR semicolon-less import
  const newCr = "import { crHelper } from './cr.mjs'\rconst out = crHelper()\r";
  const resCr = scanAddedIdentifiersForRefBugs("import { crHelper } from './cr.mjs'\r", newCr, '.mjs');
  assert.equal(resCr.ok, true, `Expected no false ReferenceError on CR import, got: ${resCr.issues.join('; ')}`);

  // Semicolon-less declaration with trailing comment/spaces on CRLF must terminate at newline
  // so subsequent comma-expression undeclared identifiers are NOT registered as declared
  const oldDecl = "const firstVal = 1 // trailing comment\r\n";
  const newDecl = "const firstVal = 1 // trailing comment\r\nfirstVal, missingSymbol()\r\n";
  const resDecl = scanAddedIdentifiersForRefBugs(oldDecl, newDecl, '.mjs');
  assert.equal(resDecl.ok, false, 'Undeclared symbol after CRLF declaration with trailing comment must be detected');
  assert.ok(
    resDecl.issues.some((i) => i.includes('missingSymbol')),
    `Expected missingSymbol in issues, got: ${resDecl.issues.join('; ')}`
  );
});

test('AUD-723: critiqueEditedDiffLocally and verifyChatClaimsLocally redact secrets in prompts, outputs, and disk cache', async () => {
  const tmpCacheDir = makeTempDir('amr-wave09-aud723-');
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpCacheDir;

  // Synthetic mock tokens built dynamically to satisfy static secret scanners
  const fakeApiKey = ['sk', 'proj', 'FakeMockSyntheticKey1234567890abcdef'].join('-');
  const fakeBearer = `Bearer ${['FakeMockSyntheticBearer', 'Token9876543210abcdef'].join('')}`;

  try {
    let capturedCriticPrompt = '';
    const res = await critiqueEditedDiffLocally({
      filePath: 'core/sample-auth.mjs',
      oldText: 'export function sendReq() {\n  return 1;\n}\n',
      newText: `export function sendReq() {\n  const apiKey = '${fakeApiKey}';\n  return fetch('https://example.invalid', { headers: { Authorization: apiKey } });\n}\n`,
      useDistillCache: true,
      _bypassCache: false,
      cfgOverride: { gpuEnabled: true, gpuPostEditCritic: true, gpuChatModel: 'qwen3:4b', gpuMaxVramMb: 8192 },
      httpJsonFn: async (method, urlPath, body) => {
        if (urlPath === '/api/chat') {
          capturedCriticPrompt = String(body?.messages?.[0]?.content || '');
          return {
            ok: true,
            data: {
              message: {
                content: `BUG: Hardcoded credential leaked: ${fakeBearer}`,
              },
            },
          };
        }
        return { ok: true, data: {} };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.hasBug, true);
    assert.equal(capturedCriticPrompt.includes(fakeApiKey), false, 'Diff critic prompt must not include raw API key');
    assert.equal(capturedCriticPrompt.includes('[REDACTED_SECRET]'), true, 'Diff critic prompt must redact API key');
    assert.equal(res.issues[0].includes(fakeBearer), false, 'Diff critic issue must not echo raw bearer token');
    assert.equal(res.alert.includes(fakeBearer), false, 'Diff critic alert must not echo raw bearer token');
    assert.equal(res.issues[0].includes('[REDACTED_SECRET]'), true);

    const cacheFile = path.join(tmpCacheDir, 'gpu-distill-cache.json');
    persistDistillCacheNow(cacheFile);
    const persistedRaw = fs.readFileSync(cacheFile, 'utf8');
    assert.equal(persistedRaw.includes(fakeApiKey), false, 'Persisted cache must not contain raw API key');
    assert.equal(persistedRaw.includes(fakeBearer), false, 'Persisted cache must not contain raw bearer token');

    // Direct caller to verifyChatClaimsLocally must also redact both ragContext and answer
    let capturedVerifierPrompt = '';
    const vRes = await verifyChatClaimsLocally({
      ragContext: `const token = '${fakeApiKey}';`,
      answer: `It sends ${fakeBearer} header.`,
      model: 'qwen3:4b',
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b' },
      httpJsonFn: async (_method, urlPath, body) => {
        if (urlPath === '/api/chat') {
          capturedVerifierPrompt = String(body?.messages?.[1]?.content || '');
          return {
            ok: true,
            data: {
              message: {
                content: JSON.stringify({ verified: false, unsupportedClaims: [`Leaked ${fakeBearer}`] }),
              },
            },
          };
        }
        return { ok: true, data: {} };
      },
    });
    assert.equal(vRes.ok, true);
    assert.equal(capturedVerifierPrompt.includes(fakeApiKey), false, 'Verifier prompt must redact secret in ragContext');
    assert.equal(capturedVerifierPrompt.includes(fakeBearer), false, 'Verifier prompt must redact secret in answer');
    assert.equal(vRes.unsupportedClaims[0].includes(fakeBearer), false, 'Verifier output must redact echoed secret');
  } finally {
    if (prevCacheDir === undefined) {
      delete process.env.TUNNEL_CACHE_DIR;
    } else {
      process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    }
  }
});

test('AUD-726: resolveRangesForCited does not borrow line ranges across unrelated directories on basename collision', () => {
  const index = {
    repoFiles: ['core/index.mjs', 'sidecars/index.mjs'],
    repoSymbols: ['bootCore'],
    ragSources: [{ file: 'core/index.mjs', startLine: 1, endLine: 20 }],
    ragContext: '### `core/index.mjs` [L1-L20]\nexport function bootCore() {}',
  };

  // sidecars/index.mjs has no loaded slice: must NOT borrow core/index.mjs [L1-L20]
  const resOtherDir = auditLocalChatAnswerGrounding('See `sidecars/index.mjs:L50` for panel startup.', index);
  assert.deepEqual(
    resOtherDir.unverifiedLineCitations,
    [],
    `sidecars/index.mjs:L50 must not be falsely flagged against core/index.mjs range, got: ${resOtherDir.unverifiedLineCitations.join(', ')}`
  );

  // core/index.mjs IS loaded with [L1-L20]: out-of-range L50 MUST still be flagged
  const resOutOfRange = auditLocalChatAnswerGrounding('See `core/index.mjs:L50` for details.', index);
  assert.equal(resOutOfRange.grounded, false);
  assert.ok(
    resOutOfRange.unverifiedLineCitations.some((c) => c.includes('core/index.mjs:L50')),
    `Expected core/index.mjs:L50 to be flagged, got: ${resOutOfRange.unverifiedLineCitations.join(', ')}`
  );

  // core/index.mjs in-range L10 MUST pass
  const resValid = auditLocalChatAnswerGrounding('See `core/index.mjs:L10` (`bootCore`).', index);
  assert.equal(resValid.grounded, true);
  assert.deepEqual(resValid.unverifiedLineCitations, []);
});

test('AUD-727: auditLocalChatAnswerGrounding rejects inverted line ranges and validates Windows backslash citations', () => {
  const index = {
    repoFiles: ['core/a.mjs'],
    repoSymbols: ['doWork'],
    ragSources: [{ file: 'core/a.mjs', startLine: 1, endLine: 40 }],
    ragContext: '### `core/a.mjs` [L1-L40]\nexport function doWork() {}',
  };

  // Inverted range L500-L10 must fail grounding verification
  const resInverted = auditLocalChatAnswerGrounding('Check `core/a.mjs:L500-L10` for `doWork`.', index);
  assert.equal(resInverted.grounded, false, 'Inverted range L500-L10 must fail grounding');
  assert.ok(
    resInverted.unverifiedLineCitations.includes('core/a.mjs:L500-L10'),
    `Expected core/a.mjs:L500-L10 in unverifiedLineCitations, got: ${resInverted.unverifiedLineCitations.join(', ')}`
  );

  // Windows backslash out-of-range colon citation must be caught
  const resWinColon = auditLocalChatAnswerGrounding('Check core\\a.mjs:L9999 for `doWork`.', index);
  assert.equal(resWinColon.grounded, false, 'Windows backslash citation core\\a.mjs:L9999 must fail grounding');
  assert.ok(
    resWinColon.unverifiedLineCitations.some((c) => c.includes('core\\a.mjs:L9999')),
    `Expected core\\a.mjs:L9999 in unverifiedLineCitations, got: ${resWinColon.unverifiedLineCitations.join(', ')}`
  );

  // Windows backslash out-of-range bracket citation must be caught
  const resWinBracket = auditLocalChatAnswerGrounding('Check `core\\a.mjs` [L9999] for `doWork`.', index);
  assert.equal(resWinBracket.grounded, false, 'Windows backslash bracket citation must fail grounding');
  assert.ok(
    resWinBracket.unverifiedLineCitations.some((c) => c.includes('core\\a.mjs:L9999')),
    `Expected core\\a.mjs:L9999 in unverifiedLineCitations, got: ${resWinBracket.unverifiedLineCitations.join(', ')}`
  );

  // Windows backslash valid in-range citation must pass
  const resWinValid = auditLocalChatAnswerGrounding('Check core\\a.mjs:L10-L20 for `doWork`.', index);
  assert.equal(resWinValid.grounded, true);
  assert.deepEqual(resWinValid.unverifiedLineCitations, []);
});

test('AUD-721 & AUD-729: runLocalProjectChat forwards numCtxUsed to verifyChatClaimsLocally and keeps activeLocalChatCount elevated', async () => {
  let chatNumCtx = 0;
  let verifierNumCtx = 0;
  let verifierSawActiveChat = false;

  const res = await runLocalProjectChat({
    query: 'What does doWork in core/a.mjs do?',
    ragContext: '### `core/a.mjs` [L1-L20]\nexport function doWork() { return 42; }',
    ragSources: [{ file: 'core/a.mjs', startLine: 1, endLine: 20 }],
    repoFiles: ['core/a.mjs'],
    repoSymbols: ['doWork'],
    enableClaimVerifier: true,
    enableThinking: false,
    allowCorrectiveRetry: false,
    cfgOverride: {
      gpuEnabled: true,
      gpuChatModel: 'qwen3:4b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 16384,
    },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (_method, urlPath, body) => {
      if (urlPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (urlPath === '/api/tags') {
        return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 2800 * 1024 * 1024 }] } };
      }
      if (urlPath === '/api/chat') {
        const isVerifier = Boolean(body?.format?.properties?.unsupportedClaims);
        if (isVerifier) {
          verifierNumCtx = Number(body?.options?.num_ctx || 0);
          verifierSawActiveChat = isLocalChatActive();
          return {
            ok: true,
            data: { message: { content: JSON.stringify({ verified: true, unsupportedClaims: [] }) } },
          };
        }
        chatNumCtx = Number(body?.options?.num_ctx || 0);
        return {
          ok: true,
          data: { message: { content: '`doWork` in `core/a.mjs:L2` returns `42`.' } },
        };
      }
      return { ok: true, data: {} };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(chatNumCtx, 4096, 'Non-NVIDIA host must clamp main chat num_ctx to 4096');
  assert.equal(verifierNumCtx, 4096, 'Claim verifier must reuse main chat numCtxUsed (4096) instead of 16384');
  assert.equal(verifierSawActiveChat, true, 'isLocalChatActive() must remain true while verifyChatClaimsLocally executes');
  assert.equal(isLocalChatActive(), false, 'activeLocalChatCount must return to 0 after runLocalProjectChat completes');

  // Direct verifyChatClaimsLocally with hw option should also clamp num_ctx
  let directVerifierNumCtx = 0;
  await verifyChatClaimsLocally({
    answer: 'doWork returns 42',
    ragContext: 'export function doWork() { return 42; }',
    model: 'qwen3:4b',
    hw: { available: false },
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3:4b', gpuMaxVramMb: 16384, gpuContextTokens: 16384 },
    httpJsonFn: async (_method, urlPath, body) => {
      if (urlPath === '/api/chat') {
        directVerifierNumCtx = Number(body?.options?.num_ctx || 0);
        return { ok: true, data: { message: { content: '{"verified":true,"unsupportedClaims":[]}' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(directVerifierNumCtx, 4096, 'Direct verifyChatClaimsLocally with non-NVIDIA hw must clamp num_ctx to 4096');
});

test('AUD-728: live free-VRAM downgrade guard triggers when hw.freeMb === 0 in both foreground chat and background helpers', async () => {
  const zeroFreeHw = () => ({
    available: true,
    vendor: 'nvidia',
    vramReliable: true,
    totalMb: 16384,
    freeMb: 0,
  });
  const tagsModels = [
    { name: 'gemma4:12b', size: 8800 * 1024 * 1024 },
    { name: 'qwen3:4b', size: 2800 * 1024 * 1024 },
  ];
  const psModels = [
    { name: 'qwen3:4b', size_vram: 3000 * 1024 * 1024 },
  ];
  const cfgOverride = {
    gpuEnabled: true,
    gpuChatModel: 'gemma4:12b',
    gpuMaxVramMb: 16384,
    gpuContextTokens: 16384,
  };

  // 1) runLocalProjectChat with freeMb === 0 must downgrade cold gemma4:12b to warm qwen3:4b
  let chatRequestedModel = '';
  const chatRes = await runLocalProjectChat({
    query: 'Summarize core/a.mjs',
    ragContext: '### `core/a.mjs` [L1-L5]\nexport const x = 1;',
    ragSources: [{ file: 'core/a.mjs', startLine: 1, endLine: 5 }],
    repoFiles: ['core/a.mjs'],
    enableThinking: false,
    allowCorrectiveRetry: false,
    cfgOverride,
    hwProbeFn: zeroFreeHw,
    httpJsonFn: async (_method, urlPath, body) => {
      if (urlPath === '/api/ps') return { ok: true, data: { models: psModels } };
      if (urlPath === '/api/tags') return { ok: true, data: { models: tagsModels } };
      if (urlPath === '/api/chat') {
        chatRequestedModel = body?.model || '';
        return { ok: true, data: { message: { content: 'See `core/a.mjs:L1`.' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(chatRes.ok, true);
  assert.equal(chatRequestedModel, 'qwen3:4b', 'runLocalProjectChat must downgrade cold target when hw.freeMb === 0');

  // 2) generateIdleModuleSymbolCard (via applyLiveVramGuardAndEvict) with freeMb === 0 must also downgrade
  let bgRequestedModel = '';
  const bgRes = await generateIdleModuleSymbolCard({
    relPath: 'core/a.mjs',
    codeText: 'export function a() { return 1; }',
    exportedSymbols: ['a'],
    enforceVramGuard: true,
    cfgOverride,
    hwProbeFn: zeroFreeHw,
    httpJsonFn: async (_method, urlPath, body) => {
      if (urlPath === '/api/ps') return { ok: true, data: { models: psModels } };
      if (urlPath === '/api/tags') return { ok: true, data: { models: tagsModels } };
      if (urlPath === '/api/chat') {
        bgRequestedModel = body?.model || '';
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({ purposeRu: 'Тест', purposeEn: 'Test', keyContracts: 'a()' }),
            },
          },
        };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(bgRes.ok, true);
  assert.equal(bgRequestedModel, 'qwen3:4b', 'applyLiveVramGuardAndEvict must downgrade cold target when hw.freeMb === 0');
});

test('AUD-722: background GPU helpers pass probed hw/remainingModels/tagSource into resolveResidentNumCtx', async () => {
  const constrainedNvidiaHw = () => ({
    available: true,
    vendor: 'nvidia',
    vramReliable: true,
    totalMb: 16384,
    freeMb: 2500,
  });
  const tagsModels = [{ name: 'qwen3:4b', size: 2800 * 1024 * 1024 }];
  const psModels = [{ name: 'qwen3:4b', size_vram: 3000 * 1024 * 1024 }];
  const cfgOverride = {
    gpuEnabled: true,
    gpuChatModel: 'qwen3:4b',
    gpuMaxVramMb: 16384,
    gpuContextTokens: 16384,
  };

  // Effective live VRAM: 2500 + 3000 - 512 = 4988 MB (< 9600 MB) => num_ctx MUST be 4096 (not 16384)
  let cardNumCtx = 0;
  const cardRes = await generateIdleModuleSymbolCard({
    relPath: 'core/a.mjs',
    codeText: 'export function a() { return 1; }',
    exportedSymbols: ['a'],
    enforceVramGuard: true,
    cfgOverride,
    hwProbeFn: constrainedNvidiaHw,
    httpJsonFn: async (_method, urlPath, body) => {
      if (urlPath === '/api/ps') return { ok: true, data: { models: psModels } };
      if (urlPath === '/api/tags') return { ok: true, data: { models: tagsModels } };
      if (urlPath === '/api/chat') {
        cardNumCtx = Number(body?.options?.num_ctx || 0);
        return {
          ok: true,
          data: { message: { content: JSON.stringify({ purposeRu: 'Модуль', purposeEn: 'Module', keyContracts: 'a()' }) } },
        };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(cardRes.ok, true);
  assert.equal(cardNumCtx, 4096, 'generateIdleModuleSymbolCard must clamp num_ctx using probed hw/loadedModels');

  let hunkNumCtx = 0;
  const hunkRes = await reviewGitDiffHunkLocally({
    relPath: 'core/a.mjs',
    diffText: '+export function a() { return 1; }',
    enforceVramGuard: true,
    cfgOverride,
    hwProbeFn: constrainedNvidiaHw,
    httpJsonFn: async (_method, urlPath, body) => {
      if (urlPath === '/api/ps') return { ok: true, data: { models: psModels } };
      if (urlPath === '/api/tags') return { ok: true, data: { models: tagsModels } };
      if (urlPath === '/api/chat') {
        hunkNumCtx = Number(body?.options?.num_ctx || 0);
        return { ok: true, data: { message: { content: JSON.stringify({ findings: [] }) } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(hunkRes.ok, true);
  assert.equal(hunkNumCtx, 4096, 'reviewGitDiffHunkLocally must clamp num_ctx using probed hw/loadedModels');

  let sleepNumCtx = 0;
  const sleepRes = await consolidateMemoryEpisodesLocally({
    episodes: [{ title: 'Fix VRAM clamp', summary: 'Pass probed hw into resolveResidentNumCtx', touchedFiles: ['core/a.mjs'] }],
    enforceVramGuard: true,
    cfgOverride,
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (_method, urlPath, body) => {
      if (urlPath === '/api/ps') return { ok: true, data: { models: psModels } };
      if (urlPath === '/api/tags') return { ok: true, data: { models: tagsModels } };
      if (urlPath === '/api/chat') {
        sleepNumCtx = Number(body?.options?.num_ctx || 0);
        return { ok: true, data: { message: { content: JSON.stringify({ instincts: [] }) } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(sleepRes.ok, true);
  assert.equal(sleepNumCtx, 4096, 'consolidateMemoryEpisodesLocally must clamp num_ctx using probed hw/loadedModels');
});
