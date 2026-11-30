import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ROOT_DIR,
  SUITE_CACHE_DIR,
  makeTempDir,
  registerSuiteLifecycle,
} from './helpers/router-test-env.mjs';
import {
  getRouterStatusSummary,
  restoreRouterProfile,
} from '../core/router-cli.mjs';
import {
  clearSessionHandoff,
  formatHandoffForSessionStart,
  getOrBuildProjectPassport,
  getSessionHandoff,
  recordHandoffGoal,
} from '../core/session-handoff.mjs';

const tempDirs = [];
registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      for (const dir of tempDirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
        } catch {}
      }
    },
  ],
});

function makeIsolatedEnv(extra = {}) {
  const cacheDir = makeTempDir('amr-w3e-cache-');
  const statePath = path.join(cacheDir, 'router-state.json');
  tempDirs.push(cacheDir);
  return {
    cacheDir,
    statePath,
    env: {
      ...process.env,
      TUNNEL_CACHE_DIR: cacheDir,
      TUNNEL_TEST_STATE_PATH: statePath,
      TUNNEL_TEST_ISOLATE_INSTALLED: '1',
      ...extra,
    },
  };
}

// ============================================================================
// Subgroup 3E.1 — core/ag-cli.mjs, core/router-cli.mjs, core/session-handoff.mjs
// ============================================================================

test('AUD-444: ag-cli status honors TUNNEL_CACHE_DIR, TUNNEL_TEST_STATE_PATH, and UTF-8 BOM', () => {
  const { cacheDir, statePath, env } = makeIsolatedEnv();
  fs.writeFileSync(statePath, '\uFEFF' + JSON.stringify({ ramMaxBudgetMb: 8192, uiLanguage: 'en' }), 'utf8');
  fs.writeFileSync(
    path.join(cacheDir, 'ram-daemon.json'),
    '\uFEFF' + JSON.stringify({ pid: process.pid, port: 43210, budgetMb: 6144 }),
    'utf8'
  );

  const res = spawnSync(process.execPath, [path.join(ROOT_DIR, 'core', 'ag-cli.mjs'), 'status'], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Active PID \d+ on 127\.0\.0\.1:43210 \(budget 6144 MB\)/);
  assert.match(res.stdout, /\[Local GPU/);
});

test('AUD-445: ag-cli patch/verify/codemod/rollback scope workspaceRoot and exit 1 on failure', () => {
  const { env } = makeIsolatedEnv();
  const ws = makeTempDir('amr-w3e-agcli-');
  tempDirs.push(ws);
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'w3e-ws', type: 'module' }), 'utf8');
  const targetFile = path.join(ws, 'sample.mjs');
  fs.writeFileSync(targetFile, 'export const greet = () => "hello";\n', 'utf8');

  // 1) codemod supports --flag=value and exits 1 when ok === false
  const cmFail = spawnSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'ag-cli.mjs'), 'codemod', ws, '--find=hello', '--replace=world', '--ext=.mjs', '--bad-flag'],
    { cwd: ws, env, encoding: 'utf8', timeout: 15000, windowsHide: true }
  );
  assert.equal(cmFail.status, 1);

  const cmMissing = spawnSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'ag-cli.mjs'), 'codemod', ws, '--find=', '--replace=world'],
    { cwd: ws, env, encoding: 'utf8', timeout: 15000, windowsHide: true }
  );
  assert.equal(cmMissing.status, 1);

  // 2) rollback exits 1 when checkpoint is not found
  const rbFail = spawnSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'ag-cli.mjs'), 'rollback', 'cp_nonexistent_12345'],
    { cwd: ws, env, encoding: 'utf8', timeout: 15000, windowsHide: true }
  );
  assert.equal(rbFail.status, 1);

  // 3) verify scopes recordModelOutcome to workspaceRoot
  const verOk = spawnSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'ag-cli.mjs'), 'verify', targetFile, ws],
    { cwd: ws, env, encoding: 'utf8', timeout: 15000, windowsHide: true }
  );
  assert.equal(verOk.status, 0, verOk.stderr || verOk.stdout);

  // 4) patch & rollback work end-to-end with workspaceRoot scoping
  const patchText = '<<<<<<< SEARCH\nexport const greet = () => "hello";\n=======\nexport const greet = () => "hi";\n>>>>>>> REPLACE\n';
  const patchOk = spawnSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'ag-cli.mjs'), 'patch', targetFile, '-'],
    { cwd: ws, env, input: patchText, encoding: 'utf8', timeout: 15000, windowsHide: true }
  );
  assert.equal(patchOk.status, 0, patchOk.stderr || patchOk.stdout);
  assert.match(fs.readFileSync(targetFile, 'utf8'), /"hi"/);

  const rbOk = spawnSync(
    process.execPath,
    [path.join(ROOT_DIR, 'core', 'ag-cli.mjs'), 'rollback', 'latest'],
    { cwd: ws, env, encoding: 'utf8', timeout: 15000, windowsHide: true }
  );
  assert.equal(rbOk.status, 0, rbOk.stderr || rbOk.stdout);
  assert.match(fs.readFileSync(targetFile, 'utf8'), /"hello"/);
});

