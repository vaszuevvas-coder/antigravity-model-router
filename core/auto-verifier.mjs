/**
 * @file auto-verifier.mjs
 * @description Модуль локальной нуль-токенной авто-проверки синтаксиса (Auto-Verifier) и эскалации.
 * Проверяет изменённые файлы без обращения к LLM (через node --check, JSON.parse, vm.Script, py_compile).
 * При синтаксической ошибке регистрирует алерт в cascade-state.json для автоматической эскалации на модель Pro.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { safeReadJsonSync, updateJsonAtomicSync } from './safe-json.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';
import { beginCpuLiveWork, endCpuLiveWork, loadCpuConfig, resolveCpuThreadBudget } from './cpu-worker-pool.mjs';
import { localizeFaultWithV8Sbfl } from './cpu-sbfl-healer.mjs';

function terminateAutoVerifierChildTreeAsync(child) {
  if (!child) return Promise.resolve();
  const pid = Number(child.pid);
  const isRealChild = typeof child.spawnfile === 'string' || Array.isArray(child.spawnargs);
  const hasValidPid = Number.isInteger(pid) && pid > 0;
  const safeDirectKill = () => {
    // Never call child.kill() on a failed-spawn ChildProcess without a valid PID (Node 22 POSIX kill(0) hazard)
    if (!isRealChild || hasValidPid) {
      try { child.kill('SIGKILL'); } catch {}
    }
  };
  if (process.platform === 'win32') {
    if (hasValidPid) {
      return new Promise((resolveKill) => {
        try {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 2500 }, () => {
            safeDirectKill();
            resolveKill();
          });
        } catch {
          safeDirectKill();
          resolveKill();
        }
      });
    }
    safeDirectKill();
    return Promise.resolve();
  }
  if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
    try {
      process.kill(-pid, 'SIGKILL');
      return Promise.resolve();
    } catch {}
  }
  safeDirectKill();
  return Promise.resolve();
}

function execFileAsync(bin, args = [], opts = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const signal = safeOpts.signal || null;
    if (signal?.aborted) {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      rejectPromise(abortErr);
      return;
    }

    let child = null;
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timeoutTimer = null;
    let closeGraceTimer = null;
    let killPromise = null;
    const MAX_CAPTURE_BYTES = 262144;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const settleResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(val);
    };

    const triggerKill = (reason) => {
      if (reason === 'abort') aborted = true;
      if (reason === 'timeout') timedOut = true;
      if (!killPromise) {
        killPromise = terminateAutoVerifierChildTreeAsync(child);
      }
      if (!closeGraceTimer) {
        closeGraceTimer = setTimeout(() => {
          const err = aborted
            ? Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', stdout, stderr })
            : Object.assign(new Error(`Command timed out after ${safeOpts.timeout}ms`), { killed: true, signal: 'SIGKILL', code: 'ETIMEDOUT', stdout, stderr });
          settleReject(err);
        }, 1500);
      }
    };

    const onAbort = () => triggerKill('abort');

    try {
      child = spawn(bin, Array.isArray(args) ? args : [], {
        cwd: safeOpts.cwd,
        env: safeOpts.env,
        windowsHide: safeOpts.windowsHide !== false,
        windowsVerbatimArguments: Boolean(safeOpts.windowsVerbatimArguments),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      settleReject(spawnErr);
      return;
    }

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (Number.isFinite(Number(safeOpts.timeout)) && Number(safeOpts.timeout) > 0) {
      timeoutTimer = setTimeout(() => triggerKill('timeout'), Number(safeOpts.timeout));
    }

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stdout.length);
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stderr.length);
      }
    });

    child.once('error', (err) => {
      if (err && typeof err === 'object') {
        err.stdout = stdout;
        err.stderr = stderr;
      }
      settleReject(err);
    });

    child.once('close', (code, sig) => {
      const finalize = () => {
        if (aborted || signal?.aborted) {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          abortErr.code = 'ABORT_ERR';
          abortErr.stdout = stdout;
          abortErr.stderr = stderr;
          settleReject(abortErr);
          return;
        }
        if (timedOut) {
          const toErr = new Error(`Command timed out after ${safeOpts.timeout}ms`);
          toErr.killed = true;
          toErr.signal = sig || 'SIGKILL';
          toErr.code = 'ETIMEDOUT';
          toErr.stdout = stdout;
          toErr.stderr = stderr;
          settleReject(toErr);
          return;
        }
        if (code === 0 && !sig) {
          settleResolve({ stdout, stderr });
          return;
        }
        const failErr = new Error(`Command failed: ${bin} (code=${code ?? 'null'}, signal=${sig ?? 'null'})`);
        failErr.code = code ?? 1;
        failErr.status = code ?? 1;
        failErr.signal = sig || null;
        failErr.killed = Boolean(sig);
        failErr.stdout = stdout;
        failErr.stderr = stderr;
        settleReject(failErr);
      };
      if (killPromise) {
        killPromise.then(finalize, finalize);
      } else {
        finalize();
      }
    });
  });
}
const fastLinterDetectCache = new Map();
const FAST_LINTER_CACHE_TTL_MS = 60_000;
const MAX_FAST_LINTER_CACHE = 64;
const FAST_LINTER_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const getCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
const getCascadeStateFile = () => join(getCacheDir(), 'cascade-state.json');
const getSyntaxCacheFile = () => join(getCacheDir(), 'syntax-verified.json');
const SYNTAX_CACHE_TTL_MS = 5 * 60 * 1000;
const SYNTAX_CACHE_MAX_ENTRIES = 32;

const memVerifiedHashes = new Map();

/**
 * Обеспечивает существование директории кэша.
 */
function ensureCacheDir() {
  const cacheDir = getCacheDir();
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
  }
}

/**
 * Вычисляет SHA-1 ключ содержимого для кэша синтаксических проверок.
 */
function computeSyntaxSha1(ext, content) {
  return createHash('sha1').update(`${ext}::${content}`).digest('hex');
}

/**
 * Проверяет наличие предварительно подтверждённого SHA-1 в ОЗУ или .cache/syntax-verified.json.
 */
function hasVerifiedSyntaxHash(sha1) {
  const now = Date.now();
  const memTs = memVerifiedHashes.get(sha1);
  if (memTs && (now - memTs) < SYNTAX_CACHE_TTL_MS) {
    return true;
  }
  const disk = safeReadJsonSync(getSyntaxCacheFile(), () => ({ hashes: {} }), { selfHeal: false });
  const diskTs = disk?.hashes && Object.hasOwn(disk.hashes, sha1) ? Number(disk.hashes[sha1]) : 0;
  if (diskTs > 0 && (now - diskTs) < SYNTAX_CACHE_TTL_MS) {
    if (memVerifiedHashes.has(sha1)) {
      memVerifiedHashes.delete(sha1);
    } else if (memVerifiedHashes.size >= SYNTAX_CACHE_MAX_ENTRIES) {
      const oldest = memVerifiedHashes.keys().next().value;
      if (oldest !== undefined) memVerifiedHashes.delete(oldest);
    }
    memVerifiedHashes.set(sha1, diskTs);
    return true;
  }
  return false;
}

/**
 * Сохраняет успешный SHA-1 хеш содержимого в ОЗУ и .cache/syntax-verified.json (до 32 записей).
 */
function recordVerifiedSyntaxHash(sha1) {
  const now = Date.now();
  memVerifiedHashes.set(sha1, now);
  if (memVerifiedHashes.size > SYNTAX_CACHE_MAX_ENTRIES) {
    const oldestKey = memVerifiedHashes.keys().next().value;
    if (oldestKey) memVerifiedHashes.delete(oldestKey);
  }
  try {
    ensureCacheDir();
    updateJsonAtomicSync(getSyntaxCacheFile(), () => ({ hashes: {} }), (cur) => {
      const hashes = (cur?.hashes && typeof cur.hashes === 'object' && !Array.isArray(cur.hashes))
        ? { ...cur.hashes }
        : {};
      for (const [k, ts] of Object.entries(hashes)) {
        if (!Number.isFinite(Number(ts)) || (now - Number(ts)) >= SYNTAX_CACHE_TTL_MS) {
          delete hashes[k];
        }
      }
      hashes[sha1] = now;
      const sorted = Object.entries(hashes).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, SYNTAX_CACHE_MAX_ENTRIES);
      return { hashes: Object.fromEntries(sorted) };
    });
  } catch {}
}

/**
 * Загружает состояние каскада из cascade-state.json с автовосстановлением битого JSON.
 * @returns {{ activeAlert: object|null, lastCheckedAt?: string }}
 */
function loadCascadeState() {
  ensureCacheDir();
  const raw = safeReadJsonSync(getCascadeStateFile(), () => ({ activeAlert: null }), { selfHeal: true });
  return (raw && typeof raw === 'object') ? raw : { activeAlert: null };
}

