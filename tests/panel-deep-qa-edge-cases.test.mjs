import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { buildPanelUi } from '../core/panel-ui-builder.mjs';
import { structureVoiceTranscriptLocally } from '../core/gpu/gpu-composer-copilot.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';
import { readDebugLogEntries } from '../core/debug-logger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

registerSuiteLifecycle(test);

function extractJsBlock(src, startRe, endRe) {
  const startMatch = startRe.exec(src);
  assert.ok(startMatch, `Start anchor not found: ${startRe}`);
  const rest = src.slice(startMatch.index);
  const endMatch = endRe.exec(rest);
  assert.ok(endMatch, `End anchor not found: ${endRe}`);
  return rest.slice(0, endMatch.index);
}

test('1. Smart Composer RAG Markdown shields inline/fenced code against ** corruption and placeholder injection', () => {
  const compSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'panel', 'ui-src', 'js', '06-smart-composer.js'), 'utf8');
  const mdBlock = extractJsBlock(compSrc, /function formatSafeLocalRagMarkdown\(/, /\n\s*function renderLocalRagMessages\(/);

  const ctx = vm.createContext({
    escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    },
  });
  vm.runInContext(mdBlock, ctx);

  // Double ** inside separate inline code spans must NOT create cross-tag <strong>
  const expHtml = ctx.formatSafeLocalRagMarkdown('Сравни `2 ** 8` и `2 ** 16` и маски `**/*.mjs` и `**/*.js`');
  assert.equal(expHtml.includes('<strong>'), false, 'Inline code ** must not trigger bold across spans');
  assert.equal((expHtml.match(/<code class="rag-inline-code">/g) || []).length, 4);

  // Null-byte placeholder injection attempt must be neutralized
  const injHtml = ctx.formatSafeLocalRagMarkdown('Префикс \x00CB0\x00 и блок:\n```js\nrealCode()\n```');
  assert.equal(injHtml.includes('\x00'), false);
  assert.ok(injHtml.indexOf('CB0') < injHtml.indexOf('realCode()'), 'Code block must stay in original position');

  // Single-line fenced block and CRLF normalization
  const crlfHtml = ctx.formatSafeLocalRagMarkdown('Пример:\r\n```js\r\nconst a = 1;\r\n```');
  assert.equal(crlfHtml.includes('\r'), false);
  assert.ok(crlfHtml.includes('<pre class="rag-code-block"><code>const a = 1;</code></pre>'));

  const singleFenceHtml = ctx.formatSafeLocalRagMarkdown('```const oneLine = true;```');
  assert.ok(singleFenceHtml.includes('<pre class="rag-code-block"><code>const oneLine = true;</code></pre>'));
});

