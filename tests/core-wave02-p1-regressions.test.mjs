import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  extractExportedSymbols,
  extractFileSymbols,
  extractFileSymbolsWithRanges,
  extractGoldContextSlices,
  findDeadExports,
  findReverseImporters,
  findSymbolUsagesAcrossRepo,
  generateRepoMap,
  invalidateRepoMapCache,
  verifyImportContracts,
  verifySemanticContracts,
  walkProjectFiles,
} from '../core/repo-mapper.mjs';
import {
  _resetGpuLiveStreamForTest,
  _setNvidiaExecFileAsyncForTest,
  getGpuLiveStreamSnapshot,
  gpuRuntime,
  probeNvidiaGpu,
  probeNvidiaGpuAsync,
  stopGpuLiveStream,
  touchGpuLiveStream,
} from '../core/gpu/gpu-shared-state.mjs';
import { probeNvidiaGpuAsync as engineProbeNvidiaGpuAsync } from '../core/local-gpu-engine.mjs';

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      try {
        stopGpuLiveStream();
        _resetGpuLiveStreamForTest();
        _setNvidiaExecFileAsyncForTest(null);
      } catch {}
    },
  ],
});

test('AUD-049: JS/TS brace tracking and computeBraceEndLine handle multi-line template literals without dropping methods or truncating ranges', () => {
  const classCode = [
    'export class Render {',
    '  a() {',
    '    const tpl = `',
    '      }}',
    'export function fakeInsideTemplate() {}',
    '    `;',
    '    return tpl;',
    '  }',
    '',
    '  b(x) {',
    '    return x + 1;',
    '  }',
    '}',
  ].join('\n');

  const ranges = extractFileSymbolsWithRanges('.mjs', classCode);
  const byName = new Map(ranges.map((r) => [r.name, r]));

  assert.ok(byName.has('Render'), `expected Render class, got ${JSON.stringify(ranges)}`);
  assert.equal(byName.get('Render').startLine, 1);
  assert.equal(byName.get('Render').endLine, 13);

  assert.ok(byName.has('a'), `expected method a, got ${JSON.stringify(ranges)}`);
  assert.equal(byName.get('a').startLine, 2);
  assert.equal(byName.get('a').endLine, 8);

  assert.ok(byName.has('b'), `expected sibling method b to be preserved, got ${JSON.stringify(ranges)}`);
  assert.equal(byName.get('b').startLine, 10);
  assert.equal(byName.get('b').endLine, 12);

  assert.equal(byName.has('fakeInsideTemplate'), false, 'template literal body must not emit fake symbols');

  const symSummary = extractFileSymbols('.mjs', classCode);
  assert.ok(symSummary.symbols.some((s) => s.includes('method b(')), `extractFileSymbols must retain method b: ${JSON.stringify(symSummary.symbols)}`);

  // Unbalanced opening braces inside multi-line template literal must not swallow subsequent top-level functions
  const openBraceTpl = [
    'export function first() {',
    '  const html = `',
    '    {{ {',
    '    ${(() => ({ ok: 1 }))()}',
    '  `;',
    '  return html;',
    '}',
    '',
    'export function second() {',
    '  return 2;',
    '}',
    '',
    'export const concise = () => "hello"',
  ].join('\n');

  const topRanges = extractFileSymbolsWithRanges('.mjs', openBraceTpl);
  const topMap = new Map(topRanges.map((r) => [r.name, r]));
  assert.equal(topMap.get('first')?.startLine, 1);
  assert.equal(topMap.get('first')?.endLine, 7);
  assert.equal(topMap.get('second')?.startLine, 9);
  assert.equal(topMap.get('second')?.endLine, 11);
  assert.equal(topMap.get('concise')?.startLine, 13);
  assert.equal(topMap.get('concise')?.endLine, 13);
});

