/**
 * @file wave-07-skills-p2-regressions.test.mjs
 * @description Regression tests for Autonomous Fix Wave wave-07-skills:
 *   AUD-692, AUD-693, AUD-694, AUD-695 (deslop-lint.mjs)
 *   AUD-752, AUD-753 (sandbox-fuzzer.mjs)
 *   AUD-898, AUD-899, AUD-900 (report-formatter.mjs)
 *   AUD-1091, AUD-1092, AUD-1093 (fuzz-worker.mjs)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { runDeslopLint } from '../skills/deep-stress-auditor/scripts/lib/deslop-lint.mjs';
import { buildAuditReport, formatCliMarkdownReport } from '../skills/deep-stress-auditor/scripts/lib/report-formatter.mjs';
import { runSandboxedPropertyFuzz } from '../skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs';

registerSuiteLifecycle(test);

function writeFixture(dir, relPath, content) {
  const abs = path.resolve(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

// ============================================================================
// deslop-lint.mjs: AUD-692, AUD-693, AUD-694, AUD-695
// ============================================================================

test('AUD-692: deslop JS/TS lexer handles regex literals with backticks/block-comment chars and nested template ${...}', () => {
  const dir = makeTempDir('wave07-aud692-');
  const sevenExports = Array.from({ length: 7 }, (_, i) => `export function fn${i + 1}(x) { return x + ${i + 1}; }`).join('\n');

  const regexBacktickFile = writeFixture(
    dir,
    'src/regexBacktick.mjs',
    `const quoteRe = /[\`'"]/g;\n${sevenExports}\n`
  );
  const regexBlockCommentFile = writeFixture(
    dir,
    'src/regexBlock.mjs',
    `const stripSlashStar = /[^/*]+/g;\nconst slashOrStar = /[/*]/;\n${sevenExports}\n`
  );
  const nestedTplFile = writeFixture(
    dir,
    'src/nestedTpl.mjs',
    [
      'const sample = `tick=${s.includes(\'`\') || s.replace(/[`]/g, \'\')}\\n',
      'export function fakeInsideTemplate() { return 0; }',
      '`;',
      'const ratio = a / b / c;',
      sevenExports,
    ].join('\n')
  );

  const res = runDeslopLint({
    fileResults: [
      { file: regexBacktickFile, relPath: 'src/regexBacktick.mjs', language: 'javascript', linesCount: 10 },
      { file: regexBlockCommentFile, relPath: 'src/regexBlock.mjs', language: 'javascript', linesCount: 12 },
      { file: nestedTplFile, relPath: 'src/nestedTpl.mjs', language: 'javascript', linesCount: 15 },
    ],
  });

  const shallowByFile = new Map(
    res.findings
      .filter((f) => f.ruleId === 'DESLOP_SHALLOW_MODULE')
      .map((f) => [f.file, f])
  );

  assert.ok(shallowByFile.has('src/regexBacktick.mjs'), 'regex containing backtick must not swallow subsequent exports');
  assert.ok(shallowByFile.has('src/regexBlock.mjs'), 'regex class containing /* must not open block comment');
  assert.ok(shallowByFile.has('src/nestedTpl.mjs'), 'template ${...} with backtick string must not invert string/code polarity');
  assert.equal(shallowByFile.get('src/nestedTpl.mjs').evidence, 'exported=7, internal=0, total=7');
});

test('AUD-693: TypeScript function overloads are deduplicated by unique symbol name', () => {
  const dir = makeTempDir('wave07-aud693-');
  const overloadedDeepFile = writeFixture(
    dir,
    'src/overloadedDeep.ts',
    [
      'export function parseA(x: string): string;',
      'export function parseA(x: number): number;',
      'export function parseA(x: string | number): string | number { return h1(x); }',
      'export function parseB(x: string): string;',
      'export function parseB(x: number): number;',
      'export function parseB(x: string | number): string | number { return h2(x); }',
      'export function parseC(x: string): string;',
      'export function parseC(x: number): number;',
      'export function parseC(x: string | number): string | number { return h3(h4(x)); }',
      'function h1(v: unknown) { return v; }',
      'function h2(v: unknown) { return v; }',
      'function h3(v: unknown) { return v; }',
      'function h4(v: unknown) { return v; }',
    ].join('\n')
  );

  const overloadedPlusBottomFile = writeFixture(
    dir,
    'src/overloadedBottom.ts',
    [
      'export function pub1(x: string): string;',
      'export function pub1(x: number): number;',
      'export function pub1(x: string | number) { return x; }',
      'export function pub2(x: string): string;',
      'export function pub2(x: number): number;',
      'export function pub2(x: string | number) { return x; }',
      'function b1() { return 1; }',
      'function b2() { return 2; }',
      'function b3() { return 3; }',
      'function b4() { return 4; }',
      'function b5() { return 5; }',
      'export { b1, b2, b3, b4, b5 };',
    ].join('\n')
  );

  const res = runDeslopLint({
    fileResults: [
      { file: overloadedDeepFile, relPath: 'src/overloadedDeep.ts', language: 'typescript', linesCount: 20 },
      { file: overloadedPlusBottomFile, relPath: 'src/overloadedBottom.ts', language: 'typescript', linesCount: 20 },
    ],
  });

  const shallowFiles = res.findings.filter((f) => f.ruleId === 'DESLOP_SHALLOW_MODULE');
  assert.equal(
    shallowFiles.some((f) => f.file === 'src/overloadedDeep.ts'),
    false,
    '3 unique exported overloaded functions + 4 internal helpers must not trigger DESLOP_SHALLOW_MODULE'
  );

  const bottomFinding = shallowFiles.find((f) => f.file === 'src/overloadedBottom.ts');
  assert.ok(bottomFinding, '2 overloaded inline exports + 5 bottom exports = 7 unique exports must trigger DESLOP_SHALLOW_MODULE');
  assert.equal(bottomFinding.evidence, 'exported=7, internal=0, total=7');
});

test('AUD-694: UTF-8 BOM is stripped so line-1 declarations are counted by deslop-lint', () => {
  const dir = makeTempDir('wave07-aud694-');
  const bomContent = '\uFEFF' + Array.from({ length: 7 }, (_, i) => `export function f${i + 1}(v) { return v + ${i}; }`).join('\n');
  const bomFile = writeFixture(dir, 'src/bomModule.mjs', bomContent);

  const res = runDeslopLint({
    fileResults: [
      { file: bomFile, relPath: 'src/bomModule.mjs', language: 'javascript', linesCount: 7 },
    ],
  });

  const shallow = res.findings.find((f) => f.ruleId === 'DESLOP_SHALLOW_MODULE' && f.file === 'src/bomModule.mjs');
  assert.ok(shallow, 'BOM-prefixed 7-export module must be detected as DESLOP_SHALLOW_MODULE');
  assert.equal(shallow.evidence, 'exported=7, internal=0, total=7');
});

test('AUD-695 (guard check): Windows backslash paths in adjMap are normalized before posix.basename in tangle evidence', () => {
  const adjMap = new Map([
    ['kernel\\tasks.mjs', ['kernel\\timers\\clock.mjs']],
    ['kernel\\timers\\clock.mjs', ['kernel\\tasks.mjs']],
  ]);

  const res = runDeslopLint({
    fileResults: [
      { relPath: 'kernel\\tasks.mjs', language: 'javascript', linesCount: 20 },
      { relPath: 'kernel\\timers\\clock.mjs', language: 'javascript', linesCount: 20 },
    ],
    adjMap,
  });

  const tangle = res.findings.find((f) => f.ruleId === 'DESLOP_TANGLE');
  assert.ok(tangle, 'Expected DESLOP_TANGLE finding');
  assert.equal(tangle.evidence.includes('\\'), false, `Backslash path leaked into tangle evidence: ${tangle.evidence}`);
  assert.equal(tangle.evidence, 'tasks.mjs->clock.mjs | clock.mjs->tasks.mjs');
});

// ============================================================================
// report-formatter.mjs: AUD-898, AUD-899, AUD-900
// ============================================================================

test('AUD-899: prototype property severity names and invalid/zero confidence or line values are normalized safely', () => {
  const report = buildAuditReport({
    rawFindings: [
      { ruleId: 'R_PROTO_1', severity: 'toString', confidence: 0, line: 0, file: 'src/a.js', message: 'proto sev 1' },
      { ruleId: 'R_PROTO_2', severity: 'constructor', confidence: 'not-a-number', line: -4, file: 'src/a.js', message: 'proto sev 2' },
      { ruleId: 'R_FLOAT_LINE', severity: 'HIGH', confidence: Number.NaN, line: 12.8, file: 'src/a.js', message: 'float line' },
      { ruleId: 'R_INF_CONF', severity: 'MEDIUM', confidence: Number.POSITIVE_INFINITY, line: 'bad', file: 'src/a.js', message: 'inf conf' },
    ],
  });

  assert.equal(typeof report.summary.toString, 'function', 'summary.toString must not be corrupted');
  assert.equal(report.summary.CRITICAL + report.summary.HIGH + report.summary.MEDIUM + report.summary.INFO, report.summary.total);
  assert.equal(report.summary.INFO, 2);
  assert.equal(report.summary.HIGH, 1);
  assert.equal(report.summary.MEDIUM, 1);

  const byRule = new Map(report.findings.map((f) => [f.ruleId, f]));
  assert.equal(byRule.get('R_PROTO_1').severity, 'INFO');
  assert.equal(byRule.get('R_PROTO_1').confidence, 0, 'explicit 0 confidence must be preserved');
  assert.equal(byRule.get('R_PROTO_1').line, 1);
  assert.equal(byRule.get('R_PROTO_2').severity, 'INFO');
  assert.equal(byRule.get('R_PROTO_2').confidence, 0.8);
  assert.equal(byRule.get('R_PROTO_2').line, 1);
  assert.equal(byRule.get('R_FLOAT_LINE').confidence, 0.8);
  assert.equal(byRule.get('R_FLOAT_LINE').line, 12);
  assert.equal(byRule.get('R_INF_CONF').confidence, 0.8);
  assert.equal(byRule.get('R_INF_CONF').line, 1);
});

test('AUD-898: findings with equal severity and confidence sort by file path then numeric line number', () => {
  const report = buildAuditReport({
    maxOutputFindings: 4,
    rawFindings: [
      { ruleId: 'R1', severity: 'MEDIUM', confidence: 0.9, file: 'src/a.js', line: 100, message: 'L100' },
      { ruleId: 'R1', severity: 'MEDIUM', confidence: 0.9, file: 'src/a.js', line: 2, message: 'L2' },
      { ruleId: 'R1', severity: 'MEDIUM', confidence: 0.9, file: 'src/a.js', line: 20, message: 'L20' },
      { ruleId: 'R1', severity: 'MEDIUM', confidence: 0.9, file: 'src/a.js', line: 10, message: 'L10' },
      { ruleId: 'R1', severity: 'MEDIUM', confidence: 0.9, file: 'src', line: 1, message: 'dir finding' },
    ],
  });

  assert.deepEqual(
    report.findings.map((f) => `${f.file}:${f.line}`),
    ['src:1', 'src/a.js:2', 'src/a.js:10', 'src/a.js:20']
  );
  assert.equal(report.truncatedCount, 1);
});

test('AUD-900: maxOutputFindings clamping, truncation notice at cap 0, and null-safe formatCliMarkdownReport', () => {
  const manyFindings = Array.from({ length: 90 }, (_, i) => ({
    ruleId: `R_${i}`,
    severity: 'HIGH',
    confidence: 0.9,
    file: 'src/app.js',
    line: i + 1,
    message: `Issue ${i + 1}`,
  }));

  const cappedZero = buildAuditReport({ rawFindings: manyFindings.slice(0, 3), maxOutputFindings: 0 });
  assert.equal(cappedZero.status, 'FAILED');
  assert.equal(cappedZero.findings.length, 0);
  assert.equal(cappedZero.truncatedCount, 3);

  const mdZero = formatCliMarkdownReport(cappedZero);
  assert.equal(mdZero.includes('No issues detected.'), false, 'Must not print No issues detected when findings were truncated to 0');
  assert.ok(mdZero.includes('3 findings omitted'), `Expected truncation notice in markdown, got:\n${mdZero}`);

  const negativeCap = buildAuditReport({ rawFindings: manyFindings, maxOutputFindings: -1 });
  assert.equal(negativeCap.findings.length, 80, 'Negative maxOutputFindings must fall back to default cap 80');
  assert.equal(negativeCap.truncatedCount, 10);

  const nanCap = buildAuditReport({ rawFindings: manyFindings, maxOutputFindings: Number.NaN });
  assert.equal(nanCap.findings.length, 80, 'NaN maxOutputFindings must fall back to default cap 80');

  assert.doesNotThrow(() => formatCliMarkdownReport(null));
  assert.doesNotThrow(() => formatCliMarkdownReport(undefined));
  assert.doesNotThrow(() => formatCliMarkdownReport({}));
  assert.ok(formatCliMarkdownReport(null).includes('No issues detected.'));
});

// ============================================================================
// sandbox-fuzzer.mjs & fuzz-worker.mjs: AUD-752, AUD-753, AUD-1091, AUD-1092, AUD-1093
// ============================================================================

test('AUD-753: Phase B ddmin minimizes 17-24 char single-line failing payloads such as path_traversal', async () => {
  const dir = makeTempDir('wave07-aud753-');
  const modFile = writeFixture(
    dir,
    'src/pathCrash.mjs',
    [
      'export function inspectRelPath(s) {',
      '  if (typeof s !== "string") return "";',
      '  if (s.includes("..")) {',
      '    const boom = null;',
      '    return boom.prop;',
      '  }',
      '  return s.trim();',
      '}',
    ].join('\n')
  );

  const findings = await runSandboxedPropertyFuzz([
    {
      file: modFile,
      relPath: 'src/pathCrash.mjs',
      syntaxOk: true,
      fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['inspectRelPath'] },
    },
  ], { totalTimeoutMs: 10000 });

  const hit = findings.find((f) => f.ruleId === 'FUZZ_UNHANDLED_TYPE_ERROR' && f.file === 'src/pathCrash.mjs');
  assert.ok(hit, `Expected FUZZ_UNHANDLED_TYPE_ERROR, got: ${JSON.stringify(findings)}`);
  assert.ok(
    hit.evidence.includes('ddmin: 22B -> '),
    `Expected path_traversal (22B) to be minimized by Phase B ddmin, got: ${hit.evidence}`
  );
});

test('AUD-752: minimizeFailingStringPayload caps worker RPC timeout to remaining maxDurationMs budget', async () => {
  const dir = makeTempDir('wave07-aud752-');
  const modFile = writeFixture(
    dir,
    'src/slowDdmin.mjs',
    [
      'export function parseBulk(s) {',
      '  if (typeof s !== "string") return 0;',
      '  if (s.includes("line_safe_0")) {',
      '    if (s.length > 40000) throw new RangeError("too big");',
      '    const until = performance.now() + 2000;',
      '    while (performance.now() < until) {}',
      '    return 1;',
      '  }',
      '  return s.length;',
      '}',
    ].join('\n')
  );

  // Pre-warm isolated fuzz worker thread so 2-core CI cold-boot latency does not consume the 350ms ddmin budget
  const warmFile = writeFixture(dir, 'src/warmNoop.mjs', 'export function noop(s) { return typeof s === "string" ? s.length : 0; }\n');
  await runSandboxedPropertyFuzz([
    {
      file: warmFile,
      relPath: 'src/warmNoop.mjs',
      syntaxOk: true,
      fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['noop'] },
    },
  ], { totalTimeoutMs: 5000 });

  const totalTimeoutMs = 350;
  const t0 = performance.now();
  const findings = await runSandboxedPropertyFuzz([
    {
      file: modFile,
      relPath: 'src/slowDdmin.mjs',
      syntaxOk: true,
      fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['parseBulk'] },
    },
  ], { totalTimeoutMs });
  const elapsedMs = performance.now() - t0;

  const hit = findings.find((f) => f.ruleId === 'FUZZ_RANGE_OR_STACK' && f.file === 'src/slowDdmin.mjs');
  assert.ok(hit, `Expected FUZZ_RANGE_OR_STACK finding, got: ${JSON.stringify(findings)}`);
  // Before fix: hardcoded 500ms RPC timeout after ~120-200ms startup overshoots totalTimeoutMs by >300-500ms.
  // Allow modest process/terminate jitter, while still failing if a full unclipped 500ms+ RPC ran past budget.
  assert.ok(
    elapsedMs < totalTimeoutMs + 300,
    `Expected bounded ddmin timeout near ${totalTimeoutMs}ms, took ${Math.round(elapsedMs)}ms`
  );
});

test('AUD-1093: fuzz-worker preserves fs.realpathSync.native and returns stub ChildProcess from exec/execFile', async () => {
  const dir = makeTempDir('wave07-aud1093-');
  const modFile = writeFixture(
    dir,
    'src/nativeAndExec.mjs',
    [
      'import childProcess from "node:child_process";',
      'import fs from "node:fs";',
      'import { fileURLToPath } from "node:url";',
      'const selfPath = fileURLToPath(import.meta.url);',
      'export function readCanonicalPath(input) {',
      '  if (typeof input !== "string") return "";',
      '  try {',
      '    return fs.realpathSync.native(selfPath);',
      '  } catch {',
      '    return "";',
      '  }',
      '}',
      'export function runToolWithStdin(input) {',
      '  if (typeof input !== "string") return Promise.resolve("skip");',
      '  return new Promise((resolve) => {',
      '    const child = childProcess.execFile("node", ["-v"], (err) => {',
      '      resolve(err ? "blocked" : "ok");',
      '    });',
      '    child.stdin.end(input);',
      '    child.unref();',
      '  });',
      '}',
    ].join('\n')
  );

  const findings = await runSandboxedPropertyFuzz([
    {
      file: modFile,
      relPath: 'src/nativeAndExec.mjs',
      syntaxOk: true,
      fuzzMeta: {
        safeToImportInSandbox: true,
        fuzzCandidates: ['readCanonicalPath', 'runToolWithStdin'],
      },
    },
  ], { totalTimeoutMs: 10000 });

  assert.deepEqual(
    findings,
    [],
    `Sandbox shims must not produce false-positive TypeErrors, got: ${JSON.stringify(findings)}`
  );
});

test('AUD-1091: heap-leak benchmark allocates fresh object per iteration and avoids false positive on input mutation', async () => {
  const dir = makeTempDir('wave07-aud1091-');
  const modFile = writeFixture(
    dir,
    'src/mutatesInput.mjs',
    [
      'export function enrichInputObj(obj) {',
      '  if (!obj || typeof obj !== "object") {',
      '    throw new Error("object required");',
      '  }',
      '  if (!Array.isArray(obj.chunks)) obj.chunks = [];',
      '  obj.chunks.push(new Array(25000).fill(obj.chunks.length + 1));',
      '  return obj.chunks.length;',
      '}',
    ].join('\n')
  );

  const findings = await runSandboxedPropertyFuzz([
    {
      file: modFile,
      relPath: 'src/mutatesInput.mjs',
      syntaxOk: true,
      fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['enrichInputObj'] },
    },
  ], { totalTimeoutMs: 10000 });

  const heapLeak = findings.find((f) => f.ruleId === 'FUZZ_HEAP_LEAK');
  assert.equal(
    heapLeak,
    undefined,
    `In-place input object mutation must not be misreported as HEAP_LEAK: ${JSON.stringify(heapLeak)}`
  );
});

test('AUD-1092: testSinglePayload enforces expectedKind during ddmin so unrelated TypeError does not corrupt RANGE_OR_STACK reproducer', async () => {
  const dir = makeTempDir('wave07-aud1092-');
  const modFile = writeFixture(
    dir,
    'src/kindMismatch.mjs',
    [
      'export function strictObjectHandler(input) {',
      '  if (input && typeof input === "object") return Object.keys(input).length;',
      '  if (typeof input === "string") {',
      '    if (input.length > 20000) throw new RangeError("string too large");',
      '    const missing = undefined;',
      '    return missing.fail;',
      '  }',
      '  return 0;',
      '}',
    ].join('\n')
  );

  const findings = await runSandboxedPropertyFuzz([
    {
      file: modFile,
      relPath: 'src/kindMismatch.mjs',
      syntaxOk: true,
      fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['strictObjectHandler'] },
    },
  ], { totalTimeoutMs: 10000 });

  const rangeFinding = findings.find((f) => f.ruleId === 'FUZZ_RANGE_OR_STACK' && f.file === 'src/kindMismatch.mjs');
  assert.ok(rangeFinding, `Expected FUZZ_RANGE_OR_STACK finding, got: ${JSON.stringify(findings)}`);
  const shrunkMatch = /ddmin:\s+\d+B\s*->\s*(\d+)B/.exec(rangeFinding.evidence);
  if (shrunkMatch) {
    assert.ok(
      Number(shrunkMatch[1]) > 20000,
      `ddmin must not accept a short-string TypeError as a RANGE_OR_STACK reproducer: ${rangeFinding.evidence}`
    );
  } else {
    assert.equal(rangeFinding.evidence, 'payload=long_50kb_str');
  }
});
