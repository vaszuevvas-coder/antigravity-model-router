/**
 * @file progress-transitions.mjs
 * @description Synchronous task-progress state-machine transitions for Antigravity lifecycle hooks
 * (host restart reaping, prompt init, PreToolUse, PostToolUse, explicit API updates, Stop finalization,
 * stale chat dismissal, and full reset).
 */

import { inspectSubagentTranscriptMeta } from '../model-profile.mjs';
import { updateJsonAtomicSync } from '../safe-json.mjs';
import {
  STALE_RUNNING_TTL_MS,
  STALE_WAITING_USER_TTL_MS,
  POST_TOOL_HOOK_TOOLS,
  DEFAULT_COMPLETED_HOLD_MS,
  ORCHESTRATOR_HANDOFF_TTL_MS,
  MAX_RUNNING_PERCENT,
  MAX_PRE_EDIT_PERCENT,
  ensureCacheDir,
  getTaskProgressFile,
  clampInt,
  createDefaultProgressState,
  buildChecklistSignature,
  computeChecklistProgress,
  computeStepBoundPercent,
  hasCodeEdits,
  buildQuestionStepMeta,
  insertOrAppendStep,
  ensurePendingTailAfter,
  syncStepsArray,
  sanitizeStepText,
  clearStaleEnLabels,
} from './progress-core.mjs';
import {
  MAX_TIMELINE_STEPS,
  UNSCOPED_CHAT_PROJECT_RU,
  UNSCOPED_CHAT_PROJECT_EN,
  RAM_GPU_TOOL_RE,
  RAM_SAVED_TOKENS_PER_CALL,
  sanitizeWorkspaceRoot,
  parseAntigravityWorktreePath,
  sanitizeFileBasename,
  normalizeConversationId,
  isBrainOrTempWorkspacePath,
  extractProjectName,
  buildFormattedProgressText,
  extractTopicLabelFromPrompt,
  assignChatNumber,
  resolveTranscriptPathForChat,
  compactTechnicalStepLabel,
  formatTargetFilesCompact,
  classifyScopeTargets,
  formatCommandStepLabel,
  extractStepsFromPlanText,
  normalizeChecklistSteps,
  resolveTranscriptBirthMs,
  extractSkillSlugFromPath,
  inspectTranscriptTurnState,
  buildDefaultStepsForGrade,
} from './progress-parsers.mjs';
import {
  dedupeAndNormalizeChatsMap,
  normalizeBackgroundTasksList,
  findSpawnedParentInChatsMap,
  refreshWorkflowParentRolesInChatsMap,
  reconcileSpawnedSubagentChats,
  isPendingPlanHandoffActive,
  expireChatToIdle,
  sweepAndBuildVisibleChats,
  hydrateStateWithPrimary,
  getTaskProgressSnapshot,
} from './progress-snapshot.mjs';

/**
 * Records a host/sidecar restart timestamp and expires all pre-restart active chats
 * and running background tasks back to idle (marking running tasks as cancelled).
 * @param {object} [opts]
 * @param {number} [opts.bootAt=Date.now()]
 * @param {string[]|null} [opts.brainDirs=null]
 * @returns {object}
 */
export function markHostRestartAndReapActiveTasks({ bootAt = Date.now(), brainDirs = null } = {}) {
  ensureCacheDir();
  const nextBootAt = Math.max(0, Math.round(Number(bootAt) || Date.now()));
  return updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (prev) => {
    const state = prev && typeof prev === 'object' ? { ...createDefaultProgressState(), ...prev } : createDefaultProgressState();
    const effectiveBootAt = Math.max(Number(state.hostBootAt || 0), nextBootAt);
    state.hostBootAt = effectiveBootAt;

    const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, brainDirs, effectiveBootAt);
    const chatsMap = deduped.chatsMap;
    state.chatRegistry = deduped.registry;

    for (const [cid, rawChat] of Object.entries(chatsMap)) {
      if (!rawChat || typeof rawChat !== 'object') continue;
      const chatLastTs = Math.max(
        Number(rawChat.updatedAt || 0),
        Number(rawChat.lastPreToolAt || 0),
        Number(rawChat.lastPostToolAt || 0)
      );
      if (chatLastTs < effectiveBootAt) {
        const tPath = resolveTranscriptPathForChat(cid, rawChat.transcriptPath || '', brainDirs);
        const tInfo = tPath ? inspectTranscriptTurnState(tPath, effectiveBootAt, { hostBootAt: effectiveBootAt }) : null;
        chatsMap[cid] = expireChatToIdle(rawChat, tInfo?.stepKey || rawChat.lastHandledStepKey || '', effectiveBootAt);
      }
    }

    const cleanWs = sanitizeWorkspaceRoot(state.workspaceRoot || '');
    const defaultProj = extractProjectName(cleanWs || '');
    state.chats = chatsMap;
    const visible = sweepAndBuildVisibleChats(chatsMap, state, '', effectiveBootAt, DEFAULT_COMPLETED_HOLD_MS, brainDirs, defaultProj, cleanWs);
    return hydrateStateWithPrimary(state, visible, defaultProj, cleanWs);
  });
}

/**
 * Initializes task progress stages at the start of a user turn (PreInvocation).
 */
