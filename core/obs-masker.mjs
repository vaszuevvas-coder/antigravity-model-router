/**
 * @file obs-masker.mjs
 * @description Модуль маскирования и компрессии вывода терминала (Observation Masking).
 * Очищает ANSI-коды, сжимает успешные многострочные логи (>12 строк) в компактный статус
 * с сохранением ключевых итогов, а при ошибках фильтрует шумные системные фреймы (node:internal, node_modules)
 * и выставляет флаг эскалации triage для объёмных стектрейсов.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkFileSecurity, detectRemoteUncHost, redactSecretsInText } from './security-guard.mjs';
import { compressLogsDrain3, crushStructuredPayload } from './cpu-log-json-compressor.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';

export { compressLogsDrain3, crushStructuredPayload };

// Регулярное выражение для удаления ANSI escape-последовательностей
const ANSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;

// Паттерны шумных системных фреймов стектрейса
const NOISY_FRAME_PATTERNS = [
  /node:internal/i,
  /\bnode_modules[\\/]/i,
  /\binternal\/process\b/i,
  /\binternal\/modules\b/i,
  /at Module\._compile/i,
  /at Object\.Module\._extensions/i,
  /at Module\.load/i,
  /at Function\.Module\._load/i,
  /at executeUserEntryPoint/i,
  /at wrapSafe/i,
  /at Module\.runMain/i
];

const ERROR_HEADLINE_RE =
  /^\s*(?:(?:[A-Za-z_$][\w$]*Error|Exception)\s*:|Error:|FAIL\b|FATAL\b|ERR!|PANIC:|not ok\b|✖|✗|●\s+)/i;
const STACK_FRAME_CANDIDATE_RE =
  /^\s*(?:at\s+|File\s+"|node:internal\/|internal\/|\S+node_modules[\\/][^:\s]+:\d+)/i;

function isFoldableInternalFrame(line = '') {
  if (!line || ERROR_HEADLINE_RE.test(line)) return false;
  if (!STACK_FRAME_CANDIDATE_RE.test(line)) return false;
  return NOISY_FRAME_PATTERNS.some((p) => p.test(line));
}

// Паттерны информативных итоговых строк успешного выполнения
const SUCCESS_SUMMARY_PATTERNS = [
  /\b(?:passed|built|success|ok|completed|compiled|finished|done)\b/i,
  /✓|✔/i,
  /\btest\s+results?\b/i,
  /\bcommit\s+[0-9a-f]{6,}\b/i,
  /\bup\s+to\s+date\b/i
];

const RTK_FAULT_LINE_RE = /(?:error\b|exception\b|fail(?:ed|ure)?\b|fatal:|err!|panic:|assertionerror|typeerror|referenceerror|syntaxerror|not ok\b|✖|✗|●\s+)/i;

function sliceRtkLines(arr, cap, isFail) {
  if (!Array.isArray(arr) || arr.length <= cap) return arr || [];
  if (!isFail) return arr.slice(0, cap);

  const selected = new Set();
  const headCap = Math.min(4, Math.floor(cap * 0.2));
  for (let i = 0; i < headCap; i++) selected.add(i);

  const faultIndices = [];
  for (let i = headCap; i < arr.length; i++) {
    if (RTK_FAULT_LINE_RE.test(arr[i])) faultIndices.push(i);
  }
  // Keep latest fault lines first so root-cause tail errors are never dropped
  for (let k = faultIndices.length - 1; k >= 0 && selected.size < cap; k--) {
    selected.add(faultIndices[k]);
  }
  for (let i = arr.length - 1; i >= headCap && selected.size < cap; i--) {
    selected.add(i);
  }
  return Array.from(selected).sort((a, b) => a - b).map((idx) => arr[idx]);
}

/**
 * RTK-Shield specialized command output compressor for TAP/test runners and large git diffs.
 * Collapses noisy passing assertions and summarizes git diffs before Drain3/generic fallback.
 * @param {string} [cleanText='']
 * @param {number} [exitCode=0]
 * @param {string} [cmdHint='']
 * @returns {{ matched: boolean, profile: string, compressed: string, savedChars: number }}
 */
