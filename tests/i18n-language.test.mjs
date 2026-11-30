import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

registerSuiteLifecycle(test);

import {
  DEFAULT_STATE,
  ALLOWED_STATE_KEYS,
  sanitizeStatePatch,
  normalizeUiLanguageValue,
} from '../sidecars/panel/lib/panel-state-skills.mjs';
import {
  normalizeLang,
  detectOsLocale,
  resolveStateLanguage,
  pickLang,
  detectTextLanguage,
  readActiveUiLanguage,
} from '../core/i18n.mjs';
import { resolveUserLanguage, handleSessionStart, handlePreInvocation } from '../core/hook-runner.mjs';
import { estimateTaskGradeAndThinkingBudget } from '../core/tool-pruner.mjs';
import { resolveActiveModelProfile } from '../core/model-profile.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';
import { recommendProjectSetup, formatProjectSetupReport } from '../core/project-setup-recommender.mjs';
import { buildWpfFloatingHudScript } from '../core/floating-hud.mjs';
import {
  analyzeUiScreenshotLocally,
  generateLocalCommitSummary,
  structureVoiceTranscriptLocally,
} from '../core/gpu/gpu-composer-copilot.mjs';
import { auditAgentEnvironment } from '../core/agent-shield.mjs';
import { checkProjectCompletionInvariants } from '../core/completion-gates.mjs';
import { sanitizeMergedState, runInstall } from '../install.js';
import { createSanitizedDefaultState } from '../scripts/pack-release.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CYRILLIC_RE = /[а-яА-ЯёЁ]/;

test('1. State schema & defaults: fresh installs default to EN, sanitize accepts en/ru only', () => {
  assert.equal(DEFAULT_STATE.uiLanguage, 'en');
  assert.equal(ALLOWED_STATE_KEYS.has('uiLanguage'), true);
  assert.equal(normalizeUiLanguageValue('EN'), 'en');
  assert.equal(normalizeUiLanguageValue('ru'), 'ru');
  assert.equal(normalizeUiLanguageValue('de'), null);

  assert.deepEqual(sanitizeStatePatch({ uiLanguage: 'en' }), { uiLanguage: 'en' });
  assert.deepEqual(sanitizeStatePatch({ uiLanguage: 'ru' }), { uiLanguage: 'ru' });
  assert.deepEqual(sanitizeStatePatch({ uiLanguage: 'fr' }), {});

  const releaseState = createSanitizedDefaultState({});
  assert.equal(releaseState.uiLanguage, 'en');

  assert.equal(sanitizeMergedState({ uiLanguage: 'ru' }).uiLanguage, 'ru');
  assert.equal(sanitizeMergedState({ uiLanguage: 'en' }).uiLanguage, 'en');
});

