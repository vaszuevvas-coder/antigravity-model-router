import './helpers/router-test-env.mjs';
import { readPanelServerBundle } from './helpers/source-bundle.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';

import { resolveTunnelCacheDir } from '../core/cache-dir.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';
import { panelRuntime } from '../sidecars/panel/lib/panel-state-skills.mjs';
import {
  safeGetRamCacheStatus,
  resolveActiveWorkspaceForPanel,
  primeGuardPulseShieldCache,
  safeGetGuardPulse,
  invalidateGuardPulseCache,
} from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Mirrors real sidecar_sdk/index.mjs: invokes handler(data) with 1 arg only,
 * relying on server.mjs AsyncLocalStorage requestContextStorage + resolveReq(req).
 */
function createSdkSingleArgSidecarAppClass() {
  return class SdkSingleArgSidecarApp {
    constructor() {
      this._pages = new Map();
      this._apis = new Map();
      this._server = null;
    }
    page(p, handler) { this._pages.set(p, handler); }
    api(p, handler, method = 'POST') {
      if (!this._apis.has(p)) this._apis.set(p, new Map());
      this._apis.get(p).set(method.toUpperCase(), handler);
    }
    get port() { return this._server?.address()?.port || 0; }
    run() {
      const server = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (this._apis.has(u.pathname)) {
          const handler = this._apis.get(u.pathname).get(req.method);
          if (!handler) {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
            return;
          }
          let body = '';
          req.on('data', (c) => { body += c; });
          req.on('end', async () => {
            try {
              const data = {};
              for (const [k, v] of u.searchParams.entries()) data[k] = v;
              if (body) Object.assign(data, JSON.parse(body));
              // Explicitly 1-arg call like real sidecar_sdk
              const result = await handler(data);
              if (res.writableEnded || res.destroyed) return;
              const code = typeof result?.status === 'number' ? result.status : 200;
              res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
            } catch (err) {
              if (res.writableEnded || res.destroyed) return;
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal Error' }));
            }
          });
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });
      this._server = server;
      return new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(server)));
    }
    close() {
      const srv = this._server;
      this._server = null;
      if (!srv) return Promise.resolve();
      if (typeof srv.closeAllConnections === 'function') {
        try { srv.closeAllConnections(); } catch {}
      }
      return new Promise((resolveClose) => srv.close(() => resolveClose()));
    }
  };
}

