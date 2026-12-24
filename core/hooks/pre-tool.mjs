/**
 * @file pre-tool.mjs
 * @description PreToolUse lifecycle guards and handler extracted from core/hook-runner.mjs.
 * Enforces fail-closed security checks, Pre-Task Gate / Model-Switch Gate, workflow wave lease scope,
 * Smart Read Cap, Read-Once Deduplication, Transactional Patch, Circuit Breaker, Overwrite Guard,
 * and shadow checkpoints.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { safeReadJsonSync, updateJsonAtomicSync } from '../safe-json.mjs';
import { pruneObjectMapByTimestamp } from '../cache-dir.mjs';
import { appendDebugLog } from '../debug-logger.mjs';
import { isEphemeralWorkspace, recordSessionFileTouch } from '../trace-feedback.mjs';
import {
  MAX_PRE_EDIT_SNAPSHOT_BYTES,
  MAX_TURN_ENTRIES,
  NON_TEXT_READ_EXTS,
  PLUGIN_ROOT,
  SMART_READ_CAP_END_LINE,
  SMART_READ_CAP_THRESHOLD_LINES,
  SMART_READ_LARGE_BYTES,
  TURN_ENTRY_TTL_MS,
  applyHookProfileOverrides,
  detectSystemWakeupOrPlanReview,
  enqueuePostCommandHint,
  ensureHookDeps,
  extractFilePath,
  extractToolArgs,
  extractUserInput,
  extractWorkspacePath,
  getCacheDir,
  getPreEditSnapshotFile,
  hookDeps,
  loadDepsByNames,
  recordReadBatchActivity,
  resolveTaskProgressWorkspace,
  resolveToolFilePath,
  resolveUserLanguage,
} from './hook-context.mjs';
import {
  isExemptPreTaskGateEditTarget,
  isPathAllowedByWorkflowLease,
  resolveActiveWorkflowWaveLease,
} from './hook-pure-helpers.mjs';

/**
 * Inspects an unbounded read_file target and determines whether Smart Read Cap should clamp it to L1-L150.
 * @param {string} [absPath='']
 * @param {object} [args={}]
 * @returns {{ shouldCap: boolean, lineCount: number }}
 */
export function inspectLargeUnboundedRead(absPath = '', args = {}) {
  if (!absPath || !args || typeof args !== 'object') return { shouldCap: false, lineCount: 0 };
  const hasExplicitRange =
    args.StartLine !== undefined ||
    args.EndLine !== undefined ||
    args.startLine !== undefined ||
    args.endLine !== undefined ||
    Boolean(args.ByteOffset) ||
    Boolean(args.byteOffset);
  if (hasExplicitRange) return { shouldCap: false, lineCount: 0 };

  const ext = extname(absPath).toLowerCase();
  if (NON_TEXT_READ_EXTS.has(ext)) return { shouldCap: false, lineCount: 0 };

  try {
    if (!existsSync(absPath)) return { shouldCap: false, lineCount: 0 };
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0) return { shouldCap: false, lineCount: 0 };
    if (st.size > SMART_READ_LARGE_BYTES) {
      return { shouldCap: true, lineCount: 9999 };
    }
    const buf = readFileSync(absPath);
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return { shouldCap: false, lineCount: 0 };
    }
    let newlines = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 10) newlines += 1;
    }
    const lineCount = buf[buf.length - 1] === 10 ? newlines : newlines + 1;
    return {
      shouldCap: lineCount > SMART_READ_CAP_THRESHOLD_LINES,
      lineCount,
    };
  } catch {
    return { shouldCap: false, lineCount: 0 };
  }
}

/**
 * Guards invoke_subagent against Flash edit downgrades on Hydrogen/Orchestrator and shared-workspace write races.
 * Uses a one-shot warn-then-allow cache key so legitimate retries never deadlock.
 * @param {object} params
 * @returns {{ decision: 'allow'|'deny', reason?: string }}
 */
export function evaluateSubagentInvokeGuard({ args = {}, convoId = 'default', modelProfile = null, state = {} } = {}) {
  const isEn = resolveUserLanguage(state) === 'en';
  const typeName = String(args.TypeName || '').toLowerCase();
  const subModel = String(args.Model || 'inherit').toLowerCase();
  const ALLOWED_SUBAGENT_MODELS = new Set(['inherit', 'flash_lite', 'flash', 'pro']);
  if (args.Model !== undefined && args.Model !== null && String(args.Model).trim() !== '' && !ALLOWED_SUBAGENT_MODELS.has(subModel)) {
    return {
      decision: 'deny',
      reason: isEn
        ? `🛡️ [Subagent Schema Guard] Invalid invoke_subagent Model:"${String(args.Model)}". Allowed values are strictly: "inherit", "flash_lite", "flash", "pro" (NEVER "helium", "hydrogen", "neon", or "carbon").`
        : `🛡️ [Subagent Schema Guard] Недопустимое значение invoke_subagent Model:"${String(args.Model)}". Разрешены строго: "inherit", "flash_lite", "flash", "pro" (НИКОГДА "helium", "hydrogen", "neon" или "carbon").`,
    };
  }
  const workspace = String(args.Workspace || 'inherit').toLowerCase();
  const text = `${args.Role || ''} ${args.Prompt || ''}`;
  const isReadOnlyScout = typeName === 'research' || /\b(?:read-only|search|scout|grep|log|inspect|summary)\b/i.test(text);
  const isWriteWork = !isReadOnlyScout && /\b(?:edit|write|patch|fix|implement|refactor|create|update|add)\b/i.test(text);

  let warningKey = '';
  let reason = '';

  if ((modelProfile?.isOrchestrator || modelProfile?.isHelium || modelProfile?.isHydrogen || modelProfile?.isNeon) && subModel === 'flash' && isWriteWork) {
    warningKey = `flash_downgrade::${convoId}::${typeName}`;
    reason = isEn
      ? '🛡️ [Helium/Hydrogen/Neon/Orchestrator Subagent Guard] Do not downgrade code edits to Model:"flash" (3.8 Flash). Apply edits directly on Helium/Hydrogen/Neon or pass Model:"inherit" (a retry will be allowed automatically).'
      : '🛡️ [Helium/Hydrogen/Neon/Orchestrator Subagent Guard] Не понижайте правки кода до Model:"flash" (3.8 Flash). Выполняйте правки напрямую на Helium/Hydrogen/Neon или укажите Model:"inherit" (повторный вызов пропустит принудительно).';
  } else if (isWriteWork && workspace === 'inherit') {
    const guardFile = join(getCacheDir(), 'subagent-guard.json');
    let recentConcurrent = false;
    try {
      updateJsonAtomicSync(guardFile, () => ({ spawns: {}, warned: {} }), (st) => {
        const spawns = st?.spawns && typeof st.spawns === 'object' ? st.spawns : {};
        const now = Date.now();
        const prev = Object.hasOwn(spawns, convoId) ? spawns[convoId] : null;
        if (prev && now - prev.ts < 8000) recentConcurrent = true;
        spawns[convoId] = { ts: now };
        return { spawns, warned: st?.warned || {} };
      });
    } catch {}
    if (recentConcurrent) {
      warningKey = `parallel_inherit::${convoId}::${typeName}`;
      reason = isEn
        ? '🛡️ [Parallel Write Guard] Parallel write subagent spawn detected with Workspace:"inherit". Pass Workspace:"share" to isolate edits without conflicts (a retry will be allowed automatically).'
        : '🛡️ [Parallel Write Guard] Обнаружен параллельный запуск пишущего субагента с Workspace:"inherit". Передайте Workspace:"share" для изоляции правок без конфликтов (повторный вызов пропустит принудительно).';
    }
  }

  if (!warningKey) return { decision: 'allow' };

  const guardFile = join(getCacheDir(), 'subagent-guard.json');
  let shouldDeny = false;
  try {
    updateJsonAtomicSync(guardFile, () => ({ spawns: {}, warned: {} }), (st) => {
      const warned = st?.warned && typeof st.warned === 'object' ? st.warned : {};
      const now = Date.now();
      for (const [k, ts] of Object.entries(warned)) {
        if (now - Number(ts || 0) > 2 * 60 * 1000) delete warned[k];
      }
      if (!Object.hasOwn(warned, warningKey)) {
        warned[warningKey] = now;
        shouldDeny = true;
      }
      return { spawns: st?.spawns || {}, warned };
    });
  } catch {}

  return shouldDeny ? { decision: 'deny', reason } : { decision: 'allow' };
}

