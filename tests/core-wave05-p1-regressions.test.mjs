import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  buildSymbolCallGraph,
  findShortestGraphPath,
  queryAffectedBlastGraph,
} from '../core/cpu-ast-graph-compressor.mjs';
import { rerankCandidates } from '../core/cpu-reranker.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { buildFileSymbolGraphPayload } from '../core/project-graph-builder.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// AUD-145: Multiline JS template literals & Rust lifetime annotations
// =============================================================================
test('AUD-145: multiline JS template literals with /*, closing-line calls, and ${...} interpolations', () => {
  const files = new Map([
    [
      'src/helpers.mjs',
      [
        'export function render(tpl, val) { return [tpl, val]; }',
        'export function realCallee() { return 1; }',
        'export function innerCall() { return 2; }',
        'export function deepCall() { return 3; }',
        'export function afterTemplate() { return 4; }',
      ].join('\n'),
    ],
    [
      'src/app.mjs',
      [
        "import { render, realCallee, innerCall, deepCall, afterTemplate } from './helpers.mjs';",
        'export function runApp() {',
        '  const glob = `',
        '    src/**/*.mjs',
        '    /* not a block comment',
        '    ${innerCall()}',
        '    ${render(`nested',
        '      ${deepCall()}',
        '    `, 0)}',
        '  `;',
        '  render(`line1',
        'line2`, realCallee());',
        '  return afterTemplate(glob);',
        '}',
      ].join('\n'),
    ],
  ]);

  const g = buildSymbolCallGraph(files);
  const callees = Array.from(g.calleesOf.get('runApp')?.values() || []).map((e) => e.name);
  assert.ok(callees.includes('render'), `Expected render in callees, got: ${callees.join(', ')}`);
  assert.ok(callees.includes('realCallee'), `Expected realCallee on template closing line, got: ${callees.join(', ')}`);
  assert.ok(callees.includes('innerCall'), `Expected innerCall inside \${...}, got: ${callees.join(', ')}`);
  assert.ok(callees.includes('deepCall'), `Expected deepCall inside nested template \${...}, got: ${callees.join(', ')}`);
  assert.ok(callees.includes('afterTemplate'), `Expected afterTemplate after multiline template with /*, got: ${callees.join(', ')}`);
});

test('AUD-145: Rust lifetime annotations do not swallow trailing calls while char literals are still stripped', () => {
  const files = new Map([
    [
      'src/lib.rs',
      [
        'pub fn parse_val(s: &str) -> &str {',
        '    s',
        '}',
        'pub fn compute_item(s: &str) -> usize {',
        '    s.len()',
        '}',
        'pub fn ignored_fake() {}',
        "pub fn process<'a, 'b: 'a>(input: &'a str, tag: &'static str) -> usize {",
        "    let x: &'a str = parse_val(input);",
        "    let ch = 'a';",
        "    let esc = '\\'';",
        "    let nl = '\\n';",
        "    let uni = '\\u{1F600}';",
        '    let _note = "ignored_fake()";',
        '    let _ = (ch, esc, nl, uni, tag);',
        '    compute_item(x)',
        '}',
      ].join('\n'),
    ],
  ]);

  const g = buildSymbolCallGraph(files);
  const callees = Array.from(g.calleesOf.get('process')?.values() || []).map((e) => e.name);
  assert.ok(callees.includes('parse_val'), `Expected parse_val after &'a str lifetime, got: ${callees.join(', ')}`);
  assert.ok(callees.includes('compute_item'), `Expected compute_item after char escapes, got: ${callees.join(', ')}`);
  assert.equal(callees.includes('ignored_fake'), false, 'String literal call must stay stripped');
});

