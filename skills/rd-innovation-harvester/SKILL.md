---
name: rd-innovation-harvester
description: Autonomous multi-wave R&D innovation harvester (scripts/run-rd-harvester.py) via run_workflow. Use when asked to research improvements, brainstorm roadmap upgrades, scout SOTA web practices, or generate a curated innovation report grounded in repo files and Non-Goals.
---

# R&D Innovation Harvester

Autonomous multi-phase research pipeline (`run_workflow`) that inventories the repository, scouts current web engineering/UX practices across parallel tracks, verifies ideas against real source files and `AGENTS.md` Non-Goals, filters hype via the Skeptical Architect gate, and outputs a Russian engineering roadmap report.

## 1. Quick Launch (`run_workflow`)
Invoke `run_workflow` with `ScriptPath` set to `<skill_dir>/scripts/run-rd-harvester.py` (resolved to the installed plugin or workspace path):
- **Default deep run (20–30 min, 2 web waves, double critique):**
  ```json
  {
    "ScriptPath": "<skill_dir>/scripts/run-rd-harvester.py",
    "Description": "Autonomous R&D innovation harvest (deep)",
    "Args": { "depth": "deep" }
  }
  ```
- **Optional `Args`:**
  - `depth`: `"deep"` (default, 5 tracks + Wave 2 deep-dive + double critique), `"balanced"` (4 tracks, single web wave + double critique), or `"express"` (2 tracks, rapid shortlist).
  - `focus`: string narrowing research (e.g., `"UI панели и экономия токенов"`).
  - `output_path`: custom Markdown output path (default: `<target_dir>/docs/rd-reports/<YYYY-MM-DD>-rd-innovations.md`).
  - `tracks`: custom list of track objects or track titles.
  - `max_ideas_per_track`: integer cap per track (default `6` for `deep`, `5` for `balanced`, `3` for `express`).

## 2. Pipeline Architecture & Checkpoints
1. **Manifest + Phase 1 (`flash_lite`)**: Maps `core/`, `sidecars/panel/`, `skills/`, and `AGENTS.md` Non-Goals so later agents never propose duplicates.
2. **Phase 2 & 3 (`flash`, `type_name="self"`)**: Runs parallel `search_web` tracks (Wave 1 + Wave 2 deep-dive in `deep` mode) because `research` subagents lack web access; saves JSON checkpoints after each wave in `~/.cache/rd-harvester/`.
3. **Phase 4 (`inherit`)**: 4A verifies file paths and existing analogs via `ram_search`/`ram_slice`; 4B applies the 4-question Skeptical Architect anti-hype filter and rejects 50–75% of weak ideas.
4. **Phase 5 (`inherit`)**: Writes the final Russian Markdown report (`Quick Wins`, `Core Architecture`, `UI/UX`, `Innovative Bets`, plus `Rejected`) to `output_path`.

## 3. Guardrails & Verification Gate
- **Read-only boundary**: All workflow agents inspect files and search the web read-only; no source code edits or `ask_question` prompts occur inside the pipeline.
- **Fault isolation**: Every `parallel()` call runs through `safe_run_agent` with retry and fallback so a single worker failure preserves prior checkpoints.
- **Verification**: Validate SKILL.md via `node skills/skill-architect/scripts/audit-skill.mjs skills/rd-innovation-harvester` and `node --test tests/rd-innovation-harvester.test.mjs`.
