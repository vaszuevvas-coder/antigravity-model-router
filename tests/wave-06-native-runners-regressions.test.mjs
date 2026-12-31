import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { detectWorkspaceFastLinter, runFastLinterPrecheck } from '../core/auto-verifier.mjs';
import { resolveNativeToolReadRoots, resolveSandboxedAuditPlan } from '../scripts/run-sandboxed-audit.mjs';
import { resolveNpmCmdShimNodeEntry, runNativeCheckers } from '../skills/deep-stress-auditor/scripts/lib/native-runners.mjs';
import { buildAuditReport } from '../skills/deep-stress-auditor/scripts/lib/report-formatter.mjs';

registerSuiteLifecycle(test);

function makeEnoent() {
  const err = new Error('not found');
  err.code = 'ENOENT';
  return err;
}

// =============================================================================
// AUD-594: biome runner retains 'fatal' parse/syntax diagnostics alongside 'error'
// =============================================================================
test('AUD-594: biome runner captures fatal parse/syntax diagnostics and tolerates nullish entries', async () => {
  const tmpDir = makeTempDir('wave06-aud594-biome-');
  const biomeCfg = path.join(tmpDir, 'biome.json');
  fs.writeFileSync(biomeCfg, '{}\n', 'utf8');

  const biomePayload = JSON.stringify({
    diagnostics: [
      null,
      {
        severity: 'warning',
        category: 'lint/style/noVar',
        description: 'Avoid var',
        location: { path: { file: 'src/warn.ts' } },
      },
      {
        severity: 'fatal',
        category: 'parse',
        description: 'Unexpected token in syntax tree',
        location: { path: { file: 'src/broken.ts' } },
      },
      {
        severity: 'error',
        category: 'lint/correctness/noUnusedVariables',
        description: 'Unused variable x',
        location: { path: { file: 'src/app.ts' } },
      },
    ],
  });

  const fakeExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (String(bin).toLowerCase().includes('biome')) {
      const err = new Error('biome failed');
      err.code = 1;
      err.stdout = biomePayload;
      err.stderr = '';
      return callback(err, biomePayload, '');
    }
    return callback(makeEnoent(), '', '');
  };

  const res = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['typescript'] },
    manifests: { biomeJsonPaths: [biomeCfg] },
    files: [],
    execFileImpl: fakeExecFile,
  });

  const biomeFindings = res.findings.filter((f) => f.ruleId === 'BIOME_ERROR');
  assert.equal(biomeFindings.length, 2, `expected both fatal and error findings, got: ${JSON.stringify(biomeFindings)}`);
  assert.ok(
    biomeFindings.some((f) => f.file === 'src/broken.ts' && f.evidence === 'parse'),
    'fatal parse diagnostic must be reported'
  );
  assert.ok(
    biomeFindings.some((f) => f.file === 'src/app.ts' && f.evidence === 'lint/correctness/noUnusedVariables'),
    'error diagnostic must still be reported'
  );
});

