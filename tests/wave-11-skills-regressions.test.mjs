import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  auditUiContent,
  auditUiPath,
  extractDevToolsWsUrl,
  formatUiAuditReport,
  terminateBrowserProcess,
} from '../skills/ui-ux-design-system/scripts/audit-ui.mjs';
import { sliceSourceCode } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const AUDIT_UI_CLI = path.join(REPO_ROOT, 'skills', 'ui-ux-design-system', 'scripts', 'audit-ui.mjs');

function runAuditUiCli(args) {
  return spawnSync(process.execPath, [AUDIT_UI_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
}

// ---------------------------------------------------------------------------
// AUD-261: JSX <img> with arrow handler `=>` before `alt`
// ---------------------------------------------------------------------------
test('AUD-261: img-missing-alt scans full quote/brace-aware JSX <img> tags past `=>` and still flags truly missing alt', () => {
  const validJsx = [
    'export function Hero() {',
    '  return (',
    '    <section>',
    '      <img src="/hero.png" onError={(e) => hide(e)} alt="Hero" />',
    '      <img src="/a.png" title="a > b" alt="Quoted gt" />',
    '      <img src="/b.png" onLoad={() => { const x = 1 > 0; }} alt={heroAlt} />',
    '      <img-preview src="/custom.png" />',
    '    </section>',
    '  );',
    '}',
  ].join('\n');

  const okAudit = auditUiContent(validJsx, 'Hero.tsx');
  assert.equal(
    okAudit.findings.some((f) => f.ruleId === 'img-missing-alt'),
    false,
    'JSX <img> with `=>` or quoted `>` before alt must not trigger img-missing-alt'
  );

  // Truly missing alt even when `alt = 1` appears inside a JSX expression or in `data-alt`
  const missingJsx = [
    'export function Card() {',
    '  return (',
    '    <img src="/hero.png" onError={(e) => { const alt = 1; hide(e, alt); }} data-alt="not-alt" />',
    '  );',
    '}',
  ].join('\n');

  const badAudit = auditUiContent(missingJsx, 'Card.tsx');
  const imgFinding = badAudit.findings.find((f) => f.ruleId === 'img-missing-alt');
  assert.ok(imgFinding, '<img> lacking real alt attribute must trigger img-missing-alt');
  assert.equal(imgFinding.line, 3);
});

// ---------------------------------------------------------------------------
// AUD-260: auditUiPath handles transient/locked unreadable files gracefully
// ---------------------------------------------------------------------------
test('AUD-260: auditUiPath catches fs.readFileSync errors on locked files without aborting directory scan', () => {
  const tmpDir = makeTempDir('wave11-aud260-');
  const goodFile = path.join(tmpDir, 'good.html');
  const lockedFile = path.join(tmpDir, 'locked.html');
  fs.writeFileSync(
    goodFile,
    '<!doctype html><html><head><style>:root{--bg:#ffffff;--text:#111111}body{background:var(--bg);color:var(--text)}</style></head><body><main><h1>OK</h1></main></body></html>',
    'utf8'
  );
  fs.writeFileSync(lockedFile, '<main>locked</main>', 'utf8');

  const partialReport = auditUiPath(tmpDir, {
    readFileSync(filePath, enc) {
      if (path.resolve(filePath) === path.resolve(lockedFile)) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.readFileSync(filePath, enc);
    },
  });

  assert.equal(partialReport.ok, true);
  assert.equal(partialReport.filesScanned, 1);
  assert.equal(partialReport.unreadableCount, 1);
  assert.equal(partialReport.unreadableFiles.length, 1);
  assert.equal(partialReport.unreadableFiles[0].code, 'EBUSY');
  assert.match(formatUiAuditReport(partialReport), /Unreadable files skipped: 1/);

  // Single-file unreadable target must fail cleanly instead of reporting 20/20 PASS
  const allLockedReport = auditUiPath(lockedFile, {
    readFileSync() {
      const err = new Error('EACCES: permission denied');
      err.code = 'EACCES';
      throw err;
    },
  });
  assert.equal(allLockedReport.ok, false);
  assert.equal(allLockedReport.filesScanned, 0);
  assert.equal(allLockedReport.averageScore, 0);
  assert.equal(allLockedReport.unreadableCount, 1);
});

// ---------------------------------------------------------------------------
// AUD-258: formatUiAuditReport renders top-level viewports.error
// ---------------------------------------------------------------------------
test('AUD-258: formatUiAuditReport includes top-level viewports.error when results array is empty', () => {
  const report = {
    ok: false,
    filesScanned: 0,
    averageScore: 20,
    findings: [],
    viewports: {
      ok: false,
      skipped: false,
      error: 'blocked_metadata_url',
      results: [],
    },
  };
  const formatted = formatUiAuditReport(report);
  assert.match(formatted, /Status: NEEDS POLISH/);
  assert.match(formatted, /Viewports: ERROR \(blocked_metadata_url\)/);
  assert.equal(formatted.includes('0 checked, 0 failed'), false);
  assert.equal(formatted.includes('Zero anti-slop'), false);

  const partialErrorReport = {
    ok: false,
    filesScanned: 1,
    averageScore: 20,
    findings: [],
    viewports: {
      ok: false,
      skipped: false,
      error: 'cdp_connection_lost',
      results: [{ width: 1440, ok: true, overflowPx: 0, brokenImages: 0, emptySections: 0 }],
    },
  };
  const formattedPartial = formatUiAuditReport(partialErrorReport);
  assert.match(formattedPartial, /Viewports: 1 checked, 0 failed \| ERROR \(cdp_connection_lost\)/);
});

// ---------------------------------------------------------------------------
// AUD-256: DevTools WS URL extraction waits for complete line terminator
// ---------------------------------------------------------------------------
test('AUD-256: extractDevToolsWsUrl waits for newline and never captures truncated URL across stderr chunks', () => {
  const chunk1 = 'DevTools listening on ws://127.0.0.1:54321/devtools/brow';
  const chunk2 = 'ser/abcd-1234-ef56\r\n';
  assert.equal(extractDevToolsWsUrl(chunk1), null, 'must not match partial URL without line terminator');
  assert.equal(
    extractDevToolsWsUrl(chunk1 + chunk2),
    'ws://127.0.0.1:54321/devtools/browser/abcd-1234-ef56'
  );
  assert.equal(
    extractDevToolsWsUrl('noise\nDevTools listening on ws://127.0.0.1:9222/devtools/browser/xyz  \n'),
    'ws://127.0.0.1:9222/devtools/browser/xyz'
  );
});

// ---------------------------------------------------------------------------
// AUD-257: POSIX teardown escalates to SIGKILL, cleans exit listener, guards missing pid
// ---------------------------------------------------------------------------
test('AUD-257: terminateBrowserProcess escalates SIGTERM->SIGKILL on POSIX, removes exit listeners, and skips missing pid', async () => {
  // 1) Failed spawn (no pid) must return immediately without stalling
  const t0 = Date.now();
  const failedProc = new EventEmitter();
  failedProc.pid = undefined;
  failedProc.exitCode = null;
  failedProc.signalCode = null;
  failedProc.kill = () => {
    throw new Error('should not kill without pid');
  };
  await terminateBrowserProcess(failedProc, { platform: 'linux', termTimeoutMs: 300, killTimeoutMs: 300 });
  assert.ok(Date.now() - t0 < 150, 'missing pid must not stall for timeout');

  // 2) Hung POSIX child ignores SIGTERM, then dies on SIGKILL
  const hungProc = new EventEmitter();
  hungProc.pid = 424242;
  hungProc.exitCode = null;
  hungProc.signalCode = null;
  const signals = [];
  hungProc.kill = (sig) => {
    signals.push(sig);
    if (sig === 'SIGKILL') {
      setTimeout(() => {
        hungProc.signalCode = 'SIGKILL';
        hungProc.emit('exit', null, 'SIGKILL');
      }, 10);
    }
    return true;
  };

  await terminateBrowserProcess(hungProc, { platform: 'linux', termTimeoutMs: 25, killTimeoutMs: 200 });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(hungProc.listenerCount('exit'), 0, 'stale exit listeners must be cleaned up');
});

// ---------------------------------------------------------------------------
// AUD-259: CLI exit code 1 on failure + skip auditUiViewports after path_not_found
// ---------------------------------------------------------------------------
test('AUD-259: audit-ui CLI exits 1 on failures and skips auditUiViewports after path_not_found', () => {
  const tmpDir = makeTempDir('wave11-aud259-');

  // 1) Missing file:// URL with --viewports -> exit 1, error=path_not_found, viewports NOT invoked
  const missingHtml = path.join(tmpDir, 'does-not-exist.html');
  const missingFileUrl = pathToFileURL(missingHtml).href;
  const missingCli = runAuditUiCli([missingFileUrl, '--viewports', '--json']);
  assert.equal(missingCli.status, 1, 'missing target must exit 1');
  const missingJson = JSON.parse(missingCli.stdout);
  assert.equal(missingJson.ok, false);
  assert.equal(missingJson.error, 'path_not_found');
  assert.equal('viewports' in missingJson, false, 'must not invoke auditUiViewports after path_not_found');

  // 2) High-severity static violation -> exit 1
  const badHtml = path.join(tmpDir, 'bad.html');
  fs.writeFileSync(
    badHtml,
    '<!doctype html><html><head><style>:root{--bg:#0d1117;--fg:#00f2fe}</style></head><body><div onclick="x()">Bad</div></body></html>',
    'utf8'
  );
  const badCli = runAuditUiCli([badHtml, '--json']);
  assert.equal(badCli.status, 1, 'high-severity audit failure must exit 1');
  assert.equal(JSON.parse(badCli.stdout).ok, false);

  // 3) Blocked metadata URL with --viewports -> exit 1 and error visible in formatted output
  const metaCli = runAuditUiCli(['http://169.254.169.254/latest/meta-data/', '--viewports']);
  assert.equal(metaCli.status, 1, 'blocked metadata URL must exit 1');
  assert.match(metaCli.stdout, /blocked_metadata_url/);

  // 4) Clean file still exits 0
  const goodHtml = path.join(tmpDir, 'clean.html');
  fs.writeFileSync(
    goodHtml,
    '<!doctype html><html><head><style>:root{--bg:#ffffff;--text:#111111}body{background:var(--bg);color:var(--text)}</style></head><body><main><h1>Clean</h1></main></body></html>',
    'utf8'
  );
  const goodCli = runAuditUiCli([goodHtml, '--json']);
  assert.equal(goodCli.status, 0, 'clean audit must exit 0');
  assert.equal(JSON.parse(goodCli.stdout).ok, true);
});

// ---------------------------------------------------------------------------
// AUD-295: ASI arrow functions do not leak pendingScope; export default class recognized
// ---------------------------------------------------------------------------
test('AUD-295: findEnclosingScopesForIndices clears ASI arrow pendingScope and matches export default class', () => {
  const asiSrc = [
    'const double = (x) => x * 2',
    'const cfg = {',
    '  val: target',
    '}',
  ].join('\n');
  const asiRes = sliceSourceCode(asiSrc, 'target');
  assert.equal(asiRes.ok, true);
  assert.equal(
    asiRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('double')),
    false,
    'ASI expression-bodied arrow must not hijack subsequent object literal as its [scope]'
  );
  assert.deepEqual(
    asiRes.sliceLines.map((l) => [l.line, l.role]),
    [[3, 'use']]
  );

  // Multi-line block-bodied arrow with `{` on next line still works as [scope]
  const multiLineBlockArrow = [
    'const compute = (x) =>',
    '{',
    '  return target + x',
    '}',
  ].join('\n');
  const blockRes = sliceSourceCode(multiLineBlockArrow, 'target');
  assert.equal(
    blockRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('const compute')),
    true
  );

  // export default class is recognized as enclosing [scope]
  const defaultClassSrc = [
    'export default class Svc {',
    '  prop = target;',
    '}',
  ].join('\n');
  const clsRes = sliceSourceCode(defaultClassSrc, 'target');
  assert.equal(
    clsRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('export default class Svc')),
    true,
    'export default class must be detected as enclosing [scope]'
  );
});

