/**
 * @file debug-logger.mjs
 * @description Rotating, privacy-redacted NDJSON diagnostic logger and support bundle exporter.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { arch, homedir, hostname, platform, release, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTunnelCacheDir } from './cache-dir.mjs';
import { safeReadJsonSync, sleepSync, withFileLockSync } from './safe-json.mjs';
import { redactSecretsInText } from './security-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = join(__dirname, '..');

export const VALID_DEBUG_LOG_MODES = new Set(['off', 'errors', 'verbose']);
export const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_READ_LOG_BYTES = DEFAULT_MAX_LOG_BYTES * 4;
const MAX_STRING_LEN = 2000;
const MAX_KEY_LEN = 160;
const MAX_ARRAY_ITEMS = 80;
const MAX_OBJECT_KEYS = 80;
const MAX_DEPTH = 6;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|auth(?!or\b)|cookie|api[-_]?key|private[-_]?key|access[-_]?key|credential)/i;
const SAFE_NUMERIC_COUNT_KEY_RE = /(?:tokens|tokencount|tokenbudget|tokenlimit|tokenthreshold)$/i;
const PROTO_SAFE_REVIVER = (key, value) => (key === '__proto__' ? undefined : value);

function escapeRegexLiteral(str = '') {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolvePluginRoot(pluginRoot = '') {
  if (typeof pluginRoot === 'string' && pluginRoot.trim()) {
    return resolve(pluginRoot.trim());
  }
  return DEFAULT_PLUGIN_ROOT;
}

/**
 * Returns active and rotated NDJSON debug log file paths inside `.cache`.
 * @param {string} [pluginRoot='']
 */
export function getDebugLogPaths(pluginRoot = '') {
  const root = resolvePluginRoot(pluginRoot);
  const cacheDir = resolveTunnelCacheDir(root);
  return {
    cacheDir,
    activePath: join(cacheDir, 'debug-log.ndjson'),
    prevPath: join(cacheDir, 'debug-log.prev.ndjson'),
  };
}

/**
 * Resolves effective debug logging mode: `off` | `errors` | `verbose`.
 * @param {object | null} [state=null]
 * @param {string} [pluginRoot='']
 */
export function resolveDebugLogMode(state = null, pluginRoot = '') {
  const envMode = typeof process.env.TUNNEL_DEBUG_LOG === 'string'
    ? process.env.TUNNEL_DEBUG_LOG.trim().toLowerCase()
    : '';
  if (VALID_DEBUG_LOG_MODES.has(envMode)) return envMode;

  let resolvedState = state;
  if (!resolvedState || typeof resolvedState !== 'object') {
    const root = resolvePluginRoot(pluginRoot);
    const stateFile = typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()
      ? resolve(process.env.TUNNEL_TEST_STATE_PATH.trim())
      : join(root, 'router-state.json');
    resolvedState = safeReadJsonSync(stateFile, null, { selfHeal: false });
  }

  const raw = typeof resolvedState?.debugLogMode === 'string'
    ? resolvedState.debugLogMode.trim().toLowerCase()
    : '';
  if (VALID_DEBUG_LOG_MODES.has(raw)) return raw;
  return 'errors';
}

/**
 * Checks whether an entry severity should be written for the current log mode.
 * @param {string} [level='info']
 * @param {string} [mode='errors']
 */
export function shouldLogDebug(level = 'info', mode = 'errors') {
  const normMode = VALID_DEBUG_LOG_MODES.has(String(mode || '').toLowerCase())
    ? String(mode).toLowerCase()
    : 'errors';
  if (normMode === 'off') return false;
  if (normMode === 'verbose') return true;
  const normLvl = String(level || 'info').trim().toLowerCase();
  return normLvl === 'error' || normLvl === 'warn';
}

