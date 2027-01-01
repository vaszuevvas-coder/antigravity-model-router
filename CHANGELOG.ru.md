# История изменений (Changelog) — **The Tunnel**

> **Язык / Language:** [English](CHANGELOG.md) | **Русский**

Все заметные изменения в **The Tunnel** (`antigravity-model-router`) документируются в этом файле в формате [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/) и [SemVer](https://semver.org/lang/ru/).

> Хронология с `v3.8.0` по `v4.14.6` восстановлена по журналам разработки и проверена по состоянию кодовой базы (`11` базовых встроенных навыков и `278` наборов автотестов).

---

## [4.14.6] — 2027-01-01

### Исправлено и усилено (Watchdog панели, асинхронный опрос GPU и автовосстановление UI)
- **Устойчивый watchdog sidecar-панели и диагностика завершения (`a0e4d53`)**:
  - В [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs) функция `startSidecarHostWatchdog` расширена обратно совместимыми параметрами: `parentFailThreshold` (`parent_probe_retry` перед `parent_dead`), `probeTimeoutMs`, `neverReachableFailures`, пропуск проверок при лаге event loop (`eventLoopLagGraceMs`, `maxConsecutiveLagSkips`, `ls_probe_lag_skip`), передача диагностического объекта `meta` в `onHostLost(reason, meta)`, а также поля `parentFailures` и `lsLagSkips` в `getState()`.
  - В [sidecars/panel/server.mjs](sidecars/panel/server.mjs) настроены боевые параметры watchdog (`intervalMs: 12000`, `probeTimeoutMs: 4500`, `maxConsecutiveFailures: 6`, `neverReachableFailures: 8`, `parentFailThreshold: 2`, `eventLoopLagGraceMs: 1500`), добавлены структурированное логирование остановки в `triggerSidecarExitCleanup` (`stderr` и `debug-log.ndjson`), защита от повторного входа `shutdownStarted`, безопасная сериализация ошибок `safeErrorString()` (для `Symbol`/null-prototype) и обработчики `uncaughtException` / `unhandledRejection`.
- **Неблокирующий асинхронный опрос GPU на горячих путях телеметрии**:
  - В [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs) добавлена дедуплицируемая функция `probeNvidiaGpuAsync` (и `_setNvidiaExecFileAsyncForTest`) с общим кэшем `nvidiaProbeCache`, сохранением закэшированной NVIDIA GPU при таймауте и коротким 2-секундным TTL фолбэка на холодном старте вместо блокирующего вызова синхронного `probeAnyGpu()`.
  - Функция `probeNvidiaGpuAsync` реэкспортирована из [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs) и [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs); на неё переведены `getGpuStatusSnapshot`, `enforceVramCapInOllama`, `startGpuCascadePull`, `safeGetGpuStatus` и `collectHwLiveFast` ([sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs)) с безопасным фолбэком для моков.
- **Автовосстановление начальной гидратации UI и компактный индикатор переподключения**:
  - В [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js) добавлены `_initialStateHydrated`, backoff-повторы (`INITIAL_HYDRATE_BACKOFF_MS = [1500, 3000, 5000]`) и порог `PANEL_RECONNECT_ERROR_THRESHOLD = 3`, подключённые к `refreshAll`, `pollTelemetryTick` и `pollHwLiveTick` ([sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)) с сохранением защит `wsEpoch`/`_refreshAllSeq` и последних валидных пилюль при кратковременных сбоях.
  - Исправлен учёт `durationMs` в `flashStatus`, добавлено восстановление `preReconnectText`/`preReconnectTitle`, в узких верхних пилюлях используется компактный текст без обрезки (`RAM/GPU/CPU · Связь…` / `Sync…`) при полном статусе `Переподключение…` / `Reconnecting…` в `#statusPill`, `#panelStatusToast` и тултипах; таймер повторов очищается на `beforeunload` ([sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js)), а `visibilitychange` и `online` обходят `15 s` троттлинг ([sidecars/panel/ui-src/js/06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)); пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Расширены регрессионные тесты в [tests/ram-hook-broker.test.mjs](tests/ram-hook-broker.test.mjs), [tests/core-wave02-p1-regressions.test.mjs](tests/core-wave02-p1-regressions.test.mjs) и [tests/wave-05-sidecars-ui-core-regressions.test.mjs](tests/wave-05-sidecars-ui-core-regressions.test.mjs).

---

## [4.14.5] — 2027-01-01

### Добавлено и улучшено (Глобальный TS7 LSP, `oxlint` в песочнице и индикаторы в панели)
- **Zero-dependency интеграция глобальных dev-инструментов (`b26014b`)**:
  - Сохранена строгая zero-dependency архитектура `package.json` и `plugin.json` (без `dependencies`/`devDependencies`); добавлены скрипты `audit:native` и `audit:native:sandbox` для локального запуска Contour B при детерминированном CI `audit`.
  - Добавлены корневые [jsconfig.json](jsconfig.json) (`ES2024` / `NodeNext`, `allowJs: true`, `checkJs: false` + opt-in `// @ts-check`) и [.oxlintrc.json](.oxlintrc.json) (`correctness: "error"`, `suspicious: "warn"`, `0` ошибок на `447` JS/MJS-файлах); оба dev-конфига добавлены в `EXCLUDE` в [install.js](install.js) и не попадают в установленный плагин.
- **Нативный LSP TypeScript 7 и адаптивный холодный старт**:
  - В [core/lsp-bridge.mjs](core/lsp-bridge.mjs) и [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs) добавлены автоподдержка нативного LSP TypeScript 7 (`tsc.exe --lsp --stdio`, `shell: false`), pull-диагностика LSP 3.17 (`textDocument/diagnostic`), резолв npm 11 `.cmd`-шимов без `shell: true`, адаптивный бюджет `coldStartTimeoutMs` (`3500 мс` в MCP при сохранении `50 мс` в `/hook/post-edit`), явный статус `warming: true` во всех 3 LSP-методах и `unref()` + очистка stdio-потоков на `exit`.
- **`oxlint 1.100.0` и песочница Node 24 (`--permission`)**:
  - Обновлены [core/auto-verifier.mjs](core/auto-verifier.mjs) (`runFastLinterPrecheck` с сохранением контракта безопасности без конфига) и [skills/deep-stress-auditor/scripts/lib/native-runners.mjs](skills/deep-stress-auditor/scripts/lib/native-runners.mjs) под extensionless-шим `oxlint.cmd` (npm 11) и JSON-формат `oxlint 1.100.0` без `shell: true`.
  - В [scripts/run-sandboxed-audit.mjs](scripts/run-sandboxed-audit.mjs) добавлены `resolveNativeToolReadRoots` (с nullish-защитой и строгим отклонением `*`, `$HOME`/предков и корней дисков) и `--allow-addons` строго для флагов `--native`/`--deep`.
- **Минималистичные индикаторы статуса в панели и тесты**:
  - В [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) добавлен кэшируемый на `60 с` коллектор `safeGetDevToolsStatus` (0 подпроцессов); поле `devTools` отдаётся в `GET /api/telemetry` и fast-path `POST /api/state` ([sidecars/panel/routes/state-telemetry.mjs](sidecars/panel/routes/state-telemetry.mjs)).
  - Внутри `#chk-lspBridgeEnabled` (вкладка **«Баги»**) и `#chk-selfVerify` (вкладка **«Настройки»**) добавлены 6px семантические точки статуса, инлайн-подписи (`TS-LSP · готов` / `AST · oxlint ✓` / `выкл.`) и обновление тултипов через `setTooltipTitle` ([sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/css/01-cards-controls.css](sidecars/panel/ui-src/css/01-cards-controls.css), [sidecars/panel/ui-src/css/04-themes-palette.css](sidecars/panel/ui-src/css/04-themes-palette.css), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js)); пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Расширены автотесты в [tests/lsp-bridge.test.mjs](tests/lsp-bridge.test.mjs), [tests/wave-06-native-runners-regressions.test.mjs](tests/wave-06-native-runners-regressions.test.mjs), [tests/install-pack-lifecycle.test.mjs](tests/install-pack-lifecycle.test.mjs) и [tests/router-panel.test.mjs](tests/router-panel.test.mjs).

---

## [4.14.4] — 2026-12-31

### Добавлено и улучшено (Отключение отдельных локальных GPU-моделей с мгновенной выгрузкой VRAM)
- **Пункт «Отключено» в выпадающих списках локальных GPU-моделей (`e02747c`)**:
  - В [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs) и [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) введены сентинел `GPU_MODEL_DISABLED = 'disabled'` (с нормализацией `'off'`/`'none'`) и предикаты `isGpuModelDisabled`, `normalizeGpuModelSelection`, `isGpuChatEnabled`, `isGpuEmbedEnabled`; добавлена санитизация в [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs).
  - В [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs) и [sidecars/panel/routes/state-telemetry.mjs](sidecars/panel/routes/state-telemetry.mjs) выбор «Отключено» прерывает фоновые GPU-задачи (`preemptBackgroundGpuWork`) и безусловно выгружает из Ollama модели отключённой роли (`keep_alive: 0`, даже ниже 75% лимита VRAM), оставляя вторую активную модель тёплой в видеопамяти.
  - При отключении модели поиска (эмбеддингов) резерв `embedReserveMb` обнуляется и чат-модель получает весь лимит VRAM; при отключении обеих моделей блокируется фоновый автозапуск `ensureOllamaRunning` и прогрев GGUF в ОЗУ; закрыты все пути скачивания/даунгрейда/MoE-бенчмарка для `'disabled'` (`startGpuCascadePull`, `pullSingleOllamaModelWithFallback`, `runMoePreflightBenchmark`, `apply_downgrade`).
  - Смена лимита `gpuMaxVramMb` строго сохраняет `'disabled'` (не включает модель обратно), а ручная «Авто-настройка ПК» (`auto_apply`) подбирает полную оптимальную пару заново.
- **Корректное отключение зависимого функционала и фолбэки без вызовов Ollama**:
  - При отключённой чат-модели (`gpuChatModel`): безопасно отключаются `gpu_distill`, авто-сжатие логов, LLM-критик диффов (zero-VRAM CPU-сканер `scanAddedIdentifiersForRefBugs` продолжает работать), локальный чат по проекту, Ghost Text Умного Композера, LLM-шаги Sentinel (BugBot / Symbol Cards / Sleep Consolidator), LLM-уточнение навыков и подсказки `gpu_distill` в хуках ([core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs), [core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs), [core/hooks/pre-invocation.mjs](core/hooks/pre-invocation.mjs), [core/hooks/post-tool.mjs](core/hooks/post-tool.mjs), [core/obs-masker.mjs](core/obs-masker.mjs), [core/history-compactor.mjs](core/history-compactor.mjs), [core/background-sentinel.mjs](core/background-sentinel.mjs), [core/health-doctor.mjs](core/health-doctor.mjs)) без скрытого фолбэка на `qwen3:4b`.
  - При отключённой модели эмбеддингов (`gpuEmbedModel`): отключается векторная индексация/прогрев, а поиск (`gpu_semantic_search`, `ram_search`, `semantic-triage`) прозрачно работает на zero-VRAM `BM25F + триграммы + CPU Cross-Reranker` ([core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/ram/ram-search.mjs](core/ram/ram-search.mjs), [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs), [core/ram/ram-ipc-router.mjs](core/ram/ram-ipc-router.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/semantic-triage.mjs](core/semantic-triage.mjs)) с сохранением векторных индексов на диске.
- **Интерфейс панели (`sidecars/panel/ui.html`) и автотесты**:
  - В оба списка `#sel-gpuChatModel` и `#sel-gpuEmbedModel` первым пунктом добавлено **Отключено / Disabled (`0 VRAM`)** с разделителем ([sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)); добавлена неразрушающая приглушённая индикация зависимых галочек и кнопок с RU/EN-подсказками для тёмной (`glass_teal`) и светлой (`swiss_mono_light`) тем ([sidecars/panel/ui-src/css/01-cards-controls.css](sidecars/panel/ui-src/css/01-cards-controls.css), [sidecars/panel/ui-src/css/04-themes-palette.css](sidecars/panel/ui-src/css/04-themes-palette.css)), а также локализация в [sidecars/panel/ui-src/js/08-mascot-tour.js](sidecars/panel/ui-src/js/08-mascot-tour.js).
  - Добавлен выделенный набор тестов [tests/gpu-model-disable.test.mjs](tests/gpu-model-disable.test.mjs) (всего `278` наборов автотестов).

---

## [4.14.3] — 2026-12-27

### Добавлено и усилено (Переходный релиз перед переименованием репозитория в `The-Tunnel`)
- **Поддержка алиаса репозитория в апдейтере плагина (`785bc7e`)**:
  - В [core/plugin-updater.mjs](core/plugin-updater.mjs) добавлены `REPO_SLUG_ALIASES` (`vaszuevvas-coder/antigravity-model-router` ↔ `vaszuevvas-coder/the-tunnel`) и `isCompatibleRepoSlug`: проверки `isAllowedPluginDownloadUrl` и метаданных скачанного архива без ошибок примут будущие релизы из `The-Tunnel`, сохраняя строгую привязку для сторонних кастомных репозиториев.
  - В этом переходном релизе `DEFAULT_GITHUB_REPO` и [plugin.json](plugin.json) намеренно остаются на `antigravity-model-router`, чтобы текущие установки `<= v4.14.2` бесшовно обновились до переименования на GitHub.
- **Безопасная обработка HTTP-редиректов для каталога GPU-моделей**:
  - В [core/gpu/gpu-model-catalog.mjs](core/gpu/gpu-model-catalog.mjs) экспортирована `fetchCatalogJsonWithRedirects` (`MAX_CATALOG_REDIRECTS = 3`, коды `301`/`302`/`303`/`307`/`308`) с проверкой `isAllowedCatalogUrl` на каждом переходе (защита от SSRF и даунгрейда на `http://`) и общим дедлайном таймаута.
- **Чтение `repository.url` в диагностическом бандле**:
  - Исправлена `readLocalPluginInfo` в [core/debug-logger.mjs](core/debug-logger.mjs) — теперь корректно извлекает `owner/repo` из объектного формата `plugin.json.repository.url`.
  - Расширены автотесты в [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs), [tests/gpu-model-catalog-cycle.test.mjs](tests/gpu-model-catalog-cycle.test.mjs) и [tests/changelog-debug-panel.test.mjs](tests/changelog-debug-panel.test.mjs).

---

## [4.14.2] — 2026-12-24

### Исправлено и усилено (Анти-фриз RAM-демона, авто-прунинг SQLite AST и устойчивость ОЗУ на панели)
- **Фильтрация минифицированных бандлов и эфемерных worktrees (`631f970`)**:
  - В [core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs) экспортированы `isIgnoredDirName` (исключает `*-dist`/`*_dist`/`dist-*` вроде `workbench-dist` без ложных срабатываний на `distributed`/`distance`), `isLikelyMinifiedAsset` (отсекает JS/CSS бандлы `>=32 КБ` со средней длиной строки `>450` байт) и `isEphemeralWorkspacePath` (отделяет временные `worktrees/` и `brain/<id>/scratch` без влияния на проекты в `scratch/` и `os.tmpdir()`); подключены в [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs).
- **Авто-очистка и сжатие SQLite `ast_meta_cache`**:
  - В [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs) запрещена запись эфемерных воркспейсов в `saveAstMetaBatch`, добавлены `pruneStaleAstMetaWorkspaces` (пакетное удаление + `wal_checkpoint(TRUNCATE)` и `VACUUM`, включая сжатие при высоком `freelist_count`) и rate-limited `maybeAutoPruneAstMeta`; безопасная очистка подключена в обслуживание [install.js](install.js).
- **Неблокирующий event loop и мгновенный `/health`**:
  - В [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) добавлен кооперативный `setImmediate`-yield (`>=12 мс` с защитой от гонок `evict()`/`warmSeq`) в `_discoverWorkspaceFilesAsync` и `warmWorkspaceAsync`, а также `getStats({ skipFsProbe })` (троттлинг `existsSync` раз в `15 с`); в [core/ram/ram-ipc-router.mjs](core/ram/ram-ipc-router.mjs) добавлено 5-секундное кэширование `sentinelSnap` на `GET /health`.
- **Устойчивый индикатор ОЗУ в панели (`timeout` vs `ECONNREFUSED`)**:
  - В [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs) `querySingleRamDaemon(inst, timeoutMs, metaOut)` передаёт причину сбоя с сохранением возврата `null`, а в [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) `RAM_STATUS_GRACE_MS` увеличен до `90_000` мс: при таймауте живого PID статус удерживается как `active: true, busy: true`, а при `ECONNREFUSED`/мёртвом PID честно сбрасывается в `active: false`.
  - Добавлены тесты [tests/ram-stability-antifreeze.test.mjs](tests/ram-stability-antifreeze.test.mjs) (всего `277` наборов тестов).

---

## [4.14.1] — 2026-12-24

### Улучшено (UI панели управления — система кнопок «Тонкий контур»)
- **Единая система кнопок «Тонкий контур» (`244d7b1`)**:
  - Убраны тяжёлые серые перекрытия одиночных `.win-btn` (`--c-surface-dim` и жёсткая белая рамка `0.18`): кнопки переведены на полупрозрачную поверхность с рамкой в тон активной палитры (`--border-strong`), тонким верхним 1px-бликом, скруглением `6px` и акцентной подсветкой на `hover` для тёмной, светлой и всех кастомных палитр (Аметист, Swiss Teal, Кобальт, Изумруд, Янтарь, OLED и др.) в [sidecars/panel/ui-src/css/04-themes-palette.css](sidecars/panel/ui-src/css/04-themes-palette.css), [sidecars/panel/ui-src/css/01-cards-controls.css](sidecars/panel/ui-src/css/01-cards-controls.css), [sidecars/panel/ui-src/css/03-project-graph.css](sidecars/panel/ui-src/css/03-project-graph.css) и [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css).
  - Внедрена 4-уровневая семантическая иерархия в [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js) и [sidecars/panel/ui-src/js/02c-telemetry-memory-cpu.js](sidecars/panel/ui-src/js/02c-telemetry-memory-cpu.js): акцентные **Primary** (`.win-btn-primary` для `Калибровка`, `Поиск моделей`, `Проверить сейчас`, `Все в Авто`, `Сканировать`), спокойные **Secondary**, невесомые **Ghost / Icon / Row** (`.win-btn-ghost`, `.win-btn-icon`, `.win-btn-row` для крестиков `✕`, строчных кнопок `Карта`/`Fix` и утилит тулбара), а также деликатные **Caution / Danger**.
  - Выровнена высота пары `Поиск моделей` / `↻ Каталог` (`26px`), устранено перекрытие `.gd-mini-btn.is-primary-info` / `.is-primary-err` в карманах Guard Dock и пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html).

---

## [4.14.0] — 2026-12-24

### Добавлено и усилено (Trace Feedback RRF, OCC-лизы Роя, Node `--permission` Sandbox и MoE/KV 64K)
- **Interaction Trace Feedback + графовый RRF (`7f2cc49`, `0 VRAM`)**:
  - В [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs) добавлена таблица `interaction_traces` + 2 индекса (`<=5000/ws`, `<=15000` всего, экспоненциальное затухание `14d`, авто-прунинг `<0.05`) с паритетом JSON-фолбэка и регистронезависимым сравнением на Windows.
  - Добавлен [core/trace-feedback.mjs](core/trace-feedback.mjs) (ring-buffer `24` файла / `20 мин` с бакетизацией `(convo, wsHash)`, жёсткой защитой от эфемерных путей/URI/UNC и детерминированными профилями запросов: `exact_symbol`, `error_trace`, `conceptual_arch`, `balanced`).
  - Подключён учёт чтений в [core/hooks/pre-tool.mjs](core/hooks/pre-tool.mjs) и [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs) (`ram_slice`), а коммит трасс — в [core/hooks/post-tool.mjs](core/hooks/post-tool.mjs) строго при `!payload.error && isSyntaxValid && verifyAllOk && !lspCriticalAlert`.
  - В [core/cpu-graph-contracts.mjs](core/cpu-graph-contracts.mjs) добавлен режим `{ cacheOnly: true }` (ноль холодных вызовов `git log` на горячем пути поиска), в [core/ram/ram-search.mjs](core/ram/ram-search.mjs) — ограниченные бусты RRF (`graph<=0.012`, `coChange<=0.009`, `trace<=0.014`, `excludeAnchors: false`), в [core/cpu-reranker.mjs](core/cpu-reranker.mjs) — `traceSignal<=0.08`.
  - Добавлены тесты в [tests/trace-feedback-graph-rrf.test.mjs](tests/trace-feedback-graph-rrf.test.mjs).
