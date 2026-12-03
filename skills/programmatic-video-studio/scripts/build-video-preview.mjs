#!/usr/bin/env node
/**
 * @file build-video-preview.mjs
 * @description Generates an interactive, CSP-compliant <agent-embed> inline preview widget
 *   (<= 450px total height, gstatic Tailwind only, host semantic tokens, themechange canvas sync,
 *   ResizeObserver stage scaling, 16:9 <-> 9:16 aspect toggle, scrubber, speed, and safeZone masks).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeSrcdoc } from '../../ui-ux-design-system/scripts/build-showroom.mjs';
import { FORMATS } from './motion-rig-kit.mjs';

const __filename = fileURLToPath(import.meta.url);

export const ALLOWED_TAILWIND_CDN = 'https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js';
export const PREVIEW_CHANNEL = 'pvs-preview-v1';
export const PREVIEW_POST_MESSAGE_TYPES = Object.freeze([
  'SEEK',
  'PLAY',
  'PAUSE',
  'SPEED',
  'ASPECT',
  'MASKS',
]);

function escapeHtml(raw = '') {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function inferMetaFromHtml(html = '', fallbackFormat = '16:9') {
  const src = String(html || '');
  const fmtMatch = /data-format\s*=\s*["'](16:9|9:16)["']/i.exec(src);
  const format = fmtMatch
    ? fmtMatch[1]
    : (/width\s*:\s*1080px\s*;[^}]*height\s*:\s*1920px/i.test(src) ? '9:16' : fallbackFormat);
  const durMatch = /data-duration\s*=\s*["']([0-9]+(?:\.[0-9]+)?)["']/i.exec(src);
  const durationSec = durMatch ? Math.max(0.5, Number(durMatch[1])) : 6;
  const idMatch = /data-composition-id\s*=\s*["']([^"']+)["']/i.exec(src);
  return {
    format: FORMATS[format] ? format : '16:9',
    durationSec,
    compositionId: idMatch ? idMatch[1] : '',
  };
}

function sanitizeSceneHtmlForSrcdoc(rawHtml = '') {
  // Strip external http(s) <script src=...> tags (e.g. CDN GSAP) so sandboxed srcdoc passes CSP cleanly;
  // motion-rig-kit and director-storyboard compositions ship deterministic built-in timeline controllers.
  const stripped = String(rawHtml || '').replace(
    /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\/[^"']+["'][^>]*>\s*<\/script>/gi,
    ''
  );

  const bridgeScript = `
<script>
(() => {
  const CHANNEL = '${PREVIEW_CHANNEL}';
  const ALLOWED = new Set(['SEEK', 'PLAY', 'PAUSE', 'SPEED', 'ASPECT', 'MASKS']);
  let curTime = 0;
  let playing = false;
  let speed = 1;
  let rafId = 0;
  let lastTs = 0;

  function resolveTimeline() {
    const map = window.__timelines && typeof window.__timelines === 'object' ? window.__timelines : {};
    const keys = Object.keys(map);
    return keys.length ? map[keys[0]] : null;
  }

  function getDuration() {
    const tl = resolveTimeline();
    if (tl && typeof tl.duration === 'function') {
      const d = Number(tl.duration());
      if (Number.isFinite(d) && d > 0) return d;
    }
    const root = document.getElementById('root');
    const attrD = root ? Number(root.getAttribute('data-duration')) : NaN;
    return Number.isFinite(attrD) && attrD > 0 ? attrD : 6;
  }

  function applySeek(sec) {
    const dur = getDuration();
    curTime = Math.min(dur, Math.max(0, Number(sec) || 0));
    if (typeof window.__seekAsync === 'function') {
      Promise.resolve(window.__seekAsync(curTime)).catch(() => {});
    } else {
      const tl = resolveTimeline();
      if (tl && typeof tl.seek === 'function') tl.seek(curTime);
    }
    try {
      window.parent.postMessage({ channel: CHANNEL, type: 'STATE', timeSec: curTime, durationSec: dur, playing }, '*');
    } catch {}
  }

  function tick(ts) {
    if (!playing) return;
    if (!lastTs) lastTs = ts;
    const dt = Math.min(0.1, Math.max(0, (ts - lastTs) / 1000)) * speed;
    lastTs = ts;
    const dur = getDuration();
    let next = curTime + dt;
    if (next >= dur) next = 0;
    applySeek(next);
    rafId = requestAnimationFrame(tick);
  }

  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d || typeof d !== 'object' || d.channel !== CHANNEL || !ALLOWED.has(d.type)) return;
    if (d.type === 'SEEK') {
      applySeek(d.timeSec);
    } else if (d.type === 'PLAY') {
      if (!playing) {
        playing = true;
        lastTs = 0;
        rafId = requestAnimationFrame(tick);
      }
      applySeek(curTime);
    } else if (d.type === 'PAUSE') {
      playing = false;
      if (rafId) cancelAnimationFrame(rafId);
      applySeek(curTime);
    } else if (d.type === 'SPEED') {
      const r = Number(d.rate);
      if (Number.isFinite(r) && r >= 0.25 && r <= 4) speed = r;
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => applySeek(0), { once: true });
  } else {
    applySeek(0);
  }
})();
<\/script>`;

  if (/<\/body>/i.test(stripped)) {
    return stripped.replace(/<\/body>/i, `${bridgeScript}\n</body>`);
  }
  return `${stripped}\n${bridgeScript}`;
}

function normalizePreviewTargets(input = {}, options = {}) {
  const targets = {};
  let title = String(options.title || '');

  if (typeof input === 'string') {
    const meta = inferMetaFromHtml(input);
    targets[meta.format] = {
      format: meta.format,
      width: FORMATS[meta.format].width,
      height: FORMATS[meta.format].height,
      durationSec: meta.durationSec,
      html: input,
    };
  } else if (input && typeof input === 'object') {
    if (!title && input.title) title = String(input.title);
    if (!title && input.validation?.meta?.title) title = String(input.validation.meta.title);

    if (input.targets && typeof input.targets === 'object') {
      for (const fmtKey of ['16:9', '9:16']) {
        const t = input.targets[fmtKey];
        if (t && typeof t.html === 'string' && t.html.trim()) {
          const meta = inferMetaFromHtml(t.html, fmtKey);
          targets[fmtKey] = {
            format: fmtKey,
            width: Number(t.width) || FORMATS[fmtKey].width,
            height: Number(t.height) || FORMATS[fmtKey].height,
            durationSec: Number(t.durationSec) || meta.durationSec,
            html: t.html,
          };
        }
      }
    } else {
      if (typeof input.html16x9 === 'string' && input.html16x9.trim()) {
        const meta = inferMetaFromHtml(input.html16x9, '16:9');
        targets['16:9'] = {
          format: '16:9',
          width: FORMATS['16:9'].width,
          height: FORMATS['16:9'].height,
          durationSec: Number(input.durationSec) || meta.durationSec,
          html: input.html16x9,
        };
      }
      if (typeof input.html9x16 === 'string' && input.html9x16.trim()) {
        const meta = inferMetaFromHtml(input.html9x16, '9:16');
        targets['9:16'] = {
          format: '9:16',
          width: FORMATS['9:16'].width,
          height: FORMATS['9:16'].height,
          durationSec: Number(input.durationSec) || meta.durationSec,
          html: input.html9x16,
        };
      }
      if (typeof input.html === 'string' && input.html.trim()) {
        const meta = inferMetaFromHtml(input.html, input.format || options.format || '16:9');
        const fmtKey = FORMATS[input.format] ? input.format : meta.format;
        targets[fmtKey] = {
          format: fmtKey,
          width: Number(input.width) || FORMATS[fmtKey].width,
          height: Number(input.height) || FORMATS[fmtKey].height,
          durationSec: Number(input.durationSec) || meta.durationSec,
          html: input.html,
        };
      }
    }
  }

  const availableFormats = ['16:9', '9:16'].filter((f) => Boolean(targets[f]));
  if (availableFormats.length === 0) {
    throw new Error('buildVideoPreviewHtml requires at least one non-empty HTML composition');
  }

  const requestedInit = String(options.initialAspect || input?.initialAspect || '').trim();
  const initialAspect = availableFormats.includes(requestedInit) ? requestedInit : availableFormats[0];

  const prepared = {};
  for (const fmtKey of availableFormats) {
    const item = targets[fmtKey];
    prepared[fmtKey] = {
      format: fmtKey,
      width: item.width,
      height: item.height,
      durationSec: item.durationSec,
      safeZone: FORMATS[fmtKey].safeZone,
      captionZone: FORMATS[fmtKey].captionZone,
      srcdocHtml: sanitizeSceneHtmlForSrcdoc(item.html),
    };
  }

  return {
    title: title || 'Motion Preview',
    initialAspect,
    availableFormats,
    targets: prepared,
  };
}

/**
 * Builds a compact (< 450px height) CSP-safe <agent-embed> inline interactive preview widget.
 */