export function compressRtkCommandOutput(cleanText = '', exitCode = 0, cmdHint = '') {
  const text = typeof cleanText === 'string' ? cleanText : String(cleanText ?? '');
  if (!text || text.length < 300) {
    return { matched: false, profile: 'none', compressed: text, savedChars: 0 };
  }
  const isFailure = Number(exitCode) !== 0;
  const lines = text.split('\n');

  // 1. TAP / Test Runner profile (>= 8 passing test lines)
  const tapPassRx = /^\s*(?:[✔✓]\s+|ok\s+\d+\s+-)/;
  const tapFailRx = /^\s*(?:[✖✗]\s+|not ok\s+\d+)/;
  const tapMetaRx = /^\s*[ℹ#]\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/i;
  let tapPasses = 0;
  let tapFails = 0;
  for (const l of lines) {
    if (tapPassRx.test(l)) tapPasses += 1;
    else if (tapFailRx.test(l)) tapFails += 1;
  }

  if (tapPasses >= 8 || (tapPasses >= 4 && tapFails > 0)) {
    const kept = [];
    let inFailBlock = false;
    for (let idx = 0; idx < lines.length; idx++) {
      const l = lines[idx];
      if (tapFailRx.test(l)) {
        inFailBlock = true;
        kept.push(l);
        continue;
      }
      if (tapPassRx.test(l)) {
        inFailBlock = false;
        continue;
      }
      if (tapMetaRx.test(l) || /^\s*(?:AssertionError|ReferenceError|TypeError|SyntaxError|Error:|FAIL\b)/i.test(l) || (isFailure && RTK_FAULT_LINE_RE.test(l))) {
        inFailBlock = inFailBlock || /^\s*(?:AssertionError|ReferenceError|TypeError|SyntaxError|Error:|FAIL\b)/i.test(l);
        kept.push(l);
        continue;
      }
      if (inFailBlock) {
        if (/^\s*$/.test(l)) {
          let nextNonEmpty = '';
          for (let j = idx + 1; j < lines.length; j++) {
            if (lines[j].trim()) {
              nextNonEmpty = lines[j];
              break;
            }
          }
          const continuesFail = /^\s+\S/.test(nextNonEmpty) || /^(?:AssertionError|ReferenceError|TypeError|SyntaxError|Error:|---|\.\.\.|at\s+)/i.test(nextNonEmpty.trim());
          if (!continuesFail) inFailBlock = false;
        }
        kept.push(l);
      }
    }
    const safeCmdHint = cmdHint ? redactSecretsInText(String(cmdHint)).slice(0, 40) : '';
    const header = `[✓ RTK-Test Summary: ${tapPasses} passed, ${tapFails} failed across ${lines.length}L${safeCmdHint ? ` (${safeCmdHint})` : ''}]`;
    const slicedKept = sliceRtkLines(kept, 35, isFailure);
    const compressed = [header, ...slicedKept].join('\n');
    if (compressed.length < text.length) {
      return {
        matched: true,
        profile: 'tap_tests',
        compressed,
        savedChars: text.length - compressed.length,
      };
    }
  }

  // 2. Large Git Diff profile (> 40 lines with diff --git headers)
  if (!isFailure && lines.length > 40 && text.includes('diff --git ')) {
    const fileStats = [];
    let cur = null;
    const sampleHunks = [];
    for (const l of lines) {
      const mDiff = /^diff --git a\/(.+?) b\/(.+)$/.exec(l);
      if (mDiff) {
        if (cur) fileStats.push(cur);
        cur = { file: mDiff[2], add: 0, del: 0 };
        if (sampleHunks.length < 24) sampleHunks.push(l);
        continue;
      }
      if (cur) {
        if (l.startsWith('+') && !l.startsWith('+++')) cur.add += 1;
        else if (l.startsWith('-') && !l.startsWith('---')) cur.del += 1;
        else if (l.startsWith('@@') && sampleHunks.length < 24) sampleHunks.push(l);
      }
    }
    if (cur) fileStats.push(cur);
    if (fileStats.length > 0) {
      const totalAdd = fileStats.reduce((s, f) => s + f.add, 0);
      const totalDel = fileStats.reduce((s, f) => s + f.del, 0);
      const summaryRows = fileStats.slice(0, 20).map((f) => `  ${f.file} (+${f.add}/-${f.del})`);
      if (fileStats.length > 20) summaryRows.push(`  ... +${fileStats.length - 20} more files`);
      const compressed = [
        `[⚡ RTK-GitDiff: ${fileStats.length} files, +${totalAdd}/-${totalDel} across ${lines.length}L]`,
        ...summaryRows,
        ...sampleHunks.slice(0, 12),
      ].join('\n');
      if (compressed.length < text.length * 0.75) {
        return {
          matched: true,
          profile: 'git_diff',
          compressed,
          savedChars: text.length - compressed.length,
        };
      }
    }
  }

  // 3. Large Git Status profile (>= 18 porcelain/status file rows)
  const gitStatusRx = /^(?:\s*(?:modified:|new file:|deleted:|renamed:)\s+.+|[ MADRCU?!]?[MADRCU?!]\s+\S+|[MADRCU?!][ MADRCU?!]\s+\S+)/;
  const statusRows = !isFailure ? lines.filter((l) => gitStatusRx.test(l)) : [];
  if (statusRows.length >= 18) {
    const byDir = new Map();
    for (const r of statusRows) {
      const filePart = r.replace(/^(?:\s*(?:modified:|new file:|deleted:|renamed:)\s+|[ MADRCU?!]{1,2}\s+)/, '').trim();
      const dir = path.posix.dirname(filePart.replace(/\\/g, '/'));
      byDir.set(dir, (byDir.get(dir) || 0) + 1);
    }
    const dirSummary = Array.from(byDir.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([d, c]) => `  ${d}/ (${c} files)`);
    const compressed = [
      `[⚡ RTK-GitStatus: ${statusRows.length} changed/untracked files across ${byDir.size} dirs]`,
      ...dirSummary,
      ...statusRows.slice(0, 8),
    ].join('\n');
    if (compressed.length < text.length * 0.75) {
      return {
        matched: true,
        profile: 'git_status',
        compressed,
        savedChars: text.length - compressed.length,
      };
    }
  }

  // 4. Jest / Vitest / Pytest / Cargo Test suite profile
  const suitePassRx = /^\s*(?:PASS\b|\S+::\S+\s+PASSED\b|test\s+\S+\s+\.\.\.\s+ok\b)/;
  const suiteFailRx = /^\s*(?:FAIL\b|\S+::\S+\s+FAILED\b|test\s+\S+\s+\.\.\.\s+FAILED\b|●\s+)/;
  let sPasses = 0;
  let sFails = 0;
  for (const l of lines) {
    if (suitePassRx.test(l)) sPasses += 1;
    else if (suiteFailRx.test(l)) sFails += 1;
  }
  if (sPasses >= 8) {
    const kept = sliceRtkLines(lines.filter((l) => !suitePassRx.test(l)), 40, isFailure);
    const compressed = [
      `[✓ RTK-Suite Summary: ${sPasses} passed, ${sFails} failed across ${lines.length}L]`,
      ...kept,
    ].join('\n');
    if (compressed.length < text.length * 0.8) {
      return {
        matched: true,
        profile: 'test_suites',
        compressed,
        savedChars: text.length - compressed.length,
      };
    }
  }

  // 5. Git Log verbose history profile (>= 6 commits -> compact hash | subject table)
  if (!isFailure && /^commit\s+[0-9a-f]{7,40}\b/m.test(text) && lines.length >= 24) {
    const commits = [];
    let curHash = '';
    let curAuthor = '';
    let curSubject = '';
    const flushCommit = () => {
      if (curHash) {
        commits.push(`${curHash.slice(0, 8)} | ${curAuthor || '?'} | ${curSubject || '(no subject)'}`);
      }
      curHash = '';
      curAuthor = '';
      curSubject = '';
    };
    for (const l of lines) {
      const mHash = /^commit\s+([0-9a-f]{7,40})\b/.exec(l);
      if (mHash) {
        flushCommit();
        curHash = mHash[1];
        continue;
      }
      if (!curHash) continue;
      if (/^Author:\s*/i.test(l)) {
        curAuthor = l.replace(/^Author:\s*/i, '').replace(/<[^>]+>/g, '').trim().slice(0, 24);
      } else if (!curSubject && /^\s{2,}\S/.test(l)) {
        curSubject = l.trim().slice(0, 90);
      }
    }
    flushCommit();
    if (commits.length >= 6) {
      const compressed = [
        `[⚡ RTK-GitLog: ${commits.length} commits compressed from ${lines.length}L]`,
        ...commits.slice(0, 25),
        ...(commits.length > 25 ? [`... +${commits.length - 25} older commits`] : []),
      ].join('\n');
      if (compressed.length < text.length * 0.75) {
        return {
          matched: true,
          profile: 'git_log',
          compressed,
          savedChars: text.length - compressed.length,
        };
      }
    }
  }

  // 6. Declarative CLI Noise Filters (inspired by rtk/src/filters/*.toml)
  const hintLower = String(cmdHint || '').toLowerCase();
  const declarativeProfiles = [
    {
      name: 'pkg_install',
      cmdRx: /\b(?:npm|pnpm|yarn|bun|pip|pip3|uv|poetry|cargo|composer|brew)\s+(?:i|install|ci|add|sync|update|fetch)\b/i,
      contentRx: /(?:added\s+\d+\s+packages|Downloading\s+|Using\s+cached|Requirement\s+already\s+satisfied|Resolved\s+\d+\s+packages|Compiling\s+\S+\s+v\d)/i,
      stripRx: /^\s*(?:Downloading\s+|Using\s+cached|Requirement\s+already\s+satisfied|Installing\s+collected|Progress:|Packages:\s+\+|Resolving\s+|Fetching\s+|Compiling\s+|Checking\s+|npm\s+http\s+|GET\s+https?:)/i,
      maxKept: 20,
    },
    {
      name: 'linter_compiler',
      cmdRx: /\b(?:biome|oxlint|eslint|tsc|pyright|basedpyright|ruff|mypy|shellcheck|yamllint|golangci-lint|dotnet\s+build|cargo\s+check|cargo\s+clippy)\b/i,
      contentRx: /(?:error\s+TS\d+|warning\[|error\[|\d+\s+errors?,\s+\d+\s+warnings?|Checked\s+\d+\s+files|Found\s+\d+\s+errors?)/i,
      stripRx: /^\s*(?:\d*\s*\|\s*$|─+|━+|·+|\s*\^+\s*$|\s*help:\s+for\s+further\s+information|Using\s+config|Loading\s+)/i,
      maxKept: 32,
    },
    {
      name: 'infra_build',
      cmdRx: /\b(?:docker\s+build|terraform\s+plan|tofu\s+plan|helm\s+|turbo\s+|nx\s+|make\b|rsync\b)/i,
      contentRx: /(?:#\d+\s+(?:CACHED|DONE|sha256:)|Refreshing\s+state\.\.\.|Plan:\s+\d+\s+to\s+add|cache\s+hit,\s+replaying\s+logs)/i,
      stripRx: /^\s*(?:#\d+\s+(?:CACHED|DONE|transferring|resolve\s+image|load\s+metadata)|.*:\s+Refreshing\s+state\.\.\.|.*:\s+Reading\.\.\.|.*:\s+Read\s+complete|sending\s+incremental\s+file\s+list)/i,
      maxKept: 28,
    },
  ];
  for (const prof of declarativeProfiles) {
    if (lines.length < 18) break;
    if ((hintLower && prof.cmdRx.test(hintLower)) || prof.contentRx.test(text)) {
      const kept = lines.filter((l) => l.trim() && !prof.stripRx.test(l));
      const dropped = lines.length - kept.length;
      if (dropped >= 8) {
        const sliced = sliceRtkLines(kept, prof.maxKept, isFailure);
        const tailNote = !isFailure && kept.length > prof.maxKept
          ? [`... (+${kept.length - prof.maxKept} lines omitted)`]
          : (isFailure && kept.length > prof.maxKept ? [`... (+${kept.length - sliced.length} earlier lines omitted)`] : []);
        const compressed = [
          `[⚡ RTK-${prof.name}: stripped ${dropped} noise lines (${lines.length}L -> ${sliced.length}L)]`,
          ...sliced,
          ...tailNote,
        ].join('\n');
        if (compressed.length < text.length * 0.78) {
          return {
            matched: true,
            profile: prof.name,
            compressed,
            savedChars: text.length - compressed.length,
          };
        }
      }
    }
  }

  // 7. Large HTML / DOM structural compressor (inspired by caveman/engine/compressors/html_structural.go)
  if (text.length >= 2000 && /<(?:!doctype\s+html|html|head|body|div|main|section)\b/i.test(text.slice(0, 600))) {
    const stripped = text
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script/>')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style/>')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '<svg/>')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (stripped.length < text.length * 0.65) {
      let preview = stripped;
      if (stripped.length > 1600) {
        preview = isFailure
          ? `${stripped.slice(0, 700)}\n... (+${stripped.length - 1500} chars omitted) ...\n${stripped.slice(-800)}`
          : `${stripped.slice(0, 1600)}\n... (+${stripped.length - 1600} chars stripped HTML)`;
      }
      const compressed = `[⚡ RTK-HTML: ${text.length}c -> ${preview.length}c (scripts/styles/svgs stripped)]\n${preview}`;
      return {
        matched: true,
        profile: 'html_structural',
        compressed,
        savedChars: text.length - compressed.length,
      };
    }
  }

  return { matched: false, profile: 'none', compressed: text, savedChars: 0 };
}

function normalizeTerminalRawText(rawOutput) {
  let str = typeof rawOutput === 'string' ? rawOutput : String(rawOutput || '');
  if (str.includes('\0')) {
    str = str.replace(/\0/g, '');
  }
  str = str.replace(/^\uFEFF/, '');
  const lf = str.replace(/\r\n/g, '\n');
  if (!lf.includes('\r')) return lf;
  return lf
    .split('\n')
    .map((ln) => {
      if (!ln.includes('\r')) return ln;
      const parts = ln.split('\r');
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].trim()) return parts[i];
      }
      return parts[parts.length - 1] || '';
    })
    .join('\n');
}

