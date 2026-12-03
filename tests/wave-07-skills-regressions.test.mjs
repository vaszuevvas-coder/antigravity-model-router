import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  installDdminSignalHandlers,
  minimizeChunksParallel,
} from '../skills/delta-bug-minimizer/scripts/ddmin-runner.mjs';

registerSuiteLifecycle(test);

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeScript(scriptAbsPath, args = [], opts = {}) {
  return execFileAsync(process.execPath, [scriptAbsPath, ...args], {
    cwd: REPO_ROOT,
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
// AUD-851: ddmin-runner signal cleanup & active child tracking
// ============================================================================

test('AUD-851: installDdminSignalHandlers runs cleanup once on SIGINT/SIGTERM with 130/143 exit codes and uninstalls cleanly', async () => {
  // SIGINT -> exit 130, re-entrant SIGTERM ignored
  const proc1 = new EventEmitter();
  let cleanupCalls1 = 0;
  const exits1 = [];
  const uninstall1 = installDdminSignalHandlers({
    targetProcess: proc1,
    onCleanup: () => { cleanupCalls1 += 1; },
    exitFn: (code) => exits1.push(code),
  });
  proc1.emit('SIGINT');
  proc1.emit('SIGTERM');
  assert.equal(cleanupCalls1, 1);
  assert.deepEqual(exits1, [130]);
  uninstall1();
  assert.equal(proc1.listenerCount('SIGINT'), 0);
  assert.equal(proc1.listenerCount('SIGTERM'), 0);

  // SIGTERM -> exit 143
  const proc2 = new EventEmitter();
  let cleanupCalls2 = 0;
  const exits2 = [];
  const uninstall2 = installDdminSignalHandlers({
    targetProcess: proc2,
    onCleanup: () => { cleanupCalls2 += 1; },
    exitFn: (code) => exits2.push(code),
  });
  proc2.emit('SIGTERM');
  assert.equal(cleanupCalls2, 1);
  assert.deepEqual(exits2, [143]);
  uninstall2();

  // Normal uninstall removes both handlers without firing cleanup
  const proc3 = new EventEmitter();
  let cleanupCalls3 = 0;
  const uninstall3 = installDdminSignalHandlers({
    targetProcess: proc3,
    onCleanup: () => { cleanupCalls3 += 1; },
    exitFn: () => { throw new Error('should not exit'); },
  });
  assert.equal(proc3.listenerCount('SIGINT'), 1);
  assert.equal(proc3.listenerCount('SIGTERM'), 1);
  uninstall3();
  assert.equal(proc3.listenerCount('SIGINT'), 0);
  assert.equal(proc3.listenerCount('SIGTERM'), 0);
  assert.equal(cleanupCalls3, 0);

  // AbortSignal passed to minimizeChunksParallel stops remaining rounds & aborts workers
  const ac = new AbortController();
  let sawAbort = false;
  let calls = 0;
  const items = Array.from({ length: 16 }, (_, i) => `row_${i}`);
  await minimizeChunksParallel(
    items,
    async (_subset, sig) => {
      calls += 1;
      if (calls === 1) ac.abort();
      if (sig?.aborted) sawAbort = true;
      return false;
    },
    { concurrency: 4, skipTelemetry: true, signal: ac.signal }
  );
  assert.equal(sawAbort, true, 'Expected outer AbortSignal to propagate into parallel workers');
  assert.ok(calls < 16, `Expected early abort to prevent full scan, got ${calls} calls`);
});

// ============================================================================
// AUD-850: ddmin-runner infra errors propagate & do not return ok:true unminimized
// ============================================================================

test('AUD-850: minimizeChunksParallel propagates infra errors when propagateErrors=true and runCli fails cleanly on writeFileSync error', async () => {
  // 1) Unit: propagateErrors=true rejects & aborts sibling workers
  let siblingAborted = false;
  const items = Array.from({ length: 16 }, (_, i) => `line_${i}`);
  await assert.rejects(
    minimizeChunksParallel(
      items,
      async (_subset, sig, slot) => {
        if (slot === 0) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        await new Promise((resolve) => {
          if (sig?.aborted) {
            siblingAborted = true;
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 1500);
          sig?.addEventListener('abort', () => {
            siblingAborted = true;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return false;
      },
      { concurrency: 4, skipTelemetry: true, propagateErrors: true }
    ),
    /ENOSPC/
  );
  assert.equal(siblingAborted, true, 'Sibling workers must be aborted when a fatal infra error occurs');

  // 2) E2E CLI: tmpdir becomes unwritable right after emptyFails so parallel writeFileSync fails
  const tmpDir = makeTempDir('amr-aud850-');
  const customTmpDir = path.join(tmpDir, 'ddmin-work-tmp');
  fs.mkdirSync(customTmpDir, { recursive: true });
  try {
    const inputPath = path.join(tmpDir, 'input.txt');
    const oraclePath = path.join(tmpDir, 'oracle.mjs');
    const outPath = path.join(tmpDir, 'result.json');
    const counterPath = path.join(tmpDir, 'count.txt');
    const lines = Array.from({ length: 12 }, (_, i) => (i === 5 ? 'BOOM_LINE' : `ok_${i}`));
    fs.writeFileSync(inputPath, lines.join('\n'), 'utf8');
    fs.writeFileSync(
      oraclePath,
      [
        "import fs from 'node:fs';",
        `const counterPath = ${JSON.stringify(counterPath)};`,
        `const customTmpDir = ${JSON.stringify(customTmpDir)};`,
        'const n = (fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0) + 1;',
        'fs.writeFileSync(counterPath, String(n), "utf8");',
        'const text = fs.readFileSync(process.argv[2], "utf8");',
        // Call 1 (initialFails) fails; Call 2 (emptyFails) removes customTmpDir and replaces it with a file so parallel writeFileSync fails!
        'if (n === 2) { fs.rmSync(customTmpDir, { recursive: true, force: true }); fs.writeFileSync(customTmpDir, "blocked", "utf8"); process.exit(0); }',
        'if (text.includes("BOOM_LINE")) process.exit(1);',
        'process.exit(0);',
      ].join('\n'),
      'utf8'
    );

    const runnerPath = path.join(REPO_ROOT, 'skills', 'delta-bug-minimizer', 'scripts', 'ddmin-runner.mjs');
    const res = await runNodeScript(
      runnerPath,
      ['--input', inputPath, '--cmd', `"${process.execPath}" "${oraclePath}" {FILE}`, '--output', outPath],
      { env: { TMP: customTmpDir, TEMP: customTmpDir, TMPDIR: customTmpDir } }
    );

    assert.notEqual(res.code, 0, 'ddmin-runner CLI must exit non-zero when parallel writeFileSync fails');
    assert.equal(fs.existsSync(outPath), true, 'Output JSON must still be emitted on failure');
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.ok, false, 'Must NOT return ok:true with unminimized input');
    assert.match(String(parsed.error || ''), /ENOENT|ENOTDIR|EACCES|EPERM|EISDIR/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
