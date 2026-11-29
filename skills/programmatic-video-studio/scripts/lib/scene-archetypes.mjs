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
]);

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
    }`;
}

/**
 * Builds clean semantic HTML markup for the 4 extra scene archetypes.
 * All caller-provided strings (`title`, `subtitle`, `visualMetaphor`, `brollSrc`) must already be HTML-escaped.
 * @param {string} arch
 * @param {{ title?: string, subtitle?: string, visualMetaphor?: string, brollSrc?: string }} [opts]
 * @returns {string}
 */
export function buildExtraArchetypeMarkup(
  arch,
  { title = '', subtitle = '', visualMetaphor = '', brollSrc = '' } = {}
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
        }
      }`;
}
