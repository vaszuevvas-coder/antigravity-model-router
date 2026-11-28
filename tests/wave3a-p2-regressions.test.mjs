import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { runCpuBatch, shutdownCpuPool } from '../core/cpu-worker-pool.mjs';
import { detectOsLocale, readActiveUiLanguage } from '../core/i18n.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import {
  diffRepoChronos,
  extractGoldContextSlices,
  findDeadExports,
  generateRepoMap,
  getCompactRankedRepoMap,
} from '../core/repo-mapper.mjs';
import {
  atomicWriteJsonSync,
  safeReadJsonSync,
  updateJsonAtomicSync,
  withFileLockSync,
} from '../core/safe-json.mjs';
import { checkCommandSecurity, checkFileSecurity } from '../core/security-guard.mjs';

const cleanupFns = [async () => { await shutdownCpuPool().catch(() => {}); }];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// Subgroup 1: AUD-005..AUD-029
// =============================================================================

test('AUD-005 & AUD-006: syntaxCheckBatch guards null/TS/JSX & compressLogsBatch/skimAstBatch read SAB', async () => {
  const synRes = await runCpuBatch(
    'syntaxCheckBatch',
    [
      null,
      { file: 'bad.ts', code: 'export const x: number = 1;' },
      { file: 'comp.tsx', code: 'export const Comp = () => <div />;' },
      { file: 'bad-ts-in-js.mjs', code: 'import { a } from "./a.mjs"; const x: number = 1;' },
      { file: 'good.mjs', code: 'import { a } from "./a.mjs"; export const y = a + 1;' },
    ],
    { minItemsForWorkers: 999 }
  );
  assert.equal(synRes.length, 5);
  assert.equal(synRes[0].ok, false);
  assert.equal(synRes[1].ok, true);
  assert.equal(synRes[2].ok, null);
  assert.equal(synRes[2].needsSubprocessCheck, true);
  assert.equal(synRes[3].ok, false);
  assert.equal(synRes[4].ok, true);

  const enc = new TextEncoder();
  const logBytes = enc.encode('INFO start\n'.repeat(12) + 'ERROR boom\n');
  const sabLog = new SharedArrayBuffer(logBytes.byteLength);
  new Uint8Array(sabLog).set(logBytes);

  const drainRes = await runCpuBatch(
    'compressLogsBatch',
    [{ id: 'sab1', relPath: 'run.log', sab: sabLog, byteOffset: 0, byteLength: logBytes.byteLength }],
    { minItemsForWorkers: 999 }
  );
  assert.equal(drainRes[0].ok, true);
  assert.ok(String(drainRes[0].compressed || '').includes('ERROR boom') || drainRes[0].originalLines > 5);

  const codeBytes = enc.encode('function targetFn(x) {\n  if (x > 0) return x;\n  return 0;\n}\n');
  const sabCode = new SharedArrayBuffer(codeBytes.byteLength);
  new Uint8Array(sabCode).set(codeBytes);

  const skimRes = await runCpuBatch(
    'skimAstBatch',
    [{ relPath: 'target.js', sab: sabCode, byteOffset: 0, byteLength: codeBytes.byteLength, query: 'targetFn' }],
    { minItemsForWorkers: 999 }
  );
  assert.equal(skimRes[0].ok, true);
  assert.ok(String(skimRes[0].formatted || '').includes('targetFn'));
});

