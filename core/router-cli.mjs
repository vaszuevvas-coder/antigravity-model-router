#!/usr/bin/env node
/**
 * @file router-cli.mjs
 * @description Единый интерфейс командной строки (CLI) для The Tunnel v4.13.0.
 * Предоставляет команды диагностики, анализа символов, слайсинга, кодомода и резервного копирования профиля.
 */

import fs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomicWriteJsonSync, removePathWithRetry, safeReadJsonSync, sleepSync, updateJsonAtomicSync, withFileLockSync } from './safe-json.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';
import { DEFAULT_STATE, sanitizeStatePatch } from '../sidecars/panel/lib/panel-state-skills.mjs';
import { diffRepoChronos, findDeadExports, findSymbolUsagesAcrossRepo } from './repo-mapper.mjs';
import {
  appendLearnedPatternAi,
  distillPitfallsIntoSkillsAi,
  evolveReadyInstincts,
  listCrystallizedSkills,
} from './skill-crystallizer.mjs';
import { auditAgentEnvironment } from './agent-shield.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';
import { checkProjectCompletionInvariants, initAcceptanceGatesMarkdown } from './completion-gates.mjs';
import { scanShortcutDebt } from './shortcut-debt-ledger.mjs';
import { listOpenSpecDeltas, listReusableBlocks, readOpenSpecDelta, saveReusableBlock, upsertOpenSpecDelta } from './reusable-blocks-specs.mjs';
import { aggregateEvalIteration, initSkillEvalsTemplate } from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';
import { formatProjectSetupReport, recommendProjectSetup } from './project-setup-recommender.mjs';
import { importSkillFromSource, searchSkillsCatalog } from './skill-registry-bridge.mjs';
import { clearExpiredComboCooldowns, DEFAULT_COMBO_CHAINS, recordComboProviderCooldown, resolveComboFailoverTarget } from './quota-pacer.mjs';
import { auditAllSkills, auditSkill } from '../skills/skill-architect/scripts/audit-skill.mjs';
import { extractVariableSlice } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';
import { runCodemod } from '../skills/ast-codemod-refactor/scripts/run-codemod.mjs';
import { applySymbolReplacement } from './diff-patcher.mjs';
import { normalizeLang, readActiveUiLanguage } from './i18n.mjs';
import { formatPostCompactionLedger, getSessionHandoff } from './session-handoff.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const getCacheDir = () => resolveTunnelCacheDir(PLUGIN_ROOT);
const ROUTER_STATE_FILE = join(PLUGIN_ROOT, 'router-state.json');

function getRouterStateFile() {
  const envPath = typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' ? process.env.TUNNEL_TEST_STATE_PATH.trim() : '';
  if (envPath) return resolve(envPath);
  if (process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1') return ROUTER_STATE_FILE;

  const installedStateFile = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
  const normCmp = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  if (normCmp(installedStateFile) !== normCmp(ROUTER_STATE_FILE) && fs.existsSync(installedStateFile)) {
    let useInstalledFallback = !fs.existsSync(ROUTER_STATE_FILE);
    if (!useInstalledFallback) {
      const localState = safeReadJsonSync(ROUTER_STATE_FILE, null, { selfHeal: false });
      if (!localState || (localState.onboardingCompleted === false && localState.hardwareProfiled === false)) {
        useInstalledFallback = true;
      }
    }
    if (useInstalledFallback) return installedStateFile;
  }
  return ROUTER_STATE_FILE;
}

const GUARDRAIL_KEYS = [
  'repoMap',
  'toolPruning',
  'diffOnly',
  'obsMasking',
  'selfVerify',
  'cascadeVerify',
  'shadowCheckpoints',
  'transactionalPatch',
  'blastRadius',
  'circuitBreaker',
  'historyCompaction',
  'pitfallLedger',
  'thinkingLimiter',
  'pageRankGraph',
  'zeroTurnSlices',
  'bayesianRouter',
  'testImpactVerify',
  'sessionHandoff',
  'readDedup',
  'skillCrystallizer',
  'securityGuard',
  'configProtection',
  'completionGates',
  'ramCacheEnabled',
  'ramAutoWarmOnSessionStart',
  'gpuEnabled',
  'gpuAutoStart',
  'gpuAutoDistillLogs',
  'gpuSemanticSearch',
  'gpuShowPreTaskAdvice',
  'gpuUnloadOnExit',
  'gpuPostEditCritic',
  'cpuMulticoreEnabled',
  'cpuTrigramIndex',
  'cpuCrossRerank',
  'cpuParallelVerify',
  'orchestratorSmartSynergy',
  'swarmAutoVerifier',
  'swarmQuotaFailover',
  'showBadge',
  'confirmBeforeRun',
  'uiDesignPreviewGate',
  'ramSotaEngines',
  'gpuWarmHostRamCache',
  'cpuSotaEngines',
  'sentinelEnabled',
  'sentinelShadowGuard',
  'sentinelLocalBugBot',
  'sentinelSymbolCards',
  'sentinelSpeculativeWarm',
  'sentinelShadowTests',
  'lspBridgeEnabled',
  'sqliteKnowledgeEnabled',
  'shadowWorktreeEnabled',
  'runtimeWiretapEnabled',
  'quotaPacerEnabled',
  'composerVoiceEnabled',
  'mutationGuardEnabled',
  'floatingHudEnabled'
];

export const DEPRECATED_STATE_KEYS = [
  'recommendTeamwork',
  'recommendSkills',
  'activeSkillProfiles',
  'splitExecution',
  'chainOfDraft',
  'workerModel',
];

export function stripDeprecatedStateKeys(state = {}) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const next = { ...state };
  for (const k of DEPRECATED_STATE_KEYS) {
    delete next[k];
  }
  return next;
}

const BACKUP_CACHE_FILES = [
  { key: 'domain-priors.json', candidates: ['domain-priors.json', 'bayesian-priors.json'] },
  { key: 'pitfalls-ledger.json', candidates: ['pitfalls-ledger.json', 'pitfall-ledger.json'] },
  { key: 'session-handoff.json', candidates: ['session-handoff.json'] },
  { key: 'project-passport.json', candidates: ['project-passport.json'] }
];

function resolveRealPathOrAncestor(absCandidate) {
  let cur = resolve(absCandidate);
  const tail = [];
  let symlinkHops = 0;
  for (let i = 0; i < 512; i++) {
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        st = null;
      } else {
        return null;
      }
    }
    if (st) {
      if (st.isSymbolicLink()) {
        try {
          const realBase = fs.realpathSync(cur);
          return tail.length > 0 ? resolve(realBase, ...tail.reverse()) : realBase;
        } catch {
          if (symlinkHops >= 16) return null;
          try {
            const rawLink = fs.readlinkSync(cur).replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, '');
            const linkTarget = isAbsolute(rawLink) ? resolve(rawLink) : resolve(dirname(cur), rawLink);
            cur = tail.length > 0 ? resolve(linkTarget, ...tail.reverse()) : linkTarget;
            tail.length = 0;
            symlinkHops += 1;
            continue;
          } catch {
            return null;
          }
        }
      }
      try {
        const realBase = fs.realpathSync(cur);
        return tail.length > 0 ? resolve(realBase, ...tail.reverse()) : realBase;
      } catch {
        return null;
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    tail.push(basename(cur));
    cur = parent;
  }
  return null;
}

