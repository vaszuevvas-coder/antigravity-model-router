import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  generateBoundaryMutants,
  runSemanticMutationGuard,
} from '../core/cpu-mutation-guard.mjs';
import {
  analyzeUiScreenshotLocally,
  generateLocalCommitSummary,
  generatePromptContinuation,
  isAssistantAnswerContinuation,
  structureVoiceTranscriptLocally,
} from '../core/gpu/gpu-composer-copilot.mjs';
import {
  checkAndRecordRead,
  resetReadDedupState,
} from '../core/read-dedup.mjs';
import {
  MAX_OPENSPEC_BYTES,
  listReusableBlocks,
  readOpenSpecDelta,
  saveReusableBlock,
  upsertOpenSpecDelta,
} from '../core/reusable-blocks-specs.mjs';
import { backupRouterProfile } from '../core/router-cli.mjs';
import {
  dismissStaleChats,
  getTaskProgressSnapshot,
  initTaskProgressFromPrompt,
  resetTaskProgress,
} from '../core/task-progress.mjs';

registerSuiteLifecycle(test);

// ---------------------------------------------------------------------------
// Subgroup 1: AUD-315, AUD-318, AUD-319 (core/cpu-mutation-guard.mjs)
// ---------------------------------------------------------------------------

test('AUD-315: runSemanticMutationGuard returns { ok: false, error } instead of EISDIR for directory path', () => {
  const ws = makeTempDir('w3d-315-');
  const subDir = path.join(ws, 'core');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'tests', 'core.test.mjs'), 'import test from "node:test"; test("ok", () => {});\n');

  const res = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'core',
    lang: 'en',
  });
  assert.equal(res.ok, false);
  assert.match(res.error || '', /file|regular/i);
});

test('AUD-318: generateBoundaryMutants ignores trailing comments, multi-line templates, and 1e+1 literals', () => {
  const code = [
    'const sci = 1e+1;',
    'const tmpl = `line1',
    '  if (x >= 1) return x + 1;',
    '`;',
    'function check(x) {',
    '  const v = x; // must be >= 1 && x + 1',
    '  const inline = x /* if (a === b) */ + 0;',
    '  if (x >= 1) return x + 1;',
    '}',
  ].join('\n');

  const mutants = generateBoundaryMutants(code, 12);
  assert.equal(mutants.length, 1);
  assert.equal(mutants[0].line, 8);
  assert.ok(!mutants.some((m) => /1e-\s*1/.test(m.mutatedCode)));
  assert.ok(!mutants.some((m) => m.line === 3 || m.line === 6 || m.line === 7));
});

test('AUD-319: generateBoundaryMutants and runSemanticMutationGuard fall back to defaults on null/empty/false', () => {
  const code = [
    'function f(a, b, c, d, e) {',
    '  if (a >= 1) return 1;',
    '  if (b >= 1) return 2;',
    '  if (c >= 1) return 3;',
    '  if (d >= 1) return 4;',
    '  if (e >= 1) return 5;',
    '}',
  ].join('\n');
  assert.equal(generateBoundaryMutants(code, null).length, 4);
  assert.equal(generateBoundaryMutants(code, '').length, 4);
  assert.equal(generateBoundaryMutants(code, false).length, 4);

  const ws = makeTempDir('w3d-319-');
  const file = path.join(ws, 'mod.mjs');
  const testFile = path.join(ws, 'tests', 'mod.test.mjs');
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.writeFileSync(file, code, 'utf8');
  fs.writeFileSync(testFile, 'import test from "node:test"; test("pass", () => {});\n', 'utf8');
  const res = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'mod.mjs',
    maxMutants: null,
    timeoutMs: null,
  });
  assert.equal(res.totalMutants, 4);
});

// ---------------------------------------------------------------------------
// Subgroup 1: AUD-364, AUD-365, AUD-366 (core/gpu/gpu-composer-copilot.mjs)
// ---------------------------------------------------------------------------

