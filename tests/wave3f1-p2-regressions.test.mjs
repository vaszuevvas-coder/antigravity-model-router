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
import { collectAndDetectStack } from '../skills/deep-stress-auditor/scripts/lib/stack-detector.mjs';
import { auditFileItem } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts, detectShallowPassThroughModule } from '../skills/deep-stress-auditor/scripts/lib/graph-and-contracts.mjs';
import { runSandboxedPropertyFuzz } from '../skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs';
import { runNativeCheckers } from '../skills/deep-stress-auditor/scripts/lib/native-runners.mjs';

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
  // AUD-161 / AUD-128: importing & running run-stress-audit must not strip pre-existing warning listeners
  const markerListener = () => {};
  process.on('warning', markerListener);
  const beforeCount = process.listeners('warning').length;
  try {
    const freshMod = await import(`../skills/deep-stress-auditor/scripts/run-stress-audit.mjs?aud161=${Date.now()}`);
    assert.ok(process.listeners('warning').includes(markerListener), 'Dynamic import must preserve pre-existing warning listeners');
    assert.ok(process.listeners('warning').length >= beforeCount, 'Dynamic import must not strip warning listeners');

    // AUD-160: concurrent runStressAudit calls with >=20 files do not reject each other's CpuWorkerPool batches
    const d1 = mkTmp('w3f1-sa1-');
    const d2 = mkTmp('w3f1-sa2-');
    for (let i = 0; i < 22; i++) {
      fs.writeFileSync(path.join(d1, `m${i}.mjs`), `export const v${i} = ${i};\n`, 'utf8');
      fs.writeFileSync(path.join(d2, `k${i}.mjs`), `export const w${i} = ${i};\n`, 'utf8');
    }
    const [r1, r2] = await Promise.all([
      freshMod.runStressAudit(d1, { fuzz: false }),
      freshMod.runStressAudit(d2, { fuzz: false }),
    ]);
    assert.equal(r1.status, 'PASSED');
    assert.equal(r2.status, 'PASSED');
    assert.ok(process.listeners('warning').includes(markerListener), 'runStressAudit must preserve pre-existing warning listeners');
  } finally {
    process.removeListener('warning', markerListener);
  }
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

test('AUD-230/231/232/233: stack-detector handles dir-boundary truncation, shader extensions, root-anchored gitignore & UTF-8 BOM package.json', () => {
  // AUD-230: directory boundary with queued subdirectories reports truncated: true
  const dirCap = mkTmp('w3f1-sd-cap-');
  fs.mkdirSync(path.join(dirCap, 'aaa_sub'), { recursive: true });
  fs.writeFileSync(path.join(dirCap, 'aaa_sub', 'inner.mjs'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dirCap, 'b1.mjs'), 'export const b1 = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dirCap, 'b2.mjs'), 'export const b2 = 2;\n', 'utf8');
  const capRes = collectAndDetectStack(dirCap, { maxFiles: 2 });
  assert.equal(capRes.files.length, 2);
  assert.equal(capRes.truncated, true);
  assert.equal(capRes.stack.truncated, true);

  // AUD-231: shader extensions included
  const dirShader = mkTmp('w3f1-sd-shader-');
  fs.writeFileSync(path.join(dirShader, 'fx.glsl'), 'void main() {}\n', 'utf8');
  fs.writeFileSync(path.join(dirShader, 'fx.frag'), 'void main() {}\n', 'utf8');
  fs.writeFileSync(path.join(dirShader, 'fx.isf'), '{}\n', 'utf8');
  const shaderRes = collectAndDetectStack(dirShader, { skipFileText: true });
  assert.equal(shaderRes.files.length, 3);
  assert.ok(shaderRes.stack.languages.includes('shader'));

  // AUD-232: root-anchored .gitignore rules (/lib, /*.log) do not ignore nested src/lib or sub/app.log
  const dirGi = mkTmp('w3f1-sd-gi-');
  fs.writeFileSync(path.join(dirGi, '.gitignore'), '/lib\n/*.txt\n', 'utf8');
  fs.mkdirSync(path.join(dirGi, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dirGi, 'src', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dirGi, 'root.txt'), 'ignored\n', 'utf8');
  fs.writeFileSync(path.join(dirGi, 'lib', 'rootlib.mjs'), 'export const r = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dirGi, 'src', 'lib', 'nested.mjs'), 'export const n = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dirGi, 'src', 'keep.txt'), 'kept\n', 'utf8');
  const giRes = collectAndDetectStack(dirGi, { skipFileText: true });
  const giRels = new Set(giRes.files.map((f) => f.relPath));
  assert.equal(giRels.has('root.txt'), false);
  assert.equal(giRels.has('lib/rootlib.mjs'), false);
  assert.equal(giRels.has('src/lib/nested.mjs'), true);
  assert.equal(giRels.has('src/keep.txt'), true);

  // AUD-233: UTF-8 BOM in package.json is stripped before JSON.parse
  const dirBom = mkTmp('w3f1-sd-bom-');
  fs.writeFileSync(
    path.join(dirBom, 'package.json'),
    '\uFEFF' + JSON.stringify({ name: 'bom-pkg', type: 'module', dependencies: { express: '^4.0.0' } }),
    'utf8'
  );
  const bomRes = collectAndDetectStack(dirBom, { skipFileText: true });
  assert.ok(bomRes.rootPkg);
  assert.ok(bomRes.stack.traits.includes('nodejs'));
  assert.ok(bomRes.stack.traits.includes('esm'));
  assert.ok(bomRes.stack.frameworks.includes('express'));
});

