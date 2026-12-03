/**
 * @file swarm-skills-core-regressions.test.mjs
 * @description Regression tests for all 40 AUD-IDs + SEAM-038 owned by the `skills-core` swarm shard.
 */

import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { probeAppForCliHarness } from '../skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs';
import {
  initLedger,
  listFindings,
  recordScanResult,
  safeNormalizeRelPath,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';
import {
  parseAllowList,
  runDeslopLint,
} from '../skills/deep-stress-auditor/scripts/lib/deslop-lint.mjs';
import { auditFileItem } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from '../skills/deep-stress-auditor/scripts/lib/graph-and-contracts.mjs';
import { runNativeCheckers } from '../skills/deep-stress-auditor/scripts/lib/native-runners.mjs';
import { runSandboxedPropertyFuzz } from '../skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs';
import { collectAndDetectStack } from '../skills/deep-stress-auditor/scripts/lib/stack-detector.mjs';
import {
  evaluateComplexityRatchet,
  runStressAudit,
} from '../skills/deep-stress-auditor/scripts/run-stress-audit.mjs';
import {
  extractCompactInteractiveRefTree,
  runWebappDogfoodAudit,
} from '../skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs';
import {
  auditGithubPublish,
  checkVersionAndDocsParity,
  scanTextForFingerprints,
} from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';
import { sliceSourceCode } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';
import { auditSkill } from '../skills/skill-architect/scripts/audit-skill.mjs';
import {
  aggregateEvalIteration,
  gradeOutputsAgainstAssertions,
  initSkillEvalsTemplate,
} from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTmpDir(prefix = 'swarm-skills-core-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  } catch {}
}

// ============================================================================
// SEAM-038: Plugin-root / skill-dir prefixes in SKILL.md and router-verifier.md
// ============================================================================
test('SEAM-038: SKILL.md and router-verifier.md prefix plugin-internal CLI paths with <pluginRoot> or <skill_dir>', () => {
  const files = [
    'skills/context-fork/SKILL.md',
    'skills/deep-stress-auditor/SKILL.md',
    'skills/game-systems-architect/SKILL.md',
    'skills/skill-architect/SKILL.md',
    'agents/router-verifier.md',
  ];
  const bareCliPathRe = /(?:^|[\s`("'])(?:skills\/[a-z0-9-]+\/scripts\/|core\/(?:router-cli|obs-masker|diff-patcher)\.mjs|scripts\/(?:audit-ledger\.mjs|run-file-audit\.py))/gm;

  for (const rel of files) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    // Frontmatter description may mention scripts/audit-ledger.mjs as a non-CLI summary; check body after frontmatter
    const body = content.replace(/^---[\s\S]*?---\r?\n/, '');
    const matches = body.match(bareCliPathRe) || [];
    assert.deepEqual(matches, [], `${rel} still contains bare plugin-relative CLI paths: ${JSON.stringify(matches)}`);
  }
});

// ============================================================================
// AUD-416: scaffold-cli-harness.mjs UTF-8 BOM and malformed package.json
// ============================================================================
test('AUD-416: probeAppForCliHarness strips UTF-8 BOM and records warnings on malformed package.json', () => {
  const tmp = makeTmpDir('aud-416-');
  try {
    // 1) BOM-prefixed package.json with bin
    const bomDir = path.join(tmp, 'bom-app');
    fs.mkdirSync(bomDir, { recursive: true });
    fs.writeFileSync(
      path.join(bomDir, 'package.json'),
      '\uFEFF' + JSON.stringify({ name: 'bom-cli', bin: { mytool: './bin/cli.js' } }),
      'utf8'
    );
    const bomRes = probeAppForCliHarness(bomDir);
    assert.equal(bomRes.ok, true);
    assert.deepEqual(bomRes.existingCliBins, ['mytool']);
    assert.equal(bomRes.recommendedStrategy, 'wrap_existing_cli_with_json_contract');
    assert.deepEqual(bomRes.warnings, []);

    // 2) Malformed package.json records diagnostic warning instead of silent swallow
    const badDir = path.join(tmp, 'bad-app');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'package.json'), '{ invalid json', 'utf8');
    const badRes = probeAppForCliHarness(badDir);
    assert.equal(badRes.ok, true);
    assert.ok(Array.isArray(badRes.warnings) && badRes.warnings.length > 0);
    assert.match(badRes.warnings[0], /package\.json/i);

    // 3) package.json as a directory is ignored safely
    const dirPkg = path.join(tmp, 'dir-pkg');
    fs.mkdirSync(path.join(dirPkg, 'package.json'), { recursive: true });
    const dirRes = probeAppForCliHarness(dirPkg);
    assert.equal(dirRes.ok, true);
    assert.equal(dirRes.backends.length, 0);
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-373, AUD-374, AUD-375, AUD-610: audit-ledger.mjs
// ============================================================================
test('AUD-373: audit-ledger rejects prototype keys and prevents Object.prototype pollution', () => {
  const tmp = makeTmpDir('aud-373-');
  try {
    fs.writeFileSync(path.join(tmp, 'app.mjs'), 'export const x = 1;\n', 'utf8');
    const ledgerPath = path.join(tmp, 'ledger.json');
    initLedger(tmp, { ledgerPath });

    assert.throws(() => safeNormalizeRelPath(tmp, '__proto__'), /Reserved prototype key/i);
    assert.throws(() => safeNormalizeRelPath(tmp, 'constructor'), /Reserved prototype key/i);
    assert.throws(() => safeNormalizeRelPath(tmp, 'prototype'), /Reserved prototype key/i);

    assert.throws(
      () => recordScanResult(tmp, { ledgerPath, files: ['__proto__'], findings: [] }),
      /Reserved prototype key/i
    );
    assert.equal(({}).status, undefined);
    assert.equal(Object.status, undefined);
  } finally {
    rmSafe(tmp);
  }
});

test('AUD-375: listFindings strips trailing slashes in options.file directory prefix', () => {
  const tmp = makeTmpDir('aud-375-');
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    const ledgerPath = path.join(tmp, 'ledger.json');
    initLedger(tmp, { ledgerPath });
    recordScanResult(tmp, {
      ledgerPath,
      files: ['src/a.mjs'],
      findings: [
        { file: 'src/a.mjs', lineStart: 1, priority: 'P1', category: 'bug', title: 'Test finding' },
      ],
    });

    const hits = listFindings(tmp, { ledgerPath, file: 'src/' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'src/a.mjs');
  } finally {
    rmSafe(tmp);
  }
});

test('AUD-374 & AUD-610: audit-ledger CLI handles --help/-h without mutating disk and case-insensitive Windows entry path', () => {
  const tmp = makeTmpDir('aud-374-');
  try {
    const ledgerPath = path.join(tmp, 'should-not-exist.json');
    const scriptPath = path.join(REPO_ROOT, 'skills', 'deep-stress-auditor', 'scripts', 'audit-ledger.mjs');

    // --help alone exits 0 and prints usage
    const out1 = execFileSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
    assert.match(out1, /Usage: node audit-ledger\.mjs/);

    // init --help does NOT create ledger file
    const out2 = execFileSync(process.execPath, [scriptPath, 'init', tmp, '--ledger', ledgerPath, '--help'], { encoding: 'utf8' });
    assert.match(out2, /Usage: node audit-ledger\.mjs/);
    assert.equal(fs.existsSync(ledgerPath), false);

    // AUD-610: On Windows, inverted drive letter casing still executes CLI
    if (process.platform === 'win32' && /^[A-Za-z]:/.test(scriptPath)) {
      const flipped = (scriptPath[0] === scriptPath[0].toUpperCase()
        ? scriptPath[0].toLowerCase()
        : scriptPath[0].toUpperCase()) + scriptPath.slice(1);
      const out3 = execFileSync(process.execPath, [flipped, '-h'], { encoding: 'utf8' });
      assert.match(out3, /Usage: node audit-ledger\.mjs/);
    }
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-127 & AUD-343: deslop-lint.mjs
// ============================================================================
test('AUD-127: parseAllowList handles UTF-8 BOM-prefixed .deslop.allow content', () => {
  const parsed = parseAllowList('\uFEFFlong-file src/big.mjs\nwide-directory src/sub\n');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entries.has('long-file src/big.mjs'), true);
  assert.equal(parsed.entries.has('wide-directory src/sub'), true);
});

test('AUD-343: deslop-lint counts typed TS arrows, ignores commented/indented symbols, and enforces sym.exportedCount >= minShallowExports', () => {
  const tmp = makeTmpDir('aud-343-');
  try {
    // Case A: 7 typed TS arrow functions exported, 0 internal -> MUST trigger DESLOP_SHALLOW_MODULE
    const tsShallow = [
      'export const f1 = <T>(x: T): T => x;',
      'export const f2 = (x: number): number => x + 1;',
      'export const f3 = (x: string): string => x.trim();',
      'export const f4 = async (x: number): Promise<number> => x;',
      'export const f5 = (a: number, b: number): number => a + b;',
      'export const f6 = (x: boolean): boolean => !x;',
      'export const f7 = (x: number): string => String(x);',
    ].join('\n');
    const pA = path.join(tmp, 'shallow-arrows.ts');
    fs.writeFileSync(pA, tsShallow, 'utf8');

    // Case B: 4 exported functions + 3 internal functions + 3 exported constants (namedExports length = 7, sym.exportedCount = 4 < 7)
    // Plus commented-out and indented inner closures that must NOT inflate counts
    const tsMixed = [
      'export const C1 = 1;',
      'export const C2 = 2;',
      'export const C3 = 3;',
      '// export function fake1() {}',
      '/* export function fake2() {} export function fake3() {} */',
      'export function real1() {',
      '  const inner1 = (x: number): number => x;',
      '  const inner2 = (x: number): number => x;',
      '  return inner1(1) + inner2(2);',
      '}',
      'export function real2() { return 2; }',
      'export function real3() { return 3; }',
      'export function real4() { return 4; }',
      'function helper1() { return 1; }',
      'function helper2() { return 2; }',
      'function helper3() { return 3; }',
    ].join('\n');
    const pB = path.join(tmp, 'mixed-consts.ts');
    fs.writeFileSync(pB, tsMixed, 'utf8');

    // Case C: Rust file with impl methods indented (must NOT be counted as 7 top-level exports)
    const rsCode = [
      'pub struct S;',
      'impl S {',
      '    pub fn m1(&self) {}',
      '    pub fn m2(&self) {}',
      '    pub fn m3(&self) {}',
      '    pub fn m4(&self) {}',
      '    pub fn m5(&self) {}',
      '    pub fn m6(&self) {}',
      '    pub fn m7(&self) {}',
      '}',
    ].join('\n');
    const pC = path.join(tmp, 'impl_only.rs');
    fs.writeFileSync(pC, rsCode, 'utf8');

    const res = runDeslopLint({
      rootDir: tmp,
      fileResults: [
        { relPath: 'shallow-arrows.ts', file: pA, language: 'typescript', linesCount: 7, exports: { namedExports: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'] } },
        { relPath: 'mixed-consts.ts', file: pB, language: 'typescript', linesCount: 16, exports: { namedExports: ['C1', 'C2', 'C3', 'real1', 'real2', 'real3', 'real4'] } },
        { relPath: 'impl_only.rs', file: pC, language: 'rust', linesCount: 10, exports: { namedExports: [] } },
      ],
      adjMap: new Map(),
      thresholds: { minShallowExports: 7 },
    });

    const shallowFiles = res.findings.filter((f) => f.ruleId === 'DESLOP_SHALLOW_MODULE').map((f) => f.file);
    assert.deepEqual(shallowFiles, ['shallow-arrows.ts']);
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-289 & AUD-290: file-worker-tasks.mjs
// ============================================================================
test('AUD-289: maskCommentsPreservingLines handles C# verbatim strings and C++14 digit separators without false UNBALANCED_DELIMITER', () => {
  const csCode = [
    'class Demo {',
    '  string p = @"C:\\dir\\"; // {',
    '  string q = $@"C:\\nested\\""quoted""\\"; // [',
    '}',
  ].join('\n');
  const csRes = auditFileItem({
    relPath: 'Demo.cs',
    file: 'Demo.cs',
    ext: '.cs',
    language: 'csharp',
    text: csCode,
    size: csCode.length,
  });
  assert.equal(csRes.findings.some((f) => f.ruleId === 'UNBALANCED_DELIMITER'), false);

  const cppCode = [
    'int main() {',
    "  int x = 1'000'000; // {",
    "  int y = 0xFF'AA; // (",
    '  return x + y;',
    '}',
  ].join('\n');
  const cppRes = auditFileItem({
    relPath: 'main.cpp',
    file: 'main.cpp',
    ext: '.cpp',
    language: 'c_cpp',
    text: cppCode,
    size: cppCode.length,
  });
  assert.equal(cppRes.findings.some((f) => f.ruleId === 'UNBALANCED_DELIMITER'), false);
});

test('AUD-290: extractUiApiSignals captures escaped-quote dynamic DOM IDs like id=\\"saveBtn\\"', () => {
  const jsCode = [
    'const html = "<button id=\\"saveBtn\\">Save</button><span id=\\\'statusTag\\\'>ok</span>";',
    'document.getElementById("saveBtn").click();',
    'document.getElementById("statusTag").textContent = "done";',
  ].join('\n');
  const res = auditFileItem({
    relPath: 'ui.mjs',
    file: 'ui.mjs',
    ext: '.mjs',
    language: 'javascript',
    text: jsCode,
    size: jsCode.length,
  });
  assert.ok(res.uiApi.dynamicDomIds.includes('saveBtn'));
  assert.ok(res.uiApi.dynamicDomIds.includes('statusTag'));
});

// ============================================================================
// AUD-524 & AUD-376: fuzz-worker.mjs + sandbox-fuzzer.mjs
// ============================================================================
test('AUD-524: invokeWithTimeoutCheck invokes non-Promise thenable .then() only once', async () => {
  const tmp = makeTmpDir('aud-524-');
  try {
    const modPath = path.join(tmp, 'thenable-mod.mjs');
    fs.writeFileSync(
      modPath,
      [
        'export function runLazy(x) {',
        '  let calls = 0;',
        '  return {',
        '    then(resolve) {',
        '      calls += 1;',
        '      if (calls > 1) throw new RangeError("Double then() invocation!");',
        '      resolve(String(x));',
        '    },',
        '  };',
        '}',
      ].join('\n'),
      'utf8'
    );
    const findings = await runSandboxedPropertyFuzz([
      {
        relPath: 'thenable-mod.mjs',
        file: modPath,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['runLazy'] },
      },
    ], { totalTimeoutMs: 5000 });
    assert.equal(
      findings.some((f) => /Double then\(\) invocation/i.test(f.message || '')),
      false,
      `Unexpected double-then crash: ${JSON.stringify(findings)}`
    );
  } finally {
    rmSafe(tmp);
  }
});

test('AUD-376: runSandboxedPropertyFuzz respects totalTimeoutMs budget during per-issue ddmin minimization', async () => {
  const tmp = makeTmpDir('aud-376-');
  try {
    const modPath = path.join(tmp, 'slow-crash.mjs');
    // Exports multiple functions that throw TypeError on long strings with a small busy delay
    fs.writeFileSync(
      modPath,
      [
        'function slowCrash(x) {',
        '  if (typeof x === "string" && x.length > 20) {',
        '    const end = Date.now() + 25;',
        '    while (Date.now() < end) {}',
        '    return null.boom;',
        '  }',
        '  return 1;',
        '}',
        'export const f1 = (x) => slowCrash(x);',
        'export const f2 = (x) => slowCrash(x);',
        'export const f3 = (x) => slowCrash(x);',
        'export const f4 = (x) => slowCrash(x);',
      ].join('\n'),
      'utf8'
    );
    const t0 = performance.now();
    await runSandboxedPropertyFuzz([
      {
        relPath: 'slow-crash.mjs',
        file: modPath,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['f1', 'f2', 'f3', 'f4'] },
      },
    ], { totalTimeoutMs: 900 });
    const elapsed = performance.now() - t0;
    // Should finish well below the old unbounded 4000 + 4*1500 = 10000ms overshoot
    assert.ok(elapsed < 4500, `Expected bounded totalTimeoutMs, took ${Math.round(elapsed)}ms`);
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-188, AUD-187, AUD-186: graph-and-contracts.mjs
// ============================================================================
test('AUD-188, AUD-187, AUD-186: relative fr.file resolution, BOM in package.json/.env.example, and root-level app/routes/scripts entry checks', () => {
  const tmp = makeTmpDir('aud-186-188-');
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'app', 'api', 'users'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'pypkg'), { recursive: true });

    const pkgPath = path.join(tmp, 'package.json');
    fs.writeFileSync(
      pkgPath,
      '\uFEFF' + JSON.stringify({
        name: 'bom-test',
        main: './src/missing-entry.mjs',
        bin: { tool: './MyCli.mjs' },
        dependencies: { 'declared-pkg': '^1.0.0' },
      }),
      'utf8'
    );
    const envPath = path.join(tmp, '.env.example');
    fs.writeFileSync(envPath, '\uFEFFMY_BOM_SECRET=placeholder\n', 'utf8');

    const helperCode = 'export const helper = () => 42;\n';
    const mainCode = 'import { helper } from "./helper.mjs";\nexport const v = helper() + (process.env.MY_BOM_SECRET ? 1 : 0);\n';
    const routeCode = 'export async function GET() { return new Response("ok"); }\n';
    const cliCode = 'export function runCli() { return 1; }\n';
    const pyHelper = 'def calc(): return 1\n';
    const pyMain = 'from .helper import calc\n';

    fs.writeFileSync(path.join(tmp, 'src', 'helper.mjs'), helperCode, 'utf8');
    fs.writeFileSync(path.join(tmp, 'src', 'main.mjs'), mainCode, 'utf8');
    fs.writeFileSync(path.join(tmp, 'app', 'api', 'users', 'route.ts'), routeCode, 'utf8');
    fs.writeFileSync(path.join(tmp, 'MyCli.mjs'), cliCode, 'utf8');
    fs.writeFileSync(path.join(tmp, 'pypkg', 'helper.py'), pyHelper, 'utf8');
    fs.writeFileSync(path.join(tmp, 'pypkg', 'main.py'), pyMain, 'utf8');

    // Intentionally omit `file` (pass only relative `relPath`) to verify AUD-188
    const items = [
      { relPath: 'src/helper.mjs', ext: '.mjs', language: 'javascript', text: helperCode },
      { relPath: 'src/main.mjs', ext: '.mjs', language: 'javascript', text: mainCode },
      { relPath: 'app/api/users/route.ts', ext: '.ts', language: 'typescript', text: routeCode },
      { relPath: 'MyCli.mjs', ext: '.mjs', language: 'javascript', text: cliCode },
      { relPath: 'pypkg/helper.py', ext: '.py', language: 'python', text: pyHelper },
      { relPath: 'pypkg/main.py', ext: '.py', language: 'python', text: pyMain },
    ].map((x) => auditFileItem({ ...x, size: x.text.length }));

    const res = analyzeCrossFileAndContracts({
      rootDir: tmp,
      dirEntriesCache: new Map(),
      manifests: {
        packageJsonPaths: [pkgPath],
        tsconfigPaths: [],
        envExamplePaths: [envPath],
      },
      rootPkg: null,
      fileResults: items,
    });

    // AUD-188: No false BROKEN_RELATIVE_IMPORT for JS or Python when fr.file is relative
    assert.equal(res.findings.some((f) => f.ruleId === 'BROKEN_RELATIVE_IMPORT'), false);

    // AUD-187: BOM-prefixed package.json parsed (detects BROKEN_MANIFEST_TARGET) & BOM .env.example prevents false ENV_EXAMPLE_DRIFT
    assert.equal(res.findings.some((f) => f.ruleId === 'BROKEN_MANIFEST_TARGET'), true);
    assert.equal(res.findings.some((f) => f.ruleId === 'ENV_EXAMPLE_DRIFT' && f.evidence === 'MY_BOM_SECRET'), false);

    // AUD-186: Root-level app/.../route.ts and mixed-case MyCli.mjs are NOT flagged as ORPHAN_MODULE
    const orphans = res.findings.filter((f) => f.ruleId === 'ORPHAN_MODULE').map((f) => f.file);
    assert.equal(orphans.includes('app/api/users/route.ts'), false);
    assert.equal(orphans.includes('MyCli.mjs'), false);
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-341 & AUD-342: native-runners.mjs
// ============================================================================
test('AUD-341 & AUD-342: native-runners enforces path boundary, parses Windows/spaced go vet paths, filters before slicing, and handles nested manifests', async () => {
  const rootDir = path.resolve(os.tmpdir(), 'aud341-app');
  const siblingFile = path.resolve(os.tmpdir(), 'aud341-app-shared', 'types.ts');
  const nestedTsConfig = path.join(rootDir, 'packages', 'web', 'tsconfig.json');
  const nestedGoMod = path.join(rootDir, 'services', 'api', 'go.mod');

  const seenCalls = [];
  const fakeExecFile = (bin, args, opts, cb) => {
    seenCalls.push({ bin, args, cwd: opts?.cwd });
    const lowBin = String(bin).toLowerCase();
    if (lowBin.includes('tsc')) {
      // 30 non-diagnostic lines before two real TS errors (1 in sibling dir, 1 in nested pkg)
      const noise = Array.from({ length: 30 }, (_, i) => `  detail line ${i}`).join('\n');
      const stdout = `${noise}\n${siblingFile}(12,4): error TS2322: Type mismatch\nsrc/ok.ts(5,1): error TS2304: Cannot find name 'x'\n`;
      const err = new Error('tsc failed');
      err.code = 2;
      err.stdout = stdout;
      err.stderr = '';
      cb(err, stdout, '');
      return;
    }
    if (lowBin === 'go') {
      const noise = Array.from({ length: 25 }, (_, i) => `# pkg/header_${i}`).join('\n');
      const winPath = path.join(rootDir, 'services', 'api', 'my pkg', 'main.go');
      const stderr = `${noise}\n${winPath}:14:2: unreachable code\n`;
      const err = new Error('go vet failed');
      err.code = 1;
      err.stdout = '';
      err.stderr = stderr;
      cb(err, '', stderr);
      return;
    }
    const enoent = new Error('not found');
    enoent.code = 'ENOENT';
    cb(enoent, '', '');
  };

  const res = await runNativeCheckers({
    rootDir,
    stack: { languages: ['typescript', 'go'] },
    manifests: {
      tsconfigPaths: [nestedTsConfig],
      goModPaths: [nestedGoMod],
    },
    files: [],
    execFileImpl: fakeExecFile,
  });

  // AUD-342: tsc ran with -p <nestedTsConfig> and go vet ran in services/api
  assert.ok(seenCalls.some((c) => c.args.includes('-p') && c.args.includes(nestedTsConfig)));
  assert.ok(seenCalls.some((c) => c.bin === 'go' && path.resolve(c.cwd) === path.dirname(nestedGoMod)));

  // AUD-342: diagnostic lines after 30/25 noise lines were NOT truncated
  const tscFindings = res.findings.filter((f) => f.ruleId.startsWith('TSC_'));
  assert.equal(tscFindings.length, 2);

  // AUD-341: siblingFile is NOT turned into escaping '../aud341-app-shared/types.ts'
  const sibFinding = tscFindings.find((f) => f.ruleId === 'TSC_TS2322');
  assert.ok(sibFinding);
  assert.equal(sibFinding.file.startsWith('..'), false);

  // Nested tsc relative path resolved against packages/web
  const nestedFinding = tscFindings.find((f) => f.ruleId === 'TSC_TS2304');
  assert.equal(nestedFinding.file, 'packages/web/src/ok.ts');

  // AUD-342: go vet Windows/spaced path parsed cleanly
  const goFindings = res.findings.filter((f) => f.ruleId === 'GO_VET');
  assert.equal(goFindings.length, 1);
  assert.equal(goFindings[0].file, 'services/api/my pkg/main.go');
  assert.equal(goFindings[0].line, 14);
});

// ============================================================================
// AUD-189: stack-detector.mjs
// ============================================================================
test('AUD-189: classifyFileKind keeps true language for dockerfile*.py/.ts/.md while classifying Dockerfile/Dockerfile.prod as ci_container', () => {
  const tmp = makeTmpDir('aud-189-');
  try {
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), 'FROM node:22-alpine\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'Dockerfile.prod'), 'FROM node:22-alpine\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'dockerfile_parser.py'), 'def parse():\n    return 1\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'dockerfile.ts'), 'export const tag = "v1";\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'dockerfile-guide.md'), '# Guide\n', 'utf8');

    const stack = collectAndDetectStack(tmp);
    const byRel = new Map(stack.files.map((f) => [f.relPath, f]));

    assert.equal(byRel.get('Dockerfile')?.language, 'ci_container');
    assert.equal(byRel.get('Dockerfile.prod')?.language, 'ci_container');
    assert.equal(byRel.get('dockerfile_parser.py')?.language, 'python');
    assert.equal(byRel.get('dockerfile.ts')?.language, 'typescript');
    assert.notEqual(byRel.get('dockerfile-guide.md')?.language, 'ci_container');
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-520 & AUD-521: run-file-audit.py
// ============================================================================
test('AUD-520 & AUD-521: run-file-audit.py safely parses None/string-false/negative args and passes explicit timeout to subprocess.run', () => {
  const scriptPath = path.join(REPO_ROOT, 'skills', 'deep-stress-auditor', 'scripts', 'run-file-audit.py');
  const pyCheck = [
    'import ast, json, subprocess, sys',
    `src = open(${JSON.stringify(scriptPath)}, 'r', encoding='utf-8').read()`,
    'tree = ast.parse(src)',
    'fn_nodes = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}',
    'ns = {"json": json, "subprocess": subprocess, "LEDGER_SCRIPT": "x.mjs", "target_dir": ".", "ledger_path": "", "ledger_timeout_sec": 7}',
    'for name in ("parse_bool_arg", "parse_int_arg", "run_ledger"):',
    '    exec(compile(ast.Module(body=[fn_nodes[name]], type_ignores=[]), "<test>", "exec"), ns)',
    'assert ns["parse_bool_arg"]("false", True) is False',
    'assert ns["parse_bool_arg"]("0", True) is False',
    'assert ns["parse_bool_arg"]("no", True) is False',
    'assert ns["parse_bool_arg"]("off", True) is False',
    'assert ns["parse_bool_arg"]("", True) is False',
    'assert ns["parse_bool_arg"](None, True) is True',
    'assert ns["parse_bool_arg"]("true", False) is True',
    'assert ns["parse_int_arg"](None, 400, min_val=1) == 400',
    'assert ns["parse_int_arg"]("", 1, min_val=1) == 1',
    'assert ns["parse_int_arg"](-5, 400, min_val=1) == 1',
    'assert ns["parse_int_arg"](0, 1, min_val=1) == 1',
    'assert ns["parse_int_arg"](99, 5, min_val=1, max_val=12) == 12',
    'captured = {}',
    'def fake_run(cmd, **kwargs):',
    '    captured.update(kwargs)',
    '    raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout"))',
    'subprocess.run = fake_run',
    'try:',
    '    ns["run_ledger"]("status")',
    '    raise AssertionError("Expected timeout RuntimeError")',
    'except RuntimeError as e:',
    '    assert "timed out" in str(e).lower()',
    '    assert captured.get("timeout") == 7',
    'print("PY_AUDIT_OK")',
  ].join('\n');

  const out = execFileSync('python', ['-B', '-c', pyCheck], { encoding: 'utf8' });
  assert.match(out, /PY_AUDIT_OK/);
});