function resolveUserIdentityHints(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  let home = typeof safeOpts.homedir === 'string' ? safeOpts.homedir.trim() : '';
  if (!home) {
    try { home = homedir(); } catch { home = ''; }
  }
  let user = typeof safeOpts.username === 'string' ? safeOpts.username.trim() : '';
  if (!user) {
    try { user = userInfo().username || ''; } catch { user = ''; }
  }
  let host = typeof safeOpts.hostname === 'string' ? safeOpts.hostname.trim() : '';
  if (!host) {
    try { host = hostname() || ''; } catch { host = ''; }
  }
  return { home, user, host };
}

/**
 * Redacts secrets, home directories, OS usernames, and hostnames from free text.
 * @param {string} [text='']
 * @param {{ homedir?: string, username?: string, hostname?: string }} [opts={}]
 */
export function sanitizeDebugText(text = '', opts = {}) {
  if (typeof text !== 'string' || !text) return '';
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  let out = redactSecretsInText(text);
  const { home, user, host } = resolveUserIdentityHints(safeOpts);

  if (home && home.length >= 3) {
    const winHome = home.replace(/\//g, '\\').replace(/\\+$/, '');
    const winHomeEscaped = winHome.includes('\\') ? winHome.replace(/\\/g, '\\\\') : '';
    const posixHome = home.replace(/\\/g, '/').replace(/\/+$/, '');
    const homeVariants = Array.from(new Set([winHomeEscaped, winHome, posixHome].filter(Boolean)))
      .sort((a, b) => b.length - a.length);
    for (const variant of homeVariants) {
      const isWinVariant = /^[A-Za-z]:[\\/]/.test(variant);
      const flags = isWinVariant || process.platform === 'win32' ? 'gi' : 'g';
      out = out.replace(
        new RegExp(`${escapeRegexLiteral(variant)}(?=$|[\\\\/"'\`\\s,;:()\\]}>?#])`, flags),
        '<HOME>'
      );
    }
  }

  out = out.replace(/([A-Za-z]:\\{1,2}Users\\{1,2})([^\\/:*?"'`<>|\r\n\s,;:)\]}#]+)/gi, '$1<USER>');
  out = out.replace(/(\/(?:Users|home)\/)([^/\\"'`\r\n\s,;:)\]}>?#]+)/gi, '$1<USER>');

  if (user && user.length >= 3) {
    const flags = process.platform === 'win32' ? 'gi' : 'g';
    out = out.replace(
      new RegExp(`(^|[^A-Za-z0-9_А-Яа-яЁё-])${escapeRegexLiteral(user)}(?=$|[^A-Za-z0-9_А-Яа-яЁё-])`, flags),
      '$1<USER>'
    );
  }

  if (host && host.length >= 3 && !/^(?:localhost|127\.0\.0\.1)$/i.test(host)) {
    out = out.replace(
      new RegExp(`(^|[^A-Za-z0-9_А-Яа-яЁё-])${escapeRegexLiteral(host)}(?=$|[^A-Za-z0-9_А-Яа-яЁё-])`, 'gi'),
      '$1<HOST>'
    );
  }

  const limit = Number.isFinite(Number(safeOpts.maxLen)) && Number(safeOpts.maxLen) > 0
    ? Math.round(Number(safeOpts.maxLen))
    : MAX_STRING_LEN;
  if (out.length > limit) {
    return `${out.slice(0, limit)}…[truncated]`;
  }
  return out;
}

function sanitizeDebugPayloadInner(value, safeOpts, depth, ancestors) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeDebugText(value, safeOpts);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: sanitizeDebugText(value.name || 'Error', safeOpts),
      message: sanitizeDebugText(value.message || '', safeOpts),
      stack: sanitizeDebugText(String(value.stack || ''), { ...safeOpts, maxLen: 1200 }),
    };
  }
  if (Buffer.isBuffer(value)) {
    return `[Buffer ${value.byteLength} bytes]`;
  }
  if (ArrayBuffer.isView(value)) {
    const viewName = value.constructor?.name || 'TypedArray';
    return `[${viewName} ${value.byteLength} bytes]`;
  }
  if (value instanceof ArrayBuffer) {
    return `[ArrayBuffer ${value.byteLength} bytes]`;
  }
  if (depth >= MAX_DEPTH) return '[max-depth]';
  const maxArr = Number.isFinite(Number(safeOpts.maxArrayItems)) && Number(safeOpts.maxArrayItems) > 0
    ? Math.round(Number(safeOpts.maxArrayItems))
    : MAX_ARRAY_ITEMS;
  const maxKeys = Number.isFinite(Number(safeOpts.maxObjectKeys)) && Number(safeOpts.maxObjectKeys) > 0
    ? Math.round(Number(safeOpts.maxObjectKeys))
    : MAX_OBJECT_KEYS;
  const keyMaxLen = Number.isFinite(Number(safeOpts.maxLen)) && Number(safeOpts.maxLen) > 0
    ? Math.min(MAX_KEY_LEN, Math.round(Number(safeOpts.maxLen)))
    : MAX_KEY_LEN;
  if (typeof value === 'object') {
    if (ancestors.has(value)) return '[circular]';
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.slice(0, maxArr).map((item) => sanitizeDebugPayloadInner(item, safeOpts, depth + 1, ancestors));
      }
      if (value instanceof Set) {
        const items = [];
        for (const item of value) {
          if (items.length >= maxArr) break;
          items.push(sanitizeDebugPayloadInner(item, safeOpts, depth + 1, ancestors));
        }
        return items;
      }
      if (value instanceof Map) {
        const entries = [];
        for (const [k, v] of value.entries()) {
          if (entries.length >= maxKeys) break;
          const safeK = sanitizeDebugPayloadInner(k, safeOpts, depth + 1, ancestors);
          const keyStr = typeof k === 'string' ? k : (typeof safeK === 'string' ? safeK : '');
          const isSensitive = Boolean(keyStr && SENSITIVE_KEY_RE.test(keyStr));
          const safeV = (isSensitive && !((typeof v === 'number' || typeof v === 'boolean') && SAFE_NUMERIC_COUNT_KEY_RE.test(keyStr)))
            ? '[REDACTED]'
            : sanitizeDebugPayloadInner(v, safeOpts, depth + 1, ancestors);
          entries.push([safeK, safeV]);
        }
        return entries;
      }
      const out = {};
      const keys = Object.keys(value).slice(0, maxKeys);
      for (const k of keys) {
        if (UNSAFE_OBJECT_KEYS.has(k)) continue;
        const safeKey = sanitizeDebugText(k, { ...safeOpts, maxLen: keyMaxLen });
        if (UNSAFE_OBJECT_KEYS.has(safeKey)) continue;
        const v = value[k];
        const isSensitiveKey = SENSITIVE_KEY_RE.test(k) || SENSITIVE_KEY_RE.test(safeKey);
        if (isSensitiveKey && !((typeof v === 'number' || typeof v === 'boolean') && SAFE_NUMERIC_COUNT_KEY_RE.test(k))) {
          out[safeKey] = '[REDACTED]';
          continue;
        }
        out[safeKey] = sanitizeDebugPayloadInner(v, safeOpts, depth + 1, ancestors);
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  return sanitizeDebugText(String(value), safeOpts);
}

/**
 * Recursively sanitizes structured metadata for safe persistence and export.
 * @param {any} value
 * @param {{ homedir?: string, username?: string, hostname?: string, maxArrayItems?: number, maxObjectKeys?: number }} [opts={}]
 * @param {number} [depth=0]
 */
export function sanitizeDebugPayload(value, opts = {}, depth = 0) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  return sanitizeDebugPayloadInner(value, safeOpts, depth, new WeakSet());
}

function parseStrictTimestampMs(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || Math.abs(n) > 8.64e15) return null;
  return n;
}

function parseStrictDurationMs(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.round(n));
}

const DEBUG_LOG_LOCK_OPTS = { maxWaitMs: 250, staleLockMs: 2500 };

function rotateLogIfNeededLocked(activePath, prevPath, maxBytes) {
  try {
    if (!existsSync(activePath)) return;
    const lockedStat = statSync(activePath);
    if (Number(lockedStat.size || 0) < maxBytes) return;

    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        renameSync(activePath, prevPath);
        return;
      } catch (err) {
        const code = err?.code;
        if (code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          if (!existsSync(activePath)) return;
          try {
            if (existsSync(prevPath)) unlinkSync(prevPath);
          } catch {}
          if (attempt < 3) sleepSync(15 * (attempt + 1));
          continue;
        }
        return;
      }
    }
  } catch {}
}

