/**
 * @file history-compactor.mjs
 * @description Модуль Cache-Aligned History Compaction (#4).
 * Контролирует размер контекста модели с учётом физики префиксного KV-кэша:
 * сжатие и уведомления активируются строго на дискретных границах эпох (thresholdTokens),
 * сохраняя 100% стабильность префикса между эпохами без мутирующих вставок.
 */

import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSubagentTranscriptFile, peekActiveModelFromTranscript, resolveEffectiveCompactionThreshold } from './model-profile.mjs';
import { invalidateReadCacheForConvo } from './read-dedup.mjs';
import { atomicWriteJsonSync, safeReadJsonSync, updateJsonAtomicSync, withFileLockSync } from './safe-json.mjs';
import { ensureTunnelCacheDir, isPidAlive, resolveTunnelCacheDir } from './cache-dir.mjs';
import { extractDeterministicFactTable } from './cpu-sbfl-healer.mjs';
import { normalizeLang, pickLang } from './i18n.mjs';
import { redactSecretsInText } from './security-guard.mjs';
import { formatPostCompactionLedger } from './session-handoff.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const MAX_COMPACTION_ENTRIES = 64;
const UNSAFE_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

function getCacheDir() {
  return resolveTunnelCacheDir(PLUGIN_ROOT);
}

function getStateFile() {
  return join(getCacheDir(), 'compaction-state.json');
}

function pruneCompactionRecords(
  epochs = {},
  resetTimestamps = {},
  maxEntries = MAX_COMPACTION_ENTRIES,
  strategicNotifiedEpochs = {},
  reinjectedCheckpoints = {},
  activityTimestamps = {}
) {
  const safeEpochs = epochs && typeof epochs === 'object' && !Array.isArray(epochs) ? epochs : {};
  const safeResets = resetTimestamps && typeof resetTimestamps === 'object' && !Array.isArray(resetTimestamps) ? resetTimestamps : {};
  const safeStrategic =
    strategicNotifiedEpochs && typeof strategicNotifiedEpochs === 'object' && !Array.isArray(strategicNotifiedEpochs)
      ? strategicNotifiedEpochs
      : {};
  const safeReinjected =
    reinjectedCheckpoints && typeof reinjectedCheckpoints === 'object' && !Array.isArray(reinjectedCheckpoints)
      ? reinjectedCheckpoints
      : {};
  const safeActivity =
    activityTimestamps && typeof activityTimestamps === 'object' && !Array.isArray(activityTimestamps)
      ? activityTimestamps
      : {};
  const allKeys = Array.from(
    new Set([
      ...Object.keys(safeEpochs),
      ...Object.keys(safeResets),
      ...Object.keys(safeStrategic),
      ...Object.keys(safeReinjected),
      ...Object.keys(safeActivity),
    ])
  ).filter((k) => k && !UNSAFE_PROTO_KEYS.has(k));
  if (allKeys.length > maxEntries) {
    const recency = (k) => Math.max(Number(safeActivity[k] || 0) || 0, Number(safeResets[k] || 0) || 0);
    allKeys.sort((a, b) => recency(b) - recency(a));
  }
  const kept = allKeys.slice(0, maxEntries);
  const nextEpochs = {};
  const nextResets = {};
  const nextStrategic = {};
  const nextReinjected = {};
  const nextActivity = {};
  for (const k of kept) {
    if (Object.hasOwn(safeEpochs, k)) nextEpochs[k] = safeEpochs[k];
    if (Object.hasOwn(safeResets, k)) nextResets[k] = safeResets[k];
    if (Object.hasOwn(safeStrategic, k)) nextStrategic[k] = safeStrategic[k];
    if (Object.hasOwn(safeReinjected, k)) nextReinjected[k] = safeReinjected[k];
    if (Object.hasOwn(safeActivity, k)) nextActivity[k] = safeActivity[k];
  }
  return {
    epochs: nextEpochs,
    resetTimestamps: nextResets,
    strategicNotifiedEpochs: nextStrategic,
    reinjectedCheckpoints: nextReinjected,
    activityTimestamps: nextActivity,
  };
}

/**
 * Normalizes conversation ID by stripping workspace suffix (`__<8-hex>`) and rejecting prototype keys.
 * @param {string} [rawCid='default']
 * @returns {string}
 */
export function normalizeCompactionConvoId(rawCid = 'default') {
  const clean = String(rawCid || 'default').trim().replace(/^["'\s]+|["'\s]+$/g, '') || 'default';
  const stripped = clean.replace(/__[0-9a-f]{8}$/i, '') || 'default';
  return UNSAFE_PROTO_KEYS.has(stripped) ? 'default' : stripped;
}

const NON_BOUNDARY_STEP_TYPES = new Set([
  'GENERIC',
  'USER_INPUT',
  'PLANNER_RESPONSE',
  'TOOL_CALL',
  'TOOL_RESULT',
]);
const ALLOWED_BOUNDARY_STEP_TYPES = new Set(['SYSTEM', 'SYSTEM_MESSAGE', 'SUMMARY', 'COMPACTION']);

/**
 * Checks whether a transcript step represents a compaction boundary (IDE CHECKPOINT or CONTEXT_SUMMARY).
 * Rejects tool outputs (`GENERIC`) and chat turns (`USER_INPUT`/`PLANNER_RESPONSE`) that merely quote markers.
 * @param {object} step
 * @returns {boolean}
 */
export function isCompactionBoundaryStep(step) {
  if (!step || typeof step !== 'object') return false;
  const typeUpper = String(step.type || '').trim().toUpperCase();
  if (typeUpper === 'CHECKPOINT') return true;
  if (NON_BOUNDARY_STEP_TYPES.has(typeUpper)) return false;
  if (typeUpper && !ALLOWED_BOUNDARY_STEP_TYPES.has(typeUpper)) return false;
  const sourceUpper = String(step.source || '').trim().toUpperCase();
  if (sourceUpper === 'USER_EXPLICIT' || (!typeUpper && sourceUpper === 'MODEL')) return false;
  const content = typeof step.content === 'string' ? step.content : '';
  if (!content) return false;
  const trimmed = content.trimStart();
  return (
    trimmed.startsWith('<CONTEXT_SUMMARY>') ||
    /^#\s*Resuming from a compaction/.test(trimmed) ||
    /(?:^|\r?\n)\s*<SYSTEM_MESSAGE>\s*(?:<CONTEXT_SUMMARY>|#\s*Resuming from a compaction)/.test(trimmed)
  );
}

/**
 * Обеспечивает существование директории кэша.
 */
function ensureCacheDir() {
  ensureTunnelCacheDir(getCacheDir());
}

/**
 * Оценивает количество токенов в тексте с учётом веса кириллицы (~2.2 симв/ток) и латиницы/кода (~4 симв/ток).
 * @param {string} text
 * @returns {number}
 */
function estimateTextTokens(text = '') {
  if (!text || typeof text !== 'string') return 0;
  let cyr = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x0400 && code <= 0x04ff) cyr++;
  }
  const nonCyr = text.length - cyr;
  return Math.round(cyr / 2.2 + nonCyr / 4);
}

/**
 * Загружает состояние эпох сжатия без гонок через safe-json.
 * @param {boolean} [readOnly=false]
 * @returns {{ epochs: Record<string, number>, totalCompactions: number }}
 */
function loadCompactionState(readOnly = false) {
  const defaultStateFactory = () => ({
    epochs: {},
    resetTimestamps: {},
    strategicNotifiedEpochs: {},
    reinjectedCheckpoints: {},
    activityTimestamps: {},
    totalCompactions: 0,
  });
  const stateFile = getStateFile();
  if (!readOnly) {
    ensureCacheDir();
  } else if (!existsSync(stateFile)) {
    return defaultStateFactory();
  }
  const raw = safeReadJsonSync(
    stateFile,
    defaultStateFactory,
    { selfHeal: !readOnly }
  );
  return {
    epochs: raw && raw.epochs && typeof raw.epochs === 'object' ? raw.epochs : {},
    resetTimestamps: raw && raw.resetTimestamps && typeof raw.resetTimestamps === 'object' ? raw.resetTimestamps : {},
    strategicNotifiedEpochs:
      raw && raw.strategicNotifiedEpochs && typeof raw.strategicNotifiedEpochs === 'object'
        ? raw.strategicNotifiedEpochs
        : {},
    reinjectedCheckpoints:
      raw && raw.reinjectedCheckpoints && typeof raw.reinjectedCheckpoints === 'object'
        ? raw.reinjectedCheckpoints
        : {},
    activityTimestamps:
      raw && raw.activityTimestamps && typeof raw.activityTimestamps === 'object'
        ? raw.activityTimestamps
        : {},
    totalCompactions: Number(raw?.totalCompactions || 0),
  };
}

/**
 * Сохраняет состояние эпох сжатия (атомарно через safe-json).
 * @param {object} state
 */
function saveCompactionState(state) {
  ensureCacheDir();
  try {
    atomicWriteJsonSync(getStateFile(), state, { spaces: 0 });
  } catch {}
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_WAIT_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  const waitMs = Math.max(1, Math.min(250, Math.round(Number(ms) || 1)));
  try {
    Atomics.wait(SLEEP_WAIT_ARR, 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) { /* fallback busy-wait */ }
  }
}

function stripXmlLikeBlocksLinear(raw = '') {
  const text = String(raw || '');
  if (!text || !text.includes('<')) return text;
  const lower = text.toLowerCase();
  const out = [];
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf('<', pos);
    if (lt === -1) {
      out.push(text.slice(pos));
      break;
    }
    const gt = text.indexOf('>', lt + 1);
    if (gt === -1) {
      out.push(text.slice(pos));
      break;
    }
    const inside = text.slice(lt + 1, gt).trim();
    const tagMatch = /^([a-zA-Z_][a-zA-Z0-9_:-]*)(?:\s|$|\/)/.exec(inside);
    if (!tagMatch) {
      if (inside.startsWith('/') || inside.startsWith('!') || inside.startsWith('?')) {
        out.push(text.slice(pos, lt), ' ');
        pos = gt + 1;
      } else {
        out.push(text.slice(pos, lt + 1));
        pos = lt + 1;
      }
      continue;
    }
    out.push(text.slice(pos, lt), ' ');
    if (inside.endsWith('/')) {
      pos = gt + 1;
      continue;
    }
    const closeTag = `</${tagMatch[1].toLowerCase()}>`;
    const closeIdx = lower.indexOf(closeTag, gt + 1);
    pos = closeIdx !== -1 ? closeIdx + closeTag.length : gt + 1;
  }
  return out.join('');
}

