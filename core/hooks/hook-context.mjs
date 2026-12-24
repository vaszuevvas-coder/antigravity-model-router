/**
 * @file hook-context.mjs
 * @description Shared hook paths, payload extractors, RAM daemon IPC client,
 * router-state loader, stdin reader, and lazy dependency registry for core/hook-runner.mjs.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeReadJsonSync, updateJsonAtomicSync } from '../safe-json.mjs';
import { pruneObjectMapByTimestamp, resolveTunnelCacheDir } from '../cache-dir.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = join(__dirname, '..', '..');
export const ROUTER_STATE_FILE = join(PLUGIN_ROOT, 'router-state.json');
export const getCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
export const getRamDaemonFile = () => join(getCacheDir(), 'ram-daemon.json');
export const getPostCmdHintsFile = () => join(getCacheDir(), 'post-cmd-hints.json');
export const getPreEditSnapshotFile = () => join(getCacheDir(), 'pre-edit-last.json');
export const getPostInvocationGuardFile = () => join(getCacheDir(), 'post-invocation-guard.json');
export const getWorkflowWaveLeaseFile = () => join(getCacheDir(), 'workflow-wave-lease.json');

export const MAX_WORKFLOW_LEASE_TTL_MS = 45 * 60 * 1000;
export const WAVE_LEASE_PROMPT_RE = /\[WAVE_LEASE:([a-f0-9]{16,64})\]/i;
export const SAFE_WAVE_LEASE_TOKEN_RE = /^[a-f0-9]{16,64}$/i;
export const MAX_PRE_EDIT_SNAPSHOT_BYTES = 256 * 1024;
export const MAX_TURN_ENTRIES = 64;
export const TURN_ENTRY_TTL_MS = 2 * 60 * 60 * 1000;
export const SMART_READ_CAP_THRESHOLD_LINES = 300;
export const SMART_READ_CAP_END_LINE = 150;
export const SMART_READ_LARGE_BYTES = 2 * 1024 * 1024;
export const NON_TEXT_READ_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.pdf',
  '.mp4', '.webm', '.mov', '.mp3', '.wav', '.ogg', '.zip', '.gz',
  '.tar', '.7z', '.bin', '.exe', '.dll', '.so', '.dylib', '.wasm',
  '.ttf', '.woff', '.woff2',
]);
export const HAS_EXPLICIT_CODE_ANCHOR_RE = /(?:[a-z0-9_.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|html|css|md|py|go|rs|sh|bat)\b|[\\/][a-zA-Z0-9_.-]+|`[^`]+`|\b[a-z]+[A-Z][a-zA-Z0-9]*\b|\b[a-zA-Z0-9]+_[a-zA-Z0-9_]+\b|\b(?:Error|TypeError|ReferenceError|SyntaxError|EACCES|ENOENT|npm|vitest|pytest)\b)/;
export const MODEL_SWITCH_PAUSE_REPLY_RE = /(?:пауз[аеыу].*модел|заверш(?:ить|и)\s+ход.*модел|смен[иыуть].*модел|переключ[иыуть].*модел|end\s+turn.*switch.*model|pause.*switch.*model)/i;
export const POST_TOOL_SOFT_DEADLINE_MS = 12_000;


export function resolveToolFilePath(filePath = '', wsPath = '') {
  const trimmed = String(filePath || '').trim();
  if (!trimmed) return '';
  if (/^(?:file:\/\/|\\\\|\/\/)/i.test(trimmed)) return trimmed;
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return wsPath ? resolve(wsPath, trimmed) : resolve(trimmed);
}

export function detectSystemWakeupOrPlanReview(payload = {}, userInput = '') {
  const candidates = [
    payload?.lastUserInput,
    payload?.prompt,
    payload?.userInput,
    payload?.userPrompt,
    payload?.systemMessage,
    userInput,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim());

  const isPlanReview =
    payload?.isPlanReview === true ||
    candidates.some((t) => /\[plan review(?:\s+due)?\]/i.test(t));

  const isBackgroundWakeup = candidates.some((t) =>
    /^(?:\[board\]\s+the latest message is #\d+|\[Message\]\s+timestamp=|\[(?:background|task|subagent|timer|schedule)\b|<SYSTEM_MESSAGE>|The following is a <SYSTEM_MESSAGE>)/i.test(t)
  );

  return { isPlanReview, isBackgroundWakeup };
}


export function resolveUserLanguage(state = {}) {
  const raw = typeof state?.uiLanguage === 'string' ? state.uiLanguage.trim().toLowerCase() : '';
  if (raw === 'en') return 'en';
  if (raw === 'ru') return 'ru';
  return 'en';
}

export function extractWorkspacePath(payload = {}, fallback = process.cwd()) {
  return (
    payload?.workspacePaths?.[0] ||
    payload?.workspacePath ||
    payload?.workspaceRoot ||
    payload?.cwd ||
    fallback
  );
}

export function extractUserInput(payload = {}) {
  return String(payload?.lastUserInput || payload?.prompt || payload?.userInput || payload?.userPrompt || '');
}

export function extractToolArgs(payload = {}) {
  const toolCall = payload?.toolCall || {};
  const raw = toolCall.args || toolCall.arguments || payload?.toolArgs || payload?.args || payload?.arguments || {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

export function extractFilePath(args = {}) {
  return String(args?.Path || args?.TargetFile || args?.AbsolutePath || args?.TargetPath || args?.path || args?.filePath || '');
}

export function resolvePrefixStabilityConvoId(payload = {}, swarmCtx = null) {
  if (swarmCtx?.role === 'swarm_worker' && swarmCtx?.isolationKey) {
    return String(swarmCtx.isolationKey);
  }
  return String(payload?.conversationId || 'default');
}

export function resolveTaskProgressWorkspace(payload = {}) {
  return extractWorkspacePath(payload, '');
}


export function enqueuePostCommandHint(convoKey = 'default', hintText = '') {
  const cleanHint = typeof hintText === 'string' ? hintText.trim() : '';
  if (!cleanHint) return;
  const key = String(convoKey || 'default');
  try {
    updateJsonAtomicSync(getPostCmdHintsFile(), () => ({ queues: {} }), (qState) => {
      const queues = qState && typeof qState.queues === 'object' && !Array.isArray(qState.queues)
        ? { ...qState.queues }
        : {};
      const now = Date.now();
      for (const [k, list] of Object.entries(queues)) {
        if (!Array.isArray(list)) {
          delete queues[k];
          continue;
        }
        const fresh = list.filter((it) => it && it.text && (!it.ts || now - it.ts <= 30 * 60 * 1000));
        if (fresh.length > 0) queues[k] = fresh;
        else delete queues[k];
      }
      const prev = Array.isArray(queues[key]) ? queues[key] : [];
      const deduped = prev.filter((it) => it && it.text !== cleanHint);
      queues[key] = [...deduped.slice(-2), { text: cleanHint, ts: now }];
      return { queues };
    }, { maxWaitMs: 800, staleLockMs: 3000 });
  } catch {}
}

export function consumePostCommandHints(convoKey = 'default') {
  if (!existsSync(getPostCmdHintsFile())) return [];
  const key = String(convoKey || 'default');
  let consumed = [];
  try {
    updateJsonAtomicSync(getPostCmdHintsFile(), () => ({ queues: {} }), (qState) => {
      const queues = qState && typeof qState.queues === 'object' && !Array.isArray(qState.queues)
        ? { ...qState.queues }
        : {};
      const now = Date.now();
      for (const [k, list] of Object.entries(queues)) {
        if (!Array.isArray(list)) {
          delete queues[k];
          continue;
        }
        const fresh = list.filter((it) => it && it.text && (!it.ts || now - it.ts <= 30 * 60 * 1000));
        if (k === key) {
          consumed = fresh.map((it) => it.text);
          delete queues[k];
        } else if (fresh.length > 0) {
          queues[k] = fresh;
        } else {
          delete queues[k];
        }
      }
      return { queues };
    }, { maxWaitMs: 800, staleLockMs: 3000 });
  } catch {}
  return consumed;
}


/**
 * Checks whether an OS PID is currently alive (<0.05ms).
 * @param {number|string} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Returns live RAM daemon candidates ordered by workspace match then newest start time.
 * @param {object} info
 * @param {string} [wsPath='']
 * @returns {Array<object>}
 */
