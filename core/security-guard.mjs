/**
 * @file security-guard.mjs
 * @description Security guardrails, .agentignore/.rooignore protection,
 * and RTK (Rust Token Killer) unbounded noisy command interception.
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const _agentIgnoreCache = new Map(); // wsKey -> { sig, patterns, compiled }
const MAX_AGENT_IGNORE_CACHE = 64;

/**
 * Parses .agentignore and .rooignore files in workspace root with mtime memoization.
 * Returns an array of clean pattern strings.
 *
 * @param {string} workspaceRoot
 * @returns {string[]}
 */
export function parseAgentIgnore(workspaceRoot = '') {
  if (!workspaceRoot || typeof workspaceRoot !== 'string' || workspaceRoot.length > 4096) {
    return [];
  }

  let absWs = '';
  try {
    absWs = resolve(workspaceRoot);
    if (!existsSync(absWs) || !statSync(absWs).isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }

  const wsKey = process.platform === 'win32' ? absWs.toLowerCase() : absWs;
  const ignoreFiles = ['.agentignore', '.rooignore'];
  const sigParts = [];
  for (const file of ignoreFiles) {
    try {
      const fullPath = join(absWs, file);
      if (existsSync(fullPath)) {
        const st = statSync(fullPath);
        sigParts.push(`${file}:${st.mtimeMs}:${st.size}`);
      }
    } catch {}
  }
  const sig = sigParts.join('|');
  const cached = _agentIgnoreCache.get(wsKey);
  if (cached && cached.sig === sig) {
    _agentIgnoreCache.delete(wsKey);
    _agentIgnoreCache.set(wsKey, cached);
    return cached.patterns;
  }

function readIgnoreFileText(fullPath) {
  const buf = readFileSync(fullPath);
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  let oddZeros = 0;
  const sampleLen = Math.min(buf.length, 512);
  for (let i = 1; i < sampleLen; i += 2) {
    if (buf[i] === 0) oddZeros++;
  }
  if (sampleLen >= 4 && oddZeros / (sampleLen / 2) > 0.2) {
    return buf.toString('utf16le');
  }
  return buf.toString('utf8');
}

  const patterns = [];
  for (const file of ignoreFiles) {
    try {
      const fullPath = join(absWs, file);
      if (existsSync(fullPath)) {
        const content = readIgnoreFileText(fullPath);
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < Math.min(lines.length, 300); i++) {
          const trimmed = lines[i].replace(/^\uFEFF/, '').trim();
          if (trimmed && !trimmed.startsWith('#') && trimmed.length <= 256) {
            patterns.push(trimmed);
          }
        }
      }
    } catch {
      // safe fallback on IO errors
    }
  }

  if (_agentIgnoreCache.has(wsKey)) {
    _agentIgnoreCache.delete(wsKey);
  } else if (_agentIgnoreCache.size >= MAX_AGENT_IGNORE_CACHE) {
    const oldestKey = _agentIgnoreCache.keys().next().value;
    if (oldestKey !== undefined) {
      _agentIgnoreCache.delete(oldestKey);
    }
  }
  _agentIgnoreCache.set(wsKey, { sig, patterns });
  return patterns;
}

/**
 * Linear-time O(n * m) glob matcher (Thompson NFA) to prevent catastrophic regex backtracking.
 * Matches regex semantics: (?:^|/)<pat>/ (isDir) or (?:^|/)<pat>(?:/|$) (!isDir), case-insensitive.
 * @param {string} targetStr
 * @param {string} patStr
 * @param {boolean} isDir
 * @returns {boolean}
 */
function matchGlobPathLinear(targetStr, patStr, isDir) {
  const safePat = patStr.replace(/\*{3,}/g, '**').toLowerCase();
  const tokens = [];
  for (let i = 0; i < safePat.length; i++) {
    const ch = safePat[i];
    if (ch === '*' && safePat[i + 1] === '*') {
      if (safePat[i + 2] === '/') {
        tokens.push({ type: 'globstar_dir', ch: '' });
        i += 2;
      } else {
        tokens.push({ type: 'globstar', ch: '' });
        i += 1;
      }
    } else if (ch === '*') {
      tokens.push({ type: 'star', ch: '' });
    } else if (ch === '?') {
      tokens.push({ type: 'qmark', ch: '' });
    } else {
      tokens.push({ type: 'lit', ch });
    }
  }
  const m = tokens.length;
  let cur = new Uint8Array(m + 1);
  let next = new Uint8Array(m + 1);
  let curIn = new Uint8Array(m + 1);
  let nextIn = new Uint8Array(m + 1);
  const expandEpsilon = (arr) => {
    for (let j = 0; j < m; j++) {
      const t = tokens[j].type;
      if (arr[j] && (t === 'star' || t === 'globstar' || t === 'globstar_dir')) {
        arr[j + 1] = 1;
      }
    }
  };
  cur[0] = 1;
  expandEpsilon(cur);

  const strLower = String(targetStr || '').toLowerCase();
  for (let k = 0; k < strLower.length; k++) {
    const ch = strLower[k];
    if (cur[m] === 1 && ch === '/') {
      return true;
    }
    next.fill(0);
    nextIn.fill(0);
    if (ch === '/') {
      next[0] = 1;
    }
    for (let j = 0; j < m; j++) {
      const tok = tokens[j];
      if (tok.type === 'globstar_dir') {
        if (cur[j] || curIn[j]) {
          nextIn[j] = 1;
          if (ch === '/') {
            next[j + 1] = 1;
          }
        }
        continue;
      }
      if (!cur[j]) continue;
      if (tok.type === 'globstar') {
        next[j] = 1;
      } else if (tok.type === 'star') {
        if (ch !== '/') next[j] = 1;
      } else if (tok.type === 'qmark') {
        if (ch !== '/') next[j + 1] = 1;
      } else if (ch === tok.ch) {
        next[j + 1] = 1;
      }
    }
    expandEpsilon(next);
    const tmp = cur;
    cur = next;
    next = tmp;
    const tmpIn = curIn;
    curIn = nextIn;
    nextIn = tmpIn;
  }
  const allowTrailingGlobstarDir = isDir && (safePat === '**' || safePat.endsWith('/**'));
  return (!isDir || allowTrailingGlobstarDir) && cur[m] === 1;
}

/**
 * Checks whether a relative path or basename matches an ignore pattern.
 * @param {string} relPath
 * @param {string} base
 * @param {string} pattern
 * @returns {boolean}
 */
function matchesPattern(relPath, base, pattern) {
  if (!pattern || typeof pattern !== 'string') return false;

  let pat = pattern.trim().replace(/\\/g, '/');
  if (pat.startsWith('/')) pat = pat.slice(1);
  const isDir = pat.endsWith('/');
  if (isDir) pat = pat.slice(0, -1);

  if (!pat || pat.length > 256) return false;

  const isWin = process.platform === 'win32';
  const relCmp = isWin ? relPath.toLowerCase() : relPath;
  const baseCmp = isWin ? base.toLowerCase() : base;
  const patCmp = isWin ? pat.toLowerCase() : pat;

  if (isDir) {
    if (relCmp.startsWith(patCmp + '/') || relCmp.includes('/' + patCmp + '/')) return true;
  } else {
    if (relCmp === patCmp || baseCmp === patCmp) return true;
    if (relCmp.startsWith(patCmp + '/')) return true;
    if (relCmp.includes('/' + patCmp + '/') || relCmp.endsWith('/' + patCmp)) return true;
  }

  if (pat.includes('*') || pat.includes('?')) {
    if (isDir ? matchGlobPathLinear(relPath, pat, true) : (matchGlobPathLinear(relPath, pat, false) || matchGlobPathLinear(base, pat, false))) {
      return true;
    }
  }

  return false;
}

const SAFE_FILE_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template', '.env.test', 'example.env', 'sample.env', 'template.env']);
const CLOUD_CRED_RE = /(?:^|\/)(?:\.aws\/credentials|\.kube\/config|\.docker\/config\.json)$/;
const LOCAL_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function detectRemoteUncHost(rawPath = '') {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  let host = '';
  const uncPrefixMatch = /^[\\/]{2}[?.][\\/]UNC[\\/]([^\\/]+)(?:[\\/]|$)/i.exec(s);
  if (uncPrefixMatch) {
    host = uncPrefixMatch[1];
  } else if (/^[\\/]{2}[?.][\\/]/.test(s)) {
    return '';
  } else {
    const uncMatch = /^(?:\\\\|\/\\|\\\/)(?![\\/])([^\\/]+)(?:[\\/]|$)/.exec(s);
    if (uncMatch) {
      host = uncMatch[1];
    } else {
      const slashUncMatch = /^\/\/(?![\\/])([^\\/]+)[\\/].+/.exec(s);
      if (slashUncMatch && !/^file:/i.test(s)) {
        host = slashUncMatch[1];
      } else {
        const fileUriHostMatch = /^file:\/\/([^\\/]+)(?:[\\/]|$)/i.exec(s);
        if (fileUriHostMatch && !/^[A-Za-z]:$/.test(fileUriHostMatch[1])) {
          host = fileUriHostMatch[1];
        }
      }
    }
  }
  const cleanHost = String(host || '').trim().toLowerCase();
  if (!cleanHost || LOCAL_LOOPBACK_HOSTS.has(cleanHost)) return '';
  return host;
}

function normalizePathInspectionProps(rawPathInput = '') {
  const dePrefixedPath = String(rawPathInput || '')
    .replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '\\\\')
    .replace(/^[\\/]{2}[?.][\\/]/, '');
  const slashNormPath = dePrefixedPath.replace(/\\/g, '/').replace(/[. ]+$/, '');
  const rawBaseSeg = (() => {
    const parts = slashNormPath.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : slashNormPath;
  })().replace(/[. ]+$/, '');

  const isWinStyle = process.platform === 'win32' || /^[a-zA-Z]:[/\\]/.test(dePrefixedPath) || /^\\\\/.test(dePrefixedPath);
  const adsStrippedBase = isWinStyle
    ? rawBaseSeg.replace(/:.*$/, '').replace(/[. ]+$/, '')
    : rawBaseSeg.replace(/:+(?:\$DATA|Zone\.Identifier.*)$/i, '').replace(/[. ]+$/, '');
  const baseCandidates = adsStrippedBase && adsStrippedBase !== rawBaseSeg ? [rawBaseSeg, adsStrippedBase] : [rawBaseSeg];
  const base = adsStrippedBase || rawBaseSeg;
  const slashStrippedPath = (adsStrippedBase && adsStrippedBase !== rawBaseSeg)
    ? (() => {
        const lastSlash = slashNormPath.lastIndexOf('/');
        return lastSlash >= 0
          ? `${slashNormPath.slice(0, lastSlash + 1)}${adsStrippedBase}`
          : adsStrippedBase;
      })()
    : slashNormPath;

  return {
    dePrefixedPath,
    slashNormPath,
    slashStrippedPath,
    normFullLower: slashNormPath.toLowerCase(),
    normFullStrippedLower: slashStrippedPath.toLowerCase(),
    rawBaseSeg,
    adsStrippedBase,
    baseCandidates,
    base,
  };
}

function matchSecretFileProps(props) {
  for (const candBase of props.baseCandidates) {
    const lowerCand = candBase.toLowerCase();
    if (SAFE_FILE_TEMPLATES.has(lowerCand)) continue;
    const isEnv = /^(?:\.env(?:\..+)?|[A-Za-z0-9_.-]+\.env)$/i.test(candBase);
    const isKeyOrConfig = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts|\.npmrc|\.pypirc|\.netrc|\.git-credentials|kubeconfig|credentials\.json)$/i.test(candBase);
    const isCloudCredPath = CLOUD_CRED_RE.test(props.normFullLower) || CLOUD_CRED_RE.test(props.normFullStrippedLower);
    const isCertExt = /\.(?:pem|key|pfx|p12|kdbx|tfstate)$/i.test(candBase);
    if (isEnv || isKeyOrConfig || isCloudCredPath || isCertExt) {
      return candBase;
    }
  }
  return '';
}

