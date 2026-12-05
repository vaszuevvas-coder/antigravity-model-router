/**
 * @file deslop-lint.mjs
 * @description Ousterhout-inspired structural linter (ported from deterministic-machines/deslop-please):
 *   - module-cycle (DESLOP_MODULE_CYCLE): directory/module-level Tarjan SCC cycles
 *   - tangle (DESLOP_TANGLE): bidirectional cross-directory / parent-child component entanglement
 *   - shallow-module (DESLOP_SHALLOW_MODULE): pass-through wrappers or wide-API modules (shown >= hidden)
 *   - wide-directory (DESLOP_WIDE_DIRECTORY): directory holding >15 immediate code files/subdirs
 *   - long-file (DESLOP_LONG_FILE): file exceeding 2,000 lines
 *   - Plain-text .allow baseline suppression (`<lint> <key>` per line, sorted)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import { detectShallowPassThroughModule } from './graph-and-contracts.mjs';
import { isTestFilePath } from './stack-detector.mjs';

export const DEFAULT_DESLOP_THRESHOLDS = Object.freeze({
  maxDirMembers: 15,     // deslop-please layout.rs MOST_MEMBERS
  maxFileLines: 2000,    // deslop-please layout.rs MOST_LINES
  minShallowExports: 7,  // deslop-please HELD_IN_MIND = 7
  shallowBreakEven: 1,   // deslop-please shallow.rs BREAK_EVEN = 1 (shown >= hidden)
});

export const DESLOP_RULE_MAP = Object.freeze({
  'module-cycle': 'DESLOP_MODULE_CYCLE',
  'tangle': 'DESLOP_TANGLE',
  'shallow-module': 'DESLOP_SHALLOW_MODULE',
  'wide-directory': 'DESLOP_WIDE_DIRECTORY',
  'long-file': 'DESLOP_LONG_FILE',
});

const RULE_ID_TO_LINT = Object.freeze(
  Object.fromEntries(Object.entries(DESLOP_RULE_MAP).map(([lint, ruleId]) => [ruleId, lint]))
);

const CODE_LANGUAGES = new Set([
  'javascript', 'typescript', 'python', 'go', 'rust', 'c_cpp', 'csharp', 'java',
]);

const SHALLOW_SKIP_RE = /(?:^|\/)(?:index|main|cli|mod|lib|types|constants|__init__)\.[a-z0-9]+$|\.d\.[cm]?ts$|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)(?:tests?|__tests__|fixtures?|examples?|docs_src)\//i;

function normPosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function getModuleDir(relPath) {
  const clean = normPosix(relPath);
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? '.' : clean.slice(0, idx);
}

function isParentChildDir(a, b) {
  if (a === '.' || b === '.' || a === b) return false;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

const JS_REGEX_PREFIX_KW = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'yield', 'await', 'else', 'do', 'new', 'instanceof', 'extends', 'export', 'default',
]);

function tryScanJsRegexLiteral(src, startIdx) {
  const n = src.length;
  if (src[startIdx] !== '/') return -1;
  const next = src[startIdx + 1] || '';
  if (!next || next === '/' || next === '*' || next === '\n' || next === '\r') return -1;
  let j = startIdx + 1;
  let inClass = false;
  while (j < n) {
    const rc = src[j];
    if (rc === '\n' || rc === '\r') return -1;
    if (rc === '\\') {
      if (j + 1 >= n || src[j + 1] === '\n' || src[j + 1] === '\r') return -1;
      j += 2;
      continue;
    }
    if (rc === '[') {
      inClass = true;
    } else if (rc === ']') {
      inClass = false;
    } else if (rc === '/' && !inClass) {
      j++;
      while (j < n && /[a-zA-Z]/.test(src[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

function stripJsTsCommentsAndStrings(src) {
  const n = src.length;
  let out = '';
  let i = 0;
  let state = 'code'; // 'code' | 'template'
  let canStartRegex = true;
  const tplStack = [];
  const emit = (s) => {
    if (tplStack.length === 0) out += s;
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1] || '';

    if (state === 'template') {
      if (ch === '\\' && i + 1 < n) {
        if (next === '\r' && src[i + 2] === '\n') {
          out += '\n';
          i += 3;
        } else {
          if (next === '\n') out += '\n';
          i += 2;
        }
        continue;
      }
      if (ch === '$' && next === '{') {
        tplStack.push(0);
        state = 'code';
        canStartRegex = true;
        i += 2;
        continue;
      }
      if (ch === '`') {
        state = 'code';
        canStartRegex = false;
        emit('`');
        i++;
        continue;
      }
      if (ch === '\n') out += '\n';
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2;
          break;
        }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      emit(q + q);
      i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          if (src[i + 1] === '\r' && src[i + 2] === '\n') {
            out += '\n';
            i += 3;
          } else {
            if (src[i + 1] === '\n') out += '\n';
            i += 2;
          }
          continue;
        }
        if (c === '\n') {
          out += '\n';
          i++;
          break;
        }
        i++;
        if (c === q) break;
      }
      canStartRegex = false;
      continue;
    }
    if (ch === '`') {
      emit('`');
      state = 'template';
      i++;
      continue;
    }
    if (tplStack.length > 0) {
      if (ch === '{') {
        tplStack[tplStack.length - 1]++;
        canStartRegex = true;
        i++;
        continue;
      }
      if (ch === '}') {
        if (tplStack[tplStack.length - 1] > 0) {
          tplStack[tplStack.length - 1]--;
          canStartRegex = true;
        } else {
          tplStack.pop();
          state = 'template';
        }
        i++;
        continue;
      }
    }
    if (ch === '/' && canStartRegex) {
      const regexEnd = tryScanJsRegexLiteral(src, i);
      if (regexEnd !== -1) {
        emit(' ');
        canStartRegex = false;
        i = regexEnd;
        continue;
      }
    }

    if (ch === '\n') {
      out += '\n';
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      emit(ch);
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      emit(word);
      canStartRegex = JS_REGEX_PREFIX_KW.has(word);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(src[j])) j++;
      emit(src.slice(i, j));
      canStartRegex = false;
      i = j;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      emit(ch + next);
      canStartRegex = false;
      i += 2;
      continue;
    }
    if (ch === '=' && next === '>') {
      emit('=>');
      canStartRegex = true;
      i += 2;
      continue;
    }

    emit(ch);
    if (ch === ')' || ch === ']' || ch === '.') {
      canStartRegex = false;
    } else if ('=(,:!&|?+~^;{}[<>*-/%'.includes(ch)) {
      canStartRegex = true;
    }
    i++;
  }
  return out;
}

function stripCommentsAndStringsForDeslop(text = '', language = '') {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const isJsTs = language === 'javascript' || language === 'typescript';
  if (isJsTs) return stripJsTsCommentsAndStrings(src);

  const n = src.length;
  const isPython = language === 'python';
  const isGo = language === 'go';
  const isRust = language === 'rust';
  let out = '';
  let i = 0;

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1] || '';

    if (isPython) {
      if (ch === '#') {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if ((ch === '"' || ch === "'") && src[i + 1] === ch && src[i + 2] === ch) {
        const fence = ch + ch + ch;
        out += '   ';
        i += 3;
        while (i < n) {
          if (src[i] === '\\' && i + 1 < n) {
            if (src[i + 1] === '\n') out += '\n';
            i += 2;
            continue;
          }
          if (src.startsWith(fence, i)) {
            i += 3;
            break;
          }
          if (src[i] === '\n') out += '\n';
          i++;
        }
        continue;
      }
    } else {
      if (ch === '/' && next === '/') {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < n) {
          if (src[i] === '*' && src[i + 1] === '/') {
            i += 2;
            break;
          }
          if (src[i] === '\n') out += '\n';
          i++;
        }
        continue;
      }
    }

    if (isRust && (ch === 'r' || ((ch === 'b' || ch === 'c') && next === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))) {
      const prefixLen = ch === 'r' ? 1 : 2;
      let j = i + prefixLen;
      while (j < n && src[j] === '#') j++;
      if (j < n && src[j] === '"') {
        const endFence = '"' + '#'.repeat(j - (i + prefixLen));
        out += '""';
        i = j + 1;
        while (i < n) {
          if (src.startsWith(endFence, i)) {
            i += endFence.length;
            break;
          }
          if (src[i] === '\n') out += '\n';
          i++;
        }
        continue;
      }
    }

    if (isGo && ch === '`') {
      out += '``';
      i++;
      while (i < n) {
        const c = src[i++];
        if (c === '\n') out += '\n';
        if (c === '`') break;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const q = ch;
      if (isRust && q === "'") {
        const mChar = /^'(?:[^'\\\r\n]|\\(?:.|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,6}\}))'/.exec(src.slice(i, i + 20));
        if (mChar) {
          out += "''";
          i += mChar[0].length;
        } else {
          out += ch;
          i++;
        }
        continue;
      }
      out += q + q;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          if (src[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (c === '\n') {
          out += '\n';
          i++;
          if (q !== '`') break;
          continue;
        }
        i++;
        if (c === q) break;
      }
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Counts top-level / module-level function & class definitions (total vs exported)
 * in JS/TS/Python/Go/Rust for Ousterhout shallow-module break-even analysis.
 */
