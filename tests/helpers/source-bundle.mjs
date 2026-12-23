/**
 * @file source-bundle.mjs
 * @description Test helper that reads a modularized facade together with its domain submodules
 * so source-level regression assertions remain strict without coupling to monolithic line layouts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

function listMjsSorted(absDir) {
  if (!fs.existsSync(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.mjs'))
    .map((d) => path.join(absDir, d.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

function listCssSorted(absDir) {
  if (!fs.existsSync(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.css'))
    .map((d) => path.join(absDir, d.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

function listJsMatchingSorted(absDir, pattern) {
  if (!fs.existsSync(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.js') && pattern.test(d.name))
    .map((d) => path.join(absDir, d.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

/**
 * Concatenates a list of existing files with clear file boundary markers.
 * @param {string[]} filePaths
 * @returns {string}
 */
export function readFilesBundle(filePaths = []) {
  const parts = [];
  for (const fp of filePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    const rel = path.relative(REPO_ROOT, fp).replace(/\\/g, '/');
    parts.push(`// === BUNDLE: ${rel} ===\n${fs.readFileSync(fp, 'utf8')}`);
  }
  return parts.join('\n');
}

/**
 * Reads `sidecars/panel/server.mjs` + `sidecars/panel/lib/panel-route-context.mjs` + `sidecars/panel/routes/*.mjs`.
 */
export function readPanelServerBundle(repoRoot = REPO_ROOT) {
  const panelDir = path.join(repoRoot, 'sidecars', 'panel');
  const files = [
    path.join(panelDir, 'server.mjs'),
    path.join(panelDir, 'lib', 'panel-route-context.mjs'),
    ...listMjsSorted(path.join(panelDir, 'routes')),
  ];
  return readFilesBundle(files);
}

/**
 * Reads `core/hook-runner.mjs` + `core/hooks/*.mjs`.
 */
export function readHookRunnerBundle(repoRoot = REPO_ROOT) {
  const files = [
    path.join(repoRoot, 'core', 'hook-runner.mjs'),
    ...listMjsSorted(path.join(repoRoot, 'core', 'hooks')),
  ];
  return readFilesBundle(files);
}

/**
 * Reads `core/ram-memory-mcp.mjs` + `core/ram/*.mjs`.
 */
export function readRamMcpBundle(repoRoot = REPO_ROOT) {
  const files = [
    path.join(repoRoot, 'core', 'ram-memory-mcp.mjs'),
    ...listMjsSorted(path.join(repoRoot, 'core', 'ram')),
  ];
  return readFilesBundle(files);
}

/**
 * Reads `core/task-progress.mjs` + `core/progress/*.mjs`.
 */
export function readTaskProgressBundle(repoRoot = REPO_ROOT) {
  const files = [
    path.join(repoRoot, 'core', 'task-progress.mjs'),
    ...listMjsSorted(path.join(repoRoot, 'core', 'progress')),
  ];
  return readFilesBundle(files);
}

/**
 * Reads `sidecars/panel/ui-src/styles.css` + optional `sidecars/panel/ui-src/css/*.css`.
 */
export function readPanelStylesBundle(repoRoot = REPO_ROOT) {
  const uiSrc = path.join(repoRoot, 'sidecars', 'panel', 'ui-src');
  const files = [
    path.join(uiSrc, 'styles.css'),
    ...listCssSorted(path.join(uiSrc, 'css')),
  ];
  return readFilesBundle(files);
}

/**
 * Reads `02-telemetry-cards.js` and its split siblings (`02b-*.js`, `02c-*.js`, ...).
 */
export function readPanelTelemetryJsBundle(repoRoot = REPO_ROOT) {
  const jsDir = path.join(repoRoot, 'sidecars', 'panel', 'ui-src', 'js');
  return readFilesBundle(listJsMatchingSorted(jsDir, /^02[a-z]?-/));
}

/**
 * Reads `07-project-graph.js` and its split siblings (`07b-*`..`07z-*`).
 */
export function readPanelProjectGraphJsBundle(repoRoot = REPO_ROOT) {
  const jsDir = path.join(repoRoot, 'sidecars', 'panel', 'ui-src', 'js');
  return readFilesBundle(listJsMatchingSorted(jsDir, /^07[a-z]?-/));
}
