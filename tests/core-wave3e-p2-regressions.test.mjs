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
import {
  importSkillFromSource,
  installQuarantinedSkill,
  searchSkillsCatalog,
} from '../core/skill-registry-bridge.mjs';
import {
  promoteInstinctToSkill,
  resetSkillCrystallizerState,
} from '../core/skill-crystallizer.mjs';
import {
  listOpenSpecDeltas,
  listReusableBlocks,
  readOpenSpecDelta,
  saveReusableBlock,
  upsertOpenSpecDelta,
} from '../core/reusable-blocks-specs.mjs';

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

// ============================================================================
// Subgroup 3E.2 — skill-registry-bridge, skill-crystallizer, reusable-blocks-specs
// ============================================================================

test('AUD-266, AUD-267, AUD-268, AUD-269: skill-registry-bridge bounds, ADS/path sanitization, EISDIR & quarantine cleanup, fetch errors', async () => {
  const tmpWs = makeTempDir('amr-w3e-srb-');
  const skillsTarget = path.join(tmpWs, 'skills-out');
  const cacheDir = path.join(tmpWs, 'cache');
  tempDirs.push(tmpWs);

  // AUD-269: empty skillsRoot falls back to DEFAULT_SKILLS_ROOT, limit clamped 1..50, timeoutMs clamped
  const searchRes = await searchSkillsCatalog({
    query: 'skill',
    workspaceRoot: tmpWs,
    skillsRoot: '   ',
    includeRemote: false,
    limit: 999,
    timeoutMs: 10,
  });
  assert.equal(searchRes.ok, true);
  assert.ok(searchRes.localMatches.length <= 50);

  // AUD-269: 119 extra files + empty subdir must NOT trigger off-by-one maxFilesExceeded
  const srcSkillDir = path.join(tmpWs, 'src-119');
  fs.mkdirSync(path.join(srcSkillDir, 'references', 'empty-sub'), { recursive: true });
  fs.writeFileSync(
    path.join(srcSkillDir, 'SKILL.md'),
    '---\nname: exact-limit-skill\ndescription: Helps verify exact quarantine file limit checks without off-by-one errors in local skill imports.\n---\n\n# Exact Limit Skill\n\n## When to use\nUse when verifying quarantine file count limits.\n\n## Workflow\n1. Run check.\n',
    'utf8'
  );
  for (let i = 0; i < 119; i++) {
    fs.writeFileSync(path.join(srcSkillDir, 'references', `ref-${i}.md`), `Ref ${i}\n`, 'utf8');
  }
  const exactRes = await importSkillFromSource({
    source: srcSkillDir,
    slug: 'exact-limit-skill',
    targetSkillsDir: skillsTarget,
    existingSkillsRoot: skillsTarget,
    cacheDir,
    dryRun: true,
    force: true,
    lang: 'en',
  });
  assert.notEqual(exactRes.error, 'skill_package_limits_exceeded');

  // AUD-268: Windows NTFS ADS `::$DATA` and reserved names rejected during staging
  const adsRes = installQuarantinedSkill({
    slug: 'ads-check-skill',
    skillMarkdown: '---\nname: ads-check-skill\ndescription: Checks NTFS ADS sanitization and root containment in skill-registry-bridge.\n---\n\n# ADS Check\n\n## When to use\nUse in tests.\n',
    extraFiles: {
      'references/evil.txt::$DATA': 'ads payload',
      'references/CON.txt': 'reserved name',
      'references/safe.md': 'safe content',
    },
    targetSkillsDir: skillsTarget,
    existingSkillsRoot: skillsTarget,
    cacheDir,
    force: true,
    lang: 'en',
  });
  assert.equal(adsRes.ok, true);
  assert.equal(fs.existsSync(path.join(skillsTarget, 'ads-check-skill', 'references', 'safe.md')), true);
  assert.equal(fs.existsSync(path.join(skillsTarget, 'ads-check-skill', 'references', 'CON.txt')), false);

  // AUD-267: SKILL.md as directory must return structured error (not EISDIR) and clean quarantineDir
  const qDirEisdir = path.join(tmpWs, 'skill-quarantine', 'q-eisdir', 'demo');
  fs.mkdirSync(path.join(qDirEisdir, 'SKILL.md'), { recursive: true });
  const eisdirRes = installQuarantinedSkill({
    quarantineDir: qDirEisdir,
    slug: 'eisdir-skill',
    targetSkillsDir: skillsTarget,
    existingSkillsRoot: skillsTarget,
    cacheDir,
    lang: 'en',
  });
  assert.equal(eisdirRes.ok, false);
  assert.equal(eisdirRes.error, 'skill_md_not_a_file');
  assert.equal(fs.existsSync(qDirEisdir), false);

  // AUD-266: network/timeout error -> remote_fetch_failed + offlineFallback:true; 404 -> remote_skill_not_found; oversized stream -> skill_file_oversized
  const netFail = await importSkillFromSource({
    source: 'owner/repo',
    slug: 'net-fail-skill',
    targetSkillsDir: skillsTarget,
    cacheDir,
    fetchImpl: async () => {
      throw new Error('connect ETIMEDOUT');
    },
  });
  assert.equal(netFail.ok, false);
  assert.equal(netFail.error, 'remote_fetch_failed');
  assert.equal(netFail.offlineFallback, true);

  const notFound = await importSkillFromSource({
    source: 'owner/repo',
    slug: 'missing-skill',
    targetSkillsDir: skillsTarget,
    cacheDir,
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.error, 'remote_skill_not_found');

  const oversizedStream = await importSkillFromSource({
    source: 'owner/repo',
    slug: 'huge-skill',
    targetSkillsDir: skillsTarget,
    cacheDir,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(600 * 1024));
          controller.close();
        },
      }),
    }),
  });
  assert.equal(oversizedStream.ok, false);
  assert.equal(oversizedStream.error, 'skill_file_oversized');
});