test('2. Hook-runner & tool-pruner: dynamic EN vs RU SessionStart banner & Pre-Task Gate', async () => {
  assert.equal(resolveUserLanguage({ uiLanguage: 'en' }), 'en');
  assert.equal(resolveUserLanguage({ uiLanguage: 'ru' }), 'ru');
  assert.equal(resolveUserLanguage({}), 'en');

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-i18n-'));
  try {
    const enSession = await handleSessionStart(
      { workspacePath: tmpWs, conversationId: 'i18n-en-sess' },
      { uiLanguage: 'en', repoMap: false, pitfallLedger: false, sessionHandoff: false }
    );
    const enMsg = String(enSession?.systemMessage || enSession?.additionalContext || JSON.stringify(enSession));
    assert.match(enMsg, /EN-Internal \/ EN-Chat/);
    assert.match(enMsg, /100% English/);

    const ruSession = await handleSessionStart(
      { workspacePath: tmpWs, conversationId: 'i18n-ru-sess' },
      { uiLanguage: 'ru', repoMap: false, pitfallLedger: false, sessionHandoff: false }
    );
    const ruMsg = String(ruSession?.systemMessage || ruSession?.additionalContext || JSON.stringify(ruSession));
    assert.match(ruMsg, /EN-Internal \/ RU-Chat/);
    assert.match(ruMsg, /100% Russian/);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }

  const neonEnProfile = resolveActiveModelProfile({ modelName: 'Gemini 4 Neon (Medium)', lang: 'en' });
  const enBudget = estimateTaskGradeAndThinkingBudget(
    'Refactor authentication middleware and update session routes across server.mjs and auth.mjs',
    { uiLanguage: 'en', confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false },
    { modelProfile: neonEnProfile }
  );
  assert.match(enBudget.budgetHint || '', /EN chat/);
  assert.match(enBudget.budgetHint || '', /"Scope"/);
  assert.match(enBudget.budgetHint || '', /"💡 Mode tip"/);
  assert.doesNotMatch(enBudget.budgetHint || '', CYRILLIC_RE);
  assert.doesNotMatch(enBudget.budgetHint || '', /Active Selector:\s*undefined/);

  const argonEnProfile = resolveActiveModelProfile({ modelName: 'Gemini 4 Argon (Medium)', lang: 'en' });
  const enMismatch = estimateTaskGradeAndThinkingBudget(
    'Refactor authentication middleware and update session routes across server.mjs and auth.mjs',
    { uiLanguage: 'en', confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false },
    { modelProfile: argonEnProfile }
  );
  assert.ok(enMismatch.selectorEval?.tipEn, 'Expected EN selector mismatch tipEn');
  assert.match(enMismatch.selectorEval.tipEn, /Mode.*tip/);
  assert.doesNotMatch(enMismatch.selectorEval.tipEn, CYRILLIC_RE);
  assert.doesNotMatch(enMismatch.budgetHint || '', CYRILLIC_RE);

  const neonRuProfile = resolveActiveModelProfile({ modelName: 'Gemini 4 Neon (Medium)', lang: 'ru' });
  const ruBudget = estimateTaskGradeAndThinkingBudget(
    'Refactor authentication middleware and update session routes across server.mjs and auth.mjs',
    { uiLanguage: 'ru', confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false },
    { modelProfile: neonRuProfile }
  );
  assert.match(ruBudget.budgetHint || '', /RU chat/);
  assert.match(ruBudget.budgetHint || '', /"Объём"/);
});

test('3. Panel UI build includes 00-i18n.js and stays in sync', () => {
  const res = buildPanelUi({ checkOnly: true });
  assert.equal(res.ok, true);
  assert.equal(res.inSync, true);
  assert.ok(Array.isArray(res.jsFiles) && res.jsFiles[0] === '00-i18n.js');
});

test('4. Shared i18n helpers: normalizeLang, pickLang, detectTextLanguage, resolveStateLanguage, detectOsLocale', () => {
  assert.equal(normalizeLang('EN-US'), 'en');
  assert.equal(normalizeLang('ru-RU'), 'ru');
  assert.equal(normalizeLang('de', 'en'), 'en');
  assert.equal(pickLang('en', 'RU', 'EN'), 'EN');
  assert.equal(pickLang('ru', 'RU', 'EN'), 'RU');
  assert.equal(detectTextLanguage('Refactor authentication routes'), 'en');
  assert.equal(detectTextLanguage('Исправь маршруты авторизации'), 'ru');
  assert.equal(resolveStateLanguage({}, 'ru'), 'ru');
  assert.equal(resolveStateLanguage({ uiLanguage: 'en' }, 'ru'), 'en');
  assert.equal(detectOsLocale({ LANG: 'en_US.UTF-8' }, ['node', 'install.js']), 'en');
  assert.equal(detectOsLocale({ LANG: 'ru_RU.UTF-8' }, ['node', 'install.js']), 'ru');
  assert.equal(detectOsLocale({ LANG: 'ru_RU.UTF-8' }, ['node', 'install.js', '--lang=en']), 'en');
  assert.equal(detectOsLocale({ LANG: 'en_US.UTF-8', TUNNEL_LANG: 'ru' }, ['node', 'install.js']), 'ru');
});

