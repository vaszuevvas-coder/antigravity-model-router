import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

import {
  extractStackTraceFrames,
  sliceFailureFramesFromDiskFallback,
  formatFailureTriagePacket,
} from '../core/obs-masker.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { dispatchIpcRoute } from '../core/ram-memory-mcp.mjs';
import {
  buildLocalScoutDirective,
  handlePostToolUse,
  handlePreInvocation,
} from '../core/hook-runner.mjs';

test('1. Wave 1: buildLocalScoutDirective gates S/readOnly/disabled and tailors M/L/XL intents', () => {
  assert.equal(buildLocalScoutDirective({ grade: 'S', prompt: 'Fix typo in README' }), '');
  assert.equal(buildLocalScoutDirective({ grade: 'L', prompt: 'Refactor auth', isReadOnly: true }), '');
  assert.equal(buildLocalScoutDirective({ grade: 'L', prompt: 'Refactor auth', ramCacheEnabled: false }), '');

  const refactorDir = buildLocalScoutDirective({ grade: 'M', prompt: 'Переименуй функцию parseConfig и обнови контракты' });
  assert.match(refactorDir, /ram_batch_query/);
  assert.match(refactorDir, /lsp_references/);

  const debugDir = buildLocalScoutDirective({ grade: 'L', prompt: 'Debug regression: auth test fails with TypeError' });
  assert.match(debugDir, /ram_graph_query/);
  assert.match(debugDir, /git_bisect_auto/);

  const archDir = buildLocalScoutDirective({ grade: 'XL', prompt: 'Add multi-tenant billing pipeline across modules' });
  assert.match(archDir, /ram_batch_query/);
  assert.match(archDir, /ram_graph_query/);

  // Rules telegraphic budget guardrail
  const rulesText = fs.readFileSync(path.join(ROOT_DIR, 'rules', 'AGENTS.md'), 'utf8');
  const rulesLines = rulesText.trim().split(/\r?\n/);
  assert.ok(rulesLines.length <= 42, `rules/AGENTS.md must stay telegraphic (<=42L), got ${rulesLines.length}`);
  assert.match(rulesText, /ram_batch_query/);
  assert.match(rulesText, /lsp_references/);
  assert.match(rulesText, /mutation_guard_check/);
  assert.match(rulesText, /git_bisect_auto/);
});

test('2. Wave 2: extractStackTraceFrames parses Node ESM/Win32/Python/TS, filters noise & outside paths, deduplicates', () => {
  const ws = makeTempDir('amr-triage-frames-');
  const outsideDir = makeTempDir('amr-triage-outside-');
  const srcFile = path.join(ws, 'src', 'billing.mjs');
  const pyFile = path.join(ws, 'scripts', 'check.py');
  const tsFile = path.join(ws, 'web', 'view.ts');
  const outsideFile = path.join(outsideDir, 'leak.mjs');

  const rawTrace = [
    'TypeError: Cannot read properties of undefined (reading "total")',
    '    at Module._compile (node:internal/modules/cjs/loader:1356:14)',
    `    at calc (${path.join(ws, 'node_modules', 'pkg', 'index.js')}:12:5)`,
    `    at computeInvoice (${pathToFileURL(srcFile).href}:42:11)`,
    `    at computeInvoiceHelper (${srcFile}:45:3)`,
    `    at leaked (${outsideFile}:9:1)`,
    `  File "${pyFile}", line 18, in run_check`,
    `web/view.ts(77,4): error TS2322: Type 'string' is not assignable to type 'number'.`,
  ].join('\n');

  const frames = extractStackTraceFrames(rawTrace, { workspaceRoot: ws, maxFrames: 4 });
  assert.equal(frames.length, 3, `Expected 3 unique workspace frames, got ${JSON.stringify(frames)}`);
  assert.equal(frames[0].file, 'src/billing.mjs');
  assert.equal(frames[0].line, 42);
  assert.equal(frames[1].file, 'scripts/check.py');
  assert.equal(frames[1].line, 18);
  assert.equal(frames[2].file, 'web/view.ts');
  assert.equal(frames[2].line, 77);
});