// ============================================================================
// AUD-125 & AUD-126: run-stress-audit.mjs
// ============================================================================
test('AUD-125 & AUD-126: evaluateComplexityRatchet validates non-numeric baselines and runStressAudit scales worker timeoutMs', async () => {
  const tmp = makeTmpDir('aud-125-');
  try {
    const baselinePath = path.join(tmp, 'ratchet.json');
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({ version: 1, files: { 'a.mjs': 'bad', 'b.mjs': {} } }),
      'utf8'
    );
    const res = evaluateComplexityRatchet(
      [
        { relPath: 'a.mjs', cyclomaticComplexity: 40 },
        { relPath: 'b.mjs', cyclomaticComplexity: 10 },
      ],
      baselinePath,
      { newFileCeiling: 35 }
    );
    assert.equal(res.ok, false);
    assert.equal(res.findings.filter((f) => f.ruleId === 'INVALID_RATCHET_BASELINE').length, 2);
    assert.equal(res.findings.some((f) => f.ruleId === 'COMPLEXITY_RATCHET_NEW_FILE' && f.file === 'a.mjs'), true);

    // AUD-126: Verify scaled timeoutMs is passed to runCpuBatch in source and audit runs cleanly on 22 files
    const src = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'deep-stress-auditor', 'scripts', 'run-stress-audit.mjs'), 'utf8');
    assert.match(src, /timeoutMs:\s*workerTimeoutMs/);
    const repoDir = path.join(tmp, 'mini');
    fs.mkdirSync(repoDir, { recursive: true });
    for (let i = 0; i < 22; i++) {
      fs.writeFileSync(path.join(repoDir, `m${i}.mjs`), `export const v${i} = ${i};\n`, 'utf8');
    }
    const auditRes = await runStressAudit(repoDir, { shutdownPool: true });
    assert.equal(auditRes.scanned, 22);
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-282, AUD-284, AUD-283: run-webapp-dogfood.mjs
// ============================================================================
test('AUD-282 & AUD-284: dogfood catches empty data-action on div/span, strips >300-char SVG tags, and bounds wrapping label lookup', () => {
  const longPath = 'M0 0 ' + 'L10 10 '.repeat(80);
  const html = [
    '<div data-action="">Click div</div>',
    '<span data-action="  ">Click span</span>',
    `<button id="iconBtn"><svg viewBox="0 0 24 24"><path d="${longPath}"></path></svg></button>`,
    '<label>Username <input type="text" name="user" /></label>',
  ].join('\n');

  const tree = extractCompactInteractiveRefTree(html);
  const emptyActions = tree.issues.filter((i) => i.ruleId === 'empty-data-action');
  assert.equal(emptyActions.length, 2);

  const iconBtn = tree.refs.find((r) => r.id === 'iconBtn');
  assert.ok(iconBtn);
  assert.equal(iconBtn.label, '');
  assert.equal(iconBtn.missingAccessibleName, true);

  const inputRef = tree.refs.find((r) => r.tag === 'input');
  assert.ok(inputRef);
  assert.equal(inputRef.label, 'Username');

  // AUD-284: source uses bounded slice before toLowerCase() rather than cleanHtml.toLowerCase()
  const src = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'deep-stress-auditor', 'scripts', 'run-webapp-dogfood.mjs'), 'utf8');
  assert.equal(src.includes('cleanHtml.toLowerCase()'), false);
});