// ---------------------------------------------------------------------------
// AUD-293: detectRole handles for..of/in, destructuring defaults, default-arg reads, method/arrow defaults
// ---------------------------------------------------------------------------
test('AUD-293: detectRole accurately classifies for..of/in, destructuring defaults, default-arg reads, and method/arrow default params', () => {
  const roleOf = (src, lineNum = 1) => {
    const res = sliceSourceCode(src, 'target');
    const hit = res.sliceLines.find((l) => l.line === lineNum && l.role !== 'scope');
    assert.ok(hit, `Expected hit on L${lineNum} for: ${src}`);
    return hit.role;
  };

  // for..of / for..in -> 'branch', NOT 'decl'
  assert.equal(roleOf('for (const item of target) {\n  ok();\n}'), 'branch');
  assert.equal(roleOf('for (let key in target) {\n  ok();\n}'), 'branch');
  assert.equal(roleOf('for (const { a = 1, target } of items) {\n  ok();\n}'), 'decl');

  // Destructuring after default properties -> 'decl', default value read -> 'use'
  assert.equal(roleOf('const { a = 1, target } = obj;'), 'decl');
  assert.equal(roleOf('const [a = 1, ...target] = arr;'), 'decl');
  assert.equal(roleOf('const { prop: target = 2 } = obj;'), 'decl');
  assert.equal(roleOf('const { a = target, b } = obj;'), 'use');
  assert.equal(roleOf('const [a = target] = arr;'), 'use');

  // Function default-arg reads -> 'use', param declarations -> 'decl'
  assert.equal(roleOf('function f(x = target) {\n  return x;\n}'), 'use');
  assert.equal(roleOf('function f(target = 1) {\n  return target;\n}'), 'decl');
  assert.equal(roleOf('function f({ a = 1, target } = {}) {\n  return target;\n}'), 'decl');
  assert.equal(roleOf('function f({ a = target } = {}) {\n  return a;\n}'), 'use');

  // Method & arrow default parameters must NOT be misclassified as 'mutate'
  assert.notEqual(roleOf('class C {\n  render(target = 1) {\n    return target;\n  }\n}', 2), 'mutate');
  assert.notEqual(roleOf('const fn = (a = foo(), target = 1) => target;'), 'mutate');
  assert.notEqual(roleOf('const fn = (target = 1): number => target;'), 'mutate');
  assert.notEqual(roleOf('const fn = (target = 1): { ok: boolean } => target;'), 'mutate');

  // Real mutations in control headers, method bodies, and calls remain 'mutate'
  assert.equal(roleOf('if (target = 1) {\n  ok();\n}'), 'mutate');
  assert.equal(roleOf('class C {\n  render(target = 1) { target = 2; }\n}', 2), 'mutate');
  assert.equal(roleOf('foo(target = 1);'), 'mutate');
});

