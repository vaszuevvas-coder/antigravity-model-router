/**
 * @file lsp-bridge.mjs
 * @description Live Language Server Protocol (LSP) multiplexer over stdio JSON-RPC 2.0.
 * Zero external dependencies. Supports TypeScript/JS, Python (pyright/pylsp), Go (gopls), Rust (rust-analyzer).
 * Provides <60ms cached/live diagnostics for PostToolUse, exact references/definitions/hover, and code actions.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkFileSecurity } from './security-guard.mjs';

const DEFAULT_IDLE_UNLOAD_MS = 10 * 60 * 1000;
const DEFAULT_INIT_TIMEOUT_MS = 10 * 1000;
const DISCOVERY_CACHE_TTL_MS = 30 * 1000;
const MAX_OPEN_DOCS = 128;
const MAX_HEADER_BUFFER_BYTES = 256 * 1024;
const HEADER_DELIM_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const HEADER_DELIM_LF = Buffer.from('\n\n', 'ascii');
const ACTIVE_LSP_PROCS = new Set();
let _lspExitHookRegistered = false;

function registerLspProcessForExitCleanup(proc) {
  if (!proc) return;
  ACTIVE_LSP_PROCS.add(proc);
  if (!_lspExitHookRegistered) {
    _lspExitHookRegistered = true;
    process.once('exit', () => {
      for (const p of ACTIVE_LSP_PROCS) {
        try {
          if (p && !p.killed && p.exitCode === null && p.signalCode === null) {
            p.kill();
          }
        } catch {}
      }
      ACTIVE_LSP_PROCS.clear();
    });
  }
}

function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

function asStr(val, fallback = '') {
  if (typeof val === 'string') return val;
  if (val === null || val === undefined) return fallback;
  return String(val);
}

function clampNum(val, min, max, fallback) {
  if (val === null || val === undefined || typeof val === 'boolean') return fallback;
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseOptionalColdStartBudget(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return 0;
  if (typeof val === 'string' && val.trim() === '') return 0;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return clampNum(n, 15, 30_000, 0);
}

function isExistingFile(filePath = '') {
  if (!filePath) return false;
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sha1Short(text = '') {
  return createHash('sha1').update(asStr(text), 'utf8').digest('hex');
}

function normalizeUriKey(uri = '') {
  const s = asStr(uri).trim();
  if (!s) return '';
  const decodedDrive = s.replace(/^file:\/\/\/([a-z])(?:%3a|:)/i, (_, d) => `file:///${d.toLowerCase()}:`);
  if (process.platform === 'win32' && /^file:\/\//i.test(decodedDrive)) {
    try {
      return pathToFileURL(fileURLToPath(decodedDrive)).href.toLowerCase();
    } catch {
      return decodedDrive.toLowerCase();
    }
  }
  return decodedDrive;
}

function filePathToUri(absPath) {
  try {
    return pathToFileURL(resolve(asStr(absPath))).href;
  } catch {
    return '';
  }
}

function uriToRelPath(wsRoot, uri) {
  try {
    const abs = fileURLToPath(asStr(uri));
    const rel = relative(resolve(asStr(wsRoot || process.cwd())), abs).replace(/\\/g, '/');
    return rel || abs.replace(/\\/g, '/');
  } catch {
    return asStr(uri);
  }
}

/**
 * Encodes a JSON-RPC 2.0 message using LSP Content-Length framing in UTF-8 bytes.
 * @param {object} payload
 * @returns {Buffer}
 */
