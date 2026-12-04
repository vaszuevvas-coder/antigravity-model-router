import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const HEAD_BODY_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'head-body.html');
const I18N_JS_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '00-i18n.js');
const BUILT_UI_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html');

function extractTagBlock(html, openTagRegex, tagName) {
  const m = openTagRegex.exec(html);
  if (!m) return null;
  const start = m.index;
  const tagRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[1] === '/') {
      depth -= 1;
      if (depth === 0) {
        return html.slice(start, tagRe.lastIndex);
      }
    } else {
      depth += 1;
    }
  }
  return null;
}

function makeFakeElement(tagName, id = '', attrsInit = {}, childNodes = []) {
  const attrs = new Map(Object.entries(attrsInit));
  return {
    nodeType: 1,
    tagName: String(tagName || 'DIV').toUpperCase(),
    id,
    childNodes,
    classList: { toggle() {} },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
  };
}

function makeFakeText(nodeValue) {
  return { nodeType: 3, nodeValue };
}

function loadI18nSandbox(extraGlobals = {}) {
  const i18nSrc = fs.readFileSync(I18N_JS_PATH, 'utf8');
  const bodyEl = extraGlobals.bodyEl || makeFakeElement('BODY', '', {});
  const docEl = makeFakeElement('HTML', '', {});
  const baseGlobals = {
    WeakMap,
    Set,
    RegExp,
    Object,
    String,
    Number,
    Array,
    Boolean,
    Math,
    Promise,
    document: extraGlobals.document || {
      documentElement: docEl,
      body: bodyEl,
      getElementById: () => null,
      querySelectorAll: () => [],
    },
  };
  const merged = Object.assign(baseGlobals, extraGlobals);
  delete merged.bodyEl;
  const ctx = vm.createContext(merged);
  vm.runInContext(
    `${i18nSrc}
globalThis.__i18nTestApi = {
  walkAndTranslateDom,
  applyUiLanguageDom,
  applyUiLanguageToRenderedPanel,
  setUiLanguage,
  getUiLanguage,
  syncConfirmedUiLanguageBaseline,
  UI_RU_TO_EN_TEXT,
  UI_RU_TO_EN_ATTR,
  getInternalState: () => ({
    currentUiLanguage,
    _lastAppliedUiLang,
    _uiLangInFlightCount,
    _lastConfirmedUiLanguage,
    _uiLangConfirmedBaseline,
  }),
};`,
    ctx
  );
  return { ctx, api: ctx.__i18nTestApi, bodyEl };
}

test('AUD-984: role="tablist" in full guard rail wraps only the 5 gdFullBtn-* role="tab" buttons, excluding non-tab actions', () => {
  for (const [label, filePath] of [
    ['head-body.html', HEAD_BODY_PATH],
    ['ui.html', BUILT_UI_PATH],
  ]) {
    const html = fs.readFileSync(filePath, 'utf8');
    const railBlock = extractTagBlock(html, /<div\b[^>]*class="gd-full-rail"[^>]*>/i, 'div');
    assert.ok(railBlock, `${label}: .gd-full-rail block must exist`);
    assert.match(railBlock, /^<div\b[^>]*role="toolbar"/i, `${label}: .gd-full-rail must keep role="toolbar"`);

    const buttonsContainer = extractTagBlock(railBlock, /<div\b[^>]*id="fullGuardButtons"[^>]*>/i, 'div');
    assert.ok(buttonsContainer, `${label}: #fullGuardButtons container must exist`);
    const buttonsOpenTag = buttonsContainer.match(/^<div\b[^>]*>/i)?.[0] || '';
    assert.doesNotMatch(
      buttonsOpenTag,
      /\brole="tablist"/i,
      `${label}: #fullGuardButtons must NOT have role="tablist" when it contains non-tab controls`
    );

    const tablistBlock = extractTagBlock(railBlock, /<div\b[^>]*role="tablist"[^>]*>/i, 'div');
    assert.ok(tablistBlock, `${label}: a dedicated role="tablist" container must exist inside .gd-full-rail`);

    const tabButtonOpenTags = [...tablistBlock.matchAll(/<button\b[^>]*>/gi)].map((m) => m[0]);
    assert.equal(tabButtonOpenTags.length, 5, `${label}: role="tablist" must contain exactly the 5 gdFullBtn-* tabs`);
    for (const tag of tabButtonOpenTags) {
      assert.match(tag, /\bid="gdFullBtn-(?:bugs|shield|instincts|risks|env)"/, `${label}: unexpected button inside tablist: ${tag}`);
      assert.match(tag, /\brole="tab"/, `${label}: every button inside tablist must declare role="tab": ${tag}`);
    }
    assert.doesNotMatch(tablistBlock, /\bid="fullGuardActivePill"/, `${label}: decorative active pill must live outside role="tablist"`);
    assert.doesNotMatch(tablistBlock, /\bid="smartBannerDoctorBtn"/, `${label}: #smartBannerDoctorBtn must live outside role="tablist"`);
    assert.doesNotMatch(tablistBlock, /\bid="btnFullGuardAuditAll"/, `${label}: #btnFullGuardAuditAll must live outside role="tablist"`);
    assert.doesNotMatch(tablistBlock, /\bid="btnFullGuardDeepAudit"/, `${label}: #btnFullGuardDeepAudit must live outside role="tablist"`);

    // Non-tab buttons remain inside .gd-full-rail[role="toolbar"] and #fullGuardButtons (preserves sliding pill + e2e locator)
    assert.match(buttonsContainer, /\bid="smartBannerDoctorBtn"/, `${label}: #smartBannerDoctorBtn must remain inside #fullGuardButtons`);
    assert.match(buttonsContainer, /\bid="btnFullGuardAuditAll"/, `${label}: #btnFullGuardAuditAll must remain inside #fullGuardButtons`);
    assert.match(buttonsContainer, /\bid="btnFullGuardDeepAudit"/, `${label}: #btnFullGuardDeepAudit must remain inside #fullGuardButtons`);
  }
});

