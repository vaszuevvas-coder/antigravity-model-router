import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { SqliteKnowledgeHub } from '../core/sqlite-knowledge-hub.mjs';

registerSuiteLifecycle(test);

test('AUD-038: isSafeCcrRegex / retrieveCcrBlob blocks bounded-quantifier, Unicode case-folding, and overlapping ReDoS bypasses while keeping legitimate regexes', () => {
  const tmpDir = makeTempDir('amr-aud038-');
  const wsDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'ccr-redos.sqlite') });

  try {
    const lines = [
      'a'.repeat(1000),
      'a'.repeat(1000),
      'a'.repeat(1000),
      'a'.repeat(1000),
      's'.repeat(1000),
      's'.repeat(1000),
      's'.repeat(1000),
      's'.repeat(1000),
      'σ'.repeat(1000),
      'σ'.repeat(1000),
      'σ'.repeat(1000),
      'σ'.repeat(1000),
      'µ'.repeat(1000),
      'µ'.repeat(1000),
      'µ'.repeat(1000),
      'µ'.repeat(1000),
      'ab'.repeat(500),
      'ab'.repeat(500),
      'foo'.repeat(340),
      'ERROR 504 timeout in gateway',
      'failed   build step 42',
      'status = 502 upstream_reset',
    ];
    const saved = hub.storeCcrBlob({
      workspaceRoot: wsDir,
      source: 'terminal',
      commandHint: 'redos-check',
      text: lines.join('\n'),
    });
    assert.equal(saved.ok, true);

    const redosPayloads = [
      're:a{0,30}a{0,30}a{0,30}a{0,30}a{0,30}b',
      're:a{0,15}a{0,15}a{0,15}a{0,15}b',
      're:σ+ς+σ{0,3}b',
      're:µ+μ+µ{0,3}b',
      '/s+ſ+s{0,3}b/iu',
      '/\\w+ſ\\w+ſ\\w{0,3}b/iu',
      're:\\w+s\\w+s\\w{0,3}b',
      're:a+b?a+b?a{0,3}c',
      're:.+a.+a{0,5}b',
      're:(a+)(a+)b',
      're:(?:a+|x)(?:a+|y)b',
      're:\\u03c3+\\u03c2+\\u03c3{0,3}b',
      're:(ab)+(ab)+c',
      're:(a|a)(a|a)(a|a)(a|a)(a|a)(a|a)b',
      // Critic bypass #1: cumulative / overlapping fixed quantifiers {n}
      're:a+a{32}a{32}a{32}a{32}a{32}a{32}a{32}a{32}a{32}a{32}b',
      're:a+a{32}b',
      're:a+(?:aa){10}b',
      're:a{32}a{32}b',
      // Critic bypass #2: unquantified alternation groups + unbounded/fixed quantifiers
      're:a+(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)a{32}a{32}b',
      're:(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)a+a{32}a{32}a{32}b',
      're:a+(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)a{32}a{32}a{32}a{32}b',
      're:(a|aa)(a|aa)a+b',
      're:(a|b)(c|d)(e|f)x+',
    ];

    for (const evilQuery of redosPayloads) {
      const t0 = performance.now();
      const res = hub.retrieveCcrBlob({ hash: saved.hash, query: evilQuery });
      const elapsedMs = performance.now() - t0;
      assert.equal(res.ok, true, `Query ${evilQuery} should return ok:true via literal fallback`);
      assert.equal(res.matchCount, 0, `ReDoS query ${evilQuery} must not match adversarial lines`);
      assert.ok(elapsedMs < 50, `ReDoS query ${evilQuery} stalled V8 for ${elapsedMs.toFixed(1)}ms`);
    }

    // Legitimate regexes continue to work as regexes (not degraded to literal substring)
    const rx1 = hub.retrieveCcrBlob({ hash: saved.hash, query: 're:failed\\s+build' });
    assert.equal(rx1.ok, true);
    assert.equal(rx1.matchCount, 1);
    assert.match(rx1.text, /failed\s+build step 42/);

    const rx2 = hub.retrieveCcrBlob({ hash: saved.hash, query: 're:error\\s+\\d{1,5}\\s+timeout' });
    assert.equal(rx2.ok, true);
    assert.equal(rx2.matchCount, 1);
    assert.match(rx2.text, /ERROR 504 timeout in gateway/);

    const rx3 = hub.retrieveCcrBlob({ hash: saved.hash, query: 're:status\\s*=\\s*(?:4|5)\\d{2}' });
    assert.equal(rx3.ok, true);
    assert.equal(rx3.matchCount, 1);
    assert.match(rx3.text, /status = 502 upstream_reset/);

    const rx4 = hub.retrieveCcrBlob({ hash: saved.hash, query: '/error|upstream_reset/i' });
    assert.equal(rx4.ok, true);
    assert.equal(rx4.matchCount, 2);

    // Critic defect #3: regexDeadline must be checked on every line for i > 0 (stops at i=1, not i=4)
    const deadlineBlob = hub.storeCcrBlob({
      workspaceRoot: wsDir,
      source: 'terminal',
      commandHint: 'deadline-cadence',
      text: ['L1 ERROR hit0', 'L2 ERROR hit1', 'L3 ERROR hit2', 'L4 ERROR hit3'].join('\n'),
    });
    assert.equal(deadlineBlob.ok, true);
    const origDateNow = Date.now;
    let calls = 0;
    const tBase = origDateNow();
    Date.now = () => {
      calls += 1;
      // Call 1: regexDeadline = tBase + 40; Call 2 (i=1): tBase + 100 (> deadline) -> must stop before line 2
      return calls === 1 ? tBase : tBase + 100;
    };
    let cadenceRes;
    try {
      cadenceRes = hub.retrieveCcrBlob({ hash: deadlineBlob.hash, query: '/error/i', nowMs: tBase });
    } finally {
      Date.now = origDateNow;
    }
    assert.equal(cadenceRes.ok, true);
    assert.equal(cadenceRes.truncated, true);
    assert.equal(cadenceRes.matchCount, 1, 'Deadline expiry after line 0 must stop at i=1 instead of scanning lines 1..3');
  } finally {
    hub.close();
  }
});

