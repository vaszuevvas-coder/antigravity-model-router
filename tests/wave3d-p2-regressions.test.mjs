import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeTempDir as _makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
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
import {
  distillLocalFile,
  distillText,
} from '../core/gpu/gpu-distill.mjs';
import {
  extractFileShortcutMarkers,
  parseShortcutCommentBody,
} from '../core/shortcut-debt-ledger.mjs';
import {
  crystallizeSkill,
  findMatchingExistingSkill,
} from '../core/skill-crystallizer.mjs';
import { loadPluginChangelog } from '../core/changelog-parser.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { searchWorkspaceSemantic } from '../core/ram/ram-search.mjs';
import { sliceFile } from '../core/ram/ram-slicer.mjs';
import {
  consumeTaskExecutionHint,
  getEditedFilesForConversation,
  getTaskCrystallizationSignals,
  recordTaskStep,
  resetExecutionTracker,
  updateTaskBlackboard,
} from '../core/execution-tracker.mjs';
import { applyHealthDoctorFix } from '../core/health-doctor.mjs';
import {
  buildGroundedChatPackImpl,
  getContextPackImpl,
} from '../core/ram/ram-context-packs.mjs';
import {
  generateIdleModuleSymbolCard,
  reviewGitDiffHunkLocally,
  runLocalProjectChat,
  verifyChatClaimsLocally,
} from '../core/gpu/gpu-critic-chat.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

function makeTempDir(prefix) {
  const dir = _makeTempDir(prefix);
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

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
  fs.writeFileSync(f, `export const a = 1; // ${'z'.repeat(620)}\n`, 'utf8');
  const first = checkAndRecordRead({ filePath: f, startLine: 1, endLine: 1, conversationId: 'conv-333', stepIdx: 1 });
  assert.equal(first.allow, true);
  assert.equal(first.duplicate, false);
  const second = checkAndRecordRead({ filePath: f, startLine: 1, endLine: 1, conversationId: 'conv-333', stepIdx: 2 });
  assert.equal(second.duplicate, true, 'File >=600B must hit read-dedup before resetReadDedupState()');
  resetReadDedupState();
  const after = checkAndRecordRead({ filePath: f, startLine: 1, endLine: 1, conversationId: 'conv-333', stepIdx: 3 });
  assert.equal(after.allow, true);
  assert.equal(after.duplicate, false);
  const cacheEntries = fs.readdirSync(process.env.TUNNEL_CACHE_DIR || '');
  assert.equal(
    cacheEntries.some((n) => n.startsWith('read-dedup-state.json') && (n.endsWith('.tmp') || n.endsWith('.lock'))),
    false,
    `No leftover .tmp/.lock artifacts expected in cache dir: ${JSON.stringify(cacheEntries)}`
  );
});

