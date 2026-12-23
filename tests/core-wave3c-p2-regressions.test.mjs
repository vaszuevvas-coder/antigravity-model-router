import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle, SUITE_CACHE_DIR } from './helpers/router-test-env.mjs';
import { readHookRunnerBundle } from './helpers/source-bundle.mjs';
import {
  handlePreInvocation,
  handlePreToolUse,
  recordTurnCriticalCheck,
  resolveUserLanguage,
} from '../core/hook-runner.mjs';
import {
  evaluateSelectorMatchForTask,
  peekActiveModelFromTranscript,
} from '../core/model-profile.mjs';
import {
  compileUserIntentToTechSpec,
  estimateTaskGradeAndThinkingBudget,
} from '../core/tool-pruner.mjs';
import {
  evaluateTargetsFragility,
  getBayesianSummary,
  recordModelOutcome,
  resetBayesianPriors,
} from '../core/bayesian-router.mjs';
import {
  SEMANTIC_TRIAGE_PROTOTYPES,
  classifyQueryVectorSemanticTriage,
  loadSemanticTriageStore,
  peekWarmSemanticTriage,
  resetSemanticTriageCache,
  warmSemanticTriagePrototypes,
} from '../core/semantic-triage.mjs';

import {
  clearExpiredComboCooldowns,
  recordComboProviderCooldown,
  resolveComboFailoverTarget,
} from '../core/quota-pacer.mjs';
import {
  initAcceptanceGatesMarkdown,
  parseAcceptanceGatesMarkdown,
  parseTestPassFailCounts,
} from '../core/completion-gates.mjs';
import {
  detectSwarmExecutionRole,
  parseSwarmStatsFromTranscriptLines,
} from '../core/swarm-controller.mjs';
import {
  buildCompactionDigest,
  checkHistoryCompaction,
} from '../core/history-compactor.mjs';
import {
  recordTaskStep,
  updateTaskBlackboard,
} from '../core/execution-tracker.mjs';
import {
  advanceTaskProgressOnPreTool,
  dismissStaleChats,
  finalizeTaskProgressOnStop,
  getTaskProgressSnapshot,
  initTaskProgressFromPrompt,
  recordTaskProgressOnPostTool,
  resetTaskProgress,
  setExplicitTaskProgress,
} from '../core/task-progress.mjs';
import {
  assignChatNumber,
  buildDefaultStepsForGrade,
  compactTechnicalStepLabel,
  extractBgProgressFromLogTail,
  formatCommandStepLabel,
  inspectTranscriptTurnState,
  localizeProgressLabelToEn,
  sanitizeWorkspaceRoot,
} from '../core/progress/progress-parsers.mjs';

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => resetSemanticTriageCache(),
    () => resetBayesianPriors(),
  ],
});

// ---------------------------------------------------------------------------
// Subgroup 3C.1 (12 AUD-ID + SEAM-021, SEAM-037, SEAM-039)
// ---------------------------------------------------------------------------

