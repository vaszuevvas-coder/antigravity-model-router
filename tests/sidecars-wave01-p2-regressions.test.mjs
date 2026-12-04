import { closeServerSafely, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  attachSidecarSecurityMiddleware,
  isAllowedLoopbackEndpoint,
} from '../sidecars/panel/lib/panel-security.mjs';
import {
  DEFAULT_STATE,
  discoverSkills,
  loadState,
  panelRuntime,
  postRamDaemonJson,
  querySingleRamDaemon,
  sanitizeStatePatch,
  saveState,
} from '../sidecars/panel/lib/panel-state-skills.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

registerSuiteLifecycle(test);

class MiniApp {
  constructor() {
    this.apis = new Map();
    this.server = null;
  }
  page() {}
  api(route, handler, method = 'POST') {
    if (!this.apis.has(route)) this.apis.set(route, new Map());
    this.apis.get(route).set(method.toUpperCase(), handler);
  }
  run() {
    this.server = http.createServer();
    return this.server;
  }
  close() {
    return Promise.resolve();
  }
}

function withIsolatedPanelEnv(tmpDir) {
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  process.env.TUNNEL_TEST_STATE_PATH = path.join(tmpDir, 'router-state.json');
  process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, '.cache');
  return () => {
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  };
}

test('AUD-020: POST /api/knowledge/recipes propagates SQLite write failures instead of returning ok:true', async () => {
  const tmpDir = makeTempDir('amr-aud020-');
  const restoreEnv = withIsolatedPanelEnv(tmpDir);
  const prevHubMod = panelRuntime.coreKnowledgeHub;
  let app = null;
  try {
    const existingRecipes = [{ id: 'r1', fixSummary: 'kept recipe' }];
    const stats = { recipes: 1 };
    let clearResult = { ok: false, removed: 0, error: 'sqlite_busy', transient: true };
    let recordResult = { ok: false, error: 'sqlite_busy', transient: true };

    panelRuntime.coreKnowledgeHub = {
      knowledgeHub: {
        clearVictoryRecipes: () => clearResult,
        recordVictoryRecipe: () => recordResult,
        listVictoryRecipes: () => existingRecipes,
        getStats: () => stats,
      },
    };

    app = await startSidecarPanel({ SidecarAppClass: MiniApp, pluginRoot: tmpDir });
    const postRecipes = app.apis.get('/api/knowledge/recipes').get('POST');
    const authReq = {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:3000', 'x-router-panel': 'antigravity-v38' },
    };

    // clear failure -> ok: false with sqlite_busy
    const clearFailRes = await postRecipes({ action: 'clear', workspaceRoot: tmpDir }, authReq);
    assert.equal(clearFailRes.ok, false);
    assert.equal(clearFailRes.error, 'sqlite_busy');
    assert.equal(clearFailRes.transient, true);
    assert.deepEqual(clearFailRes.recipes, existingRecipes);
    assert.deepEqual(clearFailRes.stats, stats);

    // record failure -> ok: false with sqlite_busy
    const recordFailRes = await postRecipes(
      { errorExcerpt: 'TypeError: boom', fixSummary: 'guard null', workspaceRoot: tmpDir },
      authReq
    );
    assert.equal(recordFailRes.ok, false);
    assert.equal(recordFailRes.error, 'sqlite_busy');
    assert.equal(recordFailRes.transient, true);
    assert.deepEqual(recordFailRes.recipes, existingRecipes);

    // clear failure without explicit error string -> localized fallback error
    clearResult = { ok: false, removed: 0 };
    const fallbackErrRes = await postRecipes({ action: 'clear', workspaceRoot: tmpDir }, authReq);
    assert.equal(fallbackErrRes.ok, false);
    assert.ok(typeof fallbackErrRes.error === 'string' && fallbackErrRes.error.length > 0);

    // success path still returns ok: true
    clearResult = { ok: true, removed: 1 };
    const okRes = await postRecipes({ action: 'clear', workspaceRoot: tmpDir }, authReq);
    assert.equal(okRes.ok, true);
  } finally {
    panelRuntime.coreKnowledgeHub = prevHubMod;
    if (app) await app.close();
    restoreEnv();
  }
});

