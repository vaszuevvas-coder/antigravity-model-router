/**
 * @file circuit-breaker.mjs
 * @description Автомат защиты от зацикливания правок и повторяющихся сбоев (#3 Thrashing Circuit Breaker).
 * Отслеживает осцилляции файлов (A -> B -> A -> B -> A), 3-кратные повторы состояний файлов
 * и каскадные повторяющиеся ошибки терминала/линтера, предотвращая бесконечный расход токенов.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateJsonAtomicSync, safeReadJsonSync } from './safe-json.mjs';
import { ensureTunnelCacheDir, pruneObjectMapByTimestamp, resolveTunnelCacheDir } from './cache-dir.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const COOLDOWN_MS = 5 * 60 * 1000; // 5 минут авто-восстановления
const OSCILLATION_WINDOW_MS = 10 * 60 * 1000; // 10 минут окна семантической осцилляции
const BUCKET_TTL_MS = 30 * 60 * 1000; // 30 минут хранения неактивных бакетов
const MAX_BUCKETS = 64;

function getCacheDir() {
  return resolveTunnelCacheDir(PLUGIN_ROOT);
}

function getCircuitFile() {
  return join(getCacheDir(), 'circuit-breaker.json');
}

const DEFAULT_STATE = {
  status: 'CLOSED', // 'CLOSED' | 'WARNING' | 'TRIPPED'
  reason: '',
  trippedAt: null,
  targetFile: null,
  repeatCount: 0,
  updatedAt: null,
  editHashes: [], // [{ hash, filePath, ts }]
  errorFingerprints: [] // [{ fingerprint, source, filePath, preview, ts }]
};

function resolveScopedFilePath(filePath = '', workspaceRoot = '') {
  const cleanFile = typeof filePath === 'string' ? filePath.trim() : '';
  if (!cleanFile) return '';
  if (isAbsolute(cleanFile)) return resolve(cleanFile);
  const cleanWs = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  if (cleanWs && cleanWs !== '__all__' && cleanWs !== '__auto__') {
    return resolve(cleanWs, cleanFile);
  }
  return resolve(cleanFile);
}

/**
 * Resolves an isolated bucket key per workspace + conversation (or directory fallback).
 */
function resolveBucketKey({ filePath = '', workspaceRoot = '', conversationId = '' } = {}) {
  const cleanWs = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  const effectiveWs = (cleanWs && cleanWs !== '__all__' && cleanWs !== '__auto__') ? cleanWs : '';
  const scopedFile = resolveScopedFilePath(filePath, effectiveWs);
  const wsSource = effectiveWs
    ? resolve(effectiveWs)
    : scopedFile
      ? dirname(scopedFile)
      : '';
  const wsPart = wsSource
    ? createHash('sha1').update(process.platform === 'win32' ? wsSource.toLowerCase() : wsSource).digest('hex').slice(0, 10)
    : 'global';
  const convPart = conversationId ? String(conversationId).trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) : '';
  return convPart ? `${wsPart}::${convPart}` : wsPart;
}

/**
 * Обеспечивает существование директории кэша.
 */
function ensureCacheDir() {
  ensureTunnelCacheDir(getCacheDir());
}

/**
 * Создаёт начальное состояние одного бакета автомата защиты.
 * @returns {typeof DEFAULT_STATE}
 */
function createInitialState() {
  return {
    ...DEFAULT_STATE,
    editHashes: [],
    errorFingerprints: []
  };
}

function createInitialStore() {
  return {
    version: 2,
    buckets: {},
  };
}

