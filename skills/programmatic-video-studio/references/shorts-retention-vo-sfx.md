# Vertical Shorts / Reels Retention, Voiceover Prosody & 3D Sound Design

## 1. 20-Second High-Retention Structure (PAS + Loop)
- **0.0–2.5s | Pattern-Interrupt Hook**: Open mid-action on a stark visual conflict or metric shock plus a bold 3–6 word on-screen hook; omit greetings (`"Привет"` / `"Hey guys"`) and intro logo cards because viewers swipe within 1.5s if nothing changes.
- **2.5–6.5s | Single Visceral Pain Point**: Isolate one concrete failure or wasted cost and illustrate it visually; shift framing, scale, or visual layer every `1.5–2.2s` so static screens never stall attention.
- **6.5–16.8s | Live Product Proof**: Cut directly into real interactive UI / code / telemetry with purposeful camera zooms, cursor paths, and instant numeric proof; strip filler words (`"в целом"`, `"просто"`, `"базово"`).
- **16.8–20.0s | Payoff & Seamless Loop (`>100%` APV)**: End with a concise payoff and an unfinished syntactic/visual bridge (`"...и ты забудешь, как"` -> `0:00 "...нейросеть сжирает..."`) instead of a verbal `"Ставь лайк и подписывайся"`, because verbal CTAs cause exit spikes right before replay. Put follow-up links in an on-screen pill or pinned comment.

## 2. YouTube Shorts & Reels Safe Zones (`1080×1920`)
- Keep primary action, UI frames, and headline cards within `x: 42..960`, `y: 150..1360`.
- Place kinetic 2–4 word `WordBoundary` karaoke captions inside `x: 54..930`, `y: 1370..1580` so right-rail action icons (`x > 940`) and bottom metadata overlays (`y > 1600`) never occlude subtitles.
- Highlight semantic keywords (metrics, pain words, solution terms) with high-contrast accent colors (`>= 7:1` contrast on dark pill backdrop).

## 3. Russian Voiceover Stress, Pronunciation & Prosody (`gemini-3.8-flash-tts` / `edge-tts-v2.mjs`)
- **Primary Engine (`gemini-3.8-flash-tts` + Voice Design)**: When `GEMINI_API_KEY` is present, create/reuse a persistent channel `voice_...` ID via `POST /v1beta/voices` (`ensureDesignedChannelVoice`) and pass each beat's acting direction strictly in `annotations: [{ type: "speech_metadata", style }]`, keeping spoken `text` as clean transcript + inline `<short pause>` tags.
- **Word-Level Caption Sync (`gemini-3.5-transcribe`)**: Extract exact word offsets via `gemini-3.5-transcribe` (`transcription_config.mode = { type: "verbatim", timestamp_granularities: ["word"] }`) combined with `detectPcmWavSpeechBoundsMs` so dead air trims cleanly and karaoke words lock to audio.
- **Mandatory `ё` & Lexicon Normalization**: Always restore `ё` (`тяжёлая`, `подберёт`, `всё`, `ещё`, `счёт`, `объём`) and transliterate foreign product/tech terms (`Antigravity` -> `Антигравити`, `The Tunnel` -> `Зэ Таннел`, `WebGL` -> `Веб-Джи-Эль`) before synthesis because omitted `ё` or raw Latin tokens cause mispronunciation.
- **Spoken vs Display Split**: Spell numbers, percentages, and symbols out in `ttsText` (`тридцать пять процентов`, `ноль`) while keeping compact readable numbers in `displayGroups` (`35%`, `0`, `< 1 мс`) with matching `ttsCount` per group.
- **Act-by-Act Prosody**:
  - Hook (`s1`): urgent, intrigued punch with sharp questioning lift at the end.
  - Pain (`s2`): tense, frustrated, crisp emphasis on wasted limit and broken files.
  - Solution (`s3–s4`): energetic, confident reveal with clear numerical emphasis.
  - Loop Outro (`s5`): upbeat, forward-leaning unfinished inflection feeding cleanly back into `s1`.
- **Offline Zero-Key Fallback (`edge-tts-v2.mjs`)**: When `GEMINI_API_KEY` is absent, fall back to Edge Neural TTS v2 (`WordBoundary`) with per-beat `rate`, `pitch`, and punctuation pauses, trimming silence outside `[firstWord.offsetMs - 35ms, lastWord.offsetMs + lastWord.durationMs + 115ms]`.

## 4. Music Bed (`lyria-3.5` / 3-Act Fallback) & Non-Repetitive 3D Sound Design (`compose-video-sfx.mjs`)
- **3-Act Instrumental Score**: Call `lyria-3.5` (`Api-Revision: 2026-05-20`, Paid tier, `"Instrumental only, strictly no vocals"` with act timestamps). When the key is on Free Tier (`429 limit: 0`), fall back automatically to an evolving 3-act 48 kHz stereo synth score (dry sub-drop + dark pad on Hook -> filtered tension pulse on Pain -> 4-bar evolving `Dm9/Bbmaj7/Gm9/A7sus4` groove on Solution -> drop-out loop swell), never a static 1-bar loop.
- **Anti-Machine-Gun Rule**: Never fire identical WAV buffers or identical pitch/pan sequentially; rotate `variantIndex` across cues so pitch (`±1..±3` semitones), filter brightness, and stereo placement evolve on every trigger.
- **3D Stereo & Haas Micro-Delay**: Render stereo cues (`stereo: true`) with directional `pan` (`-0.35..+0.35`) and `0.18–0.55 ms` opposite-channel Haas micro-delay plus a gentle stereo harmonic tail so UI clicks and transitions sit in a wide 3D space instead of a flat mono center.
- **Multi-Layer Foley & Mastering**: Pair sub body (`55–160 Hz`) + crisp transient (`0.8–3.5 kHz`) + filtered air/chime layer (`4–10 kHz`) across expressive cues (`sub_drop`, `glitch_snap`, `tension_tick`, `magnetic_snap`, `glass_ping`, `scan_sweep`, `ui_toggle`), sidechain-duck the bed `-10 dB` under voiceover, verify `auditSfxCueVariety(cues)` passes, and master Shorts to `-14 LUFS`, `TP <= -1.2 dBTP`, `0` clipped samples.