// =============================================================================
// AUD-148: Unconditional indented-line fallback misattributing top-level calls
// =============================================================================
test('AUD-148: indented multiline top-level statement is not misattributed to preceding closed function', () => {
  const files = new Map([
    [
      'src/handlers.mjs',
      [
        'export function registerRoute(fn) { return fn; }',
        'export function loginHandler() { return true; }',
      ].join('\n'),
    ],
    [
      'src/routes.mjs',
      [
        "import { registerRoute, loginHandler } from './handlers.mjs';",
        'export function fmt(x) {',
        '  return x;',
        '}',
        '',
        'export const ROUTES = [',
        '  registerRoute(loginHandler),',
        '];',
      ].join('\n'),
    ],
  ]);

  const g = buildSymbolCallGraph(files);
  const fmtCallees = Array.from(g.calleesOf.get('fmt')?.values() || []).map((e) => e.name);
  assert.equal(
    fmtCallees.includes('registerRoute'),
    false,
    `fmt must NOT be recorded as caller of top-level registerRoute, got: ${fmtCallees.join(', ')}`
  );
  const modCallees = Array.from(g.calleesOf.get('module:src/routes.mjs')?.values() || []).map((e) => e.name);
  assert.ok(
    modCallees.includes('registerRoute'),
    `Top-level registerRoute must belong to module:src/routes.mjs, got: ${modCallees.join(', ')}`
  );
});

test('AUD-148: capped >120L function fallback still attributes body calls until closing brace, then stops', () => {
  const bodyLines = Array.from({ length: 128 }, (_, i) => `  const v${i} = ${i};`);
  const srcText = [
    'export function insideHelper() { return 1; }',
    'export function topLevelRegister() { return 2; }',
    'export function hugeHandler() {',
    ...bodyLines,
    '  insideHelper();',
    '}',
    'export const INIT = [',
    '  topLevelRegister(),',
    '];',
  ].join('\n');

  const files = new Map([
    [
      'src/huge.mjs',
      {
        text: srcText,
        // Simulate a legacy capped symbol span (120 lines, ending inside body before closing brace)
        symbols: [
          { name: 'insideHelper', kind: 'function', signature: 'function insideHelper()', startLine: 1, endLine: 1 },
          { name: 'topLevelRegister', kind: 'function', signature: 'function topLevelRegister()', startLine: 2, endLine: 2 },
          { name: 'hugeHandler', kind: 'function', signature: 'function hugeHandler()', startLine: 3, endLine: 122 },
        ],
      },
    ],
  ]);

  const g = buildSymbolCallGraph(files);
  const hugeCallees = Array.from(g.calleesOf.get('hugeHandler')?.values() || []).map((e) => e.name);
  assert.ok(hugeCallees.includes('insideHelper'), 'Capped >120L function must still capture indented call before closing brace');
  assert.equal(
    hugeCallees.includes('topLevelRegister'),
    false,
    'Indented top-level call AFTER closing brace of >120L function must NOT be attributed to hugeHandler'
  );
});

// =============================================================================
// AUD-146: Top-level module callerName collision on basename
// =============================================================================
test('AUD-146: top-level module callers use full relPath and never fabricate cross-subsystem paths', () => {
  const files = new Map([
    ['services/auth/core.mjs', 'export function initAuth() { return true; }\n'],
    ['services/billing/core.mjs', 'export function chargeCard() { return true; }\n'],
    [
      'services/auth/index.mjs',
      "import { initAuth } from './core.mjs';\ninitAuth();\n",
    ],
    [
      'services/billing/index.mjs',
      "import { chargeCard } from './core.mjs';\nchargeCard();\n",
    ],
  ]);

  const g = buildSymbolCallGraph(files);
  assert.equal(g.calleesOf.has('module:index.mjs'), false, 'Basename-only module:index.mjs must not exist');
  assert.ok(g.calleesOf.has('module:services/auth/index.mjs'), 'Auth index must be keyed by full relPath');
  assert.ok(g.calleesOf.has('module:services/billing/index.mjs'), 'Billing index must be keyed by full relPath');

  const bogusPath = findShortestGraphPath(g, 'initAuth', 'chargeCard', { direction: 'both', maxDepth: 4 });
  assert.equal(
    bogusPath.found,
    false,
    `Disconnected subsystems sharing index.mjs basename must not connect via module:index.mjs (got ${bogusPath.formattedHint})`
  );

  // Level 2 unified BFS: connect file:services/auth/index.mjs -> sym:initAuth via module:<relPath>
  const validPath = findShortestGraphPath(g, 'services/auth/index.mjs', 'initAuth', {
    direction: 'both',
    maxDepth: 4,
  });
  assert.equal(validPath.found, true, 'Unified BFS should resolve path from top-level module file to its callee');
  const modNode = validPath.path.find((n) => n.label === 'module:services/auth/index.mjs');
  if (modNode) {
    assert.equal(modNode.file, 'services/auth/index.mjs');
  }
});

