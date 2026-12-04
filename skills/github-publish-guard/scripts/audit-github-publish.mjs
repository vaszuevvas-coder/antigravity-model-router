#!/usr/bin/env node
/**
 * Deterministic Pre-Publish GitHub Guard (Zero-Dependency Node.js ESM).
 * Audits any Git repository (with optional Antigravity plugin template checks) for:
 *  1. Machine fingerprints & privacy leaks (OS user/home paths, hostnames, LAN IPs, secrets, personal templates)
 *  2. GitHub rules & repo hygiene (50MB/100MB size limits, forbidden/cache/junk files, LICENSE/.gitignore/README)
 *  3. Metadata, docs & remote parity (SemVer sync, relative MD links, counts, remote branch & GitHub Releases)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MB = 1024 * 1024;
const GH_WARN_BYTES = 50 * MB;
const GH_MAX_BYTES = 100 * MB;
const MAX_TEXT_SCAN_BYTES = 2 * MB;

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.tar', '.gz', '.7z', '.rar', '.exe', '.dll', '.so',
  '.dylib', '.bin', '.wasm', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.webm', '.wav', '.ogg', '.sqlite', '.db', '.asar',
]);

const GENERIC_USERNAMES = new Set([
  'user', 'username', 'yourname', 'your-name', 'your_name', 'name',
  'alice', 'bob', 'charlie', 'john', 'jane', 'doe', 'example', 'sample',
  'demo', 'test', 'runner', 'admin', 'root', 'node', 'vscode', 'codespace',
  'github', 'ubuntu', 'debian', 'dev', 'developer', 'owner', 'author',
  'you', 'me', 'someone', 'guest', 'default', 'public', 'all users',
]);

const GENERIC_HOSTNAMES = new Set([
  'localhost', 'desktop', 'laptop', 'workstation', 'server', 'host',
  'my-pc', 'mypc', 'ubuntu', 'debian', 'linux', 'windows', 'macos',
]);

const FORBIDDEN_SECRET_FILES = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
];

const ALLOWED_ENV_EXAMPLES = /^\.env\.(?:example|sample|template|dist|schema)$/i;

const FORBIDDEN_CACHE_PREFIXES = [
  'node_modules/',
  '.cache/',
  'scratch/',
  'backups/',
  'checkpoints/',
  '.shadow/',
];

const JUNK_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

const SECRET_RULES = [
  { id: 'gh_pat', label: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { id: 'gh_fine_pat', label: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { id: 'aws_key', label: 'AWS access key ID', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'openai_key', label: 'OpenAI/Anthropic API key', re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g },
  { id: 'google_api', label: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  { id: 'slack_token', label: 'Slack token', re: /\bxox[baprs]-[0-9A-Za-z-]{16,}(?![0-9A-Za-z_-])/g },
  { id: 'private_key', label: 'Private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
];

// Match Windows / macOS / Linux absolute home directories
const WIN_USER_PATH_RE = /\b([A-Za-z]:[\\/]+Users[\\/]+)([^\\/\s"'`<>|;,)\]}]+)/gi;
const UNIX_HOME_PATH_RE = /(?:^|[\s"'`(=:]|\b[Ff][Ii][Ll][Ee]:\/\/)(\/(?:Users|home)\/)([A-Za-z0-9._-]+)/g;
const LAN_IP_RE = /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g;

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function isTestOrFixtureFile(relPath) {
  const p = toPosix(relPath).toLowerCase();
  return (
    p.startsWith('tests/')
    || p.startsWith('test/')
    || p.includes('/__tests__/')
    || /\.test\.[cm]?[jt]sx?$/.test(p)
    || /\.spec\.[cm]?[jt]sx?$/.test(p)
    || p === 'skills/github-publish-guard/scripts/audit-github-publish.mjs'
  );
}

function isMaskedOrPlaceholderToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return true;
  const body = raw.replace(/^(?:sk-(?:proj-|ant-|live-|test-)?|github_pat_|gh[pousr]_|akia|asia|aiza|xox[baprs]-)/i, '');
  if (!body) return true;
  if (/(\*{4,}|x{4,}|0{8,}|1{8,}|a{8,})/i.test(body)) {
    return true;
  }
  if (
    /(?:^|[-_./:])(example|sample|dummy|fake|test|placeholder|redacted)(?:$|[-_./:])/i.test(body) ||
    /^(?:example|sample|dummy|fake|placeholder|redacted)(?=[0-9_.-]|$)/i.test(body)
  ) {
    return true;
  }
  return false;
}

function stripBom(str) {
  const s = String(str || '');
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}

function normalizeUserSegment(userSegment) {
  return String(userSegment || '').trim().replace(/[.,:;!?]+$/, '');
}

function isPlaceholderUser(userSegment) {
  const raw = normalizeUserSegment(userSegment);
  if (!raw) return true;
  if (/^[<$%{[]/.test(raw) || raw.includes('<') || raw.includes('$') || raw.includes('%')) return true;
  if (GENERIC_USERNAMES.has(raw.toLowerCase())) return true;
  if (/^\*+$/.test(raw)) return true;
  return false;
}

const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);

function isJsOrTsFile(relPath) {
  const ext = path.extname(String(relPath || '')).toLowerCase();
  return JS_TS_EXTS.has(ext);
}

function createJsRegexMaskState() {
  return {
    inBlockComment: false,
    quote: '',
    esc: false,
    inTemplateBody: false,
    templateExprDepths: [],
    lastNonWs: '',
    codeTail: '',
  };
}

function advanceJsMaskEmptyLine(state) {
  if (!state) return;
  if (state.quote) {
    if (state.esc) state.esc = false;
    else state.quote = '';
  } else if (state.inTemplateBody) {
    state.esc = false;
  } else if (!state.inBlockComment) {
    state.codeTail = `${state.codeTail} `.slice(-32);
  }
}

function maskRegexLiteralsInLine(line, state = createJsRegexMaskState()) {
  const src = String(line || '');
  if (!src) {
    advanceJsMaskEmptyLine(state);
    return src;
  }
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (state.inBlockComment) {
      if (ch === '*' && src[i + 1] === '/') {
        out += '*/';
        state.inBlockComment = false;
        i += 2;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state.quote) {
      out += ch;
      if (state.esc) state.esc = false;
      else if (ch === '\\') state.esc = true;
      else if (ch === state.quote) {
        state.quote = '';
        state.lastNonWs = ch;
        state.codeTail = `${state.codeTail}${ch}`.slice(-32);
      }
      i += 1;
      continue;
    }
    if (state.inTemplateBody) {
      if (state.esc) {
        out += ch;
        state.esc = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        state.esc = true;
        i += 1;
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        out += '${';
        state.inTemplateBody = false;
        state.templateExprDepths.push(0);
        state.lastNonWs = '{';
        state.codeTail = '{';
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += ch;
        state.inTemplateBody = false;
        state.lastNonWs = ch;
        state.codeTail = `${state.codeTail}${ch}`.slice(-32);
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      out += src.slice(i);
      break;
    }
    if (ch === '/' && src[i + 1] === '*') {
      out += '/*';
      state.inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      state.quote = ch;
      state.esc = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      state.inTemplateBody = true;
      state.esc = false;
      out += ch;
      i += 1;
      continue;
    }
    if (state.templateExprDepths.length > 0) {
      if (ch === '{') {
        state.templateExprDepths[state.templateExprDepths.length - 1] += 1;
        out += ch;
        state.lastNonWs = ch;
        state.codeTail = `${state.codeTail}${ch}`.slice(-32);
        i += 1;
        continue;
      }
      if (ch === '}') {
        const topIdx = state.templateExprDepths.length - 1;
        if (state.templateExprDepths[topIdx] === 0) {
          state.templateExprDepths.pop();
          state.inTemplateBody = true;
          out += ch;
          i += 1;
          continue;
        }
        state.templateExprDepths[topIdx] -= 1;
        out += ch;
        state.lastNonWs = ch;
        state.codeTail = `${state.codeTail}${ch}`.slice(-32);
        i += 1;
        continue;
      }
    }
    if (ch === '/') {
      const tail = state.codeTail;
      const isUrlScheme = /https?:$/.test(tail);
      const canRegex = !isUrlScheme && (!state.lastNonWs || '=(,:!&|?+~^;{}['.includes(state.lastNonWs) || /\b(?:return|throw|case|in|of|typeof|delete|void|else)\s*$/.test(tail));
      if (canRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        let closeIdx = -1;
        while (j < src.length) {
          const rc = src[j];
          if (rc === '\\' && j + 1 < src.length) {
            j += 2;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            closeIdx = j;
            j += 1;
            while (j < src.length && /[dgimsuvy]/.test(src[j])) j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          const body = src.slice(i + 1, closeIdx);
          const flags = src.slice(closeIdx + 1, j);
          const nextAfterFlags = src[j] || '';
          const hasTrailingFlags = flags.length > 0 && !/[A-Za-z0-9_$/]/.test(nextAfterFlags);
          const looksLikeUnixPath = /^(?:Users|home|private|var|etc|opt|root)\b/.test(body) && !hasTrailingFlags;
          if (!looksLikeUnixPath) {
            out += ' '.repeat(j - i);
            state.lastNonWs = '/';
            state.codeTail = `${state.codeTail}/`.slice(-32);
            i = j;
            continue;
          }
        }
      }
    }
    out += ch;
    if (!/\s/.test(ch)) state.lastNonWs = ch;
    state.codeTail = `${state.codeTail}${ch}`.slice(-32);
    i += 1;
  }
  advanceJsMaskEmptyLine(state);
  return out;
}

