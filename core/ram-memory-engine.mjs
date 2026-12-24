/**
 * @file ram-memory-engine.mjs
 * @description Persistent In-RAM Project Memory Engine (up to configurable GB budget, default 12 GB).
 * Stores raw UTF-8 file Buffers + Int32Array line offsets + AST symbols + inverted token index + reverse deps
 * in memory with incremental fs.watch invalidation and strict LRU eviction.
 */

import fs from 'node:fs';
import path from 'node:path';
import { extractFileAllMetadata } from './repo-mapper.mjs';
import { loadCpuConfig } from './cpu-worker-pool.mjs';
import { buildSymbolCallGraph, foldCodeWithKnapsack } from './cpu-ast-graph-compressor.mjs';
import {
  buildWorkspaceSimHashIndex,
  computeFileSimHashes,
  queryCoChangePartners,
} from './cpu-graph-contracts.mjs';
import { checkFileSecurity } from './security-guard.mjs';
import {
  CsrInvertedIndex,
  EpisodicRepairIndex,
  ObservationWindowMemoizer,
  SharedRamArena,
} from './ram-sota-arena.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';

import {
  computeBufSha1,
  DEFAULT_BUDGET_MB,
  MAX_SINGLE_FILE_BYTES,
  DEFAULT_MAX_FILES_PER_WS,
  IGNORED_DIRS,
  IGNORED_FILES,
  TEXT_EXTENSIONS,
  CODE_EXTENSIONS,
  isIgnoredDirName,
  isLikelyMinifiedAsset,
  isEphemeralWorkspacePath,
  buildLineOffsets,
  resolveMaxTrigramsForExt,
  extractTrigrams,
  buildFileSearchStructures,
  toRelPath,
  resolveImportRel,
  loadJsAliasRules,
  augmentJsMethodSymbols,
} from './ram/ram-index-helpers.mjs';
import {
  buildHybridGoldContextImpl,
  searchWorkspace,
  searchWorkspaceSemantic,
} from './ram/ram-search.mjs';
import {
  findCrossLayerSeamsImpl,
  findSymbolSlicesFastImpl,
  skeletonizeFile,
  skimCodeBlocksByQueryImpl,
  sliceFile,
} from './ram/ram-slicer.mjs';
import {
  buildLocalNeighborhoodFiles,
  findGraphPathImpl,
  getArchitectureClustersImpl,
  getDocRefGraphImpl,
  getEgoGraphHintForResultsImpl,
  getFastBlastRadiusImpl,
  getSymbolEgoGraphImpl,
  getTwoHopContractStripImpl,
  queryKnowledgeGraphImpl,
  verifyContractsInRamImpl,
} from './ram/ram-graph-queries.mjs';
import {
  buildGroundedChatPackImpl,
  getContextPackImpl,
  getFastRepoMapImpl,
  searchComposerContextFastImpl,
} from './ram/ram-context-packs.mjs';

export { inferContextPruningPhase, enrichMultiTurnChatQuery } from './ram/ram-index-helpers.mjs';

const RAM_RECENT_OPS_MAX = 24;
const RAM_DEFAULT_BUCKET_COUNT = 32;
const SPECULATIVE_SKELETON_MAX_BYTES = 18 * 1024 * 1024;

/**
 * Scales per-workspace speculative skeleton cache bounds by RAM budget (0 MB VRAM,
 * hard 18 MB byte ceiling so combined Sentinel 12 MB + RAM 18 MB stays <= 30 MB).
 * @param {number} [budgetMb=4096]
 * @returns {{ maxEntries: number, maxBytes: number }}
 */
export function resolveSkeletonCacheLimits(budgetMb = 4096) {
  const mb = Number(budgetMb);
  let maxEntries = 160;
  if (!Number.isFinite(mb) || mb <= 2048) maxEntries = 96;
  else if (mb <= 4096) maxEntries = 160;
  else maxEntries = 256;
  return { maxEntries, maxBytes: SPECULATIVE_SKELETON_MAX_BYTES };
}

function estimateSkeletonRecordBytes(record = {}) {
  if (!record || typeof record !== 'object') return 0;
  const resObj = record.res && typeof record.res === 'object' ? record.res : {};
  const formattedBytes = Buffer.byteLength(String(resObj.formatted || resObj.skeleton || ''), 'utf8');
  return formattedBytes + 256;
}

function isOutsideWorkspaceRel(rel) {
  return !rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel);
}

/**
 * Deterministic FNV-1a bucket mapping for a relative file or directory path.
 * A given file always lands in the exact same RAM bucket.
 * @param {string} [relPath='']
 * @param {number} [bucketCount=32]
 * @returns {number}
 */
