import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

registerSuiteLifecycle(test);

import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { fuseHybridCandidates } from '../core/ram/ram-search.mjs';
import { scanShortcutDebt } from '../core/shortcut-debt-ledger.mjs';

function initTempGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
}

test('AUD-657: queryKnowledgeGraph respects engine.defaultStartWatcher === false when startWatcher is omitted', () => {
  const wsDir = makeTempDir('amr-aud657-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'src', 'a.mjs'),
    "import { bFn } from './b.mjs';\nexport function aFn() { return bFn(); }\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'b.mjs'),
    'export function bFn() { return 1; }\n',
    'utf8'
  );
  fs.writeFileSync(path.join(wsDir, 'README.md'), '# Demo\nUses `src/a.mjs`.\n', 'utf8');

  const engine = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    for (const mode of ['summary', 'clusters', 'god_nodes', 'bridges', 'questions', 'report']) {
      const res = engine.queryKnowledgeGraph(wsDir, { mode });
      assert.equal(res.ok, true, `mode=${mode} should succeed`);
      const ws = engine.getOrCreateWorkspace(wsDir);
      assert.equal(ws.watcher, null, `mode=${mode} must not spawn fs.watch when defaultStartWatcher=false`);
    }

    const pathRes = engine.queryKnowledgeGraph(wsDir, { mode: 'path', from: 'aFn', to: 'bFn' });
    assert.equal(pathRes.ok, true);
    assert.equal(engine.getOrCreateWorkspace(wsDir).watcher, null, 'mode=path must not spawn fs.watch');

    const explainRes = engine.queryKnowledgeGraph(wsDir, { mode: 'explain', target: 'src/a.mjs' });
    assert.equal(explainRes.ok, true);
    assert.equal(engine.getOrCreateWorkspace(wsDir).watcher, null, 'mode=explain must not spawn fs.watch');

    const affectedRes = engine.queryKnowledgeGraph(wsDir, { mode: 'affected', target: 'src/b.mjs' });
    assert.equal(affectedRes.ok, true);
    assert.equal(engine.getOrCreateWorkspace(wsDir).watcher, null, 'mode=affected must not spawn fs.watch');

    const docRes = engine.queryKnowledgeGraph(wsDir, { mode: 'doc_refs', target: 'src/a.mjs' });
    assert.equal(docRes.ok, true);
    assert.equal(engine.getOrCreateWorkspace(wsDir).watcher, null, 'mode=doc_refs must not spawn fs.watch');

    // Explicit startWatcher: true still activates watcher when requested
    const explicitRes = engine.queryKnowledgeGraph(wsDir, { mode: 'summary', startWatcher: true });
    assert.equal(explicitRes.ok, true);
    assert.notEqual(engine.getOrCreateWorkspace(wsDir).watcher, null, 'explicit startWatcher: true should activate watcher');
  } finally {
    engine.close();
  }
});

test('AUD-656: scoped explain (file#symbol) checks callerFile on calleesOf and rejects symbols owned by another file', () => {
  const wsDir = makeTempDir('amr-aud656-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'src', 'a.mjs'),
    [
      "import { betaOnly } from './b.mjs';",
      'export function helper() { return 1; }',
      'export function alphaCaller() { return betaOnly(); }',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'b.mjs'),
    [
      "import { helper } from './a.mjs';",
      'export function betaOnly() { return helper(); }',
      'helper();',
      '',
    ].join('\n'),
    'utf8'
  );

  const engine = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    // betaOnly is defined in src/b.mjs, calls helper in src/a.mjs, and is called by alphaCaller in src/a.mjs.
    // Querying src/a.mjs#betaOnly must NOT falsely match via callersOf.file or calleesOf.file.
    const wrongFile = engine.queryKnowledgeGraph(wsDir, { mode: 'explain', target: 'src/a.mjs#betaOnly' });
    assert.equal(wrongFile.ok, true);
    assert.equal(wrongFile.found, false, 'src/a.mjs#betaOnly must not report found=true');

    // Querying the owning file src/b.mjs#betaOnly succeeds.
    const rightFile = engine.queryKnowledgeGraph(wsDir, { mode: 'explain', target: 'src/b.mjs#betaOnly' });
    assert.equal(rightFile.ok, true);
    assert.equal(rightFile.found, true);
    assert.equal(rightFile.target, 'betaOnly');
    assert.match(rightFile.formatted, /src\/b\.mjs/);

    // Unextracted caller symbol (module:src/b.mjs) present only in calleesOf matches its callerFile (src/b.mjs)
    // and does NOT match the callee's file (src/a.mjs).
    const unextractedOwn = engine.queryKnowledgeGraph(wsDir, { mode: 'explain', target: 'src/b.mjs#module:src/b.mjs' });
    assert.equal(unextractedOwn.ok, true);
    assert.equal(unextractedOwn.found, true, 'unextracted caller symbol in calleesOf should match its own callerFile');

    const unextractedOther = engine.queryKnowledgeGraph(wsDir, { mode: 'explain', target: 'src/a.mjs#module:src/b.mjs' });
    assert.equal(unextractedOther.ok, true);
    assert.equal(unextractedOther.found, false, 'unextracted caller symbol must not match callee file');
  } finally {
    engine.close();
  }
});

