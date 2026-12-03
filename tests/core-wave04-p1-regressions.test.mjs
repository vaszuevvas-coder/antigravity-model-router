import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  buildGpuCascadeBundleForHardware,
  getHardwareProfile,
  probeOllamaSummary,
  recommendHardwareSettings,
} from '../core/hardware-profiler.mjs';
import { clearModelCatalogMemoryCache } from '../core/gpu/gpu-model-catalog.mjs';
import { evaluateVramModelFit } from '../core/gpu/gpu-vram-runtime.mjs';
import { buildPanelUi, extractOrBuildPanelCsp } from '../core/panel-ui-builder.mjs';
import { verifyContentSyntax, verifyFileSyntax } from '../core/auto-verifier.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

function sha256B64(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('base64');
}

// =============================================================================
// AUD-119: IPv6 loopback bracket stripping in fetchJsonFast / probeOllamaSummary
// =============================================================================
test('AUD-119: probeOllamaSummary strips IPv6 brackets for http://[::1]:port before calling http.request', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'qwen3:4b', size: Math.round(2.5 * (1024 ** 3)) },
          { name: 'qwen3-embedding:0.6b', size: Math.round(0.64 * (1024 ** 3)) },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const origRequest = http.request;
  const capturedOpts = [];
  http.request = function wrappedRequest(options, callback) {
    capturedOpts.push(options);
    // Reject bracketed hostnames just like Node DNS lookup (ENOTFOUND [::1]), and route valid ::1
    // through our local IPv4 test listener so the test stays deterministic even when ::1 connect is EACCES.
    if (options && options.hostname === '::1') {
      return origRequest.call(this, { ...options, hostname: '127.0.0.1' }, callback);
    }
    return origRequest.call(this, options, callback);
  };

  try {
    const summary = await probeOllamaSummary({
      endpoint: `http://[::1]:${port}`,
      binaryProbeFn: () => null,
    });
    assert.equal(capturedOpts.length, 1);
    assert.equal(capturedOpts[0].hostname, '::1');
    assert.equal(capturedOpts[0].port, port);
    assert.equal(capturedOpts[0].path, '/api/tags');
    assert.equal(summary.running, true);
    assert.equal(summary.installed, true);
    assert.deepEqual(
      summary.downloadedModels.map((m) => m.name),
      ['qwen3:4b', 'qwen3-embedding:0.6b']
    );
  } finally {
    http.request = origRequest;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  }
});

// =============================================================================
// AUD-121: buildGpuCascadeBundleForHardware 22528 MB threshold alignment
// =============================================================================
test('AUD-121: buildGpuCascadeBundleForHardware caps 20 GB GPUs and 32 GB Apple Silicon Macs at 14336 MB without qwen3-embedding:8b', () => {
  const bundle20Gb = buildGpuCascadeBundleForHardware(20480, { mode: 'cascade' });
  assert.equal(bundle20Gb.maxUsableCapMb, 14336);
  assert.equal(bundle20Gb.models.some((m) => m.name === 'qwen3-embedding:8b'), false);

  const bundle32GbMac = buildGpuCascadeBundleForHardware(21299, { mode: 'cascade' });
  assert.equal(bundle32GbMac.maxUsableCapMb, 14336);
  assert.equal(bundle32GbMac.models.some((m) => m.name === 'qwen3-embedding:8b'), false);

  // Real 24 GB GPUs (>= 22528 MB) still unlock 20480 MB tier and qwen3-embedding:8b
  const bundle24Gb = buildGpuCascadeBundleForHardware(24576, { mode: 'cascade' });
  assert.equal(bundle24Gb.maxUsableCapMb, 20480);
  assert.equal(bundle24Gb.models.some((m) => m.name === 'qwen3-embedding:8b'), true);

  // Explicit selectedCapMb === 20480 when physical VRAM is unknown (rawTotal === 0) remains honored
  const bundleExplicitCap = buildGpuCascadeBundleForHardware(0, { mode: 'cascade', selectedCapMb: 20480 });
  assert.equal(bundleExplicitCap.maxUsableCapMb, 20480);
  assert.equal(bundleExplicitCap.models.some((m) => m.name === 'qwen3-embedding:8b'), true);
});