test('AUD-050: computeBraceEndLine ignores <, <=, <<, and <- inside parameter lists while preserving TS generics', () => {
  const jsCode = [
    'export function clamp(x, min = a < b ? 1 : 0, step = x <= 2 ? 1 << 2 : 0) {',
    '  return Math.max(x, min + step);',
    '}',
  ].join('\n');

  const jsRanges = extractFileSymbolsWithRanges('.mjs', jsCode);
  assert.equal(jsRanges.length, 1);
  assert.equal(jsRanges[0].name, 'clamp');
  assert.equal(jsRanges[0].startLine, 1);
  assert.equal(jsRanges[0].endLine, 3);

  const goCode = [
    'package worker',
    'func Handle(ch <-chan int) {',
    '  v := <-ch',
    '  _ = v',
    '}',
  ].join('\n');

  const goRanges = extractFileSymbolsWithRanges('.go', goCode);
  assert.equal(goRanges.length, 1);
  assert.equal(goRanges[0].name, 'Handle');
  assert.equal(goRanges[0].startLine, 2);
  assert.equal(goRanges[0].endLine, 5);

  const tsGeneric = [
    'export function mapList<T extends Array<string>>(items: T, fallback = items.length < 1 ? [] : items): T {',
    '  return fallback as T;',
    '}',
  ].join('\n');

  const tsRanges = extractFileSymbolsWithRanges('.ts', tsGeneric);
  assert.equal(tsRanges.length, 1);
  assert.equal(tsRanges[0].name, 'mapList');
  assert.equal(tsRanges[0].startLine, 1);
  assert.equal(tsRanges[0].endLine, 3);
});

test('AUD-048: scanDirectoryBalanced and scanDirectory reject symlinks and junctions escaping rootDir', () => {
  const parentTmp = makeTempDir('amr-wave02-sym-');
  const rootDir = path.join(parentTmp, 'workspace');
  const outsideDir = path.join(parentTmp, 'outside');
  fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(rootDir, 'src', 'safe.mjs'), 'export function safeToken() { return 1; }\n', 'utf8');
  const outsideFile = path.join(outsideDir, 'secret.mjs');
  fs.writeFileSync(outsideFile, 'export function leakedSecretToken() { return "TOP_SECRET_VALUE"; }\n', 'utf8');

  // Directory junction (works on Windows without elevated privileges, and standard dir symlink on POSIX)
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outsideDir, path.join(rootDir, 'ext_dir'), dirLinkType);

  // Also test file symlink when OS allows creating file symlinks
  let fileSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, path.join(rootDir, 'leak.mjs'), 'file');
    fileSymlinkCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  const map = generateRepoMap(rootDir);
  const indexedFiles = map.filesIndex.map((f) => f.file);
  assert.ok(indexedFiles.includes('src/safe.mjs'));
  assert.equal(indexedFiles.some((f) => f.startsWith('ext_dir/')), false, `External junction must not be indexed: ${JSON.stringify(indexedFiles)}`);
  if (fileSymlinkCreated) {
    assert.equal(indexedFiles.includes('leak.mjs'), false, `External file symlink must not be indexed: ${JSON.stringify(indexedFiles)}`);
  }

  const walked = walkProjectFiles(rootDir, rootDir);
  assert.ok(walked.includes('src/safe.mjs'));
  assert.equal(walked.some((f) => f.startsWith('ext_dir/')), false, `walkProjectFiles must skip external dir symlink: ${JSON.stringify(walked)}`);
  if (fileSymlinkCreated) {
    assert.equal(walked.includes('leak.mjs'), false, `walkProjectFiles must skip external file symlink: ${JSON.stringify(walked)}`);
  }

  const usages = findSymbolUsagesAcrossRepo(rootDir, 'leakedSecretToken');
  assert.equal(usages.definition, null);
  assert.equal(usages.usages.length, 0);

  const gold = extractGoldContextSlices(rootDir, 'leakedSecretToken');
  assert.equal((gold.slices || []).some((s) => s.symbolName === 'leakedSecretToken'), false);
});

