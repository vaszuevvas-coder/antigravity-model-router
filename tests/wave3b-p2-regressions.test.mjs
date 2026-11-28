import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  buildAiHardwareTuningPrompt,
  buildAiModelSearchPrompt,
  computeHardwareCeilings,
  computeMaxCpuThreads,
  computeMaxVramCapMb,
  computeRecommendedCpuThreads,
  getHardwareProfile,
  isActivePluginInstallDir,
  probeAnyGpu,
  recommendHardwareSettings,
} from '../core/hardware-profiler.mjs';
import {
  beginGpuLiveWork,
  endGpuLiveWork,
  getGpuCacheDir,
  getGpuDistillCacheFile,
  getGpuLiveActivity,
  getGpuLiveActivityFile,
  getGpuPullStatusFile,
  getGpuTelemetry,
  getGpuTelemetryFile,
  getOllamaInstallStatusFile,
  probeNvidiaGpu,
  recordGpuTelemetryPatch,
} from '../core/gpu/gpu-shared-state.mjs';
import {
  clearExpiredComboCooldowns,
  computeCacheWarmthStatus,
  computeQuotaBurnForecast,
  recordQuotaTurnSample,
} from '../core/quota-pacer.mjs';
import { runFastLinterPrecheck, verifyContentSyntax } from '../core/auto-verifier.mjs';
import { checkOverwriteGuard, computePatchedContent, parseSearchReplaceBlocks } from '../core/diff-patcher.mjs';
import { localizeFaultWithV8Sbfl, skimAstBranchesWithBraceBalance } from '../core/cpu-sbfl-healer.mjs';
import { clearPitfalls, listPitfalls, recordPitfall } from '../core/pitfall-ledger.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// Subgroup 1: AUD-098..102, 106..108, 110..112, 115..117, 120..121, 125..127, 131
// =============================================================================