/**
 * Appends a single sanitized NDJSON entry if enabled by `debugLogMode`. Never throws.
 * @param {object} [entry={}]
 * @param {{ pluginRoot?: string, state?: object | null, maxBytes?: number, force?: boolean }} [opts={}]
 */
export function appendDebugLog(entry = {}, opts = {}) {
  try {
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const safeEntry = entry && typeof entry === 'object' ? entry : {};
    const level = ['debug', 'info', 'warn', 'error'].includes(String(safeEntry.level || '').toLowerCase())
      ? String(safeEntry.level).toLowerCase()
      : 'info';
    const root = resolvePluginRoot(safeOpts.pluginRoot);
    const mode = resolveDebugLogMode(safeOpts.state || null, root);
    if (!safeOpts.force && !shouldLogDebug(level, mode)) {
      return false;
    }

    const { cacheDir, activePath, prevPath } = getDebugLogPaths(root);
    mkdirSync(cacheDir, { recursive: true });
    const maxBytes = Math.max(1024, Number(safeOpts.maxBytes) || DEFAULT_MAX_LOG_BYTES);

    const parsedTs = parseStrictTimestampMs(safeEntry.ts);
    const nowMs = parsedTs !== null ? parsedTs : Date.now();
    const record = {
      ts: nowMs,
      iso: new Date(nowMs).toISOString(),
      level,
      source: sanitizeDebugText(String(safeEntry.source || 'core'), { ...safeOpts, maxLen: 64 }),
      event: sanitizeDebugText(String(safeEntry.event || 'log'), { ...safeOpts, maxLen: 96 }),
      message: sanitizeDebugText(String(safeEntry.message || ''), { ...safeOpts, maxLen: 1200 }),
    };
    const parsedDuration = parseStrictDurationMs(safeEntry.durationMs);
    if (parsedDuration !== null) {
      record.durationMs = parsedDuration;
    }
    if (safeEntry.meta !== undefined) {
      record.meta = sanitizeDebugPayload(safeEntry.meta, safeOpts);
    }

    const doAppend = typeof safeOpts.appendFileFn === 'function' ? safeOpts.appendFileFn : appendFileSync;
    const line = `${JSON.stringify(record)}\n`;
    withFileLockSync(activePath, () => {
      rotateLogIfNeededLocked(activePath, prevPath, maxBytes);
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          doAppend(activePath, line, 'utf8');
          break;
        } catch (err) {
          const code = err?.code;
          if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 3) {
            sleepSync(15 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
    }, DEBUG_LOG_LOCK_OPTS);
    return true;
  } catch {
    return false;
  }
}

function parseJsonProtoSafe(rawLine) {
  return rawLine.includes('__proto__') || rawLine.includes('\\u')
    ? JSON.parse(rawLine, PROTO_SAFE_REVIVER)
    : JSON.parse(rawLine);
}

function readBoundedTailUtf8(filePath, fileSize, maxBytes = MAX_READ_LOG_BYTES) {
  if (fileSize <= maxBytes) {
    return readFileSync(filePath, 'utf8');
  }
  const offset = Math.max(0, fileSize - maxBytes);
  const len = fileSize - offset;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(filePath, 'r');
  let totalRead = 0;
  try {
    while (totalRead < len) {
      const n = readSync(fd, buf, totalRead, len - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    closeSync(fd);
  }
  const tailText = buf.subarray(0, totalRead).toString('utf8');
  // Drop the leading partial line produced by slicing mid-file
  const firstNl = tailText.indexOf('\n');
  return firstNl >= 0 ? tailText.slice(firstNl + 1) : '';
}

function readNdjsonFileSafe(filePath, maxReadBytes = MAX_READ_LOG_BYTES) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const st = statSync(filePath);
      const size = Number(st.size || 0);
      const raw = readBoundedTailUtf8(filePath, size, maxReadBytes);
      const entries = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = parseJsonProtoSafe(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            entries.push(parsed);
          }
        } catch {}
      }
      return { entries, bytes: size };
    } catch (err) {
      const code = err?.code;
      if (code === 'ENOENT') return { entries: [], bytes: 0 };
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 3) {
        sleepSync(15 * (attempt + 1));
        continue;
      }
      return { entries: [], bytes: 0 };
    }
  }
  return { entries: [], bytes: 0 };
}

