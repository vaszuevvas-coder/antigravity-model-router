/**
 * @file pre-invocation.mjs
 * @description PreInvocation hook handler for The Tunnel v4.14.6.
 * Resolves 3D triage signals, RAM/semantic hints, UI/spec/pre-task gates,
 * and assembles the cache-aligned ephemeral context injection.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { safeReadJsonSync, updateJsonAtomicSync } from '../safe-json.mjs';
import { pruneObjectMapByTimestamp } from '../cache-dir.mjs';
import { isGpuChatEnabled, isGpuEmbedEnabled, isGpuModelDisabled } from '../gpu/gpu-shared-state.mjs';
import {
  HAS_EXPLICIT_CODE_ANCHOR_RE,
  MAX_TURN_ENTRIES,
  MODEL_SWITCH_PAUSE_REPLY_RE,
  TURN_ENTRY_TTL_MS,
  WAVE_LEASE_PROMPT_RE,
  applyHookProfileOverrides,
  consumePostCommandHints,
  consumeReadBatchAdvisory,
  detectSystemWakeupOrPlanReview,
  extractUserInput,
  extractWorkspacePath,
  getCacheDir,
  hookDeps,
  loadDepsByNames,
  queryRamDaemon,
  resolvePrefixStabilityConvoId,
  resolveTaskProgressWorkspace,
  resolveUserLanguage,
} from './hook-context.mjs';
import {
  buildCacheAlignedInjection,
  buildContextFillFooterHint,
  buildLocalScoutDirective,
  buildStaticSessionStartHeader,
  buildZeroTokenUserBadgeStep,
  resolveActiveWorkflowWaveLease,
} from './hook-pure-helpers.mjs';

const PLAN_HANDOFF_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Resolves initial turn metadata, swarm role, active model profile, workflow wave lease,
 * first-step deduplication state, required lazy dependencies, and Circuit Breaker status.
 * @param {object} payload
 * @param {object} rawState
 * @returns {Promise<object>}
 */
async function resolveTriageSignals(payload, rawState) {
  const state = applyHookProfileOverrides(rawState);
  const wsPath = extractWorkspacePath(payload);
  const userInput = extractUserInput(payload);

  await loadDepsByNames(['swarmController', 'modelProfileMod']);

  const swarmCtx = hookDeps.swarmController?.detectSwarmExecutionRole
    ? hookDeps.swarmController.detectSwarmExecutionRole(payload)
    : {
        role: 'standalone',
        workerKind: '',
        explicitSwarmRequest: false,
        hasQuotaSignal: false,
        isolationKey: String(payload.conversationId || 'default'),
      };
  const swarmBaseState = hookDeps.swarmController?.applySwarmWorkerStateOverrides
    ? hookDeps.swarmController.applySwarmWorkerStateOverrides(state, swarmCtx)
    : state;
  const convoId = swarmCtx.isolationKey || String(payload.conversationId || 'default');
  let activeModelProfile = hookDeps.modelProfileMod?.resolveActiveModelProfile
    ? hookDeps.modelProfileMod.resolveActiveModelProfile({
        modelName: payload.modelName || '',
        userInput,
        transcriptPath: payload.transcriptPath || '',
        conversationId: payload.conversationId || '',
      })
    : null;

  // Lock-free turn deduplication read; persisted once at the end of first-step assembly
  let isFirstStepOfTurn = Boolean(payload._forceFullPreInvocation);
  let prevTurnSnapshot = null;
  let turnHash = '';
  const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
  const cachedTurns = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false });
  const cachedPrev = (cachedTurns?.turns && Object.hasOwn(cachedTurns.turns, convoId))
    ? cachedTurns.turns[convoId]
    : null;
  const leasePromptMatch = WAVE_LEASE_PROMPT_RE.exec(userInput || '');
  const candidateLeaseToken = leasePromptMatch?.[1] || cachedPrev?.workflowLeaseToken || '';
  const activeWaveLease = candidateLeaseToken
    ? resolveActiveWorkflowWaveLease({ wsPath, expectedToken: candidateLeaseToken })
    : null;
  const baseState = activeWaveLease
    ? {
        ...swarmBaseState,
        confirmBeforeRun: false,
        uiDesignPreviewGate: false,
        showBadge: false,
      }
    : swarmBaseState;

  if (userInput.trim() && !payload._forceFullPreInvocation) {
    turnHash = createHash('sha1').update(`${convoId}::${userInput.trim()}`).digest('hex').slice(0, 16);
    const now = Date.now();
    const isApprovedActiveTurn = Boolean(cachedPrev?.askQuestionCalled || cachedPrev?.planHandedOff);
    const turnTtlMs = isApprovedActiveTurn ? 2 * 60 * 60 * 1000 : 10 * 60 * 1000;
    if (cachedPrev && cachedPrev.hash === turnHash && (now - (cachedPrev.ts || 0) < turnTtlMs)) {
      isFirstStepOfTurn = false;
      prevTurnSnapshot = cachedPrev;
    } else {
      isFirstStepOfTurn = true;
    }
  } else if (!payload._forceFullPreInvocation) {
    // Subagent continuation or tool-result step with empty userInput: reuse prior snapshot without first-step banners
    if (cachedPrev) {
      prevTurnSnapshot = cachedPrev;
    }
  }

  const { isPlanReview: detectedPlanReview, isBackgroundWakeup } = detectSystemWakeupOrPlanReview(payload, userInput);
  const isCachedPrevFresh = Boolean(
    cachedPrev &&
    Number.isFinite(Number(cachedPrev.ts)) &&
    (Date.now() - Number(cachedPrev.ts) < PLAN_HANDOFF_TTL_MS)
  );
  const isShortApprovalWhenHandedOff = Boolean(
    isCachedPrevFresh &&
    cachedPrev?.planHandedOff &&
    /^(?:[1-3]|да|ок|ok|yes|go|пуск|продолжай)$/i.test(userInput.trim())
  );
  const shouldCoerceOrchestrator = Boolean(
    detectedPlanReview ||
    (
      isCachedPrevFresh &&
      (cachedPrev?.planHandedOff || cachedPrev?.isPlanReview) &&
      (!isFirstStepOfTurn || isBackgroundWakeup || isShortApprovalWhenHandedOff)
    )
  );

  if (
    activeModelProfile &&
    !activeModelProfile.isOrchestrator &&
    (activeModelProfile.isNeon || activeModelProfile.isCarbon) &&
    shouldCoerceOrchestrator &&
    typeof hookDeps.modelProfileMod?.normalizeModelProfile === 'function'
  ) {
    activeModelProfile = hookDeps.modelProfileMod.normalizeModelProfile(`Orchestrator ${activeModelProfile.rawName}`);
  }

  await loadDepsByNames(
    isFirstStepOfTurn
      ? [
          'circuitBreaker',
          'autoVerifierMod',
          'historyCompactor',
          'toolPruner',
          'bayesianRouter',
          'executionTracker',
          'skillCrystallizer',
          'sessionHandoff',
          'localGpuMod',
          'repoMapper',
          'taskProgress',
        ]
      : [
          'circuitBreaker',
          'autoVerifierMod',
          'historyCompactor',
          'executionTracker',
          'skillCrystallizer',
          'taskProgress',
        ]
  );

  // 1. Thrashing Circuit Breaker check
  let circuitAlert = '';
  if (baseState.circuitBreaker !== false && hookDeps.circuitBreaker?.getCircuitState) {
    try {
      const cb = hookDeps.circuitBreaker.getCircuitState({ workspaceRoot: wsPath, conversationId: convoId });
      if (cb && cb.status === 'TRIPPED') {
        circuitAlert = `🛑 [CIRCUIT BREAKER TRIPPED] ${cb.reason}. Stop blind retries; switch approach or escalate to Pro.`;
      }
    } catch (err) {
      console.error('[hook] Circuit Breaker check failed in PreInvocation:', err);
    }
  }

  return {
    payload,
    state,
    baseState,
    wsPath,
    userInput,
    swarmCtx,
    convoId,
    activeModelProfile,
    turnFile,
    cachedPrev,
    activeWaveLease,
    isFirstStepOfTurn,
    prevTurnSnapshot,
    turnHash,
    detectedPlanReview,
    isBackgroundWakeup,
    isCachedPrevFresh,
    isShortApprovalWhenHandedOff,
    circuitAlert,
  };
}

/**
 * Collects early RAM daemon Gold Context, warm semantic skills/triage, Project Passport,
 * domain/tool pruning, preliminary scope, Bayesian target fragility, and quota status.
 * @param {object} triage
 * @returns {Promise<object>}
 */