function normalizeStore(raw, protectedKeys = null) {
  if (!raw || typeof raw !== 'object') return createInitialStore();
  if (raw.buckets && typeof raw.buckets === 'object' && !Array.isArray(raw.buckets)) {
    const now = Date.now();
    const sanitizedMap = Object.create(null);
    for (const [k, b] of Object.entries(raw.buckets)) {
      if (!k || UNSAFE_CONVO_KEYS.has(k)) continue;
      sanitizedMap[k] = sanitizeState(b);
    }
    const getBucketTs = (b) => {
      if (b?.updatedAt) {
        const parsed = Date.parse(b.updatedAt);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
      return 0;
    };
    const protectedSet = new Set(
      (Array.isArray(protectedKeys) ? protectedKeys : []).filter((k) => typeof k === 'string' && k && !UNSAFE_CONVO_KEYS.has(k))
    );
    const protectedEntries = [];
    const remainingMap = Object.create(null);
    for (const [k, b] of Object.entries(sanitizedMap)) {
      if (protectedSet.has(k)) {
        protectedEntries.push({ k, b, ts: getBucketTs(b) });
      } else {
        remainingMap[k] = b;
      }
    }
    if (protectedEntries.length > MAX_BUCKETS) {
      protectedEntries.sort((a, c) => c.ts - a.ts);
    }
    const keptProtected = protectedEntries.slice(0, MAX_BUCKETS);
    const remainingLimit = Math.max(0, MAX_BUCKETS - keptProtected.length);
    const cleaned = {};
    for (const entry of keptProtected) {
      cleaned[entry.k] = entry.b;
    }
    if (remainingLimit > 0) {
      const prunedOthers = pruneObjectMapByTimestamp(remainingMap, {
        maxEntries: remainingLimit,
        maxAgeMs: BUCKET_TTL_MS,
        now,
        getTs: getBucketTs,
        keepPredicate: (_k, b) => Boolean(b?.status && b.status !== 'CLOSED'),
      });
      for (const [k, b] of Object.entries(prunedOthers)) {
        if (!Object.hasOwn(cleaned, k)) cleaned[k] = b;
      }
    }
    return { version: 2, buckets: cleaned };
  }
  // Legacy single-bucket migration
  return {
    version: 2,
    buckets: {
      global: sanitizeState(raw),
    },
  };
}

let _cachedCircuitStore = { filePath: '', mtimeMs: -1, size: -1, checkedAt: 0, nextExpiryAt: Infinity, store: null };

function parseTsMs(rawTs) {
  if (!rawTs) return 0;
  const t = new Date(rawTs).getTime();
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function normTargetCompare(p = '') {
  if (!p) return '';
  try {
    const abs = resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  } catch {
    return String(p);
  }
}

function resolveBucketCooldownAnchorMs(state) {
  if (state.status === 'TRIPPED') {
    const trippedTs = parseTsMs(state.trippedAt);
    if (trippedTs > 0) return trippedTs;
  }
  const normTarget = normTargetCompare(state.targetFile || '');
  let latestTs = parseTsMs(state.trippedAt);
  for (const h of state.editHashes) {
    if (normTarget && h?.filePath && normTargetCompare(h.filePath) !== normTarget) continue;
    const t = parseTsMs(h?.ts);
    if (t > latestTs) latestTs = t;
  }
  for (const ef of state.errorFingerprints) {
    if (normTarget && ef?.filePath && normTargetCompare(ef.filePath) !== normTarget) continue;
    const t = parseTsMs(ef?.ts);
    if (t > latestTs) latestTs = t;
  }
  return latestTs > 0 ? latestTs : parseTsMs(state.updatedAt);
}

function computeStoreNextExpiryAt(store) {
  let nextExp = Infinity;
  const buckets = store?.buckets && typeof store.buckets === 'object' ? Object.values(store.buckets) : [];
  for (const b of buckets) {
    if (!b || typeof b !== 'object') continue;
    if (b.status === 'TRIPPED' || b.status === 'WARNING') {
      const anchor = resolveBucketCooldownAnchorMs(b);
      if (anchor > 0 && anchor + COOLDOWN_MS < nextExp) {
        nextExp = anchor + COOLDOWN_MS;
      }
    } else {
      const upd = parseTsMs(b.updatedAt);
      if (upd > 0 && upd + BUCKET_TTL_MS < nextExp) {
        nextExp = upd + BUCKET_TTL_MS;
      }
    }
  }
  return nextExp;
}

/**
 * Валидирует и нормализует состояние автомата, проверяя кулдаун.
 * @param {any} raw
 * @returns {typeof DEFAULT_STATE}
 */
function sanitizeState(raw, { maxHistoryAgeMs = OSCILLATION_WINDOW_MS, applyAutoCooldown = true } = {}) {
  const now = Date.now();
  const retentionMs = Number.isFinite(maxHistoryAgeMs) && maxHistoryAgeMs > 0 ? maxHistoryAgeMs : OSCILLATION_WINDOW_MS;
  const state = {
    ...DEFAULT_STATE,
    ...(raw && typeof raw === 'object' ? raw : {}),
    editHashes: Array.isArray(raw?.editHashes) ? raw.editHashes : [],
    errorFingerprints: Array.isArray(raw?.errorFingerprints) ? raw.errorFingerprints : []
  };

  const prePruneAnchorTs = (state.status === 'TRIPPED' || state.status === 'WARNING')
    ? resolveBucketCooldownAnchorMs(state)
    : 0;

  // Age-prune stale editHashes and errorFingerprints past retention window (10m for semantic oscillation)
  state.editHashes = state.editHashes.filter((h) => {
    const t = parseTsMs(h?.ts);
    return t === 0 || now - t <= retentionMs;
  });
  state.errorFingerprints = state.errorFingerprints.filter((ef) => {
    const t = parseTsMs(ef?.ts);
    return t === 0 || now - t <= retentionMs;
  });

  // Авто-восстановление (Auto-Cooldown & Self-Heal):
  // Если status === 'TRIPPED' или 'WARNING' и прошло более 5 минут — сбрасываем статус в 'CLOSED'
  if (applyAutoCooldown && (state.status === 'TRIPPED' || state.status === 'WARNING')) {
    const anchorTs = prePruneAnchorTs || resolveBucketCooldownAnchorMs(state);
    if (anchorTs > 0 && now - anchorTs > COOLDOWN_MS) {
      const prevTargetNorm = normTargetCompare(state.targetFile || '');
      state.status = 'CLOSED';
      state.reason = '';
      state.trippedAt = null;
      state.targetFile = null;
      state.repeatCount = 0;
      // Clear cooled failure history for the recovered target so the next retry starts fresh
      state.editHashes = state.editHashes.filter((h) => {
        const t = parseTsMs(h?.ts);
        if (t > 0 && now - t > COOLDOWN_MS) return false;
        if (prevTargetNorm && h?.filePath && normTargetCompare(h.filePath) === prevTargetNorm) return false;
        return t > anchorTs;
      });
      state.errorFingerprints = state.errorFingerprints.filter((ef) => {
        const t = parseTsMs(ef?.ts);
        if (t > 0 && now - t > COOLDOWN_MS) return false;
        if (prevTargetNorm && ef?.filePath && normTargetCompare(ef.filePath) === prevTargetNorm) return false;
        return !prevTargetNorm ? false : t > anchorTs;
      });
    }
  }

  return state;
}

/**
 * Загружает текущее состояние автомата защиты в pure read-only режиме (без записи на диск).
 * @returns {typeof DEFAULT_STATE}
 */
function invalidateCircuitStoreCache() {
  _cachedCircuitStore = { filePath: '', mtimeMs: -1, size: -1, checkedAt: 0, nextExpiryAt: Infinity, store: null };
}

function loadStore() {
  const circuitFile = getCircuitFile();
  const now = Date.now();
  if (_cachedCircuitStore.store && _cachedCircuitStore.filePath === circuitFile) {
    if (now > _cachedCircuitStore.nextExpiryAt) {
      const renormalized = normalizeStore(_cachedCircuitStore.store);
      _cachedCircuitStore.store = renormalized;
      _cachedCircuitStore.nextExpiryAt = computeStoreNextExpiryAt(renormalized);
    }
    if (now - _cachedCircuitStore.checkedAt <= 250) {
      return _cachedCircuitStore.store;
    }
  }
  let st = null;
  try {
    st = fs.statSync(circuitFile);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const empty = createInitialStore();
      _cachedCircuitStore = { filePath: circuitFile, mtimeMs: 0, size: 0, checkedAt: now, nextExpiryAt: Infinity, store: empty };
      return empty;
    }
    if (_cachedCircuitStore.store && _cachedCircuitStore.filePath === circuitFile) {
      return _cachedCircuitStore.store;
    }
    return createInitialStore();
  }
  if (
    _cachedCircuitStore.store &&
    _cachedCircuitStore.filePath === circuitFile &&
    st.mtimeMs === _cachedCircuitStore.mtimeMs &&
    st.size === _cachedCircuitStore.size
  ) {
    _cachedCircuitStore.checkedAt = now;
    return _cachedCircuitStore.store;
  }
  const raw = safeReadJsonSync(circuitFile, () => ({ __readFailed: true }), { selfHeal: false });
  if (raw && raw.__readFailed === true) {
    return createInitialStore();
  }
  const store = normalizeStore(raw);
  _cachedCircuitStore = {
    filePath: circuitFile,
    mtimeMs: st.mtimeMs,
    size: st.size,
    checkedAt: now,
    nextExpiryAt: computeStoreNextExpiryAt(store),
    store,
  };
  return store;
}

function loadState(scope = {}) {
  const store = loadStore();
  const rawWs = (scope && typeof scope.workspaceRoot === 'string') ? scope.workspaceRoot.trim() : '';
  const effectiveWs = (rawWs === '__all__' || rawWs === '__auto__') ? '' : rawWs;
  const cleanConvId = (scope && typeof scope.conversationId === 'string') ? scope.conversationId.trim() : '';
  const cleanFilePath = (scope && typeof scope.filePath === 'string') ? scope.filePath.trim() : '';
  const scopedFilePath = resolveScopedFilePath(cleanFilePath, effectiveWs);
  const hasConv = Boolean(cleanConvId);
  const hasFile = Boolean(scopedFilePath);

  if (effectiveWs && !hasConv && !hasFile) {
    const wsPrefix = resolveBucketKey({ workspaceRoot: effectiveWs });
    const matching = Object.entries(store.buckets)
      .filter(([k]) => k === wsPrefix || k.startsWith(`${wsPrefix}::`))
      .map(([, v]) => v);
    const tripped = matching.find((b) => b.status === 'TRIPPED');
    if (tripped) return tripped;
    const warning = matching.find((b) => b.status === 'WARNING');
    if (warning) return warning;
    return matching[0] || createInitialState();
  }

  if (effectiveWs || hasConv || hasFile) {
    const key = resolveBucketKey({ ...scope, workspaceRoot: effectiveWs, conversationId: cleanConvId, filePath: scopedFilePath });
    return store.buckets[key] || createInitialState();
  }
  const list = Object.values(store.buckets);
  const tripped = list.find((b) => b.status === 'TRIPPED');
  if (tripped) return tripped;
  const warning = list.find((b) => b.status === 'WARNING');
  if (warning) return warning;
  return createInitialState();
}

/**
 * Нормализует текст ошибки для устойчивого вычисления отпечатка.
 * Удаляет ANSI-коды, даты, миллисекунды, шестнадцатеричные адреса и лишние пробелы.
 * @param {string} rawText
 * @returns {string}
 */
function normalizeError(rawText = '') {
  if (typeof rawText !== 'string') {
    rawText = String(rawText || '');
  }
  return rawText
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}[T\s]?\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?/gi, '')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|min|seconds?|millis?)\b/gi, '')
    .replace(/0x[0-9a-fA-F]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Регистрирует хеш содержимого файла перед записью и проверяет зацикливание правок атомарно под файловым замком.
 * @param {object} params
 * @param {string} params.filePath Путь к файлу
 * @param {string} [params.content=''] Моделируемое или записываемое содержимое
 * @returns {{ tripped: boolean, status: string, repeatCount: number, reason: string }}
 */
export function recordEditStateHash(opts = {}) {
  const { filePath, content = '', workspaceRoot = '', conversationId = '' } = (opts && typeof opts === 'object') ? opts : {};
  const absPath = resolveScopedFilePath(filePath, workspaceRoot);
  if (!absPath) {
    return { tripped: false, status: 'CLOSED', repeatCount: 0, reason: '' };
  }

  const normTarget = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
  const bucketKey = resolveBucketKey({ filePath: absPath, workspaceRoot, conversationId });
  const hash = createHash('sha1')
    .update(`${normTarget}::${content}`)
    .digest('hex');

  ensureCacheDir();

  let count = 0;
  let bucketSnapshot = createInitialState();
  updateJsonAtomicSync(getCircuitFile(), createInitialStore, (rawStore) => {
    const store = normalizeStore(rawStore, [bucketKey]);
    const state = sanitizeState(Object.hasOwn(store.buckets, bucketKey) ? store.buckets[bucketKey] : undefined);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    state.updatedAt = now;

    state.editHashes.push({
      hash,
      filePath: absPath,
      ts: now
    });

    if (state.editHashes.length > 24) {
      state.editHashes = state.editHashes.slice(-24);
    }

    const fileEdits = state.editHashes
      .filter((e) => {
        if (!e || typeof e.filePath !== 'string' || !e.filePath.trim()) return false;
        const t = parseTsMs(e.ts);
        if (t > 0 && nowMs - t > COOLDOWN_MS) return false;
        const ep = resolveScopedFilePath(e.filePath, workspaceRoot);
        return (process.platform === 'win32' ? ep.toLowerCase() : ep) === normTarget;
      })
      .slice(-8);

    count = fileEdits.filter((e) => e.hash === hash).length;

    if (count >= 3) {
      state.status = 'TRIPPED';
      state.repeatCount = count;
      state.reason = `Edit loop detected (3x identical state in ${basename(absPath)})`;
      state.trippedAt = now;
      state.targetFile = absPath;
    } else if (count === 2 && state.status !== 'TRIPPED') {
      state.status = 'WARNING';
      state.repeatCount = 2;
      state.reason = `Warning: repeated file state (2x) in ${basename(absPath)}`;
      state.targetFile = absPath;
    } else if (state.status === 'WARNING') {
      const resolvedWarnTarget = state.targetFile ? resolveScopedFilePath(state.targetFile, workspaceRoot) : '';
      const warnTargetNorm = resolvedWarnTarget
        ? (process.platform === 'win32' ? resolvedWarnTarget.toLowerCase() : resolvedWarnTarget)
        : '';
      const hasRecentErrors = state.errorFingerprints.some((ef) => {
        const t = parseTsMs(ef?.ts);
        return t === 0 || nowMs - t <= COOLDOWN_MS;
      });
      const isEditLoopWarning =
        /^Warning:\s*repeated file state\b/i.test(String(state.reason || '')) ||
        (!/^Warning:\s*repeated error\b/i.test(String(state.reason || '')) && !hasRecentErrors);
      if (warnTargetNorm && warnTargetNorm === normTarget && isEditLoopWarning) {
        state.status = 'CLOSED';
        state.repeatCount = 0;
        state.reason = '';
        state.targetFile = null;
      }
    }

    store.buckets[bucketKey] = state;
    bucketSnapshot = state;
    return normalizeStore(store, [bucketKey]);
  }, { spaces: 0 });
  invalidateCircuitStoreCache();

  const resolvedBucketTarget = bucketSnapshot.targetFile
    ? resolveScopedFilePath(bucketSnapshot.targetFile, workspaceRoot)
    : '';
  const trippedThisFile =
    count >= 3 ||
    (bucketSnapshot.status === 'TRIPPED' &&
      Boolean(resolvedBucketTarget) &&
      (process.platform === 'win32'
        ? resolvedBucketTarget.toLowerCase() === normTarget
        : resolvedBucketTarget === normTarget));

  const repeatReason = trippedThisFile
    ? bucketSnapshot.reason
    : count === 2
      ? `Warning: repeated file state (2x) in ${basename(absPath)}`
      : '';

  return {
    tripped: trippedThisFile,
    status: trippedThisFile ? 'TRIPPED' : count === 2 ? 'WARNING' : 'CLOSED',
    repeatCount: count,
    reason: repeatReason
  };
}

/**
 * Регистрирует отпечаток ошибки выполнения команды или синтаксической проверки атомарно под файловым замком.
 * @param {object} params
 * @param {string} [params.source='cmd'] Источник ошибки ('cmd', 'terminal', 'syntax', 'run_command')
 * @param {string} [params.errorText=''] Сырой текст ошибки
 * @param {string} [params.filePath=''] Целевой файл (если применимо)
 * @param {string} [params.workspaceRoot=''] Корень воркспейса
 * @param {string} [params.conversationId=''] ID диалога
 * @returns {{ tripped: boolean, status: string, repeatCount: number, reason: string }}
 */
export function recordErrorFingerprint(opts = {}) {
  const { source = 'cmd', errorText = '', filePath = '', workspaceRoot = '', conversationId = '' } = (opts && typeof opts === 'object') ? opts : {};
  const normalized = normalizeError(errorText);
  if (!normalized) {
    return { tripped: false, status: 'CLOSED', repeatCount: 0, reason: '' };
  }

  const scopedFile = resolveScopedFilePath(filePath, workspaceRoot);
  const cleanPreview = normalized.slice(0, 200);
  const fingerprint = createHash('sha1').update(normalized).digest('hex');
  const bucketKey = resolveBucketKey({ filePath: scopedFile, workspaceRoot, conversationId });

  ensureCacheDir();

  let bucketSnapshot = createInitialState();
  updateJsonAtomicSync(getCircuitFile(), createInitialStore, (rawStore) => {
    const store = normalizeStore(rawStore, [bucketKey]);
    const state = sanitizeState(Object.hasOwn(store.buckets, bucketKey) ? store.buckets[bucketKey] : undefined);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    state.updatedAt = now;

    state.errorFingerprints.push({
      fingerprint,
      source,
      filePath: scopedFile,
      preview: cleanPreview,
      ts: now
    });

    if (state.errorFingerprints.length > 10) {
      state.errorFingerprints = state.errorFingerprints.slice(-10);
    }

    const activeErrors = state.errorFingerprints.filter((ef) => {
      const t = parseTsMs(ef?.ts);
      return t === 0 || nowMs - t <= COOLDOWN_MS;
    });

    const recent5 = activeErrors.slice(-5);
    const countInLast5 = recent5.filter((e) => e.fingerprint === fingerprint).length;

    const last3 = activeErrors.slice(-3);
    const consecutive3 = last3.length === 3 && last3.every((e) => e.fingerprint === fingerprint);

    const last2 = activeErrors.slice(-2);
    const consecutive2 = last2.length === 2 && last2.every((e) => e.fingerprint === fingerprint);

    if (consecutive3 || countInLast5 >= 3) {
      state.status = 'TRIPPED';
      state.repeatCount = Math.max(3, countInLast5);
      state.reason = `Repeated error 3x (${source}): ${cleanPreview}`;
      state.trippedAt = now;
      state.targetFile = scopedFile || null;
    } else if ((consecutive2 || countInLast5 === 2) && state.status !== 'TRIPPED') {
      state.status = 'WARNING';
      state.repeatCount = 2;
      state.reason = `Warning: repeated error 2x (${source}): ${cleanPreview}`;
      state.targetFile = scopedFile || null;
    }

    store.buckets[bucketKey] = state;
    bucketSnapshot = state;
    return normalizeStore(store, [bucketKey]);
  }, { spaces: 0 });
  invalidateCircuitStoreCache();

  return {
    tripped: bucketSnapshot.status === 'TRIPPED',
    status: bucketSnapshot.status,
    repeatCount: bucketSnapshot.repeatCount,
    reason: bucketSnapshot.reason
  };
}

/**
 * Возвращает текущее состояние автомата защиты.
 * @returns {{ status: string, reason: string, trippedAt: string|null, targetFile: string|null, repeatCount: number }}
 */
export function getCircuitState(scope = {}) {
  const safeScope = scope && typeof scope === 'object' ? scope : {};
  const scopedFilePath = resolveScopedFilePath(safeScope.filePath, safeScope.workspaceRoot);
  const state = loadState(scopedFilePath ? { ...safeScope, filePath: scopedFilePath } : safeScope);
  const targetFile = state.targetFile ? resolveScopedFilePath(state.targetFile, safeScope.workspaceRoot) : state.targetFile;
  return {
    status: state.status,
    reason: state.reason,
    trippedAt: state.trippedAt,
    targetFile,
    repeatCount: state.repeatCount
  };
}

/**
 * Регистрирует чистый успех модификации файла атомарно: очищает накопленные WARNING и старые
 * отпечатки ошибок по указанному файлу, возвращая автомат в зелёную зону.
 * @param {string|object} [filePathOrOpts=''] Путь к успешному файлу или объект опций
 * @returns {typeof DEFAULT_STATE}
 */
export function recordCleanSuccess(filePathOrOpts = '') {
  const opts = typeof filePathOrOpts === 'string'
    ? { filePath: filePathOrOpts }
    : (filePathOrOpts && typeof filePathOrOpts === 'object' ? filePathOrOpts : {});
  const filePath = opts.filePath || '';
  const workspaceRoot = opts.workspaceRoot || '';
  const conversationId = opts.conversationId || '';
  ensureCacheDir();
  const scopedFile = resolveScopedFilePath(filePath, workspaceRoot);
  const normTarget = scopedFile ? (process.platform === 'win32' ? scopedFile.toLowerCase() : scopedFile) : '';
  const bucketKey = resolveBucketKey({ filePath: scopedFile, workspaceRoot, conversationId });

  let bucketSnapshot = createInitialState();
  updateJsonAtomicSync(getCircuitFile(), createInitialStore, (rawStore) => {
    const store = normalizeStore(rawStore, [bucketKey]);
    const state = sanitizeState(Object.hasOwn(store.buckets, bucketKey) ? store.buckets[bucketKey] : undefined);
    state.updatedAt = new Date().toISOString();

    // Очищаем старые отпечатки ошибок и хеши повторов по данному файлу (или командные при общем успехе)
    if (normTarget && state.errorFingerprints.length > 0) {
      state.errorFingerprints = state.errorFingerprints.filter((ef) => {
        if (!ef.filePath) return true;
        const resolvedEf = resolveScopedFilePath(ef.filePath, workspaceRoot);
        return (process.platform === 'win32' ? resolvedEf.toLowerCase() : resolvedEf) !== normTarget;
      });
    } else if (!normTarget && state.errorFingerprints.length > 0) {
      state.errorFingerprints = state.errorFingerprints.filter((ef) => Boolean(ef.filePath));
    }
    if (normTarget && state.editHashes.length > 0) {
      state.editHashes = state.editHashes.filter((eh) => {
        if (!eh.filePath) return true;
        const resolvedEh = resolveScopedFilePath(eh.filePath, workspaceRoot);
        return (process.platform === 'win32' ? resolvedEh.toLowerCase() : resolvedEh) !== normTarget;
      });
    }

    // Если был статус WARNING или TRIPPED по этому файлу (или общий), сбрасываем в CLOSED
    if (state.status === 'WARNING' || state.status === 'TRIPPED') {
      const resolvedStateTarget = state.targetFile ? resolveScopedFilePath(state.targetFile, workspaceRoot) : '';
      const targetNorm = resolvedStateTarget
        ? (process.platform === 'win32' ? resolvedStateTarget.toLowerCase() : resolvedStateTarget)
        : '';
      if (!targetNorm || !normTarget || targetNorm === normTarget) {
        state.status = 'CLOSED';
        state.reason = '';
        state.repeatCount = 0;
        state.targetFile = null;
        state.trippedAt = null;
      }
    }

    store.buckets[bucketKey] = state;
    bucketSnapshot = state;
    return normalizeStore(store, [bucketKey]);
  }, { spaces: 0 });
  invalidateCircuitStoreCache();
  return bucketSnapshot;
}

/**
 * Сбрасывает автомат защиты в исходное состояние CLOSED.
 * @returns {{ status: string, reason: string, trippedAt: null, targetFile: null, repeatCount: number }}
 */
export function resetCircuitBreaker(scope = null) {
  ensureCacheDir();
  const circuitFile = getCircuitFile();
  const rawWs = (scope && typeof scope === 'object' && typeof scope.workspaceRoot === 'string') ? scope.workspaceRoot.trim() : '';
  const effectiveWs = (rawWs === '__all__' || rawWs === '__auto__') ? '' : rawWs;
  const cleanConvId = (scope && typeof scope === 'object' && typeof scope.conversationId === 'string') ? scope.conversationId.trim() : '';
  const cleanFilePath = (scope && typeof scope === 'object' && typeof scope.filePath === 'string') ? scope.filePath.trim() : '';
  const scopedFilePath = resolveScopedFilePath(cleanFilePath, effectiveWs);
  const hasConv = Boolean(cleanConvId);
  const hasFile = Boolean(scopedFilePath);
  if (effectiveWs && !hasConv && !hasFile) {
    const wsPrefix = resolveBucketKey({ workspaceRoot: effectiveWs });
    updateJsonAtomicSync(circuitFile, createInitialStore, (rawStore) => {
      const store = normalizeStore(rawStore);
      for (const k of Object.keys(store.buckets)) {
        if (k === wsPrefix || k.startsWith(`${wsPrefix}::`)) {
          delete store.buckets[k];
        }
      }
      store.buckets[wsPrefix] = { ...createInitialState(), updatedAt: new Date().toISOString() };
      return store;
    }, { spaces: 0 });
  } else if (effectiveWs || hasConv || hasFile) {
    const key = resolveBucketKey({ ...(scope || {}), workspaceRoot: effectiveWs, conversationId: cleanConvId, filePath: scopedFilePath });
    updateJsonAtomicSync(circuitFile, createInitialStore, (rawStore) => {
      const store = normalizeStore(rawStore);
      store.buckets[key] = { ...createInitialState(), updatedAt: new Date().toISOString() };
      return store;
    }, { spaces: 0 });
  } else {
    updateJsonAtomicSync(circuitFile, createInitialStore, () => createInitialStore(), { spaces: 0 });
  }
  invalidateCircuitStoreCache();
  const fresh = createInitialState();
  return {
    status: fresh.status,
    reason: fresh.reason,
    trippedAt: fresh.trippedAt,
    targetFile: fresh.targetFile,
    repeatCount: fresh.repeatCount
  };
}

/**
 * FailFast-RestartSmart detector: flags semantic oscillation even when file SHA-1 changes on each edit,
 * whenever >=3 edits on the same targetFile occur alongside >=2 error fingerprints within 10 minutes.
 * @param {object} [bucketOrOpts={}]
 * @returns {{ oscillating: boolean, targetFile: string, editAttempts: number, errorCount: number, activeFault: string, ruledOutHashes: string[] }}
 */
export function detectSemanticOscillation(bucketOrOpts = {}) {
  if (!bucketOrOpts || typeof bucketOrOpts !== 'object' || Array.isArray(bucketOrOpts)) {
    return {
      oscillating: false,
      targetFile: '',
      editAttempts: 0,
      errorCount: 0,
      activeFault: '',
      ruledOutHashes: [],
    };
  }
  const isBucket = Array.isArray(bucketOrOpts.editHashes) || Array.isArray(bucketOrOpts.errorFingerprints);
  const hasScopeKey = Boolean(
    bucketOrOpts.workspaceRoot || bucketOrOpts.conversationId || bucketOrOpts.filePath
  );
  if (!isBucket && !hasScopeKey && Object.keys(bucketOrOpts).length > 0) {
    return {
      oscillating: false,
      targetFile: '',
      editAttempts: 0,
      errorCount: 0,
      activeFault: '',
      ruledOutHashes: [],
    };
  }
  const state = isBucket
    ? sanitizeState(bucketOrOpts, { maxHistoryAgeMs: OSCILLATION_WINDOW_MS, applyAutoCooldown: false })
    : loadState(bucketOrOpts);
  const now = Date.now();
  const windowMs = OSCILLATION_WINDOW_MS;

  const recentEdits = (state.editHashes || []).filter((e) => {
    const ts = e?.ts ? new Date(e.ts).getTime() : 0;
    return !ts || (now - ts <= windowMs);
  });
  const recentErrors = (state.errorFingerprints || []).filter((e) => {
    const ts = e?.ts ? new Date(e.ts).getTime() : 0;
    return !ts || (now - ts <= windowMs);
  });

  const countsByFile = new Map();
  const oscWs = typeof bucketOrOpts.workspaceRoot === 'string' ? bucketOrOpts.workspaceRoot : '';
  for (const e of recentEdits) {
    if (!e?.filePath) continue;
    const ep = resolveScopedFilePath(e.filePath, oscWs);
    const norm = process.platform === 'win32' ? ep.toLowerCase() : ep;
    if (!countsByFile.has(norm)) countsByFile.set(norm, { raw: e.filePath, edits: [], hashes: new Set() });
    const rec = countsByFile.get(norm);
    rec.edits.push(e);
    if (e.hash) rec.hashes.add(String(e.hash).slice(0, 8));
  }

  let worst = null;
  for (const [, rec] of countsByFile.entries()) {
    if (rec.edits.length >= 3 && (!worst || rec.edits.length > worst.edits.length)) {
      worst = rec;
    }
  }

  const oscillating = Boolean(worst && recentErrors.length >= 2);
  const latestErr = recentErrors.length > 0 ? recentErrors[recentErrors.length - 1] : null;
  return {
    oscillating,
    targetFile: worst?.raw || state.targetFile || '',
    editAttempts: worst?.edits?.length || 0,
    errorCount: recentErrors.length,
    activeFault: latestErr?.preview || state.reason || '',
    ruledOutHashes: worst ? Array.from(worst.hashes).slice(-4) : [],
  };
}

/**
 * Formats a compact 5-line Elephant-Goldfish Clean State Overlay when semantic oscillation is detected.
 * @param {object} [bucketOrOpts={}]
 * @returns {string}
 */
export function buildCleanRestartOverlay(bucketOrOpts = {}) {
  const osc = detectSemanticOscillation(bucketOrOpts);
  if (!osc.oscillating) return '';
  const fileLabel = osc.targetFile ? basename(osc.targetFile) : 'target';
  const hashes = osc.ruledOutHashes.length > 0 ? osc.ruledOutHashes.join(', ') : 'none';
  return [
    `🛟 [Clean State Overlay (Elephant-Goldfish)]`,
    `- Target: ${fileLabel} (${osc.editAttempts} edit attempts / ${osc.errorCount} faults in 10m)`,
    `- Active Fault: ${osc.activeFault || 'Repeated verification failure'}`,
    `- Ruled-Out States: ${hashes}`,
    `- Action: Stop retrying local tweaks; inspect callers/contracts or bisect minimal failing input via ddmin.`,
  ].join('\n');
}

// --- OmniRoute Stalled Tool-Loop Guard (`agenticLoopGuard` pattern) ---
// Catches silent non-error loops where identical (tool, canonicalArgs) -> result pairs repeat across consecutive rounds.

function canonicalizeStableValue(val, seen = new WeakSet()) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'bigint') return JSON.stringify(val.toString());
  if (typeof val !== 'object') {
    try {
      return JSON.stringify(val) ?? 'null';
    } catch {
      return 'null';
    }
  }
  if (seen.has(val)) return '"[Circular]"';
  seen.add(val);
  try {
    if (Array.isArray(val)) return `[${val.map((item) => canonicalizeStableValue(item, seen)).join(',')}]`;
    const keys = Object.keys(val).filter((k) => k !== 'toolSummary' && k !== 'WaitMsBeforeAsync').sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeStableValue(val[k], seen)}`).join(',')}}`;
  } catch {
    return '"{}"';
  } finally {
    seen.delete(val);
  }
}

