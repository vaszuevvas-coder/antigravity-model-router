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
      tokens.push({ type: 'globstar', ch: '' });
      i += 1;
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
  const expandEpsilon = (arr) => {
    for (let j = 0; j < m; j++) {
      if (arr[j] && (tokens[j].type === 'star' || tokens[j].type === 'globstar')) {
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
    if (ch === '/') {
      next[0] = 1;
    }
    for (let j = 0; j < m; j++) {
      if (!cur[j]) continue;
      const tok = tokens[j];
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
  }
  return !isDir && cur[m] === 1;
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

const SAFE_FILE_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template', '.env.test']);
const CLOUD_CRED_RE = /(?:^|\/)(?:\.aws\/credentials|\.kube\/config|\.docker\/config\.json)$/;
const LOCAL_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function detectRemoteUncHost(rawPath = '') {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  let host = '';
  const uncPrefixMatch = /^(?:\\\\|\/\/)[?.][\\/]UNC[\\/]([^\\/]+)(?:[\\/]|$)/i.exec(s);
  if (uncPrefixMatch) {
    host = uncPrefixMatch[1];
  } else {
    const uncMatch = /^\\\\(?![?.][\\/])([^\\/]+)(?:[\\/]|$)/.exec(s);
    if (uncMatch) {
      host = uncMatch[1];
    } else {
      const slashUncMatch = /^\/\/(?!\/)([^\\/]+)\/.+/.exec(s);
      if (slashUncMatch && !/^file:/i.test(s)) {
        host = slashUncMatch[1];
      } else {
        const fileUriHostMatch = /^file:\/\/([^\\/]+)(?:\/|$)/i.exec(s);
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
    .replace(/^(?:\\\\|\/\/)[?.][\\/]UNC[\\/]/i, '\\\\')
    .replace(/^\\\\[?.]\\/, '');
  const slashNormPath = dePrefixedPath.replace(/\\/g, '/').replace(/[. ]+$/, '');
  const rawBaseSeg = (() => {
    const parts = slashNormPath.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : slashNormPath;
  })().replace(/[. ]+$/, '');

  const isWinStyle = process.platform === 'win32' || /^[a-zA-Z]:[/\\]/.test(dePrefixedPath) || /^\\\\/.test(dePrefixedPath);
  const adsStrippedBase = isWinStyle
    ? rawBaseSeg.replace(/:.*$/, '').replace(/[. ]+$/, '')
    : rawBaseSeg.replace(/:(?:\$DATA|Zone\.Identifier.*)$/i, '').replace(/[. ]+$/, '');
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
    const isEnv = /^\.env(?:\..+)?$/i.test(candBase);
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
  const tail = [];
  let symlinkHops = 0;
  for (let i = 0; i < 64; i++) {
    let st = null;
    try {
      st = lstatSync(cur);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        try {
          const realBase = realpathSync(cur);
          return tail.length > 0 ? resolve(realBase, ...tail.reverse()) : realBase;
        } catch {
          if (symlinkHops >= 16) {
            return resolve(absCandidate);
          }
          try {
            const rawLink = readlinkSync(cur);
            const linkTarget = isAbsolute(rawLink) ? resolve(rawLink) : resolve(dirname(cur), rawLink);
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
  const realTargetPath = resolveRealTargetOrAncestor(absTargetCandidate);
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

      for (const pat of patterns) {
        if (
          matchesPattern(cleanRelPath, base, pat) ||
          (realRelInsideWs && matchesPattern(realRelInsideWs, realProps.base, pat))
        ) {
          return {
            allow: false,
            category: 'agentignore',
            reason: `🔒 [Security Guard] File '${cleanRelPath || filePath}' is protected by .agentignore/.rooignore.`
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
            (base && promptLower.includes(base.toLowerCase())) ||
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
        const looksLikeBacktickSubcmdWithQuote = nextTick !== -1 && str.slice(j + 2, nextTick).includes('"');
        if (!looksLikeBacktickSubcmdWithQuote) {
          const restAfter = str.slice(j + 2);
          if (AFTER_QUOTE_CTRL_RE.test(restAfter) || /^\s*[><$`]/.test(restAfter)) {
            return j + 1;
          }
          j += 2;
          continue;
        }
      }
      inBacktick = true;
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
};

function resolveSegmentCommandHead(tokens = []) {
  const wrappers = new Set(['env', 'command', 'sudo', 'nohup', 'time']);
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
      continue;
    }
    return { index: idx, head: base };
  }
  return { index: -1, head: '' };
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
    const isGitCommitOrTag =
      cmdHead === 'git' &&
      headIdx >= 0 &&
      tokens[headIdx + 1] &&
      /^(?:commit|tag)$/i.test(tokens[headIdx + 1].unquoted);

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
const PS_STOP_FLAGS_RE = /^-(?:f|fi|fil|file|ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)(?::[\s\S]*)?$/i;
const PS_NOEXEC_FLAGS = new Set(['-h', '-?', '-help', '--help', '-v', '-version', '--version', '-']);
const PS_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-windowstyle', '-w', '-inputformat', '-if',
  '-outputformat', '-of', '-workingdirectory', '-wd', '-configurationname',
  '-settingsfile', '-custompipename', '-psconsolefile',
]);

function extractNestedShellInfo(tokens = [], headIdx = 0, cmdHead = '') {
  if (headIdx < 0 || !cmdHead) return null;
  if (cmdHead === 'powershell' || cmdHead === 'pwsh') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      const lower = u.toLowerCase();
      if (/^-(?:c|co|com|comm|comma|comman|command)$/i.test(u)) {
        if (i + 1 >= tokens.length) return null;
        const rest = tokens.slice(i + 1);
        const payload = rest.length === 1 && rest[0].hasQuotes ? rest[0].unquoted : rest.map((t) => (t.hasQuotes ? t.unquoted : t.raw)).join(' ');
        return payload ? { payload, isInterpreter: false } : null;
      }
      const inlineColon = u.match(/^-(?:c|co|com|comm|comma|comman|command):([\s\S]+)$/i);
      if (inlineColon) {
        const tail = tokens.slice(i + 1).map((t) => (t.hasQuotes ? t.unquoted : t.raw)).join(' ');
        const payload = tail ? `${inlineColon[1]} ${tail}` : inlineColon[1];
        return payload ? { payload, isInterpreter: false } : null;
      }
      if (PS_STOP_FLAGS_RE.test(u) || PS_NOEXEC_FLAGS.has(lower)) {
        return null;
      }
      if (PS_VALUE_FLAGS.has(lower)) {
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
        const payload = rest.length === 1 && rest[0].hasQuotes ? rest[0].unquoted : rest.map((t) => t.raw).join(' ');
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
      if (/^-(?!-)[a-z]*c[a-z]*$/i.test(u)) {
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
        const payload = rest.length === 1 && rest[0].hasQuotes ? rest[0].unquoted : rest.map((t) => t.raw).join(' ');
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
      const payload = rest.length === 1 && rest[0].hasQuotes ? rest[0].unquoted : rest.map((t) => t.raw).join(' ');
      return payload ? { payload, isInterpreter: false } : null;
    }
    return null;
  }
  if (cmdHead === 'node' || cmdHead === 'nodejs') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      const lower = u.toLowerCase();
      if (lower === '--') break;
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
          return { payload: nextU, isInterpreter: true };
        }
        return null;
      }
      const eqMatch = /^--(?:eval|print)=([\s\S]+)$/i.exec(u);
      if (eqMatch) return { payload: eqMatch[1], isInterpreter: true };
      const compactMatch = /^-[icp]*(?:pe|ep|[ep])([\s\S]+)$/i.exec(u);
      if (compactMatch) return { payload: compactMatch[1], isInterpreter: true };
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
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (/^-[a-df-zA-DF-Z]*[eE]$/.test(u)) {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          return { payload: tokens[i + 1].unquoted, isInterpreter: true };
        }
        return null;
      }
      const compactPl = /^-[a-df-zA-DF-Z]*[eE]([\s\S]+)$/.exec(u);
      if (compactPl) return { payload: compactPl[1], isInterpreter: true };
    }
    return null;
  }
  if (cmdHead === 'ruby') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (/^-[a-df-zA-DF-Z]*e$/.test(u)) {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          return { payload: tokens[i + 1].unquoted, isInterpreter: true };
        }
        return null;
      }
      const compactRb = /^-[a-df-zA-DF-Z]*e([\s\S]+)$/.exec(u);
      if (compactRb) return { payload: compactRb[1], isInterpreter: true };
    }
    return null;
  }
  if (cmdHead === 'php') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (u === '-r' || u.toLowerCase() === '--run') {
        if (i + 1 < tokens.length && tokens[i + 1].unquoted) {
          return { payload: tokens[i + 1].unquoted, isInterpreter: true };
        }
        return null;
      }
      const eqPhp = /^--run=([\s\S]+)$/i.exec(u);
      if (eqPhp) return { payload: eqPhp[1], isInterpreter: true };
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
  if (/^(?:\/+\*?|\.[\\/*]*)$/.test(tok)) return true;
  if (tok.startsWith('..') && /^[.\\/*]+$/.test(tok)) {
    const segs = tok.split(/[\\/]+/);
    if (segs.every((s, idx) => s === '..' || (idx === segs.length - 1 && (s === '' || s === '*')))) return true;
  }
  if (/^~(?:[\\/]+\*?)?$/.test(tok)) return true;
  if (/^(?:\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:SystemDrive|%USERPROFILE%|%SYSTEMDRIVE%)(?:[\\/]+\*?)?$/i.test(tok)) return true;
  if (/^[a-zA-Z]:(?:[\\/]+\*?)?$/.test(tok)) return true;
  if (/^(?:\/(?:etc|usr|var|bin|sbin|lib|home|root|Users)|[a-zA-Z]:[\\/](?:Windows|Program Files(?: \(x86\))?|Users))(?:[\\/]+\*?)?$/i.test(tok)) return true;
  return false;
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

  // 1) Inspect embedded process/shell invocations inside one-liners
  const procCallRe = /(?:execSync|exec|execFileSync|execFile|spawnSync|spawn|system|popen|shell_exec|passthru|proc_open|subprocess\.(?:run|call|check_call|check_output|Popen))\s*\(\s*(?:\[\s*([^\]]+)\s*\]|(['"`])([\s\S]*?)\2)/gi;
  let m;
  while ((m = procCallRe.exec(payload)) !== null) {
    let extractedCmd = '';
    if (m[1]) {
      const parts = [];
      const itemRe = /(['"])((?:\\.|(?!\1)[\s\S])*)\1/g;
      let pm;
      while ((pm = itemRe.exec(m[1])) !== null) {
        parts.push(pm[2]);
      }
      extractedCmd = parts.join(' ');
    } else if (m[3]) {
      extractedCmd = m[3];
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

function extractDollarParenSubcommands(commandStr = '') {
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
    if ((ch === '\\' || ch === '`') && i + 1 < len && (s[i + 1] === '$' || s[i + 1] === '"' || s[i + 1] === ch)) {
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
      while (j < len && pDepth > 0) {
        const c = s[j];
        if (!subInDouble && c === "'") {
          const end = findSingleQuoteEnd(s, j);
          j = end !== -1 ? end + 1 : j + 1;
          continue;
        }
        if ((c === '\\' || c === '`') && j + 1 < len && (s[j + 1] === '"' || s[j + 1] === '$' || s[j + 1] === c)) {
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
            if (pDepth === 0) break;
          }
        }
        j += 1;
      }
      if (pDepth === 0) {
        const inner = s.slice(i + 2, j).replace(/\\\r?\n/g, '').trim();
        const isPureArith = inner.startsWith('(') && inner.endsWith(')') && !/\$\(|[`|;&]/.test(inner);
        if (inner && !isPureArith) {
          out.push(inner);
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
  'select-string', 'sls', 'rg', 'grep', 'findstr', 'copy-item',
  'cp', 'copy', 'move-item', 'mv', 'get-item', 'gi', 'import-csv',
  'base64', 'xxd', 'od', 'strings',
]);

const WIPE_CMD_HEADS = new Set(['remove-item', 'rmdir', 'rd', 'erase', 'del', 'rm', 'ri']);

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

  const trimmed = commandLine.trim();
  if (!trimmed) {
    return { allow: true, category: 'clean', reason: '', suggestedCmd: '' };
  }

  const segments = splitCommandSegmentsWinSafe(trimmed);

  // Decode and inspect PowerShell -EncodedCommand payloads per segment, stopping at -Command/-c/-File
  const isPrintableDecodedText = (s) => Boolean(s) && !/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFD\uD800-\uDFFF]/.test(s);
  const psEncodedFlagRe = /^-(?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)$/i;
  const psEncodedColonRe = /^-(?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?):([\s\S]*)$/i;
  const psStopScanFlagRe = /^-(?:c|co|com|comm|comma|comman|command|f|fi|fil|file)(?::[\s\S]*)?$/i;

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
    if (nestedInfo && nestedInfo.payload) {
      if (depth >= MAX_SHELL_NESTING_DEPTH) {
        return {
          allow: false,
          category: 'excessive_shell_nesting',
          reason: '🔒 [Security Firewall] Blocked excessive shell/interpreter nesting depth (>= 5).',
          suggestedCmd: ''
        };
      }
      const subRes = nestedInfo.isInterpreter
        ? checkInterpreterPayloadSecurity(nestedInfo.payload, workspaceRoot, depth + 1)
        : checkCommandSecurityImpl({ commandLine: nestedInfo.payload, workspaceRoot, _depth: depth + 1 });
      if (subRes && !subRes.allow) {
        return subRes;
      }
    }
  }

  // Inspect backtick and $(...) command substitutions outside single quotes per segment
  const backtickSafeCmds = new Set(['powershell', 'pwsh']);
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { head } = resolveSegmentCommandHead(segTokens);

    const dollarCmds = extractDollarParenSubcommands(seg.text);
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
    const { head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (SAFE_LITERAL_COMMANDS.has(cmdHead)) continue;

    if (cmdHead === 'powershell' || cmdHead === 'pwsh' || /\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(seg.text)) {
      const psCmdletRe = /\b(Get-Content|gc|cat|type|Select-String|sls|Get-Item|gi|Copy-Item|cp|Move-Item|mv|Import-Csv)\b([^|;&\r\n]*)/gi;
      let psReadMatch;
      while ((psReadMatch = psCmdletRe.exec(seg.text)) !== null) {
        const blockedPsRead = checkFileReadArgTail(psReadMatch[2] || '', workspaceRoot, psReadMatch[1] || '');
        if (blockedPsRead) return blockedPsRead;
      }
    }

    const psInFileRe = /\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b[^|;&\r\n]*\s-InFile(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s|;&>]+))/gi;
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

    const inputRedirRe = /(?:^|[\s|;&()])(?:\d+)?<(?!<|&)\s*(?:"([^"]+)"|'([^']+)'|([^\s|;&<>()]+))/g;
    let redirMatch;
    while ((redirMatch = inputRedirRe.exec(seg.text)) !== null) {
      const fileArg = String(redirMatch[1] ?? redirMatch[2] ?? redirMatch[3] ?? '').trim();
      if (fileArg && !fileArg.startsWith('-')) {
        const fileCheck = checkFileSecurity({ filePath: fileArg, workspaceRoot, toolName: 'run_command' });
        if (!fileCheck.allow) {
          return { allow: false, category: fileCheck.category, reason: fileCheck.reason, suggestedCmd: '' };
        }
      }
    }

    if (cmdHead === 'curl') {
      const curlAtRe = /(?:^|[\s"'=])@([^\s|;&>'"`;)]+)/g;
      let curlMatch;
      while ((curlMatch = curlAtRe.exec(seg.text)) !== null) {
        const fileArg = String(curlMatch[1] || '').split(';')[0].replace(/^['"]|['"]$/g, '').trim();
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
    const isGitCommitOrTag =
      cmdHead === 'git' &&
      headIdx >= 0 &&
      segTokens[headIdx + 1] &&
      /^(?:commit|tag)$/i.test(segTokens[headIdx + 1].unquoted);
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

  // A) Destructive / Exfiltration Firewall
  const gitPrefix = '\\bgit\\s+(?:-[A-Za-z]\\s+\\S+\\s+|--[a-z-]+(?:=\\S+)?\\s+)*';

  // Git reset --hard
  if (new RegExp(`${gitPrefix}reset\\s+[^;\\n]*--hard\\b`, 'i').test(unquoted)) {
    return {
      allow: false,
      category: 'destructive_cmd',
      reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: git reset --hard destroys uncommitted changes.',
      suggestedCmd: ''
    };
  }

  // Git checkout -- . / git restore . (full working tree wipe)
  if (new RegExp(`${gitPrefix}(?:checkout\\s+--\\s+\\.|restore\\s+(?:--worktree\\s+)?\\.)(?:\\s|$|;)`, 'i').test(unquoted)) {
    return {
      allow: false,
      category: 'destructive_cmd',
      reason: '🛑 [Security Firewall] Blocked destructive command: full working-tree discard (git checkout -- . / git restore .) destroys all local edits.',
      suggestedCmd: ''
    };
  }

  // Git clean -fd, -f, -df, -xdf
  if (new RegExp(`${gitPrefix}clean\\s+[^;\\n]*-[a-z]*f[a-z]*`, 'i').test(unquoted)) {
    return {
      allow: false,
      category: 'destructive_cmd',
      reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: git clean with force flag removes untracked files permanently.',
      suggestedCmd: ''
    };
  }

  // Git push --force (allow --force-with-lease), scoped per command segment
  const gitPushSegRe = new RegExp(`${gitPrefix}push\\b`, 'i');
  for (const seg of unquoted.split(/[|;&\r\n]+/)) {
    if (!gitPushSegRe.test(seg)) continue;
    const hasForceWithLease = /(?:^|\s)--force-with-lease\b/i.test(seg);
    const hasForce = /(?:^|\s)(?:--force\b|-(?!-)[a-z]*f[a-z]*\b)/i.test(seg);
    if (hasForce && !hasForceWithLease) {
      return {
        allow: false,
        category: 'destructive_cmd',
        reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: git push --force can overwrite remote history. Use --force-with-lease if necessary.',
        suggestedCmd: ''
      };
    }
  }

  // Quality-Gate / Git-Hook bypass protection (--no-verify, commit -n, HUSKY=0, LEFTHOOK=0)
  const isCommitHookBypass = new RegExp(`${gitPrefix}commit\\b[^;|\\r\\n]*?(?:\\s--no-verify\\b|\\s-(?!-)[a-z]*n[a-z]*(?=\\s|$|;|&|\\|))`, 'i').test(unquoted);
  const isPushHookBypass = new RegExp(`${gitPrefix}push\\b[^;|\\r\\n]*\\s--no-verify\\b`, 'i').test(unquoted);
  const isEnvHookBypass =
    /(?:^|[|;&\s])(?:\$env:)?(?:HUSKY|LEFTHOOK)\s*=\s*0(?=\s|$|[|;&])/i.test(unquoted) ||
    /(?:^|[|;&\s])(?:\$env:)?(?:HUSKY|LEFTHOOK)\s*=\s*['"]?0['"]?(?=\s|$|[|;&])[\s\S]*\bgit\b/i.test(trimmed);
  if (isCommitHookBypass || isPushHookBypass || isEnvHookBypass) {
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

  // Remote & decode-to-shell pipe execution
  const remotePipePattern = /(?:curl|wget|Invoke-WebRequest|iwr|irm)\b[^|;\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b/i;
  const decodePipePattern = /(?:base64|certutil)\b[^|;\n]*\|\s*(?:sh|bash|zsh|dash|ash|cmd|pwsh|powershell|iex|Invoke-Expression)\b|FromBase64String\s*\([^)]*\)[^|;\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[^\n;|]*FromBase64String\s*\(/i;
  if (remotePipePattern.test(unquoted) || decodePipePattern.test(unquoted) || decodePipePattern.test(trimmed)) {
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
    const urls = trimmed.match(/https?:\/\/[^\s"'`]+/gi) || [];
    const loopbackOnly = urls.length > 0 && urls.every((u) => /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(u)) && !/\b(?:nc|ncat)\b/i.test(trimmed);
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
    const isGitCommitOrTag =
      cmdHead === 'git' &&
      headIdx >= 0 &&
      segTokens[headIdx + 1] &&
      /^(?:commit|tag)$/i.test(segTokens[headIdx + 1].unquoted);
    if (SAFE_LITERAL_COMMANDS.has(cmdHead) || isGitCommitOrTag) continue;

    let rawCmdHead = '';
    let tokens = [];
    if (WIPE_CMD_HEADS.has(cmdHead)) {
      rawCmdHead = cmdHead;
      tokens = segTokens.slice(headIdx + 1);
    } else {
      const maskedSeg = maskQuotedCommandLiterals(segObj.text);
      const cmdM = maskedSeg.match(/(?:^|\s|\/c\s+)(Remove-Item|rmdir|rd|erase|del|rm|ri)\b([\s\S]*)$/i);
      if (!cmdM) continue;
      rawCmdHead = cmdM[1].toLowerCase();
      tokens = tokenizeShellSegmentWinSafe(cmdM[2] || '');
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
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i].unquoted;
      if (/^-(?:Path|LiteralPath)$/i.test(t) && i + 1 < tokens.length) {
        targets.push(tokens[++i].unquoted);
        continue;
      }
      const pathAssignM = t.match(/^-(?:Path|LiteralPath)[:=](.+)$/i);
      if (pathAssignM) {
        targets.push(pathAssignM[1]);
        continue;
      }
      if (isWinDeleteCmd && /^(?:\/[a-z](?::[a-z0-9_-]*)?)+$/i.test(t)) {
        continue;
      }
      if (/^-/.test(t)) {
        continue;
      }
      targets.push(t);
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
  if (new RegExp(`${gitPrefix}log\\b`, 'i').test(unquoted)) {
    const isPatch = /(?:^|\s)(?:-p|--patch)\b/i.test(unquoted);
    const hasCountLimit = /(?:-n\b|--max-count\b|-\d+)/i.test(unquoted);
    if (isPatch && !hasCountLimit) {
      return {
        allow: false,
        category: 'rtk_noisy_cmd',
        suggestedCmd: 'git log -n 5 --stat',
        reason: "⚡ [RTK Token Guard] Unbounded 'git log -p/--patch' floods context. Add -n <count> or use git log -n 10 --stat."
      };
    }
    const isBounded = /(?:-n\b|--max-count\b|--oneline\b|-\d+)/i.test(unquoted);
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

  const hasPipeOrFilterBounding = /(?:-Depth\b|Select-Object\b|Measure-Object\b|Where-Object\b|ForEach-Object\b|\|\s*%\b|obs-masker)/i.test(unquoted);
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