- **OCC-лизы файлов для Роя (`fc6e2f7`)**:
  - Добавлен [core/swarm-file-lease.mjs](core/swarm-file-lease.mjs): канонизация `absPath` через `realpath` (полная изоляция `workspace:"share"` worktree), монотонный `fenceToken`, TTL `180 с` (`ownerPid = 0` без ловушки короткоживущего PID `hook-runner.mjs`), атомарная блокировка с `throwOnIoError: true` и защита от ABA-отката.
  - Экспортирован `tryWinRealpathNative` из [core/cache-dir.mjs](core/cache-dir.mjs), в [core/read-dedup.mjs](core/read-dedup.mjs) добавлены `getLastReadSha1ForConvo` / `refreshOrClearReadSha1ForConvo` (хэш по сырому `Buffer` для паритета UTF-16LE/CP1251 и снятие дедлоков на `<600B`/`>5MB`/`readDedup:false`).
  - Встроена двухфазная проверка (`checkOnly` + атомарный захват после гейтов) строго для `swarm_worker` в [core/hooks/pre-tool.mjs](core/hooks/pre-tool.mjs) (`standalone`/`coordinator` никогда не блокируются), продление в [core/hooks/post-tool.mjs](core/hooks/post-tool.mjs) и мгновенный релиз (включая `matchPrefix` без `workspaceRoot`) в [core/hooks/session-lifecycle.mjs](core/hooks/session-lifecycle.mjs).
  - Добавлены тесты в [tests/swarm-file-lease.test.mjs](tests/swarm-file-lease.test.mjs).
- **Нативный `--permission` Sandbox (Node 24/26) (`143f000`)**:
  - Добавлен zero-dep лаунчер [core/sandbox-launcher.mjs](core/sandbox-launcher.mjs): матрица Node `22`/`24`/`25+`, канонизация предков через `realpath`, read-only по умолчанию (`0` флагов `--allow-fs-write`), отказ на `*`/UNC/drive-relative/`file://`/NUL/переносы строк, верифицированные `.git` worktree/submodule-корни без cross-repo побегов и фильтрация шума `[PERM0002]`/`[PERM0006]` с сохранением `ERR_ACCESS_DENIED`.
  - Добавлен CLI-раннер [scripts/run-sandboxed-audit.mjs](scripts/run-sandboxed-audit.mjs), опциональные скрипты `audit:sandbox` / `audit:github:sandbox` в [package.json](package.json) (прежние `audit`/`audit:github` не тронуты) и документация в [skills/deep-stress-auditor/SKILL.md](skills/deep-stress-auditor/SKILL.md) и [skills/github-publish-guard/SKILL.md](skills/github-publish-guard/SKILL.md).
  - Добавлены тесты в [tests/sandbox-launcher.test.mjs](tests/sandbox-launcher.test.mjs) (включая живой отказ `ERR_ACCESS_DENIED` и прогон `stress --fuzz` на 22 файлах под `--permission`).
- **Доводка MoE Split-Offload и KV-квантования (`q8_0`/`q4_0`) (`049613e`)**:
  - Разрешён условный потолок `gpuContextTokens <= 65536` строго при `>=12288 МБ` VRAM и эффективном `q4_0` (клампинг до `<=32768` на `q8_0` или `<12 ГБ`, включая частичные патчи) и строгая boolean-валидация `gpuMoeOptIn` в [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs) и [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs).
  - Добавлен `resolveMoeAwareTimeoutMs` (`1.8x`, потолок `<=90000 мс` строго для `gpuMoeOptIn: true` + opt-in MoE; реэкспорт в [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs)), мягкие предупреждения `kvPressureRisk`/`kvPressureWarningRu`/`kvPressureWarningEn` в `diagnoseExternalOllamaDrift` (с жизненным циклом `managedOllamaOrigin`/`managedOllamaKvCacheType`), пропорциональный бюджет `q4_0` и сохранность `strictTimeout` в [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), лимит `90 с` в [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs) и P0-прерываемые MoE-таймауты в [core/background-sentinel.mjs](core/background-sentinel.mjs).
  - Добавлены RU/EN бейджи TTFT (`#gpuMoeTtftBadge`) и `q4_0` (`#gpuKvQ4Badge`), живой клампинг UI, пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html) и добавлены тесты [tests/moe-kv-tuning.test.mjs](tests/moe-kv-tuning.test.mjs) (всего `276` наборов тестов).

---

## [4.13.5] — 2026-12-24

### Добавлено (Текстовый футер контекста от >=50%)
- **Индикатор заполнения контекста без лишних MCP-вызовов (`8161d75`)**:
  - В [core/hooks/hook-pure-helpers.mjs](core/hooks/hook-pure-helpers.mjs) добавлена функция `buildContextFillFooterHint`, формирующая одну компактную RU/EN-строку со счётчиком токенов, мини-шкалой и статусом прогрева KV-кэша строго при заполнении эпохи `>=50%` (ниже `50%` — полная тишина).
  - Подключена в динамический хвост `thinkingBudgetHint` в [core/hooks/pre-invocation.mjs](core/hooks/pre-invocation.mjs) только для основного агента (без `swarm_worker`).
  - Добавлены юнит-тесты в [tests/context-footer-hint.test.mjs](tests/context-footer-hint.test.mjs) (всего `272` набора тестов).

### Удалено
- Откатан экспериментальный прототип MCP App-пилюль `ui://` (`fb1b141`, `582bd22`), чтобы не загромождать репозиторий и не тратить токены на лишние вызовы инструментов.

---

## [4.13.4] — 2026-12-24

### Оптимизация (Сжатие правил и дедупликация `SessionStart`)
- **Облегчение [rules/AGENTS.md](rules/AGENTS.md) на `44,5%` (`735d357`)**:
  - Глобальные правила сжаты с `7 426` байт (`33` строки, `~2 054` токена) до `4 119` байт (`29` строк, `~1 152` токена): убраны бенчмарк-цифры, повторы шаблонов `PreInvocation` и дублирующиеся перечисления скиллов при полном сохранении контрактов роутинга, `Dead Zones`, инструментов и GFM-плашек.
  - Лимит размера в [tests/wave2-hooks-hygiene-regressions.test.mjs](tests/wave2-hooks-hygiene-regressions.test.mjs) ужесточён с `<= 7200` до `<= 4500` байт.
- **Дедупликация `Chat Callouts` в `SessionStart` (`735d357`)**:
  - Полный повтор блока GFM-плашек в [core/hooks/hook-pure-helpers.mjs](core/hooks/hook-pure-helpers.mjs) заменён однострочной ссылкой на `rules/AGENTS.md` (единый источник правды, минус `~320` символов на старт сессии); обновлён [tests/chat-callout-format.test.mjs](tests/chat-callout-format.test.mjs).

---

## [4.13.3] — 2026-12-24

### Рефакторинг и оптимизация (Модульная архитектура, ленивая загрузка, кэширование снапшотов/ETag и async I/O векторов)
- **Волна 0 — Общие утилиты, V8 Compile Cache, async I/O и гигиена `.cache/` (`57ee8f9`)**:
  - Добавлен [core/shared-utils.mjs](core/shared-utils.mjs) (`11` явных непересекающихся утилит: `clampIntRound`/`clampIntFloor`, `sanitizeBoundedStr`/`coerceStr`, `normWsKeyStrict`/`normWsKeyOrCwd`, `escapeRegExp` с фоллбэком `RegExp.escape`, `asObj`, `isPlainObject`, `toPosixRel`, `popcnt32`) и алиас `ensureCacheDir` в [core/cache-dir.mjs](core/cache-dir.mjs).
  - Подключён защищённый V8 Compile Cache (`enableCompileCache` с пропуском под `NODE_TEST_CONTEXT` и `TUNNEL_DISABLE_COMPILE_CACHE=1`) в [core/ag-cli.mjs](core/ag-cli.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) и [core/hook-runner.mjs](core/hook-runner.mjs).
  - В [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs) добавлены внутренние `fs/promises` хелперы (`concurrency = 6`) для фоновых индексаторов с полным сохранением всех `29` экспортов (`18` sync + `11` async).
  - Внедрена очистка `amr-release-dist-*` через `removePathWithRetry` в [tests/router-release.test.mjs](tests/router-release.test.mjs) и [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs), а также авто-прунинг осиротевших `.cache/worktrees/wt_*` (мёртвый PID и TTL > 7 дней) в [core/shadow-worktree.mjs](core/shadow-worktree.mjs).
- **Волна 1 — Декомпозиция маршрутов панели, мемоизация и ETag/Gzip (`1caa9ff`)**:
  - [sidecars/panel/server.mjs](sidecars/panel/server.mjs) (`4 915L` → `~300L` фасад, `52/52` экспортов) разделён на [sidecars/panel/lib/panel-route-context.mjs](sidecars/panel/lib/panel-route-context.mjs) (`openNativeFolderPicker`, `composerHandoff`, `sharedState`, реестр cleanup, epoch-защищённый `createMemoizedSnapshot`) и `6` модулей в `sidecars/panel/routes/` (`80` маршрутов: `4` page + `76` api).
  - Добавлены слабый `ETag` / `304 Not Modified` и кэшированный `gzip` (с отклонением `gzip;q=0`) для `GET /` и `GET /graph` в [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs) строго после проверок host/origin, а также хелпер [tests/helpers/source-bundle.mjs](tests/helpers/source-bundle.mjs) и тесты [tests/panel-route-caching.test.mjs](tests/panel-route-caching.test.mjs).
- **Волна 2 — Декомпозиция `core/hook-runner.mjs` и ленивые async-стадии (`8db49cc`)**:
  - [core/hook-runner.mjs](core/hook-runner.mjs) (`5 559L` → `~190L` фасад, `23/23` точных sync/async-экспортов) разделён на [core/hooks/hook-context.mjs](core/hooks/hook-context.mjs), [core/hooks/hook-pure-helpers.mjs](core/hooks/hook-pure-helpers.mjs) и `4` лениво подгружаемых async-модуля стадий (`session-lifecycle`, `pre-invocation`, `pre-tool`, `post-tool`).
  - Обновлены `DRIFT_CHECK_FILES`, [scripts/bump-version.mjs](scripts/bump-version.mjs) и [scripts/benchmark-model-routing.mjs](scripts/benchmark-model-routing.mjs) для отслеживания новых модулей.
- **Волна 3 — Декомпозиция UI-монолитов, опциональный `ui-src/css/` и WebView layout (`8dd0477`)**:
  - В [core/panel-ui-builder.mjs](core/panel-ui-builder.mjs) (`3/3` экспортов) добавлена опциональная конкатенация `ui-src/css/*.css` поверх `styles.css` с проверкой `</style>` по каждому файлу.
  - Разделены [07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js) (`+07e/07f/07g`), [02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js) (`+02b/02c`, с сохранением всех top-level `const`/`let` в ранних файлах против TDZ) и [styles.css](sidecars/panel/ui-src/styles.css) (`+css/01..05` в точном порядке каскада и безопасным `content-visibility: auto` на тяжёлых неанимированных списках); пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html) и сохранён `302 /?view=graph` в [scripts/pack-standalone-graph.mjs](scripts/pack-standalone-graph.mjs).
- **Волна 4 — Декомпозиция `core/ram-memory-mcp.mjs` и `core/task-progress.mjs` (`181f683`)**:
  - `26` IPC-эндпоинтов вынесены в [core/ram/ram-ipc-router.mjs](core/ram/ram-ipc-router.mjs), инструменты MCP — в [core/ram/ram-mcp-tools.mjs](core/ram/ram-mcp-tools.mjs), а `5` редких тяжёлых модулей переведены на ленивый импорт через [core/ram/ram-lazy-deps.mjs](core/ram/ram-lazy-deps.mjs) с сохранением `24/24` экспортов [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs).
  - [core/task-progress.mjs](core/task-progress.mjs) (`4 517L` → `60L` фасад, `40/40` sync-экспортов) разделён на `core/progress/{progress-core,progress-snapshot,progress-transitions}.mjs`.

---

## [4.13.2] — 2026-12-23

### Добавлено и улучшено (Интеграция Gemini Helium, исполнитель Orchestrator Helium, Claude 5.5 и воркеры Роя `helium_auto`)
- **Профили моделей Gemini Helium и Claude 5.5 (`72047e1`)**:
  - Добавлена полная поддержка **Gemini Helium** (`Low / Medium / High / Extra High`, окно `1M`, порог компакции `250k`, Implicit Cache `-95%`, метаданные прайсинга и индекса `55` Artificial Analysis) в [core/model-profile.mjs](core/model-profile.mjs).
  - **Helium** стал основной рекомендуемой быстрой моделью (`S`, рутинные/не-плотные `M`, `Wide × Routine`) и штатным исполнителем **Orchestrator** (`executorTier: 'helium'`), при этом **Hydrogen** полностью сохранён как совместимый фоллбэк без лишних предупреждений. Учтено, что `Helium · XHigh` жизнеспособен на некритичных `M/L` (в отличие от мёртвой зоны `Hydrogen · XHigh`).
  - Добавлено распознавание и учёт в 3D-триаже для **Claude Opus 5.5** (`tier: 'claude_opus'`), **Claude Sonnet 5.5** (`tier: 'claude_sonnet'`) и новых меток моделей без цифры `4`.
- **Квоты, цепочки страховки 429 и адаптивный Рой (`72047e1`)**:
  - В [core/quota-pacer.mjs](core/quota-pacer.mjs) добавлены веса `helium: 0.75` (`-40%` выходных токенов относительно Hydrogen), `claude_sonnet: 2.2` и `claude_opus: 3.8`, а `DEFAULT_COMBO_CHAINS` переведены на приоритетный фоллбэк через `gemini-helium-medium/high`.
  - Добавлен профиль воркеров Роя `helium_auto` (по умолчанию в шаблоне [router-state.json](router-state.json) и [scripts/pack-release.mjs](scripts/pack-release.mjs)) и счётчик `heliumWorkers` в [core/swarm-controller.mjs](core/swarm-controller.mjs) с полной совместимостью с `hydrogen_auto`.
  - Обновлены директивы роутинга, байесовские рекомендации и CLI-подсказки в [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs) и [core/ag-cli.mjs](core/ag-cli.mjs).
- **Панель UI, правила, скилл и калибровочный бенчмарк (`72047e1`)**:
  - Добавлена кнопка **Helium** в выбор воркеров Роя (рядом с **Hydrogen**, **Neon**, **Carbon** и «Как в чате»), обновлены названия стратегии и RU/EN локализация в [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js) и [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Обновлены [rules/AGENTS.md](rules/AGENTS.md), [skills/model-router/SKILL.md](skills/model-router/SKILL.md) (`Skill-Architect: 100/100`), [scripts/benchmark-model-routing.mjs](scripts/benchmark-model-routing.mjs) (все 4 уровня `Gemini Helium`) и регрессионные тесты в `tests/*.test.mjs`.

---

## [4.13.1] — 2026-12-15

### Исправлено и улучшено (Устойчивость телеметрии RAM/GPU, монотонность ROI и иконка Swiss Cut)
- **Устойчивость телеметрии RAM и GPU VRAM под нагрузкой (`b3ebc6b`)**:
  - Увеличен таймаут опроса Ollama (`1500 → 2500 мс`) и добавлены явные флаги `tagsProbeOk` / `psProbeOk` / `probeConnRefused` в [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), а также grace-окно `25 с` с проверкой живой VRAM в [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) (мгновенный сброс при `ECONNREFUSED` или реальной выгрузке весов).
  - Увеличен таймаут `/health` RAM-демона (`900 → 1800 мс`) и grace-период (`12 → 30 с`) пока жив PID, добавлен backoff `60 с` при сбое `git` co-change в [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) и защита заполненных бакетов RAM от пустых тиков `/api/hw-live` в [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js).
- **Монотонная телеметрия RAM и самовосстановление базового уровня ROI (`09eb0a7`)**:
  - Обеспечена монотонность счётчика экономии RAM и исправлено восстановление застрявших базовых линий ROI-таймлайна в [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) и [sidecars/panel/server.mjs](sidecars/panel/server.mjs) с тестами в [tests/sidecars-wave02-p2-regressions.test.mjs](tests/sidecars-wave02-p2-regressions.test.mjs).
- **Обновление иконки плагина (`1c5300c`)**:
  - Иконка плагина переведена на минималистичную монограмму Swiss Cut `T`.

---

## [4.13.0] — 2026-12-05

### Исправлено и укреплено (100% зелёная кроссплатформенная матрица CI — Linux, macOS Apple Silicon и Windows, Node 22/24)
- **Изоляция групп процессов и гигиена сигналов (`67696b2`, `4090e99`, `44be419`, `81d16bb`)**:
  - Внедрена изоляция деревьев дочерних процессов с детерминированной зачисткой через `SIGKILL` в [core/auto-verifier.mjs](core/auto-verifier.mjs) и [core/background-sentinel.mjs](core/background-sentinel.mjs), что устранило зависания на `SIGTERM` и гонки `ENOENT` при `child.kill(0)` в Node 22.
  - Устранены зависания `SIGKILL` в Linux в [core/cpu-mutation-guard.mjs](core/cpu-mutation-guard.mjs) и оптимизирован бюджет модулей фаззинга для CI в [skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs](skills/deep-stress-auditor/scripts/lib/sandbox-fuzzer.mjs).
- **Канонизация macOS `/private/var`, блокировки APFS и пробы Apple Silicon (`d31d6d9`, `44be419`)**:
  - Выполнена нормализация симлинков `/var` → `/private/var` в [core/security-guard.mjs](core/security-guard.mjs), [core/cpu-sbfl-healer.mjs](core/cpu-sbfl-healer.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [scripts/pack-standalone-graph.mjs](scripts/pack-standalone-graph.mjs) и [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs).
  - Добавлен повтор блокировок при `EINVAL` на APFS в [core/safe-json.mjs](core/safe-json.mjs), пробы CPU/GPU для Apple Silicon и кэширование опроса Ollama в [core/hardware-profiler.mjs](core/hardware-profiler.mjs) и [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs).
- **Кроссплатформенные EOL, пути Windows 8.3, защита симлинков и матрица CI (`0a78a60`, `eb5dee1`, `81d16bb`)**:
  - Добавлен [.gitattributes](.gitattributes) для единых переносов строк LF/CRLF, исправлены несовпадения коротких путей Windows 8.3, защита конфига от симлинков в [sidecars/panel/server.mjs](sidecars/panel/server.mjs) и тайминги тестов в CI без GPU.
  - Включены Node 24 JS actions (`FORCE_JAVASCRIPT_ACTIONS_TO_NODE24`) и `--test-reporter=spec` (`npm run test:ci`) в [.github/workflows/ci.yml](.github/workflows/ci.yml) — вся матрица (`ubuntu-latest`, `macos-latest`, `windows-latest`, Node 22/24) проходит на 100%.

---

## [4.12.9] — 2026-12-05

### Укреплено и исправлено (полное закрытие волн аудита — 433 исправления `AUD-*` за 77 коммитов и 268 наборов автотестов)
- **Безопасность, конкурентность и отказоустойчивость ядра (`39` волн в `core/`, `c997ff9`–`a31b8df`)**:
  - Закрыты находки аудита в [core/security-guard.mjs](core/security-guard.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/safe-json.mjs](core/safe-json.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs) и `core/gpu/*`.
  - Усилена редакция секретов на границах срезов (превью 400 символов и diff 10 КБ для PEM-ключей, API-токенов и DB URI), атомарная очистка shadow-снимков по ходам, защита от падения свободной VRAM и расчёта `num_ctx`, восстановление блокировок и инварианты IPC / path-traversal.
- **Панель управления, карта проекта и установщики (`11` волн в `sidecars/` и корне, `ea712ef`–`529a087`)**:
  - Исправлены граничные случаи в [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), `sidecars/panel/ui-src/js/*`, [install.js](install.js), [install.bat](install.bat), [install.sh](install.sh) и [Установить плагин.bat](Установить%20плагин.bat) (loopback/auth, санитизация состояния, безопасность рендера карты проекта и устойчивость обновления).
- **Навыки, скрипты сборки и демо-документация (`25` волн в `skills/`, `scripts/`, `docs/`, `fa23ef1`–`4ff6ef4`)**:
  - Укреплены детерминированные скрипты в [scripts/pack-release.mjs](scripts/pack-release.mjs), [scripts/bump-version.mjs](scripts/bump-version.mjs), [scripts/build-panel-ui.mjs](scripts/build-panel-ui.mjs), `skills/*/scripts/*` и интерактивное демо [docs/demo/index.html](docs/demo/index.html).
  - Улучшена передача `verifyNote` при повторных волнах wave-fixer (`e9f8832`) и гигиена синтетических фикстур секретов для оценки `100/100` в `github-publish-guard`.
- **Расширение регрессионных тестов (`+73` набора → `268` наборов автотестов)**:
  - Покрытие `node:test` расширено со `195` до `268` наборов автотестов, закрепляющих все исправления волн аудита (`AUD-003`–`AUD-1090`).

---

## [4.12.8] — 2026-12-03

### Добавлено, улучшено и укреплено (синергия RAM/CPU/GPU этапов A–C, 4 Гц live-телеметрия, волны аудита 1–5, синхронизация тем карты проекта, фокус на 11 базовых навыков и 195 наборов автотестов)
- **Синергия RAM / CPU / GPU (этапы A, B и C) и live-приборы 4 Гц (`2e6f945`, `d4eaf8c`, `8c80b23`, `9a9ded2`, `dfc3b7f`, `a9e0f32`, `d1ddbd2`)**:
  - **Этапы A и B**: внедрены One-Shot Local Scout (`ram_batch_query` + `ram_graph_query`), структурированный Failure Triage Packet, фоновый Sleep-Time Compute (волна 3) и траекторный RAM Prefetch (волна 4) в [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) и [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs).
  - **Этап C (Opt-In MoE) и каталог локальных моделей GPU**: добавлен opt-in профиль нативных MoE-моделей Ollama (`gpuMoeOptIn: false` по умолчанию) с 6 предохранителями и pre-flight бенчмарком `tok/s` ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs)), каталог скачиваемых моделей с кнопкой загрузки в панели ([core/gpu/gpu-model-catalog.mjs](core/gpu/gpu-model-catalog.mjs), [scripts/update-models-catalog.mjs](scripts/update-models-catalog.mjs)) и еженедельное автообновление каталога через GitHub Actions.
  - **Живые приборы 4 Гц и самовосстановление Ollama**: добавлен эндпоинт `/api/hw-live` для 1:1 приборов RAM/GPU/CPU ([sidecars/panel/server.mjs](sidecars/panel/server.mjs)), обход offline-backoff при явном опросе статуса, синхронизация Health-Doctor между чатами и автовосстановление Ollama.
