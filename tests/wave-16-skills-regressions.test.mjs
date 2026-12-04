import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  extractDesignTokensFromWorkspace,
  generateDesignMdFromCode,
} from '../skills/ui-ux-design-system/scripts/extract-design-md.mjs';

const execFileAsync = promisify(execFile);
const EXTRACT_SCRIPT = path.resolve(ROOT_DIR, 'skills/ui-ux-design-system/scripts/extract-design-md.mjs');

registerSuiteLifecycle(test);

// ============================================================================
// AUD-777: Case-insensitive IGNORE_DIRS skips Build/Dist/Out/Target/Vendor
// ============================================================================
test('AUD-777: collectDesignFiles skips capitalized Build/Dist/Out/Target/Vendor directories', () => {
  const tmpDir = makeTempDir('wave16-aud777-');
  for (const ignored of ['Build', 'Dist', 'Out', 'Target', 'Vendor']) {
    const dir = path.join(tmpDir, ignored);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'bundle.css'),
      `:root { --bg-canvas: #ff0000; --accent-primary: #ff00ff; }\n`,
      'utf8'
    );
  }
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'theme.css'),
    `:root { --bg-canvas: #faf7f2; --accent-primary: #2563eb; }\n`,
    'utf8'
  );

  const res = extractDesignTokensFromWorkspace(tmpDir, { maxFiles: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.filesScanned, 1, 'Only src/theme.css should be scanned; Build/Dist/Out/Target/Vendor must be skipped');
  assert.equal(res.summary.bgCanvas, '#faf7f2');
  assert.equal(res.summary.accentPrimary, '#2563eb');
});

// ============================================================================
// AUD-778: Transparent/low-alpha 8-digit hex colors excluded from fallbacks
// ============================================================================
test('AUD-778: transparent 8-digit hex colors are excluded from summary palette fallbacks', () => {
  const tmpDir = makeTempDir('wave16-aud778-');
  // Frequent transparent black/white shadows + infrequent opaque colors
  fs.writeFileSync(
    path.join(tmpDir, 'shadows.css'),
    [
      '.s1 { box-shadow: 0 1px 2px #00000000, 0 2px 4px #0000001a, 0 4px 8px #0000001a; }',
      '.s2 { background: #ffffff00; border-color: #ffffff40; color: #0000001a; }',
      '.s3 { background: #00000000; border-color: #ffffff00; outline-color: #0000001a; }',
      '.page { background: #f8fafc; color: #111827; border-color: #2563ebff; }',
    ].join('\n'),
    'utf8'
  );

  const res = extractDesignTokensFromWorkspace(tmpDir);
  assert.equal(res.ok, true);
  assert.equal(res.summary.bgCanvas, '#f8fafc', 'Must skip #ffffff00/#00000000 and choose opaque light canvas');
  assert.equal(res.summary.textPrimary, '#111827', 'Must skip #00000000/#0000001a and choose opaque dark ink');
  assert.equal(res.summary.accentPrimary, '#2563ebff', 'Opaque 8-digit hex (#2563ebff) must remain eligible');

  // Workspace with ONLY transparent hexes must fall back to defaults, never #00000000 or #ffffff00
  const onlyTransDir = makeTempDir('wave16-aud778-only-');
  fs.writeFileSync(
    path.join(onlyTransDir, 'empty-alpha.css'),
    '.x { background: #00000000; color: #0000001a; border-color: #ffffff00; }\n',
    'utf8'
  );
  const onlyTransRes = extractDesignTokensFromWorkspace(onlyTransDir);
  assert.equal(onlyTransRes.ok, true);
  assert.equal(onlyTransRes.summary.bgCanvas, '#faf7f2');
  assert.equal(onlyTransRes.summary.textPrimary, '#18181b');
  assert.equal(onlyTransRes.summary.accentPrimary, '#2563eb');
});