/**
 * Reads recorded entries from rotated + active NDJSON logs.
 * @param {{ pluginRoot?: string, limit?: number, level?: string }} [options={}]
 */
export function readDebugLogEntries(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const root = resolvePluginRoot(opts.pluginRoot);
  const { cacheDir, activePath, prevPath } = getDebugLogPaths(root);
  const readSnapshot = () => ({
    prev: readNdjsonFileSafe(prevPath),
    active: readNdjsonFileSafe(activePath),
  });
  let prev = { entries: [], bytes: 0 };
  let active = { entries: [], bytes: 0 };
  if (existsSync(cacheDir) && (existsSync(activePath) || existsSync(prevPath) || existsSync(`${activePath}.lock`))) {
    try {
      const snap = withFileLockSync(activePath, readSnapshot, { ...DEBUG_LOG_LOCK_OPTS, createDir: false });
      prev = snap.prev;
      active = snap.active;
    } catch {
      const snap = readSnapshot();
      prev = snap.prev;
      active = snap.active;
    }
  }
  const all = [...prev.entries, ...active.entries];

  let errorCount = 0;
  let warnCount = 0;
  let lastEntryAt = 0;
  for (const item of all) {
    const lvl = String(item.level || '').toLowerCase();
    if (lvl === 'error') errorCount += 1;
    else if (lvl === 'warn') warnCount += 1;
    if (Number(item.ts || 0) > lastEntryAt) lastEntryAt = Number(item.ts || 0);
  }

  const filterLevel = String(opts.level || 'all').trim().toLowerCase();
  const filtered = filterLevel && filterLevel !== 'all'
    ? all.filter((it) => String(it.level || '').toLowerCase() === filterLevel)
    : all;

  const limit = Math.max(1, Math.min(2000, Number(opts.limit) || 250));
  const sliced = filtered.slice(-limit);

  return {
    totalEntries: all.length,
    filteredEntries: filtered.length,
    errorCount,
    warnCount,
    fileSizeBytes: prev.bytes + active.bytes,
    lastEntryAt,
    entries: sliced,
  };
}

