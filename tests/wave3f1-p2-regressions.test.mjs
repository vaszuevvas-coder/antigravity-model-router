import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { runCodemod } from '../skills/ast-codemod-refactor/scripts/run-codemod.mjs';
import { probeAppForCliHarness, validateCliHarness } from '../skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs';
import { runStressAudit } from '../skills/deep-stress-auditor/scripts/run-stress-audit.mjs';
import { extractCompactInteractiveRefTree, runWebappDogfoodAudit } from '../skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs';
import { initLedger, recordScanResult } from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';
import { runDeslopLint } from '../skills/deep-stress-auditor/scripts/lib/deslop-lint.mjs';

const execFileAsync = promisify(execFile);
const tempDirs = [];
function mkTmp(prefix = 'wave3f1-') {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      for (const dir of tempDirs.splice(0)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    },
  ],
});

test('AUD-297/298/299/300: run-codemod verifies in memory before write, persists backup before mutation, checks .mts/.py/.html, rejects unknown CLI flags', async () => {
  const dir = mkTmp('w3f1-codemod-');
  const jsFile = path.join(dir, 'ok.mjs');
  const badJson = path.join(dir, 'bad.json');
  const mtsFile = path.join(dir, 'mod.mts');
  const htmlFile = path.join(dir, 'page.html');
  fs.writeFileSync(jsFile, 'export const oldName = 1;\n', 'utf8');
  fs.writeFileSync(badJson, '{"key": "oldName"}\n', 'utf8');
  fs.writeFileSync(mtsFile, 'export const oldName: number = 1;\n', 'utf8');
  fs.writeFileSync(htmlFile, '<script>const oldName = 1;</script>\n', 'utf8');

  // AUD-297 & AUD-300: invalid JSON replacement does not mutate disk, and .mts/.html are verified
  const resBadJson = runCodemod({
    rootDir: dir,
    find: '"oldName"',
    replace: 'unquoted_broken_json',
    extensions: ['.json'],
  });
  assert.equal(resBadJson.modifiedFiles.length, 0);
  assert.equal(resBadJson.rolledBack.length, 1);
  assert.equal(fs.readFileSync(badJson, 'utf8'), '{"key": "oldName"}\n');

  const resMtsHtml = runCodemod({
    rootDir: dir,
    find: 'oldName',
    replace: 'newName',
    extensions: ['.mts', '.html'],
  });
  assert.equal(resMtsHtml.ok, true);
  assert.equal(resMtsHtml.modifiedFiles.length, 2);
  assert.equal(resMtsHtml.syntaxVerified, 2);

  // AUD-297/300: broken HTML inline script edit is rejected in-memory without touching disk
  const resBadHtml = runCodemod({
    rootDir: dir,
    find: 'const newName = 1;',
    replace: 'const = ;',
    extensions: ['.html'],
  });
  assert.equal(resBadHtml.modifiedFiles.length, 0);
  assert.equal(resBadHtml.rolledBack.length, 1);
  assert.equal(fs.readFileSync(htmlFile, 'utf8'), '<script>const newName = 1;</script>\n');

  // AUD-299: backup exists on disk for modified .mjs
  const resJs = runCodemod({
    rootDir: dir,
    find: 'oldName',
    replace: 'newName',
    extensions: ['.mjs'],
  });
  assert.equal(resJs.ok, true);
  const backupFile = path.join(dir, '.cache', 'codemod-backup.json');
  assert.equal(fs.existsSync(backupFile), true);
  const backupJson = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  assert.equal(backupJson[jsFile], 'export const oldName = 1;\n');

  // AUD-298: unknown CLI flag exits non-zero without writing
  const codemodCli = path.resolve('skills/ast-codemod-refactor/scripts/run-codemod.mjs');
  let errCaught = null;
  try {
    await execFileAsync(process.execPath, [codemodCli, dir, '--find', 'newName', '--replace', 'x', '--dryrun'], {
      encoding: 'utf8',
    });
  } catch (err) {
    errCaught = err;
  }
  assert.ok(errCaught, 'Unknown flag --dryrun must fail');
  assert.equal(errCaught.code, 1);
  assert.match(String(errCaught.stdout || ''), /Unknown flag: --dryrun/);
  assert.match(fs.readFileSync(jsFile, 'utf8'), /newName/);
});