test('AUD-983: ROI layer filter buttons use phrasing <span> elements instead of <div> inside <button> and declare initial aria-pressed="false"', () => {
  for (const [label, filePath] of [
    ['head-body.html', HEAD_BODY_PATH],
    ['ui.html', BUILT_UI_PATH],
  ]) {
    const html = fs.readFileSync(filePath, 'utf8');
    const gridBlock = extractTagBlock(html, /<div\b[^>]*id="metricSavedBreakdownGrid"[^>]*>/i, 'div');
    assert.ok(gridBlock, `${label}: #metricSavedBreakdownGrid must exist`);

    const layerBtnBlocks = [...gridBlock.matchAll(/<button\b[^>]*class="[^"]*stats-u3-layer-btn[^"]*"[^>]*>[\s\S]*?<\/button>/gi)].map((m) => m[0]);
    assert.equal(layerBtnBlocks.length, 3, `${label}: must find all 3 ROI layer filter buttons (RAM, CPU, GPU)`);

    for (const btnHtml of layerBtnBlocks) {
      const openTag = btnHtml.match(/^<button\b[^>]*>/i)?.[0] || '';
      assert.match(openTag, /\baria-pressed="false"/, `${label}: ROI layer button must declare initial aria-pressed="false": ${openTag}`);
      assert.doesNotMatch(btnHtml, /<div\b/i, `${label}: <button> must not contain invalid <div> flow elements`);
      assert.match(btnHtml, /<span\b[^>]*class="stats-u3-layer-top"/, `${label}: top row must use <span class="stats-u3-layer-top">`);
      assert.match(btnHtml, /<span\b[^>]*class="stats-u3-layer-bottom"/, `${label}: bottom row must use <span class="stats-u3-layer-bottom">`);
    }
  }
});

test('AUD-982: unwired #bugsTopCountBarriers placeholder is removed while wired #bugsTopCountSentinel remains', () => {
  for (const [label, filePath] of [
    ['head-body.html', HEAD_BODY_PATH],
    ['ui.html', BUILT_UI_PATH],
  ]) {
    const html = fs.readFileSync(filePath, 'utf8');
    const topBar = extractTagBlock(html, /<div\b[^>]*id="bugsTopViewBar"[^>]*>/i, 'div');
    assert.ok(topBar, `${label}: #bugsTopViewBar must exist`);
    assert.match(topBar, /\bid="bugsTopCountSentinel"/, `${label}: wired #bugsTopCountSentinel must remain`);
    assert.doesNotMatch(topBar, /\bid="bugsTopCountBarriers"/, `${label}: unwired #bugsTopCountBarriers placeholder must be removed`);
  }
});

