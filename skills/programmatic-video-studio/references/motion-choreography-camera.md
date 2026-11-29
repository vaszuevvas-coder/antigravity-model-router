# Motion Choreography, Virtual Camera Rig & Dual-Format Staging (16:9 / 9:16)

Use this reference when designing SaaS product demos, extension showcases, UI walkthroughs, and skill promos with crisp camera zoom-ins/pull-backs, pop-out buttons, cursor clicks, and synchronized 3D SFX.

## 1. Engine Selection Matrix (Code-Driven Video)

| Engine | Best Fit | Key Advantage | Trade-Off / Watchout |
| :--- | :--- | :--- | :--- |
| **HyperFrames / HTML + GSAP 3 (Default)** | Standalone promos, plugin UI demos, 16:9 & 9:16 reels | Zero bundler, zero license cost, **all GSAP 3 bonus plugins free** (`SplitText`, `Flip`, `MotionPathPlugin`, `DrawSVGPlugin`, `MorphSVGPlugin`, `CustomEase`), direct local Chromium/Edge CDP + FFmpeg render | Manual motion blur (use velocity-linked directional blur or sub-frame ghosting) |
| **Remotion (`@remotion/transitions`, `@remotion/motion-blur`, `remocn`)** | React/Next.js product demos, reusable SaaS UI block registries, studio live-scrubbing | Native `<HtmlInCanvasMotionBlur>` / `<CameraMotionBlur>`, Zod-driven props, `remocn` SaaS UI blocks (`tilt-showcase`, pop-out buttons) | Requires Node/React bundler setup; paid Company License for teams >3 (open-source React alternative: **Revideo**) |
| **Motion Canvas (TypeScript)** | Algorithmic explainers, architecture diagrams, 3D Task Tensor / graph pipelines | Generator-based scene choreography (`yield* all(...)`), MIT license, real-time visual scrubber | Separate Vite/TS project; less native for live HTML/CSS app panels |

## 2. Four-Layer Nested Camera Rig Architecture

Never scale or pan the root composition element directly — camera transforms collide with responsive framing and blow up HUD text/cursor sizes. Always isolate four layers:

```text
Layer 1: Stage Frame (1920x1080 or 1080x1920) — obsidian studio aurora, film grain
 └─ Layer 2: Camera Rig (transform-origin: 0 0; perspective + translate3d + scale + rotateX/Y)
     └─ Layer 3: Live UI Stage & World-Space Markers (app UI/<video>, button highlights, click ripples, radar rings, scan bars, cursorAnchorPin)
 └─ Layer 4: Unscaled HUD Overlay (outside Camera Rig!) — ONLY crisp 1.0x cursor pointer (+ optional 9:16 karaoke captions)
```

- **Exact Focal Alignment Math (`transform-origin: 0 0`)**: To center stage point `(targetX, targetY)` on viewport anchor `(anchorX, anchorY)` at zoom `Z`:
  - `tx = anchorX - targetX * Z`
  - `ty = anchorY - targetY * Z`
  - Clamp `tx` to `[stageW * (1 - Z), 0]` and `ty` to `[stageH * (1 - Z), 0]` when `clampToBounds: true` so zoom-ins never expose empty margins.
- **World-Space Highlights & Exact 3D Cursor Projection (Zero Drift Guarantee)**: NEVER draw button focus rings or click ripples on Layer 4 via 2D `hudX = targetX * Z + tx` because `perspective() + rotateX/Y()` and camera pull-backs shift the 3D surface off 2D coordinates. Place ALL button highlight rings and click ripples inside **Layer 3 (World-Space)** so CSS transforms lock them `0.00 px` onto target buttons, and project ONLY the Layer 4 cursor via a hidden `1×1` `#cursorAnchorPin` inside `#liveStage` measured with `anchorPin.getBoundingClientRect()` (see [cinema-live-motion-playbook.md](cinema-live-motion-playbook.md) Section 1).

## 3. Eight Core SaaS & UI Motion Moves

1. **3D Hero Tilt -> Push-In (Camera Zoom-In)**: Enter the app frame with subtle perspective (`perspective(1400px) rotateX(9deg) rotateY(-11deg) scale(0.92)`), level out to `0deg`, then spring-zoom (`1.0x -> 1.65x..1.85x`) onto the active button or metric card.
2. **Spotlight Scrim + Pop-Out Button**: Dim inactive UI layers (`opacity: 0.35`, subtle dark scrim) while elevating the target button/card forward (`scale: 0.86 -> 1.07 -> 1.0`, `back.out(1.6)` / `spring({ stiffness: 240, damping: 16 })`, deep Z-elevation shadow, and a single `45deg` specular sheen sweep).
3. **Magnetic Cursor + Bezier Arc + Click Ripple**: Move the cursor along a quadratic Bezier arc (`arcHeight: -60..-110px`), slow into magnetic hover (`scale: 1.04` on target), press (`scale: 0.93` for `110ms`), emit a dual expanding ring ripple (`scale: 0.3 -> 2.1`, `opacity: 0.85 -> 0`), and trigger a synchronized `magnetic_snap` / `click` SFX cue.
4. **Floating Callout + DrawSVG Leader**: Animate a thin SVG connector line (`stroke-dashoffset` or `DrawSVGPlugin`) from the zoomed UI element to a high-contrast pill badge (`2–4` words) living on Layer 4 (Unscaled HUD).
5. **Whip-Pan & Zoom-Blur Match Cut**: Rapidly translate horizontally across feature cards (`0.38–0.48s`, `power4.inOut`) with a brief `filter: blur(...)` peak at mid-velocity (`t = 0.5`) or zoom straight through an expanding card into the next scene.
6. **Before / After Wipe & `GSAP Flip` Morph**: Reveal quota savings or architecture upgrades via a clipped wipe divider (`clip-path: inset(0 X% 0 0)`) or layout state morph (`Flip.from(state)`), anchored by a crisp badge swap.
7. **Odometer Metric Counters & Masked `SplitText`**: Roll numeric KPIs deterministically from timeline progress (`Math.round(lerp(start, end, easeOutExpo(p)))`) and reveal headlines inside `overflow: hidden` line masks (`translateY(110%) -> 0%`) rather than flat opacity fades.
8. **Pull-Back Context Reveal & Seamless Loop Reset**: Pull camera back (`1.75x -> 1.0x`) to show the full updated dashboard result, then align final frame geometry/tint with `0.0s` for seamless Shorts replay loops.

