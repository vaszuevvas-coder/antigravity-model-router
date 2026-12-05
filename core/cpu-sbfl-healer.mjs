/**
 * @file cpu-sbfl-healer.mjs
 * @description Zero-VRAM CPU fault localization, fuzzy patch healing, brace-balanced skimming & session fact extraction:
 *   1. SBFL Ochiai Fault Localization over NODE_V8_COVERAGE (`computeOchiaiScores`, `localizeFaultWithV8Sbfl`)
 *   2. Bitap (Shift-Or) + Blank-Line Elastic AST Patch Healer (`healSearchBlockBitapAst`)
 *   3. Brace-Balanced Intra-Function Goal Skimmer (`skimAstBranchesWithBraceBalance`)
 *   4. Deterministic Session Fact Table Extractor (`extractDeterministicFactTable`)
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandQueryBilingualStems } from './cpu-reranker.mjs';
import { resolveTunnelTempDir } from './cache-dir.mjs';
import { recordCpuCompressionSaving } from './cpu-worker-pool.mjs';
import { stemWord } from './repo-mapper.mjs';

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'await', 'yield',
  'typeof', 'void', 'delete', 'in', 'of', 'else', 'do', 'new',
]);

function terminateChildTreeAsync(child) {
  if (!child || !child.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, (err) => {
        if (err) {
          try { child.kill('SIGKILL'); } catch {}
        }
        resolve();
      });
    });
  }
  if (Number.isInteger(child.pid) && child.pid > 1 && child.pid !== process.pid && child.pid !== process.ppid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  } else {
    try { child.kill('SIGKILL'); } catch {}
  }
  return Promise.resolve();
}

function runTestProcessWithTimeout(args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let childClosed = false;
    let killDone = false;
    let timer = null;
    let closeGraceTimer = null;

    const finish = (passed) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      resolve(passed);
    };

    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd,
        env,
        stdio: 'ignore',
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch {
      finish(false);
      return;
    }

    child.once('error', () => finish(false));
    child.once('close', (code, signal) => {
      childClosed = true;
      if (!timedOut) {
        finish(code === 0 && signal === null);
      } else if (killDone) {
        finish(false);
      }
    });

    timer = setTimeout(() => {
      timedOut = true;
      terminateChildTreeAsync(child).finally(() => {
        killDone = true;
        if (childClosed) {
          finish(false);
        } else {
          closeGraceTimer = setTimeout(() => finish(false), 1500);
        }
      });
    }, Math.max(500, Number(timeoutMs) || 2400));
  });
}

function canonicalizeExistingPath(p) {
  const abs = path.resolve(p || '.');
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function toPosixRelSafe(absRoot, filePath) {
  if (!filePath) return '';
  try {
    const rootNorm = canonicalizeExistingPath(absRoot || '.');
    const targetNorm = canonicalizeExistingPath(filePath);
    const rel = path.relative(rootNorm, targetNorm);
    return rel.replace(/\\/g, '/').replace(/^\.\//, '');
  } catch {
    return String(filePath).replace(/\\/g, '/');
  }
}

function normalizeWinPath(p = '') {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

// ============================================================================
// 1. SBFL Ochiai Fault Localization over NODE_V8_COVERAGE
// ============================================================================

/**
 * Computes Spectrum-Based Fault Localization (Ochiai) scores across covered production functions.
 * @param {Array<{ passed: boolean, coveredFunctions: Array<{ file: string, functionName: string, startLine: number, endLine: number, count: number }> }>} testRuns
 * @param {{ workspaceRoot?: string, editedFile?: string, excludeTestFiles?: boolean }} [options={}]
 */