export function hashRelPathToBucket(relPath = '', bucketCount = RAM_DEFAULT_BUCKET_COUNT) {
  const count = Math.max(1, Math.min(128, Math.round(Number(bucketCount) || RAM_DEFAULT_BUCKET_COUNT)));
  const norm = String(relPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .toLowerCase();
  if (!norm) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % count;
}

export class RamMemoryEngine {
  /**
   * @param {object} [options={}]
   * @param {number} [options.budgetMb=4096] Maximum RAM cache budget in MB (default 4 GB, up to 32 GB)
   * @param {(absRoot: string, entry: object) => void} [options.onFileUpsert] Optional file upsert callback
   */
  constructor(options = {}) {
    const safeOpts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const {
      budgetBytes = 0,
      onFileUpsert = null,
      knowledgeHub: customHub = null,
      sqliteKnowledgeEnabled = true,
      startWatcher = true,
    } = safeOpts;
    const effectiveBudgetMb = safeOpts.budgetMb ?? safeOpts.maxBudgetMb ?? DEFAULT_BUDGET_MB;
    this.defaultStartWatcher = startWatcher !== false;
    this.setBudgetMb(effectiveBudgetMb);
    if (Number.isFinite(Number(budgetBytes)) && Number(budgetBytes) >= 16 * 1024) {
      this.budgetBytes = Math.round(Number(budgetBytes));
      this.budgetMb = Number((this.budgetBytes / (1024 * 1024)).toFixed(3));
    }
    this.onFileUpsert = typeof onFileUpsert === 'function' ? onFileUpsert : null;
    this.knowledgeHub = customHub || knowledgeHub;
    this.sqliteKnowledgeEnabled = sqliteKnowledgeEnabled !== false;
    /** @type {Map<string, object>} absRoot -> workspace cache entry */
    this.workspaces = new Map();
    this.totalCacheBytes = 0;
    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      searches: 0,
      slices: 0,
      watcherUpdates: 0,
    };
    this.errorStats = {
      sqlite: 0,
      watcher: 0,
      parse: 0,
      prefetch: 0,
      gpu: 0,
    };
    this.memoizer = new ObservationWindowMemoizer();
    this.repairIndex = new EpisodicRepairIndex();
    this.sotaStats = {
      speculativePrefetches: 0,
      trajectoryPrefetches: 0,
      csrLookups: 0,
      zeroCopyBatches: 0,
      sliceSavedChars: 0,
    };
    this.activity = {
      activeOps: 0,
      opSeq: 0,
      lastActiveAt: 0,
      lastOp: '',
      lastTarget: '',
      lastLatencyMs: 0,
      burstCount: 0,
      burstWindowStartAt: 0,
      recentOps: [],
    };
    this._bucketMapCache = {
      key: '',
      buckets: null,
    };
  }

  /**
   * Marks the start of an asynchronous in-RAM operation.
   * @param {string} op
   * @param {string} [target='']
   */
  beginActivityOp(op, target = '') {
    const now = Date.now();
    this.activity.activeOps += 1;
    this.activity.opSeq += 1;
    this.activity.lastActiveAt = now;
    this.activity.lastOp = String(op || 'ram_op');
    if (target) this.activity.lastTarget = String(target).slice(0, 80);
  }

  /**
   * Records a completed in-RAM query/slice operation for real-time UI telemetry & afterglow.
   * @param {string} op
   * @param {{ target?: string, latencyMs?: number, decrementActive?: boolean }} [opts={}]
   */
  recordCompletedOp(op, { target = '', latencyMs = 0, decrementActive = false } = {}) {
    const now = Date.now();
    if (decrementActive) {
      this.activity.activeOps = Math.max(0, this.activity.activeOps - 1);
    }
    if (now - this.activity.burstWindowStartAt > 4000) {
      this.activity.burstWindowStartAt = now;
      this.activity.burstCount = 1;
    } else {
      this.activity.burstCount += 1;
    }
    this.activity.opSeq += 1;
    this.activity.lastActiveAt = now;
    const opName = String(op || 'ram_op');
    this.activity.lastOp = opName;
    const cleanTarget = target ? String(target).slice(0, 80) : '';
    if (cleanTarget) this.activity.lastTarget = cleanTarget;
    const safeLatency = Math.max(0, Number(Number(latencyMs || 0).toFixed(2)) || 0);
    this.activity.lastLatencyMs = safeLatency;
    const bucketIdx = cleanTarget
      ? hashRelPathToBucket(cleanTarget, RAM_DEFAULT_BUCKET_COUNT)
      : (this.activity.opSeq % RAM_DEFAULT_BUCKET_COUNT);
    this.activity.recentOps.push({
      seq: this.activity.opSeq,
      ts: now,
      op: opName,
      target: cleanTarget,
      bucketIdx,
      latencyMs: safeLatency,
    });
    if (this.activity.recentOps.length > RAM_RECENT_OPS_MAX) {
      this.activity.recentOps.splice(0, this.activity.recentOps.length - RAM_RECENT_OPS_MAX);
    }
  }

  /**
   * Builds a deterministic 32-bucket distribution of cached files & RAM bytes across all workspaces.
   * Cached by totalCacheBytes + total file count so 4 Hz polling is O(1) when cache is unchanged.
   * @param {number} [bucketCount=32]
   */
  getBucketMapSnapshot(bucketCount = RAM_DEFAULT_BUCKET_COUNT) {
    const count = Math.max(4, Math.min(128, Math.round(Number(bucketCount) || RAM_DEFAULT_BUCKET_COUNT)));
    let totalFiles = 0;
    let wsCount = 0;
    for (const ws of this.workspaces.values()) {
      wsCount += 1;
      totalFiles += ws.files ? ws.files.size : 0;
    }
    const cacheKey = `${count}:${this.totalCacheBytes}:${totalFiles}:${wsCount}`;
    if (this._bucketMapCache.key === cacheKey && Array.isArray(this._bucketMapCache.buckets)) {
      return this._bucketMapCache.buckets.map((b) => ({ ...b }));
    }

    const accum = Array.from({ length: count }, (_, idx) => ({
      idx,
      bytes: 0,
      files: 0,
      dirBytes: new Map(),
    }));

    for (const ws of this.workspaces.values()) {
      if (!ws?.files) continue;
      for (const [relPath, entry] of ws.files.entries()) {
        const bIdx = hashRelPathToBucket(relPath, count);
        const bucket = accum[bIdx];
        const bytes = Math.max(0, Number(entry?.approxRamBytes || entry?.sizeBytes || 0));
        bucket.bytes += bytes;
        bucket.files += 1;
        const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const slashIdx = norm.indexOf('/');
        const dirName = slashIdx > 0 ? norm.slice(0, slashIdx) : '.';
        bucket.dirBytes.set(dirName, (bucket.dirBytes.get(dirName) || 0) + Math.max(1, bytes));
      }
    }

    const snapshot = accum.map((b) => {
      let topDir = '';
      let topDirBytes = -1;
      for (const [dir, dBytes] of b.dirBytes.entries()) {
        if (dBytes > topDirBytes) {
          topDirBytes = dBytes;
          topDir = dir;
        }
      }
      return {
        idx: b.idx,
        mb: Number((b.bytes / (1024 * 1024)).toFixed(3)),
        files: b.files,
        topDir,
      };
    });

    this._bucketMapCache = { key: cacheKey, buckets: snapshot };
    return snapshot.map((b) => ({ ...b }));
  }

  /**
   * Computes current RAM activity state (idle standby vs active question solving + afterglow).
   * @param {{ now?: number, afterglowMs?: number }} [opts={}]
   */
  getLiveActivitySnapshot({ now = Date.now(), afterglowMs = 3200 } = {}) {
    const lastAt = this.activity.lastActiveAt || 0;
    const msSinceLast = lastAt > 0 ? Math.max(0, now - lastAt) : null;
    const inAfterglow = msSinceLast !== null && msSinceLast <= afterglowMs;
    const isWorking = this.activity.activeOps > 0 || inAfterglow;
    const afterglowRatio = this.activity.activeOps > 0
      ? 1
      : (inAfterglow ? Number(Math.max(0, 1 - msSinceLast / afterglowMs).toFixed(3)) : 0);
    return {
      activeOps: this.activity.activeOps,
      opSeq: this.activity.opSeq,
      lastActiveAt: lastAt || null,
      msSinceLast,
      lastOp: this.activity.lastOp || '',
      lastTarget: this.activity.lastTarget || '',
      lastLatencyMs: this.activity.lastLatencyMs || 0,
      burstCount: (msSinceLast !== null && msSinceLast <= 4500) ? this.activity.burstCount : 0,
      isWorking,
      afterglowRatio,
      recentOps: this.activity.recentOps.map((r) => ({ ...r })),
    };
  }

  /**
   * Updates the RAM budget cap dynamically (clamped between 512 MB and 32768 MB).
   * @param {number} budgetMb
   */
  setBudgetMb(budgetMb) {
    const mb = Math.max(512, Math.min(32768, Number(budgetMb) || DEFAULT_BUDGET_MB));
    this.budgetMb = mb;
    this.budgetBytes = mb * 1024 * 1024;
    if (this.totalCacheBytes > this.budgetBytes) {
      this.evictToTarget(Math.floor(this.budgetBytes * 0.9));
    }
  }

  /**
   * Gets or creates workspace slot in RAM.
   * @param {string} rootDir
   * @returns {object|null}
   */
  getOrCreateWorkspace(rootDir) {
    if (!rootDir || typeof rootDir !== 'string') return null;
    const absRoot = path.resolve(rootDir);
    const wsKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
    let existsDir = false;
    try {
      existsDir = fs.existsSync(absRoot) && fs.statSync(absRoot).isDirectory();
    } catch {
      existsDir = false;
    }
    if (!existsDir) {
      if (this.workspaces.has(wsKey)) {
        this.evict(absRoot);
      }
      return null;
    }

    let ws = this.workspaces.get(wsKey);
    if (!ws) {
      ws = {
        wsKey,
        absRoot,
        files: new Map(), // relPath -> entry
        filesLower: new Map(), // lower(relPath) -> canonical relPath
        tokenIndex: new Map(), // token -> Set<relPath>
        trigramIndex: new Map(), // 3-gram -> Set<relPath>
        fieldPostings: new Map(), // token -> Map<relPath, { pe, sig, body, doc }>
        fieldLenSums: { pe: 0, sig: 0, body: 0, doc: 0 },
        forwardDeps: new Map(), // importerRel -> Set<targetRel>
        reverseDeps: new Map(), // targetRel -> Set<importerRel>
        repoMapCache: new Map(), // maxChars -> markdown
        symbolGraph: null, // lazy RepoGraph 1-hop symbol call graph
        localSymbolGraphCache: new Map(), // bounded LRU local neighborhood graphs (>maxFullFiles)
        docRefGraph: null, // lazy doc/config/skill <-> code reference graph
        archClusters: null, // lazy community clusters & God Nodes
        simHashIndex: null,
        arena: new SharedRamArena(),
        csrIndex: null,
        speculativeSkeletonCache: new Map(),
        speculativeSkeletonBytes: 0,
        prefetchTimer: null,
        trajectoryPrefetchTimer: null,
        trajectoryAnchorQueue: new Set(),
        watcher: null,
        watchTimers: new Map(),
        warmedAt: 0,
        partialLazyLoad: false,
        lastAccessTs: Date.now(),
        _lastExistsCheckTs: Date.now(),
        totalBytes: 0,
        epoch: 0,
        warmSeq: 0,
        _warmAsyncPromise: null,
        _wantWatcherOnWarm: false,
      };
      this.workspaces.set(wsKey, ws);
    }
    ws.lastAccessTs = Date.now();
    return ws;
  }

  _resolveCanonicalRel(ws, relPath) {
    if (!ws || !relPath) return relPath;
    const normRel = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (ws.files.has(normRel)) return normRel;
    if (process.platform === 'win32' && ws.filesLower) {
      return ws.filesLower.get(normRel.toLowerCase()) || normRel;
    }
    return normRel;
  }

  _resolveSafeRealPathInWorkspace(ws, targetAbs) {
    if (!ws || !targetAbs) return null;
    try {
      const realWs = fs.realpathSync(ws.absRoot);
      let realTarget = '';
      if (fs.existsSync(targetAbs)) {
        realTarget = fs.realpathSync(targetAbs);
      } else {
        let cur = path.dirname(targetAbs);
        const tail = [path.basename(targetAbs)];
        for (let i = 0; i < 64; i++) {
          if (fs.existsSync(cur)) {
            realTarget = path.resolve(fs.realpathSync(cur), ...tail.reverse());
            break;
          }
          const p = path.dirname(cur);
          if (!p || p === cur) break;
          tail.push(path.basename(cur));
          cur = p;
        }
      }
      if (!realTarget) return null;
      const realRel = toRelPath(realWs, realTarget);
      if (isOutsideWorkspaceRel(realRel)) {
        return null;
      }
      return { realWs, realTarget, realRel };
    } catch {
      return null;
    }
  }

  /**
   * Checks whether a workspace is already cached in RAM with at least one indexed file.
   * @param {string} rootDir
   * @returns {boolean}
   */
  hasWarmWorkspace(rootDir) {
    if (!rootDir || typeof rootDir !== 'string') return false;
    try {
      const absRoot = path.resolve(rootDir);
      const wsKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
      const ws = this.workspaces.get(wsKey);
      return Boolean(ws && ws.files && ws.files.size > 0 && !ws.partialLazyLoad);
    } catch {
      return false;
    }
  }

  /**
   * Resolves a workspace file entry with slash & Win32 case normalization without touching disk.
   * @param {object|string} wsOrRoot
   * @param {string} filePath
   * @returns {object|null}
   */
  resolveWorkspaceEntry(wsOrRoot, filePath) {
    if (!wsOrRoot || !filePath) return null;
    let ws = wsOrRoot;
    if (typeof wsOrRoot === 'string') {
      try {
        const absRoot = path.resolve(wsOrRoot);
        const wsKey = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
        ws = this.workspaces.get(wsKey);
      } catch {
        return null;
      }
    }
    if (!ws?.files) return null;
    const raw = String(filePath).trim();
    if (!raw) return null;
    const relCand = path.isAbsolute(raw)
      ? toRelPath(ws.absRoot, path.resolve(raw))
      : raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (isOutsideWorkspaceRel(relCand)) return null;
    const canonical = this._resolveCanonicalRel(ws, relCand);
    return ws.files.get(canonical) || null;
  }

  /**
   * Moves an accessed entry to the tail of `ws.files` Map for O(1) LRU tracking.
   * @param {object} ws
   * @param {object} entry
   */
  _touchEntry(ws, entry) {
    if (!ws || !entry) return;
    entry.lastAccessTs = Date.now();
    if (ws.files.get(entry.relPath) === entry) {
      ws.files.delete(entry.relPath);
      ws.files.set(entry.relPath, entry);
    }
  }

  /**
   * Bounded LRU insertion into `ws.speculativeSkeletonCache` with both entry-count
   * and hard byte-ceiling eviction (<= 18 MB).
   * @param {object} ws
   * @param {string} relPath
   * @param {object} record
   * @param {number|null} [maxEntries=null]
   * @param {number|null} [maxBytes=null]
   */
  _setSpeculativeSkeleton(ws, relPath, record, maxEntries = null, maxBytes = null) {
    if (!ws?.speculativeSkeletonCache || !relPath || !record || typeof record !== 'object') return;
    const limits = resolveSkeletonCacheLimits(this.budgetMb);
    const effMaxEntries = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
      ? Math.round(Number(maxEntries))
      : limits.maxEntries;
    const effMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.round(Number(maxBytes))
      : limits.maxBytes;

    const entryBytes = estimateSkeletonRecordBytes(record);
    if (entryBytes > effMaxBytes) return;

    const storedRecord = { ...record, _bytes: entryBytes };
    if (ws.speculativeSkeletonCache.has(relPath)) {
      const prev = ws.speculativeSkeletonCache.get(relPath);
      ws.speculativeSkeletonBytes = Math.max(0, (Number(ws.speculativeSkeletonBytes) || 0) - (Number(prev?._bytes) || 0));
      ws.speculativeSkeletonCache.delete(relPath);
    }

    while (
      ws.speculativeSkeletonCache.size > 0 &&
      (ws.speculativeSkeletonCache.size >= effMaxEntries ||
        (Number(ws.speculativeSkeletonBytes) || 0) + entryBytes > effMaxBytes)
    ) {
      const oldestKey = ws.speculativeSkeletonCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestRec = ws.speculativeSkeletonCache.get(oldestKey);
      ws.speculativeSkeletonBytes = Math.max(0, (Number(ws.speculativeSkeletonBytes) || 0) - (Number(oldestRec?._bytes) || 0));
      ws.speculativeSkeletonCache.delete(oldestKey);
    }

    ws.speculativeSkeletonCache.set(relPath, storedRecord);
    ws.speculativeSkeletonBytes = (Number(ws.speculativeSkeletonBytes) || 0) + entryBytes;
  }

  /**
   * Unlinks outgoing dependency edges for a single importer in O(imports).
   * @param {object} ws
   * @param {string} importerRel
   */
  unlinkFileDeps(ws, importerRel) {
    const prevTargets = ws.forwardDeps?.get(importerRel);
    if (!prevTargets) return;
    for (const targetRel of prevTargets) {
      const revSet = ws.reverseDeps.get(targetRel);
      if (revSet) {
        revSet.delete(importerRel);
        if (revSet.size === 0) ws.reverseDeps.delete(targetRel);
      }
    }
    ws.forwardDeps.delete(importerRel);
  }

  _ensureGoDepMeta(ws) {
    if (!ws) return { goModulePrefix: '', goPkgMainFile: null };
    if (ws.goModulePrefix === undefined || ws.goModulePrefix === null) {
      let modPrefix = '';
      try {
        const goModPath = path.join(ws.absRoot, 'go.mod');
        if (fs.existsSync(goModPath)) {
          const rawMod = fs.readFileSync(goModPath, 'utf8').slice(0, 8192);
          const m = /^\s*module\s+([^\s#]+)/m.exec(rawMod);
          if (m && m[1]) modPrefix = m[1].trim();
        }
      } catch {}
      ws.goModulePrefix = modPrefix;
    }
    if (!ws.goModulePrefix) {
      return { goModulePrefix: '', goPkgMainFile: null };
    }
    if (!(ws.goPkgMainFile instanceof Map)) {
      const pkgMap = new Map();
      const scoreGoEntry = (dir, rel) => {
        const base = path.posix.basename(rel).toLowerCase();
        if (base === 'app.go' || base === 'main.go') return 1;
        if (dir && base === `${path.posix.basename(dir).toLowerCase()}.go`) return 2;
        if (base === 'doc.go') return 4;
        return 3;
      };
      const bestScores = new Map();
      for (const rel of ws.files.keys()) {
        if (!rel.endsWith('.go') || rel.endsWith('_test.go')) continue;
        const dirRaw = path.posix.dirname(rel);
        const dir = dirRaw === '.' ? '' : dirRaw;
        const sc = scoreGoEntry(dir, rel);
        const prevSc = bestScores.get(dir) ?? 99;
        if (sc < prevSc || (sc === prevSc && rel < (pkgMap.get(dir) || '~'))) {
          bestScores.set(dir, sc);
          pkgMap.set(dir, rel);
        }
      }
      ws.goPkgMainFile = pkgMap;
    }
    return { goModulePrefix: ws.goModulePrefix, goPkgMainFile: ws.goPkgMainFile };
  }

  _ensureJsAliasMeta(ws) {
    if (!ws) return null;
    if (ws.jsAliasMeta === undefined) {
      ws.jsAliasMeta = loadJsAliasRules(ws.absRoot);
    }
    return ws.jsAliasMeta;
  }

  _getResolveOptsForFile(ws, relPath) {
    const isJsTs = /\.(?:[cm]?[jt]sx?)$/i.test(relPath);
    const goMeta = relPath.endsWith('.go') ? this._ensureGoDepMeta(ws) : null;
    const jsAliases = isJsTs ? this._ensureJsAliasMeta(ws) : null;
    const filesLower = process.platform === 'win32' && ws?.filesLower ? ws.filesLower : null;
    return (goMeta || jsAliases || filesLower)
      ? { ...(goMeta || {}), ...(jsAliases ? { jsAliases } : {}), ...(filesLower ? { filesLower } : {}) }
      : undefined;
  }

  /**
   * Links outgoing dependency edges for a single file entry in O(imports).
   * @param {object} ws
   * @param {object} entry
   */
  linkFileDeps(ws, entry) {
    this.unlinkFileDeps(ws, entry.relPath);
    const isGoTest = entry.relPath.endsWith('_test.go');
    if ((!entry.imports || entry.imports.length === 0) && !isGoTest) return;
    const resolveOpts = this._getResolveOptsForFile(ws, entry.relPath);
    const targets = new Set();
    for (const spec of entry.imports || []) {
      const targetRel = resolveImportRel(entry.relPath, spec, ws.files, resolveOpts);
      if (!targetRel || targetRel === entry.relPath) continue;
      targets.add(targetRel);
      let depSet = ws.reverseDeps.get(targetRel);
      if (!depSet) {
        depSet = new Set();
        ws.reverseDeps.set(targetRel, depSet);
      }
      depSet.add(entry.relPath);
    }
    // Pair Go *_test.go with sibling *.go implementation file
    if (isGoTest) {
      const implCand = `${entry.relPath.slice(0, -8)}.go`;
      if (ws.files.has(implCand)) {
        targets.add(implCand);
        let depSet = ws.reverseDeps.get(implCand);
        if (!depSet) {
          depSet = new Set();
          ws.reverseDeps.set(implCand, depSet);
        }
        depSet.add(entry.relPath);
      }
    }
    if (targets.size > 0) {
      ws.forwardDeps.set(entry.relPath, targets);
    }
  }

  _invalidateDepConfigCaches(ws, relPath) {
    if (!ws || !relPath) return false;
    const baseLower = path.posix.basename(relPath).toLowerCase();
    if (baseLower === 'go.mod') {
      ws.goModulePrefix = null;
      ws.goPkgMainFile = null;
      return true;
    }
    if (relPath.endsWith('.go') && !relPath.endsWith('_test.go')) {
      ws.goPkgMainFile = null;
      return false;
    }
    if (
      baseLower === 'tsconfig.json' ||
      baseLower === 'jsconfig.json' ||
      baseLower === 'package.json' ||
      (baseLower.startsWith('tsconfig.') && baseLower.endsWith('.json')) ||
      (baseLower.startsWith('jsconfig.') && baseLower.endsWith('.json'))
    ) {
      ws.jsAliasMeta = undefined;
      return true;
    }
    return false;
  }

  /**
   * Removes a file entry cleanly from workspace RAM maps and updates accounting.
   * @param {object} ws
   * @param {string} relPath
   * @param {{ purgeIncoming?: boolean, keepArenaSlice?: boolean, rebuildDeps?: boolean }} [options]
   */
  removeEntry(ws, relPath, { purgeIncoming = true, keepArenaSlice = false, rebuildDeps = true } = {}) {
    relPath = this._resolveCanonicalRel(ws, relPath);
    const depConfigChanged = this._invalidateDepConfigCaches(ws, relPath);
    const existing = ws.files.get(relPath);
    if (!existing) {
      if (depConfigChanged && rebuildDeps && ws.files.size > 0) {
        this.rebuildReverseDeps(ws);
        this._invalidateDepConfigCaches(ws, relPath);
      }
      return;
    }

    for (const tok of existing.tokens) {
      const bucket = ws.tokenIndex.get(tok);
      if (bucket) {
        bucket.delete(relPath);
        if (bucket.size === 0) ws.tokenIndex.delete(tok);
      }
      const fpBucket = ws.fieldPostings.get(tok);
      if (fpBucket) {
        fpBucket.delete(relPath);
        if (fpBucket.size === 0) ws.fieldPostings.delete(tok);
      }
    }

    // Read existing.buf BEFORE freeing arena slice so trigram purge sees live bytes
    const bufForPurge = (!existing.trigrams && existing.trigramCount > 0) ? existing.buf : null;
    const trigramsToPurge =
      existing.trigrams ||
      (bufForPurge
        ? extractTrigrams(`${relPath}\n${bufForPurge.toString('utf8')}`, resolveMaxTrigramsForExt(existing.ext))
        : null);
    if (trigramsToPurge) {
      for (const tri of trigramsToPurge) {
        const triBucket = ws.trigramIndex.get(tri);
        if (triBucket) {
          triBucket.delete(relPath);
          if (triBucket.size === 0) ws.trigramIndex.delete(tri);
        }
      }
    }

    if (existing.fieldLengths && ws.fieldLenSums) {
      ws.fieldLenSums.pe = Math.max(0, ws.fieldLenSums.pe - existing.fieldLengths.pe);
      ws.fieldLenSums.sig = Math.max(0, ws.fieldLenSums.sig - existing.fieldLengths.sig);
      ws.fieldLenSums.body = Math.max(0, ws.fieldLenSums.body - existing.fieldLengths.body);
      ws.fieldLenSums.doc = Math.max(0, ws.fieldLenSums.doc - existing.fieldLengths.doc);
    }

    const affectedImporters =
      purgeIncoming && rebuildDeps && !depConfigChanged && ws.reverseDeps.get(relPath)
        ? Array.from(ws.reverseDeps.get(relPath))
        : [];
    this.unlinkFileDeps(ws, relPath);
    if (purgeIncoming) {
      const incoming = ws.reverseDeps.get(relPath);
      if (incoming) {
        for (const imp of incoming) {
          const fset = ws.forwardDeps.get(imp);
          if (fset) {
            fset.delete(relPath);
            if (fset.size === 0) ws.forwardDeps.delete(imp);
          }
        }
      }
      ws.reverseDeps.delete(relPath);
    }

    ws.files.delete(relPath);
    const lowerKey = relPath.toLowerCase();
    if (ws.filesLower?.get(lowerKey) === relPath) {
      ws.filesLower.delete(lowerKey);
    }
    ws.totalBytes = Math.max(0, ws.totalBytes - existing.approxRamBytes);
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - existing.approxRamBytes);
    ws.repoMapCache.clear();
    if (ws.symbolGraph && ws.files.size > 800) {
      if (!ws.symbolGraphDirty) ws.symbolGraphDirty = new Set();
      ws.symbolGraphDirty.add(relPath);
    } else {
      ws.symbolGraph = null;
      ws.symbolGraphDirty?.clear();
    }
    ws.localSymbolGraphCache?.clear();
    ws.docRefGraph = null;
    ws.archClusters = null;
    ws.simHashIndex?.delete(relPath);
    if (!keepArenaSlice) {
      ws.arena?.freeFile(relPath);
    }
    existing.arenaSlice = null;
    existing._fallbackBuf = null;
    ws.csrIndex = null;
    ws.speculativeSkeletonCache?.delete(relPath);
    this.memoizer.invalidateFile(relPath);

    if (rebuildDeps && ws.files.size > 0) {
      if (depConfigChanged) {
        this.rebuildReverseDeps(ws);
        this._invalidateDepConfigCaches(ws, relPath);
      } else if (affectedImporters.length > 0) {
        for (const imp of affectedImporters) {
          const impEntry = ws.files.get(imp);
          if (impEntry) this.linkFileDeps(ws, impEntry);
        }
      }
    }
  }

  /**
   * Evicts least-recently-used file entries in O(k) via Map insertion order until under targetBytes.
   * @param {number} targetBytes
   * @param {{ skipWs?: object|null, skipRelPath?: string }} [opts={}]
   */
  evictToTarget(targetBytes, { skipWs = null, skipRelPath = '' } = {}) {
    if (this.totalCacheBytes <= targetBytes) return;
    if (this.workspaces.size === 1) {
      const ws = this.workspaces.values().next().value;
      if (!ws) return;
      let evicted = false;
      for (const relPath of Array.from(ws.files.keys())) {
        if (this.totalCacheBytes <= targetBytes) break;
        if (skipWs === ws && skipRelPath && relPath === skipRelPath) continue;
        this.removeEntry(ws, relPath, { rebuildDeps: false });
        this.stats.evictions += 1;
        evicted = true;
      }
      if (evicted && ws.files.size === 0) {
        ws.warmedAt = 0;
        ws.partialLazyLoad = false;
      }
      return;
    }

    const touchedWs = new Set();
    while (this.totalCacheBytes > targetBytes) {
      let oldestWs = null;
      let oldestEntry = null;
      for (const ws of this.workspaces.values()) {
        for (const entry of ws.files.values()) {
          if (skipWs === ws && skipRelPath && entry.relPath === skipRelPath) continue;
          if (!oldestEntry || entry.lastAccessTs < oldestEntry.lastAccessTs) {
            oldestWs = ws;
            oldestEntry = entry;
          }
          break;
        }
      }
      if (!oldestWs || !oldestEntry) break;
      this.removeEntry(oldestWs, oldestEntry.relPath, { rebuildDeps: false });
      this.stats.evictions += 1;
      touchedWs.add(oldestWs);
    }
    for (const ws of touchedWs) {
      if (ws.files.size === 0) {
        ws.warmedAt = 0;
        ws.partialLazyLoad = false;
      }
    }
  }

  /**
   * Checks whether a relative path / file should be cached in RAM.
   * @param {string} relPath
   * @param {number} sizeBytes
   * @returns {boolean}
   */
  shouldIndexFile(relPath, sizeBytes) {
    if (!relPath || sizeBytes <= 0 || sizeBytes > MAX_SINGLE_FILE_BYTES) return false;
    const parts = relPath.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      if (isIgnoredDirName(parts[i])) return false;
    }
    const base = parts[parts.length - 1];
    if (IGNORED_FILES.has(base)) return false;
    const lowerBase = base.toLowerCase();
    if (
      lowerBase.endsWith('.min.js') ||
      lowerBase.endsWith('.min.css') ||
      lowerBase.endsWith('.bundle.js') ||
      lowerBase.endsWith('-backup.json')
    ) {
      return false;
    }
    const ext = path.extname(base).toLowerCase();
    return TEXT_EXTENSIONS.has(ext) || base === 'Dockerfile' || base === 'Makefile';
  }

  /**
   * Loads or refreshes a single file into the workspace RAM cache.
   * @param {string} rootDir
   * @param {string} filePath
   * @param {{ rebuildDeps?: boolean, precomputedMeta?: object|null, preloadedBuf?: Buffer|null, preloadedStat?: object|null, preloadedArenaSlice?: object|null, cpuCfg?: object|null }} [opts={}]
   * @returns {object|null}
   */
  upsertFile(rootDir, filePath, { rebuildDeps = true, precomputedMeta = null, preloadedBuf = null, preloadedStat = null, preloadedArenaSlice = null, cpuCfg = null } = {}) {
    const ws = this.getOrCreateWorkspace(rootDir);
    if (!ws || typeof filePath !== 'string' || !filePath) return null;

    if (rebuildDeps !== false && ws.warmedAt > 0) {
      ws.partialLazyLoad = false;
    }

    let absPath = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(ws.absRoot, filePath);
    let relPath = toRelPath(ws.absRoot, absPath);
    if (isOutsideWorkspaceRel(relPath)) return null;

    const realInfo = this._resolveSafeRealPathInWorkspace(ws, absPath);
    if (!realInfo) {
      this.removeEntry(ws, relPath, { rebuildDeps: Boolean(rebuildDeps) });
      return null;
    }

    const secCheck = checkFileSecurity({ filePath: absPath, workspaceRoot: ws.absRoot, toolName: 'ram_memory' });
    const realSecCheck = realInfo.realTarget !== absPath
      ? checkFileSecurity({ filePath: realInfo.realTarget, workspaceRoot: realInfo.realWs || ws.absRoot, toolName: 'ram_memory' })
      : { allow: true };
    if (!secCheck.allow || !realSecCheck.allow) {
      this.removeEntry(ws, relPath, { rebuildDeps: Boolean(rebuildDeps) });
      return null;
    }

    let stat = preloadedStat;
    if (!stat) {
      try {
        stat = fs.statSync(absPath);
        if (!stat.isFile()) {
          this.removeEntry(ws, relPath, { rebuildDeps: Boolean(rebuildDeps) });
          return null;
        }
      } catch {
        this.removeEntry(ws, relPath, { rebuildDeps: Boolean(rebuildDeps) });
        return null;
      }
    }

    if (!this.shouldIndexFile(relPath, stat.size)) {
      const baseLower = path.posix.basename(relPath).toLowerCase();
      if (baseLower === '.agentignore' || baseLower === '.rooignore') {
        this._purgeSecurityBlockedEntries(ws);
      }
      this.removeEntry(ws, relPath, { rebuildDeps: Boolean(rebuildDeps) });
      return null;
    }

    let prevKey = this._resolveCanonicalRel(ws, relPath);
    const prev = ws.files.get(prevKey);
    if (process.platform === 'win32' && prev && prevKey !== relPath && prevKey.toLowerCase() === relPath.toLowerCase()) {
      let diskRel = prev.relPath;
      try {
        const nativeTarget = fs.realpathSync.native ? fs.realpathSync.native(absPath) : fs.realpathSync(absPath);
        const nativeRoot = fs.realpathSync.native ? fs.realpathSync.native(ws.absRoot) : fs.realpathSync(ws.absRoot);
        const computed = toRelPath(nativeRoot, nativeTarget);
        if (!isOutsideWorkspaceRel(computed)) {
          diskRel = computed;
        }
      } catch {}
      if (diskRel === prev.relPath) {
        relPath = prev.relPath;
        absPath = prev.absPath || path.resolve(ws.absRoot, prev.relPath);
        prevKey = prev.relPath;
      } else {
        relPath = diskRel;
        absPath = path.resolve(ws.absRoot, diskRel);
      }
    }
    if (prev && prevKey === relPath && prev.mtimeMs === stat.mtimeMs && prev.sizeBytes === stat.size) {
      this._touchEntry(ws, prev);
      return prev;
    }

    const depConfigChanged = this._invalidateDepConfigCaches(ws, relPath);

    let buf = preloadedBuf;
    if (!buf) {
      try {
        buf = fs.readFileSync(absPath);
      } catch {
        return null;
      }
    }

    const sha1 = computeBufSha1(buf);
    const ext = path.extname(relPath).toLowerCase();
    const lineOffsets = buildLineOffsets(buf);
    if (isLikelyMinifiedAsset(buf, ext, lineOffsets.length)) {
      if (prev) {
        this.removeEntry(ws, prev.relPath, {
          purgeIncoming: prev.relPath !== relPath,
          rebuildDeps: Boolean(rebuildDeps),
        });
      } else {
        this.removeEntry(ws, relPath, { rebuildDeps: Boolean(rebuildDeps) });
      }
      return null;
    }
    const text = buf.toString('utf8');

    let symbols = [];
    let imports = [];
    let exportedSymbols = [];
    let semanticMeta = { docSummary: '', docStems: [] };
    if (CODE_EXTENSIONS.has(ext)) {
      try {
        const meta = precomputedMeta || extractFileAllMetadata(ext, text);
        symbols = augmentJsMethodSymbols(
          ext,
          text,
          Array.isArray(meta?.symbolsWithRanges) ? meta.symbolsWithRanges : []
        );
        imports = Array.isArray(meta?.imports) ? meta.imports : [];
        exportedSymbols = Array.isArray(meta?.exportedSymbols) ? meta.exportedSymbols : [];
        semanticMeta = meta?.semanticMeta || semanticMeta;
      } catch {
        this.errorStats.parse += 1;
      }
    }

    const resolvedCpuCfg = cpuCfg || loadCpuConfig();
    let searchBuilt;
    try {
      searchBuilt = buildFileSearchStructures(
        relPath,
        ext,
        text,
        symbols,
        exportedSymbols,
        semanticMeta,
        resolvedCpuCfg.cpuTrigramIndex
      );
    } catch {
      this.errorStats.parse += 1;
      return null;
    }
    const {
      tokens,
      fieldPostings,
      fieldLengths,
      trigrams,
    } = searchBuilt;

    if (prev) {
      this.removeEntry(ws, prev.relPath, {
        purgeIncoming: prev.relPath !== relPath,
        keepArenaSlice: Boolean(preloadedArenaSlice && prev.relPath === relPath),
        rebuildDeps: false,
      });
    }

    if (this.totalCacheBytes + buf.byteLength > this.budgetBytes * 1.05) {
      this.evictToTarget(Math.max(0, Math.floor(this.budgetBytes * 0.85) - buf.byteLength));
    }

    const arenaSlice = preloadedArenaSlice || (ws.arena ? ws.arena.writeBuffer(relPath, buf) : null);
    const fallbackBuf = arenaSlice?.sab ? null : buf;
    const trigramCount = trigrams ? trigrams.size : 0;
    const approxRamBytes =
      buf.byteLength
      + lineOffsets.byteLength
      + (tokens.size * 64)
      + (trigramCount * 8)
      + (symbols.length * 96)
      + 256;

    const entry = {
      absPath,
      relPath,
      ext,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      sha1,
      arenaSlice,
      _fallbackBuf: fallbackBuf,
      get buf() {
        if (this.arenaSlice && this.arenaSlice.sab) {
          return Buffer.from(this.arenaSlice.sab, this.arenaSlice.byteOffset, this.arenaSlice.byteLength);
        }
        return this._fallbackBuf;
      },
      lineCount: lineOffsets.length,
      lineOffsets,
      symbols,
      imports,
      exportedSymbols,
      tokens,
      fieldLengths,
      trigramCount,
      approxRamBytes,
      lastAccessTs: Date.now(),
      hits: 0,
    };

    ws.files.set(relPath, entry);
    ws.filesLower?.set(relPath.toLowerCase(), relPath);
    ws.fieldLenSums.pe += fieldLengths.pe;
    ws.fieldLenSums.sig += fieldLengths.sig;
    ws.fieldLenSums.body += fieldLengths.body;
    ws.fieldLenSums.doc += fieldLengths.doc;

    for (const [tok, tfRec] of fieldPostings.entries()) {
      let bucket = ws.tokenIndex.get(tok);
      if (!bucket) {
        bucket = new Set();
        ws.tokenIndex.set(tok, bucket);
      }
      bucket.add(relPath);

      let fpBucket = ws.fieldPostings.get(tok);
      if (!fpBucket) {
        fpBucket = new Map();
        ws.fieldPostings.set(tok, fpBucket);
      }
      fpBucket.set(relPath, tfRec);
    }

    if (trigrams) {
      for (const tri of trigrams) {
        let triBucket = ws.trigramIndex.get(tri);
        if (!triBucket) {
          triBucket = new Set();
          ws.trigramIndex.set(tri, triBucket);
        }
        triBucket.add(relPath);
      }
    }

    ws.totalBytes += approxRamBytes;
    this.totalCacheBytes += approxRamBytes;
    if (this.totalCacheBytes > this.budgetBytes) {
      this.evictToTarget(Math.floor(this.budgetBytes * 0.85), { skipWs: ws, skipRelPath: relPath });
    }
    ws.repoMapCache.clear();
    if (ws.symbolGraph && ws.files.size > 800) {
      if (!ws.symbolGraphDirty) ws.symbolGraphDirty = new Set();
      ws.symbolGraphDirty.add(relPath);
    } else {
      ws.symbolGraph = null;
      ws.symbolGraphDirty?.clear();
    }
    ws.localSymbolGraphCache?.clear();
    ws.docRefGraph = null;
    ws.archClusters = null;
    ws.simHashIndex?.delete(relPath);
    ws.csrIndex = null;
    ws.speculativeSkeletonCache?.delete(relPath);
    this.memoizer.invalidateFile(relPath);

    if (rebuildDeps) {
      if (depConfigChanged) {
        this.rebuildReverseDeps(ws);
        this._invalidateDepConfigCaches(ws, relPath);
      } else {
        this.linkFileDeps(ws, entry);
        if (!prev || prev.relPath !== relPath) {
          const isAddedGoImpl = relPath.endsWith('.go') && !relPath.endsWith('_test.go');
          const expectedGoTestRel = isAddedGoImpl
            ? this._resolveCanonicalRel(ws, `${relPath.slice(0, -3)}_test.go`)
            : '';
          for (const other of ws.files.values()) {
            if (other.relPath === relPath) continue;
            if (expectedGoTestRel && other.relPath === expectedGoTestRel) {
              this.linkFileDeps(ws, other);
              continue;
            }
            if (!other.imports || other.imports.length === 0) continue;
            const otherOpts = this._getResolveOptsForFile(ws, other.relPath);
            for (const spec of other.imports) {
              const targetRel = resolveImportRel(other.relPath, spec, ws.files, otherOpts);
              if (targetRel === relPath) {
                this.linkFileDeps(ws, other);
                break;
              }
            }
          }
        }
      }
    }
    return entry;
  }

  /**
   * Rebuilds in-memory reverse dependency adjacency map for O(1) Blast Radius queries.
   * @param {object} ws
   */
  rebuildReverseDeps(ws) {
    ws.reverseDeps.clear();
    ws.forwardDeps.clear();
    ws.repoMapCache.clear();
    ws.symbolGraph = null;
    ws.symbolGraphDirty?.clear();
    ws.localSymbolGraphCache?.clear();
    ws.docRefGraph = null;
    ws.archClusters = null;
    ws.goPkgMainFile = null;
    for (const entry of ws.files.values()) {
      this.linkFileDeps(ws, entry);
    }
  }

  /**
   * Purges any cached workspace entries now rejected by checkFileSecurity (e.g. after .agentignore/.rooignore edits).
   * @param {object} ws
   * @returns {number}
   */
  _purgeSecurityBlockedEntries(ws) {
    if (!ws || !ws.files || ws.files.size === 0) return 0;
    let removed = 0;
    for (const [entryRel, entry] of Array.from(ws.files.entries())) {
      const sec = checkFileSecurity({
        filePath: entry.absPath,
        workspaceRoot: ws.absRoot,
        toolName: 'ram_memory',
      });
      if (sec && sec.allow === false) {
        this.removeEntry(ws, entryRel, { rebuildDeps: false });
        removed += 1;
      }
    }
    if (removed > 0 && ws.files.size > 0) {
      this.rebuildReverseDeps(ws);
    }
    return removed;
  }

  /**
   * Starts incremental fs.watch on workspace so RAM stays synchronized with disk edits.
   * @param {object} ws
   */
  ensureWatcher(ws) {
    if (ws.watcher) return;
    const isEntryChanged = (prevEntry, nextEntry) => {
      if (!nextEntry) return false;
      if (!prevEntry) return true;
      return (
        prevEntry !== nextEntry ||
        prevEntry.relPath !== nextEntry.relPath ||
        prevEntry.mtimeMs !== nextEntry.mtimeMs ||
        prevEntry.sizeBytes !== nextEntry.sizeBytes ||
        prevEntry.sha1 !== nextEntry.sha1
      );
    };
    const removeRelAndPrefix = (targetRel) => {
      this.removeEntry(ws, targetRel);
      const cleanPrefix = targetRel.replace(/\/+$/, '');
      if (!cleanPrefix) return;
      const dirPrefix = `${cleanPrefix}/`;
      const dirPrefixLow = dirPrefix.toLowerCase();
      for (const k of Array.from(ws.files.keys())) {
        if (k.startsWith(dirPrefix) || (process.platform === 'win32' && k.toLowerCase().startsWith(dirPrefixLow))) {
          this.removeEntry(ws, k);
        }
      }
    };
    const pruneMissingUnderDir = (dirRel) => {
      const cleanPrefix = String(dirRel || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      const dirPrefix = cleanPrefix && cleanPrefix !== '.' ? `${cleanPrefix}/` : '';
      const dirPrefixLow = dirPrefix.toLowerCase();
      for (const k of Array.from(ws.files.keys())) {
        if (
          dirPrefix &&
          !k.startsWith(dirPrefix) &&
          !(process.platform === 'win32' && k.toLowerCase().startsWith(dirPrefixLow))
        ) {
          continue;
        }
        const entryFull = path.join(ws.absRoot, k);
        let kst = null;
        try {
          kst = fs.lstatSync(entryFull);
        } catch {}
        if (!kst || !kst.isFile()) {
          this.removeEntry(ws, k);
        }
      }
    };
    const upsertDirectorySubset = (dirFull, maxFiles = 256) => {
      const queue = [dirFull];
      const maxScanned = Math.max(maxFiles * 64, 16384);
      let processed = 0;
      let scanned = 0;
      while (queue.length > 0 && processed < maxFiles && scanned < maxScanned) {
        const cur = queue.pop();
        let ents;
        try {
          ents = fs.readdirSync(cur, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of ents) {
          if (processed >= maxFiles || scanned >= maxScanned) break;
          scanned += 1;
          const fullPath = path.join(cur, ent.name);
          if (ent.isDirectory()) {
            if (!isIgnoredDirName(ent.name)) queue.push(fullPath);
          } else if (ent.isFile()) {
            const lowerName = ent.name.toLowerCase();
            if (lowerName === '.agentignore' || lowerName === '.rooignore') {
              this._purgeSecurityBlockedEntries(ws);
              continue;
            }
            const prevEntry = this.resolveWorkspaceEntry(ws, fullPath);
            const entry = this.upsertFile(ws.absRoot, fullPath, { rebuildDeps: true });
            if (isEntryChanged(prevEntry, entry)) {
              processed += 1;
              if (this.onFileUpsert) {
                try {
                  this.onFileUpsert(ws.absRoot, entry);
                } catch {}
              }
            }
          } else {
            const childRel = toRelPath(ws.absRoot, fullPath);
            if (!isOutsideWorkspaceRel(childRel)) {
              if (this.resolveWorkspaceEntry(ws, childRel)) {
                this.removeEntry(ws, childRel);
              }
            }
          }
        }
      }
    };
    const onWatchEvent = (_eventType, filename) => {
      if (!filename) return;
      const rel = String(filename).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!rel || rel.split('/').some((seg) => isIgnoredDirName(seg))) return;

      const existingTimer = ws.watchTimers.get(rel);
      if (existingTimer) {
        clearTimeout(existingTimer);
        ws.watchTimers.delete(rel);
      } else if (ws.watchTimers.size >= 2048) {
        const oldestKey = ws.watchTimers.keys().next().value;
        if (oldestKey !== undefined) {
          clearTimeout(ws.watchTimers.get(oldestKey));
          ws.watchTimers.delete(oldestKey);
        }
      }
      const timer = setTimeout(() => {
        ws.watchTimers.delete(rel);
        if (this.workspaces.get(ws.wsKey) !== ws) return;
        const full = path.resolve(ws.absRoot, rel);
        if (fs.existsSync(full)) {
          let st = null;
          try {
            st = fs.lstatSync(full);
          } catch {}
          if (st?.isFile()) {
            const baseLower = path.posix.basename(rel).toLowerCase();
            if (baseLower === '.agentignore' || baseLower === '.rooignore') {
              this._purgeSecurityBlockedEntries(ws);
            } else {
              const prevEntry = this.resolveWorkspaceEntry(ws, full);
              const entry = this.upsertFile(ws.absRoot, full, { rebuildDeps: true });
              if (isEntryChanged(prevEntry, entry) && this.onFileUpsert) {
                try {
                  this.onFileUpsert(ws.absRoot, entry);
                } catch {}
              }
            }
          } else if (st?.isDirectory()) {
            if (this.resolveWorkspaceEntry(ws, rel)) {
              this.removeEntry(ws, rel);
            }
            upsertDirectorySubset(full, 256);
            pruneMissingUnderDir(rel);
          } else {
            removeRelAndPrefix(rel);
          }
        } else {
          removeRelAndPrefix(rel);
        }
        this.stats.watcherUpdates += 1;
      }, 120);
      if (typeof timer.unref === 'function') timer.unref();
      ws.watchTimers.set(rel, timer);
    };
    try {
      try {
        ws.watcher = fs.watch(ws.absRoot, { recursive: true }, onWatchEvent);
      } catch {
        ws.watcher = fs.watch(ws.absRoot, { recursive: false }, onWatchEvent);
      }
      ws.watcher.on('error', () => {
        this.errorStats.watcher += 1;
        try {
          ws.watcher?.close();
        } catch {}
        ws.watcher = null;
        if (ws.watchTimers) {
          for (const t of ws.watchTimers.values()) clearTimeout(t);
          ws.watchTimers.clear();
        }
      });
      if (typeof ws.watcher.unref === 'function') ws.watcher.unref();
    } catch {
      this.errorStats.watcher += 1;
    }
  }

  /**
   * Discovers matching indexable files in workspace without loading contents.
   * @param {object} ws
   * @param {number} [maxFiles=DEFAULT_MAX_FILES_PER_WS]
   * @returns {Map<string, { fullPath: string, ext: string }>}
   */
  _discoverWorkspaceFiles(ws, maxFiles = DEFAULT_MAX_FILES_PER_WS) {
    const queue = [ws.absRoot];
    const discovered = new Map();
    while (queue.length > 0 && discovered.size < maxFiles) {
      const dir = queue.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.isDirectory()) {
          if (!isIgnoredDirName(ent.name)) {
            queue.push(path.join(dir, ent.name));
          }
        } else if (ent.isFile()) {
          const fullPath = path.join(dir, ent.name);
          const relPath = toRelPath(ws.absRoot, fullPath);
          if (IGNORED_FILES.has(ent.name)) continue;
          const ext = path.extname(ent.name).toLowerCase();
          if (TEXT_EXTENSIONS.has(ext) || ent.name === 'Dockerfile' || ent.name === 'Makefile') {
            discovered.set(relPath, { fullPath, ext });
          }
          if (discovered.size >= maxFiles) break;
        }
      }
    }
    return discovered;
  }

  /**
   * Asynchronously discovers matching indexable files with cooperative event-loop yields (>=12ms)
   * so /health pings stay responsive during large workspace walks.
   * @param {object} ws
   * @param {number} [maxFiles=DEFAULT_MAX_FILES_PER_WS]
   * @param {(() => boolean)|null} [checkAbort=null]
   * @returns {Promise<Map<string, { fullPath: string, ext: string }>|null>}
   */
  async _discoverWorkspaceFilesAsync(ws, maxFiles = DEFAULT_MAX_FILES_PER_WS, checkAbort = null) {
    const yieldEventLoop = () => new Promise((r) => setImmediate(r));
    let lastYieldTs = Date.now();
    const queue = [ws.absRoot];
    const discovered = new Map();
    while (queue.length > 0 && discovered.size < maxFiles) {
      if (checkAbort && checkAbort()) return null;
      if (Date.now() - lastYieldTs >= 12) {
        await yieldEventLoop();
        lastYieldTs = Date.now();
        if (checkAbort && checkAbort()) return null;
      }
      const dir = queue.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (checkAbort && checkAbort()) return null;
      for (const ent of entries) {
        if (ent.isDirectory()) {
          if (!isIgnoredDirName(ent.name)) {
            queue.push(path.join(dir, ent.name));
          }
        } else if (ent.isFile()) {
          const fullPath = path.join(dir, ent.name);
          const relPath = toRelPath(ws.absRoot, fullPath);
          if (IGNORED_FILES.has(ent.name)) continue;
          const ext = path.extname(ent.name).toLowerCase();
          if (TEXT_EXTENSIONS.has(ext) || ent.name === 'Dockerfile' || ent.name === 'Makefile') {
            discovered.set(relPath, { fullPath, ext });
          }
          if (discovered.size >= maxFiles) break;
        }
      }
    }
    return discovered;
  }

  /**
   * Hydrates RepairKV and loads persisted SQLite AST metadata map for a workspace.
   * @param {object} ws
   * @returns {Map<string, object>}
   */
  _loadCachedAstMap(ws) {
    if (!this.sqliteKnowledgeEnabled || !this.knowledgeHub) return new Map();
    if (isEphemeralWorkspacePath(ws?.absRoot)) return new Map();
    try {
      this.knowledgeHub.hydrateRepairIndex(this.repairIndex, ws.absRoot);
      return this.knowledgeHub.loadAstMetaMap(ws.absRoot) || new Map();
    } catch {
      this.errorStats.sqlite += 1;
      return new Map();
    }
  }

  /**
   * Preloads all matching project files into RAM and optionally activates incremental watcher.
   * @param {string} rootDir
   * @param {{ maxFiles?: number, startWatcher?: boolean }} [options={}]
   * @returns {{ ok: boolean, workspace: string, filesLoaded: number, symbolsCount: number, usedMb: number, budgetMb: number, elapsedMs: number }}
   */
  warmWorkspace(rootDir, { maxFiles = DEFAULT_MAX_FILES_PER_WS, startWatcher = this.defaultStartWatcher } = {}) {
    const startMs = Date.now();
    const ws = this.getOrCreateWorkspace(rootDir);
    if (!ws) {
      return { ok: false, workspace: rootDir, filesLoaded: 0, symbolsCount: 0, usedMb: 0, budgetMb: this.budgetMb, elapsedMs: 0 };
    }

    const discovered = this._discoverWorkspaceFiles(ws, maxFiles);
    const skipAstSqlite = isEphemeralWorkspacePath(ws.absRoot);
    const cachedAstMap = skipAstSqlite ? new Map() : this._loadCachedAstMap(ws);
    const cpuCfg = loadCpuConfig();
    const newAstEntries = [];

    for (const [relPath, { fullPath, ext }] of discovered.entries()) {
      let stat = null;
      try {
        stat = fs.statSync(fullPath);
        if (!stat.isFile()) {
          this.removeEntry(ws, relPath, { rebuildDeps: false });
          continue;
        }
      } catch {
        this.removeEntry(ws, relPath, { rebuildDeps: false });
        continue;
      }
      if (!this.shouldIndexFile(relPath, stat.size)) {
        this.removeEntry(ws, relPath, { rebuildDeps: false });
        continue;
      }
      const secCheck = checkFileSecurity({ filePath: fullPath, workspaceRoot: ws.absRoot, toolName: 'ram_memory' });
      if (secCheck && secCheck.allow === false) {
        this.removeEntry(ws, relPath, { rebuildDeps: false });
        continue;
      }
      const prevKey = this._resolveCanonicalRel(ws, relPath);
      const prev = ws.files.get(prevKey);
      if (prev && prevKey === relPath && prev.mtimeMs === stat.mtimeMs && prev.sizeBytes === stat.size) {
        this._touchEntry(ws, prev);
        continue;
      }
      let buf = null;
      try {
        buf = fs.readFileSync(fullPath);
      } catch {
        continue;
      }
      if (isLikelyMinifiedAsset(buf, ext)) {
        if (prev) this.removeEntry(ws, prev.relPath, { rebuildDeps: false });
        continue;
      }
      let precomputedMeta = null;
      if (CODE_EXTENSIONS.has(ext)) {
        const sha1 = computeBufSha1(buf);
        const cached = cachedAstMap.get(relPath);
        const isStaleGoCache = ext === '.go' && cached && (!Array.isArray(cached.meta?.imports) || cached.meta.imports.length === 0) && buf.includes('import');
        if (cached && cached.sha1 === sha1 && cached.meta && !isStaleGoCache) {
          precomputedMeta = cached.meta;
        } else {
          try {
            precomputedMeta = extractFileAllMetadata(ext, buf.toString('utf8'));
            if (!skipAstSqlite && this.sqliteKnowledgeEnabled && this.knowledgeHub && precomputedMeta) {
              newAstEntries.push({
                relPath,
                sha1,
                symbolsWithRanges: precomputedMeta.symbolsWithRanges || [],
                imports: precomputedMeta.imports || [],
                exportedSymbols: precomputedMeta.exportedSymbols || [],
                semanticMeta: precomputedMeta.semanticMeta || {},
              });
            }
          } catch {
            this.errorStats.parse += 1;
          }
        }
      }
      this.upsertFile(ws.absRoot, fullPath, {
        rebuildDeps: false,
        precomputedMeta,
        preloadedBuf: buf,
        preloadedStat: stat,
        cpuCfg,
      });
    }

    if (!skipAstSqlite && newAstEntries.length > 0 && this.sqliteKnowledgeEnabled && this.knowledgeHub) {
      try {
        this.knowledgeHub.saveAstMetaBatch(ws.absRoot, newAstEntries);
      } catch {
        this.errorStats.sqlite += 1;
      }
    }

    // Prune files deleted or replaced by non-regular entries since last warm
    const discoveryTruncated = discovered.size >= maxFiles;
    for (const existingRel of Array.from(ws.files.keys())) {
      if (!discovered.has(existingRel)) {
        if (discoveryTruncated) {
          let keepFile = false;
          try {
            keepFile = fs.lstatSync(path.join(ws.absRoot, existingRel)).isFile();
          } catch {
            keepFile = false;
          }
          if (keepFile) continue;
        }
        this.removeEntry(ws, existingRel, { rebuildDeps: false });
      }
    }

    this.rebuildReverseDeps(ws);
    this.ensureCsrIndex(ws);
    if (startWatcher) {
      this.ensureWatcher(ws);
    }
    ws.warmedAt = Date.now();
    ws.partialLazyLoad = false;
    ws.warmSeq = (ws.warmSeq || 0) + 1;

    let symbolsCount = 0;
    for (const e of ws.files.values()) symbolsCount += e.symbols.length;

    return {
      ok: true,
      workspace: ws.absRoot,
      filesLoaded: ws.files.size,
      symbolsCount,
      trigramsIndexed: ws.trigramIndex.size,
      usedMb: Number((ws.totalBytes / (1024 * 1024)).toFixed(2)),
      budgetMb: this.budgetMb,
      elapsedMs: Date.now() - startMs,
    };
  }

  /**
   * Multi-core worker_threads warmWorkspace variant for cold / bulk file ingestion (25+ changed code files).
   */
  async warmWorkspaceAsync(rootDir, { maxFiles = DEFAULT_MAX_FILES_PER_WS, startWatcher = this.defaultStartWatcher } = {}) {
    const startMs = Date.now();
    const ws = this.getOrCreateWorkspace(rootDir);
    if (!ws) {
      return { ok: false, workspace: rootDir, filesLoaded: 0, symbolsCount: 0, usedMb: 0, budgetMb: this.budgetMb, elapsedMs: 0 };
    }
    ws._wantWatcherOnWarm = Boolean(ws._wantWatcherOnWarm || startWatcher);
    if (ws._warmAsyncPromise) {
      return ws._warmAsyncPromise;
    }

    const startEpoch = ws.epoch;
    const startWarmSeq = ws.warmSeq || 0;
    let warmSucceeded = false;
    const batchId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const yieldEventLoop = () => new Promise((r) => setImmediate(r));
    const isEvicted = () => this.workspaces.get(ws.wsKey) !== ws || ws.epoch !== startEpoch;
    const isSuperseded = () => (ws.warmSeq || 0) !== startWarmSeq;
    const buildEvictedResult = () => ({
      ok: false,
      evicted: true,
      workspace: ws.absRoot,
      filesLoaded: 0,
      symbolsCount: 0,
      usedMb: 0,
      budgetMb: this.budgetMb,
      elapsedMs: Date.now() - startMs,
    });
    const buildSupersededResult = (parallelParsedCount = 0) => {
      if (startWatcher || ws._wantWatcherOnWarm) {
        this.ensureWatcher(ws);
      }
      warmSucceeded = true;
      let symbolsCount = 0;
      for (const e of ws.files.values()) symbolsCount += e.symbols.length;
      return {
        ok: true,
        workspace: ws.absRoot,
        filesLoaded: ws.files.size,
        symbolsCount,
        trigramsIndexed: ws.trigramIndex.size,
        parallelParsedCount,
        usedMb: Number((ws.totalBytes / (1024 * 1024)).toFixed(2)),
        budgetMb: this.budgetMb,
        elapsedMs: Date.now() - startMs,
      };
    };

    const runPromise = (async () => {
      const discovered = await this._discoverWorkspaceFilesAsync(ws, maxFiles, () => isEvicted() || isSuperseded());
      if (isEvicted() || !discovered) {
        return isEvicted() ? buildEvictedResult() : buildSupersededResult(0);
      }
      if (isSuperseded()) {
        return buildSupersededResult(0);
      }
      const skipAstSqlite = isEphemeralWorkspacePath(ws.absRoot);
      const cachedAstMap = skipAstSqlite ? new Map() : this._loadCachedAstMap(ws);
      const cpuCfg = loadCpuConfig();

      let lastYieldTs = Date.now();
      const changedFiles = [];
      for (const [relPath, { fullPath, ext }] of discovered.entries()) {
        if (Date.now() - lastYieldTs >= 12) {
          await yieldEventLoop();
          lastYieldTs = Date.now();
          if (isEvicted()) return buildEvictedResult();
          if (isSuperseded()) return buildSupersededResult(0);
        }
        let stat;
        try {
          stat = fs.statSync(fullPath);
          if (!stat.isFile()) {
            this.removeEntry(ws, relPath, { rebuildDeps: false });
            continue;
          }
        } catch {
          this.removeEntry(ws, relPath, { rebuildDeps: false });
          continue;
        }
        if (!this.shouldIndexFile(relPath, stat.size)) {
          this.removeEntry(ws, relPath, { rebuildDeps: false });
          continue;
        }
        const secCheck = checkFileSecurity({ filePath: fullPath, workspaceRoot: ws.absRoot, toolName: 'ram_memory' });
        if (secCheck && secCheck.allow === false) {
          this.removeEntry(ws, relPath, { rebuildDeps: false });
          continue;
        }
        const prevKey = this._resolveCanonicalRel(ws, relPath);
        const prev = ws.files.get(prevKey);
        if (prev && prevKey === relPath && prev.mtimeMs === stat.mtimeMs && prev.sizeBytes === stat.size) {
          this._touchEntry(ws, prev);
          continue;
        }
        let buf;
        try {
          buf = fs.readFileSync(fullPath);
        } catch {
          continue;
        }
        if (isLikelyMinifiedAsset(buf, ext)) {
          if (prev) this.removeEntry(ws, prev.relPath, { rebuildDeps: false });
          continue;
        }
        changedFiles.push({ relPath, fullPath, ext, stat, buf });
      }

      const metaByRel = new Map();
      const changedByRel = new Map();
      for (const cf of changedFiles) {
        if (cf?.relPath) changedByRel.set(cf.relPath, cf);
      }

      const filteredBatch = [];
      const stageKeys = [];
      let parsed = [];
      try {
        for (const f of changedFiles) {
          if (!CODE_EXTENSIONS.has(f.ext) || f.stat.size > 1024 * 1024) continue;
          const sha1 = computeBufSha1(f.buf);
          f.sha1 = sha1;
          const cached = cachedAstMap.get(f.relPath);
          const isStaleGoCache = f.ext === '.go' && cached && (!Array.isArray(cached.meta?.imports) || cached.meta.imports.length === 0) && f.buf.includes('import');
          if (cached && cached.sha1 === sha1 && cached.meta && !isStaleGoCache) {
            metaByRel.set(f.relPath, cached.meta);
            continue;
          }
          const stageKey = `\0stage:${batchId}:${f.relPath}`;
          const stageSlice = ws.arena ? ws.arena.writeBuffer(stageKey, f.buf) : null;
          if (stageSlice) {
            stageKeys.push(stageKey);
            const item = {
              relPath: f.relPath,
              ext: f.ext,
              sab: stageSlice.sab,
              byteOffset: stageSlice.byteOffset,
              byteLength: stageSlice.byteLength,
            };
            if (!stageSlice.isShared) {
              item.text = f.buf.toString('utf8');
            }
            filteredBatch.push(item);
          } else {
            filteredBatch.push({ relPath: f.relPath, ext: f.ext, text: f.buf.toString('utf8') });
          }
        }

        if (filteredBatch.length > 0) {
          if (filteredBatch.some((p) => p.sab)) {
            this.sotaStats.zeroCopyBatches += 1;
          }
          const { runCpuBatch } = await import('./cpu-worker-pool.mjs');
          parsed = await runCpuBatch('parseMetadataBatch', filteredBatch, { minItemsForWorkers: 25 });
        }
      } finally {
        for (const sk of stageKeys) {
          ws.arena?.freeFile(sk);
        }
      }

      if (isEvicted()) {
        return buildEvictedResult();
      }

      if (isSuperseded()) {
        return buildSupersededResult(filteredBatch.length);
      }

      if (filteredBatch.length > 0) {
        const newAstEntries = [];
        for (const item of parsed || []) {
          if (item?.relPath && item?.meta) {
            metaByRel.set(item.relPath, item.meta);
            const fRec = changedByRel.get(item.relPath);
            if (!skipAstSqlite && fRec?.sha1) {
              newAstEntries.push({
                relPath: item.relPath,
                sha1: fRec.sha1,
                symbolsWithRanges: item.meta.symbolsWithRanges || [],
                imports: item.meta.imports || [],
                exportedSymbols: item.meta.exportedSymbols || [],
                semanticMeta: item.meta.semanticMeta || {},
              });
            }
          }
        }
        if (!skipAstSqlite && newAstEntries.length > 0 && this.sqliteKnowledgeEnabled && this.knowledgeHub) {
          try {
            this.knowledgeHub.saveAstMetaBatch(ws.absRoot, newAstEntries);
          } catch {
            this.errorStats.sqlite += 1;
          }
        }
      }

      if (isEvicted()) {
        return buildEvictedResult();
      }

      lastYieldTs = Date.now();
      for (const f of changedFiles) {
        if (Date.now() - lastYieldTs >= 12) {
          await yieldEventLoop();
          lastYieldTs = Date.now();
          if (isEvicted()) return buildEvictedResult();
          if (isSuperseded()) return buildSupersededResult(filteredBatch.length);
        }
        let liveStat = null;
        try {
          liveStat = fs.statSync(f.fullPath);
          if (!liveStat.isFile()) {
            this.removeEntry(ws, f.relPath, { rebuildDeps: false });
            continue;
          }
        } catch {
          this.removeEntry(ws, f.relPath, { rebuildDeps: false });
          continue;
        }
        const curKey = this._resolveCanonicalRel(ws, f.relPath);
        const cur = ws.files.get(curKey);
        if (cur && curKey === f.relPath && cur.mtimeMs === liveStat.mtimeMs && cur.sizeBytes === liveStat.size) continue;
        const unchangedSinceRead = liveStat.mtimeMs === f.stat.mtimeMs && liveStat.size === f.stat.size;
        this.upsertFile(ws.absRoot, f.fullPath, {
          rebuildDeps: false,
          precomputedMeta: unchangedSinceRead ? (metaByRel.get(f.relPath) || null) : null,
          preloadedBuf: unchangedSinceRead ? f.buf : null,
          preloadedStat: liveStat,
          cpuCfg,
        });
      }

      for (const existingRel of Array.from(ws.files.keys())) {
        if (Date.now() - lastYieldTs >= 12) {
          await yieldEventLoop();
          lastYieldTs = Date.now();
          if (isEvicted()) return buildEvictedResult();
          if (isSuperseded()) return buildSupersededResult(filteredBatch.length);
        }
        if (!discovered.has(existingRel)) {
          let isRegularFile = false;
          try {
            isRegularFile = fs.lstatSync(path.join(ws.absRoot, existingRel)).isFile();
          } catch {
            isRegularFile = false;
          }
          if (!isRegularFile) {
            this.removeEntry(ws, existingRel, { rebuildDeps: false });
          }
        }
      }

      this.rebuildReverseDeps(ws);
      this.ensureCsrIndex(ws);
      if (startWatcher || ws._wantWatcherOnWarm) {
        this.ensureWatcher(ws);
      }
      ws.warmedAt = Date.now();
      ws.partialLazyLoad = false;
      ws.warmSeq = (ws.warmSeq || 0) + 1;
      warmSucceeded = true;

      let symbolsCount = 0;
      for (const e of ws.files.values()) symbolsCount += e.symbols.length;

      return {
        ok: true,
        workspace: ws.absRoot,
        filesLoaded: ws.files.size,
        symbolsCount,
        trigramsIndexed: ws.trigramIndex.size,
        parallelParsedCount: filteredBatch.length,
        usedMb: Number((ws.totalBytes / (1024 * 1024)).toFixed(2)),
        budgetMb: this.budgetMb,
        elapsedMs: Date.now() - startMs,
      };
    })();

    ws._warmAsyncPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (ws._warmAsyncPromise === runPromise) {
        if (warmSucceeded && ws._wantWatcherOnWarm && !ws.watcher && this.workspaces.get(ws.wsKey) === ws && ws.epoch === startEpoch) {
          this.ensureWatcher(ws);
        }
        ws._warmAsyncPromise = null;
        ws._wantWatcherOnWarm = false;
      }
    }
  }

  /**
   * Lazily builds the compact Uint32Array CSR inverted index for a workspace.
   * @param {object} ws
   * @returns {CsrInvertedIndex|null}
   */
  ensureCsrIndex(ws) {
    if (!ws) return null;
    if (!ws.csrIndex) {
      const csr = new CsrInvertedIndex();
      csr.buildFromTokenMap(ws.files, ws.tokenIndex);
      ws.csrIndex = csr;
    }
    return ws.csrIndex;
  }

  /**
   * Ensures workspace is loaded in RAM (auto-warms once if cold).
   * @param {string} rootDir
   * @param {object} [options={}]
   * @returns {object|null}
   */
  ensureWarm(rootDir, options = {}) {
    const ws = this.getOrCreateWorkspace(rootDir);
    if (!ws) return null;
    if (ws.warmedAt === 0 && (ws.files.size === 0 || ws.partialLazyLoad)) {
      this.warmWorkspace(ws.absRoot, options);
    } else if ((options?.startWatcher ?? this.defaultStartWatcher) && !ws.watcher && ws.warmedAt > 0) {
      this.ensureWatcher(ws);
    }
    return ws;
  }

  /**
   * Searches project code & symbols strictly in RAM, returning compact line-numbered snippets.
   * @param {string} rootDir
   * @param {string} query
   * @param {{ maxResults?: number, contextLines?: number, fastMode?: boolean }} [options={}]
   */
  search(rootDir, query = '', options = {}) {
    return searchWorkspace(this, rootDir, query, options);
  }

  /**
   * Hybrid semantic + lexical search: uses GPU embeddings (qwen3-embedding:0.6b) + in-RAM Buffer slicing.
   * Falls back seamlessly to lexical RAM search when GPU/Ollama is disabled or unavailable.
   * @param {string} rootDir
   * @param {string} query
   * @param {{ maxResults?: number, contextLines?: number, reindexMissing?: boolean, maxForegroundIndexFiles?: number, blockingFullIndex?: boolean }} [options={}]
   */
  searchSemantic(rootDir, query = '', options = {}) {
    return searchWorkspaceSemantic(this, rootDir, query, options);
  }

  /**
   * Fast synchronous-in-RAM Hybrid RRF Gold Context builder combining BM25-IDF lexical hits
   * with already-computed warm Qwen3 vector hits (0ms extra Ollama roundtrip).
   * @param {string} rootDir
   * @param {string} query
   * @param {Array<{ file: string, score: number, startLine: number, endLine: number }>} warmSemanticHits
   * @param {{ maxResults?: number, contextLines?: number }} [options={}]
   */
  buildHybridGoldContext(rootDir, query = '', warmSemanticHits = [], options = {}) {
    return buildHybridGoldContextImpl(this, rootDir, query, warmSemanticHits, options);
  }

  /**
   * Resolves workspace containment, security check, and loads file entry from RAM (or disk on miss).
   * @param {string} rootDir
   * @param {string} filePath
   * @param {string} [toolName='ram_slice']
   * @returns {{ ok: boolean, ws?: object, entry?: object, formatted?: string }}
   */
  _resolveAndLoadEntry(rootDir, filePath, toolName = 'ram_slice') {
    const ws = this.getOrCreateWorkspace(rootDir);
    if (!ws || typeof filePath !== 'string' || !filePath) {
      return { ok: false, formatted: 'Invalid workspace or filePath.' };
    }

    const absTarget = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(ws.absRoot, filePath);
    const relPath = toRelPath(ws.absRoot, absTarget);
    if (isOutsideWorkspaceRel(relPath)) {
      return { ok: false, formatted: 'Access denied: filePath is outside the workspace boundary.' };
    }
    const realInfo = this._resolveSafeRealPathInWorkspace(ws, absTarget);
    if (!realInfo) {
      return { ok: false, formatted: 'Access denied: symlink target escapes the workspace boundary.' };
    }
    const secCheck = checkFileSecurity({ filePath: absTarget, workspaceRoot: ws.absRoot, toolName });
    const realSecCheck = realInfo.realTarget !== absTarget
      ? checkFileSecurity({ filePath: realInfo.realTarget, workspaceRoot: ws.absRoot, toolName })
      : { allow: true, reason: '' };
    if (!secCheck.allow) {
      return { ok: false, formatted: secCheck.reason || 'Access denied by Security Guard.' };
    }
    if (!realSecCheck.allow) {
      return { ok: false, formatted: realSecCheck.reason || 'Access denied by Security Guard.' };
    }
    const canonicalRel = this._resolveCanonicalRel(ws, relPath);
    let entry = ws.files.get(canonicalRel);
    if (!entry) {
      this.stats.misses += 1;
      const wasCold = ws.warmedAt === 0 && ws.files.size === 0;
      if (wasCold) ws.partialLazyLoad = true;
      entry = this.upsertFile(ws.absRoot, absTarget, { rebuildDeps: ws.warmedAt > 0 });
      if (!entry && wasCold && ws.files.size === 0) ws.partialLazyLoad = false;
    } else {
      this.stats.hits += 1;
    }

    if (!entry) {
      return { ok: false, formatted: `File not found or excluded: ${filePath}` };
    }

    this._touchEntry(ws, entry);
    entry.hits += 1;
    return { ok: true, ws, entry };
  }

  /**
   * Returns a LongCodeZip-style AST Knapsack skeleton of a cached file, keeping focus symbol/query blocks verbatim.
   * @param {string} rootDir
   * @param {string} filePath
   * @param {{ query?: string, symbol?: string, maxChars?: number }} [options={}]
   */
  skeletonize(rootDir, filePath, options = {}) {
    return skeletonizeFile(this, rootDir, filePath, options);
  }

  /**
   * Lazily builds and caches the doc/config/skill <-> code reference graph for a workspace.
   * @param {string} rootDir
   */
  getDocRefGraph(rootDir) {
    return getDocRefGraphImpl(this, rootDir);
  }

  /**
   * Computes deterministic architectural clusters (Weighted Label Propagation) and God Nodes in RAM.
   * @param {string} rootDir
   * @param {{ maxClusters?: number, maxGodNodes?: number }} [options={}]
   */
  getArchitectureClusters(rootDir, options = {}) {
    return getArchitectureClustersImpl(this, rootDir, options);
  }

  /**
   * Finds the shortest k-hop path between two symbols or files across AST calls, imports, and doc refs.
   * @param {string} rootDir
   * @param {string} from
   * @param {string} to
   * @param {{ maxDepth?: number, direction?: 'both'|'directed' }} [options={}]
   */
  findGraphPath(rootDir, from, to, options = {}) {
    return findGraphPathImpl(this, rootDir, from, to, options);
  }

  /**
   * Unified knowledge graph query endpoint backing the lazy `ram_graph_query` MCP tool.
   * @param {string} rootDir
   * @param {object} [options={}]
   */
  queryKnowledgeGraph(rootDir, options = {}) {
    return queryKnowledgeGraphImpl(this, rootDir, options);
  }

  _buildLocalNeighborhoodFiles(ws, seedRelFiles = [], maxFiles = 120) {
    return buildLocalNeighborhoodFiles(ws, seedRelFiles, maxFiles);
  }

  getSymbolEgoGraph(rootDir, symbolOrQuery, options = {}) {
    return getSymbolEgoGraphImpl(this, rootDir, symbolOrQuery, options);
  }

  /**
   * Resolves a RepoGraph 1-hop hint for matched search/context results + query.
   * @param {string} rootDir
   * @param {Array<{ file: string, startLine?: number, endLine?: number }>} results
   * @param {string} [query='']
   */
  getEgoGraphHintForResults(rootDir, results = [], query = '') {
    return getEgoGraphHintForResultsImpl(this, rootDir, results, query);
  }

  /**
   * Builds a compact 2-Hop contract strip (`callees` signatures without bodies + exact `callers` lines)
   * for the primary matched file/symbol in RAM.
   * @param {string} rootDir
   * @param {Array<{ file: string, startLine?: number, endLine?: number }>} [matchedResults=[]]
   */
  getTwoHopContractStrip(rootDir, matchedResults = []) {
    return getTwoHopContractStripImpl(this, rootDir, matchedResults);
  }

  /**
   * SWE-Pruner local branch skimmer: keeps function header, return tail, and query-relevant
   * code blocks verbatim while folding unrelated middle blocks.
   * @param {string} [codeText='']
   * @param {string} [query='']
   * @param {{ maxLines?: number }} [options={}]
   */
  skimCodeBlocksByQuery(codeText = '', query = '', options = {}) {
    return skimCodeBlocksByQueryImpl(this, codeText, query, options);
  }

  /**
   * Cross-Layer Seam Index: finds every occurrence of a config key, DOM ID, or IPC route
   * across JSON state, JS/TS modules, and HTML UI files straight from RAM.
   * @param {string} rootDir
   * @param {string} keyName
   */
  findCrossLayerSeams(rootDir, keyName = '') {
    return findCrossLayerSeamsImpl(this, rootDir, keyName);
  }

  /**
   * Returns either a variable data-flow slice, AST Knapsack skeleton, symbol+callGraph, or an exact line range directly from RAM.
   * @param {string} rootDir
   * @param {string} filePath
   * @param {{ symbol?: string, startLine?: number, endLine?: number, skeleton?: boolean, query?: string, maxChars?: number, callGraph?: boolean }} [options={}]
   */
  slice(rootDir, filePath, options = {}) {
    return sliceFile(this, rootDir, filePath, options);
  }

  /**
   * Builds a fast RepoMap straight from RAM without touching disk.
   * @param {string} rootDir
   * @param {number} [maxChars=12000]
   * @param {{ toon?: boolean }} [options={}]
   */
  getFastRepoMap(rootDir, maxChars = 12000, options = {}) {
    return getFastRepoMapImpl(this, rootDir, maxChars, options);
  }

  /**
   * Computes Blast Radius reverse dependents strictly from RAM.
   * @param {string} rootDir
   * @param {string} targetFilePath
   */
  getFastBlastRadius(rootDir, targetFilePath) {
    return getFastBlastRadiusImpl(this, rootDir, targetFilePath);
  }

  /**
   * Verifies import and semantic contracts in RAM without directory walks or cold disk reads.
   * @param {string} rootDir
   * @param {string} editedFilePath
   */
  verifyContractsInRam(rootDir, editedFilePath) {
    return verifyContractsInRamImpl(this, rootDir, editedFilePath);
  }

  /**
   * Checks ACON observation window memoization for an unchanged tool output.
   */
  checkObservationMemo(params) {
    return this.memoizer.checkMemo(params);
  }

  /**
   * Records a tool output observation in the ACON memoization LRU table.
   */
  recordObservationMemo(params) {
    return this.memoizer.recordMemo(params);
  }

  /**
   * Invalidates memoized observations touching a modified file path.
   */
  invalidateObservationFile(rootDir, filePath) {
    if (!filePath || typeof filePath !== 'string') return 0;
    const ws = this.getOrCreateWorkspace(rootDir);
    const relPath = ws
      ? toRelPath(ws.absRoot, path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(ws.absRoot, filePath))
      : String(filePath).replace(/\\/g, '/');
    return this.memoizer.invalidateFile(relPath);
  }

  /**
   * Archives deterministic pre-compaction facts for RepairKV post-compaction recall.
   */
  archiveCompactionFacts(params) {
    const res = this.repairIndex.archiveFacts(params);
    if (this.sqliteKnowledgeEnabled && this.knowledgeHub && params?.wsPath) {
      try {
        this.knowledgeHub.saveRepairKvBuckets(params.wsPath, this.repairIndex.buckets);
      } catch {
        this.errorStats.sqlite += 1;
      }
    }
    return res;
  }

  /**
   * Recalls relevant archived episodic facts after context compaction.
   */
  recallCompactionFacts(params) {
    if (this.sqliteKnowledgeEnabled && this.knowledgeHub && params?.wsPath) {
      try {
        this.knowledgeHub.hydrateRepairIndex(this.repairIndex, params.wsPath);
      } catch {
        this.errorStats.sqlite += 1;
      }
    }
    return this.repairIndex.recallFacts(params);
  }

  /**
   * Collects prioritized 1-hop (reverseDeps + imports), git co-change partners, and 2-hop
   * trajectory neighbors for a set of anchor relative paths (0 MB VRAM, pure CPU+RAM).
   * @param {object} ws
   * @param {string[]} anchorRels
   * @param {{ maxNeighbors?: number, includeCoChange?: boolean, coChangeFn?: Function|null }} [opts={}]
   * @returns {string[]}
   */
  _collectTrajectoryNeighbors(ws, anchorRels = [], { maxNeighbors = 6, includeCoChange = true, coChangeFn = null } = {}) {
    if (!ws || !Array.isArray(anchorRels) || anchorRels.length === 0) return [];
    const cap = Math.max(1, Math.min(12, Math.round(Number(maxNeighbors) || 6)));
    const anchorSet = new Set(anchorRels.filter(Boolean));
    const ordered = [];
    const seen = new Set(anchorSet);
    const pushIfValid = (rel) => {
      if (!rel || ordered.length >= cap) return;
      const canon = this._resolveCanonicalRel(ws, rel);
      if (!canon || seen.has(canon) || !ws.files.has(canon)) return;
      seen.add(canon);
      ordered.push(canon);
    };

    // 1. 1-hop reverseDeps + forwardDeps (imports)
    const hop1 = [];
    for (const anchor of anchorSet) {
      for (const rev of ws.reverseDeps?.get?.(anchor) || []) {
        pushIfValid(rev);
        if (ordered.length <= cap) hop1.push(rev);
        if (ordered.length >= cap) break;
      }
      if (ordered.length >= cap) break;
      for (const fwd of ws.forwardDeps?.get?.(anchor) || []) {
        pushIfValid(fwd);
        if (ordered.length <= cap) hop1.push(fwd);
        if (ordered.length >= cap) break;
      }
      if (ordered.length >= cap) break;
    }

    // 2. Implicit git co-change partners (with per-workspace backoff on git timeout to avoid blocking the daemon loop)
    if (includeCoChange && ordered.length < cap) {
      const hasCustomCoChangeFn = typeof coChangeFn === 'function';
      const fn = hasCustomCoChangeFn ? coChangeFn : queryCoChangePartners;
      const inBackoff = !hasCustomCoChangeFn && Date.now() < (ws.coChangeFailUntilTs || 0);
      const hasGit = !inBackoff && (hasCustomCoChangeFn || fs.existsSync(path.join(ws.absRoot, '.git')));
      if (hasGit) {
        for (const anchor of Array.from(anchorSet).slice(0, 3)) {
          if (ordered.length >= cap) break;
          try {
            const coRes = fn(ws.absRoot, anchor, { minConfidence: 0.5, minSupport: 2, topK: 3 });
            if (!hasCustomCoChangeFn) {
              if (coRes && coRes.ok === false) {
                ws.coChangeFailUntilTs = Date.now() + 60_000;
                break;
              }
              ws.coChangeFailUntilTs = 0;
            }
            for (const partner of coRes?.partners || []) {
              if (ordered.length >= cap) break;
              if (partner?.file) pushIfValid(partner.file);
            }
          } catch {
            if (!hasCustomCoChangeFn) {
              ws.coChangeFailUntilTs = Date.now() + 60_000;
              break;
            }
          }
        }
      }
    }

    // 3. 2-hop reverseDeps + forwardDeps from 1-hop neighbors
    if (ordered.length < cap) {
      for (const mid of hop1.slice(0, 8)) {
        if (ordered.length >= cap) break;
        const canonMid = this._resolveCanonicalRel(ws, mid);
        for (const rev2 of ws.reverseDeps?.get?.(canonMid) || []) {
          if (ordered.length >= cap) break;
          pushIfValid(rev2);
        }
        for (const fwd2 of ws.forwardDeps?.get?.(canonMid) || []) {
          if (ordered.length >= cap) break;
          pushIfValid(fwd2);
        }
      }
    }

    return ordered;
  }

  /**
   * Pre-warms Knapsack skeletons for candidate neighbor paths, skipping entries whose SHA-1 is already warm.
   * @param {object} ws
   * @param {string[]} depRels
   * @param {{ source?: string, maxChars?: number }} [opts={}]
   */
  _warmSkeletonCandidates(ws, depRels = [], { source = 'trajectory', maxChars = 3200 } = {}) {
    let warmed = 0;
    let cacheHits = 0;
    for (const depRel of depRels) {
      const depEntry = ws.files.get(depRel);
      if (!depEntry?.buf) continue;
      const sha1 = depEntry.sha1 || computeBufSha1(depEntry.buf);
      const cached = ws.speculativeSkeletonCache?.get(depRel);
      if (cached && cached.sha1 === sha1 && cached.maxChars === maxChars) {
        cacheHits += 1;
        continue;
      }
      const skelRes = foldCodeWithKnapsack(depEntry.buf.toString('utf8'), {
        query: '',
        focusSymbol: '',
        maxBudgetChars: maxChars,
        ext: depEntry.ext,
      });
      if (skelRes?.ok) {
        this._setSpeculativeSkeleton(ws, depRel, {
          sha1,
          maxChars,
          res: skelRes,
          ts: Date.now(),
          source,
        });
        warmed += 1;
      }
    }
    return { warmed, cacheHits };
  }

  /**
   * Wave 4: Schedules a debounced 50ms trajectory prefetch (0 MB VRAM, <= 18 MB skeleton cache)
   * warming up to 6 neighbor files across 1..2-hop reverseDeps, imports, and git co-change partners.
   * Triggered by `ram_slice`, `post-edit`, and idle `git diff` passes.
   */
  scheduleTrajectoryPrefetch(
    rootDir,
    anchorPaths = [],
    { source = 'ram_slice', maxNeighbors = 6, debounceMs = 50, includeCoChange = true, coChangeFn = null } = {}
  ) {
    const ws = this.getOrCreateWorkspace(rootDir);
    if (!ws) return { ok: false, scheduled: false, anchors: [] };

    const rawList = Array.isArray(anchorPaths) ? anchorPaths : [anchorPaths];
    const addedAnchors = [];
    for (const rawPath of rawList) {
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
      const absTarget = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(ws.absRoot, rawPath);
      const rel = toRelPath(ws.absRoot, absTarget);
      if (isOutsideWorkspaceRel(rel)) continue;
      const canon = this._resolveCanonicalRel(ws, rel);
      ws.trajectoryAnchorQueue.add(canon);
      addedAnchors.push(canon);
    }
    if (ws.trajectoryAnchorQueue.size === 0) {
      return { ok: false, scheduled: false, anchors: [] };
    }

    if (ws.trajectoryPrefetchTimer) {
      clearTimeout(ws.trajectoryPrefetchTimer);
      ws.trajectoryPrefetchTimer = null;
    }

    const waitMs = Math.max(5, Number(debounceMs) || 50);
    ws.trajectoryPrefetchTimer = setTimeout(() => {
      ws.trajectoryPrefetchTimer = null;
      if (!this.workspaces.has(ws.wsKey)) return;
      const anchors = Array.from(ws.trajectoryAnchorQueue);
      ws.trajectoryAnchorQueue.clear();
      if (anchors.length === 0) return;

      const t0 = performance.now();
      try {
        const neighbors = this._collectTrajectoryNeighbors(ws, anchors, {
          maxNeighbors,
          includeCoChange,
          coChangeFn,
        });
        if (neighbors.length > 0) {
          this._warmSkeletonCandidates(ws, neighbors, { source, maxChars: 3200 });
        }
        this.sotaStats.speculativePrefetches += 1;
        this.sotaStats.trajectoryPrefetches = (this.sotaStats.trajectoryPrefetches || 0) + 1;
        this.recordCompletedOp('speculative_prefetch', {
          target: `${source}:${anchors[0]}`,
          latencyMs: performance.now() - t0,
        });
      } catch {
        this.errorStats.prefetch += 1;
      }
    }, waitMs);

    if (typeof ws.trajectoryPrefetchTimer.unref === 'function') {
      ws.trajectoryPrefetchTimer.unref();
    }

    return { ok: true, scheduled: true, source, anchors: addedAnchors };
  }

  /**
   * Schedules a debounced 25ms speculative prefetch warming symbolGraph, simHashIndex,
   * and skeleton caches for up to 6 trajectory neighbors (1..2-hop reverseDeps, imports, co-change).
   */
  scheduleSpeculativePrefetch(rootDir, editedFilePath) {
    const ws = this.getOrCreateWorkspace(rootDir);
    if (!ws || typeof editedFilePath !== 'string' || !editedFilePath) {
      return { ok: false, scheduled: false };
    }

    const absEdited = path.isAbsolute(editedFilePath)
      ? path.resolve(editedFilePath)
      : path.resolve(ws.absRoot, editedFilePath);
    const relEdited = toRelPath(ws.absRoot, absEdited);

    if (ws.prefetchTimer) {
      clearTimeout(ws.prefetchTimer);
      ws.prefetchTimer = null;
    }

    ws.prefetchTimer = setTimeout(() => {
      ws.prefetchTimer = null;
      if (!this.workspaces.has(ws.wsKey)) return;
      const t0 = performance.now();

      try {
        // Guard against main-thread stalls on huge repos (>1500 files)
        if ((!ws.symbolGraph || ws.symbolGraphDirty?.size > 0) && ws.files.size > 0 && ws.files.size <= 1500) {
          ws.symbolGraph = buildSymbolCallGraph(ws.files);
          ws.symbolGraphDirty?.clear();
        }

        const canonicalEdited = this._resolveCanonicalRel(ws, relEdited);
        const editedEntry = ws.files.get(canonicalEdited);
        if (editedEntry) {
          if (!ws.simHashIndex && ws.files.size <= 1500) {
            ws.simHashIndex = buildWorkspaceSimHashIndex(ws.files);
          }
          if (ws.simHashIndex) {
            const hashes = computeFileSimHashes({
              relPath: canonicalEdited,
              ext: editedEntry.ext || path.extname(canonicalEdited).toLowerCase(),
              text: editedEntry.buf.toString('utf8'),
              symbols: editedEntry.symbols || null,
            });
            if (hashes.length > 0) {
              ws.simHashIndex.set(canonicalEdited, hashes);
            }
          }
        }

        const neighbors = this._collectTrajectoryNeighbors(ws, [canonicalEdited], {
          maxNeighbors: 6,
          includeCoChange: true,
        });
        this._warmSkeletonCandidates(ws, neighbors, { source: 'post_edit', maxChars: 3200 });

        this.sotaStats.speculativePrefetches += 1;
        this.recordCompletedOp('speculative_prefetch', {
          target: relEdited,
          latencyMs: performance.now() - t0,
        });
      } catch {
        this.errorStats.prefetch += 1;
      }
    }, 25);

    if (typeof ws.prefetchTimer.unref === 'function') {
      ws.prefetchTimer.unref();
    }

    return { ok: true, scheduled: true, target: relEdited };
  }

  /**
   * Builds a complete Zero-Turn Context Pack from RAM for an arbitrary user task prompt.
   * Adapts snippet density dynamically using SWE-Pruner phase detection (`explore | edit | debug`).
   * @param {string} rootDir
   * @param {string} prompt
   * @param {{ maxChars?: number, warmSemanticHits?: Array, phase?: string, faultText?: string, toon?: boolean, pinnedFiles?: string[] }} [options={}]
   */
  getContextPack(rootDir, prompt = '', options = {}) {
    return getContextPackImpl(this, rootDir, prompt, options);
  }

  /**
   * Pure in-RAM + CPU (<5ms, 0 VRAM, 0 Ollama calls) composer context lookup for Ghost Text autocomplete.
   * @param {string} rootDir
   * @param {string} [draft='']
   * @param {{ maxFiles?: number, maxSymbols?: number }} [options={}]
   */
  searchComposerContextFast(rootDir, draft = '', options = {}) {
    return searchComposerContextFastImpl(this, rootDir, draft, options);
  }

  /**
   * Builds a grounded, zero-pollution AST-RAG chat context pack for local GPU project chat.
   * @param {string} rootDir
   * @param {string} [query='']
   * @param {{ messages?: Array, maxChars?: number, warmSemanticHits?: Array, maxFiles?: number, focusFile?: string }} [options={}]
   */
  buildGroundedChatPack(rootDir, query = '', options = {}) {
    return buildGroundedChatPackImpl(this, rootDir, query, options);
  }

  /**
   * Resolves exact AST symbol definitions from warm RAM buffers (<1ms) for 2nd-hop RAG grounding.
   * @param {string} rootDir
   * @param {string[]} [symbolNames=[]]
   * @param {{ maxSlices?: number, maxLinesPerSlice?: number }} [options={}]
   * @returns {Array<{ file: string, startLine: number, endLine: number, symbol: string, snippetText: string }>}
   */
  findSymbolSlicesFast(rootDir, symbolNames = [], options = {}) {
    return findSymbolSlicesFastImpl(this, rootDir, symbolNames, options);
  }

  /**
   * Returns full live memory telemetry across all cached workspaces.
   * @param {{ skipFsProbe?: boolean }} [options={}]
   */
  getStats({ skipFsProbe = false } = {}) {
    const procMem = process.memoryUsage();
    const nowMs = Date.now();
    const workspaces = [];
    let arenaBytes = 0;
    let csrBytes = 0;
    for (const ws of Array.from(this.workspaces.values())) {
      const shouldProbeFs = !skipFsProbe || !ws._lastExistsCheckTs || (nowMs - ws._lastExistsCheckTs >= 15_000);
      if (shouldProbeFs) {
        ws._lastExistsCheckTs = nowMs;
        if (!fs.existsSync(ws.absRoot)) {
          this.evict(ws.absRoot);
          continue;
        }
      }
      let symbols = 0;
      for (const e of ws.files.values()) symbols += e.symbols.length;
      const wsArenaStats = ws.arena ? ws.arena.getStats() : null;
      const wsCsrStats = ws.csrIndex ? ws.csrIndex.getStats() : null;
      arenaBytes += wsArenaStats?.usedBytes || 0;
      csrBytes += wsCsrStats?.byteLength || 0;
      workspaces.push({
        workspace: ws.absRoot,
        files: ws.files.size,
        symbols,
        tokensIndexed: ws.tokenIndex.size,
        trigramsIndexed: ws.trigramIndex?.size || 0,
        cacheMb: Number((ws.totalBytes / (1024 * 1024)).toFixed(2)),
        watching: Boolean(ws.watcher),
        lastAccessIso: new Date(ws.lastAccessTs).toISOString(),
      });
    }
    const memoStats = this.memoizer.getStats();
    const repairStats = this.repairIndex.getStats();
    const sliceSavedTokens = Math.round((this.sotaStats.sliceSavedChars || 0) / 3.8);
    const nonSliceSavedTokens = memoStats.savedTokensEstimate + repairStats.savedTokensEstimate;
    const savedTokensEstimate = nonSliceSavedTokens + sliceSavedTokens;
    return {
      budgetMb: this.budgetMb,
      cacheUsedMb: Number((this.totalCacheBytes / (1024 * 1024)).toFixed(2)),
      processRssMb: Number((procMem.rss / (1024 * 1024)).toFixed(2)),
      processHeapUsedMb: Number((procMem.heapUsed / (1024 * 1024)).toFixed(2)),
      hitRatePercent: (this.stats.hits + this.stats.misses) > 0
        ? Math.round((this.stats.hits / (this.stats.hits + this.stats.misses)) * 100)
        : 100,
      ...this.stats,
      savedTokensEstimate,
      sotaNonSliceSavedTokens: nonSliceSavedTokens,
      sota: {
        arenaBytes,
        csrBytes,
        memoHits: memoStats.hits,
        repairRecalls: repairStats.recallsCount,
        speculativePrefetches: this.sotaStats.speculativePrefetches,
        zeroCopyBatches: this.sotaStats.zeroCopyBatches,
        nonSliceSavedTokens,
        savedTokensEstimate,
      },
      liveActivity: this.getLiveActivitySnapshot(),
      buckets: this.getBucketMapSnapshot(RAM_DEFAULT_BUCKET_COUNT),
      recentOps: this.activity.recentOps.map((r) => ({ ...r })),
      workspaces,
    };
  }

  /**
   * Releases all watchers and memory associated with cached workspaces.
   */
  close() {
    return this.evict('all');
  }

  /**
   * Releases timers, watchers, derived graphs, and large map buffers for a workspace
   * so pending libuv/watcher callbacks cannot retain file data in V8 heap.
   * @param {object} ws
   */
  _releaseWorkspaceResources(ws) {
    if (!ws) return;
    ws.epoch = (ws.epoch || 0) + 1;
    ws._warmAsyncPromise = null;
    ws._wantWatcherOnWarm = false;
    try { ws.watcher?.close(); } catch {}
    ws.watcher = null;
    if (ws.prefetchTimer) {
      clearTimeout(ws.prefetchTimer);
      ws.prefetchTimer = null;
    }
    if (ws.trajectoryPrefetchTimer) {
      clearTimeout(ws.trajectoryPrefetchTimer);
      ws.trajectoryPrefetchTimer = null;
    }
    ws.trajectoryAnchorQueue?.clear();
    if (ws.watchTimers) {
      for (const t of ws.watchTimers.values()) clearTimeout(t);
      ws.watchTimers.clear();
    }
    ws.symbolGraph = null;
    ws.symbolGraphDirty = null;
    ws.localSymbolGraphCache?.clear();
    ws.docRefGraph = null;
    ws.archClusters = null;
    ws.simHashIndex = null;
    ws.csrIndex = null;
    ws.goModulePrefix = null;
    ws.goPkgMainFile = null;
    ws.jsAliasMeta = undefined;
    if (ws.files) {
      for (const entry of ws.files.values()) {
        entry.arenaSlice = null;
        entry._fallbackBuf = null;
      }
      ws.files.clear();
    }
    ws.filesLower?.clear();
    ws.tokenIndex?.clear();
    ws.trigramIndex?.clear();
    ws.fieldPostings?.clear();
    ws.forwardDeps?.clear();
    ws.reverseDeps?.clear();
    ws.repoMapCache?.clear();
    ws.speculativeSkeletonCache?.clear();
    ws.speculativeSkeletonBytes = 0;
    ws.arena?.clear();
    ws.totalBytes = 0;
  }

  /**
   * Evicts one workspace or all cached workspaces and stops watchers.
   * @param {string} [target='all']
   */
  evict(target = 'all') {
    if (!target || target === 'all') {
      for (const ws of this.workspaces.values()) {
        this._releaseWorkspaceResources(ws);
      }
      this.workspaces.clear();
      this.memoizer?.entries?.clear();
      this.totalCacheBytes = 0;
      return { ok: true, evicted: 'all' };
    }
    const abs = path.resolve(target);
    const wsKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
    const ws = this.workspaces.get(wsKey);
    if (!ws) return { ok: false, evicted: abs, message: 'Workspace not in RAM' };
    const prevBytes = ws.totalBytes || 0;
    this._releaseWorkspaceResources(ws);
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prevBytes);
    this.workspaces.delete(wsKey);
    return { ok: true, evicted: abs };
  }
}
