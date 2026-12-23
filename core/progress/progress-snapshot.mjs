/**
 * @file progress-snapshot.mjs
 * @description Task-progress snapshot reconciliation, chat normalization, BG task duration history,
 * and subagent grouping extracted from core/task-progress.mjs.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inspectSubagentTranscriptMeta } from '../model-profile.mjs';
import { safeReadJsonSync, updateJsonAtomicSync } from '../safe-json.mjs';
import {
  STALE_RUNNING_TTL_MS,
  STALE_IN_FLIGHT_TTL_MS,
  STALE_WAITING_USER_TTL_MS,
  STALE_NON_POST_TOOL_MS,
  POST_TOOL_HOOK_TOOLS,
  AUTO_DISCOVER_RECENCY_MS,
  WORKFLOW_PARENT_SCAN_WINDOW_MS,
  BRAIN_WORKFLOW_SCAN_TTL_MS,
  REGISTRY_TTL_MS,
  DEFAULT_COMPLETED_HOLD_MS,
  STALE_BG_TASK_TTL_MS,
  STALE_DAEMON_BG_TASK_TTL_MS,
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
  mergeChatRecords,
} from './progress-core.mjs';
import {
  MAX_TIMELINE_STEPS,
  UNSCOPED_CHAT_PROJECT_RU,
  UNSCOPED_CHAT_PROJECT_EN,
  UUID_PROJ_NAME_RE,
  sanitizeWorkspaceRoot,
  parseAntigravityWorktreePath,
  normalizeConversationId,
  isBrainOrTempWorkspacePath,
  extractProjectName,
  buildActiveProjectsSummary,
  buildFormattedProgressText,
  buildFormattedProgressTextEn,
  localizeProgressLabelToEn,
  localizeStepToEn,
  extractTopicLabelFromPrompt,
  assignChatNumber,
  resolveTranscriptPathForChat,
  truncateAtCleanBoundary,
  compactTechnicalStepLabel,
  formatTargetFilesCompact,
  inspectTranscriptTurnState,
  inspectWorkflowTaskLogs,
  buildDefaultStepsForGrade,
} from './progress-parsers.mjs';

export function dedupeAndNormalizeChatsMap(chatsObj = {}, registryObj = {}, brainDirs = null, now = Date.now()) {
  let mutated = false;
  const nextChats = {};

  for (const [rawKey, rawVal] of Object.entries(chatsObj || {})) {
    if (!rawVal || typeof rawVal !== 'object') {
      mutated = true;
      continue;
    }
    const cid = normalizeConversationId(rawKey || rawVal.conversationId || 'default');
    if (cid !== rawKey || rawVal.conversationId !== cid) mutated = true;

    const rawCleanWs = sanitizeWorkspaceRoot(rawVal.workspaceRoot || '');
    const wtMeta = parseAntigravityWorktreePath(rawCleanWs);
    const tPath = resolveTranscriptPathForChat(cid, rawVal.transcriptPath || '', brainDirs);
    const subMeta = tPath
      ? inspectSubagentTranscriptMeta(tPath)
      : { isSubagent: false, parentConversationId: '', agentKind: '', agentHint: '' };
    const isSub = Boolean(rawVal.isSubagent || subMeta.isSubagent || wtMeta?.parentCid);
    let parentCid = normalizeConversationId(subMeta.parentConversationId || wtMeta?.parentCid || rawVal.parentConversationId || '');
    if (parentCid === 'default' || parentCid === cid) parentCid = '';
    const wasPoisonedWs = Boolean(!wtMeta && rawCleanWs && isBrainOrTempWorkspacePath(rawCleanWs));
    const cleanWs = wasPoisonedWs ? '' : rawCleanWs;
    const parentProjHint = parentCid && chatsObj?.[parentCid]?.projectName ? String(chatsObj[parentCid].projectName) : '';
    const rawStoredProj = rawVal.projectName ? String(rawVal.projectName).trim().replace(/^["']+|["']+$/g, '') : '';
    const isPoisonedProj =
      !rawStoredProj ||
      rawStoredProj === cid ||
      rawStoredProj === 'default' ||
      UUID_PROJ_NAME_RE.test(rawStoredProj);
    const isUnscoped =
      !isSub &&
      !cleanWs &&
      (wasPoisonedWs || Boolean(rawVal.isUnscopedChat) || rawStoredProj === UNSCOPED_CHAT_PROJECT_RU);
    const cleanProj = wtMeta
      ? (parentProjHint || (!isPoisonedProj && rawStoredProj !== wtMeta.worktreeDir && rawStoredProj !== UNSCOPED_CHAT_PROJECT_RU ? rawStoredProj : '') || extractProjectName('', 'antigravity-model-router'))
      : (isUnscoped
          ? UNSCOPED_CHAT_PROJECT_RU
          : ((!isPoisonedProj && rawStoredProj !== UNSCOPED_CHAT_PROJECT_RU ? rawStoredProj : '') || extractProjectName(cleanWs)));
    const rawProjEn = String(rawVal.projectNameEn || '').trim();
    const cleanProjEn = isUnscoped
      ? UNSCOPED_CHAT_PROJECT_EN
      : (rawProjEn && rawProjEn !== UNSCOPED_CHAT_PROJECT_EN ? rawProjEn : cleanProj);
    if (
      cleanWs !== (rawVal.workspaceRoot || '') ||
      cleanProj !== (rawVal.projectName || '') ||
      cleanProjEn !== (rawVal.projectNameEn || '') ||
      Boolean(rawVal.isUnscopedChat) !== isUnscoped
    ) {
      mutated = true;
    }
    const nextAgentKind = subMeta.agentKind || rawVal.agentKind || (wtMeta ? 'swarm_worker' : (isSub ? 'subagent' : ''));
    const rawRole = String(rawVal.roleLabel || '').trim();
    const nextRoleLabel = (subMeta.agentHint && (!rawRole || rawRole === 'author'))
      ? String(subMeta.agentHint).trim()
      : (rawRole || String(subMeta.agentHint || '').trim());
    if (
      Boolean(rawVal.isSubagent) !== isSub ||
      (rawVal.parentConversationId || '') !== parentCid ||
      (rawVal.agentKind || '') !== nextAgentKind ||
      rawRole !== nextRoleLabel
    ) {
      mutated = true;
    }

    const normalizedEntry = {
      ...rawVal,
      conversationId: cid,
      workspaceRoot: cleanWs,
      projectName: cleanProj,
      projectNameEn: cleanProjEn,
      transcriptPath: tPath || rawVal.transcriptPath || '',
      stepTitle: sanitizeStepText(rawVal.stepTitle || ''),
      formattedText: sanitizeStepText(rawVal.formattedText || ''),
      isSubagent: isSub,
      parentConversationId: parentCid,
      agentKind: nextAgentKind,
      roleLabel: nextRoleLabel,
    };
    if (isUnscoped) {
      normalizedEntry.isUnscopedChat = true;
    } else {
      delete normalizedEntry.isUnscopedChat;
    }

    if (nextChats[cid]) {
      nextChats[cid] = mergeChatRecords(nextChats[cid], normalizedEntry);
      mutated = true;
    } else {
      nextChats[cid] = normalizedEntry;
    }
  }

  const nextReg = {};
  for (const [rawKey, regVal] of Object.entries(registryObj || {})) {
    if (!regVal || typeof regVal !== 'object') {
      mutated = true;
      continue;
    }
    if (now - Number(regVal.updatedAt || regVal.createdAt || 0) > REGISTRY_TTL_MS) {
      mutated = true;
      continue;
    }
    const cid = normalizeConversationId(rawKey);
    if (cid !== rawKey) mutated = true;
    if (nextChats[cid]?.isSubagent) {
      mutated = true;
      continue;
    }
    const rawRegProj = String(regVal.projectName || '').trim().replace(/^["']+|["']+$/g, '');
    const cleanProj = (UUID_PROJ_NAME_RE.test(rawRegProj) || rawRegProj === cid)
      ? (nextChats[cid]?.projectName || 'antigravity-model-router')
      : (rawRegProj || nextChats[cid]?.projectName || 'antigravity-model-router');
    if (cleanProj !== rawRegProj) mutated = true;
    if (nextReg[cid]) {
      const prevNum = Number.isInteger(nextReg[cid].chatNumber) ? nextReg[cid].chatNumber : 999;
      const curNum = Number.isInteger(regVal.chatNumber) ? regVal.chatNumber : 999;
      nextReg[cid] = {
        ...nextReg[cid],
        chatNumber: Math.min(prevNum, curNum) < 999 ? Math.min(prevNum, curNum) : 1,
        projectName: cleanProj || nextReg[cid].projectName,
        updatedAt: Math.max(Number(nextReg[cid].updatedAt || 0), Number(regVal.updatedAt || 0)),
      };
      mutated = true;
    } else {
      nextReg[cid] = {
        ...regVal,
        projectName: cleanProj,
      };
    }
    if (nextChats[cid] && !nextChats[cid].isSubagent && Number.isInteger(nextReg[cid].chatNumber)) {
      nextChats[cid].chatNumber = nextReg[cid].chatNumber;
    }
  }

  return { chatsMap: nextChats, registry: nextReg, mutated };
}

const VALID_BG_TASK_STATUSES = new Set(['running', 'done', 'error', 'cancelled']);
const VALID_BG_PROGRESS_MODES = new Set(['determinate', 'estimated', 'indeterminate', 'done', 'error', 'cancelled']);
const MAX_PUBLIC_BG_TASKS = 25;
const BG_DURATION_HISTORY_MAX_SIGNATURES = 80;
const BG_DURATION_HISTORY_MAX_SAMPLES = 7;
const BG_DURATION_HISTORY_MAX_IDS = 200;
const BG_DURATION_HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const BG_DURATION_MIN_MS = 2000;
const BG_DURATION_MAX_MS = 3600 * 1000;

function getBgDurationHistoryFile(cacheFile = '') {
  return cacheFile || join(ensureCacheDir(), 'bg-task-durations.json');
}

const UNSAFE_BG_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const _recordedBgDurationIdsByFile = new Map();

export function normalizeBgCommandSignature(commandPreview = '', label = '') {
  const raw = String(commandPreview || label || '').trim().toLowerCase();
  if (!raw) return '';
  const cleaned = raw
    .replace(/["'`]/g, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ')
    .replace(/[a-z]:\\[^\s]+/gi, (m) => m.split(/[\\/]/).pop() || '')
    .replace(/(?:^|\s)\/[^\s]+/g, (m) => ' ' + (m.trim().split('/').pop() || ''))
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const tokens = cleaned
    .split(' ')
    .filter((tok) => tok && !/^\d+(?:\.\d+)?$/.test(tok))
    .slice(0, 3);
  const sig = tokens.join(' ').slice(0, 64).trim();
  return !sig || UNSAFE_BG_KEYS.has(sig) ? '' : sig;
}

function readBgDurationStore(filePath) {
  const data = safeReadJsonSync(filePath, () => ({ entries: {}, recordedIds: [] }));
  const safeEntries = Object.create(null);
  if (data && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
    for (const [k, v] of Object.entries(data.entries)) {
      if (!UNSAFE_BG_KEYS.has(k)) safeEntries[k] = v;
    }
  }
  return {
    entries: safeEntries,
    recordedIds: Array.isArray(data?.recordedIds) ? data.recordedIds.map(String) : [],
  };
}

function trackRecordedBgId(filePath, taskId) {
  let set = _recordedBgDurationIdsByFile.get(filePath);
  if (!set) {
    set = new Set();
    _recordedBgDurationIdsByFile.set(filePath, set);
  }
  if (set.size > BG_DURATION_HISTORY_MAX_IDS * 2) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
  set.add(taskId);
}

export function recordBgTaskDurationSample(task = {}, opts = {}) {
  if (!task || typeof task !== 'object') return false;
  if (task.status !== 'done' || task.isDaemon) return false;
  const taskId = String(task.taskId || task.id || '').trim();
  const startedAt = Number(task.startedAt || 0);
  const updatedAt = Number(task.updatedAt || 0);
  if (!taskId || startedAt <= 0 || updatedAt <= startedAt) return false;
  const durationMs = Math.round(updatedAt - startedAt);
  if (durationMs < BG_DURATION_MIN_MS || durationMs > BG_DURATION_MAX_MS) return false;
  const sig = normalizeBgCommandSignature(task.commandPreview, task.label);
  if (!sig || UNSAFE_BG_KEYS.has(sig)) return false;

  const filePath = getBgDurationHistoryFile(opts.cacheFile || '');
  if (_recordedBgDurationIdsByFile.get(filePath)?.has(taskId)) {
    return false;
  }
  try {
    const preStore = readBgDurationStore(filePath);
    if (preStore.recordedIds.includes(taskId)) {
      trackRecordedBgId(filePath, taskId);
      return false;
    }
  } catch {}

  const now = Math.max(updatedAt, Number(opts.now || Date.now()));
  let recorded = false;
  try {
    updateJsonAtomicSync(
      filePath,
      () => ({ entries: {}, recordedIds: [] }),
      (prev) => {
        const store = {
          entries: prev?.entries && typeof prev.entries === 'object' && !Array.isArray(prev.entries) ? prev.entries : {},
          recordedIds: Array.isArray(prev?.recordedIds) ? prev.recordedIds : [],
        };
        if (store.recordedIds.includes(taskId)) {
          trackRecordedBgId(filePath, taskId);
          return prev || store;
        }

        const nextEntries = Object.create(null);
        for (const [k, v] of Object.entries(store.entries)) {
          if (UNSAFE_BG_KEYS.has(k) || !v || typeof v !== 'object' || !Array.isArray(v.samples)) continue;
          const upd = Number(v.updatedAt || 0);
          if (upd > 0 && now - upd > BG_DURATION_HISTORY_TTL_MS) continue;
          nextEntries[k] = {
            samples: v.samples.map((n) => Math.round(Number(n))).filter((n) => Number.isFinite(n) && n >= BG_DURATION_MIN_MS && n <= BG_DURATION_MAX_MS).slice(-BG_DURATION_HISTORY_MAX_SAMPLES),
            updatedAt: upd || now,
          };
        }
        const existing = Object.hasOwn(nextEntries, sig) ? nextEntries[sig] : { samples: [], updatedAt: now };
        existing.samples = [...existing.samples, durationMs].slice(-BG_DURATION_HISTORY_MAX_SAMPLES);
        existing.updatedAt = now;
        nextEntries[sig] = existing;

        const sortedKeys = Object.keys(nextEntries).sort((a, b) => (nextEntries[b].updatedAt || 0) - (nextEntries[a].updatedAt || 0));
        if (sortedKeys.length > BG_DURATION_HISTORY_MAX_SIGNATURES) {
          for (const dropKey of sortedKeys.slice(BG_DURATION_HISTORY_MAX_SIGNATURES)) {
            delete nextEntries[dropKey];
          }
        }

        const plainEntries = {};
        for (const k of Object.keys(nextEntries)) {
          if (!UNSAFE_BG_KEYS.has(k)) plainEntries[k] = nextEntries[k];
        }
        const nextIds = [...store.recordedIds.filter((id) => id !== taskId), taskId].slice(-BG_DURATION_HISTORY_MAX_IDS);
        recorded = true;
        return { entries: plainEntries, recordedIds: nextIds };
      },
      { maxWaitMs: 1200, staleLockMs: 3500 }
    );
    if (recorded) trackRecordedBgId(filePath, taskId);
  } catch {
    return false;
  }
  return recorded;
}

export function estimateBgTaskProgressFromHistory(task = {}, now = Date.now(), opts = {}) {
  if (!task || typeof task !== 'object') return null;
  if (task.status !== 'running' || task.isDaemon) return null;
  const startedAt = Number(task.startedAt || 0);
  const safeNow = Number(now || 0);
  if (startedAt <= 0 || safeNow < startedAt) return null;
  const sig = normalizeBgCommandSignature(task.commandPreview, task.label);
  if (!sig || UNSAFE_BG_KEYS.has(sig)) return null;

  const filePath = getBgDurationHistoryFile(opts.cacheFile || '');
  const store = readBgDurationStore(filePath);
  const entry = Object.hasOwn(store.entries, sig) ? store.entries[sig] : null;
  if (!entry || !Array.isArray(entry.samples) || entry.samples.length === 0) return null;
  const valid = entry.samples
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= BG_DURATION_MIN_MS && n <= BG_DURATION_MAX_MS)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  const expectedMs = valid.length % 2 === 1
    ? valid[mid]
    : Math.round((valid[mid - 1] + valid[mid]) / 2);
  if (expectedMs < BG_DURATION_MIN_MS) return null;

  const elapsedMs = safeNow - startedAt;
  if (elapsedMs < expectedMs) {
    return {
      progressMode: 'estimated',
      progressPct: clampInt(Math.round((elapsedMs / expectedMs) * 90), 4, 92, 4),
      etaSec: Math.max(1, Math.round((expectedMs - elapsedMs) / 1000)),
    };
  }
  return {
    progressMode: 'estimated',
    progressPct: Math.min(97, 92 + Math.floor((elapsedMs - expectedMs) / Math.max(5000, expectedMs * 0.5))),
    etaSec: null,
  };
}

export function normalizeBackgroundTasksList(
  rawList = [],
  {
    forceFinishRunning = false,
    forceCancelRunning = false,
    recordDurationSamples = false,
    now = 0,
    chatUpdatedAt = 0,
    staleBgTaskTtlMs = STALE_BG_TASK_TTL_MS,
    staleDaemonBgTaskTtlMs = STALE_DAEMON_BG_TASK_TTL_MS,
  } = {}
) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  const safeNow = Math.max(0, Number(now || 0));
  const safeChatUpdated = Math.max(0, Number(chatUpdatedAt || 0));
  for (const item of rawList.slice(0, MAX_PUBLIC_BG_TASKS)) {
    if (!item || typeof item !== 'object') continue;
    const taskId = String(item.taskId || item.id || '').trim();
    if (!taskId) continue;
    const isDaemon = Boolean(item.isDaemon);
    const startedAt = Math.max(0, Math.round(Number(item.startedAt || 0)));
    const updatedAt = Math.max(0, Math.round(Number(item.updatedAt || 0)));
    let status = VALID_BG_TASK_STATUSES.has(item.status) ? item.status : 'done';
    if (forceCancelRunning && status === 'running') {
      status = 'cancelled';
    } else if (forceFinishRunning && status === 'running') {
      status = 'done';
    } else if (safeNow > 0 && status === 'running') {
      const bgLastTs = Math.max(updatedAt, startedAt);
      const effectiveTs = isDaemon ? Math.max(bgLastTs, safeChatUpdated) : bgLastTs;
      const maxAgeMs = isDaemon ? staleDaemonBgTaskTtlMs : staleBgTaskTtlMs;
      if (effectiveTs > 0 && (safeNow - effectiveTs) > maxAgeMs) {
        status = 'cancelled';
      }
    }
    const stripQ = (s) => String(s || '').trim().replace(/^["']+/, '').replace(/["']+$/, '').trim();
    const label = stripQ(sanitizeStepText(item.label || item.description || 'Фоновая задача')).slice(0, 120) || 'Фоновая задача';
    const labelEn = stripQ(sanitizeStepText(item.labelEn || localizeProgressLabelToEn(label))).slice(0, 120) || 'Background task';
    const commandPreview = stripQ(String(item.commandPreview || '').replace(/\s+/g, ' ')).slice(0, 120);
    const progressText = stripQ(sanitizeStepText(item.progressText || '')).slice(0, 80);

    const rawPct = item.progressPct;
    const hasRawPct = typeof rawPct === 'number' && Number.isFinite(rawPct);
    const rawMode = VALID_BG_PROGRESS_MODES.has(item.progressMode) ? item.progressMode : '';
    const rawEta = item.etaSec;
    const hasRawEta = typeof rawEta === 'number' && Number.isFinite(rawEta) && rawEta > 0;

    let progressMode = 'indeterminate';
    let progressPct = null;
    let etaSec = null;

    if (status === 'done') {
      progressMode = 'done';
      progressPct = 100;
      if (recordDurationSamples && !isDaemon && startedAt > 0 && updatedAt > startedAt) {
        try {
          recordBgTaskDurationSample({ taskId, commandPreview, label, status, isDaemon, startedAt, updatedAt });
        } catch {}
      }
    } else if (status === 'error') {
      progressMode = 'error';
      progressPct = hasRawPct ? clampInt(rawPct, 0, 100, 100) : 100;
    } else if (status === 'cancelled') {
      progressMode = 'cancelled';
      progressPct = hasRawPct ? clampInt(rawPct, 0, 99, 0) : 0;
    } else if (isDaemon) {
      progressMode = 'indeterminate';
    } else if (rawMode === 'determinate' || (!rawMode && hasRawPct)) {
      progressMode = 'determinate';
      progressPct = clampInt(rawPct, 0, 99, 0);
      etaSec = hasRawEta ? Math.min(86400, Math.round(rawEta)) : null;
    } else if (rawMode === 'estimated' && hasRawPct) {
      progressMode = 'estimated';
      progressPct = clampInt(rawPct, 0, 97, 4);
      etaSec = hasRawEta ? Math.min(86400, Math.round(rawEta)) : null;
    } else if (safeNow > 0 && startedAt > 0) {
      const est = estimateBgTaskProgressFromHistory({ commandPreview, label, status, isDaemon, startedAt }, safeNow);
      if (est) {
        progressMode = est.progressMode;
        progressPct = est.progressPct;
        etaSec = est.etaSec;
      }
    }

    out.push({
      id: taskId,
      taskId,
      label,
      labelEn,
      commandPreview,
      status,
      isDaemon,
      startedAt,
      updatedAt,
      progressPct,
      progressMode,
      etaSec,
      progressText,
    });
  }
  return out;
}

export function filterVisibleBackgroundTasks(
  rawList = [],
  {
    now = Date.now(),
    completedHoldMs = DEFAULT_COMPLETED_HOLD_MS,
    chatUpdatedAt = 0,
    staleBgTaskTtlMs = STALE_BG_TASK_TTL_MS,
    staleDaemonBgTaskTtlMs = STALE_DAEMON_BG_TASK_TTL_MS,
  } = {}
) {
  const list = normalizeBackgroundTasksList(rawList, {
    now,
    chatUpdatedAt,
    staleBgTaskTtlMs,
    staleDaemonBgTaskTtlMs,
  });
  if (list.length === 0) return [];
  const holdMs = Math.max(0, Number(completedHoldMs ?? DEFAULT_COMPLETED_HOLD_MS));
  return list.filter((t) => {
    if (t.status === 'running') return true;
    return t.updatedAt > 0 && (now - t.updatedAt) < holdMs;
  });
}

export function buildBackgroundTasksSig(list = [], totalCount = 0) {
  const head = Array.isArray(list)
    ? list.map((t) => `${t.taskId}:${t.status}:${t.updatedAt}:${t.label}:${t.progressMode || ''}:${t.progressPct ?? ''}:${t.etaSec ?? ''}:${t.progressText || ''}`).join('|')
    : '';
  return `${Math.max(0, Number(totalCount || 0))}::${head}`;
}

export function syncChatBackgroundTasksFromTranscript(chat, tInfo, { forceFinishRunning = false, now = 0 } = {}) {
  if (!chat || !tInfo || !tInfo.exists || !Array.isArray(tInfo.backgroundTasks)) return false;
  const nextList = normalizeBackgroundTasksList(tInfo.backgroundTasks, {
    forceFinishRunning,
    recordDurationSamples: true,
    now,
    chatUpdatedAt: Number(tInfo.mtimeMs || chat.updatedAt || 0),
  });
  const nextTotal = Math.max(nextList.length, Math.round(Number(tInfo.backgroundTasksTotalCount || 0)));
  const prevSig = buildBackgroundTasksSig(chat.backgroundTasks, chat.backgroundTasksTotalCount);
  const nextSig = buildBackgroundTasksSig(nextList, nextTotal);
  if (prevSig === nextSig) return false;
  chat.backgroundTasks = nextList;
  chat.backgroundTasksTotalCount = nextTotal;
  return true;
}

export function buildPublicSubagentView(sub, idx) {
  const subNum = idx + 1;
  const isSwarm = sub.agentKind === 'swarm_worker';
  const subagentBadge = isSwarm ? `Рой #${subNum}` : `Агент #${subNum}`;
  const subagentBadgeEn = isSwarm ? `Swarm #${subNum}` : `Agent #${subNum}`;
  const roleLabel = String(sub.roleLabel || '').trim();
  const roleLabelEn = localizeProgressLabelToEn(sub.roleLabelEn || roleLabel);
  const stepTitle = sanitizeStepText(sub.stepTitle || '');
  const stepTitleEn = localizeProgressLabelToEn(sub.stepTitleEn || stepTitle);
  const stageLabel = sub.stageLabel || '';
  const stageLabelEn = localizeProgressLabelToEn(sub.stageLabelEn || stageLabel);
  const formattedText = sanitizeStepText(sub.formattedText || buildFormattedProgressText(sub));
  const formattedTextEn = sanitizeStepText(
    sub.formattedTextEn || buildFormattedProgressTextEn({ ...sub, stepTitle, stepTitleEn })
  );
  return {
    conversationId: sub.conversationId || `sub-${subNum}`,
    parentConversationId: sub.parentConversationId || '',
    subagentNumber: subNum,
    subagentBadge,
    subagentBadgeEn,
    roleLabel,
    roleLabelEn,
    displayHeader: roleLabel ? `${subagentBadge} · ${roleLabel}` : subagentBadge,
    displayHeaderEn: roleLabelEn ? `${subagentBadgeEn} · ${roleLabelEn}` : subagentBadgeEn,
    agentKind: sub.agentKind || 'subagent',
    projectName: sub.projectName || 'antigravity-model-router',
    status: sub.status || 'running',
    currentStep: clampInt(sub.currentStep, 0, 20, 0),
    totalSteps: clampInt(sub.totalSteps, 0, 20, 0),
    percent: clampInt(sub.percent, 0, 100, 0),
    stepTitle,
    stepTitleEn,
    stageLabel,
    stageLabelEn,
    formattedText,
    formattedTextEn,
    completedAt: sub.completedAt || 0,
    startedAt: sub.startedAt || 0,
    updatedAt: sub.updatedAt || 0,
  };
}

export function buildPublicChatView(chat, subagents = [], { now = Date.now(), completedHoldMs = DEFAULT_COMPLETED_HOLD_MS } = {}) {
  const num = clampInt(chat.chatNumber, 1, 99, 1);
  const chatLabel = `Чат #${num}`;
  const chatLabelEn = `Chat #${num}`;
  const topic = String(chat.topicLabel || '').trim();
  const subs = Array.isArray(subagents) ? subagents : [];
  const runningSubagentsCount = subs.filter((s) => s && (s.status === 'running' || s.status === 'waiting_user')).length;
  const visibleBgTasks = filterVisibleBackgroundTasks(chat.backgroundTasks, {
    now,
    completedHoldMs,
    chatUpdatedAt: Number(chat.updatedAt || 0),
  });
  const runningBgCount = visibleBgTasks.filter((t) => t.status === 'running').length;
  const hasLegacyRunningBg = Boolean(chat.hasRunningBackgroundTask) && (!Array.isArray(chat.backgroundTasks) || chat.backgroundTasks.length === 0);
  const effectiveRunningBgCount = runningBgCount > 0
    ? runningBgCount
    : (hasLegacyRunningBg ? Math.max(0, Math.round(Number(chat.backgroundTasksCount || 0))) : 0);
  const stepTitle = sanitizeStepText(chat.stepTitle || '');
  const isWaitingEn = (v) => /^Waiting for tasks?$/i.test(String(v || '').trim());
  const rawStepTitleEn = chat.status !== 'idle' && isWaitingEn(chat.stepTitleEn) ? '' : chat.stepTitleEn;
  const rawStageLabelEn = chat.status !== 'idle' && isWaitingEn(chat.stageLabelEn) ? '' : chat.stageLabelEn;
  const rawFormattedTextEn = chat.status !== 'idle' && isWaitingEn(chat.formattedTextEn) ? '' : chat.formattedTextEn;
  const stepTitleEn = localizeProgressLabelToEn(rawStepTitleEn || stepTitle);
  const stageLabel = chat.stageLabel || '';
  const stageLabelEn = localizeProgressLabelToEn(rawStageLabelEn || stageLabel);
  const formattedText = sanitizeStepText(chat.formattedText || buildFormattedProgressText(chat));
  const formattedTextEn = sanitizeStepText(
    rawFormattedTextEn || buildFormattedProgressTextEn({ ...chat, stepTitle, stepTitleEn })
  );
  return {
    conversationId: chat.conversationId || 'default',
    chatNumber: num,
    chatLabel,
    chatLabelEn,
    displayHeader: topic ? `${chatLabel} · ${topic}` : chatLabel,
    displayHeaderEn: topic ? `${chatLabelEn} · ${topic}` : chatLabelEn,
    topicLabel: topic,
    projectName: chat.projectName || (chat.isUnscopedChat ? UNSCOPED_CHAT_PROJECT_RU : 'antigravity-model-router'),
    projectNameEn: chat.projectNameEn || (chat.isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : (chat.projectName || 'antigravity-model-router')),
    ...(chat.isUnscopedChat || (!chat.workspaceRoot && chat.projectName === UNSCOPED_CHAT_PROJECT_RU) ? { isUnscopedChat: true } : {}),
    workspaceRoot: chat.workspaceRoot || '',
    status: chat.status || 'running',
    grade: chat.grade || 'M',
    currentStep: clampInt(chat.currentStep, 0, MAX_TIMELINE_STEPS, 0),
    totalSteps: clampInt(chat.totalSteps, 0, MAX_TIMELINE_STEPS, 0),
    percent: clampInt(chat.percent, 0, 100, 0),
    stepTitle,
    stepTitleEn,
    stageLabel,
    stageLabelEn,
    formattedText,
    formattedTextEn,
    steps: Array.isArray(chat.steps) ? chat.steps.map(localizeStepToEn) : [],
    activeSkills: Array.isArray(chat.activeSkills) ? chat.activeSkills.slice(0, 6) : [],
    ramSavedTokens: Math.max(0, Math.round(Number(chat.ramSavedTokens || 0))),
    subagents: subs,
    subagentsCount: subs.length,
    runningSubagentsCount,
    hasRunningBackgroundTask: effectiveRunningBgCount > 0,
    backgroundTasksCount: effectiveRunningBgCount,
    backgroundTasks: visibleBgTasks,
    backgroundTasksTotalCount: visibleBgTasks.length,
    completedAt: chat.completedAt || 0,
    startedAt: chat.startedAt || 0,
    updatedAt: chat.updatedAt || 0,
  };
}

export function findSpawnedParentInChatsMap(chatsMap, subCid) {
  const targetCid = normalizeConversationId(subCid);
  if (!targetCid || targetCid === 'default') return null;
  let best = null;
  for (const [key, c] of Object.entries(chatsMap || {})) {
    if (!c || typeof c !== 'object' || c.isSubagent) continue;
    const parentCid = normalizeConversationId(c.conversationId || key || '');
    if (!parentCid || parentCid === 'default' || parentCid === targetCid) continue;
    const roles = c.spawnedSubagentRoles;
    if (!roles || typeof roles !== 'object') continue;
    let matched = false;
    let roleLabel = '';
    if (Object.hasOwn(roles, targetCid)) {
      matched = true;
      roleLabel = String(roles[targetCid] || '').trim();
    } else {
      for (const [rawSubKey, rawRole] of Object.entries(roles)) {
        if (normalizeConversationId(rawSubKey) === targetCid) {
          matched = true;
          roleLabel = String(rawRole || '').trim();
          break;
        }
      }
    }
    if (!matched) continue;
    const isActive = c.status === 'running' || c.status === 'waiting_user' ? 1 : 0;
    const updatedAt = Number(c.updatedAt || c.startedAt || 0);
    if (
      !best ||
      isActive > best.isActive ||
      (isActive === best.isActive && updatedAt > best.updatedAt)
    ) {
      best = { parentCid, parentChat: c, roleLabel, isActive, updatedAt };
    }
  }
  return best ? { parentCid: best.parentCid, parentChat: best.parentChat, roleLabel: best.roleLabel } : null;
}

export function refreshWorkflowParentRolesInChatsMap(
  chatsMap = {},
  {
    brainDirs = null,
    targetSubCids = [],
    alreadyScannedCids = null,
    now = Date.now(),
    hostBootAt = 0,
    state = null,
  } = {}
) {
  let mutated = false;
  const targets = new Set(
    (Array.isArray(targetSubCids) ? targetSubCids : [])
      .map((id) => normalizeConversationId(id))
      .filter((id) => id && id !== 'default')
  );
  const checkedParents = new Set();

  const mergeRolesIntoParent = (parentCid, pPath, rolesByCid) => {
    const entries = Object.entries(rolesByCid || {});
    if (entries.length === 0) return false;
    let changed = false;
    let parentChat = chatsMap[parentCid];
    if (!parentChat || typeof parentChat !== 'object') {
      parentChat = {
        conversationId: parentCid,
        isSubagent: false,
        parentConversationId: '',
        transcriptPath: pPath,
        status: 'idle',
        spawnedSubagentRoles: {},
        updatedAt: now,
      };
      chatsMap[parentCid] = parentChat;
      changed = true;
    }
    if (!parentChat.spawnedSubagentRoles || typeof parentChat.spawnedSubagentRoles !== 'object') {
      parentChat.spawnedSubagentRoles = {};
    }
    for (const [rawSubCid, wfRole] of entries) {
      const subCid = normalizeConversationId(rawSubCid);
      if (!subCid || subCid === 'default' || subCid === parentCid || !wfRole) continue;
      if (parentChat.spawnedSubagentRoles[subCid] !== wfRole) {
        parentChat.spawnedSubagentRoles[subCid] = wfRole;
        changed = true;
      }
    }
    return changed;
  };

  for (const [key, c] of Object.entries(chatsMap || {})) {
    if (!c || typeof c !== 'object' || c.isSubagent) continue;
    const parentCid = normalizeConversationId(c.conversationId || key || '');
    if (!parentCid || parentCid === 'default' || targets.has(parentCid)) continue;
    checkedParents.add(parentCid);
    if (alreadyScannedCids && alreadyScannedCids.has(parentCid)) continue;
    const pPath = resolveTranscriptPathForChat(parentCid, c.transcriptPath || '', brainDirs);
    if (!pPath) continue;
    const wfInfo = inspectWorkflowTaskLogs(pPath);
    if (!wfInfo.hasWorkflowLogs) continue;
    if (hostBootAt > 0 && wfInfo.latestWorkflowMtimeMs > 0 && wfInfo.latestWorkflowMtimeMs < hostBootAt) continue;
    if (mergeRolesIntoParent(parentCid, pPath, wfInfo.rolesByCid)) {
      mutated = true;
    }
  }

  // Fallback: if any target active non-subagent CID is still unlinked, check brainDirs for parents with tasks/*.log
  const unmatchedTargets = new Set();
  for (const tCid of targets) {
    if (!findSpawnedParentInChatsMap(chatsMap, tCid)) {
      unmatchedTargets.add(tCid);
    }
  }
  const isExplicitBrainDirs = Array.isArray(brainDirs) && brainDirs.length > 0;
  const canScanBrain = Array.isArray(brainDirs)
    ? brainDirs.length > 0
    : !process.env.NODE_TEST_CONTEXT;
  if (unmatchedTargets.size > 0 && canScanBrain) {
    const scanRoots = isExplicitBrainDirs
      ? brainDirs
      : ['antigravity', 'antigravity-ide', 'antigravity-cli'].map((d) => join(homedir(), '.gemini', d, 'brain'));

    const inspectCandidateParent = (parentCid, pPath) => {
      if (!parentCid || parentCid === 'default' || checkedParents.has(parentCid) || targets.has(parentCid)) return;
      if (!existsSync(pPath)) return;
      checkedParents.add(parentCid);
      const wfInfo = inspectWorkflowTaskLogs(pPath);
      if (!wfInfo.hasWorkflowLogs) return;
      if (hostBootAt > 0 && wfInfo.latestWorkflowMtimeMs > 0 && wfInfo.latestWorkflowMtimeMs < hostBootAt) return;
      const hitsTarget = Object.keys(wfInfo.rolesByCid || {}).some((k) => unmatchedTargets.has(normalizeConversationId(k)));
      if (!hitsTarget) return;
      if (mergeRolesIntoParent(parentCid, pPath, wfInfo.rolesByCid)) {
        mutated = true;
      }
      for (const k of Object.keys(wfInfo.rolesByCid || {})) {
        unmatchedTargets.delete(normalizeConversationId(k));
      }
    };

    if (!isExplicitBrainDirs) {
      const currentRootMtimes = {};
      for (const bRoot of scanRoots) {
        try {
          currentRootMtimes[bRoot] = statSync(bRoot).mtimeMs || 0;
        } catch {
          currentRootMtimes[bRoot] = 0;
        }
      }
      const prevScan = state && typeof state.brainWorkflowScan === 'object' ? state.brainWorkflowScan : null;
      const rootsUnchanged = Boolean(
        prevScan &&
        Number(prevScan.checkedAt || 0) > 0 &&
        (now - Number(prevScan.checkedAt || 0)) < BRAIN_WORKFLOW_SCAN_TTL_MS &&
        scanRoots.every((r) => Number(prevScan.rootMtimes?.[r] || 0) === Number(currentRootMtimes[r] || 0))
      );

      if (rootsUnchanged) {
        const cachedParents = Array.isArray(prevScan.recentTaskParents) ? prevScan.recentTaskParents : [];
        for (const item of cachedParents) {
          if (!item || !item.parentCid || !item.pPath) continue;
          inspectCandidateParent(item.parentCid, item.pPath);
          if (unmatchedTargets.size === 0) break;
        }
      } else {
        const tasksCutoff = hostBootAt > 0 ? hostBootAt : (now - WORKFLOW_PARENT_SCAN_WINDOW_MS);
        const recentTaskParents = [];
        for (const bRoot of scanRoots) {
          if (!currentRootMtimes[bRoot]) continue;
          let entries = [];
          try {
            entries = readdirSync(bRoot, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const d of entries) {
            if (!d.isDirectory()) continue;
            const parentCid = normalizeConversationId(d.name);
            if (!parentCid || parentCid === 'default' || checkedParents.has(parentCid) || targets.has(parentCid)) continue;
            const tasksDir = join(bRoot, d.name, '.system_generated', 'tasks');
            let tasksStat = null;
            try {
              tasksStat = statSync(tasksDir);
            } catch {
              continue;
            }
            if ((tasksStat.mtimeMs || 0) < tasksCutoff) continue;
            const pPath = join(bRoot, d.name, '.system_generated', 'logs', 'transcript.jsonl');
            if (!existsSync(pPath)) continue;
            if (recentTaskParents.length < 32) {
              recentTaskParents.push({ parentCid, pPath });
            }
            if (unmatchedTargets.size > 0) {
              inspectCandidateParent(parentCid, pPath);
            }
          }
        }
        if (state && typeof state === 'object') {
          state.brainWorkflowScan = {
            checkedAt: now,
            rootMtimes: currentRootMtimes,
            recentTaskParents,
          };
        }
      }
    } else {
      for (const bRoot of scanRoots) {
        if (!existsSync(bRoot)) continue;
        let entries = [];
        try {
          entries = readdirSync(bRoot, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const d of entries) {
          if (!d.isDirectory()) continue;
          const parentCid = normalizeConversationId(d.name);
          if (!parentCid || parentCid === 'default' || checkedParents.has(parentCid) || targets.has(parentCid)) continue;
          const tasksDir = join(bRoot, d.name, '.system_generated', 'tasks');
          if (!existsSync(tasksDir)) continue;
          const pPath = join(bRoot, d.name, '.system_generated', 'logs', 'transcript.jsonl');
          inspectCandidateParent(parentCid, pPath);
          if (unmatchedTargets.size === 0) break;
        }
        if (unmatchedTargets.size === 0) break;
      }
    }
  }

  return mutated;
}

export function reconcileSpawnedSubagentChats(chatsMap = {}, state = {}, activeEntries = []) {
  let mutated = false;
  for (const [cid, chat] of Object.entries(chatsMap || {})) {
    if (!chat || typeof chat !== 'object') continue;
    const match = findSpawnedParentInChatsMap(chatsMap, cid);
    if (!match) continue;
    const nextRole = (match.roleLabel && (!chat.roleLabel || chat.roleLabel === 'author'))
      ? match.roleLabel
      : (chat.roleLabel || match.roleLabel || '');
    if (!chat.isSubagent || chat.parentConversationId !== match.parentCid || nextRole !== (chat.roleLabel || '')) {
      chat.isSubagent = true;
      chat.parentConversationId = match.parentCid;
      chat.agentKind = chat.agentKind || 'subagent';
      if (nextRole) chat.roleLabel = nextRole;
      chat.topicLabel = '';
      if (chat.isUnscopedChat && match.parentChat) {
        delete chat.isUnscopedChat;
        if (!chat.workspaceRoot && match.parentChat.workspaceRoot) {
          chat.workspaceRoot = match.parentChat.workspaceRoot;
        }
        if (match.parentChat.projectName) {
          chat.projectName = match.parentChat.projectName;
          chat.projectNameEn = match.parentChat.projectNameEn || match.parentChat.projectName;
        }
      }
      mutated = true;
    }
    if (state?.chatRegistry && Object.hasOwn(state.chatRegistry, cid)) {
      delete state.chatRegistry[cid];
      mutated = true;
    }
  }
  if (Array.isArray(activeEntries)) {
    for (let i = 0; i < activeEntries.length; i++) {
      const entry = activeEntries[i];
      if (!entry || typeof entry !== 'object') continue;
      const cid = normalizeConversationId(entry.conversationId || '');
      const canonical = chatsMap[cid];
      if (canonical && canonical !== entry && canonical.isSubagent) {
        activeEntries[i] = canonical;
      }
    }
  }
  return mutated;
}

export function groupVisibleChatsWithSubagents({
  activeEntries = [],
  chatsMap = {},
  state = {},
  defaultProj = 'antigravity-model-router',
  workspaceRoot = '',
  brainDirs = null,
  now = Date.now(),
  completedHoldMs = DEFAULT_COMPLETED_HOLD_MS,
} = {}) {
  const mainById = new Map();
  const subEntries = [];
  const roleHintsBySubCid = {};

  for (const c of Object.values(chatsMap || {})) {
    if (c && !c.isSubagent && c.spawnedSubagentRoles && typeof c.spawnedSubagentRoles === 'object') {
      Object.assign(roleHintsBySubCid, c.spawnedSubagentRoles);
    }
  }

  for (const item of activeEntries) {
    if (!item) continue;
    if (item.isSubagent) {
      subEntries.push(item);
    } else {
      mainById.set(item.conversationId, item);
    }
  }

  if (subEntries.length === 0) {
    return Array.from(mainById.values()).map((c) => buildPublicChatView(c, [], { now, completedHoldMs }));
  }

  const resolveRootParentCid = (sub) => {
    let cur = normalizeConversationId(sub.parentConversationId || '');
    const isDemoSub = Boolean(sub.isDemo || String(sub.conversationId || '').startsWith('demo-'));
    const hasDemoDefaultParent = Boolean(mainById.has('default') || chatsMap.default?.isDemo);
    if (!cur || (cur === 'default' && !(isDemoSub && hasDemoDefaultParent)) || cur === sub.conversationId) return '';
    const visited = new Set([sub.conversationId]);
    let depth = 0;
    while (cur && depth < 16 && !visited.has(cur)) {
      visited.add(cur);
      const node = chatsMap[cur];
      if (node && node.isSubagent && node.parentConversationId) {
        const nextP = normalizeConversationId(node.parentConversationId);
        if (nextP && (nextP !== 'default' || (isDemoSub && hasDemoDefaultParent)) && nextP !== cur) {
          cur = nextP;
          depth += 1;
          continue;
        }
      }
      break;
    }
    return cur;
  };

  const subsByParent = new Map();
  const attachSub = (parentId, sub) => {
    if (!subsByParent.has(parentId)) subsByParent.set(parentId, []);
    subsByParent.get(parentId).push(sub);
  };

  for (const rawSub of subEntries) {
    const sub = {
      ...rawSub,
      roleLabel: roleHintsBySubCid[rawSub.conversationId] || rawSub.roleLabel || '',
    };
    const rootPid = resolveRootParentCid(sub);

    if (rootPid && mainById.has(rootPid)) {
      attachSub(rootPid, sub);
      continue;
    }

    if (rootPid) {
      const storedParent = chatsMap[rootPid];
      const parentTPath = resolveTranscriptPathForChat(rootPid, storedParent?.transcriptPath || '', brainDirs);
      const parentSubMeta = parentTPath ? inspectSubagentTranscriptMeta(parentTPath) : { isSubagent: false };
      if ((storedParent && !storedParent.isSubagent) || (parentTPath && !parentSubMeta.isSubagent)) {
        const tInfo = parentTPath ? inspectTranscriptTurnState(parentTPath, now) : { exists: false };
        if (tInfo.spawnedSubagentRoles && typeof tInfo.spawnedSubagentRoles === 'object') {
          Object.assign(roleHintsBySubCid, tInfo.spawnedSubagentRoles);
          if (!sub.roleLabel && roleHintsBySubCid[sub.conversationId]) {
            sub.roleLabel = roleHintsBySubCid[sub.conversationId];
          }
        }
        const pickSafeWs = (...cands) => {
          for (const cand of cands) {
            const clean = sanitizeWorkspaceRoot(cand || '');
            if (clean && !isBrainOrTempWorkspacePath(clean)) return clean;
          }
          return '';
        };
        const isParentUnscoped = Boolean(
          storedParent?.isUnscopedChat === true ||
          storedParent?.projectName === UNSCOPED_CHAT_PROJECT_RU
        );
        const pWs = isParentUnscoped
          ? pickSafeWs(storedParent?.workspaceRoot, tInfo.detectedWorkspace)
          : pickSafeWs(storedParent?.workspaceRoot, tInfo.detectedWorkspace, sub.workspaceRoot, workspaceRoot);
        const pProj = isParentUnscoped && !pWs
          ? UNSCOPED_CHAT_PROJECT_RU
          : (storedParent?.projectName || extractProjectName(pWs, sub.projectName || defaultProj));
        const { chatNumber, registry } = assignChatNumber(state.chatRegistry, rootPid, pProj, now);
        state.chatRegistry = registry;
        const baseSteps = Array.isArray(storedParent?.steps) && storedParent.steps.length > 0
          ? storedParent.steps
          : buildDefaultStepsForGrade(storedParent?.grade || 'L', false);
        const curStep = Math.max(1, clampInt(storedParent?.currentStep || 2, 1, baseSteps.length, 2));
        const curPct = Math.min(MAX_RUNNING_PERCENT, Math.max(Number(storedParent?.percent || 0), 44));
        const pTitle = storedParent?.status === 'running' && storedParent?.stepTitle
          ? storedParent.stepTitle
          : 'Параллельная работа субагентов';
        const hydratedParent = clearStaleEnLabels({
          ...(storedParent || {}),
          conversationId: rootPid,
          chatNumber,
          topicLabel: storedParent?.topicLabel || extractTopicLabelFromPrompt(tInfo.lastUserPrompt || '') || '',
          projectName: pProj,
          projectNameEn: isParentUnscoped && !pWs ? UNSCOPED_CHAT_PROJECT_EN : pProj,
          ...(isParentUnscoped && !pWs ? { isUnscopedChat: true } : {}),
          workspaceRoot: pWs,
          transcriptPath: parentTPath || storedParent?.transcriptPath || '',
          isSubagent: false,
          status: storedParent?.status === 'waiting_user' ? 'waiting_user' : 'running',
          grade: storedParent?.grade || 'L',
          currentStep: curStep,
          totalSteps: baseSteps.length,
          percent: curPct,
          stepTitle: pTitle,
          stageLabel: `Этап ${curStep} из ${baseSteps.length}`,
          formattedText: buildFormattedProgressText({ status: 'running', currentStep: curStep, totalSteps: baseSteps.length, stepTitle: pTitle }),
          steps: syncStepsArray(baseSteps, curStep, 'running'),
          updatedAt: storedParent?.updatedAt || now,
        });
        if (!chatsMap[rootPid]) {
          chatsMap[rootPid] = { ...hydratedParent, status: 'idle', completedAt: 0 };
        }
        mainById.set(rootPid, hydratedParent);
        attachSub(rootPid, sub);
        continue;
      }
    }

    // Fallback for Swarm workers or synthetic subagents without explicit parent transcript on disk
    let matchedMain = null;
    for (const m of mainById.values()) {
      if (m.projectName === sub.projectName) {
        matchedMain = m;
        if (m.status === 'running' || m.status === 'waiting_user') break;
      }
    }
    if (!matchedMain && mainById.size === 1) {
      matchedMain = mainById.values().next().value;
    }
    if (!matchedMain) {
      const synthPid = rootPid || `main-${sub.projectName || defaultProj}`;
      const { chatNumber, registry } = assignChatNumber(state.chatRegistry, synthPid, sub.projectName || defaultProj, now);
      state.chatRegistry = registry;
      const baseSteps = buildDefaultStepsForGrade('L', false);
      matchedMain = {
        conversationId: synthPid,
        chatNumber,
        topicLabel: '',
        projectName: sub.projectName || defaultProj,
        workspaceRoot: sub.workspaceRoot || workspaceRoot || '',
        isSubagent: false,
        status: 'running',
        grade: 'L',
        currentStep: 2,
        totalSteps: baseSteps.length,
        percent: 48,
        stepTitle: 'Параллельная работа субагентов',
        stageLabel: `Этап 2 из ${baseSteps.length}`,
        formattedText: buildFormattedProgressText({ status: 'running', currentStep: 2, totalSteps: baseSteps.length, stepTitle: 'Параллельная работа субагентов' }),
        steps: syncStepsArray(baseSteps, 2, 'running'),
        updatedAt: now,
      };
      mainById.set(synthPid, matchedMain);
    }
    attachSub(matchedMain.conversationId, sub);
  }

  const out = [];
  for (const mainChat of mainById.values()) {
    const rawSubs = subsByParent.get(mainChat.conversationId) || [];
    rawSubs.sort((a, b) => {
      const diff = Number(a.startedAt || 0) - Number(b.startedAt || 0);
      if (diff !== 0) return diff;
      return String(a.conversationId || '').localeCompare(String(b.conversationId || ''));
    });
    const publicSubs = rawSubs.map((s, idx) => buildPublicSubagentView(s, idx));
    out.push(buildPublicChatView(mainChat, publicSubs, { now, completedHoldMs }));
  }
  return out;
}

export function applyTranscriptLiveSignalsToChat(chat, tInfo) {
  if (!chat || !tInfo || !tInfo.exists) return false;
  let changed = false;

  if (Array.isArray(tInfo.activeSkills) && tInfo.activeSkills.length > 0) {
    const curSkills = Array.isArray(chat.activeSkills) ? chat.activeSkills : [];
    const mergedSkills = Array.from(new Set([...curSkills, ...tInfo.activeSkills])).slice(0, 6);
    if (mergedSkills.length !== curSkills.length) {
      chat.activeSkills = mergedSkills;
      changed = true;
    }
  }
  if (Number(tInfo.ramSavedTokens || 0) > Number(chat.ramSavedTokens || 0)) {
    chat.ramSavedTokens = Number(tInfo.ramSavedTokens);
    changed = true;
  }

  if (Array.isArray(tInfo.checklistSteps) && tInfo.checklistSteps.length > 0) {
    const nextSig = buildChecklistSignature(tInfo.checklistSteps);
    if (chat.checklistSignature !== nextSig || !chat.checklistStepsApplied) {
      const nextOps = chat.checklistSignature === nextSig ? Number(chat.checklistStepOps || 0) : 0;
      const calc = computeChecklistProgress(tInfo.checklistSteps, nextOps);
      chat.steps = tInfo.checklistSteps.map((s, i) => ({ ...s, index: i + 1 }));
      chat.totalSteps = calc.totalSteps;
      chat.currentStep = calc.currentStep;
      chat.highWaterStep = calc.currentStep;
      chat.percent = calc.percent;
      chat.highWaterPercent = calc.percent;
      chat.checklistStepsApplied = true;
      chat.checklistSignature = nextSig;
      chat.checklistStepOps = nextOps;
      chat.stageLabel = `Этап ${calc.currentStep} из ${calc.totalSteps}`;
      if (!chat.inFlightTool && chat.steps[calc.currentStep - 1]?.title) {
        chat.stepTitle = chat.steps[calc.currentStep - 1].title;
        chat.formattedText = buildFormattedProgressText(chat);
        clearStaleEnLabels(chat);
      }
      return true;
    }
    return changed;
  }

  if (chat.checklistStepsApplied) {
    return changed;
  }

  if (Array.isArray(tInfo.extractedPlanSteps) && tInfo.extractedPlanSteps.length >= 2 && !chat.planStepsApplied) {
    const prevHigh = clampInt(chat.highWaterStep || chat.currentStep || 1, 1, MAX_TIMELINE_STEPS, 1);
    const existingSteps = Array.isArray(chat.steps) ? chat.steps : [];
    const hasQuestionPrefix = existingSteps.slice(0, prevHigh).some((s) => s?.kind === 'question');
    const mergedPlan = hasQuestionPrefix
      ? [...existingSteps.slice(0, prevHigh), ...tInfo.extractedPlanSteps].slice(0, MAX_TIMELINE_STEPS)
      : tInfo.extractedPlanSteps.slice(0, MAX_TIMELINE_STEPS);
    const nextTotal = mergedPlan.length;
    const curStep = hasQuestionPrefix
      ? (chat.status === 'waiting_user' ? Math.min(nextTotal, prevHigh) : Math.min(nextTotal, prevHigh + 1))
      : clampInt(prevHigh, 1, nextTotal, 1);
    chat.steps = syncStepsArray(mergedPlan, curStep, chat.status || 'running');
    chat.totalSteps = nextTotal;
    chat.currentStep = curStep;
    chat.highWaterStep = curStep;
    chat.planStepsApplied = true;
    chat.stageLabel = `Этап ${curStep} из ${nextTotal}`;
    if (!chat.inFlightTool && chat.steps[curStep - 1]?.title) {
      chat.stepTitle = chat.steps[curStep - 1].title;
      chat.formattedText = buildFormattedProgressText(chat);
    }
    return true;
  }

  if (chat.planStepsApplied || !Array.isArray(chat.steps) || chat.steps.length === 0) {
    return changed;
  }

  const nextSteps = chat.steps.map((s) => ({ ...s }));
  const isModifiable = (s) => s && s.source !== 'plan' && s.source !== 'explicit' && s.kind !== 'question';

  if (isModifiable(nextSteps[0])) {
    if (Array.isArray(tInfo.inspectedFiles) && tInfo.inspectedFiles.length > 0) {
      const merged = Array.from(new Set([...(Array.isArray(chat.inspectedTargets) ? chat.inspectedTargets : []), ...tInfo.inspectedFiles])).slice(0, 6);
      chat.inspectedTargets = merged;
      const nextTitle = compactTechnicalStepLabel(`RAM-срез ${formatTargetFilesCompact(merged, 18)}`, 30).title;
      const nextFull = `Чтение RAM-срезов: ${merged.join(', ')}`.slice(0, 140);
      if (nextTitle && nextSteps[0].title !== nextTitle) {
        nextSteps[0].title = nextTitle;
        nextSteps[0].fullTitle = nextFull;
        nextSteps[0].source = 'live';
        nextSteps[0].kind = nextSteps[0].kind || 'recon';
        changed = true;
      }
    } else if (Array.isArray(tInfo.searchQueries) && tInfo.searchQueries.length > 0 && nextSteps[0].source !== 'live') {
      const lastQ = truncateAtCleanBoundary(tInfo.searchQueries[tInfo.searchQueries.length - 1], 16);
      const nextTitle = compactTechnicalStepLabel(`RAM-поиск: ${lastQ}`, 30).title;
      const nextFull = `Поиск в RAM/GPU: ${tInfo.searchQueries.join('; ')}`.slice(0, 140);
      if (nextTitle && nextSteps[0].title !== nextTitle) {
        nextSteps[0].title = nextTitle;
        nextSteps[0].fullTitle = nextFull;
        nextSteps[0].source = 'live';
        nextSteps[0].kind = nextSteps[0].kind || 'recon';
        changed = true;
      }
    }
  }

  const lastIdx = nextSteps.length - 1;
  const isEditableSlot = (s, idx) =>
    isModifiable(s) && s.kind !== 'test' && !(idx === lastIdx && Boolean(tInfo.ranTestLabel));

  if (Array.isArray(tInfo.editedFiles) && tInfo.editedFiles.length > 0) {
    const prevEdited = Array.isArray(chat.editedTargets) ? chat.editedTargets : [];
    const mergedEdit = Array.from(new Set([...prevEdited, ...tInfo.editedFiles])).slice(0, 8);
    if (mergedEdit.length !== prevEdited.length || mergedEdit.some((f, i) => f !== prevEdited[i])) {
      chat.editedTargets = mergedEdit;
      changed = true;
    }
    const editIdx = nextSteps.findIndex(
      (s, i) => i >= 1 && (s.kind === 'edit' || (isEditableSlot(s, i) && s.source !== 'live' && i < lastIdx))
    );
    const targetEditIdx = editIdx !== -1 ? editIdx : 1;
    if (nextSteps[targetEditIdx] && isEditableSlot(nextSteps[targetEditIdx], targetEditIdx)) {
      const nextTitle = compactTechnicalStepLabel(`Патч ${formatTargetFilesCompact(mergedEdit, 22)}`, 30).title;
      const nextFull = `Модификация модулей: ${mergedEdit.join(', ')}`.slice(0, 140);
      if (nextTitle && nextSteps[targetEditIdx].title !== nextTitle) {
        nextSteps[targetEditIdx].title = nextTitle;
        nextSteps[targetEditIdx].fullTitle = nextFull;
        nextSteps[targetEditIdx].source = 'live';
        nextSteps[targetEditIdx].kind = 'edit';
        changed = true;
      }
    }
  }

  if (lastIdx >= 1 && isModifiable(nextSteps[lastIdx]) && tInfo.ranTestLabel) {
    if (nextSteps[lastIdx].title !== tInfo.ranTestLabel) {
      nextSteps[lastIdx].title = tInfo.ranTestLabel;
      nextSteps[lastIdx].fullTitle = `Верификация: ${tInfo.ranTestLabel}`.slice(0, 140);
      nextSteps[lastIdx].source = 'live';
      nextSteps[lastIdx].kind = 'test';
      changed = true;
    }
  }

  if (changed) {
    chat.steps = nextSteps;
  }
  return changed;
}

export function isPendingPlanHandoffActive(chat, now = Date.now()) {
  if (!chat || !chat.pendingPlanHandoff) return false;
  const handedAt = Number(chat.planHandedOffAt || chat.updatedAt || 0);
  return handedAt <= 0 || now - handedAt <= ORCHESTRATOR_HANDOFF_TTL_MS;
}

export function isPostHookInFlight(chat) {
  if (!chat?.inFlightTool) return false;
  return Boolean(chat.inFlightToolName && POST_TOOL_HOOK_TOOLS.has(chat.inFlightToolName));
}

export function isStaleChatEntry(chat, now = Date.now(), transcriptMtimeMs = 0) {
  if (!chat || (chat.status !== 'running' && chat.status !== 'waiting_user')) return false;
  const lastActivity = Math.max(Number(transcriptMtimeMs || 0), Number(chat.updatedAt || 0));
  if (lastActivity <= 0) return false;
  const idleMs = now - lastActivity;
  if (chat.status === 'waiting_user') {
    return idleMs > STALE_WAITING_USER_TTL_MS;
  }
  const ttlMs = isPostHookInFlight(chat) ? STALE_IN_FLIGHT_TTL_MS : STALE_RUNNING_TTL_MS;
  return idleMs > ttlMs;
}

export function expireChatToIdle(chat, stepKey = '', now = Date.now()) {
  const safeNow = Math.max(Number(chat?.updatedAt || 0) + 1, Number(now || Date.now()));
  const next = {
    ...chat,
    status: 'idle',
    hasRunningBackgroundTask: false,
    backgroundTasksCount: 0,
    backgroundTasks: normalizeBackgroundTasksList(chat?.backgroundTasks, { forceCancelRunning: true }),
    bgInFlight: false,
    inFlightTool: false,
    inFlightToolName: '',
    completedAt: 0,
    updatedAt: safeNow,
  };
  if (stepKey) next.lastHandledStepKey = stepKey;
  return next;
}

export function sweepAndBuildVisibleChats(
  chatsMap,
  state,
  activeCid,
  now,
  completedHoldMs = DEFAULT_COMPLETED_HOLD_MS,
  brainDirs = null,
  defaultProj = 'antigravity-model-router',
  workspaceRoot = ''
) {
  const holdMs = Math.max(0, Number(completedHoldMs ?? DEFAULT_COMPLETED_HOLD_MS));
  for (const [id, c] of Object.entries(chatsMap || {})) {
    if (!c || typeof c !== 'object' || id === activeCid) continue;
    if (c.status === 'completed') {
      const doneAt = Number(c.completedAt || c.updatedAt || now);
      const effectiveHoldMs = (c.orchestratorSession && holdMs === DEFAULT_COMPLETED_HOLD_MS)
        ? Math.max(holdMs, 8000)
        : holdMs;
      if (now - doneAt >= effectiveHoldMs) {
        chatsMap[id] = {
          ...c,
          status: 'idle',
          percent: 0,
          currentStep: 0,
          stepTitle: 'Ожидание задачи',
          stageLabel: 'Ожидание задачи',
          formattedText: 'Ожидание задачи',
          completedAt: 0,
        };
      }
    } else if (c.status === 'error') {
      if (now - Number(c.updatedAt || now) >= 30000) {
        chatsMap[id] = { ...c, status: 'idle', inFlightTool: false, inFlightToolName: '', completedAt: 0 };
      }
    } else if (isStaleChatEntry(c, now)) {
      chatsMap[id] = expireChatToIdle(c);
    }
  }
  const activeEntries = Object.values(chatsMap).filter(
    (c) => c && ['running', 'waiting_user', 'completed', 'error'].includes(c.status)
  );
  reconcileSpawnedSubagentChats(chatsMap, state, activeEntries);
  return groupVisibleChatsWithSubagents({
    activeEntries,
    chatsMap,
    state,
    defaultProj,
    workspaceRoot,
    brainDirs,
    now,
    completedHoldMs: holdMs,
  });
}

export function hydrateStateWithPrimary(state, activeChats = [], defaultProject = 'antigravity-model-router', workspaceRoot = '') {
  // Precompute latest updatedAt per (runTier, projectName) so primary comparator obeys strict weak ordering
  const projMaxUpdatedByTier = new Map();
  for (const c of activeChats) {
    const runTier = c.status === 'running' || c.status === 'waiting_user' ? 0 : 1;
    const proj = String(c?.projectName || defaultProject).trim() || defaultProject;
    const tierKey = `${runTier}\0${proj}`;
    const ts = Number(c?.updatedAt || 0);
    const prevMax = projMaxUpdatedByTier.get(tierKey);
    if (prevMax === undefined || ts > prevMax) {
      projMaxUpdatedByTier.set(tierKey, ts);
    }
  }
  const sorted = [...activeChats].sort((a, b) => {
    const aRun = a.status === 'running' || a.status === 'waiting_user' ? 0 : 1;
    const bRun = b.status === 'running' || b.status === 'waiting_user' ? 0 : 1;
    if (aRun !== bRun) return aRun - bRun;
    const projA = String(a?.projectName || defaultProject).trim() || defaultProject;
    const projB = String(b?.projectName || defaultProject).trim() || defaultProject;
    if (projA !== projB) {
      const updatedDiff =
        (projMaxUpdatedByTier.get(`${bRun}\0${projB}`) ?? 0) -
        (projMaxUpdatedByTier.get(`${aRun}\0${projA}`) ?? 0);
      if (updatedDiff !== 0) return updatedDiff;
      return projA.localeCompare(projB);
    }
    const numDiff = (a.chatNumber || 1) - (b.chatNumber || 1);
    if (numDiff !== 0) return numDiff;
    return String(a.conversationId || '').localeCompare(String(b.conversationId || ''));
  });

  // Group chats contiguously by project (ordered stably by earliest startedAt) so multi-project views never interleave or jump
  const projMinStart = new Map();
  for (const c of activeChats) {
    const proj = String(c?.projectName || defaultProject).trim() || defaultProject;
    const ts = Number(c?.startedAt || c?.updatedAt || 0) || Number.MAX_SAFE_INTEGER;
    const prevMin = projMinStart.get(proj);
    if (prevMin === undefined || ts < prevMin) {
      projMinStart.set(proj, ts);
    }
  }
  const orderedChats = [...activeChats].sort((a, b) => {
    const projA = String(a?.projectName || defaultProject).trim() || defaultProject;
    const projB = String(b?.projectName || defaultProject).trim() || defaultProject;
    if (projA !== projB) {
      const startDiff = (projMinStart.get(projA) ?? Number.MAX_SAFE_INTEGER) - (projMinStart.get(projB) ?? Number.MAX_SAFE_INTEGER);
      if (startDiff !== 0) return startDiff;
      return projA.localeCompare(projB);
    }
    const numDiff = (a.chatNumber || 1) - (b.chatNumber || 1);
    if (numDiff !== 0) return numDiff;
    return String(a.conversationId || '').localeCompare(String(b.conversationId || ''));
  });

  if (sorted.length === 0) {
    const idleWs = state.workspaceRoot || workspaceRoot || '';
    const idleProj = state.workspaceRoot && state.projectName
      ? state.projectName
      : (idleWs ? extractProjectName(idleWs) : defaultProject);
    return {
      ...state,
      projectName: idleProj,
      workspaceRoot: idleWs,
      status: 'idle',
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
      activeProjects: [],
      recentProjects: [],
    };
  }

  const primary = sorted[0];
  const activeProjects = buildActiveProjectsSummary(orderedChats);
  return {
    ...state,
    activeConversationId: primary.conversationId,
    projectName: primary.projectName || defaultProject,
    workspaceRoot: primary.isUnscopedChat ? '' : (primary.workspaceRoot || workspaceRoot || state.workspaceRoot || ''),
    status: primary.status,
    grade: primary.grade || state.grade || 'M',
    currentStep: primary.currentStep,
    totalSteps: primary.totalSteps,
    percent: primary.percent,
    stepTitle: primary.stepTitle,
    stepTitleEn: primary.stepTitleEn || localizeProgressLabelToEn(primary.stepTitle),
    stageLabel: primary.stageLabel,
    stageLabelEn: primary.stageLabelEn || localizeProgressLabelToEn(primary.stageLabel),
    formattedText: primary.formattedText,
    formattedTextEn: primary.formattedTextEn || localizeProgressLabelToEn(primary.formattedText),
    steps: Array.isArray(primary.steps) ? primary.steps.map(localizeStepToEn) : [],
    activeChats: orderedChats,
    activeProjects,
    recentProjects: activeProjects,
  };
}

/**
 * Reads and reconciles the current multi-chat task progress snapshot safely.
 * @returns {object}
 */
