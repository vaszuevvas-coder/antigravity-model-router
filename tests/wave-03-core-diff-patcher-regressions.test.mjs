import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  applySearchReplace,
  applySymbolReplacement,
  checkOverwriteGuard,
  computePatchedContent,
  simulateToolEditInMemory,
} from '../core/diff-patcher.mjs';

registerSuiteLifecycle(test);

function withIsolatedCacheDir(fn) {
  const tmpRoot = makeTempDir('amr-w03-dp-');
  const cacheDir = path.join(tmpRoot, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    return fn({ tmpRoot, cacheDir });
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
}

function withPlatform(mockPlatform, fn) {
  const origDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: mockPlatform,
    configurable: true,
    writable: false,
    enumerable: true,
  });
  try {
    return fn();
  } finally {
    if (origDesc) {
      Object.defineProperty(process, 'platform', origDesc);
    }
  }
}

test('AUD-207: atomicWriteTextSync preserves POSIX mode (0o755 / 0o600) in applySearchReplace and applySymbolReplacement', () => {
  const tmpDir = makeTempDir('amr-aud207-');
  const execFile = path.join(tmpDir, 'run.mjs');
  const secretFile = path.join(tmpDir, 'secret.mjs');

  fs.writeFileSync(execFile, 'export function run() {\n  return 1;\n}\n', 'utf8');
  fs.writeFileSync(secretFile, 'export function token() {\n  return "a";\n}\n', 'utf8');

  if (process.platform !== 'win32') {
    fs.chmodSync(execFile, 0o755);
    fs.chmodSync(secretFile, 0o600);

    applySearchReplace(
      execFile,
      '<<<<<<< SEARCH\n  return 1;\n=======\n  return 2;\n>>>>>>> REPLACE'
    );
    assert.equal(fs.statSync(execFile).mode & 0o777, 0o755, 'applySearchReplace must preserve 0o755');

    applySymbolReplacement(secretFile, 'token', 'export function token() {\n  return "b";\n}');
    assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600, 'applySymbolReplacement must preserve 0o600');
    return;
  }

  // On Windows, exercise the exact POSIX code path with platform='linux' and fs spies
  const origStatSync = fs.statSync;
  const origWriteFileSync = fs.writeFileSync;
  const origChmodSync = fs.chmodSync;
  const origRenameSync = fs.renameSync;

  const events = [];
  const modeByTarget = new Map([
    [path.resolve(execFile), 0o100755],
    [path.resolve(secretFile), 0o100600],
  ]);

  fs.statSync = function patchedStatSync(p, opts) {
    const res = origStatSync.call(fs, p, opts);
    const fakeMode = modeByTarget.get(path.resolve(String(p)));
    if (fakeMode !== undefined) {
      return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { mode: fakeMode });
    }
    return res;
  };
  fs.writeFileSync = function patchedWriteFileSync(p, data, opts) {
    const sp = String(p);
    if (sp.endsWith('.tmp') && (sp.startsWith(`${path.resolve(execFile)}.`) || sp.startsWith(`${path.resolve(secretFile)}.`))) {
      events.push({ op: 'write', path: sp, opts });
    }
    return origWriteFileSync.call(fs, p, data, opts);
  };
  fs.chmodSync = function patchedChmodSync(p, mode) {
    const sp = String(p);
    if (sp.endsWith('.tmp') && (sp.startsWith(`${path.resolve(execFile)}.`) || sp.startsWith(`${path.resolve(secretFile)}.`))) {
      events.push({ op: 'chmod', path: sp, mode });
      return;
    }
    return origChmodSync.call(fs, p, mode);
  };
  fs.renameSync = function patchedRenameSync(oldPath, newPath) {
    const sp = String(newPath);
    if (sp === path.resolve(execFile) || sp === path.resolve(secretFile)) {
      events.push({ op: 'rename', from: String(oldPath), to: sp });
    }
    return origRenameSync.call(fs, oldPath, newPath);
  };

  try {
    withPlatform('linux', () => {
      applySearchReplace(
        execFile,
        '<<<<<<< SEARCH\n  return 1;\n=======\n  return 2;\n>>>>>>> REPLACE'
      );
      applySymbolReplacement(secretFile, 'token', 'export function token() {\n  return "b";\n}');
    });

    const execEvents = events.filter((e) => (e.path || e.to || '').startsWith(path.resolve(execFile)));
    const execWrite = execEvents.find((e) => e.op === 'write');
    const execChmod = execEvents.find((e) => e.op === 'chmod');
    const execRenameIdx = execEvents.findIndex((e) => e.op === 'rename');
    const execChmodIdx = execEvents.findIndex((e) => e.op === 'chmod');
    assert.ok(execWrite && typeof execWrite.opts === 'object', 'writeFileSync must pass options object with mode for 0o755');
    assert.equal(execWrite.opts.mode, 0o755);
    assert.ok(execChmod, 'chmodSync must be called on tempPath before renameSync');
    assert.equal(execChmod.mode, 0o755);
    assert.ok(execChmodIdx < execRenameIdx, 'chmodSync must occur before renameSync');

    const secretEvents = events.filter((e) => (e.path || e.to || '').startsWith(path.resolve(secretFile)));
    const secretWrite = secretEvents.find((e) => e.op === 'write');
    const secretChmod = secretEvents.find((e) => e.op === 'chmod');
    const secretRenameIdx = secretEvents.findIndex((e) => e.op === 'rename');
    const secretChmodIdx = secretEvents.findIndex((e) => e.op === 'chmod');
    assert.ok(secretWrite && typeof secretWrite.opts === 'object', 'writeFileSync must pass options object with mode for 0o600');
    assert.equal(secretWrite.opts.mode, 0o600);
    assert.ok(secretChmod, 'chmodSync must be called on tempPath before renameSync for 0o600');
    assert.equal(secretChmod.mode, 0o600);
    assert.ok(secretChmodIdx < secretRenameIdx, 'chmodSync must occur before renameSync for 0o600');
  } finally {
    fs.statSync = origStatSync;
    fs.writeFileSync = origWriteFileSync;
    fs.chmodSync = origChmodSync;
    fs.renameSync = origRenameSync;
  }
});

