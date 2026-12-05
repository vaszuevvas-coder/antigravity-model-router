import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { knowledgeHub } from '../core/sqlite-knowledge-hub.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const UI_HTML_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html');

test('1. Mascot tour markup, actions, and step selectors exist in compiled ui.html without middot separators', () => {
  const uiHtml = fs.readFileSync(UI_HTML_PATH, 'utf8');
  assert.ok(uiHtml.includes('id="openMascotTourBtn"'), 'Missing #openMascotTourBtn in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourOverlay"'), 'Missing #tunnelTourOverlay in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourBackdrop"'), 'Missing #tunnelTourBackdrop in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourSpotlight"'), 'Missing #tunnelTourSpotlight in ui.html');
  assert.ok(uiHtml.includes('id="tunnelTourMascot"'), 'Missing #tunnelTourMascot in ui.html');
  assert.equal(uiHtml.includes('id="onboardingWizardModal"'), false, 'Legacy #onboardingWizardModal must stay absent');

  for (const action of [
    'openMascotTour',
    'closeMascotTour',
    'startMascotTourCourse',
    'nextMascotTourStep',
    'prevMascotTourStep',
    'skipMascotTourChapter',
  ]) {
    assert.ok(uiHtml.includes(`data-action="${action}"`), `Missing data-action="${action}" in markup`);
    assert.ok(uiHtml.includes(`case '${action}':`), `Missing dispatchPanelAction case '${action}'`);
  }

  const tourSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '08-mascot-tour.js'), 'utf8');
  const coursesMatch = /const MASCOT_TOUR_COURSES\s*=\s*(\{[\s\S]*?\n    \});/.exec(tourSrc);
  assert.ok(coursesMatch && coursesMatch[1], 'MASCOT_TOUR_COURSES must be defined in 08-mascot-tour.js');

  const courses = vm.runInNewContext(`(${coursesMatch[1]})`);
  assert.equal(courses.quick.length, 9, 'Quick course must have 9 steps');
  assert.equal(courses.full.length, 22, 'Full beginner course must have 22 steps');

  const checkSelectorInHtml = (sel) => {
    if (!sel) return true;
    if (sel.startsWith('#')) {
      return uiHtml.includes(`id="${sel.slice(1)}"`);
    }
    if (sel.startsWith('.')) {
      return uiHtml.includes(sel.slice(1));
    }
    return true;
  };

  for (const [courseName, steps] of Object.entries(courses)) {
    for (const step of steps) {
      assert.equal(checkSelectorInHtml(step.selector), true, `${courseName}/${step.id} selector "${step.selector}" missing in ui.html`);
      if (step.fallbackSelector) {
        assert.equal(checkSelectorInHtml(step.fallbackSelector), true, `${courseName}/${step.id} fallback "${step.fallbackSelector}" missing in ui.html`);
      }
      for (const field of ['titleRu', 'titleEn', 'bodyRu', 'bodyEn', 'chapterRu', 'chapterEn']) {
        if (step[field]) {
          assert.equal(step[field].includes('·'), false, `${courseName}/${step.id}.${field} must not contain middot "·"`);
        }
      }
    }
  }
});

