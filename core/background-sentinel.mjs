/**
 * @file background-sentinel.mjs
 * @description Unified Background Sentinel coordinator (CPU + RAM + Idle Local GPU) with P0 Preemption:
 *   - Engine A: Zero-Token Shadow Contract & Syntax Guard (100% CPU+RAM, 0% GPU)
 *   - Engine B: Idle Local GPU Diff Reviewer / Local BugBot (SHA-256 deduplicated)
 *   - Engine C: Idle Module Symbol Cards (incremental SHA-256 bilingual module index)
 *   - Engine D: Speculative Prompt-Draft Context Pre-Warmer (45s RAM LRU, Jaccard >= 0.65)
 *   - Engine E: Opt-In Idle Shadow Micro-Tests (disabled by default, abortable child process)
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path, { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { safeReadJsonSync, updateJsonAtomicSync } from './safe-json.mjs';
import {
  buildWorkspaceSimHashIndex,
  findNearDuplicateFunctions,
  queryCoChangePartners,
  verifyExportArityAndKeyContracts,
} from './cpu-graph-contracts.mjs';
import { expandQueryBilingualStems } from './cpu-reranker.mjs';
import { extractFileSymbolsWithRanges } from './repo-mapper.mjs';
import {
  consolidateMemoryEpisodesLocally,
  ensureEmbedModelWarm,
  evaluateGpuThermalAndLoadGuard,
  generateIdleModuleSymbolCard,
  generateLocalCommitSummary,
  getMsSinceLastForegroundGpu,
  isForegroundGpuLeaseActive,
  isGpuChatEnabled,
  isGpuEmbedEnabled,
  isGpuModelDisabled,
  loadGpuConfig,
  preemptBackgroundGpuWork,
  probeNvidiaGpu,
  resolveMoeAwareTimeoutMs,
  reviewGitDiffHunkLocally,
} from './local-gpu-engine.mjs';
import { redactSecretsInText } from './security-guard.mjs';
import { normalizeLang } from './i18n.mjs';
import { resolveTunnelCacheDir, resolveTunnelTempDir } from './cache-dir.mjs';
import { lspBridge } from './lsp-bridge.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';
import { listPitfalls } from './pitfall-ledger.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const DEFAULT_CACHE_DIR = join(PLUGIN_ROOT, '.cache');
const LOCAL_STATE_FILE = join(PLUGIN_ROOT, 'router-state.json');
const INSTALLED_STATE_FILE = join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'antigravity-model-router',
  'router-state.json'
);

export const DEFAULT_SENTINEL_CONFIG = {
  sentinelEnabled: true,
  sentinelShadowGuard: true,
  sentinelLocalBugBot: true,
  sentinelSymbolCards: true,
  sentinelSpeculativeWarm: true,
  sentinelSleepConsolidator: true,
  sentinelShadowTests: false,
};

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.cache',
  '.next',
  'dist',
  'build',
  'out',
  'coverage',
  '.system_generated',
  '.turbo',
  '__pycache__',
]);

const ELIGIBLE_CARD_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs']);
const JS_TS_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx']);
const SYNTAX_CHECKABLE_EXTS = new Set(['.json', '.js', '.mjs', '.cjs']);
const SPECULATIVE_TTL_MS = 45_000;
const SPECULATIVE_MAX_BYTES = 12 * 1024 * 1024;
const SENTINEL_EPHEMERAL_WS_TTL_MS = 15 * 60 * 1000;
const SENTINEL_STALE_WS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GPU_ERROR_BACKOFF_BASE_MS = 30_000;
const GPU_HARD_SKIP_BACKOFF_MS = 60_000;
const GPU_BACKOFF_MAX_MS = 15 * 60 * 1000;
const SYMBOL_CARD_FAIL_COOLDOWN_BASE_MS = 60_000;
const SYMBOL_CARD_FAIL_COOLDOWN_MAX_MS = 15 * 60 * 1000;
const SYMBOL_CARD_PER_FILE_ERROR_RE = /(?:Invalid Symbol Card JSON|Empty Symbol Card fields|Missing relPath or codeText)/i;
const EMBED_WATCHDOG_MIN_IDLE_MS = 30_000;
const EMBED_WATCHDOG_COOLDOWN_MS = 5 * 60 * 1000;
const EMBED_WATCHDOG_MAX_UTIL_PCT = 35;
const SLEEP_CONSOLIDATOR_MIN_IDLE_MS = 60_000;
const SLEEP_CONSOLIDATOR_COOLDOWN_MS = 45 * 60 * 1000;
const SLEEP_CONSOLIDATOR_MAX_UTIL_PCT = 20;
const SLEEP_CONSOLIDATOR_MIN_ITEMS = 3;
const SLEEP_CONSOLIDATOR_CONFIDENCE = 0.55;

/**
 * Scales Sentinel speculative RAM LRU capacity by configured `ramMaxBudgetMb`
 * (0 MB VRAM, strictly bounded by `SPECULATIVE_MAX_BYTES = 12 MB`).
 * @param {number} [ramMaxBudgetMb=4096]
 * @returns {number}
 */
export function resolveSpeculativeMaxEntries(ramMaxBudgetMb = 4096) {
  const mb = Number(ramMaxBudgetMb);
  if (!Number.isFinite(mb) || mb <= 2048) return 16;
  if (mb <= 4096) return 64;
  if (mb <= 8192) return 128;
  return 256;
}

function estimateSpeculativeEntryBytes(entry = {}) {
  if (!entry || typeof entry !== 'object') return 0;
  const hintBytes = Buffer.byteLength(String(entry.goldContextHint || ''), 'utf8');
  const queryBytes = Buffer.byteLength(String(entry.normQuery || ''), 'utf8');
  const filesBytes = Array.isArray(entry.semanticFiles) ? entry.semanticFiles.length * 96 : 0;
  return hintBytes + queryBytes + filesBytes + 256;
}

/**
 * Identifies ephemeral or scratch workspace paths (`brain/<uuid>/scratch`, OS `tmpdir` test directories).
 * @param {string} [wsPath='']
 * @returns {boolean}
 */
export function isEphemeralSentinelWorkspacePath(wsPath = '') {
  const raw = String(wsPath || '').trim();
  if (!raw) return true;
  const norm = raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (/(?:^|\/)brain\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/|$)/i.test(norm)) {
    return true;
  }
  if (/(?:^|\/)\.gemini\/antigravity\/brain\//i.test(norm)) {
    return true;
  }
  try {
    const tmpBases = new Set();
    const rawTmp = os.tmpdir();
    if (rawTmp) {
      tmpBases.add(resolve(rawTmp));
      try {
        const realTmp = typeof realpathSync.native === 'function' ? realpathSync.native(rawTmp) : realpathSync(rawTmp);
        if (realTmp) tmpBases.add(resolve(realTmp));
      } catch {}
    }
    try {
      const tunnelTmp = resolveTunnelTempDir();
      if (tunnelTmp) tmpBases.add(resolve(tunnelTmp));
    } catch {}
    for (const base of tmpBases) {
      const tmpNorm = base.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (tmpNorm && (norm === tmpNorm || norm.startsWith(`${tmpNorm}/`))) {
        return true;
      }
    }
  } catch {}
  return /(?:^|\/)(?:appdata\/local\/temp|tmp|var\/folders)(?:\/antigravity-model-router)?\/(?:amr-|ag-|tmp-|test-)/i.test(norm);
}

function isBrainScratchWorkspacePath(wsPath = '') {
  const norm = String(wsPath || '').trim().replace(/\\/g, '/').toLowerCase();
  return (
    /(?:^|\/)brain\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/|$)/i.test(norm) ||
    /(?:^|\/)\.gemini\/antigravity\/brain\//i.test(norm)
  );
}

function parseSentinelRecordTs(rec) {
  if (!rec || typeof rec !== 'object') return 0;
  const candidates = [rec.lastRunAt, rec.updatedAt, rec.shadowTests?.lastRunAt, rec.shadowTests?.updatedAt];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
    if (typeof val === 'string' && val.trim()) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

/**
 * Prunes non-existent and expired ephemeral workspaces (`brain/<uuid>/scratch`, `tmpdir`) from Sentinel state maps.
 * Keeps `activeWsKey` intact when it currently exists on disk so active runs/tests never lose their own record.
 * @param {Record<string, object>} [workspacesObj={}]
 * @param {{ activeWsKey?: string, now?: number, ephemeralTtlMs?: number, staleTtlMs?: number, existsFn?: (p: string) => boolean }} [opts={}]
 * @returns {Record<string, object>}
 */
export function pruneSentinelWorkspacesMap(
  workspacesObj = {},
  {
    activeWsKey = '',
    now = Date.now(),
    ephemeralTtlMs = SENTINEL_EPHEMERAL_WS_TTL_MS,
    staleTtlMs = SENTINEL_STALE_WS_TTL_MS,
    existsFn = existsSync,
  } = {}
) {
  if (!workspacesObj || typeof workspacesObj !== 'object' || Array.isArray(workspacesObj)) {
    return {};
  }
  const normActive = activeWsKey ? normWsKey(activeWsKey) : '';
  const checkExists = typeof existsFn === 'function' ? existsFn : existsSync;
  const out = {};

  for (const [rawKey, rec] of Object.entries(workspacesObj)) {
    if (!rawKey || !rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const isBrainScratch = isBrainScratchWorkspacePath(rawKey);
    if (isBrainScratch) continue;
    const isActive = Boolean(normActive && rawKey === normActive);
    let exists = false;
    try {
      exists = Boolean(checkExists(rawKey));
    } catch {
      exists = false;
    }

    if (!exists) {
      if (!isActive) continue;
    }

    if (!isActive) {
      const recTs = parseSentinelRecordTs(rec);
      const isEphemeral = isEphemeralSentinelWorkspacePath(rawKey);
      if (isEphemeral && recTs > 0 && now - recTs >= ephemeralTtlMs) {
        continue;
      }
      if (recTs > 0 && now - recTs >= staleTtlMs) {
        continue;
      }
    }

    out[rawKey] = rec;
  }

  return out;
}

function normWsKey(wsPath = '') {
  const abs = resolve(wsPath || process.cwd());
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function toPosixRel(wsAbsRoot, targetPath = '') {
  if (!targetPath || typeof targetPath !== 'string') return '';
  const raw = targetPath.trim();
  if (!raw) return '';
  const rel = path.isAbsolute(raw) ? path.relative(wsAbsRoot, raw) : raw;
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function computeWsHash(wsPath = '') {
  return createHash('sha1').update(normWsKey(wsPath)).digest('hex').slice(0, 16);
}

function sha256Hex(text = '') {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function sha1Hex(text = '') {
  return createHash('sha1').update(String(text || ''), 'utf8').digest('hex');
}

function isTestRelPath(relPath = '') {
  const norm = relPath.replace(/\\/g, '/');
  return (
    /(?:^|\/)(?:tests?|__tests__|scratch)\//i.test(norm) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(norm) ||
    /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i.test(norm)
  );
}

function isIgnoredRelPath(relPath = '') {
  if (!relPath || relPath.startsWith('..')) return true;
  const parts = relPath.replace(/\\/g, '/').split('/');
  return parts.some((p) => IGNORED_DIRS.has(p));
}

function readLiveRouterStateRaw() {
  if (typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()) {
    return safeReadJsonSync(resolve(process.env.TUNNEL_TEST_STATE_PATH.trim()), () => ({}), { selfHeal: false }) || {};
  }
  const isolateInstalled = process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1';
  const filesToCheck = isolateInstalled ? [LOCAL_STATE_FILE] : [INSTALLED_STATE_FILE, LOCAL_STATE_FILE];
  const seenPaths = new Set();
  const candidates = [];
  for (let idx = 0; idx < filesToCheck.length; idx++) {
    const p = filesToCheck[idx];
    const resolvedP = resolve(p);
    const key = process.platform === 'win32' ? resolvedP.toLowerCase() : resolvedP;
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    try {
      if (!existsSync(resolvedP)) continue;
      const st = statSync(resolvedP);
      const data = safeReadJsonSync(resolvedP, () => null, { selfHeal: false });
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      const calibrated = data.hardwareProfiled === true || data.onboardingCompleted === true;
      candidates.push({
        path: resolvedP,
        isInstalled: resolvedP === resolve(INSTALLED_STATE_FILE),
        calibrated,
        mtimeMs: st.mtimeMs || 0,
        data,
      });
    } catch {}
  }
  if (candidates.length === 0) return {};
  candidates.sort((a, b) => {
    if (a.calibrated !== b.calibrated) return a.calibrated ? -1 : 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    if (a.isInstalled !== b.isInstalled) return a.isInstalled ? -1 : 1;
    return 0;
  });
  return candidates[0].data || {};
}

export function loadSentinelConfig(stateOverride = null) {
  const disk = readLiveRouterStateRaw();
  const merged = {
    ...disk,
    ...(stateOverride && typeof stateOverride === 'object' ? stateOverride : {}),
  };
  const rawEnvProf = typeof process.env.TUNNEL_HOOK_PROFILE === 'string' ? process.env.TUNNEL_HOOK_PROFILE.trim().toLowerCase() : '';
  const rawStateProf = typeof merged.hookProfile === 'string' ? merged.hookProfile.trim().toLowerCase() : '';
  const effectiveProfile = (rawEnvProf === 'minimal' || rawEnvProf === 'standard' || rawEnvProf === 'strict')
    ? rawEnvProf
    : ((rawStateProf === 'minimal' || rawStateProf === 'standard' || rawStateProf === 'strict') ? rawStateProf : 'standard');
  const explicitBugBotOverride = Boolean(stateOverride && typeof stateOverride === 'object' && Object.hasOwn(stateOverride, 'sentinelLocalBugBot'));
  const explicitSleepOverride = Boolean(stateOverride && typeof stateOverride === 'object' && Object.hasOwn(stateOverride, 'sentinelSleepConsolidator'));
  return {
    sentinelEnabled: merged.sentinelEnabled !== false,
    sentinelShadowGuard: merged.sentinelShadowGuard !== false,
    sentinelLocalBugBot: (!explicitBugBotOverride && effectiveProfile === 'minimal') ? false : merged.sentinelLocalBugBot !== false,
    sentinelSymbolCards: merged.sentinelSymbolCards !== false,
    sentinelSpeculativeWarm: merged.sentinelSpeculativeWarm !== false,
    sentinelSleepConsolidator: (!explicitSleepOverride && effectiveProfile === 'minimal') ? false : merged.sentinelSleepConsolidator !== false,
    sentinelShadowTests: Boolean(merged.sentinelShadowTests === true),
  };
}

function scanWorkspaceFilesFallback(
  absRoot,
  maxFiles = 320,
  { includeJson = true, excludeTests = false } = {}
) {
  const filesMap = new Map();
  let truncated = false;
  if (!absRoot || !existsSync(absRoot)) return { filesMap, truncated };
  const cap = Math.max(1, Number(maxFiles) || 320);

  const walk = (dir) => {
    if (truncated) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (truncated) break;
      if (IGNORED_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (!ELIGIBLE_CARD_EXTS.has(ext) && !(includeJson && ext === '.json')) continue;
        const rel = toPosixRel(absRoot, full);
        if (excludeTests && (isTestRelPath(rel) || isIgnoredRelPath(rel))) continue;
        try {
          const st = statSync(full);
          if (st.size > 512 * 1024) continue;
          if (filesMap.size >= cap) {
            truncated = true;
            break;
          }
          const text = readFileSync(full, 'utf8');
          const syms = JS_TS_EXTS.has(ext) ? extractFileSymbolsWithRanges(ext, text) : [];
          const exportedSymbols = extractExportedSymbolNames(text);
          filesMap.set(rel, {
            relPath: rel,
            ext,
            text,
            mtimeMs: st.mtimeMs || 0,
            symbols: syms,
            exportedSymbols,
          });
        } catch {}
      }
    }
  };

  walk(absRoot);
  return { filesMap, truncated };
}

function extractExportedSymbolNames(code = '') {
  const names = new Set();
  const re = /export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z0-9_$]+)/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m[1]) names.add(m[1]);
  }
  const namedRe = /export\s*\{([^}]+)\}/g;
  while ((m = namedRe.exec(code)) !== null) {
    for (const part of m[1].split(',')) {
      const clean = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (clean && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) names.add(clean);
    }
  }
  return Array.from(names);
}

function getEntryText(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry;
  if (typeof entry.text === 'string') return entry.text;
  if (Buffer.isBuffer(entry.buf)) return entry.buf.toString('utf8');
  return '';
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'default',
  'delete',
  'void',
  'typeof',
  'await',
  'yield',
  'in',
  'of',
  'instanceof',
  'new',
  'else',
  'do',
]);

const NON_IMPORT_CLAUSE_KEYWORDS = new Set([
  'function',
  'class',
  'const',
  'let',
  'var',
  'return',
  'if',
  'for',
  'while',
  'switch',
  'try',
  'throw',
  'import',
  'export',
]);

/**
 * Lightweight single-pass JS/TS lexer that skips comments, regex literals,
 * and static template literal bodies while preserving `${...}` expressions
 * and string literals so fake imports inside strings never trigger false positives.
 */