// ============================================================================
// AUD-773: CSS/SCSS comments and nested braces do not shadow or truncate tokens
// ============================================================================
test('AUD-773: strips CSS block & SCSS line comments and handles nested rules inside :root/.dark', () => {
  const tmpDir = makeTempDir('wave16-aud773-');
  fs.writeFileSync(
    path.join(tmpDir, 'tokens.scss'),
    [
      ':root {',
      '  /* --bg-canvas: #000000; legacy } comment */',
      '  // --bg-canvas: #111111; } line comment with closing brace',
      '  // old; --accent-primary: #ff0000;',
      '  --bg-canvas: #faf7f2;',
      '  --bg-image: url("https://cdn.example.com/hero.png");',
      '  .card {',
      '    --accent-primary: #999999;',
      '    color: #fff;',
      '  }',
      '  --accent-primary: #2563eb;',
      '}',
      '.dark {',
      '  .nested-panel {',
      '    color: #fff;',
      '  }',
      '  --text-primary: #18181b;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const res = extractDesignTokensFromWorkspace(tmpDir);
  assert.equal(res.ok, true);
  assert.equal(res.summary.bgCanvas, '#faf7f2', 'Commented-out --bg-canvas must not shadow live token');
  assert.equal(res.summary.accentPrimary, '#2563eb', 'Nested .card block and SCSS // comment must not truncate :root');
  assert.equal(res.summary.textPrimary, '#18181b', 'Nested rule inside .dark must not truncate subsequent tokens');
  const bgImg = res.cssVariables.find((v) => v.name === '--bg-image');
  assert.equal(bgImg?.value, 'url("https://cdn.example.com/hero.png")', 'URL inside quotes must not be truncated at //');
});

// ============================================================================
// AUD-774: font-family and border-radius never capture trailing HTML markup
// ============================================================================
test('AUD-774: font-family and border-radius ignore trailing HTML markup in inline styles (HTML & JSX)', () => {
  const htmlDir = makeTempDir('wave16-aud774-html-');
  fs.writeFileSync(
    path.join(htmlDir, 'index.html'),
    [
      '<!doctype html>',
      "<body style='font-family: Inter, sans-serif'>",
      "  <div style='border-radius: 12px' class='card'>Hello</div>",
      '  <div style="font-family: \'Plus Jakarta Sans\', sans-serif; border-radius: 8px" data-x="1">Card</div>',
      '</body>',
    ].join('\n'),
    'utf8'
  );

  const htmlRes = extractDesignTokensFromWorkspace(htmlDir);
  assert.equal(htmlRes.ok, true);
  assert.ok(htmlRes.fonts.some((f) => f.name === 'Inter, sans-serif'), `Unexpected fonts: ${JSON.stringify(htmlRes.fonts)}`);
  assert.ok(
    htmlRes.fonts.every((f) => !f.name.includes('<') && !f.name.includes('>') && !f.name.includes('class=')),
    `HTML leaked into fonts: ${JSON.stringify(htmlRes.fonts)}`
  );
  assert.ok(htmlRes.radii.some((r) => r.value === '12px'), `Expected 12px radius, got: ${JSON.stringify(htmlRes.radii)}`);
  assert.ok(
    htmlRes.radii.every((r) => !r.value.includes('<') && !r.value.includes("'") && !r.value.includes('"')),
    `HTML leaked into radii: ${JSON.stringify(htmlRes.radii)}`
  );

  // Also verify JSX/TSX inline markup string without trailing semicolons
  const jsxDir = makeTempDir('wave16-aud774-jsx-');
  fs.writeFileSync(
    path.join(jsxDir, 'Card.tsx'),
    `export const tpl = '<div style="font-family: Inter, sans-serif"><span style="border-radius: 14px" class="pill">Hi</span></div>';\n`,
    'utf8'
  );
  const jsxRes = extractDesignTokensFromWorkspace(jsxDir);
  assert.equal(jsxRes.ok, true);
  assert.equal(jsxRes.summary.primaryFont, 'Inter, sans-serif');
  assert.equal(jsxRes.radii[0]?.value, '14px');
});

// ============================================================================
// AUD-775: Atomic wx overwrite guard, handled FS errors, and forwarded maxFiles
// ============================================================================
test('AUD-775: generateDesignMdFromCode prevents TOCTOU overwrite, handles FS errors cleanly, and forwards maxFiles', async () => {
  // 1. maxFiles is forwarded to extractDesignTokensFromWorkspace
  const manyDir = makeTempDir('wave16-aud775-max-');
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(manyDir, `s${i}.css`), `.c${i} { color: #112233; }\n`, 'utf8');
  }
  const limited = generateDesignMdFromCode(manyDir, { write: false, maxFiles: 2 });
  assert.equal(limited.ok, true);
  assert.equal(limited.filesScanned, 2, 'maxFiles option must be forwarded to extractDesignTokensFromWorkspace');

  // 2. TOCTOU race with overwrite=false: concurrent creation before writeFileSync must not be clobbered
  const raceDir = makeTempDir('wave16-aud775-race-');
  fs.writeFileSync(path.join(raceDir, 'app.css'), ':root { --bg-canvas: #faf7f2; }\n', 'utf8');
  const raceTarget = path.join(raceDir, 'DESIGN.md');
  const sentinel = '# CONCURRENT DESIGN.md SENTINEL\n';
  const origMkdirSync = fs.mkdirSync;
  let injectedRace = false;
  fs.mkdirSync = function patchedMkdirSync(p, opts) {
    const out = origMkdirSync.call(fs, p, opts);
    if (!injectedRace && path.resolve(String(p)) === path.resolve(raceDir)) {
      injectedRace = true;
      fs.writeFileSync(raceTarget, sentinel, 'utf8');
    }
    return out;
  };
  let raceRes;
  try {
    raceRes = generateDesignMdFromCode(raceDir, { write: true, overwrite: false });
  } finally {
    fs.mkdirSync = origMkdirSync;
  }
  assert.equal(injectedRace, true, 'Test must have injected concurrent file creation');
  assert.equal(raceRes.ok, false);
  assert.equal(raceRes.exists, true);
  assert.equal(fs.readFileSync(raceTarget, 'utf8'), sentinel, 'Atomic wx write must not clobber concurrent file');

  // 3. Directory outPath returns structured ok:false (and valid JSON in CLI --json) instead of throwing EISDIR
  const dirOut = path.join(raceDir, 'existing-subdir');
  fs.mkdirSync(dirOut, { recursive: true });
  const dirOverwriteRes = generateDesignMdFromCode(raceDir, { outPath: dirOut, write: true, overwrite: true });
  assert.equal(dirOverwriteRes.ok, false);
  assert.ok(dirOverwriteRes.error, 'Must return structured error code when outPath is a directory');

  const dirNoOverwriteRes = generateDesignMdFromCode(raceDir, { outPath: dirOut, write: true, overwrite: false });
  assert.equal(dirNoOverwriteRes.ok, false);
  assert.equal(dirNoOverwriteRes.error, 'EISDIR');

  // CLI --json must emit valid JSON and exit 1 on EISDIR (not empty stdout + stack trace)
  let cliErr = null;
  try {
    await execFileAsync(process.execPath, [EXTRACT_SCRIPT, raceDir, '--write', '--overwrite', '--out', dirOut, '--json']);
  } catch (err) {
    cliErr = err;
  }
  assert.ok(cliErr, 'CLI must exit non-zero when --out is a directory');
  assert.equal(cliErr.code, 1);
  const parsedJson = JSON.parse(String(cliErr.stdout || ''));
  assert.equal(parsedJson.ok, false);
  assert.ok(parsedJson.error);
});

