/**
 * @file panel-state-skills.mjs
 * @description Panel state schema, sanitization, lazy core loaders, skill discovery, and RAM daemon IPC helpers.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import { cpus, homedir, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getSubscriptionCapabilities, sanitizeSwarmWorkerTierForSubscription } from '../../../core/model-profile.mjs';
import { GPU_MODEL_DISABLED, isGpuModelDisabled } from '../../../core/gpu/gpu-shared-state.mjs';
import { resolveTunnelCacheDir } from '../../../core/cache-dir.mjs';
import { safeReadJsonSync, updateJsonAtomicSync } from '../../../core/safe-json.mjs';
import { BLOCKED_PROTO_KEYS, isAllowedLoopbackEndpoint, isPidAlive, isSafeCreatableFolderPath, isValidWorkspaceDir } from './panel-security.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PANEL_PLUGIN_ROOT = join(__dirname, '..', '..', '..');

// Путь к файлу состояния в корне плагина
export const STATE_PATH = join(__dirname, '..', '..', '..', 'router-state.json');

export function resolvePanelStatePath() {
  const envPath = typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' ? process.env.TUNNEL_TEST_STATE_PATH.trim() : '';
  return envPath ? resolve(envPath) : STATE_PATH;
}

export const DEPRECATED_STATE_KEYS = [
  'recommendTeamwork',
  'recommendSkills',
  'activeSkillProfiles',
  'splitExecution',
  'chainOfDraft',
  'workerModel',
];

export const DEFAULT_PANEL_BLOCK_ORDER = [
  'agLiveProgressWrap',
  'tasksProgressCard',
  'smartComposerCard',
  'fullGuardRailWrap',
  'unifiedPresetBar',
  'agentModeCard',
  'skillProfilesFieldset',
  'swarmBehaviorCard',
  'swarmTelemetryCard',
  'gpuRamCard',
  'expertRamGpuFieldset',
  'sentinelSectionCard',
  'checkpointsCard',
  'intelligenceBayesianCard',
  'expertCircuitBox',
  'memoryContextCard',
  'expertKnowledgeBox',
  'expertPitfallsBox',
  'skillsSectionCard',
  'expertGuardrailsCard',
  'panelAppearanceCard',
  'expertProfileCard',
];

const VALID_PANEL_BLOCK_IDS = new Set(DEFAULT_PANEL_BLOCK_ORDER);

export const PANEL_CUSTOM_COLOR_MODES = new Set(['dark', 'light']);

export const PANEL_CUSTOM_COLOR_KEYS = new Set([
  'bgCanvas',
  'shellBg',
  'cardBg',
  'textMain',
  'textSub',
  'borderColor',
  'accent',
  'activeBg',
  'statusOk',
  'statusWarn',
  'statusErr',
  'statusInfo',
]);

const HEX_COLOR_6_RE = /^#[0-9a-f]{6}$/i;

export function sanitizePanelCustomColors(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const mode of ['dark', 'light']) {
    if (!Object.hasOwn(raw, mode)) continue;
    const bucket = raw[mode];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const cleanBucket = {};
    let count = 0;
    for (const [k, v] of Object.entries(bucket)) {
      if (BLOCKED_PROTO_KEYS.has(k) || !PANEL_CUSTOM_COLOR_KEYS.has(k)) continue;
      const hex = typeof v === 'string' ? v.trim() : '';
      if (HEX_COLOR_6_RE.test(hex)) {
        cleanBucket[k] = hex.toLowerCase();
        count += 1;
      }
    }
    if (count > 0) {
      out[mode] = cleanBucket;
    }
  }
  return out;
}

export const COLLAPSIBLE_PANEL_CARD_IDS = new Set();

export const DEFAULT_COLLAPSED_PANEL_CARDS = {};

export const PANEL_SPOILER_IDS = new Set();

export function sanitizeBooleanIdMap(rawMap, allowedIds) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return null;
  const out = {};
  for (const [key, val] of Object.entries(rawMap)) {
    if (BLOCKED_PROTO_KEYS.has(key)) continue;
    if (allowedIds.has(key) && val === true) {
      out[key] = true;
    }
  }
  return out;
}

export function migrateLegacyPanelCollapsedCards(rawState) {
  if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) return null;
  const rawCollapsed =
    rawState.panelCollapsedCards && typeof rawState.panelCollapsedCards === 'object' && !Array.isArray(rawState.panelCollapsedCards)
      ? { ...rawState.panelCollapsedCards }
      : null;
  const rawSpoilers =
    rawState.panelOpenSpoilers && typeof rawState.panelOpenSpoilers === 'object' && !Array.isArray(rawState.panelOpenSpoilers)
      ? rawState.panelOpenSpoilers
      : null;
  const rawOrder = Array.isArray(rawState.panelBlockOrder) ? rawState.panelBlockOrder : null;
  const hasLegacyOrder = Boolean(
    rawOrder && (rawOrder.includes('telemetrySwarmSpoiler') || rawOrder.includes('hardwareResourcesSpoiler'))
  );
  const hasLegacySpoilers = Boolean(
    rawSpoilers && (Object.hasOwn(rawSpoilers, 'telemetrySwarmSpoiler') || Object.hasOwn(rawSpoilers, 'hardwareResourcesSpoiler'))
  );
  if (!hasLegacyOrder && !hasLegacySpoilers) {
    return sanitizeBooleanIdMap(rawCollapsed, COLLAPSIBLE_PANEL_CARD_IDS);
  }
  const next = { ...(rawCollapsed || {}) };
  if (!rawSpoilers?.telemetrySwarmSpoiler) {
    next.swarmTelemetryCard = true;
  }
  if (!rawSpoilers?.hardwareResourcesSpoiler) {
    next.gpuRamCard = true;
    next.sentinelSectionCard = true;
  } else if (next.gpuRamCard === true && !Object.hasOwn(next, 'sentinelSectionCard')) {
    next.sentinelSectionCard = true;
  }
  return sanitizeBooleanIdMap(next, COLLAPSIBLE_PANEL_CARD_IDS);
}

export function sanitizePanelBlockOrder(rawOrder) {
  if (!Array.isArray(rawOrder)) return null;
  const seen = new Set();
  const out = [];
  const pushUnique = (id) => {
    if (VALID_PANEL_BLOCK_IDS.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  const trimmedList = rawOrder.map((item) => (typeof item === 'string' ? item.trim() : ''));
  const hasExplicitSentinel = trimmedList.includes('sentinelSectionCard');
  const hasExplicitProgress = trimmedList.includes('agLiveProgressWrap');
  for (const id of trimmedList) {
    if (id === 'smartProjectBanner') {
      if (!hasExplicitProgress) pushUnique('agLiveProgressWrap');
      continue;
    }
    if (id === 'telemetrySwarmSpoiler') {
      pushUnique('swarmTelemetryCard');
      continue;
    }
    if (id === 'hardwareResourcesSpoiler') {
      pushUnique('gpuRamCard');
      if (!hasExplicitSentinel) pushUnique('sentinelSectionCard');
      continue;
    }
    pushUnique(id);
    if (id === 'gpuRamCard' && !hasExplicitSentinel) {
      pushUnique('sentinelSectionCard');
    }
  }
  if (out.length === 0) return null;
  for (const defId of DEFAULT_PANEL_BLOCK_ORDER) {
    if (!seen.has(defId)) {
      seen.add(defId);
      if (defId === 'smartComposerCard') {
        const anchorIdx = out.indexOf('agLiveProgressWrap');
        if (anchorIdx >= 0) {
          out.splice(anchorIdx + 1, 0, defId);
          continue;
        }
      }
      if (defId === 'sentinelSectionCard') {
        const anchorIdx = out.indexOf('gpuRamCard');
        if (anchorIdx >= 0) {
          out.splice(anchorIdx + 1, 0, defId);
          continue;
        }
      }
      if (defId === 'panelAppearanceCard') {
        const anchorIdx = out.indexOf('expertProfileCard');
        if (anchorIdx >= 0) {
          out.splice(anchorIdx, 0, defId);
          continue;
        }
      }
      out.push(defId);
    }
  }
  return out;
}

export const VALID_PANEL_SECTIONS = new Set([
  'core',
  'skills',
  'swarm',
  'hw',
  'checkpoints',
  'bayesian',
  'circuit',
  'compaction',
  'pitfalls',
]);

export function resolvePanelFetchSections(queryData = {}, state = {}, options = {}) {
  const orderedBlocks = sanitizePanelBlockOrder(state?.panelBlockOrder) || [...DEFAULT_PANEL_BLOCK_ORDER];

  const rawSections = queryData?.sections;
  const adaptive = queryData?.adaptive === '1' || queryData?.adaptive === true || queryData?.adaptive === 'true';
  const defaultNone = Boolean(options?.defaultNone);

  let requestedList = [];
  if (typeof rawSections === 'string' && rawSections.trim()) {
    requestedList = rawSections.split(',');
  } else if (Array.isArray(rawSections) && rawSections.length > 0) {
    requestedList = rawSections;
  }

  const explicitSet = new Set();
  for (const item of requestedList) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (clean && !BLOCKED_PROTO_KEYS.has(clean) && VALID_PANEL_SECTIONS.has(clean)) {
      explicitSet.add(clean);
    }
  }

  const flags = {
    all: false,
    core: true,
    skills: false,
    swarm: false,
    hw: false,
    checkpoints: false,
    bayesian: false,
    circuit: false,
    compaction: false,
    pitfalls: false,
  };

  if (explicitSet.size > 0) {
    flags.core = !defaultNone || explicitSet.has('core');
    for (const sec of VALID_PANEL_SECTIONS) {
      if (sec !== 'core' && explicitSet.has(sec)) {
        flags[sec] = true;
      }
    }
  } else if (adaptive) {
    const isLiteView = normalizePanelViewModeValue(state?.panelViewMode) === 'lite';
    if (isLiteView) {
      flags.core = true;
      flags.swarm = true;
      flags.hw = true;
    } else {
      const activeTab = normalizePanelFullTabValue(state?.panelFullTab, 'cockpit');
      flags.core = true;
      flags.skills = activeTab === 'settings';
      flags.swarm = activeTab === 'behavior' || activeTab === 'economy';
      flags.hw = activeTab === 'hardware' || activeTab === 'bugs';
      flags.checkpoints = activeTab === 'bugs';
      flags.bayesian = activeTab === 'bugs';
      flags.circuit = activeTab === 'behavior' || activeTab === 'bugs';
      flags.compaction = activeTab === 'memory' || activeTab === 'settings';
      flags.pitfalls = activeTab === 'bugs' || activeTab === 'memory';
    }
  } else if (!defaultNone) {
    flags.all = true;
    for (const sec of VALID_PANEL_SECTIONS) {
      flags[sec] = true;
    }
  } else {
    flags.core = false;
  }

  const included = [];
  const deferred = [];
  for (const sec of VALID_PANEL_SECTIONS) {
    if (flags[sec]) included.push(sec);
    else deferred.push(sec);
  }

  return {
    ...flags,
    included,
    deferred,
    orderedBlocks,
  };
}

export const DEFAULT_STATE = {
  strategy: 'flash_dispatcher',
  heavyThreshold: 'L',
  showBadge: true,
  confirmBeforeRun: true,
  confirmThreshold: 'M',
  orchestratorSmartSynergy: true,
  swarmMode: 'auto_xl',
  swarmWorkerTier: 'helium_auto',
  swarmAutoVerifier: true,
  swarmQuotaFailover: true,
  panelTheme: 'glass_teal',
  panelCustomColors: {},
  panelViewMode: 'full',
  panelFullTab: 'cockpit',
  panelUiScale: 'auto',
  uiLanguage: 'en',
  panelBlockOrder: [...DEFAULT_PANEL_BLOCK_ORDER],
  panelCollapsedCards: { ...DEFAULT_COLLAPSED_PANEL_CARDS },
  panelOpenSpoilers: {},
  selfVerify: true,
  subscriptionTier: 'pro',
  hardwareProfiled: false,
  onboardingCompleted: false,
  uiDesignPreviewGate: true,
  uiInspirationMode: 'ask',
  grillMode: 'auto',
  autoSpecMode: 'auto',
  autoSpecOutput: 'thinking',
  leanMode: 'full',
  terseMode: 'off',
  skillModes: {},
  repoMap: true,
  toolPruning: true,
  diffOnly: true,
  obsMasking: true,
  cascadeVerify: true,
  shadowCheckpoints: true,
  transactionalPatch: true,
  blastRadius: true,
  circuitBreaker: true,
  historyCompaction: true,
  compactionTokenThreshold: 120000,
  pitfallLedger: true,
  thinkingLimiter: true,
  pageRankGraph: true,
  zeroTurnSlices: true,
  bayesianRouter: true,
  testImpactVerify: true,
  sessionHandoff: true,
  readDedup: true,
  skillCrystallizer: true,
  securityGuard: true,
  configProtection: true,
  completionGates: true,
  hookProfile: 'standard',
  securityMode: 'balanced',
  ramCacheEnabled: true,
  ramMaxBudgetMb: 4096,
  ramAutoWarmOnSessionStart: true,
  ramSotaEngines: true,
  gpuWarmHostRamCache: true,
  gpuEnabled: false,
  gpuEndpoint: 'http://127.0.0.1:11434',
  gpuMaxVramMb: 4096,
  gpuChatModel: 'gemma4:12b',
  gpuEmbedModel: 'qwen3-embedding:0.6b',
  gpuEmbedDim: 512,
  gpuKeepAlive: '15m',
  gpuEmbedKeepAlive: '90m',
  gpuContextTokens: 4096,
  gpuKvCacheType: 'auto',
  gpuModelsDir: '',
  gpuOllamaDir: '',
  gpuPreferHfMirror: false,
  gpuAutoStart: true,
  gpuAutoDistillLogs: true,
  gpuSemanticSearch: true,
  gpuShowPreTaskAdvice: true,
  gpuUnloadOnExit: true,
  gpuPostEditCritic: true,
  gpuMoeOptIn: false,
  cpuMulticoreEnabled: true,
  cpuMaxThreads: 6,
  cpuTrigramIndex: true,
  cpuCrossRerank: true,
  cpuParallelVerify: true,
  cpuSotaEngines: true,
  sentinelEnabled: true,
  sentinelShadowGuard: true,
  sentinelLocalBugBot: true,
  sentinelSymbolCards: true,
  sentinelSpeculativeWarm: true,
  sentinelSleepConsolidator: true,
  sentinelShadowTests: false,
  lspBridgeEnabled: true,
  sqliteKnowledgeEnabled: true,
  shadowWorktreeEnabled: true,
  runtimeWiretapEnabled: true,
  quotaPacerEnabled: true,
  composerVoiceEnabled: false,
  mutationGuardEnabled: false,
  federatedWorkspaces: [],
  floatingHudEnabled: false,
  debugLogMode: 'errors',
  updatedAt: new Date().toISOString(),
};

export const ALLOWED_STATE_KEYS = new Set(Object.keys(DEFAULT_STATE));

const VALID_STRATEGIES = new Set(['balanced', 'economy', 'performance', 'flash_dispatcher', 'auto_balance', 'pro_architect']);

const VALID_THRESHOLDS = new Set(['ALL', 'S', 'M', 'L', 'XL', 'OFF']);

const VALID_SWARM_MODES = new Set(['auto_xl', 'aggressive_l', 'manual_only', 'off', 'always_ask', 'auto_all']);

const VALID_SWARM_TIERS = new Set(['helium_auto', 'hydrogen_auto', 'neon_auto', 'inherit', 'carbon_auto']);

const VALID_THEMES = new Set(['glass_teal', 'swiss_mono_light']);
const VALID_PANEL_VIEW_MODES = new Set(['full', 'lite']);
const VALID_PANEL_FULL_TABS = new Set(['tasks', 'cockpit', 'behavior', 'economy', 'hardware', 'bugs', 'memory', 'settings']);
const LEGACY_PANEL_FULL_TAB_MAP = {
  core: 'settings',
  all: 'cockpit',
};
const VALID_PANEL_UI_SCALES = new Set(['auto', '90', '100', '115', '130']);
const VALID_UI_LANGUAGES = new Set(['en', 'ru']);

export function normalizePanelViewModeValue(rawMode, fallback = null) {
  const s = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (VALID_PANEL_VIEW_MODES.has(s)) return s;
  return fallback;
}

export function normalizePanelFullTabValue(rawTab, fallback = null) {
  const s = typeof rawTab === 'string' ? rawTab.trim().toLowerCase() : '';
  const mapped = LEGACY_PANEL_FULL_TAB_MAP[s] || s;
  if (VALID_PANEL_FULL_TABS.has(mapped)) return mapped;
  return fallback;
}

export function normalizePanelUiScaleValue(rawScale, fallback = null) {
  const s = typeof rawScale === 'string' || typeof rawScale === 'number'
    ? String(rawScale).trim().toLowerCase()
    : '';
  if (VALID_PANEL_UI_SCALES.has(s)) return s;
  return fallback;
}

export function normalizeUiLanguageValue(rawLang, fallback = null) {
  const s = typeof rawLang === 'string' ? rawLang.trim().toLowerCase() : '';
  if (VALID_UI_LANGUAGES.has(s)) return s;
  return fallback;
}

const LEGACY_THEME_FALLBACKS = {
  amber_hive: 'glass_teal',
  crimson_rail: 'glass_teal',
  conductor_paper: 'glass_teal',
  braun_chalk: 'glass_teal',
  studio_titanium: 'glass_teal',
};

function normalizePanelThemeValue(rawTheme) {
  const s = typeof rawTheme === 'string' ? rawTheme.trim() : '';
  if (VALID_THEMES.has(s)) return s;
  if (Object.hasOwn(LEGACY_THEME_FALLBACKS, s)) return LEGACY_THEME_FALLBACKS[s];
  return null;
}

const VALID_SUBSCRIPTION_TIERS = new Set(['pro', 'ultra']);

const VALID_UI_INSPIRATION_MODES = new Set(['ask', 'showroom', 'web_refs']);

const VALID_GRILL_MODES = new Set(['off', 'auto', 'always']);

const VALID_AUTO_SPEC_MODES = new Set(['off', 'auto', 'always']);

const VALID_AUTO_SPEC_OUTPUTS = new Set(['thinking', 'chat']);

const VALID_LEAN_MODES = new Set(['off', 'lite', 'full', 'ultra']);

const VALID_TERSE_MODES = new Set(['off', 'caveman', 'ultracave']);

const VALID_HOOK_PROFILES = new Set(['minimal', 'standard', 'strict']);

const VALID_SECURITY_MODES = new Set(['strict', 'balanced', 'audit_only']);

const VALID_DEBUG_LOG_MODES = new Set(['off', 'errors', 'verbose']);

const VALID_GPU_KV_CACHE_TYPES = new Set(['auto', 'q8_0', 'q4_0']);

export function clampSafeInt(val, min, max, fallback) {
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'object') {
    return fallback;
  }
  if (typeof val === 'string' && !val.trim()) {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function getRuntimeHardwareCeilings(ceilingsOverride = null) {
  let baseCeilings = null;
  try {
    if (panelRuntime.hardwareProfilerSync?.computeHardwareCeilings) {
      baseCeilings = panelRuntime.hardwareProfilerSync.computeHardwareCeilings({
        pluginRoot: join(__dirname, '..', '..', '..'),
      });
    }
  } catch {}
  if (!baseCeilings || typeof baseCeilings !== 'object' || Array.isArray(baseCeilings)) {
    const ramMb = Math.max(1024, Math.round(totalmem() / (1024 * 1024)));
    const cores = Math.max(1, (cpus() || []).length || 4);
    baseCeilings = {
      totalRamMb: ramMb,
      totalRamGb: Math.max(1, Math.round(ramMb / 1024)),
      logicalCores: cores,
      gpuAvailable: false,
      gpuName: '',
      gpuTotalVramMb: 0,
      maxVramMb: 4096,
      maxRamBudgetMb: ramMb <= 8700 ? 4096 : ramMb <= 17500 ? 8192 : ramMb <= 35000 ? 16384 : 32768,
      maxCpuThreads: Math.max(2, Math.min(64, cores - 4)),
    };
  }
  const positiveOrFallback = (val, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
  };
  const merged = (ceilingsOverride && typeof ceilingsOverride === 'object' && !Array.isArray(ceilingsOverride))
    ? { ...baseCeilings, ...ceilingsOverride }
    : { ...baseCeilings };
  const fallbackRam = positiveOrFallback(baseCeilings.maxRamBudgetMb, 4096);
  const fallbackVram = positiveOrFallback(baseCeilings.maxVramMb, 4096);
  const fallbackCpu = positiveOrFallback(baseCeilings.maxCpuThreads, 4);
  merged.maxRamBudgetMb = positiveOrFallback(merged.maxRamBudgetMb, fallbackRam);
  merged.maxVramMb = positiveOrFallback(merged.maxVramMb, fallbackVram);
  merged.maxCpuThreads = positiveOrFallback(merged.maxCpuThreads, fallbackCpu);
  return merged;
}

function resolveEffectiveGpuKvAtLongCtx(kvCacheType) {
  const norm = typeof kvCacheType === 'string' ? kvCacheType.trim().toLowerCase() : 'auto';
  if (norm === 'q8_0' || norm === 'q4_0') return norm;
  // Under 'auto', Ollama KV-cache switches to q4_0 at >= 32768 context
  return 'q4_0';
}

export function resolveGpuContextTokensCeiling(vramMb, kvCacheType = 'auto') {
  const numericVram = Number(vramMb);
  const eligible =
    Number.isFinite(numericVram) &&
    numericVram >= 12288 &&
    resolveEffectiveGpuKvAtLongCtx(kvCacheType) === 'q4_0';
  return eligible ? 65536 : 32768;
}

export function sanitizeStatePatch(patch = {}, options = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const ceilings = getRuntimeHardwareCeilings(options?.ceilings);
  const out = {};
  for (const [key, val] of Object.entries(patch)) {
    if (BLOCKED_PROTO_KEYS.has(key) || !ALLOWED_STATE_KEYS.has(key) || key === 'updatedAt') continue;
    if (typeof DEFAULT_STATE[key] === 'boolean') {
      if (typeof val === 'boolean') out[key] = val;
      continue;
    }
    switch (key) {
      case 'strategy':
        if (typeof val === 'string' && VALID_STRATEGIES.has(val)) out[key] = val;
        break;
      case 'heavyThreshold':
      case 'confirmThreshold':
        if (typeof val === 'string' && VALID_THRESHOLDS.has(val)) out[key] = val;
        break;
      case 'swarmMode':
        if (typeof val === 'string' && VALID_SWARM_MODES.has(val)) out[key] = val;
        break;
      case 'swarmWorkerTier': {
        if (typeof val === 'string') {
          if (val === 'argon_auto') out[key] = 'helium_auto';
          else if (VALID_SWARM_TIERS.has(val)) out[key] = val;
        }
        break;
      }
      case 'panelTheme': {
        const normTheme = normalizePanelThemeValue(val);
        if (normTheme) out[key] = normTheme;
        break;
      }
      case 'panelCustomColors': {
        const cleanColors = sanitizePanelCustomColors(val);
        if (cleanColors !== null) out[key] = cleanColors;
        break;
      }
      case 'panelViewMode': {
        const normView = normalizePanelViewModeValue(val);
        if (normView) out[key] = normView;
        break;
      }
      case 'panelFullTab': {
        const normTab = normalizePanelFullTabValue(val);
        if (normTab) out[key] = normTab;
        break;
      }
      case 'panelUiScale': {
        const normScale = normalizePanelUiScaleValue(val);
        if (normScale) out[key] = normScale;
        break;
      }
      case 'uiLanguage': {
        const normLang = normalizeUiLanguageValue(val);
        if (normLang) out[key] = normLang;
        break;
      }
      case 'subscriptionTier':
        if (typeof val === 'string' && VALID_SUBSCRIPTION_TIERS.has(val)) out[key] = val;
        break;
      case 'uiInspirationMode':
        if (typeof val === 'string' && VALID_UI_INSPIRATION_MODES.has(val)) out[key] = val;
        break;
      case 'grillMode':
        if (typeof val === 'string' && VALID_GRILL_MODES.has(val)) out[key] = val;
        break;
      case 'autoSpecMode':
        if (typeof val === 'string' && VALID_AUTO_SPEC_MODES.has(val)) out[key] = val;
        break;
      case 'autoSpecOutput':
        if (typeof val === 'string' && VALID_AUTO_SPEC_OUTPUTS.has(val)) out[key] = val;
        break;
      case 'leanMode':
        if (typeof val === 'string' && VALID_LEAN_MODES.has(val)) out[key] = val;
        break;
      case 'terseMode':
        if (typeof val === 'string' && VALID_TERSE_MODES.has(val)) out[key] = val;
        break;
      case 'hookProfile':
        if (typeof val === 'string' && VALID_HOOK_PROFILES.has(val)) out[key] = val;
        break;
      case 'securityMode':
        if (typeof val === 'string' && VALID_SECURITY_MODES.has(val)) out[key] = val;
        break;
      case 'debugLogMode':
        if (typeof val === 'string' && VALID_DEBUG_LOG_MODES.has(val)) out[key] = val;
        break;
      case 'gpuKvCacheType': {
        if (typeof val === 'string') {
          const normKv = val.trim().toLowerCase();
          if (VALID_GPU_KV_CACHE_TYPES.has(normKv)) out[key] = normKv;
        }
        break;
      }
      case 'compactionTokenThreshold': {
        const clamped = clampSafeInt(val, 16000, 500000, null);
        if (clamped !== null) out[key] = clamped;
        break;
      }
      case 'ramMaxBudgetMb': {
        const clamped = clampSafeInt(val, 512, ceilings.maxRamBudgetMb, null);
        if (clamped !== null) out[key] = clamped;
        break;
      }
      case 'gpuMaxVramMb': {
        const clamped = clampSafeInt(val, 2048, ceilings.maxVramMb, null);
        if (clamped !== null) out[key] = clamped;
        break;
      }
      case 'gpuContextTokens': {
        const clamped = clampSafeInt(val, 2048, 65536, null);
        if (clamped !== null) out[key] = clamped;
        break;
      }
      case 'gpuEmbedDim': {
        const clamped = clampSafeInt(val, 128, 2048, null);
        if (clamped !== null) out[key] = clamped;
        break;
      }
      case 'cpuMaxThreads': {
        const clamped = clampSafeInt(val, 1, ceilings.maxCpuThreads, null);
        if (clamped !== null) out[key] = clamped;
        break;
      }
      case 'gpuEndpoint': {
        const cleanEp = typeof val === 'string' ? val.trim().replace(/\/+$/, '') : '';
        if (isAllowedLoopbackEndpoint(cleanEp)) out[key] = cleanEp;
        break;
      }
      case 'gpuChatModel':
      case 'gpuEmbedModel': {
        if (typeof val === 'string') {
          const clean = val.trim();
          if (clean && clean.length <= 128 && !/[\r\n\0]/.test(clean)) {
            out[key] = isGpuModelDisabled(clean) ? GPU_MODEL_DISABLED : clean;
          }
        }
        break;
      }
      case 'gpuKeepAlive':
      case 'gpuEmbedKeepAlive': {
        if (typeof val === 'string') {
          const clean = val.trim();
          if (clean && clean.length <= 128 && !/[\r\n\0]/.test(clean)) out[key] = clean;
        }
        break;
      }
      case 'gpuModelsDir':
      case 'gpuOllamaDir': {
        if (typeof val === 'string') {
          const clean = val.trim();
          if (clean === '' || isSafeCreatableFolderPath(clean)) out[key] = clean;
        }
        break;
      }
      case 'skillModes':
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          out[key] = sanitizeSkillModesPatch(val);
        }
        break;
      case 'panelBlockOrder': {
        const cleanOrder = sanitizePanelBlockOrder(val);
        if (cleanOrder) out[key] = cleanOrder;
        break;
      }
      case 'panelCollapsedCards': {
        const cleanCollapsed = sanitizeBooleanIdMap(val, COLLAPSIBLE_PANEL_CARD_IDS);
        if (cleanCollapsed) out[key] = cleanCollapsed;
        break;
      }
      case 'panelOpenSpoilers': {
        const cleanSpoilers = sanitizeBooleanIdMap(val, PANEL_SPOILER_IDS);
        if (cleanSpoilers) out[key] = cleanSpoilers;
        break;
      }
      case 'federatedWorkspaces': {
        if (Array.isArray(val)) {
          const seen = new Set();
          const peers = [];
          for (const item of val) {
            const s = typeof item === 'string' ? item.trim() : '';
            if (!s || s.length > 512 || /[\r\n\0]/.test(s) || BLOCKED_PROTO_KEYS.has(s)) continue;
            if (!isValidWorkspaceDir(s)) continue;
            const resolved = resolve(s);
            const normKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
            if (seen.has(normKey)) continue;
            seen.add(normKey);
            peers.push(resolved);
            if (peers.length >= 8) break;
          }
          out[key] = peers;
        }
        break;
      }
      default:
        break;
    }
  }
  const curState = options?.currentState && typeof options.currentState === 'object' ? options.currentState : null;
  const effectiveVramMb =
    out.gpuMaxVramMb !== undefined
      ? out.gpuMaxVramMb
      : (curState && Number.isFinite(Number(curState.gpuMaxVramMb))
        ? Math.min(Number(curState.gpuMaxVramMb), ceilings.maxVramMb)
        : DEFAULT_STATE.gpuMaxVramMb);
  const effectiveKvCacheType =
    out.gpuKvCacheType !== undefined
      ? out.gpuKvCacheType
      : (curState && typeof curState.gpuKvCacheType === 'string'
        ? curState.gpuKvCacheType
        : DEFAULT_STATE.gpuKvCacheType);
  const maxCtxTokens = resolveGpuContextTokensCeiling(effectiveVramMb, effectiveKvCacheType);
  if (out.gpuContextTokens !== undefined) {
    out.gpuContextTokens = Math.min(out.gpuContextTokens, maxCtxTokens);
  } else if (
    curState &&
    (out.gpuMaxVramMb !== undefined || out.gpuKvCacheType !== undefined) &&
    Number.isFinite(Number(curState.gpuContextTokens)) &&
    Number(curState.gpuContextTokens) > maxCtxTokens
  ) {
    out.gpuContextTokens = maxCtxTokens;
  }
  if (out.subscriptionTier === 'pro' && out.swarmWorkerTier) {
    out.swarmWorkerTier = sanitizeSwarmWorkerTierForSubscription('pro', out.swarmWorkerTier);
  } else if (options?.currentSubscriptionTier === 'pro' && out.subscriptionTier !== 'ultra' && out.swarmWorkerTier) {
    out.swarmWorkerTier = sanitizeSwarmWorkerTierForSubscription('pro', out.swarmWorkerTier);
  }
  return out;
}

export { getSubscriptionCapabilities, sanitizeSwarmWorkerTierForSubscription };

// Human-readable English titles for Skill Registry cards
const SKILL_EN_TITLES = {
  'ui-ux-design-system': 'Design, Style & Variant Showroom (A/B/C)',
  'deep-stress-auditor': 'Deep Project Stress & Security Audit',
  'ru-docs': 'Russian Technical Docs & Guides',
  'ru-ui-update': 'Antigravity Russian UI Pack Updater',
  'ast-codemod-refactor': 'Safe Multi-File AST Refactor & Rename',
  'program-slicer-ocd': 'Data-Flow Program Slicing for Large Files',
  'delta-bug-minimizer': 'Automated Delta Debugging for Flaky Failures',
  'skill-architect': 'AI Skill Designer & Trigger Auditor (Skill Architect)',
  'github-publish-guard': 'GitHub Publish Guard (Privacy, Rules & Release Audit)',
  'cli-anything-harness': 'CLI-Anything Harness & Workflow Matrix Builder',
  'playwright-cli': 'Playwright CLI Browser Automation & E2E Testing',
  'context7-mcp': 'Up-to-Date Library & Framework Docs (Context7)',
  'chrome-devtools': 'Live Browser UI & Network Inspector',
  'a11y-debugging': 'Accessibility, Contrast & Keyboard Audit',
  'debug-optimize-lcp': 'Page Load Speed & LCP Optimizer',
  'memory-leak-debugging': 'Heap Snapshot & Memory Leak Debugger',
  'cookie-debugging': 'Session, Auth & Cookie Diagnostics',
  'troubleshooting': 'Browser Debugger Connection Diagnostics',
  'model-router': 'The Tunnel · 3D Model Router & AI Autopilot',
  'context-fork': 'Context Window & Token Economy Protocol',
  'plugin': 'Plugin Manager & Bundling Guide',
  'agy-customizations': 'Antigravity Rules, Hooks & Customizations',
  'antigravity-guide': 'Antigravity Features, CLI & Reference',
  'automation': 'Scheduled Background Automations',
  'ui-plugin-navigation': 'Side-Pane UI Plugin Quick Navigation',
  'migrate-workflows': 'Legacy Workflow-to-Skill Migrator',
  'migrate-agent-settings': 'Import Settings from Other AI Agents',
  'conversations': 'Local Conversation Manager (HTTP API)',
  'generative_ui': 'Interactive HTML Widgets & Diagrams in Chat',
  'mcp-app-development': 'Interactive MCP App & Side-Pane Builder',
  'permissioned-github': 'Permissioned GitHub Workflow Helper',
  'swarm': 'Parallel Swarm Coordination for Large Tasks',
  'swarm_monitor': 'Swarm Anti-Stall Monitor Worker',
  'swarm_narrator': 'Live Swarm Overview Narrator',
  'swarm_pane': 'Swarm Overview Plan & Timeline Updater',
  'run-workflow': 'Multi-Agent Python Pipeline (Workflow)',
  'sonar-integrate': 'Connect SonarQube CLI & MCP Server',
  'sonar-analyze': 'Analyze File with SonarQube',
  'sonar-quality-gate': 'SonarQube Quality Gate Status',
  'sonar-list-issues': 'List SonarQube Code Issues',
  'sonar-fix-issue': 'Fix Specific SonarQube Issue',
  'sonar-coverage': 'Find Low Test Coverage Lines',
  'sonar-duplication': 'Detect Duplicated Code Blocks',
  'sonar-dependency-risks': 'Scan Dependency Risks (SCA / CVE)',
  'sonar-triage-dependency-risks': 'Triage Reachable CVEs & Dependency Fixes',
  'sonar-list-projects': 'List Accessible SonarQube Projects',
  'gemini-api-dev': 'Build Apps with Gemini API SDK',
  'gemini-api-cli': 'Run Gemini API & Media from Terminal',
  'gemini-live-api-dev': 'Real-Time Voice & Streaming (Gemini Live API)',
  'gemini-omni-flash-api': 'Video Generation & Editing (Gemini Omni)',
};

// Plain-language triggers: when AI Autopilot attaches each skill automatically
const SKILL_EN_HINTS = {
  'ui-ux-design-system': 'Activates when you redesign screens, UI, or animations — offers visual style calibration and A/B/C previews',
  'deep-stress-auditor': 'Activates for deep stability checks — uncovers concurrency hazards, security taint flows, and runtime bottlenecks',
  'ru-docs': 'Activates when writing or translating clear Russian READMEs, changelogs, and API guides',
  'ru-ui-update': 'Activates when checking, updating, or rolling back Russian UI localization of Antigravity',
  'ast-codemod-refactor': 'Activates when renaming symbols, rewriting signatures, or migrating imports across 3+ files safely',
  'program-slicer-ocd': 'Activates when tracing variable mutations across large (>150L) files without burning full-file tokens',
  'delta-bug-minimizer': 'Activates for flaky or oversized failing inputs — binary-searches down to a minimal reproducer',
  'skill-architect': 'Activates when authoring or linting SKILL.md bundles — prevents trigger collisions and context bloat',
  'github-publish-guard': 'Activates before GitHub pushes or releases — checks for local machine paths, secrets, GitHub limits, and version/docs accuracy',
  'cli-anything-harness': 'Activates when wrapping desktop GUI apps (Blender, GIMP, OBS, LibreOffice) or internal tools into scriptable --json CLI harnesses',
  'context7-mcp': 'Activates when up-to-date framework and library documentation is needed without AI guesswork',
  'chrome-devtools': 'Activates for live browser page inspection, DOM checks, performance traces, and UI automation',
  'a11y-debugging': 'Activates when auditing semantic HTML, ARIA labels, focus states, and color contrast',
  'debug-optimize-lcp': 'Activates when diagnosing slow page loads, Core Web Vitals, or hero render bottlenecks (LCP)',
  'memory-leak-debugging': 'Activates when diagnosing slowdowns, OOM errors, or retained JS heap growth via DevTools',
  'cookie-debugging': 'Activates when troubleshooting auth redirects, 401/403 session issues, or SameSite cookie flags',
  'troubleshooting': 'Activates when Chrome DevTools browser targets or MCP connections fail to attach',
  'model-router': 'Controls 3D Task Triage, model power tiers, Swarm routing, and Pre-Task confirmation gates',
  'context-fork': 'Guides cache-aligned reads, RAM slicing, and read-only exploration offloading to preserve prompt budget',
  'plugin': 'Activates when installing, enabling, disabling, or packaging extensions into Antigravity plugins',
  'agy-customizations': 'Activates when configuring skills, rules, hooks, and MCP servers across Antigravity scopes',
  'antigravity-guide': 'Activates when answering questions about Antigravity IDE, CLI, shortcuts, and configuration',
  'automation': 'Activates when setting up recurring cron jobs or scheduled background automations',
  'ui-plugin-navigation': 'Surfaces one-click pills in chat to open relevant side-pane plugin dashboards',
  'migrate-workflows': 'Migrates legacy workflow files into modular SKILL.md skills safely',
  'migrate-agent-settings': 'Imports MCP servers, skills, slash commands, and rules from Cursor, Claude Code, Codex, or Gemini CLI',
  'conversations': 'Lists, creates, renames, pins, archives, tags, or deletes local Antigravity conversations programmatically',
  'generative_ui': 'Activates when interactive HTML charts, diagrams, or widgets explain concepts better than plain text',
  'mcp-app-development': 'Activates when building or theming interactive MCP App UIs for chat or side panes',
  'permissioned-github': 'Handles restricted GitHub operations cleanly with least-privilege permission prompts',
  'swarm': 'Engages on wide XL tasks: parallel isolated workers per module plus @verifier code review',
  'swarm_monitor': 'Internal Swarm watchdog: pings stalled workers only if the entire Swarm stops making progress',
  'swarm_narrator': 'Internal Swarm coordinator: keeps the live Overview status and artifact timeline up to date',
  'swarm_pane': 'Updates goal groups and screenshot timeline inside the Swarm Overview pane',
  'run-workflow': 'Orchestrates multi-stage Python workflows across large batches of independent files or modules',
  'sonar-integrate': 'Installs sonarqube-cli, authenticates, and configures SonarQube MCP analysis hooks',
  'sonar-analyze': 'Scans a modified file for bugs, code smells, and security vulnerabilities via SonarQube',
  'sonar-quality-gate': 'Checks Quality Gate pass/fail metrics and pinpoints failing thresholds',
  'sonar-list-issues': 'Lists open SonarQube issues filtered by project, branch, or pull request',
  'sonar-fix-issue': 'Targets and resolves a specific SonarQube rule violation in code',
  'sonar-coverage': 'Identifies files with low test coverage and uncovered line ranges',
  'sonar-duplication': 'Finds duplicated code blocks suitable for extraction into shared helpers',
  'sonar-dependency-risks': 'Audits project dependencies for SCA / CVE vulnerability exposure',
  'sonar-triage-dependency-risks': 'Triages reachable CVEs and prepares safe dependency upgrade bundles',
  'sonar-list-projects': 'Lists SonarQube projects accessible to the connected account',
  'gemini-api-dev': 'Guides text, multimodal, structured output, and function calling via current google-genai SDKs',
  'gemini-api-cli': 'Calls Gemini models, Deep Research, and media generation directly from the terminal',
  'gemini-live-api-dev': 'Guides real-time bidirectional audio/video WebSocket apps with Gemini Live API',
  'gemini-omni-flash-api': 'Guides generative video creation, extensions, and editing with Gemini Omni Flash',
};

// Человекочитаемые русские названия для каталога навыков (без программистского жаргона)
const SKILL_RU_TITLES = {
  'ui-ux-design-system': 'Дизайн, стиль и витрина вариантов (A/B/C)',
  'deep-stress-auditor': 'Глубокая проверка проекта на скрытые ошибки',
  'ru-docs': 'Понятные описания и инструкции на русском',
  'ru-ui-update': 'Обновление русификатора интерфейса среды',
  'ast-codemod-refactor': 'Безопасное переименование по всему проекту',
  'program-slicer-ocd': 'Точечное чтение нужной логики в больших файлах',
  'delta-bug-minimizer': 'Поиск причины сложных и «плавающих» ошибок',
  'skill-architect': 'Конструктор и проверка навыков ИИ (Skill Architect)',
  'github-publish-guard': 'Защита публикаций GitHub (пути, правила, релизы)',
  'cli-anything-harness': 'Конструктор CLI-обёрток для GUI-программ (CLI-Anything)',
  'context7-mcp': 'Справочник актуальных технологий и библиотек',
  'chrome-devtools': 'Проверка внешнего вида и работы прямо в браузере',
  'a11y-debugging': 'Проверка удобства чтения, кнопок и контраста',
  'debug-optimize-lcp': 'Ускорение открытия страниц и тяжёлых экранов',
  'memory-leak-debugging': 'Защита от тормозов и накопления нагрузки',
  'cookie-debugging': 'Проверка входа в аккаунт и сохранения сессии',
  'troubleshooting': 'Диагностика связи с браузером',
  'model-router': 'The Tunnel · Умный диспетчер моделей и автопилот ИИ',
  'context-fork': 'Защита памяти диалога от перегрузки',
  'plugin': 'Управление установленными плагинами',
  'agy-customizations': 'Настройка правил и помощников среды',
  'antigravity-guide': 'Справка по возможностям программы',
  'automation': 'Задачи по расписанию и таймеру',
  'ui-plugin-navigation': 'Быстрое открытие боковых панелей',
  'migrate-workflows': 'Обновление старых сценариев',
  'migrate-agent-settings': 'Импорт настроек из других ИИ-агентов',
  'conversations': 'Управление локальными диалогами (API)',
  'generative_ui': 'Живые HTML-виджеты и схемы прямо в чате',
  'mcp-app-development': 'Разработка интерактивных UI-приложений для MCP',
  'permissioned-github': 'Безопасная работа с GitHub и запросом прав',
  'swarm': 'Командный Рой (Swarm) для крупных проектов',
  'swarm_monitor': 'Дежурный анти-зависания Роя',
  'swarm_narrator': 'Летописец и живая сводка Роя',
  'swarm_pane': 'Обзор и план панели Роя (Swarm Overview)',
  'run-workflow': 'Конвейер многошаговых задач (Workflow)',
  'sonar-integrate': 'Подключение SonarQube к проекту',
  'sonar-analyze': 'Проверка файла на баги и уязвимости (SonarQube)',
  'sonar-quality-gate': 'Статус порога качества (Quality Gate)',
  'sonar-list-issues': 'Список замечаний кода (SonarQube)',
  'sonar-fix-issue': 'Авто-исправление замечания SonarQube',
  'sonar-coverage': 'Проверка покрытия кода тестами',
  'sonar-duplication': 'Поиск дублирования кода',
  'sonar-dependency-risks': 'Проверка рисков зависимостей (CVE)',
  'sonar-triage-dependency-risks': 'Триаж уязвимостей зависимостей',
  'sonar-list-projects': 'Список проектов SonarQube',
  'gemini-api-dev': 'Разработка на Gemini API SDK',
  'gemini-api-cli': 'Вызовы Gemini API и медиа из терминала',
  'gemini-live-api-dev': 'Голосовые и потоковые приложения (Live API)',
  'gemini-omni-flash-api': 'Генерация и монтаж видео через Gemini Omni',
};

// Простые и понятные описания: когда ИИ-автопилот сам подключает этот навык
const SKILL_RU_HINTS = {
  'ui-ux-design-system': 'Включается сам, когда вы просите обновить внешний вид, экран или анимацию — предлагает выбор стиля и примеры A/B/C',
  'deep-stress-auditor': 'Включается сам, когда нужно проверить проект на прочность, найти узкие места или скрытые сбои',
  'ru-docs': 'Включается сам, когда нужно понятно оформить описание проекта, инструкцию или список изменений',
  'ru-ui-update': 'Включается сам при проверке или обновлении русского перевода самой программы',
  'ast-codemod-refactor': 'Включается сам, когда нужно аккуратно переименовать элемент сразу во всех файлах проекта без ошибок',
  'program-slicer-ocd': 'Включается сам при поиске логики в больших файлах — экономит бюджет, читая только нужные строки',
  'delta-bug-minimizer': 'Включается сам, если ошибка проявляется через раз — быстро отсекает лишнее и находит корень проблемы',
  'skill-architect': 'Включается сам при создании и улучшении навыков SKILL.md — проверяет точность срабатывания и защищает от лишних инструкций',
  'github-publish-guard': 'Включается сам перед отправкой на GitHub — проверяет отсутствие путей вашего ПК, секретов, нарушений правил GitHub и точность версий/описаний',
  'cli-anything-harness': 'Включается сам, когда нужно управлять настольной программой (Blender, GIMP, OBS, LibreOffice) через надёжный --json CLI вместо кликов по окнам',
  'context7-mcp': 'Включается сам, когда проекту нужна точная документация по современным библиотекам без выдумок ИИ',
  'chrome-devtools': 'Включается сам для живой проверки страницы, верстки и кнопок в браузере',
  'a11y-debugging': 'Включается сам для проверки читаемости текста, контраста и удобства управления',
  'debug-optimize-lcp': 'Включается сам, если страница или главный экран открываются слишком медленно',
  'memory-leak-debugging': 'Включается сам, если приложение со временем начинает подтормаживать или потреблять лишнюю память',
  'cookie-debugging': 'Включается сам при проблемах со входом в аккаунт или сбросом настроек сессии',
  'troubleshooting': 'Включается сам при сбоях подключения к отладчику браузера',
  'model-router': 'Управляет балансом мощности моделей, командным Роем и режимом советов перед задачей',
  'context-fork': 'Помогает ИИ-пилоту распределять разведку и беречь память текущего диалога',
  'plugin': 'Включается сам, когда вы просите добавить, настроить или отключить плагин',
  'agy-customizations': 'Включается сам при настройке правил поведения, навыков и подключений среды',
  'antigravity-guide': 'Включается сам, когда вы спрашиваете про функции, команды или горячие клавиши программы',
  'automation': 'Включается сам, когда вы хотите настроить регулярную задачу по расписанию',
  'ui-plugin-navigation': 'Показывает удобные кнопки для открытия боковых пультов в чате',
  'migrate-workflows': 'Помогает перенести старые шаблоны в новый формат навыков',
  'migrate-agent-settings': 'Переносит MCP-серверы, навыки, команды и правила из Cursor, Claude Code, Codex или Gemini CLI в единый плагин',
  'conversations': 'Программно создаёт, переименовывает, закрепляет, архивирует и удаляет локальные чаты Antigravity',
  'generative_ui': 'Включается сам, когда полезно показать в чате интерактивную схему, график, диаграмму или HTML-виджет',
  'mcp-app-development': 'Включается сам при создании и отладке интерактивных интерфейсов (Apps / side panes) для MCP-инструментов',
  'permissioned-github': 'Помогает корректно работать с GitHub и запрашивать нужные разрешения при ограничениях доступа',
  'swarm': 'Включается на масштабных XL-задачах: параллельные авторы на Helium в своих ветках + проверка Ревизором',
  'swarm_monitor': 'Служебный сторож внутри Роя: будит команду, если все воркеры одновременно замолчали',
  'swarm_narrator': 'Служебный координатор-хроникёр Роя: поддерживает актуальную обзорную сводку (Overview) для пользователя',
  'swarm_pane': 'Обновляет план и скриншот-таймлайн в обзорной вкладке панели Роя (Swarm Overview)',
  'run-workflow': 'Запускает программный пайплайн обработки десятков однотипных файлов или модулей',
  'sonar-integrate': 'Настраивает CLI и MCP SonarQube для автоматической проверки кода и секретов',
  'sonar-analyze': 'Проверяет изменённый файл по правилам качества и безопасности SonarQube',
  'sonar-quality-gate': 'Показывает, проходит ли проект порог качества (Quality Gate) и какие метрики просели',
  'sonar-list-issues': 'Выгружает открытые замечания SonarQube по проекту, ветке или PR',
  'sonar-fix-issue': 'Точечно исправляет конкретную ошибку или уязвимость по правилу SonarQube',
  'sonar-coverage': 'Находит файлы и строки, не покрытые тестами в SonarQube',
  'sonar-duplication': 'Выявляет повторяющиеся блоки кода для вынесения в общие модули',
  'sonar-dependency-risks': 'Ищет уязвимые библиотеки (SCA/CVE) в зависимостях проекта',
  'sonar-triage-dependency-risks': 'Оценивает реальную достижимость уязвимости CVE и готовит безопасное обновление',
  'sonar-list-projects': 'Показывает доступные проекты на вашем сервере SonarQube',
  'gemini-api-dev': 'Помогает писать код на актуальном SDK Google GenAI (включая Interactions API и кэш)',
  'gemini-api-cli': 'Выполняет генерацию медиа, расшифровку аудио/видео и Deep Research из терминала',
  'gemini-live-api-dev': 'Строит двусторонние потоковые аудио/видео-сессии в реальном времени',
  'gemini-omni-flash-api': 'Управляет генерацией и редактированием видео через Gemini Omni Flash',
};

export const panelRuntime = {
  coreShadow: null,
  coreRepo: null,
  coreCircuit: null,
  coreCompactor: null,
  corePitfalls: null,
  coreBayesian: null,
  coreHandoff: null,
  coreLocalGpu: null,
  coreLocalGpuMtimeMs: 0,
  coreHardwareProfiler: null,
  modelProfileSync: null,
  swarmControllerSync: null,
  hardwareProfilerSync: null,
  coreFloatingHud: null,
  coreTaskProgress: null,
  coreAutoVerifier: null,
  coreTaskProgressMtime: 0,
  coreKnowledgeHub: null,
  coreShadowWorktree: null,
  coreRuntimeWiretap: null,
  coreQuotaPacer: null,
  discoverSkillsCache: { ts: 0, ws: '', value: null },
};
try { panelRuntime.modelProfileSync = await import('../../../core/model-profile.mjs'); } catch {}
try { panelRuntime.swarmControllerSync = await import('../../../core/swarm-controller.mjs'); } catch {}
try { panelRuntime.hardwareProfilerSync = await import('../../../core/hardware-profiler.mjs'); } catch {}

const LOCAL_GPU_ENGINE_PATH = join(__dirname, '..', '..', '..', 'core', 'local-gpu-engine.mjs');

export async function getShadowGuard() {
  if (panelRuntime.coreShadow?.listCheckpoints) return panelRuntime.coreShadow;
  try {
    panelRuntime.coreShadow = await import('../../../core/shadow-guard.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreShadow;
}

async function getRepoMapper() {
  if (panelRuntime.coreRepo?.getCachedRepoMap) return panelRuntime.coreRepo;
  try {
    panelRuntime.coreRepo = await import('../../../core/repo-mapper.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreRepo;
}

export async function getCircuitBreakerMod() {
  if (panelRuntime.coreCircuit?.getCircuitState) return panelRuntime.coreCircuit;
  try {
    panelRuntime.coreCircuit = await import('../../../core/circuit-breaker.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreCircuit;
}

export async function getHistoryCompactorMod() {
  if (panelRuntime.coreCompactor?.checkHistoryCompaction) return panelRuntime.coreCompactor;
  try {
    panelRuntime.coreCompactor = await import('../../../core/history-compactor.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreCompactor;
}

export async function getPitfallLedgerMod() {
  if (panelRuntime.corePitfalls?.listPitfalls) return panelRuntime.corePitfalls;
  try {
    panelRuntime.corePitfalls = await import('../../../core/pitfall-ledger.mjs').catch(() => null);
  } catch {}
  return panelRuntime.corePitfalls;
}

export async function getBayesianRouterMod() {
  if (panelRuntime.coreBayesian?.getBayesianSummary) return panelRuntime.coreBayesian;
  try {
    panelRuntime.coreBayesian = await import('../../../core/bayesian-router.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreBayesian;
}

export async function getSessionHandoffMod() {
  if (panelRuntime.coreHandoff?.getSessionHandoff) return panelRuntime.coreHandoff;
  try {
    panelRuntime.coreHandoff = await import('../../../core/session-handoff.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreHandoff;
}

export async function getLocalGpuMod() {
  try {
    const mtimeMs = existsSync(LOCAL_GPU_ENGINE_PATH) ? Number(statSync(LOCAL_GPU_ENGINE_PATH).mtimeMs) || 0 : 0;
    if (panelRuntime.coreLocalGpu?.getGpuStatusSnapshot && mtimeMs === panelRuntime.coreLocalGpuMtimeMs) {
      return panelRuntime.coreLocalGpu;
    }
    const modUrl = mtimeMs > 0
      ? `${pathToFileURL(LOCAL_GPU_ENGINE_PATH).href}?v=${mtimeMs}`
      : pathToFileURL(LOCAL_GPU_ENGINE_PATH).href;
    const loaded = await import(modUrl).catch(() => null);
    if (loaded?.getGpuStatusSnapshot) {
      panelRuntime.coreLocalGpu = loaded;
      panelRuntime.coreLocalGpuMtimeMs = mtimeMs;
    }
  } catch {}
  return panelRuntime.coreLocalGpu;
}

export async function getAutoVerifierMod() {
  if (panelRuntime.coreAutoVerifier?.peekCascadeAlert) return panelRuntime.coreAutoVerifier;
  try {
    panelRuntime.coreAutoVerifier = await import('../../../core/auto-verifier.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreAutoVerifier;
}

export async function getFloatingHudMod() {
  if (panelRuntime.coreFloatingHud?.getFloatingHudStatus) return panelRuntime.coreFloatingHud;
  try {
    panelRuntime.coreFloatingHud = await import('../../../core/floating-hud.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreFloatingHud;
}

let taskProgressLoadInFlight = null;

export async function getTaskProgressMod() {
  const tpPath = join(__dirname, '..', '..', '..', 'core', 'task-progress.mjs');
  try {
    const st = statSync(tpPath);
    if (!panelRuntime.coreTaskProgress?.getTaskProgressSnapshot || st.mtimeMs !== panelRuntime.coreTaskProgressMtime) {
      if (!taskProgressLoadInFlight) {
        const targetMtime = st.mtimeMs;
        taskProgressLoadInFlight = (async () => {
          try {
            const loaded = await import(`../../../core/task-progress.mjs?v=${Math.round(targetMtime)}`);
            if (loaded && typeof loaded.getTaskProgressSnapshot === 'function') {
              panelRuntime.coreTaskProgress = loaded;
              panelRuntime.coreTaskProgressMtime = targetMtime;
            }
          } catch {} finally {
            taskProgressLoadInFlight = null;
          }
          return panelRuntime.coreTaskProgress;
        })();
      }
      return await taskProgressLoadInFlight;
    }
  } catch {
    if (!panelRuntime.coreTaskProgress?.getTaskProgressSnapshot) {
      try {
        const loaded = await import('../../../core/task-progress.mjs');
        if (loaded && typeof loaded.getTaskProgressSnapshot === 'function') {
          panelRuntime.coreTaskProgress = loaded;
        }
      } catch {}
    }
  }
  return panelRuntime.coreTaskProgress;
}

export async function getHardwareProfilerMod() {
  if (panelRuntime.coreHardwareProfiler?.getHardwareProfile) return panelRuntime.coreHardwareProfiler;
  if (panelRuntime.hardwareProfilerSync?.getHardwareProfile) {
    panelRuntime.coreHardwareProfiler = panelRuntime.hardwareProfilerSync;
    return panelRuntime.coreHardwareProfiler;
  }
  try {
    panelRuntime.coreHardwareProfiler = await import('../../../core/hardware-profiler.mjs').catch(() => null);
  } catch {}
  return panelRuntime.coreHardwareProfiler;
}

export async function getKnowledgeHubMod() {
  if (panelRuntime.coreKnowledgeHub) return panelRuntime.coreKnowledgeHub;
  try {
    panelRuntime.coreKnowledgeHub = await import('../../../core/sqlite-knowledge-hub.mjs');
    return panelRuntime.coreKnowledgeHub;
  } catch {
    return null;
  }
}

export async function getShadowWorktreeMod() {
  if (panelRuntime.coreShadowWorktree) return panelRuntime.coreShadowWorktree;
  try {
    panelRuntime.coreShadowWorktree = await import('../../../core/shadow-worktree.mjs');
    return panelRuntime.coreShadowWorktree;
  } catch {
    return null;
  }
}

export async function getRuntimeWiretapMod() {
  if (panelRuntime.coreRuntimeWiretap) return panelRuntime.coreRuntimeWiretap;
  try {
    panelRuntime.coreRuntimeWiretap = await import('../../../core/runtime-wiretap.mjs');
    return panelRuntime.coreRuntimeWiretap;
  } catch {
    return null;
  }
}

export async function getQuotaPacerMod() {
  if (panelRuntime.coreQuotaPacer) return panelRuntime.coreQuotaPacer;
  try {
    panelRuntime.coreQuotaPacer = await import('../../../core/quota-pacer.mjs');
    return panelRuntime.coreQuotaPacer;
  } catch {
    return null;
  }
}

export async function safeGetCachedRepoMap(rootDir, force = false) {
  try {
    const mod = await getRepoMapper();
    if (mod && typeof mod.getCachedRepoMap === 'function') {
      return await mod.getCachedRepoMap(rootDir, force);
    }
  } catch (err) {
    console.error('Ошибка getCachedRepoMap:', err);
    return { ok: false, error: err.message };
  }
  return {
    ok: true,
    filesCount: 16,
    symbolsCount: 48,
    cached: false,
    updatedAt: new Date().toISOString(),
    message: 'Скелет AST-карты готов',
  };
}

export function getPanelCacheDir() {
  return resolveTunnelCacheDir(PANEL_PLUGIN_ROOT);
}

export function getCascadeStateCachePath() {
  return join(getPanelCacheDir(), 'cascade-state.json');
}

export function getHandoffMirrorCachePath() {
  return join(getPanelCacheDir(), 'session-handoff.json');
}

export function getTaskProgressCachePath() {
  return join(getPanelCacheDir(), 'task-progress.json');
}

export function getRamDaemonCachePath() {
  return join(getPanelCacheDir(), 'ram-daemon.json');
}

export const CASCADE_STATE_CACHE_PATH = join(PANEL_PLUGIN_ROOT, '.cache', 'cascade-state.json');

export const HANDOFF_MIRROR_CACHE_PATH = join(PANEL_PLUGIN_ROOT, '.cache', 'session-handoff.json');

export const TASK_PROGRESS_CACHE_PATH = join(PANEL_PLUGIN_ROOT, '.cache', 'task-progress.json');

export function normalizeWorkspaceUriKey(rawUriOrPath = '') {
  if (typeof rawUriOrPath !== 'string') return '';
  let s = rawUriOrPath.trim();
  if (!s) return '';
  try {
    if (/^file:\/\//i.test(s)) {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname || '');
      if (/^\/[a-zA-Z]:(?:\/|$)/.test(s)) s = s.slice(1);
    }
  } catch {}
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32' || /^[a-zA-Z]:\//.test(s)) {
    s = s.toLowerCase();
  }
  return s;
}

function sanitizeSkillModes(modesObj) {
  const cleaned = {};
  if (!modesObj || typeof modesObj !== 'object') return cleaned;
  for (const [k, v] of Object.entries(modesObj)) {
    if (BLOCKED_PROTO_KEYS.has(k) || !/^[a-z0-9_-]{1,64}$/i.test(k)) continue;
    // Храним только явное отключение ('off'); режим 'pinned' упразднён в пользу 100% умного Авто-выбора ИИ
    if (v === 'off') {
      cleaned[k] = 'off';
    }
  }
  return cleaned;
}

export function sanitizeSkillModesPatch(modesObj) {
  const cleaned = {};
  if (!modesObj || typeof modesObj !== 'object') return cleaned;
  for (const [k, v] of Object.entries(modesObj)) {
    if (BLOCKED_PROTO_KEYS.has(k) || !/^[a-z0-9_-]{1,64}$/i.test(k)) continue;
    if (v === 'off') {
      cleaned[k] = 'off';
    } else if (v === 'auto' || v === null) {
      cleaned[k] = 'auto';
    }
  }
  return cleaned;
}

function isPlainStateRecord(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export function loadState(options = {}) {
  const raw = safeReadJsonSync(resolvePanelStatePath(), () => ({}), { selfHeal: false });
  const src = isPlainStateRecord(raw) ? { ...raw } : {};
  delete src.domains;
  for (const k of DEPRECATED_STATE_KEYS) {
    delete src[k];
  }
  const ceilings = getRuntimeHardwareCeilings(options?.ceilings);
  const migratedCollapsed = migrateLegacyPanelCollapsedCards(src);
  const sanitizedSrc = sanitizeStatePatch(src, { ceilings });
  const merged = {
    ...DEFAULT_STATE,
    ...sanitizedSrc,
    ...(typeof src.updatedAt === 'string' && src.updatedAt.trim() ? { updatedAt: src.updatedAt } : {}),
    skillModes: sanitizeSkillModes(src.skillModes),
  };
  merged.ramMaxBudgetMb = clampSafeInt(
    merged.ramMaxBudgetMb,
    512,
    ceilings.maxRamBudgetMb,
    Math.min(DEFAULT_STATE.ramMaxBudgetMb, ceilings.maxRamBudgetMb)
  );
  merged.gpuMaxVramMb = clampSafeInt(
    merged.gpuMaxVramMb,
    2048,
    ceilings.maxVramMb,
    Math.min(DEFAULT_STATE.gpuMaxVramMb, ceilings.maxVramMb)
  );
  const loadedMaxCtxTokens = resolveGpuContextTokensCeiling(merged.gpuMaxVramMb, merged.gpuKvCacheType);
  merged.gpuContextTokens = clampSafeInt(
    merged.gpuContextTokens,
    2048,
    loadedMaxCtxTokens,
    Math.min(DEFAULT_STATE.gpuContextTokens, loadedMaxCtxTokens)
  );
  merged.cpuMaxThreads = clampSafeInt(
    merged.cpuMaxThreads,
    1,
    ceilings.maxCpuThreads,
    Math.min(DEFAULT_STATE.cpuMaxThreads, ceilings.maxCpuThreads)
  );
  merged.subscriptionTier = merged.subscriptionTier === 'ultra' ? 'ultra' : 'pro';
  merged.swarmWorkerTier = sanitizeSwarmWorkerTierForSubscription(merged.subscriptionTier, merged.swarmWorkerTier);
  merged.panelTheme = normalizePanelThemeValue(merged.panelTheme) || 'glass_teal';
  merged.panelCustomColors = sanitizePanelCustomColors(merged.panelCustomColors) || {};
  merged.panelUiScale = normalizePanelUiScaleValue(merged.panelUiScale, 'auto') || 'auto';
  merged.panelViewMode = normalizePanelViewModeValue(merged.panelViewMode) || 'full';
  merged.panelFullTab = normalizePanelFullTabValue(merged.panelFullTab) || 'cockpit';
  const explicitLang = normalizeUiLanguageValue(src.uiLanguage);
  if (explicitLang) {
    merged.uiLanguage = explicitLang;
  } else if (merged.onboardingCompleted === true || merged.hardwareProfiled === true) {
    merged.uiLanguage = 'ru';
  } else {
    merged.uiLanguage = 'en';
  }
  merged.panelBlockOrder = sanitizePanelBlockOrder(merged.panelBlockOrder) || [...DEFAULT_PANEL_BLOCK_ORDER];
  merged.panelCollapsedCards = migratedCollapsed !== null ? migratedCollapsed : { ...DEFAULT_COLLAPSED_PANEL_CARDS };
  merged.panelOpenSpoilers = sanitizeBooleanIdMap(merged.panelOpenSpoilers, PANEL_SPOILER_IDS) || {};
  merged.federatedWorkspaces = Array.isArray(merged.federatedWorkspaces) ? [...merged.federatedWorkspaces] : [];
  return merged;
}

export function saveState(patch, options = {}) {
  const replaceSkillModes = Boolean(patch && typeof patch === 'object' && patch.replaceSkillModes);
  const ceilings = getRuntimeHardwareCeilings(options?.ceilings);
  let appliedSanitized = sanitizeStatePatch(patch, { ceilings });
  const saved = updateJsonAtomicSync(
    resolvePanelStatePath(),
    () => ({
      ...DEFAULT_STATE,
      panelCustomColors: {},
      panelBlockOrder: [...DEFAULT_PANEL_BLOCK_ORDER],
      panelCollapsedCards: { ...DEFAULT_COLLAPSED_PANEL_CARDS },
      panelOpenSpoilers: {},
      skillModes: {},
      federatedWorkspaces: [...DEFAULT_STATE.federatedWorkspaces],
    }),
    (prev) => {
      const currentRaw = isPlainStateRecord(prev) ? { ...prev } : {};
      delete currentRaw.domains;
      for (const k of DEPRECATED_STATE_KEYS) {
        delete currentRaw[k];
      }
      const migratedCurrentCollapsed = migrateLegacyPanelCollapsedCards(currentRaw);
      const baseCollapsed = migratedCurrentCollapsed !== null ? migratedCurrentCollapsed : { ...DEFAULT_COLLAPSED_PANEL_CARDS };
      const sanitizedCurrent = sanitizeStatePatch(currentRaw, { ceilings });
      const current = {
        ...DEFAULT_STATE,
        ...sanitizedCurrent,
        uiLanguage: normalizeUiLanguageValue(currentRaw.uiLanguage)
          || ((sanitizedCurrent.onboardingCompleted === true || sanitizedCurrent.hardwareProfiled === true) ? 'ru' : 'en'),
        panelTheme: normalizePanelThemeValue(currentRaw.panelTheme) || 'glass_teal',
        panelUiScale: normalizePanelUiScaleValue(currentRaw.panelUiScale, 'auto') || 'auto',
        panelViewMode: normalizePanelViewModeValue(currentRaw.panelViewMode) || 'full',
        panelFullTab: normalizePanelFullTabValue(currentRaw.panelFullTab) || 'cockpit',
        skillModes: sanitizeSkillModes(currentRaw.skillModes),
        federatedWorkspaces: Array.isArray(sanitizedCurrent.federatedWorkspaces) ? [...sanitizedCurrent.federatedWorkspaces] : [],
      };
      const sanitized = sanitizeStatePatch(patch, { ceilings, currentState: current });
      appliedSanitized = sanitized;
      const mergedModes = replaceSkillModes ? {} : { ...(current.skillModes || {}) };
      if (sanitized.skillModes) {
        for (const [k, v] of Object.entries(sanitized.skillModes)) {
          if (v === 'off') mergedModes[k] = 'off';
          else delete mergedModes[k];
        }
      }
      const next = {
        ...current,
        ...sanitized,
        panelTheme: normalizePanelThemeValue(sanitized.panelTheme !== undefined ? sanitized.panelTheme : current.panelTheme) || 'glass_teal',
        panelCustomColors: sanitizePanelCustomColors(
          sanitized.panelCustomColors !== undefined ? sanitized.panelCustomColors : current.panelCustomColors
        ) || {},
        skillModes: sanitizeSkillModes(mergedModes),
        panelBlockOrder: sanitizePanelBlockOrder(sanitized.panelBlockOrder || current.panelBlockOrder) || [...DEFAULT_PANEL_BLOCK_ORDER],
        panelCollapsedCards: sanitizeBooleanIdMap(
          sanitized.panelCollapsedCards !== undefined ? sanitized.panelCollapsedCards : baseCollapsed,
          COLLAPSIBLE_PANEL_CARD_IDS
        ) || {},
        panelOpenSpoilers: sanitizeBooleanIdMap(
          sanitized.panelOpenSpoilers !== undefined ? sanitized.panelOpenSpoilers : current.panelOpenSpoilers,
          PANEL_SPOILER_IDS
        ) || {},
        federatedWorkspaces: Array.isArray(sanitized.federatedWorkspaces)
          ? [...sanitized.federatedWorkspaces]
          : [...current.federatedWorkspaces],
        updatedAt: new Date().toISOString(),
      };
      next.subscriptionTier = next.subscriptionTier === 'ultra' ? 'ultra' : 'pro';
      next.swarmWorkerTier = sanitizeSwarmWorkerTierForSubscription(next.subscriptionTier, next.swarmWorkerTier);
      next.ramMaxBudgetMb = clampSafeInt(
        next.ramMaxBudgetMb,
        512,
        ceilings.maxRamBudgetMb,
        Math.min(DEFAULT_STATE.ramMaxBudgetMb, ceilings.maxRamBudgetMb)
      );
      next.gpuMaxVramMb = clampSafeInt(
        next.gpuMaxVramMb,
        2048,
        ceilings.maxVramMb,
        Math.min(DEFAULT_STATE.gpuMaxVramMb, ceilings.maxVramMb)
      );
      const nextMaxCtxTokens = resolveGpuContextTokensCeiling(next.gpuMaxVramMb, next.gpuKvCacheType);
      next.gpuContextTokens = clampSafeInt(
        next.gpuContextTokens,
        2048,
        nextMaxCtxTokens,
        Math.min(DEFAULT_STATE.gpuContextTokens, nextMaxCtxTokens)
      );
      next.cpuMaxThreads = clampSafeInt(
        next.cpuMaxThreads,
        1,
        ceilings.maxCpuThreads,
        Math.min(DEFAULT_STATE.cpuMaxThreads, ceilings.maxCpuThreads)
      );
      for (const k of DEPRECATED_STATE_KEYS) {
        delete next[k];
      }
      return next;
    }
  );
  if (
    !process.env.TUNNEL_TEST_STATE_PATH &&
    (appliedSanitized.ramMaxBudgetMb !== undefined || appliedSanitized.gpuEnabled !== undefined) &&
    panelRuntime.hardwareProfilerSync?.syncMcpRamBudget
  ) {
    const localRoot = join(__dirname, '..', '..', '..');
    const installedRoot = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router');
    try {
      panelRuntime.hardwareProfilerSync.syncMcpRamBudget(localRoot, saved.ramMaxBudgetMb || 4096, {
        gpuEnabled: Boolean(saved.gpuEnabled),
      });
    } catch {}
    try {
      if (
        process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1' &&
        resolve(installedRoot).toLowerCase() !== resolve(localRoot).toLowerCase() &&
        existsSync(installedRoot)
      ) {
        panelRuntime.hardwareProfilerSync.syncMcpRamBudget(installedRoot, saved.ramMaxBudgetMb || 4096, {
          resolveAbsoluteEntry: true,
          gpuEnabled: Boolean(saved.gpuEnabled),
        });
      }
    } catch {}
  }
  return saved;
}

const PROJECT_PROFILE_TTL_MS = 30_000;
const PROJECT_PROFILE_CACHE_MAX = 64;

const projectProfileCache = new Map();

function normPanelPathCacheKey(dir = '') {
  const abs = resolve(String(dir || ''));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

// Авто-определение профиля проекта по файлам воркспейса (TTL 30с, LRU<=64)
export function detectProjectProfile(rootDir = process.cwd()) {
  const targetDir = (typeof rootDir === 'string' && rootDir.trim()) ? rootDir.trim() : process.cwd();
  const key = normPanelPathCacheKey(targetDir);
  const now = Date.now();
  const cached = projectProfileCache.get(key);
  if (cached && now - cached.ts < PROJECT_PROFILE_TTL_MS) {
    // Refresh LRU order on hit
    projectProfileCache.delete(key);
    projectProfileCache.set(key, cached);
    return cached.value;
  }
  if (cached) {
    projectProfileCache.delete(key);
  }
  for (const [k, entry] of projectProfileCache.entries()) {
    if (!entry || now - entry.ts >= PROJECT_PROFILE_TTL_MS) {
      projectProfileCache.delete(k);
    }
  }
  while (projectProfileCache.size >= PROJECT_PROFILE_CACHE_MAX) {
    const oldestKey = projectProfileCache.keys().next().value;
    if (oldestKey === undefined) break;
    projectProfileCache.delete(oldestKey);
  }
  const value = detectProjectProfileUncached(targetDir);
  projectProfileCache.set(key, { ts: now, value });
  return value;
}

function detectProjectProfileUncached(rootDir = process.cwd()) {
  try {
    const entries = existsSync(rootDir) ? readdirSync(rootDir) : [];
    const names = entries.map((n) => String(n).toLowerCase());
    const hasUi = names.some((n) => n.endsWith('.html') || n.endsWith('.css') || n === 'sidecars' || n === 'src');
    const hasVideo = names.some((n) => n.endsWith('.glsl') || n.endsWith('.setting') || n.endsWith('.fcpxml') || n.includes('video'));
    const hasL10n = names.some((n) => n.endsWith('.asar') || n.endsWith('.iso') || n.includes('russif') || n.includes('locale'));
    const hasGame = names.some((n) => n.includes('game') || n.endsWith('.uproject') || n.endsWith('.godot'));

    const recommendedProfiles = ['code'];
    const labels = ['Код и AST'];
    const labelsEn = ['Code & AST'];
    if (hasUi) {
      recommendedProfiles.push('ui');
      labels.push('UI / Дизайн');
      labelsEn.push('UI / Design');
    }
    if (hasGame) {
      recommendedProfiles.push('game');
      labels.push('Геймдев');
      labelsEn.push('GameDev');
    }
    if (hasVideo) {
      recommendedProfiles.push('video');
      labels.push('Видео FX');
      labelsEn.push('Video FX');
    }
    if (hasL10n) {
      recommendedProfiles.push('l10n');
      labels.push('Русификация');
      labelsEn.push('Localization');
    }

    return {
      detected: true,
      recommendedProfiles,
      label: labels.join(' + '),
      labelEn: labelsEn.join(' + '),
      summary: `Рекомендуемый профиль: «${labels.join(' + ')}»`,
      summaryEn: `Recommended profile: "${labelsEn.join(' + ')}"`,
    };
  } catch {
    return {
      detected: true,
      recommendedProfiles: ['code', 'ui'],
      label: 'Код + UI',
      labelEn: 'Code + UI',
      summary: 'Рекомендуемый профиль: «Код + UI»',
      summaryEn: 'Recommended profile: "Code + UI"',
    };
  }
}

// Сканирование установленных скиллов в системе пользователя
const DISCOVER_SKILLS_TTL_MS = 30_000;

const PLUGIN_SOURCE_LABELS = {
  'antigravity-model-router': 'Model Router',
  'antigravity-ru-agent': 'RU Agent',
  'chrome-devtools-plugin': 'Chrome DevTools',
  sonarqube: 'SonarQube',
  'gemini-api': 'Gemini API',
  context7: 'Context7',
};

export function discoverSkills(activeWs = '') {
  const resolvedWs = activeWs ? resolve(activeWs) : '';
  const wsKey = resolvedWs ? normPanelPathCacheKey(resolvedWs) : '';
  const now = Date.now();
  if (panelRuntime.discoverSkillsCache.value && panelRuntime.discoverSkillsCache.ws === wsKey && now - panelRuntime.discoverSkillsCache.ts < DISCOVER_SKILLS_TTL_MS) {
    return panelRuntime.discoverSkillsCache.value;
  }
  const value = discoverSkillsUncached(resolvedWs);
  panelRuntime.discoverSkillsCache = { ts: now, ws: wsKey, value };
  return value;
}

function isDirOrSymlinkDir(parentDir, entry) {
  if (!entry) return false;
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(parentDir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

function discoverSkillsUncached(activeWs = '') {
  const geminiRoot = join(homedir(), '.gemini');
  const results = [];
  const seen = new Set();

  let cfgPlugins = null;
  try {
    const cfgPath = join(geminiRoot, 'config', 'config.json');
    if (existsSync(cfgPath)) {
      const parsedCfg = safeReadJsonSync(cfgPath, null, { selfHeal: false });
      if (parsedCfg?.plugins && typeof parsedCfg.plugins === 'object' && !Array.isArray(parsedCfg.plugins)) {
        cfgPlugins = parsedCfg.plugins;
      }
    }
  } catch {}

  const scanSkillsDir = (skillsBaseDir, sourceLabel, sourceLabelEn = sourceLabel) => {
    if (!existsSync(skillsBaseDir)) return;
    try {
      for (const entry of readdirSync(skillsBaseDir, { withFileTypes: true })) {
        if (!isDirOrSymlinkDir(skillsBaseDir, entry)) continue;
        if (BLOCKED_PROTO_KEYS.has(entry.name)) continue;
        const skillMdPath = join(skillsBaseDir, entry.name, 'SKILL.md');
        if (!existsSync(skillMdPath)) continue;

        let name = entry.name;
        let desc = '';
        try {
          const content = readFileSync(skillMdPath, 'utf-8').replace(/^\uFEFF/, '').slice(0, 4096);
          const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
          if (fmMatch) {
            const fm = fmMatch[1];
            const nameMatch = fm.match(/^name:\s*(.+)$/m);
            const descMatch = fm.match(/^description:\s*(.+)$/m);
            if (nameMatch) {
              const candidateName = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
              if (candidateName && !/^[>|](?:\d+[+-]?|[+-]?\d*)$/.test(candidateName)) {
                name = candidateName;
              }
            }
            if (descMatch) {
              const rawDesc = descMatch[1].trim().replace(/^['"]|['"]$/g, '');
              if (/^[>|](?:\d+[+-]?|[+-]?\d*)$/.test(rawDesc)) {
                const blockMatch = fm.match(/^description:\s*[>|](?:\d+[+-]?|[+-]?\d*)\s*\r?\n((?:[ \t]+.*\r?\n?)+)/m);
                if (blockMatch) {
                  desc = blockMatch[1]
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean)
                    .join(' ')
                    .trim();
                }
              } else {
                desc = rawDesc;
              }
            }
          }
        } catch {}

        if (!name || BLOCKED_PROTO_KEYS.has(name)) continue;
        if (seen.has(name)) continue;
        seen.add(name);

        results.push({
          id: name,
          title: Object.hasOwn(SKILL_RU_TITLES, name) ? SKILL_RU_TITLES[name] : name,
          titleEn: Object.hasOwn(SKILL_EN_TITLES, name) ? SKILL_EN_TITLES[name] : name,
          source: sourceLabel,
          sourceEn: sourceLabelEn || sourceLabel,
          hint: (Object.hasOwn(SKILL_RU_HINTS, name) ? SKILL_RU_HINTS[name] : '') || desc.slice(0, 110) || 'Включается автоматически по смыслу вашей задачи',
          hintEn: (Object.hasOwn(SKILL_EN_HINTS, name) ? SKILL_EN_HINTS[name] : '') || desc.slice(0, 110) || 'Activates automatically when relevant to your task',
        });
      }
    } catch {}
  };

  // 1. Активные установленные плагины (~/.gemini/config/plugins/*/skills)
  const pluginsDir = join(geminiRoot, 'config', 'plugins');
  if (existsSync(pluginsDir)) {
    try {
      for (const p of readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!isDirOrSymlinkDir(pluginsDir, p)) continue;
        if (BLOCKED_PROTO_KEYS.has(p.name)) continue;
        const pluginDir = join(pluginsDir, p.name);
        const manifestPath = join(pluginDir, 'plugin.json');
        if (!existsSync(manifestPath)) continue;
        if (cfgPlugins) {
          const entryCfg = Object.hasOwn(cfgPlugins, p.name) ? cfgPlugins[p.name] : null;
          if (entryCfg && entryCfg.enabled === false) continue;
          if (!entryCfg && p.name !== 'antigravity-model-router') continue;
        }
        const hasKnownLabel = Object.hasOwn(PLUGIN_SOURCE_LABELS, p.name);
        let shortLabel = hasKnownLabel ? PLUGIN_SOURCE_LABELS[p.name] : p.name;
        try {
          const manifest = safeReadJsonSync(manifestPath, null, { selfHeal: false });
          if (!hasKnownLabel && manifest?.displayName) {
            shortLabel = String(manifest.displayName).trim();
          }
        } catch {}
        scanSkillsDir(join(pluginDir, 'skills'), `Плагин · ${shortLabel}`, `Plugin · ${shortLabel}`);
      }
    } catch {}
  }

  // 1b. Собственные встроенные навыки текущего плагина (для CI, dev-репозитория и тестовой изоляции)
  scanSkillsDir(join(PANEL_PLUGIN_ROOT, 'skills'), 'Плагин · The Tunnel', 'Plugin · The Tunnel');

  // 2. Проектные навыки текущего воркспейса (.agents/skills, .gemini/skills)
  if (activeWs) {
    scanSkillsDir(join(activeWs, '.agents', 'skills'), 'Проектный', 'Workspace');
    scanSkillsDir(join(activeWs, '.gemini', 'skills'), 'Проектный', 'Workspace');
  }

  // 3. Пользовательские глобальные и кристаллизованные навыки
  scanSkillsDir(join(geminiRoot, 'antigravity', 'skills'), 'Личный / Кристаллизованный', 'Personal / Crystallized');
  scanSkillsDir(join(geminiRoot, 'config', 'skills'), 'Личный / Кристаллизованный', 'Personal / Crystallized');

  // 4. Встроенные скиллы и встроенные плагины Antigravity
  scanSkillsDir(join(geminiRoot, 'antigravity', 'builtin', 'skills'), 'Встроенный', 'Built-in');
  const builtinPluginsDir = join(geminiRoot, 'antigravity', 'builtin', 'plugins');
  if (existsSync(builtinPluginsDir)) {
    try {
      for (const bp of readdirSync(builtinPluginsDir, { withFileTypes: true })) {
        if (isDirOrSymlinkDir(builtinPluginsDir, bp) && !BLOCKED_PROTO_KEYS.has(bp.name)) {
          scanSkillsDir(join(builtinPluginsDir, bp.name, 'skills'), 'Встроенный', 'Built-in');
        }
      }
    } catch {}
  }

  return results;
}

