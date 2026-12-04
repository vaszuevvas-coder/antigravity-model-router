/**
 * @file session-handoff.mjs
 * @description Cross-Chat Auto-Handoff Memory. Preserves key goals and touched files across sessions
 * to eliminate redundant repo exploration at session start.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeReadJsonSync, updateJsonAtomicSync } from './safe-json.mjs';
import { redactSecretsInText } from './security-guard.mjs';
import { formatActiveSpecsForHandoff } from './reusable-blocks-specs.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const getCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
const getMirrorFile = () => join(getCacheDir(), 'session-handoff.json');

function stripTrailingSlashesPreservingRoot(p = '') {
  const slashed = p.replace(/\\/g, '/');
  if (/^\/+$/.test(slashed)) return '/';
  if (/^[a-zA-Z]:\/+$/.test(slashed)) return `${slashed.slice(0, 2)}/`;
  return slashed.replace(/\/+$/, '');
}

function normWsPath(ws = '') {
  if (!ws || typeof ws !== 'string') return '';
  const trimmed = ws.trim();
  if (!trimmed) return '';
  const isWin = process.platform === 'win32';
  try {
    const normalized = stripTrailingSlashesPreservingRoot(resolve(trimmed));
    return isWin ? normalized.toLowerCase() : normalized;
  } catch {
    const normalized = stripTrailingSlashesPreservingRoot(trimmed);
    return isWin ? normalized.toLowerCase() : normalized;
  }
}

function parseSafeTs(raw) {
  const ts = Date.parse(raw || '');
  return Number.isFinite(ts) ? ts : 0;
}

function getStateRev(entry) {
  const r = Number(entry?.rev);
  return Number.isFinite(r) && r > 0 ? r : 0;
}

const TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days retention TTL

function isExpiredState(state, nowMs = Date.now()) {
  if (!state || typeof state !== 'object' || !state.updatedAt) return false;
  const ts = parseSafeTs(state.updatedAt);
  return ts > 0 && (nowMs - ts) > TTL_MS;
}

function normalizeDecisionQuestionKey(q = '') {
  return String(q || '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

function sanitizeStringList(list, max = 5) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function sanitizeDecisionsList(list, max = 6) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const d of list) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
    if (typeof d.question !== 'string' || !d.question.trim()) continue;
    if (typeof d.answer !== 'string' || !d.answer.trim()) continue;
    out.push(d);
    if (out.length >= max) break;
  }
  return out;
}
export const DYNAMIC_HANDOFF_TTL_MS = 30 * 60 * 1000; // 30 minutes TTL for volatile cross-chat handoff state
const MAX_GOALS = 4;
const MAX_FILES = 8;
const MAX_LEDGER_ITEMS = 4;
const MAX_LEDGER_ITEM_CHARS = 110;

const INTERNAL_AUTONOMOUS_MARKER_RE =
  /\[WAVE_LEASE:[^\]]*\]|\bAutonomous\s+Fix\s+Wave\b|\bFix\s+Wave\s+[`']?wave-|^You are a surgical senior software engineer fixing verified audit findings|^Perform an independent,\s*adversarial READ-ONLY review of Fix Wave/i;

export function isInternalAutonomousText(text = '') {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return INTERNAL_AUTONOMOUS_MARKER_RE.test(trimmed);
}

function createEmptyAnchoredLedger() {
  return {
    constraints: [],
    rejected: [],
    openItems: [],
  };
}

function sanitizeLedgerList(items = [], maxItems = MAX_LEDGER_ITEMS, maxChars = MAX_LEDGER_ITEM_CHARS) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    if (isInternalAutonomousText(raw)) continue;
    let clean = redactSecretsInText(raw)
      .replace(/^[\s\-*•]+/, '')
      .replace(/\r?\n/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 4 || isInternalAutonomousText(clean)) continue;
    if (clean.length > maxChars) {
      clean = `${clean.slice(0, maxChars - 3).trimEnd()}...`;
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeAnchoredLedger(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyAnchoredLedger();
  }
  return {
    constraints: sanitizeLedgerList(raw.constraints),
    rejected: sanitizeLedgerList(raw.rejected),
    openItems: sanitizeLedgerList(raw.openItems),
  };
}

function hasAnchoredLedgerContent(ledger) {
  if (!ledger || typeof ledger !== 'object') return false;
  return Boolean(
    (Array.isArray(ledger.constraints) && ledger.constraints.length > 0) ||
    (Array.isArray(ledger.rejected) && ledger.rejected.length > 0) ||
    (Array.isArray(ledger.openItems) && ledger.openItems.length > 0)
  );
}

function mergeAnchoredLedger(prev, incoming) {
  const base = normalizeAnchoredLedger(prev);
  const inc = normalizeAnchoredLedger(incoming);
  return {
    constraints: sanitizeLedgerList([...inc.constraints, ...base.constraints]),
    rejected: sanitizeLedgerList([...inc.rejected, ...base.rejected]),
    openItems: sanitizeLedgerList([...inc.openItems, ...base.openItems]),
  };
}
const UNSAFE_WORKSPACE_NAMES = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const EPHEMERAL_WS_SEGMENT_RE = /^(?:amr-|ag-local-rag-|antigravity-test-)/i;
const SYNTHETIC_TEST_CONVO_RE = /^(?:test-|chat-pre-modal-)/i;
const SYNTHETIC_TEST_PROMPTS = new Set([
  'можем ли мы добавить новый модуль в нескольких файлах и устранить утечку памяти?',
  'что такое http 404?',
  'отрефактори core/hook-runner.mjs и проверь unit-тесты',
  'давай сделаем явный переключатель',
  'verify cross-workspace handoff mirror helpers without referenceerror',
]);

/**
 * Detects OS temporary directories and synthetic test fixture workspaces so unit tests
 * never pollute real project handoff memory or active workspace discovery.
 * @param {string} [workspaceRoot='']
 * @returns {boolean}
 */
export function isEphemeralTestWorkspace(workspaceRoot = '') {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return false;
  const norm = workspaceRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!norm) return false;
  const sysTmp = String(tmpdir() || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (sysTmp && (norm === sysTmp || norm.startsWith(`${sysTmp}/`))) {
    return true;
  }
  if (
    norm.includes('/appdata/local/temp/') ||
    norm.endsWith('/appdata/local/temp') ||
    norm === '/tmp' ||
    norm.startsWith('/tmp/') ||
    norm.startsWith('/private/tmp/') ||
    norm.includes('/var/folders/')
  ) {
    return true;
  }
  const base = basename(norm);
  if (EPHEMERAL_WS_SEGMENT_RE.test(base)) return true;
  return norm.split('/').some((seg) => EPHEMERAL_WS_SEGMENT_RE.test(seg));
}

function isSyntheticTestConvoId(conversationId = '') {
  if (!conversationId || typeof conversationId !== 'string') return false;
  return SYNTHETIC_TEST_CONVO_RE.test(conversationId.trim());
}

function prioritizeVerifiedTouchedFiles(list = []) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const verified = [];
  const failed = [];
  for (const item of list) {
    if (!item) continue;
    if (item.ok === false) failed.push(item);
    else verified.push(item);
  }
  return [...verified, ...failed];
}

export function resolveValidWorkspaceDir(workspaceRoot = '') {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return '';
  const trimmed = workspaceRoot.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    basename(trimmed).startsWith('-') ||
    trimmed.includes('\0') ||
    UNSAFE_WORKSPACE_NAMES.has(trimmed) ||
    UNSAFE_WORKSPACE_NAMES.has(basename(trimmed))
  ) {
    return '';
  }
  try {
    return existsSync(trimmed) && statSync(trimmed).isDirectory() ? trimmed : '';
  } catch {
    return '';
  }
}

/**
 * Ensures cache directory exists.
 */
