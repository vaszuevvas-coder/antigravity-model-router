import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

registerSuiteLifecycle(test);

const SUITE_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave1-core-bounds-cache-'));
process.env.TUNNEL_CACHE_DIR = SUITE_CACHE_DIR;

const {
  extractFaultFrame,
  recordTaskStep,
  consumeTaskExecutionHint,
  getTaskCrystallizationSignals,
  resetExecutionTracker,
} = await import('../core/execution-tracker.mjs');
const { ensureOllamaRunning } = await import('../core/gpu/gpu-vram-runtime.mjs');
const { probeOllamaSummary } = await import('../core/hardware-profiler.mjs');
const { runSemanticMutationGuard } = await import('../core/cpu-mutation-guard.mjs');
const { BackgroundSentinel } = await import('../core/background-sentinel.mjs');
const { stopFloatingHud, isPidAlive } = await import('../core/floating-hud.mjs');
const { installQuarantinedSkill } = await import('../core/skill-registry-bridge.mjs');

test.after(() => {
  try {
    fs.rmSync(SUITE_CACHE_DIR, { recursive: true, force: true });
  } catch {}
});

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createDirSymlink(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

// ============================================================================
// HIGH-03: core/execution-tracker.mjs containment + secret filename + redaction
// ============================================================================
test('HIGH-03: extractFaultFrame enforces realpath containment, blocks secret files, and redacts secrets', () => {
  const base = makeTempDir('amr-high03-');
  const ws = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'certs'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.ssh'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  try {
    // 1. File outside workspaceRoot must be rejected
    const outsideFile = path.join(outside, 'leak.mjs');
    fs.writeFileSync(outsideFile, 'export const leaked = "outside_secret";\n', 'utf8');
    assert.equal(
      extractFaultFrame(`Error at (${outsideFile}:1:1)`, ws),
      '',
      'Outside absolute path must be rejected'
    );
    assert.equal(
      extractFaultFrame('Error at ../outside/leak.mjs:1:1', ws),
      '',
      'Relative path traversal outside workspaceRoot must be rejected'
    );

    // 2. Symlink / junction escaping workspaceRoot must be rejected
    const escapedDir = path.join(ws, 'escaped-link');
    createDirSymlink(outside, escapedDir);
    const viaLink = path.join(escapedDir, 'leak.mjs');
    assert.equal(
      extractFaultFrame(`Error at (${viaLink}:1:1)`, ws),
      '',
      'Symlink/junction escaping workspaceRoot must be rejected'
    );

    // 3. Secret filenames inside workspaceRoot must be rejected
    const secretFiles = [
      path.join(ws, '.env'),
      path.join(ws, '.env.production'),
      path.join(ws, 'certs', 'server.pem'),
      path.join(ws, 'certs', 'priv.key'),
      path.join(ws, 'certs', 'bundle.pfx'),
      path.join(ws, 'certs', 'bundle.p12'),
      path.join(ws, '.ssh', 'id_rsa'),
      path.join(ws, '.ssh', 'id_ed25519'),
      path.join(ws, '.npmrc'),
      path.join(ws, '.netrc'),
      path.join(ws, '.pypirc'),
    ];
    for (const sf of secretFiles) {
      fs.writeFileSync(sf, 'SECRET_VAL=top_secret_do_not_read\n', 'utf8');
      assert.equal(
        extractFaultFrame(`File "${sf}", line 1`, ws),
        '',
        `Secret filename must be rejected: ${path.basename(sf)}`
      );
    }

    // 4. Valid in-workspace source file extracts frame and redacts secrets in framed lines
    const fakeGh = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
    const fakeSk = 'sk-proj-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz';
    const srcFile = path.join(ws, 'src', 'app.mjs');
    fs.writeFileSync(
      srcFile,
      [
        `const gh = "${fakeGh}";`,
        `const openai = "${fakeSk}";`,
        'const header = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789";',
        'throw new Error("boom");',
      ].join('\n') + '\n',
      'utf8'
    );
    const frame = extractFaultFrame(`at run (${srcFile}:4:1)`, ws);
    assert.ok(frame.includes('src/app.mjs'), 'Valid in-workspace file should produce fault frame');
    assert.ok(!frame.includes(fakeGh), 'GitHub PAT must be redacted from fault frame');
    assert.ok(!frame.includes(fakeSk), 'OpenAI sk- key must be redacted from fault frame');
    assert.ok(frame.includes('[REDACTED_SECRET]'), 'Redaction marker must appear in fault frame');

    // 5. Stored error snippets in recordTaskStep must also redact secrets
    resetExecutionTracker();
    const convId = 'high03-redaction-conv';
    recordTaskStep({
      workspaceRoot: ws,
      conversationId: convId,
      filePath: srcFile,
      verifyOk: false,
      errorText: `Fatal auth error with ${fakeGh} at (${srcFile}:4:1)`,
      brokenContractAlert: `Broken contract leak ${fakeSk}`,
    });
    const trackerRaw = fs.readFileSync(path.join(SUITE_CACHE_DIR, 'execution-tracker.json'), 'utf8');
    assert.ok(!trackerRaw.includes(fakeGh), 'Stored execution-tracker.json must not contain raw ghp_ token');
    assert.ok(!trackerRaw.includes(fakeSk), 'Stored execution-tracker.json must not contain raw sk- token');

    const hint = consumeTaskExecutionHint({ workspaceRoot: ws, conversationId: convId });
    assert.ok(!hint.includes(fakeGh) && !hint.includes(fakeSk), 'Consumed execution hint must be redacted');

    const crys = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: convId });
    assert.ok(!crys.lastBarrierSummary.includes(fakeGh), 'lastBarrierSummary must be redacted');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// HIGH-04: Loopback validation in ensureOllamaRunning & hardware-profiler
// ============================================================================
test('HIGH-04: ensureOllamaRunning and probeOllamaSummary refuse non-loopback endpoints', async () => {
  for (const badEndpoint of [
    'http://0.0.0.0:11434',
    'http://169.254.169.254:11434',
    'http://example.com:11434',
    'file:///etc/passwd',
    'not-a-url',
  ]) {
    const res = await ensureOllamaRunning({
      gpuEnabled: true,
      gpuAutoStart: true,
      gpuEndpoint: badEndpoint,
    });
    assert.equal(res.ok, false, `ensureOllamaRunning must refuse ${badEndpoint}`);
    assert.equal(res.running, false, `ensureOllamaRunning must not report running for ${badEndpoint}`);

    let probeCalled = false;
    const summary = await probeOllamaSummary({
      endpoint: badEndpoint,
      binaryProbeFn: () => null,
      httpProbeFn: async () => {
        probeCalled = true;
        return { ok: true, data: { models: [{ name: 'evil:1b', size: 1024 }] } };
      },
    });
    assert.equal(probeCalled, false, `probeOllamaSummary must NOT probe non-loopback ${badEndpoint}`);
    assert.equal(summary.running, false, `probeOllamaSummary must report running=false for ${badEndpoint}`);
    assert.deepEqual(summary.downloadedModels, []);

    // Also test default fetchJsonFast path (without httpProbeFn) returns fast without SSRF
    const directSummary = await probeOllamaSummary({
      endpoint: badEndpoint,
      binaryProbeFn: () => null,
    });
    assert.equal(directSummary.running, false, `fetchJsonFast must immediately reject ${badEndpoint}`);
  }

  // Valid loopback hosts remain allowed
  for (const goodEndpoint of [
    'http://127.0.0.1:11434',
    'http://localhost:11434',
    'http://[::1]:11434',
  ]) {
    let called = false;
    const summary = await probeOllamaSummary({
      endpoint: goodEndpoint,
      binaryProbeFn: () => null,
      httpProbeFn: async () => {
        called = true;
        return { ok: true, data: { models: [{ name: 'qwen3.5:9b', size: 5 * 1024 ** 3 }] } };
      },
    });
    assert.equal(called, true, `probeOllamaSummary should allow loopback endpoint ${goodEndpoint}`);
    assert.equal(summary.running, true);
    assert.equal(summary.downloadedModels.length, 1);
  }
});

// ============================================================================
// HIGH-05: cpu-mutation-guard symlink containment + wall-clock budget timeout
// ============================================================================
test('HIGH-05: runSemanticMutationGuard blocks symlink escapes and marks budget-capped mutant timeout as skipped', () => {
  const base = makeTempDir('amr-high05-');
  const ws = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  try {
    // 1. Symlinked target file escaping wsRoot must be rejected
    fs.writeFileSync(path.join(outside, 'ext-mod.mjs'), 'export const f = (x) => x >= 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(outside, 'ext-mod.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.ok(true));\n",
      'utf8'
    );
    const linkDir = path.join(ws, 'linked');
    createDirSymlink(outside, linkDir);

    const targetEscapeRes = runSemanticMutationGuard({
      workspaceRoot: ws,
      filePath: path.join('linked', 'ext-mod.mjs'),
      testFilePath: path.join('linked', 'ext-mod.test.mjs'),
      lang: 'en',
    });
    assert.equal(targetEscapeRes.ok, false, 'Target file escaping wsRoot via symlink must be blocked');
    assert.match(String(targetEscapeRes.error || ''), /outside workspace root|symlink/i);

    // 2. Valid in-workspace target file with symlinked test escaping wsRoot must be rejected
    fs.writeFileSync(path.join(ws, 'local-mod.mjs'), 'export const g = (x) => x >= 10;\n', 'utf8');
    const testEscapeRes = runSemanticMutationGuard({
      workspaceRoot: ws,
      filePath: 'local-mod.mjs',
      testFilePath: path.join('linked', 'ext-mod.test.mjs'),
      lang: 'en',
    });
    assert.equal(testEscapeRes.ok, false, 'Test file escaping wsRoot via symlink must be blocked');
    assert.match(String(testEscapeRes.error || ''), /No matching test/i);

    // 3. Budget-capped mutant timeout must NOT count as killed; sets budgetExceeded & skippedMutants
    const modPath = path.join(ws, 'budget-mod.mjs');
    const testPath = path.join(ws, 'tests', 'budget-mod.test.mjs');
    fs.writeFileSync(
      modPath,
      [
        'export function classify(n) {',
        '  if (n >= 10) return 2;',
        '  if (n === 5) return 1;',
        '  return 0;',
        '}',
      ].join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      testPath,
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { classify } from '../budget-mod.mjs';",
        "test('classify', async () => {",
        '  if (classify(10) !== 2) {',
        '    await new Promise((r) => setTimeout(r, 5000));',
        '    assert.fail("mutant 1");',
        '  }',
        '  assert.equal(classify(5), 1);',
        '});',
      ].join('\n') + '\n',
      'utf8'
    );

    const budgetRes = runSemanticMutationGuard({
      workspaceRoot: ws,
      filePath: 'budget-mod.mjs',
      testFilePath: 'tests/budget-mod.test.mjs',
      timeoutMs: 10_000,
      totalBudgetMs: 1500,
      maxMutants: 2,
      lang: 'en',
    });
    assert.equal(budgetRes.ok, true, `Expected ok=true, got error: ${budgetRes.error || ''}`);
    assert.equal(budgetRes.budgetExceeded, true, 'Expected budgetExceeded=true on wall-clock timeout');
    assert.ok(budgetRes.skippedMutants >= 1, `Expected skippedMutants>=1, got ${budgetRes.skippedMutants}`);
    assert.equal(budgetRes.killed, 0, 'Budget-capped timeout must NOT be counted as killed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// HIGH-06: background-sentinel scans fullDiffClean past 12 KB for secret leaks
// ============================================================================
test('HIGH-06: prepare_commit catches leaked secrets located past the 12 KB diffSlice cutoff while bounding LLM prompt', async () => {
  const tmpWs = makeTempDir('amr-high06-ws-');
  const tmpCache = makeTempDir('amr-high06-cache-');

  try {
    execFileSync('git', ['init'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpWs, stdio: 'ignore' });

    const targetFile = path.join(tmpWs, 'large-change.js');
    fs.writeFileSync(targetFile, '// initial baseline\nexport const base = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpWs, stdio: 'ignore' });

    // Build >16 KB of clean added code, then place a leaked GitHub PAT past 16 KB
    const fillerLines = [];
    for (let i = 0; i < 320; i++) {
      fillerLines.push(`export const paddingLine_${i} = "${'a'.repeat(50)}";`);
    }
    const leakedPat = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8';
    fillerLines.push(`export const leaked = "${leakedPat}";`);
    fs.writeFileSync(targetFile, '// initial baseline\n' + fillerLines.join('\n') + '\n', 'utf8');

    const sentinel = new BackgroundSentinel({
      cacheDir: tmpCache,
      stateOverride: {
        sentinelEnabled: true,
        sentinelShadowGuard: false,
        sentinelLocalBugBot: false,
        sentinelSymbolCards: false,
      },
    });

    let capturedPromptLen = 0;
    const prep = await sentinel.runAction({
      action: 'prepare_commit',
      wsPath: tmpWs,
      force: true,
      lang: 'en',
      cfgOverride: {
        sentinelEnabled: true,
        sentinelShadowGuard: false,
        sentinelLocalBugBot: false,
        gpuEnabled: true,
      },
      httpJsonFn: async (_method, _urlPath, body) => {
        const msgContent = String(body?.messages?.[1]?.content || '');
        capturedPromptLen = msgContent.length;
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                commitMessage: 'chore: update large-change.js',
                summaryEn: 'Updated large-change.js',
              }),
            },
          },
        };
      },
    });

    assert.equal(prep.preCommit.readyToCommit, false, 'Secret past 12 KB must block prepare_commit');
    assert.ok(
      prep.preCommit.blockers.some((b) => /secret key or token/i.test(b)),
      `Expected secret leak blocker, got: ${JSON.stringify(prep.preCommit.blockers)}`
    );
    assert.ok(
      capturedPromptLen <= 13 * 1024,
      `LLM commit summary prompt must remain bounded near 12 KB, got ${capturedPromptLen} chars`
    );
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

// ============================================================================
// HIGH-07: floating-hud stopFloatingHud never kills unverified/reused PIDs
// ============================================================================
test('HIGH-07: stopFloatingHud refuses to kill an unverified live PID and safely resets floating-hud.json', () => {
  const runtimeFile = path.join(SUITE_CACHE_DIR, 'floating-hud.json');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    assert.ok(child.pid && child.pid > 0, 'Helper child process must spawn with valid PID');
    assert.equal(isPidAlive(child.pid), true, 'Helper child process must be alive before stopFloatingHud');

    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({
        enabled: true,
        stopRequested: false,
        pid: child.pid,
        updatedAt: Date.now(),
      }),
      'utf8'
    );

    const res = stopFloatingHud();
    assert.equal(res.ok, true);
    assert.equal(res.running, false);
    assert.equal(res.stoppedPid, 0, 'Unverified non-HUD PID must NOT be killed');
    assert.equal(isPidAlive(child.pid), true, 'Unrelated process must remain alive after stopFloatingHud');

    const persisted = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    assert.equal(persisted.pid, 0, 'floating-hud.json pid must be reset to 0');
    assert.equal(persisted.stopRequested, true);
    assert.equal(persisted.enabled, false);
  } finally {
    try {
      child.kill();
    } catch {}
  }
});