test('AUD-263: getRouterStatusSummary respects opt-in-false defaults in DEFAULT_STATE', () => {
  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const dir = makeTempDir('amr-w3e-status-');
  tempDirs.push(dir);
  const stateFile = path.join(dir, 'router-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ repoMap: true }), 'utf8');
  process.env.TUNNEL_TEST_STATE_PATH = stateFile;
  try {
    const summaryDefault = getRouterStatusSummary(ROOT_DIR);
    // 4 opt-in-false keys (sentinelShadowTests, composerVoiceEnabled, mutationGuardEnabled, floatingHudEnabled)
    // + gpuEnabled (false) must NOT be counted as active when omitted.
    assert.equal(summaryDefault.activeGuardrails, summaryDefault.totalGuardrails - 5);

    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        floatingHudEnabled: true,
        mutationGuardEnabled: true,
        composerVoiceEnabled: true,
        sentinelShadowTests: true,
        gpuEnabled: true,
      }),
      'utf8'
    );
    const summaryAllOn = getRouterStatusSummary(ROOT_DIR);
    assert.equal(summaryAllOn.activeGuardrails, summaryAllOn.totalGuardrails);
  } finally {
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
  }
});

test('AUD-264: restoreRouterProfile rolls back router-state.json and written cacheFiles on partial I/O failure', () => {
  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const cacheDir = makeTempDir('amr-w3e-restore-cache-');
  const stateDir = makeTempDir('amr-w3e-restore-state-');
  tempDirs.push(cacheDir, stateDir);
  const stateFile = path.join(stateDir, 'router-state.json');
  const priorsFile = path.join(cacheDir, 'domain-priors.json');
  const collidingSessionDir = path.join(cacheDir, 'session-handoff.json');

  fs.writeFileSync(stateFile, JSON.stringify({ strategy: 'flash_dispatcher', uiLanguage: 'ru' }), 'utf8');
  fs.writeFileSync(priorsFile, JSON.stringify({ version: 1, original: true }), 'utf8');
  // Create a directory at session-handoff.json path to force atomicWriteJsonSync/rename failure mid-restore
  fs.mkdirSync(collidingSessionDir, { recursive: true });
  fs.writeFileSync(path.join(collidingSessionDir, 'blocker.txt'), 'lock', 'utf8');

  const backupFile = path.join(stateDir, 'backup.json');
  fs.writeFileSync(
    backupFile,
    JSON.stringify({
      version: '4.11.3',
      state: { strategy: 'pro_architect', uiLanguage: 'en' },
      cacheFiles: {
        'domain-priors.json': { version: 1, original: false },
        'session-handoff.json': { version: 1, injected: true },
      },
    }),
    'utf8'
  );

  process.env.TUNNEL_CACHE_DIR = cacheDir;
  process.env.TUNNEL_TEST_STATE_PATH = stateFile;
  try {
    const res = restoreRouterProfile(backupFile, { allowArbitraryPath: true });
    assert.equal(res.ok, false);
    const afterState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const afterPriors = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));
    assert.equal(afterState.strategy, 'flash_dispatcher');
    assert.equal(afterState.uiLanguage, 'ru');
    assert.equal(afterPriors.original, true);
  } finally {
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
  }
});