// =============================================================================
// AUD-147: Same-named local methods edge dedup & confidence upgrade
// =============================================================================
test('AUD-147: same-named local methods keep distinct edges and project-graph-builder preserves both', () => {
  const tmpDir = makeTempDir('amr-wave05-aud147-');
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'logger.mjs'),
    'export function initLogger() { return "ok"; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'classes.mjs'),
    [
      "import { initLogger } from './logger.mjs';",
      'export class ClassA {',
      '  constructor() {',
      '    initLogger();',
      '  }',
      '}',
      'export class ClassB {',
      '  constructor() {',
      '    initLogger();',
      '  }',
      '}',
    ].join('\n'),
    'utf8'
  );

  const files = new Map([
    ['src/logger.mjs', fs.readFileSync(path.join(tmpDir, 'src', 'logger.mjs'), 'utf8')],
    ['src/classes.mjs', fs.readFileSync(path.join(tmpDir, 'src', 'classes.mjs'), 'utf8')],
  ]);
  const g = buildSymbolCallGraph(files);
  const ctorEdges = Array.from(g.calleesOf.get('constructor')?.values() || []).filter((e) => e.name === 'initLogger');
  assert.equal(
    ctorEdges.length,
    2,
    `Both ClassA.constructor and ClassB.constructor calls to initLogger must be retained, got ${ctorEdges.length}`
  );
  assert.notEqual(ctorEdges[0].callSiteLine, ctorEdges[1].callSiteLine);

  const engine = new RamMemoryEngine({ maxBudgetMb: 64 });
  try {
    engine.warmWorkspace(tmpDir, { startWatcher: false });
    const payload = buildFileSymbolGraphPayload(engine, tmpDir, 'src/classes.mjs');
    assert.equal(payload.ok, true);
    const ctorNodes = payload.nodes.filter((n) => n.symbolName === 'constructor');
    assert.equal(ctorNodes.length, 2, 'Expected two distinct constructor nodes');
    const loggerNode = payload.nodes.find((n) => n.symbolName === 'initLogger');
    assert.ok(loggerNode, 'Expected external initLogger node');
    for (const cn of ctorNodes) {
      assert.ok(
        payload.edges.some((e) => e.source === cn.id && e.target === loggerNode.id),
        `Expected call edge from constructor at L${cn.startLine} to initLogger`
      );
    }
  } finally {
    engine.close();
  }
});

test('AUD-147: addEdge upgrades confidence (AMBIGUOUS -> EXTRACTED) and updates callSiteLine without downgrading', () => {
  const files = new Map([
    ['src/a.mjs', 'export function helper() { return 1; }\n'],
    ['src/b.mjs', 'export function helper() { return 2; }\n'],
    [
      'src/caller.mjs',
      [
        "import { helper } from './a.mjs';",
        'export function run(obj) {',
        '  obj.helper();', // L3: dotted -> INFERRED (1 imported target) or AMBIGUOUS
        '  helper();',     // L4: direct imported -> EXTRACTED
        '  obj.helper();', // L5: must NOT downgrade back from EXTRACTED
        '}',
      ].join('\n'),
    ],
  ]);

  const g = buildSymbolCallGraph(files);
  const outEdges = Array.from(g.calleesOf.get('run')?.values() || []).filter((e) => e.name === 'helper');
  assert.equal(outEdges.length, 1, 'Same enclosing scope should deduplicate to 1 edge');
  assert.equal(outEdges[0].confidence, 'EXTRACTED', 'Later direct call must upgrade edge confidence to EXTRACTED');
  assert.equal(outEdges[0].callSiteLine, 4, 'Upgraded edge must record callSiteLine of the higher-confidence call');

  const inEdges = Array.from(g.callersOf.get('helper')?.values() || []).filter((e) => e.name === 'run');
  assert.equal(inEdges.length, 1);
  assert.equal(inEdges[0].confidence, 'EXTRACTED', 'callersOf edge must also upgrade to EXTRACTED');
  assert.equal(inEdges[0].callSiteLine, 4);
});