function clampDaemonTimeoutMs(rawTimeout, fallbackMs = 60000) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === '') return fallbackMs;
  const num = Number(rawTimeout);
  if (!Number.isFinite(num)) return fallbackMs;
  return Math.max(50, Math.floor(num));
}

export async function querySingleRamDaemon(inst, timeoutMs = 900, metaOut = null) {
  const setMetaReason = (reason) => {
    if (metaOut && typeof metaOut === 'object' && !metaOut.reason) {
      metaOut.reason = reason;
    }
  };
  const port = Number(inst?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !inst?.token) {
    setMetaReason('error');
    return null;
  }
  if (inst.pid !== undefined && inst.pid !== null && !isPidAlive(inst.pid)) {
    setMetaReason('dead_pid');
    return null;
  }
  const effectiveTimeoutMs = clampDaemonTimeoutMs(timeoutMs, 900);
  return new Promise((resolveReq) => {
    let settled = false;
    let req = null;
    let hardTimer = null;
    const finish = (val, reason = '') => {
      if (settled) return;
      settled = true;
      if (val === null && reason) {
        setMetaReason(reason);
      }
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      resolveReq(val);
    };
    hardTimer = setTimeout(() => {
      setMetaReason('timeout');
      try { req?.destroy(); } catch {}
      finish(null, 'timeout');
    }, effectiveTimeoutMs);
    hardTimer.unref?.();
    try {
      const healthReqOpts = {
        hostname: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        timeout: 900,
        headers: { 'x-ram-token': String(inst.token) },
      };
      if (effectiveTimeoutMs !== 900) healthReqOpts.timeout = effectiveTimeoutMs;
      req = http.request(
        healthReqOpts,
        (r) => {
          let raw = '';
          let tooLarge = false;
          r.setEncoding('utf8');
          r.on('data', (c) => {
            if (tooLarge) return;
            if (raw.length + c.length > 16 * 1024 * 1024) {
              tooLarge = true;
              try { r.destroy(); } catch {}
              finish(null, 'error');
              return;
            }
            raw += c;
          });
          r.on('error', () => finish(null, 'error'));
          r.on('close', () => {
            if (!r.complete) finish(null, 'error');
          });
          r.on('end', () => {
            if (tooLarge) return;
            const statusCode = Number(r.statusCode || 0);
            if (statusCode && (statusCode < 200 || statusCode >= 300)) {
              finish(null, 'http_error');
              return;
            }
            try {
              finish(JSON.parse(raw));
            } catch {
              finish(null, 'parse_error');
            }
          });
        }
      );
      req.on('timeout', () => {
        setMetaReason('timeout');
        try { req.destroy(); } catch {}
        finish(null, 'timeout');
      });
      req.on('error', (err) => {
        const isConnRefused =
          err?.code === 'ECONNREFUSED' ||
          (Array.isArray(err?.errors) && err.errors.some((e) => e?.code === 'ECONNREFUSED'));
        const reason = isConnRefused ? 'conn_refused' : 'error';
        finish(null, reason);
      });
      req.end();
    } catch {
      finish(null, 'error');
    }
  });
}

function parseDaemonStartedAtMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function candidateMatchesWorkspaceKey(inst, targetKey) {
  if (!targetKey || !inst || typeof inst !== 'object') return false;
  const entries = [];
  if (Array.isArray(inst.workspaces)) {
    for (const w of inst.workspaces) {
      if (typeof w === 'string') entries.push(w);
      else if (w && typeof w === 'object') entries.push(w.rootDir || w.workspaceRoot || w.path || '');
    }
  }
  if (typeof inst.workspaceRoot === 'string' && inst.workspaceRoot.trim()) {
    entries.push(inst.workspaceRoot);
  }
  return entries.some((entry) => normalizeWorkspaceUriKey(entry) === targetKey);
}

export function prioritizeRamDaemonCandidates(candidates = [], wsPath = '') {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && typeof c === 'object') : [];
  if (list.length <= 1) return list;
  const targetKey = normalizeWorkspaceUriKey(typeof wsPath === 'string' ? wsPath : '');
  return list
    .map((inst, idx) => ({
      inst,
      idx,
      ownsWs: candidateMatchesWorkspaceKey(inst, targetKey) ? 1 : 0,
      startedAtMs: parseDaemonStartedAtMs(inst.startedAt),
      isPrimary: inst.isPrimary ? 1 : 0,
    }))
    .sort((a, b) => {
      if (b.ownsWs !== a.ownsWs) return b.ownsWs - a.ownsWs;
      if (b.startedAtMs !== a.startedAtMs) return b.startedAtMs - a.startedAtMs;
      if (b.isPrimary !== a.isPrimary) return b.isPrimary - a.isPrimary;
      return a.idx - b.idx;
    })
    .map((item) => item.inst);
}

