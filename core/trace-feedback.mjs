/**
 * @file trace-feedback.mjs
 * @description Zero-VRAM Interaction Trace Feedback: tracks a bounded per-session ring buffer
 * of opened files (`read_file` / `ram_slice`), commits verified `(opened -> edited)` edges
 * into SQLite `interaction_traces`, and classifies queries into adaptive RRF routing profiles.
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeReadJsonSync, updateJsonAtomicSync } from './safe-json.mjs';
import { pruneObjectMapByTimestamp, resolveTunnelCacheDir } from './cache-dir.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

export const TRACE_HALF_LIFE_DAYS = 14;

const TRACE_SESSION_WINDOW_FILE = 'trace-session-window.json';
const TRACE_WINDOW_TTL_MS = 20 * 60 * 1000;
const TRACE_WINDOW_MAX_FILES = 24;
const TRACE_WINDOW_MAX_CONVOS = 64;
const TRACE_RECENT_STRONG_COUNT = 5;
const EPHEMERAL_WS_SEGMENT_RE = /^(?:amr-|ag-local-rag-|antigravity-test-)/i;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

const ERROR_TRACE_RE = new RegExp(
  [
    '\\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AssertionError|AggregateError|RuntimeError|ValueError|KeyError|AttributeError|ImportError|ModuleNotFoundError|Traceback|Segmentation\\s+fault|UnhandledPromiseRejection)\\b',
    '\\b(?:ERR_[A-Z0-9_]+|EACCES|ENOENT|EPERM|EBUSY|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|EISDIR|ENOTDIR|SQLITE_[A-Z_]+|PERM\\d{4}|TS\\d{4}|CWE-\\d+)\\b',
    '(?:^|\\s)at\\s+[A-Za-z0-9_$.<>]+\\s*\\([^)]+:\\d+',
    '\\.[mc]?[jt]sx?:\\d+(?::\\d+)?\\b',
    '\\bline\\s+\\d+\\s*,?\\s*in\\b',
    '\\bstack\\s*trace\\b',
    '(?:стектрейс|ошибк[аеиу]\\s+(?:типа|синтаксиса|в\\s+строке|при\\s+запуске)|падает\\s+(?:тест|с\\s+ошибкой))',
  ].join('|'),
  'i'
);

const CONCEPTUAL_ARCH_RE = new RegExp(
  [
    '\\b(?:how\\s+(?:does|do|is|are|to|can|should)|why\\s+(?:does|do|is|are)|where\\s+(?:is|are)|explain|overview|architecture|design|pipeline|lifecycle|workflow|data\\s*flow|strategy|mechanism|subsystem|integration|coordination|routing|ranking|interaction)\\b',
    '(?:как\\s+(?:работает|устроен[аоы]?|происходит|связан[аоы]?|выполняется)|почему|зачем|архитектур|пайплайн|жизненн[а-яё]*\\s+цикл|поток\\s+данных|механизм|стратеги|обзор|подсистем|интеграци|маршрутизац|ранжирован|взаимодейств)',
  ].join('|'),
  'i'
);

const CODE_SYMBOL_TOKEN_RE = /(?:[a-z][A-Z]|[A-Z]{2,}[a-z]|[a-zA-Z0-9]+_[a-zA-Z0-9_]+|\b[A-Za-z_]\w*(?:\.|::)[A-Za-z_]\w*\b|[A-Za-z0-9_-]+\.[mc]?[jt]sx?\b|[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+)/;
const BACKTICK_IDENT_RE = /`[A-Za-z_][A-Za-z0-9_.:/-]{2,}`/;

function canonicalizeNativePath(absPath = '') {
  if (!absPath) return '';
  const realFn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  try {
    return realFn(absPath);
  } catch {
    const tail = [];
    let cur = absPath;
    for (let depth = 0; depth < 16; depth++) {
      const parent = dirname(cur);
      if (!parent || parent === cur) break;
      tail.unshift(basename(cur));
      cur = parent;
      try {
        const realParent = realFn(cur);
        return join(realParent, ...tail);
      } catch {}
    }
    return absPath;
  }
}

function isUnsafePathString(trimmed = '') {
  if (!trimmed || UNSAFE_KEYS.has(trimmed) || /[\0\r\n]/.test(trimmed)) return true;
  if (/^[\\/]{2}/.test(trimmed)) return true;
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) return true;
  if (URI_SCHEME_RE.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  return false;
}

function normWsKeyLocal(workspaceRoot = '') {
  if (typeof workspaceRoot !== 'string') return '';
  const clean = workspaceRoot.replace(/\0/g, '').trim();
  if (isUnsafePathString(clean)) return '';
  try {
    const canon = canonicalizeNativePath(resolve(clean));
    return (process.platform === 'win32' ? canon.toLowerCase() : canon).replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function matchesEphemeralNorm(norm = '', tmpNorms = []) {
  if (!norm) return false;
  for (const sysTmp of tmpNorms) {
    if (sysTmp && (norm === sysTmp || norm.startsWith(`${sysTmp}/`))) return true;
  }
  if (
    norm.includes('/appdata/local/temp/') ||
    norm.endsWith('/appdata/local/temp') ||
    norm === '/tmp' ||
    norm.startsWith('/tmp/') ||
    norm.startsWith('/private/tmp/') ||
    norm.includes('/var/folders/') ||
    norm.includes('/.gemini/antigravity/brain/') ||
    norm.endsWith('/.gemini/antigravity/brain')
  ) {
    return true;
  }
  return norm.split('/').some((seg) => EPHEMERAL_WS_SEGMENT_RE.test(seg));
}

/**
 * Detects OS temporary directories, brain/scratch directories, and synthetic test workspaces
 * after canonicalizing Windows 8.3 short paths and junctions via native realpath.
 * @param {string} [workspaceRoot='']
 * @returns {boolean}
 */