/**
 * Deletes active and rotated debug log files.
 * @param {{ pluginRoot?: string }} [options={}]
 */
export function clearDebugLog(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { cacheDir, activePath, prevPath } = getDebugLogPaths(opts.pluginRoot);
  if (!existsSync(cacheDir)) {
    return { ok: true, clearedFiles: 0 };
  }
  let cleared = 0;
  const failedPaths = [];
  let lastErr = null;
  try {
    withFileLockSync(activePath, () => {
      for (const fp of [activePath, prevPath]) {
        if (!existsSync(fp)) continue;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            unlinkSync(fp);
            cleared += 1;
            break;
          } catch (err) {
            const code = err?.code;
            if (code === 'ENOENT') {
              break;
            }
            if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 3) {
              sleepSync(15 * (attempt + 1));
              continue;
            }
            lastErr = err;
            failedPaths.push(fp);
            break;
          }
        }
      }
    }, { ...DEBUG_LOG_LOCK_OPTS, createDir: false });
  } catch (lockErr) {
    lastErr = lockErr;
    for (const fp of [activePath, prevPath]) {
      if (existsSync(fp) && !failedPaths.includes(fp)) {
        failedPaths.push(fp);
      }
    }
    return {
      ok: false,
      clearedFiles: cleared,
      error: lockErr?.message || String(lockErr || 'Failed to acquire debug log lock'),
      failedPaths,
    };
  }
  if (failedPaths.length > 0) {
    return {
      ok: false,
      clearedFiles: cleared,
      error: lastErr?.message || String(lastErr || 'Failed to clear debug log files'),
      failedPaths,
    };
  }
  return { ok: true, clearedFiles: cleared };
}