// =============================================================================
// AUD-120: recommendHardwareSettings matchingPulledChat VRAM fit & optimal preservation
// =============================================================================
test('AUD-120: recommendHardwareSettings preserves already-downloaded optimal chat model and enforces runtime VRAM fit for pulled fallbacks', () => {
  const gpu8Gb = { available: true, vendor: 'nvidia', isDiscrete: true, totalMb: 8192 };
  const sys16Gb = { totalRamMb: 16384, logicalCores: 8 };

  // 1) When optimal qwen3:4b is installed alongside oversized llama3:8b (4.9 GB), keep qwen3:4b
  const recWithBoth = recommendHardwareSettings({
    system: sys16Gb,
    gpu: gpu8Gb,
    ollama: {
      installed: true,
      running: true,
      downloadedModels: [
        { name: 'llama3:8b', sizeGb: 4.9 },
        { name: 'qwen3:4b', sizeGb: 2.5 },
        { name: 'qwen3-embedding:0.6b', sizeGb: 0.64 },
      ],
    },
  });
  assert.equal(recWithBoth.recommendedPatch.gpuChatModel, 'qwen3:4b');
  const fitCheck = evaluateVramModelFit({
    cfg: recWithBoth.recommendedPatch,
    tagModels: [
      { name: 'llama3:8b', size: Math.round(4.9 * (1024 ** 3)) },
      { name: 'qwen3:4b', size: Math.round(2.5 * (1024 ** 3)) },
      { name: 'qwen3-embedding:0.6b', size: Math.round(0.64 * (1024 ** 3)) },
    ],
  });
  assert.equal(fitCheck.selectedSizeFits, true);
  assert.equal(fitCheck.selectedChatFits, true);

  // 2) When ONLY oversized llama3:8b (4.9 GB) is pulled (5840 MB > 5140 MB budget), do NOT override optimal qwen3:4b
  const recOversizedOnly = recommendHardwareSettings({
    system: sys16Gb,
    gpu: gpu8Gb,
    ollama: {
      installed: true,
      running: true,
      downloadedModels: [
        { name: 'llama3:8b', sizeGb: 4.9 },
        { name: 'qwen3-embedding:0.6b', sizeGb: 0.64 },
      ],
    },
  });
  assert.notEqual(recOversizedOnly.recommendedPatch.gpuChatModel, 'llama3:8b');
  assert.equal(recOversizedOnly.recommendedPatch.gpuChatModel, 'qwen3:4b');

  // 3) When smaller model precedes already-downloaded optimal qwen3:4b, do NOT downgrade
  const recNoDowngrade = recommendHardwareSettings({
    system: sys16Gb,
    gpu: gpu8Gb,
    ollama: {
      installed: true,
      running: true,
      downloadedModels: [
        { name: 'qwen3:1.7b', sizeGb: 1.4 },
        { name: 'qwen3:4b', sizeGb: 2.5 },
      ],
    },
  });
  assert.equal(recNoDowngrade.recommendedPatch.gpuChatModel, 'qwen3:4b');

  // 4) When optimal model is absent and multiple non-catalog pulled models fit, pick the largest fitting one regardless of order
  const recLargestFit = recommendHardwareSettings({
    system: sys16Gb,
    gpu: gpu8Gb,
    ollama: {
      installed: true,
      running: true,
      downloadedModels: [
        { name: 'llama3:1b', sizeGb: 1.0 },
        { name: 'llama3:3b', sizeGb: 2.0 },
        { name: 'qwen3-embedding:0.6b', sizeGb: 0.64 },
      ],
    },
  });
  assert.equal(recLargestFit.recommendedPatch.gpuChatModel, 'llama3:3b');

  // 5) When GPU is unusable, do NOT overwrite gpuChatModel with pulled models
  const recCpuOnly = recommendHardwareSettings({
    system: sys16Gb,
    gpu: { available: false, vendor: 'none', isDiscrete: false, totalMb: 0 },
    ollama: {
      installed: true,
      running: true,
      downloadedModels: [{ name: 'llama3:3b', sizeGb: 2.0 }],
    },
  });
  assert.equal(recCpuOnly.tierId, 'cpu_ram_only');
  assert.notEqual(recCpuOnly.recommendedPatch.gpuChatModel, 'llama3:3b');
});

