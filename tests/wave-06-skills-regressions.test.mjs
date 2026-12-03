import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  extractDesignTokensFromWorkspace,
  generateDesignMdFromCode,
} from '../skills/ui-ux-design-system/scripts/extract-design-md.mjs';

registerSuiteLifecycle(test);

test('AUD-772: extract-design-md avoids quadratic ReDoS and enforces bounded file reads', () => {
  const tmpDir = makeTempDir('wave06-redos-');
  const pathologicalHtml =
    'body '.repeat(60_000) +
    '[data-theme '.repeat(4_000) +
    'cubic-bezier('.repeat(4_000);
  fs.writeFileSync(path.join(tmpDir, 'generated.html'), pathologicalHtml, 'utf8');
  fs.writeFileSync(
    path.join(tmpDir, 'tokens.css'),
    ':root { --bg-canvas: #faf7f2; --accent-primary: #2563eb; }\n',
    'utf8'
  );

  const t0 = performance.now();
  const res = extractDesignTokensFromWorkspace(tmpDir);
  const elapsedMs = performance.now() - t0;

  assert.equal(res.ok, true);
  assert.equal(res.summary.bgCanvas, '#faf7f2');
  assert.equal(res.summary.accentPrimary, '#2563eb');
  assert.ok(elapsedMs < 500, `Expected linear scan under 500ms, took ${elapsedMs.toFixed(1)}ms`);

  // Bounded file read: tokens past the 512 KB cap in a multi-MB bundle must not be read into memory
  const bigDir = makeTempDir('wave06-bigfile-');
  const bigCss =
    ':root { --bg-canvas: #f8fafc; }\n' +
    '/* ' + 'x'.repeat(700_000) + ' */\n' +
    ':root { --accent-primary: #ff00ff; }\n';
  fs.writeFileSync(path.join(bigDir, 'bundle.css'), bigCss, 'utf8');
  const bigRes = extractDesignTokensFromWorkspace(bigDir);
  assert.equal(bigRes.ok, true);
  assert.equal(bigRes.summary.bgCanvas, '#f8fafc');
  assert.notEqual(bigRes.summary.accentPrimary, '#ff00ff', 'Bytes beyond maxFileBytes cap must not be read');
});

test('AUD-771: extract-design-md ignores BEM modifier pseudo-classes, strips comments, and prioritizes :root across files', () => {
  const tmpDir = makeTempDir('wave06-bem-');
  // Sorts alphabetically BEFORE theme.css
  fs.writeFileSync(
    path.join(tmpDir, 'a-components.css'),
    [
      '/* :root { --accent-primary: #ff0000; } */',
      '.btn--primary:hover { background: #1d4ed8; }',
      '.card--surface:focus { outline: 2px solid #2563eb; }',
      '.panel--border:active { border-color: #94a3b8; }',
      'body .btn--primary:hover { color: #ffffff; }',
      '.component-local { --accent-primary: #999999; }',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpDir, 'theme.css'),
    [
      ':root {',
      '  --bg-canvas: #faf7f2;',
      '  --bg-surface: #ffffff;',
      '  --text-primary: #18181b;',
      '  --accent-primary: #2563eb;',
      '  --border-subtle: #e4e4e7;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const extracted = extractDesignTokensFromWorkspace(tmpDir);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.summary.bgCanvas, '#faf7f2');
  assert.equal(extracted.summary.bgSurface, '#ffffff');
  assert.equal(extracted.summary.textPrimary, '#18181b');
  assert.equal(extracted.summary.accentPrimary, '#2563eb');
  assert.equal(extracted.summary.borderSubtle, '#e4e4e7');
  assert.equal(
    extracted.cssVariables.some((v) => v.name === '--primary' || v.value.includes('hover') || v.value.includes('{')),
    false,
    `BEM pseudo-class leaked into cssVariables: ${JSON.stringify(extracted.cssVariables)}`
  );

  const mdRes = generateDesignMdFromCode(tmpDir, { write: false });
  assert.equal(mdRes.ok, true);
  assert.equal(mdRes.markdown.includes('hover {'), false);
  assert.ok(mdRes.markdown.includes('`#2563eb`'));

  // Non-root component custom properties still work in pass 2 without BEM corruption
  const nonRootDir = makeTempDir('wave06-nonroot-');
  fs.writeFileSync(
    path.join(nonRootDir, 'app.css'),
    [
      '.btn--primary:hover { background: #1d4ed8; }',
      '.app-shell { --bg-canvas: #f8fafc; --accent-primary: #0ea5e9; }',
    ].join('\n'),
    'utf8'
  );
  const nonRootRes = extractDesignTokensFromWorkspace(nonRootDir);
  assert.equal(nonRootRes.ok, true);
  assert.equal(nonRootRes.summary.bgCanvas, '#f8fafc');
  assert.equal(nonRootRes.summary.accentPrimary, '#0ea5e9');
  assert.equal(nonRootRes.cssVariables.some((v) => v.name === '--primary'), false);
});