- **Многоволновый аудит безопасности и надёжности (`f6dc8eb`–`d8010e4`, `2f1bb95`, `7646fd2`, `8e6ac10`, `7a9ebd2`, `23f000f`, `823ac2d`, `384755d`)**:
  - Проведены полные волны исправлений по всему репозиторию (`core/`, `sidecars/`, `skills/`, `scripts/` и [Установить плагин.bat](Установить%20плагин.bat)): укреплены [core/security-guard.mjs](core/security-guard.mjs), [core/safe-json.mjs](core/safe-json.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), корректное завершение демонов, защита от гонок SAB/VRAM/P0 и контракты IPC.
  - Добавлен 5-слойный автономный wave-fixer с защитой границ workflow-lease, структурированным разбором падений, изоляцией нестабильных тестов и таймаутом полного прогона в [skills/deep-stress-auditor/SKILL.md](skills/deep-stress-auditor/SKILL.md); покрытие расширено со `109` до `195` наборов автотестов (`+86` наборов).
- **Синхронизация карты проекта с темой, полировка UI панели и сборщик для macOS (`9b2eb6c`, `a186cf9`, `1ef54e9`, `0b15293`, `64220c9`, `2529317`, `5761ab5`, `417a88f`)**:
  - Карта проекта (CSS, Canvas, WebGL2, миникарта и отдельное окно) теперь синхронизируется с активной темой и пользовательскими палитрами Dark/Light ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/js/07c-project-graph-visuals.js](sidecars/panel/ui-src/js/07c-project-graph-visuals.js), [sidecars/panel/ui-src/js/07d-project-graph-spatial.js](sidecars/panel/ui-src/js/07d-project-graph-spatial.js)).
  - Добавлена inline-пилюля эпохи в тикере активного чата без сдвига вёрстки, SVG-иконки и пружинный индикатор в сегментных подвкладках, очищена симметрия карточек, внедрён редакционный стандарт GFM-плашек (Variant A), немедленный пересчёт порога компакции `120k` и упаковщик автономной карты проекта для macOS ([scripts/pack-standalone-graph.mjs](scripts/pack-standalone-graph.mjs)).
- **Фокус на базовые навыки, ускорение триажа/PreToolUse и кроссплатформенный CI (`222e6aa`, `9501705`, `2960ec4`, `f23d31f`, `b4bd81a`, `2007154`, `2428e6e`)**:
  - 5 нишевых медиа/доменных навыков вынесены в опциональный пакет `antigravity-extra-skills`, в ядре оставлены `11` инженерных навыков, обновлены [README.md](README.md) и [plugin.json](plugin.json).
  - Стабилизирован жизненный цикл тестов на Linux/macOS/Windows, добавлен скрипт `check:ui` и GitHub Actions CI.
  - Ускорен PreToolUse-хук (кэш родительских сканов workflow и ленивая загрузка профиля модели в `read-dedup`), подавлены ложные навыки на read-only запросах и обзорах внешних URL, введён TTL 30 мин для handoff и изоляция blackboard, добавлены 1-строчные объяснения `decisionWhy`, сокращён [rules/AGENTS.md](rules/AGENTS.md).

---

## [4.12.2] — 2026-12-01

### Добавлено и исправлено (сегментные подвкладки панели, раздельный кастомайзер палитры Dark/Light и исправление регрессий демо/UI)
- **Верхние сегментные подвкладки для «Поведения», «Памяти» и «Настроек» (`736e6b5`)**:
  - Разделы настроек, памяти и поведения сгруппированы в компактные верхние сегментные подвкладки панели ([sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/08-mascot-tour.js](sidecars/panel/ui-src/js/08-mascot-tour.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css)) с полной RU/EN-локализацией и покрытием E2E/CDP-тестами ([tests/router-panel.test.mjs](tests/router-panel.test.mjs), [tests/panel-full-ui-e2e.test.mjs](tests/panel-full-ui-e2e.test.mjs), [tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs)).
- **Раздельный кастомайзер цветовой палитры для тёмной и светлой тем (`5d6305a`)**:
  - Добавлена карточка «Оформление» ([sidecars/panel/ui-src/js/09-color-palette.js](sidecars/panel/ui-src/js/09-color-palette.js)) с готовыми пресетами, раздельной настройкой 12 HEX-токенов для `dark` и `light`, мгновенным применением CSS-переменных и синхронизацией миникарты Project Graph ([sidecars/panel/ui-src/js/07c-project-graph-visuals.js](sidecars/panel/ui-src/js/07c-project-graph-visuals.js)).
  - Добавлены строгая валидация HEX и сохранение `panelCustomColors` / `panelAppearanceCard` в [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [install.js](install.js), [scripts/pack-release.mjs](scripts/pack-release.mjs) и шаблоне [router-state.json](router-state.json).
- **Исправление регрессий демо-плеера и UI-тестов (`5d6305a`)**:
  - Восстановлены очистка слушателей изображений с таймаутом и безопасная инициализация `AudioContext` в [docs/demo/index.html](docs/demo/index.html) и scripts/render-promo-video.mjs.
  - Усилены проверки минимального DOM в [sidecars/panel/ui-src/js/09-color-palette.js](sidecars/panel/ui-src/js/09-color-palette.js) и [sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js); все `109` наборов автотестов проходят без ошибок.

---

## [4.12.1] — 2026-12-01

### Добавлено, переработано и исправлено (редизайн Swiss Monochrome с паритетом светлой темы, обновление Project Graph, Anchored Task Ledger и свежие медиа)
- **Редизайн панели Swiss Monochrome и полный паритет светлой темы (`504dc88`, `5f2f599`, `d827fdf`, `d14b44f`, `f54810d`, `c371f39`, `581dcef`)**:
  - 7-вкладочная панель ([sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui.html](sidecars/panel/ui.html)) переведена на стиль **Swiss Monochrome**: компактный 3-строчный HUD, матрица роутинга S–XL, чистая редакционная вёрстка вкладок «Память» и «Настройки», 2-режимная вкладка «Баги», отсутствие красных утечек акцента и полный визуальный паритет темы `swiss_mono_light`.
  - Добавлен inline-статус исправлений Health-Doctor и заметный глобальный toast-статус (`941f8bb`), исправлено наложение подсветки тура при анимации карточек (`1808135`).
- **Редакционная полировка интерактивной карты проекта (`6a8e86d`)**:
  - Компактная верхняя панель карты проекта, синий редакционный акцент (`#3b82f6`), умные подписи при зуме, фильтр worktree и полировка инспектора ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js)).
- **Anchored Task Ledger и очистка списка моделей (`0413a56`, `5f2dec2`)**:
  - Добавлен детерминированный **Anchored Task Ledger** и одноразовое восстановление контекста после `CHECKPOINT` ([core/history-compactor.mjs](core/history-compactor.mjs), [core/session-handoff.mjs](core/session-handoff.mjs), [tests/anchored-compaction-ledger.test.mjs](tests/anchored-compaction-ledger.test.mjs) — всего `109` тестовых наборов).
  - Удалены устаревшие модели Antigravity (`Argon`, `Flash 3.8`, `Claude`, `GPT-OSS`), а русская подпись глубины `XHigh` локализована как `Сверхвысокий`.
- **Обновление баннера, логотипа и живых GIF-демо ([assets/banner.svg](assets/banner.svg), [assets/logo.svg](assets/logo.svg), [README.md](README.md), [scripts/capture-live-media.mjs](scripts/capture-live-media.mjs), scripts/render-promo-video.mjs)**:
  - Баннер GitHub, логотип, бейджи `README.md` и промо-сцена переведены из `Crimson Rail` в палитру **Swiss Monochrome** (`#2dd4bf` + `#3b82f6`), перерендерены живые GIF/скриншоты панели (включая переключение тёмной и светлой темы), карты проекта и 30-секундное демо; тестовый фикстурный токен приведён к формату без ложного срабатывания `github-publish-guard` (`100/100`).

---

## [4.12.0] — 2026-12-01

### Добавлено, улучшено и усилено (Wave A/B синергия RAM–GPU–CPU, перекалибровка 3D-роутинга, полный аудит Waves 1–3F, навык `rd-innovation-harvester`, Video Studio Waves 1–4 и 107 наборов тестов)
- **Wave A и Wave B синергия RAM–GPU–CPU (`020c90f`, `a23b791`)**:
  - **Wave A (ускорение GPU / SQLite / RAM)**: Выровнен резидентный `num_ctx` Ollama, добавлены MRL-512 / LRU / P0-лизинг и кэш векторов запросов ([core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs)), оптимизация `PRAGMA` и кэш prepared statements в SQLite ([core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs)), а также метрики frozen-prefix, `tok/s` и `/api/show` ([core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs)).
  - **Wave B (CPU-пул, плоский Int8-индекс и политики)**: Реализовано LPT-планирование воркеров (`partitionItemsLpt`, `resolveCpuBatchBudget`) в [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), плоский Int8-индекс векторов и усиленные политики Ollama/Sentinel в [core/background-sentinel.mjs](core/background-sentinel.mjs).
- **Перекалибровка 3D-роутинга моделей (`1a27170`, `99f9656`, `8990ba9`)**:
  - Откалибрована матрица Direct vs Orchestrator и защита от неэффективных зон (`dead-zone guards`) под бенчмарки Gemini 4 в [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/model-profile.mjs](core/model-profile.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs) и [rules/AGENTS.md](rules/AGENTS.md).
- **Устранение замечаний полного глубокого аудита — Waves 1, 2A–2I и 3A–3F (`8432fa6..cfbb94c`)**:
  - Закрыты замечания уровней `P0`/`P1`/`P2` и межмодульные швы (`SEAM`) в `core/`, `sidecars/panel/`, `skills/`, `scripts/` и `tests/` с итогом `0/0/0/0` по стресс-аудиту, `100/100` по `github-publish-guard` и `3/3` по мега-диагностике.
  - Усилены границы безопасности путей/UNC, повторы файловых блокировок, таймауты MCP/LSP, отказоустойчивость SQLite WAL, линзы WebGL2 и контраст светлой темы панели, а также изоляция автотестов (рост с `85` до `107` наборов).
- **16-й встроенный навык — `rd-innovation-harvester` (`16c2b0f`, `5e68f54`)**:
  - Добавлен автономный многоволновой сборщик R&D-инноваций (skills/rd-innovation-harvester/SKILL.md) на базе `run_workflow` с чекпоинтами и отчётами в `docs/rd-reports/`.
- **Programmatic Video Studio Waves 1–4 и локальный Higgs Audio v3 TTS (`671a1ba..fbe6679`)**:
  - Обновлён skills/programmatic-video-studio/SKILL.md: World-Space Zero-Drift риг, компилятор Storyboard IR, матрица 4×4 архетипов сцен, Pre-Render Lint Gate, CDP/PNG QA-цикл с VLM-рубрикой, 3-bus аудиомикшер, WebGL2-шейдеры, Blender/Manim/alpha CLI, вытеснение VRAM ComfyUI, локальный адаптер Higgs Audio v3 (4B) TTS ([scripts/lib/higgs-tts-local.mjs](scripts/lib/higgs-tts-local.mjs)) и конвейер Cinema v4.
- **Улучшения панели управления и HUD прогресса (`da44d30`, `5664b7d`, `165d21a`)**:
  - Дочерние агенты `run_workflow` сгруппированы в ветке родительского субагента, оценочный процент 5-часовой квоты заменён на реальный счётчик ходов субагентов за 5 часов, а тексты онбординг-тура Scan-Bot синхронизированы с подсвечиваемыми элементами интерфейса.

---

## [4.11.3] — 2026-11-29

### Добавлено и улучшено (Хук `PostInvocation`, безопасное ограничение `read_file`, `ram_batch_query`, SHA-256 векторный кэш и 85 наборов тестов)
- **Обновление движка хуков (`88e42b4`)**:
  - Добавлен хук жизненного цикла `PostInvocation` ([hooks.json](hooks.json), [core/hook-runner.mjs](core/hook-runner.mjs)) и безопасное ограничение диапазона через `PreToolUse.overwrite` для чтения больших файлов через `read_file` с тестами в [tests/v412-stage1-hooks.test.mjs](tests/v412-stage1-hooks.test.mjs).
- **Декларативный MCP-инструмент `ram_batch_query` (`88e42b4`)**:
  - Добавлен модуль [core/ram/ram-batch-query.mjs](core/ram/ram-batch-query.mjs) и регистрация `ram_batch_query` в [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) / [mcp_config.json](mcp_config.json) для безопасных read-only пайплайнов поиска и нарезки из RAM без `eval`/`node:vm` с тестами [tests/v412-stage2-ram-batch.test.mjs](tests/v412-stage2-ram-batch.test.mjs).
- **Инкрементальный SHA-256 кэш GPU-эмбеддингов (`88e42b4`)**:
  - Улучшены [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs) и [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) за счёт контентно-адресуемого SHA-256 кэширования чанков с набором тестов [tests/v412-stage3-vector-cache.test.mjs](tests/v412-stage3-vector-cache.test.mjs) (общее число наборов выросло с `82` до `85`).
- **Архитектурные правила разработки (`b98b947`)**:
  - Добавлен фильтр скептичного архитектора и реестр отклонённых решений (Non-Goals) в [AGENTS.md](AGENTS.md).

---

## [4.11.2] — 2026-11-29

### Добавлено, усилено и исправлено (Усиление безопасности, гибридный GPU-семантический триаж, калибровка 3D-роутинга и 82 набора тестов)
- **Усиление безопасности по итогам аудита (`06a9913`)**:
  - Усилены защитники команд и файлов ([core/security-guard.mjs](core/security-guard.mjs)), границы спавна и симлинков в Windows ([core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [install.js](install.js)), расчёт CSP-хэша панели ([core/panel-ui-builder.mjs](core/panel-ui-builder.mjs)), fail-closed логика хуков ([core/hook-runner.mjs](core/hook-runner.mjs)), а также изоляция в [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/runtime-wiretap.mjs](core/runtime-wiretap.mjs) и [core/plugin-updater.mjs](core/plugin-updater.mjs); добавлен набор регрессионных тестов на 962 строки ([tests/security-audit-hardening.test.mjs](tests/security-audit-hardening.test.mjs)).
- **Гибридный GPU-семантический триаж (`8b8bf97`)**:
  - Добавлен модуль [core/semantic-triage.mjs](core/semantic-triage.mjs) (k-NN + тёплый арбитр 9B для серой зоны с политикой safe-upgrade), интегрированный в [core/hook-runner.mjs](core/hook-runner.mjs) и [core/tool-pruner.mjs](core/tool-pruner.mjs), с набором тестов ([tests/semantic-triage.test.mjs](tests/semantic-triage.test.mjs)).
- **Калибровка 3D-роутинга моделей и слепой holdout-бенчмарк на 96 промптах (`57b4bcb`, `7938447`)**:
  - Откалиброваны [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/model-profile.mjs](core/model-profile.mjs) и [core/tool-pruner.mjs](core/tool-pruner.mjs) (байесовский general-гард, матрица селекторов, эвристики интента и механических/глубоких сигналов); добавлены [scripts/benchmark-model-routing.mjs](scripts/benchmark-model-routing.mjs), [scripts/holdout-benchmark.mjs](scripts/holdout-benchmark.mjs) и [tests/model-routing-benchmark.test.mjs](tests/model-routing-benchmark.test.mjs) (всего `79` -> `82` наборов тестов).
- **Самовосстановление ROI-таймлайна панели (`2f4d3c7`)**:
  - Исправлено самовосстановление повреждённого базового уровня ROI-таймлайна по живому `curVal` вместо `slotSum` в [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs) с тестами в [tests/sidecars-wave2e-p1-regressions.test.mjs](tests/sidecars-wave2e-p1-regressions.test.mjs).

---

## [4.11.1] — 2026-11-29

### Добавлено и улучшено (Интерактивный тур Scan-Bot, светлая тема Swiss Monochrome, телеметрия U3/B3 и 79 наборов тестов)
- **Интерактивный онбординг-тур Scan-Bot (`2b8b036`, `f07e697`, `e399da1`, `50e9293`)**:
  - Добавлен 9-шаговый и 22-шаговый интерактивный тур маскота ([sidecars/panel/ui-src/js/08-mascot-tour.js](sidecars/panel/ui-src/js/08-mascot-tour.js), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css)) с подсветкой элементов, закреплённым нижним центральным доком и спокойной позицией слева, сохранением статуса завершения в `router-state.json` с учётом `uiLanguage` установщика, а также 22-шаговым CDP-набором тестов ([tests/mascot-tour.test.mjs](tests/mascot-tour.test.mjs), общее число наборов выросло с `78` до `79`).
- **Светлая тема Swiss Monochrome и исправления контраста (`188faae`, `03570ac`, `906448d`)**:
  - Добавлен переключатель светлой темы `swiss_mono_light` для панели управления и карты проекта ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js)), исправлен контраст плашек, подсказок `kbd` и активных кнопок `.win-btn` в светлой теме.
