# 4×4 Scene Archetype Catalog (`motion-rig-kit.mjs` + `scene-archetypes.mjs`)

All 10 modular archetypes run inside the World-Space `#camera` rig (`0.00 px` highlight drift via `#cursor-anchor-pin.getBoundingClientRect()`), support `16:9` (`1920×1080`) and `9:16` (`1080×1920`), and switch themes (`dark-tech-glass`, `light-editorial`, `tactile-editorial-2026`).

| Archetype | Aesthetic Fit | Format Fit | Core Mechanism |
| :--- | :--- | :--- | :--- |
| `ui-spotlight` | Dark Tech Glass / Light Editorial | Product Demo, Shorts | 3D hero tilt push-in, spotlight scrim, spring pop-out CTA + specular sheen |
| `before-after` | Any | Product Demo, Shorts | Interactive `clip-path` wipe divider + tabular-nums KPI odometer |
| `feature-tour` | Any | Product Demo, Essay | Lateral `whip-pan` across sequential feature cards (`data-steps="true"`) |
| `apple-bento-morph` | `apple_bento` / `tactile-editorial-2026` | Product Demo, Promo | Staggered Bento grid reveal, focused cell lift, subtle 24 Hz tactile film grain |
| `editorial-doc-map` | `vox_editorial` | YouTube Essay, Explainer | 3-layer `translate3d` SVG parallax + DrawSVG route animation + pin reveal |
| `webgl-shader-stage` | `webgl_rive_3d` | Cinema Promo, Shorts | Deterministic `#version 300 es` GLSL fragment shader driven by `uTime` (zero `rAF`) |
| `hybrid-broll-overlay` | `hybrid_broll` | Cinema Promo, Essay | Frame-synced `<video>` (`window.__seekAsync`) under crisp scrim + vector HUD |
| `data-chart-morph` | `vox_editorial` / `apple_bento` | Explainer, Product Demo | Staggered `scaleY` column bars + SVG trend polyline (`chartData`) + KPI counter |
| `ui-popup-stack` | Dark Tech Glass / Light Editorial | SaaS Demo, Shorts | Spring-eased notification stack + Animated Beam SVG connector (`popups`) |
| `editorial-callout-board` | `vox_editorial` / `tactile-editorial-2026` | YouTube Essay, Explainer | Fixed-seed Rough-style highlighter, circle & underline SVG strokes (`annotations`) |
