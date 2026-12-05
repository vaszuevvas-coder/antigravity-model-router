/**
 * @file execution-tracker.mjs
 * @description Active Task Scratchpad & Zero-Turn Fault Frame Extractor.
 * Tracks multi-file task progress, pending dependents, and extracts targeted code frames
 * around runtime and syntax faults for zero-turn recovery.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeReadJsonSync, updateJsonAtomicSync } from './safe-json.mjs';
import { ensureTunnelCacheDir, pruneObjectMapByTimestamp, resolveTunnelCacheDir } from './cache-dir.mjs';
import { checkFileSecurity, detectRemoteUncHost, redactSecretsInText } from './security-guard.mjs';

const SECRET_FAULT_FILENAME_RE =
  /^\.env(?:\..+)?$|\.(?:pem|key|pfx|p12)$|(?:^|[\\/])(?:id_rsa|id_ed25519|\.npmrc|\.netrc|\.pypirc)$/i;

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const MAX_TRACKER_TASKS = 64;
const MAX_FAULT_FRAME_CHARS = 650;
const CONSUMPTION_LOCK_WAIT_MS = 300;
const FAULT_FRAME_HEADER_PATH_RE = /^🔬 \[Fault Frame: (.+?):L\d+-L\d+\]/;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function normalizeEditedMap(rawEdited) {
  if (!isPlainObject(rawEdited)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawEdited)) {
    if (!k || UNSAFE_KEYS.has(k.toLowerCase())) continue;
    if (isPlainObject(v)) {
      out[k] = {
        verifyOk: Boolean(v.verifyOk),
        ts: Number.isFinite(Number(v.ts)) ? Number(v.ts) : 0,
      };
    } else {
      out[k] = { verifyOk: false, ts: 0 };
    }
  }
  return out;
}

function normalizeStringList(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.filter((item) => typeof item === 'string' && item.trim().length > 0);
}

function normalizeTaskRecord(rawTask) {
  if (!isPlainObject(rawTask)) return null;
  const brokenDependentsByProvider = {};
  if (isPlainObject(rawTask.brokenDependentsByProvider)) {
    for (const [k, v] of Object.entries(rawTask.brokenDependentsByProvider)) {
      if (!k || UNSAFE_KEYS.has(k.toLowerCase()) || !Array.isArray(v)) continue;
      brokenDependentsByProvider[k] = v.filter((d) => typeof d === 'string' && d.trim().length > 0);
    }
  }
  const brokenAlertsByProvider = {};
  if (isPlainObject(rawTask.brokenAlertsByProvider)) {
    for (const [k, v] of Object.entries(rawTask.brokenAlertsByProvider)) {
      if (!k || UNSAFE_KEYS.has(k.toLowerCase()) || typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (trimmed) brokenAlertsByProvider[k] = v;
    }
  }
  return {
    ...rawTask,
    edited: normalizeEditedMap(rawTask.edited),
    pendingDependents: normalizeStringList(rawTask.pendingDependents),
    brokenDependentsByProvider,
    brokenAlertsByProvider,
    brokenContractAlert: typeof rawTask.brokenContractAlert === 'string' ? rawTask.brokenContractAlert : '',
    faultFrame: typeof rawTask.faultFrame === 'string' ? rawTask.faultFrame : '',
    faultFrameFile: typeof rawTask.faultFrameFile === 'string' ? rawTask.faultFrameFile : '',
    faultFrameSourceFile: typeof rawTask.faultFrameSourceFile === 'string' ? rawTask.faultFrameSourceFile : '',
    dirty: Boolean(rawTask.dirty),
    ts: Number.isFinite(Number(rawTask.ts)) ? Number(rawTask.ts) : 0,
    workspaceRoot: typeof rawTask.workspaceRoot === 'string' ? rawTask.workspaceRoot : '',
    goal: typeof rawTask.goal === 'string' ? rawTask.goal : '',
    inspectedFiles: normalizeStringList(rawTask.inspectedFiles),
    activeContracts: normalizeStringList(rawTask.activeContracts),
    invariants: normalizeStringList(rawTask.invariants),
    hadBarrier: Boolean(rawTask.hadBarrier),
    barrierActive: Boolean(rawTask.barrierActive),
    failedFiles: normalizeStringList(rawTask.failedFiles),
    lastBarrierSummary: typeof rawTask.lastBarrierSummary === 'string' ? rawTask.lastBarrierSummary : '',
    crysSignaled: Boolean(rawTask.crysSignaled),
  };
}

function extractFaultFrameRelPath(frameText = '', root = '') {
  if (typeof frameText !== 'string' || !frameText) return '';
  const m = FAULT_FRAME_HEADER_PATH_RE.exec(frameText);
  if (!m || !m[1]) return '';
  return root ? canonicalizeTrackedRelPath(m[1], root) : m[1].replace(/\\/g, '/');
}

function getCacheDir() {
  return resolveTunnelCacheDir(PLUGIN_ROOT);
}

function getTrackerFile() {
  return join(getCacheDir(), 'execution-tracker.json');
}

export const TTL_MS = 15 * 60 * 1000; // 15 minutes active task window
export const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tolocalestring',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

/**
 * Ensures cache directory exists.
 */
function ensureCacheDir() {
  ensureTunnelCacheDir(getCacheDir());
}

function pruneTrackerTasks(tasks = {}, now = Date.now()) {
  return pruneObjectMapByTimestamp(tasks, {
    maxEntries: MAX_TRACKER_TASKS,
    maxAgeMs: TTL_MS,
    now,
    getTs: (t) => Number(t?.ts || 0),
  });
}

/**
 * Creates empty initial tracker state.
 */
function createInitialState() {
  return {
    version: '3.0.0',
    tasks: {},
  };
}

