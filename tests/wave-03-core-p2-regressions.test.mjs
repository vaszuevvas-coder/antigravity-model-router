import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { resolveTunnelCacheDir } from '../core/cache-dir.mjs';
import { safeReadJsonSync, updateJsonAtomicSync } from '../core/safe-json.mjs';
import {
  extractFileSymbols,
  extractFileSymbolsWithRanges,
  getCachedRepoMap,
  invalidateRepoMapCache,
  rankRepoByPageRank,
  getCompactRankedRepoMap,
  diffRepoChronos,
  verifySemanticContracts,
} from '../core/repo-mapper.mjs';
import {
  readStdin,
  handlePreInvocation,
  handlePreToolUse,
  handlePostToolUse,
} from '../core/hook-runner.mjs';
import { getPinnedDecisions } from '../core/session-handoff.mjs';
import { resolveSwarmIsolationKey } from '../core/swarm-controller.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

function getTurnCacheFile() {
  return path.join(resolveTunnelCacheDir(PLUGIN_ROOT), 'pre-invocation-turn.json');
}

function cleanupTurnConvo(convoId) {
  try {
    const turnFile = getTurnCacheFile();
    if (!fs.existsSync(turnFile)) return;
    updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (cur) => {
      const turns = cur?.turns && typeof cur.turns === 'object' ? { ...cur.turns } : {};
      delete turns[convoId];
      return { turns };
    });
  } catch {}
}

test('AUD-056: Rust lifetimes in extractFileSymbolsWithRanges do not break computeBraceEndLine', () => {
  const rsCode = [
    "pub fn log<'a>(s: &'a str) {",
    '  let x = s.len();',
    '  println!("{}", x);',
    '}',
    '',
    "pub struct View<'a, 'b> {",
    "  head: &'a str,",
    "  tail: &'b str,",
    '}',
    '',
    "pub fn with_chars<'a>(s: &'a str) -> char {",
    "  let open = '{';",
    "  let quote = '\\'';",
    "  let uni = '\\u{7B}';",
    '  let raw = r#"{not a brace}"#;',
    '  let _ = (s, open, quote, uni, raw);',
    '  open',
    '}',
  ].join('\n');

  const syms = extractFileSymbolsWithRanges('.rs', rsCode);
  const logFn = syms.find((s) => s.name === 'log');
  const viewStruct = syms.find((s) => s.name === 'View');
  const charsFn = syms.find((s) => s.name === 'with_chars');

  assert.ok(logFn, 'Rust fn log with lifetimes must be extracted');
  assert.equal(logFn.startLine, 1);
  assert.equal(logFn.endLine, 4);

  assert.ok(viewStruct, 'Rust struct View with lifetimes must be extracted');
  assert.equal(viewStruct.startLine, 6);
  assert.equal(viewStruct.endLine, 9);

  assert.ok(charsFn, 'Rust fn with char/raw literals must be extracted');
  assert.equal(charsFn.startLine, 11);
  assert.equal(charsFn.endLine, 18);
});

test('AUD-055: Python def signatures with nested parens, strings, and comments preserve full params and endLine', () => {
  const pyCode = [
    'def calc(',
    '    a: tuple[int, int] = (1, 2),',
    '    b: int = 3, # comment with )',
    '    label: str = "x)y",',
    ') -> int:',
    '    return a[0] + b',
    '',
    'def pair(a=(1, (2, 3)), b="a)b"):',
    '    return a[0]',
  ].join('\n');

  const ranged = extractFileSymbolsWithRanges('.py', pyCode);
  const calc = ranged.find((s) => s.name === 'calc');
  const pair = ranged.find((s) => s.name === 'pair');

  assert.ok(calc, 'Python def calc must be extracted');
  assert.equal(calc.startLine, 1);
  assert.equal(calc.endLine, 6);
  assert.equal(calc.signature, 'def calc(a: tuple[int, int] = (1, 2), b: int = 3, label: str = "x)y",)');

  assert.ok(pair, 'Python def pair must be extracted');
  assert.equal(pair.startLine, 8);
  assert.equal(pair.endLine, 9);
  assert.equal(pair.signature, 'def pair(a=(1, (2, 3)), b="a)b")');

  const summary = extractFileSymbols('.py', pyCode);
  assert.ok(
    summary.symbols.includes('def calc(a: tuple[int, int] = (1, 2), b: int = 3, label: str = "x)y",)'),
    `extractFileSymbols must not truncate Python params, got: ${JSON.stringify(summary.symbols)}`
  );
  assert.ok(
    summary.symbols.includes('def pair(a=(1, (2, 3)), b="a)b")'),
    `extractFileSymbols must preserve nested parens in single-line def, got: ${JSON.stringify(summary.symbols)}`
  );
});

