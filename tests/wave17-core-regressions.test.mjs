import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

registerSuiteLifecycle(test);

import {
  clearWiretapFaults,
  getLatestWiretapFaults,
  ingestRuntimeFault,
  runAutomatedGitBisect,
} from '../core/runtime-wiretap.mjs';
import {
  ensureFloatingHudRunning,
  getFloatingHudStatus,
} from '../core/floating-hud.mjs';
import {
  detectEditChurnFriction,
  detectUserCorrectionFriction,
} from '../core/friction-observer.mjs';

function initTempGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
}

test('AUD-531: transient I/O errors in ingestRuntimeFault & clearWiretapFaults abort instead of wiping other workspaces', () => {
  const wsA = makeTempDir('amr-aud531-wsa-');
  const wsB = makeTempDir('amr-aud531-wsb-');
  const tmpCache = makeTempDir('amr-aud531-cache-');
  const dbFile = path.join(tmpCache, 'runtime-wiretap.json');

  const r1 = ingestRuntimeFault({
    workspaceRoot: wsA,
    source: 'watch',
    command: 'node a.mjs',
    rawError: 'ReferenceError: alphaNotDefined is not defined',
    exitCode: 1,
    cacheDir: tmpCache,
  });
  const r2 = ingestRuntimeFault({
    workspaceRoot: wsB,
    source: 'watch',
    command: 'node b.mjs',
    rawError: 'TypeError: betaFailure cannot read property',
    exitCode: 1,
    cacheDir: tmpCache,
  });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(getLatestWiretapFaults(wsA, { cacheDir: tmpCache }).faults.length, 1);
  assert.equal(getLatestWiretapFaults(wsB, { cacheDir: tmpCache }).faults.length, 1);

  const origReadFileSync = fs.readFileSync;
  const targetResolved = path.resolve(dbFile);
  try {
    // Persistent EPERM during ingestRuntimeFault must throw and preserve wsB + wsA on disk
    fs.readFileSync = function failEperm(p, ...rest) {
      if (path.resolve(String(p)) === targetResolved) {
        const err = new Error('simulated EPERM lock');
        err.code = 'EPERM';
        throw err;
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    assert.throws(
      () =>
        ingestRuntimeFault({
          workspaceRoot: wsA,
          source: 'watch',
          command: 'node a2.mjs',
          rawError: 'SyntaxError: unexpected token in a2.mjs',
          exitCode: 1,
          cacheDir: tmpCache,
        }),
      (err) => err?.code === 'EPERM'
    );

    // Persistent EBUSY during clearWiretapFaults must throw and preserve wsB + wsA on disk
    fs.readFileSync = function failEbusy(p, ...rest) {
      if (path.resolve(String(p)) === targetResolved) {
        const err = new Error('simulated EBUSY lock');
        err.code = 'EBUSY';
        throw err;
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    assert.throws(
      () => clearWiretapFaults(wsA, { cacheDir: tmpCache }),
      (err) => err?.code === 'EBUSY'
    );
  } finally {
    fs.readFileSync = origReadFileSync;
  }

  // Both workspaces' faults must remain completely intact on disk
  const afterA = getLatestWiretapFaults(wsA, { cacheDir: tmpCache }).faults;
  const afterB = getLatestWiretapFaults(wsB, { cacheDir: tmpCache }).faults;
  assert.equal(afterA.length, 1);
  assert.match(afterA[0].summary, /alphaNotDefined/);
  assert.equal(afterB.length, 1);
  assert.match(afterB[0].summary, /betaFailure/);
});

test('AUD-530: runAutomatedGitBisect rejects nonexistent executable on POSIX even when badRef is direct child of goodRef', () => {
  const tmpRepo = makeTempDir('amr-aud530-repo-');
  const tmpCache = makeTempDir('amr-aud530-cache-');

  initTempGitRepo(tmpRepo);
  const appFile = path.join(tmpRepo, 'app.mjs');
  fs.writeFileSync(appFile, 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'good'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  const goodSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8', windowsHide: true }).trim();

  fs.writeFileSync(appFile, 'export const v = 2;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'direct-child'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });

  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const res = runAutomatedGitBisect({
      workspaceRoot: tmpRepo,
      goodRef: goodSha,
      badRef: 'HEAD',
      testCommand: 'nonexistent-bisect-runner-xyz-999 --quiet',
      cacheDir: tmpCache,
      lang: 'en',
    });
    assert.equal(res.ok, false);
    assert.match(String(res.error || ''), /not found/i);
    assert.equal(Boolean(res.culpritCommit), false);
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
  }
});

test('AUD-529: runAutomatedGitBisect aborts on non-executable spawn failures and CWD-only paths instead of blaming an innocent commit', () => {
  const tmpRepo = makeTempDir('amr-aud529-repo-');
  const tmpCache = makeTempDir('amr-aud529-cache-');

  initTempGitRepo(tmpRepo);
  const scriptFile = path.join(tmpRepo, 'check-math.mjs');
  fs.writeFileSync(scriptFile, 'process.exit(0);\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'c1-good'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  const goodSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8', windowsHide: true }).trim();

  for (let i = 2; i <= 4; i++) {
    fs.writeFileSync(path.join(tmpRepo, 'val.txt'), `step-${i}\n`, 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', `c${i}`], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  }

  // 1) Non-executable script without `node` prefix must fail with error (EFTYPE on Windows / not executable on POSIX), NOT blame c2
  const nonExecRes = runAutomatedGitBisect({
    workspaceRoot: tmpRepo,
    goodRef: goodSha,
    badRef: 'HEAD',
    testCommand: './check-math.mjs',
    cacheDir: tmpCache,
    lang: 'en',
  });
  assert.equal(nonExecRes.ok, false);
  assert.equal(Boolean(nonExecRes.culpritCommit), false);
  assert.ok(String(nonExecRes.error || '').length > 0);

  // 2) File existing only in process.cwd() (e.g. ./package.json) must NOT slip past executable resolution in wtDir
  const cwdOnlyRes = runAutomatedGitBisect({
    workspaceRoot: tmpRepo,
    goodRef: goodSha,
    badRef: 'HEAD',
    testCommand: './package.json',
    cacheDir: tmpCache,
    lang: 'en',
  });
  assert.equal(cwdOnlyRes.ok, false);
  assert.match(String(cwdOnlyRes.error || ''), /not found/i);
  assert.equal(Boolean(cwdOnlyRes.culpritCommit), false);
});

test('AUD-610: getFloatingHudStatus gates platform/stopRequested & ensureFloatingHudRunning retires unverified alive PIDs without double-stop', () => {
  const tmpCache = makeTempDir('amr-aud610-cache-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env.TUNNEL_CACHE_DIR = tmpCache;

  try {
    const runtimeFile = path.join(tmpCache, 'floating-hud.json');
    const aliveOtherPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 0;
    assert.ok(aliveOtherPid > 0, 'Expected valid parent PID for liveness check');

    // 1) stopRequested: true must report running: false even if an alive PID is present
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ enabled: false, stopRequested: true, pid: aliveOtherPid, updatedAt: Date.now() }),
      'utf8'
    );
    const stoppedSt = getFloatingHudStatus();
    assert.equal(stoppedSt.running, false);
    assert.equal(stoppedSt.pid, 0);

    // 2) Non-Windows platform must report supported: false and running: false even with alive PID
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ enabled: true, stopRequested: false, pid: aliveOtherPid, updatedAt: Date.now() }),
      'utf8'
    );
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const posixSt = getFloatingHudStatus();
    assert.equal(posixSt.supported, false);
    assert.equal(posixSt.running, false);
    assert.equal(posixSt.pid, 0);
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);

    // 3) On Windows, ensureFloatingHudRunning({ allowInTests: true }) must NOT reuse an alive reused PID,
    //    must retire it once, and must clear floating-hud.json cleanly (both with and without forceRestart).
    if (process.platform === 'win32') {
      fs.writeFileSync(
        runtimeFile,
        JSON.stringify({ enabled: true, stopRequested: false, pid: aliveOtherPid, updatedAt: Date.now() }),
        'utf8'
      );
      const retiredRes = ensureFloatingHudRunning({
        allowInTests: true,
        state: { floatingHudEnabled: true },
      });
      assert.equal(retiredRes.ok, true);
      assert.equal(retiredRes.supported, true);
      assert.equal(retiredRes.running, false);
      assert.equal(retiredRes.retired, true);
      assert.equal(retiredRes.reused, undefined);

      const persisted = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
      assert.equal(persisted.enabled, false);
      assert.equal(persisted.stopRequested, true);
      assert.equal(persisted.pid, 0);

      // forceRestart must perform only a single stopFloatingHud pass (1 read of runtimeFile, not 3 from status + double-stop)
      fs.writeFileSync(
        runtimeFile,
        JSON.stringify({ enabled: true, stopRequested: false, pid: aliveOtherPid, updatedAt: Date.now() }),
        'utf8'
      );
      const origReadFileSync = fs.readFileSync;
      let runtimeReadCount = 0;
      const resolvedRuntime = path.resolve(runtimeFile);
      fs.readFileSync = function countRuntimeReads(p, ...rest) {
        if (path.resolve(String(p)) === resolvedRuntime) runtimeReadCount += 1;
        return origReadFileSync.call(fs, p, ...rest);
      };
      try {
        const forceRes = ensureFloatingHudRunning({
          allowInTests: true,
          forceRestart: true,
          state: { floatingHudEnabled: true },
        });
        assert.equal(forceRes.ok, true);
        assert.equal(forceRes.running, false);
        assert.equal(forceRes.retired, true);
      } finally {
        fs.readFileSync = origReadFileSync;
      }
      assert.equal(runtimeReadCount, 1, 'ensureFloatingHudRunning(forceRestart: true) must call stopFloatingHud exactly once');
    }
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('AUD-617: IGNORE_CORRECTION_CONTEXT_RE uses Cyrillic-safe word boundaries for RU/EN confirmation guards', () => {
  // Russian confirmations must be ignored (no false-positive user_correction)
  for (const prompt of [
    'Да, я же просил сделать именно это!',
    'Хорошо, я же говорил что так лучше',
    'Ок, я же писал выше что это ок',
    'Подтверждаю — я же просил этот вариант',
    'Запускай! Я же говорил ранее про это',
    'Продолжай, я же просил идти дальше',
    'Yes, I already asked you to do that!',
    'Approve, I already told you earlier',
  ]) {
    const res = detectUserCorrectionFriction(prompt);
    assert.equal(res.detected, false, `Expected confirmation to be ignored: ${prompt}`);
  }

  // Glued digits or Cyrillic word continuations must NOT falsely trigger the confirmation guard
  for (const prompt of [
    'Да123, нет, не так!',
    'Давай, нет, не так, ты забыл обновить файл',
    'Около часа назад я же просил исправить баг',
    'Yes123, no, not like that!',
    'Yesterday you forgot to run the tests',
  ]) {
    const res = detectUserCorrectionFriction(prompt);
    assert.equal(res.detected, true, `Expected genuine correction to be detected: ${prompt}`);
    assert.equal(res.signalType, 'user_correction');
  }
});

test('AUD-616: detectEditChurnFriction redacts secrets before persisting hunks to friction-window.json', () => {
  const tmpDir = makeTempDir('amr-aud616-');
  const stateFile = path.join(tmpDir, 'friction-window.json');

  const ghPat = ['ghp', 'SecretTokenValue1234567890abcdef'].join('_');
  const apiKey = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz1234567890'].join('-');
  const dbUri = 'postgres://admin_user:SuperSecretPass99!@db.example.com:5432/prod';

  const res = detectEditChurnFriction({
    conversationId: 'conv-aud616',
    filePath: 'src/config.mjs',
    targetText: `const GH = "${ghPat}";\nconst DB = "${dbUri}";`,
    replacementText: `const KEY = "${apiKey}";\nconst AUTH = "Bearer ${ghPat}";`,
    stateFile,
    nowMs: 1_700_000_000_000,
  });
  assert.equal(res.detected, false);
  assert.equal(fs.existsSync(stateFile), true);

  const rawPersisted = fs.readFileSync(stateFile, 'utf8');
  assert.equal(rawPersisted.includes(ghPat), false, 'GitHub PAT must not be persisted in plaintext');
  assert.equal(rawPersisted.includes(apiKey), false, 'API key must not be persisted in plaintext');
  assert.equal(rawPersisted.includes('SuperSecretPass99!'), false, 'DB URI password must not be persisted in plaintext');

  // Normal non-secret undo-redo oscillation must still be detected cleanly
  const e1 = detectEditChurnFriction({
    conversationId: 'conv-aud616-osc',
    filePath: 'src/math.mjs',
    targetText: 'return a + b;',
    replacementText: 'return a - b;',
    stateFile,
    nowMs: 1_700_000_001_000,
  });
  assert.equal(e1.detected, false);
  const e2 = detectEditChurnFriction({
    conversationId: 'conv-aud616-osc',
    filePath: 'src/math.mjs',
    targetText: 'return a - b;',
    replacementText: 'return a + b;',
    stateFile,
    nowMs: 1_700_000_002_000,
  });
  assert.equal(e2.detected, true);
  assert.equal(e2.signalType, 'revert_churn');
});