/**
 * Returns summary status of the debug logger for UI badges and APIs.
 * @param {{ pluginRoot?: string, state?: object | null }} [options={}]
 */
export function getDebugLogStatus(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const root = resolvePluginRoot(opts.pluginRoot);
  const mode = resolveDebugLogMode(opts.state || null, root);
  const stats = readDebugLogEntries({ pluginRoot: root, limit: 1 });
  return {
    ok: true,
    mode,
    enabled: mode !== 'off',
    verbose: mode === 'verbose',
    totalEntries: stats.totalEntries,
    errorCount: stats.errorCount,
    warnCount: stats.warnCount,
    fileSizeBytes: stats.fileSizeBytes,
    lastEntryAt: stats.lastEntryAt,
  };
}

function readLocalPluginInfo(root) {
  const pluginManifest = safeReadJsonSync(join(root, 'plugin.json'), null, { selfHeal: false });
  const pkgManifest = safeReadJsonSync(join(root, 'package.json'), null, { selfHeal: false });
  const version = (typeof pluginManifest?.version === 'string' && pluginManifest.version.trim())
    || (typeof pkgManifest?.version === 'string' && pkgManifest.version.trim())
    || '4.14.4';
  const name = (typeof pluginManifest?.name === 'string' && pluginManifest.name.trim())
    || (typeof pkgManifest?.name === 'string' && pkgManifest.name.trim())
    || 'antigravity-model-router';
  const rawRepo =
    (typeof pluginManifest?.repository?.url === 'string' && pluginManifest.repository.url.trim())
    || (typeof pluginManifest?.repository === 'string' && pluginManifest.repository.trim())
    || (typeof pkgManifest?.repository?.url === 'string' && pkgManifest.repository.url.trim())
    || (typeof pkgManifest?.repository === 'string' && pkgManifest.repository.trim())
    || '';
  const ghMatch = /(?:^|github\.com[/:])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(rawRepo);
  const repo = (ghMatch ? ghMatch[1] : rawRepo) || 'vaszuevvas-coder/antigravity-model-router';
  return { name, version, repo };
}

/**
 * Builds a complete anonymized diagnostic bundle ready to save as JSON and share with maintainers.
 * @param {object} [options={}]
 */
