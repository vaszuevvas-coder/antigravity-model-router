import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  mineGitCoChangeGraph,
  queryCoChangePartners,
  verifyExportArityAndKeyContracts,
} from '../core/cpu-graph-contracts.mjs';

registerSuiteLifecycle(test);

test('AUD-307: mineGitCoChangeGraph counts single-file commits in fileWeight and preserves commitIdx decay across solo/bulk commits', () => {
  const tmpRepo = makeTempDir('amr-w04-307-git-');
  const runGit = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', windowsHide: true });
  runGit(['init']);
  runGit(['config', 'user.email', 'test@example.com']);
  runGit(['config', 'user.name', 'Test']);

  // 2 older co-change commits touching core.js + helper.js
  for (let i = 0; i < 2; i++) {
    fs.writeFileSync(path.join(tmpRepo, 'core.js'), `export const core = ${i};\n`, 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'helper.js'), `export const helper = ${i};\n`, 'utf8');
    runGit(['add', 'core.js', 'helper.js']);
    runGit(['commit', '-m', `cochange-${i}`]);
  }

  // 10 newer single-file commits touching ONLY core.js
  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(path.join(tmpRepo, 'core.js'), `export const core = ${100 + i};\n`, 'utf8');
    runGit(['add', 'core.js']);
    runGit(['commit', '-m', `solo-${i}`]);
  }

  // 1 newest bulk commit touching 8 files (> maxFilesPerCommit: 5)
  const bulkNames = [];
  for (let i = 0; i < 8; i++) {
    const name = `bulk-${i}.js`;
    bulkNames.push(name);
    fs.writeFileSync(path.join(tmpRepo, name), `export const b = ${i};\n`, 'utf8');
  }
  runGit(['add', ...bulkNames]);
  runGit(['commit', '-m', 'bulk-commit']);

  const graph = mineGitCoChangeGraph(tmpRepo, {
    maxCommits: 50,
    halfLifeCommits: 10,
    maxFilesPerCommit: 5,
  });

  assert.equal(graph.ok, true);
  assert.equal(graph.totalCommits, 12, 'totalCommits should count all non-bulk commits (2 co-change + 10 solo)');

  const corePartners = graph.pairs.get('core.js') || [];
  const helperEntry = corePartners.find((p) => p.file === 'helper.js');
  assert.ok(helperEntry, 'expected helper.js as co-change partner of core.js');
  assert.equal(helperEntry.coCommits, 2);
  // True decayed confidence is ~0.114; dropping solo commits wrongly inflated it to 1.0
  assert.ok(
    helperEntry.confidence < 0.35,
    `expected core.js -> helper.js confidence < 0.35 after 10 solo commits, got ${helperEntry.confidence}`
  );
  // Intervening 1 bulk + 10 solo commits put the 2 co-changes at commitIdx 11 and 12 -> weight ~0.902 (< 1.0)
  assert.ok(
    helperEntry.weight < 1.0,
    `expected decayed pair weight < 1.0 across 11 intervening commits, got ${helperEntry.weight}`
  );

  // Reverse direction: helper.js only ever changed alongside core.js -> confidence stays 1.0
  const helperPartners = graph.pairs.get('helper.js') || [];
  const coreEntry = helperPartners.find((p) => p.file === 'core.js');
  assert.ok(coreEntry);
  assert.equal(coreEntry.confidence, 1);

  // High-confidence alert threshold (>= 0.75) must NOT fire for core.js -> helper.js
  const queried = queryCoChangePartners(tmpRepo, 'core.js', {
    minSupport: 2,
    minConfidence: 0.75,
    maxCommits: 50,
  });
  assert.equal(queried.ok, true);
  assert.equal(queried.partners.length, 0);
});

test('AUD-305: splitTopLevel preserves TypeScript generic commas in parameter lists without breaking call-site comparisons', () => {
  const tsLib = [
    'export function mergeCache(',
    '  cache: Map<string, number>,',
    '  fallback: Record<string, unknown> = {},',
    '  picker?: Pick<Config, "a" | "b">',
    ') {',
    '  return cache;',
    '}',
    'export const combine = (',
    '  fn: (a: Map<string, number>) => Record<string, number>,',
    '  flag = x < y,',
    '  other = a > b',
    '): void => {',
    '  return undefined;',
    '};',
  ].join('\n');

  const validCaller = [
    "import { mergeCache, combine } from './cache.ts';",
    'mergeCache(new Map());',
    'mergeCache(new Map(), { a: 1 });',
    'mergeCache(a < b, c > d);',
    'combine((m) => ({}));',
  ].join('\n');

  const okRes = verifyExportArityAndKeyContracts('cache.ts', tsLib, [{ file: 'caller.ts', text: validCaller }]);
  assert.equal(okRes.valid, true, JSON.stringify(okRes.issues));

  const badCaller = [
    "import { mergeCache } from './cache.ts';",
    'mergeCache();',
    'mergeCache(new Map(), {}, {}, "extra");',
  ].join('\n');

  const badRes = verifyExportArityAndKeyContracts('cache.ts', tsLib, [{ file: 'caller.ts', text: badCaller }]);
  assert.equal(badRes.valid, false);
  assert.equal(badRes.issues.length, 2);
  assert.ok(badRes.issues.every((i) => i.type === 'arity_mismatch' && /expects 1\.\.3 args/.test(i.detail)));
});