function realpathSafe(p) {
  const resolved = path.resolve(p);
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
}

function runCmdSafe(bin, args, cwd, timeoutMs = 8000, opts = {}) {
  const { trim = true, maxBuffer = 32 * 1024 * 1024 } = opts && typeof opts === 'object' ? opts : {};
  try {
    const out = execFileSync(bin, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer,
      windowsHide: true,
    });
    return { ok: true, stdout: trim ? String(out || '').trim() : String(out || ''), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: trim ? String(err?.stdout || '').trim() : String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || '').trim(),
    };
  }
}

function collectFilesToAudit(rootDir, stagedOnly = false) {
  const canonicalRoot = realpathSafe(rootDir);
  const hasGitDir = fs.existsSync(path.join(canonicalRoot, '.git'));
  const isGitRepo = hasGitDir || runCmdSafe('git', ['rev-parse', '--is-inside-work-tree'], canonicalRoot).ok;
  if (isGitRepo) {
    const topRes = runCmdSafe('git', ['rev-parse', '--show-toplevel'], canonicalRoot);
    const gitTopLevel = topRes.ok && topRes.stdout ? realpathSafe(topRes.stdout) : canonicalRoot;
    const prefixRes = runCmdSafe('git', ['rev-parse', '--show-prefix'], canonicalRoot, 8000, { trim: false });
    let repoRelPrefix = '';
    if (prefixRes.ok && prefixRes.stdout) {
      repoRelPrefix = toPosix(prefixRes.stdout.replace(/[\r\n]+$/, '')).replace(/^\.\//, '').replace(/\/+$/, '');
    }
    if (!repoRelPrefix) {
      const relPrefixRaw = toPosix(path.relative(gitTopLevel, canonicalRoot)).replace(/^\.\//, '').replace(/\/+$/, '');
      if (relPrefixRaw && relPrefixRaw !== '.' && !relPrefixRaw.startsWith('..')) {
        repoRelPrefix = relPrefixRaw;
      }
    }
    const args = stagedOnly
      ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--relative', '-z']
      : ['ls-files', '-z'];
    const res = runCmdSafe('git', args, canonicalRoot, 8000, { trim: false });
    if (res.ok) {
      const files = res.stdout.split('\0').filter(Boolean).map(toPosix);
      if (!stagedOnly) {
        // Also include untracked non-ignored files so newly created files are audited pre-commit
        const untracked = runCmdSafe('git', ['ls-files', '--others', '--exclude-standard', '-z'], canonicalRoot, 8000, { trim: false });
        if (untracked.ok && untracked.stdout) {
          for (const u of untracked.stdout.split('\0').filter(Boolean).map(toPosix)) {
            if (!files.includes(u)) files.push(u);
          }
        }
      }
      return { isGit: true, files, stagedError: '', gitTopLevel, repoRelPrefix };
    }
    if (stagedOnly) {
      return { isGit: false, files: [], stagedError: res.stderr || 'Failed to read staged files from Git index', gitTopLevel, repoRelPrefix };
    }
  } else if (stagedOnly) {
    return { isGit: false, files: [], stagedError: 'Target directory is not a Git repository (--staged requires Git index)' };
  }
  // Fallback walker for non-git directories
  const files = [];
  const skipDirs = new Set(['.git', 'node_modules', '.cache', 'dist', 'build']);
  function walk(dir) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) walk(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        files.push(toPosix(path.relative(rootDir, path.join(dir, ent.name))));
      }
    }
  }
  walk(rootDir);
  return { isGit: false, files, stagedError: '' };
}

function chunkAuditLine(line, chunkSize = 8192, overlap = 256) {
  if (line.length <= chunkSize) return [{ text: line, offset: 0 }];
  const chunks = [];
  const step = chunkSize - overlap;
  for (let off = 0; off < line.length; off += step) {
    chunks.push({ text: line.slice(off, off + chunkSize), offset: off });
    if (off + chunkSize >= line.length) break;
  }
  return chunks;
}

