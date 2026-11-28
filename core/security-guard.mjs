/**
 * @file security-guard.mjs
 * @description Security guardrails, .agentignore/.rooignore protection,
 * and RTK (Rust Token Killer) unbounded noisy command interception.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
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
    // Cap consecutive wildcards to prevent catastrophic ReDoS backtracking
    const safePat = pat.replace(/\*{3,}/g, '**');
    if ((safePat.match(/\*/g) || []).length > 12) return false;
    try {
      const regStr = safePat
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\x00GLOBSTAR\x00')
        .replace(/\*/g, '[^/]*')
        .replace(/\x00GLOBSTAR\x00/g, '.*')
        .replace(/\?/g, '[^/]');
      const regex = isDir
        ? new RegExp(`(?:^|/)${regStr}/`, 'i')
        : new RegExp(`(?:^|/)${regStr}(?:/|$)`, 'i');
      if (isDir ? regex.test(relPath) : (regex.test(relPath) || regex.test(base))) {
        return true;
      }
    } catch {
      // safe fallback on invalid glob
    }
  }

  return false;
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
  if (/^file:\/\//i.test(rawPath)) {
    try {
      rawPath = fileURLToPath(rawPath);
    } catch {
      rawPath = rawPath.replace(/^file:\/\/(?:localhost)?\/?/i, '');
    }
  }
  // Normalize Win32 device prefixes (\\?\C:\..., \\?\UNC\..., \\.\C:\...) and separators across platforms
  const dePrefixedPath = rawPath
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\[?.]\\/, '');
  const slashNormPath = dePrefixedPath.replace(/\\/g, '/').replace(/[. ]+$/, '');

  const rawBaseSeg = (() => {
    const parts = slashNormPath.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : slashNormPath;
  })().replace(/[. ]+$/, '');

  // Strip NTFS Alternate Data Streams (:Zone.Identifier / ::$DATA) ONLY on last segment without corrupting POSIX colons in dirs/times
  const isWinStyle = process.platform === 'win32' || /^[a-zA-Z]:[/\\]/.test(dePrefixedPath) || /^\\\\/.test(dePrefixedPath);
  const adsStrippedBase = isWinStyle
    ? rawBaseSeg.replace(/:.*$/, '').replace(/[. ]+$/, '')
    : rawBaseSeg.replace(/:(?:\$DATA|Zone\.Identifier.*)$/i, '').replace(/[. ]+$/, '');
  const baseCandidates = adsStrippedBase && adsStrippedBase !== rawBaseSeg ? [rawBaseSeg, adsStrippedBase] : [rawBaseSeg];
  const base = adsStrippedBase || rawBaseSeg;

  const safeTemplates = new Set(['.env.example', '.env.sample', '.env.template', '.env.test']);
  const normFullLower = slashNormPath.toLowerCase();
  const slashStrippedPath = (adsStrippedBase && adsStrippedBase !== rawBaseSeg)
    ? (() => {
        const lastSlash = slashNormPath.lastIndexOf('/');
        return lastSlash >= 0
          ? `${slashNormPath.slice(0, lastSlash + 1)}${adsStrippedBase}`
          : adsStrippedBase;
      })()
    : slashNormPath;
  const normFullStrippedLower = slashStrippedPath.toLowerCase();
  const cloudCredRe = /(?:^|\/)(?:\.aws\/credentials|\.kube\/config|\.docker\/config\.json)$/;

  // 1. Check secret/credential files
  for (const candBase of baseCandidates) {
    const lowerCand = candBase.toLowerCase();
    if (safeTemplates.has(lowerCand)) continue;
    const isEnv = /^\.env(?:\..+)?$/i.test(candBase);
    const isKeyOrConfig = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts|\.npmrc|\.pypirc|\.netrc|\.git-credentials|kubeconfig|credentials\.json)$/i.test(candBase);
    const isCloudCredPath = cloudCredRe.test(normFullLower) || cloudCredRe.test(normFullStrippedLower);
    const isCertExt = /\.(?:pem|key|pfx|p12|kdbx|tfstate)$/i.test(candBase);

    if (isEnv || isKeyOrConfig || isCloudCredPath || isCertExt) {
      return {
        allow: false,
        category: 'secret_file',
        reason: `🔒 [Security Guard] Access to sensitive credential file '${candBase}' is blocked to prevent secret leakage into LLM context.`
      };
    }
  }

  // 2. Check .agentignore / .rooignore patterns
  if (workspaceRoot && typeof workspaceRoot === 'string') {
    const patterns = parseAgentIgnore(workspaceRoot);
    if (patterns.length > 0) {
      let relPath = slashNormPath;
      try {
        const absWs = resolve(workspaceRoot);
        const absFile = isAbsolute(dePrefixedPath) ? resolve(dePrefixedPath) : resolve(absWs, dePrefixedPath);
        relPath = relative(absWs, absFile);
      } catch {
        relPath = slashNormPath;
      }
      relPath = relPath.replace(/\\/g, '/');
      if (relPath.startsWith('./')) {
        relPath = relPath.slice(2);
      }
      let cleanRelPath = relPath;
      if (adsStrippedBase && adsStrippedBase !== rawBaseSeg) {
        const lastSlash = relPath.lastIndexOf('/');
        const relBase = lastSlash >= 0 ? relPath.slice(lastSlash + 1) : relPath;
        if (relBase === rawBaseSeg) {
          cleanRelPath = lastSlash >= 0 ? `${relPath.slice(0, lastSlash + 1)}${adsStrippedBase}` : adsStrippedBase;
        }
      }

      for (const pat of patterns) {
        if (matchesPattern(cleanRelPath, base, pat)) {
          return {
            allow: false,
            category: 'agentignore',
            reason: `🔒 [Security Guard] File '${cleanRelPath || filePath}' is protected by .agentignore/.rooignore.`
          };
        }
      }
    }
  }

  // 3. Config Protection: prevent silent weakening of linter/formatter/typecheck/router configs on edits
  if (configProtection && (toolName === 'edit_file' || toolName === 'write_file')) {
    const protectedConfigRe = /^(?:\.eslintrc(?:\.[a-z0-9]+)?|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|tsconfig(?:\.[a-z0-9_-]+)?\.json|\.prettierrc(?:\.[a-z0-9]+)?|prettier\.config\.[cm]?[jt]s|\.stylelintrc(?:\.[a-z0-9]+)?|\.ruff\.toml|ruff\.toml|\.flake8|\.pylintrc|mypy\.ini)$/i;
    const isRouterState = /^router-state\.json$/i.test(base);
    if (protectedConfigRe.test(base) || isRouterState) {
      const promptLower = userPrompt.toLowerCase();
      const explicitlyAuthorized = isRouterState
        ? (promptLower.includes('router-state.json') ||
            /(?:router-state|настройк[аиу]\s+роутер|конфиг\s+роутер|router\s+config|router\s+state)/i.test(userPrompt))
        : ((base && promptLower.includes(base.toLowerCase())) ||
            /(?:eslint|biome|tsconfig|prettier|stylelint|ruff|flake8|pylint|mypy|линтер|форматтер|типизац|конфиг|правил[ао]?\s+линтер|config\s+file)/i.test(userPrompt));
      if (!explicitlyAuthorized) {
        return {
          allow: false,
          category: 'config_protection',
          reason: isRouterState
            ? `🛡️ [Config Protection] Editing router config '${base}' is blocked unless explicitly requested by the user.`
            : `🛡️ [Config Protection] Editing quality/linter config '${base}' is blocked unless explicitly requested by the user. Fix the source code instead of weakening config rules.`
        };
      }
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
  '-e',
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
  while (j < len) {
    if (str[j] === '`' && j + 1 < len && (str[j + 1] === '"' || str[j + 1] === '`')) {
      if (str[j + 1] === '"') {
        const restAfter = str.slice(j + 2);
        if (AFTER_QUOTE_CTRL_RE.test(restAfter) || /^\s*[><$`]/.test(restAfter)) {
          return j + 1;
        }
      }
      j += 2;
      continue;
    }
    if (str[j] === '"') {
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
    if (ch === '\\' && i + 1 < innerRaw.length && innerRaw[i + 1] === '"') {
      out += '"';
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

function resolveSegmentCommandHead(tokens = []) {
  const wrappers = new Set(['env', 'command', 'sudo', 'nohup', 'time']);
  let idx = 0;
  while (idx < tokens.length) {
    const u = tokens[idx].unquoted;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(u)) {
      idx += 1;
      continue;
    }
    const base = u.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/i, '');
    if (wrappers.has(base) && idx + 1 < tokens.length) {
      idx += 1;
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
          rendered.push(u.replace(/^.*[\\/]/, '').replace(/\.exe$/i, ''));
        } else {
          rendered.push(u);
        }
        continue;
      }

      if (idx === headIdx && /[\\/]/.test(u)) {
        const base = u.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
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

function extractNestedShellPayload(tokens = [], headIdx = 0, cmdHead = '') {
  if (headIdx < 0 || !cmdHead) return '';
  if (cmdHead === 'powershell' || cmdHead === 'pwsh') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (/^-(?:c|co|com|comm|comma|comman|command)$/i.test(u)) {
        if (i + 1 >= tokens.length) return '';
        const rest = tokens.slice(i + 1);
        return rest.length === 1 && rest[0].hasQuotes ? rest[0].unquoted : rest.map((t) => t.raw).join(' ');
      }
      const inlineColon = u.match(/^-(?:c|co|com|comm|comma|comman|command):([\s\S]+)$/i);
      if (inlineColon) {
        const tail = tokens.slice(i + 1).map((t) => t.raw).join(' ');
        return tail ? `${inlineColon[1]} ${tail}` : inlineColon[1];
      }
    }
    return '';
  }
  if (cmdHead === 'cmd') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (/^\/[ck]$/i.test(u)) {
        if (i + 1 >= tokens.length) return '';
        const rest = tokens.slice(i + 1);
        return rest.length === 1 && rest[0].hasQuotes ? rest[0].unquoted : rest.map((t) => t.raw).join(' ');
      }
    }
    return '';
  }
  if (cmdHead === 'bash' || cmdHead === 'sh' || cmdHead === 'zsh' || cmdHead === 'dash' || cmdHead === 'ash') {
    for (let i = headIdx + 1; i < tokens.length; i++) {
      const u = tokens[i].unquoted;
      if (/^-[a-z]*c$/i.test(u) && i + 1 < tokens.length) {
        return tokens[i + 1].unquoted;
      }
    }
    return '';
  }
  return '';
}

function checkFileReadArgTail(argTail = '', workspaceRoot = '') {
  const tokens = tokenizeShellSegmentWinSafe(argTail);
  let prevFlag = '';
  for (const tokObj of tokens) {
    let tok = tokObj.unquoted.trim();
    if (!tok) continue;
    if (/^-(?:pattern|-?regexp|e)[:=]/i.test(tok)) {
      prevFlag = '';
      continue;
    }
    if (/^-[A-Za-z0-9_-]+$/.test(tok)) {
      prevFlag = tok.toLowerCase();
      continue;
    }
    if (prevFlag === '-pattern' || prevFlag === '--regexp' || prevFlag === '-e') {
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
      if (depth < 2) {
        const subRes = checkCommandSecurityImpl({ commandLine: decoded, workspaceRoot, _depth: depth + 1 });
        if (!subRes.allow) {
          return subRes;
        }
      }
    }
  }

  // Recursively inspect nested shell invocations (powershell -Command / cmd /c / bash -c)
  if (depth < 2) {
    for (const seg of segments) {
      const segTokens = tokenizeShellSegmentWinSafe(seg.text);
      const { index: headIdx, head: cmdHead } = resolveSegmentCommandHead(segTokens);
      const nestedPayload = extractNestedShellPayload(segTokens, headIdx, cmdHead);
      if (nestedPayload) {
        const subRes = checkCommandSecurityImpl({ commandLine: nestedPayload, workspaceRoot, _depth: depth + 1 });
        if (!subRes.allow) {
          return subRes;
        }
      }
    }
  }

  // Mask quoted string literals so safe searches like `rg "git reset --hard"` or commit messages do not false-positive
  const unquoted = maskQuotedCommandLiterals(trimmed);

  // 0) Direct shell read/copy/exfiltration of protected secret files (.env, SSH keys, .agentignore)
  const fileReadSegRe = /(?:^|[|;&\r\n]|(?:^|[|;&\s])\/c\s+)\s*(?:cat|type|Get-Content|gc|more|head|tail|Select-String|sls|rg|grep|findstr|Copy-Item|cp|copy|Move-Item|mv|Get-Item|gi|Import-Csv)\b([^|;&\r\n]*)/gi;
  let segMatch;
  while ((segMatch = fileReadSegRe.exec(trimmed)) !== null) {
    const blockedRead = checkFileReadArgTail(segMatch[1] || '', workspaceRoot);
    if (blockedRead) return blockedRead;
  }

  // Embedded PowerShell file reads (including multi-flag `Get-Content -Path .env` or `sls -Path .env -Pattern KEY`)
  for (const seg of segments) {
    const segTokens = tokenizeShellSegmentWinSafe(seg.text);
    const { head: cmdHead } = resolveSegmentCommandHead(segTokens);
    if (SAFE_LITERAL_COMMANDS.has(cmdHead)) continue;

    if (cmdHead === 'powershell' || cmdHead === 'pwsh' || /\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(seg.text)) {
      const psCmdletRe = /\b(?:Get-Content|gc|cat|type|Select-String|sls|Get-Item|gi|Copy-Item|cp|Move-Item|mv|Import-Csv)\b([^|;&\r\n]*)/gi;
      let psReadMatch;
      while ((psReadMatch = psCmdletRe.exec(seg.text)) !== null) {
        const blockedPsRead = checkFileReadArgTail(psReadMatch[1] || '', workspaceRoot);
        if (blockedPsRead) return blockedPsRead;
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

  const inlineReadRe = /(?:readFileSync|readFile|ReadAllText|ReadAllLines|ReadAllBytes)\s*\(\s*['"]([^'"]+)['"]/gi;
  let readMatch;
  while ((readMatch = inlineReadRe.exec(trimmed)) !== null) {
    const rawArg = (readMatch[1] || '').replace(/^['"]|['"]$/g, '');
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

  // Remote shell pipe execution
  const remotePipePattern = /(?:curl|wget|Invoke-WebRequest|iwr|irm)\b[^|;\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b/i;
  if (remotePipePattern.test(unquoted)) {
    return {
      allow: false,
      category: 'destructive_cmd',
      reason: '🛑 [Security Firewall] Blocked destructive or exfiltration command: piped remote shell execution poses critical exfiltration risk.',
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
  const isDangerousWipeTarget = (rawTok = '') => {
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
  };

  let isDestructiveRootWipe = false;
  for (const segObj of segments) {
    const seg = segObj.text;
    const cmdM = seg.match(/(?:^|\s|\/c\s+)(Remove-Item|rmdir|rd|erase|del|rm|ri)\b([\s\S]*)$/i);
    if (!cmdM) continue;
    const rawCmdHead = cmdM[1].toLowerCase();
    const isWinDeleteCmd = rawCmdHead === 'rd' || rawCmdHead === 'rmdir' || rawCmdHead === 'del' || rawCmdHead === 'erase';
    const tokens = tokenizeShellSegmentWinSafe(cmdM[2] || '');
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
