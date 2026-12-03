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
  'live-ui-capture',
  'frameless-kinetic',
]);

function escapeHtmlSafe(raw = '') {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseChartNumericValue(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return NaN;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const str = String(raw).trim();
  if (!str) return NaN;
  const normalized = str.replace(/,(?=\d{3}(?:\D|$))/g, '');
  const m = normalized.match(/[+-]?(?:\d+\.?\d*|\.\d+)/);
  if (!m) return NaN;
  const num = Number(m[0]);
  return Number.isFinite(num) ? num : NaN;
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
    }
    .ui-shell.ui-shell--frameless {
      background: transparent;
      border: none;
      box-shadow: none;
      border-radius: 0;
      padding: ${isPortrait ? '24px 12px' : '16px 24px'};
    }
    .eyebrow-label {
      font-size: ${isPortrait ? '16px' : '15px'};
      font-weight: 700;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: var(--accent);
    }
    .live-media-stage {
      position: relative;
      flex: 1;
      border-radius: 20px;
      overflow: hidden;
      background: rgba(5, 10, 18, 0.45);
      box-shadow: var(--shadow);
      transform-origin: 0 0;
      z-index: 3;
    }
    .live-media-el {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      transform-origin: 0 0;
      will-change: transform, opacity;
    }
    .live-focus-svg {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 5;
    }
    .frameless-stage {
      position: relative;
      flex: 1;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: ${isPortrait ? '36px' : '44px'};
      z-index: 3;
    }
    .frameless-kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(${isPortrait ? '260px' : '300px'}, 1fr));
      gap: ${isPortrait ? '28px' : '48px'};
      align-items: end;
    }
    .frameless-kpi-item {
      display: flex;
      flex-direction: column;
      gap: 10px;
      will-change: transform, opacity;
    }
    .frameless-kpi-num {
      font-size: ${isPortrait ? '84px' : '112px'};
      font-weight: 900;
      line-height: 0.95;
      letter-spacing: -0.04em;
      color: var(--accent);
      font-variant-numeric: tabular-nums;
    }
    .frameless-kpi-caption {
      font-size: ${isPortrait ? '24px' : '26px'};
      font-weight: 600;
      color: var(--muted);
    }
    .frameless-compare {
      display: grid;
      grid-template-columns: ${isPortrait ? '1fr' : '1fr auto 1fr'};
      align-items: center;
      gap: ${isPortrait ? '28px' : '48px'};
    }
    .frameless-compare-item {
      display: flex;
      flex-direction: column;
      gap: 10px;
      will-change: transform, opacity;
    }
    .frameless-compare-divider {
      width: ${isPortrait ? '100%' : '2px'};
      height: ${isPortrait ? '2px' : '160px'};
      background: linear-gradient(180deg, transparent, var(--accent), transparent);
      opacity: 0.65;
    }`;
}

function renderTopChrome({ cleanCanvas = true, windowChrome = false, eyebrow = '' } = {}) {
  const safeEyebrow = escapeHtmlSafe(eyebrow || '');
  if (!cleanCanvas && windowChrome) {
    const chipHtml = safeEyebrow ? `\n          <span class="badge-chip">${safeEyebrow}</span>` : '';
    return `        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>${chipHtml}
        </div>\n`;
  }
  return safeEyebrow ? `        <div class="eyebrow-label">${safeEyebrow}</div>\n` : '';
}

function isVideoMediaPath(src = '') {
  return /\.(?:mp4|webm|mov|m4v|ogg)(?:[?#].*)?$/i.test(String(src || '').trim());
}

/**
 * Builds clean semantic HTML markup for the modular 2026 scene archetypes.
 * All caller-provided strings (`title`, `subtitle`, `visualMetaphor`, `brollSrc`) may already be HTML-escaped.
 * Nested `cards`, `metrics`, `chartData`, `popups`, `compare`, and `annotations` are HTML-escaped internally.
 * @param {string} arch
 * @param {{
 *   title?: string,
 *   subtitle?: string,
 *   visualMetaphor?: string,
 *   brollSrc?: string,
 *   mediaSrc?: string,
 *   cleanCanvas?: boolean,
 *   windowChrome?: boolean,
 *   eyebrow?: string,
 *   ctaLabel?: string,
 *   showCursor?: boolean,
 *   focusRect?: { x: number, y: number, w: number, h: number } | null,
 *   cards?: Array<{ badge?: string, eyebrow?: string, title?: string, value?: string|number, label?: string, ctaLabel?: string }>,
 *   metrics?: Array<{ label?: string, value?: string|number, highlight?: boolean }>,
 *   compare?: { beforeLabel?: string, beforeValue?: string, afterLabel?: string, afterValue?: string },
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
    mediaSrc = '',
    cleanCanvas = true,
    windowChrome = false,
    eyebrow = '',
    ctaLabel = '',
    showCursor = false,
    focusRect = null,
    cards = null,
    metrics = null,
    compare = null,
    chartData = null,
    popups = null,
    annotations = null,
  } = {}
) {
  const topChrome = renderTopChrome({ cleanCanvas, windowChrome, eyebrow });
  const metricList = Array.isArray(metrics) ? metrics : [];
  const cardList = Array.isArray(cards) ? cards : [];

  if (arch === 'apple-bento-morph') {
    const cells = [];
    if (cardList.length > 0) {
      cardList.slice(0, 4).forEach((card, idx) => {
        const cBadge = escapeHtmlSafe(card?.eyebrow || card?.badge || '');
        const cTitle = escapeHtmlSafe(card?.title || '');
        const cVal = escapeHtmlSafe(card?.value ?? '');
        const cLabel = escapeHtmlSafe(card?.label || '');
        const cCta = escapeHtmlSafe(card?.ctaLabel || '');
        const heroCls = idx === 0 ? ' bento-hero' : '';
        const kpiId = idx === 0 ? ' id="kpi-counter"' : '';
        const badgePart = cBadge ? `\n            <span class="badge-chip">${cBadge}</span>` : '';
        const titlePart = cTitle ? `\n            <div class="popup-card-title">${cTitle}</div>` : '';
        const valPart = cVal !== '' ? `\n            <div${kpiId} class="kpi-value">${cVal}</div>` : '';
        const labelPart = cLabel ? `\n            <div class="kpi-label">${cLabel}</div>` : '';
        const btnPart = cCta
          ? `\n            <button id="cta-btn" class="pop-btn" type="button"><span>${cCta}</span><span id="cta-sheen" class="pop-btn-sheen"></span></button>`
          : '';
        cells.push(`          <div class="bento-cell${heroCls}" data-bento-idx="${idx}">${badgePart}${titlePart}${valPart}${labelPart}${btnPart}
          </div>`);
      });
    } else if (metricList.length > 0) {
      metricList.slice(0, 3).forEach((m, idx) => {
        const mLabel = escapeHtmlSafe(m?.label || '');
        const mVal = escapeHtmlSafe(m?.value ?? '');
        const heroCls = idx === 0 ? ' bento-hero' : '';
        const kpiId = idx === 0 ? ' id="kpi-counter"' : '';
        cells.push(`          <div class="bento-cell${heroCls}" data-bento-idx="${idx}">
            <div${kpiId} class="kpi-value">${mVal}</div>
            <div class="kpi-label">${mLabel}</div>
          </div>`);
      });
      if (ctaLabel || showCursor) {
        const safeCta = ctaLabel ? escapeHtmlSafe(ctaLabel) : title;
        cells.push(`          <div class="bento-cell" data-bento-idx="${cells.length}">
            <button id="cta-btn" class="pop-btn" type="button"><span>${safeCta}</span><span id="cta-sheen" class="pop-btn-sheen"></span></button>
          </div>`);
      }
    } else {
      const heroNote = visualMetaphor || subtitle || '';
      cells.push(`          <div class="bento-cell bento-hero" data-bento-idx="0">
            <div class="kpi-label">${heroNote}</div>
          </div>`);
      if (ctaLabel || showCursor) {
        const safeCta = ctaLabel ? escapeHtmlSafe(ctaLabel) : title;
        cells.push(`          <div class="bento-cell" data-bento-idx="1">
            <button id="cta-btn" class="pop-btn" type="button"><span>${safeCta}</span><span id="cta-sheen" class="pop-btn-sheen"></span></button>
          </div>`);
      } else if (subtitle && visualMetaphor) {
        cells.push(`          <div class="bento-cell" data-bento-idx="1">
            <div class="kpi-label">${subtitle}</div>
          </div>`);
      }
    }
    const subHtml = subtitle ? `\n        <p class="hero-sub">${subtitle}</p>` : '';
    return `      <section id="ui-shell" class="ui-shell">
        <div id="film-grain" class="film-grain"></div>
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>${subHtml}
        <div id="bento-grid" class="bento-grid">