test('2. Mascot tour runtime switches tabs/subtabs/accordions, computes dim+blur clip-path, and restores state on close', () => {
  const tourSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '08-mascot-tour.js'), 'utf8');

  const makeEl = (id, rect = { left: 20, top: 140, width: 300, height: 120 }, children = []) => {
    const cls = new Set();
    const attrs = new Map();
    const el = {
      id,
      hidden: false,
      style: {},
      textContent: '',
      disabled: false,
      children,
      classList: {
        add(c) { cls.add(c); },
        remove(c) { cls.delete(c); },
        contains(c) { return cls.has(c); },
        toggle(c, on) { if (on) cls.add(c); else cls.delete(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      getBoundingClientRect() {
        return {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          right: rect.left + rect.width,
          bottom: rect.top + rect.height,
        };
      },
      contains(other) { return other === el || children.includes(other); },
      scrollIntoView() { el._scrolled = true; },
      querySelector() { return null; },
    };
    return el;
  };

  const els = new Map([
    ['tunnelTourOverlay', makeEl('tunnelTourOverlay')],
    ['tunnelTourBackdrop', makeEl('tunnelTourBackdrop')],
    ['tunnelTourSpotlight', makeEl('tunnelTourSpotlight')],
    ['tunnelTourMascot', makeEl('tunnelTourMascot')],
    ['tunnelTourBubble', makeEl('tunnelTourBubble', { left: 0, top: 0, width: 320, height: 180 })],
    ['tunnelTourProgress', makeEl('tunnelTourProgress')],
    ['tunnelTourTitle', makeEl('tunnelTourTitle')],
    ['tunnelTourBody', makeEl('tunnelTourBody')],
    ['tunnelTourPicker', makeEl('tunnelTourPicker')],
    ['tunnelTourNav', makeEl('tunnelTourNav')],
    ['tunnelTourPrevBtn', makeEl('tunnelTourPrevBtn')],
    ['tunnelTourNextBtn', makeEl('tunnelTourNextBtn')],
    ['tunnelTourSkipChapterBtn', makeEl('tunnelTourSkipChapterBtn')],
    ['tunnelTourCloseBtn', makeEl('tunnelTourCloseBtn')],
    ['tunnelTourQuickBtn', makeEl('tunnelTourQuickBtn')],
    ['tunnelTourFullBtn', makeEl('tunnelTourFullBtn')],
    ['lgStickyHud', makeEl('lgStickyHud', { left: 0, top: 0, width: 520, height: 96 })],
    ['fullWorkspaceShell', makeEl('fullWorkspaceShell', { left: 0, top: 96, width: 520, height: 500 })],
    ['#agLiveProgressWrap', makeEl('agLiveProgressWrap', { left: 16, top: 38, width: 460, height: 52 })],
    ['#expertRamGpuFieldset', makeEl('expertRamGpuFieldset', { left: 110, top: 150, width: 380, height: 160 })],
    ['#bayesianWidget', makeEl('bayesianWidget', { left: 0, top: 0, width: 0, height: 0 })],
    ['#bugsSubTabsBar', makeEl('bugsSubTabsBar', { left: 110, top: 200, width: 360, height: 34 })],
    ['#expertPitfallsBox', makeEl('expertPitfallsBox', { left: 110, top: 180, width: 380, height: 140 })],
  ]);
  els.get('tunnelTourOverlay').hidden = true;
  els.get('lgStickyHud').contains = (other) => other === els.get('#agLiveProgressWrap');

  const bodyAttrs = new Map([
    ['data-ui-language', 'ru'],
    ['data-full-tab', 'cockpit'],
    ['data-bugs-subtab', 'snaps'],
    ['data-memory-subtab', 'recipes'],
  ]);
  const calls = { tabs: [], bugsSub: [], memSub: [], accordions: [] };
  const store = new Map();

  const ctx = {
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    navigator: { webdriver: true },
    localStorage: {
      getItem: (k) => store.get(k) || null,
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    window: {
      innerWidth: 520,
      innerHeight: 680,
      addEventListener: () => {},
    },
    document: {
      activeElement: null,
      body: {
        getAttribute: (k) => bodyAttrs.get(k) || null,
        setAttribute: (k, v) => bodyAttrs.set(k, String(v)),
      },
      getElementById: (id) => els.get(id) || els.get(`#${id}`) || null,
      querySelector: (sel) => els.get(sel) || makeEl(sel, { left: 110, top: 160, width: 360, height: 130 }),
      addEventListener: () => {},
    },
    currentUiLanguage: 'ru',
    setPanelFullTab: (t) => { calls.tabs.push(t); bodyAttrs.set('data-full-tab', t); },
    setBugsSubTab: (s) => { calls.bugsSub.push(s); bodyAttrs.set('data-bugs-subtab', s); },
    setMemorySubTab: (s) => { calls.memSub.push(s); bodyAttrs.set('data-memory-subtab', s); },
    setInlineSectionOpen: (id, open) => { calls.accordions.push([id, open]); },
  };
  ctx.window.requestAnimationFrame = ctx.requestAnimationFrame;

  vm.runInNewContext(tourSrc, ctx);

  // Open picker, then launch 22-step full course
  ctx.openMascotTour();
  assert.equal(els.get('tunnelTourOverlay').hidden, false);
  assert.equal(els.get('tunnelTourPicker').hidden, false);
  assert.equal(els.get('tunnelTourNav').hidden, true);

  ctx.startMascotTourCourse('full');
  assert.equal(els.get('tunnelTourPicker').hidden, true);
  assert.equal(els.get('tunnelTourNav').hidden, false);
  assert.equal(els.get('tunnelTourSkipChapterBtn').hidden, false);
  assert.equal(els.get('tunnelTourSpotlight').classList.contains('is-visible'), false, 'Step 1 welcome is centered without spotlight hole');

  // Step 2: #agLiveProgressWrap inside sticky HUD -> clip-path hole + visible spotlight
  ctx.nextMascotTourStep();
  assert.equal(els.get('tunnelTourSpotlight').classList.contains('is-visible'), true);
  assert.match(els.get('tunnelTourBackdrop').style.clipPath, /^polygon\(evenodd,/);

  // Jump to step 12 (Ollama accordion) -> opens hardware tab + expertRamGpuFieldset
  for (let i = 0; i < 10; i++) ctx.nextMascotTourStep();
  assert.ok(calls.tabs.includes('hardware'));
  assert.ok(calls.accordions.some(([id, open]) => id === 'expertRamGpuFieldset' && open === true));

  // Advance to step 16 (#bayesianWidget zero-size -> falls back to #bugsSubTabsBar)
  for (let i = 0; i < 4; i++) ctx.nextMascotTourStep();
  assert.ok(calls.bugsSub.includes('fragile'));
  assert.equal(els.get('tunnelTourSpotlight').classList.contains('is-visible'), true);
  assert.equal(els.get('tunnelTourProgress').textContent.includes('·'), false);

  // Skip chapter 6 -> lands directly on chapter 7 (step 18, memory tab)
  ctx.skipMascotTourChapter();
  assert.ok(calls.tabs.includes('memory'));
  assert.match(els.get('tunnelTourProgress').textContent, /Шаг 18 из 22/);

  // Close restores original tab/subtab & saves completion flag
  ctx.closeMascotTour();
  assert.equal(els.get('tunnelTourOverlay').hidden, true);
  assert.equal(bodyAttrs.get('data-full-tab'), 'cockpit');
  assert.equal(bodyAttrs.get('data-bugs-subtab'), 'snaps');
  assert.equal(store.get('ag_tunnel_mascot_tour_done_v1'), '1');

  // Auto-start must skip when onboardingCompleted: true even if localStorage is empty (new random port)
  const runAutoStartCheck = (initialState) => {
    const subStore = new Map();
    const updates = [];
    const timers = [];
    const subEls = new Map([
      ['tunnelTourOverlay', makeEl('tunnelTourOverlay')],
      ['tunnelTourBackdrop', makeEl('tunnelTourBackdrop')],
      ['tunnelTourSpotlight', makeEl('tunnelTourSpotlight')],
      ['tunnelTourMascot', makeEl('tunnelTourMascot')],
      ['tunnelTourBubble', makeEl('tunnelTourBubble', { left: 0, top: 0, width: 320, height: 180 })],
      ['tunnelTourProgress', makeEl('tunnelTourProgress')],
      ['tunnelTourTitle', makeEl('tunnelTourTitle')],
      ['tunnelTourBody', makeEl('tunnelTourBody')],
      ['tunnelTourPicker', makeEl('tunnelTourPicker')],
      ['tunnelTourNav', makeEl('tunnelTourNav')],
      ['tunnelTourPrevBtn', makeEl('tunnelTourPrevBtn')],
      ['tunnelTourNextBtn', makeEl('tunnelTourNextBtn')],
      ['tunnelTourSkipChapterBtn', makeEl('tunnelTourSkipChapterBtn')],
      ['tunnelTourCloseBtn', makeEl('tunnelTourCloseBtn')],
      ['tunnelTourQuickBtn', makeEl('tunnelTourQuickBtn')],
      ['tunnelTourFullBtn', makeEl('tunnelTourFullBtn')],
    ]);
    subEls.get('tunnelTourOverlay').hidden = true;
    const subCtx = {
      Math, Number, String, Boolean, Array, Object, Set,
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      navigator: { webdriver: false },
      localStorage: {
        getItem: (k) => subStore.get(k) || null,
        setItem: (k, v) => { subStore.set(k, String(v)); },
      },
      window: { innerWidth: 800, innerHeight: 700, addEventListener: () => {}, requestAnimationFrame: () => 1 },
      document: {
        activeElement: null,
        body: { getAttribute: () => initialState.uiLanguage || 'ru', setAttribute: () => {} },
        getElementById: (id) => subEls.get(id) || null,
        querySelector: () => null,
        addEventListener: () => {},
      },
      currentState: { ...initialState },
      currentUiLanguage: initialState.uiLanguage || 'ru',
      normalizeUiLanguage: (l) => (String(l || '').toLowerCase() === 'en' ? 'en' : 'ru'),
      updateState: (patch) => { updates.push(patch); return Promise.resolve(true); },
    };
    vm.runInNewContext(tourSrc, subCtx);
    subCtx.maybeAutoStartMascotTour(subCtx.currentState);
    while (timers.length) timers.shift()();
    return { subCtx, subEls, updates };
  };

  const completedRun = runAutoStartCheck({ onboardingCompleted: true, uiLanguage: 'ru' });
  assert.equal(completedRun.subEls.get('tunnelTourOverlay').hidden, true, 'Completed onboarding must NOT auto-open on new port with empty localStorage');

  const firstEnRun = runAutoStartCheck({ onboardingCompleted: false, uiLanguage: 'en' });
  assert.equal(firstEnRun.subEls.get('tunnelTourOverlay').hidden, false, 'Fresh install (onboardingCompleted: false) must auto-open once');
  assert.equal(firstEnRun.subEls.get('tunnelTourProgress').textContent, 'Scan-Bot ready');
  assert.equal(firstEnRun.subEls.get('tunnelTourTitle').textContent, 'Welcome to The Tunnel', 'Auto-opened tour must match installer uiLanguage=en');
  firstEnRun.subCtx.startMascotTourCourse('quick');
  assert.equal(firstEnRun.updates.length, 1, 'Starting a tour course must persist onboardingCompleted: true');
  assert.equal(firstEnRun.updates[0]?.onboardingCompleted, true);
  firstEnRun.subCtx.closeMascotTour();
  assert.equal(firstEnRun.updates.length, 1, 'Closing after already marking onboardingCompleted must not send duplicate updates');
});

function findTourBrowserExecutable() {
  const envOverride = process.env.CDP_BROWSER_PATH || process.env.CHROME_PATH || process.env.EDGE_PATH;
  if (envOverride && fs.existsSync(envOverride)) return envOverride;
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function createTourTestSidecarAppClass() {
  return class TourTestSidecarApp {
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
    get server() { return this._server; }
    get port() { return this._server?.address()?.port || 0; }
    run() {
      this._server = http.createServer(async (req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (u.pathname === '/preload.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end('/* test preload stub */');
            return;
          }
          if (req.method === 'GET' && this._pages.has(u.pathname)) {
            const r = await this._pages.get(u.pathname)();
            res.writeHead(r?.status || 200, { 'Content-Type': r?.contentType || 'text/html; charset=utf-8' });
            res.end(r?.body ?? String(r || ''));
            return;
          }
          if (this._apis.has(u.pathname)) {
            const h = this._apis.get(u.pathname).get(req.method);
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', async () => {
              const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
              const data = {};
              for (const [k, v] of u.searchParams.entries()) if (k.toLowerCase() !== 'token') data[k] = v;
              if (body) try { Object.assign(data, JSON.parse(body)); } catch {}
              const result = h ? await h(data, req) : { ok: false };
              res.writeHead(typeof result?.status === 'number' ? result.status : 200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
            });
            return;
          }
          res.writeHead(404);
          res.end('Not found');
        } catch (err) {
          if (!res.headersSent && !res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'Error' }));
          }
        }
      });
      return new Promise((resolveListen) => this._server.listen(0, '127.0.0.1', () => resolveListen(this._server)));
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

test('3. Real Headless CDP: 22-step full tour keeps spotlight, bubble, and flying Scan-Bot free of overlap and clipping', { timeout: 60000 }, async (t) => {
  const browserExe = findTourBrowserExecutable();
  if (!browserExe) {
    t.skip('No Chromium/Edge executable found on this host');
    return;
  }

  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-cdp-tour-'));
  let app = null;
  let browserProc = null;
  let ws = null;

  try {
    const stateObj = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'router-state.json'), 'utf8'));
    stateObj.uiLanguage = 'ru';
    stateObj.panelUiScale = '100';
    stateObj.onboardingCompleted = true;
    const stateFile = path.join(tmpDir, 'router-state.json');
    fs.writeFileSync(stateFile, JSON.stringify(stateObj), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.11.0' }), 'utf8');

    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
    process.env.TUNNEL_TEST_STATE_PATH = stateFile;
    process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, 'cache');

    const { startSidecarPanel } = await import('../sidecars/panel/server.mjs');
    app = await startSidecarPanel({ port: 0, SidecarAppClass: createTourTestSidecarAppClass(), pluginRoot: tmpDir });
    const originUrl = `http://127.0.0.1:${app.port}`;

    const browserArgs = [
      '--headless=new',
      '--disable-gpu',
      '--remote-debugging-port=0',
      '--no-first-run',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--user-data-dir=${path.join(tmpDir, 'prof')}`,
      'about:blank',
    ];
    browserProc = spawn(
      browserExe,
      browserArgs,
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const wsUrl = await new Promise((resolveWs, rejectWs) => {
      let buf = '';
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const startupTimeoutMs = process.env.CI ? 30000 : 10000;
      const timer = setTimeout(() => done(rejectWs, new Error('CDP startup timeout')), startupTimeoutMs);
      browserProc.once('error', (err) => done(rejectWs, err));
      browserProc.once('exit', (code, signal) => done(rejectWs, new Error(`CDP browser exited early (code=${code}, signal=${signal})`)));
      browserProc.stderr.on('data', (chunk) => {
        buf += chunk.toString();
        const m = /ws:\/\/[^\s]+/.exec(buf);
        if (m) done(resolveWs, m[0]);
      });
    });

    const targetsRes = await fetch(`http://127.0.0.1:${new URL(wsUrl).port}/json/list`, {
      signal: AbortSignal.timeout(5000),
    });
    const targets = await targetsRes.json();
    const pageTarget = targets.find((x) => x.type === 'page') || targets[0];
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((ok, fail) => {
      const openTimer = setTimeout(() => fail(new Error('CDP WebSocket open timeout')), 5000);
      ws.addEventListener('open', () => { clearTimeout(openTimer); ok(); }, { once: true });
      ws.addEventListener('error', (ev) => { clearTimeout(openTimer); fail(new Error(`CDP WebSocket open error: ${ev?.message || 'error'}`)); }, { once: true });
      ws.addEventListener('close', () => { clearTimeout(openTimer); fail(new Error('CDP WebSocket closed before open')); }, { once: true });
    });

    let msgId = 1;
    const pending = new Map();
    const rejectAllPending = (err) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };
    ws.addEventListener('error', (ev) => rejectAllPending(new Error(`CDP WebSocket error: ${ev?.message || 'error'}`)));
    ws.addEventListener('close', () => rejectAllPending(new Error('CDP WebSocket closed')));
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const entry = pending.get(m.id);
        pending.delete(m.id);
        clearTimeout(entry.timer);
        if (m.error) entry.reject(new Error(`CDP ${entry.method}: ${m.error.message || JSON.stringify(m.error)}`));
        else entry.resolve(m.result);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`CDP WebSocket not open for ${method}`));
        return;
      }
      const id = msgId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 15000);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evalJs = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      return res?.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 960, height: 740, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${originUrl}/` });
    const waitForReady = async (expr, maxMs = 4000) => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        try {
          if (await evalJs(expr)) return true;
        } catch {}
        await new Promise((ok) => setTimeout(ok, 80));
      }
      return false;
    };
    await waitForReady('Boolean(document.getElementById("openMascotTourBtn") && typeof mtGetCurrentSteps === "function" && currentState && currentState.onboardingCompleted === true)', 6000);
    await new Promise((ok) => setTimeout(ok, 300));

    await evalJs('document.getElementById("openMascotTourBtn").click(); document.getElementById("tunnelTourFullBtn").click();');
    await waitForReady('Boolean(document.getElementById("tunnelTourBubble") && document.getElementById("tunnelTourBubble").getBoundingClientRect().width > 50)', 2500);
    await new Promise((ok) => setTimeout(ok, 250));

    const botXs = new Set();
    const bubbleXs = new Set();
    for (let i = 0; i < 22; i++) {
      if (i >= 1) {
        await waitForReady('Boolean(document.getElementById("tunnelTourSpotlight")?.classList.contains("is-visible"))', 2500);
      }
      const m = await evalJs(`(function(){
        const steps = mtGetCurrentSteps();
        const step = steps[_mascotTourState.stepIdx];
        const spEl = document.getElementById('tunnelTourSpotlight');
        const sp = spEl.getBoundingClientRect();
        const bb = document.getElementById('tunnelTourBubble').getBoundingClientRect();
        const ms = document.getElementById('tunnelTourMascot').getBoundingClientRect();
        const hud = document.getElementById('lgStickyHud').getBoundingClientRect();
        const wb = document.querySelector('.full-workspace-shell > .window-body')?.getBoundingClientRect();
        const tgt = mtResolveStepTarget(step);
        const tr = tgt ? tgt.el.getBoundingClientRect() : null;
        const vis = spEl.classList.contains('is-visible');
        const overlap = (a, b) => !(a.right <= b.left + 1 || a.left >= b.right - 1 || a.bottom <= b.top + 1 || a.top >= b.bottom - 1);
        const dockLimit = Math.min(bb.top, ms.top) - 14;
        return {
          step: ${i + 1},
          id: step ? step.id : '',
          vis,
          sp: { l: Math.round(sp.left), t: Math.round(sp.top), r: Math.round(sp.right), b: Math.round(sp.bottom), w: Math.round(sp.width), h: Math.round(sp.height) },
          tr: tr ? { l: Math.round(tr.left), t: Math.round(tr.top), r: Math.round(tr.right), b: Math.round(tr.bottom) } : null,
          gapT: tr ? +(tr.top - sp.top).toFixed(1) : null,
          gapB: tr ? +(sp.bottom - tr.bottom).toFixed(1) : null,
          gapL: tr ? +(tr.left - sp.left).toFixed(1) : null,
          gapR: tr ? +(sp.right - tr.right).toFixed(1) : null,
          fitsAboveDock: tr ? (tr.bottom + 8 <= dockLimit && (!wb || tr.bottom <= wb.bottom + 1)) : false,
          bb: { l: Math.round(bb.left), t: Math.round(bb.top), r: Math.round(bb.right), b: Math.round(bb.bottom) },
          ms: { l: Math.round(ms.left), t: Math.round(ms.top), r: Math.round(ms.right), b: Math.round(ms.bottom) },
          hudB: Math.round(hud.bottom),
          wbT: wb ? Math.round(wb.top) : 0,
          wbB: wb ? Math.round(wb.bottom) : 0,
          bbClip: bb.top < 0 || bb.left < 0 || bb.right > window.innerWidth || bb.bottom > window.innerHeight,
          bbHitSp: vis ? overlap(bb, sp) : false,
          msHitSp: vis ? overlap(ms, sp) : false,
          msHitBb: overlap(ms, bb),
        };
      })()`);

      assert.equal(m.bbClip, false, `Step ${m.step}: bubble clipped outside viewport (${JSON.stringify(m.bb)})`);
      assert.equal(m.msHitBb, false, `Step ${m.step}: mascot overlaps bubble (${JSON.stringify(m.ms)} vs ${JSON.stringify(m.bb)})`);
      assert.equal(m.msHitSp, false, `Step ${m.step}: mascot overlaps spotlight (${JSON.stringify(m.ms)} vs ${JSON.stringify(m.sp)})`);
      assert.ok(m.ms.r <= m.bb.l + 4, `Step ${m.step}: Scan-Bot must stay calmly on the left of the dock (${m.ms.r} <= ${m.bb.l})`);
      if (m.step >= 2) {
        assert.equal(m.vis, true, `Step ${m.step}: spotlight must be visible`);
        assert.equal(m.bbHitSp, false, `Step ${m.step}: bubble overlaps spotlight (${JSON.stringify(m.bb)} vs ${JSON.stringify(m.sp)})`);
        assert.ok(m.gapT !== null && m.gapT >= 4, `Step ${m.step} (${m.id}): spotlight top overlaps/hugs target (gapT=${m.gapT}, sp=${JSON.stringify(m.sp)}, tr=${JSON.stringify(m.tr)})`);
        assert.ok(m.gapL !== null && m.gapL >= 4, `Step ${m.step} (${m.id}): spotlight left overlaps/hugs target (gapL=${m.gapL})`);
        assert.ok(m.gapR !== null && m.gapR >= 4, `Step ${m.step} (${m.id}): spotlight right overlaps/hugs target (gapR=${m.gapR})`);
        if (m.fitsAboveDock) {
          assert.ok(m.gapB !== null && m.gapB >= 4, `Step ${m.step} (${m.id}): spotlight bottom overlaps/hugs target (gapB=${m.gapB})`);
        }
        if (m.step >= 5) {
          assert.ok(m.sp.t >= m.hudB - 2, `Step ${m.step}: spotlight top (${m.sp.t}) intruded into sticky HUD (${m.hudB})`);
          assert.ok(m.sp.b <= m.wbB + 4, `Step ${m.step}: spotlight bottom (${m.sp.b}) exceeded window-body (${m.wbB})`);
        }
      }
      botXs.add(Math.round(m.ms.l / 8));
      bubbleXs.add(m.bb.l);

      if (i < 21) {
        await evalJs('document.getElementById("tunnelTourNextBtn").click();');
        await new Promise((ok) => setTimeout(ok, 500));
      }
    }

    assert.equal(bubbleXs.size, 1, `Bottom dock must stay in one consistent X position (saw ${[...bubbleXs].join(', ')})`);
    assert.equal(botXs.size, 1, `Scan-Bot must stay calmly in one spot on the left without jumping (saw ${[...botXs].join(', ')})`);

    // Also verify zoomed layout (115% scale at 1100x860) on key tab-switch & tall/scroll steps (7, 10, 11, 13, 18, 19, 21)
    await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 860, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.getElementById("tunnelTourCloseBtn").click(); applyPanelUiScaleDom("115", false); openMascotTour("full");');
    await new Promise((ok) => setTimeout(ok, 220));
    const zoomCheckSteps = new Set([7, 10, 11, 13, 18, 19, 21]);
    for (let s = 1; s <= 21; s++) {
      if (zoomCheckSteps.has(s)) {
        await new Promise((ok) => setTimeout(ok, 450));
        const zm = await evalJs(`(function(){
          const steps = mtGetCurrentSteps();
          const step = steps[_mascotTourState.stepIdx];
          const sp = document.getElementById('tunnelTourSpotlight').getBoundingClientRect();
          const bb = document.getElementById('tunnelTourBubble').getBoundingClientRect();
          const ms = document.getElementById('tunnelTourMascot').getBoundingClientRect();
          const tgt = mtResolveStepTarget(step);
          const tr = tgt ? tgt.el.getBoundingClientRect() : null;
          const overlap = (a, b) => !(a.right <= b.left + 1 || a.left >= b.right - 1 || a.bottom <= b.top + 1 || a.top >= b.bottom - 1);
          return {
            id: step ? step.id : '',
            gapT: tr ? +(tr.top - sp.top).toFixed(1) : null,
            gapL: tr ? +(tr.left - sp.left).toFixed(1) : null,
            gapR: tr ? +(sp.right - tr.right).toFixed(1) : null,
            bbClip: bb.top < 0 || bb.left < 0 || bb.right > window.innerWidth || bb.bottom > window.innerHeight,
            bbHitSp: overlap(bb, sp),
            msHitSp: overlap(ms, sp),
            msHitBb: overlap(ms, bb),
          };
        })()`);
        assert.equal(zm.bbClip, false, `Zoom 115% step ${s}: bubble clipped`);
        assert.equal(zm.bbHitSp, false, `Zoom 115% step ${s}: bubble overlaps spotlight`);
        assert.equal(zm.msHitSp, false, `Zoom 115% step ${s}: mascot overlaps spotlight`);
        assert.equal(zm.msHitBb, false, `Zoom 115% step ${s}: mascot overlaps bubble`);
        assert.ok(zm.gapT !== null && zm.gapT >= 4, `Zoom 115% step ${s} (${zm.id}): spotlight top hugs/overlaps target (gapT=${zm.gapT})`);
        assert.ok(zm.gapL !== null && zm.gapL >= 4, `Zoom 115% step ${s} (${zm.id}): spotlight left hugs/overlaps target (gapL=${zm.gapL})`);
        assert.ok(zm.gapR !== null && zm.gapR >= 4, `Zoom 115% step ${s} (${zm.id}): spotlight right hugs/overlaps target (gapR=${zm.gapR})`);
      }
      if (s < 21) {
        await evalJs('document.getElementById("tunnelTourNextBtn").click();');
        await new Promise((ok) => setTimeout(ok, 120));
      }
    }
  } finally {
    try { if (ws) ws.close(); } catch {}
    if (browserProc && browserProc.pid) {
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill', ['/PID', String(browserProc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
        } else {
          browserProc.kill('SIGKILL');
        }
      } catch {}
    }
    if (app) {
      try { await app.close(); } catch {}
    }
    try { knowledgeHub?.close?.(); } catch {}
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
  }
});

test('4. First-run Quick Setup in Scan-Bot configures language/plan/mode/preset and optional background Ollama without blocking', async () => {
  const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
  const tourSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '08-mascot-tour.js'), 'utf8');
  assert.ok(html.includes('id="tunnelTourSetup"'), 'ui.html must include #tunnelTourSetup');
  assert.ok(html.includes('id="tunnelTourSetupApplyBtn"'), 'ui.html must include #tunnelTourSetupApplyBtn');
  assert.ok(html.includes('id="tunnelTourSetupGpuChk"'), 'ui.html must include #tunnelTourSetupGpuChk');

  const makeEl = (id) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    return {
      id,
      hidden: false,
      checked: false,
      textContent: '',
      style: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) || '',
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      trigger: (ev) => { const fn = listeners.get(ev); if (fn) fn(); },
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 200, right: 320, bottom: 200 }),
    };
  };

  const buildHarness = ({ initialState, gpuPayload, hardwareProfile }) => {
    const updates = [];
    const ollamaInstalls = [];
    const cascadePulls = [];
    const liveLangs = [];
    const flashes = [];
    const setupBtns = [
      'uiLanguage:ru', 'uiLanguage:en',
      'subscriptionTier:pro', 'subscriptionTier:ultra',
      'confirmBeforeRun:true', 'confirmBeforeRun:false',
      'preset:eco', 'preset:balance', 'preset:turbo',
    ].map((spec) => {
      const b = makeEl('btn-' + spec);
      b.setAttribute('data-tour-setup', spec);
      return b;
    });
    const els = new Map([
      'tunnelTourOverlay', 'tunnelTourBackdrop', 'tunnelTourSpotlight', 'tunnelTourMascot', 'tunnelTourBubble',
      'tunnelTourProgress', 'tunnelTourTitle', 'tunnelTourBody', 'tunnelTourPicker', 'tunnelTourNav',
      'tunnelTourPrevBtn', 'tunnelTourNextBtn', 'tunnelTourSkipChapterBtn', 'tunnelTourCloseBtn',
      'tunnelTourQuickBtn', 'tunnelTourFullBtn', 'tunnelTourSetup', 'tunnelTourSetupLangLbl',
      'tunnelTourSetupTierLbl', 'tunnelTourSetupModeLbl', 'tunnelTourSetupModeAdvisor', 'tunnelTourSetupModeAuto',
      'tunnelTourSetupPresetLbl', 'tunnelTourSetupPresetEco', 'tunnelTourSetupPresetBal', 'tunnelTourSetupPresetTurbo',
      'tunnelTourSetupGpuRow', 'tunnelTourSetupGpuChk', 'tunnelTourSetupGpuTitle', 'tunnelTourSetupGpuHint',
      'tunnelTourSetupApplyBtn', 'tunnelTourSetupOrLbl',
    ].map((id) => [id, makeEl(id)]));
    els.get('tunnelTourSetup').querySelectorAll = () => setupBtns;
    els.get('tunnelTourOverlay').hidden = true;

    const ctx = {
      Math, Number, String, Boolean, Array, Object, Set,
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      navigator: { webdriver: false },
      localStorage: { getItem: () => null, setItem: () => {} },
      window: { innerWidth: 900, innerHeight: 760, addEventListener: () => {}, requestAnimationFrame: () => 1 },
      document: {
        activeElement: null,
        body: { getAttribute: () => 'cockpit', setAttribute: () => {}, classList: { add: () => {}, remove: () => {} } },
        getElementById: (id) => els.get(id) || null,
        querySelector: () => null,
        addEventListener: () => {},
      },
      currentState: { ...initialState },
      currentHardwareProfile: hardwareProfile || null,
      lastPayloadCache: gpuPayload ? { gpu: gpuPayload } : {},
      UNIFIED_PRESETS: {
        eco: { hw: 'eco', sentinel: 'quiet', intel: 'base', safety: 'light', hookProfile: 'minimal' },
        balance: { hw: 'balanced', sentinel: 'full', intel: 'full', safety: 'standard', hookProfile: 'standard' },
        turbo: { hw: 'max', sentinel: 'max', intel: 'full', safety: 'strict', hookProfile: 'strict' },
      },
      TOGGLE_PRESET_GROUPS: {
        hw: { presets: { eco: { ramSotaEngines: false }, balanced: { ramSotaEngines: true }, max: { ramSotaEngines: true } } },
        sentinel: { presets: { quiet: { sentinelEnabled: false }, full: { sentinelEnabled: true }, max: { sentinelEnabled: true } } },
        intel: { presets: { base: { bayesianRouter: false }, full: { bayesianRouter: true } } },
        safety: { presets: { light: { securityGuard: true }, standard: { securityGuard: true }, strict: { securityGuard: true } } },
      },
      normalizeUiLanguage: (l) => (String(l || '').toLowerCase() === 'en' ? 'en' : 'ru'),
      applyUiLanguageToRenderedPanel: (l) => { liveLangs.push(l); ctx.currentState.uiLanguage = l; },
      updateState: (patch) => { updates.push(patch); return Promise.resolve(true); },
      installOllamaFromPanel: () => { ollamaInstalls.push('install'); return Promise.resolve(); },
      startGpuCascadePull: (mode) => { cascadePulls.push(mode); return Promise.resolve(); },
      flashStatus: (msg) => flashes.push(msg),
    };
    vm.runInNewContext(tourSrc, ctx);
    return { ctx, els, setupBtns, updates, ollamaInstalls, cascadePulls, liveLangs, flashes };
  };

  // Case 1: Fresh install with discrete GPU + no Ollama -> setup visible, GPU row offers Ollama install
  const h1 = buildHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', subscriptionTier: 'pro', confirmBeforeRun: true },
    hardwareProfile: { gpu: { available: true, isDiscrete: true, vendor: 'nvidia', name: 'RTX 4070', totalMb: 12288 }, ollama: { installed: false, running: false } },
  });
  h1.ctx.openMascotTour();
  assert.equal(h1.els.get('tunnelTourSetup').hidden, false, 'Fresh install must display #tunnelTourSetup');
  assert.equal(h1.els.get('tunnelTourSetupGpuRow').hidden, false, 'Usable GPU without Ollama must show GPU opt-in row');
  assert.match(h1.els.get('tunnelTourSetupGpuTitle').textContent, /Ollama/);
  assert.equal(h1.els.get('tunnelTourSetupGpuChk').checked, false, 'GPU install must stay opt-in by default');

  // Toggle options + opt in to Ollama background install -> Apply
  h1.ctx.setMascotSetupField('uiLanguage:en');
  assert.deepEqual(h1.liveLangs, ['en'], 'Language toggle must preview immediately');
  h1.ctx.setMascotSetupField('subscriptionTier:ultra');
  h1.ctx.setMascotSetupField('confirmBeforeRun:false');
  h1.ctx.setMascotSetupField('preset:turbo');
  h1.els.get('tunnelTourSetupGpuChk').checked = true;
  h1.els.get('tunnelTourSetupGpuChk').trigger('change');
  await h1.ctx.applyMascotQuickSetup();

  assert.equal(h1.updates.length, 1, 'Apply must persist all quick-setup settings in a single updateState call');
  assert.equal(h1.updates[0].onboardingCompleted, true);
  assert.equal(h1.updates[0].uiLanguage, 'en');
  assert.equal(h1.updates[0].subscriptionTier, 'ultra');
  assert.equal(h1.updates[0].confirmBeforeRun, false);
  assert.equal(h1.updates[0].hookProfile, 'strict');
  assert.equal(h1.updates[0].gpuEnabled, true);
  assert.deepEqual(h1.ollamaInstalls, ['install'], 'Checked Ollama opt-in must trigger background install');
  assert.equal(h1.els.get('tunnelTourOverlay').hidden, true, 'Apply without course closes overlay');

  // Case 2: Reopened via ? after onboardingCompleted: true -> setup stays hidden (clean tour picker)
  const h2 = buildHarness({
    initialState: { onboardingCompleted: true, uiLanguage: 'ru' },
    hardwareProfile: { gpu: { available: true, isDiscrete: true, totalMb: 16384 }, ollama: { installed: false } },
  });
  h2.ctx.openMascotTour();
  assert.equal(h2.els.get('tunnelTourSetup').hidden, true, 'Reopened tour after onboarding must hide #tunnelTourSetup');

  // Case 3: Ollama installed but models missing -> offers pull_models and applies before launching quick tour
  const h3 = buildHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'en', subscriptionTier: 'pro', confirmBeforeRun: true },
    gpuPayload: {
      hardware: { available: true, isDiscrete: true, vendor: 'nvidia', name: 'RTX 4080', totalMb: 16384 },
      ollama: { installed: true, running: true },
      cascadeStatus: { missingCount: 2, approxMissingDiskGb: 8.4 },
    },
  });
  h3.ctx.openMascotTour();
  assert.equal(h3.els.get('tunnelTourSetupGpuRow').hidden, false);
  assert.match(h3.els.get('tunnelTourSetupGpuTitle').textContent, /Download recommended Ollama models/);
  h3.ctx.setMascotSetupField('preset:eco');
  h3.els.get('tunnelTourSetupGpuChk').checked = true;
  h3.els.get('tunnelTourSetupGpuChk').trigger('change');
  await h3.ctx.startMascotTourCourse('quick');
  assert.equal(h3.updates.length, 1);
  assert.equal(h3.updates[0].hookProfile, 'minimal');
  assert.equal(h3.updates[0].onboardingCompleted, true);
  assert.deepEqual(h3.cascadePulls, ['cascade'], 'Starting tour after opting in must trigger background cascade pull');
  assert.equal(h3.els.get('tunnelTourSetup').hidden, true, 'Setup must hide once running tour starts');

  // Case 4: No discrete GPU -> GPU opt-in row stays hidden
  const h4 = buildHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'en' },
    hardwareProfile: { gpu: { available: false, isDiscrete: false, totalMb: 0 }, ollama: { installed: false } },
  });
  h4.ctx.openMascotTour();
  assert.equal(h4.els.get('tunnelTourSetup').hidden, false);
  assert.equal(h4.els.get('tunnelTourSetupGpuRow').hidden, true, 'Without usable GPU, Ollama row must stay hidden');
});

