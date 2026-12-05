import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir as _makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { executeRamBatchQuery } from '../core/ram/ram-batch-query.mjs';
import { executeMcpTool } from '../core/ram-memory-mcp.mjs';
import {
  buildGroundedChatPackImpl,
  getContextPackImpl,
  searchComposerContextFastImpl,
} from '../core/ram/ram-context-packs.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

function makeTempDir(prefix) {
  const dir = _makeTempDir(prefix);
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function createEngine(opts = {}) {
  const eng = new RamMemoryEngine({
    budgetMb: 32,
    startWatcher: false,
    sqliteKnowledgeEnabled: false,
    ...opts,
  });
  cleanupFns.push(() => {
    try { eng.close(); } catch {}
  });
  return eng;
}

test('AUD-807: ram_batch_query graph guard blocks basename, suffix, mixed-case, leading-#, and symbol-only bypasses even after symbolGraph init', () => {
  const wsDir = makeTempDir('amr-aud807-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'private'), { recursive: true });

  fs.writeFileSync(
    path.join(wsDir, 'private', 'secret.mjs'),
    [
      'export function hiddenSecretFn(x) {',
      '  return x + 1;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  // Allowed file calls the ignored-file symbol to verify callersOf is NEVER treated as a definition file
  fs.writeFileSync(
    path.join(wsDir, 'src', 'app.mjs'),
    [
      "import { hiddenSecretFn } from '../private/secret.mjs';",
      'export function handleRequest(x) {',
      '  return hiddenSecretFn(x);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'consumer.mjs'),
    [
      "import { hiddenSecretFn } from '../private/secret.mjs';",
      'export function consumeSecret() {',
      '  return hiddenSecretFn(2);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  const engine = createEngine();
  // Warm BEFORE adding .agentignore (post-warm ignore rule scenario)
  engine.warmWorkspace(wsDir, { startWatcher: false });
  fs.writeFileSync(path.join(wsDir, '.agentignore'), 'private/**\n', 'utf8');

  // Phase A: Before ws.symbolGraph is initialized
  const preGraphRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'graph', mode: 'explain', target: 'secret.mjs' },
      { op: 'graph', mode: 'explain', target: 'secret.mjs#hiddenSecretFn' },
      { op: 'graph', mode: 'explain', target: '#hiddenSecretFn' },
      { op: 'graph', mode: 'explain', target: 'hiddenSecretFn' },
      { op: 'graph', mode: 'affected', from: 'secret.mjs' },
      { op: 'graph', mode: 'explain', target: 'Private/secret.mjs' },
    ],
  });
  assert.equal(preGraphRes.ok, true);
  assert.equal(
    (preGraphRes.text.match(/blocked by security\/\.agentignore/g) || []).length,
    6,
    `Expected all 6 pre-symbolGraph bypasses blocked, got:\n${preGraphRes.text}`
  );
  assert.doesNotMatch(preGraphRes.text, /GraphExplain \| File/);
  assert.doesNotMatch(preGraphRes.text, /GraphExplain \| Symbol/);
  assert.doesNotMatch(preGraphRes.text, /Affected Blast Radius/);

  // Phase B: Initialize ws.symbolGraph so callersOf('hiddenSecretFn') contains allowed src/app.mjs
  const warmGraphRes = executeRamBatchQuery(engine, wsDir, {
    steps: [{ op: 'graph', mode: 'summary' }],
  });
  assert.equal(warmGraphRes.ok, true);
  const ws = engine.getOrCreateWorkspace(wsDir);
  assert.ok(ws.symbolGraph?.callersOf?.has('hiddenSecretFn'), 'Precondition: callersOf must contain hiddenSecretFn');

  const postGraphRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'graph', mode: 'explain', target: '#hiddenSecretFn' },
      { op: 'graph', mode: 'explain', target: 'hiddenSecretFn' },
      { op: 'graph', mode: 'affected', target: 'hiddenSecretFn' },
      { op: 'graph', mode: 'path', from: 'src/app.mjs', to: 'src/consumer.mjs' },
    ],
  });
  assert.equal(postGraphRes.ok, true);
  assert.equal(
    (postGraphRes.text.match(/blocked by security\/\.agentignore/g) || []).length,
    4,
    `Expected all 4 post-symbolGraph bypasses (incl. path through ignored file) blocked, got:\n${postGraphRes.text}`
  );
  assert.doesNotMatch(postGraphRes.text, /GraphExplain \| Symbol/);
  assert.doesNotMatch(postGraphRes.text, /Affected Blast Radius/);
  assert.doesNotMatch(postGraphRes.text, /GraphPath \d+-hop/);

  // Phase C: Positive controls — allowed file, basename, and allowed symbol continue to work
  const allowedRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'graph', mode: 'explain', target: 'src/app.mjs' },
      { op: 'graph', mode: 'explain', target: 'app.mjs' },
      { op: 'graph', mode: 'explain', target: '#handleRequest' },
    ],
  });
  assert.equal(allowedRes.ok, true);
  assert.doesNotMatch(allowedRes.text, /blocked by security\/\.agentignore/);
  assert.match(allowedRes.text, /GraphExplain \| File.*src\/app\.mjs/);
  assert.match(allowedRes.text, /GraphExplain \| Symbol.*handleRequest/);
});

