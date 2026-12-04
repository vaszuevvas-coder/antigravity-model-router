import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  clearReadSnapshots,
  computeMyersLineDelta,
  loadReadSnapshot,
  saveReadSnapshot,
} from '../core/cpu-delta-reread.mjs';
import { runSemanticMutationGuard } from '../core/cpu-mutation-guard.mjs';
import { resolveTunnelTempDir } from '../core/cache-dir.mjs';
import {
  appendDebugLog,
  readDebugLogEntries,
  sanitizeDebugPayload,
  sanitizeDebugText,
} from '../core/debug-logger.mjs';

registerSuiteLifecycle(test);

function makeLargeContent(tag = 'sample', lines = 70) {
  return Array.from({ length: lines }, (_, i) => `export const ${tag}_${i} = ${i};`).join('\n');
}

function sha1Of(text) {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

function withIsolatedCacheDir(fn) {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w09-cache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    return fn(cacheDir);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
  }
}

function withMockedPlatform(mockPlatform, fn) {
  const origDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: mockPlatform,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  try {
    return fn();
  } finally {
    if (origDesc) {
      Object.defineProperty(process, 'platform', origDesc);
    }
  }
}

// ============================================================================
// AUD-426: Case-sensitive POSIX path keying in cpu-delta-reread.mjs
// ============================================================================
test('AUD-426: cpu-delta-reread preserves case on POSIX and avoids cross-eviction between App.mjs and app.mjs', () => {
  withIsolatedCacheDir(() => {
    const textUpper = makeLargeContent('upperFile', 70);
    const textLower = makeLargeContent('lowerFile', 70);
    const shaUpper = sha1Of(textUpper);
    const shaLower = sha1Of(textLower);

    withMockedPlatform('linux', () => {
      assert.equal(
        saveReadSnapshot({ sha1: shaUpper, text: textUpper, normPath: '/repo/App.mjs', convoKey: 'c1' }),
        true
      );
      assert.equal(
        saveReadSnapshot({ sha1: shaLower, text: textLower, normPath: '/repo/app.mjs', convoKey: 'c1' }),
        true
      );

      // Lookup must respect exact case on POSIX
      assert.equal(loadReadSnapshot({ sha1: shaUpper, normPath: '/repo/App.mjs', convoKey: 'c1' }), textUpper);
      assert.equal(loadReadSnapshot({ sha1: shaUpper, normPath: '/repo/app.mjs', convoKey: 'c1' }), null);
      assert.equal(loadReadSnapshot({ sha1: shaLower, normPath: '/repo/app.mjs', convoKey: 'c1' }), textLower);

      // Clearing /repo/App.mjs must NOT evict /repo/app.mjs
      clearReadSnapshots({ normPath: '/repo/App.mjs' });
      assert.equal(loadReadSnapshot({ sha1: shaUpper, normPath: '/repo/App.mjs', convoKey: 'c1' }), null);
      assert.equal(loadReadSnapshot({ sha1: shaLower, normPath: '/repo/app.mjs', convoKey: 'c1' }), textLower);
    });

    // On Windows, case-insensitive matching still applies
    withMockedPlatform('win32', () => {
      clearReadSnapshots();
      assert.equal(
        saveReadSnapshot({ sha1: shaUpper, text: textUpper, normPath: 'C:\\Repo\\App.mjs', convoKey: 'c1' }),
        true
      );
      assert.equal(
        loadReadSnapshot({ sha1: shaUpper, normPath: 'c:\\repo\\app.mjs', convoKey: 'c1' }),
        textUpper
      );
    });
  });
});

