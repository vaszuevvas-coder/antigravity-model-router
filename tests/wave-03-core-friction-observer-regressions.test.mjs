import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeTempDir as _makeTempDir,
  registerSuiteLifecycle,
} from './helpers/router-test-env.mjs';
import { detectCliFailRecoveryFriction } from '../core/friction-observer.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

function makeTempDir(prefix) {
  const dir = _makeTempDir(prefix);
  cleanupFns.push(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  });
  return dir;
}

test('AUD-622: Node ENOENT file-not-found classifies as wrong_path while spawn ENOENT remains command_not_found', () => {
  const dir = makeTempDir('amr-w03-aud622-');
  const stateFile = path.join(dir, 'friction.json');

  // 1) Node/libuv missing file error with ENOENT must classify as wrong_path
  const failFile = detectCliFailRecoveryFriction({
    conversationId: 'c-enoent-file',
    commandLine: 'node scripts/read.mjs ./missing.json',
    exitCode: 1,
    errorOutput: "Error: ENOENT: no such file or directory, open './missing.json'",
    stateFile,
    nowMs: 10_000,
  });
  assert.equal(failFile.detected, false);

  const okFile = detectCliFailRecoveryFriction({
    conversationId: 'c-enoent-file',
    commandLine: 'node scripts/read.mjs ./present.json',
    exitCode: 0,
    stateFile,
    nowMs: 12_000,
  });
  assert.equal(okFile.detected, true);
  assert.equal(okFile.errorType, 'wrong_path');

  // 2) Actual spawn ENOENT must still classify as command_not_found
  const failSpawn = detectCliFailRecoveryFriction({
    conversationId: 'c-enoent-spawn',
    commandLine: 'npx missing-bin --run',
    exitCode: 1,
    errorOutput: 'Error: spawn missing-bin ENOENT',
    stateFile,
    nowMs: 20_000,
  });
  assert.equal(failSpawn.detected, false);

  const okSpawn = detectCliFailRecoveryFriction({
    conversationId: 'c-enoent-spawn',
    commandLine: 'npx missing-bin --help',
    exitCode: 0,
    stateFile,
    nowMs: 22_000,
  });
  assert.equal(okSpawn.detected, true);
  assert.equal(okSpawn.errorType, 'command_not_found');
});

test('AUD-621: PowerShell env prefix with semicolon and no trailing space preserves executable name', () => {
  const dir = makeTempDir('amr-w03-aud621-');
  const stateFile = path.join(dir, 'friction.json');

  // 1) $env:NODE_ENV=test;node app.mjs --bad -> recovers with node app.mjs --good
  detectCliFailRecoveryFriction({
    conversationId: 'c-ps-semi-1',
    commandLine: '$env:NODE_ENV=test;node app.mjs --bad',
    exitCode: 1,
    errorOutput: 'unknown option --bad',
    stateFile,
    nowMs: 10_000,
  });
  const recNode = detectCliFailRecoveryFriction({
    conversationId: 'c-ps-semi-1',
    commandLine: 'node app.mjs --good',
    exitCode: 0,
    stateFile,
    nowMs: 12_000,
  });
  assert.equal(recNode.detected, true);
  assert.equal(recNode.baseCommand, 'node app.mjs');

  // 2) Chained $env assignments without spaces before git status
  detectCliFailRecoveryFriction({
    conversationId: 'c-ps-semi-2',
    commandLine: '$env:FOO=1;$env:BAR=2;git status --bad-flag',
    exitCode: 129,
    errorOutput: 'error: unknown option `bad-flag`',
    stateFile,
    nowMs: 20_000,
  });
  const recGit = detectCliFailRecoveryFriction({
    conversationId: 'c-ps-semi-2',
    commandLine: 'git status --short',
    exitCode: 0,
    stateFile,
    nowMs: 22_000,
  });
  assert.equal(recGit.detected, true);
  assert.equal(recGit.baseCommand, 'git status');
});

test('AUD-618: null, empty string, and false exitCode values are treated as failures, not successful recoveries', () => {
  const dir = makeTempDir('amr-w03-aud618-');
  const stateFile = path.join(dir, 'friction.json');

  // Seed an initial real failure
  detectCliFailRecoveryFriction({
    conversationId: 'c-null-exit',
    commandLine: 'node app.mjs --bad',
    exitCode: 1,
    errorOutput: 'unknown option --bad',
    stateFile,
    nowMs: 10_000,
  });

  // Subsequent killed/timed-out/invalid exit codes must NOT trigger cli_correction
  for (const [idx, badExit] of [null, '', '   ', false, Number.NaN].entries()) {
    const res = detectCliFailRecoveryFriction({
      conversationId: 'c-null-exit',
      commandLine: `node app.mjs --killed-${idx}`,
      exitCode: badExit,
      errorOutput: 'Error: spawn node ENOENT',
      stateFile,
      nowMs: 11_000 + idx * 1000,
    });
    assert.equal(res.detected, false, `exitCode=${String(badExit)} must not trigger recovery`);
  }

  // A failure recorded with exitCode: null must be stored so a later exitCode: 0 recovers it
  detectCliFailRecoveryFriction({
    conversationId: 'c-null-initial',
    commandLine: 'git diff --broken',
    exitCode: null,
    errorOutput: 'unknown option --broken',
    stateFile,
    nowMs: 30_000,
  });
  const recAfterNull = detectCliFailRecoveryFriction({
    conversationId: 'c-null-initial',
    commandLine: 'git diff --stat',
    exitCode: 0,
    stateFile,
    nowMs: 32_000,
  });
  assert.equal(recAfterNull.detected, true);
  assert.equal(recAfterNull.baseCommand, 'git diff');

  // String '0' still counts as a valid success run
  detectCliFailRecoveryFriction({
    conversationId: 'c-str-zero',
    commandLine: 'git log --bad',
    exitCode: 1,
    errorOutput: 'unknown option --bad',
    stateFile,
    nowMs: 40_000,
  });
  const recStrZero = detectCliFailRecoveryFriction({
    conversationId: 'c-str-zero',
    commandLine: 'git log -n 1',
    exitCode: '0',
    stateFile,
    nowMs: 42_000,
  });
  assert.equal(recStrZero.detected, true);
});

