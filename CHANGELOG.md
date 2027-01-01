# Changelog — **The Tunnel**

> **Language:** **English** | [Русский](CHANGELOG.ru.md)

All notable changes to **The Tunnel** (`antigravity-model-router`) are documented in this file in accordance with [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [SemVer](https://semver.org/).

> The timeline from `v3.8.0` to `v4.14.6` was reconstructed from development logs and verified against the codebase (`11` built-in core skills and `278` automated test suites).

---

## [4.14.6] — 2027-01-01

### Fixed & Hardened (Panel Host Watchdog, Async GPU Probes & UI Hydration Auto-Recovery)
- **Resilient sidecar host watchdog & structured shutdown diagnostics (`a0e4d53`)**:
  - Extended `startSidecarHostWatchdog` in [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs) with backward-compatible safeguards: `parentFailThreshold` (`parent_probe_retry` before `parent_dead`), `probeTimeoutMs`, `neverReachableFailures`, event-loop lag skipping (`eventLoopLagGraceMs`, `maxConsecutiveLagSkips`, `ls_probe_lag_skip`), diagnostic `meta` passed to `onHostLost(reason, meta)`, and `parentFailures` / `lsLagSkips` in `getState()`.
  - Tuned production watchdog settings in [sidecars/panel/server.mjs](sidecars/panel/server.mjs) (`intervalMs: 12000`, `probeTimeoutMs: 4500`, `maxConsecutiveFailures: 6`, `neverReachableFailures: 8`, `parentFailThreshold: 2`, `eventLoopLagGraceMs: 1500`), added structured shutdown logging in `triggerSidecarExitCleanup` to `stderr` and `debug-log.ndjson`, a `shutdownStarted` re-entrancy guard, `safeErrorString()` for Symbol/null-prototype throws, and `uncaughtException` / `unhandledRejection` handlers.
- **Non-blocking async GPU probing on hot telemetry paths**:
  - Added deduplicated, timeout-safe `probeNvidiaGpuAsync` (and `_setNvidiaExecFileAsyncForTest`) in [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs) with shared `nvidiaProbeCache`, preservation of cached NVIDIA state on timeout, and a short 2 s cold-boot fallback TTL instead of blocking on synchronous `probeAnyGpu()`.
  - Re-exported `probeNvidiaGpuAsync` from [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs) and [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs), and switched `getGpuStatusSnapshot`, `enforceVramCapInOllama`, `startGpuCascadePull`, `safeGetGpuStatus`, and `collectHwLiveFast` ([sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs)) to await it with mock-safe fallback.
- **UI initial hydration auto-recovery & compact reconnect indicator**:
  - Added `_initialStateHydrated`, backoff retries (`INITIAL_HYDRATE_BACKOFF_MS = [1500, 3000, 5000]`), and `PANEL_RECONNECT_ERROR_THRESHOLD = 3` in [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), wired into `refreshAll`, `pollTelemetryTick`, and `pollHwLiveTick` ([sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)) while honoring `wsEpoch`/`_refreshAllSeq` guards and preserving last valid pills on transient failures.
  - Updated `flashStatus` to honor `durationMs`, restored `preReconnectText`/`preReconnectTitle` on reconnect clear, used compact non-truncating pill labels (`RAM/GPU/CPU · Sync…` / `Связь…`) while keeping full `Reconnecting…` / `Переподключение…` status in `#statusPill`, `#panelStatusToast`, and tooltips, cleared retry timers on `beforeunload` ([sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js)), and bypassed the `15 s` throttle on `visibilitychange` / `online` ([sidecars/panel/ui-src/js/06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)); rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Expanded regression coverage in [tests/ram-hook-broker.test.mjs](tests/ram-hook-broker.test.mjs), [tests/core-wave02-p1-regressions.test.mjs](tests/core-wave02-p1-regressions.test.mjs), and [tests/wave-05-sidecars-ui-core-regressions.test.mjs](tests/wave-05-sidecars-ui-core-regressions.test.mjs).

---

## [4.14.5] — 2027-01-01

### Added & Improved (Global TS7 LSP, `oxlint` Sandbox & Minimalist Panel Status Indicators)
- **Zero-dependency global dev-tools integration (`b26014b`)**:
  - Kept `package.json` and `plugin.json` strictly zero-dependency (no `dependencies`/`devDependencies`), adding `audit:native` and `audit:native:sandbox` scripts for local Contour B native audits while keeping CI `audit` deterministic.
  - Added root [jsconfig.json](jsconfig.json) (`ES2024` / `NodeNext`, `allowJs: true`, `checkJs: false` with opt-in `// @ts-check`) and [.oxlintrc.json](.oxlintrc.json) (`correctness: "error"`, `suspicious: "warn"` across `447` JS/MJS files with `0` errors), and excluded both dev configs from installed plugins in [install.js](install.js) (`EXCLUDE`).
- **TypeScript 7 Native LSP & adaptive cold-start bridge**:
  - Updated [core/lsp-bridge.mjs](core/lsp-bridge.mjs) and [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs) with automatic TypeScript 7 native LSP fallback (`tsc.exe --lsp --stdio`, `shell: false`), LSP 3.17 pull diagnostics (`textDocument/diagnostic`), npm 11 `.cmd` shim resolution without `shell: true`, adaptive `coldStartTimeoutMs` (`3500 ms` in MCP while keeping `/hook/post-edit` at `50 ms`), explicit `warming: true` state across all 3 LSP methods, and `unref()` + exit cleanup for spawned LSP stdio streams.
- **`oxlint 1.100.0` & Node 24 `--permission` sandbox support**:
  - Updated [core/auto-verifier.mjs](core/auto-verifier.mjs) (`runFastLinterPrecheck`, preserving the workspace config security guard) and [skills/deep-stress-auditor/scripts/lib/native-runners.mjs](skills/deep-stress-auditor/scripts/lib/native-runners.mjs) for npm 11 extensionless `oxlint.cmd` shims and `oxlint 1.100.0` JSON diagnostics without `shell: true`.
  - Added `resolveNativeToolReadRoots` (with nullish safety and strict rejection of wildcards, `$HOME`/ancestors, and filesystem roots) plus `--allow-addons` strictly gated on `--native`/`--deep` in [scripts/run-sandboxed-audit.mjs](scripts/run-sandboxed-audit.mjs).
- **Minimalist Control Panel status indicators & regression tests**:
  - Added `60 s` TTL-cached, zero-spawn `safeGetDevToolsStatus` in [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) and exposed `devTools` in `GET /api/telemetry` and `POST /api/state` fast-path toggles ([sidecars/panel/routes/state-telemetry.mjs](sidecars/panel/routes/state-telemetry.mjs)).
  - Added compact 6px semantic status dots, inline subtitles (`TS-LSP · готов` / `AST · oxlint ✓` / `выкл.`), and live tooltip updates via `setTooltipTitle` inside `#chk-lspBridgeEnabled` (tab **Bugs**) and `#chk-selfVerify` (tab **Settings**) across [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/css/01-cards-controls.css](sidecars/panel/ui-src/css/01-cards-controls.css), [sidecars/panel/ui-src/css/04-themes-palette.css](sidecars/panel/ui-src/css/04-themes-palette.css), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), and [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js); rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Expanded tests in [tests/lsp-bridge.test.mjs](tests/lsp-bridge.test.mjs), [tests/wave-06-native-runners-regressions.test.mjs](tests/wave-06-native-runners-regressions.test.mjs), [tests/install-pack-lifecycle.test.mjs](tests/install-pack-lifecycle.test.mjs), and [tests/router-panel.test.mjs](tests/router-panel.test.mjs).

---

## [4.14.4] — 2026-12-31

### Added & Improved (Per-Model GPU Disable with Immediate VRAM Unload)
- **Independent `"Disabled"` option in local GPU model selectors (`e02747c`)**:
  - Added canonical `GPU_MODEL_DISABLED = 'disabled'` sentinel (normalizing `'off'`/`'none'` aliases) and runtime predicates (`isGpuModelDisabled`, `normalizeGpuModelSelection`, `isGpuChatEnabled`, `isGpuEmbedEnabled`) in [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs) and [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs), plus state sanitization in [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs).
  - Preempts background GPU tasks (`preemptBackgroundGpuWork`) and unconditionally unloads all loaded Ollama models of the disabled role (`keep_alive: 0`, even below 75% VRAM cap) in [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs) and [sidecars/panel/routes/state-telemetry.mjs](sidecars/panel/routes/state-telemetry.mjs) while keeping the other active model warm in VRAM.
  - Redistributes full VRAM headroom to the active chat model (`embedReserveMb = 0`) when the embedding model is disabled, blocks background Ollama auto-start (`ensureOllamaRunning`) and GGUF host-RAM warming when both models are disabled, and rejects `'disabled'` in pull/downgrade/MoE-preflight flows (`startGpuCascadePull`, `pullSingleOllamaModelWithFallback`, `runMoePreflightBenchmark`, `apply_downgrade`).
  - Strictly preserves `'disabled'` across `gpuMaxVramMb` limit adjustments while allowing manual hardware auto-calibration (`auto_apply`) to recommend and restore a full optimal model pair.
- **Zero-Ollama guards & graceful fallbacks for dependent features**:
  - When `gpuChatModel` is disabled: cleanly disables `gpu_distill`, log auto-distillation, local diff critic LLM (keeping zero-VRAM CPU `scanAddedIdentifiersForRefBugs`), local project chat, Smart Composer Ghost Text, Sentinel BugBot/Symbol Cards/Sleep Consolidator LLM steps, LLM skill tie-breaker, and `gpu_distill` hook directives across [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs), [core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs), [core/hooks/pre-invocation.mjs](core/hooks/pre-invocation.mjs), [core/hooks/post-tool.mjs](core/hooks/post-tool.mjs), [core/obs-masker.mjs](core/obs-masker.mjs), [core/history-compactor.mjs](core/history-compactor.mjs), [core/background-sentinel.mjs](core/background-sentinel.mjs), and [core/health-doctor.mjs](core/health-doctor.mjs) without silent fallback to `qwen3:4b`.
  - When `gpuEmbedModel` is disabled: cleanly disables vector indexing/warming and falls back to zero-VRAM `BM25F + Trigrams + CPU Cross-Reranker` across [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/ram/ram-search.mjs](core/ram/ram-search.mjs), [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs), [core/ram/ram-ipc-router.mjs](core/ram/ram-ipc-router.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), and [core/semantic-triage.mjs](core/semantic-triage.mjs) while preserving existing on-disk vector indexes.
- **Control Panel UI (`sidecars/panel/ui.html`) & test coverage**:
  - Prepended **Disabled / Отключено (`0 VRAM`)** with divider to both `#sel-gpuChatModel` and `#sel-gpuEmbedModel` in [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js), added non-destructive dimmed indicators + RU/EN tooltips on dependent switches and action buttons (preserving user checkbox state) for Dark (`glass_teal`) and Light (`swiss_mono_light`) themes in [sidecars/panel/ui-src/css/01-cards-controls.css](sidecars/panel/ui-src/css/01-cards-controls.css) and [sidecars/panel/ui-src/css/04-themes-palette.css](sidecars/panel/ui-src/css/04-themes-palette.css), and localized disabled model labels in [sidecars/panel/ui-src/js/08-mascot-tour.js](sidecars/panel/ui-src/js/08-mascot-tour.js).
  - Added dedicated regression suite [tests/gpu-model-disable.test.mjs](tests/gpu-model-disable.test.mjs) (`278` total test suites).

---

## [4.14.3] — 2026-12-27

### Added & Hardened (Transitional Release for Upcoming `The-Tunnel` GitHub Rename)
- **Repository slug alias support in plugin updater (`785bc7e`)**:
  - Added `REPO_SLUG_ALIASES` (`vaszuevvas-coder/antigravity-model-router` ↔ `vaszuevvas-coder/the-tunnel`) and `isCompatibleRepoSlug` in [core/plugin-updater.mjs](core/plugin-updater.mjs) so `isAllowedPluginDownloadUrl` and the archive repository check seamlessly accept release archives from `The-Tunnel` once the repository is renamed, while keeping custom third-party repositories strictly pinned.
  - Kept `DEFAULT_GITHUB_REPO` and [plugin.json](plugin.json) on `antigravity-model-router` in this transitional release so existing `<= v4.14.2` installations upgrade cleanly before the GitHub rename.
- **Safe HTTP redirect following for remote GPU model catalog**:
  - Exported `fetchCatalogJsonWithRedirects` (`MAX_CATALOG_REDIRECTS = 3`, `301`/`302`/`303`/`307`/`308`) in [core/gpu/gpu-model-catalog.mjs](core/gpu/gpu-model-catalog.mjs) with per-hop `isAllowedCatalogUrl` SSRF/HTTPS-downgrade checks and a shared deadline timeout.
- **Diagnostic bundle repository parsing**:
  - Fixed `readLocalPluginInfo` in [core/debug-logger.mjs](core/debug-logger.mjs) to extract and normalize `owner/repo` from object-shaped `plugin.json.repository.url`.
  - Expanded coverage in [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs), [tests/gpu-model-catalog-cycle.test.mjs](tests/gpu-model-catalog-cycle.test.mjs), and [tests/changelog-debug-panel.test.mjs](tests/changelog-debug-panel.test.mjs).

---

## [4.14.2] — 2026-12-24

### Fixed & Hardened (RAM Daemon Anti-Freeze, SQLite AST Auto-Prune & Panel Status Resilience)
- **Minified bundle & ephemeral workspace filtering (`631f970`)**:
  - Exported `isIgnoredDirName` (skips `*-dist` / `*_dist` / `dist-*` build folders like `workbench-dist` without false positives on `distributed`/`distance`), `isLikelyMinifiedAsset` (rejects `>=32 KB` JS/CSS bundles with `>450` bytes/line), and `isEphemeralWorkspacePath` (excludes `.gemini/antigravity*/worktrees/` and `brain/<id>/scratch` while preserving dev `scratch/` and `os.tmpdir()`) in [core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs) and wired them across [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs).
- **SQLite `ast_meta_cache` pruning & `VACUUM` compaction**:
  - Blocked ephemeral workspaces in `saveAstMetaBatch`, added `pruneStaleAstMetaWorkspaces` (batched deletion of ephemeral, missing, expired, and over-quota LRU workspaces + `PRAGMA wal_checkpoint(TRUNCATE)` & `VACUUM` including high-freelist compaction) and rate-limited `maybeAutoPruneAstMeta` in [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs), and wired safe maintenance compaction into [install.js](install.js).
- **Non-blocking event loop & instant `/health`**:
  - Added cooperative `setImmediate` yielding (`>=12 ms` slices with eviction/superseded guards) to `_discoverWorkspaceFilesAsync` and `warmWorkspaceAsync`, plus `getStats({ skipFsProbe })` (`15s` throttled `existsSync`) in [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), and `5s` TTL caching of `sentinelSnap` on `GET /health` in [core/ram/ram-ipc-router.mjs](core/ram/ram-ipc-router.mjs).
- **Resilient panel RAM indicator (`timeout` vs `ECONNREFUSED`)**:
  - Extended `querySingleRamDaemon(inst, timeoutMs, metaOut)` with failure reason reporting (preserving `null` return) in [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs) and increased `RAM_STATUS_GRACE_MS` to `90_000` ms in [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) so live-PID `/health` timeouts hold `active: true, busy: true` while dead/refused ports accurately report `active: false`.
  - Added [tests/ram-stability-antifreeze.test.mjs](tests/ram-stability-antifreeze.test.mjs) (`277` total test suites).

---

## [4.14.1] — 2026-12-24

### Improved (Control Panel UI — Tactile Hairline Button System)
- **Unified Tactile Hairline button architecture (`244d7b1`)**:
  - Replaced legacy flat gray standalone `.win-btn` overrides (`--c-surface-dim` + hardcoded white `0.18` border) with a translucent theme-tinted hairline surface (`--border-strong` + `inset 0 1px 0` specular highlight + accent-tinted hover) synchronized across Dark, Light, and all custom color palettes (Amethyst, Teal, Cobalt, Emerald, Amber, OLED, Nordic Blue, Sage, Warm Paper, Lavender) in [sidecars/panel/ui-src/css/04-themes-palette.css](sidecars/panel/ui-src/css/04-themes-palette.css), [sidecars/panel/ui-src/css/01-cards-controls.css](sidecars/panel/ui-src/css/01-cards-controls.css), [sidecars/panel/ui-src/css/03-project-graph.css](sidecars/panel/ui-src/css/03-project-graph.css), and [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css).
  - Introduced clear 4-tier button hierarchy across [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js), and [sidecars/panel/ui-src/js/02c-telemetry-memory-cpu.js](sidecars/panel/ui-src/js/02c-telemetry-memory-cpu.js): accent **Primary** (`.win-btn-primary` for lead actions like Calibrate, Scan, Search Models, Check Now, All to Auto), calm **Secondary**, low-noise **Ghost / Icon / Inline Row** (`.win-btn-ghost`, `.win-btn-icon`, `.win-btn-row` for `✕` dismiss icons, inline `Map`/`Fix` row actions, and utility toolbar checks), and hairline **Caution / Danger**.
  - Fixed height mismatch between `Search Models` and `↻ Catalog` (`26px` unified height) and stopped base button overrides from clobbering `.gd-mini-btn.is-primary-info` / `.is-primary-err` in Guard Dock drawers; rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html).

---

## [4.14.0] — 2026-12-24

### Added & Hardened (Trace Feedback RRF, Swarm OCC Leases, Node `--permission` Sandbox & MoE/KV 64K)
- **Interaction Trace Feedback + Query-Adaptive Graph RRF (`7f2cc49`, `0 VRAM`)**:
  - Added SQLite `interaction_traces` table + indexes (`<=5000/ws`, `<=15000` global, `14d` exponential decay, auto-prune `<0.05`) with JSON-fallback parity and Windows case-insensitive matching in [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs).
  - Added [core/trace-feedback.mjs](core/trace-feedback.mjs) (`24`-file / `20m` ring buffer with per-`(convo, wsHash)` bucketing, strict ephemeral/URI/UNC guards, and deterministic query profile classification: `exact_symbol`, `error_trace`, `conceptual_arch`, `balanced`).
  - Wired read tracking into [core/hooks/pre-tool.mjs](core/hooks/pre-tool.mjs) and [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs) (`ram_slice`), and verified-edit trace commits into [core/hooks/post-tool.mjs](core/hooks/post-tool.mjs) gated on `!payload.error && isSyntaxValid && verifyAllOk && !lspCriticalAlert`.
  - Added `{ cacheOnly: true }` to `mineGitCoChangeGraph`/`queryCoChangePartners` in [core/cpu-graph-contracts.mjs](core/cpu-graph-contracts.mjs) (zero cold `git log` syscalls on hot search), capped Query-Adaptive RRF boosts (`graph<=0.012`, `coChange<=0.009`, `trace<=0.014`, `excludeAnchors: false`) in [core/ram/ram-search.mjs](core/ram/ram-search.mjs), and bounded `traceSignal<=0.08` in [core/cpu-reranker.mjs](core/cpu-reranker.mjs).
  - Added [tests/trace-feedback-graph-rrf.test.mjs](tests/trace-feedback-graph-rrf.test.mjs).
