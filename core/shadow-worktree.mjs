/**
 * @file shadow-worktree.mjs
 * @description Изолированная Git-песочница на базе одного `git worktree` (Shadow Git Worktree Sandbox).
 * Позволяет безопасно проверять правки и тесты в отдельной директории без изменения рабочей копии,
 * а затем перенести верифицированный дифф в основной проект (с теневым чекпоинтом) или удалить песочницу.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPidAlive, resolveTunnelCacheDir } from './cache-dir.mjs';
import { maskTerminalOutput } from './obs-masker.mjs';
import { atomicWriteJsonSync, removePathWithRetry, safeReadJsonSync, withFileLockSync } from './safe-json.mjs';
import { checkCommandSecurity } from './security-guard.mjs';
import { createShadowCheckpoint, rollbackCheckpoint } from './shadow-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WORKTREES = 12;
const ORPHAN_WORKTREE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

function asStr(val, maxLen = 1024) {
  if (typeof val !== 'string') return '';
  return val.replace(/\0/g, '').slice(0, maxLen);
}

function normWsKey(wsPath = '') {
  const clean = asStr(wsPath).trim();
  if (!clean || BLOCKED_KEYS.has(clean)) return '';
  try {
    const abs = resolve(clean);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  } catch {
    return '';
  }
}

function resolvePaths(cacheDir = '') {
  const baseCache = asStr(cacheDir).trim()
    ? resolve(asStr(cacheDir).trim())
    : resolveTunnelCacheDir(PLUGIN_ROOT);
  return {
    cacheDir: baseCache,
    worktreesDir: join(baseCache, 'worktrees'),
    indexFile: join(baseCache, 'shadow-worktrees.json'),
  };
}

function ensureStorageDirs(paths) {
  if (!existsSync(paths.cacheDir)) mkdirSync(paths.cacheDir, { recursive: true });
  if (!existsSync(paths.worktreesDir)) mkdirSync(paths.worktreesDir, { recursive: true });
}

function runGit(args = [], cwd = '', timeoutMs = 12000, { trimOutput = true } = {}) {
  try {
    const rawStdout = String(execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) || '');
    return { ok: true, stdout: trimOutput ? rawStdout.trim() : rawStdout, stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout || '').trim(),
      stderr: String(err?.stderr || err?.message || 'git failed').trim(),
    };
  }
}

function resolveGitRepoRoot(wsPath = '') {
  const clean = asStr(wsPath).trim();
  if (!clean || clean.startsWith('-') || !existsSync(clean)) return '';
  const res = runGit(['rev-parse', '--show-toplevel'], resolve(clean), 4000);
  if (!res.ok || !res.stdout) return '';
  return resolve(res.stdout);
}

function validateSafeRelPath(relPath = '') {
  const clean = asStr(relPath, 512).replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.startsWith('-') || clean.startsWith('..') || clean.includes('/../')) return '';
  return clean;
}

function validateSafeWorktreeId(id = '') {
  const clean = asStr(id, 80).trim();
  if (!clean || BLOCKED_KEYS.has(clean) || !/^wt_[a-zA-Z0-9_-]+$/.test(clean)) return '';
  return clean;
}

function loadIndex(indexFile, { throwOnIoError = false } = {}) {
  const raw = safeReadJsonSync(indexFile, () => ({ entries: [] }), { selfHeal: false, throwOnIoError: Boolean(throwOnIoError) });
  return Array.isArray(raw?.entries) ? raw.entries : [];
}

function normWorktreeName(name = '') {
  const s = String(name || '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return NaN;
}

function resolveEntryTimestampMs(entry) {
  const updated = parseTimestampMs(entry?.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = parseTimestampMs(entry?.createdAt);
  if (Number.isFinite(created)) return created;
  if (entry?.worktreePath) {
    try {
      const st = lstatSync(entry.worktreePath);
      if (Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) return st.mtimeMs;
    } catch {}
  }
  return NaN;
}

function hasOwnerPid(entry) {
  if (!entry || entry.ownerPid === undefined || entry.ownerPid === null || entry.ownerPid === '') return false;
  const pidNum = Number(entry.ownerPid);
  return Number.isInteger(pidNum) && pidNum > 0;
}

function resolvePruneOptions(safeOpts = {}) {
  const maxAgeMs = safeOpts.pruneMaxAgeMs !== undefined && Number.isFinite(Number(safeOpts.pruneMaxAgeMs)) && Number(safeOpts.pruneMaxAgeMs) >= 0
    ? Number(safeOpts.pruneMaxAgeMs)
    : ORPHAN_WORKTREE_MAX_AGE_MS;
  const now = safeOpts.now !== undefined && Number.isFinite(Number(safeOpts.now))
    ? Number(safeOpts.now)
    : Date.now();
  return { maxAgeMs, now };
}

function isTrackedEntryStale(entry, { maxAgeMs = ORPHAN_WORKTREE_MAX_AGE_MS, now = Date.now() } = {}) {
  if (!entry || !entry.id || !entry.worktreePath) return { stale: true, missing: true };
  if (!existsSync(entry.worktreePath)) return { stale: true, missing: true };
  if (!hasOwnerPid(entry)) return { stale: false, missing: false };
  if (isPidAlive(entry.ownerPid, { treatSelfAsAlive: true })) return { stale: false, missing: false };
  const entryTs = resolveEntryTimestampMs(entry);
  if (!Number.isFinite(entryTs)) return { stale: false, missing: false };
  if ((now - entryTs) > maxAgeMs) return { stale: true, missing: false };
  return { stale: false, missing: false };
}

function resolveOrphanWorktreeRepoRoot(dirPath) {
  try {
    const dotGitPath = join(dirPath, '.git');
    if (!existsSync(dotGitPath)) return '';
    const st = lstatSync(dotGitPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return '';
    const content = readFileSync(dotGitPath, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(content);
    if (!m || !m[1]) return '';
    const rawGitDir = m[1].trim();
    const resolvedGitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(dirPath, rawGitDir);
    const parentDir = dirname(resolvedGitDir);
    if (basename(parentDir).toLowerCase() === 'worktrees') {
      const dotGitDir = dirname(parentDir);
      if (basename(dotGitDir).toLowerCase() === '.git') {
        const candidateRepo = dirname(dotGitDir);
        if (candidateRepo && existsSync(candidateRepo)) return candidateRepo;
      } else if (dotGitDir && existsSync(dotGitDir)) {
        return dotGitDir;
      }
    }
  } catch {}
  return '';
}

function removeWorktreeDirSafe(dirPath, repoRoot = '') {
  if (!dirPath) return true;
  if (repoRoot && existsSync(repoRoot) && !basename(repoRoot).toLowerCase().endsWith('.git')) {
    try {
      runGit(['worktree', 'remove', '--force', dirPath], repoRoot, 8000);
    } catch {}
  }
  if (existsSync(dirPath)) {
    if (!removePathWithRetry(dirPath, { recursive: true })) {
      try {
        rmSync(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
      } catch {}
    }
  }
  return !existsSync(dirPath);
}

function pruneGitWorktreesSafe(repoOrGitDir) {
  if (!repoOrGitDir || !existsSync(repoOrGitDir)) return;
  try {
    const base = basename(repoOrGitDir).toLowerCase();
    if (base === '.git' || base.endsWith('.git') || existsSync(join(repoOrGitDir, 'HEAD'))) {
      runGit(['--git-dir', repoOrGitDir, 'worktree', 'prune'], repoOrGitDir, 4000);
    } else {
      runGit(['worktree', 'prune'], repoOrGitDir, 4000);
    }
  } catch {}
}

function hasStaleUnindexedOrphanDir(paths, trackedEntries = [], { maxAgeMs = ORPHAN_WORKTREE_MAX_AGE_MS, now = Date.now() } = {}) {
  if (!paths?.worktreesDir || !existsSync(paths.worktreesDir)) return false;
  const trackedNames = new Set();
  const trackedPaths = new Set();
  for (const item of trackedEntries) {
    if (item?.id) trackedNames.add(normWorktreeName(item.id));
    if (item?.worktreePath) {
      trackedPaths.add(normWsKey(item.worktreePath));
      trackedNames.add(normWorktreeName(basename(item.worktreePath)));
    }
  }
  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(paths.worktreesDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const dirent of dirEntries) {
    const name = dirent?.name || '';
    if (!validateSafeWorktreeId(name)) continue;
    const dirPath = join(paths.worktreesDir, name);
    if (trackedNames.has(normWorktreeName(name)) || trackedPaths.has(normWsKey(dirPath))) continue;
    try {
      const st = lstatSync(dirPath);
      if (st.isDirectory() && !st.isSymbolicLink() && Number.isFinite(st.mtimeMs) && (now - st.mtimeMs) > maxAgeMs) {
        return true;
      }
    } catch {}
  }
  return false;
}

function pruneOrphanedWorktrees(
  paths,
  {
    maxAgeMs = ORPHAN_WORKTREE_MAX_AGE_MS,
    now = Date.now(),
    excludeIds = null,
    lockMaxWaitMs = 12000,
  } = {}
) {
  const safeMaxAgeMs = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0
    ? Number(maxAgeMs)
    : ORPHAN_WORKTREE_MAX_AGE_MS;
  const safeNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const excluded = excludeIds instanceof Set ? excludeIds : new Set();
  const result = {
    ok: true,
    prunedEntries: [],
    prunedOrphanDirs: [],
    entries: null,
  };

  const reposToPrune = new Set();
  let trackedEntries = [];

  if (existsSync(paths.indexFile)) {
    try {
      withFileLockSync(paths.indexFile, () => {
        const latest = loadIndex(paths.indexFile, { throwOnIoError: true });
        const kept = [];
        let changed = false;

        for (const item of latest) {
          if (!item || !item.id || !item.worktreePath) {
            changed = true;
            continue;
          }
          if (excluded.has(item.id)) {
            kept.push(item);
            continue;
          }
          const check = isTrackedEntryStale(item, { maxAgeMs: safeMaxAgeMs, now: safeNow });
          if (!check.stale) {
            kept.push(item);
            continue;
          }
          if (check.missing) {
            changed = true;
            result.prunedEntries.push(item.id);
            if (item.repoRoot) reposToPrune.add(item.repoRoot);
            continue;
          }
          // Dead ownerPid + age > maxAgeMs with directory still on disk
          const removed = removeWorktreeDirSafe(item.worktreePath, item.repoRoot || '');
          if (item.repoRoot) reposToPrune.add(item.repoRoot);
          if (removed) {
            changed = true;
            result.prunedEntries.push(item.id);
          } else {
            kept.push(item);
          }
        }

        if (changed) {
          atomicWriteJsonSync(paths.indexFile, { entries: kept });
        }
        trackedEntries = kept;
        result.entries = kept;
      }, { maxWaitMs: lockMaxWaitMs });
    } catch {
      // Abort before Phase 2 if locked read failed so tracked dirs are never misclassified as unindexed orphans
      result.ok = false;
      return result;
    }
  }

  if (existsSync(paths.worktreesDir)) {
    const trackedNames = new Set();
    const trackedPaths = new Set();
    for (const id of excluded) {
      trackedNames.add(normWorktreeName(id));
    }
    for (const item of trackedEntries) {
      if (item?.id) trackedNames.add(normWorktreeName(item.id));
      if (item?.worktreePath) {
        trackedPaths.add(normWsKey(item.worktreePath));
        trackedNames.add(normWorktreeName(basename(item.worktreePath)));
      }
    }

    let dirEntries = [];
    try {
      dirEntries = fs.readdirSync(paths.worktreesDir, { withFileTypes: true });
    } catch {
      dirEntries = [];
    }

    for (const dirent of dirEntries) {
      const name = dirent?.name || '';
      if (!validateSafeWorktreeId(name)) continue;
      const dirPath = join(paths.worktreesDir, name);
      if (trackedNames.has(normWorktreeName(name)) || trackedPaths.has(normWsKey(dirPath))) continue;

      try {
        const st = lstatSync(dirPath);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (!Number.isFinite(st.mtimeMs) || (safeNow - st.mtimeMs) <= safeMaxAgeMs) continue;

        const orphanRepo = resolveOrphanWorktreeRepoRoot(dirPath);
        const removed = removeWorktreeDirSafe(dirPath, orphanRepo);
        if (orphanRepo) reposToPrune.add(orphanRepo);
        if (removed) {
          result.prunedOrphanDirs.push(name);
        }
      } catch {}
    }
  }

  for (const repo of reposToPrune) {
    pruneGitWorktreesSafe(repo);
  }

  return result;
}

function findEntryInList(entries = [], safeOpts = {}) {
  const rawId = asStr(safeOpts.id, 80).trim();
  const id = validateSafeWorktreeId(rawId);
  if (rawId && !id) {
    return null;
  }
  const wsFilter = normWsKey(safeOpts.workspaceRoot);
  if (id) {
    return entries.find((e) => e?.id === id) || null;
  }
  if (wsFilter) {
    return entries.find((e) => normWsKey(e?.workspaceRoot) === wsFilter || normWsKey(e?.repoRoot) === wsFilter) || null;
  }
  return null;
}

function findEntry(opts = {}) {
  const safeOpts = asObj(opts);
  const paths = resolvePaths(safeOpts.cacheDir);
  const entries = loadIndex(paths.indexFile);
  return { paths, entries, entry: findEntryInList(entries, safeOpts) };
}

function parseArgvTokens(cmdLine = '') {
  const tokens = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i];
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Создаёт изолированную detached `git worktree` песочницу для текущего репозитория.
 * @param {object} [opts={}]
 * @returns {object}
 */
