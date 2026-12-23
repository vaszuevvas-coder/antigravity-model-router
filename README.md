<p align="center">
  <img src="assets/banner.svg" alt="The Tunnel v4.13.4 — Engineering Cockpit &amp; Advisory Model Router for Google Antigravity" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/release-v4.13.4-2dd4bf?style=flat-square&labelColor=121316" alt="Release v4.13.4" />
  <img src="https://img.shields.io/badge/node-%3E%3D22_ESM_(0_deps)-38b2ac?style=flat-square&labelColor=121316" alt="Node 22 ESM Zero Dependencies" />
  <img src="https://img.shields.io/badge/skills-11_core-d48c57?style=flat-square&labelColor=121316" alt="11 Core Skills" />
  <img src="https://img.shields.io/badge/tests-271_suites-2dd4bf?style=flat-square&labelColor=121316" alt="271 Automated Test Suites" />
  <img src="https://img.shields.io/badge/UI-EN_%2F_RU-3b82f6?style=flat-square&labelColor=121316" alt="Bilingual EN and RU" />
</p>

# The Tunnel `v4.13.4` — Local Engineering Cockpit for Google Antigravity

> **Zero-dependency (`Node.js >=22` ESM) local engineering layer for Google Antigravity:** sub-millisecond **In-RAM MCP context slicing**, **Shadow Worktree & Turn Time-Machine**, **WebGL2 Interactive Project Map**, and **advisory 3D model routing** (`Breadth × Depth × Risk`).

---

## Core Engineering Pillars

### 1. In-RAM MCP Context Engine (`core/ram/`)
- Keeps your active workspace hot in memory (adaptive `4–32 GB` budget) to answer `ram_search`, `ram_slice`, `ram_graph_query`, `ram_batch_query`, and `ram_context_pack` in `<1 ms` with zero disk I/O or subprocess spawn overhead.
- Combines **BM25F + Trigram** lexical search, **AST symbol slicing & 1-hop call graphs**, **LongCodeZip** knapsack folding, and a multi-core **CPU worker pool** (`node:worker_threads`) for zero-VRAM `<15 ms` cross-reranking and log compression.
- Optional **local Ollama GPU copilot** (`gemma4:12b` + `qwen3-embedding:0.6b` Int8 MRL-512) offloads large log distillation and semantic code search at `0` cloud tokens.

### 2. Shadow Worktree & Turn Time-Machine (`core/shadow-guard.mjs`, `core/shadow-worktree.mjs`)
- **Turn-bound atomic rollback:** tracks modified files per agent turn so broken refactors can be reverted cleanly in one click.
- **Detached git sandboxes:** isolates risky multi-file experiments and parallel work inside dedicated git worktrees without touching your primary working copy.
- **Post-edit safety net:** runs syntax checks, contract/blast-radius checks, LSP diagnostics, `.agentignore` + secret redaction (`core/security-guard.mjs`), and SQLite episodic memory (`core/knowledge-hub.mjs`).

### 3. WebGL2 Interactive Project Map (`?view=graph`)
Explore real module dependencies, transitive impact waves, dependency cycles, and AST symbol call graphs directly from RAM — scaling smoothly to **25,000 nodes** via **Barnes-Hut `O(N log N)` + WebGL2 Instanced Rendering**.

<p align="center">
  <img src="docs/media/demo-project-map.gif" alt="Live Interactive Project Map — Folders, Files, Blast & Diff, Hotspots, Cycles & AST Symbols" width="100%" />
</p>

| Blast &amp; Diff Wave (`1–3 hops`) + Context Cart | AST Symbol Call Graph (`RamMemoryEngine`) |
| :---: | :---: |
| <img src="docs/media/project-map-blast.png" alt="Project Map Blast & Diff Lens and Context Cart" width="100%" /> | <img src="docs/media/project-map-symbols.png" alt="Project Map AST Symbol Call Graph" width="100%" /> |

