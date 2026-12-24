/**
 * @file sqlite-knowledge-hub.mjs
 * @description Persistent NVMe Knowledge Hub powered by built-in Node.js `node:sqlite` (WAL mode, zero external deps):
 *   1. Persistent RepairKV snapshots & SHA-1 AST metadata cache (<30ms cold start after reboot; does NOT duplicate i8bin-v2 vectors).
 *   2. Victory Recipes (`victory_recipes`): confirmed test-passing bugfix patterns paired with Pitfall Ledger.
 *   3. Cross-Repo Federation (`repo_federation`): links companion repositories (e.g. frontend <-> backend) for federated search.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandQueryBilingualStems } from './cpu-reranker.mjs';
import { safeReadJsonSync, sleepSync, updateJsonAtomicSync } from './safe-json.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';
import { detectRemoteUncHost, redactSecretsInText } from './security-guard.mjs';
import { isEphemeralWorkspacePath } from './ram/ram-index-helpers.mjs';

let DatabaseSyncCtor = null;
try {
  const sqliteMod = await import('node:sqlite');
  if (typeof sqliteMod?.DatabaseSync === 'function') {
    DatabaseSyncCtor = sqliteMod.DatabaseSync;
  }
} catch {}

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const CACHE_DIR = join(PLUGIN_ROOT, '.cache');
const DEFAULT_DB_PATH = join(CACHE_DIR, 'tunnel-knowledge.sqlite');
const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

let episodeIdSeq = 0;

const CCR_MAX_REGEX_LEN = 80;
const CCR_MAX_BOUNDED_QUANT = 20;
const CCR_MAX_FIXED_QUANT = 32;
const CCR_MAX_TOTAL_FIXED_REPEAT = 32;
const CCR_MAX_UNBOUNDED_QUANTS = 2;
const CCR_MAX_VARIABLE_QUANTS = 4;
const CCR_MAX_BRANCH_PRODUCT = 16;
const CCR_MAX_BRANCH_PRODUCT_WITH_QUANT = 4;
const CCR_LINE_TRUNCATED_SUFFIX = ' ... [line truncated]';

function isUnsafeFederatedPath(rawPath = '') {
  const s = asStr(rawPath).trim();
  if (!s || UNSAFE_KEYS.has(s) || /[\r\n\0]/.test(s)) return true;
  if (/^[\\/]{2}/.test(s)) return true;
  if (/^[A-Za-z]:(?![\\/])/.test(s)) return true;
  if (detectRemoteUncHost(s)) return true;
  return false;
}

function clipCcrFirstLine(fmtLine = '', safeMaxChars = 6000) {
  if (fmtLine.length <= safeMaxChars) return fmtLine;
  const keepLen = Math.max(0, safeMaxChars - CCR_LINE_TRUNCATED_SUFFIX.length);
  return `${fmtLine.slice(0, keepLen)}${CCR_LINE_TRUNCATED_SUFFIX}`;
}

function createEmptyAtomSet() {
  return { ascii: [0, 0, 0, 0], nonAsciiSpace: false, nonAsciiNonSpace: false };
}

function createAllAtomSet() {
  return { ascii: [0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff], nonAsciiSpace: true, nonAsciiNonSpace: true };
}

function setAsciiBit(set, code) {
  if (code < 0 || code > 127) return;
  set.ascii[code >>> 5] = (set.ascii[code >>> 5] | (1 << (code & 31))) >>> 0;
}

function addCodeUnitFolded(set, code) {
  if (code < 0 || code > 0xffff) {
    set.ascii = [0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff];
    set.nonAsciiSpace = true;
    set.nonAsciiNonSpace = true;
    return;
  }
  if (code < 128) {
    setAsciiBit(set, code);
    // Under non-Unicode /i mode, ASCII only case-folds within ASCII.
    if (code >= 65 && code <= 90) setAsciiBit(set, code + 32);
    else if (code >= 97 && code <= 122) setAsciiBit(set, code - 32);
  } else if (/\s/.test(String.fromCharCode(code))) {
    set.nonAsciiSpace = true;
  } else {
    // Conservative over-approximation covers non-ASCII case folding (e.g. σ/ς, µ/μ).
    set.nonAsciiNonSpace = true;
  }
}

function createShorthandAtomSet(ch) {
  const set = createEmptyAtomSet();
  if (ch === 'd' || ch === 'D') {
    for (let c = 48; c <= 57; c++) setAsciiBit(set, c);
    return ch === 'd' ? set : invertAtomSet(set, true, true);
  }
  if (ch === 'w' || ch === 'W') {
    for (let c = 48; c <= 57; c++) setAsciiBit(set, c);
    for (let c = 65; c <= 90; c++) setAsciiBit(set, c);
    for (let c = 97; c <= 122; c++) setAsciiBit(set, c);
    setAsciiBit(set, 95);
    return ch === 'w' ? set : invertAtomSet(set, true, true);
  }
  if (ch === 's' || ch === 'S') {
    for (const c of [9, 10, 11, 12, 13, 32]) setAsciiBit(set, c);
    if (ch === 's') {
      set.nonAsciiSpace = true;
      return set;
    }
    return invertAtomSet(set, false, true);
  }
  return createAllAtomSet();
}

function unionAtomSets(a, b) {
  return {
    ascii: [
      (a.ascii[0] | b.ascii[0]) >>> 0,
      (a.ascii[1] | b.ascii[1]) >>> 0,
      (a.ascii[2] | b.ascii[2]) >>> 0,
      (a.ascii[3] | b.ascii[3]) >>> 0,
    ],
    nonAsciiSpace: Boolean(a.nonAsciiSpace || b.nonAsciiSpace),
    nonAsciiNonSpace: Boolean(a.nonAsciiNonSpace || b.nonAsciiNonSpace),
  };
}

function invertAtomSet(src, nonAsciiSpace = true, nonAsciiNonSpace = true) {
  return {
    ascii: [
      (~src.ascii[0]) >>> 0,
      (~src.ascii[1]) >>> 0,
      (~src.ascii[2]) >>> 0,
      (~src.ascii[3]) >>> 0,
    ],
    nonAsciiSpace,
    nonAsciiNonSpace,
  };
}

function canAtomSetsOverlap(a, b) {
  if (a.nonAsciiSpace && b.nonAsciiSpace) return true;
  if (a.nonAsciiNonSpace && b.nonAsciiNonSpace) return true;
  return Boolean(
    ((a.ascii[0] & b.ascii[0]) !== 0)
    || ((a.ascii[1] & b.ascii[1]) !== 0)
    || ((a.ascii[2] & b.ascii[2]) !== 0)
    || ((a.ascii[3] & b.ascii[3]) !== 0)
  );
}

function atomSetKey(s) {
  return `${s.ascii[0]}:${s.ascii[1]}:${s.ascii[2]}:${s.ascii[3]}:${s.nonAsciiSpace ? 1 : 0}:${s.nonAsciiNonSpace ? 1 : 0}`;
}

function consumeCcrQuantifier(pattern, idx) {
  const ch = pattern[idx];
  if (ch === '*' || ch === '+' || ch === '?') {
    const len = pattern[idx + 1] === '?' ? 2 : 1;
    const min = ch === '+' ? 1 : 0;
    const max = ch === '?' ? 1 : Infinity;
    return {
      len,
      min,
      max,
      isUnbounded: ch === '*' || ch === '+',
      isVariable: true,
      invalid: false,
    };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
    if (m) {
      const len = m[0].length + (pattern[idx + m[0].length] === '?' ? 1 : 0);
      const min = Number(m[1]);
      const hasComma = m[0].includes(',');
      const isUnbounded = hasComma && m[2] === '';
      const max = !hasComma ? min : (isUnbounded ? Infinity : Number(m[2]));
      const isVariable = max > min;
      const invalid = !Number.isFinite(min)
        || (isUnbounded && min > CCR_MAX_BOUNDED_QUANT)
        || (!isUnbounded && (max < min || (isVariable ? max > CCR_MAX_BOUNDED_QUANT : max > CCR_MAX_FIXED_QUANT)));
      return { len, min, max, isUnbounded, isVariable, invalid };
    }
  }
  return null;
}

function parseCcrRegexEscape(pattern, escIdx, inCharClass) {
  if (escIdx >= pattern.length) return null;
  const ch = pattern[escIdx];
  if (ch === 'd' || ch === 'D' || ch === 'w' || ch === 'W' || ch === 's' || ch === 'S') {
    return { isClass: true, isAnchor: false, set: createShorthandAtomSet(ch), nextIdx: escIdx + 1 };
  }
  if (!inCharClass && (ch === 'b' || ch === 'B')) {
    return { isClass: false, isAnchor: true, set: createEmptyAtomSet(), nextIdx: escIdx + 1 };
  }
  if (inCharClass && ch === 'b') {
    const set = createEmptyAtomSet();
    addCodeUnitFolded(set, 8);
    return { isClass: false, isAnchor: false, code: 8, set, nextIdx: escIdx + 1 };
  }
  const simpleEsc = { t: 9, n: 10, v: 11, f: 12, r: 13 };
  if (Object.hasOwn(simpleEsc, ch)) {
    const code = simpleEsc[ch];
    const set = createEmptyAtomSet();
    addCodeUnitFolded(set, code);
    return { isClass: false, isAnchor: false, code, set, nextIdx: escIdx + 1 };
  }
  if (ch === '0') {
    if (/[0-7]/.test(pattern[escIdx + 1] || '')) {
      return null;
    }
    const set = createEmptyAtomSet();
    addCodeUnitFolded(set, 0);
    return { isClass: false, isAnchor: false, code: 0, set, nextIdx: escIdx + 1 };
  }
  if (ch === 'x') {
    const hex = /^[0-9a-fA-F]{2}/.exec(pattern.slice(escIdx + 1));
    if (hex) {
      const code = parseInt(hex[0], 16);
      const set = createEmptyAtomSet();
      addCodeUnitFolded(set, code);
      return { isClass: false, isAnchor: false, code, set, nextIdx: escIdx + 3 };
    }
    const set = createEmptyAtomSet();
    addCodeUnitFolded(set, 120);
    return { isClass: false, isAnchor: false, code: 120, set, nextIdx: escIdx + 1 };
  }
  if (ch === 'u') {
    const hex = /^[0-9a-fA-F]{4}/.exec(pattern.slice(escIdx + 1));
    if (hex) {
      const code = parseInt(hex[0], 16);
      const set = createEmptyAtomSet();
      addCodeUnitFolded(set, code);
      return { isClass: false, isAnchor: false, code, set, nextIdx: escIdx + 5 };
    }
    const set = createEmptyAtomSet();
    addCodeUnitFolded(set, 117);
    return { isClass: false, isAnchor: false, code: 117, set, nextIdx: escIdx + 1 };
  }
  if (ch === 'c') {
    const ctrl = /^[A-Za-z]/.exec(pattern.slice(escIdx + 1));
    if (ctrl) {
      const code = ctrl[0].charCodeAt(0) % 32;
      const set = createEmptyAtomSet();
      addCodeUnitFolded(set, code);
      return { isClass: false, isAnchor: false, code, set, nextIdx: escIdx + 2 };
    }
    return null;
  }
  const code = ch.charCodeAt(0);
  const set = createEmptyAtomSet();
  addCodeUnitFolded(set, code);
  return { isClass: false, isAnchor: false, code, set, nextIdx: escIdx + 1 };
}

function parseCcrCharClass(pattern, openIdx) {
  let i = openIdx + 1;
  if (i >= pattern.length) return null;
  let negated = false;
  if (pattern[i] === '^') {
    negated = true;
    i += 1;
  }
  let set = createEmptyAtomSet();
  let hasItem = false;
  const parseItem = (pos) => {
    if (pattern[pos] === '\\') {
      return parseCcrRegexEscape(pattern, pos + 1, true);
    }
    const code = pattern.charCodeAt(pos);
    const s = createEmptyAtomSet();
    addCodeUnitFolded(s, code);
    return { isClass: false, isAnchor: false, code, set: s, nextIdx: pos + 1 };
  };
  while (i < pattern.length && pattern[i] !== ']') {
    const startItem = parseItem(i);
    if (!startItem) return null;
    i = startItem.nextIdx;
    hasItem = true;
    if (!startItem.isClass && typeof startItem.code === 'number' && pattern[i] === '-' && i + 1 < pattern.length && pattern[i + 1] !== ']') {
      const endItem = parseItem(i + 1);
      if (!endItem) return null;
      i = endItem.nextIdx;
      if (!endItem.isClass && typeof endItem.code === 'number') {
        if (startItem.code > endItem.code) return null;
        const asciiEnd = Math.min(127, endItem.code);
        for (let c = startItem.code; c <= asciiEnd; c++) {
          addCodeUnitFolded(set, c);
        }
        if (endItem.code >= 128) {
          set.nonAsciiSpace = true;
          set.nonAsciiNonSpace = true;
        }
      } else {
        set = unionAtomSets(set, startItem.set);
        addCodeUnitFolded(set, 45);
        set = unionAtomSets(set, endItem.set);
      }
    } else {
      set = unionAtomSets(set, startItem.set);
    }
  }
  if (i >= pattern.length || pattern[i] !== ']') return null;
  if (!hasItem && !negated) return null;
  return { set: negated ? invertAtomSet(set, true, true) : set, nextIdx: i + 1 };
}

function summarizeCcrNode(node) {
  if (node.kind === 'anchor') {
    node.summary = {
      unionSet: createEmptyAtomSet(),
      nullable: true,
      hasQuant: false,
      hasAlt: false,
      hasBranchOverlap: false,
      minLen: 0,
      maxLen: 0,
      branchFactor: 1,
    };
    return node.summary;
  }
  if (node.kind === 'atom') {
    const q = node.quant;
    node.summary = {
      unionSet: node.set,
      nullable: Boolean(q && q.min === 0),
      hasQuant: Boolean(q),
      hasAlt: false,
      hasBranchOverlap: false,
      minLen: q ? q.min : 1,
      maxLen: q ? (q.isUnbounded ? Infinity : q.max) : 1,
      branchFactor: 1,
    };
    return node.summary;
  }
  let unionSet = createEmptyAtomSet();
  let anyBranchNullable = false;
  let hasInnerQuant = false;
  let hasInnerAlt = node.branches.length > 1;
  let totalBranches = 0;
  let bodyMinLen = Infinity;
  let bodyMaxLen = 0;
  const branchUnions = [];
  for (const branch of node.branches) {
    let branchNullable = true;
    let branchProd = 1;
    let branchMin = 0;
    let branchMax = 0;
    let branchUnion = createEmptyAtomSet();
    for (const child of branch) {
      const cs = child.summary || summarizeCcrNode(child);
      unionSet = unionAtomSets(unionSet, cs.unionSet);
      branchUnion = unionAtomSets(branchUnion, cs.unionSet);
      if (!cs.nullable) branchNullable = false;
      if (cs.hasQuant) hasInnerQuant = true;
      if (cs.hasAlt) hasInnerAlt = true;
      branchMin += cs.minLen;
      branchMax = (branchMax === Infinity || cs.maxLen === Infinity) ? Infinity : (branchMax + cs.maxLen);
      branchProd = Math.min(CCR_MAX_BRANCH_PRODUCT + 1, branchProd * cs.branchFactor);
    }
    branchUnions.push(branchUnion);
    if (branchMin < bodyMinLen) bodyMinLen = branchMin;
    if (branchMax > bodyMaxLen) bodyMaxLen = branchMax;
    if (branchNullable) anyBranchNullable = true;
    totalBranches = Math.min(CCR_MAX_BRANCH_PRODUCT + 1, totalBranches + branchProd);
  }
  if (!Number.isFinite(bodyMinLen)) bodyMinLen = 0;
  let hasBranchOverlap = false;
  if (branchUnions.length > 1) {
    for (let a = 0; a < branchUnions.length && !hasBranchOverlap; a++) {
      for (let b = a + 1; b < branchUnions.length; b++) {
        if (canAtomSetsOverlap(branchUnions[a], branchUnions[b])) {
          hasBranchOverlap = true;
          break;
        }
      }
    }
  }
  const q = node.quant;
  const minLen = q ? bodyMinLen * q.min : bodyMinLen;
  const maxLen = q
    ? (q.isUnbounded ? (bodyMaxLen > 0 ? Infinity : 0) : (bodyMaxLen === Infinity ? Infinity : bodyMaxLen * q.max))
    : bodyMaxLen;
  node.summary = {
    unionSet,
    nullable: Boolean(q && q.min === 0) || anyBranchNullable,
    bodyNullable: anyBranchNullable,
    hasInnerQuant,
    hasQuant: Boolean(q) || hasInnerQuant,
    hasAlt: hasInnerAlt,
    hasBranchOverlap,
    minLen,
    maxLen,
    branchFactor: Math.max(1, totalBranches),
  };
  return node.summary;
}

function analyzeCcrSequenceOverlap(nodes, incomingActive) {
  let active = incomingActive;
  for (const node of nodes) {
    if (node.kind === 'anchor') continue;
    if (node.kind === 'group' && !node.quant) {
      const isAmbiguousAlt = node.branches.length > 1
        && (node.summary.minLen !== node.summary.maxLen || node.summary.hasBranchOverlap);
      if (isAmbiguousAlt) {
        for (const prev of active) {
          if (canAtomSetsOverlap(prev.set, node.summary.unionSet)) return null;
        }
      }
      const merged = new Map();
      for (const branch of node.branches) {
        const out = analyzeCcrSequenceOverlap(branch, active);
        if (!out) return null;
        for (const item of out) {
          merged.set(atomSetKey(item.set), item);
        }
      }
      if (isAmbiguousAlt) {
        merged.set(atomSetKey(node.summary.unionSet), { set: node.summary.unionSet });
      }
      active = Array.from(merged.values());
      continue;
    }
    const nodeSet = node.summary.unionSet;
    if (node.quant && node.quant.isVariable) {
      for (const prev of active) {
        if (canAtomSetsOverlap(prev.set, nodeSet)) return null;
      }
      const nextActive = node.summary.nullable ? [...active] : [];
      nextActive.push({ set: nodeSet });
      active = nextActive;
    } else if (node.quant && !node.quant.isVariable && node.quant.max > 1) {
      // Fixed-count loops {n} bypass V8's literal SIMD path and cause O(N^2 * n) backtracking after overlapping quantifiers.
      for (const prev of active) {
        if (canAtomSetsOverlap(prev.set, nodeSet)) return null;
      }
      active = active.filter((prev) => node.summary.nullable || canAtomSetsOverlap(prev.set, nodeSet));
    } else {
      active = active.filter((prev) => node.summary.nullable || canAtomSetsOverlap(prev.set, nodeSet));
    }
  }
  return active;
}

function isSafeCcrRegex(pattern = '') {
  if (typeof pattern !== 'string' || !pattern || pattern.length > CCR_MAX_REGEX_LEN) return false;
  if (/\\(?:[1-9]|k<|[pP]\{)/.test(pattern) || /\(\?[=!<]/.test(pattern)) return false;

  const state = { unboundedCount: 0, variableQuantCount: 0, totalFixedRepeat: 0 };

  const parseSequence = (startIdx, depth) => {
    const branches = [[]];
    let cur = branches[0];
    let i = startIdx;

    while (i < pattern.length) {
      const ch = pattern[i];
      if (ch === ')') {
        if (depth === 0) return null;
        return { branches, nextIdx: i + 1 };
      }
      if (ch === '|') {
        cur = [];
        branches.push(cur);
        i += 1;
        continue;
      }

      let node = null;
      if (ch === '(') {
        if (depth >= 2) return null;
        i += 1;
        if (pattern[i] === '?') {
          if (pattern[i + 1] === ':') {
            i += 2;
          } else {
            return null;
          }
        }
        const sub = parseSequence(i, depth + 1);
        if (!sub) return null;
        i = sub.nextIdx;
        node = { kind: 'group', branches: sub.branches, quant: null };
      } else if (ch === '[') {
        const cc = parseCcrCharClass(pattern, i);
        if (!cc) return null;
        i = cc.nextIdx;
        node = { kind: 'atom', set: cc.set, quant: null };
      } else if (ch === '^' || ch === '$') {
        i += 1;
        node = { kind: 'anchor', quant: null };
      } else if (ch === '.') {
        i += 1;
        node = { kind: 'atom', set: createAllAtomSet(), quant: null };
      } else if (ch === '\\') {
        const esc = parseCcrRegexEscape(pattern, i + 1, false);
        if (!esc) return null;
        i = esc.nextIdx;
        node = esc.isAnchor
          ? { kind: 'anchor', quant: null }
          : { kind: 'atom', set: esc.set, quant: null };
      } else if (ch === '*' || ch === '+' || ch === '?') {
        return null;
      } else {
        if (ch === '{' && consumeCcrQuantifier(pattern, i)) return null;
        const set = createEmptyAtomSet();
        addCodeUnitFolded(set, pattern.charCodeAt(i));
        i += 1;
        node = { kind: 'atom', set, quant: null };
      }

      const preSummary = summarizeCcrNode(node);
      if (preSummary.branchFactor > CCR_MAX_BRANCH_PRODUCT) return null;

      const q = consumeCcrQuantifier(pattern, i);
      if (q) {
        if (q.invalid) return null;
        if (node.kind === 'anchor') return null;
        if (node.kind === 'group') {
          if (preSummary.hasInnerQuant || preSummary.hasAlt || preSummary.bodyNullable) return null;
        }
        if (q.isUnbounded) {
          state.unboundedCount += 1;
          if (state.unboundedCount > CCR_MAX_UNBOUNDED_QUANTS) return null;
        }
        if (q.isVariable) {
          state.variableQuantCount += 1;
          if (state.variableQuantCount > CCR_MAX_VARIABLE_QUANTS) return null;
        } else if (q.max > 1) {
          state.totalFixedRepeat += Math.max(1, preSummary.maxLen) * q.max;
          if (state.totalFixedRepeat > CCR_MAX_TOTAL_FIXED_REPEAT) return null;
        }
        node.quant = q;
        i += q.len;
        if (consumeCcrQuantifier(pattern, i)) return null;
        summarizeCcrNode(node);
      }

      cur.push(node);
    }

    if (depth !== 0) return null;
    return { branches, nextIdx: i };
  };

  const parsed = parseSequence(0, 0);
  if (!parsed) return false;

  const root = { kind: 'group', branches: parsed.branches, quant: null };
  const rootSummary = summarizeCcrNode(root);
  const maxBranchFactor = (state.unboundedCount > 0 || state.variableQuantCount > 0)
    ? CCR_MAX_BRANCH_PRODUCT_WITH_QUANT
    : CCR_MAX_BRANCH_PRODUCT;
  if (rootSummary.branchFactor > maxBranchFactor) return false;

  for (const branch of parsed.branches) {
    if (!analyzeCcrSequenceOverlap(branch, [])) return false;
  }
  return true;
}

function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

function asStr(val, fallback = '') {
  if (typeof val === 'string') return val;
  if (val === null || val === undefined) return fallback;
  return String(val);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function finiteNum(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function normWsKey(wsPath = '') {
  const raw = asStr(wsPath).trim();
  if (!raw || UNSAFE_KEYS.has(raw)) return '';
  try {
    const abs = resolve(raw);
    return (process.platform === 'win32' ? abs.toLowerCase() : abs).replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    return '';
  }
}

const EPHEMERAL_TRACE_WS_RE = /^(?:amr-|ag-local-rag-|antigravity-test-)/i;
const TRACE_MIN_ACTIVE_WEIGHT = 0.05;
const TRACE_MAX_WEIGHT = 12.0;
const TRACE_REF_NORM_WEIGHT = 3.0;
const TRACE_URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function canonicalizeNativePath(absPath = '') {
  if (!absPath) return '';
  const realFn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  try {
    return realFn(absPath);
  } catch {
    const tail = [];
    let cur = absPath;
    for (let depth = 0; depth < 16; depth++) {
      const parent = dirname(cur);
      if (!parent || parent === cur) break;
      tail.unshift(basename(cur));
      cur = parent;
      try {
        const realParent = realFn(cur);
        return join(realParent, ...tail);
      } catch {}
    }
    return absPath;
  }
}

function isUnsafeTraceWsInput(raw = '') {
  if (!raw || UNSAFE_KEYS.has(raw) || /[\0\r\n]/.test(raw)) return true;
  if (/^[\\/]{2}/.test(raw) || detectRemoteUncHost(raw)) return true;
  if (/^[A-Za-z]:(?![\\/])/.test(raw)) return true;
  if (TRACE_URI_SCHEME_RE.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw)) return true;
  return false;
}

function normTraceWsKey(wsPath = '') {
  const raw = asStr(wsPath).trim();
  if (isUnsafeTraceWsInput(raw)) return '';
  try {
    const canon = canonicalizeNativePath(resolve(raw));
    return (process.platform === 'win32' ? canon.toLowerCase() : canon).replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function matchesEphemeralNormPath(norm = '', tmpNorms = []) {
  if (!norm) return false;
  for (const sysTmp of tmpNorms) {
    if (sysTmp && (norm === sysTmp || norm.startsWith(`${sysTmp}/`))) return true;
  }
  if (
    norm.includes('/appdata/local/temp/') ||
    norm.endsWith('/appdata/local/temp') ||
    norm === '/tmp' ||
    norm.startsWith('/tmp/') ||
    norm.startsWith('/private/tmp/') ||
    norm.includes('/var/folders/') ||
    norm.includes('/.gemini/antigravity/brain/') ||
    norm.endsWith('/.gemini/antigravity/brain')
  ) {
    return true;
  }
  return norm.split('/').some((seg) => EPHEMERAL_TRACE_WS_RE.test(seg));
}

function isEphemeralTraceWorkspace(wsPath = '') {
  const raw = asStr(wsPath).trim();
  if (!raw) return false;
  const rawNorm = raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const rawTmp = asStr(os.tmpdir()).trim();
  const tmpNorms = [];
  if (rawTmp) {
    tmpNorms.push(rawTmp.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
    try {
      const canonTmp = canonicalizeNativePath(resolve(rawTmp)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (canonTmp && !tmpNorms.includes(canonTmp)) tmpNorms.push(canonTmp);
    } catch {}
  }
  if (matchesEphemeralNormPath(rawNorm, tmpNorms)) return true;
  if (!isUnsafeTraceWsInput(raw)) {
    try {
      const canonNorm = canonicalizeNativePath(resolve(raw)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (matchesEphemeralNormPath(canonNorm, tmpNorms)) return true;
    } catch {}
  }
  return false;
}

function normalizeTraceRelPath(rawRel = '') {
  if (typeof rawRel !== 'string') return '';
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) return '';
  if (/^[\\/]{2}/.test(trimmed) || /^[A-Za-z]:/.test(trimmed) || TRACE_URI_SCHEME_RE.test(trimmed) || isAbsolute(trimmed)) return '';
  if (detectRemoteUncHost(trimmed)) return '';
  const posix = trimmed.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!posix || posix.startsWith('/') || UNSAFE_KEYS.has(posix)) return '';
  const parts = posix.split('/');
  const cleanParts = [];
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || UNSAFE_KEYS.has(seg)) return '';
    cleanParts.push(seg);
  }
  const normalized = cleanParts.join('/');
  return normalized && !UNSAFE_KEYS.has(normalized) ? normalized : '';
}

function traceRelCmpKey(rel = '') {
  return process.platform === 'win32' ? String(rel).toLowerCase() : String(rel);
}

function isSameTraceRelPath(a = '', b = '') {
  return traceRelCmpKey(a) === traceRelCmpKey(b);
}

function computeDecayedTraceWeight(rawWeight, lastTs, nowMs, halfLifeDays) {
  const w = Number(rawWeight);
  const ts = Number(lastTs);
  const now = Number(nowMs);
  const hl = Number(halfLifeDays);
  if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(ts) || !Number.isFinite(now)) return 0;
  const effHalfLife = Number.isFinite(hl) && hl > 0 ? hl : 14;
  const ageDays = Math.max(0, (now - ts) / 86_400_000);
  const decayed = w * Math.pow(2, -ageDays / effHalfLife);
  return Number.isFinite(decayed) && decayed > 0 ? decayed : 0;
}

function isTempOrTestSqlitePath(dbPath = '', isTestContext = Boolean(process.env.NODE_TEST_CONTEXT)) {
  if (isTestContext) return true;
  const raw = asStr(dbPath).trim();
  if (!raw || raw === ':memory:') return true;
  try {
    const absDb = resolve(raw);
    const absTmp = resolve(os.tmpdir());
    const a = process.platform === 'win32' ? absDb.toLowerCase() : absDb;
    const t = process.platform === 'win32' ? absTmp.toLowerCase() : absTmp;
    const sep = process.platform === 'win32' ? '\\' : '/';
    return a === t || a.startsWith(t.endsWith(sep) ? t : `${t}${sep}`);
  } catch {
    return false;
  }
}

/**
 * Resolves safe DDR5-aware SQLite PRAGMA parameters (`cache_size`, `temp_store`, `mmap_size`).
 * Disables `mmap_size` in test/temp directories to prevent Windows `EBUSY` on `fs.rmSync`.
 * @param {string} [dbPath='']
 * @param {{ totalMemBytes?: number, isTestContext?: boolean }} [opts={}]
 */