test('AUD-260, AUD-261, AUD-262: router-cli exits 1 on failure across commands and maps distill-pitfalls flags properly', () => {
  const { env } = makeIsolatedEnv();
  const cliPath = path.join(ROOT_DIR, 'core', 'router-cli.mjs');

  // AUD-260: gates missing dir + check subcommand + exit 1 on unmet gates
  const missingDir = path.join(SUITE_CACHE_DIR, 'does-not-exist-dir');
  const gatesMissing = spawnSync(process.execPath, [cliPath, 'gates', 'check', missingDir, '--json'], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(gatesMissing.status, 1);
  assert.match(gatesMissing.stdout, /invalid_target_dir/);

  const gatesFailWs = makeTempDir('amr-w3e-gates-');
  tempDirs.push(gatesFailWs);
  fs.writeFileSync(path.join(gatesFailWs, 'GATES.md'), '# Gates\n- [ ] Unmet item\n', 'utf8');
  const gatesUnmet = spawnSync(process.execPath, [cliPath, 'gates', 'check', gatesFailWs], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(gatesUnmet.status, 1);

  const gatesPassWs = makeTempDir('amr-w3e-gates-ok-');
  tempDirs.push(gatesPassWs);
  fs.writeFileSync(path.join(gatesPassWs, 'GATES.md'), '# Gates\n- [x] Done item\n', 'utf8');
  const gatesOk = spawnSync(process.execPath, [cliPath, 'gates', 'status', gatesPassWs], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(gatesOk.status, 0, gatesOk.stderr || gatesOk.stdout);

  // AUD-261: restore missing backup exits 1
  const restoreFail = spawnSync(process.execPath, [cliPath, 'restore', path.join(gatesFailWs, 'missing.json')], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(restoreFail.status, 1);

  // AUD-261: learn with unreadable SKILL.md (EISDIR) returns ok:false and exits 1 without printing undefinedL
  const fakeHome = makeTempDir('amr-w3e-home-');
  tempDirs.push(fakeHome);
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'broken-skill', 'SKILL.md'), { recursive: true });
  const learnFail = spawnSync(process.execPath, [cliPath, 'learn', '--skill', 'broken-skill', '--pattern', 'some lesson'], {
    cwd: ROOT_DIR,
    env: { ...env, USERPROFILE: fakeHome, HOME: fakeHome },
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(learnFail.status, 1);
  assert.doesNotMatch(learnFail.stdout + learnFail.stderr, /undefinedL/);

  // AUD-261: eval-skill aggregate and audit-ui exit 1 when ok === false
  const evalFail = spawnSync(process.execPath, [cliPath, 'eval-skill', 'aggregate', path.join(fakeHome, 'missing-iter')], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(evalFail.status, 1);

  const auditUiFail = spawnSync(process.execPath, [cliPath, 'audit-ui', path.join(fakeHome, 'missing-ui-dir')], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(auditUiFail.status, 1);

  // AUD-261: combo with invalid cooldown model exits 1
  const comboFail = spawnSync(process.execPath, [cliPath, 'combo', '--cooldown', '__proto__', '--json'], {
    cwd: ROOT_DIR,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(comboFail.status, 1);

  // AUD-262: distill-pitfalls accepts --dir (workspaceRoot) and --skills-dir (targetDir)
  const skillsDir = makeTempDir('amr-w3e-skills-');
  tempDirs.push(skillsDir);
  const distillOk = spawnSync(
    process.execPath,
    [cliPath, 'distill-pitfalls', '--dir', gatesPassWs, '--skills-dir', skillsDir, '--dry-run'],
    { cwd: ROOT_DIR, env, encoding: 'utf8', timeout: 15000, windowsHide: true }
  );
  assert.equal(distillOk.status, 0, distillOk.stderr || distillOk.stdout);
  assert.match(distillOk.stdout, /EvoSkill Distill/);
});

test('AUD-174, AUD-175, AUD-176, AUD-178, AUD-179: session-handoff normalization, safe timestamps, passport guard, and clean truncation', () => {
  // AUD-179: truncateCleanly never exceeds cap even with many unclosed brackets
  const handoffText = formatHandoffForSessionStart(ROOT_DIR);
  assert.ok(handoffText.length <= 760);

  const wsLong = makeTempDir('amr-w3e-trunc-');
  tempDirs.push(wsLong);
  recordHandoffGoal('[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[', {
    workspaceRoot: wsLong,
    domain: 'general',
    conversationId: 'c1',
  });
  const longFormatted = formatHandoffForSessionStart(wsLong);
  assert.ok(longFormatted.length <= 760, `Expected <=760, got ${longFormatted.length}`);

  // AUD-178: getOrBuildProjectPassport must not write .agents/project-passport.json into real repo under NODE_TEST_CONTEXT
  const repoAgentsPassport = path.join(ROOT_DIR, '.agents', 'project-passport.json');
  const existedBefore = fs.existsSync(repoAgentsPassport);
  const realPassport = getOrBuildProjectPassport(ROOT_DIR, { createDir: true });
  assert.ok(realPassport && typeof realPassport === 'object');
  if (!existedBefore) {
    assert.equal(fs.existsSync(repoAgentsPassport), false);
  }

  // AUD-174, AUD-175, AUD-176: mirror handling with null updatedAt, Windows path normalization, and ephemeral top-level eviction
  const mirrorFile = path.join(SUITE_CACHE_DIR, 'session-handoff.json');
  const realWs1 = path.join(ROOT_DIR, 'core');
  const realWs2 = path.join(ROOT_DIR, 'scripts');
  const ephWs = makeTempDir('amr-w3e-eph-');
  tempDirs.push(ephWs);
  fs.mkdirSync(path.dirname(mirrorFile), { recursive: true });
  fs.writeFileSync(
    mirrorFile,
    JSON.stringify({
      version: 1,
      workspaceRoot: ephWs,
      updatedAt: new Date().toISOString(),
      recentGoals: ['ephemeral goal'],
      touchedFiles: [],
      workspaces: {
        [realWs1.toLowerCase().replace(/\\/g, '/')]: {
          workspaceRoot: realWs1,
          updatedAt: null,
          recentGoals: ['old goal'],
          touchedFiles: [],
        },
        [realWs2.toLowerCase().replace(/\\/g, '/')]: {
          workspaceRoot: realWs2,
          updatedAt: '2026-11-30T10:00:00.000Z',
          recentGoals: ['fresh goal'],
          touchedFiles: [],
        },
      },
    }),
    'utf8'
  );

  // Clearing non-existent ws should evict ephemeral top-level and pick fresh realWs2 (not broken by null updatedAt)
  clearSessionHandoff(path.join(SUITE_CACHE_DIR, 'nonexistent-ws'));
  const mirrorAfter = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
  assert.notEqual(mirrorAfter.workspaceRoot, ephWs);
  assert.equal(path.resolve(mirrorAfter.workspaceRoot).toLowerCase(), path.resolve(realWs2).toLowerCase());

  // AUD-175: mixed-case / backslash comparison in getSessionHandoff
  const readUpper = getSessionHandoff(realWs2.toUpperCase());
  assert.deepEqual(readUpper.recentGoals, ['fresh goal']);
});
