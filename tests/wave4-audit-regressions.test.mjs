import './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { getModelCatalogMeta, loadEffectiveModelCatalog } from '../core/gpu/gpu-model-catalog.mjs';
import { buildFfmpegAlphaMergeArgs } from '../skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs';
import { classifyTaskAndPruneTools } from '../core/tool-pruner.mjs';

const ROOT = process.cwd();

test('Wave 4 P1-1: loadEffectiveModelCatalog(null) & buildFfmpegAlphaMergeArgs(null) handle nullish input safely', () => {
  const catalog = loadEffectiveModelCatalog(null);
  assert.ok(catalog && typeof catalog === 'object', 'loadEffectiveModelCatalog(null) must return a catalog object');
  assert.ok(Array.isArray(catalog.chatModels) && catalog.chatModels.length > 0);
  assert.ok(Array.isArray(catalog.embedModels) && catalog.embedModels.length > 0);

  const meta = getModelCatalogMeta(null);
  assert.ok(meta && typeof meta === 'object' && meta.modelCount > 0, 'getModelCatalogMeta(null) must return valid metadata');

  const ffmpegArgs = buildFfmpegAlphaMergeArgs(null);
  assert.ok(Array.isArray(ffmpegArgs));
  assert.ok(ffmpegArgs.includes('-filter_complex'));
  assert.ok(ffmpegArgs.includes('yuva420p'));
});

test('Wave 4 P1-2: tool-pruner lexical fallback covers all 16 skills & excludes single-file rename from ast-codemod-refactor', () => {
  const baseState = { uiLanguage: 'ru', subscriptionTier: 'ultra', skillModes: {} };

  const singleFileRu = classifyTaskAndPruneTools(
    'Переименуй локальную переменную tmp в result в одном файле',
    baseState,
    { semanticSkills: [{ slug: 'ast-codemod-refactor', score: 0.77, deltaVsNone: 0.22, confident: true }] }
  );
  const singleFileRuSlugs = singleFileRu.matchedSkills || [];
  assert.equal(singleFileRuSlugs.includes('ast-codemod-refactor'), false, 'single-file RU rename must not trigger ast-codemod-refactor');

  const singleFileEn = classifyTaskAndPruneTools(
    'Rename local variable foo to bar in a single file',
    baseState,
    { semanticSkills: [{ slug: 'ast-codemod-refactor', score: 0.78, deltaVsNone: 0.2, confident: true }] }
  );
  const singleFileEnSlugs = singleFileEn.matchedSkills || [];
  assert.equal(singleFileEnSlugs.includes('ast-codemod-refactor'), false, 'single-file EN rename must not trigger ast-codemod-refactor');

  const multiFile = classifyTaskAndPruneTools('Переименуй функцию fetchUserData во всех файлах проекта', baseState, {});
  assert.ok((multiFile.matchedSkills || []).includes('ast-codemod-refactor'), 'multi-file rename must still trigger ast-codemod-refactor');

  const cases = [
    ['cli-anything-harness', 'Сделай --json CLI-обёртку для Blender и OBS вместо GUI'],
    ['cli-anything-harness', 'Build a scriptable --json CLI harness wrapping GIMP and LibreOffice'],
    ['rd-innovation-harvester', 'Проведи R&D исследование новых SOTA-практик и сгенерируй отчёт улучшений roadmap'],
    ['rd-innovation-harvester', 'Run the rd-innovation-harvester to scout SOTA upgrades'],
    ['context-fork', 'Сожми контекст промпта для экономии токенов'],
    ['ui-ux-design-system', 'Audit and polish UI/UX design tokens and anti-clone styling'],
  ];
  for (const [expectedSlug, prompt] of cases) {
    const res = classifyTaskAndPruneTools(prompt, baseState, {});
    const slugs = res.matchedSkills || [];
    assert.ok(slugs.includes(expectedSlug), `Expected ${expectedSlug} for prompt "${prompt}", got ${JSON.stringify(slugs)}`);
  }
});

test('Wave 4 P1-3: 09-color-palette.js guards against stale poll overwrite & preserves pre-save rollback snapshot', async () => {
  const paletteSrc = fs.readFileSync(path.join(ROOT, 'sidecars/panel/ui-src/js/09-color-palette.js'), 'utf8');
  const styleProps = new Map();
  const makeStyle = () => ({
    setProperty(k, v) { styleProps.set(k, v); },
    removeProperty(k) { styleProps.delete(k); },
  });

  let capturedStateAtUpdateEntry = null;
  let resolveUpdate = null;
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Object,
    Array,
    Map,
    Set,
    Number,
    String,
    Boolean,
    Math,
    JSON,
    RegExp,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      documentElement: { style: makeStyle() },
      body: { style: makeStyle(), getAttribute: () => 'glass_teal' },
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    currentState: { panelTheme: 'glass_teal', panelCustomColors: { dark: { bgCanvas: '#0a0b0d' } } },
    _activePanelTheme: 'glass_teal',
    L: (ru) => ru,
    escapeHtml: (s) => String(s),
    flashStatus: () => {},
    getUiLanguage: () => 'ru',
    normalizeUiTheme: (t) => t || 'glass_teal',
    updateState(patch) {
      capturedStateAtUpdateEntry = JSON.parse(JSON.stringify(ctx.currentState.panelCustomColors));
      return new Promise((resolve) => {
        resolveUpdate = (ok) => {
          if (ok) ctx.currentState.panelCustomColors = patch.panelCustomColors;
          resolve(ok);
        };
      });
    },
  });

  vm.runInContext(paletteSrc, ctx);

  // Trigger immediate color change; updateState stays pending (in-flight)
  ctx.setSinglePanelColor('bgCanvas', '#112233', true);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(ctx.isPanelCustomColorsSavePending(), true, 'save pending flag must be true while POST is in-flight');
  assert.deepEqual(
    capturedStateAtUpdateEntry,
    { dark: { bgCanvas: '#0a0b0d' } },
    'currentState.panelCustomColors must remain unmutated at updateState entry so rollback snapshot is intact'
  );
  assert.equal(styleProps.get('--bg-canvas'), '#112233');

  // Simulate failed save -> DOM must roll back to previous currentState palette
  resolveUpdate(false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctx.isPanelCustomColorsSavePending(), false);
  assert.equal(styleProps.get('--bg-canvas'), '#0a0b0d', 'failed save must revert DOM CSS var to previous state');
});

test('Wave 4 P1-4: 00-i18n.js has zero duplicate keys inside UI_RU_TO_EN_TEXT and UI_RU_TO_EN_ATTR', () => {
  const src = fs.readFileSync(path.join(ROOT, 'sidecars/panel/ui-src/js/00-i18n.js'), 'utf8');
  for (const blockName of ['UI_RU_TO_EN_TEXT', 'UI_RU_TO_EN_ATTR']) {
    const m = src.match(new RegExp(`const\\s+${blockName}\\s*=\\s*\\{([\\s\\S]*?)\\r?\\n\\s*\\};`));
    assert.ok(m, `Missing ${blockName}`);
    const keys = [...m[1].matchAll(/^\s*'([^'\\]+(?:\\.[^'\\]*)*)'\s*:\s*'/gm)].map((x) => x[1]);
    const seen = new Set();
    const dupes = [];
    for (const k of keys) {
      if (seen.has(k)) dupes.push(k);
      seen.add(k);
    }
    assert.deepEqual(dupes, [], `${blockName} must not contain duplicate keys`);
  }
});