function ensureCacheDir() {
  const dir = getCacheDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/**
 * Determines target persistence path for handoff state.
 * @param {string} [workspaceRoot='']
 * @returns {string}
 */
function getStoragePath(workspaceRoot = '', { createDir = true } = {}) {
  const validWs = resolveValidWorkspaceDir(workspaceRoot);
  if (validWs) {
    try {
      const agentsDir = join(validWs, '.agents');
      if (existsSync(agentsDir)) {
        if (statSync(agentsDir).isDirectory()) {
          return join(agentsDir, 'session-handoff.json');
        }
      } else {
        if (createDir) {
          mkdirSync(agentsDir, { recursive: true });
        }
        return join(agentsDir, 'session-handoff.json');
      }
    } catch {}
  }
  if (createDir) ensureCacheDir();
  return getMirrorFile();
}

/**
 * Creates default initial state.
 * @returns {{ version: number, lastConvoId: string, lastDomain: string, updatedAt: string|null, recentGoals: Array<string>, touchedFiles: Array<object>, rationales: Array<object> }}
 */
function createInitialState() {
  return {
    version: 1,
    workspaceRoot: '',
    lastConvoId: '',
    lastDomain: 'general',
    updatedAt: null,
    recentGoals: [],
    touchedFiles: [],
    rationales: [],
    pinnedDecisions: [],
    anchoredLedger: createEmptyAnchoredLedger()
  };
}

/**
 * Normalizes file path to relative or base name with POSIX slashes.
 * @param {string} filePath
 * @param {string} [workspaceRoot='']
 * @returns {string}
 */
function normalizeDisplayPath(filePath, workspaceRoot = '') {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const ws = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  if (ws) {
    try {
      const targetPath = isAbsolute(filePath) ? filePath : resolve(ws, filePath);
      const rel = relative(ws, targetPath).replace(/\\/g, '/');
      if (!rel.startsWith('..') && !isAbsolute(rel)) {
        return rel || basename(filePath);
      }
    } catch {}
  }
  try {
    return basename(filePath);
  } catch {
    return '';
  }
}

function hydrateStateFromMirror(state, mirror) {
  if (!mirror || typeof mirror !== 'object') return state;
  const s = state && typeof state === 'object' ? state : createInitialState();
  const maxRev = Math.max(getStateRev(s), getStateRev(mirror));
  return {
    ...mirror,
    ...s,
    ...(maxRev > 0 ? { rev: maxRev } : {}),
    workspaceRoot: s.workspaceRoot || mirror.workspaceRoot || '',
    lastConvoId: s.lastConvoId || mirror.lastConvoId || '',
    lastDomain: (s.lastDomain && s.lastDomain !== 'general') ? s.lastDomain : (mirror.lastDomain || s.lastDomain || 'general'),
    updatedAt: s.updatedAt || mirror.updatedAt || null,
    recentGoals: Array.isArray(s.recentGoals) && s.recentGoals.length > 0
      ? s.recentGoals
      : (Array.isArray(mirror.recentGoals) ? mirror.recentGoals : []),
    touchedFiles: Array.isArray(s.touchedFiles) && s.touchedFiles.length > 0
      ? s.touchedFiles
      : (Array.isArray(mirror.touchedFiles) ? mirror.touchedFiles : []),
    rationales: Array.isArray(s.rationales) && s.rationales.length > 0
      ? s.rationales
      : (Array.isArray(mirror.rationales) ? mirror.rationales : []),
    pinnedDecisions: Array.isArray(s.pinnedDecisions) && s.pinnedDecisions.length > 0
      ? s.pinnedDecisions
      : (Array.isArray(mirror.pinnedDecisions) ? mirror.pinnedDecisions : []),
    anchoredLedger: hasAnchoredLedgerContent(s.anchoredLedger)
      ? normalizeAnchoredLedger(s.anchoredLedger)
      : normalizeAnchoredLedger(mirror.anchoredLedger),
  };
}

function mergeSameTickEntries(existingEntry = {}, incomingEntry = {}) {
  const existing = existingEntry && typeof existingEntry === 'object' ? existingEntry : createInitialState();
  const incoming = incomingEntry && typeof incomingEntry === 'object' ? incomingEntry : createInitialState();

  const mergeGoals = () => {
    const out = [];
    const seen = new Set();
    for (const g of [...(Array.isArray(incoming.recentGoals) ? incoming.recentGoals : []), ...(Array.isArray(existing.recentGoals) ? existing.recentGoals : [])]) {
      if (typeof g !== 'string' || !g.trim()) continue;
      const k = g.trim().toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(g);
      if (out.length >= MAX_GOALS) break;
    }
    return out;
  };

  const mergeByFile = (incList, extList, cap) => {
    const out = [];
    const seen = new Set();
    for (const item of [...(Array.isArray(incList) ? incList : []), ...(Array.isArray(extList) ? extList : [])]) {
      if (!item || typeof item !== 'object' || typeof item.file !== 'string' || !item.file.trim()) continue;
      const k = item.file.trim().toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
      if (out.length >= cap) break;
    }
    return out;
  };

  const mergeDecisions = () => {
    const out = [];
    const seen = new Set();
    for (const d of [...sanitizeDecisionsList(incoming.pinnedDecisions, 16), ...sanitizeDecisionsList(existing.pinnedDecisions, 16)]) {
      const k = normalizeDecisionQuestionKey(d.question);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(d);
      if (out.length >= 6) break;
    }
    return out;
  };

  const maxRev = Math.max(getStateRev(existing), getStateRev(incoming));
  return {
    version: 1,
    ...(maxRev > 0 ? { rev: maxRev } : {}),
    workspaceRoot: incoming.workspaceRoot || existing.workspaceRoot || '',
    lastConvoId: incoming.lastConvoId || existing.lastConvoId || '',
    lastDomain: (incoming.lastDomain && incoming.lastDomain !== 'general')
      ? incoming.lastDomain
      : (existing.lastDomain || incoming.lastDomain || 'general'),
    updatedAt: incoming.updatedAt || existing.updatedAt || null,
    recentGoals: mergeGoals(),
    touchedFiles: mergeByFile(incoming.touchedFiles, existing.touchedFiles, MAX_FILES),
    rationales: mergeByFile(incoming.rationales, existing.rationales, 4),
    pinnedDecisions: mergeDecisions(),
    anchoredLedger: mergeAnchoredLedger(existing.anchoredLedger, incoming.anchoredLedger),
  };
}

function isLiveNonEphemeralWorkspace(wsPath = '') {
  if (!wsPath || typeof wsPath !== 'string') return false;
  if (isEphemeralTestWorkspace(wsPath)) return false;
  return Boolean(resolveValidWorkspaceDir(wsPath));
}

function readWorkspaceMirrorFallback(normWs = '') {
  const mirrorFile = getMirrorFile();
  if (!existsSync(mirrorFile)) return null;
  const mirror = safeReadJsonSync(mirrorFile, createInitialState, { selfHeal: false });
  if (!mirror || typeof mirror !== 'object') return null;
  const queryingEphemeral = Boolean(normWs && isEphemeralTestWorkspace(normWs));

  if (normWs && mirror.workspaces && typeof mirror.workspaces === 'object' && Object.hasOwn(mirror.workspaces, normWs)) {
    const entry = mirror.workspaces[normWs];
    if (!entry || typeof entry !== 'object' || isExpiredState(entry)) {
      return null;
    }
    if (!queryingEphemeral && isEphemeralTestWorkspace(entry?.workspaceRoot || normWs)) {
      return null;
    }
    return entry;
  }
  if (normWs) {
    if (mirror.workspaceRoot && normWsPath(mirror.workspaceRoot) === normWs) {
      if (isExpiredState(mirror)) return null;
      if (!queryingEphemeral && isEphemeralTestWorkspace(mirror.workspaceRoot)) return null;
      return mirror;
    }
    return null;
  }
  if (isLiveNonEphemeralWorkspace(mirror.workspaceRoot) && !isExpiredState(mirror)) {
    return mirror;
  }
  if (mirror.workspaces && typeof mirror.workspaces === 'object') {
    const realCandidates = Object.values(mirror.workspaces)
      .filter((w) => w && typeof w === 'object' && !isExpiredState(w) && isLiveNonEphemeralWorkspace(w.workspaceRoot))
      .sort((a, b) => parseSafeTs(b?.updatedAt) - parseSafeTs(a?.updatedAt));
    if (realCandidates.length > 0) return realCandidates[0];
  }
  return null;
}

function mergeWorkspaceIntoMirrorDoc(cur, normWs = '', cleanEntry = {}, isTempOrTestRun = false) {
  const wsKey = normWs || 'default';
  const prevMap = cur && cur.workspaces && typeof cur.workspaces === 'object' && !Array.isArray(cur.workspaces)
    ? { ...cur.workspaces }
    : {};

  // Prune dead ephemeral test workspaces from earlier runs while preserving active lookup key
  for (const k of Object.keys(prevMap)) {
    if (k !== wsKey && isEphemeralTestWorkspace(k) && !existsSync(k)) {
      delete prevMap[k];
    }
  }

  const incomingTs = parseSafeTs(cleanEntry?.updatedAt);
  const existingEntry = prevMap[wsKey];
  const existingTs = parseSafeTs(existingEntry?.updatedAt);
  const incomingRev = getStateRev(cleanEntry);
  const existingRev = getStateRev(existingEntry);
  const shouldAcceptIncoming =
    !existingEntry ||
    isExpiredState(existingEntry) ||
    incomingTs > existingTs ||
    (incomingTs === existingTs && incomingRev > existingRev);

  if (shouldAcceptIncoming) {
    prevMap[wsKey] = cleanEntry;
  } else if (incomingTs === existingTs && incomingRev === existingRev) {
    prevMap[wsKey] = mergeSameTickEntries(existingEntry, cleanEntry);
  }

  const keys = Object.keys(prevMap);
  if (keys.length > 16) {
    keys.sort((a, b) => {
      const aReal = isLiveNonEphemeralWorkspace(prevMap[a]?.workspaceRoot || a) ? 1 : 0;
      const bReal = isLiveNonEphemeralWorkspace(prevMap[b]?.workspaceRoot || b) ? 1 : 0;
      if (bReal !== aReal) return bReal - aReal;
      return parseSafeTs(prevMap[b]?.updatedAt) - parseSafeTs(prevMap[a]?.updatedAt);
    });
    for (let i = 16; i < keys.length; i++) {
      if (keys[i] !== wsKey) delete prevMap[keys[i]];
    }
  }

  const winnerEntry = prevMap[wsKey] || cleanEntry;
  const winnerTs = parseSafeTs(winnerEntry?.updatedAt);
  const winnerRev = getStateRev(winnerEntry);

  if (!isTempOrTestRun) {
    const curTopTs = parseSafeTs(cur?.updatedAt);
    const curTopRev = getStateRev(cur);
    const curTopSameWs = Boolean(cur?.workspaceRoot && normWs && normWsPath(cur.workspaceRoot) === normWs);
    const curTopStrictlyNewer =
      curTopTs > winnerTs ||
      (curTopSameWs && curTopTs === winnerTs && curTopRev > winnerRev);
    if (
      cur &&
      cur.workspaceRoot &&
      !isExpiredState(cur) &&
      curTopStrictlyNewer &&
      isLiveNonEphemeralWorkspace(cur.workspaceRoot) &&
      !isSyntheticTestConvoId(cur.lastConvoId)
    ) {
      const preservedTop = { ...cur };
      delete preservedTop.workspaces;
      return {
        ...preservedTop,
        workspaces: prevMap,
      };
    }
    return {
      ...winnerEntry,
      workspaces: prevMap,
    };
  }

  // Never overwrite top-level mirror fields with ephemeral/test entries
  if (cur && !isExpiredState(cur) && isLiveNonEphemeralWorkspace(cur.workspaceRoot) && !isSyntheticTestConvoId(cur.lastConvoId)) {
    const preservedTop = { ...cur };
    delete preservedTop.workspaces;
    return {
      ...preservedTop,
      workspaces: prevMap,
    };
  }

  const bestReal = Object.values(prevMap)
    .filter((w) => w && typeof w === 'object' && !isExpiredState(w) && isLiveNonEphemeralWorkspace(w.workspaceRoot) && !isSyntheticTestConvoId(w.lastConvoId))
    .sort((a, b) => parseSafeTs(b?.updatedAt) - parseSafeTs(a?.updatedAt))[0];

  if (bestReal) {
    return {
      ...bestReal,
      workspaces: prevMap,
    };
  }

  return {
    ...createInitialState(),
    workspaces: prevMap,
  };
}

function updateMirrorEntryIsolated(mirrorFile, normWs = '', mutateFn) {
  const wsKey = normWs || 'default';
  let resultEntry = createInitialState();
  updateJsonAtomicSync(mirrorFile, createInitialState, (cur) => {
    const safeCur = cur && typeof cur === 'object' ? cur : createInitialState();
    const prevMap = safeCur.workspaces && typeof safeCur.workspaces === 'object' && !Array.isArray(safeCur.workspaces)
      ? safeCur.workspaces
      : {};
    let baseEntry;
    if (Object.hasOwn(prevMap, wsKey) && prevMap[wsKey] && typeof prevMap[wsKey] === 'object') {
      baseEntry = { ...prevMap[wsKey] };
    } else if (
      (normWs && normWsPath(safeCur.workspaceRoot || '') === normWs) ||
      (!normWs && !safeCur.workspaceRoot)
    ) {
      baseEntry = { ...safeCur };
    } else {
      baseEntry = createInitialState();
    }
    delete baseEntry.workspaces;
    if (isExpiredState(baseEntry)) {
      baseEntry = createInitialState();
    }

    const nextRaw = mutateFn(baseEntry);
    const cleanEntry = { ...(nextRaw && typeof nextRaw === 'object' ? nextRaw : baseEntry) };
    delete cleanEntry.workspaces;
    resultEntry = cleanEntry;

    const isTempOrTestRun =
      isEphemeralTestWorkspace(normWs) ||
      isEphemeralTestWorkspace(cleanEntry.workspaceRoot || '') ||
      isSyntheticTestConvoId(cleanEntry.lastConvoId) ||
      Boolean(process.env.NODE_TEST_CONTEXT && isEphemeralTestWorkspace(normWs));

    return mergeWorkspaceIntoMirrorDoc(safeCur, normWs, cleanEntry, isTempOrTestRun);
  });
  return resultEntry;
}

function syncWorkspaceToMirror(normWs = '', updatedState = {}, primaryPath = '') {
  const mirrorFile = getMirrorFile();
  updateJsonAtomicSync(mirrorFile, createInitialState, (cur) => {
    let cleanEntry = updatedState && typeof updatedState === 'object' ? { ...updatedState } : createInitialState();
    if (primaryPath && primaryPath !== mirrorFile && existsSync(primaryPath)) {
      const latestPrimary = safeReadJsonSync(primaryPath, null, { selfHeal: false });
      if (latestPrimary && typeof latestPrimary === 'object' && !isExpiredState(latestPrimary)) {
        const latestTs = parseSafeTs(latestPrimary.updatedAt);
        const candTs = parseSafeTs(cleanEntry.updatedAt);
        const latestRev = getStateRev(latestPrimary);
        const candRev = getStateRev(cleanEntry);
        if (latestTs > candTs || (latestTs === candTs && latestRev >= candRev)) {
          cleanEntry = { ...latestPrimary };
        }
      }
    }
    delete cleanEntry.workspaces;
    const isTempOrTestRun =
      isEphemeralTestWorkspace(normWs) ||
      isEphemeralTestWorkspace(cleanEntry.workspaceRoot || '') ||
      isSyntheticTestConvoId(cleanEntry.lastConvoId) ||
      Boolean(process.env.NODE_TEST_CONTEXT && isEphemeralTestWorkspace(normWs));

    return mergeWorkspaceIntoMirrorDoc(cur, normWs, cleanEntry, isTempOrTestRun);
  });
}

/**
 * Records user prompt goal in cross-chat handoff memory.
 *
 * @param {object} params
 * @param {string} [params.workspaceRoot=''] Workspace root directory
 * @param {string} [params.conversationId=''] Conversation ID
 * @param {string} [params.userPrompt=''] User prompt text
 * @param {string} [params.domain='general'] Target domain
 * @returns {object|undefined}
 */
export function recordHandoffGoal(opts = {}) {
  const {
    workspaceRoot = '',
    conversationId = '',
    userPrompt = '',
    domain = 'general'
  } = opts && typeof opts === 'object' ? opts : {};
  if (!userPrompt || typeof userPrompt !== 'string' || userPrompt.trim().length < 10) {
    return;
  }
  if (isInternalAutonomousText(userPrompt)) {
    return getSessionHandoff(workspaceRoot, { createDir: false });
  }

  // Prevent unit test runner or synthetic test conversation IDs from polluting real workspaces
  if (
    !isEphemeralTestWorkspace(workspaceRoot) &&
    (Boolean(process.env.NODE_TEST_CONTEXT) || isSyntheticTestConvoId(conversationId))
  ) {
    return getSessionHandoff(workspaceRoot, { createDir: false });
  }
  if (workspaceRoot && !resolveValidWorkspaceDir(workspaceRoot)) {
    return createInitialState();
  }

  let cleanPrompt = redactSecretsInText(userPrompt)
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleanPrompt.length > 140) {
    cleanPrompt = `${cleanPrompt.slice(0, 137)}...`;
  }

  const primaryPath = getStoragePath(workspaceRoot);
  const mirrorFile = getMirrorFile();
  const normWs = normWsPath(workspaceRoot);
  ensureCacheDir();

  const updater = (current) => {
    let state = (current && typeof current === 'object' && !isExpiredState(current)) ? current : createInitialState();
    if ((!state.recentGoals || state.recentGoals.length === 0) && primaryPath !== mirrorFile) {
      const mirror = readWorkspaceMirrorFallback(normWs);
      if (mirror) {
        state = hydrateStateFromMirror(state, mirror);
      }
    }

    let goals = Array.isArray(state.recentGoals) ? state.recentGoals : [];
    // Deduplicate case-insensitively
    goals = goals.filter((g) => String(g).trim().toLowerCase() !== cleanPrompt.toLowerCase());
    goals.unshift(cleanPrompt);

    if (goals.length > MAX_GOALS) {
      goals = goals.slice(0, MAX_GOALS);
    }

    const now = new Date().toISOString();
    return {
      version: 1,
      rev: getStateRev(state) + 1,
      workspaceRoot: normWs || state.workspaceRoot || '',
      lastConvoId: conversationId || state.lastConvoId || '',
      lastDomain: domain || state.lastDomain || 'general',
      updatedAt: now,
      recentGoals: goals,
      touchedFiles: Array.isArray(state.touchedFiles) ? state.touchedFiles : [],
      rationales: Array.isArray(state.rationales) ? state.rationales : [],
      pinnedDecisions: Array.isArray(state.pinnedDecisions) ? state.pinnedDecisions : [],
      anchoredLedger: normalizeAnchoredLedger(state.anchoredLedger)
    };
  };

  if (primaryPath === mirrorFile) {
    return updateMirrorEntryIsolated(mirrorFile, normWs, updater);
  }

  const updatedState = updateJsonAtomicSync(primaryPath, createInitialState, updater);
  syncWorkspaceToMirror(normWs, updatedState, primaryPath);

  return updatedState;
}