- **Единый монолит статистики U3 и резервуары Hardware Bento B3 (`ed9da22`, `4b0334c`)**:
  - Реализованы карточки ресурсов Hardware Bento B3, прозрачные метрики 5-часовой квоты и объединённая двухлинзовая телеметрия U3 ([core/quota-pacer.mjs](core/quota-pacer.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [tests/quota-pacer.test.mjs](tests/quota-pacer.test.mjs)).
- **Восстановление canvas в Chromium и изоляция RPC в тестах (`7720ffe`, `580433e`)**:
  - Устранён сбой `sad-canvas` в Chromium при первом открытии панели за счёт программного 2D-контекста и автовосстановления ([sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)), а также изолированы переменные окружения RPC хоста Antigravity в тестах ([sidecars/panel/lib/panel-composer-engine.mjs](sidecars/panel/lib/panel-composer-engine.mjs), [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs), [tests/panel-deep-qa-edge-cases.test.mjs](tests/panel-deep-qa-edge-cases.test.mjs)).

---

## [4.11.0] — 2026-11-29

### Аудит, усиление и исправления (Полный аудит 196/196 файлов — 821 исправление, 9 краевых QA-фиксов панели и 78 наборов тестов)
- **Полный пофайловый аудит 196/196 файлов кодовой базы и устранение находок (`821` подтверждённое исправление: `11 P0`, `351 P1`, `459 P2`)**:
  - **Критическое усиление `P0` ([core/safe-json.mjs](core/safe-json.mjs), [core/security-guard.mjs](core/security-guard.mjs), [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs), [skills/deep-stress-auditor/scripts/run-file-audit.py](skills/deep-stress-auditor/scripts/run-file-audit.py))**: усилены файловые блокировки, защита от SSRF/редиректов, границы path traversal, изоляция демонов/worktree и оркестрация `run-file-audit.py`.
  - **Волны исправлений `P1` и `P2` (`2A`–`2I`, `3A`–`3I`)**: усилены контракты, конкурентность, пути Win32, обработка ошибок и освобождение ресурсов в `core/`, `sidecars/panel/`, `skills/`, `scripts/` и `tests/`, добавлено `+18` наборов регрессионных тестов (всего `60` -> `78` наборов автотестов).
- **Усиление пост-аудитных ворот и Publish Guard (`3224517`)**:
  - Устранено `110` ложных срабатываний ReDoS в [skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs](skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs), замаскированы синтетические `sk-`-литералы в [tests/wave3c-p2-regressions.test.mjs](tests/wave3c-p2-regressions.test.mjs) и синхронизированы счётчики тест-сьютов.
- **Глубокие QA-исправления краевых случаев панели ([76aca7a])**:
  - Исправлено `9` краевых QA-багов в Умном чате ([sidecars/panel/ui-src/js/06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)), локализации RU/EN ([sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js)), голосовом GPU-помощнике ([core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs)) и подробном логировании ([sidecars/panel/server.mjs](sidecars/panel/server.mjs)), добавлен набор тестов [tests/panel-deep-qa-edge-cases.test.mjs](tests/panel-deep-qa-edge-cases.test.mjs).

---

## [4.10.0] — 2026-11-27

### Исправлено и усилено (Устойчивость `PreToolUse` к зависшим `.lock`-папкам Windows, фолбэк `discoverSkills` и полный аудит 263/263 файлов)
- **Устойчивость `PreToolUse` и файловых блокировок Windows ([core/safe-json.mjs](core/safe-json.mjs), [core/health-doctor.mjs](core/health-doctor.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/read-dedup.mjs](core/read-dedup.mjs), [hooks.json](hooks.json), [tests/hooks-subprocess-contract.test.mjs](tests/hooks-subprocess-contract.test.mjs))**:
  - Устранён сбой `PreToolUse` (`exit status 1` при таймауте `5s` из-за зависания на `5251 мс`), вызванный зависшей в Windows NTFS (`STATUS_DELETE_PENDING`) папкой `.cache/task-progress.json.lock`, на которой `mkdirSync`/`readdirSync`/`renameSync` возвращали `EPERM`.
  - В `withFileLockSync` внедрено освобождение замка по схеме rename-before-delete, быстрое вытеснение повреждённых файлов-замков и осиротевших `.lock` без `owner`, а также детерминированный фолбэк на `.lock.fb` при непереименуемых/нечитаемых зомби-замках (`EPERM`/`EACCES`/`EBUSY`) с сохранением контракта ожидания для живых PID.
  - Ограничены таймауты `updateJsonAtomicSync` (`maxWaitMs: 600–1200 мс`, `staleLockMs: 3000–3500 мс`) на горячем пути `PreToolUse` (`advanceTaskProgressOnPreTool`, `recordReadBatchActivity`, `checkAndRecordRead`, `pre-invocation-turn.json`, `pre-edit-last.json`), увеличен таймаут `PreToolUse` в `hooks.json` с `5` до `10` с, а `health-doctor.mjs` научился обнаруживать и чистить `.lock.fb` и `EPERM`-замки.
  - В `tests/hooks-subprocess-contract.test.mjs` добавлены регрессионные тесты конкурентного запуска (`6` параллельных `PreToolUse`) и восстановления после битых/зомби/занятых `.lock` (время отклика живого хука снизилось с `5251 мс` до `329 мс`).
- **Фолбэк собственных навыков плагина в `discoverSkills` ([sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs))**:
  - В `discoverSkillsUncached` добавлено сканирование `PANEL_PLUGIN_ROOT/skills`, чтобы собственные навыки плагина корректно находились в CI, dev-репозитории и тестовой изоляции без изменения `config.json` пользователя и с сохранением фильтрации отключённых сторонних плагинов.
- **Полный аудит 263/263 файлов кодовой базы за 9 батчей (`b01411c..76216fa`)**:
  - **Ядро, блокировки и контракты Win32 ([core/auto-verifier.mjs](core/auto-verifier.mjs), [core/agent-shield.mjs](core/agent-shield.mjs), [core/ag-cli.mjs](core/ag-cli.mjs), [core/repo-mapper.mjs](core/repo-mapper.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs))**: усилены модули ядра, защита замков, нормализация путей Windows и контракты аудита.
  - **In-RAM движок, MCP-демон и SOTA Arena ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/ram-sota-arena.mjs](core/ram-sota-arena.mjs), [core/ram/ram-search.mjs](core/ram/ram-search.mjs), [core/ram/ram-slicer.mjs](core/ram/ram-slicer.mjs))**: усилены нарезка, поиск, графовые запросы, контекстные пакеты и изоляция демона.
  - **Локальный GPU, Ollama и прогресс задач ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs))**: усилены HTTP/редирект-ограничения Ollama, лимиты VRAM, векторные замки и синхронизация прогресса.
  - **Раннер хуков, стабильность префикса и панель сайдкара ([agents/router-verifier.md](agents/router-verifier.md), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js))**: усилены стабильность KV-префикса, fast-path `update_steps`, защита auth/SSRF панели, устранены TOCTOU-гонки файлов, изоляция кэшей, синхронизация вкладок, i18n и устаревшие DOM-ссылки шоукейсов.
  - **Установщики, скрипты, навыки и изоляция 60 наборов тестов ([install.js](install.js), [scripts/pack-release.mjs](scripts/pack-release.mjs), [scripts/lib/edge-tts-v2.mjs](scripts/lib/edge-tts-v2.mjs), [skills/github-publish-guard/scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [tests/helpers/router-test-env.mjs](tests/helpers/router-test-env.mjs))**: усилены установщики, защита C#-таргета сборки, проверки `isMain`, SSRF/границы в скриптах навыков, паритет документации, изоляция тестов и устранение утечек хэндлов во всех `60` наборах.

---

## [4.0.9] — 2026-11-27

### Исправлено и усилено (Защита `tool-pruner`, контракты RAM/Win32, аудит скриптов навыков, фильтрация Sentinel и 60 наборов тестов)
- **Защита `tool-pruner` от `null`/`NaN`, автомат подтверждений и пути Windows ([core/tool-pruner.mjs](core/tool-pruner.mjs), [tests/tool-pruner-audit-fixes.test.mjs](tests/tool-pruner-audit-fixes.test.mjs))**:
  - Усилены проверки некорректного состояния, границ `NaN`, изоляция ошибок по областям, переходы автомата подтверждений и нормализация путей Windows.
  - Добавлен отдельный набор регрессионных тестов `tests/tool-pruner-audit-fixes.test.mjs`.
- **Согласование RAM-движка, графа символов и Win32-путей между подсистемами ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/project-graph-builder.mjs](core/project-graph-builder.mjs), [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [scripts/capture-live-media.mjs](scripts/capture-live-media.mjs), [tests/ram-engine-refactor.test.mjs](tests/ram-engine-refactor.test.mjs))**:
  - Выровнены контракты `warmWorkspaceAsync`, сброса устаревшего `symbolGraph` и нормализации Win32-путей между RAM-движком, MCP-сервером, построителем Карты проекта, SQLite-базой знаний и сервером панели.
- **Усиление CLI, SSRF/редиректов и контрактов в скриптах встроенных навыков ([skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs](skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs), [skills/ui-ux-design-system/scripts/audit-ui.mjs](skills/ui-ux-design-system/scripts/audit-ui.mjs), [skills/ui-ux-design-system/scripts/fetch-open-media.mjs](skills/ui-ux-design-system/scripts/fetch-open-media.mjs), [skills/ui-ux-design-system/scripts/fetch-web-refs.mjs](skills/ui-ux-design-system/scripts/fetch-web-refs.mjs), [skills/skill-architect/scripts/audit-skill.mjs](skills/skill-architect/scripts/audit-skill.mjs), [skills/github-publish-guard/scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [tests/skills-audit-regressions.test.mjs](tests/skills-audit-regressions.test.mjs))**:
  - Усилены обработка CLI/путей Windows, защита от SSRF и редиректов, освобождение ресурсов и межфайловые контракты в `20` скриптах навыков.
  - Добавлен набор тестов `tests/skills-audit-regressions.test.mjs` — теперь в проекте `60` наборов автотестов.
- **Фильтрация устаревших алертов `background-sentinel` и дедупликация сборщика файлов ([core/background-sentinel.mjs](core/background-sentinel.mjs), [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs), [tests/background-sentinel.test.mjs](tests/background-sentinel.test.mjs))**:
  - Устаревшие co-change предупреждения теперь фильтруются по живому `git status`, а общий сборщик файлов навыков дедуплицирован.

---

## [4.0.8] — 2026-11-27

### Добавлено, исправлено и усилено (Глубокий аудит ядра, мультивыбор на Карте проекта, облегчённая Bento-панель, медиа `v4` и 58 наборов тестов)
- **Глубокое усиление ядра, безопасности, откатов и кэшей ([core/safe-json.mjs](core/safe-json.mjs), [core/security-guard.mjs](core/security-guard.mjs), [core/plugin-updater.mjs](core/plugin-updater.mjs), [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs), [core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs), [core/background-sentinel.mjs](core/background-sentinel.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/lsp-bridge.mjs](core/lsp-bridge.mjs), [core/cpu-delta-reread.mjs](core/cpu-delta-reread.mjs), [core/cache-dir.mjs](core/cache-dir.mjs), [tests/core-deep-audit-fixes.test.mjs](tests/core-deep-audit-fixes.test.mjs))**:
  - Усилены атомарные файловые блокировки, откат обновлений `plugin-updater.mjs`, защита `security-guard.mjs`, жизненный цикл демонов и `shadow-worktree`, запросы SQLite-базы знаний, мост реестра навыков, LSP-фрейминг, границы `cpu-delta-reread` и нормализация путей Windows в `cache-dir.mjs` (всего `20` модулей).
  - Добавлен набор регрессионных тестов `tests/core-deep-audit-fixes.test.mjs` и расширен `tests/cache-dir.test.mjs` — теперь в проекте `58` наборов автотестов.
- **Карта проекта — мультивыбор `Ctrl+click` и WebGL2-кольцо выделения ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/js/07b-project-graph-lenses.js](sidecars/panel/ui-src/js/07b-project-graph-lenses.js), [sidecars/panel/ui-src/js/07d-project-graph-spatial.js](sidecars/panel/ui-src/js/07d-project-graph-spatial.js), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Добавлен мультивыбор узлов через `Ctrl+click` с чипами, WebGL2-кольцо подсветки выбранных узлов и дополнительные автотесты графа.
- **Облегчённый Bento-интерфейс и защита сборщиков телеметрии ([sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/05-progress-hud.js](sidecars/panel/ui-src/js/05-progress-hud.js), [tests/panel-ui-audit-regressions.test.mjs](tests/panel-ui-audit-regressions.test.mjs))**:
  - Удалены избыточное модальное окно мастера быстрой настройки (`-2818` строк кода) и некликабельная плашка «Все чаты» в шапке.
  - Выровнены `bento-control-tile` в одну строку с отдельными кнопками бэкапа, добавлены маски прокрутки (`scroll-fade`) для тела категорий и левого рельса, а сборщики телеметрии защищены от гонок, `NaN` и тихих ошибок сброса.
- **Универсальное промо-видео `v4`, анимированный баннер и веб-плеер ([docs/media/the-tunnel-demo-v4.mp4](docs/media/the-tunnel-demo-v4.mp4), [docs/media/hero-showcase.gif](docs/media/hero-showcase.gif), [docs/demo/index.html](docs/demo/index.html), scripts/render-promo-video.mjs, [assets/banner.svg](assets/banner.svg), [README.md](README.md))**:
  - Перерендерены 30-секундное HD-видео (`the-tunnel-demo-v4.mp4`), анимированная обложка (`hero-showcase.gif`) и HTML5-плеер с универсальной маркировкой `v4`, обновлены баннер `assets/banner.svg` и метрики в `README.md` (`58` наборов тестов).

---

## [4.0.7] — 2026-11-27

### Добавлено и улучшено (Модульный Bento-интерфейс, двуязычный Changelog, усиление безопасности и 57 наборов тестов)
- **Модульная Bento-вёрстка панели, страницы категорий и scroll-fade в HUD ([sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/05-progress-hud.js](sidecars/panel/ui-src/js/05-progress-hud.js), [tests/router-task-progress.test.mjs](tests/router-task-progress.test.mjs))**:
  - Вкладки «Поведение», «Баги», «Память» и «Настройки» переведены на модульную Bento-сетку с бесшовными страницами категорий (Вариант B) и встроенными аккордеонами.
  - В HUD прогресса добавлены динамические CSS-маски прокрутки (`has-fade-top` / `has-fade-bottom`) и автосинхронизация скролла/ресайза для списка активных чатов `#agActiveChatsStack`.
- **Двуязычный Changelog EN/RU с автопереключением по `uiLanguage` ([CHANGELOG.md](CHANGELOG.md), [CHANGELOG.ru.md](CHANGELOG.ru.md), [core/changelog-parser.mjs](core/changelog-parser.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Добавлена русская версия истории изменений `CHANGELOG.ru.md`, которая автоматически подгружается в окне «Что нового» при выборе русского языка интерфейса.
- **Усиление безопасности и стабильности рантайма ([core/security-guard.mjs](core/security-guard.mjs), [core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [core/router-cli.mjs](core/router-cli.mjs), [tests/security-cli-depth-contracts.test.mjs](tests/security-cli-depth-contracts.test.mjs))**:
  - Усилены проверки токена и порта сайдкара, ALS-изоляция авторизации, жизненный цикл очередей, защита от гонок инициализации Карты проекта и проверка SHA-256 обновлений с привязкой к репозиторию в `plugin-updater.mjs`.
  - Расширена маскировка секретов в `redactSecretsInText` (URI БД, PEM-блоки, JWT, Bearer-токены, пути Windows) и развязаны зависимости `router-cli.mjs`.
- **AI-пресеты Карты проекта, вертикальный RU-ролик Shorts/Reels и 57 наборов автотестов ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), scripts/render-shorts-ru.mjs, [tests/quota-pacer.test.mjs](tests/quota-pacer.test.mjs))**:
  - Обновлены AI-пресеты рисков/багов/тестов в Карте проекта с обогащённым контекстом связей графа.
  - Добавлен пайплайн рендера 25-секундного вертикального RU-ролика Shorts/Reels с Neural TTS, караоке-субтитрами и SFX.
  - Добавлен отдельный набор юнит-, граничных и регрессионных тестов `tests/quota-pacer.test.mjs` — всего `57` наборов автотестов.

---

## [4.0.6] — 2026-11-27

### Добавлено и улучшено (Модульный In-RAM движок, 7-вкладочный кокпит, Карта проекта 2.0, Crimson Diamond брендинг и усиление надёжности)
- **Декомпозиция In-RAM движка на 4 специализированных подмодуля ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram/ram-search.mjs](core/ram/ram-search.mjs), [core/ram/ram-slicer.mjs](core/ram/ram-slicer.mjs), [core/ram/ram-graph-queries.mjs](core/ram/ram-graph-queries.mjs), [core/ram/ram-context-packs.mjs](core/ram/ram-context-packs.mjs), [core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs), [tests/ram-engine-refactor.test.mjs](tests/ram-engine-refactor.test.mjs))**:
  - Логика поиска (`BM25F + Trigram + CSR + GPU RRF`), AST-срезов (`LongCodeZip` Knapsack), графовых запросов (`RepoGraph` / blast radius / PageRank) и сборки Zero-Turn пакетов вынесена из монолита `ram-memory-engine.mjs` в 4 чистых подмодуля (`71` ESM-модуль ядра всего) без изменения внешних контрактов.
- **Интерактивная Карта проекта — богатые тултипы и контекстная отправка связей ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/js/07b-project-graph-lenses.js](sidecars/panel/ui-src/js/07b-project-graph-lenses.js), [sidecars/panel/graph-icon.svg](sidecars/panel/graph-icon.svg), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Добавлены информативные hover-тултипы узлов и связей с задержкой `750 / 500 мс`.
  - При отправке узла или папки из Карты проекта в чат и Smart Composer автоматически прикрепляются связанные модули, файлы папки и выявленные риски (циклы / высокий blast radius / хрупкость).
- **7-вкладочный кокпит Full-панели, `autoSpecOutput`, `QuotaPacer v2` и прогнозирование прогресса ([sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/ui-src/](sidecars/panel/ui-src/head-body.html), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/quota-pacer.mjs](core/quota-pacer.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs))**:
  - Реализована модульная навигация Full-панели (`panelFullTab`: `cockpit | behavior | economy | hardware | bugs | memory | settings`) с адаптивной загрузкой секций.
  - Добавлены режим вывода внутреннего ТЗ `autoSpecOutput` (`thinking | chat`) и компилятор намерений `compileUserIntentToTechSpec` / `compileVoiceOrLongRuPromptPivot`.
  - Обновлён `QuotaPacer` до схемы v2 с 5-часовым скользящим окном, а в HUD прогресса добавлена оценка оставшегося времени фоновых задач по истории длительностей (`determinate / estimated / indeterminate`).
- **Фирменный стиль Crimson Diamond, усиление безопасности и 56 наборов автотестов ([assets/logo.svg](assets/logo.svg), [assets/banner.svg](assets/banner.svg), [scripts/pack-release.mjs](scripts/pack-release.mjs), [core/safe-json.mjs](core/safe-json.mjs), [core/cache-dir.mjs](core/cache-dir.mjs), [install.js](install.js), [sidecars/panel/lib/panel-security.mjs](sidecars/panel/lib/panel-security.mjs), [README.md](README.md))**:
  - Заменены логотип расширения, favicon и генератор `.ico` установщика на фирменную иконку **Crimson Diamond**; баннер и `README.md` переработаны в стиле `Crimson Rail` с реальными скриншотами, GIF-анимациями и 30-секундным интерактивным видео-шоукейсом со звуком.
  - Усилены атомарные файловые блокировки и очистка `.tmp` в `safe-json.mjs`, защита путей/симлинков и слияние MCP в `install.js`, а также изоляция запросов через `AsyncLocalStorage` и валидация токенов в `panel-security.mjs`.
  - Расширена тестовая база с `48` до `56` автоматических наборов (`tests/cache-dir.test.mjs`, `tests/ram-engine-refactor.test.mjs`, `tests/router-composer.test.mjs`, `tests/router-gpu.test.mjs`, `tests/router-panel.test.mjs`, `tests/router-release.test.mjs`, `tests/router-task-progress.test.mjs`, `tests/stress-audit-hardening.test.mjs`).

---

## [4.0.5] — 2026-11-26

### Добавлено и исправлено (Просмотрщик «Что нового», NDJSON Debug Logger и фикс RAM в Health-Doctor)
- **Встроенный просмотрщик «Что нового» ([core/changelog-parser.mjs](core/changelog-parser.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js))**:
  - Добавлен парсер `CHANGELOG.md` без внешних зависимостей и маршрут `/api/plugin/changelog` для отображения истории релизов внутри панели.
  - В правом верхнем углу панели размещена компактная иконка книжки для открытия модального окна «Что нового» с полной RU/EN-локализацией.