export function initTaskProgressFromPrompt({
  conversationId = 'default',
  workspaceRoot = '',
  transcriptPath = '',
  userPrompt = '',
  grade = 'M',
  matchedFilesCount = 0,
  matchedFiles = [],
  domain = '',
  isReadOnlyQuestion = false,
  resumeIfWaiting = false,
  isPlanReview = false,
  isOrchestratorMode = false,
  customSteps = null,
  brainDirs = null,
} = {}) {
  ensureCacheDir();
  const now = Date.now();
  const cid = normalizeConversationId(conversationId);
  const rawCleanWs = sanitizeWorkspaceRoot(workspaceRoot);
  const cleanWs = rawCleanWs && !isBrainOrTempWorkspacePath(rawCleanWs) ? rawCleanWs : '';

  return updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (prev) => {
    const state = prev && typeof prev === 'object' ? { ...createDefaultProgressState(), ...prev } : createDefaultProgressState();
    const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, brainDirs, now);
    const chatsMap = deduped.chatsMap;
    state.chatRegistry = deduped.registry;

    const existingChat = chatsMap[cid] || null;
    const resolvedTranscript = resolveTranscriptPathForChat(cid, transcriptPath || existingChat?.transcriptPath || '', brainDirs);
    const subMeta = resolvedTranscript
      ? inspectSubagentTranscriptMeta(resolvedTranscript)
      : { isSubagent: false, parentConversationId: '', agentKind: '', agentHint: '' };
    const wtInit = parseAntigravityWorktreePath(cleanWs || existingChat?.workspaceRoot || '');
    let spawnedParent = findSpawnedParentInChatsMap(chatsMap, cid);
    if (!subMeta.isSubagent && !wtInit?.parentCid && !existingChat?.isSubagent && !spawnedParent) {
      if (refreshWorkflowParentRolesInChatsMap(chatsMap, { brainDirs, targetSubCids: [cid], now, hostBootAt: Number(state.hostBootAt || 0), state })) {
        spawnedParent = findSpawnedParentInChatsMap(chatsMap, cid);
      }
    }
    const isSub = Boolean(subMeta.isSubagent || wtInit?.parentCid || existingChat?.isSubagent || spawnedParent);
    let parentCid = normalizeConversationId(
      subMeta.parentConversationId || wtInit?.parentCid || existingChat?.parentConversationId || spawnedParent?.parentCid || ''
    );
    if (parentCid === 'default' || parentCid === cid) parentCid = '';
    const parentProjHint = parentCid ? chatsMap[parentCid]?.projectName || '' : '';

    const tailSnapshot = resolvedTranscript
      ? inspectTranscriptTurnState(resolvedTranscript, now, { hostBootAt: Number(state.hostBootAt || 0) })
      : { exists: false };
    const pickValidInitWs = (...candidates) => {
      for (const cand of candidates) {
        const sanitized = sanitizeWorkspaceRoot(cand || '');
        if (sanitized && !isBrainOrTempWorkspacePath(sanitized)) return sanitized;
      }
      return '';
    };
    const effectiveInitWs = pickValidInitWs(
      cleanWs,
      existingChat?.workspaceRoot,
      tailSnapshot?.detectedWorkspace,
      parentCid ? chatsMap[parentCid]?.workspaceRoot : ''
    );
    const isUnscopedInit = !effectiveInitWs && !isSub;
    const projName = effectiveInitWs
      ? extractProjectName(effectiveInitWs, parentProjHint || existingChat?.projectName || '')
      : (isSub ? extractProjectName('', parentProjHint || state.projectName || '') : UNSCOPED_CHAT_PROJECT_RU);
    let chatNumber = existingChat?.chatNumber || 1;
    let registry = state.chatRegistry;
    if (!isSub) {
      const assigned = assignChatNumber(state.chatRegistry, cid, projName, now);
      chatNumber = assigned.chatNumber;
      registry = assigned.registry;
    } else if (registry && Object.hasOwn(registry, cid)) {
      registry = { ...registry };
      delete registry[cid];
    }

    const baselineDoneStepKey =
      tailSnapshot.exists && (tailSnapshot.state === 'completed' || tailSnapshot.state === 'waiting_user' || tailSnapshot.state === 'cancelled')
        ? tailSnapshot.stepKey
        : '';

    // Seamless continuation right after ask_question approval or Orchestrator [plan review] handoff
    const resumeTtlMs = existingChat?.status === 'waiting_user' ? STALE_WAITING_USER_TTL_MS : STALE_RUNNING_TTL_MS;
    const isFreshExisting = now - Number(existingChat?.updatedAt || 0) <= resumeTtlMs;
    const shouldResumeWaiting =
      !isSub &&
      existingChat &&
      (existingChat.totalSteps > 0 || (Array.isArray(existingChat.steps) && existingChat.steps.length > 0)) &&
      ((resumeIfWaiting && (existingChat.status === 'waiting_user' || existingChat.status === 'running')) ||
        (!isReadOnlyQuestion && existingChat.status === 'waiting_user' && isFreshExisting) ||
        (isFreshExisting && (isPlanReview || (resumeIfWaiting && (existingChat.orchestratorSession || existingChat.pendingPlanHandoff)))));

    if (shouldResumeWaiting) {
      let nextSteps = Array.isArray(existingChat.steps) ? existingChat.steps.map((s) => ({ ...s })) : [];
      const prevStepIdx = Math.max(0, Math.min(Math.max(0, nextSteps.length - 1), (existingChat.highWaterStep || existingChat.currentStep || 1) - 1));
      const hasEdits = hasCodeEdits(existingChat);
      const preserveChecklist = Boolean(!isPlanReview && existingChat.checklistStepsApplied && nextSteps.length > 0);
      let resumedStep;
      let resumedPct;
      let resumedTitle;

      if (isPlanReview) {
        nextSteps = nextSteps.map((s, idx) => ({ ...s, index: idx + 1, status: 'completed' }));
        const lastStep = nextSteps[nextSteps.length - 1];
        if (!lastStep || !(lastStep.kind === 'verify' && lastStep.title === 'Ревью этапа архитектором')) {
          const ins = insertOrAppendStep(nextSteps, nextSteps.length, {
            title: 'Ревью этапа архитектором',
            fullTitle: 'Сверка правок исполнителя с планом и тестами',
            source: 'live',
            kind: 'verify',
            status: 'running',
          });
          nextSteps = ins.steps;
        }
        resumedStep = nextSteps.length;
        const rawPriorPct = Number(existingChat.preStopPercent || existingChat.highWaterPercent || existingChat.percent || 84);
        const basePriorPct = rawPriorPct >= 100 ? 90 : rawPriorPct;
        resumedPct = hasEdits
          ? clampInt(Math.max(basePriorPct, 82), 50, MAX_RUNNING_PERCENT, 86)
          : clampInt(Math.max(basePriorPct, 28), 16, MAX_PRE_EDIT_PERCENT, 30);
        resumedTitle = 'Ревью этапа архитектором';
      } else if (preserveChecklist) {
        nextSteps = nextSteps.map((s, idx) => ({ ...s, index: idx + 1 }));
        const calc = computeChecklistProgress(nextSteps, existingChat.checklistStepOps || 0);
        resumedStep = calc.currentStep;
        resumedPct = calc.percent;
        resumedTitle = nextSteps[resumedStep - 1]?.title || 'Выполнение согласованного плана';
      } else {
        if (existingChat.status === 'waiting_user' && nextSteps[prevStepIdx]) {
          nextSteps[prevStepIdx].kind = 'question';
          if (nextSteps[prevStepIdx].source !== 'plan' && nextSteps[prevStepIdx].source !== 'explicit') {
            nextSteps[prevStepIdx].source = 'live';
          }
        }
        if (!existingChat.planStepsApplied) {
          const scopeTargets = classifyScopeTargets(matchedFiles, userPrompt);
          if (scopeTargets.allFiles.length > 0) {
            const scopeSteps = buildDefaultStepsForGrade(existingChat.grade || grade || 'M', isReadOnlyQuestion, {
              matchedFiles,
              userPrompt,
              domain,
            });
            // Only enrich future placeholder slots after prevStepIdx; preserve question & recon prefix intact
            for (let sIdx = prevStepIdx + 1, k = 1; sIdx < nextSteps.length && k < scopeSteps.length; sIdx++) {
              const old = nextSteps[sIdx];
              if (!old || (old.source !== 'live' && old.source !== 'plan' && old.source !== 'explicit' && old.kind !== 'question')) {
                nextSteps[sIdx] = { ...scopeSteps[k], index: sIdx + 1, status: 'pending' };
                k += 1;
              }
            }
          }
        }
        if (!isReadOnlyQuestion) {
          nextSteps = ensurePendingTailAfter(nextSteps, prevStepIdx, {
            grade: existingChat.grade || grade || 'M',
            matchedFiles,
            userPrompt,
          });
        }
        resumedStep = Math.min(Math.max(1, nextSteps.length || existingChat.totalSteps), prevStepIdx + 2);
        resumedPct = hasEdits
          ? Math.min(MAX_RUNNING_PERCENT, Math.max(existingChat.highWaterPercent || 45, 45))
          : Math.min(38, Math.max(existingChat.percent || 28, 32));
        resumedTitle = nextSteps?.[resumedStep - 1]?.title || 'Выполнение согласованного плана';
      }

      const updatedChat = {
        ...existingChat,
        conversationId: cid,
        chatNumber,
        isSubagent: false,
        parentConversationId: '',
        projectName: projName,
        projectNameEn: isUnscopedInit ? UNSCOPED_CHAT_PROJECT_EN : projName,
        workspaceRoot: effectiveInitWs,
        transcriptPath: resolvedTranscript || existingChat.transcriptPath || '',
        baselineDoneStepKey,
        status: 'running',
        currentStep: resumedStep,
        totalSteps: nextSteps.length || existingChat.totalSteps,
        highWaterStep: resumedStep,
        percent: resumedPct,
        highWaterPercent: resumedPct,
        planStepsApplied: Boolean(existingChat.planStepsApplied),
        orchestratorSession: Boolean(existingChat.orchestratorSession || isOrchestratorMode || isPlanReview),
        pendingPlanHandoff: false,
        stepTitle: resumedTitle,
        stageLabel: `Этап ${resumedStep} из ${nextSteps.length || existingChat.totalSteps}`,
        formattedText: buildFormattedProgressText({ status: 'running', currentStep: resumedStep, totalSteps: nextSteps.length || existingChat.totalSteps, stepTitle: resumedTitle }),
        steps: preserveChecklist ? nextSteps : syncStepsArray(nextSteps, resumedStep, 'running'),
        inFlightTool: false,
        inFlightToolName: '',
        workflowParentCheckedAt: Number(existingChat?.workflowParentCheckedAt || 0) || now,
        completedAt: 0,
        updatedAt: now,
      };
      delete updatedChat.stepTitleEn;
      delete updatedChat.stageLabelEn;
      delete updatedChat.formattedTextEn;
      if (isUnscopedInit) updatedChat.isUnscopedChat = true;
      else delete updatedChat.isUnscopedChat;
      chatsMap[cid] = updatedChat;
      state.chatRegistry = registry;
      state.chats = chatsMap;
      const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveInitWs);
      return hydrateStateWithPrimary(state, visible, projName, effectiveInitWs);
    }

    let steps = [];
    let planStepsApplied = false;
    if (Array.isArray(customSteps) && customSteps.length > 0) {
      planStepsApplied = true;
      steps = customSteps
        .map((t, i) => {
          const rawTitle = String(t?.title || t || `Этап ${i + 1}`).trim();
          const compacted = compactTechnicalStepLabel(rawTitle, 30);
          return {
            index: i + 1,
            title: compacted.title || rawTitle,
            fullTitle: String(t?.fullTitle || compacted.fullTitle || rawTitle).trim(),
            source: 'explicit',
            ...(t?.kind ? { kind: t.kind } : {}),
            status: i === 0 ? 'running' : 'pending',
          };
        })
        .slice(0, MAX_TIMELINE_STEPS);
    } else {
      const effectiveGrade = matchedFilesCount >= 4 && (grade === 'S' || grade === 'M') ? 'L' : grade;
      steps = buildDefaultStepsForGrade(effectiveGrade, isReadOnlyQuestion, { matchedFiles, userPrompt, domain });
    }

    const totalSteps = steps.length;
    const currentStep = 1;
    const stepTitle = steps[0]?.title || 'Анализ задачи';
    const initialPercent = isReadOnlyQuestion ? 24 : totalSteps >= 4 ? 14 : 18;
    const topicLabel = isSub ? '' : (extractTopicLabelFromPrompt(userPrompt) || existingChat?.topicLabel || '');

    const preferredInitRole = isSub
      ? ((existingChat?.roleLabel && existingChat.roleLabel !== 'author' ? existingChat.roleLabel : '') ||
          subMeta.agentHint ||
          spawnedParent?.roleLabel ||
          existingChat?.roleLabel ||
          '')
      : '';

    const chatEntry = {
      conversationId: cid,
      chatNumber,
      topicLabel,
      roleLabel: preferredInitRole,
      isSubagent: isSub,
      parentConversationId: isSub ? parentCid : '',
      agentKind: isSub ? (subMeta.agentKind || existingChat?.agentKind || 'subagent') : '',
      spawnedSubagentRoles: {
        ...(existingChat?.spawnedSubagentRoles || {}),
        ...(tailSnapshot?.spawnedSubagentRoles || {}),
      },
      projectName: projName,
      projectNameEn: isUnscopedInit ? UNSCOPED_CHAT_PROJECT_EN : projName,
      ...(isUnscopedInit ? { isUnscopedChat: true } : {}),
      workspaceRoot: effectiveInitWs,
      transcriptPath: resolvedTranscript,
      baselineDoneStepKey,
      status: 'running',
      grade: String(grade || 'M').toUpperCase(),
      currentStep,
      totalSteps,
      percent: initialPercent,
      highWaterStep: currentStep,
      highWaterPercent: initialPercent,
      planStepsApplied,
      orchestratorSession: Boolean(isOrchestratorMode),
      pendingPlanHandoff: false,
      planHandedOffAt: 0,
      preStopPercent: 0,
      preStopStep: 0,
      inspectedTargets: [],
      editedTargets: [],
      editedSymbols: [],
      activeSkills: [],
      ramSavedTokens: 0,
      backgroundTasks: tailSnapshot.exists ? normalizeBackgroundTasksList(tailSnapshot.backgroundTasks) : (Array.isArray(existingChat?.backgroundTasks) ? normalizeBackgroundTasksList(existingChat.backgroundTasks) : []),
      backgroundTasksTotalCount: tailSnapshot.exists
        ? Math.max(Array.isArray(tailSnapshot.backgroundTasks) ? tailSnapshot.backgroundTasks.length : 0, Math.round(Number(tailSnapshot.backgroundTasksTotalCount || 0)))
        : Math.max(0, Math.round(Number(existingChat?.backgroundTasksTotalCount || 0))),
      stepTitle,
      stageLabel: `Этап ${currentStep} из ${totalSteps}`,
      formattedText: buildFormattedProgressText({ status: 'running', currentStep, totalSteps, stepTitle }),
      steps: syncStepsArray(steps, currentStep, 'running'),
      inFlightTool: false,
      inFlightToolName: '',
      lastPreToolAt: now,
      lastPostToolAt: 0,
      toolOpsCount: 0,
      editedFilesCount: 0,
      completedAt: 0,
      promptPreview: String(userPrompt || '').trim().slice(0, 120),
      workflowParentCheckedAt: Number(existingChat?.workflowParentCheckedAt || 0) || now,
      startedAt: existingChat?.startedAt || resolveTranscriptBirthMs(resolvedTranscript, now),
      updatedAt: now,
    };

    chatsMap[cid] = chatEntry;
    state.chatRegistry = registry;
    state.chats = chatsMap;
    const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveInitWs);
    return hydrateStateWithPrimary(state, visible, projName, effectiveInitWs);
  }, { maxWaitMs: 1200, staleLockMs: 3500 });
}

/**
 * Advances task progress monotonically when a tool is invoked (PreToolUse).
 * Never regresses currentStep or percent even if the AI revisits file reading mid-edit.
 */
