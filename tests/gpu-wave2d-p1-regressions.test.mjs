import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadGpuConfig } from '../core/local-gpu-engine.mjs';
import {
  cancelGpuPullJob,
  defaultDownloadFileWithRedirects,
  isTransientPullError,
  pullSingleOllamaModelWithFallback,
  startGpuCascadePull,
  unloadAllModels,
  unloadModelsExceedingBudget,
} from '../core/gpu/gpu-vram-runtime.mjs';

registerSuiteLifecycle(test);

test('AUD-213: unloadModelsExceedingBudget & unloadAllModels account only for confirmed unloads', async () => {
  const cfg = loadGpuConfig({
    gpuEnabled: true,
    gpuMaxVramMb: 4096,
    gpuChatModel: 'qwen3:4b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
  });
  const loadedModels = [
    { name: 'huge-fail:14b', size_vram: 9000 * 1024 * 1024 },
    { name: 'small-ok:4b', size_vram: 2500 * 1024 * 1024 },
  ];
  const res = await unloadModelsExceedingBudget({
    cfg,
    loadedModels,
    callHttp: async (_method, _ep, body) => {
      if (body?.model === 'huge-fail:14b') return { ok: false, error: 'timeout' };
      return { ok: true };
    },
  });
  assert.deepEqual(res.unloaded, ['small-ok:4b']);
  assert.equal(res.remainingRaw.length, 1);
  assert.equal(res.remainingRaw[0].name, 'huge-fail:14b');
  assert.equal(res.loadedVramMb, 9000);

  const allRes = await unloadAllModels({
    cfgOverride: cfg,
    httpJsonFn: async (method, ep, body) => {
      if (method === 'GET' && ep === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'a:1b' }, { name: 'b:2b' }] } };
      }
      if (body?.model === 'a:1b') return { ok: false, error: 'failed' };
      return { ok: true };
    },
  });
  assert.equal(allRes.ok, false);
  assert.deepEqual(allRes.unloaded, ['b:2b']);
  assert.deepEqual(allRes.failed, ['a:1b']);
});

test('AUD-212: isTransientPullError matches Russian errors and stream-interrupted messages', () => {
  assert.equal(isTransientPullError('Обрыв потока загрузки: соединение закрыто'), true);
  assert.equal(isTransientPullError('Превышен таймаут ожидания ответа'), true);
  assert.equal(isTransientPullError('Превышено максимальное время загрузки'), true);
  assert.equal(isTransientPullError('Download stream interrupted at 40%'), true);
  assert.equal(isTransientPullError('Ollama pull stream closed prematurely'), true);
  assert.equal(isTransientPullError('Ollama pull stream truncated'), true);
  assert.equal(isTransientPullError('404 manifest unknown'), false);
});

test('AUD-214: startGpuCascadePull prevents concurrent TOCTOU overlap and respects cancel during startup', async () => {
  let stepCalls = 0;
  let releaseStep = null;
  const p1 = startGpuCascadePull({
    models: ['qwen3:4b'],
    installedTags: [],
    execStepFn: async () => {
      stepCalls += 1;
      await new Promise((r) => { releaseStep = r; });
      return { ok: true };
    },
  });
  const p2 = startGpuCascadePull({
    models: ['qwen3:4b'],
    installedTags: [],
    execStepFn: async () => {
      stepCalls += 1;
      return { ok: true };
    },
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.active, true);
  assert.equal(r2.alreadyRunning, true);
  assert.equal(stepCalls, 1);

  cancelGpuPullJob();
  if (releaseStep) releaseStep();
  await new Promise((r) => setTimeout(r, 30));

  let cancelledBeforeRunStep = true;
  const pullCancelled = await pullSingleOllamaModelWithFallback('qwen3:4b', {
    cfg: loadGpuConfig({ gpuEnabled: true }),
    checkCancelled: () => true,
    execStepFn: async () => {
      cancelledBeforeRunStep = false;
      return { ok: true };
    },
  });
  assert.equal(pullCancelled.cancelled, true);
  assert.equal(cancelledBeforeRunStep, true);
});

test('AUD-215: defaultDownloadFileWithRedirects closes file handle before resolving and finishes on hard deadline', async () => {
  const tmpDir = makeTempDir('amr-dl-');
  const payload = Buffer.from('installer-binary-payload-1234567890');
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === '/hang') {
      res.writeHead(200, { 'Content-Length': '99999' });
      res.write('partial');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const destOk = path.join(tmpDir, 'ok.exe');
    const okRes = await defaultDownloadFileWithRedirects(`http://127.0.0.1:${port}/ok`, destOk, { timeoutMs: 5000 });
    assert.equal(okRes.ok, true);
    assert.equal(fs.readFileSync(destOk).toString(), payload.toString());
    // File handle is closed so immediate rename succeeds on Windows
    const renamedOk = path.join(tmpDir, 'ok-renamed.exe');
    fs.renameSync(destOk, renamedOk);
    assert.equal(fs.existsSync(renamedOk), true);

    const destHang = path.join(tmpDir, 'hang.exe');
    const hangRes = await defaultDownloadFileWithRedirects(`http://127.0.0.1:${port}/hang`, destHang, { timeoutMs: 180 });
    assert.equal(hangRes.ok, false);
    assert.match(hangRes.error, /deadline exceeded|timeout|closed/i);
    assert.equal(fs.existsSync(destHang), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
