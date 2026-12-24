#!/usr/bin/env node
/**
 * @file ram-memory-mcp.mjs
 * @description Persistent Stdio MCP Server + Localhost Loopback IPC Daemon for In-RAM Project Memory (adaptive up to 32 GB).
 * Zero external dependencies; exposes ram_search, ram_slice, ram_context_pack, ram_warm_workspace, ram_stats
 * and serves sub-millisecond RAM queries to hook-runner.mjs via 127.0.0.1.
 */

import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import * as nodeModule from 'node:module';
import os from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeMaxRamBudgetMb } from './hardware-profiler.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';
import { enrichMultiTurnChatQuery, RamMemoryEngine } from './ram-memory-engine.mjs';
import { isForegroundGpuLeaseActive, isLocalChatActive, loadGpuConfig } from './gpu/gpu-shared-state.mjs';
import { atomicWriteJsonSync, removePathWithRetry, safeReadJsonSync, updateJsonAtomicSync, withFileLockSync } from './safe-json.mjs';
import { getCpuPoolStats, getCpuStatusSnapshot, setCpuPoolDaemonMode, shutdownCpuPool } from './cpu-worker-pool.mjs';
import { canonicalizeJson } from './toon-formatter.mjs';
import { isEphemeralTestWorkspace } from './session-handoff.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';
import { checkFileSecurity, redactSecretsInText } from './security-guard.mjs';
import { executeRamBatchQuery } from './ram/ram-batch-query.mjs';
import {
  getLocalGpuMod,
  getMutationGuardMod,
  getRuntimeWiretapMod,
  peekLspBridgeMod,
} from './ram/ram-lazy-deps.mjs';
import { dispatchIpcRouteWithDeps } from './ram/ram-ipc-router.mjs';
import {
  MCP_TOOLS,
  executeMcpToolWithDeps,
  formatSemanticSearchHeader,
  validateLspTargetPath,
} from './ram/ram-mcp-tools.mjs';
import {
  capStructuredContent,
  listMcpAppResources,
  readMcpAppResource,
} from './ram/ram-mcp-apps.mjs';

export { MCP_TOOLS, formatSemanticSearchHeader, validateLspTargetPath };

const indexSingleFileVector = async (...a) => (await getLocalGpuMod()).indexSingleFileVector(...a);
const unloadModelsOnAppExit = async (...a) => (await getLocalGpuMod()).unloadModelsOnAppExit(...a);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const getCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
const STATE_FILE = join(PLUGIN_ROOT, 'router-state.json');
const getDaemonInfoFile = () => join(getCacheDir(), 'ram-daemon.json');
const SENTINEL_MODULE_PATH = join(__dirname, 'background-sentinel.mjs');
const MAX_HTTP_BODY_BYTES = 32 * 1024 * 1024;
const MAX_STDIO_BUFFER_BYTES = 32 * 1024 * 1024;
const PAYLOAD_TOO_LARGE = Symbol('PAYLOAD_TOO_LARGE');

try {
  if (!process.env.NODE_TEST_CONTEXT && process.env.TUNNEL_DISABLE_COMPILE_CACHE !== '1' && typeof nodeModule.enableCompileCache === 'function') {
    nodeModule.enableCompileCache(join(getCacheDir(), 'v8-compile-cache'));
  }
} catch {}

let loadedSentinel = null;
let sentinelImportPromise = null;
let lastSentinelFailAt = 0;

function ensureSentinelLoaded() {
  if (loadedSentinel) return Promise.resolve(loadedSentinel);
  if (sentinelImportPromise) return sentinelImportPromise;
  if (Date.now() - lastSentinelFailAt < 500) return Promise.resolve(null);
  if (!existsSync(SENTINEL_MODULE_PATH)) return Promise.resolve(null);
  sentinelImportPromise = import('./background-sentinel.mjs')
    .then((mod) => {
      loadedSentinel = mod?.sentinel || null;
      if (!loadedSentinel) lastSentinelFailAt = Date.now();
      return loadedSentinel;
    })
    .catch(() => {
      lastSentinelFailAt = Date.now();
      return null;
    })
    .finally(() => {
      sentinelImportPromise = null;
    });
  return sentinelImportPromise;
}

try {
  if (existsSync(SENTINEL_MODULE_PATH)) {
    ({ sentinel: loadedSentinel } = await import('./background-sentinel.mjs'));
  }
} catch {}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function loadRamSettings() {
  const activeStateFile =
    typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()
      ? path.resolve(process.env.TUNNEL_TEST_STATE_PATH.trim())
      : STATE_FILE;
  const rawSt = safeReadJsonSync(activeStateFile, () => ({}), { selfHeal: false });
  const st = rawSt && typeof rawSt === 'object' && !Array.isArray(rawSt) ? rawSt : {};
  const rawEnvProf = typeof process.env.TUNNEL_HOOK_PROFILE === 'string' ? process.env.TUNNEL_HOOK_PROFILE.trim().toLowerCase() : '';
  const rawStateProf = typeof st.hookProfile === 'string' ? st.hookProfile.trim().toLowerCase() : '';
  const effectiveProfile = (rawEnvProf === 'minimal' || rawEnvProf === 'standard' || rawEnvProf === 'strict')
    ? rawEnvProf
    : ((rawStateProf === 'minimal' || rawStateProf === 'standard' || rawStateProf === 'strict') ? rawStateProf : 'standard');
  const totalRamMb = Math.max(1024, Math.round(os.totalmem() / (1024 * 1024)));
  const maxRamMb = computeMaxRamBudgetMb(totalRamMb);
  const rawMb = Number(st.ramMaxBudgetMb) || Math.min(4096, maxRamMb);
  return {
    enabled: st.ramCacheEnabled !== false,
    budgetMb: Math.max(512, Math.min(maxRamMb, rawMb)),
    autoWarm: st.ramAutoWarmOnSessionStart !== false,
    ramSotaEngines: st.ramSotaEngines !== false,
    gpuWarmHostRamCache: st.gpuWarmHostRamCache !== false,
    lspBridgeEnabled: effectiveProfile === 'strict' ? true : st.lspBridgeEnabled !== false,
    sqliteKnowledgeEnabled: st.sqliteKnowledgeEnabled !== false,
    federatedWorkspaces: Array.isArray(st.federatedWorkspaces) ? st.federatedWorkspaces : [],
  };
}

const initialSettings = loadRamSettings();
const engine = new RamMemoryEngine({
  budgetMb: initialSettings.budgetMb,
  sqliteKnowledgeEnabled: initialSettings.sqliteKnowledgeEnabled,
  onFileUpsert: (wsAbsRoot, entry) => {
    try {
      const sentinel = loadedSentinel;
      if (sentinel) {
        sentinel?.notifyFileChanged?.(wsAbsRoot, entry?.relPath || '', engine);
      } else {
        void ensureSentinelLoaded().then((s) => {
          try { s?.notifyFileChanged?.(wsAbsRoot, entry?.relPath || '', engine); } catch {}
        });
      }
    } catch {}
    scheduleDebouncedFileReindex(wsAbsRoot, entry);
  },
});
const ipcToken = randomBytes(16).toString('hex');
const warmingWorkspaces = new Set();
const MAX_REGISTERED_WORKSPACES = 32;
const MAX_GPU_WARM_COOLDOWN = 64;
const registeredWorkspaces = new Map();
const gpuWarmCooldown = new Map();
const activeGpuWarmTimers = new Map();
const debouncedReindexTimers = new Map();
const activeAsyncJobChildren = new Set();
let daemonShuttingDown = false;
let activeChatIpcCount = 0;
let ipcPort = 0;
let ipcStartedAt = '';
let useContentLengthFraming = false;
let stdioClientWorkspace = '';
let latestActiveWorkspace = '';

function normWsKey(p) {
  try {
    const abs = path.resolve(String(p || '.'));
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  } catch {
    return String(p || '');
  }
}

function isWinDriveRelative(p = '') {
  return typeof p === 'string' && /^[A-Za-z]:(?![\\/])/.test(p.trim());
}

function normalizeWorkspacePathInput(raw = '') {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || isWinDriveRelative(trimmed)) return '';
  try {
    if (/^file:\/\//i.test(trimmed)) {
      const normalizedUri = `file://${trimmed.slice(7)}`;
      return path.resolve(fileURLToPath(normalizedUri));
    }
    return path.resolve(trimmed);
  } catch {
    return '';
  }
}

