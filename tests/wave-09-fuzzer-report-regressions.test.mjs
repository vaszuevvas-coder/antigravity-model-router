import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { buildAuditReport } from '../skills/deep-stress-auditor/scripts/lib/report-formatter.mjs';
import { runSandboxedPropertyFuzz } from '../skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs';

registerSuiteLifecycle(test);

// =============================================================================
// AUD-750: Clipped global totalTimeoutMs must not emit false CRITICAL FUZZ_WORKER_TIMEOUT
// =============================================================================
test('AUD-750: clipped global totalTimeoutMs on healthy modules does not emit false-positive FUZZ_WORKER_TIMEOUT', async () => {
  const tmpDir = makeTempDir('wave09-aud750-clipped-');
  const mod1Path = path.join(tmpDir, 'healthy-first.mjs');
  const mod2Path = path.join(tmpDir, 'healthy-second.mjs');

  // Healthy modules that finish well within fuzz-worker's 1600ms cap (and << 4000ms hang limit),
  // but whose combined time exceeds a tight totalTimeoutMs budget.
  fs.writeFileSync(
    mod1Path,
    [
      'export function workFirst(x) {',
      '  const end = Date.now() + 25;',
      '  while (Date.now() < end) {}',
      '  return typeof x === "string" ? x.length : 0;',
      '}',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    mod2Path,
    [
      'export function workSecond(x) {',
      '  const end = Date.now() + 35;',
      '  while (Date.now() < end) {}',
      '  return typeof x === "string" ? x.length : 0;',
      '}',
    ].join('\n'),
    'utf8'
  );

  // Tight totalTimeoutMs ensures module 2 either gets a clipped callTimeoutMs (<4000ms)
  // that expires mid-run or is skipped due to insufficient remaining budget.
  const findings = await runSandboxedPropertyFuzz(
    [
      {
        relPath: 'healthy-first.mjs',
        file: mod1Path,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['workFirst'] },
      },
      {
        relPath: 'healthy-second.mjs',
        file: mod2Path,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['workSecond'] },
      },
    ],
    { totalTimeoutMs: 450 }
  );

  const timeoutFindings = findings.filter((f) => f.ruleId === 'FUZZ_WORKER_TIMEOUT');
  assert.equal(
    timeoutFindings.length,
    0,
    `Clipped global timeout must never emit false FUZZ_WORKER_TIMEOUT: ${JSON.stringify(timeoutFindings)}`
  );

  // Also test a single healthy module whose callTimeoutMs is clipped directly to ~200ms (<4000ms)
  const singleFindings = await runSandboxedPropertyFuzz(
    [
      {
        relPath: 'healthy-second.mjs',
        file: mod2Path,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['workSecond'] },
      },
    ],
    { totalTimeoutMs: 200 }
  );
  assert.equal(
    singleFindings.filter((f) => f.ruleId === 'FUZZ_WORKER_TIMEOUT').length,
    0,
    `Single module clipped below 4000ms must not emit false FUZZ_WORKER_TIMEOUT: ${JSON.stringify(singleFindings)}`
  );
});

test('AUD-750: genuine >4000ms infinite loop still emits CRITICAL FUZZ_WORKER_TIMEOUT when full per-module budget is available', async () => {
  const tmpDir = makeTempDir('wave09-aud750-hang-');
  const hangModPath = path.join(tmpDir, 'infinite-loop.mjs');
  fs.writeFileSync(
    hangModPath,
    [
      'export function spinForever(x) {',
      '  if (typeof x === "string" && x.length > 50) {',
      '    while (true) {}',
      '  }',
      '  return 1;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const findings = await runSandboxedPropertyFuzz(
    [
      {
        relPath: 'infinite-loop.mjs',
        file: hangModPath,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['spinForever'] },
      },
    ],
    { totalTimeoutMs: 10000 }
  );

  const timeoutFinding = findings.find((f) => f.ruleId === 'FUZZ_WORKER_TIMEOUT');
  assert.ok(timeoutFinding, `Expected real >4000ms infinite loop to emit FUZZ_WORKER_TIMEOUT, got: ${JSON.stringify(findings)}`);
  assert.equal(timeoutFinding.severity, 'CRITICAL');
  assert.equal(timeoutFinding.cwe, 'CWE-835');
  assert.equal(timeoutFinding.file, 'infinite-loop.mjs');
});

