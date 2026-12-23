/**
 * @file panel-ui-builder.mjs
 * @description Deterministic compiler for `sidecars/panel/ui-src/*` -> single CSP-clean `sidecars/panel/ui.html`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { sleepSync } from './safe-json.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const STYLES_PLACEHOLDER = '/*__PANEL_STYLES__*/';
const SCRIPT_PLACEHOLDER = '/*__PANEL_SCRIPT__*/';
const CSP_PLACEHOLDER = '/*__PANEL_CSP__*/';
const INLINE_HANDLER_ATTR_RE = /<[a-z][^>]*\s+on[a-z]{2,24}\s*=/i;

export function buildPanelCspHeader(scriptSha256 = '') {
  const scriptSrc = scriptSha256
    ? `script-src 'self' 'sha256-${scriptSha256}'`
    : "script-src 'self'";
  return `default-src 'self'; ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'`;
}

export function extractOrBuildPanelCsp(html = '') {
  const text = typeof html === 'string' ? html : '';
  const tokenRe = /<!--[\s\S]*?-->|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style\s*>|<meta\b((?:[^>"']|"[^"]*"|'[^']*')*)>|<script(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
  const metaCspRe = /\bhttp-equiv\s*=\s*(["'])Content-Security-Policy\1[\s\S]*?\bcontent\s*=\s*(["'])((?:(?!\2)[\s\S])+)\2|\bcontent\s*=\s*(["'])((?:(?!\4)[\s\S])+)\4[\s\S]*?\bhttp-equiv\s*=\s*(["'])Content-Security-Policy\6/i;
  const externalSrcAttrRe = /(?:^|[\s/])src\s*=/i;
  const hashes = [];
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m[1] !== undefined) {
      const metaMatch = metaCspRe.exec(m[1]);
      const cspValue = metaMatch ? (metaMatch[3] || metaMatch[5] || '') : '';
      if (cspValue && !cspValue.includes(CSP_PLACEHOLDER)) {
        return cspValue;
      }
      continue;
    }
    if (m[3] !== undefined) {
      const attrsNoValues = (m[2] || '').replace(/=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/g, '=');
      if (externalSrcAttrRe.test(attrsNoValues)) continue;
      if (m[3]) {
        const normalizedScript = m[3].replace(/\r\n?/g, '\n');
        const h = crypto.createHash('sha256').update(normalizedScript, 'utf8').digest('base64');
        hashes.push(`'sha256-${h}'`);
      }
    }
  }
  const scriptSrc = hashes.length > 0 ? `script-src 'self' ${hashes.join(' ')}` : "script-src 'self'";
  return `default-src 'self'; ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'`;
}

/**
 * Compiles modular `sidecars/panel/ui-src` assets into `sidecars/panel/ui.html`.
 * Safely skips when `ui-src` directory itself is absent (e.g. installed plugin or release archive).
 * @param {{ repoRoot?: string, checkOnly?: boolean }} [options={}]
 */
export function buildPanelUi(opts = {}) {
  const { repoRoot = DEFAULT_REPO_ROOT, checkOnly = false } = opts && typeof opts === 'object' ? opts : {};
  const root = path.resolve(repoRoot || DEFAULT_REPO_ROOT);
  const panelDir = path.join(root, 'sidecars', 'panel');
  const srcDir = path.join(panelDir, 'ui-src');
  const templatePath = path.join(srcDir, 'head-body.html');
  const stylesPath = path.join(srcDir, 'styles.css');
  const jsDir = path.join(srcDir, 'js');
  const outPath = path.join(panelDir, 'ui.html');

  if (!fs.existsSync(srcDir)) {
    return { ok: true, skipped: true, reason: 'ui_src_absent', outPath };
  }
  const missing = [];
  if (!fs.existsSync(templatePath)) missing.push('head-body.html');
  if (!fs.existsSync(stylesPath)) missing.push('styles.css');
  if (!fs.existsSync(jsDir)) missing.push('js/');
  if (missing.length > 0) {
    throw new Error(`Incomplete ui-src directory: missing ${missing.join(', ')}`);
  }

  const template = fs.readFileSync(templatePath, 'utf8').replace(/\r\n/g, '\n');
  if (!template.includes(STYLES_PLACEHOLDER) || !template.includes(SCRIPT_PLACEHOLDER)) {
    throw new Error('ui-src/head-body.html missing required /*__PANEL_STYLES__*/ or /*__PANEL_SCRIPT__*/ placeholder');
  }

  const htmlMarkupOnly = template
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '');
  if (INLINE_HANDLER_ATTR_RE.test(htmlMarkupOnly)) {
    throw new Error('Compiled ui.html violated CSP guard: inline on* handler detected in HTML template');
  }

  const baseStyles = fs.readFileSync(stylesPath, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (/<\/style\b/i.test(baseStyles)) {
    throw new Error('ui-src/styles.css contains forbidden </style> breakout tag');
  }
  const cssDir = path.join(srcDir, 'css');
  const cssFiles = fs.existsSync(cssDir) && fs.statSync(cssDir).isDirectory()
    ? fs
        .readdirSync(cssDir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith('.css'))
        .map((d) => d.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const styleParts = [baseStyles];
  for (const fileName of cssFiles) {
    const part = fs.readFileSync(path.join(cssDir, fileName), 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
    if (/<\/style\b/i.test(part)) {
      throw new Error(`ui-src/css/${fileName} contains forbidden </style> breakout tag`);
    }
    if (part) styleParts.push(part);
  }
  const styles = styleParts.join('\n');

  const jsFiles = fs
    .readdirSync(jsDir)
    .filter((f) => f.endsWith('.js'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (jsFiles.length === 0) {
    throw new Error('ui-src/js contains no .js files');
  }

  const scriptParts = jsFiles.map((fileName) =>
    fs.readFileSync(path.join(jsDir, fileName), 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '')
  );
  const combinedScript = scriptParts.join('\n');
  if (/<\/script\b/i.test(combinedScript)) {
    throw new Error('ui-src/js contains forbidden </script> breakout tag');
  }

  // Validate compiled JS syntax & CSP hygiene before emitting ui.html
  new vm.Script(combinedScript, { filename: 'sidecars/panel/ui.html' });

  const withAssets = template.replace(/\/\*__PANEL_(?:STYLES|SCRIPT)__\*\//g, (tok) =>
    tok === STYLES_PLACEHOLDER ? styles : combinedScript
  );
  const cspHeader = extractOrBuildPanelCsp(withAssets);
  const compiled = withAssets.includes(CSP_PLACEHOLDER)
    ? withAssets.replace(CSP_PLACEHOLDER, () => cspHeader)
    : withAssets;

  const existing = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n') : '';
  const changed = existing !== compiled;

  if (checkOnly) {
    return {
      ok: !changed,
      skipped: false,
      changed,
      inSync: !changed,
      cssFiles,
      jsFiles,
      outPath,
      lines: compiled.split('\n').length,
    };
  }

  if (changed) {
    const tmpPath = `${outPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    let renamed = false;
    try {
      fs.writeFileSync(tmpPath, compiled, 'utf8');
      let lastErr = null;
      for (let attempt = 1; attempt <= 12; attempt++) {
        try {
          fs.renameSync(tmpPath, outPath);
          renamed = true;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < 12) sleepSync(Math.min(50, 5 * attempt));
        }
      }
      if (!renamed) {
        throw lastErr || new Error(`Atomic rename failed for ${outPath}`);
      }
    } finally {
      if (!renamed && fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }
  }

  return {
    ok: true,
    skipped: false,
    changed,
    inSync: true,
    cssFiles,
    jsFiles,
    outPath,
    lines: compiled.split('\n').length,
  };
}
