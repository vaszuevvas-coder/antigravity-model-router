# Two-Stage Visual QA & VLM Critique Rubric (`CA-2`)

This protocol implements a closed **Code → Probe → Critique → Patch** loop before expensive MP4 encoding, grounded in `MotionGraphicsBench` (deterministic checks first), `BIRCH` (normalized bounding-box anchors `[ymin, xmin, ymax, xmax]`), and `ManimCode` iterative patching.

> **Architecture Constraint (`AGENTS.md` Non-Goals):** Never launch a secondary local VLM/LLM daemon (`llama-server`, `KTransformers`, or duplicate Ollama model). **Level A** runs `$0` deterministically in Node + single-session headless Chromium CDP; **Level B** packs unique PNG frames and BIRCH anchors for the **leading multimodal agent** via `read_file`.

---

## 1. Two-Stage Pipeline

### Level A — `$0` Single-Session CDP + Pure-Node `node:zlib` PNG Diff
Run via `inspect-video-keyframes.mjs` or `lint-video-composition.mjs --vlm-rubric`:
1. Launches **one** Chromium/Edge CDP session with SwiftShader WebGL2 flags (`buildHeadlessChromiumArgs`, no `--disable-gpu`) and Windows-safe `taskkill /PID /T /F` teardown.
2. Seeks across inflection timestamps via `window.__seekAsync(t)` (or `window.__timelines[id].seek(t)`).
3. Measures real `getBoundingClientRect()` geometry and `<canvas>` pixel variance (`evaluateStageDomMetrics`):
   - `safe-zone-overflow` (`high`): visible `#hero-title` or `#callout-pill` outside `FORMATS[fmt].safeZone`.
   - `caption-zone-overflow` (`high`): visible `#caption-pill` outside `FORMATS[fmt].captionZone`.
   - `hud-element-collision` (`high`): AABB overlap (`> 2px`) among `#hero-title`, `#callout-pill`, `#caption-pill`.
   - `cursor-anchor-drift` (`high`): distance between `#cursor-anchor-pin` and `#click-ripple` exceeds `2.5px`.
   - `blank-webgl-canvas` (`high`): visible `<canvas>` renders uniform/empty (`uniqueColorCount <= 1` or `variance <= 0.5`).
4. Decodes PNG screenshots with pure-Node `node:zlib` (supporting all 5 PNG scanline filters: `None`, `Sub`, `Up`, `Average`, `Paeth`) and deduplicates consecutive static frames (`diffRatio <= 0.004`).

### Level B — VLM Rubric Packet (`buildVlmRubricPacket`)
`lint-video-composition.mjs --vlm-rubric` emits a JSON packet containing:
- `uniqueFrames[]`: only visually distinct keyframes (`path`, `t`, `diffRatioFromPrev`, `birchAnchors`).
- `birchAnchors[]`: normalized `[ymin, xmin, ymax, xmax]` coordinates in `0..1000` for every measured element.
- `levelASummary`: deterministic pass/fail counts and high-severity findings.
- `rubricCriteria`: 5 axes scored `0..4` each (**20 max**).

---

## 2. Five-Axis Scoring Rubric (Ship Gate: `>= 16/20` & `0` High Findings)

| Axis | 0–1 (Reject & Patch) | 2–3 (Needs Polish) | 4 (Ship Ready) |
| --- | --- | --- | --- |
| **1. Composition & Safe Zones** | Element clipped by `safeZone` / `captionZone`, or HUD collision | Minor imbalance or tight margin near Shorts UI (`y > 1360`) | Clean framing, zero collisions, clear `safeZone` margins |
| **2. Contrast & Legibility** | Low text contrast, busy background behind caption | Readable on most frames, slight scrim weakness on highlight | Crisp contrast across all keyframes, balanced hierarchy |
| **3. Motion Physics & Pacing** | Frozen consecutive frames, linear robotic easing | Movement visible, slight hold > `2.5s` on Shorts | Distinct progression, spring/overshoot physics, tight pacing |
| **4. World-Space Zero Drift** | `#click-ripple` detaches from `#cursor-anchor-pin` under tilt | Minor `1–2px` jitter on fast zoom | `0 px` drift across 3D `rotateX`/`rotateY` and pull-backs |
| **5. Anti-AI-Slop & Craft** | Blank `<canvas>`, `.cursor-badge` clutter, generic neon slop | Clean structure, minor decorative noise | Purposeful visual metaphor, tactile depth, live rendering |

---

## 3. Defect → Deterministic Patch Map

| Level A / VLM Finding | Root Cause | Immediate Fix |
| --- | --- | --- |
| `safe-zone-overflow` | Unclamped `translate3d` or oversized font in `9:16` | Clamp within `FORMATS[fmt].safeZone` (`y: 150..1360` in `9:16`) |
| `caption-zone-overflow` | Subtitle box wider than `x: 54..930` or lower than `y: 1580` | Constrain `#caption-pill` to `FORMATS[fmt].captionZone` |
| `hud-element-collision` | `#callout-pill` placed over `#hero-title` or `#caption-pill` | Clamp `pillY` away from title/caption bands |
| `cursor-anchor-drift` | 2D `sx * zoom + tx` math instead of `getBoundingClientRect()` | Move `#cursor-anchor-pin` & `#click-ripple` inside `#camera` |
| `blank-webgl-canvas` | Missing `preserveDrawingBuffer: true` or missing `uTime` draw in seek | Enable `preserveDrawingBuffer: true` and render inside `applyFrameAt(t)` |
| High duplicate ratio | Timeline frozen or `window.__seekAsync` not wired to `applyFrameAt` | Verify `window.__timelines[id]` and `window.__seekAsync(t)` update DOM |

---

## 4. CLI Usage

```bash
node "<skill_dir>/scripts/inspect-video-keyframes.mjs" ./build/16-9.html --timestamps 0,0.8,1.6,2.4,3.2 --out-dir ./build/qa --vlm-rubric --json
node "<skill_dir>/scripts/lint-video-composition.mjs" ./build/16-9.html --vlm-rubric --snapshot 0,0.8,1.6,2.4,3.2 --out-dir ./build/qa --json
```