export function encodeLspMessage(payload) {
  const safePayload = asObj(payload);
  const bodyBuf = Buffer.from(JSON.stringify(safePayload), 'utf8');
  const headerBuf = Buffer.from(`Content-Length: ${bodyBuf.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([headerBuf, bodyBuf]);
}

/**
 * Stateful byte-accurate LSP Content-Length frame decoder.
 * Handles coalesced packets and split UTF-8 multi-byte chunks cleanly.
 */
export class LspFrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (chunk === null || chunk === undefined) return [];
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(asStr(chunk), 'utf8');
    if (buf.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);

    const messages = [];
    while (this.buffer.length > 0) {
      const crlfIdx = this.buffer.indexOf(HEADER_DELIM_CRLF);
      const lfIdx = this.buffer.indexOf(HEADER_DELIM_LF);
      let sepIdx = -1;
      let sepLen = 0;
      if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
        sepIdx = crlfIdx;
        sepLen = 4;
      } else if (lfIdx !== -1) {
        sepIdx = lfIdx;
        sepLen = 2;
      }
      if (sepIdx === -1) {
        if (this.buffer.length > MAX_HEADER_BUFFER_BYTES) {
          // Bound memory on non-LSP stdout noise while preserving any partial header or split \r\n\r\n boundary
          const tailStart = Math.max(0, this.buffer.length - 1024);
          const tailStr = this.buffer.subarray(tailStart).toString('ascii');
          const clMatch = /content-length\s*:/i.exec(tailStr);
          const keepFrom = clMatch ? (tailStart + clMatch.index) : (this.buffer.length - 3);
          this.buffer = Buffer.from(this.buffer.subarray(keepFrom));
        }
        break;
      }

      const headerStr = this.buffer.subarray(0, sepIdx).toString('ascii');
      const lenMatch = /content-length:\s*(\d+)/i.exec(headerStr);
      const bodyStart = sepIdx + sepLen;
      if (!lenMatch) {
        // Skip malformed header block cleanly
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }

      const contentLength = Number(lenMatch[1]);
      if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > 32 * 1024 * 1024) {
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }

      if (this.buffer.length < bodyStart + contentLength) {
        break;
      }

      const bodySlice = this.buffer.subarray(bodyStart, bodyStart + contentLength);
      const nextOffset = bodyStart + contentLength;
      this.buffer = nextOffset >= this.buffer.length
        ? Buffer.alloc(0)
        : Buffer.from(this.buffer.subarray(nextOffset));

      try {
        const parsed = JSON.parse(bodySlice.toString('utf8'));
        if (parsed && typeof parsed === 'object') {
          messages.push(parsed);
        }
      } catch {}
    }

    return messages;
  }

  reset() {
    this.buffer = Buffer.alloc(0);
  }
}

/**
 * Detects language group and LSP languageId from file path extension.
 * @param {string} filePath
 * @returns {{ langGroup: string, languageId: string } | null}
 */
export function detectLanguageForFile(filePath = '') {
  const clean = asStr(filePath).trim();
  if (!clean) return null;
  const ext = extname(clean).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return { langGroup: 'tsserver', languageId: 'typescript' };
    case '.tsx':
      return { langGroup: 'tsserver', languageId: 'typescriptreact' };
    case '.js':
    case '.mjs':
    case '.cjs':
      return { langGroup: 'tsserver', languageId: 'javascript' };
    case '.jsx':
      return { langGroup: 'tsserver', languageId: 'javascriptreact' };
    case '.py':
      return { langGroup: 'python', languageId: 'python' };
    case '.go':
      return { langGroup: 'go', languageId: 'go' };
    case '.rs':
      return { langGroup: 'rust', languageId: 'rust' };
    default:
      return null;
  }
}

function findExecutableInPath(names = []) {
  const pathEnv = asStr(process.env.PATH || process.env.Path || '');
  if (!pathEnv) return '';
  const dirs = pathEnv
    .split(delimiter)
    .map((d) => d.trim().replace(/^"+|"+$/g, '').trim())
    .filter(Boolean);
  const isWin = process.platform === 'win32';
  const defaultExts = isWin ? ['.exe', '.cmd', '.bat'] : [''];

  for (const dir of dirs) {
    for (const base of names) {
      const exts = isWin && /\.(?:exe|cmd|bat|com)$/i.test(base) ? [''] : defaultExts;
      for (const ext of exts) {
        const candidate = join(dir, `${base}${ext}`);
        try {
          if (existsSync(candidate) && statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {}
      }
    }
  }
  return '';
}

function resolveNodeModuleBinScript(startDir, pkgName, binName = '') {
  let cur = resolve(asStr(startDir || process.cwd()));
  for (let depth = 0; depth < 6; depth++) {
    const pkgDir = join(cur, 'node_modules', pkgName);
    const pkgJsonPath = join(pkgDir, 'package.json');
    if (existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
        let binRel = '';
        if (typeof pkg.bin === 'string') {
          binRel = pkg.bin;
        } else if (pkg.bin && typeof pkg.bin === 'object') {
          binRel = pkg.bin[binName] || pkg.bin[pkgName] || Object.values(pkg.bin)[0] || '';
        }
        if (binRel) {
          const absPkgDir = resolve(pkgDir);
          const fullBin = resolve(absPkgDir, binRel);
          const relBin = relative(absPkgDir, fullBin);
          if (!relBin || relBin.startsWith('..') || isAbsolute(relBin)) {
            return '';
          }
          if (existsSync(fullBin)) {
            try {
              const realPkg = realpathSync(absPkgDir);
              const realBin = realpathSync(fullBin);
              const realRel = relative(realPkg, realBin);
              if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
                return '';
              }
              return realBin;
            } catch {
              return '';
            }
          }
        }
      } catch {}
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return '';
}

function resolveCmdWrapperToNodeScript(cmdPath) {
  const clean = asStr(cmdPath).trim().replace(/^"+|"+$/g, '');
  if (!clean || !/\.(?:cmd|bat)$/i.test(clean)) return '';
  try {
    const raw = readFileSync(clean, 'utf8');
    const baseDir = dirname(clean);
    // Match npm/pnpm .cmd wrapper targets relative to %~dp0 or %dp0% (quoted, semi-quoted, or unquoted)
    const relPatterns = [
      /"(?:%~dp0|%dp0%)[\\/]*([^"\r\n]+\.(?:mjs|cjs|js))"/gi,
      /(?:^|[\s&|])"?(?:%~dp0|%dp0%)"?[\\/]*([^\s"&|\r\n]+\.(?:mjs|cjs|js))(?=$|[\s&|])/gim,
    ];
    for (const re of relPatterns) {
      for (const match of raw.matchAll(re)) {
        if (!match[1]) continue;
        const relPart = match[1].replace(/^[\\/]+/, '').replace(/\\/g, '/');
        const candidate = resolve(baseDir, relPart);
        if (isExistingFile(candidate)) return candidate;
      }
    }
    for (const match of raw.matchAll(/"((?:[A-Za-z]:[\\/]|\\\\)[^"\r\n]+\.(?:mjs|cjs|js))"/gi)) {
      if (!match[1]) continue;
      const candidate = resolve(match[1]);
      if (isExistingFile(candidate)) return candidate;
    }
  } catch {}
  return '';
}

function findTs7ExeInPackageDir(tsPkgDir) {
  if (!tsPkgDir || !isExistingFile(join(tsPkgDir, 'package.json'))) return '';
  if (!isExistingFile(join(tsPkgDir, 'lib', 'getExePath.js'))) return '';
  if (isExistingFile(join(tsPkgDir, 'lib', 'tsserver.js'))) return '';
  const platPkg = `typescript-${process.platform}-${process.arch}`;
  const exeName = process.platform === 'win32' ? 'tsc.exe' : 'tsc';
  const searchDirs = [tsPkgDir];
  try {
    const realDir = realpathSync(tsPkgDir);
    if (realDir && realDir !== tsPkgDir) searchDirs.unshift(realDir);
  } catch {}
  for (const startDir of searchDirs) {
    let cur = resolve(startDir);
    for (let depth = 0; depth < 6; depth++) {
      if (process.platform === 'win32' && dirname(cur) === cur) {
        const relRoot = relative(join(cur, 'node_modules'), resolve(startDir));
        if (relRoot.startsWith('..') || isAbsolute(relRoot)) break;
      }
      const candidate = join(cur, 'node_modules', '@typescript', platPkg, 'lib', exeName);
      if (isExistingFile(candidate)) return candidate;
      const parent = dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }
  return '';
}

function resolveTsPkgDirFromTscBin(tscBin = '') {
  const clean = asStr(tscBin).trim().replace(/^"+|"+$/g, '');
  if (!clean) return '';
  if (/\.(?:cmd|bat)$/i.test(clean)) {
    try {
      const raw = readFileSync(clean, 'utf8');
      const m = /"(?:%~dp0|%dp0%)[\\/]*([^"\r\n]+?[\\/]typescript[\\/]bin[\\/]tsc(?:\.js|\.mjs)?)"/i.exec(raw);
      if (m && m[1]) {
        const binFull = resolve(dirname(clean), m[1].replace(/^[\\/]+/, '').replace(/\\/g, '/'));
        const pkgDir = dirname(dirname(binFull));
        if (isExistingFile(join(pkgDir, 'package.json'))) return pkgDir;
      }
    } catch {}
    const siblingPkg = join(dirname(clean), 'node_modules', 'typescript');
    if (isExistingFile(join(siblingPkg, 'package.json'))) return siblingPkg;
    return '';
  }
  try {
    const realBin = realpathSync(clean);
    const pkgDir = dirname(dirname(realBin));
    if (isExistingFile(join(pkgDir, 'package.json'))) return pkgDir;
  } catch {}
  return '';
}

function hasLegacyTsserverJs(absRoot, hintPath = '') {
  let cur = resolve(asStr(absRoot || process.cwd()));
  for (let depth = 0; depth < 6; depth++) {
    if (isExistingFile(join(cur, 'node_modules', 'typescript', 'lib', 'tsserver.js'))) return true;
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  if (hintPath) {
    let hintDir = dirname(resolve(asStr(hintPath)));
    for (let depth = 0; depth < 4; depth++) {
      if (isExistingFile(join(hintDir, 'node_modules', 'typescript', 'lib', 'tsserver.js'))) return true;
      const parent = dirname(hintDir);
      if (!parent || parent === hintDir) break;
      hintDir = parent;
    }
  }
  return false;
}

function resolveNativeTs7LspCommand(absRoot, { includePath = true } = {}) {
  let cur = resolve(asStr(absRoot || process.cwd()));
  for (let depth = 0; depth < 6; depth++) {
    const exe = findTs7ExeInPackageDir(join(cur, 'node_modules', 'typescript'));
    if (exe) {
      return {
        available: true,
        serverName: 'typescript-native-lsp',
        command: exe,
        args: ['--lsp', '--stdio'],
        shell: false,
      };
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  if (includePath) {
    const tscBin = findExecutableInPath(['tsc']);
    if (tscBin) {
      const pkgDir = resolveTsPkgDirFromTscBin(tscBin);
      const exe = findTs7ExeInPackageDir(pkgDir);
      if (exe) {
        return {
          available: true,
          serverName: 'typescript-native-lsp',
          command: exe,
          args: ['--lsp', '--stdio'],
          shell: false,
        };
      }
    }
  }
  return null;
}

/**
 * Resolves an installed LSP server executable + args for a workspace and language group.
 * @param {string} langGroup
 * @param {string} wsRoot
 * @param {object} [opts={}]
 * @returns {{ available: boolean, serverName: string, command: string, args: string[], shell?: boolean } | null}
 */
export function resolveLspServerCommand(langGroup = '', wsRoot = '', opts = {}) {
  const safeOpts = asObj(opts);
  const group = asStr(langGroup).trim().toLowerCase();
  const absRoot = wsRoot ? resolve(asStr(wsRoot)) : process.cwd();
  if (!group) return null;

  const override = safeOpts.serverCmdOverride;
  if (typeof override === 'function') {
    const custom = override(group, absRoot);
    if (custom === false || (custom && custom.available === false)) return null;
    if (custom && custom.command) {
      return {
        available: true,
        serverName: asStr(custom.serverName || group),
        command: asStr(custom.command),
        args: Array.isArray(custom.args) ? custom.args.map(String) : [],
        shell: Boolean(custom.shell),
        env: asObj(custom.env),
      };
    }
  } else if (override && typeof override === 'object') {
    const custom = Object.hasOwn(override, group)
      ? override[group]
      : (Object.hasOwn(override, 'default') ? override.default : undefined);
    if (custom === false || (custom && custom.available === false)) return null;
    if (custom && custom.command) {
      return {
        available: true,
        serverName: asStr(custom.serverName || group),
        command: asStr(custom.command),
        args: Array.isArray(custom.args) ? custom.args.map(String) : [],
        shell: Boolean(custom.shell),
        env: asObj(custom.env),
      };
    }
  }

  if (group === 'tsserver') {
    const jsEntry = resolveNodeModuleBinScript(absRoot, 'typescript-language-server', 'typescript-language-server');
    const localTs7 = resolveNativeTs7LspCommand(absRoot, { includePath: false });
    if (jsEntry && (hasLegacyTsserverJs(absRoot, jsEntry) || !localTs7)) {
      return {
        available: true,
        serverName: 'typescript-language-server',
        command: process.execPath,
        args: [jsEntry, '--stdio'],
        shell: false,
      };
    }
    if (localTs7) return localTs7;
    const binPath = findExecutableInPath(['typescript-language-server']);
    if (binPath) {
      const nodeScript = resolveCmdWrapperToNodeScript(binPath);
      if (!hasLegacyTsserverJs(absRoot, nodeScript || binPath)) {
        const globalTs7 = resolveNativeTs7LspCommand(absRoot, { includePath: true });
        if (globalTs7) return globalTs7;
      }
      if (nodeScript) {
        return {
          available: true,
          serverName: 'typescript-language-server',
          command: process.execPath,
          args: [nodeScript, '--stdio'],
          shell: false,
        };
      }
      return {
        available: true,
        serverName: 'typescript-language-server',
        command: binPath,
        args: ['--stdio'],
        shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binPath),
      };
    }
    const pathTs7 = resolveNativeTs7LspCommand(absRoot, { includePath: true });
    if (pathTs7) return pathTs7;
    return null;
  }

  if (group === 'python') {
    const venvCandidates = process.platform === 'win32'
      ? [join(absRoot, '.venv', 'Scripts', 'pyright-langserver.exe'), join(absRoot, 'venv', 'Scripts', 'pyright-langserver.exe')]
      : [join(absRoot, '.venv', 'bin', 'pyright-langserver'), join(absRoot, 'venv', 'bin', 'pyright-langserver')];
    for (const c of venvCandidates) {
      if (existsSync(c)) {
        return { available: true, serverName: 'pyright-langserver', command: c, args: ['--stdio'], shell: false };
      }
    }
    const pyrightBin = findExecutableInPath(['pyright-langserver']);
    if (pyrightBin) {
      const nodeScript = resolveCmdWrapperToNodeScript(pyrightBin);
      if (nodeScript) {
        return { available: true, serverName: 'pyright-langserver', command: process.execPath, args: [nodeScript, '--stdio'], shell: false };
      }
      return {
        available: true,
        serverName: 'pyright-langserver',
        command: pyrightBin,
        args: ['--stdio'],
        shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(pyrightBin),
      };
    }
    const pylspBin = findExecutableInPath(['pylsp']);
    if (pylspBin) {
      return {
        available: true,
        serverName: 'pylsp',
        command: pylspBin,
        args: [],
        shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(pylspBin),
      };
    }
    return null;
  }

  if (group === 'go') {
    const goplsBin = findExecutableInPath(['gopls']);
    return goplsBin
      ? {
          available: true,
          serverName: 'gopls',
          command: goplsBin,
          args: [],
          shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(goplsBin),
        }
      : null;
  }

  if (group === 'rust') {
    const raBin = findExecutableInPath(['rust-analyzer']);
    return raBin
      ? {
          available: true,
          serverName: 'rust-analyzer',
          command: raBin,
          args: [],
          shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(raBin),
        }
      : null;
  }

  return null;
}

/**
 * Applies LSP WorkspaceEdit or TextEdit[] to an in-memory UTF-8 document string.
 * @param {string} originalText
 * @param {object|Array} workspaceEdit
 * @param {string} [targetUri='']
 * @returns {{ ok: boolean, text: string, editsApplied: number }}
 */
export function applyWorkspaceEditToText(originalText = '', workspaceEdit = null, targetUri = '') {
  const text = asStr(originalText);
  if (!workspaceEdit || (typeof workspaceEdit !== 'object' && !Array.isArray(workspaceEdit))) {
    return { ok: false, text, editsApplied: 0 };
  }

  const targetNorm = normalizeUriKey(targetUri);
  let edits = [];

  if (Array.isArray(workspaceEdit)) {
    edits = workspaceEdit;
  } else if (Array.isArray(workspaceEdit.documentChanges)) {
    for (const docChange of workspaceEdit.documentChanges) {
      if (!docChange || typeof docChange !== 'object') continue;
      const docUri = docChange.textDocument?.uri || '';
      if (!targetNorm || !docUri || normalizeUriKey(docUri) === targetNorm) {
        if (Array.isArray(docChange.edits)) edits.push(...docChange.edits);
      }
    }
  } else if (workspaceEdit.changes && typeof workspaceEdit.changes === 'object') {
    for (const [uri, list] of Object.entries(workspaceEdit.changes)) {
      if (!Array.isArray(list)) continue;
      if (!targetNorm || normalizeUriKey(uri) === targetNorm) {
        edits.push(...list);
      }
    }
  }

  const validEdits = edits.filter(
    (e) => e && e.range && e.range.start && e.range.end && typeof e.newText === 'string'
  );
  if (validEdits.length === 0) {
    return { ok: false, text, editsApplied: 0 };
  }

  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const posToOffset = (pos) => {
    const rawLine = Number(pos?.line);
    if (Number.isFinite(rawLine) && rawLine >= lineStarts.length) {
      return text.length;
    }
    const line = clampNum(pos?.line, 0, Math.max(0, lineStarts.length - 1), 0);
    const char = clampNum(pos?.character, 0, 100_000, 0);
    const lineStart = lineStarts[line] ?? text.length;
    const nextLineStart = line + 1 < lineStarts.length ? lineStarts[line + 1] : text.length;
    const maxLineEnd = nextLineStart > lineStart && text[nextLineStart - 1] === '\n'
      ? (nextLineStart - 1 > lineStart && text[nextLineStart - 2] === '\r' ? nextLineStart - 2 : nextLineStart - 1)
      : nextLineStart;
    return Math.min(maxLineEnd, lineStart + char);
  };

  const indexed = validEdits
    .map((e, idx) => ({
      idx,
      start: posToOffset(e.range.start),
      end: posToOffset(e.range.end),
      newText: e.newText,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end || b.idx - a.idx);

  let out = text;
  for (const ed of indexed) {
    const s = Math.max(0, Math.min(ed.start, out.length));
    const e = Math.max(s, Math.min(ed.end, out.length));
    out = out.slice(0, s) + ed.newText + out.slice(e);
  }

  return { ok: true, text: out, editsApplied: indexed.length };
}

function formatHoverContents(contents) {
  if (!contents) return '';
  if (typeof contents === 'string') return contents.trim();
  if (Array.isArray(contents)) {
    return contents.map(formatHoverContents).filter(Boolean).join('\n');
  }
  if (typeof contents === 'object') {
    if (typeof contents.value === 'string') return contents.value.trim();
  }
  return '';
}

function normalizeLocations(wsRoot, rawLocs) {
  const arr = Array.isArray(rawLocs) ? rawLocs : (rawLocs ? [rawLocs] : []);
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const uri = item.uri || item.targetUri || '';
    const range = item.range || item.targetSelectionRange || item.targetRange || null;
    if (!uri || !range?.start) continue;
    out.push({
      file: uriToRelPath(wsRoot, uri),
      uri,
      line: clampNum(range.start.line, 0, 1_000_000, 0) + 1,
      character: clampNum(range.start.character, 0, 100_000, 0) + 1,
    });
  }
  return out;
}

class LspSession {
  constructor({ wsRoot, langGroup, serverCmd, idleUnloadMs, initTimeoutMs, spawnFn, onDispose }) {
    this.wsRoot = resolve(wsRoot);
    this.rootUri = filePathToUri(this.wsRoot);
    this.langGroup = langGroup;
    this.serverName = serverCmd.serverName;
    this.serverCmd = serverCmd;
    this.idleUnloadMs = Math.max(500, Number(idleUnloadMs) || DEFAULT_IDLE_UNLOAD_MS);
    this.hasCustomInitTimeout = initTimeoutMs !== undefined && initTimeoutMs !== null;
    this.initTimeoutMs = clampNum(initTimeoutMs, 200, 60_000, DEFAULT_INIT_TIMEOUT_MS);
    this.spawnFn = typeof spawnFn === 'function' ? spawnFn : spawn;
    this.onDispose = typeof onDispose === 'function' ? onDispose : () => {};

    this.proc = null;
    this.decoder = new LspFrameDecoder();
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.openDocs = new Map(); // normUri -> { uri, languageId, version, sha1, text, diagnostics, updatedAt }
    this.unopenedDiagnostics = new Map(); // normUri -> { uri, diagnostics, updatedAt }
    this.diagWaiters = new Map(); // normUri -> Array<{ resolve, timer }>
    this.initPromise = null;
    this.shutdownPromise = null;
    this.initialized = false;
    this.serverCapabilities = {};
    this.disposed = false;
    this.shuttingDown = false;
    this.lastActivityAt = Date.now();
    this.idleTimer = null;
    this._exitedProcs = new WeakSet();
    this._killedTreeProcs = new WeakSet();
    this._touchIdle();
  }

  _touchIdle() {
    this.lastActivityAt = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.disposed || this.shuttingDown) return;
    this.idleTimer = setTimeout(() => {
      this.shutdown().catch(() => {});
    }, this.idleUnloadMs);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  _killProcTree(proc) {
    if (!proc) return;
    const isRealChild = typeof proc.spawnfile === 'string' || Array.isArray(proc.spawnargs);
    const hasValidPid = Number.isInteger(proc.pid) && proc.pid > 0;
    if (isRealChild && !hasValidPid) return;
    const isAlive = () => !proc.killed && !this._exitedProcs.has(proc) && proc.exitCode == null && proc.signalCode == null;
    if (!isAlive()) return;

    if (process.platform === 'win32' && proc.pid) {
      if (this._killedTreeProcs.has(proc)) return;
      this._killedTreeProcs.add(proc);
      let fallbackDone = false;
      const fallbackKill = () => {
        if (fallbackDone) return;
        fallbackDone = true;
        try { if (isAlive()) proc.kill(); } catch {}
      };
      try {
        const killer = this.spawnFn('taskkill', ['/pid', String(proc.pid), '/t', '/f'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        if (killer) {
          try { killer.on?.('error', fallbackKill); } catch {}
          try {
            killer.once?.('exit', (code) => {
              if (code !== 0) fallbackKill();
            });
          } catch {}
          if (typeof killer.unref === 'function') killer.unref();
          return;
        }
      } catch {}
      fallbackKill();
      return;
    }

    try { if (isAlive()) proc.kill(); } catch {}
  }

  _terminateProc(proc) {
    if (!proc) return;
    ACTIVE_LSP_PROCS.delete(proc);
    const noop = () => {};
    try { proc.stdin?.removeAllListeners?.(); } catch {}
    try { proc.stdout?.removeAllListeners?.(); } catch {}
    try { proc.stderr?.removeAllListeners?.(); } catch {}
    try { proc.removeAllListeners?.(); } catch {}
    try { proc.once?.('exit', () => this._exitedProcs.add(proc)); } catch {}
    try { proc.on?.('error', noop); } catch {}
    try { proc.stdin?.on?.('error', noop); } catch {}
    try { proc.stdout?.on?.('error', noop); } catch {}
    try { proc.stderr?.on?.('error', noop); } catch {}
    try { proc.stdin?.destroy?.(); } catch {}
    try { proc.stdout?.destroy?.(); } catch {}
    try { proc.stderr?.destroy?.(); } catch {}
    this._killProcTree(proc);
  }

  _setOpenDoc(key, doc) {
    while (!this.openDocs.has(key) && this.openDocs.size >= MAX_OPEN_DOCS) {
      const oldestKey = this.openDocs.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.openDocs.get(oldestKey);
      this.openDocs.delete(oldestKey);
      if (evicted?.uri && evicted.version > 0 && this.initialized && this.proc && !this.proc.killed) {
        try {
          this.sendNotification('textDocument/didClose', { textDocument: { uri: evicted.uri } });
        } catch {}
      }
    }
    this.openDocs.set(key, doc);
  }

  isWarm() {
    return Boolean(this.initialized && this.proc && !this.proc.killed && !this.disposed);
  }

  supportsPullDiagnostics() {
    return Boolean(this.serverCapabilities?.diagnosticProvider);
  }

  async ensureStarted(timeoutMs = 1500, opts = {}) {
    if (this.disposed) return false;
    if (this.initialized && this.proc && !this.proc.killed) return true;
    const safeOpts = asObj(opts);
    const coldStartBudgetMs = parseOptionalColdStartBudget(safeOpts.coldStartTimeoutMs);
    const effectiveWaitMs = coldStartBudgetMs > 0
      ? Math.max(Number(timeoutMs) || 0, coldStartBudgetMs)
      : timeoutMs;
    if (this.initPromise) {
      return await this._raceTimeout(this.initPromise, effectiveWaitMs, false);
    }

    const hasExplicitInitTimeout = safeOpts.initTimeoutMs !== undefined && safeOpts.initTimeoutMs !== null;
    const initBudgetMs = hasExplicitInitTimeout
      ? clampNum(safeOpts.initTimeoutMs, 200, 60_000, this.initTimeoutMs)
      : (this.hasCustomInitTimeout
          ? this.initTimeoutMs
          : Math.max(this.initTimeoutMs, (Number(effectiveWaitMs) || 0) + 1000));

    let initFailedSync = false;
    let spawnedProc = null;
    let initTask = null;
    initTask = (async () => {
      try {
        const rawCmd = String(this.serverCmd.command || '');
        const rawArgs = Array.isArray(this.serverCmd.args) ? this.serverCmd.args : [];
        const hasWinShell = process.platform === 'win32' && Boolean(this.serverCmd.shell);
        const batBadButRe = /[&|<>^%\r\n"!]|\\$/;
        if (hasWinShell && (batBadButRe.test(rawCmd) || rawArgs.some((a) => batBadButRe.test(String(a ?? ''))))) {
          initFailedSync = true;
          if (initTask && this.initPromise === initTask) this.initPromise = null;
          return false;
        }
        const useWinCmd = hasWinShell;
        const spawnBin = useWinCmd ? (process.env.ComSpec || 'cmd.exe') : this.serverCmd.command;
        const spawnArgs = useWinCmd
          ? ['/d', '/s', '/c', `"${[rawCmd, ...rawArgs].map((a) => `"${String(a).replace(/"/g, '""')}"`).join(' ')}"`]
          : rawArgs;
        const proc = this.spawnFn(spawnBin, spawnArgs, {
          cwd: this.wsRoot,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: process.platform === 'win32' ? false : Boolean(this.serverCmd.shell),
          windowsVerbatimArguments: useWinCmd,
          env: { ...process.env, ...(this.serverCmd.env || {}) },
        });
        const noopStreamErr = () => {};
        try { proc?.stdin?.on?.('error', noopStreamErr); } catch {}
        try { proc?.stdout?.on?.('error', noopStreamErr); } catch {}
        try { proc?.stderr?.on?.('error', noopStreamErr); } catch {}
        if (!proc || !proc.stdin || !proc.stdout) {
          if (proc) this._terminateProc(proc);
          initFailedSync = true;
          if (initTask && this.initPromise === initTask) this.initPromise = null;
          return false;
        }
        spawnedProc = proc;
        this.proc = proc;
        registerLspProcessForExitCleanup(proc);
        if (typeof proc.unref === 'function') proc.unref();
        if (typeof proc.stdin?.unref === 'function') proc.stdin.unref();
        if (typeof proc.stdout?.unref === 'function') proc.stdout.unref();
        if (typeof proc.stderr?.unref === 'function') proc.stderr.unref();

        proc.stdout.on('data', (chunk) => {
          if (this.proc !== proc) return;
          this._handleStdoutChunk(chunk);
        });
        proc.stderr?.on('data', () => {});
        proc.on('exit', () => {
          ACTIVE_LSP_PROCS.delete(proc);
          this._exitedProcs.add(proc);
          if (this.shuttingDown) {
            if (this.proc === proc) {
              for (const [, entry] of this.pending.entries()) {
                clearTimeout(entry.timer);
                entry.reject(new Error('LSP exited'));
              }
              this.pending.clear();
            }
            return;
          }
          this._handleProcessExit(proc);
        });
        proc.on('error', () => {
          if (this.shuttingDown) return;
          this._handleProcessExit(proc);
        });

        const initRes = await this.sendRequest(
          'initialize',
          {
            processId: process.pid,
            clientInfo: { name: 'the-tunnel-lsp-bridge', version: '1.0.0' },
            rootUri: this.rootUri,
            workspaceFolders: [{ uri: this.rootUri, name: 'workspace' }],
            capabilities: {
              textDocument: {
                synchronization: { dynamicRegistration: false, didSave: true },
                publishDiagnostics: { relatedInformation: false },
                diagnostic: { dynamicRegistration: false },
                hover: { contentFormat: ['plaintext', 'markdown'] },
                definition: { linkSupport: true },
                references: {},
                codeAction: {
                  codeActionLiteralSupport: {
                    codeActionKind: { valueSet: ['quickfix', 'source.organizeImports', 'source.fixAll'] },
                  },
                },
              },
              workspace: { workspaceFolders: true },
            },
          },
          initBudgetMs
        );
        if (this.shuttingDown) {
          if (initTask && this.initPromise === initTask) this.initPromise = null;
          return false;
        }
        if (!initRes || this.disposed || this.proc !== spawnedProc) {
          if (this.proc === spawnedProc) {
            this._handleProcessExit(spawnedProc);
          } else {
            if (spawnedProc) this._terminateProc(spawnedProc);
            if (initTask && this.initPromise === initTask) this.initPromise = null;
          }
          return false;
        }
        this.serverCapabilities = asObj(initRes.capabilities);
        this.sendNotification('initialized', {});
        this.initialized = true;
        this._touchIdle();
        return true;
      } catch {
        initFailedSync = true;
        if (this.shuttingDown) {
          if (initTask && this.initPromise === initTask) this.initPromise = null;
          return false;
        }
        if (spawnedProc && this.proc === spawnedProc) {
          this._handleProcessExit(spawnedProc);
        } else {
          if (spawnedProc) this._terminateProc(spawnedProc);
          if (initTask && this.initPromise === initTask) this.initPromise = null;
        }
        return false;
      }
    })();

    if (!initFailedSync && !this.disposed && spawnedProc && this.proc === spawnedProc) {
      this.initPromise = initTask;
    }

    return await this._raceTimeout(initTask, effectiveWaitMs, false);
  }

  _raceTimeout(promise, ms, fallbackVal) {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((resolveRace) => {
        timer = setTimeout(() => resolveRace(fallbackVal), Math.max(10, Number(ms) || 50));
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  _handleStdoutChunk(chunk) {
    const msgs = this.decoder.push(chunk);
    for (const msg of msgs) {
      if (msg.id !== undefined && msg.id !== null && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || 'LSP error'));
          else entry.resolve(msg.result);
        }
        continue;
      }

      if (msg.method === 'textDocument/publishDiagnostics' && msg.params?.uri) {
        const key = normalizeUriKey(msg.params.uri);
        const diags = Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : [];
        const existingOpen = this.openDocs.get(key);
        if (existingOpen) {
          const pubVer = msg.params.version;
          if (typeof pubVer === 'number' && Number.isFinite(pubVer) && existingOpen.version > 0 && pubVer < existingOpen.version) {
            continue;
          }
          existingOpen.diagnostics = diags;
          existingOpen.diagnosticsReceived = true;
          existingOpen.stale = false;
          existingOpen.updatedAt = Date.now();
        } else {
          while (!this.unopenedDiagnostics.has(key) && this.unopenedDiagnostics.size >= 256) {
            const oldestKey = this.unopenedDiagnostics.keys().next().value;
            if (oldestKey === undefined) break;
            this.unopenedDiagnostics.delete(oldestKey);
          }
          this.unopenedDiagnostics.set(key, {
            uri: msg.params.uri,
            diagnostics: diags,
            updatedAt: Date.now(),
          });
        }

        const waiters = this.diagWaiters.get(key);
        if (waiters && waiters.length > 0) {
          this.diagWaiters.delete(key);
          for (const w of waiters) {
            clearTimeout(w.timer);
            w.resolve(diags);
          }
        }
      } else if (msg.id !== undefined && msg.method) {
        // Answer server-initiated requests per LSP JSON-RPC contracts
        let result = null;
        if (msg.method === 'workspace/workspaceFolders') {
          result = this.rootUri ? [{ uri: this.rootUri, name: 'workspace' }] : [];
        } else if (msg.method === 'workspace/configuration') {
          result = Array.isArray(msg.params?.items) ? msg.params.items.map(() => null) : [];
        }
        this._writeFrame({ jsonrpc: '2.0', id: msg.id, result });
      }
    }
  }

  _handleProcessExit(expectedProc = null) {
    if (expectedProc && this.proc !== expectedProc) {
      return;
    }
    this.initialized = false;
    this.serverCapabilities = {};
    const prevProc = this.proc;
    this.proc = null;
    this.initPromise = null;
    if (prevProc) this._terminateProc(prevProc);
    this.openDocs.clear();
    this.unopenedDiagnostics.clear();
    this.decoder.reset();
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('LSP exited'));
    }
    this.pending.clear();
    for (const [, list] of this.diagWaiters.entries()) {
      for (const w of list) {
        clearTimeout(w.timer);
        w.resolve(null);
      }
    }
    this.diagWaiters.clear();
  }

  _writeFrame(payload, { allowDuringShutdown = false } = {}) {
    if (!this.proc?.stdin || this.proc.stdin.destroyed || (this.disposed && !allowDuringShutdown)) return false;
    try {
      this.proc.stdin.write(encodeLspMessage(payload));
      return true;
    } catch {
      return false;
    }
  }

  sendNotification(method, params = {}) {
    this._touchIdle();
    return this._writeFrame({ jsonrpc: '2.0', method, params });
  }

  sendRequest(method, params = undefined, timeoutMs = 450, opts = {}) {
    const allowDuringShutdown = Boolean(opts?.allowDuringShutdown);
    if (!allowDuringShutdown) this._touchIdle();
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`LSP timeout: ${method}`));
      }, Math.max(15, Number(timeoutMs) || 450));

      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      const payload = params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params };
      if (!this._writeFrame(payload, { allowDuringShutdown })) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(new Error('LSP stdin closed'));
      }
    });
  }

  syncDocument(absPath, languageId, text) {
    const uri = filePathToUri(absPath);
    const key = normalizeUriKey(uri);
    const nextText = asStr(text);
    const nextSha1 = sha1Short(nextText);
    const existing = this.openDocs.get(key);

    if (!existing || existing.version === 0) {
      const preDiag = this.unopenedDiagnostics.get(key);
      if (preDiag) this.unopenedDiagnostics.delete(key);
      const doc = {
        uri,
        languageId,
        version: 1,
        sha1: nextSha1,
        text: nextText,
        diagnostics: existing?.diagnostics || preDiag?.diagnostics || [],
        diagnosticsReceived: Boolean(preDiag),
        stale: false,
        updatedAt: Date.now(),
      };
      this._setOpenDoc(key, doc);
      this.sendNotification('textDocument/didOpen', {
        textDocument: { uri, languageId, version: 1, text: nextText },
      });
      return { uri, key, version: 1, changed: true, didChange: false, diagnosticsReceived: Boolean(preDiag) };
    }

    if (existing.sha1 === nextSha1) {
      return {
        uri: existing.uri,
        key,
        version: existing.version,
        changed: false,
        didChange: false,
        diagnosticsReceived: Boolean(existing.diagnosticsReceived),
        stale: Boolean(existing.stale),
      };
    }

    const nextVer = existing.version + 1;
    existing.version = nextVer;
    existing.sha1 = nextSha1;
    existing.text = nextText;
    existing.diagnostics = [];
    existing.diagnosticsReceived = false;
    existing.stale = true;
    existing.updatedAt = Date.now();
    this.sendNotification('textDocument/didChange', {
      textDocument: { uri: existing.uri, version: nextVer },
      contentChanges: [{ text: nextText }],
    });
    return { uri: existing.uri, key, version: nextVer, changed: true, didChange: true, diagnosticsReceived: false, stale: true };
  }

  waitForDiagnostics(uriKey, waitMs = 45) {
    return new Promise((resolveWait) => {
      let waiter = null;
      const timer = setTimeout(() => {
        const list = this.diagWaiters.get(uriKey) || [];
        const idx = waiter ? list.indexOf(waiter) : -1;
        if (idx !== -1) list.splice(idx, 1);
        if (list.length === 0) this.diagWaiters.delete(uriKey);
        const cached = this.openDocs.get(uriKey)?.diagnostics || this.unopenedDiagnostics.get(uriKey)?.diagnostics || [];
        resolveWait({ fresh: false, diagnostics: cached });
      }, Math.max(10, Number(waitMs) || 45));

      waiter = {
        timer,
        resolve: (diags) => {
          resolveWait({ fresh: diags !== null, diagnostics: Array.isArray(diags) ? diags : [] });
        },
      };
      const arr = this.diagWaiters.get(uriKey) || [];
      arr.push(waiter);
      this.diagWaiters.set(uriKey, arr);
    });
  }

  async pullDocumentDiagnostics(uri, uriKey, timeoutMs = 450) {
    const res = await this.sendRequest(
      'textDocument/diagnostic',
      { textDocument: { uri } },
      timeoutMs
    );
    const openDoc = this.openDocs.get(uriKey);
    if (res?.kind === 'unchanged' && !Array.isArray(res?.items)) {
      const cached = openDoc?.diagnostics || [];
      if (openDoc) {
        openDoc.diagnosticsReceived = true;
        openDoc.stale = false;
        openDoc.updatedAt = Date.now();
      }
      return { fresh: true, diagnostics: cached };
    }
    const items = Array.isArray(res?.items) ? res.items : [];
    if (openDoc) {
      openDoc.diagnostics = items;
      openDoc.diagnosticsReceived = true;
      openDoc.stale = false;
      openDoc.updatedAt = Date.now();
    }
    return { fresh: true, diagnostics: items };
  }

  async shutdown() {
    if (this.shutdownPromise) {
      return await this.shutdownPromise;
    }
    if (this.disposed) return;
    this.shuttingDown = true;
    this.disposed = true;
    this.shutdownPromise = (async () => {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      const proc = this.proc;
      if (proc && !proc.killed && !this._exitedProcs.has(proc) && proc.exitCode == null && proc.signalCode == null) {
        const waitForExit = (maxWaitMs) => {
          if (this._exitedProcs.has(proc) || proc.exitCode != null || proc.signalCode != null) {
            return Promise.resolve();
          }
          return new Promise((resolveExit) => {
            const onExit = () => {
              this._exitedProcs.add(proc);
              clearTimeout(t);
              resolveExit();
            };
            const t = setTimeout(() => {
              try { proc.removeListener?.('exit', onExit); } catch {}
              resolveExit();
            }, maxWaitMs);
            proc.once('exit', onExit);
          });
        };
        try {
          await this._raceTimeout(this.sendRequest('shutdown', undefined, 150, { allowDuringShutdown: true }).catch(() => {}), 150, null);
          this._writeFrame({ jsonrpc: '2.0', method: 'exit' }, { allowDuringShutdown: true });
          await waitForExit(150);
        } catch {}
        if (!this._exitedProcs.has(proc) && proc.exitCode == null && proc.signalCode == null && !proc.killed) {
          this._killProcTree(proc);
          await waitForExit(300);
        }
      }
      this._handleProcessExit();
      this.shuttingDown = false;
      this.onDispose();
    })();
    return await this.shutdownPromise;
  }
}