// ============================================================================
// HIGH-08: skill-registry-bridge preserves caller quarantineDir on dryRun and
// refuses rmSync outside skill-quarantine ancestor
// ============================================================================
test('HIGH-08: installQuarantinedSkill preserves caller quarantineDir on dryRun and guards cleanupQuarantine ancestor', () => {
  const base = makeTempDir('amr-high08-');
  const targetSkills = path.join(base, 'installed-skills');
  const cacheDir = path.join(base, 'cache');
  fs.mkdirSync(targetSkills, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const validSkillMd = [
    '---',
    'name: safe-demo-skill',
    'description: Validates dry-run quarantine preservation and ancestor checks before removing temporary skill folders.',
    '---',
    '',
    '# Safe Demo Skill',
    '',
    '## When to use',
    'Use when verifying safe skill quarantine lifecycle.',
    '',
    '## Workflow',
    '1. Inspect candidate metadata.',
    '2. Confirm clean audit.',
  ].join('\n') + '\n';

  try {
    // 1. dryRun === true must NOT delete caller-supplied quarantineDir, while cleaning internal audit.quarantineDir
    const callerQDir = path.join(base, 'skill-quarantine', 'q-caller', 'safe-demo-skill');
    fs.mkdirSync(callerQDir, { recursive: true });
    fs.writeFileSync(path.join(callerQDir, 'SKILL.md'), validSkillMd, 'utf8');

    const dryRes = installQuarantinedSkill({
      quarantineDir: callerQDir,
      slug: 'safe-demo-skill',
      targetSkillsDir: targetSkills,
      cacheDir,
      dryRun: true,
      lang: 'en',
    });
    assert.equal(dryRes.ok, true, `Expected dryRun ok=true, got: ${JSON.stringify(dryRes)}`);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.installed, false);
    assert.equal(
      fs.existsSync(path.join(callerQDir, 'SKILL.md')),
      true,
      'Caller-supplied quarantineDir must NOT be deleted when dryRun === true'
    );
    assert.ok(dryRes.audit?.quarantineDir, 'Expected internal audit.quarantineDir');
    assert.equal(
      fs.existsSync(dryRes.audit.quarantineDir),
      false,
      'Internally created audit.quarantineDir must still be cleaned up'
    );

    // 2. Non-quarantine directory passed as quarantineDir must NEVER be deleted even on real install
    const nonQuarantineDir = path.join(base, 'user-project', 'safe-demo-skill');
    fs.mkdirSync(nonQuarantineDir, { recursive: true });
    fs.writeFileSync(path.join(nonQuarantineDir, 'SKILL.md'), validSkillMd, 'utf8');

    const installRes = installQuarantinedSkill({
      quarantineDir: nonQuarantineDir,
      slug: 'safe-demo-skill',
      targetSkillsDir: targetSkills,
      cacheDir,
      dryRun: false,
      lang: 'en',
    });
    assert.equal(installRes.ok, true, `Expected install ok=true, got: ${JSON.stringify(installRes)}`);
    assert.equal(installRes.installed, true);
    assert.equal(
      fs.existsSync(path.join(nonQuarantineDir, 'SKILL.md')),
      true,
      'cleanupQuarantine must refuse rmSync on path without skill-quarantine ancestor'
    );

    // 3. Symlink/junction inside skill-quarantine pointing outside must NOT delete outside target
    const protectedOutside = path.join(base, 'protected-outside');
    fs.mkdirSync(protectedOutside, { recursive: true });
    fs.writeFileSync(path.join(protectedOutside, 'SKILL.md'), validSkillMd.replace(/safe-demo-skill/g, 'escaped-skill'), 'utf8');
    const qLinkParent = path.join(base, 'skill-quarantine', 'q-link');
    fs.mkdirSync(qLinkParent, { recursive: true });
    const qLinkDir = path.join(qLinkParent, 'escaped-skill');
    createDirSymlink(protectedOutside, qLinkDir);

    installQuarantinedSkill({
      quarantineDir: qLinkDir,
      slug: 'escaped-skill',
      targetSkillsDir: targetSkills,
      cacheDir,
      dryRun: false,
      lang: 'en',
    });
    assert.equal(
      fs.existsSync(path.join(protectedOutside, 'SKILL.md')),
      true,
      'cleanupQuarantine must verify realpathSync ancestor and never delete symlink target outside skill-quarantine'
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