export function advanceTaskProgressOnPreTool({
  conversationId = 'default',
  workspaceRoot = '',
  transcriptPath = '',
  toolName = '',
  filePath = '',
  commandLine = '',
  toolSummary = '',
  planText = '',
  checklistSteps = null,
  questionHint = '',
  symbolHint = '',
  role = '',
  swarmRole = '',
  swarmWorkerKind = '',
  parentConversationId = '',
  isSubagent = false,
  brainDirs = null,
} = {}) {
  ensureCacheDir();
  const now = Date.now();
  const cid = normalizeConversationId(conversationId);
  const rawCleanWs = sanitizeWorkspaceRoot(workspaceRoot);
  const cleanWs = rawCleanWs && !isBrainOrTempWorkspacePath(rawCleanWs) ? rawCleanWs : '';
  const shortFile = sanitizeFileBasename(filePath);
  const cleanSummary = String(toolSummary || '').trim();
  const cleanSym = String(symbolHint || '').trim();

  return updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (prev) => {
    const state = prev && typeof prev === 'object' ? { ...createDefaultProgressState(), ...prev } : createDefaultProgressState();
    const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, brainDirs, now);
    const chatsMap = deduped.chatsMap;
    state.chatRegistry = deduped.registry;

    const resolvedTranscript = resolveTranscriptPathForChat(cid, transcriptPath || chatsMap[cid]?.transcriptPath || '', brainDirs);
    const subMeta = resolvedTranscript
      ? inspectSubagentTranscriptMeta(resolvedTranscript)
      : { isSubagent: false, parentConversationId: '', agentKind: '', agentHint: '' };
    const wtPre = parseAntigravityWorktreePath(cleanWs || chatsMap[cid]?.workspaceRoot || '');
    let spawnedParent = findSpawnedParentInChatsMap(chatsMap, cid);
    const isSwarmWorker = swarmRole === 'swarm_worker' || subMeta.agentKind === 'swarm_worker' || Boolean(wtPre?.parentCid);
    if (
      !isSubagent &&
      !isSwarmWorker &&
      !subMeta.isSubagent &&
      !chatsMap[cid]?.isSubagent &&
      !spawnedParent &&
      (Array.isArray(brainDirs) || !chatsMap[cid]?.workflowParentCheckedAt)
    ) {
      if (refreshWorkflowParentRolesInChatsMap(chatsMap, { brainDirs, targetSubCids: [cid], now, hostBootAt: Number(state.hostBootAt || 0), state })) {
        spawnedParent = findSpawnedParentInChatsMap(chatsMap, cid);
      }
    }
    const effectiveIsSub = Boolean(isSubagent || isSwarmWorker || subMeta.isSubagent || chatsMap[cid]?.isSubagent || spawnedParent);
    let effectiveParentCid = normalizeConversationId(
      parentConversationId || subMeta.parentConversationId || wtPre?.parentCid || chatsMap[cid]?.parentConversationId || spawnedParent?.parentCid || ''
    );
    if (effectiveParentCid === 'default' || effectiveParentCid === cid) effectiveParentCid = '';

    const parentProjHint = effectiveParentCid ? chatsMap[effectiveParentCid]?.projectName || '' : '';
    const prevChatWsRaw = sanitizeWorkspaceRoot(chatsMap[cid]?.workspaceRoot || '');
    const prevChatWs = prevChatWsRaw && !isBrainOrTempWorkspacePath(prevChatWsRaw) ? prevChatWsRaw : '';
    const parentWsRaw = effectiveParentCid ? sanitizeWorkspaceRoot(chatsMap[effectiveParentCid]?.workspaceRoot || '') : '';
    const parentWsHint = parentWsRaw && !isBrainOrTempWorkspacePath(parentWsRaw) ? parentWsRaw : '';
    const effectiveWs = cleanWs || prevChatWs || parentWsHint || (effectiveIsSub ? sanitizeWorkspaceRoot(state.workspaceRoot || '') : '');
    const isUnscopedChat = !effectiveIsSub && !effectiveWs;
    const projName = effectiveWs
      ? extractProjectName(effectiveWs, parentProjHint || chatsMap[cid]?.projectName || state.projectName || '')
      : (isUnscopedChat
          ? UNSCOPED_CHAT_PROJECT_RU
          : extractProjectName('', parentProjHint || chatsMap[cid]?.projectName || state.projectName || ''));
    const preferredSubRole = effectiveIsSub
      ? (subMeta.agentHint || (chatsMap[cid]?.roleLabel && chatsMap[cid]?.roleLabel !== 'author' ? chatsMap[cid].roleLabel : '') || spawnedParent?.roleLabel || (swarmWorkerKind && swarmWorkerKind !== 'author' ? swarmWorkerKind : '') || chatsMap[cid]?.roleLabel || '')
      : '';
    let chatNumber = chatsMap[cid]?.chatNumber || 1;
    let registry = state.chatRegistry;
    if (!effectiveIsSub) {
      const assigned = assignChatNumber(state.chatRegistry, cid, projName, now);
      chatNumber = assigned.chatNumber;
      registry = assigned.registry;
    } else if (registry && Object.hasOwn(registry, cid)) {
      registry = { ...registry };
      delete registry[cid];
    }

    let chat = chatsMap[cid] ? { ...chatsMap[cid] } : null;
    const canReviveOrchestratorChat = Boolean(
      chat &&
      Array.isArray(chat.steps) &&
      chat.steps.length > 0 &&
      (isPendingPlanHandoffActive(chat, now) ||
        (chat.orchestratorSession && now - Number(chat.updatedAt || 0) <= ORCHESTRATOR_HANDOFF_TTL_MS))
    );
    if (chat && canReviveOrchestratorChat && (chat.status === 'idle' || chat.status === 'completed')) {
      const preStopPct = Number(chat.preStopPercent || 0);
      const prevHwPct = Number(chat.highWaterPercent || 0);
      const fallbackPct = prevHwPct > 0 && prevHwPct < 100 ? prevHwPct : (hasCodeEdits(chat) ? 86 : 32);
      const restoredPct = clampInt(preStopPct > 0 ? preStopPct : fallbackPct, 16, MAX_RUNNING_PERCENT, 32);
      const restoredStep = clampInt(chat.preStopStep || chat.highWaterStep || chat.currentStep || 1, 1, chat.steps.length, 1);
      chat = {
        ...chat,
        status: 'running',
        percent: restoredPct,
        highWaterPercent: restoredPct,
        currentStep: restoredStep,
        highWaterStep: restoredStep,
        completedAt: 0,
      };
      delete chat.stepTitleEn;
      delete chat.stageLabelEn;
      delete chat.formattedTextEn;
    } else if (!chat || chat.totalSteps <= 0 || chat.status === 'idle' || chat.status === 'completed') {
      const tailSnapshot = resolvedTranscript
      ? inspectTranscriptTurnState(resolvedTranscript, now, { hostBootAt: Number(state.hostBootAt || 0) })
      : { exists: false };
      const baselineDoneStepKey =
        tailSnapshot.exists && (tailSnapshot.state === 'completed' || tailSnapshot.state === 'waiting_user' || tailSnapshot.state === 'cancelled')
          ? tailSnapshot.stepKey
          : '';
      const freshSteps = buildDefaultStepsForGrade(effectiveIsSub ? 'S' : (chat?.grade || state.grade || 'M'), false, {
        matchedFiles: shortFile ? [shortFile] : [],
      });
      chat = {
        conversationId: cid,
        chatNumber,
        topicLabel: effectiveIsSub ? '' : (chat?.topicLabel || ''),
        roleLabel: preferredSubRole,
        isSubagent: effectiveIsSub,
        parentConversationId: effectiveIsSub ? effectiveParentCid : '',
        agentKind: isSwarmWorker ? 'swarm_worker' : (effectiveIsSub ? 'subagent' : ''),
        spawnedSubagentRoles: chat?.spawnedSubagentRoles || {},
        projectName: projName,
        projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
        ...(isUnscopedChat ? { isUnscopedChat: true } : {}),
        workspaceRoot: effectiveWs,
        transcriptPath: resolvedTranscript,
        baselineDoneStepKey,
        status: 'running',
        grade: effectiveIsSub ? 'S' : (chat?.grade || state.grade || 'M'),
        currentStep: 1,
        totalSteps: freshSteps.length,
        percent: 16,
        highWaterStep: 1,
        highWaterPercent: 16,
        planStepsApplied: false,
        inspectedTargets: [],
        editedTargets: [],
        editedSymbols: [],
        activeSkills: [],
        ramSavedTokens: 0,
        stepTitle: effectiveIsSub ? 'Запуск субагента' : 'Анализ задачи',
        steps: freshSteps,
        editedFilesCount: 0,
        toolOpsCount: 0,
        completedAt: 0,
        startedAt: chat?.startedAt || resolveTranscriptBirthMs(resolvedTranscript, now),
      };
    }

    if (effectiveIsSub && (!chat.isSubagent || (effectiveParentCid && chat.parentConversationId !== effectiveParentCid) || (preferredSubRole && (!chat.roleLabel || chat.roleLabel === 'author')))) {
      chat.isSubagent = true;
      if (effectiveParentCid) chat.parentConversationId = effectiveParentCid;
      if (!chat.agentKind) chat.agentKind = isSwarmWorker ? 'swarm_worker' : 'subagent';
      if (preferredSubRole && (!chat.roleLabel || chat.roleLabel === 'author')) chat.roleLabel = preferredSubRole;
      chat.topicLabel = '';
    }

    let effectiveSteps = Array.isArray(chat.steps) ? chat.steps.map((s) => ({ ...s })) : [];
    const frozenChecklistSteps = chat.checklistStepsApplied ? effectiveSteps.map((s) => ({ ...s })) : null;
    let planStepsApplied = Boolean(chat.planStepsApplied);
    let checklistStepsApplied = Boolean(chat.checklistStepsApplied);
    let checklistSignature = String(chat.checklistSignature || '');
    let checklistStepOps = Math.max(0, Number(chat.checklistStepOps || 0));
    let checklistOverride = false;
    const inspectedTargets = Array.isArray(chat.inspectedTargets) ? [...chat.inspectedTargets] : [];
    const editedTargets = Array.isArray(chat.editedTargets) ? [...chat.editedTargets] : [];
    const editedSymbols = Array.isArray(chat.editedSymbols) ? [...chat.editedSymbols] : [];
    const activeSkills = Array.isArray(chat.activeSkills) ? [...chat.activeSkills] : [];
    let ramSavedTokens = Math.max(0, Number(chat.ramSavedTokens || 0));

    let totalSteps = Math.max(1, clampInt(effectiveSteps.length || chat.totalSteps, 1, MAX_TIMELINE_STEPS, 3));
    const prevHighStep = clampInt(chat.highWaterStep || chat.currentStep || 1, 1, totalSteps, 1);
    const prevHighPct = clampInt(chat.highWaterPercent || chat.percent || 16, 10, MAX_RUNNING_PERCENT, 16);

    let hasEditedCode = hasCodeEdits(chat);
    let candidateStep = prevHighStep;
    let candidatePct = prevHighPct;
    let stepTitle = chat.stepTitle || 'Выполнение операции';
    const ops = Number(chat.toolOpsCount || 0) + 1;
    let cmdMeta = null;
    let pendingNewEditTarget = false;
    const isReadTool = toolName === 'read_file' || String(toolName).includes('ram_slice') || String(toolName).includes('ram_search') || String(toolName).includes('gpu_');
    const preSkillSlug = extractSkillSlugFromPath(filePath);
    if (preSkillSlug && isReadTool && !activeSkills.includes(preSkillSlug) && activeSkills.length < 6) {
      activeSkills.push(preSkillSlug);
    }
    if (RAM_GPU_TOOL_RE.test(String(toolName || ''))) {
      ramSavedTokens += RAM_SAVED_TOKENS_PER_CALL;
    }

    if (toolName === 'update_steps') {
      const normalizedChecklist = normalizeChecklistSteps(checklistSteps);
      if (normalizedChecklist.length > 0) {
        const nextSig = buildChecklistSignature(normalizedChecklist);
        checklistStepOps = nextSig === checklistSignature ? checklistStepOps : 0;
        checklistSignature = nextSig;
        checklistStepsApplied = true;
        checklistOverride = true;
        effectiveSteps = normalizedChecklist;
        const calc = computeChecklistProgress(effectiveSteps, checklistStepOps);
        totalSteps = calc.totalSteps;
        candidateStep = calc.currentStep;
        candidatePct = calc.percent;
        stepTitle = effectiveSteps[calc.currentStep - 1]?.title || 'Обновление чек-листа';
      } else {
        stepTitle = 'Обновление чек-листа';
      }
    } else if (toolName === 'exit_plan_mode') {
      const planSteps = planText ? extractStepsFromPlanText(planText, 24) : [];
      if (planSteps.length >= 2) {
        const isFollowUpWave = Boolean(chat.planStepsApplied || hasEditedCode);
        if (isFollowUpWave) {
          const completedPrefix = effectiveSteps
            .slice(0, prevHighStep)
            .map((s) => ({ ...s, status: 'completed' }));
          effectiveSteps = [
            ...completedPrefix,
            ...planSteps.map((s) => ({ ...s, status: 'pending' })),
          ]
            .slice(0, MAX_TIMELINE_STEPS)
            .map((s, i) => ({ ...s, index: i + 1 }));
          totalSteps = effectiveSteps.length;
          candidateStep = Math.min(totalSteps, completedPrefix.length + 1);
        } else {
          const prefix = effectiveSteps
            .slice(0, prevHighStep)
            .filter((s) => s && (s.kind === 'question' || s.source === 'live'));
          const hasQuestionPrefix = prefix.some((s) => s.kind === 'question');
          if (hasQuestionPrefix) {
            effectiveSteps = [
              ...prefix.map((s) => ({ ...s, status: 'completed' })),
              ...planSteps.map((s) => ({ ...s, status: 'pending' })),
            ]
              .slice(0, MAX_TIMELINE_STEPS)
              .map((s, i) => ({ ...s, index: i + 1 }));
            totalSteps = effectiveSteps.length;
            candidateStep = Math.min(totalSteps, prefix.length + 1);
          } else {
            effectiveSteps = planSteps.slice(0, MAX_TIMELINE_STEPS).map((s, i) => ({ ...s, index: i + 1 }));
            totalSteps = effectiveSteps.length;
            candidateStep = 1;
          }
        }
        planStepsApplied = true;
        candidatePct = hasEditedCode
          ? Math.min(MAX_RUNNING_PERCENT, Math.max(prevHighPct, 28))
          : Math.min(MAX_PRE_EDIT_PERCENT - 3, Math.max(24, prevHighPct));
        stepTitle = effectiveSteps[candidateStep - 1]?.title || effectiveSteps[0].title;
      } else {
        candidateStep = prevHighStep;
        stepTitle = 'Фиксация плана работ';
        candidatePct = hasEditedCode
          ? Math.min(MAX_RUNNING_PERCENT, Math.max(prevHighPct, 26))
          : Math.min(MAX_PRE_EDIT_PERCENT - 5, Math.max(22, prevHighPct));
      }
    } else if (isReadTool) {
      if (shortFile && !inspectedTargets.includes(shortFile) && inspectedTargets.length < 6) {
        inspectedTargets.push(shortFile);
      }
      if (hasEditedCode) {
        candidateStep = prevHighStep;
        stepTitle = shortFile ? `Уточнение ${shortFile}` : (cleanSummary ? compactTechnicalStepLabel(cleanSummary, 30).title : 'Дополнительная сверка кода');
        candidatePct = Math.min(MAX_RUNNING_PERCENT, prevHighPct + 2);
      } else {
        const prevIdx = Math.max(0, Math.min(effectiveSteps.length - 1, prevHighStep - 1));
        const curSlot = effectiveSteps[prevIdx];
        if (curSlot?.kind === 'recon' || (prevHighStep === 1 && curSlot?.kind !== 'question')) {
          candidateStep = prevHighStep;
          if (effectiveSteps[prevIdx]) effectiveSteps[prevIdx].kind = 'recon';
        } else if (curSlot?.kind === 'question' || chat.status === 'waiting_user' || curSlot?.source === 'live') {
          const nextIdx = prevIdx + 1;
          const nextSlot = effectiveSteps[nextIdx];
          if (
            nextSlot &&
            nextSlot.kind !== 'question' &&
            nextSlot.kind !== 'test' &&
            nextSlot.kind !== 'edit' &&
            nextSlot.source !== 'live' &&
            !/патч|правк|модифик/i.test(String(nextSlot.title || ''))
          ) {
            effectiveSteps[nextIdx] = { ...nextSlot, kind: 'recon', source: 'live', status: 'running' };
            candidateStep = nextIdx + 1;
          } else {
            const rLabel = shortFile ? `Чтение ${shortFile}` : (cleanSummary ? compactTechnicalStepLabel(cleanSummary, 30).title : 'Анализ контекста');
            const ins = insertOrAppendStep(effectiveSteps, nextIdx, {
              title: rLabel,
              fullTitle: shortFile ? `Дополнительное чтение ${shortFile}` : rLabel,
              source: 'live',
              kind: 'recon',
              status: 'running',
            });
            effectiveSteps = ins.steps;
            candidateStep = ins.stepNum;
            effectiveSteps = ensurePendingTailAfter(effectiveSteps, candidateStep - 1, { grade: chat.grade || 'M' });
          }
        } else {
          candidateStep = prevHighStep;
          if (effectiveSteps[prevIdx] && effectiveSteps[prevIdx].kind !== 'question') {
            effectiveSteps[prevIdx].kind = 'recon';
          }
        }
        totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
        stepTitle = shortFile ? `Чтение ${shortFile}` : (cleanSummary ? compactTechnicalStepLabel(cleanSummary, 30).title : 'Анализ контекста');
        candidatePct = Math.min(MAX_PRE_EDIT_PERCENT - 3, Math.max(18, Math.min(prevHighPct, MAX_PRE_EDIT_PERCENT - 5) + 3));
      }
    } else if (toolName === 'ask_question') {
      const qMeta = buildQuestionStepMeta(questionHint);
      const prevIdx = Math.max(0, Math.min(effectiveSteps.length - 1, prevHighStep - 1));
      const curSlot = effectiveSteps[prevIdx];
      let qIdx = prevIdx;
      if (curSlot && curSlot.kind === 'question') {
        effectiveSteps[prevIdx] = {
          ...curSlot,
          title: qMeta.title,
          fullTitle: qMeta.fullTitle,
          activeDetail: qMeta.fullTitle,
          source: 'live',
          kind: 'question',
        };
        candidateStep = prevHighStep;
      } else if (curSlot && curSlot.source === 'live') {
        const ins = insertOrAppendStep(effectiveSteps, prevHighStep, {
          title: qMeta.title,
          fullTitle: qMeta.fullTitle,
          activeDetail: qMeta.fullTitle,
          source: 'live',
          kind: 'question',
          status: 'waiting_user',
        });
        effectiveSteps = ins.steps;
        candidateStep = ins.stepNum;
        qIdx = ins.stepNum - 1;
      } else {
        effectiveSteps[prevIdx] = {
          ...(curSlot || {}),
          index: prevIdx + 1,
          title: qMeta.title,
          fullTitle: qMeta.fullTitle,
          activeDetail: qMeta.fullTitle,
          source: 'live',
          kind: 'question',
        };
        candidateStep = prevHighStep;
      }
      if (!hasEditedCode) {
        effectiveSteps = ensurePendingTailAfter(effectiveSteps, qIdx, { grade: chat.grade || 'M' });
      }
      totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
      stepTitle = 'Ожидание ответа пользователя';
      candidatePct = hasEditedCode
        ? Math.min(84, Math.max(prevHighPct, 54))
        : Math.min(MAX_PRE_EDIT_PERCENT - 5, Math.max(24, Math.min(prevHighPct, 28) + 2));
    } else if (toolName === 'invoke_subagent' || toolName === 'swarm') {
      const prevIdx = Math.max(0, Math.min(effectiveSteps.length - 1, prevHighStep - 1));
      const curSlot = effectiveSteps[prevIdx];
      const prefix = toolName === 'swarm' ? 'Рой' : 'Агент';
      const subLabel = compactTechnicalStepLabel(role ? `${prefix}: ${role}` : (cleanSummary || 'Параллельные агенты'), 30).title;
      const subFull = role ? `${prefix}: ${role}` : (cleanSummary || 'Параллельная работа субагентов');
      if (curSlot && curSlot.kind === 'subagent') {
        candidateStep = prevHighStep;
      } else if (prevHighStep >= 2 && curSlot && curSlot.source !== 'live' && curSlot.kind !== 'question' && curSlot.kind !== 'test' && curSlot.kind !== 'edit') {
        effectiveSteps[prevIdx] = { ...curSlot, kind: 'subagent' };
        candidateStep = prevHighStep;
      } else {
        const insIdx = prevHighStep;
        const nextSlot = effectiveSteps[insIdx];
        if (
          nextSlot &&
          nextSlot.source !== 'live' &&
          nextSlot.kind !== 'question' &&
          nextSlot.kind !== 'test' &&
          nextSlot.kind !== 'edit' &&
          !/патч|правк|модифик/i.test(String(nextSlot.title || ''))
        ) {
          effectiveSteps[insIdx] = { ...nextSlot, kind: 'subagent' };
          candidateStep = insIdx + 1;
        } else {
          const ins = insertOrAppendStep(effectiveSteps, insIdx, {
            title: subLabel,
            fullTitle: subFull,
            source: 'live',
            kind: 'subagent',
            status: 'running',
          });
          effectiveSteps = ins.steps;
          candidateStep = ins.stepNum;
          effectiveSteps = ensurePendingTailAfter(effectiveSteps, candidateStep - 1, { grade: chat.grade || 'M' });
        }
      }
      totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
      stepTitle = role ? `Субагент: ${String(role).slice(0, 32)}` : 'Параллельная работа агентов';
      candidatePct = hasEditedCode
        ? Math.min(76, Math.max(prevHighPct + 8, 44))
        : Math.min(MAX_PRE_EDIT_PERCENT, Math.max(24, Math.min(prevHighPct, 30) + 4));
    } else if (toolName === 'edit_file' || toolName === 'write_file') {
      hasEditedCode = true;
      const isNewEditTarget = Boolean(shortFile && !editedTargets.includes(shortFile));
      pendingNewEditTarget = isNewEditTarget;
      if (isNewEditTarget && editedTargets.length < 16) {
        editedTargets.push(shortFile);
      }
      if (cleanSym && !editedSymbols.includes(cleanSym) && editedSymbols.length < 5) {
        editedSymbols.push(cleanSym);
      }
      const prevIdx = Math.max(0, Math.min(effectiveSteps.length - 1, prevHighStep - 1));
      const curSlot = effectiveSteps[prevIdx];
      const nextSlot = effectiveSteps[prevIdx + 1];
      const canUseSlotForEdit = (s, idx) => Boolean(s) && s.kind !== 'question' && s.kind !== 'test' && (
        s.kind === 'edit' || (s.source !== 'live' && idx < effectiveSteps.length - 1)
      );

      if (planStepsApplied && totalSteps >= 5 && !isNewEditTarget && prevHighStep >= 2) {
        candidateStep = prevHighStep;
      } else if (curSlot && curSlot.kind === 'edit') {
        candidateStep = prevHighStep;
      } else if (prevHighStep >= 2 && canUseSlotForEdit(curSlot, prevIdx)) {
        effectiveSteps[prevIdx] = { ...curSlot, kind: 'edit' };
        candidateStep = prevHighStep;
      } else if (canUseSlotForEdit(nextSlot, prevIdx + 1)) {
        effectiveSteps[prevIdx + 1] = { ...nextSlot, kind: 'edit' };
        candidateStep = prevIdx + 2;
      } else {
        const eTitle = shortFile ? `Патч ${shortFile}` : 'Внесение патчей';
        const insIdx = prevHighStep === 1 && curSlot?.source !== 'live' && curSlot?.kind !== 'question' ? 1 : prevIdx + 1;
        const ins = insertOrAppendStep(effectiveSteps, Math.min(effectiveSteps.length, insIdx), {
          title: eTitle,
          fullTitle: shortFile ? `Модификация: ${shortFile}` : 'Модификация кода',
          source: 'live',
          kind: 'edit',
          status: 'running',
        });
        effectiveSteps = ins.steps;
        candidateStep = ins.stepNum;
        effectiveSteps = ensurePendingTailAfter(effectiveSteps, candidateStep - 1, { grade: chat.grade || 'M' });
      }
      totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
      stepTitle = shortFile ? `Правка ${shortFile}` : 'Модификация кода';
      const baseEditPct = totalSteps >= 4 ? 50 : 52;
      candidatePct = Math.min(86, Math.max(prevHighPct + 7, baseEditPct));
    } else if (toolName === 'run_command') {
      cmdMeta = formatCommandStepLabel(commandLine, cleanSummary, false);
      const prevIdx = Math.max(0, Math.min(effectiveSteps.length - 1, prevHighStep - 1));
      const curSlot = effectiveSteps[prevIdx];
      if (cmdMeta.isReconCmd && !hasEditedCode) {
        if (curSlot && curSlot.kind === 'cmd_recon') {
          candidateStep = prevHighStep;
        } else if (
          curSlot &&
          curSlot.source !== 'live' &&
          curSlot.kind !== 'question' &&
          curSlot.kind !== 'test' &&
          curSlot.kind !== 'edit' &&
          (prevHighStep === 1 || !/патч|правк|модифик/i.test(String(curSlot.title || '')))
        ) {
          effectiveSteps[prevIdx] = { ...curSlot, kind: 'cmd_recon' };
          candidateStep = prevHighStep;
        } else {
          const ins = insertOrAppendStep(effectiveSteps, prevIdx + 1, {
            title: cmdMeta.title,
            fullTitle: cmdMeta.fullTitle,
            activeDetail: cmdMeta.fullTitle,
            source: 'live',
            kind: 'cmd_recon',
            status: 'running',
          });
          effectiveSteps = ins.steps;
          candidateStep = ins.stepNum;
          effectiveSteps = ensurePendingTailAfter(effectiveSteps, candidateStep - 1, { grade: chat.grade || 'M' });
        }
        totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
        stepTitle = cmdMeta.title;
        candidatePct = Math.min(MAX_PRE_EDIT_PERCENT - 2, Math.max(20, Math.min(prevHighPct, MAX_PRE_EDIT_PERCENT - 5) + 4));
      } else if (cmdMeta.isTestCmd) {
        if (!hasEditedCode) {
          if (curSlot && curSlot.kind === 'test') {
            candidateStep = prevHighStep;
          } else {
            const ins = insertOrAppendStep(effectiveSteps, prevIdx + 1, {
              title: cmdMeta.title,
              fullTitle: cmdMeta.fullTitle,
              activeDetail: cmdMeta.fullTitle,
              source: 'live',
              kind: 'test',
              status: 'running',
            });
            effectiveSteps = ins.steps;
            candidateStep = ins.stepNum;
            effectiveSteps = ensurePendingTailAfter(effectiveSteps, candidateStep - 1, { grade: chat.grade || 'M' });
          }
          totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
          stepTitle = cmdMeta.title;
          candidatePct = Math.min(MAX_PRE_EDIT_PERCENT, Math.max(24, Math.min(prevHighPct, 31) + 4));
        } else {
          const lastIdx = effectiveSteps.length - 1;
          const lastSlot = effectiveSteps[lastIdx];
          if (lastSlot && (lastSlot.kind === 'question' || (lastSlot.source === 'live' && lastSlot.kind && lastSlot.kind !== 'test'))) {
            const ins = insertOrAppendStep(effectiveSteps, effectiveSteps.length, {
              title: cmdMeta.title,
              fullTitle: cmdMeta.fullTitle,
              activeDetail: cmdMeta.fullTitle,
              source: 'live',
              kind: 'test',
              status: 'running',
            });
            effectiveSteps = ins.steps;
            candidateStep = ins.stepNum;
          } else {
            if (lastSlot) effectiveSteps[lastIdx] = { ...lastSlot, kind: 'test' };
            candidateStep = effectiveSteps.length;
          }
          totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
          stepTitle = cmdMeta.title;
          candidatePct = Math.min(MAX_RUNNING_PERCENT, Math.max(prevHighPct + 4, 86));
        }
      } else {
        if (curSlot && curSlot.kind === 'cmd') {
          candidateStep = prevHighStep;
        } else {
          const nextSlot = effectiveSteps[prevIdx + 1];
          if (prevHighStep >= 2 && curSlot && curSlot.kind !== 'question' && curSlot.kind !== 'test' && curSlot.kind !== 'edit' && curSlot.source !== 'live') {
            effectiveSteps[prevIdx] = { ...curSlot, kind: 'cmd' };
            candidateStep = prevHighStep;
          } else if (nextSlot && nextSlot.kind !== 'question' && nextSlot.kind !== 'test' && nextSlot.kind !== 'edit' && nextSlot.source !== 'live') {
            effectiveSteps[prevIdx + 1] = { ...nextSlot, kind: 'cmd' };
            candidateStep = prevIdx + 2;
          } else {
            const ins = insertOrAppendStep(effectiveSteps, prevIdx + 1, {
              title: cmdMeta.title,
              fullTitle: cmdMeta.fullTitle,
              activeDetail: cmdMeta.fullTitle,
              source: 'live',
              kind: 'cmd',
              status: 'running',
            });
            effectiveSteps = ins.steps;
            candidateStep = ins.stepNum;
            effectiveSteps = ensurePendingTailAfter(effectiveSteps, candidateStep - 1, { grade: chat.grade || 'M' });
          }
        }
        totalSteps = Math.max(1, Math.min(MAX_TIMELINE_STEPS, effectiveSteps.length));
        stepTitle = cmdMeta.title;
        candidatePct = hasEditedCode
          ? Math.min(88, Math.max(prevHighPct + 5, 48))
          : Math.min(MAX_PRE_EDIT_PERCENT, Math.max(24, Math.min(prevHighPct, 31) + 4));
      }
    }

    const effectiveStatus = toolName === 'ask_question' ? 'waiting_user' : 'running';
    let currentStep;
    let percent;
    let updatedSteps;
    if (checklistStepsApplied && checklistOverride) {
      currentStep = Math.min(totalSteps, Math.max(1, candidateStep));
      percent = clampInt(candidatePct, 0, MAX_RUNNING_PERCENT, 4);
      updatedSteps = effectiveSteps.map((s, i) => ({ ...s, index: i + 1 }));
    } else if (checklistStepsApplied && Array.isArray(frozenChecklistSteps) && frozenChecklistSteps.length > 0) {
      checklistStepOps += 1;
      const calc = computeChecklistProgress(frozenChecklistSteps, checklistStepOps);
      totalSteps = calc.totalSteps;
      currentStep = calc.currentStep;
      percent = calc.percent;
      updatedSteps = frozenChecklistSteps.map((s, i) => ({ ...s, index: i + 1 }));
    } else {
      currentStep = toolName === 'exit_plan_mode' && planStepsApplied
        ? Math.min(totalSteps, Math.max(1, candidateStep))
        : Math.min(totalSteps, Math.max(prevHighStep, candidateStep));
      percent = computeStepBoundPercent({
        currentStep,
        totalSteps,
        candidatePct,
        prevHighPct,
        hasEditedCode,
        isError: false,
      });
      updatedSteps = syncStepsArray(effectiveSteps, currentStep, effectiveStatus);
    }
    const canMutateChip = (idx) => !checklistStepsApplied && updatedSteps[idx] && updatedSteps[idx].source !== 'plan' && updatedSteps[idx].source !== 'explicit' && updatedSteps[idx].kind !== 'question';

    if (isReadTool) {
      const reconIdx = updatedSteps[currentStep - 1]?.kind === 'recon' ? (currentStep - 1) : 0;
      if (canMutateChip(reconIdx)) {
        updatedSteps[reconIdx].kind = 'recon';
        if (inspectedTargets.length > 0 && reconIdx === 0) {
          updatedSteps[reconIdx].title = compactTechnicalStepLabel(`RAM-срез ${formatTargetFilesCompact(inspectedTargets, 18)}`, 30).title;
          updatedSteps[reconIdx].fullTitle = `Чтение срезов и зависимостей: ${inspectedTargets.join(', ')}`.slice(0, 140);
          updatedSteps[reconIdx].source = 'live';
        } else if (shortFile) {
          updatedSteps[reconIdx].title = compactTechnicalStepLabel(`Чтение ${shortFile}`, 30).title;
          updatedSteps[reconIdx].fullTitle = `Чтение и анализ ${shortFile}`.slice(0, 140);
          updatedSteps[reconIdx].source = 'live';
        } else if (cleanSummary) {
          const sumLbl = compactTechnicalStepLabel(cleanSummary, 30);
          if (sumLbl.title) {
            updatedSteps[reconIdx].title = sumLbl.title;
            updatedSteps[reconIdx].fullTitle = sumLbl.fullTitle;
            updatedSteps[reconIdx].source = 'live';
          }
        }
      }
    } else if (toolName === 'edit_file' || toolName === 'write_file') {
      const editIdx = Math.min(updatedSteps.length - 1, Math.max(0, currentStep - 1));
      const symText = editedSymbols.length > 0 ? ` (${editedSymbols.join(', ')})` : '';
      const fullEditDesc = `Модификация: ${editedTargets.join(', ') || 'файлы'}${symText}`.slice(0, 140);
      if (updatedSteps[editIdx] && updatedSteps[editIdx].kind !== 'question') {
        updatedSteps[editIdx].kind = 'edit';
        updatedSteps[editIdx].activeDetail = fullEditDesc;
        if (canMutateChip(editIdx)) {
          const chipRaw = editedTargets.length === 1 && cleanSym
            ? `Патч ${editedTargets[0]} · ${cleanSym}`
            : (editedTargets.length > 0 ? `Патч ${formatTargetFilesCompact(editedTargets, 22)}` : 'Модификация кода');
          updatedSteps[editIdx].title = compactTechnicalStepLabel(chipRaw, 30).title;
          updatedSteps[editIdx].fullTitle = fullEditDesc;
          updatedSteps[editIdx].source = 'live';
        }
      }
    } else if (toolName === 'invoke_subagent' || toolName === 'swarm') {
      const subIdx = Math.min(updatedSteps.length - 1, Math.max(0, currentStep - 1));
      if (canMutateChip(subIdx)) {
        const prefix = toolName === 'swarm' ? 'Рой' : 'Агент';
        const raw = role ? `${prefix}: ${role}` : (cleanSummary || 'Параллельные агенты');
        const lbl = compactTechnicalStepLabel(raw, 30);
        updatedSteps[subIdx].kind = 'subagent';
        if (lbl.title) {
          updatedSteps[subIdx].title = lbl.title;
          updatedSteps[subIdx].fullTitle = lbl.fullTitle;
          updatedSteps[subIdx].source = 'live';
        }
      }
    } else if (toolName === 'run_command' && cmdMeta) {
      const cmdIdx = Math.min(updatedSteps.length - 1, Math.max(0, currentStep - 1));
      if (updatedSteps[cmdIdx] && updatedSteps[cmdIdx].kind !== 'question') {
        updatedSteps[cmdIdx].kind = updatedSteps[cmdIdx].kind || (cmdMeta.isReconCmd ? 'cmd_recon' : (cmdMeta.isTestCmd ? 'test' : 'cmd'));
        updatedSteps[cmdIdx].activeDetail = cmdMeta.fullTitle;
        if (canMutateChip(cmdIdx)) {
          updatedSteps[cmdIdx].title = cmdMeta.title;
          updatedSteps[cmdIdx].fullTitle = cmdMeta.fullTitle;
          updatedSteps[cmdIdx].source = 'live';
        }
      }
    }

    if (updatedSteps[currentStep - 1] && stepTitle && !updatedSteps[currentStep - 1].activeDetail) {
      updatedSteps[currentStep - 1].activeDetail = stepTitle;
    }

    const stageLabel = `Этап ${currentStep} из ${totalSteps}`;
    const nextPendingHandoff = toolName === 'exit_plan_mode'
      ? true
      : (toolName === 'ask_question' ? Boolean(chat.pendingPlanHandoff) : false);
    const hasPostHook = POST_TOOL_HOOK_TOOLS.has(toolName);
    const updatedChat = {
      ...chat,
      conversationId: cid,
      chatNumber,
      isSubagent: effectiveIsSub,
      parentConversationId: effectiveIsSub ? effectiveParentCid : '',
      agentKind: isSwarmWorker ? 'swarm_worker' : (effectiveIsSub ? (chat.agentKind || 'subagent') : ''),
      roleLabel: preferredSubRole,
      projectName: projName,
      projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
      workspaceRoot: effectiveWs,
      transcriptPath: resolvedTranscript || chat.transcriptPath || '',
      status: effectiveStatus,
      currentStep,
      totalSteps,
      percent,
      highWaterStep: currentStep,
      highWaterPercent: percent,
      planStepsApplied,
      checklistStepsApplied,
      checklistSignature,
      checklistStepOps,
      orchestratorSession: Boolean(chat.orchestratorSession || toolName === 'exit_plan_mode'),
      pendingPlanHandoff: nextPendingHandoff,
      planHandedOffAt: toolName === 'exit_plan_mode' ? now : Number(chat.planHandedOffAt || 0),
      pendingNewEditTarget,
      inspectedTargets,
      editedTargets,
      editedSymbols,
      activeSkills,
      ramSavedTokens,
      stepTitle,
      stageLabel,
      formattedText: buildFormattedProgressText({ status: effectiveStatus, currentStep, totalSteps, stepTitle }),
      steps: updatedSteps,
      inFlightTool: hasPostHook,
      inFlightToolName: hasPostHook ? toolName : '',
      bgInFlight: false,
      lastPreToolAt: now,
      toolOpsCount: ops,
      workflowParentCheckedAt: Number(chat.workflowParentCheckedAt || 0) || now,
      completedAt: 0,
      updatedAt: now,
    };
    clearStaleEnLabels(updatedChat);
    if (isUnscopedChat) updatedChat.isUnscopedChat = true;
    else delete updatedChat.isUnscopedChat;

    chatsMap[cid] = updatedChat;
    state.chatRegistry = registry;
    state.chats = chatsMap;
    const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
    return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
  }, { maxWaitMs: 800, staleLockMs: 3000 });
}