test('AUD-206: Fuzzy Indentation Snap preserves tabs when matched block starts at column 0', () => {
  // 1. Go function starting at column 0 with tab-indented body, patched with 2-space SEARCH/REPLACE
  const goSrc = 'func serve() {\n\tx := 1\n\treturn x\n}\n';
  const goPatch = [
    '<<<<<<< SEARCH',
    'func serve() {',
    '  x := 1',
    '  return x',
    '}',
    '=======',
    'func serve() {',
    '  x := 2',
    '  return x',
    '}',
    '>>>>>>> REPLACE',
  ].join('\n');
  const goRes = computePatchedContent(goSrc, goPatch);
  assert.equal(goRes.nextContent, 'func serve() {\n\tx := 2\n\treturn x\n}\n');
  assert.equal(goRes.fuzzySnappedBlocks, 1);

  // 2. Makefile target starting at column 0 with tab-indented recipe
  const makeSrc = 'build:\n\tgo build ./...\n\techo done\n';
  const makePatch = [
    '<<<<<<< SEARCH',
    'build:',
    '    go build ./...',
    '    echo done',
    '=======',
    'build:',
    '    go build -v ./...',
    '    echo done',
    '>>>>>>> REPLACE',
  ].join('\n');
  const makeRes = computePatchedContent(makeSrc, makePatch);
  assert.equal(makeRes.nextContent, 'build:\n\tgo build -v ./...\n\techo done\n');

  // 3. Column-0 flat matched slice with no indented lines falls back to file-level tab detection
  const flatSrc = 'all:\n\techo all\n\nlint:  \n# run linter\n';
  const flatPatch = [
    '<<<<<<< SEARCH',
    'lint:',
    '# run linter',
    '=======',
    'lint:',
    '  golangci-lint run',
    '>>>>>>> REPLACE',
  ].join('\n');
  const flatRes = computePatchedContent(flatSrc, flatPatch);
  assert.equal(flatRes.fuzzySnappedBlocks, 1);
  assert.equal(flatRes.nextContent, 'all:\n\techo all\n\nlint:\n\tgolangci-lint run\n');

  // 4. Space-indented block inside a file must NOT be converted to tabs
  const spaceSrc = 'function add(a, b) {\n  return a + b;\n}\n';
  const spacePatch = [
    '<<<<<<< SEARCH',
    'function add(a, b) {',
    '    return a + b;',
    '}',
    '=======',
    'function add(a, b) {',
    '    return a * b;',
    '}',
    '>>>>>>> REPLACE',
  ].join('\n');
  const spaceRes = computePatchedContent(spaceSrc, spacePatch);
  assert.equal(spaceRes.nextContent, 'function add(a, b) {\n  return a * b;\n}\n');
});

