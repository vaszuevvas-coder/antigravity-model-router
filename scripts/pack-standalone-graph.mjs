#!/usr/bin/env node
/**
 * @file pack-standalone-graph.mjs
 * @description Builds a zero-dependency standalone ZIP bundle of the interactive
 *              Project Map (Карта проекта) ready to run on macOS (and Linux/Windows)
 *              without installing Google Antigravity or the full router extension.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';
import { buildZipBuffer } from './pack-release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const BUNDLE_ROOT_DIR = 'Project-Map-Standalone';
const DEFAULT_ZIP_NAME = 'Project-Map-Standalone-Mac.zip';

const SKIP_DIR_NAMES = new Set([
  '.cache',
  '.git',
  '.agents',
  '.shadow',
  'tests',
  'docs',
  'scratch',
  'dist',
  'build',
  'releases',
  'node_modules',
  'checkpoints',
  'backups',
  'ui-src',
  '--ws',
]);

const SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function toLf(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

function readJsonSafe(filePath, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function collectDirectoryFiles(rootAbs, relDir, outEntries = []) {
  const dirAbs = path.join(rootAbs, relDir);
  if (!fs.existsSync(dirAbs)) return outEntries;
  const items = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (item.isSymbolicLink()) continue;
    const relPath = path.posix.join(relDir.replace(/\\/g, '/'), item.name);
    if (item.isDirectory()) {
      if (SKIP_DIR_NAMES.has(item.name)) continue;
      collectDirectoryFiles(rootAbs, relPath, outEntries);
      continue;
    }
    if (!item.isFile() || SKIP_FILE_NAMES.has(item.name)) continue;
    const absPath = path.join(rootAbs, relPath);
    const st = fs.statSync(absPath);
    outEntries.push({
      name: `${BUNDLE_ROOT_DIR}/${relPath}`,
      data: fs.readFileSync(absPath),
      mtime: st.mtime,
    });
  }
  return outEntries;
}

function buildStandaloneRouterState(repoRoot) {
  const base = readJsonSafe(path.join(repoRoot, 'router-state.json'), {});
  return {
    ...base,
    uiLanguage: 'ru',
    panelTheme: base.panelTheme || 'glass_teal',
    panelCustomColors: {},
    onboardingCompleted: true,
    hardwareProfiled: true,
    ramCacheEnabled: true,
    ramAutoWarmOnSessionStart: false,
    gpuEnabled: false,
    gpuAutoStart: false,
    gpuModelsDir: '',
    gpuOllamaDir: '',
    sentinelEnabled: false,
    lspBridgeEnabled: false,
  };
}

function buildStandaloneEntryScript() {
  return toLf(`#!/usr/bin/env node
/**
 * @file standalone-graph.mjs
 * @description Zero-dependency standalone launcher for The Tunnel Interactive Project Map.
 *              Runs locally on 127.0.0.1 without Google Antigravity IDE or sidecar_sdk.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = __dirname;
const STATE_PATH = path.join(APP_ROOT, 'router-state.json');
const CACHE_DIR = path.join(APP_ROOT, '.cache');
const RESERVED_QUERY_KEYS = new Set(['token', '__proto__', 'constructor', 'prototype']);

// Fully isolate from ~/.gemini so standalone mode works on any machine without Antigravity IDE
process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
process.env.TUNNEL_TEST_STATE_PATH = STATE_PATH;
process.env.TUNNEL_CACHE_DIR = CACHE_DIR;

function parseArgs(argv = []) {
  const opts = {
    dir: '',
    port: 0,
    lang: 'ru',
    pick: false,
    openBrowser: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '').trim();
    if (!arg) continue;
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--no-open') {
      opts.openBrowser = false;
    } else if (arg === '--pick') {
      opts.pick = true;
    } else if (arg === '--no-pick') {
      opts.pick = false;
    } else if (arg === '--dir' || arg === '-d') {
      opts.dir = String(argv[++i] || '').trim();
    } else if (arg.startsWith('--dir=')) {
      opts.dir = arg.slice('--dir='.length).trim();
    } else if (arg === '--port' || arg === '-p') {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n >= 0 && n <= 65535) opts.port = n;
    } else if (arg.startsWith('--port=')) {
      const n = Number(arg.slice('--port='.length));
      if (Number.isInteger(n) && n >= 0 && n <= 65535) opts.port = n;
    } else if (arg === '--lang') {
      const l = String(argv[++i] || '').trim().toLowerCase();
      if (l === 'ru' || l === 'en') opts.lang = l;
    } else if (arg.startsWith('--lang=')) {
      const l = arg.slice('--lang='.length).trim().toLowerCase();
      if (l === 'ru' || l === 'en') opts.lang = l;
    } else if (!arg.startsWith('-') && !opts.dir) {
      opts.dir = arg;
    }
  }
  return opts;
}

function isExistingDir(p) {
  if (!p || typeof p !== 'string') return false;
  try {
    return fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

async function pickInitialFolderMac(lang = 'ru') {
  if (process.platform !== 'darwin') return '';
  const title = lang === 'en'
    ? 'Select a project folder to build its interactive map'
    : 'Выберите папку проекта для интерактивной карты';
  const osaScript = [
    'set dlgTitle to system attribute "AG_PICKER_TITLE"',
    'POSIX path of (choose folder with prompt dlgTitle)',
  ].join('\\n');
  try {
    const { stdout } = await execFileAsync('osascript', ['-e', osaScript], {
      timeout: 120000,
      env: { ...process.env, AG_PICKER_TITLE: title },
      maxBuffer: 1024 * 1024,
    });
    const picked = String(stdout || '').trim();
    if (picked && isExistingDir(picked)) return path.resolve(picked);
  } catch {
    // User cancelled or headless environment — still open the map UI with its built-in folder button
  }
  return '';
}

function openUrlInBrowser(targetUrl) {
  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', [targetUrl], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    if (process.platform === 'win32') {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', targetUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    const child = spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function createStandaloneSidecarAppClass({ listenPort = 0, defaultLang = 'ru' } = {}) {
  return class StandaloneSidecarApp {
    constructor() {
      this._pages = new Map();
      this._apis = new Map();
      this._server = null;
      this._listenPort = Number.isInteger(Number(listenPort)) && Number(listenPort) >= 0 ? Number(listenPort) : 0;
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
            res.end('/* standalone project map preload stub */');
            return;
          }
          // Always land on standalone graph view when visiting root without ?view=graph
          if (req.method === 'GET' && u.pathname === '/' && u.searchParams.get('view') !== 'graph') {
            u.searchParams.set('view', 'graph');
            if (!u.searchParams.get('lang')) u.searchParams.set('lang', defaultLang);
            res.writeHead(302, { Location: \`/\${u.search}\` });
            res.end();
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
              try {
                parsedBody = JSON.parse(rawBody);
              } catch {
                parsedBody = {};
              }
            }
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
              resolveStart(server);
            });
          } else {
            rejectStart(err);
          }
        };
        server.once('error', onStartError);
        server.listen(this._listenPort, '127.0.0.1', () => {
          server.off('error', onStartError);
          resolveStart(server);
        });
      });
    }

    async close() {
      const srv = this._server;
      this._server = null;
      if (!srv) return;
      try { srv.closeIdleConnections?.(); } catch {}
      if (srv.listening) {
        await new Promise((done) => srv.close(() => done()));
      } else {
        srv.emit('close');
      }
    }
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Interactive Project Map (Standalone)',
      'Usage: node standalone-graph.mjs [--dir /path/to/project] [--pick] [--port 0] [--lang ru|en] [--no-open]',
    ].join('\\n'));
    return;
  }

  let initialDir = '';
  if (opts.dir) {
    const abs = path.resolve(opts.dir);
    if (isExistingDir(abs)) {
      initialDir = abs;
    } else {
      console.warn(\`[Project Map] Папка не найдена: \${abs}\`);
    }
  } else if (opts.pick && process.platform === 'darwin') {
    console.log('[Project Map] Откройте папку проекта в диалоге macOS...');
    initialDir = await pickInitialFolderMac(opts.lang);
  }

  const { startSidecarPanel } = await import('./sidecars/panel/server.mjs');
  const AppClass = createStandaloneSidecarAppClass({
    listenPort: opts.port,
    defaultLang: opts.lang,
  });

  const app = await startSidecarPanel({
    SidecarAppClass: AppClass,
    expectedToken: '',
    pluginRoot: APP_ROOT,
    standaloneGraphOnly: true,
  });

  if (!app || !app.port) {
    throw new Error('Failed to start local HTTP server');
  }

  const qs = new URLSearchParams();
  qs.set('view', 'graph');
  qs.set('lang', opts.lang);
  if (initialDir) qs.set('rootDir', initialDir);
  const url = \`http://127.0.0.1:\${app.port}/?\${qs.toString()}\`;

  console.log('');
  console.log('======================================================');
  console.log('  Интерактивная карта проекта запущена!');
  console.log(\`  URL: \${url}\`);
  if (initialDir) {
    console.log(\`  Проект: \${initialDir}\`);
  } else {
    console.log('  Нажмите кнопку с папкой в верхнем левом углу, чтобы выбрать проект.');
  }
  console.log('  Не закрывайте это окно, пока смотрите карту (Ctrl+C — выход).');
  console.log('======================================================');
  console.log('');

  if (opts.openBrowser) {
    openUrlInBrowser(url);
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try { await app.close(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGHUP', () => void shutdown());
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const canon = (p) => {
    const abs = path.resolve(p);
    try { return fs.realpathSync(abs); } catch { return abs; }
  };
  const a = canon(__filename);
  const b = canon(process.argv[1]);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  main().catch((err) => {
    console.error('[Project Map] Ошибка запуска:', err?.message || err);
    process.exit(1);
  });
}
`);
}

function buildMacLauncherScript({ pickOnStart = true } = {}) {
  const extraFlag = pickOnStart ? ' --pick' : '';
  return toLf(`#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Extend PATH for Homebrew (Apple Silicon & Intel), nvm, volta, fnm, mise, asdf, MacPorts
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$HOME/.fnm:/opt/local/bin:$PATH"

find_node() {
  local cand=""
  if command -v node >/dev/null 2>&1; then
    cand="$(command -v node)"
    if check_node "$cand"; then echo "$cand"; return 0; fi
  fi

  for p in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" /opt/local/bin/node; do
    if check_node "$p"; then echo "$p"; return 0; fi
  done

  if [ -d "$HOME/.nvm/versions/node" ]; then
    while IFS= read -r p; do
      if check_node "$p"; then echo "$p"; return 0; fi
    done < <(find "$HOME/.nvm/versions/node" -maxdepth 3 -type f -name node 2>/dev/null | sort -r)
  fi

  if [ -d "$HOME/.fnm/node-versions" ]; then
    while IFS= read -r p; do
      if check_node "$p"; then echo "$p"; return 0; fi
    done < <(find "$HOME/.fnm/node-versions" -maxdepth 4 -type f -name node 2>/dev/null | sort -r)
  fi

  return 1
}

check_node() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  local major=""
  major="$("$bin" -p "parseInt(process.versions.node, 10)" 2>/dev/null || true)"
  [ -n "$major" ] && [ "$major" -ge 20 ] 2>/dev/null
}

NODE_BIN="$(find_node || true)"

if [ -z "$NODE_BIN" ]; then
  echo ""
  echo "============================================================"
  echo "  [!] Не найден Node.js версии 20 или выше."
  echo "  Установите Node.js (рекомендуется v22 LTS):"
  echo "    - через сайт:     https://nodejs.org"
  echo "    - через Homebrew: brew install node"
  echo "============================================================"
  echo ""
  read -r -p "Нажмите Enter, чтобы закрыть окно..." _
  exit 1
fi

echo "[Project Map] Используется Node.js: $("$NODE_BIN" -v) ($NODE_BIN)"
exec "$NODE_BIN" "$SCRIPT_DIR/standalone-graph.mjs"${extraFlag} "$@"
`);
}

function buildMacReadme() {
  return toLf(`Интерактивная карта проекта (Standalone для macOS)
==================================================

Что нужно:
- macOS + установленный Node.js v20+ (рекомендуется v22 LTS: https://nodejs.org или \`brew install node\`).

Как запустить (способ 1 — двойной клик):
1. Распакуйте архив в любую папку.
2. Дважды кликните по файлу \`Start-Project-Map.command\`.
3. В открывшемся системном окне выберите папку вашего проекта — в браузере сразу откроется интерактивная карта.
4. Переключать проект на другую папку можно в любой момент кнопкой с иконкой папки (левый верхний угол карты).

Если macOS покажет предупреждение безопасности (Gatekeeper):
- Нажмите правой кнопкой мыши по \`Start-Project-Map.command\` -> «Открыть» -> «Открыть»,
  либо откройте Терминал в этой папке и выполните:
    xattr -dr com.apple.quarantine .
    bash start-mac.sh

Как запустить из Терминала (способ 2):
  bash start-mac.sh
  # или сразу указать папку проекта:
  bash start-mac.sh /путь/к/вашему/проекту

Чтобы остановить сервер, нажмите Ctrl+C в окне Терминала (или просто закройте его).
`);
}

function resolveDefaultDesktopZipPath() {
  const home = os.homedir();
  const desktop = path.join(home, 'Desktop');
  if (fs.existsSync(desktop)) {
    return path.join(desktop, DEFAULT_ZIP_NAME);
  }
  return path.join(DEFAULT_REPO_ROOT, 'dist', DEFAULT_ZIP_NAME);
}

/**
 * Builds the standalone macOS Project Map ZIP archive.
 * @param {object} [options]
 * @param {string} [options.repoRoot]
 * @param {string} [options.outPath]
 * @returns {{ ok: boolean, outPath: string, fileCount: number, sizeBytes: number, entries: string[] }}
 */
export function buildStandaloneGraphArchive(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const outPath = path.resolve(options.outPath || resolveDefaultDesktopZipPath());

  // Ensure sidecars/panel/ui.html is up to date with ui-src
  const uiCheck = buildPanelUi({ repoRoot, checkOnly: true });
  if (!uiCheck.ok) {
    buildPanelUi({ repoRoot, checkOnly: false });
  }

  const now = new Date();
  const entries = [];

  // 1. Core runtime, sidecars/panel (without ui-src), and helper scripts imported by core/server
  collectDirectoryFiles(repoRoot, 'core', entries);
  collectDirectoryFiles(repoRoot, 'sidecars/panel', entries);
  for (const skillSubDir of [
    'skills/program-slicer-ocd/scripts',
    'skills/deep-stress-auditor/scripts/lib',
    'skills/skill-architect/scripts',
    'skills/ast-codemod-refactor/scripts',
    'skills/ui-ux-design-system/scripts',
  ]) {
    collectDirectoryFiles(repoRoot, skillSubDir, entries);
  }

  // 2. Minimal standalone metadata & clean state
  const pkgMeta = readJsonSafe(path.join(repoRoot, 'package.json'), { version: '4.12.2' });
  const standalonePkg = {
    name: 'project-map-standalone',
    version: pkgMeta.version || '4.12.2',
    private: true,
    type: 'module',
    description: 'Standalone Interactive Project Map for macOS / Linux / Windows',
    scripts: {
      start: 'node standalone-graph.mjs',
    },
    engines: {
      node: '>=20.0.0',
    },
  };
  entries.push({
    name: `${BUNDLE_ROOT_DIR}/package.json`,
    data: Buffer.from(`${JSON.stringify(standalonePkg, null, 2)}\n`, 'utf8'),
    mtime: now,
  });

  const pluginJsonPath = path.join(repoRoot, 'plugin.json');
  if (fs.existsSync(pluginJsonPath)) {
    entries.push({
      name: `${BUNDLE_ROOT_DIR}/plugin.json`,
      data: fs.readFileSync(pluginJsonPath),
      mtime: fs.statSync(pluginJsonPath).mtime,
    });
  }

  const modelsCatalogPath = path.join(repoRoot, 'models-catalog.json');
  if (fs.existsSync(modelsCatalogPath)) {
    entries.push({
      name: `${BUNDLE_ROOT_DIR}/models-catalog.json`,
      data: fs.readFileSync(modelsCatalogPath),
      mtime: fs.statSync(modelsCatalogPath).mtime,
    });
  }

  const cleanState = buildStandaloneRouterState(repoRoot);
  entries.push({
    name: `${BUNDLE_ROOT_DIR}/router-state.json`,
    data: Buffer.from(`${JSON.stringify(cleanState, null, 2)}\n`, 'utf8'),
    mtime: now,
  });

  // 3. Standalone launcher & macOS double-click scripts (POSIX 0755 + LF)
  entries.push({
    name: `${BUNDLE_ROOT_DIR}/standalone-graph.mjs`,
    data: Buffer.from(buildStandaloneEntryScript(), 'utf8'),
    mode: 0o100755,
    mtime: now,
  });
  entries.push({
    name: `${BUNDLE_ROOT_DIR}/Start-Project-Map.command`,
    data: Buffer.from(buildMacLauncherScript({ pickOnStart: true }), 'utf8'),
    mode: 0o100755,
    mtime: now,
  });
  entries.push({
    name: `${BUNDLE_ROOT_DIR}/start-mac.sh`,
    data: Buffer.from(buildMacLauncherScript({ pickOnStart: false }), 'utf8'),
    mode: 0o100755,
    mtime: now,
  });
  entries.push({
    name: `${BUNDLE_ROOT_DIR}/README-MAC.txt`,
    data: Buffer.from(buildMacReadme(), 'utf8'),
    mode: 0o100644,
    mtime: now,
  });

  const zipBuffer = buildZipBuffer(entries);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, zipBuffer);

  return {
    ok: true,
    outPath,
    fileCount: entries.length,
    sizeBytes: zipBuffer.length,
    entries: entries.map((e) => e.name),
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const canon = (p) => {
    const abs = path.resolve(p);
    try { return fs.realpathSync(abs); } catch { return abs; }
  };
  const a = canon(__filename);
  const b = canon(process.argv[1]);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  let outPath = '';
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' || argv[i] === '-o') {
      outPath = String(argv[++i] || '').trim();
    } else if (argv[i].startsWith('--out=')) {
      outPath = argv[i].slice('--out='.length).trim();
    }
  }
  const res = buildStandaloneGraphArchive({ outPath: outPath || undefined });
  const mb = (res.sizeBytes / (1024 * 1024)).toFixed(2);
  console.log(`[pack-standalone-graph] OK: ${res.outPath} (${res.fileCount} files, ${mb} MB)`);
}
