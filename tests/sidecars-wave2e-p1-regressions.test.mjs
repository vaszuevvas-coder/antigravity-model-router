import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

import {
  isSafeCreatableFolderPath,
  isValidWorkspaceDir,
  isAllowedLoopbackHost,
  validateRequestOrigin,
  attachSidecarSecurityMiddleware,
} from '../sidecars/panel/lib/panel-security.mjs';
import { clampSafeInt } from '../sidecars/panel/lib/panel-state-skills.mjs';

registerSuiteLifecycle(test);

test('AUD-220: isSafeCreatableFolderPath and isValidWorkspaceDir reject mixed-slash UNC paths', () => {
  for (const unc of ['\\\\evil\\share', '//evil/share', '\\/evil/share', '/\\evil/share', '  \\/evil\\share  ']) {
    assert.equal(isSafeCreatableFolderPath(unc), false, `isSafeCreatableFolderPath should reject ${unc}`);
    assert.equal(isValidWorkspaceDir(unc), false, `isValidWorkspaceDir should reject ${unc}`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-unc-'));
  try {
    assert.equal(isSafeCreatableFolderPath(path.join(tmpDir, 'sub')), true);
    assert.equal(isValidWorkspaceDir(tmpDir), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-221: isAllowedLoopbackHost and validateRequestOrigin reject malformed Host suffixes and port-check bypasses', () => {
  assert.equal(isAllowedLoopbackHost('127.0.0.1:43210'), true);
  assert.equal(isAllowedLoopbackHost('[::1]:43210'), true);
  assert.equal(isAllowedLoopbackHost('localhost'), true);

  for (const badHost of [
    '[::1], evil.com',
    '[::1]evil.com',
    '[::1]:notaport',
    '[::1]:0',
    '[::1]:70000',
    '127.0.0.1:notaport',
    'localhost:80@evil.com',
    '127.0.0.1:0',
    '127.0.0.1:99999',
  ]) {
    assert.equal(isAllowedLoopbackHost(badHost), false, `isAllowedLoopbackHost must reject ${badHost}`);
  }

  assert.equal(
    validateRequestOrigin({
      method: 'POST',
      headers: {
        host: '127.0.0.1:notaport',
        origin: 'http://127.0.0.1:43210',
        'x-router-panel': 'antigravity-v38',
      },
    }),
    false
  );
  assert.equal(
    validateRequestOrigin({
      method: 'POST',
      headers: {
        host: '127.0.0.1:43210',
        origin: 'http://127.0.0.1:43210',
        'x-router-panel': 'antigravity-v38',
      },
    }),
    true
  );
});

test('AUD-219: validateRequestOrigin and attachSidecarSecurityMiddleware resolve SIDECAR_TOKEN / ANTIGRAVITY_SIDECAR_UI_TOKEN consistently', async () => {
  const prevSidecar = process.env.SIDECAR_TOKEN;
  const prevAg = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  let server = null;
  try {
    delete process.env.SIDECAR_TOKEN;
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'ui-only-secret';
    assert.equal(
      validateRequestOrigin({
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:43210', 'x-router-panel': 'antigravity-v38' },
      }, { enforceGetOrigin: true }),
      false
    );
    assert.equal(
      validateRequestOrigin({
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1:43210',
          'x-router-panel': 'antigravity-v38',
          'x-sidecar-token': 'ui-only-secret',
        },
      }, { enforceGetOrigin: true }),
      true
    );

    process.env.SIDECAR_TOKEN = 'primary-sidecar-secret';
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'different-ui-secret';

    let seenTokenHeader = '';
    server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        seenTokenHeader = String(req.headers['x-sidecar-token'] || '');
        const ok = validateRequestOrigin(req, { enforceGetOrigin: true, allowAuthCodeExchange: true });
        res.writeHead(ok ? 200 : 403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      });
    });
    attachSidecarSecurityMiddleware(server, {});
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const exRes = await fetch(`http://127.0.0.1:${port}/api/project-graph/exchange-auth`, {
      method: 'POST',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'x-router-panel': 'antigravity-v38',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ authCode: 'abc' }),
    });
    assert.equal(exRes.status, 200);
    assert.equal(seenTokenHeader, 'primary-sidecar-secret');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (prevSidecar === undefined) delete process.env.SIDECAR_TOKEN;
    else process.env.SIDECAR_TOKEN = prevSidecar;
    if (prevAg === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevAg;
  }
});

test('AUD-075: clampSafeInt rejects null, empty/whitespace string, boolean, and objects/arrays', () => {
  for (const bad of [null, undefined, '', '   ', false, true, [], {}, NaN, Infinity]) {
    assert.equal(clampSafeInt(bad, 512, 65536, 4096), 4096, `Expected fallback for ${JSON.stringify(bad)}`);
  }
  assert.equal(clampSafeInt('8192', 512, 65536, 4096), 8192);
  assert.equal(clampSafeInt(100, 512, 65536, 4096), 512);
});
