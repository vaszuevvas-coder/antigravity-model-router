# Editorial Documentary Motion (`Vox` / `Kurzgesagt` / `Ali Abdaal`)

Use these rules when crafting `youtube-essay` explainers and `editorial-doc-map` scenes so diagrams feel tactile, legible, and alive rather than static slide decks:

1. **Three-Plane Depth Parallax (`translate3d`):** Separate background grid/texture (`-18 px`), mid-ground vector routes/continents (`-36 px`), and foreground callouts/KPIs (`-56 px`) so slow camera pans feel spatial without expensive WebGL overhead.
2. **Progressive DrawSVG Storytelling:** Reveal routes, timeline arcs, and trend lines via `stroke-dasharray` / `stroke-dashoffset` synchronized to the narrator's clause (`1.2–2.2s`), terminating on a high-contrast pin pop (`evaluateAnticipationOvershoot`).
3. **Micro-Motion Inside Long Beats:** In `youtube-essay`, a 4.0–4.5s explanatory beat stays engaging only when it includes at least `2` continuous visual changes (e.g., parallax pan + DrawSVG line + odometer counter).
4. **Matte Editorial Palette (`tactile-editorial-2026`):** Pair warm charcoal/paper surfaces (`#121316` / `#ece9e2`) with restrained emerald/amber highlights instead of neon cyberpunk gradients.
5. **Headless Manim / Motion Canvas Escalation:** When an essay requires true mathematical curves or complex node-graph choreography, render transparent `WebM VP9 Alpha` (`-t` in Manim CLI) and composite inside `hybrid-broll-overlay`.
