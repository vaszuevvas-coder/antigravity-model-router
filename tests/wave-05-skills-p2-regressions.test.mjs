import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { auditFileItem } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import { runNativeCheckers } from '../skills/deep-stress-auditor/scripts/lib/native-runners.mjs';
import { buildAuditReport } from '../skills/deep-stress-auditor/scripts/lib/report-formatter.mjs';

registerSuiteLifecycle(test);

function makeEnoent() {
  const err = new Error('not found');
  err.code = 'ENOENT';
  return err;
}

function normPathForCmp(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// =============================================================================
// AUD-474: C++14 binary digit separators (0b/0B) in stripStringsAndRegexesPreservingLines
// =============================================================================
test('AUD-474: C++14 binary literals with digit separators (0b/0B) do not trigger false UNBALANCED_DELIMITER', () => {
  const cppSource = [
    'int main() {',
    "  int mask = 0b1010'0101; if (mask) {",
    "    int upper = 0B1111'0000'1010;",
    '    return upper;',
    '  }',
    '  return 0;',
    '}',
    '',
  ].join('\n');

  const res = auditFileItem({
    relPath: 'src/bits.cpp',
    ext: '.cpp',
    language: 'c_cpp',
    text: cppSource,
  });

  const unbalanced = res.findings.filter((f) => f.ruleId === 'UNBALANCED_DELIMITER');
  assert.deepEqual(unbalanced, [], `Expected no false UNBALANCED_DELIMITER, got: ${JSON.stringify(unbalanced)}`);
});

// =============================================================================
// AUD-479: Indented CommonJS property exports in extractJsTsImportsAndExports
// =============================================================================
test('AUD-479: extractJsTsImportsAndExports captures indented CommonJS/UMD module.exports.foo and exports.bar', () => {
  const umdSource = [
    '(function () {',
    '  if (typeof module !== "undefined") {',
    '    module.exports.helper = function (x) { return x + 1; };',
    '    exports.formatValue = (v) => String(v);',
    '    if (exports.notAnExport === 1) {',
    '      return;',
    '    }',
    '  }',
    '})();',
    '',
  ].join('\n');

  const res = auditFileItem({
    relPath: 'src/umd-helper.cjs',
    ext: '.cjs',
    language: 'javascript',
    text: umdSource,
  });

  assert.ok(res.exports.namedExports.includes('helper'), 'Must extract indented module.exports.helper');
  assert.ok(res.exports.namedExports.includes('formatValue'), 'Must extract indented exports.formatValue');
  assert.equal(res.exports.namedExports.includes('notAnExport'), false, 'Must not treat === comparison as CJS export');
});

// =============================================================================
// AUD-477: Triple quotes inside normal Python strings do not toggle docstring state
// =============================================================================
test('AUD-477: extractPythonMeta ignores triple-quote substrings inside normal Python strings while still skipping real multi-line docstrings', () => {
  const pySource = [
    'import re',
    'SEP = \'"""\'',
    'PATTERN = re.compile(r\'"""\')',
    'ALT = "\'\'\'"',
    '"""',
    'from .fake_docstring_mod import ghost',
    'def inside_docstring():',
    '    pass',
    '"""',
    'from .real_mod import helper',
    'async def real_fn(x):',
    '    if x and True:',
    '        return helper(x)',
    'class RealClass:',
    '    pass',
    '',
  ].join('\n');

  const res = auditFileItem({
    relPath: 'pkg/parser.py',
    ext: '.py',
    language: 'python',
    text: pySource,
  });

  const specifiers = res.imports.map((imp) => imp.specifier);
  assert.ok(specifiers.includes('re'), 'Must capture import re');
  assert.ok(specifiers.includes('.real_mod'), 'Must capture import after SEP = \'"""\'');
  assert.equal(specifiers.includes('.fake_docstring_mod'), false, 'Must still ignore imports inside real multi-line docstrings');
  assert.ok(res.exports.namedExports.includes('real_fn'), 'Must capture def real_fn');
  assert.ok(res.exports.namedExports.includes('RealClass'), 'Must capture class RealClass');
  assert.equal(res.exports.namedExports.includes('inside_docstring'), false, 'Must not capture def inside real docstring');
  assert.ok(res.asyncFunctions.includes('real_fn'), 'Must capture async def real_fn');
  assert.ok(res.cyclomatic >= 3, `Expected cyclomatic >= 3 (if + and), got ${res.cyclomatic}`);
});

// =============================================================================
// AUD-476: Non-tainted dynamic document.write() XSS without '=' character
// =============================================================================
test('AUD-476: scanTaintAndSecurity detects non-tainted dynamic document.write() with concatenation or template interpolation without "="', () => {
  const jsSource = [
    'function render(name) {',
    '  document.write("<b>" + name + "</b>");',
    '  document.write(`<i>${name}</i>`);',
    '  document.write("<span>" + "static" + "</span>");',
    '  document.write("<em>" + escapeHtml(name) + "</em>");',
    '}',
    '',
  ].join('\n');

  const res = auditFileItem({
    relPath: 'src/render.js',
    ext: '.js',
    language: 'javascript',
    text: jsSource,
  });

  const xssLines = res.findings
    .filter((f) => f.ruleId === 'UNESCAPED_INNER_HTML')
    .map((f) => f.line)
    .sort((a, b) => a - b);

  assert.deepEqual(xssLines, [2, 3], `Expected UNESCAPED_INNER_HTML on lines 2 and 3 only, got: ${JSON.stringify(res.findings)}`);
});

// =============================================================================
// AUD-475: Multi-line Promise.all() / argument lists without trailing comma
// =============================================================================
test('AUD-475: scanConcurrencyAndLeaks skips floating-promise false positives inside multi-line Promise.all/return/call expressions while keeping real floating calls', () => {
  const jsSource = [
    'async function fetchUser(id) { return { id }; }',
    'async function okCases(cond) {',
    '  await Promise.all([',
    '    fetchUser(1),',
    '    fetchUser(2)',
    '  ]);',
    '  const pair = (',
    '    fetchUser(3)',
    '  );',
    '  const lazy = () =>',
    '    fetchUser(4);',
    '  return cond ?',
    '    fetchUser(5) :',
    '    fetchUser(6);',
    '}',
    'async function realFloating(mode) {',
    '  fetchUser(99);',
    '  switch (mode) {',
    '    case 1:',
    '      fetchUser(100);',
    '      break;',
    '  }',
    '}',
    '',
  ].join('\n');

  const res = auditFileItem({
    relPath: 'src/users.mjs',
    ext: '.mjs',
    language: 'javascript',
    text: jsSource,
  });

  const floatingLines = res.findings
    .filter((f) => f.ruleId === 'FLOATING_PROMISE')
    .map((f) => f.line)
    .sort((a, b) => a - b);

  assert.deepEqual(floatingLines, [17, 20], `Expected FLOATING_PROMISE only on lines 17 and 20, got: ${JSON.stringify(res.findings)}`);
});

// =============================================================================
// AUD-478: detectSafeSandboxFuzzCandidates escapes '$' and filters let/var/tight arrows
// =============================================================================
test('AUD-478: detectSafeSandboxFuzzCandidates accepts $-named safe exports and filters dangerous let/var/tight-spaced arrow exports', () => {
  const jsSource = [
    'import fs from "node:fs";',
    'export function $parse(x) { return String(x).trim(); }',
    'export let nuke = (p) => { fs.rmSync(p, { recursive: true }); };',
    'export var wipe=(p)=>{ fs.unlinkSync(p); };',
    'export const tight=(x)=>({ ok: Boolean(x) });',
    'export const tightDanger=(p)=>fs.rmdirSync(p);',
    '',
  ].join('\n');

  const res = auditFileItem({
    relPath: 'src/fuzzable.mjs',
    ext: '.mjs',
    language: 'javascript',
    text: jsSource,
  });

  assert.equal(res.fuzzMeta.safeToImportInSandbox, true);
  assert.deepEqual(
    res.fuzzMeta.fuzzCandidates.slice().sort(),
    ['$parse', 'tight'],
    `Expected safe candidates ['$parse', 'tight'] only, got: ${JSON.stringify(res.fuzzMeta.fuzzCandidates)}`
  );
});

// =============================================================================
// AUD-597: findCmdOnWinPath strips surrounding double quotes from Windows PATH entries
// =============================================================================
test('AUD-597: runNativeCheckers resolves .cmd shims inside double-quoted Windows PATH entries', async (t) => {
  if (process.platform !== 'win32') {
    t.diagnostic('Windows-specific PATH quote test; skipping platform-only branch');
    return;
  }

  const tmpDir = makeTempDir('wave05-aud597-winpath-');
  const quotedBinDir = path.join(tmpDir, 'Quoted Tool Bin');
  fs.mkdirSync(quotedBinDir, { recursive: true });

  const entryJs = path.join(quotedBinDir, 'oxlint-entry.js');
  const cmdShim = path.join(quotedBinDir, 'oxlint.cmd');
  fs.writeFileSync(entryJs, 'console.log("{}");\n', 'utf8');
  fs.writeFileSync(
    cmdShim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\oxlint-entry.js" %*\r\n',
    'utf8'
  );

  const calls = [];
  const fakeExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    calls.push({ bin: String(bin), args: Array.isArray(args) ? [...args] : [] });
    if (String(bin) === 'oxlint') {
      return callback(makeEnoent(), '', '');
    }
    if (String(bin) === process.execPath && normPathForCmp(args?.[0]) === normPathForCmp(entryJs)) {
      return callback(null, JSON.stringify({ diagnostics: [] }), '');
    }
    return callback(makeEnoent(), '', '');
  };

  const prevPath = process.env.PATH;
  process.env.PATH = `"${quotedBinDir}"${path.delimiter}${prevPath || ''}`;
  try {
    const res = await runNativeCheckers({
      rootDir: tmpDir,
      stack: { languages: ['javascript'] },
      manifests: {},
      files: [],
      execFileImpl: fakeExecFile,
    });

    assert.ok(
      res.tools.some((item) => item.tool === 'oxlint' && item.exitCode === 0),
      `Expected oxlint shim to resolve from quoted PATH entry; calls=${JSON.stringify(calls)}`
    );
    assert.ok(
      calls.some((c) => c.bin === process.execPath && normPathForCmp(c.args[0]) === normPathForCmp(entryJs)),
      `Expected resolved node shim invocation for ${entryJs}`
    );
  } finally {
    process.env.PATH = prevPath;
  }
});

