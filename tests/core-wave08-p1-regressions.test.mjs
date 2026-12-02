import { registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

registerSuiteLifecycle(test);

import { resolveTunnelCacheDir } from '../core/cache-dir.mjs';
import {
  auditPrefixStability,
  clearExpiredComboCooldowns,
  computeQuotaBurnForecast,
  recordComboProviderCooldown,
  recordQuotaTurnSample,
} from '../core/quota-pacer.mjs';
import {
  augmentJsMethodSymbols,
  inferEffectiveSymbolEndLine,
  loadJsAliasRules,
  resolveImportRel,
} from '../core/ram/ram-index-helpers.mjs';
import {
  createShadowCheckpoint,
  getTurnDiffSummary,
  listTurnCheckpoints,
  rollbackCheckpoint,
  rollbackTurn,
} from '../core/shadow-guard.mjs';
import {
  evaluateFileFragility,
  recordFileFragility,
  recordModelOutcome,
  resetBayesianPriors,
} from '../core/bayesian-router.mjs';

function buildEntryFromSource(source, ext = '.ts') {
  const buf = Buffer.from(source, 'utf8');
  const lineOffsets = [0];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) lineOffsets.push(i + 1);
  }
  return {
    ext,
    buf,
    lineCount: lineOffsets.length,
    lineOffsets: Int32Array.from(lineOffsets),
  };
}

test('AUD-217: quota-pacer locked RMW aborts on OS read errors instead of wiping state and skips no-op cooldown writes', () => {
  const tmpCache = makeTempDir('amr-aud217-');

  // 1. Corrupt JSON still recovers cleanly in recordQuotaTurnSample
  const quotaFile = path.join(tmpCache, 'quota-pacer.json');
  fs.writeFileSync(quotaFile, '{broken-json', 'utf8');
  const healed = recordQuotaTurnSample({ cacheDir: tmpCache, tier: 'neon', tokens: 1200, ts: Date.now() });
  assert.equal(healed.ok, true);
  assert.equal(healed.samplesCount, 1);

  // 2. Replace state files with directories to trigger deterministic OS EISDIR read errors
  const ioDir = makeTempDir('amr-aud217-io-');
  const quotaDirPath = path.join(ioDir, 'quota-pacer.json');
  const prefixDirPath = path.join(ioDir, 'prefix-stability.json');
  const comboDirPath = path.join(ioDir, 'combo-cooldowns.json');
  fs.mkdirSync(quotaDirPath, { recursive: true });
  fs.mkdirSync(prefixDirPath, { recursive: true });
  fs.mkdirSync(comboDirPath, { recursive: true });

  assert.throws(
    () => recordQuotaTurnSample({ cacheDir: ioDir, tier: 'hydrogen', tokens: 500 }),
    (err) => err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message || err)))
  );
  assert.equal(fs.statSync(quotaDirPath).isDirectory(), true);

  assert.throws(
    () => auditPrefixStability({ cacheDir: ioDir, convoId: 'c1', staticPrefix: 'hello' }),
    (err) => err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message || err)))
  );
  assert.equal(fs.statSync(prefixDirPath).isDirectory(), true);

  assert.throws(
    () => recordComboProviderCooldown({ cacheDir: ioDir, modelOrTier: 'neon', cooldownMs: 60_000 }),
    (err) => err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message || err)))
  );
  assert.equal(fs.statSync(comboDirPath).isDirectory(), true);

  assert.throws(
    () => clearExpiredComboCooldowns({ cacheDir: ioDir }),
    (err) => err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message || err)))
  );
  assert.equal(fs.statSync(comboDirPath).isDirectory(), true);

  // computeQuotaBurnForecast must safely absorb EISDIR during legacy migration without throwing or clobbering
  const forecast = computeQuotaBurnForecast(null, { cacheDir: ioDir });
  assert.equal(forecast.ok, true);
  assert.equal(fs.statSync(quotaDirPath).isDirectory(), true);

  // 3. clearExpiredComboCooldowns does not create missing cacheDir and skips disk write when clearedCount === 0
  const missingDir = path.join(tmpCache, 'never-created-subdir');
  const emptyRes = clearExpiredComboCooldowns({ cacheDir: missingDir });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.clearedCount, 0);
  assert.equal(fs.existsSync(missingDir), false);

  const now = Date.now();
  recordComboProviderCooldown({ cacheDir: tmpCache, modelOrTier: 'neon', cooldownMs: 600_000, nowMs: now });
  const comboFile = path.join(tmpCache, 'combo-cooldowns.json');
  const oldTime = new Date(now - 60_000);
  fs.utimesSync(comboFile, oldTime, oldTime);
  const mtimeBefore = fs.statSync(comboFile).mtimeMs;

  const noopRes = clearExpiredComboCooldowns({ cacheDir: tmpCache, nowMs: now + 1000 });
  assert.equal(noopRes.ok, true);
  assert.equal(noopRes.clearedCount, 0);
  assert.equal(noopRes.activeCooldowns.length, 1);
  assert.equal(fs.statSync(comboFile).mtimeMs, mtimeBefore, 'clearExpiredComboCooldowns must skip atomicWriteJsonSync when clearedCount === 0');
});