const UNIX_PATH_LEADING_DELIM_RE = /[\s"'`(=:]/;

/**
 * Scans a single text file for machine fingerprints (OS user paths, hostnames, LAN IPs).
 */
export function scanTextForFingerprints(text, relPath, {
  currentUsername = '',
  currentHostname = '',
} = {}) {
  const findings = [];
  const rawText = String(text || '');
  const lines = rawText.split(/\r?\n/);
  const isTestFile = isTestOrFixtureFile(relPath);
  const canMaskRegex = isJsOrTsFile(relPath) && rawText.includes('/');
  const jsMaskState = canMaskRegex ? createJsRegexMaskState() : null;
  const normUser = String(currentUsername || '').trim().toLowerCase();
  const normHost = String(currentHostname || '').trim().toLowerCase();
  const checkHost = normHost.length >= 5 && !GENERIC_HOSTNAMES.has(normHost);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) {
      if (jsMaskState) advanceJsMaskEmptyLine(jsMaskState);
      continue;
    }
    const lineNum = i + 1;
    const seenOffsets = new Set();
    const maskedLine = canMaskRegex ? maskRegexLiteralsInLine(line, jsMaskState) : line;
    const maskedChunks = maskedLine !== line ? chunkAuditLine(maskedLine) : null;

    const rawChunks = chunkAuditLine(line);
    for (let ci = 0; ci < rawChunks.length; ci += 1) {
      const { text: chunk, offset } = rawChunks[ci];
      const maskedChunk = maskedChunks ? (maskedChunks[ci]?.text ?? chunk) : chunk;
      const hasMoreLine = offset + chunk.length < line.length;

      // 1. Windows absolute user paths: C:\Users\<name>
      WIN_USER_PATH_RE.lastIndex = 0;
      let m;
      while ((m = WIN_USER_PATH_RE.exec(chunk)) !== null) {
        if (hasMoreLine && m.index + m[0].length >= chunk.length) continue;
        if (offset > 0 && m.index === 0 && /\w/.test(line[offset - 1])) continue;
        const userSeg = m[2];
        const matchesCurrentUser = normUser.length >= 3 && normalizeUserSegment(userSeg).toLowerCase() === normUser;
        const absPos = offset + m.index;
        if (seenOffsets.has(`win:${absPos}`)) continue;
        if (matchesCurrentUser) {
          seenOffsets.add(`win:${absPos}`);
          findings.push({
            severity: 'error',
            category: 'privacy',
            ruleId: 'machine_user_path',
            file: relPath,
            line: lineNum,
            message: `Current OS username leaked in Windows path: ${m[1]}${userSeg}`,
          });
        }
      }
      if (!isTestFile) {
        WIN_USER_PATH_RE.lastIndex = 0;
        while ((m = WIN_USER_PATH_RE.exec(maskedChunk)) !== null) {
          if (hasMoreLine && m.index + m[0].length >= maskedChunk.length) continue;
          if (offset > 0 && m.index === 0 && /\w/.test(maskedLine[offset - 1])) continue;
          const userSeg = m[2];
          const absPos = offset + m.index;
          if (seenOffsets.has(`win:${absPos}`) || isPlaceholderUser(userSeg)) continue;
          seenOffsets.add(`win:${absPos}`);
          findings.push({
            severity: 'error',
            category: 'privacy',
            ruleId: 'abs_home_path',
            file: relPath,
            line: lineNum,
            message: `Absolute Windows user path detected: ${m[1]}${userSeg}`,
          });
        }
      }

      // 2. Unix absolute home paths: /Users/<name> or /home/<name>
      UNIX_HOME_PATH_RE.lastIndex = 0;
      while ((m = UNIX_HOME_PATH_RE.exec(chunk)) !== null) {
        if (hasMoreLine && m.index + m[0].length >= chunk.length) continue;
        const startsAtSlash = m[0].startsWith('/');
        if (
          offset > 0
          && m.index === 0
          && startsAtSlash
          && !UNIX_PATH_LEADING_DELIM_RE.test(line[offset - 1])
          && !/\bfile:\/\/$/i.test(line.slice(Math.max(0, offset - 8), offset))
        ) continue;
        const userSeg = m[2];
        const matchesCurrentUser = normUser.length >= 3 && normalizeUserSegment(userSeg).toLowerCase() === normUser;
        const prefixLen = m[0].length - m[1].length - m[2].length;
        const absPos = offset + m.index + prefixLen;
        if (seenOffsets.has(`unix:${absPos}`)) continue;
        if (matchesCurrentUser) {
          seenOffsets.add(`unix:${absPos}`);
          findings.push({
            severity: 'error',
            category: 'privacy',
            ruleId: 'machine_user_path',
            file: relPath,
            line: lineNum,
            message: `Current OS username leaked in home path: ${m[1]}${userSeg}`,
          });
        }
      }
      if (!isTestFile) {
        UNIX_HOME_PATH_RE.lastIndex = 0;
        while ((m = UNIX_HOME_PATH_RE.exec(maskedChunk)) !== null) {
          if (hasMoreLine && m.index + m[0].length >= maskedChunk.length) continue;
          const startsAtSlash = m[0].startsWith('/');
          if (
            offset > 0
            && m.index === 0
            && startsAtSlash
            && !UNIX_PATH_LEADING_DELIM_RE.test(maskedLine[offset - 1])
            && !/\bfile:\/\/$/i.test(maskedLine.slice(Math.max(0, offset - 8), offset))
          ) continue;
          const userSeg = m[2];
          const prefixLen = m[0].length - m[1].length - m[2].length;
          const absPos = offset + m.index + prefixLen;
          if (seenOffsets.has(`unix:${absPos}`) || isPlaceholderUser(userSeg)) continue;
          seenOffsets.add(`unix:${absPos}`);
          findings.push({
            severity: 'error',
            category: 'privacy',
            ruleId: 'abs_home_path',
            file: relPath,
            line: lineNum,
            message: `Absolute Unix home path detected: ${m[1]}${userSeg}`,
          });
        }
      }

      // 3. Machine hostname in non-test config/docs
      if (checkHost && !isTestFile) {
        const lowerChunk = chunk.toLowerCase();
        let searchFrom = 0;
        let hostIdx;
        while ((hostIdx = lowerChunk.indexOf(normHost, searchFrom)) !== -1) {
          searchFrom = hostIdx + normHost.length;
          if (hasMoreLine && hostIdx + normHost.length >= chunk.length) continue;
          const absPos = offset + hostIdx;
          if (seenOffsets.has(`host:${absPos}`)) continue;
          const prev = absPos > 0 ? line[absPos - 1] : ' ';
          const next = absPos + normHost.length < line.length ? line[absPos + normHost.length] : ' ';
          if (!/[a-z0-9_-]/i.test(prev) && !/[a-z0-9_-]/i.test(next)) {
            seenOffsets.add(`host:${absPos}`);
            findings.push({
              severity: 'warn',
              category: 'privacy',
              ruleId: 'machine_hostname',
              file: relPath,
              line: lineNum,
              message: `Local machine hostname detected ("${currentHostname}")`,
            });
            break;
          }
        }
      }

      // 4. Private LAN IPs in non-test files (skip loopback 127.0.0.1 and RFC 5737 doc ranges)
      if (!isTestFile) {
        LAN_IP_RE.lastIndex = 0;
        while ((m = LAN_IP_RE.exec(maskedChunk)) !== null) {
          if (hasMoreLine && m.index + m[0].length >= maskedChunk.length) continue;
          if (offset > 0 && m.index === 0 && /\w/.test(maskedLine[offset - 1])) continue;
          const absPos = offset + m.index;
          if (seenOffsets.has(`lan:${absPos}`)) continue;
          seenOffsets.add(`lan:${absPos}`);
          findings.push({
            severity: 'warn',
            category: 'privacy',
            ruleId: 'lan_ip',
            file: relPath,
            line: lineNum,
            message: `Private LAN IP address detected: ${m[0]}`,
          });
        }
      }
    }
  }
  return findings;
}

/**
 * Scans text for unredacted API keys, GitHub tokens, AWS keys, and private key blocks.
 */
export function scanTextForSecrets(text, relPath) {
  const findings = [];
  const rawText = String(text || '');
  const lines = rawText.split(/\r?\n/);
  const isTestFile = isTestOrFixtureFile(relPath);
  const canMaskRegex = isJsOrTsFile(relPath) && rawText.includes('/');
  const jsMaskState = canMaskRegex ? createJsRegexMaskState() : null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) {
      if (jsMaskState) advanceJsMaskEmptyLine(jsMaskState);
      continue;
    }
    const seenOffsets = new Set();
    const scanLine = canMaskRegex ? maskRegexLiteralsInLine(line, jsMaskState) : line;
    for (const { text: chunk, offset } of chunkAuditLine(scanLine)) {
      const hasMoreLine = offset + chunk.length < scanLine.length;
      for (const rule of SECRET_RULES) {
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(chunk)) !== null) {
          if (hasMoreLine && m.index + m[0].length >= chunk.length) continue;
          if (offset > 0 && m.index === 0 && rule.id !== 'private_key' && /\w/.test(scanLine[offset - 1])) continue;
          const absPos = offset + m.index;
          const dedupKey = `${rule.id}:${absPos}`;
          if (seenOffsets.has(dedupKey)) continue;
          const hit = m[0];
          if (isMaskedOrPlaceholderToken(hit)) continue;
          // Skip synthetic test fixtures only if explicitly marked as fake/mock on the same line
          if (isTestFile && /(?:mock|fake|fixture|dummy|test_token|synthetic)/i.test(chunk)) continue;
          seenOffsets.add(dedupKey);
          const preview = hit.length > 12 ? `${hit.slice(0, 6)}...${hit.slice(-4)}` : '***';
          findings.push({
            severity: 'error',
            category: 'privacy',
            ruleId: `secret_${rule.id}`,
            file: relPath,
            line: i + 1,
            message: `Potential ${rule.label} exposed (${preview})`,
          });
        }
      }
    }
  }
  return findings;
}