function normalizeTrackerState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return createInitialState();
  }
  const tasks = state.tasks && typeof state.tasks === 'object' && !Array.isArray(state.tasks)
    ? state.tasks
    : {};
  return { ...state, tasks };
}

function normalizeWorkspaceRootForCompare(ws = '') {
  const s = typeof ws === 'string' ? ws.trim() : '';
  if (!s) return '';
  const norm = resolve(s).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function sameWorkspaceRoot(a = '', b = '') {
  const na = normalizeWorkspaceRootForCompare(a);
  const nb = normalizeWorkspaceRootForCompare(b);
  return Boolean(na && nb && na === nb);
}

function resolveWorkspaceScopeKey(workspaceRoot = '') {
  const normWs = normalizeWorkspaceRootForCompare(workspaceRoot);
  if (!normWs) return '';
  return `ws_${createHash('sha1').update(normWs).digest('hex').slice(0, 12)}`;
}

function resolveScopeKey(conversationId = '', workspaceRoot = '') {
  const rawCid = typeof conversationId === 'string' ? conversationId.trim() : '';
  const wsKey = resolveWorkspaceScopeKey(workspaceRoot);
  if (rawCid && rawCid !== 'default') {
    const safeCid = sanitizeKey(rawCid, '');
    if (safeCid) return safeCid;
    const unsafeHash = `cid_${createHash('sha1').update(rawCid).digest('hex').slice(0, 10)}`;
    return wsKey ? `${unsafeHash}_${wsKey}` : unsafeHash;
  }
  if (wsKey) return wsKey;
  return 'default';
}

function resolveTaskKeyInState(tasks, conversationId = '', workspaceRoot = '') {
  const baseKey = resolveScopeKey(conversationId, workspaceRoot);
  const wsKey = resolveWorkspaceScopeKey(workspaceRoot);
  const scopedWsKey = wsKey && baseKey !== wsKey && !baseKey.endsWith(`_${wsKey}`)
    ? `${baseKey}__${wsKey}`
    : baseKey;
  const baseTask = tasks && Object.hasOwn(tasks, baseKey) ? tasks[baseKey] : null;
  if (baseTask) {
    if (workspaceRoot && baseTask.workspaceRoot && !sameWorkspaceRoot(workspaceRoot, baseTask.workspaceRoot)) {
      return scopedWsKey;
    }
    return baseKey;
  }
  if (scopedWsKey !== baseKey && tasks && Object.hasOwn(tasks, scopedWsKey)) {
    return scopedWsKey;
  }
  return baseKey;
}

const INTERNAL_AUTONOMOUS_BB_RE =
  /\[WAVE_LEASE:[^\]]*\]|\bAutonomous\s+Fix\s+Wave\b|\bFix\s+Wave\s+[`']?wave-|^You are a surgical senior software engineer fixing verified audit findings|^Perform an independent,\s*adversarial READ-ONLY review of Fix Wave/i;

function sanitizeBlackboardText(raw, maxLen = 0) {
  if (typeof raw !== 'string') return '';
  if (INTERNAL_AUTONOMOUS_BB_RE.test(raw.trim())) return '';
  const cleaned = redactSecretsInText(raw).replace(/[\r\n]+/g, ' ').trim();
  if (!cleaned || INTERNAL_AUTONOMOUS_BB_RE.test(cleaned)) return '';
  return maxLen > 0 ? cleaned.slice(0, maxLen) : cleaned;
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_INLINE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_UNCLOSED_BODY_RE = /^['"`]?(?:[A-Za-z0-9+/]{16,}={0,2}|Proc-Type:[^\r\n]*|DEK-Info:[^\r\n]*)['"`]?,?$/;

function redactPemLines(rawLines) {
  let lastEndIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (PEM_END_RE.test(rawLines[i])) {
      lastEndIdx = i;
      break;
    }
  }
  let inClosedPem = false;
  let inUnclosedPem = false;
  return rawLines.map((line, idx) => {
    let prefix = '';
    let rest = line;
    if (inClosedPem) {
      const endMatch = PEM_END_RE.exec(rest);
      if (!endMatch) {
        return '[REDACTED_SECRET]';
      }
      inClosedPem = false;
      prefix = '[REDACTED_SECRET]';
      rest = rest.slice(endMatch.index + endMatch[0].length);
    } else if (inUnclosedPem) {
      const trimmed = rest.trim();
      if (!trimmed) {
        return rest;
      }
      if (PEM_UNCLOSED_BODY_RE.test(trimmed)) {
        return '[REDACTED_SECRET]';
      }
      inUnclosedPem = false;
    }
    if (!PEM_BEGIN_RE.test(rest)) {
      return prefix + rest;
    }
    const afterInline = rest.replace(PEM_INLINE_RE, '[REDACTED_SECRET]');
    const openMatch = PEM_BEGIN_RE.exec(afterInline);
    if (openMatch) {
      if (idx < lastEndIdx) {
        inClosedPem = true;
      } else {
        inUnclosedPem = true;
      }
      return `${prefix}${afterInline.slice(0, openMatch.index)}[REDACTED_SECRET]`;
    }
    return prefix + afterInline;
  });
}

function canonicalizeTrackedRelPath(rawPath, root) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const abs = isAbsolute(s) ? resolve(s) : resolve(root, s);
  return relative(resolve(root), abs).replace(/\\/g, '/');
}