test('AUD-021: /api/project-graph/exchange-auth does not evict oldest valid authCode at 16-entry capacity', async () => {
  const tmpDir = makeTempDir('amr-aud021-');
  const restoreEnv = withIsolatedPanelEnv(tmpDir);
  let app = null;
  try {
    const token = 'sidecar-secret-token-aud021';
    app = await startSidecarPanel({
      SidecarAppClass: MiniApp,
      pluginRoot: tmpDir,
      expectedToken: token,
    });
    const openWindow = app.apis.get('/api/project-graph/open-window').get('POST');
    const exchangeAuth = app.apis.get('/api/project-graph/exchange-auth').get('POST');

    const authReq = {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:4123',
        host: '127.0.0.1:4123',
        'x-sidecar-token': token,
      },
    };
    const exchangeReq = {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:4123',
        host: '127.0.0.1:4123',
        'sec-fetch-site': 'same-origin',
        'x-router-panel': 'antigravity-v38',
      },
    };

    // Mint exactly MAX_GRAPH_AUTH_CODES (16) valid codes
    const codes = [];
    for (let i = 0; i < 16; i += 1) {
      const res = await openWindow({ dryRun: true, workspaceRoot: tmpDir }, authReq);
      assert.equal(res.ok, true);
      const u = new URL(res.url);
      const code = u.searchParams.get('authCode');
      assert.ok(code, `Expected authCode #${i + 1}`);
      codes.push(code);
    }

    // Exchanging the oldest valid code (#0) at capacity (size === 16) MUST succeed
    const firstExchange = await exchangeAuth({ authCode: codes[0] }, exchangeReq);
    assert.equal(firstExchange.ok, true, 'Oldest valid authCode at capacity must not be evicted before lookup');
    assert.equal(firstExchange.token, token);

    // Reusing the same code must fail (one-time use)
    const replay = await exchangeAuth({ authCode: codes[0] }, exchangeReq);
    assert.equal(replay.ok, false);

    // Mint 2 more codes (total minted after consuming #0 is 17 -> cap 16 evicts oldest remaining #1)
    const res17 = await openWindow({ dryRun: true, workspaceRoot: tmpDir }, authReq);
    const res18 = await openWindow({ dryRun: true, workspaceRoot: tmpDir }, authReq);
    assert.equal(res17.ok, true);
    assert.equal(res18.ok, true);
    const code18 = new URL(res18.url).searchParams.get('authCode');

    // #1 was evicted by capacity overflow on 18th mint, #2 and #18 remain valid
    const evictedRes = await exchangeAuth({ authCode: codes[1] }, exchangeReq);
    assert.equal(evictedRes.ok, false);
    const survivingOldest = await exchangeAuth({ authCode: codes[2] }, exchangeReq);
    assert.equal(survivingOldest.ok, true);
    assert.equal(survivingOldest.token, token);
    const newestRes = await exchangeAuth({ authCode: code18 }, exchangeReq);
    assert.equal(newestRes.ok, true);
    assert.equal(newestRes.token, token);
  } finally {
    if (app) await app.close();
    restoreEnv();
  }
});

