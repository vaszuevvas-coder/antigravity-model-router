import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  auditFileItem,
  maskCommentsPreservingLines,
} from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';

const FAKE_ROOT = path.resolve(process.cwd(), '.tmp-wave05-virtual');

// =============================================================================
// AUD-469: maskCommentsPreservingLines() handles ci_container as hash-commented
//          and restricts JS template parsing to JS/TS
// =============================================================================
test('AUD-469: maskCommentsPreservingLines treats ci_container as hash-commented so secrets after /* or https:// are detected and # comments are masked', () => {
  const fakeAwsKey = ['AKIA', 'IOSFODNN7REALKEY'].join('');
  const fakeGhToken = ['ghp_', '1234567890abcdef1234567890abcdef1234'].join('');

  const dockerfile = [
    'FROM node:20-alpine',
    'COPY src/* /app/',
    `ENV AWS_KEY=${fakeAwsKey}`,
    `# Example token: ${fakeGhToken}`,
  ].join('\n');

  const maskedDockerfile = maskCommentsPreservingLines(dockerfile, 'ci_container');
  assert.ok(maskedDockerfile.includes('COPY src/* /app/'), 'glob /* in Dockerfile must not start a JS block comment');
  assert.ok(maskedDockerfile.includes(fakeAwsKey), 'AWS key after COPY /* must remain visible');
  assert.equal(maskedDockerfile.includes(fakeGhToken), false, '# comment token must be masked');

  const dockerRes = auditFileItem({
    relPath: 'Dockerfile',
    file: path.join(FAKE_ROOT, 'Dockerfile'),
    ext: '',
    language: 'ci_container',
    text: dockerfile,
  });
  const dockerSecrets = dockerRes.findings.filter((f) => f.ruleId === 'HARDCODED_SECRET');
  assert.equal(dockerSecrets.length, 1, `expected exactly 1 HARDCODED_SECRET (line 3), got: ${JSON.stringify(dockerSecrets)}`);
  assert.equal(dockerSecrets[0].line, 3);

  const workflow = [
    'name: ci',
    'jobs:',
    '  deploy:',
    '    steps:',
    `      - run: curl https://api.example.com -H "Authorization: Bearer ${fakeGhToken}"`,
    `      # Example: ${fakeAwsKey}`,
  ].join('\n');
  const workflowRes = auditFileItem({
    relPath: '.github/workflows/ci.yml',
    file: path.join(FAKE_ROOT, '.github/workflows/ci.yml'),
    ext: '.yml',
    language: 'ci_container',
    text: workflow,
  });
  const workflowSecrets = workflowRes.findings.filter((f) => f.ruleId === 'HARDCODED_SECRET');
  assert.equal(workflowSecrets.length, 1, `expected exactly 1 HARDCODED_SECRET after https://, got: ${JSON.stringify(workflowSecrets)}`);
  assert.equal(workflowSecrets[0].line, 5);
});

