import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  peekCascadeAlert,
  popCascadeAlert,
  recordVerifyAndCheckCascade,
  verifyContentSyntax,
  verifyFileSyntax,
} from '../core/auto-verifier.mjs';
import { runCpuBatch, shutdownCpuPool } from '../core/cpu-worker-pool.mjs';
import { loadJsAliasRules } from '../core/ram/ram-index-helpers.mjs';
import {
  initLedger,
  listFindings,
  readJsonPayloadFromFlags,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';

const AUDIT_LEDGER_CLI = path.resolve(
  process.cwd(),
  'skills',
  'deep-stress-auditor',
  'scripts',
  'audit-ledger.mjs'
);

registerSuiteLifecycle(test, {
  cleanupFns: [async () => { await shutdownCpuPool().catch(() => {}); }],
});

test('HIGH-18: verifyFileSyntax and recordVerifyAndCheckCascade check .jsx/.tsx on disk with SHA-1 cache', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w2-h18-cache-');
  const wsDir = makeTempDir('amr-w2-h18-ws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const goodJsxPath = path.join(wsDir, 'Card.jsx');
    fs.writeFileSync(
      goodJsxPath,
      'export function Card({ title }) {\n  return <article className="card"><h2>{title}</h2></article>;\n}\n',
      'utf8'
    );
    const firstJsx = verifyFileSyntax(goodJsxPath);
    assert.equal(firstJsx.valid, true, firstJsx.error || '');
    assert.equal(firstJsx.checked, true);

    const cachedJsx = verifyFileSyntax(goodJsxPath);
    assert.equal(cachedJsx.valid, true);
    assert.equal(cachedJsx.checked, true);
    assert.equal(cachedJsx.checker, 'sha1-cache (pre-verified)');

    const preVerifiedTsxPath = path.join(wsDir, 'PreVerified.tsx');
    const preTsxCode = 'export const Pill = ({ label }: { label: string }) => <span>{label.trim()}</span>;\n';
    fs.writeFileSync(preVerifiedTsxPath, preTsxCode, 'utf8');
    const memCheck = verifyContentSyntax(preTsxCode, preVerifiedTsxPath);
    assert.equal(memCheck.valid, true);
    const diskCheckAfterPre = verifyFileSyntax(preVerifiedTsxPath);
    assert.equal(diskCheckAfterPre.valid, true);
    assert.equal(diskCheckAfterPre.checker, 'sha1-cache (pre-verified)');

    const badJsxPath = path.join(wsDir, 'Broken.jsx');
    fs.writeFileSync(badJsxPath, 'export const Broken = () => <div><span>{1 + }</span></div>;\n', 'utf8');
    const badJsxRes = verifyFileSyntax(badJsxPath);
    assert.equal(badJsxRes.valid, false);
    assert.equal(badJsxRes.checked, true);

    const badTsxPath = path.join(wsDir, 'BrokenWidget.tsx');
    fs.writeFileSync(
      badTsxPath,
      'export const BrokenWidget = (props: { count: number }) => <section data-c={props.count + } />;\n',
      'utf8'
    );
    const cascadeFail = recordVerifyAndCheckCascade({
      filePath: 'BrokenWidget.tsx',
      workspaceRoot: wsDir,
      conversationId: 'conv-high18',
      modelName: 'hydrogen',
    });
    assert.equal(cascadeFail.valid, false);
    assert.equal(cascadeFail.checked, true);
    assert.equal(cascadeFail.escalated, true);
    const alert = peekCascadeAlert('conv-high18');
    assert.ok(alert && alert.filePath.endsWith('BrokenWidget.tsx'));

    // Fixing the .tsx file clears the active cascade alert
    fs.writeFileSync(
      badTsxPath,
      'export const BrokenWidget = (props: { count: number }) => <section data-c={props.count + 1} />;\n',
      'utf8'
    );
    const cascadeFixed = recordVerifyAndCheckCascade({
      filePath: 'BrokenWidget.tsx',
      workspaceRoot: wsDir,
      conversationId: 'conv-high18',
    });
    assert.equal(cascadeFixed.valid, true);
    assert.equal(cascadeFixed.escalated, false);
    assert.equal(peekCascadeAlert('conv-high18'), null);
    assert.equal(popCascadeAlert('conv-high18'), null);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('HIGH-19: JSX comments, empty braces, nested elements, attributes, spreads, and TSX generics', () => {
  // 1. JSX comments & empty braces (no false-positive [(/* comment */)] syntax error)
  const jsxCommentsCode = [
    'export function Panel({ title, items }) {',
    '  return (',
    '    <div className="panel">',
    '      {/* single-line block comment */}',
    '      {/* multi-line',
    '          JSX comment */}',
    '      {// single-line JS comment inside braces',
    '      }',
    '      {}',
    '      <span>{/* nested comment */}{title // inline comment before newline',
    '      }</span>',
    '      <ul>{items.map((it) => <li key={it.id}>{/* item comment */}{"/* literal */"}</li>)}</ul>',
    '    </div>',
    '  );',
    '}',
  ].join('\n');
  const commentRes = verifyContentSyntax(jsxCommentsCode, 'Panel.jsx');
  assert.equal(commentRes.valid, true, commentRes.error || '');
  assert.equal(commentRes.checked, true);

  // 2. Nested child JSX expression errors at depth >= 2 (previously dropped when emit === false)
  for (const [label, brokenCode, fileName] of [
    ['2-level child expr', 'export const C = (x) => <div><span>{x + }</span></div>;\n', 'Depth2.jsx'],
    [
      '4-level fragment + child expr',
      'export const C = (x) => <><div><section><p>{x ? : 1}</p></section></div></>;\n',
      'Depth4.jsx',
    ],
    ['top-level attr expr', 'export const C = (x) => <Comp prop={x + } />;\n', 'AttrTop.jsx'],
    ['nested attr expr', 'export const C = (x) => <div><Comp prop={x + } /></div>;\n', 'AttrNested.tsx'],
    ['empty attr expr', 'export const C = () => <Comp prop={} />;\n', 'AttrEmpty.jsx'],
    ['comment-only attr expr', 'export const C = () => <Comp prop={/* empty */} />;\n', 'AttrCommentOnly.jsx'],
    ['spread syntax error', 'export const C = (bad) => <Comp {...bad + } />;\n', 'SpreadBad.jsx'],
    ['nested spread syntax error', 'export const C = (bad) => <div><Comp {...bad + } /></div>;\n', 'SpreadNestedBad.tsx'],
    ['empty spread', 'export const C = () => <Comp {...} />;\n', 'SpreadEmpty.jsx'],
    ['missing dots in tag brace', 'export const C = (foo) => <Comp {foo} />;\n', 'TagBraceNoSpread.jsx'],
    [
      'nested JSX inside attribute brace',
      'export const C = (x) => <Comp icon={<span>{x + }</span>} />;\n',
      'AttrJsxBad.jsx',
    ],
    [
      'deep nested JSX inside attribute brace',
      'export const C = (x) => <div><Comp icon={<span><strong>{x + }</strong></span>} /></div>;\n',
      'AttrJsxDeepBad.tsx',
    ],
    [
      'direct JSX element attribute value error',
      'export const C = (x) => <Comp icon=<span>{x + }</span> />;\n',
      'AttrDirectJsxBad.jsx',
    ],
    [
      'TSX generic element with broken attribute',
      'export const C = (v: number) => <div><Select<string> value={v + } /></div>;\n',
      'TsxGenericBad.tsx',
    ],
    [
      'template interpolation with nested broken JSX (Reproducer C)',
      'export const C=(x)=><div>{`hi ${<span>{x + }</span>}`}</div>;\n',
      'C.jsx',
    ],
    [
      'nested child/attr template interpolation with broken JSX',
      'export const C=(x)=><div><Comp label={`hi ${<span>{x + }</span>}`} /></div>;\n',
      'CNested.tsx',
    ],
    [
      'top-level template interpolation with broken JSX',
      'export const C=(x)=>`hi ${<span>{x + }</span>}`;\n',
      'CTopTpl.jsx',
    ],
  ]) {
    const res = verifyContentSyntax(brokenCode, fileName);
    assert.equal(res.valid, false, `Expected invalid syntax for case [${label}]: ${brokenCode}`);
    assert.equal(res.checked, true);
  }

  // 2b. Template interpolation reproducers (backtick inside comment, comment before JSX, regex in ${...}, emitToOut=false TSX template-literal type)
  const reproA = verifyContentSyntax('export const C=(x)=><div>{`hi ${x /* ` */}`}</div>;\n', 'A.jsx');
  assert.equal(reproA.valid, true, reproA.error || '');
  assert.equal(reproA.checked, true);

  const reproB = verifyContentSyntax('export const C=()=><div>{`hi ${/*c*/<span/>}`}</div>;\n', 'B.jsx');
  assert.equal(reproB.valid, true, reproB.error || '');
  assert.equal(reproB.checked, true);

  const reproTopAndNestedTpl = verifyContentSyntax(
    [
      'export const Top = (x: string) => `top ${x /* ` */} ${/*c*/<span>{x}</span>} ${/[`}]/.test(x)}`;',
      'export const Tag = <K extends string>(p: { k: K; label?: string }) => <i>{p.k}{p.label}</i>;',
      'export const Nested = (x: string) => (',
      '  <div>',
      '    <Tag<`k_${"a>b"}`> k="k_a>b" label={`nested ${x /* ` */} ${/*c*/<span/>}`} />',
      '  </div>',
      ');',
    ].join('\n'),
    'TplEdge.tsx'
  );
  assert.equal(reproTopAndNestedTpl.valid, true, reproTopAndNestedTpl.error || '');
  assert.equal(reproTopAndNestedTpl.checked, true);

  // 3. Valid complex React/TSX: spreads, nested JSX in props, regex inside JSX braces, TSX generics
  const validComplexTsx = [
    'interface SelectProps<T> {',
    '  items: T[];',
    '  renderIcon?: JSX.Element;',
    '  predicate?: (item: T) => boolean;',
    '}',
    'export function Select<T>(props: SelectProps<T>) {',
    '  return <div>{/* generic fn component */}{props.renderIcon}</div>;',
    '}',
    'export const WithConstraint = <T extends { id: string }>(p: { row: T }) => <span>{p.row.id}</span>;',
    'export const WithDefault = <T = string>(p: { val: T }) => <span>{String(p.val)}</span>;',
    'export const App = (extra: Record<string, unknown>) => (',
    '  <main {...extra} {.../* comment before spread */ { role: "main" }}>',
    '    <Select<{ id: string }>',
    '      items={[{ id: "a" }]}',
    '      renderIcon={<span title={/^[a-z"}]/.test("a") ? "ok" : "no"}>{/* icon */}</span>}',
    '      predicate={(x: { id: string }) => x.id.length > 0}',
    '    />',
    '    <Select<(n: number) => boolean> items={[(n) => n > 0]} />',
    '  </main>',
    ');',
  ].join('\n');
  const complexRes = verifyContentSyntax(validComplexTsx, 'App.tsx');
  assert.equal(complexRes.valid, true, complexRes.error || '');
  assert.equal(complexRes.checked, true);
});

test('MED-17 (1 & 2): UTF-8 BOM stripping in auto-verifier (.py/.js/.mjs/.ts/.jsx/.tsx) and cpu-worker-pool syntaxCheckBatch', async () => {
  // 1. verifyContentSyntax with leading \uFEFF across JS/TS/JSX/TSX/JSON
  for (const [fileName, body] of [
    ['cli.js', '\uFEFF#!/usr/bin/env node\nconst x = 42;\n'],
    ['cli.mjs', '\uFEFF#!/usr/bin/env node\nexport const x = 42;\n'],
    ['mod.cjs', '\uFEFFmodule.exports = { ok: true };\n'],
    ['mod.ts', '\uFEFF#!/usr/bin/env node\nexport const count: number = 7;\n'],
    ['Root.jsx', '\uFEFF<div>{/* top-level JSX after BOM */}<span>ok</span></div>\n'],
    ['Root.tsx', '\uFEFFexport const Root = (): unknown => <div>{/* BOM TSX */}</div>;\n'],
    ['cfg.json', '\uFEFF{"bom": true}\n'],
  ]) {
    const r = verifyContentSyntax(body, fileName);
    assert.equal(r.valid, true, `BOM failed for ${fileName}: ${r.error}`);
    assert.equal(r.checked, true);
  }

  // Python BOM check (in-memory ast.parse & on-disk verifyFileSyntax)
  const pyMemOk = verifyContentSyntax('\uFEFFdef compute(x):\n    return x * 2\n', 'bom_ok.py');
  assert.equal(pyMemOk.valid, true, pyMemOk.error || '');
  if (pyMemOk.checked) {
    const pyMemBad = verifyContentSyntax('\uFEFFdef broken(:\n    pass\n', 'bom_bad.py');
    assert.equal(pyMemBad.valid, false);
    assert.equal(pyMemBad.checked, true);

    const pyDir = makeTempDir('amr-w2-pybom-');
    const pyDiskOkPath = path.join(pyDir, 'disk_bom_ok.py');
    // UTF-8 BOM + coding cookie triggers SyntaxError in tokenize.open unless BOM is stripped
    fs.writeFileSync(
      pyDiskOkPath,
      '\uFEFF# -*- coding: utf-8 -*-\ndef disk_fn():\n    return "ok"\n',
      'utf8'
    );
    const pyDiskOk = verifyFileSyntax(pyDiskOkPath);
    assert.equal(pyDiskOk.valid, true, pyDiskOk.error || '');
    assert.equal(pyDiskOk.checked, true);

    const pyDiskBadPath = path.join(pyDir, 'disk_bom_bad.py');
    fs.writeFileSync(pyDiskBadPath, '\uFEFFdef disk_bad(:\n    pass\n', 'utf8');
    const pyDiskBad = verifyFileSyntax(pyDiskBadPath);
    assert.equal(pyDiskBad.valid, false);
    assert.equal(pyDiskBad.checked, true);
  }

  // 2. cpu-worker-pool syntaxCheckBatch (both inline fallback AND real worker_threads + SharedArrayBuffer BOM)
  const bomSabBytes = Buffer.from('\uFEFFexport const fromSab = 123;\n', 'utf8');
  const sab = new SharedArrayBuffer(bomSabBytes.byteLength);
  new Uint8Array(sab).set(bomSabBytes);

  const batchItems = [
    { file: 'bom-esm.mjs', code: '\uFEFFexport const a = 1;\n' },
    { file: 'bom-shebang.mjs', code: '\uFEFF#!/usr/bin/env node\nexport const b = 2;\n' },
    { file: 'bom-cjs.cjs', code: '\uFEFFconst c = 3;\nmodule.exports = c;\n' },
    { file: 'bom-ts.ts', code: '\uFEFFexport interface Box { v: number }\nexport const box: Box = { v: 1 };\n' },
    { file: 'bom-sab.mjs', sab, byteOffset: 0, byteLength: bomSabBytes.byteLength },
    { file: 'bom-broken.mjs', code: '\uFEFFexport const broken = ;\n' },
  ];

  // Inline execution
  const inlineRes = await runCpuBatch('syntaxCheckBatch', batchItems, {
    minItemsForWorkers: 999,
    skipTelemetry: true,
  });
  assert.equal(inlineRes.length, 6);
  for (let i = 0; i < 5; i++) {
    assert.equal(inlineRes[i].ok, true, `Inline item ${batchItems[i].file} failed: ${inlineRes[i].error}`);
  }
  assert.equal(inlineRes[5].ok, false);

  // Worker-thread execution (force worker pool with simulated multi-core override)
  const fakeCpus = Array.from({ length: 8 }, () => ({ model: 'Test CPU' }));
  const workerRes = await runCpuBatch('syntaxCheckBatch', batchItems, {
    minItemsForWorkers: 2,
    maxWorkers: 2,
    cpusOverride: fakeCpus,
    skipTelemetry: true,
    fallbackInlineOnError: false,
  });
  assert.equal(workerRes.length, 6);
  for (let i = 0; i < 5; i++) {
    assert.equal(workerRes[i].ok, true, `Worker item ${batchItems[i].file} failed: ${workerRes[i].error}`);
  }
  assert.equal(workerRes[5].ok, false);
});

test('MED-17 (3 & 4): UTF-8 BOM stripping in ram-index-helpers (tsconfig/package.json) and audit-ledger CLI/flags', () => {
  // 3. loadJsAliasRules with UTF-8 BOM in tsconfig.base.json, tsconfig.json (JSONC), and package.json (#imports)
  const wsDir = makeTempDir('amr-w2-ram-bom-');
  fs.writeFileSync(
    path.join(wsDir, 'tsconfig.base.json'),
    '\uFEFF{\n  // Base config with UTF-8 BOM\n  "compilerOptions": {\n    "baseUrl": "./src",\n    "paths": {\n      "@shared/*": ["shared/*"]\n    }\n  }\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'tsconfig.json'),
    '\uFEFF{\n  /* Child config with UTF-8 BOM */\n  "extends": "./tsconfig.base.json",\n  "compilerOptions": {\n    "paths": {\n      "@app/*": ["app/*"],\n    }\n  }\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'package.json'),
    '\uFEFF' +
      JSON.stringify(
        {
          name: 'bom-alias-test',
          imports: {
            '#internal/*': './src/internal/*',
          },
        },
        null,
        2
      ),
    'utf8'
  );

  const aliasRules = loadJsAliasRules(wsDir);
  assert.equal(aliasRules.baseUrl, 'src');
  const prefixes = aliasRules.rules.map((r) => r.prefix);
  assert.ok(prefixes.includes('@app/'), `Missing @app/ in ${JSON.stringify(prefixes)}`);
  assert.ok(prefixes.includes('@shared/'), `Missing @shared/ in ${JSON.stringify(prefixes)}`);
  assert.ok(prefixes.includes('#internal/'), `Missing #internal/ in ${JSON.stringify(prefixes)}`);

  // 4. audit-ledger.mjs UTF-8 BOM in --findings-file, --batch-file, --findings-json, and --stdin
  const auditWs = makeTempDir('amr-w2-ledger-bom-');
  fs.writeFileSync(path.join(auditWs, 'sample.mjs'), 'export const v = 1;\n', 'utf8');
  const ledgerFile = path.join(auditWs, 'ledger.json');
  initLedger(auditWs, { ledgerPath: ledgerFile });

  const findingsFile = path.join(auditWs, 'bom-findings.json');
  fs.writeFileSync(
    findingsFile,
    '\uFEFF' +
      JSON.stringify({
        scanned_files: ['sample.mjs'],
        findings: [{ file: 'sample.mjs', line: 1, priority: 'MEDIUM', category: 'bug', title: 'From findings-file' }],
      }),
    'utf8'
  );
  const batchFile = path.join(auditWs, 'bom-batch.json');
  fs.writeFileSync(batchFile, '\uFEFF' + JSON.stringify({ files: ['sample.mjs'] }), 'utf8');

  assert.deepEqual(readJsonPayloadFromFlags({ 'batch-file': batchFile }), { files: ['sample.mjs'] });
  assert.equal(
    readJsonPayloadFromFlags({ 'findings-file': findingsFile }).findings[0].title,
    'From findings-file'
  );
  assert.deepEqual(
    readJsonPayloadFromFlags({ 'findings-json': '\uFEFF{"scanned_files":["sample.mjs"],"findings":[]}' }),
    { scanned_files: ['sample.mjs'], findings: [] }
  );

  // End-to-end CLI check for --findings-file, --findings-json, and --stdin with leading UTF-8 BOM
  const runCli = (args, input) =>
    spawnSync(process.execPath, [AUDIT_LEDGER_CLI, ...args], {
      cwd: auditWs,
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });

  const rFile = runCli(['record', auditWs, '--ledger', ledgerFile, '--findings-file', findingsFile]);
  assert.equal(rFile.status, 0, rFile.stderr);

  const rBatch = runCli(['unclaim', auditWs, '--ledger', ledgerFile, '--batch-file', batchFile]);
  assert.equal(rBatch.status, 0, rBatch.stderr);

  const rJson = runCli([
    'record',
    auditWs,
    '--ledger',
    ledgerFile,
    '--findings-json',
    '\uFEFF' +
      JSON.stringify({
        scanned_files: ['sample.mjs'],
        findings: [{ file: 'sample.mjs', line: 10, priority: 'LOW', category: 'performance', title: 'From findings-json' }],
      }),
  ]);
  assert.equal(rJson.status, 0, rJson.stderr);

  const rStdin = runCli(
    ['record', auditWs, '--ledger', ledgerFile, '--stdin'],
    '\uFEFF' +
      JSON.stringify({
        scanned_files: ['sample.mjs'],
        findings: [{ file: 'sample.mjs', line: 20, priority: 'HIGH', category: 'security', title: 'From stdin BOM' }],
      })
  );
  assert.equal(rStdin.status, 0, rStdin.stderr);

  const recorded = listFindings(auditWs, { ledgerPath: ledgerFile });
  const titles = recorded.map((f) => f.title);
  assert.ok(titles.includes('From findings-file'));
  assert.ok(titles.includes('From findings-json'));
  assert.ok(titles.includes('From stdin BOM'));
});