test('2. Smart Composer @-menu keyboard navigation, RAG RU<->EN dynamic meta, and Vision/Commit clear race guards', async () => {
  const uiSync = buildPanelUi({ repoRoot: REPO_ROOT, checkOnly: true });
  assert.equal(uiSync.ok, true, 'ui.html must stay in sync with ui-src');

  const uiHtml = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'panel', 'ui.html'), 'utf8');
  assert.ok(uiHtml.includes('id="smartComposerInput" class="composer-textarea" rows="4" maxlength="32000"'));

  const i18nSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'panel', 'ui-src', 'js', '00-i18n.js'), 'utf8');
  for (const ruKey of [
    'Включить или выключить быстрый кэш проекта в оперативной памяти (In-RAM)',
    'Включить In-RAM кэш',
    'Память In-RAM: держит разобранные файлы, AST-карту и зависимости проекта в ОЗУ для срезов <1 мс.',
    'Видеомодель GPU (Ollama): локальное сжатие логов, поиск по смыслу и ревью диффов без расхода облачной квоты.',
    'Потоки CPU: пул фоновых воркеров для индекса триграмм BM25F, ранжирования поиска и микро-тестов.',
  ]) {
    assert.ok(i18nSrc.includes(ruKey), `00-i18n.js must translate "${ruKey}"`);
  }

  const compSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'panel', 'ui-src', 'js', '06-smart-composer.js'), 'utf8');
  const fullBlock = extractJsBlock(compSrc, /let _smartGhostText = '';/, /\n\s*document\.addEventListener\('input'/);

  let curLang = 'ru';
  const abortCalls = [];
  let resolveVision = null;
  let resolveCommit = null;

  const makeEl = (id, tag = 'div') => ({
    id,
    tagName: tag.toUpperCase(),
    value: '',
    _tc: '',
    get textContent() { return this._tc; },
    set textContent(v) { this._tc = String(v ?? ''); if (this._tc === '') this.children = []; },
    innerHTML: '',
    className: '',
    disabled: false,
    selectionStart: 0,
    selectionEnd: 0,
    scrollTop: 0,
    scrollHeight: 60,
    clientWidth: 400,
    style: { display: 'none', height: '56px', setProperty() {} },
    children: [],
    listeners: {},
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      toggle(c, f) { if (f === undefined) { if (this._s.has(c)) this._s.delete(c); else this._s.add(c); } else if (f) this._s.add(c); else this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k] ?? null; },
    appendChild(ch) { this.children.push(ch); return ch; },
    focus() {},
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    querySelectorAll() { return []; },
  });

  const els = new Map();
  for (const id of [
    'smartComposerInput', 'composerMirror', 'composerMirrorTyped', 'composerMirrorGhost',
    'composerGhostTabPill', 'btnClearComposer', 'composerAtMenu', 'localRagChatBox',
    'localRagMessages', 'localRagMetaLabel', 'btnAskLocalRag', 'composerHintText',
    'btnAnalyzeVision', 'btnPrepareCommit', 'composerImagePreviewBar', 'composerImageThumb',
  ]) {
    els.set(id, makeEl(id));
  }

  let sentCount = 0;
  const ctx = vm.createContext({
    AbortController,
    setTimeout,
    clearTimeout,
    Promise,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    L: (ru, en) => (curLang === 'ru' ? ru : en),
    isRu: () => curLang === 'ru',
    pickText: (o, ruK, enK, fb = '') => (curLang === 'ru' ? (o?.[ruK] || o?.[enK] || fb) : (o?.[enK] || o?.[ruK] || fb)),
    escapeHtml: (s) => String(s || ''),
    currentState: { gpuEnabled: true },
    document: {
      activeElement: els.get('smartComposerInput'),
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      createElement: (tag) => makeEl('', tag),
    },
    window: {},
    dispatchPromptToChatDetailed: async () => { sentCount += 1; return { sent: true }; },
    panelFetch: (url, opts) => {
      if (url === '/api/local-chat/abort') {
        abortCalls.push(JSON.parse(opts.body));
        return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
      }
      if (url === '/api/local-chat') {
        return new Promise(() => {}); // stays pending until aborted
      }
      if (url === '/api/composer/vision') {
        return new Promise((r) => {
          resolveVision = () => r({
            ok: true,
            json: async () => ({ ok: true, analysisRu: 'Анализ', promptPatchRu: 'Патч', model: 'qwen3.5:9b' }),
          });
        });
      }
      if (url === '/api/sentinel') {
        return new Promise((r) => {
          resolveCommit = () => r({
            ok: true,
            json: async () => ({ ok: true, preCommit: { ok: true, readyToCommit: true, commitMessage: 'fix: ui' } }),
          });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, items: [] }) });
    },
  });

  vm.runInContext(fullBlock, ctx);
  ctx.initSmartComposerWidget();

  // A) @-menu ArrowDown + Enter picks second @-item instead of sending prompt
  const inp = els.get('smartComposerInput');
  inp.value = 'Проверь @safe';
  inp.selectionStart = inp.value.length;
  inp.selectionEnd = inp.value.length;
  ctx.renderComposerAtMenu([
    { token: '@file:core/first.mjs', detail: 'first' },
    { token: '@file:core/safe-json.mjs', detail: 'second' },
  ]);
  assert.equal(ctx.isComposerAtMenuOpen(), true);
  for (const fn of inp.listeners.keydown || []) {
    fn({ key: 'ArrowDown', preventDefault() {} });
    fn({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, preventDefault() {} });
  }
  assert.equal(sentCount, 0, 'Enter inside open @-menu must NOT dispatch incomplete prompt');
  assert.equal(inp.value, 'Проверь @file:core/safe-json.mjs ');
  assert.equal(ctx.isComposerAtMenuOpen(), false);

  // B) Mid-flight RAG clear sends /api/local-chat/abort with requestId and clears loading status
  inp.value = 'Что делает safeReadJsonSync?';
  void ctx.askLocalRagChat();
  assert.ok(els.get('composerHintText').className.includes('is-status-info'));
  ctx.clearLocalRagChat();
  assert.equal(abortCalls.length, 1, 'clearLocalRagChat must notify /api/local-chat/abort');
  assert.match(abortCalls[0].requestId, /^lc-/);
  assert.equal(els.get('composerHintText').className, 'composer-shortcuts');

  // C) Vision & Commit races do not resurrect cleared chat or input
  vm.runInContext(`_composerAttachedImageB64 = 'data:image/png;base64,AAA=';`, ctx);
  inp.value = '';
  const visP = ctx.analyzeComposerScreenshot();
  ctx.clearComposerScreenshot();
  ctx.clearLocalRagChat();
  resolveVision();
  await visP;
  assert.equal(vm.runInContext('_localRagHistory.length', ctx), 0);
  assert.equal(inp.value, '');

  const comP = ctx.prepareLocalCommit();
  ctx.clearLocalRagChat();
  resolveCommit();
  await comP;
  assert.equal(vm.runInContext('_localRagHistory.length', ctx), 0);

  // D) RU <-> EN dynamically re-renders RAG meta and header
  vm.runInContext(`
    _localRagLastHeaderMeta = { model: 'qwen3.5:9b', numCtxUsed: 6144 };
    _localRagHistory.push({
      role: 'assistant',
      content: 'Ответ',
      model: 'qwen3.5:9b',
      contextTokensEst: 2048,
      latencyMs: 1200,
      grounding: { grounded: true, verifiedFiles: ['a.mjs'], verifiedSymbols: [] },
    });
  `, ctx);
  curLang = 'en';
  ctx.renderLocalRagMessages();
  ctx.syncLocalRagMetaHeader();
  assert.equal(els.get('localRagMetaLabel').textContent, 'qwen3.5:9b · ctx 6144 · 0 cloud tok');
  const renderedHead = els.get('localRagMessages').children[0].children[0];
  const metaTextEn = renderedHead.children[1].textContent;
  assert.equal(/[А-Яа-яЁё]/.test(metaTextEn), false, `Expected EN meta badge, got: ${metaTextEn}`);
  assert.ok(metaTextEn.includes('2048 ctx tok'));
});

