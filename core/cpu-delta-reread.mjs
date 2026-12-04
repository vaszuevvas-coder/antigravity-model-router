/**
 * @file cpu-delta-reread.mjs
 * @description Mechanic #5: Myers Delta-on-Reread + compressed read snapshot cache (.cache/read-snapshots/).
 * Computes bounded Myers line diffs over [startLine..endLine] when an already-read file is edited
 * and re-read within the active context window, avoiding full-file re-reads.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import { extractFileSymbolsWithRanges } from './repo-mapper.mjs';
import { safeReadJsonSync, sleepSync, updateJsonAtomicSync, withFileLockSync } from './safe-json.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const getSnapshotDir = () => join(resolveTunnelCacheDir(PLUGIN_ROOT), 'read-snapshots');
const getSnapshotIndexFile = () => join(getSnapshotDir(), 'index.json');

const MIN_SNAPSHOT_LINES = 60;
const MAX_SNAPSHOT_BYTES = 384 * 1024; // 384 KB
const SNAPSHOT_LRU_CAP = 40;
const SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_MYERS_D = 800;
const AST_DELTA_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.py', '.go', '.rs',
]);

function ensureSnapshotDir() {
  const dir = getSnapshotDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function defaultSnapshotIndex() {
  return { version: 1, entries: [] };
}

function applyPlatformPathCase(p = '') {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function normalizePathSafe(filePath = '') {
  if (!filePath || typeof filePath !== 'string') return '';
  let resolved = filePath;
  try {
    resolved = resolve(filePath);
  } catch {
    resolved = filePath;
  }
  return applyPlatformPathCase(resolved);
}

function sanitizeSha1(sha1 = '') {
  const clean = String(sha1 || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
  return clean.length >= 8 ? clean : '';
}

function snapshotBlobPath(sha1) {
  return join(getSnapshotDir(), `${sha1}.zlib`);
}

function removeOrphanBlobs(activeEntries = []) {
  try {
    const dir = getSnapshotDir();
    if (!existsSync(dir)) return;
    const keepFiles = new Set(['index.json', 'index.json.lock']);
    for (const e of activeEntries) {
      if (e?.sha1) keepFiles.add(`${e.sha1}.zlib`);
    }
    const files = readdirSync(dir);
    for (const f of files) {
      if (!keepFiles.has(f) && (f.endsWith('.zlib') || f.endsWith('.tmp'))) {
        try {
          const full = join(dir, f);
          // Only apply the 5s grace window to in-flight .tmp files; unreferenced .zlib blobs
          // are deleted immediately because callers already hold the index file lock.
          if (f.endsWith('.tmp')) {
            const st = statSync(full);
            if (Date.now() - st.mtimeMs < 5000) continue;
          }
          rmSync(full, { force: true });
        } catch {}
      }
    }
  } catch {}
}

/**
 * Saves a zlib-compressed text snapshot for a file (>=60 lines and <=384KB).
 * Supports either an options object or `(sha1, text, meta)` positional form.
 * @param {object|string} params
 * @returns {boolean}
 */