test('AUD-237: loadJsAliasRules preserves baseUrl "." and "./" for root-relative TS/JS import resolution', () => {
  const wsDot = makeTempDir('amr-aud237-dot-');
  const wsDotSlash = makeTempDir('amr-aud237-dotslash-');

  fs.writeFileSync(
    path.join(wsDot, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { baseUrl: '.' } }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDotSlash, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        baseUrl: './',
        paths: { '@/*': ['src/*'] },
      },
    }, null, 2),
    'utf8'
  );

  const aliasDot = loadJsAliasRules(wsDot);
  const aliasDotSlash = loadJsAliasRules(wsDotSlash);

  assert.equal(aliasDot.baseUrl, '.');
  assert.equal(aliasDotSlash.baseUrl, '.');
  assert.deepEqual(aliasDotSlash.rules[0]?.targets, ['src/*']);

  const filesMap = new Map([
    ['src/app.ts', {}],
    ['src/api.ts', {}],
  ]);
  assert.equal(resolveImportRel('src/app.ts', 'src/api', filesMap, { jsAliases: aliasDot }), 'src/api.ts');
  assert.equal(resolveImportRel('src/app.ts', 'src/api', filesMap, { jsAliases: aliasDotSlash }), 'src/api.ts');
  assert.equal(resolveImportRel('src/app.ts', '@/api', filesMap, { jsAliases: aliasDotSlash }), 'src/api.ts');
});

test('AUD-240: augmentJsMethodSymbols ignores methods in comments/templates and handles regex literals with quotes or braces', () => {
  const src = [
    'export class Sanitizer {',
    '  /*',
    '    ghostCommentMethod(a) {',
    '      return a;',
    '    }',
    '  */',
    '  strip(s) {',
    '    return s.replace(/\'/g, "").replace(/}/g, "");',
    '  }',
    '  renderTemplate(val) {',
    '    const tpl = `',
    '      ghostTemplateMethod(b) {',
    '        return b;',
    '      }',
    '}',
    '      ${val ? ({ ok: 1 }) : 0}',
    '    `;',
    '    return tpl;',
    '  }',
    '  cleanWithDefaults(',
    '    re = /\'/g,',
    '    close = /\\)/g',
    '  ) {',
    '    return re.source + close.source;',
    '  }',
    '}',
  ].join('\n');

  const syms = augmentJsMethodSymbols('.js', src, [{ name: 'Sanitizer', kind: 'class', startLine: 1, endLine: 26 }]);
  const names = syms.map((s) => s.name);

  assert.equal(names.includes('ghostCommentMethod'), false, 'Must not emit phantom method inside /* ... */');
  assert.equal(names.includes('ghostTemplateMethod'), false, 'Must not emit phantom method inside template literal');

  const stripSym = syms.find((s) => s.name === 'strip');
  assert.ok(stripSym, 'Must detect strip method');
  assert.equal(stripSym.startLine, 7);
  assert.equal(stripSym.endLine, 9, 'Regex literals with quotes/braces must not truncate strip endLine');

  const renderSym = syms.find((s) => s.name === 'renderTemplate');
  assert.ok(renderSym, 'Must detect renderTemplate method');
  assert.equal(renderSym.startLine, 10);
  assert.equal(renderSym.endLine, 19, 'Multi-line template literal with braces must not truncate renderTemplate endLine');

  const defaultsSym = syms.find((s) => s.name === 'cleanWithDefaults');
  assert.ok(defaultsSym, 'Must detect cleanWithDefaults method');
  assert.equal(defaultsSym.startLine, 20);
  assert.equal(defaultsSym.endLine, 25, 'Regex literals in default params must not trap quote/paren scanner');
});