/**
 * Extracts question prompt text from ask_question tool arguments (supports array or JSON string).
 * @param {object} args
 * @returns {string}
 */
export function extractAskQuestionText(args = {}) {
  let list = args?.questions;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return list;
    }
  }
  if (!Array.isArray(list)) return '';
  return list.map((q) => (typeof q === 'string' ? q : String(q?.question || ''))).filter(Boolean).join('\n');
}

/**
 * Extracts string option labels from ask_question tool arguments.
 * @param {object} args
 * @returns {string[]}
 */
export function extractAskQuestionOptions(args = {}) {
  let list = args?.questions;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const options = [];
  for (const q of list) {
    if (!q || typeof q !== 'object' || !Array.isArray(q.options)) continue;
    for (const opt of q.options) {
      const text = typeof opt === 'string' ? opt.trim() : String(opt?.label || opt?.text || '').trim();
      if (text) options.push(text);
    }
  }
  return options;
}

/**
 * Updates post-scout 3D turn calibration and clears the Pre-Task Gate when ask_question is called.
 * Non-blocking: never returns `deny` so the host UI does not surface "Error while running ask_question".
 * @param {object} params
 * @returns {{ decision: 'allow' }}
 */
export function evaluateAskQuestionSelectorGuard({ args = {}, convoId = 'default', state = {} } = {}) {
  const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
  if (state.confirmBeforeRun === false) {
    return { decision: 'allow' };
  }
  if (state.pureCognitiveTriage === false) {
    try {
      updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
        const turns = tState?.turns && typeof tState.turns === 'object' ? tState.turns : {};
        const prev = Object.hasOwn(turns, convoId) ? turns[convoId] : { hash: '', ts: Date.now() };
        turns[convoId] = { ...prev, askQuestionCalled: true, modelSwitchPending: false, preTaskGateRequired: false };
        return { turns };
      });
    } catch {}
    return { decision: 'allow' };
  }

  const qText = extractAskQuestionText(args);
  const gradeMatch = qText.match(/(?:объ[её]м|сложность|volume|scope)\s*:\s*(XL|L|M|S)\b/i);
  const declaredGrade = gradeMatch ? gradeMatch[1].toUpperCase() : '';
  const declaredXL = declaredGrade === 'XL';
  const declaredL = declaredGrade === 'L';
  const declaredSM = declaredGrade === 'S' || declaredGrade === 'M';
  const hasRoutineNote = /(?:механическ|однотипн|шаблонн|рутинн|переименован|mechanical|routine|boilerplate|rename)/i.test(qText);
  const hasPostScoutDeepNote = /(?:гонк[аи]|deadlock|утечк[аиу]|безопасност|критическ[а-яё]*\s+ядр|глубок[а-яё]*\s+(?:аудит|архитектур|логик)|high[- ]blast|critical[- ]blast|race\s+condition|memory\s+leak|security|deep\s+(?:audit|arch|logic))/i.test(qText);

  try {
    updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
      const turns = tState?.turns && typeof tState.turns === 'object' ? tState.turns : {};
      const prev = Object.hasOwn(turns, convoId) ? turns[convoId] : { hash: '', ts: Date.now() };
      const effectiveGrade = declaredGrade || prev.grade || 'M';
      const prevMatrix = prev.matrix2D && typeof prev.matrix2D === 'object' ? prev.matrix2D : null;

      // AI-First Post-Scout Re-Calibration: model verdict after reading files overrides rough pre-hook hypothesis
      let effectiveIsDeep = false;
      let effectiveMatrix2D = prevMatrix;
      if (declaredSM) {
        effectiveIsDeep = hasPostScoutDeepNote;
        effectiveMatrix2D = {
          breadth: declaredGrade === 'S' ? 'narrow' : 'moderate',
          depth: hasPostScoutDeepNote ? 'deep_arch' : (declaredGrade === 'S' ? 'routine' : 'integrated'),
          riskMode: hasPostScoutDeepNote ? 'critical_blast' : 'clear',
          isHighBlast: hasPostScoutDeepNote,
          matrixId: declaredGrade === 'S' ? 'narrow_routine' : (hasPostScoutDeepNote ? 'moderate_deep' : 'moderate_integrated'),
        };
      } else if (declaredXL) {
        effectiveIsDeep = !hasRoutineNote;
        effectiveMatrix2D = hasRoutineNote
          ? { ...prevMatrix, breadth: 'wide', depth: 'routine', isHighBlast: false, matrixId: 'wide_routine' }
          : { ...prevMatrix, breadth: 'wide', depth: 'deep_arch', matrixId: 'wide_deep' };
      } else if (declaredL) {
        effectiveIsDeep = !hasRoutineNote && hasPostScoutDeepNote;
        effectiveMatrix2D = hasRoutineNote
          ? { ...prevMatrix, breadth: 'wide', depth: 'routine', isHighBlast: false, matrixId: 'wide_routine' }
          : {
              breadth: 'moderate',
              depth: effectiveIsDeep ? 'deep_arch' : 'integrated',
              riskMode: (prevMatrix?.isHighBlast || hasPostScoutDeepNote) ? 'critical_blast' : 'clear',
              isHighBlast: Boolean(prevMatrix?.isHighBlast || hasPostScoutDeepNote),
              matrixId: effectiveIsDeep ? 'moderate_deep' : 'moderate_integrated',
            };
      } else {
        effectiveIsDeep = Boolean(prev.isDeepAuditOrArch || prevMatrix?.depth === 'deep_arch');
      }

      let updatedRecommended = prev.selectorRecommended;
      let updatedRecommendedEn = prev.selectorRecommendedEn;
      const modelProfileMod = hookDeps.modelProfileMod;
      if (declaredGrade && modelProfileMod) {
        const targetOpts = {
          grade: effectiveGrade,
          isDeepAuditOrArch: effectiveIsDeep,
          matrix2D: effectiveMatrix2D,
          subscriptionTier: state?.subscriptionTier || null,
        };
        if (typeof modelProfileMod.resolveOptimalModelTargetRu === 'function') {
          updatedRecommended = modelProfileMod.resolveOptimalModelTargetRu(targetOpts);
        }
        if (typeof modelProfileMod.resolveOptimalModelTargetEn === 'function') {
          updatedRecommendedEn = modelProfileMod.resolveOptimalModelTargetEn(targetOpts);
        }
      }

      turns[convoId] = {
        ...prev,
        grade: effectiveGrade,
        matrix2D: effectiveMatrix2D,
        isDeepAuditOrArch: effectiveIsDeep,
        ...(updatedRecommended !== undefined ? { selectorRecommended: updatedRecommended } : {}),
        ...(updatedRecommendedEn !== undefined ? { selectorRecommendedEn: updatedRecommendedEn } : {}),
        askQuestionCalled: true,
        modelSwitchPending: false,
        preTaskGateRequired: false,
      };
      return { turns };
    });
  } catch {}

  return { decision: 'allow' };
}

