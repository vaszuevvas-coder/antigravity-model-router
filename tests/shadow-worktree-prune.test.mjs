import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isPidAlive } from '../core/cache-dir.mjs';
import * as shadowWorktree from '../core/shadow-worktree.mjs';
import {
  cleanupStaleReleaseDistDirs,
  makeTempDir,
  registerSuiteLifecycle,
} from './helpers/router-test-env.mjs';

const {
  createShadowWorktree,
  discardShadowWorktree,
  listShadowWorktrees,
} = shadowWorktree;

registerSuiteLifecycle(test);

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, windowsHide: true, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true, stdio: 'ignore' });
}

function allocateDeadPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
    windowsHide: true,
    stdio: 'ignore',
    timeout: 5000,
  });
  if (Number.isInteger(child.pid) && child.pid > 0 && !isPidAlive(child.pid)) {
    return child.pid;
  }
  for (let cand = 999999; cand >= 500000; cand -= 137) {
    if (!isPidAlive(cand)) return cand;
  }
  throw new Error('Could not allocate a dead PID for test');
}

function setDirMtime(dirPath, mtimeMs) {
  const dt = new Date(mtimeMs);
  fs.utimesSync(dirPath, dt, dt);
}

test('shadow-worktree preserves exact 6 public exports and records ownerPid on creation', () => {
  const exportKeys = Object.keys(shadowWorktree).sort();
  assert.equal(exportKeys.length, 6);
  assert.deepEqual(exportKeys, [
    'createShadowWorktree',
    'discardShadowWorktree',
    'getShadowWorktreeDiff',
    'listShadowWorktrees',
    'promoteShadowWorktree',
    'runInShadowWorktree',
  ]);

  const tmpRoot = makeTempDir('amr-wt-owner-');
  const repoDir = path.join(tmpRoot, 'repo');
  const cacheDir = path.join(tmpRoot, 'cache');
  initGitRepo(repoDir);

  const wt = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'owner-check', lang: 'en' });
  assert.equal(wt.ok, true, wt.error);
  assert.equal(wt.ownerPid, process.pid);

  const indexFile = path.join(cacheDir, 'shadow-worktrees.json');
  const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const saved = raw.entries.find((e) => e.id === wt.id);
  assert.ok(saved, 'created worktree must be persisted in index');
  assert.equal(saved.ownerPid, process.pid);

  const disc = discardShadowWorktree({ id: wt.id, cacheDir, lang: 'en' });
  assert.equal(disc.ok, true);
});