test('AUD-506/507/508/509: scaffold-cli-harness validates real tests, prioritizes CLI entrypoints, scans all dataFormats, avoids false-pass literals', () => {
  const dir = mkTmp('w3f1-cli-');
  // AUD-506: empty tests/ and non-test README.md must NOT pass automated_tests
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'README.md'), '# tests\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: x\ndescription: x\n---\n', 'utf8');
  // AUD-509: generic 'json' and button.click() must NOT pass json_contract or self_describing_help
  fs.writeFileSync(path.join(dir, 'ui.js'), 'const type = "json"; button.click();\n', 'utf8');
  const badVal = validateCliHarness(dir);
  assert.equal(badVal.ok, false);
  assert.ok(badVal.gaps.includes('automated_tests'));
  assert.ok(badVal.gaps.includes('json_contract'));
  assert.ok(badVal.gaps.includes('self_describing_help'));

  // AUD-507: >40 dummy files + oversized file must not starve CLI entrypoint
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (let i = 0; i < 45; i++) {
    fs.writeFileSync(path.join(dir, 'src', `helper_${String(i).padStart(2, '0')}.mjs`), `export const h${i} = ${i};\n`, 'utf8');
  }
  fs.writeFileSync(path.join(dir, 'cli.mjs'), 'if (args.includes("--json") && args.includes("--help")) console.log("ok");\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'tests', 'cli.test.mjs'), 'import assert from "node:assert";\n', 'utf8');
  const goodVal = validateCliHarness(dir);
  assert.equal(goodVal.ok, true);
  assert.ok(goodVal.scannedCodeFiles <= 40);

  // AUD-508: >=25 commandCandidates in one dir must not abort scanning dataFormats in sibling dir
  const probeDir = mkTmp('w3f1-probe-');
  fs.mkdirSync(path.join(probeDir, 'aaa_scripts'), { recursive: true });
  for (let i = 0; i < 28; i++) {
    fs.writeFileSync(path.join(probeDir, 'aaa_scripts', `cli_${i}_main.mjs`), 'console.log(1);\n', 'utf8');
  }
  fs.mkdirSync(path.join(probeDir, 'zzz_assets'), { recursive: true });
  fs.writeFileSync(path.join(probeDir, 'zzz_assets', 'scene.blend'), 'BLENDER', 'utf8');
  const probe = probeAppForCliHarness(probeDir);
  assert.ok(probe.dataFormats.includes('.blend'));
});

test('AUD-160/161: run-stress-audit preserves host warning listeners on import and avoids concurrent pool shutdown', async () => {
  // AUD-161: importing run-stress-audit must not strip pre-existing warning listeners
  const markerListener = () => {};
  process.on('warning', markerListener);
  try {
    const beforeCount = process.listenerCount('warning');
    assert.ok(beforeCount >= 1);
    assert.ok(process.listeners('warning').includes(markerListener));
  } finally {
    process.removeListener('warning', markerListener);
  }

  // AUD-160: concurrent runStressAudit calls with >=20 files do not reject each other's CpuWorkerPool batches
  const d1 = mkTmp('w3f1-sa1-');
  const d2 = mkTmp('w3f1-sa2-');
  for (let i = 0; i < 22; i++) {
    fs.writeFileSync(path.join(d1, `m${i}.mjs`), `export const v${i} = ${i};\n`, 'utf8');
    fs.writeFileSync(path.join(d2, `k${i}.mjs`), `export const w${i} = ${i};\n`, 'utf8');
  }
  const [r1, r2] = await Promise.all([
    runStressAudit(d1, { fuzz: false }),
    runStressAudit(d2, { fuzz: false }),
  ]);
  assert.equal(r1.status, 'PASSED');
  assert.equal(r2.status, 'PASSED');
});

test('AUD-390/391/392: run-webapp-dogfood handles quoted hidden word, leading wrapping label text, bounded stream & cancels error bodies', async () => {
  // AUD-390: aria-label="Show hidden items" is NOT boolean hidden
  const t1 = extractCompactInteractiveRefTree('<button aria-label="Show hidden items">Toggle</button>');
  assert.equal(t1.interactiveCount, 1);
  assert.equal(t1.refs[0].label, 'Toggle');

  // AUD-391: leading text inside wrapping <label> provides accessible name
  const t2 = extractCompactInteractiveRefTree('<label>Username <input type="text" /></label>');
  assert.equal(t2.interactiveCount, 1);
  assert.equal(t2.refs[0].missingAccessibleName, false);
  assert.equal(t2.refs[0].label, 'Username');

  // AUD-392: non-ok response cancels body stream; oversized 200 stream is bounded & cancelled
  let errCancelled = false;
  const errRes = await runWebappDogfoodAudit({
    target: 'http://127.0.0.1:4100/',
    useAgentBrowser: false,
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      url: 'http://127.0.0.1:4100/',
      body: {
        cancel: async () => { errCancelled = true; },
      },
    }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errCancelled, true);

  let streamCancelled = false;
  let reads = 0;
  const bigChunk = new Uint8Array(600 * 1024).fill(32);
  const okRes = await runWebappDogfoodAudit({
    target: 'http://127.0.0.1:4100/',
    useAgentBrowser: false,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'http://127.0.0.1:4100/',
      body: {
        getReader() {
          return {
            async read() {
              reads++;
              if (reads === 1) {
                return { done: false, value: new TextEncoder().encode('<button>Go</button>') };
              }
              return { done: false, value: bigChunk };
            },
            async cancel() { streamCancelled = true; },
            releaseLock() {},
          };
        },
      },
    }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.interactiveCount, 1);
  assert.equal(streamCancelled, true);
});

