import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

import {
  killProcessTree,
  minimizeChunks,
  minimizeChunksParallel,
  substituteFilePlaceholder,
} from '../skills/delta-bug-minimizer/scripts/ddmin-runner.mjs';

registerSuiteLifecycle(test);

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RUNNER_PATH = path.join(REPO_ROOT, 'skills', 'delta-bug-minimizer', 'scripts', 'ddmin-runner.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runRunner(args = [], opts = {}) {
  return execFileAsync(process.execPath, [RUNNER_PATH, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    windowsHide: true,
    timeout: opts.timeout || 25_000,
    env: { ...process.env, ...(opts.env || {}) },
  })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }))
    .catch((err) => ({
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message || '',
    }));
}

// ============================================================================
// AUD-852: killProcessTree non-blocking on Windows & skips exited PIDs
// ============================================================================

test('AUD-852: killProcessTree skips already-exited PIDs and uses async taskkill on win32 by default', () => {
  let asyncCalls = 0;
  let syncCalls = 0;
  let killCalls = 0;
  let unrefCalled = false;

  const stubAsync = (_cmd, _args, _opts, cb) => {
    asyncCalls++;
    return { unref: () => { unrefCalled = true; }, _cb: cb };
  };
  const stubSync = () => {
    syncCalls++;
  };

  // 1) Already exited via exitCode -> must do nothing
  const exitedByCode = { pid: 42424, exitCode: 0, signalCode: null, kill: () => { killCalls++; } };
  assert.equal(
    killProcessTree(exitedByCode, { platform: 'win32', execFileFn: stubAsync, execFileSyncFn: stubSync }),
    false
  );
  assert.equal(asyncCalls, 0);
  assert.equal(syncCalls, 0);
  assert.equal(killCalls, 0);

  // 2) Already exited via signalCode -> must do nothing
  const exitedBySig = { pid: 42425, exitCode: null, signalCode: 'SIGTERM', kill: () => { killCalls++; } };
  assert.equal(
    killProcessTree(exitedBySig, { platform: 'win32', execFileFn: stubAsync, execFileSyncFn: stubSync }),
    false
  );
  assert.equal(asyncCalls, 0);
  assert.equal(syncCalls, 0);
  assert.equal(killCalls, 0);

  // 3) Live child on win32 -> must invoke async execFile (never execFileSync) and unref killer
  let capturedCb = null;
  let capturedArgs = null;
  const liveChild = { pid: 42426, exitCode: null, signalCode: null, kill: () => { killCalls++; } };
  const ok = killProcessTree(liveChild, {
    platform: 'win32',
    execFileFn: (cmd, args, _opts, cb) => {
      asyncCalls++;
      assert.equal(cmd, 'taskkill');
      capturedArgs = args;
      capturedCb = cb;
      return { unref: () => { unrefCalled = true; } };
    },
    execFileSyncFn: stubSync,
  });
  assert.equal(ok, true);
  assert.equal(asyncCalls, 1);
  assert.equal(syncCalls, 0, 'Default killProcessTree must NOT block event loop with execFileSync');
  assert.equal(unrefCalled, true);
  assert.deepEqual(capturedArgs, ['/PID', '42426', '/T', '/F']);

  // 4) Async taskkill error triggers fallback child.kill only if child is still alive
  capturedCb(new Error('taskkill failed'));
  assert.equal(killCalls, 1);

  // If child already exited before callback fires, fallback kill is skipped
  liveChild.exitCode = 1;
  capturedCb(new Error('taskkill failed after exit'));
  assert.equal(killCalls, 1);
});

// ============================================================================
// AUD-854: ddmin skips duplicate n=2 complements, resets n=2 on subset hit, scales iteration guard
// ============================================================================