test('3. Voice dictation prompt enforces Russian output when lang=ru and verbose panel server logs key actions', async () => {
  let capturedSystemPrompt = '';
  const voiceRes = await structureVoiceTranscriptLocally({
    rawTranscript: 'ну короче проверь файл core/safe-json.mjs на блокировки',
    workspaceFiles: ['core/safe-json.mjs'],
    lang: 'ru',
    cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' },
    httpJsonFn: async (_method, reqPath, body) => {
      if (reqPath === '/api/chat') {
        capturedSystemPrompt = body?.messages?.[0]?.content || '';
        return {
          ok: true,
          data: { message: { content: JSON.stringify({ structuredPrompt: 'Проверь файл `core/safe-json.mjs` на гонки блокировок.' }) } },
        };
      }
      return { ok: true, data: { models: [] } };
    },
  });
  assert.equal(voiceRes.ok, true);
  assert.equal(voiceRes.viaGpu, true);
  assert.match(capturedSystemPrompt, /IN RUSSIAN/i);

  // Verify verbose debug logger captures state_updated and chat_send on server.mjs
  class MiniApp {
    constructor() { this.apis = new Map(); this.server = null; }
    page() {}
    api(p, h, m = 'POST') {
      if (!this.apis.has(p)) this.apis.set(p, new Map());
      this.apis.get(p).set(m.toUpperCase(), h);
    }
    run() {
      this.server = http.createServer();
      return this.server;
    }
    close() { return Promise.resolve(); }
  }

  const tmpDir = makeTempDir('amr-deep-qa-');
  const prevMode = process.env.TUNNEL_DEBUG_LOG;
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  process.env.TUNNEL_DEBUG_LOG = 'verbose';
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  process.env.TUNNEL_TEST_STATE_PATH = path.join(tmpDir, 'router-state.json');
  process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, '.cache');
  let app = null;
  try {
    app = await startSidecarPanel({ SidecarAppClass: MiniApp, pluginRoot: tmpDir });
    const authReq = { method: 'POST', headers: { origin: 'http://127.0.0.1:3000', 'x-router-panel': 'antigravity-v38' } };
    await app.apis.get('/api/state').get('POST')({ showBadge: true, fast: true }, authReq);
    const chatRes = await app.apis.get('/api/chat-send').get('POST')({ message: 'Тест записи лога' }, authReq);
    assert.equal(chatRes.ok, false, 'Isolated test must not dispatch a real Antigravity chat');
    assert.equal(chatRes.code, 'NO_AGENTAPI_ENV');

    const logData = readDebugLogEntries({ pluginRoot: tmpDir, limit: 20, level: 'all' });
    const events = logData.entries.map((e) => e.event);
    assert.ok(events.includes('state_updated'), 'Verbose mode must log state_updated');
    assert.ok(events.includes('chat_send'), 'Verbose mode must log chat_send');
  } finally {
    if (prevMode === undefined) delete process.env.TUNNEL_DEBUG_LOG;
    else process.env.TUNNEL_DEBUG_LOG = prevMode;
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    if (app) await app.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
    } catch {}
  }
});
