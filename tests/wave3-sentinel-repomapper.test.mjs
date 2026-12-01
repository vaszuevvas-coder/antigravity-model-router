import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { BackgroundSentinel } from '../core/background-sentinel.mjs';
import {
  extractExportedSymbols,
  extractFileSymbols,
  extractFileSymbolsWithRanges,
  generateRepoMap,
  verifySemanticContracts,
} from '../core/repo-mapper.mjs';

registerSuiteLifecycle(test);

test('HIGH-33: _checkSyntaxCached ignores transient execFileSync failures and never caches them', () => {
  const transientErrors = [
    Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM' }),
    Object.assign(new Error('Process killed'), { killed: true, status: null, signal: 'SIGKILL' }),
    Object.assign(new Error('spawnSync node ENOENT'), { code: 'ENOENT', errno: -4058, status: null }),
    Object.assign(new Error('Terminated by signal'), { signal: 'SIGTERM', status: null }),
  ];

  for (const err of transientErrors) {
    let calls = 0;
    const sentinel = new BackgroundSentinel({
      cacheDir: makeTempDir('w3-h33-transient-'),
      execFileSyncFn: () => {
        calls += 1;
        if (calls === 1) throw err;
        return '';
      },
    });

    const esmCode = 'export const answer = 42;\n';
    const first = sentinel._checkSyntaxCached('src/mod.mjs', '.mjs', esmCode);
    assert.equal(first.valid, true);
    assert.equal(first.error, '');
    assert.equal(first.transient, true);
    assert.equal(sentinel.syntaxSha1Cache.size, 0, 'transient error must not enter syntaxSha1Cache');

    // Second call with healthy subprocess re-runs and caches deterministic valid result
    const second = sentinel._checkSyntaxCached('src/mod.mjs', '.mjs', esmCode);
    assert.equal(calls, 2);
    assert.equal(second.valid, true);
    assert.equal(second.transient, undefined);
    assert.equal(sentinel.syntaxSha1Cache.size, 1);

    // Third call hits cache
    const third = sentinel._checkSyntaxCached('src/mod.mjs', '.mjs', esmCode);
    assert.equal(calls, 2);
    assert.equal(third.valid, true);
  }
});

test('HIGH-33: _checkSyntaxCached still caches real ESM SyntaxError and strips UTF-8 BOM from JSON', () => {
  const sentinel = new BackgroundSentinel({
    cacheDir: makeTempDir('w3-h33-real-'),
  });

  // Real ESM SyntaxError via actual node --input-type=module --check
  const brokenEsm = 'export const broken = ;\n';
  const badRes = sentinel._checkSyntaxCached('src/broken.mjs', '.mjs', brokenEsm);
  assert.equal(badRes.valid, false);
  assert.equal(badRes.transient, undefined);
  assert.match(badRes.error, /SyntaxError/i);
  assert.equal(sentinel.syntaxSha1Cache.size, 1);

  // Confirm cached result is reused without re-running subprocess
  let invokedAfterCache = false;
  sentinel._execFileSync = () => {
    invokedAfterCache = true;
    return '';
  };
  const cachedBadRes = sentinel._checkSyntaxCached('src/broken.mjs', '.mjs', brokenEsm);
  assert.equal(invokedAfterCache, false);
  assert.equal(cachedBadRes.valid, false);

  // UTF-8 BOM JSON validates as valid: true
  const bomValidJson = '\uFEFF{"name": "tunnel", "ok": true}\n';
  const jsonOk = sentinel._checkSyntaxCached('config/bom-valid.json', '.json', bomValidJson);
  assert.equal(jsonOk.valid, true);
  assert.equal(jsonOk.error, '');

  // Malformed UTF-8 BOM JSON still fails deterministically
  const bomBadJson = '\uFEFF{"name": }\n';
  const jsonBad = sentinel._checkSyntaxCached('config/bom-bad.json', '.json', bomBadJson);
  assert.equal(jsonBad.valid, false);
  assert.match(jsonBad.error, /Invalid JSON/);
});