test('AUD-239: inferEffectiveSymbolEndLine preserves endLine across multi-line templates, regex literals, and block comments', () => {
  const tplSrc = [
    'export function buildCss({',
    '  color = "red",',
    '}) {',
    '  return `',
    '    .card {',
    '      color: ${color};',
    '}',
    '  `;',
    '}',
  ].join('\n');
  const tplEntry = buildEntryFromSource(tplSrc, '.mjs');
  const tplSyms = [{ name: 'buildCss', kind: 'function', startLine: 1, endLine: 1 }];
  assert.equal(inferEffectiveSymbolEndLine(tplEntry, tplSyms, 1, 1, 0, 55), 9);

  const regexSrc = [
    'export function stripJsonComments(',
    '  raw',
    ') {',
    '  return raw.replace(/,\\s*([}\\]])/g, "$1")',
    '    .replace(/\\/\\*[\\s\\S]*?\\*\\//g, "")',
    '    .replace(/\'/g, \'"\');',
    '}',
  ].join('\n');
  const regexEntry = buildEntryFromSource(regexSrc, '.mjs');
  const regexSyms = [{ name: 'stripJsonComments', kind: 'function', startLine: 1, endLine: 1 }];
  assert.equal(inferEffectiveSymbolEndLine(regexEntry, regexSyms, 1, 1, 0, 55), 7);

  const commentSrc = [
    'export function withCommentBrace(',
    '  x',
    ') {',
    '  /*',
    '}',
    '  */',
    '  return x + 1;',
    '}',
  ].join('\n');
  const commentEntry = buildEntryFromSource(commentSrc, '.mjs');
  const commentSyms = [{ name: 'withCommentBrace', kind: 'function', startLine: 1, endLine: 1 }];
  assert.equal(inferEffectiveSymbolEndLine(commentEntry, commentSyms, 1, 1, 0, 55), 8);
});

test('AUD-220: shadow-guard blocks symlink/junction escape into marked external repo and allows "..meta" subdir', () => {
  const wsDir = makeTempDir('amr-aud220-ws-');
  const externalRepo = makeTempDir('amr-aud220-ext-');

  // External repo contains project marker package.json
  fs.writeFileSync(path.join(externalRepo, 'package.json'), '{"name":"external-victim"}\n', 'utf8');
  const victimFile = path.join(externalRepo, 'app.mjs');
  fs.writeFileSync(victimFile, 'export const secret = "EXTERNAL_UNTOUCHED";\n', 'utf8');

  // Checkpoint created inside markerless wsDir/sub/app.mjs
  const subDir = path.join(wsDir, 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  const targetFile = path.join(subDir, 'app.mjs');
  fs.writeFileSync(targetFile, 'export const v = "ORIGINAL_WS";\n', 'utf8');

  const cp = createShadowCheckpoint({
    filePath: targetFile,
    workspaceRoot: wsDir,
    turnId: 'turn-aud220-escape',
  });
  assert.ok(cp && cp.id);

  // Swap wsDir/sub with a junction/symlink pointing to externalRepo
  fs.rmSync(subDir, { recursive: true, force: true });
  fs.symlinkSync(externalRepo, subDir, process.platform === 'win32' ? 'junction' : 'dir');

  const rbFile = rollbackCheckpoint(cp.id, wsDir, { lang: 'en' });
  assert.equal(rbFile.ok, false, 'rollbackCheckpoint must reject symlink/junction escaping workspaceRoot even when target has package.json');
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'export const secret = "EXTERNAL_UNTOUCHED";\n');

  const rbTurn = rollbackTurn('turn-aud220-escape', wsDir, { lang: 'en' });
  assert.equal(rbTurn.ok, false, 'rollbackTurn must reject symlink/junction escaping workspaceRoot');
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'export const secret = "EXTERNAL_UNTOUCHED";\n');

  // Clean up junction before checking legitimate "..meta" subdirectory
  fs.unlinkSync(subDir);

  const dotDotMetaDir = path.join(wsDir, '..meta');
  fs.mkdirSync(dotDotMetaDir, { recursive: true });
  const metaFile = path.join(dotDotMetaDir, 'config.mjs');
  fs.writeFileSync(metaFile, 'export const ok = 1;\n', 'utf8');
  const cpMeta = createShadowCheckpoint({
    filePath: metaFile,
    workspaceRoot: wsDir,
    turnId: 'turn-aud220-meta',
  });
  assert.ok(cpMeta && cpMeta.id);
  fs.writeFileSync(metaFile, 'export const ok = 2;\n', 'utf8');

  const rbMeta = rollbackCheckpoint(cpMeta.id, wsDir, { lang: 'en' });
  assert.equal(rbMeta.ok, true, 'Legitimate "..meta" directory inside workspace must not be falsely rejected');
  assert.equal(fs.readFileSync(metaFile, 'utf8'), 'export const ok = 1;\n');
});