function resolveSafeBackupPath(backupPath = '', { allowArbitraryPath = false } = {}) {
  const cacheDir = getCacheDir();
  const defaultPath = join(cacheDir, 'router-profile-backup.json');
  let resolved = defaultPath;
  if (backupPath !== undefined && backupPath !== null && backupPath !== '') {
    if (typeof backupPath !== 'string') {
      return { ok: false, path: '', error: 'Invalid backupPath: expected a string path' };
    }
    if (backupPath.includes('\0')) {
      return { ok: false, path: '', error: 'Invalid backupPath: null bytes are not allowed' };
    }
    const trimmed = backupPath.trim();
    if (!trimmed) {
      return { ok: false, path: '', error: 'Invalid backupPath: whitespace-only path is not allowed' };
    }
    resolved = resolve(trimmed);
  }
  if (allowArbitraryPath === true) {
    return { ok: true, path: resolved };
  }
  const isInsideRoot = (candidate, rootDir) => {
    if (!candidate || !rootDir) return false;
    const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
    const rel = relative(norm(rootDir), norm(candidate));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
  };
  const realTarget = resolveRealPathOrAncestor(resolved);
  if (!realTarget) {
    return {
      ok: false,
      path: '',
      error: `Path policy blocked unresolvable backupPath: ${backupPath || resolved}`,
    };
  }
  const allowedRoots = [cacheDir, join(homedir(), '.gemini')]
    .map((root) => resolveRealPathOrAncestor(root))
    .filter(Boolean);
  if (!allowedRoots.some((root) => isInsideRoot(realTarget, root))) {
    return {
      ok: false,
      path: '',
      error: `Path policy blocked arbitrary backupPath outside .cache/~/.gemini: ${backupPath || resolved}`,
    };
  }
  return { ok: true, path: resolved };
}

/**
 * Создает полный слепок профиля маршрутизатора и кэша весов
 * @param {string} [backupPath='']
 * @param {{ allowArbitraryPath?: boolean, statePath?: string }} [options={}]
 * @returns {{ ok: boolean, path: string, keysSaved: number, formatted: string, error?: string }}
 */
export function backupRouterProfile(backupPath = '', options = {}) {
  try {
    const pathCheck = resolveSafeBackupPath(backupPath, options);
    if (!pathCheck.ok) {
      return {
        ok: false,
        path: '',
        keysSaved: 0,
        error: pathCheck.error,
        formatted: `❌ [Profile Backup Blocked] ${pathCheck.error}`,
      };
    }
    const targetPath = pathCheck.path;
    const cacheDir = getCacheDir();
    const stateFile = typeof options?.statePath === 'string' && options.statePath.trim()
      ? resolve(options.statePath.trim())
      : getRouterStateFile();
    let rawState = {};
    if (fs.existsSync(stateFile)) {
      const loadedState = safeReadJsonSync(stateFile, null, { selfHeal: false, throwOnIoError: true });
      if (!loadedState || typeof loadedState !== 'object' || Array.isArray(loadedState)) {
        if (loadedState !== null || fs.existsSync(stateFile)) {
          return {
            ok: false,
            path: targetPath,
            keysSaved: 0,
            error: `Refusing to overwrite backup: router state at ${stateFile} is corrupt or not a JSON object`,
            formatted: `❌ [Profile Backup Failed] Router state at ${stateFile} is corrupt or not a JSON object.`,
          };
        }
      } else {
        rawState = loadedState;
      }
    }
    const state = stripDeprecatedStateKeys(rawState);

    const cacheFiles = {};
    for (const item of BACKUP_CACHE_FILES) {
      for (const cand of item.candidates) {
        const candPath = join(cacheDir, cand);
        if (fs.existsSync(candPath)) {
          const content = safeReadJsonSync(candPath, null, { selfHeal: false });
          if (content !== null) {
            cacheFiles[item.key] = content;
            break;
          }
        }
      }
    }

    const pluginMeta = safeReadJsonSync(join(PLUGIN_ROOT, 'plugin.json'), {}, { selfHeal: false });
    const snapshot = {
      version: String(pluginMeta?.version || '4.13.0'),
      createdAt: new Date().toISOString(),
      state,
      cacheFiles
    };

    withFileLockSync(targetPath, () => {
      atomicWriteJsonSync(targetPath, snapshot);
    });

    // Также дублируем в ~/.gemini/router-profile-backup.json для защиты от очистки .cache (только для дефолтного пути)
    let homeBackupWarning = '';
    if (!backupPath && process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1') {
      const geminiDir = join(homedir(), '.gemini');
      const homeBackupPath = join(geminiDir, 'router-profile-backup.json');
      const isSameTarget = process.platform === 'win32'
        ? resolve(homeBackupPath).toLowerCase() === resolve(targetPath).toLowerCase()
        : resolve(homeBackupPath) === resolve(targetPath);
      if (!isSameTarget) {
        const hadExistingHomeBackup = fs.existsSync(homeBackupPath);
        try {
          if (!fs.existsSync(geminiDir)) {
            fs.mkdirSync(geminiDir, { recursive: true });
          }
          withFileLockSync(homeBackupPath, () => {
            atomicWriteJsonSync(homeBackupPath, snapshot);
          });
        } catch (homeErr) {
          if (hadExistingHomeBackup) {
            return {
              ok: false,
              path: targetPath,
              keysSaved: 0,
              error: `Failed to update existing global backup at ${homeBackupPath}: ${homeErr.message}`,
              formatted: `❌ [Profile Backup Failed] Failed to update existing global backup: ${homeErr.message}`
            };
          }
          homeBackupWarning = `Global backup mirror skipped: ${homeErr.message}`;
        }
      }
    }

    const sectionsSaved = Object.keys(cacheFiles).length + 1;
    const stateKeysCount = Object.keys(state || {}).length;
    const keysSaved = stateKeysCount > 0 ? stateKeysCount : sectionsSaved;
    return {
      ok: true,
      path: targetPath,
      keysSaved,
      sectionsSaved,
      ...(homeBackupWarning ? { warning: homeBackupWarning } : {}),
      formatted: `💾 [Profile Backup] Saved snapshot to ${targetPath} (${keysSaved} keys, ${sectionsSaved} sections preserved).`
    };
  } catch (err) {
    return {
      ok: false,
      path: backupPath,
      keysSaved: 0,
      error: err.message,
      formatted: `❌ [Profile Backup Failed] ${err.message}`
    };
  }
}