// =============================================================================
// AUD-122: Custom catalog, backendHint, and pluginRoot propagation
// =============================================================================
test('AUD-122: recommendHardwareSettings propagates custom catalog and backendHint to cascadeBundle/modelCatalog, and getHardwareProfile honors pluginRoot', async () => {
  const customCatalog = {
    version: 9,
    source: 'remote_cache',
    updatedAt: '2026-12-01T00:00:00.000Z',
    fetchedAt: new Date().toISOString(),
    chatModels: [
      {
        tag: 'custom-chat-cuda:4b',
        role: 'chat',
        minCapMb: 4096,
        estVramMb: 2800,
        approxDiskGb: 2.2,
        qualityScore: 95,
        backends: ['cuda'],
        hfTag: 'hf.co/example/custom-chat-cuda:Q4_K_M',
      },
      {
        tag: 'custom-chat-vulkan:4b',
        role: 'chat',
        minCapMb: 4096,
        estVramMb: 2800,
        approxDiskGb: 2.2,
        qualityScore: 90,
        backends: ['vulkan'],
        hfTag: 'hf.co/example/custom-chat-vulkan:Q4_K_M',
      },
    ],
    embedModels: [
      {
        tag: 'custom-embed:2b',
        role: 'embed',
        minCapMb: 4096,
        estVramMb: 900,
        approxDiskGb: 0.7,
        qualityScore: 92,
        backends: ['cuda', 'vulkan', 'metal'],
        hfTag: 'hf.co/example/custom-embed:Q4_K_M',
      },
    ],
  };

  const rec = recommendHardwareSettings({
    system: { totalRamMb: 16384, logicalCores: 8 },
    gpu: { available: true, vendor: 'amd', isDiscrete: true, totalMb: 8192, backendHint: 'vulkan' },
    ollama: { installed: true, running: true, downloadedModels: [] },
    catalog: customCatalog,
  });

  assert.equal(rec.recommendedPatch.gpuChatModel, 'custom-chat-vulkan:4b');
  assert.equal(rec.recommendedPatch.gpuEmbedModel, 'custom-embed:2b');
  assert.deepEqual(
    rec.cascadeBundle.models.map((m) => m.name),
    ['custom-embed:2b', 'custom-chat-vulkan:4b']
  );
  assert.equal(rec.modelCatalog.source, 'remote_cache');
  assert.equal(rec.modelCatalog.version, 9);
  assert.equal(rec.modelCatalog.chatModels.some((m) => m.tag === 'custom-chat-vulkan:4b'), true);

  // Test getHardwareProfile({ pluginRoot }) loading custom models-catalog.json from pluginRoot
  const tmpPluginRoot = makeTempDir('amr-wave04-catalog-');
  const pluginCatalogPayload = {
    version: 2,
    updatedAt: '2026-12-01T00:00:00.000Z',
    chatModels: [
      {
        tag: 'root-chat:4b',
        role: 'chat',
        minCapMb: 4096,
        estVramMb: 2600,
        approxDiskGb: 2.1,
        qualityScore: 99,
        backends: ['cuda', 'vulkan', 'metal', 'rocm_or_vulkan'],
        hfTag: 'hf.co/example/root-chat:Q4_K_M',
      },
    ],
    embedModels: [
      {
        tag: 'root-embed:1b',
        role: 'embed',
        minCapMb: 4096,
        estVramMb: 800,
        approxDiskGb: 0.6,
        qualityScore: 95,
        backends: ['cuda', 'vulkan', 'metal', 'rocm_or_vulkan'],
        hfTag: 'hf.co/example/root-embed:Q4_K_M',
      },
    ],
  };
  fs.writeFileSync(path.join(tmpPluginRoot, 'models-catalog.json'), JSON.stringify(pluginCatalogPayload, null, 2), 'utf8');
  clearModelCatalogMemoryCache();

  const profile = await getHardwareProfile({
    pluginRoot: tmpPluginRoot,
    force: true,
    cpusOverride: Array.from({ length: 8 }, () => ({ model: 'Test CPU 8-Core' })),
    totalMemBytesOverride: 16 * (1024 ** 3),
    freeMemBytesOverride: 8 * (1024 ** 3),
    nvidiaProbeFn: () => ({
      available: true,
      vendor: 'nvidia',
      isDiscrete: true,
      name: 'Test RTX 8GB',
      totalMb: 8192,
      freeMb: 7500,
      backendHint: 'cuda',
    }),
    binaryProbeFn: () => '/usr/bin/ollama',
    httpProbeFn: async () => ({ ok: true, data: { models: [] } }),
  });

  assert.equal(profile.recommendation.recommendedPatch.gpuChatModel, 'root-chat:4b');
  assert.equal(profile.recommendation.recommendedPatch.gpuEmbedModel, 'root-embed:1b');
  assert.deepEqual(
    profile.recommendation.cascadeBundle.models.map((m) => m.name),
    ['root-embed:1b', 'root-chat:4b']
  );
  assert.equal(profile.modelCatalog.version, 2);
  assert.equal(profile.recommendation.modelCatalog.version, 2);
});