// =============================================================================
// AUD-751: Budget exhaustion during ddmin must not drop remaining already-detected issues
// =============================================================================
test('AUD-751: exhausting totalTimeoutMs during ddmin of issue[0] still emits all already-detected issues from the module', async () => {
  const tmpDir = makeTempDir('wave09-aud751-multi-');
  const mod1Path = path.join(tmpDir, 'multi-vuln.mjs');
  const mod2Path = path.join(tmpDir, 'should-not-run.mjs');

  // Module 1 exports 3 vulnerable functions:
  // - f1 crashes on long_50kb_str (4000 lines containing 'line_safe_0') with an 80ms delay so ddmin consumes totalTimeoutMs
  // - f2 causes CRITICAL PROTOTYPE_POLLUTION
  // - f3 crashes with RangeError on long_50kb_str
  // Small >=6ms baseline delay skips fuzz-worker's 200-step GC micro-benchmark so fuzzModule completes fast & deterministically.
  fs.writeFileSync(
    mod1Path,
    [
      'function tinyWork(ms) { const end = Date.now() + ms; while (Date.now() < end) {} }',
      'export function f1(x) {',
      '  if (x === "benign_sample_input") { tinyWork(6); return 1; }',
      '  if (typeof x === "string" && x.includes("line_safe_0")) {',
      '    tinyWork(80);',
      '    return null.boom;',
      '  }',
      '  return 1;',
      '}',
      'export function f2(obj) {',
      '  if (obj === "benign_sample_input") { tinyWork(6); return true; }',
      '  if (obj && typeof obj === "object" && "__proto__" in obj) {',
      '    Object.assign(Object.prototype, obj.__proto__);',
      '  }',
      '  return true;',
      '}',
      'export function f3(x) {',
      '  if (x === "benign_sample_input") { tinyWork(6); return 1; }',
      '  if (typeof x === "string" && x.includes("line_safe_0")) {',
      '    throw new RangeError("f3 overflow on long string");',
      '  }',
      '  return 1;',
      '}',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    mod2Path,
    [
      'export function laterFn(x) {',
      '  if (typeof x === "string" && x.length > 20) throw new RangeError("mod2 crash");',
      '  return 1;',
      '}',
    ].join('\n'),
    'utf8'
  );

  // Give enough budget for fuzzModule(mod1) to finish (~200-350ms including worker boot),
  // then expire during f1's multi-line ddmin (~80ms per step over 4000 lines). All 3 issues from mod1 MUST be emitted!
  const t0 = performance.now();
  const findings = await runSandboxedPropertyFuzz(
    [
      {
        relPath: 'multi-vuln.mjs',
        file: mod1Path,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['f1', 'f2', 'f3'] },
      },
      {
        relPath: 'should-not-run.mjs',
        file: mod2Path,
        syntaxOk: true,
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['laterFn'] },
      },
    ],
    { totalTimeoutMs: 900 }
  );
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 4500, `Expected bounded execution, took ${Math.round(elapsed)}ms`);
  assert.equal(
    findings.some((f) => f.ruleId === 'FUZZ_WORKER_TIMEOUT'),
    false,
    `Must not emit false FUZZ_WORKER_TIMEOUT: ${JSON.stringify(findings)}`
  );

  const mod1Findings = findings.filter((f) => f.file === 'multi-vuln.mjs');
  assert.ok(
    mod1Findings.some((f) => f.ruleId === 'FUZZ_UNHANDLED_TYPE_ERROR' && /f1\(\)/.test(f.message)),
    `Expected f1 finding, got: ${JSON.stringify(mod1Findings)}`
  );
  assert.ok(
    mod1Findings.some((f) => f.ruleId === 'FUZZ_PROTOTYPE_POLLUTION' && f.severity === 'CRITICAL' && /f2\(\)/.test(f.message)),
    `Expected f2 CRITICAL PROTOTYPE_POLLUTION finding to NOT be dropped, got: ${JSON.stringify(mod1Findings)}`
  );
  assert.ok(
    mod1Findings.some((f) => f.ruleId === 'FUZZ_RANGE_OR_STACK' && /f3\(\)/.test(f.message)),
    `Expected f3 RANGE_OR_STACK finding to NOT be dropped, got: ${JSON.stringify(mod1Findings)}`
  );
  assert.equal(
    findings.some((f) => f.file === 'should-not-run.mjs'),
    false,
    `Outer candidate loop must stop after budget exhaustion, got: ${JSON.stringify(findings)}`
  );
});