test('AUD-042: setFederatedWorkspaces and searchFederatedPeers block Windows UNC and drive-relative paths before fs probes', () => {
  const tmpDir = makeTempDir('amr-aud042-');
  const primaryWs = path.join(tmpDir, 'primary');
  const validPeer = path.join(tmpDir, 'peer-valid');
  fs.mkdirSync(primaryWs, { recursive: true });
  fs.mkdirSync(validPeer, { recursive: true });

  const cwdDrivePrefix = /^[A-Za-z]:/.exec(process.cwd())?.[0] || 'C:';
  const driveRelativeExisting = `${cwdDrivePrefix}.`;
  const unsafePaths = [
    '\\\\192.0.2.1\\share',
    '//192.0.2.1/share',
    '\\/192.0.2.1/share',
    'file://192.0.2.1/share',
    'C:peer',
    driveRelativeExisting,
  ];

  for (const forceFallback of [false, true]) {
    const dbPath = path.join(tmpDir, forceFallback ? 'fed-fb.sqlite' : 'fed-sql.sqlite');
    const hub = new SqliteKnowledgeHub({ dbPath, forceFallback });
    try {
      const t0 = performance.now();
      const setRes = hub.setFederatedWorkspaces(primaryWs, [...unsafePaths, validPeer]);
      const setElapsed = performance.now() - t0;

      assert.equal(setRes.ok, true);
      assert.ok(setElapsed < 200, `setFederatedWorkspaces must reject UNC/drive-relative without SMB stall (${setElapsed.toFixed(1)}ms)`);
      assert.equal(setRes.peers.length, 1, `Expected only validPeer, got ${JSON.stringify(setRes.peers)}`);
      assert.equal(path.resolve(setRes.peers[0].path).toLowerCase(), path.resolve(validPeer).toLowerCase());

      // Unsafe primaryWs must also be rejected cleanly
      assert.equal(hub.setFederatedWorkspaces('\\\\192.0.2.1\\share', [validPeer]).ok, false);
      assert.equal(hub.setFederatedWorkspaces('C:primary', [validPeer]).ok, false);

      // Reset federation to empty so searchFederatedPeers only exercises extraPeers
      assert.equal(hub.setFederatedWorkspaces(primaryWs, []).ok, true);

      const searchedPeers = [];
      const mockRamEngine = {
        hasWarmWorkspace: () => true,
        search: (peerPath) => {
          searchedPeers.push(peerPath);
          return { ok: true, results: [{ file: 'a.mjs', startLine: 1, endLine: 2, score: 5, snippet: 'export const ok = 1;' }] };
        },
      };

      const t1 = performance.now();
      const searchRes = hub.searchFederatedPeers(primaryWs, 'ok', mockRamEngine, {
        extraPeers: [...unsafePaths, validPeer],
      });
      const searchElapsed = performance.now() - t1;

      assert.equal(searchRes.ok, true);
      assert.ok(searchElapsed < 200, `searchFederatedPeers must reject UNC/drive-relative without SMB stall (${searchElapsed.toFixed(1)}ms)`);
      assert.equal(searchRes.peerCount, 1);
      assert.equal(searchedPeers.length, 1);
      assert.equal(path.resolve(searchedPeers[0]).toLowerCase(), path.resolve(validPeer).toLowerCase());
    } finally {
      hub.close();
    }
  }
});