/**
 * One-shot warn-then-allow PreToolUse gate blocking unconfirmed workspace edits when Pre-Task Gate requires ask_question.
 * @param {object} [params={}]
 * @returns {{ decision: 'allow'|'deny', reason?: string }}
 */
export function evaluateEditPreTaskGateGuard({
  toolName = '',
  args = {},
  filePath = '',
  wsPath = '',
  convoId = 'default',
  state = {},
  swarmCtx = null,
  modelProfile = null,
} = {}) {
  if (toolName !== 'edit_file' && toolName !== 'write_file') {
    return { decision: 'allow' };
  }

  const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
  const cachedTurns = existsSync(turnFile)
    ? safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false })
    : null;
  const prev = cachedTurns?.turns && Object.hasOwn(cachedTurns.turns, convoId)
    ? cachedTurns.turns[convoId]
    : null;

  // Authorized run_workflow wave worker: bypass interactive Pre-Task Gate, but enforce strict wave file scope.
  if (prev?.workflowLeaseToken) {
    const activeLease = resolveActiveWorkflowWaveLease({
      wsPath,
      expectedToken: prev.workflowLeaseToken,
    });
    if (activeLease) {
      if (isPathAllowedByWorkflowLease(activeLease, filePath, wsPath, args)) {
        return { decision: 'allow' };
      }
      const isEnScope = resolveUserLanguage(state) === 'en';
      const allowedPreview = activeLease.allowedFiles.slice(0, 6).join(', ');
      return {
        decision: 'deny',
        reason: isEnScope
          ? `🛡️ [Workflow Wave Scope Guard] File "${filePath}" is outside active wave "${activeLease.leaseId}" scope (allowed: ${allowedPreview}${activeLease.allowTests ? ' + tests/**' : ''}). Edit only target wave files or tests.`
          : `🛡️ [Workflow Wave Scope Guard] Файл "${filePath}" вне области текущей волны "${activeLease.leaseId}" (разрешены: ${allowedPreview}${activeLease.allowTests ? ' + tests/**' : ''}). Редактируйте только целевые файлы волны или тесты.`,
      };
    }
  }

  if (state.confirmBeforeRun === false || swarmCtx?.role === 'swarm_worker') {
    return { decision: 'allow' };
  }
  if (isExemptPreTaskGateEditTarget(filePath, wsPath, args)) {
    return { decision: 'allow' };
  }

  if (!prev || typeof prev !== 'object') {
    return { decision: 'allow' };
  }
  if (prev.ts && Date.now() - prev.ts > 15 * 60 * 1000) {
    return { decision: 'allow' };
  }
  if (prev.askQuestionCalled === true || prev.planHandedOff === true) {
    return { decision: 'allow' };
  }
  if (prev.preTaskGateRequired === false) {
    return { decision: 'allow' };
  }

  const effGrade = prev.grade || prev.proposedGrade || 'M';
  const policy = hookDeps.modelProfileMod?.resolveEffectivePreTaskGatePolicy
    ? hookDeps.modelProfileMod.resolveEffectivePreTaskGatePolicy({ state, modelProfile, grade: effGrade })
    : { shouldAskModelGate: true, effectiveThreshold: state.confirmThreshold || 'M' };
  const mustBlock = prev.preTaskGateRequired === true || (prev.wasReadOnly === false && Boolean(policy?.shouldAskModelGate));
  if (!mustBlock) {
    return { decision: 'allow' };
  }

  try {
    updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
      const turns = tState?.turns && typeof tState.turns === 'object' ? tState.turns : {};
      if (Object.hasOwn(turns, convoId) && turns[convoId]) {
        turns[convoId] = {
          ...turns[convoId],
          editGateWarned: true,
          editGateDenyCount: (Number(turns[convoId].editGateDenyCount) || 0) + 1,
        };
      }
      return { turns };
    });
  } catch {}

  const isEn = resolveUserLanguage(state) === 'en';
  if (prev.modelSwitchPending === true) {
    const targetRec = isEn
      ? (prev.selectorRecommendedEn || prev.selectorRecommended || 'the recommended model')
      : (prev.selectorRecommended || 'рекомендуемую модель');
    return {
      decision: 'deny',
      reason: isEn
        ? `⏸️ [Model-Switch Gate Guard (AGY 2.35+)] A model switch to ${targetRec} is pending. Do NOT edit files in this turn (selector changes apply on the next turn) — output the concise plan and prompt the user to switch the model, then END the turn (or call ask_question only if post-scout confirmed the current model is optimal).`
        : `⏸️ [Model-Switch Gate Guard (AGY 2.35+)] Ожидается переключение модели на ${targetRec}. Не вносите правки в этом ходе (смена модели вступит в силу со следующего хода) — выведите краткий план и попросите пользователя переключить модель, затем ЗАВЕРШИТЕ ход (либо вызовите ask_question, только если после разведки текущая модель оказалась оптимальной).`,
    };
  }
  return {
    decision: 'deny',
    reason: isEn
      ? `🚦 [Pre-Task Gate Guard] Pre-edit confirmation is enabled (confirmBeforeRun: true, threshold: ${policy?.effectiveThreshold || state.confirmThreshold || 'M'}, scope: ${effGrade}), but ask_question has not been called in this turn yet. Call ask_question first with 3 concrete plan options (listing real target files and the optimal model), and only apply edits after the user replies.`
      : `🚦 [Pre-Task Gate Guard] Включено подтверждение перед правками (confirmBeforeRun: true, порог: ${policy?.effectiveThreshold || state.confirmThreshold || 'M'}, объём: ${effGrade}), но интерактивное окно ask_question в этом ходе ещё не вызывалось. Сначала вызовите ask_question с 3 предметными вариантами плана (укажите реальные файлы и оптимальную модель), и только после ответа пользователя вносите правки в код.`,
  };
}