test('AUD-040: recordTurnCriticalCheck passes maxAgeMs and prunes expired conversations', () => {
  const hookSrc = readHookRunnerBundle();
  assert.match(hookSrc, /pruneObjectMapByTimestamp\([\s\S]{0,160}maxAgeMs:\s*TURN_ENTRY_TTL_MS/);

  const guardFile = path.join(SUITE_CACHE_DIR, 'post-invocation-guard.json');
  const staleTs = Date.now() - 3 * 60 * 60 * 1000;
  fs.writeFileSync(
    guardFile,
    JSON.stringify({
      conversations: {
        'stale-convo-040': {
          turnKey: 'old',
          editedFiles: ['a.mjs'],
          criticalErrors: [{ file: 'a.mjs', source: 'lsp', summary: 'err' }],
          ts: staleTs,
        },
      },
    }),
    'utf8'
  );

  recordTurnCriticalCheck({
    conversationId: 'fresh-convo-040',
    turnKey: 't1',
    filePath: 'core/hook-runner.mjs',
    source: 'syntax',
    summary: 'OK',
    ok: true,
  });

  const saved = JSON.parse(fs.readFileSync(guardFile, 'utf8'));
  assert.equal(Object.hasOwn(saved.conversations, 'stale-convo-040'), false);
  assert.equal(Object.hasOwn(saved.conversations, 'fresh-convo-040'), true);

  // Null/primitive argument must not throw TypeError during fuzzing
  assert.doesNotThrow(() => recordTurnCriticalCheck(null));
  assert.doesNotThrow(() => recordTurnCriticalCheck(undefined));
});

test('AUD-038 + AUD-702 + SEAM-037: EN carry-over/Model-Switch deny avoid Russian leaks, Pro suppresses Carbon, unknown tier falls back to hydrogen', async () => {
  const tmpWs = makeTempDir('w3c-3c1-hook-');
  fs.writeFileSync(path.join(tmpWs, 'modA.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'modB.mjs'), 'export const b = 2;\n', 'utf8');

  try {
    const convoId = `w3c-en-pro-${Date.now()}`;
    const enProState = {
      uiLanguage: 'en',
      subscriptionTier: 'pro',
      confirmBeforeRun: true,
      confirmThreshold: 'M',
      orchestratorSmartSynergy: false,
      ramCacheEnabled: false,
      quotaPacerEnabled: true,
    };

    // Step 1: initial PreInvocation with auto/unknown model -> records selectorRecommendedEn and logs hydrogen weight (1.0)
    await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convoId,
        workspacePaths: [tmpWs],
        lastUserInput: 'Refactor modA.mjs and modB.mjs across modules with architectural safety',
        modelName: 'auto',
      },
      enProState
    );

    const quotaDoc = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'quota-pacer.json'), 'utf8'));
    const lastSample = quotaDoc.samples[quotaDoc.samples.length - 1];
    assert.equal(lastSample.tier, 'helium', 'Unknown tier must fall back to helium, not unknown');

    // Also verify modelSwitchPending EN deny uses EN recommendation without Russian text
    const convoSwitch = `w3c-en-switch-${Date.now()}`;
    await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convoSwitch,
        workspacePaths: [tmpWs],
        lastUserInput: 'Refactor modA.mjs and modB.mjs across modules with architectural safety',
        modelName: 'Gemini 4 Flash 3.8',
      },
      enProState
    );

    const step2 = await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convoSwitch,
        workspacePaths: [tmpWs],
        lastUserInput: 'Refactor modA.mjs and modB.mjs across modules with architectural safety',
        modelName: 'Gemini 4 Flash 3.8',
      },
      enProState
    );
    const eph = (step2?.injectSteps || []).map((s) => s.ephemeralMessage || '').join('\n');
    assert.doesNotMatch(eph, /[а-яА-ЯёЁ]/, 'EN carry-over must not leak Russian text');
    assert.doesNotMatch(eph, /\bCarbon\b/i, 'Pro tier carryLine/orchReminder must suppress Carbon');

    const denyEdit = await handlePreToolUse(
      {
        conversationId: convoSwitch,
        workspacePaths: [tmpWs],
        toolName: 'edit_file',
        modelName: 'Gemini 4 Flash 3.8',
        args: { Path: path.join(tmpWs, 'modA.mjs'), Target: 'a = 1', Replacement: 'a = 2' },
      },
      enProState
    );
    assert.equal(denyEdit.decision, 'deny');
    assert.doesNotMatch(denyEdit.reason, /[а-яА-ЯёЁ]/, 'EN Model-Switch deny must not leak Russian strings');
    assert.doesNotMatch(denyEdit.reason, /\bCarbon\b/i, 'Pro tier deny must not suggest Carbon');

    const denyExitPlan = await handlePreToolUse(
      {
        conversationId: convoSwitch,
        workspacePaths: [tmpWs],
        toolName: 'exit_plan_mode',
        modelName: 'Gemini 4 Flash 3.8',
        args: { plan: 'Refactor modA and modB' },
      },
      enProState
    );
    assert.equal(denyExitPlan.decision, 'deny');
    assert.doesNotMatch(denyExitPlan.reason, /[а-яА-ЯёЁ]/, 'EN exit_plan_mode deny must not leak Russian strings');
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('SEAM-021: missing uiLanguage, strategy, and heavyThreshold align with DEFAULT_STATE (en / flash_dispatcher / L)', () => {
  assert.equal(resolveUserLanguage({}), 'en');
  assert.equal(resolveUserLanguage(undefined), 'en');

  // With missing strategy/heavyThreshold, default is flash_dispatcher (econ) + L, so routine M on Carbon High is overprovisioned
  const evalDefault = evaluateSelectorMatchForTask({
    modelProfile: {
      tier: 'carbon',
      isCarbon: true,
      thinkingLevel: 'high',
      displayRu: 'Carbon · Высокий',
      displayEn: 'Carbon · High',
    },
    grade: 'M',
    matrix2D: { breadth: 'moderate', depth: 'routine', riskMode: 'clear' },
    state: {},
  });
  assert.equal(evalDefault.match, 'overprovisioned');
  assert.match(evalDefault.tipEn, /Strategy flash_dispatcher/i);

  const budgetDefault = estimateTaskGradeAndThinkingBudget(
    'Update footer color in styles.css',
    { confirmBeforeRun: false },
    { modelProfile: { tier: 'hydrogen', isHydrogen: true, thinkingLevel: 'medium', displayEn: 'Hydrogen · Medium', displayRu: 'Hydrogen · Средний' } }
  );
  assert.match(budgetDefault.budgetHint, /Silent Autopilot \(flash_dispatcher\//);

  const lThresholdCheck = evaluateSelectorMatchForTask({
    modelProfile: {
      tier: 'flash',
      isFlash: true,
      thinkingLevel: 'medium',
      displayRu: 'Flash 3.8 · Средний',
      displayEn: 'Flash 3.8 · Medium',
    },
    grade: 'L',
    matrix2D: { breadth: 'moderate', depth: 'routine', riskMode: 'clear' },
    state: { strategy: 'performance' },
  });
  assert.equal(lThresholdCheck.match, 'underprovisioned');
  assert.match(lThresholdCheck.tipEn, /Strategy performance \(threshold L\):/);
});

test('AUD-066 + SEAM-039: peekActiveModelFromTranscript rejects unknown PLANNER_RESPONSE fallback models', () => {
  const tmpDir = makeTempDir('w3c-066-');
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(
      trPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Inspect module' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'auto' }),
      ].join('\n') + '\n',
      'utf8'
    );
    const prof = peekActiveModelFromTranscript(trPath);
    assert.equal(prof.tier, 'unknown');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-065: wide + integrated + critical_blast (grade L) aligns resolveOptimalModelTarget and evaluateSelectorMatchForTask', () => {
  const hydroHigh = {
    tier: 'hydrogen',
    isHydrogen: true,
    thinkingLevel: 'high',
    displayRu: 'Hydrogen · Высокий',
    displayEn: 'Hydrogen · High',
  };
  const neonHigh = {
    tier: 'neon',
    isNeon: true,
    thinkingLevel: 'high',
    displayRu: 'Neon · Высокий',
    displayEn: 'Neon · High',
  };
  const matrix = { breadth: 'wide', depth: 'integrated', riskMode: 'critical_blast', isHighBlast: true };
  const resHyd = evaluateSelectorMatchForTask({
    modelProfile: hydroHigh,
    grade: 'L',
    matrix2D: matrix,
    state: { strategy: 'balanced', subscriptionTier: 'pro' },
  });
  assert.equal(resHyd.match, 'underprovisioned');
  assert.equal(resHyd.recommendedRu, 'Neon · Высокий/Сверхвысокий или Orchestrator (Neon · Сверхвысокий)');
  assert.equal(resHyd.recommendedEn, 'Neon · High/XHigh or Orchestrator (Neon · XHigh)');

  const resNeon = evaluateSelectorMatchForTask({
    modelProfile: neonHigh,
    grade: 'L',
    matrix2D: matrix,
    state: { strategy: 'balanced', subscriptionTier: 'pro' },
  });
  assert.equal(resNeon.match, 'optimal');
  assert.equal(resNeon.tipRu, '');
});

test('AUD-044: compileUserIntentToTechSpec avoids splitting path/multi-dot filenames into duplicate rootRefs', () => {
  const spec = compileUserIntentToTechSpec('Update core/hook-runner.mjs and foo.bar.mjs and tests/core-wave3c-p2-regressions.test.mjs');
  const basenames = spec.targetFiles.map((f) => f.split('/').pop().toLowerCase());
  assert.equal(basenames.filter((b) => b === 'hook-runner.mjs').length, 1);
  assert.equal(spec.targetFiles.some((f) => f === 'bar.mjs'), false);
  assert.equal(spec.targetFiles.some((f) => f === 'core-wave3c-p2-regressions.test.mjs'), false);
});

test('AUD-045: short proposal confirm question triggers Plan Approved Follow-Up when Two-Phase Gate is bypassed', () => {
  const res = estimateTaskGradeAndThinkingBudget(
    'Сделаем?',
    { confirmBeforeRun: true, confirmThreshold: 'XL' },
    { prevTurnGrade: 'M', prevAskQuestionCalled: false }
  );
  assert.equal(res.isApprovalFollowUp, true);
  assert.equal(res.isReadOnlyQuestion, false);
  assert.match(res.budgetHint, /\[Plan Approved Follow-Up \(M\)\]/);

  const resSilent = estimateTaskGradeAndThinkingBudget(
    'Proceed?',
    { confirmBeforeRun: false },
    { prevTurnGrade: 'M', prevAskQuestionCalled: false }
  );
  assert.equal(resSilent.isApprovalFollowUp, true);
  assert.equal(resSilent.isReadOnlyQuestion, false);
});

test('AUD-110 + AUD-109: Bayesian router prunes stale dynamic priors, fixes route.domain security check & localizes fragility recommendation', () => {
  resetBayesianPriors();
  const priorsFile = path.join(SUITE_CACHE_DIR, 'domain-priors.json');
  const staleIso = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(
    priorsFile,
    JSON.stringify({
      version: '4.2',
      priors: {
        general: { alpha: 4, beta: 1, runs: 0, failures: 0, updatedAt: staleIso },
        'dir:stale_custom': { alpha: 2, beta: 2, runs: 2, failures: 1, updatedAt: staleIso },
      },
      tierPriors: {
        'general::light': { alpha: 4, beta: 1, runs: 1, failures: 0, updatedAt: staleIso },
        'custom_old_domain::mid': { alpha: 3, beta: 2, runs: 2, failures: 1, updatedAt: staleIso },
      },
      gradePriors: {
        'general::light::SM': { alpha: 4, beta: 1, runs: 1, failures: 0, updatedAt: staleIso },
        'custom_old_domain::mid::LXL': { alpha: 3, beta: 2, runs: 2, failures: 1, updatedAt: staleIso },
      },
      fileFragility: {},
    }),
    'utf8'
  );

  recordModelOutcome({ domain: 'general', filePath: 'core/hook-runner.mjs', success: true, modelTier: 'light', grade: 'M' });
  const updated = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));
  assert.equal(Object.hasOwn(updated.priors, 'general'), true);
  assert.equal(Object.hasOwn(updated.priors, 'dir:stale_custom'), false);
  assert.equal(Object.hasOwn(updated.tierPriors, 'general::light'), true);
  assert.equal(Object.hasOwn(updated.tierPriors, 'custom_old_domain::mid'), false);
  assert.equal(Object.hasOwn(updated.gradePriors, 'general::light::SM'), true);
  assert.equal(Object.hasOwn(updated.gradePriors, 'custom_old_domain::mid::LXL'), false);

  const summary = getBayesianSummary();
  for (const d of summary.domains) {
    assert.doesNotMatch(d.recommendedGemini4, /^Orchestrator\s*\([^·)]+\)$/i);
    assert.doesNotMatch(d.recommendedGemini4En, /^Orchestrator\s*\([^·)]+\)$/i);
  }

  const fragEn = evaluateTargetsFragility({
    matchedFiles: ['core/security-guard.mjs'],
    domain: 'general',
    grade: 'S',
    lang: 'en',
    isRoutineOrEditor: true,
    subscriptionTier: 'pro',
  });
  assert.equal(fragEn.recommendedGemini4, fragEn.recommendedGemini4En);
  assert.doesNotMatch(fragEn.recommendedGemini4, /[а-яА-ЯёЁ]/);
});