test('AUD-998: walkAndTranslateDom translates newly mutated RU dictionary attributes and dynamic text nodes without early continue leak', () => {
  const collapseBtn = makeFakeElement('BUTTON', 'btnCollapseCard', {
    title: 'Скрыть содержимое блока',
    'aria-label': 'Скрыть содержимое блока',
  });
  const dynBadgeText = makeFakeText('Ожидание');
  const dynBadge = makeFakeElement('SPAN', 'ramUnitStateBadge', {}, [dynBadgeText]);
  const bodyEl = makeFakeElement('BODY', '', {}, [collapseBtn, dynBadge]);

  const { api } = loadI18nSandbox({ bodyEl });

  // Initial pass in EN translates initial RU dictionary values
  api.applyUiLanguageDom('en', true);
  const firstEnTitle = collapseBtn.getAttribute('title');
  assert.equal(/[А-Яа-яЁё]/.test(firstEnTitle), false, 'initial title must translate to EN');
  assert.equal(/[А-Яа-яЁё]/.test(dynBadgeText.nodeValue), false, 'initial dynamic badge must translate to EN');

  // JS mutates attribute & dynamic node to DIFFERENT RU dictionary strings
  collapseBtn.setAttribute('title', 'Показать содержимое блока');
  collapseBtn.setAttribute('aria-label', 'Показать содержимое блока');
  dynBadgeText.nodeValue = 'Проверка';

  // Next EN pass must NOT skip re-registering & translating the mutated RU dictionary strings
  api.applyUiLanguageDom('en', true);
  assert.equal(
    /[А-Яа-яЁё]/.test(collapseBtn.getAttribute('title')),
    false,
    `mutated RU dictionary title must translate to EN, got "${collapseBtn.getAttribute('title')}"`
  );
  assert.equal(
    /[А-Яа-яЁё]/.test(collapseBtn.getAttribute('aria-label')),
    false,
    `mutated RU dictionary aria-label must translate to EN, got "${collapseBtn.getAttribute('aria-label')}"`
  );
  assert.notEqual(collapseBtn.getAttribute('title'), firstEnTitle, 'must reflect new dictionary entry, not old cached one');
  assert.equal(
    /[А-Яа-яЁё]/.test(dynBadgeText.nodeValue),
    false,
    `mutated RU dictionary dynamic text node must translate to EN, got "${dynBadgeText.nodeValue}"`
  );

  // Switching back to RU restores the NEW Russian strings
  api.applyUiLanguageDom('ru', true);
  assert.equal(collapseBtn.getAttribute('title'), 'Показать содержимое блока');
  assert.equal(dynBadgeText.nodeValue, 'Проверка');

  // Mutating to non-dictionary live values must remain untouched
  collapseBtn.setAttribute('title', 'Ошибок: 7 (динамический текст)');
  dynBadgeText.nodeValue = '128 МБ live';
  api.applyUiLanguageDom('en', true);
  assert.equal(collapseBtn.getAttribute('title'), 'Ошибок: 7 (динамический текст)');
  assert.equal(dynBadgeText.nodeValue, '128 МБ live');
});

test('AUD-1001: I18N_DYNAMIC_NODE_IDS translates nested trigger label spans inside hardware limit buttons', () => {
  const ramText = makeFakeText('4 ГБ');
  const gpuText = makeFakeText('4 ГБ');
  const cpuText = makeFakeText('6 пот.');
  const btnRam = makeFakeElement('BUTTON', 'btn-ramBudgetMain', {}, [
    makeFakeElement('SPAN', '', { class: 'lg-select-trigger-text' }, [ramText]),
    makeFakeElement('SVG', '', {}),
  ]);
  const btnGpu = makeFakeElement('BUTTON', 'btn-gpuVramCap', {}, [
    makeFakeElement('SPAN', '', { class: 'lg-select-trigger-text' }, [gpuText]),
  ]);
  const btnCpu = makeFakeElement('BUTTON', 'btn-cpuThreadsCap', {}, [
    makeFakeElement('SPAN', '', { class: 'lg-select-trigger-text' }, [cpuText]),
  ]);
  const bodyEl = makeFakeElement('BODY', '', {}, [btnRam, btnGpu, btnCpu]);

  const { api } = loadI18nSandbox({ bodyEl });

  api.applyUiLanguageDom('en', true);
  assert.equal(ramText.nodeValue, '4 GB', 'btn-ramBudgetMain nested span must translate to 4 GB');
  assert.equal(gpuText.nodeValue, '4 GB', 'btn-gpuVramCap nested span must translate to 4 GB');
  assert.equal(cpuText.nodeValue, '6 thr.', 'btn-cpuThreadsCap nested span must translate to 6 thr.');

  api.applyUiLanguageDom('ru', true);
  assert.equal(ramText.nodeValue, '4 ГБ');
  assert.equal(gpuText.nodeValue, '4 ГБ');
  assert.equal(cpuText.nodeValue, '6 пот.');

  // Live non-dictionary update inside nested span must NOT be clobbered
  ramText.nodeValue = '16 GB custom';
  api.applyUiLanguageDom('en', true);
  assert.equal(ramText.nodeValue, '16 GB custom');
  api.applyUiLanguageDom('ru', true);
  assert.equal(ramText.nodeValue, '16 GB custom');
});

