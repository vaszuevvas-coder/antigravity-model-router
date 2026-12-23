/**
 * @file progress-core.mjs
 * @description Shared constants, storage paths, default progress state, and pure checklist/chat merge helpers
 * for core/task-progress.mjs, core/progress/progress-snapshot.mjs, and core/progress/progress-transitions.mjs.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTunnelCacheDir, resolveTunnelCacheDir } from '../cache-dir.mjs';
import {
  MAX_TIMELINE_STEPS,
  buildDefaultStepsForGrade,
  compactTechnicalStepLabel,
  sanitizeWorkspaceRoot,
  normalizeConversationId,
  buildFormattedProgressText,
  buildFormattedProgressTextEn,
  localizeStepToEn,
} from './progress-parsers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = join(__dirname, '..', '..');
export const CACHE_DIR = resolveTunnelCacheDir(PLUGIN_ROOT);
export const TASK_PROGRESS_FILE = join(CACHE_DIR, 'task-progress.json');


export const STALE_RUNNING_TTL_MS = 4 * 60 * 1000;
export const STALE_IN_FLIGHT_TTL_MS = 8 * 60 * 1000;
export const STALE_WAITING_USER_TTL_MS = 10 * 60 * 1000;
export const STALE_NON_POST_TOOL_MS = 15 * 1000;
export const POST_TOOL_HOOK_TOOLS = new Set(['edit_file', 'write_file', 'run_command']);
export const AUTO_DISCOVER_RECENCY_MS = 3 * 60 * 1000;
export const WORKFLOW_PARENT_SCAN_WINDOW_MS = 12 * 60 * 60 * 1000;
export const BRAIN_WORKFLOW_SCAN_TTL_MS = 30 * 1000;
export const REGISTRY_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_COMPLETED_HOLD_MS = 2800;
export const STALE_BG_TASK_TTL_MS = 10 * 60 * 1000;
export const STALE_DAEMON_BG_TASK_TTL_MS = 6 * 60 * 60 * 1000;
export const ORCHESTRATOR_HANDOFF_TTL_MS = 3 * 60 * 1000;
export const MAX_RUNNING_PERCENT = 92;
export const MAX_PRE_EDIT_PERCENT = 35;

export function ensureCacheDir() {
  return ensureTunnelCacheDir(resolveTunnelCacheDir(PLUGIN_ROOT));
}

export function getTaskProgressFile() {
  return join(ensureCacheDir(), 'task-progress.json');
}

export function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function createDefaultProgressState() {
  const now = Date.now();
  return {
    version: '4.13.3',
    activeConversationId: 'default',
    projectName: 'antigravity-model-router',
    workspaceRoot: '',
    status: 'idle',
    grade: 'M',
    currentStep: 0,
    totalSteps: 0,
    percent: 0,
    highWaterStep: 0,
    highWaterPercent: 0,
    stepTitle: 'В ожидании задач',
    stepTitleEn: 'Waiting for tasks',
    stageLabel: 'В ожидании задач',
    stageLabelEn: 'Waiting for tasks',
    formattedText: 'В ожидании задач',
    formattedTextEn: 'Waiting for tasks',
    steps: [],
    activeChats: [],
    chats: {},
    chatRegistry: {},
    inFlightTool: false,
    inFlightToolName: '',
    lastPreToolAt: 0,
    lastPostToolAt: 0,
    toolOpsCount: 0,
    editedFilesCount: 0,
    activeProjects: [],
    recentProjects: [],
    hostBootAt: 0,
    resetAt: 0,
    startedAt: now,
    updatedAt: now,
  };
}

export function buildChecklistSignature(steps = []) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  return steps.map((s) => `${s?.status || 'pending'}:${s?.title || ''}`).join('|');
}

/**
 * Computes honest step index and completion percentage directly from an authoritative `update_steps` checklist.
 */
