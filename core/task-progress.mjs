/**
 * @file task-progress.mjs
 * @description Live Task Progress Tracker & Multi-Stage Synchronizer facade.
 * Preserves all 40 synchronous public exports across modular core/progress/* modules.
 */

export {
  TASK_PROGRESS_FILE,
  DEFAULT_COMPLETED_HOLD_MS,
  STALE_BG_TASK_TTL_MS,
  STALE_DAEMON_BG_TASK_TTL_MS,
  ORCHESTRATOR_HANDOFF_TTL_MS,
  MAX_RUNNING_PERCENT,
  MAX_PRE_EDIT_PERCENT,
  createDefaultProgressState,
  computeChecklistProgress,
} from './progress/progress-core.mjs';

export {
  MAX_TIMELINE_STEPS,
  UNSCOPED_CHAT_PROJECT_RU,
  UNSCOPED_CHAT_PROJECT_EN,
  sanitizeWorkspaceRoot,
  normalizeConversationId,
  extractProjectName,
  buildFormattedProgressText,
  buildFormattedProgressTextEn,
  localizeProgressLabelToEn,
  localizeStepToEn,
  extractTopicLabelFromPrompt,
  compactTechnicalStepLabel,
  extractPrimarySymbolFromSnippet,
  extractTargetFilesFromText,
  formatTargetFilesCompact,
  extractStepsFromPlanText,
  normalizeChecklistSteps,
  inspectTranscriptTurnState,
} from './progress/progress-parsers.mjs';

export {
  normalizeBgCommandSignature,
  recordBgTaskDurationSample,
  estimateBgTaskProgressFromHistory,
  filterVisibleBackgroundTasks,
  getTaskProgressSnapshot,
} from './progress/progress-snapshot.mjs';

export {
  markHostRestartAndReapActiveTasks,
  initTaskProgressFromPrompt,
  advanceTaskProgressOnPreTool,
  recordTaskProgressOnPostTool,
  setExplicitTaskProgress,
  finalizeTaskProgressOnStop,
  dismissStaleChats,
  resetTaskProgress,
} from './progress/progress-transitions.mjs';