test('AUD-057: getCachedRepoMap rejects malformed cached.data shapes instead of returning null or crashing callers', () => {
  const wsDir = makeTempDir('amr-aud057-cache-');
  fs.writeFileSync(path.join(wsDir, 'app.mjs'), 'export function main() { return 1; }\n', 'utf8');

  const targetDir = path.resolve(wsDir);
  const normKey = process.platform === 'win32' ? targetDir.toLowerCase() : targetDir;
  const hash = crypto.createHash('sha1').update(normKey).digest('hex').slice(0, 10);
  const cacheDir = resolveTunnelCacheDir(PLUGIN_ROOT);
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, `repomap-${hash}.json`);
  cleanupFns.push(() => {
    invalidateRepoMapCache(wsDir);
    try { fs.rmSync(cacheFile, { force: true }); } catch {}
  });

  // Case 1: valid JSON envelope with fresh timestamp and matching schemaVersion, but data: null
  invalidateRepoMapCache(wsDir);
  fs.writeFileSync(
    cacheFile,
    JSON.stringify({ schemaVersion: 3, timestamp: Date.now(), data: null }),
    'utf8'
  );
  assert.equal(getCachedRepoMap(wsDir, { readOnlyIfWarm: true }), null, 'readOnlyIfWarm must reject null data');
  const recovered = getCachedRepoMap(wsDir);
  assert.ok(recovered && typeof recovered === 'object', 'getCachedRepoMap must regenerate on null cached.data');
  assert.ok(Array.isArray(recovered.filesIndex), 'regenerated repo map must have filesIndex array');
  assert.ok(recovered.filesIndex.some((f) => f.file === 'app.mjs'));

  // Case 2: data is an object but missing filesIndex array
  invalidateRepoMapCache(wsDir);
  fs.writeFileSync(
    cacheFile,
    JSON.stringify({ schemaVersion: 3, timestamp: Date.now(), data: { markdown: '# broken' } }),
    'utf8'
  );
  const ranked = rankRepoByPageRank(wsDir);
  assert.ok(ranked && Array.isArray(ranked.rankedFiles), 'rankRepoByPageRank must not throw TypeError');
  const compact = getCompactRankedRepoMap(wsDir, 4000);
  assert.ok(compact && typeof compact.markdown === 'string', 'getCompactRankedRepoMap must not throw TypeError');
});