export function isEphemeralWorkspace(workspaceRoot = '') {
  if (typeof workspaceRoot !== 'string') return false;
  const clean = workspaceRoot.replace(/\0/g, '').trim();
  if (!clean) return false;
  const rawTmp = String(tmpdir() || '').trim();
  const tmpNorms = [];
  if (rawTmp) {
    tmpNorms.push(rawTmp.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
    try {
      const canonTmp = canonicalizeNativePath(resolve(rawTmp)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (canonTmp && !tmpNorms.includes(canonTmp)) tmpNorms.push(canonTmp);
    } catch {}
  }
  const rawNorm = clean.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (matchesEphemeralNorm(rawNorm, tmpNorms)) return true;
  if (!isUnsafePathString(clean)) {
    try {
      const canonNorm = canonicalizeNativePath(resolve(clean)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (matchesEphemeralNorm(canonNorm, tmpNorms)) return true;
    } catch {}
  }
  return false;
}

function computeWsBucketHash(wsKey = '') {
  return createHash('sha1').update(String(wsKey)).digest('hex').slice(0, 12);
}

function sanitizeConvoKey(conversationId = 'default') {
  const raw = typeof conversationId === 'string' ? conversationId.replace(/[\0\r\n]/g, '').trim() : '';
  if (!raw || UNSAFE_KEYS.has(raw)) return 'default';
  const clipped = raw.slice(0, 128);
  return UNSAFE_KEYS.has(clipped) ? 'default' : clipped;
}

function isSameRelPath(a = '', b = '') {
  return process.platform === 'win32'
    ? String(a).toLowerCase() === String(b).toLowerCase()
    : a === b;
}

function toSafePosixRelPath(rawPath = '', workspaceRoot = '') {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 1024 || isUnsafePathString(trimmed)) return '';

  let relCandidate = trimmed;
  if (isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || isUnsafePathString(workspaceRoot.trim())) return '';
    try {
      const absWs = canonicalizeNativePath(resolve(workspaceRoot.trim()));
      const absTarget = canonicalizeNativePath(resolve(trimmed));
      relCandidate = relative(absWs, absTarget);
      if (!relCandidate || relCandidate === '.' || relCandidate.startsWith('..') || isAbsolute(relCandidate) || /^[A-Za-z]:/.test(relCandidate)) {
        return '';
      }
    } catch {
      return '';
    }
  } else if (URI_SCHEME_RE.test(trimmed)) {
    return '';
  }

  const posix = relCandidate.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!posix || posix.length > 512 || posix.startsWith('/') || URI_SCHEME_RE.test(posix) || UNSAFE_KEYS.has(posix)) return '';
  const parts = posix.split('/');
  const cleanParts = [];
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || UNSAFE_KEYS.has(seg)) return '';
    cleanParts.push(seg);
  }
  const normalized = cleanParts.join('/');
  return normalized && !UNSAFE_KEYS.has(normalized) ? normalized : '';
}