- **Swarm OCC File Leases (`fc6e2f7`)**:
  - Added [core/swarm-file-lease.mjs](core/swarm-file-lease.mjs) with realpath-canonicalized `absPath` keying (isolating `workspace:"share"` worktrees), monotonic `fenceToken`, `180s` TTL (`ownerPid = 0` avoiding the 50ms hook-runner PID trap), `throwOnIoError: true` atomic locking, and ABA rollback detection.
  - Exported `tryWinRealpathNative` from [core/cache-dir.mjs](core/cache-dir.mjs) and added `getLastReadSha1ForConvo` / `refreshOrClearReadSha1ForConvo` (raw-`Buffer` SHA-1 hashing for UTF-16LE/CP1251 parity and `<600B`/`>5MB`/`readDedup:false` recovery) in [core/read-dedup.mjs](core/read-dedup.mjs).
  - Wired two-phase `checkOnly` + post-guard atomic acquire strictly for `swarm_worker` in [core/hooks/pre-tool.mjs](core/hooks/pre-tool.mjs) (never blocking `standalone`/`coordinator`), commit in [core/hooks/post-tool.mjs](core/hooks/post-tool.mjs), and immediate release (including `matchPrefix` cleanup for workspace-less `Stop`) in [core/hooks/session-lifecycle.mjs](core/hooks/session-lifecycle.mjs).
  - Added [tests/swarm-file-lease.test.mjs](tests/swarm-file-lease.test.mjs).
- **Native Node `--permission` Sandbox Launcher (`143f000`)**:
  - Added zero-dep [core/sandbox-launcher.mjs](core/sandbox-launcher.mjs) (Node `22`/`24`/`25+` capability matrix, ancestor-walk realpath canonicalization, strict read-only default with zero `--allow-fs-write` flags, wildcard/UNC/drive-relative/`file://`/NUL/newline rejection, verified worktree/submodule `.git` read roots blocking cross-repo escapes, and `[PERM0002]`/`[PERM0006]` stderr noise filtering preserving `ERR_ACCESS_DENIED`).
  - Added [scripts/run-sandboxed-audit.mjs](scripts/run-sandboxed-audit.mjs) and optional `audit:sandbox` / `audit:github:sandbox` scripts in [package.json](package.json) (keeping existing `audit`/`audit:github` untouched), plus docs in [skills/deep-stress-auditor/SKILL.md](skills/deep-stress-auditor/SKILL.md) and [skills/github-publish-guard/SKILL.md](skills/github-publish-guard/SKILL.md).
  - Added [tests/sandbox-launcher.test.mjs](tests/sandbox-launcher.test.mjs) (including live `ERR_ACCESS_DENIED` write denial and 22-file `stress --fuzz` under `--permission`).
- **MoE Split-Offload & KV Quantization (`q8_0`/`q4_0`) Tuning (`049613e`)**:
  - Enabled conditional `gpuContextTokens <= 65536` strictly at `>=12288 MB` VRAM + effective `q4_0` (clamped to `<=32768` on `q8_0` or `<12 GB`, including partial patches) and strict boolean `gpuMoeOptIn` validation across [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs), and [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs).
  - Added `resolveMoeAwareTimeoutMs` (`1.8x`, capped `<=90000 ms` strictly for `gpuMoeOptIn: true` + opt-in MoE; re-exported in [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs)), soft `kvPressureRisk`/`kvPressureWarningRu`/`kvPressureWarningEn` diagnostics in `diagnoseExternalOllamaDrift` (tracking `managedOllamaOrigin`/`managedOllamaKvCacheType` only after readiness and clearing on disconnect/exit), proportional `q4_0` char budget & `strictTimeout`-safe handling in [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), `90s` ceiling in [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs), and P0-preemptible MoE timeouts in [core/background-sentinel.mjs](core/background-sentinel.mjs).
  - Added RU/EN TTFT (`#gpuMoeTtftBadge`) and `q4_0` (`#gpuKvQ4Badge`) UI badges, live clamping, and rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html), plus [tests/moe-kv-tuning.test.mjs](tests/moe-kv-tuning.test.mjs) (`276` total test suites).

---

## [4.13.5] — 2026-12-24

### Added (Text-Only Context Footer at >=50%)
- **Zero-tool-call context fill footer (`8161d75`)**:
  - Added `buildContextFillFooterHint` in [core/hooks/hook-pure-helpers.mjs](core/hooks/hook-pure-helpers.mjs) returning a single compact RU/EN blockquote line with token ratio, progress bar, and KV-cache warmth countdown strictly when epoch fill reaches `>=50%` (silent below `50%`, zero extra MCP calls).
  - Wired into `PreInvocation` tail injection (`thinkingBudgetHint`) in [core/hooks/pre-invocation.mjs](core/hooks/pre-invocation.mjs) for the main agent only (excluded for `swarm_worker`).
  - Added unit coverage in [tests/context-footer-hint.test.mjs](tests/context-footer-hint.test.mjs) (`272` total test suites).

### Removed
- Reverted the experimental `ui://` telemetry pills MCP App prototype (`fb1b141`, `582bd22`) so the repository stays lean and zero-overhead.

---

## [4.13.4] — 2026-12-24

### Optimized (Rules Footprint & SessionStart Deduplication)
- **Slimmed [rules/AGENTS.md](rules/AGENTS.md) by `44.5%` (`735d357`)**:
  - Reduced global always-loaded rules from `7 426` bytes (`33` lines, `~2 054` tokens) to `4 119` bytes (`29` lines, `~1 152` tokens), removing benchmark noise, duplicated `PreInvocation` templates, and redundant skill listings while keeping every routing, Dead Zone, tool, and GFM callout contract intact.
  - Tightened the automated size guard in [tests/wave2-hooks-hygiene-regressions.test.mjs](tests/wave2-hooks-hygiene-regressions.test.mjs) from `<= 7200` to `<= 4500` bytes.
- **Deduplicated `Chat Callouts` in `SessionStart` (`735d357`)**:
  - Replaced the repeated full GFM callout block in [core/hooks/hook-pure-helpers.mjs](core/hooks/hook-pure-helpers.mjs) with a concise single-line reference to `rules/AGENTS.md` (single source of truth, saving `~320` chars per session start) and updated [tests/chat-callout-format.test.mjs](tests/chat-callout-format.test.mjs).

---

## [4.13.3] — 2026-12-24

### Refactored & Optimized (Modular Architecture, Lazy Loading, Snapshot/ETag Caching & Async Vector I/O)
- **Wave 0 — Shared Utilities, V8 Compile Cache, Async Vector I/O & Cache Hygiene (`57ee8f9`)**:
  - Added [core/shared-utils.mjs](core/shared-utils.mjs) (`11` explicit, non-conflicting helpers: `clampIntRound`/`clampIntFloor`, `sanitizeBoundedStr`/`coerceStr`, `normWsKeyStrict`/`normWsKeyOrCwd`, `escapeRegExp` with `RegExp.escape` fallback, `asObj`, `isPlainObject`, `toPosixRel`, `popcnt32`) and exported `ensureCacheDir` in [core/cache-dir.mjs](core/cache-dir.mjs).
  - Enabled guarded V8 compile cache (`enableCompileCache`, skipped under `NODE_TEST_CONTEXT` and `TUNNEL_DISABLE_COMPILE_CACHE=1`) across [core/ag-cli.mjs](core/ag-cli.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), and [core/hook-runner.mjs](core/hook-runner.mjs).
  - Added internal `fs/promises` helpers (`concurrency = 6`) for background indexers in [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs) while preserving all `29` exports (`18` sync + `11` async).
  - Added retry cleanup for `amr-release-dist-*` in [tests/router-release.test.mjs](tests/router-release.test.mjs) and [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs), plus automatic pruning of stale dead-PID `.cache/worktrees/wt_*` (>7 days) in [core/shadow-worktree.mjs](core/shadow-worktree.mjs).
- **Wave 1 — Sidecar Panel Route Decomposition, Snapshot Memoization & ETag/Gzip (`1caa9ff`)**:
  - Split [sidecars/panel/server.mjs](sidecars/panel/server.mjs) (`4 915L` → `~300L` facade, `52/52` exports intact) into [sidecars/panel/lib/panel-route-context.mjs](sidecars/panel/lib/panel-route-context.mjs) (`openNativeFolderPicker`, `composerHandoff`, `sharedState`, cleanup registry, epoch-guarded `createMemoizedSnapshot`) and `6` route modules under `sidecars/panel/routes/` (`80` routes: `4` page + `76` api).
  - Added weak `ETag` / `304 Not Modified` and cached `gzip` (rejecting `gzip;q=0`) for `GET /` and `GET /graph` in [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs) strictly after host/origin validation, plus [tests/helpers/source-bundle.mjs](tests/helpers/source-bundle.mjs) and [tests/panel-route-caching.test.mjs](tests/panel-route-caching.test.mjs).
- **Wave 2 — Hook Runner Decomposition & Lazy Async Stages (`8db49cc`)**:
  - Split [core/hook-runner.mjs](core/hook-runner.mjs) (`5 559L` → `~190L` facade, `23/23` exact sync/async exports intact) into [core/hooks/hook-context.mjs](core/hooks/hook-context.mjs), [core/hooks/hook-pure-helpers.mjs](core/hooks/hook-pure-helpers.mjs), and `4` lazily imported async stage modules (`session-lifecycle`, `pre-invocation`, `pre-tool`, `post-tool`).
  - Updated `DRIFT_CHECK_FILES`, [scripts/bump-version.mjs](scripts/bump-version.mjs), and [scripts/benchmark-model-routing.mjs](scripts/benchmark-model-routing.mjs) to cover the new module paths.
- **Wave 3 — UI Monolith Decomposition, Optional `ui-src/css/` & WebView Layout (`8dd0477`)**:
  - Added optional `ui-src/css/*.css` concatenation (with per-file `</style>` guards) in [core/panel-ui-builder.mjs](core/panel-ui-builder.mjs) (`3/3` exports intact).
  - Split [07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js) (`+07e/07f/07g`), [02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js) (`+02b/02c`, keeping all top-level `const`/`let` in the early files to prevent TDZ errors), and [styles.css](sidecars/panel/ui-src/styles.css) (`+css/01..05` in exact cascade order with safe `content-visibility: auto` on heavy non-animated lists), rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html), and preserved `302 /?view=graph` in [scripts/pack-standalone-graph.mjs](scripts/pack-standalone-graph.mjs).
- **Wave 4 — In-RAM MCP & Task Progress Decomposition (`181f683`)**:
  - Extracted `26` IPC endpoints into [core/ram/ram-ipc-router.mjs](core/ram/ram-ipc-router.mjs), MCP tools into [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs), and lazy-loaded `5` heavy rare modules via [core/ram/ram-lazy-deps.mjs](core/ram/ram-lazy-deps.mjs) while preserving `24/24` exports on [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs).
  - Split [core/task-progress.mjs](core/task-progress.mjs) (`4 517L` → `60L` facade, `40/40` sync exports intact) into `core/progress/{progress-core,progress-snapshot,progress-transitions}.mjs`.

---

## [4.13.2] — 2026-12-23

### Added & Improved (Gemini Helium Integration, Orchestrator Helium Executor, Claude 5.5 & Swarm `helium_auto`)
- **Gemini Helium & Claude 5.5 Model Profiles (`72047e1`)**:
  - Added full support for **Gemini Helium** (`Low / Medium / High / Extra High`, `1M` context window, `250k` compaction threshold, Implicit Cache `-95%`, pricing & Artificial Analysis index `55` metadata) in [core/model-profile.mjs](core/model-profile.mjs).
  - Promoted **Helium** to the primary recommended fast model (`S`, routine/non-dense `M`, `Wide × Routine`) and default **Orchestrator** executor (`executorTier: 'helium'`), keeping **Hydrogen** fully compatible as a legacy fallback with zero unnecessary warnings. Treated `Helium · XHigh` as viable on non-critical `M/L` tasks (unlike the `Hydrogen · XHigh` dead zone).
  - Added recognition and 3D-triage handling for **Claude Opus 5.5** (`tier: 'claude_opus'`) and **Claude Sonnet 5.5** (`tier: 'claude_sonnet'`), plus model label parsing without the `4` generation digit.
- **Quota Pacer, 429 Failover Chains & Adaptive Swarm (`72047e1`)**:
  - Added burn-rate weights `helium: 0.75` (`-40%` output tokens vs Hydrogen), `claude_sonnet: 2.2`, and `claude_opus: 3.8`, and updated `DEFAULT_COMBO_CHAINS` to prioritize `gemini-helium-medium/high` ahead of fallback tiers in [core/quota-pacer.mjs](core/quota-pacer.mjs).
  - Added the `helium_auto` Swarm worker tier (default in template [router-state.json](router-state.json) and [scripts/pack-release.mjs](scripts/pack-release.mjs)) and `heliumWorkers` telemetry counter in [core/swarm-controller.mjs](core/swarm-controller.mjs) with full `hydrogen_auto` compatibility.
  - Updated routing directives, Bayesian recommendations, and CLI hints across [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), and [core/ag-cli.mjs](core/ag-cli.mjs).
- **Sidecar Panel UI, Rules, Skill & Calibration Benchmark (`72047e1`)**:
  - Added the **Helium** Swarm worker button (alongside **Hydrogen**, **Neon**, **Carbon**, and chat inherit), updated strategy labels and RU/EN i18n strings in [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), and [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), and rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Updated [rules/AGENTS.md](rules/AGENTS.md), [skills/model-router/SKILL.md](skills/model-router/SKILL.md) (`Skill-Architect: 100/100`), [scripts/benchmark-model-routing.mjs](scripts/benchmark-model-routing.mjs) (all 4 `Gemini Helium` effort profiles), and regression suites across `tests/*.test.mjs`.

---

## [4.13.1] — 2026-12-15

### Fixed & Improved (RAM/GPU Telemetry Resilience, Monotonic ROI Timeline & Swiss Cut Icon)
- **RAM & GPU VRAM Telemetry Resilience Under Load (`b3ebc6b`)**:
  - Extended Ollama probe timeouts (`1500ms -> 2500ms`) with explicit `tagsProbeOk` / `psProbeOk` / `probeConnRefused` flags in [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs) and added a `25s` transient timeout grace window with live VRAM sanity check in [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) (instant drop on `ECONNREFUSED` or real VRAM unload).
  - Increased RAM `/health` probe timeout (`900ms -> 1800ms`) and grace window (`12s -> 30s`) while `ram-daemon.json` PID is alive, added a `60s` per-workspace backoff on failing `git` co-change lookups in [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), and protected populated RAM buckets against transient empty `/api/hw-live` ticks in [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js).
- **Monotonic RAM Telemetry & Self-Healing ROI Baselines (`09eb0a7`)**:
  - Kept RAM savings monotonic across multi-chat/daemon resets and healed stuck ROI timeline baselines in [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) and [sidecars/panel/server.mjs](sidecars/panel/server.mjs), backed by regression tests in [tests/sidecars-wave02-p2-regressions.test.mjs](tests/sidecars-wave02-p2-regressions.test.mjs).
- **Plugin Icon Refresh (`1c5300c`)**:
  - Switched the plugin icon to the minimalist Swiss Cut `T` monogram.

---

## [4.13.0] — 2026-12-05

### Fixed & Hardened (100% Green Cross-Platform CI Matrix — Linux, macOS Apple Silicon & Windows, Node 22/24)
- **Subprocess Process-Group Isolation & Signal Hygiene (`67696b2`, `4090e99`, `44be419`, `81d16bb`)**:
  - Isolated POSIX/Windows child process trees with deterministic `SIGKILL` tree cleanup in [core/auto-verifier.mjs](core/auto-verifier.mjs) and [core/background-sentinel.mjs](core/background-sentinel.mjs), fixing Node 22 `SIGTERM` hangs and `ENOENT` races on `child.kill(0)`.
  - Resolved Linux `SIGKILL` mutation-guard hangs in [core/cpu-mutation-guard.mjs](core/cpu-mutation-guard.mjs) and tuned CI fuzz module budgets in [skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs](skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs).