export function buildVideoPreviewHtml(input, options = {}) {
  const model = normalizePreviewTargets(input, options);
  const initTarget = model.targets[model.initialAspect];
  const initialSrcdocAttr = escapeSrcdoc(initTarget.srcdocHtml);
  const payloadJson = safeJsonForScript({
    initialAspect: model.initialAspect,
    availableFormats: model.availableFormats,
    targets: Object.fromEntries(
      Object.entries(model.targets).map(([k, v]) => [k, {
        format: v.format,
        width: v.width,
        height: v.height,
        durationSec: v.durationSec,
        safeZone: v.safeZone,
        captionZone: v.captionZone,
        srcdocHtml: v.srcdocHtml,
      }])
    ),
  });

  const hasBothAspects = model.availableFormats.length > 1;
  const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(model.title)}</title>
  <script src="${ALLOWED_TAILWIND_CDN}"></script>
</head>
<body class="bg-transparent text-[var(--foreground)] antialiased p-0 m-0">
  <div id="preview-shell" data-max-height="440" class="w-full py-1.5 space-y-2" style="max-height: 440px;">
    <div class="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-[var(--card-border)] text-xs">
      <div class="flex items-center gap-1.5 min-w-0">
        <button id="btn-play" type="button" class="px-2.5 py-1 rounded border border-[var(--card-border)] bg-[var(--card)] text-[var(--foreground)] hover:border-[var(--primary)] font-medium cursor-pointer">
          ▶ Play
        </button>
        <div class="inline-flex rounded border border-[var(--card-border)] bg-[var(--card)] overflow-hidden" role="group" aria-label="Playback speed">
          <button type="button" data-speed="0.5" class="speed-btn px-2 py-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer">0.5x</button>
          <button type="button" data-speed="1" class="speed-btn px-2 py-1 bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold cursor-pointer">1x</button>
          <button type="button" data-speed="2" class="speed-btn px-2 py-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer">2x</button>
        </div>
      </div>

      <div class="flex items-center gap-1.5">
        <div class="inline-flex rounded border border-[var(--card-border)] bg-[var(--card)] overflow-hidden" role="group" aria-label="Aspect ratio">
          <button type="button" id="btn-aspect-16" data-aspect="16:9" class="aspect-btn px-2 py-1 ${model.initialAspect === '16:9' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold' : 'text-[var(--muted-foreground)]'} ${!model.targets['16:9'] ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}" ${!model.targets['16:9'] ? 'disabled' : ''}>16:9</button>
          <button type="button" id="btn-aspect-9" data-aspect="9:16" class="aspect-btn px-2 py-1 ${model.initialAspect === '9:16' ? 'bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold' : 'text-[var(--muted-foreground)]'} ${!model.targets['9:16'] ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}" ${!model.targets['9:16'] ? 'disabled' : ''}>9:16</button>
        </div>
        <button id="btn-masks" type="button" aria-pressed="false" class="px-2.5 py-1 rounded border border-[var(--card-border)] bg-[var(--card)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer">
          SafeZone
        </button>
      </div>
    </div>

    <div id="stage-viewport" class="relative w-full overflow-hidden rounded-lg border border-[var(--card-border)] bg-[var(--card)] flex items-center justify-center" style="height: 344px; max-height: 344px;">
      <div id="stage-box" class="relative overflow-hidden" style="width: 320px; height: 180px;">
        <iframe id="stage-frame" title="${escapeHtml(model.title)}" sandbox="allow-scripts" srcdoc="${initialSrcdocAttr}" class="block border-0 origin-top-left pointer-events-none" style="width: ${initTarget.width}px; height: ${initTarget.height}px;"></iframe>
        <canvas id="safezone-overlay" class="absolute inset-0 w-full h-full pointer-events-none"></canvas>
      </div>
      <div id="aspect-badge" class="absolute top-2 left-2 px-2 py-0.5 rounded bg-[var(--card)] border border-[var(--card-border)] text-xs text-[var(--muted-foreground)] font-mono">
        ${escapeHtml(model.initialAspect)}${hasBothAspects ? '' : ' · single'}
      </div>
    </div>

    <div class="flex items-center gap-3 pt-0.5 text-xs">
      <input id="timeline-scrubber" type="range" min="0" max="${initTarget.durationSec}" step="0.02" value="0" aria-label="Timeline scrubber" class="flex-1 accent-[var(--primary)] cursor-pointer" />
      <span id="time-readout" class="font-mono tabular-nums text-[var(--muted-foreground)] whitespace-nowrap">0.00s / ${initTarget.durationSec.toFixed(2)}s</span>
    </div>
  </div>

  <script id="pvs-preview-model" type="application/json">${payloadJson}</script>
  <script>
    (() => {
      const CHANNEL = '${PREVIEW_CHANNEL}';
      const ALLOWED_TYPES = new Set(['SEEK', 'PLAY', 'PAUSE', 'SPEED', 'ASPECT', 'MASKS']);
      const MODEL = JSON.parse(document.getElementById('pvs-preview-model')?.textContent || '{}');

      const viewportEl = document.getElementById('stage-viewport');
      const stageBoxEl = document.getElementById('stage-box');
      const frameEl = document.getElementById('stage-frame');
      const overlayEl = document.getElementById('safezone-overlay');
      const badgeEl = document.getElementById('aspect-badge');
      const playBtn = document.getElementById('btn-play');
      const masksBtn = document.getElementById('btn-masks');
      const scrubberEl = document.getElementById('timeline-scrubber');
      const timeReadoutEl = document.getElementById('time-readout');
      const speedBtns = Array.from(document.querySelectorAll('.speed-btn'));
      const aspectBtns = Array.from(document.querySelectorAll('.aspect-btn'));

      let activeAspect = MODEL.initialAspect;
      let isPlaying = false;
      let currentSpeed = 1;
      let currentTime = 0;
      let showMasks = false;
      let aspectReloadGen = 0;
      let pendingReload = null;

      function activeSpec() {
        return MODEL.targets[activeAspect] || MODEL.targets[MODEL.availableFormats[0]];
      }

      function dispatchToFrame(type, payload = {}) {
        if (!ALLOWED_TYPES.has(type)) return;
        const msg = { channel: CHANNEL, type, ...payload };
        if (frameEl && frameEl.contentWindow) {
          try { frameEl.contentWindow.postMessage(msg, '*'); } catch {}
        }
      }

      function syncReadout() {
        const spec = activeSpec();
        const dur = Number(spec.durationSec) || 6;
        scrubberEl.max = String(dur);
        scrubberEl.value = String(Math.min(dur, currentTime));
        timeReadoutEl.textContent = currentTime.toFixed(2) + 's / ' + dur.toFixed(2) + 's';
      }

      function drawOverlay() {
        if (!overlayEl || !stageBoxEl) return;
        const boxRect = stageBoxEl.getBoundingClientRect();
        const w = Math.max(1, Math.round(boxRect.width));
        const h = Math.max(1, Math.round(boxRect.height));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        overlayEl.width = Math.round(w * dpr);
        overlayEl.height = Math.round(h * dpr);
        const ctx = overlayEl.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        if (!showMasks) return;

        const spec = activeSpec();
        const cs = getComputedStyle(document.documentElement);
        const isLight = document.documentElement.classList.contains('light');
        const primary = (cs.getPropertyValue('--primary') || '').trim() || (isLight ? '#0f766e' : '#2dd4bf');
        const accent = (cs.getPropertyValue('--accent') || '').trim() || (isLight ? '#d97706' : '#f59e0b');
        const fg = (cs.getPropertyValue('--foreground') || '').trim() || (isLight ? '#111827' : '#f8fafc');

        const sx = w / spec.width;
        const sy = h / spec.height;
        const sz = spec.safeZone;
        const cz = spec.captionZone;

        ctx.save();
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = primary;
        ctx.strokeRect(sz.xMin * sx, sz.yMin * sy, (sz.xMax - sz.xMin) * sx, (sz.yMax - sz.yMin) * sy);

        ctx.strokeStyle = accent;
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(cz.xMin * sx, cz.yMin * sy, (cz.xMax - cz.xMin) * sx, (cz.yMax - cz.yMin) * sy);

        ctx.setLineDash([]);
        ctx.font = '600 12px ui-monospace, monospace';
        ctx.fillStyle = fg;
        ctx.fillText('SAFE', sz.xMin * sx + 4, Math.max(13, sz.yMin * sy + 13));
        ctx.fillText('CAPTIONS', cz.xMin * sx + 4, Math.max(13, cz.yMin * sy + 13));
        ctx.restore();
      }

      function layoutStage() {
        if (!viewportEl || !stageBoxEl || !frameEl) return;
        const spec = activeSpec();
        const pad = 16;
        const availW = Math.max(120, viewportEl.clientWidth - pad);
        const availH = Math.max(120, viewportEl.clientHeight - pad);
        const scale = Math.min(availW / spec.width, availH / spec.height);
        const boxW = Math.max(60, Math.round(spec.width * scale));
        const boxH = Math.max(60, Math.round(spec.height * scale));
        stageBoxEl.style.width = boxW + 'px';
        stageBoxEl.style.height = boxH + 'px';
        frameEl.style.width = spec.width + 'px';
        frameEl.style.height = spec.height + 'px';
        frameEl.style.transform = 'scale(' + scale.toFixed(6) + ')';
        drawOverlay();
      }

      function syncButtons() {
        playBtn.textContent = isPlaying ? '⏸ Pause' : '▶ Play';
        masksBtn.setAttribute('aria-pressed', String(showMasks));
        masksBtn.className = showMasks
          ? 'px-2.5 py-1 rounded border border-[var(--primary)] bg-[var(--accent)] text-[var(--foreground)] font-medium cursor-pointer'
          : 'px-2.5 py-1 rounded border border-[var(--card-border)] bg-[var(--card)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer';
        speedBtns.forEach((b) => {
          const active = Number(b.getAttribute('data-speed')) === currentSpeed;
          b.className = active
            ? 'speed-btn px-2 py-1 bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold cursor-pointer'
            : 'speed-btn px-2 py-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer';
        });
        aspectBtns.forEach((b) => {
          const fmt = b.getAttribute('data-aspect');
          const supported = Boolean(MODEL.targets[fmt]);
          const active = fmt === activeAspect;
          b.className = active
            ? 'aspect-btn px-2 py-1 bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold cursor-pointer'
            : 'aspect-btn px-2 py-1 text-[var(--muted-foreground)] ' + (supported ? 'cursor-pointer' : 'opacity-40 cursor-not-allowed');
        });
        badgeEl.textContent = activeAspect + (MODEL.availableFormats.length > 1 ? '' : ' · single');
      }

      playBtn.addEventListener('click', () => {
        isPlaying = !isPlaying;
        dispatchToFrame(isPlaying ? 'PLAY' : 'PAUSE');
        syncButtons();
      });

      scrubberEl.addEventListener('input', () => {
        currentTime = Number(scrubberEl.value) || 0;
        if (pendingReload) {
          pendingReload.targetTime = currentTime;
          pendingReload.rawTargetTime = currentTime;
        }
        if (isPlaying) {
          isPlaying = false;
          dispatchToFrame('PAUSE');
          syncButtons();
        }
        dispatchToFrame('SEEK', { timeSec: currentTime });
        syncReadout();
      });

      speedBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const rate = Number(btn.getAttribute('data-speed')) || 1;
          currentSpeed = rate;
          dispatchToFrame('SPEED', { rate });
          syncButtons();
        });
      });

      frameEl.addEventListener('load', () => {
        if (!pendingReload || pendingReload.gen !== aspectReloadGen) return;
        const job = pendingReload;
        pendingReload = null;
        const spec = activeSpec();
        const resumeTime = Math.min(job.targetTime, Number(spec.durationSec) || job.targetTime);
        currentTime = resumeTime;
        dispatchToFrame('SPEED', { rate: currentSpeed });
        dispatchToFrame('SEEK', { timeSec: resumeTime });
        if (isPlaying) dispatchToFrame('PLAY');
        syncReadout();
      });

      aspectBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const next = btn.getAttribute('data-aspect');
          if (!next || !MODEL.targets[next] || next === activeAspect) return;
          const rawTime = pendingReload ? pendingReload.rawTargetTime : currentTime;
          activeAspect = next;
          dispatchToFrame('ASPECT', { aspect: next });
          const spec = activeSpec();
          const targetTime = Math.min(rawTime, Number(spec.durationSec) || rawTime);
          const gen = ++aspectReloadGen;
          pendingReload = { gen, targetTime, rawTargetTime: rawTime };
          currentTime = targetTime;
          frameEl.srcdoc = spec.srcdocHtml;
          layoutStage();
          syncReadout();
          syncButtons();
        });
      });

      masksBtn.addEventListener('click', () => {
        showMasks = !showMasks;
        dispatchToFrame('MASKS', { showMasks });
        drawOverlay();
        syncButtons();
      });

      window.addEventListener('message', (ev) => {
        const d = ev && ev.data;
        if (!d || typeof d !== 'object' || d.channel !== CHANNEL || d.type !== 'STATE') return;
        if (pendingReload) return;
        if (Number.isFinite(Number(d.timeSec))) {
          currentTime = Number(d.timeSec);
          syncReadout();
        }
      });

      window.addEventListener('themechange', drawOverlay);

      if (typeof ResizeObserver === 'function' && viewportEl) {
        new ResizeObserver(layoutStage).observe(viewportEl);
      } else {
        window.addEventListener('resize', layoutStage);
      }

      syncReadout();
      syncButtons();
      layoutStage();
    })();
  </script>