export function resolveSqlitePragmaTuning(dbPath = '', opts = {}) {
  const safeOpts = asObj(opts);
  const totalMemBytes = Number.isFinite(Number(safeOpts.totalMemBytes)) && Number(safeOpts.totalMemBytes) > 0
    ? Number(safeOpts.totalMemBytes)
    : os.totalmem();
  const totalRamGb = totalMemBytes / (1024 ** 3);
  const isTestContext = typeof safeOpts.isTestContext === 'boolean'
    ? safeOpts.isTestContext
    : Boolean(process.env.NODE_TEST_CONTEXT);
  const isTempOrTest = isTempOrTestSqlitePath(dbPath, isTestContext);

  let cacheSizeKb = -16384; // 16 MB default on low-RAM hosts
  if (isTempOrTest) {
    cacheSizeKb = -8192; // 8 MB lightweight isolate for test DBs
  } else if (totalRamGb >= 16) {
    cacheSizeKb = -65536; // 64 MB DDR5 page cache
  } else if (totalRamGb >= 8) {
    cacheSizeKb = -32768; // 32 MB
  }

  let mmapSizeBytes = 0;
  if (!isTempOrTest) {
    if (totalRamGb >= 16) {
      mmapSizeBytes = 268435456; // 256 MB
    } else if (totalRamGb >= 8) {
      mmapSizeBytes = 67108864; // 64 MB
    }
  }

  return {
    cacheSizeKb,
    tempStore: 'MEMORY',
    mmapSizeBytes,
    isTempOrTest,
  };
}

function extractSearchStems(text = '', files = []) {
  const clean = asStr(text);
  const exp = expandQueryBilingualStems(clean);
  const stems = new Set(Array.isArray(exp?.allConcepts) ? exp.allConcepts : []);
  const rawIds = clean.match(/[A-Za-z_][A-Za-z0-9_.-]{2,}|[а-яА-ЯёЁ]{3,}/g) || [];
  for (const id of rawIds) {
    const low = id.toLowerCase();
    if (!UNSAFE_KEYS.has(low)) stems.add(low);
  }
  if (Array.isArray(files)) {
    for (const f of files) {
      const s = asStr(f).trim();
      if (!s) continue;
      stems.add(s.toLowerCase());
      const base = basename(s).toLowerCase();
      if (base) stems.add(base);
    }
  }
  return Array.from(stems).slice(0, 64);
}

function isTransientSqliteBusy(err) {
  const msg = String(err?.message || '');
  return (
    /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked|busy/i.test(msg) ||
    err?.errcode === 5 ||
    err?.errcode === 6
  );
}

export class SqliteKnowledgeHub {
  constructor(opts = {}) {
    const safeOpts = asObj(opts);
    this._isDefaultPath = !asStr(safeOpts.dbPath).trim();
    const initialDb = this._isDefaultPath
      ? join(resolveTunnelCacheDir(PLUGIN_ROOT), 'tunnel-knowledge.sqlite')
      : asStr(safeOpts.dbPath).trim();
    this.dbPath = initialDb || DEFAULT_DB_PATH;
    this.jsonFallbackPath = `${this.dbPath}.fallback.json`;
    this.maxRecipesPerWs = clampInt(safeOpts.maxRecipesPerWs, 5, 500, 60);
    this.maxAstRowsPerWs = clampInt(safeOpts.maxAstRowsPerWs, 50, 50_000, 12_000);
    this.maxBucketsPerWs = clampInt(safeOpts.maxBucketsPerWs, 2, 100, 24);
    this.maxInstinctsPerWs = clampInt(safeOpts.maxInstinctsPerWs, 10, 500, 80);
    this.maxTracesPerWs = clampInt(safeOpts.maxTracesPerWs, 10, 5000, 5000);
    this.maxTracesGlobal = clampInt(safeOpts.maxTracesGlobal, 20, 15_000, 15_000);
    this._traceWriteCount = 0;
    this._lastAstPruneTs = 0;
    this.db = null;
    this._stmtCache = new Map();
    this._stmtCacheDb = null;
    this._pragmaConfig = null;
    this._forceFallback = Boolean(safeOpts.forceFallback) || !DatabaseSyncCtor;
    this.backend = this._forceFallback ? 'json_fallback' : 'sqlite_wal';
    this._closed = false;
  }

  _clearStmtCache() {
    this._stmtCache.clear();
    this._stmtCacheDb = null;
  }

  _prepare(targetDb, sql) {
    if (!targetDb || typeof targetDb.prepare !== 'function') {
      throw new Error('SQLite database handle unavailable');
    }
    if (targetDb !== this._stmtCacheDb) {
      this._stmtCache.clear();
      this._stmtCacheDb = targetDb;
    }
    const cached = this._stmtCache.get(sql);
    if (cached) return cached;
    const stmt = targetDb.prepare(sql);
    if (this._stmtCache.size >= 128) {
      const oldestKey = this._stmtCache.keys().next().value;
      if (oldestKey !== undefined) this._stmtCache.delete(oldestKey);
    }
    this._stmtCache.set(sql, stmt);
    return stmt;
  }

  _syncDefaultPathIfNeeded() {
    if (!this._isDefaultPath) return;
    const nextDb = join(resolveTunnelCacheDir(PLUGIN_ROOT), 'tunnel-knowledge.sqlite');
    if (nextDb && nextDb !== this.dbPath) {
      this._clearStmtCache();
      if (this.db) {
        try { this.db.exec('PRAGMA optimize;'); } catch {}
        try { this.db.exec('PRAGMA mmap_size = 0;'); } catch {}
        try { this.db.close(); } catch {}
        this.db = null;
      }
      this.dbPath = nextDb;
      this.jsonFallbackPath = `${nextDb}.fallback.json`;
      if (!this._forceFallback && DatabaseSyncCtor) {
        this.backend = 'sqlite_wal';
      }
    }
  }

