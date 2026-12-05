#!/usr/bin/env node
/**
 * @file run-webapp-dogfood.mjs
 * @description Autonomous Dogfood QA & compact @eN interactive DOM distiller (inspired by vercel-labs/agent-browser).
 *   Uses external `agent-browser` CLI when installed for live CDP snapshots & console errors,
 *   or falls back to zero-dependency static HTML/DOM inspection (~90% smaller than raw HTML).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

function stripTagsAndSpaces(html = '') {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseHtmlAttrs(attrs = '') {
  const map = new Map();
  const attrRe = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let am;
  const src = String(attrs || '');
  while ((am = attrRe.exec(src)) !== null) {
    const key = am[1].toLowerCase();
    if (map.has(key)) continue;
    const rawVal = am[2] ?? am[3] ?? am[4];
    map.set(key, rawVal === undefined ? null : rawVal);
  }
  return map;
}

function readHtmlAttr(attrsOrMap = '', name = '') {
  const key = String(name || '').toLowerCase();
  if (!key) return '';
  const map = attrsOrMap instanceof Map ? attrsOrMap : parseHtmlAttrs(attrsOrMap);
  const val = map.get(key);
  return val == null ? '' : String(val).trim();
}

function hasHiddenHtmlAttr(attrsOrMap = '') {
  const map = attrsOrMap instanceof Map ? attrsOrMap : parseHtmlAttrs(attrsOrMap);
  if (!map.has('hidden')) return false;
  const val = map.get('hidden');
  return val === null || val === '' || val.toLowerCase() === 'hidden' || val.toLowerCase() === 'until-found';
}

function hasDisabledHtmlAttr(attrsOrMap = '') {
  const map = attrsOrMap instanceof Map ? attrsOrMap : parseHtmlAttrs(attrsOrMap);
  if (map.has('disabled')) return true;
  if (map.has('aria-disabled') && String(map.get('aria-disabled') ?? '').trim().toLowerCase() === 'true') {
    return true;
  }
  return false;
}

async function readResponseTextBounded(resp, maxBytes = 2 * 1024 * 1024) {
  if (resp?.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(merged);
  }
  const txt = typeof resp?.text === 'function' ? await resp.text() : '';
  return String(txt || '').slice(0, maxBytes);
}

function resolveWindowsAgentBrowserEntry(envPath = process.env.PATH) {
  if (process.platform !== 'win32') return null;
  const dirs = String(envPath || '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
  for (const dir of dirs) {
    const exePath = path.join(dir, 'agent-browser.exe');
    try {
      if (fs.existsSync(exePath) && fs.statSync(exePath).isFile()) {
        return { bin: exePath, prefixArgs: [] };
      }
    } catch {}
    const cmdPath = path.join(dir, 'agent-browser.cmd');
    try {
      if (fs.existsSync(cmdPath) && fs.statSync(cmdPath).size <= 16384) {
        const txt = fs.readFileSync(cmdPath, 'utf8');
        let relEntry = null;
        for (const line of txt.split(/\r?\n/)) {
          const m =
            line.match(/"(?:%_prog%|node(?:\.exe)?)"([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i) ||
            line.match(/\bnode(?:\.exe)?([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i);
          if (!m || !m[2] || !/[ \t]$/.test(m[1])) continue;
          const flags = m[1].trim();
          if (flags && !flags.split(/\s+/).every((tok) => tok.startsWith('--') && tok.length > 2)) continue;
          relEntry = m[2];
          break;
        }
        if (relEntry) {
          const entry = path.resolve(path.dirname(cmdPath), relEntry.replace(/[\\/]+/g, path.sep));
          if (fs.existsSync(entry) && fs.statSync(entry).isFile()) {
            return { bin: process.execPath, prefixArgs: [entry] };
          }
        }
      }
    } catch {}
  }
  return null;
}

function runAgentBrowserCli(spawnSyncImpl, args, opts = {}) {
  const safeOpts = { ...opts, shell: false };
  if (process.platform === 'win32' && spawnSyncImpl === spawnSync) {
    const resolved = resolveWindowsAgentBrowserEntry();
    if (resolved) {
      return spawnSyncImpl(resolved.bin, [...resolved.prefixArgs, ...args], safeOpts);
    }
  }
  return spawnSyncImpl('agent-browser', args, safeOpts);
}

/**
 * Probes whether `agent-browser` CLI binary is available in PATH.
 * @param {Function} [spawnSyncImpl]
 * @returns {{ installed: boolean, version: string }}
 */