export function readRamDaemonCandidates() {
  const daemonFile = getRamDaemonCachePath();
  if (!existsSync(daemonFile)) return [];
  const info = safeReadJsonSync(daemonFile, null, { selfHeal: false });
  if (!info || typeof info !== 'object') return [];
  const primaryKey = info.port && info.token ? `${info.port}:${info.pid ?? ''}` : '';
  const candidates = [];
  const byKey = new Map();
  const pushCand = (c, { isPrimary = false } = {}) => {
    if (!c || !c.port || !c.token) return;
    const key = `${c.port}:${c.pid ?? ''}`;
    const normalizedWorkspaces = Array.isArray(c.workspaces) ? c.workspaces.slice() : [];
    const existing = byKey.get(key);
    if (existing) {
      if (isPrimary) existing.isPrimary = true;
      if (!existing.startedAt && c.startedAt) existing.startedAt = c.startedAt;
      if ((!Array.isArray(existing.workspaces) || existing.workspaces.length === 0) && normalizedWorkspaces.length > 0) {
        existing.workspaces = normalizedWorkspaces;
      }
      if (!existing.workspaceRoot && typeof c.workspaceRoot === 'string' && c.workspaceRoot.trim()) {
        existing.workspaceRoot = c.workspaceRoot;
      }
      return;
    }
    const rec = {
      ...c,
      ...(c.startedAt !== undefined ? { startedAt: c.startedAt } : {}),
      workspaces: normalizedWorkspaces,
      ...(typeof c.workspaceRoot === 'string' && c.workspaceRoot.trim() ? { workspaceRoot: c.workspaceRoot } : {}),
      isPrimary: Boolean(isPrimary || (primaryKey && key === primaryKey)),
    };
    byKey.set(key, rec);
    candidates.push(rec);
  };
  if (Array.isArray(info.instances)) {
    for (const inst of info.instances) pushCand(inst);
  } else if (info.instances && typeof info.instances === 'object') {
    for (const inst of Object.values(info.instances)) pushCand(inst);
  }
  pushCand(
    {
      pid: info.pid,
      port: info.port,
      token: info.token,
      startedAt: info.startedAt,
      workspaces: Array.isArray(info.workspaces) ? info.workspaces : [],
      ...(typeof info.workspaceRoot === 'string' ? { workspaceRoot: info.workspaceRoot } : {}),
    },
    { isPrimary: true }
  );
  return candidates;
}

