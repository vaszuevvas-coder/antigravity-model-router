# Video Directing, Retention Pacing & Visual Metaphor Rules

Use these pacing, cut, and metaphor benchmarks across all 4 video formats (`product-demo`, `viral-shorts`, `youtube-essay`, `cinema-promo`) so programmatic compositions retain viewers like top human motion studios.

---

## 1. Format Retention & Pacing Benchmarks

| Format | Opening Hook (`0–3s`) | Max Static Hold | Cut / Beat Cadence | Ending Rule |
| :--- | :--- | :--- | :--- | :--- |
| **`viral-shorts` (`9:16`)** | Pattern interrupt `<= 1.0s`; zero logo intros or greetings | `<= 2.2s` | Visual shift every `1.4–2.2s` | Seamless loop clause back to `0.0s` (no verbal CTA) |
| **`product-demo` (`16:9` / `9:16`)** | Outcome / pain frame immediately at `0.0s` | `<= 3.2s` | Camera zoom, pop-out, or UI action every `2.0–3.2s` | Full-stage pullback + KPI lock |
| **`youtube-essay` (`16:9` Vox / Kurzgesagt)** | Visual question or map/data contradiction in `0–3s` | `<= 4.5s` (only with `>= 2` camera/DrawSVG micro-moves) | Major beat shift `2.0–4.5s`; `patternInterrupt` every `15–30s` | Narrative payoff tying back to opening visual |
| **`cinema-promo` (`16:9`)** | Atmospheric 3D / shader impact + sub-drop at `0.0s` | `<= 2.8s` | Whip-pan / match-cut every `1.8–3.0s` | Clean studio lockup (`0` top bars/clutter) |

---

## 2. Visual Metaphor Over Text-Wall Slides

Never turn a video into a PowerPoint deck read aloud:
- **Word cap per graphic beat:** keep on-screen headline/callout cards to `<= 18` words (`2–5` words for `9:16` Shorts overlays; `2–4` words per karaoke caption chunk).
- **Show the mechanism, not bullets:** replace bulleted feature lists with visual metaphors (e.g., 3-axis routing lanes, exploding 3,000-line file collapsing to a 25-line slice, split-screen `clip-path` wipe, animated Vox map route).
- **Tabular figures:** every animated KPI counter MUST set `font-variant-numeric: tabular-nums` so digits never jitter horizontally.

---

## 3. Editorial Cut Grammar (`J-Cut`, `L-Cut`, `Match-Cut`) & Audio Cadence

- **`J-Cut` (`audioLeadMs: 250–600`):** bring the next scene's voiceover or riser SFX in `0.25–0.6s` *before* the visual cut to pull viewer attention seamlessly across act boundaries.
- **`L-Cut` (`audioTailMs: 250–500`):** let ambient/SFX tail or final spoken syllable carry smoothly into the start of the next visual beat.
- **`Match-Cut`:** align outgoing motion vector (`whip-pan` X/Y or zoom scale trajectory) with the incoming scene's initial velocity (`computeVelocityBlurPx` peak at cut frame).
- **Zero-stretch Russian VO budget:** target `~2.1–2.4 words/sec` (`36–44` words per `20s` Short) so `gemini-3.8-flash-tts` single-take WAV stays locked at `atempo = 1.000` (hard ceiling `<= 1.02` WSOLA).

---

## 4. Purposeful Pointer Discipline (No Decorative Cursor)

- **UI Clicks Only:** Render `#cursor` and `#click-ripple` **only** when a scene performs a real interface interaction (`ui-spotlight` or explicit `beat.cursor: true` in Storyboard JSON).
- **Never Float Over Non-UI Stages:** Keep `showCursor: false` (opacity `0`) on `editorial-doc-map`, `webgl-shader-stage`, `hybrid-broll-overlay`, `before-after`, `feature-tour`, and non-interactive `apple-bento-morph` beats—never fly a pointer across a map, shader, or cinema shot just to create fake motion.
- **Real Control Target:** Whenever a pointer is active, bind its landing coordinates and `#click-ripple` to the real `[data-role="cta-btn"]` / `#cta-btn` center via `getBoundingClientRect()` rather than an arbitrary background point.