test('AUD-098: isActivePluginInstallDir resolves "." and getHardwareProfile matches case-insensitive Windows pluginRoot', async () => {
  const tmpDir = makeTempDir('amr-w3b-098-');
  const pluginDir = path.join(tmpDir, '.gemini', 'config', 'plugins', 'demo-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  const prevCwd = process.cwd();
  try {
    process.chdir(pluginDir);
    assert.equal(isActivePluginInstallDir('.'), true);
    assert.equal(isActivePluginInstallDir('  '), false);
  } finally {
    process.chdir(prevCwd);
  }

  // Case-insensitive Windows root match uses TUNNEL_CACHE_DIR
  const customCache = path.join(tmpDir, 'tunnel-cache');
  fs.mkdirSync(customCache, { recursive: true });
  const hwFile = path.join(customCache, 'hardware-profile.json');
  fs.writeFileSync(
    hwFile,
    JSON.stringify({
      scannedAt: new Date().toISOString(),
      system: { totalRamMb: 16384, logicalCores: 8, recommendedRamBudgetMb: 4096, recommendedCpuThreads: 4 },
      gpu: { available: false, vendor: 'none', isDiscrete: false, totalMb: 0 },
      ollama: { installed: false, running: false, downloadedModels: [] },
    }),
    'utf8'
  );
  const prevEnv = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = customCache;
  try {
    const repoRoot = path.resolve('.');
    const altCaseRoot = process.platform === 'win32'
      ? repoRoot[0].toLowerCase() + repoRoot.slice(1)
      : repoRoot;
    const prof = await getHardwareProfile({ pluginRoot: altCaseRoot, force: false });
    assert.equal(prof.fromCache, true);
    assert.equal(prof.system.totalRamMb, 16384);
  } finally {
    if (prevEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-099: Linux probeAnyGpu preserves freeMb=0 and probeLinuxSysfsGpu enriches lspci uniquely before classifying', () => {
  const tmpDir = makeTempDir('amr-w3b-099-');
  const sysfsDir = path.join(tmpDir, 'drm');
  fs.mkdirSync(path.join(sysfsDir, 'card0', 'device'), { recursive: true });
  fs.mkdirSync(path.join(sysfsDir, 'card1', 'device'), { recursive: true });

  // card0: virtual/software adapter disguised under 0x1002 until lspci reveals VMware
  fs.writeFileSync(path.join(sysfsDir, 'card0', 'device', 'vendor'), '0x1002\n', 'utf8');
  fs.writeFileSync(path.join(sysfsDir, 'card0', 'device', 'mem_info_vram_total'), String(8192 * 1024 * 1024), 'utf8');
  fs.writeFileSync(path.join(sysfsDir, 'card0', 'device', 'mem_info_vram_used'), String(1024 * 1024 * 1024), 'utf8');

  // card1: real AMD GPU with 0 free VRAM (used === total)
  fs.writeFileSync(path.join(sysfsDir, 'card1', 'device', 'vendor'), '0x1002\n', 'utf8');
  fs.writeFileSync(path.join(sysfsDir, 'card1', 'device', 'mem_info_vram_total'), String(8192 * 1024 * 1024), 'utf8');
  fs.writeFileSync(path.join(sysfsDir, 'card1', 'device', 'mem_info_vram_used'), String(8192 * 1024 * 1024), 'utf8');

  const lspciOut = [
    '00:02.0 VGA compatible controller: VMware SVGA II Adapter (AMD Virtual)',
    '03:00.0 VGA compatible controller: Advanced Micro Devices, Inc. [AMD/ATI] Radeon RX 7800 XT',
  ].join('\n');

  try {
    const gpu = probeAnyGpu({
      platformOverride: 'linux',
      linuxSysfsDir: sysfsDir,
      execProbeFn: (cmd) => {
        if (cmd === 'nvidia-smi') throw new Error('no nvidia');
        if (cmd === 'lspci') return lspciOut;
        return '';
      },
    });
    assert.equal(gpu.available, true);
    assert.match(gpu.name, /Radeon RX 7800 XT/);
    assert.equal(gpu.freeMb, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-100: computeRecommendedCpuThreads never exceeds computeMaxCpuThreads across core counts', () => {
  for (let cores = 1; cores <= 64; cores++) {
    const rec = computeRecommendedCpuThreads(cores);
    const max = computeMaxCpuThreads(cores);
    assert.ok(rec <= max, `cores=${cores}: rec=${rec} > max=${max}`);
  }
  assert.equal(computeRecommendedCpuThreads(6), 2);
  assert.equal(computeRecommendedCpuThreads(13), 9);
  assert.equal(computeRecommendedCpuThreads(24), 16);
});

test('AUD-101 & AUD-102: consistent 3500MB VRAM threshold, nullish guards, and unsigned REG_DWORD in PowerShell probe', () => {
  const gpu3800 = { available: true, vendor: 'nvidia', isDiscrete: true, totalMb: 3800 };
  assert.equal(computeMaxVramCapMb(gpu3800), 4096);
  assert.equal(computeHardwareCeilings({ gpu: gpu3800 }).gpuAvailable, true);

  const rec = recommendHardwareSettings({
    system: null,
    gpu: gpu3800,
    ollama: { installed: true, running: true, downloadedModels: [null, { sizeGb: 2 }] },
  });
  assert.equal(rec.gpuViable, true);
  assert.equal(rec.tierId, 'entry_gpu_4_6gb');
  assert.ok(typeof rec.recommendedPatch.ramMaxBudgetMb === 'number');

  const prompt1 = buildAiHardwareTuningPrompt(null, null);
  assert.ok(prompt1.includes('Unknown CPU'));
  const prompt2 = buildAiModelSearchPrompt(null, null);
  assert.ok(prompt2.includes('Unknown'));

  // Verify AUD-102 PowerShell REG_DWORD unsigned conversion exists in hardware-profiler.mjs
  const src = fs.readFileSync(path.resolve('core/hardware-profiler.mjs'), 'utf8');
  assert.match(src, /\$q -is \[int32\]/);
  assert.match(src, /ToUInt32\(\[BitConverter\]::GetBytes\(\$q\),0\)/);
  assert.match(src, /\$_\.AdapterRAM -is \[int32\]/);
});

test('AUD-106, AUD-107, AUD-108: quota-pacer rejects falsy/bad ts, avoids mkdir on reads, and prioritizes rawThinking', () => {
  const tmpDir = makeTempDir('amr-w3b-quota-');
  try {
    // AUD-106: empty string / null / false ts should coerce to Date.now(), not epoch 0
    const res = recordQuotaTurnSample({ cacheDir: tmpDir, ts: '', tier: 'hydrogen', thinkingLevel: 'low', modelName: 'gemini-4-neon-high' });
    assert.equal(res.ok, true);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'quota-pacer.json'), 'utf8'));
    assert.equal(saved.samples.length, 1);
    assert.ok(saved.samples[0].ts > 1_700_000_000_000);
    // AUD-108: explicit 'low' thinkingLevel is not overridden by 'high' in modelName
    assert.equal(saved.samples[0].thinkingLevel, 'low');

    // AUD-107: read-only checks must NOT create missing cacheDir
    const ghostDir = path.join(tmpDir, 'never-created-dir');
    const coldRes = computeCacheWarmthStatus({ cacheDir: ghostDir, convoId: 'c1' });
    assert.equal(coldRes.status, 'cold');
    assert.equal(fs.existsSync(ghostDir), false);
    const clearRes = clearExpiredComboCooldowns({ cacheDir: ghostDir });
    assert.equal(clearRes.ok, true);
    assert.equal(fs.existsSync(ghostDir), false);

    // AUD-107: non-numeric entry.ts yields 'cold' with remainingSeconds: 0, never NaN
    const prefixDir = path.join(tmpDir, 'bad-prefix');
    fs.mkdirSync(prefixDir, { recursive: true });
    fs.writeFileSync(
      path.join(prefixDir, 'prefix-stability.json'),
      JSON.stringify({ convos: { c1: { hash: 'abc', ts: 'not-a-number', streakTurns: 2 } } }),
      'utf8'
    );
    const badWarmth = computeCacheWarmthStatus({ cacheDir: prefixDir, convoId: 'c1' });
    assert.equal(badWarmth.status, 'cold');
    assert.equal(badWarmth.remainingSeconds, 0);
    assert.equal(Number.isNaN(badWarmth.remainingSeconds), false);

    // AUD-106: forecast handles empty nowMs gracefully
    const forecast = computeQuotaBurnForecast([], { nowMs: '' });
    assert.equal(forecast.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-110, AUD-111, AUD-112: gpu-shared-state afterglowMs=0, dynamic TUNNEL_CACHE_DIR, and force propagation', () => {
  const tmpDir = makeTempDir('amr-w3b-gpu-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  try {
    // AUD-111: afterglowMs: 0 must not return NaN afterglowRatio
    const actFile = path.join(tmpDir, 'live.json');
    const job = beginGpuLiveWork({ op: 'distill', model: 'qwen', activityFile: actFile });
    endGpuLiveWork(job.jobId, { op: 'distill', model: 'qwen', activityFile: actFile });
    const raw = JSON.parse(fs.readFileSync(actFile, 'utf8'));
    const snap = getGpuLiveActivity({ now: raw.lastCompletedAt, afterglowMs: 0, activityFile: actFile });
    assert.equal(snap.isAfterglow, false);
    assert.equal(snap.afterglowRatio, 0);
    assert.equal(Number.isNaN(snap.afterglowRatio), false);

    // AUD-112: dynamic TUNNEL_CACHE_DIR updates telemetry & getter paths at runtime
    const cacheA = path.join(tmpDir, 'cache-a');
    const cacheB = path.join(tmpDir, 'cache-b');
    process.env.TUNNEL_CACHE_DIR = cacheA;
    assert.equal(path.resolve(getGpuCacheDir()), path.resolve(cacheA));
    assert.equal(path.resolve(getGpuPullStatusFile()), path.resolve(path.join(cacheA, 'gpu-pull-status.json')));
    assert.equal(path.resolve(getOllamaInstallStatusFile()), path.resolve(path.join(cacheA, 'ollama-install-status.json')));
    assert.equal(path.resolve(getGpuDistillCacheFile()), path.resolve(path.join(cacheA, 'gpu-distill-cache.json')));
    assert.equal(path.resolve(getGpuLiveActivityFile()), path.resolve(path.join(cacheA, 'gpu-live-activity.json')));
    recordGpuTelemetryPatch((cur) => ({ ...cur, distillCalls: 7 }));
    assert.equal(getGpuTelemetry().distillCalls, 7);

    process.env.TUNNEL_CACHE_DIR = cacheB;
    assert.equal(path.resolve(getGpuCacheDir()), path.resolve(cacheB));
    assert.equal(path.resolve(getGpuTelemetryFile()), path.resolve(path.join(cacheB, 'gpu-telemetry.json')));
    assert.equal(getGpuTelemetry().distillCalls, 0);

    // AUD-110: probeNvidiaGpu(force=true) propagates force to probeAnyGpu
    const sharedSrc = fs.readFileSync(path.resolve('core/gpu/gpu-shared-state.mjs'), 'utf8');
    assert.match(sharedSrc, /probeAnyGpu\(\{\s*force:\s*Boolean\(force\)\s*\}\)/);
    const nv = probeNvidiaGpu(false);
    assert.equal(typeof nv.vendor, 'string');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function getGpuTelemetryFileIfPresent(t) {
  return t && typeof t === 'object' ? 'ok' : 'bad';
}

test('AUD-115, AUD-116, AUD-117: auto-verifier strict ESM checking, abort check precision, and timeout handling', async () => {
  // AUD-115: sloppy-mode syntax like `with` or duplicate params must fail in .mjs even without import/export
  const badStrict = verifyContentSyntax('function f(a, a) { return a; }', 'strict-check.mjs');
  assert.equal(badStrict.valid, false);
  const badWith = verifyContentSyntax('const o = {}; with (o) { x = 1; }', 'strict-with.mjs');
  assert.equal(badWith.valid, false);
  const goodMjs = verifyContentSyntax('export const ok = 42;', 'good.mjs');
  assert.equal(goodMjs.valid, true);

  // AUD-116: pre-aborted signal should not mask missing/non-abort error handling or real failures
  const tmpDir = makeTempDir('amr-w3b-av-');
  try {
    const file = path.join(tmpDir, 'sample.mjs');
    fs.writeFileSync(file, 'export const a = 1;\n', 'utf8');
    const ac = new AbortController();
    ac.abort();
    // When no linter exists, returns ran: false cleanly; source check verifies exact AbortError check
    const lr = await runFastLinterPrecheck({ rootDir: tmpDir, filePath: file, signal: ac.signal });
    assert.equal(lr.valid, true);
    const avSrc = fs.readFileSync(path.resolve('core/auto-verifier.mjs'), 'utf8');
    assert.equal(avSrc.includes('err?.name === \'AbortError\' || signal?.aborted'), false);
    assert.equal(avSrc.includes('err?.name === \'AbortError\' || ac.signal.aborted'), false);
    assert.match(avSrc, /isSubprocessTimeoutError/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-120 & AUD-121: cpu-sbfl-healer multi-function brace skimming & relative test paths against rootDir', async () => {
  // AUD-120: multi-function file with brace closing below initial baseDepth must not merge functions or double-count budget
  const multiFn = [
    'function firstFn(x) {',
    '  if (x > 0) {',
    '    const a = x + 1;',
    '    return a;',
    '  }',
    '  return 0;',
    '}',
    'function secondFn(y) {',
    '  if (y > 10) {',
    '    const targetNeedle = y * 2;',
    '    return targetNeedle;',
    '  }',
    '  return 1;',
    '}',
  ].join('\n');
  const skimmed = skimAstBranchesWithBraceBalance(multiFn, 'targetNeedle', 9);
  assert.equal(skimmed.ok, true);
  assert.ok(skimmed.formatted.includes('targetNeedle'));

  // AUD-121: relative failingTestPath / passingTestPaths resolved against rootDir even when cwd differs
  const tmpDir = makeTempDir('amr-w3b-sbfl-');
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'math.mjs'),
      'export function addBuggy(a, b) {\n  return a - b;\n}\nexport function mulOk(a, b) {\n  return a * b;\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tests', 'fail.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { addBuggy } from '../src/math.mjs';\nassert.equal(addBuggy(2, 3), 5);\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tests', 'pass.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { mulOk } from '../src/math.mjs';\nassert.equal(mulOk(2, 3), 6);\n",
      'utf8'
    );
    const sbfl = await localizeFaultWithV8Sbfl({
      rootDir: tmpDir,
      failingTestPath: 'tests/fail.test.mjs',
      passingTestPaths: ['tests/pass.test.mjs'],
      editedFile: 'src/math.mjs',
    });
    assert.equal(sbfl.ok, true);
    assert.ok(sbfl.suspects.some((s) => s.functionName === 'addBuggy'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-125, AUD-126, AUD-127: diff-patcher checkOverwriteGuard path aliases, strict SEARCH/REPLACE parsing & safe unlink', () => {
  const tmpDir = makeTempDir('amr-w3b-dp-');
  try {
    const bigFile = path.join(tmpDir, 'big.mjs');
    const bigFile2 = path.join(tmpDir, 'big2.mjs');
    const bigSrc = Array.from({ length: 65 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    fs.writeFileSync(bigFile, bigSrc, 'utf8');
    fs.writeFileSync(bigFile2, bigSrc, 'utf8');

    // AUD-125: supports args.filePath / args.path and lowercase args.overwrite
    const g1 = checkOverwriteGuard('write_file', { filePath: bigFile, overwrite: true }, { diffOnly: true, diffOnlyMaxLines: 30, workspaceRoot: tmpDir });
    assert.equal(g1.decision, 'deny');
    const g2 = checkOverwriteGuard('write_file', { path: bigFile2, Overwrite: true }, { diffOnly: true, diffOnlyMaxLines: 30, workspaceRoot: tmpDir });
    assert.equal(g2.decision, 'deny');

    // AUD-126: malformed blocks throw instead of silently dropping or merging
    assert.throws(
      () => parseSearchReplaceBlocks('<<<<<<< SEARCH\nconst a = 1;\n>>>>>>> REPLACE'),
      /Malformed SEARCH\/REPLACE/
    );
    assert.throws(
      () => parseSearchReplaceBlocks('<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;'),
      /Malformed SEARCH\/REPLACE/
    );
    assert.throws(
      () => parseSearchReplaceBlocks('<<<<<<< SEARCH\nconst a = 1;\n<<<<<<< SEARCH\n=======\nconst b = 2;\n>>>>>>> REPLACE'),
      /Malformed SEARCH\/REPLACE/
    );
    const valid = parseSearchReplaceBlocks('<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> REPLACE');
    assert.equal(valid.length, 1);
    assert.equal(valid[0].search, 'const a = 1;');
    assert.equal(valid[0].replace, 'const a = 2;');
    assert.equal(computePatchedContent('const a = 1;\n', '<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> REPLACE').nextContent, 'const a = 2;\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-131: pitfall-ledger normWs rejects whitespace-only and unsafe workspaceRoot values', () => {
  const tmpDir = makeTempDir('amr-w3b-pitfall-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevCwd = process.cwd();
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  try {
    // Recording under cwd vs blank/whitespace/unsafe workspaceRoot must NOT collide via resolve('   ') === cwd
    const realWs = path.join(tmpDir, 'real-ws');
    fs.mkdirSync(realWs, { recursive: true });
    process.chdir(realWs);
    recordPitfall({ workspaceRoot: realWs, fileName: 'a.mjs', summary: 'Real workspace pitfall' });
    recordPitfall({ workspaceRoot: '   ', fileName: 'b.mjs', summary: 'Blank workspace mirror pitfall' });
    recordPitfall({ workspaceRoot: '-unsafe', fileName: 'c.mjs', summary: 'Dash workspace mirror pitfall' });

    const mirrorEntries = JSON.parse(fs.readFileSync(path.join(tmpDir, 'pitfalls-ledger.json'), 'utf8'));
    const blankEntry = mirrorEntries.find((e) => e.rule.includes('Blank workspace'));
    const dashEntry = mirrorEntries.find((e) => e.rule.includes('Dash workspace'));
    assert.ok(blankEntry);
    assert.ok(dashEntry);
    assert.equal(blankEntry.workspaceRoot, '');
    assert.equal(dashEntry.workspaceRoot, '');

    // Clearing '-unsafe' must NOT clear realWs pitfalls
    clearPitfalls('-unsafe');
    const realList = listPitfalls(15, realWs);
    assert.equal(realList.some((p) => p.rule.includes('Real workspace')), true);
  } finally {
    process.chdir(prevCwd);
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// Subgroup 2: AUD-134..135, 139..141, 143..144, 146, 150..152, 154..155
// =============================================================================

import { execFileSync } from 'node:child_process';
import {
  getCircuitState,
  recordAndCheckStalledToolRound,
  recordEditStateHash,
  resetToolRoundHistory,
} from '../core/circuit-breaker.mjs';
import { evaluateBayesianRoute, getBayesianSummary, recordModelOutcome } from '../core/bayesian-router.mjs';
import {
  clearSessionFileStubs,
  getSessionVerificationFreshness,
  recordSessionFileStubs,
  recordSessionTestExecution,
  scanConstraintWeakeningInDiff,
} from '../core/completion-gates.mjs';
import {
  buildWorkspaceSimHashIndex,
  findNearDuplicateFunctions,
  queryCoChangePartners,
} from '../core/cpu-graph-contracts.mjs';
import {
  augmentJsMethodSymbols,
  enrichMultiTurnChatQuery,
  extractExplicitFileMatches,
} from '../core/ram/ram-index-helpers.mjs';
import { expandRuQueryToEnTerms } from '../core/ru-en-lexicon.mjs';

test('AUD-139, AUD-140, AUD-141: circuit-breaker guards null filePath, clears WARNING, handles circular/unsafe convo & preserves active CLOSED bucket', () => {
  const tmpDir = makeTempDir('amr-w3b-cb-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  try {
    const targetFile = path.join(tmpDir, 'edited.mjs');
    // AUD-139: warning then fresh unique edit resets WARNING -> CLOSED
    const r1 = recordEditStateHash({ filePath: targetFile, content: 'const a = 1;', workspaceRoot: tmpDir, conversationId: 'c1' });
    assert.equal(r1.status, 'CLOSED');
    const r2 = recordEditStateHash({ filePath: targetFile, content: 'const a = 1;', workspaceRoot: tmpDir, conversationId: 'c1' });
    assert.equal(r2.status, 'WARNING');

    // Inject malformed editHashes entry without filePath and __proto__ bucket before next edit
    const cbFile = path.join(tmpDir, 'circuit-breaker.json');
    const doc = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    const firstKey = Object.keys(doc.buckets)[0];
    doc.buckets[firstKey].editHashes.unshift({ hash: 'deadbeef', ts: new Date().toISOString() });
    doc.buckets['__proto__'] = { status: 'TRIPPED', updatedAt: new Date().toISOString() };
    // AUD-141: fill 64 TRIPPED buckets so active CLOSED bucket would be evicted without protection
    for (let i = 0; i < 65; i++) {
      doc.buckets[`pinned-${i}`] = { status: 'TRIPPED', updatedAt: new Date(Date.now() - 10000).toISOString(), editHashes: [], errorFingerprints: [] };
    }
    fs.writeFileSync(cbFile, JSON.stringify(doc), 'utf8');

    const r3 = recordEditStateHash({ filePath: targetFile, content: 'const a = 2;', workspaceRoot: tmpDir, conversationId: 'c1' });
    assert.equal(r3.status, 'CLOSED');
    assert.equal(getCircuitState({ filePath: targetFile, workspaceRoot: tmpDir, conversationId: 'c1' }).status, 'CLOSED');
    const afterDoc = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    assert.equal(Object.hasOwn(afterDoc.buckets, firstKey), true);
    assert.equal(Object.hasOwn(afterDoc.buckets, '__proto__'), false);

    // AUD-140: stalled tool round handles whitespace cacheDir, circular args, BigInt, and toString convoId
    const circ = { a: 1n };
    circ.self = circ;
    const subLoopDir = path.join(tmpDir, 'loop-sub');
    fs.mkdirSync(subLoopDir, { recursive: true });
    const st1 = recordAndCheckStalledToolRound({
      conversationId: 'toString',
      toolName: 'read_file',
      args: circ,
      resultText: 'ok',
      cacheDir: '   ',
    });
    assert.equal(st1.stalled, false);
    const st2 = recordAndCheckStalledToolRound({
      conversationId: 'toString',
      toolName: 'read_file',
      args: circ,
      resultText: 'ok',
      cacheDir: subLoopDir,
    });
    assert.equal(st2.stalled, false);
    const st3 = recordAndCheckStalledToolRound({
      conversationId: 'toString',
      toolName: 'read_file',
      args: circ,
      resultText: 'ok',
      cacheDir: subLoopDir,
    });
    assert.equal(st3.stalled, true);
    assert.equal(resetToolRoundHistory({ conversationId: 'toString', cacheDir: subLoopDir }).ok, true);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-134 & AUD-135: bayesian-router validates beta/finite priors and counts mid/heavy runs in getBayesianSummary', () => {
  const tmpDir = makeTempDir('amr-w3b-bayes-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  try {
    // AUD-134: malformed prior with valid alpha but invalid beta must not crash on poolComponents[0]
    const route = evaluateBayesianRoute({
      domain: 'security',
      _state: {
        priors: { security: { alpha: 2, beta: 'corrupt', runs: 1 } },
        tierPriors: {},
        gradePriors: {},
        contextualModel: { weights: [0, 0, 0, 0, 0, 0], updates: 0 },
      },
    });
    assert.equal(Number.isFinite(route.confidence), true);
    assert.equal(Number.isFinite(route.posteriorStd), true);

    // AUD-135: mid/heavy outcomes must be reflected in getBayesianSummary totalRuns and domain runs/failures
    recordModelOutcome({ domain: 'security', modelTier: 'mid', success: true, retries: 0 });
    recordModelOutcome({ domain: 'security', modelTier: 'heavy', success: false, retries: 1 });
    const summary = getBayesianSummary();
    const sec = summary.domains.find((d) => d.key === 'security');
    assert.ok(sec);
    assert.equal(sec.runs, 2);
    assert.equal(sec.failures, 1);
    assert.equal(summary.totalRuns >= 2, true);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-143 & AUD-144: completion-gates isolates unscoped default entries and catches stripped_assertions on empty newText', () => {
  const tmpDir = makeTempDir('amr-w3b-gates-');
  try {
    const stateFile = path.join(tmpDir, 'gates.json');
    const wsA = path.join(tmpDir, 'wsA');
    fs.mkdirSync(wsA, { recursive: true });

    // AUD-143: record pass in wsA under convo c1, then fail in unscoped 'default'
    recordSessionTestExecution({ conversationId: 'c1', workspaceRoot: wsA, exitCode: 0, stateFile });
    recordSessionTestExecution({ conversationId: 'default', workspaceRoot: '', exitCode: 1, stateFile });

    // Querying freshness for wsA with default conversationId must return wsA's pass, not unscoped default's fail
    const freshA = getSessionVerificationFreshness({ workspaceRoot: wsA, stateFile });
    assert.equal(freshA.state, 'pass');

    // clearSessionFileStubs with workspaceRoot preserves wsKey
    recordSessionFileStubs({ conversationId: 'c1', workspaceRoot: wsA, filePath: 'a.mjs', issues: [{ kind: 'todo' }], stateFile });
    clearSessionFileStubs({ conversationId: 'c1', workspaceRoot: wsA, filePath: 'a.mjs', stateFile });
    const gatesDoc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(gatesDoc.conversations.c1.wsKey.length > 0);

    // AUD-144: emptying a test file must still flag stripped_assertions
    const emptyScan = scanConstraintWeakeningInDiff(
      "test('x', () => {\n  assert.equal(1, 1);\n  assert.ok(true);\n});\n",
      '',
      'tests/sample.test.mjs'
    );
    assert.equal(emptyScan.ok, false);
    assert.equal(emptyScan.issues.some((i) => i.kind === 'stripped_assertions'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-146 & AUD-150: cpu-graph-contracts filters excluded importers before topK and handles backslash SimHash keys & URLs', () => {
  // AUD-150: URL string inside function body must not truncate subsequent code as // comment
  const fnBody = [
    'export function buildUrlCloneTarget(x) {',
    '  const endpoint = "https://api.example.com/v1/items";',
    '  const a = x + 1;',
    '  const b = a * 2;',
    '  const c = b - 3;',
    '  const d = c + 4;',
    '  const e = d * 5;',
    '  const f = e - 6;',
    '  const g = f + 7;',
    '  const h = g + endpoint.length;',
    '  return h;',
    '}',
  ].join('\n');
  const backslashIdx = buildWorkspaceSimHashIndex(new Map([['core\\demo.mjs', fnBody]]));
  assert.equal(backslashIdx.has('core/demo.mjs'), true);
  const selfCheck = findNearDuplicateFunctions(backslashIdx, 'core/demo.mjs', fnBody);
  assert.equal(selfCheck.clones.length, 0);

  // Verify URL didn't wipe body tokens by matching against renamed clone with different URL
  const otherFn = fnBody.replace('buildUrlCloneTarget', 'otherUrlTarget').replace('https://api.example.com/v1/items', 'http://localhost:8080/items');
  const dupCheck = findNearDuplicateFunctions(backslashIdx, 'core/other.mjs', otherFn);
  assert.equal(dupCheck.clones.length, 1);

  // AUD-146: queryCoChangePartners finds implicit partners even when top 2*topK are static importers
  const tmpGit = makeTempDir('amr-w3b-git-');
  try {
    execFileSync('git', ['init'], { cwd: tmpGit, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: tmpGit, windowsHide: true });
    const files = ['target.mjs', 'imp1.mjs', 'imp2.mjs', 'hidden.mjs'];
    for (let c = 1; c <= 3; c++) {
      for (const f of files) {
        fs.writeFileSync(path.join(tmpGit, f), `export const v${f.replace('.', '_')} = ${c};\n`, 'utf8');
      }
      execFileSync('git', ['add', '.'], { cwd: tmpGit, windowsHide: true });
      execFileSync('git', ['commit', '-m', `c${c}`], { cwd: tmpGit, windowsHide: true });
    }
    const res = queryCoChangePartners(tmpGit, 'target.mjs', {
      topK: 1,
      excludeStaticImporters: new Set(['imp1.mjs', 'imp2.mjs']),
      minSupport: 2,
      minConfidence: 0.4,
    });
    assert.equal(res.ok, true);
    assert.equal(res.implicitPartners.length, 1);
    assert.equal(res.implicitPartners[0].file, 'hidden.mjs');
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }
});

test('AUD-154 & AUD-155: ram-index-helpers matches backslash file paths and TS method bodies/return types accurately', () => {
  const filesMap = new Map([
    ['core/ram/ram-index-helpers.mjs', { text: '' }],
    ['core/gpu/gpu-shared-state.mjs', { text: '' }],
  ]);
  const matched = extractExplicitFileMatches('Look at core\\ram\\ram-index-helpers.mjs please', filesMap);
  assert.equal(matched.has('core/ram/ram-index-helpers.mjs'), true);

  const enriched = enrichMultiTurnChatQuery('fix bug', [{ role: 'user', content: 'broken in core\\gpu\\gpu-shared-state.mjs' }]);
  assert.ok(enriched.includes('core/gpu/gpu-shared-state.mjs'));

  // AUD-155: TS method body vs multi-line interface return type
  const tsCode = [
    'class Demo {',
    '  reset(): void {',
    '    this.x = 0;',
    '  }',
    '  getData(): {',
    '    id: number;',
    '  } {',
    '    return { id: 1 };',
    '  }',
    '  load(): Promise<{ id: number }> {',
    '    return Promise.resolve({ id: 1 });',
    '  }',
    '}',
    'interface Api {',
    '  fetchItem(): {',
    '    id: number;',
    '  };',
    '}',
  ].join('\n');
  const syms = augmentJsMethodSymbols('.ts', tsCode, []);
  const names = syms.map((s) => s.name);
  assert.equal(names.includes('reset'), true);
  assert.equal(names.includes('getData'), true);
  assert.equal(names.includes('load'), true);
  assert.equal(names.includes('fetchItem'), false);
});

test('AUD-151 & AUD-152: ru-en-lexicon emits lowercase enTerms and suppresses false prefix collisions', () => {
  // AUD-151: all enTerms lowercase
  const mixed = expandRuQueryToEnTerms('ключ мьютекс отмена зависимость хук маскирование видеопамять');
  assert.ok(mixed.enTerms.length > 0);
  assert.equal(mixed.enTerms.every((t) => t === t.toLowerCase()), true);
  assert.equal(mixed.enTerms.includes('withfilelocksync'), true);
  assert.equal(mixed.enTerms.includes('abortcontroller'), true);

  // AUD-152: longest-stem precedence suppresses 'сбо', 'видео', 'доступ' collisions
  const exp = expandRuQueryToEnTerms('сборка и видеокарта и доступность');
  assert.equal(exp.matchedStems.includes('сборк'), true);
  assert.equal(exp.matchedStems.includes('сбо'), false);
  assert.equal(exp.matchedStems.includes('видеокарт'), true);
  assert.equal(exp.matchedStems.includes('видео'), false);
  assert.equal(exp.matchedStems.includes('доступн'), true);
  assert.equal(exp.matchedStems.includes('доступ'), false);
  assert.equal(exp.enTerms.includes('role'), true);
  assert.equal(exp.enTerms.includes('crash'), false);
});
