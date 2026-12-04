import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { closeServerSafely, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { skimCodeBlocksByQueryImpl, sliceFile } from '../core/ram/ram-slicer.mjs';
import {
  SEMANTIC_TRIAGE_PROTOTYPES,
  classifyGreyZoneWithLocalLlm,
  getSemanticTriageStorePath,
  loadSemanticTriageStore,
  resetSemanticTriageCache,
  warmSemanticTriagePrototypes,
} from '../core/semantic-triage.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// AUD-732: skimCodeBlocksByQueryImpl fallback skimmed flag & savedChars
// =============================================================================

test('AUD-732: skimCodeBlocksByQueryImpl fallback returns skimmed:false when nothing folded and always includes savedChars', () => {
  const tmpDir = makeTempDir('amr-w10-aud732-');
  const statePath = path.join(tmpDir, 'router-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ cpuSotaEngines: false }), 'utf8');

  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';

  try {
    // 1) 50-line sequential assignments without blank lines or control-flow break keywords
    const seqLines = [
      'export function buildConfig(input) {',
      '  const cfg = {};',
      ...Array.from({ length: 46 }, (_, i) => `  cfg.prop_${i} = input.val_${i} ?? ${i};`),
      '  const out = Object.freeze(cfg);',
      '  return out;',
      '}',
    ];
    const seqCode = seqLines.join('\n');
    const noFoldRes = skimCodeBlocksByQueryImpl(null, seqCode, 'prop_10', { maxLines: 20 });
    assert.equal(noFoldRes.ok, true);
    assert.equal(noFoldRes.skimmed, false, 'Fallback must report skimmed:false when zero lines were folded');
    assert.equal(noFoldRes.originalLines, seqLines.length);
    assert.equal(noFoldRes.keptLines, seqLines.length);
    assert.equal(noFoldRes.savedChars, 0);
    assert.equal(noFoldRes.formatted, seqCode);

    // 2) Short code within budget also includes savedChars: 0
    const shortCode = 'export function tiny(a) {\n  return a + 1;\n}';
    const shortRes = skimCodeBlocksByQueryImpl(null, shortCode, 'tiny', { maxLines: 20 });
    assert.equal(shortRes.ok, true);
    assert.equal(shortRes.skimmed, false);
    assert.equal(shortRes.savedChars, 0);
    assert.equal(shortRes.formatted, shortCode);

    // 3) Multi-block code with foldable blocks reports skimmed:true and accurate savedChars
    const multiBlockLines = [
      'export function processOrders(orders, targetId) {',
      '  let result = null;',
      '  const started = Date.now();',
      '',
      ...Array.from({ length: 12 }, (_, i) => `  const unrelatedA_${i} = orders.length + ${i};`),
      '',
      '  if (targetId) {',
      '    result = orders.find((o) => o.id === targetId);',
      '    const matchedTarget = result?.id || null;',
      '    if (matchedTarget) result = { ...result, matchedTarget };',
      '  }',
      '',
      ...Array.from({ length: 14 }, (_, i) => `  const unrelatedB_${i} = started + ${i};`),
      '',
      '  const elapsed = Date.now() - started;',
      '  return { result, elapsed };',
      '}',
    ];
    const multiBlockCode = multiBlockLines.join('\n');
    const foldedRes = skimCodeBlocksByQueryImpl(null, multiBlockCode, 'matchedTarget targetId', { maxLines: 20 });
    assert.equal(foldedRes.ok, true);
    assert.equal(foldedRes.skimmed, true);
    assert.ok(foldedRes.keptLines < foldedRes.originalLines);
    assert.equal(foldedRes.savedChars, Math.max(0, multiBlockCode.length - foldedRes.formatted.length));
    assert.ok(foldedRes.savedChars > 0);
  } finally {
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }
});

// =============================================================================
// AUD-733: sliceFile callGraph resolves Class.method and guards trailing dots
// =============================================================================

test('AUD-733: sliceFile callGraph resolves qualified Class.method and never passes empty symbol for trailing dot', () => {
  const ws = makeTempDir('amr-w10-aud733-');
  const servicesCode = [
    'export class Alpha {',
    '  render() {',
    "    const alphaTag = 'ALPHA_RENDER_BODY';",
    '    return alphaTag;',
    '  }',
    '}',
    '',
    'export class Beta {',
    '  render() {',
    "    const betaTag = 'BETA_RENDER_BODY';",
    '    return betaTag;',
    '  }',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ws, 'services.mjs'), servicesCode, 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => engine.close());
  try {
    engine.warmWorkspace(ws, { startWatcher: false });

    // 1) Beta.render must resolve Beta's method, not Alpha's earlier render()
    const betaRes = sliceFile(engine, ws, 'services.mjs', { symbol: 'Beta.render', callGraph: true });
    assert.equal(betaRes.ok, true);
    assert.ok(betaRes.formatted.includes('BETA_RENDER_BODY'), `Expected Beta.render body, got:\n${betaRes.formatted}`);
    assert.ok(!betaRes.formatted.includes('ALPHA_RENDER_BODY'), 'Must not return Alpha.render for Beta.render');

    // 2) Alpha.render still resolves Alpha's method
    const alphaRes = sliceFile(engine, ws, 'services.mjs', { symbol: 'Alpha.render', callGraph: true });
    assert.equal(alphaRes.ok, true);
    assert.ok(alphaRes.formatted.includes('ALPHA_RENDER_BODY'));
    assert.ok(!alphaRes.formatted.includes('BETA_RENDER_BODY'));

    // 3) Trailing dot symbol ('render.') must NOT pass empty string to getSymbolEgoGraph
    const egoTargets = [];
    const origGetEgo = engine.getSymbolEgoGraph.bind(engine);
    engine.getSymbolEgoGraph = (rootDir, symName, opts) => {
      egoTargets.push(symName);
      return origGetEgo(rootDir, symName, opts);
    };
    const trailingRes = sliceFile(engine, ws, 'services.mjs', { symbol: 'render.', callGraph: true });
    assert.equal(trailingRes.ok, true);
    assert.equal(egoTargets.length, 1);
    assert.equal(egoTargets[0], 'render.', 'Trailing-dot symbol must not degenerate into empty ego graph target');
  } finally {
    engine.close();
  }
});

// =============================================================================
// AUD-731: foldBoilerplateHead preserves dynamic import(), doc comments, closing-line code, and mid-import cap
// =============================================================================

test('AUD-731: foldBoilerplateHead preserves dynamic import()/require() calls, doc comments, closing */ code, and avoids mid-import split at line 60', () => {
  const ws = makeTempDir('amr-w10-aud731-');

  // 1) 6-line header + dynamic import() + executable require() call
  const dynCode = [
    '/*',
    ' * Header line 2',
    ' * Header line 3',
    ' * Header line 4',
    ' * Header line 5',
    ' */',
    "import('./boot.mjs').then(({ init }) => {",
    '  init();',
    '});',
    "const app = require('express')({",
    '  port: 3000,',
    '});',
    ...Array.from({ length: 20 }, (_, i) => `export const dynVal_${i} = ${i};`),
  ].join('\n');
  fs.writeFileSync(path.join(ws, 'dyn-import.mjs'), dynCode, 'utf8');

  // 2) 6-line header + trailing // IMPORTANT doc comments before first export
  const docCode = [
    '/*',
    ' * License line 2',
    ' * License line 3',
    ' * License line 4',
    ' * License line 5',
    ' */',
    '',
    '// IMPORTANT: initialize auth before registering routes',
    '// Keep this invariant intact',
    ...Array.from({ length: 22 }, (_, i) => `export const docVal_${i} = ${i};`),
  ].join('\n');
  fs.writeFileSync(path.join(ws, 'doc-comment.mjs'), docCode, 'utf8');

  // 3) 6-line block comment with executable code following */ on the closing line
  const closingCode = [
    '/*',
    ' * Banner line 2',
    ' * Banner line 3',
    ' * Banner line 4',
    ' * Banner line 5',
    ' */ export const BOOT_MARKER = startNow();',
    ...Array.from({ length: 24 }, (_, i) => `export const closeVal_${i} = ${i};`),
  ].join('\n');
  fs.writeFileSync(path.join(ws, 'closing-code.mjs'), closingCode, 'utf8');

  // 4) >12 static imports followed by a multi-line import { ... } spanning line 60
  const preImports = Array.from({ length: 56 }, (_, i) => `import mod_${i} from './m${i}.mjs';`);
  const spanningImport = [
    'import {', // line 57
    '  spanSymA,', // line 58
    '  spanSymB,', // line 59
    '  spanSymC,', // line 60
    '  spanSymD,', // line 61
    "} from './spanning-mod.mjs';", // line 62
    ...Array.from({ length: 12 }, (_, i) => `export const bodyVal_${i} = ${i};`),
  ];
  fs.writeFileSync(path.join(ws, 'split-import60.mjs'), [...preImports, ...spanningImport].join('\n'), 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => engine.close());
  try {
    engine.warmWorkspace(ws, { startWatcher: false });

    // Case 1: dynamic import() and executable require()({...}) must NOT be folded
    const dynRes = sliceFile(engine, ws, 'dyn-import.mjs', { startLine: 1, endLine: 40, foldBoilerplateHead: true });
    assert.equal(dynRes.ok, true);
    assert.match(dynRes.formatted, /\[Head folded: lines 1-6\]/);
    assert.ok(dynRes.formatted.includes("import('./boot.mjs')"), 'Dynamic import() must remain visible');
    assert.ok(dynRes.formatted.includes('init();'), 'Dynamic import() callback must remain visible');
    assert.ok(dynRes.formatted.includes("const app = require('express')({"), 'Executable require() call must remain visible');

    // Case 2: trailing // IMPORTANT comments must NOT be folded when importCount === 0
    const docRes = sliceFile(engine, ws, 'doc-comment.mjs', { startLine: 1, endLine: 40, foldBoilerplateHead: true });
    assert.equal(docRes.ok, true);
    assert.match(docRes.formatted, /\[Head folded: lines 1-6\]/);
    assert.ok(
      docRes.formatted.includes('// IMPORTANT: initialize auth before registering routes'),
      'Trailing // doc comments must not be folded under block header'
    );

    // Case 3: closing */ with trailing code must NOT fold that line or break comment syntax
    const closeRes = sliceFile(engine, ws, 'closing-code.mjs', { startLine: 1, endLine: 40, foldBoilerplateHead: true });
    assert.equal(closeRes.ok, true);
    assert.ok(!closeRes.formatted.includes('[Head folded:'), 'Comment with trailing code on closing */ must not be folded');
    assert.ok(closeRes.formatted.includes('export const BOOT_MARKER = startNow();'));

    // Case 4: multi-line import spanning line 60 must roll back to line 56 instead of splitting at line 61
    const splitRes = sliceFile(engine, ws, 'split-import60.mjs', { startLine: 1, endLine: 80, foldBoilerplateHead: true });
    assert.equal(splitRes.ok, true);
    assert.match(splitRes.formatted, /\[Head folded: lines 1-56/);
    assert.ok(splitRes.formatted.includes('L57: import {'), `Expected slice to start cleanly at L57 import {, got:\n${splitRes.formatted}`);
    assert.ok(splitRes.formatted.includes("} from './spanning-mod.mjs';"));
  } finally {
    engine.close();
  }
});

// =============================================================================
// AUD-719: warmSemanticTriagePrototypes rejects incomplete/zero/mismatched vectors
// =============================================================================

test('AUD-719: warmSemanticTriagePrototypes refuses to persist partial, zero-norm, or mismatched-dimension stores', async () => {
  resetSemanticTriageCache();
  const cacheDir = makeTempDir('amr-w10-aud719-');
  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: 'nomic-embed-text',
    gpuEmbedDim: 4,
  };
  const storePath = getSemanticTriageStorePath(cfgOverride.gpuEmbedModel, cacheDir);

  try {
    // 1) Partial embeddings (only 2 valid entries, rest null -> missing classes)
    const partialRes = await warmSemanticTriagePrototypes({
      cfgOverride,
      cacheDir,
      httpFn: async () => ({
        ok: true,
        data: {
          embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((_, idx) => (idx < 2 ? [1, 0, 0, 0] : null)),
        },
      }),
    });
    assert.equal(partialRes.ok, false);
    assert.match(String(partialRes.error || ''), /Incomplete prototype embeddings/i);
    assert.equal(fs.existsSync(storePath), false, 'Partial store must never be persisted to disk');
    assert.equal(loadSemanticTriageStore(cfgOverride.gpuEmbedModel, { cacheDir }), null);

    // 2) Zero-norm vector in one prototype entry
    const zeroNormRes = await warmSemanticTriagePrototypes({
      cfgOverride,
      cacheDir,
      httpFn: async () => ({
        ok: true,
        data: {
          embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((_, idx) => (idx === 5 ? [0, 0, 0, 0] : [1, 0.2, 0.1, 0])),
        },
      }),
    });
    assert.equal(zeroNormRes.ok, false);
    assert.equal(fs.existsSync(storePath), false, 'Zero-norm prototype must prevent cache persistence');

    // 3) Dimension mismatch in one prototype entry
    const dimMismatchRes = await warmSemanticTriagePrototypes({
      cfgOverride,
      cacheDir,
      httpFn: async () => ({
        ok: true,
        data: {
          embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((_, idx) =>
            idx === 3 ? [1, 0, 0, 0, 0, 0, 0, 0] : [1, 0.2, 0.1, 0]
          ),
        },
      }),
    });
    assert.equal(dimMismatchRes.ok, false);
    assert.equal(fs.existsSync(storePath), false, 'Mismatched vector dimensions must prevent cache persistence');

    // 4) Complete valid uniform embeddings persist cleanly
    const validRes = await warmSemanticTriagePrototypes({
      cfgOverride,
      cacheDir,
      httpFn: async () => ({
        ok: true,
        data: {
          embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((_, idx) => [1, (idx % 5) * 0.1 + 0.1, 0.2, 0.3]),
        },
      }),
    });
    assert.equal(validRes.ok, true);
    assert.equal(validRes.count, SEMANTIC_TRIAGE_PROTOTYPES.length);
    assert.equal(fs.existsSync(storePath), true);
  } finally {
    resetSemanticTriageCache();
  }
});

// =============================================================================
// AUD-718: classifyGreyZoneWithLocalLlm skips /api/ps when budget < 120ms & caps psTimeoutMs
// =============================================================================

test('AUD-718: classifyGreyZoneWithLocalLlm short-circuits before /api/ps when timeoutMs < 120 and caps psTimeoutMs', async () => {
  const prompt = 'У нас при наплыве пользователей в пятницу вечером сервис начинает тупить и терять заказы';
  const greyKnn = { ok: true, predictedClass: 'routine_m', margin: 0.01, isGreyZone: true };
  const cfgOverride = { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' };

  // 1) timeoutMs < 120 (e.g. 119, 80, NaN) -> zero HTTP requests (no /api/ps probe!)
  for (const badBudget of [119, 80, 0, Number.NaN]) {
    let httpCalls = 0;
    const res = await classifyGreyZoneWithLocalLlm(prompt, greyKnn, {
      cfgOverride,
      timeoutMs: badBudget,
      requireWarm: true,
      httpFn: async () => {
        httpCalls += 1;
        return { ok: true, data: { models: [{ name: 'qwen3.5:9b' }] } };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, 'timeout_budget_exhausted');
    assert.equal(httpCalls, 0, `Must not call /api/ps when timeoutMs=${badBudget}`);
  }

  // 2) timeoutMs = 150 with default psTimeoutMs = 80 -> /api/ps timeout must be capped to 30ms (150 - 120)
  let observedPsTimeout = null;
  const res150 = await classifyGreyZoneWithLocalLlm(prompt, greyKnn, {
    cfgOverride,
    timeoutMs: 150,
    psTimeoutMs: 80,
    requireWarm: true,
    httpFn: async (_method, reqPath, _body, reqTimeoutMs) => {
      if (reqPath === '/api/ps') {
        observedPsTimeout = reqTimeoutMs;
        return { ok: true, data: { models: [{ name: 'qwen3.5:9b' }] } };
      }
      if (reqPath === '/api/chat') {
        return {
          ok: true,
          data: { message: { content: '{"intent":"edit","depth":"deep","scope":"narrow","risk":"high"}' } },
        };
      }
      return { ok: false };
    },
  });
  assert.equal(observedPsTimeout, 30, 'psTimeoutMs must be capped to Math.min(80, Math.max(20, 150 - 120))');
  assert.equal(res150.ok, true);
  assert.equal(res150.predictedClass, 'narrow_deep');
});

// =============================================================================
// AUD-717: Windows case-insensitive isMainEntry & --warm CLI non-zero exit on { ok: false }
// =============================================================================

function runNodeAsync(args, env, timeoutMs = 10000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      rejectRun(new Error(`Subprocess timed out after ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

test('AUD-717: semantic-triage --warm matches case-insensitive Windows entry path and exits 1 on { ok: false }', async () => {
  const scriptPath = path.resolve(fileURLToPath(new URL('../core/semantic-triage.mjs', import.meta.url)));
  const invokedScript =
    process.platform === 'win32'
      ? scriptPath.replace(/^([A-Z]):/, (_, d) => `${d.toLowerCase()}:`)
      : scriptPath;

  // 1) Failure path ({ ok: false } because GPU disabled) must enter --warm even with lowercase drive letter, release lock, and exit 1
  const failDir = makeTempDir('amr-w10-aud717-fail-');
  const failStatePath = path.join(failDir, 'router-state.json');
  const failLockPath = path.join(failDir, 'semantic-triage-warm.lock');
  fs.writeFileSync(failStatePath, JSON.stringify({ gpuEnabled: false, gpuSemanticSearch: false }), 'utf8');
  fs.writeFileSync(failLockPath, 'test-lock', 'utf8');

  const failProc = await runNodeAsync([invokedScript, '--warm', '--cache-dir', failDir], {
    ...process.env,
    TUNNEL_TEST_STATE_PATH: failStatePath,
    TUNNEL_TEST_ISOLATE_INSTALLED: '1',
    TUNNEL_CACHE_DIR: failDir,
  });
  assert.equal(failProc.status, 1, `Expected exit code 1 when warmup resolves { ok: false }, got ${failProc.status}`);
  assert.equal(fs.existsSync(failLockPath), false, 'CLI --warm must execute and release lock even on lowercase Windows drive path');

  // 2) Success path against local mock Ollama server must persist prototypes and exit 0
  const okDir = makeTempDir('amr-w10-aud717-ok-');
  const okLockPath = path.join(okDir, 'semantic-triage-warm.lock');
  fs.writeFileSync(okLockPath, 'test-lock', 'utf8');

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/embed') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const embeddings = SEMANTIC_TRIAGE_PROTOTYPES.map((_, idx) => [1, (idx % 4) * 0.1 + 0.1, 0.2, 0.3]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ embeddings }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  cleanupFns.push(() => closeServerSafely(server));
  const addr = server.address();
  const okStatePath = path.join(okDir, 'router-state.json');
  fs.writeFileSync(
    okStatePath,
    JSON.stringify({
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuEndpoint: `http://127.0.0.1:${addr.port}`,
      gpuEmbedModel: 'nomic-embed-text',
      gpuEmbedDim: 4,
    }),
    'utf8'
  );

  try {
    const okProc = await runNodeAsync([invokedScript, '--warm', '--cache-dir', okDir], {
      ...process.env,
      TUNNEL_TEST_STATE_PATH: okStatePath,
      TUNNEL_TEST_ISOLATE_INSTALLED: '1',
      TUNNEL_CACHE_DIR: okDir,
    });
    assert.equal(okProc.status, 0, `Expected exit code 0 on successful warmup, got ${okProc.status}; stderr=${okProc.stderr}`);
    assert.equal(fs.existsSync(okLockPath), false, 'CLI --warm must release lock on success');
    assert.equal(
      fs.existsSync(getSemanticTriageStorePath('nomic-embed-text', okDir)),
      true,
      'CLI --warm must persist semantic triage store'
    );
  } finally {
    await closeServerSafely(server);
  }
});