// =============================================================================
// AUD-596: normRel/resolveDiagPath strip leading './' on root go vet & Windows \\?\ prefixes
// =============================================================================
test('AUD-596: native-runners normalizes root go vet "./main.go" and Windows "\\\\?\\" verbatim paths', async () => {
  const tmpDir = makeTempDir('wave05-aud596-paths-');
  const rootGoMod = path.join(tmpDir, 'go.mod');
  const rootCargo = path.join(tmpDir, 'Cargo.toml');
  fs.mkdirSync(path.join(tmpDir, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.writeFileSync(rootGoMod, 'module example.com/demo\n\ngo 1.22\n', 'utf8');
  fs.writeFileSync(rootCargo, '[package]\nname = "demo"\nversion = "0.1.0"\n', 'utf8');

  const winVerbatimRustPath =
    process.platform === 'win32'
      ? `\\\\?\\${path.join(tmpDir, 'src', 'a.rs')}`
      : path.join(tmpDir, 'src', 'a.rs');
  const winVerbatimPyPath =
    process.platform === 'win32'
      ? `\\\\?\\${path.join(tmpDir, 'src', 'app.py')}`
      : path.join(tmpDir, 'src', 'app.py');

  const goVetOutput = [
    './main.go:12:5: unreachable code',
    '.\\pkg\\sub.go:7:1: printf format mismatch',
  ].join('\n');

  const cargoLine = JSON.stringify({
    reason: 'compiler-message',
    manifest_path: rootCargo,
    message: {
      level: 'error',
      code: { code: 'E0308' },
      message: 'mismatched types',
      spans: [{ file_name: winVerbatimRustPath, line_start: 4, is_primary: true }],
    },
  });

  const ruffOutput = JSON.stringify([
    {
      code: 'F821',
      filename: winVerbatimPyPath,
      location: { row: 9 },
      message: "Undefined name 'missing_sym'",
    },
  ]);

  const fakeExecFile = (bin, _args, _opts, cb) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    const name = path.basename(String(bin)).toLowerCase();
    if (name === 'go') {
      const err = new Error('go vet failed');
      err.code = 1;
      err.stdout = '';
      err.stderr = goVetOutput;
      return callback(err, '', goVetOutput);
    }
    if (name === 'cargo') {
      const err = new Error('cargo failed');
      err.code = 101;
      err.stdout = `${cargoLine}\n`;
      err.stderr = '';
      return callback(err, `${cargoLine}\n`, '');
    }
    if (name === 'ruff') {
      const err = new Error('ruff failed');
      err.code = 1;
      err.stdout = ruffOutput;
      err.stderr = '';
      return callback(err, ruffOutput, '');
    }
    return callback(makeEnoent(), '', '');
  };

  const res = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['go', 'rust', 'python'] },
    manifests: { goModPaths: [rootGoMod], cargoTomlPaths: [rootCargo] },
    files: [],
    execFileImpl: fakeExecFile,
  });

  const goFiles = res.findings.filter((f) => f.ruleId === 'GO_VET').map((f) => f.file).sort();
  assert.deepEqual(goFiles, ['main.go', 'pkg/sub.go'], 'Root go vet diagnostics must not keep leading "./"');

  const cargoFinding = res.findings.find((f) => f.ruleId === 'CARGO_E0308');
  assert.equal(cargoFinding?.file, 'src/a.rs', `Expected normalized relative path src/a.rs, got: ${cargoFinding?.file}`);

  const ruffFinding = res.findings.find((f) => f.ruleId === 'RUFF_F821');
  assert.equal(ruffFinding?.file, 'src/app.py', `Expected normalized relative path src/app.py, got: ${ruffFinding?.file}`);
});