test('AUD-808: op=slice with callGraph=true does not spawn leaked fs.watch handle when startWatcher=false', async () => {
  const wsDir = makeTempDir('amr-aud808-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'src', 'auth.mjs'),
    'export function verifySession(tok) { return Boolean(tok); }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'app.mjs'),
    "import { verifySession } from './auth.mjs';\nexport function handleRequest(tok) {\n  return verifySession(tok);\n}\n",
    'utf8'
  );

  // Engine defaults to startWatcher: true (production default)
  const engine = createEngine({ startWatcher: true });
  engine.warmWorkspace(wsDir, { startWatcher: false });
  const ws = engine.getOrCreateWorkspace(wsDir);
  assert.equal(ws.watcher, null, 'Precondition: workspace warmed with startWatcher:false has no watcher');

  const directRes = executeRamBatchQuery(
    engine,
    wsDir,
    {
      steps: [
        { op: 'slice', filePath: 'src/app.mjs', symbol: 'handleRequest', callGraph: true },
      ],
    },
    { startWatcher: false }
  );
  assert.equal(directRes.ok, true);
  assert.match(directRes.text, /handleRequest/);
  assert.equal(ws.watcher, null, 'executeRamBatchQuery(startWatcher:false) must not spawn fs.watch on callGraph slice');
  assert.equal(engine.defaultStartWatcher, true, 'engine.defaultStartWatcher must remain restored');

  const mcpRes = await executeMcpTool(
    'ram_batch_query',
    {
      workspaceRoot: wsDir,
      steps: [
        { op: 'slice', filePath: 'src/app.mjs', symbol: 'handleRequest', callGraph: true },
      ],
    },
    { engine }
  );
  assert.equal(mcpRes.isError, false);
  assert.equal(ws.watcher, null, 'MCP ram_batch_query must not leak fs.watch handle on callGraph slice');
});

test('AUD-809: chained op=graph with fromStep forwards step.from and step.to to queryKnowledgeGraph', () => {
  const wsDir = makeTempDir('amr-aud809-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'src', 'auth.mjs'),
    'export function verifySession(tok) { return Boolean(tok); }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'app.mjs'),
    "import { verifySession } from './auth.mjs';\nexport function handleRequest(tok) { return verifySession(tok); }\n",
    'utf8'
  );

  const engine = createEngine();
  engine.warmWorkspace(wsDir, { startWatcher: false });

  const res = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'search', query: 'verifySession', maxResults: 2 },
      { op: 'graph', fromStep: 0, topN: 1, mode: 'path', to: 'src/app.mjs' },
      { op: 'graph', fromStep: 0, topN: 1, mode: 'path', from: 'src/app.mjs' },
      { op: 'graph', fromStep: 0, topN: 1, mode: 'path', from: 'src/auth.mjs', to: 'src/app.mjs' },
    ],
  });
  assert.equal(res.ok, true);
  assert.doesNotMatch(res.text, /requires both "from" and "to"/);
  const pathHits = res.text.match(/GraphPath 1-hop/g) || [];
  assert.equal(pathHits.length, 3, `Expected all 3 chained path queries to succeed, got:\n${res.text}`);
  assert.match(res.text, /src\/auth\.mjs -\[IMPORTED_BY\]-> src\/app\.mjs/);
  assert.match(res.text, /src\/app\.mjs -\[IMPORT\]-> src\/auth\.mjs/);
});