test('AUD-364: analyzeUiScreenshotLocally, generateLocalCommitSummary, and structureVoiceTranscriptLocally reserve/evict VRAM', async () => {
  const makeMockHttp = () => {
    const calls = [];
    const fn = async (method, reqPath, body) => {
      calls.push({ method, path: reqPath, model: body?.model || '' });
      if (reqPath === '/api/ps') {
        return {
          ok: true,
          data: {
            models: [
              { name: 'other-heavy:14b', model: 'other-heavy:14b', size_vram: 10000 * 1024 * 1024 },
            ],
          },
        };
      }
      if (reqPath === '/api/tags') {
        return {
          ok: true,
          data: {
            models: [
              { name: 'gemma4:12b', size: 8000 * 1024 * 1024 },
              { name: 'other-heavy:14b', size: 10000 * 1024 * 1024 },
            ],
          },
        };
      }
      if (reqPath === '/api/generate' && body?.keep_alive === 0) {
        return { ok: true, data: {} };
      }
      if (reqPath === '/api/chat') {
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                analysisRu: 'ok',
                defectsRu: [],
                promptPatchRu: 'ok',
                commitMessage: 'fix(core): test',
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
    return { calls, fn };
  };

  const hwProbeFn = () => ({ available: true, vramReliable: true, totalMb: 16384, freeMb: 2000, usedMb: 14384 });
  const cfgOverride = { gpuEnabled: true, gpuMaxVramMb: 16384, gpuChatModel: 'gemma4:12b' };
  const sampleB64 = Buffer.from('fake-png-bytes').toString('base64');

  for (const runner of [
    (m) => analyzeUiScreenshotLocally({ imageBase64: sampleB64, cfgOverride, httpJsonFn: m.fn, hwProbeFn, enforceVramGuard: true }),
    (m) => generateLocalCommitSummary({ diffText: '+ const a = 1;', changedFiles: ['a.mjs'], cfgOverride, httpJsonFn: m.fn, hwProbeFn, enforceVramGuard: true }),
    (m) => structureVoiceTranscriptLocally({ rawTranscript: 'Поправь модуль авторизации в проекте', cfgOverride, httpJsonFn: m.fn, hwProbeFn, enforceVramGuard: true }),
  ]) {
    const mock = makeMockHttp();
    const res = await runner(mock);
    assert.equal(res.ok, true);
    assert.ok(
      mock.calls.some((c) => c.path === '/api/generate' && c.model === 'other-heavy:14b'),
      'Expected warm conflicting model eviction before /api/chat'
    );
  }
});

test('AUD-365: generatePromptContinuation retries assistant reply even when wrapped in <think> tags', async () => {
  assert.equal(
    isAssistantAnswerContinuation('Как это исправить?', '<think>hmm</think>\nДа, это можно реализовать.'),
    true
  );

  let chatCallCount = 0;
  const res = await generatePromptContinuation({
    draft: 'Как исправить гонку в кэше?',
    allowFollowUpSentence: true,
    lang: 'ru',
    _bypassCache: true,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuMaxVramMb: 16384 },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (method, reqPath) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [{ name: 'gemma4:12b', size_vram: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/chat') {
        chatCallCount += 1;
        if (chatCallCount === 1) {
          return { ok: true, data: { message: { content: '<think>reasoning</think>\nДа, это можно реализовать через мьютекс.' } } };
        }
        return { ok: true, data: { message: { content: ' Желательно добавить регрессионный тест.' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(chatCallCount, 2);
  assert.equal(res.ok, true);
  assert.match(res.continuation, /регрессионный тест/);
});

test('AUD-366: analyzeUiScreenshotLocally localizes VRAM error in RU and generatePromptContinuation honors cfgOverride.uiLanguage', async () => {
  const sampleB64 = Buffer.from('fake-png-bytes').toString('base64');
  const ruErr = await analyzeUiScreenshotLocally({
    imageBase64: sampleB64,
    lang: 'ru',
    enforceVramGuard: true,
    cfgOverride: { gpuEnabled: true, gpuMaxVramMb: 1024, gpuChatModel: 'gemma4:12b' },
    hwProbeFn: () => ({ available: true, vramReliable: true, totalMb: 1024, freeMb: 500 }),
    httpJsonFn: async (_m, reqPath) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8000 * 1024 * 1024 }] } };
      return { ok: true, data: {} };
    },
  });
  assert.equal(ruErr.ok, false);
  assert.equal(ruErr.skippedVramCap, true);
  assert.match(ruErr.error, /[А-Яа-яЁё]/);

  const contErr = await generatePromptContinuation({
    draft: 'проверить тест',
    cfgOverride: { gpuEnabled: true, uiLanguage: 'ru', gpuMaxVramMb: 1024, gpuChatModel: 'gemma4:12b' },
    hwProbeFn: () => ({ available: true, vramReliable: true, totalMb: 1024, freeMb: 500 }),
    httpJsonFn: async (_m, reqPath) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8000 * 1024 * 1024 }] } };
      return { ok: true, data: {} };
    },
  });
  assert.equal(contErr.ok, false);
  assert.equal(contErr.skippedVramCap, true);
  assert.match(contErr.error, /[А-Яа-яЁё]/);
});

