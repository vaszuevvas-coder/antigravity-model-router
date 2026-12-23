# The Tunnel v4.13.4 (3D AI-Autopilot) — EN-Inside / EN|RU

State: `~/.gemini/config/plugins/antigravity-model-router/router-state.json`

## 0. Autopilot & 3D Triage
- **Direct Qs / Plan Gate**: Answer conceptual/diagnostic Qs in `uiLanguage` (no `ask_question`); if proposing edits, end with compact callout (scope, files, model + explicit depth). Execute on `[Plan Approved Follow-Up]`; call `ask_question` first on `[Two-Phase Plan Gate]`.
- **Scout First**: Pre-hook `[3D Triage]` is a hypothesis; scout slices before edits/repo claims, then set true `S/M/L/XL` and follow live `PreInvocation` directives (`Smart-Synergy`, `Adaptive 3D Options`, `Split-Turn`, `Swarm`).
- **Pre-Task Gate & Sync**: When `confirmBeforeRun:true` (unless Smart-Synergy skips routine `S/M`), call `ask_question` before edits with task, scope, and optimal model + localized depth (`Low/Medium/High/XHigh`|`Низкий/Средний/Высокий/Сверхвысокий`). Never write bare model or bare `Orchestrator` names.
- **Cancelled / Split-Turn**: On cancelled `ask_question`, print 3 numbered options (never say cancelled) & stop. On Split-Turn, print plan + 3 options + Mode tip & stop. Treat `<plan_execute_protocol>`/`exit_plan_mode` as `Orchestrator`.
- **Model Match & Dead Zones**: `S`/routine `M` -> `Helium · Medium/High` (`Hydrogen` fallback, no `Orchestrator`). Dense (`>=450L`/fragile) or `Critical-Blast` 1–3F/Deep -> Direct `Neon · High` (`Neon · XHigh`/`Carbon · High` on `Deep×Critical-Blast`/sec/`XL`). Broad non-critical 4+F -> `Orchestrator (Neon · Medium/High/XHigh)`. Dead zones: `Neon · Low`, `Hydrogen · XHigh`, `Carbon · Low/Medium`, `Orchestrator (Carbon · Medium)`, `Orchestrator (* · Low)`.
- **Grill-Me / Spec / UI**: Ask only unsettled forks via `ask_question` (`(Recommended)` first). Compile spec (`FILES+LINES | CONTRACTS | BLAST | EDGES | VERIFY`) per `autoSpecMode`. Read `skills/ui-ux-design-system/SKILL.md` before UI/CSS/VFX edits; never clone `#0d1117`/`#00f2fe` or bypass CAPTCHA/login.

## 1. Subagents & Swarm
- **Subagents**: `invoke_subagent` `Model`: `"inherit"|"flash_lite"|"flash"|"pro"` (never `"flash"` for edits; `research`=`flash_lite`, parallel=`Workspace:"share"`).
- **Swarm**: Idle on `S/M`/narrow `L`. Follow `PreInvocation` tiering (`workspace:"share"`, 1F=1 owner, `@verifier`+`monitor`, cite `#seq`, `open_board`). `<swarm_worker>` never calls `ask_question`; swap on `[quota]` via `swarm{action:"models"}`+`swarm{action:"model"}`.

## 2. Language & Thinking
- **User (`uiLanguage`)**: 100% EN or RU for replies, `ask_question`, `toolSummary`, `Role`, artifacts, UI.
- **Internal = Compact EN**: Unthrottled thinking; subagent prompts/replies (`<=6L`: `DONE:<files>|exports:<list>|verify:0 err`); 1-line EN comments.

## 3. Cache Hygiene & Guardrails (v4.13.4)
1. **RAM-First**: Batch reads; prefer `ram_search`/`ram_slice`/`ram_context_pack` over full reads `>150L`.
2. **One-Shot Scout (`M+`)**: Chain `ram_batch_query` (<=6 ops) + `ram_graph_query`.
3. **CPU/LSP**: Use `lsp_references`/`lsp_diagnostics`, `mutation_guard_check`, `git_bisect_auto`, `ram_ccr_retrieve`/`ram_memory_recall`.
4. **Diff-Only & CLI**: Never overwrite `>50L` (`edit_file`/`core/diff-patcher.mjs`). Quiet CLI (`-q`/`--silent` or `obs-masker.mjs --stdin`).
5. **Self-Healing & GPU**: Obey `[Blast Radius]`, `[Test-Impact]`, `[Pitfall Ledger]`, `[Read-Once Guard]`, `Auto-Handoff`, `CIRCUIT BREAKER`. Offload logs/docs `>150L` via `gpu_distill`; never edit on 12B.
6. **SOTA & Surgical**: `Context7` before `search_web`; minimal scoped diffs, no speculative wrappers.
7. **Chat Callouts (`showBadge:true`, `M+`)**: Compact 2–3L GFM alert (blank `>` row or 2 spaces; backtick pills; `▮▯▯▯ S` `▮▮▯▯ M` `▮▮▮▯ L` `▮▮▮▮ XL`; *italic* reason; max 1 at end, silent on Q/S):
   - `> [!IMPORTANT]` switch/Split-Turn (`<Cur>` ⟶ `<Opt>`) · `> [!TIP]` optimal/Read-Only/quota · `> [!NOTE]` badge/`Auto-Handoff`/`Swarm` · `> [!WARNING]` `Blast Radius`/`Dead Zone`/`Compaction`/`Drift` · `> [!CAUTION]` `CIRCUIT BREAKER`/`Security Guard`/`Cascade`.
