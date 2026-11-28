import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  initLedger,
  parseCliArgs,
  withLedgerLock,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';
import { auditFileItem } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from '../skills/deep-stress-auditor/scripts/lib/graph-and-contracts.mjs';
import { collectAndDetectStack } from '../skills/deep-stress-auditor/scripts/lib/stack-detector.mjs';

function makeTmpDir(prefix = 'wave2f-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Wave 2F Step 1: audit-ledger lock eviction, hubScore blastScore, and boolean CLI flags (AUD-511, AUD-510, AUD-512)', () => {
  const tmpDir = makeTmpDir('wave2f-s1-ledger-');
  try {
    // AUD-511: atomic stale lock eviction
    const ledgerPath = path.join(tmpDir, 'ledger.json');
    const lockDir = `${ledgerPath}.lock`;
    fs.mkdirSync(lockDir, { recursive: true });
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(lockDir, oldTime, oldTime);

    const ran = withLedgerLock(ledgerPath, () => {
      assert.equal(fs.existsSync(lockDir), true);
      return 42;
    }, { staleMs: 1000, timeoutMs: 2000 });
    assert.equal(ran, 42);
    assert.equal(fs.existsSync(lockDir), false);

    // AUD-512: boolean flags before positional targetDir must not consume targetDir
    const parsed1 = parseCliArgs(['next', '--claim', '/repo/target', '--json']);
    assert.equal(parsed1.cmd, 'next');
    assert.equal(parsed1.targetDir, '/repo/target');
    assert.equal(parsed1.flags.claim, true);
    assert.equal(parsed1.flags.json, true);

    const parsed2 = parseCliArgs(['reset', '--pending-only', '/repo/two']);
    assert.equal(parsed2.cmd, 'reset');
    assert.equal(parsed2.targetDir, '/repo/two');
    assert.equal(parsed2.flags['pending-only'], true);

    // AUD-510 & AUD-223: initLedger uses hubScore (including 0-importer complex hub)
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const branches = Array.from({ length: 18 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');
    fs.writeFileSync(
      path.join(repoDir, 'complex-hub.mjs'),
      `export function heavy(x) {\n${branches}\n  return -1;\n}\n`,
      'utf8'
    );
    const outLedger = path.join(tmpDir, 'hub-ledger.json');
    const initRes = initLedger(repoDir, { ledgerPath: outLedger });
    assert.equal(initRes.added, 1);
    const saved = JSON.parse(fs.readFileSync(outLedger, 'utf8'));
    const hubEntry = saved.files['complex-hub.mjs'];
    assert.ok(hubEntry, 'complex-hub.mjs should be tracked');
    assert.ok(hubEntry.blastScore > 0, `Expected complexity-weighted blastScore > 0, got ${hubEntry.blastScore}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2F Step 1: graph-and-contracts directory vs index resolution, case canonicalization, and 3-node star cycle (AUD-223..AUD-226)', () => {
  const tmpDir = makeTmpDir('wave2f-s1-graph-');
  try {
    // AUD-224: extensionless import pointing to directory with index.mjs (and sibling dir)
    fs.mkdirSync(path.join(tmpDir, 'utils'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'utils', 'index.mjs'), 'export const helper = () => 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'consumer.mjs'), "import { missingFn, helper } from './utils';\nexport const v = helper() + missingFn();\n", 'utf8');

    // AUD-226: 3-node export * cycle A -> B -> C -> A
    fs.writeFileSync(path.join(tmpDir, 'a.mjs'), "export * from './b.mjs';\nexport const symA = 1;\n", 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'b.mjs'), "export * from './c.mjs';\nexport const symB = 2;\n", 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'c.mjs'), "export * from './a.mjs';\nexport const symC = 3;\n", 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'use-cycle.mjs'), "import { symA } from './b.mjs';\nexport const res = symA;\n", 'utf8');

    // AUD-225: case mismatch on case-insensitive FS (Windows/macOS) still resolves canonical relPath
    fs.writeFileSync(path.join(tmpDir, 'ExactCase.mjs'), 'export const exactSym = 7;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'case-consumer.mjs'), "import { exactSym } from './exactcase.mjs';\nexport const z = exactSym;\n", 'utf8');

    const stack = collectAndDetectStack(tmpDir);
    const fileResults = stack.files.map((f) => auditFileItem({ ...f }));
    const cross = analyzeCrossFileAndContracts({
      rootDir: tmpDir,
      dirEntriesCache: stack.dirEntriesCache,
      manifests: stack.manifests,
      rootPkg: {},
      fileResults,
    });

    // AUD-224 check: './utils' resolved to 'utils/index.mjs', so missingFn is caught and utils/index.mjs is NOT orphan
    const brokenImports = cross.findings.filter((f) => f.ruleId === 'BROKEN_NAMED_EXPORT');
    assert.ok(brokenImports.some((f) => f.file === 'consumer.mjs' && f.evidence.includes('missingFn')));
    assert.equal(cross.findings.some((f) => f.ruleId === 'ORPHAN_MODULE' && f.file === 'utils/index.mjs'), false);

    // AUD-226 check: symA via ./b.mjs must NOT report false BROKEN_NAMED_EXPORT
    assert.equal(
      brokenImports.some((f) => f.file === 'use-cycle.mjs' && f.evidence.includes('symA')),
      false,
      '3-node export * cycle must not poison transitiveExportCache'
    );

    // AUD-225 check: on case-insensitive FS, ExactCase.mjs gets reverseDeps even with mismatched import casing
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.equal(cross.adjMap.get('case-consumer.mjs')?.includes('ExactCase.mjs'), true);
      assert.equal(cross.findings.some((f) => f.ruleId === 'ORPHAN_MODULE' && f.file === 'ExactCase.mjs'), false);
    }
    // AUD-223 check: blastRadiusHubs exposes both hubScore and score
    for (const h of cross.blastRadiusHubs) {
      assert.equal(typeof h.hubScore, 'number');
      assert.equal(h.score, h.hubScore);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
