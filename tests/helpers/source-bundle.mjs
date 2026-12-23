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
 * Reads `07-project-graph.js` and its Wave 3 split siblings (`07e-*`, `07f-*`, `07g-*`),
 * excluding pre-existing standalone modules (`07b-*`, `07c-*`, `07d-*`).
 */
export function readPanelProjectGraphJsBundle(repoRoot = REPO_ROOT) {
  const jsDir = path.join(repoRoot, 'sidecars', 'panel', 'ui-src', 'js');
  return readFilesBundle(listJsMatchingSorted(jsDir, /^07(?:[e-z])?-/));
}

/**
 * Extracts a brace-balanced JS function declaration (e.g. `'function foo('` or `'async function bar('`)
 * from a source bundle without depending on the name of the adjacent following function.
 * @param {string} src
 * @param {string} signature
 * @returns {string}
 */
export function extractJsFunction(src, signature) {
  const idx = src.indexOf(signature);
  if (idx === -1) throw new Error(`Function signature not found in bundle: ${signature}`);
  const braceStart = src.indexOf('{', idx);
  if (braceStart === -1) throw new Error(`Opening brace not found for: ${signature}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') { i++; continue; }
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for: ${signature}`);
}