// =============================================================================
// AUD-127: extractOrBuildPanelCsp comments, <style>, data-src=, spaced src=, CRLF/CR
// =============================================================================
test('AUD-127: extractOrBuildPanelCsp ignores comments/styles, distinguishes data-src= from src=, and normalizes CRLF/CR', () => {
  // 1) HTML comment mentioning <script> does not corrupt real inline script hash
  const realBody1 = '\nconst x = 1;\n';
  const htmlWithCommentScript = `<!-- do not embed raw <script> tags --><html><body><script>${realBody1}</script></body></html>`;
  const csp1 = extractOrBuildPanelCsp(htmlWithCommentScript);
  assert.ok(csp1.includes(`'sha256-${sha256B64(realBody1)}'`), `Expected exact hash for realBody1, got: ${csp1}`);

  // 2) CSS comment mentioning <script> inside <style> does not corrupt inline script hash
  const realBody2 = 'const cssSafe = 2;';
  const htmlWithStyleComment = `<style>/* <script> alert(1) */ body { color: red; }</style><script>${realBody2}</script>`;
  const csp2 = extractOrBuildPanelCsp(htmlWithStyleComment);
  assert.ok(csp2.includes(`'sha256-${sha256B64(realBody2)}'`), `Expected exact hash for realBody2, got: ${csp2}`);

  // 3) Commented-out CSP <meta> is ignored
  const htmlWithCommentMeta = `<!-- <meta http-equiv="Content-Security-Policy" content="default-src 'none'"> --><script>${realBody2}</script>`;
  const csp3 = extractOrBuildPanelCsp(htmlWithCommentMeta);
  assert.notEqual(csp3, "default-src 'none'");
  assert.ok(csp3.includes(`'sha256-${sha256B64(realBody2)}'`));

  // 4) data-src= is NOT treated as external src=, whereas spaced src = IS external
  const dataSrcBody = 'const y = 2;';
  const htmlDataSrc = `<script data-src="foo">${dataSrcBody}</script><script src = "external.js">const ignored = 9;</script>`;
  const csp4 = extractOrBuildPanelCsp(htmlDataSrc);
  assert.ok(csp4.includes(`'sha256-${sha256B64(dataSrcBody)}'`), 'data-src inline script must be hashed');
  assert.equal(csp4.includes(`'sha256-${sha256B64('const ignored = 9;')}'`), false, 'spaced src = external script must be skipped');

  // 5) CRLF and standalone CR normalize to LF per WHATWG HTML5 preprocessing
  const lfHash = sha256B64('\nconst z = 3;\n');
  const cspCrlf = extractOrBuildPanelCsp('<script>\r\nconst z = 3;\r\n</script>');
  const cspCr = extractOrBuildPanelCsp('<script>\rconst z = 3;\r</script>');
  assert.ok(cspCrlf.includes(`'sha256-${lfHash}'`), 'CRLF script must normalize to LF');
  assert.ok(cspCr.includes(`'sha256-${lfHash}'`), 'CR script must normalize to LF');

  // 6) Literal HTML comment inside an inline <script> string is preserved verbatim in hash
  const literalCommentScript = 'const marker = "<!-- keep literal comment -->";';
  const cspLiteral = extractOrBuildPanelCsp(`<script>${literalCommentScript}</script>`);
  assert.ok(cspLiteral.includes(`'sha256-${sha256B64(literalCommentScript)}'`), 'Literal comment inside JS string must stay intact');
});