- **5 Engineering Lenses:** **Architecture** (layer columns & cluster hulls), **Blast & Diff** (1–3 hop impact wave + live `git diff`), **Cycles** (`Tarjan SCC` + orphan detection), **Hotspots** (Git churn × coupling), and **Path A→B** (`Shift+click` shortest chain).
- **Context Cart & Drill-Down:** Folders → Files → AST Symbols drill-down, interactive Minimap, 1-click `@file:` context cart with token budget, and **Mermaid (`MMD`) / PNG** export.

---

## Advisory 3D Model Routing & Sidecar Cockpit (`EN / RU`)

### 3D Task Triage (`Breadth × Depth × Risk`)
| Task Grade | Recommended Power | Advisory Rationale |
| :--- | :--- | :--- |
| **`S / M` Routine** | `Helium · Medium` | Direct `1–3` file edits (`-40%` output tokens vs Hydrogen; Hydrogen compatible) |
| **`L` Multi-File** | `Orchestrator (Neon · High)` | Broad multi-file work with planner-worker coordination and explicit `decisionWhy` trace |
| **`XL` / Critical-Blast** | `Neon · High/XHigh` or `Carbon · High` | Dense (`>=450L`), fragile, security-sensitive, or cross-subsystem changes |

> Includes **1-line `decisionWhy` explanations** (combining 3D scope, Bayesian file fragility, quota burn-rate pacer, and circuit breaker status), **AGY 2.35+ Split-Turn Model-Switch Handoff**, and **Implicit Cache prefix stability**.

<p align="center">
  <img src="docs/media/cockpit-showcase.png" alt="The Tunnel v4.13.4 — Sidecar Control Panel (Live Capture)" width="100%" />
</p>

- **Bilingual Sidecar Control Panel (`EN ↔ RU`):** Modular tabs (`cockpit / behavior / economy / hardware / bugs / memory / settings`), Lite Mode, adaptive scaling (`90%–130%`), and built-in GitHub plugin updater.
- **Smart Composer:** `@file:`, `@symbol:`, `@git:diff`, and `@error:last` context chips, optional local Ollama Vision screenshot audit, voice dictation, and `0-token` pre-commit verification.
- **Guard Dock & Health-Doctor:** Real-time status for background sentinel checks, security audits, learned instincts, fragile files, stale lock/worktree cleanup, and rotating NDJSON debug logs.

<details>
<summary><b>▶ View 30-Second Demo &amp; Panel Walkthrough</b></summary>
<p align="center">
  <a href="docs/media/the-tunnel-demo-v4.mp4">
    <img src="docs/media/hero-showcase.gif" alt="The Tunnel v4 — 30-second live extension showcase (EN + RU)" width="100%" />
  </a>
  <br/>
  <sub>
    <a href="docs/media/the-tunnel-demo-v4.mp4">Repo MP4</a> ·
    <a href="docs/demo/index.html">Interactive Web Player</a>
  </sub>
</p>
<p align="center">
  <img src="docs/media/demo-cockpit.gif" alt="Live Sidecar Control Panel Walkthrough (780px Working Width)" width="780" />
</p>
</details>

---

## 11 Built-in Core Skills (`skills/`)

The core distribution ships **11 built-in skills** focused strictly on software engineering, debugging, auditing, and browser/CLI automation:

`model-router` · `context-fork` · `deep-stress-auditor` · `ast-codemod-refactor` · `program-slicer-ocd` · `delta-bug-minimizer` · `skill-architect` · `github-publish-guard` · `ui-ux-design-system` · `playwright-cli` · `cli-anything-harness`

*(Specialized media/domain packs such as video rendering, VJ shaders, game systems, binary localization, and R&D harvesting live in the optional companion package `antigravity-extra-skills` and are discovered automatically when installed.)*

---

## Architecture, Trade-offs & Safety

- **100% ToS-safe advisory layer:** The Tunnel runs strictly through official Google Antigravity plugin, hook, sidecar, and MCP interfaces. It advises on model selection, compresses context locally, and guards workspace hygiene — it never intercepts API traffic, spoofs accounts, or bypasses model quotas or access controls.
- **Why zero-deps Node.js ESM instead of `ripgrep` / `tree-sitter`:** Zero external npm or native binary dependencies means one-command installation across Windows, macOS, and Linux without C++/Rust toolchains or ABI rebuild failures, plus `<1 ms` in-RAM slices and dependency queries without spawning external processes on every hook call.
- **Known trade-off:** Google Antigravity's plugin, hook, and sidecar APIs evolve quickly. Core hook/UI/IPC contracts are defended by **271 automated test suites** (`node:test`) and cross-platform GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`).
- **Local-only security boundary:** Sidecar and RAM daemon bind strictly to loopback (`127.0.0.1`) with per-session token authentication, `AsyncLocalStorage` isolation, `.agentignore` rules, and secret redaction.

