/**
 * @file health-doctor.mjs
 * @description Runtime Health-Doctor diagnostics and 1-click safe auto-remediation
 *   for Ollama reachability, RAM daemon warm state, stale .lock files, orphaned
 *   shadow git worktrees, and GPU VRAM model mismatches.
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPidAlive, resolveTunnelCacheDir } from './cache-dir.mjs';
import { isGpuModelDisabled } from './gpu/gpu-shared-state.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

export const STALE_LOCK_AGE_MS = 5 * 60 * 1000;
export const ORPHAN_WORKTREE_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_DATE_MS = 8.64e15;

function parseValidNowMs(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 && raw <= MAX_DATE_MS ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const asNum = Number(trimmed);
    return Number.isFinite(asNum) && asNum > 0 && asNum <= MAX_DATE_MS ? asNum : null;
  }
  return null;
}

function resolveNowMs(raw) {
  const parsed = parseValidNowMs(raw);
  return parsed !== null ? parsed : Date.now();
}
export const ALLOWED_FIX_ACTIONS = new Set([
  'clean_stale_locks',
  'prune_orphan_worktrees',
  'start_ollama',
  'apply_vram_fallback',
  'warm_ram_cache',
  'fix_all',
]);

function findStaleFilesBySuffix(cacheDir, suffix, nowMs = Date.now()) {
  if (!cacheDir || !existsSync(cacheDir)) return [];
  const stale = [];
  try {
    const entries = readdirSync(cacheDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const fullPath = join(cacheDir, entry.name);
      try {
        const st = statSync(fullPath);
        const ageMs = Math.max(0, nowMs - Number(st.mtimeMs || 0));
        if (ageMs >= STALE_LOCK_AGE_MS) {
          stale.push({ name: entry.name, path: fullPath, ageMs });
        }
      } catch {}
    }
  } catch {}
  return stale;
}

const STALE_EVICTED_LOCK_RE = /\.lock(?:\.fb)?\.stale\./;

function isActiveLockName(name = '') {
  return (name.endsWith('.lock') || name.endsWith('.lock.fb')) && !STALE_EVICTED_LOCK_RE.test(name);
}

function hasLiveLockOwner(dirPath) {
  try {
    const ownerPath = join(dirPath, 'owner');
    if (!existsSync(ownerPath)) return false;
    const ownerRaw = readFileSync(ownerPath, 'utf8').trim();
    const ownerPid = Number(ownerRaw.split(':')[0]);
    return Number.isInteger(ownerPid) && ownerPid > 0 && isPidAlive(ownerPid);
  } catch {
    return false;
  }
}

function findStaleLockFiles(cacheDir, nowMs = Date.now()) {
  if (!cacheDir || !existsSync(cacheDir)) return [];
  const stale = [];
  try {
    const entries = readdirSync(cacheDir, { withFileTypes: true });
    for (const entry of entries) {
      const isFile = entry.isFile();
      const isDir = entry.isDirectory();
      if (!isFile && !isDir) continue;
      const isStaleEvicted = STALE_EVICTED_LOCK_RE.test(entry.name);
      if (!entry.name.endsWith('.lock') && !entry.name.endsWith('.lock.fb') && !isStaleEvicted) continue;
      const fullPath = join(cacheDir, entry.name);
      try {
        if (isDir) {
          // Skip Windows DELETE_PENDING / EPERM zombie lock directories already evicted by safe-json.mjs
          if (!existsSync(fullPath)) continue;
          try {
            readdirSync(fullPath);
          } catch (rdErr) {
            if (rdErr?.code === 'EPERM' || rdErr?.code === 'EACCES' || rdErr?.code === 'ENOENT') {
              continue;
            }
          }
          if (!isStaleEvicted && hasLiveLockOwner(fullPath)) {
            continue;
          }
        }
        const st = statSync(fullPath);
        const ageMs = Math.max(0, nowMs - Number(st.mtimeMs || 0));
        if (ageMs >= STALE_LOCK_AGE_MS) {
          stale.push({ name: entry.name, path: fullPath, ageMs, isDirectory: isDir });
        }
      } catch {}
    }
  } catch {}
  return stale;
}

function findStaleTmpFiles(cacheDir, nowMs = Date.now()) {
  return findStaleFilesBySuffix(cacheDir, '.tmp', nowMs);
}

function parseTimestampMs(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? val : 0;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return 0;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function findOrphanWorktrees(worktrees = [], nowMs = Date.now()) {
  if (!Array.isArray(worktrees)) return [];
  const orphans = [];
  for (const wt of worktrees) {
    if (!wt || typeof wt !== 'object') continue;
    const wtPath = typeof wt.path === 'string' && wt.path.trim()
      ? wt.path.trim()
      : (typeof wt.worktreePath === 'string' && wt.worktreePath.trim() ? wt.worktreePath.trim() : '');
    const existsFlag = typeof wt.exists === 'boolean'
      ? wt.exists
      : (wtPath ? existsSync(wtPath) : false);
    const ts = parseTimestampMs(wt.createdAt) || parseTimestampMs(wt.updatedAt);
    const ageMs = typeof wt.ageMs === 'number' && Number.isFinite(wt.ageMs)
      ? Math.max(0, wt.ageMs)
      : (ts > 0 ? Math.max(0, nowMs - ts) : 0);
    if (!existsFlag || ageMs > ORPHAN_WORKTREE_AGE_MS) {
      orphans.push({
        id: String(wt.id || wt.name || wtPath || 'unknown'),
        path: wtPath,
        reason: !existsFlag ? 'missing_dir' : 'expired',
        ageMs,
      });
    }
  }
  return orphans;
}

/**
 * Evaluates runtime health across locks, worktrees, Ollama, VRAM fit, and RAM daemon.
 * @param {object} [opts={}]
 */