test('listShadowWorktrees prunes dead PID >7d, preserves alive PID >7d and dead PID <7d, and handles unindexed orphans', () => {
  const tmpRoot = makeTempDir('amr-wt-prune-');
  const repoDir = path.join(tmpRoot, 'repo');
  const cacheDir = path.join(tmpRoot, 'cache');
  initGitRepo(repoDir);

  const deadPid = allocateDeadPid();
  assert.equal(isPidAlive(deadPid), false, 'deadPid must not be alive');
  assert.equal(isPidAlive(process.pid, { treatSelfAsAlive: true }), true, 'current PID must be alive');

  const wtDeadOld = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'dead-old', lang: 'en' });
  const wtAliveOld = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'alive-old', lang: 'en' });
  const wtDeadFresh = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'dead-fresh', lang: 'en' });
  const wtDeadRecentUpdate = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'dead-recent-upd', lang: 'en' });
  const wtDeadMtimeFallback = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'dead-mtime-fallback', lang: 'en' });

  for (const w of [wtDeadOld, wtAliveOld, wtDeadFresh, wtDeadRecentUpdate, wtDeadMtimeFallback]) {
    assert.equal(w.ok, true, w.error);
  }

  const now = Date.now();
  const tenDaysAgo = now - (10 * DAY_MS);
  const threeDaysAgo = now - (3 * DAY_MS);

  const indexFile = path.join(cacheDir, 'shadow-worktrees.json');
  const indexData = JSON.parse(fs.readFileSync(indexFile, 'utf8'));

  for (const entry of indexData.entries) {
    if (entry.id === wtDeadOld.id) {
      entry.ownerPid = deadPid;
      entry.createdAt = new Date(tenDaysAgo).toISOString();
    } else if (entry.id === wtAliveOld.id) {
      entry.ownerPid = process.pid;
      entry.createdAt = new Date(tenDaysAgo).toISOString();
    } else if (entry.id === wtDeadFresh.id) {
      entry.ownerPid = deadPid;
      entry.createdAt = new Date(threeDaysAgo).toISOString();
    } else if (entry.id === wtDeadRecentUpdate.id) {
      entry.ownerPid = deadPid;
      entry.createdAt = new Date(tenDaysAgo).toISOString();
      entry.updatedAt = new Date(threeDaysAgo).toISOString();
    } else if (entry.id === wtDeadMtimeFallback.id) {
      entry.ownerPid = deadPid;
      delete entry.createdAt;
      delete entry.updatedAt;
      setDirMtime(entry.worktreePath, tenDaysAgo);
    }
  }
  fs.writeFileSync(indexFile, JSON.stringify(indexData, null, 2), 'utf8');

  // Create unindexed orphan directories in worktreesDir
  const worktreesDir = path.join(cacheDir, 'worktrees');
  const orphanPlainOld = path.join(worktreesDir, 'wt_orphan_plain_old');
  fs.mkdirSync(orphanPlainOld, { recursive: true });
  fs.writeFileSync(path.join(orphanPlainOld, 'leftover.txt'), 'stale\n', 'utf8');
  setDirMtime(orphanPlainOld, tenDaysAgo);

  const orphanGitOld = path.join(worktreesDir, 'wt_orphan_git_old');
  execFileSync('git', ['worktree', 'add', '--detach', orphanGitOld, 'HEAD'], { cwd: repoDir, windowsHide: true, stdio: 'ignore' });
  setDirMtime(orphanGitOld, tenDaysAgo);

  const orphanFresh = path.join(worktreesDir, 'wt_orphan_fresh');
  fs.mkdirSync(orphanFresh, { recursive: true });
  fs.writeFileSync(path.join(orphanFresh, 'fresh.txt'), 'keep\n', 'utf8');
  setDirMtime(orphanFresh, threeDaysAgo);

  const nonWtDirOld = path.join(worktreesDir, 'custom_notes_dir');
  fs.mkdirSync(nonWtDirOld, { recursive: true });
  setDirMtime(nonWtDirOld, tenDaysAgo);

  const listed = listShadowWorktrees(repoDir, { cacheDir });
  const listedIds = new Set(listed.map((e) => e.id));

  // Dead PID + >7d entries MUST be pruned from list, index, and disk
  assert.equal(listedIds.has(wtDeadOld.id), false, 'dead PID + >7d must be pruned from list');
  assert.equal(fs.existsSync(wtDeadOld.worktreePath), false, 'dead PID + >7d directory must be deleted');
  assert.equal(listedIds.has(wtDeadMtimeFallback.id), false, 'dead PID + mtime >7d fallback must be pruned');
  assert.equal(fs.existsSync(wtDeadMtimeFallback.worktreePath), false, 'dead PID + mtime >7d directory must be deleted');

  // Alive PID + >7d MUST NOT be pruned
  assert.equal(listedIds.has(wtAliveOld.id), true, 'alive PID + >7d must NOT be pruned');
  assert.equal(fs.existsSync(wtAliveOld.worktreePath), true, 'alive PID + >7d directory must stay on disk');

  // Dead PID + <7d (or recent updatedAt) MUST NOT be pruned
  assert.equal(listedIds.has(wtDeadFresh.id), true, 'dead PID + <7d must NOT be pruned');
  assert.equal(fs.existsSync(wtDeadFresh.worktreePath), true, 'dead PID + <7d directory must stay on disk');
  assert.equal(listedIds.has(wtDeadRecentUpdate.id), true, 'dead PID + recent updatedAt must NOT be pruned');
  assert.equal(fs.existsSync(wtDeadRecentUpdate.worktreePath), true, 'dead PID + recent updatedAt dir must stay');

  // Unindexed orphan wt_* dirs: >7d pruned, <7d preserved, non-wt_* preserved
  assert.equal(fs.existsSync(orphanPlainOld), false, 'unindexed orphan wt_* dir >7d must be deleted');
  assert.equal(fs.existsSync(orphanGitOld), false, 'unindexed git-linked orphan wt_* dir >7d must be deleted');
  assert.equal(fs.existsSync(orphanFresh), true, 'fresh unindexed wt_* dir <7d must NOT be deleted');
  assert.equal(fs.existsSync(nonWtDirOld), true, 'non-wt_* directory must NOT be deleted');

  // Verify persisted index matches
  const afterDisk = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const diskIds = new Set(afterDisk.entries.map((e) => e.id));
  assert.deepEqual(diskIds, new Set([wtAliveOld.id, wtDeadFresh.id, wtDeadRecentUpdate.id]));

  // Verify git worktree admin metadata was pruned for removed worktrees
  const gitWtList = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(gitWtList.includes(wtDeadOld.id), false, 'pruned tracked worktree should be gone from git worktree list');
  assert.equal(gitWtList.includes('wt_orphan_git_old'), false, 'pruned orphan git worktree should be gone from git worktree list');

  // Cleanup remaining live worktrees
  for (const id of [wtAliveOld.id, wtDeadFresh.id, wtDeadRecentUpdate.id]) {
    assert.equal(discardShadowWorktree({ id, cacheDir, lang: 'en' }).ok, true);
  }
});