test('HIGH-35: Python files with /* globs in comments and docstrings retain all imports, symbols, ranges, and exports', () => {
  const pyWithAll = [
    '# Clean dist/* before packaging',
    '"""',
    'Collects modules matching src/*.py and assets/*/*.json.',
    '"""',
    'import os',
    'from pathlib import Path',
    '',
    '__all__ = ["BuildRunner", "clean_dist"]',
    '',
    'class BuildRunner:',
    '    def run(self, root: Path):',
    '        return str(root)',
    '',
    'def clean_dist(target: str):',
    '    return os.path.join(target, "dist/*")',
    '',
    'async def sync_assets(pattern: str = "src/*.py"):',
    '    return pattern',
    '',
  ].join('\n');

  const { imports, symbols } = extractFileSymbols('.py', pyWithAll);
  assert.ok(imports.includes('os'), `expected os import, got: ${JSON.stringify(imports)}`);
  assert.ok(imports.includes('pathlib'), `expected pathlib import, got: ${JSON.stringify(imports)}`);
  assert.ok(symbols.some((s) => s.includes('class BuildRunner')), `missing BuildRunner in ${JSON.stringify(symbols)}`);
  assert.ok(symbols.some((s) => s.includes('def clean_dist(')), `missing clean_dist in ${JSON.stringify(symbols)}`);
  assert.ok(symbols.some((s) => s.includes('def sync_assets(')), `missing sync_assets in ${JSON.stringify(symbols)}`);

  const ranges = extractFileSymbolsWithRanges('.py', pyWithAll);
  const names = ranges.map((r) => r.name);
  assert.ok(names.includes('BuildRunner'), `missing BuildRunner range: ${JSON.stringify(names)}`);
  assert.ok(names.includes('clean_dist'), `missing clean_dist range: ${JSON.stringify(names)}`);
  assert.ok(names.includes('sync_assets'), `missing sync_assets range: ${JSON.stringify(names)}`);

  const exported = extractExportedSymbols('.py', pyWithAll);
  assert.deepEqual(exported.sort(), ['BuildRunner', 'clean_dist']);

  // Python module without __all__ should also preserve public defs/classes after `# dist/*`
  const pyNoAll = [
    '# Remove build/* artifacts',
    'def public_task(glob_pat="src/*.py"):',
    '    return glob_pat',
    '',
    'def _private_helper():',
    '    return None',
    '',
  ].join('\n');
  const exportedNoAll = extractExportedSymbols('.py', pyNoAll);
  assert.deepEqual(exportedNoAll, ['public_task']);

  // RepoMap integration check on a temporary Python workspace
  const pyRepo = makeTempDir('w3-h35-py-repo-');
  fs.writeFileSync(path.join(pyRepo, 'builder.py'), pyWithAll, 'utf8');
  const mapRes = generateRepoMap(pyRepo);
  const pyEntry = mapRes.filesIndex.find((f) => f.file === 'builder.py');
  assert.ok(pyEntry, 'builder.py should be indexed in RepoMap');
  assert.ok(pyEntry.imports.includes('pathlib'));
  assert.ok(pyEntry.symbolsWithRanges.some((s) => s.name === 'clean_dist'));
  assert.ok(pyEntry.exportedSymbols.includes('BuildRunner'));

  // Sanity: JS block-comment masking remains active for non-Python files
  const jsWithBlockComment = [
    '/* export function ghostFn() {} */',
    'export function realFn() { return 1; }',
  ].join('\n');
  const jsExported = extractExportedSymbols('.js', jsWithBlockComment);
  assert.deepEqual(jsExported, ['realFn']);
});

test('HIGH-36: verifySemanticContracts Check B catches mismatched destructured params across @/, ~/, #/, and root-relative imports', () => {
  const repoDir = makeTempDir('w3-h36-aliases-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'src', 'api.js'),
    [
      'export function fetchUser({ userId, includeRoles = false } = {}) {',
      '  return { userId, includeRoles };',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'at-consumer.js'),
    [
      "import { fetchUser } from '@/api';",
      'export const runAt = () => fetchUser({ userId: 1, badAtKey: true });',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'tilde-consumer.js'),
    [
      "import { fetchUser as loadUser } from '~/api';",
      'export const runTilde = () => loadUser({ userId: 2, badTildeKey: 123 });',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'hash-consumer.js'),
    [
      "import { fetchUser } from '#/api';",
      'export const runHash = () => fetchUser({ userId: 3, badHashKey: "x" });',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'root-rel-consumer.js'),
    [
      "import { fetchUser } from 'src/api';",
      'export const runRootRel = () => fetchUser({ userId: 4, badRootRelKey: 1 });',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'cjs-hash-consumer.cjs'),
    [
      "const { fetchUser } = require('#/api');",
      'module.exports = () => fetchUser({ userId: 5, badCjsHashKey: true });',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'valid-consumer.js'),
    [
      "import { fetchUser } from '@/api';",
      'export const runValid = () => fetchUser({ userId: 6, includeRoles: true });',
      '',
    ].join('\n'),
    'utf8'
  );

  const res = verifySemanticContracts(repoDir, 'src/api.js');
  assert.equal(res.valid, false);

  const paramIssues = res.issues.filter((i) => i.type === 'param_key_mismatch');
  const detailsByFile = new Map(paramIssues.map((i) => [i.file, i.detail]));

  assert.match(detailsByFile.get('src/at-consumer.js') || '', /badAtKey/);
  assert.match(detailsByFile.get('src/tilde-consumer.js') || '', /badTildeKey/);
  assert.match(detailsByFile.get('src/hash-consumer.js') || '', /badHashKey/);
  assert.match(detailsByFile.get('src/root-rel-consumer.js') || '', /badRootRelKey/);
  assert.match(detailsByFile.get('src/cjs-hash-consumer.cjs') || '', /badCjsHashKey/);
  assert.equal(detailsByFile.has('src/valid-consumer.js'), false, 'valid caller must not report param_key_mismatch');

  // Root-level file imported via #/alias should also match
  const rootRepoDir = makeTempDir('w3-h36-root-hash-');
  fs.writeFileSync(
    path.join(rootRepoDir, 'api.js'),
    'export function saveItem({ id, name } = {}) { return { id, name }; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(rootRepoDir, 'caller.js'),
    "import { saveItem } from '#/api';\nsaveItem({ id: 1, wrongRootHashKey: true });\n",
    'utf8'
  );
  const rootRes = verifySemanticContracts(rootRepoDir, 'api.js');
  assert.equal(rootRes.valid, false);
  assert.ok(
    rootRes.issues.some((i) => i.type === 'param_key_mismatch' && i.file === 'caller.js' && /wrongRootHashKey/.test(i.detail)),
    `expected wrongRootHashKey issue, got: ${JSON.stringify(rootRes.issues)}`
  );
});