/**
 * Validates relative Markdown links in README.md / CHANGELOG.md exist on disk.
 */
export function checkMarkdownLinks(text, relPath, rootDir, opts = {}) {
  const findings = [];
  const absRoot = path.resolve(rootDir);
  const baseDir = path.dirname(path.join(absRoot, relPath));
  const pathExists = typeof opts?.pathExists === 'function' ? opts.pathExists : null;
  const lines = stripBom(text).split(/\r?\n/);
  let fenceChar = '';
  let fenceLen = 0;
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!fenceChar) {
      const openMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1];
        const rest = openMatch[2] || '';
        // Single-line fenced snippet like ```code``` must not invert fence state
        if (!(marker[0] === '`' && rest.includes(marker))) {
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
        continue;
      }
    } else {
      const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const cleanLine = line.replace(/(`+)[^\n]*?\1/g, '');
    linkRe.lastIndex = 0;
    let m;
    while ((m = linkRe.exec(cleanLine)) !== null) {
      const target = m[1].trim();
      const isWinDrivePath = /^[a-z]:[\\/]/i.test(target);
      if (
        !target
        || target.startsWith('#')
        || (!isWinDrivePath && /^[a-z][a-z0-9+.-]+:/i.test(target))
        || target.startsWith('//')
      ) {
        continue;
      }
      const rawPath = target.split('#')[0].split('?')[0];
      let cleanPath = rawPath;
      try {
        cleanPath = decodeURIComponent(rawPath);
      } catch {
        cleanPath = rawPath;
      }
      if (!cleanPath) continue;
      const absTarget = cleanPath.startsWith('/')
        ? path.resolve(absRoot, cleanPath.replace(/^\/+/, ''))
        : path.resolve(baseDir, cleanPath);
      const relFromRoot = path.relative(absRoot, absTarget);
      const escapesRepo = isWinDrivePath
        || relFromRoot === '..'
        || relFromRoot.startsWith(`..${path.sep}`)
        || path.isAbsolute(relFromRoot);
      const targetExists = !escapesRepo && (pathExists ? pathExists(toPosix(relFromRoot)) : fs.existsSync(absTarget));
      if (escapesRepo || !targetExists) {
        findings.push({
          severity: 'warn',
          category: 'docs',
          ruleId: 'broken_md_link',
          file: relPath,
          line: i + 1,
          message: escapesRepo
            ? `Markdown link escapes repository root: "${target}"`
            : `Broken relative Markdown link: "${target}"`,
        });
      }
    }
  }
  return findings;
}

function formatReadError(err) {
  const stderr = err?.stderr ? String(err.stderr).trim() : '';
  if (stderr) return stderr;
  return err?.message || String(err);
}

function parseGitLsFilesEntry(stdout = '') {
  const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
  const entries = [];
  for (const ln of lines) {
    const metaPart = ln.split('\t')[0] || '';
    const parts = metaPart.trim().split(/\s+/);
    const mode = parts[0] || '';
    const oid = parts[1] || '';
    const stage = parts[2] || '';
    if (mode && /^[0-9a-f]{40,64}$/i.test(oid)) {
      entries.push({ mode, oid, stage });
    }
  }
  return entries.find((e) => e.stage === '0') || entries[0] || null;
}

function safeReadGitIndexTextFile(gitCwd, repoRelPrefix, relPath) {
  const cleanRel = toPosix(relPath).replace(/^\.\//, '');
  const indexSpec = repoRelPrefix ? `${repoRelPrefix}/${cleanRel}` : cleanRel;
  const lsRes = runCmdSafe('git', ['--literal-pathspecs', 'ls-files', '-s', '--', indexSpec], gitCwd);
  if (!lsRes.ok) {
    return { exists: true, ok: false, text: '', error: lsRes.stderr || 'Failed to inspect Git index entry' };
  }
  if (!lsRes.stdout) {
    return { exists: false, ok: false, text: '', error: '' };
  }
  const entry = parseGitLsFilesEntry(lsRes.stdout);
  if (!entry) {
    return { exists: true, ok: false, text: '', error: 'Malformed Git index entry' };
  }
  if (entry.mode !== '100644' && entry.mode !== '100755') {
    return { exists: true, ok: false, text: '', error: 'Path is not a regular file in Git index' };
  }
  try {
    const buf = execFileSync('git', ['cat-file', 'blob', entry.oid], {
      cwd: gitCwd,
      maxBuffer: MAX_TEXT_SCAN_BYTES + 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8000,
      windowsHide: true,
    });
    return { exists: true, ok: true, text: stripBom(buf.toString('utf8')), error: '' };
  } catch (err) {
    return { exists: true, ok: false, text: '', error: formatReadError(err) };
  }
}

function createGitIndexContext(absRoot, gitCwd, repoRelPrefix) {
  const canonicalRoot = realpathSafe(absRoot);
  const idxRes = runCmdSafe('git', ['ls-files', '-z'], canonicalRoot, 8000, { trim: false });
  let indexFiles = null;
  let pathExists = null;
  if (idxRes.ok) {
    indexFiles = new Set(idxRes.stdout.split('\0').filter(Boolean).map(toPosix));
    const indexDirs = new Set();
    for (const fileRel of indexFiles) {
      let dir = path.posix.dirname(fileRel);
      while (dir && dir !== '.' && !indexDirs.has(dir)) {
        indexDirs.add(dir);
        dir = path.posix.dirname(dir);
      }
    }
    pathExists = (relPosix) => {
      const clean = toPosix(relPosix).replace(/^\.\//, '').replace(/\/+$/, '');
      if (!clean || clean === '.') return true;
      return indexFiles.has(clean) || indexDirs.has(clean);
    };
  }
  return {
    readTextFile: (relPath) => safeReadGitIndexTextFile(gitCwd, repoRelPrefix, relPath),
    indexFiles,
    pathExists,
  };
}

/**
 * Checks template hygiene for Antigravity plugin router-state.json when present.
 */
function checkRouterStateTemplate(rootDir, opts = {}) {
  const findings = [];
  const readTextFile = typeof opts?.readTextFile === 'function'
    ? opts.readTextFile
    : (relPath) => safeReadRegularTextFile(path.join(rootDir, relPath));
  const pluginRead = readTextFile('plugin.json');
  const stateRead = readTextFile('router-state.json');
  if (!pluginRead.exists || !stateRead.exists) return findings;
  if (!stateRead.ok) {
    findings.push({
      severity: 'error',
      category: 'metadata',
      ruleId: 'unreadable_file',
      file: 'router-state.json',
      line: 1,
      message: `Cannot read router-state.json: ${stateRead.error}`,
    });
    return findings;
  }

  try {
    const state = JSON.parse(stateRead.text);
    if (state.hardwareProfiled === true) {
      findings.push({
        severity: 'error',
        category: 'privacy',
        ruleId: 'dirty_router_state',
        file: 'router-state.json',
        line: 1,
        message: 'Template router-state.json has hardwareProfiled=true (personal machine state leaked)',
      });
    }
    if (state.onboardingCompleted === true) {
      findings.push({
        severity: 'error',
        category: 'privacy',
        ruleId: 'dirty_router_state',
        file: 'router-state.json',
        line: 1,
        message: 'Template router-state.json has onboardingCompleted=true (should be false in repo template)',
      });
    }
    if (typeof state.gpuModelsDir === 'string' && state.gpuModelsDir.trim() !== '') {
      findings.push({
        severity: 'error',
        category: 'privacy',
        ruleId: 'dirty_router_state',
        file: 'router-state.json',
        line: 1,
        message: `Template router-state.json has non-empty gpuModelsDir ("${state.gpuModelsDir}")`,
      });
    }
    if (typeof state.gpuOllamaDir === 'string' && state.gpuOllamaDir.trim() !== '') {
      findings.push({
        severity: 'error',
        category: 'privacy',
        ruleId: 'dirty_router_state',
        file: 'router-state.json',
        line: 1,
        message: `Template router-state.json has non-empty gpuOllamaDir ("${state.gpuOllamaDir}")`,
      });
    }
    if (state.gpuEnabled === true) {
      findings.push({
        severity: 'warn',
        category: 'privacy',
        ruleId: 'router_state_gpu_enabled',
        file: 'router-state.json',
        line: 1,
        message: 'Template router-state.json has gpuEnabled=true (defaults should be portable)',
      });
    }
  } catch (err) {
    findings.push({
      severity: 'error',
      category: 'metadata',
      ruleId: 'invalid_json',
      file: 'router-state.json',
      line: 1,
      message: `Invalid JSON in router-state.json: ${err.message}`,
    });
  }
  return findings;
}

function safeReadRegularTextFile(absPath) {
  try {
    if (!fs.existsSync(absPath)) return { exists: false, ok: false, text: '', error: '' };
    const st = fs.statSync(absPath);
    if (!st.isFile()) return { exists: true, ok: false, text: '', error: 'Path is not a regular file (EISDIR)' };
    return { exists: true, ok: true, text: stripBom(fs.readFileSync(absPath, 'utf8')), error: '' };
  } catch (err) {
    return { exists: true, ok: false, text: '', error: err?.message || String(err) };
  }
}

/**
 * Verifies version parity, docs counts, release manifests, and Markdown links.
 */
export function checkVersionAndDocsParity(rootDir, opts = {}) {
  const findings = [];
  const meta = {
    packageVersion: null,
    pluginVersion: null,
    skillsCount: 0,
    testsCount: 0,
  };

  const readTextFile = typeof opts?.readTextFile === 'function'
    ? opts.readTextFile
    : (relPath) => safeReadRegularTextFile(path.join(rootDir, relPath));
  const indexFiles = opts?.indexFiles instanceof Set ? opts.indexFiles : null;
  const linkOpts = typeof opts?.pathExists === 'function' ? { pathExists: opts.pathExists } : {};

  const pkgRead = readTextFile('package.json');
  if (pkgRead.exists) {
    if (!pkgRead.ok) {
      findings.push({
        severity: 'error',
        category: 'metadata',
        ruleId: 'unreadable_file',
        file: 'package.json',
        line: 1,
        message: `Cannot read package.json: ${pkgRead.error}`,
      });
    } else {
      try {
        const pkg = JSON.parse(pkgRead.text);
        if (typeof pkg.version === 'string') meta.packageVersion = pkg.version.trim();
      } catch (err) {
        findings.push({
          severity: 'error',
          category: 'metadata',
          ruleId: 'invalid_json',
          file: 'package.json',
          line: 1,
          message: `Invalid JSON in package.json: ${err.message}`,
        });
      }
    }
  }

  const pluginRead = readTextFile('plugin.json');
  if (pluginRead.exists) {
    if (!pluginRead.ok) {
      findings.push({
        severity: 'error',
        category: 'metadata',
        ruleId: 'unreadable_file',
        file: 'plugin.json',
        line: 1,
        message: `Cannot read plugin.json: ${pluginRead.error}`,
      });
    } else {
      try {
        const plugin = JSON.parse(pluginRead.text);
        if (typeof plugin.version === 'string') meta.pluginVersion = plugin.version.trim();
      } catch (err) {
        findings.push({
          severity: 'error',
          category: 'metadata',
          ruleId: 'invalid_json',
          file: 'plugin.json',
          line: 1,
          message: `Invalid JSON in plugin.json: ${err.message}`,
        });
      }
    }
  }

  const canonicalVersion = meta.packageVersion || meta.pluginVersion;

  if (meta.packageVersion && meta.pluginVersion && meta.packageVersion !== meta.pluginVersion) {
    findings.push({
      severity: 'error',
      category: 'metadata',
      ruleId: 'version_mismatch',
      file: 'plugin.json',
      line: 1,
      message: `Version mismatch: package.json=${meta.packageVersion} vs plugin.json=${meta.pluginVersion}`,
    });
  }

  // Count actual skills and test suites (from Git index when stagedOnly, else working tree)
  if (indexFiles) {
    const skillNames = new Set();
    let testCount = 0;
    for (const fileRel of indexFiles) {
      const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(fileRel);
      if (skillMatch) skillNames.add(skillMatch[1]);
      if (/^tests\/[^/]+\.test\.[cm]?[jt]sx?$/.test(fileRel)) testCount += 1;
    }
    meta.skillsCount = skillNames.size;
    meta.testsCount = testCount;
  } else {
    const skillsDir = path.join(rootDir, 'skills');
    if (fs.existsSync(skillsDir)) {
      try {
        meta.skillsCount = fs.readdirSync(skillsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && fs.existsSync(path.join(skillsDir, d.name, 'SKILL.md')))
          .length;
      } catch {}
    }

    const testsDir = path.join(rootDir, 'tests');
    if (fs.existsSync(testsDir)) {
      try {
        meta.testsCount = fs.readdirSync(testsDir, { withFileTypes: true })
          .filter((d) => d.isFile() && /\.test\.[cm]?[jt]sx?$/.test(d.name))
          .length;
      } catch {}
    }
  }

  const readmeRead = readTextFile('README.md');
  if (readmeRead.exists && !readmeRead.ok) {
    findings.push({
      severity: 'warn',
      category: 'docs',
      ruleId: 'unreadable_file',
      file: 'README.md',
      line: 1,
      message: `Cannot read README.md: ${readmeRead.error}`,
    });
  } else if (readmeRead.ok) {
    const readme = readmeRead.text;
    findings.push(...checkMarkdownLinks(readme, 'README.md', rootDir, linkOpts));

    if (canonicalVersion) {
      const firstH1 = findFirstMarkdownH1(readme);
      const headerMatch = firstH1
        ? /\bv(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![0-9A-Za-z+-])/.exec(firstH1.text)
        : null;
      if (headerMatch && headerMatch[1] !== canonicalVersion) {
        findings.push({
          severity: 'error',
          category: 'docs',
          ruleId: 'readme_version_mismatch',
          file: 'README.md',
          line: firstH1.line,
          message: `README.md title version v${headerMatch[1]} does not match v${canonicalVersion}`,
        });
      }
      const setupMatch = /Setup\.exe|(\bv\d+\.\d+\.\d+\.zip\b)/i.test(readme)
        ? /The-Tunnel-v(\d+\.\d+\.\d+)(?:-Setup\.exe|\.zip)/g
        : null;
      if (setupMatch) {
        let m;
        while ((m = setupMatch.exec(readme)) !== null) {
          if (m[1] !== canonicalVersion) {
            findings.push({
              severity: 'warn',
              category: 'docs',
              ruleId: 'readme_installer_version_mismatch',
              file: 'README.md',
              line: 1,
              message: `README.md installer reference v${m[1]} differs from v${canonicalVersion}`,
            });
            break;
          }
        }
      }
    }

    if (meta.skillsCount > 0) {
      const skillCountMatch = /\b(\d+)\s+built-in(?:\s+specialized|\s+domain)?\s+skills\b/i.exec(readme);
      if (skillCountMatch && Number(skillCountMatch[1]) !== meta.skillsCount) {
        findings.push({
          severity: 'warn',
          category: 'docs',
          ruleId: 'readme_count_mismatch',
          file: 'README.md',
          line: 1,
          message: `README.md says ${skillCountMatch[1]} built-in skills, but skills/ has ${meta.skillsCount}`,
        });
      }
    }

    if (meta.testsCount > 0) {
      const testCountMatch = /\b(\d+)\s+automated\s+test\s+suites\b/i.exec(readme);
      if (testCountMatch && Number(testCountMatch[1]) !== meta.testsCount) {
        findings.push({
          severity: 'warn',
          category: 'docs',
          ruleId: 'readme_count_mismatch',
          file: 'README.md',
          line: 1,
          message: `README.md says ${testCountMatch[1]} automated test suites, but tests/ has ${meta.testsCount}`,
        });
      }
    }
  }

  for (const chRel of ['CHANGELOG.md', 'CHANGELOG.ru.md']) {
    const chRead = readTextFile(chRel);
    if (!chRead.exists) continue;
    if (!chRead.ok) {
      findings.push({
        severity: 'warn',
        category: 'docs',
        ruleId: 'unreadable_file',
        file: chRel,
        line: 1,
        message: `Cannot read ${chRel}: ${chRead.error}`,
      });
      continue;
    }
    const changelog = chRead.text;
    findings.push(...checkMarkdownLinks(changelog, chRel, rootDir, linkOpts));
    if (canonicalVersion) {
      const escaped = escapeRegExp(canonicalVersion);
      const cleanChangelog = stripMarkdownFencedBlocks(changelog);
      const hasSection = new RegExp(`^##\\s+(?:\\[v?${escaped}\\]|v?${escaped})(?=$|[\\s\\])—–:|,(])`, 'm').test(cleanChangelog);
      if (!hasSection) {
        findings.push({
          severity: 'warn',
          category: 'docs',
          ruleId: 'changelog_version_missing',
          file: chRel,
          line: 1,
          message: `${chRel} has no section for version ${canonicalVersion}`,
        });
      }
    }
  }

  if (canonicalVersion) {
    const bannerRead = readTextFile('assets/banner.svg');
    if (bannerRead.exists && !bannerRead.ok) {
      findings.push({
        severity: 'warn',
        category: 'docs',
        ruleId: 'unreadable_file',
        file: 'assets/banner.svg',
        line: 1,
        message: `Cannot read assets/banner.svg: ${bannerRead.error}`,
      });
    } else if (bannerRead.ok) {
      const svg = bannerRead.text;
      const verMatches = svg.match(/\bv\d+\.\d+\.\d+\b/g) || [];
      if (verMatches.length > 0 && !verMatches.includes(`v${canonicalVersion}`)) {
        findings.push({
          severity: 'warn',
          category: 'docs',
          ruleId: 'banner_version_mismatch',
          file: 'assets/banner.svg',
          line: 1,
          message: `assets/banner.svg lists ${verMatches[0]} instead of v${canonicalVersion}`,
        });
      }
    }
  }

  for (const mfRel of ['release-manifest.json', 'releases/release-manifest.json']) {
    const mfRead = readTextFile(mfRel);
    if (!mfRead.exists) continue;
    if (!mfRead.ok) {
      findings.push({
        severity: 'warn',
        category: 'metadata',
        ruleId: 'unreadable_file',
        file: mfRel,
        line: 1,
        message: `Cannot read ${mfRel}: ${mfRead.error}`,
      });
      continue;
    }
    try {
      const mf = JSON.parse(mfRead.text);
      const mfVer = typeof mf?.version === 'string' ? mf.version.trim() : '';
      if (mfVer && canonicalVersion && mfVer !== canonicalVersion) {
        findings.push({
          severity: 'warn',
          category: 'metadata',
          ruleId: 'release_manifest_version_mismatch',
          file: mfRel,
          line: 1,
          message: `${mfRel} version is ${mfVer}, while package/plugin version is ${canonicalVersion}`,
        });
      }
    } catch (err) {
      findings.push({
        severity: 'error',
        category: 'metadata',
        ruleId: 'invalid_json',
        file: mfRel,
        line: 1,
        message: `Invalid JSON in ${mfRel}: ${err.message}`,
      });
    }
  }

  return { findings, meta };
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripMarkdownFencedBlocks(text) {
  const lines = stripBom(text).split(/\r?\n/);
  const out = [];
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!fenceChar) {
      const openMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1];
        const rest = openMatch[2] || '';
        if (!(marker[0] === '`' && rest.includes(marker))) {
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function findFirstMarkdownH1(text) {
  const strippedLines = stripMarkdownFencedBlocks(text).split('\n');
  for (let i = 0; i < strippedLines.length; i += 1) {
    const m = /^#\s+(.*)$/.exec(strippedLines[i]);
    if (m) return { line: i + 1, text: m[1] };
  }
  return null;
}

function sanitizeGitRemoteUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return { url: raw, hasCredentials: false };

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      const parsed = new URL(raw);
      const isPlainSshUser = parsed.protocol === 'ssh:' && !parsed.password;
      const hasCredentials = Boolean(parsed.password || (parsed.username && !isPlainSshUser));
      if (!hasCredentials) return { url: raw, hasCredentials: false };
      parsed.username = '';
      parsed.password = '';
      return { url: parsed.toString(), hasCredentials: true };
    } catch {
      const schemeAuthRe = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s]+)@/;
      const m = schemeAuthRe.exec(raw);
      if (!m) return { url: raw, hasCredentials: false };
      const scheme = m[1].toLowerCase();
      const userinfo = m[2];
      if (scheme === 'ssh://' && !userinfo.includes(':')) {
        return { url: raw, hasCredentials: false };
      }
      return { url: raw.replace(schemeAuthRe, '$1***@'), hasCredentials: true };
    }
  }

  // SCP-style SSH URL with embedded password: user:pass@host:org/repo.git (never flags normal git@host:org/repo.git)
  const scpPassRe = /^([^/\s:@]+):([^/\s@]+)@([^/\s:]+:.*)$/;
  if (scpPassRe.test(raw)) {
    return { url: raw.replace(scpPassRe, '***@$3'), hasCredentials: true };
  }

  return { url: raw, hasCredentials: false };
}