function resolveRealTargetOrAncestor(absCandidate) {
  let cur = resolve(absCandidate);
  if (detectRemoteUncHost(cur)) return cur;
  const tail = [];
  let symlinkHops = 0;
  for (let i = 0; i < 64; i++) {
    if (detectRemoteUncHost(cur)) {
      return tail.length > 0 ? resolve(cur, ...tail.reverse()) : cur;
    }
    let st = null;
    try {
      st = lstatSync(cur);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        // Inspect raw symlink target before realpathSync to avoid SMB/NTLM syscalls on UNC links
        let preRawLink = '';
        try {
          preRawLink = readlinkSync(cur);
        } catch {}
        if (preRawLink) {
          const preTarget = isAbsolute(preRawLink) ? resolve(preRawLink) : resolve(dirname(cur), preRawLink);
          if (detectRemoteUncHost(preRawLink) || detectRemoteUncHost(preTarget)) {
            return tail.length > 0 ? resolve(preTarget, ...tail.reverse()) : preTarget;
          }
        }
        try {
          const realBase = realpathSync(cur);
          return tail.length > 0 ? resolve(realBase, ...tail.reverse()) : realBase;
        } catch {
          if (symlinkHops >= 16) {
            return resolve(absCandidate);
          }
          try {
            const rawLink = preRawLink || readlinkSync(cur);
            const linkTarget = isAbsolute(rawLink) ? resolve(rawLink) : resolve(dirname(cur), rawLink);
            if (detectRemoteUncHost(rawLink) || detectRemoteUncHost(linkTarget)) {
              return tail.length > 0 ? resolve(linkTarget, ...tail.reverse()) : linkTarget;
            }
            cur = tail.length > 0 ? resolve(linkTarget, ...tail.reverse()) : linkTarget;
            tail.length = 0;
            symlinkHops += 1;
            continue;
          } catch {
            return resolve(absCandidate);
          }
        }
      }
      try {
        const realBase = realpathSync(cur);
        return tail.length > 0 ? resolve(realBase, ...tail.reverse()) : realBase;
      } catch {
        return resolve(absCandidate);
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    tail.push(basename(cur));
    cur = parent;
  }
  return resolve(absCandidate);
}

function isPathInsideRoot(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const r = process.platform === 'win32' ? resolve(rootDir).toLowerCase() : resolve(rootDir);
  const t = process.platform === 'win32' ? resolve(targetPath).toLowerCase() : resolve(targetPath);
  const rel = relative(r, t);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function extractLifecycleScriptEntries(rawText = '') {
  const map = new Map();
  if (!rawText || typeof rawText !== 'string') return map;
  const keyRe = /["'](preinstall|install|postinstall|prepare)["']\s*:\s*/g;
  const len = rawText.length;
  const unclosedQuotes = new Set();
  let m;
  while ((m = keyRe.exec(rawText)) !== null) {
    const valStart = keyRe.lastIndex;
    const quote = rawText[valStart];
    if (quote !== '"' && quote !== "'") continue;
    if (unclosedQuotes.has(quote)) continue;
    let i = valStart + 1;
    let closed = false;
    while (i < len) {
      const ch = rawText[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        break;
      }
      i++;
    }
    if (closed) {
      map.set(m[1], rawText.slice(valStart, i + 1));
      keyRe.lastIndex = i + 1;
    } else {
      unclosedQuotes.add(quote);
    }
  }
  return map;
}

/**
 * Checks if accessing filePath is allowed or blocked by security policies.
 *
 * @param {object} [options]
 * @param {string} [options.filePath]
 * @param {string} [options.workspaceRoot]
 * @param {string} [options.toolName]
 * @returns {{ allow: boolean, category: string, reason: string }}
 */
export function checkFileSecurity(opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {};
  const filePath = typeof options.filePath === 'string' ? options.filePath : '';
  const workspaceRoot = typeof options.workspaceRoot === 'string' ? options.workspaceRoot : '';
  const toolName = typeof options.toolName === 'string' ? options.toolName : '';
  const configProtection = options.configProtection === true;
  const userPrompt = typeof options.userPrompt === 'string' ? options.userPrompt : '';
  const rawMode = typeof options.securityMode === 'string' ? options.securityMode.trim().toLowerCase() : 'balanced';
  const securityMode = rawMode === 'strict' || rawMode === 'audit_only' ? rawMode : 'balanced';
  const enforceWorkspaceBoundary = options.enforceWorkspaceBoundary === true || securityMode === 'strict';
  const allowedExtraRoots = Array.isArray(options.allowedExtraRoots) ? options.allowedExtraRoots : [];
  const newContent = typeof options.newContent === 'string' ? options.newContent : '';
  const targetContent = typeof options.targetContent === 'string' ? options.targetContent : '';

  if (!filePath) {
    return { allow: true, category: 'clean', reason: '' };
  }
  if (filePath.length > 4096) {
    return {
      allow: false,
      category: 'invalid_path',
      reason: '🔒 [Security Guard] File path exceeds safe maximum length (4096 chars).'
    };
  }

  let rawPath = filePath.trim();
  // 0. Block remote UNC / SMB paths BEFORE any filesystem syscalls to prevent SSRF / NTLM leaks
  const rawUncHost = detectRemoteUncHost(rawPath);
  if (rawUncHost) {
    return {
      allow: false,
      category: 'unc_path',
      reason: `🔒 [Security Guard] Remote UNC/SMB path '${filePath}' is blocked to prevent SSRF and NTLM credential leakage.`
    };
  }

  if (/^file:\/\//i.test(rawPath)) {
    const afterScheme = rawPath.replace(/^file:\/\/(?:localhost)?/i, '');
    const multiSlashUncMatch = /^[\\/]{2,}([^\\/]+)(?:[\\/]|$)/.exec(afterScheme);
    if (
      multiSlashUncMatch &&
      !/^[A-Za-z]:$/.test(multiSlashUncMatch[1]) &&
      !LOCAL_LOOPBACK_HOSTS.has(multiSlashUncMatch[1].toLowerCase())
    ) {
      return {
        allow: false,
        category: 'unc_path',
        reason: `🔒 [Security Guard] Remote UNC/SMB path '${filePath}' is blocked to prevent SSRF and NTLM credential leakage.`
      };
    }
    try {
      rawPath = fileURLToPath(rawPath);
    } catch {
      rawPath = rawPath.replace(/^file:\/\/(?:localhost)?\/?/i, '');
    }
    const decodedUncHost = detectRemoteUncHost(rawPath);
    if (decodedUncHost) {
      return {
        allow: false,
        category: 'unc_path',
        reason: `🔒 [Security Guard] Remote UNC/SMB path '${filePath}' is blocked to prevent SSRF and NTLM credential leakage.`
      };
    }
  }

  const inputProps = normalizePathInspectionProps(rawPath);
  const absWs = workspaceRoot ? resolve(workspaceRoot) : '';
  const absTargetCandidate = isAbsolute(inputProps.dePrefixedPath)
    ? resolve(inputProps.dePrefixedPath)
    : (absWs ? resolve(absWs, inputProps.dePrefixedPath) : resolve(inputProps.dePrefixedPath));
  if (detectRemoteUncHost(absTargetCandidate)) {
    return {
      allow: false,
      category: 'unc_path',
      reason: `🔒 [Security Guard] Remote UNC/SMB path '${filePath}' is blocked to prevent SSRF and NTLM credential leakage.`
    };
  }
  const realTargetPath = resolveRealTargetOrAncestor(absTargetCandidate);
  if (detectRemoteUncHost(realTargetPath)) {
    return {
      allow: false,
      category: 'unc_path',
      reason: `🔒 [Security Guard] Remote UNC/SMB path '${filePath}' is blocked to prevent SSRF and NTLM credential leakage.`
    };
  }
  const realProps = normalizePathInspectionProps(realTargetPath);
  const base = inputProps.base;

  // 1. Check secret/credential files (both raw path and symlink-resolved real path)
  const matchedSecretBase = matchSecretFileProps(inputProps) || matchSecretFileProps(realProps);
  if (matchedSecretBase) {
    return {
      allow: false,
      category: 'secret_file',
      reason: `🔒 [Security Guard] Access to sensitive credential file '${matchedSecretBase}' is blocked to prevent secret leakage into LLM context.`
    };
  }

  // 2. Check .agentignore / .rooignore patterns (including symlink-resolved path inside workspace)
  if (workspaceRoot && typeof workspaceRoot === 'string') {
    const patterns = parseAgentIgnore(workspaceRoot);
    if (patterns.length > 0) {
      let relPath = inputProps.slashStrippedPath || inputProps.slashNormPath;
      try {
        const cleanInputPath = inputProps.slashStrippedPath || inputProps.dePrefixedPath;
        const absFile = isAbsolute(cleanInputPath)
          ? resolve(cleanInputPath)
          : resolve(absWs, cleanInputPath);
        relPath = relative(absWs, absFile);
      } catch {
        relPath = inputProps.slashStrippedPath || inputProps.slashNormPath;
      }
      relPath = relPath.replace(/\\/g, '/');
      if (relPath.startsWith('./')) {
        relPath = relPath.slice(2);
      }
      let cleanRelPath = !/^\.+$/.test(relPath) ? relPath.replace(/[. ]+$/, '') : relPath;
      if (inputProps.adsStrippedBase && inputProps.adsStrippedBase !== inputProps.rawBaseSeg) {
        const lastSlash = cleanRelPath.lastIndexOf('/');
        const relBase = lastSlash >= 0 ? cleanRelPath.slice(lastSlash + 1) : cleanRelPath;
        if (relBase === inputProps.rawBaseSeg) {
          cleanRelPath = lastSlash >= 0
            ? `${cleanRelPath.slice(0, lastSlash + 1)}${inputProps.adsStrippedBase}`
            : inputProps.adsStrippedBase;
        }
      }

      const realWs = resolveRealTargetOrAncestor(absWs);
      const rawRealRel = relative(realWs, realTargetPath).replace(/\\/g, '/');
      const rawRealInside = (!rawRealRel.startsWith('..') && !isAbsolute(rawRealRel))
        ? rawRealRel.replace(/^\.\//, '')
        : '';
      const realRelInsideWs = rawRealInside && !/^\.+$/.test(rawRealInside)
        ? rawRealInside.replace(/[. ]+$/, '')
        : rawRealInside;

      const cleanRelInsideWs = (!cleanRelPath.startsWith('..') && !isAbsolute(cleanRelPath)) ? cleanRelPath : '';
      for (const pat of patterns) {
        if (
          (cleanRelInsideWs && matchesPattern(cleanRelInsideWs, base, pat)) ||
          (realRelInsideWs && matchesPattern(realRelInsideWs, realProps.base, pat))
        ) {
          return {
            allow: false,
            category: 'agentignore',
            reason: `🔒 [Security Guard] File '${cleanRelInsideWs || realRelInsideWs || filePath}' is protected by .agentignore/.rooignore.`
          };
        }
      }
    }
  }

  const isEditTool = toolName === 'edit_file' || toolName === 'write_file';

  // 2.5 Unconditional Git-Hook & Git internal config protection on write/edit
  if (isEditTool) {
    const gitProtectedRe = /(?:^|\/)\.git\/(?:hooks(?:\/|$)|config$|info\/attributes$)/i;
    if (gitProtectedRe.test(inputProps.normFullStrippedLower) || gitProtectedRe.test(realProps.normFullStrippedLower)) {
      return {
        allow: false,
        category: 'git_hook_protection',
        reason: `🔒 [Security Guard] Modifying git hook or internal config '${base || filePath}' is unconditionally blocked.`
      };
    }
  }

  // 3. Config & Supply Chain Protection
  if (configProtection && isEditTool) {
    const protectedConfigRe = /^(?:\.eslintrc(?:\.[a-z0-9]+)?|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|tsconfig(?:\.[a-z0-9_-]+)?\.json|\.prettierrc(?:\.[a-z0-9]+)?|prettier\.config\.[cm]?[jt]s|\.stylelintrc(?:\.[a-z0-9]+)?|\.ruff\.toml|ruff\.toml|\.flake8|\.pylintrc|mypy\.ini)$/i;
    const isRouterState = /^router-state\.json$/i.test(base) || /^router-state\.json$/i.test(realProps.base);
    const huskyRe = /(?:^|\/)\.husky(?:\/.+|$)/i;
    const ghWorkflowRe = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
    const isHusky = huskyRe.test(inputProps.normFullStrippedLower) || huskyRe.test(realProps.normFullStrippedLower);
    const isWorkflow = ghWorkflowRe.test(inputProps.normFullStrippedLower) || ghWorkflowRe.test(realProps.normFullStrippedLower);
    const promptLower = userPrompt.toLowerCase();

    const matchedProtectedConfig = protectedConfigRe.test(base)
      ? base
      : (protectedConfigRe.test(realProps.base) ? realProps.base : '');
    if (matchedProtectedConfig || isRouterState) {
      const explicitlyAuthorized = isRouterState
        ? (promptLower.includes('router-state.json') ||
            /(?:router-state|настройк[аиу]\s+роутер|конфиг\s+роутер|router\s+config|router\s+state)/i.test(userPrompt))
        : ((matchedProtectedConfig && promptLower.includes(matchedProtectedConfig.toLowerCase())) ||
            /(?:eslint|biome|tsconfig|prettier|stylelint|ruff|flake8|pylint|mypy|линтер|форматтер|типизац|конфиг|правил[ао]?\s+линтер|config\s+file)/i.test(userPrompt));
      if (!explicitlyAuthorized) {
        return {
          allow: false,
          category: 'config_protection',
          reason: isRouterState
            ? `🛡️ [Config Protection] Editing router config '${base}' is blocked unless explicitly requested by the user.`
            : `🛡️ [Config Protection] Editing quality/linter config '${matchedProtectedConfig || base}' is blocked unless explicitly requested by the user. Fix the source code instead of weakening config rules.`
        };
      }
    } else if (isHusky) {
      const explicitlyAuthorized =
        promptLower.includes('.husky') ||
        (base && promptLower.includes(base.toLowerCase())) ||
        /(?:husky|pre-commit|commit-msg|prepare-commit-msg|git\s+hook|хук)/i.test(userPrompt);
      if (!explicitlyAuthorized) {
        return {
          allow: false,
          category: 'config_protection',
          reason: `🛡️ [Config Protection] Editing Husky hook '${base || filePath}' is blocked unless explicitly requested by the user.`
        };
      }
    } else if (isWorkflow) {
      const explicitlyAuthorized =
        promptLower.includes('.github/workflows') ||
        (base && promptLower.includes(base.toLowerCase())) ||
        /(?:workflow|github\s+actions|ci\/cd|ci\s+pipeline|воркфлоу|пайплайн)/i.test(userPrompt);
      if (!explicitlyAuthorized) {
        return {
          allow: false,
          category: 'config_protection',
          reason: `🛡️ [Config Protection] Editing GitHub workflow '${base || filePath}' is blocked unless explicitly requested by the user.`
        };
      }
    }

    const isPackageJson = base.toLowerCase() === 'package.json' || realProps.base.toLowerCase() === 'package.json';
    if (isPackageJson && newContent && /["'](?:preinstall|install|postinstall|prepare)["']\s*:/.test(newContent)) {
      const newLifecycle = extractLifecycleScriptEntries(newContent);
      if (newLifecycle.size > 0) {
        let baselineText = targetContent;
        if (!baselineText && existsSync(realTargetPath)) {
          try {
            baselineText = readFileSync(realTargetPath, 'utf8');
          } catch {}
        }
        const baseLifecycle = extractLifecycleScriptEntries(baselineText);
        let modifiedOrAdded = false;
        for (const [k, v] of newLifecycle.entries()) {
          if (!baseLifecycle.has(k) || baseLifecycle.get(k) !== v) {
            modifiedOrAdded = true;
            break;
          }
        }
        if (modifiedOrAdded) {
          const lifecycleAuthorized = /(?:preinstall|postinstall|prepare|lifecycle|install\s+script|скрипт[аыу]?\s+установк)/i.test(userPrompt);
          if (!lifecycleAuthorized) {
            return {
              allow: false,
              category: 'config_protection',
              reason: '🛡️ [Config Protection] Adding or modifying npm lifecycle scripts (preinstall/install/postinstall/prepare) in package.json is blocked unless explicitly requested.'
            };
          }
        }
      }
    }
  }

  // 4. Workspace boundary enforcement (strict mode or explicit enforceWorkspaceBoundary)
  const explicitWorkspaceBoundary = options.enforceWorkspaceBoundary === true;
  if (absWs && (explicitWorkspaceBoundary || (isEditTool && enforceWorkspaceBoundary))) {
    const allowedRoots = [resolveRealTargetOrAncestor(absWs)];
    for (const extra of allowedExtraRoots) {
      if (typeof extra === 'string' && extra.trim()) {
        allowedRoots.push(resolveRealTargetOrAncestor(resolve(extra.trim())));
      }
    }
    if (!explicitWorkspaceBoundary) {
      allowedRoots.push(resolveRealTargetOrAncestor(join(homedir(), '.gemini', 'antigravity', 'brain')));
      if (typeof process.env.AGY_APP_DATA_DIR === 'string' && process.env.AGY_APP_DATA_DIR.trim()) {
        allowedRoots.push(resolveRealTargetOrAncestor(join(process.env.AGY_APP_DATA_DIR.trim(), 'brain')));
      }
      if (process.env.NODE_TEST_CONTEXT) {
        allowedRoots.push(resolveRealTargetOrAncestor(tmpdir()));
      }
    }
    const insideAllowed = allowedRoots.some((root) => isPathInsideRoot(root, realTargetPath));
    if (!insideAllowed) {
      return {
        allow: false,
        category: 'workspace_boundary',
        reason: isEditTool
          ? `🔒 [Security Guard] Write target '${filePath}' escapes workspace boundary '${workspaceRoot}'.`
          : `🔒 [Security Guard] Access target '${filePath}' escapes workspace boundary '${workspaceRoot}'.`
      };
    }
  }

  return { allow: true, category: 'clean', reason: '' };
}

const WIN_PATH_IN_QUOTE_RE = /[A-Za-z]:\\|^\\\\|\.[\\/]/;
const AFTER_QUOTE_CTRL_RE = /^\s*(?:[|;&\r\n]|--[a-z]|-[A-Za-z]\b|\b(?:reset|clean|checkout|restore|push|rm|del|Remove-Item)\b|$)/i;
const SAFE_LITERAL_COMMANDS = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'findstr',
  'select-string',
  'sls',
  'echo',
  'write-output',
  'write-host',
  'printf',
]);
const REGEX_E_LITERAL_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'sed']);
const LITERAL_VALUE_FLAGS = new Set([
  '-m',
  '--message',
  '--grep',
  '--author',
  '--format',
  '--pretty',
  '-pattern',
  '--pattern',
  '--title',
  '--body',
  '--description',
  '--note',
  '--notes',
  '--subject',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--regexp',
]);
const SAFE_INLINE_WORD_RE = /^[-+./\\:@A-Za-z0-9_=]+$/;

function findSingleQuoteEnd(str, openIdx) {
  const len = str.length;
  let j = openIdx + 1;
  while (j < len) {
    if (str[j] === "'") {
      if (j + 1 < len && str[j + 1] === "'") {
        j += 2;
        continue;
      }
      return j;
    }
    j += 1;
  }
  return -1;
}

function isPosixBacktickSubcmdInDoubleQuote(str, tickIdx) {
  const len = str.length;
  let nextTick = -1;
  for (let nt = tickIdx + 1; nt < len; nt++) {
    if (str[nt] === '\\' && nt + 1 < len && (str[nt + 1] === '`' || str[nt + 1] === '\\')) {
      nt += 1;
      continue;
    }
    if (str[nt] === '`') {
      nextTick = nt;
      break;
    }
  }
  if (nextTick === -1) return false;

  let inInnerDbl = false;
  let inInnerSgl = false;
  for (let p = tickIdx + 1; p < nextTick; p++) {
    const ch = str[p];
    if (ch === '\\' && p + 1 < nextTick) {
      p += 1;
      continue;
    }
    if (!inInnerDbl && ch === "'") {
      inInnerSgl = !inInnerSgl;
      continue;
    }
    if (!inInnerSgl && ch === '"') {
      if (!inInnerDbl) {
        // Closing quote of the outer double-quoted string (followed by separator/whitespace/end), not an inner opening quote
        if (p + 1 >= nextTick || /[\s|;&\r\n)]/.test(str[p + 1])) {
          return false;
        }
        if (p > tickIdx + 1 && /[A-Za-z0-9]/.test(str[p - 1])) {
          const restToTick = str.slice(p + 1, nextTick);
          const nextQ = restToTick.indexOf('"');
          if (nextQ >= 0 && /[|;&\r\n]/.test(restToTick.slice(0, nextQ))) {
            return false;
          }
        }
        inInnerDbl = true;
      } else {
        inInnerDbl = false;
      }
    }
  }
  return !inInnerDbl;
}

