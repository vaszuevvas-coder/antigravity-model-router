/**
 * @file session-lifecycle.mjs
 * @description SessionStart and Stop hook handlers extracted from core/hook-runner.mjs.
 */

import { basename } from 'node:path';
import {
  PLUGIN_ROOT,
  applyHookProfileOverrides,
  ensureHookDeps,
  extractWorkspacePath,
  getRouterStateFile,
  hookDeps,
  loadDepsByNames,
  queryRamDaemon,
  resolvePrefixStabilityConvoId,
  resolveTaskProgressWorkspace,
  resolveUserLanguage,
} from './hook-context.mjs';
import {
  buildCacheAlignedInjection,
  buildStaticSessionStartHeader,
  checkInstalledPluginDrift,
} from './hook-pure-helpers.mjs';

/**
 * Обработчик события SessionStart.
 * @param {object} payload Данные от хука.
 * @param {object} rawState Состояние маршрутизатора.
 * @returns {Promise<object>}
 */
export async function handleSessionStart(payload = {}, rawState = {}) {
  const state = applyHookProfileOverrides(rawState);
  const wsPath = extractWorkspacePath(payload);

  await ensureHookDeps('SessionStart');

  const swarmCtx = hookDeps.swarmController?.detectSwarmExecutionRole
    ? hookDeps.swarmController.detectSwarmExecutionRole(payload)
    : { role: 'standalone', workerKind: '', isolationKey: String(payload.conversationId || 'default') };

  let calibratedState = state;
  const isEphemeralWs = Boolean(hookDeps.sessionHandoff?.isEphemeralTestWorkspace?.(wsPath));
  const isTestIsolated =
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1' ||
    Boolean(process.env.TUNNEL_TEST_STATE_PATH) ||
    Boolean(process.env.TUNNEL_CACHE_DIR);
  const hasExplicitWsPayload = Boolean(extractWorkspacePath(payload, ''));
  if (
    !isEphemeralWs &&
    !isTestIsolated &&
    hasExplicitWsPayload &&
    swarmCtx.role === 'standalone' &&
    calibratedState.onboardingCompleted === false &&
    calibratedState.hardwareProfiled !== true
  ) {
    try {
      const hwMod = await import('../hardware-profiler.mjs');
      const calRes = await hwMod.ensureHardwareCalibratedOnce({
        pluginRoot: PLUGIN_ROOT,
        statePath: getRouterStateFile(),
      });
      if (calRes?.calibrated && calRes.state) {
        calibratedState = calRes.state;
      }
    } catch {}
  } else if (!isEphemeralWs && !isTestIsolated && hasExplicitWsPayload && swarmCtx.role !== 'swarm_worker') {
    try {
      const hwMod = await import('../hardware-profiler.mjs');
      hwMod?.syncMcpRamBudget?.(PLUGIN_ROOT, Number(calibratedState.ramMaxBudgetMb) || 4096, {
        resolveAbsoluteEntry: true,
        gpuEnabled: Boolean(calibratedState.gpuEnabled),
      });
    } catch {}
  }

  const effectiveState = hookDeps.swarmController?.applySwarmWorkerStateOverrides
    ? hookDeps.swarmController.applySwarmWorkerStateOverrides(calibratedState, swarmCtx)
    : calibratedState;

  let repoMapMarkdown = '';
  let pitfallsMarkdown = '';
  let handoffMarkdown = '';

  // 0. Извлечение сессионной памяти (Session Handoff), индекса 3-слойной памяти (claude-mem) и Shared Task Blackboard
  if (effectiveState.sessionHandoff !== false && hookDeps.sessionHandoff?.formatHandoffForSessionStart) {
    try {
      handoffMarkdown = hookDeps.sessionHandoff.formatHandoffForSessionStart(wsPath, payload.conversationId || '');
    } catch (err) {
      console.error('[hook] sessionHandoff failed in SessionStart:', err);
    }
  }

  if (
    !isEphemeralWs &&
    effectiveState.sessionHandoff !== false &&
    effectiveState.sqliteKnowledgeEnabled !== false &&
    swarmCtx.role === 'standalone'
  ) {
    try {
      await loadDepsByNames(['knowledgeHub']);
      const epIndex = hookDeps.knowledgeHubMod?.knowledgeHub?.formatSessionMemoryIndexForStart?.(wsPath, { limit: 5, maxChars: 480 });
      if (epIndex && epIndex.trim()) {
        handoffMarkdown = handoffMarkdown ? `${handoffMarkdown}\n\n${epIndex.trim()}` : epIndex.trim();
      }
    } catch {}
  }

  if (effectiveState.sessionHandoff !== false && effectiveState.repoMap !== false && hookDeps.executionTracker?.formatBlackboardForSubagent) {
    try {
      const bb = hookDeps.executionTracker.formatBlackboardForSubagent({
        workspaceRoot: wsPath,
        conversationId: payload.conversationId || 'default',
        role: swarmCtx.role,
      });
      if (bb && bb.trim()) {
        handoffMarkdown = handoffMarkdown ? `${handoffMarkdown}\n\n${bb.trim()}` : bb.trim();
      }
    } catch (err) {
      console.error('[hook] formatBlackboardForSubagent failed in SessionStart:', err);
    }
  }

  // 1. Извлечённые уроки и правила из Pitfall Ledger
  if (effectiveState.pitfallLedger !== false && hookDeps.pitfallLedger?.formatPitfallsForSessionStart) {
    try {
      pitfallsMarkdown = hookDeps.pitfallLedger.formatPitfallsForSessionStart(wsPath);
    } catch (err) {
      console.error('[hook] formatPitfallsForSessionStart failed in SessionStart:', err);
    }
  }

  // 2. Структура проекта (Repo Map с графовым PageRank-ранжированием при включённом pageRankGraph)
  const sessionModelProfile = hookDeps.modelProfileMod?.resolveActiveModelProfile
    ? hookDeps.modelProfileMod.resolveActiveModelProfile({
        modelName: payload.modelName || '',
        userInput: payload.lastUserInput || payload.prompt || '',
        transcriptPath: payload.transcriptPath || '',
        conversationId: payload.conversationId || '',
      })
    : null;
  const existingPrefixChars = (pitfallsMarkdown?.length || 0) + (handoffMarkdown?.length || 0);
  const repoMapMaxChars = hookDeps.modelProfileMod?.resolveAdaptiveRepoMapMaxChars
    ? hookDeps.modelProfileMod.resolveAdaptiveRepoMapMaxChars(sessionModelProfile, existingPrefixChars)
    : hookDeps.modelProfileMod?.resolveRepoMapMaxChars
      ? hookDeps.modelProfileMod.resolveRepoMapMaxChars(sessionModelProfile)
      : 4000;

  if (effectiveState.repoMap !== false) {
    let ramMapLoaded = false;
    if (effectiveState.ramCacheEnabled !== false && wsPath) {
      const ramRes = await queryRamDaemon('/hook/session-start', { wsPath, maxChars: repoMapMaxChars }, 75);
      if (ramRes?.ok && ramRes.warm && ramRes.repoMapMarkdown) {
        repoMapMarkdown = ramRes.repoMapMarkdown;
        ramMapLoaded = true;
      }
    }
    if (!ramMapLoaded && wsPath) {
      await loadDepsByNames(['repoMapper']);
    }
    if (!ramMapLoaded && hookDeps.repoMapper && wsPath) {
      try {
        const map =
          effectiveState.pageRankGraph !== false && typeof hookDeps.repoMapper.getCompactRankedRepoMap === 'function'
            ? await hookDeps.repoMapper.getCompactRankedRepoMap(wsPath, repoMapMaxChars)
            : typeof hookDeps.repoMapper.getCachedRepoMap === 'function'
              ? await hookDeps.repoMapper.getCachedRepoMap(wsPath)
              : null;
        if (map) {
          repoMapMarkdown = map.markdown || '';
        }
      } catch (err) {
        console.error('[hook] repoMapper failed in SessionStart:', err);
      }
    }
  }

  const injection = buildCacheAlignedInjection({
    isSessionStart: true,
    repoMapMarkdown,
    repoMapMaxChars,
    pitfallsMarkdown,
    handoffMarkdown,
    modelProfile: sessionModelProfile,
    state: effectiveState,
  });

  if (swarmCtx.role === 'standalone') {
    try {
      const driftRes = checkInstalledPluginDrift({
        repoRoot: wsPath,
        installedRoot: payload._installedRoot || PLUGIN_ROOT,
      });
      if (driftRes.hasDrift && injection?.injectSteps?.[0]?.systemMessage) {
        const curMsg = injection.injectSteps[0].systemMessage.systemMessage || '';
        const isEnDrift = resolveUserLanguage(effectiveState) === 'en';
        const notice = isEnDrift
          ? `\n\n> 🔄 **[Plugin Drift]** Installed plugin is behind dev repository (${driftRes.driftedFiles.join(', ')}). Run \`node install.js\` after finishing edits.`
          : `\n\n> 🔄 **[Plugin Drift]** Установленный плагин отстаёт от dev-репозитория (${driftRes.driftedFiles.join(', ')}). После завершения правок выполните \`node install.js\`.`;
        injection.injectSteps[0].systemMessage.systemMessage = `${curMsg}${notice}`;
      }
    } catch {}
  }

  if (effectiveState.quotaPacerEnabled !== false) {
    try {
      await loadDepsByNames(['quotaPacer']);
      const startPrefix = buildStaticSessionStartHeader(effectiveState).join('\n');
      hookDeps.quotaPacerMod?.auditPrefixStability?.({
        convoId: resolvePrefixStabilityConvoId(payload, swarmCtx),
        staticPrefix: String(startPrefix).slice(0, 6000),
        dynamicTail: '',
        lang: resolveUserLanguage(effectiveState),
      });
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
 * Обработчик события Stop (Antigravity 2.0): финализирует прогресс чата, фиксирует эпизод памяти и проверяет Completion Gates.
 * @param {object} [payload={}]
 * @param {object} [rawState={}]
 * @returns {Promise<object>}
 */
export async function handleStop(payload = {}, rawState = {}) {
  if (payload?.continuationActive === true) {
    return {};
  }
  const state = applyHookProfileOverrides(rawState);
  const wsPath = extractWorkspacePath(payload);
  await ensureHookDeps('Stop');

  const stopConvoKey = hookDeps.swarmController?.resolveSwarmIsolationKey
    ? hookDeps.swarmController.resolveSwarmIsolationKey({
        conversationId: payload.conversationId || 'default',
        workspaceRoot: extractWorkspacePath(payload, ''),
      })
    : String(payload.conversationId || 'default');

  const termReason = String(payload.terminationReason || '').trim();
  const hasErr = Boolean(payload.error) || /^ERROR$/i.test(termReason);
  const isEphemeralWs = Boolean(hookDeps.sessionHandoff?.isEphemeralTestWorkspace?.(wsPath));
  const rawConvoId = String(payload.conversationId || 'default');
  const swarmCtx = hookDeps.swarmController?.detectSwarmExecutionRole
    ? hookDeps.swarmController.detectSwarmExecutionRole(payload)
    : { role: 'standalone' };

  if (hookDeps.swarmFileLease?.releaseSwarmOwnerLeases) {
    try {
      const hasExplicitStopWs = Boolean(extractWorkspacePath(payload, ''));
      if (swarmCtx?.role === 'swarm_worker') {
        const exactOwnerId = swarmCtx?.isolationKey || stopConvoKey;
        hookDeps.swarmFileLease.releaseSwarmOwnerLeases({
          ownerId: exactOwnerId,
          matchPrefix: !hasExplicitStopWs && Boolean(rawConvoId) && rawConvoId !== 'default',
        });
        if (!hasExplicitStopWs && rawConvoId && rawConvoId !== 'default' && rawConvoId !== exactOwnerId) {
          hookDeps.swarmFileLease.releaseSwarmOwnerLeases({
            ownerId: rawConvoId,
            matchPrefix: true,
          });
        }
      } else if (!hasExplicitStopWs && rawConvoId && rawConvoId !== 'default') {
        // Missing-workspace Stop payloads cannot match workspace-suffixed swarm-roles pins;
        // releaseSwarmOwnerLeases fast-exits (<0.02ms) when swarm-file-leases.json does not exist.
        hookDeps.swarmFileLease.releaseSwarmOwnerLeases({
          ownerId: rawConvoId,
          matchPrefix: true,
        });
      }
    } catch {}
  }

  try {
    if (hookDeps.taskProgress?.finalizeTaskProgressOnStop) {
      hookDeps.taskProgress.finalizeTaskProgressOnStop({
        conversationId: String(payload.conversationId || 'default'),
        workspaceRoot: resolveTaskProgressWorkspace(payload),
        transcriptPath: payload.transcriptPath || '',
        terminationReason: termReason,
        hasError: hasErr,
        fullyIdle: payload.fullyIdle !== undefined ? Boolean(payload.fullyIdle) : true,
      });
    }
  } catch (err) {
    console.error('[hook] finalizeTaskProgressOnStop failed in Stop:', err);
  }

  let touchedFiles = [];
  if (swarmCtx.role !== 'swarm_worker' && state.sessionHandoff !== false && hookDeps.sessionHandoff?.getSessionHandoff) {
    try {
      const hState = hookDeps.sessionHandoff.getSessionHandoff(wsPath, { createDir: false });
      const goals = Array.isArray(hState?.recentGoals) ? hState.recentGoals : [];
      const files = Array.isArray(hState?.touchedFiles) ? hState.touchedFiles : [];
      const decisions = Array.isArray(hState?.pinnedDecisions) ? hState.pinnedDecisions : [];
      const rationales = Array.isArray(hState?.rationales) ? hState.rationales : [];
      touchedFiles = files.map((f) => (typeof f === 'string' ? f : f?.file || f?.path)).filter(Boolean);

      if (
        !isEphemeralWs &&
        state.sqliteKnowledgeEnabled !== false &&
        hookDeps.knowledgeHubMod?.knowledgeHub?.recordSessionEpisode &&
        (goals.length > 0 || touchedFiles.length > 0)
      ) {
        const TRIVIAL_GOAL_RE = /^\s*(?:продолж\S*|continue|дальше|ок|да|yes|go|запускай|A\d+\s*:.*)\s*[.!?]*$/iu;
        const meaningfulGoal = goals.find((g) => g && !TRIVIAL_GOAL_RE.test(String(g)));
        const title = String(meaningfulGoal || goals[0] || `Session ${touchedFiles.slice(0, 2).map((f) => basename(f)).join(', ')}`).slice(0, 140);
        const summaryParts = [];
        if (goals.length > 0) summaryParts.push(`Goals: ${goals.slice(0, 2).join('; ')}`);
        if (rationales.length > 0) {
          summaryParts.push(
            `Rationale: ${rationales.slice(0, 2).map((r) => `${r.file ? `${basename(r.file)}: ` : ''}${r.rationale || r.rejected || ''}`).join('; ')}`
          );
        }
        const decisionTexts = decisions.slice(0, 5).map((d) => `${d.question || ''} -> ${d.answer || ''}`.trim()).filter(Boolean);
        hookDeps.knowledgeHubMod.knowledgeHub.recordSessionEpisode({
          workspaceRoot: wsPath,
          conversationId: rawConvoId,
          title,
          kind: hasErr ? 'bugfix' : 'session',
          summary: summaryParts.join(' | '),
          decisions: decisionTexts,
          touchedFiles,
        });
      }
    } catch {}
  }

  if (
    swarmCtx.role !== 'swarm_worker' &&
    !isEphemeralWs &&
    state.completionGates !== false &&
    payload.fullyIdle !== false &&
    hookDeps.completionGates?.evaluateStopCompletionGates
  ) {
    try {
      const turnEdited = hookDeps.executionTracker?.getEditedFilesForConversation
        ? hookDeps.executionTracker.getEditedFilesForConversation({ conversationId: stopConvoKey, workspaceRoot: wsPath })
        : [];
      const stubSum = hookDeps.completionGates?.getSessionStubSummary
        ? hookDeps.completionGates.getSessionStubSummary({ conversationId: stopConvoKey, workspaceRoot: wsPath })
        : { totalIssues: 0 };
      if (turnEdited.length > 0 || Number(stubSum?.totalIssues || 0) > 0) {
        const gateRes = hookDeps.completionGates.evaluateStopCompletionGates({
          workspaceRoot: wsPath,
          conversationId: stopConvoKey,
          touchedFiles: turnEdited.length > 0 ? turnEdited : touchedFiles,
          hasError: hasErr,
          terminationReason: termReason,
          maxBlocks: 2,
          lang: resolveUserLanguage(state),
        });
        if (gateRes?.shouldWarn && gateRes.formattedSystemMessage) {
          return { systemMessage: gateRes.formattedSystemMessage };
        }
      }
    } catch {}
  }

  return {};
}
