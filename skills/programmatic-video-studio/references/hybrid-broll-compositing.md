# Hybrid B-Roll Compositing, Alpha Mattes & Rive Deterministic Cycle (`CA-3` + `IB-2`)

Combine generative B-roll (`Gemini Omni 1.2 Flash`, `Google Veo 3.1`, `Runway Gen-4.5`, `Kling`, or local `ComfyUI`) with razor-sharp `Tier 1` DOM/SVG typography without plastic seams, Windows WebM alpha failures, or VFR `xfade` crashes.

---

## 1. WebM VP9 Alpha Matte Pipeline (`RGB + Matte -> alphamerge -> yuva420p`)

When compositing generative subjects, 3D passes, or HUD plates with separate luminance mattes into transparent WebM layers for Chromium/HyperFrames:

```bash
ffmpeg -y -i rgb.mp4 -i matte.mp4 \
  -filter_complex "[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=30,setsar=1,format=rgba[c];[1:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=30,setsar=1,format=gray[m];[c][m]alphamerge,format=yuva420p[v]" \
  -map "[v]" -c:v libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0 -b:v 0 -crf 18 overlay-alpha.webm
```

> **Windows Chromium Invariant:** `-c:v libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0` is **mandatory**. Without `-auto-alt-ref 0`, libvpx emits alternate reference frames that Chromium/Edge on Windows decode as solid opaque black.

Use `buildFfmpegAlphaMergeArgs(...)` in `skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs` to generate exact shell-free `execFileSync` argument arrays.

---

## 2. Pre-Normalizing Heterogeneous / VFR Streams Before `xfade`

Generative video APIs and mobile/screen recordings frequently output mismatched timebases, Variable Frame Rate (`VFR`), or differing SAR ratios (`1:1` vs `4:3`). Passing them directly into `xfade` causes desyncs or filter graph aborts.

**Mandatory normalization per input before `xfade`:**
```text
[i:v]scale=W:H:force_original_aspect_ratio=increase,crop=W:H,fps=FPS,setsar=1,format=yuv420p[vi]
```
Use `buildFfmpegXfadeNormalizeArgs(...)` in `skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs`.

---

## 3. Match-Cut & Seam Integration (Eliminating "Glued Sticker" Contrast)

To blend soft AI/live video plates with crisp vector typography:
1. **Directional Scrim + Tonal Lock:** Place a directional linear gradient (`var(--scrim)`, 35–65% opacity) behind text rather than raw shadows, keeping WCAG contrast `>= 4.5:1`.
2. **Shared Micro-Grain Across Boundary:** Apply one subtle monochrome noise/film-grain layer (`mix-blend-mode: overlay`, `opacity: 0.04..0.06`) spanning both the video `<canvas>/<video>` and foreground HUD.
3. **Motion-Vector Match-Cut:** Align exit velocity direction of Beat `N` (e.g., lateral `whip-pan` `+x`) with initial camera entry velocity of Beat `N+1`, bridging the splice with a 280 ms `J-cut` audio lead (`compose-video-sfx.mjs`).
4. **Offline Seek Contract:** Keep `<video id="broll-video" muted playsinline preload="auto">` and await `seeked` inside `window.__seekAsync(sec)` before `Page.captureScreenshot`.

---

## 4. Rive State Machines in Offline Frame Rendering (`IB-2`)

Default Rive web runtimes drive animations via internal `requestAnimationFrame`, causing non-deterministic drift during headless PNG capture.

For frame-locked `HyperFrames` / `Remotion` renders:
1. Initialize Rive with `autoplay: false` (do **not** let the runtime tick against wall-clock time).
2. Expose a deterministic stepper driven from `window.__seekAsync(sec)`:
   - Maintain `lastSeekSec`. When seeking forward (`sec >= lastSeekSec`), advance in fixed slices `dt = 1 / fps` (`stateMachine.advance(dt)`) for the elapsed frame count, then call `riveInstance.drawFrame()`.
   - When seeking backward (`sec < lastSeekSec`), reset the state machine to `t = 0` and replay `dt = 1 / fps` steps up to `sec` so every scrub position stays 100% deterministic.
3. Trigger state inputs (`boolean` / `trigger` / `number`) purely from normalized timeline timestamps rather than DOM hover timers.