test('AUD-204: simulateToolEditInMemory checks isSystemCacheOrBrainPath on resolvedPath', () => {
  const wsDir = makeTempDir('amr-aud204-');
  const srcDir = path.join(wsDir, 'core');
  fs.mkdirSync(srcDir, { recursive: true });
  const appFile = path.join(srcDir, 'app.mjs');
  fs.writeFileSync(appFile, 'export function ok() {\n  return 1;\n}\n', 'utf8');

  // 1. Traversal through .cache/../core/app.mjs must NOT bypass syntax check
  const simTraversalWrite = simulateToolEditInMemory(
    'write_file',
    { Path: '.cache/../core/app.mjs', Content: 'export function broken( {' },
    { workspaceRoot: wsDir }
  );
  assert.equal(simTraversalWrite.checked, true, '.cache/../ traversal must be resolved and checked');
  assert.equal(simTraversalWrite.valid, false, 'broken JS via .cache/../ traversal must fail syntax check');

  const simTraversalEdit = simulateToolEditInMemory(
    'edit_file',
    { Path: '.cache/../core/app.mjs', Target: 'return 1;', Replacement: 'return (;' },
    { workspaceRoot: wsDir }
  );
  assert.equal(simTraversalEdit.checked, true, 'edit_file with .cache/../ traversal must be checked');
  assert.equal(simTraversalEdit.valid, false, 'edit_file with broken syntax via .cache/../ must fail');

  // 2. Relative path inside antigravity/brain/<id> workspaceRoot must be recognized as brain path
  const brainDir = path.join(wsDir, '.gemini', 'antigravity', 'brain', 'conv-123');
  fs.mkdirSync(brainDir, { recursive: true });
  const simBrainRel = simulateToolEditInMemory(
    'write_file',
    { Path: 'broken.mjs', Content: 'export function broken( {' },
    { workspaceRoot: brainDir }
  );
  assert.equal(simBrainRel.valid, true, 'brain artifact relative path should skip syntax check');
  assert.equal(simBrainRel.checked, false);
  assert.equal(simBrainRel.checker, 'none');
  assert.equal(simBrainRel.error, null);
  assert.equal(simBrainRel.simulatedContent, null);

  // 3. Relative scratch/ inside brain/<id> is still syntax-checked (allowBrainScratchCheck: true)
  const simBrainScratch = simulateToolEditInMemory(
    'write_file',
    { Path: 'scratch/helper.mjs', Content: 'export function broken( {' },
    { workspaceRoot: brainDir }
  );
  assert.equal(simBrainScratch.checked, true, 'brain scratch script must still be syntax-checked');
  assert.equal(simBrainScratch.valid, false);
});