test('AUD-386 + AUD-385 + AUD-387: semantic-triage validates embedDim/cacheDir, guards bad vectors/disk/LLM errors, and matches chat model tags cleanly', async () => {
  resetSemanticTriageCache();
  const dirA = makeTempDir('w3c-tri-a-');
  const dirB = makeTempDir('w3c-tri-b-');
  try {
    // AUD-385: null/bad vector in response doesn't crash, and unwritable cacheDir returns { ok: false, error }
    const badVecRes = await warmSemanticTriagePrototypes({
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b', gpuEmbedDim: 4 },
      cacheDir: dirA,
      httpFn: async () => ({
        ok: true,
        data: { embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map(() => null) },
      }),
    });
    assert.equal(badVecRes.ok, false);

    // Warm dirA with 4-dim vectors
    const warmA = await warmSemanticTriagePrototypes({
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'nomic-embed-text', gpuEmbedDim: 4 },
      cacheDir: dirA,
      httpFn: async () => ({
        ok: true,
        data: { embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((_, idx) => [idx % 2 === 0 ? 1 : 0, idx % 2 === 1 ? 1 : 0, 0.1, 0.2]) },
      }),
    });
    assert.equal(warmA.ok, true);
    assert.equal(warmA.dim, 4);

    // AUD-386: loading from dirB must NOT return dirA's RAM cache
    const loadedB = loadSemanticTriageStore('nomic-embed-text', { cacheDir: dirB });
    assert.equal(loadedB, null);

    // AUD-386: mismatched query vector dimension returns ok:false cleanly
    const mismatchCls = classifyQueryVectorSemanticTriage(new Float32Array(8), warmA.store);
    assert.equal(mismatchCls.ok, false);

    // AUD-385 + AUD-387: grey-zone LLM throws -> peekWarmSemanticTriage returns knnRes; also 35b != 9b in /api/ps
    resetSemanticTriageCache();
    const warmGrey = await warmSemanticTriagePrototypes({
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'nomic-embed-text', gpuEmbedDim: 4 },
      cacheDir: dirA,
      httpFn: async () => ({
        ok: true,
        data: { embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map(() => [0.5, 0.5, 0.5, 0.5]) },
      }),
    });
    assert.equal(warmGrey.ok, true);

    let chatCalled = false;
    const peekRes = await peekWarmSemanticTriage('Please investigate subtle race condition in cache invalidation across modules', {
      cfgOverride: {
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEmbedModel: 'nomic-embed-text',
        gpuChatModel: 'qwen3.5:9b',
        gpuEndpoint: 'http://127.0.0.1:11434',
      },
      cacheDir: dirA,
      allowGreyZoneLlm: true,
      requireWarmLlm: true,
      httpFn: async (method, urlPath) => {
        if (urlPath === '/api/embed') {
          return { ok: true, data: { embeddings: [[0.5, 0.5, 0.5, 0.5]] } };
        }
        if (urlPath === '/api/ps') {
          // Different model size tag (qwen3.5:35b) must NOT count as qwen3.5:9b warm
          return { ok: true, data: { models: [{ name: 'qwen3.5:35b' }] } };
        }
        if (urlPath === '/api/chat') {
          chatCalled = true;
          throw new Error('LLM failed');
        }
        return { ok: false };
      },
    });
    assert.equal(chatCalled, false, 'AUD-387: qwen3.5:35b must not match target qwen3.5:9b');
    assert.equal(peekRes.ok, true);
    assert.equal(peekRes.source, 'knn');

    // Also test AUD-385 when LLM throws while warm model matches
    const peekThrowRes = await peekWarmSemanticTriage('Please investigate subtle race condition in cache invalidation across modules', {
      cfgOverride: {
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEmbedModel: 'nomic-embed-text',
        gpuChatModel: 'qwen3.5',
        gpuEndpoint: 'http://127.0.0.1:11434',
      },
      cacheDir: dirA,
      allowGreyZoneLlm: true,
      requireWarmLlm: true,
      httpFn: async (method, urlPath) => {
        if (urlPath === '/api/embed') return { ok: true, data: { embeddings: [[0.5, 0.5, 0.5, 0.5]] } };
        if (urlPath === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3.5:latest' }] } };
        if (urlPath === '/api/chat') throw new Error('Simulated chat timeout');
        return { ok: false };
      },
    });
    assert.equal(peekThrowRes.ok, true, 'AUD-385: LLM failure must preserve knnRes');
    assert.equal(peekThrowRes.source, 'knn');
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Subgroup 3C.2 (11 AUD-ID + part of SEAM-004)
// ---------------------------------------------------------------------------

test('AUD-704 + AUD-104: quota-pacer prunes non-numeric until cooldowns and deduplicates activeCooldowns', () => {
  const tmpDir = makeTempDir('w3c-quota-');
  const nowMs = 1_795_200_000_000;
  try {
    const comboFile = path.join(tmpDir, 'combo-cooldowns.json');
    fs.writeFileSync(
      comboFile,
      JSON.stringify({
        cooldowns: {
          'Gemini 4 Neon (High)': { model: 'gemini-4-neon-high', reason: 'quota_429', hitAt: nowMs - 1000, until: nowMs + 60_000 },
          'corrupt-nan': { model: 'broken', reason: 'bad', hitAt: nowMs - 1000, until: 'not-a-number' },
          'corrupt-null': { model: 'broken2', reason: 'bad', hitAt: nowMs - 1000, until: null },
        },
      }),
      'utf8'
    );

    // Non-numeric until must be treated as expired in resolveComboFailoverTarget and deduplicated in activeCooldowns
    const resolved = resolveComboFailoverTarget({
      combo: 'daily_coding',
      cacheDir: tmpDir,
      nowMs,
    });
    assert.equal(resolved.activeCooldowns.length, 1, 'Same cooldown object must not be duplicated across raw/canonical keys');

    // clearExpiredComboCooldowns must clear both corrupt non-numeric entries
    const cleared = clearExpiredComboCooldowns({ cacheDir: tmpDir, nowMs });
    assert.equal(cleared.clearedCount, 2);
    assert.equal(cleared.activeCooldowns.length, 1);

    // recordComboProviderCooldown must prune non-numeric until entries on write
    fs.writeFileSync(
      comboFile,
      JSON.stringify({
        cooldowns: {
          'corrupt-nan': { model: 'broken', reason: 'bad', hitAt: nowMs - 1000, until: 'NaN' },
        },
      }),
      'utf8'
    );
    recordComboProviderCooldown({ modelOrTier: 'claude-sonnet-4-6', cacheDir: tmpDir, nowMs });
    const afterWrite = JSON.parse(fs.readFileSync(comboFile, 'utf8'));
    assert.equal(Object.hasOwn(afterWrite.cooldowns, 'corrupt-nan'), false);
    assert.equal(Object.hasOwn(afterWrite.cooldowns, 'claude-sonnet-4-6'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-114 + AUD-115: completion-gates returns items[] + lang support and strips ANSI codes in test counts', () => {
  const tmpWs = makeTempDir('w3c-gates-');
  try {
    const ruInit = initAcceptanceGatesMarkdown(tmpWs, { lang: 'ru' });
    assert.equal(ruInit.ok, true);
    const md = fs.readFileSync(ruInit.outPath, 'utf8');
    assert.match(md, /Ворота приёмки/);
    assert.doesNotMatch(md, /Core implementation complete without stubs/);

    const dupInit = initAcceptanceGatesMarkdown(tmpWs, { lang: 'ru', overwrite: false });
    assert.equal(dupInit.ok, false);
    assert.match(dupInit.reason, /уже существует/);

    const parsed = parseAcceptanceGatesMarkdown([
      '- [x] g1: Done gate',
      '  CHECK: npm test',
      '- [ ] g2: Open gate',
      'ABANDON: g3 Out of scope',
    ].join('\n'));
    assert.equal(Array.isArray(parsed.items), true);
    assert.equal(parsed.items.length, 3);
    assert.equal(parsed.items[0].status, 'met');
    assert.equal(parsed.items[1].status, 'unmet');
    assert.equal(parsed.items[2].status, 'abandoned');

    const ansiOutput = '\u001b[32mℹ pass 14\u001b[39m\n\u001b[31mℹ fail 0\u001b[39m\n';
    const counts = parseTestPassFailCounts(ansiOutput);
    assert.equal(counts.passed, 14);
    assert.equal(counts.failed, 0);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-208 + AUD-209: swarm-controller scans past early board wakeup, detects @verifier, skips non-string lines & caps copies', () => {
  const tmpDir = makeTempDir('w3c-swarm-');
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(
      trPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: '[swarm] new board message #1 from @coordinator' }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: '<swarm_worker name="verifier">\nYour assignment (recorded on the board as #2 for @verifier): review diffs.',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const sig = detectSwarmExecutionRole({ transcriptPath: trPath, conversationId: `w3c-sw-${Date.now()}` });
    assert.equal(sig.role, 'swarm_worker');
    assert.equal(sig.workerKind, 'verifier');

    const stats = parseSwarmStatsFromTranscriptLines([
      null,
      12345,
      { invalid: true },
      JSON.stringify({
        tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'author', n: 99999, model: 'gemini-4-neon-medium' } }],
      }),
    ]);
    assert.equal(stats.active, true);
    assert.equal(stats.totalSpawned, 64);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-144 + AUD-145 + AUD-146: history-compactor uses locked atomic rename, linear tag stripping, and preserves Flash threshold', async () => {
  const tmpDir = makeTempDir('w3c-comp-');
  try {
    const hcSrc = fs.readFileSync(path.join(process.cwd(), 'core', 'history-compactor.mjs'), 'utf8');
    assert.doesNotMatch(hcSrc, /\bcopyFileSync\b/);
    assert.match(hcSrc, /withFileLockSync\(digestPath/);

    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const unclosed = '<unclosed '.repeat(2500) + 'end of model message';
    const lines = [];
    for (let i = 0; i < 16; i++) {
      lines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'Gemini 4 Neon (High)', input_tokens: 130000, content: i === 0 ? unclosed : `Step ${i} completed cleanly without issues.` }));
    }
    fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

    const t0 = Date.now();
    const digestRes = buildCompactionDigest(trPath, 'w3c-145-convo', tmpDir);
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 1500, `Linear stripping must complete quickly, took ${elapsedMs}ms`);
    assert.ok(fs.existsSync(digestRes.digestPath));

    const compRes = await checkHistoryCompaction({
      conversationId: 'w3c-146-convo',
      transcriptPath: trPath,
      thresholdTokens: 120000,
      modelProfile: { tier: 'flash', isFlash: true, isGemini4: false, displayRu: 'Flash 3.8' },
      skipThresholdAutoScale: true,
      readOnly: true,
    });
    assert.equal(compRes.thresholdTokens, 120000);
    assert.equal(compRes.epoch, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-381: execution-tracker normalizes corrupt edited and pendingDependents fields', () => {
  const trackerFile = path.join(SUITE_CACHE_DIR, 'execution-tracker.json');
  const tmpWs = makeTempDir('w3c-exec-');
  try {
    fs.writeFileSync(
      trackerFile,
      JSON.stringify({
        tasks: {
          'w3c-381': {
            edited: ['not-an-object'],
            pendingDependents: 'not-an-array',
            brokenDependentsByProvider: ['bad'],
            ts: Date.now(),
            workspaceRoot: tmpWs,
          },
        },
      }),
      'utf8'
    );

    const bb = updateTaskBlackboard({
      workspaceRoot: tmpWs,
      conversationId: 'w3c-381',
      goal: 'Verify normalization',
    });
    assert.equal(typeof bb.edited, 'object');
    assert.equal(Array.isArray(bb.edited), false);
    assert.equal(Array.isArray(bb.pendingDependents), true);

    const stepRes = recordTaskStep({
      workspaceRoot: tmpWs,
      conversationId: 'w3c-381',
      filePath: path.join(tmpWs, 'a.mjs'),
      verifyOk: true,
    });
    assert.ok(stepRes);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Subgroup 3C.3 (15 AUD-ID + SEAM-004)
// ---------------------------------------------------------------------------

test('AUD-323 + AUD-321 + AUD-320 + AUD-711 + AUD-712 + AUD-322 + SEAM-004: task-progress merges startedAt, isolates unscoped parents, clears stale *En, keeps demo default parent, finalizes waiting_user & bounds locks', () => {
  resetTaskProgress();
  const tmpBrain = makeTempDir('w3c-tp-brain-');
  const tmpWs = makeTempDir('w3c-tp-ws-');
  try {
    // AUD-323: mergeChatRecords (exercised via duplicate keys differing only by __wsHash in dedupeAndNormalizeChatsMap)
    const tpFile = path.join(SUITE_CACHE_DIR, 'task-progress.json');
    const mergeCid = '11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(
      tpFile,
      JSON.stringify({
        chats: {
          [mergeCid]: { conversationId: mergeCid, status: 'running', stepTitle: 'A', updatedAt: Date.now(), steps: [] },
          [`${mergeCid}__deadbeef`]: { conversationId: `${mergeCid}__deadbeef`, status: 'running', stepTitle: 'B', updatedAt: Date.now() - 10, steps: [] },
        },
        chatRegistry: {},
      }),
      'utf8'
    );
    const snapMerged = getTaskProgressSnapshot({ workspaceRoot: tmpWs, brainDirs: [] });
    const mergedChat = snapMerged.activeChats.find((c) => c.conversationId === mergeCid);
    assert.ok(mergedChat);
    const rawMerged = JSON.parse(fs.readFileSync(tpFile, 'utf8')).chats[mergeCid];
    assert.equal(typeof rawMerged.startedAt, 'number');
    assert.equal(Number.isFinite(rawMerged.startedAt) && rawMerged.startedAt > 0, true);

    // AUD-321: unscoped parent with active subagent must NOT inherit caller workspaceRoot
    resetTaskProgress();
    const unscopedPid = '22222222-3333-4444-5555-666666666666';
    const subCid = '33333333-4444-5555-6666-777777777777';
    initTaskProgressFromPrompt({ conversationId: unscopedPid, workspaceRoot: '', prompt: 'General question', brainDirs: [] });
    setExplicitTaskProgress({
      conversationId: subCid,
      parentConversationId: unscopedPid,
      isSubagent: true,
      workspaceRoot: tmpWs,
      currentStep: 1,
      totalSteps: 2,
      stepTitle: 'Subagent task',
      status: 'running',
    });
    // Force parent out of activeEntries by marking idle while subagent runs, so hydratedParent branch executes
    const rawDoc = JSON.parse(fs.readFileSync(tpFile, 'utf8'));
    rawDoc.chats[unscopedPid].status = 'idle';
    rawDoc.chats[unscopedPid].isUnscopedChat = true;
    rawDoc.chats[unscopedPid].workspaceRoot = '';
    fs.writeFileSync(tpFile, JSON.stringify(rawDoc), 'utf8');
    const hydratedSnap = getTaskProgressSnapshot({ workspaceRoot: tmpWs, brainDirs: [] });
    const parentCard = hydratedSnap.activeChats.find((c) => c.conversationId === unscopedPid);
    assert.ok(parentCard);
    assert.equal(parentCard.workspaceRoot, '');

    // AUD-320 + AUD-711: stale *En ('Waiting for task') cleared across setExplicitTaskProgress / PreTool / PostTool / Stop
    resetTaskProgress();
    const cidEn = '44444444-5555-6666-7777-888888888888';
    initTaskProgressFromPrompt({ conversationId: cidEn, workspaceRoot: tmpWs, prompt: 'Check module', brainDirs: [] });
    dismissStaleChats({ conversationId: cidEn, workspaceRoot: tmpWs });
    const preEn = advanceTaskProgressOnPreTool({
      conversationId: cidEn,
      workspaceRoot: tmpWs,
      toolName: 'read_file',
      filePath: path.join(tmpWs, 'demo.mjs'),
      brainDirs: [],
    });
    const chatPre = preEn.activeChats.find((c) => c.conversationId === cidEn);
    assert.notEqual(chatPre.stepTitleEn, 'Waiting for task');
    assert.notEqual(chatPre.formattedTextEn, 'Waiting for task');

    dismissStaleChats({ conversationId: cidEn, workspaceRoot: tmpWs });
    const postEn = recordTaskProgressOnPostTool({
      conversationId: cidEn,
      workspaceRoot: tmpWs,
      toolName: 'edit_file',
      filePath: path.join(tmpWs, 'demo.mjs'),
      verifyOk: true,
      brainDirs: [],
    });
    const chatPost = postEn.activeChats.find((c) => c.conversationId === cidEn);
    assert.notEqual(chatPost.stepTitleEn, 'Waiting for task');

    dismissStaleChats({ conversationId: cidEn, workspaceRoot: tmpWs });
    const expEn = setExplicitTaskProgress({
      conversationId: cidEn,
      workspaceRoot: tmpWs,
      currentStep: 1,
      totalSteps: 2,
      stepTitle: 'Анализ задачи',
      status: 'running',
    });
    const chatExp = expEn.activeChats.find((c) => c.conversationId === cidEn);
    assert.equal(chatExp.stepTitleEn, 'Analyzing task');

    // AUD-712: demo-subagent preserves parentConversationId === 'default' when default is demo
    resetTaskProgress();
    setExplicitTaskProgress({ conversationId: 'default', workspaceRoot: tmpWs, currentStep: 1, totalSteps: 3, stepTitle: 'Анализ задачи', status: 'running' });
    const demoSubSnap = setExplicitTaskProgress({
      conversationId: 'demo-sub-1',
      parentConversationId: 'default',
      isSubagent: true,
      workspaceRoot: tmpWs,
      currentStep: 1,
      totalSteps: 2,
      stepTitle: 'Чтение',
      status: 'running',
    });
    const demoParent = demoSubSnap.activeChats.find((c) => c.conversationId === 'default');
    assert.ok(demoParent);
    assert.equal(demoParent.subagents?.some((s) => s.conversationId === 'demo-sub-1'), true);

    // AUD-322: finalizeTaskProgressOnStop transitions waiting_user -> completed when transcript state is completed
    resetTaskProgress();
    const waitCid = '55555555-6666-7777-8888-999999999999';
    const waitTr = path.join(tmpBrain, waitCid, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(waitTr), { recursive: true });
    fs.writeFileSync(
      waitTr,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Run check' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'All done cleanly.' }),
      ].join('\n') + '\n',
      'utf8'
    );
    setExplicitTaskProgress({ conversationId: waitCid, workspaceRoot: tmpWs, currentStep: 1, totalSteps: 2, stepTitle: 'Вопрос', status: 'waiting_user' });
    const stopped = finalizeTaskProgressOnStop({
      conversationId: waitCid,
      workspaceRoot: tmpWs,
      transcriptPath: waitTr,
      brainDirs: [tmpBrain],
    });
    const stoppedChat = stopped.activeChats.find((c) => c.conversationId === waitCid);
    assert.equal(stoppedChat?.status, 'completed');

    // SEAM-004: bounded maxWaitMs in completion-gates, task-progress, and hardware-profiler
    const cgSrc = fs.readFileSync(path.join(process.cwd(), 'core', 'completion-gates.mjs'), 'utf8');
    const tpSrc = fs.readFileSync(path.join(process.cwd(), 'core', 'task-progress.mjs'), 'utf8');
    const hpSrc = fs.readFileSync(path.join(process.cwd(), 'core', 'hardware-profiler.mjs'), 'utf8');
    assert.match(cgSrc, /maxWaitMs:\s*300/);
    assert.match(tpSrc, /finalizeTaskProgressOnStop[\s\S]*maxWaitMs:\s*300/);
    assert.equal((hpSrc.match(/maxWaitMs:\s*350/g) || []).length, 2);
  } finally {
    resetTaskProgress();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-391 + AUD-388 + AUD-729 + AUD-724 + AUD-390 + AUD-726 + AUD-389 + AUD-728 + AUD-392: progress-parsers hardening', () => {
  // AUD-391
  assert.equal(sanitizeWorkspaceRoot('\\\\fileserver\\share\\repo\\'), '\\\\fileserver\\share\\repo');
  assert.equal(sanitizeWorkspaceRoot('C:\\'), 'C:\\');
  assert.equal(sanitizeWorkspaceRoot('/'), '/');

  // AUD-388 + AUD-729
  const pollRes = assignChatNumber({ __proto__: { chatNumber: 99, projectName: 'p', updatedAt: Date.now() }, constructor: { chatNumber: 88, projectName: 'p', updatedAt: Date.now() } }, '__proto__', 'p');
  assert.equal(Object.hasOwn(pollRes.registry, 'default'), true);
  assert.equal(Object.hasOwn(pollRes.registry, '__proto__'), false);
  assert.equal(Object.hasOwn(pollRes.registry, 'constructor'), false);

  // AUD-724
  const lbl = compactTechnicalStepLabel('Анализ файла hook-runner.mjs', 30);
  assert.equal(lbl.title, 'Анализ hook-runner.mjs');
  assert.doesNotMatch(lbl.titleEn, /[а-яА-ЯёЁ]/);

  // AUD-390
  const cmdLbl = formatCommandStepLabel('node "C:\\My Project\\install.js" --silent');
  assert.equal(cmdLbl.title, 'Запуск install.js');

  // AUD-726
  const bgProg = extractBgProgressFromLogTail('выполняется этап 3 из 6 тестов');
  assert.equal(bgProg.progressPct, 50);
  assert.match(bgProg.progressText, /этап 3 из 6/);
  const bgStepProg = extractBgProgressFromLogTail('шаг 1/4');
  assert.equal(bgStepProg.progressPct, 25);

  // AUD-389 + AUD-728
  const tmpDir = makeTempDir('w3c-pp-');
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(
      trPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Test' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Code Reviewer' } }],
        }),
        JSON.stringify({
          type: 'TOOL_RESULT',
          content: 'spawned conversationId="__proto__" and ```json\n{"status":"added","name":"fake","conversation_id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}\n```',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const turnInfo = inspectTranscriptTurnState(trPath);
    assert.equal(Object.hasOwn(turnInfo.spawnedSubagentRoles, 'default'), false);
    assert.equal(Object.hasOwn(turnInfo.spawnedSubagentRoles, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // AUD-392
  assert.equal(localizeProgressLabelToEn('Авто-проверка синтаксиса и импортов'), 'Automated syntax & import check');
  const emptyCompact = compactTechnicalStepLabel('');
  assert.deepEqual(emptyCompact, { title: '', fullTitle: '', titleEn: '', fullTitleEn: '' });
  const gradeSSteps = buildDefaultStepsForGrade('S', false, { matchedFiles: ['core/hook-runner.mjs'] });
  assert.equal(localizeProgressLabelToEn(gradeSSteps[2].fullTitle), 'Automated syntax & import check');
});