function countInternalVsExportedSymbols(text = '', language = '', namedExports = []) {
  if (!text) return { totalWorking: 0, exportedCount: 0, internalCount: 0 };
  const cleanText = stripCommentsAndStringsForDeslop(text, language);
  let totalWorking = 0;
  let exportedCount = 0;

  if (language === 'javascript' || language === 'typescript') {
    const fnRe = /^(export\s+(?:default\s+)?)?(?:(?:async|abstract|declare)\s+)*(?:function\s*\*?\s*([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\n]+)?\s*=\s*(?:async\s+)?(?:<[^>\n]+>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)(?:\s*:\s*[^=\n]+)?\s*=>)/gm;
    const definedNames = new Set();
    const exportedDefinedNames = new Set();
    let m;
    while ((m = fnRe.exec(cleanText)) !== null) {
      const symName = m[2] || m[3] || m[4];
      if (!symName) continue;
      definedNames.add(symName);
      if (m[1]) {
        exportedDefinedNames.add(symName);
      }
    }

    const markExported = (name) => {
      if (name && definedNames.has(name)) exportedDefinedNames.add(name);
    };

    const bottomRe = /^export\s*\{([^}]+)\}(?!\s*from\b)/gm;
    while ((m = bottomRe.exec(cleanText)) !== null) {
      for (const spec of m[1].split(',')) {
        const local = spec.trim().split(/\s+as\s+/i)[0].trim();
        markExported(local);
      }
    }

    const cjsObjRe = /module\.exports\s*=\s*\{([^}]+)\}/g;
    while ((m = cjsObjRe.exec(cleanText)) !== null) {
      for (const entry of m[1].split(',')) {
        const parts = entry.split(':');
        const val = (parts.length > 1 ? parts[1] : parts[0]).trim();
        if (/^[A-Za-z_$][\w$]*$/.test(val)) markExported(val);
      }
    }

    const cjsAssignRe = /^(?:module\.)?exports(?:\.[A-Za-z_$][\w$]*)?\s*=\s*([A-Za-z_$][\w$]*)\s*;?/gm;
    while ((m = cjsAssignRe.exec(cleanText)) !== null) {
      markExported(m[1]);
    }

    if (Array.isArray(namedExports)) {
      for (const ne of namedExports) {
        if (typeof ne === 'string') markExported(ne);
      }
    }

    totalWorking = definedNames.size;
    exportedCount = exportedDefinedNames.size;
    const internalCount = Math.max(0, totalWorking - exportedCount);
    return { totalWorking, exportedCount, internalCount };
  } else if (language === 'python') {
    const pyRe = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][\w]*)/gm;
    let m;
    while ((m = pyRe.exec(cleanText)) !== null) {
      totalWorking++;
      if (!m[1].startsWith('_')) exportedCount++;
    }
  } else if (language === 'go') {
    const goRe = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/gm;
    let m;
    while ((m = goRe.exec(cleanText)) !== null) {
      totalWorking++;
      if (/^[A-Z]/.test(m[1])) exportedCount++;
    }
  } else if (language === 'rust') {
    const rsRe = /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][\w]*)/gm;
    let m;
    while ((m = rsRe.exec(cleanText)) !== null) {
      totalWorking++;
      if (m[1] && !/^pub\s*\(\s*(?:crate|super|self)\s*\)/.test(m[1])) exportedCount++;
    }
  }

  const internalCount = Math.max(0, totalWorking - exportedCount);
  return { totalWorking, exportedCount, internalCount };
}