${cells.join('\n')}
        </div>
      </section>`;
  }

  if (arch === 'editorial-doc-map') {
    const primaryMetric = metricList[0];
    const metricVal = primaryMetric ? escapeHtmlSafe(primaryMetric.value ?? '') : '';
    const metricLabel = primaryMetric ? escapeHtmlSafe(primaryMetric.label || '') : (visualMetaphor || subtitle || '');
    const metricBlock = metricVal
      ? `            <div>
              ${metricLabel ? `<span class="badge-chip">${metricLabel}</span>` : ''}
              <div id="kpi-counter" class="kpi-value">${metricVal}</div>
            </div>`
      : '';
    const noteText = metricVal ? (visualMetaphor || '') : metricLabel;
    return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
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
${metricBlock}
            ${noteText ? `<div class="kpi-label">${noteText}</div>` : ''}
          </div>
        </div>
      </section>`;
  }

  if (arch === 'webgl-shader-stage') {
    const m0 = metricList[0];
    const mVal = m0 ? escapeHtmlSafe(m0.value ?? '') : '';
    const mLabel = m0 ? escapeHtmlSafe(m0.label || '') : (visualMetaphor || '');
    return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="shader-stage">
          <canvas id="shader-canvas" class="shader-canvas" width="1280" height="720"></canvas>
          <div class="shader-hud">
            <div>
              <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
              ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
            </div>
            <div>
              ${mVal ? `<div id="kpi-counter" class="kpi-value">${mVal}</div>` : ''}
              ${mLabel ? `<div class="kpi-label">${mLabel}</div>` : ''}
            </div>
          </div>
        </div>
      </section>`;
  }

  if (arch === 'data-chart-morph') {
    const derivedFromMetrics = metricList.slice(0, 6).map((m, idx, arr) => {
      const num = parseChartNumericValue(m?.value);
      const val = Number.isFinite(num) ? Math.abs(num) : 35 + idx * 20;
      return {
        label: escapeHtmlSafe(m?.label || String(idx + 1)),
        value: val,
        display: escapeHtmlSafe(String(m?.value ?? `${val}`)),
        highlight: Boolean(m?.highlight ?? idx === arr.length - 1),
      };
    });
    const fallbackBars = [
      { label: 'S1', value: 28, display: '28', highlight: false },
      { label: 'S2', value: 52, display: '52', highlight: false },
      { label: 'S3', value: 94, display: '94', highlight: true },
    ];
    const items = Array.isArray(chartData) && chartData.length > 0
      ? chartData.slice(0, 6).map((row, idx) => {
          const pctNum = parseChartNumericValue(row?.pct);
          const valNum = parseChartNumericValue(row?.value);
          const resolved = Number.isFinite(pctNum) ? pctNum : (Number.isFinite(valNum) ? valNum : 60);
          const value = Math.max(0, resolved);
          return {
            label: escapeHtmlSafe(row?.label || String(idx + 1)),
            value,
            display: escapeHtmlSafe(row?.display ?? String(row?.value ?? `${value}%`)),
            highlight: Boolean(row?.highlight),
          };
        })
      : (derivedFromMetrics.length > 0 ? derivedFromMetrics : fallbackBars);
    const rawMaxVal = Math.max(0, ...items.map((r) => r.value));
    const maxVal = rawMaxVal > 0 ? rawMaxVal : 1;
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
    const leadItem = items.find((i) => i.highlight) || items[items.length - 1];
    const leadDisplay = leadItem ? leadItem.display : '';
    const stageCaption = visualMetaphor || subtitle || '';
    return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
        <div class="chart-stage">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            ${stageCaption ? `<span class="kpi-label">${stageCaption}</span>` : '<span></span>'}
            ${leadDisplay ? `<div id="kpi-counter" class="kpi-value">${leadDisplay}</div>` : ''}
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
    const cards = Array.isArray(popups) && popups.length > 0
      ? popups.slice(0, 4).map((p) => ({
          badge: escapeHtmlSafe(p?.badge || ''),
          title: escapeHtmlSafe(p?.title || ''),
          meta: escapeHtmlSafe(p?.meta || ''),
          value: escapeHtmlSafe(p?.value ?? ''),
          accent: Boolean(p?.accent),
        }))
      : (cardList.length > 0
          ? cardList.slice(0, 4).map((c) => ({
              badge: escapeHtmlSafe(c?.eyebrow || c?.badge || ''),
              title: escapeHtmlSafe(c?.title || c?.label || ''),
              meta: escapeHtmlSafe(c?.label || ''),
              value: escapeHtmlSafe(c?.value ?? ''),
              accent: Boolean(c?.accent),
            }))
          : [{
              badge: escapeHtmlSafe(eyebrow || ''),
              title: title || '',
              meta: visualMetaphor || subtitle || '',
              value: '',
              accent: true,
            }]);
    const cardsHtml = cards
      .map((card, idx) => {
        const cls = card.accent ? 'popup-card is-accent' : 'popup-card';
        const kpiAttr = idx === cards.length - 1 ? ' id="kpi-counter"' : '';
        const badgeHtml = card.badge ? `<span class="badge-chip" data-steps="true">${card.badge}</span>` : '';
        const valHtml = card.value !== '' ? `<div${kpiAttr} class="kpi-value">${card.value}</div>` : '';
        return `          <article class="${cls}" data-role="popup-card" data-popup-idx="${idx}">
            <div>
              ${badgeHtml}
              <h2 class="popup-card-title">${card.title}</h2>
              ${card.meta ? `<p class="popup-card-meta">${card.meta}</p>` : ''}
            </div>
            ${valHtml}
          </article>`;
      })
      .join('\n');
    return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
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
    const m0 = metricList[0] || {};
    const lead = ann.lead !== undefined ? escapeHtmlSafe(ann.lead) : title;
    const highlight = ann.highlight !== undefined ? escapeHtmlSafe(ann.highlight) : escapeHtmlSafe(eyebrow || '');
    const metricLabel = ann.metricLabel !== undefined ? escapeHtmlSafe(ann.metricLabel) : escapeHtmlSafe(m0.label || '');
    const metricValue = ann.metricValue !== undefined ? escapeHtmlSafe(ann.metricValue) : escapeHtmlSafe(m0.value ?? '');
    const takeaway = ann.takeaway !== undefined ? escapeHtmlSafe(ann.takeaway) : (visualMetaphor || subtitle || '');
    const highlightHtml = highlight
      ? `<span class="callout-mark-wrap">
              <span class="callout-highlight-bg" data-role="rough-highlight"></span>
              <span>${highlight}</span>
            </span>`
      : '';
    const metricRowHtml = (metricLabel || metricValue)
      ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;">
            ${metricLabel ? `<span class="kpi-label">${metricLabel}</span>` : '<span></span>'}
            ${metricValue ? `<div class="callout-circle-wrap">
              <div id="kpi-counter" class="kpi-value">${metricValue}</div>
              <svg class="callout-rough-svg" viewBox="0 0 260 110" fill="none" preserveAspectRatio="none">
                <path data-role="rough-circle" d="M 18 56 C 14 20, 78 10, 144 12 C 216 14, 248 34, 244 60 C 240 88, 178 98, 114 96 C 46 94, 16 78, 22 48" stroke="var(--accent-alt)" stroke-width="4.5" stroke-linecap="round" stroke-dasharray="620" stroke-dashoffset="620" />
              </svg>
            </div>` : ''}
          </div>`
      : '';
    return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
        <div class="callout-stage">
          <p class="callout-quote">
            ${lead}
            ${highlightHtml}
          </p>
          ${metricRowHtml}
          ${takeaway ? `<div>
            <span class="callout-underline-wrap">
              <span>${takeaway}</span>
              <svg class="callout-underline-svg" viewBox="0 0 480 18" fill="none" preserveAspectRatio="none">
                <path data-role="rough-underline" d="M 4 12 Q 120 4, 240 11 T 476 9" stroke="var(--accent)" stroke-width="4.5" stroke-linecap="round" stroke-dasharray="520" stroke-dashoffset="520" />
              </svg>
            </span>
          </div>` : ''}
        </div>
      </section>`;
  }

  if (arch === 'live-ui-capture') {
    const rawMedia = String(mediaSrc || brollSrc || '').trim();
    const safeMedia = escapeHtmlSafe(rawMedia);
    const focusAttr = escapeHtmlSafe(JSON.stringify(focusRect && typeof focusRect === 'object' ? focusRect : null));
    let mediaNode = '';
    if (rawMedia && isVideoMediaPath(rawMedia)) {
      mediaNode = `<video id="live-media-video" data-role="live-media-video" class="live-media-el" src="${safeMedia}" muted playsinline preload="auto"></video>`;
    } else if (rawMedia) {
      mediaNode = `<img id="live-media-img" data-role="live-media-img" class="live-media-el" src="${safeMedia}" alt="${title}" />`;
    } else {
      mediaNode = `<svg class="live-media-el live-ui-fallback-svg" viewBox="0 0 1280 720" fill="none" preserveAspectRatio="xMidYMid slice">
            <rect width="1280" height="720" fill="var(--surface-elevated)" />
            <rect x="72" y="64" width="1136" height="592" rx="18" stroke="var(--border)" stroke-width="2" />
            <circle cx="640" cy="360" r="140" stroke="var(--accent)" stroke-width="2" stroke-dasharray="10 10" />
          </svg>`;
    }
    const headerBlock = (eyebrow || title || subtitle)
      ? `<div style="display:flex;flex-direction:column;gap:6px;">
          ${eyebrow ? `<div class="eyebrow-label">${escapeHtmlSafe(eyebrow)}</div>` : ''}
          ${title ? `<div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>` : ''}
          ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
        </div>`
      : '';
    return `      <section id="ui-shell" class="ui-shell ui-shell--frameless">
        ${headerBlock}
        <div class="live-media-stage" data-role="live-media-stage" data-focus-rect="${focusAttr}">
          ${mediaNode}
          <svg class="live-focus-svg" viewBox="0 0 1280 720" fill="none" preserveAspectRatio="none">
            <rect data-role="live-focus-box" x="420" y="210" width="440" height="260" rx="16" stroke="var(--accent)" stroke-width="3.5" stroke-dasharray="1600" stroke-dashoffset="1600" />
          </svg>
        </div>
      </section>`;
  }

  if (arch === 'frameless-kinetic') {
    const safeEyebrow = eyebrow ? `<div class="eyebrow-label">${escapeHtmlSafe(eyebrow)}</div>` : '';
    let bodyHtml = '';
    if (compare && typeof compare === 'object') {
      const bLabel = escapeHtmlSafe(compare.beforeLabel || '');
      const bVal = escapeHtmlSafe(compare.beforeValue || '');
      const aLabel = escapeHtmlSafe(compare.afterLabel || '');
      const aVal = escapeHtmlSafe(compare.afterValue || '');
      bodyHtml = `          <div class="frameless-compare" data-role="frameless-compare">
            <div class="frameless-compare-item" data-role="kinetic-item">
              ${bLabel ? `<div class="frameless-kpi-caption">${bLabel}</div>` : ''}
              <div class="frameless-kpi-num" style="color:var(--muted);">${bVal}</div>
            </div>
            <div class="frameless-compare-divider"></div>
            <div class="frameless-compare-item" data-role="kinetic-item">
              ${aLabel ? `<div class="frameless-kpi-caption">${aLabel}</div>` : ''}
              <div id="kpi-counter" class="frameless-kpi-num">${aVal}</div>
            </div>
          </div>`;
    } else if (metricList.length > 0) {
      const kpiItems = metricList.slice(0, 3).map((m, idx) => {
        const kpiId = idx === 0 ? ' id="kpi-counter"' : '';
        return `            <div class="frameless-kpi-item" data-role="kinetic-item" data-kinetic-idx="${idx}">
              <div${kpiId} class="frameless-kpi-num">${escapeHtmlSafe(m?.value ?? '')}</div>
              <div class="frameless-kpi-caption">${escapeHtmlSafe(m?.label || '')}</div>
            </div>`;
      }).join('\n');
      bodyHtml = `          <div class="frameless-kpis">
${kpiItems}
          </div>`;
    } else if (visualMetaphor) {
      bodyHtml = `          <div class="frameless-kpi-item" data-role="kinetic-item">
            <div class="frameless-kpi-caption">${visualMetaphor}</div>
          </div>`;
    }
    return `      <section id="ui-shell" class="ui-shell ui-shell--frameless">
        <div class="frameless-stage">
          ${safeEyebrow}
          <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
          ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
${bodyHtml}
        </div>
      </section>`;
  }

  // hybrid-broll-overlay
  const rawBroll = escapeHtmlSafe(brollSrc || mediaSrc || '');
  const srcAttr = rawBroll ? ` src="${rawBroll}"` : '';
  const m0 = metricList[0];
  const brollMetricVal = m0 ? escapeHtmlSafe(m0.value ?? '') : '';
  const brollMetricLabel = m0 ? escapeHtmlSafe(m0.label || '') : (visualMetaphor || '');
  return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="broll-stage">
          <video id="broll-video" class="broll-video"${srcAttr} muted playsinline preload="auto"></video>
          <div class="broll-scrim"></div>
          <div id="broll-overlay" class="broll-overlay">
            <div>
              <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
              ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
            </div>
            <div>
              ${brollMetricVal ? `<div id="kpi-counter" class="kpi-value">${brollMetricVal}</div>` : ''}
              ${brollMetricLabel ? `<div class="kpi-label">${brollMetricLabel}</div>` : ''}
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
        const vids = Array.from(document.querySelectorAll('#broll-video, #live-media-video, [data-role="live-media-video"]'));
        for (const vid of vids) {
          if (!vid || !Number.isFinite(vid.duration) || vid.duration <= 0) continue;
          const beatLayer = vid.closest('[data-beat-start]');
          const beatStart = beatLayer ? (Number(beatLayer.getAttribute('data-beat-start')) || 0) : 0;
          const localSec = Math.max(0, (Number(sec) || 0) - beatStart);
          const target = Math.max(0, Math.min(vid.duration - 0.04, localSec));
          if (Math.abs(vid.currentTime - target) > 0.015) {
            await new Promise((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                vid.removeEventListener('seeked', finish);
                resolve();
              };
              setTimeout(finish, 300);
              vid.addEventListener('seeked', finish, { once: true });
              vid.currentTime = target;
            });
          }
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
          return;
        }
        if (arch === 'live-ui-capture') {
          const mediaStage = document.querySelector('[data-role="live-media-stage"]');
          const mediaEl = document.querySelector('.live-media-el');
          const focusBox = document.querySelector('[data-role="live-focus-box"]');
          let focusRect = null;
          try {
            const raw = mediaStage ? mediaStage.getAttribute('data-focus-rect') : '';
            if (raw && raw !== 'null') focusRect = JSON.parse(raw);
          } catch {}
          if (mediaEl) {
            const zoomP = easeInOutCubic((t - 0.4) / 1.4);
            const parseRectNum = (v) => (v === null || v === undefined || v === '' || typeof v === 'boolean' ? NaN : Number(v));
            const isObjRect = Boolean(focusRect && typeof focusRect === 'object' && !Array.isArray(focusRect));
            const rawW = isObjRect ? parseRectNum(focusRect.w) : NaN;
            const rawH = isObjRect ? parseRectNum(focusRect.h) : NaN;
            const hasX = isObjRect && focusRect.x !== undefined && focusRect.x !== null && focusRect.x !== '';
            const hasY = isObjRect && focusRect.y !== undefined && focusRect.y !== null && focusRect.y !== '';
            const rawX = hasX ? parseRectNum(focusRect.x) : 0;
            const rawY = hasY ? parseRectNum(focusRect.y) : 0;
            if (
              Number.isFinite(rawX) &&
              Number.isFinite(rawY) &&
              Number.isFinite(rawW) &&
              rawW > 0 &&
              Number.isFinite(rawH) &&
              rawH > 0
            ) {
              const stageW = mediaStage ? (mediaStage.clientWidth || 1280) : 1280;
              const stageH = mediaStage ? (mediaStage.clientHeight || 720) : 720;
              const isNorm = rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1 && rawW > 0 && rawW <= 1 && rawH > 0 && rawH <= 1;
              const fx = isNorm ? rawX * stageW : rawX;
              const fy = isNorm ? rawY * stageH : rawY;
              const fw = isNorm ? rawW * stageW : rawW;
              const fh = isNorm ? rawH * stageH : rawH;
              const zTarget = clamp(Math.min((stageW * 0.72) / Math.max(40, fw), (stageH * 0.72) / Math.max(40, fh)), 1.0, 2.2);
              const z = lerp(1.0, zTarget, zoomP);
              const cx = fx + fw * 0.5;
              const cy = fy + fh * 0.5;
              const tx = clamp(stageW * 0.5 - cx * z, stageW * (1 - z), 0);
              const ty = clamp(stageH * 0.5 - cy * z, stageH * (1 - z), 0);
              if (Number.isFinite(tx) && Number.isFinite(ty) && Number.isFinite(z)) {
                mediaEl.style.transform = \`translate3d(\${tx.toFixed(2)}px, \${ty.toFixed(2)}px, 0) scale(\${z.toFixed(4)})\`;
              } else {
                const zFallback = lerp(1.0, 1.06, zoomP);
                mediaEl.style.transform = \`scale(\${zFallback.toFixed(4)})\`;
              }
            } else {
              const z = lerp(1.0, 1.06, zoomP);
              mediaEl.style.transform = \`scale(\${z.toFixed(4)})\`;
            }
          }
          if (focusBox) {
            const fp = easeOutCubic((t - 0.35) / 0.85);
            focusBox.style.strokeDashoffset = (1600 * (1 - fp)).toFixed(1);
          }
          return;
        }
        if (arch === 'frameless-kinetic') {
          const items = Array.from(document.querySelectorAll('[data-role="kinetic-item"]'));
          items.forEach((item, idx) => {
            const kp = easeOutCubic((t - (0.25 + idx * 0.18)) / 0.55);
            item.style.opacity = clamp(kp * 1.3, 0, 1).toFixed(3);
            item.style.transform = \`translate3d(0, \${((1 - kp) * 28).toFixed(2)}px, 0) scale(\${(0.95 + 0.05 * kp).toFixed(4)})\`;
          });
        }
      }`;
}