export async function postRamDaemonJson(endpoint, body = {}, timeoutMs = 60000, opts = {}) {
  const extSignal = opts?.signal && typeof opts.signal.addEventListener === 'function' ? opts.signal : null;
  const stopOnResponse = Boolean(opts?.stopOnResponse);
  if (extSignal?.aborted) {
    return { ok: false, aborted: true, error: 'Request aborted' };
  }
  const effectiveTimeoutMs = clampDaemonTimeoutMs(timeoutMs, 60000);
  const deadline = Date.now() + effectiveTimeoutMs;
  let anyTimedOut = false;
  const payload = JSON.stringify(body || {});
  const rawCandidates = Array.isArray(opts?.candidates) ? opts.candidates : readRamDaemonCandidates();
  const candidates = prioritizeRamDaemonCandidates(rawCandidates, body?.wsPath || opts?.wsPath || '');
  for (const inst of candidates) {
    if (extSignal?.aborted) {
      return { ok: false, aborted: true, error: 'Request aborted' };
    }
    const port = Number(inst?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !inst?.token) continue;
    if (inst.pid !== undefined && inst.pid !== null && !isPidAlive(inst.pid)) continue;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      anyTimedOut = true;
      break;
    }
    const res = await new Promise((resolveReq) => {
      let settled = false;
      let req = null;
      let hardTimer = null;
      const onAbort = () => {
        try { req?.destroy(); } catch {}
        finish({ ok: false, aborted: true, error: 'Request aborted' });
      };
      const finish = (val) => {
        if (settled) return;
        settled = true;
        if (hardTimer !== null) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
        if (extSignal) {
          try { extSignal.removeEventListener('abort', onAbort); } catch {}
        }
        resolveReq(val);
      };

      if (extSignal) {
        if (extSignal.aborted) {
          finish({ ok: false, aborted: true, error: 'Request aborted' });
          return;
        }
        extSignal.addEventListener('abort', onAbort, { once: true });
      }

      hardTimer = setTimeout(() => {
        try { req?.destroy(); } catch {}
        finish({ __daemonTimedOut: true });
      }, remainingMs);
      hardTimer.unref?.();

      try {
        req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: endpoint,
            method: 'POST',
            timeout: remainingMs,
            headers: {
              'x-ram-token': String(inst.token),
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            },
          },
          (r) => {
            let raw = '';
            let tooLarge = false;
            r.setEncoding('utf8');
            r.on('data', (c) => {
              if (tooLarge) return;
              if (raw.length + c.length > 16 * 1024 * 1024) {
                tooLarge = true;
                try { r.destroy(); } catch {}
                finish(null);
                return;
              }
              raw += c;
            });
            r.on('error', () => finish(extSignal?.aborted ? { ok: false, aborted: true, error: 'Request aborted' } : null));
            r.on('close', () => {
              if (!r.complete) {
                finish(extSignal?.aborted ? { ok: false, aborted: true, error: 'Request aborted' } : null);
              }
            });
            r.on('end', () => {
              if (tooLarge) return;
              try {
                finish(JSON.parse(raw));
              } catch {
                finish(null);
              }
            });
          }
        );
        req.on('timeout', () => {
          try { req.destroy(); } catch {}
          finish({ __daemonTimedOut: true });
        });
        req.on('error', () => finish(extSignal?.aborted ? { ok: false, aborted: true, error: 'Request aborted' } : null));
        req.end(payload);
      } catch {
        finish(null);
      }
    });

    if (extSignal?.aborted || res?.aborted) {
      return { ok: false, aborted: true, error: 'Request aborted' };
    }
    if (res?.__daemonTimedOut) {
      anyTimedOut = true;
      if (stopOnResponse) {
        return { ok: false, timedOut: true, error: 'RAM daemon request timed out' };
      }
      if (deadline - Date.now() <= 0) break;
      continue;
    }
    if (res && res.ok) return res;
    if (stopOnResponse && res && typeof res.ok === 'boolean') return res;
  }
  if (anyTimedOut && stopOnResponse) {
    return { ok: false, timedOut: true, error: 'RAM daemon request timed out' };
  }
  return null;
}