// ============================================================================
// AUD-427: Immediate .zlib orphan deletion & corrupt .zlib self-healing
// ============================================================================
test('AUD-427: clearReadSnapshots deletes evicted .zlib immediately while keeping fresh .tmp, and corrupt .zlib self-heals', () => {
  withIsolatedCacheDir((cacheDir) => {
    const snapDir = path.join(cacheDir, 'read-snapshots');
    const text = makeLargeContent('healTarget', 70);
    const sha = sha1Of(text);
    const fakeFile = path.join(cacheDir, 'target.mjs');

    assert.equal(saveReadSnapshot({ sha1: sha, text, filePath: fakeFile, convoKey: 'c1' }), true);
    const blobPath = path.join(snapDir, `${sha}.zlib`);
    assert.equal(fs.existsSync(blobPath), true);

    // Plant a fresh .tmp file (<5s old) alongside the snapshot
    const freshTmp = path.join(snapDir, 'in-flight.tmp');
    fs.writeFileSync(freshTmp, 'partial', 'utf8');

    // Immediate clear within <5s must remove evicted .zlib right away, but preserve fresh .tmp
    clearReadSnapshots({ filePath: fakeFile });
    assert.equal(fs.existsSync(blobPath), false, 'Evicted .zlib blob must be deleted immediately without waiting 5s');
    assert.equal(fs.existsSync(freshTmp), true, 'Fresh .tmp file must still be protected by 5s grace window');

    // Corrupt non-empty .zlib blob must be unlinked on loadReadSnapshot so saveReadSnapshot can recreate it
    assert.equal(saveReadSnapshot({ sha1: sha, text, filePath: fakeFile, convoKey: 'c1' }), true);
    fs.writeFileSync(blobPath, Buffer.from('not-valid-zlib-data-payload-123456'));
    assert.equal(loadReadSnapshot({ sha1: sha, filePath: fakeFile, convoKey: 'c1' }), null);
    assert.equal(fs.existsSync(blobPath), false, 'Corrupt .zlib blob must be unlinked on inflateSync failure');

    assert.equal(saveReadSnapshot({ sha1: sha, text, filePath: fakeFile, convoKey: 'c1' }), true);
    assert.equal(loadReadSnapshot({ sha1: sha, filePath: fakeFile, convoKey: 'c1' }), text);
  });
});

// ============================================================================
// AUD-423: Expired sibling does not shadow fresh match or get resurrected
// ============================================================================
test('AUD-423: loadReadSnapshot skips expired leading sibling and never resurrects expired entries on LRU touch', () => {
  withIsolatedCacheDir((cacheDir) => {
    const snapDir = path.join(cacheDir, 'read-snapshots');
    const indexPath = path.join(snapDir, 'index.json');
    const text = makeLargeContent('sharedSnap', 70);
    const sha = sha1Of(text);
    const filePath = path.join(cacheDir, 'shared.mjs');

    assert.equal(saveReadSnapshot({ sha1: sha, text, filePath, convoKey: 'c1' }), true);
    assert.equal(saveReadSnapshot({ sha1: sha, text, filePath, convoKey: 'c2' }), true);

    const expiredTs = Date.now() - 7 * 60 * 60 * 1000; // 7h ago (> 6h TTL)
    const freshTs = Date.now() - 60 * 60 * 1000; // 1h ago (< 6h TTL)

    // Case 1: Expired c1 precedes fresh c2 -> loadReadSnapshot must find c2
    const idx1 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.equal(idx1.entries.length, 2);
    idx1.entries[0].convoKey = 'c1';
    idx1.entries[0].ts = expiredTs;
    idx1.entries[1].convoKey = 'c2';
    idx1.entries[1].ts = freshTs;
    fs.writeFileSync(indexPath, JSON.stringify(idx1, null, 2), 'utf8');

    assert.equal(loadReadSnapshot({ sha1: sha, filePath }), text);

    const after1 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const c1After1 = after1.entries.find((e) => e.convoKey === 'c1');
    const c2After1 = after1.entries.find((e) => e.convoKey === 'c2');
    assert.equal(c1After1.ts, expiredTs, 'Expired sibling c1 must NOT be resurrected by LRU touch');
    assert.ok(c2After1.ts > freshTs, 'Fresh sibling c2 must have its LRU ts refreshed');

    // Case 2: Reverse ordering (fresh c2 precedes expired c1) -> c1 still must NOT be resurrected
    const idx2 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    idx2.entries = [
      { ...c2After1, ts: freshTs },
      { ...c1After1, ts: expiredTs },
    ];
    fs.writeFileSync(indexPath, JSON.stringify(idx2, null, 2), 'utf8');

    assert.equal(loadReadSnapshot({ sha1: sha, filePath }), text);
    const after2 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const c1After2 = after2.entries.find((e) => e.convoKey === 'c1');
    assert.equal(c1After2.ts, expiredTs, 'Trailing expired sibling c1 must NOT be resurrected');
  });
});

