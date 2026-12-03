import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { buildStandaloneGraphArchive } from '../scripts/pack-standalone-graph.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Minimal ZIP reader & extractor for testing Central Directory modes and live unpacking.
 * @param {Buffer} buf
 */
function parseZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD record not found');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, 'Invalid Central Directory signature');
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttrs = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, 'Invalid Local File Header signature');
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const rawPayload = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(rawPayload) : Buffer.from(rawPayload);
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    entries.push({ name, unixMode, data });
  }
  return entries;
}

test('Standalone macOS Project Map ZIP has POSIX 0755 LF launchers and serves live interactive graph', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-standalone-graph-'));
  const zipPath = path.join(tmpDir, 'Project-Map-Standalone-Mac.zip');
  const extractDir = path.join(tmpDir, 'extracted');
  const sampleProjDir = path.join(tmpDir, 'sample-mac-project');
  let child = null;

  try {
    const packRes = buildStandaloneGraphArchive({ repoRoot: ROOT_DIR, outPath: zipPath });
    assert.equal(packRes.ok, true);
    assert.ok(fs.existsSync(zipPath), 'ZIP file must be created');

    const entries = parseZipEntries(fs.readFileSync(zipPath));
    const byName = new Map(entries.map((e) => [e.name, e]));

    // 1. Verify macOS executable launchers have 0755 and strict LF line endings
    for (const execFile of [
      'Project-Map-Standalone/Start-Project-Map.command',
      'Project-Map-Standalone/start-mac.sh',
      'Project-Map-Standalone/standalone-graph.mjs',
    ]) {
      const ent = byName.get(execFile);
      assert.ok(ent, `Missing archive entry: ${execFile}`);
      assert.equal(ent.unixMode, 0o100755, `${execFile} must carry POSIX 0755 permissions`);
      const text = ent.data.toString('utf8');
      assert.equal(text.includes('\r\n'), false, `${execFile} must use LF line endings for macOS`);
    }

    // Verify ui-src and personal paths are excluded
    assert.equal(
      entries.some((e) => e.name.includes('/ui-src/') || e.name.includes('/tests/')),
      false,
      'Archive must exclude ui-src and tests'
    );
    const bundledState = JSON.parse(byName.get('Project-Map-Standalone/router-state.json').data.toString('utf8'));
    assert.equal(bundledState.uiLanguage, 'ru');
    assert.equal(bundledState.gpuEnabled, false);
    assert.equal(bundledState.gpuModelsDir, '');

    // 2. Extract ZIP cleanly and create a sample multi-file project
    for (const ent of entries) {
      const target = path.join(extractDir, ent.name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, ent.data);
    }

    fs.mkdirSync(path.join(sampleProjDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(sampleProjDir, 'src', 'core.mjs'),
      'export function compute(x) { return x * 2; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(sampleProjDir, 'src', 'index.mjs'),
      "import { compute } from './core.mjs';\nexport const result = compute(21);\n",
      'utf8'
    );

    // 3. Spawn standalone-graph.mjs from the extracted bundle in complete isolation
    const appRoot = path.join(extractDir, 'Project-Map-Standalone');
    const entryScript = path.join(appRoot, 'standalone-graph.mjs');
    child = spawn(process.execPath, [entryScript, '--no-open', '--port', '0', '--dir', sampleProjDir], {
      cwd: appRoot,
      env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const url = await new Promise((resolveUrl, rejectUrl) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        rejectUrl(new Error(`Timeout waiting for standalone server. stdout=${stdout} stderr=${stderr}`));
      }, 15000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const m = /URL:\s*(http:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[1]);
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`Standalone server exited early (${code}). stderr=${stderr}`));
      });
    });

    const parsedUrl = new URL(url);
    const origin = parsedUrl.origin;

    // 3a. Root redirects to ?view=graph
    const rootRes = await fetch(`${origin}/`, { redirect: 'manual' });
    assert.equal(rootRes.status, 302);
    assert.match(rootRes.headers.get('location') || '', /view=graph/);

    // 3b. Graph HTML renders cleanly
    const htmlRes = await fetch(url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="projectGraphModal"'), 'HTML must include #projectGraphModal');
    assert.ok(html.includes('id="pgBrowseWorkspaceBtn"'), 'HTML must include folder picker button');

    // 3c. /api/project-graph builds real nodes & edge for sampleProjDir
    const graphRes = await fetch(
      `${origin}/api/project-graph?rootDir=${encodeURIComponent(sampleProjDir)}`,
      { headers: { 'X-Router-Panel': 'antigravity-v38', Origin: origin } }
    );
    assert.equal(graphRes.status, 200);
    const graphData = await graphRes.json();
    assert.equal(graphData.ok, true, `Expected graphData.ok=true, got: ${JSON.stringify(graphData)}`);
    assert.ok(graphData.shownNodes >= 2, `Expected >=2 nodes, got ${graphData.shownNodes}`);
    assert.ok(graphData.shownEdges >= 1, `Expected >=1 edge, got ${graphData.shownEdges}`);

    // 3d. /api/project-graph/symbols, /path, /workspaces, and /api/state?sections=core all work
    const symRes = await fetch(
      `${origin}/api/project-graph/symbols?rootDir=${encodeURIComponent(sampleProjDir)}&file=src/index.mjs`,
      { headers: { 'X-Router-Panel': 'antigravity-v38', Origin: origin } }
    );
    assert.equal(symRes.status, 200);
    const symData = await symRes.json();
    assert.equal(symData.ok, true, `Expected symbols ok=true, got: ${JSON.stringify(symData)}`);

    const pathRes = await fetch(
      `${origin}/api/project-graph/path?rootDir=${encodeURIComponent(sampleProjDir)}&from=src/index.mjs&to=src/core.mjs`,
      { headers: { 'X-Router-Panel': 'antigravity-v38', Origin: origin } }
    );
    assert.equal(pathRes.status, 200);
    const pathData = await pathRes.json();
    assert.equal(pathData.ok, true, `Expected path ok=true, got: ${JSON.stringify(pathData)}`);

    const wsRes = await fetch(
      `${origin}/api/project-graph/workspaces?rootDir=${encodeURIComponent(sampleProjDir)}`,
      { headers: { 'X-Router-Panel': 'antigravity-v38', Origin: origin } }
    );
    assert.equal(wsRes.status, 200);
    const wsData = await wsRes.json();
    assert.equal(wsData.ok, true, `Expected workspaces ok=true, got: ${JSON.stringify(wsData)}`);

    const stateRes = await fetch(`${origin}/api/state?sections=core`, {
      headers: { 'X-Router-Panel': 'antigravity-v38', Origin: origin },
    });
    assert.equal(stateRes.status, 200);
    const stateData = await stateRes.json();
    assert.equal(stateData?.state?.uiLanguage, 'ru');

    // 3e. /api/project-graph/pick-folder responds cleanly on dryRun
    const pickRes = await fetch(`${origin}/api/project-graph/pick-folder`, {
      method: 'POST',
      headers: {
        'X-Router-Panel': 'antigravity-v38',
        'Content-Type': 'application/json',
        Origin: origin,
      },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(pickRes.status, 200);
    const pickData = await pickRes.json();
    assert.equal(pickData.ok, true);
    assert.equal(pickData.dryRun, true);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch {}
      await new Promise((r) => {
        const t = setTimeout(r, 1500);
        t.unref?.();
        child.once('exit', () => { clearTimeout(t); r(); });
      });
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }); } catch {}
  }
});
