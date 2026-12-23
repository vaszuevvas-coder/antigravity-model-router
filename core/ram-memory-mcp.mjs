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
import {
  acquireForegroundGpuLease,
  distillLocalFile,
  distillText,
  enforceVramCapInOllama,
  ensureEmbedModelWarm,
  ensureOllamaRunning,
  evaluateGpuThermalAndLoadGuard,
  getGpuStatusSnapshot,
  indexSingleFileVector,
  indexSkillVectors,
  indexWorkspaceVectors,
  isForegroundGpuLeaseActive,
  isLocalChatActive,
  loadGpuConfig,
  matchSkillsAi,
  peekWarmSemanticBundle,
  peekWarmSemanticSkills,
  peekWarmSemanticTargets,
  preemptBackgroundGpuWork,
  probeNvidiaGpu,
  runLocalProjectChat,
  unloadAllModels,
  unloadModelsOnAppExit,
  warmGgufModelsInHostRam,
} from './local-gpu-engine.mjs';
import * as localGpuNs from './local-gpu-engine.mjs';
import { atomicWriteJsonSync, removePathWithRetry, safeReadJsonSync, updateJsonAtomicSync, withFileLockSync } from './safe-json.mjs';
import { getCpuPoolStats, getCpuStatusSnapshot, setCpuPoolDaemonMode, shutdownCpuPool } from './cpu-worker-pool.mjs';
import { canonicalizeJson } from './toon-formatter.mjs';
import { lspBridge } from './lsp-bridge.mjs';
import { isEphemeralTestWorkspace } from './session-handoff.mjs';
import { buildProjectGraphPayload, buildFileSymbolGraphPayload, aggregateSemanticGraphHits } from './project-graph-builder.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';
import { runAutomatedGitBisect } from './runtime-wiretap.mjs';
import { runSemanticMutationGuard } from './cpu-mutation-guard.mjs';
import { checkFileSecurity, redactSecretsInText } from './security-guard.mjs';
import { executeRamBatchQuery } from './ram/ram-batch-query.mjs';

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
    const probeGpuFn = typeof deps?.probeNvidiaGpu === 'function' ? deps.probeNvidiaGpu : probeNvidiaGpu;
    const evalThermalFn = typeof deps?.evaluateGpuThermalAndLoadGuard === 'function'
      ? deps.evaluateGpuThermalAndLoadGuard
      : evaluateGpuThermalAndLoadGuard;
    const ensureOllamaFn = typeof deps?.ensureOllamaRunning === 'function' ? deps.ensureOllamaRunning : ensureOllamaRunning;
    const enforceVramFn = typeof deps?.enforceVramCapInOllama === 'function' ? deps.enforceVramCapInOllama : enforceVramCapInOllama;
    const indexSkillVectorsFn = typeof deps?.indexSkillVectors === 'function' ? deps.indexSkillVectors : indexSkillVectors;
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

    if (st.ramSotaEngines !== false && st.gpuWarmHostRamCache !== false && typeof localGpuNs?.warmGgufModelsInHostRam === 'function') {
      const hostTimer = setTimeout(() => {
        activeGpuWarmTimers.delete(hostTimer);
        if (daemonShuttingDown) return;
        localGpuNs.warmGgufModelsInHostRam().catch(() => {});
      }, 1800);
      if (typeof hostTimer?.unref === 'function') hostTimer.unref();
      activeGpuWarmTimers.set(hostTimer, key);
    }

    const timer = setTimeout(async () => {
      activeGpuWarmTimers.delete(timer);
      if (daemonShuttingDown || !registeredWorkspaces.has(key)) return;
      if (isForegroundGpuLeaseActive() || isLocalChatActive() || activeChatIpcCount > 0) return;
      try {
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

function finalizePreInvocationHint(baseHint = '', repairKvHint = '', sentinelAlert = '') {
  let hint = String(baseHint || '');
  if (repairKvHint) {
    const maxHintLen = 2100;
    if (!hint) {
      hint = repairKvHint.slice(0, 1800);
    } else if (hint.length + 1 + repairKvHint.length <= maxHintLen) {
      hint = `${hint}\n${repairKvHint}`;
    } else {
      const availBase = Math.max(600, maxHintLen - repairKvHint.length - 1);
      hint = `${hint.slice(0, availBase)}\n${repairKvHint.slice(0, maxHintLen - availBase - 1)}`;
    }
  }
  if (sentinelAlert) {
    const cleanAlert = String(sentinelAlert).trim().slice(0, 450);
    if (cleanAlert) {
      const maxTotal = 2400;
      if (!hint) {
        hint = cleanAlert;
      } else if (hint.length + 1 + cleanAlert.length <= maxTotal) {
        hint = `${hint}\n${cleanAlert}`;
      } else {
        const availBeforeAlert = Math.max(400, maxTotal - cleanAlert.length - 1);
        hint = `${hint.slice(0, availBeforeAlert)}\n${cleanAlert}`;
      }
    }
  }
  return hint;
}

export async function dispatchIpcRoute(method, url, body = {}, opts = {}) {
  const targetEngine = opts.engine || engine;
  const targetKnowledgeHub = opts.knowledgeHub || knowledgeHub;
  const st = opts.settings || refreshBudgetFromState();
  const sentinel = opts.sentinel !== undefined ? opts.sentinel : (loadedSentinel || await ensureSentinelLoaded());

  if (method === 'GET' && url === '/health') {
    let sentinelSnap = null;
    if (sentinel && typeof sentinel.getStatusSnapshot === 'function') {
      try {
        sentinelSnap = await sentinel.getStatusSnapshot(resolveDefaultWorkspace(''), targetEngine);
      } catch {
        sentinelSnap = null;
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        pid: process.pid,
        stats: targetEngine.getStats(),
        cpu: getCpuStatusSnapshot(),
        sentinel: sentinelSnap,
      },
    };
  }

  if ((method === 'GET' || method === 'POST') && (url === '/sentinel/status' || url.startsWith('/sentinel/status?'))) {
    let queryWs = '';
    if (url.includes('?')) {
      try {
        queryWs = new URL(url, 'http://127.0.0.1').searchParams.get('wsPath') || '';
      } catch {}
    }
    const wsPath = resolveDefaultWorkspace(body?.wsPath || queryWs);
    if (!sentinel || typeof sentinel.getStatusSnapshot !== 'function') {
      return { status: 200, body: { ok: false, error: 'Sentinel unavailable' } };
    }
    try {
      const snap = await sentinel.getStatusSnapshot(wsPath, targetEngine);
      return { status: 200, body: snap };
    } catch (err) {
      return { status: 200, body: { ok: false, error: err?.message || 'Sentinel status failed' } };
    }
  }

  if (method === 'POST' && url === '/sentinel/action') {
    const wsPath = resolveDefaultWorkspace(body?.wsPath);
    if (!sentinel || typeof sentinel.runAction !== 'function') {
      return { status: 200, body: { ok: false, error: 'Sentinel unavailable' } };
    }
    try {
      const res = await sentinel.runAction({ ...body, wsPath, ramEngine: targetEngine });
      return { status: 200, body: res };
    } catch (err) {
      return { status: 200, body: { ok: false, error: err?.message || 'Sentinel action failed' } };
    }
  }

  if (method === 'POST' && url === '/hook/session-start') {
    const wsPath = typeof body.wsPath === 'string' ? body.wsPath.trim() : '';
    const maxChars = Number(body.maxChars || 12000);
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false } };

    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.getOrCreateWorkspace(wsPath);
    if (ws && ws.files.size > 0 && !ws.partialLazyLoad) {
      scheduleBackgroundGpuWarm(wsPath, 250);
      const tMap0 = performance.now();
      const map = targetEngine.getFastRepoMap(wsPath, maxChars);
      targetEngine.recordCompletedOp?.('session_repomap', {
        target: path.basename(wsPath),
        latencyMs: performance.now() - tMap0,
      });
      return { status: 200, body: { ok: true, warm: true, repoMapMarkdown: map?.markdown || '', files: ws.files.size } };
    }
    if (st.autoWarm) scheduleWarm(wsPath, targetEngine);
    return { status: 200, body: { ok: true, warm: false, warming: true } };
  }

  if (method === 'POST' && url === '/warm') {
    const wsPath = resolveDefaultWorkspace(body?.wsPath);
    if (!st.enabled || !wsPath) {
      return { status: 200, body: { ok: false, error: !st.enabled ? 'RAM cache disabled' : 'Invalid workspace' } };
    }
    registerDaemonWorkspace(wsPath);
    refreshBudgetFromState();
    const warmRes = await targetEngine.warmWorkspaceAsync(wsPath);
    if (!warmRes?.ok) {
      return { status: 200, body: { ok: false, error: 'Failed to warm workspace', filesLoaded: 0, filesCached: 0 } };
    }
    scheduleBackgroundGpuWarm(wsPath, 400);
    return {
      status: 200,
      body: {
        ok: true,
        workspace: warmRes.workspace || wsPath,
        filesLoaded: Number(warmRes.filesLoaded || 0),
        filesCached: Number(warmRes.filesLoaded || 0),
        symbolsCount: Number(warmRes.symbolsCount || 0),
        usedMb: Number(warmRes.usedMb || 0),
      },
    };
  }

  if (method === 'POST' && url === '/hook/memo-check') {
    if (!st.enabled || st.ramSotaEngines === false) {
      return { status: 200, body: { ok: true, hit: false, retryBypass: false, disabled: true } };
    }
    const res = typeof targetEngine.checkObservationMemo === 'function'
      ? await targetEngine.checkObservationMemo(body || {})
      : fallbackCheckMemo(body || {});
    return { status: 200, body: { ok: true, ...(res || { hit: false, retryBypass: false }) } };
  }

  if (method === 'POST' && url === '/hook/memo-record') {
    if (!st.enabled || st.ramSotaEngines === false) {
      return { status: 200, body: { ok: true, skipped: true } };
    }
    if (typeof targetEngine.recordObservationMemo === 'function') {
      await targetEngine.recordObservationMemo(body || {});
    } else {
      fallbackRecordMemo(body || {});
    }
    return { status: 200, body: { ok: true } };
  }

  if (method === 'POST' && url === '/hook/compaction-archive') {
    if (!st.enabled || st.ramSotaEngines === false) {
      return { status: 200, body: { ok: true, archived: false, skipped: true } };
    }
    const archiveArgs = {
      convoId: body.convoId,
      wsPath: typeof body.wsPath === 'string' ? body.wsPath.trim() : '',
      rawText: body.rawText,
      steps: body.steps,
    };
    if (typeof targetEngine.archiveCompactionFacts === 'function') {
      await targetEngine.archiveCompactionFacts(archiveArgs);
    } else {
      fallbackArchiveCompactionFacts(archiveArgs);
      if (st.sqliteKnowledgeEnabled !== false && archiveArgs.wsPath) {
        try {
          targetKnowledgeHub.saveRepairKvBuckets(archiveArgs.wsPath, fallbackRepairMap);
        } catch {}
      }
    }
    return { status: 200, body: { ok: true, archived: true } };
  }

  if (method === 'POST' && url === '/graph/overview') {
    const wsPath = resolveDefaultWorkspace(typeof body.wsPath === 'string' ? body.wsPath : '');
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false } };
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWorkspace(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const res = targetEngine.queryKnowledgeGraph(wsPath, {
      mode: 'report',
      maxClusters: Number(body.maxClusters) || 8,
      maxGodNodes: Number(body.maxGodNodes) || 6,
      startWatcher: !isEphemeral,
    });
    return { status: 200, body: res };
  }

  if (method === 'POST' && url === '/graph/project-map') {
    const wsPath = resolveDefaultWorkspace(typeof body.wsPath === 'string' ? body.wsPath : '');
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false } };
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWorkspace(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const payload = buildProjectGraphPayload(targetEngine, wsPath, {
      focus: body.focus,
      depth: body.depth,
      maxNodes: body.maxNodes,
      includeTests: body.includeTests,
      includeDocs: body.includeDocs,
      ...(body.includeWorktrees !== undefined ? { includeWorktrees: Boolean(body.includeWorktrees) } : {}),
      startWatcher: !isEphemeral,
      source: 'ram_daemon',
    });
    return { status: 200, body: payload };
  }

  if (method === 'POST' && url === '/graph/path') {
    const wsPath = resolveDefaultWorkspace(typeof body.wsPath === 'string' ? body.wsPath : '');
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false, found: false } };
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWorkspace(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const maxDepth = Math.max(1, Math.min(8, Math.floor(Number(body.maxDepth) || 6)));
    const direction = body.direction === 'directed' ? 'directed' : 'both';
    const res = targetEngine.findGraphPath(wsPath, body.from || '', body.to || '', {
      maxDepth,
      direction,
      startWatcher: !isEphemeral,
    });
    return { status: 200, body: res };
  }

  if (method === 'POST' && url === '/graph/symbols') {
    const wsPath = resolveDefaultWorkspace(typeof body.wsPath === 'string' ? body.wsPath : '');
    if (!st.enabled || !wsPath || !body.file) {
      return { status: 200, body: { ok: false, isSymbolsView: true, nodes: [], edges: [] } };
    }
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWorkspace(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const payload = buildFileSymbolGraphPayload(targetEngine, wsPath, body.file, {
      startWatcher: !isEphemeral,
      maxExternal: body.maxExternal,
      source: 'ram_daemon',
    });
    return { status: 200, body: payload };
  }

  if (method === 'POST' && url === '/graph/semantic-search') {
    const wsPath = resolveDefaultWorkspace(typeof body.wsPath === 'string' ? body.wsPath : '');
    const query = String(body.query || '').trim();
    if (!st.enabled || !wsPath || query.length < 2) {
      return { status: 200, body: { ok: false, query, scoresByFile: {}, matches: [] } };
    }
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWorkspace(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const maxResults = Math.max(4, Math.min(30, Math.floor(Number(body.maxResults) || 14)));
    const semRes = await targetEngine.searchSemantic(wsPath, query, {
      maxResults,
      contextLines: 0,
      reindexMissing: false,
    });
    return { status: 200, body: aggregateSemanticGraphHits(semRes, query, 'ram_daemon') };
  }

  if (method === 'POST' && url === '/hook/pre-invocation') {
    const preLeaseMs = 3000;
    try {
      if (sentinel && typeof sentinel.preempt === 'function') {
        sentinel.preempt('pre_invocation', { leaseMs: preLeaseMs });
      } else {
        preemptBackgroundGpuWork('pre_invocation', { leaseMs: preLeaseMs });
      }
      acquireForegroundGpuLease(preLeaseMs, 'pre_invocation');
    } catch {}
    const wsPath = typeof body.wsPath === 'string' ? body.wsPath.trim() : '';
    const query = typeof body.query === 'string' ? body.query : '';
    const convoId = typeof body.convoId === 'string' && body.convoId.trim() ? body.convoId.trim() : 'default';
    const epoch = Number.isFinite(Number(body.epoch)) ? Number(body.epoch) : 0;
    if (!st.enabled || !wsPath || !query) return { status: 200, body: { ok: false } };

    let repairKvHint = '';
    if (st.ramSotaEngines !== false) {
      try {
        const recallRes = typeof targetEngine.recallCompactionFacts === 'function'
          ? await targetEngine.recallCompactionFacts({ convoId, wsPath, query, topK: 3, epoch })
          : fallbackRecallCompactionFacts({ convoId, wsPath, query, topK: 3 });
        if (recallRes?.formattedHint) {
          repairKvHint = String(recallRes.formattedHint).trim();
        }
      } catch {}
    }
    if (st.sqliteKnowledgeEnabled !== false) {
      try {
        const activeHub = opts.knowledgeHub || knowledgeHub;
        const vr = activeHub.matchVictoryRecipes(wsPath, query, { topK: 2 });
        if (vr?.formattedHint) {
          repairKvHint = repairKvHint
            ? `${repairKvHint}\n${vr.formattedHint}`
            : vr.formattedHint;
        }
      } catch {}
    }

    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.getOrCreateWorkspace(wsPath);

    let specHit = null;
    let sentinelAlert = '';
    let cardMatches = [];
    if (sentinel) {
      try {
        specHit = sentinel.consumeSpeculativeContext?.(wsPath, query) || null;
      } catch {}
      try {
        sentinelAlert = sentinel.formatSentinelAlertForPrompt?.(wsPath) || '';
      } catch {}
      try {
        cardMatches = sentinel.searchSymbolCardsLexical?.(wsPath, query, { topK: 4 }) || [];
      } catch {}
    }

    const mergeSymbolCards = (baseFiles = []) => {
      const merged = Array.isArray(baseFiles) ? [...baseFiles] : [];
      if (!Array.isArray(cardMatches) || cardMatches.length === 0) return merged;
      const absBase = ws?.absRoot || path.resolve(wsPath);
      const seen = new Set(
        merged.map((sf) => String(sf?.file || sf || '').replace(/\\/g, '/').trim()).filter(Boolean)
      );
      for (const cm of cardMatches) {
        const score = Number(cm?.score ?? 0);
        let rel = String(cm?.file || cm?.relPath || cm?.filePath || '').trim();
        if (rel && path.isAbsolute(rel)) {
          const r = path.relative(absBase, rel);
          if (r && !r.startsWith('..') && !path.isAbsolute(r)) rel = r;
        }
        rel = rel.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!rel || !(score > 0) || seen.has(rel)) continue;
        seen.add(rel);
        merged.push({
          file: rel,
          score: Number(Math.min(0.78, Math.max(0, score)).toFixed(4)),
          source: cm?.source || 'symbol_card',
          startLine: Number(cm?.startLine || cm?.line || 1) || 1,
          endLine: Number(cm?.endLine || (cm?.startLine ? Number(cm.startLine) + 35 : 45)) || 45,
        });
      }
      return merged;
    };

    if (specHit?.hit && specHit.goldContextHint) {
      const specSemanticFiles = mergeSymbolCards(Array.isArray(specHit.semanticFiles) ? specHit.semanticFiles : []);
      const specSemanticSkills = Array.isArray(specHit.semanticSkills) ? specHit.semanticSkills : [];
      const fastHint = finalizePreInvocationHint(specHit.goldContextHint, repairKvHint, sentinelAlert);
      let specTriage = specHit.semanticTriage || null;
      if (!specTriage && body.includeSemantic !== false && query.trim().length >= 10) {
        let triTimer = null;
        try {
          const triBundle = await Promise.race([
            peekWarmSemanticBundle(ws?.absRoot || wsPath, query, {
              includeCode: false,
              includeSkills: false,
              includeTriage: true,
              timeoutMs: 120,
            }).finally(() => {
              if (triTimer) clearTimeout(triTimer);
            }),
            new Promise((resolveRace) => {
              triTimer = setTimeout(() => resolveRace({ semanticTriage: null }), 135);
            }),
          ]);
          if (triBundle?.semanticTriage?.ok) specTriage = triBundle.semanticTriage;
        } catch {}
      }
      return {
        status: 200,
        body: {
          ok: true,
          speculativeHit: true,
          goldContextHint: fastHint,
          repairKvHint,
          semanticFiles: specSemanticFiles,
          semanticSkills: specSemanticSkills,
          skillIndexWarm: Boolean(specHit.skillIndexWarm),
          semanticTriage: specTriage,
          usedSemantic: Boolean(specHit.usedSemantic ?? true),
        },
      };
    }

    if (!ws || ws.files.size === 0 || ws.partialLazyLoad) {
      if (st.autoWarm) scheduleWarm(wsPath, targetEngine);
      let skillTimer = null;
      const skillRes = body.includeSemantic === false
        ? { semanticSkills: [], skillIndexWarm: false, semanticTriage: null }
        : await Promise.race([
            peekWarmSemanticSkills(query, { topK: 3, timeoutMs: 180, wsAbsRoot: wsPath, includeTriage: true }).finally(() => {
              if (skillTimer) clearTimeout(skillTimer);
            }),
            new Promise((resolveRace) => {
              skillTimer = setTimeout(() => resolveRace({ semanticSkills: [], skillIndexWarm: false, semanticTriage: null }), 195);
            }),
          ]);
      return {
        status: 200,
        body: {
          ok: false,
          warming: true,
          speculativeHit: false,
          repairKvHint,
          semanticSkills: skillRes.semanticSkills || [],
          skillIndexWarm: Boolean(skillRes.skillIndexWarm),
          semanticTriage: skillRes?.semanticTriage?.ok ? skillRes.semanticTriage : null,
        },
      };
    }
    let raceTimer = null;
    const bundle = body.includeSemantic === false
      ? { semanticFiles: [], semanticSkills: [], skillIndexWarm: false, semanticTriage: null }
      : await Promise.race([
          peekWarmSemanticBundle(ws.absRoot, query, { topK: 6, minSim: 0.38, skillTopK: 3, timeoutMs: 220, recordTelemetry: true, includeTriage: true }).finally(() => {
            if (raceTimer) clearTimeout(raceTimer);
          }),
          new Promise((resolveRace) => {
            raceTimer = setTimeout(() => resolveRace({ semanticFiles: [], semanticSkills: [], skillIndexWarm: false, semanticTriage: null }), 235);
          }),
        ]);
    const semanticFiles = mergeSymbolCards(Array.isArray(bundle?.semanticFiles) ? bundle.semanticFiles : []);
    const semanticSkills = Array.isArray(bundle?.semanticSkills) ? bundle.semanticSkills : [];
    const skillIndexWarm = Boolean(bundle?.skillIndexWarm);
    const semanticTriage = bundle?.semanticTriage?.ok ? bundle.semanticTriage : null;

    const hybridRes = targetEngine.buildHybridGoldContext(wsPath, query, semanticFiles, { maxResults: 4, contextLines: 3 });
    if (!hybridRes.ok || hybridRes.results.length === 0) {
      const fallbackGold = finalizePreInvocationHint('', repairKvHint, sentinelAlert);
      return {
        status: 200,
        body: { ok: true, speculativeHit: false, goldContextHint: fallbackGold, repairKvHint, semanticFiles, semanticSkills, skillIndexWarm, semanticTriage, usedSemantic: false },
      };
    }
    targetEngine.recordCompletedOp?.('gold_context', {
      target: hybridRes.results[0]?.file || path.basename(wsPath),
      latencyMs: hybridRes.rerankElapsedMs || 0.7,
    });
    const hasTrueGpuSemantic = semanticFiles.some((sf) => sf && sf.source !== 'symbol_card');
    const rerankTag = hybridRes.usedRerank ? ' + CPU-Rerank' : '';
    const label = hybridRes.usedSemantic && hasTrueGpuSemantic
      ? `⚡ [RAM + GPU${rerankTag} Hybrid Gold Context (${ws.files.size} files | BM25F + Qwen3 RRF)]`
      : (hybridRes.usedSemantic
          ? `⚡ [RAM + Symbol Cards${rerankTag} Gold Context (${ws.files.size} files)]`
          : `⚡ [RAM Gold Context (${ws.files.size} files in RAM)]`);
    const egoHint = targetEngine.getEgoGraphHintForResults(wsPath, hybridRes.results, query);
    const repoGraphLine = egoHint?.edgesFound > 0 && egoHint.formattedHint ? `\n${egoHint.formattedHint}` : '';
    const baseHint = `${label}\n${hybridRes.formatted.slice(0, 1500)}${repoGraphLine}`;
    const hint = finalizePreInvocationHint(baseHint, repairKvHint, sentinelAlert);
    return {
      status: 200,
      body: { ok: true, speculativeHit: false, goldContextHint: hint, repairKvHint, semanticFiles, semanticSkills, skillIndexWarm, semanticTriage, usedSemantic: hybridRes.usedSemantic },
    };
  }

  if (method === 'POST' && url === '/hook/post-edit') {
    const wsPath = typeof body.wsPath === 'string' ? body.wsPath.trim() : '';
    const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
    if (!st.enabled || !wsPath || !filePath) return { status: 200, body: { ok: false } };

    if (st.ramSotaEngines !== false) {
      try {
        if (typeof targetEngine.invalidateObservationFile === 'function') {
          targetEngine.invalidateObservationFile(wsPath, filePath);
        } else {
          fallbackInvalidateObservationFile(wsPath, filePath);
        }
      } catch {}
    }

    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.getOrCreateWorkspace(wsPath);
    if (ws && ws.files.size > 0 && !ws.partialLazyLoad) {
      const entry = targetEngine.upsertFile(wsPath, filePath, { rebuildDeps: true });
      if (entry) {
        scheduleDebouncedFileReindex(ws.absRoot, entry, targetEngine);
      }
      try {
        sentinel?.notifyFileChanged?.(ws.absRoot, entry?.relPath || filePath, targetEngine);
      } catch {}
      if (st.ramSotaEngines !== false && typeof targetEngine.scheduleSpeculativePrefetch === 'function') {
        try {
          targetEngine.scheduleSpeculativePrefetch(wsPath, filePath);
        } catch {}
      }
      const blast = targetEngine.getFastBlastRadius(wsPath, filePath);
      const contracts = targetEngine.verifyContractsInRam(wsPath, filePath);
      let lspRes = null;
      if (st.lspBridgeEnabled !== false) {
        try {
          const docText = entry?.buf ? entry.buf.toString('utf8') : undefined;
          lspRes = await lspBridge.checkFileDiagnostics(ws.absRoot, entry?.relPath || filePath, docText, {
            timeoutMs: 50,
            serverCmdOverride: opts.lspServerCmdOverride,
          });
        } catch {}
      }
      return {
        status: 200,
        body: {
          ok: true,
          updated: true,
          blastRadiusHint: blast?.formattedHint || '',
          dependents: blast?.dependents || [],
          contractValid: contracts.valid,
          contractAlert: contracts.alert || '',
          cloneWarning: contracts.cloneWarning || '',
          brokenImports: contracts.brokenImports || [],
          semanticIssues: contracts.semanticIssues || [],
          lspDiagnostics: Array.isArray(lspRes?.diagnostics) ? lspRes.diagnostics : [],
          lspAlert: lspRes?.formattedAlert || '',
        },
      };
    }
    try {
      sentinel?.notifyFileChanged?.(ws?.absRoot || path.resolve(wsPath), filePath, targetEngine);
    } catch {}
    return { status: 200, body: { ok: false } };
  }

  if (method === 'POST' && url === '/hook/failure-slices') {
    const wsPath = typeof body.wsPath === 'string' ? body.wsPath.trim() : '';
    const frames = Array.isArray(body.frames) ? body.frames.slice(0, 5) : [];
    const radius = Math.max(2, Math.min(16, Math.round(Number(body.radius) || 8)));
    const maxTotalChars = Math.max(256, Math.min(3000, Math.round(Number(body.maxTotalChars) || 1600)));
    if (!st.enabled || !wsPath || frames.length === 0) {
      return { status: 200, body: { ok: true, warm: false, slices: [] } };
    }
    const hasWarm = typeof targetEngine.hasWarmWorkspace === 'function'
      ? targetEngine.hasWarmWorkspace(wsPath)
      : false;
    const ws = hasWarm ? targetEngine.getOrCreateWorkspace(wsPath) : null;
    if (!ws || !ws.files || ws.files.size === 0) {
      return { status: 200, body: { ok: true, warm: false, slices: [] } };
    }

    const slices = [];
    let usedChars = 0;
    for (const frame of frames) {
      if (usedChars >= maxTotalChars) break;
      const rawFile = typeof frame?.file === 'string' ? frame.file.trim() : '';
      const rawAbs = typeof frame?.absPath === 'string' ? frame.absPath.trim() : '';
      const lineNum = Number.parseInt(frame?.line, 10);
      if ((!rawFile && !rawAbs) || !Number.isInteger(lineNum) || lineNum < 1) continue;

      const absTarget = rawAbs && path.isAbsolute(rawAbs)
        ? path.resolve(rawAbs)
        : path.resolve(ws.absRoot, rawFile);
      const sec = checkFileSecurity({
        filePath: absTarget,
        workspaceRoot: ws.absRoot,
        toolName: 'failure_triage',
        enforceWorkspaceBoundary: true,
      });
      if (!sec?.allow) continue;

      const relNorm = path.relative(ws.absRoot, absTarget).replace(/\\/g, '/');
      if (!relNorm || relNorm.startsWith('..')) continue;
      const canonRel = typeof targetEngine._resolveCanonicalRel === 'function'
        ? targetEngine._resolveCanonicalRel(ws, relNorm)
        : relNorm;
      const entry = ws.files.get(canonRel);
      const buf = entry?.buf;
      if (!buf || buf.length === 0) continue;

      const lineOffsets = entry.lineOffsets;
      const totalLines = Number(entry.lineCount || (lineOffsets ? lineOffsets.length : 0));
      if (totalLines <= 0) continue;
      const actualStart = Math.max(1, Math.min(totalLines, lineNum - radius));
      const actualEnd = Math.max(actualStart, Math.min(totalLines, lineNum + radius));
      let rawLines;
      if (lineOffsets && lineOffsets.length >= actualStart) {
        const startByte = lineOffsets[actualStart - 1] ?? 0;
        const endByte = actualEnd < lineOffsets.length ? lineOffsets[actualEnd] : buf.length;
        rawLines = buf.subarray(startByte, endByte).toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
      } else {
        rawLines = buf.toString('utf8').split(/\r?\n/).slice(actualStart - 1, actualEnd);
      }
      const rendered = rawLines.map((lnText, idx) => {
        const ln = actualStart + idx;
        return `${ln === lineNum ? `>L${ln}: ` : ` L${ln}: `}${lnText}`;
      });
      const cleanSnippet = redactSecretsInText(rendered.join('\n'));
      const remaining = maxTotalChars - usedChars;
      const finalSnippet = cleanSnippet.length > remaining
        ? `${cleanSnippet.slice(0, Math.max(0, remaining - 4)).trimEnd()}\n...`
        : cleanSnippet;
      if (!finalSnippet) continue;

      slices.push({
        file: canonRel,
        line: lineNum,
        startLine: actualStart,
        endLine: actualEnd,
        snippet: finalSnippet,
      });
      usedChars += finalSnippet.length + canonRel.length + 24;
    }

    return { status: 200, body: { ok: true, warm: true, slices } };
  }

  if (method === 'GET' && url === '/gpu/status') {
    const snap = await getGpuStatusSnapshot();
    return { status: 200, body: { ok: true, ...snap } };
  }

  if (method === 'POST' && url === '/gpu/warm') {
    if (!st.enabled) {
      return { status: 200, body: { ok: false, disabled: true, error: 'RAM cache disabled' } };
    }
    const wsPath = resolveDefaultWorkspace(body.wsPath);
    registerDaemonWorkspace(wsPath);
    const warmRes = await targetEngine.warmWorkspaceAsync(wsPath);
    const ws = warmRes?.files
      ? warmRes
      : (warmRes?.ok && typeof targetEngine.getOrCreateWorkspace === 'function'
          ? targetEngine.getOrCreateWorkspace(wsPath)
          : null);
    if (!ws || !ws.files) return { status: 200, body: { ok: false, error: 'Invalid workspace' } };
    const resWarm = await warmWorkspaceVectorsOnce(ws.absRoot, ws.files, {
      maxNewFiles: Number(body.maxNewFiles || 300),
      includeSkills: true,
    });
    return { status: 200, body: resWarm };
  }

  if (method === 'POST' && url === '/skills/match') {
    const matchRes = await matchSkillsAi(String(body.query || ''), {
      customRoot: typeof body.customRoot === 'string' ? body.customRoot : '',
      allowLlmFallback: body.allowLlmFallback !== false,
      topK: Math.max(1, Math.min(10, Number(body.topK) || 3)),
      llmTimeoutMs: Math.max(1000, Math.min(30000, Number(body.timeoutMs) || 10000)),
    });
    return { status: 200, body: matchRes };
  }

  if (method === 'POST' && url === '/gpu/unload') {
    const resUnload = await unloadAllModels();
    return { status: 200, body: resUnload };
  }

  if (method === 'POST' && url === '/gpu/distill') {
    const runDistillFile = typeof opts.distillLocalFile === 'function' ? opts.distillLocalFile : distillLocalFile;
    const runDistillText = typeof opts.distillText === 'function' ? opts.distillText : distillText;
    const safeBody = body && typeof body === 'object' ? body : {};
    const distillWorkspaceRoot = resolveDefaultWorkspace(
      safeBody.workspaceRoot || safeBody.wsPath,
      typeof safeBody.filePath === 'string' ? safeBody.filePath : ''
    );
    const commonOpts = {
      workspaceRoot: distillWorkspaceRoot,
      ...(safeBody.query !== undefined ? { query: safeBody.query } : {}),
      ...(safeBody.mode !== undefined ? { mode: safeBody.mode } : {}),
      ...(safeBody.maxOutputTokens !== undefined ? { maxOutputTokens: safeBody.maxOutputTokens } : {}),
      ...(safeBody.timeoutMs !== undefined ? { timeoutMs: safeBody.timeoutMs } : {}),
      ...(safeBody.lang !== undefined ? { lang: safeBody.lang } : {}),
      ...(safeBody.strictTimeout !== undefined ? { strictTimeout: safeBody.strictTimeout } : {}),
      ...(safeBody.minFreeVramMb !== undefined ? { minFreeVramMb: safeBody.minFreeVramMb } : {}),
    };
    const resDistill = safeBody.filePath
      ? await runDistillFile({
          ...commonOpts,
          filePath: safeBody.filePath,
          ...(safeBody.startLine !== undefined ? { startLine: safeBody.startLine } : {}),
          ...(safeBody.endLine !== undefined ? { endLine: safeBody.endLine } : {}),
        })
      : await runDistillText({
          ...commonOpts,
          ...(safeBody.text !== undefined ? { text: safeBody.text } : {}),
        });
    return { status: 200, body: resDistill };
  }

  if (method === 'POST' && url === '/gpu/semantic-search') {
    if (!st.enabled) {
      return {
        status: 200,
        body: { ok: false, disabled: true, error: 'RAM cache disabled', results: [], formatted: 'RAM cache is disabled.' },
      };
    }
    const wsPath = resolveDefaultWorkspace(body.wsPath);
    registerDaemonWorkspace(wsPath);
    const resSearch = await targetEngine.searchSemantic(wsPath, body.query || '', {
      maxResults: body.maxResults || 6,
      contextLines: body.contextLines ?? 2,
    });
    return { status: 200, body: resSearch };
  }

  if (method === 'POST' && url === '/ram/composer-rag') {
    if (!st.enabled) {
      return {
        status: 200,
        body: {
          ok: true,
          disabled: true,
          mode: 'disabled',
          matchedFiles: [],
          matchedSymbols: [],
          ragSnippets: [],
          repoFiles: [],
          repoSymbols: [],
        },
      };
    }
    try {
      sentinel?.preempt?.('composer_typing');
    } catch {}
    const wsPath = resolveDefaultWorkspace(body.wsPath);
    const query = String(body.query || '').trim().slice(0, 600);
    if (!query) {
      return {
        status: 200,
        body: {
          ok: true,
          mode: 'cpu_ram_fast',
          matchedFiles: [],
          matchedSymbols: [],
          ragSnippets: [],
          repoFiles: [],
          repoSymbols: [],
        },
      };
    }
    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.ensureWarm(wsPath);
    if (!ws || !ws.files) {
      return {
        status: 200,
        body: {
          ok: true,
          mode: 'cpu_ram_fast',
          matchedFiles: [],
          matchedSymbols: [],
          ragSnippets: [],
          repoFiles: [],
          repoSymbols: [],
        },
      };
    }

    if (query.length >= 8 && sentinel?.scheduleSpeculativeWarm) {
      try {
        Promise.resolve(sentinel?.scheduleSpeculativeWarm?.(ws.absRoot, query, targetEngine)).catch(() => {});
      } catch {}
    }

    const hasFastFn = typeof targetEngine.searchComposerContextFast === 'function';
    const fastRes = hasFastFn
      ? targetEngine.searchComposerContextFast(ws.absRoot, query, {
          maxFiles: Number(body.maxFiles) || 5,
          maxSymbols: Number(body.maxSymbols) || 10,
        })
      : null;

    if (hasFastFn && body.allowSemantic !== true) {
      return {
        status: 200,
        body: {
          ok: true,
          mode: fastRes?.mode || 'cpu_ram_fast',
          matchedFiles: Array.isArray(fastRes?.matchedFiles) ? fastRes.matchedFiles : [],
          matchedSymbols: Array.isArray(fastRes?.matchedSymbols) ? fastRes.matchedSymbols : [],
          ragSnippets: Array.isArray(fastRes?.ragSnippets) ? fastRes.ragSnippets : [],
          repoFiles: Array.isArray(fastRes?.repoFiles) ? fastRes.repoFiles : [],
          repoSymbols: Array.isArray(fastRes?.repoSymbols) ? fastRes.repoSymbols : [],
          symbolsByFile: fastRes?.symbolsByFile && typeof fastRes.symbolsByFile === 'object' ? fastRes.symbolsByFile : {},
          repoTechTerms: Array.isArray(fastRes?.repoTechTerms) ? fastRes.repoTechTerms : [],
        },
      };
    }

    const semRes = await targetEngine.searchSemantic(ws.absRoot, query, {
      maxResults: 4,
      contextLines: 1,
      reindexMissing: false,
    });
    const hits = Array.isArray(semRes?.results) ? semRes.results : [];
    const matchedFiles = [...(Array.isArray(fastRes?.matchedFiles) ? fastRes.matchedFiles : [])];
    const matchedSymbols = [...(Array.isArray(fastRes?.matchedSymbols) ? fastRes.matchedSymbols : [])];
    const ragSnippets = [...(Array.isArray(fastRes?.ragSnippets) ? fastRes.ragSnippets : [])];
    const seenFiles = new Set(matchedFiles);
    const seenSyms = new Set(matchedSymbols);
    for (const h of hits) {
      const rel = String(h?.file || '').trim();
      if (!rel) continue;
      if (!seenFiles.has(rel) && matchedFiles.length < 6) {
        seenFiles.add(rel);
        matchedFiles.push(rel);
      }
      const fileEntry = typeof targetEngine.resolveWorkspaceEntry === 'function'
        ? targetEngine.resolveWorkspaceEntry(ws, rel)
        : ws.files.get(rel);
      const localSyms = [];
      const rawSyms = [
        ...(Array.isArray(fileEntry?.exportedSymbols) ? fileEntry.exportedSymbols : []),
        ...(Array.isArray(fileEntry?.symbols) ? fileEntry.symbols : []),
      ];
      for (const s of rawSyms) {
        const name = typeof s === 'string' ? s.trim() : String(s?.name || '').trim();
        if (!name || name.length < 3 || name === 'anonymous') continue;
        if (localSyms.length < 4 && !localSyms.includes(name)) localSyms.push(name);
        if (!seenSyms.has(name) && matchedSymbols.length < 10) {
          seenSyms.add(name);
          matchedSymbols.push(name);
        }
      }
      if (ragSnippets.length < 3 && !ragSnippets.some((sn) => sn.file === rel)) {
        ragSnippets.push({
          file: rel,
          startLine: Number(h?.startLine || h?.line || 0),
          endLine: Number(h?.endLine || h?.line || 0),
          symbols: localSyms,
        });
      }
    }

    let repoFiles = Array.isArray(fastRes?.repoFiles) ? fastRes.repoFiles : [];
    let repoSymbols = Array.isArray(fastRes?.repoSymbols) ? fastRes.repoSymbols : [];
    if (!hasFastFn) {
      repoFiles = Array.from(ws.files.keys()).slice(0, 500);
      const fallbackSyms = [];
      const seenFallback = new Set();
      for (const entry of ws.files.values()) {
        for (const s of [...(entry.exportedSymbols || []), ...(entry.symbols || [])]) {
          const n = typeof s === 'string' ? s.trim() : String(s?.name || '').trim();
          if (!n || n.length < 2 || n === 'anonymous' || seenFallback.has(n)) continue;
          seenFallback.add(n);
          fallbackSyms.push(n);
          if (fallbackSyms.length >= 2500) break;
        }
        if (fallbackSyms.length >= 2500) break;
      }
      repoSymbols = fallbackSyms;
    }

    return {
      status: 200,
      body: {
        ok: true,
        mode: semRes?.mode || fastRes?.mode || 'hybrid',
        matchedFiles,
        matchedSymbols,
        ragSnippets,
        repoFiles,
        repoSymbols,
        symbolsByFile: fastRes?.symbolsByFile && typeof fastRes.symbolsByFile === 'object' ? fastRes.symbolsByFile : {},
        repoTechTerms: Array.isArray(fastRes?.repoTechTerms) ? fastRes.repoTechTerms : [],
      },
    };
  }

  if (method === 'POST' && url === '/gpu/chat') {
    const signal = opts.signal || null;
    const abortedBody = () => ({ status: 200, body: { ok: false, aborted: true, answer: '', error: 'Request aborted' } });
    if (signal?.aborted) return abortedBody();
    if (!st.enabled) {
      return { status: 200, body: { ok: false, disabled: true, answer: '', error: 'RAM cache disabled' } };
    }

    const query = String(body.query || '').trim();
    if (!query) {
      return { status: 200, body: { ok: false, answer: '', error: 'Empty query' } };
    }
    const wsPath = resolveDefaultWorkspace(body.wsPath);
    registerDaemonWorkspace(wsPath);
    activeChatIpcCount += 1;
    try {
      if (signal?.aborted) return abortedBody();
      let ws = targetEngine.getOrCreateWorkspace(wsPath);
      if (!ws || !ws.files || ws.files.size === 0 || ws.partialLazyLoad) {
        const warmRes = await targetEngine.warmWorkspaceAsync(wsPath);
        if (signal?.aborted) return abortedBody();
        if (warmRes?.ok) {
          ws = targetEngine.ensureWarm(wsPath);
        }
      }
      if (!ws || !ws.files) {
        return { status: 200, body: { ok: false, answer: '', error: 'Invalid workspace' } };
      }

      const cleanMessages = Array.isArray(body.messages) ? body.messages : [];
      const focusFile = typeof body.focusFile === 'string' ? body.focusFile.trim().slice(0, 512) : '';
      const queryWithFocus = focusFile && !query.toLowerCase().includes(focusFile.toLowerCase())
        ? `${query} ${focusFile}`
        : query;
      const effectiveQuery = enrichMultiTurnChatQuery(queryWithFocus, cleanMessages, { maxExtraTerms: 6 });

      if (!opts.runLocalProjectChatFn && !signal?.aborted && !isLocalChatActive()) {
        const gpuCfg = loadGpuConfig();
        if (gpuCfg.gpuEnabled && gpuCfg.gpuSemanticSearch) {
          await indexWorkspaceVectors(ws.absRoot, ws.files, { maxNewFiles: 20 }).catch(() => null);
        }
      }
      if (signal?.aborted) return abortedBody();

      const semRes = await targetEngine.searchSemantic(ws.absRoot, effectiveQuery, {
        maxResults: 6,
        contextLines: 3,
        reindexMissing: false,
      });
      if (signal?.aborted) return abortedBody();
      const hits = Array.isArray(semRes?.results) ? semRes.results : [];
      const maxContextChars = Math.max(1600, Math.min(16000, Number(body.maxContextChars) || 8400));
      const packRes = typeof targetEngine.buildGroundedChatPack === 'function'
        ? targetEngine.buildGroundedChatPack(ws.absRoot, queryWithFocus, {
            messages: cleanMessages,
            maxChars: maxContextChars,
            warmSemanticHits: hits,
            focusFile,
          })
        : targetEngine.getContextPack(ws.absRoot, effectiveQuery, {
            maxChars: maxContextChars,
            warmSemanticHits: hits,
            toon: true,
          });

      const ragSources = [];
      const seenSourceKeys = new Set();
      const rawSourcePool = [
        ...(Array.isArray(packRes?.sources) ? packRes.sources : []),
        ...hits,
      ];
      for (const h of rawSourcePool) {
        const rel = String(h?.file || h?.relPath || '').trim();
        if (!rel) continue;
        const startLine = Number(h?.startLine || h?.line || 1);
        const endLine = Number(h?.endLine || startLine);
        const sKey = `${rel}:${startLine}-${endLine}`;
        if (seenSourceKeys.has(sKey)) continue;
        seenSourceKeys.add(sKey);
        ragSources.push({
          file: rel,
          startLine,
          endLine,
          score: Number(h?.rerankScore ?? h?.hybridScore ?? h?.similarity ?? h?.score ?? 0),
        });
        if (ragSources.length >= 6) break;
      }

      const ragContext = packRes?.formatted || semRes?.formatted || '';
      const chatRunner = typeof opts.runLocalProjectChatFn === 'function'
        ? opts.runLocalProjectChatFn
        : (typeof localGpuNs.runLocalProjectChat === 'function' ? localGpuNs.runLocalProjectChat : runLocalProjectChat);
      if (signal?.aborted) return abortedBody();
      const chatOut = await chatRunner({
        query,
        messages: cleanMessages,
        ragContext,
        ragSources,
        verifiedManifest: packRes?.verifiedManifest || '',
        repoFiles: Array.isArray(packRes?.repoFiles) ? packRes.repoFiles : [],
        repoSymbols: Array.isArray(packRes?.repoSymbols) ? packRes.repoSymbols : [],
        symbolsByFile: packRes?.symbolsByFile && typeof packRes.symbolsByFile === 'object' ? packRes.symbolsByFile : {},
        fetchExtraSlicesFn: typeof targetEngine.findSymbolSlicesFast === 'function'
          ? (syms) => targetEngine.findSymbolSlicesFast(ws.absRoot, syms, { maxSlices: 3, maxLinesPerSlice: 38 })
          : null,
        workspaceName: path.basename(ws.absRoot),
        maxOutputTokens: body.maxOutputTokens,
        timeoutMs: body.timeoutMs,
        signal,
        lang: typeof body.lang === 'string' ? body.lang : '',
      });
      return { status: 200, body: chatOut };
    } finally {
      activeChatIpcCount = Math.max(0, activeChatIpcCount - 1);
    }
  }

  if (method === 'POST' && url === '/ipc/lsp-diagnostics') {
    if (st.lspBridgeEnabled === false) {
      return { status: 200, body: { ok: false, disabled: true, available: false, diagnostics: [] } };
    }
    const wsPath = resolveDefaultWorkspace(body?.wsPath);
    const fp = String(body?.filePath || '').trim();
    if (!fp) return { status: 200, body: { ok: false, available: false, diagnostics: [] } };
    const sec = validateLspTargetPath(wsPath, fp, 'lsp_diagnostics');
    if (!sec.allow) {
      return {
        status: 403,
        body: { ok: false, available: false, blocked: true, category: sec.category, error: sec.reason, diagnostics: [] },
      };
    }
    const diagRes = await lspBridge.checkFileDiagnostics(wsPath, fp, body?.contentText, {
      timeoutMs: body?.timeoutMs || 150,
      waitFresh: body?.waitFresh !== false,
      serverCmdOverride: opts.lspServerCmdOverride,
    });
    return { status: 200, body: diagRes };
  }

  if ((method === 'GET' || method === 'POST') && (url === '/ipc/lsp-status' || url.startsWith('/ipc/lsp-status?'))) {
    let qWs = '';
    try {
      qWs = new URL(url, 'http://localhost').searchParams.get('wsPath') || '';
    } catch {}
    const rawWs = body?.wsPath || qWs;
    const wsPath = rawWs ? resolveDefaultWorkspace(rawWs) : '';
    return { status: 200, body: lspBridge.getStatusSnapshot(wsPath) };
  }

  return { status: 404, body: { ok: false, error: 'Not found' } };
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
    await lspBridge.shutdownAll();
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

// --- MCP JSON-RPC 2.0 Tool Definitions ---
export const MCP_TOOLS = [
  {
    name: 'ram_search',
    description: 'Instant in-RAM code, symbol, and text search across the cached workspace. Returns compact file:L#-L# snippets directly from memory without reading whole files.',
    annotations: {
      title: 'RAM Search',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Symbol name, identifier, error text, or keywords to search for in RAM.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxResults: { type: 'integer', description: 'Maximum matching files/snippets to return (default 10).' },
        contextLines: { type: 'integer', description: 'Lines of context around the match (default 2).' },
        includeFederated: { type: 'boolean', description: 'When true, also searches linked federated companion repositories.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'ram_slice',
    description: 'Reads an exact line range OR extracts a variable data-flow slice straight from the RAM file buffer (<1ms, zero disk I/O when warm).',
    annotations: {
      title: 'RAM Slice',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        symbol: { type: 'string', description: 'Optional variable/function name for Program Slicer data-flow distillation or AST Knapsack focus.' },
        section: { type: 'string', description: 'Optional Markdown heading title or slug to slice a single section directly from RAM without reading the whole .md file.' },
        startLine: { type: 'integer', description: 'Start line (1-indexed, default 1).' },
        endLine: { type: 'integer', description: 'End line (inclusive, default 120).' },
        skeleton: { type: 'boolean', description: 'Optional LongCodeZip AST Knapsack mode: folds non-relevant symbols to 1-line skeletons while keeping focus blocks verbatim.' },
        callGraph: { type: 'boolean', description: 'When true with symbol, extracts full AST symbol body (if matched) plus 1-hop callers & callees.' },
        query: { type: 'string', description: 'Optional query focus used when skeleton=true to rank and expand relevant symbol blocks.' },
        maxChars: { type: 'integer', description: 'Optional character budget when skeleton=true (default 3200).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'ram_context_pack',
    description: 'Builds a one-shot Zero-Turn context bundle straight from RAM: relevant slices, Blast Radius dependencies, Pitfall Ledger, Handoff, and RAM RepoMap.',
    annotations: {
      title: 'Zero-Turn Context Pack',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task description or question.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxChars: { type: 'integer', description: 'Maximum output character budget (default 4800).' },
        phase: { type: 'string', enum: ['auto', 'explore', 'edit', 'debug'], description: 'Dynamic SWE-Pruner phase budget mode (default auto).' },
        toon: { type: 'boolean', description: 'Use compact TOON notation for RepoMap (-35% tokens).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'ram_warm_workspace',
    description: 'Preloads and indexes an entire repository into RAM (respecting ramMaxBudgetMb, adaptive 512 MB–32 GB, default 4 GB) and activates live fs.watch synchronization.',
    annotations: {
      title: 'Warm Workspace in RAM',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace root directory to warm in RAM.' },
        maxFiles: { type: 'integer', description: 'Maximum files to load (default 30000).' },
      },
      required: ['workspaceRoot'],
    },
  },
  {
    name: 'ram_stats',
    description: 'Reports live RAM cache usage (usedMb vs configured adaptive budget up to 32 GB), hit rate, cached workspaces, or evicts a cached workspace.',
    annotations: {
      title: 'RAM Cache Stats & Evict',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        evictTarget: { type: 'string', description: 'Optional workspace path or "all" to evict from RAM.' },
      },
    },
  },
  {
    name: 'gpu_distill',
    description: 'Offloads raw large logs, stacktraces, raw web/docs dumps, or large local files (via filePath or @file:<path> at zero cloud tokens) to the local RTX GPU (Ollama, adaptive VRAM cap up to 32 GB) and returns a crisp token-saving digest.',
    annotations: {
      title: 'Local GPU Log/Doc Distiller',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Preferred: path to a local log, test output, JSON dump, or doc/source file to read and distill locally (0 cloud input/output tokens).' },
        workspaceRoot: { type: 'string', description: 'Optional workspace root directory for resolving relative filePath (defaults to CWD).' },
        startLine: { type: 'integer', description: 'Optional 1-indexed start line when distilling a file slice.' },
        endLine: { type: 'integer', description: 'Optional 1-indexed end line when distilling a file slice.' },
        text: { type: 'string', description: 'Raw text, build log, error trace, documentation dump, or "@file:<path>" to compress/analyze locally.' },
        query: { type: 'string', description: 'Optional specific question or focus to extract.' },
        mode: { type: 'string', enum: ['error_log', 'docs', 'code_digest', 'qa', 'general'], description: 'Distillation focus mode (default general / auto-detected by extension).' },
        maxOutputTokens: { type: 'integer', description: 'Maximum digest tokens to return (default 450).' },
      },
    },
  },
  {
    name: 'gpu_semantic_search',
    description: 'Hybrid GPU semantic embedding search + adaptive (up to 32 GB) In-RAM Buffer slicing. Finds relevant code by meaning (even Russian/conceptual queries) without exact symbol names.',
    annotations: {
      title: 'Hybrid GPU+RAM Semantic Search',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language or conceptual description of what to find in the repository.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxResults: { type: 'integer', description: 'Maximum snippets to return (default 6).' },
        contextLines: { type: 'integer', description: 'Extra context lines around matched chunks (default 2).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'gpu_status',
    description: 'Reports live GPU telemetry (VRAM, tempC, utilPct, thermal guard, Ollama models, saved tokens) OR triggers workspace vector indexing ("warm_index"), VRAM cap enforcement ("enforce_cap"), DDR5 GGUF pre-warming ("warm_host_ram"), or VRAM unload ("unload").',
    annotations: {
      title: 'Local GPU Status & Vector Index',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'warm_index', 'unload', 'enforce_cap', 'warm_host_ram'], description: 'Action to perform (default status).' },
        workspaceRoot: { type: 'string', description: 'Workspace root for warm_index (defaults to CWD).' },
      },
    },
  },
  {
    name: 'lsp_diagnostics',
    description: 'Runs live Language Server Protocol (LSP) type/semantic diagnostics on a file via the persistent LSP bridge (TS/JS, Python, Go, Rust).',
    annotations: {
      title: 'LSP Live Diagnostics',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 350).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'lsp_references',
    description: 'Queries exact LSP symbol references, definition location, and hover type signature at a given 1-indexed line and 0-indexed character.',
    annotations: {
      title: 'LSP References & Hover',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        line: { type: 'integer', description: '1-indexed line number (or 0-indexed when zeroIndexed=true).' },
        character: { type: 'integer', description: '0-indexed column offset (default 0).' },
        zeroIndexed: { type: 'boolean', description: 'Set true when line is already 0-indexed.' },
        includeDeclaration: { type: 'boolean', description: 'Include symbol declaration in references (default true).' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 550).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'lsp_code_actions',
    description: 'Fetches zero-token LSP quick-fixes and organize-imports code actions for a file (and optionally returns edited text when apply=true).',
    annotations: {
      title: 'LSP Quick-Fix Code Actions',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        apply: { type: 'boolean', description: 'When true, computes updated file text by applying the first WorkspaceEdit action.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 550).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'git_bisect_auto',
    description: 'Runs automated binary-search `git bisect` inside an isolated temporary detached worktree to pinpoint the exact commit that broke a test command without modifying the working tree.',
    annotations: {
      title: 'Automated Git Bisect Culprit Finder',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Repository workspace root directory (defaults to CWD).' },
        goodRef: { type: 'string', description: 'Known passing Git commit SHA, branch, or tag (e.g. HEAD~10).' },
        badRef: { type: 'string', description: 'Known failing Git commit SHA or ref (defaults to HEAD).' },
        testCommand: { type: 'string', description: 'Deterministic verification command returning 0 on pass and non-zero on failure.' },
        timeoutMs: { type: 'integer', description: 'Per-step timeout in ms (default 20000).' },
      },
      required: ['goodRef', 'testCommand'],
    },
  },
  {
    name: 'ram_graph_query',
    description: 'Queries the in-RAM Knowledge Graph: shortest k-hop paths (mode="path"), clusters & God Nodes ("clusters"|"god_nodes"|"summary"), cross-cluster bridges ("surprising_bridges"), architecture audit questions ("questions"), transitive reverse blast radius incl. dynamic_import & re_exports ("affected"), full report ("report"), doc/config links ("doc_refs"), or entity explanations ("explain").',
    annotations: {
      title: 'RAM Knowledge Graph Query',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['path', 'clusters', 'god_nodes', 'doc_refs', 'explain', 'summary', 'surprising_bridges', 'bridges', 'questions', 'affected', 'report'],
          description: 'Graph query mode (default summary).',
        },
        from: { type: 'string', description: 'Starting symbol or file path for mode="path".' },
        to: { type: 'string', description: 'Destination symbol or file path for mode="path".' },
        target: { type: 'string', description: 'Target symbol name or file path for mode="doc_refs", mode="explain", or mode="affected".' },
        maxDepth: { type: 'integer', description: 'Maximum BFS hops for mode="path" (1..8, default 5).' },
        direction: { type: 'string', enum: ['both', 'directed'], description: 'Traversal direction for mode="path" (default both).' },
        maxClusters: { type: 'integer', description: 'Maximum clusters to return (default 8).' },
        maxGodNodes: { type: 'integer', description: 'Maximum God Nodes to return (default 5).' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
      },
    },
  },
  {
    name: 'mutation_guard_check',
    description: 'Evaluates test suite strength on an isolated temporary copy using 1-point boundary operator mutations (>=, <=, ===, +/-1) without modifying the working tree.',
    annotations: {
      title: 'Semantic Mutation Test Guard',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Source file path under workspaceRoot.' },
        testFilePath: { type: 'string', description: 'Optional test file path (*.test.mjs); auto-resolved if omitted.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxMutants: { type: 'integer', description: 'Maximum mutants to execute (default 4, max 6).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'ram_ccr_retrieve',
    description: 'Headroom CCR (Compress-Cache-Retrieve): retrieves exact line slices or regex/substring matches from locally cached uncompressed command output by its SmartCrumb hash without re-running commands.',
    annotations: {
      title: 'Headroom CCR Original Output Retrieve',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        hash: { type: 'string', description: 'Hex hash from the [📦 CCR #<hash>] SmartCrumb marker.' },
        query: { type: 'string', description: 'Optional case-insensitive substring or regex pattern to filter matching lines (+/- 2 context lines).' },
        startLine: { type: 'integer', description: '1-indexed start line when reading sequentially without query (default 1).' },
        endLine: { type: 'integer', description: 'Optional 1-indexed end line (default startLine + 119).' },
        maxChars: { type: 'integer', description: 'Maximum output characters (default 6000).' },
      },
      required: ['hash'],
    },
  },
  {
    name: 'ram_memory_recall',
    description: '3-layer progressive episodic session memory recall (claude-mem style): search compact index ("index"), inspect chronological neighborhood ("timeline"), or hydrate full episode details/decisions ("details").',
    annotations: {
      title: 'Episodic Session Memory Recall',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['index', 'timeline', 'details'], description: 'Progressive recall layer (default index).' },
        query: { type: 'string', description: 'Search query (RU/EN keywords or filename) for mode="index".' },
        kind: { type: 'string', enum: ['session', 'decision', 'bugfix', 'feature', 'refactor', 'discovery'], description: 'Optional episode kind filter.' },
        anchorId: { type: 'string', description: 'Episode ID or short prefix for mode="timeline".' },
        before: { type: 'integer', description: 'Episodes before anchor in timeline (default 2).' },
        after: { type: 'integer', description: 'Episodes after anchor in timeline (default 2).' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Episode IDs or prefixes to hydrate in mode="details".' },
        limit: { type: 'integer', description: 'Max index rows (default 8).' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
      },
    },
  },
  {
    name: 'ram_batch_query',
    description: 'Declarative read-only batch query across In-RAM Project Memory (up to 6 steps: search, slice, graph, symbols) with safe fromStep chaining, .agentignore security, secret redaction, and hard character budget.',
    annotations: {
      title: 'RAM Declarative Batch Query',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxTotalChars: { type: 'integer', description: 'Output character budget (default 6000, max 16000).' },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          description: 'Up to 6 declarative read-only steps executed sequentially.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['search', 'slice', 'graph', 'symbols'], description: 'Operation kind.' },
              query: { type: 'string', description: 'Search query or symbol filter.' },
              filePath: { type: 'string', description: 'Optional target file path for slice/symbols.' },
              fromStep: { type: 'integer', description: '0-indexed earlier step to chain top-N matched files from.' },
              topN: { type: 'integer', description: 'Max files to take from fromStep (default 2, max 5).' },
              startLine: { type: 'integer', description: 'Optional 1-indexed start line for slice.' },
              endLine: { type: 'integer', description: 'Optional 1-indexed end line for slice.' },
              symbol: { type: 'string', description: 'Optional symbol name for slice.' },
              section: { type: 'string', description: 'Optional Markdown heading for slice.' },
              skeleton: { type: 'boolean', description: 'AST Knapsack skeleton mode for slice.' },
              callGraph: { type: 'boolean', description: 'Include 1-hop callers/callees in symbol slice.' },
              maxResults: { type: 'integer', description: 'Max search hits (default 5, max 12).' },
              contextLines: { type: 'integer', description: 'Context lines around search matches (default 2).' },
              maxChars: { type: 'integer', description: 'Per-slice character budget (default 2000).' },
              mode: { type: 'string', description: 'Knowledge graph query mode (summary, explain, path, affected, doc_refs, etc.).' },
              target: { type: 'string', description: 'Target file or symbol for graph.' },
              from: { type: 'string', description: 'Origin symbol/file for graph mode="path".' },
              to: { type: 'string', description: 'Destination symbol/file for graph mode="path".' },
              maxDepth: { type: 'integer', description: 'Max BFS hops for graph (1..8).' },
              direction: { type: 'string', enum: ['both', 'directed'], description: 'Graph traversal direction.' },
              maxClusters: { type: 'integer', description: 'Maximum clusters to return in graph summary/report.' },
              maxGodNodes: { type: 'integer', description: 'Maximum God Nodes to return in graph summary/report.' },
            },
            required: ['op'],
          },
        },
      },
      required: ['steps'],
    },
  },
];

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const ASYNC_JOB_MARKER = '__AMR_MCP_JOB_RESULT__:';

function validateLspTargetPath(wsRoot, fileArg, toolName = 'lsp_diagnostics') {
  const cleanFile = String(fileArg || '').trim();
  if (!cleanFile) {
    return { allow: false, category: 'invalid_path', reason: 'LSP error: filePath is required.' };
  }
  const sec = checkFileSecurity({
    filePath: cleanFile,
    workspaceRoot: wsRoot,
    toolName,
    enforceWorkspaceBoundary: true,
  });
  if (!sec.allow) {
    return {
      allow: false,
      category: sec.category || 'security_blocked',
      reason: sec.reason || `Access to '${cleanFile}' is blocked by security policy.`,
    };
  }
  return { allow: true, category: 'clean', reason: '' };
}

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
  validateLspTargetPath,
};