  _ensureDb() {
    this._syncDefaultPathIfNeeded();
    if (this._closed) this._closed = false;
    if (this.db) return this.db;
    if (!DatabaseSyncCtor || this._forceFallback || this.backend === 'json_fallback') {
      this.backend = 'json_fallback';
      return null;
    }

    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let db = null;
      try {
        const dir = dirname(this.dbPath);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        db = new DatabaseSyncCtor(this.dbPath);
        db.exec('PRAGMA busy_timeout = 750;');
        db.exec('PRAGMA journal_mode = WAL;');
        db.exec('PRAGMA synchronous = NORMAL;');
        const pragmaTuning = resolveSqlitePragmaTuning(this.dbPath);
        this._pragmaConfig = pragmaTuning;
        db.exec(`PRAGMA cache_size = ${pragmaTuning.cacheSizeKb};`);
        db.exec('PRAGMA temp_store = MEMORY;');
        if (pragmaTuning.mmapSizeBytes > 0) {
          try { db.exec(`PRAGMA mmap_size = ${pragmaTuning.mmapSizeBytes};`); } catch {}
        }
        db.exec(`
        CREATE TABLE IF NOT EXISTS repair_kv_snapshots (
          ws_key TEXT NOT NULL,
          bucket_key TEXT NOT NULL,
          items_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (ws_key, bucket_key)
        );
        CREATE INDEX IF NOT EXISTS idx_repair_ws ON repair_kv_snapshots (ws_key, updated_at DESC);

        CREATE TABLE IF NOT EXISTS ast_meta_cache (
          ws_key TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          sha1 TEXT NOT NULL,
          meta_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (ws_key, rel_path)
        );
        CREATE INDEX IF NOT EXISTS idx_ast_ws ON ast_meta_cache (ws_key);

        CREATE TABLE IF NOT EXISTS victory_recipes (
          id TEXT PRIMARY KEY,
          ws_key TEXT NOT NULL,
          norm_key TEXT NOT NULL,
          error_excerpt TEXT NOT NULL,
          touched_files_json TEXT NOT NULL,
          fix_summary TEXT NOT NULL,
          stems_json TEXT NOT NULL,
          hits INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_victory_ws ON victory_recipes (ws_key, norm_key);

        CREATE TABLE IF NOT EXISTS repo_federation (
          primary_ws_key TEXT NOT NULL,
          peer_ws_path TEXT NOT NULL,
          peer_label TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (primary_ws_key, peer_ws_path)
        );

        CREATE TABLE IF NOT EXISTS project_instincts (
          id TEXT PRIMARY KEY,
          ws_key TEXT NOT NULL,
          norm_key TEXT NOT NULL,
          pattern TEXT NOT NULL,
          category TEXT NOT NULL DEFAULT 'recipe',
          confidence REAL NOT NULL DEFAULT 0.35,
          evidence_count INTEGER NOT NULL DEFAULT 1,
          promoted_skill TEXT NOT NULL DEFAULT '',
          stems_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_instincts_ws ON project_instincts (ws_key, confidence DESC, updated_at DESC);

        CREATE TABLE IF NOT EXISTS ccr_blobs (
          hash TEXT PRIMARY KEY,
          ws_key TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'terminal',
          command_hint TEXT NOT NULL DEFAULT '',
          original_text TEXT NOT NULL,
          original_chars INTEGER NOT NULL,
          original_lines INTEGER NOT NULL,
          compressed_chars INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ccr_expires ON ccr_blobs (expires_at);
        CREATE INDEX IF NOT EXISTS idx_ccr_ws ON ccr_blobs (ws_key, created_at DESC);

        CREATE TABLE IF NOT EXISTS session_episodes (
          id TEXT PRIMARY KEY,
          ws_key TEXT NOT NULL,
          conversation_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'session',
          summary TEXT NOT NULL DEFAULT '',
          decisions_json TEXT NOT NULL DEFAULT '[]',
          touched_files_json TEXT NOT NULL DEFAULT '[]',
          stems_json TEXT NOT NULL DEFAULT '[]',
          est_tokens INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_episodes_ws ON session_episodes (ws_key, updated_at DESC);

        CREATE TABLE IF NOT EXISTS interaction_traces (
          ws_key TEXT NOT NULL,
          opened_rel TEXT NOT NULL,
          edited_rel TEXT NOT NULL,
          weight REAL NOT NULL DEFAULT 1.0,
          success_count INTEGER NOT NULL DEFAULT 1,
          last_ts INTEGER NOT NULL,
          PRIMARY KEY (ws_key, opened_rel, edited_rel)
        );
        CREATE INDEX IF NOT EXISTS idx_traces_ws_edited ON interaction_traces (ws_key, edited_rel, last_ts DESC);
        CREATE INDEX IF NOT EXISTS idx_traces_ws_opened ON interaction_traces (ws_key, opened_rel, last_ts DESC);
      `);
        // Migrate legacy repair_kv_snapshots (global bucket_key PK) -> composite PRIMARY KEY (ws_key, bucket_key)
        const repairCols = db.prepare('PRAGMA table_info(repair_kv_snapshots)').all();
        const repairPkCols = repairCols.filter((c) => Number(c.pk) > 0).map((c) => String(c.name));
        if (repairPkCols.length === 1 && repairPkCols[0] === 'bucket_key') {
          db.exec('BEGIN IMMEDIATE;');
          try {
            db.exec(`
              CREATE TABLE IF NOT EXISTS repair_kv_snapshots_v2 (
                ws_key TEXT NOT NULL,
                bucket_key TEXT NOT NULL,
                items_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (ws_key, bucket_key)
              );
              INSERT OR REPLACE INTO repair_kv_snapshots_v2 (ws_key, bucket_key, items_json, updated_at)
              SELECT ws_key, bucket_key, items_json, updated_at FROM repair_kv_snapshots;
              DROP TABLE repair_kv_snapshots;
              ALTER TABLE repair_kv_snapshots_v2 RENAME TO repair_kv_snapshots;
              CREATE INDEX IF NOT EXISTS idx_repair_ws ON repair_kv_snapshots (ws_key, updated_at DESC);
            `);
            db.exec('COMMIT;');
          } catch (migErr) {
            try { db.exec('ROLLBACK;'); } catch {}
            throw migErr;
          }
        }
        this._clearStmtCache();
        this.db = db;
        this._stmtCacheDb = db;
        this.backend = 'sqlite_wal';
        return db;
      } catch (err) {
        this._clearStmtCache();
        if (db) {
          try { db.exec('PRAGMA mmap_size = 0;'); } catch {}
          try { db.close(); } catch {}
          db = null;
        }
        this.db = null;
        if (isTransientSqliteBusy(err)) {
          if (attempt + 1 < maxAttempts) {
            sleepSync(25 * (attempt + 1));
            continue;
          }
          // Transient SQLITE_BUSY: fail soft for this call without permanently latching json_fallback
          this.backend = 'sqlite_wal';
          return null;
        }
        this.backend = 'json_fallback';
        return null;
      }
    }
    return null;
  }

  _readFallbackDoc() {
    this._syncDefaultPathIfNeeded();
    const raw = safeReadJsonSync(
      this.jsonFallbackPath,
      () => ({ repairBuckets: {}, astMeta: {}, victoryRecipes: {}, federation: {}, projectInstincts: {}, ccrBlobs: {}, sessionEpisodes: {}, interactionTraces: {} }),
      { selfHeal: true }
    );
    return {
      repairBuckets: asObj(raw?.repairBuckets),
      astMeta: asObj(raw?.astMeta),
      victoryRecipes: asObj(raw?.victoryRecipes),
      federation: asObj(raw?.federation),
      projectInstincts: asObj(raw?.projectInstincts),
      ccrBlobs: asObj(raw?.ccrBlobs),
      sessionEpisodes: asObj(raw?.sessionEpisodes),
      interactionTraces: asObj(raw?.interactionTraces),
    };
  }

  _updateFallbackDoc(mutatorFn) {
    this._syncDefaultPathIfNeeded();
    try {
      const dir = dirname(this.jsonFallbackPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      updateJsonAtomicSync(
        this.jsonFallbackPath,
        () => ({
          repairBuckets: {},
          astMeta: {},
          victoryRecipes: {},
          federation: {},
          projectInstincts: {},
          ccrBlobs: {},
          sessionEpisodes: {},
          interactionTraces: {},
        }),
        (raw) => {
          const doc = {
            repairBuckets: asObj(raw?.repairBuckets),
            astMeta: asObj(raw?.astMeta),
            victoryRecipes: asObj(raw?.victoryRecipes),
            federation: asObj(raw?.federation),
            projectInstincts: asObj(raw?.projectInstincts),
            ccrBlobs: asObj(raw?.ccrBlobs),
            sessionEpisodes: asObj(raw?.sessionEpisodes),
            interactionTraces: asObj(raw?.interactionTraces),
          };
          const next = mutatorFn(doc);
          return next && typeof next === 'object' ? next : doc;
        }
      );
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this._closed = true;
    this._clearStmtCache();
    if (this.db) {
      try {
        this.db.exec('PRAGMA optimize;');
      } catch {}
      try {
        this.db.exec('PRAGMA mmap_size = 0;');
      } catch {}
      try {
        this.db.close();
      } catch {}
      this.db = null;
    }
  }

  // --------------------------------------------------------------------------
  // 1. Persistent RepairKV & AST Meta Cache
  // --------------------------------------------------------------------------

  saveRepairKvBuckets(wsPath = '', bucketsMap = null) {
    const wsKey = normWsKey(wsPath);
    if (!wsKey || !bucketsMap) return { ok: false, savedBuckets: 0 };

    const entries = bucketsMap instanceof Map
      ? Array.from(bucketsMap.entries())
      : (typeof bucketsMap === 'object' ? Object.entries(bucketsMap) : []);

    const matched = [];
    for (const [bKey, items] of entries) {
      if (!bKey || !Array.isArray(items) || items.length === 0) continue;
      const pipeIdx = String(bKey).indexOf('|');
      const bWs = pipeIdx !== -1 ? normWsKey(String(bKey).slice(pipeIdx + 1)) : '';
      if (bWs === wsKey || !bWs) {
        matched.push({ bucketKey: String(bKey), items: items.slice(-60) });
      }
    }
    if (matched.length === 0) return { ok: true, savedBuckets: 0 };

    const now = Date.now();
    const db = this._ensureDb();
    if (db) {
      try {
        const stmt = this._prepare(db, `
          INSERT INTO repair_kv_snapshots (ws_key, bucket_key, items_json, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(ws_key, bucket_key) DO UPDATE SET
            items_json = excluded.items_json,
            updated_at = excluded.updated_at
        `);
        const pruneStmt = this._prepare(db, `
          DELETE FROM repair_kv_snapshots
          WHERE ws_key = ?
            AND bucket_key NOT IN (
              SELECT bucket_key FROM repair_kv_snapshots
              WHERE ws_key = ?
              ORDER BY updated_at DESC
              LIMIT ?
            )
        `);
        db.exec('BEGIN IMMEDIATE;');
        try {
          for (const m of matched) {
            stmt.run(wsKey, m.bucketKey, JSON.stringify(m.items), now);
          }
          pruneStmt.run(wsKey, wsKey, this.maxBucketsPerWs);
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        return { ok: true, savedBuckets: matched.length };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, savedBuckets: 0, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, savedBuckets: 0 };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, savedBuckets: 0, error: 'sqlite_busy', transient: true };
    }

    const persisted = this._updateFallbackDoc((doc) => {
      if (!doc.repairBuckets[wsKey] || typeof doc.repairBuckets[wsKey] !== 'object' || Array.isArray(doc.repairBuckets[wsKey])) {
        doc.repairBuckets[wsKey] = {};
      }
      for (const m of matched) {
        if (UNSAFE_KEYS.has(m.bucketKey)) continue;
        doc.repairBuckets[wsKey][m.bucketKey] = { items: m.items, updatedAt: now };
      }
      const entries = Object.entries(doc.repairBuckets[wsKey]);
      if (entries.length > this.maxBucketsPerWs) {
        entries.sort((a, b) => finiteNum(b[1]?.updatedAt, 0) - finiteNum(a[1]?.updatedAt, 0));
        doc.repairBuckets[wsKey] = Object.fromEntries(entries.slice(0, this.maxBucketsPerWs));
      }
      return doc;
    });
    if (!persisted) return { ok: false, savedBuckets: 0 };
    return { ok: true, savedBuckets: matched.length };
  }

  loadRepairKvBuckets(wsPath = '') {
    const wsKey = normWsKey(wsPath);
    if (!wsKey) return new Map();

    const out = new Map();
    const db = this._ensureDb();
    if (db) {
      try {
        const rows = this._prepare(db, 'SELECT bucket_key, items_json FROM repair_kv_snapshots WHERE ws_key = ? ORDER BY updated_at DESC LIMIT ?')
          .all(wsKey, this.maxBucketsPerWs);
        for (const r of rows) {
          try {
            const parsed = JSON.parse(r.items_json);
            if (Array.isArray(parsed) && parsed.length > 0) {
              out.set(String(r.bucket_key), parsed);
            }
          } catch {}
        }
        return out;
      } catch {
        return out;
      }
    }
    if (this.backend !== 'json_fallback') {
      return out;
    }

    const doc = this._readFallbackDoc();
    const wsBuckets = asObj(doc.repairBuckets[wsKey]);
    for (const [k, v] of Object.entries(wsBuckets)) {
      if (Array.isArray(v?.items)) out.set(k, v.items);
    }
    return out;
  }

  hydrateRepairIndex(repairIndex, wsPath = '') {
    if (!repairIndex || !(repairIndex.buckets instanceof Map)) return 0;
    const loaded = this.loadRepairKvBuckets(wsPath);
    let restoredBuckets = 0;
    for (const [k, items] of loaded.entries()) {
      const existing = repairIndex.buckets.get(k);
      if (!existing || existing.length === 0) {
        repairIndex.buckets.set(k, items);
        restoredBuckets += 1;
      }
    }
    return restoredBuckets;
  }

  saveAstMetaBatch(wsPath = '', entries = []) {
    const wsKey = normWsKey(wsPath);
    if (isEphemeralWorkspacePath(wsPath) || isEphemeralWorkspacePath(wsKey)) {
      return { ok: true, saved: 0, skipped: 'ephemeral' };
    }
    const list = Array.isArray(entries) ? entries : [];
    if (!wsKey || list.length === 0) return { ok: false, saved: 0 };

    const now = Date.now();
    const cleanRows = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const relPath = asStr(item.relPath).replace(/\\/g, '/').replace(/^\.\//, '').trim();
      const sha1 = asStr(item.sha1).trim();
      if (!relPath || !sha1 || UNSAFE_KEYS.has(relPath)) continue;
      const meta = {
        symbolsWithRanges: Array.isArray(item.symbolsWithRanges || item.symbols)
          ? (item.symbolsWithRanges || item.symbols).slice(0, 180)
          : [],
        imports: Array.isArray(item.imports) ? item.imports.slice(0, 80) : [],
        exportedSymbols: Array.isArray(item.exportedSymbols) ? item.exportedSymbols.slice(0, 120) : [],
        semanticMeta: asObj(item.semanticMeta),
      };
      cleanRows.push({ relPath, sha1, metaJson: JSON.stringify(meta) });
    }
    if (cleanRows.length === 0) return { ok: true, saved: 0 };

    const toSave = cleanRows.slice(0, this.maxAstRowsPerWs);

    const db = this._ensureDb();
    if (db) {
      try {
        const stmt = this._prepare(db, `
          INSERT INTO ast_meta_cache (ws_key, rel_path, sha1, meta_json, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(ws_key, rel_path) DO UPDATE SET
            sha1 = excluded.sha1,
            meta_json = excluded.meta_json,
            updated_at = excluded.updated_at
        `);
        const pruneStmt = this._prepare(db, `
          DELETE FROM ast_meta_cache
          WHERE ws_key = ? AND rel_path NOT IN (
            SELECT rel_path FROM ast_meta_cache WHERE ws_key = ? ORDER BY updated_at DESC LIMIT ?
          )
        `);
        db.exec('BEGIN IMMEDIATE;');
        try {
          for (const row of toSave) {
            stmt.run(wsKey, row.relPath, row.sha1, row.metaJson, now);
          }
          pruneStmt.run(wsKey, wsKey, this.maxAstRowsPerWs);
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        try { this.maybeAutoPruneAstMeta(); } catch {}
        return { ok: true, saved: toSave.length };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, saved: 0, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, saved: 0 };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, saved: 0, error: 'sqlite_busy', transient: true };
    }

    const persisted = this._updateFallbackDoc((doc) => {
      if (!doc.astMeta[wsKey] || typeof doc.astMeta[wsKey] !== 'object' || Array.isArray(doc.astMeta[wsKey])) {
        doc.astMeta[wsKey] = {};
      }
      for (const row of toSave) {
        doc.astMeta[wsKey][row.relPath] = { sha1: row.sha1, meta: JSON.parse(row.metaJson), updatedAt: now };
      }
      const entries = Object.entries(doc.astMeta[wsKey]);
      if (entries.length > this.maxAstRowsPerWs) {
        entries.sort((a, b) => finiteNum(b[1]?.updatedAt, 0) - finiteNum(a[1]?.updatedAt, 0));
        doc.astMeta[wsKey] = Object.fromEntries(entries.slice(0, this.maxAstRowsPerWs));
      }
      return doc;
    });
    if (!persisted) return { ok: false, saved: 0 };
    return { ok: true, saved: toSave.length };
  }

  loadAstMetaMap(wsPath = '') {
    const wsKey = normWsKey(wsPath);
    const out = new Map();
    if (!wsKey) return out;

    const db = this._ensureDb();
    if (db) {
      try {
        const rows = this._prepare(db, 'SELECT rel_path, sha1, meta_json FROM ast_meta_cache WHERE ws_key = ? ORDER BY updated_at DESC LIMIT ?')
          .all(wsKey, this.maxAstRowsPerWs);
        for (const r of rows) {
          try {
            const meta = JSON.parse(r.meta_json);
            if (meta && typeof meta === 'object') {
              out.set(String(r.rel_path), { sha1: String(r.sha1), meta });
            }
          } catch {}
        }
        try { this.maybeAutoPruneAstMeta(); } catch {}
        return out;
      } catch {
        return out;
      }
    }
    if (this.backend !== 'json_fallback') {
      return out;
    }

    const doc = this._readFallbackDoc();
    const wsMeta = asObj(doc.astMeta[wsKey]);
    for (const [rel, val] of Object.entries(wsMeta)) {
      if (val && val.sha1 && val.meta) out.set(rel, { sha1: val.sha1, meta: val.meta });
    }
    return out;
  }

  /**
   * Prunes stale, missing, ephemeral, or over-quota workspaces from `ast_meta_cache`
   * and optionally runs WAL truncate + VACUUM to reclaim SQLite disk space.
   * @param {{ maxWorkspaces?: number, maxAgeMs?: number, removeMissing?: boolean, removeEphemeral?: boolean, vacuum?: boolean, nowMs?: number }} [opts={}]
   * @returns {{ ok: boolean, prunedWorkspaces: number, deletedRows: number, vacuumed: boolean, error?: string, transient?: boolean }}
   */
  pruneStaleAstMetaWorkspaces(opts = {}) {
    const safeOpts = asObj(opts);
    const maxWorkspaces = Number.isFinite(Number(safeOpts.maxWorkspaces))
      ? Math.max(0, Math.floor(Number(safeOpts.maxWorkspaces)))
      : 40;
    const maxAgeMs = Number.isFinite(Number(safeOpts.maxAgeMs))
      ? Math.max(0, Number(safeOpts.maxAgeMs))
      : 14 * 24 * 60 * 60 * 1000;
    const removeMissing = safeOpts.removeMissing !== false;
    const removeEphemeral = safeOpts.removeEphemeral !== false;
    const vacuum = safeOpts.vacuum === true;
    const now = Number.isFinite(Number(safeOpts.nowMs)) ? Number(safeOpts.nowMs) : Date.now();

    const isUncWsKey = (k) => /^[\\/]{2}/.test(k) || Boolean(detectRemoteUncHost(k));
    const selectStaleWsKeys = (groups) => {
      const stale = [];
      let keptCount = 0;
      for (const g of groups) {
        const wsKey = asStr(g.wsKey);
        const lastTs = finiteNum(g.lastTs, 0);
        let isStale = false;
        if (removeEphemeral && isEphemeralWorkspacePath(wsKey)) {
          isStale = true;
        } else if (removeMissing && !isUncWsKey(wsKey) && !existsSync(wsKey)) {
          isStale = true;
        } else if (maxAgeMs > 0 && now - lastTs > maxAgeMs) {
          isStale = true;
        } else if (keptCount >= maxWorkspaces) {
          isStale = true;
        }
        if (isStale) {
          stale.push(wsKey);
        } else {
          keptCount += 1;
        }
      }
      return stale;
    };

    const db = this._ensureDb();
    if (db) {
      try {
        const rows = this._prepare(
          db,
          'SELECT ws_key, COUNT(*) AS cnt, MAX(updated_at) AS last_ts FROM ast_meta_cache GROUP BY ws_key ORDER BY last_ts DESC'
        ).all();
        const groups = rows.map((r) => ({
          wsKey: asStr(r.ws_key),
          cnt: finiteNum(r.cnt, 0),
          lastTs: finiteNum(r.last_ts, 0),
        }));
        const staleWsKeys = selectStaleWsKeys(groups);

        let prunedWorkspaces = 0;
        let deletedRows = 0;
        if (staleWsKeys.length > 0) {
          const delStmt = this._prepare(db, 'DELETE FROM ast_meta_cache WHERE ws_key = ?');
          const BATCH_SIZE = 50;
          for (let i = 0; i < staleWsKeys.length; i += BATCH_SIZE) {
            const batch = staleWsKeys.slice(i, i + BATCH_SIZE);
            db.exec('BEGIN IMMEDIATE;');
            try {
              for (const wsKey of batch) {
                const info = delStmt.run(wsKey);
                deletedRows += Number(info?.changes || 0);
                prunedWorkspaces += 1;
              }
              db.exec('COMMIT;');
            } catch (txErr) {
              try { db.exec('ROLLBACK;'); } catch {}
              throw txErr;
            }
          }
        }

        let vacuumed = false;
        if (vacuum) {
          let shouldVacuum = deletedRows > 0;
          if (!shouldVacuum) {
            try {
              const freeRow = db.prepare('PRAGMA freelist_count').get();
              const pageRow = db.prepare('PRAGMA page_count').get();
              const freePages = finiteNum(freeRow?.freelist_count, 0);
              const totalPages = finiteNum(pageRow?.page_count, 0);
              if (freePages >= 1000 || (totalPages > 200 && freePages > totalPages * 0.2)) {
                shouldVacuum = true;
              }
            } catch {}
          }
          if (shouldVacuum) {
            try {
              db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
              db.exec('VACUUM;');
              vacuumed = true;
            } catch {}
          }
        }
        return { ok: true, prunedWorkspaces, deletedRows, vacuumed };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true, prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
        }
        return { ok: false, error: err?.message || 'SQLite prune error', prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true, prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
    }

    let prunedWorkspaces = 0;
    let deletedRows = 0;
    const persisted = this._updateFallbackDoc((doc) => {
      const astMeta = asObj(doc.astMeta);
      const groups = [];
      for (const [wsKey, wsEntries] of Object.entries(astMeta)) {
        if (UNSAFE_KEYS.has(wsKey)) continue;
        const mapObj = asObj(wsEntries);
        const vals = Object.values(mapObj);
        let lastTs = 0;
        for (const v of vals) {
          const ts = finiteNum(v?.updatedAt, 0);
          if (ts > lastTs) lastTs = ts;
        }
        groups.push({ wsKey, cnt: vals.length, lastTs });
      }
      groups.sort((a, b) => b.lastTs - a.lastTs);
      const staleWsKeys = selectStaleWsKeys(groups);
      for (const wsKey of staleWsKeys) {
        const cnt = Object.keys(asObj(astMeta[wsKey])).length;
        delete astMeta[wsKey];
        prunedWorkspaces += 1;
        deletedRows += cnt;
      }
      doc.astMeta = astMeta;
      return doc;
    });
    if (!persisted) {
      return { ok: false, error: 'fallback_write_error', prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
    }
    return { ok: true, prunedWorkspaces, deletedRows, vacuumed: false };
  }

  /**
   * Rate-limited (at most once per 6h) non-vacuuming auto-pruner for `ast_meta_cache`.
   * Triggers `pruneStaleAstMetaWorkspaces({ vacuum: false })` only when total rows > 30,000.
   */
  maybeAutoPruneAstMeta({ minIntervalMs = 6 * 60 * 60 * 1000, rowThreshold = 30_000 } = {}) {
    const now = Date.now();
    if (this._lastAstPruneTs > 0 && now - this._lastAstPruneTs < minIntervalMs) {
      return { ok: true, skipped: 'rate_limited', prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
    }
    this._lastAstPruneTs = now;

    const db = this._ensureDb();
    if (db) {
      try {
        const row = this._prepare(db, 'SELECT COUNT(*) AS cnt FROM ast_meta_cache').get();
        const cnt = finiteNum(row?.cnt, 0);
        if (cnt <= rowThreshold) {
          return { ok: true, skipped: 'below_threshold', rowCount: cnt, prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
        }
        return this.pruneStaleAstMetaWorkspaces({ vacuum: false });
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true, prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
        }
        return { ok: false, error: err?.message || 'SQLite auto-prune error', prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true, prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
    }
    const doc = this._readFallbackDoc();
    let totalRows = 0;
    for (const v of Object.values(asObj(doc.astMeta))) {
      totalRows += Object.keys(asObj(v)).length;
    }
    if (totalRows <= rowThreshold) {
      return { ok: true, skipped: 'below_threshold', rowCount: totalRows, prunedWorkspaces: 0, deletedRows: 0, vacuumed: false };
    }
    return this.pruneStaleAstMetaWorkspaces({ vacuum: false });
  }

  // --------------------------------------------------------------------------
  // 2. Victory Recipes (Episodic Successful Fixes)
  // --------------------------------------------------------------------------

  recordVictoryRecipe(opts = {}) {
    const safeOpts = asObj(opts);
    const wsKey = normWsKey(safeOpts.workspaceRoot);
    if (!wsKey) return { ok: false, error: 'Invalid workspaceRoot' };

    const rawErr = redactSecretsInText(asStr(safeOpts.errorExcerpt)).replace(/\s+/g, ' ').trim().slice(0, 220);
    const rawFix = redactSecretsInText(asStr(safeOpts.fixSummary)).replace(/\s+/g, ' ').trim().slice(0, 260);
    if (!rawErr && !rawFix) return { ok: false, error: 'Empty recipe' };

    const touchedFiles = Array.isArray(safeOpts.touchedFiles)
      ? Array.from(new Set(safeOpts.touchedFiles.map((f) => asStr(f).replace(/\\/g, '/').trim()).filter(Boolean))).slice(0, 12)
      : [];

    const normKey = createHash('sha1')
      .update(`${rawErr.toLowerCase().slice(0, 96)}|${rawFix.toLowerCase().slice(0, 96)}`)
      .digest('hex')
      .slice(0, 16);
    const stems = extractSearchStems(`${rawErr} ${rawFix}`, touchedFiles);
    const now = Date.now();
    const id = `vr_${createHash('sha1').update(`${wsKey}|${normKey}`).digest('hex').slice(0, 16)}`;

    const db = this._ensureDb();
    if (db) {
      try {
        let outId = id;
        db.exec('BEGIN IMMEDIATE;');
        try {
          const existing = this._prepare(db, 'SELECT id, hits FROM victory_recipes WHERE ws_key = ? AND norm_key = ? LIMIT 1')
            .get(wsKey, normKey);
          if (existing) {
            outId = String(existing.id || id);
            this._prepare(db, 'UPDATE victory_recipes SET fix_summary = ?, touched_files_json = ?, stems_json = ?, hits = hits + 1, updated_at = ? WHERE id = ?')
              .run(rawFix || rawErr, JSON.stringify(touchedFiles), JSON.stringify(stems), now, outId);
          } else {
            this._prepare(db, `
              INSERT INTO victory_recipes (id, ws_key, norm_key, error_excerpt, touched_files_json, fix_summary, stems_json, hits, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
              ON CONFLICT(id) DO UPDATE SET
                fix_summary = excluded.fix_summary,
                touched_files_json = excluded.touched_files_json,
                stems_json = excluded.stems_json,
                hits = victory_recipes.hits + 1,
                updated_at = excluded.updated_at
            `).run(id, wsKey, normKey, rawErr, JSON.stringify(touchedFiles), rawFix || rawErr, JSON.stringify(stems), now);

            this._prepare(db, `
              DELETE FROM victory_recipes
              WHERE ws_key = ? AND id NOT IN (
                SELECT id FROM victory_recipes WHERE ws_key = ? ORDER BY updated_at DESC, (id = ?) DESC LIMIT ?
              )
            `).run(wsKey, wsKey, id, this.maxRecipesPerWs);
          }
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        return {
          ok: true,
          recipe: { id: outId, errorExcerpt: rawErr, touchedFiles, fixSummary: rawFix || rawErr, updatedAt: new Date(now).toISOString() },
        };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, error: 'SQLite error' };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true };
    }

    let outId = id;
    const persisted = this._updateFallbackDoc((doc) => {
      const list = Array.isArray(doc.victoryRecipes[wsKey]) ? [...doc.victoryRecipes[wsKey]] : [];
      const found = list.find((r) => r.normKey === normKey);
      if (found) {
        outId = String(found.id || id);
        found.fixSummary = rawFix || rawErr;
        found.touchedFiles = touchedFiles;
        found.stems = stems;
        found.hits = Number(found.hits || 1) + 1;
        found.updatedAt = now;
      } else {
        list.unshift({
          id,
          normKey,
          errorExcerpt: rawErr,
          touchedFiles,
          fixSummary: rawFix || rawErr,
          stems,
          hits: 1,
          updatedAt: now,
        });
      }
      list.sort((a, b) =>
        (Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0))
        || ((b?.id === outId ? 1 : 0) - (a?.id === outId ? 1 : 0))
      );
      doc.victoryRecipes[wsKey] = list.slice(0, this.maxRecipesPerWs);
      return doc;
    });
    if (!persisted) return { ok: false, error: 'fallback_write_error' };
    return {
      ok: true,
      recipe: { id: outId, errorExcerpt: rawErr, touchedFiles, fixSummary: rawFix || rawErr, updatedAt: new Date(now).toISOString() },
    };
  }

  listVictoryRecipes(workspaceRoot = '', limit = 15) {
    const wsKey = normWsKey(workspaceRoot);
    const maxN = clampInt(limit, 1, 100, 15);
    if (!wsKey) return [];

    const db = this._ensureDb();
    if (db) {
      try {
        const rows = this._prepare(db, 'SELECT id, error_excerpt, touched_files_json, fix_summary, stems_json, hits, updated_at FROM victory_recipes WHERE ws_key = ? ORDER BY updated_at DESC LIMIT ?')
          .all(wsKey, maxN);
        return rows.map((r) => ({
          id: String(r.id),
          errorExcerpt: String(r.error_excerpt || ''),
          touchedFiles: (() => { try { return JSON.parse(r.touched_files_json); } catch { return []; } })(),
          fixSummary: String(r.fix_summary || ''),
          stems: (() => { try { return JSON.parse(r.stems_json); } catch { return []; } })(),
          hits: Number(r.hits || 1),
          updatedAt: new Date(Number(r.updated_at || Date.now())).toISOString(),
        }));
      } catch {
        return [];
      }
    }
    if (this.backend !== 'json_fallback') {
      return [];
    }

    const doc = this._readFallbackDoc();
    const list = Array.isArray(doc.victoryRecipes[wsKey])
      ? [...doc.victoryRecipes[wsKey]].sort((a, b) => Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0))
      : [];
    return list.slice(0, maxN).map((r) => ({
      id: String(r.id),
      errorExcerpt: String(r.errorExcerpt || ''),
      touchedFiles: Array.isArray(r.touchedFiles) ? r.touchedFiles : [],
      fixSummary: String(r.fixSummary || ''),
      stems: Array.isArray(r.stems) ? r.stems : [],
      hits: Number(r.hits || 1),
      updatedAt: new Date(Number(r.updatedAt || Date.now())).toISOString(),
    }));
  }

  clearVictoryRecipes(workspaceRoot = '') {
    const wsKey = normWsKey(workspaceRoot);
    if (!wsKey) return { ok: false, removed: 0 };

    const db = this._ensureDb();
    if (db) {
      try {
        const info = this._prepare(db, 'DELETE FROM victory_recipes WHERE ws_key = ?').run(wsKey);
        return { ok: true, removed: Number(info?.changes || 0) };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, removed: 0, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, removed: 0 };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, removed: 0, error: 'sqlite_busy', transient: true };
    }

    let prev = 0;
    const persisted = this._updateFallbackDoc((doc) => {
      prev = Array.isArray(doc.victoryRecipes[wsKey]) ? doc.victoryRecipes[wsKey].length : 0;
      delete doc.victoryRecipes[wsKey];
      return doc;
    });
    if (!persisted) return { ok: false, removed: 0 };
    return { ok: true, removed: prev };
  }

  matchVictoryRecipes(workspaceRoot = '', queryOrError = '', opts = {}) {
    const safeOpts = asObj(opts);
    const cleanQuery = asStr(queryOrError).trim();
    if (!workspaceRoot || cleanQuery.length < 4) {
      return { ok: true, recipes: [], formattedHint: '' };
    }

    const all = this.listVictoryRecipes(workspaceRoot, 50);
    if (all.length === 0) return { ok: true, recipes: [], formattedHint: '' };

    const qStems = new Set(extractSearchStems(cleanQuery));
    if (qStems.size === 0) return { ok: true, recipes: [], formattedHint: '' };

    const scored = [];
    for (const rec of all) {
      const rStems = new Set(Array.isArray(rec.stems) ? rec.stems : extractSearchStems(`${rec.errorExcerpt} ${rec.fixSummary}`, rec.touchedFiles));
      let overlap = 0;
      for (const qs of qStems) {
        if (rStems.has(qs)) {
          overlap += qs.includes('.') ? 2.5 : 1.0;
        }
      }
      if (overlap >= 1.5) {
        const score = overlap + Math.min(0.6, Math.log1p(rec.hits || 1) * 0.25);
        scored.push({ ...rec, score: Number(score.toFixed(2)) });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const topK = clampInt(safeOpts.topK, 1, 6, 3);
    const recipes = scored.slice(0, topK);
    if (recipes.length === 0) return { ok: true, recipes: [], formattedHint: '' };

    const top = recipes[0];
    const filesStr = top.touchedFiles.length > 0 ? ` (${top.touchedFiles.slice(0, 3).join(', ')})` : '';
    const hintBody = `${top.errorExcerpt ? `${top.errorExcerpt} -> ` : ''}${top.fixSummary}${filesStr}`.replace(/\s+/g, ' ').trim();
    const formattedHint = `🏆 [Victory Recipe] ${hintBody}`.slice(0, 260);
    return { ok: true, recipes, formattedHint };
  }

  // --------------------------------------------------------------------------
  // 3. Cross-Repo Federation
  // --------------------------------------------------------------------------

  setFederatedWorkspaces(primaryWs = '', peerPaths = []) {
    if (isUnsafeFederatedPath(primaryWs)) return { ok: false, peers: [] };
    const primaryKey = normWsKey(primaryWs);
    if (!primaryKey) return { ok: false, peers: [] };

    const rawPeers = Array.isArray(peerPaths) ? peerPaths : [];
    const seen = new Set();
    const cleanPeers = [];
    for (const p of rawPeers) {
      const s = asStr(p).trim();
      if (isUnsafeFederatedPath(s)) continue;
      let absPeer = '';
      try {
        absPeer = isAbsolute(s) ? resolve(s) : (primaryWs ? resolve(primaryWs, s) : resolve(s));
      } catch {
        continue;
      }
      if (isUnsafeFederatedPath(absPeer)) continue;
      const peerKey = normWsKey(absPeer);
      if (!peerKey || peerKey === primaryKey || seen.has(peerKey)) continue;
      try {
        if (!existsSync(absPeer) || !statSync(absPeer).isDirectory()) continue;
      } catch {
        continue;
      }
      seen.add(peerKey);
      cleanPeers.push({ path: absPeer, label: basename(absPeer) || absPeer });
      if (cleanPeers.length >= 8) break;
    }

    const now = Date.now();
    const db = this._ensureDb();
    if (db) {
      try {
        db.exec('BEGIN IMMEDIATE;');
        try {
          this._prepare(db, 'DELETE FROM repo_federation WHERE primary_ws_key = ?').run(primaryKey);
          const stmt = this._prepare(db, 'INSERT INTO repo_federation (primary_ws_key, peer_ws_path, peer_label, updated_at) VALUES (?, ?, ?, ?)');
          for (const p of cleanPeers) {
            stmt.run(primaryKey, p.path, p.label, now);
          }
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        return { ok: true, peers: cleanPeers };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, peers: [], error: 'sqlite_busy', transient: true };
        }
        return { ok: false, peers: [] };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, peers: [], error: 'sqlite_busy', transient: true };
    }

    const persisted = this._updateFallbackDoc((doc) => {
      doc.federation[primaryKey] = cleanPeers;
      return doc;
    });
    if (!persisted) return { ok: false, peers: [] };
    return { ok: true, peers: cleanPeers };
  }

  getFederatedWorkspaces(primaryWs = '') {
    if (isUnsafeFederatedPath(primaryWs)) return [];
    const primaryKey = normWsKey(primaryWs);
    if (!primaryKey) return [];

    const db = this._ensureDb();
    if (db) {
      try {
        const rows = this._prepare(db, 'SELECT peer_ws_path, peer_label FROM repo_federation WHERE primary_ws_key = ? ORDER BY peer_label ASC')
          .all(primaryKey);
        return rows
          .filter((r) => r.peer_ws_path && !isUnsafeFederatedPath(String(r.peer_ws_path)) && existsSync(String(r.peer_ws_path)))
          .map((r) => ({ path: String(r.peer_ws_path), label: String(r.peer_label || basename(String(r.peer_ws_path))) }));
      } catch {
        return [];
      }
    }
    if (this.backend !== 'json_fallback') {
      return [];
    }

    const doc = this._readFallbackDoc();
    const arr = Array.isArray(doc.federation[primaryKey]) ? doc.federation[primaryKey] : [];
    return arr.filter((p) => p?.path && !isUnsafeFederatedPath(String(p.path)) && existsSync(p.path));
  }

  searchFederatedPeers(primaryWs = '', query = '', ramEngine = null, opts = {}) {
    const safeOpts = asObj(opts);
    const cleanQuery = asStr(query).trim();
    if (!primaryWs || isUnsafeFederatedPath(primaryWs) || !cleanQuery || !ramEngine || typeof ramEngine.search !== 'function') {
      return { ok: true, peerCount: 0, results: [], formatted: '' };
    }

    const registered = this.getFederatedWorkspaces(primaryWs);
    const extraRaw = Array.isArray(safeOpts.extraPeers) ? safeOpts.extraPeers : [];
    const primaryKey = normWsKey(primaryWs);
    const peersMap = new Map();
    for (const r of registered) {
      peersMap.set(normWsKey(r.path), r);
    }
    for (const ep of extraRaw) {
      const s = asStr(ep).trim();
      if (isUnsafeFederatedPath(s)) continue;
      let absPeer = '';
      try {
        absPeer = isAbsolute(s) ? resolve(s) : resolve(primaryWs, s);
      } catch {
        continue;
      }
      if (isUnsafeFederatedPath(absPeer)) continue;
      const k = normWsKey(absPeer);
      try {
        if (k && k !== primaryKey && existsSync(absPeer) && statSync(absPeer).isDirectory() && !peersMap.has(k)) {
          peersMap.set(k, { path: absPeer, label: basename(absPeer) || absPeer });
        }
      } catch {}
    }

    const peers = Array.from(peersMap.values());
    if (peers.length === 0) {
      return { ok: true, peerCount: 0, results: [], formatted: '' };
    }

    const maxResults = clampInt(safeOpts.maxResults, 1, 12, 4);
    const contextLines = clampInt(safeOpts.contextLines, 0, 8, 2);
    const allResults = [];

    for (const peer of peers) {
      try {
        const alreadyLoaded = typeof ramEngine.hasWarmWorkspace === 'function'
          ? ramEngine.hasWarmWorkspace(peer.path)
          : Boolean(
              ramEngine.workspaces?.has?.(normWsKey(peer.path)) ||
              ramEngine.workspaces?.has?.(process.platform === 'win32' ? resolve(peer.path).toLowerCase() : resolve(peer.path))
            );
        if (!alreadyLoaded && typeof ramEngine.warmWorkspace === 'function') {
          ramEngine.warmWorkspace(peer.path, { startWatcher: false });
        } else if (!alreadyLoaded && typeof ramEngine.ensureWarm === 'function') {
          ramEngine.ensureWarm(peer.path, { startWatcher: false });
        }
        const sr = ramEngine.search(peer.path, cleanQuery, { maxResults: 3, contextLines });
        if (sr?.ok && Array.isArray(sr.results)) {
          for (const hit of sr.results) {
            allResults.push({
              ...hit,
              peerRepo: peer.label,
              peerPath: peer.path,
            });
          }
        }
      } catch {}
    }

    allResults.sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
    const top = allResults.slice(0, maxResults);
    if (top.length === 0) {
      return { ok: true, peerCount: peers.length, results: [], formatted: '' };
    }

    const blocks = top.map((r) => {
      const head = `// [Federated: ${r.peerRepo}] ${r.file} [L${r.startLine}-L${r.endLine}]`;
      return `${head}\n${asStr(r.snippet).trimEnd()}`;
    });
    return {
      ok: true,
      peerCount: peers.length,
      results: top,
      formatted: blocks.join('\n\n'),
    };
  }

  // --------------------------------------------------------------------------
  // 4. Two-Stage Project Instincts (Confidence & Half-Life Decay -> Skills)
  // --------------------------------------------------------------------------

  _computeDecayedConfidence(confidence, updatedAtMs, nowMs = Date.now()) {
    const base = Math.max(0, Math.min(0.95, finiteNum(confidence, 0.35)));
    const safeNow = finiteNum(nowMs, Date.now());
    const safeUpdated = finiteNum(updatedAtMs, safeNow);
    const ageDays = Math.max(0, (safeNow - safeUpdated) / (1000 * 60 * 60 * 24));
    return Number(Math.max(0, Math.min(0.95, base * Math.pow(0.5, ageDays / 14))).toFixed(4));
  }

  _normalizeInstinctRow(row, nowMs = Date.now()) {
    const promotedSkill = asStr(row.promoted_skill ?? row.promotedSkill);
    const rawConfidence = Math.max(0, Math.min(0.95, finiteNum(row.confidence, 0.35)));
    const safeNow = finiteNum(nowMs, Date.now());
    const updatedAt = finiteNum(row.updated_at ?? row.updatedAt, safeNow);
    const effectiveConfidence = promotedSkill
      ? Number(Math.min(0.95, rawConfidence).toFixed(4))
      : this._computeDecayedConfidence(rawConfidence, updatedAt, safeNow);
    const evidenceCount = Math.max(1, Math.floor(finiteNum(row.evidence_count ?? row.evidenceCount, 1)));
    let stems = [];
    if (Array.isArray(row.stems)) {
      stems = row.stems;
    } else if (typeof row.stems_json === 'string') {
      try {
        stems = JSON.parse(row.stems_json);
      } catch {
        stems = [];
      }
    }
    return {
      id: asStr(row.id),
      wsKey: asStr(row.ws_key ?? row.wsKey),
      normKey: asStr(row.norm_key ?? row.normKey),
      pattern: asStr(row.pattern),
      category: asStr(row.category || 'recipe') === 'invariant' ? 'invariant' : 'recipe',
      confidence: Number(rawConfidence.toFixed(4)),
      effectiveConfidence,
      evidenceCount,
      promotedSkill,
      stems: Array.isArray(stems) ? stems : [],
      createdAt: finiteNum(row.created_at ?? row.createdAt, updatedAt),
      updatedAt,
      readyForPromotion: !promotedSkill && effectiveConfidence >= 0.75 && evidenceCount >= 3,
    };
  }

  recordInstinct({
    workspaceRoot = '',
    pattern = '',
    category = 'recipe',
    initialConfidence = 0.35,
    deltaConfidence = undefined,
    confidenceDelta = undefined,
    nowMs = Date.now(),
  } = {}) {
    const wsKey = normWsKey(workspaceRoot);
    const cleanPattern = redactSecretsInText(asStr(pattern)).replace(/\s+/g, ' ').trim().slice(0, 280);
    if (!wsKey || cleanPattern.length < 8) {
      return { ok: false, error: 'invalid_instinct' };
    }
    const cleanCategory = category === 'invariant' ? 'invariant' : 'recipe';
    const normKey = createHash('sha1').update(cleanPattern.toLowerCase()).digest('hex').slice(0, 16);
    const id = createHash('sha1').update(`${wsKey}|${normKey}`).digest('hex').slice(0, 20);
    const stems = extractSearchStems(cleanPattern);
    const now = finiteNum(nowMs, Date.now());
    const rawDelta = deltaConfidence !== undefined ? deltaConfidence : confidenceDelta;
    const stepDelta = Math.max(0.05, Math.min(0.5, finiteNum(rawDelta, 0.2)));
    const initConf = Number(Math.max(0.1, Math.min(0.95, finiteNum(initialConfidence, 0.35))).toFixed(4));

    const db = this._ensureDb();
    if (db) {
      try {
        let txRes = null;
        db.exec('BEGIN IMMEDIATE;');
        try {
          const existing = this._prepare(db, 'SELECT id, confidence, evidence_count, promoted_skill, created_at, updated_at FROM project_instincts WHERE ws_key = ? AND norm_key = ?')
            .get(wsKey, normKey);
          if (existing) {
            const decayedPrev = existing.promoted_skill
              ? Number(existing.confidence || 0.35)
              : this._computeDecayedConfidence(existing.confidence, existing.updated_at, now);
            const nextConf = Number(Math.min(0.95, decayedPrev + stepDelta).toFixed(4));
            const nextEvidence = Number(existing.evidence_count || 1) + 1;
            this._prepare(db, 
              'UPDATE project_instincts SET pattern = ?, category = ?, confidence = ?, evidence_count = ?, stems_json = ?, updated_at = ? WHERE id = ?'
            ).run(cleanPattern, cleanCategory, nextConf, nextEvidence, JSON.stringify(stems), now, existing.id);
            const promotedSkill = asStr(existing.promoted_skill);
            txRes = {
              ok: true,
              id: asStr(existing.id),
              wsKey,
              pattern: cleanPattern,
              category: cleanCategory,
              confidence: nextConf,
              effectiveConfidence: nextConf,
              evidenceCount: nextEvidence,
              promotedSkill,
              readyForPromotion: !promotedSkill && nextConf >= 0.75 && nextEvidence >= 3,
              updated: true,
            };
          } else {
            this._prepare(db, `
              INSERT INTO project_instincts (id, ws_key, norm_key, pattern, category, confidence, evidence_count, promoted_skill, stems_json, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, 1, '', ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                pattern = excluded.pattern,
                category = excluded.category,
                confidence = MIN(0.95, project_instincts.confidence + ?),
                evidence_count = project_instincts.evidence_count + 1,
                stems_json = excluded.stems_json,
                updated_at = excluded.updated_at
            `).run(id, wsKey, normKey, cleanPattern, cleanCategory, initConf, JSON.stringify(stems), now, now, stepDelta);

            this._prepare(db, `
              DELETE FROM project_instincts
              WHERE ws_key = ? AND promoted_skill = '' AND id NOT IN (
                SELECT id FROM project_instincts
                WHERE ws_key = ? AND promoted_skill = ''
                ORDER BY (id = ?) DESC, confidence DESC, updated_at DESC
                LIMIT ?
              )
            `).run(wsKey, wsKey, id, this.maxInstinctsPerWs);

            txRes = {
              ok: true,
              id,
              wsKey,
              pattern: cleanPattern,
              category: cleanCategory,
              confidence: initConf,
              effectiveConfidence: initConf,
              evidenceCount: 1,
              promotedSkill: '',
              readyForPromotion: false,
              updated: false,
            };
          }
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        return txRes;
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, error: err?.message || 'sqlite_instinct_error' };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true };
    }

    let outcome = null;
    const persisted = this._updateFallbackDoc((doc) => {
      const list = Array.isArray(doc.projectInstincts[wsKey]) ? [...doc.projectInstincts[wsKey]] : [];
      const idx = list.findIndex((it) => it && it.normKey === normKey);
      if (idx !== -1) {
        const prev = list[idx];
        const decayedPrev = prev.promotedSkill
          ? Number(prev.confidence || 0.35)
          : this._computeDecayedConfidence(prev.confidence, prev.updatedAt, now);
        const nextConf = Number(Math.min(0.95, decayedPrev + stepDelta).toFixed(4));
        const nextEvidence = Number(prev.evidenceCount || 1) + 1;
        list[idx] = {
          ...prev,
          pattern: cleanPattern,
          category: cleanCategory,
          confidence: nextConf,
          evidenceCount: nextEvidence,
          stems,
          updatedAt: now,
        };
        doc.projectInstincts[wsKey] = list;
        const promotedSkill = asStr(prev.promotedSkill);
        outcome = {
          ok: true,
          id: asStr(prev.id),
          wsKey,
          pattern: cleanPattern,
          category: cleanCategory,
          confidence: nextConf,
          effectiveConfidence: nextConf,
          evidenceCount: nextEvidence,
          promotedSkill,
          readyForPromotion: !promotedSkill && nextConf >= 0.75 && nextEvidence >= 3,
          updated: true,
        };
        return doc;
      }

      const item = {
        id,
        wsKey,
        normKey,
        pattern: cleanPattern,
        category: cleanCategory,
        confidence: initConf,
        evidenceCount: 1,
        promotedSkill: '',
        stems,
        createdAt: now,
        updatedAt: now,
      };
      list.push(item);
      const promotedList = list.filter((it) => Boolean(it?.promotedSkill));
      const unpromotedList = list.filter((it) => !it?.promotedSkill);
      unpromotedList.sort((a, b) =>
        (b.id === id ? 1 : 0) - (a.id === id ? 1 : 0) ||
        finiteNum(b.confidence, 0) - finiteNum(a.confidence, 0) ||
        finiteNum(b.updatedAt, 0) - finiteNum(a.updatedAt, 0)
      );
      doc.projectInstincts[wsKey] = [...promotedList, ...unpromotedList.slice(0, this.maxInstinctsPerWs)];
      outcome = {
        ok: true,
        id,
        wsKey,
        pattern: cleanPattern,
        category: cleanCategory,
        confidence: initConf,
        effectiveConfidence: initConf,
        evidenceCount: 1,
        promotedSkill: '',
        readyForPromotion: false,
        updated: false,
      };
      return doc;
    });
    if (!persisted) return { ok: false, error: 'fallback_instinct_error' };
    return outcome || { ok: false, error: 'fallback_instinct_error' };
  }

  listInstincts({
    workspaceRoot = '',
    minConfidence = 0.2,
    includePromoted = false,
    limit = 30,
    nowMs = Date.now(),
  } = {}) {
    const wsKey = normWsKey(workspaceRoot);
    const minConf = Math.max(0, Math.min(1, finiteNum(minConfidence, 0.2)));
    const maxItems = clampInt(limit, 1, 200, 30);
    const now = finiteNum(nowMs, Date.now());
    let rawRows = [];

    const db = this._ensureDb();
    if (db) {
      try {
        rawRows = wsKey
          ? this._prepare(db, 'SELECT * FROM project_instincts WHERE ws_key = ? ORDER BY updated_at DESC').all(wsKey)
          : this._prepare(db, 'SELECT * FROM project_instincts ORDER BY updated_at DESC').all();
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true, items: [] };
        }
        return { ok: false, error: asStr(err?.message, 'sqlite_error') || 'sqlite_error', items: [] };
      }
    } else if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true, items: [] };
    } else {
      const doc = this._readFallbackDoc();
      if (wsKey) {
        rawRows = Array.isArray(doc.projectInstincts[wsKey]) ? doc.projectInstincts[wsKey] : [];
      } else {
        for (const arr of Object.values(doc.projectInstincts)) {
          if (Array.isArray(arr)) rawRows.push(...arr);
        }
      }
    }

    const items = rawRows
      .map((r) => this._normalizeInstinctRow(r, now))
      .filter((it) => (includePromoted || !it.promotedSkill) && it.effectiveConfidence >= minConf)
      .sort((a, b) => b.effectiveConfidence - a.effectiveConfidence || b.evidenceCount - a.evidenceCount || b.updatedAt - a.updatedAt)
      .slice(0, maxItems);

    return { ok: true, items };
  }

  getInstinctById(id = '', workspaceRoot = '', nowMs = Date.now()) {
    const cleanId = asStr(id).trim();
    if (!cleanId) return null;
    const wsKey = normWsKey(workspaceRoot);
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

    const db = this._ensureDb();
    if (db) {
      try {
        const row = wsKey
          ? this._prepare(db, 'SELECT * FROM project_instincts WHERE id = ? AND ws_key = ?').get(cleanId, wsKey)
          : this._prepare(db, 'SELECT * FROM project_instincts WHERE id = ?').get(cleanId);
        return row ? this._normalizeInstinctRow(row, now) : null;
      } catch {
        return null;
      }
    }
    if (this.backend !== 'json_fallback') {
      return null;
    }

    const doc = this._readFallbackDoc();
    const lists = wsKey
      ? [Array.isArray(doc.projectInstincts[wsKey]) ? doc.projectInstincts[wsKey] : []]
      : Object.values(doc.projectInstincts).filter(Array.isArray);
    for (const arr of lists) {
      const hit = arr.find((it) => it && it.id === cleanId);
      if (hit) return this._normalizeInstinctRow(hit, now);
    }
    return null;
  }

  markInstinctPromoted({ id = '', skillSlug = '', workspaceRoot = '', nowMs = Date.now() } = {}) {
    const cleanId = asStr(id).trim();
    const cleanSlug = asStr(skillSlug).trim().slice(0, 64);
    if (!cleanId || !cleanSlug) return { ok: false, error: 'invalid_promote_args' };
    const wsKey = normWsKey(workspaceRoot);
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

    const db = this._ensureDb();
    if (db) {
      try {
        const info = wsKey
          ? this._prepare(db, 'UPDATE project_instincts SET promoted_skill = ?, updated_at = ? WHERE id = ? AND ws_key = ?').run(cleanSlug, now, cleanId, wsKey)
          : this._prepare(db, 'UPDATE project_instincts SET promoted_skill = ?, updated_at = ? WHERE id = ?').run(cleanSlug, now, cleanId);
        return { ok: Number(info?.changes || 0) > 0, id: cleanId, skillSlug: cleanSlug };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, id: cleanId, skillSlug: cleanSlug, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, id: cleanId, skillSlug: cleanSlug };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, id: cleanId, skillSlug: cleanSlug, error: 'sqlite_busy', transient: true };
    }

    let updated = false;
    const persisted = this._updateFallbackDoc((doc) => {
      const keys = wsKey ? [wsKey] : Object.keys(doc.projectInstincts);
      for (const k of keys) {
        const arr = Array.isArray(doc.projectInstincts[k]) ? [...doc.projectInstincts[k]] : [];
        const idx = arr.findIndex((it) => it && it.id === cleanId);
        if (idx !== -1) {
          arr[idx] = { ...arr[idx], promotedSkill: cleanSlug, updatedAt: now };
          doc.projectInstincts[k] = arr;
          updated = true;
          break;
        }
      }
      return doc;
    });
    if (!persisted) return { ok: false, id: cleanId, skillSlug: cleanSlug };
    return { ok: updated, id: cleanId, skillSlug: cleanSlug };
  }

  deleteInstinct({ id = '', workspaceRoot = '' } = {}) {
    const cleanId = asStr(id).trim();
    if (!cleanId) return { ok: false, deleted: false, error: 'invalid_instinct_id' };
    const wsKey = normWsKey(workspaceRoot);
    const db = this._ensureDb();
    if (db) {
      try {
        const info = wsKey
          ? this._prepare(db, 'DELETE FROM project_instincts WHERE id = ? AND ws_key = ?').run(cleanId, wsKey)
          : this._prepare(db, 'DELETE FROM project_instincts WHERE id = ?').run(cleanId);
        const deleted = Number(info?.changes || 0) > 0;
        return { ok: deleted, deleted, id: cleanId };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, deleted: false, id: cleanId, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, deleted: false, id: cleanId };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, deleted: false, id: cleanId, error: 'sqlite_busy', transient: true };
    }
    let deleted = false;
    const persisted = this._updateFallbackDoc((doc) => {
      const keys = wsKey ? [wsKey] : Object.keys(doc.projectInstincts);
      for (const k of keys) {
        const arr = Array.isArray(doc.projectInstincts[k]) ? doc.projectInstincts[k] : [];
        const next = arr.filter((it) => it && it.id !== cleanId);
        if (next.length !== arr.length) {
          doc.projectInstincts[k] = next;
          deleted = true;
          break;
        }
      }
      return doc;
    });
    if (!persisted) return { ok: false, deleted: false, id: cleanId };
    return { ok: deleted, deleted, id: cleanId };
  }

  decayInstincts({ workspaceRoot = '', minKeepConfidence = 0.15, nowMs = Date.now() } = {}) {
    const wsKey = normWsKey(workspaceRoot);
    const minKeep = Math.max(0.01, Math.min(0.9, finiteNum(minKeepConfidence, 0.15)));
    const now = finiteNum(nowMs, Date.now());
    let removed = 0;

    const db = this._ensureDb();
    if (db) {
      try {
        const selectStmt = wsKey
          ? this._prepare(db, "SELECT id, confidence, updated_at FROM project_instincts WHERE ws_key = ? AND promoted_skill = ''")
          : this._prepare(db, "SELECT id, confidence, updated_at FROM project_instincts WHERE promoted_skill = ''");
        const delStmt = this._prepare(db, "DELETE FROM project_instincts WHERE id = ? AND promoted_skill = ''");
        db.exec('BEGIN IMMEDIATE;');
        try {
          const rows = wsKey ? selectStmt.all(wsKey) : selectStmt.all();
          for (const r of rows) {
            if (this._computeDecayedConfidence(r.confidence, r.updated_at, now) < minKeep) {
              const info = delStmt.run(r.id);
              removed += Number(info?.changes || 0);
            }
          }
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        return { ok: true, removed };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, removed: 0, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, removed: 0 };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, removed: 0, error: 'sqlite_busy', transient: true };
    }

    const persisted = this._updateFallbackDoc((doc) => {
      const keys = wsKey ? [wsKey] : Object.keys(doc.projectInstincts);
      for (const k of keys) {
        const arr = Array.isArray(doc.projectInstincts[k]) ? doc.projectInstincts[k] : [];
        const kept = arr.filter((it) => {
          if (!it) return false;
          if (it.promotedSkill) return true;
          const eff = this._computeDecayedConfidence(it.confidence, it.updatedAt, now);
          if (eff < minKeep) {
            removed++;
            return false;
          }
          return true;
        });
        doc.projectInstincts[k] = kept;
      }
      return doc;
    });
    if (!persisted) return { ok: false, removed: 0 };
    return { ok: true, removed };
  }

  // --------------------------------------------------------------------------
  // 5. Headroom Reversible Compression Store (CCR + SmartCrumb)
  // --------------------------------------------------------------------------

  storeCcrBlob({
    text = '',
    workspaceRoot = '',
    source = 'terminal',
    commandHint = '',
    compressedChars = 0,
    ttlMs = 30 * 60 * 1000,
    maxEntries = 200,
    maxTotalBytes = 16 * 1024 * 1024,
    nowMs = Date.now(),
  } = {}) {
    const rawStr = asStr(text);
    if (!rawStr) return { ok: false, error: 'empty_blob' };
    const redacted = redactSecretsInText(rawStr).slice(0, 4 * 1024 * 1024);
    const originalChars = redacted.length;
    const originalLines = redacted.split(/\r?\n/).length;
    const compChars = clampInt(compressedChars, 0, originalChars, 0);
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const safeTtl = clampInt(ttlMs, 1000, 7 * 24 * 60 * 60 * 1000, 30 * 60 * 1000);
    const expiresAt = now + safeTtl;
    const safeMaxEntries = clampInt(maxEntries, 5, 2000, 200);
    const safeMaxBytes = clampInt(maxTotalBytes, 65536, 128 * 1024 * 1024, 16 * 1024 * 1024);
    const wsKey = normWsKey(workspaceRoot);
    const cleanSource = asStr(source, 'terminal').trim().slice(0, 40) || 'terminal';
    const cleanCmd = redactSecretsInText(asStr(commandHint)).replace(/\s+/g, ' ').trim().slice(0, 220);
    const hash = createHash('sha256').update(redacted).digest('hex').slice(0, 16);

    const db = this._ensureDb();
    if (db) {
      try {
        db.exec('BEGIN IMMEDIATE;');
        try {
          this._prepare(db, 'DELETE FROM ccr_blobs WHERE expires_at < ?').run(now);
          this._prepare(db, `
            INSERT INTO ccr_blobs (hash, ws_key, source, command_hint, original_text, original_chars, original_lines, compressed_chars, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(hash) DO UPDATE SET
              ws_key = excluded.ws_key,
              source = excluded.source,
              command_hint = excluded.command_hint,
              original_text = excluded.original_text,
              original_chars = excluded.original_chars,
              original_lines = excluded.original_lines,
              compressed_chars = excluded.compressed_chars,
              created_at = excluded.created_at,
              expires_at = excluded.expires_at
          `).run(hash, wsKey, cleanSource, cleanCmd, redacted, originalChars, originalLines, compChars, now, expiresAt);

          this._prepare(db, `
            DELETE FROM ccr_blobs WHERE hash NOT IN (
              SELECT hash FROM ccr_blobs ORDER BY created_at DESC, (hash = ?) DESC LIMIT ?
            )
          `).run(hash, safeMaxEntries);

          const rowsByAge = this._prepare(db, 'SELECT hash, original_chars FROM ccr_blobs ORDER BY created_at DESC, (hash = ?) DESC').all(hash);
          let accBytes = 0;
          const overQuotaHashes = [];
          for (const r of rowsByAge) {
            const sz = Number(r.original_chars || 0);
            if (accBytes + sz > safeMaxBytes && accBytes > 0) {
              overQuotaHashes.push(r.hash);
            } else {
              accBytes += sz;
            }
          }
          if (overQuotaHashes.length > 0) {
            const delStmt = this._prepare(db, 'DELETE FROM ccr_blobs WHERE hash = ?');
            for (const h of overQuotaHashes) delStmt.run(h);
          }
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        return { ok: true, hash, originalChars, originalLines, compressedChars: compChars, expiresAt };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, error: err?.message || 'sqlite_ccr_store_error' };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true };
    }

    const persisted = this._updateFallbackDoc((doc) => {
      const map = asObj(doc.ccrBlobs);
      for (const [k, v] of Object.entries(map)) {
        if (!v || Number(v.expiresAt || 0) < now) delete map[k];
      }
      map[hash] = {
        hash,
        wsKey,
        source: cleanSource,
        commandHint: cleanCmd,
        originalText: redacted,
        originalChars,
        originalLines,
        compressedChars: compChars,
        createdAt: now,
        expiresAt,
      };
      const sorted = Object.values(map).sort((a, b) =>
        (Number(b.createdAt || 0) - Number(a.createdAt || 0))
        || ((b.hash === hash ? 1 : 0) - (a.hash === hash ? 1 : 0))
      );
      const kept = {};
      let totalBytes = 0;
      for (const item of sorted) {
        if (Object.keys(kept).length >= safeMaxEntries) break;
        const sz = Number(item.originalChars || 0);
        if (totalBytes + sz > safeMaxBytes && totalBytes > 0) continue;
        totalBytes += sz;
        kept[item.hash] = item;
      }
      doc.ccrBlobs = kept;
      return doc;
    });
    if (!persisted) return { ok: false, error: 'fallback_ccr_store_error' };
    return { ok: true, hash, originalChars, originalLines, compressedChars: compChars, expiresAt };
  }

  retrieveCcrBlob({
    hash = '',
    query = '',
    startLine = 1,
    endLine = 0,
    maxChars = 6000,
    nowMs = Date.now(),
  } = {}) {
    const cleanHash = asStr(hash).trim().toLowerCase();
    if (!/^[a-f0-9]{12,64}$/.test(cleanHash)) {
      return { ok: false, error: 'invalid_hash_format' };
    }
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const safeMaxChars = clampInt(maxChars, 250, 32000, 6000);
    let record = null;

    const db = this._ensureDb();
    if (db) {
      try {
        const row = this._prepare(db, 'SELECT * FROM ccr_blobs WHERE hash = ?').get(cleanHash);
        if (!row) return { ok: false, error: 'not_found_or_expired' };
        if (Number(row.expires_at || 0) < now) {
          try { this._prepare(db, 'DELETE FROM ccr_blobs WHERE hash = ?').run(cleanHash); } catch {}
          return { ok: false, error: 'not_found_or_expired' };
        }
        record = {
          hash: asStr(row.hash),
          source: asStr(row.source, 'terminal'),
          commandHint: asStr(row.command_hint),
          originalText: asStr(row.original_text),
          originalChars: Number(row.original_chars || 0),
          originalLines: Number(row.original_lines || 0),
        };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, error: err?.message || 'sqlite_ccr_read_error' };
      }
    } else if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true };
    } else {
      const doc = this._readFallbackDoc();
      const entry = Object.hasOwn(doc.ccrBlobs, cleanHash) ? doc.ccrBlobs[cleanHash] : null;
      if (!entry || Number(entry.expiresAt || 0) < now) {
        if (entry) {
          this._updateFallbackDoc((latest) => {
            const latestEntry = Object.hasOwn(latest.ccrBlobs, cleanHash) ? latest.ccrBlobs[cleanHash] : null;
            if (latestEntry && Number(latestEntry.expiresAt || 0) < now) {
              delete latest.ccrBlobs[cleanHash];
            }
            return latest;
          });
        }
        return { ok: false, error: 'not_found_or_expired' };
      }
      record = {
        hash: asStr(entry.hash),
        source: asStr(entry.source, 'terminal'),
        commandHint: asStr(entry.commandHint),
        originalText: asStr(entry.originalText),
        originalChars: Number(entry.originalChars || 0),
        originalLines: Number(entry.originalLines || 0),
      };
    }

    const lines = record.originalText.split(/\r?\n/);
    const totalLines = lines.length;
    const cleanQuery = asStr(query).trim().slice(0, 120);
    let outLines = [];
    let returnedStartLine = 1;
    let returnedEndLine = 0;
    let matchCount = 0;
    let truncated = false;

    if (cleanQuery) {
      let matcher = null;
      let usingRegex = false;
      const lowerQ = cleanQuery.toLowerCase();
      const substrMatcher = (ln) => ln.toLowerCase().includes(lowerQ);
      const rxLiteralMatch = /^\/(.+)\/([ims]*)$/.exec(cleanQuery);
      const rawRegexPattern = cleanQuery.startsWith('re:') ? cleanQuery.slice(3).trim() : (rxLiteralMatch ? rxLiteralMatch[1] : '');
      const rawRegexFlags = rxLiteralMatch ? rxLiteralMatch[2].replace(/g/g, '') : 'i';
      if (isSafeCcrRegex(rawRegexPattern)) {
        try {
          const rx = new RegExp(rawRegexPattern, rawRegexFlags.includes('i') ? rawRegexFlags : `${rawRegexFlags}i`);
          matcher = (ln) => rx.test(String(ln || '').slice(0, 1000));
          usingRegex = true;
        } catch {
          matcher = null;
        }
      }
      if (!matcher) {
        matcher = substrMatcher;
      }

      const selectedIdx = new Set();
      const regexDeadline = Date.now() + 40;
      for (let i = 0; i < totalLines; i++) {
        if (usingRegex && i > 0 && Date.now() > regexDeadline) {
          truncated = true;
          break;
        }
        if (matcher(lines[i])) {
          matchCount += 1;
          const from = Math.max(0, i - 2);
          const to = Math.min(totalLines - 1, i + 2);
          for (let j = from; j <= to; j++) selectedIdx.add(j);
        }
      }
      const sortedIdx = Array.from(selectedIdx).sort((a, b) => a - b);
      if (sortedIdx.length > 0) {
        returnedStartLine = sortedIdx[0] + 1;
        let prev = -1;
        let charCount = 0;
        for (const idx of sortedIdx) {
          const gapLine = prev !== -1 && idx - prev > 1 ? `... (${idx - prev - 1} lines omitted) ...` : '';
          const fmtLine = `L${idx + 1}: ${lines[idx]}`;
          if (outLines.length === 0 && fmtLine.length > safeMaxChars) {
            const clipped = clipCcrFirstLine(fmtLine, safeMaxChars);
            outLines.push(clipped);
            charCount += clipped.length + 1;
            returnedEndLine = idx + 1;
            truncated = true;
            break;
          }
          const addLen = (gapLine ? gapLine.length + 1 : 0) + fmtLine.length + 1;
          if (charCount + addLen > safeMaxChars && outLines.length > 0) {
            truncated = true;
            break;
          }
          if (gapLine) {
            outLines.push(gapLine);
            charCount += gapLine.length + 1;
          }
          outLines.push(fmtLine);
          charCount += fmtLine.length + 1;
          returnedEndLine = idx + 1;
          prev = idx;
        }
      } else {
        returnedStartLine = 0;
        returnedEndLine = 0;
      }
    } else {
      const s = clampInt(startLine, 1, Math.max(1, totalLines), 1);
      const defaultEnd = Math.min(totalLines, s + 119);
      const requestedEnd = Number(endLine) > 0 ? clampInt(endLine, s, totalLines, defaultEnd) : defaultEnd;
      returnedStartLine = s;
      let charCount = 0;
      for (let idx = s - 1; idx < requestedEnd; idx++) {
        const fmtLine = `L${idx + 1}: ${lines[idx]}`;
        if (outLines.length === 0 && fmtLine.length > safeMaxChars) {
          const clipped = clipCcrFirstLine(fmtLine, safeMaxChars);
          outLines.push(clipped);
          charCount += clipped.length + 1;
          returnedEndLine = idx + 1;
          truncated = true;
          break;
        }
        if (charCount + fmtLine.length + 1 > safeMaxChars && outLines.length > 0) {
          truncated = true;
          break;
        }
        outLines.push(fmtLine);
        charCount += fmtLine.length + 1;
        returnedEndLine = idx + 1;
      }
      if (requestedEnd < totalLines) truncated = true;
    }

    return {
      ok: true,
      hash: record.hash,
      source: record.source,
      commandHint: record.commandHint,
      totalLines,
      totalChars: record.originalChars || record.originalText.length,
      returnedStartLine,
      returnedEndLine,
      matchCount,
      truncated,
      text: outLines.join('\n'),
    };
  }

  pruneExpiredCcrBlobs({ nowMs = Date.now(), maxEntries = 200 } = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const safeMax = clampInt(maxEntries, 5, 2000, 200);
    const db = this._ensureDb();
    if (db) {
      try {
        const expInfo = this._prepare(db, 'DELETE FROM ccr_blobs WHERE expires_at < ?').run(now);
        const capInfo = this._prepare(db, `
          DELETE FROM ccr_blobs WHERE hash NOT IN (
            SELECT hash FROM ccr_blobs ORDER BY created_at DESC LIMIT ?
          )
        `).run(safeMax);
        return { ok: true, removed: Number(expInfo?.changes || 0) + Number(capInfo?.changes || 0) };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, removed: 0, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, removed: 0 };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, removed: 0, error: 'sqlite_busy', transient: true };
    }
    let removed = 0;
    const persisted = this._updateFallbackDoc((doc) => {
      const entries = Object.values(asObj(doc.ccrBlobs));
      const alive = entries
        .filter((e) => e && Number(e.expiresAt || 0) >= now)
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      const kept = {};
      for (const item of alive.slice(0, safeMax)) kept[item.hash] = item;
      removed = Math.max(0, entries.length - Object.keys(kept).length);
      doc.ccrBlobs = kept;
      return doc;
    });
    if (!persisted) return { ok: false, removed: 0 };
    return { ok: true, removed };
  }

  // --------------------------------------------------------------------------
  // 6. 3-Layer Episodic Session Memory (claude-mem + RooFlow decision_log)
  // --------------------------------------------------------------------------

  _normalizeEpisodeRow(row) {
    if (!row) return null;
    let decisions = [];
    let touchedFiles = [];
    let stems = [];
    try {
      decisions = Array.isArray(row.decisions) ? row.decisions : JSON.parse(asStr(row.decisions_json, '[]'));
    } catch {}
    try {
      touchedFiles = Array.isArray(row.touchedFiles) ? row.touchedFiles : JSON.parse(asStr(row.touched_files_json, '[]'));
    } catch {}
    try {
      stems = Array.isArray(row.stems) ? row.stems : JSON.parse(asStr(row.stems_json, '[]'));
    } catch {}
    return {
      id: asStr(row.id),
      wsKey: asStr(row.ws_key ?? row.wsKey),
      conversationId: asStr(row.conversation_id ?? row.conversationId),
      title: asStr(row.title),
      kind: asStr(row.kind, 'session'),
      summary: asStr(row.summary),
      decisions: Array.isArray(decisions) ? decisions : [],
      touchedFiles: Array.isArray(touchedFiles) ? touchedFiles : [],
      stems: Array.isArray(stems) ? stems : [],
      estTokens: Number(row.est_tokens ?? row.estTokens ?? 0),
      createdAt: Number(row.created_at ?? row.createdAt ?? 0),
      updatedAt: Number(row.updated_at ?? row.updatedAt ?? 0),
    };
  }

  _toEpisodeIndexRow(ep, score = 0) {
    const dt = new Date(ep.updatedAt || ep.createdAt || Date.now());
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    return {
      id: ep.id,
      shortId: ep.id.slice(0, 6),
      date: `${mm}-${dd}`,
      kind: ep.kind,
      title: ep.title,
      files: ep.touchedFiles.slice(0, 4),
      estTokens: ep.estTokens,
      score: Number(score.toFixed(3)),
      updatedAt: ep.updatedAt,
    };
  }

  recordSessionEpisode({
    workspaceRoot = '',
    conversationId = '',
    title = '',
    kind = 'session',
    summary = '',
    decisions = [],
    touchedFiles = [],
    nowMs = Date.now(),
  } = {}) {
    const wsKey = normWsKey(workspaceRoot);
    if (!wsKey) return { ok: false, error: 'invalid_workspace' };
    const VALID_KINDS = new Set(['session', 'decision', 'bugfix', 'feature', 'refactor', 'discovery']);
    const cleanKind = VALID_KINDS.has(asStr(kind).trim().toLowerCase())
      ? asStr(kind).trim().toLowerCase()
      : 'session';
    const cleanConvo = asStr(conversationId).trim().slice(0, 120);
    const cleanTitle = redactSecretsInText(asStr(title)).replace(/\s+/g, ' ').trim().slice(0, 160);
    const cleanSummary = redactSecretsInText(asStr(summary)).replace(/\s+/g, ' ').trim().slice(0, 1600);
    const cleanDecisions = (Array.isArray(decisions) ? decisions : [])
      .slice(0, 10)
      .map((d) => redactSecretsInText(asStr(d)).replace(/\s+/g, ' ').trim().slice(0, 220))
      .filter(Boolean);
    const cleanFiles = (Array.isArray(touchedFiles) ? touchedFiles : [])
      .slice(0, 12)
      .map((f) => asStr(f).replace(/\\/g, '/').trim().slice(0, 180))
      .filter(Boolean);

    if (!cleanTitle && !cleanSummary && cleanDecisions.length === 0 && cleanFiles.length === 0) {
      return { ok: false, error: 'empty_episode' };
    }
    const finalTitle = cleanTitle || cleanSummary.slice(0, 96) || cleanFiles.slice(0, 2).join(', ');
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const stems = extractSearchStems(`${finalTitle} ${cleanSummary} ${cleanDecisions.join(' ')}`, cleanFiles);
    const decisionsJson = JSON.stringify(cleanDecisions);
    const filesJson = JSON.stringify(cleanFiles);
    const stemsJson = JSON.stringify(stems);
    const estTokens = Math.max(12, Math.ceil((finalTitle.length + cleanSummary.length + decisionsJson.length) / 3.8));
    const seed = cleanConvo && cleanKind === 'session'
      ? `${wsKey}|session|${cleanConvo}`
      : `${wsKey}|${cleanKind}|${cleanConvo}|${finalTitle}|${now}|${++episodeIdSeq}|${randomBytes(3).toString('hex')}`;
    const id = createHash('sha1').update(seed).digest('hex').slice(0, 16);

    const db = this._ensureDb();
    if (db) {
      try {
        let txOutcome = null;
        db.exec('BEGIN IMMEDIATE;');
        try {
          let existingId = '';
          if (cleanConvo && cleanKind === 'session') {
            const hit = this._prepare(db, "SELECT id FROM session_episodes WHERE ws_key = ? AND conversation_id = ? AND kind = 'session' LIMIT 1")
              .get(wsKey, cleanConvo);
            if (hit?.id) existingId = asStr(hit.id);
          }
          if (existingId) {
            this._prepare(db, `
              UPDATE session_episodes
              SET title = ?, summary = ?, decisions_json = ?, touched_files_json = ?, stems_json = ?, est_tokens = ?, updated_at = ?
              WHERE id = ?
            `).run(finalTitle, cleanSummary, decisionsJson, filesJson, stemsJson, estTokens, now, existingId);
            txOutcome = { ok: true, id: existingId, updated: true };
          } else {
            this._prepare(db, `
              INSERT INTO session_episodes (id, ws_key, conversation_id, title, kind, summary, decisions_json, touched_files_json, stems_json, est_tokens, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                summary = excluded.summary,
                decisions_json = excluded.decisions_json,
                touched_files_json = excluded.touched_files_json,
                stems_json = excluded.stems_json,
                est_tokens = excluded.est_tokens,
                updated_at = excluded.updated_at
            `).run(id, wsKey, cleanConvo, finalTitle, cleanKind, cleanSummary, decisionsJson, filesJson, stemsJson, estTokens, now, now);

            this._prepare(db, `
              DELETE FROM session_episodes
              WHERE ws_key = ? AND id NOT IN (
                SELECT id FROM session_episodes WHERE ws_key = ? ORDER BY updated_at DESC, (id = ?) DESC LIMIT 120
              )
            `).run(wsKey, wsKey, id);
            txOutcome = { ok: true, id, updated: false };
          }
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw err;
        }
        return txOutcome;
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, error: 'sqlite_busy', transient: true };
        }
        return { ok: false, error: err?.message || 'sqlite_episode_error' };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, error: 'sqlite_busy', transient: true };
    }

    let outcome = null;
    const persisted = this._updateFallbackDoc((doc) => {
      const list = Array.isArray(doc.sessionEpisodes[wsKey]) ? [...doc.sessionEpisodes[wsKey]] : [];
      const existingIdx = cleanConvo && cleanKind === 'session'
        ? list.findIndex((it) => it && it.conversationId === cleanConvo && it.kind === 'session')
        : -1;
      if (existingIdx !== -1) {
        const prev = list[existingIdx];
        list[existingIdx] = {
          ...prev,
          title: finalTitle,
          summary: cleanSummary,
          decisions: cleanDecisions,
          touchedFiles: cleanFiles,
          stems,
          estTokens,
          updatedAt: now,
        };
        doc.sessionEpisodes[wsKey] = list;
        outcome = { ok: true, id: asStr(prev.id), updated: true };
        return doc;
      }
      list.push({
        id,
        wsKey,
        conversationId: cleanConvo,
        title: finalTitle,
        kind: cleanKind,
        summary: cleanSummary,
        decisions: cleanDecisions,
        touchedFiles: cleanFiles,
        stems,
        estTokens,
        createdAt: now,
        updatedAt: now,
      });
      list.sort((a, b) =>
        (Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
        || ((b.id === id ? 1 : 0) - (a.id === id ? 1 : 0))
      );
      doc.sessionEpisodes[wsKey] = list.slice(0, 120);
      outcome = { ok: true, id, updated: false };
      return doc;
    });
    if (!persisted) return { ok: false, error: 'fallback_episode_error' };
    return outcome || { ok: false, error: 'fallback_episode_error' };
  }

  _loadEpisodesForWorkspace(wsKey) {
    const db = this._ensureDb();
    if (db) {
      try {
        const rows = wsKey
          ? this._prepare(db, 'SELECT * FROM session_episodes WHERE ws_key = ? ORDER BY updated_at DESC LIMIT 120').all(wsKey)
          : this._prepare(db, 'SELECT * FROM session_episodes ORDER BY updated_at DESC LIMIT 120').all();
        return { ok: true, items: rows.map((r) => this._normalizeEpisodeRow(r)).filter(Boolean) };
      } catch (err) {
        if (isTransientSqliteBusy(err)) {
          return { ok: false, items: [], error: 'sqlite_busy', transient: true };
        }
        return { ok: false, items: [], error: asStr(err?.message, 'sqlite_error') || 'sqlite_error', transient: false };
      }
    }
    if (this.backend !== 'json_fallback') {
      return { ok: false, items: [], error: 'sqlite_busy', transient: true };
    }
    const doc = this._readFallbackDoc();
    const rawList = wsKey
      ? (Array.isArray(doc.sessionEpisodes[wsKey]) ? doc.sessionEpisodes[wsKey] : [])
      : Object.values(doc.sessionEpisodes).flat().filter(Boolean);
    const items = rawList
      .map((r) => this._normalizeEpisodeRow(r))
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 120);
    return { ok: true, items };
  }

  searchSessionEpisodes({ workspaceRoot = '', query = '', kind = '', limit = 8 } = {}) {
    const wsKey = normWsKey(workspaceRoot);
    const cleanKind = asStr(kind).trim().toLowerCase();
    const maxItems = clampInt(limit, 1, 50, 8);
    const loaded = this._loadEpisodesForWorkspace(wsKey);
    if (!loaded.ok) {
      return {
        ok: false,
        error: loaded.error,
        ...(loaded.transient ? { transient: true } : {}),
        items: [],
      };
    }
    const episodes = loaded.items.filter((ep) => !cleanKind || ep.kind === cleanKind);

    const cleanQuery = asStr(query).trim();
    if (!cleanQuery) {
      return {
        ok: true,
        items: episodes.slice(0, maxItems).map((ep, idx) => this._toEpisodeIndexRow(ep, Math.max(0.1, 1 - idx * 0.05))),
      };
    }

    const qStems = extractSearchStems(cleanQuery);
    const qLower = cleanQuery.toLowerCase();
    const scored = [];
    for (const ep of episodes) {
      const epStemSet = new Set(ep.stems);
      let hits = 0;
      for (const s of qStems) {
        if (epStemSet.has(s)) hits += 1;
      }
      const hay = `${ep.title} ${ep.summary} ${ep.decisions.join(' ')} ${ep.touchedFiles.join(' ')}`.toLowerCase();
      if (hay.includes(qLower)) hits += 2;
      if (hits <= 0) continue;
      const denom = Math.max(1, qStems.length);
      const ageDays = Math.max(0, (Date.now() - ep.updatedAt) / 86_400_000);
      const recencyBoost = 1 / (1 + ageDays * 0.08);
      const score = (hits / denom) * 0.8 + recencyBoost * 0.2;
      scored.push({ ep, score });
    }
    scored.sort((a, b) => b.score - a.score || b.ep.updatedAt - a.ep.updatedAt);
    return {
      ok: true,
      items: scored.slice(0, maxItems).map(({ ep, score }) => this._toEpisodeIndexRow(ep, score)),
    };
  }

  getSessionEpisodeTimeline({ workspaceRoot = '', anchorId = '', before = 2, after = 2 } = {}) {
    const wsKey = normWsKey(workspaceRoot);
    const cleanAnchor = asStr(anchorId).trim();
    if (!cleanAnchor) return { ok: false, error: 'missing_anchor_id', items: [] };
    const loaded = this._loadEpisodesForWorkspace(wsKey);
    if (!loaded.ok) {
      return {
        ok: false,
        error: loaded.error,
        ...(loaded.transient ? { transient: true } : {}),
        anchorId: cleanAnchor,
        items: [],
      };
    }
    const episodes = loaded.items
      .slice()
      .sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt);
    const idx = episodes.findIndex((ep) => ep.id === cleanAnchor || ep.id.startsWith(cleanAnchor));
    if (idx === -1) return { ok: false, error: 'anchor_not_found', anchorId: cleanAnchor, items: [] };
    const from = Math.max(0, idx - clampInt(before, 0, 10, 2));
    const to = Math.min(episodes.length - 1, idx + clampInt(after, 0, 10, 2));
    const items = episodes.slice(from, to + 1).map((ep) => ({
      ...this._toEpisodeIndexRow(ep, ep.id === episodes[idx].id ? 1 : 0.5),
      isAnchor: ep.id === episodes[idx].id,
      summaryPreview: ep.summary.slice(0, 180),
      decisionsCount: ep.decisions.length,
    }));
    return { ok: true, anchorId: episodes[idx].id, items };
  }

  getSessionEpisodesByIds({ workspaceRoot = '', ids = [] } = {}) {
    const wsKey = normWsKey(workspaceRoot);
    const targetIds = (Array.isArray(ids) ? ids : [ids])
      .map((x) => asStr(x).trim())
      .filter(Boolean)
      .slice(0, 20);
    if (targetIds.length === 0) return { ok: true, items: [] };
    const loaded = this._loadEpisodesForWorkspace(wsKey);
    if (!loaded.ok) {
      return {
        ok: false,
        error: loaded.error,
        ...(loaded.transient ? { transient: true } : {}),
        items: [],
      };
    }
    const episodes = loaded.items;
    const items = [];
    for (const target of targetIds) {
      const hit = episodes.find((ep) => ep.id === target || ep.id.startsWith(target));
      if (hit && !items.some((x) => x.id === hit.id)) {
        items.push({
          id: hit.id,
          conversationId: hit.conversationId,
          kind: hit.kind,
          title: hit.title,
          summary: hit.summary,
          decisions: hit.decisions,
          touchedFiles: hit.touchedFiles,
          estTokens: hit.estTokens,
          createdAt: hit.createdAt,
          updatedAt: hit.updatedAt,
        });
      }
    }
    return { ok: true, items };
  }

  formatSessionMemoryIndexForStart(workspaceRoot = '', { limit = 5, maxChars = 480 } = {}) {
    const res = this.searchSessionEpisodes({ workspaceRoot, limit });
    const items = Array.isArray(res?.items) ? res.items : [];
    if (items.length === 0) return '';
    const cap = clampInt(maxChars, 140, 1200, 480);
    const lines = ['### Episodic Memory Index (recall: ram_memory_recall)'];
    for (const it of items) {
      const topFiles = it.files.slice(0, 2).map((f) => basename(f)).join(', ');
      const filePart = topFiles ? ` (${topFiles})` : '';
      const shortTitle = it.title.length > 56 ? `${it.title.slice(0, 53)}...` : it.title;
      const line = `- [#${it.shortId} ${it.date} | ${it.kind}] ${shortTitle}${filePart} (~${it.estTokens}t)`;
      if (lines.join('\n').length + line.length + 1 > cap) break;
      lines.push(line);
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  // --------------------------------------------------------------------------
  // 7. Interaction Trace Feedback Graph (0 VRAM, exponential time decay)
  // --------------------------------------------------------------------------

  recordInteractionTrace({
    workspaceRoot = '',
    openedFiles = [],
    editedFile = '',
    weightDelta = 1.0,
    nowMs = Date.now(),
    halfLifeDays = 14,
    allowEphemeral = false,
  } = {}) {
    try {
      this._syncDefaultPathIfNeeded();
      const wsKey = normTraceWsKey(workspaceRoot);
      if (!wsKey) return { ok: false, error: 'invalid_workspace', recorded: 0 };

      if (isEphemeralTraceWorkspace(workspaceRoot) && allowEphemeral !== true) {
        return { ok: false, skipped: true, reason: 'ephemeral_workspace', recorded: 0 };
      }

      const editedRel = normalizeTraceRelPath(editedFile);
      if (!editedRel) return { ok: false, error: 'invalid_edited_file', recorded: 0 };

      const nowRaw = finiteNum(nowMs, Date.now());
      const now = nowRaw > 0 ? Math.floor(nowRaw) : Date.now();
      const hlRaw = finiteNum(halfLifeDays, 14);
      const halfLife = hlRaw > 0 ? Math.min(365, Math.max(0.25, hlRaw)) : 14;
      const defaultDelta = Math.max(0.05, Math.min(4.0, finiteNum(weightDelta, 1.0)));

      const deduped = new Map();
      const rawList = Array.isArray(openedFiles) ? openedFiles.slice(0, 48) : [];
      for (const item of rawList) {
        let rel = '';
        let delta = defaultDelta;
        if (typeof item === 'string') {
          rel = normalizeTraceRelPath(item);
        } else if (item && typeof item === 'object') {
          rel = normalizeTraceRelPath(item.relPath ?? item.file ?? item.path ?? '');
          delta = Math.max(0.05, Math.min(4.0, finiteNum(item.weightDelta, defaultDelta)));
        }
        if (!rel || isSameTraceRelPath(rel, editedRel)) continue;
        const dedupKey = traceRelCmpKey(rel);
        const prev = deduped.get(dedupKey);
        if (!prev || delta > prev.delta) {
          deduped.set(dedupKey, { rel, delta });
        }
      }
      const validEntries = Array.from(deduped.values());
      if (validEntries.length === 0) return { ok: true, recorded: 0, wsKey };

      this._traceWriteCount += 1;
      const maxDeadMs = Math.ceil(halfLife * Math.log2(TRACE_MAX_WEIGHT / TRACE_MIN_ACTIVE_WEIGHT) * 86_400_000) + 1000;
      const isWin = process.platform === 'win32';

      const db = this._ensureDb();
      if (db) {
        try {
          const selectStmt = isWin
            ? this._prepare(
                db,
                'SELECT rowid, weight, success_count, last_ts FROM interaction_traces WHERE ws_key = ? AND LOWER(opened_rel) = LOWER(?) AND LOWER(edited_rel) = LOWER(?) ORDER BY rowid ASC LIMIT 1'
              )
            : this._prepare(
                db,
                'SELECT rowid, weight, success_count, last_ts FROM interaction_traces WHERE ws_key = ? AND opened_rel = ? AND edited_rel = ?'
              );
          const updateRowStmt = this._prepare(
            db,
            'UPDATE interaction_traces SET weight = ?, success_count = ?, last_ts = ? WHERE rowid = ?'
          );
          const insertStmt = this._prepare(
            db,
            `INSERT INTO interaction_traces (ws_key, opened_rel, edited_rel, weight, success_count, last_ts)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(ws_key, opened_rel, edited_rel) DO UPDATE SET
               weight = excluded.weight,
               success_count = excluded.success_count,
               last_ts = excluded.last_ts`
          );
          const delRowStmt = this._prepare(db, 'DELETE FROM interaction_traces WHERE rowid = ?');

          db.exec('BEGIN IMMEDIATE;');
          try {
            for (const { rel: openedRel, delta } of validEntries) {
              const existing = selectStmt.get(wsKey, openedRel, editedRel);
              if (existing) {
                const oldWeight = Math.max(0, finiteNum(existing.weight, 0));
                const oldLastTs = finiteNum(existing.last_ts, now);
                const decayedOld = computeDecayedTraceWeight(oldWeight, oldLastTs, now, halfLife);
                const nextWeight = Math.min(TRACE_MAX_WEIGHT, decayedOld + delta);
                const nextCount = Math.max(1, clampInt(existing.success_count, 0, 1_000_000, 1) + 1);
                updateRowStmt.run(Number(nextWeight.toFixed(6)), nextCount, now, existing.rowid);
              } else {
                const nextWeight = Math.min(TRACE_MAX_WEIGHT, delta);
                insertStmt.run(wsKey, openedRel, editedRel, Number(nextWeight.toFixed(6)), 1, now);
              }
            }

            if (now > maxDeadMs) {
              this._prepare(db, 'DELETE FROM interaction_traces WHERE ws_key = ? AND last_ts < ?').run(wsKey, now - maxDeadMs);
            }

            const wsCnt = Number(this._prepare(db, 'SELECT COUNT(*) AS cnt FROM interaction_traces WHERE ws_key = ?').get(wsKey)?.cnt || 0);
            if (wsCnt > this.maxTracesPerWs || this._traceWriteCount % 10 === 0) {
              const wsRows = this._prepare(db, 'SELECT rowid, weight, last_ts FROM interaction_traces WHERE ws_key = ?').all(wsKey);
              const alive = [];
              for (const row of wsRows) {
                const eff = computeDecayedTraceWeight(row.weight, row.last_ts, now, halfLife);
                if (eff < TRACE_MIN_ACTIVE_WEIGHT) {
                  delRowStmt.run(row.rowid);
                } else {
                  alive.push({ rowid: row.rowid, eff, lastTs: Number(row.last_ts) || 0 });
                }
              }
              if (alive.length > this.maxTracesPerWs) {
                alive.sort((a, b) => a.eff - b.eff || a.lastTs - b.lastTs || a.rowid - b.rowid);
                const overflow = alive.length - this.maxTracesPerWs;
                for (let i = 0; i < overflow; i++) {
                  delRowStmt.run(alive[i].rowid);
                }
              }
            }

            const globalCnt = Number(this._prepare(db, 'SELECT COUNT(*) AS cnt FROM interaction_traces').get()?.cnt || 0);
            if (globalCnt > this.maxTracesGlobal) {
              const allRows = this._prepare(db, 'SELECT rowid, weight, last_ts FROM interaction_traces').all();
              const aliveAll = [];
              for (const row of allRows) {
                const eff = computeDecayedTraceWeight(row.weight, row.last_ts, now, halfLife);
                if (eff < TRACE_MIN_ACTIVE_WEIGHT) {
                  delRowStmt.run(row.rowid);
                } else {
                  aliveAll.push({ rowid: row.rowid, eff, lastTs: Number(row.last_ts) || 0 });
                }
              }
              if (aliveAll.length > this.maxTracesGlobal) {
                aliveAll.sort((a, b) => a.eff - b.eff || a.lastTs - b.lastTs || a.rowid - b.rowid);
                const overflow = aliveAll.length - this.maxTracesGlobal;
                for (let i = 0; i < overflow; i++) {
                  delRowStmt.run(aliveAll[i].rowid);
                }
              }
            }

            db.exec('COMMIT;');
          } catch (txErr) {
            try { db.exec('ROLLBACK;'); } catch {}
            throw txErr;
          }
          return { ok: true, recorded: validEntries.length, wsKey };
        } catch (err) {
          if (isTransientSqliteBusy(err)) {
            return { ok: false, error: 'sqlite_busy', transient: true, recorded: 0 };
          }
          return { ok: false, error: err?.message || 'sqlite_trace_error', recorded: 0 };
        }
      }

      if (this.backend !== 'json_fallback') {
        return { ok: false, error: 'sqlite_busy', transient: true, recorded: 0 };
      }

      const persisted = this._updateFallbackDoc((doc) => {
        const tracesByWs = asObj(doc.interactionTraces);
        const list = Array.isArray(tracesByWs[wsKey]) ? [...tracesByWs[wsKey]] : [];
        for (const { rel: openedRel, delta } of validEntries) {
          const idx = list.findIndex((it) => it && isSameTraceRelPath(it.openedRel, openedRel) && isSameTraceRelPath(it.editedRel, editedRel));
          if (idx !== -1) {
            const prev = list[idx];
            const decayedOld = computeDecayedTraceWeight(prev.weight, prev.lastTs, now, halfLife);
            list[idx] = {
              openedRel: prev.openedRel || openedRel,
              editedRel: prev.editedRel || editedRel,
              weight: Number(Math.min(TRACE_MAX_WEIGHT, decayedOld + delta).toFixed(6)),
              successCount: Math.max(1, clampInt(prev.successCount, 0, 1_000_000, 1) + 1),
              lastTs: now,
            };
          } else {
            list.push({
              openedRel,
              editedRel,
              weight: Number(Math.min(TRACE_MAX_WEIGHT, delta).toFixed(6)),
              successCount: 1,
              lastTs: now,
            });
          }
        }
        const aliveWs = list
          .map((it) => ({ it, eff: computeDecayedTraceWeight(it?.weight, it?.lastTs, now, halfLife) }))
          .filter((x) => x.eff >= TRACE_MIN_ACTIVE_WEIGHT);
        aliveWs.sort((a, b) => b.eff - a.eff || (Number(b.it.lastTs) || 0) - (Number(a.it.lastTs) || 0));
        tracesByWs[wsKey] = aliveWs.slice(0, this.maxTracesPerWs).map((x) => x.it);

        let totalCount = 0;
        for (const arr of Object.values(tracesByWs)) {
          if (Array.isArray(arr)) totalCount += arr.length;
        }
        if (totalCount > this.maxTracesGlobal) {
          const flat = [];
          for (const [k, arr] of Object.entries(tracesByWs)) {
            if (!Array.isArray(arr)) continue;
            for (const it of arr) {
              const eff = computeDecayedTraceWeight(it?.weight, it?.lastTs, now, halfLife);
              if (eff >= TRACE_MIN_ACTIVE_WEIGHT) flat.push({ k, it, eff, lastTs: Number(it?.lastTs) || 0 });
            }
          }
          flat.sort((a, b) => b.eff - a.eff || b.lastTs - a.lastTs);
          const trimmed = flat.slice(0, this.maxTracesGlobal);
          const rebuilt = {};
          for (const row of trimmed) {
            if (!rebuilt[row.k]) rebuilt[row.k] = [];
            rebuilt[row.k].push(row.it);
          }
          doc.interactionTraces = rebuilt;
        } else {
          doc.interactionTraces = tracesByWs;
        }
        return doc;
      });
      if (!persisted) return { ok: false, error: 'fallback_trace_error', recorded: 0 };
      return { ok: true, recorded: validEntries.length, wsKey };
    } catch (err) {
      return { ok: false, error: err?.message || 'trace_record_error', recorded: 0 };
    }
  }

  queryInteractionTraceBoosts({
    workspaceRoot = '',
    anchorFiles = [],
    nowMs = Date.now(),
    halfLifeDays = 14,
    maxResults = 24,
    excludeAnchors = true,
  } = {}) {
    const out = new Map();
    try {
      this._syncDefaultPathIfNeeded();
      const wsKey = normTraceWsKey(workspaceRoot);
      if (!wsKey) return out;

      const nowRaw = finiteNum(nowMs, Date.now());
      const now = nowRaw > 0 ? Math.floor(nowRaw) : Date.now();
      const hlRaw = finiteNum(halfLifeDays, 14);
      const halfLife = hlRaw > 0 ? Math.min(365, Math.max(0.25, hlRaw)) : 14;
      const limit = clampInt(maxResults, 1, 200, 24);
      const shouldExcludeAnchors = excludeAnchors !== false;
      const isWin = process.platform === 'win32';

      const anchorList = [];
      const anchorSeen = new Set();
      for (const rawAnchor of Array.isArray(anchorFiles) ? anchorFiles : []) {
        const norm = normalizeTraceRelPath(rawAnchor);
        if (!norm) continue;
        const cmpKey = traceRelCmpKey(norm);
        if (!anchorSeen.has(cmpKey)) {
          anchorSeen.add(cmpKey);
          anchorList.push(norm);
          if (anchorList.length >= 24) break;
        }
      }

      // Track scores by canonical key (case-insensitive on win32) while retaining display relPath
      const scoreByKey = new Map();
      const displayRelByKey = new Map();
      const addAnchoredScore = (rel, score) => {
        if (!rel || !Number.isFinite(score) || score <= 0) return;
        const k = traceRelCmpKey(rel);
        if (!displayRelByKey.has(k)) displayRelByKey.set(k, rel);
        scoreByKey.set(k, (scoreByKey.get(k) || 0) + score);
      };
      const addEmptyAnchorScore = (rel, score) => {
        // Use Math.max per edited file on empty anchors so many old decayed edges cannot sum to saturate 0.35
        if (!rel || !Number.isFinite(score) || score <= 0) return;
        const k = traceRelCmpKey(rel);
        if (!displayRelByKey.has(k)) displayRelByKey.set(k, rel);
        const prev = scoreByKey.get(k) || 0;
        if (score > prev) scoreByKey.set(k, score);
      };

      const db = this._ensureDb();
      if (db) {
        if (anchorList.length === 0) {
          const rows = this._prepare(
            db,
            'SELECT edited_rel, weight, last_ts FROM interaction_traces WHERE ws_key = ? ORDER BY last_ts DESC LIMIT 250'
          ).all(wsKey);
          for (const row of rows) {
            const rel = normalizeTraceRelPath(row?.edited_rel);
            if (!rel) continue;
            const decayed = computeDecayedTraceWeight(row.weight, row.last_ts, now, halfLife);
            if (decayed >= TRACE_MIN_ACTIVE_WEIGHT) addEmptyAnchorScore(rel, decayed);
          }
        } else {
          const placeholders = anchorList.map(() => '?').join(', ');
          const queryAnchors = isWin ? anchorList.map((a) => a.toLowerCase()) : anchorList;
          const fwdSql = isWin
            ? `SELECT opened_rel, edited_rel, weight, last_ts FROM interaction_traces
               WHERE ws_key = ? AND LOWER(opened_rel) IN (${placeholders})
               ORDER BY last_ts DESC LIMIT 250`
            : `SELECT opened_rel, edited_rel, weight, last_ts FROM interaction_traces
               WHERE ws_key = ? AND opened_rel IN (${placeholders})
               ORDER BY last_ts DESC LIMIT 250`;
          const fwdRows = db.prepare(fwdSql).all(wsKey, ...queryAnchors);
          for (const row of fwdRows) {
            const openedRel = normalizeTraceRelPath(row?.opened_rel);
            const editedRel = normalizeTraceRelPath(row?.edited_rel);
            if (!openedRel || !editedRel || isSameTraceRelPath(openedRel, editedRel)) continue;
            if (shouldExcludeAnchors && anchorSeen.has(traceRelCmpKey(editedRel))) continue;
            const decayed = computeDecayedTraceWeight(row.weight, row.last_ts, now, halfLife);
            if (decayed >= TRACE_MIN_ACTIVE_WEIGHT) addAnchoredScore(editedRel, decayed);
          }

          const revSql = isWin
            ? `SELECT opened_rel, edited_rel, weight, last_ts FROM interaction_traces
               WHERE ws_key = ? AND LOWER(edited_rel) IN (${placeholders})
               ORDER BY last_ts DESC LIMIT 250`
            : `SELECT opened_rel, edited_rel, weight, last_ts FROM interaction_traces
               WHERE ws_key = ? AND edited_rel IN (${placeholders})
               ORDER BY last_ts DESC LIMIT 250`;
          const revRows = db.prepare(revSql).all(wsKey, ...queryAnchors);
          for (const row of revRows) {
            const openedRel = normalizeTraceRelPath(row?.opened_rel);
            const editedRel = normalizeTraceRelPath(row?.edited_rel);
            if (!openedRel || !editedRel || isSameTraceRelPath(openedRel, editedRel)) continue;
            if (shouldExcludeAnchors && anchorSeen.has(traceRelCmpKey(openedRel))) continue;
            const decayed = computeDecayedTraceWeight(row.weight, row.last_ts, now, halfLife);
            if (decayed >= TRACE_MIN_ACTIVE_WEIGHT) addAnchoredScore(openedRel, decayed * 0.75);
          }
        }
      } else if (this.backend === 'json_fallback') {
        const doc = this._readFallbackDoc();
        const rows = Array.isArray(doc.interactionTraces?.[wsKey]) ? doc.interactionTraces[wsKey] : [];
        if (anchorList.length === 0) {
          for (const row of rows) {
            const rel = normalizeTraceRelPath(row?.editedRel);
            if (!rel) continue;
            const decayed = computeDecayedTraceWeight(row.weight, row.lastTs, now, halfLife);
            if (decayed >= TRACE_MIN_ACTIVE_WEIGHT) addEmptyAnchorScore(rel, decayed);
          }
        } else {
          for (const row of rows) {
            const openedRel = normalizeTraceRelPath(row?.openedRel);
            const editedRel = normalizeTraceRelPath(row?.editedRel);
            if (!openedRel || !editedRel || isSameTraceRelPath(openedRel, editedRel)) continue;
            const decayed = computeDecayedTraceWeight(row.weight, row.lastTs, now, halfLife);
            if (decayed < TRACE_MIN_ACTIVE_WEIGHT) continue;
            const openedKey = traceRelCmpKey(openedRel);
            const editedKey = traceRelCmpKey(editedRel);
            if (anchorSeen.has(openedKey) && (!shouldExcludeAnchors || !anchorSeen.has(editedKey))) {
              addAnchoredScore(editedRel, decayed);
            }
            if (anchorSeen.has(editedKey) && (!shouldExcludeAnchors || !anchorSeen.has(openedKey))) {
              addAnchoredScore(openedRel, decayed * 0.75);
            }
          }
        }
      } else {
        return out;
      }

      if (scoreByKey.size === 0) return out;
      let maxRaw = 0;
      for (const sc of scoreByKey.values()) {
        if (sc > maxRaw) maxRaw = sc;
      }
      const denom = Math.max(maxRaw, TRACE_REF_NORM_WEIGHT);
      const cap = anchorList.length === 0 ? 0.35 : 1.0;

      const sorted = Array.from(scoreByKey.entries())
        .map(([cmpKey, raw]) => {
          const rel = displayRelByKey.get(cmpKey) || cmpKey;
          const norm = Math.min(1, raw / denom);
          const score = Math.min(cap, Number((norm * cap).toFixed(6)));
          return [rel, score];
        })
        .filter(([, score]) => score > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit);

      for (const [rel, score] of sorted) {
        out.set(rel, score);
      }
      return out;
    } catch {
      return out;
    }
  }

  getStats(wsPath = '') {
    const wsKey = normWsKey(wsPath);
    const db = this._ensureDb();
    if (db) {
      try {
        const repairRow = wsKey
          ? this._prepare(db, 'SELECT COUNT(*) AS cnt FROM repair_kv_snapshots WHERE ws_key = ?').get(wsKey)
          : this._prepare(db, 'SELECT COUNT(*) AS cnt FROM repair_kv_snapshots').get();
        const astRow = wsKey
          ? this._prepare(db, 'SELECT COUNT(*) AS cnt FROM ast_meta_cache WHERE ws_key = ?').get(wsKey)
          : this._prepare(db, 'SELECT COUNT(*) AS cnt FROM ast_meta_cache').get();
        const recRow = wsKey
          ? this._prepare(db, 'SELECT COUNT(*) AS cnt FROM victory_recipes WHERE ws_key = ?').get(wsKey)
          : this._prepare(db, 'SELECT COUNT(*) AS cnt FROM victory_recipes').get();
        const fedRow = wsKey
          ? this._prepare(db, 'SELECT COUNT(*) AS cnt FROM repo_federation WHERE primary_ws_key = ?').get(wsKey)
          : this._prepare(db, 'SELECT COUNT(*) AS cnt FROM repo_federation').get();
        const instRow = wsKey
          ? this._prepare(db, 'SELECT COUNT(*) AS cnt FROM project_instincts WHERE ws_key = ?').get(wsKey)
          : this._prepare(db, 'SELECT COUNT(*) AS cnt FROM project_instincts').get();
        const ccrRow = wsKey
          ? this._prepare(db, 'SELECT COUNT(*) AS cnt FROM ccr_blobs WHERE ws_key = ?').get(wsKey)
          : this._prepare(db, 'SELECT COUNT(*) AS cnt FROM ccr_blobs').get();
        const epRow = wsKey
          ? this._prepare(db, 'SELECT COUNT(*) AS cnt FROM session_episodes WHERE ws_key = ?').get(wsKey)
          : this._prepare(db, 'SELECT COUNT(*) AS cnt FROM session_episodes').get();
        return {
          ok: true,
          backend: this.backend,
          dbPath: this.dbPath,
          repairBucketsCount: Number(repairRow?.cnt || 0),
          astCachedFilesCount: Number(astRow?.cnt || 0),
          recipesCount: Number(recRow?.cnt || 0),
          federatedCount: Number(fedRow?.cnt || 0),
          instinctsCount: Number(instRow?.cnt || 0),
          ccrBlobsCount: Number(ccrRow?.cnt || 0),
          sessionEpisodesCount: Number(epRow?.cnt || 0),
        };
      } catch (err) {
        const busy = isTransientSqliteBusy(err);
        return {
          ok: false,
          backend: this.backend,
          dbPath: this.dbPath,
          error: err?.message || (busy ? 'sqlite_busy' : 'SQLite getStats error'),
          ...(busy ? { transient: true } : {}),
          repairBucketsCount: 0,
          astCachedFilesCount: 0,
          recipesCount: 0,
          federatedCount: 0,
          instinctsCount: 0,
          ccrBlobsCount: 0,
          sessionEpisodesCount: 0,
        };
      }
    }
    if (this.backend !== 'json_fallback') {
      return {
        ok: false,
        backend: 'sqlite_wal',
        dbPath: this.dbPath,
        error: 'sqlite_busy',
        transient: true,
        repairBucketsCount: 0,
        astCachedFilesCount: 0,
        recipesCount: 0,
        federatedCount: 0,
        instinctsCount: 0,
        ccrBlobsCount: 0,
        sessionEpisodesCount: 0,
      };
    }

    const doc = this._readFallbackDoc();
    const sumNestedObjectKeys = (mapObj) =>
      Object.values(asObj(mapObj)).reduce((acc, v) => acc + Object.keys(asObj(v)).length, 0);
    const sumArrayBuckets = (mapObj) =>
      Object.values(asObj(mapObj)).reduce((acc, v) => acc + (Array.isArray(v) ? v.length : 0), 0);
    return {
      ok: true,
      backend: this.backend,
      dbPath: this.dbPath,
      repairBucketsCount: wsKey ? Object.keys(asObj(doc.repairBuckets[wsKey])).length : sumNestedObjectKeys(doc.repairBuckets),
      astCachedFilesCount: wsKey ? Object.keys(asObj(doc.astMeta[wsKey])).length : sumNestedObjectKeys(doc.astMeta),
      recipesCount: wsKey ? (Array.isArray(doc.victoryRecipes[wsKey]) ? doc.victoryRecipes[wsKey].length : 0) : sumArrayBuckets(doc.victoryRecipes),
      federatedCount: wsKey ? (Array.isArray(doc.federation[wsKey]) ? doc.federation[wsKey].length : 0) : sumArrayBuckets(doc.federation),
      instinctsCount: wsKey ? (Array.isArray(doc.projectInstincts[wsKey]) ? doc.projectInstincts[wsKey].length : 0) : sumArrayBuckets(doc.projectInstincts),
      ccrBlobsCount: wsKey
        ? Object.values(asObj(doc.ccrBlobs)).filter((b) => b && b.wsKey === wsKey).length
        : Object.keys(asObj(doc.ccrBlobs)).length,
      sessionEpisodesCount: wsKey ? (Array.isArray(doc.sessionEpisodes[wsKey]) ? doc.sessionEpisodes[wsKey].length : 0) : sumArrayBuckets(doc.sessionEpisodes),
    };
  }
}

export const knowledgeHub = new SqliteKnowledgeHub();
if (typeof process !== 'undefined' && typeof process.once === 'function') {
  process.once('exit', () => {
    try {
      knowledgeHub.close();
    } catch {}
  });
}