export function diagnoseRuntimeHealth(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const nowMs = resolveNowMs(safeOpts.nowMs);
  const state = safeOpts.state && typeof safeOpts.state === 'object' ? safeOpts.state : {};
  const cacheDir = typeof safeOpts.cacheDir === 'string' && safeOpts.cacheDir.trim()
    ? resolve(safeOpts.cacheDir.trim())
    : resolveTunnelCacheDir(PLUGIN_ROOT);
  const gpuStatus = safeOpts.gpuStatus && typeof safeOpts.gpuStatus === 'object' ? safeOpts.gpuStatus : null;
  const ramStatus = safeOpts.ramStatus && typeof safeOpts.ramStatus === 'object' ? safeOpts.ramStatus : null;
  const worktrees = Array.isArray(safeOpts.worktrees) ? safeOpts.worktrees : [];

  const staleLocks = findStaleLockFiles(cacheDir, nowMs);
  const staleTmps = findStaleTmpFiles(cacheDir, nowMs);
  const orphanWorktrees = findOrphanWorktrees(worktrees, nowMs);
  const issues = [];

  if (staleLocks.length > 0 || staleTmps.length > 0) {
    const totalStale = staleLocks.length + staleTmps.length;
    const sampleNames = [...staleLocks, ...staleTmps].slice(0, 3).map((l) => l.name).join(', ');
    issues.push({
      id: 'stale_locks',
      severity: 'warn',
      fixAction: 'clean_stale_locks',
      canAutoFix: true,
      titleRu: staleLocks.length > 0
        ? `Зависшие lock/tmp-файлы (${totalStale})`
        : `Осиротевшие .tmp-файлы (${staleTmps.length})`,
      titleEn: staleLocks.length > 0
        ? `Stale .lock/.tmp files (${totalStale})`
        : `Orphaned .tmp files (${staleTmps.length})`,
      detailRu: `Найдены временные/lock файлы старше 5 мин: ${sampleNames}`,
      detailEn: `Found stale lock/tmp files older than 5 min: ${sampleNames}`,
      meta: { count: totalStale, lockCount: staleLocks.length, tmpCount: staleTmps.length },
    });
  }

  if (orphanWorktrees.length > 0) {
    issues.push({
      id: 'orphan_worktrees',
      severity: 'warn',
      fixAction: 'prune_orphan_worktrees',
      canAutoFix: true,
      titleRu: `Сиротские git-песочницы (${orphanWorktrees.length})`,
      titleEn: `Orphaned git worktrees (${orphanWorktrees.length})`,
      detailRu: `Песочницы старше 24ч или без каталога: ${orphanWorktrees.slice(0, 3).map((w) => w.id).join(', ')}`,
      detailEn: `Worktrees older than 24h or missing folder: ${orphanWorktrees.slice(0, 3).map((w) => w.id).join(', ')}`,
      meta: { count: orphanWorktrees.length },
    });
  }

  const gpuEnabled = state?.gpuEnabled === true;
  const chatModelDisabled = isGpuModelDisabled(state?.gpuChatModel);
  const embedModelDisabled = isGpuModelDisabled(state?.gpuEmbedModel);
  const bothGpuModelsDisabled = chatModelDisabled && embedModelDisabled;
  const ollamaInstalled = Boolean(gpuStatus?.ollama?.installed);
  const ollamaRunning = Boolean(gpuStatus?.ollama?.running);
  if (gpuEnabled && !bothGpuModelsDisabled && ollamaInstalled && !ollamaRunning) {
    issues.push({
      id: 'ollama_offline',
      severity: 'high',
      fixAction: 'start_ollama',
      canAutoFix: true,
      titleRu: 'Ollama не отвечает на локальном порту',
      titleEn: 'Ollama server is offline',
      detailRu: 'GPU-контур включён, но сервер Ollama остановлен',
      detailEn: 'GPU contour is enabled, but Ollama daemon is not running',
    });
  }

  const vramFit = gpuStatus?.vramFit || null;
  if (gpuEnabled && !chatModelDisabled && vramFit && vramFit.selectedChatFits === false) {
    const fallbackModel = typeof vramFit.bestFallbackChatModel === 'string'
      ? vramFit.bestFallbackChatModel.trim()
      : '';
    if (fallbackModel) {
      issues.push({
        id: 'vram_mismatch',
        severity: 'warn',
        fixAction: 'apply_vram_fallback',
        canAutoFix: true,
        titleRu: `Модель не помещается в лимит VRAM → ${fallbackModel}`,
        titleEn: `Model exceeds VRAM cap → ${fallbackModel}`,
        detailRu: `Рекомендуется переключить чат-модель на ${fallbackModel}`,
        detailEn: `Recommended switch to ${fallbackModel}`,
        meta: { fallbackModel },
      });
    } else {
      const pullModel = typeof vramFit.recommendedPullModel === 'string'
        ? vramFit.recommendedPullModel.trim()
        : '';
      const reasonRu = typeof vramFit.reasonRu === 'string' ? vramFit.reasonRu.trim() : '';
      const reasonEn = typeof vramFit.reasonEn === 'string' ? vramFit.reasonEn.trim() : '';
      issues.push({
        id: 'vram_mismatch',
        severity: 'warn',
        fixAction: '',
        canAutoFix: false,
        titleRu: pullModel
          ? `Модель не помещается в лимит VRAM (требуется ${pullModel})`
          : 'Модель не помещается в лимит VRAM',
        titleEn: pullModel
          ? `Model exceeds VRAM cap (install ${pullModel})`
          : 'Model exceeds VRAM cap',
        detailRu: reasonRu
          || (pullModel
            ? `Установите компактную модель в Ollama, например ${pullModel}`
            : 'Подходящая компактная модель не установлена в Ollama'),
        detailEn: reasonEn
          || (pullModel
            ? `Install a smaller compatible model in Ollama, e.g. ${pullModel}`
            : 'No compatible fallback model is installed in Ollama'),
        meta: {
          fallbackModel: '',
          needsModelDownload: Boolean(vramFit.needsModelDownload),
          recommendedPullModel: pullModel,
        },
      });
    }
  }

  const ramEnabled = state?.ramCacheEnabled !== false;
  const ramRunning = Boolean(ramStatus?.running ?? ramStatus?.active);
  const wsFilesCount = Array.isArray(ramStatus?.workspaces)
    ? ramStatus.workspaces.reduce((sum, w) => sum + Math.max(0, Number(w?.files || w?.filesLoaded || w?.cachedFiles || 0)), 0)
    : 0;
  const ramCachedFiles = Math.max(
    0,
    Number(ramStatus?.cachedFiles || ramStatus?.filesCached || ramStatus?.filesLoaded || 0),
    wsFilesCount
  );
  const ramCold = Boolean(ramEnabled && ramStatus && (!ramRunning || ramCachedFiles === 0));
  if (ramCold) {
    issues.push({
      id: 'ram_daemon_cold',
      severity: 'info',
      fixAction: 'warm_ram_cache',
      canAutoFix: true,
      titleRu: 'Буфер In-RAM проекта не прогрет',
      titleEn: 'In-RAM workspace buffer is cold',
      detailRu: 'Прогрев загрузит файлы проекта в память для срезов <1 мс',
      detailEn: 'Warming loads workspace files into RAM for <1 ms slicing',
    });
  }

  const penalty = issues.reduce(
    (acc, it) => acc + (it.severity === 'high' ? 30 : it.severity === 'warn' ? 15 : 8),
    0
  );
  const score = Math.max(0, 100 - penalty);

  return {
    ok: true,
    healthy: issues.length === 0,
    score,
    checkedAt: new Date(nowMs).toISOString(),
    checks: {
      staleLocksCount: staleLocks.length,
      staleTmpCount: staleTmps.length,
      orphanWorktreesCount: orphanWorktrees.length,
      ollamaOk: !gpuEnabled || bothGpuModelsDisabled || !ollamaInstalled || ollamaRunning,
      vramFitOk: !gpuEnabled || chatModelDisabled || !vramFit || vramFit.selectedChatFits !== false,
      ramWarmOk: !ramCold,
    },
    issues,
  };
}

