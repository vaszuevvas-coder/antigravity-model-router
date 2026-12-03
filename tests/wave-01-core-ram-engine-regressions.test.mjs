import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { shutdownCpuPool } from '../core/cpu-worker-pool.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';

registerSuiteLifecycle(test, { cleanupFns: [shutdownCpuPool] });

async function waitUntil(pred, timeoutMs = 2500, stepMs = 15, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.ok(pred(), `Timed out waiting for ${label} after ${timeoutMs}ms`);
}

test('AUD-032: incremental upsertFile/removeEntry refreshes deps on config edits, Go sibling additions, and shadowed imports', () => {
  const tmpWs = makeTempDir('wave01-aud032-');
  const engine = new RamMemoryEngine({ budgetMb: 256, sqliteKnowledgeEnabled: false });
  try {
    // 1. tsconfig.json alias edit + removal
    const tsconfigPath = path.join(tmpWs, 'tsconfig.json');
    fs.mkdirSync(path.join(tmpWs, 'src', 'v1'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs, 'src', 'v2'), { recursive: true });
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/v1/*'] } } }, null, 2),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpWs, 'src', 'v1', 'util.ts'), 'export const ver = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'src', 'v2', 'util.ts'), 'export const ver = 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'src', 'main.ts'), "import { ver } from '@app/util';\nexport const out = ver;\n", 'utf8');

    // 2. go.mod edit + Go sibling *_test.go pairing
    const goModPath = path.join(tmpWs, 'go.mod');
    fs.mkdirSync(path.join(tmpWs, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs, 'cmd'), { recursive: true });
    fs.writeFileSync(goModPath, 'module example.com/oldmod\n\ngo 1.22\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'pkg', 'lib.go'), 'package pkg\nfunc Lib() {}\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpWs, 'cmd', 'main.go'),
      'package main\nimport "example.com/newmod/pkg"\nfunc main() { pkg.Lib() }\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpWs, 'pkg', 'foo_test.go'), 'package pkg\nfunc TestFoo() {}\n', 'utf8');

    // 3. Shadowed import: src/foo/index.mjs -> shadowed later by src/foo.mjs
    fs.mkdirSync(path.join(tmpWs, 'src', 'foo'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, 'src', 'foo', 'index.mjs'), 'export const kind = "index";\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpWs, 'src', 'consumer.mjs'),
      "import { kind } from './foo';\nexport const used = kind;\n",
      'utf8'
    );

    engine.warmWorkspace(tmpWs, { startWatcher: false });
    const ws = engine.getOrCreateWorkspace(tmpWs);

    // Verify initial state
    assert.equal(ws.forwardDeps.get('src/main.ts')?.has('src/v1/util.ts'), true);
    assert.equal(ws.reverseDeps.get('src/v1/util.ts')?.has('src/main.ts'), true);
    assert.equal(Boolean(ws.forwardDeps.get('cmd/main.go')?.has('pkg/lib.go')), false);
    assert.equal(ws.forwardDeps.get('src/consumer.mjs')?.has('src/foo/index.mjs'), true);

    // Edit tsconfig.json to point @app/* to src/v2/*
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/v2/*'] } } }, null, 2) + '\n',
      'utf8'
    );
    const futureTs = (Date.now() + 2000) / 1000;
    fs.utimesSync(tsconfigPath, futureTs, futureTs);
    engine.upsertFile(tmpWs, tsconfigPath, { rebuildDeps: true });

    assert.equal(ws.forwardDeps.get('src/main.ts')?.has('src/v2/util.ts'), true, 'tsconfig edit must relink forwardDeps to src/v2/util.ts');
    assert.equal(Boolean(ws.forwardDeps.get('src/main.ts')?.has('src/v1/util.ts')), false, 'tsconfig edit must remove stale edge to src/v1/util.ts');
    assert.equal(ws.reverseDeps.get('src/v2/util.ts')?.has('src/main.ts'), true, 'tsconfig edit must populate reverseDeps for src/v2/util.ts');
    assert.equal(Boolean(ws.reverseDeps.get('src/v1/util.ts')?.has('src/main.ts')), false, 'tsconfig edit must clear stale reverseDeps for src/v1/util.ts');

    // Remove tsconfig.json -> alias edge must be cleared
    fs.unlinkSync(tsconfigPath);
    engine.removeEntry(ws, 'tsconfig.json');
    assert.equal(Boolean(ws.forwardDeps.get('src/main.ts')?.has('src/v2/util.ts')), false, 'removing tsconfig.json must clear alias forwardDeps');
    assert.equal(Boolean(ws.reverseDeps.get('src/v2/util.ts')?.has('src/main.ts')), false, 'removing tsconfig.json must clear alias reverseDeps');

    // Edit go.mod -> Go module imports must relink
    fs.writeFileSync(goModPath, 'module example.com/newmod\n\ngo 1.22\n', 'utf8');
    engine.upsertFile(tmpWs, goModPath, { rebuildDeps: true });
    assert.equal(ws.forwardDeps.get('cmd/main.go')?.has('pkg/lib.go'), true, 'go.mod edit must relink cmd/main.go -> pkg/lib.go');
    assert.equal(ws.reverseDeps.get('pkg/lib.go')?.has('cmd/main.go'), true, 'go.mod edit must populate reverseDeps on pkg/lib.go');

    // Add pkg/foo.go after pkg/foo_test.go -> sibling test must link even with empty imports
    const fooGoPath = path.join(tmpWs, 'pkg', 'foo.go');
    fs.writeFileSync(fooGoPath, 'package pkg\nfunc Foo() {}\n', 'utf8');
    engine.upsertFile(tmpWs, fooGoPath, { rebuildDeps: true });
    assert.equal(ws.forwardDeps.get('pkg/foo_test.go')?.has('pkg/foo.go'), true, 'adding pkg/foo.go must link sibling pkg/foo_test.go -> pkg/foo.go');
    assert.equal(ws.reverseDeps.get('pkg/foo.go')?.has('pkg/foo_test.go'), true, 'adding pkg/foo.go must link reverseDeps pkg/foo.go <- pkg/foo_test.go');

    // Add src/foo.mjs shadowing src/foo/index.mjs -> consumer must switch without leaving phantom edge
    const fooMjsPath = path.join(tmpWs, 'src', 'foo.mjs');
    fs.writeFileSync(fooMjsPath, 'export const kind = "file";\n', 'utf8');
    engine.upsertFile(tmpWs, fooMjsPath, { rebuildDeps: true });
    assert.equal(ws.forwardDeps.get('src/consumer.mjs')?.has('src/foo.mjs'), true, 'shadowing file src/foo.mjs must be linked');
    assert.equal(Boolean(ws.forwardDeps.get('src/consumer.mjs')?.has('src/foo/index.mjs')), false, 'obsolete shadowed edge to src/foo/index.mjs must be removed');
    assert.equal(Boolean(ws.reverseDeps.get('src/foo/index.mjs')?.has('src/consumer.mjs')), false, 'obsolete reverseDep on src/foo/index.mjs must be removed');
  } finally {
    engine.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-030: ensureWatcher ignores unchanged files for maxFiles/onFileUpsert, purges symlink/dir replacements, and prunes deleted files on dir events', async () => {
  const tmpWs = makeTempDir('wave01-aud030-');
  const upsertNotifications = [];
  const engine = new RamMemoryEngine({
    budgetMb: 256,
    sqliteKnowledgeEnabled: false,
    onFileUpsert: (_wsRoot, entry) => {
      upsertNotifications.push(entry?.relPath || '');
    },
  });
  try {
    const bulkDir = path.join(tmpWs, 'bulk');
    const srcDir = path.join(tmpWs, 'src');
    const targetDir = path.join(tmpWs, 'ext_target');
    fs.mkdirSync(bulkDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    for (let i = 0; i < 285; i++) {
      const name = `f_${String(i).padStart(3, '0')}.mjs`;
      fs.writeFileSync(path.join(bulkDir, name), `export const v_${i} = ${i};\n`, 'utf8');
    }
    const victimFile = path.join(srcDir, 'victim.mjs');
    const symFile = path.join(srcDir, 'sym.mjs');
    const goneFile = path.join(srcDir, 'gone.mjs');
    fs.writeFileSync(victimFile, 'export const victim = "stale-file";\n', 'utf8');
    fs.writeFileSync(symFile, 'export const sym = "stale-sym";\n', 'utf8');
    fs.writeFileSync(goneFile, 'export const gone = "stale-gone";\n', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'real.mjs'), 'export const real = 1;\n', 'utf8');

    engine.warmWorkspace(tmpWs, { startWatcher: true });
    const ws = engine.getOrCreateWorkspace(tmpWs);
    assert.ok(ws.watcher, 'watcher must be active');
    upsertNotifications.length = 0;

    // 1. Edit file #280 in a 285-file directory and emit a directory watch event on 'bulk'
    const file280 = path.join(bulkDir, 'f_280.mjs');
    fs.writeFileSync(file280, 'export const v_280 = "UPDATED_280";\n', 'utf8');
    const tPlus = (Date.now() + 2000) / 1000;
    fs.utimesSync(file280, tPlus, tPlus);
    // Clear any native file event timer and deterministically fire the directory event on 'bulk'
    for (const [k, t] of ws.watchTimers.entries()) {
      clearTimeout(t);
      ws.watchTimers.delete(k);
    }
    upsertNotifications.length = 0;
    ws.watcher.emit('change', 'change', 'bulk');

    await waitUntil(
      () => ws.files.get('bulk/f_280.mjs')?.buf?.toString('utf8').includes('UPDATED_280'),
      2500,
      20,
      'bulk/f_280.mjs updated past 256 unchanged files'
    );
    assert.deepEqual(
      upsertNotifications,
      ['bulk/f_280.mjs'],
      'onFileUpsert must fire only for the 1 changed file, not for unchanged siblings'
    );

    // Spurious single-file event on an unchanged file must NOT trigger onFileUpsert
    const prevUpdates = engine.stats.watcherUpdates;
    ws.watcher.emit('change', 'change', 'bulk/f_001.mjs');
    await waitUntil(() => engine.stats.watcherUpdates > prevUpdates, 2000, 20, 'unchanged single-file watcher event processed');
    assert.deepEqual(upsertNotifications, ['bulk/f_280.mjs'], 'unchanged single-file watch event must not invoke onFileUpsert');

    // 2. Replace cached file src/victim.mjs with a directory src/victim.mjs/
    fs.unlinkSync(victimFile);
    fs.mkdirSync(victimFile, { recursive: true });
    fs.writeFileSync(path.join(victimFile, 'inner.mjs'), 'export const inner = true;\n', 'utf8');
    ws.watcher.emit('change', 'rename', 'src/victim.mjs');
    await waitUntil(
      () => !ws.files.has('src/victim.mjs') && ws.files.has('src/victim.mjs/inner.mjs'),
      2500,
      20,
      'directory replacement purges stale src/victim.mjs file entry'
    );

    // 3. Replace cached file src/sym.mjs with a symlink/junction (existsSync=true, lstat.isFile()=false)
    fs.unlinkSync(symFile);
    try {
      fs.symlinkSync(path.join(targetDir, 'real.mjs'), symFile, 'file');
    } catch {
      fs.symlinkSync(targetDir, symFile, 'junction');
    }
    assert.equal(fs.existsSync(symFile), true, 'symlink/junction must exist on disk');
    assert.equal(fs.lstatSync(symFile).isFile(), false, 'symlink/junction must not be a regular file');
    ws.watcher.emit('change', 'rename', 'src/sym.mjs');
    await waitUntil(
      () => !ws.files.has('src/sym.mjs'),
      2500,
      20,
      'symlink replacement purges stale src/sym.mjs file entry'
    );

    // 4. Delete src/gone.mjs and emit only a parent directory watch event on 'src'
    fs.unlinkSync(goneFile);
    for (const [k, t] of ws.watchTimers.entries()) {
      clearTimeout(t);
      ws.watchTimers.delete(k);
    }
    ws.watcher.emit('change', 'change', 'src');
    await waitUntil(
      () => !ws.files.has('src/gone.mjs'),
      2500,
      20,
      'directory watch event prunes deleted src/gone.mjs'
    );
  } finally {
    engine.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-033: live .agentignore update via fs.watch purges newly ignored cached files from RAM and search', async () => {
  const tmpWs = makeTempDir('wave01-aud033-');
  const engine = new RamMemoryEngine({ budgetMb: 256, sqliteKnowledgeEnabled: false });
  try {
    fs.mkdirSync(path.join(tmpWs, 'private'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, 'private', 'keys.json'),
      JSON.stringify({ apiKey: 'ZIRCONIUM_VAULT_CREDENTIAL_991' }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpWs, 'src', 'public.mjs'), 'export const publicFlag = "EMERALD_BANNER_VALUE_112";\n', 'utf8');

    engine.warmWorkspace(tmpWs, { startWatcher: true });
    const ws = engine.getOrCreateWorkspace(tmpWs);
    assert.equal(ws.files.has('private/keys.json'), true);
    assert.ok(engine.search(tmpWs, 'ZIRCONIUM_VAULT_CREDENTIAL_991').results.some((r) => r.file === 'private/keys.json'));

    // User creates .agentignore blocking private/
    fs.writeFileSync(path.join(tmpWs, '.agentignore'), 'private/\n', 'utf8');
    ws.watcher.emit('change', 'rename', '.agentignore');

    await waitUntil(
      () => !ws.files.has('private/keys.json'),
      2500,
      20,
      'private/keys.json purged from RAM after .agentignore update'
    );
    assert.equal(ws.files.has('src/public.mjs'), true, 'non-ignored files must remain cached');
    const afterSearch = engine.search(tmpWs, 'ZIRCONIUM_VAULT_CREDENTIAL_991');
    assert.equal(
      afterSearch.results.length,
      0,
      'purged file must no longer appear in ram_search'
    );
    const pack = engine.getContextPack(tmpWs, 'ZIRCONIUM_VAULT_CREDENTIAL_991');
    assert.equal(
      String(pack?.formatted || '').includes('ZIRCONIUM_VAULT_CREDENTIAL_991'),
      false,
      'purged file must no longer appear in ram_context_pack'
    );
  } finally {
    engine.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-031: coalesced warmWorkspaceAsync preserves startWatcher: true from concurrent caller', async () => {
  const tmpWs = makeTempDir('wave01-aud031-');
  const engine = new RamMemoryEngine({ budgetMb: 256, sqliteKnowledgeEnabled: false, defaultStartWatcher: false });
  try {
    const srcDir = path.join(tmpWs, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    // >=25 files so warmWorkspaceAsync takes the async runCpuBatch path and yields
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(srcDir, `mod_${i}.mjs`), `export function fn_${i}(x) { return x + ${i}; }\n`, 'utf8');
    }

    const p1 = engine.warmWorkspaceAsync(tmpWs, { startWatcher: false });
    const p2 = engine.warmWorkspaceAsync(tmpWs, { startWatcher: true });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1, r2, 'concurrent warmWorkspaceAsync calls must coalesce to the same warm run');
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    const ws = engine.getOrCreateWorkspace(tmpWs);
    assert.ok(ws.watcher !== null, 'coalesced warmWorkspaceAsync must start watcher when any caller passed startWatcher: true');
    assert.equal(Boolean(ws._wantWatcherOnWarm), false, '_wantWatcherOnWarm must reset after warm completes');
  } finally {
    engine.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-029: warmWorkspaceAsync reloads files whose mtime moved backwards (git checkout / rollback)', async () => {
  const tmpWs = makeTempDir('wave01-aud029-');
  const engine = new RamMemoryEngine({ budgetMb: 256, sqliteKnowledgeEnabled: false });
  try {
    const aPath = path.join(tmpWs, 'a.mjs');
    fs.writeFileSync(aPath, 'export const state = "V2_NEWER_CONTENT";\n', 'utf8');
    const t2 = Date.now() / 1000;
    fs.utimesSync(aPath, t2, t2);

    const first = await engine.warmWorkspaceAsync(tmpWs, { startWatcher: false });
    assert.equal(first.ok, true);
    const ws = engine.getOrCreateWorkspace(tmpWs);
    assert.ok(ws.files.get('a.mjs')?.buf?.toString('utf8').includes('V2_NEWER_CONTENT'));

    // Roll back file to older content with an earlier mtime (T1 < T2)
    fs.writeFileSync(aPath, 'export const state = "V1_ROLLED_BACK";\n', 'utf8');
    const t1 = t2 - 120;
    fs.utimesSync(aPath, t1, t1);

    const second = await engine.warmWorkspaceAsync(tmpWs, { startWatcher: false });
    assert.equal(second.ok, true);
    assert.ok(
      ws.files.get('a.mjs')?.buf?.toString('utf8').includes('V1_ROLLED_BACK'),
      'warmWorkspaceAsync must reload file when mtime moves backwards'
    );
  } finally {
    engine.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});