test('3. Wave 2: /hook/failure-slices and disk fallback enforce .agentignore, workspace boundary & secret redaction', async () => {
  const ws = makeTempDir('amr-triage-ipc-');
  const outsideDir = makeTempDir('amr-triage-ipc-out-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });

  const codeLines = Array.from({ length: 30 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
  const fakeGhPat = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
  codeLines[14] = `const secretHeader = "${fakeGhPat}"; // failing line`;
  fs.writeFileSync(path.join(ws, 'src', 'engine.mjs'), codeLines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env'), 'API_KEY=super-secret-value\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.agentignore'), 'src/ignored.mjs\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'ignored.mjs'), 'export const hidden = true;\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'ext.mjs'), 'export const external = 1;\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 128, sqliteKnowledgeEnabled: false });
  cleanupFns.push(() => engine.close());
  engine.warmWorkspace(ws, { startWatcher: false });

  const reqFrames = [
    { file: 'src/engine.mjs', line: 15 },
    { file: '.env', line: 1 },
    { file: 'src/ignored.mjs', line: 1 },
    { file: path.join(outsideDir, 'ext.mjs'), line: 1 },
  ];

  const ipcRes = await dispatchIpcRoute(
    'POST',
    '/hook/failure-slices',
    { wsPath: ws, frames: reqFrames, radius: 3, maxTotalChars: 1400 },
    {
      engine,
      stateOverride: { enabled: true, ramCacheEnabled: true },
    }
  );
  assert.equal(ipcRes.status, 200);
  assert.equal(ipcRes.body.ok, true);
  assert.equal(ipcRes.body.warm, true);
  assert.equal(ipcRes.body.slices.length, 1);
  assert.equal(ipcRes.body.slices[0].file, 'src/engine.mjs');
  assert.match(ipcRes.body.slices[0].snippet, />L15:/);
  assert.doesNotMatch(ipcRes.body.slices[0].snippet, /ghp_1234567890abcdef/);

  const diskSlices = sliceFailureFramesFromDiskFallback(reqFrames, {
    workspaceRoot: ws,
    radius: 3,
    maxTotalChars: 1400,
  });
  assert.equal(diskSlices.length, 1);
  assert.equal(diskSlices[0].file, 'src/engine.mjs');
  assert.match(diskSlices[0].snippet, />L15:/);
  assert.doesNotMatch(diskSlices[0].snippet, /ghp_1234567890abcdef/);

  const packet = formatFailureTriagePacket({
    commandLine: 'node --test tests/engine.test.mjs',
    exitCode: 1,
    maskedFault: 'AssertionError: expected 15 to equal 16',
    ccrHash: 'deadbeef',
    slices: diskSlices,
    gpuSummary: 'Root cause: line 15 returns wrong token header.',
    maxTotalChars: 2600,
  });
  assert.match(packet, /🩺 \[Failure Triage Packet \| exit=1/);
  assert.match(packet, /🎮 GPU: Root cause/);
  assert.match(packet, /📍 src\/engine\.mjs:L15/);
  assert.match(packet, /CCR #deadbeef/);
});

test('4. Wave 2 E2E: PostToolUse(run_command fail) enqueues unified Failure Triage Packet even on short (<700 char) output and delivers on PreInvocation', async () => {
  const ws = makeTempDir('amr-triage-e2e-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  const targetFile = path.join(ws, 'src', 'math.mjs');
  fs.writeFileSync(
    targetFile,
    [
      'export function multiply(a, b) {',
      '  if (typeof a !== "number") throw new TypeError("bad a");',
      '  return a + b; // deliberate bug',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  const convoId = `conv-triage-${process.pid}-${Date.now()}`;
  const shortFailureOutput = [
    'Command exited with code 1',
    'AssertionError [ERR_ASSERTION]: Expected 6 but got 5',
    `    at multiply (${pathToFileURL(targetFile).href}:3:10)`,
  ].join('\n');
  assert.ok(shortFailureOutput.length < 700, 'Fixture must test short (<700 char) failure enrichment');

  await handlePostToolUse(
    {
      conversationId: convoId,
      workspacePaths: [ws],
      toolCall: { name: 'run_command', args: { CommandLine: 'node --test math.test.mjs' } },
      output: shortFailureOutput,
      exitCode: 1,
    },
    {
      ramCacheEnabled: false,
      gpuEnabled: false,
      obsMasking: true,
      sqliteKnowledgeEnabled: false,
      sessionHandoff: false,
      circuitBreaker: false,
      completionGates: false,
      runtimeWiretapEnabled: false,
    }
  );

  const preInv = await handlePreInvocation(
    {
      conversationId: convoId,
      workspacePaths: [ws],
      prompt: 'Fix the failing multiply test and check math.mjs',
    },
    {
      ramCacheEnabled: false,
      gpuEnabled: false,
      confirmBeforeRun: false,
      sessionHandoff: false,
      uiLanguage: 'ru',
    }
  );
  const extractInjected = (res) =>
    Array.isArray(res?.injectSteps)
      ? res.injectSteps
          .map((s) => (
            typeof s?.ephemeralMessage === 'string'
              ? s.ephemeralMessage
              : (typeof s?.systemMessage === 'string' ? s.systemMessage : (s?.systemMessage?.systemMessage || s?.content || ''))
          ))
          .join('\n')
      : String(res?.systemMessage || '');

  const injectedText = extractInjected(preInv);
  assert.match(injectedText, /🩺 \[Failure Triage Packet \| exit=1/);
  assert.match(injectedText, /📍 src\/math\.mjs:L3/);
  assert.match(injectedText, />L3:\s+return a \+ b; \/\/ deliberate bug/);

  // Also verify Wave 1 Local Scout directive is delivered in PreInvocation for M+ tasks when ramCacheEnabled !== false
  const preInvScout = await handlePreInvocation(
    {
      conversationId: `conv-scout-${process.pid}-${Date.now()}`,
      workspacePaths: [ws],
      prompt: 'Refactor multiply contract in src/math.mjs and update all callers across modules',
    },
    {
      ramCacheEnabled: true,
      gpuEnabled: false,
      confirmBeforeRun: false,
      sessionHandoff: false,
      uiLanguage: 'ru',
    }
  );
  const scoutInjected = extractInjected(preInvScout);
  assert.match(scoutInjected, /🧭 \[Local Scout\].*ram_batch_query.*lsp_references/);
});