// =============================================================================
// AUD-589: tsc runs with cwd=cfgDir and absolute local bin without doubling prefixes
// =============================================================================
test('AUD-589: tsc runs in nested tsconfig dir with absolute localTsc bin and resolves relative diagnostics without doubling prefixes', async () => {
  const tmpDir = makeTempDir('wave06-aud589-tsc-');
  const webDir = path.join(tmpDir, 'packages', 'web');
  const sharedDir = path.join(tmpDir, 'packages', 'shared');
  const binDir = path.join(tmpDir, 'node_modules', '.bin');
  fs.mkdirSync(path.join(webDir, 'src'), { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const nestedTsConfig = path.join(webDir, 'tsconfig.json');
  fs.writeFileSync(nestedTsConfig, '{"compilerOptions":{"strict":true}}\n', 'utf8');
  fs.writeFileSync(path.join(webDir, 'src', 'ok.ts'), 'export const x: number = "bad";\n', 'utf8');
  fs.writeFileSync(path.join(sharedDir, 'util.ts'), 'export const y: string = 123;\n', 'utf8');

  const tscBinName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
  const expectedAbsBin = path.join(binDir, tscBinName);
  fs.writeFileSync(expectedAbsBin, '@echo off\n', 'utf8');

  // Pass a relative rootDir (when on same drive) without ever mutating process.cwd()
  const relRoot = path.relative(process.cwd(), tmpDir);
  const rootArg = relRoot && !path.isAbsolute(relRoot) ? relRoot : tmpDir;

  const tscCalls = [];
  const fakeExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const lowBin = String(bin).toLowerCase();
    const joinedArgs = Array.isArray(args) ? args.join(' ').toLowerCase() : '';
    if (lowBin.includes('tsc') || joinedArgs.includes('tsc')) {
      const cwd = opts?.cwd || '';
      tscCalls.push({ bin, args, cwd });
      // Simulate real tsc behavior: tsc formats diagnostic paths relative to its own cwd!
      const okRel = path.relative(cwd, path.join(webDir, 'src', 'ok.ts')).replace(/\\/g, '/');
      const sharedRel = path.relative(cwd, path.join(sharedDir, 'util.ts')).replace(/\\/g, '/');
      const stdout = [
        `${okRel}(1,14): error TS2322: Type 'string' is not assignable to type 'number'.`,
        `${sharedRel}(1,14): error TS2322: Type 'number' is not assignable to type 'string'.`,
      ].join('\n') + '\n';
      const err = new Error('tsc failed');
      err.code = 2;
      err.stdout = stdout;
      err.stderr = '';
      return callback(err, stdout, '');
    }
    return callback(makeEnoent(), '', '');
  };

  const res = await runNativeCheckers({
    rootDir: rootArg,
    stack: { languages: ['typescript'] },
    manifests: { tsconfigPaths: [nestedTsConfig] },
    files: [],
    execFileImpl: fakeExecFile,
  });

  assert.equal(tscCalls.length, 1);
  assert.equal(path.resolve(tscCalls[0].cwd).toLowerCase(), path.resolve(webDir).toLowerCase(), 'tsc must run with cwd=cfgDir');
  if (process.platform === 'win32') {
    assert.ok(
      tscCalls[0].args.some((a) => String(a).toLowerCase().includes(expectedAbsBin.toLowerCase())),
      `expected absolute local tsc bin (${expectedAbsBin}) in cmd invocation, got: ${JSON.stringify(tscCalls[0])}`
    );
  } else {
    assert.equal(path.isAbsolute(tscCalls[0].bin), true, 'local tsc bin must be absolute');
    assert.equal(tscCalls[0].bin, expectedAbsBin);
  }

  const tscFiles = res.findings.filter((f) => f.ruleId === 'TSC_TS2322').map((f) => f.file).sort();
  assert.deepEqual(tscFiles, ['packages/shared/util.ts', 'packages/web/src/ok.ts']);
});

// =============================================================================
// AUD-593: ruff prioritizes HIGH (F/E) errors before MEDIUM warnings prior to cap
// =============================================================================
test('AUD-593: ruff prioritizes HIGH F/E diagnostics ahead of MEDIUM warnings before 30-item slice', async () => {
  const tmpDir = makeTempDir('wave06-aud593-ruff-');
  const warnings = Array.from({ length: 35 }, (_, i) => ({
    code: i % 2 === 0 ? 'I001' : 'W291',
    filename: path.join(tmpDir, 'a_style.py'),
    location: { row: i + 1 },
    message: `Style warning ${i}`,
  }));
  const highErrors = [
    {
      code: 'F821',
      filename: path.join(tmpDir, 'z_runtime.py'),
      location: { row: 14 },
      message: "Undefined name 'missing_var'",
    },
    {
      code: 'E999',
      filename: path.join(tmpDir, 'z_syntax.py'),
      location: { row: 3 },
      message: 'Syntax error',
    },
  ];
  const ruffPayload = JSON.stringify([...warnings, ...highErrors]);

  const fakeExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (String(bin).toLowerCase() === 'ruff') {
      const err = new Error('ruff failed');
      err.code = 1;
      err.stdout = ruffPayload;
      err.stderr = '';
      return callback(err, ruffPayload, '');
    }
    return callback(makeEnoent(), '', '');
  };

  const res = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['python'] },
    manifests: {},
    files: [],
    execFileImpl: fakeExecFile,
  });

  const ruffFindings = res.findings.filter((f) => f.ruleId.startsWith('RUFF_'));
  assert.equal(ruffFindings.length, 30, 'ruff output must still be capped at 30 findings');

  const highFindings = ruffFindings.filter((f) => f.severity === 'HIGH');
  assert.deepEqual(
    highFindings.map((f) => ({ ruleId: f.ruleId, file: f.file, line: f.line })),
    [
      { ruleId: 'RUFF_F821', file: 'z_runtime.py', line: 14 },
      { ruleId: 'RUFF_E999', file: 'z_syntax.py', line: 3 },
    ]
  );

  // Verify buildAuditReport with failOn='high' fails rather than falsely reporting PASSED
  const report = buildAuditReport({
    targetDir: tmpDir,
    rawFindings: res.findings,
    failOn: 'high',
  });
  assert.equal(report.status, 'FAILED');
  assert.equal(report.summary.HIGH, 2);
});