test('5. Manifests default to pure English without Cyrillic leaks', () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'plugin.json'), 'utf8'));
  const sidecarJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'sidecar.json'), 'utf8'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));

  assert.doesNotMatch(pluginJson.displayName, CYRILLIC_RE);
  assert.doesNotMatch(pluginJson.description, CYRILLIC_RE);
  for (const p of pluginJson.suggestedPrompts || []) {
    assert.doesNotMatch(String(p), CYRILLIC_RE);
  }
  assert.doesNotMatch(sidecarJson.description, CYRILLIC_RE);
  assert.doesNotMatch(pkgJson.description, CYRILLIC_RE);
});

test('6. Core modules emit zero Cyrillic in EN mode (hooks, model-profile, setup, HUD, copilot, shield, gates)', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-i18n-core-'));
  try {
    fs.writeFileSync(path.join(tmpWs, 'package.json'), JSON.stringify({ name: 'sample-app', dependencies: {} }), 'utf8');

    const pre = await handlePreInvocation(
      { hookEventName: 'PreInvocation', workspacePath: tmpWs, conversationId: 'i18n-pre-en', lastUserInput: 'Explain how router works in one file' },
      { uiLanguage: 'en', showBadge: true, confirmBeforeRun: false, thinkingLimiter: true, ramCacheEnabled: false }
    );
    assert.ok(Array.isArray(pre?.injectSteps) && pre.injectSteps.length > 0, 'PreInvocation EN must emit injectSteps');
    const preCtx = pre.injectSteps
      .map((s) => s?.ephemeralMessage || s?.systemMessage?.systemMessage || s?.systemMessage?.metadata?.user_markdown || '')
      .filter(Boolean)
      .join('\n');
    assert.ok(preCtx.trim().length > 0, 'PreInvocation EN injectSteps text must be non-empty');
    assert.doesNotMatch(preCtx, CYRILLIC_RE);

    const preCoding = await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        workspacePath: tmpWs,
        conversationId: 'i18n-pre-en-coding',
        lastUserInput: 'Refactor authentication middleware across server.mjs and auth.mjs',
      },
      { uiLanguage: 'en', showBadge: true, confirmBeforeRun: true, confirmThreshold: 'M', thinkingLimiter: true, ramCacheEnabled: false }
    );
    assert.ok(Array.isArray(preCoding?.injectSteps) && preCoding.injectSteps.length > 0, 'PreInvocation EN coding must emit injectSteps');
    const preCodingCtx = preCoding.injectSteps
      .map((s) => s?.ephemeralMessage || s?.systemMessage?.systemMessage || s?.systemMessage?.metadata?.user_markdown || '')
      .filter(Boolean)
      .join('\n');
    assert.ok(preCodingCtx.trim().length > 0, 'PreInvocation EN coding injectSteps text must be non-empty');
    assert.doesNotMatch(preCodingCtx, CYRILLIC_RE);

    const profile = resolveActiveModelProfile({ modelName: 'Gemini 3.1 Pro (High)', lang: 'en' });
    assert.ok(profile?.displayEn);
    assert.doesNotMatch(String(profile.displayEn), CYRILLIC_RE);

    const setup = recommendProjectSetup({ workspaceRoot: tmpWs, currentState: { uiLanguage: 'en' }, lang: 'en' });
    const setupText = formatProjectSetupReport(setup, 'en');
    const sanitizedSetupText = setupText
      .replaceAll(tmpWs, '<ws>')
      .replaceAll(tmpWs.replace(/\\/g, '/'), '<ws>');
    assert.doesNotMatch(sanitizedSetupText, CYRILLIC_RE);

    const hudScript = buildWpfFloatingHudScript({ lang: 'en' });
    assert.doesNotMatch(hudScript, CYRILLIC_RE);

    const commitRes = await generateLocalCommitSummary({
      diffText: '+const a = 1;\n',
      changedFiles: ['core/a.mjs'],
      cfgOverride: { gpuEnabled: false },
      lang: 'en',
    });
    assert.equal(commitRes.ok, true);
    assert.doesNotMatch(commitRes.commitMessage, CYRILLIC_RE);
    assert.doesNotMatch(commitRes.summaryEn || '', CYRILLIC_RE);

    const voiceEmpty = await structureVoiceTranscriptLocally({ rawTranscript: '', lang: 'en' });
    assert.equal(voiceEmpty.ok, false);
    assert.doesNotMatch(String(voiceEmpty.error || ''), CYRILLIC_RE);

    const visionEmpty = await analyzeUiScreenshotLocally({ imageBase64: '', lang: 'en' });
    assert.equal(visionEmpty.ok, false);
    assert.doesNotMatch(String(visionEmpty.error || ''), CYRILLIC_RE);

    const shieldRes = auditAgentEnvironment({ workspaceRoot: tmpWs, includeGlobal: false, lang: 'en' });
    assert.doesNotMatch(String(shieldRes.summaryEn || ''), CYRILLIC_RE);

    fs.writeFileSync(path.join(tmpWs, 'GATES.md'), '# Gates\n- [ ] G1: Verify EN output\n', 'utf8');
    const gateRes = checkProjectCompletionInvariants(tmpWs, [], { lang: 'en' });
    assert.ok(Array.isArray(gateRes.warnings) && gateRes.warnings.length > 0, 'Expected unmet GATES.md warning in EN mode');
    for (const w of gateRes.warnings) {
      assert.ok(String(w.message || '').trim().length > 0, 'Expected non-empty gate warning message');
      assert.doesNotMatch(String(w.message || ''), CYRILLIC_RE);
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('7. Installer CLI dry-run respects --lang=en and --lang=ru', () => {
  const tmpDest = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-inst-lang-'));
  try {
    const outEn = execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'install.js'), '--dry-run', '--target', tmpDest, '--lang=en'],
      { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    assert.match(outEn, /\[DRY-RUN\] Version:/);
    assert.doesNotMatch(outEn, CYRILLIC_RE);

    const outRu = execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'install.js'), '--dry-run', '--target', tmpDest, '--lang=ru'],
      { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    assert.match(outRu, /\[DRY-RUN\] Версия:/);
  } finally {
    fs.rmSync(tmpDest, { recursive: true, force: true });
  }
});