// =============================================================================
// AUD-897: report-formatter dedup preserves distinct messages, enforces severity/confidence precedence, and hashes sliced fields
// =============================================================================
test('AUD-897: buildAuditReport preserves distinct findings sharing (file, line, ruleId, evidence) with different messages', () => {
  const report = buildAuditReport({
    targetDir: '/repo',
    scannedFiles: 5,
    failOn: 'high',
    rawFindings: [
      // Two fuzz crashes in same module on same payload differing only in message
      {
        tier: 'T6',
        ruleId: 'FUZZ_UNHANDLED_TYPE_ERROR',
        severity: 'HIGH',
        cwe: 'CWE-20',
        confidence: 0.93,
        file: 'src/mod.mjs',
        line: 1,
        message: "f1() crashed with unhandled TypeError on 'long_50kb_str': Cannot read properties of null",
        evidence: 'payload=long_50kb_str',
      },
      {
        tier: 'T6',
        ruleId: 'FUZZ_UNHANDLED_TYPE_ERROR',
        severity: 'HIGH',
        cwe: 'CWE-20',
        confidence: 0.93,
        file: 'src/mod.mjs',
        line: 1,
        message: "f2() crashed with unhandled TypeError on 'long_50kb_str': Cannot read properties of undefined",
        evidence: 'payload=long_50kb_str',
      },
      // Two native runner timeouts sharing ('.', 1, 'NATIVE_RUNNER_INCOMPLETE', 'timedOut')
      {
        tier: 'T1',
        ruleId: 'NATIVE_RUNNER_INCOMPLETE',
        severity: 'MEDIUM',
        cwe: 'CWE-1006',
        confidence: 0.9,
        file: '.',
        line: 1,
        message: 'Native tool tsc timed out before completing',
        evidence: 'timedOut',
      },
      {
        tier: 'T1',
        ruleId: 'NATIVE_RUNNER_INCOMPLETE',
        severity: 'MEDIUM',
        cwe: 'CWE-1006',
        confidence: 0.9,
        file: '.',
        line: 1,
        message: 'Native tool ruff timed out before completing',
        evidence: 'timedOut',
      },
      // Two BIOME_ERROR findings sharing hardcoded line:1 and category evidence
      {
        tier: 'T1',
        ruleId: 'BIOME_ERROR',
        severity: 'HIGH',
        cwe: 'CWE-1006',
        confidence: 0.9,
        file: 'src/app.ts',
        line: 1,
        message: 'Unused variable alpha',
        evidence: 'lint/correctness/noUnusedVariables',
      },
      {
        tier: 'T1',
        ruleId: 'BIOME_ERROR',
        severity: 'HIGH',
        cwe: 'CWE-1006',
        confidence: 0.9,
        file: 'src/app.ts',
        line: 1,
        message: 'Unused variable beta',
        evidence: 'lint/correctness/noUnusedVariables',
      },
      // Delimiter collision guard ('::' inside message vs evidence)
      {
        tier: 'T2',
        ruleId: 'CUSTOM_RULE',
        severity: 'MEDIUM',
        file: 'src/x.js',
        line: 10,
        message: 'a::b',
        evidence: 'c',
      },
      {
        tier: 'T2',
        ruleId: 'CUSTOM_RULE',
        severity: 'MEDIUM',
        file: 'src/x.js',
        line: 10,
        message: 'a',
        evidence: 'b::c',
      },
    ],
  });

  assert.equal(report.findings.length, 8, `All 8 distinct findings must be preserved, got: ${JSON.stringify(report.findings)}`);
  assert.equal(report.findings.filter((f) => f.ruleId === 'FUZZ_UNHANDLED_TYPE_ERROR').length, 2);
  assert.equal(report.findings.filter((f) => f.ruleId === 'NATIVE_RUNNER_INCOMPLETE').length, 2);
  assert.equal(report.findings.filter((f) => f.ruleId === 'BIOME_ERROR').length, 2);
  assert.equal(report.findings.filter((f) => f.ruleId === 'CUSTOM_RULE').length, 2);
});