test('AUD-316, AUD-317: skill-crystallizer checks markInstinctPromoted result and atomically resets state', () => {
  const tmpWs = makeTempDir('amr-w3e-crys-');
  const skillsDir = path.join(tmpWs, 'skills');
  tempDirs.push(tmpWs);

  // AUD-317: markInstinctPromoted failure must propagate ok:false
  const fakeHub = {
    getInstinctById: () => ({ id: 'inst-1', pattern: 'Always verify lock return codes', category: 'invariant' }),
    markInstinctPromoted: () => ({ ok: false, error: 'sqlite_busy' }),
  };
  const promRes = promoteInstinctToSkill({
    instinctId: 'inst-1',
    workspaceRoot: tmpWs,
    skillSlug: 'promote-fail-test',
    targetDir: skillsDir,
    hub: fakeHub,
  });
  assert.equal(promRes.ok, false);
  assert.equal(promRes.error, 'sqlite_busy');

  // AUD-316: resetSkillCrystallizerState resets atomically under SUITE_CACHE_DIR
  const resetState = resetSkillCrystallizerState();
  assert.equal(resetState.totalCrystallized, 0);
  const crysFile = path.join(SUITE_CACHE_DIR, 'skill-crystallizer.json');
  assert.equal(fs.existsSync(crysFile), true);
});

test('AUD-254, AUD-255, AUD-256, AUD-257: reusable-blocks-specs read-only dir creation, workspace cap, tags/trim, and atomic write', () => {
  const baseCache = makeTempDir('amr-w3e-rbs-');
  const wsFresh = makeTempDir('amr-w3e-rbs-ws-');
  tempDirs.push(baseCache, wsFresh);

  // AUD-254: read-only calls must NOT create .cache/specs/<hash> or reusable-blocks.json
  assert.deepEqual(listReusableBlocks({ workspaceRoot: wsFresh, cacheDir: baseCache }), []);
  assert.deepEqual(listOpenSpecDeltas({ workspaceRoot: wsFresh, cacheDir: baseCache }), []);
  assert.deepEqual(readOpenSpecDelta({ workspaceRoot: wsFresh, slug: 'missing', cacheDir: baseCache }), {
    ok: false,
    error: 'spec_not_found',
  });
  assert.equal(fs.existsSync(path.join(baseCache, 'specs')), false);
  assert.equal(fs.existsSync(path.join(baseCache, 'reusable-blocks.json')), false);

  // AUD-255: workspaces map is capped at 32 buckets
  for (let i = 0; i < 40; i++) {
    const wsI = path.join(baseCache, `ws-${i}`);
    const saved = saveReusableBlock({
      workspaceRoot: wsI,
      name: `blk-${i}`,
      command: `echo ${i}`,
      cacheDir: baseCache,
      nowMs: 1_700_000_000_000 + i * 1000,
    });
    assert.equal(saved.ok, true);
  }
  const blocksDoc = JSON.parse(fs.readFileSync(path.join(baseCache, 'reusable-blocks.json'), 'utf8'));
  assert.ok(Object.keys(blocksDoc.workspaces).length <= 32);

  // AUD-257: listReusableBlocks survives non-array tags and handles single-char query fallback
  const wsTags = path.join(baseCache, 'ws-39');
  const wsHash39 = Object.keys(blocksDoc.workspaces).find((h) => blocksDoc.workspaces[h]['blk-39']);
  assert.ok(wsHash39);
  blocksDoc.workspaces[wsHash39]['blk-39'].tags = 'not-an-array';
  fs.writeFileSync(path.join(baseCache, 'reusable-blocks.json'), JSON.stringify(blocksDoc), 'utf8');
  const foundShort = listReusableBlocks({ workspaceRoot: wsTags, query: '3', cacheDir: baseCache });
  assert.equal(foundShort.length, 1);

  // AUD-256 & AUD-257: upsertOpenSpecDelta trims whitespace slug/title, validates invalid nowMs, and writes atomically
  const specRes = upsertOpenSpecDelta({
    workspaceRoot: wsFresh,
    slug: '   ',
    title: '  My Feature Spec  ',
    content: '# Spec body',
    cacheDir: baseCache,
    nowMs: Number.NaN,
  });
  assert.equal(specRes.ok, true);
  assert.equal(specRes.spec.slug, 'my-feature-spec');
  assert.equal(specRes.spec.title, 'My Feature Spec');
  const readBack = readOpenSpecDelta({ workspaceRoot: wsFresh, slug: 'my-feature-spec', cacheDir: baseCache });
  assert.equal(readBack.ok, true);
  assert.match(readBack.content, /# Spec body/);
});
