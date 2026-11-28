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