function isSubprocessTimeoutError(err) {
  if (!err) return false;
  if (err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM' || err.signal === 'SIGKILL') return true;
  return err.killed === true && !String(err.stderr?.toString?.() || err.stderr || '').trim();
}

/**
 * Быстрая проверка JS-кода строго в ОЗУ (<0.5мс), при наличии ESM/await — fallback на node --input-type=module --check.
 */
function checkJsSyntaxFast(content, filename, extLabel = 'node --input-type=module --check', opts = {}) {
  const ext = filename ? extname(filename).toLowerCase() : '';
  const strictEsmOnly = opts.strictEsmOnly ?? (ext === '.mjs' || ext === '.mts');
  const mayUseEsmOrTla = /\b(?:import|export)\b|\bawait\b/.test(content);
  if (!mayUseEsmOrTla && !content.startsWith('#!')) {
    try {
      const codeForVm = strictEsmOnly ? `"use strict";\n${content}` : content;
      new vm.Script(codeForVm, { filename: filename || 'in-memory.js' });
      return {
        valid: true,
        checked: true,
        checker: strictEsmOnly ? 'vm.Script (strict <1ms)' : 'vm.Script (<1ms)',
        error: null,
      };
    } catch {
      // Фолбэк ниже перепроверит ошибку через ESM-парсер (или вернёт диагностику)
    }
  }

  try {
    execFileSync(process.execPath, ['--input-type=module', '--check'], {
      input: content,
      timeout: 4000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { valid: true, checked: true, checker: extLabel, error: null };
  } catch (err) {
    if (isSubprocessTimeoutError(err)) {
      return { valid: true, checked: false, checker: `${extLabel} (timeout skipped)`, error: null };
    }
    if (!strictEsmOnly && !/\b(?:import\s+|export\s+|import\()/m.test(content)) {
      try {
        new vm.Script(content, { filename: filename || 'in-memory.cjs' });
        return { valid: true, checked: true, checker: 'vm.Script (cjs fallback)', error: null };
      } catch {}
    }
    const errMsg = (err.stderr?.toString() || err.stdout?.toString() || err.message || '').trim();
    return {
      valid: false,
      checked: true,
      checker: extLabel,
      error: errMsg || 'JS syntax error',
    };
  }
}

function stripJsxForSyntaxCheck(source = '', isTsx = false) {
  const rawSrc = String(source || '');
  const src = rawSrc.charCodeAt(0) === 0xFEFF ? rawSrc.slice(1) : rawSrc;
  const len = src.length;
  let out = '';
  let i = 0;
  let lastSigChar = '';
  let prevSigChar = '';
  let lastWord = '';

  const EXPR_START_KW = new Set(['return', 'throw', 'case', 'default', 'yield', 'await', 'else', 'do', 'typeof', 'void', 'delete', 'new', 'export']);
  const NON_DIV_PREV_CHARS = new Set(['', '(', '[', '{', ',', ';', ':', '=', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '\n']);

  const pushSigChar = (ch) => {
    prevSigChar = lastSigChar;
    lastSigChar = ch;
  };
  const canStartRegex = () => NON_DIV_PREV_CHARS.has(lastSigChar) || EXPR_START_KW.has(lastWord);
  const canStartJsx = () => {
    const isArrow = lastSigChar === '>' && prevSigChar === '=';
    if (isArrow) return true;
    if (lastSigChar === '>' || lastSigChar === ')') return false;
    if ((lastSigChar === '+' || lastSigChar === '-') && prevSigChar === lastSigChar) return false;
    if (lastSigChar === '' || '(=?:,[!&|{};+-\n'.includes(lastSigChar)) return true;
    return EXPR_START_KW.has(lastWord);
  };

  const skipLeadingWsAndComments = (s, startPos = 0) => {
    let p = startPos;
    const n = s.length;
    while (p < n) {
      const c = s[p];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        p++;
        continue;
      }
      if (c === '/' && s[p + 1] === '/') {
        const nl = s.indexOf('\n', p + 2);
        p = nl === -1 ? n : nl + 1;
        continue;
      }
      if (c === '/' && s[p + 1] === '*') {
        const end = s.indexOf('*/', p + 2);
        p = end === -1 ? n : end + 2;
        continue;
      }
      break;
    }
    return p;
  };

  const isTsxGenericNotJsx = (tagName, afterTag) => {
    if (/^\s*,\s*(?:>|[A-Za-z_$])/.test(afterTag) || /^\s+extends\b/.test(afterTag) || /^\s*=/.test(afterTag)) {
      return true;
    }
    const parenMatch = /^\s*>\s*\(/.exec(afterTag);
    if (parenMatch) {
      let p = parenMatch[0].length - 1;
      let depth = 0;
      const n = afterTag.length;
      while (p < n) {
        const c = afterTag[p];
        if (c === '(') {
          depth++;
          p++;
        } else if (c === ')') {
          depth--;
          p++;
          if (depth === 0) break;
        } else if (c === "'" || c === '"' || c === '`') {
          const q = c;
          p++;
          while (p < n && afterTag[p] !== q) {
            if (afterTag[p] === '\\') p++;
            p++;
          }
          p++;
        } else if (c === '/' && afterTag[p + 1] === '/') {
          const nl = afterTag.indexOf('\n', p + 2);
          p = nl === -1 ? n : nl + 1;
        } else if (c === '/' && afterTag[p + 1] === '*') {
          const end = afterTag.indexOf('*/', p + 2);
          p = end === -1 ? n : end + 2;
        } else {
          p++;
        }
      }
      if (depth === 0) {
        const afterParenIdx = skipLeadingWsAndComments(afterTag, p);
        if (afterTag.startsWith('=>', afterParenIdx)) return true;
        if (afterTag[afterParenIdx] === ':') {
          const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const closeRe = new RegExp(`</\\s*${escapedTag}\\s*>`);
          if (!closeRe.test(afterTag.slice(afterParenIdx + 1))) return true;
        }
      }
    }
    return false;
  };

  const isJsxTagAfterprev = (sigCh, prevSig, word, p) => {
    const isArrow = sigCh === '>' && prevSig === '=';
    if ((sigCh === '+' || sigCh === '-') && prevSig === sigCh) return false;
    const okPrev =
      isArrow ||
      sigCh === '' ||
      '(=?:,[!&|{};+-\n'.includes(sigCh) ||
      EXPR_START_KW.has(word);
    if (!okPrev) return false;
    if (src[p + 1] === '>') return true;
    const m = src.slice(p + 1).match(/^([A-Za-z_$][A-Za-z0-9_$.:-]*)/);
    if (!m) return false;
    if (!isTsx) return true;
    const afterTag = src.slice(p + 1 + m[1].length);
    if (isTsxGenericNotJsx(m[1], afterTag)) {
      return false;
    }
    return true;
  };

  const skipSpacesAndComments = (pos, preserveNewlines = true) => {
    while (pos < len) {
      const ch = src[pos];
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        if (preserveNewlines) out += ch;
        pos++;
        continue;
      }
      if (ch === '\n') {
        if (preserveNewlines) out += '\n';
        pos++;
        continue;
      }
      if (ch === '/' && src[pos + 1] === '/') {
        const end = src.indexOf('\n', pos + 2);
        pos = end === -1 ? len : end;
        continue;
      }
      if (ch === '/' && src[pos + 1] === '*') {
        const end = src.indexOf('*/', pos + 2);
        if (end === -1) return { pos: len, unclosed: true };
        if (preserveNewlines) {
          for (let k = pos; k < end + 2; k++) if (src[k] === '\n') out += '\n';
        }
        pos = end + 2;
        continue;
      }
      break;
    }
    return { pos, unclosed: false };
  };

  const readBalanced = (pos, openCh, closeCh, emitToOut = true) => {
    let depth = 0;
    let rbLastSig = '';
    let rbPrevSig = '';
    let rbLastWord = '';
    const pushRbSig = (c) => {
      rbPrevSig = rbLastSig;
      rbLastSig = c;
    };
    while (pos < len) {
      const ch = src[pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        if (emitToOut) out += ch;
        if (ch === '\n' && rbLastSig !== '\\') rbLastWord = '';
        pos++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = ch;
        let p = pos + 1;
        while (p < len) {
          if (src[p] === '\\') { p += 2; continue; }
          if (src[p] === q) { p++; break; }
          p++;
        }
        if (emitToOut) out += src.slice(pos, p);
        pushRbSig(q);
        rbLastWord = '';
        pos = p;
        continue;
      }
      if (ch === '`') {
        const tRes = scanTemplate(pos, emitToOut);
        if (!tRes.ok) return tRes;
        pushRbSig('`');
        rbLastWord = '';
        pos = tRes.pos;
        continue;
      }
      if (ch === '/' && src[pos + 1] === '/') {
        const end = src.indexOf('\n', pos + 2);
        const to = end === -1 ? len : end;
        if (emitToOut) out += src.slice(pos, to);
        pos = to;
        continue;
      }
      if (ch === '/' && src[pos + 1] === '*') {
        const end = src.indexOf('*/', pos + 2);
        if (end === -1) return { ok: false, error: 'Unterminated block comment' };
        if (emitToOut) out += src.slice(pos, end + 2);
        pos = end + 2;
        continue;
      }
      if (ch === '/' && (NON_DIV_PREV_CHARS.has(rbLastSig) || EXPR_START_KW.has(rbLastWord))) {
        let p = pos + 1;
        let inClass = false;
        while (p < len) {
          if (src[p] === '\\') { p += 2; continue; }
          if (src[p] === '[') { inClass = true; p++; continue; }
          if (src[p] === ']') { inClass = false; p++; continue; }
          if (src[p] === '/' && !inClass) { p++; break; }
          if (src[p] === '\n') break;
          p++;
        }
        while (p < len && /[a-z]/i.test(src[p])) p++;
        if (emitToOut) out += src.slice(pos, p);
        pushRbSig('/');
        rbLastWord = '';
        pos = p;
        continue;
      }
      if (ch === openCh) {
        depth++;
        if (emitToOut) out += ch;
        pushRbSig(ch);
        rbLastWord = '';
        pos++;
        continue;
      }
      if (ch === closeCh) {
        depth--;
        if (emitToOut) out += ch;
        pushRbSig(ch);
        rbLastWord = '';
        pos++;
        if (depth === 0) return { ok: true, pos };
        continue;
      }
      if (ch === '<' && openCh === '{' && isJsxTagAfterprev(rbLastSig, rbPrevSig, rbLastWord, pos)) {
        const jRes = scanJsxElement(pos, emitToOut);
        if (!jRes.ok) return jRes;
        pushRbSig(')');
        rbLastWord = '';
        pos = jRes.pos;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const wm = src.slice(pos).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
        const w = wm ? wm[0] : ch;
        if (emitToOut) out += w;
        rbLastWord = w;
        pushRbSig(w[w.length - 1]);
        pos += w.length;
        continue;
      }
      if (emitToOut) out += ch;
      pushRbSig(ch);
      rbLastWord = '';
      pos++;
    }
    return { ok: false, error: `Unterminated ${openCh}...${closeCh}` };
  };

  function scanTemplate(pos, emitToOut = true) {
    if (emitToOut) out += '`';
    pos++;
    while (pos < len) {
      const ch = src[pos];
      if (ch === '\\') {
        if (emitToOut) out += src.slice(pos, pos + 2);
        pos += 2;
        continue;
      }
      if (ch === '`') {
        if (emitToOut) out += '`';
        return { ok: true, pos: pos + 1 };
      }
      if (ch === '$' && src[pos + 1] === '{') {
        if (emitToOut) out += '$';
        const exprRes = readBalanced(pos + 1, '{', '}', emitToOut);
        if (!exprRes.ok) {
          return {
            ok: false,
            error: exprRes.error === 'Unterminated {...}' ? 'Unterminated template expression' : exprRes.error,
          };
        }
        pos = exprRes.pos;
        continue;
      }
      if (emitToOut) out += ch;
      pos++;
    }
    return { ok: false, error: 'Unterminated template literal' };
  }

  function captureJsxExpr(pos) {
    const beforeOut = out;
    out = '';
    const res = scanJsxExprContainer(pos, true);
    const rawInner = out;
    out = beforeOut;
    if (!res.ok) return res;
    return { ok: true, pos: res.pos, rawInner };
  }

  const countNewlinesInRange = (from, to) => {
    let count = 0;
    for (let k = from; k < to; k++) if (src[k] === '\n') count++;
    return count;
  };

  function scanJsxElement(pos, emit = true) {
    if (src[pos] !== '<') return { ok: false, error: 'Expected < for JSX' };
    pos++;
    const exprParts = [];
    let pendingNewlines = 0;
    let tagName = '';
    if (src[pos] === '>') {
      tagName = '';
      pos++;
    } else {
      const nameMatch = src.slice(pos).match(/^([A-Za-z_$][A-Za-z0-9_$.:-]*)/);
      if (!nameMatch) return { ok: false, error: 'Invalid JSX tag name' };
      tagName = nameMatch[1];
      pos += tagName.length;

      if (isTsx && src[pos] === '<' && src[pos + 1] !== '/' && src[pos + 1] !== '>') {
        let p = pos;
        let gDepth = 0;
        while (p < len) {
          if (src[p] === '<') {
            gDepth++;
            p++;
          } else if (src[p] === '>' && src[p - 1] !== '=') {
            gDepth--;
            p++;
            if (gDepth === 0) break;
          } else if (src[p] === '/' && src[p + 1] === '/') {
            const end = src.indexOf('\n', p + 2);
            p = end === -1 ? len : end;
          } else if (src[p] === '/' && src[p + 1] === '*') {
            const end = src.indexOf('*/', p + 2);
            if (end === -1) return { ok: false, error: 'Unterminated comment in TSX type arguments' };
            p = end + 2;
          } else if (src[p] === '`') {
            const tplRes = scanTemplate(p, false);
            if (!tplRes.ok) return tplRes;
            p = tplRes.pos;
          } else if (src[p] === "'" || src[p] === '"') {
            const q = src[p++];
            while (p < len && src[p] !== q) { if (src[p] === '\\') p++; p++; }
            p++;
          } else {
            p++;
          }
        }
        if (gDepth !== 0) return { ok: false, error: `Unterminated TSX type arguments on <${tagName}>` };
        pendingNewlines += countNewlinesInRange(pos, p);
        pos = p;
      }

      while (pos < len) {
        const ws = skipSpacesAndComments(pos, false);
        if (ws.unclosed) return { ok: false, error: 'Unterminated comment in JSX tag' };
        pendingNewlines += countNewlinesInRange(pos, ws.pos);
        pos = ws.pos;
        if (pos >= len) return { ok: false, error: `Unterminated JSX opening tag <${tagName}>` };
        if (src[pos] === '/' && src[pos + 1] === '>') {
          if (emit) {
            out += exprParts.length > 0 ? `[${exprParts.join(',')}]` : 'null';
            if (pendingNewlines > 0) out += '\n'.repeat(pendingNewlines);
          }
          return { ok: true, pos: pos + 2, exprParts, pendingNewlines };
        }
        if (src[pos] === '>') {
          pos++;
          break;
        }
        if (src[pos] === '{') {
          const exprRes = captureJsxExpr(pos);
          if (!exprRes.ok) return exprRes;
          const rawInner = exprRes.rawInner;
          const firstIdx = skipLeadingWsAndComments(rawInner, 0);
          if (!rawInner.startsWith('...', firstIdx)) {
            return { ok: false, error: `Expected spread attribute {...expr} in <${tagName}>` };
          }
          const spreadExpr = rawInner.slice(firstIdx + 3);
          if (skipLeadingWsAndComments(spreadExpr, 0) >= spreadExpr.length) {
            return { ok: false, error: `Empty spread attribute in <${tagName}>` };
          }
          exprParts.push(`(${spreadExpr})`);
          pos = exprRes.pos;
          continue;
        }
        const attrMatch = src.slice(pos).match(/^[A-Za-z_$][A-Za-z0-9_.:-]*/);
        if (!attrMatch) return { ok: false, error: `Unexpected token in JSX tag <${tagName}>` };
        pos += attrMatch[0].length;
        const afterAttrWs = skipSpacesAndComments(pos, false);
        if (afterAttrWs.unclosed) return { ok: false, error: 'Unterminated comment in JSX tag' };
        pendingNewlines += countNewlinesInRange(pos, afterAttrWs.pos);
        pos = afterAttrWs.pos;
        if (src[pos] === '=') {
          pos++;
          const afterEqWs = skipSpacesAndComments(pos, false);
          if (afterEqWs.unclosed) return { ok: false, error: 'Unterminated comment in JSX tag' };
          pendingNewlines += countNewlinesInRange(pos, afterEqWs.pos);
          pos = afterEqWs.pos;
          if (src[pos] === '"' || src[pos] === "'") {
            const q = src[pos++];
            while (pos < len && src[pos] !== q) {
              if (src[pos] === '\n') pendingNewlines++;
              pos++;
            }
            if (pos >= len) return { ok: false, error: `Unterminated string attribute in <${tagName}>` };
            pos++;
          } else if (src[pos] === '{') {
            const exprRes = captureJsxExpr(pos);
            if (!exprRes.ok) return exprRes;
            const rawInner = exprRes.rawInner;
            const firstIdx = skipLeadingWsAndComments(rawInner, 0);
            if (firstIdx >= rawInner.length) {
              return { ok: false, error: `Empty JSX attribute expression in <${tagName}>` };
            }
            exprParts.push(`(${rawInner})`);
            pos = exprRes.pos;
          } else if (src[pos] === '<') {
            const nested = scanJsxElement(pos, false);
            if (!nested.ok) return nested;
            if (nested.exprParts?.length) exprParts.push(...nested.exprParts);
            pendingNewlines += nested.pendingNewlines || 0;
            pos = nested.pos;
          } else {
            return { ok: false, error: `Invalid attribute value in <${tagName}>` };
          }
        }
      }
    }

    while (pos < len) {
      const ch = src[pos];
      if (ch === '<') {
        if (src[pos + 1] === '/') {
          let p = pos + 2;
          while (p < len && /\s/.test(src[p])) p++;
          let closeName = '';
          if (src[p] === '>') {
            closeName = '';
            p++;
          } else {
            const cm = src.slice(p).match(/^([A-Za-z_$][A-Za-z0-9_$.:-]*)\s*>/);
            if (!cm) return { ok: false, error: `Malformed closing JSX tag for <${tagName || ''}>` };
            closeName = cm[1];
            p += cm[0].length;
          }
          if (closeName !== tagName) {
            return { ok: false, error: `Mismatched JSX closing tag </${closeName}> for <${tagName}>` };
          }
          pendingNewlines += countNewlinesInRange(pos, p);
          if (emit) {
            out += exprParts.length > 0 ? `[${exprParts.join(',')}]` : 'null';
            if (pendingNewlines > 0) out += '\n'.repeat(pendingNewlines);
          }
          return { ok: true, pos: p, exprParts, pendingNewlines };
        }
        const childRes = scanJsxElement(pos, false);
        if (!childRes.ok) return childRes;
        if (childRes.exprParts?.length) exprParts.push(...childRes.exprParts);
        pendingNewlines += childRes.pendingNewlines || 0;
        pos = childRes.pos;
        continue;
      }
      if (ch === '{') {
        const exprRes = captureJsxExpr(pos);
        if (!exprRes.ok) return exprRes;
        const rawInner = exprRes.rawInner;
        const firstIdx = skipLeadingWsAndComments(rawInner, 0);
        if (firstIdx >= rawInner.length) {
          for (let k = 0; k < rawInner.length; k++) {
            if (rawInner[k] === '\n') pendingNewlines++;
          }
        } else if (rawInner.startsWith('...', firstIdx)) {
          const spreadExpr = rawInner.slice(firstIdx + 3);
          if (skipLeadingWsAndComments(spreadExpr, 0) >= spreadExpr.length) {
            return { ok: false, error: 'Empty JSX spread child' };
          }
          exprParts.push(`(${spreadExpr})`);
        } else {
          exprParts.push(`(${rawInner})`);
        }
        pos = exprRes.pos;
        continue;
      }
      if (ch === '\n') pendingNewlines++;
      pos++;
    }
    return { ok: false, error: `Unclosed JSX tag <${tagName || ''}>` };
  }

  function scanJsxExprContainer(pos, keepExpr) {
    const startOutLen = out.length;
    const res = readBalanced(pos, '{', '}', keepExpr);
    if (!res.ok) return res;
    if (keepExpr) {
      const inner = out.slice(startOutLen + 1, -1);
      out = out.slice(0, startOutLen) + inner;
    }
    return res;
  }

  while (i < len) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      out += ch;
      if (ch === '\n' && lastSigChar !== '\\') lastWord = '';
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i + 2);
      const to = end === -1 ? len : end;
      out += src.slice(i, to);
      i = to;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return { ok: false, error: 'Unterminated block comment', code: '' };
      out += src.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      let p = i + 1;
      while (p < len) {
        if (src[p] === '\\') { p += 2; continue; }
        if (src[p] === q) { p++; break; }
        p++;
      }
      out += src.slice(i, p);
      pushSigChar(q);
      lastWord = '';
      i = p;
      continue;
    }
    if (ch === '`') {
      const tRes = scanTemplate(i, true);
      if (!tRes.ok) return { ok: false, error: tRes.error, code: '' };
      pushSigChar('`');
      lastWord = '';
      i = tRes.pos;
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      let p = i + 1;
      let inClass = false;
      while (p < len) {
        if (src[p] === '\\') { p += 2; continue; }
        if (src[p] === '[') { inClass = true; p++; continue; }
        if (src[p] === ']') { inClass = false; p++; continue; }
        if (src[p] === '/' && !inClass) { p++; break; }
        if (src[p] === '\n') break;
        p++;
      }
      while (p < len && /[a-z]/i.test(src[p])) p++;
      out += src.slice(i, p);
      pushSigChar('/');
      lastWord = '';
      i = p;
      continue;
    }
    if (ch === '<' && canStartJsx()) {
      let isJsx = src[i + 1] === '>';
      if (!isJsx) {
        const tagM = src.slice(i + 1).match(/^([A-Za-z_$][A-Za-z0-9_$.:-]*)/);
        if (tagM) {
          if (!isTsx) {
            isJsx = true;
          } else {
            const afterTag = src.slice(i + 1 + tagM[1].length);
            isJsx = !isTsxGenericNotJsx(tagM[1], afterTag);
          }
        }
      }
      if (isJsx) {
        const jRes = scanJsxElement(i, true);
        if (!jRes.ok) return { ok: false, error: jRes.error, code: '' };
        pushSigChar(')');
        lastWord = '';
        i = jRes.pos;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const wm = src.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      const word = wm ? wm[0] : ch;
      out += word;
      lastWord = word;
      pushSigChar(word[word.length - 1]);
      i += word.length;
      continue;
    }
    out += ch;
    pushSigChar(ch);
    lastWord = '';
    i++;
  }
  return { ok: true, code: out, error: null };
}

/**
 * Нуль-токенная проверка синтаксиса строки содержимого строго в ОЗУ (без записи на диск).
 * Не триггерит файловые вотчеры и dev-серверы проекта.
 * @param {string} content Текстовое содержимое файла
 * @param {string} [filePath=''] Путь к файлу для определения расширения и имени
 * @returns {{ valid: boolean, checked: boolean, checker: string, error: string|null }}
 */
export function verifyContentSyntax(content, filePath = '') {
  if (content === null || content === undefined || typeof content !== 'string') {
    return { valid: true, checked: false, checker: 'none', error: null };
  }

  const ext = filePath ? extname(filePath).toLowerCase() : '';
  const sha1 = ext ? computeSyntaxSha1(ext, content) : '';
  const cleanContent = content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;

  // 1. JavaScript / ESM (.js, .mjs)
  if (ext === '.js' || ext === '.mjs') {
    const res = checkJsSyntaxFast(cleanContent, filePath || 'in-memory.mjs', 'node --input-type=module --check');
    if (res.valid && res.checked && sha1) recordVerifiedSyntaxHash(sha1);
    return res;
  }

  // 1a. JSX / TSX (.jsx, .tsx)
  if (ext === '.jsx' || ext === '.tsx') {
    const isTsx = ext === '.tsx';
    const jsxRes = stripJsxForSyntaxCheck(cleanContent, isTsx);
    if (!jsxRes.ok) {
      return {
        valid: false,
        checked: true,
        checker: isTsx ? 'tsx-jsx-parser' : 'jsx-parser',
        error: jsxRes.error || 'JSX syntax error',
      };
    }
    let checkCode = jsxRes.code;
    if (isTsx) {
      if (typeof nodeModule.stripTypeScriptTypes !== 'function') {
        return { valid: true, checked: false, checker: 'tsx-strip (unavailable)', error: null };
      }
      try {
        checkCode = nodeModule.stripTypeScriptTypes(checkCode, { mode: 'strip' });
      } catch (err) {
        if (err?.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
          return { valid: true, checked: false, checker: 'tsx-strip (skipped enum/ns)', error: null };
        }
        return {
          valid: false,
          checked: true,
          checker: 'tsx-strip (node:module stripTypeScriptTypes)',
          error: String(err?.message || err),
        };
      }
    }
    const jsRes = checkJsSyntaxFast(
      checkCode,
      filePath || (isTsx ? 'in-memory.tsx' : 'in-memory.jsx'),
      isTsx ? 'tsx-strip + js-check' : 'jsx-strip + js-check'
    );
    if (jsRes.valid && jsRes.checked && sha1) recordVerifiedSyntaxHash(sha1);
    return jsRes;
  }

  // 1b. TypeScript (.ts, .mts, .cts) via Node built-in stripTypeScriptTypes (skip ambient .d.ts/.d.mts/.d.cts declarations)
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    if (/\.d\.[cm]?ts$/i.test(filePath)) {
      return { valid: true, checked: false, checker: 'ts-declaration (skipped)', error: null };
    }
    if (typeof nodeModule.stripTypeScriptTypes !== 'function') {
      return { valid: true, checked: false, checker: 'ts-strip (unavailable)', error: null };
    }
    let stripped = '';
    try {
      stripped = nodeModule.stripTypeScriptTypes(cleanContent, { mode: 'strip' });
    } catch (err) {
      if (err?.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
        return { valid: true, checked: false, checker: 'ts-strip (skipped enum/ns)', error: null };
      }
      return {
        valid: false,
        checked: true,
        checker: 'node:module stripTypeScriptTypes',
        error: String(err?.message || err),
      };
    }
    const jsRes = checkJsSyntaxFast(
      stripped,
      filePath || 'in-memory.ts',
      'stripTypeScriptTypes + js-check'
    );
    if (jsRes.valid && jsRes.checked && sha1) recordVerifiedSyntaxHash(sha1);
    return jsRes;
  }

  // 2. CommonJS (.cjs)
  if (ext === '.cjs') {
    try {
      new vm.Script(cleanContent, { filename: filePath || 'in-memory.cjs' });
      if (sha1) recordVerifiedSyntaxHash(sha1);
      return { valid: true, checked: true, checker: 'vm.Script (.cjs)', error: null };
    } catch (err) {
      return {
        valid: false,
        checked: true,
        checker: 'vm.Script (.cjs)',
        error: String(err?.message || err),
      };
    }
  }

  // 3. JSON (.json)
  if (ext === '.json') {
    try {
      JSON.parse(cleanContent);
      if (sha1) recordVerifiedSyntaxHash(sha1);
      return { valid: true, checked: true, checker: 'JSON.parse', error: null };
    } catch (err) {
      return {
        valid: false,
        checked: true,
        checker: 'JSON.parse',
        error: String(err?.message || err),
      };
    }
  }

  // 4. HTML / HTM (.html, .htm) — извлечение встроенных скриптов
  if (ext === '.html' || ext === '.htm') {
    try {
      const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
      let match;
      let scriptIndex = 0;
      let checkedScripts = 0;
      let moduleSubprocessCount = 0;

      while ((match = scriptRegex.exec(cleanContent)) !== null) {
        scriptIndex += 1;
        const attrs = match[1] || '';
        const code = match[2] || '';

        // Пропускаем внешние скрипты с src="..."
        if (/\bsrc\s*=/i.test(attrs)) {
          continue;
        }

        // Пропускаем нестандартные типы (json, template и т.д.)
        if (/\btype\s*=\s*["']?(?!module|text\/javascript|application\/javascript)[a-zA-Z0-9_\/-]+/i.test(attrs)) {
          continue;
        }

        if (!code.trim()) continue;

        try {
          if (/\btype\s*=\s*["']?module\b/i.test(attrs)) {
            if (!/\b(?:import|export)\b|\bawait\b/.test(code)) {
              new vm.Script(`"use strict";\n${code}`, { filename: `${filePath || 'inline'}#inline_script_${scriptIndex}` });
              checkedScripts += 1;
            } else if (moduleSubprocessCount < 3) {
              moduleSubprocessCount += 1;
              execFileSync(process.execPath, ['--input-type=module', '--check'], {
                input: code,
                timeout: 4000,
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'pipe'],
              });
              checkedScripts += 1;
            }
          } else {
            new vm.Script(code, { filename: `${filePath || 'inline'}#inline_script_${scriptIndex}` });
            checkedScripts += 1;
          }
        } catch (scriptErr) {
          if (isSubprocessTimeoutError(scriptErr)) {
            continue;
          }
          const errMsg = scriptErr?.stderr?.toString() || scriptErr?.stdout?.toString() || scriptErr?.message || String(scriptErr);
          return {
            valid: false,
            checked: true,
            checker: /\btype\s*=\s*["']?module\b/i.test(attrs) ? `node --check (inline #${scriptIndex} module)` : `vm.Script (inline #${scriptIndex})`,
            error: errMsg.trim(),
          };
        }
      }

      if (checkedScripts > 0 && sha1) recordVerifiedSyntaxHash(sha1);
      return { valid: true, checked: checkedScripts > 0, checker: 'vm.Script (html in-memory)', error: null };
    } catch (err) {
      return {
        valid: false,
        checked: true,
        checker: 'html-parser',
        error: String(err?.message || err),
      };
    }
  }

  // 5. Python (.py)
  if (ext === '.py') {
    try {
      execFileSync('python', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], {
        input: cleanContent,
        timeout: 4000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (sha1) recordVerifiedSyntaxHash(sha1);
      return { valid: true, checked: true, checker: 'python-ast', error: null };
    } catch (err) {
      const errMsg = (err.stderr?.toString() || err.stdout?.toString() || err.message || '').trim();
      const isRealSyntaxErr = /(?:SyntaxError|IndentationError|TabError|Traceback|ValueError|File\s+")/i.test(errMsg);
      if (err.code === 'ENOENT' || err.code === 'EACCES' || err.status === 9009 || err.status === 49 || !isRealSyntaxErr) {
        return { valid: true, checked: false, checker: 'python-ast (missing)', error: null };
      }
      return {
        valid: false,
        checked: true,
        checker: 'python-ast',
        error: errMsg || 'Python syntax error',
      };
    }
  }

  return { valid: true, checked: false, checker: 'none', error: null };
}

/**
 * Нуль-токенная локальная проверка синтаксиса файла без вызова LLM.
 * Использует in-process кэш SHA-1 (избегает дублирующего запуска node --check в PostToolUse после PreToolUse).
 * @param {string} filePath Путь к проверяемому файлу.
 * @returns {{ valid: boolean, checked: boolean, checker: string, error: string|null }}
 */
export function verifyFileSyntax(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { valid: true, checked: false, checker: 'none', error: null };
  }

  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    return { valid: false, checked: true, checker: 'fs', error: `File not found: ${absPath}` };
  }

  const ext = extname(absPath).toLowerCase();
  const inProcExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.json', '.html', '.htm']);

  if (inProcExts.has(ext)) {
    try {
      const st = statSync(absPath);
      if (!st.isFile()) {
        return { valid: false, checked: true, checker: 'fs', error: `Not a file: ${absPath}` };
      }
      if (st.size > 4 * 1024 * 1024) {
        return { valid: true, checked: false, checker: 'skip (>4MB)', error: null };
      }
      const rawContent = readFileSync(absPath, 'utf-8');
      const sha1 = computeSyntaxSha1(ext, rawContent);
      if (hasVerifiedSyntaxHash(sha1)) {
        return { valid: true, checked: true, checker: 'sha1-cache (pre-verified)', error: null };
      }
      return verifyContentSyntax(rawContent, absPath);
    } catch (err) {
      return {
        valid: false,
        checked: true,
        checker: 'fs',
        error: String(err?.message || err),
      };
    }
  }

  // Python (.py) — validate in-memory via python ast.parse (zero __pycache__ writes, works in read-only dirs)
  if (ext === '.py') {
    let rawContent = '';
    try {
      const st = statSync(absPath);
      if (!st.isFile()) {
        return { valid: false, checked: true, checker: 'fs', error: `Not a file: ${absPath}` };
      }
      if (st.size > 4 * 1024 * 1024) {
        return { valid: true, checked: false, checker: 'skip (>4MB)', error: null };
      }
      rawContent = readFileSync(absPath, 'utf-8');
    } catch (err) {
      return {
        valid: false,
        checked: true,
        checker: 'fs',
        error: String(err?.message || err),
      };
    }
    const sha1 = computeSyntaxSha1(ext, rawContent);
    if (hasVerifiedSyntaxHash(sha1)) {
      return { valid: true, checked: true, checker: 'sha1-cache (pre-verified)', error: null };
    }
    return verifyContentSyntax(rawContent, absPath);
  }

  // Для остальных расширений (.css, .md, .txt и др.)
  return { valid: true, checked: false, checker: 'none', error: null };
}

/**
 * Проверяет синтаксис файла и обновляет состояние авто-эскалации в cascade-state.json.
 * @param {object} params Параметры проверки.
 * @param {string} params.filePath Путь к файлу.
 * @param {string} [params.conversationId=''] ID диалога.
 * @param {string} [params.modelName=''] Имя активной модели.
 * @returns {{ valid: boolean, checked: boolean, checker: string, error: string|null, escalated: boolean }}
 */
const CASCADE_TTL_MS = 30 * 60 * 1000;
const UNSAFE_CASCADE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

function sanitizeCascadeKey(rawKey, fallback = 'default') {
  const trimmed = String(rawKey ?? '').trim();
  if (!trimmed || UNSAFE_CASCADE_KEYS.has(trimmed)) return fallback;
  return trimmed;
}

function normalizeCascadeStore(raw) {
  const now = Date.now();
  const alerts = Object.create(null);
  if (raw && typeof raw === 'object') {
    if (raw.alerts && typeof raw.alerts === 'object' && !Array.isArray(raw.alerts)) {
      for (const [k, v] of Object.entries(raw.alerts)) {
        if (!k || UNSAFE_CASCADE_KEYS.has(k) || !v || !v.filePath) continue;
        const ts = v.failedAt ? Date.parse(v.failedAt) : 0;
        if (!ts || now - ts <= CASCADE_TTL_MS) {
          alerts[k] = v;
        }
      }
    }
    if (raw.activeAlert && raw.activeAlert.filePath) {
      const key = sanitizeCascadeKey(raw.activeAlert.conversationId, 'default');
      const ts = raw.activeAlert.failedAt ? Date.parse(raw.activeAlert.failedAt) : 0;
      if ((!ts || now - ts <= CASCADE_TTL_MS) && !Object.hasOwn(alerts, key)) {
        alerts[key] = raw.activeAlert;
      }
    }
  }
  return { alerts, lastCheckedAt: raw?.lastCheckedAt || null };
}

export function recordVerifyAndCheckCascade(opts = {}) {
  const {
    filePath = '',
    conversationId = '',
    modelName = '',
    workspaceRoot = '',
    rootDir = '',
  } = opts && typeof opts === 'object' ? opts : {};
  const cleanFile = typeof filePath === 'string' ? filePath.trim() : '';
  if (!cleanFile) {
    return { valid: true, checked: false, checker: 'skip', error: null, escalated: false };
  }
  const baseRoot = typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? workspaceRoot.trim()
    : (typeof rootDir === 'string' && rootDir.trim() ? rootDir.trim() : '');
  const absPath = isAbsolute(cleanFile) ? resolve(cleanFile) : (baseRoot ? resolve(baseRoot, cleanFile) : resolve(cleanFile));
  const result = verifyFileSyntax(absPath);
  const convKey = sanitizeCascadeKey(conversationId, 'default');

  if (!result.valid) {
    ensureCacheDir();
    // Atomic locked RMW prevents overwriting concurrent cascade updates across subagents
    updateJsonAtomicSync(getCascadeStateFile(), () => ({ alerts: {} }), (raw) => {
      const state = normalizeCascadeStore(raw);
      const nowIso = new Date().toISOString();
      state.alerts[convKey] = {
        filePath: absPath,
        checker: result.checker,
        error: String(result.error || '').slice(0, 600),
        failedAt: nowIso,
        conversationId: String(conversationId || ''),
        modelName: String(modelName || ''),
        escalateTo: 'pro',
      };
      state.lastCheckedAt = nowIso;
      return state;
    });
  } else {
    const existing = normalizeCascadeStore(loadCascadeState());
    const norm = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
    const curAlert = Object.hasOwn(existing.alerts, convKey) ? existing.alerts[convKey] : null;
    if (curAlert && norm(curAlert.filePath) === norm(absPath)) {
      ensureCacheDir();
      updateJsonAtomicSync(getCascadeStateFile(), () => ({ alerts: {} }), (raw) => {
        const state = normalizeCascadeStore(raw);
        if (Object.hasOwn(state.alerts, convKey) && state.alerts[convKey] && norm(state.alerts[convKey].filePath) === norm(absPath)) {
          delete state.alerts[convKey];
          state.lastCheckedAt = new Date().toISOString();
        }
        return state;
      });
    }
  }

  return {
    ...result,
    escalated: !result.valid,
  };
}

/**
 * Formats live LSP diagnostics returned by /hook/post-edit into a compact PostToolUse hint.
 * @param {string} [filePath='']
 * @param {object} [lspRes={}]
 * @returns {string}
 */
export function formatLspDiagnosticsHint(filePath = '', lspRes = {}) {
  const safeRes = lspRes && typeof lspRes === 'object' && !Array.isArray(lspRes) ? lspRes : {};
  const rawAlert = typeof safeRes.lspAlert === 'string' ? safeRes.lspAlert.trim() : '';
  const diags = Array.isArray(safeRes.lspDiagnostics)
    ? safeRes.lspDiagnostics
    : (Array.isArray(safeRes.diagnostics) ? safeRes.diagnostics : []);
  const errors = diags.filter((d) => d && Number(d.severity) === 1);
  if (rawAlert) {
    const clean = rawAlert.replace(/^🧬\s*/, '').trim();
    return /^\[LSP Type Check\]/i.test(clean) ? `🧬 ${clean}` : `🧬 [LSP Type Check] ${clean}`;
  }
  if (errors.length === 0) return '';
  const fileLabel = filePath ? basename(String(filePath)) : 'file';
  const summary = errors
    .slice(0, 3)
    .map((d) => `L${Number(d.line || 1)}:${Number(d.character || 1)} ${String(d.message || '').trim()}`)
    .join(' | ');
  return `🧬 [LSP Type Check] ${fileLabel}: ${summary}`.slice(0, 420);
}

/**
 * Просматривает текущий активный алерт каскада без удаления.
 * @param {string} [conversationId=''] Ключ диалога/воркера для изоляции
 * @returns {object|null} Активный алерт или null.
 */
export function peekCascadeAlert(conversationId = '') {
  const state = normalizeCascadeStore(loadCascadeState());
  const rawTrimmed = String(conversationId ?? '').trim();
  if (rawTrimmed) {
    if (UNSAFE_CASCADE_KEYS.has(rawTrimmed)) return null;
    return Object.hasOwn(state.alerts, rawTrimmed) ? state.alerts[rawTrimmed] : null;
  }
  return (Object.hasOwn(state.alerts, 'default') ? state.alerts.default : null) || Object.values(state.alerts)[0] || null;
}

/**
 * Извлекает и очищает активный алерт каскада (для инъекции в следующий промпт).
 * @param {string} [conversationId=''] Ключ диалога/воркера для изоляции
 * @returns {object|null} Извлечённый алерт или null.
 */
export function popCascadeAlert(conversationId = '') {
  const rawTrimmed = String(conversationId ?? '').trim();
  if (rawTrimmed && UNSAFE_CASCADE_KEYS.has(rawTrimmed)) return null;
  const key = rawTrimmed;
  const current = normalizeCascadeStore(loadCascadeState());
  const hasCandidate = key ? Object.hasOwn(current.alerts, key) : Object.keys(current.alerts).length > 0;
  if (!hasCandidate) return null;
  let popped = null;
  ensureCacheDir();
  updateJsonAtomicSync(getCascadeStateFile(), () => ({ alerts: {} }), (raw) => {
    const state = normalizeCascadeStore(raw);
    const targetKey = key || (Object.hasOwn(state.alerts, 'default') ? 'default' : Object.keys(state.alerts)[0]);
    if (targetKey && Object.hasOwn(state.alerts, targetKey)) {
      popped = state.alerts[targetKey];
      delete state.alerts[targetKey];
      state.lastCheckedAt = new Date().toISOString();
    }
    return state;
  });
  return popped;
}

/**
 * Выявляет локальные микро-тесты, затронутые изменением целевого файла (Test-Impact Discovery, Модуль #5).
 * Ищет прямые парные тесты и тесты среди обратных импортёров (до 2 файлов).
 * @param {string} [rootDir=process.cwd()] Корневая папка проекта
 * @param {string} targetFilePath Путь к изменённому файлу
 * @param {Array<string|object>} [reverseImporters=[]] Массив обратных импортёров
 * @returns {string[]} До 2 абсолютных путей к существующим тестовым файлам
 */
export function discoverImpactedTests(rootDir = process.cwd(), targetFilePath = '', reverseImporters = [], maxTests = 6) {
  if (!targetFilePath || typeof targetFilePath !== 'string') {
    return [];
  }
  const limit = Math.max(1, Math.min(12, Number(maxTests) || 6));

  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, targetFilePath);
  const normKey = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const targetKey = normKey(absTarget);
  const targetDir = dirname(absTarget);
  const targetExt = extname(absTarget);
  const targetBase = basename(absTarget);
  const stem = targetExt ? targetBase.slice(0, targetBase.length - targetExt.length) : targetBase;

  // Кандидаты парных тестов
  const candidateNames = [
    `${stem}.test.mjs`,
    `${stem}.test.js`,
    `${stem}.test.cjs`,
    `${stem}.spec.mjs`,
    `${stem}.spec.js`,
    `${stem}.spec.cjs`,
    `test_${stem}.py`,
    `${stem}_test.py`,
  ];

  const searchDirs = [
    targetDir,
    join(targetDir, 'tests'),
    join(targetDir, 'test'),
    join(targetDir, '__tests__'),
    join(absRoot, 'tests'),
    join(absRoot, 'test'),
    join(absRoot, '__tests__'),
  ];

  // Зеркальная структура в тестовых папках репозитория (корректно и для абсолютных путей на Windows)
  const relFromRoot = relative(absRoot, absTarget).replace(/\\/g, '/');
  if (relFromRoot && !relFromRoot.startsWith('..') && !isAbsolute(relFromRoot)) {
    const relDir = dirname(relFromRoot);
    if (relDir && relDir !== '.') {
      searchDirs.push(join(absRoot, 'tests', relDir));
      searchDirs.push(join(absRoot, 'test', relDir));
      searchDirs.push(join(absRoot, '__tests__', relDir));
    }
  }

  const foundTests = new Map();
  const addFoundTest = (candidatePath) => {
    const key = normKey(candidatePath);
    if (key === targetKey || foundTests.has(key)) return false;
    if (existsSync(candidatePath)) {
      try {
        if (statSync(candidatePath).isFile()) {
          foundTests.set(key, candidatePath);
          return true;
        }
      } catch {}
    }
    return false;
  };

  // Если сам targetFilePath уже является тестовым файлом и существует на диске — сразу включаем его первым элементом
  const isDirectTest = /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(targetBase) || /^(?:test_.*|.*_test)\.py$/i.test(targetBase);
  if (isDirectTest && existsSync(absTarget)) {
    try {
      if (statSync(absTarget).isFile()) {
        foundTests.set(targetKey, absTarget);
      }
    } catch {}
  }

  // а) Поиск прямых парных файлов рядом или в test-папках
  for (const dir of searchDirs) {
    for (const name of candidateNames) {
      if (addFoundTest(resolve(dir, name)) && foundTests.size >= limit) {
        break;
      }
    }
    if (foundTests.size >= limit) break;
  }

  // б) Поиск среди файлов массива reverseImporters
  if (foundTests.size < limit && Array.isArray(reverseImporters)) {
    for (const item of reverseImporters) {
      const itemPath = typeof item === 'string' ? item : item?.file;
      if (!itemPath || typeof item !== 'undefined' && typeof itemPath !== 'string') continue;

      const norm = itemPath.replace(/\\/g, '/');
      const normRel = isAbsolute(itemPath)
        ? relative(absRoot, resolve(itemPath)).replace(/\\/g, '/')
        : norm.replace(/^\.\//, '');
      const base = basename(norm).toLowerCase();

      // Защита: не запускаем сквозные e2e сценарии, если они не названы .test. / .spec.
      if (
        (/(?:^|\/)scratch\/e2e/i.test(normRel) || base.startsWith('e2e_') || base.startsWith('e2e.')) &&
        !base.includes('.test.') &&
        !base.includes('.spec.')
      ) {
        continue;
      }

      const isTestFile =
        base.includes('.test.') ||
        base.includes('.spec.') ||
        base.startsWith('test_') ||
        base.includes('_test.');

      if (isTestFile && addFoundTest(resolve(absRoot, itemPath)) && foundTests.size >= limit) {
        break;
      }
    }
  }

  return Array.from(foundTests.values()).slice(0, limit);
}

export function formatCompactProcessError(err, fallbackMsg = 'Process failed') {
  const stderrStr = (err?.stderr?.toString() || '').trim();
  const stdoutStr = (err?.stdout?.toString() || '').trim();
  const msgStr = (err?.message || '').trim();
  const rawMsg = [stderrStr, stdoutStr].filter(Boolean).join('\n') || msgStr;
  const lines = rawMsg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const filteredLines = lines.filter(
    (l) =>
      !/^[ℹi]\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/i.test(l) &&
      !/^(?:[✔✓]|ok\s+\d+\b|TAP\s+version)/i.test(l)
  );
  const pool = filteredLines.length > 0 ? filteredLines : lines;
  const errHeader =
    pool.find((l) => /(?:AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|\bError:|error\[)/i.test(l)) ||
    pool.find((l) => /(?:✖|not ok\b|\bFAIL\b)/i.test(l)) ||
    pool[0] ||
    '';
  const frameLine =
    pool.find((l) => /^at\s+/.test(l) && !l.includes('node:internal')) ||
    pool.find((l) => /^at\s+/.test(l)) ||
    '';
  const smartSummary = [errHeader, frameLine].filter(Boolean).join(' | ');
  if (smartSummary.length >= 12) return smartSummary.slice(0, 450);
  return (rawMsg.length > 450 ? rawMsg.slice(0, 450) : rawMsg) || fallbackMsg;
}

function isInsideWorkspaceRealpath(absRoot, candidatePath) {
  try {
    const rootReal = realpathSync(absRoot);
    const binReal = realpathSync(candidatePath);
    const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
    const normBin = process.platform === 'win32' ? binReal.toLowerCase() : binReal;
    return normBin === normRoot || normBin.startsWith(normRoot + (normRoot.endsWith('\\') || normRoot.endsWith('/') ? '' : (process.platform === 'win32' ? '\\' : '/')));
  } catch {
    return false;
  }
}

function hasDeclaredPackageDep(absRoot, depNames = []) {
  try {
    const pkgPath = join(absRoot, 'package.json');
    if (!existsSync(pkgPath)) return false;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (!pkg || typeof pkg !== 'object') return false;
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const sec = pkg[field];
      if (!sec || typeof sec !== 'object') continue;
      if (depNames.some((n) => Object.hasOwn(sec, n))) return true;
    }
  } catch {}
  return false;
}

function findCommandOnPath(cmdName = '') {
  if (!cmdName || typeof cmdName !== 'string') return '';
  const pathEntries = String(process.env.PATH || process.env.Path || '')
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"+|"+$/g, '').trim())
    .filter(Boolean);
  if (pathEntries.length === 0) return '';
  const hasExt = Boolean(extname(cmdName));
  const exts = process.platform === 'win32' && !hasExt
    ? String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of pathEntries) {
    for (const ext of exts) {
      const candidate = join(dir, hasExt ? cmdName : `${cmdName}${ext}`);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return '';
}

function isCommandOnPath(cmdName = '') {
  return Boolean(findCommandOnPath(cmdName));
}

function resolveNpmCmdShimNodeEntry(cmdPath = '') {
  try {
    if (!cmdPath || !existsSync(cmdPath)) return null;
    const st = statSync(cmdPath);
    if (!st.isFile() || st.size > 16384) return null;
    const txt = readFileSync(cmdPath, 'utf8');
    let relEntry = null;
    let nodeFlags = [];
    for (const line of txt.split(/\r?\n/)) {
      const m =
        line.match(/"(?:%_prog%|node(?:\.exe)?)"([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i) ||
        line.match(/\bnode(?:\.exe)?([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i);
      if (!m || !m[2] || !/[ \t]$/.test(m[1])) continue;
      if (/^(?:[\\/]{2}|[A-Za-z]:)/.test(m[2])) continue;
      const flags = m[1].trim();
      const flagTokens = flags ? flags.split(/\s+/) : [];
      if (flagTokens.length > 0 && !flagTokens.every((tok) => tok.startsWith('--') && tok.length > 2)) continue;
      relEntry = m[2];
      nodeFlags = flagTokens;
      break;
    }
    if (!relEntry) return null;
    const entry = resolve(dirname(cmdPath), relEntry.replace(/[\\/]+/g, process.platform === 'win32' ? '\\' : '/'));
    if (existsSync(entry) && statSync(entry).isFile()) {
      return { bin: process.execPath, prefixArgs: [...nodeFlags, entry] };
    }
  } catch {}
  return null;
}

/**
 * Detects local multi-threaded oxlint or biome binary in workspace (cached 60s).
 * @param {string} rootDir
 * @returns {{ tool: 'oxlint'|'biome', bin: string } | null}
 */
export function detectWorkspaceFastLinter(rootDir = process.cwd()) {
  const absRoot = resolve(rootDir);
  const cacheKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const cached = fastLinterDetectCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.ts < FAST_LINTER_CACHE_TTL_MS) {
    return cached.spec;
  }

  const isWin = process.platform === 'win32';
  const oxBare = isWin ? 'oxlint.cmd' : 'oxlint';
  const biomeBare = isWin ? 'biome.cmd' : 'biome';
  const oxBin = join(absRoot, 'node_modules', '.bin', oxBare);
  const biomeBin = join(absRoot, 'node_modules', '.bin', biomeBare);
  const hasOxConfig =
    existsSync(join(absRoot, '.oxlintrc.json')) ||
    existsSync(join(absRoot, '.oxlintrc.jsonc')) ||
    existsSync(join(absRoot, 'oxlint.config.ts'));
  const hasBiomeConfig = existsSync(join(absRoot, 'biome.json')) || existsSync(join(absRoot, 'biome.jsonc'));
  const hasOxDeclared = hasOxConfig || hasDeclaredPackageDep(absRoot, ['oxlint']);
  const hasBiomeDeclared = hasBiomeConfig || hasDeclaredPackageDep(absRoot, ['@biomejs/biome', 'biome']);
  let spec = null;

  if (existsSync(oxBin) && hasOxDeclared && isInsideWorkspaceRealpath(absRoot, oxBin)) {
    spec = { tool: 'oxlint', bin: oxBin };
  } else if (hasOxConfig && isCommandOnPath(oxBare)) {
    spec = { tool: 'oxlint', bin: oxBare };
  } else if (existsSync(biomeBin) && hasBiomeDeclared && isInsideWorkspaceRealpath(absRoot, biomeBin)) {
    spec = { tool: 'biome', bin: biomeBin };
  } else if (hasBiomeConfig && isCommandOnPath(biomeBare)) {
    spec = { tool: 'biome', bin: biomeBare };
  }

  if (fastLinterDetectCache.has(cacheKey)) {
    fastLinterDetectCache.delete(cacheKey);
  } else if (fastLinterDetectCache.size >= MAX_FAST_LINTER_CACHE) {
    const oldestKey = fastLinterDetectCache.keys().next().value;
    if (oldestKey !== undefined) fastLinterDetectCache.delete(oldestKey);
  }
  fastLinterDetectCache.set(cacheKey, { ts: now, spec });
  return spec;
}

const UNSAFE_WIN_CMD_META_RE = /[&|;<>^%!`\r\n"]|\\$/;

/**
 * Runs fast local multi-threaded oxlint/biome precheck on edited file (<= 1200ms).
 */
export async function runFastLinterPrecheck({
  rootDir = process.cwd(),
  filePath = '',
  timeoutMs = 1200,
  linterSpec = null,
  signal = undefined,
} = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return { ran: false, valid: true, tool: null, durationMs: 0, error: null };
  }
  const targetAbs = resolve(rootDir, filePath);
  const ext = extname(targetAbs).toLowerCase();
  if (!FAST_LINTER_EXTS.has(ext) || !existsSync(targetAbs)) {
    return { ran: false, valid: true, tool: null, durationMs: 0, error: null };
  }

  const spec = linterSpec || detectWorkspaceFastLinter(rootDir);
  if (!spec) {
    return { ran: false, valid: true, tool: null, durationMs: 0, error: null };
  }

  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(spec.bin);
  if (isWinCmd && (UNSAFE_WIN_CMD_META_RE.test(targetAbs) || UNSAFE_WIN_CMD_META_RE.test(String(spec.bin || '')))) {
    return { ran: false, valid: true, tool: spec.tool, durationMs: 0, skippedUnsafePath: true, error: null };
  }

  const budget = Math.min(1200, Math.max(150, Number(timeoutMs) || 1200));
  const args = spec.tool === 'oxlint'
    ? ['--quiet', targetAbs]
    : ['check', '--diagnostic-level=error', targetAbs];
  const t0 = Date.now();
  try {
    let resolvedWinNodeShim = null;
    if (isWinCmd) {
      const cmdPath = isAbsolute(spec.bin)
        ? spec.bin
        : (existsSync(join(rootDir, spec.bin)) ? join(rootDir, spec.bin) : findCommandOnPath(spec.bin));
      if (cmdPath) {
        resolvedWinNodeShim = resolveNpmCmdShimNodeEntry(cmdPath);
      }
    }
    const quoteCmdArg = (s) => `"${String(s).replace(/"/g, '""')}"`;
    const useCmdWrapper = isWinCmd && !resolvedWinNodeShim;
    const runBin = resolvedWinNodeShim
      ? resolvedWinNodeShim.bin
      : (useCmdWrapper ? (process.env.ComSpec || 'cmd.exe') : spec.bin);
    const runArgs = resolvedWinNodeShim
      ? [...resolvedWinNodeShim.prefixArgs, ...args]
      : (useCmdWrapper
        ? ['/d', '/s', '/c', `"${[quoteCmdArg(spec.bin), ...args.map(quoteCmdArg)].join(' ')}"`]
        : args);
    await execFileAsync(runBin, runArgs, {
      cwd: rootDir,
      timeout: budget,
      signal,
      windowsHide: true,
      windowsVerbatimArguments: useCmdWrapper,
    });
    return { ran: true, valid: true, tool: spec.tool, durationMs: Date.now() - t0, error: null };
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
      return { ran: false, valid: true, tool: spec.tool, durationMs: Date.now() - t0, aborted: true, error: null };
    }
    if (
      err?.killed ||
      err?.signal === 'SIGTERM' ||
      err?.signal === 'SIGKILL' ||
      err?.code === 'ETIMEDOUT' ||
      /timed?\s*out/i.test(String(err?.message || ''))
    ) {
      return { ran: false, valid: true, tool: spec.tool, durationMs: Date.now() - t0, timedOut: true, error: null };
    }
    const errText = `${err?.stderr?.toString?.() || ''} ${err?.message || ''}`;
    const missingWinCmd =
      isWinCmd &&
      (err?.code === 9009 ||
        err?.status === 9009 ||
        /not recognized as an internal or external command|не является внутренней или внешней командой|cannot find the path specified/i.test(errText) ||
        (!isAbsolute(spec.bin) && !existsSync(join(rootDir, spec.bin)) && !isCommandOnPath(spec.bin)));
    if (err?.code === 'ENOENT' || missingWinCmd) {
      return { ran: false, valid: true, tool: null, durationMs: Date.now() - t0, error: null };
    }
    return {
      ran: true,
      valid: false,
      tool: spec.tool,
      durationMs: Date.now() - t0,
      error: formatCompactProcessError(err, `${spec.tool} failed`),
    };
  }
}