test('AUD-999: applyUiLanguageDom invokes hideCustomTooltip on initial EN boot and forced re-walks so stashed RU titles translate', () => {
  const hoveredBtn = makeFakeElement('BUTTON', 'btnTheme', {});
  let stashedTitle = 'Переключить тему';
  let hideCalls = 0;

  const bodyEl = makeFakeElement('BODY', '', {}, [hoveredBtn]);
  const { api } = loadI18nSandbox({
    bodyEl,
    hideCustomTooltip() {
      hideCalls += 1;
      if (stashedTitle !== null) {
        hoveredBtn.setAttribute('title', stashedTitle);
        stashedTitle = null;
      }
    },
  });

  // Initial EN boot: currentUiLanguage starts as 'en', _lastAppliedUiLang starts as ''
  api.applyUiLanguageDom('en');
  assert.equal(hideCalls, 1, 'hideCustomTooltip must run on initial EN boot even when valid === currentUiLanguage');
  assert.equal(
    /[А-Яа-яЁё]/.test(hoveredBtn.getAttribute('title') || ''),
    false,
    `stashed RU title must be restored & translated on initial EN boot, got "${hoveredBtn.getAttribute('title')}"`
  );

  // Redundant no-op call (alreadyApplied === true and same language) should NOT flicker/hide tooltip
  api.applyUiLanguageDom('en');
  assert.equal(hideCalls, 1, 'alreadyApplied no-op call must not unnecessarily hide tooltip');

  // Forced re-walk with same language must also flush stashed RU titles before walking DOM
  hoveredBtn.removeAttribute('title');
  stashedTitle = 'Показать содержимое блока';
  api.applyUiLanguageDom('en', true);
  assert.equal(hideCalls, 2, 'forced re-walk must invoke hideCustomTooltip before walkAndTranslateDom');
  assert.equal(
    /[А-Яа-яЁё]/.test(hoveredBtn.getAttribute('title') || ''),
    false,
    `stashed RU title must be translated on forced re-walk, got "${hoveredBtn.getAttribute('title')}"`
  );
});

test('AUD-997: unsaved applyUiLanguageToRenderedPanel preview does not corrupt confirmed language baseline via renderPayload', async () => {
  let resolveSave;
  const bodyEl = makeFakeElement('BODY', '', {});
  const sandbox = loadI18nSandbox({
    bodyEl,
    currentState: { uiLanguage: 'ru' },
    lastPayloadCache: { state: { uiLanguage: 'ru' } },
    renderPayload(payload) {
      sandbox.ctx.currentState = payload.state;
      sandbox.api.syncConfirmedUiLanguageBaseline(payload.state.uiLanguage);
    },
    updateState() {
      return new Promise((resolve) => {
        resolveSave = resolve;
      });
    },
  });

  // Server confirmed baseline is 'ru'
  sandbox.api.syncConfirmedUiLanguageBaseline('ru');
  assert.equal(sandbox.api.getInternalState()._lastConfirmedUiLanguage, 'ru');

  // Quick Setup previews 'en' without saving (_uiLangInFlightCount === 0)
  sandbox.api.applyUiLanguageToRenderedPanel('en');
  assert.equal(sandbox.api.getInternalState()._lastConfirmedUiLanguage, 'ru', 'preview must NOT corrupt _lastConfirmedUiLanguage');
  assert.equal(sandbox.api.getInternalState()._uiLangConfirmedBaseline, 'ru', 'preview must NOT corrupt _uiLangConfirmedBaseline');

  // Subsequent failed setUiLanguage('en') must roll back to confirmed 'ru', not preview 'en'
  const p = sandbox.api.setUiLanguage('en');
  resolveSave(false);
  const ok = await p;
  assert.equal(ok, false);
  assert.equal(sandbox.api.getUiLanguage(), 'ru');
  assert.equal(sandbox.ctx.currentState.uiLanguage, 'ru');
});

