import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle, SUITE_CACHE_DIR } from './helpers/router-test-env.mjs';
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
  const hookSrc = fs.readFileSync(path.join(process.cwd(), 'core', 'hook-runner.mjs'), 'utf8');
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
    assert.equal(lastSample.tier, 'hydrogen', 'Unknown tier must fall back to hydrogen, not unknown');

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
  const matrix = { breadth: 'wide', depth: 'integrated', riskMode: 'critical_blast', isHighBlast: true };
  const res = evaluateSelectorMatchForTask({
    modelProfile: hydroHigh,
    grade: 'L',
    matrix2D: matrix,
    state: { strategy: 'balanced', subscriptionTier: 'pro' },
  });
  assert.equal(res.match, 'optimal');
  assert.match(res.recommendedRu, /^Orchestrator \(Neon · Высокий\/XHigh\) или Neon · Высокий\/XHigh/);
  assert.match(res.recommendedEn, /^Orchestrator \(Neon · High\/XHigh\) or Neon · High\/XHigh/);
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