test('AUD-208: checkOverwriteGuard handles null state safely and preserves case on POSIX keys', () => {
  withIsolatedCacheDir(({ tmpRoot }) => {
    const bigSrc = Array.from({ length: 65 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    const upperFile = path.join(tmpRoot, 'App.mjs');
    const lowerFile = path.join(tmpRoot, 'app.mjs');
    fs.writeFileSync(upperFile, bigSrc, 'utf8');
    if (process.platform !== 'win32') {
      fs.writeFileSync(lowerFile, bigSrc, 'utf8');
    }

    // 1. Passing state = null must not throw TypeError
    const nullStateFile = path.join(tmpRoot, 'null-state.mjs');
    fs.writeFileSync(nullStateFile, bigSrc, 'utf8');
    const nullRes = checkOverwriteGuard(
      'write_file',
      { Path: nullStateFile, Overwrite: true },
      null
    );
    assert.equal(nullRes.decision, 'deny');
    assert.equal(nullRes.overLimit, true);

    // 2. On POSIX, App.mjs and app.mjs must NOT collide on overwrite-guard.json keys
    withPlatform('linux', () => {
      const firstUpper = checkOverwriteGuard(
        'write_file',
        { Path: upperFile, Overwrite: true },
        { diffOnly: true, diffOnlyMaxLines: 30, workspaceRoot: tmpRoot }
      );
      assert.equal(firstUpper.decision, 'deny', 'first overwrite of App.mjs must be denied');

      const firstLower = checkOverwriteGuard(
        'write_file',
        { Path: lowerFile, Overwrite: true },
        { diffOnly: true, diffOnlyMaxLines: 30, workspaceRoot: tmpRoot }
      );
      assert.equal(
        firstLower.decision,
        'deny',
        'first overwrite of distinct cased app.mjs on POSIX must also be denied (not collide with App.mjs)'
      );

      // Confirming App.mjs retry is still allowed (was not deleted by app.mjs)
      const secondUpper = checkOverwriteGuard(
        'write_file',
        { Path: upperFile, Overwrite: true },
        { diffOnly: true, diffOnlyMaxLines: 30, workspaceRoot: tmpRoot }
      );
      assert.equal(secondUpper.decision, 'allow', 'retry of App.mjs must still be allowed');
    });
  });
});

test('AUD-205: checkOverwriteGuard exempts relative scratch/ without workspaceRoot while blocking traversal', () => {
  withIsolatedCacheDir(() => {
    const bigSrc = Array.from({ length: 65 }, (_, i) => `export const s${i} = ${i};`).join('\n');
    const virtualScratchAbs = path.resolve('scratch/aud205-virtual-big.mjs');
    const virtualEscapedAbs = path.resolve('aud205-escaped-big.mjs');

    const origExistsSync = fs.existsSync;
    const origReadFileSync = fs.readFileSync;
    fs.existsSync = function patchedExistsSync(p) {
      const resolved = path.resolve(String(p));
      if (resolved === virtualScratchAbs || resolved === virtualEscapedAbs) return true;
      return origExistsSync.call(fs, p);
    };
    fs.readFileSync = function patchedReadFileSync(p, enc) {
      const resolved = path.resolve(String(p));
      if (resolved === virtualScratchAbs || resolved === virtualEscapedAbs) return bigSrc;
      return origReadFileSync.call(fs, p, enc);
    };

    try {
      // 1. Relative scratch/ path without workspaceRoot must be allowed
      const scratchRes = checkOverwriteGuard(
        'write_file',
        { Path: 'scratch/aud205-virtual-big.mjs', Overwrite: true },
        { diffOnly: true, diffOnlyMaxLines: 30 }
      );
      assert.equal(scratchRes.decision, 'allow', 'relative scratch/ path must be exempted when workspaceRoot is omitted');
      assert.equal(scratchRes.overLimit, false);

      // 2. Relative ./scratch/ path without workspaceRoot must also be allowed
      const dotScratchRes = checkOverwriteGuard(
        'write_file',
        { Path: './scratch/aud205-virtual-big.mjs', Overwrite: true },
        { diffOnly: true, diffOnlyMaxLines: 30 }
      );
      assert.equal(dotScratchRes.decision, 'allow', './scratch/ path must be exempted when workspaceRoot is omitted');

      // 3. Traversal scratch/../aud205-escaped-big.mjs must NOT be exempted
      const escapeRes = checkOverwriteGuard(
        'write_file',
        { Path: 'scratch/../aud205-escaped-big.mjs', Overwrite: true },
        { diffOnly: true, diffOnlyMaxLines: 30 }
      );
      assert.equal(escapeRes.decision, 'deny', 'scratch/../ traversal must not bypass overwrite guard');
      assert.equal(escapeRes.overLimit, true);
    } finally {
      fs.existsSync = origExistsSync;
      fs.readFileSync = origReadFileSync;
    }
  });
});