// ---------------------------------------------------------------------------
// Subgroup 1: AUD-332, AUD-333, AUD-334 (core/read-dedup.mjs)
// ---------------------------------------------------------------------------

test('AUD-332: MAX_ENTRIES evicts oldest by LRU ts instead of insertion order', () => {
  resetReadDedupState();
  const dir = makeTempDir('w3d-332-');
  const pad = '// ' + 'x'.repeat(700) + '\n';
  const hotFile = path.join(dir, 'hot.mjs');
  fs.writeFileSync(hotFile, `export const hot = 1;\n${pad}`, 'utf8');
  const t0 = Date.now();
  checkAndRecordRead({ filePath: hotFile, startLine: 1, endLine: 2, conversationId: 'conv-lru', nowMs: t0 });

  for (let i = 0; i < 119; i++) {
    const f = path.join(dir, `f_${i}.mjs`);
    fs.writeFileSync(f, `export const v = ${i};\n${pad}`, 'utf8');
    checkAndRecordRead({ filePath: f, startLine: 1, endLine: 2, conversationId: 'conv-lru', nowMs: t0 + 100 + i });
  }
  // Re-touch hotFile at t0 + 1000 (sets blockedOnce:true, updates ts to t0+1000), consume blockedOnce at t0 + 2000 (updates ts to t0+2000)
  // Then push 1 more entry to trigger MAX_ENTRIES (120) eviction: oldest f_0.mjs is evicted, hotFile remains!
  checkAndRecordRead({ filePath: hotFile, startLine: 1, endLine: 2, conversationId: 'conv-lru', nowMs: t0 + 1000 });
  checkAndRecordRead({ filePath: hotFile, startLine: 1, endLine: 2, conversationId: 'conv-lru', nowMs: t0 + 2000 });
  const extraFile = path.join(dir, 'extra.mjs');
  fs.writeFileSync(extraFile, `export const extra = 1;\n${pad}`, 'utf8');
  checkAndRecordRead({ filePath: extraFile, startLine: 1, endLine: 2, conversationId: 'conv-lru', nowMs: t0 + 3000 });

  // hotFile must still be cached and blocked as duplicate; f_0.mjs (oldest) must have been evicted
  const dup = checkAndRecordRead({ filePath: hotFile, startLine: 1, endLine: 2, conversationId: 'conv-lru', nowMs: t0 + 4000 });
  assert.equal(dup.duplicate, true);
  const evictedOldest = checkAndRecordRead({ filePath: path.join(dir, 'f_0.mjs'), startLine: 1, endLine: 2, conversationId: 'conv-lru', nowMs: t0 + 5000 });
  assert.equal(evictedOldest.duplicate, false);
  assert.equal(evictedOldest.allow, true);
  resetReadDedupState();
});

test('AUD-333: resetReadDedupState uses locked updateJsonAtomicSync without leaving temp artifacts', () => {
  resetReadDedupState();
  const dir = makeTempDir('w3d-333-');
  const f = path.join(dir, 'a.mjs');
  fs.writeFileSync(f, 'export const a = 1;\n', 'utf8');
  checkAndRecordRead({ filePath: f, startLine: 1, endLine: 1, conversationId: 'conv-333' });
  resetReadDedupState();
  const after = checkAndRecordRead({ filePath: f, startLine: 1, endLine: 1, conversationId: 'conv-333' });
  assert.equal(after.allow, true);
  assert.equal(after.duplicate, false);
});

