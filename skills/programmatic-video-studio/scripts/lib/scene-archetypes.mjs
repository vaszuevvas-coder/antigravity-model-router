/**
 * @file scene-archetypes.mjs
 * @description Modular 4x4 scene archetypes for motion-rig-kit.mjs and director-storyboard.mjs:
 *   apple-bento-morph, editorial-doc-map, webgl-shader-stage, and hybrid-broll-overlay.
 *   All animations are 100% seek-deterministic from timeline seconds `t` (no rAF / Math.random / Date.now).
 */

export const EXTRA_ARCHETYPES = Object.freeze([
  'apple-bento-morph',
  'editorial-doc-map',
  'webgl-shader-stage',
  'hybrid-broll-overlay',
  'data-chart-morph',
  'ui-popup-stack',
  'editorial-callout-board',
]);

function escapeHtmlSafe(raw = '') {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Returns CSS for the 4 extra 2026 scene archetypes, respecting dual 16:9 / 9:16 layout budgets.
 * @param {boolean} [isPortrait=false]
 * @returns {string}
 */
export function getExtraArchetypeCss(isPortrait = false) {
  return `
    .bento-grid {
      display: grid;
      grid-template-columns: ${isPortrait ? '1fr' : '1.35fr 1fr'};
      grid-template-rows: ${isPortrait ? 'repeat(4, 1fr)' : 'repeat(2, 1fr)'};
      gap: 20px;
      flex: 1;
      z-index: 3;
    }
    .bento-cell {
      position: relative;
      border-radius: 22px;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      padding: ${isPortrait ? '22px 24px' : '26px 30px'};
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow: hidden;
      transform-origin: center center;
      will-change: transform, opacity;
    }
    .bento-cell.bento-hero {
      grid-row: ${isPortrait ? 'auto' : 'span 2'};
    }
    .film-grain {
      position: absolute;
      inset: -16px;
      pointer-events: none;
      opacity: 0.045;
      background-image: radial-gradient(rgba(255, 255, 255, 0.55) 1px, transparent 1px);
      background-size: 4px 4px;
      will-change: transform;
    }
    .doc-map-stage {
      position: relative;
      flex: 1;
      border-radius: 22px;
      border: 1px solid var(--border);
      background: var(--surface-elevated);
      overflow: hidden;
      z-index: 3;
    }
    .doc-layer {
      position: absolute;
      inset: -24px;
      pointer-events: none;
      will-change: transform;
    }
    .doc-layer-bg {
      background-image: linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
      background-size: 48px 48px;
      opacity: 0.9;
    }
    .doc-layer-mid {
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .doc-route-svg {
      width: 92%;
      height: 82%;
    }
    .doc-layer-fg {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      padding: 48px;
    }
    .doc-pin {
      position: absolute;
      left: ${isPortrait ? '74%' : '76%'};
      top: ${isPortrait ? '36%' : '34%'};
      width: 24px;
      height: 24px;
      margin: -12px 0 0 -12px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 0 10px rgba(45, 212, 191, 0.22);
      will-change: transform, opacity;
    }
    .shader-stage {
      position: relative;
      flex: 1;
      border-radius: 22px;
      overflow: hidden;
      border: 1px solid var(--border);
      z-index: 3;
    }
    .shader-canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      display: block;
    }
    .shader-hud {
      position: relative;
      z-index: 4;
      height: 100%;
      padding: 36px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      background: linear-gradient(180deg, rgba(7, 17, 26, 0.14) 0%, rgba(7, 17, 26, 0.56) 100%);
    }
    .broll-stage {
      position: relative;
      flex: 1;
      border-radius: 22px;
      overflow: hidden;
      border: 1px solid var(--border);
      background: var(--surface-elevated);
      z-index: 3;
    }
    .broll-video {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .broll-scrim {
      position: absolute;
      inset: 0;
      background: linear-gradient(135deg, rgba(7, 17, 26, 0.68) 0%, rgba(7, 17, 26, 0.22) 60%, rgba(7, 17, 26, 0.72) 100%);
      z-index: 2;
    }
    .broll-overlay {
      position: relative;
      z-index: 4;
      height: 100%;
      padding: 36px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      will-change: transform, opacity;
    }
    .chart-stage {
      position: relative;
      flex: 1;
      border-radius: 22px;
      border: 1px solid var(--border);
      background: var(--surface-elevated);
      padding: ${isPortrait ? '28px 24px 32px' : '32px 42px 38px'};
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow: hidden;
      z-index: 3;
    }
    .chart-plot {
      position: relative;
      flex: 1;
      display: flex;
      align-items: flex-end;
      gap: ${isPortrait ? '16px' : '28px'};
      padding-top: 24px;
      border-bottom: 2px solid var(--border);
    }
    .chart-bar-col {
      flex: 1;
      height: 100%;
      display: flex;
      flex-direction: column;
      justify-content: flex-end;
      align-items: center;
      gap: 10px;
      position: relative;
      z-index: 2;
    }
    .chart-bar-track {
      width: 100%;
      max-width: ${isPortrait ? '110px' : '150px'};
      flex: 1;
      display: flex;
      align-items: flex-end;
    }
    .chart-bar-fill {
      width: 100%;
      border-radius: 14px 14px 4px 4px;
      background: linear-gradient(180deg, var(--accent) 0%, rgba(45, 212, 191, 0.35) 100%);
      transform-origin: center bottom;
      will-change: transform, opacity;
    }
    .chart-bar-fill.is-alt {
      background: linear-gradient(180deg, var(--accent-alt) 0%, rgba(245, 158, 11, 0.35) 100%);
    }
    .chart-bar-val {
      font-size: ${isPortrait ? '22px' : '24px'};
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      color: var(--text);
    }
    .chart-axis-label {
      font-size: ${isPortrait ? '16px' : '18px'};
      font-weight: 600;
      color: var(--muted);
      padding-top: 10px;
    }
    .chart-line-svg {
      position: absolute;
      inset: 24px 0 0 0;
      width: 100%;
      height: calc(100% - 24px);
      pointer-events: none;
      z-index: 3;
    }
    .popup-stage {
      position: relative;
      flex: 1;
      border-radius: 22px;
      border: 1px solid var(--border);
      background: var(--surface-elevated);
      padding: ${isPortrait ? '28px 22px' : '32px 40px'};
      display: flex;
      flex-direction: column;
      justify-content: center;
      overflow: hidden;
      z-index: 3;
    }
    .popup-beam-svg {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 1;
    }
    .popup-stack {
      position: relative;
      z-index: 2;
      display: flex;
      flex-direction: column;
      gap: ${isPortrait ? '20px' : '22px'};
    }
    .popup-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 20px;
      padding: ${isPortrait ? '20px 22px' : '22px 28px'};
      border-radius: 18px;
      border: 1px solid var(--border);
      background: var(--surface);
      box-shadow: var(--shadow);
      will-change: transform, opacity;
    }
    .popup-card.is-accent {
      border-color: var(--accent);
    }
    .popup-card-title {
      font-size: ${isPortrait ? '24px' : '26px'};
      font-weight: 700;
      color: var(--text);
      margin: 0 0 4px 0;
    }
    .popup-card-meta {
      font-size: ${isPortrait ? '17px' : '18px'};
      color: var(--muted);
      margin: 0;
    }
    .callout-stage {
      position: relative;
      flex: 1;
      border-radius: 22px;
      border: 1px solid var(--border);
      background: var(--surface-elevated);
      padding: ${isPortrait ? '34px 26px' : '42px 48px'};
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow: hidden;
      z-index: 3;
    }
    .callout-quote {
      font-size: ${isPortrait ? '34px' : '42px'};
      line-height: 1.32;
      font-weight: 700;
      color: var(--text);
      margin: 0;
    }
    .callout-mark-wrap {
      position: relative;
      display: inline-block;
      padding: 0 8px;
      z-index: 1;
    }
    .callout-highlight-bg {
      position: absolute;
      inset: 4px -2px;
      border-radius: 8px;
      background: rgba(45, 212, 191, 0.24);
      transform-origin: left center;
      z-index: -1;
      will-change: transform, opacity;
    }
    .callout-circle-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 10px 26px;
    }
    .callout-rough-svg {
      position: absolute;
      inset: -10px -16px;
      width: calc(100% + 32px);
      height: calc(100% + 20px);
      pointer-events: none;
    }
    .callout-underline-wrap {
      position: relative;
      display: inline-block;
      padding-bottom: 10px;
      font-size: ${isPortrait ? '24px' : '28px'};
      font-weight: 600;
      color: var(--text);
    }
    .callout-underline-svg {
      position: absolute;
      left: 0;
      bottom: 0;
      width: 100%;
      height: 14px;
      pointer-events: none;
    }`;
}

/**
 * Builds clean semantic HTML markup for the modular 2026 scene archetypes.
 * All caller-provided strings (`title`, `subtitle`, `visualMetaphor`, `brollSrc`) must already be HTML-escaped.
 * Nested `chartData`, `popups`, and `annotations` arrays/objects are HTML-escaped internally.
 * @param {string} arch
 * @param {{
 *   title?: string,
 *   subtitle?: string,
 *   visualMetaphor?: string,
 *   brollSrc?: string,
 *   chartData?: Array<{ label: string, value: number|string, pct?: number, highlight?: boolean }>,
 *   popups?: Array<{ title: string, meta?: string, badge?: string, accent?: boolean }>,
 *   annotations?: { lead?: string, highlight?: string, metricLabel?: string, metricValue?: string, takeaway?: string }
 * }} [opts]
 * @returns {string}
 */
export function buildExtraArchetypeMarkup(
  arch,
  {
    title = '',
    subtitle = '',
    visualMetaphor = '',
    brollSrc = '',
    chartData = null,
    popups = null,
    annotations = null,
  } = {}
) {
  if (arch === 'apple-bento-morph') {
    return `      <section id="ui-shell" class="ui-shell">
        <div id="film-grain" class="film-grain"></div>
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">APPLE BENTO · TACTILE RIG</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div id="bento-grid" class="bento-grid">
          <div class="bento-cell bento-hero" data-bento-idx="0">
            <span class="badge-chip">Primary Core</span>
            <div id="kpi-counter" class="kpi-value">60 FPS</div>
            <div class="kpi-label">${visualMetaphor || 'Spring-coupled tactile bento surface'}</div>
          </div>
          <div class="bento-cell" data-bento-idx="1">
            <span class="badge-chip">Zero Drift</span>
            <div class="kpi-value">0.00 px</div>
            <div class="kpi-label">World-Space highlight lock</div>
          </div>
          <div class="bento-cell" data-bento-idx="2">
            <span class="badge-chip">Action Beat</span>
            <button id="cta-btn" class="pop-btn" type="button">
              <span>Inspect Motion</span>
              <span id="cta-sheen" class="pop-btn-sheen"></span>
            </button>
          </div>
        </div>
      </section>`;
  }

  if (arch === 'editorial-doc-map') {
    return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">EDITORIAL DOC · PARALLAX MAP</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div class="doc-map-stage">
          <div id="doc-layer-bg" class="doc-layer doc-layer-bg"></div>
          <div id="doc-layer-mid" class="doc-layer doc-layer-mid">
            <svg class="doc-route-svg" viewBox="0 0 900 420" fill="none">
              <path d="M 70 330 C 230 290, 310 120, 480 180 C 610 225, 680 90, 790 120" stroke="var(--border)" stroke-width="5" stroke-dasharray="10 10" />
              <path id="doc-route" d="M 70 330 C 230 290, 310 120, 480 180 C 610 225, 680 90, 790 120" stroke="var(--accent)" stroke-width="6" stroke-linecap="round" stroke-dasharray="920" stroke-dashoffset="920" />
            </svg>
            <div id="doc-pin" class="doc-pin"></div>
          </div>
          <div id="doc-layer-fg" class="doc-layer doc-layer-fg">
            <div>
              <span class="badge-chip">Trajectory Delta</span>
              <div id="kpi-counter" class="kpi-value">+240%</div>
            </div>
            <div class="kpi-label">${visualMetaphor || 'Multi-layer SVG parallax route'}</div>
          </div>
        </div>
      </section>`;
  }

  if (arch === 'webgl-shader-stage') {
    return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">WEBGL2 SHADER · SEEK LOCKED</span>
        </div>
        <div class="shader-stage">
          <canvas id="shader-canvas" class="shader-canvas" width="1280" height="720"></canvas>
          <div class="shader-hud">
            <div>
              <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
              <p class="hero-sub">${subtitle}</p>
            </div>
            <div>
              <span class="badge-chip">Procedural Aurora</span>
              <div id="kpi-counter" class="kpi-value">uTime</div>
              <div class="kpi-label">${visualMetaphor || 'Deterministic GLSL #version 300 es'}</div>
            </div>
          </div>
        </div>
      </section>`;
  }

  if (arch === 'data-chart-morph') {
    const fallbackBars = [
      { label: 'Q1 Baseline', value: 28, display: '28%', highlight: false },
      { label: 'Q2 Slice', value: 49, display: '49%', highlight: false },
      { label: 'Q3 Cache', value: 74, display: '74%', highlight: false },
      { label: 'Q4 Autopilot', value: 96, display: '96%', highlight: true },
    ];
    const items = Array.isArray(chartData) && chartData.length > 0
      ? chartData.slice(0, 6).map((row) => {
          const num = Number(row?.value);
          const pct = Number.isFinite(Number(row?.pct)) ? Number(row.pct) : (Number.isFinite(num) ? num : 60);
          return {
            label: escapeHtmlSafe(row?.label || 'Metric'),
            value: Math.max(8, Math.min(100, pct)),
            display: escapeHtmlSafe(row?.display ?? String(row?.value ?? `${pct}%`)),
            highlight: Boolean(row?.highlight),
          };
        })
      : fallbackBars;
    const maxVal = Math.max(1, ...items.map((r) => r.value));
    const barsHtml = items
      .map((item, idx) => {
        const heightPct = Math.max(14, Math.round((item.value / maxVal) * 86));
        const fillCls = item.highlight ? 'chart-bar-fill is-alt' : 'chart-bar-fill';
        return `            <div class="chart-bar-col">
              <div class="chart-bar-track">
                <div class="${fillCls}" data-role="chart-bar" data-bar-idx="${idx}" style="height: ${heightPct}%;"></div>
              </div>
              <div class="chart-bar-val">${item.display}</div>
              <div class="chart-axis-label">${item.label}</div>
            </div>`;
      })
      .join('\n');
    const stepX = items.length > 1 ? 820 / (items.length - 1) : 0;
    const pts = items
      .map((item, idx) => {
        const px = Math.round(40 + idx * stepX);
        const py = Math.round(250 - (item.value / maxVal) * 195);
        return `${idx === 0 ? 'M' : 'L'} ${px} ${py}`;
      })
      .join(' ');
    return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">DATA CHART · DETERMINISTIC</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div class="chart-stage">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="kpi-label">${visualMetaphor || 'Frame-locked SVG + CSS bar trajectory'}</span>
            <div id="kpi-counter" class="kpi-value">+96%</div>
          </div>
          <div class="chart-plot">
${barsHtml}
            <svg class="chart-line-svg" viewBox="0 0 900 280" fill="none" preserveAspectRatio="none">
              <path data-role="chart-line" d="${pts}" stroke="var(--accent-alt)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="1100" stroke-dashoffset="1100" />
            </svg>
          </div>
        </div>
      </section>`;
  }

  if (arch === 'ui-popup-stack') {
    const fallbackPopups = [
      { badge: 'Trigger', title: 'Context Threshold Reached', meta: 'RAM Slicer isolates 3 symbols in 12 ms', accent: false },
      { badge: 'Guardrail', title: 'Zero-Regression Lock Active', meta: 'Blast-radius verified across 8 dependents', accent: false },
      { badge: 'Outcome', title: 'Autopilot Render Complete', meta: '16:9 + 9:16 exports pass 0 lint findings', accent: true },
    ];
    const cards = Array.isArray(popups) && popups.length > 0
      ? popups.slice(0, 4).map((p, idx) => ({
          badge: escapeHtmlSafe(p?.badge || `Event ${idx + 1}`),
          title: escapeHtmlSafe(p?.title || 'Popup Notification'),
          meta: escapeHtmlSafe(p?.meta || ''),
          accent: Boolean(p?.accent),
        }))
      : fallbackPopups;
    const cardsHtml = cards
      .map((card, idx) => {
        const cls = card.accent ? 'popup-card is-accent' : 'popup-card';
        const kpiAttr = idx === cards.length - 1 ? ' id="kpi-counter"' : '';
        return `          <article class="${cls}" data-role="popup-card" data-popup-idx="${idx}">
            <div>
              <span class="badge-chip" data-steps="true">${card.badge}</span>
              <h2 class="popup-card-title">${card.title}</h2>
              <p class="popup-card-meta">${card.meta}</p>
            </div>
            <div${kpiAttr} class="kpi-value">${idx === cards.length - 1 ? 'OK' : `+${idx + 1}`}</div>
          </article>`;
      })
      .join('\n');
    return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">POPUP STACK · ANIMATED BEAM</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div class="popup-stage">
          <svg class="popup-beam-svg" viewBox="0 0 900 480" fill="none" preserveAspectRatio="none">
            <path d="M 110 70 C 110 180, 110 300, 110 410" stroke="var(--border)" stroke-width="4" stroke-dasharray="8 8" />
            <path data-role="popup-beam" d="M 110 70 C 110 180, 110 300, 110 410" stroke="var(--accent)" stroke-width="5" stroke-linecap="round" stroke-dasharray="520" stroke-dashoffset="520" />
          </svg>
          <div class="popup-stack">
${cardsHtml}
          </div>
        </div>
      </section>`;
  }

  if (arch === 'editorial-callout-board') {
    const ann = annotations && typeof annotations === 'object' ? annotations : {};
    const lead = escapeHtmlSafe(ann.lead || 'Every scene stays');
    const highlight = escapeHtmlSafe(ann.highlight || '100% seek-deterministic');
    const metricLabel = escapeHtmlSafe(ann.metricLabel || 'Frame drift tolerance');
    const metricValue = escapeHtmlSafe(ann.metricValue || '0.00 px');
    const takeaway = escapeHtmlSafe(ann.takeaway || visualMetaphor || 'Fixed-seed SVG highlighter, circle & underline strokes.');
    return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">EDITORIAL CALLOUT · ROUGH SVG</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div class="callout-stage">
          <p class="callout-quote">
            ${lead}
            <span class="callout-mark-wrap">
              <span class="callout-highlight-bg" data-role="rough-highlight"></span>
              <span>${highlight}</span>
            </span>
          </p>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;">
            <span class="kpi-label">${metricLabel}</span>
            <div class="callout-circle-wrap">
              <div id="kpi-counter" class="kpi-value">${metricValue}</div>
              <svg class="callout-rough-svg" viewBox="0 0 260 110" fill="none" preserveAspectRatio="none">
                <path data-role="rough-circle" d="M 18 56 C 14 20, 78 10, 144 12 C 216 14, 248 34, 244 60 C 240 88, 178 98, 114 96 C 46 94, 16 78, 22 48" stroke="var(--accent-alt)" stroke-width="4.5" stroke-linecap="round" stroke-dasharray="620" stroke-dashoffset="620" />
              </svg>
            </div>
          </div>
          <div>
            <span class="callout-underline-wrap">
              <span>${takeaway}</span>
              <svg class="callout-underline-svg" viewBox="0 0 480 18" fill="none" preserveAspectRatio="none">
                <path data-role="rough-underline" d="M 4 12 Q 120 4, 240 11 T 476 9" stroke="var(--accent)" stroke-width="4.5" stroke-linecap="round" stroke-dasharray="520" stroke-dashoffset="520" />
              </svg>
            </span>
          </div>
        </div>
      </section>`;
  }

  // hybrid-broll-overlay
  const srcAttr = brollSrc ? ` src="${brollSrc}"` : '';
  return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">HYBRID B-ROLL · VECTOR HUD</span>
        </div>
        <div class="broll-stage">
          <video id="broll-video" class="broll-video"${srcAttr} muted playsinline preload="auto"></video>
          <div class="broll-scrim"></div>
          <div id="broll-overlay" class="broll-overlay">
            <div>
              <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
              <p class="hero-sub">${subtitle}</p>
            </div>
            <div>
              <span class="badge-chip">Alpha Composite</span>
              <div id="kpi-counter" class="kpi-value">1.00x</div>
              <div class="kpi-label">${visualMetaphor || 'Frame-synced B-roll under crisp vector HUD'}</div>
            </div>
          </div>
        </div>
      </section>`;
}

/**
 * Returns deterministic inline browser runtime JS for the 4 extra archetypes.
 * Exposes `applyExtraArchetypeFrame(t, arch, helpers)` and `syncBrollVideo(sec)`.
 * @returns {string}
 */
export function getExtraArchetypeRuntimeJs() {
  return `
      const bentoCells = Array.from(document.querySelectorAll('.bento-cell'));
      const filmGrainEl = document.getElementById('film-grain');
      const docBgEl = document.getElementById('doc-layer-bg');
      const docMidEl = document.getElementById('doc-layer-mid');
      const docFgEl = document.getElementById('doc-layer-fg');
      const docRouteEl = document.getElementById('doc-route');
      const docPinEl = document.getElementById('doc-pin');
      const shaderCanvasEl = document.getElementById('shader-canvas');
      const brollVideoEl = document.getElementById('broll-video');
      const brollOverlayEl = document.getElementById('broll-overlay');
      let shaderState = null;

      function initShaderOnce() {
        if (shaderState || !shaderCanvasEl) return shaderState;
        const gl = shaderCanvasEl.getContext('webgl2', { preserveDrawingBuffer: true });
        if (!gl) {
          shaderState = { mode: '2d', ctx: shaderCanvasEl.getContext('2d') };
          return shaderState;
        }
        const vsSrc = '#version 300 es\\nin vec2 aPos;\\nout vec2 vUv;\\nvoid main(){vUv=aPos*0.5+0.5;gl_Position=vec4(aPos,0.0,1.0);}';
        const fsSrc = '#version 300 es\\nprecision highp float;\\nin vec2 vUv;\\nuniform float uTime;\\nout vec4 outColor;\\nvoid main(){vec2 uv=vUv;float w=0.5+0.5*sin(uv.x*5.0+uTime*1.4)*cos(uv.y*4.0-uTime*1.1);vec3 c1=vec3(0.03,0.08,0.13);vec3 c2=vec3(0.08,0.58,0.52);vec3 c3=vec3(0.85,0.49,0.12);vec3 col=mix(c1,c2,smoothstep(0.15,0.85,w));col=mix(col,c3,0.22*smoothstep(0.55,0.98,sin(uTime+uv.x*3.0)*0.5+0.5));outColor=vec4(col,1.0);}';
        const compile = (type, src) => {
          const sh = gl.createShader(type);
          gl.shaderSource(sh, src);
          gl.compileShader(sh);
          return sh;
        };
        const prog = gl.createProgram();
        gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
        gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
        gl.linkProgram(prog);
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(prog, 'aPos');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        shaderState = { mode: 'webgl2', gl, prog, uTimeLoc: gl.getUniformLocation(prog, 'uTime') };
        return shaderState;
      }

      async function syncBrollVideo(sec) {
        if (!brollVideoEl || !Number.isFinite(brollVideoEl.duration) || brollVideoEl.duration <= 0) return;
        const target = Math.max(0, Math.min(brollVideoEl.duration - 0.04, Number(sec) || 0));
        if (Math.abs(brollVideoEl.currentTime - target) > 0.015) {
          await new Promise((resolve) => {
            const done = () => { brollVideoEl.removeEventListener('seeked', done); resolve(); };
            brollVideoEl.addEventListener('seeked', done, { once: true });
            brollVideoEl.currentTime = target;
          });
        }
      }

      function applyExtraArchetypeFrame(t, arch, helpers) {
        const { clamp, lerp, easeOutCubic, easeInOutCubic } = helpers;
        if (arch === 'apple-bento-morph') {
          bentoCells.forEach((cell, idx) => {
            const p = easeOutCubic((t - (0.35 + idx * 0.14)) / 0.55);
            const focusP = idx === 2 ? easeInOutCubic((t - 1.45) / 0.65) - easeInOutCubic((t - 4.4) / 0.65) : 0;
            const sc = (0.94 + 0.06 * p) + 0.03 * focusP;
            cell.style.opacity = clamp(p * 1.3, 0, 1).toFixed(3);
            cell.style.transform = \`translate3d(0, \${((1 - p) * 28).toFixed(2)}px, 0) scale(\${sc.toFixed(4)})\`;
          });
          if (filmGrainEl) {
            const gx = Math.sin(t * 24) * 4;
            const gy = Math.cos(t * 19) * 4;
            filmGrainEl.style.transform = \`translate3d(\${gx.toFixed(1)}px, \${gy.toFixed(1)}px, 0)\`;
          }
          return;
        }
        if (arch === 'editorial-doc-map') {
          const panP = easeInOutCubic((t - 0.55) / 2.8);
          if (docBgEl) docBgEl.style.transform = \`translate3d(\${(-18 * panP).toFixed(2)}px, \${(-8 * panP).toFixed(2)}px, 0)\`;
          if (docMidEl) docMidEl.style.transform = \`translate3d(\${(-36 * panP).toFixed(2)}px, \${(-14 * panP).toFixed(2)}px, 0)\`;
          if (docFgEl) docFgEl.style.transform = \`translate3d(\${(-56 * panP).toFixed(2)}px, 0, 0)\`;
          if (docRouteEl) {
            const routeP = easeInOutCubic((t - 0.85) / 1.9);
            docRouteEl.style.strokeDashoffset = (920 * (1 - routeP)).toFixed(1);
          }
          if (docPinEl) {
            const pinP = easeOutCubic((t - 2.35) / 0.45);
            docPinEl.style.opacity = pinP.toFixed(3);
            docPinEl.style.transform = \`scale(\${lerp(0.6, 1.0, pinP).toFixed(4)})\`;
          }
          return;
        }
        if (arch === 'webgl-shader-stage' && shaderCanvasEl) {
          const st = initShaderOnce();
          if (st && st.mode === 'webgl2') {
            st.gl.viewport(0, 0, shaderCanvasEl.width, shaderCanvasEl.height);
            st.gl.useProgram(st.prog);
            st.gl.uniform1f(st.uTimeLoc, t);
            st.gl.drawArrays(st.gl.TRIANGLE_STRIP, 0, 4);
          } else if (st && st.ctx) {
            const g = st.ctx.createLinearGradient(0, 0, shaderCanvasEl.width, shaderCanvasEl.height);
            const hue = (170 + t * 28) % 360;
            g.addColorStop(0, '#07111a');
            g.addColorStop(1, \`hsl(\${hue.toFixed(1)}, 68%, 34%)\`);
            st.ctx.fillStyle = g;
            st.ctx.fillRect(0, 0, shaderCanvasEl.width, shaderCanvasEl.height);
          }
          return;
        }
        if (arch === 'hybrid-broll-overlay' && brollOverlayEl) {
          const ovP = easeOutCubic((t - 0.45) / 0.65);
          brollOverlayEl.style.opacity = ovP.toFixed(3);
          brollOverlayEl.style.transform = \`translate3d(0, \${((1 - ovP) * 24).toFixed(2)}px, 0)\`;
          return;
        }
        if (arch === 'data-chart-morph') {
          const bars = Array.from(document.querySelectorAll('[data-role="chart-bar"]'));
          bars.forEach((bar, idx) => {
            const bp = easeOutCubic((t - (0.35 + idx * 0.16)) / 0.65);
            const sy = 0.05 + 0.95 * bp;
            bar.style.opacity = clamp(bp * 1.4, 0, 1).toFixed(3);
            bar.style.transform = \`scaleY(\${sy.toFixed(4)})\`;
          });
          const lineEl = document.querySelector('[data-role="chart-line"]');
          if (lineEl) {
            const lp = easeInOutCubic((t - 1.15) / 1.45);
            lineEl.style.strokeDashoffset = (1100 * (1 - lp)).toFixed(1);
          }
          return;
        }
        if (arch === 'ui-popup-stack') {
          const cards = Array.from(document.querySelectorAll('[data-role="popup-card"]'));
          cards.forEach((card, idx) => {
            const cp = easeOutCubic((t - (0.35 + idx * 0.32)) / 0.55);
            const sc = 0.92 + 0.08 * cp;
            card.style.opacity = clamp(cp * 1.3, 0, 1).toFixed(3);
            card.style.transform = \`translate3d(\${((1 - cp) * 34).toFixed(2)}px, 0, 0) scale(\${sc.toFixed(4)})\`;
          });
          const beamEl = document.querySelector('[data-role="popup-beam"]');
          if (beamEl) {
            const bp = easeInOutCubic((t - 0.55) / 1.85);
            beamEl.style.strokeDashoffset = (520 * (1 - bp)).toFixed(1);
          }
          return;
        }
        if (arch === 'editorial-callout-board') {
          const hlEl = document.querySelector('[data-role="rough-highlight"]');
          if (hlEl) {
            const hp = easeOutCubic((t - 0.45) / 0.65);
            hlEl.style.opacity = clamp(hp * 1.4, 0, 1).toFixed(3);
            hlEl.style.transform = \`scaleX(\${(0.05 + 0.95 * hp).toFixed(4)})\`;
          }
          const circleEl = document.querySelector('[data-role="rough-circle"]');
          if (circleEl) {
            const cp = easeInOutCubic((t - 1.25) / 0.95);
            circleEl.style.strokeDashoffset = (620 * (1 - cp)).toFixed(1);
          }
          const ulEl = document.querySelector('[data-role="rough-underline"]');
          if (ulEl) {
            const up = easeInOutCubic((t - 2.15) / 0.85);
            ulEl.style.strokeDashoffset = (520 * (1 - up)).toFixed(1);
          }
        }
      }`;
}
