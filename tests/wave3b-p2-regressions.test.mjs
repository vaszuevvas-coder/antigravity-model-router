import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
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
  gpuRuntime,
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
    const repoRoot = ROOT_DIR;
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
  const src = fs.readFileSync(path.join(ROOT_DIR, 'core/hardware-profiler.mjs'), 'utf8');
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
    const sharedSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/gpu/gpu-shared-state.mjs'), 'utf8');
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

  // AUD-116 & AUD-117: exercise actual AbortController abort & subprocess timeout catch paths via mock linterSpec
  const tmpDir = makeTempDir('amr-w3b-av-');
  try {
    const file = path.join(tmpDir, 'sample.mjs');
    fs.writeFileSync(file, 'export const a = 1;\n', 'utf8');
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await runFastLinterPrecheck({
      rootDir: tmpDir,
      filePath: file,
      linterSpec: { tool: 'oxlint', bin: process.execPath },
      signal: ac.signal,
    });
    assert.equal(abortedRes.ran, false);
    assert.equal(abortedRes.valid, true);
    assert.equal(abortedRes.aborted, true);

    const slowBin = path.join(tmpDir, process.platform === 'win32' ? 'slow-linter.cmd' : 'slow-linter.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(slowBin, `@echo off\r\n"${process.execPath}" -e "setTimeout(() => {}, 500)"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(slowBin, `#!/bin/sh\n"${process.execPath}" -e "setTimeout(() => {}, 500)"\n`, 'utf8');
      fs.chmodSync(slowBin, 0o755);
    }
    const timedOutRes = await runFastLinterPrecheck({
      rootDir: tmpDir,
      filePath: file,
      timeoutMs: 150,
      linterSpec: { tool: 'oxlint', bin: slowBin },
    });
    assert.equal(timedOutRes.ran, false);
    assert.equal(timedOutRes.valid, true);
    assert.equal(timedOutRes.timedOut, true);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }); } catch {}
  }
});