- **macOS `/private/var` Canonicalization, APFS Locks & Apple Silicon Probes (`d31d6d9`, `44be419`)**:
  - Normalized macOS `/var` → `/private/var` symlinked temp roots across [core/security-guard.mjs](core/security-guard.mjs), [core/cpu-sbfl-healer.mjs](core/cpu-sbfl-healer.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [scripts/pack-standalone-graph.mjs](scripts/pack-standalone-graph.mjs), and [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs).
  - Added APFS `EINVAL` lock retry in [core/safe-json.mjs](core/safe-json.mjs), Apple Silicon CPU/GPU probes and cached Ollama detection in [core/hardware-profiler.mjs](core/hardware-profiler.mjs) and [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs).
- **Cross-OS EOL, Windows 8.3 Paths, Symlink Guards & CI Matrix (`0a78a60`, `eb5dee1`, `81d16bb`)**:
  - Added [.gitattributes](.gitattributes) for deterministic LF/CRLF handling across Windows and POSIX, resolved Windows 8.3 short-path mismatches, symlink config guards in [sidecars/panel/server.mjs](sidecars/panel/server.mjs), and GPU-less CI test timing/event-loop budgets across `tests/*.test.mjs`.
  - Enabled Node 24 JS actions (`FORCE_JAVASCRIPT_ACTIONS_TO_NODE24`) and `--test-reporter=spec` (`npm run test:ci`) in [.github/workflows/ci.yml](.github/workflows/ci.yml), achieving 100% green runs across `ubuntu-latest`, `macos-latest`, and `windows-latest` on Node 22 & 24.

---

## [4.12.9] — 2026-12-05

### Hardened & Fixed (Full Repository Audit Closure — 433 `AUD-*` Fixes Across 77 Waves & 268 Test Suites)
- **Core Engine Security, Concurrency & Fault-Tolerance (`39` waves across `core/`, `c997ff9`–`a31b8df`)**:
  - Closed audit findings across [core/security-guard.mjs](core/security-guard.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/safe-json.mjs](core/safe-json.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), and `core/gpu/*`.
  - Hardened boundary secret redaction (400-char preview & 10 KB diff slicing for PEM keys, API tokens, and DB URIs), turn-atomic shadow eviction, live VRAM downgrade & `num_ctx` calculation guards, atomic lock recovery, and IPC/path-traversal invariants.
- **Sidecar Panel, Project Graph & Installer Hardening (`11` waves across `sidecars/` & root, `ea712ef`–`529a087`)**:
  - Resolved findings across [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), `sidecars/panel/ui-src/js/*`, [install.js](install.js), [install.bat](install.bat), [install.sh](install.sh), and [Установить плагин.bat](Установить%20плагин.bat) covering loopback/auth edge cases, state sanitization, Project Map rendering safety, and installer upgrade resilience.
- **Skills, Scripts & Demo Docs Hardening (`25` waves across `skills/`, `scripts/`, `docs/`, `fa23ef1`–`4ff6ef4`)**:
  - Hardened deterministic audit/refactor/packaging scripts in [scripts/pack-release.mjs](scripts/pack-release.mjs), [scripts/bump-version.mjs](scripts/bump-version.mjs), [scripts/build-panel-ui.mjs](scripts/build-panel-ui.mjs), `skills/*/scripts/*`, and interactive demo assets in [docs/demo/index.html](docs/demo/index.html).
  - Improved retry-wave fixer telemetry (`verifyNote` propagation in `e9f8832`) and synthetic secret hygiene for `100/100` `github-publish-guard` compliance.
- **Regression Test Expansion (`+73` suites → `268` automated test suites)**:
  - Expanded `node:test` coverage from `195` to `268` automated test suites validating every resolved audit finding (`AUD-003`–`AUD-1090`).

---

## [4.12.8] — 2026-12-03

### Added, Improved & Hardened (RAM/CPU/GPU Synergy Stages A–C, 4 Hz Live Hardware Telemetry, Full Audit Waves 1–5, Project Graph Theme Sync, Core Skill Focus & 195 Test Suites)
- **RAM / CPU / GPU Synergy (Stages A, B & C) & 4 Hz Live Hardware Instruments (`2e6f945`, `d4eaf8c`, `8c80b23`, `9a9ded2`, `dfc3b7f`, `a9e0f32`, `d1ddbd2`)**:
  - **Stage A & B Synergy**: Added One-Shot Local Scout (`ram_batch_query` + `ram_graph_query`), structured Failure Triage Packet, Wave 3 Sleep-Time Compute, and Wave 4 Trajectory RAM Prefetch across [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) and [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs).
  - **Stage C Opt-In MoE & Downloadable GPU Catalog**: Added opt-in native Ollama MoE profile (`gpuMoeOptIn: false` by default) with 6 safety guardrails and `tok/s` pre-flight benchmark ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs)), downloadable model catalog with inline pull button ([core/gpu/gpu-model-catalog.mjs](core/gpu/gpu-model-catalog.mjs), [scripts/update-models-catalog.mjs](scripts/update-models-catalog.mjs)), and weekly catalog sync CI.
  - **4 Hz Telemetry & Auto-Recovery**: Added `/api/hw-live` 4 Hz 1:1 RAM/GPU/CPU live gauges ([sidecars/panel/server.mjs](sidecars/panel/server.mjs)), bypassed offline backoff in status probes, synchronized Health-Doctor state across chats, and added Ollama auto-recovery.
- **Multi-Wave Security & Reliability Hardening (`f6dc8eb`–`d8010e4`, `2f1bb95`, `7646fd2`, `8e6ac10`, `7a9ebd2`, `23f000f`, `823ac2d`, `384755d`)**:
  - Completed comprehensive audit remediation waves across `core/`, `sidecars/`, `skills/`, `scripts/`, and [Установить плагин.bat](Установить%20плагин.bat): hardened [core/security-guard.mjs](core/security-guard.mjs), [core/safe-json.mjs](core/safe-json.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), daemon shutdown, SAB/VRAM/P0 concurrency guards, and IPC contracts.
  - Added the 5-layer autonomous wave fixer with workflow-lease scope guard, structured failure parsing, flaky isolation retry, and full-suite timeout guard in [skills/deep-stress-auditor/SKILL.md](skills/deep-stress-auditor/SKILL.md), expanding test coverage from `109` to `195` automated test suites (`+86` suites).
- **Project Graph Theme Sync, Panel UI Polish & Standalone macOS Packager (`9b2eb6c`, `a186cf9`, `1ef54e9`, `0b15293`, `64220c9`, `2529317`, `5761ab5`, `417a88f`)**:
  - Synchronized Project Graph CSS, Canvas, WebGL2, minimap, and standalone window palettes with the selected panel theme and custom dark/light tokens ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/js/07c-project-graph-visuals.js](sidecars/panel/ui-src/js/07c-project-graph-visuals.js), [sidecars/panel/ui-src/js/07d-project-graph-spatial.js](sidecars/panel/ui-src/js/07d-project-graph-spatial.js)).
  - Added an inline epoch pill in the active chat ticker with zero layout shift, spring sliding pill + SVG icons for sub-tab bars, streamlined unit cards, Variant A editorial GFM chat callouts, explicit `120k` compaction threshold recomputation, and a standalone macOS Project Map ZIP packager ([scripts/pack-standalone-graph.mjs](scripts/pack-standalone-graph.mjs)).
- **Core Skill Focus, Triage & PreToolUse Performance, Cross-Platform CI (`222e6aa`, `9501705`, `2960ec4`, `f23d31f`, `b4bd81a`, `2007154`, `2428e6e`)**:
  - Extracted 5 niche domain/media skills to the optional `antigravity-extra-skills` companion pack, keeping `11` focused core engineering skills in `skills/` and tightening [README.md](README.md) and [plugin.json](plugin.json).
  - Stabilized cross-platform test lifecycle (`ubuntu-latest`, `macos-latest`, `windows-latest`), added `check:ui` parity script and GitHub Actions CI.
  - Optimized PreToolUse hook latency (cached brain workflow parent scans and lazy-loaded `read-dedup` model profile), suppressed false skill triggers on read-only prompts & external URL reviews, enforced 30-minute handoff TTL & blackboard isolation, added 1-line `decisionWhy` routing traces, and trimmed [rules/AGENTS.md](rules/AGENTS.md).

---

## [4.12.2] — 2026-12-01

### Added & Fixed (Segmented Panel Sub-Tabs, Separate Dark/Light Color Palette Customizer & Demo/UI Regression Fixes)
- **Top Segmented Sub-Tab Bars for Behavior, Memory & Settings (`736e6b5`)**:
  - Grouped settings, memory, and behavior sections into compact top segmented sub-tabs inside the sidecar panel ([sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/08-mascot-tour.js](sidecars/panel/ui-src/js/08-mascot-tour.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css)) with full RU/EN i18n and E2E/CDP test coverage ([tests/router-panel.test.mjs](tests/router-panel.test.mjs), [tests/panel-full-ui-e2e.test.mjs](tests/panel-full-ui-e2e.test.mjs), [tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs)).
- **Separate Dark & Light Color Palette Customizer (`5d6305a`)**:
  - Added an Appearance color palette customizer ([sidecars/panel/ui-src/js/09-color-palette.js](sidecars/panel/ui-src/js/09-color-palette.js)) with curated presets, per-theme (`dark` / `light`) 12-token HEX customization, instant live CSS variable sync, and Project Graph minimap token integration ([sidecars/panel/ui-src/js/07c-project-graph-visuals.js](sidecars/panel/ui-src/js/07c-project-graph-visuals.js)).
  - Wired strict HEX validation and persistence (`panelCustomColors`, `panelAppearanceCard`) across [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [install.js](install.js), [scripts/pack-release.mjs](scripts/pack-release.mjs), and [router-state.json](router-state.json).
- **Demo Player & UI Test Regression Hardening (`5d6305a`)**:
  - Restored bounded image-decode timeout/listener cleanup and safe `AudioContext` fallback in [docs/demo/index.html](docs/demo/index.html) and scripts/render-promo-video.mjs.
  - Hardened minimal-DOM guards in [sidecars/panel/ui-src/js/09-color-palette.js](sidecars/panel/ui-src/js/09-color-palette.js) and [sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js), keeping all `109` automated test suites green.

---

## [4.12.1] — 2026-12-01

### Added, Redesigned & Fixed (Swiss Monochrome Dark/Light UI Parity, Project Graph Editorial Polish, Anchored Task Ledger & Media Refresh)
- **Swiss Monochrome UI Redesign & Full Light Theme Parity (`504dc88`, `5f2f599`, `d827fdf`, `d14b44f`, `f54810d`, `c371f39`, `581dcef`)**:
  - Redesigned the 7-tab sidecar panel ([sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui.html](sidecars/panel/ui.html)) into **Swiss Monochrome** with a compact 3-row HUD, unified S–XL routing matrix, editorial de-boxed Memory/Settings tabs, 2-view Bugs tab, zero red accent leaks, and complete `swiss_mono_light` light-theme parity.
  - Added Health-Doctor inline fix status and a visible global status toast (`941f8bb`), and prevented tour spotlight overlap from card entrance animations (`1808135`).
- **Interactive Project Graph Editorial Polish (`6a8e86d`)**:
  - Compacted Project Map chrome with an editorial blue (`#3b82f6`) accent, smart zoom-aware labels, worktree filtering, and inspector polish ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js)).
- **Anchored Task Ledger & Model Roster Cleanup (`0413a56`, `5f2dec2`)**:
  - Added deterministic **Anchored Task Ledger** extraction and one-shot post-`CHECKPOINT` restore across [core/history-compactor.mjs](core/history-compactor.mjs) and [core/session-handoff.mjs](core/session-handoff.mjs) with dedicated coverage ([tests/anchored-compaction-ledger.test.mjs](tests/anchored-compaction-ledger.test.mjs), expanding suite count to `109`).
  - Removed deprecated Antigravity models (`Argon`, `Flash 3.8`, `Claude`, `GPT-OSS`) and localized Russian `XHigh` depth labels to `Сверхвысокий`.
- **Swiss Monochrome Brand Assets & Live Media Refresh ([assets/banner.svg](assets/banner.svg), [assets/logo.svg](assets/logo.svg), [README.md](README.md), [scripts/capture-live-media.mjs](scripts/capture-live-media.mjs), scripts/render-promo-video.mjs)**:
  - Re-themed GitHub banner, logo, README badges, and promo showcase from `Crimson Rail` to **Swiss Monochrome** (`#2dd4bf` teal + `#3b82f6` editorial blue), re-rendered live panel & Project Map GIFs (including Dark ↔ Light switch) and 30-second demo media, and hardened synthetic secret test fixture for `100/100` GitHub Publish Guard compliance.

---

## [4.12.0] — 2026-12-01

### Added, Improved & Hardened (Wave A/B RAM–GPU–CPU Synergy, 3D Routing Recalibration, Full Audit Waves 1–3F, `rd-innovation-harvester`, Video Studio Waves 1–4 & 107 Test Suites)
- **Wave A & Wave B RAM–GPU–CPU Synergy (`020c90f`, `a23b791`)**:
  - **Wave A (GPU / SQLite / RAM Quick Wins)**: Aligned resident Ollama `num_ctx`, added MRL-512 / LRU / P0 lease eviction and query vector caching ([core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs)), SQLite `PRAGMA` tuning + prepared statement caching ([core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs)), and frozen-prefix + `tok/s` + `/api/show` introspection ([core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs)).
  - **Wave B (CPU Pool, Flat Int8 Index & Policies)**: Added LPT-scheduled multi-core worker partitioning (`partitionItemsLpt`, `resolveCpuBatchBudget`) in [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), flat Int8 vector index acceleration, and hardened Ollama/Sentinel policies in [core/background-sentinel.mjs](core/background-sentinel.mjs).
- **3D Model Routing Recalibration (`1a27170`, `99f9656`, `8990ba9`)**:
  - Recalibrated the Direct vs Orchestrator 3D routing matrix and dead-zone guards for Gemini 4 benchmarks across [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/model-profile.mjs](core/model-profile.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), and [rules/AGENTS.md](rules/AGENTS.md).
- **Full Codebase Deep Audit Remediation — Waves 1, 2A–2I & 3A–3F (`8432fa6..cfbb94c`)**:
  - Resolved `P0`/`P1`/`P2` and cross-module `SEAM` findings across `core/`, `sidecars/panel/`, `skills/`, `scripts/`, and `tests/`, reaching `0/0/0/0` stress audit findings, `100/100` publish guard score, and `3/3` mega-diagnostic pass.
  - Hardened workspace/UNC security boundaries, lock retries, MCP/LSP timeouts, SQLite WAL fallbacks, panel WebGL2 lenses & light-theme contrast, and full test isolation (expanding automated coverage from `85` to `107` test suites).
- **16th Built-in Skill — `rd-innovation-harvester` (`16c2b0f`, `5e68f54`)**:
  - Added autonomous multi-wave R&D innovation harvester workflow skill (skills/rd-innovation-harvester/SKILL.md) with checkpoint persistence and grounded R&D reports in `docs/rd-reports/`.
- **Programmatic Video Studio Waves 1–4 & Local Higgs Audio v3 TTS (`671a1ba..fbe6679`)**:
  - Upgraded skills/programmatic-video-studio/SKILL.md with World-Space Zero-Drift rig, Storyboard IR compiler, 4×4 scene archetypes, Pre-Render Lint Gate, CDP/PNG Keyframe QA loop + VLM rubric, 3-bus audio mixer, WebGL2 shaders, Blender/Manim/alpha CLI, ComfyUI VRAM preemption, local Higgs Audio v3 (4B) TTS adapter ([scripts/lib/higgs-tts-local.mjs](scripts/lib/higgs-tts-local.mjs)), and Cinema v4 showcase pipeline.
- **Control Panel & Progress HUD Fixes (`da44d30`, `5664b7d`, `165d21a`)**:
  - Grouped `run_workflow` child agents under the parent subagent drawer, replaced estimated 5h quota percentage with a live 5h subagent turn counter, and aligned Scan-Bot tour copy with spotlighted UI elements.

---

## [4.11.3] — 2026-11-29

### Added & Improved (PostInvocation Hook, Safe `read_file` Range Guard, `ram_batch_query`, SHA-256 Vector Cache & 85 Test Suites)
- **Hook Engine Upgrade (`88e42b4`)**:
  - Added `PostInvocation` lifecycle hook ([hooks.json](hooks.json), [core/hook-runner.mjs](core/hook-runner.mjs)) and safe `PreToolUse.overwrite` range capping for oversized `read_file` calls, covered by [tests/v412-stage1-hooks.test.mjs](tests/v412-stage1-hooks.test.mjs).
- **Declarative `ram_batch_query` MCP Tool (`88e42b4`)**:
  - Added [core/ram/ram-batch-query.mjs](core/ram/ram-batch-query.mjs) and registered `ram_batch_query` in [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) / [mcp_config.json](mcp_config.json) for safe read-only multi-step RAM search/slice pipelines without `eval`/`node:vm`, with regression suite [tests/v412-stage2-ram-batch.test.mjs](tests/v412-stage2-ram-batch.test.mjs).
- **Content-Addressed SHA-256 GPU Vector Cache (`88e42b4`)**:
  - Upgraded [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs) and [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) with incremental SHA-256 chunk hashing and cache reuse, verified by [tests/v412-stage3-vector-cache.test.mjs](tests/v412-stage3-vector-cache.test.mjs) (bringing total suites from `82` to `85`).
- **Architecture Governance (`b98b947`)**:
  - Added the skeptic architect filter and non-goals registry to [AGENTS.md](AGENTS.md).

---

## [4.11.2] — 2026-11-29

### Added, Hardened & Fixed (Security Audit Hardening, Hybrid GPU Semantic Triage, 3D Routing Calibration & 82 Test Suites)
- **Security Audit Hardening (`06a9913`)**:
  - Hardened command/file security guards ([core/security-guard.mjs](core/security-guard.mjs)), Windows spawn/symlink boundaries ([core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [install.js](install.js)), panel CSP hashing ([core/panel-ui-builder.mjs](core/panel-ui-builder.mjs)), fail-closed hooks ([core/hook-runner.mjs](core/hook-runner.mjs)), and isolation across [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/runtime-wiretap.mjs](core/runtime-wiretap.mjs), and [core/plugin-updater.mjs](core/plugin-updater.mjs), with a 962-LOC regression suite ([tests/security-audit-hardening.test.mjs](tests/security-audit-hardening.test.mjs)).
- **Hybrid GPU Semantic Triage (`8b8bf97`)**:
  - Added [core/semantic-triage.mjs](core/semantic-triage.mjs) (k-NN + warm 9B grey-zone arbiter with safe-upgrade policy), integrated into [core/hook-runner.mjs](core/hook-runner.mjs) and [core/tool-pruner.mjs](core/tool-pruner.mjs), with dedicated tests ([tests/semantic-triage.test.mjs](tests/semantic-triage.test.mjs)).
- **3D Model Routing Calibration & 96-Prompt Blind Holdout Benchmark (`57b4bcb`, `7938447`)**:
  - Calibrated [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/model-profile.mjs](core/model-profile.mjs), and [core/tool-pruner.mjs](core/tool-pruner.mjs) (Bayesian general guard, selector matrix, intent/deep-signal/mechanical heuristics); added [scripts/benchmark-model-routing.mjs](scripts/benchmark-model-routing.mjs), [scripts/holdout-benchmark.mjs](scripts/holdout-benchmark.mjs), and [tests/model-routing-benchmark.test.mjs](tests/model-routing-benchmark.test.mjs) (bringing total suites from `79` to `82`).
- **Panel ROI Timeline Self-Heal (`2f4d3c7`)**:
  - Fixed poisoned ROI timeline baseline self-healing against live `curVal` instead of `slotSum` in [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) with regression tests in [tests/sidecars-wave2e-p1-regressions.test.mjs](tests/sidecars-wave2e-p1-regressions.test.mjs).

---

## [4.11.1] — 2026-11-29

### Added & Improved (Scan-Bot Onboarding Tour, Swiss Monochrome Light Theme, U3/B3 Telemetry & 79 Test Suites)
- **Scan-Bot Interactive Onboarding Tour (`2b8b036`, `f07e697`, `e399da1`, `50e9293`)**:
  - Added 9-step and 22-step interactive mascot tour ([sidecars/panel/ui-src/js/08-mascot-tour.js](sidecars/panel/ui-src/js/08-mascot-tour.js), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css)) with spotlight framing, pinned bottom-center dock with calm left hover, persistent completion in `router-state.json` aligned with installer `uiLanguage`, and a 22-step CDP regression suite ([tests/mascot-tour.test.mjs](tests/mascot-tour.test.mjs), bringing total suites from `78` to `79`).
