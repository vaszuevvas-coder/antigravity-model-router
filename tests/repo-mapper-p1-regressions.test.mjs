import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { computeSymbolReplacement } from '../core/diff-patcher.mjs';
import {
  extractExportedSymbols,
  extractFileSymbolsWithRanges,
  findReverseImporters,
  rankRepoByPageRank,
  verifyImportContracts,
  verifySemanticContracts,
} from '../core/repo-mapper.mjs';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AUD-018: computeBraceEndLine scans beyond 120 lines so diff-patcher finds deep class methods and full functions', () => {
  const filler = Array.from({ length: 135 }, (_, i) => `  step${i}() { return ${i}; }`);
  const classCode = [
    'export class HugeEngine {',
    ...filler,
    '  deepTarget(x) {',
    '    return x + 42;',
    '  }',
    '}',
    'export function longStandalone(n) {',
    ...Array.from({ length: 135 }, (_, i) => `  const v${i} = n + ${i};`),
    '  return v134;',
    '}',
  ].join('\n');

  const syms = extractFileSymbolsWithRanges('.mjs', classCode);
  const cls = syms.find((s) => s.kind === 'class' && s.name === 'HugeEngine');
  const meth = syms.find((s) => s.name === 'deepTarget');
  const fn = syms.find((s) => s.name === 'longStandalone');
  assert.ok(cls && meth && fn);
  assert.equal(cls.endLine, 140);
  assert.ok(meth.endLine <= cls.endLine);
  assert.equal(fn.endLine, classCode.split('\n').length);

  const patchedMeth = computeSymbolReplacement(
    classCode,
    'HugeEngine.deepTarget',
    '  deepTarget(x) {\n    return x * 2;\n  }',
    'huge.mjs'
  );
  assert.match(patchedMeth.nextContent, /return x \* 2;/);
  assert.doesNotMatch(patchedMeth.nextContent, /return x \+ 42;/);

  const patchedFn = computeSymbolReplacement(
    classCode,
    'longStandalone',
    'export function longStandalone(n) {\n  return n;\n}',
    'huge.mjs'
  );
  assert.doesNotMatch(patchedFn.nextContent, /v134/);
  assert.match(patchedFn.nextContent, /export function longStandalone\(n\) \{\n  return n;\n\}$/);
});

test('AUD-014: computeBraceEndLine handles // inside string literals (URLs) without overshooting endLine', () => {
  const code = [
    'export const getUrl = () => { return "https://example.com/path"; };',
    'export function nextFn() {',
    '  return 7;',
    '}',
  ].join('\n');

  const syms = extractFileSymbolsWithRanges('.mjs', code);
  const urlSym = syms.find((s) => s.name === 'getUrl');
  const nextSym = syms.find((s) => s.name === 'nextFn');
  assert.ok(urlSym && nextSym);
  assert.equal(urlSym.startLine, 1);
  assert.equal(urlSym.endLine, 1);
  assert.equal(nextSym.startLine, 2);
  assert.equal(nextSym.endLine, 4);
});