function createJsImportLexer(rawCode = '') {
  const code = String(rawCode || '').replace(/^#![^\r\n]*/, '');
  const len = code.length;
  let i = 0;
  let canRegex = true;
  const tplStack = [];
  let pushed = null;

  const consumeTemplateBody = () => {
    while (i < len) {
      const ch = code[i];
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        canRegex = false;
        return { type: 'tpl', value: '`' };
      }
      if (ch === '$' && i + 1 < len && code[i + 1] === '{') {
        i += 2;
        tplStack.push(0);
        canRegex = true;
        return { type: 'punct', value: '${' };
      }
      i += 1;
    }
    canRegex = false;
    return null;
  };

  const readNext = () => {
    while (i < len) {
      const ch = code[i];
      const next = i + 1 < len ? code[i + 1] : '';

      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < len && code[i] !== '\n' && code[i] !== '\r') i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
        i = Math.min(len, i + 2);
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = ch;
        i += 1;
        const start = i;
        let end = i;
        while (i < len) {
          const sc = code[i];
          if (sc === '\\' && i + 1 < len) {
            i += 2;
            end = i;
            continue;
          }
          if (sc === q) {
            end = i;
            i += 1;
            break;
          }
          if (sc === '\n' || sc === '\r') {
            end = i;
            break;
          }
          i += 1;
          end = i;
        }
        canRegex = false;
        return { type: 'str', value: code.slice(start, end) };
      }
      if (ch === '`') {
        i += 1;
        const tplTok = consumeTemplateBody();
        if (tplTok) return tplTok;
        continue;
      }
      if (ch === '/' && canRegex) {
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = code[i];
          if (rc === '\n' || rc === '\r') break;
          if (rc === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            i += 1;
            while (i < len && /[a-zA-Z]/.test(code[i])) i += 1;
            break;
          }
          i += 1;
        }
        canRegex = false;
        return { type: 'regex', value: '/' };
      }
      if (tplStack.length > 0 && ch === '}') {
        const depth = tplStack[tplStack.length - 1];
        if (depth === 0) {
          tplStack.pop();
          i += 1;
          const resumed = consumeTemplateBody();
          if (resumed) return resumed;
          continue;
        }
        tplStack[tplStack.length - 1] = depth - 1;
        i += 1;
        canRegex = true;
        return { type: 'punct', value: '}' };
      }
      if (tplStack.length > 0 && ch === '{') {
        tplStack[tplStack.length - 1] += 1;
        i += 1;
        canRegex = true;
        return { type: 'punct', value: '{' };
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const start = i;
        i += 1;
        while (i < len && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
        const value = code.slice(start, i);
        canRegex = REGEX_PREFIX_KEYWORDS.has(value);
        return { type: 'id', value };
      }
      if (/[0-9]/.test(ch)) {
        i += 1;
        while (i < len && /[0-9a-fA-FxXoObBnNeE_.]/.test(code[i])) i += 1;
        canRegex = false;
        return { type: 'num', value: '0' };
      }
      if (ch === '=' && next === '>') {
        i += 2;
        canRegex = true;
        return { type: 'punct', value: '=>' };
      }
      if (ch === '?' && next === '.') {
        i += 2;
        canRegex = false;
        return { type: 'punct', value: '?.' };
      }
      i += 1;
      canRegex = '([{,;:=!&|?+~^*-/%<>}'.includes(ch);
      return { type: 'punct', value: ch };
    }
    return null;
  };

  return {
    next() {
      if (pushed) {
        const tok = pushed;
        pushed = null;
        return tok;
      }
      return readNext();
    },
    peek() {
      if (!pushed) pushed = readNext();
      return pushed;
    },
    pushBack(tok) {
      if (tok) pushed = tok;
    },
  };
}

function isRelativeImportSpec(spec = '') {
  return typeof spec === 'string' && (spec.startsWith('./') || spec.startsWith('../'));
}

function scanFromClauseSpec(lexer, initialBraceDepth = 0) {
  let braceDepth = initialBraceDepth;
  while (true) {
    const cur = lexer.next();
    if (!cur) return '';
    if (cur.type === 'punct' && cur.value === '{') {
      braceDepth += 1;
      continue;
    }
    if (cur.type === 'punct' && cur.value === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      else return '';
      continue;
    }
    if (braceDepth === 0) {
      if (cur.type === 'id' && cur.value === 'from' && lexer.peek()?.type === 'str') {
        return lexer.next().value;
      }
      if (cur.type === 'punct' && (cur.value === ';' || cur.value === '=' || cur.value === '(' || cur.value === ')' || cur.value === ':')) {
        lexer.pushBack(cur);
        return '';
      }
      if (cur.type === 'id' && NON_IMPORT_CLAUSE_KEYWORDS.has(cur.value)) {
        lexer.pushBack(cur);
        return '';
      }
    }
  }
}

export function extractRelativeImportSpecs(code = '') {
  const specs = [];
  const lexer = createJsImportLexer(code);
  let prevTok = null;

  while (true) {
    const tok = lexer.next();
    if (!tok) break;

    const isPropAccess = prevTok && prevTok.type === 'punct' && (prevTok.value === '.' || prevTok.value === '?.');
    if (tok.type === 'id' && !isPropAccess && (tok.value === 'import' || tok.value === 'export')) {
      const next = lexer.peek();
      if (!next) break;
      if (next.type === 'punct' && (next.value === ':' || next.value === '.' || next.value === ';')) {
        prevTok = tok;
        continue;
      }

      if (tok.value === 'import') {
        if (next.type === 'str') {
          const strTok = lexer.next();
          if (isRelativeImportSpec(strTok.value)) specs.push(strTok.value);
          prevTok = strTok;
          continue;
        }
        if (next.type === 'punct' && next.value === '(') {
          lexer.next();
          const arg = lexer.peek();
          if (arg && arg.type === 'str') {
            const strTok = lexer.next();
            const after = lexer.peek();
            if (after && after.type === 'punct' && (after.value === ')' || after.value === ',')) {
              if (isRelativeImportSpec(strTok.value)) specs.push(strTok.value);
            }
            prevTok = strTok;
            continue;
          }
          prevTok = next;
          continue;
        }
        if (next.type === 'id' || (next.type === 'punct' && (next.value === '*' || next.value === '{'))) {
          const firstClause = lexer.next();
          const initDepth = firstClause.type === 'punct' && firstClause.value === '{' ? 1 : 0;
          const spec = scanFromClauseSpec(lexer, initDepth);
          if (isRelativeImportSpec(spec)) specs.push(spec);
          prevTok = null;
          continue;
        }
      } else {
        // export re-exports only appear with *, {, or type */{
        let enterReExport = next.type === 'punct' && (next.value === '*' || next.value === '{');
        if (!enterReExport && next.type === 'id' && next.value === 'type') {
          lexer.next();
          const afterType = lexer.peek();
          if (afterType && afterType.type === 'punct' && (afterType.value === '*' || afterType.value === '{')) {
            enterReExport = true;
          } else {
            prevTok = next;
            continue;
          }
        }
        if (enterReExport) {
          const firstClause = lexer.next();
          const initDepth = firstClause.type === 'punct' && firstClause.value === '{' ? 1 : 0;
          const spec = scanFromClauseSpec(lexer, initDepth);
          if (isRelativeImportSpec(spec)) specs.push(spec);
          prevTok = null;
          continue;
        }
      }
    }

    prevTok = tok;
  }

  return specs;
}

function resolveRelativeImportExists(absRoot, fromRel, spec, filesMap) {
  const cleanSpec = spec.split('?')[0].split('#')[0];
  const baseRel = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), cleanSpec)).replace(/\/+$/, '');
  const candidates = [
    baseRel,
    `${baseRel}.mjs`,
    `${baseRel}.js`,
    `${baseRel}.ts`,
    `${baseRel}.tsx`,
    `${baseRel}.jsx`,
    `${baseRel}.cjs`,
    `${baseRel}.json`,
    `${baseRel}/index.mjs`,
    `${baseRel}/index.js`,
    `${baseRel}/index.ts`,
    `${baseRel}/index.tsx`,
  ];
  if (/\.[cm]?js$/i.test(baseRel)) {
    const stem = baseRel.replace(/\.[cm]?js$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const cand of candidates) {
    if (filesMap?.has(cand)) return true;
    try {
      if (existsSync(resolve(absRoot, cand))) return true;
    } catch {}
  }
  return false;
}

function filterLockfilesFromGitDiff(rawDiff = '') {
  if (!rawDiff) return { diffSlice: '', fullDiffClean: '', touchedFiles: [] };
  const chunks = rawDiff.split(/(?=^diff --git )/m);
  const kept = [];
  const touched = [];
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const headerMatch = chunk.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    const bFile = headerMatch ? headerMatch[2].trim() : '';
    if (
      bFile &&
      /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|poetry\.lock|composer\.lock)$|\.lock$/i.test(
        bFile
      )
    ) {
      continue;
    }
    if (bFile && !touched.includes(bFile)) touched.push(bFile);
    kept.push(chunk);
  }
  const fullDiffClean = kept.join('').slice(0, 2 * 1024 * 1024);
  return {
    diffSlice: fullDiffClean.slice(0, 12 * 1024),
    fullDiffClean,
    touchedFiles: touched,
  };
}

function tokenizeSpeculativeQuery(q = '') {
  const norm = String(q || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  const matches = norm.match(/[a-zа-яё0-9_./-]{2,}/gi) || [];
  return { norm, tokens: new Set(matches) };
}

function computeSetJaccard(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

const GIT_DIFF_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_DIFF_EXCLUDE_PATHSPECS = [
  '--',
  '.',
  ':(exclude)*lock*',
  ':(exclude)package-lock.json',
  ':(exclude)pnpm-lock.yaml',
  ':(exclude)yarn.lock',
];

function terminateSentinelChildTree(child) {
  if (!child) return;
  const pid = Number(child.pid);
  const isRealChild = typeof child.spawnfile === 'string' || Array.isArray(child.spawnargs);
  const hasValidPid = Number.isInteger(pid) && pid > 0;
  if (process.platform === 'win32') {
    if (hasValidPid) {
      try {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 2500 }, () => {});
      } catch {}
    }
    if (!isRealChild || hasValidPid) {
      try { child.kill('SIGKILL'); } catch {}
    }
    return;
  }
  if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {}
  }
  // Never call child.kill() on a failed-spawn ChildProcess without a valid PID (Node 22 POSIX kill(0) hazard)
  if (!isRealChild || hasValidPid) {
    try { child.kill('SIGKILL'); } catch {}
  }
}

function execFileWithAbort(bin, args, options = {}) {
  return new Promise((resolvePromise) => {
    let child = null;
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timeoutTimer = null;
    const MAX_CAPTURE_BYTES = 65536;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (options.signal && typeof options.signal.removeEventListener === 'function') {
        try { options.signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (child && options.onChildExit) {
        try { options.onChildExit(child); } catch {}
      }
      resolvePromise(payload);
    };

    const onAbort = () => {
      aborted = true;
      terminateSentinelChildTree(child);
    };

    if (options.signal?.aborted) {
      finish({
        ok: false,
        aborted: true,
        errorCode: 'ABORT_ERR',
        stdout: '',
        stderr: '',
        error: 'The operation was aborted',
      });
      return;
    }

    try {
      child = spawn(bin, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: options.windowsHide !== false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (options.onChildSpawn) options.onChildSpawn(child);

      if (options.signal && typeof options.signal.addEventListener === 'function') {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (Number.isFinite(Number(options.timeout)) && Number(options.timeout) > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          terminateSentinelChildTree(child);
        }, Number(options.timeout));
      }

      child.stdout?.on('data', (chunk) => {
        if (stdout.length < MAX_CAPTURE_BYTES) {
          stdout += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stdout.length);
        }
      });
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < MAX_CAPTURE_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stderr.length);
        }
      });

      child.once('error', (err) => {
        const isAborted = Boolean(aborted || options.signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
        finish({
          ok: false,
          aborted: isAborted,
          errorCode: err?.code || (isAborted ? 'ABORT_ERR' : ''),
          stdout,
          stderr,
          error: err?.message || 'Process failed',
        });
      });

      child.once('close', (code, signal) => {
        const isAborted = Boolean(aborted || options.signal?.aborted);
        if (code === 0 && !signal && !isAborted && !timedOut) {
          finish({
            ok: true,
            aborted: false,
            errorCode: '',
            stdout,
            stderr,
          });
          return;
        }
        finish({
          ok: false,
          aborted: isAborted,
          errorCode: isAborted ? 'ABORT_ERR' : (timedOut ? 'ETIMEDOUT' : (signal || String(code ?? ''))),
          stdout,
          stderr,
          error: isAborted
            ? 'The operation was aborted'
            : (timedOut ? `Process timed out after ${options.timeout}ms` : `Process exited with code ${code ?? signal ?? 1}`),
        });
      });
    } catch (err) {
      finish({
        ok: false,
        aborted: Boolean(options.signal?.aborted),
        errorCode: err?.code || '',
        stdout: '',
        stderr: '',
        error: err?.message || 'Spawn failed',
      });
    }
  });
}

function defaultHealthRecord() {
  return {
    status: 'clean',
    errorCount: 0,
    warnCount: 0,
    cloneCount: 0,
    clonePairs: [],
    issues: [],
    coChangeAlerts: [],
    lastRunAt: null,
  };
}

function defaultBugBotRecord() {
  return {
    reviewedDiffHash: '',
    findingsCount: 0,
    findings: [],
    lastRunAt: null,
  };
}

function defaultShadowTestsRecord(enabled = false) {
  return {
    enabled: Boolean(enabled),
    lastStatus: 'idle',
    lastSummaryRu: '',
    lastRunAt: null,
  };
}

function defaultSleepConsolidatorRecord(enabled = true) {
  return {
    enabled: Boolean(enabled),
    lastStatus: 'idle',
    savedCount: 0,
    rejectedCount: 0,
    processedHash: '',
    processedIds: [],
    lastCursorTs: 0,
    lastAttemptTs: 0,
    lastRunAt: null,
  };
}

/**
 * Fast, zero-GPU reader of cached Sentinel status across processes (used by UI sidecar server).
 */
export function readCachedSentinelSnapshot(wsPath = '', stateOverride = null, { cacheDir = '' } = {}) {
  const config = loadSentinelConfig(stateOverride);
  const requestedWsKey = wsPath ? normWsKey(wsPath) : '';
  const effCacheDir = cacheDir && cacheDir !== DEFAULT_CACHE_DIR
    ? resolve(String(cacheDir))
    : resolveTunnelCacheDir(PLUGIN_ROOT);

  const healthFile = join(effCacheDir, 'sentinel-health.json');
  const bugBotFile = join(effCacheDir, 'sentinel-bugbot.json');
  const sleepFile = join(effCacheDir, 'sentinel-sleep.json');
  const runtimeFile = join(effCacheDir, 'sentinel-runtime.json');

  const healthAll = safeReadJsonSync(healthFile, () => ({ workspaces: {} }), { selfHeal: false }) || { workspaces: {} };
  const bugBotAll = safeReadJsonSync(bugBotFile, () => ({ workspaces: {} }), { selfHeal: false }) || { workspaces: {} };
  const sleepAll = safeReadJsonSync(sleepFile, () => ({ workspaces: {} }), { selfHeal: false }) || { workspaces: {} };
  const runtime = safeReadJsonSync(runtimeFile, () => ({}), { selfHeal: false }) || {};

  // AUD-422: resolve one consistent workspace key when wsPath is empty so all sections and symbolCards align.
  const firstKeyOf = (mapObj) => (mapObj && typeof mapObj === 'object' ? Object.keys(mapObj)[0] || '' : '');
  const effectiveWsKey =
    requestedWsKey ||
    firstKeyOf(healthAll.workspaces) ||
    firstKeyOf(bugBotAll.workspaces) ||
    firstKeyOf(sleepAll.workspaces) ||
    firstKeyOf(runtime.workspaces);
  const wsHash = effectiveWsKey
    ? createHash('sha1').update(effectiveWsKey).digest('hex').slice(0, 16)
    : '';
  const cardsFile = wsHash ? join(effCacheDir, 'symbol-cards', `${wsHash}.json`) : '';
  const cardsDoc = cardsFile && existsSync(cardsFile)
    ? safeReadJsonSync(cardsFile, () => ({ files: {} }), { selfHeal: false }) || { files: {} }
    : { files: {} };

  const pickWsEntry = (mapObj, fallbackFn) => {
    const map = mapObj && typeof mapObj === 'object' ? mapObj : {};
    if (effectiveWsKey) {
      return Object.hasOwn(map, effectiveWsKey) ? { ...fallbackFn(), ...map[effectiveWsKey] } : fallbackFn();
    }
    return fallbackFn();
  };

  const shadowGuard = pickWsEntry(healthAll.workspaces, defaultHealthRecord);
  const bugBot = pickWsEntry(bugBotAll.workspaces, defaultBugBotRecord);
  const sleepRaw = pickWsEntry(sleepAll.workspaces, () => defaultSleepConsolidatorRecord(config.sentinelSleepConsolidator));
  const sleepConsolidator = {
    enabled: Boolean(config.sentinelSleepConsolidator),
    lastStatus: String(sleepRaw.lastStatus || 'idle'),
    savedCount: Number(sleepRaw.savedCount || 0),
    rejectedCount: Number(sleepRaw.rejectedCount || 0),
    processedHash: String(sleepRaw.processedHash || ''),
    lastRunAt: sleepRaw.lastRunAt || null,
  };
  const rtWs = pickWsEntry(runtime.workspaces, () => ({ shadowTests: defaultShadowTestsRecord(config.sentinelShadowTests) }));
  const shadowTests = {
    ...defaultShadowTestsRecord(config.sentinelShadowTests),
    ...(rtWs.shadowTests || {}),
    lastSummaryEn: String(rtWs.shadowTests?.lastSummaryEn || rtWs.shadowTests?.lastSummaryRu || ''),
    enabled: Boolean(config.sentinelShadowTests),
  };

  const indexedFiles = cardsDoc?.files && typeof cardsDoc.files === 'object' ? Object.keys(cardsDoc.files).length : 0;
  const totalEligibleFiles = Math.max(indexedFiles, Number(cardsDoc?.totalEligibleFiles || 0));
  const coveragePct = totalEligibleFiles > 0 ? Math.min(100, Math.round((indexedFiles / totalEligibleFiles) * 100)) : 0;

  let state = 'idle';
  const now = Date.now();
  if (!config.sentinelEnabled) {
    state = 'disabled';
  } else if (runtime.state === 'working' && now - Number(runtime.stateTs || 0) < 35_000) {
    state = 'working';
  } else if (runtime.state === 'preempted' && now - Number(runtime.stateTs || 0) < 8_000) {
    state = 'preempted';
  }

  return {
    ok: true,
    enabled: Boolean(config.sentinelEnabled),
    config,
    state,
    currentTaskRu: state === 'working' ? String(runtime.currentTaskRu || '') : '',
    currentTaskEn: state === 'working' ? String(runtime.currentTaskEn || runtime.currentTaskRu || '') : '',
    preemptedCount: Number(runtime.preemptedCount || 0),
    speculativeHits: Number(runtime.speculativeHits || 0),
    shadowGuard: {
      status: shadowGuard.status || 'clean',
      errorCount: Number(shadowGuard.errorCount || 0),
      warnCount: Number(shadowGuard.warnCount || 0),
      cloneCount: Number(shadowGuard.cloneCount || 0),
      clonePairs: Array.isArray(shadowGuard.clonePairs) ? shadowGuard.clonePairs : [],
      issues: Array.isArray(shadowGuard.issues) ? shadowGuard.issues : [],
      coChangeAlerts: Array.isArray(shadowGuard.coChangeAlerts) ? shadowGuard.coChangeAlerts : [],
      lastRunAt: shadowGuard.lastRunAt || null,
    },
    bugBot: {
      reviewedDiffHash: String(bugBot.reviewedDiffHash || ''),
      findingsCount: Number(bugBot.findingsCount || (Array.isArray(bugBot.findings) ? bugBot.findings.length : 0)),
      findings: Array.isArray(bugBot.findings) ? bugBot.findings : [],
      lastRunAt: bugBot.lastRunAt || null,
    },
    symbolCards: {
      indexedFiles,
      totalEligibleFiles,
      coveragePct,
      lastFile: String(cardsDoc?.lastFile || ''),
      lastRunAt: cardsDoc?.lastRunAt || null,
    },
    sleepConsolidator,
    shadowTests,
  };
}

