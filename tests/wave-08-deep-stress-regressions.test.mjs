import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getLedgerStatus,
  initLedger,
  listFindings,
  parseCliArgs,
  recordScanResult,
  triageFindings,
  withLedgerLock,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';
import { runDeslopLint } from '../skills/deep-stress-auditor/scripts/lib/deslop-lint.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOGFOOD_CLI = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'run-webapp-dogfood.mjs');
const LEDGER_CLI = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'audit-ledger.mjs');

function makeTmpDir(prefix = 'wave08-dsa-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getGuaranteedDeadPid() {
  const res = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  assert.ok(Number.isInteger(res.pid) && res.pid > 0, 'Expected valid child PID');
  return res.pid;
}

test('AUD-581: run-webapp-dogfood CLI rejects invalid --delta schemas and writes non-stale report.md/summaryMarkdown', () => {
  const dir = makeTmpDir('aud581-');
  try {
    const htmlPath = path.join(dir, 'page.html');
    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><body><button id="save">Save</button><a href="/docs">Docs</a></body></html>\n',
      'utf8'
    );

    // 1. Missing --delta file with --out must fail (exit 1) AND write failure finding into report.md & stdout
    const outMissing = path.join(dir, 'report-missing.md');
    const missingDelta = path.join(dir, 'does-not-exist.json');
    const resMissing = spawnSync(
      process.execPath,
      [DOGFOOD_CLI, htmlPath, '--out', outMissing, '--delta', missingDelta],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(resMissing.status, 1);
    assert.match(resMissing.stdout, /invalid-delta-file/);
    assert.match(resMissing.stdout, /Findings\*\*: 1 \(1 high\/medium\)/);
    assert.equal(fs.existsSync(outMissing), true);
    const missingFileMd = fs.readFileSync(outMissing, 'utf8');
    assert.match(missingFileMd, /invalid-delta-file/);
    assert.match(missingFileMd, /Findings\*\*: 1 \(1 high\/medium\)/);

    // 2. Wrong-schema JSON files ({}, null, {"refs":"bad"}, 42) must fail instead of coercing to []
    const badSchemas = [
      { name: 'empty-obj.json', body: '{}' },
      { name: 'null-val.json', body: 'null' },
      { name: 'bad-refs.json', body: '{"refs":"bad"}' },
      { name: 'number.json', body: '42' },
    ];
    for (const item of badSchemas) {
      const deltaFile = path.join(dir, item.name);
      const outFile = path.join(dir, `out-${item.name}.md`);
      fs.writeFileSync(deltaFile, item.body, 'utf8');
      const res = spawnSync(
        process.execPath,
        [DOGFOOD_CLI, htmlPath, '--out', outFile, '--delta', deltaFile, '--json'],
        { encoding: 'utf8', windowsHide: true }
      );
      assert.equal(res.status, 1, `Expected exit 1 for bad schema ${item.name}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.ok(parsed.issues.some((i) => i.ruleId === 'invalid-delta-file'), `Expected invalid-delta-file for ${item.name}`);
      assert.match(parsed.summaryMarkdown, /invalid-delta-file/);
      assert.equal(fs.existsSync(outFile), true);
      assert.match(fs.readFileSync(outFile, 'utf8'), /invalid-delta-file/);
    }

    // 3. Valid baseline schemas ({ refs: [...] } and [...]) succeed and compute delta cleanly
    const validObjDelta = path.join(dir, 'valid-obj.json');
    const outValid = path.join(dir, 'report-valid.md');
    fs.writeFileSync(validObjDelta, JSON.stringify({ refs: [{ ref: '@e1', role: 'button', label: 'Save' }] }), 'utf8');
    const resValidObj = spawnSync(
      process.execPath,
      [DOGFOOD_CLI, htmlPath, '--out', outValid, '--delta', validObjDelta, '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(resValidObj.status, 0);
    const parsedValidObj = JSON.parse(resValidObj.stdout);
    assert.equal(parsedValidObj.ok, true);
    assert.ok(parsedValidObj.delta && Array.isArray(parsedValidObj.delta.added));
    assert.equal(fs.existsSync(outValid), true);
    assert.match(fs.readFileSync(outValid, 'utf8'), /Findings\*\*: 0/);

    const validArrDelta = path.join(dir, 'valid-arr.json');
    fs.writeFileSync(validArrDelta, JSON.stringify([]), 'utf8');
    const resValidArr = spawnSync(
      process.execPath,
      [DOGFOOD_CLI, htmlPath, '--delta', validArrDelta, '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(resValidArr.status, 0);
    const parsedValidArr = JSON.parse(resValidArr.stdout);
    assert.equal(parsedValidArr.ok, true);
    assert.equal(parsedValidArr.delta.added.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AUD-684: withLedgerLock verifies owner token on release, respects PID liveness, and enforces mutual exclusion', async () => {
  const dir = makeTmpDir('aud684-');
  try {
    const ledgerPath = path.join(dir, 'ledger.json');
    const lockDir = `${ledgerPath}.lock`;
    const ownerFile = path.join(lockDir, 'owner');

    // 1. Acquisition writes unique pid:ts:rand owner token and normal release cleans lockDir
    let observedToken = '';
    withLedgerLock(ledgerPath, () => {
      assert.equal(fs.existsSync(ownerFile), true);
      observedToken = fs.readFileSync(ownerFile, 'utf8').trim();
      const parts = observedToken.split(':');
      assert.equal(parts.length, 3);
      assert.equal(Number(parts[0]), process.pid);
      assert.ok(Number(parts[1]) > 0);
      assert.ok(parts[2].length >= 8);
    });
    assert.equal(fs.existsSync(lockDir), false);

    // 2. Owner verification on release: if lockDir was taken over by another owner, holder A's finally must NOT delete it
    const otherOwnerToken = `${process.pid}:${Date.now()}:otherowner99`;
    withLedgerLock(ledgerPath, () => {
      fs.writeFileSync(ownerFile, otherOwnerToken, 'utf8');
    });
    assert.equal(fs.existsSync(lockDir), true, 'Holder A must not delete lockDir owned by B');
    assert.equal(fs.readFileSync(ownerFile, 'utf8').trim(), otherOwnerToken);

    // 3. Live PID protection: even with old mtime & timestamp > staleMs, a lock owned by a live PID must NOT be evicted
    const oldDate = new Date(Date.now() - 120_000);
    const liveOldToken = `${process.pid}:${Date.now() - 120_000}:liveholder11`;
    fs.writeFileSync(ownerFile, liveOldToken, 'utf8');
    fs.utimesSync(lockDir, oldDate, oldDate);
    assert.throws(
      () => withLedgerLock(ledgerPath, () => 'should-not-run', { staleMs: 50, timeoutMs: 180 }),
      /Timed out waiting for ledger lock/
    );
    assert.equal(fs.existsSync(lockDir), true);
    assert.equal(fs.readFileSync(ownerFile, 'utf8').trim(), liveOldToken);

    // 4. Dead PID eviction: lock owned by an exited PID IS evicted and re-acquired cleanly
    const deadPid = getGuaranteedDeadPid();
    const deadToken = `${deadPid}:${Date.now() - 5000}:deadholder22`;
    fs.writeFileSync(ownerFile, deadToken, 'utf8');
    fs.utimesSync(lockDir, oldDate, oldDate);
    const acquiredAfterDead = withLedgerLock(
      ledgerPath,
      () => {
        const cur = fs.readFileSync(ownerFile, 'utf8').trim();
        assert.notEqual(cur, deadToken);
        return 'evicted-dead';
      },
      { staleMs: 5000, timeoutMs: 2000 }
    );
    assert.equal(acquiredAfterDead, 'evicted-dead');
    assert.equal(fs.existsSync(lockDir), false);

    // 5. Cross-process concurrency: 3 child processes racing on shared counter under withLedgerLock must not clobber updates
    const counterFile = path.join(dir, 'counter.txt');
    fs.writeFileSync(counterFile, '0', 'utf8');
    const workerScript = `
      import fs from 'node:fs';
      import { pathToFileURL } from 'node:url';
      const mod = await import(pathToFileURL(process.env.LEDGER_MOD_PATH).href);
      const ledgerPath = process.env.TEST_LEDGER_PATH;
      const counterPath = process.env.TEST_COUNTER_PATH;
      for (let i = 0; i < 6; i++) {
        mod.withLedgerLock(ledgerPath, () => {
          const v = Number(fs.readFileSync(counterPath, 'utf8'));
          const end = Date.now() + 8;
          while (Date.now() < end) {}
          fs.writeFileSync(counterPath, String(v + 1), 'utf8');
        }, { staleMs: 5, timeoutMs: 6000 });
      }
    `;
    const runWorker = () =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', workerScript],
          {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              LEDGER_MOD_PATH: LEDGER_CLI,
              TEST_LEDGER_PATH: ledgerPath,
              TEST_COUNTER_PATH: counterFile,
            },
          }
        );
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', rejectPromise);
        child.on('close', (code) => {
          if (code === 0) resolvePromise();
          else rejectPromise(new Error(`Worker exited ${code}: ${stderr}`));
        });
      });

    await Promise.all([runWorker(), runWorker(), runWorker()]);
    assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), 18);
    assert.equal(fs.existsSync(lockDir), false);

    // 6. Concurrent stale-eviction TOCTOU race: 4 competing workers race to evict seeded dead-PID locks,
    //    legacy empty locks, and abandoned dead-PID .evict guards with holdTime > staleMs.
    const staleRaceCounter = path.join(dir, 'stale-race-counter.txt');
    fs.writeFileSync(staleRaceCounter, '0', 'utf8');
    const raceWorkerScript = `
      import fs from 'node:fs';
      import { pathToFileURL } from 'node:url';
      const mod = await import(pathToFileURL(process.env.LEDGER_MOD_PATH).href);
      const ledgerPath = process.env.TEST_LEDGER_PATH;
      const counterPath = process.env.TEST_COUNTER_PATH;
      const iters = Number(process.env.TEST_ITERS || 3);
      for (let i = 0; i < iters; i++) {
        mod.withLedgerLock(ledgerPath, () => {
          const v = Number(fs.readFileSync(counterPath, 'utf8'));
          const end = Date.now() + 12;
          while (Date.now() < end) {}
          fs.writeFileSync(counterPath, String(v + 1), 'utf8');
        }, { staleMs: 5, timeoutMs: 8000 });
      }
    `;
    const runRaceWorker = (iters) =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', raceWorkerScript],
          {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              LEDGER_MOD_PATH: LEDGER_CLI,
              TEST_LEDGER_PATH: ledgerPath,
              TEST_COUNTER_PATH: staleRaceCounter,
              TEST_ITERS: String(iters),
            },
          }
        );
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', rejectPromise);
        child.on('close', (code) => {
          if (code === 0) resolvePromise();
          else rejectPromise(new Error(`Stale-race worker exited ${code}: ${stderr}`));
        });
      });

    let expectedRaceTotal = 0;
    const staleDate = new Date(Date.now() - 60_000);
    for (let round = 0; round < 3; round++) {
      const roundDeadPid = getGuaranteedDeadPid();
      fs.mkdirSync(lockDir, { recursive: true });
      if (round < 2) {
        fs.writeFileSync(ownerFile, `${roundDeadPid}:${Date.now() - 10_000}:deadround${round}`, 'utf8');
      }
      fs.utimesSync(lockDir, staleDate, staleDate);

      if (round === 2) {
        // Also seed an abandoned dead-PID eviction guard to verify dead .evict recovery under contention
        const evictDir = `${lockDir}.evict`;
        fs.mkdirSync(evictDir, { recursive: true });
        fs.writeFileSync(path.join(evictDir, 'owner'), `${roundDeadPid}:${Date.now() - 10_000}:deadevict`, 'utf8');
        fs.utimesSync(evictDir, staleDate, staleDate);
      }

      const iters = 3;
      await Promise.all([runRaceWorker(iters), runRaceWorker(iters), runRaceWorker(iters), runRaceWorker(iters)]);
      expectedRaceTotal += 4 * iters;
      assert.equal(
        Number(fs.readFileSync(staleRaceCounter, 'utf8')),
        expectedRaceTotal,
        `Round ${round}: concurrent stale-eviction must preserve strict mutual exclusion`
      );
      const leftoverLocks = fs.readdirSync(dir).filter((name) => name.includes('.lock'));
      assert.deepEqual(leftoverLocks, [], `Round ${round}: no leaked .lock/.stale/.evict/.release directories allowed`);

      // Verify zero resurrected-lock deadlock on immediate subsequent acquisition
      const followUp = withLedgerLock(ledgerPath, () => `post-round-${round}`, { staleMs: 50, timeoutMs: 1000 });
      assert.equal(followUp, `post-round-${round}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AUD-685: initLedger restores scanned/pending state without false staleness when removed files reappear unchanged', () => {
  const dir = makeTmpDir('aud685-');
  try {
    const ledgerPath = path.join(dir, '.ledger.json');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'c.mjs'), 'export const c = 3;\n', 'utf8');

    // Full init -> scan src/a.mjs (with a verified finding), leave src/c.mjs pending
    initLedger(dir, { ledgerPath });
    recordScanResult(dir, {
      ledgerPath,
      files: ['src/a.mjs'],
      findings: [
        {
          file: 'src/a.mjs',
          lineStart: 1,
          lineEnd: 1,
          priority: 'P1',
          category: 'bug',
          title: 'Verified issue in a.mjs',
          scenario: 'Repro',
          fixHint: 'Fix',
        },
      ],
    });
    triageFindings(dir, {
      ledgerPath,
      updates: [{ id: 'AUD-001', status: 'verified', note: 'Confirmed' }],
    });

    // Scoped init excludes src/a.mjs and src/c.mjs -> both marked status='removed'
    const scopedInit = initLedger(dir, { ledgerPath, include: ['src/b.mjs'] });
    assert.equal(scopedInit.removed, 2);

    // Next full init: src/a.mjs & src/c.mjs reappear with identical SHA-256
    const restoredInit = initLedger(dir, { ledgerPath });
    assert.equal(restoredInit.unchangedScanned, 1);
    assert.equal(restoredInit.requeuedChanged, 0);

    const ledgerRaw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledgerRaw.files['src/a.mjs'].status, 'scanned');
    assert.equal(ledgerRaw.files['src/a.mjs'].revision, 1);
    assert.equal(ledgerRaw.files['src/c.mjs'].status, 'pending');
    assert.equal(ledgerRaw.files['src/c.mjs'].revision, 1);

    const aFindings = listFindings(dir, { ledgerPath, file: 'src/a.mjs' });
    assert.equal(aFindings.length, 1);
    assert.equal(aFindings[0].staleFileChanged, false);

    // Now delete src/a.mjs -> mark removed -> recreate with CHANGED content -> MUST requeue & flag stale
    fs.unlinkSync(path.join(dir, 'src', 'a.mjs'));
    initLedger(dir, { ledgerPath });
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 42;\n', 'utf8');
    const changedInit = initLedger(dir, { ledgerPath });
    assert.equal(changedInit.requeuedChanged, 1);

    const ledgerAfterChange = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledgerAfterChange.files['src/a.mjs'].status, 'pending');
    assert.equal(ledgerAfterChange.files['src/a.mjs'].revision, 2);
    const aFindingsAfterChange = listFindings(dir, { ledgerPath, file: 'src/a.mjs' });
    assert.equal(aFindingsAfterChange[0].staleFileChanged, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AUD-686: parseCliArgs rejects missing values on value-taking flags, accepts hyphenated values, and rejects boolean coercions', () => {
  const dir = makeTmpDir('aud686-');
  try {
    // 1. Unit assertions on parseCliArgs
    assert.throws(() => parseCliArgs(['init', '.', '--include', '--json']), /--include requires a value/);
    assert.throws(() => parseCliArgs(['init', '.', '--large-lines', '--json']), /--large-lines requires a value/);
    assert.throws(() => parseCliArgs(['init', '.', '--max-batch-lines', '--json']), /--max-batch-lines requires a value/);
    assert.throws(() => parseCliArgs(['triage', '.', '--id', 'AUD-001', '--priority', '--json']), /--priority requires a value/);
    assert.throws(() => parseCliArgs(['init', '.', '--include']), /--include requires a value/);

    const parsedNote = parseCliArgs(['triage', dir, '--id', 'AUD-001', '--status', 'verified', '--note', '-1 causes OOB']);
    assert.equal(parsedNote.flags.note, '-1 causes OOB');
    assert.equal(parsedNote.flags.id, 'AUD-001');
    assert.equal(parsedNote.flags.status, 'verified');

    // 2. End-to-end CLI guards & programmatic boolean rejection
    const ledgerPath = path.join(dir, '.ledger.json');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');

    // Programmatic booleans and non-positive numbers must NOT corrupt include/thresholds
    const progInit = initLedger(dir, {
      ledgerPath,
      include: true,
      exclude: true,
      largeFileLines: true,
      maxBatchLines: -5,
      batchSize: 0,
    });
    assert.equal(progInit.total, 1, 'Boolean include must not coerce to ["true"] and drop files');
    const savedLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    assert.equal(savedLedger.config.largeFileLines, 400);
    assert.equal(savedLedger.config.maxBatchLines, 700);
    assert.equal(savedLedger.config.batchSize, 1);

    recordScanResult(dir, {
      ledgerPath,
      files: ['src/app.mjs'],
      findings: [
        {
          file: 'src/app.mjs',
          lineStart: 1,
          lineEnd: 1,
          priority: 'P0',
          category: 'security',
          title: 'Critical auth bypass',
          scenario: 'Bypass',
          fixHint: 'Check auth',
        },
      ],
    });

    // CLI `init --include --json` must exit 1 and preserve tracked files
    const badIncludeCli = spawnSync(
      process.execPath,
      [LEDGER_CLI, 'init', dir, '--ledger', ledgerPath, '--include', '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(badIncludeCli.status, 1);
    assert.match(badIncludeCli.stderr, /--include requires a value/);
    assert.equal(getLedgerStatus(dir, { ledgerPath }).files.total, 1);

    // CLI `triage --priority --json` must exit 1 and NOT downgrade P0 to P2
    const badPriorityCli = spawnSync(
      process.execPath,
      [LEDGER_CLI, 'triage', dir, '--ledger', ledgerPath, '--id', 'AUD-001', '--priority', '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(badPriorityCli.status, 1);
    assert.match(badPriorityCli.stderr, /--priority requires a value/);
    assert.equal(listFindings(dir, { ledgerPath })[0].priority, 'P0');

    // Programmatic boolean priority must throw rather than silently downgrading to P2
    assert.throws(
      () => triageFindings(dir, { ledgerPath, updates: [{ id: 'AUD-001', priority: true }] }),
      /Invalid finding priority/
    );
    assert.equal(listFindings(dir, { ledgerPath })[0].priority, 'P0');

    // CLI `triage --note "-1 causes OOB"` must persist the hyphen-prefixed note verbatim
    execFileSync(
      process.execPath,
      [LEDGER_CLI, 'triage', dir, '--ledger', ledgerPath, '--id', 'AUD-001', '--status', 'verified', '--note', '-1 causes OOB', '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    const updated = listFindings(dir, { ledgerPath })[0];
    assert.equal(updated.status, 'verified');
    assert.equal(updated.verifyNote, '-1 causes OOB');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AUD-691: runDeslopLint excludes test-file edges from directory dependency graph to prevent false tangles/cycles', () => {
  const dir = makeTmpDir('aud691-');
  try {
    const fIndex = path.join(dir, 'src', 'index.mjs');
    const fWorker = path.join(dir, 'src', 'sub', 'worker.mjs');
    const fWorkerTest = path.join(dir, 'src', 'sub', 'worker.test.mjs');
    const fCustomTest = path.join(dir, 'src', 'sub', 'custom_verifier.mjs');
    const fSvcA = path.join(dir, 'src', 'a', 'svc.mjs');
    const fUtilB = path.join(dir, 'src', 'b', 'util.mjs');
    const fUtilBTest = path.join(dir, 'src', 'b', 'util.test.mjs');

    for (const p of [fIndex, fWorker, fWorkerTest, fCustomTest, fSvcA, fUtilB, fUtilBTest]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'export const ok = 1;\n', 'utf8');
    }

    // 1. Acyclic production graph + co-located test reverse edges -> MUST emit 0 DESLOP_TANGLE and 0 DESLOP_MODULE_CYCLE
    const adjNoProdCycle = new Map([
      ['src/index.mjs', ['src/sub/worker.mjs']],
      ['src/sub/worker.mjs', []],
      ['src/sub/worker.test.mjs', ['src/index.mjs']],
      ['src/sub/custom_verifier.mjs', ['src/index.mjs']],
      ['src/a/svc.mjs', ['src/b/util.mjs']],
      ['src/b/util.mjs', []],
      ['src/b/util.test.mjs', ['src/a/svc.mjs']],
    ]);
    const resClean = runDeslopLint({
      fileResults: [
        { relPath: 'src/index.mjs', file: fIndex, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['ok'] } },
        { relPath: 'src/sub/worker.mjs', file: fWorker, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['ok'] } },
        { relPath: 'src/sub/worker.test.mjs', file: fWorkerTest, language: 'javascript', linesCount: 5, isTestFile: true, exports: { namedExports: [] } },
        { relPath: 'src/sub/custom_verifier.mjs', file: fCustomTest, language: 'javascript', linesCount: 5, isTestFile: true, exports: { namedExports: [] } },
        { relPath: 'src/a/svc.mjs', file: fSvcA, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['ok'] } },
        { relPath: 'src/b/util.mjs', file: fUtilB, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['ok'] } },
        { relPath: 'src/b/util.test.mjs', file: fUtilBTest, language: 'javascript', linesCount: 5, isTestFile: true, exports: { namedExports: [] } },
      ],
      adjMap: adjNoProdCycle,
    });
    const cleanCycleOrTangle = resClean.findings.filter(
      (f) => f.ruleId === 'DESLOP_TANGLE' || f.ruleId === 'DESLOP_MODULE_CYCLE'
    );
    assert.equal(cleanCycleOrTangle.length, 0, `Unexpected findings: ${JSON.stringify(cleanCycleOrTangle)}`);

    // 2. Real production bidirectional entanglement (src/index.mjs <-> src/sub/worker.mjs) MUST still be detected
    const adjProdTangle = new Map([
      ['src/index.mjs', ['src/sub/worker.mjs']],
      ['src/sub/worker.mjs', ['src/index.mjs']],
    ]);
    const resProd = runDeslopLint({
      fileResults: [
        { relPath: 'src/index.mjs', file: fIndex, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['ok'] } },
        { relPath: 'src/sub/worker.mjs', file: fWorker, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['ok'] } },
      ],
      adjMap: adjProdTangle,
    });
    assert.ok(
      resProd.findings.some((f) => f.ruleId === 'DESLOP_TANGLE'),
      'Real production parent-child tangle must still be reported'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