test('AUD-854: ddmin avoids duplicate n=2 complements, resets n=2 on subset reduction, and handles >500 iterations', async () => {
  // 1) No duplicate complement tests when chunks.length === 2
  const seenSync = [];
  const syncRes = minimizeChunks(['A', 'B'], (subset) => {
    seenSync.push(subset.join(','));
    return subset.includes('A') && subset.includes('B');
  });
  assert.deepEqual(syncRes, ['A', 'B']);
  assert.deepEqual(seenSync, ['A', 'B'], 'Must not re-evaluate complements when chunks.length === 2');

  const seenParallel = [];
  const parRes = await minimizeChunksParallel(
    ['A', 'B'],
    async (subset) => {
      seenParallel.push(subset.join(','));
      return subset.includes('A') && subset.includes('B');
    },
    { concurrency: 1, skipTelemetry: true }
  );
  assert.deepEqual(parRes, ['A', 'B']);
  assert.deepEqual(seenParallel, ['A', 'B'], 'Parallel ddmin must not re-evaluate n=2 complements');

  // 2) Subset reduction resets n = 2 (binary split) instead of keeping n - 1
  const items32 = Array.from({ length: 32 }, (_, i) => (i === 5 ? 'BUG' : `row_${i}`));
  const lengthsAfterHit = [];
  let hitSize8 = false;
  const subSync = minimizeChunks(items32, (subset) => {
    if (hitSize8) lengthsAfterHit.push(subset.length);
    const hit = subset.length <= 8 && subset.includes('BUG');
    if (hit && subset.length === 8) hitSize8 = true;
    return hit;
  });
  assert.deepEqual(subSync, ['BUG']);
  assert.equal(
    lengthsAfterHit[0],
    4,
    `Expected binary split (size 4) right after reducing to 8-item subset, got ${lengthsAfterHit[0]}`
  );

  const parLengthsAfterHit = [];
  let parHitSize8 = false;
  const subPar = await minimizeChunksParallel(
    items32,
    async (subset) => {
      if (parHitSize8) parLengthsAfterHit.push(subset.length);
      const hit = subset.length <= 8 && subset.includes('BUG');
      if (hit && subset.length === 8) parHitSize8 = true;
      return hit;
    },
    { concurrency: 1, skipTelemetry: true }
  );
  assert.deepEqual(subPar, ['BUG']);
  assert.equal(
    parLengthsAfterHit[0],
    4,
    `Expected parallel ddmin binary split (size 4) after reducing to 8-item subset, got ${parLengthsAfterHit[0]}`
  );

  // 3) >500 iterations: pure gap<=2 predicate requires >500 single-element reductions (>500 guard)
  const isGapSafeChain = (subset) => {
    if (subset.length < 2 || subset[0] !== 0 || subset[subset.length - 1] !== 1020) return false;
    for (let i = 1; i < subset.length; i++) {
      if (subset[i] - subset[i - 1] > 2) return false;
    }
    return true;
  };
  const chainItems = Array.from({ length: 1021 }, (_, i) => i);
  const minChain = minimizeChunks(chainItems, isGapSafeChain);
  assert.equal(isGapSafeChain(minChain), true);
  assert.ok(
    minChain.length <= 515,
    `Expected >505 reductions beyond old 500-iteration guard, got remaining length ${minChain.length}`
  );
  // Verify true 1-minimality: removing any single element breaks the predicate
  for (let i = 0; i < minChain.length; i++) {
    const withoutOne = [...minChain.slice(0, i), ...minChain.slice(i + 1)];
    assert.equal(
      isGapSafeChain(withoutOne),
      false,
      `Result is not 1-minimal: element at index ${i} (${minChain[i]}) could still be removed`
    );
  }

  // Parallel >500 iterations check (520 items requiring 519 single-element removals)
  const parItems = Array.from({ length: 520 }, (_, i) => (i === 519 ? 'TARGET' : `pad_${i}`));
  let currentLen = parItems.length;
  const minParLarge = await minimizeChunksParallel(
    parItems,
    async (subset) => {
      if (subset.length === currentLen - 1 && subset.includes('TARGET')) {
        currentLen = subset.length;
        return true;
      }
      return false;
    },
    { concurrency: 1, skipTelemetry: true }
  );
  assert.deepEqual(minParLarge, ['TARGET'], 'Parallel ddmin must not truncate at 500 iterations');
});

// ============================================================================
// AUD-853: CLI flag parsing, directory input validation & non-zero exit codes
// ============================================================================