/**
 * Records tool file modification action in cross-chat handoff memory.
 *
 * @param {object} params
 * @param {string} [params.workspaceRoot=''] Workspace root directory
 * @param {string} [params.conversationId=''] Conversation ID
 * @param {string} [params.toolName='edit_file'] Name of tool used
 * @param {string} [params.filePath=''] Modified file path
 * @param {boolean} [params.verifyOk=true] Verification status
 * @returns {object|undefined}
 */
export function recordHandoffAction(rawOpts = {}) {
  const {
    workspaceRoot = '',
    conversationId = '',
    toolName = 'edit_file',
    filePath = '',
    verifyOk = true,
    rationale = '',
    rejectedApproach = '',
    rationaleOnly = false
  } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (!filePath || typeof filePath !== 'string') return;
  if (
    !isEphemeralTestWorkspace(workspaceRoot) &&
    (Boolean(process.env.NODE_TEST_CONTEXT) || isSyntheticTestConvoId(conversationId))
  ) {
    return getSessionHandoff(workspaceRoot, { createDir: false });
  }
  if (workspaceRoot && !resolveValidWorkspaceDir(workspaceRoot)) {
    return createInitialState();
  }
  const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']);
  if (UNSAFE_KEYS.has(filePath.trim())) return;

  const normSlash = filePath.replace(/\\/g, '/').toLowerCase();
  if (
    normSlash.includes('/.cache/') ||
    normSlash.includes('/.system_generated/') ||
    /\/\.gemini\/antigravity(?:-ide|-cli)?\/brain\//i.test(normSlash)
  ) {
    return;
  }

  const relOrBasePath = normalizeDisplayPath(filePath, workspaceRoot);
  if (UNSAFE_KEYS.has(relOrBasePath.trim())) return;
  const primaryPath = getStoragePath(workspaceRoot);
  const mirrorFile = getMirrorFile();
  const normWs = normWsPath(workspaceRoot);
  ensureCacheDir();

  const updater = (current) => {
    let state = (current && typeof current === 'object' && !isExpiredState(current)) ? current : createInitialState();
    if ((!state.touchedFiles || state.touchedFiles.length === 0) && primaryPath !== mirrorFile) {
      const mirror = readWorkspaceMirrorFallback(normWs);
      if (mirror) {
        state = hydrateStateFromMirror(state, mirror);
      }
    }

    let touched = Array.isArray(state.touchedFiles) ? state.touchedFiles : [];
    const normKey = relOrBasePath.toLowerCase();
    const now = new Date().toISOString();

    if (!rationaleOnly) {
      touched = touched.filter((item) => item && String(item.file).toLowerCase() !== normKey);
      touched.unshift({
        file: relOrBasePath,
        tool: String(toolName || 'edit_file'),
        ok: Boolean(verifyOk),
        ts: now
      });

      if (touched.length > MAX_FILES) {
        touched = touched.slice(0, MAX_FILES);
      }
    }

    let rationales = Array.isArray(state.rationales) ? state.rationales : [];
    const cleanRationale = typeof rationale === 'string' ? redactSecretsInText(rationale.trim()).slice(0, 120) : redactSecretsInText(String(rationale || '').trim()).slice(0, 120);
    const cleanRejected = typeof rejectedApproach === 'string' ? redactSecretsInText(rejectedApproach.trim()).slice(0, 100) : redactSecretsInText(String(rejectedApproach || '').trim()).slice(0, 100);

    if (cleanRationale || cleanRejected) {
      rationales = rationales.filter((r) => r && String(r.file).toLowerCase() !== normKey);
      rationales.unshift({
        file: relOrBasePath,
        rationale: cleanRationale,
        rejected: cleanRejected,
        ts: now
      });
      if (rationales.length > 4) {
        rationales = rationales.slice(0, 4);
      }
    } else if (verifyOk === true) {
      rationales = rationales.filter((r) => {
        if (!r || String(r.file).toLowerCase() !== normKey) return true;
        return Boolean(r.rationale);
      });
    }

    return {
      version: 1,
      rev: getStateRev(state) + 1,
      workspaceRoot: normWs || state.workspaceRoot || '',
      lastConvoId: conversationId || state.lastConvoId || '',
      lastDomain: state.lastDomain || 'general',
      updatedAt: now,
      recentGoals: Array.isArray(state.recentGoals) ? state.recentGoals : [],
      touchedFiles: touched,
      rationales,
      pinnedDecisions: Array.isArray(state.pinnedDecisions) ? state.pinnedDecisions : [],
      anchoredLedger: normalizeAnchoredLedger(state.anchoredLedger)
    };
  };

  if (primaryPath === mirrorFile) {
    return updateMirrorEntryIsolated(mirrorFile, normWs, updater);
  }

  const updatedState = updateJsonAtomicSync(primaryPath, createInitialState, updater);
  syncWorkspaceToMirror(normWs, updatedState, primaryPath);

  return updatedState;
}