export class LspBridgeManager {
  constructor(opts = {}) {
    const safeOpts = asObj(opts);
    this.idleUnloadMs = Math.max(500, Number(safeOpts.idleUnloadMs) || DEFAULT_IDLE_UNLOAD_MS);
    this.hasCustomInitTimeout = safeOpts.initTimeoutMs !== undefined && safeOpts.initTimeoutMs !== null;
    this.initTimeoutMs = clampNum(safeOpts.initTimeoutMs, 200, 60_000, DEFAULT_INIT_TIMEOUT_MS);
    this.serverCmdOverride = safeOpts.serverCmdOverride || null;
    this.spawnFn = typeof safeOpts.spawnFn === 'function' ? safeOpts.spawnFn : null;
    this.sessions = new Map(); // `${normWs}::${langGroup}` -> LspSession
    this.discoveryCache = new Map(); // key -> { ts, cmd }
  }

  _sessionKey(wsRoot, langGroup) {
    const normWs = resolve(asStr(wsRoot || process.cwd()));
    const wsKey = process.platform === 'win32' ? normWs.toLowerCase() : normWs;
    return `${wsKey}::${asStr(langGroup).toLowerCase()}`;
  }

  _resolveCommandCached(langGroup, wsRoot, opts = {}) {
    const safeOpts = asObj(opts);
    const localOverride = safeOpts.serverCmdOverride ?? this.serverCmdOverride;
    if (localOverride) {
      return resolveLspServerCommand(langGroup, wsRoot, { serverCmdOverride: localOverride });
    }
    const key = this._sessionKey(wsRoot, langGroup);
    const now = Date.now();
    const cached = this.discoveryCache.get(key);
    if (cached && now - cached.ts < DISCOVERY_CACHE_TTL_MS) {
      return cached.cmd;
    }
    const cmd = resolveLspServerCommand(langGroup, wsRoot);
    this.discoveryCache.set(key, { ts: now, cmd });
    return cmd;
  }

