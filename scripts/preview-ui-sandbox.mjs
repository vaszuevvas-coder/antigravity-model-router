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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SANDBOX_ROOT = path.resolve(__dirname, '..');
const LIVE_STATE_PATH = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
const SANDBOX_STATE_PATH = path.join(SANDBOX_ROOT, '.sandbox-router-state.json');
const DEFAULT_PORT = Number(process.env.SANDBOX_PORT || 4319);
const RESERVED_QUERY_KEYS = new Set(['token', '__proto__', 'constructor', 'prototype']);

export class SandboxSidecarApp {
  constructor(port = DEFAULT_PORT) {
    this._pages = new Map();
    this._apis = new Map();
    this._server = null;
    this._listenPort = Number.isInteger(Number(port)) && Number(port) >= 0 ? Number(port) : DEFAULT_PORT;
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
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'GET' && u.pathname === '/preload.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end('/* sandbox preload stub */');
          return;
        }
        if (req.method === 'GET' && this._pages.has(u.pathname)) {
          const out = await this._pages.get(u.pathname)(req);
          if (res.headersSent || res.writableEnded) return;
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
          const chunks = [];
          for await (const ch of req) chunks.push(ch);
          if (res.headersSent || res.writableEnded) return;
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedBody = {};
          if (rawBody.trim()) {
            try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = {}; }
          }
          // Merge query params first (excluding token & prototype keys), then JSON body fields
          const data = Object.create(null);
          for (const [k, v] of u.searchParams.entries()) {
            if (!RESERVED_QUERY_KEYS.has(k)) data[k] = v;
          }
          if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
            for (const [k, v] of Object.entries(parsedBody)) {
              if (!RESERVED_QUERY_KEYS.has(k)) data[k] = v;
            }
          }
          const payloadArg = Object.assign({}, data);
          req.body = payloadArg;
          const out = await handler(payloadArg, req);
          if (res.headersSent || res.writableEnded) return;
          const hasValidStatus = Boolean(
            out && typeof out === 'object' &&
            typeof out.status === 'number' && Number.isInteger(out.status) && out.status >= 100 && out.status <= 599
          );
          const isHttpEnvelope = Boolean(
            hasValidStatus && (out.body !== undefined || out.contentType !== undefined)
          );
          const status = hasValidStatus ? out.status : 200;
          const headers = {
            'Content-Type': (isHttpEnvelope && out.contentType) || 'application/json; charset=utf-8',
            ...(isHttpEnvelope && out.headers ? out.headers : {}),
          };
          const payload = isHttpEnvelope ? out.body : out;
          res.writeHead(status, headers);
          res.end(typeof payload === 'string' ? payload : JSON.stringify(payload ?? {}));
          return;
        }
        if (res.headersSent || res.writableEnded) return;
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } catch (err) {
        if (!res.headersSent) {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          } catch {}
        } else if (!res.writableEnded) {
          try { res.end(); } catch {}
        }
      }
    });
    this._server = server;
    return new Promise((resolveStart, rejectStart) => {
      const onStartError = (err) => {
        if (err && err.code === 'EADDRINUSE' && this._listenPort !== 0) {
          server.once('error', rejectStart);
          server.listen(0, '127.0.0.1', () => {
            server.off('error', rejectStart);
            resolveStart();
          });
        } else {
          rejectStart(err);
        }
      };
      server.once('error', onStartError);
      server.listen(this._listenPort, '127.0.0.1', () => {
        server.off('error', onStartError);
        resolveStart();
      });
    });
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

if (isMain) {
  if (!fs.existsSync(SANDBOX_STATE_PATH)) {
    const srcPath = fs.existsSync(LIVE_STATE_PATH) ? LIVE_STATE_PATH : path.join(SANDBOX_ROOT, 'router-state.json');
    fs.copyFileSync(srcPath, SANDBOX_STATE_PATH);
  }
  process.env.TUNNEL_TEST_STATE_PATH = SANDBOX_STATE_PATH;
  const { startSidecarPanel } = await import('../sidecars/panel/server.mjs');
  const app = await startSidecarPanel({
    SidecarAppClass: SandboxSidecarApp,
    expectedToken: '',
    pluginRoot: SANDBOX_ROOT,
  });

  console.log(`[UI Sandbox] Live preview ready: http://127.0.0.1:${app.port}`);
  console.log(`[UI Sandbox] Isolated state file: ${SANDBOX_STATE_PATH}`);
}
