/**
 * @file cpu-mutation-guard.mjs
 * @description Изолированный CPU Semantic Mutation Guard (проверка качества тестов на 1-точечных мутантах).
 * Всегда копирует файлы во временную директорию ОС и НИКОГДА не модифицирует исходный файл в рабочем проекте.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveTunnelTempDir } from './cache-dir.mjs';
import { sleepSync } from './safe-json.mjs';

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SKIP_DIRS = new Set(['.git', 'node_modules', '.cache', 'dist', 'build', '.next', 'coverage', '.venv', 'venv', 'target', 'scratch']);
const MUTABLE_EXTS = new Set(['.mjs', '.js', '.cjs']);
const TEST_FILE_EXTS = new Set(['.mjs', '.js', '.cjs', '.mts', '.cts', '.ts']);
const BINARY_SKIP_EXTS = new Set(['.exe', '.dll', '.so', '.dylib', '.node', '.wasm', '.zip', '.tar', '.gz', '.7z', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.mp4', '.mp3', '.wav', '.pdf', '.db', '.sqlite', '.sqlite3', '.bin', '.pack']);
const MAX_SUPPORT_FILE_BYTES = 2 * 1024 * 1024;
const STALE_SANDBOX_MAX_AGE_MS = 10 * 60 * 1000;
const MAX_STALE_SANDBOX_SWEEP_PER_RUN = 4;
const MAX_STALE_SANDBOX_SWEEP_MS = 150;
const TEST_ISOLATION_NONE_FLAG = process.allowedNodeEnvironmentFlags?.has?.('--test-isolation')
  ? '--test-isolation=none'
  : process.allowedNodeEnvironmentFlags?.has?.('--experimental-test-isolation')
    ? '--experimental-test-isolation=none'
    : '';

const MUTATION_RULES = [
  { rx: /(?<![<>])>=(?!=)/, original: '>=', mutated: '>' },
  { rx: /(?<![<>])<=(?!=)/, original: '<=', mutated: '<' },
  { rx: /===/, original: '===', mutated: '!==' },
  { rx: /!==/, original: '!==', mutated: '===' },
  { rx: /(?<![eE+])\+\s*1\b/, original: '+ 1', mutated: '- 1' },
  { rx: /&&/, original: '&&', mutated: '||' },
];

function parseOptionalFiniteNum(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  if (typeof val === 'string' && !val.trim()) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

function asStr(val, maxLen = 1024) {
  if (typeof val !== 'string') return '';
  return val.replace(/\0/g, '').slice(0, maxLen);
}

/**
 * Генерирует безопасные 1-точечные граничные мутации исходного кода в памяти.
 * @param {string} [sourceCode='']
 * @param {number} [maxMutants=4]
 * @returns {Array<object>}
 */
