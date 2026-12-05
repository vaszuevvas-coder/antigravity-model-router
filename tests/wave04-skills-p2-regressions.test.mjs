import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { parseAuditCliArgs, runStressAudit } from '../skills/deep-stress-auditor/scripts/run-stress-audit.mjs';
import { auditFileItem } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import {
  analyzeCrossFileAndContracts,
  detectShallowPassThroughModule,
} from '../skills/deep-stress-auditor/scripts/lib/graph-and-contracts.mjs';
import { collectAndDetectStack } from '../skills/deep-stress-auditor/scripts/lib/stack-detector.mjs';
import { recommendProjectSetup } from '../core/project-setup-recommender.mjs';

registerSuiteLifecycle(test);

test('AUD-288: parseAuditCliArgs rejects empty, whitespace-only, and non-string flag values', () => {
  const ws = makeTempDir('wave04-aud288-');
  const flagCases = [
    [ws, '--output', ''],
    [ws, '-o', '   '],
    [ws, '--allow', ''],
    [ws, '--ratchet', '  '],
    [ws, '--fail-on', ''],
    [ws, '--max-files', ''],
    [ws, '--output='],
    [ws, '--output=   '],
    [ws, '--allow='],
    [ws, '--allow=   '],
    [ws, '--ratchet='],
    [ws, '--ratchet=   '],
    [ws, '--output', null],
    [ws, '--allow', undefined],
    [ws, '--ratchet', 42],
  ];

  for (const argv of flagCases) {
    assert.throws(
      () => parseAuditCliArgs(argv),
      (err) => err instanceof Error && !(err instanceof TypeError) && /Missing value/i.test(err.message),
      `Expected Missing value Error (not TypeError) for argv=${JSON.stringify(argv)}`
    );
  }

  assert.throws(
    () => parseAuditCliArgs([ws, '--max-files=   ']),
    (err) => err instanceof Error && /Invalid --max-files/i.test(err.message)
  );

  // Valid flags still parse cleanly
  const outPath = path.join(ws, 'report.json');
  const parsed = parseAuditCliArgs([ws, '--output', outPath, '--fail-on=medium', '--max-files', '250']);
  assert.equal(parsed.targetDir, path.resolve(ws));
  assert.equal(parsed.output, path.resolve(outPath));
  assert.equal(parsed.failOn, 'medium');
  assert.equal(parsed.maxFiles, 250);
});

