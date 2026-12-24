/**
 * @file mcp-apps-telemetry-pills.test.mjs
 * @description Unit tests for SEP-1865 MCP App telemetry pills (`ui://tunnel/telemetry-pills.html`),
 * `resources/list`, `resources/read`, `structuredContent` on `ram_stats`, and app-only `ram_app_telemetry_refresh`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MCP_TOOLS,
  executeMcpTool,
  feedStdioChunkForTest,
  resetStdioInputBufferForTest,
} from '../core/ram-memory-mcp.mjs';
import {
  MCP_APP_MIME_TYPE,
  TELEMETRY_PILLS_RESOURCE_URI,
  capStructuredContent,
  listMcpAppResources,
  readMcpAppResource,
} from '../core/ram/ram-mcp-apps.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

registerSuiteLifecycle(test);

function captureStdioRpc(requestObj) {
  resetStdioInputBufferForTest();
  const chunks = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    return true;
  };
  try {
    feedStdioChunkForTest(`${JSON.stringify(requestObj)}\n`);
  } finally {
    process.stdout.write = origWrite;
    resetStdioInputBufferForTest();
  }
  const raw = chunks.join('').trim();
  return raw ? JSON.parse(raw) : null;
}

test('MCP initialize advertises resources capability and exposes telemetry-pills UI resource', () => {
  const initResp = captureStdioRpc({
    jsonrpc: '2.0',
    id: 101,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25' },
  });
  assert.ok(initResp?.result?.capabilities?.tools, 'initialize must advertise tools capability');
  assert.ok(initResp?.result?.capabilities?.resources, 'initialize must advertise resources capability');

  const listResp = captureStdioRpc({
    jsonrpc: '2.0',
    id: 102,
    method: 'resources/list',
    params: {},
  });
  const resources = listResp?.result?.resources || [];
  assert.equal(resources.length, 1);
  assert.equal(resources[0].uri, TELEMETRY_PILLS_RESOURCE_URI);
  assert.equal(resources[0].mimeType, MCP_APP_MIME_TYPE);
  assert.equal(resources[0]._meta?.ui?.prefersBorder, false);

  const readResp = captureStdioRpc({
    jsonrpc: '2.0',
    id: 103,
    method: 'resources/read',
    params: { uri: TELEMETRY_PILLS_RESOURCE_URI },
  });
  const content = readResp?.result?.contents?.[0];
  assert.ok(content, 'resources/read must return HTML content');
  assert.equal(content.uri, TELEMETRY_PILLS_RESOURCE_URI);
  assert.equal(content.mimeType, MCP_APP_MIME_TYPE);
  assert.match(content.text, /ui\/initialize/);
  assert.match(content.text, /ui\/notifications\/initialized/);
  assert.match(content.text, /ui\/notifications\/size-changed/);
});

test('resources/read strictly blocks non-allowlisted URIs, traversal, and ram:// URIs', () => {
  const blockedUris = [
    '',
    'ui://tunnel/../secret.html',
    'file:///etc/passwd',
    'ram://repo-map',
    'ui://tunnel/unknown.html',
  ];
  for (let i = 0; i < blockedUris.length; i++) {
    const uri = blockedUris[i];
    const resp = captureStdioRpc({
      jsonrpc: '2.0',
      id: 200 + i,
      method: 'resources/read',
      params: { uri },
    });
    assert.ok(resp?.error, `Expected JSON-RPC error for blocked URI: ${uri}`);
    assert.ok(resp.error.code === -32602 || resp.error.code === -32002);
  }
  assert.equal(listMcpAppResources().some((r) => r.uri.startsWith('ram://')), false);
});

test('MCP_TOOLS binds ui:// to ram_stats and hides ram_app_telemetry_refresh as app-only', () => {
  const ramStatsDef = MCP_TOOLS.find((t) => t.name === 'ram_stats');
  assert.ok(ramStatsDef, 'ram_stats must exist');
  assert.equal(ramStatsDef._meta?.ui?.resourceUri, TELEMETRY_PILLS_RESOURCE_URI);

  const appRefreshDef = MCP_TOOLS.find((t) => t.name === 'ram_app_telemetry_refresh');
  assert.ok(appRefreshDef, 'ram_app_telemetry_refresh must exist');
  assert.deepEqual(appRefreshDef._meta?.ui?.visibility, ['app']);
  assert.ok(appRefreshDef.annotations && typeof appRefreshDef.annotations.title === 'string');

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.mcpServers['ram-memory'].tools.ram_stats?.eager, true);
  assert.equal(mcpCfg.mcpServers['ram-memory'].tools.ram_app_telemetry_refresh?.eager, false);
});

test('ram_stats preserves JSON text compatibility and emits compact Context/RAM/GPU/CPU structuredContent', async () => {
  const tmpWs = makeTempDir('mcp-pills-');
  fs.writeFileSync(path.join(tmpWs, 'sample.mjs'), 'export const answer = 42;\n', 'utf8');
  const engine = new RamMemoryEngine({ budgetMb: 4096, sqliteKnowledgeEnabled: false });
  engine.warmWorkspace(tmpWs, { startWatcher: false });

  const res = await executeMcpTool('ram_stats', {}, {
    engine,
    loadRawState: () => ({ uiLanguage: 'ru', compactionTokenThreshold: 180000, ramCacheEnabled: true, gpuEnabled: true }),
    checkHistoryCompaction: async () => ({
      epoch: 2,
      lastPromptTokens: 118000,
      tokensInEpoch: 118000,
      thresholdTokens: 180000,
      fillPercent: 66,
    }),
    computeCacheWarmthStatus: () => ({ status: 'warm', remainingSeconds: 215, driftCount: 0 }),
    getGpuStatusSnapshot: async () => ({
      enabled: true,
      ollamaRunning: true,
      chatModel: 'gemma4:12b',
      loadedModels: [{ name: 'gemma4:12b' }],
      hardware: { available: true, usedMb: 10240, totalMb: 16384, tempC: 54, utilPct: 14 },
    }),
    getCpuStatusSnapshot: () => ({
      hardware: { logicalCores: 16, effectiveMaxThreads: 8, perCorePct: [20, 16, 18, 18] },
      pool: { busyWorkers: 2, maxThreads: 8, queueLength: 0 },
    }),
  });

  assert.equal(res.isError, false);
  const parsedText = JSON.parse(res.text);
  assert.equal(parsedText.workspaces.length, 1);

  const sc = res.structuredContent;
  assert.equal(sc?.kind, 'tunnel_telemetry_pills');
  assert.equal(sc.lang, 'ru');
  assert.equal(sc.context.available, true);
  assert.equal(sc.context.fillPercent, 66);
  assert.equal(sc.context.kvStatus, 'warm');
  assert.equal(sc.context.kvRemainingSec, 215);
  assert.equal(sc.ram.workspacesCount, 1);
  assert.equal(sc.ram.filesCount, 1);
  assert.ok(sc.ram.usedMb >= 0 && sc.ram.usedMb === parsedText.cacheUsedMb, 'ram.usedMb must match engine cacheUsedMb');
  assert.equal(sc.ram.hitRatePct, parsedText.hitRatePercent, 'ram.hitRatePct must match engine hitRatePercent');
  assert.equal(sc.gpu.available, true);
  assert.equal(sc.gpu.usedMb, 10240);
  assert.equal(sc.gpu.totalMb, 16384);
  assert.equal(sc.gpu.tempC, 54);
  assert.equal(sc.cpu.activeWorkers, 2);
  assert.equal(sc.cpu.maxThreads, 8);
  assert.equal(sc.cpu.avgLoadPct, 18);
});

test('ram_app_telemetry_refresh handles evict_ram and unload_gpu actions cleanly', async () => {
  const tmpWs = makeTempDir('mcp-pills-act-');
  fs.writeFileSync(path.join(tmpWs, 'demo.mjs'), 'export const x = 1;\n', 'utf8');
  const engine = new RamMemoryEngine({ budgetMb: 4096, sqliteKnowledgeEnabled: false });
  engine.warmWorkspace(tmpWs, { startWatcher: false });

  let gpuUnloaded = false;
  const evictRes = await executeMcpTool('ram_app_telemetry_refresh', { action: 'evict_ram', evictTarget: 'all' }, {
    engine,
    loadRawState: () => ({ uiLanguage: 'en', gpuEnabled: false }),
  });
  assert.equal(evictRes.isError, false);
  assert.equal(evictRes.structuredContent?.ram?.workspacesCount, 0);
  assert.equal(evictRes.structuredContent?.lastAction, 'evict_ram');

  const unloadRes = await executeMcpTool('ram_app_telemetry_refresh', { action: 'unload_gpu' }, {
    engine,
    loadRawState: () => ({ uiLanguage: 'ru', gpuEnabled: true }),
    unloadAllModels: async () => { gpuUnloaded = true; },
  });
  assert.equal(unloadRes.isError, false);
  assert.equal(gpuUnloaded, true);
  assert.equal(unloadRes.structuredContent?.lastAction, 'unload_gpu');
});

test('telemetry-pills.html satisfies CSP and XSS invariants and capStructuredContent enforces size limit', () => {
  const res = readMcpAppResource(TELEMETRY_PILLS_RESOURCE_URI);
  assert.equal(res.ok, true);
  const html = res.contents[0].text;
  assert.equal(/https?:\/\//i.test(html), false, 'MCP App HTML must not reference external http(s) assets under default-src none');
  assert.equal(/\.innerHTML\s*=|insertAdjacentHTML\s*\(/i.test(html), false, 'MCP App HTML must not use innerHTML');
  assert.match(html, /color-scheme:\s*dark/, 'MCP App HTML must declare dark color-scheme');
  assert.match(html, /var\(--color-background-primary/, 'MCP App HTML must bind --color-background-primary to avoid white iframe backing');

  const big = { kind: 'tunnel_telemetry_pills', pad: 'x'.repeat(20_000) };
  const capped = capStructuredContent(big, 2048);
  assert.equal(capped.truncated, true);
  assert.equal(capped.kind, 'tunnel_telemetry_pills');
});