test('AUD-007 & AUD-009: i18n C.UTF-8 skip and Win32 case-insensitive default root matching', () => {
  assert.equal(detectOsLocale({ LC_ALL: 'C.UTF-8', LANG: 'ru_RU.UTF-8' }, []), 'ru');
  assert.equal(detectOsLocale({ LC_ALL: 'POSIX.UTF-8', LANG: 'en_US.UTF-8' }, []), 'en');

  const tmpDir = makeTempDir('amr-i18n-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const statePath = path.join(tmpDir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'ru' }), 'utf8');

  const prevTestState = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  try {
    const variedRoot = process.platform === 'win32' ? ROOT_DIR.toLowerCase() : ROOT_DIR;
    assert.equal(readActiveUiLanguage(variedRoot), 'ru');
  } finally {
    if (prevTestState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevTestState;
  }
});

test('AUD-011 & AUD-012: RamMemoryEngine warmWorkspaceAsync avoids ghost resurrection and upsertFile preserves cold partialLazyLoad', async () => {
  const wsDir = makeTempDir('amr-ram-p2-');
  cleanupFns.push(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  const aPath = path.join(wsDir, 'a.mjs');
  const bPath = path.join(wsDir, 'b.mjs');
  fs.writeFileSync(aPath, 'export function alpha() { return 1; }\n', 'utf8');
  fs.writeFileSync(bPath, 'export function beta() { return 2; }\n', 'utf8');

  const engine = new RamMemoryEngine({ defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => engine.evict('all'));

  // AUD-012: cold slice sets partialLazyLoad=true; subsequent upsertFile before full warm must not mark workspace warm
  const sliceRes = engine.slice(wsDir, 'a.mjs', { startLine: 1, endLine: 2 });
  assert.equal(sliceRes.ok, true);
  assert.equal(engine.hasWarmWorkspace(wsDir), false);
  engine.upsertFile(wsDir, bPath);
  assert.equal(engine.hasWarmWorkspace(wsDir), false);
  engine.ensureWarm(wsDir, { startWatcher: false });
  assert.equal(engine.hasWarmWorkspace(wsDir), true);

  // AUD-011: file deleted during warmWorkspaceAsync (while worker parses) must not be resurrected by stale preloadedBuf
  const wsDir2 = makeTempDir('amr-ram-ghost-');
  cleanupFns.push(() => fs.rmSync(wsDir2, { recursive: true, force: true }));
  const keepFile = path.join(wsDir2, 'keep.mjs');
  const ghostFile = path.join(wsDir2, 'ghost.mjs');
  fs.writeFileSync(keepFile, 'export const keep = 1;\n', 'utf8');
  fs.writeFileSync(ghostFile, 'export const ghost = 2;\n', 'utf8');
  for (let i = 0; i < 26; i++) {
    fs.writeFileSync(path.join(wsDir2, `f${i}.mjs`), `export function fn${i}() { return ${i}; }\n`, 'utf8');
  }

  const engine2 = new RamMemoryEngine({ defaultStartWatcher: false, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => engine2.evict('all'));
  const ws2 = engine2.getOrCreateWorkspace(wsDir2);
  const origWriteBuf = ws2.arena.writeBuffer.bind(ws2.arena);
  let unlinkedDuringStage = false;
  ws2.arena.writeBuffer = function spyWriteBuffer(key, buf) {
    if (!unlinkedDuringStage && String(key).endsWith(':ghost.mjs')) {
      unlinkedDuringStage = true;
      try { fs.unlinkSync(ghostFile); } catch {}
    }
    return origWriteBuf(key, buf);
  };
  const warmRes = await engine2.warmWorkspaceAsync(wsDir2, { startWatcher: false });
  assert.equal(warmRes.ok, true);
  assert.equal(unlinkedDuringStage, true);
  assert.equal(engine2.resolveWorkspaceEntry(wsDir2, 'ghost.mjs'), null);
});

test('AUD-017 & AUD-019: repo-mapper live Chronos/DeadExports, shrunk slices, and maxChars cap', () => {
  const wsDir = makeTempDir('amr-rmap-p2-');
  cleanupFns.push(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  const modFile = path.join(wsDir, 'mod.mjs');
  fs.writeFileSync(modFile, 'export function liveOne() { return 1; }\nexport function unusedOne() { return 2; }\n', 'utf8');

  const d0 = diffRepoChronos(wsDir, { resetBaseline: true });
  assert.equal(d0.ok, true);
  fs.writeFileSync(
    modFile,
    'export function liveOne() { return 1; }\nexport function addedLive() { return 3; }\n',
    'utf8'
  );
  const d1 = diffRepoChronos(wsDir);
  assert.equal(d1.ok, true);
  assert.ok(d1.addedSymbols.some((s) => s.symbol === 'addedLive'));
  assert.ok(d1.removedSymbols.some((s) => s.symbol === 'unusedOne'));

  const dead = findDeadExports(wsDir);
  assert.equal(dead.ok, true);
  assert.ok(dead.deadExports.some((d) => d.symbol === 'addedLive'));

  // AUD-019: shrunk file must not emit empty/negative-line slice
  const bigLines = Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`).join('\n');
  fs.writeFileSync(modFile, `export function topFn() {\n  return 1;\n}\n${bigLines}\nexport function bottomFn() {\n  return 2;\n}\n`, 'utf8');
  const mapWarm = generateRepoMap(wsDir);
  assert.ok(mapWarm.filesIndex.length > 0);
  // Shrink file on disk after map was cached
  fs.writeFileSync(modFile, 'export function topFn() { return 1; }\n', 'utf8');
  const gold = extractGoldContextSlices(wsDir, [
    {
      file: 'mod.mjs',
      matchedSymbols: [{ name: 'bottomFn', signature: 'function bottomFn()', startLine: 35, endLine: 45 }],
    },
  ]);
  assert.equal(gold.slices.length, 0);

  // AUD-019: tight maxChars must cap even first section
  const capped1 = generateRepoMap(wsDir, { maxChars: 130 });
  assert.ok(capped1.markdown.length <= 135, `Expected <= 135 chars, got ${capped1.markdown.length}`);
  const capped2 = getCompactRankedRepoMap(wsDir, 130);
  assert.ok(capped2.markdown.length <= 135, `Expected <= 135 chars, got ${capped2.markdown.length}`);
});

test('AUD-021 & AUD-022: safe-json string JSON preservation & non-dir lock eviction backoff', () => {
  const tmpDir = makeTempDir('amr-sjson-p2-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const strFile = path.join(tmpDir, 'str.json');

  // AUD-022: self-heal with string default and updateJsonAtomicSync returning string must keep valid JSON
  fs.writeFileSync(strFile, '{corrupt', 'utf8');
  const healed = safeReadJsonSync(strFile, () => 'hello', { selfHeal: true, backupCorrupt: false });
  assert.equal(healed, 'hello');
  assert.equal(JSON.parse(fs.readFileSync(strFile, 'utf8')), 'hello');

  const updated = updateJsonAtomicSync(strFile, () => 'hello', () => 'world');
  assert.equal(updated, 'world');
  assert.equal(JSON.parse(fs.readFileSync(strFile, 'utf8')), 'world');

  // AUD-021: corrupt non-dir lock file is cleanly evicted without hang
  const targetFile = path.join(tmpDir, 'data.json');
  atomicWriteJsonSync(targetFile, { ok: true });
  fs.writeFileSync(`${targetFile}.lock`, 'corrupt-file-lock', 'utf8');
  const res = withFileLockSync(targetFile, () => 'acquired', { maxWaitMs: 500 });
  assert.equal(res, 'acquired');
});

test('AUD-028 & AUD-029: security-guard backtick-quote escape & .agentignore dir/case/ADS checks', () => {
  // AUD-028: backtick before closing quote followed by shell operator must NOT swallow chained dangerous command
  const chained = checkCommandSecurity('echo "hello`" && git reset --hard #"');
  assert.equal(chained.allow, false);
  const chainedRm = checkCommandSecurity('echo "hello`" && rm -rf / #"');
  assert.equal(chainedRm.allow, false);

  // AUD-029: .agentignore dir* vs dir*/ and NTFS ADS stripping
  const wsDir = makeTempDir('amr-sec-p2-');
  cleanupFns.push(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(wsDir, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.agentignore'), 'dir*/\nsecrets/\n', 'utf8');

  // dir*/ must NOT match a plain file named dir1
  const plainFile = checkFileSecurity({ filePath: path.join(wsDir, 'dir1'), workspaceRoot: wsDir, toolName: 'read_file' });
  assert.equal(plainFile.allow, true);

  // dir*/ MUST match file inside dir1/
  const insideDir = checkFileSecurity({ filePath: path.join(wsDir, 'dir1', 'a.txt'), workspaceRoot: wsDir, toolName: 'read_file' });
  assert.equal(insideDir.allow, false);

  // NTFS ADS suffix must not bypass .agentignore
  const adsBypass = checkFileSecurity({ filePath: path.join(wsDir, 'secrets', 'token.txt:$DATA'), workspaceRoot: wsDir, toolName: 'read_file' });
  assert.equal(adsBypass.allow, false);

  if (process.platform === 'win32') {
    const caseRes = checkFileSecurity({ filePath: path.join(wsDir, 'SECRETS', 'token.txt'), workspaceRoot: wsDir, toolName: 'read_file' });
    assert.equal(caseRes.allow, false);
  }
});