/**
 * Optional remote check against origin branch and GitHub Releases via git/gh.
 */
function checkRemoteSync(rootDir, canonicalVersion) {
  const findings = [];
  const gitDir = realpathSafe(rootDir);
  const remoteInfo = {
    originUrl: null,
    ahead: 0,
    behind: 0,
    uncommittedCount: 0,
    latestReleaseTag: null,
  };

  const originRes = runCmdSafe('git', ['remote', 'get-url', 'origin'], gitDir);
  if (originRes.ok) {
    const sanitized = sanitizeGitRemoteUrl(originRes.stdout);
    remoteInfo.originUrl = sanitized.url;
    if (sanitized.hasCredentials) {
      findings.push({
        severity: 'warn',
        category: 'privacy',
        ruleId: 'remote_origin_credentials',
        file: '.git/config',
        line: 1,
        message: 'Git remote "origin" URL contains embedded credentials (redacted from report)',
      });
    }
  } else {
    findings.push({
      severity: 'warn',
      category: 'remote',
      ruleId: 'no_git_origin',
      file: '.git/config',
      line: 1,
      message: 'No git "origin" remote configured',
    });
    return { findings, remoteInfo };
  }

  const statusRes = runCmdSafe('git', ['status', '--porcelain'], gitDir, 8000, { trim: false });
  if (statusRes.ok && statusRes.stdout.trim()) {
    const lines = statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
    remoteInfo.uncommittedCount = lines.length;
    findings.push({
      severity: 'warn',
      category: 'remote',
      ruleId: 'uncommitted_changes',
      file: '.',
      line: 1,
      message: `${lines.length} uncommitted file(s) in working tree`,
    });
  }

  const abRes = runCmdSafe('git', ['rev-list', '--left-right', '--count', 'HEAD...@{u}'], gitDir);
  if (abRes.ok && abRes.stdout) {
    const [ahead, behind] = abRes.stdout.split(/\s+/).map(Number);
    remoteInfo.ahead = Number.isFinite(ahead) ? ahead : 0;
    remoteInfo.behind = Number.isFinite(behind) ? behind : 0;
    if (remoteInfo.behind > 0) {
      findings.push({
        severity: 'warn',
        category: 'remote',
        ruleId: 'branch_behind_remote',
        file: '.',
        line: 1,
        message: `Local branch is behind upstream by ${remoteInfo.behind} commit(s)`,
      });
    }
    if (remoteInfo.ahead > 0) {
      findings.push({
        severity: 'warn',
        category: 'remote',
        ruleId: 'branch_ahead_remote',
        file: '.',
        line: 1,
        message: `Local branch is ahead of upstream by ${remoteInfo.ahead} unpushed commit(s)`,
      });
    }
  }

  const ghRes = runCmdSafe('gh', ['release', 'list', '--limit', '1', '--json', 'tagName'], gitDir, 10000);
  if (ghRes.ok && ghRes.stdout) {
    try {
      const arr = JSON.parse(ghRes.stdout);
      if (Array.isArray(arr) && arr[0]?.tagName) {
        remoteInfo.latestReleaseTag = arr[0].tagName;
        if (canonicalVersion && arr[0].tagName !== `v${canonicalVersion}`) {
          findings.push({
            severity: 'warn',
            category: 'remote',
            ruleId: 'github_release_version_drift',
            file: 'package.json',
            line: 1,
            message: `Latest GitHub Release is ${arr[0].tagName}, while local version is v${canonicalVersion}`,
          });
        }
      }
    } catch {}
  }

  return { findings, remoteInfo };
}