test('AUD-039: equal-millisecond tiebreakers keep newly stored CCR blobs, victory recipes, and session episodes', () => {
  const tmpDir = makeTempDir('amr-aud039-');
  const wsDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const fixedNow = 1791000000000;

  // Craft two 40 KB blobs where hash(blobB) > hash(blobA) lexicographically (worst-case PK tie order in SQLite)
  let blobA = '';
  let blobB = '';
  for (let i = 0; i < 64; i++) {
    const c1 = `A_${i}_` + 'x'.repeat(40 * 1024);
    const c2 = `B_${i}_` + 'y'.repeat(40 * 1024);
    const h1 = createHash('sha256').update(c1).digest('hex').slice(0, 16);
    const h2 = createHash('sha256').update(c2).digest('hex').slice(0, 16);
    if (h1 < h2) {
      blobA = c1;
      blobB = c2;
      break;
    }
  }
  assert.ok(blobA && blobB, 'Expected deterministic pair with hash(A) < hash(B)');

  for (const forceFallback of [false, true]) {
    const dbPath = path.join(tmpDir, forceFallback ? 'tie-fb.sqlite' : 'tie-sql.sqlite');
    const hub = new SqliteKnowledgeHub({ dbPath, forceFallback, maxRecipesPerWs: 3 });
    try {
      // 1. CCR maxTotalBytes equal-ms tie: newly stored blobB must survive and be retrievable
      const sA = hub.storeCcrBlob({ text: blobA, workspaceRoot: wsDir, maxTotalBytes: 65536, nowMs: fixedNow });
      assert.equal(sA.ok, true);
      const sB = hub.storeCcrBlob({ text: blobB, workspaceRoot: wsDir, maxTotalBytes: 65536, nowMs: fixedNow });
      assert.equal(sB.ok, true);
      const rB = hub.retrieveCcrBlob({ hash: sB.hash, nowMs: fixedNow });
      assert.equal(rB.ok, true, `Newly stored CCR blob (${forceFallback ? 'fallback' : 'sqlite'}) must not be evicted on equal-ms maxTotalBytes tie`);

      // 2. CCR maxEntries equal-ms tie: every newly inserted blob must remain retrievable
      for (let i = 0; i < 7; i++) {
        const stored = hub.storeCcrBlob({
          text: `ccr_entry_payload_${i}_${'z'.repeat(200)}`,
          workspaceRoot: wsDir,
          maxEntries: 5,
          nowMs: fixedNow,
        });
        assert.equal(stored.ok, true);
        const got = hub.retrieveCcrBlob({ hash: stored.hash, nowMs: fixedNow });
        assert.equal(got.ok, true, `CCR entry #${i} (${forceFallback ? 'fallback' : 'sqlite'}) must survive equal-ms maxEntries cap`);
      }

      // 3. Victory recipes equal-ms cap (maxRecipesPerWs=3): newly inserted recipe must survive
      const origNow = Date.now;
      Date.now = () => fixedNow;
      try {
        for (let i = 0; i < 6; i++) {
          const rec = hub.recordVictoryRecipe({
            workspaceRoot: wsDir,
            errorExcerpt: `TypeError_${i}: failed invariant ${i}`,
            fixSummary: `Guard invariant ${i} before dereference`,
            touchedFiles: [`core/mod-${i}.mjs`],
          });
          assert.equal(rec.ok, true);
          const listed = hub.listVictoryRecipes(wsDir, 10);
          assert.ok(
            listed.some((r) => r.id === rec.recipe.id),
            `Victory recipe #${i} (${forceFallback ? 'fallback' : 'sqlite'}) must survive equal-ms cap`
          );
        }
      } finally {
        Date.now = origNow;
      }

      // 4. Session episodes equal-ms cap (120): 121st & 122nd episodes must survive
      let lastEpId = '';
      for (let i = 0; i < 122; i++) {
        const ep = hub.recordSessionEpisode({
          workspaceRoot: wsDir,
          kind: 'bugfix',
          title: `Episode ${i}`,
          summary: `Resolved issue ${i}`,
          nowMs: fixedNow,
        });
        assert.equal(ep.ok, true);
        lastEpId = ep.id;
      }
      const details = hub.getSessionEpisodesByIds({ workspaceRoot: wsDir, ids: [lastEpId] });
      assert.equal(details.ok, true);
      assert.equal(details.items.length, 1, `Newest episode (${forceFallback ? 'fallback' : 'sqlite'}) must survive equal-ms 120-entry cap`);
      assert.equal(details.items[0].id, lastEpId);
    } finally {
      hub.close();
    }
  }
});