// =============================================================================
// AUD-590: cargo check avoids doubled workspace member paths & duplicate CRITICALs
// =============================================================================
test('AUD-590: cargo check resolves workspace-relative paths cleanly and avoids duplicate CRITICAL findings', async () => {
  const tmpDir = makeTempDir('wave06-aud590-cargo-ws-');
  const coreDir = path.join(tmpDir, 'crates', 'core');
  const sharedDir = path.join(tmpDir, 'crates', 'shared');
  fs.mkdirSync(path.join(coreDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(sharedDir, 'src'), { recursive: true });

  const rootCargo = path.join(tmpDir, 'Cargo.toml');
  const coreCargo = path.join(coreDir, 'Cargo.toml');
  const sharedCargo = path.join(sharedDir, 'Cargo.toml');
  fs.writeFileSync(rootCargo, '[workspace]\nmembers = ["crates/*"]\n', 'utf8');
  fs.writeFileSync(coreCargo, '[package]\nname = "core"\nversion = "0.1.0"\n', 'utf8');
  fs.writeFileSync(sharedCargo, '[package]\nname = "shared"\nversion = "0.1.0"\n', 'utf8');
  fs.writeFileSync(path.join(coreDir, 'src', 'lib.rs'), 'pub fn a() -> i32 { "oops" }\n', 'utf8');
  fs.writeFileSync(path.join(sharedDir, 'src', 'lib.rs'), 'pub fn b() -> i32 { "oops" }\n', 'utf8');

  const cargoLineCore = JSON.stringify({
    reason: 'compiler-message',
    manifest_path: coreCargo,
    message: {
      level: 'error',
      code: { code: 'E0308' },
      message: 'mismatched types',
      spans: [{ file_name: 'crates/core/src/lib.rs', line_start: 1, is_primary: true }],
    },
  });
  const cargoLineShared = JSON.stringify({
    reason: 'compiler-message',
    manifest_path: sharedCargo,
    message: {
      level: 'error',
      code: { code: 'E0308' },
      message: 'mismatched types in shared',
      spans: [{ file_name: 'crates/shared/src/lib.rs', line_start: 1, is_primary: true }],
    },
  });

  // Case 1: Full workspace with root + member Cargo.toml manifests
  const seenCwds = [];
  const fakeExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (String(bin).toLowerCase() === 'cargo') {
      seenCwds.push(path.resolve(opts?.cwd || ''));
      const stdout = `${cargoLineCore}\n${cargoLineShared}\n`;
      const err = new Error('cargo check failed');
      err.code = 101;
      err.stdout = stdout;
      err.stderr = '';
      return callback(err, stdout, '');
    }
    return callback(makeEnoent(), '', '');
  };

  const wsRes = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['rust'] },
    manifests: { cargoTomlPaths: [rootCargo, coreCargo, sharedCargo] },
    files: [],
    execFileImpl: fakeExecFile,
  });

  const wsFiles = wsRes.findings.filter((f) => f.ruleId === 'CARGO_E0308').map((f) => f.file).sort();
  assert.deepEqual(
    wsFiles,
    ['crates/core/src/lib.rs', 'crates/shared/src/lib.rs'],
    `expected deduplicated workspace-relative paths without doubling, got: ${JSON.stringify(wsRes.findings)}`
  );
  assert.deepEqual(seenCwds, [path.resolve(tmpDir)], 'member crates covered by root [workspace] should not trigger redundant cargo check passes');

  // Case 2: Member-only Cargo.toml invocation (still emits workspace-relative paths from rustc)
  const memberOnlyRes = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['rust'] },
    manifests: { cargoTomlPaths: [coreCargo] },
    files: [],
    execFileImpl: fakeExecFile,
  });

  const memberFiles = memberOnlyRes.findings.filter((f) => f.ruleId === 'CARGO_E0308').map((f) => f.file).sort();
  assert.deepEqual(
    memberFiles,
    ['crates/core/src/lib.rs', 'crates/shared/src/lib.rs'],
    `member invocation must not double crates/core/crates/core prefix, got: ${JSON.stringify(memberOnlyRes.findings)}`
  );

  // Case 3: Workspace with default-members runs both root & member passes, yet still deduplicates & avoids doubled paths
  fs.writeFileSync(rootCargo, '[workspace]\nmembers = ["crates/*"]\ndefault-members = ["crates/core"]\n', 'utf8');
  const dmRes = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['rust'] },
    manifests: { cargoTomlPaths: [rootCargo, coreCargo, sharedCargo] },
    files: [],
    execFileImpl: fakeExecFile,
  });
  const dmFiles = dmRes.findings.filter((f) => f.ruleId === 'CARGO_E0308').map((f) => f.file).sort();
  assert.deepEqual(
    dmFiles,
    ['crates/core/src/lib.rs', 'crates/shared/src/lib.rs'],
    `default-members workspace must deduplicate overlapping findings without doubled paths, got: ${JSON.stringify(dmRes.findings)}`
  );

  // Case 4: Non-virtual workspace ([package] + [workspace]) must NOT skip sibling/tool members
  // because plain `cargo check` at root only checks the root package.
  fs.writeFileSync(
    rootCargo,
    '[package]\nname = "root-app"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["crates/core", "crates/shared"]\n',
    'utf8'
  );
  const nonVirtualCwds = [];
  const nonVirtualRes = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['rust'] },
    manifests: { cargoTomlPaths: [rootCargo, coreCargo, sharedCargo] },
    files: [],
    execFileImpl: (bin, args, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (String(bin).toLowerCase() === 'cargo') {
        const cwd = path.resolve(opts?.cwd || '');
        nonVirtualCwds.push(cwd);
        // Simulate real Cargo: root `cargo check` only compiles root package (0 errors),
        // while member `cargo check` catches the error in crates/shared.
        const stdout = cwd.toLowerCase() === path.resolve(sharedDir).toLowerCase() ? `${cargoLineShared}\n` : '';
        if (stdout) {
          const err = new Error('cargo check failed');
          err.code = 101;
          err.stdout = stdout;
          err.stderr = '';
          return callback(err, stdout, '');
        }
        return callback(null, '', '');
      }
      return callback(makeEnoent(), '', '');
    },
  });
  assert.ok(
    nonVirtualCwds.some((d) => d.toLowerCase() === path.resolve(sharedDir).toLowerCase()),
    `non-virtual [package]+[workspace] must still run cargo check for member crates, got cwds: ${JSON.stringify(nonVirtualCwds)}`
  );
  assert.deepEqual(
    nonVirtualRes.findings.filter((f) => f.ruleId === 'CARGO_E0308').map((f) => f.file),
    ['crates/shared/src/lib.rs'],
    'member error in non-virtual workspace must be reported without prefix doubling'
  );

  // Case 5: TOML `#` comments inside [workspace] arrays (including `]` in comments and commented-out members)
  const disabledDir = path.join(tmpDir, 'crates', 'disabled');
  fs.mkdirSync(path.join(disabledDir, 'src'), { recursive: true });
  const disabledCargo = path.join(disabledDir, 'Cargo.toml');
  fs.writeFileSync(disabledCargo, '[package]\nname = "disabled"\nversion = "0.1.0"\n', 'utf8');
  fs.writeFileSync(path.join(disabledDir, 'src', 'lib.rs'), 'pub fn d() -> i32 { "oops" }\n', 'utf8');
  fs.writeFileSync(
    rootCargo,
    [
      '# [package]',
      '[workspace]',
      'members = [ # legacy [v1] bracket in comment must not truncate list',
      '  # "crates/disabled",',
      '  "crates/core", # active [ok]',
      ']',
      '',
    ].join('\n'),
    'utf8'
  );
  const commentedCwds = [];
  await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['rust'] },
    manifests: { cargoTomlPaths: [rootCargo, coreCargo, disabledCargo] },
    files: [],
    execFileImpl: (bin, args, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (String(bin).toLowerCase() === 'cargo') {
        commentedCwds.push(path.resolve(opts?.cwd || '').toLowerCase());
        return callback(null, '', '');
      }
      return callback(makeEnoent(), '', '');
    },
  });
  assert.equal(
    commentedCwds.includes(path.resolve(coreDir).toLowerCase()),
    false,
    `active member after '# legacy [v1]' comment should be covered by virtual [workspace], got cwds: ${JSON.stringify(commentedCwds)}`
  );
  assert.equal(
    commentedCwds.includes(path.resolve(disabledDir).toLowerCase()),
    true,
    `commented-out '# "crates/disabled"' member must NOT be skipped, got cwds: ${JSON.stringify(commentedCwds)}`
  );
});