test('AUD-995: applyUiLanguageToRenderedPanel preserves newer currentState fields over stale lastPayloadCache.state', () => {
  const bodyEl = makeFakeElement('BODY', '', {});
  const renderedPayloads = [];
  const sandbox = loadI18nSandbox({
    bodyEl,
    currentState: {
      uiLanguage: 'ru',
      onboardingCompleted: true,
      subscriptionTier: 'ultra',
      debugLogMode: true,
    },
    lastPayloadCache: {
      state: {
        uiLanguage: 'ru',
        onboardingCompleted: false,
        subscriptionTier: 'pro',
        cachedOnlyField: 'keep-me',
      },
      telemetry: { totalSaved: 100 },
    },
    renderPayload(p) {
      renderedPayloads.push(p);
      sandbox.ctx.currentState = p.state;
    },
  });

  sandbox.api.applyUiLanguageToRenderedPanel('en');
  assert.equal(renderedPayloads.length, 1);
  assert.equal(sandbox.ctx.currentState.uiLanguage, 'en');
  assert.equal(sandbox.ctx.currentState.onboardingCompleted, true, 'newer currentState.onboardingCompleted must win over stale lastPayloadCache.state');
  assert.equal(sandbox.ctx.currentState.subscriptionTier, 'ultra', 'newer currentState.subscriptionTier must win over stale lastPayloadCache.state');
  assert.equal(sandbox.ctx.currentState.debugLogMode, true, 'newer currentState.debugLogMode must be preserved');
  assert.equal(sandbox.ctx.currentState.cachedOnlyField, 'keep-me', 'extra cached state fields must still be retained underneath');

  // Also ensure calling applyUiLanguageToRenderedPanel without global currentState does not throw ReferenceError
  const isolated = loadI18nSandbox({
    bodyEl: makeFakeElement('BODY', '', {}),
    renderPayload() {},
  });
  assert.doesNotThrow(() => isolated.api.applyUiLanguageToRenderedPanel('en'));
});

test('AUD-996: setUiLanguage does not leak _uiLangInFlightCount or detach savePromise when sync code throws before await', async () => {
  // Case 1: updateState throws synchronously
  const s1 = loadI18nSandbox({
    currentState: { uiLanguage: 'ru' },
    updateState() {
      throw new Error('sync updateState boom');
    },
  });
  await assert.rejects(() => s1.api.setUiLanguage('en'), /sync updateState boom/);
  assert.equal(s1.api.getInternalState()._uiLangInFlightCount, 0, '_uiLangInFlightCount must reset to 0 after sync updateState throw');
  s1.api.syncConfirmedUiLanguageBaseline('en');
  assert.equal(s1.api.getInternalState()._lastConfirmedUiLanguage, 'en', 'baseline sync must still work after sync throw');

  // Case 2: flashStatus throws synchronously AFTER updateState returns a rejecting promise
  let rejectSave;
  const s2 = loadI18nSandbox({
    currentState: { uiLanguage: 'ru' },
    updateState() {
      return new Promise((_, reject) => {
        rejectSave = reject;
      });
    },
    flashStatus() {
      throw new Error('sync flashStatus boom');
    },
  });
  const callPromise = s2.api.setUiLanguage('en');
  // Reject savePromise asynchronously; must be awaited & handled without unhandledRejection
  setTimeout(() => rejectSave(new Error('network fail')), 5);
  await assert.rejects(() => callPromise, /sync flashStatus boom/);
  assert.equal(s2.api.getInternalState()._uiLangInFlightCount, 0, '_uiLangInFlightCount must reset to 0 after sync flashStatus throw');
  s2.api.syncConfirmedUiLanguageBaseline('ru');
  assert.equal(s2.api.getInternalState()._lastConfirmedUiLanguage, 'ru', 'baseline sync must remain functional');
});