export function getTaskProgressSnapshot(opts = {}) {
  const {
    workspaceRoot = '',
    completedHoldMs = DEFAULT_COMPLETED_HOLD_MS,
    brainDirs = null,
    now = Date.now(),
  } = opts && typeof opts === 'object' ? opts : {};
  ensureCacheDir();
  const raw = safeReadJsonSync(getTaskProgressFile(), createDefaultProgressState);
  const state = raw && typeof raw === 'object' ? { ...createDefaultProgressState(), ...raw } : createDefaultProgressState();
  const cleanWs = sanitizeWorkspaceRoot(workspaceRoot || state.workspaceRoot || '');
  const defaultProj = extractProjectName(cleanWs || '');
  const deduped = dedupeAndNormalizeChatsMap(state.chats, state.chatRegistry, brainDirs, now);
  const chatsMap = deduped.chatsMap;
  state.chatRegistry = deduped.registry;
  let dirty = deduped.mutated;

  // Migrate legacy flat state if chats dictionary was empty
  if (Object.keys(chatsMap).length === 0 && (state.status === 'running' || state.status === 'completed') && state.totalSteps > 0) {
    const legacyCid = normalizeConversationId(state.activeConversationId || 'default');
    const { chatNumber, registry } = assignChatNumber(state.chatRegistry, legacyCid, state.projectName || defaultProj, now);
    state.chatRegistry = registry;
    chatsMap[legacyCid] = {
      conversationId: legacyCid,
      chatNumber,
      topicLabel: extractTopicLabelFromPrompt(state.promptPreview || ''),
      projectName: state.projectName || defaultProj,
      workspaceRoot: sanitizeWorkspaceRoot(state.workspaceRoot || cleanWs || ''),
      transcriptPath: state.transcriptPath || '',
      baselineDoneStepKey: state.baselineDoneStepKey || '',
      isSubagent: false,
      parentConversationId: '',
      status: state.status,
      grade: state.grade || 'M',
      currentStep: state.currentStep,
      totalSteps: state.totalSteps,
      percent: state.percent,
      highWaterStep: state.highWaterStep || state.currentStep || 1,
      highWaterPercent: state.highWaterPercent || state.percent || 15,
      stepTitle: sanitizeStepText(state.stepTitle || ''),
      stageLabel: state.stageLabel || '',
      formattedText: sanitizeStepText(state.formattedText || ''),
      steps: Array.isArray(state.steps) ? state.steps : [],
      inFlightTool: Boolean(state.inFlightTool),
      lastPostToolAt: Number(state.lastPostToolAt || 0),
      completedAt: state.status === 'completed' ? (state.completedAt || state.updatedAt || now) : 0,
      startedAt: state.startedAt || now,
      updatedAt: state.updatedAt || now,
    };
  }

  const hostBootAt = Math.max(0, Number(opts?.hostBootAt ?? state.hostBootAt ?? 0));
  const parentTurnCache = new Map();
  const getCachedParentTurn = (rawPid) => {
    const pid = normalizeConversationId(rawPid || '');
    if (!pid || pid === 'default') return null;
    if (parentTurnCache.has(pid)) return parentTurnCache.get(pid);
    const pPath = resolveTranscriptPathForChat(pid, chatsMap[pid]?.transcriptPath || '', brainDirs);
    const pInfo = pPath ? inspectTranscriptTurnState(pPath, now, { hostBootAt }) : { exists: false };
    parentTurnCache.set(pid, pInfo);
    return pInfo;
  };

  const resolveSubagentRootPid = (startParentId, selfCid = '') => {
    let cur = normalizeConversationId(startParentId || '');
    if (!cur || cur === 'default' || cur === selfCid) return '';
    const visited = new Set(selfCid ? [selfCid] : []);
    let depth = 0;
    while (cur && depth < 16 && !visited.has(cur)) {
      visited.add(cur);
      const node = chatsMap[cur];
      if (node && node.isSubagent && node.parentConversationId) {
        const nextP = normalizeConversationId(node.parentConversationId);
        if (nextP && nextP !== 'default' && nextP !== cur) {
          cur = nextP;
          depth += 1;
          continue;
        }
      }
      break;
    }
    return cur;
  };

  const evaluateParentSubagentTermination = ({ subCid, rootPid, agentKind = '', roleLabel = '' }) => {
    if (!rootPid) return null;
    const pInfo = getCachedParentTurn(rootPid);
    if (!pInfo?.exists) return null;
    const trimmedRole = String(roleLabel || '').trim();
    const baseRole = trimmedRole && trimmedRole.toLowerCase() !== 'author' ? trimmedRole : '';
    const spawnedRole = String(pInfo.spawnedSubagentRoles?.[subCid] || '').trim();
    const resolvedRole = String(baseRole || spawnedRole || trimmedRole || '').trim();
    if (pInfo.allSubagentsStoppedByRestart) return { reason: 'restart', roleLabel: resolvedRole };
    if (pInfo.killedAllSubagents) return { reason: 'killed', roleLabel: resolvedRole };
    if (Array.isArray(pInfo.killedSubagentCids) && pInfo.killedSubagentCids.includes(subCid)) {
      return { reason: 'killed', roleLabel: resolvedRole };
    }
    if ((agentKind === 'swarm_worker' || pInfo.spawnedSubagentRoles?.[subCid]) && resolvedRole) {
      const rLower = resolvedRole.toLowerCase();
      if (
        Array.isArray(pInfo.killedSwarmNames) &&
        pInfo.killedSwarmNames.some((kn) => rLower === kn || rLower.startsWith(`${kn}-`))
      ) {
        return { reason: 'killed', roleLabel: resolvedRole };
      }
      if (rLower === 'monitor' && pInfo.coordinatorPostedDone) {
        return { reason: 'done', roleLabel: resolvedRole };
      }
    }
    return { reason: '', roleLabel: resolvedRole };
  };

  // Auto-discover any parallel open chats AND active subagents across Antigravity windows
  const shouldAutoDiscover = Array.isArray(brainDirs)
    ? brainDirs.length > 0
    : !process.env.NODE_TEST_CONTEXT;
  if (shouldAutoDiscover) {
    const scanRoots = Array.isArray(brainDirs) && brainDirs.length > 0
      ? brainDirs
      : ['antigravity', 'antigravity-ide', 'antigravity-cli'].map((d) => join(homedir(), '.gemini', d, 'brain'));
    for (const bRoot of scanRoots) {
      if (!existsSync(bRoot)) continue;
      let entries = [];
      try {
        entries = readdirSync(bRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of entries) {
        if (!d.isDirectory()) continue;
        const cid = normalizeConversationId(d.name);
        const existing = chatsMap[cid];
        if (
          existing &&
          (existing.status === 'running' || existing.status === 'waiting_user' || existing.status === 'completed' || existing.status === 'error')
        ) {
          continue;
        }
        const tPath = join(bRoot, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(tPath)) continue;
        let st;
        try {
          st = statSync(tPath);
        } catch {
          continue;
        }
        if (!st.size) continue;
        let effectiveDiskMtimeMs = st.mtimeMs;
        if (now - st.mtimeMs > AUTO_DISCOVER_RECENCY_MS) {
          if (now - st.mtimeMs > WORKFLOW_PARENT_SCAN_WINDOW_MS) continue;
          const wfLogInfo = inspectWorkflowTaskLogs(tPath);
          const hasFreshTaskLog =
            wfLogInfo.latestMtimeMs > 0 &&
            now - wfLogInfo.latestMtimeMs <= STALE_BG_TASK_TTL_MS &&
            (hostBootAt <= 0 || wfLogInfo.latestMtimeMs >= hostBootAt);
          if (!hasFreshTaskLog) continue;
          effectiveDiskMtimeMs = Math.max(st.mtimeMs, wfLogInfo.latestMtimeMs);
        }
        if (hostBootAt > 0 && effectiveDiskMtimeMs < hostBootAt) continue;
        const subMeta = inspectSubagentTranscriptMeta(tPath);

        const tInfo = inspectTranscriptTurnState(tPath, now, { hostBootAt });
        if (!tInfo.exists || (tInfo.state !== 'running' && tInfo.state !== 'waiting_user')) continue;
        const allowWaitingRediscover = tInfo.state === 'waiting_user' && existing?.lastDismissedState !== 'waiting_user';
        const allowWorkflowRediscover =
          tInfo.state === 'running' &&
          Boolean(tInfo.hasRunningBackgroundTask) &&
          !existing?.lastDismissedState &&
          Number(tInfo.mtimeMs || 0) > Number(existing?.updatedAt || 0);
        if (
          existing?.lastHandledStepKey &&
          existing.lastHandledStepKey === tInfo.stepKey &&
          !allowWaitingRediscover &&
          !allowWorkflowRediscover
        ) {
          continue;
        }

        const wtFromTranscript = parseAntigravityWorktreePath(tInfo.detectedWorkspace || existing?.workspaceRoot || '');
        const parentCid = subMeta.isSubagent
          ? normalizeConversationId(subMeta.parentConversationId || wtFromTranscript?.parentCid || existing?.parentConversationId || '')
          : '';
        const cleanParentCid = parentCid && parentCid !== 'default' && parentCid !== cid ? parentCid : '';
        const rootPid = subMeta.isSubagent ? resolveSubagentRootPid(cleanParentCid, cid) : '';
        const parentEval = subMeta.isSubagent
          ? evaluateParentSubagentTermination({
              subCid: cid,
              rootPid,
              agentKind: subMeta.agentKind || '',
              roleLabel: subMeta.agentHint || existing?.roleLabel || '',
            })
          : null;
        if (parentEval?.reason) continue;

        const parentRecord = (rootPid && chatsMap[rootPid]) || (cleanParentCid ? chatsMap[cleanParentCid] : null);
        const hasTranscriptFileOps =
          (Array.isArray(tInfo.inspectedFiles) && tInfo.inspectedFiles.length > 0) ||
          (Array.isArray(tInfo.editedFiles) && tInfo.editedFiles.length > 0);
        const rawDetectedWs = sanitizeWorkspaceRoot(
          tInfo.detectedWorkspace ||
            existing?.workspaceRoot ||
            parentRecord?.workspaceRoot ||
            (hasTranscriptFileOps ? (cleanWs || state.workspaceRoot || '') : '')
        );
        const inferredWs = rawDetectedWs && !isBrainOrTempWorkspacePath(rawDetectedWs) ? rawDetectedWs : '';
        const isUnscopedChat = !inferredWs && !parentRecord?.workspaceRoot;
        const projName = inferredWs
          ? extractProjectName(inferredWs, parentRecord?.projectName || defaultProj || UNSCOPED_CHAT_PROJECT_RU)
          : (parentRecord?.projectName || UNSCOPED_CHAT_PROJECT_RU);

        let chatNumber = existing?.chatNumber || 1;
        if (!subMeta.isSubagent) {
          const assigned = assignChatNumber(state.chatRegistry, cid, projName, now);
          chatNumber = assigned.chatNumber;
          state.chatRegistry = assigned.registry;
        }

        const hasDiscoveredPlan = Array.isArray(tInfo.extractedPlanSteps) && tInfo.extractedPlanSteps.length >= 2;
        const hasEdits = hasCodeEdits(null, tInfo);
        const isWaiting = tInfo.state === 'waiting_user';
        let freshSteps = hasDiscoveredPlan
          ? tInfo.extractedPlanSteps
          : buildDefaultStepsForGrade(subMeta.isSubagent ? 'S' : 'M', false, {
              matchedFiles: [...(tInfo.inspectedFiles || []), ...(tInfo.editedFiles || [])],
              userPrompt: tInfo.lastUserPrompt || '',
            });
        let curStep = Math.min(freshSteps.length, tInfo.plannerToolSteps >= 2 ? 2 : 1);
        if (isWaiting && !hasDiscoveredPlan) {
          const qHint = Array.isArray(tInfo.askedQuestions) && tInfo.askedQuestions.length > 0
            ? tInfo.askedQuestions[tInfo.askedQuestions.length - 1]
            : '';
          const qMeta = buildQuestionStepMeta(qHint);
          if (tInfo.plannerToolSteps >= 2 && freshSteps.length >= 2) {
            const ins = insertOrAppendStep(freshSteps, 1, {
              title: qMeta.title,
              fullTitle: qMeta.fullTitle,
              source: 'live',
              kind: 'question',
              status: 'waiting_user',
            });
            freshSteps = ins.steps;
            curStep = ins.stepNum;
          } else if (freshSteps[0]) {
            freshSteps[0] = {
              ...freshSteps[0],
              title: qMeta.title,
              fullTitle: qMeta.fullTitle,
              source: 'live',
              kind: 'question',
            };
            curStep = 1;
          }
          if (!hasEdits) {
            freshSteps = ensurePendingTailAfter(freshSteps, curStep - 1, {
              grade: subMeta.isSubagent ? 'S' : 'M',
              matchedFiles: [...(tInfo.inspectedFiles || []), ...(tInfo.editedFiles || [])],
              userPrompt: tInfo.lastUserPrompt || '',
            });
          }
        }
        const curPct = hasEdits
          ? Math.min(86, Math.max(20, 16 + tInfo.plannerToolSteps * 9))
          : Math.min(MAX_PRE_EDIT_PERCENT, Math.max(18, 16 + tInfo.plannerToolSteps * 4));
        const hasDiscoveredBgTask = Boolean(!isWaiting && tInfo.hasRunningBackgroundTask);
        const curTitle = isWaiting
          ? 'Ожидание ответа пользователя'
          : (hasDiscoveredBgTask && tInfo.backgroundTaskLabel
              ? tInfo.backgroundTaskLabel
              : (tInfo.latestToolSubtitle || freshSteps[curStep - 1]?.title || (subMeta.isSubagent ? 'Работа субагента' : 'Выполнение задачи')));
        const chatStatus = isWaiting ? 'waiting_user' : 'running';

        const discoveredChat = {
          conversationId: cid,
          chatNumber,
          topicLabel: subMeta.isSubagent ? '' : (extractTopicLabelFromPrompt(tInfo.lastUserPrompt || '') || existing?.topicLabel || ''),
          roleLabel: subMeta.isSubagent ? (parentEval?.roleLabel || subMeta.agentHint || existing?.roleLabel || '') : '',
          isSubagent: Boolean(subMeta.isSubagent),
          parentConversationId: cleanParentCid,
          agentKind: subMeta.agentKind || '',
          spawnedSubagentRoles: tInfo.spawnedSubagentRoles || existing?.spawnedSubagentRoles || {},
          projectName: projName,
          projectNameEn: isUnscopedChat ? UNSCOPED_CHAT_PROJECT_EN : projName,
          ...(isUnscopedChat ? { isUnscopedChat: true } : {}),
          workspaceRoot: inferredWs,
          transcriptPath: tPath,
          baselineDoneStepKey: '',
          status: chatStatus,
          grade: subMeta.isSubagent ? 'S' : 'M',
          currentStep: curStep,
          totalSteps: freshSteps.length,
          percent: curPct,
          highWaterStep: curStep,
          highWaterPercent: curPct,
          planStepsApplied: hasDiscoveredPlan,
          inspectedTargets: Array.isArray(tInfo.inspectedFiles) ? tInfo.inspectedFiles.slice(0, 6) : [],
          editedTargets: Array.isArray(tInfo.editedFiles) ? tInfo.editedFiles.slice(0, 8) : [],
          stepTitle: curTitle,
          stageLabel: `Этап ${curStep} из ${freshSteps.length}`,
          formattedText: buildFormattedProgressText({ status: chatStatus, currentStep: curStep, totalSteps: freshSteps.length, stepTitle: curTitle }),
          steps: syncStepsArray(freshSteps, curStep, chatStatus),
          hasRunningBackgroundTask: hasDiscoveredBgTask,
          backgroundTasksCount: hasDiscoveredBgTask && Array.isArray(tInfo.runningBackgroundTasks) ? tInfo.runningBackgroundTasks.length : 0,
          backgroundTasks: normalizeBackgroundTasksList(tInfo.backgroundTasks, { recordDurationSamples: true, now }),
          backgroundTasksTotalCount: Math.max(
            Array.isArray(tInfo.backgroundTasks) ? tInfo.backgroundTasks.length : 0,
            Math.round(Number(tInfo.backgroundTasksTotalCount || 0))
          ),
          inFlightTool: hasDiscoveredBgTask,
          inFlightToolName: hasDiscoveredBgTask ? 'run_command' : '',
          bgInFlight: hasDiscoveredBgTask,
          lastPostToolAt: 0,
          completedAt: 0,
          startedAt: Math.round(st.birthtimeMs || now),
          updatedAt: now,
        };
        clearStaleEnLabels(discoveredChat);
        applyTranscriptLiveSignalsToChat(discoveredChat, tInfo);
        chatsMap[cid] = discoveredChat;
        dirty = true;
      }
    }
  }

  const activeEntries = [];

  for (const [cid, rawChat] of Object.entries(chatsMap)) {
    if (!rawChat || typeof rawChat !== 'object') {
      delete chatsMap[cid];
      dirty = true;
      continue;
    }
    const chat = { ...rawChat, conversationId: cid };
    const total = Math.max(1, clampInt(chat.totalSteps, 1, MAX_TIMELINE_STEPS, 3));

    if (chat.status === 'running' || chat.status === 'waiting_user') {
      const tPath = resolveTranscriptPathForChat(cid, chat.transcriptPath, brainDirs);
      if (tPath && !chat.isSubagent) {
        const subMeta = inspectSubagentTranscriptMeta(tPath);
        if (subMeta.isSubagent) {
          chat.isSubagent = true;
          chat.parentConversationId = normalizeConversationId(subMeta.parentConversationId || chat.parentConversationId || '');
          if (chat.parentConversationId === 'default' || chat.parentConversationId === cid) chat.parentConversationId = '';
          chat.agentKind = subMeta.agentKind || 'subagent';
          chat.roleLabel = chat.roleLabel || subMeta.agentHint || '';
          if (state.chatRegistry?.[cid]) delete state.chatRegistry[cid];
          dirty = true;
        }
      }
      const tInfo = tPath ? inspectTranscriptTurnState(tPath, now, { hostBootAt }) : { exists: false };
      if (tPath && chat.transcriptPath === tPath) {
        parentTurnCache.set(cid, tInfo);
      }

      const freshestActivity = Math.max(Number(tInfo?.mtimeMs || 0), Number(chat.updatedAt || 0));
      if (hostBootAt > 0 && !chat.isDemo && freshestActivity > 0 && freshestActivity < hostBootAt) {
        Object.assign(chat, expireChatToIdle(chat, tInfo?.stepKey || chat.lastHandledStepKey || ''));
        dirty = true;
        chatsMap[cid] = chat;
        continue;
      }

      const rootPid = chat.isSubagent ? resolveSubagentRootPid(chat.parentConversationId, cid) : '';
      const parentEval = chat.isSubagent
        ? evaluateParentSubagentTermination({
            subCid: cid,
            rootPid,
            agentKind: chat.agentKind || '',
            roleLabel: chat.roleLabel || '',
          })
        : null;
      if (
        chat.isSubagent &&
        parentEval?.roleLabel &&
        parentEval.roleLabel !== chat.roleLabel &&
        (!chat.roleLabel || String(chat.roleLabel).toLowerCase() === 'author')
      ) {
        chat.roleLabel = parentEval.roleLabel;
        dirty = true;
      }

      if (chat.isSubagent && parentEval?.reason === 'restart') {
        chat.status = 'idle';
        chat.inFlightTool = false;
        chat.lastHandledStepKey = tInfo.stepKey || 'restart';
        chat.completedAt = 0;
        chat.updatedAt = now;
        dirty = true;
      } else if (chat.isSubagent && (parentEval?.reason === 'killed' || parentEval?.reason === 'done')) {
        chat.status = 'completed';
        chat.currentStep = total;
        chat.highWaterStep = total;
        chat.percent = 100;
        chat.highWaterPercent = 100;
        chat.stageLabel = `Этап ${total} из ${total}`;
        chat.stepTitle = 'Завершено ✓';
        chat.steps = syncStepsArray(chat.steps || [], total, 'completed');
        chat.formattedText = `Завершено ✓ · Этап ${total} из ${total}`;
        chat.inFlightTool = false;
        chat.lastHandledStepKey = tInfo.stepKey || parentEval.reason;
        chat.completedAt = rawChat.status === 'completed' && chat.completedAt ? chat.completedAt : now;
        chat.updatedAt = now;
        dirty = true;
      } else if (tInfo.exists) {
        if (chat.transcriptPath !== tPath) {
          chat.transcriptPath = tPath;
          dirty = true;
        }
        if (tInfo.spawnedSubagentRoles && Object.keys(tInfo.spawnedSubagentRoles).length > 0) {
          chat.spawnedSubagentRoles = { ...(chat.spawnedSubagentRoles || {}), ...tInfo.spawnedSubagentRoles };
        }
        if (!chat.isSubagent && !chat.topicLabel && tInfo.lastUserPrompt) {
          chat.topicLabel = extractTopicLabelFromPrompt(tInfo.lastUserPrompt);
        }
        if (syncChatBackgroundTasksFromTranscript(chat, tInfo, { now })) {
          dirty = true;
        }
        if (
          tInfo.state === 'completed' &&
          tInfo.stepKey &&
          tInfo.stepKey !== chat.baselineDoneStepKey &&
          !isPendingPlanHandoffActive(chat, now) &&
          !tInfo.lastToolIsExitPlan
        ) {
          chat.status = 'completed';
          chat.currentStep = total;
          chat.highWaterStep = total;
          chat.percent = 100;
          chat.highWaterPercent = 100;
          chat.stageLabel = `Этап ${total} из ${total}`;
          chat.stepTitle = 'Завершено ✓';
          chat.steps = syncStepsArray(chat.steps || [], total, 'completed');
          chat.formattedText = `Завершено ✓ · Этап ${total} из ${total}`;
          chat.hasRunningBackgroundTask = false;
          chat.backgroundTasksCount = 0;
          if (Array.isArray(chat.backgroundTasks) && chat.backgroundTasks.some((t) => t?.status === 'running')) {
            chat.backgroundTasks = normalizeBackgroundTasksList(chat.backgroundTasks, { forceFinishRunning: true, recordDurationSamples: true, now });
          }
          chat.bgInFlight = false;
          chat.inFlightTool = false;
          chat.inFlightToolName = '';
          chat.lastHandledStepKey = tInfo.stepKey;
          chat.completedAt = rawChat.status === 'completed' && chat.completedAt ? chat.completedAt : now;
          chat.updatedAt = now;
          dirty = true;
        } else if (tInfo.state === 'cancelled' && tInfo.stepKey && tInfo.stepKey !== chat.baselineDoneStepKey) {
          Object.assign(chat, expireChatToIdle(chat, tInfo.stepKey));
          chat.updatedAt = now;
          dirty = true;
        } else if (tInfo.state === 'waiting_user' && tInfo.stepKey && tInfo.stepKey !== chat.baselineDoneStepKey) {
          if (isStaleChatEntry({ ...chat, status: 'waiting_user' }, now, tInfo.mtimeMs)) {
            Object.assign(chat, expireChatToIdle(chat, tInfo.stepKey));
            dirty = true;
          } else if (chat.checklistStepsApplied && Array.isArray(chat.steps) && chat.steps.length > 0) {
            const preservedSteps = chat.steps.map((s, i) => ({ ...s, index: i + 1 }));
            const calc = computeChecklistProgress(preservedSteps, chat.checklistStepOps || 0);
            if (
              chat.status !== 'waiting_user' ||
              chat.percent !== calc.percent ||
              chat.currentStep !== calc.currentStep ||
              chat.totalSteps !== calc.totalSteps
            ) {
              chat.status = 'waiting_user';
              chat.percent = calc.percent;
              chat.highWaterPercent = calc.percent;
              chat.currentStep = calc.currentStep;
              chat.highWaterStep = calc.currentStep;
              chat.totalSteps = calc.totalSteps;
              chat.stepTitle = 'Ожидание ответа пользователя';
              chat.stageLabel = `Этап ${calc.currentStep} из ${calc.totalSteps}`;
              chat.formattedText = buildFormattedProgressText({
                status: 'waiting_user',
                currentStep: calc.currentStep,
                totalSteps: calc.totalSteps,
                stepTitle: chat.stepTitle,
              });
              clearStaleEnLabels(chat);
              chat.steps = preservedSteps;
              chat.inFlightTool = false;
              chat.inFlightToolName = '';
              chat.updatedAt = now;
              dirty = true;
            }
          } else {
            const hasEdits = hasCodeEdits(chat, tInfo);
            const nextPct = hasEdits
              ? Math.min(MAX_RUNNING_PERCENT, Math.max(chat.highWaterPercent || 25, 30))
              : Math.min(MAX_PRE_EDIT_PERCENT, Math.max(22, Math.min(chat.highWaterPercent || 28, 32)));
            let nextSteps = Array.isArray(chat.steps) ? chat.steps.map((s) => ({ ...s })) : [];
            const curStep = clampInt(chat.currentStep || 1, 1, Math.max(1, nextSteps.length || total), 1);
            const curIdx = curStep - 1;
            if (nextSteps[curIdx]) {
              nextSteps[curIdx].kind = 'question';
              if (nextSteps[curIdx].source !== 'plan' && nextSteps[curIdx].source !== 'explicit' && nextSteps[curIdx].source !== 'live') {
                const qHint = Array.isArray(tInfo.askedQuestions) && tInfo.askedQuestions.length > 0
                  ? tInfo.askedQuestions[tInfo.askedQuestions.length - 1]
                  : '';
                const qMeta = buildQuestionStepMeta(qHint);
                nextSteps[curIdx].title = qMeta.title;
                nextSteps[curIdx].fullTitle = qMeta.fullTitle;
                nextSteps[curIdx].source = 'live';
              }
            }
            if (!hasEdits && curStep >= nextSteps.length && nextSteps.length < MAX_TIMELINE_STEPS) {
              nextSteps = ensurePendingTailAfter(nextSteps, curIdx, {
                grade: chat.grade || 'M',
                userPrompt: tInfo.lastUserPrompt || chat.promptPreview || '',
              });
            }
            const nextTotal = Math.max(curStep, nextSteps.length || total);
            const needKindMark = Boolean(nextSteps[curIdx] && chat.steps?.[curIdx]?.kind !== 'question');
            if (chat.status !== 'waiting_user' || chat.percent !== nextPct || nextTotal !== chat.totalSteps || needKindMark) {
              chat.status = 'waiting_user';
              chat.percent = nextPct;
              chat.highWaterPercent = nextPct;
              chat.currentStep = curStep;
              chat.totalSteps = nextTotal;
              chat.stepTitle = 'Ожидание ответа пользователя';
              chat.stageLabel = `Этап ${curStep} из ${nextTotal}`;
              chat.formattedText = buildFormattedProgressText({ status: 'waiting_user', currentStep: curStep, totalSteps: nextTotal, stepTitle: chat.stepTitle });
              clearStaleEnLabels(chat);
              chat.steps = syncStepsArray(nextSteps, curStep, 'waiting_user');
              chat.inFlightTool = false;
              chat.inFlightToolName = '';
              chat.updatedAt = now;
              dirty = true;
            }
          }
        } else if (tInfo.state === 'running') {
          if (chat.status === 'waiting_user') {
            chat.status = 'running';
            dirty = true;
          }
          if (chat.inFlightTool && !isPostHookInFlight(chat)) {
            const toolAge = now - Number(chat.lastPreToolAt || chat.updatedAt || 0);
            if (toolAge > STALE_NON_POST_TOOL_MS) {
              chat.inFlightTool = false;
              chat.inFlightToolName = '';
              chat.bgInFlight = false;
              dirty = true;
            }
          }
          if (applyTranscriptLiveSignalsToChat(chat, tInfo)) {
            const liveTs = Math.min(now, Math.round(Number(tInfo.mtimeMs || 0)));
            if (liveTs > Number(chat.updatedAt || 0)) {
              chat.updatedAt = liveTs;
            }
            dirty = true;
          }
          const hasBgTask = Boolean(tInfo.hasRunningBackgroundTask);
          const bgCount = hasBgTask && Array.isArray(tInfo.runningBackgroundTasks) ? tInfo.runningBackgroundTasks.length : 0;
          if (hasBgTask) {
            const canSwapBg = !chat.inFlightTool || chat.inFlightToolName === 'run_command' || chat.bgInFlight;
            if (!chat.hasRunningBackgroundTask || chat.backgroundTasksCount !== bgCount) {
              chat.hasRunningBackgroundTask = true;
              chat.backgroundTasksCount = bgCount;
              dirty = true;
            }
            if (canSwapBg) {
              if (!chat.inFlightTool || chat.inFlightToolName !== 'run_command' || !chat.bgInFlight) {
                chat.inFlightTool = true;
                chat.inFlightToolName = 'run_command';
                chat.bgInFlight = true;
                dirty = true;
              }
              if (tInfo.backgroundTaskLabel && chat.stepTitle !== tInfo.backgroundTaskLabel) {
                chat.stepTitle = tInfo.backgroundTaskLabel;
                chat.formattedText = buildFormattedProgressText(chat);
                chat.updatedAt = now;
                dirty = true;
              }
            }
          } else if (chat.hasRunningBackgroundTask || chat.bgInFlight) {
            chat.hasRunningBackgroundTask = false;
            chat.backgroundTasksCount = 0;
            if (chat.bgInFlight) {
              chat.bgInFlight = false;
              chat.inFlightTool = false;
              chat.inFlightToolName = '';
            }
            dirty = true;
          }
          if (tInfo.plannerToolSteps > 0 && !chat.checklistStepsApplied) {
            const hasEdits = hasCodeEdits(chat, tInfo);
            const rawMcpFloor = hasEdits
              ? Math.min(86, 14 + tInfo.plannerToolSteps * 8)
              : Math.min(MAX_PRE_EDIT_PERCENT, 14 + tInfo.plannerToolSteps * 4);
            const mcpFloor = computeStepBoundPercent({
              currentStep: chat.currentStep || 1,
              totalSteps: chat.totalSteps || (Array.isArray(chat.steps) ? chat.steps.length : 3) || 3,
              candidatePct: rawMcpFloor,
              prevHighPct: chat.highWaterPercent || chat.percent || 16,
              hasEditedCode: hasEdits,
            });
            if (mcpFloor > (chat.highWaterPercent || 0)) {
              chat.highWaterPercent = mcpFloor;
              chat.percent = mcpFloor;
              if (tInfo.latestToolSubtitle && !chat.inFlightTool) {
                chat.stepTitle = tInfo.latestToolSubtitle;
                chat.formattedText = buildFormattedProgressText(chat);
              }
              chat.updatedAt = now;
              dirty = true;
            }
          }
          if (isStaleChatEntry(chat, now, tInfo.mtimeMs)) {
            Object.assign(chat, expireChatToIdle(chat, tInfo.stepKey));
            dirty = true;
          } else if (isStaleChatEntry(chat, now)) {
            const liveTs = Math.min(now, Math.round(Number(tInfo.mtimeMs || 0)));
            if (liveTs > Number(chat.updatedAt || 0)) {
              chat.updatedAt = liveTs;
            }
          }
        }
        if ((chat.status === 'running' || chat.status === 'waiting_user') && isStaleChatEntry(chat, now, tInfo.mtimeMs)) {
          Object.assign(chat, expireChatToIdle(chat, tInfo.stepKey));
          dirty = true;
        }
      } else {
        // Fallback when no transcript.jsonl exists on disk (e.g. demo or isolated synthetic session)
        if (!chat.isDemo && !chat.inFlightTool && chat.lastPostToolAt > 0 && now - chat.lastPostToolAt >= 25000) {
          chat.status = 'completed';
          chat.currentStep = total;
          chat.percent = 100;
          chat.highWaterPercent = 100;
          chat.stageLabel = `Этап ${total} из ${total}`;
          chat.stepTitle = 'Завершено ✓';
          chat.steps = syncStepsArray(chat.steps || [], total, 'completed');
          chat.formattedText = `Завершено ✓ · Этап ${total} из ${total}`;
          chat.completedAt = rawChat.status === 'completed' && chat.completedAt ? chat.completedAt : now;
          dirty = true;
        } else if (isStaleChatEntry(chat, now)) {
          Object.assign(chat, expireChatToIdle(chat));
          dirty = true;
        }
      }
    }

    if (chat.status === 'completed') {
      const doneAt = Number(chat.completedAt || chat.updatedAt || now);
      const rawHoldMs = Math.max(0, Number(completedHoldMs ?? DEFAULT_COMPLETED_HOLD_MS));
      const effectiveHoldMs = (chat.orchestratorSession && rawHoldMs === DEFAULT_COMPLETED_HOLD_MS)
        ? Math.max(rawHoldMs, 8000)
        : rawHoldMs;
      if (now - doneAt >= effectiveHoldMs) {
        chat.status = 'idle';
        chat.percent = 0;
        chat.currentStep = 0;
        chat.stepTitle = 'Ожидание задачи';
        chat.stageLabel = 'Ожидание задачи';
        chat.formattedText = 'Ожидание задачи';
        chat.completedAt = 0;
        dirty = true;
      }
    }

    chatsMap[cid] = chat;
    if (chat.status === 'running' || chat.status === 'waiting_user' || chat.status === 'completed' || chat.status === 'error') {
      if (chat.status === 'error' && now - Number(chat.updatedAt || now) >= 30000) {
        chat.status = 'idle';
        chat.completedAt = 0;
        dirty = true;
      } else {
        activeEntries.push(chat);
      }
    }
  }

  const activeTopLevelCids = activeEntries
    .filter((c) => c && !c.isSubagent && c.conversationId)
    .map((c) => c.conversationId);
  if (
    activeTopLevelCids.length > 0 &&
    refreshWorkflowParentRolesInChatsMap(chatsMap, {
      brainDirs,
      targetSubCids: activeTopLevelCids,
      now,
      hostBootAt,
      state,
    })
  ) {
    dirty = true;
  }

  if (reconcileSpawnedSubagentChats(chatsMap, state, activeEntries)) {
    dirty = true;
  }

  const visibleChats = groupVisibleChatsWithSubagents({
    activeEntries,
    chatsMap,
    state,
    defaultProj,
    workspaceRoot: cleanWs,
    brainDirs,
    now,
    completedHoldMs,
  });

  // Prune old idle chat records beyond 32 entries
  const allEntries = Object.entries(chatsMap);
  if (allEntries.length > 32) {
    allEntries
      .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
      .slice(32)
      .forEach(([oldId]) => {
        if (chatsMap[oldId]?.status === 'idle') {
          delete chatsMap[oldId];
          dirty = true;
        }
      });
  }

  state.chats = chatsMap;
  const hydrated = hydrateStateWithPrimary(state, visibleChats, defaultProj, cleanWs);
  const prevProjSig = Array.isArray(state.recentProjects)
    ? state.recentProjects.map((p) => `${p?.projectName || ''}:${p?.status || ''}`).join('|')
    : '';
  const nextProjSig = Array.isArray(hydrated.recentProjects)
    ? hydrated.recentProjects.map((p) => `${p?.projectName || ''}:${p?.status || ''}`).join('|')
    : '';
  if (prevProjSig !== nextProjSig) {
    dirty = true;
  }

  let finalSnapshot = hydrated;
  if (dirty) {
    try {
      updateJsonAtomicSync(getTaskProgressFile(), createDefaultProgressState, (latestRaw) => {
        const latest = latestRaw && typeof latestRaw === 'object' ? latestRaw : {};
        const latestChats = latest.chats && typeof latest.chats === 'object' && !Array.isArray(latest.chats) ? latest.chats : {};
        const rawChats = raw?.chats && typeof raw.chats === 'object' && !Array.isArray(raw.chats) ? raw.chats : {};
        const wasResetConcurrently =
          Number(latest.resetAt || 0) > Number(raw?.resetAt || 0) ||
          (Object.keys(latestChats).length === 0 && Object.keys(rawChats).length > 0 && Number(latest.updatedAt || 0) > Number(raw?.updatedAt || 0));
        if (wasResetConcurrently) {
          finalSnapshot = { ...createDefaultProgressState(), ...latest };
          return latest;
        }

        const bootAdvanced = Number(latest.hostBootAt || 0) > Number(raw?.hostBootAt || 0);
        const mergedChats = { ...hydrated.chats };
        const concurrentByNormK = new Map();
        for (const [k, lChat] of Object.entries(latestChats)) {
          if (!lChat || typeof lChat !== 'object') continue;
          const normK = normalizeConversationId(k || lChat.conversationId || 'default');
          const baseChat = Object.hasOwn(rawChats, k) ? rawChats[k] : rawChats[normK];
          const lTs = Number(lChat.updatedAt || 0);
          const bTs = Number(baseChat?.updatedAt || 0);
          const changedSameMs = Boolean(baseChat) && lTs === bTs && JSON.stringify(lChat) !== JSON.stringify(baseChat);
          if (
            !baseChat ||
            lTs > bTs ||
            changedSameMs ||
            (bootAdvanced && lChat.status === 'idle')
          ) {
            const candidate = { ...lChat, conversationId: normK };
            const prevConcurrent = concurrentByNormK.get(normK);
            concurrentByNormK.set(normK, prevConcurrent ? mergeChatRecords(prevConcurrent, candidate) : candidate);
          }
        }
        for (const [normK, concChat] of concurrentByNormK.entries()) {
          mergedChats[normK] = concChat;
        }
        const rawRegistry = raw?.chatRegistry && typeof raw.chatRegistry === 'object' ? raw.chatRegistry : {};
        const latestRegistry = latest.chatRegistry && typeof latest.chatRegistry === 'object' ? latest.chatRegistry : {};
        const mergedRegistry = { ...(hydrated.chatRegistry || {}) };
        for (const [rk, rVal] of Object.entries(latestRegistry)) {
          if (!rVal || typeof rVal !== 'object') continue;
          const normRk = normalizeConversationId(rk);
          const baseReg = Object.hasOwn(rawRegistry, rk) ? rawRegistry[rk] : rawRegistry[normRk];
          const rTs = Number(rVal.lastSeenAt || rVal.updatedAt || 0);
          const brTs = Number(baseReg?.lastSeenAt || baseReg?.updatedAt || 0);
          if (
            !baseReg ||
            rTs > brTs ||
            (rTs === brTs && JSON.stringify(rVal) !== JSON.stringify(baseReg))
          ) {
            mergedRegistry[normRk] = rVal;
          }
        }
        const normalizedMerged = dedupeAndNormalizeChatsMap(mergedChats, mergedRegistry, brainDirs, now);
        const finalChats = normalizedMerged.chatsMap;
        const finalRegistry = normalizedMerged.registry;
        for (const [k, mChat] of Object.entries(finalChats)) {
          if (mChat?.isSubagent && Object.hasOwn(finalRegistry, k)) {
            delete finalRegistry[k];
          }
        }
        const recomputedState = {
          ...hydrated,
          hostBootAt: Math.max(Number(latest.hostBootAt || 0), Number(hydrated.hostBootAt || 0)),
          resetAt: Math.max(Number(latest.resetAt || 0), Number(hydrated.resetAt || 0)),
          chatRegistry: finalRegistry,
          chats: finalChats,
        };
        const recomputedVisible = sweepAndBuildVisibleChats(
          finalChats,
          recomputedState,
          '',
          now,
          completedHoldMs,
          brainDirs,
          defaultProj,
          cleanWs
        );
        finalSnapshot = hydrateStateWithPrimary(recomputedState, recomputedVisible, defaultProj, cleanWs);
        return finalSnapshot;
      }, { maxWaitMs: 350, staleLockMs: 3000 });
    } catch {}
  }

  return finalSnapshot;
}