function resolveWindowFilePath(cacheDir = '') {
  const dir = typeof cacheDir === 'string' && cacheDir.trim()
    ? resolve(cacheDir.trim())
    : resolveTunnelCacheDir(PLUGIN_ROOT);
  return join(dir, TRACE_SESSION_WINDOW_FILE);
}

/**
 * Pure exponential time-decay scoring for interaction trace weights.
 * Guards against NaN, Infinity, negative weights, clock skew, and non-positive half-lives.
 * @param {number} rawWeight
 * @param {number} lastTs
 * @param {number} [nowMs=Date.now()]
 * @param {number} [halfLifeDays=14]
 * @returns {number}
 */
export function computeTraceDecayedScore(rawWeight, lastTs, nowMs = Date.now(), halfLifeDays = TRACE_HALF_LIFE_DAYS) {
  const w = Number(rawWeight);
  if (!Number.isFinite(w) || w <= 0) return 0;
  const ts = Number(lastTs);
  const now = Number(nowMs);
  if (!Number.isFinite(ts) || !Number.isFinite(now)) return 0;
  const hlRaw = Number(halfLifeDays);
  const hl = Number.isFinite(hlRaw) && hlRaw > 0 ? hlRaw : TRACE_HALF_LIFE_DAYS;
  const ageDays = Math.max(0, (now - ts) / 86_400_000);
  const decayed = w * Math.pow(2, -ageDays / hl);
  return Number.isFinite(decayed) && decayed > 0 ? decayed : 0;
}

/**
 * Deterministically classifies a search query into a zero-VRAM RRF routing profile.
 * @param {string} [query='']
 * @returns {'exact_symbol' | 'error_trace' | 'conceptual_arch' | 'balanced'}
 */
export function classifyQueryRoutingProfile(query = '') {
  const raw = typeof query === 'string' ? query.trim() : '';
  if (!raw) return 'balanced';

  if (ERROR_TRACE_RE.test(raw)) {
    return 'error_trace';
  }

  const words = raw.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const hasConceptualIntent = CONCEPTUAL_ARCH_RE.test(raw);
  const hasCodeSymbol = CODE_SYMBOL_TOKEN_RE.test(raw) || BACKTICK_IDENT_RE.test(raw);

  if (hasCodeSymbol && !hasConceptualIntent && wordCount <= 4) {
    return 'exact_symbol';
  }
  if (hasConceptualIntent) {
    return 'conceptual_arch';
  }
  if (hasCodeSymbol && wordCount <= 6 && !/[?？]/.test(raw)) {
    return 'exact_symbol';
  }
  if (wordCount >= 5 && !hasCodeSymbol) {
    return 'conceptual_arch';
  }
  return 'balanced';
}