// =============================================================================
// AUD-591: cargo check skips abort summaries, selects is_primary span, and caps findings
// =============================================================================
test('AUD-591: cargo check skips rustc abort summaries, prefers primary span over spans[0], and caps findings', async () => {
  const tmpDir = makeTempDir('wave06-aud591-cargo-spans-');
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  const cargoToml = path.join(tmpDir, 'Cargo.toml');
  fs.writeFileSync(cargoToml, '[package]\nname = "demo"\nversion = "0.1.0"\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'src', 'main.rs'), 'fn main() {}\n', 'utf8');

  // 1) Multi-span error where spans[0] is secondary (line 4) and spans[1] is primary (line 19),
  //    followed by rustc/cargo abort summary messages with code: null and spans: [].
  const multiSpanLines = [
    JSON.stringify({
      reason: 'compiler-message',
      manifest_path: cargoToml,
      message: {
        level: 'error',
        code: { code: 'E0502' },
        message: 'cannot borrow `x` as mutable because it is also borrowed as immutable',
        spans: [
          { file_name: 'src/main.rs', line_start: 4, is_primary: false },
          { file_name: 'src/main.rs', line_start: 19, is_primary: true },
        ],
      },
    }),
    JSON.stringify({
      reason: 'compiler-message',
      manifest_path: cargoToml,
      message: {
        level: 'error',
        code: null,
        message: 'aborting due to 1 previous error',
        spans: [],
      },
    }),
    JSON.stringify({
      reason: 'compiler-message',
      manifest_path: cargoToml,
      message: {
        level: 'error',
        code: null,
        message: 'could not compile `demo` (bin "demo") due to 1 previous error',
        spans: [],
      },
    }),
  ].join('\n');

  const resSingle = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['rust'] },
    manifests: { cargoTomlPaths: [cargoToml] },
    files: [],
    execFileImpl: (bin, args, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (String(bin).toLowerCase() === 'cargo') {
        const err = new Error('cargo failed');
        err.code = 101;
        err.stdout = multiSpanLines;
        err.stderr = '';
        return callback(err, multiSpanLines, '');
      }
      return callback(makeEnoent(), '', '');
    },
  });

  assert.equal(
    resSingle.findings.length,
    1,
    `abort summary messages must not produce spurious Cargo.toml findings, got: ${JSON.stringify(resSingle.findings)}`
  );
  assert.equal(resSingle.findings[0].ruleId, 'CARGO_E0502');
  assert.equal(resSingle.findings[0].file, 'src/main.rs');
  assert.equal(resSingle.findings[0].line, 19, 'must select span with is_primary===true instead of spans[0]');

  // 2) Cap test: 40 distinct compiler errors must be capped consistently (<= 30, specifically 25)
  const floodLines = Array.from({ length: 40 }, (_, i) =>
    JSON.stringify({
      reason: 'compiler-message',
      manifest_path: cargoToml,
      message: {
        level: 'error',
        code: { code: 'E0425' },
        message: `cannot find value \`v${i}\` in this scope`,
        spans: [{ file_name: 'src/main.rs', line_start: i + 1, is_primary: true }],
      },
    })
  ).join('\n');

  const resFlood = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['rust'] },
    manifests: { cargoTomlPaths: [cargoToml] },
    files: [],
    execFileImpl: (bin, args, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (String(bin).toLowerCase() === 'cargo') {
        const err = new Error('cargo failed');
        err.code = 101;
        err.stdout = floodLines;
        err.stderr = '';
        return callback(err, floodLines, '');
      }
      return callback(makeEnoent(), '', '');
    },
  });

  assert.ok(
    resFlood.findings.length > 0 && resFlood.findings.length <= 30,
    `expected cargo findings to be capped at <=30, got ${resFlood.findings.length}`
  );
});