export function saveReadSnapshot(params = {}, positionalText = undefined, positionalMeta = {}) {
  const opts = typeof params === 'string'
    ? { sha1: params, text: positionalText, ...(positionalMeta || {}) }
    : (params && typeof params === 'object' ? params : {});

  const sha1 = sanitizeSha1(opts.sha1);
  const text = typeof opts.text === 'string' ? opts.text : '';
  if (!sha1 || !text) return false;

  const rawBytes = Buffer.byteLength(text, 'utf8');
  if (rawBytes > MAX_SNAPSHOT_BYTES) return false;

  const lines = text.split('\n').length;
  if (lines < MIN_SNAPSHOT_LINES) return false;

  const normPath = opts.normPath ? applyPlatformPathCase(String(opts.normPath)) : normalizePathSafe(opts.filePath || '');
  const convoKey = String(opts.convoKey || opts.conversationId || 'default');

  try {
    ensureSnapshotDir();
    const compressed = deflateSync(Buffer.from(text, 'utf8'));
    const indexFile = getSnapshotIndexFile();

    withFileLockSync(indexFile, () => {
      const blobPath = snapshotBlobPath(sha1);
      let hasValidBlob = false;
      try {
        hasValidBlob = existsSync(blobPath) && statSync(blobPath).size > 0;
      } catch {
        hasValidBlob = false;
      }
      if (!hasValidBlob) {
        const tmpPath = `${blobPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
        const doRename = typeof opts.renameFn === 'function' ? opts.renameFn : renameSync;
        try {
          writeFileSync(tmpPath, compressed);
          try {
            let lastRenameErr = null;
            for (let attempt = 0; attempt < 4; attempt++) {
              try {
                doRename(tmpPath, blobPath);
                lastRenameErr = null;
                break;
              } catch (err) {
                lastRenameErr = err;
                const code = err?.code;
                if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
                  sleepSync(20 * (attempt + 1));
                  continue;
                }
                throw err;
              }
            }
            if (lastRenameErr) throw lastRenameErr;
          } catch (renameErr) {
            if (!(existsSync(blobPath) && statSync(blobPath).size > 0)) {
              throw renameErr;
            }
          }
        } finally {
          if (existsSync(tmpPath)) {
            try { rmSync(tmpPath, { force: true }); } catch {}
          }
        }
      }

      let activeEntries = [];
      updateJsonAtomicSync(indexFile, defaultSnapshotIndex, (state) => {
        const now = Date.now();
        let entries = (Array.isArray(state?.entries) ? state.entries : []).filter(
          (e) => e && e.sha1 && (now - (e.ts || 0) <= SNAPSHOT_TTL_MS)
        );

        const idx = entries.findIndex(
          (e) => e.sha1 === sha1 && e.normPath === normPath && e.convoKey === convoKey
        );
        const record = {
          sha1,
          normPath,
          convoKey,
          lines,
          rawBytes,
          compressedBytes: compressed.length,
          ts: now,
        };
        if (idx >= 0) {
          entries[idx] = record;
        } else {
          entries.push(record);
        }

        // Enforce LRU cap (keep most recently used)
        entries.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        if (entries.length > SNAPSHOT_LRU_CAP) {
          entries = entries.slice(-SNAPSHOT_LRU_CAP);
        }
        activeEntries = entries;
        return { version: 1, entries };
      });

      removeOrphanBlobs(activeEntries);
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads a previously saved zlib-compressed read snapshot by SHA-1.
 * @param {string|{ sha1?: string, normPath?: string, filePath?: string }} sha1OrOpts
 * @returns {string|null}
 */
export function loadReadSnapshot(sha1OrOpts = '') {
  const opts = typeof sha1OrOpts === 'string'
    ? { sha1: sha1OrOpts }
    : (sha1OrOpts && typeof sha1OrOpts === 'object' ? sha1OrOpts : {});

  const sha1 = sanitizeSha1(opts.sha1);
  if (!sha1) return null;
  const reqNormPath = opts.normPath
    ? applyPlatformPathCase(String(opts.normPath))
    : normalizePathSafe(opts.filePath || '');
  const reqConvoKey = String(opts.convoKey || opts.conversationId || '');

  const blobFile = snapshotBlobPath(sha1);
  if (!existsSync(blobFile)) return null;

  const now = Date.now();
  const indexFile = getSnapshotIndexFile();
  const index = safeReadJsonSync(indexFile, defaultSnapshotIndex, { selfHeal: false });
  const entries = Array.isArray(index?.entries) ? index.entries : [];
  const matchesEntry = (e) => (
    e &&
    e.sha1 === sha1 &&
    (!reqNormPath || e.normPath === reqNormPath) &&
    (!reqConvoKey || e.convoKey === reqConvoKey)
  );
  const isFresh = (e, refNow) => (refNow - (e?.ts || 0)) <= SNAPSHOT_TTL_MS;
  const matching = entries.find((e) => matchesEntry(e) && isFresh(e, now));
  if (!matching) {
    return null;
  }

  let rawBuf;
  try {
    rawBuf = readFileSync(blobFile);
  } catch {
    return null;
  }

  let raw;
  try {
    raw = inflateSync(rawBuf).toString('utf8');
  } catch {
    // Self-heal corrupt .zlib blob under lock so subsequent saveReadSnapshot calls can recreate it
    try {
      withFileLockSync(indexFile, () => {
        if (existsSync(blobFile)) {
          try {
            inflateSync(readFileSync(blobFile));
          } catch {
            rmSync(blobFile, { force: true });
          }
        }
      });
    } catch {}
    return null;
  }

  // Touch LRU timestamp only for non-expired matching entries
  try {
    updateJsonAtomicSync(indexFile, defaultSnapshotIndex, (state) => {
      const touchNow = Date.now();
      const list = Array.isArray(state?.entries) ? state.entries : [];
      for (const e of list) {
        if (matchesEntry(e) && isFresh(e, touchNow)) {
          e.ts = touchNow;
        }
      }
      return { version: 1, entries: list };
    });
  } catch {}
  return raw;
}

/**
 * Clears read snapshots globally, for a specific file, or for a conversation.
 * @param {{ filePath?: string, normPath?: string, conversationId?: string, convoKey?: string, sha1?: string }} [filter={}]
 */
export function clearReadSnapshots(filter = {}) {
  const snapshotDir = getSnapshotDir();
  if (!existsSync(snapshotDir)) return;
  const indexFile = getSnapshotIndexFile();
  const targetNorm = filter?.normPath
    ? applyPlatformPathCase(String(filter.normPath))
    : normalizePathSafe(filter?.filePath || '');
  const rawConvo = filter?.convoKey || filter?.conversationId || '';
  const targetSha1 = filter?.sha1 ? sanitizeSha1(filter.sha1) : '';
  const hasExplicitFilter = Boolean(
    filter &&
    typeof filter === 'object' &&
    ('filePath' in filter || 'normPath' in filter || 'conversationId' in filter || 'convoKey' in filter || 'sha1' in filter)
  );
  const hasNormField = Boolean(
    filter && typeof filter === 'object' && (filter.normPath !== undefined || filter.filePath !== undefined)
  );
  const hasConvoField = Boolean(
    filter && typeof filter === 'object' && (filter.convoKey !== undefined || filter.conversationId !== undefined)
  );
  const hasSha1Field = Boolean(
    filter && typeof filter === 'object' && filter.sha1 !== undefined
  );

  // Reject invalid explicitly provided filter dimensions instead of silently widening deletion
  if ((hasNormField && !targetNorm) || (hasConvoField && !rawConvo) || (hasSha1Field && !targetSha1)) {
    return;
  }

  if (!targetNorm && !rawConvo && !targetSha1) {
    if (hasExplicitFilter) return;
    try {
      withFileLockSync(indexFile, () => {
        if (!existsSync(snapshotDir)) return;
        const files = readdirSync(snapshotDir);
        for (const f of files) {
          if (f.endsWith('.zlib') || f === 'index.json') {
            try {
              rmSync(join(snapshotDir, f), { force: true });
            } catch {}
          }
        }
      });
    } catch {}
    return;
  }

  const baseConvo = rawConvo ? String(rawConvo).replace(/__[0-9a-f]{8}$/i, '') || 'default' : '';
  let activeEntries = [];
  try {
    withFileLockSync(indexFile, () => {
      updateJsonAtomicSync(indexFile, defaultSnapshotIndex, (state) => {
        const now = Date.now();
        const entries = (Array.isArray(state?.entries) ? state.entries : []).filter((e) => {
          if (!e || !e.sha1) return false;
          if (now - (e.ts || 0) > SNAPSHOT_TTL_MS) return false;
          const matchesSha1 = !targetSha1 || e.sha1 === targetSha1;
          const matchesNorm = !targetNorm || e.normPath === targetNorm;
          let matchesConvo = true;
          if (rawConvo) {
            const k = String(e.convoKey || '');
            matchesConvo = (k === rawConvo || k === baseConvo || k.startsWith(`${baseConvo}__`));
          }
          // Evict only when all supplied filter dimensions match (conjunctive AND)
          if (matchesSha1 && matchesNorm && matchesConvo) return false;
          return true;
        });
        activeEntries = entries;
        return { version: 1, entries };
      });
      removeOrphanBlobs(activeEntries);
    });
  } catch {}
}

/**
 * Runs bounded Myers O(ND) diff on trimmed middle line slices A[0..N-1] and B[0..M-1].
 * Returns edit ops in slice coordinates (offset by prefix), or null if edit distance exceeds maxD.
 */
function runBoundedMyersMiddle(A, B, prefix, maxD) {
  const N = A.length;
  const M = B.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) {
    return B.map((line, j) => ({ type: 'add', oldIdx: prefix, newIdx: prefix + j, line }));
  }
  if (M === 0) {
    return A.map((line, i) => ({ type: 'del', oldIdx: prefix + i, newIdx: prefix, line }));
  }

  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    trace.push(new Int32Array(v));
    for (let k = -d; k <= d; k += 2) {
      const idx = offset + k;
      let x;
      if (k === -d || (k !== d && v[idx - 1] < v[idx + 1])) {
        x = v[idx + 1];
      } else {
        x = v[idx - 1] + 1;
      }
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      v[idx] = x;
      if (x === N && y === M) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) return null;

  let x = N;
  let y = M;
  const revOps = [];
  for (let d = foundD; d >= 0; d--) {
    const vPrev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && vPrev[offset + k - 1] < vPrev[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = vPrev[offset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x--;
      y--;
      revOps.push({ type: 'eq', oldIdx: prefix + x, newIdx: prefix + y, line: A[x] });
    }
    if (d > 0) {
      if (x === prevX) {
        y--;
        revOps.push({ type: 'add', oldIdx: prefix + x, newIdx: prefix + y, line: B[y] });
      } else {
        x--;
        revOps.push({ type: 'del', oldIdx: prefix + x, newIdx: prefix + y, line: A[x] });
      }
    }
  }

  revOps.reverse();
  return revOps;
}

/**
 * Formats middle diff ops + boundary context into unified-style hunks.
 */
function formatDiffHunks(prevSlice, nextSlice, prefix, suffix, middleOps, effStart, contextLines) {
  const ctx = Math.max(0, Math.min(8, Number(contextLines) || 0));
  const windowOps = [];

  const preStart = Math.max(0, prefix - ctx);
  for (let i = preStart; i < prefix; i++) {
    windowOps.push({ type: 'eq', oldIdx: i, newIdx: i, line: prevSlice[i] });
  }
  for (const op of middleOps) {
    windowOps.push(op);
  }
  const sufOldStart = prevSlice.length - suffix;
  const sufNewStart = nextSlice.length - suffix;
  const sufTake = Math.min(suffix, ctx);
  for (let i = 0; i < sufTake; i++) {
    windowOps.push({
      type: 'eq',
      oldIdx: sufOldStart + i,
      newIdx: sufNewStart + i,
      line: prevSlice[sufOldStart + i],
    });
  }

  // Group into hunks separated by > 2 * ctx equal lines
  const changeIndices = [];
  for (let i = 0; i < windowOps.length; i++) {
    if (windowOps[i].type !== 'eq') changeIndices.push(i);
  }
  if (changeIndices.length === 0) {
    return `@@ [no changes in L${effStart}-L${effStart + nextSlice.length - 1}] @@`;
  }

  const hunks = [];
  let hStart = Math.max(0, changeIndices[0] - ctx);
  let hEnd = Math.min(windowOps.length - 1, changeIndices[0] + ctx);

  for (let c = 1; c < changeIndices.length; c++) {
    const ci = changeIndices[c];
    const nextStart = Math.max(0, ci - ctx);
    if (nextStart <= hEnd + 1) {
      hEnd = Math.min(windowOps.length - 1, ci + ctx);
    } else {
      hunks.push([hStart, hEnd]);
      hStart = nextStart;
      hEnd = Math.min(windowOps.length - 1, ci + ctx);
    }
  }
  hunks.push([hStart, hEnd]);

  const out = [];
  for (const [s, e] of hunks) {
    const slice = windowOps.slice(s, e + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld = null;
    let firstNew = null;
    const body = [];
    for (const op of slice) {
      if (op.type === 'eq') {
        if (firstOld === null) firstOld = op.oldIdx;
        if (firstNew === null) firstNew = op.newIdx;
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.type === 'del') {
        if (firstOld === null) firstOld = op.oldIdx;
        if (firstNew === null && typeof op.newIdx === 'number') firstNew = op.newIdx;
        oldCount++;
        body.push(`-${op.line}`);
      } else if (op.type === 'add') {
        if (firstNew === null) firstNew = op.newIdx;
        if (firstOld === null && typeof op.oldIdx === 'number') firstOld = op.oldIdx;
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    const oldLine1 = effStart + (firstOld ?? 0);
    const newLine1 = effStart + (firstNew ?? 0);
    out.push(`@@ -${oldLine1},${oldCount} +${newLine1},${newCount} @@`);
    for (const line of body) out.push(line);
  }

  return out.join('\n');
}

/**
 * Computes a bounded Myers line delta between two versions of a file over [startLine..endLine].
 *
 * @param {string} prevText
 * @param {string} nextText
 * @param {{ startLine?: number, endLine?: number, contextLines?: number, maxChangedRatio?: number }} [options={}]
 * @returns {{
 *   canUseDelta: boolean,
 *   diffText?: string,
 *   addedLines?: number,
 *   removedLines?: number,
 *   unchangedLines?: number,
 *   savedBytes?: number,
 *   savedTokensEstimate?: number,
 *   elapsedMs: number
 * }}
 */
export function computeMyersLineDelta(
  prevText = '',
  nextText = '',
  { startLine = 1, endLine = 999999, contextLines = 2, maxChangedRatio = 0.35, filePath = '' } = {}
) {
  const t0 = performance.now();
  if (typeof prevText !== 'string' || typeof nextText !== 'string' || !prevText || !nextText) {
    return { canUseDelta: false, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
  }

  const prevAll = prevText.replace(/\r\n/g, '\n').split('\n');
  const nextAll = nextText.replace(/\r\n/g, '\n').split('\n');

  const effStart = Math.max(1, Number(startLine) || 1);
  const rawEnd = Number(endLine);
  const sIdx = effStart - 1;
  const eIdxPrev = Number.isFinite(rawEnd) && rawEnd > 0 ? Math.min(prevAll.length, rawEnd) : prevAll.length;
  const eIdxNext = Number.isFinite(rawEnd) && rawEnd > 0 ? Math.min(nextAll.length, rawEnd) : nextAll.length;

  const prevSlice = prevAll.slice(sIdx, eIdxPrev);
  const nextSlice = nextAll.slice(sIdx, eIdxNext);
  if (prevSlice.length === 0 || nextSlice.length === 0) {
    return { canUseDelta: false, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
  }

  const sliceBytes = Buffer.byteLength(nextSlice.join('\n'), 'utf8');
  if (sliceBytes <= 0) {
    return { canUseDelta: false, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
  }

  // Fast prefix/suffix trim
  const minLen = Math.min(prevSlice.length, nextSlice.length);
  let prefix = 0;
  while (prefix < minLen && prevSlice[prefix] === nextSlice[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevSlice[prevSlice.length - 1 - suffix] === nextSlice[nextSlice.length - 1 - suffix]
  ) {
    suffix++;
  }

  const A = prevSlice.slice(prefix, prevSlice.length - suffix);
  const B = nextSlice.slice(prefix, nextSlice.length - suffix);

  const maxLen = Math.max(prevSlice.length, nextSlice.length);
  const boundedMaxD = Math.min(
    MAX_MYERS_D,
    Math.max(40, Math.ceil(maxLen * maxChangedRatio * 2.2) + 8)
  );

  const middleOps = runBoundedMyersMiddle(A, B, prefix, boundedMaxD);
  if (!middleOps) {
    return { canUseDelta: false, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
  }

  let addedLines = 0;
  let removedLines = 0;
  let midEq = 0;
  for (const op of middleOps) {
    if (op.type === 'add') addedLines++;
    else if (op.type === 'del') removedLines++;
    else midEq++;
  }
  const unchangedLines = prefix + suffix + midEq;
  const changedLinesRatio = (addedLines + removedLines) / Math.max(1, prevSlice.length + nextSlice.length);

  if (changedLinesRatio > maxChangedRatio) {
    return { canUseDelta: false, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
  }

  const diffText = formatDiffHunks(prevSlice, nextSlice, prefix, suffix, middleOps, effStart, contextLines);
  const diffBytes = Buffer.byteLength(diffText, 'utf8');

  if (diffBytes >= sliceBytes * 0.45) {
    return { canUseDelta: false, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
  }

  const savedBytes = Math.max(0, sliceBytes - diffBytes);
  const savedTokensEstimate = Math.max(0, Math.round(savedBytes / 3.8));
  const elapsedMs = Number((performance.now() - t0).toFixed(3));

  let astSymbolSummary = '';
  try {
    const ext = typeof filePath === 'string' && filePath ? extname(filePath).toLowerCase() : '';
    if (ext && AST_DELTA_EXTS.has(ext)) {
      const syms = extractFileSymbolsWithRanges(ext, nextText) || [];
      if (syms.length >= 3) {
        const addedLinesSet = new Set();
        const deletedLinesSet = new Set();
        for (const op of middleOps) {
          if (op.type === 'add') {
            addedLinesSet.add(effStart + (op.newIdx ?? 0));
          } else if (op.type === 'del') {
            deletedLinesSet.add(effStart + (op.oldIdx ?? 0));
          }
        }
        const modifiedNames = [];
        const markTouched = (symList, lineSet) => {
          if (lineSet.size === 0) return;
          for (const s of symList) {
            if (!s?.name || s.name === 'anonymous') continue;
            const sStart = Number(s.startLine) || 1;
            const sEnd = Number(s.endLine) || sStart;
            for (const ln of lineSet) {
              if (ln >= sStart && ln <= sEnd) {
                if (!modifiedNames.includes(s.name)) modifiedNames.push(s.name);
                break;
              }
            }
          }
        };
        markTouched(syms, addedLinesSet);
        if (deletedLinesSet.size > 0) {
          const prevSyms = extractFileSymbolsWithRanges(ext, prevText) || [];
          markTouched(prevSyms, deletedLinesSet);
        }
        if (modifiedNames.length > 0 && modifiedNames.length <= 3) {
          const modifiedSet = new Set(modifiedNames);
          const unchangedCount = syms.reduce((acc, s) => acc + (modifiedSet.has(s?.name) ? 0 : 1), 0);
          astSymbolSummary = `[AST-Delta: ${unchangedCount} unchanged symbols | Modified: ${modifiedNames.join(', ')}]`;
        }
      }
    }
  } catch {}

  return {
    canUseDelta: true,
    diffText,
    astSymbolSummary,
    addedLines,
    removedLines,
    unchangedLines,
    savedBytes,
    savedTokensEstimate,
    elapsedMs,
  };
}