  async _getOrStartSession(wsRoot, langGroup, opts = {}) {
    const cmd = this._resolveCommandCached(langGroup, wsRoot, opts);
    if (!cmd || !cmd.available) return null;

    const key = this._sessionKey(wsRoot, langGroup);
    let session = this.sessions.get(key);
    if (!session || session.disposed) {
      session = new LspSession({
        wsRoot,
        langGroup,
        serverCmd: cmd,
        idleUnloadMs: opts.idleUnloadMs || this.idleUnloadMs,
        initTimeoutMs: opts.initTimeoutMs !== undefined && opts.initTimeoutMs !== null
          ? opts.initTimeoutMs
          : (this.hasCustomInitTimeout ? this.initTimeoutMs : undefined),
        spawnFn: opts.spawnFn || this.spawnFn,
        onDispose: () => {
          if (this.sessions.get(key) === session) {
            this.sessions.delete(key);
          }
        },
      });
      this.sessions.set(key, session);
    }
    return session;
  }

  _readTargetText(absFile, providedText) {
    if (typeof providedText === 'string') return providedText;
    if (Buffer.isBuffer(providedText)) return providedText.toString('utf8');
    try {
      if (existsSync(absFile)) return readFileSync(absFile, 'utf8');
    } catch {}
    return '';
  }