function cleanTerminalRawText(rawOutput) {
  const noAnsi = String(rawOutput ?? '').replace(ANSI_REGEX, '');
  const normalizedRaw = normalizeTerminalRawText(noAnsi);
  return redactSecretsInText(normalizedRaw);
}

const LINE_FRAME_RE = /(?:^|[\s(])(file:\/\/\/(?:[A-Za-z]:\/)?[^():\r\n/][^():\r\n]{0,259}|[A-Za-z]:[\\/][^():\r\n]{1,220}|\/(?![\\/])[^():\r\n]{1,220}\.(?:[cm]?[jt]sx?|py)|[^\s:()]{1,220}\.(?:[cm]?[jt]sx?|py)):(\d{1,6})(?::\d{1,5})?/;

/**
 * Zero-Turn Fault Frame Pinning: locates the first user-code stack frame (skipping node_modules / node:)
 * and pins the source line verbatim so the model sees the bug with 0 file reads.
 * Linear O(N) per-line scan immune to ReDoS on long unspaced lines.
 * @param {string} [rawText='']
 * @param {string} [workspaceRoot='']
 * @returns {string}
 */
export function extractTopFaultCodePin(rawText = '', workspaceRoot = '') {
  const clean = String(rawText || '');
  if (!clean) return '';
  const effectiveWs = workspaceRoot ? path.resolve(workspaceRoot) : path.resolve(process.cwd());
  let realWs = effectiveWs;
  try {
    realWs = realpathSync(effectiveWs);
  } catch {}
  const isInsideLexical = (baseDir, targetPath) => {
    const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
    const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    const rel = path.relative(normBase, normTarget);
    return Boolean(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !path.isAbsolute(rel);
  };
  const bounded = clean.length > 131072
    ? `${clean.slice(0, 65536)}\n${clean.slice(-65536)}`
    : clean;
  const candidateLines = bounded.split(/\r?\n/).slice(0, 2000);
  for (let i = 0; i < candidateLines.length; i++) {
    const ln = candidateLines[i];
    if (!ln || ln.length > 400 || !ln.includes(':')) continue;
    const m = LINE_FRAME_RE.exec(ln);
    if (!m) continue;
    let rawFile = String(m[1] || '').trim();
    const lineNum = Number(m[2]);
    if (!rawFile || !Number.isFinite(lineNum) || lineNum < 1) continue;
    if (detectRemoteUncHost(rawFile) || /^file:\/\/\/\//i.test(rawFile)) continue;
    if (/^file:\/\//i.test(rawFile)) {
      try {
        rawFile = fileURLToPath(rawFile);
      } catch {
        rawFile = rawFile.replace(/^file:\/\/(?:localhost)?\/?/i, '');
      }
      if (detectRemoteUncHost(rawFile)) continue;
    }
    const norm = rawFile.replace(/\\/g, '/');
    if (norm.includes('node_modules/') || norm.startsWith('node:') || norm.startsWith('internal/')) {
      continue;
    }
    try {
      const candidate = path.isAbsolute(rawFile)
        ? path.resolve(rawFile)
        : path.resolve(effectiveWs, rawFile);
      if (detectRemoteUncHost(candidate)) continue;
      if (!isInsideLexical(effectiveWs, candidate) && !isInsideLexical(realWs, candidate)) {
        continue;
      }
      const preSec = checkFileSecurity({
        filePath: candidate,
        workspaceRoot: effectiveWs,
        toolName: 'read_file',
        enforceWorkspaceBoundary: true,
      });
      if (!preSec || preSec.allow === false) continue;
      if (!existsSync(candidate)) continue;
      const realCandidate = realpathSync(candidate);
      if (!isInsideLexical(realWs, realCandidate)) continue;
      if (realCandidate !== candidate) {
        const realSec = checkFileSecurity({
          filePath: realCandidate,
          workspaceRoot: effectiveWs,
          toolName: 'read_file',
          enforceWorkspaceBoundary: true,
        });
        if (!realSec || realSec.allow === false) continue;
      }
      const st = statSync(realCandidate);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const fileLines = readFileSync(realCandidate, 'utf8').split(/\r?\n/);
      if (lineNum > fileLines.length) continue;
      const codeLine = redactSecretsInText(String(fileLines[lineNum - 1] || '').trim()).slice(0, 140);
      if (!codeLine) continue;
      let relPosix = path.basename(candidate);
      const rel = path.relative(effectiveWs, candidate).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relPosix = rel;
      return `📌 [Fault Pin ${relPosix}:${lineNum}] -> ${codeLine}`;
    } catch {}
  }
  return '';
}

/**
 * Очищает вывод от ANSI-кодов и форматирует логи терминала
 * @param {string} [rawOutput=''] Исходный вывод терминала (stdout + stderr)
 * @param {number} [exitCode=0] Код завершения процесса
 * @param {object} [options={}] Дополнительные параметры
 * @param {number} [options.maxErrorLines=25] Максимальное количество строк стектрейса при ошибке
 * @returns {{ masked: string, originalLines: number, originalChars: number, maskedChars: number, savedChars: number, needsFlashLiteTriage: boolean, cpuCompressed: boolean, rtkProfile?: string }}
 */
export function maskTerminalOutput(rawOutput = '', exitCode = 0, options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  options = safeOptions;
  const rawMaxErr = Number(safeOptions.maxErrorLines);
  const maxErrorLines = Number.isFinite(rawMaxErr) && rawMaxErr >= 1 ? Math.floor(rawMaxErr) : 25;

  // Strip ANSI before normalizing \r progress lines and secret matching
  const clean = cleanTerminalRawText(rawOutput);
  const allLines = clean.split('\n');
  const originalLines = allLines.length;
  const originalChars = clean.length;

  if (options.enabled === false) {
    const passthrough = clean.trim();
    return {
      masked: passthrough,
      originalLines,
      originalChars,
      maskedChars: passthrough.length,
      savedChars: 0,
      needsFlashLiteTriage: false,
      cpuCompressed: false,
      wasCrushed: false,
      compressionKind: 'none'
    };
  }

  let workingText = clean;
  let wasCrushed = false;
  let wasCompressed = false;
  let rtkProfile = 'none';

  const rtkRes = compressRtkCommandOutput(clean, exitCode, options.commandLine || '');
  if (rtkRes.matched) {
    workingText = rtkRes.compressed;
    wasCompressed = true;
    rtkProfile = rtkRes.profile;
  } else if (originalChars > 550 || originalLines > 16) {
    const trimmed = clean.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || originalLines >= 4) {
      const crushRes = crushStructuredPayload(clean, { minChars: originalLines > 16 ? 200 : 500 });
      if (crushRes.wasCrushed) {
        workingText = crushRes.crushed;
        wasCrushed = true;
      }
    }
    if (!wasCrushed) {
      const drainRes = compressLogsDrain3(workingText);
      if (drainRes.wasCompressed) {
        workingText = drainRes.compressed;
        wasCompressed = true;
      }
    }
  }

  const cpuCompressed = Boolean(wasCrushed || wasCompressed);
  const workingLines = workingText.split('\n');

  let masked = '';
  let needsFlashLiteTriage = false;

  if (exitCode === 0) {
    // Успешное выполнение
    if (originalLines <= 12 && !cpuCompressed) {
      masked = clean.trim();
    } else if (cpuCompressed) {
      const maxCompressedLines = rtkProfile !== 'none' ? 48 : 36;
      let displayLines = workingLines;
      if (workingLines.length > maxCompressedLines) {
        const headCount = Math.max(4, maxCompressedLines - 4);
        const omitted = workingLines.length - headCount - 3;
        displayLines = [
          ...workingLines.slice(0, headCount),
          `... (+${omitted} compressed lines omitted) ...`,
          ...workingLines.slice(-3),
        ];
      }
      const displayText = displayLines.join('\n');
      const hiddenLines = Math.max(0, originalLines - displayLines.length);
      const hiddenChars = Math.max(0, originalChars - displayText.length);
      const header = `[✓ OBS-MASK] OK (hidden ${hiddenLines}L / ${hiddenChars} chars)`;
      masked = `${header}\n${displayText}`;
    } else {
      // Ищем до 4 ключевых итоговых строк
      const summaryLines = [];
      for (let i = workingLines.length - 1; i >= 0 && summaryLines.length < 4; i--) {
        const line = workingLines[i].trim();
        if (!line) continue;

        const isSummary = SUCCESS_SUMMARY_PATTERNS.some(p => p.test(line));
        if (isSummary) {
          summaryLines.unshift(line);
        }
      }

      // Если ни одной строки по паттернам не найдено, берем последние 3 непустые строки
      if (summaryLines.length === 0) {
        for (let i = workingLines.length - 1; i >= 0 && summaryLines.length < 3; i--) {
          const line = workingLines[i].trim();
          if (line) summaryLines.unshift(line);
        }
      }

      const hiddenLines = Math.max(0, originalLines - summaryLines.length);
      const summaryJoined = summaryLines.join('\n');
      const hiddenChars = Math.max(0, originalChars - summaryJoined.length);

      const header = `[✓ OBS-MASK] OK (hidden ${hiddenLines}L / ${hiddenChars} chars)`;
      const formattedLines = summaryLines.map(l => `- ${l}`).join('\n');
      masked = `${header}\n${formattedLines}`;
    }
  } else {
    // Ненулевой код завершения: фильтруем шум со сворачиванием внутренних кадров и сохраняем Head + ошибки + Tail лога
    const cleanLines = [];
    let keptRealLines = 0;
    let foldedInternalCount = 0;
    const flushFoldedFrames = () => {
      if (foldedInternalCount > 0) {
        cleanLines.push(`    [... ${foldedInternalCount} internal frames folded]`);
        foldedInternalCount = 0;
      }
    };
    for (const rawLine of workingLines) {
      const line = rawLine.trimEnd();
      if (!line.trim()) continue;
      if (isFoldableInternalFrame(line)) {
        foldedInternalCount++;
        continue;
      }
      flushFoldedFrames();
      cleanLines.push(line);
      keptRealLines++;
    }
    flushFoldedFrames();

    if (keptRealLines === 0) {
      cleanLines.length = 0;
      for (const rawLine of workingLines) {
        const line = rawLine.trimEnd();
        if (line.trim()) cleanLines.push(line);
      }
    }

    let finalLines;
    if (cleanLines.length <= maxErrorLines) {
      finalLines = cleanLines;
    } else {
      const gapReserve = maxErrorLines >= 10 ? 2 : 1;
      const tailCount = Math.min(cleanLines.length, Math.max(Math.min(8, maxErrorLines), Math.floor(maxErrorLines * 0.56)));
      const headCount = Math.min(4, Math.max(0, Math.min(maxErrorLines - tailCount - gapReserve, Math.floor(maxErrorLines * 0.16))));
      const midBudget = Math.max(0, maxErrorLines - headCount - tailCount - gapReserve);
      const tailStart = Math.max(headCount, cleanLines.length - tailCount);

      const faultRegex = /(?:error\b|exception\b|fail(?:ed|ure)?\b|fatal:|syntaxerror|typeerror|referenceerror|assertionerror|panic:|err!|✗|×|\.[mc]?[jt]sx?:\d+)/i;
      const faultMatches = [];
      for (let i = headCount; i < tailStart; i++) {
        if (faultRegex.test(cleanLines[i])) {
          faultMatches.push(i);
        }
      }

      const selectedSet = new Set();
      for (let i = 0; i < headCount; i++) selectedSet.add(i);

      if (midBudget > 0 && faultMatches.length > 0) {
        const midPicked = new Set();
        for (let k = faultMatches.length - 1; k >= 0 && midPicked.size < midBudget; k--) {
          const idx = faultMatches[k];
          midPicked.add(idx);
          if (idx + 1 < tailStart && midPicked.size < midBudget) {
            midPicked.add(idx + 1);
          }
        }
        for (const idx of midPicked) selectedSet.add(idx);
      }

      for (let i = tailStart; i < cleanLines.length; i++) selectedSet.add(i);

      const selectedIndices = Array.from(selectedSet).sort((a, b) => a - b);
      finalLines = [];
      let prevIdx = -1;
      for (const idx of selectedIndices) {
        if (prevIdx !== -1 && idx - prevIdx > 1) {
          finalLines.push(`... (${idx - prevIdx - 1} lines omitted) ...`);
        }
        finalLines.push(cleanLines[idx]);
        prevIdx = idx;
      }
    }

    const header = `[✗ OBS-MASK] Exit ${exitCode}:`;
    const faultPin = options.disableFaultPin
      ? ''
      : (extractTopFaultCodePin(finalLines.join('\n'), options.workspaceRoot || '') ||
         extractTopFaultCodePin(clean, options.workspaceRoot || ''));
    masked = `${header}\n${finalLines.join('\n')}${faultPin ? `\n${faultPin}` : ''}`;

    // Если исходный лог превышает 3500 символов (и CPU-компрессия не ужала его ниже порога), рекомендуем Flash-Lite Triage
    if (originalChars > 3500 && !(cpuCompressed && masked.length <= 1150)) {
      needsFlashLiteTriage = true;
      masked += `\n\n*(Large error log: ${originalChars} chars — triage via flash_lite)*`;
    }
  }

  let maskedChars = masked.length;
  let savedChars = Math.max(0, originalChars - maskedChars);
  const compressionKind = wasCrushed ? 'json' : (wasCompressed ? 'drain' : 'none');
  let ccrHash = '';

  // Auto-spill giant outputs (>=10KB) into local SQLite CCR/FTS5 index (Context-Mode pattern) unless explicitly disabled
  const ccrActive = options.enableCcr !== false && (Boolean(options.enableCcr || options.ccrHub) || originalChars >= 10000);
  if (ccrActive && originalChars >= 1200 && savedChars >= 600 && (masked.length + 140) < originalChars) {
    try {
      const hub = options.ccrHub || knowledgeHub;
      if (hub && typeof hub.storeCcrBlob === 'function') {
        const stored = hub.storeCcrBlob({
          text: clean,
          workspaceRoot: options.workspaceRoot || '',
          source: options.source || 'terminal',
          commandHint: options.commandLine || '',
          compressedChars: masked.length,
        });
        if (stored?.ok && stored.hash) {
          ccrHash = stored.hash;
          const maskedLines = masked.split('\n').length;
          const pct = Math.max(1, Math.min(99, Math.round((1 - (masked.length / Math.max(1, originalChars))) * 100)));
          const crumb = `\n[📦 CCR #${ccrHash} | ${originalLines}L->${maskedLines}L (-${pct}%) · Retrieve: ram_ccr_retrieve(hash="${ccrHash}", query="...")]`;
          if ((masked.length + crumb.length) < originalChars) {
            masked += crumb;
            maskedChars = masked.length;
            savedChars = Math.max(0, originalChars - maskedChars);
          }
        }
      }
    } catch {}
  }

  return {
    masked,
    originalLines,
    originalChars,
    maskedChars,
    savedChars,
    needsFlashLiteTriage,
    cpuCompressed,
    wasCrushed,
    compressionKind,
    rtkProfile,
    ...(ccrHash ? { ccrHash } : {}),
  };
}

/**
 * Асинхронная обёртка с опциональной GPU-дистилляцией (Ollama) для длинных логов (>3500 символов).
 * При отключённой или занятой видеокарте мгновенно возвращает детерминированный результат maskTerminalOutput.
 * @param {string} [rawOutput='']
 * @param {number} [exitCode=0]
 * @param {object} [options={}]
 */
export async function maskTerminalOutputSmart(rawOutput = '', exitCode = 0, options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const base = maskTerminalOutput(rawOutput, exitCode, safeOptions);
  if (safeOptions.enabled === false) {
    return { ...base, gpuDistilled: false };
  }
  if (base.cpuCompressed && base.maskedChars <= 1150 && base.savedChars >= base.originalChars * 0.45) {
    return { ...base, gpuDistilled: false };
  }
  const minChars = exitCode !== 0 ? 1500 : 2200;
  if (safeOptions.useGpu === false || base.originalChars <= minChars) {
    return { ...base, gpuDistilled: false };
  }
  if (exitCode === 0 && base.originalLines <= 32) {
    return { ...base, gpuDistilled: false };
  }

  try {
    const { distillText, isGpuChatEnabled, loadGpuConfig } = await import('./local-gpu-engine.mjs');
    const cfg = loadGpuConfig();
    if (!isGpuChatEnabled(cfg) || !cfg.gpuAutoDistillLogs) {
      return { ...base, gpuDistilled: false };
    }
    const cleanForGpu = cleanTerminalRawText(rawOutput);
    const gpuRes = await distillText({
      text: cleanForGpu,
      query: safeOptions.query || '',
      mode: exitCode !== 0 ? 'error_log' : 'general',
      maxOutputTokens: safeOptions.maxOutputTokens || 360,
      timeoutMs: safeOptions.gpuTimeoutMs || (safeOptions.hookMode ? 4500 : 12000),
      minFreeVramMb: safeOptions.minFreeVramMb ?? 5500,
      strictTimeout: Boolean(safeOptions.hookMode),
      _skipAtFile: true,
    });
    if (gpuRes.ok && gpuRes.summary) {
      const header = exitCode !== 0
        ? `[🎮 GPU-MASK] Exit ${exitCode} distilled (${gpuRes.model}, ${gpuRes.latencyMs}ms, -${gpuRes.savedTokensEstimate} tok):`
        : `[🎮 GPU-MASK] OK distilled (${gpuRes.model}, ${gpuRes.latencyMs}ms, -${gpuRes.savedTokensEstimate} tok):`;
      let verbatimBody = '';
      if (exitCode !== 0 && base.masked) {
        if (base.masked.length <= 650) {
          verbatimBody = base.masked;
        } else {
          const tailSlice = base.masked.slice(-480);
          const nl = tailSlice.indexOf('\n');
          const cleanTail = nl >= 0 && nl < 120 ? tailSlice.slice(nl + 1) : tailSlice;
          verbatimBody = `${base.masked.slice(0, 150).trimEnd()}\n...\n${cleanTail}`;
        }
      }
      const verbatimFault = verbatimBody
        ? `\n--- Verbatim Fault/Tail ---\n${verbatimBody}`
        : '';
      let masked = `${header}\n${gpuRes.summary}${verbatimFault}`;
      const gpuSavedChars = base.originalChars - masked.length;
      const ccrNetSavingsOk = base.originalChars >= 1200 && gpuSavedChars >= 600 && (masked.length + 140) < base.originalChars;
      let ccrHash = ccrNetSavingsOk ? (base.ccrHash || '') : '';
      const ccrActive = options.enableCcr !== false && (Boolean(options.enableCcr || options.ccrHub) || base.originalChars >= 10000);
      if (ccrActive && ccrNetSavingsOk && !ccrHash) {
        try {
          const hub = options.ccrHub || knowledgeHub;
          const stored = hub?.storeCcrBlob?.({
            text: cleanForGpu,
            workspaceRoot: options.workspaceRoot || '',
            source: options.source || 'gpu_distill',
            commandHint: options.commandLine || options.query || '',
            compressedChars: masked.length,
          });
          if (stored?.ok && stored.hash) ccrHash = stored.hash;
        } catch {}
      }
      if (ccrActive && ccrNetSavingsOk && ccrHash && !masked.includes(`CCR #${ccrHash}`)) {
        const maskedLines = masked.split('\n').length;
        const pct = Math.max(1, Math.min(99, Math.round((1 - (masked.length / Math.max(1, base.originalChars))) * 100)));
        const crumb = `\n[📦 CCR #${ccrHash} | ${base.originalLines}L->${maskedLines}L (-${pct}%) · Retrieve: ram_ccr_retrieve(hash="${ccrHash}", query="...")]`;
        if ((masked.length + crumb.length) < base.originalChars) {
          masked += crumb;
        } else {
          ccrHash = '';
        }
      }
      return {
        masked,
        originalLines: base.originalLines,
        originalChars: base.originalChars,
        maskedChars: masked.length,
        savedChars: Math.max(0, base.originalChars - masked.length),
        needsFlashLiteTriage: false,
        cpuCompressed: base.cpuCompressed,
        gpuDistilled: true,
        gpuModel: gpuRes.model,
        gpuLatencyMs: gpuRes.latencyMs,
        ...(ccrActive && ccrHash ? { ccrHash } : {}),
      };
    }
  } catch {}

  return { ...base, gpuDistilled: false };
}

const STACK_FRAME_PATTERNS = [
  // Node / V8 / ESM file:// URL or path with line(:col) (allows Win32 drive colon like file:///C:/...)
  /(?:at\s+[^\n(]*\(|\bat\s+|\()?(file:\/\/\/(?:[A-Za-z]:)?[^\s):'"<>]+):(\d+)(?::\d+)?\)?/g,
  // Node / JS / TS / Go / Rust / Windows or POSIX path:line(:col)
  /(?:^|[\s(['"`])((?:[A-Za-z]:[\\/]|[./\\])?[^\s:'"<>|()*?]+\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|py|go|rs|java|kt|cs|cpp|c|h|hpp|rb|php|vue|svelte|json)):(\d+)(?::\d+)?/g,
  // Python traceback: File "/path/to/file.py", line 42
  /File\s+["']([^"'\n]+)["'],\s*line\s+(\d+)/g,
  // TypeScript / MSBuild compiler style: path/file.ts(42,10)
  /(?:^|[\s(['"`])((?:[A-Za-z]:[\\/]|[./\\])?[^\s:'"<>|()*?]+\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|cs|cpp|c|h|hpp))\((\d+),\d+\)/g,
];

function isPathInsideWorkspaceRoot(absPath, absWsRoot) {
  if (!absPath || !absWsRoot) return true;
  const rel = path.relative(absWsRoot, absPath);
  if (!rel || rel === '.') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Extracts deduplicated workspace-scoped stack trace frames (`file` + `line`) from raw error/test output.
 * Filters out `node:internal`, `node_modules`, URLs, UNC hosts, and paths outside `workspaceRoot`.
 * @param {string} [rawText='']
 * @param {{ workspaceRoot?: string, maxFrames?: number }} [options={}]
 * @returns {Array<{ file: string, absPath: string, line: number }>}
 */
export function extractStackTraceFrames(rawText = '', { workspaceRoot = '', maxFrames = 3 } = {}) {
  if (!rawText || typeof rawText !== 'string') return [];
  const cap = Math.max(1, Math.min(6, Math.round(Number(maxFrames) || 3)));
  const absWsRoot = workspaceRoot ? path.resolve(String(workspaceRoot)) : '';
  const cleaned = rawText.slice(0, 128 * 1024).replace(ANSI_REGEX, '');
  const lines = cleaned.split(/\r?\n/).slice(0, 400);
  const frames = [];
  const seenBuckets = new Set();

  for (const rawLine of lines) {
    if (!rawLine || rawLine.length > 2000) continue;
    if (NOISY_FRAME_PATTERNS.some((rx) => rx.test(rawLine))) continue;

    for (const baseRx of STACK_FRAME_PATTERNS) {
      baseRx.lastIndex = 0;
      let match;
      while ((match = baseRx.exec(rawLine)) !== null) {
        let rawPath = String(match[1] || '').trim();
        const lineNum = Number.parseInt(match[2], 10);
        if (!rawPath || !Number.isInteger(lineNum) || lineNum < 1 || lineNum > 2_000_000) continue;
        if (/^(?:https?:|node:|webpack:|vite:|data:|<)/i.test(rawPath)) continue;
        if (detectRemoteUncHost(rawPath)) continue;

        if (/^file:\/\//i.test(rawPath)) {
          try {
            rawPath = fileURLToPath(rawPath);
          } catch {
            continue;
          }
        }
        if (/(?:^|[\\/])node_modules(?:[\\/]|$)/i.test(rawPath)) continue;

        let absPath = '';
        if (path.isAbsolute(rawPath)) {
          absPath = path.resolve(rawPath);
        } else if (absWsRoot) {
          absPath = path.resolve(absWsRoot, rawPath);
        } else {
          absPath = path.resolve(rawPath);
        }

        if (absWsRoot && !isPathInsideWorkspaceRoot(absPath, absWsRoot)) continue;

        const relPath = absWsRoot
          ? path.relative(absWsRoot, absPath).replace(/\\/g, '/')
          : rawPath.replace(/\\/g, '/');
        if (!relPath || relPath.startsWith('..')) continue;

        const bucketKey = `${relPath.toLowerCase()}:${Math.floor(lineNum / 10)}`;
        if (seenBuckets.has(bucketKey)) continue;
        seenBuckets.add(bucketKey);

        frames.push({ file: relPath, absPath, line: lineNum });
        if (frames.length >= cap) return frames;
      }
    }
  }

  return frames;
}

/**
 * Safe disk fallback for slicing failing stacktrace lines when RAM daemon is cold/unavailable.
 * Strictly enforces workspace boundary, `.agentignore`, secret redaction, and hard byte/char caps.
 * @param {Array<{ file?: string, absPath?: string, line?: number }>} [frames=[]]
 * @param {{ workspaceRoot?: string, radius?: number, maxTotalChars?: number, maxFileBytes?: number }} [options={}]
 * @returns {Array<{ file: string, line: number, startLine: number, endLine: number, snippet: string }>}
 */
export function sliceFailureFramesFromDiskFallback(
  frames = [],
  { workspaceRoot = '', radius = 8, maxTotalChars = 1600, maxFileBytes = 512 * 1024 } = {}
) {
  if (!Array.isArray(frames) || frames.length === 0 || !workspaceRoot) return [];
  const absWsRoot = path.resolve(String(workspaceRoot));
  const safeRadius = Math.max(2, Math.min(16, Math.round(Number(radius) || 8)));
  const budget = Math.max(256, Math.min(3000, Math.round(Number(maxTotalChars) || 1600)));
  const slices = [];
  let usedChars = 0;

  for (const frame of frames.slice(0, 5)) {
    if (usedChars >= budget) break;
    const rawTarget = frame?.absPath || frame?.file || '';
    const lineNum = Number.parseInt(frame?.line, 10);
    if (!rawTarget || !Number.isInteger(lineNum) || lineNum < 1) continue;

    const absTarget = path.isAbsolute(rawTarget)
      ? path.resolve(rawTarget)
      : path.resolve(absWsRoot, rawTarget);
    const sec = checkFileSecurity({
      filePath: absTarget,
      workspaceRoot: absWsRoot,
      toolName: 'failure_triage',
      enforceWorkspaceBoundary: true,
    });
    if (!sec?.allow) continue;

    try {
      if (!existsSync(absTarget)) continue;
      const st = statSync(absTarget);
      if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) continue;
      const buf = readFileSync(absTarget);
      if (buf.subarray(0, 512).includes(0)) continue;
      const fileLines = buf.toString('utf8').split(/\r?\n/);
      if (fileLines.length === 0) continue;

      const startLine = Math.max(1, lineNum - safeRadius);
      const endLine = Math.min(fileLines.length, lineNum + safeRadius);
      const rendered = [];
      for (let ln = startLine; ln <= endLine; ln++) {
        const prefix = ln === lineNum ? `>L${ln}: ` : ` L${ln}: `;
        rendered.push(`${prefix}${fileLines[ln - 1] ?? ''}`);
      }
      const cleanSnippet = redactSecretsInText(rendered.join('\n'));
      const remaining = budget - usedChars;
      const finalSnippet = cleanSnippet.length > remaining
        ? `${cleanSnippet.slice(0, Math.max(0, remaining - 4)).trimEnd()}\n...`
        : cleanSnippet;
      if (!finalSnippet) continue;

      const relFile = path.relative(absWsRoot, absTarget).replace(/\\/g, '/');
      slices.push({
        file: relFile,
        line: lineNum,
        startLine,
        endLine,
        snippet: finalSnippet,
      });
      usedChars += finalSnippet.length + relFile.length + 24;
    } catch {}
  }

  return slices;
}

/**
 * Formats a unified, bounded Failure Triage Packet combining masked fault output, RAM/disk stacktrace slices,
 * optional SBFL suspect line, and optional bounded local GPU summary.
 * @param {object} [params={}]
 * @returns {string}
 */
export function formatFailureTriagePacket({
  commandLine = '',
  exitCode = 1,
  maskedFault = '',
  ccrHash = '',
  slices = [],
  sbflHint = '',
  gpuSummary = '',
  maxTotalChars = 2600,
} = {}) {
  const budget = Math.max(400, Math.min(4000, Math.round(Number(maxTotalChars) || 2600)));
  const cleanCmd = String(commandLine || '').replace(/\s+/g, ' ').trim().slice(0, 72);
  const cmdSuffix = cleanCmd ? ` | ${cleanCmd}` : '';
  const safeCode = Number.isFinite(Number(exitCode)) && Number(exitCode) !== 0 ? Number(exitCode) : 1;

  const parts = [`🩺 [Failure Triage Packet | exit=${safeCode}${cmdSuffix}]`];

  const cleanGpu = String(gpuSummary || '').trim();
  if (cleanGpu) {
    parts.push(`🎮 GPU: ${cleanGpu.slice(0, 520)}`);
  }

  const cleanSbfl = String(sbflHint || '').trim();
  if (cleanSbfl) {
    parts.push(cleanSbfl.slice(0, 260));
  }

  const cleanFault = String(maskedFault || '').trim();
  if (cleanFault) {
    const faultBudget = slices.length > 0 ? 900 : 1650;
    parts.push(cleanFault.length > faultBudget ? `${cleanFault.slice(0, faultBudget - 4).trimEnd()}\n...` : cleanFault);
  }

  if (Array.isArray(slices) && slices.length > 0) {
    const sliceBlocks = [];
    for (const s of slices.slice(0, 3)) {
      if (!s?.file || !s?.snippet) continue;
      sliceBlocks.push(`📍 ${s.file}:L${s.line || s.startLine} [L${s.startLine}-L${s.endLine}]\n${s.snippet}`);
    }
    if (sliceBlocks.length > 0) {
      parts.push(sliceBlocks.join('\n'));
    }
  }

  const cleanHash = String(ccrHash || '').trim();
  const joinedSoFar = parts.join('\n');
  if (cleanHash && !joinedSoFar.includes(cleanHash)) {
    parts.push(`[📦 CCR #${cleanHash} · ram_ccr_retrieve(hash="${cleanHash}", query="...")]`);
  }

  const finalText = redactSecretsInText(parts.join('\n'));
  if (finalText.length <= budget) return finalText;
  return `${finalText.slice(0, Math.max(0, budget - 4)).trimEnd()}\n...`;
}

function isObsMaskerMainEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  let resolvedArg = path.resolve(entry);
  let selfFile = fileURLToPath(import.meta.url);
  try {
    resolvedArg = realpathSync(resolvedArg);
  } catch {}
  try {
    selfFile = realpathSync(selfFile);
  } catch {}
  return norm(resolvedArg) === norm(selfFile);
}

// Поддержка запуска из CLI: cmd 2>&1 | node core/obs-masker.mjs --stdin [--gpu|--no-gpu] [--force]
if (isObsMaskerMainEntry()) {
  const MAX_CLI_STDIN_BYTES = 4 * 1024 * 1024;
  const cliArgs = process.argv.slice(2);
  const noGpuFlag = cliArgs.includes('--no-gpu');
  const forceMask = cliArgs.includes('--force');
  const exitCodeArg = cliArgs.find(a => a.startsWith('--exit-code='));
  let exitCode = 0;
  let numArgUsed = '';

  const positionalArgs = cliArgs.filter((a) => (
    a !== '--stdin' && a !== '--gpu' && a !== '--no-gpu' && a !== '--force' && !a.startsWith('--exit-code=')
  ));

  if (exitCodeArg) {
    const parsed = parseInt(exitCodeArg.split('=')[1], 10);
    exitCode = Number.isFinite(parsed) ? parsed : 0;
  } else if (positionalArgs.length >= 2) {
    const numArg = positionalArgs.find(a => /^\d+$/.test(a));
    if (numArg) {
      exitCode = parseInt(numArg, 10);
      numArgUsed = numArg;
    }
  } else if (
    positionalArgs.length === 1 &&
    /^\d+$/.test(positionalArgs[0]) &&
    cliArgs.includes('--stdin')
  ) {
    exitCode = parseInt(positionalArgs[0], 10);
    numArgUsed = positionalArgs[0];
  }

  const rawPositional = positionalArgs.find((a) => a !== numArgUsed) || '';
  const isStdin = cliArgs.includes('--stdin') || (!rawPositional && !process.stdin.isTTY);
  let maskEnabled = true;
  if (!forceMask) {
    try {
      const envTestState = typeof process.env.TUNNEL_TEST_STATE_PATH === 'string'
        ? process.env.TUNNEL_TEST_STATE_PATH.trim()
        : '';
      const statePath = envTestState
        ? path.resolve(envTestState)
        : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'router-state.json');
      if (existsSync(statePath)) {
        const st = JSON.parse(readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
        if (st && st.obsMasking === false) maskEnabled = false;
      }
    } catch {}
  }

  const runMask = async (text) => {
    if (!maskEnabled) return maskTerminalOutput(text, exitCode, { enabled: false });
    const ccrOpts = { enableCcr: true, workspaceRoot: process.cwd() };
    return noGpuFlag ? maskTerminalOutput(text, exitCode, ccrOpts) : await maskTerminalOutputSmart(text, exitCode, ccrOpts);
  };

  if (isStdin) {
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    let finished = false;
    const finalizeStdin = async () => {
      if (finished) return;
      finished = true;
      let input = Buffer.concat(chunks).toString('utf8');
      if (truncated) input += '\n... [stdin truncated at 4MB]';
      const res = await runMask(input);
      if (exitCode !== 0) {
        try {
          const { recordErrorFingerprint } = await import('./circuit-breaker.mjs');
          recordErrorFingerprint({ source: 'terminal', errorText: res.masked, workspaceRoot: process.cwd() });
        } catch {}
      }
      console.log(res.masked);
    };
    process.stdin.on('data', (chunk) => {
      if (truncated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = MAX_CLI_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
      }
    });
    process.stdin.on('error', () => {
      void finalizeStdin();
    });
    process.stdin.on('end', () => {
      void finalizeStdin();
    });
  } else {
    const res = await runMask(rawPositional);
    if (exitCode !== 0) {
      try {
        const { recordErrorFingerprint } = await import('./circuit-breaker.mjs');
        recordErrorFingerprint({ source: 'terminal', errorText: res.masked, workspaceRoot: process.cwd() });
      } catch {}
    }
    console.log(res.masked);
  }
}