// =============================================================================
// Phase 1B: npm 11 extensionless oxlint.cmd shim resolution
// =============================================================================
test('Phase 1B: resolveNpmCmdShimNodeEntry resolves npm 11 extensionless oxlint.cmd shim without shell', async () => {
  const tmpDir = makeTempDir('wave06-npm11-oxlint-shim-');
  const binDir = path.join(tmpDir, 'npm-global');
  const oxBinDir = path.join(binDir, 'node_modules', 'oxlint', 'bin');
  fs.mkdirSync(oxBinDir, { recursive: true });

  const extensionlessEntry = path.join(oxBinDir, 'oxlint');
  fs.writeFileSync(extensionlessEntry, '#!/usr/bin/env node\nimport "../dist/cli.js";\n', 'utf8');

  const oxlintCmd = path.join(binDir, 'oxlint.cmd');
  fs.writeFileSync(
    oxlintCmd,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\oxlint\\bin\\oxlint" %*',
      '',
    ].join('\r\n'),
    'utf8'
  );

  const resolved = resolveNpmCmdShimNodeEntry(oxlintCmd);
  assert.ok(resolved, 'npm 11 extensionless oxlint.cmd shim must resolve directly to node + bin/oxlint');
  assert.equal(resolved.bin, process.execPath);
  assert.deepEqual(resolved.prefixArgs, [path.resolve(extensionlessEntry)]);

  // Also verify UNC escape in crafted .cmd shim is rejected
  const maliciousCmd = path.join(binDir, 'evil.cmd');
  fs.writeFileSync(maliciousCmd, '@ECHO off\r\n"%_prog%"  "%dp0%\\\\evil-host\\share\\pwn" %*\r\n', 'utf8');
  assert.equal(resolveNpmCmdShimNodeEntry(maliciousCmd), null);

  // Verify runNativeCheckers invokes resolved node entry on win32 with shell: false
  if (process.platform === 'win32') {
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath || ''}`;
    const calls = [];
    try {
      const res = await runNativeCheckers({
        rootDir: tmpDir,
        stack: { languages: ['javascript'] },
        manifests: {},
        files: [],
        execFileImpl: (bin, args, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb;
          calls.push({ bin: String(bin), args: Array.isArray(args) ? [...args] : [], shell: opts?.shell });
          if (String(bin) === 'oxlint') return callback(makeEnoent(), '', '');
          if (String(bin) === process.execPath && path.resolve(args[0]).toLowerCase() === path.resolve(extensionlessEntry).toLowerCase()) {
            return callback(null, JSON.stringify({ diagnostics: [] }), '');
          }
          return callback(makeEnoent(), '', '');
        },
      });
      assert.ok(res.tools.some((t) => t.tool === 'oxlint' && t.exitCode === 0));
      assert.equal(calls.every((c) => c.shell === false), true, 'native-runners must never enable shell: true');
      assert.ok(
        calls.some((c) => c.bin === process.execPath && path.resolve(c.args[0]).toLowerCase() === path.resolve(extensionlessEntry).toLowerCase()),
        `expected node invocation of extensionless oxlint entry, got calls=${JSON.stringify(calls)}`
      );
    } finally {
      process.env.PATH = prevPath;
    }
  }
});

// =============================================================================
// Phase 1B: oxlint 1.100.0 JSON diagnostics, no-files text, and crash reporting
// =============================================================================
test('Phase 1B: oxlint 1.100.0 JSON diagnostics parse cleanly, handle no-files banner, and surface startup crashes', async () => {
  const tmpDir = makeTempDir('wave06-oxlint-1100-');

  // 1) oxlint 1.100.0 JSON payload with eslint(use-isnan), warnings, and labels[0].span.line
  const payload = JSON.stringify({
    diagnostics: [
      {
        message: 'Unused variable x',
        code: 'eslint(no-unused-vars)',
        severity: 'warning',
        filename: path.join(tmpDir, 'src', 'warn.mjs'),
        labels: [{ span: { offset: 6, length: 1, line: 2, column: 7 } }],
      },
      {
        message: 'Checking equality with NaN will always return false',
        code: 'eslint(use-isnan)',
        severity: 'error',
        filename: path.join(tmpDir, 'src', 'bad.mjs'),
        labels: [{ span: { offset: 23, length: 3, line: 7, column: 24 } }],
      },
      {
        message: '`debugger` statement is not allowed',
        code: 'eslint(no-debugger)',
        severity: 'deny',
        filename: 'src/bad.mjs',
        labels: [{ span: { offset: 40, length: 8, line: 11, column: 3 } }],
      },
    ],
    number_of_files: 2,
    number_of_rules: 124,
  });

  const parsedRes = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['javascript'] },
    manifests: {},
    files: [],
    execFileImpl: (bin, args, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (String(bin).toLowerCase().includes('oxlint')) {
        const err = new Error('oxlint errors');
        err.code = 1;
        err.stdout = payload;
        err.stderr = '';
        return callback(err, payload, '');
      }
      return callback(makeEnoent(), '', '');
    },
  });

  const oxFindings = parsedRes.findings.filter((f) => f.ruleId.startsWith('OXLINT_'));
  assert.deepEqual(
    oxFindings.map((f) => ({ ruleId: f.ruleId, file: f.file, line: f.line, severity: f.severity })),
    [
      { ruleId: 'OXLINT_eslint_use_isnan', file: 'src/bad.mjs', line: 7, severity: 'HIGH' },
      { ruleId: 'OXLINT_eslint_no_debugger', file: 'src/bad.mjs', line: 11, severity: 'HIGH' },
    ]
  );

  // 2) oxlint 1.100.0 empty-dir banner ("No files found to lint...") must NOT emit NATIVE_RUNNER_INCOMPLETE
  const noFilesOut = 'No files found to lint. Please check your paths and ignore patterns.\n{ "diagnostics": [], "number_of_files": 0 }\n';
  const emptyRes = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['javascript'] },
    manifests: {},
    files: [],
    execFileImpl: (bin, args, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (String(bin).toLowerCase().includes('oxlint')) {
        const err = new Error('no files');
        err.code = 1;
        err.stdout = noFilesOut;
        err.stderr = '';
        return callback(err, noFilesOut, '');
      }
      return callback(makeEnoent(), '', '');
    },
  });
  assert.deepEqual(emptyRes.findings, []);
  assert.deepEqual(emptyRes.tools, []);

  // 3) Startup crash (exit 1, empty stdout, non-empty stderr) must emit NATIVE_RUNNER_INCOMPLETE
  const crashRes = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['javascript'] },
    manifests: {},
    files: [],
    execFileImpl: (bin, args, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (String(bin).toLowerCase().includes('oxlint')) {
        const err = new Error('addon disabled');
        err.code = 1;
        err.stdout = '';
        err.stderr = 'Error: Cannot load native addon because loading addons is disabled.';
        return callback(err, '', err.stderr);
      }
      return callback(makeEnoent(), '', '');
    },
  });
  assert.equal(crashRes.findings.length, 1);
  assert.equal(crashRes.findings[0].ruleId, 'NATIVE_RUNNER_INCOMPLETE');
});

// =============================================================================
// Phase 1B: run-sandboxed-audit.mjs readRoots least-privilege for --native/--deep
// =============================================================================
test('Phase 1B: resolveSandboxedAuditPlan adds canonical native tool readRoots ONLY on --native/--deep and rejects $HOME/root/wildcards', () => {
  const tmpBase = makeTempDir('wave06-sandbox-native-roots-');
  const fakeHome = path.join(tmpBase, 'fake-home');
  const safeBinDir = path.join(fakeHome, 'AppData', 'Roaming', 'npm');
  const safeRuffDir = path.join(tmpBase, 'tools', 'ruff-bin');
  fs.mkdirSync(safeBinDir, { recursive: true });
  fs.mkdirSync(safeRuffDir, { recursive: true });

  const isWin = process.platform === 'win32';
  const oxName = isWin ? 'oxlint.cmd' : 'oxlint';
  const biomeName = isWin ? 'biome.cmd' : 'biome';
  const ruffName = isWin ? 'ruff.exe' : 'ruff';

  // Put oxlint in fakeHome (MUST be rejected as $HOME!) and in safeBinDir (MUST be accepted),
  // put biome in safeBinDir (deduplicated with oxlint), and ruff in safeRuffDir.
  fs.writeFileSync(path.join(fakeHome, oxName), 'fake\n', 'utf8');
  fs.writeFileSync(path.join(safeBinDir, oxName), 'fake\n', 'utf8');
  fs.writeFileSync(path.join(safeBinDir, biomeName), 'fake\n', 'utf8');
  fs.writeFileSync(path.join(safeRuffDir, ruffName), 'fake\n', 'utf8');

  // Construct PATH containing dangerous entries (wildcard, UNC, drive root, ancestor of $HOME, $HOME) + safe dirs
  const driveRoot = path.parse(tmpBase).root;
  const fakeEnv = {
    PATH: [
      `${safeBinDir}*`,
      '\\\\evil-host\\share\\bin',
      driveRoot,
      path.dirname(fakeHome),
      fakeHome,
      `"${safeBinDir}"`,
      safeRuffDir,
    ].join(path.delimiter),
  };

  // 1) Without --native or --deep: readRoots MUST remain 100% unchanged and allowAddons MUST be false
  const plainPlan = resolveSandboxedAuditPlan(['stress', '--fuzz', '--json'], {
    cwd: tmpBase,
    env: fakeEnv,
    homeDir: fakeHome,
  });
  assert.equal(plainPlan.ok, true);
  assert.deepEqual(plainPlan.launchOpts.readRoots, []);
  assert.equal(plainPlan.launchOpts.allowAddons, false);

  const ghPlan = resolveSandboxedAuditPlan(['github', '--native', '--json'], {
    cwd: tmpBase,
    env: fakeEnv,
    homeDir: fakeHome,
  });
  assert.equal(ghPlan.ok, true);
  assert.deepEqual(ghPlan.launchOpts.readRoots, []);

  // 2) With --native: adds canonical safe parent dirs (deduplicated), NEVER $HOME, NEVER ancestor of $HOME, NEVER drive root, NEVER wildcards
  const canonSafeBin = fs.realpathSync(safeBinDir);
  const canonSafeRuff = fs.realpathSync(safeRuffDir);
  const canonHome = fs.realpathSync(fakeHome);

  const nativePlan = resolveSandboxedAuditPlan(['stress', '--native', '--json'], {
    cwd: tmpBase,
    env: fakeEnv,
    homeDir: fakeHome,
  });
  assert.equal(nativePlan.ok, true);
  assert.equal(nativePlan.launchOpts.allowAddons, true);
  // Note: fakeHome had oxName FIRST on PATH, so safeBinDir is still picked via biomeName;
  // check exact rejection of fakeHome / ancestor / drive root / wildcards:
  assert.equal(
    nativePlan.launchOpts.readRoots.some((r) => r.toLowerCase() === canonHome.toLowerCase()),
    false,
    'must never add $HOME to readRoots'
  );
  assert.equal(
    nativePlan.launchOpts.readRoots.some((r) => r.toLowerCase() === driveRoot.toLowerCase()),
    false,
    'must never add filesystem/drive root to readRoots'
  );
  assert.equal(
    nativePlan.launchOpts.readRoots.some((r) => r.includes('*')),
    false,
    'must never add wildcard to readRoots'
  );
  assert.ok(
    nativePlan.launchOpts.readRoots.some((r) => r.toLowerCase() === canonSafeBin.toLowerCase()),
    `expected canonical safeBinDir in readRoots, got: ${JSON.stringify(nativePlan.launchOpts.readRoots)}`
  );
  assert.ok(
    nativePlan.launchOpts.readRoots.some((r) => r.toLowerCase() === canonSafeRuff.toLowerCase()),
    `expected canonical safeRuffDir in readRoots, got: ${JSON.stringify(nativePlan.launchOpts.readRoots)}`
  );
  assert.equal(nativePlan.launchOpts.readRoots.length, 2, 'duplicate tool dirs must be deduplicated');

  // 3) With --deep: also enables native tool readRoots & allowAddons
  const deepPlan = resolveSandboxedAuditPlan(['stress', '--deep', '--json'], {
    cwd: tmpBase,
    env: fakeEnv,
    homeDir: fakeHome,
  });
  assert.equal(deepPlan.ok, true);
  assert.equal(deepPlan.launchOpts.allowAddons, true);
  assert.deepEqual(deepPlan.launchOpts.readRoots, nativePlan.launchOpts.readRoots);

  // 4) Direct helper sanity: if oxlint ONLY exists in $HOME, resolveNativeToolReadRoots returns []
  const homeOnlyRoots = resolveNativeToolReadRoots({
    env: { PATH: fakeHome },
    homeDir: fakeHome,
  });
  assert.deepEqual(homeOnlyRoots, []);
});

// =============================================================================
// Phase 1B: Live runFastLinterPrecheck with root .oxlintrc.json
// =============================================================================
test('Phase 1B: live detectWorkspaceFastLinter + runFastLinterPrecheck with .oxlintrc.json (<1200ms)', async (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const detected = detectWorkspaceFastLinter(repoRoot);
  if (!detected || detected.tool !== 'oxlint') {
    t.skip('oxlint binary not installed on PATH');
    return;
  }

  // Clean repo file must pass fast (<1200ms)
  const cleanRes = await runFastLinterPrecheck({
    rootDir: repoRoot,
    filePath: 'core/cache-dir.mjs',
    timeoutMs: 1200,
  });
  assert.equal(cleanRes.ran, true);
  assert.equal(cleanRes.valid, true);
  assert.equal(cleanRes.tool, 'oxlint');
  assert.ok(cleanRes.durationMs < 1200, `expected clean precheck <1200ms, took ${cleanRes.durationMs}ms`);

  // Temp file with correctness error must fail fast (<1200ms)
  const tmpDir = makeTempDir('wave06-live-oxlint-precheck-');
  const badFile = path.join(tmpDir, 'bad.mjs');
  fs.writeFileSync(badFile, 'export function f(x) { if (x === NaN) { debugger; } return x; }\n', 'utf8');
  const badRes = await runFastLinterPrecheck({
    rootDir: repoRoot,
    filePath: badFile,
    timeoutMs: 1200,
  });
  assert.equal(badRes.ran, true);
  assert.equal(badRes.valid, false);
  assert.equal(badRes.tool, 'oxlint');
  assert.ok(badRes.durationMs < 1200, `expected error precheck <1200ms, took ${badRes.durationMs}ms`);
  assert.ok(badRes.error && /use-isnan|no-debugger/i.test(badRes.error), `expected oxlint diagnostic error, got: ${badRes.error}`);
});
