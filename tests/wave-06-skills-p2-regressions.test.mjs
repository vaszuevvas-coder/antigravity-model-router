/**
 * @file wave-06-skills-p2-regressions.test.mjs
 * @description Regression tests for wave-06-skills verified P2 findings:
 *   - skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs:
 *       AUD-582, AUD-583, AUD-584, AUD-585, AUD-586, AUD-587, AUD-588
 *   - skills/deep-stress-auditor/scripts/audit-ledger.mjs:
 *       AUD-687, AUD-688, AUD-689, AUD-690
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  detectAgentBrowserCli,
  extractCompactInteractiveRefTree,
  runWebappDogfoodAudit,
} from '../skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs';
import {
  buildPendingBatches,
  initLedger,
  listFindings,
  nextBatches,
  recordScanResult,
  resetLedger,
  triageFindings,
  withLedgerLock,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOGFOOD_CLI = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'run-webapp-dogfood.mjs');
const LEDGER_MODULE = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'audit-ledger.mjs');

registerSuiteLifecycle(test);

// =============================================================================
// AUD-583: Tokenized HTML attribute parsing avoids matching inside quoted values
// =============================================================================
test('AUD-583: readHtmlAttr and empty-data-action ignore attribute-like tokens inside earlier quoted values', () => {
  const html = [
    '<a title="Avoid href=# links" href="/docs">Docs</a>',
    `<button title='avoid data-action=""' id="b4">Save</button>`,
    `<div title='role="button" data-action="fake"'>Not interactive</div>`,
    '<label title=\'for="wrong"\' for="emailField">Work Email</label>',
    '<input id="emailField" type="email" />',
    '<button data-action="" id="realEmpty">Empty Action</button>',
    '<button data-action="   " id="wsEmpty">Whitespace Action</button>',
  ].join('\n');

  const res = extractCompactInteractiveRefTree(html);
  assert.equal(res.interactiveCount, 5);

  const linkRef = res.refs.find((r) => r.tag === 'a');
  assert.equal(linkRef?.href, '/docs');
  assert.equal(
    res.issues.some((i) => i.ruleId === 'dead-anchor-href'),
    false,
    'Quoted title containing href=# must not emit dead-anchor-href'
  );

  const b4Ref = res.refs.find((r) => r.id === 'b4');
  assert.equal(b4Ref?.action, '');
  assert.equal(
    res.issues.some((i) => i.ruleId === 'empty-data-action' && i.detail.includes('b4')),
    false,
    'Quoted title containing data-action="" must not emit empty-data-action'
  );

  assert.equal(
    res.refs.some((r) => r.tag === 'div'),
    false,
    'Quoted title containing role="button" must not classify <div> as interactive'
  );

  const inputRef = res.refs.find((r) => r.id === 'emailField');
  assert.equal(inputRef?.label, 'Work Email');
  assert.equal(inputRef?.missingAccessibleName, false);

  const emptyActionIssues = res.issues.filter((i) => i.ruleId === 'empty-data-action');
  assert.equal(emptyActionIssues.length, 2);
  assert.ok(emptyActionIssues.some((i) => i.detail.includes('realEmpty')));
  assert.ok(emptyActionIssues.some((i) => i.detail.includes('wsEmpty')));
});

// =============================================================================
// AUD-588: resolveWindowsAgentBrowserEntry unquotes Windows PATH entries
// =============================================================================
test('AUD-588: detectAgentBrowserCli resolves agent-browser.cmd inside double-quoted Windows PATH entries', (t) => {
  if (process.platform !== 'win32') {
    t.diagnostic('Windows-specific PATH quote test; skipping platform-only branch');
    return;
  }

  const tmpDir = makeTempDir('wave06-aud588-winpath-');
  const quotedBinDir = path.join(tmpDir, 'Quoted Agent Browser Bin');
  fs.mkdirSync(quotedBinDir, { recursive: true });

  const entryJs = path.join(quotedBinDir, 'agent-browser-entry.js');
  const cmdShim = path.join(quotedBinDir, 'agent-browser.cmd');
  fs.writeFileSync(entryJs, 'console.log("agent-browser 2.4.0");\n', 'utf8');
  fs.writeFileSync(
    cmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\agent-browser-entry.js" %*\r\n',
    'utf8'
  );

  const prevPath = process.env.PATH;
  process.env.PATH = `"${quotedBinDir}"`;
  try {
    const res = detectAgentBrowserCli();
    assert.equal(res.installed, true);
    assert.equal(res.version, 'agent-browser 2.4.0');
  } finally {
    process.env.PATH = prevPath;
  }
});

// =============================================================================
// AUD-584: Single-pass comment/script/style stripping preserves live DOM
// =============================================================================
test('AUD-584: commented-out <script>/<style> tags do not swallow live DOM controls', () => {
  const commentedScript = '<!-- <script> --><button id="realBtn">Real</button><!-- </script> -->';
  const res1 = extractCompactInteractiveRefTree(commentedScript);
  assert.equal(res1.interactiveCount, 1);
  assert.equal(res1.refs[0].id, 'realBtn');
  assert.equal(res1.refs[0].label, 'Real');

  const commentedStyle = '<!-- <style> --><a id="realLink" href="/ok">OK</a><!-- </style> -->';
  const res2 = extractCompactInteractiveRefTree(commentedStyle);
  assert.equal(res2.interactiveCount, 1);
  assert.equal(res2.refs[0].id, 'realLink');

  // Comment delimiter inside a real <script> block stays contained and does not leak fake controls
  const scriptWithComment = '<script>const s = "<!--"; const html = "<button id=fake>Fake</button>";</script ><button id="live">Live</button>';
  const res3 = extractCompactInteractiveRefTree(scriptWithComment);
  assert.equal(res3.interactiveCount, 1);
  assert.equal(res3.refs[0].id, 'live');
});

// =============================================================================
// AUD-585: duplicate-dom-id scans only opening tags with tokenized attributes
// =============================================================================
test('AUD-585: duplicate-dom-id ignores id="..." in body text and quoted attribute values', () => {
  const cleanHtml = [
    '<button id="save">Save</button>',
    '<p>Example snippet: id="save" and id=\'save\'</p>',
    `<div title='id="save"' data-id="save">Tooltip</div>`,
  ].join('\n');

  const resClean = extractCompactInteractiveRefTree(cleanHtml);
  assert.equal(
    resClean.issues.some((i) => i.ruleId === 'duplicate-dom-id'),
    false,
    `Unexpected duplicate-dom-id issues: ${JSON.stringify(resClean.issues)}`
  );

  // Real duplicate IDs across two opening tags are still detected
  const dupHtml = '<button id="dupBtn">One</button><div id="dupBtn">Two</div>';
  const resDup = extractCompactInteractiveRefTree(dupHtml);
  const dupIssues = resDup.issues.filter((i) => i.ruleId === 'duplicate-dom-id');
  assert.equal(dupIssues.length, 1);
  assert.ok(dupIssues[0].detail.includes('dupBtn'));
});

// =============================================================================
// AUD-586: Wrapping label check ignores opening tag length
// =============================================================================
test('AUD-586: wrapping <label> resolves accessible name for controls with >= 600-char opening tags', () => {
  const longClasses = 'cls-'.repeat(160); // 640 chars
  const html = [
    `<label>Email <input type="email" class="${longClasses}" /></label>`,
    `<label>Bio <textarea class="${longClasses}"></textarea></label>`,
  ].join('\n');

  const res = extractCompactInteractiveRefTree(html);
  assert.equal(res.interactiveCount, 2);
  assert.equal(res.refs[0].label, 'Email');
  assert.equal(res.refs[0].missingAccessibleName, false);
  assert.equal(res.refs[1].label, 'Bio');
  assert.equal(res.refs[1].missingAccessibleName, false);
  assert.equal(
    res.issues.some((i) => i.ruleId === 'unlabeled-interactive-control'),
    false
  );
});

// =============================================================================
// AUD-587: Unique default session IDs & leading-hyphen sanitization
// =============================================================================
test('AUD-587: default agent-browser session IDs never collide in same ms and strip leading hyphens', async () => {
  const okFetch = async () => ({
    ok: true,
    status: 200,
    url: 'http://127.0.0.1:4321/app',
    body: { cancel: async () => {} },
  });

  const capturedSessions = [];
  const makeSpawn = () => (_bin, args) => {
    if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
    const sessIdx = args.indexOf('--session');
    if (sessIdx >= 0 && args.includes('open')) {
      capturedSessions.push(args[sessIdx + 1]);
    }
    if (args.includes('snapshot')) return { status: 0, stdout: JSON.stringify({ refs: [] }) };
    return { status: 0, stdout: '' };
  };

  // Pin Date.now to simulate two concurrent calls within the exact same millisecond
  const origDateNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    await Promise.all([
      runWebappDogfoodAudit({
        target: 'http://127.0.0.1:4321/app',
        useAgentBrowser: true,
        fetchImpl: okFetch,
        spawnSyncImpl: makeSpawn(),
      }),
      runWebappDogfoodAudit({
        target: 'http://127.0.0.1:4321/app',
        useAgentBrowser: true,
        fetchImpl: okFetch,
        spawnSyncImpl: makeSpawn(),
      }),
    ]);
  } finally {
    Date.now = origDateNow;
  }

  assert.equal(capturedSessions.length, 2);
  assert.notEqual(capturedSessions[0], capturedSessions[1], 'Concurrent default sessions must not collide');
  assert.equal(capturedSessions[0].startsWith('-'), false);
  assert.equal(capturedSessions[1].startsWith('-'), false);

  // Explicit leading-hyphen / whitespace-only session names must never start with '-'
  const edgeNames = ['--evil', '-x', '   ', '---'];
  for (const rawName of edgeNames) {
    const seen = [];
    await runWebappDogfoodAudit({
      target: 'http://127.0.0.1:4321/app',
      useAgentBrowser: true,
      sessionName: rawName,
      fetchImpl: okFetch,
      spawnSyncImpl: (_bin, args) => {
        if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
        const idx = args.indexOf('--session');
        if (idx >= 0) seen.push(args[idx + 1]);
        if (args.includes('snapshot')) return { status: 0, stdout: JSON.stringify({ refs: [] }) };
        return { status: 0, stdout: '' };
      },
    });
    assert.ok(seen.length >= 1);
    for (const s of seen) {
      assert.ok(s.length > 0, `Sanitized session for ${JSON.stringify(rawName)} must be non-empty`);
      assert.equal(s.startsWith('-'), false, `Sanitized session "${s}" must not start with '-'`);
    }
    if (rawName === '--evil') {
      assert.equal(seen[0], 'evil');
    }
  }
});

// =============================================================================
// AUD-582: CLI parser rejects valueless --out/--delta & resolves target by index
// =============================================================================
test('AUD-582: CLI parser rejects valueless --out/--delta and parses positional target by index', () => {
  const tmpDir = makeTempDir('wave06-aud582-cli-');
  const htmlFile = path.join(tmpDir, 'page.html');
  fs.writeFileSync(htmlFile, '<button id="go">Go</button>', 'utf8');

  const runCliExpectFail = (cliArgs) => {
    try {
      execFileSync(process.execPath, [DOGFOOD_CLI, ...cliArgs], { encoding: 'utf8', stdio: 'pipe' });
      assert.fail(`Expected non-zero exit for args: ${JSON.stringify(cliArgs)}`);
    } catch (err) {
      assert.equal(err.status, 1, `Expected exit code 1 for args: ${JSON.stringify(cliArgs)}`);
      return { stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
    }
  };

  // Valueless --delta and --out must fail non-zero instead of silently succeeding
  runCliExpectFail([htmlFile, '--delta']);
  const deltaJsonFail = runCliExpectFail([htmlFile, '--delta', '--json']);
  const deltaJsonParsed = JSON.parse(deltaJsonFail.stdout);
  assert.equal(deltaJsonParsed.ok, false);
  assert.equal(deltaJsonParsed.error, 'invalid_cli_args');

  runCliExpectFail([htmlFile, '--delta=']);
  runCliExpectFail([htmlFile, '--out']);
  const outJsonFail = runCliExpectFail([htmlFile, '--out=', '--json']);
  assert.equal(JSON.parse(outJsonFail.stdout).error, 'invalid_cli_args');

  // Repeated --out flags must not leak earlier/later --out values as positional target
  const outA = path.join(tmpDir, 'a.md');
  const outB = path.join(tmpDir, 'b.md');
  const repeatedOut = JSON.parse(
    execFileSync(process.execPath, [DOGFOOD_CLI, '--out', outA, '--out', outB, htmlFile, '--json'], {
      encoding: 'utf8',
    })
  );
  assert.equal(repeatedOut.ok, true);
  assert.equal(repeatedOut.target, htmlFile);
  assert.equal(repeatedOut.interactiveCount, 1);
  assert.equal(fs.existsSync(outB), true);
  assert.equal(fs.existsSync(outA), false);

  // Target equal to --out value must not be filtered out as missing_target
  const samePathFile = path.join(tmpDir, 'same.html');
  fs.writeFileSync(samePathFile, '<button id="sameBtn">Same</button>', 'utf8');
  const sameOut = JSON.parse(
    execFileSync(process.execPath, [DOGFOOD_CLI, samePathFile, '--out', samePathFile, '--json'], {
      encoding: 'utf8',
    })
  );
  assert.equal(sameOut.ok, true);
  assert.equal(sameOut.target, samePathFile);
  assert.equal(sameOut.interactiveCount, 1);
});

// =============================================================================
// AUD-688: positiveInt rejects fractional values in (0, 1) and booleans
// =============================================================================
test('AUD-688: audit-ledger positiveInt rejects fractional (0, 1) inputs and booleans', () => {
  const dir = makeTempDir('wave06-aud688-posint-');
  const ledgerPath = path.join(dir, 'ledger.json');
  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n', 'utf8');

  // Fractional & boolean config values must fall back to safe positive defaults (not 0 or 1)
  initLedger(dir, {
    ledgerPath,
    batchSize: 0.5,
    maxBatchLines: 0.5,
    largeFileLines: true,
    claimTtlMs: 0.5,
  });
  const stored = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.equal(stored.config.batchSize, 1);
  assert.equal(stored.config.maxBatchLines, 700);
  assert.equal(stored.config.largeFileLines, 400);
  assert.equal(stored.config.claimTtlMs, 1800000);

  // nextBatches with count=0.5 must use fallback 1 (not 0 batches)
  const nb = nextBatches(dir, { ledgerPath, count: 0.5, claim: true, nowMs: 10_000 });
  assert.equal(nb.batches.length, 1);

  // buildPendingBatches with claimTtlMs=0.5 must not immediately reclaim active in_progress claim
  const claimedLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const pendingWithFracTtl = buildPendingBatches(claimedLedger, { claimTtlMs: 0.5, nowMs: 11_000 });
  assert.equal(pendingWithFracTtl.length, 0);

  // recordScanResult with fractional lineStart=0.5 must clamp/fallback to 1 (not 0)
  recordScanResult(dir, {
    ledgerPath,
    files: ['a.mjs'],
    findings: [
      {
        file: 'a.mjs',
        lineStart: 0.5,
        lineEnd: 0.9,
        priority: 'P2',
        category: 'bug',
        title: 'Fractional line test',
      },
    ],
  });
  const findings = listFindings(dir, { ledgerPath });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].lineStart, 1);
  assert.equal(findings[0].lineEnd, 1);
});

// =============================================================================
// AUD-690: initLedger builds importersByRel & fallback blastScore before slicing
// =============================================================================
test('AUD-690: initLedger preserves 1-hop importers past index 20 and computes fallback blastScore from full count', () => {
  const dir = makeTempDir('wave06-aud690-graph-');
  const ledgerPath = path.join(dir, 'ledger.json');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });

  // 1) Entrypoint importing 24 modules: modules at index >= 20 must still list src/entry.mjs as importer
  const entryLines = [];
  for (let i = 0; i < 24; i++) {
    const id = String(i).padStart(2, '0');
    fs.writeFileSync(path.join(dir, 'src', `m${id}.mjs`), `export const m${id} = ${i};\n`, 'utf8');
    entryLines.push(`import { m${id} } from './m${id}.mjs';`);
  }
  entryLines.push('export const total = m00 + m23;');
  fs.writeFileSync(path.join(dir, 'src', 'entry.mjs'), entryLines.join('\n') + '\n', 'utf8');

  // 2) Shared test helper (excluded from blastRadiusHubs because isTestFile=true) imported by 23 test files:
  //    fallback blastScore must reflect all 23 importers even though entry.importers is capped at 20.
  fs.writeFileSync(path.join(dir, 'tests', 'shared-helper.test.mjs'), 'export const helper = () => 1;\n', 'utf8');
  for (let i = 0; i < 23; i++) {
    const id = String(i).padStart(2, '0');
    fs.writeFileSync(
      path.join(dir, 'tests', `case${id}.test.mjs`),
      `import { helper } from './shared-helper.test.mjs';\nexport const r${id} = helper();\n`,
      'utf8'
    );
  }

  initLedger(dir, { ledgerPath });
  const stored = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));

  // Imports list on entry.mjs stays capped at 20, while m22/m23 still see src/entry.mjs in importers
  assert.equal(stored.files['src/entry.mjs'].imports.length, 20);
  assert.ok(
    stored.files['src/m22.mjs'].importers.includes('src/entry.mjs'),
    'Module past import index 20 must retain src/entry.mjs in importers'
  );
  assert.ok(stored.files['src/m22.mjs'].blastScore >= 1);
  assert.ok(stored.files['src/m23.mjs'].importers.includes('src/entry.mjs'));

  // Shared helper with 23 importers keeps importers sliced to 20, but fallback blastScore === 23
  const sharedEntry = stored.files['tests/shared-helper.test.mjs'];
  assert.equal(sharedEntry.importers.length, 20);
  assert.equal(sharedEntry.blastScore, 23);
});

// =============================================================================
// AUD-687: triageFindings rejects invalid priorities instead of downgrading to P2
// =============================================================================
test('AUD-687: triageFindings throws on invalid priority instead of silently downgrading to P2', () => {
  const dir = makeTempDir('wave06-aud687-triage-');
  const ledgerPath = path.join(dir, 'ledger.json');
  fs.writeFileSync(path.join(dir, 'sec.mjs'), 'export const run = () => 1;\n', 'utf8');

  initLedger(dir, { ledgerPath });
  recordScanResult(dir, {
    ledgerPath,
    files: ['sec.mjs'],
    findings: [
      {
        file: 'sec.mjs',
        lineStart: 1,
        lineEnd: 1,
        priority: 'P0',
        category: 'security',
        title: 'Critical auth bypass',
      },
    ],
  });

  for (const badPriority of ['HIGH', 'critical', 'P01', 'P3', '   ', true, 123]) {
    assert.throws(
      () =>
        triageFindings(dir, {
          ledgerPath,
          updates: [{ id: 'AUD-001', priority: badPriority }],
        }),
      /Invalid finding priority.*P0, P1, P2/,
      `Expected triageFindings to reject priority ${JSON.stringify(badPriority)}`
    );
  }

  // Finding priority on disk must remain P0 (never silently downgraded to P2)
  const afterInvalid = listFindings(dir, { ledgerPath });
  assert.equal(afterInvalid[0].priority, 'P0');

  // Valid lowercase priority still works and normalizes to uppercase
  const okRes = triageFindings(dir, {
    ledgerPath,
    updates: [{ id: 'AUD-001', priority: ' p1 ', status: 'verified' }],
  });
  assert.equal(okRes.updatedCount, 1);
  const afterValid = listFindings(dir, { ledgerPath });
  assert.equal(afterValid[0].priority, 'P1');
  assert.equal(afterValid[0].status, 'verified');
});

// =============================================================================
// AUD-689: resetLedger checks ledger existence inside withLedgerLock (no TOCTOU)
// =============================================================================
test('AUD-689: resetLedger performs existence check inside withLedgerLock without TOCTOU races', async () => {
  const dir = makeTempDir('wave06-aud689-reset-');
  const ledgerPath = path.join(dir, 'ledger.json');
  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n', 'utf8');

  // Helper: spawn a short-lived child that holds the ledger lock, runs an action, then releases
  const spawnLockHolder = (scriptBody) =>
    new Promise((resolveReady, rejectReady) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import fs from 'node:fs';
            import { pathToFileURL } from 'node:url';
            const mod = await import(pathToFileURL(${JSON.stringify(LEDGER_MODULE)}).href);
            mod.withLedgerLock(${JSON.stringify(ledgerPath)}, () => {
              process.stdout.write('LOCKED\\n');
              const end = Date.now() + 180;
              while (Date.now() < end) {}
              ${scriptBody}
            });
          `,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LOCKED')) {
          resolveReady(child);
        }
      });
      child.on('error', rejectReady);
      child.on('exit', (code) => {
        if (code !== 0) rejectReady(new Error(`Lock holder exited ${code}: ${stderr}`));
      });
    });

  // Scenario A: Ledger exists initially; concurrent holder deletes it while holding lock.
  // resetLedger(pendingOnly: true) must wait for lock and return { reset: false } without throwing.
  initLedger(dir, { ledgerPath });
  const holderA = await spawnLockHolder(`fs.rmSync(${JSON.stringify(ledgerPath)}, { force: true });`);
  const resA = resetLedger(dir, { ledgerPath, pendingOnly: true });
  await new Promise((r) => holderA.on('close', r));
  assert.equal(resA.reset, false);
  assert.equal(resA.mode, 'pending_only');

  // Scenario B: Ledger does NOT exist initially; concurrent holder creates it while holding lock.
  // resetLedger(delete) must wait for lock, see the newly created ledger, delete it, and return { reset: true }.
  assert.equal(fs.existsSync(ledgerPath), false);
  const holderB = await spawnLockHolder(
    `fs.writeFileSync(${JSON.stringify(ledgerPath)}, JSON.stringify({ schemaVersion: 1, files: {}, findings: [] }), 'utf8');`
  );
  const resB = resetLedger(dir, { ledgerPath, pendingOnly: false });
  await new Promise((r) => holderB.on('close', r));
  assert.equal(resB.reset, true);
  assert.equal(resB.mode, 'delete');
  assert.equal(fs.existsSync(ledgerPath), false);
});