export function detectAgentBrowserCli(spawnSyncImpl = spawnSync) {
  if (typeof spawnSyncImpl !== 'function') {
    return { installed: false, version: '' };
  }
  try {
    const res = runAgentBrowserCli(spawnSyncImpl, ['--version'], {
      windowsHide: true,
      timeout: 1500,
      encoding: 'utf8',
    });
    if (res?.status === 0) {
      return { installed: true, version: String(res.stdout || '').trim().slice(0, 80) };
    }
  } catch {}
  return { installed: false, version: '' };
}

/**
 * Distills HTML into a compact `@e1..@eN` interactive control tree (~90% fewer tokens than raw DOM)
 * and flags accessibility/QA issues (unlabeled buttons, dead href="#", empty data-action, duplicate IDs).
 * @param {string} [html='']
 */
export function extractCompactInteractiveRefTree(html = '') {
  const raw = typeof html === 'string' ? html : String(html || '');
  const cleanHtml = raw.replace(
    /<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>/gi,
    ' '
  );

  const refs = [];
  const issues = [];
  const seenIds = new Map();

  // Check duplicate IDs across opening HTML tags (tokenize attributes to ignore body text and quoted values)
  const idTagRe = /<[A-Za-z][A-Za-z0-9:-]*[\s/]([^>]*)>/g;
  let idTagMatch;
  while ((idTagMatch = idTagRe.exec(cleanHtml)) !== null) {
    const idVal = readHtmlAttr(idTagMatch[1] || '', 'id');
    if (!idVal) continue;
    const prev = seenIds.get(idVal) || 0;
    seenIds.set(idVal, prev + 1);
    if (prev === 1) {
      issues.push({ severity: 'medium', ruleId: 'duplicate-dom-id', detail: `Duplicate id="${idVal}"` });
    }
  }

  // Index explicit <label for="id"> text so associated inputs carry their accessible name
  const labelForMap = new Map();
  const labelForRe = /<label\b([^>]{0,400})>([\s\S]{0,400}?)<\/label>/gi;
  let lfMatch;
  while ((lfMatch = labelForRe.exec(cleanHtml)) !== null) {
    const forId = readHtmlAttr(lfMatch[1] || '', 'for');
    if (forId) {
      const txt = stripTagsAndSpaces(lfMatch[2] || '');
      if (txt) labelForMap.set(forId, txt);
    }
  }

  // Extract interactive elements: button, a, input, select, textarea, or explicit role="button" / data-action
  // Scan opening tags so outer layout <div>/<span> wrappers never swallow nested interactive controls.
  const openTagRe = /<(button|a|input|select|textarea|div|span)\b([^>]{0,1200})>/gi;
  let m;
  let seq = 1;
  while ((m = openTagRe.exec(cleanHtml)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = m[2] || '';
    const attrMap = parseHtmlAttrs(attrs);
    const roleAttr = readHtmlAttr(attrMap, 'role').toLowerCase();
    const actionAttr = readHtmlAttr(attrMap, 'data-action');
    const hasDataActionAttr = attrMap.has('data-action') && attrMap.get('data-action') !== null;
    const hrefAttr = readHtmlAttr(attrMap, 'href');
    const typeAttr = readHtmlAttr(attrMap, 'type').toLowerCase();

    if ((tag === 'div' || tag === 'span') && roleAttr !== 'button' && !actionAttr && !hasDataActionAttr) {
      continue;
    }
    if (tag === 'input' && typeAttr === 'hidden') {
      continue;
    }
    if (hasHiddenHtmlAttr(attrMap)) {
      continue;
    }
    if (readHtmlAttr(attrMap, 'aria-hidden').toLowerCase() === 'true' && readHtmlAttr(attrMap, 'tabindex').trim() === '-1') {
      continue;
    }

    let inner = '';
    if (tag !== 'input' && !attrs.trimEnd().endsWith('/')) {
      const afterOpen = openTagRe.lastIndex;
      const closeSlice = cleanHtml.slice(afterOpen, afterOpen + 800);
      const tokenRe = new RegExp(`<(?:(/)${tag}\\s*>|${tag}(?=[\\s/>])([^>]{0,1200})>)`, 'gi');
      let depth = 1;
      let tm;
      while ((tm = tokenRe.exec(closeSlice)) !== null) {
        if (tm[1]) {
          depth--;
          if (depth === 0) {
            inner = closeSlice.slice(0, tm.index);
            if (tag !== 'div' && tag !== 'span') {
              openTagRe.lastIndex = afterOpen + tm.index + tm[0].length;
            }
            break;
          }
        } else if (!String(tm[2] || '').trimEnd().endsWith('/')) {
          depth++;
        }
      }
    }

    const id = readHtmlAttr(attrMap, 'id');
    const ariaLabel = readHtmlAttr(attrMap, 'aria-label');
    const titleAttr = readHtmlAttr(attrMap, 'title');
    const placeholderAttr = readHtmlAttr(attrMap, 'placeholder');
    const valueAttr = readHtmlAttr(attrMap, 'value');
    const disabled = hasDisabledHtmlAttr(attrMap);
    const textLabel = stripTagsAndSpaces(inner);
    let labelFromElement = id ? (labelForMap.get(id) || '') : '';
    if (!labelFromElement && (tag === 'input' || tag === 'select' || tag === 'textarea')) {
      const beforeChunk = cleanHtml.slice(Math.max(0, m.index - 400), m.index);
      const lowerBefore = beforeChunk.toLowerCase();
      const lastOpenLabel = lowerBefore.lastIndexOf('<label');
      const lastCloseLabel = lowerBefore.lastIndexOf('</label');
      if (lastOpenLabel !== -1 && lastOpenLabel > lastCloseLabel) {
        const afterStart = m.index + m[0].length;
        const afterSlice = cleanHtml.slice(afterStart, afterStart + 600);
        const relEnd = afterSlice.toLowerCase().indexOf('</label>');
        if (relEnd !== -1) {
          const openCloseIdx = beforeChunk.indexOf('>', lastOpenLabel);
          const leadingText = openCloseIdx !== -1 ? stripTagsAndSpaces(beforeChunk.slice(openCloseIdx + 1)) : '';
          const trailingText = stripTagsAndSpaces(afterSlice.slice(0, relEnd));
          labelFromElement = [leadingText, trailingText].filter(Boolean).join(' ').trim();
        }
      }
    }
    const label = textLabel || ariaLabel || titleAttr || placeholderAttr || valueAttr || labelFromElement || '';
    const ref = `@e${seq++}`;
    const role = roleAttr || (tag === 'a' ? 'link' : tag === 'input' ? `input:${typeAttr || 'text'}` : tag);

    const missingAccessibleName = !label;
    refs.push({
      ref,
      tag,
      role,
      label: label.slice(0, 120),
      id,
      action: actionAttr,
      href: hrefAttr,
      disabled,
      missingAccessibleName,
    });

    if (missingAccessibleName) {
      issues.push({
        severity: 'medium',
        ruleId: 'unlabeled-interactive-control',
        detail: `${ref} <${tag}${id ? ` id="${id}"` : ''}> lacks visible text, aria-label, title, or placeholder.`,
      });
    }
    if (tag === 'a' && (hrefAttr === '#' || /^javascript:/i.test(hrefAttr)) && !actionAttr) {
      issues.push({
        severity: 'low',
        ruleId: 'dead-anchor-href',
        detail: `${ref} <a> uses dead href="${hrefAttr}" without data-action.`,
      });
    }
    if (hasDataActionAttr && !actionAttr) {
      issues.push({
        severity: 'medium',
        ruleId: 'empty-data-action',
        detail: `${ref} <${tag}${id ? ` id="${id}"` : ''}> has empty data-action="".`,
      });
    }
  }

  return {
    interactiveCount: refs.length,
    refs,
    issues,
  };
}

/**
 * Computes `--delta` diff between two interactive ref snapshots.
 * @param {Array<object>} [beforeRefs=[]]
 * @param {Array<object>} [afterRefs=[]]
 */
export function diffInteractiveSnapshots(beforeRefs = [], afterRefs = []) {
  const baseKeyOf = (r) => `${r?.tag || ''}|${r?.id || ''}|${r?.action || ''}|${r?.role || ''}`;
  const buildIndexedMap = (list) => {
    const map = new Map();
    const counts = new Map();
    for (const r of Array.isArray(list) ? list : []) {
      const base = baseKeyOf(r);
      const occ = counts.get(base) || 0;
      counts.set(base, occ + 1);
      map.set(`${base}#${occ}`, r);
    }
    return map;
  };
  const beforeMap = buildIndexedMap(beforeRefs);
  const afterMap = buildIndexedMap(afterRefs);

  const added = [];
  const removed = [];
  const changed = [];

  const labelOf = (r) => String(r?.label ?? r?.name ?? '');

  for (const [k, after] of afterMap.entries()) {
    const before = beforeMap.get(k);
    if (!before) {
      added.push(after);
    } else if (
      labelOf(before) !== labelOf(after) ||
      Boolean(before.disabled) !== Boolean(after.disabled) ||
      (before.href || '') !== (after.href || '')
    ) {
      changed.push({ before, after });
    }
  }
  for (const [k, before] of beforeMap.entries()) {
    if (!afterMap.has(k)) {
      removed.push(before);
    }
  }

  return { added, removed, changed };
}

function isBlockedMetadataIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

function parseIpv6Hextets(host) {
  const clean = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean.includes(':')) return null;
  const doubleColons = clean.split('::');
  if (doubleColons.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tok);
        if (!m) return null;
        const octets = m.slice(1, 5).map(Number);
        if (octets.some((o) => o > 255)) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        out.push(parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  if (doubleColons.length === 1) {
    const groups = parsePart(clean);
    return groups && groups.length === 8 ? groups : null;
  }
  const head = parsePart(doubleColons[0]);
  const tail = parsePart(doubleColons[1]);
  if (!head || !tail || head.length + tail.length > 8) return null;
  const zeros = new Array(8 - head.length - tail.length).fill(0);
  return [...head, ...zeros, ...tail];
}

function isEmbeddedMetadataIpv6(host) {
  const h = parseIpv6Hextets(host);
  if (!h) return false;
  // ::/96 (excluding ::1 loopback), ::ffff:0/96, ::ffff:0:0/96 (IPv4-translated), 64:ff9b::/96, 64:ff9b:1::/48 (RFC 8215 NAT64)
  const isV4Compat = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  if (isV4Compat && h[6] === 0 && h[7] === 1) return false;
  const isV4Mapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  const isV4Translated = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
  const isNat64WellKnown = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  const isNat64Local = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001;
  if (!isV4Compat && !isV4Mapped && !isV4Translated && !isNat64WellKnown && !isNat64Local) {
    return false;
  }
  const dotted = `${(h[6] >> 8) & 255}.${h[6] & 255}.${(h[7] >> 8) & 255}.${h[7] & 255}`;
  return isBlockedMetadataIpv4(dotted);
}

export function isAllowedDogfoodUrl(raw = '') {
  if (typeof raw !== 'string' || /[\r\n\0]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!h) return false;
    // Block cloud metadata / link-local SSRF IPs/hosts while explicitly allowing localhost/127.0.0.1/LAN for local QA
    if (
      h === 'metadata.google.internal' ||
      h.endsWith('.metadata.google.internal') ||
      h === 'metadata.goog' ||
      h.endsWith('.metadata.goog') ||
      h === 'metadata' ||
      h === 'instance-data' ||
      h === 'instance-data.ec2.internal' ||
      h.endsWith('.instance-data.ec2.internal') ||
      h === 'metadata.azure.com' ||
      h.endsWith('.metadata.azure.com') ||
      h === 'metadata.tencentyun.com' ||
      h.endsWith('.metadata.tencentyun.com') ||
      h === 'fd00:ec2::254' ||
      h === '::' ||
      /^(?:0+:){7}0+$/.test(h) ||
      /^fe[89ab][0-9a-f]:/i.test(h)
    ) {
      return false;
    }
    if (isBlockedMetadataIpv4(h)) return false;
    if (isEmbeddedMetadataIpv6(h)) return false;
    const v6Embedded = /^(?:(?:0+:){5}(?:0+|ffff):|::(?:ffff:)?|64:ff9b::)([0-9a-f.:]+)$/i.exec(h);
    if (v6Embedded) {
      const v4Part = v6Embedded[1];
      if (isBlockedMetadataIpv4(v4Part)) return false;
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v4Part);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        const dotted = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        if (isBlockedMetadataIpv4(dotted)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function buildDogfoodSummaryMarkdown({ target = '', engine = 'none', refs = [], issues = [], error = '' } = {}) {
  const safeRefs = Array.isArray(refs) ? refs : [];
  const safeIssues = Array.isArray(issues) ? issues : [];
  const highOrMedium = safeIssues.filter((i) => i.severity === 'high' || i.severity === 'medium');
  const summaryLines = [
    `# Dogfood QA Report`,
    `- **Target**: ${target}`,
    `- **Engine**: ${engine}`,
    ...(error ? [`- **Error**: ${error}`] : []),
    `- **Interactive Refs**: ${safeRefs.length}`,
    `- **Findings**: ${safeIssues.length} (${highOrMedium.length} high/medium)`,
    '',
    ...safeIssues.slice(0, 20).map((it) => `- [${String(it.severity).toUpperCase()} · ${it.ruleId}] ${it.detail}`),
  ];
  return summaryLines.join('\n');
}

/**
 * Runs a systematic Dogfood QA inspection on a URL or local HTML file.
 */
export async function runWebappDogfoodAudit(opts = {}) {
  const safe = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const {
    target = '',
    sessionName = '',
    useAgentBrowser = true,
    fetchImpl = globalThis.fetch,
    spawnSyncImpl = spawnSync,
    outPath = '',
  } = safe;
  const rawTarget = String(target || '').trim();
  if (!rawTarget) {
    return { ok: false, error: 'missing_target', engine: 'none', interactiveCount: 0, refs: [], issues: [] };
  }

  const isUrl = /^https?:\/\//i.test(rawTarget);
  if (isUrl && !isAllowedDogfoodUrl(rawTarget)) {
    return { ok: false, error: 'blocked_target_url', engine: 'none', interactiveCount: 0, refs: [], issues: [] };
  }

  let engine = 'builtin-static-dom';
  let refs = [];
  const issues = [];
  let agentBrowserError = null;

  if (isUrl && useAgentBrowser) {
    const cli = detectAgentBrowserCli(spawnSyncImpl);
    if (cli.installed) {
      if (typeof fetchImpl !== 'function') {
        return { ok: false, error: 'fetch_unavailable', engine: 'none', interactiveCount: 0, refs: [], issues: [] };
      }
      let targetForBrowser = rawTarget;
      try {
        let curUrl = rawTarget;
        for (let hop = 0; hop <= 3; hop++) {
          if (!isAllowedDogfoodUrl(curUrl)) {
            return { ok: false, error: 'blocked_target_url', engine: 'none', interactiveCount: 0, refs: [], issues: [] };
          }
          const probeResp = await fetchImpl(curUrl, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
          const probeStatus = Number(probeResp?.status ?? (probeResp?.ok ? 200 : 0));
          if (probeStatus >= 300 && probeStatus < 400) {
            const loc = probeResp?.headers?.get?.('location') || '';
            await probeResp?.body?.cancel?.().catch(() => {});
            if (!loc || hop >= 3) {
              return { ok: false, error: 'redirect_blocked', engine: 'none', interactiveCount: 0, refs: [], issues: [] };
            }
            curUrl = new URL(loc, curUrl).href;
            if (!isAllowedDogfoodUrl(curUrl)) {
              return { ok: false, error: 'blocked_target_url', engine: 'none', interactiveCount: 0, refs: [], issues: [] };
            }
            continue;
          }
          await probeResp?.body?.cancel?.().catch(() => {});
          if (probeResp?.url && !isAllowedDogfoodUrl(String(probeResp.url))) {
            return { ok: false, error: 'blocked_target_url', engine: 'none', interactiveCount: 0, refs: [], issues: [] };
          }
          targetForBrowser = curUrl;
          break;
        }
      } catch (err) {
        return {
          ok: false,
          error: 'redirect_probe_failed',
          detail: String(err?.message || err),
          engine: 'none',
          interactiveCount: 0,
          refs: [],
          issues: [],
        };
      }

      const safeSession = buildSafeDogfoodSessionName(sessionName);
      try {
        const openRes = runAgentBrowserCli(spawnSyncImpl, ['--session', safeSession, 'open', targetForBrowser], {
          windowsHide: true,
          timeout: 12000,
          encoding: 'utf8',
        });
        if (openRes?.status === 0) {
          engine = 'agent-browser';
          const snapRes = runAgentBrowserCli(spawnSyncImpl, ['--session', safeSession, 'snapshot', '-i', '--json'], {
            windowsHide: true,
            timeout: 8000,
            encoding: 'utf8',
          });
          if (snapRes?.status === 0 && String(snapRes?.stdout || '').trim()) {
            try {
              const parsed = JSON.parse(snapRes.stdout);
              const hasErrorEnvelope = Boolean(
                parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed.ok === false || parsed.error)
              );
              const rawRefs = Array.isArray(parsed)
                ? parsed
                : (parsed && typeof parsed === 'object' && Array.isArray(parsed.refs) ? parsed.refs : null);
              if (hasErrorEnvelope || !rawRefs) {
                const rawErr = parsed?.error;
                const errText =
                  typeof rawErr === 'object' && rawErr !== null
                    ? (rawErr.message || JSON.stringify(rawErr))
                    : rawErr;
                const errReason = hasErrorEnvelope
                  ? String(errText || 'ok:false error envelope')
                  : 'missing refs array in JSON payload';
                issues.push({
                  severity: 'high',
                  ruleId: 'agent-browser-snapshot-failed',
                  detail: `Invalid agent-browser snapshot payload: ${errReason}`,
                });
              } else {
                refs = rawRefs.map((r) =>
                  r && typeof r === 'object' && !Array.isArray(r) && r.label == null && r.name != null
                    ? { ...r, label: String(r.name) }
                    : r
                );
              }
            } catch (parseErr) {
              issues.push({
                severity: 'high',
                ruleId: 'agent-browser-snapshot-failed',
                detail: `Invalid JSON from agent-browser snapshot: ${String(parseErr?.message || parseErr)}`,
              });
            }
          } else {
            issues.push({
              severity: 'high',
              ruleId: 'agent-browser-snapshot-failed',
              detail: `agent-browser snapshot failed (status=${snapRes?.status ?? 'null'})`,
            });
          }
          const errRes = runAgentBrowserCli(spawnSyncImpl, ['--session', safeSession, 'errors'], {
            windowsHide: true,
            timeout: 5000,
            encoding: 'utf8',
          });
          if (errRes?.status === 0 && String(errRes?.stdout || '').trim()) {
            issues.push({
              severity: 'high',
              ruleId: 'browser-runtime-errors',
              detail: String(errRes.stdout).trim().slice(0, 500),
            });
          }
        }
      } catch (spawnErr) {
        const msg = String(spawnErr?.message || spawnErr);
        const alreadyOpened = engine === 'agent-browser';
        engine = 'agent-browser';
        agentBrowserError = msg;
        issues.push({
          severity: 'high',
          ruleId: alreadyOpened ? 'agent-browser-snapshot-failed' : 'agent-browser-exec-failed',
          detail: `agent-browser execution failed: ${msg}`,
        });
      } finally {
        try {
          runAgentBrowserCli(spawnSyncImpl, ['--session', safeSession, 'close'], { windowsHide: true, timeout: 3000 });
        } catch {}
      }
    }
  }

  if (engine === 'builtin-static-dom') {
    let html = '';
    if (isUrl) {
      if (typeof fetchImpl !== 'function') {
        return { ok: false, error: 'fetch_unavailable', engine, interactiveCount: 0, refs: [], issues: [] };
      }
      try {
        let curUrl = rawTarget;
        let resp = null;
        for (let hop = 0; hop <= 3; hop++) {
          if (!isAllowedDogfoodUrl(curUrl)) {
            return { ok: false, error: 'blocked_target_url', engine, interactiveCount: 0, refs: [], issues: [] };
          }
          resp = await fetchImpl(curUrl, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
          const status = Number(resp?.status ?? (resp?.ok ? 200 : 0));
          if (status >= 300 && status < 400) {
            const loc = resp?.headers?.get?.('location') || '';
            await resp?.body?.cancel?.().catch(() => {});
            if (!loc || hop >= 3) {
              return { ok: false, error: 'redirect_blocked', engine, interactiveCount: 0, refs: [], issues: [] };
            }
            curUrl = new URL(loc, curUrl).href;
            continue;
          }
          if (resp?.url && !isAllowedDogfoodUrl(String(resp.url))) {
            await resp?.body?.cancel?.().catch(() => {});
            return { ok: false, error: 'blocked_target_url', engine, interactiveCount: 0, refs: [], issues: [] };
          }
          break;
        }
        if (!resp?.ok) {
          await resp?.body?.cancel?.().catch(() => {});
          return { ok: false, error: `http_${resp?.status || 'failed'}`, engine, interactiveCount: 0, refs: [], issues: [] };
        }
        html = await readResponseTextBounded(resp);
      } catch (err) {
        return { ok: false, error: err?.message || 'fetch_failed', engine, interactiveCount: 0, refs: [], issues: [] };
      }
    } else {
      let localInputPath = rawTarget;
      if (/^file:\/\//i.test(rawTarget)) {
        try {
          localInputPath = fileURLToPath(rawTarget);
        } catch {
          return { ok: false, error: 'invalid_file_url', engine, interactiveCount: 0, refs: [], issues: [] };
        }
      }
      let absFile = path.resolve(localInputPath);
      try {
        if (fs.existsSync(absFile) && fs.statSync(absFile).isDirectory()) {
          const indexCand = path.join(absFile, 'index.html');
          let indexIsFile = false;
          try {
            indexIsFile = fs.existsSync(indexCand) && fs.statSync(indexCand).isFile();
          } catch {}
          if (indexIsFile) {
            absFile = indexCand;
          } else {
            const entries = fs.readdirSync(absFile, { withFileTypes: true });
            const firstHtml = entries.find((d) => d.isFile() && /\.html?$/i.test(d.name));
            absFile = firstHtml ? path.join(absFile, firstHtml.name) : indexCand;
          }
        }
        if (!fs.existsSync(absFile)) {
          return { ok: false, error: 'file_not_found', engine, interactiveCount: 0, refs: [], issues: [] };
        }
        if (!fs.statSync(absFile).isFile()) {
          return { ok: false, error: 'target_not_a_file', engine, interactiveCount: 0, refs: [], issues: [] };
        }
        html = fs.readFileSync(absFile, 'utf8');
      } catch (err) {
        return {
          ok: false,
          error: `fs_read_error: ${err?.code || err?.message || 'unreadable_target'}`,
          engine,
          interactiveCount: 0,
          refs: [],
          issues: [],
        };
      }
    }
    const extracted = extractCompactInteractiveRefTree(html);
    refs = extracted.refs;
    issues.push(...extracted.issues);
  }

  const summaryMarkdown = buildDogfoodSummaryMarkdown({
    target: rawTarget,
    engine,
    refs,
    issues,
  });

  if (outPath) {
    try {
      const absOut = path.resolve(outPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, summaryMarkdown, 'utf8');
    } catch (err) {
      return {
        ok: false,
        error: `fs_write_error: ${err?.code || err?.message || 'write_failed'}`,
        engine,
        target: rawTarget,
        interactiveCount: refs.length,
        refs,
        issues,
        summaryMarkdown,
      };
    }
  }

  return {
    ok: issues.every((i) => i.severity !== 'high'),
    ...(agentBrowserError ? { error: 'agent_browser_exec_failed', detail: agentBrowserError } : {}),
    engine,
    target: rawTarget,
    interactiveCount: refs.length,
    refs,
    issues,
    summaryMarkdown,
  };
}

let dogfoodSessionSeq = 0;

function buildSafeDogfoodSessionName(sessionName = '') {
  const cleaned = String(sessionName ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/^-+/, '')
    .slice(0, 48);
  if (cleaned) return cleaned;
  dogfoodSessionSeq = (dogfoodSessionSeq + 1) % 1000000;
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `dogfood-${Date.now()}-${dogfoodSessionSeq}-${rand}`;
}

function parseDogfoodCliArgs(args = []) {
  let help = false;
  let asJson = false;
  let outPath = '';
  let deltaPath = '';
  const positionals = [];
  let error = '';
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i] ?? '');
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      let val = '';
      if (arg.startsWith('--out=')) {
        val = arg.slice('--out='.length);
      } else {
        const next = i + 1 < args.length ? String(args[i + 1] ?? '') : '';
        if (!next || next.startsWith('-')) {
          if (!error) error = 'Missing value for --out';
          continue;
        }
        val = next;
        i++;
      }
      if (!val.trim()) {
        if (!error) error = 'Missing value for --out';
        continue;
      }
      outPath = val;
      continue;
    }
    if (arg === '--delta' || arg.startsWith('--delta=')) {
      let val = '';
      if (arg.startsWith('--delta=')) {
        val = arg.slice('--delta='.length);
      } else {
        const next = i + 1 < args.length ? String(args[i + 1] ?? '') : '';
        if (!next || next.startsWith('-')) {
          if (!error) error = 'Missing value for --delta';
          continue;
        }
        val = next;
        i++;
      }
      if (!val.trim()) {
        if (!error) error = 'Missing value for --delta';
        continue;
      }
      deltaPath = val;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    positionals.push(arg);
  }

  return {
    help,
    asJson,
    outPath,
    deltaPath,
    target: positionals[0] || '',
    error,
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  const args = process.argv.slice(2);
  const parsedArgs = parseDogfoodCliArgs(args);
  if (parsedArgs.help) {
    console.log('Usage: node run-webapp-dogfood.mjs <url-or-html> [--out <report.md>] [--delta <prev.json>] [--json]');
    process.exit(0);
  }
  const { asJson, outPath, deltaPath, target, error: cliArgError } = parsedArgs;
  if (cliArgError) {
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: 'invalid_cli_args',
            detail: cliArgError,
            engine: 'none',
            interactiveCount: 0,
            refs: [],
            issues: [],
          },
          null,
          2
        )
      );
    } else {
      console.error(cliArgError);
    }
    process.exit(1);
  }
  // Defer writing outPath until after --delta processing so report.md and summaryMarkdown are never stale.
  const report = await runWebappDogfoodAudit({ target });
  if (deltaPath) {
    const absDelta = path.resolve(deltaPath);
    try {
      if (!fs.existsSync(absDelta) || !fs.statSync(absDelta).isFile()) {
        throw new Error(`Delta baseline file not found: ${absDelta}`);
      }
      const rawDelta = fs.readFileSync(absDelta, 'utf8').replace(/^\uFEFF/, '');
      const prev = JSON.parse(rawDelta);
      let prevRefs;
      if (Array.isArray(prev)) {
        prevRefs = prev;
      } else if (prev && typeof prev === 'object' && Array.isArray(prev.refs)) {
        prevRefs = prev.refs;
      } else {
        throw new Error('Invalid delta baseline schema: expected an array of refs or an object with a "refs" array');
      }
      report.delta = diffInteractiveSnapshots(prevRefs, report.refs);
    } catch (err) {
      const detail = `Failed to load --delta file "${deltaPath}": ${err?.message || err}`;
      report.deltaError = detail;
      report.issues = Array.isArray(report.issues) ? report.issues : [];
      report.issues.push({ severity: 'high', ruleId: 'invalid-delta-file', detail });
      report.ok = false;
      if (!asJson) console.error(detail);
    }
    report.summaryMarkdown = buildDogfoodSummaryMarkdown({
      target: report.target || target,
      engine: report.engine || 'none',
      refs: report.refs,
      issues: report.issues,
      error: report.error || '',
    });
  }
  if (outPath && report.summaryMarkdown) {
    try {
      const absOut = path.resolve(outPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, report.summaryMarkdown, 'utf8');
    } catch (err) {
      const writeErr = `fs_write_error: ${err?.code || err?.message || 'write_failed'}`;
      report.ok = false;
      report.error = report.error || writeErr;
      if (!asJson) console.error(writeErr);
    }
  }
  console.log(asJson ? JSON.stringify(report, null, 2) : report.summaryMarkdown || `Dogfood QA: ${report.error || 'done'}`);
  if (!report.ok) process.exitCode = 1;
}