// =============================================================================
// AUD-149: Python import resolution & JS side-effect / namespace / type re-exports
// =============================================================================
test('AUD-149: Python imports work in queryAffectedBlastGraph and buildSymbolCallGraph, and reject out-of-root dot climbs', () => {
  const pyFiles = new Map([
    ['core.py', 'def root_only():\n    return 0\n'],
    ['other/core.py', 'def run_job():\n    return "other"\n'],
    ['pkg/core.py', 'def run_job():\n    return "pkg"\n'],
    [
      'pkg/service.py',
      [
        'from .core import run_job',
        'def execute():',
        '    return run_job()',
      ].join('\n'),
    ],
    [
      'pkg/consumer_abs.py',
      [
        'import pkg.core',
        'def trigger():',
        '    return pkg.core.run_job()',
      ].join('\n'),
    ],
    [
      'pkg/bad_climb.py',
      [
        'from ...core import root_only',
        'def bad():',
        '    return root_only()',
      ].join('\n'),
    ],
  ]);

  const blast = queryAffectedBlastGraph(pyFiles, 'pkg/core.py');
  assert.equal(blast.ok, true);
  const affectedFiles = blast.affected.map((h) => h.file);
  assert.ok(affectedFiles.includes('pkg/service.py'), `Expected pkg/service.py via relative import, got: ${affectedFiles.join(', ')}`);
  assert.ok(affectedFiles.includes('pkg/consumer_abs.py'), `Expected pkg/consumer_abs.py via absolute import, got: ${affectedFiles.join(', ')}`);

  // Out-of-root climb `from ...core import root_only` in `pkg/bad_climb.py` must NOT resolve to root `core.py`
  const rootBlast = queryAffectedBlastGraph(pyFiles, 'core.py');
  assert.equal(
    rootBlast.affected.some((h) => h.file === 'pkg/bad_climb.py'),
    false,
    'Out-of-root Python relative import (3 dots from depth 1) must be rejected'
  );

  // buildSymbolCallGraph import-aware disambiguation & EXTRACTED confidence for Python
  const g = buildSymbolCallGraph(pyFiles);
  const execEdges = Array.from(g.calleesOf.get('execute')?.values() || []).filter((e) => e.name === 'run_job');
  assert.equal(execEdges.length, 1);
  assert.equal(execEdges[0].file, 'pkg/core.py', 'Python import must disambiguate pkg/core.py over other/core.py');
  assert.equal(execEdges[0].confidence, 'EXTRACTED', 'Explicitly imported Python symbol must achieve EXTRACTED confidence');
});