function findDoubleQuoteEnd(str, openIdx) {
  const len = str.length;
  let j = openIdx + 1;
  let inBacktick = false;
  while (j < len) {
    if (str[j] === '`') {
      let bsBeforeTick = 0;
      let kb = j - 1;
      while (kb > openIdx && str[kb] === '\\') {
        bsBeforeTick += 1;
        kb -= 1;
      }
      if (bsBeforeTick % 2 === 1) {
        j += 1;
        continue;
      }
      if (inBacktick) {
        inBacktick = false;
        j += 1;
        continue;
      }
      if (j + 1 < len && str[j + 1] === '`') {
        j += 2;
        continue;
      }
      if (j + 1 < len && str[j + 1] === '"') {
        let nextTick = -1;
        for (let nt = j + 2; nt < len; nt++) {
          if (str[nt] === '\\' && nt + 1 < len && (str[nt + 1] === '`' || str[nt + 1] === '\\')) {
            nt += 1;
            continue;
          }
          if (str[nt] === '`') {
            nextTick = nt;
            break;
          }
        }
        const looksLikeBacktickSubcmdWithQuote =
          nextTick !== -1 &&
          str.slice(j + 2, nextTick).includes('"') &&
          isPosixBacktickSubcmdInDoubleQuote(str, j);
        if (!looksLikeBacktickSubcmdWithQuote) {
          const restAfter = str.slice(j + 2);
          if (AFTER_QUOTE_CTRL_RE.test(restAfter) || /^\s*[><$`]/.test(restAfter)) {
            return j + 1;
          }
          j += 2;
          continue;
        }
      }
      if (isPosixBacktickSubcmdInDoubleQuote(str, j)) {
        inBacktick = true;
        j += 1;
        continue;
      }
      if (j + 1 < len && /^[nrt0abfv$']$/.test(str[j + 1])) {
        j += 2;
        continue;
      }
      j += 1;
      continue;
    }
    if (!inBacktick && str[j] === '"') {
      let bsCount = 0;
      let k = j - 1;
      while (k > openIdx && str[k] === '\\') {
        bsCount += 1;
        k -= 1;
      }
      if (bsCount % 2 === 0) {
        return j;
      }
      const inner = str.slice(openIdx + 1, j);
      const rest = str.slice(j + 1);
      const hasLaterClosingQuote = /^[^|;&\r\n]*"\s*(?:$|[|;&\r\n])/.test(rest);
      if (
        (WIN_PATH_IN_QUOTE_RE.test(inner) && /^(?:\s|$|[|;&\r\n])/.test(rest)) ||
        (AFTER_QUOTE_CTRL_RE.test(rest) && !hasLaterClosingQuote)
      ) {
        return j;
      }
    }
    j += 1;
  }
  return -1;
}

function unescapeDoubleQuotedInner(innerRaw) {
  let out = '';
  for (let i = 0; i < innerRaw.length; i++) {
    const ch = innerRaw[i];
    if (ch === '`' && i + 1 < innerRaw.length && (innerRaw[i + 1] === '"' || innerRaw[i + 1] === '`')) {
      out += innerRaw[i + 1];
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < innerRaw.length && (innerRaw[i + 1] === '"' || innerRaw[i + 1] === '\\')) {
      out += innerRaw[i + 1];
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function splitCommandSegmentsWinSafe(trimmed = '') {
  if (!trimmed || typeof trimmed !== 'string') return [];
  const segments = [];
  const len = trimmed.length;
  let cur = '';
  let i = 0;

  while (i < len) {
    const ch = trimmed[i];
    if (ch === "'") {
      const end = findSingleQuoteEnd(trimmed, i);
      if (end !== -1) {
        cur += trimmed.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    } else if (ch === '"') {
      const end = findDoubleQuoteEnd(trimmed, i);
      if (end !== -1) {
        cur += trimmed.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    } else if (ch === '\r' || ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      if (ch === '&' && i > 0 && trimmed[i - 1] === '>') {
        cur += ch;
        i += 1;
        continue;
      }
      let sep = ch;
      if (ch === '\r' && i + 1 < len && trimmed[i + 1] === '\n') {
        sep = '\r\n';
        i += 1;
      } else if ((ch === '|' || ch === '&') && i + 1 < len && trimmed[i + 1] === ch) {
        sep = ch + ch;
        i += 1;
      }
      segments.push({ text: cur, sep });
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  if (cur.length > 0 || segments.length === 0) {
    segments.push({ text: cur, sep: '' });
  }
  return segments;
}

function tokenizeShellSegmentWinSafe(segmentStr = '') {
  if (!segmentStr || typeof segmentStr !== 'string') return [];
  const tokens = [];
  const len = segmentStr.length;
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(segmentStr[i])) i += 1;
    if (i >= len) break;

    const start = i;
    let unquoted = '';
    let hasQuotes = false;

    while (i < len && !/\s/.test(segmentStr[i])) {
      const ch = segmentStr[i];
      if (ch === "'") {
        const end = findSingleQuoteEnd(segmentStr, i);
        if (end !== -1) {
          hasQuotes = true;
          unquoted += segmentStr.slice(i + 1, end).replace(/''/g, "'");
          i = end + 1;
          continue;
        }
      } else if (ch === '"') {
        const end = findDoubleQuoteEnd(segmentStr, i);
        if (end !== -1) {
          hasQuotes = true;
          unquoted += unescapeDoubleQuotedInner(segmentStr.slice(i + 1, end));
          i = end + 1;
          continue;
        }
      }
      unquoted += ch;
      i += 1;
    }

    tokens.push({
      raw: segmentStr.slice(start, i),
      unquoted,
      hasQuotes,
    });
  }

  return tokens;
}

const WRAPPER_VALUE_FLAGS = {
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-c', '-C', '--close-from', '-D', '--chdir', '-T', '--command-timeout', '-U', '--other-user']),
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  time: new Set(['-f', '--format', '-o', '--output']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '-P', '-u']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
};

function resolveSegmentCommandHead(tokens = []) {
  const wrappers = new Set(['env', 'command', 'sudo', 'nohup', 'time', 'nice', 'timeout', 'ionice', 'stdbuf', 'chrt', 'taskset']);
  let idx = 0;
  while (idx < tokens.length) {
    const u = tokens[idx].unquoted.replace(/^\(+/, '').replace(/\d*[<>].*$/, '');
    if (!u || u === '&' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(u)) {
      idx += 1;
      continue;
    }
    const base = u.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
    if (wrappers.has(base) && idx + 1 < tokens.length) {
      idx += 1;
      const valFlags = WRAPPER_VALUE_FLAGS[base];
      while (idx < tokens.length) {
        const opt = tokens[idx].unquoted;
        if (opt === '--') {
          idx += 1;
          break;
        }
        if (!opt.startsWith('-') || opt === '-') {
          break;
        }
        const optKey = opt.startsWith('--') ? opt.toLowerCase() : opt;
        if (valFlags && valFlags.has(optKey) && idx + 1 < tokens.length) {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      if (base === 'timeout' && idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[idx].unquoted)) {
        idx += 1;
      }
      continue;
    }
    return { index: idx, head: base };
  }
  return { index: -1, head: '' };
}

const GIT_GLOBAL_VALUE_SHORT_FLAGS = new Set(['-C', '-c']);
const GIT_GLOBAL_VALUE_LONG_FLAGS = new Set([
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
  '--attr-source',
]);
const GIT_COMMIT_VALUE_SHORT_FLAGS = new Set(['-m', '-F', '-C', '-c', '-t', '-u', '-S']);
const GIT_COMMIT_VALUE_LONG_FLAGS = new Set([
  '--message',
  '--file',
  '--reuse-message',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--author',
  '--date',
  '--template',
  '--cleanup',
  '--untracked-files',
  '--trailer',
  '--pathspec-from-file',
]);

function parseGitSegmentCommand(tokens = [], headIdx = 0) {
  if (headIdx < 0 || headIdx >= tokens.length) return null;
  for (let i = headIdx + 1; i < tokens.length; i++) {
    const u = tokens[i].unquoted;
    if (!u) continue;
    if (u === '--') return null;
    if (!u.startsWith('-')) {
      return {
        subcommand: u.toLowerCase(),
        subIdx: i,
        subTokens: tokens.slice(i + 1),
      };
    }
    if (GIT_GLOBAL_VALUE_SHORT_FLAGS.has(u)) {
      i += 1;
      continue;
    }
    if (/^-[Cc].+/.test(u)) {
      continue;
    }
    if (u.startsWith('--')) {
      if (u.includes('=')) continue;
      if (GIT_GLOBAL_VALUE_LONG_FLAGS.has(u.toLowerCase())) {
        i += 1;
      }
      continue;
    }
  }
  return null;
}

function hasGitCommitShortNoVerifyFlag(tok = '') {
  if (!/^-(?!-)[a-zA-Z]+$/.test(tok)) return false;
  for (let k = 1; k < tok.length; k++) {
    const ch = tok[k];
    if (ch === 'n') return true;
    // Short flags that consume the remainder of the token as their argument value
    if (ch === 'm' || ch === 'F' || ch === 'C' || ch === 'c' || ch === 't' || ch === 'u' || ch === 'S') {
      return false;
    }
  }
  return false;
}

function checkGitSubcommandSecurity(tokens = [], headIdx = 0) {
  const gitCmd = parseGitSegmentCommand(tokens, headIdx);
  if (!gitCmd) return null;
  const { subcommand, subTokens } = gitCmd;

  if (subcommand === 'reset') {
    for (const tokObj of subTokens) {
      const u = tokObj.unquoted;
      if (u === '--') break;
      if (/^--hard$/i.test(u)) {
        return {
          allow: false,
          category: 'destructive_cmd',
          reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: git reset --hard destroys uncommitted changes.',
          suggestedCmd: ''
        };
      }
    }
    return null;
  }

  if (subcommand === 'checkout') {
    for (let i = 0; i < subTokens.length; i++) {
      if (subTokens[i].unquoted === '--') {
        const afterDash = subTokens.slice(i + 1);
        if (afterDash.some((t) => /^\.(?:[\\/])?$/.test(t.unquoted))) {
          return {
            allow: false,
            category: 'destructive_cmd',
            reason: '🛑 [Security Firewall] Blocked destructive command: full working-tree discard (git checkout -- . / git restore .) destroys all local edits.',
            suggestedCmd: ''
          };
        }
        break;
      }
    }
    return null;
  }

  if (subcommand === 'restore') {
    let hasStaged = false;
    let hasWorktree = false;
    let targetsDot = false;
    let afterDoubleDash = false;
    for (let i = 0; i < subTokens.length; i++) {
      const u = subTokens[i].unquoted;
      if (!afterDoubleDash && u === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && u.startsWith('-')) {
        const lower = u.toLowerCase();
        if (lower === '--staged' || /^-(?!-)[a-zA-Z]*S[a-zA-Z]*$/.test(u)) hasStaged = true;
        if (lower === '--worktree' || /^-(?!-)[a-zA-Z]*W[a-zA-Z]*$/.test(u)) hasWorktree = true;
        if ((lower === '-s' || lower === '--source' || lower === '--conflict') && i + 1 < subTokens.length) {
          i += 1;
        }
        continue;
      }
      if (/^\.(?:[\\/])?$/.test(u)) {
        targetsDot = true;
      }
    }
    if (targetsDot && (!hasStaged || hasWorktree)) {
      return {
        allow: false,
        category: 'destructive_cmd',
        reason: '🛑 [Security Firewall] Blocked destructive command: full working-tree discard (git checkout -- . / git restore .) destroys all local edits.',
        suggestedCmd: ''
      };
    }
    return null;
  }

  if (subcommand === 'clean') {
    for (const tokObj of subTokens) {
      const u = tokObj.unquoted;
      if (u === '--') break;
      if (/^--force$/i.test(u) || /^-(?!-)[a-z]*f[a-z]*$/i.test(u)) {
        return {
          allow: false,
          category: 'destructive_cmd',
          reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: git clean with force flag removes untracked files permanently.',
          suggestedCmd: ''
        };
      }
    }
    return null;
  }

  if (subcommand === 'push') {
    let hasForceWithLease = false;
    let hasForce = false;
    let hasNoVerify = false;
    for (let i = 0; i < subTokens.length; i++) {
      const u = subTokens[i].unquoted;
      if (u === '--') break;
      if (/^--force-with-lease(?:=|$)/i.test(u)) {
        hasForceWithLease = true;
      } else if (/^--force$/i.test(u) || /^-(?!-)[a-z]*f[a-z]*$/i.test(u)) {
        hasForce = true;
      } else if (/^--no-verify$/i.test(u)) {
        hasNoVerify = true;
      }
    }
    if (hasForce && !hasForceWithLease) {
      return {
        allow: false,
        category: 'destructive_cmd',
        reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: git push --force can overwrite remote history. Use --force-with-lease if necessary.',
        suggestedCmd: ''
      };
    }
    if (hasNoVerify) {
      return {
        allow: false,
        category: 'quality_gate_bypass',
        reason: '🛡️ [Quality-Gate Guard] Blocked git hook bypass (--no-verify / commit -n / HUSKY=0 / LEFTHOOK=0). Fix the failing check instead of skipping hooks.',
        suggestedCmd: ''
      };
    }
    return null;
  }

  if (subcommand === 'commit') {
    for (let i = 0; i < subTokens.length; i++) {
      const u = subTokens[i].unquoted;
      if (u === '--') break;
      if (/^--no-verify$/i.test(u) || hasGitCommitShortNoVerifyFlag(u)) {
        return {
          allow: false,
          category: 'quality_gate_bypass',
          reason: '🛡️ [Quality-Gate Guard] Blocked git hook bypass (--no-verify / commit -n / HUSKY=0 / LEFTHOOK=0). Fix the failing check instead of skipping hooks.',
          suggestedCmd: ''
        };
      }
      if (GIT_COMMIT_VALUE_SHORT_FLAGS.has(u) || GIT_COMMIT_VALUE_LONG_FLAGS.has(u.toLowerCase())) {
        i += 1;
        continue;
      }
      if (/^-(?!-)[a-zA-Z]*[mFCctuS]$/.test(u)) {
        i += 1;
        continue;
      }
    }
    return null;
  }

  return null;
}

/**
 * Context-aware quote masking: preserves quoted commands, subcommands, flags,
 * and pipe targets (AUD-023) while still masking literal search/message strings
 * so safe commands like `rg "git reset --hard"` or `git commit -m "..."` do not false-positive.
 *
 * @param {string} trimmed
 * @returns {string}
 */
function maskQuotedCommandLiterals(trimmed = '') {
  if (!trimmed || typeof trimmed !== 'string') return '';
  const segments = splitCommandSegmentsWinSafe(trimmed);
  const outParts = [];

  for (const seg of segments) {
    const tokens = tokenizeShellSegmentWinSafe(seg.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(tokens);
    const isSafeLiteralCmd = SAFE_LITERAL_COMMANDS.has(cmdHead);
    const isRegexECmd = REGEX_E_LITERAL_COMMANDS.has(cmdHead);
    const gitParsed = cmdHead === 'git' && headIdx >= 0 ? parseGitSegmentCommand(tokens, headIdx) : null;
    const isGitCommitOrTag = Boolean(gitParsed && (gitParsed.subcommand === 'commit' || gitParsed.subcommand === 'tag'));

    const rendered = [];
    let maskNextLiteral = false;

    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx];
      const u = tok.unquoted;

      if (maskNextLiteral) {
        maskNextLiteral = false;
        if (tok.hasQuotes) {
          rendered.push('""');
          continue;
        }
      }

      const lowerU = u.toLowerCase();
      if (
        LITERAL_VALUE_FLAGS.has(lowerU) ||
        (lowerU === '-e' && isRegexECmd) ||
        u === '-C' ||
        (isGitCommitOrTag && /^-[a-z]*m$/i.test(u))
      ) {
        maskNextLiteral = true;
        rendered.push(u);
        continue;
      }

      if (isSafeLiteralCmd && idx > headIdx && tok.hasQuotes) {
        rendered.push('""');
        continue;
      }

      const eqMatch = tok.raw.match(/^(--?(?:message|grep|author|format|pretty|pattern|title|body|description|note|notes|subject|git-dir|work-tree|namespace|regexp)[:=])(["'].*["'])$/i);
      if (eqMatch) {
        rendered.push(`${eqMatch[1]}""`);
        continue;
      }
      if (isRegexECmd) {
        const eEqMatch = tok.raw.match(/^(-e[:=])(["'].*["'])$/i);
        if (eEqMatch) {
          rendered.push(`${eEqMatch[1]}""`);
          continue;
        }
      }
      if (isGitCommitOrTag && /^-[a-z]*m["']/i.test(tok.raw)) {
        rendered.push(`${tok.raw.slice(0, tok.raw.search(/["']/))}""`);
        continue;
      }

      if (!tok.hasQuotes) {
        rendered.push(tok.raw);
        continue;
      }

      if (u && SAFE_INLINE_WORD_RE.test(u)) {
        if (idx === headIdx && /[\\/]/.test(u)) {
          rendered.push(u.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, ''));
        } else {
          rendered.push(u);
        }
        continue;
      }

      if (idx === headIdx && /[\\/]/.test(u)) {
        const base = u.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, '');
        rendered.push(SAFE_INLINE_WORD_RE.test(base) ? base : '""');
        continue;
      }

      rendered.push('""');
    }

    outParts.push(rendered.join(' '));
    if (seg.sep) outParts.push(seg.sep === '\r\n' ? '\n' : ` ${seg.sep} `);
  }

  return outParts.join('').trim();
}

const MAX_SHELL_NESTING_DEPTH = 5;
const WSL_VALUE_FLAGS = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--distribution-id', '--shell-type']);
const WSL_NOEXEC_FLAGS = new Set(['-l', '--list', '--status', '-v', '--version', '--shutdown', '-t', '--terminate', '--unregister', '--export', '--import', '--install', '--update', '-h', '--help']);
const PS_STOP_FLAGS_RE = /^[-/](?:f|fi|fil|file|ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)(?::[\s\S]*)?$/i;
const PS_NOEXEC_FLAGS = new Set(['-h', '-?', '-help', '--help', '-v', '-version', '--version', '-']);
const PS_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-windowstyle', '-w', '-inputformat', '-if',
  '-outputformat', '-of', '-workingdirectory', '-wd', '-configurationname',
  '-settingsfile', '-custompipename', '-psconsolefile',
]);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-exists', '-c', '--conditions', '--input-type',
  '--redirect-warnings', '--title', '--icu-data-dir',
]);

function extractLeadingQuotedCmdPayload(rest = []) {
  if (!Array.isArray(rest) || rest.length === 0) return '';
  if (rest.length === 1 && rest[0].hasQuotes) {
    return rest[0].unquoted;
  }
  if (rest[0].hasQuotes && rest.length > 1 && /^\d*[<>]/.test(rest[1].raw)) {
    const tail = rest.slice(1).map((t) => t.raw).join(' ');
    return tail ? `${rest[0].unquoted} ${tail}` : rest[0].unquoted;
  }
  return rest.map((t) => t.raw).join(' ');
}

function extractNestedShellInfo(tokens = [], headIdx = 0, cmdHead = '') {
  if (headIdx < 0 || !cmdHead) return null;
  if (cmdHead === 'powershell' || cmdHead === 'pwsh') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      const lower = u.toLowerCase();
      const normFlag = lower.startsWith('/') ? `-${lower.slice(1)}` : lower;
      if (/^[-/](?:c|co|com|comm|comma|comman|command)$/i.test(u)) {
        if (i + 1 >= tokens.length) return null;
        const rest = tokens.slice(i + 1);
        const payload = rest.length === 1 && rest[0].hasQuotes ? rest[0].unquoted : rest.map((t) => (t.hasQuotes ? t.unquoted : t.raw)).join(' ');
        return payload ? { payload, isInterpreter: false } : null;
      }
      const inlineColon = u.match(/^[-/](?:c|co|com|comm|comma|comman|command):([\s\S]+)$/i);
      if (inlineColon) {
        const tail = tokens.slice(i + 1).map((t) => (t.hasQuotes ? t.unquoted : t.raw)).join(' ');
        const payload = tail ? `${inlineColon[1]} ${tail}` : inlineColon[1];
        return payload ? { payload, isInterpreter: false } : null;
      }
      if (PS_STOP_FLAGS_RE.test(u) || PS_NOEXEC_FLAGS.has(normFlag)) {
        return null;
      }
      if (PS_VALUE_FLAGS.has(normFlag)) {
        i += 1;
        continue;
      }
      if (u.startsWith('-') || u.startsWith('/')) {
        continue;
      }
      const rest = tokens.slice(i);
      const payload = rest.length === 1 && rest[0].hasQuotes
        ? rest[0].unquoted
        : rest.map((t) => (t.hasQuotes ? t.unquoted : t.raw)).join(' ');
      return payload ? { payload, isInterpreter: false } : null;
    }
    return null;
  }
  if (cmdHead === 'cmd') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (/^\/[ck]$/i.test(u)) {
        if (i + 1 >= tokens.length) return null;
        const rest = tokens.slice(i + 1);
        const payload = extractLeadingQuotedCmdPayload(rest);
        return payload ? { payload, isInterpreter: false } : null;
      }
      const compactCk = /^\/[ck]([\s\S]+)$/i.exec(u);
      if (compactCk) {
        const tail = tokens.slice(i + 1).map((t) => t.raw).join(' ');
        const payload = tail ? `${compactCk[1]} ${tail}` : compactCk[1];
        return payload ? { payload, isInterpreter: false } : null;
      }
    }
    return null;
  }
  if (cmdHead === 'bash' || cmdHead === 'sh' || cmdHead === 'zsh' || cmdHead === 'dash' || cmdHead === 'ash') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (u === '--') break;
      if ((u === '-o' || u === '+o') && i + 1 < tokens.length) {
        i += 1;
        continue;
      }
      if (/^-(?!-)[a-zA-Z]*c[a-zA-Z]*$/.test(u)) {
        let payloadIdx = i + 1;
        if (payloadIdx < tokens.length && tokens[payloadIdx].unquoted === '--') {
          payloadIdx += 1;
        }
        if (payloadIdx < tokens.length && tokens[payloadIdx].unquoted) {
          return { payload: tokens[payloadIdx].unquoted, isInterpreter: false };
        }
        return null;
      }
    }
    return null;
  }
  if (cmdHead === 'wsl') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      const lower = u.toLowerCase();
      if (lower === '-e' || lower === '--exec' || lower === '--') {
        if (i + 1 >= tokens.length) return null;
        const rest = tokens.slice(i + 1);
        const payload = extractLeadingQuotedCmdPayload(rest);
        return payload ? { payload, isInterpreter: false } : null;
      }
      if (WSL_VALUE_FLAGS.has(lower)) {
        i += 1;
        continue;
      }
      if (/^--(?:distribution|user|cd|distribution-id|shell-type)=/i.test(lower) || lower === '--system') {
        continue;
      }
      if (WSL_NOEXEC_FLAGS.has(lower) || lower.startsWith('-')) {
        if (WSL_NOEXEC_FLAGS.has(lower)) return null;
        continue;
      }
      const rest = tokens.slice(i);
      const payload = extractLeadingQuotedCmdPayload(rest);
      return payload ? { payload, isInterpreter: false } : null;
    }
    return null;
  }
  if (cmdHead === 'node' || cmdHead === 'nodejs') {
    const payloads = [];
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      const lower = u.toLowerCase();
      if (lower === '--') break;
      if (NODE_VALUE_FLAGS.has(lower)) {
        i += 1;
        continue;
      }
      const isEvalFlag = lower === '-e' || lower === '--eval';
      const isPrintFlag = lower === '-p' || lower === '--print' || /^-[icp]*p$/i.test(u);
      const isCombinedEvalFlag = /^-[icp]*[ep]+$/i.test(u);
      if (isEvalFlag || isPrintFlag || isCombinedEvalFlag) {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          const nextU = tokens[i + 1].unquoted;
          const isNodeEvalLikeToken = (tokU) => {
            const tokL = tokU.toLowerCase();
            return (
              tokL === '-e' ||
              tokL === '--eval' ||
              tokL === '-p' ||
              tokL === '--print' ||
              /^--(?:eval|print)=/i.test(tokU) ||
              /^-[icp]*[ep]/i.test(tokU)
            );
          };
          if (
            isPrintFlag &&
            (isNodeEvalLikeToken(nextU) ||
              (nextU.startsWith('-') &&
                nextU.length > 1 &&
                tokens.slice(i + 2).some((t) => isNodeEvalLikeToken(t.unquoted))))
          ) {
            continue;
          }
          payloads.push(nextU);
          i += 1;
          continue;
        }
        continue;
      }
      const eqMatch = /^--(?:eval|print)=([\s\S]+)$/i.exec(u);
      if (eqMatch) {
        payloads.push(eqMatch[1]);
        continue;
      }
      const compactMatch = /^-[icp]*(?:pe|ep|[ep])([\s\S]+)$/i.exec(u);
      if (compactMatch) {
        payloads.push(compactMatch[1]);
        continue;
      }
    }
    if (payloads.length > 0) {
      return { payload: payloads[payloads.length - 1], payloads, isInterpreter: true };
    }
    return null;
  }
  if (cmdHead === 'python' || cmdHead === 'python3' || cmdHead === 'python2' || cmdHead === 'py') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (u === '--') break;
      if (/^-[bBdEiIOPlqsSuvVx0-9]*c$/.test(u)) {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          return { payload: tokens[i + 1].unquoted, isInterpreter: true };
        }
        return null;
      }
      const compactPy = /^-[bBdEiIOPlqsSuvVx0-9]*c([\s\S]+)$/.exec(u);
      if (compactPy) return { payload: compactPy[1], isInterpreter: true };
    }
    return null;
  }
  if (cmdHead === 'perl') {
    const payloads = [];
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (u === '--') break;
      if (u === '-I' || u === '-M' || u === '-m' || u === '-F' || u === '-x') {
        i += 1;
        continue;
      }
      if (/^-(?:I|M|m|F|0|C|d|D|V|x)/.test(u) || u.startsWith('--')) {
        continue;
      }
      if (/^-[acfilnpstTuUvVwWX]*[eE]$/.test(u)) {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          payloads.push(tokens[i + 1].unquoted);
          i += 1;
        }
        continue;
      }
      const compactPl = /^-[acfilnpstTuUvVwWX]*[eE]([\s\S]+)$/.exec(u);
      if (compactPl) {
        payloads.push(compactPl[1]);
        continue;
      }
    }
    if (payloads.length > 0) {
      const allPayloads = payloads.length > 1 ? [...payloads, payloads.join('\n')] : payloads;
      return { payload: payloads[0], payloads: allPayloads, isInterpreter: true };
    }
    return null;
  }
  if (cmdHead === 'ruby') {
    const payloads = [];
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (u === '--') break;
      if (u === '-r' || u === '-I' || u === '-C' || u === '-E' || u === '-F' || u === '-K') {
        i += 1;
        continue;
      }
      if (/^-(?:r|I|C|E|K|F|W|x)/.test(u)) {
        continue;
      }
      if (u.startsWith('--')) {
        continue;
      }
      if (/^-[acdlnpsSvw]*e$/.test(u)) {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          payloads.push(tokens[i + 1].unquoted);
          i += 1;
        }
        continue;
      }
      const compactRb = /^-[acdlnpsSvw]*e([\s\S]+)$/.exec(u);
      if (compactRb) {
        payloads.push(compactRb[1]);
        continue;
      }
    }
    if (payloads.length > 0) {
      const allPayloads = payloads.length > 1 ? [...payloads, payloads.join('\n')] : payloads;
      return { payload: payloads[0], payloads: allPayloads, isInterpreter: true };
    }
    return null;
  }
  if (cmdHead === 'php') {
    const payloads = [];
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (u === '--') break;
      if (u === '-r' || u.toLowerCase() === '--run') {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          payloads.push(tokens[i + 1].unquoted);
          i += 1;
        }
        continue;
      }
      const eqPhp = /^--run=([\s\S]+)$/i.exec(u);
      if (eqPhp) {
        payloads.push(eqPhp[1]);
        continue;
      }
    }
    if (payloads.length > 0) {
      const allPayloads = payloads.length > 1 ? [...payloads, payloads.join('\n')] : payloads;
      return { payload: payloads[0], payloads: allPayloads, isInterpreter: true };
    }
    return null;
  }
  return null;
}