export class BackgroundSentinel {
  constructor({ cacheDir = '', stateOverride = null, execFileSyncFn = null } = {}) {
    this._customCacheDir = cacheDir && cacheDir !== DEFAULT_CACHE_DIR ? String(cacheDir) : '';
    this.stateOverride = stateOverride;
    this._execFileSync = typeof execFileSyncFn === 'function' ? execFileSyncFn : execFileSync;
    this.lastActivityTs = Date.now();
    this.lastPreemptTs = 0;
    this.p0LeaseUntilTs = 0;
    this.preemptedCount = 0;
    this.speculativeHits = 0;
    this.currentState = 'idle';
    this.currentTaskRu = '';
    this.currentTaskEn = '';
    this.activeAbortController = null;
    this.activeAbortControllers = new Set();
    this.activeChildProc = null;
    this.activeChildProcs = new Set();
    this._activeTasks = new Map();
    this._passLockChain = Promise.resolve();
    this.ramEngineRef = null;
    this.workspaces = new Map(); // wsKey -> { absRoot, dirtyFiles: Set, shadowGuardDirty, bugBotDirty, symbolCardsDirty, shadowTestsDirty, shadowDebounceTimer, specDebounceTimer, specDebounceSeq }
    this.syntaxSha1Cache = new Map(); // sha1 -> { valid, error }
    this.speculativeLru = new Map(); // lruKey -> { wsKey, normQuery, tokens, goldContextHint, semanticFiles, createdAt, buildLatencyMs, bytes }
    this.speculativeLruBytes = 0;
    this.daemonTimer = null;
    this.tickInFlight = false;
    this._stopped = false;
    this.lastEmbedWatchdogTs = 0;
    this.embedWatchdogBackoffUntilTs = 0;
    this.embedWatchdogFailures = 0;

    this._hydrateCountersFromDisk();
  }

  get cacheDir() {
    return this._customCacheDir || resolveTunnelCacheDir(PLUGIN_ROOT);
  }

  set cacheDir(val) {
    this._customCacheDir = val && val !== DEFAULT_CACHE_DIR ? String(val) : '';
  }

  _ensureCacheDirs() {
    if (!existsSync(this.cacheDir)) {
      mkdirSync(this.cacheDir, { recursive: true });
    }
    const cardsDir = join(this.cacheDir, 'symbol-cards');
    if (!existsSync(cardsDir)) {
      mkdirSync(cardsDir, { recursive: true });
    }
  }

  _hydrateCountersFromDisk() {
    try {
      const runtimeFile = join(this.cacheDir, 'sentinel-runtime.json');
      if (existsSync(runtimeFile)) {
        const rt = safeReadJsonSync(runtimeFile, () => ({}), { selfHeal: false }) || {};
        this.preemptedCount = Number(rt.preemptedCount || 0);
        this.speculativeHits = Number(rt.speculativeHits || 0);
      }
    } catch {}
  }

  _persistRuntimePatch(patchFn, activeWsKey = '') {
    try {
      this._ensureCacheDirs();
      const runtimeFile = join(this.cacheDir, 'sentinel-runtime.json');
      updateJsonAtomicSync(
        runtimeFile,
        () => ({ state: 'idle', currentTaskRu: '', currentTaskEn: '', stateTs: 0, preemptedCount: 0, speculativeHits: 0, workspaces: {} }),
        (cur) => {
          const base = cur && typeof cur === 'object' ? cur : {};
          const next = patchFn({
            state: base.state || 'idle',
            currentTaskRu: base.currentTaskRu || '',
            currentTaskEn: base.currentTaskEn || '',
            stateTs: Number(base.stateTs || 0),
            preemptedCount: Math.max(this.preemptedCount, Number(base.preemptedCount || 0)),
            speculativeHits: Math.max(this.speculativeHits, Number(base.speculativeHits || 0)),
            workspaces: base.workspaces && typeof base.workspaces === 'object' ? { ...base.workspaces } : {},
          });
          if (next && typeof next === 'object' && next.workspaces && typeof next.workspaces === 'object') {
            next.workspaces = pruneSentinelWorkspacesMap(next.workspaces, { activeWsKey });
          }
          return next;
        }
      );
    } catch {}
  }

  _mergeStateOverride(extraOverride = null) {
    const base = this.stateOverride && typeof this.stateOverride === 'object' ? this.stateOverride : null;
    const extra = extraOverride && typeof extraOverride === 'object' ? extraOverride : null;
    if (!base && !extra) return null;
    return { ...(base || {}), ...(extra || {}) };
  }

  _getConfig(extraOverride = null) {
    return loadSentinelConfig(this._mergeStateOverride(extraOverride));
  }

  _getOrCreateWsState(wsPath) {
    const absRoot = resolve(wsPath || process.cwd());
    const wsKey = normWsKey(absRoot);
    let st = this.workspaces.get(wsKey);
    if (!st) {
      st = {
        absRoot,
        wsKey,
        dirtyFiles: new Set(),
        lastEditedFiles: [],
        shadowGuardDirty: false,
        bugBotDirty: true,
        symbolCardsDirty: true,
        shadowTestsDirty: false,
        trajectoryDiffHash: '',
        gpuBackoffUntilTs: 0,
        gpuConsecutiveFailures: 0,
        symbolCardsCooldownUntilTs: 0,
        symbolCardFailCooldowns: new Map(),
        shadowDebounceTimer: null,
        specDebounceTimer: null,
        specDebounceSeq: 0,
      };
      this.workspaces.set(wsKey, st);
    }
    return st;
  }

  _applyWsGpuBackoff(
    wsState,
    { baseMs = GPU_ERROR_BACKOFF_BASE_MS, minMs = 0, maxMs = GPU_BACKOFF_MAX_MS, nowTs = Date.now() } = {}
  ) {
    if (!wsState) return 0;
    wsState.gpuConsecutiveFailures = Math.min(10, Number(wsState.gpuConsecutiveFailures || 0) + 1);
    const expMs = baseMs * (2 ** Math.min(5, wsState.gpuConsecutiveFailures - 1));
    const backoffMs = Math.max(minMs, Math.min(maxMs, expMs));
    wsState.gpuBackoffUntilTs = Math.max(Number(wsState.gpuBackoffUntilTs || 0), nowTs + backoffMs);
    return backoffMs;
  }

  _resetWsGpuBackoff(wsState) {
    if (!wsState) return;
    wsState.gpuConsecutiveFailures = 0;
    wsState.gpuBackoffUntilTs = 0;
  }

  async _resolveWorkspaceFiles(absRoot, ramEngine = null, opts = {}) {
    const eng = ramEngine || this.ramEngineRef;
    if (eng) {
      try {
        let ws = typeof eng.getOrCreateWorkspace === 'function' ? eng.getOrCreateWorkspace(absRoot) : null;
        if ((!ws || !ws.files || ws.files.size === 0 || ws.partialLazyLoad === true) && typeof eng.warmWorkspaceAsync === 'function') {
          const warmRes = await eng.warmWorkspaceAsync(absRoot, { startWatcher: false });
          ws = warmRes?.files
            ? warmRes
            : (warmRes?.ok && typeof eng.getOrCreateWorkspace === 'function'
                ? eng.getOrCreateWorkspace(absRoot)
                : null);
        }
        if (ws && ws.files && ws.files.size > 0 && !ws.partialLazyLoad) {
          return { ws, filesMap: ws.files, truncated: Boolean(ws.truncated) };
        }
      } catch {}
    }
    const { filesMap, truncated } = scanWorkspaceFilesFallback(absRoot, opts?.maxFiles ?? 320, {
      includeJson: opts?.includeJson !== false,
      excludeTests: Boolean(opts?.excludeTests),
    });
    return { ws: null, filesMap, truncated };
  }

  _withPassLock(fn, { allowWhenStopped = false } = {}) {
    if (this._stopped && !allowWhenStopped) {
      return Promise.resolve({ ok: false, skipped: true, stopped: true });
    }
    const prev = this._passLockChain || Promise.resolve();
    let release;
    const next = new Promise((res) => { release = res; });
    this._passLockChain = prev.then(() => next, () => next);
    const runLocked = async () => {
      try {
        if (this._stopped && !allowWhenStopped) {
          return { ok: false, skipped: true, stopped: true };
        }
        return await fn();
      } finally {
        release();
      }
    };
    return prev.then(runLocked, runLocked);
  }

  _isP0Blocked(opts = {}) {
    return !opts?.force && (this.p0LeaseUntilTs > Date.now() || (!opts?.httpJsonFn && isForegroundGpuLeaseActive()));
  }