/**
 * Updates task progress monotonically when a tool finishes (PostToolUse).
 * Caps running progress at MAX_RUNNING_PERCENT (92%); final 100% is unlocked when transcript.jsonl records turn completion.
 */
export function recordTaskProgressOnPostTool({
  conversationId = 'default',
  workspaceRoot = '',
  transcriptPath = '',
  toolName = '',
  filePath = '',
  verifyOk = true,
  microTestsRan = false,
  dependentsCount = 0,
  brokenContractsCount = 0,
  testFile = '',
  commandLine = '',
  toolSummary = '',
  hasError = false,
  brainDirs = null,
} = {}) {
  ensureCacheDir();
  const now = Date.now();
  const cid = normalizeConversationId(conversationId);
  const rawCleanWs = sanitizeWorkspaceRoot(workspaceRoot);
  const cleanWs = rawCleanWs && !isBrainOrTempWorkspacePath(rawCleanWs) ? rawCleanWs : '';
  const shortFile = sanitizeFileBasename(filePath);
  const cleanTestFile = sanitizeFileBasename(testFile);
  const cleanSummary = String(toolSummary || '').trim();

  return updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (prev) => {
    const state = prev && typeof prev === 'object' ? { ...createDefaultProgressState(), ...prev } : createDefaultProgressState();
    const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, brainDirs, now);
    const chatsMap = deduped.chatsMap;
    state.chatRegistry = deduped.registry;

    const resolvedTranscript = resolveTranscriptPathForChat(cid, transcriptPath || chatsMap[cid]?.transcriptPath || '', brainDirs);
    const subMeta = resolvedTranscript
      ? inspectSubagentTranscriptMeta(resolvedTranscript)
      : { isSubagent: false, parentConversationId: '', agentKind: '', agentHint: '' };
    const wtPost = parseAntigravityWorktreePath(cleanWs || chatsMap[cid]?.workspaceRoot || '');
    const effectiveIsSub = Boolean(subMeta.isSubagent || wtPost?.parentCid || chatsMap[cid]?.isSubagent);
    let effectiveParentCid = normalizeConversationId(subMeta.parentConversationId || wtPost?.parentCid || chatsMap[cid]?.parentConversationId || '');
    if (effectiveParentCid === 'default' || effectiveParentCid === cid) effectiveParentCid = '';
    const parentProjHint = effectiveParentCid ? chatsMap[effectiveParentCid]?.projectName || '' : '';

    const prevChatWsRaw = sanitizeWorkspaceRoot(chatsMap[cid]?.workspaceRoot || '');
    const prevChatWs = prevChatWsRaw && !isBrainOrTempWorkspacePath(prevChatWsRaw) ? prevChatWsRaw : '';
    const effectiveWs = cleanWs || prevChatWs || (effectiveParentCid ? sanitizeWorkspaceRoot(chatsMap[effectiveParentCid]?.workspaceRoot || '') : '') || (effectiveIsSub ? sanitizeWorkspaceRoot(state.workspaceRoot || '') : '');
    const isUnscopedChat = !effectiveIsSub && !effectiveWs;
    const projName = effectiveWs
      ? extractProjectName(effectiveWs, parentProjHint || chatsMap[cid]?.projectName || state.projectName || '')
      : (isUnscopedChat ? UNSCOPED_CHAT_PROJECT_RU : extractProjectName('', parentProjHint || chatsMap[cid]?.projectName || state.projectName || ''));
    let chatNumber = chatsMap[cid]?.chatNumber || 1;
    let registry = state.chatRegistry;
    if (!effectiveIsSub) {
      const assigned = assignChatNumber(state.chatRegistry, cid, projName, now);
      chatNumber = assigned.chatNumber;
      registry = assigned.registry;
    }

    const baseSteps = chatsMap[cid]?.steps?.length
      ? chatsMap[cid].steps
      : buildDefaultStepsForGrade(effectiveIsSub ? 'S' : (state.grade || 'M'), false, {
          matchedFiles: shortFile ? [shortFile] : [],
        });
    const chat = chatsMap[cid]
      ? { ...chatsMap[cid] }
      : {
          conversationId: cid,
          chatNumber,
          isSubagent: effectiveIsSub,
          parentConversationId: effectiveIsSub ? effectiveParentCid : '',
          agentKind: subMeta.agentKind || (effectiveIsSub ? 'subagent' : ''),
          roleLabel: effectiveIsSub ? (subMeta.agentHint || '') : '',
          projectName: projName,
          projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
          ...(isUnscopedChat ? { isUnscopedChat: true } : {}),
          workspaceRoot: effectiveWs,
          transcriptPath: resolvedTranscript,
          status: 'running',
          grade: effectiveIsSub ? 'S' : (state.grade || 'M'),
          currentStep: 1,
          totalSteps: baseSteps.length,
          percent: 20,
          highWaterStep: 1,
          highWaterPercent: 20,
          planStepsApplied: false,
          inspectedTargets: [],
          editedTargets: [],
          editedSymbols: [],
          steps: baseSteps,
          editedFilesCount: 0,
          startedAt: resolveTranscriptBirthMs(resolvedTranscript, now),
        };

    const editedTargets = Array.isArray(chat.editedTargets) ? [...chat.editedTargets] : [];
    const totalSteps = Math.max(1, clampInt(chat.totalSteps, 1, MAX_TIMELINE_STEPS, 3));
    const prevHighStep = clampInt(chat.highWaterStep || chat.currentStep || 1, 1, totalSteps, 1);
    const prevHighPct = clampInt(chat.highWaterPercent || chat.percent || 20, 10, MAX_RUNNING_PERCENT, 20);
    let hasEditedCode = hasCodeEdits(chat);
    let candidateStep = prevHighStep;
    let candidatePct = prevHighPct;
    let status = 'running';
    let stepTitle = chat.stepTitle || 'Выполнение операции';
    let editedFilesCount = Number(chat.editedFilesCount || 0);
    let cmdMeta = null;

    if (toolName === 'edit_file' || toolName === 'write_file') {
      hasEditedCode = true;
      editedFilesCount += 1;
      const isNewEditedTarget = Boolean(chat.pendingNewEditTarget || (shortFile && !editedTargets.includes(shortFile)));
      if (shortFile && !editedTargets.includes(shortFile) && editedTargets.length < 16) {
        editedTargets.push(shortFile);
      }
      if (!verifyOk || hasError) {
        status = 'error';
        stepTitle = brokenContractsCount > 0
          ? `Сбой контракта (${brokenContractsCount})`
          : (shortFile ? `Ошибка проверки ${shortFile}` : 'Ошибка проверки синтаксиса');
      } else {
        const editIdx = Math.max(0, Math.min(totalSteps - 1, prevHighStep - 1));
        const nextIdx = editIdx + 1;
        const shouldAdvanceStep = !(chat.planStepsApplied && totalSteps >= 5) || isNewEditedTarget || prevHighStep === 1;
        if (shouldAdvanceStep) {
          if (totalSteps >= 4 && nextIdx < totalSteps && chat.steps?.[nextIdx]?.kind !== 'question' && chat.steps?.[nextIdx]?.kind !== 'test') {
            candidateStep = Math.max(prevHighStep, nextIdx + 1);
          } else if (totalSteps >= 4 && nextIdx < totalSteps - 1 && chat.steps?.[nextIdx]?.kind !== 'question') {
            candidateStep = Math.max(prevHighStep, nextIdx + 1);
          } else if (totalSteps === 3) {
            candidateStep = microTestsRan ? 3 : Math.max(prevHighStep, 2);
          }
        }
        candidatePct = microTestsRan
          ? Math.max(prevHighPct + 4, 88)
          : Math.min(88, Math.max(prevHighPct + 8, 68));
        stepTitle = shortFile
          ? (microTestsRan ? `Проверено: ${shortFile}` : `Обновлён ${shortFile}`)
          : 'Изменения проверены';
      }
    } else if (toolName === 'run_command') {
      cmdMeta = formatCommandStepLabel(commandLine, cleanSummary, true);
      if (hasError || !verifyOk) {
        status = 'error';
        stepTitle = 'Ошибка выполнения команды';
      } else if (cmdMeta.isReconCmd && !hasEditedCode) {
        candidateStep = prevHighStep;
        stepTitle = cmdMeta.postTitle || cmdMeta.title || 'Разведка завершена';
        candidatePct = Math.min(MAX_PRE_EDIT_PERCENT, Math.max(24, Math.min(prevHighPct, 31) + 2));
      } else if (cmdMeta.isTestCmd) {
        if (!hasEditedCode) {
          candidateStep = prevHighStep;
          stepTitle = cmdMeta.postTitle || cmdMeta.title || 'Базовая проверка завершена';
          candidatePct = Math.min(MAX_PRE_EDIT_PERCENT, Math.max(26, Math.min(prevHighPct, 32) + 3));
        } else {
          candidateStep = totalSteps;
          candidatePct = Math.min(MAX_RUNNING_PERCENT, Math.max(prevHighPct + 5, 90));
          stepTitle = cmdMeta.postTitle || 'Проверки пройдены · финализация';
        }
      } else {
        candidateStep = Math.min(totalSteps, Math.max(prevHighStep, 2));
        stepTitle = cmdMeta.postTitle || 'Команда выполнена';
        candidatePct = hasEditedCode
          ? Math.min(89, Math.max(prevHighPct + 6, 74))
          : Math.min(MAX_PRE_EDIT_PERCENT, Math.max(25, Math.min(prevHighPct, 31) + 3));
      }
    }

    let currentStep;
    let percent;
    let updatedSteps;
    let nextChecklistStepOps = Math.max(0, Number(chat.checklistStepOps || 0));
    if (chat.checklistStepsApplied && Array.isArray(chat.steps) && chat.steps.length > 0) {
      nextChecklistStepOps += 1;
      const calc = computeChecklistProgress(chat.steps, nextChecklistStepOps);
      currentStep = calc.currentStep;
      percent = calc.percent;
      updatedSteps = chat.steps.map((s, i) => ({ ...s, index: i + 1 }));
    } else {
      currentStep = Math.min(totalSteps, Math.max(prevHighStep, candidateStep));
      percent = computeStepBoundPercent({
        currentStep,
        totalSteps,
        candidatePct,
        prevHighPct,
        hasEditedCode,
        isError: status === 'error',
      });
      updatedSteps = syncStepsArray(chat.steps || [], currentStep, status);
    }
    const canMutateChip = (idx) => !chat.checklistStepsApplied && updatedSteps[idx] && updatedSteps[idx].source !== 'plan' && updatedSteps[idx].source !== 'explicit' && updatedSteps[idx].kind !== 'question';

    if (toolName === 'edit_file' || toolName === 'write_file') {
      if (verifyOk && !hasError) {
        const astIdx = Math.max(0, Math.min(updatedSteps.length - 1, prevHighStep));
        if (totalSteps >= 4 && astIdx < updatedSteps.length - 1 && canMutateChip(astIdx)) {
          const contractTitle = dependentsCount > 0
            ? `Контракты AST (${dependentsCount} завис.)`
            : 'Контракты AST и синтаксис ✓';
          updatedSteps[astIdx].title = compactTechnicalStepLabel(contractTitle, 30).title;
          updatedSteps[astIdx].fullTitle = dependentsCount > 0
            ? `Сверка импортов и контрактов (${dependentsCount} обратных зависимостей)`
            : 'Синтаксис и контракты импорта проверены';
          updatedSteps[astIdx].kind = updatedSteps[astIdx].kind || 'verify';
          updatedSteps[astIdx].source = 'live';
        }
        if (microTestsRan && cleanTestFile) {
          const lastIdx = updatedSteps.length - 1;
          if (canMutateChip(lastIdx)) {
            updatedSteps[lastIdx].title = compactTechnicalStepLabel(`Микро-тест ${cleanTestFile}`, 30).title;
            updatedSteps[lastIdx].fullTitle = `Test-Impact верификация: ${cleanTestFile} ✓`;
            updatedSteps[lastIdx].kind = 'test';
            updatedSteps[lastIdx].source = 'live';
          }
        }
      } else {
        const errIdx = Math.min(updatedSteps.length - 1, Math.max(0, currentStep - 1));
        if (updatedSteps[errIdx]) {
          if (brokenContractsCount > 0 && canMutateChip(errIdx)) {
            updatedSteps[errIdx].title = `Сбой контракта (${brokenContractsCount})`;
            updatedSteps[errIdx].fullTitle = `Нарушены контракты импорта (${brokenContractsCount} модулей)`;
            updatedSteps[errIdx].source = 'live';
          } else if (shortFile) {
            updatedSteps[errIdx].fullTitle = `Ошибка проверки: ${shortFile}`;
          }
        }
      }
    } else if (toolName === 'run_command' && cmdMeta) {
      const cmdIdx = Math.min(updatedSteps.length - 1, Math.max(0, currentStep - 1));
      if (updatedSteps[cmdIdx] && canMutateChip(cmdIdx)) {
        updatedSteps[cmdIdx].title = cmdMeta.title;
        updatedSteps[cmdIdx].fullTitle = (!hasError && verifyOk)
          ? cmdMeta.fullTitle
          : `Сбой команды: ${cmdMeta.fullTitle}`.slice(0, 140);
        updatedSteps[cmdIdx].source = 'live';
      }
    }

    const stageLabel = `Этап ${currentStep} из ${totalSteps}`;

    const updatedChat = {
      ...chat,
      conversationId: cid,
      chatNumber,
      isSubagent: effectiveIsSub,
      parentConversationId: effectiveIsSub ? effectiveParentCid : '',
      agentKind: subMeta.agentKind || chat.agentKind || (effectiveIsSub ? 'subagent' : ''),
      roleLabel: effectiveIsSub ? (chat.roleLabel || subMeta.agentHint || '') : '',
      projectName: projName,
      projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
      workspaceRoot: effectiveWs,
      transcriptPath: resolvedTranscript || chat.transcriptPath || '',
      status,
      currentStep,
      totalSteps,
      percent,
      highWaterStep: currentStep,
      highWaterPercent: percent,
      checklistStepOps: nextChecklistStepOps,
      pendingPlanHandoff: toolName === 'exit_plan_mode' ? Boolean(chat.pendingPlanHandoff) : false,
      pendingNewEditTarget: false,
      editedTargets,
      stepTitle,
      stageLabel,
      formattedText: buildFormattedProgressText({ status, currentStep, totalSteps, stepTitle }),
      steps: updatedSteps,
      inFlightTool: false,
      inFlightToolName: '',
      bgInFlight: false,
      lastPostToolAt: now,
      editedFilesCount,
      completedAt: 0,
      updatedAt: now,
    };
    clearStaleEnLabels(updatedChat);
    if (isUnscopedChat) updatedChat.isUnscopedChat = true;
    else delete updatedChat.isUnscopedChat;

    chatsMap[cid] = updatedChat;
    state.chatRegistry = registry;
    state.chats = chatsMap;
    const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
    return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
  }, { maxWaitMs: 1200, staleLockMs: 3500 });
}