test('AUD-897: buildAuditReport retains higher-severity and higher-confidence duplicates and deduplicates post-truncation matches', () => {
  const shared160 = 'E'.repeat(160);
  const shared200 = 'M'.repeat(200);

  // 1) Lower-severity first-seen must NOT mask later CRITICAL/HIGH duplicate (and must fail report under failOn='high')
  const sevReport = buildAuditReport({
    targetDir: '/repo',
    scannedFiles: 2,
    failOn: 'high',
    rawFindings: [
      {
        tier: 'T1',
        ruleId: 'SQL_INJECTION',
        severity: 'MEDIUM',
        cwe: 'CWE-89',
        confidence: 0.7,
        file: 'src/db.js',
        line: 42,
        message: 'Unsanitized query interpolation',
        evidence: 'db.query(`SELECT ${id}`)',
      },
      {
        tier: 'T3',
        ruleId: 'SQL_INJECTION',
        severity: 'CRITICAL',
        cwe: 'CWE-89',
        confidence: 0.96,
        file: 'src/db.js',
        line: '42',
        message: 'Unsanitized query interpolation',
        evidence: 'db.query(`SELECT ${id}`)',
      },
    ],
  });

  assert.equal(sevReport.findings.length, 1);
  assert.equal(sevReport.findings[0].severity, 'CRITICAL');
  assert.equal(sevReport.findings[0].confidence, 0.96);
  assert.equal(sevReport.status, 'FAILED', 'CRITICAL duplicate must not be masked by earlier MEDIUM entry');
  assert.equal(sevReport.summary.CRITICAL, 1);
  assert.equal(sevReport.summary.MEDIUM, 0);

  // 2) Same severity: retain higher confidence; and normalize post-slice evidence (>160 chars) & message (>200 chars)
  const truncReport = buildAuditReport({
    targetDir: '/repo',
    scannedFiles: 1,
    failOn: 'high',
    rawFindings: [
      {
        tier: 'T1',
        ruleId: 'LONG_EV',
        severity: 'HIGH',
        confidence: 0.65,
        file: 'src/long.js',
        line: undefined,
        message: `${shared200}SUFFIX_A`,
        evidence: `${shared160}TAIL_ONE`,
      },
      {
        tier: 'T1',
        ruleId: 'LONG_EV',
        severity: 'HIGH',
        confidence: 0.92,
        file: 'src/long.js',
        line: 1,
        message: `${shared200}SUFFIX_B`,
        evidence: `${shared160}TAIL_TWO`,
      },
    ],
  });

  assert.equal(
    truncReport.findings.length,
    1,
    `Findings identical after message(200)/evidence(160) truncation must deduplicate: ${JSON.stringify(truncReport.findings)}`
  );
  assert.equal(truncReport.findings[0].confidence, 0.92);
  assert.equal(truncReport.findings[0].line, 1);
  assert.equal(truncReport.findings[0].message.length, 200);
  assert.equal(truncReport.findings[0].evidence.length, 160);
});