test('AUD-022: /api/gpu install_ollama honors explicit mirrorMode:auto and preferHfMirror:false when gpuPreferHfMirror was true', async () => {
  const tmpDir = makeTempDir('amr-aud022-');
  const restoreEnv = withIsolatedPanelEnv(tmpDir);
  const prevGpuMod = panelRuntime.coreLocalGpu;
  const prevGpuMtime = panelRuntime.coreLocalGpuMtimeMs;
  let app = null;
  try {
    const localGpuPath = path.join(REPO_ROOT, 'core', 'local-gpu-engine.mjs');
    const realMtime = Number(fs.statSync(localGpuPath).mtimeMs) || 0;
    const installCalls = [];

    panelRuntime.coreLocalGpu = {
      getGpuStatusSnapshot: async () => ({
        ok: true,
        enabled: true,
        ollama: { installed: false, running: false, downloadedModels: [] },
        hardware: { totalMb: 16384 },
      }),
      startOllamaInstallJob: async (opts) => {
        installCalls.push(opts);
        return { ok: true, phase: 'starting', mirrorMode: opts.mirrorMode };
      },
    };
    panelRuntime.coreLocalGpuMtimeMs = realMtime;

    // Seed state with gpuPreferHfMirror: true
    saveState({ gpuPreferHfMirror: true });
    assert.equal(loadState().gpuPreferHfMirror, true);

    app = await startSidecarPanel({ SidecarAppClass: MiniApp, pluginRoot: tmpDir });
    const postGpu = app.apis.get('/api/gpu').get('POST');
    const authReq = {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:3000', 'x-router-panel': 'antigravity-v38' },
    };

    const installDir = path.join(tmpDir, 'ollama-bin');
    const modelsDir = path.join(tmpDir, 'ollama-models');

    // Case 1: Explicit mirrorMode:'auto' + preferHfMirror:false overrides saved gpuPreferHfMirror:true
    const res1 = await postGpu(
      {
        action: 'install_ollama',
        installDir,
        modelsDir,
        mirrorMode: 'auto',
        preferHfMirror: false,
      },
      authReq
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.state.gpuPreferHfMirror, false);
    assert.equal(installCalls.at(-1).mirrorMode, 'auto');

    // Case 2: Re-enable gpuPreferHfMirror:true, then pass ONLY preferHfMirror:false (no mirrorMode) -> resolves 'auto'
    saveState({ gpuPreferHfMirror: true });
    const res2 = await postGpu(
      {
        action: 'install_ollama',
        installDir,
        modelsDir,
        preferHfMirror: false,
      },
      authReq
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.state.gpuPreferHfMirror, false);
    assert.equal(installCalls.at(-1).mirrorMode, 'auto');

    // Case 3: gpuPreferHfMirror:true + explicit mirrorMode:'auto' (without changing preferHfMirror) -> resolves 'auto'
    saveState({ gpuPreferHfMirror: true });
    const res3 = await postGpu(
      {
        action: 'install_ollama',
        installDir,
        modelsDir,
        mirrorMode: 'auto',
      },
      authReq
    );
    assert.equal(res3.ok, true);
    assert.equal(res3.state.gpuPreferHfMirror, true);
    assert.equal(installCalls.at(-1).mirrorMode, 'auto');
  } finally {
    panelRuntime.coreLocalGpu = prevGpuMod;
    panelRuntime.coreLocalGpuMtimeMs = prevGpuMtime;
    if (app) await app.close();
    restoreEnv();
  }
});

test('AUD-107: loadState and saveState never share mutable DEFAULT_STATE.federatedWorkspaces array reference', () => {
  const tmpDir = makeTempDir('amr-aud107-');
  const restoreEnv = withIsolatedPanelEnv(tmpDir);
  try {
    // State file does not exist yet
    const loaded1 = loadState();
    assert.notEqual(loaded1.federatedWorkspaces, DEFAULT_STATE.federatedWorkspaces);
    loaded1.federatedWorkspaces.push('C:/polluted-from-load');
    assert.deepEqual(DEFAULT_STATE.federatedWorkspaces, []);

    const loaded2 = loadState();
    assert.deepEqual(loaded2.federatedWorkspaces, []);
    assert.notEqual(loaded2.federatedWorkspaces, DEFAULT_STATE.federatedWorkspaces);

    // saveState when federatedWorkspaces is absent on disk
    const saved1 = saveState({ showBadge: false });
    assert.notEqual(saved1.federatedWorkspaces, DEFAULT_STATE.federatedWorkspaces);
    saved1.federatedWorkspaces.push('C:/polluted-from-save');
    assert.deepEqual(DEFAULT_STATE.federatedWorkspaces, []);

    // Invalid non-array federatedWorkspaces on disk
    fs.writeFileSync(
      process.env.TUNNEL_TEST_STATE_PATH,
      JSON.stringify({ federatedWorkspaces: 'not-an-array', showBadge: true }),
      'utf8'
    );
    const loaded3 = loadState();
    assert.deepEqual(loaded3.federatedWorkspaces, []);
    assert.notEqual(loaded3.federatedWorkspaces, DEFAULT_STATE.federatedWorkspaces);
    loaded3.federatedWorkspaces.push('C:/polluted-invalid');
    assert.deepEqual(DEFAULT_STATE.federatedWorkspaces, []);
  } finally {
    restoreEnv();
  }
});