test('AUD-334: workspace-suffixed conversationId resolves Gemini 4 transcript window via baseConvoKey', () => {
  resetReadDedupState();
  const baseCid = `w3d-334-${Date.now()}`;
  const fakeHome = makeTempDir('w3d-334-home-');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  const brainDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', baseCid, '.system_generated', 'logs');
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
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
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
    userPrompt: 'Implement feature X',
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
  const rawAfterDismiss = JSON.parse(fs.readFileSync(path.join(process.env.TUNNEL_CACHE_DIR || '', 'task-progress.json'), 'utf8'));
  const dismissedEntry = Object.values(rawAfterDismiss.chats || {}).find((c) => c?.conversationId === cid);
  assert.ok(dismissedEntry, 'Dismissed chat entry must exist in task-progress.json');
  assert.equal(dismissedEntry.orchestratorSession, false);
  assert.equal(dismissedEntry.pendingPlanHandoff, false);
  const reInit = initTaskProgressFromPrompt({
    conversationId: cid,
    workspaceRoot: ws,
    userPrompt: 'New independent task',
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

// ---------------------------------------------------------------------------
// Subgroup 2: AUD-438, AUD-439, AUD-441 (core/gpu/gpu-distill.mjs)
// ---------------------------------------------------------------------------

test('AUD-438: distillLocalFile preserves multi-byte UTF-8 characters split across 256KB chunk boundaries', async () => {
  const ws = makeTempDir('w3d-438-');
  const bigFile = path.join(ws, 'cyrillic-big.log');
  // Put multi-byte Cyrillic boundary right across 256 * 1024 byte mark and pad past 2 MB
  const chunk = 256 * 1024;
  const line1 = 'a'.repeat(chunk - 1) + 'БВГ\n';
  const line2 = 'MARKER_AFTER_BOUNDARY\n';
  const filler = 'z'.repeat(2 * 1024 * 1024);
  fs.writeFileSync(bigFile, line1 + line2 + filler, 'utf8');

  let capturedPrompt = '';
  const res = await distillLocalFile({
    filePath: bigFile,
    workspaceRoot: ws,
    startLine: 1,
    endLine: 2,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuMaxVramMb: 16384 },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (_m, reqPath, body) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [{ name: 'gemma4:12b', size_vram: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/chat') {
        capturedPrompt = String(body?.messages?.[1]?.content || '');
        return { ok: true, data: { message: { content: 'clean utf8 slice' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(res.ok, true);
  assert.ok(!capturedPrompt.includes('\uFFFD'), 'Split multi-byte UTF-8 char must not produce U+FFFD');
  assert.match(capturedPrompt, /БВГ/);
  assert.match(capturedPrompt, /MARKER_AFTER_BOUNDARY/);
});

test('AUD-439 & AUD-441: distillText handles NaN maxOutputTokens, preserves tail end, and separates dedupKey flags', async () => {
  const bigLines = [];
  for (let i = 0; i < 400; i++) {
    bigLines.push(`line ${i} error something happened with details_${i}`);
  }
  bigLines.push('FINAL_EXIT_CODE_1_ROOT_TAIL');
  const bigLog = bigLines.join('\n');

  let capturedUserMsg = '';
  const res = await distillText({
    text: bigLog,
    maxOutputTokens: Number.NaN,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuMaxVramMb: 16384, gpuContextTokens: 4096 },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (_m, reqPath, body) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [{ name: 'gemma4:12b', size_vram: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/chat') {
        capturedUserMsg = String(body?.messages?.[1]?.content || '');
        return { ok: true, data: { message: { content: 'distilled ok' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(res.ok, true);
  assert.match(capturedUserMsg, /FINAL_EXIT_CODE_1_ROOT_TAIL/);

  // Verify AUD-441 in-flight dedup key separation via distillText source contract + concurrent behavior check
  const src = fs.readFileSync(path.resolve('core/gpu/gpu-distill.mjs'), 'utf8');
  assert.match(src, /dedupKey[\s\S]*safeMinFreeVramMb[\s\S]*Boolean\(strictTimeout\)[\s\S]*Boolean\(skipThermalGuard\)/);
});

// ---------------------------------------------------------------------------
// Subgroup 2: AUD-428, AUD-429 (core/shortcut-debt-ledger.mjs)
// ---------------------------------------------------------------------------

test('AUD-428 & AUD-429: shortcut debt ledger keeps opt*/meta*/key-value deferrals and mixed-case markers', () => {
  for (const body of [
    'optimistic lock without retry',
    'metadata kept in memory',
    'alternative parser omitted',
    'key-value store unindexed',
  ]) {
    const parsed = parseShortcutCommentBody(body);
    assert.equal(parsed.isNonDeferralNote, false, `Expected deferral note for: ${body}`);
  }
  assert.equal(parseShortcutCommentBody('Ctrl+K opens search').isNonDeferralNote, true);
  assert.equal(parseShortcutCommentBody('opt+Enter submits').isNonDeferralNote, true);

  const markers = extractFileShortcutMarkers(
    'core/demo.mjs',
    [
      '// Shortcut: cap 100, replace with Map',
      '// Ponytail: temp hack without trigger',
      '// shortcut : spaces before colon, upgrade later',
    ].join('\n')
  );
  assert.equal(markers.length, 3);
});

// ---------------------------------------------------------------------------
// Subgroup 2: AUD-433, AUD-434 (core/skill-crystallizer.mjs)
// ---------------------------------------------------------------------------

test('AUD-433 & AUD-434: findMatchingExistingSkill forwards workspaceRoot and BOM/JSON-escaped descriptions roundtrip', () => {
  const ws = makeTempDir('w3d-433-ws-');
  const wsSkillDir = path.join(ws, '.gemini', 'skills', 'ws-local-skill');
  fs.mkdirSync(wsSkillDir, { recursive: true });
  const descWithQuotes = 'Handles "auth": tokens\\paths cleanly';
  // BOM + JSON-escaped description
  const bomSkillMd =
    '\uFEFF---\n' +
    'name: ws-local-skill\n' +
    `description: ${JSON.stringify(descWithQuotes)}\n` +
    '---\n\n' +
    '## 1. Triggers\n- auth token\n\n' +
    '## 2. Invariants\n- validate exp\n';
  fs.writeFileSync(path.join(wsSkillDir, 'SKILL.md'), bomSkillMd, 'utf8');

  const match = findMatchingExistingSkill('ws-local-skill', ['auth token'], '', { workspaceRoot: ws });
  assert.ok(match, 'Workspace skill under .gemini/skills must be matched via options.workspaceRoot');
  assert.equal(match.skill.description, descWithQuotes);

  // Merge via crystallizeSkill and verify no backslash compounding
  const customRoot = makeTempDir('w3d-434-skills-');
  const first = crystallizeSkill({
    slug: 'quoted-skill',
    description: descWithQuotes,
    triggers: ['quoted'],
    invariants: ['inv1'],
    targetDir: customRoot,
  });
  assert.equal(first.ok, true);
  // Prepend BOM to verify parseSkillSections/parseFrontmatter strips BOM on merge
  fs.writeFileSync(first.skillPath, '\uFEFF' + fs.readFileSync(first.skillPath, 'utf8'), 'utf8');
  const merged = crystallizeSkill({
    slug: 'quoted-skill',
    description: descWithQuotes,
    triggers: ['quoted'],
    invariants: ['inv2'],
    targetDir: customRoot,
  });
  assert.equal(merged.ok, true);
  const reRead = findMatchingExistingSkill('quoted-skill', [], customRoot);
  assert.equal(reRead.skill.description, descWithQuotes);
});

// ---------------------------------------------------------------------------
// Subgroup 2: AUD-425 (core/changelog-parser.mjs)
// ---------------------------------------------------------------------------

test('AUD-425: loadPluginChangelog does not mark all versions isCurrent when currentVersion is non-SemVer', () => {
  const ws = makeTempDir('w3d-425-');
  fs.writeFileSync(
    path.join(ws, 'CHANGELOG.md'),
    [
      '# Changelog',
      '',
      '## [4.10.0] — 2026-11-28',
      '### Added',
      '- Feature A',
      '',
      '## [4.9.0] — 2026-11-20',
      '### Fixed',
      '- Bug B',
    ].join('\n'),
    'utf8'
  );
  const res = loadPluginChangelog({
    pluginRoot: ws,
    currentVersion: 'dev',
    lang: 'en',
    remoteRelease: { latestVersion: '4.11.0', releaseNotes: '- Remote' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.versions.some((v) => v.isCurrent), false);
});

// ---------------------------------------------------------------------------
// Subgroup 2: AUD-448 & AUD-449 (core/ram/ram-search.mjs & core/ram/ram-slicer.mjs)
// ---------------------------------------------------------------------------

test('AUD-448 & AUD-449: searchWorkspaceSemantic caps lexical fallback at maxResults and sliceFile handles 0/negative/NaN endLine', async () => {
  const ws = makeTempDir('w3d-448-');
  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(path.join(ws, `mod_${i}.mjs`), `export function needleMatch${i}() { return ${i}; }\n`, 'utf8');
  }
  const bigLines = Array.from({ length: 200 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n') + '\n';
  fs.writeFileSync(path.join(ws, 'big200.mjs'), bigLines, 'utf8');

  const offlineStatePath = path.join(ws, 'offline-gpu-state.json');
  fs.writeFileSync(
    offlineStatePath,
    JSON.stringify({
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuAutoStart: false,
      gpuEndpoint: 'http://127.0.0.1:1',
      gpuEmbedModel: 'qwen3-embedding:4b',
    }),
    'utf8'
  );
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = offlineStatePath;
  const engine = new RamMemoryEngine({ maxMb: 32, idleTtlMs: 60_000 });
  try {
    engine.warmWorkspace(ws);
    // Force lexical fallback (unreachable Ollama endpoint exercises lines 769-799 deterministically)
    const semRes = await searchWorkspaceSemantic(engine, ws, 'needleMatch', { maxResults: 3, contextLines: 0 });
    assert.equal(semRes.mode, 'lexical_fallback');
    assert.ok(semRes.results.length <= 3, `Expected <= 3 results, got ${semRes.results.length}`);

    // AUD-449: NaN/invalid endLine caps at 120 lines, 0/negative clamps to safeStart (1 line), not 200 lines
    const nanSlice = sliceFile(engine, ws, 'big200.mjs', { startLine: 1, endLine: 'abc', foldBoilerplateHead: false });
    assert.equal(nanSlice.ok, true);
    assert.match(nanSlice.formatted, /Lines 1-120\//);
    assert.ok(!nanSlice.formatted.includes('line_200'));

    const zeroSlice = sliceFile(engine, ws, 'big200.mjs', { startLine: 1, endLine: 0, foldBoilerplateHead: false });
    assert.equal(zeroSlice.ok, true);
    assert.match(zeroSlice.formatted, /Lines 1-1\//);
    assert.ok(!zeroSlice.formatted.includes('line_200'));

    const negSlice = sliceFile(engine, ws, 'big200.mjs', { startLine: 5, endLine: -10, foldBoilerplateHead: false });
    assert.equal(negSlice.ok, true);
    assert.match(negSlice.formatted, /Lines 5-5\//);
  } finally {
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    engine.evict('all');
  }
});

// ---------------------------------------------------------------------------
// Subgroup 3: AUD-530, AUD-531, AUD-532, AUD-533 (core/ag-cli.mjs)
// ---------------------------------------------------------------------------

test('AUD-530 & AUD-532: ag-cli blast/verify resolve relative target against [dir] and patch fails non-zero on broken import contracts', () => {
  const ws = makeTempDir('w3d-530-');
  const otherCwd = makeTempDir('w3d-530-cwd-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'tmp-repo', type: 'module' }), 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'provider.mjs'), 'export function foo() { return 1; }\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'consumer.mjs'), "import { foo } from './provider.mjs';\nexport const x = foo();\n", 'utf8');

  const cliPath = path.resolve('core/ag-cli.mjs');
  const blastOut = execFileSync(process.execPath, [cliPath, 'blast', 'src/provider.mjs', ws], {
    cwd: otherCwd,
    encoding: 'utf8',
  });
  assert.match(blastOut, /src\/consumer\.mjs/);

  const verifyOut = execFileSync(process.execPath, [cliPath, 'verify', 'src/provider.mjs', ws], {
    cwd: otherCwd,
    encoding: 'utf8',
  });
  assert.match(verifyOut, /Import Contracts: ✅ OK/);

  // Patch breaking foo -> bar export from outside repo cwd must exit non-zero and NOT mark clean
  const patchFile = path.join(otherCwd, 'break.patch');
  fs.writeFileSync(patchFile, '<<<<<<< SEARCH\nexport function foo() { return 1; }\n=======\nexport function bar() { return 1; }\n>>>>>>> REPLACE\n', 'utf8');
  let exitErr = null;
  try {
    execFileSync(process.execPath, [cliPath, 'patch', path.join(ws, 'src', 'provider.mjs'), patchFile], {
      cwd: otherCwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (err) {
    exitErr = err;
  }
  assert.ok(exitErr && exitErr.status !== 0, 'ag-cli patch must exit non-zero on broken import contracts');
});

test('AUD-531 & AUD-533: ag-cli run passes commandLine & child.error, and context uses matrix3D fields', () => {
  const agSrc = fs.readFileSync(path.resolve('core/ag-cli.mjs'), 'utf8');
  assert.match(agSrc, /spawnErrText\s*=\s*child\.error/);
  assert.match(agSrc, /maskTerminalOutput\(cleaned,\s*exitCode,\s*\{[^}]*commandLine:\s*rawCmd/);
  assert.match(agSrc, /maskTerminalOutputSmart\(cleaned,\s*exitCode,\s*\{[^}]*commandLine:\s*rawCmd/);
  assert.ok(!agSrc.includes('gradeInfo.recommendedModel'));

  const ws = makeTempDir('w3d-533-');
  fs.writeFileSync(path.join(ws, 'a.mjs'), 'export function auth() { return true; }\n', 'utf8');
  const cliPath = path.resolve('core/ag-cli.mjs');
  const out = execFileSync(
    process.execPath,
    [cliPath, 'context', 'Fix race condition deadlock and security vulnerability in auth', ws],
    { cwd: ws, encoding: 'utf8' }
  );
  assert.doesNotMatch(out, /\(heuristic \+ scope\)/);
  assert.match(out, /Recommended Model/);
});

// ---------------------------------------------------------------------------
// Subgroup 3: AUD-537, AUD-538, AUD-539, AUD-540 (core/execution-tracker.mjs)
// ---------------------------------------------------------------------------

test('AUD-537..AUD-540: execution-tracker canonicalizes ./ paths, locks reset, heals array state, and isolates workspaces', () => {
  resetExecutionTracker();
  const repoA = makeTempDir('w3d-537-a-');
  const repoB = makeTempDir('w3d-537-b-');

  // AUD-537: './core/consumer.mjs' clears 'core/consumer.mjs' from pendingDependents and deduplicates task.edited
  recordTaskStep({
    workspaceRoot: repoA,
    conversationId: 'cid-537',
    filePath: 'core/provider.mjs',
    brokenDependents: [{ dependentFile: 'core/consumer.mjs' }],
    verifyOk: false,
  });
  recordTaskStep({
    workspaceRoot: repoA,
    conversationId: 'cid-537',
    filePath: './core/consumer.mjs',
    verifyOk: true,
  });
  recordTaskStep({
    workspaceRoot: repoA,
    conversationId: 'cid-537',
    filePath: './core/provider.mjs',
    brokenDependents: [],
    verifyOk: true,
  });
  const crys = getTaskCrystallizationSignals({ workspaceRoot: repoA, conversationId: 'cid-537' });
  assert.equal(crys.overcameBarrier, true);
  assert.deepEqual(crys.editedFiles.sort(), ['core/consumer.mjs', 'core/provider.mjs']);

  // AUD-540: omitted conversationId isolates repoA vs repoB and rejects mismatched workspaceRoot
  recordTaskStep({ workspaceRoot: repoA, filePath: 'a.mjs', verifyOk: false, errorText: 'errA' });
  recordTaskStep({ workspaceRoot: repoA, filePath: 'a.mjs', verifyOk: true });
  recordTaskStep({ workspaceRoot: repoA, filePath: 'a2.mjs', verifyOk: true });
  recordTaskStep({ workspaceRoot: repoB, filePath: 'b.mjs', verifyOk: true });

  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: repoA }), ['a.mjs', 'a2.mjs']);
  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: repoB }), ['b.mjs']);
  assert.equal(getTaskCrystallizationSignals({ workspaceRoot: repoB, conversationId: 'cid-537' }).overcameBarrier, false);

  // AUD-539: JSON array '[]' state self-heals on write/read instead of dropping tasks
  const trackerFile = path.join(process.env.TUNNEL_CACHE_DIR, 'execution-tracker.json');
  fs.writeFileSync(trackerFile, '[]', 'utf8');
  updateTaskBlackboard({ workspaceRoot: repoA, conversationId: 'cid-539', goal: 'Heal array state' });
  const persisted = JSON.parse(fs.readFileSync(trackerFile, 'utf8'));
  assert.equal(Array.isArray(persisted), false);
  assert.equal(persisted.tasks['cid-539']?.goal, 'Heal array state');

  // AUD-538: resetExecutionTracker clears state under lock
  assert.equal(resetExecutionTracker(), true);
  assert.equal(consumeTaskExecutionHint({ workspaceRoot: repoA, conversationId: 'cid-539' }), '');
});

// ---------------------------------------------------------------------------
// Subgroup 3: AUD-471, AUD-472, AUD-473 (core/health-doctor.mjs)
// ---------------------------------------------------------------------------

test('AUD-471..AUD-473: health-doctor ignores ENOENT stale locks, fails honest on unpruned worktrees, and surfaces warmRamFn errors', async () => {
  const ws = makeTempDir('w3d-471-');
  const cacheDir = makeTempDir('w3d-471-cache-');
  const staleLock = path.join(cacheDir, 'ghost.lock');
  fs.writeFileSync(staleLock, '123', 'utf8');
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(staleLock, oldTime, oldTime);

  const cleanRes = await applyHealthDoctorFix({
    fixAction: 'clean_stale_locks',
    workspaceRoot: ws,
    cacheDir,
    nowMs: Date.now(),
  });
  assert.equal(cleanRes.ok, true);
  assert.equal(fs.existsSync(staleLock), false);

  // AUD-471 explicit ENOENT race simulation & real EBUSY failure distinction
  const enoentLock = path.join(cacheDir, 'enoent-race.lock');
  fs.writeFileSync(enoentLock, '123', 'utf8');
  fs.utimesSync(enoentLock, oldTime, oldTime);
  const enoentRes = await applyHealthDoctorFix({
    fixAction: 'clean_stale_locks',
    workspaceRoot: ws,
    cacheDir,
    nowMs: Date.now(),
    removeStaleItemFn: () => {
      throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    },
  });
  assert.equal(enoentRes.ok, true);
  assert.equal(enoentRes.log[0].ok, true);
  assert.equal(enoentRes.log[0].failed, 0);

  const ebusyRes = await applyHealthDoctorFix({
    fixAction: 'clean_stale_locks',
    workspaceRoot: ws,
    cacheDir,
    nowMs: Date.now(),
    removeStaleItemFn: () => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    },
  });
  assert.equal(ebusyRes.log[0].ok, false);
  assert.equal(ebusyRes.log[0].failed, 1);

  // AUD-472: orphans exist + pruneWorktreesFn absent or pruned:0 => ok:false
  const orphanWt = [{ id: 'wt-1', worktreePath: ws, ageMs: 48 * 60 * 60 * 1000 }];
  const missingHandler = await applyHealthDoctorFix({
    fixAction: 'prune_orphan_worktrees',
    workspaceRoot: ws,
    cacheDir,
    worktrees: orphanWt,
  });
  assert.equal(missingHandler.log[0].ok, false);
  assert.notEqual(missingHandler.log[0].messageEn, 'No orphaned worktrees found');

  const zeroPruned = await applyHealthDoctorFix({
    fixAction: 'prune_orphan_worktrees',
    workspaceRoot: ws,
    cacheDir,
    worktrees: orphanWt,
    pruneWorktreesFn: async () => ({ pruned: 0 }),
  });
  assert.equal(zeroPruned.log[0].ok, false);
  assert.equal(zeroPruned.applied, 0);

  // AUD-473: warm_ram_cache surfaces r.error and thrown Error message
  const errObjRes = await applyHealthDoctorFix({
    fixAction: 'warm_ram_cache',
    workspaceRoot: ws,
    cacheDir,
    warmRamFn: async () => ({ ok: false, error: 'Daemon busy' }),
  });
  assert.equal(errObjRes.log[0].ok, false);
  assert.match(errObjRes.log[0].messageEn, /Daemon busy/);

  const throwRes = await applyHealthDoctorFix({
    fixAction: 'warm_ram_cache',
    workspaceRoot: ws,
    cacheDir,
    warmRamFn: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(throwRes.log[0].ok, false);
  assert.match(throwRes.log[0].messageRu, /ECONNREFUSED/);
});

// ---------------------------------------------------------------------------
// Subgroup 3: AUD-481, AUD-482, AUD-483 (core/ram/ram-context-packs.mjs)
// ---------------------------------------------------------------------------

test('AUD-481..AUD-483: ram-context-packs normalizes focusFile, aligns sources with capped output, and skips 0-hit debug slices', () => {
  const ws = makeTempDir('w3d-481-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'src', 'focus.mjs'),
    Array.from({ length: 70 }, (_, i) => `export function focusFn${i}() { return ${i}; }`).join('\n') + '\n',
    'utf8'
  );
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(
      path.join(ws, 'src', `other_${i}.mjs`),
      Array.from({ length: 65 }, (_, j) => `export function otherTarget_${i}_${j}() { return ${j}; }`).join('\n') + '\n',
      'utf8'
    );
  }

  const engine = new RamMemoryEngine({ maxMb: 32, idleTtlMs: 60_000 });
  try {
    engine.warmWorkspace(ws);

    // AUD-481: './src/focus.mjs' and absolute path both resolve focus pinning
    const dotPack = buildGroundedChatPackImpl(engine, ws, 'otherTarget', {
      focusFile: './src/focus.mjs',
      maxFiles: 4,
      maxChars: 8000,
    });
    assert.equal(dotPack.ok, true);
    assert.ok(dotPack.sources.some((s) => s.file === 'src/focus.mjs'));

    const absPack = buildGroundedChatPackImpl(engine, ws, 'otherTarget', {
      focusFile: path.join(ws, 'src', 'focus.mjs'),
      maxFiles: 4,
      maxChars: 8000,
    });
    assert.equal(absPack.ok, true);
    assert.ok(absPack.sources.some((s) => s.file === 'src/focus.mjs'));

    // AUD-482: small maxChars (1600) must not list truncated-out slices in sources
    const tightPack = buildGroundedChatPackImpl(engine, ws, 'otherTarget', {
      maxFiles: 6,
      maxChars: 1600,
    });
    assert.equal(tightPack.ok, true);
    for (const src of tightPack.sources) {
      assert.ok(
        tightPack.formatted.includes(`### \`${src.file}\` [L${src.startLine}-L${src.endLine}]`),
        `Source ${src.file} must appear in formatted pack`
      );
    }

    // AUD-483: debug phase with symbol absent from topBuf must NOT inject 0-hit data-flow slice
    const debugPack = getContextPackImpl(engine, ws, 'TypeError in focusFn0', {
      phase: 'debug',
      faultText: 'TypeError: nonexistentVar failed',
    });
    assert.equal(debugPack.ok, true);
    assert.doesNotMatch(debugPack.formatted, /0 hits, 0 aliases/);
  } finally {
    engine.evict('all');
  }
});

// ---------------------------------------------------------------------------
// Subgroup 3: AUD-478, AUD-479 (core/gpu/gpu-critic-chat.mjs)
// ---------------------------------------------------------------------------

test('AUD-478 & AUD-479: background GPU helpers evict conflicting VRAM and retries use remaining timeout budget', async () => {
  // AUD-478: generateIdleModuleSymbolCard & reviewGitDiffHunkLocally evict conflicting warm model
  const makeMock = (payloadObj) => {
    const calls = [];
    const fn = async (_m, reqPath, body) => {
      calls.push({ path: reqPath, model: body?.model || '' });
      if (reqPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'stale-14b:latest', size_vram: 10000 * 1024 * 1024 }] } };
      }
      if (reqPath === '/api/tags') {
        return {
          ok: true,
          data: {
            models: [
              { name: 'gemma4:12b', size: 8000 * 1024 * 1024 },
              { name: 'stale-14b:latest', size: 10000 * 1024 * 1024 },
            ],
          },
        };
      }
      if (reqPath === '/api/generate' && body?.keep_alive === 0) return { ok: true, data: {} };
      if (reqPath === '/api/chat') return { ok: true, data: { message: { content: JSON.stringify(payloadObj) } } };
      return { ok: false };
    };
    return { calls, fn };
  };
  const hwProbeFn = () => ({ available: true, vramReliable: true, totalMb: 16384, freeMb: 2000, usedMb: 14384 });
  const cfgOverride = { gpuEnabled: true, gpuMaxVramMb: 16384, gpuChatModel: 'gemma4:12b' };

  const mCard = makeMock({ purposeRu: 'Тест', purposeEn: 'Test', keyContracts: 'fn()' });
  const cardRes = await generateIdleModuleSymbolCard({
    relPath: 'core/demo.mjs',
    codeText: 'export function fn() { return 1; }',
    cfgOverride,
    hwProbeFn,
    httpJsonFn: mCard.fn,
    enforceVramGuard: true,
  });
  assert.equal(cardRes.ok, true);
  assert.ok(mCard.calls.some((c) => c.path === '/api/generate' && c.model === 'stale-14b:latest'));

  const mDiff = makeMock({ findings: [] });
  const diffRes = await reviewGitDiffHunkLocally({
    relPath: 'core/demo.mjs',
    diffText: '+ export const a = 1;',
    cfgOverride,
    hwProbeFn,
    httpJsonFn: mDiff.fn,
    enforceVramGuard: true,
  });
  assert.equal(diffRes.ok, true);
  assert.ok(mDiff.calls.some((c) => c.path === '/api/generate' && c.model === 'stale-14b:latest'));

  // AUD-479: verifyChatClaimsLocally & runLocalProjectChat shrink timeout on retry (and abort when <1000ms remains)
  const verifierTimeouts = [];
  await verifyChatClaimsLocally({
    answer: 'fn returns 1',
    ragContext: 'export function fn() { return 1; }',
    timeoutMs: 2500,
    httpJsonFn: async (_m, reqPath, _b, tMs) => {
      if (reqPath === '/api/chat') {
        verifierTimeouts.push(tMs);
        await new Promise((r) => setTimeout(r, 400));
        return { ok: false, error: 'unsupported format schema' };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(verifierTimeouts.length, 2);
  assert.ok(verifierTimeouts[1] < verifierTimeouts[0] - 250, `Expected shrunk retry timeout, got ${verifierTimeouts}`);

  const chatTimeouts = [];
  await runLocalProjectChat({
    query: 'What does fn do?',
    ragContext: '### `core/demo.mjs` [L1-L1]\n```\nexport function fn() { return 1; }\n```',
    timeoutMs: 3000,
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuMaxVramMb: 16384 },
    hwProbeFn: () => ({ available: false }),
    httpJsonFn: async (_m, reqPath, _b, tMs) => {
      if (reqPath === '/api/ps') return { ok: true, data: { models: [{ name: 'gemma4:12b', size_vram: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/tags') return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8000 * 1024 * 1024 }] } };
      if (reqPath === '/api/chat') {
        chatTimeouts.push(tMs);
        await new Promise((r) => setTimeout(r, 350));
        return { ok: true, data: { message: { content: '<think>unclosed', thinking: 'long thought' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(chatTimeouts.length, 2);
  assert.ok(chatTimeouts[1] < chatTimeouts[0] - 200, `Expected shrunk chat retry timeout, got ${chatTimeouts}`);
});