function atomicWriteTextSync(filePath, text) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmpPath, text, 'utf-8');
    const maxAttempts = 12;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_FS_CODES.has(err?.code) || attempt === maxAttempts) {
          throw err;
        }
        sleepSyncMs(Math.min(60, 6 * attempt));
      }
    }
    if (!renamed && lastErr) throw lastErr;
  } finally {
    if (!renamed && existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch {}
    }
  }
}

function pruneCompactionDigests(maxKeep = 10) {
  try {
    const cacheDir = getCacheDir();
    if (!existsSync(cacheDir)) return;
    const files = [];
    for (const ent of readdirSync(cacheDir, { withFileTypes: true })) {
      if (ent.isFile() && /^compaction-digest-.*\.md$/i.test(ent.name)) {
        const fullPath = join(cacheDir, ent.name);
        try {
          const st = statSync(fullPath);
          if (st.size === 0) {
            try { unlinkSync(fullPath); } catch {}
            continue;
          }
          files.push({ fullPath, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
    if (files.length <= maxKeep) return;
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = maxKeep; i < files.length; i++) {
      try {
        unlinkSync(files[i].fullPath);
      } catch {}
    }
  } catch {}
}

/**
 * Быстро читает конец transcript.jsonl без загрузки многомегабайтного файла целиком (Tail-Read 256 КБ).
 * Распознаёт границы CHECKPOINT и <CONTEXT_SUMMARY> для сброса счётчика и учитывает вес кириллицы.
 * @param {string} transcriptPath Путь к transcript.jsonl
 * @param {number} [tailBytes=262144] Размер считываемого с конца буфера
 * @returns {{ lastStepPromptTokens: number, approxSteps: number, fileSize: number, contextSummaryReset: boolean, hasExplicitTokens: boolean }}
 */
export function fastPeekTranscriptTail(transcriptPath, tailBytes = 262144, _fs = null) {
  const fsExistsSync = _fs?.existsSync || existsSync;
  const fsStatSync = _fs?.statSync || statSync;
  const fsOpenSync = _fs?.openSync || openSync;
  const fsReadSync = _fs?.readSync || readSync;
  const fsCloseSync = _fs?.closeSync || closeSync;

  if (!transcriptPath || !fsExistsSync(transcriptPath)) {
    return { lastStepPromptTokens: 0, approxSteps: 0, fileSize: 0, contextSummaryReset: false, hasExplicitTokens: false, checkpointKey: null };
  }

  let stat;
  try {
    stat = fsStatSync(transcriptPath);
  } catch {
    return { lastStepPromptTokens: 0, approxSteps: 0, fileSize: 0, contextSummaryReset: false, hasExplicitTokens: false, checkpointKey: null };
  }

  const fileSize = stat.size;
  if (fileSize === 0) {
    return { lastStepPromptTokens: 0, approxSteps: 0, fileSize: 0, contextSummaryReset: false, hasExplicitTokens: false, checkpointKey: null };
  }

  const bytesToRead = Math.min(fileSize, tailBytes);
  const buffer = Buffer.alloc(bytesToRead);
  const position = fileSize - bytesToRead;

  let fd = null;
  let bytesRead = 0;
  try {
    fd = fsOpenSync(transcriptPath, 'r');
    bytesRead = fsReadSync(fd, buffer, 0, bytesToRead, position);
  } catch {
    return { lastStepPromptTokens: 0, approxSteps: 0, fileSize, contextSummaryReset: false, hasExplicitTokens: false, checkpointKey: null };
  } finally {
    if (fd !== null) {
      try {
        fsCloseSync(fd);
      } catch {}
    }
  }

  if (!Number.isFinite(bytesRead) || bytesRead <= 0) {
    return { lastStepPromptTokens: 0, approxSteps: 0, fileSize: 0, contextSummaryReset: false, hasExplicitTokens: false, checkpointKey: null };
  }

  const tailText = buffer.toString('utf-8', 0, bytesRead);
  const rawLines = tailText.split('\n');

  // Отбрасываем самую первую (потенциально неполную) строку, если файл больше считанного буфера
  const validLines = fileSize > tailBytes && rawLines.length > 1
    ? rawLines.slice(1)
    : rawLines;

  let lastStepPromptTokens = 0;
  let lastStepIndex = -1;
  let parsedStepsInTail = 0;
  let postResetTokens = 0;
  let totalTailTokens = 0;
  let contextSummaryReset = false;
  let hasExplicitTokens = false;
  let checkpointKey = null;

  for (let i = validLines.length - 1; i >= 0; i--) {
    const line = validLines[i].trim();
    if (!line) continue;
    if (
      lastStepPromptTokens > 0 &&
      lastStepIndex >= 0 &&
      !line.includes('CHECKPOINT') &&
      !line.includes('checkpoint') &&
      !line.includes('<CONTEXT_SUMMARY>') &&
      !line.includes('Resuming from a compaction')
    ) {
      continue;
    }
    try {
      const step = JSON.parse(line);
      if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
      parsedStepsInTail++;
      if (lastStepIndex === -1 && typeof step.step_index === 'number') {
        lastStepIndex = step.step_index;
      }
      const stepContent = typeof step.content === 'string' ? step.content : '';
      const stepTok = estimateTextTokens(stepContent) + (typeof step.thinking === 'string' ? estimateTextTokens(step.thinking) : 0);
      totalTailTokens += stepTok;

      // Check compaction boundary BEFORE reading tokens: IDE CHECKPOINT steps carry pre-compaction cache_read_tokens
      if (isCompactionBoundaryStep(step)) {
        contextSummaryReset = true;
        const rawCpId =
          (typeof step.created_at === 'string' && step.created_at.trim()) ||
          (typeof step.timestamp === 'string' && step.timestamp.trim()) ||
          (typeof step.step_index === 'number' ? `step:${step.step_index}` : '') ||
          `cp:${String(step.type || 'reset')}:${stepContent.slice(0, 64).replace(/\s+/g, ' ').trim()}`;
        checkpointKey = rawCpId.slice(0, 96);
        postResetTokens += stepTok;
        break;
      }

      postResetTokens += stepTok;

      if (lastStepPromptTokens === 0 && (step.input_tokens || step.cache_read_tokens)) {
        lastStepPromptTokens = Number(step.input_tokens || 0) + Number(step.cache_read_tokens || 0);
        hasExplicitTokens = true;
      }
    } catch {}
  }

  let approxSteps = 0;
  if (lastStepIndex >= 0) {
    approxSteps = lastStepIndex + 1;
  } else if (parsedStepsInTail > 0 && bytesRead > 0) {
    approxSteps = Math.max(parsedStepsInTail, Math.round((parsedStepsInTail / bytesRead) * fileSize));
  } else {
    approxSteps = Math.max(1, Math.round(fileSize / 1500));
  }

  if (lastStepPromptTokens === 0) {
    if (contextSummaryReset) {
      lastStepPromptTokens = postResetTokens;
    } else if (fileSize <= tailBytes && totalTailTokens > 0) {
      lastStepPromptTokens = totalTailTokens;
    } else if (bytesRead > 0 && totalTailTokens > 0) {
      lastStepPromptTokens = Math.round((totalTailTokens / bytesRead) * fileSize);
    } else {
      lastStepPromptTokens = Math.round(fileSize / 4);
    }
  }

  return { lastStepPromptTokens, approxSteps, fileSize, contextSummaryReset, hasExplicitTokens, checkpointKey };
}

/**
 * Находит активный путь к transcript.jsonl без сканирования чужих диалогов, если conversationId задан явно.
 * @param {string} [preferredPath='']
 * @param {string} [conversationId='']
 * @returns {{ transcriptPath: string|null, conversationId: string|null }}
 */
function resolveTranscriptPath(preferredPath = '', conversationId = '') {
  const explicitProvided = Boolean(
    (preferredPath && String(preferredPath).trim()) ||
    (conversationId && String(conversationId).trim())
  );

  if (preferredPath && existsSync(preferredPath)) {
    return { transcriptPath: preferredPath, conversationId: conversationId || null };
  }

  const brainRoots = ['antigravity', 'antigravity-ide', 'antigravity-cli']
    .map((d) => join(homedir(), '.gemini', d, 'brain'))
    .filter((p) => existsSync(p));
  if (brainRoots.length === 0) {
    return { transcriptPath: null, conversationId: conversationId || null };
  }

  const baseCid = conversationId
    ? normalizeCompactionConvoId(conversationId).replace(/[^a-zA-Z0-9_-]/g, '')
    : '';

  // Если передан конкретный conversationId — проверяем строго его папку
  if (baseCid) {
    for (const bDir of brainRoots) {
      const directPath = join(bDir, baseCid, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(directPath)) {
        return { transcriptPath: directPath, conversationId: baseCid };
      }
    }
  }

  if (explicitProvided) {
    return { transcriptPath: null, conversationId: baseCid || null };
  }

  // Только если ни путь, ни conversationId не указаны — ищем самый свежий основной диалог (исключая субагентов)
  let latestMainPath = null;
  let latestMainMtime = 0;
  let latestMainConvo = null;
  let latestAnyPath = null;
  let latestAnyMtime = 0;
  let latestAnyConvo = null;

  for (const brainDir of brainRoots) {
    try {
      const entries = readdirSync(brainDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const tPath = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (existsSync(tPath)) {
          try {
            const st = statSync(tPath);
            if (st.mtimeMs > latestAnyMtime) {
              latestAnyMtime = st.mtimeMs;
              latestAnyPath = tPath;
              latestAnyConvo = ent.name;
            }
            if (!isSubagentTranscriptFile(tPath) && st.mtimeMs > latestMainMtime) {
              latestMainMtime = st.mtimeMs;
              latestMainPath = tPath;
              latestMainConvo = ent.name;
            }
          } catch {}
        }
      }
    } catch {}
  }

  return {
    transcriptPath: latestMainPath || latestAnyPath,
    conversationId: latestMainPath ? latestMainConvo : latestAnyConvo,
  };
}

/**
 * Извлекает шаги и информацию об использовании токенов из transcript.jsonl.
 * @param {string} transcriptPath
 * @returns {{ steps: Array<object>, lastStepPromptTokens: number, totalSteps: number }}
 */
function parseTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) {
    return { steps: [], lastStepPromptTokens: 0, totalSteps: 0 };
  }

  try {
    if (!statSync(transcriptPath).isFile()) {
      return { steps: [], lastStepPromptTokens: 0, totalSteps: 0 };
    }
    const content = readFileSync(transcriptPath, 'utf-8');
    const lines = content.split('\n');
    const steps = [];
    let lastStepPromptTokens = 0;

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const step = JSON.parse(line);
        if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
        steps.push(step);
        if (step.input_tokens || step.cache_read_tokens) {
          lastStepPromptTokens = Number(step.input_tokens || 0) + Number(step.cache_read_tokens || 0);
        }
      } catch {}
    }

    // Если токены не были явно указаны в объектах шагов, производим эвристическую оценку (chars / 4)
    if (lastStepPromptTokens === 0 && steps.length > 0) {
      const totalChars = steps.reduce((sum, s) => sum + (s && typeof s.content === 'string' ? s.content.length : 0), 0);
      lastStepPromptTokens = Math.round(totalChars / 4);
    }

    return { steps, lastStepPromptTokens, totalSteps: steps.length };
  } catch (err) {
    console.error('[compactor] Failed to parse transcript:', err);
    return { steps: [], lastStepPromptTokens: 0, totalSteps: 0 };
  }
}