test('AUD-222: rollbackTurn("latest"), getTurnDiffSummary("latest"), and listTurnCheckpoints skip turns whose earliest baseline was restored', () => {
  const ws = makeTempDir('amr-aud222-ws-');
  const fileA = path.join(ws, 'a.mjs');
  const fileB = path.join(ws, 'b.mjs');
  fs.writeFileSync(fileA, 'export const a = 0;\n', 'utf8');
  fs.writeFileSync(fileB, 'export const b = 0;\n', 'utf8');

  // Turn T1 edits a.mjs once
  const cp0 = createShadowCheckpoint({ filePath: fileA, workspaceRoot: ws, turnId: 'T1-aud222', stepIdx: 1 });
  assert.ok(cp0 && cp0.id);
  fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');

  // Turn T2 edits b.mjs twice (cp1 earliest, cp2 mid-turn)
  const cp1 = createShadowCheckpoint({ filePath: fileB, workspaceRoot: ws, turnId: 'T2-aud222', stepIdx: 1 });
  assert.ok(cp1 && cp1.id);
  fs.writeFileSync(fileB, 'export const b = 1;\n', 'utf8');
  const cp2 = createShadowCheckpoint({ filePath: fileB, workspaceRoot: ws, turnId: 'T2-aud222', stepIdx: 2 });
  assert.ok(cp2 && cp2.id);
  fs.writeFileSync(fileB, 'export const b = 2;\n', 'utf8');

  // Roll back earliest baseline cp1 via per-file rollback (leaving cp2.restored === false)
  const rb1 = rollbackCheckpoint(cp1.id, ws, { lang: 'en' });
  assert.equal(rb1.ok, true);
  assert.equal(fs.readFileSync(fileB, 'utf8'), 'export const b = 0;\n');

  // listTurnCheckpoints must mark T2 as allRestored: true and T1 as allRestored: false
  const turns = listTurnCheckpoints(10, ws);
  const t2Info = turns.find((t) => t.turnId === 'T2-aud222');
  const t1Info = turns.find((t) => t.turnId === 'T1-aud222');
  assert.equal(t2Info?.allRestored, true, 'Turn T2 must be marked allRestored when its earliest baseline is restored');
  assert.equal(t1Info?.allRestored, false, 'Turn T1 must remain active');

  // getTurnDiffSummary('latest') must pick active turn T1
  const latestDiff = getTurnDiffSummary('latest', ws, { lang: 'en' });
  assert.equal(latestDiff.ok, true);
  assert.equal(latestDiff.turnId, 'T1-aud222');

  // rollbackTurn('latest') must advance past T2 and roll back T1
  const rbLatest = rollbackTurn('latest', ws, { lang: 'en' });
  assert.equal(rbLatest.ok, true, `Expected rollbackTurn('latest') to roll back T1, got: ${rbLatest.error}`);
  assert.equal(rbLatest.turnId, 'T1-aud222');
  assert.equal(fs.readFileSync(fileA, 'utf8'), 'export const a = 0;\n');
});