test('listShadowWorktrees prunes unindexed >7d orphan even when shadow-worktrees.json does not exist', () => {
  const tmpRoot = makeTempDir('amr-wt-noindex-');
  const cacheDir = path.join(tmpRoot, 'cache');
  const worktreesDir = path.join(cacheDir, 'worktrees');
  const oldOrphan = path.join(worktreesDir, 'wt_orphan_no_index_old');
  const freshOrphan = path.join(worktreesDir, 'wt_orphan_no_index_fresh');

  fs.mkdirSync(oldOrphan, { recursive: true });
  fs.mkdirSync(freshOrphan, { recursive: true });

  const now = Date.now();
  setDirMtime(oldOrphan, now - (SEVEN_DAYS_MS + 60_000));
  setDirMtime(freshOrphan, now - (SEVEN_DAYS_MS - 60_000));

  const listed = listShadowWorktrees('', { cacheDir, now });
  assert.deepEqual(listed, []);
  assert.equal(fs.existsSync(oldOrphan), false, 'unindexed orphan >7d must be pruned without indexFile');
  assert.equal(fs.existsSync(freshOrphan), true, 'fresh orphan <7d must remain without indexFile');
});

test('createShadowWorktree auto-prunes stale dead-PID entry and stale unindexed orphan', () => {
  const tmpRoot = makeTempDir('amr-wt-create-prune-');
  const repoDir = path.join(tmpRoot, 'repo');
  const cacheDir = path.join(tmpRoot, 'cache');
  initGitRepo(repoDir);

  const deadPid = allocateDeadPid();
  const wtStale = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'stale', lang: 'en' });
  assert.equal(wtStale.ok, true, wtStale.error);

  const now = Date.now();
  const oldTs = now - (9 * DAY_MS);
  const indexFile = path.join(cacheDir, 'shadow-worktrees.json');
  const indexData = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  indexData.entries[0].ownerPid = deadPid;
  indexData.entries[0].createdAt = new Date(oldTs).toISOString();
  fs.writeFileSync(indexFile, JSON.stringify(indexData, null, 2), 'utf8');

  const orphanOld = path.join(cacheDir, 'worktrees', 'wt_create_orphan_old');
  fs.mkdirSync(orphanOld, { recursive: true });
  setDirMtime(orphanOld, oldTs);

  const wtFresh = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'fresh', lang: 'en' });
  assert.equal(wtFresh.ok, true, wtFresh.error);
  assert.equal(wtFresh.ownerPid, process.pid);

  assert.equal(fs.existsSync(wtStale.worktreePath), false, 'stale tracked worktree must be pruned during createShadowWorktree');
  assert.equal(fs.existsSync(orphanOld), false, 'stale unindexed orphan must be pruned during createShadowWorktree');
  assert.equal(fs.existsSync(wtFresh.worktreePath), true, 'newly created worktree must exist');

  const afterDisk = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.deepEqual(afterDisk.entries.map((e) => e.id), [wtFresh.id]);

  assert.equal(discardShadowWorktree({ id: wtFresh.id, cacheDir, lang: 'en' }).ok, true);
});

test('cleanupStaleReleaseDistDirs sweeps >24h amr-release-dist-* dirs and preserves fresh (<24h) dirs', () => {
  const tmpRoot = makeTempDir('amr-dist-sweep-');
  const fakeTemp = path.join(tmpRoot, 'temp');
  const fakeCache = path.join(tmpRoot, 'cache');
  fs.mkdirSync(fakeTemp, { recursive: true });
  fs.mkdirSync(fakeCache, { recursive: true });

  const now = Date.now();
  const staleTime = now - (25 * 60 * 60 * 1000);
  const freshTime = now - (2 * 60 * 60 * 1000);

  const staleTopTemp = path.join(fakeTemp, 'amr-release-dist-old1');
  const freshTopTemp = path.join(fakeTemp, 'amr-release-dist-fresh1');
  const staleCache = path.join(fakeCache, 'amr-release-dist-old2');
  const nestedParent = path.join(fakeTemp, 'amr-release-parentold');
  const staleNested = path.join(nestedParent, 'amr-release-dist-nested');
  const unrelatedOld = path.join(fakeTemp, 'other-dir-old');

  for (const dir of [staleTopTemp, freshTopTemp, staleCache, staleNested, unrelatedOld]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'payload.txt'), 'x', 'utf8');
  }
  setDirMtime(staleTopTemp, staleTime);
  setDirMtime(freshTopTemp, freshTime);
  setDirMtime(staleCache, staleTime);
  setDirMtime(staleNested, staleTime);
  setDirMtime(nestedParent, staleTime);
  setDirMtime(unrelatedOld, staleTime);

  assert.doesNotThrow(() => {
    cleanupStaleReleaseDistDirs({
      roots: [fakeTemp, fakeCache, path.join(tmpRoot, 'nonexistent-dir')],
      now,
    });
  });

  assert.equal(fs.existsSync(staleTopTemp), false, 'stale >24h amr-release-dist-* in temp must be removed');
  assert.equal(fs.existsSync(staleCache), false, 'stale >24h amr-release-dist-* in .cache must be removed');
  assert.equal(fs.existsSync(staleNested), false, 'stale nested amr-release-dist-* must be removed');
  assert.equal(fs.existsSync(nestedParent), false, 'empty stale parent amr-release-* must be removed');
  assert.equal(fs.existsSync(freshTopTemp), true, 'fresh <24h amr-release-dist-* must NOT be removed');
  assert.equal(fs.existsSync(unrelatedOld), true, 'unrelated old dir must NOT be removed');
});