test('8. Panel UI 00-i18n engine translates all static DOM strings & attributes in ui.html into EN with zero Cyrillic leaks', () => {
  const uiHtml = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '00-i18n.js'), 'utf8');

  const sandbox = { WeakMap, RegExp, Object, String, Number, Array };
  vm.createContext(sandbox);
  vm.runInContext(
    `${i18nSrc}\nglobalThis.__i18nApi = { UI_RU_TO_EN_TEXT, UI_RU_TO_EN_ATTR, translateUiString };`,
    sandbox
  );
  const { UI_RU_TO_EN_TEXT, UI_RU_TO_EN_ATTR, translateUiString } = sandbox.__i18nApi;

  const bodyOnly = uiHtml
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');

  const decodeEntities = (s) => s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

  const missingTexts = [];
  const textSegments = bodyOnly.split(/<[^>]+>/g);
  for (const rawSeg of textSegments) {
    const seg = decodeEntities(rawSeg).trim();
    if (!seg || !CYRILLIC_RE.test(seg)) continue;
    const translated = translateUiString(seg, UI_RU_TO_EN_TEXT);
    if (CYRILLIC_RE.test(translated)) {
      missingTexts.push(seg);
    }
  }

  const missingAttrs = [];
  const attrRe = /\b(?:title|placeholder|data-prompt|alt|aria-label)="([^"]*)"/g;
  let m;
  while ((m = attrRe.exec(bodyOnly)) !== null) {
    const val = decodeEntities(m[1]);
    if (!val || !CYRILLIC_RE.test(val)) continue;
    const translated = translateUiString(val, UI_RU_TO_EN_ATTR);
    if (CYRILLIC_RE.test(translated)) {
      missingAttrs.push(val);
    }
  }

  assert.deepEqual(missingTexts, [], `Untranslated static DOM text segments in ui.html: ${missingTexts.slice(0, 5).join(' | ')}`);
  assert.deepEqual(missingAttrs, [], `Untranslated static DOM attributes in ui.html: ${missingAttrs.slice(0, 5).join(' | ')}`);
});