// ============================================================================
// AUD-776: CLI validates --out/--out= and honors --out without --write
// ============================================================================
test('AUD-776: CLI rejects missing/empty --out values without clobbering DESIGN.md and honors --out without --write', async () => {
  const tmpDir = makeTempDir('wave16-aud776-');
  fs.writeFileSync(path.join(tmpDir, 'tokens.css'), ':root { --bg-canvas: #faf7f2; --accent-primary: #2563eb; }\n', 'utf8');
  const defaultDesignMd = path.join(tmpDir, 'DESIGN.md');
  const existingContent = '# ORIGINAL DESIGN.md\n';
  fs.writeFileSync(defaultDesignMd, existingContent, 'utf8');

  // 1. `--out --overwrite ./src --write --json` must fail with exit 1 and NOT overwrite DESIGN.md
  for (const badArgs of [
    ['--out', '--overwrite', tmpDir, '--write', '--json'],
    ['--out=', '--overwrite', tmpDir, '--write', '--json'],
    [tmpDir, '--write', '--out', '--json'],
    [tmpDir, '--overwrite', '--json'],
  ]) {
    let failed = null;
    try {
      await execFileAsync(process.execPath, [EXTRACT_SCRIPT, ...badArgs]);
    } catch (err) {
      failed = err;
    }
    assert.ok(failed, `Expected exit 1 for args: ${badArgs.join(' ')}`);
    assert.equal(failed.code, 1);
    const parsed = JSON.parse(String(failed.stdout || ''));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, 'invalid_cli_arg');
    assert.equal(fs.readFileSync(defaultDesignMd, 'utf8'), existingContent, 'Malformed --out must never overwrite DESIGN.md');
  }

  // 2. `--out <custom.md>` without `--write` writes the custom file instead of silently doing nothing
  const customOut = path.join(tmpDir, 'custom', 'DESIGN-CUSTOM.md');
  const { stdout } = await execFileAsync(process.execPath, [EXTRACT_SCRIPT, tmpDir, '--out', customOut, '--json']);
  const okJson = JSON.parse(stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.written, true);
  assert.equal(path.resolve(okJson.outPath), path.resolve(customOut));
  assert.equal(fs.existsSync(customOut), true, '--out without --write must write the requested output file');
  assert.equal(fs.readFileSync(defaultDesignMd, 'utf8'), existingContent, 'Default DESIGN.md must remain untouched');
});