// =============================================================================
// AUD-592: recordToolMeta includes tool name in evidence so multiple incomplete tools keep distinct keys
// =============================================================================
test('AUD-592: recordToolMeta includes tool name in evidence for timedOut/truncated tools and preserves all warnings in buildAuditReport', async () => {
  const tmpDir = makeTempDir('wave05-aud592-evidence-');
  const tsconfigPath = path.join(tmpDir, 'tsconfig.json');
  fs.writeFileSync(tsconfigPath, '{}\n', 'utf8');

  const fakeExecFile = (bin, _args, _opts, cb) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    const lower = String(bin).toLowerCase();
    if (lower.includes('oxlint')) {
      const err = new Error('oxlint timed out');
      err.killed = true;
      err.signal = 'SIGTERM';
      return callback(err, '', '');
    }
    if (lower.includes('tsc')) {
      const err = new Error('tsc maxBuffer');
      err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      return callback(err, '', '');
    }
    return callback(makeEnoent(), '', '');
  };

  const res = await runNativeCheckers({
    rootDir: tmpDir,
    stack: { languages: ['typescript'] },
    manifests: { tsconfigPaths: [tsconfigPath] },
    files: [],
    execFileImpl: fakeExecFile,
  });

  const incomplete = res.findings.filter((f) => f.ruleId === 'NATIVE_RUNNER_INCOMPLETE');
  assert.equal(incomplete.length, 2, `Expected 2 NATIVE_RUNNER_INCOMPLETE findings, got: ${JSON.stringify(incomplete)}`);

  const evidences = incomplete.map((f) => f.evidence).sort();
  assert.deepEqual(evidences, ['oxlint:timedOut', 'tsc:truncated']);

  const report = buildAuditReport({
    targetDir: tmpDir,
    rawFindings: res.findings,
    failOn: 'high',
  });
  const reportIncomplete = report.findings.filter((f) => f.ruleId === 'NATIVE_RUNNER_INCOMPLETE');
  assert.equal(reportIncomplete.length, 2, 'buildAuditReport must keep incomplete warnings for every tool');
});