test('AUD-058: diffRepoChronos disambiguates same-named methods across classes, Go receivers, and Rust impls', () => {
  const wsDir = makeTempDir('amr-aud058-chronos-');
  const modelsPath = path.join(wsDir, 'models.mjs');
  const netGoPath = path.join(wsDir, 'net.go');
  const libRsPath = path.join(wsDir, 'lib.rs');

  fs.writeFileSync(
    modelsPath,
    [
      'export class Alpha {',
      '  constructor(id) { this.id = id; }',
      '  run() { return 1; }',
      '}',
      'export class Beta {',
      '  constructor(x, y) { this.x = x; this.y = y; }',
      '  run(flag) { return flag; }',
      '}',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    netGoPath,
    [
      'package netx',
      'func (s *Server) Close() error {',
      '  return nil',
      '}',
      'func (c *Client) Close() error {',
      '  return nil',
      '}',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    libRsPath,
    [
      'pub struct One;',
      'impl One {',
      '  pub fn new(a: i32) -> Self { Self }',
      '}',
      'pub struct Two;',
      'impl Two {',
      '  pub fn new(x: i32, y: i32) -> Self { Self }',
      '}',
    ].join('\n'),
    'utf8'
  );

  const init = diffRepoChronos(wsDir, { resetBaseline: true });
  assert.equal(init.ok, true);

  // Modify the EARLIER shadowed symbols in all three files (previously overwritten in snapshot)
  fs.writeFileSync(
    modelsPath,
    [
      'export class Alpha {',
      '  constructor(id, role) { this.id = id; this.role = role; }',
      '  run() { return 1; }',
      '}',
      'export class Beta {',
      '  constructor(x, y) { this.x = x; this.y = y; }',
      '  run(flag) { return flag; }',
      '}',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    netGoPath,
    [
      'package netx',
      'func (s *Server) Close(force bool) error {',
      '  return nil',
      '}',
      'func (c *Client) Close() error {',
      '  return nil',
      '}',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    libRsPath,
    [
      'pub struct One;',
      'impl One {',
      '  pub fn new(a: i32, b: i32) -> Self { Self }',
      '}',
      'pub struct Two;',
      'impl Two {',
      '  pub fn new(x: i32, y: i32) -> Self { Self }',
      '}',
    ].join('\n'),
    'utf8'
  );

  const diff = diffRepoChronos(wsDir);
  assert.equal(diff.ok, true);
  assert.equal(diff.addedSymbols.length, 0, `unexpected addedSymbols: ${JSON.stringify(diff.addedSymbols)}`);
  assert.equal(diff.removedSymbols.length, 0, `unexpected removedSymbols: ${JSON.stringify(diff.removedSymbols)}`);

  const alphaMod = diff.modifiedSignatures.find((m) => m.file === 'models.mjs' && m.symbol === 'Alpha.constructor');
  assert.ok(alphaMod, `expected Alpha.constructor drift, got: ${JSON.stringify(diff.modifiedSignatures)}`);
  assert.match(alphaMod.newSignature, /id, role/);

  const goMod = diff.modifiedSignatures.find((m) => m.file === 'net.go' && m.symbol === '*Server.Close');
  assert.ok(goMod, `expected *Server.Close drift, got: ${JSON.stringify(diff.modifiedSignatures)}`);
  assert.match(goMod.newSignature, /force bool/);

  const rsMod = diff.modifiedSignatures.find((m) => m.file === 'lib.rs' && m.symbol === 'new');
  assert.ok(rsMod, `expected Rust fn new drift, got: ${JSON.stringify(diff.modifiedSignatures)}`);
  assert.match(rsMod.newSignature, /a: i32, b: i32/);
});

test('AUD-054: verifySemanticContracts CHECK (B) strips comments from destructured params and call-site objects', () => {
  const wsDir = makeTempDir('amr-aud054-sem-');
  const netPath = path.join(wsDir, 'net.mjs');
  const callerPath = path.join(wsDir, 'caller.mjs');

  fs.writeFileSync(
    netPath,
    [
      'export function connect({',
      '  // target host, primary',
      '  host,',
      '  /* default port, tcp */',
      '  port = 8080,',
      '} = {}) {',
      '  return `${host}:${port}`;',
      '}',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    callerPath,
    [
      "import { connect } from './net.mjs';",
      'connect({ host: "localhost", port: 8080 });',
      'connect({',
      '  // old option, deprecated',
      '  badKey: 1,',
      '});',
      'connect({',
      '  /* legacy, unused */',
      "  'badQuoted': 2,",
      '});',
    ].join('\n'),
    'utf8'
  );

  const res = verifySemanticContracts(wsDir, netPath);
  assert.equal(res.valid, false);
  const details = res.issues.map((i) => i.detail);

  assert.equal(
    res.issues.some((i) => i.detail.includes('"host"') || i.detail.includes('"port"')),
    false,
    `valid host/port keys must not be flagged as unknown: ${JSON.stringify(details)}`
  );
  assert.ok(
    res.issues.some((i) => i.type === 'param_key_mismatch' && i.detail.includes('"badKey"') && i.detail.includes('expected: host, port')),
    `commented call-site badKey must be caught with clean expected keys: ${JSON.stringify(details)}`
  );
  assert.ok(
    res.issues.some((i) => i.type === 'param_key_mismatch' && i.detail.includes('"badQuoted"')),
    `block-commented quoted badQuoted key must be caught: ${JSON.stringify(details)}`
  );
});

test('AUD-067: readStdin removes data, end, and error listeners on completion and error', async () => {
  const origIsTTYDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
  const baseData = process.stdin.listenerCount('data');
  const baseEnd = process.stdin.listenerCount('end');
  const baseError = process.stdin.listenerCount('error');

  try {
    for (let i = 0; i < 12; i++) {
      const p = readStdin();
      process.stdin.emit('data', JSON.stringify({ seq: i }));
      process.stdin.emit('end');
      const parsed = await p;
      assert.deepEqual(parsed, { seq: i });
      assert.equal(process.stdin.listenerCount('data'), baseData, `data listener leaked on iteration ${i}`);
      assert.equal(process.stdin.listenerCount('end'), baseEnd, `end listener leaked on iteration ${i}`);
      assert.equal(process.stdin.listenerCount('error'), baseError, `error listener leaked on iteration ${i}`);
    }

    const errPromise = readStdin();
    process.stdin.emit('error', new Error('simulated stdin failure'));
    const errParsed = await errPromise;
    assert.deepEqual(errParsed, {});
    assert.equal(process.stdin.listenerCount('data'), baseData);
    assert.equal(process.stdin.listenerCount('end'), baseEnd);
    assert.equal(process.stdin.listenerCount('error'), baseError);
  } finally {
    if (origIsTTYDesc) {
      Object.defineProperty(process.stdin, 'isTTY', origIsTTYDesc);
    } else {
      delete process.stdin.isTTY;
    }
  }
});

test('AUD-066: stale planHandedOff does not coerce a new standalone Neon/Carbon turn into Orchestrator mode', async () => {
  const wsDir = makeTempDir('amr-aud066-handoff-');
  const appPath = path.join(wsDir, 'app.mjs');
  fs.writeFileSync(appPath, 'export function run() { return 1; }\n', 'utf8');

  const convoId = `aud066-convo-${Date.now()}`;
  const turnKey = resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir });
  cleanupFns.push(() => {
    cleanupTurnConvo(convoId);
    cleanupTurnConvo(turnKey);
  });

  const state = {
    uiLanguage: 'ru',
    subscriptionTier: 'ultra',
    confirmBeforeRun: true,
    confirmThreshold: 'M',
    orchestratorSmartSynergy: true,
    ramCacheEnabled: false,
    gpuEnabled: false,
    quotaPacerEnabled: false,
  };

  // Seed fresh planHandedOff from a finished prior Orchestrator turn
  const turnFile = getTurnCacheFile();
  fs.mkdirSync(path.dirname(turnFile), { recursive: true });
  updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (cur) => {
    const turns = cur?.turns && typeof cur.turns === 'object' ? { ...cur.turns } : {};
    turns[turnKey] = {
      hash: 'prior-orch-hash',
      ts: Date.now(),
      grade: 'L',
      wasReadOnly: false,
      askQuestionCalled: true,
      planHandedOff: true,
      isPlanReview: false,
      preTaskGateRequired: false,
      modelSwitchPending: false,
    };
    return { turns };
  });

  // 1) New standalone Neon High turn in the same chat must NOT be coerced into Orchestrator
  const standaloneRes = await handlePreInvocation(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      lastUserInput: 'Отрефактори app.mjs и добавь обработку ошибок конфигурации',
      modelName: 'Gemini 4 Neon (High)',
    },
    state
  );
  const standaloneMsg = standaloneRes?.injectSteps?.[0]?.ephemeralMessage || '';
  assert.match(standaloneMsg, /Active Selector:\s*Neon/i, `standalone Neon turn should stay Neon, got: ${standaloneMsg}`);
  assert.doesNotMatch(
    standaloneMsg,
    /Active Selector:\s*Orchestrator/i,
    `standalone Neon turn must NOT be coerced to Orchestrator: ${standaloneMsg}`
  );
  const afterStandalone = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false })?.turns?.[turnKey];
  assert.equal(afterStandalone?.planHandedOff, false, 'new standalone turn must clear stale planHandedOff');
  assert.doesNotMatch(afterStandalone?.selectorCurrent || '', /Orchestrator/i);

  // 2) Short approval ('1') immediately after fresh planHandedOff SHOULD preserve planHandedOff & Orchestrator continuity
  updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (cur) => {
    const turns = cur?.turns && typeof cur.turns === 'object' ? { ...cur.turns } : {};
    turns[turnKey] = {
      hash: 'prior-orch-hash-2',
      ts: Date.now(),
      grade: 'L',
      wasReadOnly: false,
      askQuestionCalled: true,
      planHandedOff: true,
      isPlanReview: false,
      preTaskGateRequired: false,
      modelSwitchPending: false,
    };
    return { turns };
  });

  const approvalRes = await handlePreInvocation(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      lastUserInput: '1',
      modelName: 'Gemini 4 Neon (High)',
    },
    state
  );
  const approvalMsg = approvalRes?.injectSteps?.[0]?.ephemeralMessage || '';
  assert.match(
    approvalMsg,
    /Plan Approved Follow-Up/i,
    `short approval while planHandedOff is fresh must continue plan execution, got: ${approvalMsg}`
  );
  const afterApproval = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false })?.turns?.[turnKey];
  assert.equal(afterApproval?.planHandedOff, true, 'fresh short approval must preserve planHandedOff');

  // 3) Expired planHandedOff (> 2h old) must NOT coerce into Orchestrator or keep planHandedOff alive
  updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (cur) => {
    const turns = cur?.turns && typeof cur.turns === 'object' ? { ...cur.turns } : {};
    turns[turnKey] = {
      hash: 'expired-orch-hash',
      ts: Date.now() - (3 * 60 * 60 * 1000),
      grade: 'L',
      wasReadOnly: false,
      askQuestionCalled: true,
      planHandedOff: true,
      isPlanReview: false,
      preTaskGateRequired: false,
      modelSwitchPending: false,
    };
    return { turns };
  });

  const expiredRes = await handlePreInvocation(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      lastUserInput: 'Отрефактори app.mjs и проверь экспорты',
      modelName: 'Gemini 4 Neon (High)',
    },
    state
  );
  const expiredMsg = expiredRes?.injectSteps?.[0]?.ephemeralMessage || '';
  assert.doesNotMatch(
    expiredMsg,
    /Active Selector:\s*Orchestrator/i,
    `expired planHandedOff must NOT coerce into Orchestrator mode: ${expiredMsg}`
  );
  const afterExpired = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false })?.turns?.[turnKey];
  assert.equal(afterExpired?.planHandedOff, false, 'expired planHandedOff must be cleared');
});