export function computeOchiaiScores(
  testRuns = [],
  { workspaceRoot = '', editedFile = '', excludeTestFiles = true } = {}
) {
  const runs = Array.isArray(testRuns) ? testRuns : [];
  if (runs.length === 0) return [];

  let totalFailed = 0;
  let totalPassed = 0;
  const stats = new Map(); // key -> { relFile, functionName, startLine, endLine, ef, ep }
  const normEdited = editedFile ? toPosixRelSafe(workspaceRoot, path.resolve(workspaceRoot || '.', editedFile)).toLowerCase() : '';

  for (const run of runs) {
    if (!run || !Array.isArray(run.coveredFunctions)) continue;
    const isFail = !run.passed;
    if (isFail) totalFailed += 1;
    else totalPassed += 1;

    const seenInRun = new Set();
    for (const fn of run.coveredFunctions) {
      if (!fn || Number(fn.count || 0) <= 0 || !fn.file) continue;
      const rawFnFile = String(fn.file);
      const resolvedFnFile = workspaceRoot
        ? (path.isAbsolute(rawFnFile) ? rawFnFile : path.resolve(workspaceRoot, rawFnFile))
        : rawFnFile;
      const relFile = workspaceRoot ? toPosixRelSafe(workspaceRoot, resolvedFnFile) : rawFnFile.replace(/\\/g, '/');
      if (
        !relFile ||
        relFile === '..' ||
        relFile.startsWith('../') ||
        (workspaceRoot && (path.isAbsolute(relFile) || /^[A-Za-z]:\//.test(relFile) || relFile.startsWith('/'))) ||
        relFile.includes('node_modules/')
      ) continue;
      if (excludeTestFiles && /(?:\.test\.|\.spec\.|(?:^|\/)(?:tests?|__tests__)\/)/i.test(relFile)) continue;

      const fnName = String(fn.functionName || '<anonymous>');
      const sLine = Math.max(1, Number(fn.startLine) || 1);
      const eLine = Math.max(sLine, Number(fn.endLine) || sLine);
      const key = `${relFile}#${fnName}:${sLine}-${eLine}`;
      if (seenInRun.has(key)) continue;
      seenInRun.add(key);

      let rec = stats.get(key);
      if (!rec) {
        rec = { relFile, functionName: fnName, startLine: sLine, endLine: eLine, ef: 0, ep: 0 };
        stats.set(key, rec);
      }
      if (isFail) rec.ef += 1;
      else rec.ep += 1;
    }
  }

  if (totalFailed === 0) return [];

  const suspects = [];
  for (const rec of stats.values()) {
    const nf = Math.max(0, totalFailed - rec.ef);
    const denom = Math.sqrt((rec.ef + nf) * (rec.ef + rec.ep));
    const ochiai = denom > 0 ? rec.ef / denom : 0;
    if (ochiai <= 0) continue;
    const isEdited = normEdited && rec.relFile.toLowerCase() === normEdited;
    suspects.push({
      relFile: rec.relFile,
      functionName: rec.functionName,
      startLine: rec.startLine,
      endLine: rec.endLine,
      ef: rec.ef,
      ep: rec.ep,
      nf,
      ochiai: Number(ochiai.toFixed(4)),
      _editedTie: isEdited ? 1 : 0,
      _span: rec.endLine - rec.startLine + 1,
    });
  }

  suspects.sort((a, b) =>
    (b.ochiai - a.ochiai)
    || (b._editedTie - a._editedTie)
    || (a._span - b._span)
    || a.relFile.localeCompare(b.relFile)
  );
  return suspects.map(({ _editedTie, _span, ...rest }) => rest);
}

function buildOffsetToLineLookup(filePath, cache) {
  if (cache.has(filePath)) return cache.get(filePath);
  const offsets = [0];
  try {
    const text = readFileSync(filePath, 'utf8');
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) offsets.push(i + 1);
    }
  } catch {}
  cache.set(filePath, offsets);
  return offsets;
}

export function offsetToLine1(offsets, byteOrCharOffset) {
  if ((!Array.isArray(offsets) && !ArrayBuffer.isView(offsets)) || !offsets.length) return 1;
  const target = Number(byteOrCharOffset) || 0;
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= target) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function parseV8CoverageDir(covDir, absRoot, lineLookupCache) {
  const coveredFunctions = [];
  if (!existsSync(covDir)) return coveredFunctions;
  const normRoot = normalizeWinPath(absRoot);
  const normRootPrefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;

  for (const name of readdirSync(covDir)) {
    if (!name.endsWith('.json')) continue;
    let data = null;
    try {
      data = JSON.parse(readFileSync(path.join(covDir, name), 'utf8'));
    } catch {
      continue;
    }
    for (const script of data?.result || []) {
      if (!script?.url || !script.url.startsWith('file://')) continue;
      let fsPath = '';
      try {
        fsPath = fileURLToPath(script.url);
      } catch {
        continue;
      }
      if (!normalizeWinPath(fsPath).startsWith(normRootPrefix)) continue;

      const offsets = buildOffsetToLineLookup(fsPath, lineLookupCache);
      const namedCount = (script.functions || []).filter((f) => f.functionName && f.functionName !== '').length;

      for (const fn of script.functions || []) {
        const range = fn?.ranges?.[0];
        if (!range || Number(range.count || 0) <= 0) continue;
        if (!fn.functionName && namedCount > 0) continue; // skip whole-module wrapper when named functions exist
        const startLine = offsetToLine1(offsets, Number(range.startOffset) || 0);
        const endLine = offsetToLine1(offsets, Math.max(Number(range.startOffset) || 0, (Number(range.endOffset) || 1) - 1));
        coveredFunctions.push({
          file: fsPath,
          functionName: fn.functionName || '<module>',
          startLine,
          endLine,
          count: Number(range.count) || 1,
        });
      }
    }
  }
  return coveredFunctions;
}

/**
 * Re-runs the failing test + up to 2 passing tests with NODE_V8_COVERAGE in parallel
 * to rank root-cause production functions via Ochiai SBFL (<45ms warm).
 */