test('AUD-041: retrieveCcrBlob enforces maxChars on the first line in both line-range and query modes', () => {
  const tmpDir = makeTempDir('amr-aud041-');
  const wsDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });

  const hugeSingleLine = `{"needle":"NEEDLE_HIT","payload":"${'x'.repeat(200_000)}"}`;
  const multiLineHugeSecond = `short header line\n{"second":"${'y'.repeat(180_000)}"}\nshort tail line`;

  for (const forceFallback of [false, true]) {
    const dbPath = path.join(tmpDir, forceFallback ? 'clip-fb.sqlite' : 'clip-sql.sqlite');
    const hub = new SqliteKnowledgeHub({ dbPath, forceFallback });
    try {
      const s1 = hub.storeCcrBlob({ text: hugeSingleLine, workspaceRoot: wsDir });
      assert.equal(s1.ok, true);

      // Line-range mode on huge 1st line
      const byRange = hub.retrieveCcrBlob({ hash: s1.hash, startLine: 1, maxChars: 1000 });
      assert.equal(byRange.ok, true);
      assert.equal(byRange.truncated, true);
      assert.equal(byRange.returnedStartLine, 1);
      assert.equal(byRange.returnedEndLine, 1);
      assert.ok(byRange.text.length <= 1000, `Expected <=1000 chars, got ${byRange.text.length}`);
      assert.ok(byRange.text.startsWith('L1: '));
      assert.ok(byRange.text.endsWith(' ... [line truncated]'));

      // Query mode on huge 1st line
      const byQuery = hub.retrieveCcrBlob({ hash: s1.hash, query: 'NEEDLE_HIT', maxChars: 800 });
      assert.equal(byQuery.ok, true);
      assert.equal(byQuery.truncated, true);
      assert.equal(byQuery.matchCount, 1);
      assert.equal(byQuery.returnedStartLine, 1);
      assert.equal(byQuery.returnedEndLine, 1);
      assert.ok(byQuery.text.length <= 800, `Expected <=800 chars, got ${byQuery.text.length}`);
      assert.ok(byQuery.text.startsWith('L1: '));
      assert.ok(byQuery.text.endsWith(' ... [line truncated]'));

      // Starting directly on a huge 2nd line
      const s2 = hub.storeCcrBlob({ text: multiLineHugeSecond, workspaceRoot: wsDir });
      assert.equal(s2.ok, true);
      const byLine2 = hub.retrieveCcrBlob({ hash: s2.hash, startLine: 2, endLine: 2, maxChars: 500 });
      assert.equal(byLine2.ok, true);
      assert.equal(byLine2.truncated, true);
      assert.equal(byLine2.returnedStartLine, 2);
      assert.equal(byLine2.returnedEndLine, 2);
      assert.ok(byLine2.text.length <= 500, `Expected <=500 chars, got ${byLine2.text.length}`);
      assert.ok(byLine2.text.startsWith('L2: '));
      assert.ok(byLine2.text.endsWith(' ... [line truncated]'));
    } finally {
      hub.close();
    }
  }
});