export function createShadowWorktree(opts = {}) {
  const safeOpts = asObj(opts);
  const isEn = String(safeOpts.lang || '').trim().toLowerCase() === 'en';
  if (safeOpts.state?.shadowWorktreeEnabled === false) {
    return { ok: false, disabled: true, error: isEn ? 'Shadow Worktree is disabled in settings' : 'Shadow Worktree отключён в настройках' };
  }
  const rawWs = asStr(safeOpts.workspaceRoot).trim();
  if (!rawWs || rawWs.startsWith('-') || !existsSync(rawWs)) {
    return { ok: false, error: isEn ? 'Workspace directory not found' : 'Рабочая папка не найдена' };
  }
  const repoRoot = resolveGitRepoRoot(rawWs);
  if (!repoRoot) {
    return { ok: false, error: isEn ? 'Directory is not a Git repository' : 'Папка не является Git-репозиторием' };
  }

  const headRes = runGit(['rev-parse', 'HEAD'], repoRoot, 4000);
  if (!headRes.ok || !headRes.stdout) {
    return { ok: false, error: isEn ? 'Repository has no commits yet (HEAD missing)' : 'В репозитории нет ни одного коммита (HEAD отсутствует)' };
  }

  const paths = resolvePaths(safeOpts.cacheDir);
  ensureStorageDirs(paths);
  const pruneOpts = resolvePruneOptions(safeOpts);

  // Best-effort auto-prune stale worktrees before adding a new one
  try {
    pruneOrphanedWorktrees(paths, pruneOpts);
  } catch {}

  const id = `wt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const wtDir = join(paths.worktreesDir, id);
  const label = asStr(safeOpts.label, 120).replace(/\s+/g, ' ').trim() || (isEn ? `Sandbox ${basename(repoRoot)}` : `Песочница ${basename(repoRoot)}`);

  const cleanupOrphanWorktree = (dir, repo) => {
    removeWorktreeDirSafe(dir, repo);
    pruneGitWorktreesSafe(repo);
  };

  const addRes = runGit(['worktree', 'add', '--detach', wtDir, headRes.stdout], repoRoot, 15000);
  if (!addRes.ok || !existsSync(wtDir)) {
    if (existsSync(wtDir)) cleanupOrphanWorktree(wtDir, repoRoot);
    return { ok: false, error: addRes.stderr || (isEn ? 'Failed to create git worktree' : 'Не удалось создать git worktree') };
  }

  const entry = {
    id,
    label,
    repoRoot,
    workspaceRoot: resolve(rawWs),
    worktreePath: wtDir,
    baseHead: headRes.stdout,
    ownerPid: process.pid,
    createdAt: new Date().toISOString(),
  };

  let evicted = [];
  try {
    withFileLockSync(paths.indexFile, () => {
      const entries = loadIndex(paths.indexFile, { throwOnIoError: true }).filter((e) => e && e.worktreePath && existsSync(e.worktreePath));
      entries.unshift(entry);
      if (entries.length > MAX_WORKTREES) {
        evicted = entries.splice(MAX_WORKTREES);
      }
      atomicWriteJsonSync(paths.indexFile, { entries });
    }, { maxWaitMs: 12000 });
  } catch (lockErr) {
    cleanupOrphanWorktree(wtDir, repoRoot);
    return {
      ok: false,
      error: lockErr?.message || (isEn ? 'Failed to update git worktree index' : 'Не удалось обновить индекс git worktree'),
    };
  }

  for (const old of evicted) {
    removeWorktreeDirSafe(old.worktreePath, old.repoRoot || repoRoot);
  }
  if (evicted.length > 0) {
    const pruneRepos = new Set(evicted.map((old) => old.repoRoot || repoRoot));
    for (const r of pruneRepos) {
      pruneGitWorktreesSafe(r);
    }
  }

  return { ok: true, ...entry };
}

/**
 * Возвращает список активных изолированных Git-песочниц.
 * @param {string} [workspaceRoot='']
 * @param {object} [opts={}]
 * @returns {Array<object>}
 */
export function listShadowWorktrees(workspaceRoot = '', opts = {}) {
  const safeOpts = asObj(opts);
  const paths = resolvePaths(safeOpts.cacheDir);
  const pruneOpts = resolvePruneOptions(safeOpts);
  const wsFilter = normWsKey(workspaceRoot);

  if (!existsSync(paths.indexFile)) {
    try {
      if (hasStaleUnindexedOrphanDir(paths, [], pruneOpts)) {
        pruneOrphanedWorktrees(paths, pruneOpts);
      }
    } catch {}
    return [];
  }

  const raw = loadIndex(paths.indexFile);
  const alive = [];
  let dirty = false;
  for (const item of raw) {
    const check = isTrackedEntryStale(item, pruneOpts);
    if (check.stale) {
      dirty = true;
      continue;
    }
    alive.push(item);
  }

  let effectiveEntries = alive;
  if (dirty || hasStaleUnindexedOrphanDir(paths, raw, pruneOpts)) {
    try {
      const pruneRes = pruneOrphanedWorktrees(paths, pruneOpts);
      if (pruneRes.ok && Array.isArray(pruneRes.entries)) {
        effectiveEntries = pruneRes.entries;
      }
    } catch {}
  }

  if (!wsFilter) return effectiveEntries;
  return effectiveEntries.filter(
    (e) => normWsKey(e.workspaceRoot) === wsFilter || normWsKey(e.repoRoot) === wsFilter
  );
}

function resolveWinExecutable(bin, cwd = '') {
  if (process.platform !== 'win32' || !bin) return '';
  const hasSep = bin.includes('/') || bin.includes('\\');
  const pathext = String(process.env.PATHEXT || '.EXE;.COM;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim())
    .filter(Boolean);
  const hasKnownExt = /\.[a-z0-9]{1,8}$/i.test(bin);
  const tryCandidate = (cand) => {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) return cand;
    } catch {}
    return '';
  };
  const checkWithExts = (basePath) => {
    if (hasKnownExt) {
      const hit = tryCandidate(basePath);
      if (hit) return hit;
    }
    for (const ext of pathext) {
      const hit = tryCandidate(basePath + ext);
      if (hit) return hit;
    }
    return '';
  };
  if (hasSep) {
    const abs = isAbsolute(bin) ? resolve(bin) : resolve(cwd || process.cwd(), bin);
    return checkWithExts(abs);
  }
  const pathDirs = [
    dirname(process.execPath),
    ...String(process.env.PATH || '')
      .split(';')
      .map((d) => d.trim().replace(/^"+|"+$/g, '').trim())
      .filter(Boolean),
  ];
  for (const dir of pathDirs) {
    const hit = checkWithExts(join(dir, bin));
    if (hit) return hit;
  }
  return '';
}

function unquoteGitPorcelainPath(raw = '') {
  const s = String(raw || '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return s;
}

function splitGitRenamePaths(rest = '') {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i <= rest.length - 4; i++) {
    const ch = rest[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuotes && ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && rest.slice(i, i + 4) === ' -> ') {
      return {
        oldPath: unquoteGitPorcelainPath(rest.slice(0, i)),
        newPath: unquoteGitPorcelainPath(rest.slice(i + 4)),
      };
    }
  }
  return null;
}

/**
 * Запускает команду (тесты/линтер/скрипт) внутри изолированной Git-песочницы без влияния на основной проект.
 * @param {object} [opts={}]
 * @returns {object}
 */
export function runInShadowWorktree(opts = {}) {
  const safeOpts = asObj(opts);
  const isEn = String(safeOpts.lang || '').trim().toLowerCase() === 'en';
  const { entry } = findEntry(safeOpts);
  if (!entry || !existsSync(entry.worktreePath)) {
    return { ok: false, exitCode: 1, stdout: '', stderr: '', error: isEn ? 'Git worktree sandbox not found' : 'Песочница git worktree не найдена' };
  }

  const rawCommandInput = typeof safeOpts.command === 'string' ? safeOpts.command : '';
  const rawArgEntries = Array.isArray(safeOpts.args)
    ? safeOpts.args.filter((a) => a !== null && a !== undefined)
    : [];
  if (/[\r\n\0]/.test(rawCommandInput) || rawArgEntries.some((a) => typeof a === 'string' && /[\r\n\0]/.test(a))) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: '',
      error: isEn ? 'Control characters (CR/LF/NUL) are not allowed in worktree commands' : 'Управляющие символы (CR/LF/NUL) запрещены в командах песочницы',
    };
  }

  const rawCmd = asStr(safeOpts.command, 512).trim();
  const hasExplicitArgs = rawArgEntries.length > 0;
  const explicitArgs = hasExplicitArgs
    ? rawArgEntries.map((a) => asStr(a, 512))
    : [];
  const tokens = hasExplicitArgs ? [rawCmd, ...explicitArgs] : parseArgvTokens(rawCmd);
  if (tokens.length === 0 || !tokens[0]) {
    return { ok: false, exitCode: 1, stdout: '', stderr: '', error: isEn ? 'Command is not specified' : 'Команда не указана' };
  }

  let bin = tokens[0];
  const cmdArgs = tokens.slice(1);
  if (/[\r\n\0]/.test(bin) || cmdArgs.some((a) => /[\r\n\0]/.test(a))) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: '',
      error: isEn ? 'Control characters (CR/LF/NUL) are not allowed in worktree commands' : 'Управляющие символы (CR/LF/NUL) запрещены в командах песочницы',
    };
  }

  const quoteTokenForSecurity = (tok) => {
    const s = String(tok ?? '');
    if (!s) return '""';
    if (/[\s"'`;|&<>()$^%]/.test(s)) {
      return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return s;
  };
  const fullCmdStr = tokens.map(quoteTokenForSecurity).join(' ');
  const sec = checkCommandSecurity(fullCmdStr, entry.worktreePath);
  if (sec && sec.allowed === false) {
    return { ok: false, exitCode: 1, stdout: '', stderr: '', error: sec.reason || (isEn ? 'Command blocked by Security Guard' : 'Команда заблокирована Security Guard') };
  }
  if (!hasExplicitArgs && rawCmd) {
    const rawSec = checkCommandSecurity(rawCmd, entry.worktreePath);
    if (rawSec && rawSec.allowed === false) {
      return { ok: false, exitCode: 1, stdout: '', stderr: '', error: rawSec.reason || (isEn ? 'Command blocked by Security Guard' : 'Команда заблокирована Security Guard') };
    }
  }
  for (const arg of explicitArgs) {
    const argSec = checkCommandSecurity(arg, entry.worktreePath);
    if (argSec && argSec.allowed === false) {
      return { ok: false, exitCode: 1, stdout: '', stderr: '', error: argSec.reason || (isEn ? 'Command argument blocked by Security Guard' : 'Аргумент команды заблокирован Security Guard') };
    }
  }

  if (/^node(?:\.exe)?$/i.test(bin)) {
    bin = process.execPath;
  }

  const timeoutMs = Number.isFinite(Number(safeOpts.timeoutMs))
    ? Math.max(500, Math.min(120_000, Math.round(Number(safeOpts.timeoutMs))))
    : 30_000;

  let spawnBin = bin;
  let spawnArgs = cmdArgs;
  let useWinComSpec = false;

  if (process.platform === 'win32' && bin !== process.execPath) {
    const resolvedExe = resolveWinExecutable(bin, entry.worktreePath);
    if (resolvedExe && /\.(?:exe|com)$/i.test(resolvedExe)) {
      spawnBin = resolvedExe;
      spawnArgs = cmdArgs;
    } else if (/\.(?:exe|com)$/i.test(bin)) {
      spawnBin = bin;
      spawnArgs = cmdArgs;
    } else {
      const cmdTarget = resolvedExe || bin;
      const unsafeCmdMeta = /[&|<>^%\r\n"!]|\\$/;
      if (unsafeCmdMeta.test(cmdTarget) || cmdArgs.some((a) => unsafeCmdMeta.test(String(a)))) {
        return {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: '',
          error: isEn
            ? 'Shell metacharacters or trailing backslashes are blocked for batch/cmd execution on Windows'
            : 'Метасимволы shell и хвостовой обратный слэш запрещены при запуске batch/cmd на Windows',
        };
      }
      useWinComSpec = true;
      spawnBin = process.env.ComSpec || 'cmd.exe';
      spawnArgs = ['/d', '/s', '/c', `"${[cmdTarget, ...cmdArgs].map((a) => `"${String(a)}"`).join(' ')}"`];
    }
  }

  const res = spawnSync(spawnBin, spawnArgs, {
    cwd: entry.worktreePath,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    shell: false,
    windowsVerbatimArguments: useWinComSpec,
  });

  const exitCode = Number.isInteger(res.status) ? res.status : 1;
  const rawOut = String(res.stdout || '');
  const rawErr = String(res.stderr || res.error?.message || (res.signal ? `Terminated by signal ${res.signal}` : ''));
  const stdoutRes = rawOut
    ? maskTerminalOutput(rawOut, exitCode, { workspaceRoot: entry.worktreePath, enableCcr: false })
    : null;
  const stderrRes = rawErr
    ? maskTerminalOutput(rawErr, exitCode || 1, { workspaceRoot: entry.worktreePath, enableCcr: false })
    : null;
  const stdout = typeof stdoutRes === 'string' ? stdoutRes.slice(0, 4000) : String(stdoutRes?.masked || '').slice(0, 4000);
  const stderr = typeof stderrRes === 'string' ? stderrRes.slice(0, 4000) : String(stderrRes?.masked || '').slice(0, 4000);
  return {
    ok: exitCode === 0 && !res.error && !res.signal,
    id: entry.id,
    exitCode,
    ...(res.signal ? { signal: res.signal } : {}),
    stdout,
    stderr,
  };
}