// =============================================================================
// AUD-126: Deterministic code-point JS file ordering in buildPanelUi
// =============================================================================
test('AUD-126: buildPanelUi sorts ui-src/js files deterministically by code point independent of localeCompare', () => {
  const tmpRepo = makeTempDir('amr-wave04-panel-sort-');
  const uiSrcDir = path.join(tmpRepo, 'sidecars', 'panel', 'ui-src');
  const jsDir = path.join(uiSrcDir, 'js');
  fs.mkdirSync(jsDir, { recursive: true });
  fs.writeFileSync(
    path.join(uiSrcDir, 'head-body.html'),
    '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="/*__PANEL_CSP__*/"><style>/*__PANEL_STYLES__*/</style></head><body><script>/*__PANEL_SCRIPT__*/</script></body></html>',
    'utf8'
  );
  fs.writeFileSync(path.join(uiSrcDir, 'styles.css'), 'body { margin: 0; }\n', 'utf8');

  const files = [
    ['00-i18n.js', 'const order = []; order.push("00");'],
    ['04b-guard-dock.js', 'order.push("04b");'],
    ['04-sentinel-layout.js', 'order.push("04");'],
    ['07d-project-graph-spatial.js', '(() => { if (!pgState.ready) throw new Error("TDZ"); order.push("07d"); })();'],
    ['07b-project-graph-lenses.js', 'order.push("07b");'],
    ['07c-project-graph-visuals.js', 'order.push("07c");'],
    ['07-project-graph.js', 'const pgState = { ready: true }; order.push("07");'],
  ];
  for (const [name, body] of files) {
    fs.writeFileSync(path.join(jsDir, name), `${body}\n`, 'utf8');
  }

  // Simulate Thai locale shifted punctuation collation where localeCompare puts 04b before 04 and 07b/c/d before 07
  const origLocaleCompare = String.prototype.localeCompare;
  String.prototype.localeCompare = function simulatedThaiCompare(other) {
    return origLocaleCompare.call(this, other, 'th');
  };
  try {
    const res = buildPanelUi({ repoRoot: tmpRepo });
    assert.equal(res.ok, true);
    assert.deepEqual(res.jsFiles, [
      '00-i18n.js',
      '04-sentinel-layout.js',
      '04b-guard-dock.js',
      '07-project-graph.js',
      '07b-project-graph-lenses.js',
      '07c-project-graph-visuals.js',
      '07d-project-graph-spatial.js',
    ]);
  } finally {
    String.prototype.localeCompare = origLocaleCompare;
  }

  // Real repository ui.html remains in sync
  const repoCheck = buildPanelUi({ repoRoot: REPO_ROOT, checkOnly: true });
  assert.equal(repoCheck.ok, true);
  assert.equal(repoCheck.inSync, true);
});