/**
 * Computes canonical allowlist key for a deslop finding.
 */
export function getDeslopAllowKey(finding) {
  if (!finding) return '';
  const lint = RULE_ID_TO_LINT[finding.ruleId] || finding.deslopLint;
  if (!lint) return '';
  const key = String(finding.allowKey || finding.file || '').trim();
  return key ? `${lint} ${key}` : '';
}

/**
 * Parses a plain-text `.allow` file (`<lint> <key>` per line, `#` comments allowed).
 */
export function parseAllowList(text = '') {
  const entries = new Set();
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx <= 0) {
      return { ok: false, entries, invalidLine: i + 1 };
    }
    const lint = trimmed.slice(0, spaceIdx).trim();
    const key = trimmed.slice(spaceIdx + 1).trim();
    if (!Object.hasOwn(DESLOP_RULE_MAP, lint) || !key) {
      return { ok: false, entries, invalidLine: i + 1 };
    }
    entries.add(`${lint} ${key}`);
  }
  return { ok: true, entries };
}

/**
 * Formats deslop findings into a deterministic sorted plain-text `.allow` baseline.
 */
export function formatAllowList(findings = []) {
  const keys = new Set();
  for (const f of Array.isArray(findings) ? findings : []) {
    const k = getDeslopAllowKey(f);
    if (k) keys.add(k);
  }
  const sorted = Array.from(keys).sort();
  if (sorted.length === 0) return '';
  return `${sorted.join('\n')}\n`;
}