test('AUD-013: relative imports never fall through to basename/suffix matching in findReverseImporters', () => {
  const ws = mkTmp('amr-repomap-rel-');
  try {
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'pages'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'other'), { recursive: true });

    const srcUtils = path.join(ws, 'src', 'utils.mjs');
    const pagesUtils = path.join(ws, 'pages', 'utils.mjs');
    const pagesHome = path.join(ws, 'pages', 'home.mjs');
    const srcConsumer = path.join(ws, 'src', 'app.mjs');
    const srcIndex = path.join(ws, 'src', 'index.mjs');
    const otherIndex = path.join(ws, 'other', 'index.mjs');
    const otherUser = path.join(ws, 'other', 'use.mjs');

    fs.writeFileSync(srcUtils, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(pagesUtils, 'export const a = 2;\n', 'utf8');
    fs.writeFileSync(pagesHome, "import { a } from './utils.mjs';\nexport const h = a;\n", 'utf8');
    fs.writeFileSync(srcConsumer, "import { a } from './utils.mjs';\nexport const s = a;\n", 'utf8');
    fs.writeFileSync(srcIndex, 'export const idx = 1;\n', 'utf8');
    fs.writeFileSync(otherIndex, 'export const idx = 2;\n', 'utf8');
    fs.writeFileSync(otherUser, "import { idx } from './index';\nexport const u = idx;\n", 'utf8');

    const revUtils = findReverseImporters(ws, srcUtils, 20);
    const utilsDeps = revUtils.dependents.map((d) => d.file);
    assert.deepEqual(utilsDeps, ['src/app.mjs']);

    const revIndex = findReverseImporters(ws, srcIndex, 20);
    const indexDeps = revIndex.dependents.map((d) => d.file);
    assert.deepEqual(indexDeps, []);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('AUD-015: verifyImportContracts, buildDependencyGraph, and extractExportedSymbols support TS NodeNext, ?query, and function*', () => {
  const ws = mkTmp('amr-repomap-ts-');
  try {
    fs.mkdirSync(path.join(ws, 'core'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });

    const typesTs = path.join(ws, 'core', 'types.ts');
    const serviceTs = path.join(ws, 'src', 'service.ts');
    fs.writeFileSync(
      typesTs,
      'export type ActiveUser = { id: string };\nexport function normalFn() { return 1; }\nexport function* genIds() { yield 1; }\nexport function*genCompact() { yield 2; }\n',
      'utf8'
    );
    fs.writeFileSync(
      serviceTs,
      "import { MissingUser, normalFn, genIds, genCompact } from '../core/types.js?worker';\nexport const u = [MissingUser, normalFn, genIds, genCompact];\n",
      'utf8'
    );

    const exported = extractExportedSymbols('.ts', fs.readFileSync(typesTs, 'utf8'));
    assert.ok(exported.includes('normalFn'));
    assert.ok(exported.includes('genIds'));
    assert.ok(exported.includes('genCompact'));

    const ic = verifyImportContracts(ws, typesTs);
    assert.equal(ic.valid, false);
    assert.equal(ic.brokenImports.length, 1);
    assert.deepEqual(ic.brokenImports[0].missingSymbols, ['MissingUser']);

    const pr = rankRepoByPageRank(ws, 'ActiveUser genIds');
    const typesRank = pr.rankedFiles.find((f) => f.file === 'core/types.ts');
    const svcRank = pr.rankedFiles.find((f) => f.file === 'src/service.ts');
    assert.ok(typesRank && svcRank);
    assert.ok(typesRank.score > svcRank.score, 'core/types.ts imported via NodeNext .js?worker must get incoming PageRank edge');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('AUD-016: verifySemanticContracts & splitTopLevelCommas handle nested {} defaults, escaped backslashes, and ignore obj.fn / comments / strings', () => {
  const ws = mkTmp('amr-repomap-sem-');
  try {
    const apiPath = path.join(ws, 'api.mjs');
    const callerPath = path.join(ws, 'caller.mjs');

    fs.writeFileSync(
      apiPath,
      'export function run({ opts = { nested: 1 }, dryRun = false, dir = "" }) {\n  return { opts, dryRun, dir };\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      callerPath,
      [
        "import { run } from './api.mjs';",
        "// run({ fakeCommentKey: 1 });",
        "const txt = 'run({ fakeStringKey: 1 })';",
        "const helper = { run: (x) => x };",
        "helper.run({ methodObjKey: 1 });",
        "run({ dir: 'C:\\\\', dryRun: true });",
        "run({ dir: 'C:\\\\', badKey: 1 });",
      ].join('\n'),
      'utf8'
    );

    const sem = verifySemanticContracts(ws, apiPath);
    assert.equal(sem.valid, false);
    assert.equal(sem.issues.length, 1);
    assert.match(sem.issues[0].detail, /"badKey"/);
    assert.doesNotMatch(sem.issues[0].detail, /"dryRun"|"fakeCommentKey"|"fakeStringKey"|"methodObjKey"/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