export function formatSemanticSearchHeader(res = {}) {
  if (res?.mode === 'hybrid_gpu_cpu_rerank') {
    return `[🎮 Hybrid GPU+CPU+RAM Search | ${res.model} | ${res.elapsedMs}ms + ${res.rerankElapsedMs ?? 0}ms CPU | ${res.totalChunksSearched} chunks]\n`;
  }
  if (res?.mode === 'hybrid_gpu_ram') {
    return `[🎮 Hybrid GPU+RAM Search | ${res.model} | ${res.elapsedMs}ms | ${res.totalChunksSearched} chunks]\n`;
  }
  return `[⚡ RAM Lexical Fallback${res?.gpuError ? ` (${res.gpuError})` : ''}]\n`;
}

function validateMcpToolArgs(toolName, safeArgs) {
  const toolDef = MCP_TOOLS.find((t) => t.name === toolName);
  const schema = toolDef?.inputSchema;
  if (!schema || typeof schema !== 'object') return null;

  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const reqKey of required) {
    const val = safeArgs[reqKey];
    const propType = props[reqKey]?.type;
    const missing =
      val === undefined ||
      val === null ||
      (propType === 'string' && (typeof val !== 'string' || !val.trim())) ||
      (propType === 'array' && (!Array.isArray(val) || val.length === 0));
    if (missing) {
      return { text: `Validation error for ${toolName}: missing required argument "${reqKey}".`, isError: true };
    }
  }

  for (const [propName, propDef] of Object.entries(props)) {
    if (!Array.isArray(propDef?.enum) || !Object.hasOwn(safeArgs, propName)) continue;
    const rawVal = safeArgs[propName];
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    if (!propDef.enum.includes(rawVal)) {
      return {
        text: `Validation error for ${toolName}: invalid "${propName}" (${String(rawVal)}). Allowed: ${propDef.enum.join(', ')}.`,
        isError: true,
      };
    }
  }
  return null;
}