/**
 * Records architectural rationale or rejected dead-end approach for process memory.
 *
 * @param {object} params
 * @param {string} [params.workspaceRoot=''] Workspace root directory
 * @param {string} [params.conversationId=''] Conversation ID
 * @param {string} [params.filePath=''] Target file path or topic
 * @param {string} [params.rationale=''] Why this approach was chosen
 * @param {string} [params.rejectedApproach=''] Why previous approach was rejected
 * @param {boolean} [params.rationaleOnly=true] When true, records rationale without fabricating an edit_file touchedFiles entry
 * @returns {object|undefined}
 */
export function recordHandoffRationale(rawOpts = {}) {
  const {
    workspaceRoot = '',
    conversationId = '',
    filePath = '',
    rationale = '',
    rejectedApproach = '',
    rationaleOnly = true
  } = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {});
  const targetPath = filePath || 'architecture';
  return recordHandoffAction({
    workspaceRoot,
    conversationId,
    filePath: targetPath,
    rationale,
    rejectedApproach,
    rationaleOnly: rationaleOnly !== false
  });
}

/**
 * Records a user decision in cross-chat handoff memory and project passport.
 *
 * @param {object} params
 * @param {string} [params.workspaceRoot=''] Workspace root directory
 * @param {string} [params.conversationId=''] Conversation ID
 * @param {string} [params.question=''] Decision question / prompt
 * @param {string} [params.answer=''] User selected decision / answer
 * @param {string} [params.category='general'] Decision category
 * @returns {object|undefined}
 */
export function recordUserDecision(rawOpts = {}) {
  const {
    workspaceRoot = '',
    conversationId = '',
    question = '',
    answer = '',
    category = 'general'
  } = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {});
  const cleanQ = redactSecretsInText(typeof question === 'string' ? question : '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanA = redactSecretsInText(typeof answer === 'string' ? answer : '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanQ || !cleanA) return undefined;

  const cleanCat = typeof category === 'string' && category.trim() ? category.trim() : 'general';
  if (
    !isEphemeralTestWorkspace(workspaceRoot) &&
    (Boolean(process.env.NODE_TEST_CONTEXT) || isSyntheticTestConvoId(conversationId))
  ) {
    return getSessionHandoff(workspaceRoot, { createDir: false });
  }
  if (workspaceRoot && !resolveValidWorkspaceDir(workspaceRoot)) {
    return createInitialState();
  }
  const now = new Date().toISOString();
  const decisionItem = {
    category: cleanCat,
    question: cleanQ.length > 140 ? `${cleanQ.slice(0, 137)}...` : cleanQ,
    answer: cleanA.length > 140 ? `${cleanA.slice(0, 137)}...` : cleanA,
    ts: now
  };

  const normQ = normalizeDecisionQuestionKey(decisionItem.question);
  const primaryPath = getStoragePath(workspaceRoot);
  const mirrorFile = getMirrorFile();
  const normWs = normWsPath(workspaceRoot);
  ensureCacheDir();

  const updater = (current) => {
    let state = (current && typeof current === 'object' && !isExpiredState(current)) ? current : createInitialState();
    if ((!state.pinnedDecisions || state.pinnedDecisions.length === 0) && primaryPath !== mirrorFile) {
      const mirror = readWorkspaceMirrorFallback(normWs);
      if (mirror) {
        state = hydrateStateFromMirror(state, mirror);
      }
    }
    let decisions = sanitizeDecisionsList(state.pinnedDecisions, 64);
    decisions = decisions.filter((d) => normalizeDecisionQuestionKey(d.question) !== normQ);
    decisions.unshift(decisionItem);
    if (decisions.length > 6) {
      decisions = decisions.slice(0, 6);
    }

    return {
      version: 1,
      rev: getStateRev(state) + 1,
      workspaceRoot: normWs || state.workspaceRoot || '',
      lastConvoId: conversationId || state.lastConvoId || '',
      lastDomain: state.lastDomain || 'general',
      updatedAt: now,
      recentGoals: Array.isArray(state.recentGoals) ? state.recentGoals : [],
      touchedFiles: Array.isArray(state.touchedFiles) ? state.touchedFiles : [],
      rationales: Array.isArray(state.rationales) ? state.rationales : [],
      pinnedDecisions: decisions,
      anchoredLedger: normalizeAnchoredLedger(state.anchoredLedger)
    };
  };

  const updatedState = primaryPath === mirrorFile
    ? updateMirrorEntryIsolated(mirrorFile, normWs, updater)
    : (() => {
        const next = updateJsonAtomicSync(primaryPath, createInitialState, updater);
        syncWorkspaceToMirror(normWs, next, primaryPath);
        return next;
      })();

  // Also store in project-passport.json (decisions array so decisions persist across sessions)
  try {
    const targetDir = resolveValidWorkspaceDir(workspaceRoot) || (!workspaceRoot ? process.cwd() : '');
    const normTargetWs = normWsPath(targetDir);
    const passportPath = getPassportPath(workspaceRoot);
    const isFallback = isFallbackPassportPath(passportPath);
    const seedPassport = getOrBuildProjectPassport(workspaceRoot);
    updateJsonAtomicSync(
      passportPath,
      () => seedPassport || { version: 1, workspaceRoot: normTargetWs, decisions: [], updatedAt: now },
      (curRaw) => {
        const validCur = isMatchingPassportWorkspace(curRaw, normTargetWs, isFallback) ? curRaw : null;
        const passport = validCur
          ? { ...validCur }
          : { ...(seedPassport || { version: 1 }) };
        let passportDecisions = sanitizeDecisionsList(passport.decisions, 64);
        passportDecisions = passportDecisions.filter((d) => normalizeDecisionQuestionKey(d.question) !== normQ);
        passportDecisions.unshift(decisionItem);
        if (passportDecisions.length > 6) {
          passportDecisions = passportDecisions.slice(0, 6);
        }
        passport.workspaceRoot = normTargetWs;
        passport.decisions = passportDecisions;
        passport.updatedAt = now;
        return passport;
      }
    );
  } catch {}

  return updatedState;
}

/**
 * Retrieves pinned user decisions from handoff state or project passport.
 * @param {string} [workspaceRoot='']
 * @returns {Array<object>}
 */
export function getPinnedDecisions(workspaceRoot = '') {
  const state = getSessionHandoff(workspaceRoot, { createDir: false });
  if (Array.isArray(state?.pinnedDecisions) && state.pinnedDecisions.length > 0) {
    return state.pinnedDecisions;
  }
  const passport = getOrBuildProjectPassport(workspaceRoot, { createDir: false });
  if (Array.isArray(passport?.decisions) && passport.decisions.length > 0) {
    return passport.decisions;
  }
  return [];
}

/**
 * Merges structured anchored task ledger items (constraints, rejected approaches, open items)
 * into persistent cross-chat handoff state without overwriting prior valid anchors.
 *
 * @param {object} [rawOpts={}]
 * @param {string} [rawOpts.workspaceRoot='']
 * @param {string} [rawOpts.conversationId='']
 * @param {string[]} [rawOpts.constraints=[]]
 * @param {string[]} [rawOpts.rejected=[]]
 * @param {string[]} [rawOpts.openItems=[]]
 * @returns {object|undefined}
 */