  _formatDiagnosticsList(rawDiags = []) {
    return (Array.isArray(rawDiags) ? rawDiags : [])
      .filter((d) => d && typeof d === 'object' && d.message)
      .map((d) => {
        const severity = clampNum(d.severity, 1, 4, 1);
        return {
          severity,
          severityLabel: severity === 1 ? 'error' : severity === 2 ? 'warning' : 'info',
          line: clampNum(d.range?.start?.line, 0, 1_000_000, 0) + 1,
          character: clampNum(d.range?.start?.character, 0, 100_000, 0) + 1,
          code: d.code !== undefined && d.code !== null ? String(d.code) : '',
          source: asStr(d.source || 'lsp'),
          message: asStr(d.message).replace(/\s+/g, ' ').trim().slice(0, 220),
        };
      })
      .sort((a, b) => a.severity - b.severity)
      .slice(0, 25);
  }

  _validateWorkspaceTarget(absRoot, rawFile, toolName, safeOpts = {}) {
    if (safeOpts.allowOutsideWorkspace === true) {
      return { allow: true };
    }
    return checkFileSecurity({
      filePath: rawFile,
      workspaceRoot: absRoot,
      toolName,
      enforceWorkspaceBoundary: true,
    });
  }

  async checkFileDiagnostics(wsRoot = '', filePath = '', contentText = undefined, opts = {}) {
    const safeOpts = asObj(opts);
    const absRoot = resolve(asStr(wsRoot || process.cwd()));
    const rawFile = asStr(filePath).trim();
    if (!rawFile) {
      return { ok: false, available: false, language: '', diagnostics: [], errorCount: 0, warningCount: 0, formattedAlert: '' };
    }
    const sec = this._validateWorkspaceTarget(absRoot, rawFile, 'lsp_diagnostics', safeOpts);
    if (!sec.allow) {
      return {
        ok: false,
        available: false,
        blocked: true,
        category: sec.category,
        error: sec.reason,
        language: '',
        filePath: rawFile,
        diagnostics: [],
        errorCount: 0,
        warningCount: 0,
        formattedAlert: '',
      };
    }
    const absFile = isAbsolute(rawFile) ? resolve(rawFile) : resolve(absRoot, rawFile);
    const relPath = relative(absRoot, absFile).replace(/\\/g, '/') || rawFile;
    const langInfo = detectLanguageForFile(absFile);
    if (!langInfo) {
      return { ok: false, available: false, language: '', filePath: relPath, diagnostics: [], errorCount: 0, warningCount: 0, formattedAlert: '' };
    }

    const timeoutMs = clampNum(safeOpts.timeoutMs, 15, 10_000, 65);
    const coldStartBudgetMs = parseOptionalColdStartBudget(safeOpts.coldStartTimeoutMs);
    const t0 = Date.now();
    const session = await this._getOrStartSession(absRoot, langInfo.langGroup, safeOpts);
    if (!session) {
      return {
        ok: false,
        available: false,
        language: langInfo.languageId,
        filePath: relPath,
        diagnostics: [],
        errorCount: 0,
        warningCount: 0,
        formattedAlert: '',
      };
    }

    const wasColdStart = !session.isWarm();
    const effectiveBudgetMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(timeoutMs, coldStartBudgetMs)
      : timeoutMs;
    const ready = await session.ensureStarted(Math.max(25, effectiveBudgetMs - 10), {
      initTimeoutMs: safeOpts.initTimeoutMs,
    });
    if (!ready) {
      const isWarming = Boolean(session.initPromise) && !session.disposed;
      return {
        ok: isWarming,
        available: isWarming,
        ...(isWarming ? { warming: true } : { startFailed: true }),
        language: langInfo.languageId,
        serverName: session.serverName,
        filePath: relPath,
        diagnostics: [],
        errorCount: 0,
        warningCount: 0,
        formattedAlert: '',
      };
    }

    const docText = this._readTargetText(absFile, contentText);
    const synced = session.syncDocument(absFile, langInfo.languageId, docText);
    const elapsedMs = Date.now() - t0;
    const remainingMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(safeOpts.waitFresh === true ? timeoutMs : 12, effectiveBudgetMs - elapsedMs)
      : Math.max(12, timeoutMs - elapsedMs);

    let rawDiags;
    let stale = false;
    if (synced.changed || (safeOpts.waitFresh === true && !synced.diagnosticsReceived)) {
      let waitRes;
      if (session.supportsPullDiagnostics()) {
        try {
          waitRes = await session.pullDocumentDiagnostics(synced.uri, synced.key, remainingMs);
        } catch {
          waitRes = { fresh: false, diagnostics: [] };
        }
      } else {
        waitRes = await session.waitForDiagnostics(synced.key, remainingMs);
      }
      if ((synced.didChange || synced.stale) && !waitRes.fresh) {
        rawDiags = [];
        stale = true;
      } else {
        rawDiags = waitRes.diagnostics;
      }
    } else {
      const openDoc = session.openDocs.get(synced.key);
      if (openDoc?.diagnosticsReceived === false || openDoc?.stale === true) {
        rawDiags = [];
        stale = true;
      } else {
        rawDiags = openDoc?.diagnostics || [];
      }
    }

    const diagnostics = this._formatDiagnosticsList(rawDiags);
    const errorCount = diagnostics.filter((d) => d.severity === 1).length;
    const warningCount = diagnostics.filter((d) => d.severity === 2).length;
    const errorsOnly = diagnostics.filter((d) => d.severity === 1);
    const formattedAlert = errorsOnly.length > 0
      ? `🧬 [LSP ${session.serverName}] ${relPath}: ${errorsOnly.slice(0, 3).map((d) => `L${d.line}:${d.character} ${d.message}`).join(' | ')}`.slice(0, 420)
      : '';

    return {
      ok: true,
      available: true,
      ...(stale ? { stale: true } : {}),
      language: langInfo.languageId,
      serverName: session.serverName,
      filePath: relPath,
      diagnostics,
      errorCount,
      warningCount,
      formattedAlert,
    };
  }