export function generateBoundaryMutants(sourceCode = '', maxMutants = 4) {
  if (typeof sourceCode !== 'string' || !sourceCode.trim()) return [];
  const parsedCap = parseOptionalFiniteNum(maxMutants);
  const cap = parsedCap !== null ? Math.max(1, Math.min(12, Math.round(parsedCap))) : 4;
  const lines = sourceCode.split(/\r?\n/);
  const mutants = [];
  const scanState = { inBlockComment: false, templateStack: [] };
  const regexPrefixKw = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'else', 'do']);

  for (let i = 0; i < lines.length && mutants.length < cap; i++) {
    const rawLine = lines[i];
    if (!rawLine.trim() && !scanState.inBlockComment && scanState.templateStack.length === 0) continue;

    // Mask comments with same-length spaces while tracking strings, regex literals, and multi-line template/block literals
    const maskedChars = new Array(rawLine.length);
    let hasQuotesOrRegex = false;
    let inStringQuote = '';
    let prevSig = '';
    let prevWord = '';

    for (let j = 0; j < rawLine.length; j++) {
      const ch = rawLine[j];
      const next = rawLine[j + 1];

      if (scanState.templateStack.length > 0 && scanState.templateStack[scanState.templateStack.length - 1].braceDepth === 0) {
        hasQuotesOrRegex = true;
        maskedChars[j] = ch;
        if (ch === '\\' && j + 1 < rawLine.length) {
          maskedChars[++j] = rawLine[j];
          continue;
        }
        if (ch === '$' && next === '{') {
          maskedChars[++j] = next;
          scanState.templateStack[scanState.templateStack.length - 1].braceDepth = 1;
          prevSig = '{';
          prevWord = '';
          continue;
        }
        if (ch === '`') {
          scanState.templateStack.pop();
          prevSig = '`';
          prevWord = '';
        }
        continue;
      }

      if (inStringQuote) {
        maskedChars[j] = ch;
        if (ch === '\\' && j + 1 < rawLine.length) {
          maskedChars[++j] = rawLine[j];
        } else if (ch === inStringQuote) {
          inStringQuote = '';
          prevSig = ch;
          prevWord = '';
        }
        continue;
      }
      if (scanState.inBlockComment) {
        maskedChars[j] = ' ';
        if (ch === '*' && next === '/') {
          maskedChars[++j] = ' ';
          scanState.inBlockComment = false;
        }
        continue;
      }
      if (ch === '/' && next === '/') {
        for (let k = j; k < rawLine.length; k++) maskedChars[k] = ' ';
        break;
      }
      if (ch === '/' && next === '*') {
        maskedChars[j] = ' ';
        maskedChars[++j] = ' ';
        scanState.inBlockComment = true;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        hasQuotesOrRegex = true;
        inStringQuote = ch;
        maskedChars[j] = ch;
        continue;
      }
      if (ch === '`') {
        hasQuotesOrRegex = true;
        scanState.templateStack.push({ braceDepth: 0 });
        maskedChars[j] = ch;
        prevSig = '`';
        prevWord = '';
        continue;
      }
      if (
        ch === '/' &&
        next !== '/' &&
        next !== '*' &&
        (prevSig === '' || '=(,:!&|?+~^;{}[><-*%'.includes(prevSig) || regexPrefixKw.has(prevWord))
      ) {
        let k = j + 1;
        let inClass = false;
        let closed = false;
        while (k < rawLine.length) {
          const rc = rawLine[k];
          if (rc === '\\' && k + 1 < rawLine.length) {
            k += 2;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            k++;
            while (k < rawLine.length && /[dgimsuvy]/.test(rawLine[k])) k++;
            closed = true;
            break;
          }
          k++;
        }
        if (closed) {
          hasQuotesOrRegex = true;
          for (let m = j; m < k; m++) maskedChars[m] = rawLine[m];
          prevSig = '/';
          prevWord = '';
          j = k - 1;
          continue;
        }
      }

      if (scanState.templateStack.length > 0 && scanState.templateStack[scanState.templateStack.length - 1].braceDepth > 0) {
        hasQuotesOrRegex = true;
        if (ch === '{') scanState.templateStack[scanState.templateStack.length - 1].braceDepth++;
        else if (ch === '}') {
          scanState.templateStack[scanState.templateStack.length - 1].braceDepth--;
          if (scanState.templateStack[scanState.templateStack.length - 1].braceDepth === 0) {
            maskedChars[j] = ch;
            prevSig = '}';
            prevWord = '';
            continue;
          }
        }
      }

      maskedChars[j] = ch;
      if (/[A-Za-z0-9_$]/.test(ch)) {
        let endW = j + 1;
        while (endW < rawLine.length && /[A-Za-z0-9_$]/.test(rawLine[endW])) {
          maskedChars[endW] = rawLine[endW];
          endW++;
        }
        prevWord = rawLine.slice(j, endW);
        prevSig = prevWord[prevWord.length - 1];
        j = endW - 1;
        continue;
      }
      if (ch !== ' ' && ch !== '\t') {
        prevSig = ch;
        prevWord = '';
      }
    }

    if (scanState.templateStack.length > 0) continue;

    const codeMask = maskedChars.join('');
    const codeTrimmed = codeMask.trim();
    if (!codeTrimmed) continue;
    if (/^(?:import|export\s+\*|const\s+__|let\s+__|var\s+__)/.test(codeTrimmed)) continue;
    // Skip lines containing regex literals or quotes/templates to avoid syntax errors
    if (hasQuotesOrRegex || /\/[^\s/]+\/[gimuy]*/.test(codeTrimmed)) continue;
    // Focus on conditional / return / arithmetic logic lines
    if (!/\b(?:if|return|while|for)\b|[<>!=]=|&&|(?<![eE+])\+\s*1\b/.test(codeTrimmed)) continue;

    for (const rule of MUTATION_RULES) {
      const m = rule.rx.exec(codeMask);
      if (!m) continue;
      const mutatedLine = `${rawLine.slice(0, m.index)}${rule.mutated}${rawLine.slice(m.index + m[0].length)}`;
      if (mutatedLine === rawLine) continue;
      const cloneLines = [...lines];
      cloneLines[i] = mutatedLine;
      mutants.push({
        id: `mut_${mutants.length + 1}_L${i + 1}`,
        line: i + 1,
        original: codeTrimmed.slice(0, 120),
        mutated: mutatedLine.trim().slice(0, 120),
        operator: `${rule.original} -> ${rule.mutated}`,
        mutatedCode: cloneLines.join('\n'),
      });
      break;
    }
  }
  return mutants;
}