test('AUD-221: rollbackTurn forwards modelTier/grade to recordModelOutcome (anti-confounding) and records file fragility per file', () => {
  resetBayesianPriors();
  const cacheDir = resolveTunnelCacheDir();
  const priorsFile = path.join(cacheDir, 'domain-priors.json');
  const ws = makeTempDir('amr-aud221-ws-');
  const coreDir = path.join(ws, 'core');
  fs.mkdirSync(coreDir, { recursive: true });
  const fileA = path.join(coreDir, 'security-alpha.mjs');
  const fileB = path.join(coreDir, 'security-beta.mjs');
  fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(fileB, 'export const b = 1;\n', 'utf8');

  const beforeState = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));
  const beforeSecBeta = beforeState.priors?.security?.beta ?? 1;
  const beforeDirCoreBeta = beforeState.priors?.['dir:core']?.beta ?? 1;

  createShadowCheckpoint({
    filePath: fileA,
    workspaceRoot: ws,
    turnId: 'T-aud221-neon',
    modelTier: 'neon',
    grade: 'L',
    stepIdx: 1,
  });
  fs.writeFileSync(fileA, 'export const a = 2;\n', 'utf8');

  createShadowCheckpoint({
    filePath: fileB,
    workspaceRoot: ws,
    turnId: 'T-aud221-neon',
    modelTier: 'neon',
    grade: 'L',
    stepIdx: 2,
  });
  fs.writeFileSync(fileB, 'export const b = 2;\n', 'utf8');

  const rb = rollbackTurn('T-aud221-neon', ws, { lang: 'en' });
  assert.equal(rb.ok, true);
  assert.equal(rb.count, 2);

  // Verify symmetric anti-confounding: Neon ('mid') rollback must NOT poison light-tier priors
  const afterState = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));
  assert.equal(
    afterState.priors?.security?.beta,
    beforeSecBeta,
    'Neon turn rollback must not poison light-tier domain prior'
  );
  assert.equal(
    afterState.priors?.['dir:core']?.beta,
    beforeDirCoreBeta,
    'Neon turn rollback must not poison light-tier directory prior'
  );
  const midTierRec = afterState.tierPriors?.['security::mid'];
  const midGradeRec = afterState.gradePriors?.['security::mid::LXL'];
  assert.ok(midTierRec && midTierRec.failures >= 1, 'Expected failure recorded in security::mid tierPrior');
  assert.ok(midGradeRec && midGradeRec.failures >= 1, 'Expected failure recorded in security::mid::LXL gradePrior');

  // Verify recordFileFragility ran for BOTH rolled-back files
  const fragA = evaluateFileFragility({ filePath: fileA, workspaceRoot: ws });
  const fragB = evaluateFileFragility({ filePath: fileB, workspaceRoot: ws });
  assert.ok(fragA.reliabilityPercent < 80, `Expected fragility penalty on security-alpha.mjs, got reliability=${fragA.reliabilityPercent}`);
  assert.ok(fragB.reliabilityPercent < 80, `Expected fragility penalty on security-beta.mjs, got reliability=${fragB.reliabilityPercent}`);

  // Also verify explicit opts.modelTier / opts.grade override in rollbackTurn
  const uiFile = path.join(coreDir, 'panel-theme.css');
  fs.writeFileSync(uiFile, '.box { color: red; }\n', 'utf8');
  createShadowCheckpoint({
    filePath: uiFile,
    workspaceRoot: ws,
    turnId: 'T-aud221-carbon-opt',
    stepIdx: 1,
  });
  fs.writeFileSync(uiFile, '.box { color: blue; }\n', 'utf8');
  const beforeUiBeta = afterState.priors?.ui_browser?.beta ?? 1;
  const rbOpt = rollbackTurn('T-aud221-carbon-opt', ws, { lang: 'en', modelTier: 'carbon', grade: 'XL' });
  assert.equal(rbOpt.ok, true);
  const afterOptState = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));
  assert.equal(afterOptState.priors?.ui_browser?.beta, beforeUiBeta, 'Explicit Carbon override must not poison light-tier ui_browser prior');
  assert.ok(afterOptState.tierPriors?.['ui_browser::heavy']?.failures >= 1, 'Expected failure recorded in ui_browser::heavy');
  assert.ok(afterOptState.gradePriors?.['ui_browser::heavy::LXL']?.failures >= 1, 'Expected failure recorded in ui_browser::heavy::LXL');
});