- **Ротируемый NDJSON-логгер и диагностический пакет ([core/debug-logger.mjs](core/debug-logger.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Внедрён `debugLogMode` (`off | errors | verbose`) с автоматической ротацией файлов и маскировкой секретов/домашних путей при записи логов и сборке диагностического пакета (`buildDiagnosticBundle`).
  - Подключена телеметрия в `hook-runner.mjs`, `plugin-updater.mjs`, `server.mjs` и UI панели.
- **Исправление вечной ошибки RAM в Health-Doctor и сборка ([core/health-doctor.mjs](core/health-doctor.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [install.js](install.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [tests/changelog-debug-panel.test.mjs](tests/changelog-debug-panel.test.mjs), [tests/v335-stage2-features.test.mjs](tests/v335-stage2-features.test.mjs))**:
  - Исправлен расчёт состояния RAM-кэша в `diagnoseRuntimeHealth` (учёт `active` и суммарного числа файлов по воркспейсам) и добавлен IPC-маршрут `POST /warm` в `core/ram-memory-mcp.mjs` для мгновенного прогрева.
  - В `install.js` добавлено исключение `.github` при копировании файлов плагина, а в `styles.css` устранены `backdrop-filter` и дрейф `border-radius`.

---

## [4.0.4] — 2026-11-26

### Добавлено (Режим «Внутреннее ТЗ (Auto-Spec)» / `Internal Spec-First`)
- **Автоматическая скрытая компиляция внутреннего промпта ([core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [rules/AGENTS.md](rules/AGENTS.md))**:
  - Добавлены `resolveAutoSpecMode` (`off | auto | always` + разовые команды в запросе `/spec`, `/autospec off|auto|always`, `без авто-тз`) и `buildAutoSpecDirective`, интегрированные в `estimateTaskGradeAndThinkingBudget` и `SessionStart` (`buildStaticSessionStartHeader`).
  - На задачах `M/L/XL` и глубокой архитектуре (в режиме `auto`, по умолчанию) или перед любыми правками кода (в режиме `always`) агент после разведки через `ram_search`/`ram_slice` скрытно собирает в `<thinking>` точное внутреннее ТЗ (`FILES+LINES | SYMBOLS & CONTRACTS | BLAST RADIUS | EDGE CASES | VERIFY`) и сразу опирается на него без вывода простыни промпта в чат.
- **Схема состояния, панель управления и автотесты ([sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [sidecars/panel/ui-src/](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/auto-spec-mode.test.mjs](tests/auto-spec-mode.test.mjs))**:
  - В `DEFAULT_STATE` и `sanitizeStatePatch` добавлен параметр `autoSpecMode` (по умолчанию `'auto'`), а в боковую панель — переключатель **Выкл / Авто M+ / Всегда** с полной RU/EN-локализацией в `00-i18n.js`.
  - Добавлен набор автотестов `tests/auto-spec-mode.test.mjs` для проверки схемы, директив, триггеров и синхронизации UI.

---

## [4.0.3] — 2026-11-26

### Исправлено (Авто-сброс модалки перезагрузки после перезапуска Google Antigravity)
- **Устранение повторного окна «Требуется перезагрузка» ([core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs))**:
  - При старте `sidecars/panel/server.mjs` в памяти фиксируются `PANEL_SERVER_STARTED_AT` и `PANEL_LOADED_VERSION`, а в `plugin-update-status.json` при установке обновления сохраняется `appliedByPid`.
  - `getPluginUpdateStatus(pluginRoot, runtimeCtx)` автоматически очищает устаревший статус `needsRestart: true` на диске, как только после перезапуска Google Antigravity стартует новый процесс панели с уже загруженной новой версией (`pid !== appliedByPid` или `serverStartedAt > finishedAt`, и `runningVersion >= targetVersion`), сохраняя полную обратную совместимость со старыми файлами статуса без `appliedByPid`.

---

## [4.0.2] — 2026-11-26

### Исправлено (Точечный переход из «Риски · Хрупких» в Карту проекта)
- **Фокус на конкретном файле при клике на «Карта» ([sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js), [sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - `openFragileInGraph(filePath)` передаёт целевой файл напрямую в `openProjectGraphModal({ focusFile })`, а `/api/project-graph/open-window` валидирует и пробрасывает query-параметр `focus` в URL standalone-окна Карты проекта.
  - При открытии с `focusFile` (как в standalone-окне, так и в inline-модалке) Карта автоматически включает фильтр «Тесты» для тестовых файлов, переходит в локальный файловый режим (`mode: 'local'`, `viewLevel: 'files'`), выделяет узел файла, центрирует камеру на нём и открывает карточку файла в инспекторе.

---

## [4.0.1] — 2026-11-26

### Исправлено (Надёжность 1-кликового автообновления через прокси/VPN и IPv6)
- **Устойчивый транспорт обновлений ([core/plugin-updater.mjs](core/plugin-updater.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs))**:
  - Включён приоритет IPv4 (`dns.setDefaultResultOrder('ipv4first')`), а таймаут проверки обновлений увеличен с `6000` до `15000` мс (устраняет таймаут и залипание `fetch` на IPv6).
  - Добавлен автоматический фолбэк транспорта через системный прокси (`WinINET` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`) и `curl.exe`/`curl` с `-4` при таймауте или `fetch failed` как для `checkForPluginUpdate`, так и для `downloadUpdateArchive` (с сохранением `isAllowedGitHubUrl` и лимита `MAX_UPDATE_ARCHIVE_BYTES`).
  - Добавлена цепочка резервных источников проверки релиза: при сбое `api.github.com` проверяется редирект `github.com/.../releases/latest` (`source: 'release_redirect'`), а затем `raw.githubusercontent.com/.../main/plugin.json` (`source: 'branch'`), с выводом локализованных причин ошибок через `formatUpdateError`.

---

## [4.0.0] — 2026-11-26

### Добавлено и обновлено (Редизайн «Crimson Rail», Hybrid Guard Dock, Health-Doctor, 4 волны усиления ядра и 15 встроенных навыков)
- **Индустриальный редизайн боковой панели «Crimson Rail» и 5-контурный Hybrid Guard Dock ([DESIGN.md](DESIGN.md), [sidecars/panel/ui-src/js/04b-guard-dock.js](sidecars/panel/ui-src/js/04b-guard-dock.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [sidecars/panel/ui.html](sidecars/panel/ui.html), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [tests/guard-dock-panel.test.mjs](tests/guard-dock-panel.test.mjs))**:
  - Оформлен дизайн-контракт `Crimson Rail` (`DESIGN.md`): высокоплотный инженерный кокпит без тяжёлого glassmorphism, с монохромными SVG-иконками, компактной карточкой GPU/GGUF/RAM и двуязычным охватом `00-i18n.js`.
  - Внедрён **Hybrid Guard Dock** (плитки в Lite + 36px-панель в Full): автономная синхронизация 5 контуров защиты (Баги/Дозор, Щит AgentShield, Инстинкты, Риски, Среда/Health-Doctor) и живая проверка пульса безопасности через `/api/guard-pulse`.
- **Контур самодиагностики Runtime Health-Doctor и таймлайн экономии ROI ([core/health-doctor.mjs](core/health-doctor.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [tests/v335-stage2-features.test.mjs](tests/v335-stage2-features.test.mjs))**:
  - Добавлен модуль `core/health-doctor.mjs` для диагностики и 1-кликового безопасного восстановления: очистка зависших `.lock`/`.tmp`-файлов, удаление осиротевших shadow worktrees, запуск Ollama, VRAM fallback и прогрев RAM-демона.
  - Реализован сбор таймлайна экономии токенов `collectRoiTimeline` и API-маршруты самолечения панели.
- **4 волны усиления ядра и In-RAM движка ([core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/obs-masker.mjs](core/obs-masker.mjs), [core/friction-observer.mjs](core/friction-observer.mjs), [core/completion-gates.mjs](core/completion-gates.mjs), [core/quota-pacer.mjs](core/quota-pacer.mjs), [core/security-guard.mjs](core/security-guard.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/router-cli.mjs](core/router-cli.mjs), [core/auto-verifier.mjs](core/auto-verifier.mjs), [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/pitfall-ledger.mjs](core/pitfall-ledger.mjs), [skills/deep-stress-auditor/scripts/run-stress-audit.mjs](skills/deep-stress-auditor/scripts/run-stress-audit.mjs), [tests/v336-github-skills-4waves.test.mjs](tests/v336-github-skills-4waves.test.mjs))**:
  - Поддержка алиасов `tsconfig.json` (`@/*`) и `package.json` (`#imports`), точный срез Markdown-секций с обходом code-fences, RTK-профили сжатия терминального вывода, детектор ослабления ограничений в диффе и классификация 429-ограничений квоты.
  - Усилены `evaluateComplexityRatchet` в `deep-stress-auditor`, защита `security-guard` и телеметрия `hook-runner`.
- **Новые встроенные навыки (`13 → 15`) и дизайн-система ([skills/cli-anything-harness/SKILL.md](skills/cli-anything-harness/SKILL.md), [skills/playwright-cli/SKILL.md](skills/playwright-cli/SKILL.md), [skills/ui-ux-design-system/SKILL.md](skills/ui-ux-design-system/SKILL.md), [scripts/run-mega-diagnostic.mjs](scripts/run-mega-diagnostic.mjs))**:
  - Добавлены навыки `cli-anything-harness` (генерация и валидация `--json` CLI-обёрток над GUI-приложениями) и `playwright-cli` (экономичная CLI-автоматизация браузера, маршрутизация и трассировка), а также 4 новых референса в `ui-ux-design-system`.
  - Синхронизирован чистый шаблон `createSanitizedDefaultState` в `scripts/pack-release.mjs` (`liteQuickCard` в `panelBlockOrder`, `panelTheme`, `panelViewMode`) для безупречной первой установки.

---

## [3.35.0] — 2026-11-25

### Добавлено и улучшено (Модальный оверлей живого автообновления, мульти-источниковые авто-скиллы, Мега-диагностика 360° и стабильность HUD/панели)
- **Модальный оверлей живого автообновления в панели ([core/plugin-updater.mjs](core/plugin-updater.mjs), [install.js](install.js), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs), [tests/panel-full-ui-e2e.test.mjs](tests/panel-full-ui-e2e.test.mjs))**:
  - Добавлен полноэкранный модальный оверлей `#pluginUpdateOverlay` с живой шкалой прогресса скачивания, распаковки и установки обновления, а баннер уведомления перенесён в верхнюю часть панели.
  - Реализована двуязычная диагностика ошибок обновления (`formatUpdateError`) и retry-копирование `copyFileWithRetrySync` в `install.js` при временных блокировках файлов на Windows (`EBUSY`/`EPERM`/`EACCES`).
- **Мульти-источниковое авто-обнаружение и векторный подбор скиллов ([core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [tests/auto-skills.test.mjs](tests/auto-skills.test.mjs))**:
  - Внедрена функция `resolveSkillDiscoveryDirs` для сканирования активных плагинов, воркспейса (`.agents/skills`, `.gemini/skills`), личных и встроенных каталогов скиллов с уважением `enabled: false` и исключением внутренних swarm-скиллов (`INTERNAL_AUTO_SKIP_SLUGS`).
  - Добавлен детектор дрифта векторного индекса `hasSkillIndexDrift` и сквозная интеграция в `PreInvocation` и `tool-pruner`.
- **Единый 6-контурный CLI «Мега-диагностика 360°» ([scripts/run-mega-diagnostic.mjs](scripts/run-mega-diagnostic.mjs), [package.json](package.json), [tests/mega-cross-system-e2e.test.mjs](tests/mega-cross-system-e2e.test.mjs))**:
  - Добавлен скрипт `npm run audit:mega` для комплексной проверки: гигиена и манифесты, `deep-stress-auditor --fuzz`, 8 практических кросс-системных E2E-миссий, полная регрессия, живой GPU/CPU-прогон и живой CDP-обход панели.
- **Стабильность HUD, быстродействие панели и регрессионные тесты ([core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [tests/panel-ui-audit-regressions.test.mjs](tests/panel-ui-audit-regressions.test.mjs))**:
  - Введены TTL авто-закрытия зависших фоновых задач (`STALE_BG_TASK_TTL_MS` и `STALE_DAEMON_BG_TASK_TTL_MS`) и ускоренный путь сохранения настроек панели (`canUseFastPath`).
  - Набор автотестов расширен до `43` файлов (`tests/auto-skills.test.mjs`, `tests/mega-cross-system-e2e.test.mjs`, `tests/panel-ui-audit-regressions.test.mjs`).

---

## [3.34.1] — 2026-11-25

### Добавлено и исправлено (Фоновые задачи в HUD прогресса, детализация SimHash-дубликатов, калибровка маршрутизатора v4.2 и дедупликация утилит)
- **Трекинг фоновых задач и обновлённый HUD прогресса ([core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [core/task-progress.mjs](core/task-progress.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/05-progress-hud.js](sidecars/panel/ui-src/js/05-progress-hud.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui.html](sidecars/panel/ui.html), [tests/router-core.test.mjs](tests/router-core.test.mjs), [tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs), [tests/panel-full-ui-e2e.test.mjs](tests/panel-full-ui-e2e.test.mjs))**:
  - Реализована полная история фоновых задач в транскриптах (`running`/`done`/`error`/`cancelled`, склейка `toolSummary` и `task-*.log`, маскирование секретов и авто-скрытие завершённых задач по `completedHoldMs`).
  - Кнопки **«Субагенты»** и **«Фоновые»** вынесены в отдельную строку под списком шагов с раскрывающимися списками, а лишняя капсула сэкономленных токенов убрана из HUD.
- **Калибровка байесовского маршрутизатора v4.2 ([core/bayesian-router.mjs](core/bayesian-router.mjs))**:
  - Перебалансированы веса сигналов `SIGNAL_WEIGHTS` и добавлена автоматическая миграция асимметричных приоров `v4.0 -> v4.2` (`migrateV40AsymmetricPriorsInPlace`).
- **Детализация пар дубликатов SimHash в Background Sentinel ([core/background-sentinel.mjs](core/background-sentinel.mjs), [sidecars/panel/lib/panel-sentinel-adapter.mjs](sidecars/panel/lib/panel-sentinel-adapter.mjs), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [tests/background-sentinel.test.mjs](tests/background-sentinel.test.mjs))**:
  - Добавлен сбор и отображение подробностей `clonePairs` (файл, символ, строка, % совпадения, `detailRu`/`detailEn`) и их сброс при очистке находок.
- **Дедупликация общих утилит кэша, PID и live-активности ([core/cache-dir.mjs](core/cache-dir.mjs), [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), [core/floating-hud.mjs](core/floating-hud.mjs), [core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs), [core/history-compactor.mjs](core/history-compactor.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/cpu-graph-contracts.mjs](core/cpu-graph-contracts.mjs), [core/cpu-sbfl-healer.mjs](core/cpu-sbfl-healer.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Общие функции `pruneObjectMapByTimestamp`, `isPidAlive` и `createBaseLiveActivityState` вынесены в `core/cache-dir.mjs`.

---

## [3.34.0] — 2026-11-25

### Добавлено и улучшено (Автообновление плагина, Lite/Full-панель, установщик Ollama, гибридные слои Карты проекта и Split-Turn смена модели)
- **Безопасное автообновление плагина с GitHub ([core/plugin-updater.mjs](core/plugin-updater.mjs), [tests/plugin-updater.test.mjs](tests/plugin-updater.test.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Проверка релизов с 6-часовым кэшем, строгим белым списком доменов GitHub и лимитом архива `80 МБ`; установка в 1 клик с сохранением `router-state.json`, `.cache`, `checkpoints` и `backups`, защитой dev-репозиториев с `.git` и проверкой симлинков.
  - Добавлены API-маршруты панели: `/api/plugin/update-check`, `/api/plugin/update-status`, `/api/plugin/update-apply` и `/api/plugin/update-dismiss`.
- **Режим панели `Lite / Full`, масштаб UI и автоустановка Ollama в 1 клик ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui-src/js/01-workspace-wizard.js](sidecars/panel/ui-src/js/01-workspace-wizard.js), [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js), [router-state.json](router-state.json))**:
  - Добавлено переключение режима отображения `panelViewMode` (`full` / `lite` + быстрая карточка `liteQuickCard`), адаптивное масштабирование `panelUiScale`, нативные диалоги выбора папок (`/api/project-graph/pick-folder`, `/api/gpu/pick-folder`) и кнопка прерывания локального чата (`/api/local-chat/abort`).
  - Реализована 1-кликовая автоустановка Ollama (`startOllamaInstallJob`) с пользовательским каталогом `gpuOllamaDir` и поддержкой зеркала HuggingFace (`gpuPreferHfMirror`).
- **Интерактивная «Карта проекта» — гибридные архитектурные слои ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [sidecars/panel/ui-src/styles.css](sidecars/panel/ui-src/styles.css), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Гибридная слоистая раскладка с ролевыми колонками, интерактивной фильтрацией и перетаскиванием колонок за заголовок, свободным откреплением/возвратом узлов к слою и сбросом позиций, поддержкой масштаба UI и выбором произвольной папки проекта.
- **Split-Turn передача смены модели (AGY 2.35+) и сквозной трекинг прогресса ([core/hook-runner.mjs](core/hook-runner.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [rules/AGENTS.md](rules/AGENTS.md), [core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [tests/model-switch-split-turn.test.mjs](tests/model-switch-split-turn.test.mjs))**:
  - Поддержка паузы/завершения хода для разблокировки селектора модели в AGY 2.35+, сквозное сканирование Swarm/субагентов и фоновых задач, а также аккуратная маркировка чатов вне проекта («Без проекта» / «No project»).
- **Гигиена релиза и синхронизация метаданных ([install.js](install.js), [scripts/pack-release.mjs](scripts/pack-release.mjs), [scripts/bump-version.mjs](scripts/bump-version.mjs), [skills/github-publish-guard/scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [README.md](README.md))**:
  - Валидация `gpuOllamaDir` в пре-аудиторе GitHub и установщике, автосинхронизация версии в `core/plugin-updater.mjs`, актуализация счётчиков проекта (`56`/`64` модулей ядра, `40` наборов автотестов).

---

## [3.33.1] — 2026-11-24

### Добавлено и исправлено (Навык `github-publish-guard` и улучшения «Карты проекта»)
- **Навык защиты публикаций GitHub ([skills/github-publish-guard/SKILL.md](skills/github-publish-guard/SKILL.md), [scripts/audit-github-publish.mjs](skills/github-publish-guard/scripts/audit-github-publish.mjs), [tests/github-publish-guard.test.mjs](tests/github-publish-guard.test.mjs))**:
  - Универсальный нуль-зависимый пре-аудитор (`npm run audit:github`) перед отправкой в GitHub: проверяет отсутствие отпечатков ПК и абсолютных путей пользователя (`C:\Users\<user>`, `/Users/<user>`, `/home/<user>`), локальных хостов/LAN IP, секретов и токенов, а также чистоту шаблонного `router-state.json`.
  - Проверяет соблюдение правил GitHub (лимиты размеров файлов `50/100 МБ`, запрет трекинга `.env`, ключей, кэшей и OS-мусора, наличие `LICENSE` / `.gitignore` / `README.md`) и точность метаданных (совпадение версий в `package.json`, `plugin.json`, `README.md`, `CHANGELOG.md`, `assets/banner.svg`, целостность относительных Markdown-ссылок, счётчиков и опциональную сверку `--remote` с `origin` и GitHub Releases).
  - Добавлены двуязычные названия/подсказки в каталоге панели ([sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs)) и регистрация в `install.js`; все `13` навыков проходят `npm run lint:skills` на `100/100 (Grade A)`.
- **Интерактивная «Карта проекта» — выбор воркспейса и исправления запуска ([sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/panel-telemetry-collectors.mjs](sidecars/panel/lib/panel-telemetry-collectors.mjs), [sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs))**:
  - Добавлен маршрут `/api/project-graph/workspaces` и обнаружение пользовательских проектов (`discoverUserProjectsForGraph`) для переключения воркспейсов прямо из карты проекта.
  - Исправлен холодный старт автономного окна `--app` на Windows (убран `windowsHide: true`, который скрывал первое окно) и устранена проблема с появлением свёрнутой левой панели при первом открытии карты.

---

## [3.33.0] — 2026-11-24

### Добавлено (Интерактивная «Карта проекта» — фазы 1–3)
- **Ядро графа и In-RAM MCP ([core/project-graph-builder.mjs](core/project-graph-builder.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs))**:
  - Построитель графа зависимостей с итеративным детектором циклов Tarjan SCC (`detectImportCyclesTarjan`), поиском изолированных файлов (`detectOrphanFiles`), картой влияния на тесты (`testFilesByTarget`), оценкой бюджета токенов (`estimateNodeTokens`), графом AST-символов файла (`buildFileSymbolGraphPayload`), парсером git churn (`parseGitChurnOutput`) и агрегацией семантических совпадений (`aggregateSemanticGraphHits`).
  - Добавлены 4 IPC-маршрута в RAM-демоне: `/graph/project-map`, `/graph/path`, `/graph/symbols` и `/graph/semantic-search`.
- **Бэкенд панели и автономное окно ([sidecars/panel/server.mjs](sidecars/panel/server.mjs))**:
  - Добавлены 7 API-маршрутов: `/api/project-graph`, `/api/project-graph/path`, `/api/project-graph/git-diff`, `/api/project-graph/symbols`, `/api/project-graph/git-churn`, `/api/project-graph/semantic-search` и `/api/project-graph/open-window`, а также поддержка автономного окна `?view=graph`.
- **Интерактивный UI карты проекта ([sidecars/panel/ui-src/js/07-project-graph.js](sidecars/panel/ui-src/js/07-project-graph.js), [07b-project-graph-lenses.js](sidecars/panel/ui-src/js/07b-project-graph-lenses.js), [07c-project-graph-visuals.js](sidecars/panel/ui-src/js/07c-project-graph-visuals.js), [07d-project-graph-spatial.js](sidecars/panel/ui-src/js/07d-project-graph-spatial.js), [head-body.html](sidecars/panel/ui-src/head-body.html), [styles.css](sidecars/panel/ui-src/styles.css), [00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui.html](sidecars/panel/ui.html))**:
  - `07-project-graph.js`: уровни детализации «Папки / Файлы / Символы», раскладки «Слои» (Sugiyama) и «Облако» (Force), режимы «Глобальный / Локальный» (1–3 хопа), кластерные острова (Convex Hull), drill-down по папкам, сплит-инспектор («Blast / Импорты / Обзор / Файлы»), адаптивные тултипы с переворотом у края экрана, синхронизация тёмной/светлой тем и живой `EN / RU` перевод.
  - `07b-project-graph-lenses.js`: 5 инженерных линз («Архитектура», «Blast & Diff» с волной 1–3 хопа и живым `git diff`, «Циклы» Tarjan SCC + сироты, «Hotspots» churn × связность, «Путь A→B» по `Shift+клик`) и контекстная корзина с подсчётом токенов и отправкой пакета `@file:` в Smart Composer.
  - `07c-project-graph-visuals.js`: Edge Bundling по подсистемам, интерактивная миникарта, граф AST-символов, смысловой GPU-поиск (`Ollama` / лексический фолбэк), экспорт в Mermaid (`MMD`) и PNG.
  - `07d-project-graph-spatial.js`: поддержка мега-масштаба (5k–25k узлов) на базе пространственного квадранта Barnes-Hut `O(N log N)` и нуль-зависимого WebGL2 Instanced Renderer (авто-включение от `>=1200` узлов или вручную).
- **Автотесты и документация ([tests/project-graph-panel.test.mjs](tests/project-graph-panel.test.mjs), [README.md](README.md))**:
  - Добавлен набор из 9 комплексных тестов: проверка сборки и CSP, API/IPC-контракты, автономный запуск `?view=graph`, линзы, AST-символы, git churn, GPU-поиск, экспорт, стресс-тест 5k узлов Barnes-Hut/WebGL2 и E2E UX-полировка; актуализированы счётчики проекта (`55`/`63` модулей ядра, `37` наборов тестов).

---

## [3.32.2] — 2026-11-23

### Исправлено и улучшено (Аудит ядра, RAM/Graphify, Панели и Стресс-аудитора)
- **Память In-RAM и жизненный цикл `RamMemoryEngine`**:
  - Устранена утечка кучи V8 при `RamMemoryEngine.evict()`: закрываются и обнуляются `fs.watch` (`ws.watcher`), таймеры, индексы (`files`, `tokenIndex`, `trigramIndex`, `fieldPostings`, `forwardDeps`, `reverseDeps`, `repoMapCache`, `speculativeSkeletonCache`, `arena`) и `memoizer.entries` (`~227–371 МБ -> 12 МБ` на мега-репозиториях `fastapi`/`fiber`/`vite`) ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs)).
  - Для одноразового маршрута `/api/graph` отключён запуск вотчера (`startWatcher: false`) и добавлено гарантированное освобождение `finally { tmpEngine.evict('all'); }` ([sidecars/panel/server.mjs](sidecars/panel/server.mjs)).
- **Полиглотный граф импортов (Python + Go) и поиск по документации**:
  - Реализовано разрешение абсолютных Python-импортов (`pkg.sub.mod`), чтение `go.mod`, парсинг многострочных `import (...)` в Go, сопоставление `*_test.go`, обход устаревшего кэша Go AST в SQLite и понижение веса переводов `docs/<locale>/` в ранжировании `RamMemoryEngine.search()` ([core/ram/ram-index-helpers.mjs](core/ram/ram-index-helpers.mjs), [core/repo-mapper.mjs](core/repo-mapper.mjs), [core/cpu-ast-graph-compressor.mjs](core/cpu-ast-graph-compressor.mjs), [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs)).
- **Панель управления, E2E и сборка релизов**:
  - Зафиксирован до-оптимистичный `_batchRollbackSnap` для отката `updateState()` при HTTP 500, аддитивное слияние `skillModes` без воскрешения закрытых DOM-карточек `panelCollapsedCards`/`panelOpenSpoilers`, безопасный DOM-рендер подсказки без `innerHTML` и двуязычные tooltips в `applyHookProfileOverridesToUi()` ([sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js), [sidecars/panel/ui-src/js/01-workspace-wizard.js](sidecars/panel/ui-src/js/01-workspace-wizard.js)).
  - Устранён TOCTOU при создании файлов в `/api/setup-recommendations/apply` (флаг `wx`), добавлен retry Windows Defender `EPERM` (`retryWinFsOp` до `30` попыток) при упаковке `Setup.exe` ([scripts/pack-release.mjs](scripts/pack-release.mjs)), исправлена гонка тем в CDP-тесте ([tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs)) и изолирован `TUNNEL_CACHE_DIR` для Теста 21 ([tests/router-core.test.mjs](tests/router-core.test.mjs)).
- **Хуки, сессионные метрики, локализация и `deep-stress-auditor`**:
  - Добавлен workspace-fallback `pickSessionEntry` для `conversationId === 'default'` ([core/completion-gates.mjs](core/completion-gates.mjs)), сохранение `PRE_EDIT_SNAPSHOT_FILE` между `gpuPostEditCritic` и `completionGates`, подключение `leanMode`/`terseMode` и авто-сканера `shortcut:` в `PostToolUse` ([core/hook-runner.mjs](core/hook-runner.mjs)).
  - Устранены `EN/RU` утечки в [core/shortcut-debt-ledger.mjs](core/shortcut-debt-ledger.mjs), [core/router-cli.mjs](core/router-cli.mjs), [core/project-setup-recommender.mjs](core/project-setup-recommender.mjs); добавлены защита от `null`-аргументов (`T6`), кэширование `LOCAL_SKILL_MD_CACHE` и синхронизированный `User-Agent` ([core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs)), перехват невалидного RegExp в [skills/skill-architect/scripts/eval-skill-benchmark.mjs](skills/skill-architect/scripts/eval-skill-benchmark.mjs) и фильтрация ложных срабатываний в [skills/deep-stress-auditor/](skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs).

---

## [3.32.1] — 2026-11-23

### Исправлено и улучшено
- **Мастер настройки (Setup Wizard)**:
  - Кнопка отправки конфигурации ПК в чат (`sendHardwareTunePrompt()` на Шаге 1) больше не закрывает мастер досрочно и не пропускает Шаги 2–4 ([03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)).
  - Сводка ресурсов на Шаге 4 (`.wiz-summary-v`) переведена на многострочный перенос без обрезки `...`, а ширина модального окна `.wiz-overlay` ограничена под узкие вьюпорты `<= 420px` ([styles.css](sidecars/panel/ui-src/styles.css)).
- **Вёрстка панели на узких экранах (`420px`)**:
  - Устранено горизонтальное растяжение карточек `.lg-card`, `.expert-spoiler`, `.smart-banner`, `.sunken-box`, `.control-row` и `.sentinel-status-box` (`min-width: 0; max-width: 100%; flex-wrap: wrap` в [styles.css](sidecars/panel/ui-src/styles.css)).
  - Добавлена автоматическая регрессионная проверка отсутствия правого переполнения (`offendingBoxes`) в [tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs).
- **Надёжность состояния и профили хуков**:
  - Запросы `updateState(patch, opts)` сериализованы через очередь слияния патчей (`mergeStatePatches` / `flushPendingStateUpdates`), исключая отмену и гонки при быстрых кликах ([02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js)).
  - `applyHookProfileOverridesToUi(profile, stateObj)` корректно восстанавливает состояние чекбоксов и активной кнопки `#hookProfileGroup` при возврате с `strict` на `standard`.
- **Полная живая синхронизация `RU ↔ EN`**:
  - Снят захардкоженный класс `active` с кнопки `EN` в [head-body.html](sidecars/panel/ui-src/head-body.html), убрано стартовое мигание `EN` при запуске на русском языке.
  - Добавлены кэширование и принудительная перерисовка всех свёрнутых, отложенных и диагностических виджетов (`flushAllRendersForLanguageChange()` для `AgentShield`, `GATES.md`, `Setup Doctor`, `Graphify v2`, `Техдолг shortcut:`, `Инстинкты`, `Эпизоды` в [02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js) и [00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js)) и кэш быстрых чипов Композера `_smartChipsLastList` ([06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)).
  - Устранена утечка `"Idle (waiting)"` в Фоновом Дозоре ([panel-sentinel-adapter.mjs](sidecars/panel/lib/panel-sentinel-adapter.mjs)) и добавлена двуязычная локализация `statusTextRu` / `statusTextEn` при загрузке каскада GPU-моделей ([core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [03-hardware-gpu.js](sidecars/panel/ui-src/js/03-hardware-gpu.js)).
  - Пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html).

---

## [3.32.0] — 2026-11-23

### Добавлено и адаптировано (полная 7-слойная двуязычность `EN / RU`)
- **Общий модуль локализации [core/i18n.mjs](core/i18n.mjs)**: единые функции `normalizeLang`, `detectOsLocale`, `resolveStateLanguage`, `pickLang`, `detectTextLanguage` и `readActiveUiLanguage` для ядра, CLI и установщиков.
- **Панель управления (`sidecars/panel/`) и бэкенд**:
  - Устранены все протечки кириллицы в `EN`-режиме во всех 7 фронтенд-модулях ([00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js) … [06-smart-composer.js](sidecars/panel/ui-src/js/06-smart-composer.js)), пересобран [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Двуязычная выдача в [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/lib/](sidecars/panel/lib/panel-telemetry-collectors.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/progress/progress-parsers.mjs](core/progress/progress-parsers.mjs), [core/hardware-profiler.mjs](core/hardware-profiler.mjs) и [core/project-setup-recommender.mjs](core/project-setup-recommender.mjs).
- **ИИ-хуки, правила и аудиторы ядра**:
  - Динамическая адаптация под `uiLanguage` (`en` / `ru`) в [rules/AGENTS.md](rules/AGENTS.md), [core/hook-runner.mjs](core/hook-runner.mjs), [core/model-profile.mjs](core/model-profile.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/completion-gates.mjs](core/completion-gates.mjs), [core/bayesian-router.mjs](core/bayesian-router.mjs), [core/quota-pacer.mjs](core/quota-pacer.mjs), [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs), [core/history-compactor.mjs](core/history-compactor.mjs), [core/agent-shield.mjs](core/agent-shield.mjs), [core/background-sentinel.mjs](core/background-sentinel.mjs), [core/runtime-wiretap.mjs](core/runtime-wiretap.mjs), [core/shadow-guard.mjs](core/shadow-guard.mjs), [core/shadow-worktree.mjs](core/shadow-worktree.mjs), [core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs), [core/friction-observer.mjs](core/friction-observer.mjs), [core/circuit-breaker.mjs](core/circuit-breaker.mjs) и [core/cpu-mutation-guard.mjs](core/cpu-mutation-guard.mjs) с сохранением контрактов `*Ru`/`*En`.
- **Локальный GPU-движок, Floating HUD и навыки**:
  - Локализованы [core/floating-hud.mjs](core/floating-hud.mjs), [core/gpu/gpu-critic-chat.mjs](core/gpu/gpu-critic-chat.mjs), [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs), [core/gpu/gpu-distill.mjs](core/gpu/gpu-distill.mjs), [core/gpu/gpu-vector-skills.mjs](core/gpu/gpu-vector-skills.mjs) и [core/gpu/gpu-composer-copilot.mjs](core/gpu/gpu-composer-copilot.mjs).
  - Добавлена поддержка `--lang=en|ru` / `readActiveUiLanguage()` в [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs), [skills/ui-ux-design-system/scripts/fetch-web-refs.mjs](skills/ui-ux-design-system/scripts/fetch-web-refs.mjs), [skills/delta-bug-minimizer/scripts/ddmin-runner.mjs](skills/delta-bug-minimizer/scripts/ddmin-runner.mjs) и [skills/ui-ux-design-system/SKILL.md](skills/ui-ux-design-system/SKILL.md).
- **Манифесты, установщики, CLI и тесты**:
  - Англоязычные манифесты [plugin.json](plugin.json), [sidecars/panel/sidecar.json](sidecars/panel/sidecar.json) и [package.json](package.json); расширенные правила синхронизации версий `EN + RU` в [scripts/bump-version.mjs](scripts/bump-version.mjs).
  - Автоопределение локали ОС (`ru` / `en`, флаги `--lang=en|ru`, переменная `TUNNEL_LANG`) в [install.js](install.js), [install.sh](install.sh), [core/router-cli.mjs](core/router-cli.mjs) и в WinForms C# 5.0 `Setup.exe` ([scripts/pack-release.mjs](scripts/pack-release.mjs)), плюс англоязычный `uninstall.bat` рядом с `Удалить плагин.bat` в релизном архиве.
  - Расширен регрессионный набор [tests/i18n-language.test.mjs](tests/i18n-language.test.mjs) (8 тестов, включая проверку отсутствия кириллицы в манифестах, модулях ядра в `EN`-режиме и статическом DOM `ui.html`).

---

## [3.31.0] — 2026-11-23

### Добавлено
- **Wave 1 — Дисциплина минимального диффа (`Lean / Terse`), реестр техдолга и Fresh-Test Gate**:
  - Новые настройки `leanMode` (`off | lite | full | ultra`) и `terseMode` (`off | caveman | ultracave`) в [router-state.json](router-state.json), [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs), [core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs) и в пульте управления ([sidecars/panel/ui-src/head-body.html](sidecars/panel/ui-src/head-body.html), [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js), [sidecars/panel/ui-src/js/01-workspace-wizard.js](sidecars/panel/ui-src/js/01-workspace-wizard.js), [sidecars/panel/ui-src/js/04-sentinel-layout.js](sidecars/panel/ui-src/js/04-sentinel-layout.js)).
  - Новый модуль [core/shortcut-debt-ledger.mjs](core/shortcut-debt-ledger.mjs) (`scanShortcutDebt`, `extractFileShortcutMarkers`, `parseShortcutCommentBody`) для сбора меток осознанного техдолга `// shortcut:` / `// ponytail:` с детектом рисков `no-trigger` без условия апгрейда, плюс подкоманда `debt` в [core/router-cli.mjs](core/router-cli.mjs) и маршрут `/api/debt` в [sidecars/panel/server.mjs](sidecars/panel/server.mjs).
  - В [core/completion-gates.mjs](core/completion-gates.mjs) добавлены метрики переиспользования кода в диффе (`computeDiffReuseMetrics`, `recordSessionReuseMetrics`, `getSessionReuseSummary`) и гейт свежести тестов (`isVerificationTestCommand`, `recordSessionCodeEdit`, `recordSessionTestExecution`, `getSessionVerificationFreshness`); обновлены [agents/router-verifier.md](agents/router-verifier.md) и [GATES.md](GATES.md).
- **Wave 2 — Graphify v2 (достоверность рёбер, `topologyHash`, мосты и `dynamic_import`)**:
  - В [core/cpu-ast-graph-compressor.mjs](core/cpu-ast-graph-compressor.mjs) и [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) добавлена разметка достоверности связей `EXTRACTED / INFERRED / AMBIGUOUS`, детерминированный `computeGraphTopologyHash`, поиск неожиданных архитектурных мостов `findSurprisingConnections`, генерация вопросов по архитектуре `suggestArchitectureQuestions`, а также обход `dynamic_import` и `re_exports` в `queryAffectedBlastGraph`.
  - В пульте и сервере добавлен маршрут `/api/graph` и интерактивный ящик «Карта графа / Техдолг» в [sidecars/panel/ui-src/js/02-telemetry-cards.js](sidecars/panel/ui-src/js/02-telemetry-cards.js).
- **Wave 3 — OmniRoute Guardrails и профили RTK v2**:
  - Защита от холостых повторов инструментов (`recordAndCheckStalledToolRound`, `resetToolRoundHistory`) в [core/circuit-breaker.mjs](core/circuit-breaker.mjs).
  - В [core/quota-pacer.mjs](core/quota-pacer.mjs) добавлены stateless-подбор глубины мышления (`resolveStatelessTurnEffort`), аудит теплоты кэша (`computeCacheWarmthStatus`) и score-ориентированный выбор failover-цели (`resolveScoreDrivenComboTarget`).
  - В [core/obs-masker.mjs](core/obs-masker.mjs) добавлены профили сжатия `compressRtkCommandOutput` (`git status`, сводки тестовых прогонов).
- **Wave 4 — Валидатор `agentskills.io`, A/B Evals, Caveman Blocks и OpenSpec**:
  - Проверка спецификации `agentskills.io` и Negative Transfer в [skills/skill-architect/scripts/audit-skill.mjs](skills/skill-architect/scripts/audit-skill.mjs).
  - Детерминированный A/B-оценщик навыков [skills/skill-architect/scripts/eval-skill-benchmark.mjs](skills/skill-architect/scripts/eval-skill-benchmark.mjs) и подкоманда `eval-skill` в [core/router-cli.mjs](core/router-cli.mjs).
  - Новый модуль [core/reusable-blocks-specs.mjs](core/reusable-blocks-specs.mjs) для кэширования диагностических микро-скриптов (`saveReusableBlock`, `listReusableBlocks`) и ограниченных дельта-спецификаций OpenSpec до `50 КБ` (`upsertOpenSpecDelta`, `readOpenSpecDelta`, `listOpenSpecDeltas`, `formatActiveSpecsForHandoff` в [core/session-handoff.mjs](core/session-handoff.mjs)), плюс CLI-команды `spec` и `blocks`.
  - Новый набор автотестов [tests/v331-sota-4waves.test.mjs](tests/v331-sota-4waves.test.mjs) (итого `36` наборов тестов).

### Исправлено и обновлено
- В [core/hardware-profiler.mjs](core/hardware-profiler.mjs) добавлена `isActivePluginInstallDir` для калибровки `mcp_config.json` при прямом `git clone` в папку плагинов ([tests/router-core.test.mjs](tests/router-core.test.mjs)).
- В [core/gpu/gpu-shared-state.mjs](core/gpu/gpu-shared-state.mjs) и [core/gpu/gpu-vram-runtime.mjs](core/gpu/gpu-vram-runtime.mjs) оффлайн-backoff Ollama изолирован по origin endpoint (`ollamaOfflineEndpoint`).
- В skills/programmatic-video-studio/scripts/lint-video-composition.mjs и [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs) пути преобразуются через `pathToFileURL`.
- Актуализирована нумерация разделов и счётчиков (`53`/`61` модулей ядра, `59` защитных контуров в UI и документации вместо `25+`, `36` наборов тестов), пересобрана панель [sidecars/panel/ui.html](sidecars/panel/ui.html) и обновлена лицензия [LICENSE](LICENSE).

---

## [3.30.0] — 2026-11-23

### Добавлено
- **Полноценная двуязычность интерфейса, хуков и правил (`EN` / `RU`)**:
  - Настройка `uiLanguage` (`en` / `ru`, по умолчанию `en` для чистой установки и релиза с сохранением пользовательского выбора в [install.js](install.js) и [scripts/pack-release.mjs](scripts/pack-release.mjs), валидация в [sidecars/panel/lib/panel-state-skills.mjs](sidecars/panel/lib/panel-state-skills.mjs)).
  - Нуль-зависимый движок живого перевода панели [sidecars/panel/ui-src/js/00-i18n.js](sidecars/panel/ui-src/js/00-i18n.js) и синхронная сборка [sidecars/panel/ui.html](sidecars/panel/ui.html).
  - Динамическая адаптация заголовков `SessionStart` (`EN-Chat` / `RU-Chat`) в [core/hook-runner.mjs](core/hook-runner.mjs), подсказок `Pre-Task Gate` в [core/tool-pruner.mjs](core/tool-pruner.mjs) и инструкций в [rules/AGENTS.md](rules/AGENTS.md).
  - Автотесты локализации [tests/i18n-language.test.mjs](tests/i18n-language.test.mjs); расширенная синхронизация обеих языковых веток и fallback-версий в [scripts/bump-version.mjs](scripts/bump-version.mjs).

---

## [3.29.0] — 2026-11-22

### Добавлено
- **Диагностика стека проекта и мост внешних навыков**:
  - Анализатор стека и рекомендатор автоматизации [core/project-setup-recommender.mjs](core/project-setup-recommender.mjs) (на базе `stack-detector.mjs`) с маршрутом `/api/setup-recommendations` в [sidecars/panel/server.mjs](sidecars/panel/server.mjs).
  - Безопасный мост поиска и карантинного импорта внешних навыков [core/skill-registry-bridge.mjs](core/skill-registry-bridge.mjs) с проверкой через `AgentShield`, линтером `audit-skill.mjs`, блокировкой бинарных файлов и сохранением пользовательских навыков `.user-skill.json` при обновлении в [install.js](install.js).
- **Отказоустойчивость провайдеров, дизайн-экстрактор и dogfooding**:
  - Цепочки failover и TTL-кулдауны в [core/quota-pacer.mjs](core/quota-pacer.mjs) и интеграция с директивами [core/swarm-controller.mjs](core/swarm-controller.mjs).
  - Извлечение токенов дизайна в `DESIGN.md` ([skills/ui-ux-design-system/scripts/extract-design-md.mjs](skills/ui-ux-design-system/scripts/extract-design-md.mjs)), проверка WCAG-контраста и i18n-переполнения в [skills/ui-ux-design-system/scripts/audit-ui.mjs](skills/ui-ux-design-system/scripts/audit-ui.mjs), а также интерактивный веб-аудитор [skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs](skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs).
- **Оптимизации под мега-репозитории и безопасность**:
  - Ускорение `buildDocConfigReferenceGraph` и `RamMemoryEngine.getContextPack` ([tests/mega-repo-bottlenecks.test.mjs](tests/mega-repo-bottlenecks.test.mjs)), снижение ложных срабатываний полиглот-аудитора, поддержка UTF-16LE BOM `.agentignore` в [core/security-guard.mjs](core/security-guard.mjs) и расширенный детект утечек в [core/agent-shield.mjs](core/agent-shield.mjs).

---

## [3.28.0] — 2026-11-21

### Добавлено
- **Headroom CCR, 3-уровневая эпизодическая память и защита конфигов**:
  - Обратимая компрессия терминальных логов и 3-слойная эпизодическая память в [core/sqlite-knowledge-hub.mjs](core/sqlite-knowledge-hub.mjs) с инструментами `ram_ccr_retrieve` и `ram_memory_recall` в [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) и [mcp_config.json](mcp_config.json).
  - Оффлайн-аудитор безопасности MCP/хуков/навыков [core/agent-shield.mjs](core/agent-shield.mjs), детектор трения пользователя и накопления инстинктов [core/friction-observer.mjs](core/friction-observer.mjs) с эволюцией в [core/skill-crystallizer.mjs](core/skill-crystallizer.mjs).
  - Гейты приёмки `GATES.md`, сканер добавленных заглушек и анти-луп Stop-хука в [core/completion-gates.mjs](core/completion-gates.mjs).
- **Экосистемные интеграции, UX-матрица и видеостудия**:
  - UX-матрица `ux-matrix.json`, запрос дизайн-паттернов [skills/ui-ux-design-system/scripts/query-ux-matrix.mjs](skills/ui-ux-design-system/scripts/query-ux-matrix.mjs), правила `react-vercel-rules.md` и поиск открытых медиа [skills/ui-ux-design-system/scripts/fetch-open-media.mjs](skills/ui-ux-design-system/scripts/fetch-open-media.mjs).
  - Директивы `Grill-Me` и 3D-опции в [core/tool-pruner.mjs](core/tool-pruner.mjs), принудительная глубина мышления (`explicit thinking depth`) в [core/model-profile.mjs](core/model-profile.mjs) и [rules/AGENTS.md](rules/AGENTS.md).
  - Навык программируемой видеостудии skills/programmatic-video-studio/SKILL.md (HyperFrames / Remotion линтер и процедурный синтез WAV/SFX).
  - Браузерные CDP E2E-тесты раскладки панели ([tests/panel-browser-layout-cdp.test.mjs](tests/panel-browser-layout-cdp.test.mjs)) и контрактные тесты субпроцессов/установки ([tests/v328-wave1-wave2.test.mjs](tests/v328-wave1-wave2.test.mjs), [tests/v328-ecosystem-integrations.test.mjs](tests/v328-ecosystem-integrations.test.mjs)).

---

## [3.27.0] — 2026-11-20

### Добавлено
- **Умный Композер 2.0 (`@`-чипы, локальный Vision и голос) в [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui.html](sidecars/panel/ui.html) и [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs)**:
  - Меню быстрого контекста по символу `@` (`/api/composer/at-suggest`, `<10 мс`): `@file:`, `@symbol:`, `@git:diff`, `@git:staged`, `@error:last`, `@repo:`.
  - Вставка UI-скриншотов (`Ctrl+V` / drag-and-drop, лимит `<=4 МБ`) и локальный визуальный аудит через `analyzeUiScreenshotLocally` (Gemma 4 `/api/chat` с `images`, `/api/composer/vision`, **0% облачных токенов**).
  - Опциональная диктовка через Web Speech API (`#chk-composerVoiceEnabled`, `structureVoiceTranscriptLocally`, `/api/composer/voice-structure`).
- **Pre-Commit без облака (`✓ Коммит · 0 тк`) в [core/background-sentinel.mjs](core/background-sentinel.mjs)**:
  - Действие `prepare_commit` объединяет Shadow Guard (AST/импорты/LSP), проверку диффа на утечку секретов, кэш/аудит Local BugBot и генерацию Conventional Commit сообщения (`generateLocalCommitSummary` с оффлайн-фолбэком).
- **Изолированный CPU Semantic Mutation Guard (`core/cpu-mutation-guard.mjs`)**:
  - Проверка стойкости автотестов на 1-точечных граничных мутантах во временной копии каталога ОС без изменения исходников проекта (`runSemanticMutationGuard`, опциональный тумблер `#chk-mutationGuardEnabled` и ленивый MCP-инструмент `mutation_guard_check` в [mcp_config.json](mcp_config.json)).

---

## [3.26.0] — 2026-11-20

### Добавлено
- **Живой перехватчик ошибок и автоматический `git bisect` (`core/runtime-wiretap.mjs`)**:
  - Подкоманда `node core/ag-cli.mjs watch <cmd...>` транслирует вывод запускаемого процесса и мгновенно фиксирует падения в `.cache/runtime-wiretap.json` (SimHash64-дедупликация, маскировка логов и секретов, извлечение локального кадра стека `±6` строк).
  - Ленивый MCP-инструмент `git_bisect_auto` (`"eager": false` в [mcp_config.json](mcp_config.json)) для автоматического бинарного поиска коммита-регрессии во временном `git worktree` без изменения рабочей копии.
  - Интерактивный баннер сбоев `#wiretapAlertBar` в Умном Композере + маршруты `/api/wiretap/fault`, `/api/wiretap/faults`, `/api/wiretap/clear`.
- **Предиктор квоты и аудит стабильности префикса (`core/quota-pacer.mjs`)**:
  - Скользящее окно расхода квоты за 30/60 минут (`Hydrogen / Orchestrator / Neon / Carbon`, лимиты `Pro` / `Ultra`) + бейдж `#quotaPacerBadge` и аудит неизменности статического префикса Gemini 4 (`>=4096` токенов).

---

## [3.25.0] — 2026-11-20

### Добавлено
- **Походовая машина времени (`Turn-Level Time-Machine`) в [core/shadow-guard.mjs](core/shadow-guard.mjs) и [core/hook-runner.mjs](core/hook-runner.mjs)**:
  - Привязка всех снимков `edit_file` / `write_file` к `turnId` и названию пользовательского хода.
  - Реализованы `listTurnCheckpoints`, `getTurnDiffSummary` и атомарный откат целого хода `rollbackTurn` с восстановлением самого раннего пред-ходового состояния каждого файла и удалением созданных за ход новых файлов.
- **Изолированная Git-песочница (`core/shadow-worktree.mjs`)**:
  - Работа в одном detached `git worktree` (`.cache/worktrees/wt_*`) без вмешательства в основную рабочую копию: `createShadowWorktree`, `runInShadowWorktree`, `getShadowWorktreeDiff`, `promoteShadowWorktree` (с обязательным теневым чекпоинтом) и `discardShadowWorktree`.
  - В пульте добавлены переключатель `По ходам / По файлам`, кнопка `↶ Откатить ход`, панель управления песочницами `/api/checkpoints/turns`, `/api/checkpoints/rollback-turn`, `/api/worktree/action` и тумблер `#chk-shadowWorktreeEnabled`.

---

## [3.24.0] — 2026-11-20

### Добавлено
- **NVMe-хаб знаний на `node:sqlite` (`core/sqlite-knowledge-hub.mjs`)**:
  - Персистентное хранение бакетов `RepairKV` и SHA-1 AST-метаданных в WAL-базе `.cache/tunnel-knowledge.sqlite` для мгновенного холодного старта после перезагрузки ПК (не дублирует бинарный индекс `i8bin-v2`).
  - **База «Рецептов побед» (`victory_recipes`)**: автоматическая фиксация успешных починок тестов в [core/hook-runner.mjs](core/hook-runner.mjs) и инжекция подсказки `🏆 [Victory Recipe]` в `PreInvocation`.
  - **Кросс-проектная федерация (`repo_federation`)**: связывание смежных репозиториев (`includeFederated` в `ram_search`) и интерфейс управления в пульте ([sidecars/panel/ui.html](sidecars/panel/ui.html), `/api/knowledge/recipes`, `/api/knowledge/federation`).

---

## [3.23.0] — 2026-11-20

### Добавлено
- **Живой LSP-мост (`core/lsp-bridge.mjs`)**:
  - Реализован JSON-RPC 2.0 мультиплексор `Content-Length` поверх `stdio` без внешних зависимостей для языковых серверов `typescript-language-server`, `pyright-langserver`/`pylsp`, `gopls` и `rust-analyzer` с авто-выгрузкой по простою.
  - Интегрированы мгновенная проверка типов в `/hook/post-edit` и `PostToolUse` (`🧬 [LSP Type Check]`), фоновый сбор диагностик в [core/background-sentinel.mjs](core/background-sentinel.mjs), три ленивых MCP-инструмента (`lsp_diagnostics`, `lsp_references`, `lsp_code_actions` в [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) и [mcp_config.json](mcp_config.json)), а также тумблер `#chk-lspBridgeEnabled` в пульте управления.

---

## [3.22.0] — 2026-11-18

### Добавлено
- **CPU SOTA Suite (без расхода VRAM)**:
  - В [core/cpu-graph-contracts.mjs](core/cpu-graph-contracts.mjs) и [core/cpu-sbfl-healer.mjs](core/cpu-sbfl-healer.mjs) реализованы 2..3-hop граф `Personalized PageRank` (`computeBipartiteSymbolPPR`), анализ эволюционной связности `Git Co-Change`, проверка арности и ключей экспортов, радар 64-битных AST-клонов `SimHash`, локализация дефектов `SBFL Ochiai` поверх `NODE_V8_COVERAGE`, нечёткое восстановление патчей `Bitap` и извлечение таблицы фактов; интеграция в [core/auto-verifier.mjs](core/auto-verifier.mjs), [core/diff-patcher.mjs](core/diff-patcher.mjs) и тумблер `chk-cpuSotaEngines` в пульте.
- **Zero-Copy RAM-арена `SharedArrayBuffer`, `CSR`-индекс и `Prefetch`**:
  - Создан [core/ram-sota-arena.mjs](core/ram-sota-arena.mjs) (`SharedRamArena`, `CsrInvertedIndex` на плоских `Uint32Array`, `orderSlicesPrefixStable` для стабильности префиксного кэша).
  - В [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs) и [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) внедрена передача буферов в пул воркеров без копирования строк (`zeroCopyTasks`), спекулятивный префетч 1-hop зависимых AST-скелетов после правок (`scheduleSpeculativePrefetch`) и ленивый `CSR`-индекс.
- **Межшаговая мемоизация *ACON* и память после компакции *RepairKV***:
  - В [core/ram-sota-arena.mjs](core/ram-sota-arena.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs), [core/hook-runner.mjs](core/hook-runner.mjs) и [core/history-compactor.mjs](core/history-compactor.mjs) добавлены маршруты `/hook/memo-check`, `/hook/memo-record`, `/hook/compaction-archive`, перехват неизменённых длинных выводов `run_command` с защитой от зацикливания и автоподъём забытых фактов в `PreInvocation`.
- **Синергия GPU ↔ DDR5 RAM, `OLLAMA_NUM_PARALLEL=1` и аппаратные потолки**:
  - В [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) добавлен флаг `OLLAMA_NUM_PARALLEL=1` (экономия 1.5–3 ГБ VRAM на слотах KV-кэша), постоянный LRU/SimHash-кэш `gpu_distill` и `Post-Edit Critic` (`.cache/gpu-distill-cache.json`) и фоновый прогрев весов GGUF в свободную системную DDR5 (`warmGgufModelsInHostRam`).
  - В [core/hardware-profiler.mjs](core/hardware-profiler.mjs), [install.js](install.js), [sidecars/panel/server.mjs](sidecars/panel/server.mjs) и [sidecars/panel/ui.html](sidecars/panel/ui.html) добавлены динамические аппаратные потолки (`computeHardwareCeilings`), шкала до `16–24 ГБ RAM` и `24` потоков CPU для станций уровня 64 ГБ / 32 потока, тумблеры `#chk-ramSotaEngines` и `#chk-gpuWarmHostRamCache`, а также учёт SOTA-экономии RAM в счётчике пульта.

---

## [3.21.0] — 2026-11-17

### Добавлено
- **Щит `Frozen Prefix` и квантование префикса Gemini 4 (`4096-Token Floor Snap`)**:
  - В [core/session-handoff.mjs](core/session-handoff.mjs) убрана волатильная метка времени `Updated:` из текста префикса `SessionStart`, внедрена аккуратная обрезка по границам слов (`truncateCleanly`) со сбалансированными скобками и нормализация POSIX-путей; в [core/hook-runner.mjs](core/hook-runner.mjs) (`buildCacheAlignedInjection`) добавлено дотягивание малых карт репозитория за порог 4096 токенов и буфер пред-редакторных снимков `.cache/pre-edit-last.json` для точного диффа в `Post-Edit Critic`.
- **Каскадный `Post-Edit Critic` и поддержка `UTF-16LE/BE` в `gpu_distill`**:
  - В [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) добавлен декодер `decodeTextBufferAutoUtf` (прозрачное чтение PowerShell-логов `UTF-16LE`/`UTF-16BE` с BOM и без BOM, с сохранением защиты от бинарников), исправлен каскадный фоллбэк на `qwen3:4b` при дефиците VRAM (`ollamaTagsCache`) и добавлена инъекция заголовка охватывающей функции (`Enclosing scope`).
- **In-RAM `2-Hop Contracts`, скиммер `SWE-Pruner`, `Cross-Layer Seams` и `AST-Delta`**:
  - В [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) реализованы `getTwoHopContractStrip` (встроен в `getContextPack`), `skimCodeBlocksByQuery`, `findCrossLayerSeams`, а также компактный формат срезов `120|` (`compactLines`) и сворачивание шапки импортов (`foldBoilerplateHead`); в [core/cpu-delta-reread.mjs](core/cpu-delta-reread.mjs) добавлен `astSymbolSummary`.
- **Терминальный фильтр `RTK v2` + `Zero-Turn Fault Pinning`**:
  - В [core/obs-masker.mjs](core/obs-masker.mjs) добавлены очистка `\r`-спиннеров прогресс-баров и `UTF-16` нулей, сворачивание цепочек системных кадров (`[... N internal frames folded]`) и линейный $O(N)$-поиск `extractTopFaultCodePin` (`📌 [Fault Pin ...]`).
- **Сериализация `TOON v2`, `Fuzzy-AST` патчер и `AgentDiet`**:
  - В [core/toon-formatter.mjs](core/toon-formatter.mjs) и [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) добавлены `canonicalizeJson`, `toPosixRelPath` и `flattenNestedConfigToDotPaths`.
  - В [core/diff-patcher.mjs](core/diff-patcher.mjs) добавлен `Fuzzy Indentation & Trailing-Whitespace Snap` с адаптивным масштабированием шага отступов; в [core/history-compactor.mjs](core/history-compactor.mjs) добавлен анализатор устаревших наблюдений `analyzeAgentDietTrajectoryWaste`.
- **Когнитивный автопилот: `Chain-of-Draft`, `FailFast-RestartSmart`, `ReasoningBank` и `CoDyn Bayesian Router`**:
  - В [core/tool-pruner.mjs](core/tool-pruner.mjs) добавлены `buildAdaptiveReasoningDirective`, нативное распознавание одобрения артефакта (`The user has approved this document.`) и привязка русских фраз к DOM ID/ключам настроек (`anchoredEntities`).
  - В [core/circuit-breaker.mjs](core/circuit-breaker.mjs) добавлены `detectSemanticOscillation` и 5-строчная карточка чистого перезапуска `buildCleanRestartOverlay`; в [core/bayesian-router.mjs](core/bayesian-router.mjs) добавлены метрики `firstPassRate` и `expectedTurnsEstimate`; в [core/pitfall-ledger.mjs](core/pitfall-ledger.mjs) добавлен `recordContrastiveLesson`.
- **Бенчмарк экономии токенов и унификация CLI `--output`**:
  - Создан [scripts/benchmark-token-roi.mjs](scripts/benchmark-token-roi.mjs) (`npm run benchmark:roi`) и набор тестов [tests/v321-sota.test.mjs](tests/v321-sota.test.mjs); добавлена поддержка `--output`/`-o` (чистый UTF-8) в CLI-скрипты 4 скиллов и подсчёт `mcpSchemaTaxTokens` в [sidecars/panel/server.mjs](sidecars/panel/server.mjs).

### Исправлено
- **Авто-очистка `Pitfall Ledger` для пакетов и редиректов**: в [core/hook-runner.mjs](core/hook-runner.mjs) (`resolveTestPitfallsFromCommand`) поддержаны диагностические редиректы (`2>&1`, `| obs-masker`) и частичная очистка зелёных тестовых файлов в запусках вида `tests/*.test.mjs`; удалены 3 призрачные записи о прошедших тестах.
- **Авто-синхронизация `--max-old-space-size` в установленном `mcp_config.json`**: в [sidecars/panel/server.mjs](sidecars/panel/server.mjs) (`saveState`) добавлена синхронизация лимита памяти V8 сразу для рабочей копии и установленного плагина.

---

## [3.20.0] — 2026-11-17

### Добавлено
- **Прозрачный перехватчик CLI `RTK-Shield`**:
  - В [core/obs-masker.mjs](core/obs-masker.mjs) добавлен специализированный компрессор `compressRtkCommandOutput` (схлопывает десятки зелёных строк TAP/тест-раннеров в `[✓ RTK-Test Summary: ...]` и сжимает крупные `git diff` с сохранением статистики по файлам), а в [core/security-guard.mjs](core/security-guard.mjs) добавлены барьеры против безлимитного `git log -p/--patch` и прямого чтения тяжёлых lock-файлов без фильтрации.
- **Символьная навигация и хирургия `Serena-Lite AST Ops`**:
  - В `ram_slice` ([core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs)) добавлен параметр `callGraph: true` для извлечения полного тела целевой функции + 1-hop вызывающих и вызываемых символов из графа `RepoGraph`.
  - В [core/diff-patcher.mjs](core/diff-patcher.mjs) реализованы `computeSymbolReplacement` и `applySymbolReplacement` с атомарной заменой тела символа по границам AST и проверкой синтаксиса в ОЗУ; команда `patch-symbol` подключена в [core/ag-cli.mjs](core/ag-cli.mjs) и [core/router-cli.mjs](core/router-cli.mjs).
- **Фазовое бюджетирование контекста `SWE-Pruner`**:
  - В [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) и [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) добавлен детектор фазы задачи (`inferContextPruningPhase`: `explore | edit | debug`) с адаптацией `ram_context_pack` (AST-скелет при исследовании и data-flow срез `Program Slicer` при отладке).
- **Табличная сериализация `TOON` (`-35..60%` токенов)**:
  - Создан модуль [core/toon-formatter.mjs](core/toon-formatter.mjs) (`encodeToonTable`, `crushJsonArrayToToon`, `formatRepoMapToon`) с поддержкой опции `format: 'toon'` в [core/cpu-log-json-compressor.mjs](core/cpu-log-json-compressor.mjs) и режима `toon: true` в `getFastRepoMap` / `ram_context_pack`.
- **Двуязычный словарь `RU-EN` на 260+ IT-корней и `Voice/RU Prompt Pivot`**:
  - Создан [core/ru-en-lexicon.mjs](core/ru-en-lexicon.mjs) (`O(1)` префиксный индекс без VRAM), интегрированный в [core/cpu-reranker.mjs](core/cpu-reranker.mjs) и [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs) (`search`).
  - В [core/tool-pruner.mjs](core/tool-pruner.mjs) и [core/hook-runner.mjs](core/hook-runner.mjs) добавлен `compileVoiceOrLongRuPromptPivot` для сжатия длинных разговорных/голосовых русских промптов в компактный английский бриф.
- **Пост-редакторный ревизор диффов (`Post-Edit Critic`)**:
  - В [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs), [core/hook-runner.mjs](core/hook-runner.mjs) и настройках (`gpuPostEditCritic`) добавлены сверхбыстрый CPU-детектор необъявленных идентификаторов (`scanAddedIdentifiersForRefBugs`) и опциональная проверка добавленных строк на локальной GPU `gemma4:12b` (`critiqueEditedDiffLocally`).
- **Щит префиксного кэша и 4-компонентный счётчик экономии токенов в пульте**:
  - В [sidecars/panel/server.mjs](sidecars/panel/server.mjs) и [sidecars/panel/ui.html](sidecars/panel/ui.html) добавлена разбивка сэкономленных токенов (`⚡ Кэш`, `🧠 RAM`, `⚙️ CPU`, `🎮 GPU`), бейдж попаданий в Implicit Cache (`Кэш: X%`) и переключатель `chk-gpuPostEditCritic`; в [core/hook-runner.mjs](core/hook-runner.mjs) добавлена нормализация `\n` в `buildCacheAlignedInjection`.

### Исправлено
- **Авто-очистка `Pitfall Ledger` при прохождении тестов**: в [core/hook-runner.mjs](core/hook-runner.mjs) (`resolveTestPitfallsFromCommand`) исправлено ложное срабатывание `TEST_OUTPUT_FAIL_RE` на зелёных строках `✔` с текстом `AssertionError` или знаком `×`, а также снятие записей об ошибках тестов, привязанных к файлам реализации.

---

## [3.19.0] — 2026-11-17

### Добавлено
- **Оптическая live-телеметрия CPU-пула и единый блок лимитов ресурсов**:
  - В [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs) добавлен межпроцессный трекер `cpu-live-activity.json` (`beginCpuLiveWork`, `endCpuLiveWork`, `recordCpuInstantWork`, `getCpuLiveActivity`) с послесвечением `2.8 с` и интеграцией в параллельную верификацию ([core/auto-verifier.mjs](core/auto-verifier.mjs)), реранкер ([core/cpu-reranker.mjs](core/cpu-reranker.mjs)) и минимизатор `ddmin` ([skills/delta-bug-minimizer/scripts/ddmin-runner.mjs](skills/delta-bug-minimizer/scripts/ddmin-runner.mjs)).
  - В [sidecars/panel/ui.html](sidecars/panel/ui.html) добавлены верхняя live-капсула `topCpuLivePill`, оптическая карточка `cpuLiveUnitCard` («Потоки CPU») с сегментной шкалой для обеих тем (`glass_teal` и `studio_titanium`), а переключатель `cpuMaxThreads` перенесён в единый блок с лимитами In-RAM и VRAM.
- **Автовыгрузка VRAM при выходе из Antigravity (`gpuUnloadOnExit`)**:
  - В [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) (`handleMcpDaemonExit`) и [sidecars/panel/server.mjs](sidecars/panel/server.mjs) (`handleSidecarExitCleanup`, `hasLiveRamDaemon`) реализована автоматическая выгрузка моделей Ollama при завершении последнего активного процесса Antigravity.
- **Сохранение свёрнутых карточек и спойлеров пульта**:
  - В [sidecars/panel/server.mjs](sidecars/panel/server.mjs) и [router-state.json](router-state.json) добавлены персистентные карты `panelCollapsedCards` и `panelOpenSpoilers` с валидацией `sanitizeBooleanIdMap`.
- **Справка `--help` / `-h` для CLI-скриптов навыков**:
  - Добавлен стандартный вывод `--help` в `run-codemod.mjs`, `run-stress-audit.mjs`, `slice-variable.mjs`, `build-showroom.mjs` и `fetch-web-refs.mjs`.

### Изменено
- **Жизненный цикл воркеров нативного Роя (`Swarm`) и `worktrees`**:
  - В [core/model-profile.mjs](core/model-profile.mjs), [core/task-progress.mjs](core/task-progress.mjs), [core/swarm-controller.mjs](core/swarm-controller.mjs) и [core/hook-runner.mjs](core/hook-runner.mjs) добавлено автораспознавание воркеров по брифу доски (`recorded on the board as #N for @name`), ролям `narrator` / `stall monitor`, системным wakeup-сообщениям доски (`isBoardWakeup`) и путям `worktrees/<parentCid>/<branch>` (`parseAntigravityWorktreePath`), корректный переход уснувших на `swarm_wait` и остановленных воркеров в `completed (100%)`, защита от `[object Object]` в `matchedFiles`, а также режимы `auto_all` / `always_ask` и авто-тиринг (`hydrogen_auto` / `argon_auto` / `carbon_auto`).
- **Адаптивные лимиты памяти до 32 ГБ и живая индексация**:
  - В [core/ram-memory-engine.mjs](core/ram-memory-engine.mjs), [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) и [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) расширен потолок In-RAM и VRAM-контекста до `32 ГБ`, добавлены дедупликация прогрева векторов `warmWorkspaceVectorsOnce`, коллбэк `onFileUpsert` и файловая блокировка с retry при атомарной записи `i8bin-v2`.
- **Аналитические модальные вопросы (`READ_ONLY_MODAL`) и защита воркеров/реранкера**:
  - В [core/tool-pruner.mjs](core/tool-pruner.mjs) добавлено распознавание аналитических вопросов без лишнего `ask_question` (`isModalAnalyticalQuestion`), в [core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs) — очистка опасных V8/CLI-флагов (`getSafeWorkerExecArgv`), а в [core/cpu-reranker.mjs](core/cpu-reranker.mjs) — проверка границ слов для коротких токенов (`<=3` символов).

---

## [3.18.0] — 2026-11-15

### Добавлено
- **Семантический векторный индекс навыков (`qwen3-embedding:0.6b` + `gemma4:12b`)**:
  - В [core/skill-crystallizer.mjs](core/skill-crystallizer.mjs), [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) и [core/tool-pruner.mjs](core/tool-pruner.mjs) реализован двухэтапный ИИ-подбор навыков `matchSkillsAi` с контрастивными якорями `__none__`, удалением жёсткого словаря `SKILL_DOMAIN_KEYWORDS` и семантической дистилляцией уроков.
- **Оптическая live-телеметрия ОЗУ и GPU**:
  - Разделены тихое дежурство в памяти и реальные вычисления (`classifyOllamaWorkRequest`, `RamMemoryEngine.liveActivity`), добавлены плавное 3-секундное послесвечение и интегрированные индикаторы экономии токенов для обеих тем оформления (`glass_teal` и `studio_titanium`).
- **Селектор локальных моделей GPU и прямой поиск моделей в чате**:
  - В пульт добавлены выпадающие списки `sel-gpuChatModel` / `sel-gpuEmbedModel` и прямая отправка диагностического запроса `model_search_prompt` (`buildAiModelSearchPrompt`) в чат без промежуточного модального окна ([core/hardware-profiler.mjs](core/hardware-profiler.mjs), [sidecars/panel/server.mjs](sidecars/panel/server.mjs), [sidecars/panel/ui.html](sidecars/panel/ui.html)).

### Изменено
- **Post-Scout ИИ-триаж и фильтрация заголовков UI**:
  - Очистка названий карточек интерфейса в `stripUiTitlesForIntentClassification`, приоритет вердикта ИИ после чтения реального кода (`XL → M`), двусторонняя проверка соответствия селектора и пред-оценка в нулевой плашке ([core/tool-pruner.mjs](core/tool-pruner.mjs), [core/hook-runner.mjs](core/hook-runner.mjs), [rules/AGENTS.md](rules/AGENTS.md)).
- **Авто-снятие исправленных сбоев тестов в `Pitfall Ledger`**:
  - Функция `resolveTestPitfallsFromCommand` и хук `PostToolUse` автоматически очищают устаревшие записи `test_failure` после успешного прогона тестов.
- **Укрепление конвейера релизов и версионирования**:
  - Закрыт риск ReDoS в `SEMVER_RE` и расширен список синхронизируемых файлов (`README.md`, `assets/banner.svg`, `SKILL.md`) в [scripts/bump-version.mjs](scripts/bump-version.mjs), добавлена автоочистка старых сборок в [scripts/pack-release.mjs](scripts/pack-release.mjs) и расширен контроль дрейфа `DRIFT_CHECK_FILES`.

---

## [3.17.0] — 2026-11-15

### Добавлено
- **Независимый верификатор и жизненный цикл `Stop`**:
  - Добавлен read-only субагент [router-verifier.md](agents/router-verifier.md) для независимой проверки правок, тестов и аудит-барьеров на этапах `L`/`XL` и внутри Роя (`Swarm`).
  - Добавлена подписка на хук `Stop` в [hooks.json](hooks.json) для гарантированной финализации прогресса задач.
- **Хук `PreInvocation` и защита от дрейфа установленного плагина**:
  - Zero-token плашка статуса `buildZeroTokenUserBadgeStep` (`user_markdown`) и проверка синхронности исходников с установленной копией `checkInstalledPluginDrift` в [core/hook-runner.mjs](core/hook-runner.mjs).
- **Сквозная система версионирования**:
  - Скрипт синхронной проверки и обновления версий [scripts/bump-version.mjs](scripts/bump-version.mjs) (`npm run version:check`, `version:patch`, `version:minor`) и модульные тесты [tests/version-sync.test.mjs](tests/version-sync.test.mjs).
- **Документация и переименование продукта**:
  - Продукт переименован в **The Tunnel** (`The Tunnel · Диспетчер моделей ИИ`) с сохранением внутреннего технического ID пакета `antigravity-model-router` для полной совместимости кэшей, MCP и настроек.
  - Создан полный [CHANGELOG.md](CHANGELOG.md), включённый в поставку релиза.

### Изменено
- **Стабильная шкала прогресса до 30 этапов**: расширен лимит шагов таймлайна до `30` в [core/task-progress.mjs](core/task-progress.mjs) и [sidecars/panel/ui.html](sidecars/panel/ui.html), устранены откаты процентов (`100% → 0% → 16%`) при передаче плана между планировщиком и исполнителем `Orchestrator (Carbon)` через `exit_plan_mode`.
- **Точность диагностики и фильтрация ложных срабатываний**: `formatCompactProcessError` и `runImpactedMicroTests` в [core/auto-verifier.mjs](core/auto-verifier.mjs) отфильтровывают успешные строки TAP/`node:test` (`✔`, `✓`, `ok N`), а `recordPitfall` в [core/pitfall-ledger.mjs](core/pitfall-ledger.mjs) игнорирует ложноположительные сводки.
- **Устойчивость к ReDoS**: устранены потенциальные ReDoS-паттерны в `extractPrimarySymbolFromSnippet` и `formatCommandStepLabel` ([core/task-progress.mjs](core/task-progress.mjs)).

---

## [3.16.0] — 2026-11-14

### Добавлено
- **Мета-скилл `skill-architect` и локальный линтер навыков**:
  - Добавлен 11-й встроенный навык [skills/skill-architect/SKILL.md](skills/skill-architect/SKILL.md) (прогрессивное раскрытие *Progressive Disclosure 2.0*, защита от *Negative Transfer*, регламент *Merge-Over-Create*).
  - Добавлен детерминированный аудитор и бенчмарк триггеров [skills/skill-architect/scripts/audit-skill.mjs](skills/skill-architect/scripts/audit-skill.mjs) (`npm run lint:skills`) — все 11 встроенных навыков доведены до оценки `100/100 (Grade A)`.
  - Обновлён движок автокристаллизации [core/skill-crystallizer.mjs](core/skill-crystallizer.mjs) (v2, *EvoSkill* дистилляция ошибок).
- **Zero-LLM конвейер веб-референсов**:
  - Добавлен скрипт [skills/ui-ux-design-system/scripts/fetch-web-refs.mjs](skills/ui-ux-design-system/scripts/fetch-web-refs.mjs) для прямого извлечения CSS/дизайн-токенов, `og:image` и карточек превью без запуска тяжёлого браузерного субагента и траты облачных токенов.

---

## [3.15.0] — 2026-11-14

### Добавлено
- **Монотонная мульти-чатовая машина прогресса**:
  - Новый модуль [core/task-progress.mjs](core/task-progress.mjs) с монотонной шкалой (`MAX_RUNNING_PERCENT = 92`), потолком `<= 35%` до начала правок кода (`hasCodeEdits`) и 3-уровневым синтезом компактных технических этапов из `exit_plan_mode` и AST/команд.
  - Иерархическая вложенность субагентов и воркеров Роя (`inspectSubagentTranscriptMeta` до `64 КБ` в [core/model-profile.mjs](core/model-profile.mjs)) с дедупликацией `cid__wsHash` и группировкой чатов по реально активным проектам (`.ag-project-group`).
- **Изоляция параллельных окон в RAM MCP**:
  - В [core/ram-memory-mcp.mjs](core/ram-memory-mcp.mjs) добавлена привязка воркспейса окна при `initialize` (`extractClientRootFromInitialize`) и разрешение относительных путей по активным проектам.
- **Точный учёт VRAM Ollama и опциональный Floating HUD**:
  - В [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs) реализована сверка `reconcileLoadedModelsVram` для корректного отображения реальной занятости VRAM мультимодальных сборок вроде `gemma4:12b`.
  - Добавлен модуль [core/floating-hud.mjs](core/floating-hud.mjs) (отключён по умолчанию флагом `floatingHudEnabled: false`).

### Изменено
- **Две выверенные темы оформления**: в [sidecars/panel/ui.html](sidecars/panel/ui.html) и [sidecars/panel/server.mjs](sidecars/panel/server.mjs) оставлены тёмная тема **«Жидкое стекло iOS»** (`glass_teal`) и доработанная светлая тема **«Персиковый фарфор»** (`studio_titanium`); удалены лишние промежуточные темы.
- **Экспертные параметры и русификация**: панель расширена с `12` до `20` контуров защиты (`22` контура + `14` аппаратных/роевых флагов = `36` ключей в `GUARDRAIL_KEYS`), переведены все 47 карточек встроенных навыков.

---

## [3.14.0] — 2026-11-14

### Добавлено
- **Универсальный полиглот-аудитор SOTA 2026 (`deep-stress-auditor`)**:
  - Полная отвязка от внутренних символов плагина и переработка в `zero-config` полиглот-движок на 7 модулей (`stack-detector`, `file-worker-tasks`, `graph-and-contracts`, `sandbox-fuzzer`, `fuzz-worker`, `native-runners`, `report-formatter`) в [skills/deep-stress-auditor/scripts/](skills/deep-stress-auditor/scripts/).
  - Двухконтурная матрица анализа `T1–T6` (JS/TS, Python, Go, Rust, C/C++, HTML, конфиги), CWE Source→Sink, ReDoS, гонки/утечки, контракты UI-API и песочный фаззинг с `ddmin`.
  - Выделен отдельный набор тестов [tests/deep-stress-auditor.test.mjs](tests/deep-stress-auditor.test.mjs).

---

## [3.13.0] — 2026-11-14

### Добавлено
- **3D-матрица триажа (`Ширина × Глубина × Риск`)**:
  - Функции `computeTask3DMatrix` и `buildAdaptive3DOptionsBlueprint` в [core/tool-pruner.mjs](core/tool-pruner.mjs) и [core/model-profile.mjs](core/model-profile.mjs) с эскалацией `Critical-Blast` для хрупких узлов и `reverseDeps >= 4`.
  - Анти-шаблонный фильтр `evaluateAskQuestionSelectorGuard` в [core/hook-runner.mjs](core/hook-runner.mjs) и поддержка непрерывного `[plan review]` оркестратора.
- **Live-обновление телеметрии**: лёгкий эндпоинт `GET /api/telemetry` и последовательный опрос каждые `2.8 с` с автопаузой при скрытой вкладке.

---

## [3.12.0] — 2026-11-14

### Добавлено
- **Конвейер релизной сборки ([scripts/pack-release.mjs](scripts/pack-release.mjs))**:
  - Компиляция автономного Windows-установщика `*-Setup.exe` (C# WinForms GUI + тихий режим `--silent` / `/S` + `--uninstall` + встроенный `.ico` и payload).
  - Генерация портативного UTF-8 `ZIP`, `SHA256SUMS.txt`, `release-manifest.json`, а также скриптов [install.bat](install.bat), [install.sh](install.sh), [Установить плагин.bat](Установить%20плагин.bat) и автогенерация `Удалить плагин.bat`.

---

## [3.11.0] — 2026-11-14

### Изменено
- **Редизайн пульта в эстетике iOS 26 Liquid Glass**:
  - Полный отказ от визуального стиля Windows 95 (`MODEL_ROUTER.EXE`, `SETUP_WIZARD.EXE`, `.win95-glass-window`).
  - Внедрены стеклянные карточки (`backdrop-filter: blur`), спекулярные контуры и парящая навигационная капсула со скользящим индикатором.
  - Удалены устаревший переключатель и ключ `workerModel` (`Flash 3.8`), выполнена автомиграция в [install.js](install.js).
  - Переход с телеметрии «одного активного чата» на инкрементальную сводную статистику экономии по всем диалогам.

---

## [3.10.0] — 2026-11-14

### Добавлено
- **Гибкий `UI/UX Preview Gate` (`uiInspirationMode`)**:
  - Выбор стратегии вдохновения (`ask | showroom | web_refs`) через пульт и [rules/AGENTS.md](rules/AGENTS.md), генератор интерактивной витрины A/B/C [skills/ui-ux-design-system/scripts/build-showroom.mjs](skills/ui-ux-design-system/scripts/build-showroom.mjs).
- **GPU Boost**:
  - Раздельное удержание эмбеддера в VRAM (`gpuEmbedKeepAlive: "90m"`), фоновый прогрев и zero-token дистилляция локальных файлов `@file:<path>` в [core/local-gpu-engine.mjs](core/local-gpu-engine.mjs).

---

## [3.9.0] — 2026-11-14

### Добавлено
- **Кросс-платформенный автопрофайлер оборудования ([core/hardware-profiler.mjs](core/hardware-profiler.mjs))**:
  - Автоматическое определение CPU (`Intel` / `AMD` / `Apple` / `ARM`), объёма ОЗУ (`1–12 ГБ` безопасного буфера), видеокарты (NVIDIA / AMD / Intel / Apple) и тарифа подписки при первом запуске и установке.
- **Укрепление безопасности и изоляции (5 фаз)**:
  - Защита CSP/Origin сайдкара и `window.sidecar.fetch`, межпроцессные файловые замки JSON ([core/safe-json.mjs](core/safe-json.mjs)), POSIX/ADS/Win32-фильтры путей ([core/security-guard.mjs](core/security-guard.mjs)), сессионная изоляция [core/circuit-breaker.mjs](core/circuit-breaker.mjs) и [core/shadow-guard.mjs](core/shadow-guard.mjs).

---

## [3.8.0] — 2026-11-14

### Добавлено
- **Многопоточный CPU-сопроцессор и Cross-Reranker**:
  - Пул `node:worker_threads` с авто-масштабированием и idle `unref()` ([core/cpu-worker-pool.mjs](core/cpu-worker-pool.mjs)).
  - Триграммный инвертированный индекс + `BM25F` и Zero-VRAM CPU Cross-Reranker (`< 15 мс`) в [core/cpu-reranker.mjs](core/cpu-reranker.mjs).
  - Параллельный запуск микро-тестов и бинарного минимизатора багов `ddmin` ([skills/delta-bug-minimizer/scripts/ddmin-runner.mjs](skills/delta-bug-minimizer/scripts/ddmin-runner.mjs)).

---

## [1.0.0 – 3.7.0] — 2026-11-04 .. 2026-11-14

### Основные вехи ранних поколений
- **v3.0 – v3.7**: Personalized PageRank (`d=0.50`) и `[Zero-Turn Gold Context]`, адаптивная байесовская маршрутизация v2 с 14-дневным полураспадом и матрицей хрупкости `fragileFiles`, In-RAM MCP сервер (`ram-memory-mcp.mjs`, до 12 ГБ), квантованный локальный GPU-поиск `i8bin-v2` (Ollama `qwen3-embedding:0.6b` + `gemma4:12b`), поддержка линейки Gemini 4 (`Hydrogen`, `Carbon`, `Argon`, `Orchestrator`) и нативного командного Роя (`core/swarm-controller.mjs`).
- **v2.0 – v2.5**: однопроходная AST-карта `RepoMap`, Function X-Ray, транзакционные патчи и теневые чекпоинты (`Shadow Guard`), `Circuit Breaker`, компакция истории и эпизодическая память ошибок (`Pitfall Ledger`).
- **v1.0 – v1.2**: первоначальный релиз плагина, базовые хуки маршрутизации и пульт `Glass 95` (`sidecars/panel`).