function sameTrackedPath(a, b) {
  const na = String(a || '').replace(/\\/g, '/');
  const nb = String(b || '').replace(/\\/g, '/');
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Sanitizes scope key to avoid prototype pollution and path traversal.
 * @param {string} key
 * @param {string} [fallback='default']
 * @returns {string}
 */
function sanitizeKey(key, fallback = 'default') {
  if (!key || typeof key !== 'string') return fallback;
  const trimmed = key.trim();
  const replaced = trimmed.replace(/[^a-zA-Z0-9_\-]/g, '_');
  const needsHash = replaced !== trimmed || replaced.length > 80;
  const clean = needsHash
    ? `${replaced.slice(0, 71)}_${createHash('sha1').update(trimmed).digest('hex').slice(0, 8)}`
    : replaced;
  if (!clean || UNSAFE_KEYS.has(clean.toLowerCase())) return fallback;
  return clean;
}

/**
 * Extracts a targeted fault frame (±5 lines around error location) from stack traces or syntax errors.
 * @param {string} errorText
 * @param {string} [workspaceRoot='']
 * @returns {string} Formatted fault frame or empty string
 */
export function extractFaultFrame(errorText = '', workspaceRoot = '') {
  if (!errorText || typeof errorText !== 'string') return '';
  const root = workspaceRoot || process.cwd();
  const absRoot = resolve(root);
  let realRoot = '';
  try {
    realRoot = realpathSync(absRoot);
  } catch {
    return '';
  }
  const isInsideLexical = (baseDir, targetPath) => {
    const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
    const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    const rel = relative(normBase, normTarget);
    return Boolean(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
  };

  const pyPattern = /File\s+"([^"]+)",\s+line\s+(\d+)/i;
  const faultMatchers = [
    /\(((?:file:\/\/[^()\r\n]+?)|(?:[a-zA-Z]:[\\/][^()\r\n]+?)|(?:[^()\r\n]*?\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|json))):(\d+)(?::\d+)?\)/iu,
    /(file:\/\/[^\r\n()]+?):(\d+)(?::\d+)?(?=$|[\s)])/i,
    /(?:^|[\s(])([a-zA-Z]:[\\/][^\r\n:*?"<>|()]+?\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|json)):(\d+)(?::\d+)?/iu,
    /(?:^|[\s(])(\/[^\r\n:*?"<>|()]+?\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|json)):(\d+)(?::\d+)?/iu,
    /(?:^|[\s(])([a-zA-Z]:[\\/][^\s():]+):(\d+)(?::\d+)?/i,
    /(?:^|[\s(])(\.?[\\/]?[\p{L}\p{N}_.\-\/\\]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|json)):(\d+)(?::\d+)?/iu,
  ];

  const lines = errorText.split(/\r?\n/);
  for (const line of lines) {
    let rawPath = '';
    let lineStr = '';

    const pyMatch = pyPattern.exec(line);
    if (pyMatch) {
      rawPath = pyMatch[1];
      lineStr = pyMatch[2];
    } else {
      for (const rx of faultMatchers) {
        const m = rx.exec(line);
        if (m) {
          rawPath = m[1];
          lineStr = m[2];
          break;
        }
      }
    }

    if (!rawPath || !lineStr) continue;

    let cleanPath = rawPath.trim().replace(/^["']|["']$/g, '');
    if (!cleanPath || detectRemoteUncHost(rawPath) || detectRemoteUncHost(cleanPath) || /^file:\/\/\/\//i.test(cleanPath)) {
      continue;
    }
    if (/^file:\/\//i.test(cleanPath)) {
      try {
        cleanPath = fileURLToPath(cleanPath);
      } catch {
        cleanPath = cleanPath.replace(/^file:\/\/(?:localhost)?\/?/i, '');
      }
      if (detectRemoteUncHost(cleanPath)) continue;
    }
    if (/^\/[a-zA-Z]:/.test(cleanPath)) {
      cleanPath = cleanPath.slice(1);
    }

    if (
      cleanPath.includes('node:internal') ||
      cleanPath.includes('node_modules') ||
      cleanPath.includes('<anonymous>') ||
      cleanPath.includes('(eval')
    ) {
      continue;
    }

    const resolvedPath = isAbsolute(cleanPath) ? resolve(cleanPath) : resolve(absRoot, cleanPath);
    if (detectRemoteUncHost(resolvedPath)) continue;
    if (!isInsideLexical(absRoot, resolvedPath) && !isInsideLexical(realRoot, resolvedPath)) {
      continue;
    }
    const secCheck = checkFileSecurity({
      filePath: resolvedPath,
      workspaceRoot: absRoot,
      toolName: 'read_file',
      enforceWorkspaceBoundary: true,
    });
    if (!secCheck || secCheck.allow === false) continue;
    if (!existsSync(resolvedPath)) continue;

    try {
      const realFile = realpathSync(resolvedPath);
      const relFromRealRoot = relative(realRoot, realFile);
      if (
        !relFromRealRoot ||
        relFromRealRoot === '..' ||
        relFromRealRoot.startsWith('../') ||
        relFromRealRoot.startsWith('..\\') ||
        isAbsolute(relFromRealRoot)
      ) {
        continue;
      }

      if (
        SECRET_FAULT_FILENAME_RE.test(basename(resolvedPath)) ||
        SECRET_FAULT_FILENAME_RE.test(basename(realFile)) ||
        SECRET_FAULT_FILENAME_RE.test(resolvedPath) ||
        SECRET_FAULT_FILENAME_RE.test(realFile)
      ) {
        continue;
      }

      const st = statSync(realFile);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;

      const lineNum = parseInt(lineStr, 10);
      if (isNaN(lineNum) || lineNum < 1) continue;

      const content = readFileSync(realFile, 'utf8');
      const rawFileLines = content.split(/\r?\n/);
      if (rawFileLines.length === 0) continue;
      const fileLines = redactPemLines(rawFileLines);

      const actualLine = Math.min(lineNum, fileLines.length);
      const start = Math.max(1, actualLine - 5);
      const end = Math.min(fileLines.length, actualLine + 5);

      const windowLines = fileLines.slice(start - 1, end);

      const framedLines = [];
      for (let l = start; l <= end; l++) {
        const marker = l === lineNum ? '>' : ' ';
        const lineText = redactSecretsInText(windowLines[l - start] || '').slice(0, 140);
        framedLines.push(`${marker}L${l}: ${lineText}`);
      }

      const relPath = relFromRealRoot.replace(/\\/g, '/');

      const rawHeader = redactSecretsInText(`🔬 [Fault Frame: ${relPath}:L${start}-L${end}]`);
      const rawBody = redactSecretsInText(framedLines.join('\n'));
      const fenceOpen = '\n```\n';
      const fenceClose = '\n```';
      const fenceOverhead = fenceOpen.length + fenceClose.length;
      const maxHeaderChars = MAX_FAULT_FRAME_CHARS - fenceOverhead - 16;
      const header = rawHeader.length > maxHeaderChars
        ? `${rawHeader.slice(0, Math.max(0, maxHeaderChars - 3))}...`
        : rawHeader;
      const maxBodyChars = Math.max(0, MAX_FAULT_FRAME_CHARS - header.length - fenceOverhead);
      const body = rawBody.length > maxBodyChars
        ? (maxBodyChars >= 3 ? `${rawBody.slice(0, maxBodyChars - 3)}...` : rawBody.slice(0, maxBodyChars))
        : rawBody;
      return `${header}${fenceOpen}${body}${fenceClose}`;
    } catch {
      // Continue to next trace line
    }
  }

  return '';
}

/**
 * Extracts up to 4 exported function/const names or signatures from JS/TS/MJS files.
 * @param {string} fullPath
 * @returns {string[]}
 */
function extractExportedContracts(fullPath) {
  try {
    const st = statSync(fullPath);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return [];
    const content = readFileSync(fullPath, 'utf8');
    const contracts = [];

    // Match: export [async] function name, export const/let/var/class name
    const declRegex = /export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|class|let|var)\s+([a-zA-Z0-9_$]+)/g;
    let m;
    while ((m = declRegex.exec(content)) !== null) {
      const name = m[1];
      if (name && !contracts.includes(name) && !UNSAFE_KEYS.has(name.toLowerCase())) {
        contracts.push(name);
        if (contracts.length >= 4) return contracts;
      }
    }

    // Match: export { a, b as c }
    const namedExportRegex = /export\s*\{([^}]+)\}/g;
    while ((m = namedExportRegex.exec(content)) !== null) {
      const parts = m[1].split(',').map((p) => p.trim().split(/\s+as\s+/).pop().trim());
      for (const p of parts) {
        const clean = p.replace(/[^a-zA-Z0-9_$]/g, '');
        if (clean && !contracts.includes(clean) && !UNSAFE_KEYS.has(clean.toLowerCase())) {
          contracts.push(clean);
          if (contracts.length >= 4) return contracts;
        }
      }
    }

    return contracts.slice(0, 4);
  } catch {
    return [];
  }
}

/**
 * Records a task execution step into the active scratchpad.
 * @param {object} [options]
 * @param {string} [options.workspaceRoot='']
 * @param {string} [options.conversationId='default']
 * @param {string} [options.filePath='']
 * @param {Array<string|{file: string}>} [options.dependents=[]]
 * @param {boolean} [options.verifyOk=true]
 * @param {string} [options.brokenContractAlert='']
 * @param {string} [options.errorText='']
 */
export function recordTaskStep({
  workspaceRoot = '',
  conversationId = '',
  filePath = '',
  dependents = [],
  brokenDependents = [],
  verifyOk = true,
  brokenContractAlert = '',
  errorText = '',
} = {}) {
  const root = workspaceRoot || process.cwd();
  ensureCacheDir();

  return updateJsonAtomicSync(getTrackerFile(), createInitialState, (rawState) => {
    const state = normalizeTrackerState(rawState);
    const now = Date.now();
    state.tasks = pruneTrackerTasks(state.tasks, now);

    const scopeKey = resolveTaskKeyInState(state.tasks, conversationId, workspaceRoot);
    const rawExistingTask = Object.hasOwn(state.tasks, scopeKey) ? state.tasks[scopeKey] : null;
    const existingTask =
      rawExistingTask &&
      workspaceRoot &&
      rawExistingTask.workspaceRoot &&
      !sameWorkspaceRoot(workspaceRoot, rawExistingTask.workspaceRoot)
        ? null
        : normalizeTaskRecord(rawExistingTask);
    const task = existingTask || {
      edited: {},
      pendingDependents: [],
      brokenDependentsByProvider: {},
      brokenAlertsByProvider: {},
      brokenContractAlert: '',
      faultFrame: '',
      faultFrameFile: '',
      faultFrameSourceFile: '',
      dirty: false,
      ts: now,
      workspaceRoot: workspaceRoot || '',
      goal: '',
      inspectedFiles: [],
      activeContracts: [],
      invariants: [],
      hadBarrier: false,
      barrierActive: false,
      failedFiles: [],
      lastBarrierSummary: '',
      crysSignaled: false,
    };

    const hasErrorText = typeof errorText === 'string' ? errorText.trim().length > 0 : Boolean(errorText);
    const redactedAlert = redactSecretsInText(typeof brokenContractAlert === 'string' ? brokenContractAlert : '').trim();
    let currentRelFile = '';
    if (filePath) {
      const normSlash = String(filePath).replace(/\\/g, '/').toLowerCase();
      if (
        normSlash.includes('/.cache/') ||
        normSlash.includes('/.system_generated/') ||
        /\/\.gemini\/antigravity(?:-ide|-cli)?\/brain\//i.test(normSlash)
      ) {
        return state;
      }
      const relFile = canonicalizeTrackedRelPath(filePath, root);
      currentRelFile = relFile;

      for (const prevKey of Object.keys(task.edited)) {
        if (prevKey !== relFile && sameTrackedPath(prevKey, relFile)) {
          delete task.edited[prevKey];
        }
      }
      task.edited[relFile] = {
        verifyOk: Boolean(verifyOk) && !hasErrorText,
        ts: now,
      };

      const ownedKey = Object.keys(task.brokenDependentsByProvider).find((k) => sameTrackedPath(k, relFile)) || relFile;
      const prevOwnedByRel = Array.isArray(task.brokenDependentsByProvider[ownedKey])
        ? task.brokenDependentsByProvider[ownedKey]
        : [];
      if (ownedKey !== relFile) {
        delete task.brokenDependentsByProvider[ownedKey];
      }
      for (const prevAlertKey of Object.keys(task.brokenAlertsByProvider)) {
        if (prevAlertKey !== relFile && sameTrackedPath(prevAlertKey, relFile)) {
          delete task.brokenAlertsByProvider[prevAlertKey];
        }
      }
      for (const [provKey, depArr] of Object.entries(task.brokenDependentsByProvider)) {
        if (!Array.isArray(depArr)) {
          delete task.brokenDependentsByProvider[provKey];
          delete task.brokenAlertsByProvider[provKey];
          continue;
        }
        const filtered = depArr.filter((d) => !sameTrackedPath(d, relFile));
        if (filtered.length > 0) {
          task.brokenDependentsByProvider[provKey] = filtered;
        } else {
          delete task.brokenDependentsByProvider[provKey];
          delete task.brokenAlertsByProvider[provKey];
        }
      }

      // Only add dependents that actually have broken import contracts to pendingDependents
      const depsToQueue = Array.isArray(brokenDependents) && brokenDependents.length > 0 ? brokenDependents : [];
      const nextOwned = [];
      for (const dep of depsToQueue) {
        const rawDep = typeof dep === 'string' ? dep : dep?.dependentFile || dep?.file;
        if (!rawDep || typeof rawDep !== 'string') continue;
        const depRel = canonicalizeTrackedRelPath(rawDep, root);
        if (!sameTrackedPath(depRel, relFile) && !nextOwned.some((x) => sameTrackedPath(x, depRel))) {
          nextOwned.push(depRel);
        }
      }
      if (nextOwned.length > 0) {
        task.brokenDependentsByProvider[relFile] = nextOwned;
      } else {
        delete task.brokenDependentsByProvider[relFile];
      }
      if (redactedAlert) {
        task.brokenAlertsByProvider[relFile] = redactedAlert;
      } else {
        delete task.brokenAlertsByProvider[relFile];
      }

      const rebuiltPending = (task.pendingDependents || []).filter(
        (d) => !sameTrackedPath(d, relFile) && !prevOwnedByRel.some((p) => sameTrackedPath(p, d))
      );
      for (const depArr of Object.values(task.brokenDependentsByProvider)) {
        for (const depRel of depArr) {
          if (!sameTrackedPath(depRel, relFile) && !rebuiltPending.some((x) => sameTrackedPath(x, depRel))) {
            rebuiltPending.push(depRel);
          }
        }
      }
      task.pendingDependents = rebuiltPending.slice(0, 8);

      const fullPath = isAbsolute(filePath) ? filePath : resolve(root, filePath);
      if (/\.(?:mjs|cjs|js|ts|tsx)$/i.test(fullPath) && existsSync(fullPath)) {
        const extracted = extractExportedContracts(fullPath);
        for (const c of extracted) {
          if (!task.activeContracts.includes(c)) {
            task.activeContracts.push(c);
          }
        }
        if (task.activeContracts.length > 10) {
          task.activeContracts = task.activeContracts.slice(-10);
        }
      }
    }

    if (filePath) {
      const activeProviderAlerts = [];
      for (const alertText of Object.values(task.brokenAlertsByProvider)) {
        if (alertText && !activeProviderAlerts.includes(alertText)) {
          activeProviderAlerts.push(alertText);
        }
      }
      if (activeProviderAlerts.length > 0) {
        task.brokenContractAlert = activeProviderAlerts.join('\n');
      } else if (redactedAlert) {
        task.brokenContractAlert = redactedAlert;
      } else if (task.pendingDependents.length === 0) {
        task.brokenContractAlert = '';
      }
    } else if (redactedAlert) {
      task.brokenContractAlert = redactedAlert;
    }

    const hasBrokenDeps = Array.isArray(brokenDependents) && brokenDependents.length > 0;
    if (hasErrorText || !verifyOk || hasBrokenDeps) {
      task.hadBarrier = true;
      task.barrierActive = true;
      task.crysSignaled = false;
      if (currentRelFile) {
        const prevFailIdx = task.failedFiles.findIndex((f) => sameTrackedPath(f, currentRelFile));
        if (prevFailIdx === -1) {
          task.failedFiles.push(currentRelFile);
        } else {
          task.failedFiles[prevFailIdx] = currentRelFile;
        }
      }
      const rawErrLine = redactSecretsInText(String(errorText || brokenContractAlert || 'Verification barrier'))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 3);
      if (rawErrLine) {
        task.lastBarrierSummary = rawErrLine.slice(0, 90);
      }
    } else if (
      verifyOk === true &&
      !hasErrorText &&
      !hasBrokenDeps &&
      !task.brokenContractAlert &&
      task.pendingDependents.length === 0
    ) {
      task.barrierActive = false;
    }

    if (hasErrorText || !verifyOk) {
      const nextFrame = hasErrorText ? redactSecretsInText(extractFaultFrame(errorText, workspaceRoot) || '') : '';
      if (nextFrame) {
        task.faultFrame = nextFrame;
        task.faultFrameFile = extractFaultFrameRelPath(nextFrame, root) || currentRelFile;
        task.faultFrameSourceFile = currentRelFile;
      }
    } else if (task.faultFrame) {
      const trackedFrameFile = task.faultFrameFile || extractFaultFrameRelPath(task.faultFrame, root);
      const trackedSourceFile = task.faultFrameSourceFile || '';
      const clearByFileMatch = Boolean(
        currentRelFile && (
          (trackedFrameFile && sameTrackedPath(currentRelFile, trackedFrameFile)) ||
          (trackedSourceFile && sameTrackedPath(currentRelFile, trackedSourceFile))
        )
      );
      const clearByFilelessClean = Boolean(
        !currentRelFile && (
          !trackedFrameFile ||
          Object.entries(task.edited).every(([k, st]) => !sameTrackedPath(k, trackedFrameFile) || Boolean(st?.verifyOk))
        )
      );
      if (clearByFileMatch || clearByFilelessClean) {
        task.faultFrame = '';
        task.faultFrameFile = '';
        task.faultFrameSourceFile = '';
      }
    }

    task.dirty = true;
    task.ts = now;
    if (!task.workspaceRoot && workspaceRoot) {
      task.workspaceRoot = workspaceRoot;
    }
    state.tasks[scopeKey] = task;

    return state;
  });
}

/**
 * Consumes pending execution progress, broken contract alert, and one-shot fault frame.
 * @param {object} [options]
 * @param {string} [options.workspaceRoot='']
 * @param {string} [options.conversationId='default']
 * @returns {string} Formatted hint string or empty string
 */
export function consumeTaskExecutionHint({ workspaceRoot = '', conversationId = '' } = {}) {
  const trackerFile = getTrackerFile();
  if (!existsSync(trackerFile)) return '';

  // Read-only fast-path: skip lock acquisition & rewrite when no dirty task needs consumption
  const preState = normalizeTrackerState(safeReadJsonSync(trackerFile, createInitialState, { selfHeal: false }));
  const preNow = Date.now();
  const preKey = resolveTaskKeyInState(preState.tasks, conversationId, workspaceRoot);
  const preTask = Object.hasOwn(preState.tasks, preKey) ? normalizeTaskRecord(preState.tasks[preKey]) : null;
  if (!preTask || !preTask.dirty || preNow - preTask.ts > TTL_MS) {
    return '';
  }
  if (workspaceRoot && preTask.workspaceRoot && !sameWorkspaceRoot(workspaceRoot, preTask.workspaceRoot)) {
    return '';
  }

  let hint = '';

  updateJsonAtomicSync(trackerFile, createInitialState, (rawState) => {
    const state = normalizeTrackerState(rawState);
    const now = Date.now();
    state.tasks = pruneTrackerTasks(state.tasks, now);

    const scopeKey = resolveTaskKeyInState(state.tasks, conversationId, workspaceRoot);
    const rawTask = Object.hasOwn(state.tasks, scopeKey) ? state.tasks[scopeKey] : null;
    const task = normalizeTaskRecord(rawTask);
    if (!task || !task.dirty) return state;

    if (workspaceRoot && task.workspaceRoot && !sameWorkspaceRoot(workspaceRoot, task.workspaceRoot)) {
      return state;
    }

    const lines = [];

    const editedEntries = Object.entries(task.edited);
    if (editedEntries.length > 0) {
      const verifiedList = editedEntries
        .slice(-5)
        .map(([f, st]) => `${f}(${st?.verifyOk ? '✓' : '✗'})`)
        .join(', ');
      const pendingStr = task.pendingDependents.length > 0
        ? ` | Broken dependents to fix: ${task.pendingDependents.slice(0, 4).join(', ')}`
        : ' | Contracts intact ✓';
      lines.push(`📋 [Task Progress] Edited: ${verifiedList}${pendingStr}`);
    }

    if (task.brokenContractAlert) {
      lines.push(task.brokenContractAlert);
    }

    if (task.faultFrame) {
      lines.push(task.faultFrame);
      task.faultFrame = ''; // Cleared after single consumption
      task.faultFrameFile = '';
      task.faultFrameSourceFile = '';
    }

    task.dirty = false; // Emit once per edit/error event, do not spam on read_file steps
    state.tasks[scopeKey] = task;

    if (lines.length > 0) {
      hint = lines.join('\n');
    }

    return state;
  }, { spaces: 0, maxWaitMs: CONSUMPTION_LOCK_WAIT_MS });

  return hint;
}

/**
 * Updates shared task blackboard for cross-agent or subagent orchestration.
 * @param {object} [options]
 * @param {string} [options.workspaceRoot='']
 * @param {string} [options.conversationId='default']
 * @param {string} [options.goal='']
 * @param {string[]} [options.inspectedFiles=[]]
 * @param {string[]} [options.activeContracts=[]]
 * @param {string[]} [options.invariants=[]]
 * @returns {object} Updated task state
 */
export function updateTaskBlackboard({
  workspaceRoot = '',
  conversationId = '',
  goal = '',
  inspectedFiles = [],
  activeContracts = [],
  invariants = [],
} = {}) {
  ensureCacheDir();

  let updatedTask = null;
  updateJsonAtomicSync(getTrackerFile(), createInitialState, (rawState) => {
    const state = normalizeTrackerState(rawState);
    const now = Date.now();
    state.tasks = pruneTrackerTasks(state.tasks, now);

    const scopeKey = resolveTaskKeyInState(state.tasks, conversationId, workspaceRoot);
    const rawExistingTask = Object.hasOwn(state.tasks, scopeKey) ? state.tasks[scopeKey] : null;
    const existingTask =
      rawExistingTask &&
      workspaceRoot &&
      rawExistingTask.workspaceRoot &&
      !sameWorkspaceRoot(workspaceRoot, rawExistingTask.workspaceRoot)
        ? null
        : normalizeTaskRecord(rawExistingTask);
    const task = existingTask || {
      edited: {},
      pendingDependents: [],
      brokenDependentsByProvider: {},
      brokenAlertsByProvider: {},
      brokenContractAlert: '',
      faultFrame: '',
      faultFrameFile: '',
      faultFrameSourceFile: '',
      dirty: false,
      ts: now,
      workspaceRoot: workspaceRoot || '',
      goal: '',
      inspectedFiles: [],
      activeContracts: [],
      invariants: [],
      hadBarrier: false,
      barrierActive: false,
      failedFiles: [],
      lastBarrierSummary: '',
      crysSignaled: false,
    };

    if (goal && typeof goal === 'string') {
      const cleanGoal = sanitizeBlackboardText(goal, 200);
      if (cleanGoal) {
        task.goal = cleanGoal;
      }
    }

    if (Array.isArray(inspectedFiles) && inspectedFiles.length > 0) {
      for (const f of inspectedFiles) {
        const cleanF = typeof f === 'string' ? f.replace(/[\r\n]+/g, ' ').trim().replace(/\\/g, '/') : '';
        if (cleanF && !task.inspectedFiles.includes(cleanF)) {
          task.inspectedFiles.push(cleanF);
        }
      }
      if (task.inspectedFiles.length > 15) {
        task.inspectedFiles = task.inspectedFiles.slice(-15);
      }
    }

    if (Array.isArray(activeContracts) && activeContracts.length > 0) {
      for (const c of activeContracts) {
        const cleanC = sanitizeBlackboardText(c);
        if (cleanC && !task.activeContracts.includes(cleanC)) {
          task.activeContracts.push(cleanC);
        }
      }
      if (task.activeContracts.length > 10) {
        task.activeContracts = task.activeContracts.slice(-10);
      }
    }

    if (Array.isArray(invariants) && invariants.length > 0) {
      for (const inv of invariants) {
        const cleanInv = sanitizeBlackboardText(inv);
        if (cleanInv && !task.invariants.includes(cleanInv)) {
          task.invariants.push(cleanInv);
        }
      }
      if (task.invariants.length > 8) {
        task.invariants = task.invariants.slice(-8);
      }
    }

    task.ts = now;
    if (!task.workspaceRoot && workspaceRoot) {
      task.workspaceRoot = workspaceRoot;
    }
    state.tasks[scopeKey] = task;
    updatedTask = task;
    return state;
  }, { spaces: 0 });

  return updatedTask;
}

/**
 * Formats compact shared task blackboard for subagent context injection.
 * @param {object} [options]
 * @param {string} [options.workspaceRoot='']
 * @param {string} [options.conversationId='default']
 * @returns {string} Compact blackboard markdown string (<=450 chars) or empty string
 */
const MAX_CROSS_CHAT_BLACKBOARD_TTL_MS = 30 * 60 * 1000;

export function formatBlackboardForSubagent(opts = {}) {
  const {
    workspaceRoot = '',
    conversationId = '',
    role = 'standalone',
    allowCrossChatFallback,
    maxAgeMs,
  } = opts && typeof opts === 'object' ? opts : {};
  const trackerFile = getTrackerFile();
  if (!existsSync(trackerFile)) return '';
  const state = normalizeTrackerState(safeReadJsonSync(trackerFile, createInitialState, { selfHeal: false }));
  if (!state.tasks) return '';

  const now = Date.now();
  const isSubagentOrSwarm = role === 'subagent' || role === 'swarm_worker';
  const canCrossChat = typeof allowCrossChatFallback === 'boolean' ? allowCrossChatFallback : isSubagentOrSwarm;
  const effectiveTtlMs = Math.min(
    MAX_CROSS_CHAT_BLACKBOARD_TTL_MS,
    Math.max(1000, Number(maxAgeMs) || TTL_MS)
  );
  const rawCid = typeof conversationId === 'string' ? conversationId.trim() : '';
  const hasExplicitConvo = Boolean(rawCid && rawCid !== 'default');

  let task = null;
  if (hasExplicitConvo || canCrossChat) {
    const scopeKey = resolveTaskKeyInState(state.tasks, conversationId, workspaceRoot);
    const direct = Object.hasOwn(state.tasks, scopeKey) ? normalizeTaskRecord(state.tasks[scopeKey]) : null;
    if (
      direct &&
      now - direct.ts <= effectiveTtlMs &&
      (!workspaceRoot || !direct.workspaceRoot || sameWorkspaceRoot(workspaceRoot, direct.workspaceRoot))
    ) {
      task = direct;
    }
  }
  // Cross-chat workspace fallback is permitted ONLY for subagent / swarm_worker (never fresh standalone chats)
  if (!task && canCrossChat && workspaceRoot) {
    let latestTs = 0;
    for (const rawCandidate of Object.values(state.tasks)) {
      const candidate = normalizeTaskRecord(rawCandidate);
      if (!candidate || now - candidate.ts > effectiveTtlMs) continue;
      if (candidate.workspaceRoot && sameWorkspaceRoot(candidate.workspaceRoot, workspaceRoot)) {
        if (candidate.ts > latestTs) {
          latestTs = candidate.ts;
          task = candidate;
        }
      }
    }
  }
  if (!task) return '';

  const editedEntries = Object.entries(task.edited);
  const safeGoal = sanitizeBlackboardText(task.goal || '', 200);
  const safeContracts = task.activeContracts.map((c) => sanitizeBlackboardText(c)).filter(Boolean);
  const safeInvariants = task.invariants.map((inv) => sanitizeBlackboardText(inv)).filter(Boolean);
  const hasGoal = Boolean(safeGoal);
  const hasEdited = editedEntries.length > 0;
  const hasContracts = safeContracts.length > 0;

  if (!hasGoal && !hasEdited && !hasContracts) {
    return '';
  }

  const lines = ['📋 [Shared Task Blackboard]'];

  if (hasGoal) {
    lines.push(`- Goal: ${safeGoal}`);
  }

  if (hasEdited) {
    const verified = editedEntries
      .slice(-4)
      .map(([f, st]) => `${f}(${st?.verifyOk ? '✓' : '✗'})`)
      .join(', ');
    lines.push(`- Edited: ${verified}`);
  }

  if (hasContracts) {
    lines.push(`- Contracts: ${safeContracts.slice(0, 6).join(', ')}`);
  }

  if (safeInvariants.length > 0) {
    lines.push(`- Invariants: ${safeInvariants.slice(0, 3).join('; ')}`);
  }

  let text = redactSecretsInText(lines.join('\n'));
  if (text.length > 450) {
    text = text.slice(0, 447) + '...';
  }
  return text;
}

/**
 * Retrieves crystallization telemetry for the active task (whether a barrier was overcome and how many files are verified).
 * @param {object} [options]
 * @param {string} [options.workspaceRoot='']
 * @param {string} [options.conversationId='default']
 * @param {boolean} [options.consume=false] If true, marks barrier crystallization signal as consumed so it emits once per overcome barrier.
 * @returns {{ overcameBarrier: boolean, verifiedFilesCount: number, recoveredFilesCount: number, editedFiles: string[], lastBarrierSummary: string }}
 */
function evaluateTaskCrystallization(rawTask, now, workspaceRoot = '') {
  const task = normalizeTaskRecord(rawTask);
  if (!task || now - task.ts > TTL_MS) return null;
  if (workspaceRoot && task.workspaceRoot && !sameWorkspaceRoot(workspaceRoot, task.workspaceRoot)) {
    return null;
  }

  const editedEntries = Object.entries(task.edited);
  const verifiedFiles = editedEntries.filter(([, st]) => Boolean(st?.verifyOk)).map(([f]) => f);
  const allVerified =
    editedEntries.length > 0 &&
    verifiedFiles.length === editedEntries.length &&
    !task.barrierActive &&
    task.pendingDependents.length === 0 &&
    !task.brokenContractAlert;

  const recoveredFilesCount = task.failedFiles.filter((f) =>
    editedEntries.some(([k, st]) => Boolean(st?.verifyOk) && sameTrackedPath(f, k))
  ).length;

  const overcame = Boolean(
    task.hadBarrier &&
      !task.crysSignaled &&
      allVerified &&
      (verifiedFiles.length >= 2 || recoveredFilesCount >= 1)
  );

  return {
    overcameBarrier: overcame,
    verifiedFilesCount: verifiedFiles.length,
    recoveredFilesCount,
    editedFiles: verifiedFiles,
    lastBarrierSummary: task.lastBarrierSummary || '',
  };
}

export function getTaskCrystallizationSignals({
  workspaceRoot = '',
  conversationId = '',
  consume = false,
} = {}) {
  const empty = {
    overcameBarrier: false,
    verifiedFilesCount: 0,
    recoveredFilesCount: 0,
    editedFiles: [],
    lastBarrierSummary: '',
  };
  const trackerFile = getTrackerFile();
  if (!existsSync(trackerFile)) return empty;

  const preState = normalizeTrackerState(safeReadJsonSync(trackerFile, createInitialState, { selfHeal: false }));
  const preNow = Date.now();
  const preKey = resolveTaskKeyInState(preState.tasks, conversationId, workspaceRoot);
  const preTask = Object.hasOwn(preState.tasks, preKey) ? preState.tasks[preKey] : null;
  const preResult = evaluateTaskCrystallization(preTask, preNow, workspaceRoot) || empty;

  if (!consume || !preResult.overcameBarrier) {
    return preResult;
  }

  let result = empty;

  updateJsonAtomicSync(trackerFile, createInitialState, (rawState) => {
    const state = normalizeTrackerState(rawState);
    const now = Date.now();
    const scopeKey = resolveTaskKeyInState(state.tasks, conversationId, workspaceRoot);
    const rawTask = Object.hasOwn(state.tasks, scopeKey) ? state.tasks[scopeKey] : null;
    const evaluated = evaluateTaskCrystallization(rawTask, now, workspaceRoot);
    if (!evaluated) {
      result = empty;
      return state;
    }

    result = evaluated;

    if (evaluated.overcameBarrier) {
      const task = normalizeTaskRecord(rawTask);
      task.crysSignaled = true;
      state.tasks[scopeKey] = task;
    }

    return state;
  }, { spaces: 0, maxWaitMs: CONSUMPTION_LOCK_WAIT_MS });

  return result;
}

/**
 * Returns edited file paths recorded for a conversation (active non-expired task only).
 * @param {{ conversationId?: string, workspaceRoot?: string }} [options={}]
 * @returns {string[]}
 */
export function getEditedFilesForConversation(rawOpts = {}) {
  const { conversationId = '', workspaceRoot = '' } =
    rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const trackerFile = getTrackerFile();
  if (!existsSync(trackerFile)) return [];
  const state = normalizeTrackerState(safeReadJsonSync(trackerFile, createInitialState, { selfHeal: false }));
  const scopeKey = resolveTaskKeyInState(state.tasks, conversationId, workspaceRoot);
  const rawTask = state.tasks && Object.hasOwn(state.tasks, scopeKey) ? state.tasks[scopeKey] : null;
  const task = normalizeTaskRecord(rawTask);
  if (!task) return [];
  if (Date.now() - task.ts > TTL_MS) return [];
  if (workspaceRoot && task.workspaceRoot && !sameWorkspaceRoot(workspaceRoot, task.workspaceRoot)) {
    return [];
  }
  return Object.keys(task.edited);
}

/**
 * Resets active task execution tracker storage.
 * @returns {boolean}
 */
export function resetExecutionTracker() {
  ensureCacheDir();
  updateJsonAtomicSync(getTrackerFile(), createInitialState, () => createInitialState(), { spaces: 0 });
  return true;
}