function copyWorkspaceSubsetToTemp(wsRoot, tempRoot, priorityRelPaths = []) {
  let copiedCount = 0;
  const maxCopyFiles = 1500;
  const maxWalkEntries = 20000;
  const copiedRelSet = new Set();
  const hasGitPathSegment = (relPath) =>
    String(relPath || '').split(/[\\/]/).some((seg) => seg.toLowerCase() === '.git');
  const copyOneRel = (src, rel) => {
    if (!rel || hasGitPathSegment(rel) || copiedRelSet.has(rel) || copiedCount >= maxCopyFiles) return false;
    const dst = join(tempRoot, rel);
    try {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      // Add owner write permission only when read-only, preserving execute bits on POSIX
      ensureOwnerWritableSync(dst);
      copiedRelSet.add(rel);
      copiedCount += 1;
      return true;
    } catch {
      return false;
    }
  };
  for (const rawRel of priorityRelPaths) {
    if (!rawRel || typeof rawRel !== 'string') continue;
    const src = resolve(wsRoot, rawRel);
    const rel = relative(wsRoot, src);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || !existsSync(src)) continue;
    copyOneRel(src, rel);
  }
  const codeOrPkgCandidates = [];
  const supportCandidates = [];
  const queue = [wsRoot];
  let qHead = 0;
  let walked = 0;

  while (qHead < queue.length && walked < maxWalkEntries) {
    const dir = queue[qHead++];
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (walked >= maxWalkEntries) break;
      walked += 1;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !SKIP_DIRS.has(ent.name.toLowerCase())) queue.push(join(dir, ent.name));
      } else if (ent.isFile()) {
        // Never copy Git worktree/submodule `.git` pointer files into temp sandbox
        if (ent.name.toLowerCase() === '.git') continue;
        const ext = extname(ent.name).toLowerCase();
        if (BINARY_SKIP_EXTS.has(ext)) continue;
        const src = join(dir, ent.name);
        const rel = relative(wsRoot, src);
        if (!rel || copiedRelSet.has(rel)) continue;
        const isCodeOrPkg = MUTABLE_EXTS.has(ext) || ent.name === 'package.json';
        if (isCodeOrPkg) {
          codeOrPkgCandidates.push({ src, rel });
        } else {
          try {
            if (statSync(src).size > MAX_SUPPORT_FILE_BYTES) continue;
          } catch {
            continue;
          }
          supportCandidates.push({ src, rel });
        }
      }
    }
  }

  for (const cand of codeOrPkgCandidates) {
    if (copiedCount >= maxCopyFiles) break;
    copyOneRel(cand.src, cand.rel);
  }
  for (const cand of supportCandidates) {
    if (copiedCount >= maxCopyFiles) break;
    copyOneRel(cand.src, cand.rel);
  }

  const nmSrc = join(wsRoot, 'node_modules');
  const nmDst = join(tempRoot, 'node_modules');
  if (existsSync(nmSrc) && !existsSync(nmDst)) {
    try {
      symlinkSync(nmSrc, nmDst, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {}
  }
}

function isRegularFileSync(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveRealPathNative(targetPath) {
  return typeof realpathSync.native === 'function'
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

function ensureOwnerWritableSync(filePath) {
  try {
    const mode = statSync(filePath).mode & 0o777;
    if ((mode & 0o200) === 0) {
      chmodSync(filePath, mode | 0o600);
    }
  } catch {}
}

function isSafeInsideRelative(rel) {
  return Boolean(
    rel &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function writeTempTargetWithRetry(targetPath, content) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      writeFileSync(targetPath, content, 'utf8');
      return;
    } catch (err) {
      const code = err?.code;
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 3) {
        ensureOwnerWritableSync(targetPath);
        sleepSync(20 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function isContainedInRealRoot(realWsRoot, candidatePath) {
  if (!realWsRoot || !candidatePath) return false;
  try {
    const realCandidate = resolveRealPathNative(candidatePath);
    const rel = relative(realWsRoot, realCandidate);
    if (!isSafeInsideRelative(rel)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function resolveMatchingTestRelPath(wsRoot, relSource, explicitTestPath = '', realWsRoot = '') {
  let effectiveRealWs = realWsRoot;
  if (!effectiveRealWs) {
    try {
      effectiveRealWs = resolveRealPathNative(wsRoot);
    } catch {
      return '';
    }
  }
  if (explicitTestPath) {
    const absT = isAbsolute(explicitTestPath) ? resolve(explicitTestPath) : resolve(wsRoot, explicitTestPath);
    let relT = relative(wsRoot, absT);
    if (!isSafeInsideRelative(relT) && isAbsolute(explicitTestPath) && existsSync(absT)) {
      try {
        const realCandidate = resolveRealPathNative(absT);
        const relFromReal = relative(effectiveRealWs, realCandidate);
        if (isSafeInsideRelative(relFromReal)) {
          relT = relFromReal;
        }
      } catch {}
    }
    const extT = extname(absT).toLowerCase();
    if (
      isSafeInsideRelative(relT) &&
      TEST_FILE_EXTS.has(extT) &&
      isRegularFileSync(absT) &&
      isContainedInRealRoot(effectiveRealWs, absT)
    ) {
      return relT.replace(/\\/g, '/');
    }
    return '';
  }
  const stem = basename(relSource, extname(relSource));
  const candidates = [
    join(wsRoot, 'tests', `${stem}.test.mjs`),
    join(dirname(resolve(wsRoot, relSource)), `${stem}.test.mjs`),
  ];
  for (const cand of candidates) {
    if (isRegularFileSync(cand) && isContainedInRealRoot(effectiveRealWs, cand)) {
      return relative(wsRoot, cand).replace(/\\/g, '/');
    }
  }
  return '';
}

function sweepStaleMutationSandboxes(baseDir, maxAgeMs = STALE_SANDBOX_MAX_AGE_MS) {
  if (!baseDir) return 0;
  const startedSweepAt = Date.now();
  const cutoff = startedSweepAt - Math.max(0, Number(maxAgeMs) || 0);
  let entries = [];
  try {
    entries = readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const ent of entries) {
    if (removed >= MAX_STALE_SANDBOX_SWEEP_PER_RUN) break;
    if (Date.now() - startedSweepAt >= MAX_STALE_SANDBOX_SWEEP_MS) break;
    if (!ent.name.startsWith('amr-mut-')) continue;
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
    const fullPath = join(baseDir, ent.name);
    try {
      const st = lstatSync(fullPath);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (st.mtimeMs <= cutoff) {
        rmSync(fullPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
        removed += 1;
      }
    } catch {}
  }
  return removed;
}

/**
 * Прогоняет граничные мутанты на изолированной временной копии проекта (без изменения оригинала).
 * @param {object} [opts={}]
 * @returns {object}
 */
export function runSemanticMutationGuard(opts = {}) {
  const safeOpts = asObj(opts);
  const isEn = String(safeOpts.lang || '').trim().toLowerCase() === 'en';
  if (process.env.AMR_MUTATION_SANDBOX === '1') {
    return {
      ok: false,
      skippedInSandbox: true,
      error: isEn ? 'Mutation guard skipped inside AMR_MUTATION_SANDBOX' : 'Мутационная проверка пропущена внутри AMR_MUTATION_SANDBOX',
    };
  }
  const rawWs = asStr(safeOpts.workspaceRoot, 1024).trim();
  const rawFile = asStr(safeOpts.filePath, 1024).trim();
  if (!rawWs || rawWs.startsWith('-') || !existsSync(rawWs) || !rawFile || BLOCKED_KEYS.has(rawFile)) {
    return { ok: false, error: isEn ? 'Valid workspaceRoot and filePath are required' : 'Не указаны корректные workspaceRoot и filePath' };
  }

  const wsRoot = resolve(rawWs);
  let realWsRoot = '';
  try {
    realWsRoot = resolveRealPathNative(wsRoot);
  } catch {
    return { ok: false, error: isEn ? 'Valid workspaceRoot and filePath are required' : 'Не указаны корректные workspaceRoot и filePath' };
  }
  const absFile = isAbsolute(rawFile) ? resolve(rawFile) : resolve(wsRoot, rawFile);
  let relFile = relative(wsRoot, absFile);
  if (!isSafeInsideRelative(relFile) && isAbsolute(rawFile) && existsSync(absFile)) {
    try {
      const realCandidate = resolveRealPathNative(absFile);
      const relFromReal = relative(realWsRoot, realCandidate);
      if (isSafeInsideRelative(relFromReal)) {
        relFile = relFromReal;
      }
    } catch {}
  }
  if (!isSafeInsideRelative(relFile) || !existsSync(absFile)) {
    return { ok: false, error: isEn ? 'Target file not found inside workspace root' : 'Целевой файл не найден в рабочей директории' };
  }
  if (!isContainedInRealRoot(realWsRoot, absFile)) {
    return {
      ok: false,
      error: isEn
        ? 'Target file resolves outside workspace root (symlink escape blocked)'
        : 'Целевой файл выходит за пределы рабочей директории (симлинк заблокирован)',
    };
  }
  try {
    const targetStat = statSync(absFile);
    if (!targetStat.isFile()) {
      return { ok: false, error: isEn ? 'Target filePath must be a regular file, not a directory' : 'Целевой filePath должен указывать на файл, а не на директорию' };
    }
  } catch (err) {
    return { ok: false, error: isEn ? `Cannot stat target file: ${err?.message || 'stat error'}` : `Не удалось проверить целевой файл: ${err?.message || 'ошибка stat'}` };
  }

  const relTest = resolveMatchingTestRelPath(wsRoot, relFile, asStr(safeOpts.testFilePath, 1024).trim(), realWsRoot);
  if (!relTest) {
    return { ok: false, error: isEn ? 'No matching test (*.test.mjs) found for mutation guard' : 'Не найден связанный тест (*.test.mjs) для мутационной проверки' };
  }

  let origCode = '';
  try {
    origCode = readFileSync(absFile, 'utf8');
  } catch (err) {
    return { ok: false, error: isEn ? `Cannot read target file: ${err?.message || 'read error'}` : `Не удалось прочитать целевой файл: ${err?.message || 'ошибка чтения'}` };
  }
  const parsedMaxMutants = parseOptionalFiniteNum(safeOpts.maxMutants);
  const maxMutants = parsedMaxMutants !== null ? Math.max(1, Math.min(6, Math.round(parsedMaxMutants))) : 4;
  const mutants = generateBoundaryMutants(origCode, maxMutants);
  if (mutants.length === 0) {
    return { ok: true, file: relFile.replace(/\\/g, '/'), totalMutants: 0, killed: 0, survived: 0, scorePct: 100, survivors: [] };
  }

  const startedAt = Date.now();
  const tunnelTempDir = resolveTunnelTempDir();
  sweepStaleMutationSandboxes(tunnelTempDir);

  const parsedTimeoutMs = parseOptionalFiniteNum(safeOpts.timeoutMs);
  const timeoutMs = parsedTimeoutMs !== null
    ? Math.max(1000, Math.min(30_000, Math.round(parsedTimeoutMs)))
    : 15000;
  const parsedTotalBudgetMs = parseOptionalFiniteNum(safeOpts.totalBudgetMs);
  const parsedOverallTimeoutMs = parsedTotalBudgetMs === null
    ? parseOptionalFiniteNum(safeOpts.overallTimeoutMs)
    : null;
  const totalBudgetMs = parsedTotalBudgetMs !== null
    ? Math.max(1200, Math.min(120_000, Math.round(parsedTotalBudgetMs)))
    : (parsedOverallTimeoutMs !== null && parsedOverallTimeoutMs > 0)
      ? Math.max(1200, Math.min(120_000, Math.round(parsedOverallTimeoutMs) - 1500))
      : Math.min(120_000, Math.max(timeoutMs * 2, timeoutMs * (mutants.length + 1)));
  const deadlineAt = startedAt + totalBudgetMs;
  const cleanEnv = { ...process.env, AMR_MUTATION_SANDBOX: '1' };
  delete cleanEnv.NODE_TEST_CONTEXT;

  let sandboxParent = '';
  try {
    sandboxParent = mkdtempSync(join(tunnelTempDir, 'amr-mut-'));
  } catch (err) {
    return {
      ok: false,
      elapsedMs: Date.now() - startedAt,
      error: isEn
        ? `Failed to create mutation sandbox: ${err?.code || err?.message || 'mkdtemp error'}`
        : `Не удалось создать песочницу мутаций: ${err?.code || err?.message || 'ошибка mkdtemp'}`,
    };
  }
  const tempRoot = join(sandboxParent, basename(wsRoot) || 'repo');
  const absTempTestArg = join(tempRoot, relTest);
  const testRunArgs = TEST_ISOLATION_NONE_FLAG
    ? ['--test', TEST_ISOLATION_NONE_FLAG, absTempTestArg]
    : ['--test', absTempTestArg];
  try {
    mkdirSync(tempRoot, { recursive: true });
    copyWorkspaceSubsetToTemp(wsRoot, tempRoot, [relFile, relTest]);
    const tempTarget = join(tempRoot, relFile);
    if (!existsSync(tempTarget)) {
      return { ok: false, error: isEn ? 'Failed to prepare isolated copy of file' : 'Не удалось подготовить изолированную копию файла' };
    }
    ensureOwnerWritableSync(tempTarget);

    const baseRem = deadlineAt - Date.now();
    if (baseRem < 500) {
      return {
        ok: false,
        budgetExceeded: true,
        elapsedMs: Date.now() - startedAt,
        error: isEn ? 'Mutation guard wall-clock budget exceeded before baseline test' : 'Исчерпан общий лимит времени мутационной проверки до базового теста',
      };
    }

    // Ensure baseline test passes before testing mutants
    const budgetCappedBase = (baseRem - 200) <= timeoutMs;
    const baseRun = spawnSync(process.execPath, testRunArgs, {
      cwd: tempRoot,
      env: cleanEnv,
      stdio: 'ignore',
      timeout: Math.min(timeoutMs, Math.max(400, baseRem - 200)),
      killSignal: 'SIGKILL',
      windowsHide: true,
      shell: false,
    });
    if (baseRun.status !== 0) {
      const baseTimedOut = baseRun.error?.code === 'ETIMEDOUT';
      if (baseTimedOut && (budgetCappedBase || Date.now() >= deadlineAt - 250)) {
        return {
          ok: false,
          budgetExceeded: true,
          elapsedMs: Date.now() - startedAt,
          error: isEn
            ? 'Mutation guard wall-clock budget exceeded during baseline test'
            : 'Исчерпан общий лимит времени мутационной проверки во время базового теста',
        };
      }
      if (baseRun.error && !baseTimedOut) {
        return {
          ok: false,
          elapsedMs: Date.now() - startedAt,
          error: isEn
            ? `Failed to execute baseline test (${relTest}): ${baseRun.error.code || baseRun.error.message}`
            : `Не удалось запустить базовый тест (${relTest}): ${baseRun.error.code || baseRun.error.message}`,
        };
      }
      return {
        ok: false,
        error: isEn ? `Baseline test (${relTest}) already fails before mutations` : `Базовый тест (${relTest}) уже падает до внесения мутаций`,
      };
    }

    let killed = 0;
    let survived = 0;
    let budgetExceeded = false;
    let skippedMutants = 0;
    const survivors = [];

    for (let i = 0; i < mutants.length; i++) {
      const m = mutants[i];
      const remMs = deadlineAt - Date.now();
      // Reserve headroom so finally block finishes removing temporary sandbox before hook deadline
      if (remMs < 600) {
        budgetExceeded = true;
        skippedMutants = mutants.length - i;
        break;
      }
      writeTempTargetWithRetry(tempTarget, m.mutatedCode);
      const budgetCappedMutant = (remMs - 300) <= timeoutMs;
      const run = spawnSync(process.execPath, testRunArgs, {
        cwd: tempRoot,
        env: cleanEnv,
        stdio: 'ignore',
        timeout: Math.min(timeoutMs, Math.max(400, remMs - 300)),
        killSignal: 'SIGKILL',
        windowsHide: true,
        shell: false,
      });
      writeTempTargetWithRetry(tempTarget, origCode);
      const mutantTimedOut = run.error?.code === 'ETIMEDOUT';
      if (run.status === 0) {
        survived += 1;
        survivors.push({ line: m.line, operator: m.operator, original: m.original, mutated: m.mutated });
      } else if (mutantTimedOut && (budgetCappedMutant || Date.now() >= deadlineAt - 250)) {
        budgetExceeded = true;
        skippedMutants = mutants.length - i;
        break;
      } else if (run.error && !mutantTimedOut) {
        return {
          ok: false,
          elapsedMs: Date.now() - startedAt,
          error: isEn
            ? `Failed to execute mutant test (${relTest}): ${run.error.code || run.error.message}`
            : `Не удалось запустить тест мутанта (${relTest}): ${run.error.code || run.error.message}`,
        };
      } else {
        killed += 1;
      }
    }

    const totalMutants = killed + survived;
    const scorePct = totalMutants > 0 ? Math.round((killed / totalMutants) * 100) : 100;
    return {
      ok: true,
      file: relFile.replace(/\\/g, '/'),
      testFile: relTest,
      totalMutants,
      killed,
      survived,
      scorePct,
      survivors,
      budgetExceeded,
      skippedMutants,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      elapsedMs: Date.now() - startedAt,
      error: isEn
        ? `Mutation sandbox I/O error: ${err?.code || err?.message || 'io error'}`
        : `Ошибка ввода-вывода песочницы мутаций: ${err?.code || err?.message || 'ошибка ввода-вывода'}`,
    };
  } finally {
    try {
      rmSync(sandboxParent, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {}
  }
}
