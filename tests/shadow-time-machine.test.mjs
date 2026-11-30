import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

registerSuiteLifecycle(test);

import {
  createShadowCheckpoint,
  getTurnDiffSummary,
  listCheckpoints,
  listTurnCheckpoints,
  rollbackCheckpoint,
  rollbackTurn,
} from '../core/shadow-guard.mjs';
import { resolveTunnelCacheDir } from '../core/cache-dir.mjs';
import {
  createShadowWorktree,
  discardShadowWorktree,
  getShadowWorktreeDiff,
  listShadowWorktrees,
  promoteShadowWorktree,
  runInShadowWorktree,
} from '../core/shadow-worktree.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. Turn-Level Time-Machine aggregates multi-file + newly created files and rolls back whole turn cleanly', () => {
  const tmpWs = makeTempDir('amr-tm-ws-');
  const fileA = path.join(tmpWs, 'alpha.mjs');
  const fileB = path.join(tmpWs, 'beta.mjs');
  const fileC = path.join(tmpWs, 'gamma-new.mjs');
  const turnId = `turn_test_${Date.now()}`;

  try {
    fs.writeFileSync(fileA, 'export const a = 1;\nexport const a2 = 2;\n', 'utf8');
    fs.writeFileSync(fileB, 'export const b = 10;\n', 'utf8');

    // Step 1 in turn: edit fileA first time
    const cpA1 = createShadowCheckpoint({
      filePath: fileA,
      workspaceRoot: tmpWs,
      toolName: 'edit_file',
      turnId,
      turnLabel: 'Обновить alpha/beta и создать gamma',
    });
    assert.ok(cpA1 && cpA1.id);
    fs.writeFileSync(fileA, 'export const a = 100;\nexport const a2 = 2;\n', 'utf8');

    // Step 2 in SAME turn: edit fileA second time -> must keep pre-turn baseline a = 1
    const cpA2 = createShadowCheckpoint({
      filePath: fileA,
      workspaceRoot: tmpWs,
      toolName: 'edit_file',
      turnId,
      turnLabel: 'Обновить alpha/beta и создать gamma',
    });
    assert.ok(cpA2 && cpA2.id);
    assert.notEqual(cpA2.id, cpA1.id);
    fs.writeFileSync(fileA, 'export const a = 999;\nexport const a2 = 2;\nexport const extra = 3;\n', 'utf8');

    // Step 3 in SAME turn: edit fileB
    createShadowCheckpoint({
      filePath: fileB,
      workspaceRoot: tmpWs,
      toolName: 'edit_file',
      turnId,
      turnLabel: 'Обновить alpha/beta и создать gamma',
    });
    fs.writeFileSync(fileB, 'export const b = 20;\n', 'utf8');

    // Step 4 in SAME turn: create brand-new fileC (did not exist before turn)
    const cpC = createShadowCheckpoint({
      filePath: fileC,
      workspaceRoot: tmpWs,
      toolName: 'write_file',
      turnId,
      turnLabel: 'Обновить alpha/beta и создать gamma',
    });
    assert.equal(cpC.existed, false);
    fs.writeFileSync(fileC, 'export const gamma = true;\n', 'utf8');

    // Verify Turn grouping and diff summary
    const turns = listTurnCheckpoints(10, tmpWs);
    const myTurn = turns.find((t) => t.turnId === turnId);
    assert.ok(myTurn, 'Turn entry must appear in listTurnCheckpoints');
    assert.equal(myTurn.filesCount, 3);
    assert.equal(myTurn.allRestored, false);

    const diffSummary = getTurnDiffSummary(turnId, tmpWs);
    assert.equal(diffSummary.ok, true);
    assert.equal(diffSummary.files.length, 3);
    const gammaDiff = diffSummary.files.find((f) => f.fileName === 'gamma-new.mjs');
    assert.equal(gammaDiff?.status, 'created');
    assert.ok(diffSummary.totalAdded >= 3);

    // Roll back entire turn atomically
    const rb = rollbackTurn(turnId, tmpWs);
    assert.equal(rb.ok, true);
    assert.equal(rb.count, 3);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'export const a = 1;\nexport const a2 = 2;\n');
    assert.equal(fs.readFileSync(fileB, 'utf8'), 'export const b = 10;\n');
    assert.equal(fs.existsSync(fileC), false, 'Newly created file in turn must be deleted on turn rollback');

    const perFileList = listCheckpoints(10, tmpWs);
    assert.equal(perFileList.length, 4);
    assert.ok(perFileList.every((c) => c.restored === true));

    // Null / fuzz safety checks
    assert.equal(createShadowCheckpoint(null), null);
    assert.equal(rollbackTurn(null, null).ok, false);
    assert.equal(rollbackTurn('__proto__', tmpWs).ok, false);
    assert.equal(getTurnDiffSummary(null, null).ok, false);
    assert.ok(Array.isArray(listTurnCheckpoints(null, null)));
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('2. Shadow Git Worktree creates isolated sandbox, runs tests, promotes verified diff & discards cleanly', () => {
  const tmpRepo = makeTempDir('amr-wt-repo-');
  const tmpCache = makeTempDir('amr-wt-cache-');

  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpRepo, windowsHide: true });

    const calcFile = path.join(tmpRepo, 'calc.mjs');
    fs.writeFileSync(calcFile, 'export function sum(a, b) { return a + b; }\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, windowsHide: true });

    // Create sandbox #1
    const wt1 = createShadowWorktree({ workspaceRoot: tmpRepo, cacheDir: tmpCache, label: 'Тест фикс' });
    assert.equal(wt1.ok, true);
    assert.ok(fs.existsSync(wt1.worktreePath));

    // Modify existing file & create new helper inside sandbox ONLY
    const wtCalc = path.join(wt1.worktreePath, 'calc.mjs');
    const wtExtra = path.join(wt1.worktreePath, 'helper.mjs');
    fs.writeFileSync(wtCalc, 'export function sum(a, b) { return Number(a) + Number(b); }\n', 'utf8');
    fs.writeFileSync(wtExtra, 'export const version = 2;\n', 'utf8');

    // Main repo MUST remain untouched before promote
    assert.equal(fs.readFileSync(calcFile, 'utf8'), 'export function sum(a, b) { return a + b; }\n');
    assert.equal(fs.existsSync(path.join(tmpRepo, 'helper.mjs')), false);

    // Run command in sandbox
    const runRes = runInShadowWorktree({
      id: wt1.id,
      workspaceRoot: tmpRepo,
      cacheDir: tmpCache,
      command: 'node',
      args: ['--input-type=module', '-e', `import { sum } from "./${'calc'}.mjs"; if (sum("2", 3) !== 5) process.exit(1);`],
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.exitCode, 0);

    // Inspect worktree diff
    const diffRes = getShadowWorktreeDiff({ id: wt1.id, workspaceRoot: tmpRepo, cacheDir: tmpCache });
    assert.equal(diffRes.ok, true);
    assert.ok(diffRes.changedFiles.some((f) => f.path === 'calc.mjs' && f.status === 'modified'));
    assert.ok(diffRes.changedFiles.some((f) => f.path === 'helper.mjs' && f.status === 'created'));

    // Promote verified diff to main repo + auto-cleanup
    const prom = promoteShadowWorktree({ id: wt1.id, workspaceRoot: tmpRepo, cacheDir: tmpCache });
    assert.equal(prom.ok, true);
    assert.equal(prom.count, 2);
    assert.equal(fs.readFileSync(calcFile, 'utf8'), 'export function sum(a, b) { return Number(a) + Number(b); }\n');
    assert.equal(fs.existsSync(path.join(tmpRepo, 'helper.mjs')), true);
    assert.equal(listShadowWorktrees(tmpRepo, { cacheDir: tmpCache }).length, 0);

    // Create sandbox #2 and discard without touching main repo
    const wt2 = createShadowWorktree({ workspaceRoot: tmpRepo, cacheDir: tmpCache, label: 'Отменяемый эксперимент' });
    assert.equal(wt2.ok, true);
    fs.writeFileSync(path.join(wt2.worktreePath, 'calc.mjs'), 'BROKEN', 'utf8');
    const disc = discardShadowWorktree({ id: wt2.id, workspaceRoot: tmpRepo, cacheDir: tmpCache });
    assert.equal(disc.ok, true);
    assert.equal(fs.readFileSync(calcFile, 'utf8'), 'export function sum(a, b) { return Number(a) + Number(b); }\n');

    // Fuzz safety on null/malicious inputs against a LIVE worktree
    assert.equal(createShadowWorktree(null).ok, false);
    assert.equal(promoteShadowWorktree('__proto__').ok, false);
    const wtMal = createShadowWorktree({ workspaceRoot: tmpRepo, cacheDir: tmpCache, label: 'Security guard check' });
    assert.equal(wtMal.ok, true);
    try {
      const malRes = runInShadowWorktree({ id: wtMal.id, cacheDir: tmpCache, command: 'rm -rf /', lang: 'en' });
      assert.equal(malRes.ok, false);
      assert.match(String(malRes.error || ''), /security|blocked|denied|forbidden|заблок|опасн/i);
      assert.doesNotMatch(String(malRes.error || ''), /not found/i);
    } finally {
      discardShadowWorktree({ id: wtMal.id, workspaceRoot: tmpRepo, cacheDir: tmpCache });
    }
  } finally {
    try { fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('3. Shadow Guard AUD-180/181/182: in-lock stat guard, lock-timeout contract, and no re-rollback on latest', () => {
  const tmpDirWs = makeTempDir('amr-sg-dir-');
  const tmpWs = makeTempDir('amr-sg-p1-');
  const tmpCache = makeTempDir('amr-sg-cache-');
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  const filePath = path.join(tmpWs, 'sample.mjs');
  const dirPath = path.join(tmpDirWs, 'sub-dir');
  const cacheDir = resolveTunnelCacheDir(process.cwd());
  const indexLockDir = path.join(cacheDir, 'shadow-checkpoints', 'index.json.lock');
  let createdLock = false;

  try {
    // AUD-180: directory target sets statOk=false -> backedUp=false without throwing
    fs.mkdirSync(dirPath, { recursive: true });
    const dirCp = createShadowCheckpoint({
      filePath: dirPath,
      workspaceRoot: tmpDirWs,
      toolName: 'write_file',
      turnId: 'turn_dir_test',
    });
    assert.ok(dirCp && dirCp.id);
    assert.equal(dirCp.backedUp, false);

    // AUD-182: rollbackCheckpoint('latest', ws) must NOT re-apply already-restored checkpoints
    fs.writeFileSync(filePath, 'v1\n', 'utf8');
    const cp1 = createShadowCheckpoint({
      filePath,
      workspaceRoot: tmpWs,
      toolName: 'edit_file',
      turnId: 'turn_latest_1',
    });
    assert.equal(cp1.backedUp, true);
    fs.writeFileSync(filePath, 'v2\n', 'utf8');

    const rb1 = rollbackCheckpoint('latest', tmpWs, { lang: 'en' });
    assert.equal(rb1.ok, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'v1\n');

    fs.writeFileSync(filePath, 'v3-manual\n', 'utf8');
    const rb2 = rollbackCheckpoint('latest', tmpWs, { lang: 'en' });
    assert.equal(rb2.ok, false);
    assert.match(String(rb2.error || ''), /unrestored/i);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'v3-manual\n');

    // AUD-181: active lock timeout returns { ok: false, error } without throwing
    assert.equal(fs.existsSync(indexLockDir), false, 'Isolated cache dir must not have a pre-existing index.json.lock');
    fs.mkdirSync(indexLockDir, { recursive: true });
    fs.writeFileSync(
      path.join(indexLockDir, 'owner'),
      JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'test-lock' }),
      'utf8'
    );
    createdLock = true;
    const lockedCpRes = rollbackCheckpoint('latest', tmpWs, { lang: 'en', maxWaitMs: 80 });
    assert.equal(lockedCpRes.ok, false);
    assert.ok(String(lockedCpRes.error || '').length > 0);
    const lockedTurnRes = rollbackTurn('latest', tmpWs, { lang: 'en', maxWaitMs: 80 });
    assert.equal(lockedTurnRes.ok, false);
    assert.ok(String(lockedTurnRes.error || '').length > 0);
  } finally {
    if (createdLock) {
      try { fs.rmSync(indexLockDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }); } catch {}
    }
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpDirWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('4. Shadow Worktree AUD-283..287: id guard, win32 cmd injection, signal exit, renames, and rollback checks', () => {
  const tmpRepo = makeTempDir('amr-wt-p1-repo-');
  const tmpCache = makeTempDir('amr-wt-p1-cache-');

  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpRepo, windowsHide: true });

    const oldFile = path.join(tmpRepo, 'old.mjs');
    const bigFile = path.join(tmpRepo, 'big.bin');
    const okFile = path.join(tmpRepo, 'ok.mjs');
    fs.writeFileSync(oldFile, 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 512, 65));
    fs.writeFileSync(okFile, 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, windowsHide: true });

    const wt = createShadowWorktree({ workspaceRoot: tmpRepo, cacheDir: tmpCache, label: 'P1 worktree tests' });
    assert.equal(wt.ok, true);

    // AUD-287: invalid explicit id must NOT fall back to workspaceRoot match
    const badProto = getShadowWorktreeDiff({ id: '__proto__', workspaceRoot: tmpRepo, cacheDir: tmpCache });
    assert.equal(badProto.ok, false);
    const badMalformed = getShadowWorktreeDiff({ id: 'malformed-id', workspaceRoot: tmpRepo, cacheDir: tmpCache });
    assert.equal(badMalformed.ok, false);

    // AUD-283: reject newline/control chars & check direct git execution without cmd.exe %VAR% expansion
    const nlInject = runInShadowWorktree({ id: wt.id, workspaceRoot: tmpRepo, cacheDir: tmpCache, command: 'npm', args: ['test\ncalc.exe'] });
    assert.equal(nlInject.ok, false);
    const metaInject = runInShadowWorktree({ id: wt.id, workspaceRoot: tmpRepo, cacheDir: tmpCache, command: 'npm.cmd', args: ['--version&echo', 'pwn'] });
    assert.equal(metaInject.ok, false);
    const gitRes = runInShadowWorktree({
      id: wt.id,
      workspaceRoot: tmpRepo,
      cacheDir: tmpCache,
      command: 'git',
      args: ['log', '-n', '1', '--format=%OS%'],
    });
    assert.equal(gitRes.ok, true);
    assert.match(gitRes.stdout, /%OS%/, 'git.exe must run directly without cmd.exe %OS% expansion');

    // AUD-284: timeout/signal-terminated process reports ok:false and non-zero exitCode
    const sigRes = runInShadowWorktree({
      id: wt.id,
      workspaceRoot: tmpRepo,
      cacheDir: tmpCache,
      command: 'node',
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      timeoutMs: 500,
    });
    assert.equal(sigRes.ok, false);
    assert.notEqual(sigRes.exitCode, 0);

    // AUD-285: git mv old.mjs new.mjs removes old.mjs from main repo on promote
    execFileSync('git', ['mv', 'old.mjs', 'new.mjs'], { cwd: wt.worktreePath, windowsHide: true });
    const mvDiff = getShadowWorktreeDiff({ id: wt.id, workspaceRoot: tmpRepo, cacheDir: tmpCache });
    assert.equal(mvDiff.ok, true);
    assert.ok(mvDiff.changedFiles.some((f) => f.path === 'old.mjs' && f.status === 'deleted'));
    assert.ok(mvDiff.changedFiles.some((f) => f.path === 'new.mjs' && f.status === 'created'));
    const mvProm = promoteShadowWorktree({ id: wt.id, workspaceRoot: tmpRepo, cacheDir: tmpCache, cleanup: false });
    assert.equal(mvProm.ok, true);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(path.join(tmpRepo, 'new.mjs')), true);

    // AUD-286: unique turnId across cleanup:false promotes + truthful rollback failure on >2 MB file
    fs.writeFileSync(path.join(wt.worktreePath, 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 512, 66));
    fs.writeFileSync(path.join(wt.worktreePath, 'ok.mjs'), 'export const ok = 2;\n', 'utf8');
    // Force a failure on a colliding directory path in repoRoot
    fs.mkdirSync(path.join(tmpRepo, 'bad-target'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'bad-target'), 'not-a-dir', 'utf8');

    const failProm = promoteShadowWorktree({ id: wt.id, workspaceRoot: tmpRepo, cacheDir: tmpCache, cleanup: false, lang: 'en' });
    assert.equal(failProm.ok, false);
    assert.notEqual(failProm.turnId, mvProm.turnId);
    assert.equal(failProm.rolledBack, false);
    assert.doesNotMatch(String(failProm.error || ''), /changes rolled back/i);
    // First promotion's new.mjs must NOT be reverted by the failed second promotion
    assert.equal(fs.existsSync(path.join(tmpRepo, 'new.mjs')), true);

    discardShadowWorktree({ id: wt.id, workspaceRoot: tmpRepo, cacheDir: tmpCache });
  } finally {
    try { fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});