test('AUD-283: runWebappDogfoodAudit ignores .html subdirs, catches outPath write errors, and CLI reports missing/corrupt --delta', async () => {
  const tmp = makeTmpDir('aud-283-');
  try {
    // Subdirectory ending in .html + real page.html
    fs.mkdirSync(path.join(tmp, 'a-dir.html'), { recursive: true });
    const realPage = path.join(tmp, 'page.html');
    fs.writeFileSync(realPage, '<button>Submit</button>', 'utf8');

    const res = await runWebappDogfoodAudit({ target: tmp, preferAgentBrowser: false });
    assert.equal(res.ok, true);
    assert.equal(res.interactiveCount, 1);

    // outPath pointing to an existing directory returns structured { ok: false, error } instead of throwing
    const dirOut = path.join(tmp, 'out-is-dir');
    fs.mkdirSync(dirOut, { recursive: true });
    const writeErrRes = await runWebappDogfoodAudit({ target: realPage, outPath: dirOut, preferAgentBrowser: false });
    assert.equal(writeErrRes.ok, false);
    assert.match(String(writeErrRes.error || ''), /fs_write_error/i);

    // CLI with missing --delta file fails non-zero and reports invalid-delta-file
    const scriptPath = path.join(REPO_ROOT, 'skills', 'deep-stress-auditor', 'scripts', 'run-webapp-dogfood.mjs');
    let cliExit = 0;
    let cliStdout = '';
    try {
      cliStdout = execFileSync(
        process.execPath,
        [scriptPath, realPage, '--delta', path.join(tmp, 'missing-delta.json'), '--json'],
        { encoding: 'utf8' }
      );
    } catch (err) {
      cliExit = err.status;
      cliStdout = String(err.stdout || '');
    }
    assert.equal(cliExit, 1);
    const parsed = JSON.parse(cliStdout);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.issues.some((i) => i.ruleId === 'invalid-delta-file'));
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-347 & AUD-348: audit-github-publish.mjs
// ============================================================================
test('AUD-347: audit-github-publish handles EISDIR on README.md/CHANGELOG.md/assets/banner.svg gracefully without crashing', () => {
  const tmp = makeTmpDir('aud-347-');
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }), 'utf8');
    fs.mkdirSync(path.join(tmp, 'README.md'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'CHANGELOG.md'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'assets', 'banner.svg'), { recursive: true });

    const parity = checkVersionAndDocsParity(tmp);
    const unreadable = parity.findings.filter((f) => f.ruleId === 'unreadable_file').map((f) => f.file);
    assert.ok(unreadable.includes('README.md'));
    assert.ok(unreadable.includes('CHANGELOG.md'));
    assert.ok(unreadable.includes('assets/banner.svg'));

    const full = auditGithubPublish({ rootDir: tmp, checkRemote: false });
    assert.equal(typeof full.ok, 'boolean');
  } finally {
    rmSafe(tmp);
  }
});