/**
 * Records a recently opened/sliced workspace file into the per-session ring buffer
 * (`<cacheDir>/trace-session-window.json`, max 24 files/session, 20-minute TTL).
 * Non-fatal: swallows I/O errors so hooks and MCP tools never break.
 */
export function recordSessionFileTouch({
  conversationId = 'default',
  workspaceRoot = '',
  relPath = '',
  kind = 'read',
  nowMs = Date.now(),
  cacheDir = '',
  allowEphemeral = false,
} = {}) {
  try {
    if (!allowEphemeral && isEphemeralWorkspace(workspaceRoot)) {
      return { ok: false, skipped: true, reason: 'ephemeral_workspace' };
    }
    const wsKey = normWsKeyLocal(workspaceRoot);
    const normRel = toSafePosixRelPath(relPath, workspaceRoot);
    if (!wsKey || !normRel) return { ok: false, skipped: true };

    const convoKey = sanitizeConvoKey(conversationId);
    const bucketKey = `${convoKey}|${computeWsBucketHash(wsKey)}`;
    const nowRaw = Number(nowMs);
    const now = Number.isFinite(nowRaw) && nowRaw > 0 ? Math.floor(nowRaw) : Date.now();
    const safeKind = typeof kind === 'string' && kind.trim() ? kind.trim().slice(0, 24) : 'read';
    const windowFile = resolveWindowFilePath(cacheDir);

    let touchCount = 0;
    updateJsonAtomicSync(
      windowFile,
      () => ({ version: 1, sessions: {} }),
      (state) => {
        const rawSessions = state && typeof state.sessions === 'object' && !Array.isArray(state.sessions)
          ? state.sessions
          : {};
        const pruned = pruneObjectMapByTimestamp(rawSessions, {
          now,
          maxAgeMs: TRACE_WINDOW_TTL_MS,
          maxEntries: TRACE_WINDOW_MAX_CONVOS,
          getTs: (v) => Number(v?.ts || 0),
        });
        const prevEntry = Object.hasOwn(pruned, bucketKey) && pruned[bucketKey] && typeof pruned[bucketKey] === 'object'
          ? pruned[bucketKey]
          : null;
        const prevTouches = Array.isArray(prevEntry?.touches) ? prevEntry.touches : [];
        const filtered = [];
        for (const t of prevTouches) {
          if (!t || typeof t !== 'object') continue;
          const tTs = Number(t.ts || 0);
          if (!Number.isFinite(tTs) || now - tTs > TRACE_WINDOW_TTL_MS) continue;
          if (t.wsKey === wsKey && isSameRelPath(t.rel, normRel)) continue;
          if (typeof t.wsKey === 'string' && typeof t.rel === 'string' && t.wsKey && t.rel) {
            filtered.push({
              wsKey: t.wsKey,
              rel: t.rel,
              kind: typeof t.kind === 'string' ? t.kind : 'read',
              ts: tTs,
            });
          }
        }
        filtered.push({ wsKey, rel: normRel, kind: safeKind, ts: now });
        const bounded = filtered.slice(-TRACE_WINDOW_MAX_FILES);
        touchCount = bounded.length;
        pruned[bucketKey] = { ts: now, touches: bounded };
        return { version: 1, sessions: pruned };
      },
      { spaces: 0, maxWaitMs: 600, staleLockMs: 3000 }
    );
    return { ok: true, count: touchCount };
  } catch {
    return { ok: false };
  }
}

/**
 * Commits directed `(opened_rel -> edited_rel)` trace edges for a verified successful edit
 * using the session ring buffer within the 20-minute window (last 5 opened files weight 1.0,
 * earlier opened files weight 0.5). Non-fatal.
 */