function computeDiffForEntry(entry, isEn) {
  if (!entry || !existsSync(entry.worktreePath)) {
    return { ok: false, error: isEn ? 'Git worktree sandbox not found' : 'Песочница git worktree не найдена', changedFiles: [] };
  }

  const statusRes = runGit(['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], entry.worktreePath, 6000, { trimOutput: false });
  if (!statusRes.ok) {
    return { ok: false, error: statusRes.stderr || (isEn ? 'Failed to inspect sandbox status' : 'Не удалось получить статус песочницы'), changedFiles: [] };
  }

  const rawChangedFiles = [];
  const lines = statusRes.stdout ? statusRes.stdout.split(/\r?\n/) : [];
  for (const rawLine of lines) {
    if (!rawLine || rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    const rawRest = rawLine.slice(3).trim();
    const isRename = code[0] === 'R' || code[1] === 'R';
    const isCopy = code[0] === 'C' || code[1] === 'C';
    if ((isRename || isCopy) && rawRest.includes(' -> ')) {
      const pair = splitGitRenamePaths(rawRest);
      if (pair) {
        const oldSafe = validateSafeRelPath(pair.oldPath);
        const newSafe = validateSafeRelPath(pair.newPath);
        if (code[1] === 'D') {
          if (isRename && oldSafe) {
            rawChangedFiles.push({ path: oldSafe, status: 'deleted' });
          }
          continue;
        }
        if (isRename && oldSafe && newSafe && oldSafe !== newSafe) {
          rawChangedFiles.push({ path: oldSafe, status: 'deleted' });
          rawChangedFiles.push({ path: newSafe, status: 'created' });
          continue;
        }
        if (isCopy && newSafe) {
          rawChangedFiles.push({ path: newSafe, status: 'created' });
          continue;
        }
        if (newSafe) {
          rawChangedFiles.push({ path: newSafe, status: 'modified' });
          continue;
        }
      }
    }
    const rel = unquoteGitPorcelainPath(rawRest);
    const safeRel = validateSafeRelPath(rel);
    if (!safeRel) continue;
    const isDeleted = code.includes('D');
    const isAdded = code.includes('?') || code.includes('A') || isCopy;
    rawChangedFiles.push({
      path: safeRel,
      status: isDeleted ? 'deleted' : (isAdded ? 'created' : 'modified'),
    });
  }

  // Deduplicate colliding paths so live status ('created'/'modified') wins over 'deleted',
  // while preserving both entries when casing differs on Windows (case-only rename Foo.mjs -> foo.mjs).
  const byCanonKey = new Map();
  for (const item of rawChangedFiles) {
    const key = process.platform === 'win32' ? item.path.toLowerCase() : item.path;
    let slot = byCanonKey.get(key);
    if (!slot) {
      slot = { deleted: null, live: null };
      byCanonKey.set(key, slot);
    }
    if (item.status === 'deleted') {
      slot.deleted = item;
    } else {
      slot.live = slot.live && slot.live.status === 'created'
        ? { path: item.path, status: 'created' }
        : item;
    }
  }
  const changedFiles = [];
  for (const slot of byCanonKey.values()) {
    if (slot.deleted && slot.live) {
      if (slot.deleted.path !== slot.live.path) {
        changedFiles.push(slot.deleted);
      }
      changedFiles.push(slot.live);
    } else if (slot.deleted) {
      changedFiles.push(slot.deleted);
    } else if (slot.live) {
      changedFiles.push(slot.live);
    }
  }

  const statRes = runGit(['-c', 'core.quotepath=false', 'diff', '--stat', 'HEAD'], entry.worktreePath, 6000);
  const diffRes = runGit(['-c', 'core.quotepath=false', 'diff', 'HEAD'], entry.worktreePath, 8000);

  return {
    ok: true,
    id: entry.id,
    label: entry.label,
    worktreePath: entry.worktreePath,
    changedFiles,
    diffStat: String(statRes.stdout || '').trim(),
    diffText: String(diffRes.stdout || '').slice(0, 24_000),
  };
}

/**
 * Возвращает список изменённых файлов и diff внутри изолированной песочницы.
 * @param {object} [opts={}]
 * @returns {object}
 */
export function getShadowWorktreeDiff(opts = {}) {
  const safeOpts = asObj(opts);
  const isEn = String(safeOpts.lang || '').trim().toLowerCase() === 'en';
  const { entry } = findEntry(safeOpts);
  return computeDiffForEntry(entry, isEn);
}

function isPathInsideRealBase(realBase, candidate) {
  const r = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
  const t = process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate);
  const rel = relative(r, t);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resolveRealParentSafe(absPath) {
  let cur = dirname(absPath);
  for (let d = 0; d < 64; d++) {
    if (existsSync(cur)) {
      try {
        return realpathSync(cur);
      } catch {
        return '';
      }
    }
    const p = dirname(cur);
    if (!p || p === cur) break;
    cur = p;
  }
  return '';
}

function discardEntryLocked(paths, entry, isEn) {
  if (entry.repoRoot && existsSync(entry.repoRoot)) {
    runGit(['worktree', 'remove', '--force', entry.worktreePath], entry.repoRoot, 8000);
    runGit(['worktree', 'prune'], entry.repoRoot, 4000);
  }
  let removeError = '';
  if (entry.worktreePath && existsSync(entry.worktreePath)) {
    try {
      rmSync(entry.worktreePath, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch (err) {
      removeError = String(err?.message || err);
    }
  }

  if (entry.worktreePath && existsSync(entry.worktreePath)) {
    return {
      ok: false,
      id: entry.id,
      removed: false,
      error: removeError || (isEn ? 'Failed to delete shadow worktree directory (still exists)' : 'Не удалось удалить каталог песочницы (всё ещё существует)'),
    };
  }

  const next = loadIndex(paths.indexFile, { throwOnIoError: true }).filter((e) => e?.id !== entry.id);
  atomicWriteJsonSync(paths.indexFile, { entries: next });
  return { ok: true, id: entry.id, removed: true };
}

/**
 * Переносит проверенные изменения из песочницы в основной проект с созданием теневого чекпоинта.
 * @param {object} [opts={}]
 * @returns {object}
 */
export function promoteShadowWorktree(opts = {}) {
  const safeOpts = asObj(opts);
  const isEn = String(safeOpts.lang || '').trim().toLowerCase() === 'en';
  const paths = resolvePaths(safeOpts.cacheDir);
  const maxWaitMs = Number.isFinite(Number(safeOpts.maxWaitMs)) && Number(safeOpts.maxWaitMs) > 0
    ? Math.max(20, Math.round(Number(safeOpts.maxWaitMs)))
    : 12000;

  try {
    ensureStorageDirs(paths);

    return withFileLockSync(paths.indexFile, () => {
    const entries = loadIndex(paths.indexFile, { throwOnIoError: true });
    const entry = findEntryInList(entries, safeOpts);
    if (!entry) return { ok: false, error: isEn ? 'Sandbox not found' : 'Песочница не найдена' };

    const diff = computeDiffForEntry(entry, isEn);
    if (!diff.ok) return diff;

    const promotedFiles = [];
    const deletedFiles = [];
    const failedFiles = [];
    const validatedOps = [];
    const promoteTurnId = `wt_promote_${entry.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    let realRepoRoot = resolve(entry.repoRoot);
    try {
      realRepoRoot = realpathSync(entry.repoRoot);
    } catch {}
    let realWorktreeRoot = resolve(entry.worktreePath);
    try {
      realWorktreeRoot = realpathSync(entry.worktreePath);
    } catch {}

    // Pass 1: validate every target & source realpath before mutating repoRoot
    for (const item of diff.changedFiles) {
      const targetAbs = resolve(entry.repoRoot, item.path);
      const srcAbs = resolve(entry.worktreePath, item.path);
      const relToRepo = relative(entry.repoRoot, targetAbs);
      if (!relToRepo || relToRepo.startsWith('..') || isAbsolute(relToRepo)) continue;

      const realParent = resolveRealParentSafe(targetAbs);
      if (!realParent || !isPathInsideRealBase(realRepoRoot, realParent)) {
        failedFiles.push({ path: item.path, error: 'Target parent resolves outside repository root' });
        continue;
      }

      let targetLst = null;
      try {
        targetLst = lstatSync(targetAbs);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          failedFiles.push({ path: item.path, error: String(err?.message || err) });
          continue;
        }
      }
      const targetIsDir = Boolean(targetLst && targetLst.isDirectory());
      if (targetLst && targetLst.isSymbolicLink() && item.status !== 'deleted') {
        failedFiles.push({ path: item.path, error: 'Refusing to overwrite symlink target in repository' });
        continue;
      }

      if (item.status !== 'deleted') {
        const relToWt = relative(entry.worktreePath, srcAbs);
        if (!relToWt || relToWt.startsWith('..') || isAbsolute(relToWt)) {
          failedFiles.push({ path: item.path, error: 'Source path escapes worktree root' });
          continue;
        }
        const realSrcParent = resolveRealParentSafe(srcAbs);
        if (!realSrcParent || !isPathInsideRealBase(realWorktreeRoot, realSrcParent)) {
          failedFiles.push({ path: item.path, error: 'Source parent resolves outside shadow worktree root' });
          continue;
        }
        let srcLst = null;
        try {
          srcLst = lstatSync(srcAbs);
        } catch {
          srcLst = null;
        }
        if (!srcLst) {
          failedFiles.push({ path: item.path, error: 'Source file missing in worktree' });
          continue;
        }
        if (srcLst.isSymbolicLink()) {
          failedFiles.push({ path: item.path, error: 'Symlinks inside shadow worktree cannot be promoted' });
          continue;
        }
        if (!srcLst.isFile()) {
          failedFiles.push({ path: item.path, error: 'Source entry in worktree is not a regular file' });
          continue;
        }
        let realSrc = '';
        try {
          realSrc = realpathSync(srcAbs);
        } catch {
          realSrc = '';
        }
        if (!realSrc || !isPathInsideRealBase(realWorktreeRoot, realSrc)) {
          failedFiles.push({ path: item.path, error: 'Source realpath resolves outside shadow worktree root' });
          continue;
        }
      }

      validatedOps.push({ item, targetAbs, srcAbs, targetLst, targetIsDir });
    }

    if (failedFiles.length > 0) {
      return {
        ok: false,
        id: entry.id,
        turnId: promoteTurnId,
        promotedFiles: [],
        deletedFiles: [],
        failedFiles,
        count: 0,
        cleanedUp: false,
        rolledBack: true,
        error: isEn
          ? `Failed to validate ${failedFiles.length} file(s); no changes written`
          : `Ошибка валидации файлов (${failedFiles.length}); изменения не применены`,
      };
    }

    const computeFileSha256Safe = (filePath, maxBytes = 2 * 1024 * 1024) => {
      try {
        const st = lstatSync(filePath);
        if (!st.isFile() || st.size > maxBytes) return null;
        return createHash('sha256').update(readFileSync(filePath)).digest('hex');
      } catch {
        return null;
      }
    };

    const orderedOps = [
      ...validatedOps.filter((op) => op.item.status === 'deleted'),
      ...validatedOps.filter((op) => op.item.status !== 'deleted'),
    ];

    // Pass 1b: create shadow checkpoints fail-closed before touching repoRoot
    for (const op of orderedOps) {
      if (op.targetIsDir) continue;
      if (op.targetLst && op.targetLst.isFile()) {
        op.preSha256 = computeFileSha256Safe(op.targetAbs);
      }
      let cp = null;
      let cpError = '';
      try {
        cp = createShadowCheckpoint({
          filePath: op.targetAbs,
          workspaceRoot: entry.repoRoot,
          toolName: 'worktree_promote',
          turnId: promoteTurnId,
          turnLabel: isEn ? `Apply sandbox: ${entry.label}` : `Применение песочницы: ${entry.label}`,
        });
      } catch (err) {
        cpError = String(err?.message || err);
      }
      if (!cp) {
        failedFiles.push({
          path: op.item.path,
          error: cpError || 'Failed to create shadow backup checkpoint before promote',
        });
      } else {
        op.checkpoint = cp;
      }
    }

    if (failedFiles.length > 0) {
      return {
        ok: false,
        id: entry.id,
        turnId: promoteTurnId,
        promotedFiles: [],
        deletedFiles: [],
        failedFiles,
        count: 0,
        cleanedUp: false,
        rolledBack: true,
        error: isEn
          ? `Failed to snapshot ${failedFiles.length} file(s) before promote; no changes written`
          : `Не удалось создать теневой снимок файлов (${failedFiles.length}); изменения не применены`,
      };
    }

    // Pass 2: apply validated mutations (pure deletions strictly before creations/modifications)
    const attemptedPaths = new Set();
    const attemptedOps = [];
    for (const op of orderedOps) {
      const { item, targetAbs, srcAbs, targetLst } = op;
      if (item.status === 'deleted') {
        if (!targetLst) continue;
        attemptedPaths.add(item.path);
        attemptedOps.push(op);
        try {
          fs.unlinkSync(targetAbs);
          deletedFiles.push(item.path);
        } catch (err) {
          failedFiles.push({ path: item.path, error: String(err?.message || err) });
          break;
        }
      } else {
        attemptedPaths.add(item.path);
        attemptedOps.push(op);
        try {
          fs.mkdirSync(dirname(targetAbs), { recursive: true });
          fs.copyFileSync(srcAbs, targetAbs);
          promotedFiles.push(item.path);
        } catch (err) {
          failedFiles.push({ path: item.path, error: String(err?.message || err) });
          break;
        }
      }
    }

    if (failedFiles.length > 0) {
      const rollbackErrors = [];
      if (attemptedPaths.size > 0) {
        const seenCpIds = new Set();
        for (let i = attemptedOps.length - 1; i >= 0; i--) {
          const op = attemptedOps[i];
          const cp = op.checkpoint;
          if (!cp || !cp.id) continue;
          if (op.item.status !== 'deleted' && cp.filePath && op.targetAbs !== cp.filePath) {
            try {
              if (existsSync(op.targetAbs)) fs.unlinkSync(op.targetAbs);
            } catch {}
          }
          if (seenCpIds.has(cp.id)) continue;
          seenCpIds.add(cp.id);

          // Skip writing onto an unmodified failed target (e.g. read-only EACCES on op itself)
          const wasUnmodified = cp.existed
            ? Boolean(op.preSha256 && computeFileSha256Safe(op.targetAbs) === op.preSha256)
            : !existsSync(op.targetAbs);
          if (wasUnmodified && !promotedFiles.includes(op.item.path) && !deletedFiles.includes(op.item.path)) {
            continue;
          }

          let rbRes = null;
          try {
            rbRes = rollbackCheckpoint(cp.id, entry.repoRoot, { lang: safeOpts.lang });
          } catch (rbErr) {
            rbRes = { ok: false, error: String(rbErr?.message || rbErr) };
          }
          if (!rbRes || !rbRes.ok) {
            const intactNow = cp.existed
              ? Boolean(op.preSha256 && computeFileSha256Safe(op.targetAbs) === op.preSha256)
              : !existsSync(op.targetAbs);
            if (!intactNow) {
              rollbackErrors.push(`${op.item.path}: ${String(rbRes?.error || 'Rollback failed')}`);
            }
          }
        }
      }
      const rolledBack = rollbackErrors.length === 0;
      const rollbackError = rolledBack
        ? ''
        : (rollbackErrors.join('; ') || (isEn ? 'Rollback failed' : 'Ошибка отката'));
      return {
        ok: false,
        id: entry.id,
        turnId: promoteTurnId,
        promotedFiles: [],
        deletedFiles: [],
        failedFiles,
        count: 0,
        cleanedUp: false,
        rolledBack,
        ...(rollbackError ? { rollbackError } : {}),
        error: rolledBack
          ? (isEn
              ? `Failed to promote ${failedFiles.length} file(s); changes rolled back`
              : `Не удалось перенести файлов: ${failedFiles.length}; изменения откачены`)
          : (isEn
              ? `Failed to promote ${failedFiles.length} file(s); rollback incomplete: ${rollbackError}`
              : `Не удалось перенести файлов: ${failedFiles.length}; неполный откат: ${rollbackError}`),
      };
    }

    const cleanup = safeOpts.cleanup !== false;
    let cleanupRes = { ok: true };
    if (cleanup) {
      cleanupRes = discardEntryLocked(paths, entry, isEn);
    }

      return {
        ok: true,
        id: entry.id,
        turnId: promoteTurnId,
        promotedFiles,
        deletedFiles,
        count: promotedFiles.length + deletedFiles.length,
        cleanedUp: cleanup ? Boolean(cleanupRes?.ok) : false,
        ...(cleanup && !cleanupRes?.ok ? { cleanupError: cleanupRes?.error || 'Cleanup failed' } : {}),
      };
    }, { maxWaitMs });
  } catch (err) {
    return {
      ok: false,
      error: err?.message || (isEn ? 'Failed to promote git worktree sandbox' : 'Не удалось применить изменения из песочницы git worktree'),
    };
  }
}

/**
 * Удаляет изолированную песочницу `git worktree` без внесения изменений в основной проект.
 * @param {object} [opts={}]
 * @returns {object}
 */
export function discardShadowWorktree(opts = {}) {
  const safeOpts = asObj(opts);
  const isEn = String(safeOpts.lang || '').trim().toLowerCase() === 'en';
  const paths = resolvePaths(safeOpts.cacheDir);
  const maxWaitMs = Number.isFinite(Number(safeOpts.maxWaitMs)) && Number(safeOpts.maxWaitMs) > 0
    ? Math.max(20, Math.round(Number(safeOpts.maxWaitMs)))
    : 12000;

  try {
    if (!existsSync(paths.indexFile)) {
      return { ok: false, error: isEn ? 'Git worktree sandbox not found' : 'Песочница git worktree не найдена' };
    }

    return withFileLockSync(paths.indexFile, () => {
      const entries = loadIndex(paths.indexFile, { throwOnIoError: true });
      const entry = findEntryInList(entries, safeOpts);
      if (!entry) {
        return { ok: false, error: isEn ? 'Git worktree sandbox not found' : 'Песочница git worktree не найдена' };
      }
      return discardEntryLocked(paths, entry, isEn);
    }, { maxWaitMs });
  } catch (err) {
    return {
      ok: false,
      error: err?.message || (isEn ? 'Failed to discard git worktree sandbox' : 'Не удалось удалить песочницу git worktree'),
    };
  }
}
