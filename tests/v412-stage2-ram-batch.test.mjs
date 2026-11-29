import { registerSuiteLifecycle, makeTempDir, ROOT_DIR } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { executeRamBatchQuery } from '../core/ram/ram-batch-query.mjs';
import { executeMcpTool } from '../core/ram-memory-mcp.mjs';

const tempDirs = [];
const engines = [];
registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      for (const eng of engines) {
        try { eng.close(); } catch {}
      }
      for (const dir of tempDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
      }
    },
  ],
});

test('Stage 2.1: mcp_config.json registers ram_batch_query as lazy (eager: false)', () => {
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'mcp_config.json'), 'utf8'));
  const toolCfg = mcpCfg?.mcpServers?.['ram-memory']?.tools?.ram_batch_query;
  assert.deepEqual(toolCfg, { eager: false });
});

test('Stage 2.2: ram_batch_query chains fromStep, enforces .agentignore, redacts secrets, and caps maxTotalChars', async () => {
  const wsDir = makeTempDir('amr-v412-batch-');
  tempDirs.push(wsDir);

  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'private'), { recursive: true });

  fs.writeFileSync(path.join(wsDir, '.agentignore'), 'private/**\nsecret-notes.txt\n', 'utf8');
  fs.writeFileSync(
    path.join(wsDir, 'src', 'auth.mjs'),
    [
      '// Synthetic fixture token: sk-proj-fake1234567890abcdefghij123456',
      'export function verifySession(tokenId) {',
      '  if (!tokenId) return false;',
      '  return tokenId.startsWith("sess_");',
      '}',
      'export function issueToken(userId) {',
      '  return `sess_${userId}`;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'app.mjs'),
    [
      "import { verifySession } from './auth.mjs';",
      'export function handleRequest(tok) {',
      '  return verifySession(tok);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'private', 'hidden.mjs'),
    'export const TOP_SECRET_NEEDLE_991 = "super_secret_value";\n',
    'utf8'
  );
  fs.writeFileSync(path.join(wsDir, 'secret-notes.txt'), 'TOP_SECRET_NEEDLE_991 confidential\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 32 });
  engines.push(engine);
  await engine.warmWorkspaceAsync(wsDir, { startWatcher: false });

  // 1) Multi-step chaining: search -> slice(fromStep:0) -> graph(fromStep:0) -> symbols(fromStep:0)
  const mcpRes = await executeMcpTool(
    'ram_batch_query',
    {
      workspaceRoot: wsDir,
      steps: [
        { op: 'search', query: 'verifySession', maxResults: 4 },
        { op: 'slice', fromStep: 0, topN: 1 },
        { op: 'graph', fromStep: 0, topN: 1, mode: 'explain' },
        { op: 'symbols', fromStep: 0, topN: 1 },
      ],
    },
    { engine }
  );
  assert.equal(mcpRes.isError, false);
  assert.match(mcpRes.text, /Step 0 \(search: verifySession\)/);
  assert.match(mcpRes.text, /Step 1 \(slice\)/);
  assert.match(mcpRes.text, /Step 2 \(graph: explain\)/);
  assert.match(mcpRes.text, /Step 3 \(symbols\)/);
  assert.match(mcpRes.text, /verifySession/);
  assert.match(mcpRes.text, /issueToken/);
  // Secret redaction check
  assert.doesNotMatch(mcpRes.text, /sk-proj-fake1234567890/);
  assert.match(mcpRes.text, /\[REDACTED_SECRET\]/);

  // 2) .agentignore enforcement across search, slice, and symbols
  const ignoreRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'search', query: 'TOP_SECRET_NEEDLE_991' },
      { op: 'slice', filePath: 'private/hidden.mjs' },
      { op: 'slice', filePath: 'secret-notes.txt' },
      { op: 'symbols', filePath: 'private/hidden.mjs' },
    ],
  });
  assert.equal(ignoreRes.isError, false);
  assert.match(ignoreRes.text, /No allowed matches for "TOP_SECRET_NEEDLE_991"/);
  assert.doesNotMatch(ignoreRes.text, /super_secret_value/);
  assert.doesNotMatch(ignoreRes.text, /confidential/);
  assert.match(ignoreRes.text, /blocked by security\/\.agentignore/);

  // 3) Hard maxTotalChars enforcement (low cap & upper ceiling)
  const smallCapRes = executeRamBatchQuery(engine, wsDir, {
    maxTotalChars: 400,
    steps: [
      { op: 'search', query: 'verifySession' },
      { op: 'slice', fromStep: 0, topN: 2 },
    ],
  });
  assert.equal(smallCapRes.isError, false);
  assert.equal(smallCapRes.truncated, true);
  assert.ok(smallCapRes.text.length <= 400, `Expected <= 400 chars, got ${smallCapRes.text.length}`);

  // 4) Validation: 0 steps, >6 steps, forward fromStep
  const emptySteps = executeRamBatchQuery(engine, wsDir, { steps: [] });
  assert.equal(emptySteps.isError, true);

  const tooManySteps = executeRamBatchQuery(engine, wsDir, {
    steps: Array.from({ length: 7 }, () => ({ op: 'search', query: 'verifySession' })),
  });
  assert.equal(tooManySteps.isError, true);

  const forwardRef = executeRamBatchQuery(engine, wsDir, {
    steps: [{ op: 'slice', fromStep: 0 }],
  });
  assert.equal(forwardRef.isError, false);
  assert.match(forwardRef.text, /Invalid fromStep/);

  // 5) AUD-393 & AUD-673: Workspace boundary, file:// URI, UNC paths, and graph from/to/#symbol checks
  const secBoundaryRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'slice', filePath: '../../outside/notes.txt' },
      { op: 'slice', filePath: 'file:///etc/passwd' },
      { op: 'slice', filePath: '\\\\.\\UNC\\attacker.tld\\share\\secret.txt' },
      { op: 'graph', mode: 'explain', target: 'secret-notes.txt#verifySession' },
      { op: 'graph', mode: 'path', from: 'secret-notes.txt', to: '../../outside.txt' },
      { op: 'graph', mode: 'affected', from: 'private/hidden.mjs' },
    ],
  });
  assert.equal(secBoundaryRes.isError, false);
  assert.doesNotMatch(secBoundaryRes.text, /confidential/);
  assert.doesNotMatch(secBoundaryRes.text, /super_secret_value/);
  const blockedCount = (secBoundaryRes.text.match(/blocked by security\/\.agentignore/g) || []).length;
  assert.equal(blockedCount, 6, `Expected all 6 out-of-boundary/ignored targets to be blocked, got ${blockedCount}`);
});