/**
 * Best-effort non-blocking archive of pre-compaction digest to live RAM daemon for RepairKV recall.
 * @param {object} [params]
 * @returns {Promise<boolean>}
 */
export function postCompactionArchiveBestEffort(opts = {}) {
  const { convoId = 'default', wsPath = '', rawText = '', timeoutMs = 45 } = opts && typeof opts === 'object' ? opts : {};
  try {
    if (!rawText || typeof rawText !== 'string') return Promise.resolve(false);
    const daemonFile = join(getCacheDir(), 'ram-daemon.json');
    if (!existsSync(daemonFile)) return Promise.resolve(false);
    const info = safeReadJsonSync(daemonFile, null, { selfHeal: false });
    if (!info || typeof info !== 'object') return Promise.resolve(false);

    const isValidDaemonCandidate = (entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const p = Number(entry.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
      const tok = typeof entry.token === 'string' ? entry.token : String(entry.token ?? '');
      if (!tok.trim() || !/^[\t\x20-\x7e]+$/.test(tok)) return false;
      return isPidAlive(entry.pid);
    };

    const candidates = [];
    if (info.instances && typeof info.instances === 'object') {
      for (const inst of Object.values(info.instances)) {
        if (isValidDaemonCandidate(inst)) {
          candidates.push(inst);
        }
      }
    }
    if (candidates.length === 0 && isValidDaemonCandidate(info)) {
      candidates.push(info);
    }
    if (candidates.length === 0) return Promise.resolve(false);

    let chosen = null;
    if (wsPath) {
      const absTarget = resolve(wsPath);
      const normTarget = process.platform === 'win32' ? absTarget.toLowerCase() : absTarget;
      chosen = candidates.find(
        (c) =>
          Array.isArray(c.workspaces) &&
          c.workspaces.some((w) => {
            const nw = process.platform === 'win32' ? resolve(String(w)).toLowerCase() : resolve(String(w));
            return nw === normTarget;
          })
      );
    }
    if (!chosen) {
      candidates.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
      chosen = candidates[0];
    }
    const chosenPort = Number(chosen?.port);
    const chosenToken = typeof chosen?.token === 'string' ? chosen.token : String(chosen?.token ?? '');
    if (
      !Number.isInteger(chosenPort) ||
      chosenPort < 1 ||
      chosenPort > 65535 ||
      !chosenToken.trim() ||
      !/^[\t\x20-\x7e]+$/.test(chosenToken)
    ) {
      return Promise.resolve(false);
    }

    const payload = JSON.stringify({
      convoId: String(convoId || 'default'),
      wsPath: String(wsPath || ''),
      rawText,
    });
    return new Promise((resolveArchive) => {
      let settled = false;
      let req = null;
      let timer = null;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolveArchive(ok);
      };
      try {
        timer = setTimeout(() => {
          try { req?.destroy(); } catch {}
          done(false);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        req = http.request(
          {
            hostname: '127.0.0.1',
            port: chosenPort,
            path: '/hook/compaction-archive',
            method: 'POST',
            timeout: timeoutMs,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
              'x-ram-token': chosenToken,
            },
          },
          (res) => {
            res.on('error', () => {
              done(false);
            });
            res.on('aborted', () => {
              done(false);
            });
            res.resume();
            res.on('end', () => {
              done(res.statusCode >= 200 && res.statusCode < 300);
            });
          }
        );
        req.on('socket', (sock) => {
          if (typeof sock?.unref === 'function') sock.unref();
        });
        req.on('timeout', () => {
          try { req?.destroy(); } catch {}
          done(false);
        });
        req.on('error', () => {
          done(false);
        });
        req.end(payload);
      } catch {
        try { req?.destroy(); } catch {}
        done(false);
      }
    });
  } catch {
    return Promise.resolve(false);
  }
}

const ANCHOR_CONSTRAINT_RE =
  /(?:^|[\s,(])(?:нельзя|не\s+трогай(?:те)?|не\s+меняй(?:те)?|не\s+ломай(?:те)?|не\s+удаляй(?:те)?|не\s+используй(?:те)?|обязательно|строго|без\s+ломки|сохрани(?:ть)?\s+обратн|must\s+not|do\s+not|don't\s+(?:touch|break|change|use|remove)|never\s+(?:use|modify|overwrite|delete)|strictly\s+|backward(?:s)?\s+compat)/i;
const ANCHOR_REJECTED_RE =
  /(?:^|[\s,(])(?:отклонил[аи]?|отказал(?:ись|ся)\s+от|не\s+подходит|не\s+будем\s+(?:делать|использовать|добавлять)|вместо\s+этого|rejected|ruled\s+out|won't\s+use|avoid\s+using|non-goal)/i;
const ANCHOR_OPEN_RE =
  /(?:^|[\s,(])(?:осталось|нужно\s+ещё|нужно\s+еще|следующий\s+шаг|потом\s+сдела|TODO:|FIXME:|remaining:|next\s+step:|still\s+need(?:s)?\s+to|pending:)/i;

function pushAnchorCandidate(targetList, seenSet, rawClause, maxItems = 4, maxChars = 110) {
  if (targetList.length >= maxItems) return;
  let clean = redactSecretsInText(String(rawClause || ''))
    .replace(/^[\s\-*•\d.)]+/, '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean.length < 10 || clean.startsWith('<')) return;
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, maxChars - 3).trimEnd()}...`;
  }
  const key = clean.toLowerCase();
  if (seenSet.has(key)) return;
  seenSet.add(key);
  targetList.push(clean);
}

const CODE_DUMP_CLAUSE_RE =
  /^L\d+\s*:|^\d+\s*:\s{2,}|^\d+\s*:\s+(?:[A-Za-z_$/*{}()[\]'"`]|$)|^(?:export\s+(?:default\s+)?|async\s+)?(?:const|let|var|function|class|return|import|if|for|while|switch|try|catch|throw)\b|^(?:\/\/|\/\*)|\/\/\s*AUD-\d+|=>|[{};]\s*$|['")\]}],\s*$|^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+\s*\(|^(?:await\s+|void\s+)?[a-z_$][A-Za-z0-9_$]*\(\s*[A-Za-z0-9_$'"`{[)]|\b[a-z_$][A-Za-z0-9_$]*\(\s*[A-Za-z_$][A-Za-z0-9_$.]*\s*,|\b(?:[a-z_$][a-z0-9]*[A-Z_$][A-Za-z0-9_$]*|[a-z]+_[a-z0-9_]+)\s*\(\s*[A-Za-z_$][A-Za-z0-9_$.]*\s*,|^[a-zA-Z_$][\w$.[\]]*\s*={1,3}\s*/;

function isCodeDumpFragment(fragment = '') {
  const s = String(fragment || '').trim();
  if (!s) return false;
  return CODE_DUMP_CLAUSE_RE.test(s);
}

/**
 * Deterministically extracts explicit constraints, rejected approaches, and open items
 * from a single user prompt or assistant summary text (zero LLM calls, linear scan).
 * @param {string} [text='']
 * @returns {{ constraints: string[], rejected: string[], openItems: string[] }}
 */
export function extractAnchoredLedgerFromPrompt(text = '') {
  const constraints = [];
  const rejected = [];
  const openItems = [];
  if (!text || typeof text !== 'string') {
    return { constraints, rejected, openItems };
  }
  const bounded = text.length > 3000 ? text.slice(0, 3000) : text;
  const withoutFences = bounded.replace(/```[\s\S]*?```/g, '\n');
  const cleaned = stripXmlLikeBlocksLinear(withoutFences);
  const clauses = [];
  let inUnclosedFence = false;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;
    if (trimmedLine.startsWith('```')) {
      inUnclosedFence = !inUnclosedFence;
      continue;
    }
    if (inUnclosedFence || isCodeDumpFragment(trimmedLine)) continue;
    for (const part of trimmedLine.split(/[.!?;]+(?:\s+|$)/)) {
      const s = part.trim();
      if (s.length >= 10 && s.length <= 240 && !isCodeDumpFragment(s)) {
        clauses.push(s);
      }
    }
  }

  const seenC = new Set();
  const seenR = new Set();
  const seenO = new Set();
  for (const clause of clauses) {
    if (ANCHOR_REJECTED_RE.test(clause)) {
      pushAnchorCandidate(rejected, seenR, clause);
    } else if (ANCHOR_CONSTRAINT_RE.test(clause)) {
      pushAnchorCandidate(constraints, seenC, clause);
    }
    if (ANCHOR_OPEN_RE.test(clause)) {
      pushAnchorCandidate(openItems, seenO, clause);
    }
  }
  return { constraints, rejected, openItems };
}

/**
 * Extracts compact anchored task ledger (constraints, rejected approaches, open items)
 * from parsed transcript steps without extra LLM calls.
 * @param {Array<object>} [steps=[]]
 * @returns {{ constraints: string[], rejected: string[], openItems: string[] }}
 */
export function extractAnchoredLedgerFromSteps(steps = []) {
  const constraints = [];
  const rejected = [];
  const openItems = [];
  if (!Array.isArray(steps) || steps.length === 0) {
    return { constraints, rejected, openItems };
  }
  const seenC = new Set();
  const seenR = new Set();
  const seenO = new Set();
  const recentSteps = steps.length > 80 ? steps.slice(-80) : steps;

  // Scan newest-first so most recent constraints/rejections/open items win priority
  for (let i = recentSteps.length - 1; i >= 0; i--) {
    const step = recentSteps[i];
    if (!step || typeof step !== 'object' || isCompactionBoundaryStep(step)) continue;
    const stepType = String(step.type || '').toUpperCase();
    const isUser = stepType === 'USER_INPUT' || (!stepType && step.source === 'USER_EXPLICIT');
    const isModel = stepType === 'PLANNER_RESPONSE' || (!stepType && step.source === 'MODEL');
    if (!isUser && !isModel) continue;

    let rawText = typeof step.content === 'string' ? step.content : '';
    if (!rawText) continue;
    if (isUser) {
      const reqMatch = rawText.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
      if (reqMatch) {
        rawText = reqMatch[1];
      } else {
        rawText = rawText
          .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
          .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
          .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
      }
    } else {
      rawText = rawText.length > 2500 ? rawText.slice(0, 2500) : rawText;
    }

    const extracted = extractAnchoredLedgerFromPrompt(rawText);
    for (const c of extracted.constraints) {
      if (isUser) pushAnchorCandidate(constraints, seenC, c);
    }
    for (const r of extracted.rejected) {
      pushAnchorCandidate(rejected, seenR, r);
    }
    for (const o of extracted.openItems) {
      pushAnchorCandidate(openItems, seenO, o);
    }
    if (constraints.length >= 4 && rejected.length >= 4 && openItems.length >= 4) {
      break;
    }
  }
  return { constraints, rejected, openItems };
}

/**
 * Создаёт замороженный дайджест ранней истории диалога.
 * @param {string} transcriptPath Путь к transcript.jsonl
 * @param {string} conversationId ID диалога
 * @param {string} [workspaceRoot=''] Путь к корню workspace
 * @returns {{ digestPath: string, compressedSteps: number, digestMarkdown: string }}
 */
export function buildCompactionDigest(transcriptPath, conversationId = '', workspaceRoot = '') {
  ensureCacheDir();
  const shortId = (conversationId || 'latest').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'latest';
  const digestPath = join(getCacheDir(), `compaction-digest-${shortId}.md`);

  const { steps } = parseTranscript(transcriptPath);
  const earlySteps = steps.slice(0, Math.max(0, steps.length - 12));

  const touchedFiles = new Set();
  const userQueries = [];
  const subagentRoles = [];
  const assistantHighlights = [];

  for (const step of earlySteps) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
    // Пользовательские запросы
    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      let text = typeof step.content === 'string' ? step.content : '';
      const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
      if (reqMatch) {
        text = reqMatch[1];
      } else {
        text = text
          .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
          .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
          .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
      }
      text = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
      if (text && !text.startsWith('<') && !text.startsWith('Error:')) {
        userQueries.push(text.slice(0, 140));
      }
    }

    const stepType = String(step.type || '').toUpperCase();
    const isModel = stepType === 'PLANNER_RESPONSE' || (!stepType && step.source === 'MODEL');
    if (isModel && typeof step.content === 'string') {
      const boundedContent = step.content.length > 4000 ? step.content.slice(0, 4000) : step.content;
      const cleanAssistant = stripXmlLikeBlocksLinear(boundedContent)
        .replace(/\r?\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanAssistant && cleanAssistant.length >= 24) {
        assistantHighlights.push(cleanAssistant.slice(0, 220));
      }
    }

    // Инструменты и файлы
    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const name = tc.name || '';
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        if (['edit_file', 'write_file', 'read_file'].includes(name)) {
          const p = args.Path || args.path || args.filePath;
          if (p) {
            const cleanBase = basename(String(p)).replace(/["'`]+$/g, '').trim();
            if (cleanBase) touchedFiles.add(cleanBase);
          }
        }
        if (name === 'invoke_subagent') {
          const role = args.Role || args.TypeName || args.role || 'Subagent';
          if (!subagentRoles.includes(role)) {
            subagentRoles.push(role);
          }
        }
      }
    }
  }

  const filesList = Array.from(touchedFiles).slice(0, 20);
  const queriesList = userQueries.slice(0, 8);
  const rawParts = [];
  if (userQueries.length > 0) {
    rawParts.push(`USER GOALS:\n${userQueries.map((q) => `- ${q}`).join('\n')}`);
  }
  if (filesList.length > 0) {
    rawParts.push(`TOUCHED FILES:\n${filesList.join(', ')}`);
  }
  if (assistantHighlights.length > 0) {
    rawParts.push(`MODEL ACTIONS & OUTCOMES:\n${assistantHighlights.map((h, idx) => `${idx + 1}. ${h}`).join('\n')}`);
  }
  const rawEarlySummaryText = redactSecretsInText(rawParts.join('\n\n').slice(0, 9000));

  const agentDiet = analyzeAgentDietTrajectoryWaste(earlySteps);
  const cpuFactBlock = extractDeterministicFactTable(earlySteps);
  const anchoredLedger = extractAnchoredLedgerFromSteps(steps);
  const ledgerLines = [];
  if (anchoredLedger.constraints.length > 0) {
    ledgerLines.push(`- Constraints: ${anchoredLedger.constraints.join('; ')}`);
  }
  if (anchoredLedger.rejected.length > 0) {
    ledgerLines.push(`- Rejected: ${anchoredLedger.rejected.join('; ')}`);
  }
  if (anchoredLedger.openItems.length > 0) {
    ledgerLines.push(`- Open: ${anchoredLedger.openItems.join('; ')}`);
  }

  const digestMarkdown = redactSecretsInText([
    `# History Digest`,
    `- Convo: \`${conversationId || 'current'}\``,
    `- Compressed steps: ${earlySteps.length} / ${steps.length}`,
    ...(agentDiet.supersededStepCount > 0
      ? [`- AgentDiet Waste: ${agentDiet.supersededStepCount} superseded steps (~${agentDiet.estimatedPrunedTokens} tok)`]
      : []),
    `- Timestamp: ${new Date().toISOString()}`,
    ``,
    `### Touched files:`,
    filesList.length > 0 ? filesList.map((f) => `- \`${f}\``).join('\n') : `- (none)`,
    ``,
    `### User goals:`,
    queriesList.length > 0 ? queriesList.map((q) => `- ${q}`).join('\n') : `- (none)`,
    ...(ledgerLines.length > 0 ? ['', '### Anchored Ledger:', ...ledgerLines] : []),
    ...(cpuFactBlock ? ['', cpuFactBlock] : []),
    ``,
    `### Subagents:`,
    subagentRoles.length > 0 ? subagentRoles.map((r) => `- ${r}`).join('\n') : `- Direct`
  ].join('\n'));

  try {
    withFileLockSync(digestPath, () => {
      atomicWriteTextSync(digestPath, digestMarkdown);
    }, { maxWaitMs: 400 });
    pruneCompactionDigests(10);
  } catch (err) {
    console.error('[compactor] Failed to write compaction digest:', err);
  }

  postCompactionArchiveBestEffort({
    convoId: conversationId || 'default',
    wsPath: workspaceRoot || '',
    rawText: digestMarkdown,
  }).catch(() => false);

  return {
    digestPath,
    compressedSteps: earlySteps.length,
    digestMarkdown,
    rawEarlySummaryText,
    agentDiet,
    anchoredLedger,
    filesList,
    queriesList,
  };
}

/**
 * AgentDiet trajectory analyzer: detects superseded observations (stale file reads
 * overwritten by later edits/re-reads, and old test-failure logs cleared by later passing runs).
 * @param {Array<object>} [steps=[]]
 * @returns {{ supersededStepCount: number, estimatedPrunedTokens: number, uniqueActiveFiles: string[] }}
 */
export function analyzeAgentDietTrajectoryWaste(steps = []) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { supersededStepCount: 0, estimatedPrunedTokens: 0, uniqueActiveFiles: [] };
  }

  const readIndexesByFile = new Map();
  const supersededIndices = new Set();
  const activeFiles = new Set();
  const pendingTestFailureIndices = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;

    const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    for (const tc of toolCalls) {
      const name = String(tc?.name || '');
      const args = tc?.args || {};
      const rawPath = args.Path || args.path || args.filePath || '';
      const normFile = rawPath ? String(rawPath).replace(/\\/g, '/').toLowerCase() : '';
      if (normFile) {
        activeFiles.add(basename(normFile));
      }

      if ((name === 'read_file' || name === 'ram_slice' || name === 'mcp_antigravity-model-router_ram-memory_ram_slice') && normFile) {
        if (!readIndexesByFile.has(normFile)) readIndexesByFile.set(normFile, []);
        const prevReads = readIndexesByFile.get(normFile);
        for (const prevIdx of prevReads) {
          if (prevIdx !== i) supersededIndices.add(prevIdx);
        }
        prevReads.length = 0;
        prevReads.push(i);
      } else if ((name === 'edit_file' || name === 'write_file') && normFile) {
        const prevReads = readIndexesByFile.get(normFile);
        if (prevReads && prevReads.length > 0) {
          for (const prevIdx of prevReads) {
            if (prevIdx !== i) supersededIndices.add(prevIdx);
          }
          prevReads.length = 0;
        }
      }
    }

    const content = typeof step.content === 'string' ? step.content : '';
    if (content) {
      const hasFail = /(?:AssertionError|✖|not ok\b|\bfail\s+[1-9]\d*)/i.test(content) || /\bFAIL\b/.test(content);
      const hasPass = /(?:\bfail\s+0\b|\b0\s+failed\b|✔.*\bpassed\b)/i.test(content) && !hasFail;
      if (hasFail) {
        pendingTestFailureIndices.push(i);
      } else if (hasPass && pendingTestFailureIndices.length > 0) {
        for (const fIdx of pendingTestFailureIndices) supersededIndices.add(fIdx);
        pendingTestFailureIndices.length = 0;
      }
    }
  }

  let estimatedPrunedTokens = 0;
  for (const idx of supersededIndices) {
    const st = steps[idx];
    const txt = typeof st?.content === 'string' ? st.content : JSON.stringify(st || '');
    estimatedPrunedTokens += Math.max(12, estimateTextTokens(txt));
  }

  return {
    supersededStepCount: supersededIndices.size,
    estimatedPrunedTokens,
    uniqueActiveFiles: Array.from(activeFiles),
  };
}