  async queryReferencesAndHover(wsRoot = '', filePath = '', line = 0, character = 0, opts = {}) {
    const safeOpts = asObj(opts);
    const absRoot = resolve(asStr(wsRoot || process.cwd()));
    const rawFile = asStr(filePath).trim();
    if (!rawFile) return { ok: false, available: false, hover: '', definitions: [], references: [] };
    const sec = this._validateWorkspaceTarget(absRoot, rawFile, 'lsp_references', safeOpts);
    if (!sec.allow) {
      return {
        ok: false,
        available: false,
        blocked: true,
        category: sec.category,
        error: sec.reason,
        filePath: rawFile,
        hover: '',
        definitions: [],
        references: [],
      };
    }

    const absFile = isAbsolute(rawFile) ? resolve(rawFile) : resolve(absRoot, rawFile);
    const relPath = relative(absRoot, absFile).replace(/\\/g, '/') || rawFile;
    const langInfo = detectLanguageForFile(absFile);
    if (!langInfo) return { ok: false, available: false, filePath: relPath, hover: '', definitions: [], references: [] };

    const timeoutMs = clampNum(safeOpts.timeoutMs, 30, 10_000, 450);
    const coldStartBudgetMs = parseOptionalColdStartBudget(safeOpts.coldStartTimeoutMs);
    const t0 = Date.now();
    const session = await this._getOrStartSession(absRoot, langInfo.langGroup, safeOpts);
    if (!session) return { ok: false, available: false, filePath: relPath, hover: '', definitions: [], references: [] };

    const wasColdStart = !session.isWarm();
    const effectiveBudgetMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(timeoutMs, coldStartBudgetMs)
      : timeoutMs;
    const initWaitMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(80, effectiveBudgetMs - 10)
      : Math.max(80, Math.floor(timeoutMs * 0.6));
    const ready = await session.ensureStarted(initWaitMs, {
      initTimeoutMs: safeOpts.initTimeoutMs,
    });
    if (!ready) {
      const isWarming = Boolean(session.initPromise) && !session.disposed;
      return {
        ok: isWarming,
        available: isWarming,
        ...(isWarming ? { warming: true } : { startFailed: true }),
        serverName: session.serverName,
        filePath: relPath,
        hover: '',
        definitions: [],
        references: [],
      };
    }

    const docText = this._readTargetText(absFile, safeOpts.contentText);
    const synced = session.syncDocument(absFile, langInfo.languageId, docText);
    const lspLine = safeOpts.oneBased === true
      ? Math.max(0, clampNum(line, 1, 1_000_000, 1) - 1)
      : clampNum(line, 0, 1_000_000, 0);
    const lspChar = clampNum(character, 0, 100_000, 0);
    const posParams = { textDocument: { uri: synced.uri }, position: { line: lspLine, character: lspChar } };
    const reqTimeoutMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(timeoutMs, effectiveBudgetMs - (Date.now() - t0))
      : timeoutMs;

    const [refsSettled, defSettled, hoverSettled] = await Promise.allSettled([
      session.sendRequest(
        'textDocument/references',
        { ...posParams, context: { includeDeclaration: safeOpts.includeDeclaration !== false } },
        reqTimeoutMs
      ),
      session.sendRequest('textDocument/definition', posParams, reqTimeoutMs),
      session.sendRequest('textDocument/hover', posParams, reqTimeoutMs),
    ]);

    const allRejected =
      refsSettled.status === 'rejected' &&
      defSettled.status === 'rejected' &&
      hoverSettled.status === 'rejected';
    const references = refsSettled.status === 'fulfilled' ? normalizeLocations(absRoot, refsSettled.value) : [];
    const definitions = defSettled.status === 'fulfilled' ? normalizeLocations(absRoot, defSettled.value) : [];
    const hover = hoverSettled.status === 'fulfilled' ? formatHoverContents(hoverSettled.value?.contents) : '';

    return {
      ok: !allRejected,
      available: true,
      serverName: session.serverName,
      filePath: relPath,
      hover,
      definitions,
      references,
    };
  }