function parseClientRootCandidate(raw) {
  const resolved = normalizeWorkspacePathInput(raw);
  if (!resolved) return '';
  try {
    return statSync(resolved).isDirectory() ? resolved : '';
  } catch {
    return '';
  }
}

export function isEphemeralOrScratchWorkspace(wsPath = '') {
  if (!wsPath || typeof wsPath !== 'string') return false;
  const norm = wsPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!norm) return false;
  return (
    norm.includes('/.gemini/antigravity/brain/') ||
    norm.endsWith('/.gemini/antigravity/brain') ||
    norm.includes('/.gemini/antigravity-ide/brain/') ||
    norm.endsWith('/.gemini/antigravity-ide/brain') ||
    norm.includes('/.gemini/antigravity-cli/brain/') ||
    norm.endsWith('/.gemini/antigravity-cli/brain') ||
    norm.includes('/browser_sandbox')
  );
}

export function extractClientRootFromInitialize(params = {}) {
  const opts = params && typeof params === 'object' ? params : {};
  const candidates = [];
  if (Array.isArray(opts.workspaceFolders)) {
    for (const wf of opts.workspaceFolders) {
      if (wf && typeof wf === 'object') {
        candidates.push(wf.uri, wf.path);
      }
    }
  }
  if (Array.isArray(opts.roots)) {
    for (const r of opts.roots) {
      if (r && typeof r === 'object') {
        candidates.push(r.uri, r.path);
      }
    }
  }
  candidates.push(opts.rootUri, opts.rootPath);
  for (const cand of candidates) {
    const resolved = parseClientRootCandidate(cand);
    if (resolved && !isEphemeralOrScratchWorkspace(resolved)) {
      stdioClientWorkspace = resolved;
      latestActiveWorkspace = resolved;
      registerDaemonWorkspace(resolved);
      return resolved;
    }
  }
  return '';
}

export function resetStdioClientWorkspaceForTest(ws = '') {
  const next = ws ? path.resolve(ws) : '';
  stdioClientWorkspace = next;
  latestActiveWorkspace = next;
}

export function resolveDefaultWorkspace(explicitWs, targetRelFile = '') {
  if (explicitWs && typeof explicitWs === 'string' && explicitWs.trim()) {
    const normalizedExplicit = normalizeWorkspacePathInput(explicitWs);
    if (normalizedExplicit) {
      return normalizedExplicit;
    }
  }
  const cwd = process.cwd();
  let primary = cwd;
  if (latestActiveWorkspace && existsSync(latestActiveWorkspace) && !isEphemeralOrScratchWorkspace(latestActiveWorkspace)) {
    primary = latestActiveWorkspace;
  } else if (stdioClientWorkspace && existsSync(stdioClientWorkspace) && !isEphemeralOrScratchWorkspace(stdioClientWorkspace)) {
    primary = stdioClientWorkspace;
  } else if ((normWsKey(cwd) === normWsKey(PLUGIN_ROOT) || isEphemeralOrScratchWorkspace(cwd)) && registeredWorkspaces.size > 0) {
    const pluginNorm = normWsKey(PLUGIN_ROOT);
    let latestUserWs = '';
    let latestAnyWs = '';
    for (const [k, absPath] of registeredWorkspaces.entries()) {
      if (isEphemeralOrScratchWorkspace(absPath) || isEphemeralTestWorkspace(absPath)) continue;
      latestAnyWs = absPath;
      if (k !== pluginNorm) latestUserWs = absPath;
    }
    if (latestUserWs) primary = latestUserWs;
    else if (latestAnyWs) primary = latestAnyWs;
  }

  if (
    targetRelFile &&
    typeof targetRelFile === 'string' &&
    targetRelFile.trim() &&
    !path.isAbsolute(targetRelFile) &&
    !isWinDriveRelative(targetRelFile)
  ) {
    const cleanRel = targetRelFile.trim();
    const primaryTarget = path.resolve(primary, cleanRel);
    const primaryRel = path.relative(primary, primaryTarget);
    const existsInPrimary = !primaryRel.startsWith('..') && !path.isAbsolute(primaryRel) && existsSync(primaryTarget);
    if (!existsInPrimary && registeredWorkspaces.size > 0) {
      for (const candWs of Array.from(registeredWorkspaces.values()).reverse()) {
        if (isEphemeralOrScratchWorkspace(candWs)) continue;
        const candTarget = path.resolve(candWs, cleanRel);
        const candRel = path.relative(candWs, candTarget);
        if (!candRel.startsWith('..') && !path.isAbsolute(candRel) && existsSync(candTarget)) {
          return candWs;
        }
      }
    }
  }

  return primary;
}

function writeDaemonRegistration() {
  if (!ipcPort || daemonShuttingDown) return;
  try {
    const cacheDir = getCacheDir();
    const daemonInfoFile = getDaemonInfoFile();
    if (!existsSync(cacheDir)) {
      mkdirSync(cacheDir, { recursive: true });
    }
    const entry = {
      pid: process.pid,
      port: ipcPort,
      token: ipcToken,
      budgetMb: engine.budgetMb,
      startedAt: ipcStartedAt,
      workspaces: Array.from(registeredWorkspaces.values()),
    };
    updateJsonAtomicSync(daemonInfoFile, () => ({ instances: {} }), (cur) => {
      const prevInst = cur?.instances && typeof cur.instances === 'object' ? cur.instances : {};
      const nextInst = {};
      for (const [k, v] of Object.entries(prevInst)) {
        if (v && isPidAlive(v.pid)) {
          nextInst[k] = v;
        }
      }
      nextInst[String(process.pid)] = entry;
      return {
        ...entry,
        instances: nextInst,
      };
    });
    try {
      chmodSync(daemonInfoFile, 0o600);
    } catch {}
  } catch {}
}

export function registerDaemonWorkspace(wsRoot, options = {}) {
  if (!wsRoot || typeof wsRoot !== 'string') return;
  try {
    const abs = path.resolve(wsRoot);
    let isDir = false;
    try {
      isDir = statSync(abs).isDirectory();
    } catch {}
    if (!isDir || isEphemeralOrScratchWorkspace(abs) || (isEphemeralTestWorkspace(abs) && options?.allowEphemeralTest !== true)) return;
    const makeActive = options?.makeActive !== false;
    const norm = normWsKey(abs);
    const prevLastKey = registeredWorkspaces.size > 0 ? Array.from(registeredWorkspaces.keys()).pop() : '';
    if (registeredWorkspaces.has(norm)) {
      if (makeActive) {
        // Refresh recency order in Map and persist if LRU tail changed
        registeredWorkspaces.delete(norm);
        registeredWorkspaces.set(norm, abs);
        if (prevLastKey !== norm) {
          writeDaemonRegistration();
        }
      }
    } else {
      if (makeActive) {
        registeredWorkspaces.set(norm, abs);
      } else {
        const prevEntries = Array.from(registeredWorkspaces.entries());
        registeredWorkspaces.clear();
        registeredWorkspaces.set(norm, abs);
        for (const [k, v] of prevEntries) {
          registeredWorkspaces.set(k, v);
        }
      }
      while (registeredWorkspaces.size > MAX_REGISTERED_WORKSPACES) {
        let evictKey = undefined;
        for (const k of registeredWorkspaces.keys()) {
          if (k !== norm) {
            evictKey = k;
            break;
          }
        }
        if (evictKey === undefined) break;
        registeredWorkspaces.delete(evictKey);
      }
      writeDaemonRegistration();
    }
    if (makeActive && !isEphemeralTestWorkspace(abs)) {
      latestActiveWorkspace = abs;
    }
  } catch {}
}

export function getRegisteredWorkspacesSnapshotForTest() {
  return {
    workspaces: Array.from(registeredWorkspaces.values()),
    activeWorkspace: latestActiveWorkspace,
  };
}

