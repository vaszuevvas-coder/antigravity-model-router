import { registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

registerSuiteLifecycle(test);

import {
  evaluateBayesianRoute,
  evaluateFileFragility,
  evaluateTargetsFragility,
  getBayesianSummary,
  recordFileFragility,
  recordModelOutcome,
  resetBayesianPriors,
  sampleThompsonConfidence,
} from '../core/bayesian-router.mjs';

function withIsolatedCacheDir(fn) {
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const tmpCache = makeTempDir('amr-w01-bayesian-');
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  try {
    return fn(tmpCache);
  } finally {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
}

function writePriorsFile(cacheDir, state) {
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'domain-priors.json'), JSON.stringify(state, null, 2), 'utf8');
}

function readPriorsFile(cacheDir) {
  return JSON.parse(fs.readFileSync(path.join(cacheDir, 'domain-priors.json'), 'utf8'));
}

test('AUD-270: sampleThompsonConfidence terminates cleanly on degenerate custom rng values', () => {
  // 1. Always zero (previously infinite loop in sampleStandardNormal: while (u1 <= 1e-12))
  const sZero = sampleThompsonConfidence(4, 1, () => 0);
  assert.ok(Number.isFinite(sZero) && sZero >= 0 && sZero <= 1, `Expected finite [0,1], got ${sZero}`);

  // 2. Always NaN / Infinity / out-of-range
  for (const badRng of [() => Number.NaN, () => Number.POSITIVE_INFINITY, () => -5, () => 2.5]) {
    const s = sampleThompsonConfidence(4, 1, badRng);
    assert.ok(Number.isFinite(s) && s >= 0 && s <= 1, `Expected finite [0,1] for degenerate rng, got ${s}`);
  }

  // 3. Shape < 1 with degenerate NaN/zero rng
  const sSmallZero = sampleThompsonConfidence(0.25, 0.25, () => 0);
  assert.ok(Number.isFinite(sSmallZero) && sSmallZero >= 0 && sSmallZero <= 1);
  const sSmallNan = sampleThompsonConfidence(0.25, 0.25, () => Number.NaN);
  assert.ok(Number.isFinite(sSmallNan) && sSmallNan >= 0 && sSmallNan <= 1);

  // 4. Alternating u1=1e-10, u2=0.5 forces x = -sqrt(-2*ln(1e-10)) ≈ -6.786 so 1 + c*x <= 0 on every attempt
  let flip = false;
  const negNormalRng = () => {
    flip = !flip;
    return flip ? 1e-10 : 0.5;
  };
  const sNeg = sampleThompsonConfidence(1, 1, negNormalRng);
  assert.ok(Number.isFinite(sNeg) && sNeg >= 0 && sNeg <= 1, `Expected finite [0,1] on negative 1+c*x loop, got ${sNeg}`);
});

test('AUD-269: recordModelOutcome returns finite confidence on strong-tier calls when domain prior on disk is malformed', () => {
  withIsolatedCacheDir((cacheDir) => {
    writePriorsFile(cacheDir, {
      version: '4.2',
      updatedAt: new Date().toISOString(),
      priors: {
        backend_db: { alpha: 0, beta: 0, runs: 2, successes: 0, failures: 2, updatedAt: new Date().toISOString() },
        security: { alpha: 'corrupt', beta: null, runs: 1, successes: 0, failures: 1, updatedAt: new Date().toISOString() },
      },
      tierPriors: {},
      gradePriors: {},
      fileFragility: {},
    });

    const neonRes = recordModelOutcome({
      domain: 'backend_db',
      modelTier: 'neon',
      grade: 'L',
      success: false,
    });
    assert.ok(Number.isFinite(neonRes.confidence), `Expected finite confidence, got ${neonRes.confidence}`);
    assert.equal(neonRes.confidence, 0.8);
    assert.equal(neonRes.alpha, 4);
    assert.equal(neonRes.beta, 1);

    const carbonRes = recordModelOutcome({
      domain: 'security',
      modelTier: 'carbon',
      grade: 'XL',
      success: true,
    });
    assert.ok(Number.isFinite(carbonRes.confidence), `Expected finite confidence, got ${carbonRes.confidence}`);
    assert.equal(carbonRes.confidence, 0.8);
    assert.equal(carbonRes.alpha, 4);
    assert.equal(carbonRes.beta, 1);
  });
});