export function computeChecklistProgress(steps = [], intraStepOps = 0) {
  const list = Array.isArray(steps) ? steps : [];
  const totalSteps = Math.max(1, list.length);
  let doneCount = 0;
  let runningIdx = -1;
  let errorIdx = -1;
  let firstPendingIdx = -1;

  for (let i = 0; i < list.length; i++) {
    const st = list[i]?.status;
    if (st === 'completed' || st === 'done') {
      doneCount += 1;
    } else if (st === 'running' && runningIdx === -1) {
      runningIdx = i;
    } else if (st === 'error' && errorIdx === -1) {
      errorIdx = i;
    } else if (st === 'pending' && firstPendingIdx === -1) {
      firstPendingIdx = i;
    }
  }

  let activeIdx;
  if (runningIdx !== -1) {
    activeIdx = runningIdx;
  } else if (errorIdx !== -1) {
    activeIdx = errorIdx;
  } else if (doneCount >= totalSteps) {
    activeIdx = totalSteps - 1;
  } else if (firstPendingIdx !== -1) {
    activeIdx = firstPendingIdx;
  } else {
    activeIdx = Math.min(totalSteps - 1, doneCount);
  }

  const currentStep = activeIdx + 1;
  if (doneCount >= totalSteps) {
    return { currentStep: totalSteps, totalSteps, doneCount, percent: MAX_RUNNING_PERCENT };
  }

  const slicePct = 100 / totalSteps;
  const basePct = (doneCount / totalSteps) * 100;
  const ops = Math.max(0, Number(intraStepOps || 0));
  const hasActiveWork = runningIdx !== -1 || ops > 0;
  const intraFraction = hasActiveWork
    ? Math.min(0.65, 0.12 + Math.min(8, ops) * 0.065)
    : 0;
  const rawPct = Math.round(basePct + slicePct * intraFraction);
  const minPct = doneCount > 0 ? Math.min(MAX_RUNNING_PERCENT, Math.round(basePct)) : (hasActiveWork ? 4 : 0);
  const percent = clampInt(rawPct, minPct, MAX_RUNNING_PERCENT, minPct);
  return { currentStep, totalSteps, doneCount, percent };
}

/**
 * Bounds heuristic progress percentage by actual step ratio so early steps never jump straight to 68–92%.
 */
export function computeStepBoundPercent({
  currentStep = 1,
  totalSteps = 3,
  candidatePct = 16,
  prevHighPct = 16,
  hasEditedCode = false,
  isError = false,
} = {}) {
  const total = Math.max(1, Number(totalSteps) || 1);
  const cur = Math.max(1, Math.min(total, Number(currentStep) || 1));
  const stepFloor = cur > 1 ? Math.round(((cur - 1) / total) * 100) : 12;
  const stepCap = cur >= total
    ? MAX_RUNNING_PERCENT
    : Math.min(MAX_RUNNING_PERCENT, Math.max(16, Math.round((cur / total) * 100)));

  if (!hasEditedCode && !isError) {
    const preCap = Math.min(MAX_PRE_EDIT_PERCENT, stepCap);
    return clampInt(Math.max(12, Math.min(candidatePct, preCap)), 12, preCap, 16);
  }
  const boundedPrev = Math.min(prevHighPct, stepCap);
  const boundedCand = Math.min(stepCap, Math.max(stepFloor, candidatePct));
  return clampInt(Math.max(boundedPrev, boundedCand), Math.min(stepFloor, stepCap), stepCap, stepFloor);
}

export function hasCodeEdits(chat, tInfo = null) {
  return (
    Number(chat?.editedFilesCount || 0) > 0 ||
    (Array.isArray(chat?.editedTargets) && chat.editedTargets.length > 0) ||
    (Array.isArray(tInfo?.editedFiles) && tInfo.editedFiles.length > 0) ||
    Boolean(chat?.isDemo)
  );
}

