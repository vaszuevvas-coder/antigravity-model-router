import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dispatchChatMessageFromSidecar } from '../sidecars/panel/lib/panel-composer-engine.mjs';
import {
  isSafeCreatableFolderPath,
  isValidWorkspaceDir,
  validateRequestOrigin,
} from '../sidecars/panel/lib/panel-security.mjs';
import {
  fetchSentinelPanelStatus,
  invalidateSentinelPanelCache,
  sentinelPanelCache,
  writeSentinelPanelCache,
} from '../sidecars/panel/lib/panel-sentinel-adapter.mjs';
import {
  DEFAULT_STATE,
  detectProjectProfile,
  discoverSkills,
  getRuntimeHardwareCeilings,
  getTaskProgressMod,
  loadState,
  panelRuntime,
  saveState,
} from '../sidecars/panel/lib/panel-state-skills.mjs';

function makeTmpDir(prefix = 'amr-w3f-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('3F.1 AUD-430: dispatchChatMessageFromSidecar preserves ABORTED during new-conversation', async () => {
  const ac = new AbortController();
  const res = await dispatchChatMessageFromSidecar({
    message: 'hello world',
    uiLang: 'en',
    signal: ac.signal,
    allowNewConversation: true,
    execAgentApiFn: async (args) => {
      assert.equal(args[0], 'new-conversation');
      ac.abort();
      return { ok: false, aborted: true, error: 'timed out' };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.aborted, true);
  assert.equal(res.code, 'ABORTED');
});

test('3F.1 AUD-185: folder path validators allow valid prototype/constructor segments while keeping traversal/UNC blocked', () => {
  const tmp = makeTmpDir('amr-w3f-proto-');
  try {
    const protoDir = path.join(tmp, 'prototype');
    const ctorDir = path.join(tmp, 'constructor');
    fs.mkdirSync(protoDir, { recursive: true });
    fs.mkdirSync(ctorDir, { recursive: true });

    assert.equal(isSafeCreatableFolderPath(protoDir), true);
    assert.equal(isSafeCreatableFolderPath(ctorDir), true);
    assert.equal(isValidWorkspaceDir(protoDir), true);
    assert.equal(isValidWorkspaceDir(ctorDir), true);

    assert.equal(isSafeCreatableFolderPath(`${tmp}/../escape`), false);
    assert.equal(isSafeCreatableFolderPath('\\\\evil-host\\share'), false);
    assert.equal(isSafeCreatableFolderPath('C:relative'), false);
    assert.equal(isValidWorkspaceDir('\\\\evil-host\\share'), false);
    assert.equal(isValidWorkspaceDir('C:relative'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3F.1 AUD-184: validateRequestOrigin rejects empty and non-read unknown methods without fail-open', () => {
  const opts = { expectedToken: 'secret-token-123', enforceGetOrigin: false };
  // Empty method must fail closed
  assert.equal(validateRequestOrigin({ method: '', headers: {} }, opts), false);
  assert.equal(validateRequestOrigin({ method: undefined, headers: {} }, opts), false);
  // Unknown non-read method without token/panel header must fail closed
  assert.equal(validateRequestOrigin({ method: 'TRACE', headers: {} }, opts), false);
  assert.equal(validateRequestOrigin({ method: 'MKCOL', headers: { origin: 'http://127.0.0.1:4123', host: '127.0.0.1:4123' } }, opts), false);
  // Standard GET with enforceGetOrigin:false still allowed
  assert.equal(validateRequestOrigin({ method: 'GET', headers: {} }, opts), true);
  // Unknown method with valid token + loopback origin succeeds as mutating
  assert.equal(
    validateRequestOrigin(
      {
        method: 'MKCOL',
        headers: {
          'x-sidecar-token': 'secret-token-123',
          origin: 'http://127.0.0.1:4123',
          host: '127.0.0.1:4123',
        },
      },
      opts
    ),
    true
  );
});

test('3F.1 AUD-415: sentinelPanelCache normalizes Windows case and slashes across write and fetch', async () => {
  invalidateSentinelPanelCache();
  try {
    const rawWinPath = process.platform === 'win32' ? 'C:\\Users\\Dev\\MyRepo\\' : '/tmp/my-repo/';
    const altPath = process.platform === 'win32' ? 'c:/users/dev/myrepo' : '/tmp/my-repo';
    const snap = { ok: true, enabled: true, state: 'idle', marker: 'cached-w3f' };
    writeSentinelPanelCache(rawWinPath, { sentinelEnabled: true, sentinelShadowTests: false }, snap);
    assert.equal(sentinelPanelCache.wsKey.endsWith('/'), false);
    const got = await fetchSentinelPanelStatus(altPath, { sentinelEnabled: true, sentinelShadowTests: false });
    assert.equal(got.marker, 'cached-w3f');
  } finally {
    invalidateSentinelPanelCache();
  }
});

test('3F.1 AUD-622: getRuntimeHardwareCeilings merges partial overrides and guarantees finite positive bounds', () => {
  const merged = getRuntimeHardwareCeilings({ maxVramMb: 8192 });
  assert.equal(merged.maxVramMb, 8192);
  assert.ok(Number.isFinite(merged.maxRamBudgetMb) && merged.maxRamBudgetMb > 0);
  assert.ok(Number.isFinite(merged.maxCpuThreads) && merged.maxCpuThreads > 0);

  const bad = getRuntimeHardwareCeilings({ maxRamBudgetMb: Number.NaN, maxVramMb: -10, maxCpuThreads: null });
  assert.ok(Number.isFinite(bad.maxRamBudgetMb) && bad.maxRamBudgetMb > 0);
  assert.ok(Number.isFinite(bad.maxVramMb) && bad.maxVramMb > 0);
  assert.ok(Number.isFinite(bad.maxCpuThreads) && bad.maxCpuThreads > 0);
});

test('3F.1 AUD-068: getTaskProgressMod updates coreTaskProgressMtime only after successful load', async () => {
  const prevMod = panelRuntime.coreTaskProgress;
  const prevMtime = panelRuntime.coreTaskProgressMtime;
  try {
    panelRuntime.coreTaskProgress = null;
    panelRuntime.coreTaskProgressMtime = 0;
    const [m1, m2] = await Promise.all([getTaskProgressMod(), getTaskProgressMod()]);
    assert.equal(typeof m1?.getTaskProgressSnapshot, 'function');
    assert.equal(m1, m2);
    assert.ok(panelRuntime.coreTaskProgressMtime > 0);
  } finally {
    panelRuntime.coreTaskProgress = prevMod;
    panelRuntime.coreTaskProgressMtime = prevMtime;
  }
});

test('3F.1 AUD-623 & AUD-070: loadState/saveState reject JSON arrays, sanitize disk fields, and migrate legacy panelTheme', () => {
  const tmp = makeTmpDir('amr-w3f-state-');
  const stateFile = path.join(tmp, 'router-state.json');
  const prevEnv = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = stateFile;
  try {
    // Array JSON on disk must not pollute merged state with numeric keys
    fs.writeFileSync(stateFile, JSON.stringify(['bad', 'array']), 'utf8');
    const fromArray = loadState();
    assert.equal(Object.hasOwn(fromArray, '0'), false);
    assert.equal(fromArray.gpuEndpoint, DEFAULT_STATE.gpuEndpoint);

    // Corrupted/malformed fields + legacy theme on disk must be sanitized on load and migrated on unrelated save
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        panelTheme: 'amber_hive',
        gpuEndpoint: 'https://evil.example.com/v1',
        compactionTokenThreshold: 99999999,
        gpuContextTokens: 100,
        strategy: 'bogus_strategy',
        hookProfile: 'bogus_profile',
        securityMode: 'bogus_mode',
        federatedWorkspaces: 'not-an-array',
        rogueKey: 'injected',
        onboardingCompleted: true,
      }),
      'utf8'
    );
    const loaded = loadState();
    assert.equal(loaded.gpuEndpoint, DEFAULT_STATE.gpuEndpoint);
    assert.equal(loaded.compactionTokenThreshold, 500000);
    assert.equal(loaded.gpuContextTokens, 2048);
    assert.equal(loaded.strategy, DEFAULT_STATE.strategy);
    assert.equal(loaded.hookProfile, DEFAULT_STATE.hookProfile);
    assert.equal(loaded.securityMode, DEFAULT_STATE.securityMode);
    assert.deepEqual(loaded.federatedWorkspaces, []);
    assert.equal(Object.hasOwn(loaded, 'rogueKey'), false);
    assert.equal(loaded.panelTheme, 'glass_teal');

    // Unrelated saveState must migrate legacy panelTheme and drop rogue/invalid disk fields
    const saved = saveState({ showBadge: false });
    assert.equal(saved.showBadge, false);
    assert.equal(saved.panelTheme, 'glass_teal');
    assert.equal(saved.gpuEndpoint, DEFAULT_STATE.gpuEndpoint);
    assert.equal(Object.hasOwn(saved, 'rogueKey'), false);
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(persisted.panelTheme, 'glass_teal');
    assert.equal(persisted.gpuEndpoint, DEFAULT_STATE.gpuEndpoint);
  } finally {
    if (prevEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3F.1 AUD-071, AUD-620, AUD-069 & AUD-621: normalized cache keys, symlink skills, and Object.hasOwn prototype guard', () => {
  const tmp = makeTmpDir('amr-w3f-skills-');
  const prevCache = panelRuntime.discoverSkillsCache;
  try {
    // Project profile Windows case normalization + bounded cache
    fs.writeFileSync(path.join(tmp, 'index.html'), '<html></html>', 'utf8');
    const p1 = detectProjectProfile(tmp);
    const altTmp = process.platform === 'win32' ? tmp.toUpperCase() : tmp;
    const p2 = detectProjectProfile(altTmp);
    assert.equal(p1, p2, 'Same workspace with different Windows casing should hit projectProfileCache');

    // Symlink/junction skill dir + blocked prototype name skill dir
    const skillsRoot = path.join(tmp, '.agents', 'skills');
    const targetSkillDir = path.join(tmp, 'external-linked-skill');
    const protoSkillDir = path.join(skillsRoot, 'toString');
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.mkdirSync(targetSkillDir, { recursive: true });
    fs.mkdirSync(protoSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetSkillDir, 'SKILL.md'),
      '---\nname: linked-w3f-skill\ndescription: Linked skill via junction\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(protoSkillDir, 'SKILL.md'),
      '---\nname: toString\ndescription: Prototype key skill\n---\n',
      'utf8'
    );
    const linkPath = path.join(skillsRoot, 'linked-w3f-skill');
    fs.symlinkSync(targetSkillDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

    panelRuntime.discoverSkillsCache = { ts: 0, ws: '', value: null };
    const found = discoverSkills(tmp);
    assert.ok(found.some((s) => s.id === 'linked-w3f-skill'), 'Symlink/junction skill directory must be discovered');
    assert.equal(found.some((s) => s.id === 'toString'), false, 'Prototype-key skill directory must be skipped');

    // Case-insensitive cache hit for discoverSkills on Windows
    const foundCached = discoverSkills(altTmp);
    assert.equal(foundCached, found);
  } finally {
    panelRuntime.discoverSkillsCache = prevCache;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
