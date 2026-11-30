# Unified Storyboard / Director JSON Schema (`16:9` + `9:16`)

`director-storyboard.mjs` compiles one declarative Storyboard IR into both **`16:9` (`1920×1080`)** and **`9:16` (`1080×1920`)** deterministic HTML compositions plus a unified stereo SFX cue manifest compatible with `compose-video-sfx.mjs`.

---

## 1. Canonical JSON Schema (`scenes[]` IR)

```json
{
  "meta": {
    "id": "tunnel-shorts-demo",
    "title": "The Tunnel Smart Routing",
    "formatArchetype": "viral-shorts",
    "aesthetic": "apple_bento",
    "theme": "minimal-dark-studio",
    "fps": 30
  },
  "voiceover": {
    "language": "ru",
    "targetWps": 2.2,
    "script": "Забудьте про слив квоты на чтение огромных файлов..."
  },
  "scenes": [
    {
      "id": "hook-01",
      "startSec": 0.0,
      "durationSec": 2.0,
      "format": "9:16",
      "visualType": "motion_graphic",
      "archetype": "apple-bento-morph",
      "cameraMove": "tilt_3d",
      "onScreenText": "35% меньше токенов",
      "subtitle": "Мгновенный AST-срез из RAM",
      "visualMetaphor": "Bento-ячейка сжимает 3000 строк в 25-строчный срез",
      "voiceoverText": "Хватит сжигать квоту.",
      "targetXNorm": 0.62,
      "targetYNorm": 0.54,
      "zoom": 1.45,
      "rotateX": 4,
      "rotateY": -5,
      "tier": "tier1",
      "transition": { "type": "j-cut", "audioLeadMs": 320, "audioTailMs": 0 },
      "sfxCues": [{ "offsetSec": 0.05, "type": "scene_impact", "label": "hook_hit" }],
      "broll": { "provider": "none", "durationSec": 0, "src": "", "prompt": "" }
    }
  ]
}
```

## 2. Field Rules & Guardrails

- **`scenes[]` (alias `beats[]`)**: required fields normalized by `normalizeStoryboardIr()`: `id`, `startSec`, `durationSec`, `format` (`'16:9' | '9:16'`), `visualType` (`'live_ui' | 'motion_graphic' | 'kinetic_type' | 'ai_broll'`), `cameraMove`, `onScreenText`, `voiceoverText`, `sfxCues[]`.
- **`meta.formatArchetype`:** `'product-demo' | 'viral-shorts' | 'youtube-essay' | 'cinema-promo'`
- **`meta.theme`:** clean WCAG AA presets `'clean-editorial' | 'tactile-light' | 'minimal-dark-studio' | 'bento-product'` (plus legacy presets).
- **Retention & Rhythm:** `0.0–2.5s` must open with an active hook (slow logo intros forbidden), visual accent shifts every `1.5–2.2s`, `product-demo` mix `>=40% live_ui / >=35% motion_graphic / <=25% kinetic_type`, static screenshot slideshows rejected.
- **`9:16` Safe-Zones & Subtitles:** keep graphics inside `x: 42..960, y: 150..1360` and split captions into `2–4` word chunks (`chunkShortSubtitles`).
- **`ai_broll` Rule:** generative T2V/I2V clips are background-only (`renderUiText: false`); never ask AI video to render small UI or text.
- **`voiceover`:** validated against total duration so `estimatedAtempo <= 1.02`.
- **`tier` & `broll.provider`:** `'tier1'` (`$0`) or `'tier2'` (`veo-3.1`, `veo-3.1-fast`, `runway-gen4.5`, `kling`, `comfyui-ltx`, `rive`), audited by `--estimate-cost`.

## 3. CLI Usage

```bash
node "<skill_dir>/scripts/director-storyboard.mjs" --sample viral-shorts --out-dir ./build --estimate-cost --json
node "<skill_dir>/scripts/director-storyboard.mjs" --input ./storyboard.json --formats 16:9,9:16 --out-dir ./build --json
```