/**
 * Main entry point: runs all 3 audit gates (Privacy/Fingerprints, GitHub Rules, Metadata/Docs).
 */
export function auditGithubPublish({
  rootDir = process.cwd(),
  stagedOnly = false,
  checkRemote = false,
  strict = false,
  currentUsername = '',
  currentHostname = '',
} = {}) {
  const absRoot = path.resolve(rootDir);
  let rootIsDir = false;
  try {
    rootIsDir = fs.existsSync(absRoot) && fs.statSync(absRoot).isDirectory();
  } catch {}
  if (!rootIsDir) {
    const errFinding = {
      severity: 'error',
      category: 'github_rules',
      ruleId: 'root_not_found',
      file: '.',
      line: 1,
      message: `Target root directory does not exist or is not a directory: ${absRoot}`,
    };
    return {
      ok: false,
      grade: 'F',
      score: 0,
      strict,
      rootDir: absRoot,
      scannedFiles: 0,
      errorsCount: 1,
      warningsCount: 0,
      errors: [errFinding],
      warnings: [],
      metadata: { packageVersion: null, pluginVersion: null, skillsCount: 0, testsCount: 0 },
      remote: null,
    };
  }
  let resolvedUser = currentUsername;
  if (!resolvedUser) {
    try {
      resolvedUser = os.userInfo().username || '';
    } catch {
      resolvedUser = process.env.USERNAME || process.env.USER || '';
    }
  }
  const resolvedHost = currentHostname || os.hostname() || '';

  const allFindings = [];
  const { isGit, files, stagedError, gitTopLevel, repoRelPrefix } = collectFilesToAudit(absRoot, stagedOnly);
  if (stagedOnly && stagedError) {
    allFindings.push({
      severity: 'error',
      category: 'github_rules',
      ruleId: 'gh_staged_git_error',
      file: '.',
      line: 1,
      message: stagedError,
    });
  }

  // Gate 2a: Required repository hygiene files
  if (!stagedOnly) {
    if (!fs.existsSync(path.join(absRoot, 'LICENSE')) && !fs.existsSync(path.join(absRoot, 'LICENSE.md'))) {
      allFindings.push({
        severity: 'warn',
        category: 'github_rules',
        ruleId: 'gh_missing_license',
        file: 'LICENSE',
        line: 1,
        message: 'Repository is missing a LICENSE file',
      });
    }
    if (!fs.existsSync(path.join(absRoot, '.gitignore'))) {
      allFindings.push({
        severity: 'warn',
        category: 'github_rules',
        ruleId: 'gh_missing_gitignore',
        file: '.gitignore',
        line: 1,
        message: 'Repository is missing a .gitignore file',
      });
    }
    if (!fs.existsSync(path.join(absRoot, 'README.md'))) {
      allFindings.push({
        severity: 'warn',
        category: 'docs',
        ruleId: 'gh_missing_readme',
        file: 'README.md',
        line: 1,
        message: 'Repository is missing a README.md file',
      });
    }
  }

  let scannedFiles = 0;
  const gitCwd = gitTopLevel || absRoot;
  for (const relPath of files) {
    let fileSize = 0;
    let stagedBlobOid = '';
    const indexSpec = repoRelPrefix ? `${repoRelPrefix}/${relPath}` : relPath;
    if (stagedOnly && isGit) {
      const lsRes = runCmdSafe('git', ['--literal-pathspecs', 'ls-files', '-s', '--', indexSpec], gitCwd);
      if (!lsRes.ok || !lsRes.stdout) {
        allFindings.push({
          severity: 'error',
          category: 'privacy',
          ruleId: 'unreadable_file',
          file: relPath,
          line: 1,
          message: `Cannot inspect staged Git index entry for ${relPath}: ${lsRes.stderr || 'missing index entry'}`,
        });
        continue;
      }
      const entry = parseGitLsFilesEntry(lsRes.stdout);
      if (!entry) {
        allFindings.push({
          severity: 'error',
          category: 'privacy',
          ruleId: 'unreadable_file',
          file: relPath,
          line: 1,
          message: `Cannot parse staged Git index entry for ${relPath}`,
        });
        continue;
      }
      if (entry.mode !== '100644' && entry.mode !== '100755') continue; // skip submodules/symlinks
      stagedBlobOid = entry.oid;
      const szRes = runCmdSafe('git', ['cat-file', '-s', stagedBlobOid], gitCwd);
      fileSize = Number(szRes.stdout);
      if (!szRes.ok || !Number.isFinite(fileSize)) {
        allFindings.push({
          severity: 'error',
          category: 'privacy',
          ruleId: 'unreadable_file',
          file: relPath,
          line: 1,
          message: `Cannot read staged blob size for ${relPath}: ${szRes.stderr || 'invalid blob size'}`,
        });
        continue;
      }
    } else {
      const absPath = path.join(absRoot, relPath);
      let stat;
      try {
        stat = fs.lstatSync(absPath);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        allFindings.push({
          severity: 'error',
          category: 'privacy',
          ruleId: 'unreadable_file',
          file: relPath,
          line: 1,
          message: `Cannot stat ${relPath} for privacy/secret scan: ${formatReadError(err)}`,
        });
        continue;
      }
      if (!stat.isFile()) continue;
      fileSize = stat.size;
    }

    const base = path.basename(relPath);
    const ext = path.extname(relPath).toLowerCase();

    // Gate 2b: GitHub blob size limits
    if (fileSize > GH_MAX_BYTES) {
      allFindings.push({
        severity: 'error',
        category: 'github_rules',
        ruleId: 'gh_file_over_100mb',
        file: relPath,
        line: 1,
        message: `File exceeds GitHub 100 MB hard limit (${(fileSize / MB).toFixed(1)} MB)`,
      });
    } else if (fileSize > GH_WARN_BYTES) {
      allFindings.push({
        severity: 'warn',
        category: 'github_rules',
        ruleId: 'gh_file_over_50mb',
        file: relPath,
        line: 1,
        message: `File exceeds GitHub 50 MB recommended limit (${(fileSize / MB).toFixed(1)} MB)`,
      });
    }

    // Gate 2c: Forbidden tracked secret/cache/junk files
    if (!ALLOWED_ENV_EXAMPLES.test(base) && FORBIDDEN_SECRET_FILES.some((re) => re.test(base))) {
      allFindings.push({
        severity: 'error',
        category: 'github_rules',
        ruleId: 'gh_forbidden_secret_file',
        file: relPath,
        line: 1,
        message: `Sensitive/secret file should not be published to GitHub: ${relPath}`,
      });
    }
    if (FORBIDDEN_CACHE_PREFIXES.some((prefix) => relPath.startsWith(prefix) || relPath.includes(`/${prefix}`))) {
      allFindings.push({
        severity: 'error',
        category: 'github_rules',
        ruleId: 'gh_forbidden_cache_dir',
        file: relPath,
        line: 1,
        message: `Build/cache/dependency artifact should not be tracked in Git: ${relPath}`,
      });
    }
    if (JUNK_BASENAMES.has(base)) {
      allFindings.push({
        severity: 'warn',
        category: 'github_rules',
        ruleId: 'gh_os_junk_file',
        file: relPath,
        line: 1,
        message: `OS metadata junk file tracked in repo: ${relPath}`,
      });
    }

    // Gate 1: Text content scan for fingerprints & secrets
    if (BINARY_EXTS.has(ext) || fileSize > MAX_TEXT_SCAN_BYTES) {
      scannedFiles += 1;
      continue;
    }
    let text = '';
    try {
      const buf = stagedOnly && isGit
        ? execFileSync('git', ['cat-file', 'blob', stagedBlobOid], {
            cwd: gitCwd,
            maxBuffer: MAX_TEXT_SCAN_BYTES + 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 8000,
            windowsHide: true,
          })
        : fs.readFileSync(path.join(absRoot, relPath));
      scannedFiles += 1;
      if (buf.includes(0)) continue; // skip binary content
      text = buf.toString('utf8');
    } catch (err) {
      allFindings.push({
        severity: 'error',
        category: 'privacy',
        ruleId: 'unreadable_file',
        file: relPath,
        line: 1,
        message: `Cannot read ${relPath} for privacy/secret scan: ${formatReadError(err)}`,
      });
      continue;
    }

    allFindings.push(
      ...scanTextForFingerprints(text, relPath, {
        currentUsername: resolvedUser,
        currentHostname: resolvedHost,
      }),
    );
    allFindings.push(...scanTextForSecrets(text, relPath));
  }

  let meta = {
    packageVersion: null,
    pluginVersion: null,
    skillsCount: 0,
    testsCount: 0,
  };
  if (!stagedOnly || isGit) {
    const gateOpts = stagedOnly && isGit
      ? createGitIndexContext(absRoot, gitCwd, repoRelPrefix)
      : {};

    // Gate 1b: Antigravity plugin template hygiene
    allFindings.push(...checkRouterStateTemplate(absRoot, gateOpts));

    // Gate 3: Metadata & documentation parity
    const parity = checkVersionAndDocsParity(absRoot, gateOpts);
    allFindings.push(...parity.findings);
    meta = parity.meta;
  }

  // Optional Gate 3b: Remote GitHub sync
  let remoteInfo = null;
  if (checkRemote && isGit) {
    const remoteRes = checkRemoteSync(absRoot, meta.packageVersion || meta.pluginVersion);
    allFindings.push(...remoteRes.findings);
    remoteInfo = remoteRes.remoteInfo;
  }

  const errors = allFindings.filter((f) => f.severity === 'error');
  const warnings = allFindings.filter((f) => f.severity === 'warn');
  const score = Math.max(0, 100 - errors.length * 25 - warnings.length * 5);
  const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'F';
  const ok = strict ? (errors.length === 0 && warnings.length === 0) : errors.length === 0;

  return {
    ok,
    grade,
    score,
    strict,
    rootDir: absRoot,
    scannedFiles,
    errorsCount: errors.length,
    warningsCount: warnings.length,
    errors,
    warnings,
    metadata: meta,
    remote: remoteInfo,
  };
}