function pruneEvictedWorkspacesState(target = 'all') {
  const isAll = !target || target === 'all';
  let changed = false;
  if (isAll) {
    if (registeredWorkspaces.size > 0) changed = true;
    registeredWorkspaces.clear();
    gpuWarmCooldown.clear();
    if (latestActiveWorkspace) {
      latestActiveWorkspace = '';
      changed = true;
    }
    for (const t of debouncedReindexTimers.values()) {
      try { clearTimeout(t); } catch {}
    }
    debouncedReindexTimers.clear();
    for (const t of activeGpuWarmTimers.keys()) {
      try { clearTimeout(t); } catch {}
    }
    activeGpuWarmTimers.clear();
  } else {
    const wsKey = normWsKey(target);
    if (registeredWorkspaces.delete(wsKey)) changed = true;
    gpuWarmCooldown.delete(wsKey);
    if (latestActiveWorkspace && normWsKey(latestActiveWorkspace) === wsKey) {
      const remaining = Array.from(registeredWorkspaces.values());
      latestActiveWorkspace = remaining.length > 0 ? remaining[remaining.length - 1] : '';
      changed = true;
    }
    const prefix = `${wsKey}::`;
    for (const [k, t] of Array.from(debouncedReindexTimers.entries())) {
      if (k.startsWith(prefix)) {
        try { clearTimeout(t); } catch {}
        debouncedReindexTimers.delete(k);
      }
    }
    for (const [t, timerWsKey] of Array.from(activeGpuWarmTimers.entries())) {
      if (timerWsKey === wsKey) {
        try { clearTimeout(t); } catch {}
        activeGpuWarmTimers.delete(t);
      }
    }
  }
  if (changed && ipcPort > 0 && !daemonShuttingDown) {
    writeDaemonRegistration();
  }
}

export function getDaemonTimersCountForTest() {
  return {
    gpuWarmTimers: activeGpuWarmTimers.size,
    debouncedReindexTimers: debouncedReindexTimers.size,
    asyncJobChildren: activeAsyncJobChildren.size,
  };
}

function refreshBudgetFromState() {
  const st = loadRamSettings();
  engine.sqliteKnowledgeEnabled = st.sqliteKnowledgeEnabled;
  if (
    !st.enabled &&
    (engine.workspaces.size > 0 ||
      registeredWorkspaces.size > 0 ||
      activeGpuWarmTimers.size > 0 ||
      debouncedReindexTimers.size > 0)
  ) {
    engine.evict('all');
    pruneEvictedWorkspacesState('all');
    if (ipcPort > 0) {
      writeDaemonRegistration();
    }
  }
  if (st.budgetMb !== engine.budgetMb) {
    engine.setBudgetMb(st.budgetMb);
    if (ipcPort > 0) {
      writeDaemonRegistration();
    }
  }
  return st;
}

const inFlightGpuWarm = new Map();

function warmWorkspaceVectorsOnce(absRoot, filesMap, { maxNewFiles = 300, includeSkills = false, ensureEmbed = false, priority = '', isBackground = false, signal = null } = {}) {
  const key = normWsKey(absRoot);
  if (inFlightGpuWarm.has(key)) {
    return inFlightGpuWarm.get(key);
  }
  const effectivePriority = priority || (isBackground ? 'background' : '');
  const p = (async () => {
    const { indexWorkspaceVectors, indexSkillVectors, ensureEmbedModelWarm } = await getLocalGpuMod();
    const vectorPromise = indexWorkspaceVectors(absRoot, filesMap, {
      maxNewFiles,
      ...(effectivePriority ? { priority: effectivePriority } : {}),
      ...(signal ? { signal } : {}),
    });
    if (includeSkills) {
      const [resWarm, skillIndex] = await Promise.all([
        vectorPromise,
        indexSkillVectors({
          wsAbsRoot: absRoot,
          ...(effectivePriority ? { priority: effectivePriority } : {}),
          ...(signal ? { signal } : {}),
        }).catch((err) => ({ ok: false, error: err?.message || 'skill index error' })),
      ]);
      if (ensureEmbed && resWarm?.ok && resWarm.cached) {
        await ensureEmbedModelWarm({
          minFreeVramMb: 1500,
          isBackground: Boolean(isBackground || effectivePriority === 'background'),
          ...(effectivePriority ? { priority: effectivePriority } : {}),
          ...(signal ? { signal } : {}),
        });
      }
      return { ...resWarm, skillIndex };
    }
    const resWarm = await vectorPromise;
    if (ensureEmbed && resWarm?.ok && resWarm.cached) {
      await ensureEmbedModelWarm({
        minFreeVramMb: 1500,
        isBackground: Boolean(isBackground || effectivePriority === 'background'),
        ...(effectivePriority ? { priority: effectivePriority } : {}),
        ...(signal ? { signal } : {}),
      });
    }
    return resWarm;
  })().finally(() => {
    if (inFlightGpuWarm.get(key) === p) {
      inFlightGpuWarm.delete(key);
    }
  });
  inFlightGpuWarm.set(key, p);
  return p;
}

const fallbackMemoMap = new Map();
const FALLBACK_MEMO_MAX = 600;
const fallbackRepairMap = new Map();
const FALLBACK_REPAIR_MAX = 120;