export function buildDiagnosticBundle(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const root = resolvePluginRoot(opts.pluginRoot);
  const meta = readLocalPluginInfo(root);
  const mode = resolveDebugLogMode(opts.state || null, root);
  const logStats = readDebugLogEntries({
    pluginRoot: root,
    limit: Math.max(1, Math.min(1000, Number(opts.limit) || 400)),
  });

  const rawState = opts.state && typeof opts.state === 'object' ? { ...opts.state } : {};
  if (Array.isArray(rawState.federatedWorkspaces)) {
    rawState.federatedWorkspaces = rawState.federatedWorkspaces.map((_w, i) => `<FEDERATED_WS_${i + 1}>`);
  }

  const rawBundle = {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    plugin: {
      name: meta.name,
      version: meta.version,
      repo: meta.repo,
    },
    environment: {
      platform: platform(),
      osRelease: release(),
      arch: arch(),
      nodeVersion: process.version,
    },
    debugLog: {
      mode,
      totalEntries: logStats.totalEntries,
      errorCount: logStats.errorCount,
      warnCount: logStats.warnCount,
      fileSizeBytes: logStats.fileSizeBytes,
      lastEntryAt: logStats.lastEntryAt,
    },
    state: {},
    health: opts.healthReport || null,
    runtime: {
      updateStatus: opts.updateStatus || null,
      ram: opts.ramStatus ? (() => {
        const r = opts.ramStatus;
        const wsFilesSum = Array.isArray(r.workspaces)
          ? r.workspaces.reduce((acc, w) => acc + Number(w?.files || w?.filesCount || 0), 0)
          : 0;
        return {
          daemonRunning: Boolean(r.daemonRunning ?? r.active ?? r.running),
          filesCount: Number(r.filesCount ?? r.cachedFiles ?? wsFilesSum),
          usedMb: Number(r.usedMb ?? r.cacheUsedMb ?? 0),
          budgetMb: Number(r.budgetMb ?? r.maxBudgetMb ?? r.ramMaxBudgetMb ?? 0),
        };
      })() : null,
      gpu: opts.gpuStatus ? (() => {
        const g = opts.gpuStatus;
        return {
          reachable: Boolean(g.reachable ?? g.ollama?.running),
          chatModel: g.chatModel || g.config?.gpuChatModel || '',
          embedModel: g.embedModel || g.config?.gpuEmbedModel || '',
          error: g.error || g.pullStatus?.error || g.ollamaInstallStatus?.error || '',
        };
      })() : null,
    },
    entries: [],
  };

  const sanitizedBundle = sanitizeDebugPayload(rawBundle, opts);
  sanitizedBundle.state = sanitizeDebugPayload(
    rawState,
    { ...opts, maxObjectKeys: Math.max(256, Object.keys(rawState).length + 16) },
    1
  );
  sanitizedBundle.entries = logStats.entries.map((entry) => sanitizeDebugPayload(entry, opts, 1));
  return sanitizedBundle;
}

/**
 * Formats a concise Markdown summary from an already-sanitized diagnostic bundle.
 * @param {object} bundle
 * @param {string} [lang='ru']
 */
export function formatDiagnosticBundleSummary(bundle = {}, lang = 'ru') {
  const isEn = String(lang || 'ru').trim().toLowerCase() === 'en';
  const b = bundle && typeof bundle === 'object' ? bundle : {};
  const plugin = b.plugin || {};
  const env = b.environment || {};
  const dbg = b.debugLog || {};
  const entries = Array.isArray(b.entries) ? b.entries : [];
  const recentErrors = entries.filter((e) => e && (e.level === 'error' || e.level === 'warn')).slice(-8);

  const lines = [
    isEn
      ? `### The Tunnel Diagnostic Report (v${plugin.version || '?'})`
      : `### Отчёт диагностики The Tunnel (v${plugin.version || '?'})`,
    `- **Generated:** ${b.generatedAt || new Date().toISOString()}`,
    `- **OS / Node:** ${env.platform || '?'} ${env.osRelease || ''} (${env.arch || '?'}) · Node ${env.nodeVersion || '?'}`,
    `- **Debug Mode:** \`${dbg.mode || 'errors'}\` · Entries: ${Number(dbg.totalEntries || 0)} (errors: ${Number(dbg.errorCount || 0)}, warns: ${Number(dbg.warnCount || 0)})`,
  ];

  if (b.health && typeof b.health === 'object') {
    const score = b.health.score !== undefined ? `${b.health.score}/100` : 'n/a';
    const issues = Array.isArray(b.health.issues) ? b.health.issues.length : 0;
    lines.push(`- **Health-Doctor:** ${score} (issues: ${issues})`);
  }

  if (recentErrors.length > 0) {
    lines.push('', isEn ? '#### Recent Errors / Warnings' : '#### Последние ошибки и предупреждения');
    for (const err of recentErrors) {
      lines.push(`- \`[${err.iso || ''}] [${String(err.level || 'error').toUpperCase()}] [${err.source || 'core'}:${err.event || 'log'}]\` ${err.message || ''}`);
    }
  } else {
    lines.push('', isEn ? '_No errors or warnings recorded in log._' : '_Ошибок и предупреждений в логе не зафиксировано._');
  }

  return lines.join('\n');
}
