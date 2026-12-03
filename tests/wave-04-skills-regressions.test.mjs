import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { queryUxMatrix } from '../skills/ui-ux-design-system/scripts/query-ux-matrix.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const QUERY_SCRIPT_PATH = path.join(REPO_ROOT, 'skills', 'ui-ux-design-system', 'scripts', 'query-ux-matrix.mjs');
const QUERY_SCRIPT_URL = pathToFileURL(QUERY_SCRIPT_PATH).href;

function makeTempDir(prefix = 'wave04-skills-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ============================================================================
// AUD-700: Anchored Russian stems in RU_UX_DOMAIN_SUPPLEMENTS
// ============================================================================
test('AUD-700: Russian queries with embedded substrings (-ии, бот, игр, отел, маркет, крипт, чат) do not hijack to wrong domains', () => {
  // '-ии' inside 'документации' and 'компании' and 'студии' must not inject AI/chat tokens
  const docsRes = queryUxMatrix({ domain: 'документации' });
  assert.equal(docsRes.expandedTerms.includes('ai'), false, 'документации must not trigger AI supplement');
  assert.equal(docsRes.expandedTerms.includes('chat'), false, 'документации must not trigger chat supplement');
  assert.equal(docsRes.expandedTerms.includes('docs'), true, 'документации must still trigger docs supplement');
  assert.notEqual(docsRes.palettes[0]?.productType, 'AI/Chatbot Platform');

  const companyRes = queryUxMatrix({ domain: 'сайт компании' });
  assert.equal(companyRes.expandedTerms.includes('ai'), false, 'компании must not trigger AI supplement');
  assert.notEqual(companyRes.palettes[0]?.productType, 'AI/Chatbot Platform');

  const studioRes = queryUxMatrix({ domain: 'сайт студии' });
  assert.equal(studioRes.expandedTerms.includes('ai'), false, 'студии must not trigger AI supplement');
  assert.equal(studioRes.expandedTerms.includes('portfolio'), true, 'студии must trigger portfolio supplement');

  // 'бот' inside 'разработке' must not trigger AI/Chatbot
  const devBlogRes = queryUxMatrix({ domain: 'блог о разработке' });
  assert.equal(devBlogRes.expandedTerms.includes('ai'), false, 'разработке must not trigger AI supplement');
  assert.equal(devBlogRes.expandedTerms.includes('blog'), true, 'блог must still trigger blog supplement');
  assert.notEqual(devBlogRes.palettes[0]?.productType, 'AI/Chatbot Platform');

  // 'игр' inside 'миграция' must not trigger Gaming
  const migrationRes = queryUxMatrix({ domain: 'миграция данных' });
  assert.equal(migrationRes.expandedTerms.includes('gaming'), false, 'миграция must not trigger gaming supplement');
  assert.equal(migrationRes.expandedTerms.includes('hud'), false, 'миграция must not trigger hud supplement');
  assert.notEqual(migrationRes.palettes[0]?.productType, 'Gaming');

  // 'отел' inside 'хотел' must not trigger Real Estate/Property
  const landingWishRes = queryUxMatrix({ domain: 'хотел бы лендинг' });
  assert.equal(landingWishRes.expandedTerms.includes('real estate'), false, 'хотел must not trigger real estate');
  assert.equal(landingWishRes.expandedTerms.includes('landing'), true, 'лендинг must still trigger landing');
  assert.notEqual(landingWishRes.palettes[0]?.productType, 'Real Estate/Property');

  // 'маркет' inside 'маркетинг' must not trigger e-commerce/shop
  const marketingRes = queryUxMatrix({ domain: 'маркетинг стартапа' });
  assert.equal(marketingRes.expandedTerms.includes('ecommerce'), false, 'маркетинг must not trigger ecommerce');
  assert.equal(marketingRes.expandedTerms.includes('shop'), false, 'маркетинг must not trigger shop');
  assert.equal(marketingRes.expandedTerms.includes('marketing'), true, 'маркетинг must trigger marketing');

  // 'крипт' inside 'скрипт' and 'чат' inside 'печать' must not trigger fintech/chat
  const scriptRes = queryUxMatrix({ domain: 'скрипт деплоя' });
  assert.equal(scriptRes.expandedTerms.includes('fintech'), false, 'скрипт must not trigger fintech');

  const printRes = queryUxMatrix({ domain: 'печать этикеток' });
  assert.equal(printRes.expandedTerms.includes('chat'), false, 'печать must not trigger chat');

  // Genuine Russian domain queries must continue matching their intended supplements
  assert.equal(queryUxMatrix({ domain: 'ИИ ассистент' }).expandedTerms.includes('ai'), true);
  assert.equal(queryUxMatrix({ domain: 'чат-бот поддержки' }).expandedTerms.includes('ai'), true);
  assert.equal(queryUxMatrix({ domain: 'телеграм-бот' }).expandedTerms.includes('ai'), true);
  assert.equal(queryUxMatrix({ domain: 'игровой интерфейс' }).expandedTerms.includes('gaming'), true);
  assert.equal(queryUxMatrix({ domain: 'бронирование отеля' }).expandedTerms.includes('real estate'), true);
  assert.equal(queryUxMatrix({ domain: 'маркетплейс товаров' }).expandedTerms.includes('ecommerce'), true);
  assert.equal(queryUxMatrix({ domain: 'крипто кошелёк' }).expandedTerms.includes('fintech'), true);
});

// ============================================================================
// AUD-701: pickTop preserves LRU recency order instead of stalling on item #1
// ============================================================================
test('AUD-701: exhausted domain history rotates LRU instead of repeating item #1 forever', () => {
  const tmpDir = makeTempDir('wave04-aud701-');
  try {
    const cryptoHist = path.join(tmpDir, 'crypto-history.json');
    const cryptoSeq = [];
    for (let i = 0; i < 6; i++) {
      const res = queryUxMatrix({ domain: 'crypto', historyPath: cryptoHist });
      cryptoSeq.push(res.typography[0]?.name || '');
    }
    // First 3 picks are distinct; calls 4..6 must continue rotating LRU rather than sticking on item #1
    assert.equal(new Set(cryptoSeq.slice(0, 3)).size, 3, `Expected 3 distinct initial picks, got ${JSON.stringify(cryptoSeq)}`);
    assert.deepEqual(
      cryptoSeq.slice(3, 6),
      cryptoSeq.slice(0, 3),
      `Expected LRU rotation on calls 4..6, got ${JSON.stringify(cryptoSeq)}`
    );

    const healthHist = path.join(tmpDir, 'healthcare-history.json');
    const healthSeq = [];
    for (let i = 0; i < 6; i++) {
      const res = queryUxMatrix({ domain: 'healthcare', historyPath: healthHist });
      healthSeq.push(res.typography[0]?.name || '');
    }
    assert.equal(new Set(healthSeq.slice(0, 3)).size, 3, `Expected 3 distinct initial picks, got ${JSON.stringify(healthSeq)}`);
    assert.deepEqual(
      healthSeq.slice(3, 6),
      healthSeq.slice(0, 3),
      `Expected LRU rotation on healthcare calls 4..6, got ${JSON.stringify(healthSeq)}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-702: initDesignMd & CLI fail closed on invalid/empty/NUL targetDir
// ============================================================================
test('AUD-702: initDesignMd fails closed on invalid/empty/whitespace/NUL/non-string targetDir without touching CWD', () => {
  const tmpDir = makeTempDir('wave04-aud702-');
  try {
    const sentinelPath = path.join(tmpDir, 'DESIGN.md');
    const sentinelContent = '# EXISTING SENTINEL DESIGN.md\n';
    fs.writeFileSync(sentinelPath, sentinelContent, 'utf8');

    const probeCode = `
      import { initDesignMd } from ${JSON.stringify(QUERY_SCRIPT_URL)};
      const cases = [
        ['nul', initDesignMd('bad\\0dir', { overwrite: true })],
        ['empty', initDesignMd('', { overwrite: true })],
        ['whitespace', initDesignMd('   ', { overwrite: true })],
        ['null', initDesignMd(null, { overwrite: true })],
        ['number', initDesignMd(123, { overwrite: true })],
      ];
      console.log(JSON.stringify(cases));
    `;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', probeCode], {
      cwd: tmpDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(run.status, 0, `Probe subprocess failed: ${run.stderr}`);
    const results = JSON.parse(run.stdout.trim());
    for (const [label, res] of results) {
      assert.equal(res.ok, false, `Case "${label}" must return ok:false, got ${JSON.stringify(res)}`);
      assert.equal(res.error, 'invalid_target_dir', `Case "${label}" must return error:invalid_target_dir, got ${JSON.stringify(res)}`);
      assert.equal(typeof res.reason, 'string', `Case "${label}" must include reason`);
    }
    assert.equal(
      fs.readFileSync(sentinelPath, 'utf8'),
      sentinelContent,
      'Existing ./DESIGN.md in CWD must remain untouched'
    );

    // Omitted targetDir (undefined) must still default to process.cwd()
    const defaultDir = makeTempDir('wave04-aud702-default-');
    try {
      const defaultProbe = `
        import { initDesignMd } from ${JSON.stringify(QUERY_SCRIPT_URL)};
        console.log(JSON.stringify(initDesignMd()));
      `;
      const defaultRun = spawnSync(process.execPath, ['--input-type=module', '-e', defaultProbe], {
        cwd: defaultDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(defaultRun.status, 0, `Default CWD probe failed: ${defaultRun.stderr}`);
      const defaultRes = JSON.parse(defaultRun.stdout.trim());
      assert.equal(defaultRes.ok, true);
      assert.equal(fs.existsSync(path.join(defaultDir, 'DESIGN.md')), true);
    } finally {
      fs.rmSync(defaultDir, { recursive: true, force: true });
    }

    // CLI --init-design-md with NUL byte must exit 1 with invalid_target_dir and never touch CWD DESIGN.md
    const cliNulProbe = `
      process.argv = [process.execPath, ${JSON.stringify(QUERY_SCRIPT_PATH)}, '--init-design-md=bad\\0dir', '--overwrite'];
      await import(${JSON.stringify(QUERY_SCRIPT_URL)});
    `;
    const cliRun = spawnSync(process.execPath, ['--input-type=module', '-e', cliNulProbe], {
      cwd: tmpDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(cliRun.status, 1, `CLI NUL probe should exit 1, stdout=${cliRun.stdout} stderr=${cliRun.stderr}`);
    const errPayload = JSON.parse(cliRun.stderr.trim());
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.error, 'invalid_target_dir');
    assert.equal(
      fs.readFileSync(sentinelPath, 'utf8'),
      sentinelContent,
      'CLI with NUL targetDir must not overwrite ./DESIGN.md in CWD'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