test('AUD-348: scanTextForFingerprints avoids false positives across 8192-char chunk boundaries', () => {
  // Construct a line where MYHOST_KEY and C:\Users\example straddle byte 8192
  const host = 'MYHOST';
  const padHost = 'x'.repeat(8192 - host.length) + `${host}_KEY`;
  const hostFindings = scanTextForFingerprints(padHost, 'bundle.min.js', { currentHostname: host });
  assert.equal(hostFindings.some((f) => f.ruleId === 'machine_hostname'), false);

  const prefixPath = 'C:\\Users\\ex';
  const padPath = 'y'.repeat(8192 - prefixPath.length) + 'C:\\Users\\example\\proj';
  const pathFindings = scanTextForFingerprints(padPath, 'bundle.min.js', { currentUsername: 'realuser' });
  assert.equal(pathFindings.some((f) => f.ruleId === 'abs_home_path'), false);
});

// ============================================================================
// AUD-130 & AUD-131: slice-variable.mjs
// ============================================================================
test('AUD-130 & AUD-131: sliceSourceCode avoids call hijacking pendingScope, ignores aliases/returns in comments, and bounds branch headers', () => {
  const src = [
    'function main(arg) {',
    '  const target = arg;',
    '  logStep(arg)',
    '  if (cond) {',
    '    console.log(target)',
    '  }',
    '  doWork(); // const fake = target',
    '  const unrelated = fake + 1;',
    '  if (ok) foo(target);',
    '  return other; // target',
    '}',
  ].join('\n');

  const res = sliceSourceCode(src, 'target');
  assert.equal(res.ok, true);

  // AUD-130: scope header must be function main(arg) {, NOT logStep(arg)
  const scopes = res.sliceLines.filter((l) => l.role === 'scope');
  assert.ok(scopes.some((s) => s.code.includes('function main(arg)')));
  assert.equal(scopes.some((s) => s.code.includes('logStep')), false);

  // AUD-131: commented `const fake = target` must NOT register `fake` as alias
  assert.equal(res.sliceLines.some((l) => l.code.includes('const unrelated = fake')), false);

  // AUD-131: `if (ok) foo(target);` must be classified as 'use', NOT 'branch'
  const ifBodyHit = res.sliceLines.find((l) => l.code.includes('if (ok) foo(target)'));
  assert.ok(ifBodyHit);
  assert.equal(ifBodyHit.role, 'use');

  // AUD-131: `return other; // target` must NOT even be matched or classified as return
  assert.equal(res.sliceLines.some((l) => l.code.includes('return other')), false);
});