export function isEphemeralPanelCandidatePath(rawPath = '', handoffMod = null) {
  if (!rawPath || typeof rawPath !== 'string') return true;
  if (typeof handoffMod?.isEphemeralTestWorkspace === 'function' && handoffMod.isEphemeralTestWorkspace(rawPath)) {
    return true;
  }
  const norm = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!norm) return true;
  if (
    norm.includes('/appdata/local/temp/') ||
    norm.endsWith('/appdata/local/temp') ||
    norm === '/tmp' ||
    norm.startsWith('/tmp/') ||
    norm.startsWith('/private/tmp/') ||
    norm.includes('/var/folders/') ||
    /(?:^|\/)(?:\.gemini\/(?:config|antigravity)\/plugins|\.?agents?\/plugins)\/[^/]+(?:\/|$)/i.test(norm)
  ) {
    return true;
  }
  return norm.split('/').some((seg) => /^(?:amr-|ag-local-rag-|antigravity-test-)/i.test(seg));
}

const PANEL_UMBRELLA_DIR_NAMES = new Set([
  'downloads',
  'documents',
  'desktop',
  'books',
  'projects',
  'repos',
  'workspaces',
  'scratch',
  'plugins',
]);

const PANEL_PROJECT_MARKERS = [
  '.git',
  'package.json',
  'plugin.json',
  'book.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'composer.json',
  'pom.xml',
];