---

## Quick Start (Windows, macOS & Linux)

### Option 1 — Cross-Platform CLI (Recommended · Requires Node.js `>=22.0.0`)
```bash
git clone https://github.com/vaszuevvas-coder/antigravity-model-router.git
cd antigravity-model-router
node install.js
```
Restart **Google Antigravity** (or reload the sidecar panel) to activate hooks, In-RAM MCP, and the sidecar panel.

### Option 2 — Windows 1-Click Installer (`Setup.exe`) & Portable `.zip`
- Download `The-Tunnel-v4.13.4-Setup.exe` or `The-Tunnel-v4.13.4.zip` from [GitHub Releases](https://github.com/vaszuevvas-coder/antigravity-model-router/releases/latest).
- Auto-detects OS locale (`en` / `ru`, overridable via `--lang=en|ru` or `TUNNEL_LANG`).
- **Safe Upgrades:** `install.js` preserves live `router-state.json` (with automatic backup), removes orphaned plugin files without touching `.cache` or external skills, and updates `mcp_config.json`.

---

## Project Structure & CLI

```text
antigravity-model-router/
├── plugin.json                # Plugin manifest (The Tunnel v4.13.4)
├── package.json               # Scripts: test, build:ui, check:ui, audit, audit:github, lint:skills, pack
├── router-state.json          # Clean portable default router & guardrail template
├── hooks.json / mcp_config.json
├── install.js                 # Cross-platform safe installer
├── core/                      # Modular Node.js >=22 ESM engines (gpu/, progress/, ram/)
├── sidecars/panel/            # Control Panel & WebGL2 Project Map
├── skills/                    # 11 built-in skills & deterministic scripts
├── tests/                     # 271 automated test suites (node:test)
├── docs/                      # Media captures & interactive HTML5 demo
└── rules/ / agents/           # Autopilot rules (AGENTS.md) & @verifier agent
```

<details>
<summary><b>🛠️ Developer &amp; CLI Commands (<code>core/router-cli.mjs</code> &amp; <code>npm scripts</code>)</b></summary>

```bash
# Verification & release build
npm run check:ui             # Verify sidecars/panel/ui.html matches ui-src/
npm test                     # Run all 271 automated test suites (node:test)
npm run lint:skills          # Strict validation of all 11 built-in skills
npm run audit:github         # Pre-publish privacy, policy & metadata parity audit
npm run pack                 # Build Setup.exe + portable .zip + SHA256SUMS.txt in dist/

# Router CLI utilities
node core/router-cli.mjs status
node core/router-cli.mjs usages <symbol> [dir]
node core/router-cli.mjs slice <file> <symbol> [focusLine]
node core/router-cli.mjs codemod --find <old> --replace <new> [--word] [--dry-run]
node core/router-cli.mjs debt [dir] [--json]
node core/router-cli.mjs spec (list | show <slug> | propose|apply|archive <slug>)
node core/router-cli.mjs backup [path] / restore [path]
```

</details>

---

## Security & License

- **Security:** See [SECURITY.md](SECURITY.md) for loopback-only architecture guarantees and vulnerability reporting.
- **Changelog:** Full release history in [CHANGELOG.md](CHANGELOG.md) (EN) and [CHANGELOG.ru.md](CHANGELOG.ru.md) (RU).
- **License:** Source-Available & Commercial Royalty License ([LICENSE](LICENSE)) — **free to download and use** for personal, educational, and development workflows. Commercial sale, paid redistribution/forks, or bundling into paid products/SaaS requires prior written agreement with **Vasili Zuev** (`https://github.com/vaszuevvas-coder`).
- **Created by Vasili Zuev**.