// ---------------------------------------------------------------------------
// AUD-296: Post-scope maxLines truncation preserves hits at maxLines=1 and [scope] under focusLine
// ---------------------------------------------------------------------------
test('AUD-296: sliceSourceCode keeps actual hit at maxLines=1 and preserves active [scope] under focusLine', () => {
  // 1) maxLines = 1 must return the actual symbol hit, never only a [scope] header
  const smallSrc = [
    'function f() {',
    '  return target;',
    '}',
  ].join('\n');
  const max1 = sliceSourceCode(smallSrc, 'target', { maxLines: 1, focusLine: 0 });
  assert.equal(max1.ok, true);
  assert.equal(max1.sliceLines.length, 1);
  assert.equal(max1.sliceLines[0].line, 2);
  assert.equal(max1.sliceLines[0].role, 'return');

  // 2) focusLine > 0 with matchedCount >= maxLines reserves slot for enclosing [scope]
  const denseLines = ['function big() {'];
  for (let i = 1; i <= 35; i++) {
    denseLines.push(`  const v${i} = target + ${i};`);
  }
  denseLines.push('}');
  const focused = sliceSourceCode(denseLines.join('\n'), 'target', { maxLines: 30, focusLine: 25 });
  assert.equal(focused.ok, true);
  assert.equal(focused.sliceLines.length, 30);
  assert.equal(focused.sliceLines[0].line, 1);
  assert.equal(focused.sliceLines[0].role, 'scope');
  assert.ok(focused.sliceLines.some((l) => l.line === 25 && l.role !== 'scope'));

  // 3) Multiple scopes with tight maxLines=3 never produce orphaned scope headers
  const multiScopeSrc = [
    'function a() {',
    '  use(target);',
    '}',
    'function b() {',
    '  use(target);',
    '}',
    'function c() {',
    '  use(target);',
    '}',
  ].join('\n');
  const tight = sliceSourceCode(multiScopeSrc, 'target', { maxLines: 3, focusLine: 0 });
  assert.equal(tight.sliceLines.length, 3);
  const tightHits = tight.sliceLines.filter((l) => l.role !== 'scope');
  assert.ok(tightHits.length >= 2, 'must keep hits rather than filling budget with scopes');
});

// ---------------------------------------------------------------------------
// AUD-294: Verify existing scanJsCodeLines regex-masking guard protects hasSymbolInBranchCondition
// ---------------------------------------------------------------------------
test('AUD-294 (guard check): regex literals with quotes/parens inside branch headers are already masked before role detection', () => {
  const quoteInRegex = sliceSourceCode("if (/'/.test(x)) foo(target);", 'target');
  assert.equal(quoteInRegex.sliceLines[0].role, 'use');

  const parenInRegex = sliceSourceCode('if (/[)]/.test(x) && target) {\n  ok();\n}', 'target');
  assert.equal(parenInRegex.sliceLines[0].role, 'branch');
});
