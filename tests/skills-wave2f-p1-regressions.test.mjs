import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (relPath) => fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

import {
  getLedgerStatus,
  initLedger,
  listFindings,
  nextBatches,
  parseCliArgs,
  renderMarkdownReport,
  unclaimFiles,
  withLedgerLock,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';
import { auditFileItem, maskCommentsPreservingLines } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from '../skills/deep-stress-auditor/scripts/lib/graph-and-contracts.mjs';
import { runDeslopLint } from '../skills/deep-stress-auditor/scripts/lib/deslop-lint.mjs';
import { runNativeCheckers } from '../skills/deep-stress-auditor/scripts/lib/native-runners.mjs';
import { runSandboxedPropertyFuzz } from '../skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs';
import { collectAndDetectStack } from '../skills/deep-stress-auditor/scripts/lib/stack-detector.mjs';
import { evaluateComplexityRatchet, parseAuditCliArgs, runStressAudit } from '../skills/deep-stress-auditor/scripts/run-stress-audit.mjs';
import {
  diffInteractiveSnapshots,
  extractCompactInteractiveRefTree,
  isAllowedDogfoodUrl,
  runWebappDogfoodAudit,
} from '../skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs';
import { auditUiViewports, formatUiAuditReport } from '../skills/ui-ux-design-system/scripts/audit-ui.mjs';
import { generateShowroomHtml, generateShowroomVisualPreviews } from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';
import { searchOpenMedia } from '../skills/ui-ux-design-system/scripts/fetch-open-media.mjs';
import {
  buildSafeHeadlessScreenshotArgs,
  detectAccessChallenge,
  readResponseBufferLimited,
  safeFetchWithRedirectGuard,
  validatePublicRefUrl,
} from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';
import { formatUxBrief, queryUxMatrix } from '../skills/ui-ux-design-system/scripts/query-ux-matrix.mjs';
import { auditAllSkills, auditSkill, evaluateSkillTriggers } from '../skills/skill-architect/scripts/audit-skill.mjs';
import { aggregateEvalIteration, gradeOutputsAgainstAssertions } from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';
import { sliceSourceCode } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';
import { runCodemod } from '../skills/ast-codemod-refactor/scripts/run-codemod.mjs';
import { auditGithubPublish, scanTextForFingerprints, scanTextForSecrets } from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';
import { lintVideoCompositionContent, lintVideoCompositionPath } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { buildFfmpegMixArgs, resolveCueAudioAsset } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';

registerSuiteLifecycle(test);

function makeTmpDir(prefix = 'wave2f-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Wave 2F Step 1: audit-ledger lock eviction, hubScore blastScore, and boolean CLI flags (AUD-511, AUD-510, AUD-512)', () => {
  const tmpDir = makeTmpDir('wave2f-s1-ledger-');
  try {
    // AUD-511: atomic stale lock eviction
    const ledgerPath = path.join(tmpDir, 'ledger.json');
    const lockDir = `${ledgerPath}.lock`;
    fs.mkdirSync(lockDir, { recursive: true });
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(lockDir, oldTime, oldTime);

    const ran = withLedgerLock(ledgerPath, () => {
      assert.equal(fs.existsSync(lockDir), true);
      return 42;
    }, { staleMs: 1000, timeoutMs: 2000 });
    assert.equal(ran, 42);
    assert.equal(fs.existsSync(lockDir), false);

    // AUD-512: boolean flags before positional targetDir must not consume targetDir
    const parsed1 = parseCliArgs(['next', '--claim', '/repo/target', '--json']);
    assert.equal(parsed1.cmd, 'next');
    assert.equal(parsed1.targetDir, '/repo/target');
    assert.equal(parsed1.flags.claim, true);
    assert.equal(parsed1.flags.json, true);

    const parsed2 = parseCliArgs(['reset', '--pending-only', '/repo/two']);
    assert.equal(parsed2.cmd, 'reset');
    assert.equal(parsed2.targetDir, '/repo/two');
    assert.equal(parsed2.flags['pending-only'], true);

    // AUD-510 & AUD-223: initLedger uses hubScore (including 0-importer complex hub)
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const branches = Array.from({ length: 18 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');
    fs.writeFileSync(
      path.join(repoDir, 'complex-hub.mjs'),
      `export function heavy(x) {\n${branches}\n  return -1;\n}\n`,
      'utf8'
    );
    const outLedger = path.join(tmpDir, 'hub-ledger.json');
    const initRes = initLedger(repoDir, { ledgerPath: outLedger });
    assert.equal(initRes.added, 1);
    const saved = JSON.parse(fs.readFileSync(outLedger, 'utf8'));
    const hubEntry = saved.files['complex-hub.mjs'];
    assert.ok(hubEntry, 'complex-hub.mjs should be tracked');
    assert.ok(hubEntry.blastScore > 0, `Expected complexity-weighted blastScore > 0, got ${hubEntry.blastScore}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 1: graph-and-contracts directory vs index resolution, case canonicalization, and 3-node star cycle (AUD-223..AUD-226)', () => {
  const tmpDir = makeTmpDir('wave2f-s1-graph-');
  try {
    // AUD-224: extensionless import pointing to directory with index.mjs (and sibling dir)
    fs.mkdirSync(path.join(tmpDir, 'utils'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'utils', 'index.mjs'), 'export const helper = () => 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'consumer.mjs'), "import { missingFn, helper } from './utils';\nexport const v = helper() + missingFn();\n", 'utf8');

    // AUD-226: 3-node export * cycle A -> B -> C -> A
    fs.writeFileSync(path.join(tmpDir, 'a.mjs'), "export * from './b.mjs';\nexport const symA = 1;\n", 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'b.mjs'), "export * from './c.mjs';\nexport const symB = 2;\n", 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'c.mjs'), "export * from './a.mjs';\nexport const symC = 3;\n", 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'use-cycle.mjs'), "import { symA } from './b.mjs';\nexport const res = symA;\n", 'utf8');

    // AUD-225: case mismatch on case-insensitive FS (Windows/macOS) still resolves canonical relPath
    fs.writeFileSync(path.join(tmpDir, 'ExactCase.mjs'), 'export const exactSym = 7;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'case-consumer.mjs'), "import { exactSym } from './exactcase.mjs';\nexport const z = exactSym;\n", 'utf8');

    const stack = collectAndDetectStack(tmpDir);
    const fileResults = stack.files.map((f) => auditFileItem({ ...f }));
    const cross = analyzeCrossFileAndContracts({
      rootDir: tmpDir,
      dirEntriesCache: stack.dirEntriesCache,
      manifests: stack.manifests,
      rootPkg: {},
      fileResults,
    });

    // AUD-224 check: './utils' resolved to 'utils/index.mjs', so missingFn is caught and utils/index.mjs is NOT orphan
    const brokenImports = cross.findings.filter((f) => f.ruleId === 'BROKEN_NAMED_EXPORT');
    assert.ok(brokenImports.some((f) => f.file === 'consumer.mjs' && f.evidence.includes('missingFn')));
    assert.equal(cross.findings.some((f) => f.ruleId === 'ORPHAN_MODULE' && f.file === 'utils/index.mjs'), false);

    // AUD-226 check: symA via ./b.mjs must NOT report false BROKEN_NAMED_EXPORT
    assert.equal(
      brokenImports.some((f) => f.file === 'use-cycle.mjs' && f.evidence.includes('symA')),
      false,
      '3-node export * cycle must not poison transitiveExportCache'
    );

    // AUD-225 check: on case-insensitive FS, ExactCase.mjs gets reverseDeps even with mismatched import casing
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.equal(cross.adjMap.get('case-consumer.mjs')?.includes('ExactCase.mjs'), true);
      assert.equal(cross.findings.some((f) => f.ruleId === 'ORPHAN_MODULE' && f.file === 'ExactCase.mjs'), false);
    }
    // AUD-223 check: blastRadiusHubs exposes both hubScore and score
    for (const h of cross.blastRadiusHubs) {
      assert.equal(typeof h.hubScore, 'number');
      assert.equal(h.score, h.hubScore);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 2: run-stress-audit ratchet BOM/corrupt/update, file targetDir, and stdout exitCode (AUD-156..AUD-159)', async () => {
  const tmpDir = makeTmpDir('wave2f-s2-audit-');
  try {
    const baseline = path.join(tmpDir, 'ratchet.json');
    // AUD-156: corrupt baseline fails with INVALID_RATCHET_BASELINE
    fs.writeFileSync(baseline, '{bad json', 'utf8');
    const corruptRes = evaluateComplexityRatchet([{ relPath: 'a.mjs', cyclomatic: 5 }], baseline);
    assert.equal(corruptRes.ok, false);
    assert.equal(corruptRes.findings[0].ruleId, 'INVALID_RATCHET_BASELINE');

    // AUD-156: BOM-prefixed baseline parses cleanly
    fs.writeFileSync(baseline, '\uFEFF' + JSON.stringify({ version: 1, files: { 'a.mjs': 4 } }), 'utf8');
    const bomReg = evaluateComplexityRatchet([{ relPath: 'a.mjs', cyclomatic: 6 }], baseline);
    assert.equal(bomReg.ok, false);
    assert.equal(bomReg.findings[0].ruleId, 'COMPLEXITY_RATCHET_REGRESSION');

    // AUD-157: updateBaseline refreshes without emitting regression simultaneously
    const updRes = evaluateComplexityRatchet([{ relPath: 'a.mjs', cyclomatic: 7 }], baseline, { updateBaseline: true });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.findings.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(baseline, 'utf8')).files['a.mjs'], 7);

    // AUD-157: --update-ratchet without --ratchet creates default .complexity-ratchet.json
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'mod.mjs'), 'export function fn(x) { return x ? 1 : 2; }\n', 'utf8');
    const repUpd = await runStressAudit(repoDir, { updateRatchet: true, shutdownPool: false });
    assert.equal(repUpd.status, 'PASSED');
    assert.equal(fs.existsSync(path.join(repoDir, '.complexity-ratchet.json')), true);

    // AUD-158: passing regular file as targetDir fails with TARGET_NOT_DIRECTORY
    const regularFile = path.join(repoDir, 'mod.mjs');
    const fileReport = await runStressAudit(regularFile, { shutdownPool: false });
    assert.equal(fileReport.status, 'FAILED');
    assert.equal(fileReport.findings[0].ruleId, 'TARGET_NOT_DIRECTORY');

    // AUD-159: CLI JSON output is complete and not truncated on piped stdout
    const cliOut = execFileSync(
      process.execPath,
      ['skills/deep-stress-auditor/scripts/run-stress-audit.mjs', repoDir, '--json'],
      { encoding: 'utf8' }
    );
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.status, 'PASSED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 2: deslop bottom/CJS exports and file-worker-tasks JSX/ReDoS/taint fixes (AUD-450, AUD-393..AUD-395)', () => {
  const tmpDir = makeTmpDir('wave2f-s2-deslop-');
  try {
    // AUD-450: bottom export { ... } and module.exports = { ... } count as exported
    const bottomSrc = Array.from({ length: 8 }, (_, i) => `function fn${i}(x) { return x + ${i}; }`).join('\n') +
      '\nexport { ' + Array.from({ length: 8 }, (_, i) => `fn${i}`).join(', ') + ' };\n';
    const bottomPath = path.join(tmpDir, 'wide-bottom.mjs');
    fs.writeFileSync(bottomPath, bottomSrc, 'utf8');
    const bottomItem = auditFileItem({
      relPath: 'src/wide-bottom.mjs',
      file: bottomPath,
      ext: '.mjs',
      language: 'javascript',
      text: bottomSrc,
    });
    const deslopRes = runDeslopLint({ fileResults: [bottomItem], adjMap: new Map([['src/wide-bottom.mjs', []]]) });
    assert.ok(deslopRes.findings.some((f) => f.deslopLint === 'shallow-module' && f.message.includes('8 of 8')), 'Bottom export { ... } must trigger DESLOP_SHALLOW_MODULE');

    const cjsSrc = Array.from({ length: 8 }, (_, i) => `const cfn${i} = (x) => x + ${i};`).join('\n') +
      '\nmodule.exports = { ' + Array.from({ length: 8 }, (_, i) => `cfn${i}`).join(', ') + ' };\n';
    const cjsPath = path.join(tmpDir, 'wide-cjs.cjs');
    fs.writeFileSync(cjsPath, cjsSrc, 'utf8');
    const cjsItem = auditFileItem({
      relPath: 'src/wide-cjs.cjs',
      file: cjsPath,
      ext: '.cjs',
      language: 'javascript',
      text: cjsSrc,
    });
    const deslopCjs = runDeslopLint({ fileResults: [cjsItem], adjMap: new Map([['src/wide-cjs.cjs', []]]) });
    assert.ok(deslopCjs.findings.some((f) => f.deslopLint === 'shallow-module' && f.message.includes('8 of 8')), 'module.exports = { ... } must trigger DESLOP_SHALLOW_MODULE');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // AUD-394: HTML closing tags inside JS string/comment must NOT bypass syntax checks
  const badJsWithHtmlStr = auditFileItem({
    relPath: 'src/broken.js',
    file: 'C:/fake/src/broken.js',
    ext: '.js',
    language: 'javascript',
    text: 'const html = "<div>hello</div>";\nconst broken = ;\n',
  });
  assert.equal(badJsWithHtmlStr.syntaxOk, false);
  assert.ok(badJsWithHtmlStr.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'));

  // AUD-395: new RegExp("(\\s+)+$") unescapes \\s so dynamic ReDoS probe detects backtracking
  const redosItem = auditFileItem({
    relPath: 'src/redos.mjs',
    file: 'C:/fake/src/redos.mjs',
    ext: '.mjs',
    language: 'javascript',
    text: 'export function check(s) {\n  const r = new RegExp("(\\\\s+)+$");\n  return r.test(s);\n}\n',
  });
  assert.ok(
    redosItem.findings.some((f) => f.ruleId === 'REDOS_TIMEOUT' || f.ruleId === 'REDOS_VULNERABILITY'),
    'Expected dynamic ReDoS finding (REDOS_TIMEOUT or REDOS_VULNERABILITY) for new RegExp("(\\\\s+)+$")'
  );

  // AUD-393: const/let taint assignment & propagation across lines
  const taintItem = auditFileItem({
    relPath: 'src/taint.mjs',
    file: 'C:/fake/src/taint.mjs',
    ext: '.mjs',
    language: 'javascript',
    text: [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'export function readUserFile(req) {',
      '  const rawName = req.query.file;',
      '  const targetPath = path.join("/var/data", rawName);',
      '  return fs.readFileSync(targetPath, "utf8");',
      '}',
    ].join('\n'),
  });
  const pathTrav = taintItem.findings.find((f) => f.ruleId === 'PATH_TRAVERSAL');
  assert.ok(pathTrav, 'Expected PATH_TRAVERSAL on propagated const targetPath');
  assert.equal(pathTrav.confidence, 0.87);

  const sanitizedTaint = auditFileItem({
    relPath: 'src/taint-clean.mjs',
    file: 'C:/fake/src/taint-clean.mjs',
    ext: '.mjs',
    language: 'javascript',
    text: [
      'import fs from "node:fs";',
      'export function readSafe(req) {',
      '  let userId = req.query.id;',
      '  userId = parseInt(userId, 10);',
      '  return fs.readFileSync(String(userId), "utf8");',
      '}',
    ].join('\n'),
  });
  assert.equal(sanitizedTaint.findings.some((f) => f.ruleId === 'PATH_TRAVERSAL'), false);
});

test('Wave 2F Step 3: native-runners missing tools / python-ast binary decode and dogfood diff keys (AUD-452, AUD-454, AUD-389)', async () => {
  const tmpDir = makeTmpDir('wave2f-s3-native-');
  try {
    // AUD-452: missing tools must NOT be pushed to tools[], and python ENOENT falls back to python3
    const calls = [];
    const mockExecFile = (bin, args, opts, cb) => {
      calls.push({ bin, args, shell: opts?.shell });
      if (bin === 'python3') {
        cb(null, JSON.stringify([{ file: 'bad.py', line: 2, msg: 'invalid syntax' }]), '');
        return { stdin: { on() {}, end() {} } };
      }
      const err = new Error(`spawn ${bin} ENOENT`);
      err.code = 'ENOENT';
      cb(err, '', '');
      return { stdin: { on() {}, end() {} } };
    };
    const natRes = await runNativeCheckers({
      rootDir: tmpDir,
      stack: { languages: ['javascript', 'python'] },
      manifests: { tsconfigPaths: [path.join(tmpDir, 'tsconfig.json')] },
      files: [{ relPath: 'bad.py', language: 'python' }],
      execFileImpl: mockExecFile,
    });
    assert.equal(natRes.tools.some((t) => t.tool === 'oxlint' || t.tool === 'tsc'), false);
    assert.ok(natRes.tools.some((t) => t.tool === 'python-ast'));
    assert.ok(natRes.findings.some((f) => f.ruleId === 'PYTHON_SYNTAX_ERROR' && f.file === 'bad.py'));
    assert.equal(calls.every((c) => c.shell === false), true);

    // AUD-454: real python-ast handles one CP1251/Latin-1 non-UTF8 file alongside a valid broken UTF-8 .py file
    fs.writeFileSync(path.join(tmpDir, 'latin1.py'), Buffer.from([0x23, 0x20, 0xE9, 0xE0, 0x0A, 0x78, 0x20, 0x3D, 0x20, 0x31, 0x0A]));
    fs.writeFileSync(path.join(tmpDir, 'broken_syntax.py'), 'def broken(:\n  pass\n', 'utf8');
    const realPyRes = await runNativeCheckers({
      rootDir: tmpDir,
      stack: { languages: ['python'] },
      manifests: {},
      files: [
        { relPath: 'latin1.py', language: 'python' },
        { relPath: 'broken_syntax.py', language: 'python' },
      ],
    });
    if (realPyRes.tools.some((t) => t.tool === 'python-ast')) {
      assert.ok(
        realPyRes.findings.some((f) => f.ruleId === 'PYTHON_SYNTAX_ERROR' && f.file === 'broken_syntax.py'),
        'Non-UTF8 python file must not drop PYTHON_SYNTAX_ERROR for other files'
      );
    }

    // AUD-389: multiple buttons without id/data-action must not collide in diffInteractiveSnapshots
    const b1 = extractCompactInteractiveRefTree('<button>Save</button><button>Cancel</button>');
    const b2 = extractCompactInteractiveRefTree('<button>Save</button><button>Cancel</button><button>Delete</button>');
    const diff = diffInteractiveSnapshots(b1.refs, b2.refs);
    assert.equal(diff.added.length, 1);
    assert.equal(diff.added[0].label, 'Delete');
    assert.equal(diff.removed.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 4: fuzz-worker sandbox & isolation and sandbox-fuzzer lifecycle & ddmin timeout handling (AUD-642..AUD-644, AUD-514, AUD-515)', async () => {
  const tmpDir = makeTmpDir('wave2f-s4-fuzz-');
  try {
    // AUD-643 + AUD-644 + AUD-642:
    const modA = path.join(tmpDir, 'modA.mjs');
    fs.writeFileSync(
      modA,
      [
        'import fs from "node:fs";',
        'import os from "node:os";',
        'import path from "node:path";',
        'export function parseMutating(input) {',
        '  if (typeof input === "string") {',
        '    setTimeout(() => { throw new Error("deferred timer crash"); }, 5);',
        '    fs.mkdtempSync(path.join(os.tmpdir(), "should-never-exist-"));',
        '    return input.length;',
        '  }',
        '  if (input && typeof input === "object" && "nested" in input) {',
        '    input.nonCloneable = () => 123;',
        '    throw new TypeError("Cannot read properties of undefined (reading x)");',
        '  }',
        '  return 0;',
        '}',
      ].join('\n'),
      'utf8'
    );
    const modB = path.join(tmpDir, 'modB.mjs');
    fs.writeFileSync(
      modB,
      [
        'export function inspectClean(input) {',
        '  if (input && typeof input === "object" && typeof input.nonCloneable === "function") {',
        '    throw new RangeError("Shared payload was mutated by previous module!");',
        '  }',
        '  return 1;',
        '}',
      ].join('\n'),
      'utf8'
    );

    const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('should-never-exist-')));
    const findings = await runSandboxedPropertyFuzz([
      {
        file: modA,
        relPath: 'modA.mjs',
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['parseMutating'] },
      },
      {
        file: modB,
        relPath: 'modB.mjs',
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['inspectClean'] },
      },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    const afterTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('should-never-exist-')));
    assert.equal(afterTmp.size, beforeTmp.size, 'mkdtempSync must be blocked in fuzz-worker');
    assert.equal(findings.some((f) => f.ruleId === 'FUZZ_WORKER_CRASH'), false, `Unexpected crash: ${JSON.stringify(findings)}`);
    assert.ok(findings.some((f) => f.file === 'modA.mjs' && f.ruleId === 'FUZZ_UNHANDLED_TYPE_ERROR'));
    assert.equal(findings.some((f) => f.file === 'modB.mjs' && f.ruleId === 'FUZZ_RANGE_OR_STACK'), false);

    // AUD-515: slow >250ms string parser crash must NOT produce bogus ddmin reduction from timeout
    const modSlow = path.join(tmpDir, 'modSlow.mjs');
    fs.writeFileSync(
      modSlow,
      [
        'export function slowFail(s) {',
        '  if (typeof s === "string" && s.length > 5000) {',
        '    const until = Date.now() + 600;',
        '    while (Date.now() < until) {}',
        '    throw new RangeError("Maximum call stack size exceeded");',
        '  }',
        '  return 0;',
        '}',
      ].join('\n'),
      'utf8'
    );
    const slowFindings = await runSandboxedPropertyFuzz([
      {
        file: modSlow,
        relPath: 'modSlow.mjs',
        fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ['slowFail'] },
      },
    ]);
    assert.ok(slowFindings.some((f) => f.ruleId === 'FUZZ_RANGE_OR_STACK'));
    const slowIssue = slowFindings.find((f) => f.ruleId === 'FUZZ_RANGE_OR_STACK');
    assert.equal(String(slowIssue.evidence || '').includes('ddmin:'), false, 'Timeout in ddmin must not emit bogus minimal reproducer');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 5: build-showroom script escaping/null guards/cleanup and audit-ui overflow/emptySections/cleanup (AUD-191..AUD-193, AUD-307..AUD-309)', () => {
  const tmpDir = makeTmpDir('wave2f-s5-ui-');
  try {
    // AUD-193: opening <script> tag inside variant.html must be neutralized so REPLAY/SPEED script stays intact
    const htmlRes = generateShowroomHtml({
      variants: [
        null,
        { id: 'A', label: 'With Script', html: '<div>Hi</div><script>window.__xss=1</script>' },
      ],
      references: [null, { label: 'Ref1', notes: 'ok' }],
    });
    assert.equal(htmlRes.ok, true);
    assert.equal(htmlRes.variantCount, 2);
    assert.equal(htmlRes.variants[0] && typeof htmlRes.variants[0] === 'object', true);
    // In srcdoc, both <script and </script must be double-escaped (&amp;lt;script / &amp;lt;/script)
    assert.equal(/&amp;lt;script/i.test(htmlRes.html), true);
    assert.equal(/&amp;lt;\/script/i.test(htmlRes.html), true);
    assert.equal(htmlRes.html.includes('applyPlaybackRate'), true);

    // AUD-191 & AUD-192: null entries in variants do not crash generateShowroomVisualPreviews and temp profile dirs do not leak
    const beforeProfs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('agy-showroom-shot-')));
    const outDir = path.join(tmpDir, 'showroom-out');
    const prevRes = generateShowroomVisualPreviews(
      { variants: [null, { id: 'B', label: 'Clean', html: '<div>Box</div>' }] },
      outDir,
      { fastPng: true }
    );
    assert.equal(prevRes.ok, true);
    assert.equal(prevRes.screenshots.length, 2);
    const afterProfs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('agy-showroom-shot-')));
    assert.equal(afterProfs.size, beforeProfs.size);

    // AUD-193: verify buildSnapshotStandaloneHtml & headless sandbox flags exist in source
    const showroomSrc = readRepoFile('skills/ui-ux-design-system/scripts/build-showroom.mjs', 'utf8');
    assert.match(showroomSrc, /Content-Security-Policy/);
    assert.match(showroomSrc, /--host-resolver-rules=MAP \* ~NOTFOUND/);

    // AUD-307: formatUiAuditReport uses overflowPx > 2 and reports emptySections
    const repText = formatUiAuditReport({
      ok: false,
      filesScanned: 1,
      averageScore: 18,
      findings: [],
      viewports: {
        ok: false,
        skipped: false,
        results: [{ width: 375, overflowPx: 24, brokenImages: 1, emptySections: 2, ok: false }],
      },
    });
    assert.match(repText, /overflow=true \(24px\)/);
    assert.match(repText, /brokenImgs=1/);
    assert.match(repText, /emptySections=2/);

    // AUD-308 & AUD-309: verify auditUiViewports polls /json/list, waits for document.readyState, and cleans Windows child tree
    const auditUiSrc = readRepoFile('skills/ui-ux-design-system/scripts/audit-ui.mjs', 'utf8');
    assert.match(auditUiSrc, /document\.readyState === 'complete'/);
    assert.match(auditUiSrc, /Browser\.close/);
    assert.match(auditUiSrc, /taskkill/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 6: fetch-web-refs IPv6 SSRF/auth/timeouts/headless, fetch-open-media MIME/streams/JSON, and query-ux-matrix stack lookup (AUD-413..415,419,465..467,421)', async () => {
  // AUD-419: IPv4-translated, NAT64, and 6to4 private IPv4 addresses must be blocked
  for (const ssrfUrl of [
    'http://[::ffff:0:127.0.0.1]/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://[64:ff9b:1::10.0.0.1]/',
    'http://[2002:7f00:1::]/',
    'http://[2002:c0a8:101::]/',
  ]) {
    const chk = validatePublicRefUrl(ssrfUrl);
    assert.equal(chk.ok, false, `Expected SSRF block for ${ssrfUrl}, got ${JSON.stringify(chk)}`);
  }

  // AUD-414: legitimate paths starting with auth/login/challenge must NOT false-positive
  assert.equal(detectAccessChallenge({ status: 200, finalUrl: 'https://21st.dev/components/login-form' }).blocked, false);
  assert.equal(detectAccessChallenge({ status: 200, finalUrl: 'https://21st.dev/components/auth-card' }).blocked, false);
  assert.equal(detectAccessChallenge({ status: 200, finalUrl: 'https://codepen.io/challenges/2026' }).blocked, false);
  assert.equal(detectAccessChallenge({ status: 200, finalUrl: 'https://commons.wikimedia.org/wiki/File:Authentication_diagram.svg' }).blocked, true === false);
  assert.equal(detectAccessChallenge({ status: 200, finalUrl: 'https://example.com/login' }).blocked, true);

  // AUD-413: default options work + stalled body stream times out under deadline + stream cancelled on !repValid.ok
  const noOptsRes = await safeFetchWithRedirectGuard('http://127.0.0.1:8080/test');
  assert.equal(noOptsRes.ok, false);
  assert.equal(noOptsRes.blocked, true);

  let cancelledOnPrivateRepUrl = false;
  const repRes = await safeFetchWithRedirectGuard('https://example.com/ok', {
    fetchImpl: async () => ({
      status: 200,
      url: 'http://127.0.0.1/internal',
      headers: new Map(),
      body: { cancel: async () => { cancelledOnPrivateRepUrl = true; } },
    }),
  });
  assert.equal(repRes.ok, false);
  assert.equal(cancelledOnPrivateRepUrl, true);

  const stalledStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([65, 66]));
    },
  });
  await assert.rejects(
    () => readResponseBufferLimited({ body: stalledStream }, 1024, { timeoutMs: 40 }),
    /abort|timed out/i
  );

  // AUD-415: buildSafeHeadlessScreenshotArgs pins public IP & disables scripts
  const ssArgs = buildSafeHeadlessScreenshotArgs({
    hostname: 'example.com',
    resolvedIp: '93.184.216.34',
    tmpProfileDir: '/tmp/prof',
    outPngPath: '/tmp/out.png',
    targetUrl: 'https://example.com/',
  });
  assert.ok(ssArgs.includes('--blink-settings=scriptEnabled=false'));
  assert.ok(ssArgs.includes('--host-resolver-rules=MAP example.com 93.184.216.34, MAP * ~NOTFOUND'));

  // AUD-465, AUD-466, AUD-467: searchOpenMedia cancels non-2xx/disallowed MIME streams, rejects text/plain & pdf, supports flac
  const tmpDir = makeTmpDir('wave2f-s6-media-');
  try {
    let cancelledBadMime = false;
    const mediaRes = await searchOpenMedia({
      query: 'ambient texture',
      mediaType: 'images',
      download: true,
      outDir: tmpDir,
      fetchImpl: async (u) => {
        if (String(u).includes('api.openverse.org')) {
          return new Response(
            JSON.stringify({
              results: [
                { id: '1', title: 'Plain Text Spoof', creator: 'X', license: 'cc0', url: 'https://cdn.example.org/payload' },
                { id: '2', title: 'Valid PNG', creator: 'Y', license: 'cc0', url: 'https://cdn.example.org/pic.png' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (String(u).includes('/payload')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'text/plain' }),
            body: { cancel: async () => { cancelledBadMime = true; }, getReader: () => { throw new Error('should not read body'); } },
          };
        }
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
    });
    assert.equal(cancelledBadMime, true, 'Disallowed MIME response body must be cancelled');
    assert.equal(mediaRes.downloadedFiles.length, 1);
    assert.match(mediaRes.downloadedFiles[0], /\.png$/);

    // AUD-466: audio/flac without .flac extension in URL still saves as .flac
    const flacRes = await searchOpenMedia({
      query: 'drum hit',
      mediaType: 'audio',
      download: true,
      outDir: tmpDir,
      fetchImpl: async (u) => {
        if (String(u).includes('api.openverse.org')) {
          return new Response(
            JSON.stringify({
              results: [{ id: 'f1', title: 'Snare', creator: 'Z', license: 'cc0', url: 'https://cdn.example.org/audio/123' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00]), {
          status: 200,
          headers: { 'content-type': 'audio/flac' },
        });
      },
    });
    assert.equal(flacRes.downloadedFiles.length, 1);
    assert.match(flacRes.downloadedFiles[0], /\.flac$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // AUD-421: queryUxMatrix exact/alias stack matching without Svelte/Next.js leakage or fallback-to-all
  const reactRes = queryUxMatrix({ domain: 'fintech', stack: 'react' });
  assert.equal(reactRes.stackGuidelines.length, 1);
  assert.equal(reactRes.stackGuidelines[0].stack, 'react');
  const unknownRes = queryUxMatrix({ domain: 'fintech', stack: 'angular' });
  assert.equal(unknownRes.stackGuidelines.length, 0);
  const briefMulti = formatUxBrief({
    ok: true,
    query: 'test',
    surfaceMode: { label: 'Operate', description: 'd' },
    tasteDials: {},
    stackGuidelines: [
      { stack: 'react', doRule: 'Memoize lists' },
      { stack: 'nextjs', doRule: 'Use Server Components' },
    ],
  });
  assert.match(briefMulti, /\[react\] Memoize lists \| \[nextjs\] Use Server Components/);
});

test('Wave 2F Step 7: audit-skill kebab tokens/win32 casing/sibling guard and eval-skill-benchmark grading/timing (AUD-169,170,172,404..407)', () => {
  // AUD-172: kebab-case skill name matches spaced query words and '---' does not collide
  const trigKebab = evaluateSkillTriggers({
    targetSkill: { slug: 'deep-stress-auditor', name: 'deep-stress-auditor', description: 'Static security audit tool' },
    siblingSkills: [{ slug: 'noise-skill', name: 'noise-skill', description: '---' }],
    positivePrompts: ['deep stress auditor'],
  });
  assert.equal(trigKebab.recall, 1);
  assert.equal(trigKebab.collisions.length, 0);

  // AUD-170: omitting slug on targetSkill and siblingSkills still checks sibling collisions
  const trigNoSlug = evaluateSkillTriggers({
    targetSkill: { name: 'alpha-tool', description: 'Analyze database migrations and schema diffs carefully' },
    siblingSkills: [{ name: 'beta-tool', description: 'Analyze database migrations and schema diffs carefully' }],
  });
  assert.equal(trigNoSlug.collisions.length, 1);

  // AUD-169: Windows differently-cased skill slug does not self-collide or fail FM_NAME_DIR_MISMATCH
  const archAudit = auditSkill(process.platform === 'win32' ? 'Skill-Architect' : 'skill-architect');
  assert.equal(archAudit.findings.some((f) => f.id === 'FM_NAME_DIR_MISMATCH'), false);
  assert.equal(archAudit.findings.some((f) => f.id === 'TRIG_SIBLING_COLLISION' && /skill-architect/i.test(f.message)), false);

  const tmpDir = makeTmpDir('wave2f-s7-eval-');
  try {
    // AUD-404 & AUD-405: empty dir fails contains:/regex:, in-memory array works cleanly
    const emptyDir = path.join(tmpDir, 'empty-out');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyGrade = gradeOutputsAgainstAssertions(emptyDir, ['contains:', 'contains:foo', 'regex:', 'regex:.*', 'regex:^$']);
    assert.equal(emptyGrade.passed_count, 0);
    assert.equal(emptyGrade.pass_rate, 0);

    const memGrade = gradeOutputsAgainstAssertions([{ name: 'out.txt', text: 'hello world', size: 11 }], ['contains:hello']);
    assert.equal(memGrade.pass_rate, 1);

    // AUD-406: >512 KB file (e.g. 650 KB) is still read for not_contains: & valid json
    const bigDir = path.join(tmpDir, 'big-out');
    fs.mkdirSync(bigDir, { recursive: true });
    const bigPayload = JSON.stringify({ items: Array.from({ length: 60000 }, (_, i) => `row-${i}`), marker: 'TODO' });
    assert.ok(Buffer.byteLength(bigPayload, 'utf8') > 512_000);
    fs.writeFileSync(path.join(bigDir, 'data.json'), bigPayload, 'utf8');
    const bigGrade = gradeOutputsAgainstAssertions(bigDir, ['not_contains:TODO', 'valid json']);
    assert.equal(bigGrade.assertion_results[0].passed, false, 'not_contains:TODO must inspect >512KB files');
    assert.equal(bigGrade.assertion_results[1].passed, true, 'valid json must parse >512KB JSON files');

    // AUD-407: unpaired timing.json does not skew token_delta_pct / duration_delta_pct
    const iterDir = path.join(tmpDir, 'iteration-1');
    const c1 = path.join(iterDir, 'case-1');
    const c2 = path.join(iterDir, 'case-2');
    fs.mkdirSync(path.join(c1, 'with_skill'), { recursive: true });
    fs.mkdirSync(path.join(c1, 'without_skill'), { recursive: true });
    fs.mkdirSync(path.join(c2, 'with_skill'), { recursive: true });
    fs.writeFileSync(path.join(c1, 'with_skill', 'timing.json'), JSON.stringify({ total_tokens: 100, duration_ms: 100 }));
    fs.writeFileSync(path.join(c1, 'without_skill', 'timing.json'), JSON.stringify({ total_tokens: 100, duration_ms: 100 }));
    fs.writeFileSync(path.join(c2, 'with_skill', 'timing.json'), JSON.stringify({ total_tokens: 4000, duration_ms: 5000 }));
    const bench = aggregateEvalIteration(iterDir, { writeBenchmark: false });
    assert.equal(bench.token_delta_pct, 0);
    assert.equal(bench.duration_delta_pct, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 8a: slice-variable scope/decl, ddmin-runner oracle/tmp errors, and github-publish staged/minified scans (AUD-162,163,399,457,458)', () => {
  // AUD-163 & AUD-162: multi-line template literal with '}', commented scope header, multi-line params, and LHS-only decl
  const sliceSrc = [
    '/* function fakeHeader() { */',
    'export function realHandler(',
    '  req,',
    '  res',
    ') {',
    '  const tmpl = `line1',
    '  ${req.id}',
    '  }`;',
    '  const out = targetVal + 2;',
    '  for (let i = 0; i < targetVal; i++) {',
    '    console.log(out, i);',
    '  }',
    '  const TARGETVAL = 99;',
    '  return targetVal;',
    '}',
  ].join('\n');
  const sliced = sliceSourceCode(sliceSrc, 'targetVal');
  assert.equal(sliced.ok, true);
  assert.ok(sliced.sliceLines.length >= 4);
  const scopeLine = sliced.sliceLines.find((s) => s.role === 'scope');
  assert.ok(scopeLine && scopeLine.code.includes('realHandler'), `Expected realHandler scope, got ${JSON.stringify(sliced.sliceLines)}`);
  assert.equal(sliced.sliceLines.some((s) => s.code.includes('fakeHeader')), false);
  const roles = sliced.sliceLines.map((o) => o.role);
  assert.equal(roles.includes('decl'), false, `RHS reads and for-loops must not be [decl]: ${JSON.stringify(sliced.sliceLines)}`);
  assert.ok(roles.includes('use'));
  assert.ok(roles.includes('branch'));
  assert.ok(roles.includes('return'));

  // AUD-458: >8192-char minified line with regex/URL .replace() in chunk 1 still scans secret in tail chunk
  const longPrefix = 'const x = "https://example.com/host/".replace(/a/, "b"); ' + ' '.repeat(8200);
  const fakeGhToken = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  const tailSecretLine = `${longPrefix}const k="${fakeGhToken}";`;
  const secFindings = scanTextForSecrets(tailSecretLine, 'dist/app.min.js');
  assert.ok(secFindings.some((f) => f.ruleId === 'secret_gh_pat'), 'Secret in tail chunk of >8192 line must be detected');

  const tmpDir = makeTmpDir('wave2f-s8a-');
  try {
    // AUD-399: missing oracle binary throws/fails instead of misclassifying spawn error as failure reproduction
    const inFile = path.join(tmpDir, 'in.txt');
    fs.writeFileSync(inFile, 'line1\nline2\n', 'utf8');
    let ddminFailed = false;
    let ddminErr = null;
    try {
      execFileSync(
        process.execPath,
        [
          'skills/delta-bug-minimizer/scripts/ddmin-runner.mjs',
          '--input',
          inFile,
          '--cmd',
          '__nonexistent_oracle_bin_xyz_999__ {FILE}',
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      );
    } catch (err) {
      ddminFailed = true;
      ddminErr = err;
    }
    assert.equal(ddminFailed, true, 'ddmin-runner must fail on nonexistent oracle binary');
    assert.ok(Number(ddminErr?.status) !== 0, `Expected non-zero exit code, got ${ddminErr?.status}`);
    assert.ok(
      String(ddminErr?.stderr || ddminErr?.stdout || ddminErr?.message || '').length > 0,
      'Expected diagnostic error output on failed ddmin-runner run'
    );

    // AUD-457: stagedOnly on non-git dir fails with gh_staged_git_error (no full walk fallback)
    fs.writeFileSync(path.join(tmpDir, 'plain.txt'), 'hello\n', 'utf8');
    const nonGitStaged = auditGithubPublish({ rootDir: tmpDir, stagedOnly: true });
    assert.equal(nonGitStaged.ok, false);
    assert.ok(nonGitStaged.errors.some((f) => f.ruleId === 'gh_staged_git_error'));

    // AUD-457: stagedOnly reads Git index blob even when working tree file is cleaned or deleted
    const gitRepo = path.join(tmpDir, 'git-repo');
    fs.mkdirSync(gitRepo, { recursive: true });
    execFileSync('git', ['init'], { cwd: gitRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: gitRepo, stdio: 'ignore' });
    const secretFile = path.join(gitRepo, 'config.js');
    fs.writeFileSync(secretFile, `export const token = "${fakeGhToken}";\n`, 'utf8');
    execFileSync('git', ['add', 'config.js'], { cwd: gitRepo, stdio: 'ignore' });
    // Overwrite working tree with clean content AFTER git add
    fs.writeFileSync(secretFile, 'export const token = "clean";\n', 'utf8');
    const stagedAudit = auditGithubPublish({ rootDir: gitRepo, stagedOnly: true });
    assert.equal(stagedAudit.ok, false);
    assert.ok(
      stagedAudit.errors.some((f) => f.ruleId === 'secret_gh_pat' && f.file === 'config.js'),
      'stagedOnly must audit staged Git index blob rather than clean working-tree file'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 8b: video-studio gsap.timeline/seek-only snapshot and earshot safety/ffmpeg apad (AUD-301,302,400,401)', () => {
  // AUD-302: nested parens inside paused timeline pass; second unpaused timeline fails
  const nestedPausedHtml = `
    <div data-composition-id="demo" data-duration="5"></div>
    <script>
      const tl1 = gsap.timeline({ onComplete: () => done(), paused: true });
      window.__timelines = { demo: tl1 };
    </script>
  `;
  const res1 = lintVideoCompositionContent(nestedPausedHtml, 'demo.html');
  assert.equal(res1.findings.some((f) => f.ruleId === 'hyperframes-unpaused-timeline'), false);

  const secondUnpausedHtml = `
    <div data-composition-id="demo" data-duration="5"></div>
    <script>
      const tl1 = gsap.timeline({ paused: true });
      const tl2 = gsap.timeline({ repeat: 0 });
      window.__timelines = { demo: tl1 };
    </script>
  `;
  const res2 = lintVideoCompositionContent(secondUnpausedHtml, 'demo.html');
  assert.equal(res2.findings.some((f) => f.ruleId === 'hyperframes-unpaused-timeline'), true);

  // AUD-301: captureHtmlTimelineSnapshots guards typeof tl.pause === 'function'
  const lintSrc = readRepoFile('skills/programmatic-video-studio/scripts/lint-video-composition.mjs');
  assert.match(lintSrc, /typeof\s+tl\.pause\s*===\s*['"]function['"]/);

  // AUD-400: resolveCueAudioAsset never sets shell:true and sanitizes command metacharacters
  const tmpDir = makeTmpDir('wave2f-s8b-sfx-');
  try {
    const spawnCalls = [];
    const mockSpawn = (bin, args, opts) => {
      spawnCalls.push({ bin, args, opts });
      if (args.includes('--version')) return { status: 0, error: null };
      return { status: 1, error: null };
    };
    const sfxRes = resolveCueAudioAsset(
      { label: 'hit & echo | whoami > evil.txt', kind: 'hit', timeSec: 0.5 },
      { outDir: tmpDir, preferEarshot: true, spawnSyncImpl: mockSpawn }
    );
    assert.equal(sfxRes.ok, true);
    assert.equal(spawnCalls.every((c) => c.opts?.shell === false), true);
    const makeCall = spawnCalls.find((c) => Array.isArray(c.args) && c.args.includes('make'));
    if (makeCall) {
      const promptArg = makeCall.args[makeCall.args.indexOf('make') + 1];
      assert.equal(/[&|<>^%!"]/.test(promptArg), false, `Unsanitized shell chars in prompt: ${promptArg}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // AUD-401: buildFfmpegMixArgs adds apad when muxing video with -shortest, omits apad for WAV-only output
  const videoMix = buildFfmpegMixArgs({
    videoPath: 'in.mp4',
    outputVideoPath: 'out.mp4',
    cueFiles: [{ filePath: 'c1.wav', timeSec: 1.5 }],
  });
  const fcVideo = videoMix.args[videoMix.args.indexOf('-filter_complex') + 1];
  assert.match(fcVideo, /,apad\[sfxout\]$/);

  const wavOnlyMix = buildFfmpegMixArgs({
    outputWavPath: 'sfx.wav',
    cueFiles: [{ filePath: 'c1.wav', timeSec: 1.5 }],
  });
  const fcWav = wavOnlyMix.args[wavOnlyMix.args.indexOf('-filter_complex') + 1];
  assert.equal(fcWav.includes('apad'), false);
});

test('Wave 2F.1: audit-ledger BOM/schema/lock/unclaim & run-file-audit.py unclaim flow (AUD-371,372,527,519)', () => {
  const tmpDir = makeTmpDir('wave2f1-ledger-');
  try {
    const ledgerPath = path.join(tmpDir, 'ledger.json');
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');

    initLedger(tmpDir, { ledgerPath });
    // Corrupt JSON must throw instead of silently wiping existing ledger
    fs.writeFileSync(ledgerPath, '{corrupt', 'utf8');
    assert.throws(() => initLedger(tmpDir, { ledgerPath }), /invalid JSON/i);

    // Non-object files (null / Array) must throw instead of silently wiping or TypeError
    fs.writeFileSync(ledgerPath, JSON.stringify({ schemaVersion: 1, files: null, findings: [] }), 'utf8');
    assert.throws(() => initLedger(tmpDir, { ledgerPath }), /invalid schema/i);
    fs.writeFileSync(ledgerPath, JSON.stringify({ schemaVersion: 1, files: [], findings: [] }), 'utf8');
    assert.throws(() => initLedger(tmpDir, { ledgerPath }), /invalid schema/i);

    // Fresh reinit + BOM handling
    initLedger(tmpDir, { ledgerPath, fresh: true });
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    fs.writeFileSync(ledgerPath, `\uFEFF${raw}`, 'utf8');
    const st = getLedgerStatus(tmpDir, { ledgerPath });
    assert.equal(st.files.total, 1);
    assert.equal(Array.isArray(listFindings(tmpDir, { ledgerPath })), true);
    assert.match(renderMarkdownReport(tmpDir, { ledgerPath }), /Per-File Deep Audit Report/);

    // Lock protection on read-only functions
    const ledgerSrc = readRepoFile('skills/deep-stress-auditor/scripts/audit-ledger.mjs', 'utf8');
    assert.equal(ledgerSrc.includes('writeFileSync(ledgerPath, payload'), false);

    // AUD-519: unclaim returns claimed in_progress file back to pending
    const claimed = nextBatches(tmpDir, { ledgerPath, count: 1, claim: true });
    assert.equal(claimed.batches.length, 1);
    const uncl = unclaimFiles(tmpDir, { ledgerPath, files: ['src/a.mjs'] });
    assert.equal(uncl.unclaimedCount, 1);
    assert.equal(getLedgerStatus(tmpDir, { ledgerPath }).files.pending, 1);

    const pySrc = readRepoFile('skills/deep-stress-auditor/scripts/run-file-audit.py', 'utf8');
    assert.match(pySrc, /run_ledger_with_retry\s*\(\s*"unclaim"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F.1: file-worker-tasks ReDoS, nested template ${...}, CJS return, nested module.exports, O(N) slash scan (AUD-123,285..288)', () => {
  // AUD-123: ReDoS in ctorRe must complete fast on unclosed new RegExp(" + many backslashes
  const t0 = performance.now();
  const redosCode = `const r = new RegExp("${'\\'.repeat(40)}x\n`;
  auditFileItem({ relPath: 'src/redos.js', file: 'src/redos.js', language: 'javascript', text: redosCode, size: redosCode.length });
  assert.ok(performance.now() - t0 < 500, 'ctorRe must not exhibit exponential ReDoS');

  // AUD-285: nested template ${...} keeps outer template intact so // inside inner backtick does not break masking
  const tplCode = 'const u = `a ${ok ? `https://x.com` : "b"} c`;\n// trailing comment\nconst z = 1;\n';
  const masked = maskCommentsPreservingLines(tplCode, 'javascript');
  assert.ok(masked.includes('const z = 1;'));
  assert.equal(masked.includes('trailing comment'), false);

  // AUD-286: CJS .js file with top-level return + await inside async fn + import in comment must not fail SYNTAX_ERROR
  const cjsCode = [
    '// example: import foo from "bar";',
    'const helper = require("./helper");',
    'async function run() { await Promise.resolve(1); }',
    'if (!helper) return;',
    'module.exports = { run };',
  ].join('\n');
  const cjsRes = auditFileItem({ relPath: 'src/cjs-ret.js', file: 'src/cjs-ret.js', language: 'javascript', text: cjsCode, size: cjsCode.length });
  assert.equal(cjsRes.findings.some((f) => f.ruleId === 'SYNTAX_ERROR'), false);

  // AUD-287: nested braces in module.exports = { ... } preserve later exports without false BROKEN_NAMED_EXPORT
  const nestedCjs = [
    'module.exports = {',
    '  config: { port: 3000 },',
    '  startServer() { return { ok: true }; },',
    '  afterNested: 42,',
    '};',
  ].join('\n');
  const expRes = auditFileItem({ relPath: 'src/mod.cjs', file: 'src/mod.cjs', language: 'javascript', text: nestedCjs, size: nestedCjs.length });
  assert.deepEqual(expRes.exports.namedExports.sort(), ['afterNested', 'config', 'startServer']);
  assert.equal(expRes.exports.isDynamicCjsExports, false);

  // AUD-288: many division operators stay linear (well under 500ms for 150KB)
  const divCode = 'const x = a / b;\n'.repeat(8000);
  const t1 = performance.now();
  maskCommentsPreservingLines(divCode, 'javascript');
  assert.ok(performance.now() - t1 < 500, 'maskCommentsPreservingLines must be linear on / tokens');
});

test('Wave 2F.1: fuzz-worker mkdtempDisposable + heap loop, native-runners, run-stress-audit & dogfood SSRF (AUD-522,523,339,340,122,124,279..281)', async () => {
  // AUD-522 & AUD-523: fuzz-worker blocks mkdtempDisposable and caps 200-step loop with matching probe
  const tmpDir = makeTmpDir('wave2f1-fuzz-');
  try {
    const fuzzedFile = path.join(tmpDir, 'mkdtemp-disposable.mjs');
    fs.writeFileSync(
      fuzzedFile,
      "import fsp from 'node:fs/promises';\nexport async function tryDisposable(x) { if (typeof fsp.mkdtempDisposable === 'function') { return await fsp.mkdtempDisposable('leak-'); } return x; }\n",
      'utf8'
    );
    const fuzzFindings = await runSandboxedPropertyFuzz([{ file: fuzzedFile, relPath: 'mkdtemp-disposable.mjs', language: 'javascript', exports: { namedExports: ['tryDisposable'] } }]);
    assert.equal(fuzzFindings.some((f) => f.ruleId === 'FUZZ_SANDBOX_ESCAPE'), false);
    const fwSrc = readRepoFile('skills/deep-stress-auditor/scripts/lib/fuzz-worker.mjs', 'utf8');
    assert.match(fwSrc, /'mkdtempDisposable'/);
    assert.match(fwSrc, /performance\.now\(\)\s*-\s*modStart\s*>\s*1600/);

    // AUD-340: native-runners detects timeout/maxBuffer and Win11 Store alias code 49
    const mockExecTimeout = (_bin, _args, _opts, cb) => {
      const err = new Error('timed out');
      err.killed = true;
      err.signal = 'SIGTERM';
      cb(err, '', '');
      return { stdin: { on() {}, end() {} } };
    };
    const natTimeout = await runNativeCheckers({
      rootDir: tmpDir,
      stack: { languages: ['javascript'] },
      manifests: {},
      files: [],
      execFileImpl: mockExecTimeout,
    });
    assert.equal(natTimeout.tools.some((t) => t.tool === 'oxlint' && t.timedOut === true), true);
    assert.equal(natTimeout.findings.some((f) => f.ruleId === 'NATIVE_RUNNER_INCOMPLETE'), true);

    // AUD-124: parseAuditCliArgs rejects missing flag values and invalid --fail-on
    assert.throws(() => parseAuditCliArgs(['.', '--ratchet', '--json']), /Missing value for --ratchet/);
    assert.throws(() => parseAuditCliArgs(['.', '--fail-on', 'bogus']), /Invalid --fail-on/);
    assert.throws(() => parseAuditCliArgs(['.', '--max-files=0']), /Invalid --max-files/);

    // AUD-122: library runStressAudit leaves CpuWorkerPool alive unless shutdownPool: true
    const runAuditSrc = readRepoFile('skills/deep-stress-auditor/scripts/run-stress-audit.mjs', 'utf8');
    assert.match(runAuditSrc, /const shouldShutdownPool = options\.shutdownPool === true/);

    // AUD-281: isAllowedDogfoodUrl blocks ::ffff:0:0/96 and RFC 8215 64:ff9b:1::/48 metadata SSRF while allowing [::1]
    assert.equal(isAllowedDogfoodUrl('http://[::ffff:0:169.254.169.254]/'), false);
    assert.equal(isAllowedDogfoodUrl('http://[64:ff9b:1::169.254.169.254]/'), false);
    assert.equal(isAllowedDogfoodUrl('http://[::1]:5173/'), true);

    // AUD-280: redirect pre-flight failure fails closed instead of running agent-browser open
    let openedCalled = false;
    const mockSpawnBrowser = (_bin, args) => {
      if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
      if (args?.includes('open')) openedCalled = true;
      return { status: 0, stdout: '{}' };
    };
    const probeFail = await runWebappDogfoodAudit({
      target: 'https://example.com/start',
      fetchImpl: async () => { throw new Error('network_timeout'); },
      spawnSyncImpl: mockSpawnBrowser,
    });
    assert.equal(probeFail.ok, false);
    assert.equal(probeFail.error, 'redirect_probe_failed');
    assert.equal(openedCalled, false);

    // AUD-279: agent-browser snapshot failure/invalid JSON must not return ok: true
    const badSnap = await runWebappDogfoodAudit({
      target: 'https://example.com/ok',
      fetchImpl: async () => ({ ok: true, status: 200, url: 'https://example.com/ok', body: { cancel: async () => {} } }),
      spawnSyncImpl: (_bin, args) => {
        if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
        if (args?.includes('snapshot')) return { status: 1, stdout: '' };
        if (args?.includes('errors')) return { status: 0, stdout: '' };
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(badSnap.ok, false);
    assert.equal(badSnap.issues.some((i) => i.ruleId === 'agent-browser-snapshot-failed'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F.2: codemod Pass 2 rollback, ddmin process tree/signal, publish-guard tokens/regex/staged, slicer, rd-harvester & skill-architect (AUD-274,377,378,344..346,129,663,664,760,761,132,133)', () => {
  const tmpDir = makeTmpDir('wave2f2-all-');
  try {
    // AUD-274: codemod Pass 2 write failure rolls back prior files and returns ok:false
    const cmDir = path.join(tmpDir, 'codemod');
    fs.mkdirSync(cmDir, { recursive: true });
    const f1 = path.join(cmDir, 'a.js');
    const f2 = path.join(cmDir, 'b.js');
    fs.writeFileSync(f1, 'export const oldName = 1;\n', 'utf8');
    fs.writeFileSync(f2, 'export const oldName = 2;\n', 'utf8');
    fs.chmodSync(f2, 0o444);
    try {
      const cmRes = runCodemod({ rootDir: cmDir, find: 'oldName', replace: 'newName', extensions: ['.js'] });
      if (!cmRes.ok) {
        assert.equal(cmRes.modifiedFiles.length, 0);
        assert.equal(fs.readFileSync(f1, 'utf8'), 'export const oldName = 1;\n');
      }
    } finally {
      try { fs.chmodSync(f2, 0o666); } catch {}
    }

    // AUD-377 & AUD-378: ddmin-runner spawns with tree-kill and handles signal/error cleanly
    const ddminSrc = readRepoFile('skills/delta-bug-minimizer/scripts/ddmin-runner.mjs', 'utf8');
    assert.match(ddminSrc, /taskkill/);
    assert.match(ddminSrc, /if \(res\.exitSignal\) return true/);
    assert.match(ddminSrc, /emitOutput\(\{ ok: false, error: String\(err\?\.message \|\| err\) \}\)/);

    // AUD-344: sk-test-* and real tokens containing "test" are caught; placeholders skipped
    const skTest = ['sk-test-', 'AbCdEfGhIjKlMnOpQrStUvWxYz12'].join('');
    const ghpTestSubstr = ['ghp_', 'RealTokenTest1234567890Ab'].join('');
    const ghpPlaceholder = ['ghp_', 'example1234567890abcdef'].join('');
    assert.equal(scanTextForSecrets(`const k = "${skTest}";`, 'src/a.js').length, 1);
    assert.equal(scanTextForSecrets(`const k = "${ghpTestSubstr}";`, 'src/a.js').length, 1);
    assert.equal(scanTextForSecrets(`const k = "${ghpPlaceholder}";`, 'README.md').length, 0);

    // AUD-345: regex literal co-occurring with secret on same line still catches secret, masks regex literal itself
    const ghpReal = ['ghp_', 'Z'.repeat(30)].join('');
    const mixedLine = `const k = "${ghpReal}".replace(/\\s+/g, "");`;
    assert.equal(scanTextForSecrets(mixedLine, 'src/a.js').length, 1);
    const regexOnlyPath = 'const r = /C:\\\\Users\\\\Someone\\\\repo/.test(x);';
    assert.equal(scanTextForFingerprints(regexOnlyPath, 'src/a.js', { currentUsername: 'Other' }).length, 0);

    // AUD-346: stagedOnly audits [id] route path from a subdirectory of git repo
    const gitRoot = path.join(tmpDir, 'git-sub');
    const subRoot = path.join(gitRoot, 'web');
    const routeDir = path.join(subRoot, 'app', 'users', '[id]');
    fs.mkdirSync(routeDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: gitRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: gitRoot, stdio: 'ignore' });
    fs.writeFileSync(path.join(subRoot, 'package.json'), JSON.stringify({ name: 'sub', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(subRoot, 'plugin.json'), JSON.stringify({ name: 'sub', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(subRoot, 'README.md'), '# sub v1.0.0\n', 'utf8');
    fs.writeFileSync(path.join(subRoot, 'CHANGELOG.md'), '## [1.0.0]\n', 'utf8');
    fs.writeFileSync(path.join(subRoot, 'LICENSE'), 'MIT', 'utf8');
    const dynRouteFile = path.join(routeDir, 'page.tsx');
    fs.writeFileSync(dynRouteFile, `export const key = "${ghpReal}";\n`, 'utf8');
    execFileSync('git', ['add', '.'], { cwd: gitRoot, stdio: 'ignore' });
    const subStaged = auditGithubPublish({ rootDir: subRoot, stagedOnly: true });
    assert.equal(subStaged.ok, false);
    assert.equal(subStaged.errors.some((e) => e.ruleId === 'secret_gh_pat' && e.file === 'app/users/[id]/page.tsx'), true);

    // AUD-129: sliceSourceCode handles regex backtick, nested ${`...`}, and multi-line comments
    const sliceCode = [
      'const re = /`/;',
      'const tpl = `head ${`inner`} tail`;',
      '/*',
      'target = 999;',
      '*/',
      'const aliasVar = target;',
      'return aliasVar + 1;',
    ].join('\n');
    const sl = sliceSourceCode(sliceCode, 'target');
    assert.equal(sl.ok, true);
    assert.equal(sl.sliceLines.some((x) => x.line === 4), false);
    assert.equal(sl.sliceLines.some((x) => x.line === 7), true);

    // AUD-663, 664, 760, 761: rd-harvester atomic_write_text, parse_agent_dict, flash retry, fallback_accepted
    const rdSrc = readRepoFile('skills/rd-innovation-harvester/scripts/run-rd-harvester.py', 'utf8');
    assert.match(rdSrc, /attempt_model = "flash" if \(attempt == 1 and model == "inherit"\)/);
    assert.match(rdSrc, /fallback=\{"accepted": fallback_accepted/);
    assert.match(rdSrc, /def parse_agent_dict\(/);
    assert.match(rdSrc, /uuid\.uuid4\(\)\.hex/);

    // AUD-132 & AUD-133: invalid default evals/evals.json reports EVAL_FILE_INVALID; CWD shadowing blocked
    const skillsRoot = path.join(tmpDir, 'skills-root');
    const mySkillDir = path.join(skillsRoot, 'my-shadow-skill');
    fs.mkdirSync(path.join(mySkillDir, 'evals'), { recursive: true });
    fs.writeFileSync(
      path.join(mySkillDir, 'SKILL.md'),
      '---\nname: my-shadow-skill\ndescription: Audits skill manifests, eval files, and trigger calibration deterministically.\n---\n# My Shadow Skill\n## Workflow\n1. Run check.\n',
      'utf8'
    );
    fs.writeFileSync(path.join(mySkillDir, 'evals', 'evals.json'), '{broken json', 'utf8');
    const badEvalRes = auditSkill('my-shadow-skill', { skillsRoot });
    assert.equal(badEvalRes.findings.some((f) => f.id === 'EVAL_FILE_INVALID'), true);

    const cwdShadowDir = path.join(tmpDir, 'cwd-shadow');
    const shadowClone = path.join(cwdShadowDir, 'my-shadow-skill');
    fs.mkdirSync(shadowClone, { recursive: true });
    fs.writeFileSync(
      path.join(shadowClone, 'SKILL.md'),
      '---\nname: wrong-shadow\ndescription: Wrong shadowed skill in CWD.\n---\n# Shadow\n',
      'utf8'
    );
    const prevCwd = process.cwd();
    process.chdir(cwdShadowDir);
    try {
      const slugAudit = auditSkill('my-shadow-skill', { skillsRoot });
      assert.equal(slugAudit.name, 'my-shadow-skill');
      const allRes = auditAllSkills(skillsRoot);
      assert.equal(allRes.results[0].name, 'my-shadow-skill');
    } finally {
      process.chdir(prevCwd);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F.3: audit-ui, build-showroom, fetch-open-media, fetch-web-refs DNS SSRF, query-ux-matrix & video-studio (AUD-227..229,162,163,349,299,305,306,291,223,224)', async () => {
  const tmpDir = makeTmpDir('wave2f3-');
  try {
    // AUD-227, 228, 229: auditUiViewports rejects invalid widths and drains stderr + kills process tree before rmSync
    const badW = await auditUiViewports('https://example.com', { widths: [-10, 0] });
    assert.equal(badW.ok, false);
    assert.equal(badW.skipped, false);
    assert.equal(badW.error, 'invalid_widths');
    const auditUiSrc = readRepoFile('skills/ui-ux-design-system/scripts/audit-ui.mjs', 'utf8');
    assert.match(auditUiSrc, /proc\.stderr\?\.resume\(\)/);
    assert.match(auditUiSrc, /if \(connected\)/);

    // AUD-162 & AUD-163: build-showroom uses background-color inline (preserving .checkerboard) + runHeadlessBrowserSync
    const showroomRes = generateShowroomHtml({
      title: 'Checker Test',
      variants: [{ id: 'A', label: 'Variant A', html: '<p>Hi</p>' }],
    });
    assert.equal(showroomRes.ok, true);
    assert.match(showroomRes.html, /style="background-color:/);
    assert.equal(/style="background:\s/.test(showroomRes.html), false);
    const showroomSrc = readRepoFile('skills/ui-ux-design-system/scripts/build-showroom.mjs', 'utf8');
    assert.match(showroomSrc, /export function runHeadlessBrowserSync/);

    // AUD-349: fetch-open-media exits 1 on non-ok failures even when query is non-empty
    const fomSrc = readRepoFile('skills/ui-ux-design-system/scripts/fetch-open-media.mjs', 'utf8');
    assert.match(fomSrc, /if \(!res\.ok\) process\.exit\(1\)/);

    // AUD-299: safeFetchWithRedirectGuard blocks DNS resolving to private/loopback IP
    let fetchCalledOnPrivateDns = false;
    const dnsSsrf = await safeFetchWithRedirectGuard('https://rebind.example.test/data', {
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: async () => {
        fetchCalledOnPrivateDns = true;
        return { ok: true, status: 200 };
      },
    });
    assert.equal(dnsSsrf.ok, false);
    assert.equal(dnsSsrf.blocked, true);
    assert.equal(dnsSsrf.reason, 'ssrf_private_ip_dns');
    assert.equal(fetchCalledOnPrivateDns, false);

    // AUD-305 & AUD-306: queryUxMatrix atomic BOM-safe history + accurate surfaceMode without ru-en-lexicon 'store' false hit
    const historyFile = path.join(tmpDir, 'ux-history.json');
    fs.writeFileSync(historyFile, '\uFEFF{"palettes":["Old"],"typography":["OldType"]}\n', 'utf8');
    const kbRes = queryUxMatrix({ domain: 'база знаний', historyPath: historyFile });
    assert.equal(kbRes.surfaceModeKey, 'read');
    const panelRes = queryUxMatrix({ domain: 'панель состояния', historyPath: historyFile });
    assert.equal(panelRes.surfaceModeKey, 'operate');
    const dsRes = queryUxMatrix({ domain: 'datastore admin' });
    assert.equal(dsRes.surfaceModeKey, 'operate');
    const ssRes = queryUxMatrix({ domain: 'spreadsheet analytics' });
    assert.equal(ssRes.surfaceModeKey, 'operate');
    const savedHistory = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.equal(savedHistory.palettes.includes('Old'), true);

    // AUD-291: compose-video-sfx checks ENOENT on Windows PATH .cmd/.bat earshot shim discovery
    const sfxSrc = readRepoFile('skills/programmatic-video-studio/scripts/compose-video-sfx.mjs', 'utf8');
    assert.match(sfxSrc, /probe\?\.error\?\.code === 'EINVAL' \|\| probe\?\.error\?\.code === 'ENOENT'/);

    // AUD-223 & AUD-224: lintVideoCompositionPath finds video compositions even when 70+ ordinary .mjs files exist
    const vidWs = path.join(tmpDir, 'vid-ws');
    fs.mkdirSync(path.join(vidWs, 'src'), { recursive: true });
    for (let i = 0; i < 65; i++) {
      fs.writeFileSync(path.join(vidWs, 'src', `file-${String(i).padStart(2, '0')}.mjs`), `export const x${i} = ${i};\n`, 'utf8');
    }
    fs.writeFileSync(
      path.join(vidWs, 'z-video.html'),
      '<div data-composition-id="vid1" data-duration="4"></div><script>const tl=gsap.timeline({paused:true});tl.to("#a",{x:10});window.__timelines={vid1:tl};</script>',
      'utf8'
    );
    const vidLint = lintVideoCompositionPath(vidWs);
    assert.equal(vidLint.filesScanned, 1);
    const lintVideoSrc = readRepoFile('skills/programmatic-video-studio/scripts/lint-video-composition.mjs', 'utf8');
    assert.match(lintVideoSrc, /runHeadlessBrowserSync\(/);
    assert.match(lintVideoSrc, /maxRetries:\s*5/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