/**
 * Запускает выявленные локальные микро-тесты параллельно на пуле потоков с опциональным быстрым линтером.
 * При сбое немедленно прерывает соседние дочерние процессы и фиксирует алерт в cascade-state.json.
 * @returns {Promise<{ ran: boolean, valid: boolean, testFiles: string[], durationMs: number, parallelWorkersUsed?: number, linterResult?: object|null, error: string|null }>}
 */
export async function runImpactedMicroTests({
  rootDir = process.cwd(),
  filePath = '',
  reverseImporters = [],
  timeoutMs = 4500,
  runLinterPrecheck = true,
  linterSpec = null,
  conversationId = '',
} = {}) {
  const cpuCfg = loadCpuConfig();
  const limit = cpuCfg.cpuParallelVerify ? 6 : 2;
  const testFiles = discoverImpactedTests(rootDir, filePath, reverseImporters, limit);
  const resolvedLinter = runLinterPrecheck ? (linterSpec || detectWorkspaceFastLinter(rootDir)) : null;

  if ((!testFiles || testFiles.length === 0) && !resolvedLinter) {
    return { ran: false, valid: true, timedOut: false, testFiles: [], durationMs: 0, error: null };
  }

  const startTime = Date.now();
  const totalBudgetMs = Math.min(6000, Math.max(800, Number(timeoutMs) || 4500));
  const tasks = [];

  for (const testPath of testFiles) {
    const ext = extname(testPath).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      let src = '';
      try {
        src = readFileSync(testPath, 'utf8');
      } catch {}
      const usesNodeTest = /(?:from\s+['"]node:test['"]|require\s*\(\s*['"]node:test['"]\s*\))/.test(src);
      const usesVitestOrJest =
        !usesNodeTest &&
        (/(?:from\s+['"](?:vitest|@jest\/globals)['"]|require\s*\(\s*['"]@jest\/globals['"]\s*\))/.test(src) ||
          (/\b(?:describe|it)\s*\(/.test(src) && /\b(?:expect|beforeEach|afterEach)\b/.test(src)));
      if (usesVitestOrJest) continue;
      const nodeArgs = usesNodeTest ? ['--test', testPath] : [testPath];
      tasks.push({ kind: 'node', testPath, bin: process.execPath, args: nodeArgs });
    } else if (ext === '.py') {
      tasks.push({
        kind: 'python',
        testPath,
        bin: 'python',
        args: ['-m', 'pytest', '-q', testPath],
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
    }
  }

  const ac = new AbortController();
  const concurrency = cpuCfg.cpuParallelVerify ? Math.max(1, resolveCpuThreadBudget(cpuCfg)) : 1;
  let actuallyRanCount = 0;
  let firstFailure = null;
  let linterResult = null;
  let timedOut = false;
  const passedTestPaths = [];

  const linterPromise = (resolvedLinter && filePath)
    ? runFastLinterPrecheck({
        rootDir,
        filePath,
        timeoutMs: Math.min(1200, totalBudgetMs),
        linterSpec: resolvedLinter,
        signal: ac.signal,
      }).then((lr) => {
        linterResult = lr;
        if (lr.ran && !lr.valid && !firstFailure) {
          firstFailure = {
            checker: `fast-lint (${lr.tool})`,
            error: lr.error || `${lr.tool} error`,
          };
          ac.abort();
        }
      })
    : Promise.resolve();

  let cursor = 0;
  const workerCount = Math.min(concurrency, tasks.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < tasks.length && !ac.signal.aborted) {
      const idx = cursor++;
      const task = tasks[idx];
      const remainingMs = totalBudgetMs - (Date.now() - startTime);
      if (remainingMs < 150) break;
      actuallyRanCount += 1;
      try {
        const childEnv = { ...(task.env || process.env) };
        delete childEnv.NODE_TEST_CONTEXT;
        await execFileAsync(task.bin, task.args, {
          cwd: rootDir,
          timeout: Math.max(150, remainingMs),
          env: childEnv,
          signal: ac.signal,
          windowsHide: true,
        });
        if (task.kind === 'node') passedTestPaths.push(task.testPath);
      } catch (err) {
        if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
          actuallyRanCount = Math.max(0, actuallyRanCount - 1);
          break;
        }
        const rawErrOut = `${err?.stderr?.toString() || ''}\n${err?.stdout?.toString() || ''}`;
        const hasExplicitTestFail =
          /[✖✗×]|\bnot ok\b|\b(?:AssertionError|SyntaxError|TypeError|ReferenceError)\b|(?:^|\s)(?:fail(?:ed)?|ERROR):/im.test(
            rawErrOut
          );
        const isProcessTimeout =
          err?.killed === true ||
          err?.signal === 'SIGTERM' ||
          err?.code === 'ETIMEDOUT' ||
          /\btimed?\s*out\b/i.test(err?.message || '');
        if (isProcessTimeout && !hasExplicitTestFail) {
          timedOut = true;
          actuallyRanCount = Math.max(0, actuallyRanCount - 1);
          ac.abort();
          break;
        }
        if (task.kind === 'python') {
          const pyMsg = (err?.stderr?.toString() || err?.stdout?.toString() || err?.message || '').trim();
          const missingPyOrPytest =
            err?.code === 'ENOENT' ||
            err?.code === 'EACCES' ||
            err?.code === 9009 ||
            err?.status === 9009 ||
            err?.code === 49 ||
            err?.status === 49 ||
            /No module named pytest/i.test(pyMsg);
          if (missingPyOrPytest) {
            actuallyRanCount -= 1;
            continue;
          }
        }
        if (!firstFailure) {
          firstFailure = {
            checker: `test-impact (${basename(task.testPath)})`,
            failedTestPath: task.testPath,
            error: formatCompactProcessError(err, 'Micro-test failed'),
          };
          ac.abort();
        }
        break;
      }
    }
  });

  const activeVerifyThreads = Math.max(1, workerCount + (resolvedLinter && filePath ? 1 : 0));
  const verifyDetailRu = tasks.length > 0
    ? `Параллельная проверка (${tasks.length} микро-тест.)`
    : 'Быстрый линтер-пречек';
  const liveCpuTicket = (tasks.length > 0 || (resolvedLinter && filePath))
    ? beginCpuLiveWork({
        op: 'parallel_verify',
        workers: activeVerifyThreads,
        items: tasks.length || 1,
        detail: verifyDetailRu,
      })
    : null;
  try {
    await Promise.all([linterPromise, ...runners]);
  } finally {
    if (liveCpuTicket) {
      endCpuLiveWork(liveCpuTicket.jobId, {
        op: 'parallel_verify',
        workers: activeVerifyThreads,
        items: tasks.length || 1,
        detail: verifyDetailRu,
        latencyMs: Date.now() - startTime,
      });
    }
  }

  let sbflSuspects = [];
  if (
    firstFailure &&
    firstFailure.failedTestPath &&
    cpuCfg.cpuParallelVerify &&
    cpuCfg.cpuSotaEngines !== false &&
    !timedOut &&
    extname(firstFailure.failedTestPath).toLowerCase() !== '.py'
  ) {
    const sbflRemain = (totalBudgetMs + 1500) - (Date.now() - startTime);
    if (sbflRemain >= 600) {
      try {
        const peerTests = passedTestPaths.length > 0
          ? passedTestPaths.slice(0, 2)
          : tasks
              .filter((t) => t.kind === 'node' && t.testPath !== firstFailure.failedTestPath)
              .map((t) => t.testPath)
              .slice(0, 2);
        const sbfl = await localizeFaultWithV8Sbfl({
          rootDir,
          failingTestPath: firstFailure.failedTestPath,
          passingTestPaths: peerTests,
          editedFile: filePath,
          timeoutMs: Math.min(2200, sbflRemain),
        });
        if (sbfl?.ok && sbfl.formattedPin) {
          sbflSuspects = sbfl.suspects || [];
          firstFailure.error = `${firstFailure.error} | ${sbfl.formattedPin}`;
        }
      } catch {}
    }
  }
  const durationMs = Date.now() - startTime;

  if (firstFailure) {
    const targetAbs = filePath ? resolve(rootDir, filePath) : (testFiles[0] || rootDir);
    const convKey = String(conversationId || 'default').trim() || 'default';
    ensureCacheDir();
    updateJsonAtomicSync(getCascadeStateFile(), () => ({ alerts: {} }), (raw) => {
      const state = normalizeCascadeStore(raw);
      const nowIso = new Date().toISOString();
      state.alerts[convKey] = {
        filePath: targetAbs,
        checker: firstFailure.checker,
        error: firstFailure.error,
        failedAt: nowIso,
        conversationId: String(conversationId || ''),
        escalateTo: 'pro',
      };
      state.lastCheckedAt = nowIso;
      return state;
    });

    return {
      ran: true,
      valid: false,
      timedOut: false,
      testFiles,
      durationMs,
      parallelWorkersUsed: workerCount,
      linterResult,
      sbflSuspects,
      error: firstFailure.error,
    };
  }

  return {
    ran: !timedOut && (actuallyRanCount > 0 || Boolean(linterResult?.ran)),
    valid: true,
    timedOut,
    testFiles,
    durationMs,
    parallelWorkersUsed: workerCount,
    linterResult,
    error: null,
  };
}