// ============================================================================
// AUD-424: clearReadSnapshots uses AND for composite filters & rejects invalid sha1
// ============================================================================
test('AUD-424: clearReadSnapshots applies conjunctive AND filters and rejects invalid sha1 in composite filters', () => {
  withIsolatedCacheDir((cacheDir) => {
    const textA = makeLargeContent('fileA', 70);
    const textB = makeLargeContent('fileB', 70);
    const shaA = sha1Of(textA);
    const shaB = sha1Of(textB);
    const fileA = path.join(cacheDir, 'a.mjs');
    const fileB = path.join(cacheDir, 'b.mjs');

    assert.equal(saveReadSnapshot({ sha1: shaA, text: textA, filePath: fileA, convoKey: 'c1' }), true);
    assert.equal(saveReadSnapshot({ sha1: shaA, text: textA, filePath: fileA, convoKey: 'c2' }), true);
    assert.equal(saveReadSnapshot({ sha1: shaB, text: textB, filePath: fileB, convoKey: 'c1' }), true);

    // Invalid sha1 combined with valid filePath must NOT widen deletion to all fileA snapshots
    clearReadSnapshots({ filePath: fileA, sha1: 'short' });
    assert.equal(loadReadSnapshot({ sha1: shaA, filePath: fileA, convoKey: 'c1' }), textA);
    assert.equal(loadReadSnapshot({ sha1: shaA, filePath: fileA, convoKey: 'c2' }), textA);
    assert.equal(loadReadSnapshot({ sha1: shaB, filePath: fileB, convoKey: 'c1' }), textB);

    // Composite (fileA + c1) must evict ONLY (fileA, c1), leaving (fileA, c2) and (fileB, c1) intact
    clearReadSnapshots({ filePath: fileA, convoKey: 'c1' });
    assert.equal(loadReadSnapshot({ sha1: shaA, filePath: fileA, convoKey: 'c1' }), null);
    assert.equal(loadReadSnapshot({ sha1: shaA, filePath: fileA, convoKey: 'c2' }), textA);
    assert.equal(loadReadSnapshot({ sha1: shaB, filePath: fileB, convoKey: 'c1' }), textB);
  });
});

// ============================================================================
// AUD-425: computeMyersLineDelta deletion attribution & extension gating
// ============================================================================
test('AUD-425: computeMyersLineDelta does not blame following unmodified symbol on deletions and skips AST parse without code ext', () => {
  const mkFn = (name, bodyLines = 18) => [
    `export function ${name}(x) {`,
    ...Array.from({ length: bodyLines }, (_, i) => `  const v${i} = x + ${i};`),
    `  return v0;`,
    '}',
  ].join('\n');

  const prevBlank = [
    mkFn('alpha'),
    '',
    mkFn('beta'),
    '',
    mkFn('gamma'),
    '',
    mkFn('delta'),
  ].join('\n');

  // Delete ONLY the blank line between alpha and beta
  const nextBlank = [
    mkFn('alpha'),
    mkFn('beta'),
    '',
    mkFn('gamma'),
    '',
    mkFn('delta'),
  ].join('\n');

  const blankDelta = computeMyersLineDelta(prevBlank, nextBlank, { filePath: 'mod.mjs', maxChangedRatio: 0.5 });
  assert.equal(blankDelta.canUseDelta, true);
  assert.equal(blankDelta.astSymbolSummary, '', 'Deleting blank line between symbols must not blame beta');

  // Delete entire oldFn right before beta -> must attribute oldFn, NOT beta
  const prevWithOld = [
    mkFn('alpha'),
    '',
    'export function oldFn() {\n  return 42;\n}',
    mkFn('beta'),
    '',
    mkFn('gamma'),
    '',
    mkFn('delta'),
  ].join('\n');

  const nextWithoutOld = [
    mkFn('alpha'),
    '',
    mkFn('beta'),
    '',
    mkFn('gamma'),
    '',
    mkFn('delta'),
  ].join('\n');

  const delFnDelta = computeMyersLineDelta(prevWithOld, nextWithoutOld, { filePath: 'mod.mjs', maxChangedRatio: 0.5 });
  assert.equal(delFnDelta.canUseDelta, true);
  assert.ok(!delFnDelta.astSymbolSummary.includes('beta'), `Must not blame untouched beta, got: ${delFnDelta.astSymbolSummary}`);
  assert.match(delFnDelta.astSymbolSummary, /Modified: oldFn/);

  // Omitted filePath or non-code extension (.md / extensionless) must skip AST parsing
  const nextModifiedBeta = prevBlank.replace('const v5 = x + 5;', 'const v5 = x + 999;');
  const omittedPathDelta = computeMyersLineDelta(prevBlank, nextModifiedBeta, { maxChangedRatio: 0.5 });
  assert.equal(omittedPathDelta.canUseDelta, true);
  assert.equal(omittedPathDelta.astSymbolSummary, '', 'Omitted filePath must not default to .mjs AST parsing');

  const mdDelta = computeMyersLineDelta(prevBlank, nextModifiedBeta, { filePath: 'README.md', maxChangedRatio: 0.5 });
  assert.equal(mdDelta.canUseDelta, true);
  assert.equal(mdDelta.astSymbolSummary, '', 'Non-code .md file must not run JS AST parsing');

  const noExtDelta = computeMyersLineDelta(prevBlank, nextModifiedBeta, { filePath: 'Makefile', maxChangedRatio: 0.5 });
  assert.equal(noExtDelta.canUseDelta, true);
  assert.equal(noExtDelta.astSymbolSummary, '', 'Extensionless file must not default to .mjs AST parsing');
});