function getToolLoopFile(customCacheDir = '') {
  const trimmed = typeof customCacheDir === 'string' ? customCacheDir.trim() : '';
  const dir = trimmed ? resolve(trimmed) : ensureTunnelCacheDir(getCacheDir());
  return join(dir, 'stalled-tool-loops.json');
}

const UNSAFE_CONVO_KEYS = new Set([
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

function sanitizeConvoKey(conversationId = 'default') {
  const raw = String(conversationId || 'default').trim().slice(0, 120) || 'default';
  return UNSAFE_CONVO_KEYS.has(raw) ? 'default' : raw;
}

export function resetToolRoundHistory(opts = {}) {
  const { conversationId = 'default', cacheDir = '' } = opts && typeof opts === 'object' ? opts : {};
  const convoKey = sanitizeConvoKey(conversationId);
  try {
    const filePath = getToolLoopFile(cacheDir);
    updateJsonAtomicSync(filePath, () => ({ convos: {} }), (doc) => {
      const convos = doc?.convos && typeof doc.convos === 'object' ? { ...doc.convos } : {};
      delete convos[convoKey];
      return { convos };
    }, { spaces: 0 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to reset tool round history' };
  }
}

/**
 * Records a completed tool invocation and checks if two consecutive rounds produced identical call->result evidence
 * or consecutive round errors (OmniRoute `stalledToolLoopReason`).
 */
export function recordAndCheckStalledToolRound(opts = {}) {
  const {
    conversationId = 'default',
    toolName = '',
    args = {},
    resultText = '',
    isError = false,
    cacheDir = '',
    nowMs = Date.now(),
    lang = 'ru',
  } = opts && typeof opts === 'object' ? opts : {};
  const isEn = String(lang || '').trim().toLowerCase() === 'en';
  const cleanTool = String(toolName || '').trim();
  if (!cleanTool) {
    return { stalled: false, reason: '', formattedAlert: '' };
  }
  const convoKey = sanitizeConvoKey(conversationId);
  let stalled = false;
  let reason = '';
  let repeatRounds = 1;

  try {
    const callSig = createHash('sha1')
      .update(`${cleanTool}|${canonicalizeStableValue(args)}`)
      .digest('hex')
      .slice(0, 16);
    const resHash = createHash('sha1')
      .update(String(resultText || '').slice(0, 16384))
      .digest('hex')
      .slice(0, 16);
    const filePath = getToolLoopFile(cacheDir);
    updateJsonAtomicSync(filePath, () => ({ convos: {} }), (doc) => {
      const rawConvos = doc?.convos && typeof doc.convos === 'object' ? doc.convos : {};
      const convos = pruneObjectMapByTimestamp(rawConvos, {
        maxEntries: 40,
        maxAgeMs: 30 * 60 * 1000,
        now: nowMs,
        getTs: (v) => Number(v?.updatedAt || 0),
      });
      const prevEntry = Object.hasOwn(convos, convoKey) ? convos[convoKey] : { history: [], updatedAt: nowMs };
      const history = Array.isArray(prevEntry.history) ? [...prevEntry.history].slice(-7) : [];
      const last = history.length > 0 ? history[history.length - 1] : null;
      const current = { tool: cleanTool, callSig, resHash, isError: Boolean(isError), ts: nowMs };

      if (last && last.isError && current.isError && last.tool === current.tool && last.callSig === current.callSig) {
        stalled = true;
        repeatRounds = Number(last.streak || 1) + 1;
        current.streak = repeatRounds;
        reason = 'consecutive_identical_tool_failures';
      } else if (last && !last.isError && !current.isError && last.callSig === current.callSig && last.resHash === current.resHash) {
        stalled = true;
        repeatRounds = Number(last.streak || 1) + 1;
        current.streak = repeatRounds;
        reason = 'identical_tool_evidence_consecutive_rounds';
      } else {
        current.streak = 1;
      }

      history.push(current);
      convos[convoKey] = { history, updatedAt: nowMs };
      return { convos };
    }, { spaces: 0 });
  } catch {}

  let formattedAlert = '';
  if (stalled) {
    if (reason === 'consecutive_identical_tool_failures') {
      formattedAlert = isEn
        ? `🛑 [Stalled Tool-Loop Guard] Calling \`${cleanTool}\` with identical arguments failed ${repeatRounds} times in a row (${reason}). Do not repeat the same failing call — fix the inputs or switch approach.`
        : `🛑 [Stalled Tool-Loop Guard] Вызов \`${cleanTool}\` с теми же аргументами упал с ошибкой ${repeatRounds} раза подряд (${reason}). Не повторяй тот же падающий вызов — исправь входные данные или смени подход.`;
    } else {
      formattedAlert = isEn
        ? `🛑 [Stalled Tool-Loop Guard] Calling \`${cleanTool}\` with identical arguments returned the same result ${repeatRounds} times in a row (${reason}). Do not repeat the same call — change approach or read a different slice.`
        : `🛑 [Stalled Tool-Loop Guard] Вызов \`${cleanTool}\` с теми же аргументами вернул идентичный результат ${repeatRounds} раза подряд (${reason}). Не повторяй тот же вызов — смени подход или прочитай другой срез.`;
    }
  }

  return {
    stalled,
    reason,
    repeatRounds,
    formattedAlert,
  };
}