test('AUD-306: findOwnFunctionBody opens body after non-object TS return types and never steals following async function body', () => {
  const tsLib = [
    'export function logMany(prefix: string): void {',
    '  console.log(prefix, Array.from(arguments).slice(1));',
    '}',
    'export function fetchMany(url: string): Promise<Map<string, number>> {',
    '  return Promise.resolve(arguments[1]);',
    '}',
    'export function makeUnion(a: string): { ok: boolean } | { err: string } {',
    '  return arguments.length > 1 ? { ok: true } : { err: a };',
    '}',
    "export function statusOf(a: string): 'ok' | 'err' {",
    "  return arguments.length > 1 ? 'ok' : 'err';",
    '}',
    'export function strictFn(a: string): void {',
    '  console.log(a);',
    '}',
    'async function nextHelper() {',
    '  return arguments.length;',
    '}',
    'export function overloadOnly(a: string): void',
    'async function afterOverload() {',
    '  return arguments.length;',
    '}',
  ].join('\n');

  const validVariadicCaller = [
    "import { logMany, fetchMany, makeUnion, statusOf } from './fns.ts';",
    "logMany('ok', 1, 2);",
    "fetchMany('/api', new Map(), 'extra');",
    "makeUnion('x', 1);",
    "statusOf('x', 1);",
  ].join('\n');

  const variadicRes = verifyExportArityAndKeyContracts('fns.ts', tsLib, [
    { file: 'caller.ts', text: validVariadicCaller },
  ]);
  assert.equal(variadicRes.valid, true, JSON.stringify(variadicRes.issues));

  const badStrictCaller = [
    "import { strictFn, overloadOnly } from './fns.ts';",
    "strictFn('a', 'extra1', 'extra2');",
    "overloadOnly('a', 'extra');",
  ].join('\n');

  const strictRes = verifyExportArityAndKeyContracts('fns.ts', tsLib, [
    { file: 'strict-caller.ts', text: badStrictCaller },
  ]);
  assert.equal(strictRes.valid, false);
  assert.equal(strictRes.issues.length, 2, JSON.stringify(strictRes.issues));
  assert.ok(strictRes.issues.some((i) => i.symbol === 'strictFn' && i.type === 'arity_mismatch'));
  assert.ok(strictRes.issues.some((i) => i.symbol === 'overloadOnly' && i.type === 'arity_mismatch'));
});

test('AUD-308: destructured required-key guard accepts ES6 method shorthands/getters and still validates objects with nested spreads', () => {
  const lib = [
    'export function registerPlugin({ name, setup }) {',
    '  return setup(name);',
    '}',
    'export function runReq({ async, get }) {',
    '  return [async, get];',
    '}',
  ].join('\n');

  const validCaller = [
    "import { registerPlugin, runReq } from './plugin.mjs';",
    "registerPlugin({ name: 'a', setup(x) { return x; } });",
    "registerPlugin({ name: 'b', async setup(x) { return x; } });",
    "registerPlugin({ name: 'c', *setup() { yield 1; } });",
    "registerPlugin({ get name() { return 'd'; }, async *setup() { yield 2; } });",
    "registerPlugin({ ...defaults, name: 'e' });",
    'runReq({ async: true, get() { return 1; } });',
  ].join('\n');

  const okRes = verifyExportArityAndKeyContracts('plugin.mjs', lib, [{ file: 'ok.mjs', text: validCaller }]);
  assert.equal(okRes.valid, true, JSON.stringify(okRes.issues));

  const badCaller = [
    "import { registerPlugin, runReq } from './plugin.mjs';",
    "registerPlugin({ name: 'a', tags: [...base] });",
    "registerPlugin({ name: 'b', meta: { ...extra } });",
    'runReq({ async: true });',
  ].join('\n');

  const badRes = verifyExportArityAndKeyContracts('plugin.mjs', lib, [{ file: 'bad.mjs', text: badCaller }]);
  assert.equal(badRes.valid, false);
  assert.equal(badRes.issues.length, 3, JSON.stringify(badRes.issues));
  assert.equal(
    badRes.issues.filter((i) => i.symbol === 'registerPlugin' && i.type === 'destructured_key_mismatch' && /setup/.test(i.detail)).length,
    2
  );
  assert.ok(badRes.issues.some((i) => i.symbol === 'runReq' && i.type === 'destructured_key_mismatch' && /get/.test(i.detail)));
});
