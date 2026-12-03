import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditFileItem } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from '../skills/deep-stress-auditor/scripts/lib/graph-and-contracts.mjs';
import { collectAndDetectStack } from '../skills/deep-stress-auditor/scripts/lib/stack-detector.mjs';

function makeTempDir(prefix = 'wave04-graph-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(rootDir, files = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.resolve(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runCrossFileAudit(rootDir) {
  const stack = collectAndDetectStack(rootDir, { includeTests: false });
  const fileResults = [];
  for (const f of stack.files) {
    if (f.readError) continue;
    fileResults.push(auditFileItem(f));
  }
  return analyzeCrossFileAndContracts({
    rootDir,
    dirEntriesCache: stack.dirEntriesCache || new Map(),
    manifests: stack.manifests,
    rootPkg: stack.rootPkg,
    fileResults,
  });
}

// ============================================================================
// AUD-378: Explicit directory specifiers resolve to index.* instead of sibling files
// ============================================================================
test('AUD-378: resolveRelativeTarget resolves ".", "./", "..", and "./dir/" to index.* before sibling files', () => {
  const tmpDir = makeTempDir('wave04-aud378-');
  try {
    writeFiles(tmpDir, {
      'src/utils.mjs': [
        "import { subHelper } from './utils/sub.mjs';",
        'export const siblingOnly = () => subHelper();',
        '',
      ].join('\n'),
      'src/utils/index.mjs': [
        'export const helper = () => 42;',
        'export default function defHelper() { return 1; }',
        '',
      ].join('\n'),
      'src/utils/sub.mjs': [
        "import defHelper, { helper } from './';",
        'export const subHelper = () => helper() + defHelper();',
        '',
      ].join('\n'),
      'src/utils/dot.mjs': [
        "import { helper } from '.';",
        'export const dotVal = () => helper();',
        '',
      ].join('\n'),
      'src/utils/nested/leaf.mjs': [
        "import { helper } from '..';",
        'export const leafVal = () => helper();',
        '',
      ].join('\n'),
      'src/app.mjs': [
        "import { helper } from './utils/';",
        "import { siblingOnly } from './utils';",
        "import { dotVal } from './utils/dot.mjs';",
        "import { leafVal } from './utils/nested/leaf.mjs';",
        'export const run = () => helper() + siblingOnly() + dotVal() + leafVal();',
        '',
      ].join('\n'),
    });

    const cross = runCrossFileAudit(tmpDir);
    const rules = cross.findings.map((f) => `${f.ruleId}:${f.file}:${f.evidence}`);

    assert.equal(
      cross.findings.filter((f) => f.ruleId === 'BROKEN_NAMED_EXPORT').length,
      0,
      `Unexpected BROKEN_NAMED_EXPORT: ${JSON.stringify(rules)}`,
    );
    assert.equal(
      cross.findings.filter((f) => f.ruleId === 'MISSING_DEFAULT_EXPORT').length,
      0,
      `Unexpected MISSING_DEFAULT_EXPORT: ${JSON.stringify(rules)}`,
    );
    assert.equal(
      cross.findings.filter((f) => f.ruleId === 'CIRCULAR_DEPENDENCY').length,
      0,
      `Unexpected CIRCULAR_DEPENDENCY: ${JSON.stringify(rules)}`,
    );
    assert.equal(
      cross.findings.filter((f) => f.ruleId === 'BROKEN_RELATIVE_IMPORT').length,
      0,
      `Unexpected BROKEN_RELATIVE_IMPORT: ${JSON.stringify(rules)}`,
    );
    assert.equal(
      cross.findings.filter((f) => f.ruleId === 'ORPHAN_MODULE' && f.file === 'src/utils/index.mjs').length,
      0,
      `Unexpected ORPHAN_MODULE on src/utils/index.mjs: ${JSON.stringify(rules)}`,
    );

    assert.deepEqual(cross.adjMap.get('src/utils/sub.mjs'), ['src/utils/index.mjs']);
    assert.deepEqual(cross.adjMap.get('src/utils/dot.mjs'), ['src/utils/index.mjs']);
    assert.deepEqual(cross.adjMap.get('src/utils/nested/leaf.mjs'), ['src/utils/index.mjs']);
    const appEdges = new Set(cross.adjMap.get('src/app.mjs') || []);
    assert.equal(appEdges.has('src/utils/index.mjs'), true, 'Explicit "./utils/" must resolve to src/utils/index.mjs');
    assert.equal(appEdges.has('src/utils.mjs'), true, 'Extensionless "./utils" must still resolve to sibling src/utils.mjs');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-378: explicit directory specifier "./onlyfile/" does not fall back to sibling file when index.* is missing', () => {
  const tmpDir = makeTempDir('wave04-aud378-missing-');
  try {
    writeFiles(tmpDir, {
      'src/onlyfile.mjs': 'export const value = 1;\n',
      'src/app.mjs': "import { value } from './onlyfile/';\nexport const out = value;\n",
    });

    const cross = runCrossFileAudit(tmpDir);
    const broken = cross.findings.filter((f) => f.ruleId === 'BROKEN_RELATIVE_IMPORT');
    assert.equal(broken.length, 1, `Expected BROKEN_RELATIVE_IMPORT for './onlyfile/', got: ${JSON.stringify(cross.findings)}`);
    assert.equal(broken[0].evidence, './onlyfile/');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-382: matchBackendRoute wildcards, Flask <type:param>, typed {id:int}, trailing slash, root '/' prefix
// ============================================================================
test('AUD-382: matchBackendRoute supports *, Flask <type:param>, typed {id:int}, and trailing slash routes', () => {
  const tmpDir = makeTempDir('wave04-aud382-patterns-');
  try {
    writeFiles(tmpDir, {
      'server/express.mjs': [
        'const app = { all() {}, get() {} };',
        "app.all('/api/proxy/*', (req, res) => res);",
        "app.get('/api/items/:id/', (req, res) => res);",
        '',
      ].join('\n'),
      'server/flask_app.py': [
        '@app.route("/api/users/<int:id>")',
        'def get_user(id):',
        '    return id',
        '',
        '@app.route("/api/slugs/<slug>")',
        'def get_slug(slug):',
        '    return slug',
        '',
        '@app.route("/api/files/<path:subpath>")',
        'def get_file(subpath):',
        '    return subpath',
        '',
      ].join('\n'),
      'server/chi_app.go': [
        'package main',
        'func register(r Router) {',
        '  r.Get("/api/orders/{id:int}", handleOrder)',
        '}',
        '',
      ].join('\n'),
      'client/ui.js': [
        "fetch('/api/proxy/v1/users');",
        "fetch('/api/items/7');",
        "fetch('/api/users/42');",
        "fetch('/api/slugs/hello-world');",
        "fetch('/api/files/docs/2026/spec.pdf');",
        "fetch('/api/orders/99');",
        "fetch('/api/users/42/extra');",
        "fetch('/rpc/unmatched');",
        '',
      ].join('\n'),
    });

    const cross = runCrossFileAudit(tmpDir);
    const brokenApi = cross.findings.filter((f) => f.ruleId === 'BROKEN_API_CONTRACT');
    assert.deepEqual(
      brokenApi.map((f) => f.evidence).sort(),
      ['/api/users/42/extra', '/rpc/unmatched'],
      `Expected only unmatched routes to fail API contract, got: ${JSON.stringify(brokenApi)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-382: root "/" startsWith prefix check does not silently disable BROKEN_API_CONTRACT repo-wide', () => {
  const tmpDir = makeTempDir('wave04-aud382-root-prefix-');
  try {
    writeFiles(tmpDir, {
      'server/http.mjs': [
        'export function handle(pathname) {',
        "  if (!pathname.startsWith('/')) return 400;",
        "  if (pathname === '/api/health') return 200;",
        "  if (pathname.startsWith('/api/v2/')) return 200;",
        '  return 404;',
        '}',
        '',
      ].join('\n'),
      'client/app.js': [
        "fetch('/api/health');",
        "fetch('/api/v2/status');",
        "fetch('/api/missing-endpoint');",
        '',
      ].join('\n'),
    });

    const cross = runCrossFileAudit(tmpDir);
    const brokenApi = cross.findings.filter((f) => f.ruleId === 'BROKEN_API_CONTRACT');
    assert.deepEqual(
      brokenApi.map((f) => f.evidence),
      ['/api/missing-endpoint'],
      `Expected /api/missing-endpoint to be flagged despite pathname.startsWith('/'), got: ${JSON.stringify(brokenApi)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-381: package.json non-dot main/module/types/bin paths and extensionless entries
// ============================================================================
test('AUD-381: package.json flags missing non-dot main/module/types/bin paths while skipping non-dot exports', () => {
  const tmpDir = makeTempDir('wave04-aud381-missing-');
  try {
    writeFiles(tmpDir, {
      'package.json': JSON.stringify(
        {
          name: 'demo-pkg',
          main: 'src/missing-main.js',
          module: 'src/missing-module.mjs',
          types: 'src/missing-types.d.ts',
          bin: { cli: 'bin/missing-cli.mjs' },
          exports: {
            '.': 'bare-export-token',
            './ok': './src/existing.mjs',
          },
        },
        null,
        2,
      ),
      'src/existing.mjs': 'export const ok = true;\n',
    });

    const cross = runCrossFileAudit(tmpDir);
    const brokenManifests = cross.findings.filter((f) => f.ruleId === 'BROKEN_MANIFEST_TARGET');
    const missingPaths = brokenManifests.map((f) => f.evidence).sort();
    assert.deepEqual(missingPaths, [
      'bin/missing-cli.mjs',
      'src/missing-main.js',
      'src/missing-module.mjs',
      'src/missing-types.d.ts',
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-381: extensionless main/module/types entries resolve .js/.mjs/.d.ts and index.* without false positives', () => {
  const tmpDir = makeTempDir('wave04-aud381-extensionless-');
  try {
    writeFiles(tmpDir, {
      'package.json': JSON.stringify(
        {
          name: 'extensionless-pkg',
          main: './src/app',
          module: 'src/esm',
          types: 'src/types',
          bin: 'bin/cli.mjs',
        },
        null,
        2,
      ),
      'src/app.js': 'module.exports = { ok: true };\n',
      'src/esm/index.mjs': 'export const ok = true;\n',
      'src/types.d.ts': 'export declare const ok: boolean;\n',
      'bin/cli.mjs': 'console.log("ok");\n',
    });

    const cross = runCrossFileAudit(tmpDir);
    const brokenManifests = cross.findings.filter((f) => f.ruleId === 'BROKEN_MANIFEST_TARGET');
    assert.equal(
      brokenManifests.length,
      0,
      `Expected no BROKEN_MANIFEST_TARGET for valid extensionless entries, got: ${JSON.stringify(brokenManifests)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-381: explicit trailing-slash main directory without index.* is flagged even if sibling file exists', () => {
  const tmpDir = makeTempDir('wave04-aud381-emptydir-');
  try {
    fs.mkdirSync(path.resolve(tmpDir, 'src/empty-dir'), { recursive: true });
    writeFiles(tmpDir, {
      'package.json': JSON.stringify({ name: 'empty-dir-pkg', main: 'src/empty-dir/' }, null, 2),
      'src/empty-dir.js': 'module.exports = {};\n',
    });

    const cross = runCrossFileAudit(tmpDir);
    const brokenManifests = cross.findings.filter((f) => f.ruleId === 'BROKEN_MANIFEST_TARGET');
    assert.equal(brokenManifests.length, 1);
    assert.equal(brokenManifests[0].evidence, 'src/empty-dir/');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-379: TypeScript `export type *` records resolvedEdges and does not poison isDynamic
// ============================================================================
test('AUD-379: export type * preserves export checking for direct and barrel consumers without false cycle', () => {
  const tmpDir = makeTempDir('wave04-aud379-');
  try {
    writeFiles(tmpDir, {
      'src/types.ts': [
        "import type { createUser } from './service.ts';",
        'export interface User { id: string; creator?: typeof createUser; }',
        "export type Role = 'admin' | 'guest';",
        '',
      ].join('\n'),
      'src/service.ts': [
        "export type * from './types.ts';",
        'export const createUser = (id: string) => ({ id });',
        '',
      ].join('\n'),
      'src/barrel.ts': "export * from './service.ts';\n",
      'src/consumer.ts': [
        "import defaultSvc, { createUser, User, nonexistentFn } from './service.ts';",
        "import { alsoMissing } from './barrel.ts';",
        'export const used = [defaultSvc, createUser, nonexistentFn, alsoMissing];',
        'export type ConsumerUser = User;',
        '',
      ].join('\n'),
    });

    const cross = runCrossFileAudit(tmpDir);
    const brokenNamed = cross.findings.filter((f) => f.ruleId === 'BROKEN_NAMED_EXPORT');
    const missingDefault = cross.findings.filter((f) => f.ruleId === 'MISSING_DEFAULT_EXPORT');
    const cycles = cross.findings.filter((f) => f.ruleId === 'CIRCULAR_DEPENDENCY');

    assert.deepEqual(
      brokenNamed.map((f) => f.evidence).sort(),
      [
        "import { alsoMissing } from './barrel.ts'",
        "import { nonexistentFn } from './service.ts'",
      ],
      `Expected BROKEN_NAMED_EXPORT for nonexistentFn & alsoMissing, got: ${JSON.stringify(brokenNamed)}`,
    );
    assert.equal(
      missingDefault.length,
      1,
      `Expected MISSING_DEFAULT_EXPORT for defaultSvc, got: ${JSON.stringify(missingDefault)}`,
    );
    assert.equal(
      cycles.length,
      0,
      `Type-only edges must not create CIRCULAR_DEPENDENCY: ${JSON.stringify(cycles)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-380: FLOATING_PROMISE ignores esm_reexport and inline `import { type ... }`
// ============================================================================
test('AUD-380: FLOATING_PROMISE ignores esm_reexport and inline type-only imports while keeping real hits', () => {
  const tmpDir = makeTempDir('wave04-aud380-');
  try {
    writeFiles(tmpDir, {
      'src/worker.ts': [
        'export async function syncData() { return 1; }',
        'export function helper() { return 2; }',
        '',
      ].join('\n'),
      'src/reexporter.ts': [
        "export { syncData as run } from './worker.ts';",
        'function run() { return 42; }',
        'run();',
        '',
      ].join('\n'),
      'src/type-importer.ts': [
        "import { helper, type syncData } from './worker.ts';",
        'function syncData() { return helper(); }',
        'syncData();',
        '',
      ].join('\n'),
      'src/real-bug.ts': [
        "import { syncData } from './worker.ts';",
        'syncData();',
        '',
      ].join('\n'),
    });

    const cross = runCrossFileAudit(tmpDir);
    const floating = cross.findings.filter((f) => f.ruleId === 'FLOATING_PROMISE');
    assert.equal(
      floating.length,
      1,
      `Expected exactly 1 FLOATING_PROMISE (src/real-bug.ts), got: ${JSON.stringify(floating)}`,
    );
    assert.equal(floating[0].file, 'src/real-bug.ts');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