  async requestFastCodeActions(wsRoot = '', filePath = '', opts = {}) {
    const safeOpts = asObj(opts);
    const absRoot = resolve(asStr(wsRoot || process.cwd()));
    const rawFile = asStr(filePath).trim();
    if (!rawFile) return { ok: false, available: false, actions: [], appliedText: '' };
    const sec = this._validateWorkspaceTarget(absRoot, rawFile, 'lsp_code_actions', safeOpts);
    if (!sec.allow) {
      return {
        ok: false,
        available: false,
        blocked: true,
        category: sec.category,
        error: sec.reason,
        filePath: rawFile,
        actions: [],
        appliedText: '',
      };
    }

    const absFile = isAbsolute(rawFile) ? resolve(rawFile) : resolve(absRoot, rawFile);
    const relPath = relative(absRoot, absFile).replace(/\\/g, '/') || rawFile;
    const langInfo = detectLanguageForFile(absFile);
    if (!langInfo) return { ok: false, available: false, filePath: relPath, actions: [], appliedText: '' };

    const timeoutMs = clampNum(safeOpts.timeoutMs, 30, 10_000, 450);
    const coldStartBudgetMs = parseOptionalColdStartBudget(safeOpts.coldStartTimeoutMs);
    const t0 = Date.now();
    const session = await this._getOrStartSession(absRoot, langInfo.langGroup, safeOpts);
    if (!session) return { ok: false, available: false, filePath: relPath, actions: [], appliedText: '' };

    const wasColdStart = !session.isWarm();
    const effectiveBudgetMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(timeoutMs, coldStartBudgetMs)
      : timeoutMs;
    const initWaitMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(80, effectiveBudgetMs - 10)
      : Math.max(80, Math.floor(timeoutMs * 0.6));
    const ready = await session.ensureStarted(initWaitMs, {
      initTimeoutMs: safeOpts.initTimeoutMs,
    });
    if (!ready) {
      const isWarming = Boolean(session.initPromise) && !session.disposed;
      return {
        ok: isWarming,
        available: isWarming,
        ...(isWarming ? { warming: true } : { startFailed: true }),
        serverName: session.serverName,
        filePath: relPath,
        actions: [],
        appliedText: '',
      };
    }

    const docText = this._readTargetText(absFile, safeOpts.contentText);
    const synced = session.syncDocument(absFile, langInfo.languageId, docText);
    const lineCount = Math.max(1, docText.split(/\r?\n/).length);
    const diags = Array.isArray(safeOpts.diagnostics)
      ? safeOpts.diagnostics
      : (session.openDocs.get(synced.key)?.diagnostics || []);

    const range = safeOpts.range && safeOpts.range.start && safeOpts.range.end
      ? safeOpts.range
      : { start: { line: 0, character: 0 }, end: { line: lineCount, character: 0 } };
    const reqTimeoutMs = wasColdStart && coldStartBudgetMs > 0
      ? Math.max(timeoutMs, effectiveBudgetMs - (Date.now() - t0))
      : timeoutMs;

    let rawActions = [];
    try {
      const res = await session.sendRequest(
        'textDocument/codeAction',
        {
          textDocument: { uri: synced.uri },
          range,
          context: {
            diagnostics: diags,
            only: Array.isArray(safeOpts.only) ? safeOpts.only : ['source.organizeImports', 'quickfix'],
          },
        },
        reqTimeoutMs
      );
      if (Array.isArray(res)) rawActions = res;
    } catch {
      return { ok: false, available: true, filePath: relPath, actions: [], appliedText: '' };
    }

    const actions = rawActions
      .filter((a) => a && typeof a === 'object')
      .map((a) => ({
        title: asStr(a.title || a.command?.title || 'Code Action'),
        kind: asStr(a.kind || ''),
        hasEdit: Boolean(a.edit && (a.edit.changes || a.edit.documentChanges)),
        edit: a.edit || null,
      }));

    let appliedText = '';
    if (safeOpts.apply === true) {
      const firstEditable = actions.find((a) => a.hasEdit);
      if (firstEditable) {
        const applied = applyWorkspaceEditToText(docText, firstEditable.edit, synced.uri);
        if (applied.ok) appliedText = applied.text;
      }
    }

    return {
      ok: true,
      available: true,
      serverName: session.serverName,
      filePath: relPath,
      actions,
      appliedText,
    };
  }