export function formatAuditReport(result) {
  const lines = [];
  const badge = result.ok ? 'PASS' : 'BLOCKED';
  lines.push(
    `[GitHub Publish Guard] ${badge} | Grade ${result.grade} (${result.score}/100) | Files: ${result.scannedFiles} | Errors: ${result.errorsCount} | Warnings: ${result.warningsCount}`,
  );
  if (result.metadata?.packageVersion) {
    lines.push(
      `  Metadata: v${result.metadata.packageVersion}${result.metadata.pluginVersion ? ` (plugin: v${result.metadata.pluginVersion})` : ''} | skills: ${result.metadata.skillsCount} | tests: ${result.metadata.testsCount}`,
    );
  }
  if (result.remote) {
    lines.push(
      `  Remote: ahead=${result.remote.ahead}, behind=${result.remote.behind}, uncommitted=${result.remote.uncommittedCount}, latestRelease=${result.remote.latestReleaseTag || 'none'}`,
    );
  }
  for (const err of result.errors) {
    lines.push(`  [ERROR ${err.ruleId}] ${err.file}:${err.line} — ${err.message}`);
  }
  for (const warn of result.warnings) {
    lines.push(`  [WARN  ${warn.ruleId}] ${warn.file}:${warn.line} — ${warn.message}`);
  }
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    stagedOnly: false,
    checkRemote: false,
    strict: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--root=')) {
      const v = a.slice('--root='.length);
      if (!v) opts.invalidRootArg = true;
      else opts.rootDir = v;
    } else if (a === '--root') {
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        opts.rootDir = argv[++i];
      } else {
        opts.invalidRootArg = true;
      }
    } else if (a === '--staged') {
      opts.stagedOnly = true;
    } else if (a === '--remote') {
      opts.checkRemote = true;
    } else if (a === '--strict') {
      opts.strict = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node audit-github-publish.mjs [--root <dir>] [--staged] [--remote] [--strict] [--json]');
    process.exit(0);
  }
  if (opts.invalidRootArg) {
    const msg = 'Missing directory value for --root';
    console.log(opts.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
    process.exit(1);
  }
  const result = auditGithubPublish(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatAuditReport(result));
  }
  process.exit(result.ok ? 0 : 1);
}