export function rankLiveRamDaemons(info, wsPath = '') {
  if (!info || typeof info !== 'object') return [];
  const rawCandidates = [];
  if (info.instances && typeof info.instances === 'object') {
    for (const inst of Object.values(info.instances)) {
      if (inst && inst.port && inst.token && isPidAlive(inst.pid)) {
        rawCandidates.push(inst);
      }
    }
  }
  if (rawCandidates.length === 0 && info.port && info.token && isPidAlive(info.pid)) {
    rawCandidates.push(info);
  }
  if (rawCandidates.length === 0) return [];

  const deduped = [];
  const seen = new Set();
  for (const c of rawCandidates) {
    const key = `${c.pid || ''}:${c.port || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(c);
  }

  let normTarget = '';
  if (wsPath) {
    try {
      const absTarget = resolve(wsPath);
      normTarget = process.platform === 'win32' ? absTarget.toLowerCase() : absTarget;
    } catch {}
  }

  const isWsMatch = (c) =>
    Boolean(normTarget) &&
    Array.isArray(c.workspaces) &&
    c.workspaces.some((w) => {
      try {
        const nw = process.platform === 'win32' ? resolve(String(w)).toLowerCase() : resolve(String(w));
        return nw === normTarget;
      } catch {
        return false;
      }
    });

  const matching = [];
  const other = [];
  for (const c of deduped) {
    if (isWsMatch(c)) matching.push(c);
    else other.push(c);
  }
  const byNewest = (a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || ''));
  matching.sort(byNewest);
  other.sort(byNewest);
  return [...matching, ...other];
}

/**
 * Selects a live RAM daemon entry matching the workspace (or newest live daemon).
 * @param {object} info
 * @param {string} [wsPath='']
 * @returns {object|null}
 */
export function pickLiveRamDaemon(info, wsPath = '') {
  return rankLiveRamDaemons(info, wsPath)[0] || null;
}

export function querySingleRamDaemon(info, endpoint, bodyStr, timeoutMs) {
  const effectiveTimeoutMs = Math.max(20, Number(timeoutMs) || 120);
  return new Promise((resolveReq) => {
    let settled = false;
    let hardTimer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      resolveReq(val);
    };

    let req = null;
    hardTimer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finish(null);
    }, effectiveTimeoutMs);
    hardTimer.unref?.();

    try {
      req = http.request(
        {
          hostname: '127.0.0.1',
          port: Number(info.port),
          path: endpoint,
          method: 'POST',
          timeout: effectiveTimeoutMs,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyStr),
            'x-ram-token': info.token,
          },
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            try { res.resume(); } catch {}
            finish(null);
            return;
          }
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('error', () => finish(null));
          res.on('close', () => {
            if (!res.complete) finish(null);
          });
          res.on('end', () => {
            try {
              const parsed = raw ? JSON.parse(raw) : null;
              finish(parsed && typeof parsed === 'object' ? parsed : null);
            } catch {
              finish(null);
            }
          });
        }
      );
      req.on('timeout', () => {
        try { req.destroy(); } catch {}
        finish(null);
      });
      req.on('error', () => finish(null));
      req.end(bodyStr);
    } catch {
      finish(null);
    }
  });
}

/**
 * Queries the persistent in-RAM MCP daemon over localhost IPC with a strict millisecond timeout,
 * falling back across remaining live daemon instances if the primary is shutting down or unreachable.
 * Returns null silently if all daemons are offline or slow, allowing seamless disk fallback.
 * @param {string} endpoint
 * @param {object} payload
 * @param {number} [timeoutMs=60]
 * @returns {Promise<object|null>}
 */
export async function queryRamDaemon(endpoint, payload = {}, timeoutMs = 60) {
  try {
    if (!existsSync(getRamDaemonFile())) return null;
    const rawInfo = safeReadJsonSync(getRamDaemonFile(), () => null, { selfHeal: false });
    if (!rawInfo) return null;
    const candidates = rankLiveRamDaemons(rawInfo, payload?.wsPath || '').slice(0, 3);
    if (candidates.length === 0) return null;

    const bodyStr = JSON.stringify(payload || {});
    const deadline = Date.now() + Math.max(20, Number(timeoutMs) || 60);
    for (const cand of candidates) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < 10) break;
      const res = await querySingleRamDaemon(cand, endpoint, bodyStr, remainingMs);
      if (res) return res;
    }
    return null;
  } catch {
    return null;
  }
}


// Ленивые кэши модулей: каждый обработчик хука подгружает только нужные модули параллельно
export const hookDeps = {
  shadowGuard: null,
  autoVerifierMod: null,
  circuitBreaker: null,
  historyCompactor: null,
  pitfallLedger: null,
  repoMapper: null,
  toolPruner: null,
  diffPatcher: null,
  bayesianRouter: null,
  readDedup: null,
  sessionHandoff: null,
  executionTracker: null,
  skillCrystallizer: null,
  securityGuard: null,
  modelProfileMod: null,
  swarmController: null,
  swarmFileLease: null,
  localGpuMod: null,
  semanticTriageMod: null,
  obsMasker: null,
  taskProgress: null,
  knowledgeHubMod: null,
  quotaPacerMod: null,
  completionGates: null,
  frictionObserver: null,
};

export function getHookDeps() {
  return hookDeps;
}

export const depPromises = new Map();
export const DEP_LOADERS = {
  shadowGuard: () => import('../shadow-guard.mjs').then((m) => { hookDeps.shadowGuard = m; return m; }),
  autoVerifierMod: () => import('../auto-verifier.mjs').then((m) => { hookDeps.autoVerifierMod = m; return m; }),
  circuitBreaker: () => import('../circuit-breaker.mjs').then((m) => { hookDeps.circuitBreaker = m; return m; }),
  historyCompactor: () => import('../history-compactor.mjs').then((m) => { hookDeps.historyCompactor = m; return m; }),
  pitfallLedger: () => import('../pitfall-ledger.mjs').then((m) => { hookDeps.pitfallLedger = m; return m; }),
  repoMapper: () => import('../repo-mapper.mjs').then((m) => { hookDeps.repoMapper = m; return m; }),
  toolPruner: () => import('../tool-pruner.mjs').then((m) => { hookDeps.toolPruner = m; return m; }),
  diffPatcher: () => import('../diff-patcher.mjs').then((m) => { hookDeps.diffPatcher = m; return m; }),
  bayesianRouter: () => import('../bayesian-router.mjs').then((m) => { hookDeps.bayesianRouter = m; return m; }),
  readDedup: () => import('../read-dedup.mjs').then((m) => { hookDeps.readDedup = m; return m; }),
  sessionHandoff: () => import('../session-handoff.mjs').then((m) => { hookDeps.sessionHandoff = m; return m; }),
  executionTracker: () => import('../execution-tracker.mjs').then((m) => { hookDeps.executionTracker = m; return m; }),
  skillCrystallizer: () => import('../skill-crystallizer.mjs').then((m) => { hookDeps.skillCrystallizer = m; return m; }),
  securityGuard: () => import('../security-guard.mjs').then((m) => { hookDeps.securityGuard = m; return m; }),
  modelProfileMod: () => import('../model-profile.mjs').then((m) => { hookDeps.modelProfileMod = m; return m; }),
  swarmController: () => import('../swarm-controller.mjs').then((m) => { hookDeps.swarmController = m; return m; }),
  swarmFileLease: () => import('../swarm-file-lease.mjs').then((m) => { hookDeps.swarmFileLease = m; return m; }),
  localGpuMod: () => import('../local-gpu-engine.mjs').then((m) => { hookDeps.localGpuMod = m; return m; }),
  semanticTriage: () => import('../semantic-triage.mjs').then((m) => { hookDeps.semanticTriageMod = m; return m; }),
  obsMasker: () => import('../obs-masker.mjs').then((m) => { hookDeps.obsMasker = m; return m; }),
  taskProgress: () => import('../task-progress.mjs').then((m) => { hookDeps.taskProgress = m; return m; }),
  knowledgeHub: () => import('../sqlite-knowledge-hub.mjs').then((m) => { hookDeps.knowledgeHubMod = m; return m; }),
  quotaPacer: () => import('../quota-pacer.mjs').then((m) => { hookDeps.quotaPacerMod = m; return m; }),
  completionGates: () => import('../completion-gates.mjs').then((m) => { hookDeps.completionGates = m; return m; }),
  frictionObserver: () => import('../friction-observer.mjs').then((m) => { hookDeps.frictionObserver = m; return m; }),
  cpuWorkerPool: () => import('../cpu-worker-pool.mjs').then((m) => m),
  floatingHud: () => import('../floating-hud.mjs').then((m) => m),
  runtimeWiretap: () => import('../runtime-wiretap.mjs').then((m) => m),
  cpuMutationGuard: () => import('../cpu-mutation-guard.mjs').then((m) => m),
  shortcutDebt: () => import('../shortcut-debt-ledger.mjs').then((m) => m),
};


export function loadDepsByNames(names = []) {
  return Promise.all(
    names.map((name) => {
      if (!depPromises.has(name)) {
        const loader = DEP_LOADERS[name];
        const p = loader ? loader().catch(() => null) : Promise.resolve(null);
        depPromises.set(name, p);
      }
      return depPromises.get(name);
    })
  );
}

export async function ensureHookDeps(eventName, toolName = '') {
  switch (eventName) {
    case 'SessionStart':
      return loadDepsByNames(['pitfallLedger', 'sessionHandoff', 'executionTracker', 'modelProfileMod', 'swarmController', 'taskProgress']);
    case 'PreInvocation':
      return loadDepsByNames([
        'circuitBreaker',
        'autoVerifierMod',
        'historyCompactor',
        'toolPruner',
        'bayesianRouter',
        'executionTracker',
        'skillCrystallizer',
        'sessionHandoff',
        'modelProfileMod',
        'swarmController',
        'localGpuMod',
        'repoMapper',
        'taskProgress',
      ]);
    case 'PreToolUse':
      if (toolName === 'ask_question' || toolName === 'invoke_subagent' || toolName === 'swarm' || toolName === 'exit_plan_mode' || toolName === 'update_steps') {
        return loadDepsByNames(['swarmController', 'modelProfileMod', 'taskProgress']);
      }
      if (toolName === 'read_file') {
        return loadDepsByNames(['swarmController', 'swarmFileLease', 'securityGuard', 'readDedup', 'modelProfileMod', 'taskProgress']);
      }
      if (toolName === 'run_command') {
        return loadDepsByNames(['swarmController', 'securityGuard', 'taskProgress']);
      }
      return loadDepsByNames([
        'swarmController',
        'swarmFileLease',
        'readDedup',
        'modelProfileMod',
        'securityGuard',
        'diffPatcher',
        'shadowGuard',
        'circuitBreaker',
        'autoVerifierMod',
        'pitfallLedger',
        'taskProgress',
      ]);
    case 'PostToolUse':
      if (toolName === 'ask_question') {
        return loadDepsByNames(['swarmController', 'sessionHandoff', 'taskProgress']);
      }
      if (toolName === 'run_command') {
        return loadDepsByNames(['swarmController', 'circuitBreaker', 'executionTracker', 'obsMasker', 'localGpuMod', 'securityGuard', 'taskProgress', 'sessionHandoff', 'knowledgeHub', 'completionGates', 'frictionObserver']);
      }
      return loadDepsByNames([
        'swarmController',
        'swarmFileLease',
        'shadowGuard',
        'readDedup',
        'autoVerifierMod',
        'circuitBreaker',
        'bayesianRouter',
        'pitfallLedger',
        'modelProfileMod',
        'executionTracker',
        'sessionHandoff',
        'securityGuard',
        'taskProgress',
        'completionGates',
        'frictionObserver',
        'knowledgeHub',
      ]);
    case 'Stop':
      return loadDepsByNames(['swarmController', 'swarmFileLease', 'taskProgress', 'executionTracker', 'sessionHandoff', 'knowledgeHub', 'completionGates']);
    default:
      return [];
  }
}


export function getRouterStateFile() {
  const envPath = typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' ? process.env.TUNNEL_TEST_STATE_PATH.trim() : '';
  return envPath ? resolve(envPath) : ROUTER_STATE_FILE;
}

/**
 * Читает текущие настройки router-state.json.
 * @returns {object}
 */
export function loadRouterState() {
  try {
    const stateFile = getRouterStateFile();
    if (existsSync(stateFile)) {
      const parsed = safeReadJsonSync(stateFile, () => ({}), { selfHeal: false });
      const safeObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      return applyHookProfileOverrides(safeObj);
    }
  } catch (err) {
    console.error('[hook] Failed to read router-state.json:', err);
  }
  return applyHookProfileOverrides({});
}

export const VALID_HOOK_PROFILES = new Set(['minimal', 'standard', 'strict']);

/**
 * Applies Hook Strictness Profile overrides (`minimal` | `standard` | `strict`)
 * with optional `TUNNEL_HOOK_PROFILE` environment override.
 * @param {object} [rawState={}]
 * @param {object} [env=process.env]
 * @returns {object}
 */
export function applyHookProfileOverrides(rawState = {}, env = process.env) {
  const base = rawState && typeof rawState === 'object' && !Array.isArray(rawState) ? { ...rawState } : {};
  const rawEnv = typeof env?.TUNNEL_HOOK_PROFILE === 'string' ? env.TUNNEL_HOOK_PROFILE.trim().toLowerCase() : '';
  const rawStateProfile = typeof base.hookProfile === 'string' ? base.hookProfile.trim().toLowerCase() : '';
  const profile = VALID_HOOK_PROFILES.has(rawEnv)
    ? rawEnv
    : (VALID_HOOK_PROFILES.has(rawStateProfile) ? rawStateProfile : 'standard');

  if (profile === 'minimal') {
    return {
      ...base,
      hookProfile: 'minimal',
      cascadeVerify: false,
      testImpactVerify: false,
      gpuPostEditCritic: false,
      mutationGuardEnabled: false,
      sentinelLocalBugBot: false,
      blastRadius: false,
      skillCrystallizer: false,
      configProtection: false,
      completionGates: false,
    };
  }
  if (profile === 'strict') {
    return {
      ...base,
      hookProfile: 'strict',
      securityGuard: true,
      securityMode: base.securityMode === 'audit_only' ? 'audit_only' : 'strict',
      configProtection: true,
      selfVerify: true,
      cascadeVerify: true,
      testImpactVerify: true,
      transactionalPatch: true,
      circuitBreaker: true,
      blastRadius: true,
      lspBridgeEnabled: true,
      completionGates: true,
    };
  }
  return { ...base, hookProfile: 'standard' };
}

export function normalizeStdinPayload(rawText) {
  const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Безопасно считывает JSON-полезную нагрузку из stdin.
 * @returns {Promise<object>}
 */
export async function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      return resolve({});
    }
    let data = '';
    let settled = false;
    let safetyTimer = null;
    const onData = (chunk) => {
      data += chunk;
    };
    const onEnd = () => {
      finish(data);
    };
    const onError = () => {
      finish('');
    };
    const finish = (raw) => {
      if (settled) return;
      settled = true;
      if (safetyTimer) clearTimeout(safetyTimer);
      if (typeof process.stdin.removeListener === 'function') {
        process.stdin.removeListener('data', onData);
        process.stdin.removeListener('end', onEnd);
        process.stdin.removeListener('error', onError);
      }
      try { process.stdin.pause(); } catch {}
      resolve(normalizeStdinPayload(raw));
    };
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    // Таймаут безопасности при зависании дескриптора stdin
    safetyTimer = setTimeout(() => {
      finish(data);
    }, 1500);
    if (typeof safetyTimer.unref === 'function') safetyTimer.unref();
  });
}


export function recordReadBatchActivity({ convoId = 'default', toolName = '' } = {}) {
  const telemetryFile = join(getCacheDir(), 'cache-telemetry.json');
  try {
    updateJsonAtomicSync(telemetryFile, () => ({ streams: {} }), (state) => {
      const streams = state && typeof state.streams === 'object' && !Array.isArray(state.streams) ? state.streams : {};
      const now = Date.now();
      for (const [k, v] of Object.entries(streams)) {
        if (!v || (v.ts && now - v.ts > 20 * 60 * 1000)) delete streams[k];
      }
      const prev = Object.hasOwn(streams, convoId) ? streams[convoId] : { singleReadTurns: 0, readsInTurn: 0, ts: now };
      if (toolName !== 'read_file') {
        streams[convoId] = { singleReadTurns: 0, readsInTurn: 0, ts: now };
        return { streams };
      }
      streams[convoId] = {
        singleReadTurns: Number(prev.singleReadTurns || 0),
        readsInTurn: Number(prev.readsInTurn || 0) + 1,
        ts: now,
      };
      return { streams };
    }, { maxWaitMs: 600, staleLockMs: 3000 });
  } catch {}
}

/**
 * Evaluates the previous model turn at PreInvocation boundary and emits a batching advisory
 * only after 3+ separate turns each performed exactly 1 read_file.
 * @param {string} convoId
 * @returns {string}
 */
export function consumeReadBatchAdvisory(convoId = 'default') {
  const telemetryFile = join(getCacheDir(), 'cache-telemetry.json');
  if (!existsSync(telemetryFile)) return '';
  let advisory = '';
  try {
    updateJsonAtomicSync(telemetryFile, () => ({ streams: {} }), (state) => {
      const streams = state && typeof state.streams === 'object' && !Array.isArray(state.streams) ? state.streams : {};
      const cur = Object.hasOwn(streams, convoId) ? streams[convoId] : null;
      if (!cur) return { streams };
      const reads = Number(cur.readsInTurn || 0);
      let streak = Number(cur.singleReadTurns || 0);
      if (reads === 1) streak += 1;
      else if (reads >= 2) streak = 0;

      if (streak >= 3) {
        advisory = '⚡ [Gemini 4 Cache Delta >=2050 tok] 3+ sequential single reads detected — batch read_file calls in one turn (or use ram_search/ram_slice) to clear the 2,050-token cache boundary.';
        streak = 0;
      }
      streams[convoId] = { singleReadTurns: streak, readsInTurn: 0, ts: Date.now() };
      return { streams };
    }, { maxWaitMs: 800, staleLockMs: 3000 });
  } catch {}
  return advisory;
}

