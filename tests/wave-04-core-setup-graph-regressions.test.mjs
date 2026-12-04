import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir as _makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { recommendProjectSetup } from '../core/project-setup-recommender.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import {
  findGraphPathImpl,
  queryKnowledgeGraphImpl,
  verifyContractsInRamImpl,
} from '../core/ram/ram-graph-queries.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

function makeTempDir(prefix) {
  const dir = _makeTempDir(prefix);
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function toUtf16LeWithBom(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

function toUtf16BeWithBom(text) {
  const le = Buffer.from(text, 'utf16le');
  le.swap16();
  return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
}

test('AUD-627: readTextSafe decodes Windows UTF-16 LE/BE BOM manifests for dependency detection', () => {
  const wsLe = makeTempDir('amr-w4-utf16le-');
  fs.writeFileSync(path.join(wsLe, 'app.py'), 'print("ok")\n', 'utf8');
  fs.writeFileSync(
    path.join(wsLe, 'requirements.txt'),
    toUtf16LeWithBom('playwright==1.48.0\nposthog==3.6.0\n')
  );

  const recLe = recommendProjectSetup({ workspaceRoot: wsLe, lang: 'en' });
  assert.equal(recLe.ok, true);
  assert.ok(recLe.externalIntegrations.some((e) => e.id === 'playwright'), 'UTF-16 LE requirements.txt must detect playwright');
  assert.ok(recLe.externalIntegrations.some((e) => e.id === 'posthog'), 'UTF-16 LE requirements.txt must detect posthog');
  assert.ok(recLe.recommendedLocalSkills.some((s) => s.slug === 'playwright-cli'));

  const wsBe = makeTempDir('amr-w4-utf16be-');
  fs.writeFileSync(path.join(wsBe, 'app.py'), 'print("ok")\n', 'utf8');
  fs.writeFileSync(
    path.join(wsBe, 'requirements.txt'),
    toUtf16BeWithBom('playwright>=1.45.0\n')
  );

  const recBe = recommendProjectSetup({ workspaceRoot: wsBe, lang: 'en' });
  assert.equal(recBe.ok, true);
  assert.ok(recBe.externalIntegrations.some((e) => e.id === 'playwright'), 'UTF-16 BE requirements.txt must detect playwright');
});

test('AUD-624: non-JS manifest scanner matches slash-delimited go.mod deps and ignores comments, prose descriptions, and examples/fixtures', () => {
  // Go service with slash-delimited require paths and commented dependency
  const wsGo = makeTempDir('amr-w4-gomod-');
  fs.writeFileSync(path.join(wsGo, 'main.go'), 'package main\nfunc main() {}\n', 'utf8');
  fs.writeFileSync(
    path.join(wsGo, 'go.mod'),
    [
      'module example.com/myservice',
      '',
      'go 1.22',
      '',
      'require (',
      '\tgithub.com/playwright-community/playwright-go v0.4702.0',
      '\tgithub.com/posthog/posthog-go v1.2.24 // analytics',
      '\t// github.com/supabase-community/supabase-go v0.0.1',
      ')',
      '',
    ].join('\n'),
    'utf8'
  );

  const recGo = recommendProjectSetup({ workspaceRoot: wsGo, lang: 'en' });
  assert.equal(recGo.ok, true);
  assert.ok(recGo.externalIntegrations.some((e) => e.id === 'playwright'), 'go.mod slash-delimited playwright-go must match');
  assert.ok(recGo.externalIntegrations.some((e) => e.id === 'posthog'), 'go.mod slash-delimited posthog-go must match');
  assert.equal(
    recGo.externalIntegrations.some((e) => e.id === 'context7'),
    false,
    'Commented-out supabase-go in go.mod must not trigger context7'
  );

  // Python repo with prose description, comments, and examples/fixtures manifests
  const wsPy = makeTempDir('amr-w4-py-fp-');
  fs.mkdirSync(path.join(wsPy, 'examples'), { recursive: true });
  fs.mkdirSync(path.join(wsPy, 'fixtures'), { recursive: true });
  fs.writeFileSync(path.join(wsPy, 'main.py'), 'def run(): return 1\n', 'utf8');
  fs.writeFileSync(
    path.join(wsPy, 'pyproject.toml'),
    [
      '[project]',
      'name = "clean-backend"',
      'description = "Lighter alternative to playwright, posthog, and supabase"',
      'keywords = ["playwright", "posthog", "supabase"]',
      'dependencies = [',
      '  # "playwright>=1.40",',
      '  "httpx>=0.27", # not posthog or supabase',
      ']',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsPy, 'requirements.txt'),
    '# playwright==1.48.0\nhttpx==0.27.0 # posthog\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsPy, 'examples', 'requirements.txt'),
    'playwright==1.48.0\nposthog==3.6.0\nsupabase==2.0.0\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsPy, 'fixtures', 'requirements.txt'),
    'playwright==1.48.0\n',
    'utf8'
  );

  const recPy = recommendProjectSetup({ workspaceRoot: wsPy, lang: 'en' });
  assert.equal(recPy.ok, true);
  assert.equal(recPy.externalIntegrations.some((e) => e.id === 'playwright'), false, 'Comments/prose/examples must not trigger playwright');
  assert.equal(recPy.externalIntegrations.some((e) => e.id === 'posthog'), false, 'Comments/prose/examples must not trigger posthog');
  assert.equal(recPy.externalIntegrations.some((e) => e.id === 'context7'), false, 'Comments/prose/examples must not trigger context7');
  assert.equal(recPy.recommendedLocalSkills.some((s) => s.slug === 'playwright-cli'), false);

  // Cargo.toml [package] prose ignored while [dependencies] / [dependencies.posthog] works
  const wsRs = makeTempDir('amr-w4-cargo-');
  fs.mkdirSync(path.join(wsRs, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsRs, 'src', 'main.rs'), 'fn main() {}\n', 'utf8');
  fs.writeFileSync(
    path.join(wsRs, 'Cargo.toml'),
    [
      '[package]',
      'name = "demo"',
      'description = "Does not use playwright"',
      '',
      '[dependencies.posthog]',
      'version = "0.3"',
      '',
    ].join('\n'),
    'utf8'
  );
  const recRs = recommendProjectSetup({ workspaceRoot: wsRs, lang: 'en' });
  assert.equal(recRs.ok, true);
  assert.equal(recRs.externalIntegrations.some((e) => e.id === 'playwright'), false);
  assert.ok(recRs.externalIntegrations.some((e) => e.id === 'posthog'), '[dependencies.posthog] subtable must match');
});

test('AUD-628: hasTests ignores npm init placeholder scripts.test and playground/fixtures/testdata files', () => {
  const ws = makeTempDir('amr-w4-hastests-');
  fs.mkdirSync(path.join(ws, 'playground'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'fixtures'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'testdata'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'package.json'),
    JSON.stringify({
      name: 'small-cli',
      version: '1.0.0',
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }),
    'utf8'
  );
  fs.writeFileSync(path.join(ws, 'index.js'), 'console.log("hi");\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'playground', 'scratch.js'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'fixtures', 'sample.js'), 'export const y = 2;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'testdata', 'case.js'), 'export const z = 3;\n', 'utf8');

  const rec = recommendProjectSetup({ workspaceRoot: ws, lang: 'en' });
  assert.equal(rec.ok, true);
  assert.equal(rec.stack.hasTests, false, 'Placeholder scripts.test and playground/fixtures must not set hasTests=true');
  assert.equal(rec.recommendedToggles.testImpactVerify, false);
  assert.equal(rec.recommendedHookProfile, 'minimal');
});

test('AUD-623: docs/examples/fixtures JSX/TSX files do not trigger false hasFrontend detection', () => {
  const ws = makeTempDir('amr-w4-jsx-docs-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'packages', 'core', 'examples'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'cli.py'), 'def main():\n    return 0\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'docs', 'Demo.tsx'), 'export const Demo = () => <div />;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'packages', 'core', 'examples', 'Widget.jsx'), 'export const W = () => <span />;\n', 'utf8');

  const rec = recommendProjectSetup({ workspaceRoot: ws, lang: 'en' });
  assert.equal(rec.ok, true);
  assert.equal(rec.stack.hasFrontend, false, 'JSX/TSX only in docs/ or nested examples/ must not trigger hasFrontend');
  assert.equal(rec.recommendedToggles.uiDesignPreviewGate, false);
  assert.equal(rec.recommendedLocalSkills.some((s) => s.slug === 'ui-ux-design-system'), false);
  assert.equal(rec.projectHygieneSuggestions.some((h) => h.kind === 'design_md'), false);
});

test('AUD-626: hasEnvFiles excludes public .env.example/.sample/.template files and detects .env.local', () => {
  const wsPublicOnly = makeTempDir('amr-w4-env-pub-');
  fs.writeFileSync(path.join(wsPublicOnly, 'index.js'), 'console.log(1);\n', 'utf8');
  fs.writeFileSync(path.join(wsPublicOnly, '.env.example'), 'API_KEY=your_key_here\n', 'utf8');
  fs.writeFileSync(path.join(wsPublicOnly, '.env.sample'), 'DB_URL=postgres://localhost/db\n', 'utf8');
  fs.writeFileSync(path.join(wsPublicOnly, '.env.template'), 'SECRET=changeme\n', 'utf8');

  const recPub = recommendProjectSetup({ workspaceRoot: wsPublicOnly, lang: 'en' });
  assert.equal(recPub.ok, true);
  assert.equal(
    recPub.projectHygieneSuggestions.some((h) => h.kind === 'agentignore'),
    false,
    'Public .env.example/.sample/.template alone must not trigger agentignore warning'
  );

  const wsLocalEnv = makeTempDir('amr-w4-env-local-');
  fs.writeFileSync(path.join(wsLocalEnv, 'index.js'), 'console.log(1);\n', 'utf8');
  fs.writeFileSync(path.join(wsLocalEnv, '.gitignore'), '.env.local\n', 'utf8');
  fs.writeFileSync(path.join(wsLocalEnv, '.env.local'), 'SECRET=real\n', 'utf8');

  const recLocal = recommendProjectSetup({ workspaceRoot: wsLocalEnv, lang: 'en' });
  assert.equal(recLocal.ok, true);
  assert.ok(
    recLocal.projectHygieneSuggestions.some((h) => h.kind === 'agentignore'),
    'Real .env.local file must trigger agentignore suggestion'
  );
});

test('AUD-625: non-JS supabase and pytest signals drive Context7 and hasTests recommendations', () => {
  const ws = makeTempDir('amr-w4-py-signals-');
  fs.writeFileSync(path.join(ws, 'service.py'), 'def fetch(): return []\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'pyproject.toml'),
    [
      '[project]',
      'name = "supa-service"',
      'dependencies = [',
      '  "supabase>=2.0.0",',
      ']',
      '',
      '[project.optional-dependencies]',
      'dev = ["pytest>=8.0.0"]',
      '',
    ].join('\n'),
    'utf8'
  );

  const rec = recommendProjectSetup({ workspaceRoot: ws, lang: 'en' });
  assert.equal(rec.ok, true);
  assert.ok(
    rec.externalIntegrations.some((e) => e.id === 'context7'),
    'Python supabase dependency must recommend Context7 MCP'
  );
  assert.equal(rec.stack.hasTests, true, 'Declared pytest dependency must set hasTests=true');
  assert.equal(rec.recommendedToggles.testImpactVerify, true);
});

test('AUD-659: mode="path" and findGraphPathImpl resolve absolute in-workspace from/to paths', () => {
  const ws = makeTempDir('amr-w4-path-abs-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  const aAbs = path.join(ws, 'src', 'a.mjs');
  const bAbs = path.join(ws, 'src', 'b.mjs');
  fs.writeFileSync(aAbs, "import { helperB } from './b.mjs';\nexport function runA() { return helperB(); }\n", 'utf8');
  fs.writeFileSync(bAbs, 'export function helperB() { return 42; }\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    engine.warmWorkspace(ws, { startWatcher: false });

    const qRes = queryKnowledgeGraphImpl(engine, ws, {
      mode: 'path',
      from: aAbs,
      to: bAbs,
      startWatcher: false,
    });
    assert.equal(qRes.ok, true);
    assert.equal(qRes.found, true, `Expected path between absolute paths, got: ${qRes.formatted}`);
    assert.ok(qRes.hops >= 1);

    const directRes = findGraphPathImpl(engine, ws, aAbs, bAbs, { startWatcher: false });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.found, true, `Expected direct findGraphPathImpl hit for absolute paths, got: ${directRes.formattedHint}`);
  } finally {
    engine.close();
  }
});

test('AUD-660: case-insensitive scoped explain (file#symbol) selects the matching case variant in the target file', () => {
  const ws = makeTempDir('amr-w4-explain-ci-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.mjs'), 'export class Parser {\n  parse() { return 1; }\n}\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'b.mjs'), 'export function parser() {\n  return 2;\n}\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'c.mjs'), 'export function unrelated() { return 3; }\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    engine.warmWorkspace(ws, { startWatcher: false });

    const expB = queryKnowledgeGraphImpl(engine, ws, {
      mode: 'explain',
      target: 'src/b.mjs#PARSER',
      startWatcher: false,
    });
    assert.equal(expB.ok, true);
    assert.equal(expB.found, true, `Expected case-insensitive scoped explain to find parser in src/b.mjs, got: ${expB.formatted}`);
    assert.match(expB.formatted, /`parser`/);
    assert.match(expB.formatted, /Defined In \[EXTRACTED\]:.*src\/b\.mjs:1/);

    const expC = queryKnowledgeGraphImpl(engine, ws, {
      mode: 'explain',
      target: 'src/c.mjs#PARSER',
      startWatcher: false,
    });
    assert.equal(expC.ok, true);
    assert.equal(expC.found, false, 'Scoped explain must still return found:false when target file has no matching symbol');
  } finally {
    engine.close();
  }
});