- **Swiss Monochrome Light Theme & Contrast Fixes (`188faae`, `03570ac`, `906448d`)**:
  - Added `swiss_mono_light` light theme toggle across the control panel and Project Map ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js)), and fixed light-theme contrast on pills, `kbd` hints, and active standalone `.win-btn` controls.
- **Unified U3 Dual-Lens Stats Monolith & Hardware Bento B3 (`ed9da22`, `4b0334c`)**:
  - Implemented Hardware Bento B3 reservoir stats, transparent 5h quota metrics, and unified U3 dual-lens telemetry ([core/quota-pacer.mjs](core/quota-pacer.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [tests/quota-pacer.test.mjs](tests/quota-pacer.test.mjs)).
- **Chromium Canvas Recovery & Test RPC Isolation (`7720ffe`, `580433e`)**:
  - Prevented Chromium sad-canvas on initial panel open via software 2D context fallback and recovery ([sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)), and isolated Antigravity host RPC env in tests ([sidecars/panel/lib/panel-composer-engine.mjs](sidecars/panel/lib/panel-composer-engine.mjs), [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs), [tests/panel-deep-qa-edge-cases.test.mjs](tests/panel-deep-qa-edge-cases.test.mjs)).

---

## [4.11.0] — 2026-11-29

### Audited, Hardened & Fixed (Full 196/196 Deep Codebase Audit — 821 Fixes, 9 Panel QA Edge Cases & 78 Test Suites)
- **Full 196/196 Per-File Deep Codebase Audit & Remediation (`821` verified fixes: `11 P0`, `351 P1`, `459 P2`)**:
  - **`P0` Critical Hardening ([core/safe-json.mjs](core/safe-json.mjs), [core/security-guard.mjs](core/security-guard.mjs), [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs), [skills/deep-stress-auditor/scripts/run-file-audit.py](skills/deep-stress-auditor/scripts/run-file-audit.py))**: Hardened file locks, SSRF/redirect guards, path traversal boundaries, daemon/worktree isolation, and `run-file-audit.py` orchestration.
  - **`P1` & `P2` Remediation Waves (`2A`–`2I`, `3A`–`3I`)**: Hardened contracts, concurrency, Win32 paths, error handling, and resource cleanup across `core/`, `sidecars/panel/`, `skills/`, `scripts/`, and `tests/`, adding `+18` regression test suites (`60` -> `78` total automated test suites).
- **Post-Audit Gate & Publish-Guard Hardening (`3224517`)**:
  - Eliminated `110` ReDoS false positives in [skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs](skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs), masked synthetic `sk-` test literals in [tests/wave3c-p2-regressions.test.mjs](tests/wave3c-p2-regressions.test.mjs), and synchronized test-suite metrics.
- **Deep Panel QA Edge-Case Fixes (`76aca7a`)**:
  - Resolved `9` deep QA edge cases across Smart Composer ([sidecars/panel/ui-src/js/06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)), RU/EN localization ([sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js)), voice GPU copilot ([core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs)), and verbose logging ([sidecars/panel/server.mjs](sidecars/panel/server.mjs)), with regression suite [tests/panel-deep-qa-edge-cases.test.mjs](tests/panel-deep-qa-edge-cases.test.mjs).

---

## [4.10.0] — 2026-11-27

### Fixed & Hardened (`PreToolUse` Windows Zombie-Lock Resilience, `discoverSkills` Fallback & Full 263/263 File Codebase Audit)
- **`PreToolUse` & Windows File Lock Resilience ([core/safe-json.mjs](core/safe-json.mjs), [core/health-doctor.mjs](core/health-doctor.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/read-dedup.mjs](core/read-dedup.mjs), [hooks.json](hooks.json), [tests/hooks-subprocess-contract.test.mjs](tests/hooks-subprocess-contract.test.mjs))**:
  - Eliminated the `5251 ms` `PreToolUse` timeout (`exit status 1` on `timeout: 5`) caused by Windows NTFS `STATUS_DELETE_PENDING` zombie locks in `.cache/` (`task-progress.json.lock` returning `EPERM` on `mkdirSync`/`readdirSync`/`renameSync`).
  - Upgraded `withFileLockSync` to rename-before-delete on lock release, fast-evict corrupt regular-file `.lock` and missing-`owner` orphaned lock directories, and deterministically fall back to `.lock.fb` when `.lock` is unrenameable or unreadable (`EPERM`/`EACCES`/`EBUSY`), while strictly preserving live-PID lock contention semantics.
  - Bounded `updateJsonAtomicSync` `maxWaitMs`/`staleLockMs` (`600–1200 ms`) across `PreToolUse` hot paths (`advanceTaskProgressOnPreTool`, `recordReadBatchActivity`, `checkAndRecordRead`, `pre-invocation-turn.json`, `pre-edit-last.json`), raised `PreToolUse` timeout in `hooks.json` from `5s` to `10s`, and extended `health-doctor.mjs` stale-lock detection to `.lock.fb` and `EPERM`-protected lock dirs.
  - Added subprocess burst-concurrency (`6` parallel hooks) and broken/zombie/live-PID `.lock` resilience regression tests in `tests/hooks-subprocess-contract.test.mjs` (`PreToolUse` response dropped from `5251 ms` to `329 ms`).
- **Panel `discoverSkills` Own-Plugin Fallback ([sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs))**:
  - Added `PANEL_PLUGIN_ROOT/skills` fallback scan in `discoverSkillsUncached` so bundled plugin skills remain discoverable in CI, dev repos, and test isolation without touching host `config.json`, while preserving disabled third-party plugin filtering.
- **Full 263/263 File Codebase Audit Across 9 Batches (`b01411c..76216fa`)**:
  - **Core, Locks & Win32 Contracts ([core/auto-verifier.mjs](core/auto-verifier.mjs), [core/agent-shield.mjs](core/agent-shield.mjs), [core/ag-cli.mjs](core/ag-cli.mjs), [core/repo-mapper.mjs](core/repo-mapper.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs))**: Hardened core modules, lock safety, Windows path normalization, and audit contracts.
  - **In-RAM Engine, MCP Daemon & SOTA Arena ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/ram-sota-arena.mjs](core/ram-sota-arena.mjs), [core/ram/ram-search.mjs](core/ram/ram-search.mjs), [core/ram/ram-slicer.mjs](core/ram/ram-slicer.mjs))**: Hardened slicing, search, graph queries, context packs, and daemon isolation.
  - **Local GPU, Ollama & Task Progress ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs))**: Hardened Ollama HTTP/redirect guards, VRAM caps, vector locks, and progress synchronization.
  - **Hook-Runner, Prefix Stability & Sidecar Panel ([agents/router-verifier.md](agents/router-verifier.md), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js))**: Hardened prefix stability, `update_steps` fast-path, sidecar auth/SSRF guards, TOCTOU file races, cache isolation, tab sync, i18n, and showcase DOM references.
  - **Installers, Scripts, Skills & 60 Isolated Test Suites ([install.js](install.js), [scripts/pack-release.mjs](scripts/pack-release.mjs), [scripts/lib/edge-tts-v2.mjs](scripts/lib/edge-tts-v2.mjs), [skills/github-publish-guard/scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs))**: Hardened installers, C# release target guard, `isMain` checks, SSRF/bounds in skills, docs parity, and test-suite isolation / handle-leak elimination across all `60` suites.

---

## [4.0.9] — 2026-11-27

### Fixed & Hardened (Tool-Pruner State Machine, RAM & Win32 Path Contracts, Skills CLI/SSRF Hardening, Sentinel Dedup & 60 Test Suites)
- **Tool-Pruner Null/NaN Guards, Approval State Machine & Windows Paths ([core/tool-pruner.mjs](core/tool-pruner.mjs), [tests/tool-pruner-audit-fixes.test.mjs](tests/tool-pruner-audit-fixes.test.mjs))**:
  - Hardened null/invalid state, `NaN` bounds, scope error isolation, approval state machine transitions, and Windows path normalization in `core/tool-pruner.mjs`.
  - Added dedicated regression suite `tests/tool-pruner-audit-fixes.test.mjs`.
- **RAM Engine, SymbolGraph & Cross-Subsystem Win32 Contracts ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/project-graph-builder.mjs](core/project-graph-builder.mjs), [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [scripts/capture-live-media.mjs](scripts/capture-live-media.mjs), [tests/ram-engine-refactor.test.mjs](tests/ram-engine-refactor.test.mjs))**:
  - Aligned `warmWorkspaceAsync`, dirty `symbolGraph` invalidation, and Win32 path contracts across RAM memory engine, MCP server, Project Graph builder, SQLite knowledge hub, and panel server.
- **Built-in Skills CLI, SSRF/Redirect & Cross-File Contract Hardening ([skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs](skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs), [skills/ui-ux-design-system/scripts/audit-ui.mjs](skills/ui-ux-design-system/scripts/audit-ui.mjs), [skills/ui-ux-design-system/scripts/fetch-open-media.mjs](skills/ui-ux-design-system/scripts/fetch-open-media.mjs), [skills/ui-ux-design-system/scripts/fetch-web-refs.mjs](skills/ui-ux-design-system/scripts/fetch-web-refs.mjs), [skills/skill-architect/scripts/audit-skill.mjs](skills/skill-architect/scripts/audit-skill.mjs), [skills/github-publish-guard/scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [tests/skills-audit-regressions.test.mjs](tests/skills-audit-regressions.test.mjs))**:
  - Hardened Windows CLI/path handling, SSRF/redirect guards, resource cleanup, and cross-file contracts across `20` skill scripts.
  - Added `tests/skills-audit-regressions.test.mjs`, bringing the total automated test suite count to `60`.
- **Background Sentinel Co-Change Filtering & File Collector Dedup ([core/background-sentinel.mjs](core/background-sentinel.mjs), [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs), [tests/background-sentinel.test.mjs](tests/background-sentinel.test.mjs))**:
  - Filtered stale co-change alerts against live `git status` and deduplicated the shared skill file collector.

---

## [4.0.8] — 2026-11-27

### Added, Fixed & Hardened (Deep Core Audit, Project Map Multi-Select, Streamlined Bento Panel, Evergreen `v4` Media & 58 Test Suites)
- **Deep Core Reliability, Security & Cache Hardening ([core/safe-json.mjs](core/safe-json.mjs), [core/security-guard.mjs](core/security-guard.mjs), [core/plugin-updater.mjs](core/plugin-updater.mjs), [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs), [core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs), [core/background-sentinel.mjs](core/background-sentinel.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/lsp-bridge.mjs](core/lsp-bridge.mjs), [core/cpu-delta-reread.mjs](core/cpu-delta-reread.mjs), [core/cache-dir.mjs](core/cache-dir.mjs), [tests/core-deep-audit-fixes.test.mjs](tests/core-deep-audit-fixes.test.mjs))**:
  - Hardened atomic file locks, updater rollback safety, security-guard redaction, daemon/worktree lifecycle, SQLite knowledge hub queries, skill registry bridge, LSP framing, delta-reread bounds, and Windows cache path trimming across `20` core modules.
  - Added `tests/core-deep-audit-fixes.test.mjs` (`356` LOC) and expanded `tests/cache-dir.test.mjs`, bringing the suite count to `58`.
- **Interactive Project Map — Multi-Select Chips & WebGL2 Selection Ring ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/js/07b-project-graph-lenses.js](sidecars/panel/ui-src/js/07b-project-graph-lenses.js), [sidecars/panel/ui-src/js/07d-project-graph-spatial.js](sidecars/panel/ui-src/js/07d-project-graph-spatial.js), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Added `Ctrl+click` multi-select node chips, WebGL2 selection ring rendering, and expanded spatial/graph regression tests.
- **Streamlined Bento Panel & Hardened Telemetry Collectors ([sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/05-progress-hud.js](sidecars/panel/ui-src/js/05-progress-hud.js), [tests/panel-ui-audit-regressions.test.mjs](tests/panel-ui-audit-regressions.test.mjs))**:
  - Removed the redundant Quick Setup / Onboarding Wizard modal (`-2818` LOC) and non-interactive all-chats header pill for a cleaner, faster panel.
  - Aligned `bento-control-tile` to a single row with standalone backup buttons, extended scroll-fade masks to category bodies and left rail, and hardened telemetry collectors against races, `NaN`, and silent reset failures.
- **Evergreen `v4` Promo Video, Animated Hero Banner & Demo Player ([docs/media/the-tunnel-demo-v4.mp4](docs/media/the-tunnel-demo-v4.mp4), [docs/media/hero-showcase.gif](docs/media/hero-showcase.gif), [docs/demo/index.html](docs/demo/index.html), scripts/render-promo-video.mjs, [assets/banner.svg](assets/banner.svg), [README.md](README.md))**:
  - Re-rendered the 30s 1080p promo showcase (`the-tunnel-demo-v4.mp4`), animated hero banner (`hero-showcase.gif`), and interactive HTML5 player with evergreen crimson `v4` branding and updated `assets/banner.svg` / `README.md` metrics (`58` test suites).

---

## [4.0.7] — 2026-11-27

### Added & Improved (Modular Bento UI, Bilingual Changelog, Security Hardening & 57 Test Suites)
- **Modular Bento Panel Layout, Variant B Category Pages & Scroll-Fade HUD ([sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/05-progress-hud.js](sidecars/panel/ui-src/js/05-progress-hud.js), [tests/router-task-progress.test.mjs](tests/router-task-progress.test.mjs))**:
  - Upgraded Behavior, Bugs, Memory, and Settings tabs to a modular Bento layout with seamless Variant B category pages and inline accordions.
  - Added dynamic scroll-fade CSS masks (`has-fade-top` / `has-fade-bottom`) and scroll/resize sync for `#agActiveChatsStack` in the Progress HUD.
- **Bilingual EN/RU Changelog with Automatic `uiLanguage` Switching ([CHANGELOG.md](CHANGELOG.md), [CHANGELOG.ru.md](CHANGELOG.ru.md), [core/changelog-parser.mjs](core/changelog-parser.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Added a dedicated Russian changelog (`CHANGELOG.ru.md`) alongside English `CHANGELOG.md`, automatically selected in the panel's "What's New" modal according to `uiLanguage`.
- **Security Hardening & Runtime Reliability ([core/security-guard.mjs](core/security-guard.mjs), [core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [core/router-cli.mjs](core/router-cli.mjs), [tests/security-cli-depth-contracts.test.mjs](tests/security-cli-depth-contracts.test.mjs))**:
  - Hardened sidecar token/port validation, ALS auth isolation, queue lifecycle, Project Graph initialization races, and repo-pinned SHA-256 verification in `plugin-updater.mjs`.
  - Expanded `redactSecretsInText` coverage for database URIs, PEM blocks, JWTs, Bearer tokens, and Windows paths; decoupled `router-cli.mjs` dependencies.
- **Project Map AI Presets, RU Shorts/Reels Media & 57 Automated Test Suites ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), scripts/render-shorts-ru.mjs, [tests/quota-pacer.test.mjs](tests/quota-pacer.test.mjs))**:
  - Upgraded Project Map AI presets (risks/bugs/tests) with richer graph relations context.
  - Added 25-second vertical Russian Shorts/Reels promo video pipeline with Neural TTS, karaoke subtitles, and SFX.
  - Added dedicated unit, edge-case, and regression tests for `core/quota-pacer.mjs` (`tests/quota-pacer.test.mjs`), bringing the suite count to `57`.

---

## [4.0.6] — 2026-11-27

### Added & Improved (Modular In-RAM Engine, 7-Tab Cockpit, Project Map 2.0, Crimson Diamond Branding & Reliability Hardening)
- **In-RAM Engine Decomposition into 4 Specialized Submodules ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram/ram-search.mjs](core/ram/ram-search.mjs), [core/ram/ram-slicer.mjs](core/ram/ram-slicer.mjs), [core/ram/ram-graph-queries.mjs](core/ram/ram-graph-queries.mjs), [core/ram/ram-context-packs.mjs](core/ram/ram-context-packs.mjs), [core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs), [tests/ram-engine-refactor.test.mjs](tests/ram-engine-refactor.test.mjs))**:
  - Extracted search (`BM25F + Trigram + CSR + GPU RRF`), AST slicing (`LongCodeZip` Knapsack), graph queries (`RepoGraph` / blast radius / PageRank), and Zero-Turn context pack assembly from monolithic `ram-memory-engine.mjs` into 4 clean submodules (`71` total core ESM modules) without changing external contracts.
- **Interactive Project Map — Rich Tooltips & Context-Aware Link Dispatch ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/js/07b-project-graph-lenses.js](sidecars/panel/ui-src/js/07b-project-graph-lenses.js), [sidecars/panel/graph-icon.svg](sidecars/panel/graph-icon.svg), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Added informative hover tooltips for nodes and edges with a `750 / 500 ms` delay.
  - Sending a node or folder from the Project Map to chat or Smart Composer now automatically attaches related modules, folder files, and detected risks (cycles / high blast radius / fragility).
- **7-Tab Full Panel Cockpit, `autoSpecOutput`, `QuotaPacer v2` & Progress ETA Forecasting ([sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/ui-src/](sidecars/panel/ui-src/head-body.html), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/quota-pacer.mjs](core/quota-pacer.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs))**:
  - Implemented modular Full-panel tab navigation (`panelFullTab`: `cockpit | behavior | economy | hardware | bugs | memory | settings`) with adaptive section loading.
  - Added `autoSpecOutput` (`thinking | chat`) mode for internal execution specs and the `compileUserIntentToTechSpec` / `compileVoiceOrLongRuPromptPivot` intent compiler.
  - Upgraded `QuotaPacer` to v2 schema with a 5-hour rolling window, and added historical duration-based ETA estimation (`determinate / estimated / indeterminate`) for background tasks in the Progress HUD.