// =============================================================================
// AUD-595: Relative rootDir resolves absolute local node_modules/.bin/{oxlint,biome,tsc} and cwd
// =============================================================================
test('AUD-595: runNativeCheckers resolves absolute bin paths and cwd for local oxlint, biome, and tsc when rootDir is relative', async () => {
  const tmpDir = makeTempDir('wave05-aud595-relroot-');
  const binDir = path.join(tmpDir, 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });

  const ext = process.platform === 'win32' ? '.cmd' : '';
  const localOxlint = path.join(binDir, `oxlint${ext}`);
  const localBiome = path.join(binDir, `biome${ext}`);
  const localTsc = path.join(binDir, `tsc${ext}`);
  const oxlintEntry = path.join(binDir, 'oxlint-fake.js');
  const biomeEntry = path.join(binDir, 'biome-fake.js');
  const tscEntry = path.join(binDir, 'tsc-fake.js');

  for (const [shim, entry] of [
    [localOxlint, oxlintEntry],
    [localBiome, biomeEntry],
    [localTsc, tscEntry],
  ]) {
    fs.writeFileSync(entry, 'process.exit(0);\n', 'utf8');
    if (process.platform === 'win32') {
      fs.writeFileSync(shim, `@ECHO off\r\n"%_prog%" "%dp0%\\${path.basename(entry)}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(shim, '#!/bin/sh\nexit 0\n', 'utf8');
    }
  }

  const biomeCfg = path.join(tmpDir, 'biome.json');
  const tsCfg = path.join(tmpDir, 'tsconfig.json');
  fs.writeFileSync(biomeCfg, '{}\n', 'utf8');
  fs.writeFileSync(tsCfg, '{}\n', 'utf8');

  const relRoot = path.relative(process.cwd(), tmpDir);
  const inputRootDir = relRoot && !path.isAbsolute(relRoot) ? relRoot : tmpDir;

  const calls = [];
  const fakeExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const spawnOpts = typeof opts === 'function' ? {} : (opts || {});
    calls.push({ bin: String(bin), args: Array.isArray(args) ? [...args] : [], cwd: spawnOpts.cwd });
    return callback(null, JSON.stringify({ diagnostics: [] }), '');
  };

  await runNativeCheckers({
    rootDir: inputRootDir,
    stack: { languages: ['typescript'] },
    manifests: { biomeJsonPaths: [biomeCfg], tsconfigPaths: [tsCfg] },
    files: [],
    execFileImpl: fakeExecFile,
  });

  assert.equal(calls.length, 3, `Expected 3 local tool invocations (oxlint, biome, tsc), got: ${JSON.stringify(calls)}`);
  for (const call of calls) {
    assert.equal(path.isAbsolute(call.cwd), true, `Child cwd must be absolute, got: ${call.cwd}`);
    assert.equal(normPathForCmp(call.cwd), normPathForCmp(tmpDir));
    if (process.platform === 'win32') {
      assert.equal(call.bin, process.execPath);
      assert.equal(path.isAbsolute(call.args[0]), true, `Shim entry arg must be absolute, got: ${call.args[0]}`);
      assert.equal(normPathForCmp(path.dirname(call.args[0])), normPathForCmp(binDir));
    } else {
      assert.equal(path.isAbsolute(call.bin), true, `Local bin path must be absolute, got: ${call.bin}`);
      assert.equal(normPathForCmp(path.dirname(call.bin)), normPathForCmp(binDir));
    }
  }
});