function normalizeRelForMemo(wsPath = '', filePath = '') {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  let rel = raw;
  try {
    if (wsPath) {
      const absRoot = path.resolve(String(wsPath));
      const absFile = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(absRoot, raw);
      const r = path.relative(absRoot, absFile);
      if (r && !r.startsWith('..') && !path.isAbsolute(r)) rel = r;
    }
  } catch {}
  const posix = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function fallbackCheckMemo({ convoId = 'default', epoch = 0, toolName = '', targetKey = '', currentSha1 = '', stepIdx = -1 } = {}) {
  const key = `${String(convoId || 'default')}|${Number(epoch || 0)}|${String(toolName || '')}|${String(targetKey || '')}`;
  const entry = fallbackMemoMap.get(key);
  if (!entry || entry.contentSha1 !== String(currentSha1 || '')) {
    return { hit: false, retryBypass: false };
  }
  const sIdx = Number.isFinite(Number(stepIdx)) ? Number(stepIdx) : -1;
  if ((sIdx >= 0 && entry.lastBypassCheckStep === sIdx) || (sIdx < 0 && Date.now() - (entry.lastHitTs || 0) < 1800)) {
    fallbackMemoMap.delete(key);
    return { hit: false, retryBypass: true };
  }
  entry.lastHitTs = Date.now();
  entry.lastBypassCheckStep = sIdx;
  fallbackMemoMap.delete(key);
  fallbackMemoMap.set(key, entry);
  return {
    hit: true,
    savedChars: entry.charLen,
    memoNotice: `⚡ [RAM Context Memo] Unchanged ${toolName} (${targetKey}) already in active context (sha1:${String(currentSha1).slice(0, 8)}). Re-call immediately if full raw dump is required.`,
  };
}

function fallbackRecordMemo({ convoId = 'default', epoch = 0, toolName = '', targetKey = '', contentSha1 = '', charLen = 0, stepIdx = -1, fileDeps = [] } = {}) {
  const key = `${String(convoId || 'default')}|${Number(epoch || 0)}|${String(toolName || '')}|${String(targetKey || '')}`;
  const sIdx = Number.isFinite(Number(stepIdx)) ? Number(stepIdx) : -1;
  fallbackMemoMap.delete(key);
  fallbackMemoMap.set(key, {
    contentSha1: String(contentSha1 || ''),
    stepIdx: sIdx,
    lastHitTs: 0,
    lastBypassCheckStep: -1,
    charLen: Math.max(0, Number(charLen || 0)),
    fileDeps: Array.isArray(fileDeps) ? fileDeps : [],
  });
  while (fallbackMemoMap.size > FALLBACK_MEMO_MAX) {
    const oldest = fallbackMemoMap.keys().next().value;
    if (oldest === undefined) break;
    fallbackMemoMap.delete(oldest);
  }
}

function fallbackInvalidateObservationFile(wsPath = '', filePath = '') {
  const normRel = normalizeRelForMemo(wsPath, filePath);
  if (!normRel) return;
  for (const [key, entry] of fallbackMemoMap.entries()) {
    const parts = key.split('|');
    let targetRaw = parts.slice(3).join('|').replace(/\\/g, '/');
    const cStart = /^[a-zA-Z]:\//.test(targetRaw) ? 3 : 0;
    const cIdx = targetRaw.indexOf(':', cStart);
    const hIdx = targetRaw.indexOf('#');
    const cut = cIdx !== -1 && hIdx !== -1 ? Math.min(cIdx, hIdx) : Math.max(cIdx, hIdx);
    if (cut > 0) targetRaw = targetRaw.slice(0, cut);
    const targetNorm = normalizeRelForMemo(wsPath, targetRaw);
    const touchesTarget = targetNorm === normRel || targetNorm.endsWith(`/${normRel}`);
    const touchesDep = Array.isArray(entry?.fileDeps) && entry.fileDeps.some((d) => {
      const dc = normalizeRelForMemo(wsPath, d);
      return dc === normRel || dc.endsWith(`/${normRel}`);
    });
    if (touchesTarget || touchesDep) {
      fallbackMemoMap.delete(key);
    }
  }
}

function normalizeRepairConvoId(convoId = 'default') {
  const raw = String(convoId || 'default').trim().replace(/^["'\s]+|["'\s]+$/g, '') || 'default';
  const stripped = raw.replace(/__[0-9a-f]{8}$/i, '') || 'default';
  return (stripped === '__proto__' || stripped === 'constructor' || stripped === 'prototype') ? 'default' : stripped;
}

function fallbackArchiveCompactionFacts({ convoId = 'default', wsPath = '', rawText = '', steps = [] } = {}) {
  const cid = normalizeRepairConvoId(convoId);
  const wsKey = wsPath ? normWsKey(wsPath) : '';
  const bucketKey = `${cid}|${wsKey}`;
  const prev = fallbackRepairMap.get(bucketKey) || [];
  const seen = new Set(prev.map((x) => x.text));
  const candidates = [];
  const textStr = typeof rawText === 'string' ? redactSecretsInText(rawText) : '';
  for (const line of textStr.split(/\r?\n/)) {
    const clean = line.replace(/^[-*#>\s]+/, '').trim();
    if (clean.length >= 6 && !/^```/.test(clean)) candidates.push(clean);
  }
  if (Array.isArray(steps)) {
    for (const st of steps) {
      const content = typeof st?.content === 'string' ? redactSecretsInText(st.content).trim() : '';
      if (content.length >= 8) candidates.push(content.slice(0, 180));
    }
  }
  const now = Date.now();
  for (const itemText of candidates) {
    if (seen.has(itemText)) continue;
    seen.add(itemText);
    prev.push({ text: itemText.slice(0, 220), lower: itemText.toLowerCase(), ts: now });
  }
  if (prev.length > FALLBACK_REPAIR_MAX) {
    prev.splice(0, prev.length - FALLBACK_REPAIR_MAX);
  }
  if (fallbackRepairMap.has(bucketKey)) fallbackRepairMap.delete(bucketKey);
  fallbackRepairMap.set(bucketKey, prev);
  while (fallbackRepairMap.size > 128) {
    const oldest = fallbackRepairMap.keys().next().value;
    if (oldest === undefined) break;
    fallbackRepairMap.delete(oldest);
  }
}

function fallbackRecallCompactionFacts({ convoId = 'default', wsPath = '', query = '', topK = 3 } = {}) {
  const cid = normalizeRepairConvoId(convoId);
  const wsKey = wsPath ? normWsKey(wsPath) : '';
  const exactBucket = fallbackRepairMap.get(`${cid}|${wsKey}`) || [];
  const genericBucket = wsKey ? (fallbackRepairMap.get(`${cid}|`) || []) : [];
  const pool = exactBucket.length > 0 ? [...exactBucket, ...genericBucket] : genericBucket;
  if (pool.length === 0) return { recalled: [], formattedHint: '' };

  const tokens = String(query || '').toLowerCase().match(/[a-zа-яё0-9_./-]{2,}/gi) || [];
  if (tokens.length === 0) return { recalled: [], formattedHint: '' };
  const uniqTokens = Array.from(new Set(tokens));
  const scored = [];
  for (let i = 0; i < pool.length; i++) {
    const item = pool[i];
    let score = 0;
    for (const tok of uniqTokens) {
      if (item.lower.includes(tok)) score += 1;
    }
    if (score > 0) scored.push({ item, score, idx: i });
  }
  if (scored.length === 0) return { recalled: [], formattedHint: '' };
  scored.sort((a, b) => (b.score - a.score) || (b.idx - a.idx));
  const top = scored.slice(0, Math.max(1, Number(topK || 3))).map((s) => s.item.text);
  const body = top.join(' | ');
  const formattedHint = `🔧 [RAM RepairKV Recall] ${body}`.slice(0, 550);
  return { recalled: top, formattedHint };
}

export function scheduleBackgroundGpuWarm(wsPath, delayMs = 200, { bypassCooldown = false, deps = null } = {}) {
  if (!wsPath || daemonShuttingDown) return;
  try {
    const loadSettingsFn = typeof deps?.loadRamSettings === 'function' ? deps.loadRamSettings : loadRamSettings;
    const loadGpuCfgFn = typeof deps?.loadGpuConfig === 'function' ? deps.loadGpuConfig : loadGpuConfig;
    const warmVectorsFn = typeof deps?.warmWorkspaceVectorsOnce === 'function' ? deps.warmWorkspaceVectorsOnce : warmWorkspaceVectorsOnce;
    const targetEngine = deps?.engine || engine;

    const st = loadSettingsFn();
    if (!st.enabled) return;
    const gpuCfg = loadGpuCfgFn();
    if (!gpuCfg.gpuEnabled) return;
    const absRoot = path.resolve(wsPath);
    const key = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
    const now = Date.now();
    const lastTs = gpuWarmCooldown.get(key) || 0;
    if (!bypassCooldown && (now - lastTs) < 120_000) return;
    if (gpuWarmCooldown.has(key)) gpuWarmCooldown.delete(key);
    gpuWarmCooldown.set(key, now);
    while (gpuWarmCooldown.size > MAX_GPU_WARM_COOLDOWN) {
      const oldestKey = gpuWarmCooldown.keys().next().value;
      if (oldestKey === undefined) break;
      gpuWarmCooldown.delete(oldestKey);
    }

    if (st.ramSotaEngines !== false && st.gpuWarmHostRamCache !== false) {
      const hostTimer = setTimeout(async () => {
        activeGpuWarmTimers.delete(hostTimer);
        if (daemonShuttingDown) return;
        try {
          const gpuMod = await getLocalGpuMod();
          if (typeof gpuMod?.warmGgufModelsInHostRam === 'function') {
            await gpuMod.warmGgufModelsInHostRam();
          }
        } catch {}
      }, 1800);
      if (typeof hostTimer?.unref === 'function') hostTimer.unref();
      activeGpuWarmTimers.set(hostTimer, key);
    }

    const timer = setTimeout(async () => {
      activeGpuWarmTimers.delete(timer);
      if (daemonShuttingDown || !registeredWorkspaces.has(key)) return;
      if (isForegroundGpuLeaseActive() || isLocalChatActive() || activeChatIpcCount > 0) return;
      try {
        const gpuMod = await getLocalGpuMod();
        const probeGpuFn = typeof deps?.probeNvidiaGpu === 'function' ? deps.probeNvidiaGpu : gpuMod.probeNvidiaGpu;
        const evalThermalFn = typeof deps?.evaluateGpuThermalAndLoadGuard === 'function'
          ? deps.evaluateGpuThermalAndLoadGuard
          : gpuMod.evaluateGpuThermalAndLoadGuard;
        const ensureOllamaFn = typeof deps?.ensureOllamaRunning === 'function' ? deps.ensureOllamaRunning : gpuMod.ensureOllamaRunning;
        const enforceVramFn = typeof deps?.enforceVramCapInOllama === 'function' ? deps.enforceVramCapInOllama : gpuMod.enforceVramCapInOllama;
        const indexSkillVectorsFn = typeof deps?.indexSkillVectors === 'function' ? deps.indexSkillVectors : gpuMod.indexSkillVectors;

        const hw = probeGpuFn();
        const bgGuard = evalThermalFn(hw, { isBackground: true });
        if (bgGuard.throttled) return;
        if (hw?.available && hw.freeMb < 1500) return;
        const ready = await ensureOllamaFn(gpuCfg);
        if (!ready?.ok || daemonShuttingDown) return;
        if (isForegroundGpuLeaseActive() || isLocalChatActive() || activeChatIpcCount > 0) return;
        await enforceVramFn({ cfgOverride: gpuCfg }).catch(() => {});
        if (!gpuCfg.gpuSemanticSearch || daemonShuttingDown) return;
        if (isForegroundGpuLeaseActive() || isLocalChatActive() || activeChatIpcCount > 0) return;
        await indexSkillVectorsFn({ wsAbsRoot: absRoot, cfgOverride: gpuCfg, priority: 'background' }).catch(() => {});
        if (daemonShuttingDown || !registeredWorkspaces.has(key) || !loadSettingsFn().enabled) return;
        if (isForegroundGpuLeaseActive() || isLocalChatActive() || activeChatIpcCount > 0) return;
        const warmRes = await targetEngine.warmWorkspaceAsync(absRoot);
        const ws = warmRes?.files
          ? warmRes
          : (warmRes?.ok ? targetEngine.getOrCreateWorkspace(absRoot) : null);
        if (ws && ws.files.size > 0 && !daemonShuttingDown) {
          if (isForegroundGpuLeaseActive() || isLocalChatActive() || activeChatIpcCount > 0) return;
          await warmVectorsFn(ws.absRoot, ws.files, {
            maxNewFiles: 180,
            ensureEmbed: true,
            priority: 'background',
            isBackground: true,
          });
        }
      } catch {}
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    activeGpuWarmTimers.set(timer, key);
  } catch {}
}

export function scheduleDebouncedFileReindex(wsAbsRoot, entry, targetEngine = engine, deferCount = 0, opts = null) {
  if (daemonShuttingDown || !wsAbsRoot || !entry?.relPath || !entry?.buf) return;
  try {
    const debounceMs = Number.isFinite(opts?.delayMs) && opts.delayMs >= 0 ? opts.delayMs : 1500;
    const deferDelayMs = Number.isFinite(opts?.deferDelayMs) && opts.deferDelayMs >= 0 ? opts.deferDelayMs : 2000;
    const loadSettingsFn = typeof opts?.loadRamSettings === 'function' ? opts.loadRamSettings : loadRamSettings;
    const indexSingleFileFn = typeof opts?.indexSingleFileVector === 'function' ? opts.indexSingleFileVector : indexSingleFileVector;
    const scheduleBgWarmFn = typeof opts?.scheduleBackgroundGpuWarm === 'function'
      ? opts.scheduleBackgroundGpuWarm
      : scheduleBackgroundGpuWarm;

    const wsKey = normWsKey(wsAbsRoot);
    const relPath = entry.relPath;
    const key = `${wsKey}::${relPath}`;
    const prev = debouncedReindexTimers.get(key);
    if (prev) {
      clearTimeout(prev);
      debouncedReindexTimers.delete(key);
    }

    const wsPrefix = `${wsKey}::`;
    const wsTimers = [];
    for (const [k, timerHandle] of debouncedReindexTimers.entries()) {
      if (k.startsWith(wsPrefix)) {
        wsTimers.push([k, timerHandle]);
      }
    }
    if (wsTimers.length >= 64) {
      for (const [k, timerHandle] of wsTimers) {
        try { clearTimeout(timerHandle); } catch {}
        debouncedReindexTimers.delete(k);
      }
      scheduleBgWarmFn(wsAbsRoot, 2500, { bypassCooldown: true });
      return;
    }

    const scheduleTick = (delayMs, attempt) => {
      if (daemonShuttingDown) return;
      const timer = setTimeout(async () => {
        debouncedReindexTimers.delete(key);
        if (daemonShuttingDown) return;
        try {
          if ((isLocalChatActive() || isForegroundGpuLeaseActive() || activeChatIpcCount > 0) && attempt < 4) {
            scheduleTick(deferDelayMs, attempt + 1);
            return;
          }
          if (!loadSettingsFn().enabled) return;
          let liveEntry = entry;
          if (targetEngine?.workspaces && typeof targetEngine.workspaces.get === 'function') {
            const ws = targetEngine.workspaces.get(wsKey);
            if (!ws || !ws.files || !ws.files.has(relPath)) return;
            liveEntry = ws.files.get(relPath);
          }
          if (!liveEntry?.buf) return;
          await indexSingleFileFn(wsAbsRoot, relPath, liveEntry.buf, { priority: 'background' });
        } catch {}
      }, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
      debouncedReindexTimers.set(key, timer);
    };

    scheduleTick(debounceMs, deferCount);
  } catch {}
}

function scheduleWarm(wsPath, targetEngine = engine) {
  if (!wsPath || typeof wsPath !== 'string') return;
  let absPath = '';
  try {
    absPath = path.resolve(wsPath);
  } catch {
    return;
  }
  const key = normWsKey(absPath);
  if (!key || warmingWorkspaces.has(key)) return;
  warmingWorkspaces.add(key);
  setImmediate(async () => {
    try {
      if (targetEngine === engine) {
        const st = refreshBudgetFromState();
        if (!st.enabled) return;
      }
      await targetEngine.warmWorkspaceAsync(absPath);
      scheduleBackgroundGpuWarm(absPath, 400);
    } catch (err) {
      process.stderr.write(`[ram-memory] warm error: ${err.message}\n`);
    } finally {
      warmingWorkspaces.delete(key);
    }
  });
}

// --- Localhost Loopback IPC Bridge for hook-runner.mjs & sidecar ---
function readHttpJson(req, res, signal = null) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        if (res && !res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large (max 32MB)' }));
        }
        try { req.destroy(); } catch {}
        finish(PAYLOAD_TOO_LARGE);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      try {
        const raw = chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
        const parsed = raw ? JSON.parse(raw) : {};
        finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        finish({});
      }
    };
    const onError = () => finish({});
    const onAborted = () => finish({});
    const onClose = () => {
      if (!req.complete) finish({});
    };
    const onSignalAbort = () => finish({});

    function cleanupListeners() {
      const offFn = typeof req.off === 'function' ? req.off.bind(req) : req.removeListener?.bind(req);
      if (offFn) {
        offFn('data', onData);
        offFn('end', onEnd);
        offFn('error', onError);
        offFn('aborted', onAborted);
        offFn('close', onClose);
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onSignalAbort); } catch {}
      }
      chunks.length = 0;
    }

    function finish(val) {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(val);
    }

    if (signal?.aborted) {
      finish({});
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.once('aborted', onAborted);
    req.once('close', onClose);
  });
}

function isValidIpcToken(provided) {
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(ipcToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function buildIpcRouterDeps() {
  return {
    engine,
    knowledgeHub,
    loadRamSettings,
    refreshBudgetFromState,
    registerDaemonWorkspace,
    resolveDefaultWorkspace,
    ensureSentinelLoaded,
    getLoadedSentinel: () => loadedSentinel,
    loadedSentinel,
    warmWorkspaceVectorsOnce,
    scheduleBackgroundGpuWarm,
    scheduleDebouncedFileReindex,
    scheduleWarm,
    fallbackCheckMemo,
    fallbackRecordMemo,
    fallbackInvalidateObservationFile,
    fallbackArchiveCompactionFacts,
    fallbackRecallCompactionFacts,
    fallbackRepairMap,
    getFallbackRepairMap: () => fallbackRepairMap,
    getRegisteredWorkspaces: () => registeredWorkspaces,
    incActiveChatIpcCount: () => { activeChatIpcCount += 1; },
    decActiveChatIpcCount: () => { activeChatIpcCount = Math.max(0, activeChatIpcCount - 1); },
    isEphemeralOrScratchWorkspace,
    isEphemeralTestWorkspace,
    normalizeWorkspacePathInput,
    isWinDriveRelative,
    getCpuStatusSnapshot,
    enrichMultiTurnChatQuery,
    checkFileSecurity,
    redactSecretsInText,
    validateLspTargetPath,
  };
}

export async function dispatchIpcRoute(method, url, body = {}, opts = {}) {
  return dispatchIpcRouteWithDeps(method, url, body, opts, buildIpcRouterDeps());
}

function isAllowedIpcLoopbackHostHeader(rawHost = '') {
  const hostStr = String(rawHost || '').trim();
  if (!hostStr) return true;
  let hostname = '';
  if (hostStr.startsWith('[')) {
    const closeIdx = hostStr.indexOf(']');
    if (closeIdx === -1) return false;
    hostname = hostStr.slice(0, closeIdx + 1).toLowerCase();
  } else {
    const parts = hostStr.split(':');
    if (parts.length > 2) return false;
    hostname = parts[0].toLowerCase();
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

function isAllowedIpcOriginHeader(rawOrigin = '') {
  const originStr = String(rawOrigin || '').trim();
  if (!originStr) return true;
  if (originStr.toLowerCase() === 'null') return false;
  try {
    const u = new URL(originStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export async function handleIpcHttpRequest(req, res, opts = {}) {
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  if (!isAllowedIpcLoopbackHostHeader(headers.host) || !isAllowedIpcOriginHeader(headers.origin)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Forbidden host or origin' }));
    return;
  }

  const rawContentLen = Number(headers['content-length']);
  if (Number.isFinite(rawContentLen) && rawContentLen > MAX_HTTP_BODY_BYTES) {
    res.writeHead(413, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Payload too large (max 32MB)' }));
    try { req.destroy?.(); } catch {}
    return;
  }

  if (!opts.skipAuth && !isValidIpcToken(headers['x-ram-token'])) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
    return;
  }

  const reqAbort = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded && !reqAbort.signal.aborted) {
      reqAbort.abort('ipc_client_disconnected');
    }
  };
  const onReqAborted = () => {
    if (!reqAbort.signal.aborted) {
      reqAbort.abort('ipc_req_aborted');
    }
  };
  if (typeof res.on === 'function') {
    res.on('close', onResClose);
  }
  if (typeof req.on === 'function') {
    req.on('aborted', onReqAborted);
  }
  const extSignal = opts.signal && typeof opts.signal.addEventListener === 'function' ? opts.signal : null;
  const onExtAbort = () => {
    if (!reqAbort.signal.aborted) reqAbort.abort(extSignal?.reason || 'external_abort');
  };
  if (extSignal) {
    if (extSignal.aborted) {
      onExtAbort();
    } else {
      extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
  }

  const sendJson = (code, data) => {
    if (reqAbort.signal.aborted || res.destroyed || res.headersSent) return;
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  try {
    let body = {};
    if (req.method === 'POST') {
      body = await readHttpJson(req, res, reqAbort.signal);
      if (body === PAYLOAD_TOO_LARGE || reqAbort.signal.aborted) return;
    }

    const out = await dispatchIpcRoute(req.method, req.url, body, { ...opts, signal: reqAbort.signal });
    return sendJson(out.status, out.body);
  } catch (err) {
    sendJson(500, { ok: false, error: err?.message || 'Internal IPC error' });
  } finally {
    if (typeof res.off === 'function') {
      res.off('close', onResClose);
    } else if (typeof res.removeListener === 'function') {
      res.removeListener('close', onResClose);
    }
    if (typeof req.off === 'function') {
      req.off('aborted', onReqAborted);
    } else if (typeof req.removeListener === 'function') {
      req.removeListener('aborted', onReqAborted);
    }
    if (extSignal) {
      try { extSignal.removeEventListener('abort', onExtAbort); } catch {}
    }
  }
}

export const ipcServer = http.createServer((req, res) => {
  Promise.resolve(handleIpcHttpRequest(req, res)).catch((err) => {
    try {
      if (!res.destroyed && !res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal IPC error' }));
      }
    } catch {}
  });
});

ipcServer.on('error', (err) => {
  ipcPort = 0;
  try {
    process.stderr.write(`[ram-memory-mcp] IPC server error (degraded to stdio-only): ${err?.code || err?.message || err}\n`);
  } catch {}
});

ipcServer.requestTimeout = 95000;

function startIpcServer() {
  if (daemonShuttingDown) return;
  setCpuPoolDaemonMode(true, { idleTimeoutMs: 300_000 });
  const cacheDir = getCacheDir();
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
  }
  ipcServer.listen(0, '127.0.0.1', () => {
    if (daemonShuttingDown) {
      try {
        ipcServer.closeAllConnections?.();
        ipcServer.close();
      } catch {}
      return;
    }
    const addr = ipcServer.address();
    if (addr && typeof addr === 'object') {
      ipcPort = addr.port;
      ipcStartedAt = new Date().toISOString();
      writeDaemonRegistration();
      try {
        const sentinel = loadedSentinel;
        if (sentinel) {
          sentinel?.startDaemonLoop?.(engine, { intervalMs: 5000 });
        } else {
          void ensureSentinelLoaded().then((s) => {
            if (daemonShuttingDown) return;
            try { s?.startDaemonLoop?.(engine, { intervalMs: 5000 }); } catch {}
          });
        }
      } catch {}
    }
  });
  ipcServer.unref();
}

function killAsyncJobChildTree(entry) {
  if (!entry?.child) return;
  const { child, platform = process.platform, killFn = process.kill, spawnFn = spawn } = entry;
  const isPosix = platform !== 'win32';
  const isRealChild = typeof child.spawnfile === 'string' || Array.isArray(child.spawnargs);
  const hasValidPid = Number.isInteger(child.pid) && child.pid > 0;
  const noopErr = () => {};
  try {
    if (platform === 'win32' && hasValidPid) {
      const killer = spawnFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      try { killer?.on?.('error', noopErr); } catch {}
      if (typeof killer?.unref === 'function') killer.unref();
    } else if (isPosix && Number.isInteger(child.pid) && child.pid > 1 && child.pid !== process.pid && child.pid !== process.ppid) {
      try {
        killFn(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    } else if (!isRealChild || hasValidPid) {
      child.kill('SIGKILL');
    }
  } catch {}
}

export function cleanupDaemonFile(daemonInfoFile = getDaemonInfoFile(), { lockMaxWaitMs } = {}) {
  daemonShuttingDown = true;
  for (const t of activeGpuWarmTimers.keys()) {
    try { clearTimeout(t); } catch {}
  }
  activeGpuWarmTimers.clear();
  for (const t of debouncedReindexTimers.values()) {
    try { clearTimeout(t); } catch {}
  }
  debouncedReindexTimers.clear();
  for (const entry of Array.from(activeAsyncJobChildren)) {
    activeAsyncJobChildren.delete(entry);
    killAsyncJobChildTree(entry);
  }
  try {
    loadedSentinel?.stopDaemonLoop?.();
  } catch {}
  try {
    setCpuPoolDaemonMode(false);
    const poolStats = getCpuPoolStats();
    if ((poolStats?.activeWorkers || 0) > 0 || (poolStats?.queuedJobs || 0) > 0) {
      void shutdownCpuPool().catch(() => {});
    }
  } catch {}
  let remainingLiveCount = 0;
  const targetFile = typeof daemonInfoFile === 'string' && daemonInfoFile.trim() ? daemonInfoFile : getDaemonInfoFile();
  try {
    if (existsSync(targetFile)) {
      withFileLockSync(
        targetFile,
        () => {
          if (!existsSync(targetFile)) return;
          const cur = safeReadJsonSync(targetFile, () => ({ instances: {} }), { selfHeal: false });
          const prevInst = cur?.instances && typeof cur.instances === 'object' ? cur.instances : {};
          const nextInst = {};
          for (const [k, v] of Object.entries(prevInst)) {
            if (k === String(process.pid)) continue;
            if (v && Number(v.pid) !== process.pid && isPidAlive(v.pid)) {
              nextInst[k] = v;
            }
          }
          const liveList = Object.values(nextInst);
          remainingLiveCount = liveList.length;
          if (liveList.length === 0) {
            const removed = removePathWithRetry(targetFile, { recursive: false });
            if (!removed && existsSync(targetFile)) {
              atomicWriteJsonSync(targetFile, { instances: {} });
            }
          } else {
            const primary = liveList[0];
            atomicWriteJsonSync(targetFile, { ...primary, instances: nextInst });
          }
        },
        {
          createDir: false,
          ...(Number.isFinite(Number(lockMaxWaitMs)) && Number(lockMaxWaitMs) > 0 ? { maxWaitMs: Number(lockMaxWaitMs) } : {}),
        }
      );
    }
  } catch {
    // AUD-074: on lock contention, read targetFile without lock and stay conservative (>= 1) so shared Ollama VRAM is not unloaded
    try {
      if (existsSync(targetFile)) {
        const cur = safeReadJsonSync(targetFile, () => null, { selfHeal: false });
        const foreignLivePids = new Set();
        const prevInst = cur?.instances && typeof cur.instances === 'object' ? cur.instances : {};
        for (const v of Object.values(prevInst)) {
          if (v && Number(v.pid) !== process.pid && isPidAlive(v.pid)) {
            foreignLivePids.add(Number(v.pid));
          }
        }
        if (cur && cur.pid && Number(cur.pid) !== process.pid && isPidAlive(cur.pid)) {
          foreignLivePids.add(Number(cur.pid));
        }
        remainingLiveCount = Math.max(foreignLivePids.size, 1);
      }
    } catch {
      remainingLiveCount = existsSync(targetFile) ? 1 : 0;
    }
  }
  try {
    engine.evict('all');
    ipcServer.closeAllConnections?.();
    ipcServer.close();
  } catch {}
  return { remainingLiveCount };
}

/**
 * Cleans up daemon registration and unloads Ollama VRAM when the last Antigravity MCP daemon exits.
 */
export async function handleMcpDaemonExit({
  cleanupFn = cleanupDaemonFile,
  unloadFn = unloadModelsOnAppExit,
  shutdownCpuPoolFn = shutdownCpuPool,
  sentinelRef = loadedSentinel,
  sentinelWaitMs = 600,
  timeoutMs = 1800,
  closeAgents = true,
} = {}) {
  if (cleanupFn === cleanupDaemonFile) {
    daemonShuttingDown = true;
  }
  // SEAM-009: stop and preempt BackgroundSentinel before closing SQLite or unloading Ollama VRAM
  try {
    sentinelRef?.stopDaemonLoop?.();
    sentinelRef?.preempt?.('daemon_shutdown');
    if (typeof sentinelRef?.waitForIdlePass === 'function') {
      await sentinelRef.waitForIdlePass(sentinelWaitMs);
    } else if (sentinelRef?._passLockChain && typeof sentinelRef._passLockChain.then === 'function') {
      let waitTimer = null;
      await Promise.race([
        sentinelRef._passLockChain.catch(() => {}),
        new Promise((r) => {
          waitTimer = setTimeout(r, Math.max(50, Number(sentinelWaitMs) || 600));
          if (typeof waitTimer.unref === 'function') waitTimer.unref();
        }),
      ]).finally(() => {
        if (waitTimer) clearTimeout(waitTimer);
      });
    }
  } catch {}
  const cleanupRes = cleanupFn() || { remainingLiveCount: 0 };
  // SEAM-008: always await shared shutdownCpuPool promise unconditionally regardless of synchronously cleared slots
  try {
    setCpuPoolDaemonMode(false);
    await shutdownCpuPoolFn();
  } catch {}
  try {
    await peekLspBridgeMod()?.lspBridge?.shutdownAll?.();
  } catch {}
  try {
    knowledgeHub.close();
  } catch {}
  const remaining = Math.max(0, Number(cleanupRes.remainingLiveCount) || 0);
  if (remaining > 0) {
    return {
      ok: true,
      skipped: true,
      reason: 'other_instances_alive',
      remainingLiveCount: remaining,
      unloaded: [],
    };
  }
  return await unloadFn({ timeoutMs, closeAgents });
}

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const ASYNC_JOB_MARKER = '__AMR_MCP_JOB_RESULT__:';

export function runMcpAsyncJobSubprocess(jobName, payload, overallTimeoutMs = 90_000, opts = {}) {
  const timeoutBudgetMs = Math.max(250, Math.min(180_000, Number(overallTimeoutMs) || 90_000));
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const spawnFn = typeof safeOpts.spawnFn === 'function' ? safeOpts.spawnFn : spawn;
  const platform = typeof safeOpts.platform === 'string' ? safeOpts.platform : process.platform;
  const killFn = typeof safeOpts.killFn === 'function' ? safeOpts.killFn : process.kill;
  const isPosix = platform !== 'win32';
  return new Promise((resolve) => {
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let killTimer = null;
    const child = spawnFn(process.execPath, [SELF_SCRIPT_PATH, '--mcp-async-job', jobName], {
      cwd: PLUGIN_ROOT,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(isPosix ? { detached: true } : {}),
    });
    const childEntry = { child, platform, killFn, spawnFn };
    activeAsyncJobChildren.add(childEntry);

    const noopErr = () => {};
    try { child.stdin?.on?.('error', noopErr); } catch {}
    try { child.stdout?.on?.('error', noopErr); } catch {}
    try { child.stderr?.on?.('error', noopErr); } catch {}

    const finish = (res) => {
      activeAsyncJobChildren.delete(childEntry);
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve(res);
    };

    killTimer = setTimeout(() => {
      activeAsyncJobChildren.delete(childEntry);
      killAsyncJobChildTree(childEntry);
      finish({
        ok: false,
        timedOut: true,
        error: `${jobName} exceeded overall timeout (${timeoutBudgetMs}ms)`,
      });
    }, timeoutBudgetMs);

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      if (stdoutBuf.length > 2 * 1024 * 1024) stdoutBuf = stdoutBuf.slice(-2 * 1024 * 1024);
    });
    child.stderr?.on('data', (chunk) => {
      stderrBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      if (stderrBuf.length > 64 * 1024) stderrBuf = stderrBuf.slice(-64 * 1024);
    });
    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || `Failed to spawn ${jobName} worker` });
    });
    child.on('close', (code) => {
      const idx = stdoutBuf.lastIndexOf(ASYNC_JOB_MARKER);
      if (idx !== -1) {
        const jsonPart = stdoutBuf.slice(idx + ASYNC_JOB_MARKER.length).trim().split(/\r?\n/)[0];
        try {
          const parsed = JSON.parse(jsonPart);
          if (parsed && typeof parsed === 'object') {
            finish(parsed);
            return;
          }
        } catch {}
      }
      finish({
        ok: false,
        error: stderrBuf.trim() || `${jobName} exited with code ${code ?? 'unknown'} without result`,
      });
    });

    try {
      child.stdin?.end(JSON.stringify(payload || {}));
    } catch {
      try { child.stdin?.destroy(); } catch {}
    }
  });
}

function sendRpcMessage(msg, stream = process.stdout) {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writable === false) {
    return false;
  }
  const json = JSON.stringify(msg);
  try {
    if (useContentLengthFraming) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      stream.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      stream.write(`${json}\n`);
    }
    return true;
  } catch {
    return false;
  }
}

export {
  sendRpcMessage,
};

function buildMcpToolDeps() {
  return {
    engine,
    knowledgeHub,
    loadRamSettings,
    refreshBudgetFromState,
    resolveDefaultWorkspace,
    registerDaemonWorkspace,
    pruneEvictedWorkspacesState,
    ensureSentinelLoaded,
    getLoadedSentinel: () => loadedSentinel,
    loadedSentinel,
    warmWorkspaceVectorsOnce,
    runMcpAsyncJobSubprocess,
    isEphemeralOrScratchWorkspace,
    isEphemeralTestWorkspace,
    canonicalizeJson,
    executeRamBatchQuery,
    checkFileSecurity,
    getCpuStatusSnapshot,
    getCacheDir,
    loadRawState: () => safeReadJsonSync(STATE_FILE, () => ({}), { selfHeal: false }),
  };
}

export async function executeMcpTool(name, args = {}, opts = {}) {
  return executeMcpToolWithDeps(name, args, opts, buildMcpToolDeps());
}

function dispatchRpcPayload(msg) {
  if (Array.isArray(msg)) {
    for (const item of msg) {
      handleJsonRpcRequest(item);
    }
    return;
  }
  handleJsonRpcRequest(msg);
}

function handleJsonRpcRequest(req) {
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;

  if (method === 'notifications/roots/list_changed') {
    if (params && typeof params === 'object') {
      extractClientRootFromInitialize(params);
    }
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    extractClientRootFromInitialize(params);
    const clientVer = params?.protocolVersion || '2024-11-05';
    return sendRpcMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientVer,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'antigravity-ram-memory', version: '1.0.0' },
      },
    });
  }

  if (method === 'ping') {
    return sendRpcMessage({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'resources/list') {
    return sendRpcMessage({
      jsonrpc: '2.0',
      id,
      result: { resources: listMcpAppResources() },
    });
  }

  if (method === 'resources/templates/list') {
    return sendRpcMessage({
      jsonrpc: '2.0',
      id,
      result: { resourceTemplates: [] },
    });
  }

  if (method === 'resources/read') {
    const res = readMcpAppResource(params?.uri);
    if (!res.ok) {
      return sendRpcMessage({
        jsonrpc: '2.0',
        id,
        error: { code: res.code || -32002, message: res.message || 'Resource not found' },
      });
    }
    return sendRpcMessage({
      jsonrpc: '2.0',
      id,
      result: { contents: res.contents },
    });
  }

  if (method === 'tools/list') {
    return sendRpcMessage({
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    });
  }

  if (method === 'tools/call') {
    const toolName = params?.name || '';
    const toolArgs = params?.arguments || {};
    executeMcpTool(toolName, toolArgs)
      .then((out) => {
        const rpcResult = {
          content: [{ type: 'text', text: out.text }],
          isError: Boolean(out.isError),
        };
        if (out && out.structuredContent && typeof out.structuredContent === 'object') {
          const capped = capStructuredContent(out.structuredContent);
          if (capped) rpcResult.structuredContent = capped;
        }
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: rpcResult,
        });
      })
      .catch((err) => {
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error executing ${toolName}: ${err.message}` }],
            isError: true,
          },
        });
      });
    return;
  }

  return sendRpcMessage({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

// --- Dual-mode Stdio Parser (supports newline-delimited JSON, JSON-RPC batches & Content-Length framing) ---
let inputBuf = Buffer.alloc(0);

export function feedStdioChunkForTest(chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf8');
  if (inputBuf.length + buf.length > MAX_STDIO_BUFFER_BYTES) {
    inputBuf = Buffer.alloc(0);
    return { ok: false, error: 'stdio_buffer_limit_exceeded' };
  }
  inputBuf = Buffer.concat([inputBuf, buf]);
  return drainInputBuffer();
}

export function resetStdioInputBufferForTest() {
  inputBuf = Buffer.alloc(0);
}

function drainInputBuffer() {
  while (inputBuf.length > 0) {
    if (inputBuf.length > MAX_STDIO_BUFFER_BYTES) {
      inputBuf = Buffer.alloc(0);
      return { ok: false, error: 'stdio_buffer_limit_exceeded' };
    }
    // Strip leading whitespace / tabs / newlines before checking framing
    let start = 0;
    while (
      start < inputBuf.length &&
      (inputBuf[start] === 9 || inputBuf[start] === 10 || inputBuf[start] === 13 || inputBuf[start] === 32)
    ) {
      start++;
    }
    if (start > 0) inputBuf = inputBuf.subarray(start);
    if (inputBuf.length === 0) break;

    if (inputBuf.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
      useContentLengthFraming = true;
      const crlfEnd = inputBuf.indexOf('\r\n\r\n');
      const lfEnd = inputBuf.indexOf('\n\n');
      let headerEnd = -1;
      let sepLen = 4;
      if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd <= lfEnd)) {
        headerEnd = crlfEnd;
        sepLen = 4;
      } else if (lfEnd !== -1) {
        headerEnd = lfEnd;
        sepLen = 2;
      }
      if (headerEnd === -1) {
        if (inputBuf.length > 16384) {
          inputBuf = Buffer.alloc(0);
          return { ok: false, error: 'stdio_header_limit_exceeded' };
        }
        break;
      }
      const headerStr = inputBuf.subarray(0, headerEnd).toString('ascii');
      const m = headerStr.match(/content-length:\s*(\d+)/i);
      if (!m) {
        inputBuf = inputBuf.subarray(headerEnd + sepLen);
        continue;
      }
      const len = Number(m[1]);
      if (!Number.isSafeInteger(len) || len < 0 || len > MAX_STDIO_BUFFER_BYTES) {
        inputBuf = Buffer.alloc(0);
        return { ok: false, error: 'stdio_content_length_exceeded' };
      }
      const msgStart = headerEnd + sepLen;
      if (inputBuf.length < msgStart + len) break;
      const bodyStr = inputBuf.subarray(msgStart, msgStart + len).toString('utf8');
      inputBuf = msgStart + len >= inputBuf.length ? Buffer.alloc(0) : inputBuf.subarray(msgStart + len);
      try {
        dispatchRpcPayload(JSON.parse(bodyStr));
      } catch {}
    } else {
      const nlIdx = inputBuf.indexOf(10);
      if (nlIdx === -1) {
        if (inputBuf.length > MAX_STDIO_BUFFER_BYTES) {
          inputBuf = Buffer.alloc(0);
          return { ok: false, error: 'stdio_line_limit_exceeded' };
        }
        break;
      }
      const lineStr = inputBuf.subarray(0, nlIdx).toString('utf8').trim();
      inputBuf = nlIdx + 1 >= inputBuf.length ? Buffer.alloc(0) : inputBuf.subarray(nlIdx + 1);
      if (!lineStr) continue;
      try {
        dispatchRpcPayload(JSON.parse(lineStr));
      } catch {}
    }
  }
  return { ok: true };
}