- **Crimson Diamond Brand Identity, Security Hardening & 56 Automated Test Suites ([assets/logo.svg](assets/logo.svg), [assets/banner.svg](assets/banner.svg), [scripts/pack-release.mjs](scripts/pack-release.mjs), [core/safe-json.mjs](core/safe-json.mjs), [core/cache-dir.mjs](core/cache-dir.mjs), [install.js](install.js), [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs), [README.md](README.md))**:
  - Replaced the extension logo, favicon, and installer `.ico` generator with the signature **Crimson Diamond** icon; redesigned the banner and `README.md` in `Crimson Rail` style with real captures, GIF animations, and a 30-second interactive video showcase with audio.
  - Hardened atomic file locks and `.tmp` cleanup in `safe-json.mjs`, path/symlink guards and MCP merging in `install.js`, plus `AsyncLocalStorage` request isolation and token validation in `panel-security.mjs`.
  - Expanded test coverage from `48` to `56` automated suites (`tests/cache-dir.test.mjs`, `tests/ram-engine-refactor.test.mjs`, `tests/router-composer.test.mjs`, `tests/router-gpu.test.mjs`, `tests/router-panel.test.mjs`, `tests/router-release.test.mjs`, `tests/router-task-progress.test.mjs`, `tests/stress-audit-hardening.test.mjs`).

---

## [4.0.5] — 2026-11-26

### Added & Fixed ("What's New" Viewer, NDJSON Debug Logger & Health-Doctor RAM Fix)
- **Built-in "What's New" Viewer ([core/changelog-parser.mjs](core/changelog-parser.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js))**:
  - Added a zero-dependency `CHANGELOG.md` parser and `/api/plugin/changelog` route to display release history directly inside the panel.
  - Placed a compact book icon in the top-right header of the panel to open the "What's New" modal with full RU/EN localization.