test('AUD-120 & AUD-121: cpu-sbfl-healer multi-function brace skimming & relative test paths against rootDir', async () => {
  // AUD-120: multi-function file with brace closing below initial baseDepth must not merge functions or double-count budget
  const multiFn = [
    'function firstFn(x) {',
    '  const b1 = x + 1;',
    '  const b2 = b1 + 2;',
    '  const b3 = b2 + 3;',
    '  const b4 = b3 + 4;',
    '  if (x > 0) {',
    '    const a = b4 + 1;',
    '    const c = a + 2;',
    '    return c;',
    '  }',
    '  return 0;',
    '}',
    'function secondFn(y) {',
    '  const s1 = y + 1;',
    '  const s2 = s1 + 2;',
    '  const s3 = s2 + 3;',
    '  if (y > 10) {',
    '    const targetNeedle = s3 * 2;',
    '    return targetNeedle;',
    '  }',
    '  return 1;',
    '}',
  ].join('\n');
  const skimmed = skimAstBranchesWithBraceBalance(multiFn, 'targetNeedle', { maxLines: 16 });
  assert.equal(skimmed.ok, true);
  assert.equal(skimmed.skimmed, true, 'Expanded >20L file must be skimmed under { maxLines: 16 }');
  assert.equal(skimmed.braceBalanced, true, 'Multi-function brace skimming must preserve brace balance');
  assert.ok(skimmed.formatted.includes('targetNeedle'));
  const openBraces = (skimmed.formatted.match(/\{/g) || []).length;
  const closeBraces = (skimmed.formatted.match(/\}/g) || []).length;
  assert.equal(openBraces, closeBraces, 'Skimmed multi-function output must have exact curly-brace balance');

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

    // Clearing '-unsafe' or whitespace must NOT clear realWs pitfalls or global mirror entries
    clearPitfalls('-unsafe');
    clearPitfalls('   ');
    const realList = listPitfalls(15, realWs);
    assert.equal(realList.some((p) => p.rule.includes('Real workspace')), true);
    const mirrorAfter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'pitfalls-ledger.json'), 'utf8'));
    assert.equal(mirrorAfter.some((e) => e.rule.includes('Blank workspace')), true);
    assert.equal(mirrorAfter.some((e) => e.rule.includes('Dash workspace')), true);
    assert.equal(mirrorAfter.some((e) => e.rule.includes('Real workspace')), true);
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
    Object.defineProperty(doc.buckets, '__proto__', {
      value: { status: 'TRIPPED', updatedAt: new Date().toISOString() },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    // AUD-141: fill 64 TRIPPED buckets so active CLOSED bucket would be evicted without protection
    for (let i = 0; i < 65; i++) {
      doc.buckets[`pinned-${i}`] = { status: 'TRIPPED', updatedAt: new Date(Date.now() - 10000).toISOString(), editHashes: [], errorFingerprints: [] };
    }
    const serializedCb = JSON.stringify(doc);
    assert.ok(serializedCb.includes('"__proto__"'), 'Serialized circuit-breaker.json must contain literal __proto__ key');
    fs.writeFileSync(cbFile, serializedCb, 'utf8');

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

// =============================================================================
// Subgroup 3: AUD-177..179, 183..190, 199..201, 203..204, 209..211, 216..218
// =============================================================================

import http from 'node:http';
import {
  canonicalizeJson,
  crushJsonArrayToToon,
  encodeToonTable,
  encodeToonValue,
  flattenNestedConfigToDotPaths,
  toPosixRelPath,
} from '../core/toon-formatter.mjs';
import { checkHistoryCompaction } from '../core/history-compactor.mjs';
import { createShadowCheckpoint, getTurnDiffSummary } from '../core/shadow-guard.mjs';
import {
  clearReadSnapshots,
  computeMyersLineDelta,
  loadReadSnapshot,
  saveReadSnapshot,
} from '../core/cpu-delta-reread.mjs';
import {
  pullSingleOllamaModelWithFallback,
  startOllamaInstallJob,
  warmGgufModelsInHostRam,
} from '../core/gpu/gpu-vram-runtime.mjs';
import {
  clearSessionHandoff,
  formatHandoffForSessionStart,
  recordHandoffGoal,
  updateProjectPassport,
} from '../core/session-handoff.mjs';
import { BackgroundSentinel } from '../core/background-sentinel.mjs';

test('AUD-185..190: toon-formatter prototype safety, special types, crushing, POSIX paths, BigInt/circular & maxEntries=0', () => {
  // AUD-185: __proto__ preserved cleanly & encodeToonTable ignores inherited properties
  const protoObj = JSON.parse('{"__proto__": {"admin": true}, "z": 1, "a": 2}');
  const canon = canonicalizeJson(protoObj);
  assert.ok(canon.includes('"__proto__":{"admin":true}'));
  const tbl = encodeToonTable('rows', [{ a: 1 }], ['a', 'toString']);
  assert.equal(tbl.toon.includes('function toString'), false);

  // AUD-186 & AUD-190: Date, RegExp, Set, Map, circular ref, newline in array, entryCount & maxEntries=0
  const nested = {
    when: new Date('2026-01-02T03:04:05.000Z'),
    rx: /abc/i,
    tags: new Set(['one\ntwo', 'three']),
    kv: new Map([['k1', 'v1']]),
  };
  nested.self = nested;
  const flat = flattenNestedConfigToDotPaths(nested, { maxEntries: 6 });
  assert.equal(flat.ok, true);
  assert.equal(flat.entryCount, 5);
  assert.ok(flat.text.includes('when=2026-01-02T03:04:05.000Z'));
  assert.ok(flat.text.includes('rx=/abc/i'));
  assert.ok(flat.text.includes('tags=[one two, three]'));
  assert.ok(flat.text.includes('kv.k1=v1'));
  assert.ok(flat.text.includes('self=[Circular]'));

  const flatCapped = flattenNestedConfigToDotPaths(nested, { maxEntries: 3 });
  assert.equal(flatCapped.entryCount, 3);
  assert.match(flatCapped.text, /\+2 more entries omitted/);

  const flatZero = flattenNestedConfigToDotPaths({ a: 1, b: 2 }, { maxEntries: 0 });
  assert.equal(flatZero.entryCount, 0);
  assert.match(flatZero.text, /\+2 more entries omitted/);

  // AUD-187 & AUD-189: BigInt/circular safety, sampleKeep=0/maxAnomalies=0, bloated fallback
  const bigCirc = { n: 1n };
  bigCirc.self = bigCirc;
  assert.equal(typeof encodeToonValue([bigCirc]), 'string');

  const rows = [
    { id: 1, ok: true },
    { id: 2, ok: true },
    { id: 3, ok: false, error: 'e1' },
    { id: 4, ok: false, error: 'e2' },
  ];
  const crushedZero = crushJsonArrayToToon(rows, { sampleKeep: 0, maxAnomalies: 0 });
  assert.equal(crushedZero.ok, true);
  assert.equal(crushedZero.anomaliesKept, 0);
  if (crushedZero.wasCrushed) {
    assert.match(crushedZero.toon, /2 normal rows, 2 anomaly rows/);
  }
  const tinyNoCrush = crushJsonArrayToToon([{ a: 1 }]);
  assert.equal(tinyNoCrush.wasCrushed, false);

  // AUD-188: POSIX case-sensitivity & duplicate slash collapsing
  assert.equal(toPosixRelPath('/Src/App.js', '/src'), '/Src/App.js');
  assert.equal(toPosixRelPath('/src//core///app.js', '/src/'), 'core/app.js');
  assert.equal(toPosixRelPath('C:\\Repo\\\\core\\a.mjs', 'c:/repo'), 'core/a.mjs');
});

test('AUD-177, AUD-178, AUD-179: history-compactor resets strategicNotifiedEpochs in memory, guards concurrent epoch & uses atomic digest writes', async () => {
  const tmpDir = makeTempDir('amr-w3b-hc-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const convoId = 'w3b-hc-convo';
    // Seed state: saved epoch=2, already notified strategic epoch=0
    fs.writeFileSync(
      path.join(tmpDir, 'compaction-state.json'),
      JSON.stringify({ epochs: { [convoId]: 2 }, resetTimestamps: {}, strategicNotifiedEpochs: { [convoId]: 0 }, totalCompactions: 1 }),
      'utf8'
    );
    // Transcript has <CONTEXT_SUMMARY> reset and input_tokens in epoch 0 (70% of 100k = 70k)
    fs.writeFileSync(
      trPath,
      JSON.stringify({ type: 'checkpoint', content: '<CONTEXT_SUMMARY>' }) + '\n' +
      JSON.stringify({ input_tokens: 70000 }) + '\n',
      'utf8'
    );
    const res = await checkHistoryCompaction({
      conversationId: convoId,
      transcriptPath: trPath,
      thresholdTokens: 100000,
      phaseTransition: 'verify_passed',
      strategicMinFillRatio: 0.55,
    });
    // AUD-177: strategic compaction must NOT be suppressed on the reset turn
    assert.equal(res.strategicCompactionSuggested, true);

    const hcSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/history-compactor.mjs'), 'utf8');
    assert.match(hcSrc, /atomicWriteTextSync/);
    assert.match(hcSrc, /epochHandledByConcurrentRacer/);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-183 & AUD-184: shadow-guard reports diffUnavailable for >2MB/missing backup & uses retry helpers', () => {
  const tmpDir = makeTempDir('amr-w3b-sg-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  try {
    const ws = path.join(tmpDir, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const bigFile = path.join(ws, 'large.bin');
    fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 512, 65));
    const cp = createShadowCheckpoint({ filePath: bigFile, workspaceRoot: ws, turnId: 'turn-big' });
    assert.ok(cp && cp.id);
    assert.equal(cp.backedUp, false);

    const diff = getTurnDiffSummary('turn-big', ws);
    assert.equal(diff.ok, true);
    assert.equal(diff.files.length, 1);
    assert.equal(diff.files[0].status, 'modified');
    assert.equal(diff.files[0].diffUnavailable, true);
    assert.equal(diff.files[0].addedLines, 0);

    const sgSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/shadow-guard.mjs'), 'utf8');
    assert.match(sgSrc, /copyFileWithRetrySync/);
    assert.match(sgSrc, /unlinkWithRetrySync/);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-201, AUD-203, AUD-204: cpu-delta-reread protects clear filter, scopes load/save by normPath+convoKey & emits accurate 0-ctx hunk lines', () => {
  const tmpDir = makeTempDir('amr-w3b-dr-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  try {
    const content = Array.from({ length: 65 }, (_, i) => `const line${i} = ${i};`).join('\n') + '\n';
    const sha1 = '1234567890abcdef';
    assert.equal(saveReadSnapshot({ sha1, filePath: 'src/a.mjs', convoKey: 'c1', text: content, lines: 65 }), true);
    // AUD-203: saving without filePath/different convo must not clobber src/a.mjs entry
    assert.equal(saveReadSnapshot({ sha1, filePath: '', convoKey: 'c2', text: content, lines: 65 }), true);

    // AUD-201: explicit filter with invalid sha1 or empty filePath must NOT wipe snapshots
    clearReadSnapshots({ sha1: 'short' });
    clearReadSnapshots({ filePath: '' });
    assert.equal(loadReadSnapshot({ sha1, filePath: 'src/a.mjs', convoKey: 'c1' }), content);
    assert.equal(loadReadSnapshot({ sha1, filePath: 'src/other.mjs', convoKey: 'c1' }), null);

    // AUD-204: contextLines: 0 pure add / pure del hunks after unchanged prefix emit accurate line numbers
    const baseLines = Array.from({ length: 16 }, (_, i) => `const row_${i} = ${i};`).join('\n') + '\n';
    const addLines = baseLines.replace('const row_4 = 4;\n', 'const INSERTED = 99;\nconst row_4 = 4;\n');
    const addDelta = computeMyersLineDelta(baseLines, addLines, { contextLines: 0 });
    assert.equal(addDelta.canUseDelta, true);
    assert.match(addDelta.diffText, /@@ -5,0 \+5,1 @@/);
    const delDelta = computeMyersLineDelta(addLines, baseLines, { contextLines: 0 });
    assert.equal(delDelta.canUseDelta, true);
    assert.match(delDelta.diffText, /@@ -5,1 \+5,0 @@/);
  } finally {
    clearReadSnapshots();
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-216, AUD-217, AUD-218: gpu-vram-runtime HTTP status error, installDir separator check & maxBytesToWarm=0 / concurrency lock', async () => {
  const tmpDir = makeTempDir('amr-w3b-gv-');
  // AUD-216: non-2xx with empty body surfaces HTTP 404
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const pullRes = await pullSingleOllamaModelWithFallback('custom-missing-model:latest', {
      cfg: {
        gpuEndpoint: `http://127.0.0.1:${port}`,
        gpuEnabled: true,
        gpuAutoStart: false,
        gpuPreferHfMirror: false,
      },
      hfMaxAttempts: 1,
      retryDelayMs: 0,
      preferMirror: 'auto',
    });
    assert.equal(pullRes.ok, false);
    assert.match(pullRes.error, /HTTP 404/);

    // AUD-217: sibling dir with matching prefix must NOT satisfy custom installDir check
    const installDir = path.join(tmpDir, 'ollama');
    const siblingBin = path.join(tmpDir, 'ollama-other', 'ollama.exe');
    let execCalled = false;
    const instRes = await startOllamaInstallJob({
      installDir,
      modelsDir: path.join(tmpDir, 'models'),
      allowInTests: true,
      awaitCompletion: true,
      verifyBinaryFn: () => (execCalled ? path.join(installDir, 'ollama.exe') : siblingBin),
      downloadFn: async (_url, destPath) => {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, 'stub', 'utf8');
        return { ok: true };
      },
      execInstallFn: async () => {
        execCalled = true;
        return { ok: true, code: 0 };
      },
      ensureRunningFn: async () => ({ ok: true, running: true }),
      platform: 'win32',
    });
    assert.equal(execCalled, true);
    assert.equal(instRes.ok, true);

    // AUD-218: maxBytesToWarm: 0 must warm 0 bytes (not 12 GB)
    const modelsDir = path.join(tmpDir, 'warm-models');
    const blobsDir = path.join(modelsDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.writeFileSync(path.join(blobsDir, 'sha256-test'), Buffer.alloc(4096, 1));
    const warmZero = await warmGgufModelsInHostRam({
      cfgOverride: { gpuEnabled: true, gpuWarmHostRamCache: true },
      freeRamMbOverride: 32768,
      modelsDirOverride: modelsDir,
      minBlobBytes: 1024,
      maxBytesToWarm: 0,
      force: true,
    });
    assert.equal(warmZero.ok, true);
    assert.equal(warmZero.warmedMb, 0);
    assert.equal(warmZero.blobsWarmed, 0);

    gpuRuntime.hostRamWarmInFlight = true;
    try {
      const inProg = await warmGgufModelsInHostRam({
        cfgOverride: { gpuEnabled: true, gpuWarmHostRamCache: true },
        freeRamMbOverride: 32768,
        modelsDirOverride: modelsDir,
        force: true,
      });
      assert.equal(inProg.ok, false);
      assert.equal(inProg.skippedReason, 'in_progress');
    } finally {
      gpuRuntime.hostRamWarmInFlight = false;
    }
  } finally {
    await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-209, AUD-210, AUD-211: session-handoff non-manifest mirror fallback, balanced multi-brackets & locked clearSessionHandoff', () => {
  const tmpDir = makeTempDir('amr-w3b-sh-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  try {
    // Non-manifest repo (no .git, no package.json, no .agents/session-handoff.json)
    const plainWs = path.join(tmpDir, 'plain-ws');
    fs.mkdirSync(plainWs, { recursive: true });
    recordHandoffGoal({ workspaceRoot: plainWs, userPrompt: 'Track plain workspace goal with [unclosed [nested brackets '.repeat(12) });
    // Remove local .agents/session-handoff.json so only mirror remains
    const localHandoff = path.join(plainWs, '.agents', 'session-handoff.json');
    if (fs.existsSync(localHandoff)) fs.unlinkSync(localHandoff);

    // AUD-209: mirror entry still surfaces handoff for non-manifest repo
    const formatted = formatHandoffForSessionStart(plainWs);
    assert.ok(formatted.includes('Auto-Handoff'));
    // AUD-210: newlines preserved & brackets balanced
    assert.ok(formatted.includes('\n'));
    const openB = (formatted.match(/\[/g) || []).length;
    const closeB = (formatted.match(/\]/g) || []).length;
    assert.equal(openB, closeB);

    // AUD-210: updateProjectPassport guards non-array entrypoints/invariants on disk
    const passportPath = path.join(plainWs, '.agents', 'project-passport.json');
    fs.mkdirSync(path.dirname(passportPath), { recursive: true });
    fs.writeFileSync(passportPath, JSON.stringify({ version: 1, stack: 'Node', entrypoints: 'corrupt', invariants: 42 }), 'utf8');
    const updated = updateProjectPassport({ workspaceRoot: plainWs, entrypoints: ['app.mjs'] });
    assert.deepEqual(updated.entrypoints, ['app.mjs']);
    assert.deepEqual(updated.invariants, []);

    // AUD-211: clearSessionHandoff uses updateJsonAtomicSync
    clearSessionHandoff(plainWs);
    const shSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/session-handoff.mjs'), 'utf8');
    assert.match(shSrc, /updateJsonAtomicSync\(primaryPath,\s*createInitialState/);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-199 & AUD-200: background-sentinel checks ESM syntax in >36-file repos with empty dirtySet and parses .cjs in CJS mode', async () => {
  const tmpDir = makeTempDir('amr-w3b-bs-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = tmpDir;
  const sentinel = new BackgroundSentinel({ cacheDir: tmpDir });
  try {
    const ws = path.join(tmpDir, 'repo');
    fs.mkdirSync(ws, { recursive: true });
    const filesMap = new Map();
    for (let i = 0; i < 40; i++) {
      const name = `mod-${i}.mjs`;
      const code = i === 38 ? 'export const broken = ;\n' : `export const ok${i} = ${i};\n`;
      fs.writeFileSync(path.join(ws, name), code, 'utf8');
      filesMap.set(name, { ext: '.mjs', text: code });
    }
    // AUD-200: .cjs file with 'import/export/await' inside comment must still pass CJS check
    const cjsCode = '// comment mentioning import export await\nmodule.exports = { ok: true };\n';
    fs.writeFileSync(path.join(ws, 'legacy.cjs'), cjsCode, 'utf8');
    filesMap.set('legacy.cjs', { ext: '.cjs', text: cjsCode });

    const mockRam = { getOrCreateWorkspace: () => ({ files: filesMap, symbolGraph: null }) };
    const res = await sentinel.runShadowGuardPass(ws, mockRam);
    assert.equal(res.issues.some((i) => i.file === 'mod-38.mjs' && i.type === 'syntax_error'), true);
    assert.equal(res.issues.some((i) => i.file === 'legacy.cjs'), false);
  } finally {
    sentinel.preempt();
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