test('AUD-064: handlePreToolUse read_file honors camelCase startLine/endLine/byteOffset in Read-Once dedup', async () => {
  const wsDir = makeTempDir('amr-aud064-read-');
  const bigPath = path.join(wsDir, 'big.mjs');
  const lines = Array.from({ length: 400 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
  fs.writeFileSync(bigPath, `${lines.join('\n')}\n`, 'utf8');

  const convoId = `aud064-convo-${Date.now()}`;
  const state = {
    uiLanguage: 'en',
    securityGuard: false,
    readDedup: true,
    ramCacheEnabled: false,
  };

  // 1) First camelCase ranged read: L1-L150
  const r1 = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      stepIdx: 1,
      toolCall: { name: 'read_file', args: { path: bigPath, startLine: 1, endLine: 150 } },
    },
    state
  );
  assert.equal(r1.decision, 'allow');
  assert.equal(r1.overwrite, undefined, 'explicit camelCase startLine/endLine must not trigger smart cap overwrite');

  // 2) Disjoint second camelCase ranged read: L151-L300 must be ALLOWED (not falsely blocked as duplicate of 1..999999)
  const r2 = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      stepIdx: 2,
      toolCall: { name: 'read_file', args: { path: bigPath, startLine: 151, endLine: 300 } },
    },
    state
  );
  assert.equal(r2.decision, 'allow', `disjoint camelCase read L151-L300 must be allowed, got: ${r2.reason}`);

  // 3) CamelCase byteOffset continuation read on same line range must be ALLOWED
  const r3 = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      stepIdx: 3,
      toolCall: { name: 'read_file', args: { path: bigPath, startLine: 1, endLine: 150, byteOffset: 46080 } },
    },
    state
  );
  assert.equal(r3.decision, 'allow', `camelCase byteOffset continuation must be allowed, got: ${r3.reason}`);

  // 4) True duplicate camelCase read L1-L150 (no byteOffset) must still be caught by Read-Once Guard
  const r4 = await handlePreToolUse(
    {
      conversationId: convoId,
      workspacePaths: [wsDir],
      stepIdx: 4,
      toolCall: { name: 'read_file', args: { path: bigPath, startLine: 1, endLine: 150 } },
    },
    state
  );
  assert.equal(r4.decision, 'deny', 'true duplicate camelCase read L1-L150 must still be denied by Read-Once Guard');
});

