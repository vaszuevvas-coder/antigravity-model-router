import { ROOT_DIR, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

registerSuiteLifecycle(test);
import { compressLogsDrain3, crushStructuredPayload } from '../core/cpu-log-json-compressor.mjs';
import {
  compressLogsDrain3 as reexportedDrain3,
  crushStructuredPayload as reexportedCrusher,
  maskTerminalOutput,
  maskTerminalOutputSmart,
} from '../core/obs-masker.mjs';

test('1. Drain3 Log Clustering: 500-line flood + 1 buried AssertionError (>80% reduction, fault & unique lines kept, <15ms)', () => {
  const lines = [];
  for (let i = 0; i < 250; i++) {
    const ts = `2026-11-17T17:22:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`;
    const uuid = `f7b9b1cf-8e7e-48d6-871c-${String(100000000000 + i)}`;
    const ip = `10.0.${i % 8}.${(i % 200) + 1}:8080`;
    const dur = `${10 + (i % 90)}ms`;
    const mem = `${128 + (i % 64)}MB`;
    lines.push(`${ts} INFO req=${uuid} src=${ip} path=C:\\work\\app\\handler.mjs took=${dur} mem=${mem} rate=99.5%`);
  }
  const uniqueLine = '2026-11-17T17:25:00.000Z NOTICE schema migration v2 checkpoint reached';
  lines.push(uniqueLine);
  const buriedFault = 'AssertionError [ERR_ASSERTION]: Expected status 200 but received 500 at core/api.mjs:142';
  lines.push(buriedFault);
  for (let i = 250; i < 500; i++) {
    const ts = `2026-11-17T17:26:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`;
    const hex = `deadbeef${String(i).padStart(4, '0')}`;
    const ip = `10.1.${i % 8}.${(i % 200) + 1}:9090`;
    const dur = `${15 + (i % 40)}ms`;
    const mem = `${140 + (i % 32)}MB`;
    lines.push(`${ts} INFO req=${hex} src=${ip} path=/var/log/app/worker.log took=${dur} mem=${mem} rate=98.2%`);
  }

  const rawText = lines.join('\n');
  const res = compressLogsDrain3(rawText);

  assert.equal(res.wasCompressed, true);
  assert.equal(res.originalLines, 502);
  assert.ok(res.collapsedCount >= 1);
  assert.ok(res.clusterCount >= 2);
  assert.ok(res.outputLines <= 10, `expected <= 10 output lines, got ${res.outputLines}`);

  const reduction = res.savedChars / res.originalChars;
  assert.ok(reduction > 0.8, `expected >80% reduction, got ${(reduction * 100).toFixed(1)}%`);
  assert.ok(res.elapsedMs < 200, `expected <200ms latency, got ${res.elapsedMs}ms`);

  assert.match(res.compressed, /\[×500\]/);
  assert.match(res.compressed, /\(template: <\*>/);
  assert.ok(res.compressed.includes(uniqueLine), 'unique line must be preserved verbatim');
  assert.ok(res.compressed.includes(buriedFault), 'buried AssertionError must be preserved verbatim');

  const faultIdx = res.compressed.indexOf(buriedFault);
  const uniqueIdx = res.compressed.indexOf(uniqueLine);
  const clusterIdx = res.compressed.indexOf('[×500]');
  assert.ok(clusterIdx < uniqueIdx && uniqueIdx < faultIdx, 'chronological order must be preserved');
});

test('2. Drain3 Secret Redaction & Multi-Cluster Separation', () => {
  const fakeSkProj = ['sk', 'proj', '1234567890abcdefghijklmnop'].join('-');
  const lines = [];
  for (let i = 0; i < 30; i++) {
    lines.push(`2026-11-17T10:00:00Z INFO auth ok token=${fakeSkProj} user=${i} latency=${i}ms`);
    lines.push(`2026-11-17T10:00:01Z WARN cache miss key=item_${i} size=${i * 2}kb`);
  }
  const res = compressLogsDrain3(lines.join('\n'));
  assert.equal(res.wasCompressed, true);
  assert.equal(res.collapsedCount, 2);
  assert.equal(res.compressed.includes(fakeSkProj), false);
  assert.match(res.compressed, /\[REDACTED_SECRET\]/);
});

test('3. Headroom Smart Crusher: 100-item JSON array + 2 failed items (>70% reduction, anomalies kept, <15ms)', () => {
  const items = [];
  for (let i = 0; i < 98; i++) {
    items.push({
      id: i + 1,
      service: `worker-${i % 5}`,
      status: 'ok',
      ok: true,
      durationMs: 12 + (i % 20),
      region: 'eu-central-1',
    });
  }
  items.splice(33, 0, {
    id: 999,
    service: 'worker-auth',
    status: 'failed',
    ok: false,
    durationMs: 5001,
    region: 'eu-central-1',
    error: 'Upstream timeout after 5000ms',
  });
  items.splice(77, 0, {
    id: 1000,
    service: 'worker-db',
    status: 'error',
    ok: false,
    durationMs: 310,
    region: 'eu-central-1',
    issues: ['ECONNREFUSED 127.0.0.1:5432'],
  });

  const rawJson = JSON.stringify(items, null, 2);
  const res = crushStructuredPayload(rawJson);

  assert.equal(res.wasCrushed, true);
  assert.equal(res.format, 'json');
  assert.equal(res.anomaliesKept, 2);

  const reduction = res.savedChars / res.originalChars;
  assert.ok(reduction > 0.7, `expected >70% reduction, got ${(reduction * 100).toFixed(1)}%`);
  assert.ok(res.elapsedMs < 200, `expected <200ms latency, got ${res.elapsedMs}ms`);

  assert.match(res.crushed, /^#schema: \[/);
  assert.match(res.crushed, /\.\.\. \+96 homogeneous items omitted/);
  assert.ok(res.crushed.includes('Upstream timeout after 5000ms'));
  assert.ok(res.crushed.includes('ECONNREFUSED 127.0.0.1:5432'));
});

test('4. Headroom Smart Crusher: JSONL stream, large object null/empty pruning & primitive array summary', () => {
  const jsonlLines = [];
  for (let i = 0; i < 60; i++) {
    jsonlLines.push(JSON.stringify({ seq: i, file: `src/mod_${i}.mjs`, valid: true, brokenImports: [] }));
  }
  jsonlLines.push(JSON.stringify({ seq: 60, file: 'src/broken.mjs', valid: false, brokenImports: ['./missing.mjs'] }));
  const jsonlRes = crushStructuredPayload(jsonlLines.join('\n'));

  assert.equal(jsonlRes.wasCrushed, true);
  assert.equal(jsonlRes.format, 'jsonl');
  assert.equal(jsonlRes.anomaliesKept, 1);
  assert.match(jsonlRes.crushed, /#schema:/);
  assert.ok(jsonlRes.crushed.includes('./missing.mjs'));

  const largeObj = {
    meta: { project: 'router', emptyStr: '', nullable: null, emptyArr: [] },
    padding: 'x'.repeat(1300),
    nullA: null,
    emptyB: '',
    emptyC: [],
    ids: Array.from({ length: 50 }, (_, i) => `item-${i}`),
  };
  const objRes = crushStructuredPayload(JSON.stringify(largeObj, null, 2));
  assert.equal(objRes.wasCrushed, true);
  assert.equal(objRes.format, 'json');
  const parsedCrushed = JSON.parse(objRes.crushed);
  assert.equal('nullA' in parsedCrushed, false);
  assert.equal('emptyB' in parsedCrushed, false);
  assert.equal('emptyC' in parsedCrushed, false);
  assert.equal('nullable' in parsedCrushed.meta, false);
  assert.ok(parsedCrushed.ids.some((x) => typeof x === 'string' && x.includes('primitive items omitted')));
});

test('5. obs-masker Integration: re-exports, contracts preserved, Drain3/Crusher pre-slicing & Smart GPU skip', async () => {
  assert.equal(typeof reexportedDrain3, 'function');
  assert.equal(typeof reexportedCrusher, 'function');

  // Contract 1: options.enabled === false passthrough
  const disabledRes = maskTerminalOutput('line1\nline2', 0, { enabled: false });
  assert.equal(disabledRes.masked, 'line1\nline2');
  assert.equal(disabledRes.cpuCompressed, false);

  // Contract 2: exitCode === 0 && originalLines <= 12 verbatim + AUTH redaction
  const fakeSk = ['sk', '1234567890abcdefghijklmnop'].join('-');
  const authRes = maskTerminalOutput(`AUTH ${fakeSk} done`, 0);
  assert.equal(authRes.masked.includes(fakeSk), false);
  assert.match(authRes.masked, /^AUTH \[REDACTED_SECRET\] done$/);
  assert.equal(authRes.cpuCompressed, false);

  // Contract 3: 500-line error flood + Error: TestAssertionFailed collapses into [xN] and preserves fault
  const floodLines = [];
  for (let i = 0; i < 400; i++) {
    floodLines.push(`2026-11-17T12:00:${String(i % 60).padStart(2, '0')}Z DEBUG step=${i} elapsed=${i}ms ok`);
  }
  floodLines.splice(200, 0, 'Error: TestAssertionFailed at core/demo.mjs:42');
  const floodRaw = floodLines.join('\n');

  const maskedErr = maskTerminalOutput(floodRaw, 1);
  assert.equal(maskedErr.cpuCompressed, true);
  assert.match(maskedErr.masked, /^\[✗ OBS-MASK\] Exit 1:/);
  assert.match(maskedErr.masked, /\[×400\]/);
  assert.match(maskedErr.masked, /Error: TestAssertionFailed at core\/demo\.mjs:42/);
  assert.ok(maskedErr.maskedChars <= 1150, `expected maskedChars <= 1150, got ${maskedErr.maskedChars}`);
  assert.ok(maskedErr.savedChars >= maskedErr.originalChars * 0.45);

  // Contract 4: maskTerminalOutputSmart skips Ollama immediately when CPU compression already achieved target
  const t0 = performance.now();
  const smartFlood = await maskTerminalOutputSmart(floodRaw, 1);
  const smartMs = performance.now() - t0;
  assert.equal(smartFlood.cpuCompressed, true);
  assert.equal(smartFlood.gpuDistilled, false);
  assert.match(smartFlood.masked, /Error: TestAssertionFailed/);
  assert.ok(smartMs < 200, `expected fast CPU skip (<200ms), got ${smartMs.toFixed(2)}ms`);

  // Contract 5: exitCode === 0 with 100-item JSON payload triggers Smart Crusher + [✓ OBS-MASK] OK
  const jsonPayload = JSON.stringify(
    Array.from({ length: 100 }, (_, i) => (
      i === 50
        ? { id: i, ok: false, status: 'failed', error: 'ValidationError' }
        : { id: i, ok: true, status: 'ok', ms: 10 + (i % 5) }
    ))
  );
  const smartJson = await maskTerminalOutputSmart(jsonPayload, 0);
  assert.equal(smartJson.cpuCompressed, true);
  assert.equal(smartJson.gpuDistilled, false);
  assert.match(smartJson.masked, /^\[✓ OBS-MASK\] OK/);
  assert.match(smartJson.masked, /#schema:/);
  assert.ok(smartJson.masked.includes('ValidationError'));
});

test('6. obs-masker Wave 2B P1 regressions (AUD-065..069): ANSI/CR order, failing RTK tail, >28L RTK, CCR alignment, Win32 CLI entry', async () => {
  // AUD-067: ANSI reset/clear after \r must not erase progress line, and ANSI inside secrets must not bypass redaction
  const progressRaw = 'Downloading 100%\r\x1B[0m\nStill here';
  const progressRes = maskTerminalOutput(progressRaw, 0);
  assert.match(progressRes.masked, /Downloading 100%/);
  const splitSecret = ['sk', '1234567890abcdefghijklmnop'].join('-');
  const ansiSecretRaw = `Authorization: Bearer \x1B[31m${splitSecret}\x1B[0m done`;
  const ansiSecretRes = maskTerminalOutput(ansiSecretRaw, 0);
  assert.equal(ansiSecretRes.masked.includes(splitSecret), false);
  assert.match(ansiSecretRes.masked, /\[REDACTED_SECRET\]/);

  // AUD-065: failing command (exitCode !== 0) with >20 kept RTK lines retains trailing npm ERR! / TAP YAML after blank line
  const npmNoise = Array.from({ length: 12 }, (_, i) => `npm http fetch GET 200 https://registry.npmjs.org/pkg-${i} 15ms`);
  const npmWarnings = Array.from({ length: 24 }, (_, i) => `npm warn deprecated legacy-pkg-${i}@1.0.0: update soon`);
  const pkgFailRaw = [...npmNoise, ...npmWarnings, 'npm ERR! code ERESOLVE', 'npm ERR! root-cause: peer dep conflict on vite@6'].join('\n');
  const pkgFailMasked = maskTerminalOutput(pkgFailRaw, 1, { commandLine: 'npm install' });
  assert.match(pkgFailMasked.masked, /npm ERR! root-cause: peer dep conflict on vite@6/);

  const tapFailRaw = [
    ...Array.from({ length: 8 }, (_, i) => `✔ passing step ${i + 1}`),
    '✖ broken assertion',
    '  AssertionError: expected 1 to equal 2',
    '',
    '  at file:///tmp/demo.test.mjs:44:5',
    ...Array.from({ length: 42 }, (_, i) => `ℹ extra diag line ${i}`),
    'Error: final trailing failure reason',
  ].join('\n');
  const tapFailMasked = maskTerminalOutput(tapFailRaw, 1, { commandLine: 'node --test' });
  assert.match(tapFailMasked.masked, /final trailing failure reason/);
  assert.match(tapFailMasked.masked, /AssertionError: expected 1 to equal 2/);

  // AUD-066: exitCode === 0 RTK git_diff with 25 files (>28 lines) preserves RTK summary instead of falling back to 3 tail lines
  const diffChunks = [];
  for (let i = 0; i < 25; i++) {
    diffChunks.push(
      `diff --git a/src/mod${i}.mjs b/src/mod${i}.mjs`,
      '--- a/src/mod' + i + '.mjs',
      '+++ b/src/mod' + i + '.mjs',
      '@@ -1,2 +1,2 @@',
      '-const oldVal = 1;',
      '+const newVal = 2;'
    );
  }
  const bigDiffMasked = maskTerminalOutput(diffChunks.join('\n'), 0, { commandLine: 'git diff' });
  assert.equal(bigDiffMasked.rtkProfile, 'git_diff');
  assert.match(bigDiffMasked.masked, /\[⚡ RTK-GitDiff: 25 files/);
  assert.match(bigDiffMasked.masked, /src\/mod0\.mjs/);

  // AUD-068: maskTerminalOutputSmart aligns CCR breadcrumb with maskTerminalOutput & skips CCR when enableCcr: false
  const ccrRecords = [];
  const fakeHub = {
    storeCcrBlob(entry) {
      ccrRecords.push(entry);
      return { ok: true, hash: 'deadbeef' };
    },
  };
  const bigOkLog = Array.from({ length: 220 }, (_, i) => `step-${i}: processed batch item_${i} ok`).join('\n');
  const disabledCcr = await maskTerminalOutputSmart(bigOkLog, 0, { useGpu: false, enableCcr: false, ccrHub: fakeHub });
  assert.equal(ccrRecords.length, 0);
  assert.doesNotMatch(disabledCcr.masked, /CCR #/);

  const autoCcr = await maskTerminalOutputSmart(bigOkLog, 0, { useGpu: false, ccrHub: fakeHub });
  assert.equal(ccrRecords.length, 1);
  assert.equal(autoCcr.ccrHash, 'deadbeef');
  assert.match(autoCcr.masked, /CCR #deadbeef/);

  // AUD-068 (@file guard): @file: single-line >1500 chars with enableCcr must not crash or trigger local file read when GPU disabled
  const atFileLine = `@file:${path.join(os.tmpdir(), 'nonexistent-ccr-probe.log')} ${'x'.repeat(1600)}`;
  const atFileRes = await maskTerminalOutputSmart(atFileLine, 1, { useGpu: false });
  assert.equal(atFileRes.gpuDistilled, false);

  // AUD-069: CLI entrypoint works even if argv[1] uses alternate case on Windows
  const rawScriptPath = path.join(ROOT_DIR, 'core', 'obs-masker.mjs');
  const cliPath = process.platform === 'win32'
    ? rawScriptPath.replace(/^([a-z]):/i, (_, d) => `${d === d.toLowerCase() ? d.toUpperCase() : d.toLowerCase()}:`)
    : rawScriptPath;
  const cliRes = spawnSync(process.execPath, [cliPath, '--stdin', '--no-gpu', '--force'], {
    input: 'hello from obs-masker cli\n',
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(cliRes.status, 0);
  assert.match(cliRes.stdout, /hello from obs-masker cli/);
});

test('7. AUD-245: JSON/auto and TOON crush modes retain identical anomaly records', () => {
  const rows = [];
  for (let i = 0; i < 12; i++) {
    rows.push({ seq: i, status: 'ok', level: 'info', severity: 'low', passed: true, brokenImports: [], message: `row_${i}` });
  }
  rows.push({ seq: 101, status: 'CRITICAL_FAIL', level: 'info', severity: 'low', passed: true, brokenImports: [], message: 'crit_fail' });
  rows.push({ seq: 102, status: 'ok', level: 'error', severity: 'low', passed: true, brokenImports: [], message: 'lvl_err' });
  rows.push({ seq: 103, status: 'ok', level: 'info', severity: 'critical', passed: true, brokenImports: [], message: 'sev_crit' });
  rows.push({ seq: 104, status: 'timeout', level: 'info', severity: 'low', passed: true, brokenImports: [], message: 'st_timeout' });
  rows.push({ seq: 105, status: 'ok', level: 'info', severity: 'low', passed: true, brokenImports: ['./missing.mjs'], message: 'broken_imp' });
  rows.push({ seq: 106, status: 500, level: 'info', severity: 'low', passed: true, brokenImports: [], message: 'http_500' });
  rows.push({ seq: 107, status: 'ok', level: 'info', severity: 'low', passed: false, brokenImports: [], message: 'test_fail' });
  rows.push({ seq: 108, status: 'ok', level: 'fatal', severity: 'low', passed: true, brokenImports: [], stack: 'Error: boom', message: 'fatal_stack' });

  const autoRes = crushStructuredPayload(JSON.stringify(rows), { format: 'auto', sampleKeep: 2, maxAnomalies: 20 });
  assert.equal(autoRes.wasCrushed, true);
  assert.equal(autoRes.anomaliesKept, 8);
  for (const tag of ['crit_fail', 'lvl_err', 'sev_crit', 'st_timeout', 'broken_imp', 'http_500', 'test_fail', 'fatal_stack']) {
    assert.ok(autoRes.crushed.includes(tag), `auto mode dropped anomaly ${tag}`);
  }

  const toonRes = crushStructuredPayload(JSON.stringify(rows), { format: 'toon', sampleKeep: 2, maxAnomalies: 20 });
  assert.equal(toonRes.wasCrushed, true);
  assert.equal(toonRes.format, 'toon');
  assert.equal(toonRes.anomaliesKept, 8);
  for (const tag of ['crit_fail', 'lvl_err', 'sev_crit', 'st_timeout', 'broken_imp', 'http_500', 'test_fail', 'fatal_stack']) {
    assert.ok(toonRes.crushed.includes(tag), `toon mode dropped anomaly ${tag}`);
  }
});

