# Deterministic Data Charts, Popup Stacks & Marker Callouts

Zero-dependency built-in archetypes (`motion-rig-kit.mjs` + `director-storyboard.mjs`) and deterministic recipes for external motion libraries (`Vizzu`, `D3.js`, `Rough Notation`, `Motion Primitives` / `Magic UI`).

---

## 1. Built-in Zero-Dep Storyboard Archetypes

### `data-chart-morph`
Animated column bars (`scaleY` stagger from `0.05 -> 1.0`, never `scale(0)`) + SVG trend polyline (`stroke-dashoffset` draw-on) + `#kpi-counter`.
```json
{
  "id": "revenue-growth",
  "archetype": "data-chart-morph",
  "durationSec": 3.2,
  "title": "Latency Dropped 4x",
  "visualMetaphor": "RAM Slicer vs Cold Read",
  "chartData": [
    { "label": "Baseline", "value": 92, "display": "920 ms" },
    { "label": "Cached", "value": 48, "display": "480 ms" },
    { "label": "RAM Slice", "value": 14, "display": "14 ms", "highlight": true }
  ]
}
```

### `ui-popup-stack`
Spring-eased notification/toast stack (`translate3d` + `scale(0.92 -> 1.0)`) connected by an Animated Beam SVG (`stroke-dashoffset`).
```json
{
  "id": "pipeline-events",
  "archetype": "ui-popup-stack",
  "durationSec": 3.0,
  "title": "Autopilot Pipeline",
  "visualMetaphor": "Sequential Event Beam",
  "popups": [
    { "badge": "Trigger", "title": "Scope Scouted", "meta": "3 files isolated in RAM" },
    { "badge": "Guardrail", "title": "Blast Radius Safe", "meta": "Zero contract drift" },
    { "badge": "Outcome", "title": "MP4 Rendered", "meta": "60 fps deterministic pass", "accent": true }
  ]
}
```

### `editorial-callout-board`
Fixed-geometry SVG highlighter (`scaleX`), hand-drawn circle (`rough-circle`), and curved underline (`rough-underline`) with zero per-frame jitter.
```json
{
  "id": "key-takeaway",
  "archetype": "editorial-callout-board",
  "durationSec": 3.0,
  "title": "Why Deterministic Motion Matters",
  "visualMetaphor": "Marked Thesis & Metric",
  "annotations": {
    "lead": "Every frame remains",
    "highlight": "100% seek-locked",
    "metricLabel": "Outline drift",
    "metricValue": "0.00 px",
    "takeaway": "No requestAnimationFrame or Math.random() flicker."
  }
}
```

---

## 2. Deterministic External Library Recipes (Advanced Scenes)

When a scene needs full narrative chart morphing or custom data layouts beyond the 3 built-in archetypes, bind every library strictly to `window.__timelines[id]` / `window.__seekAsync(sec)`:

### A. Vizzu (Narrative Chart-to-Chart Morphing)
- Drive Vizzu via a paused animation handle and seek normalized progress `p` in `[0, 1]`:
```js
const anim = chart.animate(targetConfig, { duration: 1.8 });
const ctrl = await anim.activated;
ctrl.pause();
// Inside seek(sec):
ctrl.seek(`${(clamp((sec - startSec) / 1.8, 0, 1) * 100).toFixed(2)}%`);
```

### B. D3.js (Pure Interpolators Without `.transition()`)
- Never call `selection.transition()` (wall-clock async). Compute scales/paths synchronously from `p = easeInOutCubic((t - start) / dur)`:
```js
const yInterp = d3.interpolateNumber(yZero, yTarget);
bar.setAttribute('y', yInterp(p));
```

### C. Rough.js / Rough Notation (Mandatory Fixed `seed`)
- Always pass a constant integer `seed` (e.g., `{ seed: 42, roughness: 1.3 }`) or pre-bake SVG paths at init time and animate `strokeDashoffset` deterministically. Without a fixed `seed`, every rendered frame re-randomizes stroke wobble and flickers violently.

### D. Motion Primitives & Magic UI Patterns (Popups, Beams, Odometer)
- **Morphing Popups**: animate `transform: translate3d(...) scale(0.92 -> 1.0)` + `opacity`; avoid animating `width`/`height`/`top`/`left`.
- **Animated Beam**: render two stacked `<path>` elements (muted dashed base + bright accent `stroke-dasharray` / `stroke-dashoffset` driven by `t`).
- **Avoid `Chart.js` default animations**: its internal `requestAnimationFrame` loop skips frames under headless capture; disable native duration (`duration: 0`) or prefer `D3.js` / `Vizzu` / `data-chart-morph`.