test('AUD-813: getContextPackImpl keeps relevance order for downstream analyses while prefix-stabilizing rendered slices', () => {
  const wsDir = makeTempDir('amr-aud813-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(wsDir, 'package.json'),
    JSON.stringify({
      name: 'demo-payments',
      version: '1.0.0',
      description: 'paymentWorker service package',
      scripts: { worker: 'node src/paymentWorker.mjs' },
    }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'paymentWorker.mjs'),
    [
      'export function processPaymentCharge(orderId, amountCents) {',
      '  if (!orderId || amountCents <= 0) {',
      '    throw new Error("Invalid payment charge");',
      '  }',
      '  const chargeResult = { orderId, amountCents, settled: true };',
      '  return chargeResult;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'checkout.mjs'),
    [
      "import { processPaymentCharge } from './paymentWorker.mjs';",
      'export function submitCheckout(orderId, cents) {',
      '  return processPaymentCharge(orderId, cents);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'billing.mjs'),
    [
      "import { processPaymentCharge } from './paymentWorker.mjs';",
      'export function billInvoice(invId, cents) {',
      '  return processPaymentCharge(invId, cents);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  const engine = createEngine();
  engine.warmWorkspace(wsDir, { startWatcher: false });

  const pack = getContextPackImpl(
    engine,
    wsDir,
    'debug processPaymentCharge failure in paymentWorker',
    {
      phase: 'debug',
      maxChars: 8000,
      pinnedFiles: ['package.json'],
    }
  );
  assert.equal(pack.ok, true);
  assert.equal(pack.phase, 'debug');

  // Prefix-stable rendering still hoists package.json ahead of src/paymentWorker.mjs in the slices block
  const slicesStart = pack.formatted.indexOf('## ⚡ RAM Relevant Slices');
  assert.ok(slicesStart >= 0, 'Expected RAM Relevant Slices section');
  const pkgIdx = pack.formatted.indexOf('### `package.json`', slicesStart);
  const workerIdx = pack.formatted.indexOf('### `src/paymentWorker.mjs`', slicesStart);
  assert.ok(pkgIdx > slicesStart && workerIdx > pkgIdx, 'Expected prefix-stable slice order with package.json before paymentWorker.mjs');

  // Downstream analyses MUST target top relevance hit (src/paymentWorker.mjs), NOT hoisted package.json
  assert.match(
    pack.formatted,
    /## 🔬 Debug Data-Flow Slice \(src\/paymentWorker\.mjs#processPaymentCharge\)/,
    `Debug Data-Flow Slice must target src/paymentWorker.mjs, got:\n${pack.formatted}`
  );
  assert.match(
    pack.formatted,
    /src\/checkout\.mjs/,
    'Blast Radius / downstream diagnostics must reflect importers of src/paymentWorker.mjs'
  );

  // Also verify hybrid branch (warmSemanticHits) preserves relevance order for downstream analyses
  const hybridPack = getContextPackImpl(
    engine,
    wsDir,
    'debug processPaymentCharge failure in paymentWorker',
    {
      phase: 'debug',
      maxChars: 8000,
      pinnedFiles: ['package.json'],
      warmSemanticHits: [
        { file: 'src/paymentWorker.mjs', score: 0.96, startLine: 1, endLine: 7 },
        { file: 'package.json', score: 0.65, startLine: 1, endLine: 6 },
      ],
    }
  );
  assert.equal(hybridPack.ok, true);
  const hybridSlicesStart = hybridPack.formatted.indexOf('## 🎮 Hybrid GPU + RAM Relevant Slices');
  assert.ok(hybridSlicesStart >= 0, 'Expected Hybrid Relevant Slices section');
  const hybridPkgIdx = hybridPack.formatted.indexOf('// package.json', hybridSlicesStart);
  const hybridWorkerIdx = hybridPack.formatted.indexOf('// src/paymentWorker.mjs', hybridSlicesStart);
  assert.ok(hybridPkgIdx > hybridSlicesStart && hybridWorkerIdx > hybridPkgIdx, 'Expected prefix-stable hybrid slice order');
  assert.match(
    hybridPack.formatted,
    /## 🔬 Debug Data-Flow Slice \(src\/paymentWorker\.mjs#processPaymentCharge\)/,
    `Hybrid Debug Data-Flow Slice must target src/paymentWorker.mjs, got:\n${hybridPack.formatted}`
  );
});

test('AUD-816: searchComposerContextFastImpl preserves explicitly named file even when >=8 other files outrank it in rerankCandidates', () => {
  const wsDir = makeTempDir('amr-aud816-');
  fs.mkdirSync(path.join(wsDir, 'core'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

  // Explicitly named target file does NOT yet contain the new feature keywords
  fs.writeFileSync(
    path.join(wsDir, 'core', 'target.mjs'),
    'export function runBasicTask(item) {\n  return item;\n}\n',
    'utf8'
  );

  // 10 other files strongly match the query keywords
  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(
      path.join(wsDir, 'src', `pool${i}.mjs`),
      [
        `export function workerPoolQueueBackpressure${i}(queue) {`,
        '  // worker pool queue backpressure controller',
        '  const backpressureLimit = queue.length;',
        '  return backpressureLimit;',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  const engine = createEngine();
  engine.warmWorkspace(wsDir, { startWatcher: false });

  const res = searchComposerContextFastImpl(
    engine,
    wsDir,
    'refactor core/target.mjs to add worker pool queue backpressure',
    { maxFiles: 5, maxSymbols: 10 }
  );
  assert.equal(res.ok, true);
  assert.ok(
    res.matchedFiles.includes('core/target.mjs'),
    `Expected explicitly named core/target.mjs in matchedFiles, got: ${JSON.stringify(res.matchedFiles)}`
  );
  assert.equal(res.matchedFiles[0], 'core/target.mjs', 'Explicitly named file must be prioritized first');
});

test('AUD-815: buildGroundedChatPackImpl does not collapse distinct symbols within +/-35 lines onto nearbyEntryKey', () => {
  const wsDir = makeTempDir('amr-aud815-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

  // Scenario 1: parseHeader (L1-L10) and verifyToken (L20-L35)
  const authLines = [
    'export function parseHeader(rawHeader) {', // L1
    '  if (!rawHeader) return null;',          // L2
    '  const parts = rawHeader.split(" ");',   // L3
    '  const scheme = parts[0] || "";',        // L4
    '  const creds = parts[1] || "";',         // L5
    '  const normalized = scheme.trim();',     // L6
    '  const ok = normalized === "Bearer";',   // L7
    '  if (!ok) return null;',                 // L8
    '  return { scheme: normalized, creds };', // L9
    '}',                                       // L10
    '',                                        // L11
    '// separator comment line 12',            // L12
    '// separator comment line 13',            // L13
    '// separator comment line 14',            // L14
    '// separator comment line 15',            // L15
    '// separator comment line 16',            // L16
    '// separator comment line 17',            // L17
    '// separator comment line 18',            // L18
    '',                                        // L19
    'export function verifyToken(tokenValue) {', // L20
    '  if (typeof tokenValue !== "string") {',   // L21
    '    return { valid: false, reason: "type" };', // L22
    '  }',                                       // L23
    '  const trimmed = tokenValue.trim();',      // L24
    '  if (!trimmed.startsWith("tok_live_")) {', // L25
    '    return { valid: false, reason: "prefix" };', // L26
    '  }',                                       // L27
    '  const payload = trimmed.slice(9);',       // L28
    '  const hasEnoughEntropy = payload.length >= 16;', // L29
    '  if (!hasEnoughEntropy) {',                // L30
    '    return { valid: false, reason: "short" };', // L31
    '  }',                                       // L32
    '  return { valid: true, payload };',        // L33
    '}',                                         // L34
    '',                                          // L35
  ];
  fs.writeFileSync(path.join(wsDir, 'src', 'auth.mjs'), authLines.join('\n'), 'utf8');

  // Scenario 2: helperAlpha (L5-L12) and helperBeta (L20-L30) in the same file
  const helperLines = [
    '// header 1',                             // L1
    '// header 2',                             // L2
    '// header 3',                             // L3
    '',                                        // L4
    'export function helperAlpha(n) {',        // L5
    '  const doubled = n * 2;',                // L6
    '  const tag = "ALPHA_MARKER_UNIQUE";',    // L7
    '  if (doubled > 10) return `${tag}:hi`;', // L8
    '  const res = `${tag}:${doubled}`;',      // L9
    '  return res;',                           // L10
    '}',                                       // L11
    '',                                        // L12
    '// gap 13',                               // L13
    '// gap 14',                               // L14
    '// gap 15',                               // L15
    '// gap 16',                               // L16
    '// gap 17',                               // L17
    '// gap 18',                               // L18
    '',                                        // L19
    'export function helperBeta(n) {',         // L20
    '  const tripled = n * 3;',                // L21
    '  const tag = "BETA_MARKER_UNIQUE";',     // L22
    '  if (tripled > 15) return `${tag}:hi`;', // L23
    '  const step = tripled + 1;',             // L24
    '  const res = `${tag}:${step}`;',         // L25
    '  return res;',                           // L26
    '}',                                       // L27
    '',                                        // L28
  ];
  fs.writeFileSync(path.join(wsDir, 'src', 'helpers.mjs'), helperLines.join('\n'), 'utf8');

  const engine = createEngine();
  engine.warmWorkspace(wsDir, { startWatcher: false });

  // Scenario 1: warm hit on L1-L10 (parseHeader) must NOT absorb explicit symbol verifyToken (L20-L34)
  const pack1 = buildGroundedChatPackImpl(engine, wsDir, 'how does verifyToken work?', {
    messages: [],
    warmSemanticHits: [{ file: 'src/auth.mjs', score: 0.99, startLine: 1, endLine: 10 }],
    maxFiles: 3,
    maxChars: 5000,
  });
  assert.equal(pack1.ok, true);
  assert.match(
    pack1.formatted,
    /tok_live_/,
    `Expected verifyToken body (tok_live_) in grounded chat pack, got:\n${pack1.formatted}`
  );

  // Scenario 2: comparing two explicit symbols in the same file must include BOTH
  const pack2 = buildGroundedChatPackImpl(engine, wsDir, 'compare helperAlpha and helperBeta', {
    messages: [],
    maxFiles: 4,
    maxChars: 6000,
  });
  assert.equal(pack2.ok, true);
  assert.match(
    pack2.formatted,
    /ALPHA_MARKER_UNIQUE/,
    `Expected helperAlpha body in grounded chat pack, got:\n${pack2.formatted}`
  );
  assert.match(
    pack2.formatted,
    /BETA_MARKER_UNIQUE/,
    `Expected helperBeta body in grounded chat pack, got:\n${pack2.formatted}`
  );

  // Scenario 3: partial overlap (L18-L22) must retarget to cover verifyToken (L20-L34)
  const pack3 = buildGroundedChatPackImpl(engine, wsDir, 'how does verifyToken check entropy?', {
    messages: [],
    warmSemanticHits: [{ file: 'src/auth.mjs', score: 0.99, startLine: 18, endLine: 22 }],
    maxFiles: 3,
    maxChars: 5000,
  });
  assert.equal(pack3.ok, true);
  assert.match(
    pack3.formatted,
    /hasEnoughEntropy/,
    `Expected retargeted verifyToken body (hasEnoughEntropy) on partial overlap, got:\n${pack3.formatted}`
  );
});
