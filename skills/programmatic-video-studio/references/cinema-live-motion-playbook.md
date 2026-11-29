# Cinema Live-Motion, World-Space Rig & Zero-Drift Playbook (16:9 / 9:16)

Use this playbook for all future UI promos, extension walkthroughs, and explainer videos so they never look like wooden slideshows of static screenshots and never suffer outline/ripple drift during camera pull-backs or 3D tilts.

---

## 1. World-Space vs Screen-Space 3D Rig Math (Zero Outline Drift)

### Why Outlines Drift During Camera Pull-Back or 3D Tilt
Never project UI target rectangles onto an unscaled Layer 4 HUD using naive 2D math (`hudX = sx * zoom + tx`). The moment `#cameraRig` applies `perspective(...) rotateX(...) rotateY(...)`, moves anchor mid-pullback, or switches containers, 2D formulas diverge from the CSS 3D perspective matrix and outlines/ripples slide off the button.

### Hard Architectural Invariant
1. **Put ALL button highlights, focus borders, click ripples, radar rings, and scanning bars INSIDE `#liveStage` (World-Space inside `#cameraRig`).** Because Chromium transforms them with the exact same 3D perspective matrix as the UI itself, outline drift is mathematically **`0.00 px`** across any `zoom`, `rotateX`, `rotateY`, or camera pull-back.
2. **Keep ONLY the cursor SVG itself on Unscaled HUD Layer 4** (so the pointer remains crisp `1.0x`), and project its exact viewport position by reading a hidden `1×1` World-Space `#cursorAnchorPin` placed inside `#liveStage` via `getBoundingClientRect()`:

```js
// Inside #liveStage (World-Space Layer 3):
// <div id="cursorAnchorPin" style="position:absolute;left:0;top:0;width:1px;height:1px;pointer-events:none;opacity:0;"></div>
// <div id="worldHoverRing" class="world-hover-ring"></div>
// <div id="worldClickRipple" class="world-click-ripple"></div>

function placeWorldMarker(el, stageRect) {
  el.style.transform = `translate3d(${stageRect.x}px, ${stageRect.y}px, 0)`;
  el.style.width = `${stageRect.w}px`;
  el.style.height = `${stageRect.h}px`;
}

function projectStagePointToHud(stageX, stageY, stageFrameEl, anchorPinEl) {
  anchorPinEl.style.transform = `translate3d(${stageX}px, ${stageY}px, 0)`;
  const frameRect = stageFrameEl.getBoundingClientRect();
  const pinRect = anchorPinEl.getBoundingClientRect();
  const scaleX = stageFrameEl.offsetWidth / Math.max(1, frameRect.width);
  const scaleY = stageFrameEl.offsetHeight / Math.max(1, frameRect.height);
  return {
    x: (pinRect.left - frameRect.left) * scaleX,
    y: (pinRect.top - frameRect.top) * scaleY,
  };
}
```
Notice how `anchorPin.getBoundingClientRect()` delegates the full `perspective() + rotateX() + rotateY() + scale() + translate3d()` projection directly to Chromium's layout compositor — zero manual matrix drift and identical alignment in both preview and `1920×1080` capture modes.

---

## 2. Live App & Interactive Canvas/WebGL2 Video Recording Protocol

Flat PNG screenshots make even great interfaces look fake and static — especially WebGL2 node graphs, live editors, and multi-tab sidecars.

### Two-Tier Visual Fidelity Rule
- **Tier 1 (Default / Required for Primary App & WebGL2 Maps):** Record real `30/60 fps` video clips of the running application (using headless Playwright `recordVideo`, CDP frame-stepped screencast, or an embedded deterministic `<iframe>` inside the capture stage) showing authentic live interaction:
  - Orbiting, dragging, hovering nodes, and pulsing Blast & Diff waves in the live WebGL2 graph;
  - Real keystroke-by-keystroke typing in the Smart Composer with live inline Ghost Text appearing;
  - Smooth accordion expands, tab switches, and live progress bars moving.
  - Lock `<video>` playback deterministically inside `window.__seekAsync(t)`:
```js
async function syncVideoToTime(videoEl, localSec) {
  if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
  const target = Math.max(0, Math.min(videoEl.duration - 0.04, localSec));
  if (Math.abs(videoEl.currentTime - target) > 0.015) {
    await new Promise((resolve) => {
      const done = () => { videoEl.removeEventListener('seeked', done); resolve(); };
      videoEl.addEventListener('seeked', done, { once: true });
      videoEl.currentTime = target;
    });
  }
}
```
- **Tier 2 (Background / Fallback Only):** Whenever a still capture must be used behind typography or quick transitions, capture at **`deviceScaleFactor: 2`** (Retina `2x` minimum), render frames through **lossless PNG -> H.264 `-crf 16`**, and layer continuous motion on top (live code scroll, AST scan bars, streaming terminal lines, DoF rack-focus).

---

## 3. Bespoke Storytelling Motion Graphics (The `40 / 35 / 25` Anti-Wooden Balance)