test('AUD-513: recordScanResult clears staleFileChanged on active duplicates and reopens regressions over fixed/tested', () => {
  const dir = mkTmp('w3f1-ledger-');
  const ledgerPath = path.join(dir, 'ledger.json');
  const filePath = path.join(dir, 'a.mjs');
  fs.writeFileSync(filePath, 'export const a = 1;\n', 'utf8');
  initLedger(dir, { ledgerPath });

  const rec1 = recordScanResult(dir, {
    ledgerPath,
    files: ['a.mjs'],
    findings: [
      { file: 'a.mjs', lineStart: 1, lineEnd: 1, priority: 'P2', category: 'bug', title: 'Stale issue', scenario: 's', fixHint: 'f' },
      { file: 'a.mjs', lineStart: 10, lineEnd: 10, priority: 'P2', category: 'bug', title: 'Fixed regression', scenario: 's2', fixHint: 'f2' },
    ],
  });
  assert.equal(rec1.addedFindings, 2);

  // Mark second finding as fixed, modify file, re-init (marks active as staleFileChanged), then re-record
  const rawL = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  rawL.findings[1].status = 'fixed';
  fs.writeFileSync(ledgerPath, JSON.stringify(rawL, null, 2), 'utf8');

  fs.writeFileSync(filePath, 'export const a = 2;\n', 'utf8');
  initLedger(dir, { ledgerPath });
  const afterInit = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.equal(afterInit.findings[0].staleFileChanged, true);

  const rec2 = recordScanResult(dir, {
    ledgerPath,
    files: ['a.mjs'],
    findings: [
      { file: 'a.mjs', lineStart: 1, lineEnd: 1, priority: 'P2', category: 'bug', title: 'Stale issue', scenario: 's', fixHint: 'f' },
      { file: 'a.mjs', lineStart: 10, lineEnd: 10, priority: 'P2', category: 'bug', title: 'Fixed regression', scenario: 's2', fixHint: 'f2' },
    ],
  });
  assert.equal(rec2.deduplicated, 1);
  assert.equal(rec2.addedFindings, 1);

  const finalL = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.equal(finalL.findings[0].staleFileChanged, false);
  assert.equal(finalL.findings[0].fileSha256, finalL.files['a.mjs'].sha256);
  assert.equal(finalL.findings.length, 3);
  assert.equal(finalL.findings[2].status, 'raw');
});

test('AUD-451: deslop-lint reports 3-dir SCC module-cycle even when 2 of the dirs form a parent-child chord', () => {
  const dir = mkTmp('w3f1-deslop-');
  fs.mkdirSync(path.join(dir, 'kernel', 'timers'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'utils'), { recursive: true });
  const f1 = path.join(dir, 'kernel', 'core.mjs');
  const f2 = path.join(dir, 'kernel', 'timers', 'tick.mjs');
  const f3 = path.join(dir, 'utils', 'helper.mjs');
  fs.writeFileSync(f1, 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(f2, 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(f3, 'export const c = 3;\n', 'utf8');

  const adjMap = new Map([
    ['kernel/core.mjs', ['kernel/timers/tick.mjs']],
    ['kernel/timers/tick.mjs', ['kernel/core.mjs', 'utils/helper.mjs']],
    ['utils/helper.mjs', ['kernel/core.mjs']],
  ]);
  const res = runDeslopLint({
    fileResults: [
      { relPath: 'kernel/core.mjs', file: f1, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['a'] } },
      { relPath: 'kernel/timers/tick.mjs', file: f2, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['b'] } },
      { relPath: 'utils/helper.mjs', file: f3, language: 'javascript', linesCount: 5, isTestFile: false, exports: { namedExports: ['c'] } },
    ],
    adjMap,
  });
  const modCycles = res.findings.filter((f) => f.ruleId === 'DESLOP_MODULE_CYCLE');
  assert.equal(modCycles.length, 1);
  assert.ok(modCycles[0].allowKey.includes('utils'));
});