export function buildQuestionStepMeta(questionHint = '') {
  const raw = String(questionHint || '')
    .replace(/^план\s+автопилота\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const title = raw ? compactTechnicalStepLabel(`Вопрос: ${raw}`, 30).title : 'Вопрос пользователю';
  const titleEn = raw ? compactTechnicalStepLabel(`Question: ${raw}`, 30).titleEn : 'Question for user';
  const fullTitle = raw
    ? `Вопрос пользователю: ${raw}`.slice(0, 140)
    : 'Согласование деталей с пользователем перед выполнением';
  const fullTitleEn = raw
    ? `Question for user: ${raw}`.slice(0, 140)
    : 'Clarifying task details before execution';
  return { title: title || 'Вопрос пользователю', fullTitle, titleEn: titleEn || 'Question for user', fullTitleEn };
}

export function insertOrAppendStep(stepsArr = [], insertIdx = 0, newStep = {}) {
  const next = Array.isArray(stepsArr) ? stepsArr.map((s) => ({ ...s })) : [];
  const idx = Math.max(0, Math.min(next.length, Number(insertIdx) || 0));
  if (next.length >= MAX_TIMELINE_STEPS) {
    let dropIdx = -1;
    for (let i = next.length - 1; i >= idx; i--) {
      const s = next[i];
      if (s && s.source !== 'live' && s.source !== 'plan' && s.source !== 'explicit' && s.kind !== 'question') {
        dropIdx = i;
        break;
      }
    }
    if (dropIdx !== -1) {
      next.splice(dropIdx, 1);
    } else {
      const targetIdx = Math.min(MAX_TIMELINE_STEPS - 1, idx);
      const prev = next[targetIdx] || {};
      const keepKind = prev.kind === 'question' ? 'question' : (newStep.kind || prev.kind);
      next[targetIdx] = {
        ...prev,
        ...newStep,
        ...(keepKind ? { kind: keepKind } : {}),
        mergedCount: Number(prev.mergedCount || 1) + 1,
        title: prev.kind === 'question' ? prev.title : (newStep.title || prev.title),
        fullTitle: prev.kind === 'question'
          ? `${prev.fullTitle || prev.title}; ${newStep.fullTitle || newStep.title || ''}`.slice(0, 140)
          : (newStep.fullTitle || prev.fullTitle),
      };
      return {
        steps: next.slice(0, MAX_TIMELINE_STEPS).map((s, i) => ({ ...s, index: i + 1 })),
        stepNum: targetIdx + 1,
      };
    }
  }
  next.splice(idx, 0, {
    index: idx + 1,
    title: String(newStep.title || `Этап ${idx + 1}`).trim(),
    fullTitle: String(newStep.fullTitle || newStep.title || `Этап ${idx + 1}`).trim(),
    source: newStep.source || 'live',
    ...(newStep.kind ? { kind: newStep.kind } : {}),
    ...(newStep.mergedCount ? { mergedCount: newStep.mergedCount } : {}),
    ...(newStep.activeDetail ? { activeDetail: newStep.activeDetail } : {}),
    status: newStep.status || 'running',
  });
  const capped = next.slice(0, MAX_TIMELINE_STEPS).map((s, i) => ({ ...s, index: i + 1 }));
  return { steps: capped, stepNum: Math.min(capped.length, idx + 1) };
}

export function ensurePendingTailAfter(stepsArr = [], afterIdx = 0, context = {}) {
  const next = Array.isArray(stepsArr) ? stepsArr.map((s) => ({ ...s })) : [];
  if (next.length >= MAX_TIMELINE_STEPS) {
    return next.slice(0, MAX_TIMELINE_STEPS).map((s, i) => ({ ...s, index: i + 1 }));
  }
  const tail = next.slice(afterIdx + 1);
  const isTestLike = (s) => s && (s.kind === 'test' || /тест|провер|ast/i.test(String(s.title || '')));
  const hasEditTail = tail.some((s) => s && s.kind !== 'question' && (s.kind === 'edit' || s.source === 'plan' || !isTestLike(s)));
  const hasTestTail = tail.some((s) => isTestLike(s));
  if (hasEditTail && hasTestTail) {
    return next.map((s, i) => ({ ...s, index: i + 1 }));
  }
  const defSteps = buildDefaultStepsForGrade(context.grade || 'M', false, {
    matchedFiles: context.matchedFiles || [],
    userPrompt: context.userPrompt || '',
  });
  const candidates = defSteps.slice(1);
  for (const cand of candidates) {
    if (next.length >= MAX_TIMELINE_STEPS) break;
    const candIsTest = isTestLike(cand);
    if (candIsTest && hasTestTail) continue;
    if (!candIsTest && hasEditTail) continue;
    next.push({ ...cand, index: next.length + 1, status: 'pending' });
  }
  return next.slice(0, MAX_TIMELINE_STEPS).map((s, i) => ({ ...s, index: i + 1 }));
}

export function syncStepsArray(steps = [], currentStep = 1, status = 'running') {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  return steps.slice(0, MAX_TIMELINE_STEPS).map((s, idx) => {
    const stepNum = idx + 1;
    let st = 'pending';
    if (status === 'completed') {
      st = 'completed';
    } else if (stepNum < currentStep) {
      st = 'completed';
    } else if (stepNum === currentStep) {
      st = status === 'error' ? 'error' : (status === 'waiting_user' ? 'waiting_user' : 'running');
    }
    const title = String(s?.title || s || `Этап ${stepNum}`).trim();
    const fullTitle = String(s?.fullTitle || s?.activeDetail || title).trim();
    return {
      index: stepNum,
      title,
      fullTitle,
      source: s?.source || 'default',
      ...(s?.kind ? { kind: s.kind } : {}),
      ...(s?.mergedCount ? { mergedCount: s.mergedCount } : {}),
      ...(s?.activeDetail ? { activeDetail: s.activeDetail } : {}),
      status: st,
    };
  });
}

export const ACTIVE_STATUS_RANK = {
  running: 4,
  waiting_user: 4,
  error: 3,
  completed: 2,
  idle: 1,
};

export function sanitizeStepText(text = '') {
  return String(text || '').trim().replace(/\\?"+$/g, '').trim();
}

export function clearStaleEnLabels(chatObj) {
  if (!chatObj || typeof chatObj !== 'object') return chatObj;
  delete chatObj.stepTitleEn;
  delete chatObj.stageLabelEn;
  delete chatObj.formattedTextEn;
  return chatObj;
}

export function mergeChatRecords(a, b) {
  if (!a) return b;
  if (!b) return a;
  const rankA = ACTIVE_STATUS_RANK[a.status] || 0;
  const rankB = ACTIVE_STATUS_RANK[b.status] || 0;
  const primary = rankB > rankA || (rankB === rankA && Number(b.updatedAt || 0) >= Number(a.updatedAt || 0)) ? b : a;
  const secondary = primary === b ? a : b;
  const numA = Number.isInteger(a.chatNumber) && a.chatNumber > 0 ? a.chatNumber : 999;
  const numB = Number.isInteger(b.chatNumber) && b.chatNumber > 0 ? b.chatNumber : 999;
  const minChatNum = Math.min(numA, numB);

  return {
    ...secondary,
    ...primary,
    chatNumber: minChatNum < 999 ? minChatNum : (primary.chatNumber || 1),
    topicLabel: primary.topicLabel || secondary.topicLabel || '',
    roleLabel: primary.roleLabel || secondary.roleLabel || '',
    isSubagent: Boolean(primary.isSubagent || secondary.isSubagent),
    parentConversationId: primary.parentConversationId || secondary.parentConversationId || '',
    agentKind: primary.agentKind || secondary.agentKind || '',
    spawnedSubagentRoles: {
      ...(secondary.spawnedSubagentRoles || {}),
      ...(primary.spawnedSubagentRoles || {}),
    },
    highWaterStep: Math.max(Number(a.highWaterStep || 0), Number(b.highWaterStep || 0)),
    highWaterPercent: Math.max(Number(a.highWaterPercent || 0), Number(b.highWaterPercent || 0)),
    activeSkills: Array.from(new Set([
      ...(Array.isArray(secondary.activeSkills) ? secondary.activeSkills : []),
      ...(Array.isArray(primary.activeSkills) ? primary.activeSkills : []),
    ])).slice(0, 6),
    ramSavedTokens: Math.max(Number(a.ramSavedTokens || 0), Number(b.ramSavedTokens || 0)),
    backgroundTasks: Array.isArray(primary.backgroundTasks) && primary.backgroundTasks.length >= (Array.isArray(secondary.backgroundTasks) ? secondary.backgroundTasks.length : 0)
      ? primary.backgroundTasks
      : (Array.isArray(secondary.backgroundTasks) ? secondary.backgroundTasks : []),
    backgroundTasksTotalCount: Math.max(Number(a.backgroundTasksTotalCount || 0), Number(b.backgroundTasksTotalCount || 0)),
    startedAt: (() => {
      const minStart = Math.min(Number(a.startedAt) || Infinity, Number(b.startedAt) || Infinity);
      return Number.isFinite(minStart) && minStart > 0 ? minStart : Date.now();
    })(),
    updatedAt: Math.max(Number(a.updatedAt || 0), Number(b.updatedAt || 0)),
  };
}