test('AUD-289: runStressAudit emits HIGH FILE_AUDIT_ERROR for both worker-caught (>=20 files) and inline (<20 files) crashes', async () => {
  // 1. Inline path (<20 files): auditFileItem throws
  const smallDir = makeTempDir('wave04-aud289-small-');
  fs.writeFileSync(path.join(smallDir, 'ok.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(smallDir, 'boom.mjs'), 'export const b = 2;\n', 'utf8');

  const smallReport = await runStressAudit(smallDir, {
    failOn: 'high',
    _auditFileItem: (item) => {
      if (item.relPath === 'boom.mjs') {
        throw new Error('simulated inline analyzer crash');
      }
      return auditFileItem(item);
    },
  });

  const inlineErr = smallReport.findings.find(
    (f) => f.ruleId === 'FILE_AUDIT_ERROR' && f.file === 'boom.mjs'
  );
  assert.ok(inlineErr, `Expected FILE_AUDIT_ERROR for boom.mjs, got: ${JSON.stringify(smallReport.findings)}`);
  assert.equal(inlineErr.tier, 'T1');
  assert.equal(inlineErr.severity, 'HIGH');
  assert.match(inlineErr.message, /simulated inline analyzer crash/);
  assert.equal(smallReport.status, 'FAILED');

  // 2. Worker batch path (>=20 files): worker returns { ok: false, error, findings: [] }
  const batchDir = makeTempDir('wave04-aud289-batch-');
  for (let i = 0; i < 22; i++) {
    fs.writeFileSync(path.join(batchDir, `mod${i}.mjs`), `export const v${i} = ${i};\n`, 'utf8');
  }

  const batchReport = await runStressAudit(batchDir, {
    failOn: 'high',
    _runCpuBatch: async (_type, items) =>
      items.map((item) => {
        if (item.relPath === 'mod7.mjs') {
          return {
            relPath: item.relPath,
            ok: false,
            error: 'worker crash during AST parse',
            findings: [],
          };
        }
        return auditFileItem(item);
      }),
  });

  const workerErr = batchReport.findings.find(
    (f) => f.ruleId === 'FILE_AUDIT_ERROR' && f.file === 'mod7.mjs'
  );
  assert.ok(workerErr, `Expected FILE_AUDIT_ERROR for mod7.mjs, got: ${JSON.stringify(batchReport.findings)}`);
  assert.equal(workerErr.tier, 'T1');
  assert.equal(workerErr.severity, 'HIGH');
  assert.match(workerErr.message, /worker crash during AST parse/);
  assert.equal(batchReport.status, 'FAILED');
});

test('AUD-385: resolvePythonTarget supports PEP 420 `from . import submodule`, tracks reverseDeps/cycles, and checks casing', () => {
  const ws = makeTempDir('wave04-aud385-py-');
  fs.mkdirSync(path.join(ws, 'pkg', 'sub'), { recursive: true });
  // PEP 420 namespace package (NO __init__.py anywhere)
  fs.writeFileSync(
    path.join(ws, 'pkg', 'config.py'),
    'def get_cfg():\n    return {"env": "prod"}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'pkg', 'sub', 'helper.py'),
    'from . import worker\ndef assist():\n    return worker.run()\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'pkg', 'sub', 'worker.py'),
    'from . import helper\nfrom .. import config\ndef run():\n    return (helper.assist, config.get_cfg)\n',
    'utf8'
  );

  const scan = collectAndDetectStack(ws);
  const fileResults = scan.files.map((f) => auditFileItem(f));
  const cross = analyzeCrossFileAndContracts({
    rootDir: scan.rootDir,
    dirEntriesCache: scan.dirEntriesCache,
    manifests: scan.manifests,
    rootPkg: scan.rootPkg,
    fileResults,
  });

  const broken = cross.findings.filter((f) => f.ruleId === 'BROKEN_RELATIVE_IMPORT');
  assert.equal(broken.length, 0, `PEP 420 relative imports must resolve cleanly, got: ${JSON.stringify(broken)}`);

  // helper.py and config.py must have reverseDeps (not flagged as ORPHAN_MODULE)
  const orphans = cross.findings.filter(
    (f) => f.ruleId === 'ORPHAN_MODULE' && (f.file === 'pkg/sub/helper.py' || f.file === 'pkg/config.py')
  );
  assert.equal(orphans.length, 0, `Imported Python submodules must not be orphans, got: ${JSON.stringify(orphans)}`);

  // Cycle between helper.py <-> worker.py must be detected
  const cycles = cross.findings.filter((f) => f.ruleId === 'CIRCULAR_DEPENDENCY');
  assert.ok(
    cycles.some((c) => c.evidence.includes('pkg/sub/helper.py') && c.evidence.includes('pkg/sub/worker.py')),
    `Expected circular dependency between helper.py and worker.py, got: ${JSON.stringify(cycles)}`
  );

  // Case-mismatch check on case-insensitive filesystems (Windows/macOS)
  const caseWs = makeTempDir('wave04-aud385-case-');
  fs.mkdirSync(path.join(caseWs, 'app'), { recursive: true });
  fs.writeFileSync(path.join(caseWs, 'app', 'helper.py'), 'def ping():\n    return 1\n', 'utf8');
  fs.writeFileSync(path.join(caseWs, 'app', 'main.py'), 'from . import Helper\n', 'utf8');

  const caseScan = collectAndDetectStack(caseWs);
  const caseResults = caseScan.files.map((f) => auditFileItem(f));
  const caseCross = analyzeCrossFileAndContracts({
    rootDir: caseScan.rootDir,
    dirEntriesCache: caseScan.dirEntriesCache,
    manifests: caseScan.manifests,
    rootPkg: caseScan.rootPkg,
    fileResults: caseResults,
  });

  if (process.platform === 'win32' || process.platform === 'darwin') {
    const mismatch = caseCross.findings.find(
      (f) => f.ruleId === 'IMPORT_CASE_MISMATCH' && f.file === 'app/main.py'
    );
    assert.ok(mismatch, `Expected IMPORT_CASE_MISMATCH for app/main.py, got: ${JSON.stringify(caseCross.findings)}`);
    assert.deepEqual(caseCross.adjMap.get('app/main.py'), ['app/helper.py']);
  } else {
    const brokenCase = caseCross.findings.find(
      (f) => f.ruleId === 'BROKEN_RELATIVE_IMPORT' && f.file === 'app/main.py'
    );
    assert.ok(brokenCase, 'On case-sensitive FS, wrong-case Python import must fail resolution');
  }
});

test('AUD-386: analyzeCrossFileAndContracts tolerates package.json containing JSON null or non-object primitives', () => {
  const ws = makeTempDir('wave04-aud386-');
  fs.writeFileSync(path.join(ws, 'package.json'), 'null\n', 'utf8');
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'sub', 'package.json'), '[]\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'index.mjs'), 'export const ok = true;\n', 'utf8');

  const scan = collectAndDetectStack(ws);
  const fileResults = scan.files.map((f) => auditFileItem(f));

  assert.doesNotThrow(() => {
    const res = analyzeCrossFileAndContracts({
      rootDir: scan.rootDir,
      dirEntriesCache: scan.dirEntriesCache,
      manifests: scan.manifests,
      rootPkg: scan.rootPkg,
      fileResults,
    });
    assert.ok(Array.isArray(res.findings));
    assert.ok(res.adjMap.has('index.mjs'));
  });
});

test('AUD-383: HTML orphan scan and shallow-wrapper scan resolve relative fr.file against rootDir, not process.cwd()', () => {
  const ws = makeTempDir('wave04-aud383-');
  fs.mkdirSync(path.join(ws, 'web'), { recursive: true });

  const htmlContent = '<!doctype html><html><body><script src="./widget.mjs"></script></body></html>\n';
  const widgetContent = 'export function mountWidget() { return "mounted"; }\n';
  const wrapperLines = [
    "import { svc } from './svc.mjs';",
    'export function createItem(a) {',
    '  return svc.createItem(a);',
    '}',
    'export function updateItem(a, b) {',
    '  return svc.updateItem(a, b);',
    '}',
    'export function deleteItem(a) {',
    '  return svc.deleteItem(a);',
    '}',
    'export function fetchItem(a) {',
    '  return svc.fetchItem(a);',
    '}',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(ws, 'web', 'index.html'), htmlContent, 'utf8');
  fs.writeFileSync(path.join(ws, 'web', 'widget.mjs'), widgetContent, 'utf8');
  fs.writeFileSync(path.join(ws, 'web', 'svc.mjs'), 'export const svc = {};\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'web', 'wrapper.mjs'), wrapperLines, 'utf8');

  // Construct fileResults with RELATIVE fr.file (omitting item.file, as auditFileItem does when callers only pass relPath)
  const fileResults = [
    auditFileItem({ relPath: 'web/index.html', ext: '.html', language: 'html', text: htmlContent }),
    auditFileItem({ relPath: 'web/widget.mjs', ext: '.mjs', language: 'javascript', text: widgetContent }),
    auditFileItem({ relPath: 'web/svc.mjs', ext: '.mjs', language: 'javascript', text: 'export const svc = {};\n' }),
    auditFileItem({ relPath: 'web/wrapper.mjs', ext: '.mjs', language: 'javascript', text: wrapperLines }),
  ];

  // Confirm fr.file is indeed relative
  assert.equal(path.isAbsolute(fileResults[0].file), false);
  assert.equal(path.isAbsolute(fileResults[3].file), false);

  const cross = analyzeCrossFileAndContracts({
    rootDir: ws,
    dirEntriesCache: new Map(),
    manifests: { packageJsonPaths: [], tsconfigPaths: [], envExamplePaths: [] },
    rootPkg: null,
    fileResults,
  });

  // widget.mjs is referenced in web/index.html -> must NOT be flagged as ORPHAN_MODULE
  const widgetOrphan = cross.findings.find(
    (f) => f.ruleId === 'ORPHAN_MODULE' && f.file === 'web/widget.mjs'
  );
  assert.equal(widgetOrphan, undefined, 'HTML <script> reference must resolve relative fr.file against rootDir');

  // wrapper.mjs must be detected as SHALLOW_PASS_THROUGH_WRAPPER even with relative fr.file
  const shallowHit = cross.findings.find(
    (f) => f.ruleId === 'SHALLOW_PASS_THROUGH_WRAPPER' && f.file === 'web/wrapper.mjs'
  );
  assert.ok(shallowHit, `Expected SHALLOW_PASS_THROUGH_WRAPPER for web/wrapper.mjs, got: ${JSON.stringify(cross.findings)}`);
});

test('AUD-384: detectShallowPassThroughModule ignores comments/strings and detects async expression arrows with await', () => {
  const shallowWithCommentsAndAsyncArrow = [
    '/**',
    ' * Thin wrapper for billing client.',
    ' * Avoids class or switch overhead while forwarding calls.',
    ' * Example: export default noop;',
    ' */',
    "import { client } from './client.mjs';",
    '',
    '// Wrapper for loading records',
    'export const load = async (id) => await client.load(id);',
    '',
    '// Wrapper while saving records',
    'export const save = async (id, payload) => await client.save(id, payload);',
    '',
    'export function remove(id) {',
    '  /* delegate for deletion */',
    '  return client.remove(id);',
    '}',
    '',
    'export async function list(cursor) {',
    '  return await client.list(cursor);',
    '}',
    '',
    'export function count(filter) {',
    '  return client.count(filter);',
    '}',
    '',
  ].join('\n');

  const res = detectShallowPassThroughModule(shallowWithCommentsAndAsyncArrow, 'src/billing-wrapper.mjs');
  assert.equal(res.isShallow, true, `Expected shallow wrapper to be detected, got: ${JSON.stringify(res)}`);
  assert.equal(res.wrapperCount, 5);
  assert.deepEqual(res.exports.sort(), ['count', 'list', 'load', 'remove', 'save']);

  // Non-pass-through function passing an extra string arg must still be rejected (with >= 12 non-empty lines)
  const nonShallow = [
    "import { client } from './client.mjs';",
    'export const load = async (id) => await client.load(id);',
    'export const save = async (id) => await client.save(id, "for class switch");',
    'export function remove(id) {',
    '  return client.remove(id);',
    '}',
    'export function list(cursor) {',
    '  return client.list(cursor);',
    '}',
    'export function count(q) {',
    '  return client.count(q);',
    '}',
    'export function ping(x) {',
    '  return client.ping(x);',
    '}',
    '',
  ].join('\n');

  const nonRes = detectShallowPassThroughModule(nonShallow, 'src/billing-adapter.mjs');
  assert.equal(nonRes.isShallow, false, 'Extra string literal argument must keep module non-shallow');
});

test('AUD-388: PY_FRAMEWORK_DEPS matches inline PEP 508 extras and upper-bound constraints in pyproject.toml', () => {
  const ws = makeTempDir('wave04-aud388-');
  fs.writeFileSync(
    path.join(ws, 'pyproject.toml'),
    [
      '[project]',
      'name = "demo-api"',
      'dependencies = ["fastapi[standard]>=0.115.0", "django[argon2]<5.0", "flask<3.0"]',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(ws, 'app.py'), 'def main():\n    return 1\n', 'utf8');

  const scan = collectAndDetectStack(ws);
  assert.ok(scan.stack.frameworks.includes('fastapi'), `Expected fastapi in ${JSON.stringify(scan.stack.frameworks)}`);
  assert.ok(scan.stack.frameworks.includes('django'), `Expected django in ${JSON.stringify(scan.stack.frameworks)}`);
  assert.ok(scan.stack.frameworks.includes('flask'), `Expected flask in ${JSON.stringify(scan.stack.frameworks)}`);
});

test('AUD-390: parseSimpleGitignore anchors leading ./ rules to root without ignoring subdirectory matches', () => {
  const ws = makeTempDir('wave04-aud390-');
  fs.writeFileSync(path.join(ws, '.gitignore'), './lib\n./*.txt\n', 'utf8');
  fs.mkdirSync(path.join(ws, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'src', 'lib'), { recursive: true });

  fs.writeFileSync(path.join(ws, 'lib', 'ignored.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'root.txt'), 'ignored root txt\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'lib', 'real.mjs'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'notes.txt'), 'keep nested txt\n', 'utf8');

  const scan = collectAndDetectStack(ws);
  const rels = new Set(scan.files.map((f) => f.relPath));

  assert.equal(rels.has('lib/ignored.mjs'), false, './lib must ignore root lib/');
  assert.equal(rels.has('root.txt'), false, './*.txt must ignore root .txt files');
  assert.equal(rels.has('src/lib/real.mjs'), true, './lib must NOT ignore src/lib/real.mjs');
  assert.equal(rels.has('src/notes.txt'), true, './*.txt must NOT ignore src/notes.txt');
});

test('AUD-389: stack-detector decodes UTF-16LE BOM manifests (package.json and requirements.txt)', () => {
  const ws = makeTempDir('wave04-aud389-');
  const writeUtf16LeBom = (filePath, text) => {
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from(text, 'utf16le');
    fs.writeFileSync(filePath, Buffer.concat([bom, body]));
  };

  writeUtf16LeBom(
    path.join(ws, 'package.json'),
    JSON.stringify({ name: 'win-app', type: 'module', dependencies: { express: '^4.19.0' } }, null, 2)
  );
  writeUtf16LeBom(
    path.join(ws, 'requirements.txt'),
    'fastapi[standard]==0.115.0\nuvicorn==0.30.0\n'
  );
  fs.writeFileSync(path.join(ws, 'server.mjs'), 'export const up = true;\n', 'utf8');

  const scan = collectAndDetectStack(ws);
  assert.ok(scan.rootPkg && scan.rootPkg.name === 'win-app', 'UTF-16LE BOM package.json must parse into rootPkg');
  assert.ok(scan.stack.traits.includes('nodejs'), `Expected nodejs trait in ${JSON.stringify(scan.stack.traits)}`);
  assert.ok(scan.stack.traits.includes('esm'), `Expected esm trait in ${JSON.stringify(scan.stack.traits)}`);
  assert.ok(scan.stack.frameworks.includes('express'), `Expected express in ${JSON.stringify(scan.stack.frameworks)}`);
  assert.ok(scan.stack.frameworks.includes('fastapi'), `Expected fastapi in ${JSON.stringify(scan.stack.frameworks)}`);
});

test('AUD-387: nested fixture/example manifests do not pollute stack.frameworks or project-setup-recommender', () => {
  const ws = makeTempDir('wave04-aud387-');
  fs.writeFileSync(
    path.join(ws, 'package.json'),
    JSON.stringify({ name: 'cli-core', type: 'module', dependencies: { fastify: '^4.0.0' } }),
    'utf8'
  );
  fs.writeFileSync(path.join(ws, 'cli.mjs'), 'export const run = () => 1;\n', 'utf8');

  // Nested JS, Python, Go, Rust fixtures & examples
  fs.mkdirSync(path.join(ws, 'tests', '__fixtures__', 'react-app'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'tests', '__fixtures__', 'react-app', 'package.json'),
    JSON.stringify({ name: 'fixture-ui', dependencies: { react: '^18.0.0', next: '^14.0.0' } }),
    'utf8'
  );

  fs.mkdirSync(path.join(ws, 'packages', 'sdk', 'examples', 'py-demo'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'packages', 'sdk', 'examples', 'py-demo', 'requirements.txt'),
    'django>=5.0\n',
    'utf8'
  );

  fs.mkdirSync(path.join(ws, 'tests', 'fixtures', 'go-demo'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'tests', 'fixtures', 'go-demo', 'go.mod'),
    'module example.com/demo\n\nrequire github.com/gin-gonic/gin v1.9.1\n',
    'utf8'
  );

  fs.mkdirSync(path.join(ws, 'docs', 'rust-sample'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'docs', 'rust-sample', 'Cargo.toml'),
    '[package]\nname = "sample"\n[dependencies]\naxum = "0.7"\n',
    'utf8'
  );

  const scan = collectAndDetectStack(ws);
  assert.ok(scan.stack.frameworks.includes('fastify'));
  assert.equal(scan.stack.frameworks.includes('react'), false, 'Nested __fixtures__ react must not leak');
  assert.equal(scan.stack.frameworks.includes('next'), false, 'Nested __fixtures__ next must not leak');
  assert.equal(scan.stack.frameworks.includes('django'), false, 'Nested examples django must not leak');
  assert.equal(scan.stack.frameworks.includes('gin'), false, 'Nested fixtures gin must not leak');
  assert.equal(scan.stack.frameworks.includes('axum'), false, 'Docs rust sample axum must not leak');
  assert.equal(scan.stack.traits.includes('go-mod'), false, 'Fixture go.mod must not add go-mod trait');
  assert.equal(scan.stack.traits.includes('cargo'), false, 'Docs Cargo.toml must not add cargo trait');

  // Verify 1-hop caller project-setup-recommender does not misclassify backend repo as frontend UI
  const rec = recommendProjectSetup({ workspaceRoot: ws, lang: 'en' });
  assert.equal(rec.ok, true);
  assert.equal(rec.workspaceRoot, path.resolve(ws));
  assert.ok(rec.stack.frameworks.includes('fastify'), 'recommendProjectSetup must inspect target workspace ws');
  assert.equal(rec.stack.frameworks.includes('react'), false, 'recommendProjectSetup must not inherit fixture react');
  assert.equal(rec.stack.frameworks.includes('next'), false, 'recommendProjectSetup must not inherit fixture next');
  assert.equal(rec.stack.hasFrontend, false, 'Backend CLI repo with nested React fixture must have hasFrontend === false');
  assert.equal(
    rec.recommendedToggles.uiDesignPreviewGate,
    false,
    'Backend CLI repo with nested React fixture must keep uiDesignPreviewGate === false'
  );
  const hasUiSkill = (rec.recommendedLocalSkills || []).some((s) => s.slug === 'ui-ux-design-system');
  assert.equal(hasUiSkill, false, 'Backend CLI repo with nested React fixture must not recommend ui-ux-design-system');
});