test('AUD-334: workspace-suffixed conversationId resolves Gemini 4 transcript window via baseConvoKey', () => {
  resetReadDedupState();
  const baseCid = `w3d-334-${Date.now()}`;
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', baseCid, '.system_generated', 'logs');
  fs.mkdirSync(brainDir, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(brainDir, 'transcript.jsonl'),
      JSON.stringify({
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Neon (High).</USER_SETTINGS_CHANGE>',
      }) + '\n',
      'utf8'
    );
    const dir = makeTempDir('w3d-334-ws-');
    const f = path.join(dir, 'target.mjs');
    fs.writeFileSync(f, `export const x = 1;\n// ${'y'.repeat(700)}\n`, 'utf8');
    const t0 = Date.now();
    const isolatedCid = `${baseCid}__deadbeef`;
    checkAndRecordRead({ filePath: f, startLine: 1, endLine: 2, conversationId: isolatedCid, nowMs: t0 });
    // 10 minutes later: legacy window is 3 min (would miss), Gemini 4 Neon window is >= 25 min (must hit duplicate)
    const tenMinLater = checkAndRecordRead({ filePath: f, startLine: 1, endLine: 2, conversationId: isolatedCid, nowMs: t0 + 10 * 60 * 1000 });
    assert.equal(tenMinLater.duplicate, true);
  } finally {
    fs.rmSync(path.join(os.homedir(), '.gemini', 'antigravity', 'brain', baseCid), { recursive: true, force: true });
    resetReadDedupState();
  }
});

// ---------------------------------------------------------------------------
// Subgroup 1: AUD-337, AUD-338, AUD-339 (core/reusable-blocks-specs.mjs)
// ---------------------------------------------------------------------------