## 4. Dual-Format Adaptive Staging (`16:9` vs `9:16`)

Drive both aspect ratios from the same scene cue list (`targetX`, `targetY`, `zoom`, `events`) while adapting layout and framing:

| Parameter | Landscape `16:9` (`1920×1080`) | Portrait `9:16` (`1080×1920`) |
| :--- | :--- | :--- |
| **Primary Safe Zone** | `x: 80..1840`, `y: 72..1008` | `x: 42..960`, `y: 150..1360` (clears right rail & bottom HUD) |
| **Caption / Subtitle Band** | Lower third `y: 910..1020` | `x: 54..930`, `y: 1370..1580` (2–4 word karaoke blocks) |
| **Layout Composition** | Side-by-side (UI stage left/center + KPI/callout rail right) | Stacked vertical stage + camera auto-pan tracking active quadrant |
| **Camera Zoom Ceiling** | `1.35x .. 1.85x` (wide peripheral context) | `1.25x .. 1.65x` (keeps controls inside `918px` safe width) |
| **Visual Beat Cadence** | Cut or camera move every `2.0–3.2s` | Cut, pop-out, or camera shift every `1.4–2.2s` |

## 5. Theme Presets (`motion-rig-kit.mjs`)
- **`dark-tech-glass`**: Deep slate-obsidian canvas (`#07111a`), translucent glass panels (`rgba(14, 28, 42, 0.82)`), crisp teal (`#2dd4bf`) + amber (`#f59e0b`) accents — matches The Tunnel sidecar panel and developer tool promos.
- **`light-editorial`**: Warm paper canvas (`#f8f6f1`), crisp white cards (`#ffffff`), ink typography (`#14181f`), editorial cobalt/emerald accents (`#0f766e` / `#2563eb`) — ideal for clean SaaS explainers and feature walkthroughs.

## 6. Motion-to-3D-SFX Synchronization Map

Use `buildSyncedMotionSfxCues()` in `scripts/motion-rig-kit.mjs` to auto-generate stereo SFX cues mapped by horizontal X position (`pan` in `[-0.35, +0.35]`) with round-robin `variantIndex` so `auditSfxCueVariety()` always passes:

| Choreography Event | Default SFX Kind | Purpose |
| :--- | :--- | :--- |
| `camera_zoom` / `whip_pan` | `whoosh` / `scan_sweep` | Gives camera push-in and lateral whip-pans physical air movement |
| `camera_pullback` | `scan_sweep` | Signals context reveal without duplicating `whoosh` |
| `pop_out` | `pop` | Accentuates spring button/card elevation |
| `cursor_click` | `magnetic_snap` / `click` | Locks cursor press + ripple to tactile audio transient |
| `callout_reveal` | `glass_ping` | Crisp airy highlight as DrawSVG leader finishes |
| `metric_lock` | `success` / `chime` | Confirms odometer KPI completion or Before->After unlock |
| `scene_impact` | `sub_drop` / `hit` | Anchors `0.0s` pattern-interrupt hook or act transitions |

## 7. Deterministic 12-Principles Physics Helpers (`motion-rig-kit.mjs`)

Use these exported seek-pure math helpers instead of flat linear tweens or manual CSS keyframes:
- **`evaluateAnticipationOvershoot(tSec, durationSec, { anticipationPct, anticipationDip, overshoot })`**: Adds a subtle preparatory pullback before accelerating past `1.0` and settling smoothly. Reserve stronger overshoot for diagrams/callouts and keep UI buttons crisp (`overshoot <= 0.04`).
- **`evaluateSquashStretch(velocityNorm, { maxDeform })`**: Returns area-preserving `{ scaleX, scaleY }` (`scaleX * scaleY ≈ 1`) driven by normalized motion speed; best suited for vector explainers and kinetic icons (avoid deforming crisp corporate UI cards).
- **`evaluateStaggerWave(index, tSec, { stepSec, durationSec })`**: Deterministic cubic-out stagger wave for bento grids, feature cards, and list reveals.
- **`computeVelocityBlurPx(prevVal, nextVal, dtSec, { pxPerSecThreshold, maxBlurPx, scale })`**: Maps fast camera whip-pans or slide transitions into deterministic directional blur pixels (`0` below speed threshold, clamped at `maxBlurPx`).