test('AUD-106: discoverSkills handles UTF-8 BOM JSON/SKILL.md, array config.plugins, frontmatter-only matching, and YAML block scalars', () => {
  const tmpHome = makeTempDir('amr-aud106-home-');
  const tmpWs = makeTempDir('amr-aud106-ws-');
  const prevUserProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  const prevCache = panelRuntime.discoverSkillsCache;
  try {
    // Set up fake ~/.gemini with UTF-8 BOM config.json disabling 'disabled-plugin' and enabling 'enabled-plugin'
    const cfgDir = path.join(tmpHome, '.gemini', 'config');
    const pluginsDir = path.join(cfgDir, 'plugins');
    const disabledSkillDir = path.join(pluginsDir, 'disabled-plugin', 'skills', 'hidden-skill');
    const enabledSkillDir = path.join(pluginsDir, 'enabled-plugin', 'skills', 'visible-skill');
    fs.mkdirSync(disabledSkillDir, { recursive: true });
    fs.mkdirSync(enabledSkillDir, { recursive: true });

    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      '\uFEFF' + JSON.stringify({
        plugins: {
          'disabled-plugin': { enabled: false },
          'enabled-plugin': { enabled: true },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginsDir, 'disabled-plugin', 'plugin.json'),
      '\uFEFF' + JSON.stringify({ name: 'disabled-plugin', displayName: 'Disabled Plug' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginsDir, 'enabled-plugin', 'plugin.json'),
      '\uFEFF' + JSON.stringify({ name: 'enabled-plugin', displayName: 'BOM Display Name' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(disabledSkillDir, 'SKILL.md'),
      '---\nname: hidden-skill\ndescription: Must not be listed\n---\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(enabledSkillDir, 'SKILL.md'),
      '\uFEFF---\r\nname: visible-skill\r\ndescription: >-\r\n  Folded summary line one\r\n  and line two.\r\n---\r\n# Body\r\n',
      'utf8'
    );

    // Workspace skill 1: omits frontmatter name, has body YAML example with name: fake-body-name
    const wsSkill1 = path.join(tmpWs, '.agents', 'skills', 'real-folder-skill');
    fs.mkdirSync(wsSkill1, { recursive: true });
    fs.writeFileSync(
      path.join(wsSkill1, 'SKILL.md'),
      '---\ndescription: Real frontmatter description\n---\n\n```yaml\nname: fake-body-name\ndescription: fake body desc\n```\n',
      'utf8'
    );

    // Workspace skill 2: YAML block scalar with no indented text -> must NOT leak literal '>'
    const wsSkill2 = path.join(tmpWs, '.agents', 'skills', 'empty-folded-skill');
    fs.mkdirSync(wsSkill2, { recursive: true });
    fs.writeFileSync(
      path.join(wsSkill2, 'SKILL.md'),
      '---\nname: empty-folded-skill\ndescription: >\n---\nBody text\n',
      'utf8'
    );

    process.env.USERPROFILE = tmpHome;
    process.env.HOME = tmpHome;
    panelRuntime.discoverSkillsCache = { ts: 0, ws: '', value: null };

    const skills = discoverSkills(tmpWs);
    const byId = new Map(skills.map((s) => [s.id, s]));

    assert.equal(byId.has('hidden-skill'), false, 'BOM config.json must filter out disabled plugins');
    assert.equal(byId.has('visible-skill'), true, 'Enabled plugin skill with BOM plugin.json/SKILL.md must load');
    assert.equal(byId.get('visible-skill').sourceEn, 'Plugin · BOM Display Name');
    assert.equal(byId.get('visible-skill').hintEn, 'Folded summary line one and line two.');

    assert.equal(byId.has('fake-body-name'), false, 'Markdown body name: snippet must not override skill id');
    assert.equal(byId.has('real-folder-skill'), true, 'Folder name must be used when frontmatter omits name');
    assert.equal(byId.get('real-folder-skill').hintEn, 'Real frontmatter description');

    assert.equal(byId.has('empty-folded-skill'), true);
    assert.notEqual(byId.get('empty-folded-skill').hintEn.trim(), '>');
    assert.notEqual(byId.get('empty-folded-skill').hint.trim(), '>');

    // Array config.plugins must not break plugin filtering by hiding enabled plugins
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ plugins: ['not-a-map'] }), 'utf8');
    panelRuntime.discoverSkillsCache = { ts: 0, ws: '', value: null };
    const skillsArrCfg = discoverSkills(tmpWs);
    assert.ok(skillsArrCfg.some((s) => s.id === 'visible-skill'), 'Array config.plugins must be ignored rather than hiding all plugins');
  } finally {
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    panelRuntime.discoverSkillsCache = prevCache;
  }
});

test('AUD-105: querySingleRamDaemon and postRamDaemonJson enforce hard wall-clock deadlines, clamp bad timeoutMs, and settle on premature close', async () => {
  // 1. Slow-trickle server: sends 1 byte every 80ms (beats socket inactivity timeout!)
  const trickleIntervals = new Set();
  const trickleServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{');
    const iv = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(iv);
        trickleIntervals.delete(iv);
        return;
      }
      try {
        res.write(' ');
      } catch {
        clearInterval(iv);
        trickleIntervals.delete(iv);
      }
    }, 60);
    iv.unref?.();
    trickleIntervals.add(iv);
    req.on('close', () => {
      clearInterval(iv);
      trickleIntervals.delete(iv);
    });
  });

  // 2. Premature-close server: sends headers + partial body then destroys socket abruptly
  const abruptServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
    res.write('{"partial":');
    setTimeout(() => {
      try {
        res.socket?.destroy();
      } catch {}
    }, 20);
  });

  // 3. Stalled server (never responds) for multi-candidate shared deadline & <=0 timeoutMs tests
  const stalledSockets = new Set();
  const stalledServer = http.createServer((req) => {
    stalledSockets.add(req.socket);
    req.socket.on('close', () => stalledSockets.delete(req.socket));
  });

  await new Promise((r) => trickleServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => abruptServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => stalledServer.listen(0, '127.0.0.1', r));

  try {
    const tricklePort = trickleServer.address().port;
    const abruptPort = abruptServer.address().port;
    const stalledPort = stalledServer.address().port;

    // 1a. postRamDaemonJson hard wall-clock timeout beats slow trickle
    const t0 = Date.now();
    const tricklePost = await postRamDaemonJson(
      '/slow',
      {},
      220,
      {
        stopOnResponse: true,
        candidates: [{ port: tricklePort, token: 'tok', pid: process.pid }],
      }
    );
    const tricklePostMs = Date.now() - t0;
    assert.equal(tricklePost.ok, false);
    assert.equal(tricklePost.timedOut, true);
    assert.ok(tricklePostMs < 1500, `Expected hard wall-clock cutoff, took ${tricklePostMs}ms`);

    // 1b. querySingleRamDaemon hard wall-clock timeout beats slow trickle
    const t1 = Date.now();
    const trickleHealth = await querySingleRamDaemon({ port: tricklePort, token: 'tok', pid: process.pid }, 200);
    const trickleHealthMs = Date.now() - t1;
    assert.equal(trickleHealth, null);
    assert.ok(trickleHealthMs < 1500, `Expected querySingleRamDaemon hard cutoff, took ${trickleHealthMs}ms`);

    // 2. Premature close settles promptly as null (never hangs)
    const t2 = Date.now();
    const abruptPost = await postRamDaemonJson('/abrupt', {}, 2000, {
      candidates: [{ port: abruptPort, token: 'tok', pid: process.pid }],
    });
    const abruptHealth = await querySingleRamDaemon({ port: abruptPort, token: 'tok', pid: process.pid }, 2000);
    assert.equal(abruptPost, null);
    assert.equal(abruptHealth, null);
    assert.ok(Date.now() - t2 < 1200, 'Premature socket close must settle immediately');

    // 3. timeoutMs <= 0 clamps to positive floor (50ms) and does not hang indefinitely
    const t3 = Date.now();
    const zeroRes = await postRamDaemonJson('/stalled', {}, 0, {
      stopOnResponse: true,
      candidates: [{ port: stalledPort, token: 'tok', pid: process.pid }],
    });
    const negRes = await postRamDaemonJson('/stalled', {}, -100, {
      stopOnResponse: true,
      candidates: [{ port: stalledPort, token: 'tok', pid: process.pid }],
    });
    assert.equal(zeroRes.timedOut, true);
    assert.equal(negRes.timedOut, true);
    assert.ok(Date.now() - t3 < 1200, 'Zero/negative timeoutMs must clamp to positive finite floor');

    // 4. Shared wall-clock deadline across 3 stalled candidates does not multiply budget by N
    const t4 = Date.now();
    const multiRes = await postRamDaemonJson('/stalled', {}, 200, {
      candidates: [
        { port: stalledPort, token: 'tok-1', pid: process.pid },
        { port: stalledPort, token: 'tok-2', pid: process.pid },
        { port: stalledPort, token: 'tok-3', pid: process.pid },
      ],
    });
    const multiMs = Date.now() - t4;
    assert.equal(multiRes, null);
    assert.ok(multiMs < 520, `Shared deadline across 3 candidates must stay near 200ms budget, took ${multiMs}ms`);
  } finally {
    for (const iv of trickleIntervals) clearInterval(iv);
    for (const sock of stalledSockets) {
      try {
        sock.destroy();
      } catch {}
    }
    await closeServerSafely(trickleServer);
    await closeServerSafely(abruptServer);
    await closeServerSafely(stalledServer);
  }
});