async function reqJson(baseUrl, pathname, method = 'GET', body = null, headers = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Origin: baseUrl,
      'x-router-panel': 'antigravity-v38',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

test('HIGH-37: safeGetRamCacheStatus does not overwrite corrupted ram-daemon.json with "null"', async () => {
  const cacheDir = resolveTunnelCacheDir(ROOT_DIR);
  fs.mkdirSync(cacheDir, { recursive: true });
  const daemonFile = path.join(cacheDir, 'ram-daemon.json');
  const hadPrev = fs.existsSync(daemonFile);
  const prevRaw = hadPrev ? fs.readFileSync(daemonFile, 'utf8') : null;
  const brokenPayload = '{"broken":';
  try {
    fs.writeFileSync(daemonFile, brokenPayload, 'utf8');
    const snap = await safeGetRamCacheStatus({ ramCacheEnabled: true });
    assert.equal(snap.active, false);
    const afterRaw = fs.readFileSync(daemonFile, 'utf8');
    assert.equal(afterRaw, brokenPayload, 'corrupted ram-daemon.json must NOT be overwritten with "null"');
  } finally {
    if (hadPrev && prevRaw !== null) {
      fs.writeFileSync(daemonFile, prevRaw, 'utf8');
    } else {
      try { fs.rmSync(daemonFile, { force: true }); } catch {}
    }
  }
});

test('HIGH-38: /api/autocomplete resolves req via AsyncLocalStorage and aborts on client disconnect', async () => {
  const serverSrc = readPanelServerBundle(ROOT_DIR);
  const autoIdx = serverSrc.indexOf("app.api('/api/autocomplete'");
  assert.ok(autoIdx > 0);
  const autoSnippet = serverSrc.slice(autoIdx, autoIdx + 4800);
  assert.match(autoSnippet, /req = resolveReq\(req\);/, '/api/autocomplete must call resolveReq(req)');
  assert.doesNotMatch(autoSnippet, /req\?\.res\?\.writableEnded/, 'invalid IncomingMessage.res.writableEnded check must be removed');
  assert.match(autoSnippet, /req\?\.aborted \|\| \(req\?\.destroyed && !req\?\.complete\) \|\| req\?\.socket\?\.destroyed/);

  // Live 1-arg SidecarApp test: verify handler authorizes via AsyncLocalStorage req and honors pre-aborted/live socket disconnect
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-w4-auto-'));
  const statePath = path.join(tmpDir, 'router-state.json');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'ru', gpuEnabled: false }), 'utf8');
  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const prevGpuMod = panelRuntime.coreLocalGpu;
  const prevGpuMtime = panelRuntime.coreLocalGpuMtimeMs;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  const SdkApp = createSdkSingleArgSidecarAppClass();
  const handle = await startSidecarPanel({
    SidecarAppClass: SdkApp,
    expectedToken: '',
  });
  try {
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    // Valid origin passed only via HTTP req (1-arg handler relies on AsyncLocalStorage)
    const okRes = await reqJson(baseUrl, '/api/autocomplete', 'POST', {
      mode: 'fast',
      stage: 'fast',
      seq: 7,
      draft: 'test',
      rootDir: wsDir,
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.ok, true);

    // AUD-016: Real HTTP POST with stage:'gpu' and gpuEnabled:true must NOT falsely abort after body autoDestroy
    fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'ru', gpuEnabled: true }), 'utf8');
    const gpuEnginePath = path.join(ROOT_DIR, 'core/local-gpu-engine.mjs');
    panelRuntime.coreLocalGpuMtimeMs = fs.existsSync(gpuEnginePath) ? Number(fs.statSync(gpuEnginePath).mtimeMs) || 0 : 0;
    panelRuntime.coreLocalGpu = {
      getGpuStatusSnapshot: async () => ({ ok: true, available: true }),
      generatePromptContinuation: async () => ({
        ok: true,
        continuation: ' продолжение',
        model: 'mock-gpu',
        latencyMs: 3,
      }),
    };
    const gpuStageRes = await reqJson(baseUrl, '/api/autocomplete', 'POST', {
      mode: 'suggest',
      stage: 'gpu',
      seq: 9,
      draft: 'проверка',
      rootDir: wsDir,
    });
    assert.equal(gpuStageRes.status, 200);
    assert.equal(gpuStageRes.data.ok, true);
    assert.notEqual(gpuStageRes.data.aborted, true, 'Real HTTP GPU autocomplete must not return aborted:true');
    assert.equal(gpuStageRes.data.source, 'gpu');
    assert.equal(gpuStageRes.data.continuation, ' продолжение');

    // Invalid foreign Origin must be rejected even under 1-arg SidecarApp
    const badRes = await reqJson(
      baseUrl,
      '/api/autocomplete',
      'POST',
      { mode: 'fast', stage: 'fast', seq: 8, draft: 'test', rootDir: wsDir },
      { Origin: 'https://evil.example.com' }
    );
    assert.equal(badRes.status, 403);
    assert.equal(badRes.data.ok, false);
  } finally {
    panelRuntime.coreLocalGpu = prevGpuMod;
    panelRuntime.coreLocalGpuMtimeMs = prevGpuMtime;
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    await handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MED-05: UNC/drive-relative paths rejected before existsSync/statSync in federation & workspace resolver', async () => {
  const collectorsSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars/panel/lib/panel-telemetry-collectors.mjs'), 'utf8');
  const evalIdx = collectorsSrc.indexOf('const evaluateCandidate = (rawPath) =>');
  assert.ok(evalIdx > 0);
  const evalSnippet = collectorsSrc.slice(evalIdx, evalIdx + 650);
  assert.match(evalSnippet, /!isValidWorkspaceDir\(trimmed\)/);
  assert.doesNotMatch(evalSnippet, /!existsSync\(trimmed\)[\s\S]*!isValidWorkspaceDir\(trimmed\)/, 'isValidWorkspaceDir must run before any existsSync');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-w4-unc-'));
  const wsDir = path.join(tmpDir, 'ws-real');
  const statePath = path.join(tmpDir, 'router-state.json');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'package.json'), '{"name":"ws-real"}', 'utf8');
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'en' }), 'utf8');

  // resolveActiveWorkspaceForPanel rejects UNC candidate without hanging and falls back cleanly
  const resolved = await resolveActiveWorkspaceForPanel('', {
    openWorkspaces: ['\\\\192.0.2.1\\share', 'C:relative-drive', wsDir],
    allowEphemeralCandidates: true,
    cpWorkspaces: [],
    taskProgress: { activeChats: [] },
  });
  assert.equal(path.resolve(resolved), path.resolve(wsDir));

  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  const SdkApp = createSdkSingleArgSidecarAppClass();
  const handle = await startSidecarPanel({
    SidecarAppClass: SdkApp,
    expectedToken: '',
  });
  try {
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const uncAdd = await reqJson(baseUrl, `/api/knowledge/federation?rootDir=${encodeURIComponent(wsDir)}`, 'POST', {
      addPeer: '\\\\192.0.2.1\\share',
    });
    assert.equal(uncAdd.data.ok, false);

    const driveRelAdd = await reqJson(baseUrl, `/api/knowledge/federation?rootDir=${encodeURIComponent(wsDir)}`, 'POST', {
      addPeer: 'C:subdir',
    });
    assert.equal(driveRelAdd.data.ok, false);

    const uncPeers = await reqJson(baseUrl, `/api/knowledge/federation?rootDir=${encodeURIComponent(wsDir)}`, 'POST', {
      peers: ['\\\\192.0.2.1\\share', 'C:subdir'],
    });
    assert.equal(uncPeers.data.ok, true);
    assert.deepEqual(uncPeers.data.peers, []);
  } finally {
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    await handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MED-42: /api/shield primes GuardPulse with explicit lang and skips priming when workspaceOnly=1', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-w4-shield-'));
  const wsDir = path.join(tmpDir, 'ws-shield');
  const statePath = path.join(tmpDir, 'router-state.json');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'en', sqliteKnowledgeEnabled: false }), 'utf8');

  invalidateGuardPulseCache(wsDir);

  // 1. Priming without explicit lang must be treated as language mismatch by safeGetGuardPulse
  primeGuardPulseShieldCache(wsDir, {
    ok: true,
    score: 12,
    grade: 'F',
    findings: [{ file: 'stale.txt', severity: 'high', ruleId: 'STALE_NO_LANG', message: 'stale' }],
  });
  const pulseRefreshed = await safeGetGuardPulse(
    wsDir,
    { uiLanguage: 'ru', sqliteKnowledgeEnabled: false },
    { gpu: {}, ramCache: {}, shadowWorktrees: [], circuitBreaker: { status: 'CLOSED' }, pitfalls: [], bayesian: {} }
  );
  assert.ok(
    !(pulseRefreshed.shield?.findings || []).some((f) => f.ruleId === 'STALE_NO_LANG'),
    'GuardPulse must refresh when primed shieldLang is empty'
  );

  // 2. Live /api/shield?workspaceOnly=1 must NOT overwrite an existing global GuardPulse cache entry
  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  const SdkApp = createSdkSingleArgSidecarAppClass();
  const handle = await startSidecarPanel({
    SidecarAppClass: SdkApp,
    expectedToken: '',
  });
  try {
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    primeGuardPulseShieldCache(
      wsDir,
      {
        ok: true,
        score: 77,
        grade: 'B',
        findings: [{ file: 'global-check.json', severity: 'medium', ruleId: 'GLOBAL_SENTINEL_MARKER', message: 'global finding' }],
      },
      'en'
    );
    const wsOnlyRes = await reqJson(
      baseUrl,
      `/api/shield?rootDir=${encodeURIComponent(wsDir)}&workspaceOnly=1`,
      'GET'
    );
    assert.equal(wsOnlyRes.status, 200);
    assert.equal(wsOnlyRes.data.ok, true);

    const pulseAfterWsOnly = await safeGetGuardPulse(
      wsDir,
      { uiLanguage: 'en', sqliteKnowledgeEnabled: false },
      { gpu: {}, ramCache: {}, shadowWorktrees: [], circuitBreaker: { status: 'CLOSED' }, pitfalls: [], bayesian: {} }
    );
    assert.ok(
      (pulseAfterWsOnly.shield?.findings || []).some((f) => f.ruleId === 'GLOBAL_SENTINEL_MARKER'),
      'workspaceOnly=1 must not overwrite GuardPulse global shield cache'
    );

    // 3. Full /api/shield (includeGlobal=true) primes with explicit lang='en'; switching to 'ru' refreshes
    const fullEnRes = await reqJson(baseUrl, `/api/shield?rootDir=${encodeURIComponent(wsDir)}`, 'GET');
    assert.equal(fullEnRes.status, 200);
    assert.equal(fullEnRes.data.ok, true);
    // Replace cached findings with an EN marker under the primed slot to prove RU forces refresh
    primeGuardPulseShieldCache(
      wsDir,
      {
        ok: true,
        score: 55,
        grade: 'C',
        findings: [{ file: 'en-only.json', severity: 'low', ruleId: 'EN_LANG_MARKER', message: 'english' }],
      },
      'en'
    );
    const pulseEn = await safeGetGuardPulse(
      wsDir,
      { uiLanguage: 'en', sqliteKnowledgeEnabled: false },
      { gpu: {}, ramCache: {}, shadowWorktrees: [], circuitBreaker: { status: 'CLOSED' }, pitfalls: [], bayesian: {} }
    );
    assert.ok((pulseEn.shield?.findings || []).some((f) => f.ruleId === 'EN_LANG_MARKER'));

    const pulseRu = await safeGetGuardPulse(
      wsDir,
      { uiLanguage: 'ru', sqliteKnowledgeEnabled: false },
      { gpu: {}, ramCache: {}, shadowWorktrees: [], circuitBreaker: { status: 'CLOSED' }, pitfalls: [], bayesian: {} }
    );
    assert.ok(
      !(pulseRu.shield?.findings || []).some((f) => f.ruleId === 'EN_LANG_MARKER'),
      'Switching uiLanguage from en to ru must invalidate primed en shield cache'
    );
  } finally {
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    invalidateGuardPulseCache(wsDir);
    await handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MED-43: POST /api/hardware honors explicit subscriptionTier="pro" even when saved state is "ultra"', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-w4-hw-'));
  const statePath = path.join(tmpDir, 'router-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'ru', subscriptionTier: 'ultra' }), 'utf8');

  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  const SdkApp = createSdkSingleArgSidecarAppClass();
  const handle = await startSidecarPanel({
    SidecarAppClass: SdkApp,
    expectedToken: '',
  });
  try {
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const proRes = await reqJson(baseUrl, '/api/hardware', 'POST', {
      action: 'scan',
      subscriptionTier: 'pro',
    });
    assert.equal(proRes.status, 200);
    assert.equal(proRes.data.ok, true);
    assert.equal(
      proRes.data.hardwareProfile?.recommendation?.recommendedPatch?.subscriptionTier,
      'pro',
      'explicit subscriptionTier="pro" must take priority over saved "ultra"'
    );

    const fallbackRes = await reqJson(baseUrl, '/api/hardware', 'POST', {
      action: 'scan',
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.data.ok, true);
    assert.equal(
      fallbackRes.data.hardwareProfile?.recommendation?.recommendedPatch?.subscriptionTier,
      'ultra',
      'omitted subscriptionTier must inherit saved "ultra"'
    );
  } finally {
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    await handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
