import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  initDesignMd,
  loadUxMatrix,
  queryUxMatrix,
} from '../skills/ui-ux-design-system/scripts/query-ux-matrix.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const QUERY_SCRIPT_PATH = path.join(REPO_ROOT, 'skills', 'ui-ux-design-system', 'scripts', 'query-ux-matrix.mjs');
const QUERY_SCRIPT_URL = pathToFileURL(QUERY_SCRIPT_PATH).href;

// ============================================================================
// AUD-708: loadUxMatrix strips UTF-8 BOM and validates plain-object root & surfaceModes
// ============================================================================
test('AUD-708: loadUxMatrix strips UTF-8 BOM and rejects non-object JSON roots; queryUxMatrix validates surfaceModes', () => {
  const tmpDir = makeTempDir('wave15-aud708-');
  try {
    const bomPath = path.join(tmpDir, 'bom-matrix.json');
    const validMatrix = {
      surfaceModes: {
        operate: {
          label: 'Operate Custom',
          description: 'BOM loaded',
          recommendedDials: { DESIGN_VARIANCE: 3, MOTION_INTENSITY: 3, VISUAL_DENSITY: 8 },
        },
      },
      palettes: [{ productType: 'Fintech Custom', primary: '#112233' }],
      typography: [],
      reasoning: [],
      uxGuidelines: [],
      stacks: [],
      motion: [],
      charts: [],
    };
    fs.writeFileSync(bomPath, '\uFEFF' + JSON.stringify(validMatrix), 'utf8');

    const loaded = loadUxMatrix(bomPath);
    assert.equal(loaded.surfaceModes.operate.label, 'Operate Custom');
    const bomRes = queryUxMatrix({ domain: 'fintech', matrixPath: bomPath });
    assert.equal(bomRes.ok, true);
    assert.equal(bomRes.surfaceMode.label, 'Operate Custom');

    // Non-object JSON roots must throw a clear Error instead of returning null/primitives/arrays
    for (const [name, payload] of [
      ['null', 'null'],
      ['string', '"not-an-object"'],
      ['array', '[1, 2, 3]'],
      ['number', '42'],
    ]) {
      const badPath = path.join(tmpDir, `bad-${name}.json`);
      fs.writeFileSync(badPath, payload, 'utf8');
      assert.throws(
        () => loadUxMatrix(badPath),
        (err) => err instanceof Error && /object/i.test(err.message),
        `Expected loadUxMatrix to reject ${name} root`
      );
    }

    // Non-object surfaceModes (e.g. string "abc" or array) must not crash or match index keys like mode="0"
    const strModesPath = path.join(tmpDir, 'str-surface-modes.json');
    fs.writeFileSync(
      strModesPath,
      JSON.stringify({
        surfaceModes: 'abc',
        palettes: [],
        typography: [],
        reasoning: [],
        uxGuidelines: [],
        stacks: [],
        motion: [],
        charts: [],
      }),
      'utf8'
    );
    const strModesRes = queryUxMatrix({ domain: 'dashboard', mode: '0', matrixPath: strModesPath });
    assert.equal(strModesRes.ok, true);
    assert.equal(strModesRes.surfaceModeKey, 'operate');
    assert.equal(strModesRes.surfaceMode.label, 'Operate');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-704: scoreItem uses word-boundary matching for short tokens (<=3 chars)
// ============================================================================
test('AUD-704: short tokens (ai, ui, hr) do not match unrelated words via raw substrings', () => {
  const aiRes = queryUxMatrix({ domain: 'ai', limit: 5 });
  const aiPalettes = aiRes.palettes.map((p) => p.productType);
  assert.equal(aiPalettes[0], 'AI/Chatbot Platform', `Expected AI/Chatbot Platform first, got ${JSON.stringify(aiPalettes)}`);
  assert.equal(aiPalettes.includes('Airline'), false, `Airline must not match 'ai', got ${JSON.stringify(aiPalettes)}`);
  assert.equal(
    aiPalettes.some((p) => /Sustainable/i.test(p)),
    false,
    `Sustainable must not match 'ai', got ${JSON.stringify(aiPalettes)}`
  );

  const uiRes = queryUxMatrix({ domain: 'ui', limit: 5 });
  const uiPalettes = uiRes.palettes.map((p) => p.productType);
  assert.equal(
    uiPalettes.includes('Job Board/Recruitment'),
    false,
    `Job Board/Recruitment must not match 'ui' via 'Recruitment', got ${JSON.stringify(uiPalettes)}`
  );

  const hrRes = queryUxMatrix({ domain: 'hr', limit: 3 });
  const hrReasoning = hrRes.reasoning.map((r) => r.category);
  // None of these contain standalone 'hr'; previously matched via 'Chromatic'/'Threat' and topped limit=3
  assert.equal(
    hrReasoning.includes('Cybersecurity Platform'),
    false,
    `Cybersecurity Platform must not match 'hr' via 'Threat', got ${JSON.stringify(hrReasoning)}`
  );
  assert.equal(
    hrReasoning.includes('AI/Chatbot Platform'),
    false,
    `AI/Chatbot Platform must not match 'hr' via substring, got ${JSON.stringify(hrReasoning)}`
  );
  assert.equal(
    hrReasoning.includes('E-commerce Luxury'),
    false,
    `E-commerce Luxury must not match 'hr' via substring, got ${JSON.stringify(hrReasoning)}`
  );

  // Verify directly on custom matrix that standalone short tokens outrank/exclude embedded substrings
  const tmpDir = makeTempDir('wave15-aud704-');
  try {
    const customPath = path.join(tmpDir, 'short-token-matrix.json');
    fs.writeFileSync(
      customPath,
      JSON.stringify({
        surfaceModes: {},
        palettes: [
          { productType: 'Chromatic Threat Monitor', primary: '#111111' },
          { productType: 'HR Workforce Portal', primary: '#222222' },
          { productType: 'Liquid Recruitment Suite', primary: '#333333' },
          { productType: 'UI Component Library', primary: '#444444' },
        ],
        typography: [],
        reasoning: [],
        uxGuidelines: [],
        stacks: [],
        motion: [],
        charts: [],
      }),
      'utf8'
    );
    const customHr = queryUxMatrix({ domain: 'hr', matrixPath: customPath, limit: 4 });
    assert.deepEqual(
      customHr.palettes.map((p) => p.productType),
      ['HR Workforce Portal']
    );
    const customUi = queryUxMatrix({ domain: 'ui', matrixPath: customPath, limit: 4 });
    assert.deepEqual(
      customUi.palettes.map((p) => p.productType),
      ['UI Component Library']
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-707: Whitespace-only historyPath is trimmed/rejected without touching CWD
// ============================================================================
test('AUD-707: whitespace-only historyPath (API and CLI) does not create lock or stray files in CWD', () => {
  const tmpCwd = makeTempDir('wave15-aud707-');
  try {
    // Run programmatic call in isolated child with cwd=tmpCwd (never process.chdir in test runner)
    const apiScript = `
      import { queryUxMatrix } from ${JSON.stringify(QUERY_SCRIPT_URL)};
      const res = queryUxMatrix({ domain: 'fintech', historyPath: '   ' });
      if (!res.ok) process.exit(2);
    `;
    const apiRun = spawnSync(process.execPath, ['--input-type=module', '-e', apiScript], {
      cwd: tmpCwd,
      encoding: 'utf8',
    });
    assert.equal(apiRun.status, 0, `API child failed: ${apiRun.stderr}`);
    assert.deepEqual(fs.readdirSync(tmpCwd), [], 'Whitespace-only API historyPath must not create files or .lock in CWD');

    // Run CLI with --history="   " and --history "   "
    const cliRun1 = spawnSync(process.execPath, [QUERY_SCRIPT_PATH, 'fintech', '--history=   ', '--json'], {
      cwd: tmpCwd,
      encoding: 'utf8',
    });
    assert.equal(cliRun1.status, 0, `CLI --history= failed: ${cliRun1.stderr}`);
    assert.deepEqual(fs.readdirSync(tmpCwd), [], 'CLI --history="   " must not create files or .lock in CWD');

    const cliRun2 = spawnSync(process.execPath, [QUERY_SCRIPT_PATH, 'fintech', '--history', '   ', '--json'], {
      cwd: tmpCwd,
      encoding: 'utf8',
    });
    assert.equal(cliRun2.status, 0, `CLI --history failed: ${cliRun2.stderr}`);
    assert.deepEqual(fs.readdirSync(tmpCwd), [], 'CLI --history "   " must not create files or .lock in CWD');
  } finally {
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-705: surfaceKey inference matches hyphenated/spaced 'e-commerce'
// ============================================================================
test('AUD-705: E-commerce and e-commerce luxury infer persuade surface mode', () => {
  assert.equal(queryUxMatrix({ domain: 'E-commerce' }).surfaceModeKey, 'persuade');
  assert.equal(queryUxMatrix({ domain: 'e-commerce luxury' }).surfaceModeKey, 'persuade');
  assert.equal(queryUxMatrix({ domain: 'e commerce storefront' }).surfaceModeKey, 'persuade');
  assert.equal(queryUxMatrix({ domain: 'ecommerce' }).surfaceModeKey, 'persuade');
});

// ============================================================================
// AUD-706: initDesignMd uses atomic wx creation when overwrite=false
// ============================================================================
test('AUD-706: initDesignMd with overwrite=false does not clobber DESIGN.md created concurrently after existsSync', () => {
  const tmpDir = makeTempDir('wave15-aud706-');
  try {
    const outPath = path.join(tmpDir, 'DESIGN.md');
    const sentinel = '# CONCURRENTLY CREATED DESIGN.md\n';
    let createdDuringRace = false;

    // Simulate a concurrent writer creating DESIGN.md between existsSync() and writeFileSync()
    const racingDomain = {
      toString() {
        if (!createdDuringRace) {
          createdDuringRace = true;
          fs.writeFileSync(outPath, sentinel, 'utf8');
        }
        return 'Fintech Dashboard';
      },
    };

    const res = initDesignMd(tmpDir, { domain: racingDomain, overwrite: false });
    assert.equal(createdDuringRace, true, 'Test setup must have triggered the concurrent write');
    assert.equal(res.ok, false, 'initDesignMd must report failure on EEXIST race');
    assert.equal(res.exists, true, 'initDesignMd must set exists: true on EEXIST race');
    assert.equal(
      fs.readFileSync(outPath, 'utf8'),
      sentinel,
      'Concurrent DESIGN.md content must not be clobbered when overwrite=false'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-703: initDesignMd single-pass replacement preserves $ sequences and placeholders
// ============================================================================
test('AUD-703: initDesignMd does not interpret $-patterns or perform second-pass placeholder injection', () => {
  const tmpDir = makeTempDir('wave15-aud703-');
  try {
    const trickyDomain = "Cash $$ $& $' $` {{PRIMARY}}";
    const res = initDesignMd(tmpDir, { domain: trickyDomain, overwrite: true });
    assert.equal(res.ok, true);
    const written = fs.readFileSync(path.join(tmpDir, 'DESIGN.md'), 'utf8');
    const firstLine = written.split(/\r?\n/)[0];
    assert.equal(
      firstLine,
      `# DESIGN.md — Project Design Contract (${trickyDomain})`,
      `Expected literal domain preserved, got: ${firstLine}`
    );
    // Real {{PRIMARY}} token in the body must still be substituted
    assert.match(written, /`--accent-primary`: `#[0-9A-Fa-f]{6}`/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-709: CLI accumulates unquoted multi-word positional domain arguments
// ============================================================================
test('AUD-709: CLI preserves multi-word unquoted positional domain arguments', () => {
  const run = spawnSync(
    process.execPath,
    [QUERY_SCRIPT_PATH, 'fintech', 'analytics', 'dashboard', '--json'],
    { encoding: 'utf8' }
  );
  assert.equal(run.status, 0, `CLI failed: ${run.stderr}`);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.query, 'fintech analytics dashboard');

  // Explicit --domain must still take precedence over stray positional args
  const runExplicit = spawnSync(
    process.execPath,
    [QUERY_SCRIPT_PATH, '--domain', 'healthcare', 'ignored-positional', '--json'],
    { encoding: 'utf8' }
  );
  assert.equal(runExplicit.status, 0, `CLI explicit --domain failed: ${runExplicit.stderr}`);
  const parsedExplicit = JSON.parse(runExplicit.stdout);
  assert.equal(parsedExplicit.query, 'healthcare');
});