test('9. AUD-008: readActiveUiLanguage isolates statePath and installedState read/parse failures', (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-i18n-home-'));
  const installedDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'antigravity-model-router');
  const installedState = path.join(installedDir, 'router-state.json');
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;

  try {
    fs.mkdirSync(installedDir, { recursive: true });
    delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    delete process.env.TUNNEL_TEST_STATE_PATH;

    t.mock.method(os, 'homedir', () => tmpHome);

    // Case 1: repo router-state.json throws EBUSY -> must still fall back to installedState ('ru')
    fs.writeFileSync(installedState, JSON.stringify({ uiLanguage: 'ru', hardwareProfiled: true }), 'utf8');
    const repoState = path.resolve(ROOT_DIR, 'router-state.json');
    const origReadFileSync = fs.readFileSync;
    const origExistsSync = fs.existsSync;
    t.mock.method(fs, 'existsSync', (p) => {
      if (path.resolve(String(p)) === repoState) return true;
      return origExistsSync.call(fs, p);
    });
    t.mock.method(fs, 'readFileSync', (p, ...rest) => {
      if (path.resolve(String(p)) === repoState) {
        const err = new Error('EBUSY locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origReadFileSync.call(fs, p, ...rest);
    });
    assert.equal(readActiveUiLanguage(ROOT_DIR), 'ru');

    // Case 2: repo state has valid uiLanguage ('ru', onboardingCompleted:false, hardwareProfiled:false),
    // while installedState is corrupt JSON -> must preserve parsed uiLanguage ('ru') instead of returning 'en'
    t.mock.restoreAll();
    t.mock.method(os, 'homedir', () => tmpHome);
    fs.writeFileSync(installedState, '{broken-installed-json', 'utf8');
    t.mock.method(fs, 'readFileSync', (p, ...rest) => {
      if (path.resolve(String(p)) === repoState) {
        return JSON.stringify({ uiLanguage: 'ru', onboardingCompleted: false, hardwareProfiled: false });
      }
      return origReadFileSync.call(fs, p, ...rest);
    });
    assert.equal(readActiveUiLanguage(ROOT_DIR), 'ru');
  } finally {
    t.mock.restoreAll();
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('10. AUD-747, AUD-748 & AUD-470: U3 quota defaults translate safely, setUiLanguage sequence guards rapid toggles, and __primary_slot__ has pills row', async () => {
  const uiHtml = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '00-i18n.js'), 'utf8');

  // AUD-470: static primary slot must contain .ag-context-pills-row
  const slotMatch = /data-cid="__primary_slot__"[\s\S]{0,4000}?class="ag-context-pills-row"/i.test(uiHtml);
  assert.equal(slotMatch, true, 'Expected .ag-context-pills-row inside __primary_slot__ in built ui.html');

  // Mock DOM and reactive sidecar state for AUD-747 & AUD-748
  const elements = {
    roiQuotaValueLabel: { textContent: '0 ход.' },
    u3TopReserveInline: { textContent: 'всего: 0' },
    roiQuotaAdviceText: { textContent: 'Временные паузы моделей после 429' },
    dynamicTurns: { textContent: '12 ход.' },
  };
  const bodyAttrs = {};
  const flashed = [];
  const pendingSaves = [];

  const sandbox = {
    WeakMap,
    Set,
    RegExp,
    Object,
    String,
    Number,
    Array,
    Promise,
    Math,
    currentState: { uiLanguage: 'ru' },
    flashStatus: (msg) => flashed.push(msg),
    updateState: () => new Promise((resolve) => {
      pendingSaves.push(resolve);
    }),
    document: {
      documentElement: { setAttribute: () => {} },
      body: {
        childNodes: [],
        attributes: [],
        getAttribute: (k) => bodyAttrs[k] || '',
        setAttribute: (k, v) => { bodyAttrs[k] = v; },
      },
      getElementById: (id) => elements[id] || null,
      querySelectorAll: () => [],
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${i18nSrc}\nglobalThis.__testApi = { applyUiLanguageDom, setUiLanguage, getUiLanguage, UI_RU_TO_EN_TEXT };`,
    sandbox
  );
  const { applyUiLanguageDom, setUiLanguage, getUiLanguage, UI_RU_TO_EN_TEXT } = sandbox.__testApi;

  assert.equal(UI_RU_TO_EN_TEXT['0 ход.'], '0 turns');
  assert.equal(UI_RU_TO_EN_TEXT['всего: 0'], 'total: 0');
  assert.equal(UI_RU_TO_EN_TEXT['Временные паузы моделей после 429'], 'Model cooldowns active after 429');

  // AUD-747: translates static placeholders without touching dynamic numbers
  applyUiLanguageDom('en', true);
  assert.equal(elements.roiQuotaValueLabel.textContent, '0 turns');
  assert.equal(elements.u3TopReserveInline.textContent, 'total: 0');
  assert.equal(elements.roiQuotaAdviceText.textContent, 'Model cooldowns active after 429');
  assert.equal(elements.dynamicTurns.textContent, '12 ход.');
  applyUiLanguageDom('ru', true);
  assert.equal(elements.roiQuotaValueLabel.textContent, '0 ход.');

  // AUD-748: rapid RU -> EN (fails) -> RU (fails): must roll back to confirmed baseline 'ru', NOT 'en'
  sandbox.currentState.uiLanguage = 'ru';
  applyUiLanguageDom('ru', true);
  const pEn = setUiLanguage('en');
  const pRu = setUiLanguage('ru');
  assert.equal(pendingSaves.length, 2);
  pendingSaves[0](false);
  pendingSaves[1](false);
  assert.equal(await pEn, false);
  assert.equal(await pRu, false);
  assert.equal(getUiLanguage(), 'ru');
  assert.equal(sandbox.currentState.uiLanguage, 'ru');

  // Rapid EN (slow fail) -> RU (succeeds): stale failure must NOT revert RU or overwrite flashStatus
  pendingSaves.length = 0;
  flashed.length = 0;
  const pEn2 = setUiLanguage('en');
  const pRu2 = setUiLanguage('ru');
  pendingSaves[1](true);
  await pRu2;
  const flashCountAfterRu = flashed.length;
  pendingSaves[0](false);
  await pEn2;
  assert.equal(getUiLanguage(), 'ru');
  assert.equal(sandbox.currentState.uiLanguage, 'ru');
  assert.equal(flashed.length, flashCountAfterRu);
});

test('11. Fresh install auto-detects uiLanguage from --lang/OS locale and upgrades preserve existing uiLanguage', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-inst-autolang-'));
  try {
    const targetRu = path.join(tmpBase, 'fresh-ru');
    const resRu = runInstall({ srcRoot: ROOT_DIR, targetDir: targetRu, silent: true, lang: 'ru' });
    assert.equal(resRu.ok, true);
    const stateRu = JSON.parse(fs.readFileSync(path.join(targetRu, 'router-state.json'), 'utf8'));
    assert.equal(stateRu.uiLanguage, 'ru', 'Fresh install with lang=ru must persist uiLanguage=ru');
    assert.equal(stateRu.onboardingCompleted, false, 'Fresh install must keep onboardingCompleted=false');

    // Upgrade over existing RU install with lang=en must preserve user language
    const resUpgrade = runInstall({ srcRoot: ROOT_DIR, targetDir: targetRu, silent: true, lang: 'en' });
    assert.equal(resUpgrade.ok, true);
    const stateAfterUpgrade = JSON.parse(fs.readFileSync(path.join(targetRu, 'router-state.json'), 'utf8'));
    assert.equal(stateAfterUpgrade.uiLanguage, 'ru', 'Upgrade must never overwrite user-chosen uiLanguage');

    const targetEn = path.join(tmpBase, 'fresh-en');
    const resEn = runInstall({ srcRoot: ROOT_DIR, targetDir: targetEn, silent: true, lang: 'en' });
    assert.equal(resEn.ok, true);
    const stateEn = JSON.parse(fs.readFileSync(path.join(targetEn, 'router-state.json'), 'utf8'));
    assert.equal(stateEn.uiLanguage, 'en', 'Fresh install with lang=en must persist uiLanguage=en');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