export function recordAnchoredLedger(rawOpts = {}) {
  const {
    workspaceRoot = '',
    conversationId = '',
    constraints = [],
    rejected = [],
    openItems = [],
  } = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {});

  const incoming = normalizeAnchoredLedger({ constraints, rejected, openItems });
  if (!hasAnchoredLedgerContent(incoming)) return undefined;

  if (
    !isEphemeralTestWorkspace(workspaceRoot) &&
    (Boolean(process.env.NODE_TEST_CONTEXT) || isSyntheticTestConvoId(conversationId))
  ) {
    return getSessionHandoff(workspaceRoot, { createDir: false });
  }
  if (workspaceRoot && !resolveValidWorkspaceDir(workspaceRoot)) {
    return createInitialState();
  }

  const primaryPath = getStoragePath(workspaceRoot);
  const mirrorFile = getMirrorFile();
  const normWs = normWsPath(workspaceRoot);
  ensureCacheDir();

  const updater = (current) => {
    let state = (current && typeof current === 'object' && !isExpiredState(current)) ? current : createInitialState();
    if (!hasAnchoredLedgerContent(state.anchoredLedger) && primaryPath !== mirrorFile) {
      const mirror = readWorkspaceMirrorFallback(normWs);
      if (mirror) {
        state = hydrateStateFromMirror(state, mirror);
      }
    }
    const mergedLedger = mergeAnchoredLedger(state.anchoredLedger, incoming);
    const now = new Date().toISOString();
    return {
      version: 1,
      rev: getStateRev(state) + 1,
      workspaceRoot: normWs || state.workspaceRoot || '',
      lastConvoId: conversationId || state.lastConvoId || '',
      lastDomain: state.lastDomain || 'general',
      updatedAt: now,
      recentGoals: Array.isArray(state.recentGoals) ? state.recentGoals : [],
      touchedFiles: Array.isArray(state.touchedFiles) ? state.touchedFiles : [],
      rationales: Array.isArray(state.rationales) ? state.rationales : [],
      pinnedDecisions: Array.isArray(state.pinnedDecisions) ? state.pinnedDecisions : [],
      anchoredLedger: mergedLedger,
    };
  };

  if (primaryPath === mirrorFile) {
    return updateMirrorEntryIsolated(mirrorFile, normWs, updater);
  }

  const updatedState = updateJsonAtomicSync(primaryPath, createInitialState, updater);
  syncWorkspaceToMirror(normWs, updatedState, primaryPath);
  return updatedState;
}

/**
 * Loads current handoff state with fallback to mirror and TTL check.
 * @param {string} [workspaceRoot='']
 * @returns {{ version: number, lastConvoId: string, lastDomain: string, updatedAt: string|null, recentGoals: Array<string>, touchedFiles: Array<object> }}
 */
export function getSessionHandoff(workspaceRoot = '', { createDir = false } = {}) {
  const isEphemeral = isEphemeralTestWorkspace(workspaceRoot);
  const validWs = resolveValidWorkspaceDir(workspaceRoot);
  if (workspaceRoot && !validWs) {
    return createInitialState();
  }

  const isRealWsInTest = Boolean(validWs && !isEphemeral && process.env.NODE_TEST_CONTEXT);
  const effectiveCreateDir = Boolean(createDir) && !isRealWsInTest;
  const primaryPath = getStoragePath(workspaceRoot, { createDir: effectiveCreateDir });
  const mirrorFile = getMirrorFile();
  const normWs = normWsPath(workspaceRoot);
  let state = safeReadJsonSync(primaryPath, createInitialState, { selfHeal: false });

  if (
    primaryPath === mirrorFile &&
    normWs &&
    normWsPath(state?.workspaceRoot || '') !== normWs
  ) {
    state = readWorkspaceMirrorFallback(normWs) || createInitialState();
  } else if (
    !isEphemeral &&
    primaryPath === mirrorFile &&
    state?.workspaceRoot &&
    (isEphemeralTestWorkspace(state.workspaceRoot) || !resolveValidWorkspaceDir(state.workspaceRoot))
  ) {
    state = readWorkspaceMirrorFallback(normWs) || createInitialState();
  }

  if (isExpiredState(state)) {
    state = createInitialState();
  }

  const hasContent = state && (
    (Array.isArray(state.recentGoals) && state.recentGoals.length > 0) ||
    (Array.isArray(state.touchedFiles) && state.touchedFiles.length > 0) ||
    (Array.isArray(state.rationales) && state.rationales.length > 0) ||
    (Array.isArray(state.pinnedDecisions) && state.pinnedDecisions.length > 0) ||
    hasAnchoredLedgerContent(state.anchoredLedger)
  );

  if (!hasContent && primaryPath !== mirrorFile) {
    const mirrorState = readWorkspaceMirrorFallback(normWs);
    if (
      mirrorState &&
      ((Array.isArray(mirrorState.recentGoals) && mirrorState.recentGoals.length > 0) ||
        (Array.isArray(mirrorState.touchedFiles) && mirrorState.touchedFiles.length > 0) ||
        (Array.isArray(mirrorState.rationales) && mirrorState.rationales.length > 0) ||
        (Array.isArray(mirrorState.pinnedDecisions) && mirrorState.pinnedDecisions.length > 0) ||
        hasAnchoredLedgerContent(mirrorState.anchoredLedger))
    ) {
      state = mirrorState;
    }
  }

  if (
    !isEphemeral &&
    state?.workspaceRoot &&
    (isEphemeralTestWorkspace(state.workspaceRoot) || !resolveValidWorkspaceDir(state.workspaceRoot))
  ) {
    return createInitialState();
  }

  if (isExpiredState(state)) {
    return createInitialState();
  }

  const syntheticConvo = !isEphemeral && isSyntheticTestConvoId(state?.lastConvoId);
  let recentGoals = Array.isArray(state?.recentGoals) ? state.recentGoals : [];
  recentGoals = recentGoals.filter((g) => !isInternalAutonomousText(g));
  if (!isEphemeral) {
    recentGoals = syntheticConvo
      ? []
      : recentGoals.filter((g) => {
          const normGoal = String(g || '').trim().toLowerCase();
          return normGoal && !SYNTHETIC_TEST_PROMPTS.has(normGoal);
        });
  }

  const touchedFiles = prioritizeVerifiedTouchedFiles(state?.touchedFiles);

  return {
    version: 1,
    lastConvoId: syntheticConvo ? '' : (state?.lastConvoId || ''),
    lastDomain: state?.lastDomain || 'general',
    updatedAt: state?.updatedAt || null,
    recentGoals,
    touchedFiles,
    rationales: Array.isArray(state?.rationales) ? state.rationales : [],
    pinnedDecisions: Array.isArray(state?.pinnedDecisions) ? state.pinnedDecisions : [],
    anchoredLedger: normalizeAnchoredLedger(state?.anchoredLedger)
  };
}

function getPassportsCacheDir() {
  return join(getCacheDir(), 'passports');
}

function isFallbackPassportPath(passportPath = '') {
  if (!passportPath || typeof passportPath !== 'string') return false;
  const normPath = normWsPath(passportPath);
  const normDir = normWsPath(getPassportsCacheDir());
  return Boolean(normDir && (normPath === normDir || normPath.startsWith(`${normDir}/`)));
}

function getFallbackPassportPath(targetWs = '', { createDir = true } = {}) {
  const passportsDir = getPassportsCacheDir();
  if (createDir) {
    ensureCacheDir();
    if (!existsSync(passportsDir)) {
      mkdirSync(passportsDir, { recursive: true });
    }
  }
  const key = normWsPath(targetWs || process.cwd()) || 'default';
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return join(passportsDir, `${hash}.json`);
}

function isMatchingPassportWorkspace(doc, normTargetWs = '', isFallbackPath = false) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const savedWs = typeof doc.workspaceRoot === 'string' && doc.workspaceRoot.trim()
    ? normWsPath(doc.workspaceRoot)
    : '';
  if (savedWs) {
    return Boolean(normTargetWs && savedWs === normTargetWs);
  }
  return !isFallbackPath;
}

/**
 * Determines target persistence path for project passport.
 * Path: <workspaceRoot>/.agents/project-passport.json (fallback .cache/passports/<sha1>.json).
 * @param {string} [workspaceRoot='']
 * @returns {string}
 */
function getPassportPath(workspaceRoot = '', { createDir = true } = {}) {
  const validWs = resolveValidWorkspaceDir(workspaceRoot);
  if (validWs) {
    try {
      const agentsDir = join(validWs, '.agents');
      if (existsSync(agentsDir)) {
        if (statSync(agentsDir).isDirectory()) {
          return join(agentsDir, 'project-passport.json');
        }
      } else {
        if (createDir) {
          mkdirSync(agentsDir, { recursive: true });
          return join(agentsDir, 'project-passport.json');
        }
        const localPassport = join(agentsDir, 'project-passport.json');
        const fallbackPassport = getFallbackPassportPath(validWs, { createDir: false });
        if (existsSync(fallbackPassport)) {
          return fallbackPassport;
        }
        return localPassport;
      }
    } catch {}
  }
  return getFallbackPassportPath(validWs || process.cwd(), { createDir });
}

/**
 * Auto-detects project stack and metadata from workspace root files.
 * @param {string} targetDir
 * @returns {{ detected: boolean, name: string, stack: string, entrypoints: string[], invariants: string[] }}
 */