</body>
</html>`;

  return {
    ok: true,
    title: model.title,
    initialAspect: model.initialAspect,
    availableFormats: model.availableFormats,
    maxHeightPx: 440,
    html,
  };
}

function unescapeAttr(str = '') {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * Validates that generated preview HTML obeys all <agent-embed> generative_ui constraints.
 */
export function validateEmbedPreviewHtml(rawHtml = '') {
  const html = String(rawHtml || '');
  const violations = [];
  const srcdocPayloads = [];

  // Strip embedded <iframe srcdoc="..."> and <script id="pvs-preview-model"> JSON payloads
  // so inner 1920x1080 scene CSS does not pollute outer shell checks.
  const withoutSrcdoc = html.replace(/\bsrcdoc\s*=\s*"([^"]*)"/gi, (_, inner) => {
    srcdocPayloads.push(unescapeAttr(inner));
    return 'srcdoc=""';
  });
  const modelPayloads = [];
  const outerHtml = withoutSrcdoc.replace(
    /<script\b[^>]*\bid\s*=\s*["']pvs-preview-model["'][^>]*>([\s\S]*?)<\/script>/gi,
    (_, jsonText) => {
      try {
        const parsed = JSON.parse(jsonText);
        for (const t of Object.values(parsed?.targets || {})) {
          if (t && typeof t.srcdocHtml === 'string') modelPayloads.push(t.srcdocHtml);
        }
      } catch {}
      return '<script id="pvs-preview-model" type="application/json">{}</script>';
    }
  );

  // 1. External CDN allowlist (outer) + zero external scripts in srcdoc/model scenes
  const outerExtUrls = [];
  const extTagRe = /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["'](https?:\/\/[^"']+)["']/gi;
  let m;
  while ((m = extTagRe.exec(outerHtml)) !== null) {
    outerExtUrls.push(m[1]);
  }
  const disallowedOuterCdns = outerExtUrls.filter((u) => u !== ALLOWED_TAILWIND_CDN);
  if (disallowedOuterCdns.length > 0 || !outerExtUrls.includes(ALLOWED_TAILWIND_CDN)) {
    violations.push({
      ruleId: 'allowed-external-cdn-only',
      message: `Disallowed or missing Tailwind gstatic CDN. Found: ${JSON.stringify(outerExtUrls)}`,
    });
  }
  for (const payload of [...srcdocPayloads, ...modelPayloads]) {
    if (/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(payload)) {
      violations.push({
        ruleId: 'srcdoc-external-script',
        message: 'Embedded srcdoc contains an external http(s) <script src>, which CSP blocks inside <agent-embed>.',
      });
      break;
    }
  }

  // 2. Height budget <= 450px & no viewport height units in outer shell
  const forbiddenHeight = /\b(?:100vh|min-h-screen|h-screen)\b|height\s*:\s*100%/i.test(outerHtml);
  const maxHMatch = /data-max-height\s*=\s*["'](\d+)["']/i.exec(outerHtml);
  const maxHeightVal = maxHMatch ? Number(maxHMatch[1]) : NaN;
  if (forbiddenHeight || !Number.isFinite(maxHeightVal) || maxHeightVal > 450) {
    violations.push({
      ruleId: 'height-budget-and-no-viewport-units',
      message: `Outer <agent-embed> height must be <= 450px without 100vh/h-screen/height:100% (maxHeight=${maxHeightVal}).`,
    });
  }

  // 3. Flush transparent body
  const bodyMatch = /<body\b[^>]*class\s*=\s*["']([^"']+)["']/i.exec(outerHtml);
  const bodyCls = bodyMatch ? bodyMatch[1] : '';
  if (!/\bbg-transparent\b/.test(bodyCls) || !/\bp-0\b/.test(bodyCls) || !/\bm-0\b/.test(bodyCls)) {
    violations.push({
      ruleId: 'flush-transparent-body',
      message: '<body> must use flush transparent classes: bg-transparent p-0 m-0.',
    });
  }

  // 4. Host semantic tokens only (no :root fallback, no --vscode- / --app-)
  const requiredTokens = ['--card', '--card-border', '--foreground', '--muted-foreground', '--primary', '--accent'];
  const missingTokens = requiredTokens.filter((tok) => !outerHtml.includes(tok));
  const hasRootDecl = /:root\s*\{/i.test(outerHtml);
  const hasForbiddenHostTokens = /--(?:vscode|app)-/i.test(outerHtml);
  if (missingTokens.length > 0 || hasRootDecl || hasForbiddenHostTokens) {
    violations.push({
      ruleId: 'host-semantic-tokens-clean',
      message: `Token check failed (missing=${JSON.stringify(missingTokens)}, hasRootDecl=${hasRootDecl}, hasForbiddenHostTokens=${hasForbiddenHostTokens}).`,
    });
  }

  // 5. Canvas + themechange listener
  if (!/<canvas\b/i.test(outerHtml) || !/themechange/.test(outerHtml)) {
    violations.push({
      ruleId: 'canvas-themechange-sync',
      message: 'Preview must include <canvas> overlay and themechange event listener.',
    });
  }

  // 6. Sandboxed iframe srcdoc + ResizeObserver + postMessage contract
  if (!/<iframe\b[^>]*sandbox\s*=\s*["']allow-scripts["']/i.test(outerHtml) || srcdocPayloads.length === 0) {
    violations.push({
      ruleId: 'sandboxed-srcdoc-iframe',
      message: 'Preview must host scene inside <iframe sandbox="allow-scripts" srcdoc="...">.',
    });
  }
  if (!/\bResizeObserver\b/.test(outerHtml)) {
    violations.push({
      ruleId: 'resize-observer-scaling',
      message: 'Preview must use ResizeObserver to scale 16:9 / 9:16 stages cleanly.',
    });
  }
  const missingTypes = PREVIEW_POST_MESSAGE_TYPES.filter((t) => !outerHtml.includes(t));
  if (!/\bpostMessage\b/.test(outerHtml) || missingTypes.length > 0) {
    violations.push({
      ruleId: 'validated-postmessage-contract',
      message: `Missing postMessage or control types: ${JSON.stringify(missingTypes)}.`,
    });
  }

  return {
    ok: violations.length === 0,
    violations,
    checks: {
      srcdocCount: srcdocPayloads.length,
      maxHeightPx: Number.isFinite(maxHeightVal) ? maxHeightVal : null,
      outerExternalUrls: outerExtUrls,
    },
  };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
}

if (isMainEntry()) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: node build-video-preview.mjs (--input <scene.html> [--portrait <9-16.html>] | --storyboard-dir <dir>) [--out <preview.html>] [--title <title>] [--json]'
    );
    process.exit(0);
  }

  const asJson = args.includes('--json');
  const getArg = (flag) => {
    const eq = args.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : null;
  };

  const inputPath = getArg('--input');
  const portraitPath = getArg('--portrait');
  const storyboardDir = getArg('--storyboard-dir');
  const outPath = getArg('--out');
  const title = getArg('--title') || '';

  let payloadInput = {};
  if (storyboardDir) {
    const absDir = path.resolve(storyboardDir);
    const p16 = path.join(absDir, '16-9.html');
    const p9 = path.join(absDir, '9-16.html');
    payloadInput = {
      title,
      ...(fs.existsSync(p16) ? { html16x9: fs.readFileSync(p16, 'utf8') } : {}),
      ...(fs.existsSync(p9) ? { html9x16: fs.readFileSync(p9, 'utf8') } : {}),
    };
  } else if (inputPath) {
    const mainHtml = fs.readFileSync(path.resolve(inputPath), 'utf8');
    if (portraitPath && fs.existsSync(path.resolve(portraitPath))) {
      payloadInput = {
        title,
        html16x9: mainHtml,
        html9x16: fs.readFileSync(path.resolve(portraitPath), 'utf8'),
      };
    } else {
      payloadInput = { title, html: mainHtml };
    }
  } else {
    console.error('Missing --input or --storyboard-dir');
    process.exit(1);
  }

  const built = buildVideoPreviewHtml(payloadInput, { title });
  const validation = validateEmbedPreviewHtml(built.html);
  let resolvedOut = '';
  if (outPath) {
    resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, built.html, 'utf8');
  }

  const summary = {
    ok: built.ok && validation.ok,
    title: built.title,
    initialAspect: built.initialAspect,
    availableFormats: built.availableFormats,
    maxHeightPx: built.maxHeightPx,
    outPath: resolvedOut,
    validation,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`🎞️ [Video Embed Preview] formats=${built.availableFormats.join(',')} valid=${validation.ok}${resolvedOut ? ` -> ${resolvedOut}` : ''}`);
  }
  if (!summary.ok) process.exit(1);
}