Never hold generic bordered info-cards on screen for 15–20 seconds while a narrator reads prose. Follow the **`40 / 35 / 25`** runtime visual budget across any 20s+ sequence:
- **`>= 40%` Live UI / Interactive App Footage:** Real cursor flows, WebGL2 map exploration, real code diffs, live sidecar state changes.
- **`>= 35%` Custom Explanatory Motion Graphics & Metaphors:** Purpose-built animated diagrams that *visually demonstrate* the mechanism the narrator is explaining rather than putting bullet points in boxes.
- **`<= 25%` Kinetic Typography & High-Impact Bento / Metric Slams:** Bold masked headlines (`overflow: hidden` line reveal), rolling tabular-nums counters, quick DoF transitions.

### Eight High-Craft Explanatory Graphic Patterns
1. **3D Axis Routing Pipeline:** Packet enters 3 orthogonal axes (`Breadth × Depth × Risk`), deflects off glowing vector gates, and routes into model tier lanes (`Hydrogen` / `Orchestrator` / `Swarm`) with live stream trails.
2. **AST Slice Extraction vs Full-File Bloat:** A 3 000-line file block explodes into dimmed faded blocks except 1 glowing 25-line function core that detaches forward into the prompt token bar.
3. **Time-Machine Branch Rewind:** Git commit nodes connected by SVG cubic curves; a scrub head reverses back 2 checkpoints with chromatic glitch recovery and green test checkmarks lighting up.
4. **Minimalist Plasma Metric Collapse / Surge:** Frameless giant `tabular-nums` counter + full-width plasma bar (zero card borders, studio aurora lighting).
5. **Isometric Hardware Stack (`RAM -> CPU -> GPU`):** 3 translucent glass planes stacked in `rotateX(55deg) rotateZ(-35deg)` isometric space with vertical data pulses filtering noise down to `0` cloud tokens.
6. **Kinetic Bento Morph (`GSAP Flip`):** Grid cells seamlessly expand into focused detail panels and collapse back without hard cuts.
7. **Split-Screen Wipe Divider (`clip-path` Before / After):** An interactive hairline divider sweeps left-to-right across the same real repo flow, contrasting bloated raw reads against targeted `1.0 ms` slices.
8. **Spatial Portal / Depth Fly-Through:** Concentric hairline vector rings scale past camera (`0.6 -> 3.0`) + DoF cross-fade seamlessly bridging problem act into solution act.

### Animation Physics & Pacing Rules
- Shift camera angle, zoom scale (`1.5x–2.0x`), optical DoF focus (`blur(2.4px) brightness(0.6)` on inactive pane), or graphic layer every **`1.5–2.5 seconds`**.
- Use snappy spring pushes (`0.38–0.44s`, `easeOutExpo`), slight continuous camera float during holds (`±4px` drift + `2.5%` creep so frames never freeze), and zero abrupt static holds.

---

## 4. Clean `16:9` Cinema Frame & Anti-Clutter Ban-List

By default on `16:9` product showcases and demos (unless the user explicitly requests otherwise):
- **ZERO** internal top status bars (no persistent brand logo chip, no multi-chapter progress bar rail, no running `00:00 / 08:00` timer overlay).
- **ZERO** burnt-in on-screen subtitles in horizontal `16:9` (keep burnt-in karaoke captions for vertical `9:16` Shorts).
- **ZERO** text badges attached to cursor clicks (`.cursor-badge` makes UI demos look cheap and cluttered).
- **ZERO** dotted leader-line callout boxes (`.callout-pill` / `#calloutSvg`) hovering over UI — rely on clean camera framing, optical DoF rack-focus, and bespoke motion graphics instead.

---

## 5. Studio CC0 Sound Design (`wyzowl/sfx-kit` + Dark-Tech Pulse)

- Replace repetitive single-oscillator synth beeps with real CC0 foley/UI/motion WAV packs (e.g., `wyzowl/sfx-kit`, 35+ samples resampled to `48 kHz` stereo PCM across 12+ semantic categories: `click`, `ui_toggle`, `magnetic_snap`, `whoosh`, `swipe`, `zoom_in`, `zoom_out`, `riser`, `sub_drop`, `card_in`, `data_count`, `data_drop`, `shimmer`, `typing`) with multi-sample round-robin.
- Omit bright/cheesy sine arpeggiators under narration; use a warm filtered minimalist sub-bass pulse (deep sidechain ducking under `atempo = 1.000` speech, `-14 LUFS`, `-1.2 dBTP`).

---

## 6. Mandatory Pilot & Mid-Action / Mid-Pullback QA Gate

1. Before rendering any multi-minute full video, render a **`20–40 s` lossless pilot** (`deviceScaleFactor: 2` or live `<video>` captures, PNG pipe -> `-crf 16`).
2. Extract **`>= 8` PNG verification frames** with FFmpeg, explicitly targeting:
   - the exact midpoint of a **cursor click + highlight ring**;
   - the midpoint of a **3D camera tilt (`rotateX/Y`)**;
   - the midpoint of a **camera pull-back** (`1.9x -> 1.0x`);
   - a **live UI / WebGL2 graph frame**.
3. Inspect every extracted frame via `read_file` to verify `0 px` outline drift, zero clipping, zero clutter overlays, and crisp typography before approving a full render.