test('AUD-271: evaluateBayesianRoute and evaluateTargetsFragility normalize lowercase and whitespace-padded grades', () => {
  withIsolatedCacheDir(() => {
    resetBayesianPriors();

    const upperXL = evaluateBayesianRoute({ domain: 'backend_db', grade: 'XL' });
    const lowerXL = evaluateBayesianRoute({ domain: 'backend_db', grade: 'xl' });
    const paddedXL = evaluateBayesianRoute({ domain: 'backend_db', grade: '  xL  ' });

    assert.equal(lowerXL.effectiveConfidence, upperXL.effectiveConfidence);
    assert.equal(lowerXL.riskPenalty, upperXL.riskPenalty);
    assert.equal(lowerXL.recommendedTier, upperXL.recommendedTier);
    assert.equal(lowerXL.recommendedTier, 'pro');
    assert.equal(lowerXL.recommendedGemini4En, upperXL.recommendedGemini4En);
    assert.equal(paddedXL.effectiveConfidence, upperXL.effectiveConfidence);
    assert.equal(paddedXL.recommendedTier, upperXL.recommendedTier);

    const upperL = evaluateBayesianRoute({ domain: 'backend_db', grade: 'L' });
    const lowerL = evaluateBayesianRoute({ domain: 'backend_db', grade: ' l ' });
    assert.equal(lowerL.effectiveConfidence, upperL.effectiveConfidence);
    assert.equal(lowerL.recommendedTier, upperL.recommendedTier);
    assert.equal(lowerL.recommendedTier, 'pro');

    // Grade S bypass in evaluateTargetsFragility must also match lowercase/padded ' s '
    const ws = makeTempDir('amr-aud271-ws-');
    const targetFile = path.join(ws, 'hot.mjs');
    fs.writeFileSync(targetFile, 'export const x = 1;\n'.repeat(600), 'utf8');
    for (let i = 0; i < 4; i++) {
      recordFileFragility({ filePath: targetFile, workspaceRoot: ws, success: false, dependentsCount: 6, linesCount: 600 });
    }

    const fragUpperS = evaluateTargetsFragility({
      matchedFiles: [{ file: targetFile, dependentsCount: 6, lines: 600 }],
      domain: 'backend_db',
      workspaceRoot: ws,
      grade: 'S',
    });
    const fragLowerS = evaluateTargetsFragility({
      matchedFiles: [{ file: targetFile, dependentsCount: 6, lines: 600 }],
      domain: 'backend_db',
      workspaceRoot: ws,
      grade: ' s ',
    });
    assert.equal(fragUpperS.depthBoost, 0);
    assert.equal(fragLowerS.depthBoost, 0);
    assert.equal(fragLowerS.formattedHint, '');
  });
});

test('AUD-263: mid/heavy failures on general disable isCleanGeneral bypass and escalate', () => {
  withIsolatedCacheDir(() => {
    resetBayesianPriors();

    // Record repeated failures on general using strong tier (neon -> mid)
    for (let i = 0; i < 6; i++) {
      recordModelOutcome({
        domain: 'general',
        grade: 'M',
        modelTier: 'neon',
        success: false,
        signalType: 'test',
      });
    }

    const neonRoute = evaluateBayesianRoute({
      domain: 'general',
      grade: 'M',
      modelTier: 'neon',
    });
    assert.ok(neonRoute.effectiveConfidence < 0.62, `Expected effectiveConfidence < 0.62, got ${neonRoute.effectiveConfidence}`);
    assert.equal(neonRoute.recommendedTier, 'pro');
    assert.equal(neonRoute.depthBoost, 2);
    assert.equal(neonRoute.escalated, true);

    // Anti-confounding: light tier on general remains clean (priors.general untouched)
    const lightRoute = evaluateBayesianRoute({
      domain: 'general',
      grade: 'M',
      modelTier: 'light',
    });
    assert.equal(lightRoute.recommendedTier, 'flash');
    assert.equal(lightRoute.depthBoost, 0);
    assert.equal(lightRoute.escalated, false);
  });
});