test('AUD-658: verifyContractsInRamImpl refuses partialLazyLoad workspaces without poisoning ws.simHashIndex', () => {
  const wsDir = makeTempDir('amr-w4-partial-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  const libPath = path.join(wsDir, 'src', 'lib.mjs');
  const consumerPath = path.join(wsDir, 'src', 'consumer.mjs');
  fs.writeFileSync(libPath, 'export function alphaExport(a, b) {\n  const x = a + b;\n  return x * 2;\n}\n', 'utf8');
  fs.writeFileSync(consumerPath, "import { alphaExport } from './lib.mjs';\nexport function useAlpha() { return alphaExport(1, 2); }\n", 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    // Cold single-file slice triggers partialLazyLoad=true with files.size=1
    const sliceRes = engine.slice(wsDir, 'src/lib.mjs', { startLine: 1, endLine: 5 });
    assert.equal(sliceRes.ok, true);
    const ws = engine.getOrCreateWorkspace(wsDir);
    assert.equal(ws.partialLazyLoad, true);
    assert.equal(ws.files.size, 1);

    // Breaking export removal on disk + upsert while still partialLazyLoad
    fs.writeFileSync(libPath, 'export function renamedExport(a, b) {\n  const x = a + b;\n  return x * 2;\n}\n', 'utf8');
    engine.upsertFile(wsDir, libPath, { rebuildDeps: false });

    const partialCheck = verifyContractsInRamImpl(engine, wsDir, 'src/lib.mjs');
    assert.equal(partialCheck.ok, false, 'verifyContractsInRamImpl must return ok:false on partialLazyLoad workspaces');
    assert.equal(ws.simHashIndex ?? null, null, 'partialLazyLoad must not poison ws.simHashIndex');

    // After full warm, contract verification catches the broken import in consumer.mjs
    engine.warmWorkspace(wsDir, { startWatcher: false });
    assert.equal(ws.partialLazyLoad, false);
    const warmCheck = verifyContractsInRamImpl(engine, wsDir, 'src/lib.mjs');
    assert.equal(warmCheck.ok, true);
    assert.equal(warmCheck.valid, false, 'Warmed workspace must detect broken import in src/consumer.mjs');
    assert.ok(warmCheck.brokenImports.length >= 1);
  } finally {
    engine.close();
  }
});

test('AUD-661: verifyContractsInRamImpl skips synchronous full ws.simHashIndex build when workspace exceeds 1500 files', () => {
  const wsDir = makeTempDir('amr-w4-simhash-cap-');
  for (let i = 0; i < 1505; i++) {
    const sub = path.join(wsDir, `p${i % 10}`);
    if (!fs.existsSync(sub)) fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(sub, `f_${i}.mjs`),
      `export function computeItem_${i}(a, b) {\n  const sum = a + b + ${i};\n  return sum * 2;\n}\n`,
      'utf8'
    );
  }

  const engine = new RamMemoryEngine({ budgetMb: 256, startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    engine.warmWorkspace(wsDir, { startWatcher: false });
    const ws = engine.getOrCreateWorkspace(wsDir);
    assert.ok(ws.files.size > 1500);
    assert.equal(ws.simHashIndex ?? null, null);

    const res = verifyContractsInRamImpl(engine, wsDir, 'p0/f_0.mjs');
    assert.equal(res.ok, true);
    assert.equal(res.valid, true);
    assert.equal(
      ws.simHashIndex ?? null,
      null,
      'verifyContractsInRamImpl must not synchronously build ws.simHashIndex when ws.files.size > 1500'
    );
  } finally {
    engine.close();
  }
});