/**
 * Explicitly sets the task progress stages, active step, and percentage (used by API / MCP / Demo).
 */
export function setExplicitTaskProgress({
  conversationId = 'default',
  parentConversationId = '',
  isSubagent = false,
  roleLabel = '',
  agentKind = '',
  workspaceRoot = '',
  topicLabel = '',
  currentStep,
  totalSteps,
  percent,
  stepTitle = '',
  status = 'running',
  steps = null,
} = {}) {
  ensureCacheDir();
  const now = Date.now();
  const cid = normalizeConversationId(conversationId);
  const rawCleanWs = sanitizeWorkspaceRoot(workspaceRoot);
  const cleanWs = rawCleanWs && !isBrainOrTempWorkspacePath(rawCleanWs) ? rawCleanWs : '';

  return updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (prev) => {
    const state = prev && typeof prev === 'object' ? { ...createDefaultProgressState(), ...prev } : createDefaultProgressState();
    const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, null, now);
    const chatsMap = deduped.chatsMap;
    state.chatRegistry = deduped.registry;

    const existing = chatsMap[cid] || null;
    const effectiveIsSub = Boolean(isSubagent || existing?.isSubagent);
    let effectiveParentCid = normalizeConversationId(parentConversationId || existing?.parentConversationId || '');
    const isDemoEntry = cid === 'demo' || cid.startsWith('demo-') || Boolean(existing?.isDemo) || Boolean(chatsMap.default?.isDemo);
    if ((effectiveParentCid === 'default' && !isDemoEntry) || effectiveParentCid === cid) effectiveParentCid = '';

    const effectiveWsRaw = sanitizeWorkspaceRoot(cleanWs || existing?.workspaceRoot || state.workspaceRoot || '');
    const effectiveWs = effectiveWsRaw && !isBrainOrTempWorkspacePath(effectiveWsRaw) ? effectiveWsRaw : '';
    const isUnscopedChat = Boolean(!effectiveIsSub && !isDemoEntry && !effectiveWs && existing?.isUnscopedChat);
    const projName = isUnscopedChat ? UNSCOPED_CHAT_PROJECT_RU : extractProjectName(effectiveWs);
    let chatNumber = existing?.chatNumber || 1;
    let registry = state.chatRegistry;
    if (!effectiveIsSub) {
      const assigned = assignChatNumber(state.chatRegistry, cid, projName, now);
      chatNumber = assigned.chatNumber;
      registry = assigned.registry;
    }

    const nextSteps = Array.isArray(steps) && steps.length > 0
      ? steps.map((s, idx) => {
          const title = String(s?.title || s || `Этап ${idx + 1}`).trim();
          return {
            index: idx + 1,
            title,
            fullTitle: String(s?.fullTitle || title).trim(),
            source: 'explicit',
            ...(s?.kind ? { kind: s.kind } : {}),
            status: 'pending',
          };
        })
      : (Array.isArray(existing?.steps) && existing.steps.length > 0 ? existing.steps : buildDefaultStepsForGrade(effectiveIsSub ? 'S' : 'L', false));

    const safeTotal = clampInt(totalSteps ?? nextSteps.length, 1, MAX_TIMELINE_STEPS, nextSteps.length || 4);
    const safeCurrent = clampInt(currentStep ?? existing?.currentStep ?? 1, 1, safeTotal, 1);
    const cleanStatus = ['idle', 'running', 'waiting_user', 'completed', 'error'].includes(String(status))
      ? String(status)
      : 'running';
    const computedPct = percent !== undefined && percent !== null
      ? clampInt(percent, 0, 100, 0)
      : cleanStatus === 'completed'
        ? 100
        : Math.round(((safeCurrent - 0.5) / safeTotal) * 100);
    const cleanTitle = sanitizeStepText(stepTitle || nextSteps[safeCurrent - 1]?.title || existing?.stepTitle || 'Выполнение задачи');

    const updatedChat = {
      ...(existing || {}),
      conversationId: cid,
      chatNumber,
      topicLabel: effectiveIsSub ? '' : (topicLabel || existing?.topicLabel || ''),
      roleLabel: effectiveIsSub ? (roleLabel || existing?.roleLabel || '') : '',
      isSubagent: effectiveIsSub,
      parentConversationId: effectiveIsSub ? effectiveParentCid : '',
      agentKind: effectiveIsSub ? (agentKind || existing?.agentKind || 'subagent') : '',
      projectName: projName,
      projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
      workspaceRoot: effectiveWs,
      isDemo: cid === 'demo' || cid === 'default' || cid.startsWith('demo-'),
      status: cleanStatus,
      currentStep: cleanStatus === 'idle' ? 0 : safeCurrent,
      totalSteps: cleanStatus === 'idle' ? 0 : safeTotal,
      percent: cleanStatus === 'idle' ? 0 : computedPct,
      highWaterStep: cleanStatus === 'idle' ? 0 : safeCurrent,
      highWaterPercent: cleanStatus === 'idle' ? 0 : computedPct,
      stepTitle: cleanStatus === 'idle' ? 'В ожидании задач' : cleanTitle,
      stageLabel: cleanStatus === 'idle' ? 'В ожидании задач' : `Этап ${safeCurrent} из ${safeTotal}`,
      formattedText: buildFormattedProgressText({
        status: cleanStatus,
        currentStep: safeCurrent,
        totalSteps: safeTotal,
        stepTitle: cleanTitle,
      }),
      steps: syncStepsArray(nextSteps, safeCurrent, cleanStatus),
      completedAt: cleanStatus === 'completed' ? now : 0,
      startedAt: existing?.startedAt || now,
      updatedAt: now,
    };
    if (cleanStatus === 'idle') {
      updatedChat.stepTitleEn = 'Waiting for tasks';
      updatedChat.stageLabelEn = 'Waiting for tasks';
      updatedChat.formattedTextEn = 'Waiting for tasks';
    } else {
      clearStaleEnLabels(updatedChat);
    }
    if (isUnscopedChat) updatedChat.isUnscopedChat = true;
    else delete updatedChat.isUnscopedChat;

    chatsMap[cid] = updatedChat;
    state.chatRegistry = registry;
    state.chats = chatsMap;
    const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, null, projName, effectiveWs);
    return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
  });
}