test('AUD-619: exact-command retry clears resolved failure and unrelated successes avoid rewriting state file', () => {
  const dir = makeTempDir('amr-w03-aud619-');
  const stateFile = path.join(dir, 'friction.json');

  // 1) Initial failure for `npm test`
  detectCliFailRecoveryFriction({
    conversationId: 'c-retry',
    commandLine: 'npm test',
    exitCode: 1,
    errorOutput: 'AssertionError: expected 1 to equal 2',
    stateFile,
    nowMs: 100_000,
  });
  const rawAfterFail = fs.readFileSync(stateFile, 'utf8');
  const parsedAfterFail = JSON.parse(rawAfterFail);
  assert.equal(parsedAfterFail.cliFails['c-retry'].updatedAt, 100_000);

  // 2) Unrelated successful command must NOT rewrite stateFile or bump updatedAt
  const pastMtime = new Date(1_700_000_000_000);
  fs.utimesSync(stateFile, pastMtime, pastMtime);
  const mtimeBefore = fs.statSync(stateFile).mtimeMs;

  const unrelated = detectCliFailRecoveryFriction({
    conversationId: 'c-retry',
    commandLine: 'git status',
    exitCode: 0,
    stateFile,
    nowMs: 110_000,
  });
  assert.equal(unrelated.detected, false);
  assert.equal(fs.statSync(stateFile).mtimeMs, mtimeBefore, 'unrelated success must not rewrite friction-window.json');
  const parsedAfterUnrelated = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(parsedAfterUnrelated.cliFails['c-retry'].updatedAt, 100_000);

  // 3) Exact retry of `npm test` succeeds -> does not emit correction AND clears resolved failure
  const retryOk = detectCliFailRecoveryFriction({
    conversationId: 'c-retry',
    commandLine: 'npm test',
    exitCode: 0,
    stateFile,
    nowMs: 120_000,
  });
  assert.equal(retryOk.detected, false);
  const parsedAfterRetry = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(parsedAfterRetry.cliFails['c-retry'], undefined);

  // 4) Subsequent different command with same baseCommand must NOT emit false-positive cli_correction
  const laterVariant = detectCliFailRecoveryFriction({
    conversationId: 'c-retry',
    commandLine: 'npm test -- --grep foo',
    exitCode: 0,
    stateFile,
    nowMs: 130_000,
  });
  assert.equal(laterVariant.detected, false);
});

test('AUD-620: commands sharing a >=75-char prefix preserve differing flags in candidatePattern', () => {
  const dir = makeTempDir('amr-w03-aud620-');
  const stateFile = path.join(dir, 'friction.json');

  const longPrefix = '"C:\\Users\\Developer\\AppData\\Local\\antigravity-model-router\\core\\router-cli.mjs"';
  assert.ok(longPrefix.length >= 75);

  const wrongCmd = `${longPrefix} --bad-flag`;
  const rightCmd = `${longPrefix} evolve`;

  detectCliFailRecoveryFriction({
    conversationId: 'c-long-prefix',
    commandLine: wrongCmd,
    exitCode: 1,
    errorOutput: 'unknown flag --bad-flag',
    stateFile,
    nowMs: 50_000,
  });
  const rec = detectCliFailRecoveryFriction({
    conversationId: 'c-long-prefix',
    commandLine: rightCmd,
    exitCode: 0,
    stateFile,
    nowMs: 55_000,
  });
  assert.equal(rec.detected, true);
  assert.match(rec.candidatePattern, /--bad-flag/);
  assert.match(rec.candidatePattern, /\bevolve\b/);

  const pairMatch = rec.candidatePattern.match(/avoid `([^`]+)`, use `([^`]+)`/);
  assert.ok(pairMatch, `Expected avoid/use pair in candidatePattern, got: ${rec.candidatePattern}`);
  assert.notEqual(pairMatch[1], pairMatch[2], 'avoid and use snippets must differ');
  assert.ok(pairMatch[1].length <= 75, `wrongShort exceeded 75 chars: ${pairMatch[1].length}`);
  assert.ok(pairMatch[2].length <= 75, `rightShort exceeded 75 chars: ${pairMatch[2].length}`);

  // Prefix-only difference (flag removed entirely) must also produce distinct avoid/use snippets
  detectCliFailRecoveryFriction({
    conversationId: 'c-long-prefix-rem',
    commandLine: `${longPrefix} --strict`,
    exitCode: 1,
    errorOutput: 'unknown option --strict',
    stateFile,
    nowMs: 60_000,
  });
  const recRem = detectCliFailRecoveryFriction({
    conversationId: 'c-long-prefix-rem',
    commandLine: longPrefix,
    exitCode: 0,
    stateFile,
    nowMs: 65_000,
  });
  assert.equal(recRem.detected, true);
  const remPair = recRem.candidatePattern.match(/avoid `([^`]+)`, use `([^`]+)`/);
  assert.ok(remPair);
  assert.notEqual(remPair[1], remPair[2]);
  assert.match(remPair[1], /--strict/);
});