// =============================================================================
// AUD-140: stripJsxForSyntaxCheck TSX generics, backslash attrs, multiline throw, ++<, // in type args
// =============================================================================
test('AUD-140: verifyContentSyntax handles valid TSX generics, backslash JSX attributes, multiline throw, ++< comparisons, and // comments in type args', () => {
  const validCases = [
    [
      'TSX generic function type alias',
      'sample.tsx',
      'export type Mapper = <T>(x: T) => T;\nexport const App = () => <div />;\n',
    ],
    [
      'TSX interface generic property and call signature alongside parenthesized JSX text',
      'props.tsx',
      'export interface Props { f: <T>(a: T) => void; }\nexport interface Callable { <T>(a: T): T; }\nexport const A = () => <div>(hello)</div>;\nexport const B = () => <div>(note): text</div>;\n',
    ],
    [
      'JSX string attribute ending with backslash',
      'paths.jsx',
      'export const WinPath = () => <input dir="C:\\Users\\" name="a" />;\n',
    ],
    [
      'Multiline JSX after throw and return',
      'throw-jsx.jsx',
      'export function fail() { throw <div\n  id="a"\n/>; }\nexport function ok() { return <section\n  data-x="1"\n>hi\n</section>; }\n',
    ],
    [
      'Postfix ++< and --< comparisons at top level and inside JSX expressions',
      'loop.tsx',
      'export function loop(n: number) { let i = 0; while (i++<n) {} while (i--<0) {} return <div>{(() => { let j = 0; while (j++<n) {} return j; })()}</div>; }\n',
    ],
    [
      'Line comment containing > inside multiline TSX generic component type arguments',
      'generic-comment.tsx',
      'export const El = () => <List<\n  // x > y\n  string\n> />;\n',
    ],
  ];

  for (const [label, fileName, code] of validCases) {
    const res = verifyContentSyntax(code, fileName);
    assert.equal(res.valid, true, `${label} failed unexpectedly: ${JSON.stringify(res)}`);
  }

  // Negative control: genuinely mismatched JSX tags still fail
  const invalidRes = verifyContentSyntax('export const Bad = () => <div><span></div>;\n', 'bad.tsx');
  assert.equal(invalidRes.valid, false);
});

// =============================================================================
// AUD-139: verifyFileSyntax on .py avoids __pycache__, uses SHA-1 cache, surfaces fs errors
// =============================================================================
test('AUD-139: verifyFileSyntax validates .py without creating __pycache__, uses SHA-1 cache, and reports fs errors cleanly', () => {
  const tmpDir = makeTempDir('amr-wave04-py-');
  const pyPath = path.join(tmpDir, 'clean_module.py');
  fs.writeFileSync(pyPath, 'def add(a, b):\n    return a + b\n', 'utf8');

  const firstRes = verifyFileSyntax(pyPath);
  assert.equal(firstRes.valid, true);
  assert.equal(
    fs.existsSync(path.join(tmpDir, '__pycache__')),
    false,
    'verifyFileSyntax must never create __pycache__ bytecode directories'
  );

  if (firstRes.checked) {
    assert.equal(firstRes.checker, 'python-ast');
    const secondRes = verifyFileSyntax(pyPath);
    assert.equal(secondRes.valid, true);
    assert.equal(secondRes.checked, true);
    assert.equal(secondRes.checker, 'sha1-cache (pre-verified)');

    const badPyPath = path.join(tmpDir, 'broken_module.py');
    fs.writeFileSync(badPyPath, 'def broken(:\n    pass\n', 'utf8');
    const badRes = verifyFileSyntax(badPyPath);
    assert.equal(badRes.valid, false);
    assert.equal(badRes.checked, true);
    assert.equal(badRes.checker, 'python-ast');
    assert.equal(fs.existsSync(path.join(tmpDir, '__pycache__')), false);
  }

  // Directory named *.py must report checker: 'fs' with valid: false (never swallowed as missing python)
  const dirPyPath = path.join(tmpDir, 'not_a_file.py');
  fs.mkdirSync(dirPyPath);
  const dirRes = verifyFileSyntax(dirPyPath);
  assert.equal(dirRes.valid, false);
  assert.equal(dirRes.checked, true);
  assert.equal(dirRes.checker, 'fs');
});