/**
 * Filters deslop findings against an allowlist Set. Fixing an allowed entry never fails.
 */
export function filterWithAllowList(findings = [], allowEntries = new Set()) {
  if (!allowEntries || allowEntries.size === 0) {
    return { kept: Array.isArray(findings) ? findings : [], suppressedCount: 0 };
  }
  const kept = [];
  let suppressedCount = 0;
  for (const f of Array.isArray(findings) ? findings : []) {
    const k = getDeslopAllowKey(f);
    if (k && allowEntries.has(k)) {
      suppressedCount++;
    } else {
      kept.push(f);
    }
  }
  return { kept, suppressedCount };
}

/**
 * Reads an allowlist file from disk if it exists.
 */
export function readAllowListFile(allowPath = '') {
  if (!allowPath || !existsSync(allowPath)) {
    return { ok: true, exists: false, entries: new Set() };
  }
  try {
    const raw = readFileSync(allowPath, 'utf8');
    const parsed = parseAllowList(raw);
    return { ...parsed, exists: true };
  } catch (err) {
    return { ok: false, exists: true, entries: new Set(), error: String(err?.message || err) };
  }
}

/**
 * Writes a sorted allowlist baseline file to disk.
 */
export function writeAllowListFile(allowPath = '', findings = []) {
  if (!allowPath) return { ok: false, count: 0 };
  const text = formatAllowList(findings);
  mkdirSync(dirname(allowPath), { recursive: true });
  writeFileSync(allowPath, text, 'utf8');
  const count = text ? text.trim().split('\n').length : 0;
  return { ok: true, count, path: allowPath };
}

/**
 * Executes all 5 deslop-please structural checks across the workspace.
 * @param {object} params
 * @param {Array<object>} params.fileResults Per-file audit summaries
 * @param {Map<string, string[]>} [params.adjMap] Resolved file-to-file directed import graph
 * @param {object} [params.thresholds] Optional threshold overrides
 */