// ============================================================================
// AUD-665, AUD-762, AUD-763, AUD-764: run-rd-harvester.py
// ============================================================================
test('AUD-665, AUD-762, AUD-763, AUD-764: run-rd-harvester.py collects scripts/hooks, normalizes string repo_areas, retries atomic writes, and fails closed in express mode', () => {
  const tmp = makeTmpDir('aud-harvester-');
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'core'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scripts', 'build.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'hooks', 'pre.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'core', 'router.mjs'), 'export {};\n', 'utf8');

    const scriptPath = path.join(REPO_ROOT, 'skills', 'rd-innovation-harvester', 'scripts', 'run-rd-harvester.py');
    const pyCheck = [
      'import ast, datetime, errno, json, os, re, time, uuid',
      'from pathlib import Path',
      `src = open(${JSON.stringify(scriptPath)}, 'r', encoding='utf-8').read()`,
      'tree = ast.parse(src)',
      'ns = {"datetime": datetime, "errno": errno, "json": json, "os": os, "re": re, "time": time, "uuid": uuid, "Path": Path}',
      'needed_assigns = {"DEFAULT_TRACKS", "DEPTH_PROFILES", "SKIP_WALK_DIRS"}',
      'needed_funcs = {"normalize_repo_areas", "normalize_tracks", "read_text_utf8", "extract_non_goals", "collect_repo_manifest", "atomic_write_text", "partition_reality_check_ideas"}',
      'body = []',
      'for node in tree.body:',
      '    if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in needed_assigns for t in node.targets):',
      '        body.append(node)',
      '    elif isinstance(node, ast.FunctionDef) and node.name in needed_funcs:',
      '        body.append(node)',
      'exec(compile(ast.Module(body=body, type_ignores=[]), "<test>", "exec"), ns)',
      // AUD-665 & AUD-762: manifest includes scripts/ and hooks/
      `m = ns["collect_repo_manifest"](${JSON.stringify(tmp)})`,
      'assert "scripts/build.mjs" in m["files"]["scripts"], m["files"]',
      'assert "hooks/pre.mjs" in m["files"]["hooks"], m["files"]',
      'assert "manifest[\\"files\\"][\\"scripts\\"]" in src',
      // AUD-762: normalize_tracks handles string repo_areas without splitting into chars
      'tracks = ns["normalize_tracks"]([{"id": "t1", "repo_areas": "core/, scripts/"}], 3)',
      'assert tracks[0]["repo_areas"] == ["core/", "scripts/"], tracks',
      // AUD-763: atomic_write_text retries transient PermissionError and writes atomically
      `target_file = Path(${JSON.stringify(path.join(tmp, 'out.md'))})`,
      'orig_replace = os.replace',
      'calls = {"n": 0}',
      'def flaky_replace(src_p, dst_p):',
      '    calls["n"] += 1',
      '    assert ".tmp" in str(src_p) and str(os.getpid()) in str(src_p)',
      '    if calls["n"] < 2:',
      '        raise PermissionError(errno.EACCES, "locked")',
      '    return orig_replace(src_p, dst_p)',
      'os.replace = flaky_replace',
      'try:',
      '    ns["atomic_write_text"](target_file, "hello atomic")',
      'finally:',
      '    os.replace = orig_replace',
      'assert calls["n"] == 2',
      'assert target_file.read_text(encoding="utf-8") == "hello atomic"',
      // AUD-764: Phase 4A fails closed in express mode when RealityCheck returns fallback
      'ideas = [{"id": "i1", "title": "Idea 1"}, {"id": "i2", "title": "Idea 2"}]',
      'surv_exp, rej_exp, meta_exp = ns["partition_reality_check_ideas"](ideas, [{"verdicts": [], "_failed": True}], double_critique=False)',
      'assert len(surv_exp) == 0, surv_exp',
      'assert len(rej_exp) == 2 and all(r.get("reality_check_failed") for r in rej_exp), rej_exp',
      'assert meta_exp["failed_chunks"] == 1',
      'surv_deep, rej_deep, _ = ns["partition_reality_check_ideas"](ideas, [{"verdicts": [], "_failed": True}], double_critique=True)',
      'assert len(surv_deep) == 2 and all(s.get("reality_check_failed") for s in surv_deep), surv_deep',
      'print("PY_HARVESTER_OK")',
    ].join('\n');

    const out = execFileSync('python', ['-B', '-c', pyCheck], { encoding: 'utf8' });
    assert.match(out, /PY_HARVESTER_OK/);
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-134, AUD-768, AUD-135: audit-skill.mjs
// ============================================================================
test('AUD-134, AUD-768, AUD-135: audit-skill skips broken sibling SKILL.md without aborting loop and accepts lowercase skill.md path', () => {
  const tmp = makeTmpDir('aud-134-');
  try {
    // Sibling 0: broken directory named SKILL.md (triggers EISDIR if unguarded)
    fs.mkdirSync(path.join(tmp, 'aaa-broken', 'SKILL.md'), { recursive: true });

    // Target skill
    const targetDir = path.join(tmp, 'bbb-target');
    fs.mkdirSync(targetDir, { recursive: true });
    const skillMdText = [
      '---',
      'name: bbb-target',
      'description: Deterministic foo bar baz validator for testing sibling collision handling. Use when validating foo bar baz.',
      '---',
      '',
      '# Target Skill',
      '- Use deterministic checks because guesswork fails.',
    ].join('\n');
    fs.writeFileSync(path.join(targetDir, 'SKILL.md'), skillMdText, 'utf8');

    // Sibling 2: identical description AFTER the broken sibling to prove loop did NOT abort!
    const sib2Dir = path.join(tmp, 'zzz-collider');
    fs.mkdirSync(sib2Dir, { recursive: true });
    fs.writeFileSync(
      path.join(sib2Dir, 'SKILL.md'),
      skillMdText.replace('name: bbb-target', 'name: zzz-collider'),
      'utf8'
    );

    const res = auditSkill('bbb-target', { skillsRoot: tmp });
    assert.equal(res.errorsCount, 0);
    // Because zzz-collider after aaa-broken was STILL scanned, collision is detected!
    assert.ok(
      res.triggerEval.collisions.some((c) => c.slug === 'zzz-collider'),
      `Expected zzz-collider collision after broken sibling, got: ${JSON.stringify(res.triggerEval.collisions)}`
    );

    // AUD-135: direct lowercase skill.md path resolves cleanly on Windows (and case-insensitive check)
    const lowerPath = path.join(targetDir, 'skill.md');
    if (process.platform === 'win32') {
      const lowerRes = auditSkill(lowerPath, { skillsRoot: tmp });
      assert.equal(lowerRes.findings.some((f) => f.id === 'SKILL_NOT_FOUND'), false);
      assert.equal(lowerRes.slug, 'bbb-target');
    } else {
      // On POSIX, verify basename check accepts lowercase skill.md when file exists
      const posixDir = path.join(tmp, 'lower-only');
      fs.mkdirSync(posixDir, { recursive: true });
      fs.writeFileSync(path.join(posixDir, 'skill.md'), skillMdText, 'utf8');
      fs.writeFileSync(path.join(posixDir, 'SKILL.md'), skillMdText, 'utf8');
      const lowerRes = auditSkill(path.join(posixDir, 'skill.md'), { skillsRoot: tmp });
      assert.equal(lowerRes.findings.some((f) => f.id === 'SKILL_NOT_FOUND'), false);
    }
  } finally {
    rmSafe(tmp);
  }
});

// ============================================================================
// AUD-296, AUD-294, AUD-297, AUD-298, AUD-295: eval-skill-benchmark.mjs
// ============================================================================
test('AUD-296, AUD-294, AUD-297, AUD-298, AUD-295: eval-skill-benchmark handles FS errors, blocks ReDoS, fixes invalid json, ignores whitespace timing, and exits 1 on CLI failure', () => {
  const tmp = makeTmpDir('aud-294-298-');
  try {
    // AUD-296: initSkillEvalsTemplate returns { ok: false, error } when `evals` is a regular file
    const badSkillDir = path.join(tmp, 'bad-skill');
    fs.mkdirSync(badSkillDir, { recursive: true });
    fs.writeFileSync(path.join(badSkillDir, 'evals'), 'blocking file', 'utf8');
    const initRes = initSkillEvalsTemplate(badSkillDir);
    assert.equal(initRes.ok, false);
    assert.ok(initRes.error);

    // AUD-294: ReDoS pattern is rejected immediately without stalling
    const outputsDir = path.join(tmp, 'outputs');
    fs.mkdirSync(outputsDir, { recursive: true });
    fs.writeFileSync(path.join(outputsDir, 'log.txt'), 'a'.repeat(50000) + '! handle invalid json gracefully', 'utf8');
    const t0 = performance.now();
    const graded = gradeOutputsAgainstAssertions(outputsDir, [
      'regex:(a+)+$',
      'handle invalid json gracefully',
    ]);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 500, `ReDoS check took too long: ${elapsed}ms`);
    assert.equal(graded.assertion_results[0].passed, false);
    assert.match(graded.assertion_results[0].evidence, /ReDoS|unsafe/i);

    // AUD-297: "handle invalid json gracefully" uses keyword matching (not .json validator) and passes on plain text
    assert.equal(graded.assertion_results[1].passed, true);
    assert.match(graded.assertion_results[1].evidence, /key terms/i);

    // AUD-298: whitespace strings and empty arrays in timing.json are treated as null (not 0)
    const iterDir = path.join(tmp, 'iteration-1');
    const wDir = path.join(iterDir, 'case-1', 'with_skill');
    const bDir = path.join(iterDir, 'case-1', 'without_skill');
    fs.mkdirSync(wDir, { recursive: true });
    fs.mkdirSync(bDir, { recursive: true });
    fs.writeFileSync(path.join(wDir, 'grading.json'), JSON.stringify({ assertion_results: [{ passed: true }] }), 'utf8');
    fs.writeFileSync(path.join(bDir, 'grading.json'), JSON.stringify({ assertion_results: [{ passed: true }] }), 'utf8');
    fs.writeFileSync(path.join(wDir, 'timing.json'), JSON.stringify({ total_tokens: '   ', duration_ms: [] }), 'utf8');
    fs.writeFileSync(path.join(bDir, 'timing.json'), JSON.stringify({ total_tokens: 1000, duration_ms: 500 }), 'utf8');

    const agg = aggregateEvalIteration(iterDir, { writeBenchmark: true });
    assert.equal(agg.ok, true);
    // Because with_skill tokens/duration are null (not 0), paired token/duration sums MUST NOT include 0 vs 1000 (-100% skew)
    assert.equal(agg.with_skill_total_tokens, 0);
    assert.equal(agg.baseline_total_tokens, 0);
    assert.equal(agg.token_delta_pct, 0);
    assert.equal(agg.duration_delta_pct, 0);

    // AUD-295: CLI exits with status 1 when --aggregate or --init returns { ok: false }
    const scriptPath = path.join(REPO_ROOT, 'skills', 'skill-architect', 'scripts', 'eval-skill-benchmark.mjs');
    let exitCode = 0;
    let out = '';
    try {
      out = execFileSync(process.execPath, [scriptPath, '--aggregate', path.join(tmp, 'no-such-iter')], { encoding: 'utf8' });
    } catch (err) {
      exitCode = err.status;
      out = String(err.stdout || '');
    }
    assert.equal(exitCode, 1);
    assert.equal(JSON.parse(out).ok, false);
  } finally {
    rmSafe(tmp);
  }
});