// =============================================================================
// AUD-470: stripStringsAndRegexesPreservingLines() tracks ${...} interpolations
//          and scanTaintAndSecurity() flags interpolated template eval/Function
// =============================================================================
test('AUD-470: template ${...} interpolations are preserved for DYNAMIC_CODE_EVAL and regex backticks inside ${...} do not desync setInterval leak scans', () => {
  const evalTplRes = auditFileItem({
    relPath: 'src/eval-tpl.mjs',
    file: path.join(FAKE_ROOT, 'src/eval-tpl.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: [
      'export function run(code) {',
      '  eval(`console.log(${code})`);',
      '  new Function(`return ${code}`)();',
      '  const out = `result=${eval(code)}`;',
      '  return out;',
      '}',
    ].join('\n'),
  });
  const evalFindings = evalTplRes.findings.filter((f) => f.ruleId === 'DYNAMIC_CODE_EVAL');
  assert.deepEqual(
    evalFindings.map((f) => f.line),
    [2, 3, 4],
    `expected DYNAMIC_CODE_EVAL on lines 2, 3, 4, got: ${JSON.stringify(evalFindings)}`
  );

  // Pure static template literals without ${...} must still be exempted
  const staticTplRes = auditFileItem({
    relPath: 'src/static-eval.mjs',
    file: path.join(FAKE_ROOT, 'src/static-eval.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: [
      'export function ok() {',
      '  eval(`1 + 1`);',
      '  new Function(`return 1`)();',
      '  const doc = `eval(code)`;',
      '  return doc;',
      '}',
    ].join('\n'),
  });
  assert.equal(
    staticTplRes.findings.some((f) => f.ruleId === 'DYNAMIC_CODE_EVAL'),
    false,
    `static template eval/doc must not trigger DYNAMIC_CODE_EVAL: ${JSON.stringify(staticTplRes.findings)}`
  );

  // Regex containing backtick inside ${...} must not desync backtick parity for setInterval/clearInterval
  const clearedTimerRes = auditFileItem({
    relPath: 'src/timer-clean.mjs',
    file: path.join(FAKE_ROOT, 'src/timer-clean.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: [
      'export function start(x) {',
      "  const t = setInterval(() => {}, 1000);",
      "  const msg = `clean ${x.replace(/`/g, '')}`;",
      '  clearInterval(t);',
      '  return msg;',
      '}',
    ].join('\n'),
  });
  assert.equal(
    clearedTimerRes.findings.some((f) => f.ruleId === 'UNTRACKED_SET_INTERVAL'),
    false,
    `clearInterval after template regex backtick must not false-positive: ${JSON.stringify(clearedTimerRes.findings)}`
  );

  const leakedTimerRes = auditFileItem({
    relPath: 'src/timer-leak.mjs',
    file: path.join(FAKE_ROOT, 'src/timer-leak.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: [
      'export function start(x) {',
      "  const msg = `clean ${x.replace(/`/g, '')}`;",
      '  setInterval(() => console.log(msg), 1000);',
      '}',
    ].join('\n'),
  });
  const leakFindings = leakedTimerRes.findings.filter((f) => f.ruleId === 'UNTRACKED_SET_INTERVAL');
  assert.equal(leakFindings.length, 1, `setInterval after template regex backtick must be detected: ${JSON.stringify(leakedTimerRes.findings)}`);
  assert.equal(leakFindings[0].line, 3);
});