test('AUD-262: decayBucketInPlace preserves updatedAt via decayedAt, allowing 45-day TTL expiry and true LRU eviction', () => {
  resetBayesianPriors();
  const cacheDir = resolveTunnelCacheDir();
  const priorsFile = path.join(cacheDir, 'domain-priors.json');
  const nowMs = Date.now();
  const twoHoursAgoIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
  const twoDaysAgoIso = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
  const stale46DaysIso = new Date(nowMs - 46 * 24 * 60 * 60 * 1000).toISOString();

  // Seed persisted state with stale (>45d) prior, idle (>12h) prior, and 200 fileFragility entries (150 stale >12h + 50 active <12h)
  const rawState = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));
  rawState.priors['dir:stale46d'] = {
    alpha: 8,
    beta: 2,
    runs: 5,
    successes: 4,
    failures: 1,
    updatedAt: stale46DaysIso,
  };
  rawState.priors['dir:idle2d'] = {
    alpha: 12,
    beta: 2,
    runs: 10,
    successes: 9,
    failures: 1,
    updatedAt: twoDaysAgoIso,
  };
  rawState.fileFragility = {};
  for (let i = 0; i < 150; i++) {
    rawState.fileFragility[`stale_${String(i).padStart(3, '0')}.mjs`] = {
      file: `stale_${String(i).padStart(3, '0')}.mjs`,
      alpha: 10,
      beta: 2,
      runs: 6,
      failures: 1,
      dependentsCount: 0,
      linesCount: 50,
      updatedAt: twoDaysAgoIso,
    };
  }
  for (let i = 0; i < 50; i++) {
    rawState.fileFragility[`active_${String(i).padStart(3, '0')}.mjs`] = {
      file: `active_${String(i).padStart(3, '0')}.mjs`,
      alpha: 6,
      beta: 2,
      runs: 4,
      failures: 1,
      dependentsCount: 0,
      linesCount: 50,
      updatedAt: twoHoursAgoIso,
    };
  }
  fs.writeFileSync(priorsFile, JSON.stringify(rawState, null, 2), 'utf8');

  // Trigger recordFileFragility BEFORE any recordModelOutcome
  const ws = makeTempDir('amr-aud262-ws-');
  const freshFile = path.join(ws, 'fresh_entry.mjs');
  fs.writeFileSync(freshFile, 'export const x = 1;\n', 'utf8');
  recordFileFragility({ filePath: freshFile, workspaceRoot: ws, success: true, linesCount: 10 });

  const afterFrag = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));

  // 1. Stale 46-day dynamic prior must have been pruned, not resurrected
  assert.equal(Object.hasOwn(afterFrag.priors, 'dir:stale46d'), false, '46-day-old dynamic prior must be pruned inside recordFileFragility');

  // 2. Idle 2-day prior must decay alpha/beta and stamp decayedAt WITHOUT overwriting updatedAt
  const idleRec = afterFrag.priors['dir:idle2d'];
  assert.ok(idleRec, '2-day-old dynamic prior should still exist');
  assert.equal(idleRec.updatedAt, twoDaysAgoIso, 'decayBucketInPlace must NOT overwrite updatedAt');
  assert.ok(typeof idleRec.decayedAt === 'string' && Date.parse(idleRec.decayedAt) >= nowMs - 5000, 'decayBucketInPlace must record decayedAt');
  assert.ok(idleRec.alpha < 12, 'Idle prior alpha should decay toward 4');
  const alphaAfterFirstDecay = idleRec.alpha;

  // 3. All 50 active (<12h) fileFragility entries must survive LRU eviction (stale 2d entries get evicted instead)
  const fragKeys = Object.keys(afterFrag.fileFragility);
  assert.equal(fragKeys.length, 200);
  for (let i = 0; i < 50; i++) {
    const activeKey = `active_${String(i).padStart(3, '0')}.mjs`;
    assert.equal(Object.hasOwn(afterFrag.fileFragility, activeKey), true, `Active entry ${activeKey} was wrongly evicted by stale decayed entry`);
  }

  // 4. Subsequent recordModelOutcome must NOT double-decay dir:idle2d and must still preserve its original updatedAt
  recordModelOutcome({ domain: 'testing', filePath: 'tests/foo.test.mjs', success: true, modelTier: 'hydrogen', grade: 'S' });
  const afterOutcome = JSON.parse(fs.readFileSync(priorsFile, 'utf8'));
  assert.equal(afterOutcome.priors['dir:idle2d'].updatedAt, twoDaysAgoIso);
  assert.equal(afterOutcome.priors['dir:idle2d'].alpha, alphaAfterFirstDecay, 'decayedAt must prevent double-decay on immediate subsequent write');
});