/**
 * Finalizes chat task progress immediately when the native Antigravity `Stop` lifecycle hook fires.
 * Preserves `waiting_user` pauses on unanswered `ask_question` prompts.
 */
export function finalizeTaskProgressOnStop({
  conversationId = 'default',
  workspaceRoot = '',
  transcriptPath = '',
  terminationReason = '',
  hasError = false,
  fullyIdle = true,
  isOrchestratorMode = false,
  brainDirs = null,
} = {}) {
  ensureCacheDir();
  const now = Date.now();
  const cid = normalizeConversationId(conversationId);
  const rawCleanWs = sanitizeWorkspaceRoot(workspaceRoot);
  const cleanWs = rawCleanWs && !isBrainOrTempWorkspacePath(rawCleanWs) ? rawCleanWs : '';

  return updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (prev) => {
    const state = prev && typeof prev === 'object' ? { ...createDefaultProgressState(), ...prev } : createDefaultProgressState();
    const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, brainDirs, now);
    const chatsMap = deduped.chatsMap;
    state.chatRegistry = deduped.registry;

    const existing = chatsMap[cid] || null;
    const wtStop = parseAntigravityWorktreePath(cleanWs || existing?.workspaceRoot || '');
    const effectiveIsSub = Boolean(existing?.isSubagent || wtStop?.parentCid);
    const parentStopCid = normalizeConversationId(wtStop?.parentCid || existing?.parentConversationId || '');
    const parentProjHint = parentStopCid && parentStopCid !== 'default' ? chatsMap[parentStopCid]?.projectName || '' : '';
    const prevChatWsRaw = sanitizeWorkspaceRoot(existing?.workspaceRoot || '');
    const prevChatWs = prevChatWsRaw && !isBrainOrTempWorkspacePath(prevChatWsRaw) ? prevChatWsRaw : '';
    const effectiveWs = cleanWs || prevChatWs || (parentStopCid && parentStopCid !== 'default' ? sanitizeWorkspaceRoot(chatsMap[parentStopCid]?.workspaceRoot || '') : '') || (effectiveIsSub ? sanitizeWorkspaceRoot(state.workspaceRoot || '') : '');
    const isUnscopedChat = Boolean(existing && !effectiveIsSub && !effectiveWs);
    const projName = effectiveWs
      ? extractProjectName(effectiveWs, parentProjHint || existing?.projectName || state.projectName || '')
      : (isUnscopedChat ? UNSCOPED_CHAT_PROJECT_RU : extractProjectName('', parentProjHint || existing?.projectName || state.projectName || ''));
    if (!existing) {
      const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
      return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
    }

    const termStr = String(terminationReason || '').trim();
    const isErr = Boolean(hasError) || /^ERROR$/i.test(termStr);
    const isCanceled = /^(?:USER_CANCELED|USER_CANCELLED|ABORTED)$/i.test(termStr);

    const totalSteps = Math.max(1, clampInt(existing.totalSteps || existing.steps?.length, 1, MAX_TIMELINE_STEPS, 3));
    const stopTranscript = resolveTranscriptPathForChat(cid, transcriptPath || existing.transcriptPath || '', brainDirs);
    const stopTurnInfo = stopTranscript
      ? inspectTranscriptTurnState(stopTranscript, now, { hostBootAt: Number(state.hostBootAt || 0) })
      : { exists: false };

    if (existing.status === 'waiting_user' && !isErr && !isCanceled && (!stopTurnInfo.exists || stopTurnInfo.state === 'waiting_user')) {
      chatsMap[cid] = {
        ...existing,
        inFlightTool: false,
        inFlightToolName: '',
        updatedAt: now,
      };
      state.chats = chatsMap;
      const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
      return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
    }
    const hasBgRunning = Boolean(!isErr && !isCanceled && stopTurnInfo?.hasRunningBackgroundTask);
    const isTerminalHandoff = !isErr && !isCanceled && !hasBgRunning && (
      isPendingPlanHandoffActive(existing, now) ||
      /^TERMINAL_STEP_TYPE$/i.test(termStr) ||
      fullyIdle === false
    );

    if (hasBgRunning) {
      const curStep = clampInt(existing.currentStep || 1, 1, totalSteps, 1);
      const bgTitle = stopTurnInfo.backgroundTaskLabel || existing.stepTitle || 'Фоновая задача';
      const bgCount = Array.isArray(stopTurnInfo.runningBackgroundTasks) ? stopTurnInfo.runningBackgroundTasks.length : 1;
      const baseSteps = Array.isArray(existing.steps) && existing.steps.length > 0
        ? existing.steps
        : buildDefaultStepsForGrade(existing.grade || 'M', false);
      const rawPrevPct = Number(existing.percent || 0) >= 100
        ? (Number(existing.preStopPercent || 0) || Number(existing.highWaterPercent || 0) || 65)
        : (Number(existing.percent || 0) || Number(existing.highWaterPercent || 0) || 25);
      const nextPct = clampInt(rawPrevPct, 15, MAX_RUNNING_PERCENT, 25);
      const bgChat = clearStaleEnLabels({
        ...existing,
        transcriptPath: stopTranscript || transcriptPath || existing.transcriptPath || '',
        workspaceRoot: effectiveWs,
        projectName: projName,
        projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
        status: 'running',
        currentStep: curStep,
        totalSteps,
        percent: nextPct,
        hasRunningBackgroundTask: true,
        backgroundTasksCount: bgCount,
        backgroundTasks: normalizeBackgroundTasksList(stopTurnInfo.backgroundTasks, { recordDurationSamples: true, now }),
        backgroundTasksTotalCount: Math.max(
          Array.isArray(stopTurnInfo.backgroundTasks) ? stopTurnInfo.backgroundTasks.length : 0,
          Math.round(Number(stopTurnInfo.backgroundTasksTotalCount || 0))
        ),
        stepTitle: bgTitle,
        stageLabel: `Этап ${curStep} из ${totalSteps}`,
        formattedText: buildFormattedProgressText({
          status: 'running',
          currentStep: curStep,
          totalSteps,
          stepTitle: bgTitle,
        }),
        steps: syncStepsArray(baseSteps, curStep, 'running'),
        inFlightTool: true,
        inFlightToolName: 'run_command',
        bgInFlight: true,
        lastStopReason: termStr,
        fullyIdle: false,
        completedAt: 0,
        updatedAt: now,
      });
      if (isUnscopedChat) bgChat.isUnscopedChat = true;
      else delete bgChat.isUnscopedChat;
      chatsMap[cid] = bgChat;
      state.chats = chatsMap;
      const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
      return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
    }

    if (isTerminalHandoff) {
      const handoffChat = {
        ...existing,
        transcriptPath: transcriptPath || existing.transcriptPath || '',
        workspaceRoot: effectiveWs,
        projectName: projName,
        projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
        status: existing.status === 'idle' || existing.status === 'completed' ? 'running' : (existing.status || 'running'),
        orchestratorSession: Boolean(existing.orchestratorSession || isOrchestratorMode || /^TERMINAL_STEP_TYPE$/i.test(termStr)),
        pendingPlanHandoff: Boolean(existing.pendingPlanHandoff || /^TERMINAL_STEP_TYPE$/i.test(termStr)),
        inFlightTool: false,
        inFlightToolName: '',
        lastStopReason: termStr,
        fullyIdle: Boolean(fullyIdle),
        completedAt: 0,
        updatedAt: now,
      };
      if (isUnscopedChat) handoffChat.isUnscopedChat = true;
      else delete handoffChat.isUnscopedChat;
      chatsMap[cid] = handoffChat;
      state.chats = chatsMap;
      const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
      return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
    }

    if (isCanceled) {
      const canceledBgSource = stopTurnInfo?.exists ? stopTurnInfo.backgroundTasks : existing.backgroundTasks;
      const canceledBgTasks = normalizeBackgroundTasksList(canceledBgSource, { forceCancelRunning: true, recordDurationSamples: true, now });
      const idleChat = expireChatToIdle(existing, stopTurnInfo?.stepKey || existing.lastHandledStepKey || '');
      const canceledChat = {
        ...idleChat,
        transcriptPath: stopTranscript || transcriptPath || existing.transcriptPath || '',
        workspaceRoot: effectiveWs,
        projectName: projName,
        projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
        pendingPlanHandoff: false,
        orchestratorSession: Boolean(existing.orchestratorSession || isOrchestratorMode),
        backgroundTasks: canceledBgTasks,
        backgroundTasksTotalCount: stopTurnInfo?.exists
          ? Math.max(Array.isArray(stopTurnInfo.backgroundTasks) ? stopTurnInfo.backgroundTasks.length : 0, Math.round(Number(stopTurnInfo.backgroundTasksTotalCount || 0)))
          : Math.max(0, Math.round(Number(existing.backgroundTasksTotalCount || 0))),
        lastStopReason: termStr,
        fullyIdle: Boolean(fullyIdle),
        updatedAt: now,
      };
      if (isUnscopedChat) canceledChat.isUnscopedChat = true;
      else delete canceledChat.isUnscopedChat;
      chatsMap[cid] = canceledChat;
      state.chats = chatsMap;
      const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
      return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
    }

    const nextStatus = isErr ? 'error' : 'completed';
    const nextPercent = isErr ? clampInt(existing.percent, 10, 99, 50) : 100;
    const nextStep = isErr ? clampInt(existing.currentStep, 1, totalSteps, 1) : totalSteps;
    const doneTitle = isErr ? (existing.stepTitle || 'Ошибка выполнения') : 'Готово';
    const baseSteps = Array.isArray(existing.steps) && existing.steps.length > 0
      ? existing.steps
      : buildDefaultStepsForGrade(existing.grade || 'M', false);
    const finalizedSteps = isErr
      ? syncStepsArray(baseSteps, nextStep, 'error')
      : (existing.checklistStepsApplied
          ? baseSteps.map((s, idx) => ({ ...s, index: idx + 1 }))
          : baseSteps.map((s, idx) => ({ ...s, index: idx + 1, status: 'done' })));
    const rawPrevPct = Number(existing.highWaterPercent || 0) < 100
      ? Number(existing.highWaterPercent || 0)
      : (Number(existing.preStopPercent || 0) || Number(existing.percent || 0));
    const savedPreStopPct = isErr
      ? Number(existing.preStopPercent || 0)
      : clampInt(rawPrevPct < 100 ? rawPrevPct : 88, 16, MAX_RUNNING_PERCENT, 86);
    const savedPreStopStep = isErr
      ? Number(existing.preStopStep || 0)
      : clampInt(existing.highWaterStep || existing.currentStep || totalSteps, 1, totalSteps, totalSteps);

    const finalizedChat = clearStaleEnLabels({
      ...existing,
      transcriptPath: transcriptPath || existing.transcriptPath || '',
      workspaceRoot: effectiveWs,
      projectName: projName,
      projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
      status: nextStatus,
      currentStep: nextStep,
      totalSteps,
      percent: nextPercent,
      highWaterStep: Math.max(existing.highWaterStep || 0, nextStep),
      highWaterPercent: Math.max(existing.highWaterPercent || 0, nextPercent),
      preStopPercent: savedPreStopPct,
      preStopStep: savedPreStopStep,
      pendingPlanHandoff: false,
      orchestratorSession: Boolean(existing.orchestratorSession || isOrchestratorMode),
      stepTitle: doneTitle,
      stageLabel: isErr ? `Этап ${nextStep} из ${totalSteps}` : 'Завершено',
      formattedText: buildFormattedProgressText({
        status: nextStatus,
        currentStep: nextStep,
        totalSteps,
        stepTitle: doneTitle,
      }),
      steps: finalizedSteps,
      hasRunningBackgroundTask: false,
      backgroundTasksCount: 0,
      backgroundTasks: stopTurnInfo?.exists
        ? normalizeBackgroundTasksList(stopTurnInfo.backgroundTasks, { forceFinishRunning: !isErr && !isCanceled, recordDurationSamples: true, now })
        : normalizeBackgroundTasksList(existing.backgroundTasks, { forceFinishRunning: !isErr && !isCanceled, recordDurationSamples: true, now }),
      backgroundTasksTotalCount: stopTurnInfo?.exists
        ? Math.max(Array.isArray(stopTurnInfo.backgroundTasks) ? stopTurnInfo.backgroundTasks.length : 0, Math.round(Number(stopTurnInfo.backgroundTasksTotalCount || 0)))
        : Math.max(0, Math.round(Number(existing.backgroundTasksTotalCount || 0))),
      bgInFlight: false,
      inFlightTool: false,
      inFlightToolName: '',
      lastStopReason: termStr,
      fullyIdle: Boolean(fullyIdle),
      ...(isErr && stopTurnInfo?.stepKey ? { lastHandledStepKey: stopTurnInfo.stepKey } : {}),
      completedAt: isErr ? 0 : (existing.status === 'completed' && existing.completedAt ? existing.completedAt : now),
      updatedAt: now,
    });
    if (isUnscopedChat) finalizedChat.isUnscopedChat = true;
    else delete finalizedChat.isUnscopedChat;
    chatsMap[cid] = finalizedChat;

    state.chats = chatsMap;
    const visible = sweepAndBuildVisibleChats(chatsMap, state, cid, now, DEFAULT_COMPLETED_HOLD_MS, brainDirs, projName, effectiveWs);
    return hydrateStateWithPrimary(state, visible, projName, effectiveWs);
  }, { maxWaitMs: 300, staleLockMs: 3500 });
}