export function runDeslopLint(rawParams = {}) {
  const { fileResults = [], adjMap = new Map(), thresholds = {} } =
    rawParams && typeof rawParams === 'object' ? rawParams : {};
  const cfg = { ...DEFAULT_DESLOP_THRESHOLDS, ...(thresholds && typeof thresholds === 'object' ? thresholds : {}) };
  const findings = [];
  const codeFiles = (Array.isArray(fileResults) ? fileResults : []).filter(
    (fr) => fr?.relPath && CODE_LANGUAGES.has(fr.language)
  );

  // 1. [layout] long-file (> MOST_LINES) & wide-directory (> MOST_MEMBERS)
  const dirMembers = new Map();
  for (const fr of codeFiles) {
    const rel = normPosix(fr.relPath);
    const linesCount = Number(fr.linesCount || 0);
    if (linesCount > cfg.maxFileLines) {
      findings.push({
        tier: 'T2',
        ruleId: DESLOP_RULE_MAP['long-file'],
        deslopLint: 'long-file',
        allowKey: rel,
        severity: 'MEDIUM',
        cwe: 'CWE-1120',
        confidence: 0.98,
        file: rel,
        line: 1,
        message: `File has ${linesCount} lines (limit ${cfg.maxFileLines}); split into focused deep modules`,
        evidence: `lines=${linesCount} > ${cfg.maxFileLines}`,
      });
    }

    // Track every ancestor directory and the immediate member holding this code file (deslop-please holders())
    const parts = rel.split('/');
    for (let i = 0; i < parts.length; i++) {
      const dirKey = i === 0 ? '.' : parts.slice(0, i).join('/');
      const member = i < parts.length - 1 ? `${parts[i]}/` : parts[i];
      if (!dirMembers.has(dirKey)) dirMembers.set(dirKey, new Set());
      dirMembers.get(dirKey).add(member);
    }
  }

  for (const [dirKey, members] of Array.from(dirMembers.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    if (members.size > cfg.maxDirMembers) {
      const sample = Array.from(members).sort().slice(0, 5).join(', ');
      findings.push({
        tier: 'T2',
        ruleId: DESLOP_RULE_MAP['wide-directory'],
        deslopLint: 'wide-directory',
        allowKey: dirKey,
        severity: 'MEDIUM',
        cwe: 'CWE-1075',
        confidence: 0.96,
        file: dirKey,
        line: 1,
        message: `Directory '${dirKey}' holds ${members.size} code members (limit ${cfg.maxDirMembers}); group by domain`,
        evidence: `${members.size} members (${sample}, ...)`,
      });
    }
  }

  // 2. [cycles & tangles] Directory/module-level dependency graph (production files only)
  const dirAdjSets = new Map();
  const dirEdgePairs = new Map(); // "dirA->dirB" => Set<"fileA->fileB">
  const safeAdj = adjMap instanceof Map ? adjMap : new Map();
  const testFileSet = new Set();
  for (const fr of Array.isArray(fileResults) ? fileResults : []) {
    if (fr?.relPath && fr.isTestFile) {
      testFileSet.add(normPosix(fr.relPath));
    }
  }
  const isTestEdgeFile = (relPath) => {
    const clean = normPosix(relPath);
    return testFileSet.has(clean) || isTestFilePath(clean);
  };

  for (const [fromFile, targets] of safeAdj.entries()) {
    const cleanFrom = normPosix(fromFile);
    if (isTestEdgeFile(cleanFrom)) continue;
    const fromDir = getModuleDir(cleanFrom);
    if (!dirAdjSets.has(fromDir)) dirAdjSets.set(fromDir, new Set());
    for (const toFile of targets || []) {
      const cleanTo = normPosix(toFile);
      if (isTestEdgeFile(cleanTo)) continue;
      const toDir = getModuleDir(cleanTo);
      if (fromDir === toDir) continue;
      dirAdjSets.get(fromDir).add(toDir);
      const edgeKey = `${fromDir}->${toDir}`;
      if (!dirEdgePairs.has(edgeKey)) dirEdgePairs.set(edgeKey, new Set());
      dirEdgePairs.get(edgeKey).add(`${posix.basename(cleanFrom)}->${posix.basename(cleanTo)}`);
    }
  }

  const dirAdjMap = new Map();
  for (const [d, set] of dirAdjSets.entries()) {
    dirAdjMap.set(d, Array.from(set).sort());
  }

  // 2a. module-cycle (directory-level SCCs, excluding pure 2-node parent-child tangles handled separately)
  const findDirSccs = (adj) => {
    let idx = 0;
    const indices = new Map();
    const lowlink = new Map();
    const stack = [];
    const onStack = new Set();
    const sccs = [];
    const strongConnect = (v) => {
      indices.set(v, idx);
      lowlink.set(v, idx);
      idx++;
      stack.push(v);
      onStack.add(v);
      for (const w of adj.get(v) || []) {
        if (!indices.has(w)) {
          strongConnect(w);
          lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
        }
      }
      if (lowlink.get(v) === indices.get(v)) {
        const comp = [];
        while (true) {
          const w = stack.pop();
          onStack.delete(w);
          comp.push(w);
          if (w === v) break;
        }
        if (comp.length >= 2) sccs.push(comp);
      }
    };
    for (const node of adj.keys()) {
      if (!indices.has(node)) strongConnect(node);
    }
    return sccs;
  };

  const buildSccRepresentativeChain = (comp, adj) => {
    const compSet = new Set(comp);
    const sorted = comp.slice().sort();
    let bestChain = null;
    for (const start of sorted) {
      const queue = [[start]];
      const seen = new Set([start]);
      while (queue.length > 0) {
        const pathArr = queue.shift();
        const tail = pathArr[pathArr.length - 1];
        for (const nxt of adj.get(tail) || []) {
          if (!compSet.has(nxt)) continue;
          if (nxt === start && pathArr.length >= 2) {
            const candidate = [...pathArr, start];
            if (!bestChain || pathArr.length > new Set(bestChain).size) {
              bestChain = candidate;
            }
            if (pathArr.length >= 3) return candidate;
            continue;
          }
          if (!seen.has(nxt)) {
            seen.add(nxt);
            queue.push([...pathArr, nxt]);
          }
        }
      }
    }
    return bestChain || [...sorted, sorted[0]];
  };

  const dirSccs = findDirSccs(dirAdjMap);
  const reportedCyclePairs = new Set();
  for (const comp of dirSccs) {
    const uniqueDirs = comp.slice().sort();
    if (uniqueDirs.length < 2) continue;
    // Skip pure 2-node parent-child SCC so it is reported specifically as `tangle`
    if (uniqueDirs.length === 2 && isParentChildDir(uniqueDirs[0], uniqueDirs[1])) continue;

    const chain = buildSccRepresentativeChain(uniqueDirs, dirAdjMap);
    const chainUniqueCount = new Set(chain).size;
    const evidence = chainUniqueCount < uniqueDirs.length
      ? `${chain.join(' -> ')} (SCC: ${uniqueDirs.join(', ')})`
      : chain.join(' -> ');

    const sortedKey = uniqueDirs.join(' <-> ');
    for (let i = 0; i < uniqueDirs.length; i++) {
      for (let j = i + 1; j < uniqueDirs.length; j++) {
        reportedCyclePairs.add([uniqueDirs[i], uniqueDirs[j]].sort().join(' <-> '));
      }
    }
    findings.push({
      tier: 'T2',
      ruleId: DESLOP_RULE_MAP['module-cycle'],
      deslopLint: 'module-cycle',
      allowKey: sortedKey,
      severity: 'MEDIUM',
      cwe: 'CWE-1047',
      confidence: 0.94,
      file: uniqueDirs[0],
      line: 1,
      message: `Module/directory dependency cycle (${chain.length - 1} hops): define a clear layer hierarchy`,
      evidence,
    });
  }

  // 2b. tangle (bidirectional parent-child or cross-layer entanglement without a direct file cycle)
  const seenTangles = new Set();
  for (const [dirA, neighbors] of dirAdjMap.entries()) {
    for (const dirB of neighbors) {
      if (dirA >= dirB) continue;
      const revNeighbors = dirAdjSets.get(dirB);
      if (!revNeighbors || !revNeighbors.has(dirA)) continue;
      const pairKey = `${dirA} <-> ${dirB}`;
      if (seenTangles.has(pairKey) || reportedCyclePairs.has(pairKey)) continue;
      seenTangles.add(pairKey);
      const fwd = Array.from(dirEdgePairs.get(`${dirA}->${dirB}`) || []).slice(0, 2).join(', ');
      const bwd = Array.from(dirEdgePairs.get(`${dirB}->${dirA}`) || []).slice(0, 2).join(', ');
      findings.push({
        tier: 'T2',
        ruleId: DESLOP_RULE_MAP['tangle'],
        deslopLint: 'tangle',
        allowKey: pairKey,
        severity: 'MEDIUM',
        cwe: 'CWE-1047',
        confidence: 0.92,
        file: dirA,
        line: 1,
        message: `Mutually entangled modules '${dirA}' and '${dirB}': extract shared contract or invert one direction`,
        evidence: `${fwd} | ${bwd}`,
      });
    }
  }

  // 3. [shallow] shallow-module: pass-through wrappers OR wide-API ratio (shown >= hidden * breakEven)
  for (const fr of codeFiles) {
    if (fr.isTestFile) continue;
    const rel = normPosix(fr.relPath);
    if (SHALLOW_SKIP_RE.test(rel)) continue;

    let rawText = '';
    try {
      if (fr.file && existsSync(fr.file)) {
        rawText = readFileSync(fr.file, 'utf8').replace(/^\uFEFF/, '');
      }
    } catch {
      continue;
    }
    if (!rawText) continue;

    // 3a. Pure pass-through wrapper module (1:1 argument forwarding)
    if (fr.language === 'javascript' || fr.language === 'typescript') {
      const pt = detectShallowPassThroughModule(rawText, rel);
      if (pt.isShallow) {
        findings.push({
          tier: 'T2',
          ruleId: DESLOP_RULE_MAP['shallow-module'],
          deslopLint: 'shallow-module',
          allowKey: rel,
          severity: 'MEDIUM',
          cwe: 'CWE-1061',
          confidence: 0.9,
          file: rel,
          line: 1,
          message: `Shallow pass-through module (${pt.wrapperCount} forwarding wrappers): collapse into caller or deepen interface`,
          evidence: `wrappers: ${pt.exports.slice(0, 5).join(', ')}`,
        });
        continue;
      }
    }

    // 3b. Wide-interface ratio: exposes >= minShallowExports AND hides fewer internal helpers than it exposes
    const sym = countInternalVsExportedSymbols(rawText, fr.language, fr.exports?.namedExports || []);
    if (
      sym.exportedCount >= cfg.minShallowExports &&
      sym.totalWorking >= cfg.minShallowExports &&
      sym.exportedCount >= sym.internalCount * cfg.shallowBreakEven
    ) {
      findings.push({
        tier: 'T2',
        ruleId: DESLOP_RULE_MAP['shallow-module'],
        deslopLint: 'shallow-module',
        allowKey: rel,
        severity: 'MEDIUM',
        cwe: 'CWE-1061',
        confidence: 0.84,
        file: rel,
        line: 1,
        message: `Shallow module exposes ${sym.exportedCount} of ${sym.totalWorking} symbols (hides only ${sym.internalCount}): narrow the public interface`,
        evidence: `exported=${sym.exportedCount}, internal=${sym.internalCount}, total=${sym.totalWorking}`,
      });
    }
  }

  return {
    findings,
    stats: {
      checkedFiles: codeFiles.length,
      checkedDirs: dirMembers.size,
      totalFindings: findings.length,
    },
  };
}
