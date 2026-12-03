import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

registerSuiteLifecycle(test);

import {
  clearSessionFileStubs,
  evaluateStopCompletionGates,
  getSessionReuseSummary,
  getSessionStubSummary,
  getSessionVerificationFreshness,
  isVerificationTestCommand,
  parseTestPassFailCounts,
  recordSessionCodeEdit,
  recordSessionFileStubs,
  recordSessionReuseMetrics,
  recordSessionTestExecution,
} from '../core/completion-gates.mjs';
import {
  getCircuitState,
  recordCleanSuccess,
  recordEditStateHash,
  recordErrorFingerprint,
  resetCircuitBreaker,
} from '../core/circuit-breaker.mjs';

test('AUD-274: completion-gates isolates stubs, verification, reuse, and stopBlocks across workspaces sharing a conversationId', () => {
  const tmpDir = makeTempDir('amr-aud274-');
  const wsA = path.join(tmpDir, 'ws-alpha');
  const wsB = path.join(tmpDir, 'ws-beta');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const stateFile = path.join(tmpDir, 'completion-gates-state.json');
  const baseNow = Date.now();

  try {
    // 1. Default conversationId shared across wsA and wsB: stubs, code edits, tests, reuse, stopBlocks must not merge or overwrite
    recordSessionFileStubs({
      conversationId: 'default',
      workspaceRoot: wsA,
      filePath: path.join(wsA, 'src', 'alpha.mjs'),
      issues: [{ line: 4, kind: 'todo', excerpt: '// TODO: alpha' }],
      stateFile,
      nowMs: baseNow - 5000,
    });
    recordSessionFileStubs({
      conversationId: 'default',
      workspaceRoot: wsB,
      filePath: path.join(wsB, 'src', 'beta.mjs'),
      issues: [{ line: 8, kind: 'fixme', excerpt: '// FIXME: beta' }],
      stateFile,
      nowMs: baseNow - 4900,
    });

    const stubsA = getSessionStubSummary({ conversationId: 'default', workspaceRoot: wsA, stateFile, nowMs: baseNow - 4800 });
    const stubsB = getSessionStubSummary({ conversationId: 'default', workspaceRoot: wsB, stateFile, nowMs: baseNow - 4800 });
    assert.equal(stubsA.totalIssues, 1);
    assert.equal(stubsA.files.length, 1);
    assert.match(stubsA.files[0].filePath, /alpha\.mjs$/);
    assert.equal(stubsB.totalIssues, 1);
    assert.equal(stubsB.files.length, 1);
    assert.match(stubsB.files[0].filePath, /beta\.mjs$/);

    // Clearing stub in wsB must not affect wsA
    clearSessionFileStubs({
      conversationId: 'default',
      workspaceRoot: wsB,
      filePath: path.join(wsB, 'src', 'beta.mjs'),
      stateFile,
    });
    assert.equal(getSessionStubSummary({ conversationId: 'default', workspaceRoot: wsA, stateFile, nowMs: baseNow + 100 }).totalIssues, 1);
    assert.equal(getSessionStubSummary({ conversationId: 'default', workspaceRoot: wsB, stateFile, nowMs: baseNow + 100 }).totalIssues, 0);

    // 2. Named conversationId shared across wsA and wsB: verification freshness & reuse isolation
    const sharedCid = 'shared-convo-274';
    recordSessionTestExecution({
      conversationId: sharedCid,
      workspaceRoot: wsA,
      commandLine: 'npm test',
      output: 'ℹ pass 10\nℹ fail 0',
      exitCode: 0,
      stateFile,
      nowMs: baseNow + 200,
    });
    recordSessionCodeEdit({
      conversationId: sharedCid,
      workspaceRoot: wsA,
      filePath: 'src/a.mjs',
      stateFile,
      nowMs: baseNow + 300,
    });
    // wsA is now stale; recording a passing test in wsB must NOT clear wsA's stale state or inherit wsA's edit
    recordSessionTestExecution({
      conversationId: sharedCid,
      workspaceRoot: wsB,
      commandLine: 'npm test',
      output: 'ℹ pass 5\nℹ fail 0',
      exitCode: 0,
      stateFile,
      nowMs: baseNow + 400,
    });
    const freshA = getSessionVerificationFreshness({ conversationId: sharedCid, workspaceRoot: wsA, stateFile, nowMs: baseNow + 500 });
    const freshB = getSessionVerificationFreshness({ conversationId: sharedCid, workspaceRoot: wsB, stateFile, nowMs: baseNow + 500 });
    assert.equal(freshA.state, 'stale', 'wsA must remain stale after wsB runs tests');
    assert.equal(freshA.lastEditedFile, 'src/a.mjs');
    assert.equal(freshB.state, 'pass', 'wsB must be pass and not inherit wsA edit');
    assert.equal(freshB.lastEditedFile, '');

    // Reuse metrics isolation across wsA and wsB sharing sharedCid
    recordSessionReuseMetrics({
      conversationId: sharedCid,
      workspaceRoot: wsA,
      reusedSymbols: ['alphaHelper'],
      newSymbols: ['alphaNew'],
      stateFile,
      nowMs: baseNow + 600,
    });
    recordSessionReuseMetrics({
      conversationId: sharedCid,
      workspaceRoot: wsB,
      reusedSymbols: ['betaHelper', 'betaShared'],
      newSymbols: [],
      stateFile,
      nowMs: baseNow + 700,
    });
    const reuseA = getSessionReuseSummary({ conversationId: sharedCid, workspaceRoot: wsA, stateFile, nowMs: baseNow + 800 });
    const reuseB = getSessionReuseSummary({ conversationId: sharedCid, workspaceRoot: wsB, stateFile, nowMs: baseNow + 800 });
    assert.deepEqual(reuseA.reused, ['alphaHelper']);
    assert.deepEqual(reuseA.created, ['alphaNew']);
    assert.equal(reuseA.reusePct, 50);
    assert.deepEqual(reuseB.reused, ['betaHelper', 'betaShared']);
    assert.deepEqual(reuseB.created, []);
    assert.equal(reuseB.reusePct, 100);

    // 3. stopBlocks anti-loop isolation across wsA and wsB sharing conversationId
    fs.writeFileSync(path.join(wsA, 'GATES.md'), '- [ ] g1: Alpha gate\n', 'utf8');
    fs.writeFileSync(path.join(wsB, 'GATES.md'), '- [ ] g1: Beta gate\n', 'utf8');
    const aStop1 = evaluateStopCompletionGates({ workspaceRoot: wsA, conversationId: sharedCid, maxBlocks: 2, stateFile, nowMs: baseNow + 1000 });
    const aStop2 = evaluateStopCompletionGates({ workspaceRoot: wsA, conversationId: sharedCid, maxBlocks: 2, stateFile, nowMs: baseNow + 1100 });
    const aStop3 = evaluateStopCompletionGates({ workspaceRoot: wsA, conversationId: sharedCid, maxBlocks: 2, stateFile, nowMs: baseNow + 1200 });
    assert.equal(aStop1.shouldWarn, true);
    assert.equal(aStop2.shouldWarn, true);
    assert.equal(aStop3.shouldWarn, false, 'wsA exhausted maxBlocks=2');

    // wsB must start at block 1/2, NOT be suppressed by wsA's stopBlocks count
    const bStop1 = evaluateStopCompletionGates({ workspaceRoot: wsB, conversationId: sharedCid, maxBlocks: 2, stateFile, nowMs: baseNow + 1300 });
    assert.equal(bStop1.shouldWarn, true, 'wsB must get its own 1/2 stop gate warning');
    assert.match(bStop1.formattedSystemMessage, /1\/2/);

    // Clearing warnings in wsB must NOT clear wsA's stopBlocks counter
    fs.writeFileSync(path.join(wsB, 'GATES.md'), '- [x] g1: Beta gate done\n', 'utf8');
    const bStopClean = evaluateStopCompletionGates({ workspaceRoot: wsB, conversationId: sharedCid, maxBlocks: 2, stateFile, nowMs: baseNow + 1400 });
    assert.equal(bStopClean.ok, true);
    const aStop4 = evaluateStopCompletionGates({ workspaceRoot: wsA, conversationId: sharedCid, maxBlocks: 2, stateFile, nowMs: baseNow + 1500 });
    assert.equal(aStop4.shouldWarn, false, 'wsA must remain suppressed after wsB clears its own stopBlocks');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-272: isVerificationTestCommand anchors test runners to command positions and ignores non-test arguments/quotes', () => {
  // Non-test commands mentioning test runners in paths, args, or quotes MUST return false
  const nonTestCommands = [
    'cat jest.config.js',
    'rg vitest src/',
    'grep -rn "pytest" tests/',
    'git commit -m "fix pytest"',
    'git commit -m "fix jest && npm test"',
    'echo "npm test"',
    "echo 'a; vitest run'",
    'git log --grep="cargo test"',
    'ls tests/phpunit',
    'rm -f jest.config.mjs',
    'npx eslint src/vitest-helper.ts',
    'node -e "console.log(\'--test\')"',
    'node scripts/helper.mjs --test',
    'python3 -c "import pytest; print(\'-m pytest\')"',
    'npm run build -- --test',
  ];
  for (const cmd of nonTestCommands) {
    assert.equal(isVerificationTestCommand(cmd), false, `Expected non-test command to return false: ${cmd}`);
  }

  // Real test commands in command positions (including compound commands, env prefixes, wrappers, Windows paths) MUST return true
  const realTestCommands = [
    'npm test',
    'npm run test',
    'npm run test:unit',
    'pnpm run test',
    'yarn test',
    'bun test',
    'npx jest --runInBand',
    'npx --yes vitest run',
    'jest',
    'vitest run',
    'pytest -q',
    'python -m pytest tests/',
    'python3 -m pytest -k auth',
    'go test ./...',
    'cargo test --lib',
    'mvn test',
    'gradle test',
    './gradlew test',
    'rspec spec/',
    'phpunit',
    'dotnet test',
    'deno test',
    'make test',
    'node --test tests/foo.test.mjs',
    'node --experimental-vm-modules --test tests/foo.test.mjs',
    'node --test tests/sample.test.mjs | Select-Object -Last 8',
    'cd /repo && NODE_ENV=test npm test',
    'set -e; env CI=1 pytest -q',
    'cross-env NODE_ENV=test npx vitest run',
    'timeout 60 bundle exec rspec',
    'poetry run pytest',
    "$env:NODE_ENV='test'; cargo test",
    '& "C:\\Program Files\\nodejs\\node.exe" --test tests/a.test.mjs',
    './node_modules/.bin/vitest run',
    '(npm test)',
  ];
  for (const cmd of realTestCommands) {
    assert.equal(isVerificationTestCommand(cmd), true, `Expected real test command to return true: ${cmd}`);
  }
});

test('AUD-273: parseTestPassFailCounts ignores arbitrary log lines mentioning N failed on passing runs', () => {
  const tmpDir = makeTempDir('amr-aud273-');
  const stateFile = path.join(tmpDir, 'gates.json');
  try {
    // 1. Pytest passing run with diagnostic log mentioning "2 failed"
    const pytestGreen = [
      'WARNING retry_client: Recovered from 2 failed retries',
      'INFO worker: handled 1 failing upstream socket',
      '=== 5 passed in 0.12s ===',
    ].join('\n');
    const pyCounts = parseTestPassFailCounts(pytestGreen);
    assert.equal(pyCounts.passed, 5);
    assert.equal(pyCounts.failed, undefined);

    const pyRec = recordSessionTestExecution({
      conversationId: 'c-py',
      workspaceRoot: tmpDir,
      commandLine: 'pytest -q',
      output: pytestGreen,
      exitCode: 0,
      stateFile,
    });
    assert.equal(pyRec.lastTestExitOk, true);
    assert.equal(pyRec.failed, 0);
    assert.equal(getSessionVerificationFreshness({ conversationId: 'c-py', workspaceRoot: tmpDir, stateFile }).state, 'pass');

    // 2. Jest passing run with console.log mentioning "3 failed"
    const jestGreen = [
      'console.log',
      '  Recovered from 3 failed retries during backoff',
      'PASS src/retry.test.js',
      'Test Suites: 1 passed, 1 total',
      'Tests:       8 passed, 8 total',
    ].join('\n');
    const jestCounts = parseTestPassFailCounts(jestGreen);
    assert.equal(jestCounts.passed, 8);
    assert.equal(jestCounts.failed, undefined);

    // 3. Vitest passing run with stdout mentioning "2 failed"
    const vitestGreen = [
      'stdout | src/client.test.ts',
      'Recovered from 2 failed retries',
      ' Test Files  1 passed (1)',
      '      Tests  6 passed (6)',
    ].join('\n');
    const vitestCounts = parseTestPassFailCounts(vitestGreen);
    assert.equal(vitestCounts.passed, 6);
    assert.equal(vitestCounts.failed, undefined);

    // 4. Mocha passing run with log mentioning "2 failing"
    const mochaGreen = [
      '  RetryClient',
      '    ✓ recovers cleanly',
      'Recovered from 2 failing attempts',
      '  5 passing (18ms)',
    ].join('\n');
    const mochaCounts = parseTestPassFailCounts(mochaGreen);
    assert.equal(mochaCounts.passed, 5);
    assert.equal(mochaCounts.failed, undefined);

    // 5. Node --test / TAP pass line present without explicit fail line must not fall back to arbitrary logs
    const nodePartialTap = [
      'Recovered from 2 failed retries',
      'ℹ pass 4',
    ].join('\n');
    const tapCounts = parseTestPassFailCounts(nodePartialTap);
    assert.equal(tapCounts.passed, 4);
    assert.equal(tapCounts.failed, undefined);

    // 6. Real failing summaries across Jest, Vitest, Pytest, Cargo, Mocha MUST still report failed > 0
    assert.deepEqual(parseTestPassFailCounts('Tests: 1 failed, 4 passed, 5 total'), { passed: 4, failed: 1 });
    assert.deepEqual(parseTestPassFailCounts('      Tests  2 failed | 3 passed (5)'), { passed: 3, failed: 2 });
    assert.deepEqual(parseTestPassFailCounts('=== 2 failed, 3 passed in 0.45s ==='), { passed: 3, failed: 2 });
    assert.deepEqual(
      parseTestPassFailCounts('test result: FAILED. 4 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out'),
      { passed: 4, failed: 1 }
    );
    assert.deepEqual(parseTestPassFailCounts('  4 passing (12ms)\n  2 failing'), { passed: 4, failed: 2 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-300: circuit-breaker loadStore does not poison 250ms cache on transient statSync errors (EBUSY/EPERM)', async () => {
  const tmpDir = makeTempDir('amr-aud300-');
  const cacheDir = path.join(tmpDir, 'cache');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  const origStatSync = fs.statSync;

  try {
    resetCircuitBreaker();
    for (let i = 0; i < 3; i++) {
      recordErrorFingerprint({
        source: 'run_command',
        errorText: 'Fatal build error E-300',
        workspaceRoot: wsDir,
        conversationId: 'c-300',
      });
    }
    const cbFile = path.join(cacheDir, 'circuit-breaker.json');
    const normCbFile = process.platform === 'win32' ? cbFile.toLowerCase() : cbFile;

    // Case 1: Cold cache encounters transient EBUSY -> must NOT poison cache for 250ms
    let injectCode = 'EBUSY';
    fs.statSync = (p, ...rest) => {
      const pStr = String(p || '');
      const match = (process.platform === 'win32' ? pStr.toLowerCase() : pStr) === normCbFile;
      if (match && injectCode) {
        const err = new Error(`${injectCode}: resource busy or locked`);
        err.code = injectCode;
        throw err;
      }
      return origStatSync.call(fs, p, ...rest);
    };

    const duringColdEbusy = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-300' });
    assert.equal(duringColdEbusy.status, 'CLOSED');

    // Immediately clear EBUSY (<250ms): next call MUST retry statSync and observe TRIPPED
    injectCode = '';
    const afterColdEbusy = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-300' });
    assert.equal(afterColdEbusy.status, 'TRIPPED', 'Cold EBUSY must not cache empty CLOSED store for 250ms');

    // Case 2: Warm TRIPPED cache expires 250ms TTL, then hits transient EPERM -> must preserve TRIPPED
    await new Promise((r) => setTimeout(r, 270));
    injectCode = 'EPERM';
    const duringWarmEperm = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-300' });
    assert.equal(duringWarmEperm.status, 'TRIPPED', 'Warm TRIPPED cache must be preserved on transient EPERM');

    // Even immediately after clearing EPERM, TRIPPED remains intact
    injectCode = '';
    const afterWarmEperm = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-300' });
    assert.equal(afterWarmEperm.status, 'TRIPPED');
  } finally {
    fs.statSync = origStatSync;
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-298: recordEditStateHash preserves unrelated file/command WARNINGs and resets repeatCount=0 / targetFile=null on CLOSED', () => {
  const tmpDir = makeTempDir('amr-aud298-');
  const cacheDir = path.join(tmpDir, 'cache');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const fileA = path.join(wsDir, 'a.mjs');
    const fileB = path.join(wsDir, 'b.mjs');

    // Scenario 1: run_command WARNING (targetFile=null) must NOT be wiped by a single edit to fileA
    resetCircuitBreaker();
    recordErrorFingerprint({ source: 'run_command', errorText: 'Command failed E298', workspaceRoot: wsDir, conversationId: 'c-cmd' });
    const wCmd = recordErrorFingerprint({ source: 'run_command', errorText: 'Command failed E298', workspaceRoot: wsDir, conversationId: 'c-cmd' });
    assert.equal(wCmd.status, 'WARNING');

    recordEditStateHash({ filePath: fileA, content: 'export const x = 1;', workspaceRoot: wsDir, conversationId: 'c-cmd' });
    const afterCmdEdit = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-cmd' });
    assert.equal(afterCmdEdit.status, 'WARNING', 'Unrelated file edit must not wipe command WARNING');
    assert.equal(afterCmdEdit.targetFile, null);

    // Scenario 2: File A edit-loop WARNING must NOT be wiped by editing unrelated File B
    resetCircuitBreaker();
    recordEditStateHash({ filePath: fileA, content: 'export const a = 1;', workspaceRoot: wsDir, conversationId: 'c-files' });
    const wFileA = recordEditStateHash({ filePath: fileA, content: 'export const a = 1;', workspaceRoot: wsDir, conversationId: 'c-files' });
    assert.equal(wFileA.status, 'WARNING');

    recordEditStateHash({ filePath: fileB, content: 'export const b = 1;', workspaceRoot: wsDir, conversationId: 'c-files' });
    const afterFileB = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-files' });
    assert.equal(afterFileB.status, 'WARNING', 'Editing fileB must not clear fileA edit-loop WARNING');
    assert.equal(afterFileB.targetFile.toLowerCase(), fileA.toLowerCase());

    // Scenario 3: Fresh unique edit to File A itself clears its edit-loop WARNING with repeatCount=0 and targetFile=null
    const freshA = recordEditStateHash({ filePath: fileA, content: 'export const a = 2;', workspaceRoot: wsDir, conversationId: 'c-files' });
    assert.equal(freshA.status, 'CLOSED');
    const closedState = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-files' });
    assert.equal(closedState.status, 'CLOSED');
    assert.equal(closedState.repeatCount, 0, 'CLOSED bucket must reset repeatCount to 0');
    assert.equal(closedState.targetFile, null, 'CLOSED bucket must reset targetFile to null');

    // Scenario 4: File A error-fingerprint WARNING (syntax) must NOT be wiped by PreToolUse recordEditStateHash
    resetCircuitBreaker();
    recordErrorFingerprint({ source: 'syntax', errorText: 'SyntaxError: bad token', filePath: fileA, workspaceRoot: wsDir, conversationId: 'c-syn' });
    recordErrorFingerprint({ source: 'syntax', errorText: 'SyntaxError: bad token', filePath: fileA, workspaceRoot: wsDir, conversationId: 'c-syn' });
    assert.equal(getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-syn' }).status, 'WARNING');

    recordEditStateHash({ filePath: fileA, content: 'export const fixed = 1;', workspaceRoot: wsDir, conversationId: 'c-syn' });
    const afterSynEdit = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-syn' });
    assert.equal(afterSynEdit.status, 'WARNING', 'recordEditStateHash must not wipe active error-fingerprint WARNING');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-299: recordErrorFingerprint clears stale targetFile when command-level error warns or trips bucket', () => {
  const tmpDir = makeTempDir('amr-aud299-');
  const cacheDir = path.join(tmpDir, 'cache');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const fooFile = path.join(wsDir, 'src', 'foo.mjs');
    resetCircuitBreaker();

    // Seed a file-scoped WARNING on src/foo.mjs
    recordEditStateHash({ filePath: fooFile, content: 'export const v = 1;', workspaceRoot: wsDir, conversationId: 'c-299' });
    recordEditStateHash({ filePath: fooFile, content: 'export const v = 1;', workspaceRoot: wsDir, conversationId: 'c-299' });
    const warnBefore = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-299' });
    assert.equal(warnBefore.status, 'WARNING');
    assert.equal(warnBefore.targetFile.toLowerCase(), fooFile.toLowerCase());

    // Command-level error (no filePath) fails 2x -> WARNING must clear stale targetFile to null
    recordErrorFingerprint({ source: 'run_command', errorText: 'ECONNREFUSED port 9999', workspaceRoot: wsDir, conversationId: 'c-299' });
    recordErrorFingerprint({ source: 'run_command', errorText: 'ECONNREFUSED port 9999', workspaceRoot: wsDir, conversationId: 'c-299' });
    const cmdWarn = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-299' });
    assert.equal(cmdWarn.status, 'WARNING');
    assert.equal(cmdWarn.targetFile, null, 'Command-level WARNING must clear stale file targetFile');

    // Re-seed file-scoped TRIPPED on src/foo.mjs, then trip via command-level error 3x -> TRIPPED must clear stale targetFile to null
    recordEditStateHash({ filePath: fooFile, content: 'export const v = 1;', workspaceRoot: wsDir, conversationId: 'c-299' });
    assert.equal(getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-299' }).status, 'TRIPPED');
    assert.equal(getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-299' }).targetFile.toLowerCase(), fooFile.toLowerCase());

    for (let i = 0; i < 3; i++) {
      recordErrorFingerprint({ source: 'run_command', errorText: 'Build step crashed E299', workspaceRoot: wsDir, conversationId: 'c-299' });
    }
    const cmdTrip = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-299' });
    assert.equal(cmdTrip.status, 'TRIPPED');
    assert.equal(cmdTrip.targetFile, null, 'Command-level TRIPPED must clear stale file targetFile');
    assert.match(cmdTrip.reason, /run_command/);

    // Sanity check: file-scoped error still sets targetFile properly
    recordCleanSuccess({ workspaceRoot: wsDir, conversationId: 'c-299' });
    for (let i = 0; i < 3; i++) {
      recordErrorFingerprint({ source: 'syntax', errorText: 'Unexpected token }', filePath: fooFile, workspaceRoot: wsDir, conversationId: 'c-299' });
    }
    const fileTrip = getCircuitState({ workspaceRoot: wsDir, conversationId: 'c-299' });
    assert.equal(fileTrip.status, 'TRIPPED');
    assert.equal(fileTrip.targetFile.toLowerCase(), fooFile.toLowerCase());
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