export async function localizeFaultWithV8Sbfl(opts = {}) {
  const {
    rootDir = process.cwd(),
    failingTestPath = '',
    passingTestPaths = [],
    editedFile = '',
    timeoutMs = 2400,
  } = opts && typeof opts === 'object' ? opts : {};
  const absRoot = path.resolve(rootDir || '.');
  const resolveTestPath = (p) => {
    if (!p || typeof p !== 'string') return '';
    return path.isAbsolute(p) ? p : path.resolve(absRoot, p);
  };
  const resolvedFailPath = resolveTestPath(failingTestPath);
  if (!resolvedFailPath || !existsSync(resolvedFailPath)) {
    return { ok: false, suspects: [], formattedPin: '' };
  }
  const t0 = performance.now();
  const covRoot = mkdtempSync(path.join(resolveTunnelTempDir(), 'amr-sbfl-'));
  const lineCache = new Map();

  const seenPaths = new Set([normalizeWinPath(resolvedFailPath)]);
  const passingCandidates = [];
  if (Array.isArray(passingTestPaths)) {
    for (const p of passingTestPaths) {
      const resolved = resolveTestPath(p);
      if (!resolved || !existsSync(resolved)) continue;
      const norm = normalizeWinPath(resolved);
      if (seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      passingCandidates.push({ path: resolved, expectedFail: false });
      if (passingCandidates.length >= 2) break;
    }
  }
  const candidates = [
    { path: resolvedFailPath, expectedFail: true },
    ...passingCandidates,
  ];

  try {
    const runs = await Promise.all(
      candidates.map(async (c, idx) => {
        const subCov = path.join(covRoot, `r${idx}`);
        mkdirSync(subCov, { recursive: true });
        let src = '';
        try { src = readFileSync(c.path, 'utf8'); } catch {}
        const usesNodeTest = /(?:from\s+['"]node:test['"]|require\s*\(\s*['"]node:test['"]\s*\))/.test(src);
        const args = usesNodeTest ? ['--test', c.path] : [c.path];
        const childEnv = { ...process.env, NODE_V8_COVERAGE: subCov };
        delete childEnv.NODE_TEST_CONTEXT;
        const passed = await runTestProcessWithTimeout(args, {
          cwd: absRoot,
          env: childEnv,
          timeoutMs,
        });
        return {
          passed,
          coveredFunctions: parseV8CoverageDir(subCov, absRoot, lineCache),
        };
      })
    );

    const suspects = computeOchiaiScores(runs, { workspaceRoot: absRoot, editedFile, excludeTestFiles: true });
    const latencyMs = Number((performance.now() - t0).toFixed(2));
    if (suspects.length > 0) {
      try {
        recordCpuCompressionSaving({ kind: 'sbfl', savedChars: 2400, latencyMs });
      } catch {}
    }

    const formattedPin = suspects.length > 0
      ? `🎯 [CPU SBFL Ochiai] Top root-cause suspects: ${suspects.slice(0, 3).map((s) => `${s.relFile}#${s.functionName} L${s.startLine}-${s.endLine} (${s.ochiai.toFixed(2)})`).join(', ')}`
      : '';

    return { ok: suspects.length > 0, suspects: suspects.slice(0, 5), elapsedMs: latencyMs, formattedPin };
  } finally {
    try {
      rmSync(covRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  }
}

// ============================================================================
// 2. Bitap (Shift-Or) + Blank-Line Elastic AST Patch Healer
// ============================================================================

function stripTrailingLineCommentSafe(line = '') {
  const s = String(line || '');
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inRegex = false;
  let inRegexClass = false;
  let inBlockComment = false;
  let lastSig = '';
  let lastWord = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inBlockComment) {
      if (ch === '*' && s[i + 1] === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i++; continue; }
      if (ch === "'") { inSingle = false; lastSig = "'"; lastWord = ''; }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') { inDouble = false; lastSig = '"'; lastWord = ''; }
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') { i++; continue; }
      if (ch === '`') { inTemplate = false; lastSig = '`'; lastWord = ''; }
      continue;
    }
    if (inRegex) {
      if (ch === '\\') { i++; continue; }
      if (ch === '[') { inRegexClass = true; continue; }
      if (ch === ']') { inRegexClass = false; continue; }
      if (ch === '/' && !inRegexClass) { inRegex = false; lastSig = '/'; lastWord = ''; }
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      return s.slice(0, i);
    }
    if (ch === '/' && s[i + 1] === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") { inSingle = true; lastWord = ''; continue; }
    if (ch === '"') { inDouble = true; lastWord = ''; continue; }
    if (ch === '`') { inTemplate = true; lastWord = ''; continue; }
    if (ch === '/') {
      const canRegex =
        !lastSig ||
        '(=?:,[!&|{};+-*%<>~^\n'.includes(lastSig) ||
        REGEX_PRECEDING_KEYWORDS.has(lastWord);
      if (canRegex) { inRegex = true; lastWord = ''; continue; }
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++;
      const word = s.slice(i, j);
      lastWord = lastSig === '.' ? '' : word;
      lastSig = word[word.length - 1];
      i = j - 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastSig = ch;
      lastWord = '';
    }
  }
  return s;
}

function normCodeLine(line = '') {
  return stripTrailingLineCommentSafe(line)
    .replace(/\s+/g, ' ')
    .trim();
}

function charDiceSimilarity(a = '', b = '') {
  if (a === b) return 1;
  if (!a || !b) return 0;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bigramsA = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const cnt = bigramsA.get(bg) || 0;
    if (cnt > 0) {
      inter++;
      bigramsA.set(bg, cnt - 1);
    }
  }
  return (2 * inter) / (a.length - 1 + (b.length - 1));
}

function anchorTokensMatch(lineA = '', lineB = '') {
  const toksA = normCodeLine(lineA).match(/[A-Za-z0-9_$]{2,}/g) || [];
  const toksB = new Set(normCodeLine(lineB).match(/[A-Za-z0-9_$]{2,}/g) || []);
  if (toksA.length === 0) return charDiceSimilarity(normCodeLine(lineA), normCodeLine(lineB)) >= 0.85;
  let hits = 0;
  for (const t of toksA) if (toksB.has(t)) hits++;
  return hits / toksA.length >= 0.88;
}

/**
 * Heals a near-miss SEARCH/REPLACE block when exact & strict-indentation matches fail:
 * tolerates elastic blank lines and <=14% horizontal/comment drift under a strict uniqueness gate.
 */
export function healSearchBlockBitapAst(
  originalContent = '',
  searchText = '',
  replaceText = '',
  { maxEditRatio = 0.14, minAmbiguityGap = 0.18 } = {}
) {
  if (!originalContent || !searchText || typeof originalContent !== 'string' || typeof searchText !== 'string') {
    return { healed: false, reason: 'invalid_input' };
  }

  const isCrlf = originalContent.includes('\r\n');
  const eol = isCrlf ? '\r\n' : '\n';
  const contentLines = originalContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const rawSearchLines = searchText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  const searchNonEmpty = [];
  let firstSearchCodeIdx = -1;
  let lastSearchCodeIdx = -1;
  for (let i = 0; i < rawSearchLines.length; i++) {
    const l = rawSearchLines[i];
    const n = normCodeLine(l);
    if (n) {
      if (firstSearchCodeIdx === -1) firstSearchCodeIdx = i;
      lastSearchCodeIdx = i;
      searchNonEmpty.push({ raw: l, norm: n });
    }
  }
  const leadingCommentLines = firstSearchCodeIdx > 0
    ? rawSearchLines.slice(0, firstSearchCodeIdx).map((l) => l.trim()).filter(Boolean)
    : [];
  const trailingCommentLines = lastSearchCodeIdx >= 0 && lastSearchCodeIdx < rawSearchLines.length - 1
    ? rawSearchLines.slice(lastSearchCodeIdx + 1).map((l) => l.trim()).filter(Boolean)
    : [];
  if (searchNonEmpty.length < 2) {
    return { healed: false, reason: 'too_short' };
  }

  // Build dense index of non-empty content lines with original line pointers (blank-line elasticity)
  const contentNonEmpty = [];
  for (let i = 0; i < contentLines.length; i++) {
    const n = normCodeLine(contentLines[i]);
    if (n) contentNonEmpty.push({ origIdx: i, norm: n });
  }

  const m = searchNonEmpty.length;
  if (contentNonEmpty.length < m) {
    return { healed: false, reason: 'no_match' };
  }

  // Bitap-style anchor prefilter + line-window similarity scoring
  const minSim = 1 - maxEditRatio;
  const minCompetitorSim = Math.max(0, minSim - minAmbiguityGap);
  const competitorAnchorFloor = Math.min(0.72, Math.max(0.45, minCompetitorSim - 0.12));
  const candidates = [];

  for (let pos = 0; pos <= contentNonEmpty.length - m; pos++) {
    const firstSim = charDiceSimilarity(searchNonEmpty[0].norm, contentNonEmpty[pos].norm);
    const lastSim = charDiceSimilarity(searchNonEmpty[m - 1].norm, contentNonEmpty[pos + m - 1].norm);
    const qualifiesAnchor = firstSim >= 0.72 && lastSim >= 0.72;
    if (!qualifiesAnchor && firstSim < competitorAnchorFloor && lastSim < competitorAnchorFloor) continue;

    const spanLines = contentNonEmpty[pos + m - 1].origIdx - contentNonEmpty[pos].origIdx + 1;
    if (spanLines > rawSearchLines.length + 3) continue;

    let simSum = 0;
    let charWeightSum = 0;
    for (let j = 0; j < m; j++) {
      const w = Math.max(1, searchNonEmpty[j].norm.length);
      simSum += charDiceSimilarity(searchNonEmpty[j].norm, contentNonEmpty[pos + j].norm) * w;
      charWeightSum += w;
    }
    const sim = charWeightSum > 0 ? simSum / charWeightSum : 0;
    if (sim >= minCompetitorSim) {
      candidates.push({
        pos,
        startOrigIdx: contentNonEmpty[pos].origIdx,
        endOrigIdx: contentNonEmpty[pos + m - 1].origIdx,
        sim,
        qualifiesAsBest: qualifiesAnchor && sim >= minSim,
      });
    }
  }

  const qualifying = candidates.filter((c) => c.qualifiesAsBest);
  if (qualifying.length === 0) {
    return { healed: false, reason: 'no_match' };
  }

  qualifying.sort((a, b) => b.sim - a.sim);
  const best = qualifying[0];

  for (let i = 0; i < candidates.length; i++) {
    const other = candidates[i];
    if (other.pos !== best.pos && best.sim - other.sim < minAmbiguityGap) {
      return { healed: false, reason: 'ambiguous', similarity: Number(best.sim.toFixed(3)) };
    }
  }

  if (
    !anchorTokensMatch(searchNonEmpty[0].raw, contentLines[best.startOrigIdx]) ||
    !anchorTokensMatch(searchNonEmpty[m - 1].raw, contentLines[best.endOrigIdx])
  ) {
    return { healed: false, reason: 'anchor_mismatch', similarity: Number(best.sim.toFixed(3)) };
  }

  const targetLead = (contentLines[best.startOrigIdx].match(/^[ \t]*/) || [''])[0];
  const searchLead = (searchNonEmpty[0].raw.match(/^[ \t]*/) || [''])[0];
  let usesTabs = targetLead.includes('\t');
  let matchedHasAnyIndent = targetLead.length > 0;
  for (let idx = best.startOrigIdx; idx <= best.endOrigIdx; idx++) {
    const lineLead = (contentLines[idx].match(/^[ \t]*/) || [''])[0];
    if (lineLead.length > 0) matchedHasAnyIndent = true;
    if (lineLead.includes('\t')) {
      usesTabs = true;
      break;
    }
  }
  const targetIndentLen = targetLead.replace(/\t/g, '  ').length;
  const searchIndentLen = searchLead.replace(/\t/g, '  ').length;
  const indentDelta = targetIndentLen - searchIndentLen;

  let replaceLines = [];
  const normReplace = String(replaceText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normReplace !== '') {
    const rawRep = normReplace.split('\n');
    while (rawRep.length > 1 && !rawRep[0].trim()) rawRep.shift();
    while (rawRep.length > 1 && !rawRep[rawRep.length - 1].trim()) rawRep.pop();
    const replaceHasTabs = rawRep.some((l) => /^[ \t]*\t/.test(l));
    const replaceHasSpacesIndent = rawRep.some((l) => /^ +[^\s]/.test(l));
    const styleMatches =
      !matchedHasAnyIndent ||
      (usesTabs ? (replaceHasTabs || !replaceHasSpacesIndent) : !replaceHasTabs);
    const preserveReplaceIndent = indentDelta === 0 && targetLead === searchLead && styleMatches;
    replaceLines = rawRep.map((rLine) => {
      if (!rLine.trim()) return '';
      if (preserveReplaceIndent) return rLine;
      const rLead = (rLine.match(/^[ \t]*/) || [''])[0];
      const rBody = rLine.slice(rLead.length);
      const rLen = rLead.replace(/\t/g, '  ').length;
      const newLen = Math.max(0, rLen + indentDelta);
      const newLead = usesTabs
        ? '\t'.repeat(Math.floor(newLen / 2)) + ' '.repeat(newLen % 2)
        : ' '.repeat(newLen);
      return `${newLead}${rBody}`;
    });
  }

  let spliceStart = best.startOrigIdx;
  let spliceEnd = best.endOrigIdx;
  if (leadingCommentLines.length > 0) {
    let cursor = spliceStart - 1;
    let matchedAllLead = true;
    for (let k = leadingCommentLines.length - 1; k >= 0; k--) {
      while (cursor >= 0 && !contentLines[cursor].trim()) cursor--;
      if (cursor < 0 || normCodeLine(contentLines[cursor]) !== '') {
        matchedAllLead = false;
        break;
      }
      const cTrim = contentLines[cursor].trim();
      const sTrim = leadingCommentLines[k];
      if (cTrim !== sTrim && charDiceSimilarity(sTrim, cTrim) < 0.72) {
        matchedAllLead = false;
        break;
      }
      cursor--;
    }
    if (!matchedAllLead) {
      return { healed: false, reason: 'comment_mismatch', similarity: Number(best.sim.toFixed(3)) };
    }
    spliceStart = cursor + 1;
    while (spliceStart < best.startOrigIdx && !contentLines[spliceStart].trim()) spliceStart++;
  }
  if (trailingCommentLines.length > 0) {
    let cursor = spliceEnd + 1;
    let matchedAllTrail = true;
    for (let k = 0; k < trailingCommentLines.length; k++) {
      while (cursor < contentLines.length && !contentLines[cursor].trim()) cursor++;
      if (cursor >= contentLines.length || normCodeLine(contentLines[cursor]) !== '') {
        matchedAllTrail = false;
        break;
      }
      const cTrim = contentLines[cursor].trim();
      const sTrim = trailingCommentLines[k];
      if (cTrim !== sTrim && charDiceSimilarity(sTrim, cTrim) < 0.72) {
        matchedAllTrail = false;
        break;
      }
      cursor++;
    }
    if (!matchedAllTrail) {
      return { healed: false, reason: 'comment_mismatch', similarity: Number(best.sim.toFixed(3)) };
    }
    spliceEnd = cursor - 1;
    while (spliceEnd > best.endOrigIdx && !contentLines[spliceEnd].trim()) spliceEnd--;
  }

  const removeCount = spliceEnd - spliceStart + 1;
  contentLines.splice(spliceStart, removeCount, ...replaceLines);

  return {
    healed: true,
    nextContent: contentLines.join(eol),
    similarity: Number(best.sim.toFixed(3)),
    matchedLine: spliceStart + 1,
    savedRetryChars: originalContent.length,
  };
}

// ============================================================================
// 3. Brace-Balanced Intra-Function Goal Skimmer (SWE-Pruner AST)
// ============================================================================

function stripStringsAndCommentsStateful(line = '', state = { inBlockComment: false, inTemplate: false, tplStack: [] }) {
  const s = String(line || '');
  let out = '';
  let lastSig = '';
  let lastWord = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = i + 1 < s.length ? s[i + 1] : '';

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false;
        i++;
      }
      continue;
    }

    if (state.inTemplate) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '`') {
        state.inTemplate = false;
        out += '""';
        lastSig = '"';
        lastWord = '';
        continue;
      }
      if (ch === '$' && next === '{') {
        state.inTemplate = false;
        state.tplStack.push(0);
        lastSig = '{';
        lastWord = '';
        i++;
        continue;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }
    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === q) break;
        j++;
      }
      i = j;
      out += '""';
      lastSig = '"';
      lastWord = '';
      continue;
    }
    if (ch === '`') {
      state.inTemplate = true;
      lastWord = '';
      continue;
    }
    if (ch === '/') {
      const canRegex =
        !lastSig ||
        '(=?:,[!&|{};+-*%<>~^'.includes(lastSig) ||
        REGEX_PRECEDING_KEYWORDS.has(lastWord);
      if (canRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < s.length) {
          if (s[j] === '\\') { j += 2; continue; }
          if (s[j] === '[') { inClass = true; j++; continue; }
          if (s[j] === ']') { inClass = false; j++; continue; }
          if (s[j] === '/' && !inClass) { closed = true; break; }
          j++;
        }
        if (closed) {
          i = j;
          out += '""';
          lastSig = '"';
          lastWord = '';
          continue;
        }
      }
    }
    if (ch === '{') {
      if (state.tplStack.length > 0) state.tplStack[state.tplStack.length - 1]++;
      out += '{';
      lastSig = '{';
      lastWord = '';
      continue;
    }
    if (ch === '}') {
      if (state.tplStack.length > 0) {
        if (state.tplStack[state.tplStack.length - 1] === 0) {
          state.tplStack.pop();
          state.inTemplate = true;
          lastWord = '';
          continue;
        }
        state.tplStack[state.tplStack.length - 1]--;
      }
      out += '}';
      lastSig = '}';
      lastWord = '';
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++;
      const word = s.slice(i, j);
      out += word;
      lastWord = lastSig === '.' ? '' : word;
      lastSig = word[word.length - 1];
      i = j - 1;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      lastSig = ch;
      lastWord = '';
    }
  }
  return out;
}