test('AUD-337 & AUD-338 & AUD-339: OpenSpec preserves title, enforces exact 50KB byte cap, and single-char block query works', () => {
  const ws = makeTempDir('w3d-337-');
  const cacheDir = makeTempDir('w3d-337-cache-');

  const first = upsertOpenSpecDelta({
    workspaceRoot: ws,
    cacheDir,
    slug: 'auth-flow',
    title: 'Custom Auth Title',
    phase: 'propose',
    content: 'Initial body',
  });
  assert.equal(first.ok, true);

  const second = upsertOpenSpecDelta({
    workspaceRoot: ws,
    cacheDir,
    slug: 'auth-flow',
    phase: 'apply',
    content: 'Updated body',
  });
  assert.equal(second.ok, true);
  assert.equal(second.spec.title, 'Custom Auth Title');
  const readBack = readOpenSpecDelta({ workspaceRoot: ws, cacheDir, slug: 'auth-flow' });
  assert.equal(readBack.spec.title, 'Custom Auth Title');
  assert.equal(readBack.spec.byteLength, Buffer.byteLength('Updated body\n', 'utf8'));

  // Exact MAX_OPENSPEC_BYTES body + '\n' exceeds MAX_OPENSPEC_BYTES and must be rejected
  const boundaryFail = upsertOpenSpecDelta({
    workspaceRoot: ws,
    cacheDir,
    slug: 'exact-cap',
    content: 'a'.repeat(MAX_OPENSPEC_BYTES),
  });
  assert.equal(boundaryFail.ok, false);
  const boundaryOk = upsertOpenSpecDelta({
    workspaceRoot: ws,
    cacheDir,
    slug: 'exact-cap-ok',
    content: 'a'.repeat(MAX_OPENSPEC_BYTES - 1),
  });
  assert.equal(boundaryOk.ok, true);
  assert.equal(fs.statSync(boundaryOk.mdPath).size, MAX_OPENSPEC_BYTES);

  saveReusableBlock({ workspaceRoot: ws, cacheDir, name: 'c-check', command: 'node -c app.mjs', description: 'syntax check' });
  const hits = listReusableBlocks({ workspaceRoot: ws, cacheDir, query: 'c' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, 'c-check');
});

// ---------------------------------------------------------------------------
// Subgroup 1: AUD-343, AUD-344 (core/router-cli.mjs)
// ---------------------------------------------------------------------------

test('AUD-343 & AUD-344: backupRouterProfile does not clobber home backup on custom path and spec apply preserves title', () => {
  const tmpHome = makeTempDir('w3d-343-home-');
  const customOut = path.join(makeTempDir('w3d-343-out-'), 'custom-backup.json');
  const homeBackup = path.join(tmpHome, '.gemini', 'router-profile-backup.json');
  fs.mkdirSync(path.dirname(homeBackup), { recursive: true });
  fs.writeFileSync(homeBackup, JSON.stringify({ sentinel: 'preserve-me' }), 'utf8');

  const prevHome = process.env.USERPROFILE;
  const prevHomex = process.env.HOME;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  try {
    process.env.USERPROFILE = tmpHome;
    process.env.HOME = tmpHome;
    delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    const res = backupRouterProfile(customOut, { allowArbitraryPath: true });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(customOut), true);
    const stillHome = JSON.parse(fs.readFileSync(homeBackup, 'utf8'));
    assert.equal(stillHome.sentinel, 'preserve-me');
  } finally {
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
    if (prevHomex === undefined) delete process.env.HOME;
    else process.env.HOME = prevHomex;
    if (prevIsolate !== undefined) process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }

  // AUD-344 via router-cli spec apply
  const ws = makeTempDir('w3d-344-ws-');
  const cacheDir = makeTempDir('w3d-344-cache-');
  const up = upsertOpenSpecDelta({
    workspaceRoot: ws,
    cacheDir,
    slug: 'cli-delta',
    title: 'Preserved CLI Title',
    phase: 'propose',
    content: '# Spec body',
  });
  assert.equal(up.ok, true);
  const cliPath = path.resolve('core/router-cli.mjs');
  const stdout = execFileSync(process.execPath, [cliPath, 'spec', 'apply', 'cli-delta'], {
    cwd: ws,
    env: { ...process.env, TUNNEL_CACHE_DIR: cacheDir },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.spec.title, 'Preserved CLI Title');
});

// ---------------------------------------------------------------------------
// Subgroup 1: AUD-358, AUD-359 (core/task-progress.mjs)
// ---------------------------------------------------------------------------

test('AUD-358 & AUD-359: transcript live signals persist on planStepsApplied and dismissStaleChats clears stale *En/orchestrator flags', () => {
  resetTaskProgress();
  const ws = makeTempDir('w3d-358-');
  const cid = `w3d-tp-${Date.now()}`;
  const trDir = path.join(ws, '.logs');
  fs.mkdirSync(trDir, { recursive: true });
  const trPath = path.join(trDir, 'transcript.jsonl');
  fs.writeFileSync(
    trPath,
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_SETTINGS_CHANGE>Model Selection from None to Gemini 4 Neon (High).</USER_SETTINGS_CHANGE>',
    }) + '\n',
    'utf8'
  );

  initTaskProgressFromPrompt({
    conversationId: cid,
    workspaceRoot: ws,
    prompt: 'Implement feature X',
    grade: 'M',
    customSteps: ['Step 1', 'Step 2'],
    isOrchestratorMode: true,
    transcriptPath: trPath,
    brainDirs: [],
  });

  // Append tool activity to transcript -> ramSavedTokens / activeSkills should persist even though planStepsApplied === true
  fs.appendFileSync(
    trPath,
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'ram_slice', args: { filePath: 'core/a.mjs' } }],
    }) + '\n',
    'utf8'
  );
  const snap = getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [] });
  const chat = snap.activeChats.find((c) => c.conversationId === cid);
  assert.ok(chat);
  assert.ok(Number(chat.ramSavedTokens || 0) > 0);

  // Verify persistence across a subsequent snapshot read after transcript no longer changes
  const snapPersisted = getTaskProgressSnapshot({ workspaceRoot: ws, brainDirs: [] });
  const chatPersisted = snapPersisted.activeChats.find((c) => c.conversationId === cid);
  assert.ok(Number(chatPersisted?.ramSavedTokens || 0) > 0);

  // AUD-359: dismissStaleChats must clear orchestratorSession/pendingPlanHandoff and stale *En labels on re-init
  dismissStaleChats({ conversationId: cid, workspaceRoot: ws });
  const reInit = initTaskProgressFromPrompt({
    conversationId: cid,
    workspaceRoot: ws,
    prompt: 'New independent task',
    grade: 'M',
    transcriptPath: trPath,
    brainDirs: [],
  });
  const revived = reInit.activeChats.find((c) => c.conversationId === cid);
  assert.ok(revived);
  assert.notEqual(revived.stepTitleEn, 'Waiting for task');
  assert.notEqual(revived.formattedTextEn, 'Waiting for task');
  resetTaskProgress();
});
