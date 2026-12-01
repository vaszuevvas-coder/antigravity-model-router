/**
 * @file preview-ui-sandbox.mjs
 * @description Standalone live preview server for the sandbox UI redesign (127.0.0.1:4319).
 * Copies real user router-state.json into an isolated .sandbox-router-state.json so clicks
 * in the sandbox NEVER touch the installed plugin or main branch.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX_ROOT = path.resolve(__dirname, '..');
const LIVE_STATE_PATH = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
const SANDBOX_STATE_PATH = path.join(SANDBOX_ROOT, '.sandbox-router-state.json');

if (!fs.existsSync(SANDBOX_STATE_PATH)) {
  const srcPath = fs.existsSync(LIVE_STATE_PATH) ? LIVE_STATE_PATH : path.join(SANDBOX_ROOT, 'router-state.json');
  fs.copyFileSync(srcPath, SANDBOX_STATE_PATH);
}

process.env.TUNNEL_TEST_STATE_PATH = SANDBOX_STATE_PATH;

const { startSidecarPanel } = await import('../sidecars/panel/server.mjs');
const PORT = Number(process.env.SANDBOX_PORT || 4319);

class SandboxSidecarApp {
  constructor() {
    this._pages = new Map();
    this._apis = new Map();
    this._server = null;
  }

  page(routePath, handler) {
    this._pages.set(routePath, handler);
  }

  api(routePath, handler, method = 'POST') {
    if (!this._apis.has(routePath)) this._apis.set(routePath, new Map());
    this._apis.get(routePath).set(String(method || 'POST').toUpperCase(), handler);
  }

  get server() {
    return this._server;
  }

  get port() {
    return this._server?.address()?.port || 0;
  }

  run() {
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end('/* sandbox preload stub */');
        return;
      }
      if (req.method === 'GET' && this._pages.has(u.pathname)) {
        const out = await this._pages.get(u.pathname)(req);
        res.writeHead(out?.status || 200, {
          'Content-Type': out?.contentType || 'text/html; charset=utf-8',
          ...(out?.headers || {}),
        });
        res.end(out?.body ?? String(out || ''));
        return;
      }
      const methodMap = this._apis.get(u.pathname);
      const handler = methodMap ? methodMap.get(String(req.method || 'GET').toUpperCase()) : null;
      if (handler) {
        try {
          const chunks = [];
          for await (const ch of req) chunks.push(ch);
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedBody = {};
          if (rawBody.trim()) {
            try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = {}; }
          }
          req.body = parsedBody;
          const out = await handler(parsedBody, req, Object.fromEntries(u.searchParams.entries()));
          const isHttpEnvelope = Boolean(
            out && typeof out === 'object' &&
            typeof out.status === 'number' && Number.isInteger(out.status) && out.status >= 100 && out.status <= 599 &&
            (out.body !== undefined || out.contentType !== undefined)
          );
          const status = isHttpEnvelope ? out.status : 200;
          const headers = {
            'Content-Type': (isHttpEnvelope && out.contentType) || 'application/json; charset=utf-8',
            ...(isHttpEnvelope && out.headers ? out.headers : {}),
          };
          const payload = isHttpEnvelope ? out.body : out;
          res.writeHead(status, headers);
          res.end(typeof payload === 'string' ? payload : JSON.stringify(payload ?? {}));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });
    this._server = server;
    return new Promise((resolveStart, rejectStart) => {
      server.once('error', (err) => {
        if (err && err.code === 'EADDRINUSE') {
          server.listen(0, '127.0.0.1', () => resolveStart());
        } else {
          rejectStart(err);
        }
      });
      server.listen(PORT, '127.0.0.1', () => resolveStart());
    });
  }
}

const app = await startSidecarPanel({
  SidecarAppClass: SandboxSidecarApp,
  expectedToken: '',
  pluginRoot: SANDBOX_ROOT,
});

console.log(`[UI Sandbox] Live preview ready: http://127.0.0.1:${app.port}`);
console.log(`[UI Sandbox] Isolated state file: ${SANDBOX_STATE_PATH}`);