function readExistingFileRawWithRetry(filePath) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile()) {
        const err = new Error(`Target path is not a regular file: ${filePath}`);
        err.code = st.isDirectory() ? 'EISDIR' : 'EINVAL';
        throw err;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      return { existed: true, raw };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { existed: false, raw: null };
      }
      if (err?.code === 'EISDIR' || err?.code === 'ENOTDIR' || err?.code === 'EINVAL' || err?.code === 'ENAMETOOLONG' || err?.code === 'ELOOP') {
        throw err;
      }
      lastErr = err;
      if (attempt < 5 && (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES')) {
        sleepSync(5 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error(`Failed to read snapshot from ${filePath}`);
}

/**
 * Восстанавливает профиль маршрутизатора и кэшированные веса из резервной копии
 * @param {string} [backupPath='']
 * @param {{ allowArbitraryPath?: boolean, statePath?: string }} [options={}]
 * @returns {{ ok: boolean, path: string, restoredKeys: number, formatted: string, error?: string }}
 */
export function restoreRouterProfile(backupPath = '', options = {}) {
  try {
    let sourcePath = '';
    const candidates = [];
    const cacheDir = getCacheDir();
    if (backupPath) {
      const pathCheck = resolveSafeBackupPath(backupPath, options);
      if (!pathCheck.ok) {
        return {
          ok: false,
          path: '',
          restoredKeys: 0,
          error: pathCheck.error,
          formatted: `❌ [Profile Restore Blocked] ${pathCheck.error}`,
        };
      }
      candidates.push(pathCheck.path);
    } else {
      if (process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1') {
        candidates.push(join(homedir(), '.gemini', 'router-profile-backup.json'));
      }
      candidates.push(join(cacheDir, 'router-profile-backup.json'));
    }

    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        sourcePath = cand;
        break;
      }
    }

    if (!sourcePath) {
      return {
        ok: false,
        path: '',
        restoredKeys: 0,
        error: 'Backup file not found in candidates',
        formatted: '❌ [Profile Restore] No backup snapshot found.'
      };
    }

    const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
    const snapshot = safeReadJsonSync(sourcePath, null, { selfHeal: false, throwOnIoError: true });
    if (!isPlainObj(snapshot)) {
      return {
        ok: false,
        path: sourcePath,
        restoredKeys: 0,
        error: 'Invalid backup snapshot structure',
        formatted: `❌ [Profile Restore] Failed to parse backup from ${sourcePath}.`
      };
    }

    if (snapshot.state !== undefined && !isPlainObj(snapshot.state)) {
      return {
        ok: false,
        path: sourcePath,
        restoredKeys: 0,
        error: "Invalid 'state' section in backup snapshot: expected plain object",
        formatted: `❌ [Profile Restore] Invalid 'state' section in backup snapshot ${sourcePath}.`
      };
    }

    if (snapshot.cacheFiles !== undefined && !isPlainObj(snapshot.cacheFiles)) {
      return {
        ok: false,
        path: sourcePath,
        restoredKeys: 0,
        error: "Invalid 'cacheFiles' section in backup snapshot: expected plain object",
        formatted: `❌ [Profile Restore] Invalid 'cacheFiles' section in backup snapshot ${sourcePath}.`
      };
    }

    const ALLOWED_RESTORE_CACHE_MAP = new Map([
      ['bayesian-priors.json', 'domain-priors.json'],
      ['domain-priors.json', 'domain-priors.json'],
      ['pitfall-ledger.json', 'pitfalls-ledger.json'],
      ['pitfalls-ledger.json', 'pitfalls-ledger.json'],
      ['session-handoff.json', 'session-handoff.json'],
      ['project-passport.json', 'project-passport.json'],
    ]);

    const hasStatePatch = snapshot.state !== undefined;
    const cacheFiles = snapshot.cacheFiles !== undefined ? snapshot.cacheFiles : {};
    const cacheEntries = Object.entries(cacheFiles);
    if (!hasStatePatch && cacheEntries.length === 0) {
      return {
        ok: false,
        path: sourcePath,
        restoredKeys: 0,
        error: 'Empty backup snapshot: no state or cacheFiles sections to restore',
        formatted: `❌ [Profile Restore] Empty backup snapshot at ${sourcePath}.`
      };
    }

    for (const [key, data] of cacheEntries) {
      if (basename(key) !== key || key.includes('..') || key.includes('/') || key.includes('\\') || !ALLOWED_RESTORE_CACHE_MAP.has(key)) {
        return {
          ok: false,
          path: sourcePath,
          restoredKeys: 0,
          error: `Blocked unsafe or unknown cacheFiles key in backup: ${key}`,
          formatted: `❌ [Profile Restore Blocked] Unsafe cache key '${key}' in backup snapshot.`
        };
      }
      const isPitfallKey = key === 'pitfall-ledger.json' || key === 'pitfalls-ledger.json';
      const isValidCacheData = isPitfallKey
        ? (isPlainObj(data) || (Array.isArray(data) && data.every((el) => isPlainObj(el))))
        : isPlainObj(data);
      if (!isValidCacheData) {
        return {
          ok: false,
          path: sourcePath,
          restoredKeys: 0,
          error: `Invalid cacheFiles entry for '${key}': expected ${isPitfallKey ? 'object or array of objects' : 'plain object'}`,
          formatted: `❌ [Profile Restore] Invalid cache entry '${key}' in backup snapshot.`
        };
      }
    }

    const stateFile = typeof options?.statePath === 'string' && options.statePath.trim()
      ? resolve(options.statePath.trim())
      : getRouterStateFile();

    let prevStateSnap = { existed: false, raw: null };
    const prevCacheSnapshots = new Map();
    let sectionsRestored = 0;
    let stateKeysRestored = 0;
    let stateMutated = false;
    const writtenCachePaths = [];
    try {
      if (hasStatePatch) {
        const cleanPatch = sanitizeStatePatch(snapshot.state);
        withFileLockSync(stateFile, () => {
          prevStateSnap = readExistingFileRawWithRetry(stateFile);
          updateJsonAtomicSync(stateFile, () => ({}), (prevRaw) => {
            const prevState = stripDeprecatedStateKeys(prevRaw && typeof prevRaw === 'object' && !Array.isArray(prevRaw) ? prevRaw : {});
            const safeMerged = sanitizeStatePatch({ ...prevState, ...cleanPatch });
            stateKeysRestored = Object.keys(safeMerged).length;
            return {
              ...safeMerged,
              updatedAt: new Date().toISOString(),
            };
          });
        });
        stateMutated = true;
        sectionsRestored++;
      }

      if (cacheEntries.length > 0 && !fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true });
      }

      for (const [key, data] of cacheEntries) {
        const targetName = ALLOWED_RESTORE_CACHE_MAP.get(key);
        const targetPath = join(cacheDir, targetName);
        withFileLockSync(targetPath, () => {
          if (!prevCacheSnapshots.has(targetPath)) {
            prevCacheSnapshots.set(targetPath, readExistingFileRawWithRetry(targetPath));
          }
          atomicWriteJsonSync(targetPath, data);
        });
        if (!writtenCachePaths.includes(targetPath)) {
          writtenCachePaths.push(targetPath);
        }
        sectionsRestored++;
      }
    } catch (writeErr) {
      const rollbackErrors = [];
      for (let i = writtenCachePaths.length - 1; i >= 0; i--) {
        const p = writtenCachePaths[i];
        try {
          const snap = prevCacheSnapshots.get(p);
          if (snap?.existed && snap.raw !== null) {
            withFileLockSync(p, () => {
              atomicWriteJsonSync(p, snap.raw, { raw: true });
            });
          } else {
            withFileLockSync(p, () => {
              if (fs.existsSync(p)) {
                const removed = removePathWithRetry(p, { recursive: false });
                if (!removed && fs.existsSync(p)) {
                  throw new Error(`Failed to remove newly created cache file ${p}`);
                }
              }
            }, { createDir: false });
          }
        } catch (rbErr) {
          rollbackErrors.push(`cache rollback (${p}): ${rbErr?.message || rbErr}`);
        }
      }
      if (stateMutated) {
        try {
          if (prevStateSnap.existed && prevStateSnap.raw !== null) {
            withFileLockSync(stateFile, () => {
              atomicWriteJsonSync(stateFile, prevStateSnap.raw, { raw: true });
            });
          } else {
            withFileLockSync(stateFile, () => {
              if (fs.existsSync(stateFile)) {
                const removed = removePathWithRetry(stateFile, { recursive: false });
                if (!removed && fs.existsSync(stateFile)) {
                  throw new Error(`Failed to remove newly created state file ${stateFile}`);
                }
              }
            }, { createDir: false });
          }
        } catch (rbErr) {
          rollbackErrors.push(`state rollback (${stateFile}): ${rbErr?.message || rbErr}`);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new Error(`${writeErr?.message || writeErr} (rollback failures: ${rollbackErrors.join('; ')})`);
      }
      throw writeErr;
    }

    const restoredKeys = stateKeysRestored > 0 ? stateKeysRestored : sectionsRestored;
    return {
      ok: true,
      path: sourcePath,
      restoredKeys,
      sectionsRestored,
      formatted: `📂 [Profile Restore] Successfully restored snapshot from ${sourcePath} (${restoredKeys} keys, ${sectionsRestored} sections restored).`
    };
  } catch (err) {
    return {
      ok: false,
      path: backupPath,
      restoredKeys: 0,
      error: err.message,
      formatted: `❌ [Profile Restore Failed] ${err.message}`
    };
  }
}