test('AUD-266: lcbZ is monotonic across grades M <= L <= XL on security and high-blast-radius tasks', () => {
  const sharedState = {
    version: '4.2',
    updatedAt: new Date().toISOString(),
    priors: {
      security: { alpha: 4.7, beta: 1.5, runs: 3, successes: 2, failures: 1, updatedAt: new Date().toISOString() },
      backend_db: { alpha: 4.7, beta: 1.5, runs: 3, successes: 2, failures: 1, updatedAt: new Date().toISOString() },
    },
    tierPriors: {},
    gradePriors: {},
    fileFragility: {},
  };

  // Case 1: security domain + high dependents (the exact reported inversion)
  const secM = evaluateBayesianRoute({ domain: 'security', grade: 'M', dependentsCount: 4, _state: sharedState });
  const secL = evaluateBayesianRoute({ domain: 'security', grade: 'L', dependentsCount: 4, _state: sharedState });
  const secXL = evaluateBayesianRoute({ domain: 'security', grade: 'XL', dependentsCount: 4, _state: sharedState });

  assert.ok(secL.lcbConfidence <= secM.lcbConfidence, `Expected L lcbConfidence (${secL.lcbConfidence}) <= M (${secM.lcbConfidence})`);
  assert.ok(secXL.lcbConfidence <= secL.lcbConfidence, `Expected XL lcbConfidence (${secXL.lcbConfidence}) <= L (${secL.lcbConfidence})`);
  assert.ok(secL.effectiveConfidence <= secM.effectiveConfidence, `Expected L effectiveConfidence (${secL.effectiveConfidence}) <= M (${secM.effectiveConfidence})`);
  assert.ok(secL.depthBoost >= secM.depthBoost, `Expected L depthBoost (${secL.depthBoost}) >= M (${secM.depthBoost})`);

  // Case 2: non-security domain with dependentsCount >= 3
  const depM = evaluateBayesianRoute({ domain: 'backend_db', grade: 'M', dependentsCount: 4, _state: sharedState });
  const depL = evaluateBayesianRoute({ domain: 'backend_db', grade: 'L', dependentsCount: 4, _state: sharedState });
  const depXL = evaluateBayesianRoute({ domain: 'backend_db', grade: 'XL', dependentsCount: 4, _state: sharedState });

  assert.ok(depL.lcbConfidence <= depM.lcbConfidence, `Expected L lcbConfidence (${depL.lcbConfidence}) <= M (${depM.lcbConfidence})`);
  assert.ok(depXL.lcbConfidence <= depL.lcbConfidence, `Expected XL lcbConfidence (${depXL.lcbConfidence}) <= L (${depL.lcbConfidence})`);
  assert.ok(depL.effectiveConfidence <= depM.effectiveConfidence);
  assert.ok(depL.depthBoost >= depM.depthBoost);
});

