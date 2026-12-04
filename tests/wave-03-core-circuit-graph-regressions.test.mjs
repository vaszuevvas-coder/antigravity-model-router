/**
 * @file wave-03-core-circuit-graph-regressions.test.mjs
 * @description Focused regression tests for wave-03-core findings:
 *   core/circuit-breaker.mjs (AUD-297, AUD-301, AUD-302, AUD-303, AUD-304)
 *   core/cpu-graph-contracts.mjs (AUD-309, AUD-310, AUD-311)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  buildCleanRestartOverlay,
  detectSemanticOscillation,
  getCircuitState,
  recordAndCheckStalledToolRound,
  recordCleanSuccess,
  recordEditStateHash,
  recordErrorFingerprint,
  resetCircuitBreaker,
  resetToolRoundHistory,
} from '../core/circuit-breaker.mjs';
import {
  computeBipartiteSymbolPPR,
  verifyExportArityAndKeyContracts,
} from '../core/cpu-graph-contracts.mjs';

registerSuiteLifecycle(test);

test('AUD-297: pre-read normalizeStore retains active CLOSED bucket ahead of 64 newer WARNING/TRIPPED buckets', () => {
  const tmpDir = makeTempDir('amr-aud297-');
  const cacheDir = path.join(tmpDir, 'cache');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    resetCircuitBreaker();
    const targetFile = path.join(wsDir, 'app.mjs');
    const cbFile = path.join(cacheDir, 'circuit-breaker.json');

    // 1. Edit history: record 1st CLOSED edit, then inject 64 NEWER TRIPPED buckets on disk
    const e1 = recordEditStateHash({ filePath: targetFile, content: 'export const x = 1;', workspaceRoot: wsDir, conversationId: 'active-edit' });
    assert.equal(e1.status, 'CLOSED');
    assert.equal(e1.repeatCount, 1);

    const doc1 = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    const activeEditKey = Object.keys(doc1.buckets)[0];
    const futureTs = new Date(Date.now() + 5000).toISOString();
    for (let i = 0; i < 64; i++) {
      doc1.buckets[`tripped-${i}`] = {
        status: 'TRIPPED',
        reason: `Tripped ${i}`,
        trippedAt: futureTs,
        targetFile: null,
        repeatCount: 3,
        updatedAt: futureTs,
        editHashes: [],
        errorFingerprints: [],
      };
    }
    fs.writeFileSync(cbFile, JSON.stringify(doc1), 'utf8');

    // 2nd identical edit must NOT suffer amnesia: must read prior hash and reach WARNING (count = 2)
    const e2 = recordEditStateHash({ filePath: targetFile, content: 'export const x = 1;', workspaceRoot: wsDir, conversationId: 'active-edit' });
    assert.equal(e2.status, 'WARNING');
    assert.equal(e2.repeatCount, 2);

    const docAfterEdit = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    assert.equal(Object.keys(docAfterEdit.buckets).length, 64);
    assert.equal(Object.hasOwn(docAfterEdit.buckets, activeEditKey), true);

    // 2. Error history: record 1st CLOSED error, then inject 64 NEWER WARNING/TRIPPED buckets on disk
    resetCircuitBreaker();
    const err1 = recordErrorFingerprint({ source: 'run_command', errorText: 'TypeError: boom 297', filePath: targetFile, workspaceRoot: wsDir, conversationId: 'active-err' });
    assert.equal(err1.status, 'CLOSED');

    const doc2 = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    const activeErrKey = Object.keys(doc2.buckets)[0];
    for (let i = 0; i < 64; i++) {
      doc2.buckets[`warn-${i}`] = {
        status: i % 2 === 0 ? 'WARNING' : 'TRIPPED',
        reason: `Pinned ${i}`,
        trippedAt: i % 2 === 0 ? null : futureTs,
        targetFile: null,
        repeatCount: 2,
        updatedAt: futureTs,
        editHashes: [],
        errorFingerprints: [],
      };
    }
    fs.writeFileSync(cbFile, JSON.stringify(doc2), 'utf8');

    // 2nd identical error must reach WARNING (repeatCount = 2), not reset to CLOSED
    const err2 = recordErrorFingerprint({ source: 'run_command', errorText: 'TypeError: boom 297', filePath: targetFile, workspaceRoot: wsDir, conversationId: 'active-err' });
    assert.equal(err2.status, 'WARNING');
    assert.equal(err2.repeatCount, 2);

    // 3. recordCleanSuccess must retain & clean an active CLOSED bucket even with 64 newer pinned buckets
    resetCircuitBreaker();
    recordErrorFingerprint({ source: 'syntax', errorText: 'SyntaxError: stray token', filePath: targetFile, workspaceRoot: wsDir, conversationId: 'active-clean' });
    const otherFile = path.join(wsDir, 'keep.mjs');
    recordErrorFingerprint({ source: 'syntax', errorText: 'SyntaxError: keep me', filePath: otherFile, workspaceRoot: wsDir, conversationId: 'active-clean' });

    const doc3 = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    const activeCleanKey = Object.keys(doc3.buckets)[0];
    for (let i = 0; i < 64; i++) {
      doc3.buckets[`busy-${i}`] = {
        status: 'TRIPPED',
        reason: `Busy ${i}`,
        trippedAt: futureTs,
        targetFile: null,
        repeatCount: 3,
        updatedAt: futureTs,
        editHashes: [],
        errorFingerprints: [],
      };
    }
    fs.writeFileSync(cbFile, JSON.stringify(doc3), 'utf8');

    const cleaned = recordCleanSuccess({ filePath: targetFile, workspaceRoot: wsDir, conversationId: 'active-clean' });
    assert.equal(cleaned.status, 'CLOSED');
    // Unrelated file error in the SAME bucket must be preserved (proving bucket wasn't wiped before clean!)
    assert.equal(cleaned.errorFingerprints.length, 1);
    assert.match(cleaned.errorFingerprints[0].preview, /keep me/);

    const docAfterClean = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    assert.equal(Object.hasOwn(docAfterClean.buckets, activeCleanKey), true);
    assert.equal(Object.keys(docAfterClean.buckets).length, 64);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-302: detectSemanticOscillation honors full 10-minute window without breaking 5-minute thrash cooldown', () => {
  const tmpDir = makeTempDir('amr-aud302-');
  const cacheDir = path.join(tmpDir, 'cache');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const now = Date.now();
    const minAgo = (m) => new Date(now - m * 60 * 1000).toISOString();
    const targetFile = path.join(wsDir, 'osc.mjs');

    // 1. Direct bucket with 3 edits + 2 errors spread across 6..9 minutes (inside 10m window, outside 5m cooldown)
    const directBucket = {
      status: 'CLOSED',
      targetFile,
      editHashes: [
        { hash: 'aaa11111', filePath: targetFile, ts: minAgo(9) },
        { hash: 'bbb22222', filePath: targetFile, ts: minAgo(7.5) },
        { hash: 'ccc33333', filePath: targetFile, ts: minAgo(6) },
      ],
      errorFingerprints: [
        { fingerprint: 'err-a', filePath: targetFile, preview: 'AssertionError: A', ts: minAgo(8.5) },
        { fingerprint: 'err-b', filePath: targetFile, preview: 'AssertionError: B', ts: minAgo(6.5) },
      ],
    };
    const oscDirect = detectSemanticOscillation(directBucket);
    assert.equal(oscDirect.oscillating, true);
    assert.equal(oscDirect.editAttempts, 3);
    assert.equal(oscDirect.errorCount, 2);
    assert.match(buildCleanRestartOverlay(directBucket), /Clean State Overlay/);

    // Entries older than 10 minutes (>10m) must still be excluded
    const expiredBucket = {
      status: 'CLOSED',
      targetFile,
      editHashes: [
        { hash: 'aaa11111', filePath: targetFile, ts: minAgo(12) },
        { hash: 'bbb22222', filePath: targetFile, ts: minAgo(11) },
        { hash: 'ccc33333', filePath: targetFile, ts: minAgo(2) },
      ],
      errorFingerprints: [
        { fingerprint: 'err-a', filePath: targetFile, preview: 'Old A', ts: minAgo(12) },
        { fingerprint: 'err-b', filePath: targetFile, preview: 'New B', ts: minAgo(1) },
      ],
    };
    assert.equal(detectSemanticOscillation(expiredBucket).oscillating, false);

    // 2. Disk-backed bucket: 2 older edits (8m, 6.5m) + 2 older errors (8m, 6.5m), then 3rd edit now
    resetCircuitBreaker();
    recordEditStateHash({ filePath: targetFile, content: 'v1', workspaceRoot: wsDir, conversationId: 'osc-disk' });
    recordEditStateHash({ filePath: targetFile, content: 'v2', workspaceRoot: wsDir, conversationId: 'osc-disk' });
    recordErrorFingerprint({ source: 'cmd', errorText: 'Err alpha', filePath: targetFile, workspaceRoot: wsDir, conversationId: 'osc-disk' });
    recordErrorFingerprint({ source: 'cmd', errorText: 'Err beta', filePath: targetFile, workspaceRoot: wsDir, conversationId: 'osc-disk' });

    const cbFile = path.join(cacheDir, 'circuit-breaker.json');
    const doc = JSON.parse(fs.readFileSync(cbFile, 'utf8'));
    const bKey = Object.keys(doc.buckets)[0];
    doc.buckets[bKey].editHashes[0].ts = minAgo(8.5);
    doc.buckets[bKey].editHashes[1].ts = minAgo(6.5);
    doc.buckets[bKey].errorFingerprints[0].ts = minAgo(8);
    doc.buckets[bKey].errorFingerprints[1].ts = minAgo(6.5);
    fs.writeFileSync(cbFile, JSON.stringify(doc), 'utf8');

    // Recording a 3rd edit now must NOT prune the 6.5m-8.5m history needed by 10m semantic oscillation,
    // AND repeating 'v1' after 8.5m (>5m COOLDOWN_MS) must count as repeatCount=1 (not WARNING)!
    const e3 = recordEditStateHash({ filePath: targetFile, content: 'v1', workspaceRoot: wsDir, conversationId: 'osc-disk' });
    assert.equal(e3.status, 'CLOSED', 'Edit older than 5m cooldown must not trigger repeat WARNING');
    assert.equal(e3.repeatCount, 1);

    const oscDisk = detectSemanticOscillation({ workspaceRoot: wsDir, conversationId: 'osc-disk', filePath: targetFile });
    assert.equal(oscDisk.oscillating, true);
    assert.equal(oscDisk.editAttempts, 3);
    assert.equal(oscDisk.errorCount, 2);

    // Repeating an error from >5m ago must also NOT trigger 5m thrash WARNING
    const errRepeatOld = recordErrorFingerprint({ source: 'cmd', errorText: 'Err alpha', filePath: targetFile, workspaceRoot: wsDir, conversationId: 'osc-disk' });
    assert.equal(errRepeatOld.status, 'CLOSED', 'Error older than 5m cooldown must not trigger repeat WARNING');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-304: UNSAFE_CONVO_KEYS sanitizes legacy prototype keys (__defineGetter__ etc.) so stalled-loop tracking cannot be bypassed', () => {
  const tmpDir = makeTempDir('amr-aud304-');
  try {
    const legacyKeys = ['__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'];
    for (const key of legacyKeys) {
      const subDir = path.join(tmpDir, `case-${key.replace(/[^a-z]/gi, '')}`);
      fs.mkdirSync(subDir, { recursive: true });
      const r1 = recordAndCheckStalledToolRound({
        conversationId: key,
        toolName: 'read_file',
        args: { Path: '/tmp/a.mjs', StartLine: 1 },
        resultText: 'same content',
        isError: false,
        cacheDir: subDir,
      });
      assert.equal(r1.stalled, false);

      const r2 = recordAndCheckStalledToolRound({
        conversationId: key,
        toolName: 'read_file',
        args: { Path: '/tmp/a.mjs', StartLine: 1 },
        resultText: 'same content',
        isError: false,
        cacheDir: subDir,
      });
      assert.equal(r2.stalled, true, `Expected stalled loop detection for conversationId="${key}"`);
      assert.equal(r2.reason, 'identical_tool_evidence_consecutive_rounds');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-303: resetToolRoundHistory returns { ok: false, error } when persistence fails instead of swallowing errors', () => {
  const tmpDir = makeTempDir('amr-aud303-');
  try {
    // Point cacheDir at a regular file so mkdir/lock/atomic write deterministically fails cross-platform
    const fileAsDir = path.join(tmpDir, 'not-a-directory');
    fs.writeFileSync(fileAsDir, 'blocker', 'utf8');

    const failRes = resetToolRoundHistory({ conversationId: 'conv-fail', cacheDir: fileAsDir });
    assert.equal(failRes.ok, false);
    assert.equal(typeof failRes.error, 'string');
    assert.ok(failRes.error.length > 0);

    // Valid directory still returns { ok: true }
    const okDir = path.join(tmpDir, 'valid-cache');
    fs.mkdirSync(okDir, { recursive: true });
    const okRes = resetToolRoundHistory({ conversationId: 'conv-ok', cacheDir: okDir });
    assert.equal(okRes.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-301: recordAndCheckStalledToolRound classifies identical consecutive errors as consecutive_identical_tool_failures and never conflates success with error', () => {
  const tmpDir = makeTempDir('amr-aud301-');
  try {
    // 1. Two identical failing calls with identical stderr -> must report consecutive_identical_tool_failures
    const err1 = recordAndCheckStalledToolRound({
      conversationId: 'fail-same',
      toolName: 'run_command',
      args: { CommandLine: 'npm test' },
      resultText: 'Error: ECONNREFUSED 127.0.0.1:5432',
      isError: true,
      lang: 'en',
      cacheDir: tmpDir,
    });
    assert.equal(err1.stalled, false);

    const err2 = recordAndCheckStalledToolRound({
      conversationId: 'fail-same',
      toolName: 'run_command',
      args: { CommandLine: 'npm test' },
      resultText: 'Error: ECONNREFUSED 127.0.0.1:5432',
      isError: true,
      lang: 'en',
      cacheDir: tmpDir,
    });
    assert.equal(err2.stalled, true);
    assert.equal(err2.reason, 'consecutive_identical_tool_failures');
    assert.match(err2.formattedAlert, /failed 2 times in a row/);

    // 2. Success with empty stdout followed by failure with empty stderr -> must NOT flag stalled loop
    const mix1 = recordAndCheckStalledToolRound({
      conversationId: 'success-then-error',
      toolName: 'run_command',
      args: { CommandLine: 'node script.mjs' },
      resultText: '',
      isError: false,
      cacheDir: tmpDir,
    });
    assert.equal(mix1.stalled, false);

    const mix2 = recordAndCheckStalledToolRound({
      conversationId: 'success-then-error',
      toolName: 'run_command',
      args: { CommandLine: 'node script.mjs' },
      resultText: '',
      isError: true,
      cacheDir: tmpDir,
    });
    assert.equal(mix2.stalled, false, 'Success->error transition with empty output must not trigger stalled loop');
    assert.equal(mix2.reason, '');

    // 3. Error followed by success with same empty output -> also must NOT flag stalled loop
    const mix3 = recordAndCheckStalledToolRound({
      conversationId: 'success-then-error',
      toolName: 'run_command',
      args: { CommandLine: 'node script.mjs' },
      resultText: '',
      isError: false,
      cacheDir: tmpDir,
    });
    assert.equal(mix3.stalled, false, 'Error->success transition with empty output must not trigger stalled loop');
    assert.equal(mix3.reason, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-311: computeBipartiteSymbolPPR uses disambiguated calleesOf so homonymous symbols in unrelated modules do not leak into bridgeNodes', () => {
  const filesMap = new Map([
    ['src/entry.mjs', [
      "import { init } from './auth.mjs';",
      'export function bootApp(cfg) {',
      '  return init(cfg);',
      '}',
    ].join('\n')],
    ['src/auth.mjs', [
      'export function verifyToken(tok) {',
      '  return Boolean(tok);',
      '}',
      'export function init(cfg) {',
      '  return verifyToken(cfg.token);',
      '}',
    ].join('\n')],
    ['src/billing.mjs', [
      'export function chargeInvoice(inv) {',
      '  return inv.total;',
      '}',
      'export function init(inv) {',
      '  return chargeInvoice(inv);',
      '}',
    ].join('\n')],
  ]);

  const ppr = computeBipartiteSymbolPPR(filesMap, null, {
    query: 'bootApp',
    topK: 8,
  });

  assert.equal(ppr.ok, true);
  assert.ok(
    ppr.bridgeNodes.some((n) => n.file === 'src/auth.mjs' && (n.name === 'init' || n.name === 'verifyToken')),
    `Expected auth.mjs symbols in bridgeNodes, got ${JSON.stringify(ppr.bridgeNodes)}`
  );
  assert.equal(
    ppr.bridgeNodes.some((n) => n.file === 'src/billing.mjs'),
    false,
    `Unrelated billing.mjs symbols leaked into bridgeNodes: ${JSON.stringify(ppr.bridgeNodes)}`
  );

  // Fallback compatibility: custom symbolGraph omitting calleesOf still works via callersOf
  const customGraph = {
    definedSymbols: new Map([
      ['startFlow', [{ name: 'startFlow', file: 'a.mjs', kind: 'function', startLine: 1, endLine: 3 }]],
      ['stepTwo', [{ name: 'stepTwo', file: 'b.mjs', kind: 'function', startLine: 1, endLine: 3 }]],
    ]),
    callersOf: new Map([
      ['stepTwo', new Map([['a.mjs#startFlow@1', { name: 'startFlow', file: 'a.mjs', line: 2 }]])],
    ]),
  };
  const fallbackPpr = computeBipartiteSymbolPPR(null, customGraph, { query: 'startFlow', topK: 4 });
  assert.equal(fallbackPpr.ok, true);
  assert.ok(fallbackPpr.bridgeNodes.some((n) => n.name === 'stepTwo' && n.file === 'b.mjs'));
});

test('AUD-309: verifyExportArityAndKeyContracts rejects bare package/builtin imports and mismatched root-anchored paths, and matches Windows paths case-insensitively', () => {
  const pathLib = 'export function join(a, b, c) { return [a, b, c].join("/"); }\n';

  // 1. Bare builtin ('path') and scoped npm ('@org/path') must NOT match root-level path.mjs
  const bareImportCheck = verifyExportArityAndKeyContracts('path.mjs', pathLib, [
    {
      file: 'src/consumer.mjs',
      text: "import { join } from 'path';\nconst out = join('a', 'b');\n",
    },
    {
      file: 'src/scoped.mjs',
      text: "import { join } from '@org/path';\nconst out = join('a', 'b');\n",
    },
  ]);
  assert.equal(bareImportCheck.valid, true, `Unexpected bare-package match: ${JSON.stringify(bareImportCheck.issues)}`);

  // 2. Root-anchored import from a DIFFERENT directory ('/other/api.mjs') must NOT match 'core/api.mjs'
  const apiLib = 'export function run(a, b, c) { return a + b + c; }\n';
  const rootMismatchCheck = verifyExportArityAndKeyContracts('core/api.mjs', apiLib, [
    {
      file: 'routes/index.mjs',
      text: "import { run } from '/other/api.mjs';\nrun(1);\n",
    },
  ]);
  assert.equal(rootMismatchCheck.valid, true, `Unexpected mismatched root-anchored match: ${JSON.stringify(rootMismatchCheck.issues)}`);

  // 3. Matching root-anchored import ('/core/api.mjs' and '/core/api') MUST still validate arity
  const rootMatchCheck = verifyExportArityAndKeyContracts('core/api.mjs', apiLib, [
    {
      file: 'routes/index.mjs',
      text: "import { run } from '/core/api.mjs';\nrun(1);\n",
    },
    {
      file: 'routes/noext.mjs',
      text: "import { run } from '/core/api';\nrun(1, 2);\n",
    },
  ]);
  assert.equal(rootMatchCheck.valid, false);
  assert.equal(rootMatchCheck.issues.length, 2, JSON.stringify(rootMatchCheck.issues));

  // 4. Relative import with different casing on Windows must still match
  if (process.platform === 'win32') {
    const winCaseCheck = verifyExportArityAndKeyContracts('core/Api.mjs', apiLib, [
      {
        file: 'core/caller.mjs',
        text: "import { run } from './api.mjs';\nrun(1);\n",
      },
    ]);
    assert.equal(winCaseCheck.valid, false, 'Expected case-insensitive relative import match on Windows');
    assert.equal(winCaseCheck.issues.length, 1);
  }
});

test('AUD-310: verifyExportArityAndKeyContracts skips TS abstract, interface, and overload method declarations ending in ; without hiding ternary calls', () => {
  const closeLib = 'export function close(code: number, reason: string): void { console.log(code, reason); }\n';

  const tsValidDeclarations = [
    "import { close } from './socket.ts';",
    'export abstract class Base {',
    '  abstract close(): void;',
    '  public abstract close(code: number): Promise<void>;',
    '}',
    'export abstract class OneLineAbstract { abstract close(): void; }',
    'export interface Closable {',
    '  close(): void;',
    '  close(code: number): { ok: boolean; err?: string };',
    '}',
    'export interface OneLineClosable { close(): void; }',
    'export class Overloaded {',
    '  close(): void;',
    '  close(code: number): void;',
    '  close(code?: number): void {',
    "    close(code ?? 0, 'done');",
    '  }',
    '}',
  ].join('\n');

  const okRes = verifyExportArityAndKeyContracts('socket.ts', closeLib, [
    { file: 'consumer.ts', text: tsValidDeclarations },
  ]);
  assert.equal(okRes.valid, true, `TS declarations misparsed as calls: ${JSON.stringify(okRes.issues)}`);

  // Real call sites in single-line and multi-line ternary expressions MUST still be validated!
  const badTernaryCaller = [
    "import { close } from './socket.ts';",
    'export function finish(cond: boolean, other: () => void) {',
    '  const a = cond ? close() : other();',
    '  const b = cond ?',
    '    close() : other();',
    '  return [a, b];',
    '}',
  ].join('\n');

  const badRes = verifyExportArityAndKeyContracts('socket.ts', closeLib, [
    { file: 'ternary.ts', text: badTernaryCaller },
  ]);
  assert.equal(badRes.valid, false, 'Ternary call sites with wrong arity must be flagged');
  assert.equal(badRes.issues.length, 2, JSON.stringify(badRes.issues));
  assert.ok(badRes.issues.every((i) => i.type === 'arity_mismatch' && i.symbol === 'close'));
});