function stripStringsAndLineComments(line = '') {
  return stripStringsAndCommentsStateful(line, { inBlockComment: false, inTemplate: false, tplStack: [] });
}

function analyzeBraceAndLexicalState(lineArr = []) {
  let delta = 0;
  let parenDelta = 0;
  let bracketDelta = 0;
  let parenNegative = false;
  let bracketNegative = false;
  const scanState = { inBlockComment: false, inTemplate: false, tplStack: [] };
  for (const l of lineArr) {
    const clean = stripStringsAndCommentsStateful(l, scanState);
    for (const ch of clean) {
      if (ch === '{') delta++;
      else if (ch === '}') delta--;
      else if (ch === '(') parenDelta++;
      else if (ch === ')') {
        parenDelta--;
        if (parenDelta < 0) parenNegative = true;
      } else if (ch === '[') bracketDelta++;
      else if (ch === ']') {
        bracketDelta--;
        if (bracketDelta < 0) bracketNegative = true;
      }
    }
  }
  return {
    delta,
    parenDelta,
    bracketDelta,
    parenNegative,
    bracketNegative,
    inBlockComment: scanState.inBlockComment,
    inTemplate: scanState.inTemplate,
    tplDepth: scanState.tplStack.length,
    balancedLexical: !scanState.inBlockComment && !scanState.inTemplate && scanState.tplStack.length === 0,
  };
}