- **Rotating NDJSON Logger & Diagnostic Bundle ([core/debug-logger.mjs](core/debug-logger.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Added `debugLogMode` (`off | errors | verbose`) with automatic log rotation and secret/home-path redaction when recording logs and assembling diagnostic bundles (`buildDiagnosticBundle`).
  - Wired telemetry into `hook-runner.mjs`, `plugin-updater.mjs`, `server.mjs`, and the panel UI.
- **Health-Doctor Persistent RAM Error Fix & Build Cleanup ([core/health-doctor.mjs](core/health-doctor.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [install.js](install.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [tests/changelog-debug-panel.test.mjs](tests/changelog-debug-panel.test.mjs), [tests/v335-stage2-features.test.mjs](tests/v335-stage2-features.test.mjs))**:
  - Fixed RAM cache state evaluation in `diagnoseRuntimeHealth` (accounting for `active` and total file count across workspaces) and added IPC route `POST /warm` in `core/ram-memory-mcp.mjs` for instant warming.
  - Added `.github` exclusion when copying plugin files in `install.js`, and removed `backdrop-filter` and `border-radius` drift in `styles.css`.

---

## [4.0.4] — 2026-11-26

### Added (Internal Spec-First / Auto-Spec Mode)
- **Automatic Silent Internal Prompt Compilation ([core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [rules/AGENTS.md](rules/AGENTS.md))**:
  - Added `resolveAutoSpecMode` (`off | auto | always` plus one-shot prompt overrides `/spec`, `/autospec off|auto|always`, `без авто-тз`) and `buildAutoSpecDirective`, integrated into `estimateTaskGradeAndThinkingBudget` and `SessionStart` (`buildStaticSessionStartHeader`).
  - On `M/L/XL` and deep architectural tasks (in `auto` mode, default) or before any code edits (in `always` mode), after scouting via `ram_search`/`ram_slice`, the agent silently compiles an internal execution spec inside `<thinking>` (`FILES+LINES | SYMBOLS & CONTRACTS | BLAST RADIUS | EDGE CASES | VERIFY`) without dumping a wall of prompt text into chat.
- **State Schema, Control Panel & Automated Tests ([sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/ui-src/](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/auto-spec-mode.test.mjs](tests/auto-spec-mode.test.mjs))**:
  - Added `autoSpecMode` (default `'auto'`) to `DEFAULT_STATE` and `sanitizeStatePatch`, plus an **Off / Auto M+ / Always** toggle in the sidecar panel with full RU/EN localization in `00-i18n.js`.
  - Added `tests/auto-spec-mode.test.mjs` covering schema validation, directives, triggers, and UI sync.

---

## [4.0.3] — 2026-11-26

### Fixed (Auto-Clearing Restart Modal After Google Antigravity Restart)
- **Eliminated Repeated "Restart Required" Prompt ([core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs))**:
  - `sidecars/panel/server.mjs` now records `PANEL_SERVER_STARTED_AT` and `PANEL_LOADED_VERSION` in memory at startup, while `plugin-update-status.json` stores `appliedByPid` when an update is applied.
  - `getPluginUpdateStatus(pluginRoot, runtimeCtx)` automatically clears stale `needsRestart: true` state on disk once a new panel process boots with the updated version after restarting Google Antigravity (`pid !== appliedByPid` or `serverStartedAt > finishedAt`, and `runningVersion >= targetVersion`), preserving backwards compatibility with legacy status files lacking `appliedByPid`.

---

## [4.0.2] — 2026-11-26

### Fixed (Direct Jump from "Risks · Fragile Files" to Project Map)
- **File Focus on "Map" Click ([sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js), [sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - `openFragileInGraph(filePath)` passes the target file directly into `openProjectGraphModal({ focusFile })`, and `/api/project-graph/open-window` validates and forwards the `focus` query parameter into the standalone Project Map window URL.
  - When opened with `focusFile` (both in the standalone window and inline modal), the Map automatically enables the "Tests" filter for test files, switches to local file view (`mode: 'local'`, `viewLevel: 'files'`), selects the node, centers the camera on it, and opens its inspector card.

---

## [4.0.1] — 2026-11-26

### Fixed (1-Click Auto-Updater Reliability over Proxy/VPN & IPv6)
- **Resilient Update Transport ([core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs))**:
  - Enabled IPv4-first DNS resolution (`dns.setDefaultResultOrder('ipv4first')`) and raised the update check timeout from `6000` to `15000` ms (fixing `fetch` hangs/timeouts on IPv6).
  - Added automatic transport fallback via system proxy (`WinINET` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`) and `curl.exe`/`curl` with `-4` on timeout or `fetch failed` for both `checkForPluginUpdate` and `downloadUpdateArchive` (preserving `isAllowedGitHubUrl` and `MAX_UPDATE_ARCHIVE_BYTES`).
  - Added a fallback chain of release check sources: if `api.github.com` fails, checks `github.com/.../releases/latest` redirect (`source: 'release_redirect'`), then `raw.githubusercontent.com/.../main/plugin.json` (`source: 'branch'`), formatting localized error details via `formatUpdateError`.

---

## [4.0.0] — 2026-11-26

### Added & Updated ("Crimson Rail" Redesign, Hybrid Guard Dock, Health-Doctor, 4 Core Hardening Waves & 15 Built-in Skills)
- **Industrial "Crimson Rail" Sidecar Redesign & 5-Contour Hybrid Guard Dock ([DESIGN.md](DESIGN.md), [sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [sidecars/panel/ui.html](sidecars/panel/ui.html), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [tests/guard-dock-panel.test.mjs](tests/guard-dock-panel.test.mjs))**:
  - Formalized the `Crimson Rail` design contract (`DESIGN.md`): high-density engineering cockpit without heavy glassmorphism, featuring monochrome SVG icons, a compact GPU/GGUF/RAM card, and full bilingual `00-i18n.js` coverage.
  - Introduced **Hybrid Guard Dock** (tiles in Lite + 36px rail in Full): autonomous synchronization of 5 protection contours (Bugs/Sentinel, AgentShield, Instincts, Risks, Environment/Health-Doctor) and live safety pulse checks via `/api/guard-pulse`.
- **Runtime Health-Doctor Self-Diagnostics & ROI Savings Timeline ([core/health-doctor.mjs](core/health-doctor.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [tests/v335-stage2-features.test.mjs](tests/v335-stage2-features.test.mjs))**:
  - Added `core/health-doctor.mjs` for diagnostics and 1-click safe recovery: stale `.lock`/`.tmp` cleanup, orphaned shadow worktree removal, Ollama startup, VRAM fallback, and RAM daemon warming.
  - Implemented `collectRoiTimeline` token savings timeline collection and panel self-healing API endpoints.
- **4 Waves of Core & In-RAM Engine Hardening ([core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/obs-masker.mjs](core/obs-masker.mjs), [core/friction-observer.mjs](core/friction-observer.mjs), [core/completion-gates.mjs](core/completion-gates.mjs), [core/quota-pacer.mjs](core/quota-pacer.mjs), [core/security-guard.mjs](core/security-guard.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/router-cli.mjs](core/router-cli.mjs), [core/auto-verifier.mjs](core/auto-verifier.mjs), [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/pitfall-ledger.mjs](core/pitfall-ledger.mjs), [skills/deep-stress-auditor/scripts/run-stress-audit.mjs](skills/deep-stress-auditor/scripts/run-stress-audit.mjs), [tests/v336-github-skills-4waves.test.mjs](tests/v336-github-skills-4waves.test.mjs))**:
  - Added `tsconfig.json` (`@/*`) and `package.json` (`#imports`) alias resolution, accurate code-fence-aware Markdown section slicing, RTK terminal output compression profiles, diff constraint-relaxation detector, and 429 quota error classification.
  - Hardened `evaluateComplexityRatchet` in `deep-stress-auditor`, `security-guard` path checks, and `hook-runner` telemetry.
- **New Built-in Skills (`13 → 15`) & Design System ([skills/cli-anything-harness/SKILL.md](skills/cli-anything-harness/SKILL.md), [skills/playwright-cli/SKILL.md](skills/playwright-cli/SKILL.md), [skills/ui-ux-design-system/SKILL.md](skills/ui-ux-design-system/SKILL.md), [scripts/run-mega-diagnostic.mjs](scripts/run-mega-diagnostic.mjs))**:
  - Added `cli-anything-harness` (generates and validates `--json` CLI harnesses for GUI apps) and `playwright-cli` (token-efficient CLI browser automation, mocking, and tracing), plus 4 new references in `ui-ux-design-system`.
  - Synchronized clean `createSanitizedDefaultState` template in `scripts/pack-release.mjs` (`liteQuickCard` in `panelBlockOrder`, `panelTheme`, `panelViewMode`) for clean first-run installs.

---

## [3.35.0] — 2026-11-25

### Added & Improved (Live Auto-Update Modal Overlay, Multi-Source Auto-Skills, Mega-Diagnostic 360° & HUD/Panel Stability)
- **Live Auto-Update Modal Overlay in Panel ([core/plugin-updater.mjs](core/plugin-updater.mjs), [install.js](install.js), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs), [tests/panel-full-ui-e2e.test.mjs](tests/panel-full-ui-e2e.test.mjs))**:
  - Added fullscreen modal overlay `#pluginUpdateOverlay` with a live progress bar for downloading, unpacking, and installing updates, and moved the notification banner to the top of the panel.
  - Implemented bilingual update error diagnostics (`formatUpdateError`) and `copyFileWithRetrySync` in `install.js` to handle transient Windows file locks (`EBUSY`/`EPERM`/`EACCES`).
- **Multi-Source Skill Auto-Discovery & Vector Matching ([core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [tests/auto-skills.test.mjs](tests/auto-skills.test.mjs))**:
  - Implemented `resolveSkillDiscoveryDirs` to scan active plugins, workspace directories (`.agents/skills`, `.gemini/skills`), personal, and built-in skill catalogs while respecting `enabled: false` and skipping internal swarm skills (`INTERNAL_AUTO_SKIP_SLUGS`).
  - Added `hasSkillIndexDrift` vector index drift detector with end-to-end integration in `PreInvocation` and `tool-pruner`.
- **Unified 6-Contour "Mega-Diagnostic 360°" CLI ([scripts/run-mega-diagnostic.mjs](scripts/run-mega-diagnostic.mjs), [package.json](package.json), [tests/mega-cross-system-e2e.test.mjs](tests/mega-cross-system-e2e.test.mjs))**:
  - Added `npm run audit:mega` for comprehensive validation: hygiene & manifests, `deep-stress-auditor --fuzz`, 8 practical cross-system E2E missions, full regression suite, live GPU/CPU pass, and live CDP panel traversal.
- **HUD Stability, Panel Responsiveness & Regression Tests ([core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [tests/panel-ui-audit-regressions.test.mjs](tests/panel-ui-audit-regressions.test.mjs))**:
  - Added auto-close TTLs for stale background tasks (`STALE_BG_TASK_TTL_MS` and `STALE_DAEMON_BG_TASK_TTL_MS`) and a fast settings-save path (`canUseFastPath`) in the panel server.
  - Expanded the automated test suite to `43` files (`tests/auto-skills.test.mjs`, `tests/mega-cross-system-e2e.test.mjs`, `tests/panel-ui-audit-regressions.test.mjs`).

---

## [3.34.1] — 2026-11-25

### Added & Fixed (Progress HUD Background Tasks, SimHash Clone Details, Router v4.2 Calibration & Utility Deduplication)
- **Background Task Tracking & Updated Progress HUD ([core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [core/task-progress.mjs](core/task-progress.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/05-progress-hud.js](sidecars/panel/ui-src/js/05-progress-hud.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/router-core.test.mjs](tests/router-core.test.mjs), [tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs), [tests/panel-full-ui-e2e.test.mjs](tests/panel-full-ui-e2e.test.mjs))**:
  - Implemented full background task history parsing in transcripts (`running`/`done`/`error`/`cancelled`, merging `toolSummary` and `task-*.log`, secret redaction, and auto-hiding finished tasks via `completedHoldMs`).
  - Moved **Subagents** and **Background** buttons to a dedicated row below the step list with expandable drawers, and removed the redundant saved-tokens pill from the HUD.
- **Bayesian Router v4.2 Calibration ([core/bayesian-router.mjs](core/bayesian-router.mjs))**:
  - Rebalanced `SIGNAL_WEIGHTS` and added automatic migration of asymmetric `v4.0 -> v4.2` priors (`migrateV40AsymmetricPriorsInPlace`).
- **SimHash Clone Pair Details in Background Sentinel ([core/background-sentinel.mjs](core/background-sentinel.mjs), [sidecars/panel/lib/panel-sentinel-adapter.mjs](sidecars/panel/lib/panel-sentinel-adapter.mjs), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [tests/background-sentinel.test.mjs](tests/background-sentinel.test.mjs))**:
  - Added collection and rendering of `clonePairs` details (file, symbol, line, similarity %, `detailRu`/`detailEn`) and reset on clearing findings.
- **Deduplication of Cache, PID & Live-Activity Utilities ([core/cache-dir.mjs](core/cache-dir.mjs), [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), [core/floating-hud.mjs](core/floating-hud.mjs), [core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs), [core/history-compactor.mjs](core/history-compactor.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/cpu-graph-contracts.mjs](core/cpu-graph-contracts.mjs), [core/cpu-sbfl-healer.mjs](core/cpu-sbfl-healer.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Extracted shared `pruneObjectMapByTimestamp`, `isPidAlive`, and `createBaseLiveActivityState` helpers into `core/cache-dir.mjs`.

---

## [3.34.0] — 2026-11-25

### Added & Improved (Plugin Auto-Updater, Lite/Full Panel, Ollama Installer, Hybrid Project Map Layers & Split-Turn Model Switch)
- **Safe GitHub Plugin Auto-Updater ([core/plugin-updater.mjs](core/plugin-updater.mjs), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Release check with 6-hour cache, strict GitHub domain allowlist, and `80 MB` archive limit; 1-click install preserving `router-state.json`, `.cache`, `checkpoints`, and `backups`, with `.git` dev-repo protection and symlink checks.
  - Added panel API routes: `/api/plugin/update-check`, `/api/plugin/update-status`, `/api/plugin/update-apply`, and `/api/plugin/update-dismiss`.
- **`Lite / Full` Panel Mode, UI Scale & 1-Click Ollama Auto-Installer ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui-src/js/01-workspace-wizard.js](sidecars/panel/ui-src/js/01-workspace-wizard.js), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [router-state.json](router-state.json))**:
  - Added `panelViewMode` switching (`full` / `lite` + `liteQuickCard`), adaptive `panelUiScale`, native folder pickers (`/api/project-graph/pick-folder`, `/api/gpu/pick-folder`), and local chat abort (`/api/local-chat/abort`).
  - Implemented 1-click Ollama auto-installation (`startOllamaInstallJob`) with custom `gpuOllamaDir` and HuggingFace mirror support (`gpuPreferHfMirror`).
- **Interactive Project Map — Hybrid Architectural Layers ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Hybrid layered layout with role columns, interactive filtering, draggable column headers, free node detaching/snapping back to layers, position reset, UI scale support, and custom project folder selection.
- **Split-Turn Model-Switch Handoff (AGY 2.35+) & End-to-End Progress Tracking ([core/hook-runner.mjs](core/hook-runner.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [rules/AGENTS.md](rules/AGENTS.md), [core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [tests/model-switch-split-turn.test.mjs](tests/model-switch-split-turn.test.mjs))**:
  - Support for pausing/ending a turn to unlock the model selector in AGY 2.35+, end-to-end scanning of Swarm/subagents and background tasks, and clean labeling of non-workspace chats ("No project" / "Без проекта").
- **Release Hygiene & Metadata Sync ([install.js](install.js), [scripts/pack-release.mjs](scripts/pack-release.mjs), [scripts/bump-version.mjs](scripts/bump-version.mjs), [skills/github-publish-guard/scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [README.md](README.md))**:
  - Validated `gpuOllamaDir` in the GitHub pre-publisher and installer, synced fallback versions in `core/plugin-updater.mjs`, and updated project counts (`56`/`64` core modules, `40` test suites).

---

## [3.33.1] — 2026-11-24

### Added & Fixed (`github-publish-guard` Skill & Project Map Improvements)
- **GitHub Publish Protection Skill ([skills/github-publish-guard/SKILL.md](skills/github-publish-guard/SKILL.md), [scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [tests/github-publish-guard.test.mjs](tests/github-publish-guard.test.mjs))**:
  - Zero-dependency pre-publish auditor (`npm run audit:github`) before pushing to GitHub: detects machine fingerprints and absolute user paths (`C:\Users\<user>`, `/Users/<user>`, `/home/<user>`), local hosts/LAN IPs, secrets/tokens, and dirty template `router-state.json` files.
  - Enforces GitHub policy rules (`50/100 MB` file limits, no tracked `.env`, keys, caches, or OS junk, presence of `LICENSE` / `.gitignore` / `README.md`) and metadata accuracy (version parity across `package.json`, `plugin.json`, `README.md`, `CHANGELOG.md`, `assets/banner.svg`, valid relative Markdown links, accurate counts, and optional `--remote` check against `origin` and GitHub Releases).
  - Added bilingual titles/tooltips in the panel catalog ([sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs)) and `install.js` registration; all `13` skills score `100/100 (Grade A)` in `npm run lint:skills`.
- **Interactive Project Map — Workspace Switcher & Launch Fixes ([sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Added `/api/project-graph/workspaces` route and `discoverUserProjectsForGraph` to switch workspaces directly inside the Project Map.
  - Fixed standalone `--app` cold start on Windows (removed `windowsHide: true` that hid the first window) and resolved collapsed left sidebar state on first open.

---

## [3.33.0] — 2026-11-24

### Added (Interactive Project Map — Phases 1–3)
- **Graph Core & In-RAM MCP ([core/project-graph-builder.mjs](core/project-graph-builder.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs))**:
  - Dependency graph builder with iterative Tarjan SCC cycle detection (`detectImportCyclesTarjan`), isolated orphan detection (`detectOrphanFiles`), test impact map (`testFilesByTarget`), token budget estimation (`estimateNodeTokens`), file AST symbol graph (`buildFileSymbolGraphPayload`), git churn parser (`parseGitChurnOutput`), and semantic hit aggregation (`aggregateSemanticGraphHits`).
  - Added 4 IPC routes to the RAM daemon: `/graph/project-map`, `/graph/path`, `/graph/symbols`, and `/graph/semantic-search`.
- **Panel Backend & Standalone Window ([sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Added 7 API routes: `/api/project-graph`, `/api/project-graph/path`, `/api/project-graph/git-diff`, `/api/project-graph/symbols`, `/api/project-graph/git-churn`, `/api/project-graph/semantic-search`, and `/api/project-graph/open-window`, plus standalone `?view=graph` window mode.
- **Interactive Project Map UI ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [07b-project-graph-lenses.js](sidecars/panel/ui-src/js/07b-project-graph-lenses.js), [07c-project-graph-visuals.js](sidecars/panel/ui-src/js/07c-project-graph-visuals.js), [07d-project-graph-spatial.js](sidecars/panel/ui-src/js/07d-project-graph-spatial.js), [head-body.html](sidecars/panel/ui-src/head-body.html), [styles.css](sidecars/panel/ui-src/styles.css), [00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui.html](sidecars/panel/ui.html))**:
  - `07-project-graph.js`: Folders / Files / Symbols detail levels, Layers (Sugiyama) and Cloud (Force) layouts, Global / Local (1–3 hops) modes, cluster Convex Hulls, folder drill-down, split inspector (Blast / Imports / Overview / Files), edge-aware adaptive tooltips, dark/light theme sync, and live `EN / RU` translation.
  - `07b-project-graph-lenses.js`: 5 engineering lenses (Architecture, Blast & Diff with 1–3 hop wave and live `git diff`, Cycles Tarjan SCC + orphans, Hotspots churn × coupling, Path A→B via `Shift+click`) and Context Cart with token counting and `@file:` dispatch to Smart Composer.
  - `07c-project-graph-visuals.js`: subsystem Edge Bundling, interactive minimap, AST symbol graph, local GPU semantic search (`Ollama` / lexical fallback), and Mermaid (`MMD`) / PNG export.
  - `07d-project-graph-spatial.js`: mega-scale support (5k–25k nodes) powered by Barnes-Hut `O(N log N)` spatial quadtree and zero-dependency WebGL2 Instanced Renderer (auto-enabled at `>=1200` nodes or manually).
- **Automated Tests & Docs ([tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs), [README.md](README.md))**:
  - Added 9 comprehensive tests covering build & CSP, API/IPC contracts, standalone `?view=graph` launch, lenses, AST symbols, git churn, GPU search, export, 5k-node Barnes-Hut/WebGL2 stress test, and E2E UX polish; updated project counts (`55`/`63` core modules, `37` test suites).

---

## [3.32.2] — 2026-11-23

### Fixed & Improved (Core, RAM/Graphify, Panel & Stress Auditor Audit)
- **In-RAM Memory & `RamMemoryEngine` Lifecycle**:
  - Fixed V8 heap leak in `RamMemoryEngine.evict()`: properly closes and nulls `fs.watch` (`ws.watcher`), timers, indexes (`files`, `tokenIndex`, `trigramIndex`, `fieldPostings`, `forwardDeps`, `reverseDeps`, `repoMapCache`, `speculativeSkeletonCache`, `arena`), and `memoizer.entries` (`~227–371 MB -> 12 MB` on mega-repos `fastapi`/`fiber`/`vite`) ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs)).
  - Disabled file watcher startup (`startWatcher: false`) for one-shot `/api/graph` requests and ensured guaranteed cleanup via `finally { tmpEngine.evict('all'); }` ([sidecars/panel/server.mjs](sidecars/panel/server.mjs)).
- **Polyglot Import Graph (Python + Go) & Docs Search**:
  - Implemented absolute Python import resolution (`pkg.sub.mod`), `go.mod` parsing, multi-line Go `import (...)` parsing, `*_test.go` matching, stale Go AST SQLite cache bypass, and downranking of translated `docs/<locale>/` files in `RamMemoryEngine.search()` ([core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs), [core/repo-mapper.mjs](core/repo-mapper.mjs), [core/cpu-ast-graph-compressor.mjs](core/cpu-ast-graph-compressor.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs)).
- **Control Panel, E2E & Release Packing**:
  - Captured pre-optimistic `_batchRollbackSnap` for `updateState()` rollback on HTTP 500, additive `skillModes` merging without resurrecting closed `panelCollapsedCards`/`panelOpenSpoilers`, safe DOM tooltip rendering without `innerHTML`, and bilingual tooltips in `applyHookProfileOverridesToUi()` ([sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/01-workspace-wizard.js](sidecars/panel/ui-src/js/01-workspace-wizard.js)).
  - Fixed TOCTOU file creation in `/api/setup-recommendations/apply` (`wx` flag), added Windows Defender `EPERM` retry (`retryWinFsOp` up to `30` attempts) when packing `Setup.exe` ([scripts/pack-release.mjs](scripts/pack-release.mjs)), fixed theme race in CDP test ([tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs)), and isolated `TUNNEL_CACHE_DIR` for Test 21 ([tests/router-core.test.mjs](tests/router-core.test.mjs)).
- **Hooks, Session Metrics, Localization & `deep-stress-auditor`**:
  - Added workspace fallback `pickSessionEntry` for `conversationId === 'default'` ([core/completion-gates.mjs](core/completion-gates.mjs)), `PRE_EDIT_SNAPSHOT_FILE` persistence between `gpuPostEditCritic` and `completionGates`, and `leanMode`/`terseMode` plus `shortcut:` auto-scanner wiring in `PostToolUse` ([core/hook-runner.mjs](core/hook-runner.mjs)).
  - Eliminated `EN/RU` leaks in [core/shortcut-debt-ledger.mjs](core/shortcut-debt-ledger.mjs), [core/router-cli.mjs](core/router-cli.mjs), and [core/project-setup-recommender.mjs](core/project-setup-recommender.mjs); added `null`-argument guards (`T6`), `LOCAL_SKILL_MD_CACHE` caching, and synced `User-Agent` ([core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs)), invalid RegExp handling in [skills/skill-architect/scripts/eval-skill-benchmark.mjs](skills/skill-architect/scripts/eval-skill-benchmark.mjs), and false-positive filtering in [skills/deep-stress-auditor/](skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs).

---

## [3.32.1] — 2026-11-23

### Fixed & Improved
- **Setup Wizard**:
  - Sending PC config to chat (`sendHardwareTunePrompt()` on Step 1) no longer closes the wizard early or skips Steps 2–4 ([03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)).
  - Step 4 resource summary (`.wiz-summary-v`) now wraps cleanly onto multiple lines without `...` truncation, and `.wiz-overlay` modal width is constrained for narrow viewports `<= 420px` ([styles.css](sidecars/panel/ui-src/styles.css)).
- **Panel Layout on Narrow Viewports (`420px`)**:
  - Fixed horizontal overflow of `.lg-card`, `.expert-spoiler`, `.smart-banner`, `.sunken-box`, `.control-row`, and `.sentinel-status-box` (`min-width: 0; max-width: 100%; flex-wrap: wrap` in [styles.css](sidecars/panel/ui-src/styles.css)).
  - Added automated right-overflow regression check (`offendingBoxes`) in [tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs).
- **State Reliability & Hook Profiles**:
  - Serialized `updateState(patch, opts)` requests through a patch-merging queue (`mergeStatePatches` / `flushPendingStateUpdates`), eliminating races and cancellations on rapid clicks ([02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js)).
  - `applyHookProfileOverridesToUi(profile, stateObj)` properly restores checkbox states and the active `#hookProfileGroup` button when switching back from `strict` to `standard`.
- **Full Live `RU ↔ EN` Synchronization**:
  - Removed hardcoded `active` class from the `EN` button in [head-body.html](sidecars/panel/ui-src/head-body.html), eliminating startup `EN` flicker when running in Russian.
  - Added caching and forced re-rendering of all collapsed, deferred, and diagnostic widgets (`flushAllRendersForLanguageChange()` for `AgentShield`, `GATES.md`, `Setup Doctor`, `Graphify v2`, `Shortcut Debt`, `Instincts`, `Episodes` in [02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js) and [00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js)) and cached Smart Composer quick chips `_smartChipsLastList` ([06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)).
  - Fixed `"Idle (waiting)"` leak in Background Sentinel ([panel-sentinel-adapter.mjs](sidecars/panel/lib/panel-sentinel-adapter.mjs)) and added bilingual `statusTextRu` / `statusTextEn` localization during GPU model cascade loading ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)).
  - Rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html).

---

## [3.32.0] — 2026-11-23

### Added & Adapted (Full 7-Layer `EN / RU` Bilingual Support)
- **Shared Localization Module [core/i18n.mjs](core/i18n.mjs)**: unified `normalizeLang`, `detectOsLocale`, `resolveStateLanguage`, `pickLang`, `detectTextLanguage`, and `readActiveUiLanguage` helpers for core, CLI, and installers.
- **Control Panel (`sidecars/panel/`) & Backend**:
  - Eliminated all Cyrillic leaks in `EN` mode across all 7 frontend modules ([00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js) … [06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)) and rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Bilingual output in [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/](sidecars/panel/lib/panel-telemetry-collectors.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [core/hardware-profiler.mjs](core/hardware-profiler.mjs), and [core/project-setup-recommender.mjs](core/project-setup-recommender.mjs).
- **AI Hooks, Rules & Core Auditors**:
  - Dynamic adaptation to `uiLanguage` (`en` / `ru`) in [rules/AGENTS.md](rules/AGENTS.md), [core/hook-runner.mjs](core/hook-runner.mjs), [core/model-profile.mjs](core/model-profile.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/completion-gates.mjs](core/completion-gates.mjs), [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/quota-pacer.mjs](core/quota-pacer.mjs), [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), [core/history-compactor.mjs](core/history-compactor.mjs), [core/agent-shield.mjs](core/agent-shield.mjs), [core/background-sentinel.mjs](core/background-sentinel.mjs), [core/runtime-wiretap.mjs](core/runtime-wiretap.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs), [core/friction-observer.mjs](core/friction-observer.mjs), [core/circuit-breaker.mjs](core/circuit-breaker.mjs), and [core/cpu-mutation-guard.mjs](core/cpu-mutation-guard.mjs) while preserving `*Ru`/`*En` contracts.
- **Local GPU Engine, Floating HUD & Skills**:
  - Localized [core/floating-hud.mjs](core/floating-hud.mjs), [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs), [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), and [core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs).
  - Added `--lang=en|ru` / `readActiveUiLanguage()` support in [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs), [skills/ui-ux-design-system/scripts/fetch-web-refs.mjs](skills/ui-ux-design-system/scripts/fetch-web-refs.mjs), [skills/delta-bug-minimizer/scripts/ddmin-runner.mjs](skills/delta-bug-minimizer/scripts/ddmin-runner.mjs), and [skills/ui-ux-design-system/SKILL.md](skills/ui-ux-design-system/SKILL.md).
- **Manifests, Installers, CLI & Tests**:
  - Pure English manifests [plugin.json](plugin.json), [sidecars/panel/sidecar.json](sidecars/panel/sidecar.json), and [package.json](package.json); expanded `EN + RU` version sync rules in [scripts/bump-version.mjs](scripts/bump-version.mjs).
  - OS locale auto-detection (`ru` / `en`, `--lang=en|ru` flags, `TUNNEL_LANG` env var) in [install.js](install.js), [install.sh](install.sh), [core/router-cli.mjs](core/router-cli.mjs), and WinForms C# 5.0 `Setup.exe` ([scripts/pack-release.mjs](scripts/pack-release.mjs)), plus English `uninstall.bat` alongside `Удалить плагин.bat` in the release bundle.
  - Expanded regression suite [tests/i18n-language.test.mjs](tests/i18n-language.test.mjs) (8 tests verifying zero Cyrillic in manifests, core modules in `EN` mode, and static `ui.html` DOM).

---

## [3.31.0] — 2026-11-23

### Added
- **Wave 1 — Minimal Diff Discipline (`Lean / Terse`), Shortcut Debt Ledger & Fresh-Test Gate**:
  - New settings `leanMode` (`off | lite | full | ultra`) and `terseMode` (`off | caveman | ultracave`) in [router-state.json](router-state.json), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), and the control panel ([sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/js/01-workspace-wizard.js](sidecars/panel/ui-src/js/01-workspace-wizard.js), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js)).
  - New module [core/shortcut-debt-ledger.mjs](core/shortcut-debt-ledger.mjs) (`scanShortcutDebt`, `extractFileShortcutMarkers`, `parseShortcutCommentBody`) to collect deliberate `// shortcut:` / `// ponytail:` markers and flag `no-trigger` debt without upgrade conditions, plus `debt` CLI subcommand in [core/router-cli.mjs](core/router-cli.mjs) and `/api/debt` route in [sidecars/panel/server.mjs](sidecars/panel/server.mjs).
  - Added diff reuse metrics (`computeDiffReuseMetrics`, `recordSessionReuseMetrics`, `getSessionReuseSummary`) and test freshness gate (`isVerificationTestCommand`, `recordSessionCodeEdit`, `recordSessionTestExecution`, `getSessionVerificationFreshness`) in [core/completion-gates.mjs](core/completion-gates.mjs); updated [agents/router-verifier.md](agents/router-verifier.md) and [GATES.md](GATES.md).
- **Wave 2 — Graphify v2 (Edge Confidence, `topologyHash`, Bridges & `dynamic_import`)**:
  - Added `EXTRACTED / INFERRED / AMBIGUOUS` edge confidence tags, deterministic `computeGraphTopologyHash`, `findSurprisingConnections`, `suggestArchitectureQuestions`, and `dynamic_import`/`re_exports` traversal in `queryAffectedBlastGraph` ([core/cpu-ast-graph-compressor.mjs](core/cpu-ast-graph-compressor.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs)).
  - Added `/api/graph` route and interactive "Graph Map / Tech Debt" drawer in [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js).
- **Wave 3 — OmniRoute Guardrails & RTK v2 Profiles**:
  - Idle tool-round stall protection (`recordAndCheckStalledToolRound`, `resetToolRoundHistory`) in [core/circuit-breaker.mjs](core/circuit-breaker.mjs).
  - Added stateless effort selection (`resolveStatelessTurnEffort`), cache warmth auditing (`computeCacheWarmthStatus`), and score-driven failover target selection (`resolveScoreDrivenComboTarget`) in [core/quota-pacer.mjs](core/quota-pacer.mjs).
  - Added `compressRtkCommandOutput` compression profiles (`git status`, test runner summaries) in [core/obs-masker.mjs](core/obs-masker.mjs).
- **Wave 4 — `agentskills.io` Linter, A/B Evals, Caveman Blocks & OpenSpec**:
  - `agentskills.io` spec and Negative Transfer linting in [skills/skill-architect/scripts/audit-skill.mjs](skills/skill-architect/scripts/audit-skill.mjs).
  - Deterministic skill A/B evaluator [skills/skill-architect/scripts/eval-skill-benchmark.mjs](skills/skill-architect/scripts/eval-skill-benchmark.mjs) and `eval-skill` subcommand in [core/router-cli.mjs](core/router-cli.mjs).
  - New module [core/reusable-blocks-specs.mjs](core/reusable-blocks-specs.mjs) for caching diagnostic micro-scripts (`saveReusableBlock`, `listReusableBlocks`) and bounded OpenSpec delta specs up to `50 KB` (`upsertOpenSpecDelta`, `readOpenSpecDelta`, `listOpenSpecDeltas`, `formatActiveSpecsForHandoff` in [core/session-handoff.mjs](core/session-handoff.mjs)), plus `spec` and `blocks` CLI commands.
  - Added test suite [tests/v331-sota-4waves.test.mjs](tests/v331-sota-4waves.test.mjs) (`36` total test suites).

### Fixed & Updated
- Added `isActivePluginInstallDir` in [core/hardware-profiler.mjs](core/hardware-profiler.mjs) to calibrate `mcp_config.json` on direct `git clone` into the plugins folder ([tests/router-core.test.mjs](tests/router-core.test.mjs)).
- Scoped Ollama offline backoff per origin endpoint (`ollamaOfflineEndpoint`) in [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs) and [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs).
- Converted paths via `pathToFileURL` in skills/programmatic-video-studio/scripts/lint-video-composition.mjs and [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs).
- Updated section numbering and counts (`53`/`61` core modules, `59` guardrails in UI & docs instead of `25+`, `36` test suites), rebuilt [sidecars/panel/ui.html](sidecars/panel/ui.html), and updated [LICENSE](LICENSE).

---

## [3.30.0] — 2026-11-23

### Added
- **Full Bilingual UI, Hooks & Rules (`EN` / `RU`)**:
  - `uiLanguage` setting (`en` / `ru`, defaulting to `en` for clean installs and releases while preserving user choice in [install.js](install.js) and [scripts/pack-release.mjs](scripts/pack-release.mjs); validated in [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs)).
  - Zero-dependency live panel translation engine [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js) and synchronous [sidecars/panel/ui.html](sidecars/panel/ui.html) build.
  - Dynamic adaptation of `SessionStart` headers (`EN-Chat` / `RU-Chat`) in [core/hook-runner.mjs](core/hook-runner.mjs), `Pre-Task Gate` hints in [core/tool-pruner.mjs](core/tool-pruner.mjs), and instructions in [rules/AGENTS.md](rules/AGENTS.md).
  - Localization test suite [tests/i18n-language.test.mjs](tests/i18n-language.test.mjs) and expanded dual-language version sync rules in [scripts/bump-version.mjs](scripts/bump-version.mjs).

---

## [3.29.0] — 2026-11-22

### Added
- **Project Stack Diagnostics & External Skill Registry Bridge**:
  - Stack analyzer and automation recommender [core/project-setup-recommender.mjs](core/project-setup-recommender.mjs) (built on `stack-detector.mjs`) with `/api/setup-recommendations` route in [sidecars/panel/server.mjs](sidecars/panel/server.mjs).
  - Safe external skill search & quarantine import bridge [core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs) with `AgentShield` scanning, `audit-skill.mjs` linting, binary file blocking, and `.user-skill.json` preservation across upgrades in [install.js](install.js).
- **Provider Failover, Design Extractor & Dogfooding**:
  - Failover chains and TTL cooldowns in [core/quota-pacer.mjs](core/quota-pacer.mjs) integrated with [core/swarm-controller.mjs](core/swarm-controller.mjs) directives.
  - Design token extraction to `DESIGN.md` ([skills/ui-ux-design-system/scripts/extract-design-md.mjs](skills/ui-ux-design-system/scripts/extract-design-md.mjs)), WCAG contrast & i18n overflow checks in [skills/ui-ux-design-system/scripts/audit-ui.mjs](skills/ui-ux-design-system/scripts/audit-ui.mjs), and interactive web auditor [skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs](skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs).
- **Mega-Repo Optimizations & Security**:
  - Accelerated `buildDocConfigReferenceGraph` and `RamMemoryEngine.getContextPack` ([tests/mega-repo-bottlenecks.test.mjs](tests/mega-repo-bottlenecks.test.mjs)), reduced polyglot auditor false positives, added UTF-16LE BOM `.agentignore` support in [core/security-guard.mjs](core/security-guard.mjs), and expanded leak detection in [core/agent-shield.mjs](core/agent-shield.mjs).

---

## [3.28.0] — 2026-11-21

### Added
- **Headroom CCR, 3-Layer Episodic Memory & Config Protection**:
  - Reversible terminal log compression and 3-layer episodic memory in [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs) with `ram_ccr_retrieve` and `ram_memory_recall` tools in [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) and [mcp_config.json](mcp_config.json).
  - Offline MCP/hook/skill security auditor [core/agent-shield.mjs](core/agent-shield.mjs) and user-friction instinct detector [core/friction-observer.mjs](core/friction-observer.mjs) evolving into [core/skill-crystallizer.mjs](core/skill-crystallizer.mjs).
  - Acceptance gates `GATES.md`, added-stub scanner, and Stop-hook anti-loop guard in [core/completion-gates.mjs](core/completion-gates.mjs).
- **Ecosystem Integrations, UX Matrix & Video Studio**:
  - `ux-matrix.json` pattern query CLI [skills/ui-ux-design-system/scripts/query-ux-matrix.mjs](skills/ui-ux-design-system/scripts/query-ux-matrix.mjs), `react-vercel-rules.md`, and open media search [skills/ui-ux-design-system/scripts/fetch-open-media.mjs](skills/ui-ux-design-system/scripts/fetch-open-media.mjs).
  - `Grill-Me` directives and 3D options in [core/tool-pruner.mjs](core/tool-pruner.mjs), explicit thinking depth enforcement in [core/model-profile.mjs](core/model-profile.mjs) and [rules/AGENTS.md](rules/AGENTS.md).
  - Programmable video studio skill skills/programmatic-video-studio/SKILL.md (HyperFrames / Remotion linter and procedural WAV/SFX synthesis).
  - Browser CDP panel layout E2E tests ([tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs)) and subprocess/install contract tests ([tests/v328-wave1-wave2.test.mjs](tests/v328-wave1-wave2.test.mjs), [tests/v328-ecosystem-integrations.test.mjs](tests/v328-ecosystem-integrations.test.mjs)).

---

## [3.27.0] — 2026-11-20

### Added
- **Smart Composer 2.0 (`@` Chips, Local Vision & Voice) in [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui.html](sidecars/panel/ui.html) & [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs)**:
  - Fast `@` context menu (`/api/composer/at-suggest`, `<10 ms`): `@file:`, `@symbol:`, `@git:diff`, `@git:staged`, `@error:last`, `@repo:`.
  - UI screenshot pasting (`Ctrl+V` / drag-and-drop, `<=4 MB` limit) and local visual audit via `analyzeUiScreenshotLocally` (Gemma 4 `/api/chat` with `images`, `/api/composer/vision`, **0% cloud tokens**).
  - Optional Web Speech API dictation (`#chk-composerVoiceEnabled`, `structureVoiceTranscriptLocally`, `/api/composer/voice-structure`).
- **Cloud-Free Pre-Commit (`✓ Commit · 0 tok`) in [core/background-sentinel.mjs](core/background-sentinel.mjs)**:
  - `prepare_commit` combines Shadow Guard (AST/imports/LSP), diff secret-leak scan, Local BugBot cache/audit, and Conventional Commit message generation (`generateLocalCommitSummary` with offline fallback).
- **Isolated CPU Semantic Mutation Guard (`core/cpu-mutation-guard.mjs`)**:
  - Verifies test suite strength against 1-point boundary mutants in a temporary OS copy without touching project sources (`runSemanticMutationGuard`, optional `#chk-mutationGuardEnabled` toggle, and lazy `mutation_guard_check` MCP tool in [mcp_config.json](mcp_config.json)).

---

## [3.26.0] — 2026-11-20

### Added
- **Live Error Wiretap & Automated `git bisect` (`core/runtime-wiretap.mjs`)**:
  - `node core/ag-cli.mjs watch <cmd...>` streams process output and captures crashes into `.cache/runtime-wiretap.json` (SimHash64 deduplication, log/secret redaction, `±6`-line local stack frame extraction).
  - Lazy MCP tool `git_bisect_auto` (`"eager": false` in [mcp_config.json](mcp_config.json)) for automated binary regression commit search in a temporary `git worktree` without modifying the working tree.
  - Interactive `#wiretapAlertBar` crash banner in Smart Composer plus `/api/wiretap/fault`, `/api/wiretap/faults`, and `/api/wiretap/clear` routes.
- **Quota Predictor & Prefix Stability Audit (`core/quota-pacer.mjs`)**:
  - 30/60-minute rolling quota window (`Hydrogen / Orchestrator / Neon / Carbon`, `Pro` / `Ultra` limits) plus `#quotaPacerBadge` and Gemini 4 static prefix immutability audit (`>=4096` tokens).

---

## [3.25.0] — 2026-11-20

### Added
- **Turn-Level Time-Machine in [core/shadow-guard.mjs](core/shadow-guard.mjs) & [core/hook-runner.mjs](core/hook-runner.mjs)**:
  - Binds all `edit_file` / `write_file` snapshots to `turnId` and the user's turn label.
  - Implemented `listTurnCheckpoints`, `getTurnDiffSummary`, and atomic `rollbackTurn` restoring the earliest pre-turn state of every modified file and removing newly created files from that turn.
- **Isolated Git Sandbox (`core/shadow-worktree.mjs`)**:
  - Works inside a single detached `git worktree` (`.cache/worktrees/wt_*`) without touching the main working tree: `createShadowWorktree`, `runInShadowWorktree`, `getShadowWorktreeDiff`, `promoteShadowWorktree` (with mandatory shadow checkpoint), and `discardShadowWorktree`.
  - Added `By Turns / By Files` switch, `↶ Rollback Turn` button, `/api/checkpoints/turns`, `/api/checkpoints/rollback-turn`, `/api/worktree/action`, and `#chk-shadowWorktreeEnabled` toggle in the panel.

---

## [3.24.0] — 2026-11-20

### Added
- **NVMe Knowledge Hub on `node:sqlite` (`core/sqlite-knowledge-hub.mjs`)**:
  - Persistent storage for `RepairKV` buckets and SHA-1 AST metadata in WAL database `.cache/tunnel-knowledge.sqlite` for instant cold starts after reboot (without duplicating the `i8bin-v2` binary index).
  - **Victory Recipes (`victory_recipes`)**: automatically records successful test fixes in [core/hook-runner.mjs](core/hook-runner.mjs) and injects `🏆 [Victory Recipe]` hints in `PreInvocation`.
  - **Cross-Project Federation (`repo_federation`)**: links companion repositories (`includeFederated` in `ram_search`) with management UI in the panel ([sidecars/panel/ui.html](sidecars/panel/ui.html), `/api/knowledge/recipes`, `/api/knowledge/federation`).

---

## [3.23.0] — 2026-11-20

### Added
- **Live LSP Bridge (`core/lsp-bridge.mjs`)**:
  - Zero-dependency `Content-Length` JSON-RPC 2.0 multiplexer over `stdio` for `typescript-language-server`, `pyright-langserver`/`pylsp`, `gopls`, and `rust-analyzer` with idle auto-unload.
  - Integrated instant type checking into `/hook/post-edit` and `PostToolUse` (`🧬 [LSP Type Check]`), background diagnostics collection in [core/background-sentinel.mjs](core/background-sentinel.mjs), three lazy MCP tools (`lsp_diagnostics`, `lsp_references`, `lsp_code_actions` in [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) and [mcp_config.json](mcp_config.json)), and `#chk-lspBridgeEnabled` toggle in the panel.

---

## [3.22.0] — 2026-11-18

### Added
- **CPU SOTA Suite (Zero VRAM)**:
  - Implemented 2..3-hop `Personalized PageRank` (`computeBipartiteSymbolPPR`), `Git Co-Change` evolutionary coupling, export arity & key checks, 64-bit AST `SimHash` clone radar, `SBFL Ochiai` defect localization over `NODE_V8_COVERAGE`, `Bitap` fuzzy patch recovery, and fact-table extraction in [core/cpu-graph-contracts.mjs](core/cpu-graph-contracts.mjs) and [core/cpu-sbfl-healer.mjs](core/cpu-sbfl-healer.mjs); integrated with [core/auto-verifier.mjs](core/auto-verifier.mjs), [core/diff-patcher.mjs](core/diff-patcher.mjs), and `chk-cpuSotaEngines`.
- **Zero-Copy `SharedArrayBuffer` RAM Arena, `CSR` Index & `Prefetch`**:
  - Created [core/ram-sota-arena.mjs](core/ram-sota-arena.mjs) (`SharedRamArena`, flat `Uint32Array`-backed `CsrInvertedIndex`, `orderSlicesPrefixStable` for prefix cache stability).
  - Integrated zero-copy buffer passing to the worker pool (`zeroCopyTasks`), speculative 1-hop dependent AST skeleton prefetch after edits (`scheduleSpeculativePrefetch`), and lazy `CSR` indexing in [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs) and [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs).
- **Cross-Step *ACON* Memoization & Post-Compaction *RepairKV* Memory**:
  - Added `/hook/memo-check`, `/hook/memo-record`, and `/hook/compaction-archive` routes in [core/ram-sota-arena.mjs](core/ram-sota-arena.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), and [core/history-compactor.mjs](core/history-compactor.mjs) to intercept unchanged long `run_command` outputs with loop protection and restore forgotten facts in `PreInvocation`.
- **GPU ↔ DDR5 RAM Synergy, `OLLAMA_NUM_PARALLEL=1` & Hardware Ceilings**:
  - Added `OLLAMA_NUM_PARALLEL=1` in [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) (saving 1.5–3 GB VRAM on KV-cache slots), persistent LRU/SimHash cache for `gpu_distill` and `Post-Edit Critic` (`.cache/gpu-distill-cache.json`), and background GGUF weight warming in host DDR5 (`warmGgufModelsInHostRam`).
  - Added dynamic hardware ceilings (`computeHardwareCeilings`) scaling up to `16–24 GB RAM` and `24` CPU threads on 64 GB / 32-thread workstations, `#chk-ramSotaEngines` and `#chk-gpuWarmHostRamCache` toggles, and SOTA RAM savings accounting in [core/hardware-profiler.mjs](core/hardware-profiler.mjs), [install.js](install.js), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), and [sidecars/panel/ui.html](sidecars/panel/ui.html).

---

## [3.21.0] — 2026-11-17

### Added
- **`Frozen Prefix` Shield & Gemini 4 Prefix Quantization (`4096-Token Floor Snap`)**:
  - Removed volatile `Updated:` timestamps from the `SessionStart` prefix in [core/session-handoff.mjs](core/session-handoff.mjs), added word-boundary-safe `truncateCleanly` with balanced brackets and POSIX path normalization; added small-repo padding above 4096 tokens in [core/hook-runner.mjs](core/hook-runner.mjs) (`buildCacheAlignedInjection`) and pre-edit snapshot buffer `.cache/pre-edit-last.json` for accurate `Post-Edit Critic` diffs.
- **Cascading `Post-Edit Critic` & `UTF-16LE/BE` Support in `gpu_distill`**:
  - Added `decodeTextBufferAutoUtf` in [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) (transparent `UTF-16LE`/`UTF-16BE` PowerShell log decoding with/without BOM while keeping binary guards), fixed cascading fallback to `qwen3:4b` on VRAM pressure (`ollamaTagsCache`), and added enclosing scope header injection.
- **In-RAM `2-Hop Contracts`, `SWE-Pruner` Skimmer, `Cross-Layer Seams` & `AST-Delta`**:
  - Implemented `getTwoHopContractStrip` (embedded in `getContextPack`), `skimCodeBlocksByQuery`, `findCrossLayerSeams`, compact `120|` line format (`compactLines`), and `foldBoilerplateHead` in [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs); added `astSymbolSummary` in [core/cpu-delta-reread.mjs](core/cpu-delta-reread.mjs).
- **`RTK v2` Terminal Filter + `Zero-Turn Fault Pinning`**:
  - Added `\r` progress-spinner and `UTF-16` null stripping, system stack-frame folding (`[... N internal frames folded]`), and linear $O(N)$ `extractTopFaultCodePin` (`📌 [Fault Pin ...]`) in [core/obs-masker.mjs](core/obs-masker.mjs).
- **`TOON v2` Serialization, `Fuzzy-AST` Patcher & `AgentDiet`**:
  - Added `canonicalizeJson`, `toPosixRelPath`, and `flattenNestedConfigToDotPaths` in [core/toon-formatter.mjs](core/toon-formatter.mjs) and [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs).
  - Added `Fuzzy Indentation & Trailing-Whitespace Snap` with adaptive indent-step scaling in [core/diff-patcher.mjs](core/diff-patcher.mjs); added `analyzeAgentDietTrajectoryWaste` in [core/history-compactor.mjs](core/history-compactor.mjs).
- **Cognitive Autopilot: `Chain-of-Draft`, `FailFast-RestartSmart`, `ReasoningBank` & `CoDyn Bayesian Router`**:
  - Added `buildAdaptiveReasoningDirective`, native artifact-approval detection (`The user has approved this document.`), and Russian-to-DOM/settings entity anchoring (`anchoredEntities`) in [core/tool-pruner.mjs](core/tool-pruner.mjs).
  - Added `detectSemanticOscillation` and 5-line `buildCleanRestartOverlay` in [core/circuit-breaker.mjs](core/circuit-breaker.mjs); `firstPassRate` and `expectedTurnsEstimate` metrics in [core/bayesian-router.mjs](core/bayesian-router.mjs); `recordContrastiveLesson` in [core/pitfall-ledger.mjs](core/pitfall-ledger.mjs).
- **Token ROI Benchmark & Unified CLI `--output`**:
  - Created [scripts/benchmark-token-roi.mjs](scripts/benchmark-token-roi.mjs) (`npm run benchmark:roi`) and [tests/v321-sota.test.mjs](tests/v321-sota.test.mjs); added `--output`/`-o` (clean UTF-8) across 4 skill CLIs and `mcpSchemaTaxTokens` accounting in [sidecars/panel/server.mjs](sidecars/panel/server.mjs).

### Fixed
- **Auto-Clearing `Pitfall Ledger` for Suites & Redirects**: updated `resolveTestPitfallsFromCommand` in [core/hook-runner.mjs](core/hook-runner.mjs) to support diagnostic redirects (`2>&1`, `| obs-masker`) and partial clearing of passing test files in `tests/*.test.mjs` glob runs; purged 3 stale passing-test entries.
- **Auto-Syncing `--max-old-space-size` in Installed `mcp_config.json`**: updated `saveState` in [sidecars/panel/server.mjs](sidecars/panel/server.mjs) to synchronize V8 heap limits across both the working copy and installed plugin.

---

## [3.20.0] — 2026-11-17

### Added
- **Transparent `RTK-Shield` CLI Interceptor**:
  - Added `compressRtkCommandOutput` in [core/obs-masker.mjs](core/obs-masker.mjs) (collapses dozens of passing TAP/test-runner lines into `[✓ RTK-Test Summary: ...]` and compresses large `git diff` output while preserving file stats) and guards against unbounded `git log -p/--patch` or unfiltered lockfile reads in [core/security-guard.mjs](core/security-guard.mjs).
- **`Serena-Lite AST Ops` Symbol Navigation & Surgery**:
  - Added `callGraph: true` to `ram_slice` ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs)) to extract full symbol bodies plus 1-hop callers and callees from `RepoGraph`.
  - Implemented `computeSymbolReplacement` and `applySymbolReplacement` in [core/diff-patcher.mjs](core/diff-patcher.mjs) for atomic AST-bounded symbol body replacement with in-memory syntax validation; wired `patch-symbol` into [core/ag-cli.mjs](core/ag-cli.mjs) and [core/router-cli.mjs](core/router-cli.mjs).
- **`SWE-Pruner` Phase-Aware Context Budgeting**:
  - Added `inferContextPruningPhase` (`explore | edit | debug`) in [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) and [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) to adapt `ram_context_pack` (AST skeleton while exploring, `Program Slicer` data-flow slices while debugging).
- **Tabular `TOON` Serialization (`-35..60%` Tokens)**:
  - Created [core/toon-formatter.mjs](core/toon-formatter.mjs) (`encodeToonTable`, `crushJsonArrayToToon`, `formatRepoMapToon`) with `format: 'toon'` in [core/cpu-log-json-compressor.mjs](core/cpu-log-json-compressor.mjs) and `toon: true` in `getFastRepoMap` / `ram_context_pack`.
- **Bilingual `RU-EN` Lexicon (260+ IT Roots) & `Voice/RU Prompt Pivot`**:
  - Created [core/ru-en-lexicon.mjs](core/ru-en-lexicon.mjs) (`O(1)` prefix index without VRAM), integrated into [core/cpu-reranker.mjs](core/cpu-reranker.mjs) and [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) (`search`).
  - Added `compileVoiceOrLongRuPromptPivot` in [core/tool-pruner.mjs](core/tool-pruner.mjs) and [core/hook-runner.mjs](core/hook-runner.mjs) to compress verbose conversational/voice Russian prompts into concise English briefs.
- **Post-Edit Diff Reviewer (`Post-Edit Critic`)**:
  - Added ultra-fast CPU undeclared-identifier detector (`scanAddedIdentifiersForRefBugs`) and optional local GPU `gemma4:12b` diff review (`critiqueEditedDiffLocally`) in [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), and `gpuPostEditCritic` setting.
- **Prefix Cache Shield & 4-Part Token Savings Counter in Panel**:
  - Added token savings breakdown (`⚡ Cache`, `🧠 RAM`, `⚙️ CPU`, `🎮 GPU`), Implicit Cache hit badge (`Cache: X%`), and `chk-gpuPostEditCritic` toggle in [sidecars/panel/server.mjs](sidecars/panel/server.mjs) and [sidecars/panel/ui.html](sidecars/panel/ui.html); added `\n` normalization in `buildCacheAlignedInjection` ([core/hook-runner.mjs](core/hook-runner.mjs)).

### Fixed
- **Auto-Clearing `Pitfall Ledger` on Passing Tests**: fixed `TEST_OUTPUT_FAIL_RE` false positives on passing `✔` lines containing `AssertionError` or `×`, and ensured test failure entries tied to implementation files are cleared in [core/hook-runner.mjs](core/hook-runner.mjs) (`resolveTestPitfallsFromCommand`).

---

## [3.19.0] — 2026-11-17

### Added
- **Optical Live CPU Pool Telemetry & Unified Resource Limits**:
  - Added inter-process `cpu-live-activity.json` tracker (`beginCpuLiveWork`, `endCpuLiveWork`, `recordCpuInstantWork`, `getCpuLiveActivity`) with `2.8 s` afterglow in [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), wired into parallel verification ([core/auto-verifier.mjs](core/auto-verifier.mjs)), reranker ([core/cpu-reranker.mjs](core/cpu-reranker.mjs)), and `ddmin` minimizer ([skills/delta-bug-minimizer/scripts/ddmin-runner.mjs](skills/delta-bug-minimizer/scripts/ddmin-runner.mjs)).
  - Added `topCpuLivePill` header capsule and segmented `cpuLiveUnitCard` ("CPU Threads") for both themes (`glass_teal` and `studio_titanium`) in [sidecars/panel/ui.html](sidecars/panel/ui.html), and grouped `cpuMaxThreads` alongside In-RAM and VRAM limits.
- **Auto-Unload VRAM on Antigravity Exit (`gpuUnloadOnExit`)**:
  - Implemented automatic Ollama model unloading when the last active Antigravity process exits in [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) (`handleMcpDaemonExit`) and [sidecars/panel/server.mjs](sidecars/panel/server.mjs) (`handleSidecarExitCleanup`, `hasLiveRamDaemon`).
- **Persisting Collapsed Panel Cards & Spoilers**:
  - Added persistent `panelCollapsedCards` and `panelOpenSpoilers` maps validated via `sanitizeBooleanIdMap` in [sidecars/panel/server.mjs](sidecars/panel/server.mjs) and [router-state.json](router-state.json).
- **`--help` / `-h` Support for Skill CLI Scripts**:
  - Added standard `--help` output to `run-codemod.mjs`, `run-stress-audit.mjs`, `slice-variable.mjs`, `build-showroom.mjs`, and `fetch-web-refs.mjs`.

### Changed
- **Native `Swarm` Worker Lifecycle & `worktrees`**:
  - Added board-brief worker auto-detection (`recorded on the board as #N for @name`), `narrator` / `stall monitor` role matching, board system wakeups (`isBoardWakeup`), `worktrees/<parentCid>/<branch>` paths (`parseAntigravityWorktreePath`), proper `completed (100%)` transitions for `swarm_wait`/stopped workers, `[object Object]` protection in `matchedFiles`, `auto_all` / `always_ask` modes, and auto-tiering (`hydrogen_auto` / `argon_auto` / `carbon_auto`) across [core/model-profile.mjs](core/model-profile.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/swarm-controller.mjs](core/swarm-controller.mjs), and [core/hook-runner.mjs](core/hook-runner.mjs).
- **Adaptive Memory Limits up to 32 GB & Live Indexing**:
  - Raised In-RAM and VRAM context ceiling to `32 GB`, added `warmWorkspaceVectorsOnce` deduplication, `onFileUpsert` callback, and retry file locking on atomic `i8bin-v2` writes in [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), and [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs).
- **Analytical Modal Questions (`READ_ONLY_MODAL`) & Worker/Reranker Guards**:
  - Added `isModalAnalyticalQuestion` to skip unnecessary `ask_question` prompts on analytical questions ([core/tool-pruner.mjs](core/tool-pruner.mjs)), stripped unsafe V8/CLI flags in `getSafeWorkerExecArgv` ([core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs)), and enforced word-boundary matching for short tokens (`<=3` chars) in [core/cpu-reranker.mjs](core/cpu-reranker.mjs).

---

## [3.18.0] — 2026-11-15

### Added
- **Semantic Vector Skill Index (`qwen3-embedding:0.6b` + `gemma4:12b`)**:
  - Implemented two-stage AI skill matching `matchSkillsAi` with contrastive `__none__` anchors, removal of hardcoded `SKILL_DOMAIN_KEYWORDS`, and semantic lesson distillation across [core/skill-crystallizer.mjs](core/skill-crystallizer.mjs), [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs), and [core/tool-pruner.mjs](core/tool-pruner.mjs).
- **Optical Live RAM & GPU Telemetry**:
  - Separated quiet memory standby from active computation (`classifyOllamaWorkRequest`, `RamMemoryEngine.liveActivity`), added smooth 3-second afterglow and integrated token-savings indicators for both themes (`glass_teal` and `studio_titanium`).
- **Local GPU Model Selector & Direct In-Chat Model Search**:
  - Added `sel-gpuChatModel` / `sel-gpuEmbedModel` dropdowns and direct `model_search_prompt` (`buildAiModelSearchPrompt`) dispatch to chat without an intermediate modal ([core/hardware-profiler.mjs](core/hardware-profiler.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui.html](sidecars/panel/ui.html)).

### Changed
- **Post-Scout AI Triage & UI Heading Filtering**:
  - Stripped UI card titles in `stripUiTitlesForIntentClassification`, prioritized AI verdict after reading real code (`XL → M`), added two-way selector mismatch checks and zero-badge pre-estimates ([core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [rules/AGENTS.md](rules/AGENTS.md)).
- **Auto-Clearing Fixed Test Failures in `Pitfall Ledger`**:
  - `resolveTestPitfallsFromCommand` and `PostToolUse` hook automatically purge resolved `test_failure` entries after passing test runs.
- **Release & Versioning Pipeline Hardening**:
  - Eliminated ReDoS risk in `SEMVER_RE` and expanded synced files (`README.md`, `assets/banner.svg`, `SKILL.md`) in [scripts/bump-version.mjs](scripts/bump-version.mjs), added auto-cleanup of old builds in [scripts/pack-release.mjs](scripts/pack-release.mjs), and expanded `DRIFT_CHECK_FILES`.

---

## [3.17.0] — 2026-11-15

### Added
- **Independent Verifier & `Stop` Lifecycle**:
  - Added read-only subagent [router-verifier.md](agents/router-verifier.md) for independent verification of edits, test suites, and audit gates on `L`/`XL` tasks and inside `Swarm`.
  - Subscribed to the `Stop` hook in [hooks.json](hooks.json) for guaranteed task progress finalization.
- **`PreInvocation` Hook & Installed Plugin Drift Guard**:
  - Added zero-token status badge `buildZeroTokenUserBadgeStep` (`user_markdown`) and source-vs-installed sync check `checkInstalledPluginDrift` in [core/hook-runner.mjs](core/hook-runner.mjs).
- **End-to-End Versioning System**:
  - Added synchronous version check and bump script [scripts/bump-version.mjs](scripts/bump-version.mjs) (`npm run version:check`, `version:patch`, `version:minor`) and unit tests [tests/version-sync.test.mjs](tests/version-sync.test.mjs).
- **Documentation & Product Rebrand**:
  - Rebranded product to **The Tunnel** (`The Tunnel · AI Model Router`) while preserving internal package ID `antigravity-model-router` for full cache, MCP, and config compatibility.
  - Created full [CHANGELOG.md](CHANGELOG.md) included in release bundles.

### Changed
- **Stable Progress Scale up to 30 Steps**: increased timeline step cap to `30` in [core/task-progress.mjs](core/task-progress.mjs) and [sidecars/panel/ui.html](sidecars/panel/ui.html), eliminating percentage regressions (`100% → 0% → 16%`) during planner-to-executor `Orchestrator (Carbon)` handoffs via `exit_plan_mode`.
- **Diagnostic Precision & False-Positive Filtering**: updated `formatCompactProcessError` and `runImpactedMicroTests` in [core/auto-verifier.mjs](core/auto-verifier.mjs) to filter passing TAP/`node:test` lines (`✔`, `✓`, `ok N`), and `recordPitfall` in [core/pitfall-ledger.mjs](core/pitfall-ledger.mjs) to ignore false-positive summaries.
- **ReDoS Resilience**: eliminated potential ReDoS patterns in `extractPrimarySymbolFromSnippet` and `formatCommandStepLabel` ([core/task-progress.mjs](core/task-progress.mjs)).

---

## [3.16.0] — 2026-11-14

### Added
- **`skill-architect` Meta-Skill & Local Skill Linter**:
  - Added 11th built-in skill [skills/skill-architect/SKILL.md](skills/skill-architect/SKILL.md) (*Progressive Disclosure 2.0*, *Negative Transfer* protection, *Merge-Over-Create* policy).
  - Added deterministic auditor and trigger benchmark [skills/skill-architect/scripts/audit-skill.mjs](skills/skill-architect/scripts/audit-skill.mjs) (`npm run lint:skills`) — all 11 built-in skills scored `100/100 (Grade A)`.
  - Upgraded auto-crystallization engine [core/skill-crystallizer.mjs](core/skill-crystallizer.mjs) (v2, *EvoSkill* error distillation).
- **Zero-LLM Web Reference Pipeline**:
  - Added [skills/ui-ux-design-system/scripts/fetch-web-refs.mjs](skills/ui-ux-design-system/scripts/fetch-web-refs.mjs) to extract CSS/design tokens, `og:image`, and preview cards directly without launching a heavy browser subagent or burning cloud tokens.

---

## [3.15.0] — 2026-11-14

### Added
- **Monotonic Multi-Chat Progress Engine**:
  - Created [core/task-progress.mjs](core/task-progress.mjs) with a monotonic progress scale (`MAX_RUNNING_PERCENT = 92`), `<= 35%` cap prior to code edits (`hasCodeEdits`), and 3-tier synthesis of compact technical stages from `exit_plan_mode` and AST/commands.
  - Hierarchical subagent & Swarm worker nesting (`inspectSubagentTranscriptMeta` up to `64 KB` in [core/model-profile.mjs](core/model-profile.mjs)) with `cid__wsHash` deduplication and active project grouping (`.ag-project-group`).
- **Parallel Window Isolation in RAM MCP**:
  - Added per-window workspace binding on `initialize` (`extractClientRootFromInitialize`) and active-project relative path resolution in [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs).
- **Accurate Ollama VRAM Accounting & Optional Floating HUD**:
  - Implemented `reconcileLoadedModelsVram` in [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) for accurate VRAM reporting of multimodal builds like `gemma4:12b`.
  - Added [core/floating-hud.mjs](core/floating-hud.mjs) (disabled by default via `floatingHudEnabled: false`).

### Changed
- **Two Refined Visual Themes**: standardized [sidecars/panel/ui.html](sidecars/panel/ui.html) and [sidecars/panel/server.mjs](sidecars/panel/server.mjs) on dark **iOS Liquid Glass** (`glass_teal`) and refined light **Peach Porcelain** (`studio_titanium`); removed intermediate themes.
- **Expert Parameters & Localization**: expanded panel from `12` to `20` guardrails (`22` contours + `14` hardware/swarm flags = `36` keys in `GUARDRAIL_KEYS`) and localized all 47 built-in skill cards.

---

## [3.14.0] — 2026-11-14

### Added
- **Universal Polyglot Auditor SOTA 2026 (`deep-stress-auditor`)**:
  - Decoupled from internal plugin symbols into a zero-config 7-module polyglot engine (`stack-detector`, `file-worker-tasks`, `graph-and-contracts`, `sandbox-fuzzer`, `fuzz-worker`, `native-runners`, `report-formatter`) in [skills/deep-stress-auditor/scripts/](skills/deep-stress-auditor/scripts/).
  - Dual-contour `T1–T6` analysis matrix (JS/TS, Python, Go, Rust, C/C++, HTML, configs), CWE Source→Sink taint analysis, ReDoS, races/leaks, UI-API contracts, and sandbox fuzzing with `ddmin`.
  - Added dedicated test suite [tests/deep-stress-auditor.test.mjs](tests/deep-stress-auditor.test.mjs).

---

## [3.13.0] — 2026-11-14

### Added
- **3D Triage Matrix (`Breadth × Depth × Risk`)**:
  - Added `computeTask3DMatrix` and `buildAdaptive3DOptionsBlueprint` in [core/tool-pruner.mjs](core/tool-pruner.mjs) and [core/model-profile.mjs](core/model-profile.mjs) with `Critical-Blast` escalation for fragile nodes and `reverseDeps >= 4`.
  - Added anti-boilerplate filter `evaluateAskQuestionSelectorGuard` in [core/hook-runner.mjs](core/hook-runner.mjs) and continuous `[plan review]` orchestrator support.
- **Live Telemetry Polling**: lightweight `GET /api/telemetry` endpoint polled sequentially every `2.8 s` with auto-pause when the tab is hidden.

---

## [3.12.0] — 2026-11-14

### Added
- **Release Build Pipeline ([scripts/pack-release.mjs](scripts/pack-release.mjs))**:
  - Compiles standalone Windows installer `*-Setup.exe` (C# WinForms GUI + `--silent` / `/S` + `--uninstall` + embedded `.ico` and payload).
  - Generates portable UTF-8 `ZIP`, `SHA256SUMS.txt`, `release-manifest.json`, plus [install.bat](install.bat), [install.sh](install.sh), [Установить плагин.bat](Установить%20плагин.bat), and auto-generated `Удалить плагин.bat`.

---

## [3.11.0] — 2026-11-14

### Changed
- **iOS 26 Liquid Glass Panel Redesign**:
  - Retired the legacy Windows 95 aesthetic (`MODEL_ROUTER.EXE`, `SETUP_WIZARD.EXE`, `.win95-glass-window`).
  - Introduced glass cards (`backdrop-filter: blur`), specular borders, and a floating navigation pill with a sliding indicator.
  - Removed obsolete `workerModel` (`Flash 3.8`) toggle and key with automatic migration in [install.js](install.js).
  - Switched from single-chat telemetry to incremental aggregate token-savings statistics across all conversations.

---

## [3.10.0] — 2026-11-14

### Added
- **Flexible `UI/UX Preview Gate` (`uiInspirationMode`)**:
  - Strategy selector (`ask | showroom | web_refs`) via panel and [rules/AGENTS.md](rules/AGENTS.md), plus interactive A/B/C showroom generator [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs).
- **GPU Boost**:
  - Dedicated embedder VRAM keep-alive (`gpuEmbedKeepAlive: "90m"`), background warm-up, and zero-token local file distillation `@file:<path>` in [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs).

---

## [3.9.0] — 2026-11-14

### Added
- **Cross-Platform Hardware Auto-Profiler ([core/hardware-profiler.mjs](core/hardware-profiler.mjs))**:
  - Auto-detects CPU (`Intel` / `AMD` / `Apple` / `ARM`), RAM capacity (`1–12 GB` safe buffer), GPU (NVIDIA / AMD / Intel / Apple), and subscription tier on first launch and installation.
- **5-Phase Security & Isolation Hardening**:
  - Sidecar CSP/Origin and `window.sidecar.fetch` protection, inter-process JSON file locks ([core/safe-json.mjs](core/safe-json.mjs)), POSIX/ADS/Win32 path filters ([core/security-guard.mjs](core/security-guard.mjs)), and per-session isolation in [core/circuit-breaker.mjs](core/circuit-breaker.mjs) and [core/shadow-guard.mjs](core/shadow-guard.mjs).

---

## [3.8.0] — 2026-11-14

### Added
- **Multi-Threaded CPU Coprocessor & Cross-Reranker**:
  - Auto-scaling `node:worker_threads` pool with idle `unref()` ([core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs)).
  - Trigram inverted index + `BM25F` and Zero-VRAM CPU Cross-Reranker (`< 15 ms`) in [core/cpu-reranker.mjs](core/cpu-reranker.mjs).
  - Parallel micro-test execution and `ddmin` delta bug minimizer ([skills/delta-bug-minimizer/scripts/ddmin-runner.mjs](skills/delta-bug-minimizer/scripts/ddmin-runner.mjs)).

---

## [1.0.0 – 3.7.0] — 2026-11-04 .. 2026-11-14

### Early-Generation Milestones
- **v3.0 – v3.7**: Personalized PageRank (`d=0.50`) & `[Zero-Turn Gold Context]`, adaptive Bayesian v2 routing with 14-day half-life and `fragileFiles` matrix, In-RAM MCP server (`ram-memory-mcp.mjs`, up to 12 GB), quantized local GPU search `i8bin-v2` (Ollama `qwen3-embedding:0.6b` + `gemma4:12b`), Gemini 4 family support (`Hydrogen`, `Carbon`, `Argon`, `Orchestrator`), and native Swarm coordination (`core/swarm-controller.mjs`).
- **v2.0 – v2.5**: single-pass `RepoMap` AST index, Function X-Ray, transactional patches & `Shadow Guard` checkpoints, `Circuit Breaker`, history compaction, and episodic `Pitfall Ledger`.
- **v1.0 – v1.2**: initial plugin release, core routing hooks, and `Glass 95` control panel (`sidecars/panel`).