export async function executeMcpTool(name, args = {}, opts = {}) {
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  args = safeArgs;
  const validationError = validateMcpToolArgs(name, safeArgs);
  if (validationError) {
    return validationError;
  }
  const safeOpts = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const activeEngine = safeOpts.engine || engine;
  const registerWs = safeOpts.engine ? () => {} : registerDaemonWorkspace;
  const st = safeOpts.settings || refreshBudgetFromState();
  const ramDisabledRes = (toolName) => ({
    text: `RAM cache is disabled (ramCacheEnabled: false). Tool "${toolName}" skipped without warming workspace.`,
    isError: false,
  });
  const ramDisabledJsonRes = () => ({
    text: JSON.stringify({ ok: false, disabled: true, error: 'RAM cache is disabled (ramCacheEnabled: false).' }, null, 2),
    isError: false,
  });
  const lspDisabledRes = () => ({
    text: 'LSP bridge is disabled (lspBridgeEnabled: false).',
    isError: false,
  });
  const wsRoot = resolveDefaultWorkspace(safeArgs.workspaceRoot, safeArgs.filePath || '');
  if (name === 'gpu_distill' || name === 'gpu_semantic_search' || name === 'ram_context_pack') {
    const sentinel = loadedSentinel || await ensureSentinelLoaded();
    try {
      sentinel?.preempt?.('mcp_tool');
    } catch {}
  }

  switch (name) {
    case 'ram_search': {
      if (!st.enabled) return ramDisabledRes('ram_search');
      registerWs(wsRoot);
      const queryText = String(args.query || '');
      const maxResults = args.maxResults || 10;
      const contextLines = args.contextLines ?? 2;
      const appendFederated = (textOut) => {
        if (!args.includeFederated) return textOut;
        try {
          const activeHub = safeOpts.knowledgeHub || knowledgeHub;
          const stCfg = loadRamSettings();
          const fedRes = activeHub.searchFederatedPeers(wsRoot, queryText, activeEngine, {
            maxResults: 4,
            contextLines,
            extraPeers: safeOpts.federatedWorkspaces || stCfg.federatedWorkspaces || [],
          });
          if (fedRes?.formatted) {
            return `${textOut}\n\n${fedRes.formatted}`;
          }
        } catch {}
        return textOut;
      };
      const gpuCfg = safeOpts.gpuCfgOverride ? loadGpuConfig(safeOpts.gpuCfgOverride) : loadGpuConfig();
      if (gpuCfg.gpuEnabled && gpuCfg.gpuSemanticSearch && queryText.trim().length >= 5) {
        const semHits = await peekWarmSemanticTargets(wsRoot, queryText, {
          topK: Math.min(8, maxResults),
          minSim: 0.39,
          timeoutMs: 140,
          recordTelemetry: true,
        });
        if (semHits.length > 0) {
          const hyb = activeEngine.buildHybridGoldContext(wsRoot, queryText, semHits, {
            maxResults,
            contextLines,
          });
          if (hyb.ok && hyb.results.length > 0) {
            return {
              text: appendFederated(`[🎮 Hybrid GPU+RAM Search | ${gpuCfg.gpuEmbedModel} | ${semHits.length} semantic hits + BM25F]\n${hyb.formatted}`),
              isError: false,
            };
          }
        }
      }
      const res = activeEngine.search(wsRoot, queryText, {
        maxResults,
        contextLines,
      });
      return { text: appendFederated(res.formatted), isError: !res.ok };
    }
    case 'ram_slice': {
      if (!st.enabled) return ramDisabledRes('ram_slice');
      registerWs(wsRoot);
      const res = activeEngine.slice(wsRoot, args.filePath || '', {
        symbol: args.symbol || '',
        section: args.section || '',
        startLine: args.startLine || 1,
        endLine: args.endLine,
        skeleton: Boolean(args.skeleton),
        callGraph: Boolean(args.callGraph),
        query: args.query || '',
        maxChars: args.maxChars || 3200,
      });
      if (res?.ok && res?.file && typeof activeEngine.scheduleTrajectoryPrefetch === 'function') {
        try {
          activeEngine.scheduleTrajectoryPrefetch(wsRoot, [res.file], {
            source: 'ram_slice',
            maxNeighbors: 6,
            debounceMs: 50,
          });
        } catch {}
      }
      return { text: res.formatted, isError: !res.ok };
    }
    case 'ram_context_pack': {
      if (!st.enabled) return ramDisabledRes('ram_context_pack');
      registerWs(wsRoot);
      const promptText = String(args.prompt || '');
      const warmSemanticHits = await peekWarmSemanticTargets(wsRoot, promptText, {
        topK: 6,
        minSim: 0.38,
        timeoutMs: 150,
        recordTelemetry: true,
      });
      const res = activeEngine.getContextPack(wsRoot, promptText, {
        maxChars: args.maxChars || 4800,
        warmSemanticHits,
        phase: args.phase || 'auto',
        toon: Boolean(args.toon),
      });
      return { text: res.formatted, isError: !res.ok };
    }
    case 'ram_warm_workspace': {
      if (!st.enabled) return ramDisabledJsonRes();
      registerWs(wsRoot);
      const res = await activeEngine.warmWorkspaceAsync(wsRoot, { maxFiles: args.maxFiles || 30000 });
      return { text: JSON.stringify(res, null, 2), isError: !res.ok };
    }
    case 'ram_stats': {
      if (args.evictTarget) {
        const ev = activeEngine.evict(args.evictTarget);
        pruneEvictedWorkspacesState(args.evictTarget);
        return { text: canonicalizeJson({ evicted: ev, stats: activeEngine.getStats() }, 2), isError: false };
      }
      return { text: canonicalizeJson(activeEngine.getStats(), 2), isError: false };
    }
    case 'gpu_distill': {
      let res;
      if (args.filePath) {
        res = await distillLocalFile({
          filePath: args.filePath,
          workspaceRoot: wsRoot,
          startLine: args.startLine,
          endLine: args.endLine,
          query: args.query || '',
          mode: args.mode || 'general',
          maxOutputTokens: args.maxOutputTokens || 450,
        });
      } else if (args.text) {
        res = await distillText({
          text: args.text,
          workspaceRoot: wsRoot,
          query: args.query || '',
          mode: args.mode || 'general',
          maxOutputTokens: args.maxOutputTokens || 450,
        });
      } else {
        return { text: 'GPU Distill error: provide filePath or text.', isError: true };
      }
      if (!res.ok) {
        return { text: `GPU Distill unavailable: ${res.error}`, isError: true };
      }
      const fileTag = res.sourceFile ? ` | file: ${path.basename(res.sourceFile)}` : '';
      const header = `[🎮 Local GPU Digest | ${res.model} | ${res.latencyMs}ms | saved ~${res.savedTokensEstimate} tok (${res.originalChars}->${res.distilledChars} chars)${fileTag}]`;
      return { text: `${header}\n${res.summary}`, isError: false };
    }
    case 'gpu_semantic_search': {
      if (!st.enabled) return ramDisabledRes('gpu_semantic_search');
      registerWs(wsRoot);
      const res = await activeEngine.searchSemantic(wsRoot, args.query || '', {
        maxResults: args.maxResults || 6,
        contextLines: args.contextLines ?? 2,
      });
      const prefix = formatSemanticSearchHeader(res);
      return { text: prefix + res.formatted, isError: !res.ok };
    }
    case 'gpu_status': {
      const action = args.action || 'status';
      if (action === 'unload') {
        const u = await unloadAllModels();
        return { text: JSON.stringify(u, null, 2), isError: !u.ok };
      }
      if (action === 'enforce_cap') {
        const capRes = await enforceVramCapInOllama();
        return { text: canonicalizeJson(capRes, 2), isError: !capRes.ok };
      }
      if (action === 'warm_host_ram') {
        const warmRes = await warmGgufModelsInHostRam({ force: true });
        return { text: canonicalizeJson(warmRes, 2), isError: !warmRes.ok };
      }
      if (action === 'warm_index') {
        if (!st.enabled) return ramDisabledJsonRes();
        registerWs(wsRoot);
        const warmRes = await activeEngine.warmWorkspaceAsync(wsRoot);
        const ws = warmRes?.files
          ? warmRes
          : (warmRes?.ok && typeof activeEngine.getOrCreateWorkspace === 'function'
              ? activeEngine.getOrCreateWorkspace(wsRoot)
              : null);
        if (!ws || !ws.files) return { text: 'Invalid workspaceRoot', isError: true };
        const wRes = await warmWorkspaceVectorsOnce(ws.absRoot, ws.files, {
          maxNewFiles: 300,
          ensureEmbed: true,
        });
        return { text: JSON.stringify(wRes, null, 2), isError: !wRes.ok };
      }
      const snap = await getGpuStatusSnapshot();
      return { text: canonicalizeJson(snap, 2), isError: false };
    }
    case 'lsp_diagnostics': {
      if (st.lspBridgeEnabled === false) return lspDisabledRes();
      const fileArg = String(safeArgs.filePath || '').trim();
      if (!fileArg) return { text: 'LSP error: filePath is required.', isError: true };
      const sec = validateLspTargetPath(wsRoot, fileArg, 'lsp_diagnostics');
      if (!sec.allow) return { text: sec.reason, isError: true };
      const ws = st.enabled ? activeEngine.getOrCreateWorkspace(wsRoot) : null;
      const relCand = path.isAbsolute(fileArg) ? path.relative(wsRoot, fileArg).replace(/\\/g, '/') : fileArg.replace(/\\/g, '/');
      const entry = ws
        ? (typeof activeEngine.resolveWorkspaceEntry === 'function'
            ? activeEngine.resolveWorkspaceEntry(ws, fileArg)
            : ws?.files?.get?.(relCand))
        : null;
      const ramBuf = entry?.buf;
      const res = await lspBridge.checkFileDiagnostics(
        wsRoot,
        fileArg,
        ramBuf ? ramBuf.toString('utf8') : undefined,
        {
          timeoutMs: safeArgs.timeoutMs || 350,
          waitFresh: true,
          serverCmdOverride: safeOpts.lspServerCmdOverride,
        }
      );
      if (!res.available) {
        return { text: `LSP unavailable for ${relCand} (language server not installed).`, isError: false };
      }
      return { text: canonicalizeJson(res, 2), isError: false };
    }
    case 'lsp_references': {
      if (st.lspBridgeEnabled === false) return lspDisabledRes();
      const fileArg = String(safeArgs.filePath || '').trim();
      if (!fileArg) return { text: 'LSP error: filePath is required.', isError: true };
      const sec = validateLspTargetPath(wsRoot, fileArg, 'lsp_references');
      if (!sec.allow) return { text: sec.reason, isError: true };
      const res = await lspBridge.queryReferencesAndHover(
        wsRoot,
        fileArg,
        safeArgs.line ?? (safeArgs.zeroIndexed ? 0 : 1),
        safeArgs.character ?? 0,
        {
          oneBased: safeArgs.zeroIndexed !== true,
          includeDeclaration: safeArgs.includeDeclaration !== false,
          timeoutMs: safeArgs.timeoutMs || 550,
          serverCmdOverride: safeOpts.lspServerCmdOverride,
        }
      );
      if (!res.available) {
        return { text: `LSP references unavailable for ${fileArg} (language server not installed).`, isError: false };
      }
      return { text: canonicalizeJson(res, 2), isError: false };
    }
    case 'lsp_code_actions': {
      if (st.lspBridgeEnabled === false) return lspDisabledRes();
      const fileArg = String(safeArgs.filePath || '').trim();
      if (!fileArg) return { text: 'LSP error: filePath is required.', isError: true };
      const sec = validateLspTargetPath(wsRoot, fileArg, 'lsp_code_actions');
      if (!sec.allow) return { text: sec.reason, isError: true };
      const res = await lspBridge.requestFastCodeActions(wsRoot, fileArg, {
        apply: Boolean(safeArgs.apply),
        timeoutMs: safeArgs.timeoutMs || 550,
        serverCmdOverride: safeOpts.lspServerCmdOverride,
      });
      if (!res.available) {
        return { text: `LSP code actions unavailable for ${fileArg} (language server not installed).`, isError: false };
      }
      return { text: canonicalizeJson(res, 2), isError: false };
    }
    case 'git_bisect_auto': {
      const stepTimeoutMs = safeArgs.timeoutMs || 20000;
      const overallTimeoutMs = safeArgs.overallTimeoutMs || Math.min(120_000, Math.max(15_000, stepTimeoutMs * 4));
      const res = await runMcpAsyncJobSubprocess(
        'git_bisect_auto',
        {
          workspaceRoot: wsRoot,
          goodRef: safeArgs.goodRef || '',
          badRef: safeArgs.badRef || 'HEAD',
          testCommand: safeArgs.testCommand || '',
          timeoutMs: stepTimeoutMs,
        },
        overallTimeoutMs
      );
      return { text: canonicalizeJson(res, 2), isError: !res.ok };
    }
    case 'mutation_guard_check': {
      const maxMutants = Math.max(1, Math.min(20, Math.floor(Number(safeArgs.maxMutants) || 4)));
      const stepTimeoutMs = Math.max(1000, Math.min(30_000, Number(safeArgs.timeoutMs) || 15_000));
      const explicitOverall = Number(safeArgs.overallTimeoutMs);
      const overallTimeoutMs = (Number.isFinite(explicitOverall) && explicitOverall > 0)
        ? Math.max(2000, Math.min(180_000, Math.round(explicitOverall)))
        : Math.min(120_000, Math.max(20_000, (maxMutants + 1) * stepTimeoutMs + 4000));
      const totalBudgetMs = Math.max(1500, overallTimeoutMs - 2500);
      const runAsyncJob = typeof safeOpts.runAsyncJobFn === 'function' ? safeOpts.runAsyncJobFn : runMcpAsyncJobSubprocess;
      const res = await runAsyncJob(
        'mutation_guard_check',
        {
          workspaceRoot: wsRoot,
          filePath: safeArgs.filePath || '',
          testFilePath: safeArgs.testFilePath || '',
          maxMutants,
          timeoutMs: stepTimeoutMs,
          totalBudgetMs,
        },
        overallTimeoutMs
      );
      return { text: canonicalizeJson(res, 2), isError: !res.ok };
    }
    case 'ram_graph_query': {
      if (!st.enabled) return ramDisabledRes('ram_graph_query');
      registerWs(wsRoot);
      const isEphemeral = isEphemeralOrScratchWorkspace(wsRoot) || isEphemeralTestWorkspace(wsRoot);
      const res = activeEngine.queryKnowledgeGraph(wsRoot, {
        mode: safeArgs.mode || 'summary',
        from: safeArgs.from || '',
        to: safeArgs.to || '',
        target: safeArgs.target || '',
        maxDepth: safeArgs.maxDepth,
        direction: safeArgs.direction || 'both',
        maxClusters: safeArgs.maxClusters,
        maxGodNodes: safeArgs.maxGodNodes,
        startWatcher: !isEphemeral,
      });
      return { text: res.formatted, isError: !res.ok };
    }
    case 'ram_ccr_retrieve': {
      const hub = safeOpts.knowledgeHub || knowledgeHub;
      const res = hub.retrieveCcrBlob({
        hash: safeArgs.hash || '',
        query: safeArgs.query || '',
        startLine: safeArgs.startLine ?? 1,
        endLine: safeArgs.endLine ?? 0,
        maxChars: safeArgs.maxChars ?? 6000,
      });
      if (!res.ok) {
        return { text: `CCR retrieve failed (${res.error || 'unknown'}) for hash "${String(safeArgs.hash || '')}".`, isError: true };
      }
      const header = `[📦 CCR #${res.hash} | ${res.source}${res.commandHint ? ` | ${res.commandHint.slice(0, 60)}` : ''} | L${res.returnedStartLine}-${res.returnedEndLine}/${res.totalLines}${res.matchCount ? ` | matches:${res.matchCount}` : ''}${res.truncated ? ' | truncated' : ''}]`;
      return { text: res.text ? `${header}\n${res.text}` : `${header}\n(no matching lines)`, isError: false };
    }
    case 'ram_memory_recall': {
      const hub = safeOpts.knowledgeHub || knowledgeHub;
      const mode = String(safeArgs.mode || 'index').toLowerCase();
      if (mode === 'timeline') {
        const res = hub.getSessionEpisodeTimeline({
          workspaceRoot: wsRoot,
          anchorId: safeArgs.anchorId || (Array.isArray(safeArgs.ids) ? safeArgs.ids[0] : ''),
          before: safeArgs.before ?? 2,
          after: safeArgs.after ?? 2,
        });
        return { text: canonicalizeJson(res, 2), isError: !res.ok };
      }
      if (mode === 'details') {
        const ids = Array.isArray(safeArgs.ids)
          ? safeArgs.ids
          : (safeArgs.anchorId ? [safeArgs.anchorId] : []);
        const res = hub.getSessionEpisodesByIds({ workspaceRoot: wsRoot, ids });
        return { text: canonicalizeJson(res, 2), isError: !res.ok };
      }
      const res = hub.searchSessionEpisodes({
        workspaceRoot: wsRoot,
        query: safeArgs.query || '',
        kind: safeArgs.kind || '',
        limit: safeArgs.limit ?? 8,
      });
      return { text: canonicalizeJson(res, 2), isError: !res.ok };
    }
    case 'ram_batch_query': {
      if (!st.enabled) return ramDisabledRes('ram_batch_query');
      registerWs(wsRoot);
      const res = executeRamBatchQuery(activeEngine, wsRoot, safeArgs, {
        startWatcher: !safeOpts.engine,
      });
      return { text: res.text, isError: Boolean(res.isError || res.hasValidationError) };
    }
    default:
      return { text: `Unknown tool: ${name}`, isError: true };
  }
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
        capabilities: { tools: {} },
        serverInfo: { name: 'antigravity-ram-memory', version: '1.0.0' },
      },
    });
  }

  if (method === 'ping') {
    return sendRpcMessage({ jsonrpc: '2.0', id, result: {} });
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
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: out.text }],
            isError: Boolean(out.isError),
          },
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
    process.stdin.on('end', () => {
      let out = { ok: false, error: `Unknown async job: ${jobName}` };
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const payload = raw ? JSON.parse(raw) : {};
        if (jobName === 'git_bisect_auto') {
          out = runAutomatedGitBisect(payload);
        } else if (jobName === 'mutation_guard_check') {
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