test('AUD-149: JS/TS side-effect imports without semicolons, export * as ns, and export type re-exports', () => {
  const jsFiles = new Map([
    ['src/init.mjs', 'export const INIT = true;\n'],
    ['src/b.mjs', 'export const x = 1;\n'],
    ['src/ns.mjs', 'export const n = 2;\n'],
    ['src/types.ts', 'export interface Foo { id: string; }\n'],
    [
      'src/entry.ts',
      [
        "import './init.mjs'",
        "import { x } from './b.mjs'",
        "export * as ns from './ns.mjs'",
        "export type { Foo } from './types.ts'",
        'export const val = x;',
      ].join('\n'),
    ],
  ]);

  const initBlast = queryAffectedBlastGraph(jsFiles, 'src/init.mjs');
  const initHit = initBlast.affected.find((h) => h.file === 'src/entry.ts');
  assert.ok(initHit, 'Side-effect import `import \'./init.mjs\'` must be captured');
  assert.equal(initHit.viaLocation, 'src/entry.ts:L1');

  const bBlast = queryAffectedBlastGraph(jsFiles, 'src/b.mjs');
  const bHit = bBlast.affected.find((h) => h.file === 'src/entry.ts');
  assert.ok(bHit, 'Named import after semicolon-less side-effect import must be captured');
  assert.equal(bHit.viaLocation, 'src/entry.ts:L2', 'Line number must be L2, not swallowed into L1');

  const nsBlast = queryAffectedBlastGraph(jsFiles, 'src/ns.mjs');
  const nsHit = nsBlast.affected.find((h) => h.file === 'src/entry.ts');
  assert.ok(nsHit, '`export * as ns from` must be captured');
  assert.equal(nsHit.viaRelation, 're_exports');
  assert.equal(nsHit.viaLocation, 'src/entry.ts:L3');

  const typeBlast = queryAffectedBlastGraph(jsFiles, 'src/types.ts');
  const typeHit = typeBlast.affected.find((h) => h.file === 'src/entry.ts');
  assert.ok(typeHit, '`export type { Foo } from` must be captured');
  assert.equal(typeHit.viaRelation, 're_exports');
  assert.equal(typeHit.viaLocation, 'src/entry.ts:L4');
});

// =============================================================================
// AUD-154: Pre-lowercasing breaks camelCase/PascalCase AST sub-token matching
// =============================================================================
test('AUD-154: rerankCandidates preserves camelCase/PascalCase casing for AST & path sub-token matching', () => {
  const candidates = [
    {
      relPath: 'core/command_security.mjs',
      rrfScore: 0.5,
      similarity: 0.5,
      bm25fScore: 1.0,
      snippetText: 'export function check_command_security() { return true; }',
      symbols: [{ name: 'check_command_security', startLine: 1, endLine: 1 }],
      startLine: 1,
      endLine: 5,
    },
    {
      relPath: 'core/CommandSecurity.mjs',
      rrfScore: 0.5,
      similarity: 0.5,
      bm25fScore: 1.0,
      snippetText: 'export function checkCommandSecurity() { return true; }',
      symbols: [{ name: 'checkCommandSecurity', startLine: 1, endLine: 1 }],
      startLine: 1,
      endLine: 5,
    },
  ];

  const resEn = rerankCandidates('command security', candidates, { topK: 5, skipTelemetry: true });
  const snakeScore = resEn.results.find((r) => r.relPath === 'core/command_security.mjs')?.rerankScore;
  const camelScore = resEn.results.find((r) => r.relPath === 'core/CommandSecurity.mjs')?.rerankScore;
  assert.equal(
    camelScore,
    snakeScore,
    `camelCase/PascalCase candidate (${camelScore}) must receive the same AST sub-token bonus as snake_case (${snakeScore})`
  );

  // Bilingual RU query case
  const ruCandidates = [
    {
      relPath: 'core/secret_guard.mjs',
      rrfScore: 0.5,
      similarity: 0.5,
      bm25fScore: 1.0,
      snippetText: 'export function secret_guard() { return true; }',
      symbols: [{ name: 'secret_guard', startLine: 1, endLine: 1 }],
      startLine: 1,
      endLine: 5,
    },
    {
      relPath: 'core/SecretGuard.mjs',
      rrfScore: 0.5,
      similarity: 0.5,
      bm25fScore: 1.0,
      snippetText: 'export class SecretGuard {}',
      symbols: [{ name: 'SecretGuard', startLine: 1, endLine: 1 }],
      startLine: 1,
      endLine: 5,
    },
  ];

  const resRu = rerankCandidates('защита секретов', ruCandidates, { topK: 5, skipTelemetry: true });
  const ruSnake = resRu.results.find((r) => r.relPath === 'core/secret_guard.mjs')?.rerankScore;
  const ruPascal = resRu.results.find((r) => r.relPath === 'core/SecretGuard.mjs')?.rerankScore;
  assert.equal(
    ruPascal,
    ruSnake,
    `PascalCase candidate (${ruPascal}) must match snake_case (${ruSnake}) on bilingual RU query`
  );
});