  getCachedDiagnosticsForWorkspace(wsRoot = '') {
    const absRoot = resolve(asStr(wsRoot || process.cwd()));
    const targetPrefix = `${process.platform === 'win32' ? absRoot.toLowerCase() : absRoot}::`;
    const issues = [];

    for (const [key, session] of this.sessions.entries()) {
      if (!key.startsWith(targetPrefix) || session.disposed) continue;
      for (const doc of session.openDocs.values()) {
        if (doc.diagnosticsReceived === false || doc.stale === true) continue;
        const rel = uriToRelPath(absRoot, doc.uri);
        for (const d of this._formatDiagnosticsList(doc.diagnostics)) {
          if (d.severity !== 1) continue;
          issues.push({
            severity: 'error',
            type: 'lsp_type_error',
            file: rel,
            line: d.line,
            character: d.character,
            detail: `${rel}:${d.line}:${d.character} [${d.source}] ${d.message}`,
          });
        }
      }
    }
    return issues.slice(0, 20);
  }

  getStatusSnapshot(wsRoot = '') {
    const absRoot = wsRoot ? resolve(asStr(wsRoot)) : '';
    const targetPrefix = absRoot ? `${process.platform === 'win32' ? absRoot.toLowerCase() : absRoot}::` : '';
    const activeServers = [];
    let openDocsCount = 0;
    let diagnosticsErrorCount = 0;
    let lastActivityAt = 0;

    for (const [key, session] of this.sessions.entries()) {
      if (targetPrefix && !key.startsWith(targetPrefix)) continue;
      if (session.disposed) continue;
      openDocsCount += session.openDocs.size;
      lastActivityAt = Math.max(lastActivityAt, session.lastActivityAt || 0);
      let sessErrors = 0;
      for (const doc of session.openDocs.values()) {
        if (doc.diagnosticsReceived === false || doc.stale === true) continue;
        for (const d of doc.diagnostics || []) {
          if (d && typeof d === 'object' && d.message && clampNum(d.severity, 1, 4, 1) === 1) {
            sessErrors += 1;
          }
        }
      }
      diagnosticsErrorCount += sessErrors;
      activeServers.push({
        langGroup: session.langGroup,
        serverName: session.serverName,
        initialized: session.initialized,
        openDocs: session.openDocs.size,
        errorCount: sessErrors,
      });
    }

    let tsAvailable = false;
    let pyAvailable = false;
    try {
      tsAvailable = Boolean(this._resolveCommandCached('tsserver', absRoot || process.cwd()));
      pyAvailable = Boolean(this._resolveCommandCached('python', absRoot || process.cwd()));
    } catch {}

    return {
      ok: true,
      available: activeServers.length > 0 || tsAvailable || pyAvailable,
      activeServers,
      installedBackends: { tsserver: tsAvailable, python: pyAvailable },
      openDocsCount,
      diagnosticsErrorCount,
      lastActivityAt,
    };
  }

  async shutdownWorkspace(wsRoot = '') {
    const absRoot = resolve(asStr(wsRoot || process.cwd()));
    const targetPrefix = `${process.platform === 'win32' ? absRoot.toLowerCase() : absRoot}::`;
    const targets = [];
    for (const [key, session] of this.sessions.entries()) {
      if (key.startsWith(targetPrefix)) targets.push(session.shutdown());
    }
    await Promise.allSettled(targets);
    return { ok: true, stopped: targets.length };
  }

  async shutdownAll() {
    const targets = Array.from(this.sessions.values()).map((s) => s.shutdown());
    await Promise.allSettled(targets);
    this.sessions.clear();
    return { ok: true, stopped: targets.length };
  }
}

export const lspBridge = new LspBridgeManager();
export { LspSession, resolveCmdWrapperToNodeScript, resolveNodeModuleBinScript };
