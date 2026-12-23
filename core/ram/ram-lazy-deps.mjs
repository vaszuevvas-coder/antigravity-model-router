/**
 * @file ram-lazy-deps.mjs
 * @description Cached lazy dynamic loaders for heavy rare modules used by core/ram-memory-mcp.mjs,
 * core/ram/ram-ipc-router.mjs, and core/ram/ram-mcp-tools.mjs so MCP daemon cold start stays minimal.
 */

const cache = {
  localGpu: null,
  lspBridge: null,
  projectGraph: null,
  mutationGuard: null,
  runtimeWiretap: null,
};

const inFlight = new Map();

function loadCached(key, importer) {
  if (cache[key]) return Promise.resolve(cache[key]);
  if (inFlight.has(key)) return inFlight.get(key);
  const p = importer()
    .then((mod) => {
      cache[key] = mod;
      return mod;
    })
    .finally(() => {
      if (inFlight.get(key) === p) inFlight.delete(key);
    });
  inFlight.set(key, p);
  return p;
}

export function getLocalGpuMod() {
  return loadCached('localGpu', () => import('../local-gpu-engine.mjs'));
}

export function peekLocalGpuMod() {
  return cache.localGpu;
}

export function getLspBridgeMod() {
  return loadCached('lspBridge', () => import('../lsp-bridge.mjs'));
}

export function peekLspBridgeMod() {
  return cache.lspBridge;
}

export function getProjectGraphMod() {
  return loadCached('projectGraph', () => import('../project-graph-builder.mjs'));
}

export function getMutationGuardMod() {
  return loadCached('mutationGuard', () => import('../cpu-mutation-guard.mjs'));
}

export function getRuntimeWiretapMod() {
  return loadCached('runtimeWiretap', () => import('../runtime-wiretap.mjs'));
}