test('AUD-047: generateRepoMap indexes >64KB core modules and findDeadExports scans all repo files including >512KB consumers', () => {
  const ws = makeTempDir('amr-wave02-large-');
  const smallPath = path.join(ws, 'small.mjs');
  const bigConsumerPath = path.join(ws, 'big-consumer.mjs');
  const giantConsumerPath = path.join(ws, 'giant-consumer.mjs');

  fs.writeFileSync(
    smallPath,
    [
      'export function usedByBig() { return 1; }',
      'export function usedByGiant() { return 2; }',
      'export function trulyUnusedExport() { return 3; }',
    ].join('\n') + '\n',
    'utf8'
  );

  // > 70 KB consumer (exceeds old 64 KB cap, below new 512 KB cap)
  const pad70k = '// ' + 'x'.repeat(100) + '\n';
  fs.writeFileSync(
    bigConsumerPath,
    "import { usedByBig } from './small.mjs';\nexport function runBig() { return usedByBig(); }\n" + pad70k.repeat(750),
    'utf8'
  );

  // > 560 KB consumer (exceeds even 512 KB cap; findDeadExports must still scan its tokens)
  fs.writeFileSync(
    giantConsumerPath,
    "import { usedByGiant } from './small.mjs';\nexport function runGiant() { return usedByGiant(); }\n" + pad70k.repeat(5600),
    'utf8'
  );

  invalidateRepoMapCache(ws);
  const map = generateRepoMap(ws);
  assert.ok(
    map.filesIndex.some((f) => f.file === 'big-consumer.mjs'),
    'generateRepoMap default limit must index >64KB modules like big-consumer.mjs'
  );

  const rev = findReverseImporters(ws, smallPath, 20);
  assert.ok(
    rev.dependents.some((d) => d.file === 'big-consumer.mjs'),
    `findReverseImporters must include >64KB dependent big-consumer.mjs, got ${JSON.stringify(rev.dependents)}`
  );

  const dead = findDeadExports(ws);
  assert.equal(dead.ok, true);
  assert.equal(
    dead.deadExports.some((d) => d.symbol === 'usedByBig'),
    false,
    `usedByBig must not be flagged dead: ${JSON.stringify(dead.deadExports)}`
  );
  assert.equal(
    dead.deadExports.some((d) => d.symbol === 'usedByGiant'),
    false,
    `usedByGiant must not be flagged dead even when consumer exceeds 512KB: ${JSON.stringify(dead.deadExports)}`
  );
  assert.equal(
    dead.deadExports.some((d) => d.symbol === 'trulyUnusedExport'),
    true,
    'trulyUnusedExport should still be flagged as dead'
  );
});

test('AUD-053: verifyImportContracts, extractExportedSymbols, and findDeadExports distinguish default vs named exports and mask template strings', () => {
  const ws = makeTempDir('amr-wave02-exports-');
  const modPath = path.join(ws, 'mod.mjs');
  const badConsumerPath = path.join(ws, 'bad-consumer.mjs');
  const goodConsumerPath = path.join(ws, 'good-consumer.mjs');

  const modCode = [
    'export default function foo() { return 1; }',
    'const doc = `',
    'export function fakeInTemplate() {}',
    '`;',
    'export const realNamed = 42;',
  ].join('\n') + '\n';

  fs.writeFileSync(modPath, modCode, 'utf8');
  fs.writeFileSync(
    badConsumerPath,
    "import { foo, fakeInTemplate, realNamed } from './mod.mjs';\nexport const x = [foo, fakeInTemplate, realNamed];\n",
    'utf8'
  );
  fs.writeFileSync(
    goodConsumerPath,
    "import myCustomAlias, { realNamed } from './mod.mjs';\nexport const y = myCustomAlias() + realNamed;\n",
    'utf8'
  );

  const exported = extractExportedSymbols('.mjs', modCode);
  assert.ok(exported.includes('default'), `expected default in ${JSON.stringify(exported)}`);
  assert.ok(exported.includes('realNamed'), `expected realNamed in ${JSON.stringify(exported)}`);
  assert.equal(exported.includes('foo'), false, `default function name foo is not a named export: ${JSON.stringify(exported)}`);
  assert.equal(exported.includes('fakeInTemplate'), false, `template literal export must not be extracted: ${JSON.stringify(exported)}`);

  invalidateRepoMapCache(ws);
  const check = verifyImportContracts(ws, modPath);
  assert.equal(check.valid, false, 'named import of default-exported function and template export must fail');
  const badEntry = check.brokenImports.find((b) => b.dependentFile === 'bad-consumer.mjs');
  assert.ok(badEntry, `expected bad-consumer.mjs in brokenImports: ${JSON.stringify(check.brokenImports)}`);
  assert.ok(badEntry.missingSymbols.includes('foo'), `expected foo in missingSymbols: ${JSON.stringify(badEntry.missingSymbols)}`);
  assert.ok(badEntry.missingSymbols.includes('fakeInTemplate'), `expected fakeInTemplate in missingSymbols: ${JSON.stringify(badEntry.missingSymbols)}`);
  assert.equal(badEntry.missingSymbols.includes('realNamed'), false);

  // Dead export check with only valid default-alias consumer: foo must NOT be flagged dead
  fs.unlinkSync(badConsumerPath);
  invalidateRepoMapCache(ws);
  const dead = findDeadExports(ws);
  assert.equal(
    dead.deadExports.some((d) => d.file === 'mod.mjs' && d.symbol === 'foo'),
    false,
    `default-exported function imported under custom alias must not be flagged dead: ${JSON.stringify(dead.deadExports)}`
  );
});