test('AUD-268: legacy unprefixed fileFragility keys cannot traverse outside workspace in summary or reset', () => {
  withIsolatedCacheDir((cacheDir) => {
    const parentDir = makeTempDir('amr-aud268-parent-');
    const wsA = path.join(parentDir, 'ws-a');
    const wsB = path.join(parentDir, 'ws-b');
    fs.mkdirSync(path.join(wsA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsB, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsA, 'src', 'local.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wsB, 'src', 'secret.mjs'), 'export const b = 2;\n', 'utf8');

    const traversalKey = '../ws-b/src/secret.mjs';
    const localLegacyKey = 'src/local.mjs';
    const nowIso = new Date().toISOString();

    writePriorsFile(cacheDir, {
      version: '4.2',
      updatedAt: nowIso,
      priors: {},
      tierPriors: {},
      gradePriors: {},
      fileFragility: {
        [traversalKey]: { file: traversalKey, alpha: 4, beta: 5.5, runs: 3, failures: 3, dependentsCount: 2, linesCount: 100, updatedAt: nowIso },
        [localLegacyKey]: { file: localLegacyKey, alpha: 4, beta: 4, runs: 2, failures: 2, dependentsCount: 1, linesCount: 50, updatedAt: nowIso },
      },
    });

    const summaryA = getBayesianSummary(wsA);
    const listedFilesA = summaryA.fragileFiles.map((f) => f.file);
    assert.equal(listedFilesA.includes(traversalKey), false, 'getBayesianSummary(wsA) must NOT include sibling traversal key');
    assert.equal(listedFilesA.includes(localLegacyKey), true, 'getBayesianSummary(wsA) should still include legitimate in-workspace legacy key');

    resetBayesianPriors({ workspaceRoot: wsA, onlyFragility: true });
    const afterReset = readPriorsFile(cacheDir);
    assert.equal(Object.hasOwn(afterReset.fileFragility, localLegacyKey), false, 'Scoped reset should delete wsA legacy key');
    assert.equal(Object.hasOwn(afterReset.fileFragility, traversalKey), true, 'Scoped reset on wsA must NOT delete traversal key pointing outside wsA');
  });
});

test('AUD-264: uppercase/mixed-case prototype keys are rejected before mutating fileFragility', () => {
  withIsolatedCacheDir((cacheDir) => {
    resetBayesianPriors();

    for (const badPath of ['__PROTO__', 'CONSTRUCTOR', 'Prototype', '__DEFINEGETTER__', '__lookupSetter__', 'ToString']) {
      const res = recordFileFragility({ filePath: badPath, success: false });
      assert.equal(res, null, `recordFileFragility must reject ${badPath}`);
    }

    const disk = readPriorsFile(cacheDir);
    assert.equal(Object.getPrototypeOf(disk.fileFragility), Object.prototype);
    assert.equal(Object.keys(disk.fileFragility).length, 0);
    assert.equal(({}).alpha, undefined, 'Object.prototype must not be polluted');
  });
});

test('AUD-265: recordFileFragility validates malformed prior entries and migrates mixed-case legacyKey on Windows', () => {
  withIsolatedCacheDir((cacheDir) => {
    const ws = makeTempDir('amr-aud265-ws-');
    const absWs = path.resolve(ws);
    const normWs = process.platform === 'win32' ? absWs.toLowerCase() : absWs;
    const wsHash = createHash('sha1').update(normWs).digest('hex').slice(0, 8);
    const nowIso = new Date().toISOString();

    const strBetaKey = `${wsHash}:src/str-beta.mjs`;
    const nullBetaKey = `${wsHash}:src/null-beta.mjs`;
    const zeroPriorKey = `${wsHash}:src/zero-prior.mjs`;
    const mixedLegacyKey = `${wsHash}:src/MixedCase.mjs`;
    const lowerStorageKey = `${wsHash}:src/mixedcase.mjs`;

    writePriorsFile(cacheDir, {
      version: '4.2',
      updatedAt: nowIso,
      priors: {},
      tierPriors: {},
      gradePriors: {},
      fileFragility: {
        [strBetaKey]: { file: 'src/str-beta.mjs', alpha: 4, beta: '1', runs: 1, failures: 0, updatedAt: nowIso },
        [nullBetaKey]: { file: 'src/null-beta.mjs', alpha: 4, beta: null, runs: 1, failures: 0, updatedAt: nowIso },
        [zeroPriorKey]: { file: 'src/zero-prior.mjs', alpha: 0, beta: 0, runs: 1, failures: 1, updatedAt: nowIso },
        [mixedLegacyKey]: { file: 'src/MixedCase.mjs', alpha: 6, beta: 2.5, runs: 3, failures: 1, dependentsCount: 2, linesCount: 90, updatedAt: nowIso },
      },
    });

    // 1. String beta must not throw TypeError on .toFixed(3); resets to Beta(4,1) then adds 1.5 -> 2.5
    const r1 = recordFileFragility({ filePath: 'src/str-beta.mjs', workspaceRoot: ws, success: false });
    assert.ok(r1 && Number.isFinite(r1.alpha) && Number.isFinite(r1.beta));
    assert.equal(r1.alpha, 4);
    assert.equal(r1.beta, 2.5);

    // 2. Null beta must not produce NaN
    const r2 = recordFileFragility({ filePath: 'src/null-beta.mjs', workspaceRoot: ws, success: false });
    assert.ok(r2 && Number.isFinite(r2.alpha) && Number.isFinite(r2.beta));
    assert.equal(r2.alpha, 4);
    assert.equal(r2.beta, 2.5);

    // 3. { alpha: 0, beta: 0 } must reset to default Beta(4, 1) before recording success -> Beta(5, 1)
    const r3 = recordFileFragility({ filePath: 'src/zero-prior.mjs', workspaceRoot: ws, success: true });
    assert.equal(r3.alpha, 5);
    assert.equal(r3.beta, 1);

    // 4. On Windows, mixed-case legacyKey migrates cleanly into lowercase storageKey without duplicates
    const r4 = recordFileFragility({ filePath: 'src/MixedCase.mjs', workspaceRoot: ws, success: true });
    assert.ok(r4);
    assert.equal(r4.alpha, 7, 'Migrated entry should preserve prior alpha=6 and increment to 7');
    assert.equal(r4.beta, 2.5);
    assert.equal(r4.runs, 4);
    if (process.platform === 'win32') {
      const disk = readPriorsFile(cacheDir);
      assert.equal(Object.hasOwn(disk.fileFragility, lowerStorageKey), true);
      assert.equal(Object.hasOwn(disk.fileFragility, mixedLegacyKey), false, 'Old mixed-case legacyKey should be deleted after migration');
    }
  });
});

test('AUD-267: time decay does not revert a recovered hub file back to permanent isFragile=true', () => {
  withIsolatedCacheDir((cacheDir) => {
    const ws = makeTempDir('amr-aud267-ws-');
    const hubFile = path.join(ws, 'core-hub.mjs');
    fs.writeFileSync(hubFile, 'export const hub = true;\n', 'utf8');

    // 1. Hub file (deps=5 -> 25 pts, lines=450 -> 15 pts, structural base = 40) fails once -> fragile
    recordFileFragility({ filePath: hubFile, workspaceRoot: ws, success: false, dependentsCount: 5, linesCount: 450 });
    const afterFail = evaluateFileFragility({ filePath: hubFile, workspaceRoot: ws, dependentsCount: 5, linesCount: 450 });
    assert.equal(afterFail.isFragile, true, `Freshly failed hub should be fragile, got score=${afterFail.fragilityScore}`);

    // 2. Hub file succeeds 20 times -> recovers to isFragile = false
    for (let i = 0; i < 20; i++) {
      recordFileFragility({ filePath: hubFile, workspaceRoot: ws, success: true, dependentsCount: 5, linesCount: 450 });
    }
    const afterRecovery = evaluateFileFragility({ filePath: hubFile, workspaceRoot: ws, dependentsCount: 5, linesCount: 450 });
    assert.equal(afterRecovery.isFragile, false, `Recovered hub should not be fragile, got score=${afterRecovery.fragilityScore}`);

    // 3. Simulate 90 days untouched so time decay pulls Beta(24, 2.5) back toward Beta(4, 1)
    const disk = readPriorsFile(cacheDir);
    const ninetyDaysAgoIso = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    for (const k of Object.keys(disk.fileFragility)) {
      disk.fileFragility[k].updatedAt = ninetyDaysAgoIso;
      delete disk.fileFragility[k].decayedAt;
    }
    writePriorsFile(cacheDir, disk);

    const afterDecay = evaluateFileFragility({ filePath: hubFile, workspaceRoot: ws, dependentsCount: 5, linesCount: 450 });
    assert.equal(afterDecay.isFragile, false, `Time-decayed recovered hub must remain non-fragile, got score=${afterDecay.fragilityScore}`);
    assert.ok(afterDecay.fragilityScore <= afterRecovery.fragilityScore, `Decayed score (${afterDecay.fragilityScore}) must not rebound above recovered score (${afterRecovery.fragilityScore})`);
    assert.equal(afterDecay.fragilityScore, 40, `Expected convergence to structural base 40, got ${afterDecay.fragilityScore}`);
  });
});