test('AUD-396/397/398: file-worker-tasks fixes ReDoS group, C++14/C# string bracket balance & normalizes item.ext', () => {
  // AUD-396: repeated character classes like [a-z]+.*[a-z]+ are flagged, while alternation /^[-_]+|[-_]+$/g is safe
  const redosItem = auditFileItem({
    relPath: 'src/re.mjs',
    language: 'javascript',
    text: 'export const rx = /[a-z]+.*[a-z]+/;\nexport const safeRx = /^[-_]+|[-_]+$/g;\n',
  });
  assert.ok(redosItem.findings.some((f) => f.ruleId === 'REDOS_PATTERN_RISK' && f.line === 1));
  assert.equal(redosItem.findings.some((f) => f.ruleId === 'REDOS_PATTERN_RISK' && f.line === 2), false);

  // AUD-397: C++14 digit separators and C# verbatim strings with trailing backslash do not emit UNBALANCED_DELIMITER
  const cppItem = auditFileItem({
    relPath: 'src/main.cpp',
    language: 'c_cpp',
    text: "int main() {\n  int x = 1'000;\n  return 0;\n}\n",
  });
  assert.equal(cppItem.findings.some((f) => f.ruleId === 'UNBALANCED_DELIMITER'), false);

  const csItem = auditFileItem({
    relPath: 'src/App.cs',
    language: 'csharp',
    text: 'class C {\n  string p = @"C:\\dir\\";\n  void M() {}\n}\n',
  });
  assert.equal(csItem.findings.some((f) => f.ruleId === 'UNBALANCED_DELIMITER'), false);

  // AUD-398: omitted or uppercase item.ext still triggers extension-gated checks like INVALID_JSON
  const brokenJsonItem = auditFileItem({
    relPath: 'src/cfg.JSON',
    text: '{ broken json',
  });
  assert.ok(brokenJsonItem.findings.some((f) => f.ruleId === 'INVALID_JSON'));
});

test('AUD-227/228/229: graph-and-contracts reads HTML contents for orphan check, detects non-pass-through exports & Next.js [id] routes', () => {
  const dir = mkTmp('w3f1-gc-');
  const htmlPath = path.join(dir, 'index.html');
  const widgetPath = path.join(dir, 'widget.mjs');
  const apiPath = path.join(dir, 'app', 'api', 'users', '[id]', 'route.ts');
  const uiPath = path.join(dir, 'ui.mjs');
  fs.mkdirSync(path.dirname(apiPath), { recursive: true });
  fs.writeFileSync(htmlPath, '<html><body><script type="module" src="./widget.mjs"></script></body></html>\n', 'utf8');
  fs.writeFileSync(widgetPath, 'export function mount() { return 1; }\n', 'utf8');
  fs.writeFileSync(apiPath, 'export async function GET() { return new Response("ok"); }\n', 'utf8');
  fs.writeFileSync(uiPath, 'export async function load() { return fetch("/api/users/42"); }\n', 'utf8');

  const stack = collectAndDetectStack(dir);
  const fileResults = stack.files.map((f) => auditFileItem(f));
  const cross = analyzeCrossFileAndContracts({
    rootDir: dir,
    dirEntriesCache: stack.dirEntriesCache,
    manifests: stack.manifests,
    rootPkg: stack.rootPkg,
    fileResults,
  });

  // AUD-227: widget.mjs referenced in index.html must NOT be flagged as ORPHAN_MODULE
  assert.equal(cross.findings.some((f) => f.ruleId === 'ORPHAN_MODULE' && f.file === 'widget.mjs'), false);

  // AUD-229: fetch('/api/users/42') matches Next.js app/api/users/[id]/route.ts
  assert.equal(cross.findings.some((f) => f.ruleId === 'BROKEN_API_CONTRACT'), false);

  // AUD-228: 2 small wrapper exports + 1 real >220 char function or default export is NOT shallow
  const mixedMod = [
    'export function w1(a) { return inner1(a); }',
    'export function w2(b) { return inner2(b); }',
    'export default function realWork(input) {',
    '  const a = String(input || "").trim();',
    '  const b = a.split(",").map((x) => x.trim()).filter(Boolean);',
    '  if (b.length === 0) { return []; }',
    '  const out = [];',
    '  for (let idx = 0; idx < b.length; idx++) {',
    '    out.push(b[idx].toUpperCase() + ":" + idx);',
    '  }',
    '  return out;',
    '}',
    'export function longNamed(x) {',
    '  const pad = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";',
    '  const extra = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";',
    '  const more = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";',
    '  return String(x) + pad + extra + more;',
    '}',
  ].join('\n');
  const shallowRes = detectShallowPassThroughModule(mixedMod, 'src/mixed.mjs');
  assert.equal(shallowRes.isShallow, false);
});

