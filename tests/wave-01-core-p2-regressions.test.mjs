import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  atomicWriteJsonSync,
  withFileLockSync,
} from '../core/safe-json.mjs';
import { checkCommandSecurity } from '../core/security-guard.mjs';
import {
  _resetCpuUsageSamplerForTest,
  getCpuLiveActivity,
  readCpuTelemetry,
  recordCpuCompressionSaving,
  recordCpuInstantWork,
  samplePerCoreCpuUsage,
} from '../core/cpu-worker-pool.mjs';

registerSuiteLifecycle(test);

test('AUD-004: withFileLockSync activates .lock.fb fallback when mkdirSync throws EEXIST and statSync throws EPERM/EACCES', () => {
  for (const errCode of ['EPERM', 'EACCES']) {
    const tmpDir = makeTempDir(`amr-aud004-${errCode.toLowerCase()}-`);
    const targetFile = path.join(tmpDir, 'state.json');
    const primaryLock = `${targetFile}.lock`;
    fs.mkdirSync(primaryLock, { recursive: true });

    const makeErr = (code) => Object.assign(new Error(`Simulated ${code}`), { code });
    const _fs = {
      statSync: (p, ...rest) => {
        if (path.resolve(String(p)) === path.resolve(primaryLock)) {
          throw makeErr(errCode);
        }
        return fs.statSync(p, ...rest);
      },
      readdirSync: (p, ...rest) => {
        if (path.resolve(String(p)) === path.resolve(primaryLock)) {
          throw makeErr(errCode);
        }
        return fs.readdirSync(p, ...rest);
      },
    };

    try {
      const startedAt = Date.now();
      let sawFallbackLock = false;
      const result = withFileLockSync(
        targetFile,
        () => {
          sawFallbackLock = fs.existsSync(`${targetFile}.lock.fb`);
          return 'ok-via-fallback';
        },
        { maxWaitMs: 1200, staleLockMs: 6000, _fs }
      );
      const elapsedMs = Date.now() - startedAt;

      assert.equal(result, 'ok-via-fallback');
      assert.equal(sawFallbackLock, true, `Expected .lock.fb fallback to activate for ${errCode}`);
      assert.ok(elapsedMs < 900, `Expected fast fallback (<900ms) for ${errCode}, got ${elapsedMs}ms`);
      assert.equal(fs.existsSync(`${targetFile}.lock.fb`), false, 'Fallback lock dir should be released');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('AUD-003: withFileLockSync release fallback does not delete another process lock after renameSync ENOENT or EBUSY', () => {
  for (const scenario of ['ENOENT', 'EBUSY_STOLEN', 'EBUSY_OWNED']) {
    const tmpDir = makeTempDir(`amr-aud003-${scenario.toLowerCase()}-`);
    const targetFile = path.join(tmpDir, 'state.json');
    const primaryLock = `${targetFile}.lock`;
    const ownerFile = path.join(primaryLock, 'owner');
    const peerToken = '999999:9999999999999:peerB';

    let interceptedRelease = false;
    let inCallback = false;
    const _fs = {
      renameSync: (fromPath, toPath) => {
        if (inCallback && !interceptedRelease && path.resolve(String(fromPath)) === path.resolve(primaryLock)) {
          interceptedRelease = true;
          if (scenario === 'ENOENT') {
            // Process B evicted Process A's lock and recreated it right as Process A's rename got ENOENT
            fs.writeFileSync(ownerFile, peerToken, 'utf-8');
            throw Object.assign(new Error('Simulated ENOENT'), { code: 'ENOENT' });
          }
          if (scenario === 'EBUSY_STOLEN') {
            // Process B now owns activeLockDir while Process A's rename fails with EBUSY
            fs.writeFileSync(ownerFile, peerToken, 'utf-8');
            throw Object.assign(new Error('Simulated EBUSY'), { code: 'EBUSY' });
          }
          // Genuine EBUSY while Process A still owns activeLockDir
          throw Object.assign(new Error('Simulated EBUSY'), { code: 'EBUSY' });
        }
        return fs.renameSync(fromPath, toPath);
      },
    };

    try {
      withFileLockSync(
        targetFile,
        () => {
          inCallback = true;
          return 'done';
        },
        { maxWaitMs: 2000, staleLockMs: 6000, _fs }
      );

      assert.equal(interceptedRelease, true);
      if (scenario === 'ENOENT' || scenario === 'EBUSY_STOLEN') {
        assert.equal(fs.existsSync(primaryLock), true, `${scenario}: must NOT delete Process B lock dir`);
        assert.equal(fs.readFileSync(ownerFile, 'utf-8'), peerToken, `${scenario}: Process B owner token must remain intact`);
      } else {
        assert.equal(fs.existsSync(primaryLock), false, 'EBUSY_OWNED: Process A should still clean up its own lock dir');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('AUD-005: atomicWriteJsonSync fails fast on permanent rename errors and cleans tmp even if existsSync returns false', () => {
  const tmpDir = makeTempDir('amr-aud005-');

  try {
    // 1) Permanent error code (EISDIR): must break on attempt 1 without 630ms retry loop
    const targetFile = path.join(tmpDir, 'perm-fail.json');
    let renameCalls = 0;
    const t0 = Date.now();
    assert.throws(
      () => atomicWriteJsonSync(targetFile, { ok: true }, {
        _fs: {
          renameSync: (fromPath, toPath) => {
            if (path.resolve(String(toPath)) === path.resolve(targetFile)) {
              renameCalls++;
              throw Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' });
            }
            return fs.renameSync(fromPath, toPath);
          },
        },
      }),
      (err) => err?.code === 'EISDIR'
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(renameCalls, 1, 'Permanent rename error must not retry 16 times');
    assert.ok(elapsedMs < 200, `Permanent error should fail fast (<200ms), got ${elapsedMs}ms`);
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith('.tmp')),
      [],
      'Orphan .tmp file must be cleaned up on permanent rename error'
    );

    // 2) Real existing directory as target (covers Windows EPERM-on-directory + POSIX EISDIR)
    const dirTarget = path.join(tmpDir, 'existing-dir');
    fs.mkdirSync(dirTarget, { recursive: true });
    const tDir0 = Date.now();
    assert.throws(() => atomicWriteJsonSync(dirTarget, { ok: true }));
    const dirElapsedMs = Date.now() - tDir0;
    assert.ok(dirElapsedMs < 250, `Directory target should fail fast (<250ms), got ${dirElapsedMs}ms`);
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith('.tmp')),
      [],
      'Orphan .tmp file must be cleaned up when target is an existing directory'
    );

    // 3) Even when real existsSync(tmpPath) is false, finally must still invoke removePathWithRetry(tmpPath)
    const targetFile2 = path.join(tmpDir, 'exists-false.json');
    let writtenTmpPath = '';
    let unlinkedPath = '';
    assert.throws(
      () => atomicWriteJsonSync(targetFile2, { ok: true }, {
        _fs: {
          writeFileSync: (p) => {
            writtenTmpPath = String(p);
          },
          renameSync: (fromPath, toPath) => {
            if (path.resolve(String(toPath)) === path.resolve(targetFile2)) {
              throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
            }
            return fs.renameSync(fromPath, toPath);
          },
          unlinkSync: (p) => {
            unlinkedPath = String(p);
          },
        },
      }),
      (err) => err?.code === 'EROFS'
    );
    assert.ok(writtenTmpPath.endsWith('.tmp'), 'Expected writeFileSync to receive a .tmp path');
    assert.equal(fs.existsSync(writtenTmpPath), false, 'Precondition: real existsSync(tmpPath) must be false');
    assert.equal(
      unlinkedPath,
      writtenTmpPath,
      'Finally block must invoke unlinkSync via removePathWithRetry without an existsSync(tmpPath) guard'
    );
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith('.tmp')),
      [],
      'No orphan .tmp files should remain in tmpDir'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-015: RTK noisy command guard allows bounded compound git log, compact -n5, and PowerShell | % alias', () => {
  const allowedCommands = [
    'git log --oneline && node -p "1+1"',
    'git log -n5',
    'git log -p -n5',
    'Get-ChildItem -Recurse | % { $_.Name }',
    'Get-ChildItem -Recurse | %{$_.Name}',
    'gci -r | % Name',
  ];
  for (const cmd of allowedCommands) {
    const res = checkCommandSecurity({ commandLine: cmd });
    assert.equal(res.allow, true, `Expected bounded command to be allowed: ${cmd} (got: ${res.reason})`);
  }

  const blockedCommands = [
    'git log',
    'git log -p',
    'Get-ChildItem -Recurse',
  ];
  for (const cmd of blockedCommands) {
    const res = checkCommandSecurity({ commandLine: cmd });
    assert.equal(res.allow, false, `Expected unbounded command to be blocked: ${cmd}`);
    assert.equal(res.category, 'rtk_noisy_cmd');
  }
});

test('AUD-026: recordCpuCompressionSaving ignores Object.prototype keys and preserves valid counters', () => {
  const tmpCache = makeTempDir('amr-aud026-cache-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpCache;

  try {
    for (const badKind of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      recordCpuCompressionSaving({ kind: badKind, savedChars: 380, latencyMs: 1.5 });
    }
    recordCpuCompressionSaving({ kind: 'drain', savedChars: 380, latencyMs: 2.0 });

    const telemetry = readCpuTelemetry();
    assert.equal(telemetry.drainCompressedLogs, 1);
    assert.equal(telemetry.cpuSavedTokensEstimate, 600);
    for (const key of Object.keys(telemetry)) {
      assert.ok(
        !key.includes('native code') && !key.includes('[object Object]') && !key.startsWith('function '),
        `Corrupted prototype counter key written to telemetry: ${key}`
      );
    }
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('AUD-027: samplePerCoreCpuUsage re-baselines on backward wall-clock step instead of freezing on stale values', () => {
  _resetCpuUsageSamplerForTest();
  try {
    const cpusT0 = [
      { times: { user: 1000, nice: 0, sys: 200, irq: 0, idle: 4000 } },
      { times: { user: 500, nice: 0, sys: 100, irq: 0, idle: 2000 } },
    ];
    const cpusT1 = [
      { times: { user: 1060, nice: 0, sys: 220, irq: 0, idle: 4020 } }, // 80%
      { times: { user: 500, nice: 0, sys: 100, irq: 0, idle: 2000 } }, // 0%
    ];
    const cpusT2 = [
      { times: { user: 1110, nice: 0, sys: 220, irq: 0, idle: 4070 } }, // +50 busy / +100 total -> 50%
      { times: { user: 525, nice: 0, sys: 100, irq: 0, idle: 2075 } }, // +25 busy / +100 total -> 25%
    ];

    assert.deepEqual(samplePerCoreCpuUsage({ now: 5000, cpusProvider: () => cpusT0, minWindowMs: 80 }), [0, 0]);
    assert.deepEqual(samplePerCoreCpuUsage({ now: 5200, cpusProvider: () => cpusT1, minWindowMs: 80 }), [80, 0]);

    // Backward wall-clock step (e.g. NTP adjustment): must re-baseline rather than returning stale [80, 0] forever
    const steppedBack = samplePerCoreCpuUsage({ now: 4000, cpusProvider: () => cpusT1, minWindowMs: 80 });
    assert.deepEqual(steppedBack, [0, 0]);

    // Next forward window after re-baseline must compute fresh per-core percentages
    const afterRecovery = samplePerCoreCpuUsage({ now: 4120, cpusProvider: () => cpusT2, minWindowMs: 80 });
    assert.deepEqual(afterRecovery, [50, 25]);
  } finally {
    _resetCpuUsageSamplerForTest();
  }
});

test('AUD-028: getCpuLiveActivity includes currentDetailEn on cold start and never emits NaN for afterglowMs <= 0', () => {
  const tmpDir = makeTempDir('amr-aud028-');
  const activityFile = path.join(tmpDir, 'cpu-live-activity.json');

  try {
    // 1) Cold-start return shape must include currentDetailEn
    const cold = getCpuLiveActivity({ activityFile });
    assert.equal(Object.hasOwn(cold, 'currentDetailEn'), true, 'Cold-start live activity must include currentDetailEn');
    assert.equal(cold.currentDetailEn, '');

    // 2) Immediately after job completion (msSinceLast === 0), afterglowMs <= 0 must not produce NaN
    recordCpuInstantWork({
      op: 'cross_rerank',
      workers: 2,
      items: 4,
      detail: 'Переранжирование',
      detailEn: 'Cross-reranking',
      latencyMs: 3.2,
      activityFile,
    });
    const baseline = getCpuLiveActivity({ activityFile, afterglowMs: 2800 });
    assert.ok(typeof baseline.lastCompletedAt === 'number' && baseline.lastCompletedAt > 0);
    assert.equal(baseline.currentDetailEn, 'Cross-reranking');

    for (const badAfterglow of [0, -500, Number.NaN]) {
      const snap = getCpuLiveActivity({
        now: baseline.lastCompletedAt,
        afterglowMs: badAfterglow,
        activityFile,
      });
      assert.equal(snap.isAfterglow, false, `afterglowMs=${badAfterglow} must disable afterglow`);
      assert.equal(snap.afterglowRatio, 0, `afterglowMs=${badAfterglow} must return 0 (never NaN)`);
      assert.equal(Number.isFinite(snap.afterglowRatio), true);
    }

    // Positive afterglowMs still yields ratio 1 at msSinceLast === 0
    const activeGlow = getCpuLiveActivity({
      now: baseline.lastCompletedAt,
      afterglowMs: 2800,
      activityFile,
    });
    assert.equal(activeGlow.isAfterglow, true);
    assert.equal(activeGlow.afterglowRatio, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
