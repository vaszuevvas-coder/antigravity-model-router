/**
 * @file showcase-8m-html.mjs
 * @description Генерирует frame-deterministic 16:9 (1920x1080) композицию `docs/demo/showcase-8m-ru.html`
 *   с 4-слойным операторским ригом (`Stage -> #cameraRig -> #liveStage -> #hudOverlay`),
 *   чёткой векторной мышкой (стрелка <-> указательный палец, hover-подсветка, двойной риппл, мини-плашка клика),
 *   окном Antigravity IDE с реальным кодом Vite, живой картой WebGL2 и компактными нижними субтитрами.
 */

import { CHAPTERS_SPEC, SHOWCASE_META } from './showcase-8m-data.mjs';

function escapeHtml(s = '') {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeInlineJson(value) {
  return (JSON.stringify(value ?? null) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function highlightTsLine(raw = '') {
  const src = String(raw || '');
  const tokenRe = /(\/\/.*$|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b(?:import|from|export|type|const|let|function|async|await|return|if|else|interface)\b)/g;
  let out = '';
  let lastIdx = 0;
  for (const m of src.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      out += escapeHtml(src.slice(lastIdx, idx));
    }
    const tok = m[0];
    const cls = tok.startsWith('//')
      ? 'tok-com'
      : (tok.startsWith("'") || tok.startsWith('"') ? 'tok-str' : 'tok-kw');
    out += `<span class="${cls}">${escapeHtml(tok)}</span>`;
    lastIdx = idx + tok.length;
  }
  if (lastIdx < src.length) {
    out += escapeHtml(src.slice(lastIdx));
  }
  return out;
}

export function buildShowcaseHtml({ timeline, subtitles, manifest }) {
  const totalSec = Number(timeline?.totalDurationSec) || 0;
  const chaptersJson = safeInlineJson(Array.isArray(timeline?.chapters) ? timeline.chapters : []);
  const scenesJson = safeInlineJson(
    (Array.isArray(timeline?.scenes) ? timeline.scenes : []).map((s) => ({
      id: s.id,
      chapterIndex: s.chapterIndex,
      title: s.title,
      stageMode: s.stageMode,
      initialFrameKey: s.initialFrameKey,
      editorFile: s.editorFile || 'packages/vite/src/node/config.ts',
      startSec: s.startSec,
      endSec: s.endSec,
      durationSec: s.durationSec,
      cameraKeyframes: s.cameraKeyframes || [],
      cursorScript: s.cursorScript || [],
      callouts: (s.callouts || []).map((c) => (
        c && typeof c === 'object'
          ? { ...c, offset: { x: c.offset?.x ?? -200, y: c.offset?.y ?? 100 } }
          : c
      )),
      viewSwitches: s.viewSwitches || [],
      spotlights: s.spotlights || [],
    }))
  );
  const rectsJson = safeInlineJson(manifest?.rects || {});
  const statesJson = safeInlineJson(manifest?.states || {});
  const clipsJson = safeInlineJson(manifest?.clips || {});
  const subtitlesJson = safeInlineJson(
    (Array.isArray(subtitles) ? subtitles : []).map((c) => ({
      startMs: c.startMs,
      endMs: c.endMs,
      text: c.text,
      words: Array.isArray(c.words) ? c.words.map((w) => ({ t: w.text, s: w.startMs, e: w.endMs })) : [],
    }))
  );
  const metaJson = safeInlineJson({
    width: SHOWCASE_META.width,
    height: SHOWCASE_META.height,
    heroCockpitBox: SHOWCASE_META.heroCockpitStageRect,
    cockpitBox: SHOWCASE_META.cockpitStageRect,
    mapBox: SHOWCASE_META.mapStageRect,
    cockpitCap: SHOWCASE_META.cockpitCaptureSize,
    mapCap: SHOWCASE_META.mapCaptureSize,
  });

  const stormLinesRaw = manifest?.codeExcerpts?.['packages/vite/src/node/config.ts'] || [];
  const stormCodeRows = [...stormLinesRaw, ...stormLinesRaw, ...stormLinesRaw]
    .map((ln, idx) => `<div class="code-line"><span class="ln">${idx + 1}</span><span class="lc">${highlightTsLine(ln.text)}</span></div>`)
    .join('');

  const codeBlocksHtml = Object.entries(manifest?.codeExcerpts || {})
    .map(([fileKey, lines]) => {
      const rows = (lines || [])
        .map(
          (ln) =>
            `<div class="code-line"><span class="ln">${escapeHtml(ln?.line ?? '')}</span><span class="lc">${highlightTsLine(ln?.text)}</span></div>`
        )
        .join('');
      return `<div class="ide-code-pane" data-code-file="${escapeHtml(fileKey)}" style="display:none">${rows}</div>`;
    })
    .join('');

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>The Tunnel v${SHOWCASE_META.version} — Полный обзор на репозитории Vite (16:9)</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%; height: 100%; overflow: hidden;
      background: #05080d; color: #f1f5f9;
      font-family: system-ui, -apple-system, 'Segoe UI', Inter, Roboto, sans-serif;
      user-select: none;
    }
    body.capture-mode { width: 1920px; height: 1080px; }
    body.capture-mode .player-dock { display: none !important; }
    body.capture-mode .viewport-wrap { display: block; width: 1920px; height: 1080px; padding: 0; }

    .viewport-wrap {
      width: 100vw; height: 100vh; display: flex; flex-direction: column;
      align-items: center; justify-content: center; background: #030508;
    }
    .stage-frame {
      --accent: #14b8a6;
      --accent-hi: #2dd4bf;
      --accent-soft: rgba(20, 184, 166, 0.16);
      --accent-border: rgba(45, 212, 191, 0.42);
      position: relative; width: 1920px; height: 1080px; overflow: hidden;
      background: #030508;
      transform-origin: center center;
    }
    .studio-aurora {
      position: absolute; border-radius: 50%; pointer-events: none;
    }
    .aurora-a { left: -120px; top: -180px; width: 920px; height: 680px; background: radial-gradient(circle, rgba(20,184,166,0.22) 0%, transparent 70%); }
    .aurora-b { right: -160px; bottom: -220px; width: 980px; height: 740px; background: radial-gradient(circle, rgba(56,189,248,0.16) 0%, transparent 70%); }
    .aurora-c { left: 480px; top: 260px; width: 960px; height: 560px; background: radial-gradient(circle, var(--accent-soft) 0%, transparent 72%); opacity: 0.85; }
    .stage-grid {
      position: absolute; inset: 0; pointer-events: none; opacity: 0.55;
      background-image:
        linear-gradient(to right, rgba(255,255,255,0.022) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(255,255,255,0.022) 1px, transparent 1px);
      background-size: 72px 72px;
      mask-image: radial-gradient(ellipse at 50% 50%, #000 35%, transparent 92%);
    }
    .film-grain {
      position: absolute; inset: 0; pointer-events: none; opacity: 0.032; mix-blend-mode: overlay;
      background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 160 160' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
    }

    /* Layer 2: Virtual Camera Rig (transform-origin: 0 0) */
    .camera-rig {
      position: absolute; left: 0; top: 0; width: 1920px; height: 1080px;
      transform-origin: 0 0; will-change: transform;
    }
    /* Layer 3: Live UI Stage */
    .live-stage {
      position: absolute; inset: 0;
    }
    .scene-view {
      position: absolute; inset: 0; display: none;
    }
    .scene-view.active { display: block; }

    /* Mode A: Enlarged Antigravity IDE + Live Tunnel Cockpit (Edge-to-Edge Cinema Scale) */
    .ide-window {
      position: absolute; left: 38px; top: 68px; width: 762px; height: 943px;
      background: rgba(11, 16, 23, 0.96);
      border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 16px;
      box-shadow: 0 32px 92px rgba(0,0,0,0.72); overflow: hidden;
      display: flex; flex-direction: column;
    }
    .ide-titlebar {
      height: 46px; padding: 0 18px; display: flex; align-items: center; justify-content: space-between;
      background: #0c121b; border-bottom: 1px solid rgba(148,163,184,0.16);
      font-size: 13px; color: #cbd5e1;
    }
    .ide-dots { display: flex; gap: 7px; align-items: center; }
    .ide-dot { width: 10px; height: 10px; border-radius: 50%; background: #334155; }
    .ide-dot.r { background: #ef4444; } .ide-dot.y { background: #f59e0b; } .ide-dot.g { background: #10b981; }
    .ide-ws-pill {
      padding: 4px 12px; border-radius: 999px; background: rgba(20,184,166,0.14);
      border: 1px solid rgba(45,212,191,0.36); color: #5eead4; font: 700 12px ui-monospace, Consolas, monospace;
    }
    .ide-body { flex: 1; display: grid; grid-template-columns: 224px 1fr; min-height: 0; }
    .ide-tree {
      border-right: 1px solid rgba(148,163,184,0.14); background: #090e15;
      padding: 14px 12px; font: 500 13px ui-monospace, Consolas, monospace; color: #94a3b8;
    }
    .tree-hdr { font-size: 11px; text-transform: uppercase; letter-spacing: 0.9px; color: #64748b; margin-bottom: 10px; }
    .tree-item { padding: 5px 8px; border-radius: 6px; margin-bottom: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tree-item.folder { color: #cbd5e1; font-weight: 700; }
    .tree-item.active { background: rgba(20,184,166,0.18); color: #2dd4bf; border: 1px solid rgba(45,212,191,0.32); }
    .ide-editor { display: flex; flex-direction: column; min-width: 0; background: #0b1018; position: relative; }
    .ide-tab {
      height: 38px; display: flex; align-items: center; justify-content: space-between;
      padding: 0 14px; border-bottom: 1px solid rgba(148,163,184,0.12); background: #0e1520;
      font: 600 12.5px ui-monospace, Consolas, monospace; color: #e2e8f0;
    }
    .ide-slice-badge {
      font-size: 11px; padding: 2px 8px; border-radius: 4px;
      background: rgba(245,158,11,0.16); border: 1px solid rgba(245,158,11,0.4); color: #fcd34d;
    }
    .ide-code-wrap { position: relative; flex: 1; padding: 14px 16px; overflow: hidden; font: 500 13.5px/1.5 ui-monospace, Consolas, monospace; }
    .code-laser-bar {
      position: absolute; left: 10px; right: 10px; top: 14px; height: 82px;
      border-radius: 8px; pointer-events: none; z-index: 4;
      background: linear-gradient(90deg, rgba(20,184,166,0.18) 0%, rgba(20,184,166,0.06) 75%, transparent 100%);
      border-left: 3px solid #2dd4bf; box-shadow: 0 0 26px rgba(45,212,191,0.22);
      display: flex; align-items: flex-start; justify-content: flex-end; padding: 6px 10px;
    }
    .code-laser-bar.danger {
      background: linear-gradient(90deg, rgba(239,68,68,0.24) 0%, rgba(239,68,68,0.08) 75%, transparent 100%);
      border-left-color: #ef4444; box-shadow: 0 0 28px rgba(239,68,68,0.28);
    }
    .code-laser-tag {
      padding: 2px 9px; border-radius: 6px; font: 800 11px ui-monospace, Consolas, monospace;
      background: rgba(8,14,22,0.92); border: 1px solid rgba(45,212,191,0.55); color: #5eead4;
    }
    .code-laser-bar.danger .code-laser-tag { border-color: rgba(239,68,68,0.65); color: #fca5a5; }
    .code-line { display: flex; gap: 12px; white-space: pre; position: relative; z-index: 2; }
    .code-line .ln { width: 26px; text-align: right; color: #475569; flex: none; }
    .code-line .lc { color: #cbd5e1; overflow: hidden; text-overflow: ellipsis; }
    .tok-kw { color: #38bdf8; font-weight: 600; }
    .tok-str { color: #5eead4; }
    .tok-com { color: #64748b; font-style: italic; }
    .ide-terminal {
      height: 146px; border-top: 1px solid rgba(148,163,184,0.16); background: #070a0f;
      padding: 12px 16px; font: 500 12.5px/1.58 ui-monospace, Consolas, monospace; color: #94a3b8;
      display: flex; flex-direction: column; gap: 3px;
    }
    .term-line { opacity: 1; transform-origin: left center; }
    .term-ok { color: #34d399; } .term-accent { color: #2dd4bf; } .term-err { color: #f87171; }

    .cockpit-frame {
      position: absolute; left: 824px; top: 68px; width: 1058px; height: 943px;
      border-radius: 18px; overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-top: 1px solid rgba(255, 255, 255, 0.28);
      box-shadow: 0 42px 120px rgba(0, 0, 0, 0.88), 0 0 0 1px rgba(45, 212, 191, 0.22);
      background: #0a0d12;
      transform-origin: center center;
    }
    .hero-cockpit-frame {
      position: absolute; left: 408px; top: 48px; width: 1104px; height: 984px;
      border-radius: 22px; overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-top: 1px solid rgba(255, 255, 255, 0.32);
      box-shadow: 0 54px 140px rgba(0, 0, 0, 0.92), 0 0 80px rgba(20, 184, 166, 0.18);
      background: #0a0d12;
    }
    .win-specular {
      position: absolute; inset: 0; pointer-events: none; z-index: 6;
      background: linear-gradient(125deg, rgba(255,255,255,0.09) 0%, rgba(255,255,255,0.01) 32%, transparent 55%);
    }
    .cockpit-frame img, .hero-cockpit-frame img, .map-frame img { width: 100%; height: 100%; display: block; object-fit: fill; }

    /* Mode B: Fullscreen 3K Retina Project Map Stage (no cheap sidebar!) */
    .map-frame {
      position: absolute; left: 108px; top: 48px; width: 1704px; height: 994px;
      border-radius: 20px; overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.15);
      border-top: 1px solid rgba(255, 255, 255, 0.28);
      box-shadow: 0 50px 140px rgba(0, 0, 0, 0.90), 0 0 70px rgba(20, 184, 166, 0.16);
      background: #090c10;
    }
    .map-radar-pulse {
      position: absolute; left: 760px; top: 562px; width: 140px; height: 140px;
      border-radius: 50%; border: 2px solid rgba(45,212,191,0.72);
      box-shadow: 0 0 42px rgba(45,212,191,0.38); pointer-events: none; z-index: 4;
      transform: translate(-50%, -50%) scale(0.4); opacity: 0;
    }

    /* Cinema v3 Apple / Linear Kinetic Views */
    .cinema-center {
      position: absolute; inset: 0; display: flex; flex-direction: column;
      align-items: center; justify-content: center; text-align: center; padding: 64px;
    }
    .constellation-svg { position: absolute; inset: 0; width: 1920px; height: 1080px; pointer-events: none; }
    .cinema-eyebrow {
      font: 700 16px ui-monospace, Consolas, monospace; letter-spacing: 3.4px;
      text-transform: uppercase; color: var(--accent-hi); margin-bottom: 18px;
    }
    .mask-line { overflow: hidden; display: block; }
    .cinema-display {
      font: 900 124px/0.98 system-ui, -apple-system, 'Segoe UI', Inter, sans-serif;
      letter-spacing: -4px; color: #f8fafc; font-variant-numeric: tabular-nums;
      text-shadow: 0 24px 70px rgba(0,0,0,0.85);
    }
    .cinema-display span { color: var(--accent-hi); }
    .cinema-sub {
      margin-top: 22px; font-size: 28px; font-weight: 500; color: #94a3b8;
      letter-spacing: -0.4px; max-width: 960px;
    }
    .hero-ide-window {
      position: absolute; left: 330px; top: 102px; width: 1260px; height: 868px;
      border-radius: 20px; overflow: hidden; background: rgba(9, 13, 20, 0.96);
      border: 1px solid rgba(255,255,255,0.16); border-top: 1px solid rgba(255,255,255,0.30);
      box-shadow: 0 54px 150px rgba(0,0,0,0.92), 0 0 80px rgba(239,68,68,0.16);
      display: flex; flex-direction: column;
    }
    .storm-code-viewport { position: relative; flex: 1; padding: 24px 34px; overflow: hidden; font: 500 17px/1.62 ui-monospace, Consolas, monospace; }
    .storm-code-scroll { will-change: transform; }
    .storm-tok-pill {
      padding: 6px 16px; border-radius: 999px; font: 800 15px ui-monospace, Consolas, monospace;
      background: rgba(239,68,68,0.16); border: 1px solid rgba(239,68,68,0.55); color: #fca5a5;
      font-variant-numeric: tabular-nums;
    }
    .quota-giant-num {
      font: 900 196px/0.92 ui-monospace, Consolas, monospace; letter-spacing: -7px;
      color: #f87171; font-variant-numeric: tabular-nums;
      text-shadow: 0 0 80px rgba(239,68,68,0.45);
    }
    .plasma-track {
      width: 980px; height: 14px; border-radius: 999px; margin-top: 34px;
      background: rgba(255,255,255,0.08); overflow: hidden;
      box-shadow: inset 0 1px 4px rgba(0,0,0,0.7);
    }
    .plasma-fill {
      height: 100%; border-radius: 999px; transform-origin: left center;
      background: linear-gradient(90deg, #ef4444 0%, #f97316 55%, #fbbf24 100%);
      box-shadow: 0 0 30px rgba(239,68,68,0.75);
    }
    .portal-ring {
      position: absolute; left: 50%; top: 50%; border-radius: 50%; pointer-events: none;
      border: 1.5px solid rgba(45,212,191,0.5); transform: translate(-50%, -50%);
    }

    /* Analytic Full-Screen Modes (Full 1080p Canvas without bars/subtitles) */
    .analytic-stage {
      position: absolute; left: 108px; right: 108px; top: 82px; bottom: 82px;
      display: flex; flex-direction: column; justify-content: center; gap: 26px;
    }
    .hero-kicker {
      display: inline-flex; align-self: flex-start; padding: 7px 16px; border-radius: 999px;
      background: var(--accent-soft); border: 1px solid var(--accent-border);
      color: var(--accent-hi); font: 800 14px ui-monospace, Consolas, monospace; letter-spacing: 0.9px; text-transform: uppercase;
    }
    .hero-h1 { font-size: 56px; font-weight: 900; line-height: 1.07; letter-spacing: -1.2px; color: #f8fafc; max-width: 1220px; }
    .hero-h1 span { color: var(--accent-hi); }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; align-items: stretch; }
    .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; align-items: stretch; }
    .glass-card {
      padding: 28px 30px; border-radius: 18px;
      background: rgba(13, 19, 28, 0.92);
      border: 1px solid rgba(148, 163, 184, 0.22);
      box-shadow: 0 22px 60px rgba(0, 0, 0, 0.5);
      display: flex; flex-direction: column; gap: 14px;
    }
    .glass-card.pain { border-color: rgba(239, 68, 68, 0.45); background: rgba(24, 12, 16, 0.9); }
    .glass-card.teal { border-color: rgba(45, 212, 191, 0.45); background: rgba(10, 24, 28, 0.92); }
    .glass-card.amber { border-color: rgba(245, 158, 11, 0.45); }
    .card-num { font: 800 14px ui-monospace, Consolas, monospace; color: var(--accent-hi); letter-spacing: 0.8px; }
    .card-title { font-size: 28px; font-weight: 800; color: #f8fafc; line-height: 1.2; }
    .card-desc { font-size: 18px; line-height: 1.5; color: #cbd5e1; }
    .big-stat { font: 900 78px/1 ui-monospace, Consolas, monospace; letter-spacing: -2px; }
    .big-stat.red { color: #f87171; }
    .big-stat.teal { color: #2dd4bf; }
    .big-stat.amber { color: #fbbf24; }
    .bar-track { height: 14px; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; }
    .bar-fill { height: 100%; border-radius: 999px; transform-origin: left center; }
    .pill-list { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; }
    .mini-pill {
      padding: 6px 12px; border-radius: 8px; background: rgba(255,255,255,0.05);
      border: 1px solid rgba(148,163,184,0.22); font: 600 14px ui-monospace, Consolas, monospace; color: #e2e8f0;
    }

    /* Layer 4: Clean Cinema Overlay (NO top bar, NO cursor text badges, compact bottom subtitles) */
    .hud-overlay {
      position: absolute; inset: 0; pointer-events: none; z-index: 50;
    }
    .live-clip-video {
      position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover;
      display: none; pointer-events: none; z-index: 2;
    }
    .live-clip-video.active { display: block; }
    .outro-bg-video {
      position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover;
      opacity: 0.24; filter: blur(4px) saturate(1.25); pointer-events: none;
    }
    .outro-scrim {
      position: absolute; inset: 0; pointer-events: none;
      background: radial-gradient(circle at 50% 48%, rgba(5,9,16,0.52) 0%, rgba(3,5,8,0.92) 82%);
    }
    /* Compact Cinema Bottom Subtitles (5-7 words, obsidian glass pill, unobtrusive) */
    .cinema-sub-bar {
      position: absolute; left: 50%; bottom: 26px; transform: translateX(-50%);
      max-width: 980px; padding: 9px 22px; border-radius: 14px;
      background: linear-gradient(180deg, rgba(8, 13, 22, 0.90), rgba(5, 9, 16, 0.94));
      border: 1px solid rgba(148, 163, 184, 0.24);
      box-shadow: 0 12px 34px rgba(0, 0, 0, 0.62);
      text-align: center; opacity: 0; pointer-events: none;
      font: 600 21px/1.32 system-ui, -apple-system, 'Segoe UI', Inter, sans-serif;
      letter-spacing: -0.15px; color: #e2e8f0; white-space: normal;
    }
    .cinema-sub-word { transition: none; color: #cbd5e1; }
    .cinema-sub-word.active { color: #2dd4bf; font-weight: 700; text-shadow: 0 0 16px rgba(45, 212, 191, 0.35); }
    .cinema-sub-word.spoken { color: #f8fafc; }

    /* Cinema v4 Wave-4 Explanatory Graphics */
    .v4-svg-stage {
      width: 100%; height: 320px; border-radius: 18px;
      background: rgba(9, 14, 23, 0.82); border: 1px solid rgba(148, 163, 184, 0.18);
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.52); overflow: hidden;
    }
    .iso-scene {
      position: relative; width: 100%; height: 500px; display: flex;
      align-items: center; justify-content: center; perspective: 1400px;
    }
    .iso-plane {
      position: absolute; width: 720px; height: 176px; border-radius: 20px;
      background: linear-gradient(135deg, rgba(13, 24, 38, 0.94), rgba(8, 15, 26, 0.90));
      border: 1.5px solid rgba(45, 212, 191, 0.48);
      box-shadow: 0 24px 54px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.14);
      padding: 18px 26px; display: flex; flex-direction: column; justify-content: space-between;
    }
    .iso-plane.cpu { border-color: rgba(56, 189, 248, 0.52); }
    .iso-plane.gpu { border-color: rgba(245, 158, 11, 0.56); }
    .ba-wipe-wrap {
      position: relative; width: 100%; height: 520px; border-radius: 20px; overflow: hidden;
      border: 1px solid rgba(148, 163, 184, 0.24); box-shadow: 0 28px 75px rgba(0, 0, 0, 0.62);
      background: linear-gradient(90deg, rgba(28, 11, 16, 0.96) 0%, rgba(18, 10, 14, 0.98) 50%, rgba(9, 28, 32, 0.98) 50%, rgba(7, 15, 24, 0.98) 100%);
    }
    .ba-layer {
      position: absolute; inset: 0; padding: 36px 42px;
      display: grid; grid-template-columns: 1fr 1fr; gap: 56px; align-items: stretch;
    }
    .ba-col {
      display: flex; flex-direction: column; justify-content: space-between;
    }
    .ba-layer.before { background: linear-gradient(135deg, rgba(28, 11, 16, 0.96), rgba(14, 9, 13, 0.98)); }
    .ba-layer.after { background: linear-gradient(135deg, rgba(9, 26, 30, 0.98), rgba(7, 15, 24, 0.98)); }
    .ba-divider {
      position: absolute; top: 0; bottom: 0; width: 3px; background: #2dd4bf;
      box-shadow: 0 0 24px rgba(45, 212, 191, 0.9); z-index: 6;
    }
    .ba-divider-knob {
      position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
      width: 44px; height: 44px; border-radius: 50%; background: #0f172a;
      border: 2px solid #2dd4bf; color: #5eead4; font: 800 16px/40px ui-monospace, monospace;
      text-align: center; box-shadow: 0 0 26px rgba(45, 212, 191, 0.65);
    }
    .roi-bar-row { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
    .roi-bar-meta { display: flex; justify-content: space-between; font: 700 13px ui-monospace, monospace; color: #94a3b8; }
    .roi-bar-bg { height: 10px; border-radius: 999px; background: rgba(255, 255, 255, 0.08); overflow: hidden; }
    .roi-bar-fg { height: 100%; border-radius: 999px; transform-origin: left center; }
    .world-anchor-pin {
      position: absolute; left: 0; top: 0; width: 1px; height: 1px;
      pointer-events: none; opacity: 0; z-index: 45;
    }
    .spotlight-scrim {
      position: absolute; inset: 0; background: radial-gradient(circle at 50% 50%, rgba(3,6,11,0.22) 0%, rgba(2,5,9,0.58) 100%);
      opacity: 0; pointer-events: none;
    }
    .spotlight-card {
      position: absolute; left: 86px; top: 310px; width: 520px; padding: 30px 32px; border-radius: 20px;
      background: linear-gradient(145deg, rgba(11,18,28,0.96) 0%, rgba(7,12,20,0.96) 100%);
      border: 1.5px solid #2dd4bf; box-shadow: 0 34px 90px rgba(0,0,0,0.82), 0 0 42px rgba(45,212,191,0.18);
      opacity: 0; transform-origin: center center; overflow: hidden;
    }
    .spotlight-sheen {
      position: absolute; inset: -40%; width: 55%; pointer-events: none;
      background: linear-gradient(110deg, transparent 20%, rgba(255,255,255,0.14) 50%, transparent 80%);
      transform: translateX(-120%) skewX(-18deg);
    }
    .spot-kicker {
      font: 800 13px ui-monospace, Consolas, monospace; letter-spacing: 1.1px; text-transform: uppercase;
      color: #2dd4bf; margin-bottom: 10px;
    }
    .spot-val {
      font: 900 54px/1.05 ui-monospace, Consolas, monospace; letter-spacing: -1.8px; color: #f8fafc;
      font-variant-numeric: tabular-nums; margin-bottom: 12px; white-space: nowrap;
    }
    .spot-label { font-size: 20px; font-weight: 600; line-height: 1.38; color: #cbd5e1; }
    .cut-flash-layer {
      position: absolute; inset: 0; pointer-events: none; opacity: 0;
      background: linear-gradient(108deg, transparent 15%, rgba(45,212,191,0.22) 48%, rgba(255,255,255,0.28) 50%, transparent 78%);
    }

    /* Clean Vector Cursor + Soft Bloom Hover Ring (ZERO badge text near clicks, ZERO dotted callouts) */
    .target-hover-ring {
      position: absolute; left: 0; top: 0; border-radius: 10px; opacity: 0; z-index: 40;
      border: 1.5px solid rgba(45, 212, 191, 0.82); background: rgba(45, 212, 191, 0.10);
      box-shadow: 0 0 28px rgba(45, 212, 191, 0.45), inset 0 0 14px rgba(45, 212, 191, 0.16);
      transform-origin: center center;
    }
    .click-ripple {
      position: absolute; left: 0; top: 0; width: 54px; height: 54px; border-radius: 50%;
      border: 2px solid rgba(45, 212, 191, 0.85); background: rgba(45, 212, 191, 0.14);
      opacity: 0; z-index: 40; transform: translate(-50%, -50%) scale(0.2);
    }
    .click-ripple-outer {
      position: absolute; left: 0; top: 0; width: 74px; height: 74px; border-radius: 50%;
      border: 1.5px solid rgba(255, 255, 255, 0.55); opacity: 0; z-index: 40; transform: translate(-50%, -50%) scale(0.2);
    }
    .hud-cursor {
      position: absolute; left: 0; top: 0; width: 34px; height: 34px;
      transform-origin: 4px 3px; filter: drop-shadow(0 6px 14px rgba(0,0,0,0.85));
      opacity: 0;
    }

    /* Interactive Preview Player Controls (hidden in capture mode) */
    .player-dock {
      position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%);
      z-index: 90; display: flex; align-items: center; gap: 12px;
      padding: 8px 16px; border-radius: 999px;
      background: rgba(10, 15, 23, 0.94); border: 1px solid rgba(45, 212, 191, 0.4);
    }
    .player-dock button {
      padding: 5px 12px; border-radius: 8px; border: 1px solid rgba(148,163,184,0.3);
      background: #0f172a; color: #f8fafc; font-weight: 700; cursor: pointer;
    }
    .player-dock input[type="range"] { width: 340px; accent-color: #14b8a6; }
  </style>
</head>
<body>
  <div class="viewport-wrap">
    <div class="stage-frame" id="root" data-composition-id="${SHOWCASE_META.compositionId}" data-duration="${totalSec.toFixed(2)}">
      <div class="studio-aurora aurora-a" id="auroraA"></div>
      <div class="studio-aurora aurora-b" id="auroraB"></div>
      <div class="studio-aurora aurora-c" id="auroraC"></div>
      <div class="stage-grid"></div>
      <div class="film-grain"></div>

      <!-- Layer 2: Virtual Camera Rig -->
      <div class="camera-rig" id="cameraRig">
        <!-- Layer 3: Live UI Stage -->
        <div class="live-stage" id="liveStage">

          <!-- View 1: Paired Antigravity IDE + Retina Cockpit (with Optical DoF Rack Focus) -->
          <div class="scene-view" id="viewIdeCockpit">
            <div class="ide-window" id="ideWindowBox">
              <div class="ide-titlebar">
                <div class="ide-dots">
                  <span class="ide-dot r"></span><span class="ide-dot y"></span><span class="ide-dot g"></span>
                  <span style="margin-left:8px;font-weight:700;">Google Antigravity IDE — D:\\ag-mega-bench\\vite</span>
                </div>
                <span class="ide-ws-pill">3 018 файлов · 2 655 в RAM</span>
              </div>
              <div class="ide-body">
                <div class="ide-tree">
                  <div class="tree-hdr">Проводник · Vite</div>
                  <div class="tree-item folder">▾ packages/vite</div>
                  <div class="tree-item folder" style="padding-left:14px;">▾ src/node</div>
                  <div class="tree-item active" style="padding-left:24px;" id="ideTreeConfig">config.ts</div>
                  <div class="tree-item" style="padding-left:24px;" id="ideTreeServer">server/index.ts</div>
                  <div class="tree-item" style="padding-left:24px;" id="ideTreePlugin">plugin.ts</div>
                  <div class="tree-item" style="padding-left:24px;">utils.ts (97 вх.)</div>
                  <div class="tree-item" style="padding-left:24px;">build.ts</div>
                  <div class="tree-item folder" style="padding-left:14px;">▸ playground/ (1036)</div>
                  <div class="tree-item folder">▸ packages/create-vite</div>
                  <div class="tree-item folder">▸ docs/ (89)</div>
                </div>
                <div class="ide-editor">
                  <div class="ide-tab">
                    <span id="ideEditorFileLabel">packages/vite/src/node/config.ts</span>
                    <span class="ide-slice-badge">In-RAM slice · 1.0 мс</span>
                  </div>
                  <div class="ide-code-wrap" id="ideCodeWrap">
                    <div class="code-laser-bar" id="codeLaserBar"><span class="code-laser-tag" id="codeLaserTag">AST Slice · 1.0 мс</span></div>
                    ${codeBlocksHtml}
                  </div>
                  <div class="ide-terminal" id="ideTerminal">
                    <div class="term-line" data-term-at="0.06"><span class="term-accent">[RamEngine]</span> Прогрето <span class="term-ok">2 655 файлов</span> за 2 299 мс · Zero-Copy ON</div>
                    <div class="term-line" data-term-at="0.28"><span class="term-accent">[3D Router]</span> Breadth×Depth×Risk → <span class="term-ok">Orchestrator (Neon · Высокий)</span> (−24% квоты)</div>
                    <div class="term-line" data-term-at="0.52"><span class="term-accent">[Guard Dock]</span> 59 барьеров активны · .env защищён · <span class="term-ok">Circuit Breaker: READY</span> <span id="termBlinkCursor">▋</span></div>
                  </div>
                </div>
              </div>
              <div class="win-specular"></div>
            </div>
            <div class="cockpit-frame" id="cockpitFrameBox">
              <img id="cockpitImg" alt="The Tunnel Control Panel" />
              <video class="live-clip-video" id="cockpitVideo" muted playsinline preload="auto"></video>
              <div class="win-specular"></div>
            </div>
          </div>

          <!-- View 1B: Hero Solo 3D Retina Cockpit (Centered Command Window) -->
          <div class="scene-view" id="viewHeroCockpit">
            <div class="hero-cockpit-frame">
              <img id="heroCockpitImg" alt="The Tunnel Hero 3D Cockpit" />
              <video class="live-clip-video" id="heroCockpitVideo" muted playsinline preload="auto"></video>
              <div class="win-specular"></div>
            </div>
          </div>

          <!-- View 2: Fullscreen 3K Retina WebGL2 Project Map on Vite -->
          <div class="scene-view" id="viewProjectMap">
            <div class="map-frame">
              <img id="mapImg" alt="Interactive Project Map Vite" />
              <video class="live-clip-video" id="mapVideo" muted playsinline preload="auto"></video>
              <div class="map-radar-pulse" id="mapRadarPulseA"></div>
              <div class="map-radar-pulse" id="mapRadarPulseB"></div>
              <div class="win-specular"></div>
            </div>
          </div>

          <!-- Cinema v3 View A: Cold Open Constellation (s01 opener) -->
          <div class="scene-view" id="viewColdOpen">
            <svg class="constellation-svg" id="constellationSvg" viewBox="0 0 1920 1080"></svg>
            <div class="cinema-center">
              <div class="cinema-eyebrow" id="coldEyebrow">КРУПНЫЙ РЕПОЗИТОРИЙ</div>
              <span class="mask-line"><div class="cinema-display" id="coldHeadline"><span>3 000</span> ФАЙЛОВ</div></span>
              <div class="cinema-sub" id="coldSub">Один запрос к ИИ — и модель тонет в зависимостях</div>
            </div>
          </div>

          <!-- Cinema v3 View B: Hero Solo 3D IDE Storm (s01 fast code read) -->
          <div class="scene-view" id="viewHeroIdeStorm">
            <div class="hero-ide-window">
              <div class="ide-titlebar">
                <div class="ide-dots">
                  <span class="ide-dot r"></span><span class="ide-dot y"></span><span class="ide-dot g"></span>
                  <span style="margin-left:10px;font-weight:700;">packages/vite/src/node/config.ts — слепое чтение целиком</span>
                </div>
                <span class="storm-tok-pill" id="stormTokPill">+14 200 токенов</span>
              </div>
              <div class="storm-code-viewport">
                <div class="code-laser-bar danger" id="stormLaserBar" style="height:110px;"><span class="code-laser-tag">FULL FILE SCAN · NO SLICE</span></div>
                <div class="storm-code-scroll" id="stormCodeScroll">${stormCodeRows}</div>
              </div>
              <div class="win-specular"></div>
            </div>
          </div>

          <!-- Cinema v3 View C: Minimalist Quota Crash (s01 Apple plasma drop) -->
          <div class="scene-view" id="viewQuotaCrash">
            <div class="cinema-center">
              <div class="cinema-eyebrow" style="color:#f87171;">НЕДЕЛЬНЫЙ ЛИМИТ МОДЕЛИ</div>
              <div class="quota-giant-num" id="quotaCrashVal">100%</div>
              <div class="plasma-track"><div class="plasma-fill" id="quotaCrashBar" style="transform:scaleX(1);"></div></div>
              <div class="cinema-sub">Сгорает за один час работы без карты связей</div>
            </div>
          </div>

          <!-- Cinema v3 View D: Portal Riser Transition (s01 -> s02 bridge) -->
          <div class="scene-view" id="viewPortalRiser">
            <div class="portal-ring" id="portalRingA" style="width:420px;height:420px;"></div>
            <div class="portal-ring" id="portalRingB" style="width:760px;height:760px;"></div>
            <div class="cinema-center">
              <div class="cinema-eyebrow">РЕШЕНИЕ · THE TUNNEL</div>
              <span class="mask-line"><div class="cinema-display" id="portalHeadline">ТОЧНЫЙ <span>КОНТЕКСТ</span></div></span>
              <div class="cinema-sub">Срезы из памяти вместо слепого перебора</div>
            </div>
          </div>

          <!-- Cinema v3 View E: Kinetic Slate Opener (s02 Vite reveal) -->
          <div class="scene-view" id="viewKineticSlate">
            <div class="cinema-center">
              <div class="cinema-eyebrow">РЕАЛЬНЫЙ ПРОЕКТ БЕЗ МАКЕТОВ</div>
              <span class="mask-line"><div class="cinema-display" id="slateHeadline">VITE · <span id="slateCountVal">3 018</span></div></span>
              <div class="cinema-sub">Живых файлов в оперативной памяти</div>
            </div>
          </div>

          <!-- View 3: Hook & Pain (s01) -->
          <div class="scene-view" id="viewHookPain">
            <div class="analytic-stage">
              <span class="hero-kicker" style="background:rgba(239,68,68,0.16);border-color:rgba(239,68,68,0.45);color:#f87171;">Проблема больших проектов</span>
              <div class="hero-h1">Обычный запрос в репо на <span>3 000 файлов</span> сжигает недельную квоту за час</div>
              <div class="grid-2">
                <div class="glass-card pain">
                  <div class="card-num" style="color:#f87171;">ОСТАТОК КВОТЫ МОДЕЛИ</div>
                  <div class="big-stat red" id="painQuotaVal">100%</div>
                  <div class="bar-track"><div class="bar-fill" id="painQuotaBar" style="width:100%;background:linear-gradient(90deg,#ef4444,#f59e0b);"></div></div>
                  <div class="card-desc">Тяжёлая модель вслепую вычитывает гигантские файлы целиком вместо нужных функций.</div>
                </div>
                <div class="glass-card">
                  <div class="card-num" style="color:#fbbf24;">ПОСЛЕДСТВИЯ СЛЕПОЙ ПРАВКИ</div>
                  <div class="big-stat amber" id="painBrokenVal">0</div>
                  <div class="card-desc">Сломанных соседних импортов, когда агент не видит реальный радиус влияния до редактирования.</div>
                  <div class="pill-list">
                    <span class="mini-pill">config.ts · сломан</span>
                    <span class="mini-pill">server/index.ts · 46 связей</span>
                    <span class="mini-pill">plugin.ts · регрессия</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- View 4: 3D Task Tensor + Animated 3D Axis Routing Pipeline SVG (s08) -->
          <div class="scene-view" id="viewTensor3d">
            <div class="analytic-stage" style="gap:20px;">
              <span class="hero-kicker">3D-Тензор маршрутизации · Breadth × Depth × Risk</span>
              <div class="hero-h1" style="font-size:48px;">Роутер сам подбирает <span>точную мощность</span> под задачу</div>
              <svg class="v4-svg-stage" id="tensorPipelineSvg" viewBox="0 0 1704 280" style="height:260px;"></svg>
              <div class="grid-3">
                <div class="glass-card" style="padding:20px 24px;">
                  <div class="card-num">01 · S / M РУТИНА (1–3 ФАЙЛА)</div>
                  <div class="card-title" style="color:#5eead4;font-size:24px;">Hydrogen · Средний</div>
                  <div class="card-desc" style="font-size:16px;">Молниеносные точечные правки без траты тяжёлой квоты.</div>
                </div>
                <div class="glass-card teal" style="padding:20px 24px;">
                  <div class="card-num">02 · L МНОГОФАЙЛОВАЯ</div>
                  <div class="card-title" style="color:#2dd4bf;font-size:24px;">Orchestrator (Neon)</div>
                  <div class="card-desc" style="font-size:16px;">План в Neon + правки в Hydrogen: −24% квоты, Auto-Spec и Grill-Me.</div>
                </div>
                <div class="glass-card amber" style="padding:20px 24px;">
                  <div class="card-num">03 · XL / КРИТИЧЕСКИЙ BLAST</div>
                  <div class="card-title" style="color:#fbbf24;font-size:24px;">Carbon + Swarm</div>
                  <div class="card-desc" style="font-size:16px;">Изолированные Git-песочницы (workspace: share) и @verifier.</div>
                </div>
              </div>
            </div>
          </div>

          <!-- Cinema v4 View F: AST Slice Extraction vs Full-File Bloat (s14) -->
          <div class="scene-view" id="viewAstSlice">
            <div class="analytic-stage" style="gap:22px;">
              <span class="hero-kicker">In-RAM MCP · Zero-Copy AST Slice</span>
              <div class="hero-h1" style="font-size:50px;">Вместо <span>3 000 строк</span> — точное ядро функции за <span>1.0 мс</span></div>
              <svg class="v4-svg-stage" id="astSliceSvg" viewBox="0 0 1704 420" style="height:420px;"></svg>
            </div>
          </div>

          <!-- Cinema v4 View G: Isometric Hardware Stack RAM -> CPU -> GPU (s15/s16) -->
          <div class="scene-view" id="viewIsoStack">
            <div class="analytic-stage" style="gap:18px;">
              <span class="hero-kicker">Локальный 3-слойный сопроцессор · 0 облачных токенов</span>
              <div class="hero-h1" style="font-size:48px;">RAM 32 ГБ → CPU 28 потоков → <span>GPU Ollama 16 ГБ</span></div>
              <div class="iso-scene" id="isoStackScene">
                <div class="iso-plane gpu" id="isoPlaneGpu">
                  <div class="card-num" style="color:#fbbf24;">СЛОЙ 3 · ОПЦИОНАЛЬНЫЙ GPU OLLAMA (qwen3.5:9b + embed:4b)</div>
                  <div class="card-title">Смысловой поиск и локальный дистиллят логов · 0 токенов</div>
                  <div class="pill-list"><span class="mini-pill">gpu_semantic_search</span><span class="mini-pill">gpu_distill</span><span class="mini-pill">Int8 / 16 ГБ VRAM</span></div>
                </div>
                <div class="iso-plane cpu" id="isoPlaneCpu">
                  <div class="card-num" style="color:#38bdf8;">СЛОЙ 2 · МНОГОПОТОЧНЫЙ CPU WORKER POOL (28 ПОТОКОВ)</div>
                  <div class="card-title">Триграммный индекс, BM25F + RRF реранкер и сжатие шума</div>
                  <div class="pill-list"><span class="mini-pill">0 VRAM</span><span class="mini-pill">&lt;15 мс реранк</span><span class="mini-pill">−60% шума</span></div>
                </div>
                <div class="iso-plane ram" id="isoPlaneRam">
                  <div class="card-num">СЛОЙ 1 · IN-RAM ZERO-COPY BUFFER (2 655 ФАЙЛОВ VITE)</div>
                  <div class="card-title">Мгновенный AST-срез из оперативной памяти за 1.0 мс</div>
                  <div class="pill-list"><span class="mini-pill">ram_slice</span><span class="mini-pill">ram_context_pack</span><span class="mini-pill">2.3 с прогрев</span></div>
                </div>
              </div>
            </div>
          </div>

          <!-- Cinema v4 View H: Time-Machine Branch Rewind (s18) -->
          <div class="scene-view" id="viewTimeMachine">
            <div class="analytic-stage" style="gap:22px;">
              <span class="hero-kicker">Time-Machine + Shadow Worktree + Circuit Breaker</span>
              <div class="hero-h1" style="font-size:50px;">Мгновенный откат любого хода за <span>1 секунду</span></div>
              <svg class="v4-svg-stage" id="timeMachineSvg" viewBox="0 0 1704 420" style="height:420px;"></svg>
            </div>
          </div>

          <!-- View 5: Audience Cards (s20) -->
          <div class="scene-view" id="viewAudience">
            <div class="analytic-stage">
              <span class="hero-kicker">Кому подойдёт The Tunnel</span>
              <div class="hero-h1">Три сценария, где расширение <span>окупается с первого часа</span></div>
              <div class="grid-3">
                <div class="glass-card teal">
                  <div class="card-num">СОЛО-РАЗРАБОТЧИКИ · PRO</div>
                  <div class="card-title">Максимум задач на лимите</div>
                  <div class="card-desc">Срезы из RAM, умный роутинг и локальный реранкер берегут дневную и недельную квоту в 1.5–2 раза.</div>
                </div>
                <div class="glass-card">
                  <div class="card-num">КРУПНЫЕ РЕПОЗИТОРИИ</div>
                  <div class="card-title">От 500 до 25 000 узлов</div>
                  <div class="card-desc">Мгновенная карта зависимостей, поиск циклов Tarjan SCC и волна Blast &amp; Diff спасают от регрессий.</div>
                </div>
                <div class="glass-card amber">
                  <div class="card-num">КОМАНДЫ · ULTRA &amp; SWARM</div>
                  <div class="card-title">Параллельная работа</div>
                  <div class="card-desc">Изолированные Git-песочницы, строгие контракты GATES.md и авто-переключение моделей при квоте.</div>
                </div>
              </div>
            </div>
          </div>

          <!-- View 6: Benefits Matrix + Data Chart Morph ROI Bars (s21) -->
          <div class="scene-view" id="viewBenefits">
            <div class="analytic-stage">
              <span class="hero-kicker">Инженерные плюсы под капотом</span>
              <div class="hero-h1">Лёгкий, приватный и <span>без внешних зависимостей</span></div>
              <div class="grid-3">
                <div class="glass-card teal">
                  <div class="card-num">АРХИТЕКТУРА</div>
                  <div class="big-stat teal" id="benStatZero">0</div>
                  <div class="card-desc">Сторонних npm-зависимостей. Чистый Node.js &gt;=22 ESM — ставится мгновенно и не конфликтует ни с чем.</div>
                  <div class="roi-bar-row">
                    <div class="roi-bar-meta"><span>Внешние пакеты</span><span style="color:#2dd4bf;">0 KB</span></div>
                    <div class="roi-bar-bg"><div class="roi-bar-fg" id="roiBarZero" style="background:#2dd4bf;transform:scaleX(0.06);"></div></div>
                  </div>
                </div>
                <div class="glass-card">
                  <div class="card-num">ПРИВАТНОСТЬ</div>
                  <div class="big-stat" id="benStatLocal" style="color:#38bdf8;">100%</div>
                  <div class="card-desc">Локальная работа строго на 127.0.0.1. Фаервол блокирует чтение .env, токенов и приватных ключей.</div>
                  <div class="roi-bar-row">
                    <div class="roi-bar-meta"><span>Локальный контур</span><span style="color:#38bdf8;">127.0.0.1</span></div>
                    <div class="roi-bar-bg"><div class="roi-bar-fg" id="roiBarLocal" style="background:#38bdf8;transform:scaleX(1);"></div></div>
                  </div>
                </div>
                <div class="glass-card amber">
                  <div class="card-num">НАДЁЖНОСТЬ ЯДРА</div>
                  <div class="big-stat amber" id="benStatTests">82</div>
                  <div class="card-desc">Независимых тестовых набора, 59 активных защитных контуров и мгновенная двуязычность RU / EN.</div>
                  <div class="roi-bar-row">
                    <div class="roi-bar-meta"><span>Покрытие тестами</span><span style="color:#fbbf24;">82 suites · 59 guards</span></div>
                    <div class="roi-bar-bg"><div class="roi-bar-fg" id="roiBarTests" style="background:#fbbf24;transform:scaleX(0.95);"></div></div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- View 7: Interactive Clip-Path Split-Screen Before / After Wipe (s22) -->
          <div class="scene-view" id="viewBeforeAfter">
            <div class="analytic-stage" style="gap:20px;">
              <span class="hero-kicker">Итоговая разница на проекте Vite</span>
              <div class="hero-h1" style="font-size:50px;">Один и тот же рабочий цикл: <span>До и После</span></div>
              <div class="ba-wipe-wrap">
                <div class="ba-layer before">
                  <div class="ba-col">
                    <div>
                      <div class="card-num" style="color:#f87171;">ДО THE TUNNEL · СЛЕПОЙ ПЕРЕБОР</div>
                      <div class="card-title" style="font-size:30px;margin-top:8px;">Чтение целиком и слив квоты</div>
                      <div class="card-desc" style="margin-top:16px;font-size:19px;line-height:1.68;">
                        • Тяжёлая модель грузит файлы по 3 000 строк целиком<br/>
                        • Нет видимости 23 циклов и 66 связей config.ts<br/>
                        • Случайная поломка соседних импортов при правке<br/>
                        • Недельная квота сгорает за один час работы
                      </div>
                    </div>
                    <div class="pill-list">
                      <span class="mini-pill" style="border-color:rgba(239,68,68,0.5);color:#fca5a5;">~14 200 токенов / шаг</span>
                      <span class="mini-pill" style="border-color:rgba(239,68,68,0.5);color:#fca5a5;">Риск регрессий: высокий</span>
                    </div>
                  </div>
                  <div class="ba-col" style="opacity:0.28;">
                    <div>
                      <div class="card-num" style="color:#94a3b8;">ПОСЛЕ THE TUNNEL · ОЖИДАНИЕ</div>
                      <div class="card-title" style="font-size:30px;margin-top:8px;color:#64748b;">Точечные срезы и карта связей</div>
                    </div>
                  </div>
                </div>
                <div class="ba-layer after" id="baAfterLayer">
                  <div class="ba-col" style="opacity:0.42;">
                    <div>
                      <div class="card-num" style="color:#f87171;">ДО THE TUNNEL · БЫЛО</div>
                      <div class="card-title" style="font-size:30px;margin-top:8px;">Чтение целиком и слив квоты</div>
                      <div class="card-desc" style="margin-top:16px;font-size:19px;line-height:1.68;">
                        • Тяжёлая модель грузит файлы по 3 000 строк целиком<br/>
                        • Нет видимости 23 циклов и 66 связей config.ts<br/>
                        • Случайная поломка соседних импортов при правке<br/>
                        • Недельная квота сгорает за один час работы
                      </div>
                    </div>
                    <div class="pill-list">
                      <span class="mini-pill" style="border-color:rgba(239,68,68,0.45);color:#fca5a5;">~14 200 токенов / шаг</span>
                    </div>
                  </div>
                  <div class="ba-col">
                    <div>
                      <div class="card-num">ПОСЛЕ THE TUNNEL v${SHOWCASE_META.version}</div>
                      <div class="card-title" style="font-size:30px;margin-top:8px;color:#5eead4;">Точечные срезы 1.0 мс и карта связей</div>
                      <div class="card-desc" style="margin-top:16px;font-size:19px;line-height:1.68;">
                        • Срез нужной функции из In-RAM за 1.0 мс (Zero-Copy)<br/>
                        • Экономия −24..35% облачных токенов на рутине<br/>
                        • Видимая волна Blast &amp; Diff на 1–3 хопа до правки<br/>
                        • Time-Machine откат за 1 сек и 59 защитных барьеров
                      </div>
                    </div>
                    <div class="pill-list">
                      <span class="mini-pill" style="border-color:rgba(45,212,191,0.55);color:#5eead4;">−24..35% облачных токенов</span>
                      <span class="mini-pill" style="border-color:rgba(45,212,191,0.55);color:#5eead4;">59 барьеров · 0 npm deps</span>
                    </div>
                  </div>
                </div>
                <div class="ba-divider" id="baDivider"><div class="ba-divider-knob">↔</div></div>
              </div>
            </div>
          </div>

          <!-- View 8: Outro Finale with Ambient Live WebGL2 Video Backdrop (s24) -->
          <div class="scene-view" id="viewOutro">
            <video class="outro-bg-video" id="outroBgVideo" muted playsinline preload="auto"></video>
            <div class="outro-scrim"></div>
            <div class="analytic-stage" style="align-items:center;text-align:center;z-index:3;">
              <span class="hero-kicker">The Tunnel v${SHOWCASE_META.version} · Open Source</span>
              <div class="hero-h1" style="max-width:1180px;">Открой свой большой проект и <span>почувствуй разницу</span></div>
              <div class="glass-card teal" style="max-width:940px;width:100%;align-items:center;">
                <div class="card-title">Установка за 30 секунд (Windows · macOS · Linux)</div>
                <div class="mini-pill" id="outroTypedCmd" style="font-size:18px;padding:10px 20px;color:#5eead4;border-color:rgba(45,212,191,0.55);background:rgba(5,12,20,0.88);">git clone https://github.com/vaszuevvas-coder/antigravity-model-router &amp;&amp; node install.js</div>
                <div class="pill-list" style="justify-content:center;">
                  <span class="mini-pill" style="color:#5eead4;border-color:rgba(45,212,191,0.45);">The-Tunnel-v${SHOWCASE_META.version}-Setup.exe</span>
                  <span class="mini-pill">0 npm deps · Node.js &gt;=22</span>
                  <span class="mini-pill">RU / EN · Local 127.0.0.1</span>
                </div>
              </div>
            </div>
          </div>

          <!-- World-Space Markers INSIDE #liveStage -> 0.00 px outline drift under 3D tilt & pullbacks -->
          <div class="world-anchor-pin" id="cursorAnchorPin"></div>
          <div class="target-hover-ring" id="hoverRing"></div>
          <div class="click-ripple" id="clickRipple"></div>
          <div class="click-ripple-outer" id="clickRippleOuter"></div>

        </div>
      </div>

      <!-- Layer 4: Clean Cinema Overlay (Crisp 1.0x Cursor + 3D Spotlights + Compact Lower Subtitles) -->
      <div class="hud-overlay">
        <div class="spotlight-scrim" id="spotlightScrim"></div>
        <div class="spotlight-card" id="spotlightCard">
          <div class="spotlight-sheen" id="spotlightSheen"></div>
          <div class="spot-kicker" id="spotKicker"></div>
          <div class="spot-val" id="spotVal"></div>
          <div class="spot-label" id="spotLabel"></div>
        </div>
        <div class="cut-flash-layer" id="cutFlashLayer"></div>
        <div class="cinema-sub-bar" id="cinemaSubBar"></div>

        <div class="hud-cursor" id="hudCursor">
          <!-- Arrow SVG -->
          <svg id="cursorArrowSvg" width="34" height="34" viewBox="0 0 28 28" fill="none">
            <path d="M5 3L22 12.5L13.6 15L10.4 23.5L5 3Z" fill="#ffffff" stroke="#0f172a" stroke-width="2.2" stroke-linejoin="round"/>
            <path d="M6.4 5.2L19.4 12.4L12.7 14.3L10.1 21L6.4 5.2Z" fill="#2dd4bf" fill-opacity="0.22"/>
          </svg>
          <!-- Pointer Hand SVG -->
          <svg id="cursorHandSvg" width="34" height="34" viewBox="0 0 28 28" fill="none" style="display:none;">
            <path d="M11 3.5a2 2 0 0 1 4 0v7.2a1.8 1.8 0 0 1 3 .4 1.8 1.8 0 0 1 2.8.8 1.8 1.8 0 0 1 2.2 1.7v4.9c0 3.7-2.7 6.5-6.4 6.5h-2.5c-2.6 0-4.9-1.4-6.3-3.6l-2.5-4a1.8 1.8 0 0 1 2.9-2.1L11 17.5V3.5z" fill="#ffffff" stroke="#0f172a" stroke-width="2" stroke-linejoin="round"/>
          </svg>
        </div>
      </div>
    </div>
  </div>

  <div class="player-dock">
    <button type="button" id="btnPlayPause">▶ Смотреть</button>
    <input type="range" id="timeScrub" min="0" max="${totalSec.toFixed(2)}" step="0.05" value="0" />
    <span id="ctlClock" style="font:700 13px ui-monospace,monospace;color:#cbd5e1;">00:00</span>
  </div>

  <script>
    (function () {
      const DURATION = ${totalSec.toFixed(3)};
      const CHAPTERS = ${chaptersJson};
      const SCENES = ${scenesJson};
      const RECTS = ${rectsJson};
      const STATES = ${statesJson};
      const CLIPS = ${clipsJson};
      const SUBTITLES = ${subtitlesJson};
      const META = ${metaJson};

      const params = new URLSearchParams(window.location.search);
      const isCapture = params.get('capture') === '1';
      if (isCapture) document.body.classList.add('capture-mode');

      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const lerp = (a, b, t) => a + (b - a) * t;
      const easeOutExpo = (u) => (u >= 1 ? 1 : 1 - Math.pow(2, -10 * u));
      const easeOutQuart = (u) => 1 - Math.pow(1 - u, 4);
      const easeOutCubic = (u) => 1 - Math.pow(1 - u, 3);
      const fmtClock = (sec) => {
        const s = Math.max(0, Math.floor(sec));
        return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
      };

      const rootEl = document.getElementById('root');
      const rigEl = document.getElementById('cameraRig');
      const auroraA = document.getElementById('auroraA');
      const auroraB = document.getElementById('auroraB');
      const ideWindowBox = document.getElementById('ideWindowBox');
      const cockpitFrameBox = document.getElementById('cockpitFrameBox');
      const cockpitImg = document.getElementById('cockpitImg');
      const heroCockpitImg = document.getElementById('heroCockpitImg');
      const mapImg = document.getElementById('mapImg');
      const cockpitVideo = document.getElementById('cockpitVideo');
      const heroCockpitVideo = document.getElementById('heroCockpitVideo');
      const mapVideo = document.getElementById('mapVideo');
      const outroBgVideo = document.getElementById('outroBgVideo');
      const cursorAnchorPin = document.getElementById('cursorAnchorPin');
      const cinemaSubBar = document.getElementById('cinemaSubBar');
      const hoverRing = document.getElementById('hoverRing');
      const hudCursor = document.getElementById('hudCursor');
      const arrowSvg = document.getElementById('cursorArrowSvg');
      const handSvg = document.getElementById('cursorHandSvg');
      const rippleIn = document.getElementById('clickRipple');
      const rippleOut = document.getElementById('clickRippleOuter');
      const spotlightScrim = document.getElementById('spotlightScrim');
      const spotlightCard = document.getElementById('spotlightCard');
      const spotlightSheen = document.getElementById('spotlightSheen');
      const spotKicker = document.getElementById('spotKicker');
      const spotVal = document.getElementById('spotVal');
      const spotLabel = document.getElementById('spotLabel');
      const cutFlashLayer = document.getElementById('cutFlashLayer');
      const codeLaserBar = document.getElementById('codeLaserBar');
      const codeLaserTag = document.getElementById('codeLaserTag');
      const mapRadarPulseA = document.getElementById('mapRadarPulseA');
      const mapRadarPulseB = document.getElementById('mapRadarPulseB');

      function isTargetRectCompatible(targetRectKey, activeMode = 'ide_cockpit') {
        if (!targetRectKey) return true;
        if (targetRectKey.startsWith('map:')) return activeMode === 'project_map';
        if (targetRectKey.startsWith('cockpit:')) return activeMode === 'ide_cockpit' || activeMode === 'hero_cockpit';
        return true;
      }

      function resolveStageRect(targetRectKey, activeMode = 'ide_cockpit') {
        if (!targetRectKey || !isTargetRectCompatible(targetRectKey, activeMode) || !RECTS[targetRectKey]) return null;
        const r = RECTS[targetRectKey];
        const isMap = targetRectKey.startsWith('map:');
        const box = isMap
          ? META.mapBox
          : (activeMode === 'hero_cockpit' ? META.heroCockpitBox : META.cockpitBox);
        const cap = isMap ? META.mapCap : META.cockpitCap;
        const sx = box.w / Math.max(1, cap.width);
        const sy = box.h / Math.max(1, cap.height);
        return {
          x: box.x + r.x * sx,
          y: box.y + r.y * sy,
          w: r.w * sx,
          h: r.h * sy,
          cx: box.x + r.cx * sx,
          cy: box.y + r.cy * sy,
        };
      }

      function resolveTargetStagePt(spec, activeMode = 'ide_cockpit') {
        if (spec.targetRect) {
          const sr = resolveStageRect(spec.targetRect, activeMode);
          if (sr) return { x: sr.cx, y: sr.cy, rect: sr };
        }
        if (spec.stagePoint) return { x: spec.stagePoint.x, y: spec.stagePoint.y, rect: null };
        if (Number.isFinite(spec.x) && Number.isFinite(spec.y)) return { x: spec.x, y: spec.y, rect: null };
        return { x: 960, y: 540, rect: null };
      }

      const FULLSCREEN_GRAPHIC_MODES = new Set([
        'tensor_3d',
        'ast_slice_viz',
        'iso_hw_stack',
        'timemachine_rewind',
        'audience_cards',
        'benefits_matrix',
        'before_after',
        'outro_finale',
      ]);

      function computeCameraTransform(scene, p, tSec, activeMode) {
        if (FULLSCREEN_GRAPHIC_MODES.has(activeMode)) {
          const gentleZoom = 1.0 + 0.032 * clamp(p, 0, 1);
          const fx = 960 + Math.sin(tSec * 1.1) * 4;
          const fy = 540 + Math.cos(tSec * 0.9) * 3;
          const tx = 960 - fx * gentleZoom;
          const ty = 540 - fy * gentleZoom;
          return {
            zoom: gentleZoom,
            tx,
            ty,
            tiltX: Math.sin(tSec * 0.65) * 1.2,
            tiltY: Math.cos(tSec * 0.55) * 1.4,
            fx,
          };
        }
        const kfs = scene.cameraKeyframes || [];
        if (kfs.length === 0) return { zoom: 1, tx: 0, ty: 0, tiltX: 0, tiltY: 0, fx: 960 };
        let k0 = kfs[0];
        let k1 = kfs[0];
        let singleHold = false;
        if (kfs.length === 1 || p <= kfs[0].atP) {
          k0 = kfs[0];
          k1 = kfs[0];
          singleHold = true;
        } else if (p >= kfs[kfs.length - 1].atP) {
          k0 = kfs[kfs.length - 1];
          k1 = kfs[kfs.length - 1];
          singleHold = true;
        } else {
          for (let i = 0; i < kfs.length - 1; i++) {
            if (p >= kfs[i].atP && p < kfs[i + 1].atP) {
              k0 = kfs[i];
              k1 = kfs[i + 1];
              break;
            }
          }
        }
        const span = Math.max(0.001, k1.atP - k0.atP);
        const dur = Math.max(2.0, scene.durationSec || 18);
        // Hold k0 across [k0.atP..transStart] and finish non-cut whip-pans at k1.atP; hard cuts snap at k1.atP
        let u = 0;
        let holdProgress = 0;
        if (singleHold) {
          u = 0;
          holdProgress = 0;
        } else if (k1.cut) {
          u = 0;
          holdProgress = clamp((p - k0.atP) / span, 0, 1);
        } else {
          const transP = Math.min(span * 0.9, 0.42 / dur);
          const transStart = k1.atP - transP;
          if (p <= transStart) {
            u = 0;
            const holdSpan = Math.max(0.001, transStart - k0.atP);
            holdProgress = clamp((p - k0.atP) / holdSpan, 0, 1);
          } else {
            const rawProgress = clamp((p - transStart) / Math.max(0.001, transP), 0, 1);
            u = easeOutExpo(rawProgress);
            holdProgress = 1 - u;
          }
        }

        const pt0 = resolveTargetStagePt(k0, activeMode);
        const pt1 = resolveTargetStagePt(k1, activeMode);
        let zoom = lerp(k0.zoom || 1, k1.zoom || 1, u);
        if (k0.cut) {
          const sinceCutSec = (p - k0.atP) * dur;
          if (sinceCutSec >= 0 && sinceCutSec < 0.16) {
            zoom *= 1 + 0.04 * (1 - clamp(sinceCutSec / 0.16, 0, 1));
          }
        }
        zoom *= 1 + 0.028 * holdProgress;
        const fx = lerp(pt0.x, pt1.x, u) + Math.sin(tSec * 1.95) * 4.5;
        const fy = lerp(pt0.y, pt1.y, u) + Math.cos(tSec * 1.45) * 3.5;
        const ax = lerp(k0.anchorX ?? 960, k1.anchorX ?? 960, u);
        const ay = lerp(k0.anchorY ?? 540, k1.anchorY ?? 540, u);
        const bankTiltY = clamp((pt1.x - pt0.x) / -140, -5.0, 5.0) * Math.sin(u * Math.PI);
        const tiltX = lerp(k0.tiltX || 0, k1.tiltX || 0, u);
        const tiltY = lerp(k0.tiltY || 0, k1.tiltY || 0, u) + bankTiltY;

        let tx = ax - fx * zoom;
        let ty = ay - fy * zoom;
        if (zoom >= 1) {
          tx = clamp(tx, META.width * (1 - zoom), 0);
          ty = clamp(ty, META.height * (1 - zoom), 0);
        } else {
          tx = (META.width * (1 - zoom)) * 0.5;
          ty = (META.height * (1 - zoom)) * 0.5;
        }
        return { zoom, tx, ty, tiltX, tiltY, fx };
      }

      function projectStagePointToHud(stageX, stageY) {
        if (!cursorAnchorPin || !rootEl) return { x: stageX, y: stageY };
        cursorAnchorPin.style.transform = 'translate3d(' + stageX.toFixed(2) + 'px,' + stageY.toFixed(2) + 'px,0)';
        const frameRect = rootEl.getBoundingClientRect();
        const pinRect = cursorAnchorPin.getBoundingClientRect();
        const scaleX = rootEl.offsetWidth / Math.max(1, frameRect.width);
        const scaleY = rootEl.offsetHeight / Math.max(1, frameRect.height);
        return {
          x: (pinRect.left - frameRect.left) * scaleX,
          y: (pinRect.top - frameRect.top) * scaleY,
        };
      }

      const pendingVideoSeeks = [];
      let asyncSeekDepth = 0;

      function seekVideoElementDirect(videoEl, desiredSec) {
        if (!videoEl || videoEl.readyState < 1 || !Number.isFinite(desiredSec)) return;
        const targetSec = Number.isFinite(videoEl.duration) && videoEl.duration > 0
          ? Math.max(0, Math.min(videoEl.duration - 0.04, desiredSec))
          : desiredSec;
        if (Math.abs((Number(videoEl.currentTime) || 0) - targetSec) > 0.05) {
          videoEl.currentTime = targetSec;
        }
      }

      function activateClipVideo(videoEl, clipKey, localSec) {
        if (!videoEl) return false;
        const clip = clipKey && CLIPS ? CLIPS[clipKey] : null;
        if (!clip || !clip.path) {
          videoEl.classList.remove('active');
          return false;
        }
        const src = (isCapture ? '/' : '../../.cache/') + 'showcase-8m-frames/' + clip.path;
        if (videoEl.getAttribute('data-clip-src') !== src) {
          videoEl.setAttribute('data-clip-src', src);
          videoEl.src = src;
          try { videoEl.load(); } catch {}
        } else if (videoEl.error) {
          videoEl.classList.remove('active');
          return false;
        }
        videoEl.classList.add('active');
        const clipDur = Math.max(0.5, Number(clip.durationSec) || 5.0);
        const clampedSec = Math.max(0, Math.min(clipDur - 0.04, localSec % clipDur));
        pendingVideoSeeks.push({ videoEl, targetSec: clampedSec });
        if (asyncSeekDepth > 0) {
          if (typeof videoEl.__cancelMetaSeek === 'function') videoEl.__cancelMetaSeek();
        } else {
          videoEl.__desiredSeekSec = clampedSec;
          if (videoEl.readyState >= 1) {
            seekVideoElementDirect(videoEl, clampedSec);
          } else if (!videoEl.__hasMetaSeekListener) {
            videoEl.__hasMetaSeekListener = true;
            const cleanupMeta = () => {
              videoEl.__hasMetaSeekListener = false;
              videoEl.__cancelMetaSeek = null;
              videoEl.removeEventListener('loadedmetadata', onMeta);
              videoEl.removeEventListener('error', cleanupMeta);
            };
            const onMeta = () => {
              cleanupMeta();
              if (asyncSeekDepth > 0 || !videoEl.classList.contains('active')) return;
              seekVideoElementDirect(videoEl, Number(videoEl.__desiredSeekSec));
            };
            videoEl.__cancelMetaSeek = cleanupMeta;
            videoEl.addEventListener('loadedmetadata', onMeta, { once: true });
            videoEl.addEventListener('error', cleanupMeta, { once: true });
          }
        }
        return true;
      }

      function hideClipVideo(videoEl) {
        if (videoEl) videoEl.classList.remove('active');
      }

      let lastSubKey = '';
      function updateCinemaSubtitle(tSec) {
        if (!cinemaSubBar) return;
        const tMs = Math.round(tSec * 1000);
        let cue = null;
        let cueEffEnd = 0;
        for (let i = 0; i < SUBTITLES.length; i++) {
          const c = SUBTITLES[i];
          const nextStart = i + 1 < SUBTITLES.length ? SUBTITLES[i + 1].startMs - 40 : Infinity;
          const effEnd = Math.max(c.startMs - 40, Math.min(c.endMs + 140, nextStart));
          if (tMs >= c.startMs - 40 && (i + 1 < SUBTITLES.length ? tMs < effEnd : tMs <= effEnd)) {
            cue = c;
            cueEffEnd = effEnd;
            break;
          }
        }
        if (!cue) {
          if (lastSubKey !== '') {
            lastSubKey = '';
            cinemaSubBar.style.opacity = '0';
          }
          return;
        }
        const fadeIn = clamp((tMs - (cue.startMs - 40)) / 120, 0, 1);
        const fadeOut = clamp((cueEffEnd - tMs) / 140, 0, 1);
        cinemaSubBar.style.opacity = Math.min(fadeIn, fadeOut).toFixed(3);
        const words = cue.words || [];
        let activeIdx = -1;
        for (let i = 0; i < words.length; i++) {
          if (tMs >= words[i].s && tMs <= words[i].e + 80) activeIdx = i;
        }
        if (activeIdx === -1 && words.length > 0 && tMs > words[words.length - 1].e + 80) {
          activeIdx = words.length;
        }
        const subKey = cue.startMs + ':' + activeIdx;
        if (subKey !== lastSubKey) {
          lastSubKey = subKey;
          if (words.length > 0) {
            cinemaSubBar.innerHTML = words
              .map((w, idx) => {
                const cls = idx === activeIdx ? 'cinema-sub-word active' : (idx < activeIdx ? 'cinema-sub-word spoken' : 'cinema-sub-word');
                return '<span class="' + cls + '">' + String(w.t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') + '</span>';
              })
              .join(' ');
          } else {
            cinemaSubBar.textContent = cue.text || '';
          }
        }
      }

      function setImgState(imgEl, stateKey) {
        if (!imgEl || !stateKey || !STATES[stateKey]) return;
        const src = (isCapture ? '/' : '../../.cache/') + 'showcase-8m-frames/' + STATES[stateKey];
        if (imgEl.getAttribute('data-state-src') !== src) {
          imgEl.setAttribute('data-state-src', src);
          imgEl.src = src;
        }
      }

      let currentTime = 0;

      function applyTime(tSec) {
        const t = clamp(Number(tSec) || 0, 0, DURATION);
        currentTime = t;

        const ctlClk = document.getElementById('ctlClock');
        if (ctlClk) ctlClk.textContent = fmtClock(t);
        const scrub = document.getElementById('timeScrub');
        if (scrub && document.activeElement !== scrub) scrub.value = t.toFixed(2);

        // Active scene & chapter
        let scene = SCENES[0];
        for (let i = 0; i < SCENES.length; i++) {
          if (t >= SCENES[i].startSec && (t < SCENES[i].endSec || i === SCENES.length - 1)) {
            scene = SCENES[i];
            break;
          }
        }
        if (!scene) return;
        const ch = CHAPTERS.find((c) => c && c.musicAct === scene.chapterIndex) || CHAPTERS[scene.chapterIndex] || CHAPTERS[0] || {};
        rootEl.style.setProperty('--accent', ch.accent || '#14b8a6');
        rootEl.style.setProperty('--accent-hi', ch.accentAlt || ch.accent || '#2dd4bf');

        const dur = Math.max(0.5, scene.durationSec || 18);
        const p = clamp((t - scene.startSec) / dur, 0, 1);

        // Resolve intra-scene viewSwitches for fast multi-cut B-roll & live video clips
        let activeMode = scene.stageMode;
        let frameStateKey = scene.initialFrameKey;
        let activeClipKey = '';
        let activeClipStartSec = 0;
        let activeClipSwitchAtP = 0;
        let activeEditorFile = scene.editorFile || 'packages/vite/src/node/config.ts';
        let activeLaserMode = 'teal';
        let activeLaserLabel = 'AST Slice · 1.0 мс';
        let recentCutDistSec = t - scene.startSec;

        let lastSwitchAtP = 0;
        const vsw = scene.viewSwitches || [];
        for (let i = 0; i < vsw.length; i++) {
          if (p >= vsw[i].atP) {
            lastSwitchAtP = vsw[i].atP;
            if (vsw[i].stageMode) activeMode = vsw[i].stageMode;
            if (vsw[i].frameKey) frameStateKey = vsw[i].frameKey;
            activeClipKey = vsw[i].liveClipKey || '';
            activeClipStartSec = Number(vsw[i].clipStartSec) || 0;
            activeClipSwitchAtP = vsw[i].atP;
            if (vsw[i].editorFile) activeEditorFile = vsw[i].editorFile;
            if (vsw[i].laserMode) activeLaserMode = vsw[i].laserMode;
            if (vsw[i].laserLabel) activeLaserLabel = vsw[i].laserLabel;
            if (vsw[i].cut) {
              const dtCut = (p - vsw[i].atP) * dur;
              if (dtCut >= 0 && dtCut < recentCutDistSec) recentCutDistSec = dtCut;
            }
          }
        }
        pendingVideoSeeks.length = 0;
        hideClipVideo(cockpitVideo);
        hideClipVideo(heroCockpitVideo);
        hideClipVideo(mapVideo);
        hideClipVideo(outroBgVideo);
        const clipLocalSec = Math.max(0, activeClipStartSec + (p - activeClipSwitchAtP) * dur);

        // Apply cursorScript state transitions ONLY if compatible with current stage & happened after viewSwitch
        const cs = scene.cursorScript || [];
        for (let i = 0; i < cs.length; i++) {
          const nk = cs[i].nextStateKey;
          if (!nk || p < cs[i].endP || cs[i].endP < lastSwitchAtP) continue;
          if (activeMode === 'project_map' && nk.startsWith('map_')) frameStateKey = nk;
          else if ((activeMode === 'ide_cockpit' || activeMode === 'hero_cockpit') && nk.startsWith('cockpit_')) frameStateKey = nk;
        }

        // Studio aurora drift
        if (auroraA) auroraA.style.transform = 'translate3d(' + (Math.sin(t * 0.45) * 65).toFixed(1) + 'px,' + (Math.cos(t * 0.35) * 40).toFixed(1) + 'px,0)';
        if (auroraB) auroraB.style.transform = 'translate3d(' + (Math.cos(t * 0.4) * 70).toFixed(1) + 'px,' + (Math.sin(t * 0.3) * 45).toFixed(1) + 'px,0)';

        const cam = computeCameraTransform(scene, p, t, activeMode);
        rigEl.style.transform =
          'perspective(1550px) translate3d(' + cam.tx.toFixed(2) + 'px,' + cam.ty.toFixed(2) + 'px,0) ' +
          'scale(' + cam.zoom.toFixed(4) + ') rotateX(' + cam.tiltX.toFixed(2) + 'deg) rotateY(' + cam.tiltY.toFixed(2) + 'deg)';

        // Short optical sheen flash on scene cuts & whip viewSwitches
        if (recentCutDistSec >= 0 && recentCutDistSec <= 0.22) {
          const cf = 1 - recentCutDistSec / 0.22;
          cutFlashLayer.style.opacity = (cf * 0.48).toFixed(3);
          cutFlashLayer.style.transform = 'translateX(' + ((1 - cf) * 440 - 180).toFixed(1) + 'px)';
        } else {
          cutFlashLayer.style.opacity = '0';
        }

        // Switch stage view
        const viewMap = {
          ide_cockpit: 'viewIdeCockpit',
          hero_cockpit: 'viewHeroCockpit',
          project_map: 'viewProjectMap',
          cold_open_constellation: 'viewColdOpen',
          hero_ide_storm: 'viewHeroIdeStorm',
          quota_crash: 'viewQuotaCrash',
          portal_riser: 'viewPortalRiser',
          kinetic_slate: 'viewKineticSlate',
          hook_pain: 'viewHookPain',
          tensor_3d: 'viewTensor3d',
          ast_slice_viz: 'viewAstSlice',
          iso_hw_stack: 'viewIsoStack',
          timemachine_rewind: 'viewTimeMachine',
          audience_cards: 'viewAudience',
          benefits_matrix: 'viewBenefits',
          before_after: 'viewBeforeAfter',
          outro_finale: 'viewOutro',
        };
        const activeViewId = viewMap[activeMode] || 'viewIdeCockpit';
        document.querySelectorAll('.scene-view').forEach((v) => v.classList.toggle('active', v.id === activeViewId));

        // 1. Cold Open Constellation (deterministic SVG network + masked typography)
        if (activeMode === 'cold_open_constellation') {
          const svgEl = document.getElementById('constellationSvg');
          const prog = clamp(p / 0.13, 0, 1);
          const reveal = easeOutExpo(clamp(prog * 1.4, 0, 1));
          const headEl = document.getElementById('coldHeadline');
          if (headEl) {
            headEl.style.transform = 'translateY(' + ((1 - reveal) * 110).toFixed(1) + 'px)';
            headEl.style.opacity = reveal.toFixed(3);
          }
          const nodes = [
            [240, 220], [520, 170], [420, 420], [210, 690], [560, 790], [880, 190],
            [1090, 210], [1420, 180], [1690, 310], [1510, 620], [1680, 820], [1280, 860],
          ];
          const edges = [[0,1],[1,2],[2,3],[3,4],[1,5],[5,6],[6,7],[7,8],[8,9],[9,10],[9,11],[4,11],[2,6],[4,7]];
          let sg = '';
          for (let ei = 0; ei < edges.length; ei++) {
            const a = nodes[edges[ei][0]];
            const b = nodes[edges[ei][1]];
            const pulse = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t * 3.8 + ei * 0.9));
            sg += '<line x1="' + a[0] + '" y1="' + a[1] + '" x2="' + b[0] + '" y2="' + b[1] + '" stroke="rgba(239,68,68,' + (pulse * 0.42 * reveal).toFixed(2) + ')" stroke-width="1.6"/>';
          }
          for (let ni = 0; ni < nodes.length; ni++) {
            const pt = nodes[ni];
            const dx = Math.sin(t * 1.2 + ni) * 12;
            const dy = Math.cos(t * 1.1 + ni * 1.3) * 10;
            const r = 4 + (ni % 3) * 2;
            sg += '<circle cx="' + (pt[0] + dx).toFixed(1) + '" cy="' + (pt[1] + dy).toFixed(1) + '" r="' + r + '" fill="#f87171" opacity="' + (0.65 * reveal).toFixed(2) + '"/>';
          }
          if (svgEl && svgEl.getAttribute('data-t') !== t.toFixed(2)) {
            svgEl.setAttribute('data-t', t.toFixed(2));
            svgEl.innerHTML = sg;
          }
        }

        // 2. Hero IDE Storm (fast scrolling code + skyrocketing token counter)
        if (activeMode === 'hero_ide_storm') {
          const localP = clamp((p - 0.13) / 0.15, 0, 1);
          const scroller = document.getElementById('stormCodeScroll');
          if (scroller) scroller.style.transform = 'translateY(-' + (localP * 680).toFixed(1) + 'px)';
          const laser = document.getElementById('stormLaserBar');
          if (laser) laser.style.transform = 'translateY(' + (120 + Math.sin(t * 4.2) * 80).toFixed(1) + 'px)';
          const pill = document.getElementById('stormTokPill');
          if (pill) {
            const toks = Math.round(14200 + localP * 104200);
            pill.textContent = '+' + String(toks).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' токенов';
          }
        }

        // 3. Minimalist Quota Crash (Apple plasma bar drop 100% -> 4%)
        if (activeMode === 'quota_crash') {
          const localP = clamp((p - 0.28) / 0.16, 0, 1);
          const drop = easeOutExpo(localP);
          const qVal = Math.max(4, Math.round(100 - 96 * drop));
          const numEl = document.getElementById('quotaCrashVal');
          const barEl = document.getElementById('quotaCrashBar');
          if (numEl) numEl.textContent = qVal + '%';
          if (barEl) barEl.style.transform = 'scaleX(' + (qVal / 100).toFixed(3) + ')';
        }

        // 4. Portal Riser (expanding rings + masked headline)
        if (activeMode === 'portal_riser') {
          const localP = clamp((p - 0.84) / 0.16, 0, 1);
          const r1 = document.getElementById('portalRingA');
          const r2 = document.getElementById('portalRingB');
          const hEl = document.getElementById('portalHeadline');
          if (r1) {
            r1.style.transform = 'translate(-50%,-50%) scale(' + (0.6 + localP * 1.9).toFixed(3) + ')';
            r1.style.opacity = (0.75 * (1 - localP * 0.4)).toFixed(3);
          }
          if (r2) {
            r2.style.transform = 'translate(-50%,-50%) scale(' + (0.5 + localP * 2.4).toFixed(3) + ')';
            r2.style.opacity = (0.55 * (1 - localP * 0.5)).toFixed(3);
          }
          if (hEl) {
            const rv = easeOutExpo(clamp(localP * 1.6, 0, 1));
            hEl.style.transform = 'translateY(' + ((1 - rv) * 90).toFixed(1) + 'px)';
            hEl.style.opacity = rv.toFixed(3);
          }
        }

        // 5. Kinetic Slate Opener (Vite 3 018 counter reveal)
        if (activeMode === 'kinetic_slate') {
          const localP = clamp(p / 0.13, 0, 1);
          const rv = easeOutExpo(clamp(localP * 1.5, 0, 1));
          const cnt = Math.round(3018 * easeOutCubic(clamp(localP * 1.25, 0, 1)));
          const slVal = document.getElementById('slateCountVal');
          const slHead = document.getElementById('slateHeadline');
          if (slVal) slVal.textContent = String(cnt).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
          if (slHead) {
            slHead.style.transform = 'translateY(' + ((1 - rv) * 95).toFixed(1) + 'px) scale(' + (0.94 + rv * 0.06).toFixed(3) + ')';
            slHead.style.opacity = rv.toFixed(3);
          }
        }

        // 6. Hero Solo 3D Cockpit (live <video> clip when available, fallback to Retina 2x PNG)
        if (activeMode === 'hero_cockpit') {
          setImgState(heroCockpitImg, frameStateKey);
          if (activeClipKey) activateClipVideo(heroCockpitVideo, activeClipKey, clipLocalSec);
        }

        // 7. Paired Antigravity IDE + Retina Cockpit WITH Optical DoF Rack-Focus
        if (activeMode === 'ide_cockpit') {
          document.getElementById('ideEditorFileLabel').textContent = activeEditorFile;
          document.querySelectorAll('.ide-code-pane').forEach((el) => {
            el.style.display = el.getAttribute('data-code-file') === activeEditorFile ? 'block' : 'none';
          });
          document.getElementById('ideTreeConfig').classList.toggle('active', activeEditorFile.endsWith('config.ts'));
          document.getElementById('ideTreeServer').classList.toggle('active', activeEditorFile.endsWith('server/index.ts'));
          document.getElementById('ideTreePlugin').classList.toggle('active', activeEditorFile.endsWith('plugin.ts'));

          const scanWave = 0.5 - 0.5 * Math.cos(t * 2.5);
          const scanTop = 14 + scanWave * 420;
          codeLaserBar.classList.toggle('danger', activeLaserMode === 'danger');
          codeLaserBar.style.transform = 'translateY(' + scanTop.toFixed(1) + 'px)';
          codeLaserTag.textContent = activeLaserLabel;

          document.querySelectorAll('#ideTerminal .term-line').forEach((tl) => {
            const atP = Number(tl.getAttribute('data-term-at')) || 0;
            const tp = easeOutQuart(clamp((p - atP) / 0.14, 0, 1));
            tl.style.opacity = tp.toFixed(3);
            tl.style.transform = 'translateX(' + ((1 - tp) * 28).toFixed(1) + 'px)';
          });
          const blinkEl = document.getElementById('termBlinkCursor');
          if (blinkEl) blinkEl.style.opacity = (Math.floor(t * 3) % 2 === 0) ? '1' : '0.15';

          // Optical DoF Rack-Focus based on camera horizontal focus
          const focusRight = cam.zoom > 1.25 && cam.fx > 830;
          const focusLeft = cam.zoom > 1.25 && cam.fx < 770;
          if (ideWindowBox) {
            ideWindowBox.style.filter = focusRight ? 'blur(2.4px) brightness(0.60)' : 'none';
            ideWindowBox.style.transform = focusRight ? 'scale(0.985)' : 'scale(1)';
          }
          if (cockpitFrameBox) {
            cockpitFrameBox.style.filter = focusLeft ? 'blur(2.4px) brightness(0.60)' : 'none';
            cockpitFrameBox.style.transform = focusLeft ? 'scale(0.985)' : 'scale(1)';
          }

          setImgState(cockpitImg, frameStateKey);
          if (activeClipKey) activateClipVideo(cockpitVideo, activeClipKey, clipLocalSec);
        }

        // 8. Fullscreen 3K Retina / Live Video WebGL2 Project Map + Radar Pulse
        if (activeMode === 'project_map') {
          setImgState(mapImg, frameStateKey);
          if (activeClipKey) activateClipVideo(mapVideo, activeClipKey, clipLocalSec);
          const rA = (t * 0.72) % 1;
          const rB = (t * 0.72 + 0.5) % 1;
          mapRadarPulseA.style.opacity = ((1 - rA) * 0.65).toFixed(3);
          mapRadarPulseA.style.transform = 'translate(-50%,-50%) scale(' + (0.35 + rA * 2.2).toFixed(2) + ')';
          mapRadarPulseB.style.opacity = ((1 - rB) * 0.65).toFixed(3);
          mapRadarPulseB.style.transform = 'translate(-50%,-50%) scale(' + (0.35 + rB * 2.2).toFixed(2) + ')';
        }

        // 9. Cinema v4 Wave-4 Animated Explanatory Motion Graphics
        if (activeMode === 'tensor_3d') {
          const svg = document.getElementById('tensorPipelineSvg');
          if (svg && svg.getAttribute('data-t') !== t.toFixed(2)) {
            svg.setAttribute('data-t', t.toFixed(2));
            const flow = (t * 0.62) % 1;
            const px1 = (180 + flow * 560).toFixed(1);
            const px2 = (740 + ((flow + 0.33) % 1) * 760).toFixed(1);
            const activeLane = Math.floor(p * 3);
            const lanes = [
              { y: 58, label: 'S / M → Hydrogen · Средний', col: '#5eead4' },
              { y: 140, label: 'L → Orchestrator (Neon · −24%)', col: '#2dd4bf' },
              { y: 222, label: 'XL / Blast → Carbon + Swarm', col: '#fbbf24' },
            ];
            let s = '<defs><linearGradient id="gFlow" x1="0" x2="1"><stop offset="0%" stop-color="#14b8a6" stop-opacity="0.2"/><stop offset="100%" stop-color="#2dd4bf" stop-opacity="0.95"/></linearGradient></defs>';
            s += '<rect x="34" y="96" width="210" height="88" rx="14" fill="rgba(20,184,166,0.14)" stroke="#2dd4bf" stroke-width="1.6"/>';
            s += '<text x="139" y="134" text-anchor="middle" fill="#f8fafc" font-size="16" font-weight="800" font-family="ui-monospace,monospace">ЗАПРОС ЗАДАЧИ</text>';
            s += '<text x="139" y="158" text-anchor="middle" fill="#94a3b8" font-size="13" font-family="ui-monospace,monospace">RAM Scout · 1 мс</text>';
            const gates = [
              { x: 350, title: 'BREADTH', sub: 'файлы / модули', col: '#38bdf8' },
              { x: 525, title: 'DEPTH', sub: 'архитектура', col: '#2dd4bf' },
              { x: 700, title: 'RISK', sub: 'blast / security', col: '#fbbf24' },
            ];
            s += '<line x1="244" y1="140" x2="860" y2="140" stroke="url(#gFlow)" stroke-width="3" stroke-dasharray="8 6"/>';
            for (const g of gates) {
              s += '<rect x="' + (g.x - 66) + '" y="86" width="132" height="108" rx="14" fill="rgba(12,20,32,0.92)" stroke="' + g.col + '" stroke-width="1.5"/>';
              s += '<text x="' + g.x + '" y="132" text-anchor="middle" fill="' + g.col + '" font-size="15" font-weight="800" font-family="ui-monospace,monospace">' + g.title + '</text>';
              s += '<text x="' + g.x + '" y="156" text-anchor="middle" fill="#cbd5e1" font-size="12" font-family="system-ui,sans-serif">' + g.sub + '</text>';
            }
            for (let li = 0; li < lanes.length; li++) {
              const ln = lanes[li];
              const hi = li === Math.min(2, activeLane);
              s += '<path d="M 860 140 C 980 140, 1020 ' + ln.y + ', 1160 ' + ln.y + '" fill="none" stroke="' + ln.col + '" stroke-width="' + (hi ? '3.4' : '1.4') + '" opacity="' + (hi ? '0.95' : '0.32') + '"/>';
              s += '<rect x="1160" y="' + (ln.y - 26) + '" width="500" height="52" rx="12" fill="' + (hi ? 'rgba(20,184,166,0.16)' : 'rgba(15,23,42,0.75)') + '" stroke="' + ln.col + '" stroke-width="' + (hi ? '2' : '1') + '" opacity="' + (hi ? '1' : '0.52') + '"/>';
              s += '<text x="1186" y="' + (ln.y + 6) + '" fill="' + (hi ? '#f8fafc' : '#94a3b8') + '" font-size="17" font-weight="800" font-family="ui-monospace,monospace">' + ln.label + '</text>';
            }
            const targetY = lanes[Math.min(2, activeLane)].y;
            s += '<circle cx="' + px1 + '" cy="140" r="7" fill="#2dd4bf"/><circle cx="' + px2 + '" cy="' + (140 + (targetY - 140) * clamp((Number(px2) - 860) / 300, 0, 1)).toFixed(1) + '" r="8" fill="#fbbf24"/>';
            svg.innerHTML = s;
          }
        }

        if (activeMode === 'ast_slice_viz') {
          const svg = document.getElementById('astSliceSvg');
          if (svg && svg.getAttribute('data-t') !== t.toFixed(2)) {
            svg.setAttribute('data-t', t.toFixed(2));
            const localP = clamp((p - 0.34) / 0.36, 0, 1);
            const extract = easeOutExpo(localP);
            let s = '';
            // Left: 3000-line file block collapsing into noise
            s += '<rect x="52" y="34" width="540" height="352" rx="16" fill="rgba(12,18,28,0.92)" stroke="rgba(148,163,184,0.28)" stroke-width="1.4"/>';
            s += '<text x="80" y="68" fill="#94a3b8" font-size="15" font-weight="700" font-family="ui-monospace,monospace">packages/vite/src/node/config.ts · 3 018 строк</text>';
            for (let i = 0; i < 16; i++) {
              const y = 92 + i * 17;
              const isCore = i >= 6 && i <= 9;
              const w = 220 + ((i * 73) % 240);
              const op = isCore ? 0.95 : (0.55 - extract * 0.42);
              const fill = isCore ? '#2dd4bf' : '#475569';
              s += '<rect x="80" y="' + y + '" width="' + w + '" height="9" rx="4" fill="' + fill + '" opacity="' + op.toFixed(2) + '"/>';
            }
            // Middle extraction beam + detached glowing 25-line function core
            const flyX = 630 + extract * 150;
            s += '<path d="M 592 212 L ' + (flyX - 10).toFixed(1) + ' 212" stroke="#2dd4bf" stroke-width="3" stroke-dasharray="10 6" opacity="' + (0.35 + extract * 0.65).toFixed(2) + '"/>';
            s += '<rect x="' + flyX.toFixed(1) + '" y="140" width="320" height="144" rx="14" fill="rgba(13,34,38,0.96)" stroke="#2dd4bf" stroke-width="2.2"/>';
            s += '<text x="' + (flyX + 22).toFixed(1) + '" y="176" fill="#5eead4" font-size="15" font-weight="800" font-family="ui-monospace,monospace">resolveConfig() · 25 строк</text>';
            s += '<text x="' + (flyX + 22).toFixed(1) + '" y="206" fill="#e2e8f0" font-size="13" font-family="ui-monospace,monospace">AST-ядро + 1-hop импорты</text>';
            s += '<text x="' + (flyX + 22).toFixed(1) + '" y="248" fill="#2dd4bf" font-size="22" font-weight="900" font-family="ui-monospace,monospace">1.0 мс · Zero-Copy</text>';
            // Right: Token savings bar
            s += '<rect x="1165" y="64" width="486" height="292" rx="16" fill="rgba(10,20,28,0.92)" stroke="rgba(45,212,191,0.42)" stroke-width="1.5"/>';
            s += '<text x="1196" y="106" fill="#94a3b8" font-size="14" font-weight="800" font-family="ui-monospace,monospace">СРАВНЕНИЕ ОБЪЁМА ПРОМПТА</text>';
            s += '<text x="1196" y="152" fill="#fca5a5" font-size="15" font-weight="700" font-family="ui-monospace,monospace">Полное чтение файла: 14 200 токенов</text>';
            s += '<rect x="1196" y="166" width="420" height="18" rx="9" fill="rgba(239,68,68,0.22)"/><rect x="1196" y="166" width="420" height="18" rx="9" fill="#ef4444"/>';
            s += '<text x="1196" y="232" fill="#5eead4" font-size="15" font-weight="700" font-family="ui-monospace,monospace">In-RAM ram_slice: 480 токенов (−96%)</text>';
            s += '<rect x="1196" y="246" width="420" height="18" rx="9" fill="rgba(45,212,191,0.16)"/><rect x="1196" y="246" width="' + (18 + extract * 32).toFixed(1) + '" height="18" rx="9" fill="#2dd4bf"/>';
            s += '<text x="1196" y="318" fill="#f8fafc" font-size="28" font-weight="900" font-family="ui-monospace,monospace">−96% мусорного контекста</text>';
            svg.innerHTML = s;
          }
        }

        if (activeMode === 'iso_hw_stack') {
          const pRam = document.getElementById('isoPlaneRam');
          const pCpu = document.getElementById('isoPlaneCpu');
          const pGpu = document.getElementById('isoPlaneGpu');
          const bob = Math.sin(t * 2.2) * 6;
          if (pRam) pRam.style.transform = 'translateY(' + (132 + bob * 0.5).toFixed(1) + 'px) rotateX(34deg) rotateZ(-10deg)';
          if (pCpu) pCpu.style.transform = 'translateY(' + (0 - bob * 0.4).toFixed(1) + 'px) rotateX(34deg) rotateZ(-10deg)';
          if (pGpu) pGpu.style.transform = 'translateY(' + (-132 + bob * 0.6).toFixed(1) + 'px) rotateX(34deg) rotateZ(-10deg)';
        }

        if (activeMode === 'timemachine_rewind') {
          const svg = document.getElementById('timeMachineSvg');
          if (svg && svg.getAttribute('data-t') !== t.toFixed(2)) {
            svg.setAttribute('data-t', t.toFixed(2));
            const localP = clamp((p - 0.26) / 0.36, 0, 1);
            const rewind = easeOutCubic(localP);
            const scrubX = 1360 - rewind * 620;
            let s = '';
            s += '<path d="M 160 220 C 360 220, 440 220, 740 220 C 960 220, 1080 220, 1480 220" fill="none" stroke="#14b8a6" stroke-width="5"/>';
            s += '<path d="M 740 220 C 860 220, 920 118, 1080 118 L 1360 118" fill="none" stroke="#ef4444" stroke-width="3.5" stroke-dasharray="10 8" opacity="' + (1 - rewind * 0.55).toFixed(2) + '"/>';
            const commits = [
              { x: 240, y: 220, tag: 'CP #101', lbl: 'База Vite · OK', col: '#10b981' },
              { x: 500, y: 220, tag: 'CP #102', lbl: 'Правка config.ts · OK', col: '#10b981' },
              { x: 740, y: 220, tag: 'CP #103', lbl: 'Точка отката · 1.0с ✓', col: '#2dd4bf' },
              { x: 1080, y: 118, tag: 'ERR #1', lbl: 'Сбой теста', col: '#f87171' },
              { x: 1360, y: 118, tag: 'STOP ×3', lbl: 'Circuit Breaker', col: '#ef4444' },
            ];
            for (const c of commits) {
              s += '<circle cx="' + c.x + '" cy="' + c.y + '" r="18" fill="#09111c" stroke="' + c.col + '" stroke-width="4"/>';
              s += '<text x="' + c.x + '" y="' + (c.y - 30) + '" text-anchor="middle" fill="' + c.col + '" font-size="14" font-weight="800" font-family="ui-monospace,monospace">' + c.tag + '</text>';
              s += '<text x="' + c.x + '" y="' + (c.y + 44) + '" text-anchor="middle" fill="#e2e8f0" font-size="15" font-weight="600" font-family="system-ui,sans-serif">' + c.lbl + '</text>';
            }
            s += '<line x1="' + scrubX.toFixed(1) + '" y1="48" x2="' + scrubX.toFixed(1) + '" y2="364" stroke="#fbbf24" stroke-width="3"/>';
            s += '<rect x="' + (scrubX - 88).toFixed(1) + '" y="36" width="176" height="34" rx="10" fill="#fbbf24"/><text x="' + scrubX.toFixed(1) + '" y="58" text-anchor="middle" fill="#0f172a" font-size="14" font-weight="900" font-family="ui-monospace,monospace">◀ ОТКАТ ' + Math.round(rewind * 100) + '%</text>';
            svg.innerHTML = s;
          }
        }

        if (activeMode === 'benefits_matrix') {
          const grow = easeOutExpo(clamp(p / 0.55, 0, 1));
          const bLocal = document.getElementById('roiBarLocal');
          const bTests = document.getElementById('roiBarTests');
          if (bLocal) bLocal.style.transform = 'scaleX(' + (0.1 + grow * 0.9).toFixed(3) + ')';
          if (bTests) bTests.style.transform = 'scaleX(' + (0.1 + grow * 0.85).toFixed(3) + ')';
        }

        if (activeMode === 'before_after') {
          const wipeP = easeOutCubic(clamp((p - 0.12) / 0.44, 0, 1));
          const dividerPct = 92 - wipeP * 42; // sweeps cleanly from 92% to 50% center split
          const afterLayer = document.getElementById('baAfterLayer');
          const divEl = document.getElementById('baDivider');
          if (afterLayer) afterLayer.style.clipPath = 'inset(0 0 0 ' + dividerPct.toFixed(2) + '%)';
          if (divEl) divEl.style.left = dividerPct.toFixed(2) + '%';
        }

        if (activeMode === 'outro_finale') {
          if (activeClipKey) activateClipVideo(outroBgVideo, activeClipKey, clipLocalSec);
          const cmdEl = document.getElementById('outroTypedCmd');
          if (cmdEl) {
            const fullCmd = 'git clone https://github.com/vaszuevvas-coder/antigravity-model-router && node install.js';
            const nChars = Math.max(12, Math.floor(easeOutCubic(clamp(p / 0.55, 0, 1)) * fullCmd.length));
            cmdEl.textContent = fullCmd.slice(0, nChars) + (nChars < fullCmd.length ? '▋' : '');
          }
        }

        // Legacy analytic views (if used in later chapters)
        if (activeMode === 'hook_pain') {
          const drain = easeOutCubic(clamp((p - 0.05) / 0.45, 0, 1));
          const qVal = Math.max(4, Math.round(100 - 96 * drain));
          const pq = document.getElementById('painQuotaVal');
          const pb = document.getElementById('painQuotaBar');
          const pbr = document.getElementById('painBrokenVal');
          if (pq) pq.textContent = qVal + '%';
          if (pb) pb.style.transform = 'scaleX(' + (qVal / 100).toFixed(3) + ')';
          if (pbr) pbr.textContent = String(Math.round(4 * clamp((p - 0.18) / 0.40, 0, 1)));
        }

        const activeViewEl = document.getElementById(activeViewId);
        if (activeViewEl && activeMode !== 'ide_cockpit' && activeMode !== 'hero_cockpit' && activeMode !== 'project_map') {
          const cards = activeViewEl.querySelectorAll('.glass-card');
          for (let ci = 0; ci < cards.length; ci++) {
            const cIn = easeOutExpo(clamp((p * dur - ci * 0.14) / 0.36, 0, 1));
            cards[ci].style.opacity = cIn.toFixed(3);
            cards[ci].style.transform = 'translateY(' + ((1 - cIn) * 32).toFixed(1) + 'px) scale(' + (0.94 + cIn * 0.06).toFixed(3) + ')';
          }
        }

        // 3D Floating Telemetry Card + Scrim (suppress on full-screen explanatory diagrams to avoid covering SVG text)
        const spots = FULLSCREEN_GRAPHIC_MODES.has(activeMode) ? [] : (scene.spotlights || []);
        let activeSpot = null;
        for (let i = 0; i < spots.length; i++) {
          if (p >= spots[i].startP && p <= spots[i].endP) {
            activeSpot = spots[i];
            break;
          }
        }
        if (activeSpot) {
          const enterP = clamp((p - activeSpot.startP) * dur / 0.26, 0, 1);
          const exitP = clamp((activeSpot.endP - p) * dur / 0.20, 0, 1);
          const env = Math.min(easeOutExpo(enterP), exitP);
          const accent = activeSpot.accent || '#2dd4bf';
          const sx = activeSpot.side === 'right' ? 1296 : (activeSpot.side === 'center' ? 700 : 88);
          const rotY = activeSpot.side === 'right' ? -7 : 7;
          spotlightScrim.style.opacity = (env * 0.78).toFixed(3);
          spotlightCard.style.opacity = env.toFixed(3);
          spotlightCard.style.left = sx + 'px';
          spotlightCard.style.borderColor = accent;
          spotlightCard.style.transform =
            'perspective(1000px) rotateY(' + rotY + 'deg) scale(' + (0.88 + env * 0.12).toFixed(3) + ') translateY(' + ((1 - env) * 24).toFixed(1) + 'px)';
          const sheenT = clamp((p - activeSpot.startP) / Math.max(0.05, activeSpot.endP - activeSpot.startP), 0, 1);
          spotlightSheen.style.transform = 'translateX(' + (-120 + sheenT * 420).toFixed(1) + '%) skewX(-18deg)';
          spotKicker.textContent = activeSpot.kicker || '';
          spotKicker.style.color = accent;
          spotVal.textContent = activeSpot.value || '';
          spotLabel.textContent = activeSpot.label || '';
        } else {
          spotlightScrim.style.opacity = '0';
          spotlightCard.style.opacity = '0';
        }

        // World-Space Zero-Drift Rig: hoverRing + clickRipple live inside #liveStage (0.00 px drift under 3D tilt/pullback),
        // and only the crisp 1.0x cursor on Layer 4 projects via #cursorAnchorPin.getBoundingClientRect()
        const isUiCursorMode = activeMode === 'ide_cockpit' || activeMode === 'hero_cockpit' || activeMode === 'project_map' || activeMode === 'hero_ide_storm';
        let curAction = null;
        let prevAction = null;
        if (cs.length > 0 && isUiCursorMode) {
          curAction = cs[0];
          for (let i = 0; i < cs.length; i++) {
            if (p >= cs[i].startP) {
              prevAction = i > 0 ? cs[i - 1] : null;
              curAction = cs[i];
            }
          }
          if (curAction.endP < lastSwitchAtP || !isTargetRectCompatible(curAction.targetRect, activeMode)) {
            curAction = null;
          } else if (prevAction && (prevAction.endP < lastSwitchAtP || !isTargetRectCompatible(prevAction.targetRect, activeMode))) {
            prevAction = null;
          }
        }
        if (curAction) {
          const fromPt = prevAction ? resolveTargetStagePt(prevAction, activeMode) : { x: 880, y: 620 };
          const toPt = resolveTargetStagePt(curAction, activeMode);
          const moveDurP = Math.min(Math.max(0.01, curAction.endP - curAction.startP), 0.34 / dur);
          const moveStartP = Math.max(curAction.startP, curAction.endP - moveDurP);
          const uMove = easeOutQuart(clamp((p - moveStartP) / Math.max(0.005, curAction.endP - moveStartP), 0, 1));
          const midX = (fromPt.x + toPt.x) * 0.5;
          const midY = (fromPt.y + toPt.y) * 0.5 + (curAction.arc || -50);
          const stX = (1 - uMove) * (1 - uMove) * fromPt.x + 2 * (1 - uMove) * uMove * midX + uMove * uMove * toPt.x;
          const stY = (1 - uMove) * (1 - uMove) * fromPt.y + 2 * (1 - uMove) * uMove * midY + uMove * uMove * toPt.y;
          const hudPt = projectStagePointToHud(stX, stY);

          const isHovering = uMove >= 0.78 && p <= curAction.endP + 0.12;
          const showHand = Boolean(curAction.pointer && isHovering);
          arrowSvg.style.display = showHand ? 'none' : 'block';
          handSvg.style.display = showHand ? 'block' : 'none';

          const dtAfterClick = (p - curAction.endP) * dur;
          const pressScale = curAction.click && dtAfterClick >= 0 && dtAfterClick <= 0.10
            ? 0.80
            : (isHovering ? 1.07 : 1.0);
          hudCursor.style.opacity = '1';
          hudCursor.style.transform = 'translate3d(' + (hudPt.x - 5).toFixed(1) + 'px,' + (hudPt.y - 3).toFixed(1) + 'px,0) scale(' + pressScale.toFixed(3) + ')';

          // World-Space highlight directly inside #liveStage (inherits exact 3D camera perspective!)
          if (toPt.rect && isHovering) {
            hoverRing.style.opacity = '1';
            hoverRing.style.transform = 'translate3d(' + (toPt.rect.x - 4).toFixed(1) + 'px,' + (toPt.rect.y - 4).toFixed(1) + 'px,0)';
            hoverRing.style.width = (toPt.rect.w + 8).toFixed(1) + 'px';
            hoverRing.style.height = (toPt.rect.h + 8).toFixed(1) + 'px';
          } else {
            hoverRing.style.opacity = '0';
          }

          // World-Space click ripples directly inside #liveStage
          if (curAction.click && dtAfterClick >= 0 && dtAfterClick <= 0.44) {
            const rp = clamp(dtAfterClick / 0.44, 0, 1);
            rippleIn.style.opacity = String((1 - rp).toFixed(3));
            rippleIn.style.transform = 'translate3d(' + toPt.x.toFixed(1) + 'px,' + toPt.y.toFixed(1) + 'px,0) translate(-50%,-50%) scale(' + (0.32 + rp * 1.55).toFixed(2) + ')';
            rippleOut.style.opacity = String(((1 - rp) * 0.72).toFixed(3));
            rippleOut.style.transform = 'translate3d(' + toPt.x.toFixed(1) + 'px,' + toPt.y.toFixed(1) + 'px,0) translate(-50%,-50%) scale(' + (0.26 + rp * 2.05).toFixed(2) + ')';
          } else {
            rippleIn.style.opacity = '0';
            rippleOut.style.opacity = '0';
          }
        } else {
          hudCursor.style.opacity = '0';
          hoverRing.style.opacity = '0';
          rippleIn.style.opacity = '0';
          rippleOut.style.opacity = '0';
        }

        updateCinemaSubtitle(t);
      }

      async function syncActiveVideosReady() {
        for (const item of pendingVideoSeeks) {
          const vid = item.videoEl;
          if (!vid || !vid.getAttribute('src')) continue;
          if (vid.error) {
            vid.classList.remove('active');
            continue;
          }
          if (vid.readyState < 2) {
            await new Promise((resolve) => {
              const timer = setTimeout(() => { cleanup(); resolve(); }, 3500);
              const done = () => { cleanup(); resolve(); };
              const cleanup = () => {
                clearTimeout(timer);
                vid.removeEventListener('loadeddata', done);
                vid.removeEventListener('canplay', done);
                vid.removeEventListener('error', done);
              };
              vid.addEventListener('loadeddata', done, { once: true });
              vid.addEventListener('canplay', done, { once: true });
              vid.addEventListener('error', done, { once: true });
            });
          }
          if (vid.error) {
            vid.classList.remove('active');
            continue;
          }
          if (Number.isFinite(vid.duration) && vid.duration > 0) {
            const target = Math.max(0, Math.min(vid.duration - 0.04, item.targetSec));
            if (Math.abs(vid.currentTime - target) > 0.015) {
              await new Promise((resolve) => {
                const timer = setTimeout(() => { cleanup(); resolve(); }, 1800);
                const done = () => { cleanup(); resolve(); };
                const cleanup = () => {
                  clearTimeout(timer);
                  vid.removeEventListener('seeked', done);
                  vid.removeEventListener('error', done);
                };
                vid.addEventListener('seeked', done, { once: true });
                vid.addEventListener('error', done, { once: true });
                try { vid.currentTime = target; } catch { done(); }
              });
            }
          }
        }
      }

      async function waitVisibleImagesReady() {
        const imgs = [cockpitImg, heroCockpitImg, mapImg].filter((im) => im && im.getAttribute('src'));
        for (const img of imgs) {
          if (!img.complete) {
            await new Promise((res) => {
              const done = () => { img.removeEventListener('load', done); img.removeEventListener('error', done); res(); };
              img.addEventListener('load', done);
              img.addEventListener('error', done);
            });
          }
          if (typeof img.decode === 'function') {
            try { await img.decode(); } catch {}
          }
        }
      }

      function fitStage() {
        if (isCapture) return;
        const sx = (window.innerWidth - 20) / 1920;
        const sy = (window.innerHeight - 80) / 1080;
        rootEl.style.transform = 'scale(' + Math.min(sx, sy, 1).toFixed(4) + ')';
      }
      window.addEventListener('resize', fitStage);
      fitStage();

      window.__timelines = window.__timelines || {};
      window.__timelines['${SHOWCASE_META.compositionId}'] = {
        duration: () => DURATION,
        seek: (t) => applyTime(t),
      };
      window.__seekAsync = async (t) => {
        asyncSeekDepth++;
        try {
          applyTime(t);
          await waitVisibleImagesReady();
          if (pendingVideoSeeks.length > 0) {
            await syncActiveVideosReady();
            await new Promise((r) => window.requestAnimationFrame(r));
          }
        } finally {
          asyncSeekDepth = Math.max(0, asyncSeekDepth - 1);
        }
      };
      if (isCapture) {
        asyncSeekDepth++;
        try {
          applyTime(0);
        } finally {
          asyncSeekDepth = Math.max(0, asyncSeekDepth - 1);
        }
      } else {
        applyTime(0);
      }

      // Interactive player mode controls
      if (!isCapture) {
        let playing = false;
        let lastTs = 0;
        function tick(ts) {
          if (!playing) return;
          if (!lastTs) lastTs = ts;
          const dt = Math.min(0.1, (ts - lastTs) / 1000);
          lastTs = ts;
          const next = currentTime + dt;
          if (next >= DURATION) {
            applyTime(DURATION);
            playing = false;
            document.getElementById('btnPlayPause').textContent = '↻ Сначала';
            return;
          }
          applyTime(next);
          window.requestAnimationFrame(tick);
        }
        document.getElementById('btnPlayPause').addEventListener('click', () => {
          if (currentTime >= DURATION - 0.1) currentTime = 0;
          playing = !playing;
          document.getElementById('btnPlayPause').textContent = playing ? '⏸ Пауза' : '▶ Смотреть';
          if (playing) { lastTs = 0; window.requestAnimationFrame(tick); }
        });
        document.getElementById('timeScrub').addEventListener('input', (e) => {
          applyTime(Number(e.target.value));
        });
        document.querySelectorAll('[data-jump]').forEach((b) => {
          b.addEventListener('click', () => applyTime(Number(b.getAttribute('data-jump'))));
        });
      }
    })();
  </script>
</body>
</html>`;
}