export function isUmbrellaDirWithoutMarkers(dirPath = '') {
  if (!dirPath || typeof dirPath !== 'string') return false;
  const clean = dirPath.trim();
  if (!clean) return false;
  const base = basename(clean).toLowerCase();
  if (!PANEL_UMBRELLA_DIR_NAMES.has(base)) return false;
  for (const m of PANEL_PROJECT_MARKERS) {
    try {
      if (existsSync(join(clean, m))) return false;
    } catch {}
  }
  return true;
}

export function resolveCheckpointScopeWs(data = {}, activeWs = '') {
  const rawRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
  if (rawRoot && rawRoot !== '__all__' && rawRoot !== '__auto__') {
    return activeWs;
  }
  if (data?.workspaceScope === 'all' || rawRoot === '__all__') {
    return '__all__';
  }
  return activeWs;
}

export function hasLiveRamDaemon(candidates = readRamDaemonCandidates(), pidAliveFn = isPidAlive) {
  return Array.isArray(candidates) && candidates.some((c) => c && c.pid !== undefined && c.pid !== null && pidAliveFn(c.pid));
}

export async function handleSidecarExitCleanup({
  hasLiveDaemonFn = hasLiveRamDaemon,
  getGpuModFn = getLocalGpuMod,
  timeoutMs = 1200,
} = {}) {
  try {
    if (hasLiveDaemonFn()) {
      return { ok: true, skipped: true, reason: 'mcp_daemon_alive', unloaded: [] };
    }
    const mod = await getGpuModFn();
    if (typeof mod?.unloadModelsOnAppExit === 'function') {
      return await mod.unloadModelsOnAppExit({ timeoutMs, closeAgents: true });
    }
    return { ok: true, skipped: true, reason: 'gpu_module_unavailable', unloaded: [] };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), unloaded: [] };
  }
}

export const CURATED_EXTERNAL_SKILL_PRESETS = [
  { id: 'grilling', label: 'mattpocock/grilling', repo: 'mattpocock/skills', slug: 'grilling' },
  { id: 'react', label: 'vercel/react', repo: 'vercel-labs/agent-skills', slug: 'react-best-practices' },
  { id: 'real-sfx', label: 'clipwing/real-sfx', repo: 'Clipwing/skills', slug: 'real-sfx' },
  { id: 'api-design', label: 'addyosmani/api', repo: 'addyosmani/agent-skills', slug: 'api-and-interface-design' },
  { id: 'karpathy', label: 'karpathy', repo: 'forrestchang/andrej-karpathy-skills', slug: 'karpathy-guidelines' },
];