/**
 * Splits a large function body into brace-balanced atomic control-flow/statement regions,
 * preserves local variable definitions referenced by high-scoring regions (1-hop data-flow),
 * and folds unrelated regions while keeping exact `{` === `}` balance.
 */
export function skimAstBranchesWithBraceBalance(codeText = '', query = '', { maxLines = 45 } = {}) {
  const raw = String(codeText || '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const budget = Math.max(16, Number(maxLines) || 45);
  if (lines.length <= budget) {
    return {
      ok: true,
      skimmed: false,
      originalLines: lines.length,
      keptLines: lines.length,
      savedChars: 0,
      braceBalanced: true,
      formatted: raw,
    };
  }

  const qConcepts = new Set();
  const qLower = String(query || '').toLowerCase();
  for (const tok of qLower.match(/[a-zа-яё0-9_]{2,}/g) || []) {
    qConcepts.add(tok);
    const st = stemWord(tok);
    if (st && st.length >= 3) qConcepts.add(st);
  }
  const exp = expandQueryBilingualStems(query || '');
  for (const c of exp?.allConcepts || []) qConcepts.add(String(c).toLowerCase());

  const scanState = { inBlockComment: false, inTemplate: false, tplStack: [] };
  let headerEnd = 0;
  let baseDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const maxHeaderLines = Math.min(24, Math.max(0, lines.length - 1));
  for (let i = 0; i < maxHeaderLines; i++) {
    const clean = stripStringsAndCommentsStateful(lines[i], scanState);
    for (const ch of clean) {
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
      else if (ch === '{') baseDepth++;
      else if (ch === '}') baseDepth--;
    }
    headerEnd = i + 1;
    const headerLexicalClean = !scanState.inBlockComment && !scanState.inTemplate && scanState.tplStack.length === 0;
    if (clean.includes('{') && baseDepth > 0 && parenDepth === 0 && bracketDepth === 0 && headerLexicalClean) break;
  }

  const tailStart = Math.max(headerEnd, lines.length - 1);
  const regions = [];
  let depth = baseDepth;
  const newRegion = (start) => ({
    start,
    lines: [],
    declaredVars: new Set(),
    usedVars: new Set(),
    score: 0,
    braceDelta: 0,
    parenDelta: 0,
    bracketDelta: 0,
    hasCode: false,
    hasDoStart: false,
    forceKeep: false,
  });
  let cur = newRegion(headerEnd);

  for (let i = headerEnd; i < tailStart; i++) {
    const line = lines[i];
    const inLexicalBefore = scanState.inBlockComment || scanState.inTemplate || scanState.tplStack.length > 0;
    const atTopLevelBefore = !inLexicalBefore && parenDepth === 0 && bracketDepth === 0 && depth === baseDepth;
    const clean = stripStringsAndCommentsStateful(line, scanState);
    const trimmedClean = clean.trim();
    if (trimmedClean) {
      cur.hasCode = true;
      if (atTopLevelBefore) {
        if (cur.hasDoStart && /^while\b/.test(trimmedClean)) {
          cur.hasDoStart = false;
        }
        const doMatch = trimmedClean.match(/(?:^|;)\s*(?:else\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*)?do\b/);
        if (doMatch) {
          const afterDo = trimmedClean.slice(doMatch.index + doMatch[0].length);
          if (!/\bwhile\s*\(/.test(afterDo)) {
            cur.hasDoStart = true;
          }
        }
      }
    }
    for (const ch of clean) {
      if (ch === '{') {
        depth++;
        cur.braceDelta++;
      } else if (ch === '}') {
        depth--;
        cur.braceDelta--;
      } else if (ch === '(') {
        parenDepth++;
        cur.parenDelta++;
      } else if (ch === ')') {
        parenDepth--;
        cur.parenDelta--;
      } else if (ch === '[') {
        bracketDepth++;
        cur.bracketDelta++;
      } else if (ch === ']') {
        bracketDepth--;
        cur.bracketDelta--;
      }
    }
    cur.lines.push(line);

    const declMatch = clean.match(/\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (declMatch) cur.declaredVars.add(declMatch[1]);
    for (const id of clean.match(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g) || []) cur.usedVars.add(id);

    const inLexicalBlock = scanState.inBlockComment || scanState.inTemplate || scanState.tplStack.length > 0;
    const parensAndBracketsBalanced =
      parenDepth === 0 &&
      bracketDepth === 0 &&
      cur.parenDelta === 0 &&
      cur.bracketDelta === 0;

    if (!inLexicalBlock && parensAndBracketsBalanced && baseDepth === 0 && depth > 0) {
      regions.push(cur);
      baseDepth = depth;
      cur = newRegion(i + 1);
      continue;
    }

    if (!inLexicalBlock && parensAndBracketsBalanced && depth < baseDepth) {
      regions.push(cur);
      baseDepth = Math.max(0, depth);
      cur = newRegion(i + 1);
      continue;
    }

    let nextTrim = '';
    const lookState = {
      inBlockComment: scanState.inBlockComment,
      inTemplate: scanState.inTemplate,
      tplStack: [...scanState.tplStack],
    };
    for (let k = i + 1; k < tailStart; k++) {
      const lookClean = stripStringsAndCommentsStateful(lines[k], lookState).trim();
      if (lookClean) {
        nextTrim = lookClean;
        break;
      }
    }
    const chainedClause =
      /^(?:else\b|catch\b|finally\b)/.test(nextTrim) ||
      (cur.hasDoStart && (/^while\b/.test(nextTrim) || nextTrim.startsWith('{') || /\bdo$/.test(trimmedClean))) ||
      (trimmedClean.endsWith(')') && nextTrim.startsWith('{'));
    const isBalancedBoundary =
      !inLexicalBlock &&
      parensAndBracketsBalanced &&
      depth <= baseDepth &&
      cur.braceDelta === 0 &&
      !chainedClause;
    if (isBalancedBoundary && (cur.lines.length >= 2 || clean.includes('}') || trimmedClean.endsWith(';'))) {
      regions.push(cur);
      cur = newRegion(i + 1);
    }
  }
  if (cur.lines.length > 0) {
    if (
      scanState.inBlockComment ||
      scanState.inTemplate ||
      scanState.tplStack.length > 0 ||
      cur.parenDelta !== 0 ||
      cur.bracketDelta !== 0
    ) {
      cur.forceKeep = true;
    }
    regions.push(cur);
  }

  for (const reg of regions) {
    const txt = reg.lines.join('\n').toLowerCase();
    let score = 0;
    for (const c of qConcepts) {
      if (c.length >= 2 && txt.includes(c)) score += 2.5;
    }
    if (/\b(?:return|throw)\b/.test(txt)) score += 0.5;
    reg.score = score;
  }

  const topRefs = new Set();
  for (const reg of regions) {
    if (reg.score >= 2.0) {
      for (const v of reg.usedVars) topRefs.add(v);
    }
  }
  for (const reg of regions) {
    for (const dv of reg.declaredVars) {
      if (topRefs.has(dv)) {
        reg.score += 2.5;
        break;
      }
    }
  }

  const ranked = [...regions].sort((a, b) => b.score - a.score || a.start - b.start);
  const keepSet = new Set();
  let remaining = Math.max(4, budget - headerEnd - (lines.length - tailStart));
  for (const reg of regions) {
    if (reg.braceDelta !== 0 || reg.parenDelta !== 0 || reg.bracketDelta !== 0 || reg.forceKeep) {
      keepSet.add(reg.start);
      remaining -= reg.lines.length;
    }
  }
  for (const reg of ranked) {
    if (keepSet.has(reg.start)) continue;
    if (reg.score <= 0 && keepSet.size > 0) continue;
    if (reg.lines.length <= remaining || keepSet.size === 0) {
      keepSet.add(reg.start);
      remaining -= reg.lines.length;
    }
    if (remaining <= 0) break;
  }

  const out = [];
  for (let i = 0; i < headerEnd; i++) out.push(lines[i]);

  let foldStart = -1;
  let foldEnd = -1;
  const flushFold = () => {
    if (foldStart !== -1) {
      out.push(`  /* ... [lines ${foldStart + 1}-${foldEnd + 1} folded (brace-balanced)] ... */`);
      foldStart = -1;
      foldEnd = -1;
    }
  };

  for (const reg of regions) {
    if (keepSet.has(reg.start)) {
      flushFold();
      out.push(...reg.lines);
    } else {
      if (foldStart === -1) foldStart = reg.start;
      foldEnd = reg.start + reg.lines.length - 1;
    }
  }
  flushFold();
  for (let i = tailStart; i < lines.length; i++) out.push(lines[i]);

  const formatted = out.join('\n');
  const origScan = analyzeBraceAndLexicalState(lines);
  const outScan = analyzeBraceAndLexicalState(out);
  const origBalanced =
    origScan.delta === 0 &&
    origScan.parenDelta === 0 &&
    origScan.bracketDelta === 0 &&
    !origScan.parenNegative &&
    !origScan.bracketNegative &&
    origScan.balancedLexical;
  if (
    origScan.delta !== outScan.delta ||
    origScan.parenDelta !== outScan.parenDelta ||
    origScan.bracketDelta !== outScan.bracketDelta ||
    (!origScan.parenNegative && outScan.parenNegative) ||
    (!origScan.bracketNegative && outScan.bracketNegative) ||
    !outScan.balancedLexical
  ) {
    return {
      ok: true,
      skimmed: false,
      originalLines: lines.length,
      keptLines: lines.length,
      savedChars: 0,
      braceBalanced: origBalanced,
      formatted: raw,
    };
  }
  return {
    ok: true,
    skimmed: true,
    originalLines: lines.length,
    keptLines: out.length,
    savedChars: Math.max(0, raw.length - formatted.length),
    braceBalanced: origBalanced,
    formatted,
  };
}

// ============================================================================
// 4. Deterministic Session Fact Table Extractor (Zero-Hallucination Compaction)
// ============================================================================

/**
 * Extracts a compact, deterministic fact table from early transcript steps:
 * modified file paths, verification command outcomes, and top recurring symbol/flag identifiers.
 */
export function extractDeterministicFactTable(steps = []) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  const editedPaths = new Set();
  const cmdHistory = [];
  const symbolCounts = new Map();

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        const name = tc?.name || '';
        const args = tc?.args || {};
        if (name === 'edit_file' || name === 'write_file') {
          const p = args.Path || args.path || args.filePath;
          if (p) editedPaths.add(path.basename(String(p)).replace(/["'`]+$/g, '').trim());
        } else if (name === 'run_command') {
          const cmd = String(args.CommandLine || args.command || '').replace(/\s+/g, ' ').trim();
          if (cmd && cmdHistory.length < 4) cmdHistory.push(cmd.slice(0, 56));
        }
      }
    }
    const text = typeof step.content === 'string' ? step.content.slice(0, 8192) : '';
    if (text) {
      let matchedCount = 0;
      for (const m of text.matchAll(/\b[A-Za-z0-9_]{5,}\b/g)) {
        const s = m[0];
        if (s.length > 128) continue;
        const isCamel =
          s.length >= 6 &&
          /^[a-z][a-zA-Z0-9]+$/.test(s) &&
          /[A-Z]/.test(s.slice(3, -2));
        const isScreaming = !isCamel && /^[A-Z][A-Z0-9_]{4,}$/.test(s);
        if (!isCamel && !isScreaming) continue;
        symbolCounts.set(s, (symbolCounts.get(s) || 0) + 1);
        if (++matchedCount >= 30) break;
      }
    }
  }

  const topSyms = Array.from(symbolCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([s]) => `\`${s}\``);

  const lines = [];
  if (editedPaths.size > 0) lines.push(`- Edited: ${Array.from(editedPaths).slice(0, 8).map((f) => `\`${f}\``).join(', ')}`);
  if (cmdHistory.length > 0) lines.push(`- Commands: ${cmdHistory.map((c) => `\`${c}\``).join('; ')}`);
  if (topSyms.length > 0) lines.push(`- Key Symbols: ${topSyms.join(', ')}`);

  if (lines.length === 0) return '';
  let md = `### ⚙️ CPU Deterministic Fact Table:\n${lines.join('\n')}`;
  if (md.length > 420) md = `${md.slice(0, 417)}...`;
  return md;
}