/**
 * Dismisses stale or finished chat progress cards back to idle while recording
 * their current transcript stepKey so auto-discovery does not immediately resurrect them.
 * @param {object} [opts]
 * @param {string} [opts.conversationId=''] Optional single chat ID to dismiss; empty = dismiss all active/stale chats.
 * @param {string} [opts.workspaceRoot='']
 * @param {number} [opts.now=Date.now()]
 * @returns {object}
 */
export function dismissStaleChats({
  conversationId = '',
  workspaceRoot = '',
  brainDirs = null,
  now = Date.now(),
} = {}) {
  ensureCacheDir();
  const targetCid = conversationId ? normalizeConversationId(conversationId) : '';
  const normWsCompare = (raw) => sanitizeWorkspaceRoot(raw || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const targetWsKey = !targetCid && workspaceRoot ? normWsCompare(workspaceRoot) : '';
  const resetIdleFields = (c, stepKey = '', dismissedState = '') => ({
    ...expireChatToIdle(c, stepKey || c.lastHandledStepKey || '', now),
    orchestratorSession: false,
    pendingPlanHandoff: false,
    planHandedOffAt: 0,
    lastDismissedState: dismissedState || c.status || '',
    percent: 0,
    currentStep: 0,
    stepTitle: 'Ожидание задачи',
    stepTitleEn: 'Waiting for task',
    stageLabel: 'Ожидание задачи',
    stageLabelEn: 'Waiting for task',
    formattedText: 'Ожидание задачи',
    formattedTextEn: 'Waiting for task',
    completedAt: 0,
    updatedAt: Math.max(Number(c?.updatedAt || 0) + 1, Number(now || Date.now())),
  });

  updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (raw) => {
    const state = raw && typeof raw === 'object' ? { ...createDefaultProgressState(), ...raw } : createDefaultProgressState();
    const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, brainDirs, now);
    const chats = deduped.chatsMap;
    state.chatRegistry = deduped.registry;
    reconcileSpawnedSubagentChats(chats, state, Object.values(chats));

    const isDescendantOfTarget = (cid, rawChat) => {
      if (!targetCid) return false;
      if (cid === targetCid) return true;
      const visited = new Set([cid]);
      let curParent = normalizeConversationId(rawChat?.parentConversationId || '');
      let depth = 0;
      while (curParent && curParent !== 'default' && depth < 16 && !visited.has(curParent)) {
        if (curParent === targetCid) return true;
        visited.add(curParent);
        const parentNode = chats[curParent];
        curParent = parentNode ? normalizeConversationId(parentNode.parentConversationId || '') : '';
        depth += 1;
      }
      return false;
    };

    const resolveEffectiveWsKey = (cid, rawChat) => {
      const ownWs = normWsCompare(rawChat?.workspaceRoot || '');
      if (ownWs && !parseAntigravityWorktreePath(rawChat?.workspaceRoot || '')) return ownWs;
      const visited = new Set([cid]);
      let curParent = normalizeConversationId(rawChat?.parentConversationId || '');
      let depth = 0;
      while (curParent && curParent !== 'default' && depth < 16 && !visited.has(curParent)) {
        visited.add(curParent);
        const parentNode = chats[curParent];
        if (!parentNode) break;
        const pWs = normWsCompare(parentNode.workspaceRoot || '');
        if (pWs && !parseAntigravityWorktreePath(parentNode.workspaceRoot || '')) return pWs;
        curParent = normalizeConversationId(parentNode.parentConversationId || '');
        depth += 1;
      }
      return ownWs;
    };

    for (const [cid, rawChat] of Object.entries(chats)) {
      if (!rawChat || typeof rawChat !== 'object') continue;
      if (targetCid && !isDescendantOfTarget(cid, rawChat)) continue;
      if (!targetCid && !['running', 'waiting_user', 'completed', 'error'].includes(rawChat.status)) continue;
      if (!targetCid && targetWsKey) {
        const chatWsKey = resolveEffectiveWsKey(cid, rawChat);
        if (chatWsKey && chatWsKey !== targetWsKey) continue;
      }
      const tPath = resolveTranscriptPathForChat(cid, rawChat.transcriptPath || '', brainDirs);
      const tInfo = tPath ? inspectTranscriptTurnState(tPath, now) : { exists: false };
      chats[cid] = resetIdleFields(rawChat, tInfo.stepKey || '', tInfo.state || rawChat.status || '');
    }

    const cleanWs = sanitizeWorkspaceRoot(workspaceRoot || state.workspaceRoot || '');
    const defaultProj = extractProjectName(cleanWs || '');
    state.chats = chats;
    const visible = sweepAndBuildVisibleChats(
      chats,
      state,
      '',
      now,
      DEFAULT_COMPLETED_HOLD_MS,
      brainDirs,
      defaultProj,
      cleanWs
    );
    const hydrated = hydrateStateWithPrimary(state, visible, defaultProj, cleanWs);
    const primaryChat = visible.length > 0 && hydrated.activeConversationId ? chats[hydrated.activeConversationId] : null;
    hydrated.inFlightTool = Boolean(primaryChat?.inFlightTool);
    hydrated.inFlightToolName = hydrated.inFlightTool ? String(primaryChat?.inFlightToolName || '') : '';
    if (visible.length === 0) {
      hydrated.activeConversationId = 'default';
    }
    hydrated.updatedAt = now;
    return hydrated;
  });

  return getTaskProgressSnapshot({ workspaceRoot, brainDirs, now });
}

/**
 * Resets task progress back to idle state.
 */
export function resetTaskProgress() {
  ensureCacheDir();
  let nextState = createDefaultProgressState();
  updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, () => {
    const ts = Date.now();
    nextState = { ...createDefaultProgressState(), resetAt: ts, updatedAt: ts };
    return nextState;
  });
  return nextState;
}