  async waitForIdlePass(timeoutMs = 600) {
    const chain = this._passLockChain;
    if (!chain || typeof chain.then !== 'function') return;
    let timer = null;
    try {
      await Promise.race([
        chain.catch(() => {}),
        new Promise((res) => {
          timer = setTimeout(res, Math.max(25, Number(timeoutMs) || 600));
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  _beginWorking(taskRu, abortController = null, taskEn = '') {
    const token = abortController || '__default__';
    if (abortController) {
      this.activeAbortControllers.add(abortController);
    }
    this._activeTasks.set(token, {
      taskRu,
      taskEn: taskEn || taskRu,
      ctrl: abortController,
    });
    this.currentState = 'working';
    this.currentTaskRu = taskRu;
    this.currentTaskEn = taskEn || taskRu;
    this.activeAbortController = abortController;
    this._persistRuntimePatch((cur) => ({
      ...cur,
      state: 'working',
      currentTaskRu: taskRu,
      currentTaskEn: this.currentTaskEn,
      stateTs: Date.now(),
      preemptedCount: this.preemptedCount,
      speculativeHits: this.speculativeHits,
    }));
  }

  _endWorking(ctrl) {
    const token = ctrl || '__default__';
    if (ctrl) {
      this.activeAbortControllers.delete(ctrl);
    }
    this._activeTasks.delete(token);
    if (this._activeTasks.size > 0) {
      const remaining = Array.from(this._activeTasks.values());
      const latest = remaining[remaining.length - 1];
      this.activeAbortController = latest?.ctrl || null;
      this.currentTaskRu = latest?.taskRu || this.currentTaskRu;
      this.currentTaskEn = latest?.taskEn || this.currentTaskEn;
      return;
    }
    if (this.activeAbortController === ctrl || !ctrl) {
      this.activeAbortController = null;
    }
    if (this.currentState === 'working') {
      this.currentState = 'idle';
      this.currentTaskRu = '';
      this.currentTaskEn = '';
      this._persistRuntimePatch((cur) => ({
        ...cur,
        state: 'idle',
        currentTaskRu: '',
        currentTaskEn: '',
        stateTs: Date.now(),
        preemptedCount: this.preemptedCount,
        speculativeHits: this.speculativeHits,
      }));
    }
  }

  /**
   * Reports whether a P0 foreground lease is currently protecting GPU/background ticks.
   * @param {number} [now=Date.now()]
   * @returns {boolean}
   */
  isP0LeaseActive(now = Date.now()) {
    return (this.p0LeaseUntilTs || 0) > now || isForegroundGpuLeaseActive(now);
  }

  _resolveBackgroundGpuTimeoutMs(baseTimeoutMs, mergedGpuOverride = null) {
    try {
      const gpuCfg = loadGpuConfig(mergedGpuOverride || {});
      return resolveMoeAwareTimeoutMs(baseTimeoutMs, gpuCfg, gpuCfg.gpuChatModel);
    } catch {
      return baseTimeoutMs;
    }
  }

  _abortActiveWork(reason = 'daemon_shutdown') {
    for (const ctrl of this.activeAbortControllers) {
      try {
        ctrl.abort(reason);
      } catch {}
    }
    this.activeAbortControllers.clear();
    this._activeTasks.clear();
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(reason);
      } catch {}
      this.activeAbortController = null;
    }
    for (const proc of this.activeChildProcs) {
      try {
        terminateSentinelChildTree(proc);
      } catch {}
    }
    this.activeChildProcs.clear();
    if (this.activeChildProc) {
      try {
        terminateSentinelChildTree(this.activeChildProc);
      } catch {}
      this.activeChildProc = null;
    }
  }

  /**
   * P0 Preemption: immediately aborts any in-flight background GPU call or shadow test runner (<5ms).
   * @param {string} [reason='foreground_p0']
   * @param {{ leaseMs?: number }} [opts={}]
   */
  preempt(reason = 'foreground_p0', opts = {}) {
    const nowTs = Date.now();
    this.lastActivityTs = nowTs;
    const requestedLeaseMs = typeof opts === 'number'
      ? opts
      : (opts && typeof opts === 'object' && opts.leaseMs !== undefined
          ? Number(opts.leaseMs)
          : (reason === 'pre_invocation' ? 3000 : 0));
    const safeLeaseMs = Number.isFinite(requestedLeaseMs) && requestedLeaseMs > 0
      ? Math.min(15000, Math.round(requestedLeaseMs))
      : 0;
    if (safeLeaseMs > 0) {
      this.p0LeaseUntilTs = Math.max(this.p0LeaseUntilTs || 0, nowTs + safeLeaseMs);
    }
    const hasActiveCtrl =
      (this.activeAbortController && !this.activeAbortController.signal.aborted) ||
      Array.from(this.activeAbortControllers).some((c) => c && !c.signal.aborted);
    const hadLocalActive =
      this.currentState === 'working' ||
      this._activeTasks.size > 0 ||
      hasActiveCtrl ||
      this.activeChildProcs.size > 0 ||
      Boolean(this.activeChildProc);

    this._abortActiveWork(reason);

    const gpuRes = preemptBackgroundGpuWork(reason, safeLeaseMs > 0 ? { leaseMs: safeLeaseMs } : {});
    const preemptedGpuCount = Number(gpuRes?.preemptedCount || 0);
    const preempted = hadLocalActive || preemptedGpuCount > 0;

    if (preempted) {
      this.preemptedCount += 1;
      this.currentState = 'preempted';
      this.lastPreemptTs = Date.now();
      this.currentTaskRu = '';
      this.currentTaskEn = '';
      this._persistRuntimePatch((cur) => ({
        ...cur,
        state: 'preempted',
        currentTaskRu: '',
        currentTaskEn: '',
        stateTs: this.lastPreemptTs,
        preemptedCount: this.preemptedCount,
        speculativeHits: this.speculativeHits,
      }));
    }

    return {
      ok: true,
      preempted,
      preemptedGpuCount,
      preemptedCount: this.preemptedCount,
      leaseUntilTs: Math.max(this.p0LeaseUntilTs || 0, Number(gpuRes?.leaseUntilTs || 0)),
    };
  }

  /**
   * Marks a workspace file dirty and schedules debounced Engine A (Shadow Guard, 2200ms idle).
   */
  notifyFileChanged(wsPath, relPath, ramEngine = null) {
    if (!wsPath) return;
    this.lastActivityTs = Date.now();
    if (ramEngine) this.ramEngineRef = ramEngine;

    const wsState = this._getOrCreateWsState(wsPath);
    const normRel = toPosixRel(wsState.absRoot, relPath);
    if (normRel && !isIgnoredRelPath(normRel)) {
      wsState.dirtyFiles.add(normRel);
      wsState.lastEditedFiles = [normRel, ...wsState.lastEditedFiles.filter((f) => f !== normRel)].slice(0, 8);
    }
    wsState.shadowGuardDirty = true;
    wsState.bugBotDirty = true;
    wsState.symbolCardsDirty = true;
    wsState.shadowTestsDirty = true;
    wsState.gpuBackoffUntilTs = 0;
    wsState.gpuConsecutiveFailures = 0;
    wsState.symbolCardsCooldownUntilTs = 0;
    if (normRel && wsState.symbolCardFailCooldowns instanceof Map) {
      wsState.symbolCardFailCooldowns.delete(normRel);
    }

    if (wsState.shadowDebounceTimer) {
      clearTimeout(wsState.shadowDebounceTimer);
    }
    wsState.shadowDebounceTimer = setTimeout(() => {
      wsState.shadowDebounceTimer = null;
      const cfg = this._getConfig();
      if (cfg.sentinelEnabled && cfg.sentinelShadowGuard) {
        this._withPassLock(() => this.runShadowGuardPass(wsState.absRoot, ramEngine || this.ramEngineRef)).catch(() => {});
      }
    }, 2200);
    if (typeof wsState.shadowDebounceTimer.unref === 'function') {
      wsState.shadowDebounceTimer.unref();
    }
  }

  _checkSyntaxCached(relPath, ext, text) {
    const normExt = String(ext || '').toLowerCase();
    // AUD-414: short-circuit unsupported extensions without hashing or thrashing syntaxSha1Cache
    if (!SYNTAX_CHECKABLE_EXTS.has(normExt)) {
      return { valid: true, error: '' };
    }

    const hash = sha1Hex(`${normExt}::${text}`);
    const cached = this.syntaxSha1Cache.get(hash);
    if (cached) return cached;

    let result = { valid: true, error: '' };
    if (normExt === '.json') {
      const base = path.posix.basename(relPath).toLowerCase();
      if (!base.startsWith('tsconfig') && !base.endsWith('.jsonc')) {
        try {
          JSON.parse(text.replace(/^\uFEFF/, ''));
        } catch (err) {
          result = { valid: false, error: `Invalid JSON in ${relPath}: ${err.message}` };
        }
      }
    } else if (normExt === '.js' || normExt === '.mjs' || normExt === '.cjs') {
      const usesEsmOrAwait = normExt === '.mjs' || (normExt === '.js' && /\b(?:import|export|await)\b/.test(text));
      if (!usesEsmOrAwait) {
        try {
          new vm.Script(text, { filename: relPath });
        } catch (err) {
          result = { valid: false, error: `SyntaxError in ${relPath}: ${err.message}` };
        }
      } else {
        try {
          this._execFileSync(process.execPath, ['--input-type=module', '--check'], {
            input: text,
            encoding: 'utf8',
            timeout: 1500,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch (err) {
          // Transient timeout/signal/spawn failures must not poison the deterministic syntax cache
          const isTransient =
            err?.code === 'ETIMEDOUT' ||
            err?.killed === true ||
            Boolean(err?.signal) ||
            err?.status === null ||
            typeof err?.status !== 'number';
          if (isTransient) {
            return { valid: true, error: '', transient: true };
          }
          const stderr = String(err?.stderr || err?.message || '').trim();
          const firstErr =
            stderr
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => /(?:SyntaxError|Error)/i.test(l)) ||
            stderr.split(/\r?\n/)[0] ||
            'Syntax error';
          result = { valid: false, error: `${relPath}: ${firstErr.slice(0, 200)}` };
        }
      }
    }

    if (this.syntaxSha1Cache.size > 256) {
      const firstKey = this.syntaxSha1Cache.keys().next().value;
      if (firstKey) this.syntaxSha1Cache.delete(firstKey);
    }
    this.syntaxSha1Cache.set(hash, result);
    return result;
  }

  /**
   * Engine A: Pure CPU+RAM Shadow Contract & Syntax Guard (0% GPU, 0 cloud tokens).
   */
  async runShadowGuardPass(wsPath, ramEngine = null) {
    const absRoot = resolve(wsPath || process.cwd());
    const wsState = this._getOrCreateWsState(absRoot);
    const { ws, filesMap } = await this._resolveWorkspaceFiles(absRoot, ramEngine);

    const issues = [];
    const coChangeAlerts = [];
    const dirtySet = new Set(wsState.dirtyFiles);
    const checkAllSyntax = filesMap.size <= 36;
    let coldEsmSubprocChecks = 0;
    const MAX_COLD_ESM_SUBPROC_CHECKS = 48;

    // 1. Syntax + Broken Relative Imports
    for (const [relPath, entry] of filesMap.entries()) {
      const ext = String(entry?.ext || extname(relPath) || '').toLowerCase();
      const text = getEntryText(entry);
      if (!text) continue;

      // AUD-414: gate ESM syntax budget and cache lookups strictly to supported JS/JSON extensions
      if (SYNTAX_CHECKABLE_EXTS.has(ext)) {
        const needsEsmSubproc = ext === '.mjs' || (ext === '.js' && /\b(?:import|export|await)\b/.test(text));
        const isCachedSyntax = needsEsmSubproc && this.syntaxSha1Cache.has(sha1Hex(`${ext}::${text}`));
        const canRunBoundedColdEsm = needsEsmSubproc && coldEsmSubprocChecks < MAX_COLD_ESM_SUBPROC_CHECKS;
        if (ext === '.json' || checkAllSyntax || dirtySet.has(relPath) || !needsEsmSubproc || isCachedSyntax || canRunBoundedColdEsm) {
          if (!checkAllSyntax && !dirtySet.has(relPath) && needsEsmSubproc && !isCachedSyntax) {
            coldEsmSubprocChecks += 1;
          }
          const syn = this._checkSyntaxCached(relPath, ext, text);
          if (!syn.valid) {
            issues.push({
              severity: 'error',
              type: 'syntax_error',
              file: relPath,
              detail: syn.error,
            });
            continue;
          }
        }
      }

      if (JS_TS_EXTS.has(ext)) {
        const specs = extractRelativeImportSpecs(text);
        for (const spec of specs) {
          if (!resolveRelativeImportExists(absRoot, relPath, spec, filesMap)) {
            issues.push({
              severity: 'error',
              type: 'broken_import',
              file: relPath,
              detail: `Unresolved relative import "${spec}" in ${relPath}`,
            });
          }
        }
      }
    }

    // 2. Cross-File Function Arity & Destructured-Key Contracts
    const jsEntries = [];
    for (const [relPath, entry] of filesMap.entries()) {
      const ext = entry?.ext || extname(relPath).toLowerCase();
      if (JS_TS_EXTS.has(ext)) {
        jsEntries.push({ file: relPath, text: getEntryText(entry) });
      }
    }

    for (const item of jsEntries) {
      if (!item.text.includes('export ')) continue;
      const baseNoExt = path.posix.basename(item.file, extname(item.file));
      const revSet = ws?.reverseDeps?.get?.(item.file);
      const dependentEntries = jsEntries.filter((other) => {
        if (other.file === item.file) return false;
        if (revSet && revSet.has(other.file)) return true;
        return other.text.includes(baseNoExt) && other.text.includes('import ');
      });
      if (dependentEntries.length === 0) continue;

      const contractRes = verifyExportArityAndKeyContracts(item.file, item.text, dependentEntries);
      if (!contractRes.valid && Array.isArray(contractRes.issues)) {
        for (const cIss of contractRes.issues) {
          issues.push({
            severity: 'error',
            type: cIss.type || 'contract_mismatch',
            file: cIss.file || item.file,
            symbol: cIss.symbol || '',
            line: cIss.line || 1,
            detail: cIss.detail,
          });
        }
      }
    }

    // 3. Git Evolutionary Co-Change Partner Alerts (>= 0.75 confidence)
    if (dirtySet.size > 0 && existsSync(join(absRoot, '.git'))) {
      let gitStatusOk = false;
      const actualGitDirtySet = new Set();
      try {
        const stOut = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], {
          cwd: absRoot,
          encoding: 'utf8',
          timeout: 1200,
          windowsHide: true,
        });
        gitStatusOk = true;
        for (const rawLine of stOut.split(/\r?\n/)) {
          if (!rawLine || rawLine.length < 4) continue;
          let f = rawLine.slice(3).trim();
          const arrowIdx = f.indexOf(' -> ');
          if (arrowIdx >= 0) f = f.slice(arrowIdx + 4).trim();
          if (f.startsWith('"') && f.endsWith('"') && f.length >= 2) {
            f = f.slice(1, -1);
          }
          f = f.replace(/\\/g, '/').replace(/^\.\//, '');
          if (f) actualGitDirtySet.add(f);
        }
      } catch {}

      // Only emit co-change alerts for files that still have uncommitted changes in Git
      const coChangeTargets = gitStatusOk
        ? Array.from(dirtySet).filter((f) => actualGitDirtySet.has(f))
        : Array.from(dirtySet);
      const gitDirtySet = new Set([...coChangeTargets, ...actualGitDirtySet]);

      for (const dirtyFile of coChangeTargets) {
        const coRes = queryCoChangePartners(absRoot, dirtyFile, {
          minConfidence: 0.75,
          minSupport: 2,
          topK: 4,
        });
        for (const p of coRes?.partners || []) {
          if (p.confidence >= 0.75 && !gitDirtySet.has(p.file)) {
            const pct = Math.round(p.confidence * 100);
            coChangeAlerts.push({
              file: dirtyFile,
              partnerFile: p.file,
              confidence: p.confidence,
              coCommits: p.coCommits,
              detailRu: `${dirtyFile} обычно меняется вместе с ${p.file} (${pct}%)`,
              detailEn: `${dirtyFile} usually changes together with ${p.file} (${pct}%)`,
            });
          }
        }
      }
    }

    // 4. SimHash Clone Count & Pair Details
    let cloneCount = 0;
    const clonePairs = [];
    try {
      const simIndex = buildWorkspaceSimHashIndex(filesMap);
      if (simIndex.size > 1) {
        const seenPairs = new Set();
        const probeFiles =
          dirtySet.size > 0
            ? Array.from(dirtySet).filter((f) => !isTestRelPath(f) && simIndex.has(f) && filesMap.has(f))
            : Array.from(simIndex.keys()).slice(0, 24);
        for (const f of probeFiles) {
          const text = getEntryText(filesMap.get(f));
          const dupRes = findNearDuplicateFunctions(simIndex, f, text);
          for (const cl of dupRes.clones || []) {
            const a = `${f}#${cl.symbol}`;
            const b = `${cl.targetFile}#${cl.targetSymbol}`;
            const pairKey = a < b ? `${a}<->${b}` : `${b}<->${a}`;
            if (!seenPairs.has(pairKey)) {
              seenPairs.add(pairKey);
              if (clonePairs.length < 10) {
                const pct = Math.max(0, Math.min(100, Number(cl.similarityPct) || 0));
                clonePairs.push({
                  file: f,
                  symbol: cl.symbol || '',
                  line: Number(cl.line) || 1,
                  targetFile: cl.targetFile || '',
                  targetSymbol: cl.targetSymbol || '',
                  targetLine: Number(cl.targetLine) || 1,
                  similarityPct: pct,
                  detailRu: `Дубликат SimHash (${pct}%): ${f}#${cl.symbol} ↔ ${cl.targetFile}#${cl.targetSymbol}`,
                  detailEn: `SimHash duplicate (${pct}%): ${f}#${cl.symbol} ↔ ${cl.targetFile}#${cl.targetSymbol}`,
                });
              }
            }
          }
        }
        cloneCount = seenPairs.size;
      }
    } catch {}

    // 5. Cached LSP type/contract diagnostics (if LSP server active)
    try {
      const lspIssues = lspBridge.getCachedDiagnosticsForWorkspace(absRoot);
      for (const liss of lspIssues) {
        if (!issues.some((x) => x.file === liss.file && x.line === liss.line && x.detail === liss.detail)) {
          issues.push(liss);
        }
      }
    } catch {}

    const errorCount = issues.filter((i) => i.severity === 'error').length;
    const warnCount = issues.filter((i) => i.severity === 'warn').length + coChangeAlerts.length;
    const status = errorCount > 0 ? 'error' : warnCount > 0 ? 'warn' : 'clean';
    const record = {
      status,
      errorCount,
      warnCount,
      cloneCount,
      clonePairs,
      issues: issues.slice(0, 20),
      coChangeAlerts: coChangeAlerts.slice(0, 10),
      lastRunAt: new Date().toISOString(),
    };

    wsState.shadowGuardDirty = false;
    wsState.dirtyFiles.clear();

    this._ensureCacheDirs();
    const healthFile = join(this.cacheDir, 'sentinel-health.json');
    updateJsonAtomicSync(
      healthFile,
      () => ({ workspaces: {} }),
      (cur) => {
        const merged = cur?.workspaces && typeof cur.workspaces === 'object' ? { ...cur.workspaces } : {};
        merged[wsState.wsKey] = record;
        return {
          workspaces: pruneSentinelWorkspacesMap(merged, { activeWsKey: wsState.wsKey }),
        };
      }
    );

    return { ok: true, ...record };
  }

  /**
   * Returns '' when workspace has 0 deterministic errors (zero token bloat!).
   * Returns <= 3 compact lines when Shadow Guard detected deterministic errors.
   */
  formatSentinelAlertForPrompt(wsPath) {
    const cfg = this._getConfig();
    if (!cfg.sentinelEnabled || !cfg.sentinelShadowGuard || !wsPath) return '';

    const healthFile = join(this.cacheDir, 'sentinel-health.json');
    if (!existsSync(healthFile)) return '';
    const healthAll = safeReadJsonSync(healthFile, () => ({ workspaces: {} }), { selfHeal: false });
    const rec = healthAll?.workspaces?.[normWsKey(wsPath)];
    if (!rec || Number(rec.errorCount || 0) === 0 || !Array.isArray(rec.issues)) {
      return '';
    }

    const errIssues = rec.issues.filter((i) => i && i.severity === 'error');
    if (errIssues.length === 0) return '';

    const lines = [
      `🛡️ [Shadow Guard] ${errIssues.length} deterministic contract/syntax error(s) in workspace:`,
    ];
    for (const iss of errIssues.slice(0, 2)) {
      lines.push(`  - ${String(iss.detail || '').slice(0, 180)}`);
    }
    return lines.slice(0, 3).join('\n');
  }

  /**
   * Engine B: Idle Local GPU Diff Reviewer (Local BugBot) with SHA-256 diff deduplication.
   */
  async runIdleLocalBugBotPass(wsPath, ramEngine = null, opts = {}) {
    const cfg = this._getConfig(opts.cfgOverride);
    if ((!cfg.sentinelEnabled || !cfg.sentinelLocalBugBot) && !opts.force) {
      return { ok: false, skipped: true, findings: [] };
    }

    const absRoot = resolve(wsPath || process.cwd());
    const wsState = this._getOrCreateWsState(absRoot);
    if (this._stopped && !opts.force) {
      return { ok: false, skipped: true, stopped: true, findings: [] };
    }
    if (this._isP0Blocked(opts)) {
      return { ok: true, skipped: true, skippedP0Lease: true, findings: [] };
    }
    const mergedGpuOverride = this._mergeStateOverride(opts.cfgOverride);
    const gpuCfg = loadGpuConfig(mergedGpuOverride || {});
    if (isGpuModelDisabled(gpuCfg.gpuChatModel) || (!opts.httpJsonFn && !opts.force && !isGpuChatEnabled(gpuCfg))) {
      this._applyWsGpuBackoff(wsState, { baseMs: GPU_HARD_SKIP_BACKOFF_MS, minMs: GPU_HARD_SKIP_BACKOFF_MS });
      return { ok: false, skipped: true, skippedGpuDisabled: true, findings: [] };
    }
    let rawDiff = typeof opts.diffTextOverride === 'string' ? opts.diffTextOverride : '';
    let gitDiffAttempted = false;
    let gitDiffOk = false;
    let gitDiffAborted = false;
    let gitDiffError = '';

    if (!rawDiff && (existsSync(join(absRoot, '.git')) || typeof opts.execFileFn === 'function')) {
      const runExecFile = typeof opts.execFileFn === 'function' ? opts.execFileFn : execFileWithAbort;
      const diffAc = new AbortController();
      this.activeAbortControllers.add(diffAc);
      const gitOpts = {
        cwd: absRoot,
        timeout: 2500,
        maxBuffer: GIT_DIFF_MAX_BUFFER,
        windowsHide: true,
        signal: diffAc.signal,
        onChildSpawn: (child) => {
          if (child) this.activeChildProcs.add(child);
        },
        onChildExit: (child) => {
          if (child) this.activeChildProcs.delete(child);
        },
      };
      const diffArgVariants = [
        ['-c', 'core.quotepath=false', '--no-pager', 'diff', '-U2', '--no-color', 'HEAD', ...GIT_DIFF_EXCLUDE_PATHSPECS],
        ['-c', 'core.quotepath=false', '--no-pager', 'diff', '-U2', '--no-color', '--cached', ...GIT_DIFF_EXCLUDE_PATHSPECS],
        ['-c', 'core.quotepath=false', '--no-pager', 'diff', '-U2', '--no-color', ...GIT_DIFF_EXCLUDE_PATHSPECS],
      ];
      try {
        gitDiffAttempted = true;
        for (const args of diffArgVariants) {
          if (diffAc.signal.aborted || (this._stopped && !opts.force)) {
            gitDiffAborted = true;
            break;
          }
          const res = await runExecFile('git', args, gitOpts);
          if (res?.aborted || diffAc.signal.aborted) {
            gitDiffAborted = true;
            break;
          }
          if (res?.ok) {
            gitDiffOk = true;
            if (typeof res.stdout === 'string' && res.stdout.trim()) {
              rawDiff = res.stdout;
              break;
            }
          } else if (res?.error) {
            gitDiffError = res.error;
          }
        }
      } finally {
        this.activeAbortControllers.delete(diffAc);
      }
      if (gitDiffAborted) {
        return { ok: false, aborted: true, findings: [] };
      }
      if (gitDiffAttempted && !gitDiffOk) {
        this._applyWsGpuBackoff(wsState, { baseMs: GPU_ERROR_BACKOFF_BASE_MS });
        return {
          ok: false,
          gitDiffFailed: true,
          error: gitDiffError || 'git diff failed',
          findings: [],
        };
      }
    }

    const { diffSlice, touchedFiles } = filterLockfilesFromGitDiff(rawDiff);
    const bugBotFile = join(this.cacheDir, 'sentinel-bugbot.json');
    this._ensureCacheDirs();

    if (!diffSlice.trim()) {
      const cleanRec = {
        reviewedDiffHash: '',
        findingsCount: 0,
        findings: [],
        lastRunAt: new Date().toISOString(),
      };
      wsState.bugBotDirty = false;
      updateJsonAtomicSync(bugBotFile, () => ({ workspaces: {} }), (cur) => ({
        workspaces: { ...(cur?.workspaces || {}), [wsState.wsKey]: cleanRec },
      }));
      return { ok: true, ...cleanRec };
    }

    const diffHash = sha256Hex(diffSlice);
    const existingAll = safeReadJsonSync(bugBotFile, () => ({ workspaces: {} }), { selfHeal: false });
    const prevRec = existingAll?.workspaces?.[wsState.wsKey];
    if (!opts.force && prevRec && prevRec.reviewedDiffHash === diffHash) {
      wsState.bugBotDirty = false;
      return {
        ok: true,
        dedupSkipped: true,
        reviewedDiffHash: diffHash,
        findingsCount: Number(prevRec.findingsCount || 0),
        findings: Array.isArray(prevRec.findings) ? prevRec.findings : [],
        lastRunAt: prevRec.lastRunAt,
      };
    }

    // Gather 1-hop neighbor contracts from RAM index
    let neighborContracts = '';
    try {
      const { ws, filesMap } = await this._resolveWorkspaceFiles(absRoot, ramEngine);
      const contractLines = [];
      const neighborSet = new Set(touchedFiles);
      for (const tf of touchedFiles) {
        for (const fwd of ws?.forwardDeps?.get?.(tf) || []) neighborSet.add(fwd);
        for (const rev of ws?.reverseDeps?.get?.(tf) || []) neighborSet.add(rev);
      }
      for (const nf of Array.from(neighborSet).slice(0, 6)) {
        const entry = filesMap.get(nf);
        if (!entry) continue;
        const sigs = (entry.symbols || [])
          .slice(0, 8)
          .map((s) => s.signature || s.name)
          .filter(Boolean);
        if (sigs.length > 0) {
          contractLines.push(`${nf}: ${sigs.join('; ')}`);
        }
      }
      neighborContracts = contractLines.join('\n').slice(0, 1800);
    } catch {}

    // AUD-416: re-check P0 lease and stop flag immediately before GPU inference after async git/file steps
    if (this._stopped && !opts.force) {
      return { ok: false, skipped: true, stopped: true, findings: [] };
    }
    if (this._isP0Blocked(opts)) {
      return { ok: true, skipped: true, skippedP0Lease: true, findings: [] };
    }

    const bugTimeoutMs = this._resolveBackgroundGpuTimeoutMs(opts.timeoutMs || 12000, mergedGpuOverride);
    const ac = new AbortController();
    this._beginWorking('Локальный BugBot: проверка git diff', ac, 'Local BugBot: reviewing git diff');
    try {
      const res = await reviewGitDiffHunkLocally({
        relPath: touchedFiles[0] || '',
        diffText: diffSlice,
        neighborContracts,
        timeoutMs: bugTimeoutMs,
        httpJsonFn: opts.httpJsonFn || null,
        cfgOverride: mergedGpuOverride,
        signal: ac.signal,
      });

      if (ac.signal.aborted || res?.aborted) {
        return { ok: false, aborted: true, findings: [] };
      }
      if (!res?.ok) {
        // AUD-415: apply bounded exponential GPU backoff on ANY non-aborted BugBot failure
        const isHardSkip = Boolean(res?.throttled || res?.skippedVramCap || res?.skippedGpuDisabled);
        this._applyWsGpuBackoff(
          wsState,
          isHardSkip
            ? { baseMs: GPU_HARD_SKIP_BACKOFF_MS, minMs: GPU_HARD_SKIP_BACKOFF_MS }
            : { baseMs: GPU_ERROR_BACKOFF_BASE_MS }
        );
        return {
          ok: false,
          aborted: false,
          ...(res?.throttled ? { throttled: true } : {}),
          ...(res?.skippedVramCap ? { skippedVramCap: true } : {}),
          ...(res?.skippedGpuDisabled ? { skippedGpuDisabled: true } : {}),
          findings: [],
          error: res?.error || 'BugBot failed',
        };
      }

      const savedRec = {
        reviewedDiffHash: diffHash,
        findingsCount: res.findings.length,
        findings: res.findings,
        lastRunAt: new Date().toISOString(),
      };
      wsState.bugBotDirty = false;
      this._resetWsGpuBackoff(wsState);
      updateJsonAtomicSync(bugBotFile, () => ({ workspaces: {} }), (cur) => ({
        workspaces: pruneSentinelWorkspacesMap(
          { ...(cur?.workspaces || {}), [wsState.wsKey]: savedRec },
          { activeWsKey: wsState.wsKey }
        ),
      }));
      return { ok: true, ...savedRec };
    } finally {
      this._endWorking(ac);
    }
  }

  /**
   * Engine C: Incremental SHA-256 Bilingual Module Symbol Cards on idle GPU.
   */
  async runIdleSymbolCardsPass(wsPath, ramEngine = null, opts = {}) {
    const cfg = this._getConfig(opts.cfgOverride);
    if ((!cfg.sentinelEnabled || !cfg.sentinelSymbolCards) && !opts.force) {
      return { ok: false, skipped: true, indexedNow: 0 };
    }

    const absRoot = resolve(wsPath || process.cwd());
    const wsState = this._getOrCreateWsState(absRoot);
    if (this._stopped && !opts.force) {
      return { ok: false, skipped: true, stopped: true, indexedNow: 0 };
    }
    if (this._isP0Blocked(opts)) {
      return { ok: true, skipped: true, skippedP0Lease: true, indexedNow: 0 };
    }
    const mergedGpuOverride = this._mergeStateOverride(opts.cfgOverride);
    const gpuCfg = loadGpuConfig(mergedGpuOverride || {});
    if (isGpuModelDisabled(gpuCfg.gpuChatModel) || (!opts.httpJsonFn && !opts.force && !isGpuChatEnabled(gpuCfg))) {
      this._applyWsGpuBackoff(wsState, { baseMs: GPU_HARD_SKIP_BACKOFF_MS, minMs: GPU_HARD_SKIP_BACKOFF_MS });
      return { ok: false, skipped: true, skippedGpuDisabled: true, indexedNow: 0 };
    }
    const wsHash = computeWsHash(absRoot);
    this._ensureCacheDirs();
    const cardsFile = join(this.cacheDir, 'symbol-cards', `${wsHash}.json`);

    const { filesMap, truncated: filesTruncated } = await this._resolveWorkspaceFiles(absRoot, ramEngine, {
      includeJson: false,
      excludeTests: true,
      maxFiles: opts.fallbackMaxFiles,
    });
    const doc = safeReadJsonSync(cardsFile, () => ({ wsKey: wsState.wsKey, files: {} }), { selfHeal: true }) || {
      wsKey: wsState.wsKey,
      files: {},
    };
    const cachedFiles = doc.files && typeof doc.files === 'object' ? { ...doc.files } : {};

    const nowTs = Date.now();
    const failCooldowns = wsState.symbolCardFailCooldowns instanceof Map
      ? wsState.symbolCardFailCooldowns
      : (wsState.symbolCardFailCooldowns = new Map());
    const staleCandidates = [];
    const validRelSet = new Set();
    let totalEligibleFiles = 0;
    let deferredByCooldown = 0;
    let earliestCooldownUntilTs = 0;

    for (const [relPath, entry] of filesMap.entries()) {
      const ext = String(entry?.ext || extname(relPath) || '').toLowerCase();
      if (!ELIGIBLE_CARD_EXTS.has(ext) || isTestRelPath(relPath) || isIgnoredRelPath(relPath)) {
        continue;
      }
      const text = getEntryText(entry);
      if (!text.trim()) continue;
      totalEligibleFiles += 1;
      validRelSet.add(relPath);

      const sha256 = sha256Hex(text);
      const prev = cachedFiles[relPath];
      if (!prev || prev.sha256 !== sha256) {
        const failRec = failCooldowns.get(relPath);
        if (failRec && failRec.sha256 !== sha256) {
          failCooldowns.delete(relPath);
        } else if (!opts.force && failRec && nowTs < Number(failRec.cooldownUntilTs || 0)) {
          deferredByCooldown += 1;
          const untilTs = Number(failRec.cooldownUntilTs);
          if (!earliestCooldownUntilTs || untilTs < earliestCooldownUntilTs) {
            earliestCooldownUntilTs = untilTs;
          }
          continue;
        }
        staleCandidates.push({
          relPath,
          text,
          sha256,
          exportedSymbols: Array.isArray(entry?.exportedSymbols)
            ? entry.exportedSymbols
            : extractExportedSymbolNames(text),
        });
      } else if (failCooldowns.has(relPath)) {
        failCooldowns.delete(relPath);
      }
    }

    if (!filesTruncated) {
      for (const trackedRel of Array.from(failCooldowns.keys())) {
        if (!validRelSet.has(trackedRel)) {
          failCooldowns.delete(trackedRel);
        }
      }
    }

    const maxFiles = Math.max(1, Math.min(20, Number(opts.maxFiles) || 2));
    const batch = staleCandidates.slice(0, maxFiles);

    const hasPrunableCached = !filesTruncated && validRelSet.size > 0 && Object.keys(cachedFiles).some((k) => !validRelSet.has(k));

    if (batch.length === 0) {
      let finalIndexedFiles = Object.keys(cachedFiles).length;
      let effectiveTotalEligible = filesTruncated
        ? Math.max(totalEligibleFiles, Number(doc.totalEligibleFiles || 0), finalIndexedFiles)
        : totalEligibleFiles;
      if (deferredByCooldown > 0) {
        wsState.symbolCardsCooldownUntilTs = Math.max(Number(wsState.symbolCardsCooldownUntilTs || 0), earliestCooldownUntilTs);
        return {
          ok: true,
          skipped: true,
          reason: 'cooldown',
          deferredFiles: deferredByCooldown,
          cooldownUntilTs: earliestCooldownUntilTs,
          indexedNow: 0,
          indexedFiles: finalIndexedFiles,
          totalEligibleFiles: effectiveTotalEligible,
        };
      }
      wsState.symbolCardsDirty = false;
      wsState.symbolCardsCooldownUntilTs = 0;
      if (!existsSync(cardsFile) || hasPrunableCached || (!filesTruncated && Number(doc.totalEligibleFiles || 0) !== totalEligibleFiles)) {
        updateJsonAtomicSync(
          cardsFile,
          () => ({ wsKey: wsState.wsKey, files: {} }),
          (cur) => {
            const baseFiles = cur?.files && typeof cur.files === 'object' ? cur.files : {};
            const mergedFiles = {};
            for (const [k, v] of Object.entries(baseFiles)) {
              if (filesTruncated || validRelSet.size === 0 || validRelSet.has(k)) {
                mergedFiles[k] = v;
              }
            }
            finalIndexedFiles = Object.keys(mergedFiles).length;
            effectiveTotalEligible = filesTruncated
              ? Math.max(totalEligibleFiles, Number(cur?.totalEligibleFiles || doc.totalEligibleFiles || 0), finalIndexedFiles)
              : totalEligibleFiles;
            return {
              wsKey: wsState.wsKey,
              totalEligibleFiles: effectiveTotalEligible,
              lastFile: cur?.lastFile || doc.lastFile || '',
              lastRunAt: cur?.lastRunAt || doc.lastRunAt || new Date().toISOString(),
              files: mergedFiles,
            };
          }
        );
      }
      return {
        ok: true,
        indexedNow: 0,
        indexedFiles: finalIndexedFiles,
        totalEligibleFiles: effectiveTotalEligible,
      };
    }

    // AUD-416: re-check P0 lease and stop flag immediately before GPU Symbol Cards inference
    if (this._stopped && !opts.force) {
      return { ok: false, skipped: true, stopped: true, indexedNow: 0 };
    }
    if (this._isP0Blocked(opts)) {
      return { ok: true, skipped: true, skippedP0Lease: true, indexedNow: 0 };
    }

    const cardTimeoutMs = this._resolveBackgroundGpuTimeoutMs(opts.timeoutMs || 9000, mergedGpuOverride);
    const ac = new AbortController();
    this._beginWorking(
      `Индексация паспортов модулей (${batch[0].relPath})`,
      ac,
      `Indexing module symbol cards (${batch[0].relPath})`
    );
    let indexedNow = 0;
    let failedCount = 0;
    let hasGlobalGpuError = false;
    let lastFile = '';
    let lastError = '';
    let aborted = false;
    let throttled = false;
    let skippedVramCap = false;
    let skippedGpuDisabled = false;
    const newCards = {};

    try {
      for (const item of batch) {
        if (ac.signal.aborted || (this._stopped && !opts.force) || this._isP0Blocked(opts)) {
          aborted = true;
          break;
        }
        const cardRes = await generateIdleModuleSymbolCard({
          relPath: item.relPath,
          codeText: item.text,
          exportedSymbols: item.exportedSymbols,
          timeoutMs: cardTimeoutMs,
          httpJsonFn: opts.httpJsonFn || null,
          cfgOverride: mergedGpuOverride,
          signal: ac.signal,
        });
        if (ac.signal.aborted || cardRes?.aborted) {
          aborted = true;
          break;
        }
        if (cardRes?.throttled) throttled = true;
        if (cardRes?.skippedVramCap) skippedVramCap = true;
        if (cardRes?.skippedGpuDisabled) skippedGpuDisabled = true;
        if (cardRes?.ok && cardRes.card) {
          newCards[item.relPath] = {
            sha256: item.sha256,
            purposeRu: cardRes.card.purposeRu,
            purposeEn: cardRes.card.purposeEn,
            keyContracts: cardRes.card.keyContracts,
            updatedAt: new Date().toISOString(),
          };
          failCooldowns.delete(item.relPath);
          lastFile = item.relPath;
          indexedNow += 1;
        } else {
          failedCount += 1;
          const errStr = String(cardRes?.error || '').trim();
          if (!lastError && errStr) {
            lastError = errStr;
          }
          // AUD-415: only per-file card-content failures record per-file cooldown and continue the batch;
          // all other non-aborted errors (hard skips, Ollama deadline/startup/HTTP/transport errors)
          // are global GPU/service failures that break early without poisoning failCooldowns on healthy files.
          const isPerFileCardError =
            !cardRes?.throttled &&
            !cardRes?.skippedVramCap &&
            !cardRes?.skippedGpuDisabled &&
            SYMBOL_CARD_PER_FILE_ERROR_RE.test(errStr);
          if (!isPerFileCardError) {
            hasGlobalGpuError = true;
            break;
          }
          const prevFail = failCooldowns.get(item.relPath);
          const nextFailCount = (prevFail && prevFail.sha256 === item.sha256 ? Number(prevFail.failCount || 0) : 0) + 1;
          const fileCooldownMs = Math.min(
            SYMBOL_CARD_FAIL_COOLDOWN_MAX_MS,
            SYMBOL_CARD_FAIL_COOLDOWN_BASE_MS * (2 ** Math.min(4, nextFailCount - 1))
          );
          failCooldowns.set(item.relPath, {
            sha256: item.sha256,
            failCount: nextFailCount,
            cooldownUntilTs: Date.now() + fileCooldownMs,
          });
        }
      }

      const hasHardSkip = throttled || skippedVramCap || skippedGpuDisabled;
      const batchOk = !aborted && !hasHardSkip && (indexedNow > 0 || batch.length === 0);

      if (!aborted) {
        if (hasHardSkip) {
          this._applyWsGpuBackoff(wsState, { baseMs: GPU_HARD_SKIP_BACKOFF_MS, minMs: GPU_HARD_SKIP_BACKOFF_MS });
        } else if (hasGlobalGpuError || (failedCount > 0 && indexedNow === 0)) {
          this._applyWsGpuBackoff(wsState, { baseMs: GPU_ERROR_BACKOFF_BASE_MS });
        } else if (indexedNow > 0 && failedCount === 0) {
          this._resetWsGpuBackoff(wsState);
        }
      }

      if (!aborted && deferredByCooldown === 0 && staleCandidates.length <= batch.length && indexedNow === batch.length) {
        wsState.symbolCardsDirty = false;
        wsState.symbolCardsCooldownUntilTs = 0;
      }

      let finalIndexedFiles = Object.keys(cachedFiles).length;
      let effectiveTotalEligible = filesTruncated
        ? Math.max(totalEligibleFiles, Number(doc.totalEligibleFiles || 0), finalIndexedFiles)
        : totalEligibleFiles;
      if (indexedNow > 0 || hasPrunableCached || (batchOk && !existsSync(cardsFile))) {
        updateJsonAtomicSync(
          cardsFile,
          () => ({ wsKey: wsState.wsKey, files: {} }),
          (cur) => {
            const baseFiles = cur?.files && typeof cur.files === 'object' ? cur.files : {};
            const mergedFiles = {};
            for (const [k, v] of Object.entries(baseFiles)) {
              if (filesTruncated || validRelSet.size === 0 || validRelSet.has(k)) {
                mergedFiles[k] = v;
              }
            }
            for (const [k, v] of Object.entries(newCards)) {
              mergedFiles[k] = v;
            }
            finalIndexedFiles = Object.keys(mergedFiles).length;
            effectiveTotalEligible = filesTruncated
              ? Math.max(totalEligibleFiles, Number(cur?.totalEligibleFiles || doc.totalEligibleFiles || 0), finalIndexedFiles)
              : totalEligibleFiles;
            return {
              wsKey: wsState.wsKey,
              totalEligibleFiles: effectiveTotalEligible,
              lastFile: lastFile || cur?.lastFile || doc.lastFile || '',
              lastRunAt: new Date().toISOString(),
              files: mergedFiles,
            };
          }
        );
      }

      return {
        ok: batchOk,
        aborted,
        ...(throttled ? { throttled: true } : {}),
        ...(skippedVramCap ? { skippedVramCap: true } : {}),
        ...(skippedGpuDisabled ? { skippedGpuDisabled: true } : {}),
        ...(failedCount > 0 ? { failedCount } : {}),
        ...(!batchOk && lastError ? { error: lastError } : {}),
        indexedNow,
        indexedFiles: finalIndexedFiles,
        totalEligibleFiles: effectiveTotalEligible,
      };
    } finally {
      this._endWorking(ac);
    }
  }

  /**
   * Scores cached Symbol Cards against bilingual RU/EN query stems.
   */
  searchSymbolCardsLexical(wsPath, query, { topK = 5 } = {}) {
    if (!wsPath || !query || !String(query).trim()) return [];
    const cardsFile = join(this.cacheDir, 'symbol-cards', `${computeWsHash(wsPath)}.json`);
    if (!existsSync(cardsFile)) return [];

    const doc = safeReadJsonSync(cardsFile, () => ({ files: {} }), { selfHeal: false });
    const filesObj = doc?.files && typeof doc.files === 'object' ? doc.files : {};
    const entries = Object.entries(filesObj);
    if (entries.length === 0) return [];

    const qInfo = expandQueryBilingualStems(query);
    const enConcepts = (qInfo?.allConcepts || []).filter((t) => t && t.length >= 2);
    const ruRawTokens = (String(query).toLowerCase().match(/[а-яё]{3,}/gi) || []).map((w) =>
      w.length >= 6 ? w.slice(0, w.length - 2) : w
    );
    const searchStems = Array.from(new Set([...enConcepts, ...ruRawTokens]));
    if (searchStems.length === 0) return [];

    const scored = [];
    for (const [file, card] of entries) {
      if (!card || typeof card !== 'object') continue;
      const fileLow = file.toLowerCase();
      const ruLow = String(card.purposeRu || '').toLowerCase();
      const enLow = String(card.purposeEn || '').toLowerCase();
      const contractsLow = String(card.keyContracts || '').toLowerCase();

      let score = 0;
      for (const stem of searchStems) {
        if (fileLow.includes(stem)) score += 3.0;
        if (contractsLow.includes(stem)) score += 2.5;
        if (enLow.includes(stem)) score += 2.0;
        if (ruLow.includes(stem)) score += 2.2;
      }
      if (score > 0) {
        // SEAM-011: calibrate additive lexical score into [0, 0.78] so it never saturates to 1.0 cosine similarity
        const calibratedScore = Number(Math.min(0.78, 0.35 + score * 0.04).toFixed(4));
        scored.push({
          file,
          score: calibratedScore,
          rawScore: Number(score.toFixed(2)),
          source: 'symbol_card',
          purposeRu: String(card.purposeRu || ''),
          purposeEn: String(card.purposeEn || ''),
          keyContracts: String(card.keyContracts || ''),
        });
      }
    }

    scored.sort((a, b) => b.rawScore - a.rawScore || b.score - a.score || a.file.localeCompare(b.file));
    return scored.slice(0, Math.max(1, Number(topK) || 5));
  }

  /**
   * Immediately warms speculative Gold Context + Symbol Card lexical boost into RAM LRU.
   */
  warmSpeculativeContextNow(wsPath, draftQuery, ramEngine = null) {
    const cfg = this._getConfig();
    if (!cfg.sentinelEnabled || !cfg.sentinelSpeculativeWarm) {
      return { ok: false, skipped: true };
    }
    const cleanDraft = String(draftQuery || '').trim();
    if (!wsPath || cleanDraft.length < 4) {
      return { ok: false, skipped: true };
    }

    const t0 = performance.now();
    const absRoot = resolve(wsPath);
    const wsKey = normWsKey(absRoot);
    const { norm, tokens } = tokenizeSpeculativeQuery(cleanDraft);
    const eng = ramEngine || this.ramEngineRef;

    const cardHits = this.searchSymbolCardsLexical(absRoot, cleanDraft, { topK: 3 });
    const pseudoSemanticHits = cardHits.map((c, idx) => ({
      file: c.file,
      score: Number(Math.min(0.78, Math.max(0.35, Number(c.score) || (0.78 - idx * 0.08))).toFixed(4)),
      source: 'symbol_card',
      startLine: 1,
      endLine: 45,
    }));

    let formattedSlices = '';
    const semanticFiles = cardHits.map((c) => ({
      file: c.file,
      score: Number(Math.min(0.78, Math.max(0, Number(c.score) || 0)).toFixed(4)),
      source: 'symbol_card',
    }));

    if (eng && typeof eng.buildHybridGoldContext === 'function') {
      try {
        const hybridRes = eng.buildHybridGoldContext(absRoot, cleanDraft, pseudoSemanticHits, {
          maxResults: 4,
          contextLines: 3,
        });
        if (hybridRes?.ok && hybridRes.formatted) {
          formattedSlices = hybridRes.formatted.slice(0, 1500);
          for (const r of hybridRes.results || []) {
            if (r?.file && !semanticFiles.some((sf) => sf.file === r.file)) {
              semanticFiles.push({ file: r.file, score: Number(r.score || 0.5) });
            }
          }
        }
      } catch {}
    }

    const cardLines = cardHits.map(
      (c) => `  • ${c.file}: ${c.purposeRu || c.purposeEn}${c.keyContracts ? ` [${c.keyContracts}]` : ''}`
    );

    if (!formattedSlices && cardLines.length === 0) {
      return { ok: false, empty: true };
    }

    const parts = ['⚡ [Speculative RAM Gold Context]'];
    if (cardLines.length > 0) {
      parts.push('📇 [Module Symbol Cards]:\n' + cardLines.join('\n'));
    }
    if (formattedSlices) {
      parts.push(formattedSlices);
    }

    const goldContextHint = parts.join('\n');
    const buildLatencyMs = Number((performance.now() - t0).toFixed(2));
    const lruKey = `${wsKey}::${norm}`;

    // Evict stale or overflow entries (count cap scaled by RAM budget + strict 12 MB byte ceiling)
    const now = Date.now();
    const maxEntries = resolveSpeculativeMaxEntries(this._resolveRamBudgetMb());
    const deleteLruKey = (key) => {
      const existing = this.speculativeLru.get(key);
      if (existing) {
        this.speculativeLruBytes = Math.max(0, this.speculativeLruBytes - (Number(existing.bytes) || 0));
        this.speculativeLru.delete(key);
      }
    };
    for (const [k, v] of this.speculativeLru.entries()) {
      if (now - v.createdAt > SPECULATIVE_TTL_MS) {
        deleteLruKey(k);
      }
    }
    if (this.speculativeLru.has(lruKey)) {
      deleteLruKey(lruKey);
    }

    const entryRecord = {
      wsKey,
      normQuery: norm,
      tokens,
      goldContextHint,
      semanticFiles,
      createdAt: now,
      buildLatencyMs,
      bytes: 0,
    };
    entryRecord.bytes = estimateSpeculativeEntryBytes(entryRecord);
    if (entryRecord.bytes <= SPECULATIVE_MAX_BYTES) {
      while (
        this.speculativeLru.size > 0 &&
        (this.speculativeLru.size >= maxEntries || this.speculativeLruBytes + entryRecord.bytes > SPECULATIVE_MAX_BYTES)
      ) {
        const oldest = this.speculativeLru.keys().next().value;
        if (!oldest) break;
        deleteLruKey(oldest);
      }
      this.speculativeLru.set(lruKey, entryRecord);
      this.speculativeLruBytes += entryRecord.bytes;
    }

    return { ok: true, goldContextHint, semanticFiles, latencyMs: buildLatencyMs };
  }

  _resolveRamBudgetMb() {
    if (Number.isFinite(Number(this.stateOverride?.ramMaxBudgetMb)) && Number(this.stateOverride.ramMaxBudgetMb) > 0) {
      return Number(this.stateOverride.ramMaxBudgetMb);
    }
    if (Number.isFinite(Number(this.ramEngineRef?.budgetMb)) && Number(this.ramEngineRef.budgetMb) > 0) {
      return Number(this.ramEngineRef.budgetMb);
    }
    try {
      const disk = readLiveRouterStateRaw();
      if (Number.isFinite(Number(disk?.ramMaxBudgetMb)) && Number(disk.ramMaxBudgetMb) > 0) {
        return Number(disk.ramMaxBudgetMb);
      }
    } catch {}
    return 4096;
  }

  /**
   * Wave 4: Pure CPU+RAM idle trajectory prefetch (0 MB VRAM).
   * Inspects dirty workspace files and `git diff --name-only` to pre-warm neighbor skeletons in RAM.
   */
  async runIdleTrajectoryPrefetchPass(wsPath, ramEngine = null, opts = {}) {
    const cfg = this._getConfig(opts.cfgOverride);
    if ((!cfg.sentinelEnabled || !cfg.sentinelSpeculativeWarm) && !opts.force) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    if (!opts.force && this.isP0LeaseActive()) {
      return { ok: true, skipped: true, skippedP0Lease: true, reason: 'p0_lease' };
    }
    const eng = ramEngine || this.ramEngineRef;
    if (!eng || typeof eng.scheduleTrajectoryPrefetch !== 'function') {
      return { ok: false, skipped: true, reason: 'ram_engine_unavailable' };
    }

    const absRoot = resolve(wsPath || process.cwd());
    const wsState = this._getOrCreateWsState(absRoot);
    const anchorSet = new Set();
    for (const f of wsState.lastEditedFiles || []) {
      const rel = toPosixRel(absRoot, f);
      if (rel && !isIgnoredRelPath(rel)) anchorSet.add(rel);
    }
    for (const f of wsState.dirtyFiles || []) {
      const rel = toPosixRel(absRoot, f);
      if (rel && !isIgnoredRelPath(rel)) anchorSet.add(rel);
    }

    if (existsSync(join(absRoot, '.git'))) {
      for (const gitArgs of [
        ['-c', 'core.quotepath=false', 'diff', '--name-only'],
        ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only'],
      ]) {
        const diffRes = await execFileWithAbort('git', gitArgs, {
          cwd: absRoot,
          timeout: 1500,
          maxBuffer: 256 * 1024,
          windowsHide: true,
        });
        if (diffRes.ok && diffRes.stdout) {
          for (const line of diffRes.stdout.split(/\r?\n/)) {
            const rel = toPosixRel(absRoot, line.trim().replace(/^"|"$/g, ''));
            if (rel && !isIgnoredRelPath(rel)) anchorSet.add(rel);
          }
        }
      }
    }

    const anchors = Array.from(anchorSet).sort().slice(0, 8);
    if (anchors.length === 0) {
      return { ok: true, skipped: true, reason: 'no_anchors', anchors: [] };
    }
    const diffHash = sha1Hex(anchors.join('\n'));
    if (!opts.force && wsState.trajectoryDiffHash === diffHash) {
      return { ok: true, skipped: true, dedupSkipped: true, anchors };
    }

    const schedRes = eng.scheduleTrajectoryPrefetch(absRoot, anchors, {
      source: 'idle_git_diff',
      maxNeighbors: Number(opts.maxNeighbors) || 6,
      debounceMs: opts.debounceMs !== undefined ? Number(opts.debounceMs) : 50,
    });
    if (schedRes?.ok) {
      wsState.trajectoryDiffHash = diffHash;
    }
    return {
      ok: Boolean(schedRes?.ok),
      scheduled: Boolean(schedRes?.scheduled),
      anchors,
      source: 'idle_git_diff',
    };
  }

  /**
   * Wave 3 (Sleep-Time Compute): Idle-GPU memory consolidation from recent session episodes
   * and pitfall-ledger entries into grounded `project_instincts` (non-destructive cursor).
   */
  async runIdleSleepConsolidatorPass(wsPath, ramEngine = null, opts = {}) {
    const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    const cfg = this._getConfig(opts.cfgOverride);
    if ((!cfg.sentinelEnabled || !cfg.sentinelSleepConsolidator) && !opts.force) {
      return { ok: false, skipped: true, reason: 'disabled', savedCount: 0, rejectedCount: 0 };
    }

    const absRoot = resolve(wsPath || process.cwd());
    if (!opts.force && isEphemeralSentinelWorkspacePath(absRoot)) {
      return { ok: false, skipped: true, reason: 'ephemeral_workspace', savedCount: 0, rejectedCount: 0 };
    }

    const wsState = this._getOrCreateWsState(absRoot);
    if (!opts.force && (this.isP0LeaseActive(now) || (!opts.httpJsonFn && isForegroundGpuLeaseActive(now)))) {
      return { ok: true, skipped: true, skippedP0Lease: true, reason: 'p0_lease', savedCount: 0, rejectedCount: 0 };
    }

    const minIdleMs = Math.max(1000, Number(opts.minIdleMs) || SLEEP_CONSOLIDATOR_MIN_IDLE_MS);
    if (!opts.force) {
      const idleLocalMs = Math.max(0, now - this.lastActivityTs);
      const idleGpuMs = opts.idleGpuMsOverride !== undefined
        ? Math.max(0, Number(opts.idleGpuMsOverride) || 0)
        : getMsSinceLastForegroundGpu();
      const effectiveIdleMs = Math.min(idleLocalMs, idleGpuMs);
      if (effectiveIdleMs < minIdleMs) {
        return { ok: true, skipped: true, reason: 'not_idle', effectiveIdleMs, savedCount: 0, rejectedCount: 0 };
      }
    }

    const mergedGpuOverride = this._mergeStateOverride(opts.cfgOverride);
    const gpuCfg = loadGpuConfig(mergedGpuOverride || {});
    if (
      isGpuModelDisabled(gpuCfg.gpuChatModel) ||
      (!opts.force && (!opts.httpJsonFn || mergedGpuOverride?.gpuEnabled === false) && !isGpuChatEnabled(gpuCfg))
    ) {
      this._applyWsGpuBackoff(wsState, {
        baseMs: GPU_HARD_SKIP_BACKOFF_MS,
        minMs: GPU_HARD_SKIP_BACKOFF_MS,
        nowTs: now,
      });
      return { ok: false, skipped: true, skippedGpuDisabled: true, reason: 'gpu_disabled', savedCount: 0, rejectedCount: 0 };
    }

    if (!opts.force && (!opts.httpJsonFn || typeof opts.hwProbeFn === 'function')) {
      const probeHwFn = typeof opts.hwProbeFn === 'function' ? opts.hwProbeFn : probeNvidiaGpu;
      const hw = probeHwFn(false);
      const utilPct = Number(hw?.utilPct || 0);
      const guard = evaluateGpuThermalAndLoadGuard(hw, {
        isBackground: true,
        maxExternalUtilPct: SLEEP_CONSOLIDATOR_MAX_UTIL_PCT,
      });
      if (guard.throttled || (hw?.available && utilPct >= SLEEP_CONSOLIDATOR_MAX_UTIL_PCT)) {
        this._applyWsGpuBackoff(wsState, {
          baseMs: GPU_HARD_SKIP_BACKOFF_MS,
          minMs: GPU_HARD_SKIP_BACKOFF_MS,
          nowTs: now,
        });
        return {
          ok: false,
          skipped: true,
          throttled: true,
          reason: guard.reason || 'util_guard',
          utilPct,
          savedCount: 0,
          rejectedCount: 0,
        };
      }
    }

    this._ensureCacheDirs();
    const sleepFile = join(this.cacheDir, 'sentinel-sleep.json');
    const sleepAll = safeReadJsonSync(sleepFile, () => ({ workspaces: {} }), { selfHeal: false }) || { workspaces: {} };
    const prevRec = {
      ...defaultSleepConsolidatorRecord(cfg.sentinelSleepConsolidator),
      ...(sleepAll.workspaces?.[wsState.wsKey] || {}),
    };

    const cooldownMs = Math.max(0, Number(opts.cooldownMs ?? SLEEP_CONSOLIDATOR_COOLDOWN_MS));
    if (!opts.force && prevRec.lastAttemptTs > 0 && now - Number(prevRec.lastAttemptTs) < cooldownMs) {
      return { ok: true, skipped: true, reason: 'cooldown', savedCount: 0, rejectedCount: 0 };
    }

    const hub = opts.knowledgeHub || knowledgeHub;
    const processedIdSet = new Set(Array.isArray(prevRec.processedIds) ? prevRec.processedIds : []);
    const lastCursorTs = Number(prevRec.lastCursorTs || 0);

    // Non-destructive read of recent episodes and pitfall ledger entries
    let fullEpisodes = [];
    try {
      if (hub && typeof hub.searchSessionEpisodes === 'function') {
        const idxRes = hub.searchSessionEpisodes({ workspaceRoot: absRoot, query: '', limit: 25 });
        const ids = (Array.isArray(idxRes?.items) ? idxRes.items : []).map((it) => it?.id).filter(Boolean);
        if (ids.length > 0 && typeof hub.getSessionEpisodesByIds === 'function') {
          const detRes = hub.getSessionEpisodesByIds({ workspaceRoot: absRoot, ids });
          fullEpisodes = Array.isArray(detRes?.items) ? detRes.items : [];
        } else {
          fullEpisodes = Array.isArray(idxRes?.items) ? idxRes.items : [];
        }
      }
    } catch {}

    let pitfalls = [];
    try {
      const pfList = typeof opts.listPitfallsFn === 'function'
        ? opts.listPitfallsFn(15, absRoot)
        : listPitfalls(15, absRoot);
      pitfalls = Array.isArray(pfList) ? pfList : [];
    } catch {}

    const newEpisodes = fullEpisodes.filter((ep) => {
      if (!ep) return false;
      const epKey = `ep:${ep.id || ''}`;
      const epTs = Number(ep.updatedAt || ep.createdAt || 0);
      if (processedIdSet.has(epKey)) return false;
      if (lastCursorTs > 0 && epTs > 0 && epTs <= lastCursorTs) return false;
      return true;
    });
    const newPitfalls = pitfalls.filter((pf) => {
      if (!pf) return false;
      const pfKey = `pf:${pf.id || ''}`;
      const pfTs = pf.createdAt ? Date.parse(pf.createdAt) : 0;
      if (processedIdSet.has(pfKey)) return false;
      if (lastCursorTs > 0 && Number.isFinite(pfTs) && pfTs > 0 && pfTs <= lastCursorTs) return false;
      return true;
    });

    const targetEpisodes = newEpisodes.length > 0 ? newEpisodes : (opts.force ? fullEpisodes : []);
    const targetPitfalls = newPitfalls.length > 0 ? newPitfalls : (opts.force ? pitfalls : []);
    const itemCount = targetEpisodes.length + targetPitfalls.length;
    const minItems = Math.max(1, Number(opts.minItems) || SLEEP_CONSOLIDATOR_MIN_ITEMS);
    if (!opts.force && itemCount < minItems) {
      return { ok: true, skipped: true, reason: 'insufficient_items', itemCount, savedCount: 0, rejectedCount: 0 };
    }
    if (itemCount === 0) {
      return { ok: true, skipped: true, reason: 'empty', itemCount: 0, savedCount: 0, rejectedCount: 0 };
    }

    const batchDigestInput = [
      ...targetEpisodes.map((e) => `ep:${e.id || ''}:${e.updatedAt || e.createdAt || ''}:${String(e.title || '').slice(0, 60)}`).sort(),
      ...targetPitfalls.map((p) => `pf:${p.id || ''}:${p.createdAt || ''}:${String(p.rule || '').slice(0, 60)}`).sort(),
    ].join('\n');
    const batchHash = sha256Hex(batchDigestInput);
    if (!opts.force && prevRec.processedHash && prevRec.processedHash === batchHash) {
      return {
        ok: true,
        skipped: true,
        dedupSkipped: true,
        reason: 'hash_unchanged',
        processedHash: batchHash,
        savedCount: 0,
        rejectedCount: 0,
      };
    }

    // Build RAM grounding index (repoFiles, symbols, symbolsByFile) for mandatory anti-hallucination verification
    let groundingIndex = opts.groundingIndexOverride || null;
    if (!groundingIndex) {
      try {
        const { filesMap } = await this._resolveWorkspaceFiles(absRoot, ramEngine);
        if (filesMap instanceof Map && filesMap.size > 0) {
          const repoFiles = [];
          const symbolsSet = new Set();
          const symbolsByFile = {};
          for (const [rel, entry] of filesMap.entries()) {
            repoFiles.push(rel);
            const fSyms = [];
            if (Array.isArray(entry?.symbols)) {
              for (const sym of entry.symbols) {
                const sName = typeof sym === 'string' ? sym : String(sym?.name || '').trim();
                if (sName) {
                  symbolsSet.add(sName);
                  fSyms.push(sName);
                }
              }
            }
            if (fSyms.length > 0) symbolsByFile[rel] = fSyms;
          }
          groundingIndex = { repoFiles, symbols: Array.from(symbolsSet), symbolsByFile };
        }
      } catch {}
    }

    let existingInstincts = [];
    try {
      if (hub && typeof hub.listInstincts === 'function') {
        const listed = hub.listInstincts({ workspaceRoot: absRoot, includePromoted: true, minConfidence: 0.05, limit: 50, nowMs: now });
        existingInstincts = Array.isArray(listed?.items) ? listed.items : [];
      }
    } catch {}

    // Re-check P0 lease and stop flag immediately before GPU Sleep-Time inference after async scan
    if (this._stopped && !opts.force) {
      return { ok: false, skipped: true, stopped: true, savedCount: 0, rejectedCount: 0 };
    }
    if (this._isP0Blocked(opts)) {
      return { ok: true, skipped: true, skippedP0Lease: true, savedCount: 0, rejectedCount: 0 };
    }

    const sleepTimeoutMs = this._resolveBackgroundGpuTimeoutMs(opts.timeoutMs || 18000, mergedGpuOverride);
    const ac = new AbortController();
    this._beginWorking('Sleep-Time: консолидация памяти', ac, 'Sleep-Time: consolidating memory');
    try {
      const res = await consolidateMemoryEpisodesLocally({
        episodes: targetEpisodes,
        pitfalls: targetPitfalls,
        existingInstincts,
        groundingIndex,
        timeoutMs: sleepTimeoutMs,
        httpJsonFn: opts.httpJsonFn || null,
        cfgOverride: mergedGpuOverride,
        signal: ac.signal,
        hwProbeFn: opts.hwProbeFn || null,
      });

      if (ac.signal.aborted || res?.aborted) {
        return { ok: false, aborted: true, savedCount: 0, rejectedCount: 0, error: 'aborted' };
      }
      if (!res?.ok) {
        const isHardSkip = Boolean(res?.throttled || res?.skippedVramCap || res?.skippedGpuDisabled);
        this._applyWsGpuBackoff(
          wsState,
          isHardSkip
            ? { baseMs: GPU_HARD_SKIP_BACKOFF_MS, minMs: GPU_HARD_SKIP_BACKOFF_MS, nowTs: now }
            : { baseMs: GPU_ERROR_BACKOFF_BASE_MS, nowTs: now }
        );
        return {
          ok: false,
          aborted: false,
          ...(res?.throttled ? { throttled: true } : {}),
          ...(res?.skippedVramCap ? { skippedVramCap: true } : {}),
          ...(res?.skippedGpuDisabled ? { skippedGpuDisabled: true } : {}),
          savedCount: 0,
          rejectedCount: 0,
          error: res?.error || 'Sleep consolidator failed',
        };
      }

      this._resetWsGpuBackoff(wsState);

      const saved = [];
      for (const cand of (res.candidates || []).slice(0, 3)) {
        if (hub && typeof hub.recordInstinct === 'function') {
          const rec = hub.recordInstinct({
            workspaceRoot: absRoot,
            pattern: cand.pattern,
            category: cand.category,
            initialConfidence: SLEEP_CONSOLIDATOR_CONFIDENCE,
            confidenceDelta: 0.12,
            nowMs: now,
          });
          if (rec?.ok) saved.push(rec);
        }
      }

      let maxItemTs = lastCursorTs;
      for (const ep of targetEpisodes) {
        if (ep?.id) processedIdSet.add(`ep:${ep.id}`);
        const t = Number(ep?.updatedAt || ep?.createdAt || 0);
        if (t > maxItemTs) maxItemTs = t;
      }
      for (const pf of targetPitfalls) {
        if (pf?.id) processedIdSet.add(`pf:${pf.id}`);
        const t = pf?.createdAt ? Date.parse(pf.createdAt) : 0;
        if (Number.isFinite(t) && t > maxItemTs) maxItemTs = t;
      }

      const nextRec = {
        enabled: Boolean(cfg.sentinelSleepConsolidator),
        lastStatus: saved.length > 0 ? 'consolidated' : 'clean',
        savedCount: saved.length,
        rejectedCount: Array.isArray(res.rejected) ? res.rejected.length : 0,
        processedHash: batchHash,
        processedIds: Array.from(processedIdSet).slice(-120),
        lastCursorTs: maxItemTs,
        lastAttemptTs: now,
        lastRunAt: new Date(now).toISOString(),
      };
      updateJsonAtomicSync(sleepFile, () => ({ workspaces: {} }), (cur) => ({
        workspaces: pruneSentinelWorkspacesMap(
          { ...(cur?.workspaces || {}), [wsState.wsKey]: nextRec },
          { activeWsKey: wsState.wsKey, now }
        ),
      }));

      return {
        ok: true,
        ...nextRec,
        saved,
        rejected: Array.isArray(res.rejected) ? res.rejected : [],
        model: res.model || '',
      };
    } finally {
      this._endWorking(ac);
    }
  }

  /**
   * Engine D: Debounces 250ms while user types in composer, pre-warming Gold Context in RAM.
   */
  scheduleSpeculativeWarm(wsPath, draftQuery, ramEngine = null, { delayMs = 250 } = {}) {
    const cfg = this._getConfig();
    if (!cfg.sentinelEnabled || !cfg.sentinelSpeculativeWarm || !wsPath || !String(draftQuery || '').trim()) {
      return Promise.resolve({ ok: false, skipped: true });
    }
    if (ramEngine) this.ramEngineRef = ramEngine;

    const wsState = this._getOrCreateWsState(wsPath);
    if (wsState.specDebounceTimer) {
      clearTimeout(wsState.specDebounceTimer);
      wsState.specDebounceTimer = null;
    }
    if (typeof wsState.specDebounceResolve === 'function') {
      const prevResolve = wsState.specDebounceResolve;
      wsState.specDebounceResolve = null;
      try { prevResolve({ ok: false, superseded: true, elapsedMs: 0 }); } catch {}
    }
    const seq = ++wsState.specDebounceSeq;

    return new Promise((resolvePromise) => {
      wsState.specDebounceResolve = resolvePromise;
      const waitMs = Math.max(10, Number(delayMs) || 250);
      wsState.specDebounceTimer = setTimeout(() => {
        wsState.specDebounceTimer = null;
        if (wsState.specDebounceResolve === resolvePromise) {
          wsState.specDebounceResolve = null;
        }
        if (seq !== wsState.specDebounceSeq) {
          resolvePromise({ ok: false, superseded: true, elapsedMs: 0 });
          return;
        }
        const res = this.warmSpeculativeContextNow(wsState.absRoot, draftQuery, ramEngine || this.ramEngineRef);
        resolvePromise(res);
      }, waitMs);
    });
  }

  /**
   * Engine D consumer: matches exact normalized query or token Jaccard >= 0.65 within 45s TTL.
   */
  consumeSpeculativeContext(wsPath, query) {
    if (!wsPath || !query || !String(query).trim()) {
      return { hit: false, goldContextHint: '', semanticFiles: [], latencyMs: 0 };
    }
    const wsKey = normWsKey(wsPath);
    const { norm, tokens } = tokenizeSpeculativeQuery(query);
    const now = Date.now();

    let bestKey = null;
    let bestEntry = null;
    let bestScore = 0;

    for (const [k, entry] of this.speculativeLru.entries()) {
      if (now - entry.createdAt > SPECULATIVE_TTL_MS) {
        this.speculativeLruBytes = Math.max(0, this.speculativeLruBytes - (Number(entry.bytes) || 0));
        this.speculativeLru.delete(k);
        continue;
      }
      if (entry.wsKey !== wsKey) continue;
      if (entry.normQuery === norm) {
        bestKey = k;
        bestEntry = entry;
        bestScore = 1;
        break;
      }
      const jac = computeSetJaccard(tokens, entry.tokens);
      if (jac >= 0.65 && jac > bestScore) {
        bestScore = jac;
        bestKey = k;
        bestEntry = entry;
      }
    }

    if (!bestEntry || !bestKey) {
      return { hit: false, goldContextHint: '', semanticFiles: [], latencyMs: 0 };
    }

    // Refresh LRU order
    this.speculativeLru.delete(bestKey);
    this.speculativeLru.set(bestKey, bestEntry);

    this.speculativeHits += 1;
    this._persistRuntimePatch((cur) => ({
      ...cur,
      preemptedCount: this.preemptedCount,
      speculativeHits: this.speculativeHits,
    }));

    return {
      hit: true,
      goldContextHint: bestEntry.goldContextHint,
      semanticFiles: bestEntry.semanticFiles,
      latencyMs: bestEntry.buildLatencyMs,
    };
  }

  /**
   * Engine E: Opt-In Idle Shadow Micro-Tests (runs ONLY when sentinelShadowTests === true or opts.force === true).
   */
  async runIdleShadowMicroTests(wsPath, opts = {}) {
    const cfg = this._getConfig(opts.cfgOverride);
    if (!cfg.sentinelShadowTests && !opts.force) {
      return {
        ok: true,
        skipped: true,
        enabled: false,
        lastStatus: 'disabled',
        lastSummaryRu: 'Фоновые микро-тесты выключены (opt-in)',
        lastSummaryEn: 'Shadow micro-tests are disabled (opt-in)',
      };
    }

    const absRoot = resolve(wsPath || process.cwd());
    const wsState = this._getOrCreateWsState(absRoot);

    const resolveValidTestFile = (rawPath) => {
      if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
      const absCand = resolve(absRoot, rawPath.trim());
      const relCand = path.relative(absRoot, absCand);
      if (!relCand || relCand.startsWith('..') || path.isAbsolute(relCand)) return '';
      try {
        return existsSync(absCand) && statSync(absCand).isFile() ? absCand : '';
      } catch {
        return '';
      }
    };

    const targetTests = [];
    if (Array.isArray(opts.testFiles)) {
      for (const f of opts.testFiles) {
        const valid = resolveValidTestFile(f);
        if (valid && !targetTests.includes(valid)) {
          targetTests.push(valid);
        }
      }
    }

    if (targetTests.length === 0) {
      const candidateTargets = wsState.lastEditedFiles.length > 0 ? wsState.lastEditedFiles : [];
      const testsDir = join(absRoot, 'tests');
      for (const rel of candidateTargets) {
        if (isTestRelPath(rel)) {
          const directSelf = resolveValidTestFile(rel);
          if (directSelf && !targetTests.includes(directSelf)) {
            targetTests.push(directSelf);
          }
        }
        const stem = path.posix.basename(rel, extname(rel));
        for (const ext of ['.test.mjs', '.test.js', '.spec.mjs', '.spec.js']) {
          const direct = join(testsDir, `${stem}${ext}`);
          const validDirect = resolveValidTestFile(direct);
          if (validDirect && !targetTests.includes(validDirect)) {
            targetTests.push(validDirect);
          }
        }
      }
      if (targetTests.length === 0 && existsSync(testsDir)) {
        try {
          const allTestFiles = readdirSync(testsDir)
            .filter((n) => /\.(?:test|spec)\.(?:mjs|js)$/i.test(n))
            .map((n) => join(testsDir, n));
          if (allTestFiles.length > 0) {
            targetTests.push(allTestFiles[0]);
          }
        } catch {}
      }
    }

    if (targetTests.length === 0) {
      wsState.shadowTestsDirty = false;
      const idleRec = {
        enabled: Boolean(cfg.sentinelShadowTests),
        lastStatus: 'idle',
        lastSummaryRu: 'Подходящие микро-тесты не найдены',
        lastSummaryEn: 'No matching micro-tests found',
        lastRunAt: new Date().toISOString(),
      };
      this._saveShadowTestsState(wsState.wsKey, idleRec);
      return { ok: true, ...idleRec };
    }

    const ac = new AbortController();
    const shortName = path.basename(targetTests[0]);
    this._beginWorking(`Теневой прогон теста ${shortName}`, ac, `Shadow test run: ${shortName}`);

    let spawnedChild = null;
    try {
      const childEnv = { ...process.env };
      delete childEnv.NODE_TEST_CONTEXT;
      const runRes = await execFileWithAbort(
        process.execPath,
        ['--test', ...targetTests.slice(0, 2)],
        {
          cwd: absRoot,
          env: childEnv,
          signal: ac.signal,
          timeout: Math.max(250, Number(opts.timeoutMs) || 6000),
          windowsHide: true,
          onChildSpawn: (child) => {
            spawnedChild = child;
            this.activeChildProcs.add(child);
            this.activeChildProc = child;
          },
          onChildExit: (child) => {
            this.activeChildProcs.delete(child);
            if (this.activeChildProc === child) {
              this.activeChildProc = null;
            }
          },
        }
      );

      if (ac.signal.aborted || runRes.aborted) {
        const preemptRec = {
          enabled: Boolean(cfg.sentinelShadowTests),
          lastStatus: 'preempted',
          lastSummaryRu: `Прервано P0-задачей (${shortName})`,
          lastSummaryEn: `Preempted by P0 task (${shortName})`,
          lastRunAt: new Date().toISOString(),
        };
        this._saveShadowTestsState(wsState.wsKey, preemptRec);
        return { ok: false, aborted: true, ...preemptRec };
      }

      wsState.shadowTestsDirty = false;
      const status = runRes.ok ? 'pass' : 'fail';
      const errTail = String(runRes.stderr || runRes.stdout || runRes.error).trim().slice(0, 140);
      const summaryRu = runRes.ok
        ? `Пройдено: ${shortName}`
        : `Сбой в ${shortName}: ${errTail}`;
      const summaryEn = runRes.ok
        ? `Passed: ${shortName}`
        : `Failed in ${shortName}: ${errTail}`;
      const finalRec = {
        enabled: Boolean(cfg.sentinelShadowTests),
        lastStatus: status,
        lastSummaryRu: summaryRu,
        lastSummaryEn: summaryEn,
        lastRunAt: new Date().toISOString(),
      };
      this._saveShadowTestsState(wsState.wsKey, finalRec);
      return { ok: runRes.ok, ...finalRec };
    } finally {
      if (spawnedChild) {
        this.activeChildProcs.delete(spawnedChild);
        if (this.activeChildProc === spawnedChild) {
          this.activeChildProc = null;
        }
      }
      this._endWorking(ac);
    }
  }

  _saveShadowTestsState(wsKey, shadowTestsRec) {
    this._persistRuntimePatch((cur) => {
      const workspaces = { ...(cur.workspaces || {}) };
      workspaces[wsKey] = {
        ...(workspaces[wsKey] || {}),
        updatedAt: Date.now(),
        shadowTests: shadowTestsRec,
      };
      return { ...cur, workspaces };
    }, wsKey);
  }

  /**
   * Returns complete live status snapshot matching UI & MCP contract.
   */
  getStatusSnapshot(wsPath = '', ramEngine = null) {
    const targetWs = wsPath || Array.from(this.workspaces.values())[0]?.absRoot || process.cwd();
    const snap = readCachedSentinelSnapshot(targetWs, this.stateOverride, { cacheDir: this.cacheDir });

    // Overlay freshest in-memory state & counters
    const cfg = snap.config;
    let liveState = 'idle';
    if (!cfg.sentinelEnabled) {
      liveState = 'disabled';
    } else if (this.currentState === 'working') {
      liveState = 'working';
    } else if (this.lastPreemptTs > 0 && Date.now() - this.lastPreemptTs < 8000) {
      liveState = 'preempted';
    }

    // If symbolCards haven't run yet but ramEngine has workspace loaded, surface eligible count accurately
    let { indexedFiles, totalEligibleFiles, coveragePct } = snap.symbolCards;
    const eng = ramEngine || this.ramEngineRef;
    if (totalEligibleFiles === 0 && eng && typeof eng.getOrCreateWorkspace === 'function') {
      try {
        const ws = eng.getOrCreateWorkspace(resolve(targetWs));
        if (ws?.files?.size > 0 && !ws.partialLazyLoad) {
          let elig = 0;
          for (const [rel, ent] of ws.files.entries()) {
            const ext = ent?.ext || extname(rel).toLowerCase();
            if (ELIGIBLE_CARD_EXTS.has(ext) && !isTestRelPath(rel) && !isIgnoredRelPath(rel)) {
              elig += 1;
            }
          }
          totalEligibleFiles = Math.max(indexedFiles, elig);
          coveragePct = totalEligibleFiles > 0 ? Math.min(100, Math.round((indexedFiles / totalEligibleFiles) * 100)) : 0;
        }
      } catch {}
    }

    return {
      ...snap,
      state: liveState,
      currentTaskRu: liveState === 'working' ? this.currentTaskRu : '',
      currentTaskEn: liveState === 'working' ? (this.currentTaskEn || this.currentTaskRu) : '',
      preemptedCount: Math.max(this.preemptedCount, snap.preemptedCount),
      speculativeHits: Math.max(this.speculativeHits, snap.speculativeHits),
      symbolCards: {
        ...snap.symbolCards,
        indexedFiles,
        totalEligibleFiles,
        coveragePct,
      },
    };
  }

  /**
   * Executes manual or IPC actions: 'run_now', 'clear_findings', 'speculative_warm', 'preempt'.
   */
  async runAction({
    action = 'run_now',
    mode = 'all',
    wsPath = '',
    query = '',
    force = false,
    ramEngine = null,
    httpJsonFn = null,
    cfgOverride = null,
    lang = 'ru',
  } = {}) {
    const resolvedLang = normalizeLang(lang, 'ru');
    const isEn = resolvedLang === 'en';
    const targetWs = resolve(wsPath || Array.from(this.workspaces.values())[0]?.absRoot || process.cwd());
    const wsKey = normWsKey(targetWs);
    if (ramEngine) this.ramEngineRef = ramEngine;

    if (action === 'preempt') {
      this.preempt('manual_action_preempt');
      return this.getStatusSnapshot(targetWs, ramEngine);
    }

    if (action === 'clear_findings') {
      this._ensureCacheDirs();
      const bugBotFile = join(this.cacheDir, 'sentinel-bugbot.json');
      updateJsonAtomicSync(bugBotFile, () => ({ workspaces: {} }), (cur) => {
        const prev = cur?.workspaces?.[wsKey] || defaultBugBotRecord();
        return {
          workspaces: pruneSentinelWorkspacesMap(
            {
              ...(cur?.workspaces || {}),
              [wsKey]: { ...prev, reviewedDiffHash: '', findingsCount: 0, findings: [] },
            },
            { activeWsKey: wsKey }
          ),
        };
      });
      const healthFile = join(this.cacheDir, 'sentinel-health.json');
      updateJsonAtomicSync(healthFile, () => ({ workspaces: {} }), (cur) => {
        const prev = cur?.workspaces?.[wsKey] || defaultHealthRecord();
        const errCount = Number(prev.errorCount || 0);
        return {
          workspaces: pruneSentinelWorkspacesMap(
            {
              ...(cur?.workspaces || {}),
              [wsKey]: {
                ...prev,
                warnCount: 0,
                cloneCount: 0,
                clonePairs: [],
                coChangeAlerts: [],
                status: errCount > 0 ? 'error' : 'clean',
              },
            },
            { activeWsKey: wsKey }
          ),
        };
      });
      return this.getStatusSnapshot(targetWs, ramEngine);
    }

    if (action === 'speculative_warm') {
      this.warmSpeculativeContextNow(targetWs, query, ramEngine || this.ramEngineRef);
      return this.getStatusSnapshot(targetWs, ramEngine);
    }

    if (action === 'prepare_commit') {
      return this._withPassLock(async () => {
        const cfg = this._getConfig(cfgOverride);
        const sgRes = await this.runShadowGuardPass(targetWs, ramEngine || this.ramEngineRef);
        const runSync = typeof this._execFileSync === 'function' ? this._execFileSync : execFileSync;
        const hasGitRepo = existsSync(join(targetWs, '.git')) || runSync !== execFileSync;
        let rawDiff = '';
        let statusOut = '';
        let gitDiffOk = false;
        let gitDiffError = '';
        let gitDiffOverflow = false;
        const gitDiffExecOpts = {
          cwd: targetWs,
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: GIT_DIFF_MAX_BUFFER,
          windowsHide: true,
        };
        const recordGitDiffErr = (err) => {
          const msg = String(err?.message || err || 'git diff failed');
          gitDiffError = msg;
          if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(msg)) {
            gitDiffOverflow = true;
          }
        };
        try {
          statusOut = String(runSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain'], { cwd: targetWs, encoding: 'utf8', timeout: 4000, maxBuffer: GIT_DIFF_MAX_BUFFER, windowsHide: true }) || '');
        } catch {}
        if (hasGitRepo) {
          try {
            rawDiff = String(runSync('git', ['-c', 'core.quotepath=false', '--no-pager', 'diff', '-U2', '--no-color', 'HEAD', ...GIT_DIFF_EXCLUDE_PATHSPECS], gitDiffExecOpts) || '');
            gitDiffOk = true;
          } catch (err) {
            recordGitDiffErr(err);
            try {
              rawDiff = String(runSync('git', ['-c', 'core.quotepath=false', '--no-pager', 'diff', '-U2', '--no-color', '--cached', ...GIT_DIFF_EXCLUDE_PATHSPECS], gitDiffExecOpts) || '');
              gitDiffOk = true;
            } catch (err2) {
              recordGitDiffErr(err2);
            }
          }
          if (!rawDiff.trim()) {
            try {
              const unstagedDiff = String(runSync('git', ['-c', 'core.quotepath=false', '--no-pager', 'diff', '-U2', '--no-color', ...GIT_DIFF_EXCLUDE_PATHSPECS], gitDiffExecOpts) || '');
              rawDiff = unstagedDiff;
              gitDiffOk = true;
            } catch (err3) {
              recordGitDiffErr(err3);
            }
          }
        }
        const { diffSlice, fullDiffClean, touchedFiles } = filterLockfilesFromGitDiff(rawDiff);
        const changedFiles = touchedFiles.length > 0
          ? touchedFiles
          : statusOut.split(/\r?\n/).filter((l) => l.length >= 4).map((l) => l.slice(3).trim().replace(/^"|"$/g, '')).filter(Boolean);

        const blockers = [];
        const warnings = [];
        if (hasGitRepo && !gitDiffOk) {
          blockers.push(
            isEn
              ? `git diff failed (${gitDiffOverflow ? 'maxBuffer exceeded' : (gitDiffError || 'command error')}) — secret scan and BugBot could not verify changes`
              : `Ошибка git diff (${gitDiffOverflow ? 'превышен maxBuffer' : (gitDiffError || 'сбой команды')}) — проверка секретов и BugBot не смогли проверить изменения`
          );
        }
        if (sgRes && Number(sgRes.errorCount || 0) > 0) {
          blockers.push(
            isEn
              ? `Syntax/type errors detected (${sgRes.errorCount})`
              : `Найдены ошибки синтаксиса/типов (${sgRes.errorCount})`
          );
        }
        // Scan added diff lines only for leaked tokens/keys across full cleaned diff (up to 2 MB)
        const addedLines = (fullDiffClean || diffSlice).split(/\r?\n/).filter((l) => /^\+[^+]/.test(l)).join('\n');
        const secretRx = /(?:ghp_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|-----BEGIN (?:RSA|EC|OPENSSH) PRIVATE KEY-----)/;
        if (secretRx.test(addedLines) || (addedLines && redactSecretsInText(addedLines) !== addedLines)) {
          blockers.push(
            isEn
              ? 'Possible secret key or token detected in diff (+ lines)'
              : 'Обнаружен возможный секретный ключ или токен в диффе (+ строки)'
          );
        }

        const expectedDiffHash = diffSlice.trim() ? sha256Hex(diffSlice) : '';
        let bugBotRes = null;
        if (cfg.sentinelLocalBugBot !== false && expectedDiffHash) {
          bugBotRes = await this.runIdleLocalBugBotPass(targetWs, ramEngine || this.ramEngineRef, {
            force: Boolean(force),
            diffTextOverride: rawDiff,
            httpJsonFn,
            cfgOverride,
          });
        }
        const snap = this.getStatusSnapshot(targetWs, ramEngine);
        const canUseBugBot =
          cfg.sentinelLocalBugBot !== false &&
          Boolean(expectedDiffHash) &&
          bugBotRes?.ok === true &&
          snap?.bugBot?.reviewedDiffHash === expectedDiffHash;
        const bbFindings = canUseBugBot && Array.isArray(snap?.bugBot?.findings) ? snap.bugBot.findings : [];
        for (const bf of bbFindings) {
          const bfText = isEn ? (bf.issueEn || bf.issueRu || bf.file || 'risk') : (bf.issueRu || bf.issueEn || bf.file || 'риск');
          if (bf?.severity === 'high') blockers.push(`BugBot: ${bfText}`);
          else if (bf?.issueRu || bf?.issueEn) warnings.push(`BugBot: ${bfText}`);
        }
        if (Number(sgRes?.warnCount || 0) > 0) {
          warnings.push(
            isEn
              ? `Shadow Guard / contract warnings (${sgRes.warnCount})`
              : `Предупреждения Shadow Guard / контрактов (${sgRes.warnCount})`
          );
        }

        const commitMeta = await generateLocalCommitSummary({
          diffText: diffSlice || addedLines.slice(0, 12 * 1024),
          changedFiles,
          issuesCount: blockers.length + warnings.length,
          httpJsonFn,
          cfgOverride,
          lang: resolvedLang,
        });

        const defaultMsg = changedFiles.length
          ? (isEn ? `chore: update ${changedFiles[0]}` : `chore: обновить ${changedFiles[0]}`)
          : '';
        const summaryRu = commitMeta?.summaryRu || commitMeta?.error || 'Изменения не обнаружены';
        const summaryEn = commitMeta?.summaryEn || commitMeta?.summaryRu || commitMeta?.error || 'No changes detected';

        return {
          ...snap,
          preCommit: {
            ok: true,
            readyToCommit: blockers.length === 0,
            blockers,
            warnings,
            changedFiles,
            commitMessage: commitMeta?.commitMessage || defaultMsg,
            summaryRu,
            summaryEn,
            viaGpu: Boolean(commitMeta?.viaGpu),
          },
        };
      }, { allowWhenStopped: true });
    }

    // Default: 'run_now'
    return this._withPassLock(async () => {
      const cfg = this._getConfig(cfgOverride);
      const forceRun = Boolean(force);
      const sentinelAllowed = forceRun || cfg.sentinelEnabled !== false;
      if (sentinelAllowed && ((mode === 'all' && cfg.sentinelShadowGuard !== false) || mode === 'shadow_guard')) {
        await this.runShadowGuardPass(targetWs, ramEngine || this.ramEngineRef);
      }
      if (sentinelAllowed && ((mode === 'all' && cfg.sentinelSymbolCards !== false) || mode === 'symbol_cards')) {
        await this.runIdleSymbolCardsPass(targetWs, ramEngine || this.ramEngineRef, {
          force: forceRun || mode === 'symbol_cards',
          httpJsonFn,
          cfgOverride,
        });
      }
      if (sentinelAllowed && ((mode === 'all' && cfg.sentinelLocalBugBot !== false) || mode === 'bugbot')) {
        await this.runIdleLocalBugBotPass(targetWs, ramEngine || this.ramEngineRef, {
          force: forceRun || mode === 'bugbot',
          httpJsonFn,
          cfgOverride,
        });
      }
      if (sentinelAllowed && (mode === 'sleep_consolidator')) {
        await this.runIdleSleepConsolidatorPass(targetWs, ramEngine || this.ramEngineRef, {
          force: forceRun || mode === 'sleep_consolidator',
          httpJsonFn,
          cfgOverride,
        });
      }
      if (sentinelAllowed && (mode === 'shadow_tests' || (mode === 'all' && cfg.sentinelShadowTests))) {
        await this.runIdleShadowMicroTests(targetWs, {
          force: forceRun || mode === 'shadow_tests',
          cfgOverride,
        });
      }

      return this.getStatusSnapshot(targetWs, ramEngine);
    }, { allowWhenStopped: true });
  }

  /**
   * Proactive idle residency watchdog for `gpuEmbedModel`: softly re-warms the embedder
   * when idle >= 30s, P0 lease inactive, `gpuEnabled && gpuSemanticSearch`, thermalGuard ok & `utilPct < 35%`,
   * with >= 5 min cooldown and exponential error backoff.
   * @param {object} [opts={}]
   */
  async runIdleEmbedResidencyWatchdog(opts = {}) {
    const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    if (this.isP0LeaseActive(now)) {
      return { ok: false, skipped: true, reason: 'p0_lease' };
    }
    const idleLocalMs = Math.max(0, now - this.lastActivityTs);
    const idleGpuMs = opts.idleGpuMsOverride !== undefined
      ? Math.max(0, Number(opts.idleGpuMsOverride) || 0)
      : getMsSinceLastForegroundGpu();
    const effectiveIdleMs = Math.min(idleLocalMs, idleGpuMs);
    if (effectiveIdleMs < EMBED_WATCHDOG_MIN_IDLE_MS) {
      return { ok: false, skipped: true, reason: 'not_idle', effectiveIdleMs };
    }
    if (now < this.embedWatchdogBackoffUntilTs) {
      return { ok: false, skipped: true, reason: 'backoff', backoffUntilTs: this.embedWatchdogBackoffUntilTs };
    }
    const cooldownMs = Math.max(EMBED_WATCHDOG_COOLDOWN_MS, Number(opts.cooldownMs) || EMBED_WATCHDOG_COOLDOWN_MS);
    if (this.lastEmbedWatchdogTs > 0 && now - this.lastEmbedWatchdogTs < cooldownMs) {
      return { ok: false, skipped: true, reason: 'cooldown' };
    }

    const gpuCfg = loadGpuConfig(this._mergeStateOverride(opts.gpuCfgOverride) || {});
    if (!isGpuEmbedEnabled(gpuCfg)) {
      return { ok: false, skipped: true, reason: isGpuModelDisabled(gpuCfg.gpuEmbedModel) ? 'embed_model_disabled' : 'gpu_disabled' };
    }

    const probeHwFn = typeof opts.hwProbeFn === 'function' ? opts.hwProbeFn : probeNvidiaGpu;
    const hw = probeHwFn(false);
    const utilPct = Number(hw?.utilPct || 0);
    const guard = evaluateGpuThermalAndLoadGuard(hw, {
      isBackground: true,
      maxExternalUtilPct: EMBED_WATCHDOG_MAX_UTIL_PCT,
    });
    if (guard.throttled || (hw?.available && utilPct >= EMBED_WATCHDOG_MAX_UTIL_PCT)) {
      this.embedWatchdogBackoffUntilTs = now + 60_000;
      return {
        ok: false,
        skipped: true,
        reason: guard.reason || 'util_guard',
        utilPct,
        tempC: Number(hw?.tempC || 0),
      };
    }

    const warmFn = typeof opts.ensureEmbedWarmFn === 'function' ? opts.ensureEmbedWarmFn : ensureEmbedModelWarm;
    try {
      const warmRes = await warmFn({
        cfgOverride: gpuCfg,
        hwProbeFn: () => hw,
        isBackground: true,
        noAutostart: true,
      });
      const doneTs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
      if (warmRes?.ok) {
        this.lastEmbedWatchdogTs = doneTs;
        this.embedWatchdogFailures = 0;
        this.embedWatchdogBackoffUntilTs = 0;
        return {
          ok: true,
          alreadyWarm: Boolean(warmRes.alreadyWarm),
          model: warmRes.model || gpuCfg.gpuEmbedModel,
        };
      }
      this.embedWatchdogFailures += 1;
      const backoffMs = Math.min(15 * 60 * 1000, 60_000 * (2 ** Math.min(4, this.embedWatchdogFailures - 1)));
      this.embedWatchdogBackoffUntilTs = doneTs + backoffMs;
      return {
        ok: false,
        error: warmRes?.error || 'embed_warm_failed',
        backoffMs,
      };
    } catch (err) {
      const doneTs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
      this.embedWatchdogFailures += 1;
      const backoffMs = Math.min(15 * 60 * 1000, 60_000 * (2 ** Math.min(4, this.embedWatchdogFailures - 1)));
      this.embedWatchdogBackoffUntilTs = doneTs + backoffMs;
      return {
        ok: false,
        error: err?.message || String(err),
        backoffMs,
      };
    }
  }

  /**
   * Starts unref'd background daemon loop inside RAM MCP server checking idle thresholds.
   */
  startDaemonLoop(ramEngine = null, { intervalMs = 5000, watchdogOpts = null } = {}) {
    if (ramEngine) this.ramEngineRef = ramEngine;
    this.stopDaemonLoop({ preempt: false });
    this._stopped = false;

    const tick = async () => {
      if (this._stopped || this.tickInFlight) return;
      if (this.isP0LeaseActive()) return;
      const cfg = this._getConfig();
      if (!cfg.sentinelEnabled) return;

      const idleLocalMs = Date.now() - this.lastActivityTs;
      const idleGpuMs = getMsSinceLastForegroundGpu();
      const effectiveIdleMs = Math.min(idleLocalMs, idleGpuMs);

      // Sync tracked workspaces from ramEngine if available (excluding ephemeral brain scratch)
      if (this.ramEngineRef?.workspaces instanceof Map) {
        for (const wsObj of this.ramEngineRef.workspaces.values()) {
          if (wsObj?.absRoot && !isBrainScratchWorkspacePath(wsObj.absRoot) && existsSync(wsObj.absRoot)) {
            this._getOrCreateWsState(wsObj.absRoot);
          }
        }
      }

      // Prune vanished workspaces from in-memory map
      for (const [wsKey, wsState] of Array.from(this.workspaces.entries())) {
        if (!wsState?.absRoot || !existsSync(wsState.absRoot) || isBrainScratchWorkspacePath(wsState.absRoot)) {
          if (wsState?.shadowDebounceTimer) {
            clearTimeout(wsState.shadowDebounceTimer);
            wsState.shadowDebounceTimer = null;
          }
          if (wsState?.specDebounceTimer) {
            clearTimeout(wsState.specDebounceTimer);
            wsState.specDebounceTimer = null;
          }
          if (typeof wsState?.specDebounceResolve === 'function') {
            const prevResolve = wsState.specDebounceResolve;
            wsState.specDebounceResolve = null;
            try { prevResolve({ ok: false, superseded: true, elapsedMs: 0 }); } catch {}
          }
          this.workspaces.delete(wsKey);
        }
      }

      if (this._stopped) return;
      this.tickInFlight = true;
      try {
        await this._withPassLock(async () => {
          if (this._stopped) return;
          if (effectiveIdleMs >= EMBED_WATCHDOG_MIN_IDLE_MS && !this.isP0LeaseActive()) {
            await this.runIdleEmbedResidencyWatchdog(watchdogOpts || {});
          }

          for (const wsState of this.workspaces.values()) {
            if (this._stopped || this.isP0LeaseActive() || Date.now() - this.lastActivityTs < 2500) break;

            if (effectiveIdleMs >= 2500 && cfg.sentinelShadowGuard && wsState.shadowGuardDirty) {
              await this.runShadowGuardPass(wsState.absRoot, this.ramEngineRef);
              if (this._stopped) break;
              try {
                if (this.ramEngineRef?.repairIndex?.buckets) {
                  knowledgeHub.saveRepairKvBuckets(wsState.absRoot, this.ramEngineRef.repairIndex.buckets);
                }
              } catch {}
            }

            if (this._stopped) break;
            if (effectiveIdleMs >= 5000 && cfg.sentinelSpeculativeWarm && this.ramEngineRef) {
              await this.runIdleTrajectoryPrefetchPass(wsState.absRoot, this.ramEngineRef);
            }

            if (this._stopped) break;
            if (
              Date.now() - this.lastActivityTs >= 15_000 &&
              getMsSinceLastForegroundGpu() >= 15_000 &&
              Date.now() >= (wsState.gpuBackoffUntilTs || 0) &&
              isGpuChatEnabled(loadGpuConfig(this._mergeStateOverride() || {}))
            ) {
              const maybeApplyDaemonGpuBackoff = (res) => {
                if (!res || res.aborted || res.skippedP0Lease) return;
                const isHardSkip = Boolean(res.throttled || res.skippedVramCap || res.skippedGpuDisabled);
                const isNonSkippedFailure = !res.skipped && res.ok === false;
                if ((isHardSkip || isNonSkippedFailure) && Date.now() >= (wsState.gpuBackoffUntilTs || 0)) {
                  this._applyWsGpuBackoff(
                    wsState,
                    isHardSkip
                      ? { baseMs: GPU_HARD_SKIP_BACKOFF_MS, minMs: GPU_HARD_SKIP_BACKOFF_MS }
                      : { baseMs: GPU_ERROR_BACKOFF_BASE_MS }
                  );
                }
              };

              if (
                !this._stopped &&
                cfg.sentinelSymbolCards &&
                wsState.symbolCardsDirty &&
                Date.now() >= (wsState.symbolCardsCooldownUntilTs || 0)
              ) {
                const cardsRes = await this.runIdleSymbolCardsPass(wsState.absRoot, this.ramEngineRef, { maxFiles: 2 });
                maybeApplyDaemonGpuBackoff(cardsRes);
              }
              if (
                !this._stopped &&
                Date.now() - this.lastActivityTs >= 15_000 &&
                getMsSinceLastForegroundGpu() >= 15_000 &&
                Date.now() >= (wsState.gpuBackoffUntilTs || 0) &&
                cfg.sentinelLocalBugBot &&
                wsState.bugBotDirty
              ) {
                const bbRes = await this.runIdleLocalBugBotPass(wsState.absRoot, this.ramEngineRef);
                maybeApplyDaemonGpuBackoff(bbRes);
              }
              if (
                !this._stopped &&
                Date.now() - this.lastActivityTs >= SLEEP_CONSOLIDATOR_MIN_IDLE_MS &&
                getMsSinceLastForegroundGpu() >= SLEEP_CONSOLIDATOR_MIN_IDLE_MS &&
                Date.now() >= (wsState.gpuBackoffUntilTs || 0) &&
                cfg.sentinelSleepConsolidator
              ) {
                const sleepRes = await this.runIdleSleepConsolidatorPass(wsState.absRoot, this.ramEngineRef);
                maybeApplyDaemonGpuBackoff(sleepRes);
              }
            }

            if (
              !this._stopped &&
              Date.now() - this.lastActivityTs >= 35_000 &&
              cfg.sentinelShadowTests &&
              wsState.shadowTestsDirty
            ) {
              await this.runIdleShadowMicroTests(wsState.absRoot);
            }
          }
        });
      } catch {} finally {
        this.tickInFlight = false;
      }
    };

    this.daemonTimer = setInterval(tick, Math.max(500, Number(intervalMs) || 5000));
    if (typeof this.daemonTimer.unref === 'function') {
      this.daemonTimer.unref();
    }
    return this.daemonTimer;
  }

  stopDaemonLoop({ preempt = true } = {}) {
    this._stopped = true;
    if (this.daemonTimer) {
      clearInterval(this.daemonTimer);
      this.daemonTimer = null;
    }
    for (const wsState of this.workspaces.values()) {
      if (wsState.shadowDebounceTimer) {
        clearTimeout(wsState.shadowDebounceTimer);
        wsState.shadowDebounceTimer = null;
      }
      if (wsState.specDebounceTimer) {
        clearTimeout(wsState.specDebounceTimer);
        wsState.specDebounceTimer = null;
      }
      if (typeof wsState.specDebounceResolve === 'function') {
        const prevResolve = wsState.specDebounceResolve;
        wsState.specDebounceResolve = null;
        try { prevResolve({ ok: false, superseded: true, elapsedMs: 0 }); } catch {}
      }
    }
    if (preempt) {
      // AUD-419: stop in-flight AbortControllers, child processes, and background GPU fetches without mutating preemptedCount.
      this._abortActiveWork('daemon_shutdown');
      try {
        preemptBackgroundGpuWork('daemon_shutdown');
      } catch {}
      if (this.currentState === 'working') {
        this.currentState = 'idle';
        this.currentTaskRu = '';
        this.currentTaskEn = '';
        this._persistRuntimePatch((cur) => ({
          ...cur,
          state: 'idle',
          currentTaskRu: '',
          currentTaskEn: '',
          stateTs: Date.now(),
          preemptedCount: this.preemptedCount,
          speculativeHits: this.speculativeHits,
        }));
      }
    }
  }
}

export const sentinel = new BackgroundSentinel();