test('AUD-321: isAllowedLoopbackEndpoint rejects embedded/trailing CR, LF, TAB, and control characters', () => {
  assert.equal(isAllowedLoopbackEndpoint('http://127.0.0.1:11434'), true);
  assert.equal(isAllowedLoopbackEndpoint('  http://localhost:11434  '), true);
  assert.equal(isAllowedLoopbackEndpoint('http://[::1]:11434'), true);

  for (const bad of [
    'http://127.0.0.1:\r\n11434',
    'http://127.0.0.1:\n11434',
    'http://127.0.0.1:\t11434',
    'http://127.0.0.1:11434\x07',
    'http://127.0.0.1:11434\x7f',
    'http://127.0.0.1:11434\0',
  ]) {
    assert.equal(isAllowedLoopbackEndpoint(bad), false, `Expected rejection for ${JSON.stringify(bad)}`);
    const patched = sanitizeStatePatch({ gpuEndpoint: bad });
    assert.equal('gpuEndpoint' in patched, false, `sanitizeStatePatch must drop ${JSON.stringify(bad)}`);
  }
  assert.equal(isAllowedLoopbackEndpoint('http://127.0.0.1:11434\r\n'), false);
  const trimmedPatch = sanitizeStatePatch({ gpuEndpoint: 'http://127.0.0.1:11434\r\n' });
  assert.equal(trimmedPatch.gpuEndpoint, 'http://127.0.0.1:11434', 'Trimmed endpoint must never retain CR/LF');
});