/**
 * PreToolUse lifecycle hook handler (edit_file / write_file / read_file / run_command / invoke_subagent / swarm / ask_question / exit_plan_mode).
 * @param {object} payload Hook payload.
 * @param {object} rawState Router state.
 * @returns {Promise<{ decision: string, reason?: string, overwrite?: object }>}
 */
export async function handlePreToolUse(payload = {}, rawState = {}) {
  const state = applyHookProfileOverrides(rawState);
  const toolCall = payload.toolCall || {};
  const toolName = toolCall.name || payload.tool || payload.toolName || 'edit_file';
  const args = extractToolArgs(payload);
  const filePath = extractFilePath(args);
  const wsPath = extractWorkspacePath(payload);
  const absPath = resolveToolFilePath(filePath, wsPath);
  const normalizedEditArgs = {
    ...args,
    Path: absPath || filePath,
    Content: args?.Content ?? args?.CodeContent,
    Target: args?.Target ?? args?.TargetContent,
  };

  await ensureHookDeps('PreToolUse', toolName);

  const swarmCtx = hookDeps.swarmController?.detectSwarmExecutionRole
    ? hookDeps.swarmController.detectSwarmExecutionRole(payload)
    : { role: 'standalone', isolationKey: String(payload.conversationId || 'default') };
  const convoKey = swarmCtx?.isolationKey || String(payload.conversationId || 'default');

  if (hookDeps.taskProgress?.advanceTaskProgressOnPreTool) {
    try {
      hookDeps.taskProgress.advanceTaskProgressOnPreTool({
        conversationId: String(payload.conversationId || 'default'),
        workspaceRoot: resolveTaskProgressWorkspace(payload),
        transcriptPath: payload.transcriptPath || '',
        toolName,
        filePath,
        commandLine: args.CommandLine || args.command || args.cmd || '',
        role: args.Role || args.role || '',
        toolSummary: String(args.toolSummary || '').trim(),
        planText: toolName === 'exit_plan_mode' ? String(args.plan || '') : '',
        checklistSteps: toolName === 'update_steps' ? (args.steps || null) : null,
        questionHint: toolName === 'ask_question' ? extractAskQuestionText(args).split(/[\n?!]/)[0].trim().slice(0, 100) : '',
        symbolHint: (toolName === 'edit_file' || toolName === 'write_file') && hookDeps.taskProgress.extractPrimarySymbolFromSnippet
          ? hookDeps.taskProgress.extractPrimarySymbolFromSnippet(args.Replacement || args.Target || args.TargetContent || args.Content || args.CodeContent || '')
          : '',
        swarmRole: swarmCtx?.role || '',
        swarmWorkerKind: swarmCtx?.workerKind || '',
      });
    } catch {}
  }

  const resolvePreToolModelProfile = () =>
    hookDeps.modelProfileMod?.resolveActiveModelProfile
      ? hookDeps.modelProfileMod.resolveActiveModelProfile({
          modelName: payload.modelName || '',
          transcriptPath: payload.transcriptPath || '',
          conversationId: payload.conversationId || '',
        })
      : null;

  // 0s. Swarm worker guard and post-scout selector calibration on ask_question
  if (toolName === 'ask_question') {
    const isEnHook = resolveUserLanguage(state) === 'en';
    if (swarmCtx?.role === 'swarm_worker') {
      return {
        decision: 'deny',
        reason: isEnHook
          ? '🐝 [Swarm Worker Guard] Background Swarm workers must not message the user via ask_question (it causes an infinite wait). Send your question or blocker to the coordinator on the shared board: post_message{text:"@coordinator ..."}.'
          : '🐝 [Swarm Worker Guard] Фоновые воркеры Роя не общаются с пользователем через ask_question (это вызовет вечное ожидание). Отправьте вопрос или блокер координатору на общую доску: post_message{text:"@coordinator ..."}.',
      };
    }
    return evaluateAskQuestionSelectorGuard({
      args,
      convoId: convoKey,
      state,
    });
  }

  if (toolName === 'update_steps') {
    return { decision: 'allow' };
  }

  if (toolName === 'exit_plan_mode') {
    if (state.confirmBeforeRun !== false && swarmCtx?.role !== 'swarm_worker') {
      const { isPlanReview: isPlanReviewPrompt, isBackgroundWakeup } = detectSystemWakeupOrPlanReview(payload);
      const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
      if (!isPlanReviewPrompt && !isBackgroundWakeup && existsSync(turnFile)) {
        const cachedTurns = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false });
        const prev = cachedTurns?.turns && Object.hasOwn(cachedTurns.turns, convoKey)
          ? cachedTurns.turns[convoKey]
          : null;
        if (
          prev &&
          typeof prev === 'object' &&
          (!prev.ts || Date.now() - prev.ts <= 15 * 60 * 1000) &&
          prev.isPlanReview !== true &&
          prev.askQuestionCalled !== true &&
          prev.planHandedOff !== true &&
          prev.preTaskGateRequired !== false
        ) {
          const effGrade = prev.grade || prev.proposedGrade || 'M';
          const activeProf = resolvePreToolModelProfile();
          const policy = hookDeps.modelProfileMod?.resolveEffectivePreTaskGatePolicy
            ? hookDeps.modelProfileMod.resolveEffectivePreTaskGatePolicy({ state, modelProfile: activeProf, grade: effGrade })
            : { shouldAskModelGate: true, effectiveThreshold: state.confirmThreshold || 'M' };
          const mustBlock = prev.preTaskGateRequired === true || (prev.wasReadOnly === false && Boolean(policy?.shouldAskModelGate));
          if (mustBlock) {
            const isEnHook = resolveUserLanguage(state) === 'en';
            if (prev.modelSwitchPending === true) {
              const targetRec = isEnHook
                ? (prev.selectorRecommendedEn || prev.selectorRecommended || 'the recommended model')
                : (prev.selectorRecommended || 'рекомендуемую модель');
              return {
                decision: 'deny',
                reason: isEnHook
                  ? `⏸️ [Model-Switch Gate Guard (AGY 2.35+)] A model switch to ${targetRec} is pending. Do NOT call exit_plan_mode or edit files in this turn (selector changes apply on the next turn) — output the concise plan and prompt the user to switch the model, then END the turn.`
                  : `⏸️ [Model-Switch Gate Guard (AGY 2.35+)] Ожидается переключение модели на ${targetRec}. Не вызывайте exit_plan_mode и не вносите правки в этом ходе (смена модели вступит в силу со следующего хода) — выведите краткий план и попросите пользователя переключить модель, затем ЗАВЕРШИТЕ ход.`,
              };
            }
            return {
              decision: 'deny',
              reason: isEnHook
                ? `🚦 [Pre-Task Gate Guard (Orchestrator)] Pre-execution confirmation is enabled (confirmBeforeRun: true, threshold: ${policy?.effectiveThreshold || state.confirmThreshold || 'M'}, scope: ${effGrade}), but ask_question has not been called in this turn yet. Call ask_question first with 3 concrete plan options, wait for the user reply, and only then call exit_plan_mode.`
                : `🚦 [Pre-Task Gate Guard (Orchestrator)] Включено подтверждение перед выполнением плана (confirmBeforeRun: true, порог: ${policy?.effectiveThreshold || state.confirmThreshold || 'M'}, объём: ${effGrade}), но интерактивное окно ask_question в этом ходе ещё не вызывалось. Сначала вызовите ask_question с 3 предметными вариантами плана, дождитесь ответа пользователя, и только после этого вызывайте exit_plan_mode.`,
            };
          }
        }
      }
    }
    try {
      const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
      updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
        const rawTurns = tState?.turns && typeof tState.turns === 'object' ? { ...tState.turns } : {};
        const prev = Object.hasOwn(rawTurns, convoKey) ? rawTurns[convoKey] : { hash: '', ts: Date.now() };
        rawTurns[convoKey] = {
          ...prev,
          planHandedOff: true,
          askQuestionCalled: true,
          modelSwitchPending: false,
          preTaskGateRequired: false,
          pendingPhaseTransition: 'explore_to_edit',
          ts: Date.now(),
        };
        const turns = pruneObjectMapByTimestamp(rawTurns, {
          maxEntries: MAX_TURN_ENTRIES,
          maxAgeMs: TURN_ENTRY_TTL_MS,
          getTs: (v) => Number(v?.ts || 0),
        });
        return { turns };
      }, { spaces: 0, maxWaitMs: 800, staleLockMs: 3000 });
    } catch {}
    return { decision: 'allow' };
  }

  // 0s-sub. Guard invoke_subagent against Flash edit downgrades and Workspace:"inherit" races
  if (toolName === 'invoke_subagent') {
    return evaluateSubagentInvokeGuard({ args, convoId: convoKey, modelProfile: resolvePreToolModelProfile(), state });
  }

  // 0s-swarm. Pin coordinator role and guard swarm title from background workers
  if (toolName === 'swarm') {
    try {
      const swCtx = hookDeps.swarmController?.detectSwarmExecutionRole
        ? hookDeps.swarmController.detectSwarmExecutionRole({ ...payload, toolName: 'swarm', toolCall: { ...toolCall, name: 'swarm' } })
        : { role: 'standalone', isolationKey: convoKey };
      if (swCtx.role === 'swarm_worker') {
        if (String(args.action || '').toLowerCase() === 'title') {
          const isEnHook = resolveUserLanguage(state) === 'en';
          return {
            decision: 'deny',
            reason: isEnHook
              ? '🐝 [Swarm Guard] Background Swarm worker cannot rename the swarm (swarm action:"title" is reserved for the coordinator).'
              : '🐝 [Swarm Guard] Фоновый воркер Роя не может менять заголовок (swarm action:"title" разрешён только координатору).',
          };
        }
        return { decision: 'allow' };
      }
      hookDeps.swarmController?.pinSwarmRole?.(swCtx.isolationKey || convoKey, 'coordinator', '');
    } catch (err) {
      console.error('[hook] swarm guard failed in PreToolUse:', err);
    }
    return { decision: 'allow' };
  }

  const effectiveSecurityMode = state.securityMode === 'audit_only'
    ? 'audit_only'
    : (state.securityMode === 'strict' ? 'strict' : 'balanced');
  const activeSecGuard = Object.hasOwn(args?._runtimeOverrides || {}, 'securityGuard')
    ? args._runtimeOverrides.securityGuard
    : hookDeps.securityGuard;

  // 0a. Command security check (fail-closed outside audit_only)
  if (toolName === 'run_command') {
    recordReadBatchActivity({ convoId: convoKey, toolName });
    if (state.securityGuard !== false) {
      if (!activeSecGuard?.checkCommandSecurity) {
        if (effectiveSecurityMode === 'audit_only') {
          appendDebugLog({
            level: 'warn',
            source: 'security-guard',
            event: 'PreToolUse:audit_only',
            message: 'Command security module unavailable',
            meta: { toolName },
          }, { state, pluginRoot: PLUGIN_ROOT });
        } else {
          return { decision: 'deny', reason: '🔒 [Security Guard · Fail-Closed] Command security module is unavailable.' };
        }
      } else {
        try {
          const cmdLine = args.CommandLine || args.command || args.cmd || '';
          const secCmd = activeSecGuard.checkCommandSecurity({ commandLine: cmdLine, workspaceRoot: wsPath });
          if (secCmd && secCmd.allow === false) {
            if (effectiveSecurityMode === 'audit_only') {
              appendDebugLog({
                level: 'warn',
                source: 'security-guard',
                event: 'PreToolUse:audit_only',
                message: secCmd.reason || 'Command blocked in audit_only',
                meta: { toolName, category: secCmd.category || '' },
              }, { state, pluginRoot: PLUGIN_ROOT });
            } else {
              return { decision: 'deny', reason: secCmd.reason };
            }
          }
        } catch (err) {
          console.error('[hook] securityGuard.checkCommandSecurity failed in PreToolUse:', err);
          if (effectiveSecurityMode === 'audit_only') {
            appendDebugLog({
              level: 'warn',
              source: 'security-guard',
              event: 'PreToolUse:audit_only',
              message: err?.message || String(err),
              meta: { toolName },
            }, { state, pluginRoot: PLUGIN_ROOT });
          } else {
            return { decision: 'deny', reason: '🔒 [Security Guard · Fail-Closed] Command security check failed with internal error.' };
          }
        }
      }
    }
    return { decision: 'allow' };
  }

  // 0b. File security check (.env, keys, .agentignore) & Config Protection (fail-closed outside audit_only)
  const isFileSecurityTool =
    toolName === 'read_file' ||
    toolName === 'edit_file' ||
    toolName === 'write_file' ||
    Boolean(filePath);
  if (state.securityGuard !== false && isFileSecurityTool) {
    if (!activeSecGuard?.checkFileSecurity) {
      if (effectiveSecurityMode === 'audit_only') {
        appendDebugLog({
          level: 'warn',
          source: 'security-guard',
          event: 'PreToolUse:audit_only',
          message: 'File security module unavailable',
          meta: { toolName, filePath },
        }, { state, pluginRoot: PLUGIN_ROOT });
      } else {
        return { decision: 'deny', reason: '🔒 [Security Guard · Fail-Closed] File security module is unavailable.' };
      }
    } else if (filePath) {
      try {
        let lastTurnPrompt = extractUserInput(payload);
        const isEditTool = toolName === 'edit_file' || toolName === 'write_file';
        if (!lastTurnPrompt && isEditTool && state.configProtection !== false) {
          try {
            const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
            if (existsSync(turnFile)) {
              const cachedTurns = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false });
              const prev = cachedTurns?.turns && Object.hasOwn(cachedTurns.turns, convoKey)
                ? cachedTurns.turns[convoKey]
                : null;
              if (prev && typeof prev.lastUserPrompt === 'string') {
                lastTurnPrompt = prev.lastUserPrompt;
              }
            }
          } catch {}
        }
        const secFile = activeSecGuard.checkFileSecurity({
          filePath: absPath || filePath,
          workspaceRoot: wsPath,
          toolName,
          configProtection: state.configProtection !== false,
          securityMode: effectiveSecurityMode,
          allowedExtraRoots: Array.isArray(state.federatedWorkspaces) ? state.federatedWorkspaces : [],
          newContent: String(args?.Content ?? args?.CodeContent ?? args?.Replacement ?? ''),
          targetContent: String(args?.Target ?? args?.TargetContent ?? ''),
          userPrompt: lastTurnPrompt,
        });
        if (secFile && secFile.allow === false) {
          if (effectiveSecurityMode === 'audit_only') {
            appendDebugLog({
              level: 'warn',
              source: 'security-guard',
              event: 'PreToolUse:audit_only',
              message: secFile.reason || 'File access blocked in audit_only',
              meta: { toolName, filePath, category: secFile.category || '' },
            }, { state, pluginRoot: PLUGIN_ROOT });
          } else {
            return { decision: 'deny', reason: secFile.reason };
          }
        }
      } catch (err) {
        console.error('[hook] securityGuard.checkFileSecurity failed in PreToolUse:', err);
        if (effectiveSecurityMode === 'audit_only') {
          appendDebugLog({
            level: 'warn',
            source: 'security-guard',
            event: 'PreToolUse:audit_only',
            message: err?.message || String(err),
            meta: { toolName, filePath },
          }, { state, pluginRoot: PLUGIN_ROOT });
        } else {
          return { decision: 'deny', reason: '🔒 [Security Guard · Fail-Closed] File security check failed with internal error.' };
        }
      }
    }
  }

  // 0. read_file with Smart Read Cap & Read-Once Deduplication (isolated per Swarm branch)
  if (toolName === 'read_file') {
    recordReadBatchActivity({ convoId: convoKey, toolName, stepIdx: Number(payload.stepIdx || 0) });
    const capInfo = inspectLargeUnboundedRead(absPath, args);
    const rawStartLine = args.StartLine ?? args.startLine;
    const rawEndLine = args.EndLine ?? args.endLine;
    const rawByteOffset = args.ByteOffset ?? args.byteOffset;
    const reqStartLine = capInfo.shouldCap ? 1 : (Number(rawStartLine) || 1);
    const reqEndLine = capInfo.shouldCap ? SMART_READ_CAP_END_LINE : (Number(rawEndLine) || 999999);
    const leaseOwnerId = swarmCtx?.isolationKey || convoKey;
    const rawConvoId = String(payload.conversationId || 'default');
    let rd = null;
    if (state.readDedup !== false && filePath && hookDeps.readDedup?.checkAndRecordRead) {
      try {
        rd = hookDeps.readDedup.checkAndRecordRead({
          filePath: absPath || filePath,
          workspaceRoot: wsPath,
          startLine: reqStartLine,
          endLine: reqEndLine,
          byteOffset: Number(rawByteOffset) || 0,
          conversationId: leaseOwnerId,
          stepIdx: Number(payload.stepIdx || 0),
          resolveModelProfile: resolvePreToolModelProfile,
          transcriptPath: payload.transcriptPath || '',
        });
      } catch (err) {
        console.error('[hook] readDedup check failed in PreToolUse:', err);
      }
    } else if (swarmCtx?.role === 'swarm_worker' && filePath && hookDeps.readDedup?.refreshOrClearReadSha1ForConvo) {
      try {
        hookDeps.readDedup.refreshOrClearReadSha1ForConvo({
          filePath: absPath || filePath,
          workspaceRoot: wsPath,
          conversationId: leaseOwnerId,
        });
        if (rawConvoId && rawConvoId !== 'default' && rawConvoId !== leaseOwnerId) {
          hookDeps.readDedup.refreshOrClearReadSha1ForConvo({
            filePath: absPath || filePath,
            workspaceRoot: wsPath,
            conversationId: rawConvoId,
          });
        }
      } catch {}
    }

    let leaseSyncRes = null;
    if (swarmCtx?.role === 'swarm_worker' && absPath && hookDeps.swarmFileLease?.syncSwarmLeaseBaseOnRead) {
      try {
        leaseSyncRes = hookDeps.swarmFileLease.syncSwarmLeaseBaseOnRead({
          absPath,
          ownerId: leaseOwnerId,
        });
      } catch {}
    }

    // Do not suppress re-read as "unchanged" when an active lease detected external ABA rollback
    if (rd && rd.allow === false && !(rd.duplicate === true && leaseSyncRes?.refreshed === true)) {
      return { decision: 'deny', reason: rd.reason };
    }
    if (state.sqliteKnowledgeEnabled !== false && wsPath && (absPath || filePath)) {
      try {
        const rawInputPath = String(filePath || absPath || '').trim();
        const isUnsafeRaw =
          !rawInputPath ||
          /^[\\/]{2}/.test(rawInputPath) ||
          /^[A-Za-z]:(?![\\/])/.test(rawInputPath) ||
          (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawInputPath) && !/^[A-Za-z]:[\\/]/.test(rawInputPath));
        const isEphemeralBaseWs = Boolean(
          isEphemeralWorkspace(wsPath) || hookDeps.sessionHandoff?.isEphemeralTestWorkspace?.(wsPath)
        );
        if (!isUnsafeRaw && !isEphemeralBaseWs) {
          const rawTarget = absPath || resolveToolFilePath(filePath, wsPath);
          if (rawTarget) {
            if (!hookDeps.shadowGuard) {
              await loadDepsByNames(['shadowGuard']);
            }
            const effectiveReadWs = hookDeps.shadowGuard?.resolveEffectiveProjectRoot
              ? hookDeps.shadowGuard.resolveEffectiveProjectRoot(rawTarget, wsPath)
              : wsPath;
            const isEphemeralReadWs = Boolean(
              !effectiveReadWs ||
              isEphemeralWorkspace(effectiveReadWs) ||
              hookDeps.sessionHandoff?.isEphemeralTestWorkspace?.(effectiveReadWs)
            );
            if (!isEphemeralReadWs) {
              recordSessionFileTouch({
                conversationId: convoKey,
                workspaceRoot: effectiveReadWs,
                relPath: rawTarget,
                kind: 'read',
              });
            }
          }
        }
      } catch {}
    }
    if (capInfo.shouldCap) {
      const isEnRead = resolveUserLanguage(state) === 'en';
      enqueuePostCommandHint(
        convoKey,
        isEnRead
          ? `✂️ [Smart Read Cap] ${basename(filePath)} has ${capInfo.lineCount} lines (>300). Auto-capped to L1-L${SMART_READ_CAP_END_LINE}; pass StartLine/EndLine to read further or use ram_slice.`
          : `✂️ [Ограничитель чтения] В ${basename(filePath)} ${capInfo.lineCount} строк (>300). Диапазон ограничен L1–L${SMART_READ_CAP_END_LINE}; дочитайте нужный участок через StartLine/EndLine или используйте ram_slice.`
      );
      return {
        decision: 'allow',
        overwrite: { StartLine: 1, EndLine: SMART_READ_CAP_END_LINE },
      };
    }
    return { decision: 'allow' };
  }

  const runSwarmOccLeaseCheck = (checkOnly) => {
    if (
      (toolName !== 'edit_file' && toolName !== 'write_file') ||
      swarmCtx?.role !== 'swarm_worker' ||
      !absPath ||
      !hookDeps.swarmFileLease?.acquireOrCheckSwarmFileLease
    ) {
      return null;
    }
    try {
      const leaseOwnerId = swarmCtx?.isolationKey || convoKey;
      const rawConvoId = String(payload.conversationId || 'default');
      let expectedBaseSha1 = null;
      if (hookDeps.readDedup?.getLastReadSha1ForConvo) {
        expectedBaseSha1 = hookDeps.readDedup.getLastReadSha1ForConvo({
          filePath: absPath,
          workspaceRoot: wsPath,
          conversationId: leaseOwnerId,
        });
        if (!expectedBaseSha1 && rawConvoId && rawConvoId !== 'default' && rawConvoId !== leaseOwnerId) {
          expectedBaseSha1 = hookDeps.readDedup.getLastReadSha1ForConvo({
            filePath: absPath,
            workspaceRoot: wsPath,
            conversationId: rawConvoId,
          });
        }
      }
      const leaseRes = hookDeps.swarmFileLease.acquireOrCheckSwarmFileLease({
        absPath,
        ownerId: leaseOwnerId,
        workerKind: swarmCtx?.workerKind || swarmCtx?.role || 'worker',
        expectedBaseSha1,
        checkOnly,
      });
      if (leaseRes && leaseRes.ok === false) {
        const isEnLease = resolveUserLanguage(state) === 'en';
        if (leaseRes.conflict === 'lease_held') {
          return {
            decision: 'deny',
            reason: isEnLease
              ? `🔒 [Swarm OCC Lease] File "${basename(absPath)}" is leased by worker "${leaseRes.holder}" (fence #${leaseRes.fenceToken}, TTL ~${leaseRes.expiresInSec}s). Coordinate on the board via post_message or wait until the holder finishes.`
              : `🔒 [Swarm OCC Lease] Файл "${basename(absPath)}" занят воркером "${leaseRes.holder}" (fence #${leaseRes.fenceToken}, TTL ~${leaseRes.expiresInSec}с). Скоординируйтесь на доске через post_message или дождитесь завершения владельца.`,
          };
        }
        if (leaseRes.conflict === 'occ_sha1_mismatch') {
          const expShort = String(leaseRes.expectedSha1 || '').slice(0, 8);
          const actShort = String(leaseRes.actualSha1 || '').slice(0, 8);
          return {
            decision: 'deny',
            reason: isEnLease
              ? `⚠️ [Swarm OCC SHA-1 Mismatch] File "${basename(absPath)}" changed on disk since your last read (expected ${expShort}, actual ${actShort}). Re-read the latest version via read_file before retrying.`
              : `⚠️ [Swarm OCC SHA-1 Mismatch] Файл "${basename(absPath)}" изменился на диске с момента последнего чтения (ожидался ${expShort}, фактический ${actShort}). Перечитайте актуальную версию через read_file перед повторной правкой.`,
          };
        }
      }
    } catch (err) {
      console.error('[hook] swarmFileLease check failed in PreToolUse:', err);
    }
    return null;
  };

  if (toolName === 'edit_file' || toolName === 'write_file') {
    const editGate = evaluateEditPreTaskGateGuard({
      toolName,
      args,
      filePath,
      wsPath,
      convoId: convoKey,
      state,
      swarmCtx,
      modelProfile: resolvePreToolModelProfile(),
    });
    if (editGate && editGate.decision === 'deny') {
      return editGate;
    }

    // Phase A: read-only fail-fast OCC & ownership pre-check (never persists a lease before later guards pass)
    const leasePreDeny = runSwarmOccLeaseCheck(true);
    if (leasePreDeny) {
      return leasePreDeny;
    }
  }

  recordReadBatchActivity({ convoId: convoKey, toolName });
  const effectiveFileWs = (absPath && hookDeps.shadowGuard?.resolveEffectiveProjectRoot)
    ? hookDeps.shadowGuard.resolveEffectiveProjectRoot(absPath, wsPath)
    : wsPath;

  // 1. Thrashing Circuit Breaker check for target file
  if (state.circuitBreaker !== false && absPath && hookDeps.circuitBreaker?.getCircuitState) {
    try {
      const cb = hookDeps.circuitBreaker.getCircuitState({
        filePath: absPath,
        workspaceRoot: wsPath,
        conversationId: convoKey,
      });
      if (
        cb &&
        cb.status === 'TRIPPED' &&
        cb.targetFile &&
        resolve(cb.targetFile).toLowerCase() === absPath.toLowerCase()
      ) {
        return {
          decision: 'deny',
          reason: `🛑 [Thrashing Circuit Breaker] Circuit open (3 repeats): ${cb.reason}. Reset in Model Router panel or change approach.`,
        };
      }
    } catch (err) {
      console.error('[hook] Circuit Breaker check failed in PreToolUse:', err);
    }
  }

  // 2. In-Memory Transactional Patch syntax verification before disk write
  if (state.transactionalPatch !== false && hookDeps.diffPatcher && typeof hookDeps.diffPatcher.simulateToolEditInMemory === 'function') {
    try {
      const sim = hookDeps.diffPatcher.simulateToolEditInMemory(toolName, normalizedEditArgs);
      if (sim && !sim.valid) {
        hookDeps.circuitBreaker?.recordErrorFingerprint?.({
          source: sim.checker || 'transactional-patch',
          errorText: sim.error || 'Patch simulation failed',
          filePath: absPath || filePath,
          workspaceRoot: wsPath,
          conversationId: convoKey,
        });
        const safeErrText = hookDeps.securityGuard?.redactSecretsInText
          ? hookDeps.securityGuard.redactSecretsInText(String(sim.error || ''))
          : String(sim.error || '');
        hookDeps.pitfallLedger?.recordPitfall?.({
          type: 'syntax_abort',
          fileName: basename(filePath),
          summary: `Transactional abort in ${basename(filePath)} (${sim.checker || 'syntax'}): ${safeErrText.slice(0, 90)}`,
          workspaceRoot: effectiveFileWs,
        });
        return {
          decision: 'deny',
          reason: `🛡️ [In-Memory Transactional Patch] Blocked before disk write (${sim.checker || 'syntax'}): ${String(sim.error || '').slice(0, 300)}`,
        };
      }

      if (sim && sim.valid && sim.simulatedContent !== null && state.circuitBreaker !== false && hookDeps.circuitBreaker?.recordEditStateHash) {
        const cbRes = hookDeps.circuitBreaker.recordEditStateHash({
          filePath: absPath || filePath,
          content: sim.simulatedContent,
          workspaceRoot: wsPath,
          conversationId: convoKey,
        });
        if (cbRes?.tripped) {
          return {
            decision: 'deny',
            reason: `🛑 [Thrashing Circuit Breaker] ${cbRes.reason}`,
          };
        }
      }
    } catch (err) {
      console.error('[hook] simulateToolEditInMemory failed in PreToolUse:', err);
    }
  } else if (state.circuitBreaker !== false && filePath && hookDeps.circuitBreaker?.recordEditStateHash) {
    // Fallback content hash check for write_file if simulateToolEditInMemory is unavailable
    const writeContent = args?.Content ?? args?.CodeContent;
    if (toolName === 'write_file' && typeof writeContent === 'string') {
      try {
        const cbRes = hookDeps.circuitBreaker.recordEditStateHash({
          filePath: absPath || filePath,
          content: writeContent,
          workspaceRoot: wsPath,
          conversationId: convoKey,
        });
        if (cbRes?.tripped) {
          return {
            decision: 'deny',
            reason: `🛑 [Thrashing Circuit Breaker] ${cbRes.reason}`,
          };
        }
      } catch (err) {
        console.error('[hook] Fallback hash check failed in PreToolUse:', err);
      }
    }
  }

  // 3. Overwrite Guard (warn-then-allow for >50L full overwrites)
  if (hookDeps.diffPatcher && typeof hookDeps.diffPatcher.checkOverwriteGuard === 'function') {
    try {
      const ow = hookDeps.diffPatcher.checkOverwriteGuard(toolName, normalizedEditArgs, { ...state, workspaceRoot: effectiveFileWs });
      if (ow && ow.decision === 'deny' && ow.reason) {
        return { decision: 'deny', reason: ow.reason };
      }
    } catch {}
  }

  // Phase B: atomically acquire/renew Swarm OCC file lease ONLY after all blocking guards have passed
  const leaseAcquireDeny = runSwarmOccLeaseCheck(false);
  if (leaseAcquireDeny) {
    return leaseAcquireDeny;
  }

  // 4. Shadow checkpoint + pre-edit buffer snapshot for Post-Edit Critic
  if (filePath && (toolName === 'edit_file' || toolName === 'write_file') && absPath && existsSync(absPath)) {
    try {
      const preBuf = readFileSync(absPath);
      if (preBuf.length > 0 && preBuf.length <= MAX_PRE_EDIT_SNAPSHOT_BYTES && !preBuf.subarray(0, 512).includes(0)) {
        const snapKey = resolve(absPath).toLowerCase();
        const rawPreText = preBuf.toString('utf8');
        const preText = hookDeps.securityGuard?.redactSecretsInText
          ? hookDeps.securityGuard.redactSecretsInText(rawPreText)
          : rawPreText;
        updateJsonAtomicSync(getPreEditSnapshotFile(), () => ({ entries: {} }), (st) => {
          const prev = st?.entries && typeof st.entries === 'object' ? { ...st.entries } : {};
          prev[snapKey] = { text: preText, ts: Date.now() };
          const keys = Object.keys(prev);
          if (keys.length > 6) {
            keys.sort((a, b) => (prev[b]?.ts || 0) - (prev[a]?.ts || 0));
            for (let i = 6; i < keys.length; i++) delete prev[keys[i]];
          }
          return { entries: prev };
        }, { maxWaitMs: 800, staleLockMs: 3000 });
      }
    } catch {}
  }

  if (state.shadowCheckpoints !== false && filePath && hookDeps.shadowGuard?.createShadowCheckpoint) {
    try {
      let activeTurnId = '';
      let activeTurnLabel = '';
      let activeTurnGrade = '';
      try {
        const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
        const tCache = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false });
        const fallbackCid = String(payload.conversationId || 'default');
        const tRec = tCache?.turns && Object.hasOwn(tCache.turns, convoKey)
          ? tCache.turns[convoKey]
          : (tCache?.turns && Object.hasOwn(tCache.turns, fallbackCid) ? tCache.turns[fallbackCid] : null);
        if (tRec) {
          if (tRec.turnId) activeTurnId = String(tRec.turnId);
          activeTurnLabel = String(tRec.turnLabel || '');
          activeTurnGrade = String(tRec.grade || tRec.proposedGrade || '');
        }
      } catch {}
      let preModelProfile = null;
      try {
        preModelProfile = resolvePreToolModelProfile();
      } catch {}
      hookDeps.shadowGuard.createShadowCheckpoint({
        filePath: absPath || filePath,
        workspaceRoot: effectiveFileWs,
        conversationId: payload.conversationId || '',
        toolName,
        stepIdx: payload.stepIdx || 0,
        turnId: activeTurnId,
        turnLabel: activeTurnLabel,
        modelTier: preModelProfile?.plannerTier || preModelProfile?.tier || payload.modelName || '',
        grade: activeTurnGrade,
      });
    } catch (err) {
      console.error('[hook] createShadowCheckpoint failed in PreToolUse:', err);
    }
  }

  return { decision: 'allow' };
}