export function commitVerifiedEditTrace({
  conversationId = 'default',
  workspaceRoot = '',
  editedRelPath = '',
  nowMs = Date.now(),
  cacheDir = '',
  hub = knowledgeHub,
  allowEphemeral = false,
} = {}) {
  try {
    if (!allowEphemeral && isEphemeralWorkspace(workspaceRoot)) {
      return { ok: false, skipped: true, reason: 'ephemeral_workspace', recorded: 0 };
    }
    const wsKey = normWsKeyLocal(workspaceRoot);
    const editedRel = toSafePosixRelPath(editedRelPath, workspaceRoot);
    if (!wsKey || !editedRel) return { ok: false, recorded: 0 };
    if (!hub || typeof hub.recordInteractionTrace !== 'function') {
      return { ok: false, recorded: 0 };
    }

    const convoKey = sanitizeConvoKey(conversationId);
    const wsHash = computeWsBucketHash(wsKey);
    const nowRaw = Number(nowMs);
    const now = Number.isFinite(nowRaw) && nowRaw > 0 ? Math.floor(nowRaw) : Date.now();
    const windowFile = resolveWindowFilePath(cacheDir);

    const store = safeReadJsonSync(windowFile, () => ({ version: 1, sessions: {} }), { selfHeal: false });
    const sessions = store && typeof store.sessions === 'object' && !Array.isArray(store.sessions)
      ? store.sessions
      : {};
    const baseConvoKeys = [convoKey];
    const isoSepIdx = convoKey.indexOf('__');
    if (isoSepIdx > 0) {
      const baseKey = sanitizeConvoKey(convoKey.slice(0, isoSepIdx));
      if (baseKey && !baseConvoKeys.includes(baseKey)) {
        baseConvoKeys.push(baseKey);
      }
    }
    if (!baseConvoKeys.includes('mcp_default')) {
      baseConvoKeys.push('mcp_default');
    }

    // Check per-(convo, wsHash) buckets plus legacy unbucketed keys for backward compatibility
    const lookupKeys = [];
    for (const k of baseConvoKeys) {
      const bucketed = `${k}|${wsHash}`;
      if (!lookupKeys.includes(bucketed)) lookupKeys.push(bucketed);
      if (!lookupKeys.includes(k)) lookupKeys.push(k);
    }

    const rawTouches = [];
    for (const key of lookupKeys) {
      const entry = Object.hasOwn(sessions, key) && sessions[key] && typeof sessions[key] === 'object'
        ? sessions[key]
        : null;
      if (Array.isArray(entry?.touches)) {
        for (const t of entry.touches) rawTouches.push(t);
      }
    }

    const latestByRel = new Map();
    for (const t of rawTouches) {
      if (!t || typeof t !== 'object') continue;
      if (t.wsKey !== wsKey) continue;
      const tTs = Number(t.ts || 0);
      if (!Number.isFinite(tTs) || now - tTs > TRACE_WINDOW_TTL_MS) continue;
      const cleanRel = toSafePosixRelPath(t.rel, workspaceRoot);
      if (!cleanRel || isSameRelPath(cleanRel, editedRel)) continue;
      const key = process.platform === 'win32' ? cleanRel.toLowerCase() : cleanRel;
      const prev = latestByRel.get(key);
      if (!prev || tTs >= prev.ts) {
        latestByRel.set(key, { relPath: cleanRel, ts: tTs });
      }
    }

    if (latestByRel.size === 0) return { ok: true, recorded: 0 };

    const ordered = Array.from(latestByRel.values()).sort((a, b) => a.ts - b.ts);
    const strongCutoff = Math.max(0, ordered.length - TRACE_RECENT_STRONG_COUNT);
    const openedFiles = ordered.map((item, idx) => ({
      relPath: item.relPath,
      weightDelta: idx >= strongCutoff ? 1.0 : 0.5,
    }));

    return hub.recordInteractionTrace({
      workspaceRoot,
      openedFiles,
      editedFile: editedRel,
      nowMs: now,
      halfLifeDays: TRACE_HALF_LIFE_DAYS,
      allowEphemeral,
    });
  } catch {
    return { ok: false, recorded: 0 };
  }
}