test('AUD-662: fuseHybridCandidates boosts explicit/context/pinned candidates before slicing pool to poolCap', () => {
  const wsDir = makeTempDir('amr-aud662-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

  // 20 distractor files with higher base rrf/bm25 signals (~0.24) than unboosted pinned files (~0.03..0.17),
  // so rerankCandidates places all 4 pinned entries in positions 21..24 before boosts are applied.
  for (let i = 0; i < 20; i++) {
    const id = String(i).padStart(2, '0');
    fs.writeFileSync(
      path.join(wsDir, 'src', `worker_${id}.mjs`),
      [
        `export function runStep${id}(input) {`,
        `  return input + ${i};`,
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  // 4 pinned files with zero lexical overlap with the rerank query
  fs.writeFileSync(
    path.join(wsDir, 'src', 'pinned-explicit.mjs'),
    'export function silentAnchor() { return 42; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'pinned-context.mjs'),
    'export function contextAnchor() { return 11; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'pinned-sym.mjs'),
    'export function obscureWidget() { return 7; }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'pinned-ctx-sym.mjs'),
    'export function latentHook() { return 99; }\n',
    'utf8'
  );

  const engine = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    const ws = engine.ensureWarm(wsDir, { startWatcher: false });
    const preMergedMap = new Map();
    const preLexScoreByFile = new Map();

    for (let i = 0; i < 20; i++) {
      const rel = `src/worker_${String(i).padStart(2, '0')}.mjs`;
      const entry = ws.files.get(rel);
      assert.ok(entry);
      const key = `${rel}:1-4`;
      preMergedMap.set(key, {
        sliceKey: key,
        entry,
        file: rel,
        relPath: rel,
        line: 1,
        startLine: 1,
        endLine: 4,
        similarity: 0,
        rrfScore: 0.03,
      });
      preLexScoreByFile.set(rel, 3);
    }

    const expRel = 'src/pinned-explicit.mjs';
    const expEntry = ws.files.get(expRel);
    // Intentionally omit `file` on explicit entry to verify `c.relPath || c.file` fallback
    preMergedMap.set(`${expRel}:1-1`, {
      sliceKey: `${expRel}:1-1`,
      entry: expEntry,
      relPath: expRel,
      line: 1,
      startLine: 1,
      endLine: 1,
      similarity: 0,
      rrfScore: 0.005,
    });

    const ctxRel = 'src/pinned-context.mjs';
    preMergedMap.set(`${ctxRel}:1-1`, {
      sliceKey: `${ctxRel}:1-1`,
      entry: ws.files.get(ctxRel),
      relPath: ctxRel,
      line: 1,
      startLine: 1,
      endLine: 1,
      similarity: 0.6,
      rrfScore: 0.02,
    });

    const expSymRel = 'src/pinned-sym.mjs';
    const expSymKey = `${expSymRel}:1-1#sym:obscureWidget`;
    preMergedMap.set(expSymKey, {
      sliceKey: expSymKey,
      entry: ws.files.get(expSymRel),
      file: expSymRel,
      relPath: expSymRel,
      line: 1,
      startLine: 1,
      endLine: 1,
      similarity: 0,
      rrfScore: 0.005,
    });

    const ctxSymRel = 'src/pinned-ctx-sym.mjs';
    const ctxSymKey = `${ctxSymRel}:1-1#sym:latentHook`;
    preMergedMap.set(ctxSymKey, {
      sliceKey: ctxSymKey,
      entry: ws.files.get(ctxSymRel),
      file: ctxSymRel,
      relPath: ctxSymRel,
      line: 1,
      startLine: 1,
      endLine: 1,
      similarity: 0,
      rrfScore: 0.005,
    });

    const fused = fuseHybridCandidates(ws, {
      rerankQuery: 'quantumFluxCalibration pipeline handler',
      preMergedMap,
      preLexScoreByFile,
      explicitFiles: new Set([expRel]),
      contextFiles: new Set([ctxRel]),
      explicitSymSliceKeys: new Set([expSymKey]),
      contextSymSliceKeys: new Set([ctxSymKey]),
      maxResults: 5,
      poolCap: 12,
      useRerank: true,
      skipRerankTelemetry: true,
    });

    assert.equal(fused.usedRerank, true);
    assert.ok(fused.pool.length <= 12, 'pool must remain capped at poolCap');
    assert.ok(
      fused.pool.some((p) => (p.relPath || p.file) === expRel),
      'explicitFile must survive rerank truncation before boosting'
    );
    assert.ok(
      fused.pool.some((p) => (p.relPath || p.file) === ctxRel),
      'contextFile must survive rerank truncation before boosting'
    );
    assert.ok(
      fused.pool.some((p) => p.sliceKey === expSymKey),
      'explicitSymSliceKey must survive rerank truncation before boosting'
    );
    assert.ok(
      fused.pool.some((p) => p.sliceKey === ctxSymKey),
      'contextSymSliceKey must survive rerank truncation before boosting'
    );
  } finally {
    engine.close();
  }
});

test('AUD-629: scanShortcutDebt enforces workspace boundary against directory symlink/junction escape', () => {
  const baseDir = makeTempDir('amr-aud629-');
  const wsDir = path.join(baseDir, 'workspace');
  const outsideDir = path.join(baseDir, 'outside-secret');

  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'sub'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(
    path.join(wsDir, 'src', 'local.js'),
    '// shortcut: local array cap 100 items, when traffic > 1000\nexport const localVal = 1;\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'sub', 'escaped.js'),
    'export const placeholder = 0;\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(outsideDir, 'escaped.js'),
    '// shortcut: OUTSIDE_WORKSPACE_LEAK_TOKEN, when audited\nexport const leaked = 1;\n',
    'utf8'
  );

  // Track sub/escaped.js in git, then replace sub/ with a junction/symlink pointing outside workspace
  initTempGitRepo(wsDir);
  execFileSync('git', ['add', '-A'], { cwd: wsDir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, windowsHide: true, stdio: 'ignore' });

  const subDir = path.join(wsDir, 'sub');
  fs.rmSync(subDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, subDir, process.platform === 'win32' ? 'junction' : 'dir');

  const report = scanShortcutDebt(wsDir, { lang: 'en' });
  assert.equal(report.ok, true);
  assert.ok(Array.isArray(report.byFile['src/local.js']) && report.byFile['src/local.js'].length === 1);
  assert.equal(report.byFile['sub/escaped.js'], undefined, 'junction/symlink-escaped file must be rejected by workspace boundary');
  assert.equal(
    report.items.some((it) => it.file === 'sub/escaped.js' || it.rawBody.includes('OUTSIDE_WORKSPACE_LEAK_TOKEN')),
    false,
    'outside-workspace file contents must never leak into shortcut debt items'
  );
  assert.equal(
    report.formatted.includes('OUTSIDE_WORKSPACE_LEAK_TOKEN'),
    false,
    'outside-workspace file contents must never leak into formatted report'
  );
});