test('AUD-052: verifySemanticContracts handles regex literals containing quotes/braces and template interpolations', () => {
  const ws = makeTempDir('amr-wave02-sem-regex-');
  const apiPath = path.join(ws, 'api.mjs');
  const callerPath = path.join(ws, 'caller.mjs');

  fs.writeFileSync(
    apiPath,
    [
      "const clean = (s) => s.replace(/'/g, '');",
      'export function fetchUser({ userId, pattern = /[\'"{}]/g } = {}) {',
      '  return { userId, clean, pattern };',
      '}',
    ].join('\n') + '\n',
    'utf8'
  );

  fs.writeFileSync(
    callerPath,
    [
      "import { fetchUser } from './api.mjs';",
      'const stripQuotes = (s) => s.replace(/"/g, "");',
      'const msg = `User: ${fetchUser({ userId: 1, bogusKey: true })}`;',
      'const res = fetchUser({ userId: 2, pattern: /[\'"}]/g, secondBadKey: 99 });',
      'export const out = { stripQuotes, msg, res };',
    ].join('\n') + '\n',
    'utf8'
  );

  invalidateRepoMapCache(ws);
  const sem = verifySemanticContracts(ws, apiPath);
  assert.equal(sem.valid, false, `expected semantic contract issues, got ${JSON.stringify(sem)}`);
  const details = sem.issues.map((i) => i.detail).join(' | ');
  assert.match(details, /"bogusKey"/, `must detect call inside template interpolation: ${details}`);
  assert.match(details, /"secondBadKey"/, `must detect key after regex literal containing quote/brace: ${details}`);
});