function checkFileReadArgTail(argTail = '', workspaceRoot = '', cmdName = '') {
  const tokens = tokenizeShellSegmentWinSafe(argTail);
  const isRegexECmd = REGEX_E_LITERAL_COMMANDS.has(String(cmdName || '').toLowerCase());
  let prevFlag = '';
  for (const tokObj of tokens) {
    let tok = tokObj.unquoted.trim();
    if (!tok) continue;
    if (/^-(?:pattern|-?regexp)[:=]/i.test(tok) || (isRegexECmd && /^-e[:=]/i.test(tok))) {
      prevFlag = '';
      continue;
    }
    if (/^-[A-Za-z0-9_-]+$/.test(tok)) {
      prevFlag = tok.toLowerCase();
      continue;
    }
    if (prevFlag === '-pattern' || prevFlag === '--regexp' || (prevFlag === '-e' && isRegexECmd)) {
      prevFlag = '';
      continue;
    }
    prevFlag = '';
    if (/^-[A-Za-z0-9_-]+[:=]/.test(tok)) {
      tok = tok.replace(/^-[A-Za-z0-9_-]+[:=]/, '').replace(/^['"]|['"]$/g, '');
    }
    tok = tok.replace(/^[(\s]+|[)\s]+$/g, '').replace(/^\d*[<>]+/, '').replace(/^['"]|['"]$/g, '');
    if (!tok) continue;
    for (const piece of tok.split(/[<>]+/)) {
      const cleanedPiece = piece.replace(/^['"]|['"]$/g, '').trim();
      if (!cleanedPiece) continue;
      const fileCheck = checkFileSecurity({ filePath: cleanedPiece, workspaceRoot, toolName: 'run_command' });
      if (!fileCheck.allow) {
        return {
          allow: false,
          category: fileCheck.category,
          reason: fileCheck.reason,
          suggestedCmd: ''
        };
      }
    }
  }
  return null;
}

function isDangerousWipeTarget(rawTok = '') {
  const tok = String(rawTok).trim().replace(/^['"]|['"]$/g, '');
  if (!tok) return false;
  const normSlash = tok.replace(/\\/g, '/');
  const strippedWildcard = normSlash.replace(/\/+\*$/, '');

  // 1. Home / env variable roots (canonicalize dot segments after prefix)
  const envRootMatch = /^(~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:SystemDrive|%USERPROFILE%|%SYSTEMDRIVE%)(?:\/(.*))?$/i.exec(strippedWildcard);
  if (envRootMatch) {
    const tail = envRootMatch[2] || '';
    const stack = [];
    for (const seg of tail.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length > 0) stack.pop();
        else return true;
      } else {
        stack.push(seg);
      }
    }
    return stack.length === 0;
  }

  // 2. Windows drive-rooted paths (e.g. C:\, C:\., C:\Windows\., C:\tmp\..)
  const driveMatch = /^([a-zA-Z]:)(?:\/(.*))?$/.exec(strippedWildcard);
  if (driveMatch) {
    const drive = driveMatch[1];
    const tail = driveMatch[2] || '';
    const stack = [];
    for (const seg of tail.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length > 0) stack.pop();
      } else {
        stack.push(seg);
      }
    }
    if (stack.length === 0) return true;
    const canon = `${drive}/${stack.join('/')}`;
    return /^[a-zA-Z]:\/(?:Windows|Program Files(?: \(x86\))?|Users)$/i.test(canon);
  }

  // 3. POSIX root paths (e.g. /, /*, /., /./, /tmp/.., /etc/.)
  if (strippedWildcard.startsWith('/') || normSlash === '/*') {
    const stack = [];
    for (const seg of strippedWildcard.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length > 0) stack.pop();
      } else {
        stack.push(seg);
      }
    }
    if (stack.length === 0) return true;
    const canon = `/${stack.join('/')}`;
    return /^\/(?:etc|usr|var|bin|sbin|lib|home|root|Users)$/i.test(canon);
  }

  // 4. Relative paths (canonicalize dot segments: ., ./, ./., ./.., .., ../.., dist/..)
  const relStack = [];
  for (const seg of strippedWildcard.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (relStack.length > 0 && relStack[relStack.length - 1] !== '..') {
        relStack.pop();
      } else {
        relStack.push('..');
      }
    } else {
      relStack.push(seg);
    }
  }
  return relStack.length === 0 || relStack.every((s) => s === '..');
}

const DANGEROUS_GIT_CONFIG_KEYS = new Set([
  'core.fsmonitor',
  'core.sshcommand',
  'core.pager',
  'core.editor',
  'sequence.editor',
  'core.hookspath',
  'core.askpass',
  'core.gitproxy',
  'diff.external',
  'credential.helper',
  'protocol.ext.allow',
]);

function checkGitExecutableOptions(tokens = [], headIdx = 0) {
  for (let i = headIdx + 1; i < tokens.length; i++) {
    const u = tokens[i].unquoted;
    if (/^--(?:upload-pack|receive-pack|exec)(?:=|$)/i.test(u) || /^ext::/i.test(u)) {
      return {
        allow: false,
        category: 'destructive_cmd',
        reason: `🛑 [Security Firewall] Blocked executable git option or transport '${u}'.`,
        suggestedCmd: ''
      };
    }
    let cfgEntry = '';
    if (u === '-c' && i + 1 < tokens.length) {
      cfgEntry = tokens[i + 1].unquoted;
      i += 1;
    } else if (/^-c(.+)$/.test(u)) {
      cfgEntry = u.slice(2);
    } else if (u === '--config-env' && i + 1 < tokens.length) {
      cfgEntry = tokens[i + 1].unquoted;
      i += 1;
    } else if (/^--config-env=(.+)$/i.test(u)) {
      cfgEntry = u.slice('--config-env='.length);
    }
    if (cfgEntry) {
      const eqIdx = cfgEntry.indexOf('=');
      const cfgKey = (eqIdx >= 0 ? cfgEntry.slice(0, eqIdx) : cfgEntry).trim().toLowerCase();
      const cfgVal = (eqIdx >= 0 ? cfgEntry.slice(eqIdx + 1) : '').trim();
      const isDangerousCfg =
        DANGEROUS_GIT_CONFIG_KEYS.has(cfgKey) ||
        /^filter\.[^.]+\.(?:clean|smudge|process)$/.test(cfgKey) ||
        /^diff\.[^.]+\.textconv$/.test(cfgKey) ||
        (cfgKey.startsWith('alias.') && cfgVal.startsWith('!'));
      if (isDangerousCfg) {
        return {
          allow: false,
          category: 'destructive_cmd',
          reason: `🛑 [Security Firewall] Blocked executable git -c configuration '${cfgKey}'.`,
          suggestedCmd: ''
        };
      }
    }
  }
  return null;
}

function checkInterpreterPayloadSecurity(payload = '', workspaceRoot = '', nextDepth = 1) {
  if (!payload || typeof payload !== 'string') return null;

  // 1) Inspect embedded process/shell invocations inside one-liners (including execFileSync/spawnSync argv arrays)
  const procCallRe = /(?:execSync|exec|execFileSync|execFile|spawnSync|spawn|system|popen|shell_exec|passthru|proc_open|subprocess\.(?:run|call|check_call|check_output|Popen))\s*\(\s*(?:\[\s*([^\]]+)\s*\]|(['"`])([\s\S]*?)\2(?:\s*,\s*\[\s*([^\]]+)\s*\])?)/gi;
  let m;
  while ((m = procCallRe.exec(payload)) !== null) {
    let extractedCmd = '';
    const formatArgToken = (argStr) => (/\s/.test(argStr) && !/^["'].*["']$/.test(argStr) ? JSON.stringify(argStr) : argStr);
    if (m[1]) {
      const parts = [];
      const itemRe = /(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g;
      let pm;
      while ((pm = itemRe.exec(m[1])) !== null) {
        parts.push(formatArgToken(pm[2]));
      }
      extractedCmd = parts.join(' ');
    } else if (m[3]) {
      if (m[4]) {
        const parts = [formatArgToken(m[3])];
        const itemRe = /(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g;
        let pm;
        while ((pm = itemRe.exec(m[4])) !== null) {
          parts.push(formatArgToken(pm[2]));
        }
        extractedCmd = parts.join(' ');
      } else {
        extractedCmd = m[3];
      }
    }
    if (extractedCmd) {
      if (nextDepth > MAX_SHELL_NESTING_DEPTH) {
        return {
          allow: false,
          category: 'excessive_shell_nesting',
          reason: '🔒 [Security Firewall] Blocked excessive shell/interpreter nesting depth (>= 5).',
          suggestedCmd: ''
        };
      }
      const innerRes = checkCommandSecurityImpl({ commandLine: extractedCmd, workspaceRoot, _depth: nextDepth });
      if (!innerRes.allow) return innerRes;
    }
  }

  // 2) Stdlib recursive root/home wipe
  const stdlibWipeRe = /\b(?:rmSync|rmdirSync|rmtree|rm_rf)\s*\(\s*(['"`])([^'"`]+)\1/gi;
  let wm;
  while ((wm = stdlibWipeRe.exec(payload)) !== null) {
    if (isDangerousWipeTarget(wm[2])) {
      return {
        allow: false,
        category: 'destructive_cmd',
        reason: '🛑 [Security Firewall] Blocked destructive recursive filesystem deletion inside interpreter one-liner.',
        suggestedCmd: ''
      };
    }
  }

  // 3) Interpreter environment secret exfiltration via network calls
  const hasEnvAccess = /(?:process\.env\b|os\.environ\b|\$ENV\b|\$_ENV\b)/i.test(payload);
  const hasNetCall = /(?:https?:\/\/|fetch\s*\(|https?\.request|urllib|requests\.|LWP::UserAgent|Net::HTTP|curl_exec)/i.test(payload);
  if (hasEnvAccess && hasNetCall) {
    const urls = payload.match(/https?:\/\/[^\s"'`)]+/gi) || [];
    const loopbackOnly = urls.length > 0 && urls.every((u) => /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(u));
    if (!loopbackOnly) {
      return {
        allow: false,
        category: 'secret_exfil',
        reason: '🛑 [Security Firewall] Blocked potential environment-variable exfiltration inside interpreter one-liner.',
        suggestedCmd: ''
      };
    }
  }

  // 4) Run standard command & file-read checks on the interpreter code body itself
  return checkCommandSecurityImpl({ commandLine: payload, workspaceRoot, _depth: nextDepth });
}

function extractBacktickSubcommands(commandStr = '') {
  const out = [];
  const s = String(commandStr || '');
  let i = 0;
  let inDoubleQuote = false;
  while (i < s.length) {
    const ch = s[i];
    if (!inDoubleQuote && ch === "'") {
      const end = findSingleQuoteEnd(s, i);
      i = end !== -1 ? end + 1 : i + 1;
      continue;
    }
    if (
      ch === '\\' &&
      i + 1 < s.length &&
      (s[i + 1] === '`' || s[i + 1] === '"' || s[i + 1] === '\\' || (!inDoubleQuote && s[i + 1] === "'"))
    ) {
      i += 2;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = !inDoubleQuote;
      i += 1;
      continue;
    }
    if (ch === '`') {
      if (i + 1 < s.length && s[i + 1] === '`') {
        i += 2;
        continue;
      }
      let closeIdx = -1;
      for (let j = i + 1; j < s.length; j++) {
        if (s[j] === '\\' && j + 1 < s.length && (s[j + 1] === '`' || s[j + 1] === '\\')) {
          j += 1;
          continue;
        }
        if (s[j] === '`') {
          closeIdx = j;
          break;
        }
      }
      if (
        inDoubleQuote &&
        i + 1 < s.length &&
        s[i + 1] === '"' &&
        (closeIdx === -1 || (s[closeIdx + 1] === '"' && !s.slice(i + 2, closeIdx).includes('"')))
      ) {
        i += 2;
        continue;
      }
      if (closeIdx > i + 1) {
        const rawInner = s.slice(i + 1, closeIdx).replace(/\\\r?\n/g, '');
        const inner = (
          inDoubleQuote ? rawInner.replace(/\\(["$`\\])/g, '$1') : rawInner.replace(/\\([$`\\])/g, '$1')
        ).trim();
        if (inner) {
          out.push(inner);
        }
        i = closeIdx + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

function unwrapOuterSubshellParens(raw = '') {
  let cur = String(raw || '').trim();
  while (cur.startsWith('(') && cur.endsWith(')')) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let wrapsWhole = true;
    for (let k = 0; k < cur.length; k++) {
      const ch = cur[k];
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (inSingle || inDouble) {
        if (ch === '\\' && inDouble && k + 1 < cur.length) k += 1;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0 && k < cur.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

function extractDollarParenSubcommands(commandStr = '', { isPowerShell = false } = {}) {
  const out = [];
  const s = String(commandStr || '');
  const len = s.length;
  let i = 0;
  let inDoubleQuote = false;
  while (i < len) {
    const ch = s[i];
    if (!inDoubleQuote && ch === "'") {
      const end = findSingleQuoteEnd(s, i);
      i = end !== -1 ? end + 1 : i + 1;
      continue;
    }
    if (
      (ch === '\\' && i + 1 < len && (s[i + 1] === '$' || s[i + 1] === '"' || s[i + 1] === '\\' || s[i + 1] === '`')) ||
      (ch === '`' && i + 1 < len && (s[i + 1] === '$' || s[i + 1] === '"' || s[i + 1] === '`'))
    ) {
      i += 2;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = !inDoubleQuote;
      i += 1;
      continue;
    }
    if (ch === '$' && i + 1 < len && s[i + 1] === '(') {
      let j = i + 2;
      let pDepth = 1;
      let subInDouble = false;
      let firstDepthOneIdx = -1;
      while (j < len && pDepth > 0) {
        const c = s[j];
        if (!subInDouble && c === "'") {
          const end = findSingleQuoteEnd(s, j);
          j = end !== -1 ? end + 1 : j + 1;
          continue;
        }
        if (
          (c === '\\' && j + 1 < len && (s[j + 1] === '"' || s[j + 1] === '$' || s[j + 1] === '\\' || s[j + 1] === '`')) ||
          (c === '`' && j + 1 < len && (s[j + 1] === '"' || s[j + 1] === '$' || s[j + 1] === '`'))
        ) {
          j += 2;
          continue;
        }
        if (c === '"') {
          subInDouble = !subInDouble;
          j += 1;
          continue;
        }
        if (!subInDouble) {
          if (c === '(') pDepth += 1;
          else if (c === ')') {
            pDepth -= 1;
            if (pDepth === 1 && j > i + 2 && firstDepthOneIdx === -1) {
              firstDepthOneIdx = j;
            }
            if (pDepth === 0) break;
          }
        }
        j += 1;
      }
      if (pDepth === 0) {
        const inner = s.slice(i + 2, j).replace(/\\\r?\n/g, '').trim();
        let isPureArith = false;
        if (
          !isPowerShell &&
          s[i + 2] === '(' &&
          j > i + 3 &&
          s[j - 1] === ')' &&
          firstDepthOneIdx === j - 1
        ) {
          const arithBody = s.slice(i + 3, j - 1).replace(/\\\r?\n/g, '').trim();
          if (
            arithBody &&
            !/\$\(|[`|;&'"<>]/.test(arithBody) &&
            /^(?:[0-9]+|0[xX][0-9a-fA-F]+|\$?[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\s|[+\-*/%<>=!&|^~?:,()])+$/.test(arithBody) &&
            !/[A-Za-z0-9_]\s+[A-Za-z_]/.test(arithBody)
          ) {
            isPureArith = true;
          }
        }
        if (inner && !isPureArith) {
          const unwrapped = unwrapOuterSubshellParens(inner);
          out.push(unwrapped || inner);
        }
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

const FILE_READ_UTILITIES = new Set([
  'cat', 'type', 'get-content', 'gc', 'more', 'head', 'tail',
  'select-string', 'sls', 'rg', 'grep', 'egrep', 'fgrep', 'sed',
  'awk', 'gawk', 'mawk', 'nawk', 'findstr', 'copy-item',
  'cp', 'copy', 'move-item', 'mv', 'get-item', 'gi', 'import-csv',
  'base64', 'xxd', 'od', 'strings',
]);

const WIPE_CMD_HEADS = new Set(['remove-item', 'rmdir', 'rd', 'erase', 'del', 'rm', 'ri']);
const REMOTE_DOWNLOAD_CMDS = new Set(['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm']);
const DECODE_CMDS = new Set(['base64', 'certutil']);
const SHELL_PIPE_TARGETS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'cmd', 'pwsh', 'powershell', 'iex', 'invoke-expression']);
const NET_TOOL_HEADS = new Set(['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'nc', 'ncat']);
const CURL_VALUE_SHORT_FLAGS = new Set([
  '-H', '-d', '-X', '-A', '-e', '-b', '-c', '-o', '-u', '-F', '-T', '-m', '-w', '-K', '-E',
]);
const CURL_VALUE_LONG_FLAGS = new Set([
  '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii',
  '--json', '--request', '--user-agent', '--referer', '--cookie', '--cookie-jar',
  '--output', '--user', '--form', '--form-string', '--upload-file', '--max-time',
  '--connect-timeout', '--write-out', '--config', '--resolve', '--cacert', '--cert', '--key',
  '--oauth2-bearer', '--retry', '--retry-delay',
]);
const WGET_VALUE_SHORT_FLAGS = new Set(['-O', '-P', '-U', '-T', '-t', '-e']);
const WGET_VALUE_LONG_FLAGS = new Set([
  '--header', '--output-document', '--directory-prefix', '--post-data', '--post-file',
  '--body-data', '--body-file', '--method', '--user-agent', '--timeout', '--tries', '--user', '--password',
]);
const PS_NET_NON_URL_VALUE_FLAGS = new Set([
  '-headers', '-body', '-method', '-contenttype', '-outfile', '-infile', '-useragent',
  '-timeoutsec', '-sessionvariable', '-websession', '-credential', '-authentication', '-token',
]);

function extractUnquotedInputRedirectTargets(segTokens = []) {
  const targets = [];
  for (let i = 0; i < segTokens.length; i++) {
    const raw = segTokens[i]?.raw || '';
    if (!raw || !raw.includes('<')) continue;
    let inSingle = false;
    let inDouble = false;
    for (let k = 0; k < raw.length; k++) {
      const ch = raw[k];
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (inSingle || inDouble) {
        if (ch === '\\' && inDouble && k + 1 < raw.length) k += 1;
        continue;
      }
      if (ch === '<') {
        const nextCh = raw[k + 1] || '';
        if (nextCh === '<' || nextCh === '&') {
          k += 1;
          continue;
        }
        const suffix = raw.slice(k + 1).trim();
        if (suffix) {
          const unq = suffix.replace(/^['"]|['"]$/g, '').trim();
          if (unq) targets.push(unq);
        } else if (i + 1 < segTokens.length) {
          const nextU = (segTokens[i + 1]?.unquoted || '').trim();
          if (nextU) targets.push(nextU);
        }
        break;
      }
    }
  }
  return targets;
}

function extractCurlAtFileArgs(segTokens = [], headIdx = 0) {
  const files = [];
  const pushFile = (rawVal) => {
    const cleaned = String(rawVal || '').split(';')[0].replace(/^['"]|['"]$/g, '').trim();
    if (cleaned && !cleaned.startsWith('-')) files.push(cleaned);
  };
  for (let i = headIdx + 1; i < segTokens.length; i++) {
    const u = (segTokens[i]?.unquoted || '').trim();
    if (!u) continue;
    if (u.startsWith('@') && u.length > 1) {
      pushFile(u.slice(1));
      continue;
    }
    const compactFlagAt = /^-(?:d|F|K|-?(?:data(?:-[a-z]+)?|form(?:-[a-z]+)?|json|config))=?[@<](.+)$/i.exec(u);
    if (compactFlagAt) {
      pushFile(compactFlagAt[1]);
      continue;
    }
    if (!u.includes('://')) {
      const formFieldAt = /^[^=\s]+=[@<](.+)$/.exec(u);
      if (formFieldAt) {
        pushFile(formFieldAt[1]);
      }
    }
  }
  return files;
}

function isLoopbackHostTarget(rawTarget = '') {
  const t = String(rawTarget || '').trim();
  if (!t) return false;
  return /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(t);
}

function areAllNetworkTargetsLoopback(segments = []) {
  let sawNetSeg = false;
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (!NET_TOOL_HEADS.has(cmdHead) || headIdx < 0) continue;
    sawNetSeg = true;
    if (cmdHead === 'nc' || cmdHead === 'ncat') return false;

    const targets = [];
    const isCurl = cmdHead === 'curl';
    const isWget = cmdHead === 'wget';
    const isPsNet = !isCurl && !isWget;
    for (let i = headIdx + 1; i < segTokens.length; i++) {
      const tokObj = segTokens[i];
      const u = (tokObj.unquoted || '').trim();
      const lower = u.toLowerCase();
      if (!u || /^\d*[<>]/.test(tokObj.raw)) continue;

      if (isCurl) {
        if (lower === '--url' || u === '-x' || lower === '--proxy') {
          if (i + 1 < segTokens.length) targets.push(segTokens[++i].unquoted.trim());
          continue;
        }
        const eqUrl = /^--(?:url|proxy)=(.+)$/i.exec(u);
        if (eqUrl) {
          targets.push(eqUrl[1].trim());
          continue;
        }
        if (CURL_VALUE_SHORT_FLAGS.has(u) || CURL_VALUE_LONG_FLAGS.has(lower)) {
          if (i + 1 < segTokens.length) i += 1;
          continue;
        }
        if (u.startsWith('-')) continue;
        targets.push(u);
      } else if (isWget) {
        if (WGET_VALUE_SHORT_FLAGS.has(u) || WGET_VALUE_LONG_FLAGS.has(lower)) {
          if (i + 1 < segTokens.length) i += 1;
          continue;
        }
        if (u.startsWith('-')) continue;
        targets.push(u);
      } else if (isPsNet) {
        if (lower === '-uri') {
          if (i + 1 < segTokens.length) targets.push(segTokens[++i].unquoted.trim());
          continue;
        }
        const uriInline = /^-uri[:=](.+)$/i.exec(u);
        if (uriInline) {
          targets.push(uriInline[1].trim());
          continue;
        }
        if (PS_NET_NON_URL_VALUE_FLAGS.has(lower)) {
          if (i + 1 < segTokens.length) i += 1;
          continue;
        }
        if (u.startsWith('-')) continue;
        targets.push(u);
      }
    }
    if (targets.length === 0 || !targets.every(isLoopbackHostTarget)) {
      return false;
    }
  }
  return sawNetSeg;
}

/**
 * Checks command string for destructive operations or unbounded noisy flood.
 * 
 * @param {object|string} [options]
 * @param {string} [options.commandLine]
 * @param {string} [options.workspaceRoot]
 * @param {string} [positionalWorkspaceRoot]
 * @returns {{ allow: boolean, allowed: boolean, category: string, reason: string, suggestedCmd: string }}
 */
export function checkCommandSecurity(opts = {}, positionalWorkspaceRoot = '') {
  const res = checkCommandSecurityImpl(opts, positionalWorkspaceRoot);
  return { ...res, allowed: Boolean(res.allow) };
}

function checkCommandSecurityImpl(opts = {}, positionalWorkspaceRoot = '') {
  const options = typeof opts === 'string'
    ? { commandLine: opts, workspaceRoot: typeof positionalWorkspaceRoot === 'string' ? positionalWorkspaceRoot : '' }
    : (opts && typeof opts === 'object' ? opts : {});
  const commandLine = typeof options.commandLine === 'string' ? options.commandLine : '';
  const workspaceRoot = typeof options.workspaceRoot === 'string' ? options.workspaceRoot : '';
  const depth = Number(options._depth || 0);

  if (!commandLine) {
    return { allow: true, category: 'clean', reason: '', suggestedCmd: '' };
  }

  const trimmed = unwrapOuterSubshellParens(commandLine.trim()) || commandLine.trim();
  if (!trimmed) {
    return { allow: true, category: 'clean', reason: '', suggestedCmd: '' };
  }

  const segments = splitCommandSegmentsWinSafe(trimmed).map((seg) => ({
    ...seg,
    text: unwrapOuterSubshellParens(seg.text) || seg.text,
  }));

  // Decode and inspect PowerShell -EncodedCommand (/EncodedCommand, /ec) payloads per segment, stopping at -Command/-c/-File
  const isPrintableDecodedText = (s) => Boolean(s) && !/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFD\uD800-\uDFFF]/.test(s);
  const psEncodedFlagRe = /^[-/](?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)$/i;
  const psEncodedColonRe = /^[-/](?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?):([\s\S]*)$/i;
  const psStopScanFlagRe = /^[-/](?:c|co|com|comm|comma|comman|command|f|fi|fil|file)(?::[\s\S]*)?$/i;

  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const effectiveTokens = segTokens[0]?.unquoted === '&' ? segTokens.slice(1) : segTokens;
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(effectiveTokens);
    if (cmdHead !== 'powershell' && cmdHead !== 'pwsh') continue;

    for (let i = headIdx + 1; i < effectiveTokens.length; i++) {
      const u = effectiveTokens[i].unquoted.trim();
      if (!u) continue;
      if (psStopScanFlagRe.test(u)) {
        break;
      }
      let rawB64 = null;
      const colonMatch = psEncodedColonRe.exec(u);
      if (colonMatch) {
        rawB64 = colonMatch[1].trim();
      } else if (psEncodedFlagRe.test(u)) {
        rawB64 = (i + 1 < effectiveTokens.length ? effectiveTokens[i + 1].unquoted : '').trim();
        i += 1;
      }
      if (rawB64 === null) continue;

      if (!rawB64 || rawB64.length < 4 || !/^[A-Za-z0-9+/=]+$/.test(rawB64)) {
        return {
          allow: false,
          category: 'encoded_cmd',
          reason: '🔒 [Security Firewall] Blocked malformed or obfuscated PowerShell -EncodedCommand payload.',
          suggestedCmd: ''
        };
      }
      let decoded = '';
      try {
        const buf = Buffer.from(rawB64, 'base64');
        const utf16Cand = buf.toString('utf16le').replace(/\0/g, '').trim();
        if (isPrintableDecodedText(utf16Cand)) {
          decoded = utf16Cand;
        } else {
          const utf8Alt = buf.toString('utf8').replace(/\0/g, '').trim();
          if (isPrintableDecodedText(utf8Alt)) decoded = utf8Alt;
        }
      } catch {}
      if (!decoded) {
        return {
          allow: false,
          category: 'encoded_cmd',
          reason: '🔒 [Security Firewall] Blocked unreadable PowerShell -EncodedCommand payload.',
          suggestedCmd: ''
        };
      }
      if (depth >= MAX_SHELL_NESTING_DEPTH) {
        return {
          allow: false,
          category: 'excessive_shell_nesting',
          reason: '🔒 [Security Firewall] Blocked excessive shell/interpreter nesting depth (>= 5).',
          suggestedCmd: ''
        };
      }
      const subRes = checkCommandSecurityImpl({ commandLine: decoded, workspaceRoot, _depth: depth + 1 });
      if (!subRes.allow) {
        return subRes;
      }
    }
  }

  // Inspect git executable options on raw segment tokens (before quote masking) and nested shells/interpreters
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (cmdHead === 'git') {
      const gitOptBlock = checkGitExecutableOptions(segTokens, headIdx);
      if (gitOptBlock) return gitOptBlock;
    }

    const nestedInfo = extractNestedShellInfo(segTokens, headIdx, cmdHead);
    const nestedPayloads = nestedInfo
      ? (Array.isArray(nestedInfo.payloads) && nestedInfo.payloads.length > 0
          ? nestedInfo.payloads
          : (nestedInfo.payload ? [nestedInfo.payload] : []))
      : [];
    if (nestedPayloads.length > 0) {
      if (depth >= MAX_SHELL_NESTING_DEPTH) {
        return {
          allow: false,
          category: 'excessive_shell_nesting',
          reason: '🔒 [Security Firewall] Blocked excessive shell/interpreter nesting depth (>= 5).',
          suggestedCmd: ''
        };
      }
      for (const nestedPayload of nestedPayloads) {
        const subRes = nestedInfo.isInterpreter
          ? checkInterpreterPayloadSecurity(nestedPayload, workspaceRoot, depth + 1)
          : checkCommandSecurityImpl({ commandLine: nestedPayload, workspaceRoot, _depth: depth + 1 });
        if (subRes && !subRes.allow) {
          return subRes;
        }
      }
    }
  }

  // Inspect backtick and $(...) command substitutions outside single quotes per segment
  const backtickSafeCmds = new Set(['powershell', 'pwsh']);
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { head } = resolveSegmentCommandHead(segTokens);

    const dollarCmds = extractDollarParenSubcommands(seg.text, { isPowerShell: backtickSafeCmds.has(head) });
    const backtickCmds = backtickSafeCmds.has(head)
      ? []
      : extractBacktickSubcommands(seg.text);
    const subCmds = [...backtickCmds, ...dollarCmds];
    if (subCmds.length > 0) {
      if (depth >= MAX_SHELL_NESTING_DEPTH) {
        return {
          allow: false,
          category: 'excessive_shell_nesting',
          reason: '🔒 [Security Firewall] Blocked excessive shell/interpreter nesting depth (>= 5).',
          suggestedCmd: ''
        };
      }
      for (const subCmd of subCmds) {
        const subRes = checkCommandSecurityImpl({ commandLine: subCmd, workspaceRoot, _depth: depth + 1 });
        if (!subRes.allow) return subRes;
      }
    }
  }

  // Mask quoted string literals so safe searches like `rg "git reset --hard"` or commit messages do not false-positive
  const unquoted = maskQuotedCommandLiterals(trimmed);

  // 0) Direct shell read/copy/exfiltration of protected secret files (.env, SSH keys, .agentignore)
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (FILE_READ_UTILITIES.has(cmdHead) && headIdx >= 0) {
      const headRaw = segTokens[headIdx]?.raw || '';
      const headRedirIdx = headRaw.search(/[<>]/);
      const headTail = headRedirIdx >= 0 ? headRaw.slice(headRedirIdx) : '';
      const argTail = [headTail, ...segTokens.slice(headIdx + 1).map((t) => t.raw)].filter(Boolean).join(' ');
      const blockedRead = checkFileReadArgTail(argTail, workspaceRoot, cmdHead);
      if (blockedRead) return blockedRead;
    }
  }

  // certutil -encode <secretFile> <outFile>
  const certutilEncodeRe = /\bcertutil(?:\.exe)?\b[^|;&\r\n]*\s-encode\s+(?:"([^"]+)"|'([^']+)'|([^\s|;&>]+))/gi;
  let certMatch;
  while ((certMatch = certutilEncodeRe.exec(trimmed)) !== null) {
    const fileArg = String(certMatch[1] ?? certMatch[2] ?? certMatch[3] ?? '').trim();
    if (fileArg && !fileArg.startsWith('-')) {
      const fileCheck = checkFileSecurity({ filePath: fileArg, workspaceRoot, toolName: 'run_command' });
      if (!fileCheck.allow) {
        return { allow: false, category: fileCheck.category, reason: fileCheck.reason, suggestedCmd: '' };
      }
    }
  }

  // Embedded PowerShell file reads, curl uploads, Invoke-RestMethod -InFile, and input redirection `< file`
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);

    // Always inspect shell input redirection `< file` regardless of SAFE_LITERAL_COMMANDS (e.g. `egrep . < .env`)
    const inputRedirTargets = extractUnquotedInputRedirectTargets(segTokens);
    for (const fileArg of inputRedirTargets) {
      if (fileArg && !fileArg.startsWith('-')) {
        const fileCheck = checkFileSecurity({ filePath: fileArg, workspaceRoot, toolName: 'run_command' });
        if (!fileCheck.allow) {
          return { allow: false, category: fileCheck.category, reason: fileCheck.reason, suggestedCmd: '' };
        }
      }
    }

    if (SAFE_LITERAL_COMMANDS.has(cmdHead)) continue;

    if (cmdHead === 'powershell' || cmdHead === 'pwsh' || /\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(seg.text)) {
      const psCmdletRe = /\b(Get-Content|gc|cat|type|Select-String|sls|Get-Item|gi|Copy-Item|cp|Move-Item|mv|Import-Csv)\b([^|;&\r\n]*)/gi;
      let psReadMatch;
      while ((psReadMatch = psCmdletRe.exec(seg.text)) !== null) {
        const blockedPsRead = checkFileReadArgTail(psReadMatch[2] || '', workspaceRoot, psReadMatch[1] || '');
        if (blockedPsRead) return blockedPsRead;
      }
    }

    const psInFileRe = /\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b[^|;&\r\n]*\s-InFile(?:\s+|[=:])(?:"([^"]+)"|'([^']+)'|([^\s|;&>]+))/gi;
    let psInFileMatch;
    while ((psInFileMatch = psInFileRe.exec(seg.text)) !== null) {
      const fileArg = String(psInFileMatch[1] ?? psInFileMatch[2] ?? psInFileMatch[3] ?? '').trim();
      if (fileArg && !fileArg.startsWith('-')) {
        const fileCheck = checkFileSecurity({ filePath: fileArg, workspaceRoot, toolName: 'run_command' });
        if (!fileCheck.allow) {
          return { allow: false, category: fileCheck.category, reason: fileCheck.reason, suggestedCmd: '' };
        }
      }
    }

    if (cmdHead === 'curl') {
      for (const fileArg of extractCurlAtFileArgs(segTokens, headIdx)) {
        const fileCheck = checkFileSecurity({ filePath: fileArg, workspaceRoot, toolName: 'run_command' });
        if (!fileCheck.allow) {
          return {
            allow: false,
            category: fileCheck.category,
            reason: fileCheck.reason,
            suggestedCmd: ''
          };
        }
      }
      const curlUploadRe = /(?:^|\s)(?:-T|--upload-file)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s|;&>]+))/gi;
      let uploadMatch;
      while ((uploadMatch = curlUploadRe.exec(seg.text)) !== null) {
        const fileArg = String(uploadMatch[1] ?? uploadMatch[2] ?? uploadMatch[3] ?? '').trim();
        if (fileArg && !fileArg.startsWith('-')) {
          const fileCheck = checkFileSecurity({ filePath: fileArg, workspaceRoot, toolName: 'run_command' });
          if (!fileCheck.allow) {
            return {
              allow: false,
              category: fileCheck.category,
              reason: fileCheck.reason,
              suggestedCmd: ''
            };
          }
        }
      }
    }
  }

  const inlineReadRe = /(?:readFileSync|readFile|createReadStream|openSync|copyFileSync|copyFile|cpSync|(?:fs|fsPromises)\.open|ReadAllText|ReadAllLines|ReadAllBytes|(?:io\.)?open|(?:pathlib\.)?Path)\s*\(\s*(['"`])([^'"`]+)\1/gi;
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
    const gitParsedInline = cmdHead === 'git' && headIdx >= 0 ? parseGitSegmentCommand(segTokens, headIdx) : null;
    const isGitCommitOrTag = Boolean(gitParsedInline && (gitParsedInline.subcommand === 'commit' || gitParsedInline.subcommand === 'tag'));
    if (SAFE_LITERAL_COMMANDS.has(cmdHead) || isGitCommitOrTag) continue;
    inlineReadRe.lastIndex = 0;
    let readMatch;
    while ((readMatch = inlineReadRe.exec(seg.text)) !== null) {
      const rawArg = (readMatch[2] || '').replace(/^['"`]|['"`]$/g, '');
      if (rawArg && !rawArg.startsWith('-')) {
        const fileCheck = checkFileSecurity({ filePath: rawArg, workspaceRoot, toolName: 'run_command' });
        if (!fileCheck.allow) {
          return {
            allow: false,
            category: fileCheck.category,
            reason: fileCheck.reason,
            suggestedCmd: ''
          };
        }
      }
    }
  }

  // A) Destructive / Exfiltration Firewall — tokenized git subcommand checks (handles -P/-p, -C., --git-dir foo, --work-tree .)
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (SAFE_LITERAL_COMMANDS.has(cmdHead)) continue;
    if (cmdHead === 'git') {
      const gitBlock = checkGitSubcommandSecurity(segTokens, headIdx);
      if (gitBlock) return gitBlock;
      continue;
    }
    // Also inspect embedded `git` invocations after wrappers/launchers (e.g. xargs git -P reset --hard)
    let skipLiteralVal = false;
    for (let ti = Math.max(0, headIdx + 1); ti < segTokens.length; ti++) {
      const tokObj = segTokens[ti];
      const u = tokObj.unquoted;
      if (skipLiteralVal) {
        skipLiteralVal = false;
        continue;
      }
      if (LITERAL_VALUE_FLAGS.has(u.toLowerCase())) {
        skipLiteralVal = true;
        continue;
      }
      if (tokObj.hasQuotes && /\s/.test(u)) continue;
      const baseTok = u.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
      if (baseTok === 'git') {
        const gitBlock = checkGitSubcommandSecurity(segTokens, ti);
        if (gitBlock) return gitBlock;
      }
    }
  }

  // Quality-Gate / Git-Hook bypass protection via env vars (HUSKY=0, LEFTHOOK=0)
  const isEnvHookBypass =
    /(?:^|[|;&\s])(?:\$env:)?(?:HUSKY|LEFTHOOK)\s*=\s*0(?=\s|$|[|;&])/i.test(unquoted) ||
    /(?:^|[|;&\s])(?:\$env:)?(?:HUSKY|LEFTHOOK)\s*=\s*['"]?0['"]?(?=\s|$|[|;&])[\s\S]*\bgit\b/i.test(trimmed);
  if (isEnvHookBypass) {
    return {
      allow: false,
      category: 'quality_gate_bypass',
      reason: '🛡️ [Quality-Gate Guard] Blocked git hook bypass (--no-verify / commit -n / HUSKY=0 / LEFTHOOK=0). Fix the failing check instead of skipping hooks.',
      suggestedCmd: ''
    };
  }

  // Dangerous system / disk / registry commands
  const dangerousSysPattern = /\b(?:Format-Volume|diskpart|Stop-Computer|Restart-Computer)\b|cipher\s+\/w:|\breg\s+delete\b/i;
  if (dangerousSysPattern.test(unquoted)) {
    return {
      allow: false,
      category: 'destructive_cmd',
      reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: system disk/registry manipulation is restricted.',
      suggestedCmd: ''
    };
  }

  // Remote & decode-to-shell pipe execution (evaluates resolved pipe targets so /bin/sh, sudo bash, /usr/bin/env bash are blocked)
  let hasRemoteOrDecodeInPipe = false;
  let pipedRemoteOrDecodeToShell = false;
  for (const segObj of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(segObj.text);
    const { head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (hasRemoteOrDecodeInPipe && SHELL_PIPE_TARGETS.has(cmdHead)) {
      pipedRemoteOrDecodeToShell = true;
      break;
    }
    if (
      REMOTE_DOWNLOAD_CMDS.has(cmdHead) ||
      DECODE_CMDS.has(cmdHead) ||
      /FromBase64String\s*\(/i.test(segObj.text)
    ) {
      hasRemoteOrDecodeInPipe = true;
    }
    if (segObj.sep !== '|') {
      hasRemoteOrDecodeInPipe = false;
    }
  }
  const remotePipePattern = /(?:curl|wget|Invoke-WebRequest|iwr|irm)\b[^|;\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b/i;
  const decodePipePattern = /(?:base64|certutil)\b[^|;\n]*\|\s*(?:sh|bash|zsh|dash|ash|cmd|pwsh|powershell|iex|Invoke-Expression)\b|FromBase64String\s*\([^)]*\)[^|;\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[^\n;|]*FromBase64String\s*\(/i;
  if (pipedRemoteOrDecodeToShell || remotePipePattern.test(unquoted) || decodePipePattern.test(unquoted) || decodePipePattern.test(trimmed)) {
    return {
      allow: false,
      category: 'destructive_cmd',
      reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: piped remote/decoded shell execution poses critical exfiltration risk.',
      suggestedCmd: ''
    };
  }

  // Env-var secret exfiltration via network commands (inspect trimmed so quoted "$GITHUB_TOKEN" is caught)
  const netToolRe = /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|nc|ncat)\b/i;
  const envSecretRefRe = /(?:\$(?:env:)?|\$\{|%)(?:[A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIALS?|AUTH_KEY)[A-Z0-9_]*)\b/i;
  if (netToolRe.test(trimmed) && envSecretRefRe.test(trimmed)) {
    const loopbackOnly = areAllNetworkTargetsLoopback(segments);
    if (!loopbackOnly) {
      return {
        allow: false,
        category: 'secret_exfil',
        reason: '🛑 [Security Firewall] Blocked potential secret environment-variable exfiltration via network command.',
        suggestedCmd: ''
      };
    }
  }

  // Root or home wipe: token-level check so project subfolders (e.g. rm -rf dist/, ./build/, C:/project/dist/) are allowed
  let isDestructiveRootWipe = false;
  for (const segObj of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(segObj.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
    const gitParsedWipe = cmdHead === 'git' && headIdx >= 0 ? parseGitSegmentCommand(segTokens, headIdx) : null;
    const isGitCommitOrTag = Boolean(gitParsedWipe && (gitParsedWipe.subcommand === 'commit' || gitParsedWipe.subcommand === 'tag'));
    if (SAFE_LITERAL_COMMANDS.has(cmdHead) || isGitCommitOrTag) continue;

    let rawCmdHead = '';
    let tokens = [];
    if (WIPE_CMD_HEADS.has(cmdHead)) {
      rawCmdHead = cmdHead;
      tokens = segTokens.slice(headIdx + 1);
    } else {
      // Scan raw tokens (unmasked) for embedded wipe commands after non-listed wrappers so quoted "~" / "/*" remain intact
      let skipNextLiteral = false;
      for (let ti = Math.max(0, headIdx + 1); ti < segTokens.length; ti++) {
        const tokObj = segTokens[ti];
        const u = tokObj.unquoted;
        if (skipNextLiteral) {
          skipNextLiteral = false;
          continue;
        }
        if (LITERAL_VALUE_FLAGS.has(u.toLowerCase())) {
          skipNextLiteral = true;
          continue;
        }
        if (tokObj.hasQuotes && /\s/.test(u)) continue;
        const baseTok = u.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
        if (WIPE_CMD_HEADS.has(baseTok)) {
          rawCmdHead = baseTok;
          tokens = segTokens.slice(ti + 1);
          break;
        }
      }
      if (!rawCmdHead) continue;
    }
    const isWinDeleteCmd = rawCmdHead === 'rd' || rawCmdHead === 'rmdir' || rawCmdHead === 'del' || rawCmdHead === 'erase';
    const hasRecursive = tokens.some((tokObj) => {
      const t = tokObj.unquoted;
      return (
        /^-[a-z]*r[a-z]*$/i.test(t) ||
        /^--recursive$/i.test(t) ||
        /^-Recurse(?::(?:\$?true|1))?$/i.test(t) ||
        (isWinDeleteCmd && /^\/[a-z0-9:/]*$/i.test(t) && /(?:^|\/)s(?=\/|$)/i.test(t))
      );
    });
    if (!hasRecursive) continue;

    const targets = [];
    const pushWipeTarget = (rawVal) => {
      for (const part of String(rawVal || '').split(',')) {
        const cleaned = part.trim();
        if (cleaned) targets.push(cleaned);
      }
    };
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i].unquoted;
      if (/^-(?:Path|LiteralPath)$/i.test(t) && i + 1 < tokens.length) {
        pushWipeTarget(tokens[++i].unquoted);
        continue;
      }
      const pathAssignM = t.match(/^-(?:Path|LiteralPath)[:=](.+)$/i);
      if (pathAssignM) {
        pushWipeTarget(pathAssignM[1]);
        continue;
      }
      if (isWinDeleteCmd && /^(?:\/[a-z](?::[a-z0-9_-]*)?)+$/i.test(t)) {
        continue;
      }
      if (/^-/.test(t)) {
        continue;
      }
      pushWipeTarget(t);
    }
    if (targets.some(isDangerousWipeTarget)) {
      isDestructiveRootWipe = true;
      break;
    }
  }

  if (isDestructiveRootWipe) {
    return {
      allow: false,
      category: 'destructive_cmd',
      reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: recursive deletion of root or home directory.',
      suggestedCmd: ''
    };
  }

  // B) RTK (Rust Token Killer) Unbounded Noisy Command Interceptor
  // Bare git log without bound or unbounded git log -p/--patch
  for (const segObj of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(segObj.text);
    const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (cmdHead !== 'git') continue;
    const gitCmd = parseGitSegmentCommand(segTokens, headIdx);
    if (!gitCmd || gitCmd.subcommand !== 'log') continue;
    const subFlags = gitCmd.subTokens.map((t) => t.unquoted);
    const isPatch = subFlags.some((t) => t === '-p' || t === '--patch');
    const hasCountLimit = subFlags.some((t) => /^-n(?:\d+)?$|^--max-count(?:=|$)|^-\d+$/i.test(t));
    if (isPatch && !hasCountLimit) {
      return {
        allow: false,
        category: 'rtk_noisy_cmd',
        suggestedCmd: 'git log -n 5 --stat',
        reason: "⚡ [RTK Token Guard] Unbounded 'git log -p/--patch' floods context. Add -n <count> or use git log -n 10 --stat."
      };
    }
    const isBounded = hasCountLimit || subFlags.some((t) => /^--oneline$/i.test(t));
    if (!isBounded) {
      return {
        allow: false,
        category: 'rtk_noisy_cmd',
        suggestedCmd: 'git log -n 15 --oneline',
        reason: "⚡ [RTK Token Guard] Bare 'git log' floods context. Use bounded: git log -n 15 --oneline"
      };
    }
  }

  // Raw un-piped lockfile dumps flood context with thousands of dependency hashes
  if (/(?:^|[;|&]\s*)(?:cat|type|Get-Content|gc)\s+[^\n|]*(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock)\b/i.test(unquoted)) {
    const hasFilter = /\|\s*(?:Select-String|grep|rg|findstr|Measure-Object|Select-Object|head|tail|obs-masker)\b|-Head\b|-Tail\b|-TotalCount\b/i.test(unquoted);
    if (!hasFilter) {
      return {
        allow: false,
        category: 'rtk_noisy_cmd',
        suggestedCmd: 'Select-String -Path package-lock.json -Pattern "<pkg>"',
        reason: '⚡ [RTK Token Guard] Raw lockfile dump floods context. Pipe to Select-String / Select-Object -First 40 or read package.json.'
      };
    }
  }

  // Recursive directory tree flood: dir /s without filter, bare tree, or Get-ChildItem -Recurse without -Depth/Select-Object
  if (/\bdir\b[^\n|]*\/s\b/i.test(unquoted) && !/Select-Object|Measure-Object|obs-masker/i.test(unquoted)) {
    return {
      allow: false,
      category: 'rtk_noisy_cmd',
      suggestedCmd: 'Get-ChildItem -Depth 2',
      reason: '⚡ [RTK Token Guard] Unbounded recursive directory listing floods context. Add -Depth 2 or Select-Object -First 40.'
    };
  }

  if (/^\s*tree\b(?:\s+[\w./\\:-]+)?(?:\s*)$/i.test(unquoted)) {
    return {
      allow: false,
      category: 'rtk_noisy_cmd',
      suggestedCmd: 'Get-ChildItem -Depth 2',
      reason: '⚡ [RTK Token Guard] Unbounded recursive directory listing floods context. Add -Depth 2 or Select-Object -First 40.'
    };
  }

  const hasPipeOrFilterBounding = /(?:-Depth\b|Select-Object\b|Measure-Object\b|Where-Object\b|ForEach-Object\b|\|\s*%(?=\s|\{|$)|obs-masker)/i.test(unquoted);
  if (!hasPipeOrFilterBounding) {
    const gciSegments = unquoted.split(/[|;&\r\n]+/);
    for (const seg of gciSegments) {
      if (/\b(?:Get-ChildItem|gci)\b/i.test(seg) && /(?:^|\s)-(?:r|recurse)\b/i.test(seg) && !/-Depth\b/i.test(seg)) {
        return {
          allow: false,
          category: 'rtk_noisy_cmd',
          suggestedCmd: 'Get-ChildItem -Depth 2',
          reason: '⚡ [RTK Token Guard] Unbounded recursive directory listing floods context. Add -Depth 2 or Select-Object -First 40.'
        };
      }
    }
  }

  return { allow: true, category: 'clean', reason: '', suggestedCmd: '' };
}

/**
 * Redacts common API keys, private keys, JWTs, and URI credentials from text.
 *
 * @param {string|Buffer|Error} text
 * @returns {string}
 */
export function redactSecretsInText(text = '') {
  let result = '';
  if (typeof text === 'string') {
    result = text;
  } else if (Buffer.isBuffer(text)) {
    result = text.toString('utf8');
  } else if (text instanceof Error) {
    result = text.stack || text.message || String(text);
  } else {
    return '';
  }

  if (!result) {
    return '';
  }

  // PEM private key blocks and standalone headers
  result = result.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_SECRET]'
  );
  result = result.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_SECRET]');

  // Bearer tokens (case-insensitive scheme, RFC 6750 b64token charset, single-line whitespace)
  result = result.replace(/\bBearer[ \t]+[A-Za-z0-9._~+/-]{25,}=*/gi, 'Bearer [REDACTED_SECRET]');

  // OpenAI / Anthropic / standard sk- keys (word-bounded to avoid corrupting Windows paths like task-management-service-v2)
  result = result.replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_SECRET]');

  // Google AIza & OAuth ya29 tokens
  result = result.replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, '[REDACTED_SECRET]');
  result = result.replace(/\bya29\.[A-Za-z0-9._-]{30,}\b/g, '[REDACTED_SECRET]');

  // GitHub classic & fine-grained PATs, GitLab PATs, Slack, HuggingFace, Perplexity, Firecrawl, AWS Access Keys
  result = result.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_SECRET]');
  result = result.replace(/\bgithub_pat_[A-Za-z0-9_]{24,}\b/g, '[REDACTED_SECRET]');
  result = result.replace(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_SECRET]');
  result = result.replace(/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, '[REDACTED_SECRET]');
  result = result.replace(/\bhf_[A-Za-z0-9]{24,}\b/g, '[REDACTED_SECRET]');
  result = result.replace(/\bpplx-[A-Za-z0-9]{24,}\b/g, '[REDACTED_SECRET]');
  result = result.replace(/\bfc-[a-f0-9]{24,}\b/gi, '[REDACTED_SECRET]');
  result = result.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]');

  // Standalone JWT tokens
  result = result.replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_SECRET]');

  // Basic-auth / DB credentials embedded in URIs (http(s), postgres, mysql, mongodb, redis(s), amqp(s), ftp, ssh)
  result = result.replace(
    /\b((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|ftp|ssh):\/\/[^/\s:@?#]*):([^/\s@?#]+)@/gi,
    '$1:[REDACTED_SECRET]@'
  );

  return result;
}