test('AUD-853: CLI rejects malformed --output, directory --input, and incomplete args with structured JSON and exit 1', async () => {
  const tmpDir = makeTempDir('amr-aud853-');
  try {
    const validInput = path.join(tmpDir, 'valid.txt');
    fs.writeFileSync(validInput, 'line1\nline2\n', 'utf8');
    const subDir = path.join(tmpDir, 'input-dir');
    fs.mkdirSync(subDir, { recursive: true });

    // 1) --output= (empty) must not crash with EISDIR
    const rEmptyOut = await runRunner(['--output=', '--self-test'], { cwd: tmpDir });
    assert.notEqual(rEmptyOut.code, 0);
    const pEmptyOut = JSON.parse(rEmptyOut.stderr.trim());
    assert.equal(pEmptyOut.ok, false);
    assert.match(pEmptyOut.error, /--output/i);

    // 2) --output --self-test must reject flag value and must NOT create a "--self-test" file
    const rFlagOut = await runRunner(['--output', '--self-test'], { cwd: tmpDir });
    assert.notEqual(rFlagOut.code, 0);
    const pFlagOut = JSON.parse(rFlagOut.stderr.trim());
    assert.equal(pFlagOut.ok, false);
    assert.equal(fs.existsSync(path.join(tmpDir, '--self-test')), false);

    // 3) -o --input valid.txt must fail cleanly
    const rShortOut = await runRunner(['-o', '--input', validInput], { cwd: tmpDir });
    assert.notEqual(rShortOut.code, 0);
    const pShortOut = JSON.parse(rShortOut.stderr.trim());
    assert.equal(pShortOut.ok, false);

    // 4) --input pointing to a directory must emit structured JSON error, not unhandled EISDIR rejection
    const rDirInput = await runRunner(
      ['--input', subDir, '--cmd', `"${process.execPath}" -e "process.exit(1)" {FILE}`],
      { cwd: tmpDir }
    );
    assert.notEqual(rDirInput.code, 0);
    const pDirInput = JSON.parse(rDirInput.stderr.trim());
    assert.equal(pDirInput.ok, false);
    assert.match(pDirInput.error, /not a regular file/i);

    // 5) --input without --cmd (with --output) must exit 1 and honor --output
    const missingCmdOut = path.join(tmpDir, 'missing-cmd.json');
    const rMissingCmd = await runRunner(['--input', validInput, '--output', missingCmdOut], { cwd: tmpDir });
    assert.notEqual(rMissingCmd.code, 0);
    assert.equal(fs.existsSync(missingCmdOut), true);
    const pMissingCmd = JSON.parse(fs.readFileSync(missingCmdOut, 'utf8'));
    assert.equal(pMissingCmd.ok, false);

    // 6) --cmd without --input must exit 1 with structured JSON
    const rMissingInput = await runRunner(['--cmd', 'echo {FILE}'], { cwd: tmpDir });
    assert.notEqual(rMissingInput.code, 0);
    const pMissingInput = JSON.parse(rMissingInput.stderr.trim());
    assert.equal(pMissingInput.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-855: Preserve Windows CRLF line endings when generating candidate subsets
// ============================================================================

test('AUD-855: CLI preserves CRLF line endings for CRLF-sensitive failure oracles', async () => {
  const tmpDir = makeTempDir('amr-aud855-');
  try {
    const inputPath = path.join(tmpDir, 'crlf-input.txt');
    const oraclePath = path.join(tmpDir, 'crlf-oracle.mjs');
    const outPath = path.join(tmpDir, 'crlf-out.json');

    const lines = ['header_a', 'noise_1', 'CRLF_TRIGGER_LINE', 'noise_2', 'footer_b'];
    fs.writeFileSync(inputPath, lines.join('\r\n') + '\r\n', 'utf8');
    // Oracle fails ONLY when CRLF_TRIGGER_LINE is immediately followed by exact \r\n
    fs.writeFileSync(
      oraclePath,
      [
        "import fs from 'node:fs';",
        'const raw = fs.readFileSync(process.argv[2], "utf8");',
        'process.exit(raw.includes("CRLF_TRIGGER_LINE\\r\\n") ? 1 : 0);',
      ].join('\n'),
      'utf8'
    );

    const res = await runRunner([
      '--input',
      inputPath,
      '--cmd',
      `"${process.execPath}" "${oraclePath}" {FILE}`,
      '--output',
      outPath,
    ]);
    assert.equal(res.code, 0, `Expected CRLF run to succeed, stderr: ${res.stderr}`);
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.minimized, ['CRLF_TRIGGER_LINE', '']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-849: {FILE} substitution preserves enclosing quotes & inline scripts
// ============================================================================

test('AUD-849: substituteFilePlaceholder handles flag-embedded quotes and inline Windows scripts', () => {
  const winFile = 'C:\\Users\\John Doe\\Temp\\ddmin-1.tmp';
  const posixFile = '/tmp/john doe/ddmin-1.tmp';

  // Flag embedded in outer double quotes -> must NOT insert nested quotes
  assert.equal(
    substituteFilePlaceholder('node oracle.mjs "--input={FILE}"', winFile, 'win32'),
    `node oracle.mjs "--input=${winFile}"`
  );
  assert.equal(
    substituteFilePlaceholder('node oracle.mjs "--input={FILE}"', posixFile, 'linux'),
    `node oracle.mjs "--input=${posixFile}"`
  );

  // Flag embedded in outer single quotes -> must NOT insert double quotes
  assert.equal(
    substituteFilePlaceholder("python check.py '--config={FILE}'", posixFile, 'linux'),
    `python check.py '--config=${posixFile}'`
  );
  assert.equal(
    substituteFilePlaceholder("python check.py '--config={FILE}'", winFile, 'win32'),
    `python check.py '--config=${winFile}'`
  );

  // Inline script on Windows with '{FILE}' inside outer "..." -> keeps single quotes and escapes backslashes
  assert.equal(
    substituteFilePlaceholder(`node -e "fs.readFileSync('{FILE}', 'utf8')"`, winFile, 'win32'),
    `node -e "fs.readFileSync('C:\\\\Users\\\\John Doe\\\\Temp\\\\ddmin-1.tmp', 'utf8')"`
  );

  // Standalone quotes still work properly
  assert.equal(
    substituteFilePlaceholder('node oracle.mjs "{FILE}"', winFile, 'win32'),
    `node oracle.mjs "${winFile}"`
  );
  assert.equal(
    substituteFilePlaceholder("node oracle.mjs '{FILE}'", winFile, 'win32'),
    `node oracle.mjs "${winFile}"`
  );
  assert.equal(
    substituteFilePlaceholder("node oracle.mjs '{FILE}'", posixFile, 'linux'),
    `node oracle.mjs '${posixFile}'`
  );
  assert.equal(
    substituteFilePlaceholder('node oracle.mjs {file}', winFile, 'win32'),
    `node oracle.mjs "${winFile}"`
  );
});

test('AUD-849 E2E: CLI works with "--input={FILE}" in spaced TMP dir and inline node -e "...\'{FILE}\'..."', async () => {
  const tmpDir = makeTempDir('amr-aud849-');
  const spacedTmp = path.join(tmpDir, 'dir with spaces');
  fs.mkdirSync(spacedTmp, { recursive: true });
  try {
    const inputPath = path.join(tmpDir, 'input.txt');
    const oraclePath = path.join(tmpDir, 'flag-oracle.mjs');
    const outFlag = path.join(tmpDir, 'out-flag.json');
    const outInline = path.join(tmpDir, 'out-inline.json');

    const lines = ['a', 'b', 'INLINE_BOOM', 'c', 'd'];
    fs.writeFileSync(inputPath, lines.join('\n') + '\n', 'utf8');
    fs.writeFileSync(
      oraclePath,
      [
        "import fs from 'node:fs';",
        'const arg = process.argv.find((a) => a.startsWith("--input="));',
        'if (!arg) process.exit(2);',
        'const file = arg.slice("--input=".length);',
        'const content = fs.readFileSync(file, "utf8");',
        'process.exit(content.includes("INLINE_BOOM") ? 1 : 0);',
      ].join('\n'),
      'utf8'
    );

    // 1) Embedded double-quoted flag "--input={FILE}" with space in TMP path
    const rFlag = await runRunner(
      ['--input', inputPath, '--cmd', `"${process.execPath}" "${oraclePath}" "--input={FILE}"`, '--output', outFlag],
      { env: { TMP: spacedTmp, TEMP: spacedTmp, TMPDIR: spacedTmp } }
    );
    assert.equal(rFlag.code, 0, `Flag-embedded {FILE} failed: ${rFlag.stderr}`);
    const pFlag = JSON.parse(fs.readFileSync(outFlag, 'utf8'));
    assert.equal(pFlag.ok, true);
    assert.deepEqual(pFlag.minimized, ['INLINE_BOOM']);

    // 2) Inline script with single-quoted '{FILE}' inside outer double quotes
    const inlineCmd = `"${process.execPath}" -e "const fs=require('fs');process.exit(fs.readFileSync('{FILE}','utf8').includes('INLINE_BOOM')?1:0);"`;
    const rInline = await runRunner(
      ['--input', inputPath, '--cmd', inlineCmd, '--output', outInline],
      { env: { TMP: spacedTmp, TEMP: spacedTmp, TMPDIR: spacedTmp } }
    );
    assert.equal(rInline.code, 0, `Inline script {FILE} failed: ${rInline.stderr}`);
    const pInline = JSON.parse(fs.readFileSync(outInline, 'utf8'));
    assert.equal(pInline.ok, true);
    assert.deepEqual(pInline.minimized, ['INLINE_BOOM']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