function detectProjectPassport(targetDir) {
  let name = '';
  let stack = '';
  const entrypoints = [];
  const invariants = [];
  let detected = false;

  const pluginPath = join(targetDir, 'plugin.json');
  const pkgPath = join(targetDir, 'package.json');
  const pyPath = join(targetDir, 'pyproject.toml');
  const cargoPath = join(targetDir, 'Cargo.toml');
  const goPath = join(targetDir, 'go.mod');

  if (existsSync(pluginPath)) {
    detected = true;
    try {
      const raw = readFileSync(pluginPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      name = (typeof parsed?.name === 'string' && parsed.name.trim()) ? parsed.name.trim() : basename(targetDir);
      stack = 'Node.js ESM / Antigravity Plugin';
    } catch {
      name = basename(targetDir);
      stack = 'Node.js ESM / Antigravity Plugin';
    }
    const candidates = ['core/hook-runner.mjs', 'sidecars/panel/server.mjs', 'install.js'];
    for (const c of candidates) {
      if (existsSync(join(targetDir, c))) {
        entrypoints.push(c);
      }
    }
    invariants.push(
      'Diff-Only: edit_file for >50L',
      'User-Facing: 100% Russian language',
      'Internal: compact English notation'
    );
  } else if (existsSync(pkgPath)) {
    detected = true;
    try {
      const raw = readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      name = (typeof parsed?.name === 'string' && parsed.name.trim()) ? parsed.name.trim() : basename(targetDir);
      const isEsm = parsed?.type === 'module';
      const deps = {
        ...(parsed?.dependencies && typeof parsed.dependencies === 'object' ? parsed.dependencies : {}),
        ...(parsed?.devDependencies && typeof parsed.devDependencies === 'object' ? parsed.devDependencies : {})
      };
      if (deps.next || deps.react) {
        stack = isEsm ? 'Next.js / React (ESM)' : 'Next.js / React';
      } else if (deps.vue) {
        stack = 'Vue.js';
      } else {
        stack = isEsm ? 'Node.js ESM' : 'Node.js CommonJS';
      }
      if (typeof parsed?.main === 'string' && parsed.main.trim() && existsSync(join(targetDir, parsed.main.trim()))) {
        entrypoints.push(parsed.main.trim());
      }
      if (typeof parsed?.module === 'string' && parsed.module.trim() && existsSync(join(targetDir, parsed.module.trim()))) {
        entrypoints.push(parsed.module.trim());
      }
      if (parsed?.bin) {
        if (typeof parsed.bin === 'string' && parsed.bin.trim()) {
          entrypoints.push(parsed.bin.trim());
        } else if (typeof parsed.bin === 'object' && !Array.isArray(parsed.bin)) {
          const validBins = Object.values(parsed.bin)
            .filter((v) => typeof v === 'string' && v.trim())
            .map((v) => v.trim())
            .slice(0, 2);
          entrypoints.push(...validBins);
        }
      }
    } catch {
      name = basename(targetDir);
      stack = 'Node.js';
    }
  } else if (existsSync(pyPath)) {
    detected = true;
    name = basename(targetDir);
    stack = 'Python / pyproject';
    if (existsSync(join(targetDir, 'main.py'))) entrypoints.push('main.py');
  } else if (existsSync(cargoPath)) {
    detected = true;
    name = basename(targetDir);
    stack = 'Rust / Cargo';
    if (existsSync(join(targetDir, 'src/main.rs'))) entrypoints.push('src/main.rs');
    else if (existsSync(join(targetDir, 'src/lib.rs'))) entrypoints.push('src/lib.rs');
  } else if (existsSync(goPath)) {
    detected = true;
    name = basename(targetDir);
    stack = 'Go Module';
    if (existsSync(join(targetDir, 'main.go'))) entrypoints.push('main.go');
  }

  return {
    detected,
    name,
    stack,
    entrypoints: sanitizeStringList(entrypoints, 5),
    invariants: sanitizeStringList(invariants, 5)
  };
}

/**
 * Loads or builds persistent project passport (Memory Bank Lite) that never expires by TTL.
 * @param {string} [workspaceRoot='']
 * @returns {{ version: number, name: string, stack: string, entrypoints: string[], invariants: string[], updatedAt: string|null }}
 */
export function getOrBuildProjectPassport(workspaceRoot = '', { createDir = true } = {}) {
  const validWs = resolveValidWorkspaceDir(workspaceRoot);
  if (workspaceRoot && !validWs) {
    return {
      version: 1,
      name: '',
      stack: '',
      entrypoints: [],
      invariants: [],
      decisions: [],
      updatedAt: new Date().toISOString()
    };
  }
  const targetDir = validWs || (!workspaceRoot ? process.cwd() : '');
  const normTargetWs = normWsPath(targetDir);
  const isRealWsInTest = Boolean(targetDir && !isEphemeralTestWorkspace(targetDir) && process.env.NODE_TEST_CONTEXT);
  const effectiveCreateDir = Boolean(createDir) && !isRealWsInTest;

  const passportPath = getPassportPath(workspaceRoot, { createDir: effectiveCreateDir });
  const isFallback = isFallbackPassportPath(passportPath);
  const rawExisting = safeReadJsonSync(passportPath, null, { selfHeal: false });
  const existing = isMatchingPassportWorkspace(rawExisting, normTargetWs, isFallback) ? rawExisting : null;
  if (existing && typeof existing.stack === 'string' && existing.stack.trim()) {
    return {
      ...existing,
      workspaceRoot: normTargetWs || existing.workspaceRoot || '',
      entrypoints: sanitizeStringList(existing.entrypoints, 5),
      invariants: sanitizeStringList(existing.invariants, 5),
      decisions: sanitizeDecisionsList(existing.decisions, 6)
    };
  }

  const existingEntrypoints = sanitizeStringList(existing?.entrypoints, 5);
  const existingInvariants = sanitizeStringList(existing?.invariants, 5);
  const existingDecisions = sanitizeDecisionsList(existing?.decisions, 6);

  const mergePassportList = (savedList, detectedList) =>
    sanitizeStringList([...sanitizeStringList(savedList, 5), ...sanitizeStringList(detectedList, 5)], 5);

  if (!targetDir) {
    return {
      version: existing?.version || 1,
      workspaceRoot: normTargetWs,
      name: typeof existing?.name === 'string' ? existing.name : '',
      stack: typeof existing?.stack === 'string' ? existing.stack : '',
      entrypoints: existingEntrypoints,
      invariants: existingInvariants,
      decisions: existingDecisions,
      updatedAt: existing?.updatedAt || new Date().toISOString()
    };
  }
  const detection = detectProjectPassport(targetDir);

  if (!detection.detected) {
    return {
      version: existing?.version || 1,
      workspaceRoot: normTargetWs,
      name: typeof existing?.name === 'string' ? existing.name : '',
      stack: typeof existing?.stack === 'string' ? existing.stack : '',
      entrypoints: existingEntrypoints,
      invariants: existingInvariants,
      decisions: existingDecisions,
      updatedAt: existing?.updatedAt || new Date().toISOString()
    };
  }

  if (!effectiveCreateDir) {
    return {
      version: existing?.version || 1,
      workspaceRoot: normTargetWs,
      name: detection.name || (typeof existing?.name === 'string' ? existing.name : '') || basename(targetDir),
      stack: detection.stack || '',
      entrypoints: mergePassportList(existingEntrypoints, detection.entrypoints),
      invariants: mergePassportList(existingInvariants, detection.invariants),
      decisions: existingDecisions,
      updatedAt: new Date().toISOString()
    };
  }

  ensureCacheDir();
  return updateJsonAtomicSync(passportPath, () => null, (curRaw) => {
    const cur = isMatchingPassportWorkspace(curRaw, normTargetWs, isFallback) ? curRaw : null;
    if (cur && typeof cur.stack === 'string' && cur.stack.trim()) {
      return {
        ...cur,
        workspaceRoot: normTargetWs || cur.workspaceRoot || '',
        entrypoints: sanitizeStringList(cur.entrypoints, 5),
        invariants: sanitizeStringList(cur.invariants, 5),
        decisions: sanitizeDecisionsList(cur.decisions, 6)
      };
    }
    return {
      version: cur?.version || 1,
      workspaceRoot: normTargetWs,
      name: detection.name || (typeof cur?.name === 'string' ? cur.name : '') || basename(targetDir),
      stack: detection.stack || '',
      entrypoints: mergePassportList(cur?.entrypoints, detection.entrypoints),
      invariants: mergePassportList(cur?.invariants, detection.invariants),
      decisions: sanitizeDecisionsList(cur?.decisions, 6),
      updatedAt: new Date().toISOString()
    };
  });
}

/**
 * Updates project passport with merged stack, entrypoints and invariants.
 * @param {{ workspaceRoot?: string, stack?: string, entrypoints?: string[], invariants?: string[] }} [options={}]
 * @returns {object} Updated passport object
 */
export function updateProjectPassport(rawOpts = {}) {
  const { workspaceRoot = '', stack = '', entrypoints = [], invariants = [] } =
    rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const validWs = resolveValidWorkspaceDir(workspaceRoot);
  if (workspaceRoot && !validWs) {
    return {
      version: 1,
      name: '',
      stack: '',
      entrypoints: [],
      invariants: [],
      decisions: [],
      updatedAt: new Date().toISOString()
    };
  }
  const targetDir = validWs || (!workspaceRoot ? process.cwd() : '');
  const normTargetWs = normWsPath(targetDir);
  if (!isEphemeralTestWorkspace(targetDir) && Boolean(process.env.NODE_TEST_CONTEXT)) {
    return getOrBuildProjectPassport(workspaceRoot);
  }
  const passportPath = getPassportPath(workspaceRoot);
  const isFallback = isFallbackPassportPath(passportPath);
  const rawPreRead = safeReadJsonSync(passportPath, null, { selfHeal: false });
  const preRead = isMatchingPassportWorkspace(rawPreRead, normTargetWs, isFallback) ? rawPreRead : null;
  const fallbackDetect = (!preRead || typeof preRead.stack !== 'string' || !preRead.stack.trim())
    ? detectProjectPassport(targetDir)
    : null;

  ensureCacheDir();
  return updateJsonAtomicSync(passportPath, () => null, (curRaw) => {
    const validCur = isMatchingPassportWorkspace(curRaw, normTargetWs, isFallback) ? curRaw : null;
    const current = validCur || {
      version: 1,
      workspaceRoot: normTargetWs,
      name: fallbackDetect?.name || (fallbackDetect?.detected ? basename(targetDir) : ''),
      stack: fallbackDetect?.stack || '',
      entrypoints: fallbackDetect?.entrypoints || [],
      invariants: fallbackDetect?.invariants || [],
      decisions: []
    };

    const curEntrypoints = sanitizeStringList(current.entrypoints, 5);
    const curInvariants = sanitizeStringList(current.invariants, 5);
    const incomingEntrypoints = sanitizeStringList(entrypoints, 5);
    const incomingInvariants = sanitizeStringList(invariants, 5);

    const mergedEntrypoints = incomingEntrypoints.length > 0
      ? sanitizeStringList([...curEntrypoints, ...incomingEntrypoints], 5)
      : curEntrypoints;

    const mergedInvariants = incomingInvariants.length > 0
      ? sanitizeStringList([...curInvariants, ...incomingInvariants], 5)
      : curInvariants;

    return {
      version: current.version || 1,
      workspaceRoot: normTargetWs,
      name: typeof current.name === 'string' ? current.name : '',
      stack: typeof stack === 'string' && stack.trim() ? stack.trim() : (typeof current.stack === 'string' ? current.stack : ''),
      entrypoints: mergedEntrypoints,
      invariants: mergedInvariants,
      decisions: sanitizeDecisionsList(current.decisions, 6),
      updatedAt: new Date().toISOString()
    };
  });
}

function truncateCleanly(text = '', maxLen = 140, { preserveNewlines = false } = {}) {
  const raw = preserveNewlines
    ? String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim()
    : String(text || '').replace(/\s+/g, ' ').trim();
  const cap = Math.max(16, Number(maxLen) || 140);
  if (raw.length <= cap) return raw;
  const slice = raw.slice(0, cap - 3);
  const lastBreak = preserveNewlines
    ? Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '), slice.lastIndexOf(','), slice.lastIndexOf(';'))
    : Math.max(slice.lastIndexOf(' '), slice.lastIndexOf(','), slice.lastIndexOf(';'));
  let head = (lastBreak > Math.floor(cap * 0.5) ? slice.slice(0, lastBreak) : slice).trim();
  const countUnclosed = (s) => {
    const openBrackets = (s.match(/\[/g) || []).length;
    const closeBrackets = (s.match(/\]/g) || []).length;
    return Math.max(0, openBrackets - closeBrackets);
  };
  let unclosed = countUnclosed(head);
  while (unclosed > 0 && head.length + 3 + unclosed > cap) {
    const maxHeadLen = Math.max(0, cap - 3 - unclosed);
    if (head.length <= maxHeadLen) break;
    head = head.slice(0, maxHeadLen).trimEnd();
    unclosed = countUnclosed(head);
  }
  if (unclosed > 0) {
    head = `${head}...${']'.repeat(unclosed)}`;
    return head;
  }
  return `${head}...`;
}

/**
 * Formats cross-chat handoff memory for SessionStart prompt injection.
 * Returns empty string if no relevant state exists or if expired.
 * Frozen Prefix Law: omits volatile millisecond timestamps so KV prefix stays immutable.
 *
 * @param {string} [workspaceRoot='']
 * @param {string} [currentConversationId='']
 * @returns {string} Compact markdown string (<=760 chars) or empty string
 */
export function formatHandoffForSessionStart(workspaceRoot = '', currentConversationId = '', rawOpts = {}) {
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const dynamicTtlMs = Math.max(1000, Number(opts.dynamicTtlMs) || DYNAMIC_HANDOFF_TTL_MS);
  if (workspaceRoot) {
    const validWs = resolveValidWorkspaceDir(workspaceRoot);
    if (!validWs) return '';
    const wsHandoffPath = join(validWs, '.agents', 'session-handoff.json');
    const wsPassportPath = getPassportPath(validWs, { createDir: false });
    const wsHasLocalState = existsSync(wsHandoffPath) || existsSync(wsPassportPath);
    const detection = detectProjectPassport(validWs);
    let hasMirrorEntry = false;
    if (!wsHasLocalState && !detection.detected) {
      const mirrorFile = getMirrorFile();
      if (existsSync(mirrorFile)) {
        const mirrorDoc = safeReadJsonSync(mirrorFile, () => null, { selfHeal: false });
        const targetNorm = normWsPath(validWs);
        const wsMap = mirrorDoc?.workspaces && typeof mirrorDoc.workspaces === 'object' ? mirrorDoc.workspaces : null;
        hasMirrorEntry = Boolean(
          (wsMap && Object.hasOwn(wsMap, targetNorm)) ||
          (mirrorDoc?.workspaceRoot && normWsPath(mirrorDoc.workspaceRoot) === targetNorm)
        );
      }
    }
    if (!wsHasLocalState && !detection.detected && !hasMirrorEntry) {
      return '';
    }
  }

  const state = getSessionHandoff(workspaceRoot, { createDir: false });
  const passport = getOrBuildProjectPassport(workspaceRoot, { createDir: false });

  // Enforce TTL on dynamic previous-chat state INDEPENDENTLY of hasPassport
  const updatedAtMs = state?.updatedAt ? parseSafeTs(state.updatedAt) : 0;
  const dynamicExpired = Boolean(updatedAtMs > 0 && (Date.now() - updatedAtMs) > dynamicTtlMs);

  const goals = !dynamicExpired && Array.isArray(state?.recentGoals)
    ? state.recentGoals.filter((g) => typeof g === 'string' && g.trim() && !isInternalAutonomousText(g))
    : [];
  const files = !dynamicExpired && Array.isArray(state?.touchedFiles)
    ? state.touchedFiles.filter((f) => f && typeof f === 'object' && typeof f.file === 'string' && f.file.trim())
    : [];
  const rationales = !dynamicExpired && Array.isArray(state?.rationales)
    ? state.rationales.filter((r) =>
        r && typeof r === 'object' && (
          (typeof r.file === 'string' && r.file.trim()) ||
          (typeof r.rationale === 'string' && r.rationale.trim()) ||
          (typeof r.rejected === 'string' && r.rejected.trim())
        )
      )
    : [];
  const stateDecisions = !dynamicExpired ? sanitizeDecisionsList(state?.pinnedDecisions, 6) : [];
  const passportDecisions = sanitizeDecisionsList(passport?.decisions, 6);
  const decisions = stateDecisions.length > 0 ? stateDecisions : passportDecisions;
  const ledger = !dynamicExpired ? normalizeAnchoredLedger(state?.anchoredLedger) : createEmptyAnchoredLedger();

  const hasDynamicHandoffState = (
    goals.length > 0 ||
    files.length > 0 ||
    rationales.length > 0 ||
    hasAnchoredLedgerContent(ledger)
  );
  const hasHandoffState = hasDynamicHandoffState || decisions.length > 0;
  const passportInvariants = sanitizeStringList(passport?.invariants, 5);
  const passportStack = typeof passport?.stack === 'string' ? passport.stack.trim() : '';
  const hasPassport = Boolean(passport && (passportStack || passportInvariants.length > 0));

  if (!hasHandoffState && !hasPassport) {
    return '';
  }

  const lines = [
    hasDynamicHandoffState
      ? '## Auto-Handoff (Previous Chat State):'
      : '## Project Passport:'
  ];

  if (!dynamicExpired && state?.lastDomain && hasDynamicHandoffState) {
    lines.push(`- Domain: ${state.lastDomain}`);
  }

  if (hasPassport) {
    const epList = Array.isArray(passport.entrypoints)
      ? passport.entrypoints
          .map((p) => normalizeDisplayPath(p, workspaceRoot))
          .filter(Boolean)
          .slice(0, 2)
      : [];
    const invList = passportInvariants.slice(0, 2);
    lines.push(`- Project Passport: ${passportStack}${epList.length ? ' | Entry: ' + epList.join(', ') : ''}${invList.length ? ' | Invariants: ' + invList.join('; ') : ''}`);
  }

  if (goals.length > 0) {
    const goalsPreview = goals.slice(0, 2).map((g) => truncateCleanly(g, 110)).join('; ');
    lines.push(`- Recent tasks: ${goalsPreview}`);
  }

  if (decisions.length > 0) {
    const decPreview = decisions
      .slice(0, 3)
      .map((d) => `"${truncateCleanly(d.question, 60)}" -> ${truncateCleanly(d.answer, 60)}`)
      .join('; ');
    if (decPreview) {
      lines.push(`- Pinned Decisions: ${decPreview}`);
    }
  }

  if (files.length > 0) {
    const filesPreview = files
      .slice(0, 4)
      .map((f) => {
        const display = normalizeDisplayPath(f.file, workspaceRoot);
        return display ? `\`${display}\` (${f.ok ? 'OK' : 'ERR'})` : '';
      })
      .filter(Boolean)
      .join(', ');
    if (filesPreview) {
      lines.push(`- Touched files: ${filesPreview}`);
    }
  }

  if (rationales.length > 0) {
    const ratPreview = rationales
      .slice(0, 2)
      .map((r) => {
        const displayFile = typeof r.file === 'string' ? normalizeDisplayPath(r.file, workspaceRoot) : '';
        const filePart = displayFile ? `\`${displayFile}\`: ` : '';
        const rationalePart = typeof r.rationale === 'string' && r.rationale ? truncateCleanly(r.rationale, 80) : '';
        const rejectedPart = typeof r.rejected === 'string' && r.rejected ? ` [avoid: ${truncateCleanly(r.rejected, 60)}]` : '';
        return `${filePart}${rationalePart}${rejectedPart}`.trim();
      })
      .filter(Boolean)
      .join('; ');
    if (ratPreview) {
      lines.push(`- Process Rationale (Why / Dead-ends): ${ratPreview}`);
    }
  }

  if (ledger.constraints.length > 0) {
    lines.push(`- Constraints: ${ledger.constraints.slice(0, 2).map((c) => truncateCleanly(c, 85)).join('; ')}`);
  }
  if (ledger.rejected.length > 0) {
    lines.push(`- Rejected: ${ledger.rejected.slice(0, 2).map((r) => truncateCleanly(r, 85)).join('; ')}`);
  }
  if (ledger.openItems.length > 0) {
    lines.push(`- Open: ${ledger.openItems.slice(0, 2).map((o) => truncateCleanly(o, 85)).join('; ')}`);
  }

  try {
    const activeSpecsLine = formatActiveSpecsForHandoff(workspaceRoot);
    if (activeSpecsLine) {
      lines.push(activeSpecsLine);
    }
  } catch {}

  lines.push('Resume seamlessly from this state without redundant repo exploration.');

  let text = lines.join('\n');
  if (text.length > 760) {
    text = truncateCleanly(text, 760, { preserveNewlines: true });
  }

  return text;
}

/**
 * Formats a compact, Frozen-Prefix-safe Anchored Task Ledger for one-shot auto-injection
 * right after an IDE CHECKPOINT / /compact boundary.
 *
 * @param {string} [workspaceRoot='']
 * @param {object} [options={}]
 * @param {object|null} [options.digestLedger=null] Optional ledger extracted from transcript/digest
 * @param {string[]} [options.digestGoals=[]] Optional recent user goals extracted from digest
 * @param {string[]} [options.digestFiles=[]] Optional touched files extracted from digest
 * @param {string} [options.lang='ru']
 * @param {number} [options.maxChars=1100]
 * @returns {string}
 */
export function formatPostCompactionLedger(workspaceRoot = '', options = {}) {
  const {
    digestLedger = null,
    digestGoals = [],
    digestFiles = [],
    lang = 'ru',
    maxChars = 1100,
  } = (options && typeof options === 'object' ? options : {});

  const state = workspaceRoot && !resolveValidWorkspaceDir(workspaceRoot)
    ? createInitialState()
    : getSessionHandoff(workspaceRoot, { createDir: false });
  const passport = workspaceRoot && !resolveValidWorkspaceDir(workspaceRoot)
    ? null
    : getOrBuildProjectPassport(workspaceRoot, { createDir: false });

  const stateGoals = Array.isArray(state?.recentGoals) ? state.recentGoals : [];
  const mergedGoals = sanitizeLedgerList([...stateGoals, ...(Array.isArray(digestGoals) ? digestGoals : [])], 2, 120);
  const stateDecisions = sanitizeDecisionsList(state?.pinnedDecisions, 6);
  const passportDecisions = sanitizeDecisionsList(passport?.decisions, 6);
  const decisions = stateDecisions.length > 0 ? stateDecisions : passportDecisions;
  const rationales = Array.isArray(state?.rationales)
    ? state.rationales.filter((r) => r && typeof r === 'object')
    : [];
  const rationaleRejected = rationales
    .map((r) => {
      if (typeof r.rejected !== 'string' || !r.rejected.trim()) return '';
      const displayFile = typeof r.file === 'string' ? normalizeDisplayPath(r.file, workspaceRoot) : '';
      return `${displayFile ? `${displayFile}: ` : ''}${r.rejected}`;
    })
    .filter(Boolean);

  const mergedLedger = mergeAnchoredLedger(
    {
      ...normalizeAnchoredLedger(state?.anchoredLedger),
      rejected: [...normalizeAnchoredLedger(state?.anchoredLedger).rejected, ...rationaleRejected],
    },
    digestLedger
  );

  const stateFiles = Array.isArray(state?.touchedFiles)
    ? state.touchedFiles
        .filter((f) => f && typeof f === 'object' && typeof f.file === 'string' && f.file.trim())
        .map((f) => {
          const display = normalizeDisplayPath(f.file, workspaceRoot);
          return display ? `${display}${f.ok === false ? ' (ERR)' : ''}` : '';
        })
        .filter(Boolean)
    : [];
  const extraFiles = (Array.isArray(digestFiles) ? digestFiles : [])
    .filter((f) => typeof f === 'string' && f.trim())
    .map((f) => normalizeDisplayPath(f, workspaceRoot))
    .filter(Boolean);
  const mergedFiles = sanitizeLedgerList([...stateFiles, ...extraFiles], 5, 64);

  const hasSignal = Boolean(
    mergedGoals.length > 0 ||
    decisions.length > 0 ||
    hasAnchoredLedgerContent(mergedLedger) ||
    mergedFiles.length > 0
  );
  if (!hasSignal) return '';

  const isEn = String(lang || 'ru').toLowerCase() === 'en';
  const lines = ['📌 [Anchored Task Ledger · Post-Compact Restore]'];

  if (mergedGoals.length > 0) {
    lines.push(`- Goal: ${mergedGoals.join('; ')}`);
  }
  if (mergedLedger.constraints.length > 0) {
    lines.push(`- Constraints: ${mergedLedger.constraints.join('; ')}`);
  }
  if (decisions.length > 0) {
    const decPreview = decisions
      .slice(0, 3)
      .map((d) => `"${truncateCleanly(d.question, 55)}" -> ${truncateCleanly(d.answer, 55)}`)
      .join('; ');
    if (decPreview) lines.push(`- Decisions: ${decPreview}`);
  }
  if (mergedLedger.rejected.length > 0) {
    lines.push(`- Rejected: ${mergedLedger.rejected.join('; ')}`);
  }
  if (mergedLedger.openItems.length > 0) {
    lines.push(`- Open: ${mergedLedger.openItems.join('; ')}`);
  }
  if (mergedFiles.length > 0) {
    lines.push(`- Files: ${mergedFiles.map((f) => `\`${f}\``).join(', ')}`);
  }
  lines.push(
    isEn
      ? 'Preserve these anchored decisions/constraints after compaction; call ram_memory_recall if deeper past details are needed.'
      : 'Сохраняй эти якорные решения и ограничения после сжатия чата; при нехватке старых деталей вызови ram_memory_recall.'
  );

  const cap = Math.max(320, Math.min(1600, Number(maxChars) || 1100));
  let text = redactSecretsInText(lines.join('\n'));
  if (text.length > cap) {
    text = truncateCleanly(text, cap, { preserveNewlines: true });
  }
  return text;
}

/**
 * Clears cross-chat handoff memory state.
 * @param {string} [workspaceRoot='']
 */
export function clearSessionHandoff(workspaceRoot = '') {
  const mirrorFile = getMirrorFile();
  const normWs = normWsPath(workspaceRoot);
  const emptyState = createInitialState();
  const validWs = workspaceRoot ? resolveValidWorkspaceDir(workspaceRoot) : '';

  if (workspaceRoot && !validWs) {
    if (existsSync(mirrorFile)) {
      updateJsonAtomicSync(mirrorFile, createInitialState, (cur) => {
        const prevMap = cur && cur.workspaces && typeof cur.workspaces === 'object' && !Array.isArray(cur.workspaces)
          ? { ...cur.workspaces }
          : {};
        if (normWs) delete prevMap[normWs];
        for (const k of Object.keys(prevMap)) {
          if (isEphemeralTestWorkspace(k) && !existsSync(k)) {
            delete prevMap[k];
          }
        }
        if (
          cur &&
          cur.workspaceRoot &&
          normWsPath(cur.workspaceRoot) !== normWs &&
          isLiveNonEphemeralWorkspace(cur.workspaceRoot)
        ) {
          const preservedTop = { ...cur };
          delete preservedTop.workspaces;
          return { ...preservedTop, workspaces: prevMap };
        }
        const bestReal = Object.values(prevMap)
          .filter((w) => w && typeof w === 'object' && isLiveNonEphemeralWorkspace(w.workspaceRoot))
          .sort((a, b) => parseSafeTs(b?.updatedAt) - parseSafeTs(a?.updatedAt))[0];
        return bestReal ? { ...bestReal, workspaces: prevMap } : { ...emptyState, workspaces: prevMap };
      });
    }
    return;
  }

  const primaryPath = getStoragePath(workspaceRoot);
  ensureCacheDir();
  if (primaryPath === mirrorFile) {
    const wsKey = normWs || 'default';
    updateJsonAtomicSync(mirrorFile, createInitialState, (cur) => {
      const prevMap = cur && cur.workspaces && typeof cur.workspaces === 'object' && !Array.isArray(cur.workspaces)
        ? { ...cur.workspaces }
        : {};
      delete prevMap[wsKey];
      for (const k of Object.keys(prevMap)) {
        if (isEphemeralTestWorkspace(k) && !existsSync(k)) {
          delete prevMap[k];
        }
      }
      if (
        cur &&
        cur.workspaceRoot &&
        normWsPath(cur.workspaceRoot) !== normWs &&
        isLiveNonEphemeralWorkspace(cur.workspaceRoot)
      ) {
        const preservedTop = { ...cur };
        delete preservedTop.workspaces;
        return { ...preservedTop, workspaces: prevMap };
      }
      const bestReal = Object.values(prevMap)
        .filter((w) => w && typeof w === 'object' && isLiveNonEphemeralWorkspace(w.workspaceRoot))
        .sort((a, b) => parseSafeTs(b?.updatedAt) - parseSafeTs(a?.updatedAt))[0];
      return bestReal ? { ...bestReal, workspaces: prevMap } : { ...emptyState, workspaces: prevMap };
    });
    return;
  }

  updateJsonAtomicSync(primaryPath, createInitialState, () => emptyState);
  if (existsSync(mirrorFile)) {
    updateJsonAtomicSync(mirrorFile, createInitialState, (cur) => {
      const prevMap = cur && cur.workspaces && typeof cur.workspaces === 'object' && !Array.isArray(cur.workspaces)
        ? { ...cur.workspaces }
        : {};
      if (normWs) delete prevMap[normWs];
      for (const k of Object.keys(prevMap)) {
        if (isEphemeralTestWorkspace(k) && !existsSync(k)) {
          delete prevMap[k];
        }
      }
      if (
        cur &&
        cur.workspaceRoot &&
        normWsPath(cur.workspaceRoot) !== normWs &&
        isLiveNonEphemeralWorkspace(cur.workspaceRoot)
      ) {
        const preservedTop = { ...cur };
        delete preservedTop.workspaces;
        return { ...preservedTop, workspaces: prevMap };
      }
      const bestReal = Object.values(prevMap)
        .filter((w) => w && typeof w === 'object' && isLiveNonEphemeralWorkspace(w.workspaceRoot))
        .sort((a, b) => parseSafeTs(b?.updatedAt) - parseSafeTs(a?.updatedAt))[0];
      return bestReal ? { ...bestReal, workspaces: prevMap } : { ...emptyState, workspaces: prevMap };
    });
  }
}