test('AUD-516/517/518 & AUD-645/646: sandbox-fuzzer self-excludes root paths & fuzz-worker handles non-Promise thenables and fd/FileHandle reads', async () => {
  // AUD-518: root-relative sandbox-fuzzer.mjs is excluded without spawning worker against itself
  const sfPath = path.resolve('skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs');
  const sfFindings = await runSandboxedPropertyFuzz([
    {
      relPath: 'sandbox-fuzzer.mjs',
      file: sfPath,
      syntaxOk: true,
      fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['runSandboxedPropertyFuzz'] },
    },
  ]);
  assert.equal(sfFindings.length, 0);

  // AUD-645 & AUD-646: thenable without .catch() and fs.readFileSync(fd) / fsPromises.readFile(handle) do not emit false errors
  const dir = mkTmp('w3f1-fuzz-');
  const dataFile = path.join(dir, 'sample.txt');
  fs.writeFileSync(dataFile, 'hello', 'utf8');
  const modFile = path.join(dir, 'safe-mod.mjs');
  fs.writeFileSync(
    modFile,
    `import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
export function returnThenable(x) {
  if (typeof x !== 'string') return null;
  return { then(resolve) { resolve(x.length); } };
}
export async function readViaFdAndHandle(x) {
  if (typeof x !== 'string') return null;
  const fd = fs.openSync(${JSON.stringify(dataFile)}, 'r');
  try { fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  const handle = await fsPromises.open(${JSON.stringify(dataFile)}, 'r');
  try { await fsPromises.readFile(handle, 'utf8'); } finally { await handle.close(); }
  return true;
}
`,
    'utf8'
  );
  const item = auditFileItem({
    relPath: 'safe-mod.mjs',
    file: modFile,
    ext: '.mjs',
    language: 'javascript',
    text: fs.readFileSync(modFile, 'utf8'),
    fuzzEnabled: true,
  });
  const fuzzRes = await runSandboxedPropertyFuzz([item]);
  assert.equal(
    fuzzRes.some((f) => f.ruleId === 'FUZZ_UNHANDLED_TYPE_ERROR' || f.ruleId === 'FUZZ_WORKER_CRASH'),
    false,
    `Unexpected fuzz errors: ${JSON.stringify(fuzzRes)}`
  );

  // AUD-516 & AUD-517 source-level behavioral sanity checks
  const sfSrc = fs.readFileSync(sfPath, 'utf8');
  assert.match(sfSrc, /try\s*\{\s*port\.postMessage\(\{\s*id,\s*cmd,\s*payload\s*\}\)/);
  assert.match(sfSrc, /if\s*\(phaseAReduced\)/);
});

test('AUD-455/456: native-runners filters oxlint errors before slicing and parses tsc paths with parentheses', async () => {
  const dir = mkTmp('w3f1-nat-');
  const warnings = Array.from({ length: 35 }, (_, i) => ({
    severity: 'warning',
    code: `W${i}`,
    filename: 'src/a.ts',
    message: 'warn',
    labels: [{ span: { line: 1 } }],
  }));
  const oxlintPayload = JSON.stringify({
    diagnostics: [
      ...warnings,
      { severity: 'error', code: 'no-undef', filename: 'src/b.ts', message: 'real err', labels: [{ span: { line: 12 } }] },
    ],
  });
  const tscStdout = 'src/app/(auth)/login.tsx(19,5): error TS2322: Type string is not assignable\n';

  const mockExecFile = (cmd, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const c = String(cmd || '').toLowerCase();
    if (c.includes('oxlint')) {
      return callback(null, oxlintPayload, '');
    }
    if (c.includes('tsc')) {
      const err = new Error('tsc failed');
      err.code = 1;
      err.stdout = tscStdout;
      err.stderr = '';
      return callback(err, tscStdout, '');
    }
    const missing = new Error('ENOENT');
    missing.code = 'ENOENT';
    return callback(missing);
  };

  const res = await runNativeCheckers({
    rootDir: dir,
    stack: { languages: ['typescript'] },
    manifests: { tsconfigPaths: [path.join(dir, 'tsconfig.json')] },
    files: [],
    execFileImpl: mockExecFile,
  });

  const oxlintErr = res.findings.find((f) => f.ruleId === 'OXLINT_no_undef');
  assert.ok(oxlintErr, 'Oxlint error after 35 warnings must not be truncated');
  assert.equal(oxlintErr.line, 12);

  const tscErr = res.findings.find((f) => f.ruleId === 'TSC_TS2322');
  assert.ok(tscErr, 'tsc path with parentheses must match');
  assert.equal(tscErr.file, 'src/app/(auth)/login.tsx');
  assert.equal(tscErr.line, 19);
});