test('AUD-051: extractImportedNamesForTarget does not bridge across earlier export/import statements or string literals', () => {
  const ws = makeTempDir('amr-wave02-sem-bridge-');
  const apiPath = path.join(ws, 'api.mjs');
  const setupPath = path.join(ws, 'setup.mjs');
  const callerExportPath = path.join(ws, 'caller-export.mjs');
  const callerSideEffectPath = path.join(ws, 'caller-side-effect.mjs');
  const callerStringOnlyPath = path.join(ws, 'caller-string-only.mjs');

  fs.writeFileSync(apiPath, 'export function fetchUser({ userId } = {}) { return userId; }\n', 'utf8');
  fs.writeFileSync(setupPath, 'export const initialized = true;\n', 'utf8');
  fs.writeFileSync(
    callerExportPath,
    [
      'export function helper() { return { a: 1 }; }',
      "import { fetchUser } from './api.mjs';",
      'export const val = fetchUser({ userId: 1, bogusKeyExport: true });',
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    callerSideEffectPath,
    [
      "import './setup.mjs';",
      'const cfg = { b: 2 };',
      "import { fetchUser } from './api.mjs';",
      'export const val = fetchUser({ userId: 1, bogusKeySideEffect: true });',
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    callerStringOnlyPath,
    [
      'const doc = "import { fetchUser } from \'./api.mjs\'";',
      'function fetchUser(opts) { return opts; }',
      'export const localVal = fetchUser({ localOnlyKey: true });',
    ].join('\n') + '\n',
    'utf8'
  );

  invalidateRepoMapCache(ws);
  const sem = verifySemanticContracts(ws, apiPath);
  assert.equal(sem.valid, false, `expected semantic violations, got ${JSON.stringify(sem)}`);
  const details = sem.issues.map((i) => i.detail).join(' | ');
  assert.match(details, /"bogusKeyExport"/, `earlier export must not swallow named import: ${details}`);
  assert.match(details, /"bogusKeySideEffect"/, `earlier side-effect import must not swallow named import: ${details}`);
  assert.doesNotMatch(details, /"localOnlyKey"/, `import inside string literal must be ignored: ${details}`);
});

test('AUD-090: Multi-GPU split-chunk guard does not poison nvidiaProbeCache with lower-VRAM adapter', () => {
  _resetGpuLiveStreamForTest();
  const prevCache = gpuRuntime.nvidiaProbeCache;
  try {
    const fakeChild = new EventEmitter();
    fakeChild.stdout = new EventEmitter();
    fakeChild.kill = () => {};

    touchGpuLiveStream(4500, 250, { spawnFn: () => fakeChild });

    // Chunk 1: High-VRAM primary GPU (24 GB)
    fakeChild.stdout.emit('data', 'NVIDIA GeForce RTX 4090, 24576, 4096, 20480, 52, 40\n');
    // Chunk 2 (same tick window): Low-VRAM secondary GPU (4 GB)
    fakeChild.stdout.emit('data', 'NVIDIA GeForce GTX 1650, 4096, 512, 3584, 41, 10\n');

    const snap = getGpuLiveStreamSnapshot();
    assert.equal(snap.latest.totalMb, 24576);
    assert.equal(gpuRuntime.nvidiaProbeCache.data.name, 'NVIDIA GeForce RTX 4090');
    assert.equal(gpuRuntime.nvidiaProbeCache.data.totalMb, 24576);
    assert.equal(probeNvidiaGpu(false).totalMb, 24576);

    // Reverse order: 4 GB first, then 24 GB within same tick window -> cache upgrades to 24 GB
    stopGpuLiveStream();
    _resetGpuLiveStreamForTest();
    const fakeChild2 = new EventEmitter();
    fakeChild2.stdout = new EventEmitter();
    fakeChild2.kill = () => {};

    touchGpuLiveStream(4500, 250, { spawnFn: () => fakeChild2 });
    fakeChild2.stdout.emit('data', 'NVIDIA GeForce GTX 1650, 4096, 512, 3584, 41, 10\n');
    fakeChild2.stdout.emit('data', 'NVIDIA GeForce RTX 4090, 24576, 4096, 20480, 52, 40\n');

    assert.equal(gpuRuntime.nvidiaProbeCache.data.name, 'NVIDIA GeForce RTX 4090');
    assert.equal(gpuRuntime.nvidiaProbeCache.data.totalMb, 24576);
  } finally {
    stopGpuLiveStream();
    _resetGpuLiveStreamForTest();
    gpuRuntime.nvidiaProbeCache = prevCache;
  }
});

test('AUD-091: stopGpuLiveStream retains error listeners so async ENOENT or stdout errors never crash Node', async () => {
  _resetGpuLiveStreamForTest();
  const prevCache = gpuRuntime.nvidiaProbeCache;
  try {
    // 1. Deterministic EventEmitter simulation of async ENOENT after stopGpuLiveStream()
    const fakeChild = new EventEmitter();
    fakeChild.stdout = new EventEmitter();
    fakeChild.kill = () => {};

    touchGpuLiveStream(4500, 250, { spawnFn: () => fakeChild });
    stopGpuLiveStream();

    assert.doesNotThrow(() => {
      fakeChild.emit('error', Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' }));
      fakeChild.stdout.emit('error', new Error('stdout EPIPE'));
    }, 'emitting error on child or child.stdout after stopGpuLiveStream must not throw unhandled error');

    // 2. Real child_process.spawn with guaranteed-missing binary + immediate stopGpuLiveStream()
    _resetGpuLiveStreamForTest();
    gpuRuntime.nvidiaProbeCache = { ts: 0, data: null };
    touchGpuLiveStream(4500, 250, {
      spawnFn: (_cmd, _args, opts) => spawn('definitely-missing-nvidia-smi-binary-wave02-xyz', [], opts),
    });
    stopGpuLiveStream();

    // Wait a few ticks for libuv/Node async spawn ENOENT to fire
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(getGpuLiveStreamSnapshot().streaming, false);
  } finally {
    stopGpuLiveStream();
    _resetGpuLiveStreamForTest();
    gpuRuntime.nvidiaProbeCache = prevCache;
  }
});

test('Stage 1B: probeNvidiaGpuAsync deduplicates concurrent calls, stays non-blocking, shares cache with probeNvidiaGpu, and preserves NVIDIA cache on timeout', async () => {
  const prevCache = gpuRuntime.nvidiaProbeCache;
  try {
    // 1) local-gpu-engine.mjs re-exports probeNvidiaGpuAsync
    assert.equal(engineProbeNvidiaGpuAsync, probeNvidiaGpuAsync);

    // 2) Concurrent calls deduplicate into a single underlying exec invocation without blocking the event loop
    gpuRuntime.nvidiaProbeCache = { ts: 0, data: null };
    let execCalls = 0;
    let timerTicksDuringProbe = 0;
    const tickInterval = setInterval(() => {
      timerTicksDuringProbe += 1;
    }, 10);

    _setNvidiaExecFileAsyncForTest(async (cmd, args, opts) => {
      execCalls += 1;
      assert.equal(cmd, 'nvidia-smi');
      assert.ok(Array.isArray(args) && args.includes('--format=csv,noheader,nounits'));
      assert.equal(opts.timeout, 1500);
      assert.equal(opts.windowsHide, true);
      await new Promise((r) => setTimeout(r, 55));
      return {
        stdout: [
          'NVIDIA GeForce GTX 1650, 4096, 512, 3584, 41, 10',
          'NVIDIA GeForce RTX 4070 Ti SUPER, 16376, 2048, 14328, 49, 27',
        ].join('\n'),
      };
    });

    const [r1, r2, r3] = await Promise.all([
      probeNvidiaGpuAsync(false),
      probeNvidiaGpuAsync(false),
      probeNvidiaGpuAsync(false),
    ]);
    clearInterval(tickInterval);

    assert.equal(execCalls, 1, 'concurrent default probeNvidiaGpuAsync calls must share one in-flight invocation');
    assert.ok(timerTicksDuringProbe >= 1, 'async probe must not block the Node event loop');
    assert.deepEqual(r1, {
      available: true,
      vendor: 'nvidia',
      isDiscrete: true,
      backendHint: 'cuda',
      vramReliable: true,
      name: 'NVIDIA GeForce RTX 4070 Ti SUPER',
      totalMb: 16376,
      usedMb: 2048,
      freeMb: 14328,
      tempC: 49,
      utilPct: 27,
    });
    assert.deepEqual(r2, r1);
    assert.deepEqual(r3, r1);

    // 3) Shared cache: synchronous probeNvidiaGpu(false) hits cache populated by probeNvidiaGpuAsync without running exec
    const syncCached = probeNvidiaGpu(false);
    assert.equal(syncCached, r1, 'probeNvidiaGpu(false) must return the shared nvidiaProbeCache entry');

    // Also verify reverse direction: cache populated by probeNvidiaGpu is read by probeNvidiaGpuAsync
    const prevExecCalls = execCalls;
    const asyncCached = await probeNvidiaGpuAsync(false);
    assert.equal(asyncCached, r1);
    assert.equal(execCalls, prevExecCalls, 'warm cache must skip async exec');

    // 4) Custom execFileAsyncFn supports raw string / { stdout } and does not poison shared cache
    const customStringHit = await probeNvidiaGpuAsync(true, () => 'Mocked RTX 5090, 32768, 1024, 31744, 38, 5\n');
    assert.equal(customStringHit.name, 'Mocked RTX 5090');
    assert.equal(customStringHit.totalMb, 32768);
    assert.equal(gpuRuntime.nvidiaProbeCache.data.name, 'NVIDIA GeForce RTX 4070 Ti SUPER');

    // 5) Anti-freeze safeguard: timeout/busy error while NVIDIA cache exists preserves cached NVIDIA GPU and refreshes ts
    const expiredTs = Date.now() - 5000;
    gpuRuntime.nvidiaProbeCache = { ts: expiredTs, data: r1 };
    let timeoutExecCalls = 0;
    _setNvidiaExecFileAsyncForTest(async () => {
      timeoutExecCalls += 1;
      throw Object.assign(new Error('nvidia-smi timed out'), { killed: true, signal: 'SIGTERM' });
    });

    const beforeTimeoutTs = Date.now();
    const preserved = await probeNvidiaGpuAsync(false);
    assert.equal(timeoutExecCalls, 1);
    assert.equal(preserved, r1, 'timeout on busy NVIDIA GPU must preserve cached NVIDIA data without falling back');
    assert.equal(preserved.vendor, 'nvidia');
    assert.ok(
      gpuRuntime.nvidiaProbeCache.ts >= beforeTimeoutTs,
      'nvidiaProbeCache.ts must be refreshed so next 2s ticks do not hammer busy GPU'
    );

    // Subsequent call within 2s hits refreshed cache without re-running exec
    const afterTimeoutCached = await probeNvidiaGpuAsync(false);
    assert.equal(afterTimeoutCached, r1);
    assert.equal(timeoutExecCalls, 1);

    // Also verify ETIMEDOUT error code path
    gpuRuntime.nvidiaProbeCache = { ts: Date.now() - 5000, data: r1 };
    _setNvidiaExecFileAsyncForTest(async () => {
      timeoutExecCalls += 1;
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    });
    const preservedEtimedout = await probeNvidiaGpuAsync(false);
    assert.equal(preservedEtimedout, r1);
    assert.equal(timeoutExecCalls, 2);
  } finally {
    _setNvidiaExecFileAsyncForTest(null);
    gpuRuntime.nvidiaProbeCache = prevCache;
  }
});