/**
 * Safely executes one or all allowlisted Health-Doctor auto-remediation actions.
 * @param {object} [opts={}]
 */
export async function applyHealthDoctorFix(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const fixAction = typeof safeOpts.fixAction === 'string' ? safeOpts.fixAction.trim() : '';
  if (!ALLOWED_FIX_ACTIONS.has(fixAction)) {
    return { ok: false, error: `Unsupported fixAction: ${fixAction || 'empty'}`, applied: 0, log: [] };
  }

  const parsedNowMs = parseValidNowMs(safeOpts.nowMs);
  const hasExplicitNowMs = parsedNowMs !== null;
  const nowMs = hasExplicitNowMs ? parsedNowMs : Date.now();
  const state = safeOpts.state && typeof safeOpts.state === 'object' ? safeOpts.state : {};
  const cacheDir = typeof safeOpts.cacheDir === 'string' && safeOpts.cacheDir.trim()
    ? resolve(safeOpts.cacheDir.trim())
    : resolveTunnelCacheDir(PLUGIN_ROOT);
  const gpuStatus = safeOpts.gpuStatus && typeof safeOpts.gpuStatus === 'object' ? safeOpts.gpuStatus : null;
  const ramStatus = safeOpts.ramStatus && typeof safeOpts.ramStatus === 'object' ? safeOpts.ramStatus : null;
  const worktrees = Array.isArray(safeOpts.worktrees) ? safeOpts.worktrees : [];
  const workspaceRoot = typeof safeOpts.workspaceRoot === 'string' ? safeOpts.workspaceRoot : '';

  const targets = fixAction === 'fix_all'
    ? diagnoseRuntimeHealth({ workspaceRoot, state, cacheDir, gpuStatus, ramStatus, worktrees, nowMs }).issues
      .filter((i) => i.canAutoFix && i.fixAction)
      .map((i) => i.fixAction)
    : [fixAction];

  const log = [];
  let applied = 0;

  for (const act of targets) {
    if (act === 'clean_stale_locks') {
      const stale = [...findStaleLockFiles(cacheDir, nowMs), ...findStaleTmpFiles(cacheDir, nowMs)];
      const removeItem = typeof safeOpts.removeStaleItemFn === 'function'
        ? safeOpts.removeStaleItemFn
        : (item) => {
          const wasDir = Boolean(item.isDirectory);
          const isActiveLock = isActiveLockName(item.name || '');
          let st;
          try {
            st = statSync(item.path);
          } catch (err) {
            if (err?.code === 'ENOENT') return true;
            throw err;
          }
          const curIsDir = st.isDirectory();
          // Abort removal if a stale file was replaced by a directory (or vice versa)
          if (curIsDir !== wasDir) return false;
          // Re-verify staleness immediately before eviction to prevent TOCTOU deletion of re-acquired locks
          const checkNowMs = hasExplicitNowMs ? nowMs : Date.now();
          const curAgeMs = Math.max(0, checkNowMs - Number(st.mtimeMs || 0));
          if (curAgeMs < STALE_LOCK_AGE_MS) return false;
          if (isActiveLock && curIsDir && hasLiveLockOwner(item.path)) {
            return false;
          }

          let targetToDelete = item.path;
          if (isActiveLock) {
            // Atomically claim active .lock/.lock.fb path before rmSync so retries never hit a freshly re-acquired lock
            const rand = Math.random().toString(36).slice(2, 6);
            const claimedPath = `${item.path}.stale.${process.pid}.${Date.now()}.${rand}`;
            try {
              renameSync(item.path, claimedPath);
              targetToDelete = claimedPath;
            } catch (err) {
              if (err?.code === 'ENOENT') return true;
              throw err;
            }
          }
          try {
            rmSync(targetToDelete, { recursive: curIsDir, force: true, maxRetries: 3, retryDelay: 40 });
            return true;
          } catch (err) {
            if (err?.code === 'ENOENT') return true;
            throw err;
          }
        };
      let removed = 0;
      let failed = 0;
      for (const item of stale) {
        try {
          const res = await removeItem(item);
          if (res !== false) removed += 1;
        } catch (err) {
          if (err?.code === 'ENOENT') {
            removed += 1;
          } else {
            failed += 1;
          }
        }
      }
      if (removed > 0) applied += 1;
      const allLocked = failed > 0 && removed === 0;
      log.push({
        action: act,
        ok: !allLocked,
        removed,
        failed,
        messageRu: failed > 0
          ? (removed > 0
            ? `Удалено lock/tmp-файлов: ${removed}, заблокировано ОС: ${failed}`
            : `Не удалось удалить lock/tmp-файлы (${failed}): заняты процессом ОС`)
          : (removed > 0 ? `Удалено зависших lock/tmp-файлов: ${removed}` : 'Зависших lock/tmp-файлов не обнаружено'),
        messageEn: failed > 0
          ? (removed > 0
            ? `Removed lock/tmp files: ${removed}, locked by OS: ${failed}`
            : `Could not remove lock/tmp files (${failed}): locked by OS`)
          : (removed > 0 ? `Removed stale .lock/.tmp files: ${removed}` : 'No stale .lock/.tmp files found'),
      });
    } else if (act === 'prune_orphan_worktrees') {
      const orphans = findOrphanWorktrees(worktrees, nowMs);
      let pruned = 0;
      let failed = 0;
      let errMsg = '';
      if (orphans.length > 0) {
        if (typeof safeOpts.pruneWorktreesFn !== 'function') {
          failed = orphans.length;
          errMsg = 'pruneWorktreesFn handler unavailable';
        } else {
          try {
            const res = await safeOpts.pruneWorktreesFn(orphans);
            const rawPruned = Number(res?.pruned);
            pruned = Number.isFinite(rawPruned) ? Math.max(0, Math.floor(rawPruned)) : 0;
            failed = Math.max(0, orphans.length - pruned);
            const resErr = String(res?.error || '').trim();
            if (pruned === 0) {
              errMsg = resErr || 'no orphaned worktrees could be pruned';
            } else if (resErr || failed > 0) {
              errMsg = resErr || `${failed} orphaned worktree(s) could not be pruned`;
            }
          } catch (err) {
            failed = orphans.length;
            errMsg = err?.message || 'prune failed';
          }
        }
      }
      if (pruned > 0) applied += 1;
      const ok = failed === 0 && !errMsg;
      log.push({
        action: act,
        ok,
        pruned,
        failed,
        messageRu: !ok
          ? (pruned > 0
            ? `Частично очищено сиротских песочниц: ${pruned}, не удалось: ${failed}${errMsg ? ` (${errMsg})` : ''}`
            : `Ошибка очистки сиротских песочниц: ${errMsg}`)
          : (pruned > 0 ? `Очищено сиротских песочниц: ${pruned}` : 'Сиротских песочниц не найдено'),
        messageEn: !ok
          ? (pruned > 0
            ? `Partially pruned orphaned worktrees: ${pruned}, failed: ${failed}${errMsg ? ` (${errMsg})` : ''}`
            : `Failed to prune orphaned worktrees: ${errMsg}`)
          : (pruned > 0 ? `Pruned orphaned worktrees: ${pruned}` : 'No orphaned worktrees found'),
      });
    } else if (act === 'start_ollama') {
      if (isGpuModelDisabled(state?.gpuChatModel) && isGpuModelDisabled(state?.gpuEmbedModel)) {
        log.push({
          action: act,
          ok: true,
          skipped: true,
          messageRu: 'Обе локальные модели GPU отключены — запуск Ollama пропущен',
          messageEn: 'Both local GPU models are disabled — skipping Ollama start',
        });
        continue;
      }
      let ok = false;
      let errMsg = '';
      if (typeof safeOpts.startOllamaFn === 'function') {
        try {
          const r = await safeOpts.startOllamaFn();
          ok = Boolean(r?.ok ?? r);
          if (!ok && r?.error) errMsg = String(r.error);
        } catch (err) {
          errMsg = err?.message || 'start failed';
        }
      }
      if (ok) applied += 1;
      log.push({
        action: act,
        ok,
        messageRu: ok ? 'Сервер Ollama успешно запущен' : `Не удалось запустить Ollama${errMsg ? `: ${errMsg}` : ''}`,
        messageEn: ok ? 'Ollama server started' : `Failed to start Ollama${errMsg ? `: ${errMsg}` : ''}`,
      });
    } else if (act === 'apply_vram_fallback') {
      if (isGpuModelDisabled(state?.gpuChatModel)) {
        log.push({
          action: act,
          ok: true,
          skipped: true,
          messageRu: 'Чат-модель отключена пользователем — авто-переключение пропущено',
          messageEn: 'Chat model is disabled by user — auto-fallback skipped',
        });
        continue;
      }
      const fallback = String(gpuStatus?.vramFit?.bestFallbackChatModel || '').trim();
      let ok = false;
      let errMsg = '';
      if (fallback && typeof safeOpts.saveStateFn === 'function') {
        try {
          await safeOpts.saveStateFn({ gpuChatModel: fallback });
          ok = true;
          applied += 1;
        } catch (err) {
          errMsg = err?.message || 'saveState failed';
        }
      }
      log.push({
        action: act,
        ok,
        messageRu: errMsg
          ? `Ошибка переключения модели: ${errMsg}`
          : (ok ? `Модель переключена на ${fallback}` : 'Подходящая модель-замена не найдена'),
        messageEn: errMsg
          ? `Failed to switch chat model: ${errMsg}`
          : (ok ? `Switched chat model to ${fallback}` : 'No suitable fallback model found'),
      });
    } else if (act === 'warm_ram_cache') {
      let ok = false;
      let filesCount = 0;
      let errMsg = '';
      if (typeof safeOpts.warmRamFn === 'function') {
        try {
          const r = await safeOpts.warmRamFn(workspaceRoot);
          ok = Boolean(r?.ok ?? r);
          filesCount = Number(r?.filesLoaded || r?.filesCached || r?.cachedFiles || 0);
          if (!ok && r?.error) errMsg = String(r.error);
        } catch (err) {
          errMsg = err?.message || 'warm failed';
        }
      }
      if (ok) applied += 1;
      log.push({
        action: act,
        ok,
        messageRu: ok ? `In-RAM буфер прогрет (${filesCount} ф.)` : `Не удалось прогреть In-RAM буфер${errMsg ? `: ${errMsg}` : ''}`,
        messageEn: ok ? `Warmed In-RAM buffer (${filesCount} files)` : `Failed to warm In-RAM buffer${errMsg ? `: ${errMsg}` : ''}`,
      });
    }
  }

  return { ok: true, applied, log };
}