export function flushAsyncJobResult(out, { stream = process.stdout, exitFn = process.exit, exitCode = 0, guardMs = 5000 } = {}) {
  let exited = false;
  let guardTimer = null;
  const exitOnce = () => {
    if (exited) return;
    exited = true;
    if (guardTimer) clearTimeout(guardTimer);
    exitFn(exitCode);
  };
  guardTimer = setTimeout(exitOnce, Math.max(50, Number(guardMs) || 5000));
  if (typeof guardTimer.unref === 'function') guardTimer.unref();
  try { stream?.on?.('error', exitOnce); } catch {}
  try {
    const serialized = `\n${ASYNC_JOB_MARKER}${JSON.stringify(out)}\n`;
    if (stream && typeof stream.write === 'function') {
      stream.write(serialized, () => exitOnce());
    } else {
      exitOnce();
    }
  } catch {
    exitOnce();
  }
}

const isMainEntry = (() => {
  try {
    if (!process.argv[1]) return false;
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(process.argv[1]);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
})();

if (isMainEntry) {
  const asyncJobIdx = process.argv.indexOf('--mcp-async-job');
  if (asyncJobIdx !== -1 && process.argv[asyncJobIdx + 1]) {
    const jobName = process.argv[asyncJobIdx + 1];
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c || ''), 'utf8')));
    process.stdin.on('end', async () => {
      let out = { ok: false, error: `Unknown async job: ${jobName}` };
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const payload = raw ? JSON.parse(raw) : {};
        if (jobName === 'git_bisect_auto') {
          const { runAutomatedGitBisect } = await getRuntimeWiretapMod();
          out = runAutomatedGitBisect(payload);
        } else if (jobName === 'mutation_guard_check') {
          const { runSemanticMutationGuard } = await getMutationGuardMod();
          out = runSemanticMutationGuard(payload);
        }
      } catch (err) {
        out = { ok: false, error: err?.message || String(err) };
      }
      flushAsyncJobResult(out);
    });
    process.stdin.on('error', () => process.exit(1));
  } else {
    startIpcServer();

    let mcpShutdownPromise = null;
    const triggerMcpGracefulExit = (exitCode = 0) => {
      if (mcpShutdownPromise) return mcpShutdownPromise;
      mcpShutdownPromise = handleMcpDaemonExit()
        .catch(() => {})
        .finally(() => {
          process.exit(exitCode);
        });
      return mcpShutdownPromise;
    };

    process.stdout.on('error', (err) => {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
        void triggerMcpGracefulExit(0);
        return;
      }
      try {
        process.stderr.write(`[ram-memory-mcp] stdout error: ${err?.code || err?.message || err}\n`);
      } catch {}
    });
    process.stdin.on('error', () => void triggerMcpGracefulExit(0));
    process.on('uncaughtException', (err) => {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
        void triggerMcpGracefulExit(0);
        return;
      }
      try {
        process.stderr.write(`[ram-memory-mcp] uncaughtException: ${err?.stack || err?.message || err}\n`);
      } catch {}
      void triggerMcpGracefulExit(1);
    });
    process.on('unhandledRejection', (reason) => {
      const code = reason && typeof reason === 'object' ? reason.code : '';
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
        void triggerMcpGracefulExit(0);
        return;
      }
      try {
        process.stderr.write(`[ram-memory-mcp] unhandledRejection: ${reason?.stack || reason?.message || reason}\n`);
      } catch {}
    });

    process.stdin.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (inputBuf.length + buf.length > MAX_STDIO_BUFFER_BYTES) {
        inputBuf = Buffer.alloc(0);
        return;
      }
      inputBuf = Buffer.concat([inputBuf, buf]);
      drainInputBuffer();
    });

    process.stdin.on('end', () => void triggerMcpGracefulExit(0));
    process.stdin.on('close', () => void triggerMcpGracefulExit(0));
    process.on('SIGINT', () => void triggerMcpGracefulExit(0));
    process.on('SIGTERM', () => void triggerMcpGracefulExit(0));
    process.on('SIGHUP', () => void triggerMcpGracefulExit(0));
    process.on('SIGBREAK', () => void triggerMcpGracefulExit(0));
    process.once('exit', () => {
      try {
        loadedSentinel?.stopDaemonLoop?.();
      } catch {}
    });
  }
}