async function collectRamAndSemanticHints(triage) {
  const {
    payload,
    baseState,
    wsPath,
    userInput,
    swarmCtx,
    activeModelProfile,
    isBackgroundWakeup,
  } = triage;

  const effectiveState = { ...baseState };
  const isBoardWakeup =
    isBackgroundWakeup ||
    /^(?:\[board\]\s+the latest message is #\d+|\[Message\]\s+timestamp=.*\[swarm\])/i.test(userInput.trim());

  let ramGoldLoaded = false;
  let goldContextHint = '';
  let bayesianHint = '';
  let pruningResult = null;
  let semanticFiles = [];
  let semanticSkills = [];
  let skillIndexWarm = false;
  let semanticTriage = null;

  // 1.9. Early single-shot RAM + warm GPU index query (<190ms): Hybrid Gold Context, semantic files/skills, semanticTriage
  const preIntentSignals =
    typeof hookDeps.toolPruner?.detectPromptIntentSignals === 'function'
      ? hookDeps.toolPruner.detectPromptIntentSignals(userInput)
      : null;
  const skipLocalReconForExternalReview = Boolean(preIntentSignals?.isExternalUrlReview);

  if (
    baseState.ramCacheEnabled !== false &&
    !skipLocalReconForExternalReview &&
    userInput.trim().length >= 8 &&
    wsPath &&
    !isBoardWakeup &&
    !/^(?:\[plan review(?:\s+due)?\]|A1\s*:)/i.test(userInput.trim())
  ) {
    try {
      const preConvoId = swarmCtx?.isolationKey || payload.conversationId || 'default';
      const ramPreRes = await queryRamDaemon('/hook/pre-invocation', { wsPath, query: userInput, convoId: preConvoId }, 260);
      if (Array.isArray(ramPreRes?.semanticFiles)) {
        semanticFiles = ramPreRes.semanticFiles;
      }
      if (Array.isArray(ramPreRes?.semanticSkills)) {
        semanticSkills = ramPreRes.semanticSkills;
      }
      if (typeof ramPreRes?.skillIndexWarm === 'boolean') {
        skillIndexWarm = ramPreRes.skillIndexWarm;
      }
      if (ramPreRes?.semanticTriage && ramPreRes.semanticTriage.ok) {
        semanticTriage = ramPreRes.semanticTriage;
      }
      if (baseState.zeroTurnSlices !== false && userInput.trim().length >= 10 && ramPreRes?.ok && ramPreRes.goldContextHint) {
        goldContextHint = ramPreRes.goldContextHint;
        ramGoldLoaded = true;
      } else if (!ramGoldLoaded && baseState.ramSotaEngines !== false && ramPreRes?.repairKvHint) {
        goldContextHint = ramPreRes.repairKvHint;
      }
    } catch {}
  }

  if (
    !skillIndexWarm &&
    !skipLocalReconForExternalReview &&
    isGpuEmbedEnabled(baseState) &&
    userInput.trim().length >= 8 &&
    !isBoardWakeup &&
    !/^(?:\[plan review(?:\s+due)?\]|A1\s*:)/i.test(userInput.trim()) &&
    typeof hookDeps.localGpuMod?.peekWarmSemanticSkills === 'function'
  ) {
    try {
      const directSkillRes = await hookDeps.localGpuMod.peekWarmSemanticSkills(userInput, { timeoutMs: 180, wsAbsRoot: wsPath });
      if (Array.isArray(directSkillRes?.semanticSkills)) {
        semanticSkills = directSkillRes.semanticSkills;
      }
      skillIndexWarm = Boolean(directSkillRes?.skillIndexWarm);
    } catch {}
  }

  // 1.95. Preliminary domain classification & target file fragility (Bayesian v2 + File Fragility -> 2D Depth Boost)
  let projectPassport = null;
  if (wsPath && hookDeps.sessionHandoff?.getOrBuildProjectPassport) {
    try {
      projectPassport = hookDeps.sessionHandoff.getOrBuildProjectPassport(wsPath, { createDir: false });
    } catch {}
  }
  if (hookDeps.toolPruner && typeof hookDeps.toolPruner.classifyTaskAndPruneTools === 'function') {
    try {
      pruningResult = hookDeps.toolPruner.classifyTaskAndPruneTools(userInput, effectiveState, {
        wsPath,
        repoMapper: hookDeps.repoMapper,
        semanticSkills,
        skillIndexWarm,
        projectPassport,
      });
    } catch (err) {
      console.error('[hook] classifyTaskAndPruneTools failed:', err);
    }
  }

  let preScope = null;
  if (hookDeps.toolPruner && typeof hookDeps.toolPruner.estimateCodebaseScope === 'function') {
    try {
      preScope = hookDeps.toolPruner.estimateCodebaseScope(userInput, {
        wsPath,
        repoMapper: hookDeps.repoMapper,
        semanticFiles,
      });
    } catch {}
  }

  if (
    !semanticTriage &&
    !skipLocalReconForExternalReview &&
    Boolean(baseState.gpuEnabled) &&
    baseState.gpuSemanticSearch !== false &&
    userInput.trim().length >= 10 &&
    !isBoardWakeup &&
    !/^(?:\[plan review(?:\s+due)?\]|A\d+\s*:)/i.test(userInput.trim())
  ) {
    try {
      const [semMod] = await loadDepsByNames(['semanticTriage']);
      if (typeof semMod?.peekWarmSemanticTriage === 'function') {
        semanticTriage = await semMod.peekWarmSemanticTriage(userInput, {
          cfgOverride: baseState,
          embedTimeoutMs: 160,
          llmTimeoutMs: 450,
          allowGreyZoneLlm: true,
          requireWarmLlm: true,
        });
      }
    } catch {}
  }

  let fragilityDepthBoost = 0;
  let fragilitySummary = null;
  const prelimRouting =
    typeof hookDeps.toolPruner?.classifyPreliminaryRoutingFlags === 'function'
      ? hookDeps.toolPruner.classifyPreliminaryRoutingFlags(userInput, preScope, { semanticTriage })
      : {
          prelimGrade: 'M',
          isRoutineOrEditor: false,
          isReadOnlyQuestion: Boolean(preScope?.signals?.isReadOnlyQuestion),
        };
  if (
    baseState.bayesianRouter !== false &&
    hookDeps.bayesianRouter &&
    !preScope?.signals?.isReadOnlyQuestion &&
    !prelimRouting.isReadOnlyQuestion &&
    !prelimRouting.isRoutineOrEditor &&
    prelimRouting.prelimGrade !== 'S' &&
    Array.isArray(preScope?.matchedFiles) &&
    preScope.matchedFiles.length > 0 &&
    typeof hookDeps.bayesianRouter.evaluateTargetsFragility === 'function'
  ) {
    try {
      const fragSummary = hookDeps.bayesianRouter.evaluateTargetsFragility({
        matchedFiles: preScope.matchedFiles,
        domain: pruningResult?.domain || 'general',
        workspaceRoot: wsPath,
        modelTier: activeModelProfile?.plannerTier || activeModelProfile?.tier || '',
        grade: prelimRouting.prelimGrade || 'M',
        lang: resolveUserLanguage(baseState),
        isRoutineOrEditor: Boolean(prelimRouting.isRoutineOrEditor),
        subscriptionTier: baseState.subscriptionTier || '',
      });
      fragilitySummary = fragSummary || null;
      fragilityDepthBoost = Number(fragSummary?.depthBoost || 0);
      if (fragSummary?.formattedHint) {
        bayesianHint = fragSummary.formattedHint;
      }
    } catch (err) {
      console.error('[hook] evaluateTargetsFragility failed in PreInvocation:', err);
    }
  }

  let quotaPacerStatus = '';
  if (effectiveState.quotaPacerEnabled !== false && hookDeps.quotaPacerMod) {
    try {
      const qSnap =
        typeof hookDeps.quotaPacerMod.getQuotaPacerSummary === 'function'
          ? hookDeps.quotaPacerMod.getQuotaPacerSummary({ subscriptionTier: effectiveState.subscriptionTier })
          : typeof hookDeps.quotaPacerMod.getQuotaStatus === 'function'
            ? hookDeps.quotaPacerMod.getQuotaStatus({ subscriptionTier: effectiveState.subscriptionTier })
            : null;
      quotaPacerStatus = qSnap?.status || qSnap?.level || qSnap?.pressure || '';
    } catch {}
  }

  return {
    effectiveState,
    isBoardWakeup,
    skipLocalReconForExternalReview,
    semanticFiles,
    semanticSkills,
    skillIndexWarm,
    semanticTriage,
    goldContextHint,
    ramGoldLoaded,
    pruningResult,
    preScope,
    fragilityDepthBoost,
    fragilitySummary,
    bayesianHint,
    quotaPacerStatus,
  };
}

/**
 * Evaluates 3D grade, Pre-Task/UI/Spec gates, Lean/Terse overrides, Auto-Spec pivot,
 * task progress, Swarm routing, GPU advice, Local Scout, handoff/blackboard recording,
 * Gold Context filtering/fallback (first step), or Post-Scout carry-over & quota signal (follow-up step).
 * @param {object} triage
 * @param {object} hints
 * @returns {Promise<object>}
 */
async function evaluateUiAndSpecGates(triage, hints) {
  const {
    payload,
    state,
    baseState,
    wsPath,
    userInput,
    swarmCtx,
    convoId,
    activeModelProfile,
    turnFile,
    cachedPrev,
    activeWaveLease,
    isFirstStepOfTurn,
    prevTurnSnapshot,
    turnHash,
    detectedPlanReview,
    isCachedPrevFresh,
    isShortApprovalWhenHandedOff,
    circuitAlert,
  } = triage;

  let thinkingBudgetHint = '';
  let goldContextHint = hints.goldContextHint;
  let budgetGrade = 'M';
  let outerReadOnlyQuestion = false;
  let isContinuationMetaTurn = false;
  let matchedRepoFiles = [];
  let pendingTurnEntry = null;

  if (isFirstStepOfTurn) {
    const {
      effectiveState,
      isBoardWakeup,
      skipLocalReconForExternalReview,
      semanticFiles,
      semanticTriage,
      ramGoldLoaded,
      pruningResult,
      preScope,
      fragilityDepthBoost,
      fragilitySummary,
      quotaPacerStatus,
    } = hints;

    let matchedRepoFilesCount = 0;
    let subsystemHits = 0;
    let isReadOnlyQuestion = false;
    let isPlanReviewTurn = detectedPlanReview;
    isContinuationMetaTurn = isBoardWakeup || isPlanReviewTurn || isShortApprovalWhenHandedOff;

    const generatedTurnId = turnHash ? `turn_${Date.now()}_${turnHash.slice(0, 8)}` : '';
    const cleanTurnLabel = userInput.trim().replace(/\s+/g, ' ').slice(0, 90);
    pendingTurnEntry = turnHash
      ? {
          hash: turnHash,
          turnId: generatedTurnId,
          turnLabel: cleanTurnLabel,
          lastUserPrompt: userInput.slice(0, 500),
          ts: Date.now(),
          wasReadOnly: false,
          askQuestionCalled: false,
          modelSwitchPending: false,
          preTaskGateRequired: activeWaveLease ? false : null,
          workflowLeaseId: activeWaveLease?.leaseId || '',
          workflowLeaseToken: activeWaveLease?.token || '',
          editGateWarned: false,
          planHandedOff: false,
          proposedGrade: null,
          selectorWarned: false,
          boilerplateWarned: false,
          carryOverSent: false,
        }
      : null;

    // 2. Cognitive AI Autopilot v4.14.6 (3D Breadth × Depth × Risk matrix + unthrottled EN thinking on Gemini 4)
    if (
      baseState.thinkingLimiter !== false &&
      hookDeps.toolPruner &&
      typeof hookDeps.toolPruner.estimateTaskGradeAndThinkingBudget === 'function'
    ) {
      try {
        const budgetRes = hookDeps.toolPruner.estimateTaskGradeAndThinkingBudget(userInput, effectiveState, {
          wsPath,
          repoMapper: hookDeps.repoMapper,
          modelProfile: activeModelProfile,
          semanticFiles,
          semanticTriage,
          fragilityDepthBoost,
          fragilitySummary,
          quotaPacerStatus,
          circuitBreakerStatus: Boolean(circuitAlert),
          precomputedScope: preScope,
          prevTurnGrade: cachedPrev?.grade || null,
          prevTurnMatrix: cachedPrev?.matrix2D || null,
          prevAskQuestionCalled: cachedPrev && typeof cachedPrev.askQuestionCalled === 'boolean' ? cachedPrev.askQuestionCalled : undefined,
          prevWasReadOnly: Boolean(cachedPrev?.wasReadOnly),
          prevProposedGrade: cachedPrev?.proposedGrade || null,
          prevModelSwitchPending: Boolean(cachedPrev?.modelSwitchPending),
        });
        thinkingBudgetHint = budgetRes?.budgetHint || budgetRes?.formattedHint || budgetRes?.hint || '';
        matchedRepoFiles = budgetRes?.scope?.matchedFiles || [];
        matchedRepoFilesCount = matchedRepoFiles.length;
        subsystemHits = Number(budgetRes?.subsystemHits || 0);
        isReadOnlyQuestion = Boolean(budgetRes?.isReadOnlyQuestion);
        outerReadOnlyQuestion = isReadOnlyQuestion;
        if (budgetRes?.isPlanReview) isPlanReviewTurn = true;
        const isPauseModelSwitchInput = MODEL_SWITCH_PAUSE_REPLY_RE.test(userInput);
        const preserveModelSwitchPause =
          isPauseModelSwitchInput ||
          Boolean(cachedPrev?.modelSwitchPending && !budgetRes?.isApprovalFollowUp && /^A\d+\s*:/i.test(userInput.trim()));
        if (preserveModelSwitchPause) {
          isContinuationMetaTurn = false;
        } else {
          isContinuationMetaTurn = Boolean(
            isContinuationMetaTurn ||
            isBoardWakeup ||
            isPlanReviewTurn ||
            budgetRes?.isApprovalFollowUp ||
            /^(?:\[plan review(?:\s+due)?\]|A\d+\s*:)/i.test(userInput.trim())
          );
        }
        if (budgetRes?.grade) {
          budgetGrade = budgetRes.grade;
        }
        const selEval = budgetRes?.selectorEval || null;
        const matrix2D = budgetRes?.matrix2D || null;
        const preservePlanHandoff = Boolean(
          !preserveModelSwitchPause &&
          isCachedPrevFresh &&
          cachedPrev?.planHandedOff &&
          (isContinuationMetaTurn || isPlanReviewTurn)
        );
        if (preserveModelSwitchPause) {
          const fallbackRec = cachedPrev?.selectorRecommended || selEval?.recommendedRu || '';
          const fallbackRecEn = cachedPrev?.selectorRecommendedEn || selEval?.recommendedEn || '';
          pendingTurnEntry = {
            ...(pendingTurnEntry || { hash: turnHash || '', ts: Date.now(), editGateWarned: false, selectorWarned: false, boilerplateWarned: false, carryOverSent: false }),
            grade: (cachedPrev?.grade && cachedPrev.grade !== 'S') ? cachedPrev.grade : (budgetGrade || 'M'),
            wasReadOnly: false,
            proposedGrade: (cachedPrev?.proposedGrade && cachedPrev.proposedGrade !== 'S') ? cachedPrev.proposedGrade : (budgetGrade || 'M'),
            matrix2D: matrix2D || cachedPrev?.matrix2D || null,
            isDeepAuditOrArch: Boolean(matrix2D?.isDeepAuditOrArch || cachedPrev?.isDeepAuditOrArch),
            isPlanReview: false,
            preTaskGateRequired: true,
            askQuestionCalled: false,
            modelSwitchPending: true,
            editGateWarned: Boolean(cachedPrev?.editGateWarned),
            planHandedOff: false,
            selectorWarned: Boolean(cachedPrev?.selectorWarned),
            boilerplateWarned: Boolean(cachedPrev?.boilerplateWarned),
            selectorMatch: cachedPrev?.selectorMatch || selEval?.match || 'optimal',
            selectorCurrent: cachedPrev?.selectorCurrent || selEval?.currentDisplayRu || '',
            selectorCurrentEn: cachedPrev?.selectorCurrentEn || selEval?.currentDisplayEn || '',
            selectorRecommended: fallbackRec,
            selectorRecommendedEn: fallbackRecEn,
            selectorTip: cachedPrev?.selectorTip || selEval?.tipRu || '',
          };
        } else if (isReadOnlyQuestion && !isContinuationMetaTurn && !preservePlanHandoff) {
          if (pendingTurnEntry) {
            const rawMatrixGrade = budgetRes?.matrix3D?.grade;
            const resolvedProposedGrade =
              (rawMatrixGrade && rawMatrixGrade !== 'S' ? rawMatrixGrade : null) ||
              (preScope?.grade && preScope.grade !== 'S' ? preScope.grade : null) ||
              (cachedPrev?.proposedGrade && cachedPrev.proposedGrade !== 'S' ? cachedPrev.proposedGrade : null) ||
              (cachedPrev?.grade && cachedPrev.grade !== 'S' ? cachedPrev.grade : null) ||
              'M';
            pendingTurnEntry = {
              ...pendingTurnEntry,
              grade: 'S',
              wasReadOnly: true,
              askQuestionCalled: false,
              modelSwitchPending: false,
              preTaskGateRequired: false,
              isPlanReview: Boolean(isPlanReviewTurn),
              editGateWarned: false,
              planHandedOff: false,
              proposedGrade: resolvedProposedGrade,
              matrix2D,
              isDeepAuditOrArch: false,
              selectorMatch: 'optimal',
              selectorTip: '',
            };
          }
        } else {
          const preTaskGateRequired = Boolean(
            effectiveState.confirmBeforeRun !== false &&
            !isContinuationMetaTurn &&
            !preservePlanHandoff &&
            (
              budgetRes?.requiresTwoPhaseGate ||
              /\[Pre-Task Gate: ON|\[Two-Phase Plan Gate/.test(thinkingBudgetHint) ||
              /\[UI\/UX Design Preview Gate\]/.test(pruningResult?.allowedHint || '')
            )
          );
          const answeredStructuredAsk = /^A\d+\s*:/i.test(userInput.trim()) && !isPauseModelSwitchInput;
          const preservedGrade = (preservePlanHandoff || isPlanReviewTurn) && cachedPrev?.grade && cachedPrev.grade !== 'S'
            ? cachedPrev.grade
            : (budgetGrade || cachedPrev?.grade || 'M');
          pendingTurnEntry = {
            ...(pendingTurnEntry || { hash: turnHash || '', ts: Date.now(), wasReadOnly: false, askQuestionCalled: false, preTaskGateRequired: false, isPlanReview: false, editGateWarned: false, planHandedOff: false, proposedGrade: null, selectorWarned: false, boilerplateWarned: false, carryOverSent: false }),
            grade: preservedGrade,
            wasReadOnly: false,
            proposedGrade: (preservePlanHandoff || isPlanReviewTurn) && cachedPrev?.proposedGrade && cachedPrev.proposedGrade !== 'S'
              ? cachedPrev.proposedGrade
              : (budgetGrade || cachedPrev?.proposedGrade || 'M'),
            matrix2D: matrix2D || cachedPrev?.matrix2D || null,
            isDeepAuditOrArch: Boolean(matrix2D?.isDeepAuditOrArch),
            isPlanReview: Boolean(isPlanReviewTurn),
            preTaskGateRequired: (isPlanReviewTurn || preservePlanHandoff) ? false : preTaskGateRequired,
            askQuestionCalled: (isPlanReviewTurn || preservePlanHandoff)
              ? true
              : (isContinuationMetaTurn ? Boolean(cachedPrev?.askQuestionCalled || budgetRes?.isApprovalFollowUp || answeredStructuredAsk) : false),
            modelSwitchPending: Boolean(!isContinuationMetaTurn && !isPlanReviewTurn && !preservePlanHandoff && budgetRes?.modelSwitchSplitTurn),
            editGateWarned: isContinuationMetaTurn ? Boolean(cachedPrev?.editGateWarned) : false,
            planHandedOff: Boolean(preservePlanHandoff || (isCachedPrevFresh && isContinuationMetaTurn && cachedPrev?.planHandedOff)),
            selectorWarned: isContinuationMetaTurn ? Boolean(cachedPrev?.selectorWarned) : false,
            boilerplateWarned: isContinuationMetaTurn ? Boolean(cachedPrev?.boilerplateWarned) : false,
            selectorMatch: selEval?.match || 'optimal',
            selectorCurrent: selEval?.currentDisplayRu || '',
            selectorCurrentEn: selEval?.currentDisplayEn || '',
            selectorRecommended: selEval?.recommendedRu || '',
            selectorRecommendedEn: selEval?.recommendedEn || '',
            selectorTip: selEval?.tipRu || '',
          };
        }
      } catch (err) {
        console.error('[hook] estimateTaskGradeAndThinkingBudget failed in PreInvocation:', err);
      }
    } else if (pendingTurnEntry) {
      const preservePlanHandoff = Boolean(cachedPrev?.planHandedOff && (isContinuationMetaTurn || isPlanReviewTurn));
      pendingTurnEntry = {
        ...pendingTurnEntry,
        grade: cachedPrev?.grade || 'M',
        wasReadOnly: false,
        proposedGrade: cachedPrev?.proposedGrade || cachedPrev?.grade || 'M',
        isPlanReview: Boolean(isPlanReviewTurn),
        preTaskGateRequired: false,
        askQuestionCalled: Boolean(isPlanReviewTurn || preservePlanHandoff || (isContinuationMetaTurn && cachedPrev?.askQuestionCalled)),
        modelSwitchPending: Boolean(cachedPrev?.modelSwitchPending && !isPlanReviewTurn && !preservePlanHandoff),
        planHandedOff: preservePlanHandoff,
      };
    }
    if (pendingTurnEntry && pendingTurnEntry.preTaskGateRequired === null) {
      pendingTurnEntry.preTaskGateRequired = false;
    }

    if (hookDeps.toolPruner?.resolveLeanMode && hookDeps.toolPruner?.resolveTerseMode) {
      try {
        const effLean = hookDeps.toolPruner.resolveLeanMode(userInput, effectiveState);
        const curLean = typeof effectiveState?.leanMode === 'string' ? effectiveState.leanMode.trim().toLowerCase() : 'full';
        if (effLean !== curLean) {
          const leanDir = effLean === 'off'
            ? '- Lean Senior (off): prompt override deactivated minimal-diff ladder for this turn.'
            : hookDeps.toolPruner.buildLeanModeDirective?.(effLean);
          if (leanDir) {
            thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${leanDir}` : leanDir;
          }
        }
        const effTerse = hookDeps.toolPruner.resolveTerseMode(userInput, effectiveState);
        const curTerse = typeof effectiveState?.terseMode === 'string' ? effectiveState.terseMode.trim().toLowerCase() : 'off';
        if (effTerse !== curTerse) {
          const terseDir = effTerse === 'off'
            ? '- Controlled Brevity (off): prompt override restored standard prose style.'
            : hookDeps.toolPruner.buildTerseModeDirective?.(effTerse);
          if (terseDir) {
            thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${terseDir}` : terseDir;
          }
        }
      } catch {}
    }

    const effAutoSpecMode = hookDeps.toolPruner?.resolveAutoSpecMode
      ? hookDeps.toolPruner.resolveAutoSpecMode(userInput, effectiveState)
      : (typeof effectiveState?.autoSpecMode === 'string' ? effectiveState.autoSpecMode.trim().toLowerCase() : 'auto');
    const hasExplicitSpecOverride = /(?:^|\s)\/(?:spec|autospec\s+always)\b/i.test(userInput);
    if (!isReadOnlyQuestion && (!isContinuationMetaTurn || hasExplicitSpecOverride) && hookDeps.toolPruner?.compileVoiceOrLongRuPromptPivot) {
      try {
        const pivot = hookDeps.toolPruner.compileVoiceOrLongRuPromptPivot(userInput, {
          wsPath,
          repoMapper: hookDeps.repoMapper,
          forceAlways: effAutoSpecMode === 'always',
        });
        if (pivot?.triggered && pivot.formattedPivot) {
          thinkingBudgetHint = thinkingBudgetHint
            ? `${thinkingBudgetHint}\n${pivot.formattedPivot}`
            : pivot.formattedPivot;
        }
      } catch {}
    }

    // 2.4. Auto-initialize or resume task progress stages for panel status bar
    if (swarmCtx.role === 'standalone' || swarmCtx.role === 'coordinator') {
      try {
        if (hookDeps.taskProgress?.initTaskProgressFromPrompt) {
          hookDeps.taskProgress.initTaskProgressFromPrompt({
            conversationId: String(payload.conversationId || 'default'),
            workspaceRoot: resolveTaskProgressWorkspace(payload),
            transcriptPath: payload.transcriptPath || '',
            userPrompt: userInput,
            grade: budgetGrade || 'M',
            matchedFilesCount: matchedRepoFilesCount,
            matchedFiles: Array.isArray(matchedRepoFiles) ? matchedRepoFiles.slice(0, 6) : [],
            domain: pruningResult?.domain || '',
            isReadOnlyQuestion: isPlanReviewTurn ? false : isReadOnlyQuestion,
            resumeIfWaiting: isContinuationMetaTurn,
            isPlanReview: isPlanReviewTurn,
            isOrchestratorMode: Boolean(activeModelProfile?.isOrchestrator),
          });
        }
      } catch {}
    }

    // 2.5. Adaptive native Swarm controller (Swarm Auto-Tiering, Worker Guard & Quota Failover)
    if (hookDeps.swarmController?.evaluateSwarmRoutingDirective) {
      try {
        const swRes = hookDeps.swarmController.evaluateSwarmRoutingDirective({
          state: effectiveState,
          modelProfile: activeModelProfile,
          grade: budgetGrade,
          matchedFilesCount: matchedRepoFilesCount,
          subsystemHits,
          isReadOnlyQuestion,
          swarmCtx,
        });
        if (swRes?.directiveEn) {
          thinkingBudgetHint = thinkingBudgetHint
            ? `${thinkingBudgetHint}\n${swRes.directiveEn}`
            : swRes.directiveEn;
        }
      } catch (err) {
        console.error('[hook] evaluateSwarmRoutingDirective failed in PreInvocation:', err);
      }
    }

    // 2.6. Local GPU Copilot advice (raw payload >=1500 chars or no RAM/GPU/RepoMap hits)
    const rawLen = userInput.length;
    const isLargePayload = rawLen >= 1500;
    const needsSemanticGpu = !isReadOnlyQuestion && !ramGoldLoaded && semanticFiles.length === 0 && matchedRepoFilesCount === 0 && userInput.trim().length >= 30;
    if (
      (isLargePayload || needsSemanticGpu) &&
      Boolean(baseState.gpuEnabled) &&
      baseState.gpuShowPreTaskAdvice !== false &&
      swarmCtx.role !== 'swarm_worker' &&
      hookDeps.localGpuMod
    ) {
      try {
        const gpuCfg = hookDeps.localGpuMod.loadGpuConfig(baseState);
        const chatEnabled = isGpuChatEnabled(gpuCfg);
        const embedEnabled = isGpuEmbedEnabled(gpuCfg);
        const hasOllama = Boolean(hookDeps.localGpuMod.findOllamaBinary?.());
        if ((chatEnabled || embedEnabled) && (hasOllama || gpuCfg.gpuEndpoint)) {
          const fit = chatEnabled && typeof hookDeps.localGpuMod.evaluateVramModelFit === 'function'
            ? hookDeps.localGpuMod.evaluateVramModelFit({ cfg: gpuCfg })
            : null;
          const chatBlockedByVramCap = Boolean(fit && !fit.selectedSizeFits && !fit.bestFallbackChatModel);
          const limitGb = Math.round((gpuCfg.gpuMaxVramMb || 12288) / 1024);
          const effectiveChatModel = (fit && !fit.selectedSizeFits && fit.bestFallbackChatModel)
            ? fit.bestFallbackChatModel
            : gpuCfg.gpuChatModel;
          let gpuDirective = '';
          if (isLargePayload && chatEnabled && !chatBlockedByVramCap && !isGpuModelDisabled(effectiveChatModel)) {
            gpuDirective = `🎮 [Local GPU Copilot (${effectiveChatModel} | ${limitGb}GB VRAM)] Large input (${rawLen} chars) — run gpu_distill first to compress noise.`;
          } else if (needsSemanticGpu && embedEnabled && !isGpuModelDisabled(gpuCfg.gpuEmbedModel)) {
            gpuDirective = `🎮 [Local GPU Copilot (${gpuCfg.gpuEmbedModel} | ${limitGb}GB VRAM)] No exact lexical target — try gpu_semantic_search if needed (keep code edits on Gemini 4).`;
          }
          if (gpuDirective) {
            thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${gpuDirective}` : gpuDirective;
          }
        }
      } catch {}
    }

    // 2.7. One-Shot Local Scout: 1-line hint for lazy RAM/CPU/LSP tools (M/L/XL)
    if (!isContinuationMetaTurn) {
      const scoutDir = buildLocalScoutDirective({
        grade: budgetGrade,
        intent: pruningResult?.domain || '',
        prompt: userInput,
        ramCacheEnabled: baseState.ramCacheEnabled !== false,
        isReadOnly: isReadOnlyQuestion,
      });
      if (scoutDir) {
        thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${scoutDir}` : scoutDir;
      }
    }

    // 3.1. Record current goal into Session Handoff and Shared Task Blackboard
    if (
      baseState.sessionHandoff !== false &&
      !isContinuationMetaTurn &&
      swarmCtx.role !== 'swarm_worker' &&
      userInput.trim().length >= 10 &&
      hookDeps.sessionHandoff?.recordHandoffGoal
    ) {
      try {
        hookDeps.sessionHandoff.recordHandoffGoal({
          workspaceRoot: wsPath,
          conversationId: payload.conversationId || '',
          userPrompt: userInput,
          domain: pruningResult?.domain || 'general',
        });
      } catch (err) {
        console.error('[hook] recordHandoffGoal failed in PreInvocation:', err);
      }
    }

    if (
      !isContinuationMetaTurn &&
      swarmCtx.workerKind !== 'narrator' &&
      swarmCtx.workerKind !== 'monitor' &&
      userInput.trim().length >= 10 &&
      hookDeps.executionTracker?.updateTaskBlackboard
    ) {
      try {
        hookDeps.executionTracker.updateTaskBlackboard({
          workspaceRoot: wsPath,
          conversationId: convoId,
          goal: userInput,
          inspectedFiles: matchedRepoFiles.map((m) => m.file).filter(Boolean),
        });
      } catch {}
    }

    // 3.5. Strip irrelevant Gold Context on purely conversational questions without code anchors
    const anchorScanText = userInput.replace(/https?:\/\/[^\s<>()"'`]+/gi, ' ');
    const hasExplicitCodeAnchor = HAS_EXPLICIT_CODE_ANCHOR_RE.test(anchorScanText);
    if (
      skipLocalReconForExternalReview ||
      (isReadOnlyQuestion && !isContinuationMetaTurn && matchedRepoFilesCount === 0 && !hasExplicitCodeAnchor)
    ) {
      goldContextHint = '';
    }

    // 3.6. Gold Context disk fallback when not returned by early RAM/GPU query
    if (
      !ramGoldLoaded &&
      !skipLocalReconForExternalReview &&
      baseState.zeroTurnSlices !== false &&
      userInput.trim().length >= 10 &&
      wsPath &&
      matchedRepoFilesCount > 0 &&
      hookDeps.repoMapper &&
      typeof hookDeps.repoMapper.extractGoldContextSlices === 'function'
    ) {
      try {
        const goldRes = await hookDeps.repoMapper.extractGoldContextSlices(wsPath, userInput);
        if (goldRes && Array.isArray(goldRes.slices) && goldRes.slices.length > 0 && goldRes.formattedHint) {
          goldContextHint = goldContextHint ? `${goldRes.formattedHint}\n${goldContextHint}` : goldRes.formattedHint;
        }
      } catch (err) {
        console.error('[hook] extractGoldContextSlices failed in PreInvocation:', err);
      }
    }
  } else {
    if (
      baseState.confirmBeforeRun !== false &&
      swarmCtx.role !== 'swarm_worker' &&
      !swarmCtx.hasQuotaSignal &&
      prevTurnSnapshot &&
      !prevTurnSnapshot.askQuestionCalled &&
      prevTurnSnapshot.wasReadOnly !== true &&
      prevTurnSnapshot.preTaskGateRequired !== false
    ) {
      const isEnLang = resolveUserLanguage(state) === 'en';
      const isProSub = String(baseState?.subscriptionTier || state?.subscriptionTier || '').trim().toLowerCase() === 'pro';
      const activeDisp = isEnLang
        ? (activeModelProfile?.displayEn || activeModelProfile?.displayRu || prevTurnSnapshot.selectorCurrentEn || prevTurnSnapshot.selectorCurrent || 'auto')
        : (activeModelProfile?.displayRu || prevTurnSnapshot.selectorCurrent || 'auto');
      const orchReminder = !activeModelProfile?.isOrchestrator
        ? (isEnLang
            ? (isProSub
                ? ` On dense/critical 1–3F or Deep tasks, prefer direct Neon · High (Neon · XHigh only for Deep × Critical-Blast / XL / security); on broad non-critical 4+F tasks, prefer Orchestrator (Neon · Medium/High) (-24% quota + fast Helium edits), and include "💡 Mode tip" when active selector differs (if <plan_execute_protocol> or exit_plan_mode is active in your system prompt, UI is already in Orchestrator · ${activeDisp} — treat active selector as Orchestrator · ${activeDisp} and skip redundant standalone switch advice)!`
                : ` On dense/critical 1–3F or Deep tasks, prefer direct Neon · High (Neon · XHigh / Carbon · High only for Deep × Critical-Blast / XL / security / long horizon); on broad non-critical 4+F tasks, prefer Orchestrator (Neon · Medium/High) (-24% quota + fast Helium edits), and include "💡 Mode tip" when active selector differs (if <plan_execute_protocol> or exit_plan_mode is active in your system prompt, UI is already in Orchestrator · ${activeDisp} — treat active selector as Orchestrator · ${activeDisp} and skip redundant standalone switch advice)!`)
            : (isProSub
                ? ` На плотных/критичных 1–3F и Deep-задачах ставь прямой Neon · Высокий (Neon · Сверхвысокий — только для Deep × Critical-Blast / XL / security); на широких некритичных 4+F — Orchestrator (Neon · Средний/Высокий) (-24% квоты + правки на Helium) и добавляй "💡 Совет по режиму" при расхождении селектора (если <plan_execute_protocol> или exit_plan_mode активны в системном промпте, UI уже в Оркестратор · ${activeDisp} — считай его активным и не предлагай лишний переход)!`
                : ` На плотных/критичных 1–3F и Deep-задачах ставь прямой Neon · Высокий (Neon · Сверхвысокий / Carbon · Высокий — только для Deep × Critical-Blast / XL / security / длинного горизонта); на широких некритичных 4+F — Orchestrator (Neon · Средний/Высокий) (-24% квоты + правки на Helium) и добавляй "💡 Совет по режиму" при расхождении селектора (если <plan_execute_protocol> или exit_plan_mode активны в системном промпте, UI уже в Оркестратор · ${activeDisp} — считай его активным и не предлагай лишний переход)!`))
        : '';
      const splitTurnRec = isEnLang
        ? (prevTurnSnapshot.selectorRecommendedEn || prevTurnSnapshot.selectorRecommended || 'the optimal model')
        : (prevTurnSnapshot.selectorRecommended || 'оптимальную модель');
      const splitTurnReminder = (prevTurnSnapshot.selectorMatch && prevTurnSnapshot.selectorMatch !== 'optimal')
        ? (isEnLang
            ? ` [AGY 2.35.2+ Split-Turn] If post-scout confirms switching to ${splitTurnRec} is needed, do NOT call ask_question — output the plan + 3 numbered options + a compact 2–3L \`> [!IMPORTANT]\` callout (\`${activeDisp}\` ⟶ \`${splitTurnRec}\`, blank \`>\` row, \`▮▯▯▯..▮▮▮▮\` scale, italic reason + "💡 Mode tip") and end the turn so the next message runs on the new model (or include "⏸ End turn to switch model" if ask_question is required for architectural forks).`
            : ` [AGY 2.35.2+ Split-Turn] Если после разведки смена модели на ${splitTurnRec} нужна, НЕ вызывай ask_question — выведи план + 3 пронумерованных варианта + компактную 2–3-строчную плашку \`> [!IMPORTANT]\` (\`${activeDisp}\` ⟶ \`${splitTurnRec}\`, пустая строка \`>\`, шкала \`▮▯▯▯..▮▮▮▮\`, причина курсивом + «💡 Совет по режиму») и заверши ход, чтобы следующее сообщение пошло на новой модели (либо добавь вариант "⏸ Завершить ход, чтобы я переключил модель", если ask_question нужен для развилок).`)
        : '';
      const carryExamplesEn = isProSub
        ? 'Helium · Medium/High/XHigh, Hydrogen · Medium/High, Neon · High/XHigh, Orchestrator (Neon · Medium/High/XHigh)'
        : 'Helium · Medium/High/XHigh, Hydrogen · Medium/High, Neon · High/XHigh, Carbon · High, Orchestrator (Neon · Medium/High/XHigh), Orchestrator (Carbon · High)';
      const carryHeavyEn = isProSub
        ? 'Neon · High/XHigh, Orchestrator (Neon · High)'
        : 'Neon · High/XHigh, Carbon · High, Orchestrator (Neon · High)';
      const carryExamplesRu = isProSub
        ? 'Helium · Средний/Высокий/Сверхвысокий, Hydrogen · Средний/Высокий, Neon · Высокий/Сверхвысокий, Orchestrator (Neon · Средний/Высокий/Сверхвысокий)'
        : 'Helium · Средний/Высокий/Сверхвысокий, Hydrogen · Средний/Высокий, Neon · Высокий/Сверхвысокий, Carbon · Высокий, Orchestrator (Neon · Средний/Высокий/Сверхвысокий), Orchestrator (Carbon · Высокий)';
      const carryHeavyRu = isProSub
        ? 'Neon · Высокий/Сверхвысокий, Orchestrator (Neon · Высокий)'
        : 'Neon · Высокий/Сверхвысокий, Carbon · Высокий, Orchestrator (Neon · Высокий)';
      const carryLine = isEnLang
        ? `🧭 [Post-Scout AI Triage | Active Selector: ${activeDisp}] Base final scope (S/M/L/XL) & optimal model strictly on the files you just inspected (override pre-read ~${prevTurnSnapshot.grade || 'M'} if code is simpler or deeper), and keep EN chat, ask_question ("Scope", "Recommended power", "💡 Mode tip" if optimal != ${activeDisp}), and option #1 100% synchronized; ALWAYS include explicit thinking/planner depth for BOTH standalone models AND Orchestrator (e.g. ${carryExamplesEn} — never bare model or bare Orchestrator names). If post-scout downgrades scope to S (or routine M), MUST also downgrade Recommended power to Helium · Medium (for S) or Helium · Medium/High (for routine M) — NEVER echo a heavy active selector (${carryHeavyEn}) for an S task, and append "💡 Mode tip" when active selector is heavier.${orchReminder}${splitTurnReminder}`
        : `🧭 [Post-Scout AI Triage | Active Selector: ${activeDisp}] Base final scope (S/M/L/XL) & optimal model strictly on the files you just inspected (override pre-read ~${prevTurnSnapshot.grade || 'M'} if code is simpler or deeper), and keep RU chat, ask_question ("Объём", "Рекомендуемая мощность", "💡 Совет по режиму" if optimal != ${activeDisp}), and option #1 100% synchronized; ALWAYS include explicit thinking/planner depth for BOTH standalone models AND Orchestrator (e.g. ${carryExamplesRu} — never bare model or bare Orchestrator names). Если после разведки объём понижен до S (или рутинного M), ОБЯЗАЛЬНО понизь и «Рекомендуемая мощность» до Helium · Средний (для S) или Helium · Средний/Высокий (для рутинного M) — НИКОГДА не копируй тяжёлый активный селектор (${carryHeavyRu}) для задачи S, и добавь «💡 Совет по режиму» при избыточном селекторе.${orchReminder}${splitTurnReminder}`;
      thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${carryLine}` : carryLine;
      if (!prevTurnSnapshot.carryOverSent) {
        try {
          updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
            const turns = (tState && typeof tState.turns === 'object') ? tState.turns : {};
            if (Object.hasOwn(turns, convoId) && turns[convoId]) {
              turns[convoId] = { ...turns[convoId], carryOverSent: true };
            }
            return { turns };
          });
        } catch {}
      }
    }

    if (swarmCtx.hasQuotaSignal && hookDeps.swarmController?.evaluateSwarmRoutingDirective) {
      // Intercept Swarm [quota] exhaustion signals immediately on intermediate steps
      try {
        const swRes = hookDeps.swarmController.evaluateSwarmRoutingDirective({
          state: baseState,
          modelProfile: activeModelProfile,
          swarmCtx,
        });
        if (swRes?.directiveEn) {
          thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${swRes.directiveEn}` : swRes.directiveEn;
        }
      } catch {}
    }
  }

  return {
    thinkingBudgetHint,
    goldContextHint,
    budgetGrade,
    outerReadOnlyQuestion,
    isContinuationMetaTurn,
    matchedRepoFiles,
    pendingTurnEntry,
  };
}

/**
 * Collects cascade/command/blast/execution/crystallizer/friction/compaction signals,
 * builds the cache-aligned PreInvocation injection, records quota telemetry, persists turn state,
 * and ensures Floating HUD if enabled.
 * @param {object} triage
 * @param {object} hints
 * @param {object} gates
 * @returns {Promise<object>}
 */
async function assemblePreInvocationContext(triage, hints, gates) {
  const {
    payload,
    baseState,
    wsPath,
    userInput,
    swarmCtx,
    convoId,
    activeModelProfile,
    turnFile,
    cachedPrev,
    isFirstStepOfTurn,
    circuitAlert,
  } = triage;

  const { pruningResult, bayesianHint, semanticSkills } = hints;
  const {
    budgetGrade,
    outerReadOnlyQuestion,
    isContinuationMetaTurn,
    matchedRepoFiles,
    pendingTurnEntry,
  } = gates;

  let thinkingBudgetHint = gates.thinkingBudgetHint;
  let goldContextHint = gates.goldContextHint;
  let cascadeAlert = null;
  let blastRadiusHint = '';
  let compactionNotice = '';

  // 4. Cascade syntax auto-escalation
  if (baseState.selfVerify !== false && baseState.cascadeVerify !== false && hookDeps.autoVerifierMod?.popCascadeAlert) {
    try {
      cascadeAlert = hookDeps.autoVerifierMod.popCascadeAlert(convoId);
    } catch (err) {
      console.error('[hook] popCascadeAlert failed in PreInvocation:', err);
    }
  }

  // 4.5. Deliver compressed run_command summaries (GPU Auto-Distill / ObsMasking) queued by PostToolUse
  const queuedCmdHints = consumePostCommandHints(convoId);
  if (queuedCmdHints.length > 0) {
    const joinedCmdHints = queuedCmdHints.join('\n');
    goldContextHint = goldContextHint ? `${goldContextHint}\n${joinedCmdHints}` : joinedCmdHints;
  }

  // 5. Extract queued Blast Radius advisory (isolated by convoId / Swarm branch)
  const blastQueueFile = join(getCacheDir(), 'blast-radius-queue.json');
  try {
    if (existsSync(blastQueueFile)) {
      updateJsonAtomicSync(blastQueueFile, () => ({ queues: {} }), (qState) => {
        if (qState && typeof qState.queues === 'object' && !Array.isArray(qState.queues)) {
          const now = Date.now();
          for (const [k, item] of Object.entries(qState.queues)) {
            if (!item || (item.ts && now - item.ts > 10 * 60 * 1000)) {
              delete qState.queues[k];
            }
          }
          const mine = Object.hasOwn(qState.queues, convoId) ? qState.queues[convoId] : null;
          if (mine && mine.hint) {
            blastRadiusHint = mine.hint;
            delete qState.queues[convoId];
          }
          return qState;
        }
        // Backward compatibility with legacy single-slot format
        if (qState && qState.hint) {
          const isFresh = !qState.ts || (Date.now() - qState.ts <= 10 * 60 * 1000);
          const sameWs = !qState.workspaceRoot || !wsPath || resolve(qState.workspaceRoot).toLowerCase() === resolve(wsPath).toLowerCase();
          if (isFresh && sameWs) {
            blastRadiusHint = qState.hint;
          }
        }
        return { queues: {} };
      });
    }
  } catch (err) {
    console.error('[hook] blast-radius-queue extraction failed in PreInvocation:', err);
  }

  // 5.5. Live task execution tracker, contract guard & Fault Frame
  if (hookDeps.executionTracker?.consumeTaskExecutionHint) {
    try {
      const execHint = hookDeps.executionTracker.consumeTaskExecutionHint({
        workspaceRoot: wsPath,
        conversationId: convoId,
      });
      if (execHint) {
        blastRadiusHint = blastRadiusHint ? `${blastRadiusHint}\n${execHint}` : execHint;
      }
    } catch (err) {
      console.error('[hook] consumeTaskExecutionHint failed in PreInvocation:', err);
    }
  }

  // 5.6. Auto-Skill Crystallizer gate (explicit on first step or barrier_overcome after fix)
  if (baseState.skillCrystallizer !== false && swarmCtx.role !== 'swarm_worker' && hookDeps.skillCrystallizer?.evaluateCrystallizationGate) {
    try {
      const crysSignals = hookDeps.executionTracker?.getTaskCrystallizationSignals
        ? hookDeps.executionTracker.getTaskCrystallizationSignals({
            workspaceRoot: wsPath,
            conversationId: convoId,
            consume: true,
          })
        : {};
      const gateFn = typeof hookDeps.skillCrystallizer?.evaluateCrystallizationGateAi === 'function'
        ? hookDeps.skillCrystallizer.evaluateCrystallizationGateAi
        : hookDeps.skillCrystallizer.evaluateCrystallizationGate;
      const crysRes = await gateFn({
        userPrompt: isFirstStepOfTurn ? userInput : '',
        conversationId: convoId,
        workspaceRoot: wsPath,
        overcameBarrier: Boolean(crysSignals?.overcameBarrier),
        verifiedFilesCount: Number(crysSignals?.verifiedFilesCount || 0),
        recoveredFilesCount: Number(crysSignals?.recoveredFilesCount || 0),
        editedFiles: Array.isArray(crysSignals?.editedFiles) ? crysSignals.editedFiles : [],
        lastBarrierSummary: crysSignals?.lastBarrierSummary || '',
        semanticSkills,
        timeoutMs: 1800,
      });
      if (crysRes?.shouldCrystallize && crysRes.formattedHint) {
        blastRadiusHint = blastRadiusHint ? `${blastRadiusHint}\n${crysRes.formattedHint}` : crysRes.formattedHint;
      }
    } catch (err) {
      console.error('[hook] evaluateCrystallizationGate failed in PreInvocation:', err);
    }
  }

  // 5.7. Task-Observer Friction Detector: record explicit user corrections into project_instincts
  const isEphemeralPreWs = Boolean(hookDeps.sessionHandoff?.isEphemeralTestWorkspace?.(wsPath));
  if (
    isFirstStepOfTurn &&
    !isContinuationMetaTurn &&
    !isEphemeralPreWs &&
    baseState.skillCrystallizer !== false &&
    baseState.sqliteKnowledgeEnabled !== false &&
    swarmCtx.role === 'standalone' &&
    userInput.trim().length >= 10
  ) {
    try {
      const [fricMod, hubMod] = await loadDepsByNames(['frictionObserver', 'knowledgeHub']);
      const fric = fricMod?.detectUserCorrectionFriction?.(userInput, {
        touchedFiles: matchedRepoFiles.map((m) => (typeof m === 'string' ? m : m?.file)).filter(Boolean),
        semanticSkills,
      });
      if (fric?.detected && fric.candidatePattern && hubMod?.knowledgeHub) {
        const rec = fricMod.recordFrictionObservation({
          workspaceRoot: wsPath,
          signalType: fric.signalType,
          pattern: fric.candidatePattern,
          targetSkill: fric.targetSkillHint || '',
          hub: hubMod.knowledgeHub,
          lang: resolveUserLanguage(baseState),
        });
        if (rec?.readyForPromotion && rec.promotionHint) {
          blastRadiusHint = blastRadiusHint ? `${blastRadiusHint}\n${rec.promotionHint}` : rec.promotionHint;
        }
      }
    } catch {}
  }

  // 6. Discrete dialogue history compaction epochs (Cache-Aligned & Strategic Compaction)
  if (baseState.historyCompaction !== false && hookDeps.historyCompactor?.checkHistoryCompaction) {
    try {
      const pendingPhaseTransition =
        typeof cachedPrev?.pendingPhaseTransition === 'string' ? cachedPrev.pendingPhaseTransition : '';
      if (pendingPhaseTransition && !isFirstStepOfTurn && existsSync(turnFile)) {
        try {
          updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
            const turns = tState?.turns && typeof tState.turns === 'object' ? { ...tState.turns } : {};
            if (Object.hasOwn(turns, convoId) && turns[convoId]) {
              turns[convoId] = { ...turns[convoId], pendingPhaseTransition: '' };
            }
            return { turns };
          }, { spaces: 0 });
        } catch {}
      }
      const effectiveCompactionThreshold = hookDeps.modelProfileMod?.resolveEffectiveCompactionThreshold
        ? hookDeps.modelProfileMod.resolveEffectiveCompactionThreshold(
            baseState.compactionTokenThreshold,
            activeModelProfile
          )
        : baseState.compactionTokenThreshold || 120000;

      // 6a. Extract explicit constraints/rejections from user prompt into Anchored Task Ledger (0ms, no LLM)
      if (
        isFirstStepOfTurn &&
        userInput.trim().length >= 12 &&
        baseState.sessionHandoff !== false &&
        hookDeps.sessionHandoff?.recordAnchoredLedger &&
        hookDeps.historyCompactor?.extractAnchoredLedgerFromPrompt
      ) {
        try {
          const promptLedger = hookDeps.historyCompactor.extractAnchoredLedgerFromPrompt(userInput);
          if (
            promptLedger &&
            (promptLedger.constraints.length > 0 || promptLedger.rejected.length > 0 || promptLedger.openItems.length > 0)
          ) {
            hookDeps.sessionHandoff.recordAnchoredLedger({
              workspaceRoot: wsPath,
              conversationId: payload.conversationId || convoId || '',
              constraints: promptLedger.constraints,
              rejected: promptLedger.rejected,
              openItems: promptLedger.openItems,
            });
          }
        } catch {}
      }

      const compRes = await hookDeps.historyCompactor.checkHistoryCompaction({
        conversationId: convoId || payload.conversationId || '',
        transcriptPath: payload.transcriptPath || '',
        thresholdTokens: effectiveCompactionThreshold,
        workspaceRoot: wsPath,
        phaseTransition: pendingPhaseTransition,
        lang: resolveUserLanguage(baseState),
        modelProfile: activeModelProfile,
        skipThresholdAutoScale: true,
      });
      if (
        baseState.sessionHandoff !== false &&
        !hookDeps.sessionHandoff &&
        (compRes?.anchoredLedger || compRes?.compactionNotice)
      ) {
        await loadDepsByNames(['sessionHandoff']);
      }
      if (
        compRes?.anchoredLedger &&
        baseState.sessionHandoff !== false &&
        hookDeps.sessionHandoff?.recordAnchoredLedger
      ) {
        try {
          hookDeps.sessionHandoff.recordAnchoredLedger({
            workspaceRoot: wsPath,
            conversationId: payload.conversationId || convoId || '',
            constraints: compRes.anchoredLedger.constraints,
            rejected: compRes.anchoredLedger.rejected,
            openItems: compRes.anchoredLedger.openItems,
          });
        } catch {}
      }
      if (compRes?.compactionNotice) {
        compactionNotice = compRes.compactionNotice;
        if (baseState.sessionHandoff !== false && hookDeps.sessionHandoff?.recordHandoffGoal && userInput.trim()) {
          try {
            hookDeps.sessionHandoff.recordHandoffGoal({
              workspaceRoot: wsPath,
              conversationId: payload.conversationId || convoId || '',
              userPrompt: userInput,
              domain: pruningResult?.domain || 'general',
            });
          } catch {}
        }
      }
      if (compRes?.postCompactionLedgerNotice) {
        compactionNotice = compactionNotice
          ? `${compRes.postCompactionLedgerNotice}\n\n${compactionNotice}`
          : compRes.postCompactionLedgerNotice;
      }

      // 6b. Lightweight text-only context footer hint when fill >= 50% (0 extra tool calls)
      const compFillPct = Number(compRes?.fillPercent) || 0;
      if (compFillPct >= 50 && swarmCtx?.role !== 'swarm_worker') {
        let kvStatus = '';
        let kvRemainingSec = 0;
        if (baseState.quotaPacerEnabled !== false) {
          try {
            await loadDepsByNames(['quotaPacer']);
            if (typeof hookDeps.quotaPacerMod?.computeCacheWarmthStatus === 'function') {
              const warmth = hookDeps.quotaPacerMod.computeCacheWarmthStatus({
                cacheDir: getCacheDir(),
                convoId: resolvePrefixStabilityConvoId(payload, swarmCtx),
              });
              if (warmth && typeof warmth === 'object') {
                kvStatus = warmth.status || '';
                kvRemainingSec = Number(warmth.remainingSeconds) || 0;
              }
            }
          } catch {}
        }
        const ctxFooterHint = buildContextFillFooterHint({
          fillPercent: compFillPct,
          tokensInEpoch: compRes.tokensInEpoch ?? compRes.lastPromptTokens ?? 0,
          thresholdTokens: compRes.thresholdTokens || effectiveCompactionThreshold,
          kvStatus,
          kvRemainingSec,
          lang: resolveUserLanguage(baseState),
          minPercent: 50,
        });
        if (ctxFooterHint) {
          thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${ctxFooterHint}` : ctxFooterHint;
        }
      }
    } catch (err) {
      console.error('[hook] checkHistoryCompaction failed in PreInvocation:', err);
    }
  }

  // Avoid duplicating static Diff-Only hint on intermediate tool steps
  const effectiveState = isFirstStepOfTurn ? baseState : { ...baseState, diffOnly: false, splitExecution: false };

  // Gemini 4 batched read advisory (multi-turn cache delta >= 2050 tokens)
  if (activeModelProfile?.isGemini4) {
    const batchNudge = consumeReadBatchAdvisory(convoId);
    if (batchNudge) {
      thinkingBudgetHint = thinkingBudgetHint ? `${thinkingBudgetHint}\n${batchNudge}` : batchNudge;
    }
  }

  const injection = buildCacheAlignedInjection({
    isSessionStart: false,
    pruningResult,
    cascadeAlert,
    blastRadiusHint,
    circuitAlert,
    compactionNotice,
    thinkingBudgetHint,
    goldContextHint,
    bayesianHint,
    modelProfile: activeModelProfile,
    state: effectiveState,
  });

  if (
    effectiveState?.experimentalUserMarkdownBadge === true &&
    payload.hookEventName === 'PreInvocation' &&
    isFirstStepOfTurn &&
    !pruningResult?.isReadOnlyQuestion &&
    !outerReadOnlyQuestion &&
    swarmCtx.role === 'standalone' &&
    Array.isArray(injection?.injectSteps) &&
    injection.injectSteps.length > 0
  ) {
    const badgeStep = buildZeroTokenUserBadgeStep({
      grade: budgetGrade,
      modelProfile: activeModelProfile,
      pruningResult,
      state: effectiveState,
      isPreReadEstimate: Boolean(effectiveState?.confirmBeforeRun !== false && !isContinuationMetaTurn),
    });
    if (badgeStep) {
      injection.injectSteps.push(badgeStep);
    }
  }

  if (baseState.quotaPacerEnabled !== false) {
    try {
      await loadDepsByNames(['quotaPacer']);
      if (isFirstStepOfTurn && hookDeps.quotaPacerMod?.recordQuotaTurnSample) {
        const isSubagentTurn = Boolean(
          swarmCtx?.role === 'swarm_worker' ||
          (payload.transcriptPath && hookDeps.modelProfileMod?.isSubagentTranscriptFile?.(payload.transcriptPath))
        );
        hookDeps.quotaPacerMod.recordQuotaTurnSample({
          tier: (activeModelProfile?.tier && activeModelProfile.tier !== 'unknown')
            ? activeModelProfile.tier
            : (activeModelProfile?.isOrchestrator ? 'orchestrator' : 'helium'),
          thinkingLevel: activeModelProfile?.thinkingLevel || undefined,
          convoId,
          tokens: Math.round((userInput.length || 0) / 3),
          isSubagent: isSubagentTurn,
        });
      }
      if (isFirstStepOfTurn && hookDeps.quotaPacerMod?.auditPrefixStability) {
        hookDeps.quotaPacerMod.auditPrefixStability({
          convoId: resolvePrefixStabilityConvoId(payload, swarmCtx),
          staticPrefix: buildStaticSessionStartHeader(baseState).join('\n').slice(0, 6000),
          dynamicTail: thinkingBudgetHint,
          lang: resolveUserLanguage(baseState),
        });
      }
    } catch {}
  }

  if (isFirstStepOfTurn && pendingTurnEntry) {
    try {
      hookDeps.circuitBreaker?.resetToolRoundHistory?.({ conversationId: convoId });
    } catch {}
    try {
      updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
        const rawTurns = (tState && typeof tState.turns === 'object') ? { ...tState.turns } : {};
        rawTurns[convoId] = pendingTurnEntry;
        const turns = pruneObjectMapByTimestamp(rawTurns, {
          maxEntries: MAX_TURN_ENTRIES,
          maxAgeMs: TURN_ENTRY_TTL_MS,
          getTs: (v) => Number(v?.ts || 0),
        });
        return { turns };
      }, { spaces: 0, maxWaitMs: 800, staleLockMs: 3000 });
    } catch {}
  }

  if (effectiveState.floatingHudEnabled === true) {
    try {
      const [hudMod] = await loadDepsByNames(['floatingHud']);
      hudMod?.ensureFloatingHudRunning?.({ state: effectiveState });
    } catch {}
  }

  return injection;
}

/**
 * Handles the PreInvocation lifecycle hook.
 * @param {object} [payload={}] Hook event payload.
 * @param {object} [rawState={}] Router state configuration.
 * @returns {Promise<object>}
 */
export async function handlePreInvocation(payload = {}, rawState = {}) {
  const triage = await resolveTriageSignals(payload, rawState);
  const hints = triage.isFirstStepOfTurn
    ? await collectRamAndSemanticHints(triage)
    : {
        effectiveState: triage.baseState,
        isBoardWakeup: false,
        skipLocalReconForExternalReview: false,
        semanticFiles: [],
        semanticSkills: [],
        skillIndexWarm: false,
        semanticTriage: null,
        goldContextHint: '',
        ramGoldLoaded: false,
        pruningResult: null,
        preScope: null,
        fragilityDepthBoost: 0,
        fragilitySummary: null,
        bayesianHint: '',
        quotaPacerStatus: '',
      };
  const gates = await evaluateUiAndSpecGates(triage, hints);
  return assemblePreInvocationContext(triage, hints, gates);
}