// ============================================================================
// AUD-435: Symlinked & Windows 8.3 workspaceRoot accepts canonical absolute filePath/testFilePath
// ============================================================================
test('AUD-435: runSemanticMutationGuard accepts canonical absolute filePath & testFilePath under symlinked and Windows 8.3 workspaceRoot', () => {
  const outer = makeTempDir('amr-w09-435-longname-');
  const realWs = path.join(outer, 'real-repository-dir');
  const linkWs = path.join(outer, 'link-repo');
  const outsideFile = path.join(outer, 'outside.mjs');

  fs.mkdirSync(path.join(realWs, 'src'), { recursive: true });
  fs.mkdirSync(path.join(realWs, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(realWs, 'package.json'), JSON.stringify({ name: 'sym-ws', type: 'module' }), 'utf8');
  const srcFile = path.join(realWs, 'src', 'math.mjs');
  const testFile = path.join(realWs, 'tests', 'math.test.mjs');
  fs.writeFileSync(
    srcFile,
    'export function isAdult(age) {\n  return age >= 18;\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    testFile,
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { isAdult } from '../src/math.mjs';",
      "test('boundary 18', () => {",
      '  assert.equal(isAdult(18), true);',
      '  assert.equal(isAdult(17), false);',
      '});',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(outsideFile, 'export const secret = 1 >= 0;\n', 'utf8');

  fs.symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');

  try {
    const canonicalSrc = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(srcFile) : fs.realpathSync(srcFile);
    const canonicalTest = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(testFile) : fs.realpathSync(testFile);

    // 1. Symlink / junction workspaceRoot with canonical absolute paths
    const res = runSemanticMutationGuard({
      workspaceRoot: linkWs,
      filePath: canonicalSrc,
      testFilePath: canonicalTest,
      maxMutants: 2,
      timeoutMs: 10000,
      lang: 'en',
    });
    assert.equal(res.ok, true, `Expected ok:true under symlinked wsRoot, got: ${JSON.stringify(res)}`);
    assert.equal(res.killed, 1);
    assert.equal(res.survived, 0);

    // 2. Windows 8.3 short workspaceRoot with canonical long absolute paths (requires realpathSync.native)
    if (process.platform === 'win32') {
      const shortWs = execFileSync(
        'cmd.exe',
        ['/d', '/c', `for %I in ("${realWs}") do @echo %~sI`],
        { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }
      ).trim().replace(/^"|"$/g, '');
      const canonicalRealWs = fs.realpathSync.native(realWs);
      assert.ok(shortWs && fs.existsSync(shortWs), `Expected existing short path, got: ${shortWs}`);
      if (shortWs.toLowerCase() !== canonicalRealWs.toLowerCase()) {
        // Confirm JS fs.realpathSync fails to expand the 8.3 path while native expands it
        assert.notEqual(
          fs.realpathSync(shortWs).toLowerCase(),
          fs.realpathSync.native(shortWs).toLowerCase(),
          'Precondition: JS realpathSync does not expand Windows 8.3 short paths'
        );
        const res83 = runSemanticMutationGuard({
          workspaceRoot: shortWs,
          filePath: canonicalSrc,
          testFilePath: canonicalTest,
          maxMutants: 2,
          timeoutMs: 10000,
          lang: 'en',
        });
        assert.equal(res83.ok, true, `Expected ok:true under Windows 8.3 wsRoot (${shortWs}), got: ${JSON.stringify(res83)}`);
        assert.equal(res83.killed, 1);
        assert.equal(res83.survived, 0);
      }
    }

    // 3. Genuine outside-workspace absolute path must still be rejected
    const outsideRes = runSemanticMutationGuard({
      workspaceRoot: linkWs,
      filePath: fs.realpathSync(outsideFile),
      testFilePath: canonicalTest,
      lang: 'en',
    });
    assert.equal(outsideRes.ok, false);
    assert.match(outsideRes.error || '', /Target file not found inside workspace root/);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  }
});

// ============================================================================
// AUD-434: Read-only source files mutate cleanly in temp sandbox without EACCES/EPERM
// ============================================================================
test('AUD-434: runSemanticMutationGuard handles read-only source files cleanly without crashing or leaking sandboxes', () => {
  const ws = makeTempDir('amr-w09-434-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'ro-ws', type: 'module' }), 'utf8');
  const srcFile = path.join(ws, 'src', 'ro.mjs');
  const testFile = path.join(ws, 'tests', 'ro.test.mjs');
  const execHelper = path.join(ws, 'scripts', 'helper.sh');
  const origSource = 'export function atLeastTen(n) {\n  return n >= 10;\n}\n';
  fs.writeFileSync(srcFile, origSource, 'utf8');
  fs.writeFileSync(execHelper, '#!/bin/sh\necho ok\n', 'utf8');
  try { fs.chmodSync(execHelper, 0o755); } catch {}
  fs.writeFileSync(
    testFile,
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { atLeastTen } from '../src/ro.mjs';",
      "test('boundary 10 & helper mode preserved', () => {",
      '  assert.equal(atLeastTen(10), true);',
      '  assert.equal(atLeastTen(9), false);',
      "  if (process.platform !== 'win32') {",
      "    const mode = fs.statSync(path.resolve('scripts/helper.sh')).mode & 0o777;",
      '    assert.ok((mode & 0o111) !== 0, "Execute bit must be preserved in sandbox copy");',
      '  }',
      '});',
    ].join('\n'),
    'utf8'
  );

  // Mark source file read-only (0444 / Windows read-only attribute)
  fs.chmodSync(srcFile, 0o444);

  const tunnelTmp = resolveTunnelTempDir();
  const wsBase = path.basename(ws);
  const countLeaked = () => {
    try {
      return fs.readdirSync(tunnelTmp).filter((name) =>
        name.startsWith('amr-mut-') && fs.existsSync(path.join(tunnelTmp, name, wsBase))
      ).length;
    } catch {
      return 0;
    }
  };

  try {
    const res = runSemanticMutationGuard({
      workspaceRoot: ws,
      filePath: 'src/ro.mjs',
      testFilePath: 'tests/ro.test.mjs',
      maxMutants: 2,
      timeoutMs: 10000,
      lang: 'en',
    });
    assert.equal(res.ok, true, `Expected read-only target to succeed, got: ${JSON.stringify(res)}`);
    assert.equal(res.killed, 1);
    assert.equal(res.survived, 0);
    assert.equal(fs.readFileSync(srcFile, 'utf8'), origSource, 'Original read-only source must remain untouched');
    assert.equal(countLeaked(), 0, 'Temporary mutation sandbox must be cleaned up');
  } finally {
    try { fs.chmodSync(srcFile, 0o644); } catch {}
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  }
});

// ============================================================================
// AUD-440: sanitizeDebugText null opts, home prefix boundary, escaped & case-insensitive paths
// ============================================================================
test('AUD-440: sanitizeDebugText handles null opts, respects home boundaries, and redacts JSON-escaped/case-insensitive paths', () => {
  // Null opts must not throw TypeError
  assert.doesNotThrow(() => sanitizeDebugText('plain message', null));
  assert.doesNotThrow(() => sanitizeDebugPayload({ msg: 'plain message' }, null));
  assert.equal(sanitizeDebugText('plain message', null), 'plain message');

  const opts = { homedir: 'C:\\Users\\Bob', username: 'Bob', hostname: 'devbox-1' };

  // Home prefix boundary: C:\Users\Bobby\repo must NOT become <HOME>by\repo
  const bobby = sanitizeDebugText('path C:\\Users\\Bobby\\repo and C:\\Users\\Bob\\repo', opts);
  assert.equal(bobby.includes('<HOME>by'), false, `Must not partially mangle Bobby: ${bobby}`);
  assert.equal(bobby.includes('Bobby'), false, `Must redact Bobby username: ${bobby}`);
  assert.ok(bobby.includes('C:\\Users\\<USER>\\repo'), `Expected C:\\Users\\<USER>\\repo in: ${bobby}`);
  assert.ok(bobby.includes('<HOME>\\repo'), `Expected <HOME>\\repo in: ${bobby}`);

  // JSON-escaped Windows paths
  const escaped = sanitizeDebugText('{"p1":"C:\\\\Users\\\\OtherUser\\\\repo","p2":"C:\\\\Users\\\\Bob\\\\repo"}', opts);
  assert.equal(escaped.includes('OtherUser'), false, `Must redact JSON-escaped OtherUser: ${escaped}`);
  assert.equal(escaped.includes('Bob'), false, `Must redact JSON-escaped Bob: ${escaped}`);
  assert.ok(escaped.includes('C:\\\\Users\\\\<USER>\\\\repo'), `Expected escaped <USER> path in: ${escaped}`);
  assert.ok(escaped.includes('<HOME>\\\\repo'), `Expected escaped <HOME> path in: ${escaped}`);

  // Uppercase/lowercase forward-slash Windows paths & quoted/parenthesized/markdown-backtick/hash paths
  const mixed = sanitizeDebugText(
    'C:/USERS/Alice/app file:///c:/users/charlie ("/Users/dave") ["/home/eve"] `C:\\Users\\Frank` C:\\Users\\Grace#ref',
    opts
  );
  for (const name of ['Alice', 'charlie', 'dave', 'eve', 'Frank', 'Grace']) {
    assert.equal(mixed.includes(name), false, `Must redact ${name} in: ${mixed}`);
  }
  assert.ok(mixed.includes('C:/USERS/<USER>/app'), `Expected C:/USERS/<USER>/app in: ${mixed}`);
  assert.ok(mixed.includes('file:///c:/users/<USER>'), `Expected file:///c:/users/<USER> in: ${mixed}`);
  assert.ok(mixed.includes('("/Users/<USER>")'), `Closing quotes/parens must be preserved in: ${mixed}`);
  assert.ok(mixed.includes('["/home/<USER>"]'), `Closing brackets/quotes must be preserved in: ${mixed}`);
  assert.ok(mixed.includes('`C:\\Users\\<USER>`'), `Closing backtick must be preserved in: ${mixed}`);
  assert.ok(mixed.includes('C:\\Users\\<USER>#ref'), `Hash fragment must be preserved in: ${mixed}`);
});

// ============================================================================
// AUD-439: sanitizeDebugPayload cycle detection + Date/Map/Set preservation
// ============================================================================
test('AUD-439: sanitizeDebugPayload detects cycles without blowup, preserves DAG sharing, and serializes Date/Map/Set', () => {
  const opts = { homedir: '/Users/alice', username: 'alice', hostname: 'host-9' };

  // Self-referencing & mutual cycles must resolve fast with '[circular]'
  const cycA = { name: 'A' };
  const cycB = { name: 'B', back: cycA };
  cycA.next = cycB;
  cycA.self = cycA;
  const cycArr = [1];
  cycArr.push(cycArr);

  const t0 = performance.now();
  const sanCyc = sanitizeDebugPayload({ cycA, cycArr }, opts);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 500, `Cycle sanitization must be fast, took ${elapsed}ms`);
  assert.equal(sanCyc.cycA.self, '[circular]');
  assert.equal(sanCyc.cycA.next.back, '[circular]');
  assert.equal(sanCyc.cycArr[1], '[circular]');

  // Shared non-cyclic DAG object must render in BOTH branches (not false '[circular]')
  const shared = { path: '/Users/alice/app', count: 3 };
  const sanDag = sanitizeDebugPayload({ first: shared, second: shared }, opts);
  assert.deepEqual(sanDag.first, { path: '<HOME>/app', count: 3 });
  assert.deepEqual(sanDag.second, { path: '<HOME>/app', count: 3 });

  // Date, Set, and Map must preserve their sanitized data instead of collapsing to {}
  const dt = new Date('2026-05-01T12:34:56.000Z');
  const badDt = new Date(NaN);
  const setVal = new Set(['/Users/alice/file.mjs', 42]);
  const mapVal = new Map([
    ['workspace', '/Users/alice/repo'],
    ['apiKey', 'super-secret-value'],
  ]);
  const sanTypes = sanitizeDebugPayload({ dt, badDt, setVal, mapVal }, opts);
  assert.equal(sanTypes.dt, '2026-05-01T12:34:56.000Z');
  assert.equal(sanTypes.badDt, 'Invalid Date');
  assert.deepEqual(sanTypes.setVal, ['<HOME>/file.mjs', 42]);
  assert.deepEqual(sanTypes.mapVal, [
    ['workspace', '<HOME>/repo'],
    ['apiKey', '[REDACTED]'],
  ]);
});

// ============================================================================
// AUD-441: appendDebugLog retries transient Windows EBUSY/EPERM/EACCES on appendFileSync
// ============================================================================
test('AUD-441: appendDebugLog retries transient EBUSY/EPERM/EACCES errors on append and writes entry', () => {
  withIsolatedCacheDir(() => {
    const tmpPlugin = makeTempDir('amr-w09-441-');
    try {
      let calls = 0;
      const flakyAppend = (fp, data, enc) => {
        calls += 1;
        if (calls === 1) {
          const e = new Error('busy');
          e.code = 'EBUSY';
          throw e;
        }
        if (calls === 2) {
          const e = new Error('perm');
          e.code = 'EPERM';
          throw e;
        }
        fs.appendFileSync(fp, data, enc);
      };

      const ok = appendDebugLog(
        { level: 'error', source: 'w09', event: 'retry_ok', message: 'recovered after transient lock' },
        { pluginRoot: tmpPlugin, force: true, appendFileFn: flakyAppend }
      );
      assert.equal(ok, true);
      assert.equal(calls, 3, 'Should retry twice on EBUSY/EPERM and succeed on 3rd attempt');

      const entries = readDebugLogEntries({ pluginRoot: tmpPlugin }).entries;
      assert.equal(entries.length, 1);
      assert.equal(entries[0].event, 'retry_ok');

      // Non-transient error (ENOSPC) must not retry
      let nonTransientCalls = 0;
      const failFast = () => {
        nonTransientCalls += 1;
        const e = new Error('no space');
        e.code = 'ENOSPC';
        throw e;
      };
      const okFail = appendDebugLog(
        { level: 'error', source: 'w09', event: 'enospc', message: 'disk full' },
        { pluginRoot: tmpPlugin, force: true, appendFileFn: failFast }
      );
      assert.equal(okFail, false);
      assert.equal(nonTransientCalls, 1, 'Non-transient error must fail on first attempt');

      // Persistent EACCES exhausts 4 attempts and returns false without throwing
      let exhaustedCalls = 0;
      const alwaysLocked = () => {
        exhaustedCalls += 1;
        const e = new Error('locked');
        e.code = 'EACCES';
        throw e;
      };
      const okExhausted = appendDebugLog(
        { level: 'error', source: 'w09', event: 'locked', message: 'still locked' },
        { pluginRoot: tmpPlugin, force: true, appendFileFn: alwaysLocked }
      );
      assert.equal(okExhausted, false);
      assert.equal(exhaustedCalls, 4, 'Persistent transient error should try exactly 4 times');
    } finally {
      fs.rmSync(tmpPlugin, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
    }
  });
});