/**
 * Обогащает дайджест эпохи технической выжимкой от локальной GPU-модели (gemma4:12b) при достаточном объёме текста.
 * @param {object} digestRes
 * @param {object} [opts={}]
 */
export async function enrichCompactionDigestWithGpu(digestRes, { timeoutMs = 4500, _loadGpuEngine = null } = {}) {
  if (!digestRes || typeof digestRes !== 'object') return digestRes;
  if (!_loadGpuEngine && process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1') return digestRes;
  if (!digestRes.rawEarlySummaryText || digestRes.rawEarlySummaryText.length < 900) {
    return digestRes;
  }
  const budgetMs = Math.max(100, Number(timeoutMs) || 4500);
  const startedAt = Date.now();
  let timer = null;
  let timedOut = false;
  try {
    const workPromise = (async () => {
      try {
        const gpuMod = _loadGpuEngine
          ? await _loadGpuEngine()
          : await import('./local-gpu-engine.mjs');
        const { distillText, loadGpuConfig, isGpuChatEnabled } = gpuMod;
        if (timedOut) return digestRes;
        const cfg = loadGpuConfig();
        const chatEnabled = typeof isGpuChatEnabled === 'function'
          ? isGpuChatEnabled(cfg)
          : Boolean(cfg?.gpuEnabled && !/^(?:disabled|off|none)$/i.test(String(cfg?.gpuChatModel || '').trim()));
        if (!chatEnabled || !cfg.gpuAutoDistillLogs) {
          return digestRes;
        }
        const remainingMs = budgetMs - (Date.now() - startedAt);
        if (timedOut || remainingMs <= 0) {
          return digestRes;
        }
        const gpuRes = await distillText({
          text: digestRes.rawEarlySummaryText,
          query: 'Summarize completed code changes, architectural decisions, resolved errors, and pending items.',
          mode: 'general',
          maxOutputTokens: 260,
          timeoutMs: remainingMs,
          strictTimeout: true,
          minFreeVramMb: 5500,
        });
        if (timedOut) return digestRes;
        if (gpuRes?.ok && gpuRes.summary) {
          const safeGpuSummary = redactSecretsInText(gpuRes.summary);
          const updatedMarkdown = redactSecretsInText(`${digestRes.digestMarkdown}\n\n### 🎮 Local GPU Technical Summary (${gpuRes.model}):\n${safeGpuSummary}\n`);
          if (digestRes.digestPath && !timedOut) {
            try {
              withFileLockSync(digestRes.digestPath, () => {
                atomicWriteTextSync(digestRes.digestPath, updatedMarkdown);
              }, { maxWaitMs: 400 });
            } catch {}
          }
          return {
            ...digestRes,
            digestMarkdown: updatedMarkdown,
            gpuSummary: safeGpuSummary,
          };
        }
        return digestRes;
      } catch {
        return digestRes;
      }
    })();
    const timeoutPromise = new Promise((resolveTimeout) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolveTimeout(digestRes);
      }, budgetMs);
    });
    return await Promise.race([workPromise, timeoutPromise]);
  } catch {
    return digestRes;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Проверяет границы эпох KV-кэша и выставляет уведомление только при наступлении новой эпохи.
 * Между эпохами НЕ добавляет мутирующих инструкций, сохраняя 100% стабильность кэша.
 * @param {object} params
 * @param {string} [params.conversationId=''] ID диалога
 * @param {string} [params.transcriptPath=''] Путь к transcript.jsonl
 * @param {number} [params.thresholdTokens=120000] Порог токенов одной эпохи
 * @param {boolean} [params.readOnly=false] Режим чтения (без записи состояния и генерации дайджеста, например для UI-поллинга)
 * @returns {Promise<{ epoch: number, lastPromptTokens: number, tokensInEpoch: number, thresholdTokens: number, fillPercent: number, totalFillPercent: number, needsCompaction: boolean, digestPath: string|null, compactionNotice: string|null, activeModel: string|null }>}
 */
const VALID_PHASE_TRANSITIONS = new Set(['explore_to_edit', 'verify_passed', 'milestone_done']);

export async function checkHistoryCompaction(rawOpts = {}) {
  const {
    conversationId = '',
    transcriptPath = '',
    thresholdTokens,
    readOnly = false,
    workspaceRoot = '',
    phaseTransition = '',
    strategicMinFillRatio = 0.55,
    lang = 'ru',
    modelProfile: callerModelProfile = null,
    skipThresholdAutoScale = false,
  } = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {});
  const resolvedLang = normalizeLang(lang, 'ru');
  const isEn = resolvedLang === 'en';
  const resolved = resolveTranscriptPath(transcriptPath, conversationId);
  const rawConvoId = String(resolved.conversationId || conversationId || 'default').trim() || 'default';
  const safeRawConvoId = UNSAFE_PROTO_KEYS.has(rawConvoId) ? 'default' : rawConvoId;
  const convoId = normalizeCompactionConvoId(safeRawConvoId);
  const modelProfile = callerModelProfile !== null && callerModelProfile !== undefined
    ? callerModelProfile
    : peekActiveModelFromTranscript(resolved.transcriptPath || '', convoId);
  const rawThresh =
    thresholdTokens === undefined || thresholdTokens === null || thresholdTokens === ''
      ? 0
      : Number(thresholdTokens);
  const hasExplicitThreshold = Number.isFinite(rawThresh) && rawThresh > 0;
  const effectiveThreshold = skipThresholdAutoScale
    ? (hasExplicitThreshold ? Math.max(20_000, Math.round(rawThresh)) : 120000)
    : resolveEffectiveCompactionThreshold(hasExplicitThreshold ? rawThresh : null, modelProfile);

  // Используем сверхбыстрый Tail-Read 256 КБ (<2 мс) с распознаванием сброса CHECKPOINT / <CONTEXT_SUMMARY>
  const tailInfo = fastPeekTranscriptTail(resolved.transcriptPath);
  const lastStepPromptTokens = tailInfo.lastStepPromptTokens;
  const currentEpoch = effectiveThreshold > 0 ? Math.floor(lastStepPromptTokens / effectiveThreshold) : 0;
  const tokensInEpoch = effectiveThreshold > 0 ? lastStepPromptTokens % effectiveThreshold : 0;
  const fillPercent = effectiveThreshold > 0
    ? Math.min(100, Math.round((tokensInEpoch / effectiveThreshold) * 100))
    : 0;
  const totalFillPercent = effectiveThreshold > 0
    ? Math.round((lastStepPromptTokens / effectiveThreshold) * 100)
    : 0;

  const state = loadCompactionState(readOnly);
  const savedBase = Object.hasOwn(state.epochs, convoId) ? Number(state.epochs[convoId] || 0) : 0;
  const savedRaw = Object.hasOwn(state.epochs, safeRawConvoId) ? Number(state.epochs[safeRawConvoId] || 0) : 0;
  let savedEpoch = Math.max(savedBase, savedRaw);

  const explicitDropReset =
    tailInfo.hasExplicitTokens &&
    lastStepPromptTokens > 0 &&
    currentEpoch < savedEpoch &&
    lastStepPromptTokens < savedEpoch * effectiveThreshold * 0.85;

  if ((tailInfo.contextSummaryReset || explicitDropReset) && currentEpoch < savedEpoch) {
    if (!readOnly) {
      updateJsonAtomicSync(
        getStateFile(),
        () => ({ epochs: {}, resetTimestamps: {}, strategicNotifiedEpochs: {}, reinjectedCheckpoints: {}, activityTimestamps: {}, totalCompactions: 0 }),
        (st) => {
          const epochs = st?.epochs && typeof st.epochs === 'object' ? { ...st.epochs } : {};
          const resetTimestamps = st?.resetTimestamps && typeof st.resetTimestamps === 'object' ? { ...st.resetTimestamps } : {};
          const strategicNotifiedEpochs =
            st?.strategicNotifiedEpochs && typeof st.strategicNotifiedEpochs === 'object'
              ? { ...st.strategicNotifiedEpochs }
              : {};
          const reinjectedCheckpoints =
            st?.reinjectedCheckpoints && typeof st.reinjectedCheckpoints === 'object'
              ? { ...st.reinjectedCheckpoints }
              : {};
          const activityTimestamps =
            st?.activityTimestamps && typeof st.activityTimestamps === 'object'
              ? { ...st.activityTimestamps }
              : {};
          epochs[convoId] = currentEpoch;
          if (safeRawConvoId !== convoId) {
            delete epochs[safeRawConvoId];
            delete strategicNotifiedEpochs[safeRawConvoId];
            delete reinjectedCheckpoints[safeRawConvoId];
            delete activityTimestamps[safeRawConvoId];
          }
          delete strategicNotifiedEpochs[convoId];
          const nowTs = Date.now();
          resetTimestamps[convoId] = nowTs;
          activityTimestamps[convoId] = nowTs;
          const pruned = pruneCompactionRecords(
            epochs,
            resetTimestamps,
            MAX_COMPACTION_ENTRIES,
            strategicNotifiedEpochs,
            reinjectedCheckpoints,
            activityTimestamps
          );
          return { ...pruned, totalCompactions: Number(st?.totalCompactions || 0) };
        },
        { spaces: 0 }
      );
      try { invalidateReadCacheForConvo(convoId); } catch {}
      if (state.strategicNotifiedEpochs && typeof state.strategicNotifiedEpochs === 'object') {
        delete state.strategicNotifiedEpochs[convoId];
        if (safeRawConvoId !== convoId) {
          delete state.strategicNotifiedEpochs[safeRawConvoId];
        }
      }
    }
    savedEpoch = currentEpoch;
  }

  let needsCompaction = false;
  let epochHandledByConcurrentRacer = false;
  let strategicCompactionSuggested = false;
  let postCompactionReinject = false;
  let postCompactionLedgerNotice = null;
  let anchoredLedger = null;
  let digestPath = null;
  let compactionNotice = null;
  let earlyDigestRes = null;
  const cleanPhase = VALID_PHASE_TRANSITIONS.has(String(phaseTransition || '').trim())
    ? String(phaseTransition).trim()
    : '';

  // Тихое фоновое создание дайджеста при достижении промежуточного порога длинного диалога (approxSteps >= 40)
  const shortId = (convoId || 'latest').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'latest';
  const expectedDigestFile = join(getCacheDir(), `compaction-digest-${shortId}.md`);
  if (!readOnly && tailInfo.approxSteps >= 40 && !existsSync(expectedDigestFile) && resolved.transcriptPath) {
    try {
      earlyDigestRes = buildCompactionDigest(resolved.transcriptPath, convoId, workspaceRoot);
      digestPath = earlyDigestRes.digestPath;
      anchoredLedger = earlyDigestRes.anchoredLedger || anchoredLedger;
    } catch {}
  }

  // Одноразовая авто-инъекция Anchored Task Ledger сразу после CHECKPOINT / /compact
  if (tailInfo.contextSummaryReset && tailInfo.checkpointKey) {
    const cpKey = String(tailInfo.checkpointKey);
    const prevBaseCp = Object.hasOwn(state.reinjectedCheckpoints, convoId) ? String(state.reinjectedCheckpoints[convoId] || '') : '';
    const prevRawCp = Object.hasOwn(state.reinjectedCheckpoints, safeRawConvoId)
      ? String(state.reinjectedCheckpoints[safeRawConvoId] || '')
      : '';
    if (prevBaseCp !== cpKey && prevRawCp !== cpKey) {
      if (readOnly) {
        postCompactionReinject = true;
      } else {
        let claimedNow = false;
        updateJsonAtomicSync(
          getStateFile(),
          () => ({ epochs: {}, resetTimestamps: {}, strategicNotifiedEpochs: {}, reinjectedCheckpoints: {}, activityTimestamps: {}, totalCompactions: 0 }),
          (st) => {
            const epochs = st?.epochs && typeof st.epochs === 'object' ? { ...st.epochs } : {};
            const resetTimestamps = st?.resetTimestamps && typeof st.resetTimestamps === 'object' ? { ...st.resetTimestamps } : {};
            const strategicNotifiedEpochs =
              st?.strategicNotifiedEpochs && typeof st.strategicNotifiedEpochs === 'object'
                ? { ...st.strategicNotifiedEpochs }
                : {};
            const reinjectedCheckpoints =
              st?.reinjectedCheckpoints && typeof st.reinjectedCheckpoints === 'object'
                ? { ...st.reinjectedCheckpoints }
                : {};
            const activityTimestamps =
              st?.activityTimestamps && typeof st.activityTimestamps === 'object'
                ? { ...st.activityTimestamps }
                : {};
            const curBase = Object.hasOwn(reinjectedCheckpoints, convoId) ? String(reinjectedCheckpoints[convoId] || '') : '';
            const curRaw = Object.hasOwn(reinjectedCheckpoints, safeRawConvoId)
              ? String(reinjectedCheckpoints[safeRawConvoId] || '')
              : '';
            if (curBase === cpKey || curRaw === cpKey) {
              return st;
            }
            reinjectedCheckpoints[convoId] = cpKey;
            delete strategicNotifiedEpochs[convoId];
            if (safeRawConvoId !== convoId) {
              delete reinjectedCheckpoints[safeRawConvoId];
              delete strategicNotifiedEpochs[safeRawConvoId];
              delete activityTimestamps[safeRawConvoId];
            }
            const nowTs = Date.now();
            resetTimestamps[convoId] = nowTs;
            activityTimestamps[convoId] = nowTs;
            claimedNow = true;
            const pruned = pruneCompactionRecords(
              epochs,
              resetTimestamps,
              MAX_COMPACTION_ENTRIES,
              strategicNotifiedEpochs,
              reinjectedCheckpoints,
              activityTimestamps
            );
            return { ...pruned, totalCompactions: Number(st?.totalCompactions || 0) };
          },
          { spaces: 0 }
        );

        if (claimedNow) {
          try { invalidateReadCacheForConvo(convoId); } catch {}
          if (state.strategicNotifiedEpochs && typeof state.strategicNotifiedEpochs === 'object') {
            delete state.strategicNotifiedEpochs[convoId];
            if (safeRawConvoId !== convoId) {
              delete state.strategicNotifiedEpochs[safeRawConvoId];
            }
          }
          let cpDigestRes = earlyDigestRes;
          if (!cpDigestRes && resolved.transcriptPath) {
            try {
              cpDigestRes = buildCompactionDigest(resolved.transcriptPath, convoId, workspaceRoot);
              digestPath = cpDigestRes?.digestPath || digestPath;
            } catch {}
          }
          if (cpDigestRes?.anchoredLedger) {
            anchoredLedger = cpDigestRes.anchoredLedger;
          }
          const formattedLedger = formatPostCompactionLedger(workspaceRoot, {
            digestLedger: anchoredLedger,
            digestGoals: cpDigestRes?.queriesList || [],
            digestFiles: cpDigestRes?.filesList || [],
            lang: resolvedLang,
            maxChars: 1100,
          });
          if (formattedLedger) {
            postCompactionReinject = true;
            postCompactionLedgerNotice = formattedLedger;
          }
        }
      }
    }
  }

  // Ключевая логика: только при переходе на НОВУЮ эпоху (> savedEpoch и > 0)
  if (currentEpoch > savedEpoch && currentEpoch > 0) {
    if (readOnly) {
      needsCompaction = true;
      digestPath = existsSync(expectedDigestFile) ? expectedDigestFile : null;
    } else {
      let digestSummary = '';
      let preBuiltDigestRes = null;
      if (resolved.transcriptPath) {
        try {
          preBuiltDigestRes = earlyDigestRes || buildCompactionDigest(resolved.transcriptPath, convoId, workspaceRoot);
          preBuiltDigestRes = await enrichCompactionDigestWithGpu(preBuiltDigestRes, { timeoutMs: 2800 });
          digestPath = preBuiltDigestRes.digestPath;
          anchoredLedger = preBuiltDigestRes.anchoredLedger || anchoredLedger;
        } catch {}
      }

      let updatedNow = false;
      updateJsonAtomicSync(
        getStateFile(),
        () => ({ epochs: {}, resetTimestamps: {}, strategicNotifiedEpochs: {}, reinjectedCheckpoints: {}, activityTimestamps: {}, totalCompactions: 0 }),
        (st) => {
          const epochs = st?.epochs && typeof st.epochs === 'object' ? { ...st.epochs } : {};
          const resetTimestamps = st?.resetTimestamps && typeof st.resetTimestamps === 'object' ? { ...st.resetTimestamps } : {};
          const strategicNotifiedEpochs =
            st?.strategicNotifiedEpochs && typeof st.strategicNotifiedEpochs === 'object'
              ? { ...st.strategicNotifiedEpochs }
              : {};
          const reinjectedCheckpoints =
            st?.reinjectedCheckpoints && typeof st.reinjectedCheckpoints === 'object'
              ? { ...st.reinjectedCheckpoints }
              : {};
          const activityTimestamps =
            st?.activityTimestamps && typeof st.activityTimestamps === 'object'
              ? { ...st.activityTimestamps }
              : {};
          const prevBase = Object.hasOwn(epochs, convoId) ? Number(epochs[convoId] || 0) : 0;
          const prevRaw = Object.hasOwn(epochs, safeRawConvoId) ? Number(epochs[safeRawConvoId] || 0) : 0;
          const prevEp = Math.max(prevBase, prevRaw);
          if (currentEpoch > prevEp) {
            epochs[convoId] = currentEpoch;
            if (safeRawConvoId !== convoId) {
              delete epochs[safeRawConvoId];
              delete strategicNotifiedEpochs[safeRawConvoId];
              delete reinjectedCheckpoints[safeRawConvoId];
              delete activityTimestamps[safeRawConvoId];
            }
            const nowTs = Date.now();
            resetTimestamps[convoId] = nowTs;
            activityTimestamps[convoId] = nowTs;
            updatedNow = true;
            const pruned = pruneCompactionRecords(
              epochs,
              resetTimestamps,
              MAX_COMPACTION_ENTRIES,
              strategicNotifiedEpochs,
              reinjectedCheckpoints,
              activityTimestamps
            );
            return { ...pruned, totalCompactions: Number(st?.totalCompactions || 0) + 1 };
          }
          return st;
        },
        { spaces: 0 }
      );

      if (updatedNow) {
        try { invalidateReadCacheForConvo(convoId); } catch {}
        if (preBuiltDigestRes) {
          await postCompactionArchiveBestEffort({
            convoId,
            wsPath: workspaceRoot || '',
            rawText: preBuiltDigestRes.digestMarkdown,
          });
          digestPath = preBuiltDigestRes.digestPath;
          if (preBuiltDigestRes.digestMarkdown) {
            const touchedMatch = preBuiltDigestRes.digestMarkdown.match(/### Touched files:\s*([\s\S]*?)(?=###|$)/i);
            const queryMatch = preBuiltDigestRes.digestMarkdown.match(/### User goals:\s*([\s\S]*?)(?=###|$)/i);

            const files = touchedMatch
              ? touchedMatch[1].trim().split('\n').filter(Boolean).slice(0, 6).map((l) => l.replace(/^[-*]\s*/, '').trim()).join(', ')
              : '';
            const queries = queryMatch
              ? queryMatch[1].trim().split('\n').filter(Boolean).slice(-2).map((l) => l.replace(/^[-*]\s*/, '').trim()).join(' | ')
              : '';

            const lines = [];
            if (files) lines.push(`- Files: ${files}`);
            if (queries) lines.push(`- Goals: ${queries}`);
            if (preBuiltDigestRes.gpuSummary) {
              lines.push(`- GPU Summary: ${String(preBuiltDigestRes.gpuSummary).replace(/\r?\n/g, ' ').slice(0, 220)}`);
            }
            if (lines.length > 0) {
              digestSummary = lines.join('\n');
              if (digestSummary.length > 480) {
                digestSummary = digestSummary.slice(0, 480) + '...';
              }
            }
          }
        }

        needsCompaction = true;
        const summaryBlock = digestSummary ? `\nDigest:\n${digestSummary}\n` : ' ';
        compactionNotice =
          `📦 [Autonomous Context Overflow Guard] Epoch #${currentEpoch} (${totalFillPercent}%, ~${lastStepPromptTokens} tok). ` +
          `Background digest & Session Handoff saved to \`${digestPath || '.cache/compaction-digest'}\`.` +
          summaryBlock +
          pickLang(
            resolvedLang,
            `AUTONOMOUS ACTION: At the very end of your Russian reply, add 1 concise friendly line advising the user that this chat has grown large (~${Math.round(lastStepPromptTokens / 1000)}k tok) and they can open a fresh chat (Session Handoff will auto-restore goals & touched files) or run /compact.`,
            `AUTONOMOUS ACTION: At the very end of your English reply, add 1 concise friendly line advising the user that this chat has grown large (~${Math.round(lastStepPromptTokens / 1000)}k tok) and they can open a fresh chat (Session Handoff will auto-restore goals & touched files) or run /compact.`
          );
      } else {
        epochHandledByConcurrentRacer = true;
      }
    }
  }

  // Фазовая («стратегическая») компакция между естественными границами этапов до жёсткого переполнения эпохи
  if (!needsCompaction && !epochHandledByConcurrentRacer && cleanPhase && effectiveThreshold > 0) {
    const minRatio = Math.max(0.25, Math.min(0.95, Number(strategicMinFillRatio ?? 0.55) || 0.55));
    const alreadyStrategicEpoch = Object.hasOwn(state.strategicNotifiedEpochs, convoId)
      ? Number(state.strategicNotifiedEpochs[convoId])
      : -1;
    if (tokensInEpoch >= effectiveThreshold * minRatio && alreadyStrategicEpoch !== currentEpoch) {
      if (readOnly) {
        strategicCompactionSuggested = true;
        digestPath = existsSync(expectedDigestFile) ? expectedDigestFile : null;
      } else {
        let markedNow = false;
        updateJsonAtomicSync(
          getStateFile(),
          () => ({ epochs: {}, resetTimestamps: {}, strategicNotifiedEpochs: {}, reinjectedCheckpoints: {}, activityTimestamps: {}, totalCompactions: 0 }),
          (st) => {
            const epochs = st?.epochs && typeof st.epochs === 'object' ? { ...st.epochs } : {};
            const resetTimestamps = st?.resetTimestamps && typeof st.resetTimestamps === 'object' ? { ...st.resetTimestamps } : {};
            const strategicNotifiedEpochs =
              st?.strategicNotifiedEpochs && typeof st.strategicNotifiedEpochs === 'object'
                ? { ...st.strategicNotifiedEpochs }
                : {};
            const reinjectedCheckpoints =
              st?.reinjectedCheckpoints && typeof st.reinjectedCheckpoints === 'object'
                ? { ...st.reinjectedCheckpoints }
                : {};
            const activityTimestamps =
              st?.activityTimestamps && typeof st.activityTimestamps === 'object'
                ? { ...st.activityTimestamps }
                : {};
            const prevNotified = Object.hasOwn(strategicNotifiedEpochs, convoId)
              ? Number(strategicNotifiedEpochs[convoId])
              : -1;
            if (prevNotified !== currentEpoch) {
              strategicNotifiedEpochs[convoId] = currentEpoch;
              activityTimestamps[convoId] = Date.now();
              if (safeRawConvoId !== convoId) {
                delete strategicNotifiedEpochs[safeRawConvoId];
                delete activityTimestamps[safeRawConvoId];
              }
              markedNow = true;
              const pruned = pruneCompactionRecords(
                epochs,
                resetTimestamps,
                MAX_COMPACTION_ENTRIES,
                strategicNotifiedEpochs,
                reinjectedCheckpoints,
                activityTimestamps
              );
              return { ...pruned, totalCompactions: Number(st?.totalCompactions || 0) };
            }
            return st;
          },
          { spaces: 0 }
        );

        if (markedNow) {
          if (resolved.transcriptPath) {
            try {
              const digestRes = earlyDigestRes || buildCompactionDigest(resolved.transcriptPath, convoId, workspaceRoot);
              digestPath = digestRes?.digestPath || digestPath;
              anchoredLedger = digestRes?.anchoredLedger || anchoredLedger;
            } catch {}
          }
          strategicCompactionSuggested = true;
          const phaseLabelMap = isEn
            ? {
                explore_to_edit: 'exploration and planning complete before edits',
                verify_passed: 'tests and verification passed',
                milestone_done: 'task milestone completed',
              }
            : {
                explore_to_edit: 'разведка и план завершены перед правками',
                verify_passed: 'тесты и верификация пройдены',
                milestone_done: 'этап задачи завершён',
              };
          const phaseLabel = phaseLabelMap[cleanPhase] || cleanPhase;
          compactionNotice =
            `🧭 [Strategic Compact · ${cleanPhase}] Context is at ${fillPercent}% of Epoch #${currentEpoch} (~${lastStepPromptTokens} tok) right at a clean phase boundary (${phaseLabel}). ` +
            `Digest & Session Handoff saved to \`${digestPath || '.cache/compaction-digest'}\`. ` +
            `AUTONOMOUS ACTION: Suggest running /compact (or opening a fresh chat with Session Handoff) before starting the next phase so Gemini 4 Implicit Cache stays clean.`;
        }
      }
    }
  }

  return {
    epoch: currentEpoch,
    lastPromptTokens: lastStepPromptTokens,
    tokensInEpoch,
    thresholdTokens: effectiveThreshold,
    fillPercent,
    totalFillPercent,
    needsCompaction,
    strategicCompactionSuggested,
    postCompactionReinject,
    postCompactionLedgerNotice,
    anchoredLedger,
    phaseTransition: cleanPhase || null,
    digestPath,
    compactionNotice,
    activeModel: modelProfile.label || null,
  };
}

/**
 * Принудительно инициирует создание дайджеста ранних шагов диалога.
 * @param {string} [conversationId='']
 * @returns {Promise<{ ok: boolean, digestPath: string, compressedSteps: number, summaryPreview: string }>}
 */
export async function triggerManualCompactionDigest(conversationId = '') {
  const resolved = resolveTranscriptPath('', conversationId);
  const convoId = normalizeCompactionConvoId(resolved.conversationId || conversationId || 'manual');
  let res = buildCompactionDigest(resolved.transcriptPath, convoId);
  res = await enrichCompactionDigestWithGpu(res, { timeoutMs: 8000 });

  updateJsonAtomicSync(
    getStateFile(),
    () => ({ epochs: {}, resetTimestamps: {}, strategicNotifiedEpochs: {}, reinjectedCheckpoints: {}, activityTimestamps: {}, totalCompactions: 0 }),
    (st) => {
      const epochs = st?.epochs && typeof st.epochs === 'object' ? { ...st.epochs } : {};
      const resetTimestamps = st?.resetTimestamps && typeof st.resetTimestamps === 'object' ? { ...st.resetTimestamps } : {};
      const strategicNotifiedEpochs =
        st?.strategicNotifiedEpochs && typeof st.strategicNotifiedEpochs === 'object'
          ? { ...st.strategicNotifiedEpochs }
          : {};
      const reinjectedCheckpoints =
        st?.reinjectedCheckpoints && typeof st.reinjectedCheckpoints === 'object'
          ? { ...st.reinjectedCheckpoints }
          : {};
      const activityTimestamps =
        st?.activityTimestamps && typeof st.activityTimestamps === 'object'
          ? { ...st.activityTimestamps }
          : {};
      const nowTs = Date.now();
      resetTimestamps[convoId] = nowTs;
      activityTimestamps[convoId] = nowTs;
      delete strategicNotifiedEpochs[convoId];
      const pruned = pruneCompactionRecords(
        epochs,
        resetTimestamps,
        MAX_COMPACTION_ENTRIES,
        strategicNotifiedEpochs,
        reinjectedCheckpoints,
        activityTimestamps
      );
      return {
        ...pruned,
        totalCompactions: Number(st?.totalCompactions || 0) + 1,
      };
    },
    { spaces: 0 }
  );
  try { invalidateReadCacheForConvo(convoId); } catch {}

  return {
    ok: true,
    digestPath: res.digestPath,
    compressedSteps: res.compressedSteps,
    summaryPreview: res.digestMarkdown.slice(0, 300)
  };
}