test('AUD-065: handlePostToolUse ask_question reads payload.toolResponse for Model-Switch Pause and Decision Pinning', async () => {
  const wsDir = makeTempDir('amr-aud065-ask-');
  const targetFile = path.join(wsDir, 'feature.mjs');
  fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf8');

  const convoPause = `aud065-pause-${Date.now()}`;
  const convoPin = `aud065-pin-${Date.now()}`;
  const pauseKey = resolveSwarmIsolationKey({ conversationId: convoPause, workspaceRoot: wsDir });
  const pinKey = resolveSwarmIsolationKey({ conversationId: convoPin, workspaceRoot: wsDir });
  cleanupFns.push(() => {
    cleanupTurnConvo(convoPause);
    cleanupTurnConvo(convoPin);
    cleanupTurnConvo(pauseKey);
    cleanupTurnConvo(pinKey);
  });

  const state = {
    uiLanguage: 'ru',
    confirmBeforeRun: true,
    confirmThreshold: 'M',
    securityGuard: false,
    transactionalPatch: false,
    ramCacheEnabled: false,
  };

  // Seed active turn for convoPause
  const turnFile = getTurnCacheFile();
  fs.mkdirSync(path.dirname(turnFile), { recursive: true });
  updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (cur) => {
    const turns = cur?.turns && typeof cur.turns === 'object' ? { ...cur.turns } : {};
    turns[pauseKey] = {
      hash: 'pause-hash',
      ts: Date.now(),
      grade: 'L',
      wasReadOnly: false,
      askQuestionCalled: true,
      preTaskGateRequired: true,
      modelSwitchPending: false,
      selectorRecommended: 'Neon · Высокий',
    };
    return { turns };
  });

  // Case A: string payload.toolResponse triggers Model-Switch Pause guard
  await handlePostToolUse(
    {
      conversationId: convoPause,
      workspacePaths: [wsDir],
      toolCall: {
        name: 'ask_question',
        args: { questions: [{ question: 'Запускаем план?' }] },
      },
      toolResponse: 'A1: ⏸ Завершить ход для смены модели',
    },
    state
  );

  const savedTurns = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false });
  assert.equal(savedTurns?.turns?.[pauseKey]?.modelSwitchPending, true, 'string toolResponse must set modelSwitchPending: true');
  assert.equal(savedTurns?.turns?.[pauseKey]?.askQuestionCalled, false);

  const editRes = await handlePreToolUse(
    {
      conversationId: convoPause,
      workspacePaths: [wsDir],
      toolCall: { name: 'edit_file', args: { Path: targetFile, Target: 'v = 1', Replacement: 'v = 2' } },
    },
    state
  );
  assert.equal(editRes.decision, 'deny', 'edit_file must be blocked while modelSwitchPending is true');
  assert.match(editRes.reason || '', /Model-Switch Gate Guard/i);

  // Case B: object payload.toolResponse { output: ... } triggers User Decision Pinning
  await handlePostToolUse(
    {
      conversationId: convoPin,
      workspacePaths: [wsDir],
      toolCall: {
        name: 'ask_question',
        args: {
          questions: [{ question: 'Какой стиль дизайна выбрать для панели?' }],
        },
      },
      toolResponse: { output: 'A1: Светлый редакционный минимализм' },
    },
    state
  );
  // Also test object toolResponse.result for Model-Switch Pause
  updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (cur) => {
    const turns = cur?.turns && typeof cur.turns === 'object' ? { ...cur.turns } : {};
    turns[pinKey] = {
      hash: 'pin-hash',
      ts: Date.now(),
      grade: 'M',
      wasReadOnly: false,
      askQuestionCalled: true,
      preTaskGateRequired: true,
      modelSwitchPending: false,
    };
    return { turns };
  });
  await handlePostToolUse(
    {
      conversationId: convoPin,
      workspacePaths: [wsDir],
      toolCall: {
        name: 'ask_question',
        args: { questions: [{ question: 'Proceed?' }] },
      },
      toolResponse: { result: 'A1: ⏸ End turn to switch model' },
    },
    state
  );
  const savedTurns2 = safeReadJsonSync(turnFile, () => ({ turns: {} }), { selfHeal: false });
  assert.equal(savedTurns2?.turns?.[pinKey]?.modelSwitchPending, true, 'object toolResponse.result must set modelSwitchPending: true');

  const pinned = getPinnedDecisions(wsDir);
  assert.ok(
    Array.isArray(pinned) && pinned.some((d) => String(d.answer || '').includes('Светлый редакционный минимализм')),
    `pinned decisions must include answer extracted from toolResponse.output, got: ${JSON.stringify(pinned)}`
  );
});