test('AUD-320: attachSidecarSecurityMiddleware blocks nested __proto__/constructor/prototype payloads at every depth', async () => {
  const token = 'test-sec-token-aud320';
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: body }));
    });
  });
  attachSidecarSecurityMiddleware(server, { expectedToken: token });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  try {
    const port = server.address().port;
    const sendPost = (rawBody) =>
      new Promise((resolveReq, rejectReq) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/test',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(rawBody),
              Origin: `http://127.0.0.1:${port}`,
              'X-Sidecar-Token': token,
            },
          },
          (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (c) => {
              raw += c;
            });
            res.on('end', () => resolveReq({ status: res.statusCode, body: raw }));
          }
        );
        req.on('error', rejectReq);
        req.end(rawBody);
      });

    for (const malicious of [
      '{"__proto__":{"polluted":1}}',
      '{"meta":{"__proto__":{"polluted":1}}}',
      '{"items":[{"deep":{"constructor":{"prototype":{"x":1}}}}]}',
      '{"items":[{"prototype":{"x":1}}]}',
    ]) {
      const res = await sendPost(malicious);
      assert.equal(res.status, 400, `Expected 400 for payload ${malicious}, got ${res.status}`);
    }

    // Legitimate payload containing those tokens as STRING VALUES (not object keys) must still pass
    const legit = JSON.stringify({
      message: 'fix __proto__ and constructor prototype checks',
      items: ['__proto__', 'constructor', { note: 'safe' }],
    });
    const okRes = await sendPost(legit);
    assert.equal(okRes.status, 200);
  } finally {
    await closeServerSafely(server);
  }
});