// =============================================================================
// AUD-472: stripJsLiteralsAndComments() resets single/double quote state on
//          unescaped newlines so JSX apostrophes in .js files do not false-fail
// =============================================================================
test('AUD-472: React .js components with JSX apostrophes do not trigger false CRITICAL SYNTAX_ERROR', () => {
  const reactRes = auditFileItem({
    relPath: 'src/Notice.js',
    file: path.join(FAKE_ROOT, 'src/Notice.js'),
    ext: '.js',
    language: 'javascript',
    text: [
      'export function Notice() {',
      '  return (',
      '    <div>',
      "      <p>It's ready</p>",
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
  });
  assert.equal(reactRes.syntaxOk, true, `JSX apostrophe must not fail syntax check: ${JSON.stringify(reactRes.findings)}`);
  assert.equal(reactRes.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'), false);

  // CRLF line endings with JSX apostrophe must also pass
  const reactCrlfRes = auditFileItem({
    relPath: 'src/NoticeCrlf.js',
    file: path.join(FAKE_ROOT, 'src/NoticeCrlf.js'),
    ext: '.js',
    language: 'javascript',
    text: "export function Notice() {\r\n  return (\r\n    <div>\r\n      <p>It's ready</p>\r\n    </div>\r\n  );\r\n}\r\n",
  });
  assert.equal(reactCrlfRes.syntaxOk, true);
  assert.equal(reactCrlfRes.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'), false);

  // Real unclosed string in non-JSX .js file must still fail syntax check
  const brokenStrRes = auditFileItem({
    relPath: 'src/broken-str.js',
    file: path.join(FAKE_ROOT, 'src/broken-str.js'),
    ext: '.js',
    language: 'javascript',
    text: "const s = 'unterminated\nconst ok = 1;\n",
  });
  assert.equal(brokenStrRes.syntaxOk, false);
  assert.ok(brokenStrRes.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'));
});

// =============================================================================
// AUD-473: checkJsTsSyntax() rejects TS enum in .js/.mjs, allows CJS shebang
//          with top-level return, .mts top-level await, and .cts top-level return
// =============================================================================
test('AUD-473: checkJsTsSyntax handles TS enum in JS/MJS, CJS shebang top-level return, .mts top-level await, and .cts top-level return', async () => {
  const nodeMod = await import('node:module');
  const hasStripTs = typeof nodeMod.stripTypeScriptTypes === 'function';

  // 1) TS-only enum in .mjs and .js must fail syntax check when stripTypeScriptTypes is available
  if (hasStripTs) {
    const mjsEnum = auditFileItem({
      relPath: 'src/bad-enum.mjs',
      file: path.join(FAKE_ROOT, 'src/bad-enum.mjs'),
      ext: '.mjs',
      language: 'javascript',
      text: 'export enum Status { Ok = 1 }\n',
    });
    assert.equal(mjsEnum.syntaxOk, false, 'TS enum in .mjs must not silently pass');
    assert.ok(mjsEnum.findings.some((f) => f.ruleId === 'SYNTAX_ERROR' && f.severity === 'CRITICAL'));

    const jsEnum = auditFileItem({
      relPath: 'src/bad-enum.js',
      file: path.join(FAKE_ROOT, 'src/bad-enum.js'),
      ext: '.js',
      language: 'javascript',
      text: 'export enum Status { Ok = 1 }\n',
    });
    assert.equal(jsEnum.syntaxOk, false, 'TS enum in .js must not silently pass');
    assert.ok(jsEnum.findings.some((f) => f.ruleId === 'SYNTAX_ERROR' && f.severity === 'CRITICAL'));

    // Valid TS enum in .ts must still pass
    const tsEnum = auditFileItem({
      relPath: 'src/good-enum.ts',
      file: path.join(FAKE_ROOT, 'src/good-enum.ts'),
      ext: '.ts',
      language: 'typescript',
      text: 'export enum Status { Ok = 1 }\n',
    });
    assert.equal(tsEnum.syntaxOk, true, `valid TS enum in .ts must pass: ${JSON.stringify(tsEnum.findings)}`);
  }

  // 2) Executable CJS scripts with shebang and top-level return must pass
  for (const [relPath, ext] of [['bin/cli.cjs', '.cjs'], ['bin/cli.js', '.js']]) {
    const cjsShebang = auditFileItem({
      relPath,
      file: path.join(FAKE_ROOT, relPath),
      ext,
      language: 'javascript',
      text: '#!/usr/bin/env node\nconst fs = require("node:fs");\nif (!fs) return;\nconsole.log("ok");\n',
    });
    assert.equal(cjsShebang.syntaxOk, true, `shebang CJS (${relPath}) must pass: ${JSON.stringify(cjsShebang.findings)}`);
    assert.equal(cjsShebang.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'), false);
  }

  // 3) Valid .mts with top-level await and no import/export must pass
  const mtsTla = auditFileItem({
    relPath: 'src/boot.mts',
    file: path.join(FAKE_ROOT, 'src/boot.mts'),
    ext: '.mts',
    language: 'typescript',
    text: 'const res: string = await Promise.resolve("ready");\nconsole.log(res);\n',
  });
  assert.equal(mtsTla.syntaxOk, true, `.mts top-level await must pass: ${JSON.stringify(mtsTla.findings)}`);
  assert.equal(mtsTla.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'), false);

  // 4) Valid .cts with top-level return (including shebang) must pass, and real .cts syntax errors get TypeScript label
  const ctsRet = auditFileItem({
    relPath: 'src/script.cts',
    file: path.join(FAKE_ROOT, 'src/script.cts'),
    ext: '.cts',
    language: 'typescript',
    text: '#!/usr/bin/env node\nconst count: number = 1;\nif (!count) return;\nconsole.log(count);\n',
  });
  assert.equal(ctsRet.syntaxOk, true, `.cts top-level return must pass: ${JSON.stringify(ctsRet.findings)}`);
  assert.equal(ctsRet.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'), false);

  if (hasStripTs) {
    const ctsBad = auditFileItem({
      relPath: 'src/broken.cts',
      file: path.join(FAKE_ROOT, 'src/broken.cts'),
      ext: '.cts',
      language: 'typescript',
      text: 'const x: number = ;\n',
    });
    assert.equal(ctsBad.syntaxOk, false);
    const errFinding = ctsBad.findings.find((f) => f.ruleId === 'SYNTAX_ERROR');
    assert.ok(errFinding, 'broken .cts must emit SYNTAX_ERROR');
    assert.equal(errFinding.message, 'TypeScript syntax error');
  }
});

// =============================================================================
// AUD-471: Destructuring parsers distinguish ':' renames from '=' defaults
// =============================================================================
test('AUD-471: destructuring parsers extract aliased exports and track defaulted/renamed taint sources accurately', () => {
  const expRes = auditFileItem({
    relPath: 'src/exports.mjs',
    file: path.join(FAKE_ROOT, 'src/exports.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: 'const cfg = { a: 1, b: 2, c: 3 };\nexport const { a: renamedA, b: renamedB = 3, c = 10 } = cfg;\n',
  });
  assert.deepEqual(
    expRes.exports.namedExports,
    ['renamedA', 'renamedB', 'c'],
    `expected aliased & defaulted namedExports, got: ${JSON.stringify(expRes.exports.namedExports)}`
  );

  // Defaulted taint source must taint `file`, NOT `"default.txt"` or a trusted fallback identifier
  const taintRes = auditFileItem({
    relPath: 'src/route.mjs',
    file: path.join(FAKE_ROOT, 'src/route.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: [
      "import fs from 'node:fs';",
      'const safeFallback = "/var/app/default.txt";',
      'export function handler(req) {',
      '  const { file = "default.txt", rawPath: userPath = safeFallback, url = "https://example.com" } = req.query;',
      '  const a = fs.readFileSync(file, "utf8");',
      '  const b = fs.readFileSync(userPath, "utf8");',
      '  fetch(url);',
      '  return a + b;',
      '}',
    ].join('\n'),
  });
  const pathFindings = taintRes.findings.filter((f) => f.ruleId === 'PATH_TRAVERSAL');
  const ssrfFindings = taintRes.findings.filter((f) => f.ruleId === 'SSRF_RISK');
  assert.deepEqual(
    pathFindings.map((f) => f.line),
    [5, 6],
    `expected PATH_TRAVERSAL on lines 5 and 6, got: ${JSON.stringify(pathFindings)}`
  );
  assert.deepEqual(
    ssrfFindings.map((f) => f.line),
    [7],
    `expected SSRF_RISK on line 7 (default URL containing ':' must not confuse parser), got: ${JSON.stringify(ssrfFindings)}`
  );

  // Trusted default identifier must NOT be tainted when used directly
  const noFalseTaintRes = auditFileItem({
    relPath: 'src/safe-default.mjs',
    file: path.join(FAKE_ROOT, 'src/safe-default.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: [
      "import fs from 'node:fs';",
      'const safeDefault = "/var/app/default.txt";',
      'export function handler(req) {',
      '  const { file = safeDefault } = req.query;',
      '  void file;',
      '  return fs.readFileSync(safeDefault, "utf8");',
      '}',
    ].join('\n'),
  });
  assert.equal(
    noFalseTaintRes.findings.some((f) => f.ruleId === 'PATH_TRAVERSAL'),
    false,
    `trusted default identifier must not become tainted: ${JSON.stringify(noFalseTaintRes.findings)}`
  );
});

// =============================================================================
// AUD-468: unescapeJsStringLiteral() validates Unicode code points <= 0x10FFFF
//          so out-of-range \u{...} in RegExp snippets never throws RangeError
// =============================================================================
test('AUD-468: out-of-range \\u{110000} inside String.raw RegExp snippet never crashes auditFileItem', () => {
  assert.doesNotThrow(() => {
    const res = auditFileItem({
      relPath: 'src/raw-unicode.mjs',
      file: path.join(FAKE_ROOT, 'src/raw-unicode.mjs'),
      ext: '.mjs',
      language: 'javascript',
      text: "export const s = String.raw`new RegExp('\\u{110000}')`;\nexport const s2 = String.raw`new RegExp('\\u{9999999999999999}')`;\n",
    });
    assert.equal(res.relPath, 'src/raw-unicode.mjs');
    assert.equal(res.syntaxOk, true);
  });

  // Valid \u{61} escapes in dynamic ReDoS constructors still unescape to 'a' and are analyzed
  const validUnicodeRes = auditFileItem({
    relPath: 'src/valid-unicode-redos.mjs',
    file: path.join(FAKE_ROOT, 'src/valid-unicode-redos.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: "export const re = new RegExp('(\\u{61}+)+$');\n",
  });
  const redosFinding = validUnicodeRes.findings.find(
    (f) => f.ruleId === 'REDOS_TIMEOUT' || f.ruleId === 'REDOS_VULNERABILITY' || f.ruleId === 'REDOS_PATTERN_RISK'
  );
  assert.ok(
    redosFinding,
    `valid \\u{61} ReDoS constructor should still be analyzed: ${JSON.stringify(validUnicodeRes.findings)}`
  );
  assert.ok(
    String(redosFinding.evidence || '').includes('(a+)+$'),
    `valid \\u{61} should unescape to 'a', got evidence: ${redosFinding.evidence}`
  );
});