/**
 * Возвращает сводку состояния маршрутизатора и защитных контуров
 * @param {string} [workspaceRoot=process.cwd()]
 * @returns {{ ok: boolean, version: string, activeGuardrails: number, totalGuardrails: number, strategy: string, skillsCount: number, formatted: string }}
 */
export function getRouterStatusSummary(workspaceRoot = process.cwd()) {
  const state = stripDeprecatedStateKeys(safeReadJsonSync(getRouterStateFile(), {}, { selfHeal: false }));
  const activeGuardrails = GUARDRAIL_KEYS.filter((k) => {
    const defaultEnabled = Object.hasOwn(DEFAULT_STATE, k) ? Boolean(DEFAULT_STATE[k]) : true;
    return defaultEnabled ? state[k] !== false : state[k] === true;
  }).length;
  const totalGuardrails = GUARDRAIL_KEYS.length;
  const strategy = state.strategy || 'flash_dispatcher';
  const hookProfile = state.hookProfile || 'standard';
  let skillsCount = 10;
  try {
    const skDir = join(PLUGIN_ROOT, 'skills');
    if (fs.existsSync(skDir)) {
      skillsCount = fs.readdirSync(skDir, { withFileTypes: true }).filter(d => d.isDirectory()).length;
    }
  } catch {}

  const pluginMeta = safeReadJsonSync(join(PLUGIN_ROOT, 'plugin.json'), {}, { selfHeal: false });
  const version = String(pluginMeta?.version || '4.13.0');
  const formatted = `🛡️ [Router Status] v${version} | Strategy: ${strategy} | Profile: ${hookProfile} | Guardrails: ${activeGuardrails}/${totalGuardrails} active | Skills: ${skillsCount} ready`;

  return {
    ok: true,
    version,
    activeGuardrails,
    totalGuardrails,
    strategy,
    hookProfile,
    skillsCount,
    formatted
  };
}

