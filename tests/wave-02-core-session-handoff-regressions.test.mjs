import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  formatHandoffForSessionStart,
  formatPostCompactionLedger,
  getOrBuildProjectPassport,
  getPinnedDecisions,
  getSessionHandoff,
  recordAnchoredLedger,
  recordHandoffAction,
  recordHandoffGoal,
  recordHandoffRationale,
  recordUserDecision,
  resolveValidWorkspaceDir,
  updateProjectPassport,
} from '../core/session-handoff.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

registerSuiteLifecycle(test);

function withIsolatedCacheDir(fn) {
  const tmpRoot = makeTempDir('amr-w02-sh-');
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

function normExpectedWs(ws) {
  const slashed = path.resolve(ws.trim()).replace(/\\/g, '/');
  const stripped = /^\/+$/.test(slashed)
    ? '/'
    : /^[a-zA-Z]:\/+$/.test(slashed)
      ? `${slashed.slice(0, 2)}/`
      : slashed.replace(/\/+$/, '');
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

// =============================================================================
// AUD-195: normWsPath trims whitespace and preserves filesystem roots
// =============================================================================
test('AUD-195: normWsPath trims leading/trailing whitespace and preserves filesystem root slashes', () => {
  withIsolatedCacheDir(({ tmpRoot, cacheDir }) => {
    const ws = path.join(tmpRoot, 'ws-trim');
    fs.mkdirSync(ws, { recursive: true });
    const paddedWs = `  ${ws}  `;
    const expectedNorm = normExpectedWs(ws);

    recordHandoffGoal({
      workspaceRoot: paddedWs,
      conversationId: 'convo-trim-1',
      userPrompt: 'Verify trimmed workspace root normalization across primary and mirror',
      domain: 'core',
    });

    const localDoc = JSON.parse(fs.readFileSync(path.join(ws, '.agents', 'session-handoff.json'), 'utf8'));
    assert.equal(localDoc.workspaceRoot, expectedNorm);

    const mirrorDoc = JSON.parse(fs.readFileSync(path.join(cacheDir, 'session-handoff.json'), 'utf8'));
    assert.ok(Object.hasOwn(mirrorDoc.workspaces, expectedNorm), 'Mirror map must key by trimmed workspace path');
    assert.equal(mirrorDoc.workspaces[expectedNorm].workspaceRoot, expectedNorm);

    // Both trimmed and padded callers retrieve the exact same saved state
    const readTrimmed = getSessionHandoff(ws);
    const readPadded = getSessionHandoff(paddedWs);
    assert.equal(readTrimmed.recentGoals.length, 1);
    assert.equal(readPadded.recentGoals.length, 1);
    assert.equal(readTrimmed.recentGoals[0], readPadded.recentGoals[0]);

    // Filesystem root preservation ('c:/' on Win32, '/' on POSIX) without writing to OS root
    const fsRoot = path.parse(ws).root;
    const expectedRootKey = normExpectedWs(fsRoot);
    assert.ok(
      process.platform === 'win32' ? /^[a-z]:\/$/.test(expectedRootKey) : expectedRootKey === '/',
      `Expected preserved root slash, got ${expectedRootKey}`
    );

    const rootMirror = {
      version: 1,
      workspaceRoot: expectedRootKey,
      updatedAt: new Date().toISOString(),
      recentGoals: ['Root filesystem mirror lookup succeeds'],
      touchedFiles: [],
      rationales: [],
      pinnedDecisions: [],
      workspaces: {
        [expectedRootKey]: {
          version: 1,
          workspaceRoot: expectedRootKey,
          updatedAt: new Date().toISOString(),
          recentGoals: ['Root filesystem mirror lookup succeeds'],
          touchedFiles: [],
          rationales: [],
          pinnedDecisions: [],
        },
      },
    };
    fs.writeFileSync(path.join(cacheDir, 'session-handoff.json'), JSON.stringify(rootMirror), 'utf8');
    const rootState = getSessionHandoff(fsRoot, { createDir: false });
    assert.equal(rootState.recentGoals[0], 'Root filesystem mirror lookup succeeds');
  });
});

// =============================================================================
// AUD-198: resolveValidWorkspaceDir rejects regular file paths
// =============================================================================
test('AUD-198: resolveValidWorkspaceDir rejects regular files and never pollutes mirror or passport', () => {
  withIsolatedCacheDir(({ tmpRoot, cacheDir }) => {
    const filePath = path.join(tmpRoot, 'regular-file.txt');
    fs.writeFileSync(filePath, 'hello', 'utf8');

    assert.equal(resolveValidWorkspaceDir(filePath), '');
    assert.equal(resolveValidWorkspaceDir(tmpRoot), tmpRoot);

    const goalRes = recordHandoffGoal({
      workspaceRoot: filePath,
      conversationId: 'convo-file-1',
      userPrompt: 'Must not persist handoff state when workspaceRoot is a regular file',
    });
    assert.deepEqual(goalRes.recentGoals, []);

    const passportRes = updateProjectPassport({ workspaceRoot: filePath, stack: 'Poison' });
    assert.equal(passportRes.stack, '');
    assert.equal(getOrBuildProjectPassport(filePath).stack, '');

    const mirrorFile = path.join(cacheDir, 'session-handoff.json');
    assert.equal(fs.existsSync(mirrorFile), false, 'Mirror file must not be created for regular file workspaceRoot');
  });
});

// =============================================================================
// AUD-196: normalizeDisplayPath, BOM package.json, non-string bin & corrupt entries
// =============================================================================
test('AUD-196: handles UTF-8 BOM package.json, non-string bin/entrypoints, and corrupt handoff entries without throwing', () => {
  withIsolatedCacheDir(({ tmpRoot }) => {
    const ws = path.join(tmpRoot, 'ws-malformed');
    fs.mkdirSync(path.join(ws, '.agents'), { recursive: true });

    // BOM-prefixed package.json with malformed non-string main and bin values
    const pkgPayload = '\uFEFF' + JSON.stringify({
      name: 'bom-app',
      type: 'module',
      main: 12345,
      bin: {
        badNum: 42,
        badNull: null,
        badObj: { nested: true },
        goodCli: 'bin/cli.mjs',
      },
    });
    fs.writeFileSync(path.join(ws, 'package.json'), pkgPayload, 'utf8');

    const detected = getOrBuildProjectPassport(ws);
    assert.equal(detected.name, 'bom-app');
    assert.equal(detected.stack, 'Node.js ESM');
    assert.deepEqual(detected.entrypoints, ['bin/cli.mjs']);

    // updateProjectPassport filters non-string entrypoints and invariants
    const updated = updateProjectPassport({
      workspaceRoot: ws,
      entrypoints: ['src/index.mjs', 999, null, { bad: 1 }],
      invariants: ['Keep strict types', false, 123, null],
    });
    assert.deepEqual(updated.entrypoints, ['bin/cli.mjs', 'src/index.mjs']);
    assert.deepEqual(updated.invariants, ['Keep strict types']);

    // Corrupt on-disk session-handoff.json and project-passport.json with non-string/null items
    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(ws, '.agents', 'session-handoff.json'),
      JSON.stringify({
        version: 1,
        workspaceRoot: normExpectedWs(ws),
        lastConvoId: 'convo-corrupt',
        lastDomain: 'core',
        updatedAt: now,
        recentGoals: [null, 123, 'Valid goal survives corrupt list'],
        touchedFiles: [null, 42, { file: 12345, ok: true }, { file: 'src/ok.mjs', ok: true }],
        rationales: [null, { file: 99, rationale: 'Numeric file ignored safely' }, { file: 'src/ok.mjs', rationale: 'Keep Map', rejected: 'Array scan' }],
        pinnedDecisions: [null, 77, { question: null, answer: 'bad' }, { question: 'Use ESM?', answer: 'Yes' }],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(ws, '.agents', 'project-passport.json'),
      JSON.stringify({
        version: 1,
        workspaceRoot: normExpectedWs(ws),
        name: 'bom-app',
        stack: 'Node.js ESM',
        entrypoints: [null, 42, 'bin/cli.mjs'],
        invariants: [null, 99, 'No throws'],
        decisions: [null, { question: 123, answer: 456 }, { question: 'Use ESM?', answer: 'Yes' }],
        updatedAt: now,
      }),
      'utf8'
    );

    const startText = formatHandoffForSessionStart(ws);
    assert.ok(startText.includes('bin/cli.mjs'));
    assert.ok(startText.includes('src/ok.mjs'));
    assert.ok(startText.includes('Use ESM?'));
    assert.ok(startText.includes('Valid goal survives corrupt list'));

    const compactText = formatPostCompactionLedger(ws, {
      digestFiles: [null, 123, { bad: true }, 'src/extra.mjs'],
    });
    assert.ok(compactText.includes('src/ok.mjs'));
    assert.ok(compactText.includes('src/extra.mjs'));
    assert.ok(compactText.includes('Use ESM?'));
  });
});

// =============================================================================
// AUD-199: same-millisecond concurrent writes do not clobber newer mirror state
// =============================================================================
test('AUD-199: same-millisecond writes with monotonic rev and primary re-read do not clobber newer mirror state', () => {
  withIsolatedCacheDir(({ tmpRoot, cacheDir }) => {
    const ws = path.join(tmpRoot, 'ws-race');
    fs.mkdirSync(ws, { recursive: true });
    const normWs = normExpectedWs(ws);
    const fixedIso = new Date().toISOString();

    const origToIso = Date.prototype.toISOString;
    Date.prototype.toISOString = function () {
      return fixedIso;
    };
    try {
      const s1 = recordHandoffGoal({
        workspaceRoot: ws,
        conversationId: 'c-race',
        userPrompt: 'First same-millisecond writer records the goal',
        domain: 'core',
      });
      const s2 = recordHandoffAction({
        workspaceRoot: ws,
        conversationId: 'c-race',
        filePath: 'core/app.mjs',
        toolName: 'edit_file',
        verifyOk: true,
      });
      assert.equal(s1.updatedAt, fixedIso);
      assert.equal(s2.updatedAt, fixedIso);
      assert.ok(s2.rev > s1.rev, `Expected monotonic rev to increment (${s1.rev} -> ${s2.rev})`);

      const mirrorFile = path.join(cacheDir, 'session-handoff.json');
      const mirrorAfterS2 = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
      assert.equal(mirrorAfterS2.workspaces[normWs].touchedFiles.length, 1);
      assert.equal(mirrorAfterS2.workspaces[normWs].touchedFiles[0].file, 'core/app.mjs');

      // Simulate stale Writer A (lower rev at identical millisecond) trying to sync after Writer B
      // Seed mirror with rev=5 containing core/newer.mjs, while primary was reset to empty (rev=0 -> writes rev=1)
      const newerMirrorEntry = {
        version: 1,
        rev: 5,
        workspaceRoot: normWs,
        lastConvoId: 'c-race',
        lastDomain: 'core',
        updatedAt: fixedIso,
        recentGoals: ['First same-millisecond writer records the goal'],
        touchedFiles: [{ file: 'core/newer.mjs', tool: 'edit_file', ok: true, ts: fixedIso }],
        rationales: [],
        pinnedDecisions: [],
      };
      fs.writeFileSync(
        mirrorFile,
        JSON.stringify({ ...newerMirrorEntry, workspaces: { [normWs]: newerMirrorEntry } }),
        'utf8'
      );
      // Primary has a lower rev (rev=1) at the same millisecond with an existing goal so it skips mirror hydration
      const stalePrimary = {
        version: 1,
        rev: 1,
        workspaceRoot: normWs,
        lastConvoId: 'c-race',
        lastDomain: 'core',
        updatedAt: fixedIso,
        recentGoals: ['Existing primary goal'],
        touchedFiles: [],
        rationales: [],
        pinnedDecisions: [],
      };
      fs.writeFileSync(path.join(ws, '.agents', 'session-handoff.json'), JSON.stringify(stalePrimary), 'utf8');

      // Writing another goal produces rev=2 at the exact same millisecond (still < mirror's rev=5)
      recordHandoffGoal({
        workspaceRoot: ws,
        conversationId: 'c-race',
        userPrompt: 'Older revision same-millisecond write must not wipe rev 5 mirror',
      });

      const mirrorAfterStale = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
      assert.equal(mirrorAfterStale.workspaces[normWs].rev, 5);
      assert.equal(
        mirrorAfterStale.workspaces[normWs].touchedFiles.some((f) => f.file === 'core/newer.mjs'),
        true,
        'Newer same-ms revision in mirror must not be clobbered by lower rev snapshot'
      );
    } finally {
      Date.prototype.toISOString = origToIso;
    }
  });
});

// =============================================================================
// AUD-194: mergeWorkspaceIntoMirrorDoc uses parseSafeTs instead of raw Date.parse
// =============================================================================
test('AUD-194: bestReal selection prefers valid ISO timestamp over null updatedAt when top-level mirror is dead', () => {
  withIsolatedCacheDir(({ tmpRoot, cacheDir }) => {
    const ephemWs = path.join(tmpRoot, 'ws-ephem-trigger');
    fs.mkdirSync(ephemWs, { recursive: true });

    // Use two real existing non-ephemeral directories from the repo without writing inside them
    const staleRealDir = path.join(ROOT_DIR, 'core');
    const freshRealDir = path.join(ROOT_DIR, 'scripts');
    const staleKey = normExpectedWs(staleRealDir);
    const freshKey = normExpectedWs(freshRealDir);
    const freshIso = new Date().toISOString();

    const mirrorFile = path.join(cacheDir, 'session-handoff.json');
    fs.writeFileSync(
      mirrorFile,
      JSON.stringify({
        version: 1,
        workspaceRoot: path.join(tmpRoot, 'deleted-top-ws'),
        updatedAt: freshIso,
        recentGoals: ['Deleted workspace top entry'],
        touchedFiles: [],
        rationales: [],
        pinnedDecisions: [],
        workspaces: {
          // Null-timestamp entry placed FIRST so broken NaN comparator would leave it at index 0
          [staleKey]: {
            version: 1,
            workspaceRoot: staleRealDir,
            lastConvoId: 'real-stale',
            updatedAt: null,
            recentGoals: ['Stale null timestamp goal'],
            touchedFiles: [],
            rationales: [],
            pinnedDecisions: [],
          },
          [freshKey]: {
            version: 1,
            workspaceRoot: freshRealDir,
            lastConvoId: 'real-fresh',
            updatedAt: freshIso,
            recentGoals: ['Fresh valid timestamp goal'],
            touchedFiles: [],
            rationales: [],
            pinnedDecisions: [],
          },
        },
      }),
      'utf8'
    );

    // Ephemeral update forces mergeWorkspaceIntoMirrorDoc to pick bestReal for top-level
    recordHandoffGoal({
      workspaceRoot: ephemWs,
      conversationId: 'ephem-convo-1',
      userPrompt: 'Ephemeral test run triggers bestReal mirror promotion',
    });

    const updatedMirror = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
    assert.equal(normExpectedWs(updatedMirror.workspaceRoot), freshKey);
    assert.equal(updatedMirror.recentGoals[0], 'Fresh valid timestamp goal');
  });
});

// =============================================================================
// AUD-190: write paths do not resurrect expired (>7d TTL_MS) handoff state
// =============================================================================
test('AUD-190: all write paths and mirror fallback reset expired (>7d) state instead of resurrecting it', () => {
  withIsolatedCacheDir(({ tmpRoot, cacheDir }) => {
    const expiredIso = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const mirrorFile = path.join(cacheDir, 'session-handoff.json');

    const seedExpiredWorkspace = (name) => {
      const ws = path.join(tmpRoot, name);
      fs.mkdirSync(path.join(ws, '.agents'), { recursive: true });
      const normWs = normExpectedWs(ws);
      const expiredDoc = {
        version: 1,
        workspaceRoot: normWs,
        lastConvoId: 'expired-convo',
        lastDomain: 'security',
        updatedAt: expiredIso,
        recentGoals: ['Expired goal from 8 days ago'],
        touchedFiles: [{ file: 'core/expired.mjs', tool: 'edit_file', ok: true, ts: expiredIso }],
        rationales: [{ file: 'core/expired.mjs', rationale: 'Old rationale', rejected: 'Old dead-end', ts: expiredIso }],
        pinnedDecisions: [{ category: 'arch', question: 'Old expired Q?', answer: 'Old A', ts: expiredIso }],
        anchoredLedger: {
          constraints: ['Old expired constraint'],
          rejected: ['Old expired rejected'],
          openItems: ['Old expired open item'],
        },
      };
      fs.writeFileSync(path.join(ws, '.agents', 'session-handoff.json'), JSON.stringify(expiredDoc), 'utf8');
      const existingMirror = fs.existsSync(mirrorFile)
        ? JSON.parse(fs.readFileSync(mirrorFile, 'utf8'))
        : { version: 1, workspaces: {} };
      existingMirror.workspaces = existingMirror.workspaces || {};
      existingMirror.workspaces[normWs] = expiredDoc;
      fs.writeFileSync(mirrorFile, JSON.stringify(existingMirror), 'utf8');
      return ws;
    };

    // 1. recordHandoffGoal resets expired state
    const wsGoal = seedExpiredWorkspace('ws-exp-goal');
    assert.deepEqual(getSessionHandoff(wsGoal).recentGoals, []);
    const afterGoal = recordHandoffGoal({
      workspaceRoot: wsGoal,
      conversationId: 'fresh-1',
      userPrompt: 'Brand new task after 8 days idle',
      domain: 'tests',
    });
    assert.deepEqual(afterGoal.recentGoals, ['Brand new task after 8 days idle']);
    assert.deepEqual(afterGoal.touchedFiles, []);
    assert.deepEqual(afterGoal.rationales, []);
    assert.deepEqual(afterGoal.pinnedDecisions, []);
    assert.deepEqual(afterGoal.anchoredLedger.constraints, []);

    // 2. recordHandoffAction resets expired state
    const wsAction = seedExpiredWorkspace('ws-exp-action');
    const afterAction = recordHandoffAction({
      workspaceRoot: wsAction,
      conversationId: 'fresh-2',
      filePath: 'core/new-file.mjs',
      toolName: 'edit_file',
      verifyOk: true,
    });
    assert.deepEqual(afterAction.recentGoals, []);
    assert.equal(afterAction.touchedFiles.length, 1);
    assert.equal(afterAction.touchedFiles[0].file, 'core/new-file.mjs');
    assert.deepEqual(afterAction.pinnedDecisions, []);
    assert.deepEqual(afterAction.anchoredLedger.constraints, []);

    // 3. recordUserDecision resets expired state
    const wsDecision = seedExpiredWorkspace('ws-exp-decision');
    const afterDecision = recordUserDecision({
      workspaceRoot: wsDecision,
      conversationId: 'fresh-3',
      question: 'Fresh question?',
      answer: 'Fresh answer',
    });
    assert.deepEqual(afterDecision.recentGoals, []);
    assert.deepEqual(afterDecision.touchedFiles, []);
    assert.equal(afterDecision.pinnedDecisions.length, 1);
    assert.equal(afterDecision.pinnedDecisions[0].question, 'Fresh question?');

    // 4. recordAnchoredLedger resets expired state
    const wsLedger = seedExpiredWorkspace('ws-exp-ledger');
    const afterLedger = recordAnchoredLedger({
      workspaceRoot: wsLedger,
      conversationId: 'fresh-4',
      constraints: ['Fresh active constraint'],
    });
    assert.deepEqual(afterLedger.recentGoals, []);
    assert.deepEqual(afterLedger.touchedFiles, []);
    assert.deepEqual(afterLedger.anchoredLedger.constraints, ['Fresh active constraint']);

    // 5. Expired mirror entry is skipped when local handoff file is missing
    const wsMirrorOnly = seedExpiredWorkspace('ws-exp-mirror-only');
    fs.unlinkSync(path.join(wsMirrorOnly, '.agents', 'session-handoff.json'));
    const afterMirrorGoal = recordHandoffGoal({
      workspaceRoot: wsMirrorOnly,
      conversationId: 'fresh-5',
      userPrompt: 'Fresh goal without resurrecting expired mirror entry',
    });
    assert.deepEqual(afterMirrorGoal.recentGoals, ['Fresh goal without resurrecting expired mirror entry']);
    assert.deepEqual(afterMirrorGoal.touchedFiles, []);
  });
});

// =============================================================================
// AUD-200: recordHandoffRationale forwards conversationId & avoids fabricating edit_file
// =============================================================================
test('AUD-200: recordHandoffRationale preserves conversationId and does not fabricate touchedFiles edit_file entries', () => {
  withIsolatedCacheDir(({ tmpRoot }) => {
    const ws = path.join(tmpRoot, 'ws-rationale');
    fs.mkdirSync(ws, { recursive: true });

    const updated = recordHandoffRationale({
      workspaceRoot: ws,
      conversationId: 'convo-arch-77',
      filePath: 'core/app.mjs',
      rationale: 'Prefer Map over plain object for deterministic key lookup',
      rejectedApproach: 'Mutating prototype-bearing objects',
    });

    assert.equal(updated.lastConvoId, 'convo-arch-77');
    assert.equal(updated.touchedFiles.length, 0, 'Recording rationale must not fabricate a touchedFiles edit_file entry');
    assert.equal(updated.rationales.length, 1);
    assert.equal(updated.rationales[0].file, 'core/app.mjs');
    assert.match(updated.rationales[0].rationale, /Prefer Map/);

    // Explicit opt-in rationaleOnly: false still works if caller intentionally requests it
    const withTouch = recordHandoffRationale({
      workspaceRoot: ws,
      conversationId: 'convo-arch-78',
      filePath: 'core/edited.mjs',
      rationale: 'Edited directly',
      rationaleOnly: false,
    });
    assert.equal(withTouch.lastConvoId, 'convo-arch-78');
    assert.equal(withTouch.touchedFiles.length, 1);
    assert.equal(withTouch.touchedFiles[0].file, 'core/edited.mjs');

    // Synthetic test conversationId forwarded cleanly to guard on real workspace
    const realBefore = getSessionHandoff(ROOT_DIR, { createDir: false });
    const guarded = recordHandoffRationale({
      workspaceRoot: ROOT_DIR,
      conversationId: 'test-123',
      filePath: 'core/app.mjs',
      rationale: 'Must be blocked on real workspace',
    });
    assert.deepEqual(guarded.rationales, realBefore.rationales);
  });
});

// =============================================================================
// AUD-192: recordUserDecision deduplicates >140-char questions in handoff & passport
// =============================================================================
test('AUD-192: recordUserDecision deduplicates >140-char questions with whitespace normalization in handoff and passport', () => {
  withIsolatedCacheDir(({ tmpRoot }) => {
    const ws = path.join(tmpRoot, 'ws-long-decision');
    fs.mkdirSync(ws, { recursive: true });

    // Seed 5 distinct decisions first so any duplicate bug would evict older decisions past the 6-item cap
    for (let i = 1; i <= 5; i++) {
      recordUserDecision({
        workspaceRoot: ws,
        conversationId: 'c-dec',
        question: `Distinct architecture question #${i}?`,
        answer: `Answer ${i}`,
      });
    }

    const longQuestion =
      'Should we standardize cross-workspace project passport fallback storage under hashed cache files while preserving strict workspace identity verification on every read and write?';
    assert.ok(longQuestion.length > 140);
    const longQuestionWithNewlines = longQuestion.replace('project passport', 'project\n  passport');

    recordUserDecision({
      workspaceRoot: ws,
      conversationId: 'c-dec',
      question: longQuestion,
      answer: 'Initial Answer A',
    });
    recordUserDecision({
      workspaceRoot: ws,
      conversationId: 'c-dec',
      question: longQuestionWithNewlines,
      answer: 'Updated Answer B',
    });

    const handoff = getSessionHandoff(ws);
    const passport = getOrBuildProjectPassport(ws, { createDir: false });

    assert.equal(handoff.pinnedDecisions.length, 6, 'Handoff must deduplicate >140-char question without evicting distinct decisions');
    assert.equal(handoff.pinnedDecisions[0].answer, 'Updated Answer B');
    assert.equal(
      handoff.pinnedDecisions.filter((d) => d.question.startsWith('Should we standardize')).length,
      1
    );
    assert.equal(
      handoff.pinnedDecisions.some((d) => d.question === 'Distinct architecture question #1?'),
      true,
      'Oldest distinct decision must not be evicted by duplicate long question'
    );

    assert.equal(passport.decisions.length, 6, 'Passport must also deduplicate >140-char question');
    assert.equal(passport.decisions[0].answer, 'Updated Answer B');
    assert.equal(
      passport.decisions.filter((d) => d.question.startsWith('Should we standardize')).length,
      1
    );
  });
});

// =============================================================================
// AUD-197: getPassportPath keys fallback passports per workspace & verifies workspaceRoot
// =============================================================================
test('AUD-197: fallback passports are keyed per workspace hash and never leak stack or decisions across workspaces', () => {
  withIsolatedCacheDir(({ tmpRoot, cacheDir }) => {
    const wsA = path.join(tmpRoot, 'ws-fallback-a');
    const wsB = path.join(tmpRoot, 'ws-fallback-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    // Create a regular file named '.agents' in both workspaces to force fallback passport paths
    fs.writeFileSync(path.join(wsA, '.agents'), 'file-not-dir', 'utf8');
    fs.writeFileSync(path.join(wsB, '.agents'), 'file-not-dir', 'utf8');

    fs.writeFileSync(path.join(wsA, 'package.json'), JSON.stringify({ name: 'app-a', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(wsB, 'Cargo.toml'), '[package]\nname = "app-b"\n', 'utf8');

    updateProjectPassport({
      workspaceRoot: wsA,
      stack: 'WorkspaceA Custom Stack',
      entrypoints: ['a/entry.mjs'],
      invariants: ['Only for A'],
    });
    recordUserDecision({
      workspaceRoot: wsA,
      conversationId: 'c-a',
      question: 'Secret Workspace A decision?',
      answer: 'Use Alpha',
    });

    // Global unkeyed project-passport.json must NOT be written
    assert.equal(fs.existsSync(path.join(cacheDir, 'project-passport.json')), false);

    // Workspace B must NOT see Workspace A's stack, entrypoints, invariants, or decisions
    const passportB = getOrBuildProjectPassport(wsB, { createDir: false });
    assert.equal(passportB.stack, 'Rust / Cargo');
    assert.deepEqual(passportB.decisions, []);
    assert.deepEqual(getPinnedDecisions(wsB), []);

    // Persist Workspace B passport & decision, then verify Workspace A remains intact
    updateProjectPassport({
      workspaceRoot: wsB,
      stack: 'WorkspaceB Rust Stack',
      entrypoints: ['src/main.rs'],
      invariants: ['Only for B'],
    });
    recordUserDecision({
      workspaceRoot: wsB,
      conversationId: 'c-b',
      question: 'Workspace B decision?',
      answer: 'Use Beta',
    });

    const passportAAgain = getOrBuildProjectPassport(wsA, { createDir: false });
    assert.equal(passportAAgain.stack, 'WorkspaceA Custom Stack');
    assert.deepEqual(passportAAgain.invariants, ['Only for A']);
    assert.equal(getPinnedDecisions(wsA)[0].question, 'Secret Workspace A decision?');

    const passportBAgain = getOrBuildProjectPassport(wsB, { createDir: false });
    assert.equal(passportBAgain.stack, 'WorkspaceB Rust Stack');
    assert.equal(getPinnedDecisions(wsB)[0].question, 'Workspace B decision?');

    // Tampering workspaceRoot inside fallback file must fail identity verification and rebuild B cleanly
    const passportsDir = path.join(cacheDir, 'passports');
    const files = fs.readdirSync(passportsDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 2, 'Each fallback workspace must have its own hashed passport file');
    for (const f of files) {
      const full = path.join(passportsDir, f);
      const doc = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (doc.stack === 'WorkspaceB Rust Stack') {
        doc.workspaceRoot = normExpectedWs(wsA);
        fs.writeFileSync(full, JSON.stringify(doc), 'utf8');
      }
    }
    const rebuiltB = getOrBuildProjectPassport(wsB, { createDir: false });
    assert.equal(rebuiltB.stack, 'Rust / Cargo', 'Mismatched workspaceRoot in fallback passport must be rejected');
  });
});