function canonicalCliPath(p = '') {
  if (!p) return '';
  let resolved = resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Диспетчер командной строки CLI
if (process.argv[1] && canonicalCliPath(process.argv[1]) === canonicalCliPath(fileURLToPath(import.meta.url))) {
  const rawArgs = process.argv.slice(2);
  let explicitLang = '';
  const args = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = String(rawArgs[i] || '');
    if (a.startsWith('--lang=')) {
      explicitLang = a.slice('--lang='.length).trim();
    } else if (a === '--lang' && i + 1 < rawArgs.length) {
      explicitLang = String(rawArgs[++i] || '').trim();
    } else {
      args.push(a);
    }
  }
  const cliLang = normalizeLang(explicitLang || readActiveUiLanguage(), 'en');
  const isEnCli = cliLang === 'en';
  const cmd = args[0] || 'status';

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    const pluginMeta = safeReadJsonSync(join(PLUGIN_ROOT, 'plugin.json'), {}, { selfHeal: false });
    const version = String(pluginMeta?.version || '4.13.0');
    console.log(
      isEnCli
        ? [
            `The Tunnel v${version} — CLI`,
            'Usage: node core/router-cli.mjs <command> [options] [--lang=en|ru]',
            '',
            'Commands:',
            '  Status & Health:  status, doctor, shield, gates, debt, combo',
            '  Code & AST:       usages, chronos, dead-exports, slice, patch-symbol, codemod',
            '  Memory & Specs:   memory, handoff, ccr, distill-pitfalls, spec, blocks',
            '  Skills & UI:      skills, learn, audit-skill, eval-skill, find-skills, import-skill, evolve, instincts, audit-ui',
            '  Profile & Meta:   backup, restore, --version, --help',
          ].join('\n')
        : [
            `The Tunnel v${version} — Интерфейс командной строки (CLI)`,
            'Использование: node core/router-cli.mjs <команда> [опции] [--lang=ru|en]',
            '',
            'Команды:',
            '  Статус и защита:  status, doctor, shield, gates, debt, combo',
            '  Код и AST:        usages, chronos, dead-exports, slice, patch-symbol, codemod',
            '  Память и спеки:   memory, handoff, ccr, distill-pitfalls, spec, blocks',
            '  Навыки и UI:      skills, learn, audit-skill, eval-skill, find-skills, import-skill, evolve, instincts, audit-ui',
            '  Профиль и мета:   backup, restore, --version, --help',
          ].join('\n')
    );
    process.exit(0);
  } else if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    const pluginMeta = safeReadJsonSync(join(PLUGIN_ROOT, 'plugin.json'), {}, { selfHeal: false });
    const version = String(pluginMeta?.version || '4.13.0');
    if (args.includes('--json')) {
      console.log(JSON.stringify({ ok: true, version }));
    } else {
      console.log(`v${version}`);
    }
    process.exit(0);
  } else if (cmd === 'status') {
    const dir = args[1] || process.cwd();
    const res = getRouterStatusSummary(dir);
    console.log(res.formatted);
  } else if (cmd === 'usages') {
    const symbol = args[1];
    const dir = args[2] || process.cwd();
    if (!symbol) {
      console.error('Usage: node router-cli.mjs usages <symbol> [dir]');
      process.exit(1);
    }
    const res = findSymbolUsagesAcrossRepo(dir, symbol);
    if (!res || res.ok === false) {
      console.error(res?.error || res?.formatted || `❌ [Usages Failed] Could not analyze usages for "${symbol}" in ${dir}`);
      process.exit(1);
    }
    console.log(res.formatted || JSON.stringify(res, null, 2));
  } else if (cmd === 'chronos') {
    const resetBaseline = args.includes('--reset');
    const dir = args.slice(1).find(a => !a.startsWith('--')) || process.cwd();
    const res = diffRepoChronos(dir, { resetBaseline });
    if (!res || res.ok === false) {
      console.error(res?.error || res?.formatted || `❌ [Chronos Failed] Could not diff repository at ${dir}`);
      process.exit(1);
    }
    console.log(res.formatted || JSON.stringify(res, null, 2));
  } else if (cmd === 'dead-exports') {
    const dir = args[1] || process.cwd();
    const res = findDeadExports(dir);
    if (!res || res.ok === false) {
      console.error(res?.error || res?.formatted || `❌ [Dead Exports Failed] Could not scan ${dir}`);
      process.exit(1);
    }
    console.log(res.formatted || JSON.stringify(res, null, 2));
  } else if (cmd === 'debt') {
    const debtArgs = args.slice(1);
    let dir = process.cwd();
    let marker = '';
    let asJson = false;
    let includeTests = false;
    for (let i = 0; i < debtArgs.length; i++) {
      const a = debtArgs[i];
      if ((a === '--marker' || a === '-m') && i + 1 < debtArgs.length) marker = debtArgs[++i];
      else if (a === '--json') asJson = true;
      else if (a === '--include-tests') includeTests = true;
      else if (!a.startsWith('-')) dir = a;
    }
    const res = scanShortcutDebt(dir, { marker, includeTests, lang: cliLang });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res || res.ok === false) {
      console.error(
        res?.error ||
        res?.formatted ||
        (isEnCli
          ? `❌ [Shortcut Debt Failed] Directory not found or unreadable: ${dir}`
          : `❌ [Техдолг shortcut: ошибка] Директория не найдена или недоступна: ${dir}`)
      );
    } else {
      console.log(res.formatted);
    }
    if (!res || res.ok === false) process.exit(1);
  } else if (cmd === 'slice') {
    const file = args[1];
    const symbol = args[2];
    const focusLine = args[3] ? parseInt(args[3], 10) : 0;
    if (!file || !symbol) {
      console.error('Usage: node router-cli.mjs slice <file> <symbol> [focusLine]');
      process.exit(1);
    }
    const res = extractVariableSlice(file, symbol, { focusLine });
    if (!res || res.ok === false) {
      console.error(res?.error || res?.formatted || res?.summary || `❌ [Slice Failed] Could not slice "${symbol}" in ${file}`);
      process.exit(1);
    }
    console.log(res.formatted || res.summary || JSON.stringify(res, null, 2));
  } else if (cmd === 'patch-symbol') {
    const file = args[1];
    const symbolName = args[2];
    const repFile = args[3];
    if (!file || !symbolName || !repFile) {
      console.error('Usage: node router-cli.mjs patch-symbol <file> <symbol> <replacementFile>');
      process.exit(1);
    }
    const code = fs.readFileSync(resolve(repFile), 'utf8');
    const res = applySymbolReplacement(file, symbolName, code);
    console.log(`✅ [Symbol Patch OK] ${res.symbol} [L${res.startLine}-${res.endLine}] (${res.oldBytes}->${res.newBytes}B)`);
  } else if (cmd === 'codemod') {
    let rootDir = process.cwd();
    let rootDirSet = false;
    let find = '';
    let replace = '';
    let isRegex = false;
    let wordBoundary = false;
    let dryRun = false;
    let extensions;

    const failCodemod = (msg) => {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      process.exit(1);
    };

    const codemodArgs = args.slice(1);
    for (let i = 0; i < codemodArgs.length; i++) {
      const a = codemodArgs[i];
      if (a === '--help' || a === '-h') {
        console.log('Usage: node router-cli.mjs codemod [rootDir] --find <pattern> --replace <replacement> [--regex] [--word] [--ext <.js,.mjs,...>] [--dry-run]');
        process.exit(0);
      } else if (a.startsWith('--find=')) {
        find = a.slice('--find='.length);
      } else if (a === '--find') {
        if (i + 1 >= codemodArgs.length) failCodemod('Missing value for --find');
        find = codemodArgs[++i];
      } else if (a.startsWith('--replace=')) {
        replace = a.slice('--replace='.length);
      } else if (a === '--replace') {
        if (i + 1 >= codemodArgs.length) failCodemod('Missing value for --replace');
        replace = codemodArgs[++i];
      } else if (a.startsWith('--ext=')) {
        extensions = a.slice('--ext='.length).split(',').map((s) => s.trim()).filter(Boolean);
      } else if (a === '--ext') {
        if (i + 1 >= codemodArgs.length) failCodemod('Missing value for --ext');
        extensions = codemodArgs[++i].split(',').map((s) => s.trim()).filter(Boolean);
      } else if (a === '--word') {
        wordBoundary = true;
      } else if (a === '--regex') {
        isRegex = true;
      } else if (a === '--dry-run') {
        dryRun = true;
      } else if (a.startsWith('-')) {
        failCodemod(`Unknown flag: ${a}`);
      } else {
        if (rootDirSet) failCodemod(`Unexpected positional argument: ${a}`);
        rootDir = a;
        rootDirSet = true;
      }
    }
    const res = runCodemod({
      rootDir,
      find,
      replace,
      isRegex,
      wordBoundary,
      dryRun,
      ...(extensions ? { extensions } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res || res.ok === false) process.exit(1);
  } else if (cmd === 'backup') {
    const backupPath = args[1] || '';
    const res = backupRouterProfile(backupPath, { allowArbitraryPath: true });
    if (!res || res.ok === false) {
      console.error(res?.formatted || JSON.stringify(res, null, 2));
      process.exit(1);
    }
    console.log(res.formatted || JSON.stringify(res, null, 2));
  } else if (cmd === 'restore') {
    const backupPath = args[1] || '';
    const res = restoreRouterProfile(backupPath, { allowArbitraryPath: true });
    if (!res || res.ok === false) {
      console.error(res?.formatted || JSON.stringify(res, null, 2));
      process.exit(1);
    }
    console.log(res.formatted || JSON.stringify(res, null, 2));
  } else if (cmd === 'skills') {
    let skillsWorkspaceRoot = process.cwd();
    const skillsArgs = args.slice(1);
    for (let i = 0; i < skillsArgs.length; i++) {
      const a = skillsArgs[i];
      if ((a === '--dir' || a === '-d' || a === '--workspace') && i + 1 < skillsArgs.length) {
        skillsWorkspaceRoot = resolve(skillsArgs[++i]);
      }
    }
    const skills = listCrystallizedSkills('', { workspaceRoot: skillsWorkspaceRoot });
    console.log(`💎 [Skills Registry] Total: ${skills.length}`);
    for (const s of skills) {
      const modeTag = s.isRichSkill ? 'Rich Skill' : 'Capsule';
      const learnedTag = s.learnedPatternsCount > 0 ? ` | +${s.learnedPatternsCount} learned` : '';
      console.log(`  - ${s.slug} (${modeTag}, ${s.linesCount}L${learnedTag})`);
    }
  } else if (cmd === 'learn') {
    let skillSlug = 'custom-skill';
    let pattern = '';
    let category = 'recipe';
    let verifyCmd = '';
    let learnWorkspaceRoot = process.cwd();
    const triggers = [];

    const learnArgs = args.slice(1);
    for (let i = 0; i < learnArgs.length; i++) {
      const a = learnArgs[i];
      if ((a === '--skill' || a === '-s') && i + 1 < learnArgs.length) {
        skillSlug = learnArgs[++i];
      } else if ((a === '--pattern' || a === '-p') && i + 1 < learnArgs.length) {
        pattern = learnArgs[++i];
      } else if ((a === '--category' || a === '-c') && i + 1 < learnArgs.length) {
        category = learnArgs[++i];
      } else if ((a === '--verify' || a === '-v') && i + 1 < learnArgs.length) {
        verifyCmd = learnArgs[++i];
      } else if ((a === '--dir' || a === '-d' || a === '--workspace') && i + 1 < learnArgs.length) {
        learnWorkspaceRoot = resolve(learnArgs[++i]);
      } else if ((a === '--trigger' || a === '-t') && i + 1 < learnArgs.length) {
        triggers.push(learnArgs[++i]);
      } else if (!a.startsWith('-') && !pattern) {
        pattern = a;
      }
    }

    if (!pattern) {
      console.error('Usage: node router-cli.mjs learn --skill <slug> --pattern "<verified lesson>" [--category recipe|invariant] [--trigger <kw>] [--dir <workspace>]');
      process.exit(1);
    }

    const res = await appendLearnedPatternAi({
      slug: skillSlug,
      pattern,
      category,
      triggers,
      verifyCmd,
      workspaceRoot: learnWorkspaceRoot,
    });
    if (!res || res.ok === false) {
      console.error(`❌ [Skill Learn Failed] ${res?.error || 'unknown error'}`);
      process.exit(1);
    }
    console.log(
      `💎 [Skill Evolved] ${res.slug} (${res.action} via ${res.mode} | ${res.linesCount}L | learned: ${res.learnedPatternsCount})`
    );
  } else if (cmd === 'audit-skill') {
    const auditArgs = args.slice(1);
    let runAll = false;
    let asJson = false;
    let target = '';
    for (const a of auditArgs) {
      if (a === '--all') runAll = true;
      else if (a === '--json') asJson = true;
      else if (!a.startsWith('-') && !target) target = a;
    }
    if (!runAll && !target) {
      console.error('Usage: node router-cli.mjs audit-skill (<slugOrDir> | --all) [--json]');
      process.exit(1);
    }
    const res = runAll ? auditAllSkills() : auditSkill(target);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (runAll) {
      console.log(`🏗️ [Skill-Architect Audit] Total: ${res.total} | Avg: ${res.averageScore}/100`);
      for (const item of res.results) {
        console.log(`  ${item.ok ? '✅' : '❌'} ${item.slug}: ${item.score}/100 (${item.grade}) | err:${item.errorsCount} warn:${item.warningsCount}`);
      }
    } else {
      console.log(`${res.ok ? '✅' : '❌'} [Skill-Architect] ${res.slug}: ${res.score}/100 (${res.grade}) | Recall: ${res.triggerEval.recall}`);
      for (const f of res.findings) {
        console.log(`  - [${f.severity.toUpperCase()} ${f.id}] ${f.message}`);
      }
    }
    if (!res.ok) process.exit(1);
  } else if (cmd === 'eval-skill') {
    const sub = args[1] || '';
    const target = args[2] || '';
    if (sub === 'init' && target) {
      const res = initSkillEvalsTemplate(target);
      console.log(JSON.stringify(res, null, 2));
      if (!res || res.ok === false) process.exit(1);
    } else if (sub === 'aggregate' && target) {
      const res = aggregateEvalIteration(target);
      console.log(JSON.stringify(res, null, 2));
      if (!res || res.ok === false) process.exit(1);
    } else {
      console.error('Usage: node router-cli.mjs eval-skill (init <skillDir> | aggregate <iterationDir>)');
      process.exit(1);
    }
  } else if (cmd === 'spec') {
    const sub = args[1] || 'list';
    if (sub === 'list') {
      const specs = listOpenSpecDeltas({ workspaceRoot: process.cwd(), includeArchived: args.includes('--all') });
      console.log(JSON.stringify({ ok: true, count: specs.length, specs }, null, 2));
    } else if (sub === 'show' && args[2]) {
      const res = readOpenSpecDelta({ workspaceRoot: process.cwd(), slug: args[2] });
      console.log(JSON.stringify(res, null, 2));
      if (!res || res.ok === false) process.exit(1);
    } else if ((sub === 'propose' || sub === 'apply' || sub === 'archive') && args[2]) {
      const slug = args[2];
      const existing = readOpenSpecDelta({ workspaceRoot: process.cwd(), slug });
      if (!existing.ok && existing.error !== 'spec_not_found') {
        console.log(JSON.stringify(existing, null, 2));
        process.exit(1);
      }
      if ((sub === 'apply' || sub === 'archive') && !args[3] && !existing.ok) {
        console.log(JSON.stringify(existing, null, 2));
        process.exit(1);
      }
      const body = args[3] || existing.content || `# Spec: ${slug}`;
      const res = upsertOpenSpecDelta({ workspaceRoot: process.cwd(), slug, title: existing?.spec?.title || '', phase: sub, content: body });
      console.log(JSON.stringify(res, null, 2));
      if (!res || res.ok === false) process.exit(1);
    } else {
      console.error('Usage: node router-cli.mjs spec (list [--all] | show <slug> | propose|apply|archive <slug> ["markdown"])');
      process.exit(1);
    }
  } else if (cmd === 'blocks') {
    const sub = args[1] || 'list';
    if (sub === 'save') {
      if (!args[2] || !args[3]) {
        console.error('Usage: node router-cli.mjs blocks (list [query] | save <name> <command> [description])');
        process.exit(1);
      }
      const res = saveReusableBlock({ workspaceRoot: process.cwd(), name: args[2], command: args[3], description: args[4] || '' });
      console.log(JSON.stringify(res, null, 2));
      if (!res || res.ok === false) process.exit(1);
    } else if (sub === 'list') {
      console.log(JSON.stringify({ ok: true, blocks: listReusableBlocks({ workspaceRoot: process.cwd(), query: args[2] || '' }) }, null, 2));
    } else {
      console.error(`Unknown blocks subcommand: ${sub}`);
      console.error('Usage: node router-cli.mjs blocks (list [query] | save <name> <command> [description])');
      process.exit(1);
    }
  } else if (cmd === 'distill-pitfalls') {
    const distillArgs = args.slice(1);
    let dryRun = false;
    let wsDir = process.cwd();
    let targetSkillsDir = '';
    let limit = 20;
    for (let i = 0; i < distillArgs.length; i++) {
      const a = distillArgs[i];
      if (a === '--dry-run') dryRun = true;
      else if (a === '--dir' && i + 1 < distillArgs.length) wsDir = resolve(distillArgs[++i]);
      else if (a === '--skills-dir' && i + 1 < distillArgs.length) targetSkillsDir = resolve(distillArgs[++i]);
      else if (a === '--limit' && i + 1 < distillArgs.length) limit = Math.max(1, Number(distillArgs[++i]) || 20);
    }
    const res = await distillPitfallsIntoSkillsAi({
      workspaceRoot: wsDir,
      targetDir: targetSkillsDir,
      limit,
      dryRun
    });
    if (!res || res.ok === false) {
      console.error(`❌ [EvoSkill Distill Failed] ${res?.error || 'unknown error'}`);
      process.exit(1);
    }
    console.log(
      `🧪 [EvoSkill Distill] Scanned: ${res.scannedPitfalls} | Evolved: ${res.evolvedSkills.length}${res.dryRun ? ' (dry-run)' : ''}`
    );
    for (const s of res.evolvedSkills) {
      console.log(`  - ${s.slug}: +${s.invariantsCount} causal invariant(s) (${s.action || 'preview'})`);
    }
  } else if (cmd === 'instincts') {
    const instArgs = args.slice(1);
    let wsDir = process.cwd();
    let includePromoted = false;
    let asJson = false;
    for (let i = 0; i < instArgs.length; i++) {
      const a = instArgs[i];
      if (a === '--all') includePromoted = true;
      else if (a === '--json') asJson = true;
      else if (a === '--dir' && i + 1 < instArgs.length) wsDir = resolve(instArgs[++i]);
    }
    const res = knowledgeHub.listInstincts({ workspaceRoot: wsDir, includePromoted, minConfidence: 0.1, limit: 50 });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res || res.ok === false) {
      console.error(
        isEnCli
          ? `❌ [Project Instincts] Failed to query instincts: ${res?.error || 'unknown error'} (${wsDir})`
          : `❌ [Инстинкты проекта] Ошибка чтения инстинктов: ${res?.error || 'неизвестная ошибка'} (${wsDir})`
      );
    } else {
      const items = res.items || [];
      console.log(
        isEnCli
          ? `🧠 [Project Instincts] Found: ${items.length} (${wsDir})`
          : `🧠 [Инстинкты проекта] Найдено: ${items.length} (${wsDir})`
      );
      for (const it of items) {
        const confPct = Math.round((it.effectiveConfidence || 0) * 100);
        const tag = it.promotedSkill
          ? `✅ -> ${it.promotedSkill}`
          : (it.readyForPromotion
              ? (isEnCli ? '🚀 Ready for /evolve' : '🚀 Готов к /evolve')
              : (isEnCli ? '⏳ Accumulating' : '⏳ Накопление'));
        console.log(`  - [${it.id.slice(0, 8)}] ${confPct}% (x${it.evidenceCount}) ${tag}: ${it.pattern}`);
      }
    }
    if (!res || res.ok === false) process.exit(1);
  } else if (cmd === 'evolve') {
    const evArgs = args.slice(1);
    let wsDir = process.cwd();
    let dryRun = false;
    let skillSlug = '';
    for (let i = 0; i < evArgs.length; i++) {
      const a = evArgs[i];
      if (a === '--dry-run') dryRun = true;
      else if (a === '--dir' && i + 1 < evArgs.length) wsDir = resolve(evArgs[++i]);
      else if ((a === '--skill' || a === '-s') && i + 1 < evArgs.length) skillSlug = evArgs[++i];
    }
    const res = evolveReadyInstincts({ workspaceRoot: wsDir, skillSlug, dryRun });
    console.log(
      isEnCli
        ? `🚀 [Instinct Evolution] Candidates: ${res.candidatesCount} | Promoted to skills: ${res.promoted.length}${res.dryRun ? ' (dry-run)' : ''}`
        : `🚀 [Эволюция инстинктов] Кандидатов: ${res.candidatesCount} | Повышено в навыки: ${res.promoted.length}${res.dryRun ? ' (предпросмотр)' : ''}`
    );
    for (const p of res.promoted) {
      console.log(`  - ${p.skillSlug || 'preview'}: ${p.pattern}`);
    }
  } else if (cmd === 'shield') {
    const shArgs = args.slice(1);
    let wsDir = process.cwd();
    let includeGlobal = true;
    let asJson = false;
    let strictMode = false;
    for (let i = 0; i < shArgs.length; i++) {
      const a = shArgs[i];
      if (a === '--workspace-only') includeGlobal = false;
      else if (a === '--json') asJson = true;
      else if (a === '--strict') strictMode = true;
      else if (a === '--dir' && i + 1 < shArgs.length) wsDir = resolve(shArgs[++i]);
    }
    const res = auditAgentEnvironment({ workspaceRoot: wsDir, includeGlobal, lang: cliLang });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`🛡️ [AgentShield] ${isEnCli ? (res.summaryEn || res.summaryRu) : (res.summaryRu || res.summaryEn)}`);
      for (const f of res.findings) {
        console.log(`  - [${String(f.severity || 'low').toUpperCase()} · ${f.ruleId}] ${f.file}: ${f.message}`);
      }
    }
    if (strictMode && Number(res?.counts?.critical || 0) > 0) {
      process.exit(1);
    }
  } else if (cmd === 'memory' || cmd === 'handoff') {
    const memArgs = args.slice(1);
    let wsDir = process.cwd();
    let query = '';
    let timelineId = '';
    let detailIds = [];
    let asJson = false;
    let handoffOnly = cmd === 'handoff';
    for (let i = 0; i < memArgs.length; i++) {
      const a = memArgs[i];
      if (a === '--json') asJson = true;
      else if (a === '--handoff' || a === '--ledger') handoffOnly = true;
      else if (a === '--dir' && i + 1 < memArgs.length) wsDir = resolve(memArgs[++i]);
      else if (a === '--timeline' && i + 1 < memArgs.length) timelineId = memArgs[++i];
      else if (a === '--details' && i + 1 < memArgs.length) detailIds = memArgs[++i].split(',').map((s) => s.trim()).filter(Boolean);
      else if (!a.startsWith('-') && !query) query = a;
    }
    const handoffState = getSessionHandoff(wsDir, { createDir: false });
    const ledgerPreview = formatPostCompactionLedger(wsDir, { lang: cliLang, maxChars: 1100 });
    if (handoffOnly) {
      if (asJson) {
        console.log(JSON.stringify({
          ok: true,
          workspaceRoot: wsDir,
          handoff: handoffState,
          ledgerMarkdown: ledgerPreview,
        }, null, 2));
      } else if (ledgerPreview) {
        console.log(ledgerPreview);
      } else {
        console.log(
          isEnCli
            ? `📌 [Anchored Task Ledger] No saved handoff or anchored items yet (${wsDir})`
            : `📌 [Якорный реестр задачи] Пока нет сохранённого handoff или якорных записей (${wsDir})`
        );
      }
    } else {
      const res = timelineId
        ? knowledgeHub.getSessionEpisodeTimeline({ workspaceRoot: wsDir, anchorId: timelineId })
        : detailIds.length > 0
          ? knowledgeHub.getSessionEpisodesByIds({ workspaceRoot: wsDir, ids: detailIds })
          : knowledgeHub.searchSessionEpisodes({ workspaceRoot: wsDir, query, limit: 12 });
      if (asJson) {
        console.log(JSON.stringify({
          ...res,
          handoff: {
            recentGoals: handoffState.recentGoals || [],
            pinnedDecisions: handoffState.pinnedDecisions || [],
            anchoredLedger: handoffState.anchoredLedger || { constraints: [], rejected: [], openItems: [] },
          },
        }, null, 2));
      } else if (!res || res.ok === false) {
        console.error(
          isEnCli
            ? `❌ [3-Layer Session Memory] Query failed: ${res?.error || 'unknown error'} (${wsDir})`
            : `❌ [3-слойная память сессий] Ошибка запроса: ${res?.error || 'неизвестная ошибка'} (${wsDir})`
        );
      } else {
        if (ledgerPreview) {
          console.log(`${ledgerPreview}\n`);
        }
        console.log(`🧠 [3-Layer Session Memory] (${wsDir})`);
        for (const it of res.items || []) {
          if (it.summary !== undefined) {
            console.log(`  [${it.id}] (${it.kind}) ${it.title}\n    Summary: ${it.summary}\n    Decisions: ${(it.decisions || []).join(' | ')}`);
          } else {
            console.log(`  - [#${it.shortId || it.id?.slice(0, 6)} ${it.date || ''} | ${it.kind}] ${it.title} (~${it.estTokens || 0}t)`);
          }
        }
      }
      if (!res || res.ok === false) process.exit(1);
    }
  } else if (cmd === 'ccr') {
    const ccrArgs = args.slice(1);
    let hash = '';
    let query = '';
    let startLine = 1;
    let endLine = 0;
    for (let i = 0; i < ccrArgs.length; i++) {
      const a = ccrArgs[i];
      if ((a === '--query' || a === '-q') && i + 1 < ccrArgs.length) query = ccrArgs[++i];
      else if (a === '--start' && i + 1 < ccrArgs.length) startLine = Number(ccrArgs[++i]) || 1;
      else if (a === '--end' && i + 1 < ccrArgs.length) endLine = Number(ccrArgs[++i]) || 0;
      else if (!a.startsWith('-') && !hash) hash = a;
    }
    if (!hash) {
      console.error('Usage: node router-cli.mjs ccr <hash> [--query <q>] [--start <n>] [--end <n>]');
      process.exit(1);
    }
    const res = knowledgeHub.retrieveCcrBlob({ hash, query, startLine, endLine });
    if (!res.ok) {
      console.error(`❌ CCR retrieve failed: ${res.error}`);
      process.exit(1);
    }
    console.log(`[📦 CCR #${res.hash} | L${res.returnedStartLine}-${res.returnedEndLine}/${res.totalLines}]\n${res.text}`);
  } else if (cmd === 'gates') {
    const sub = String(args[1] || '').toLowerCase();
    if (sub === 'init') {
      const targetDir = resolve(args.find((a, idx) => idx > 1 && !a.startsWith('-')) || process.cwd());
      const overwrite = args.includes('--overwrite');
      const res = initAcceptanceGatesMarkdown(targetDir, { overwrite, lang: cliLang });
      if (args.includes('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res && res.ok) {
        console.log(
          isEnCli
            ? `🚧 [GATES.md] Created acceptance gates template: ${res.outPath} (${res.count} items)`
            : `🚧 [GATES.md] Создан шаблон критериев приёмки: ${res.outPath} (${res.count} пунктов)`
        );
      } else {
        console.error(
          isEnCli
            ? `⚠️ [GATES.md] ${res?.reason || 'Failed to create file'} (${res?.outPath || targetDir})`
            : `⚠️ [GATES.md] ${res?.reason || 'Не удалось создать файл'} (${res?.outPath || targetDir})`
        );
      }
      if (!res || res.ok === false) process.exit(1);
    } else {
      const startIdx = (sub === 'check' || sub === 'status') ? 1 : 0;
      const targetDir = resolve(args.find((a, idx) => idx > startIdx && !a.startsWith('-')) || process.cwd());
      const asJson = args.includes('--json');
      let isValidDir = false;
      try {
        isValidDir = fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory();
      } catch {
        isValidDir = false;
      }
      if (!isValidDir) {
        if (asJson) {
          console.log(JSON.stringify({ ok: false, error: 'invalid_target_dir', targetDir }, null, 2));
        } else {
          console.error(
            isEnCli
              ? `❌ [Completion Gates] Target directory does not exist: ${targetDir}`
              : `❌ [Completion Gates] Целевая директория не существует: ${targetDir}`
          );
        }
        process.exit(1);
      }
      const res = checkProjectCompletionInvariants(targetDir, [], { lang: cliLang });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`🚧 [Completion Gates] ${res.ok ? 'OK' : `Warnings: ${res.warnings.length}`} (${targetDir})`);
        if (res.gates) {
          console.log(`  GATES.md: ${res.gates.met.length}/${res.gates.total} met | unmet: ${res.gates.unmet.length} | abandoned: ${res.gates.abandoned.length}`);
        }
        for (const w of res.warnings) {
          console.log(`  - [${w.kind}] ${w.message}`);
        }
      }
      if (!res.ok) process.exit(1);
    }
  } else if (cmd === 'doctor' || cmd === 'setup-recommend') {
    const targetDir = resolve(args.find((a, idx) => idx > 0 && !a.startsWith('-')) || process.cwd());
    const st = safeReadJsonSync(getRouterStateFile(), () => ({}), { selfHeal: false });
    const res = recommendProjectSetup({ workspaceRoot: targetDir, currentState: st, lang: cliLang });
    if (args.includes('--json')) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(formatProjectSetupReport(res, cliLang));
    }
    if (!res.ok) process.exit(1);
  } else if (cmd === 'find-skills') {
    const fArgs = args.slice(1);
    const localOnly = fArgs.includes('--local-only');
    const asJson = fArgs.includes('--json');
    const query = fArgs.find((a) => !a.startsWith('-')) || '';
    const res = await searchSkillsCatalog({ query, workspaceRoot: process.cwd(), includeRemote: !localOnly });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        isEnCli
          ? `🔎 [Skill Search] Query: "${query || '*'}" | Local: ${res.localMatches.length} | Remote: ${res.remoteMatches.length}${res.offlineFallback ? ' (offline)' : ''}`
          : `🔎 [Поиск навыков] Запрос: "${query || '*'}" | Локальных: ${res.localMatches.length} | Внешних: ${res.remoteMatches.length}${res.offlineFallback ? ' (офлайн)' : ''}`
      );
      for (const s of res.localMatches) {
        console.log(`  ✅ [${isEnCli ? 'local' : 'локальный'}] ${s.slug}: ${s.description.slice(0, 110)}`);
      }
      for (const s of res.remoteMatches) {
        const tag = s.alreadyInstalled ? (isEnCli ? '⚠️ already installed' : '⚠️ уже установлен') : (s.sourceRepo || 'skills.sh');
        console.log(`  🌐 [${tag}] ${s.slug} (${s.installs || 0} ${isEnCli ? 'installs' : 'уст.'}): ${s.description.slice(0, 100)}`);
      }
    }
  } else if (cmd === 'import-skill') {
    const impArgs = args.slice(1);
    let source = '';
    let slug = '';
    let targetSkillsDir = '';
    let dryRun = false;
    let force = false;
    let asJson = false;
    for (let i = 0; i < impArgs.length; i++) {
      const a = impArgs[i];
      if ((a === '--skill' || a === '-s') && i + 1 < impArgs.length) slug = impArgs[++i];
      else if (a === '--target-dir' && i + 1 < impArgs.length) targetSkillsDir = resolve(impArgs[++i]);
      else if (a === '--dry-run') dryRun = true;
      else if (a === '--force') force = true;
      else if (a === '--json') asJson = true;
      else if (!a.startsWith('-') && !source) source = a;
    }
    if (!source || !slug) {
      console.error('Usage: node router-cli.mjs import-skill <localPathOrOwnerRepo> --skill <slug> [--target-dir <dir>] [--dry-run] [--json]');
      process.exit(1);
    }
    const res = await importSkillFromSource({
      source,
      slug,
      ...(targetSkillsDir ? { targetSkillsDir } : {}),
      dryRun,
      force,
      lang: cliLang,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(
        isEnCli
          ? `🛡️ [Skill Import] ${res.slug}: ${res.dryRun ? 'dry-run passed' : `installed to ${res.installedDir}`}`
          : `🛡️ [Импорт навыка] ${res.slug}: ${res.dryRun ? 'проверка пройдена (dry-run)' : `установлен в ${res.installedDir}`}`
      );
    } else {
      console.error(
        isEnCli
          ? `❌ [Skill Import] Blocked (${res.error || (res.reasons || []).join('; ')})`
          : `❌ [Импорт навыка] Заблокирован (${res.error || (res.reasons || []).join('; ')})`
      );
    }
    if (!res.ok) process.exit(1);
  } else if (cmd === 'combo') {
    const cArgs = args.slice(1);
    let comboName = 'daily_coding';
    let cooldownModel = '';
    let minutes = 15;
    let reset = false;
    let asJson = false;
    for (let i = 0; i < cArgs.length; i++) {
      const a = cArgs[i];
      if (a === '--cooldown' && i + 1 < cArgs.length) cooldownModel = cArgs[++i];
      else if (a === '--minutes' && i + 1 < cArgs.length) minutes = Math.max(1, Number(cArgs[++i]) || 15);
      else if (a === '--reset') reset = true;
      else if (a === '--json') asJson = true;
      else if (!a.startsWith('-') && Object.hasOwn(DEFAULT_COMBO_CHAINS, a)) comboName = a;
    }
    if (reset) clearExpiredComboCooldowns({ resetAll: true });
    if (cooldownModel) {
      const cdRes = recordComboProviderCooldown({ modelOrTier: cooldownModel, cooldownMs: minutes * 60 * 1000 });
      if (cdRes && cdRes.ok === false) {
        if (asJson) {
          console.log(JSON.stringify(cdRes, null, 2));
        } else {
          console.error(`❌ [Combo Cooldown Failed] ${cdRes.error || 'unknown error'} (${cooldownModel})`);
        }
        process.exit(1);
      }
    }
    let stateObj = {};
    try {
      stateObj = safeReadJsonSync(getRouterStateFile(), {}, { selfHeal: false }) || {};
    } catch {}
    const res = resolveComboFailoverTarget({
      combo: comboName,
      subscriptionTier: stateObj?.subscriptionTier === 'ultra' ? 'ultra' : 'pro',
      localGpuAvailable: Boolean(stateObj?.gpuEnabled),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`🔀 [Combo Failover · ${res.combo}] ${isEnCli ? 'Active target' : 'Активная цель'}: ${res.selected}`);
      console.log(`   ${isEnCli ? 'Chain' : 'Цепочка'}: ${res.chain.join(' -> ')}`);
      if (res.skippedOnCooldown.length) {
        console.log(`   ${isEnCli ? 'On cooldown' : 'На паузе (cooldown)'}: ${res.skippedOnCooldown.map((s) => `${s.model} (${s.reason})`).join(', ')}`);
      }
    }
  } else if (cmd === 'audit-ui') {
    const targetPath = resolve(args.find((a, idx) => idx > 0 && !a.startsWith('-')) || process.cwd());
    const { auditUiPath, formatUiAuditReport } = await import('../skills/ui-ux-design-system/scripts/audit-ui.mjs');
    const report = auditUiPath(targetPath);
    if (args.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatUiAuditReport(report));
    }
    if (!report || report.ok === false) process.exit(1);
  } else {
    console.error(`Unknown command: ${cmd}`);
    console.error('Available commands: status, usages, chronos, dead-exports, debt, slice, patch-symbol, codemod, skills, learn, audit-skill, eval-skill, spec, blocks, distill-pitfalls, instincts, evolve, shield, memory, ccr, gates, doctor, find-skills, import-skill, combo, audit-ui, backup, restore');
    process.exit(1);
  }
}
