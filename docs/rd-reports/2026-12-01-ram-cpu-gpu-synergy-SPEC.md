# SPEC: Максимальная синергия RAM + CPU + GPU для помощи облачной модели (`antigravity-model-router` v4.12.2+)

**Дата:** 2026-12-01  
**Базовая версия:** `v4.12.2` (после внедрения Wave A и Wave B из [2026-11-30-ram-gpu-cpu-synergy-rd.md](2026-11-30-ram-gpu-cpu-synergy-rd.md))  
**Статус утверждения:**
- **Волны 1–4:** утверждены в основной план (Этап A: Волны 1–2, Этап B: Волны 3–4).
- **Волна 5 (Opt-In MoE в Ollama):** утверждена **строго как Opt-In** (`gpuMoeOptIn: false` по умолчанию + все 6 предохранителей и обязательный pre-flight бенчмарк `tok/s`).

---

## 1. Границы, инварианты и запреты (`AGENTS.md` Non-Goals)

### 1.1. Что уже внедрено и НЕ дублируется
- **Wave A (`v4.12.0`):** единый `resolveResidentNumCtx` + `OLLAMA_CONTEXT_LENGTH`, нативный MRL `dimensions` в `/api/embed`, LRU-кэш query-векторов, P0-лизинг `/hook/pre-invocation`, `SQLite WAL` DDR5 PRAGMA + кэш `StatementSync`, frozen-prefix и `prefill/decode tok/s`.
- **Wave B (`v4.12.0`):** снят кап `8` потоков в `runCpuBatch`, Zen 4 профиль `physicalCores / SMT`, LPT-балансировка (`partitionItemsLpt`), тёплый пул воркеров демона, плоская `Int8Array`-матрица с предвычисленными `1/‖v‖` (`buildStoreFlatIndex`), политики Ollama/Sentinel (`LLAMA_ARG_FIT_TARGET`, watchdog эмбеддера, прунинг мёртвых workspace).
- **Ядро SOTA:** `SharedRamArena`, `CsrInvertedIndex`, `ACON` мемоизация, `RepairKV`, `Drain3`/`Smart Crusher`, `SBFL Ochiai`, `Bitap`, `Semantic Mutation Guard`, `LSP Bridge`, `git_bisect_auto`, `ram_batch_query`.

### 1.2. Строгие запреты (`Non-Goals`)
- Никакого 3-го GPU-реранкера (`qwen3-reranker`) поверх Ollama.
- Никакого второго локального LLM-движка рядом с Ollama (`llama-server`, `KTransformers`).
- Никакого исполнения агентских запросов через `node:vm` / `eval`.
- Никакой авто-перезаписи `CommandLine` в PowerShell через `PreToolUse.overwrite`.
- Локальные LLM (9B–12B) **никогда** не редактируют боевой код напрямую — только разведка, сжатие, критика, индексация и фоновая консолидация памяти.

---

## 2. Сводная карта волн

| Волна | Инициатива | Ресурсы | Объём | Зависимости | Статус |
| :-: | :--- | :--- | :---: | :--- | :---: |
| **1** | **One-Shot Local Scout** (закрытие «Невидимого арсенала») | RAM + CPU + LSP | **S–M** | Нет | **Этап A** |
| **2** | **Сквозной Failure Triage Packet** (при падении тестов/сборки) | CPU + RAM + GPU | **M** | Нет | **Этап A** |
| **3** | **Sleep-Time Compute** (фоновая консолидация памяти на idle-GPU) | Idle GPU + SQLite + RAM | **M–L** | Нет | **Этап B** |
| **4** | **Траекторный префетч в системной RAM** (0 МБ VRAM) | RAM + CPU | **M** | Нет | **Этап B** |
| **5** | **Opt-In Native MoE-профиль** в Ollama (6 предохранителей) | GPU + RAM | **M** | Независима | **Этап C (Opt-In)** |

---

## 3. Волна 1 — Протокол «One-Shot Local Scout»

### 3.1. Проблема и анти-хайп чек
- **Боль:** в `mcp_config.json` подключено `17` MCP-инструментов (`5 eager + 12 lazy`), но в `rules/AGENTS.md` и `skills/context-fork/SKILL.md` описаны только `6`. Семь готовых RAM/CPU/LSP-инструментов (`ram_batch_query`, `ram_graph_query`, `lsp_diagnostics`/`lsp_references`/`lsp_code_actions`, `mutation_guard_check`, `git_bisect_auto`, `ram_ccr_retrieve`, `ram_memory_recall`) почти не используются облачной моделью.
- **Аналог:** движки полностью готовы и покрыты тестами; не хватает телеграфного протокола их вызова.
- **Скрытая цена:** `+2` телеграфные строки в `rules/AGENTS.md` и компактная таблица в `skills/context-fork/SKILL.md`.
- **Контраргумент и страховка:** раздувание правил ухудшает их соблюдение. Поэтому правила в `AGENTS.md` строго телеграфные, а точечные подсказки инжектятся в `PreInvocation` только на `M/L/XL` задачах по интенту (0 шума на `S` и read-only вопросах).

### 3.2. Целевые файлы и контракты
1. `rules/AGENTS.md` (раздел `3. Cache Hygiene & Guardrails`): `+2` телеграфные строки (`One-Shot Local Scout (M+)` и `CPU/LSP Precision`).
2. `skills/context-fork/SKILL.md` (раздел `1`): компактная таблица «Триггер -> Инструмент» и минимальный пример `ram_batch_query`.
3. `core/hook-runner.mjs`: экспортируемая чистая функция `buildLocalScoutDirective({ grade, intent, prompt, ramCacheEnabled, isReadOnly })`, подключаемая в `handlePreInvocation` без мутации `SessionStart` `RepoMap`.
4. `mcp_config.json` не меняется (инструменты остаются `lazy`, чтобы не раздувать схему инструментов на каждом ходе).

---

## 4. Волна 2 — Сквозной «Failure Triage Packet» (при падении тестов и сборки)

### 4.1. Проблема и анти-хайп чек
- **Боль:** в `core/hook-runner.mjs` (`PostToolUse` для `run_command`) при падении команды `Drain3`, `gpuAutoDistillLogs` и `ObsMasking` срабатывают разрозненно и выходят через ранний `return {}`, не прикладывая срезы кода вокруг строк стектрейса; короткие падения (`<700` символов) вообще не обогащаются срезами.
- **Аналог:** `Drain3`, `SBFL Ochiai`, `ram_slice` и `gpu_distill` уже существуют, но не склеены в единый пакет.
- **Скрытая цена:** `+150–600 мс` только на упавших командах (`0 мс` на успешных).
- **Контраргумент и страховка:** таймаут `PostToolUse` ограничен `15 с`. Поэтому GPU-шаг получает жёсткий бюджет `<=2000 мс`, запускается только при сыром логе `>4096` символов и свободном VRAM (`>=5500 МБ`), не дублирует `gpuAutoDistillLogs` и мгновенно откатывается на чистый CPU+RAM пакет.

### 4.2. Целевые файлы и контракты
1. `core/obs-masker.mjs`:
   - `extractStackTraceFrames(rawText, { workspaceRoot, maxFrames = 3 })` — парсинг Node/ESM (`file:///`), Win32, Python, Go/Rust/TS стектрейсов с фильтрацией `node:internal`/`node_modules`, нормализацией путей и дедупликацией в окне `10` строк.
   - `sliceFailureFramesFromDiskFallback(frames, { workspaceRoot, radius = 8, maxTotalChars = 1600 })` — безопасный фолбэк при спящем RAM-демоне (с `checkFileSecurity({ enforceWorkspaceBoundary: true })`, лимитом файла `512 КБ` и `redactSecretsInText`).
   - `formatFailureTriagePacket({ commandLine, exitCode, maskedFault, ccrHash, slices, sbflHint, gpuSummary, maxTotalChars = 2600 })` — единая сборка `🩺 [Failure Triage Packet]`.
2. `core/ram-memory-mcp.mjs`:
   - IPC-маршрут `POST /hook/failure-slices` (`<=80 мс`): принимает `{ wsPath, frames, radius = 8, maxTotalChars = 1600 }`, проверяет `checkFileSecurity({ enforceWorkspaceBoundary: true })`, режет `±8L` из горячего `RamMemoryEngine` и чистит через `redactSecretsInText`.
3. `core/hook-runner.mjs` (`handlePostToolUse` для `run_command`):
   - При `isFailedCmd` (ошибка `payload.error`, ненулевой `exitCode` или `Command exited with code N`) собирает единый `🩺 [Failure Triage Packet]` (CPU `ObsMasking/Drain3` + `RAM /hook/failure-slices` или безопасный локальный фолбэк + опциональный `<=2000 мс` GPU-тезис при `>4096` символов) и кладёт 1 запись в `enqueuePostCommandHint`, доставляемую на следующем `PreInvocation`.
   - При успешной команде (`!isFailedCmd`) сохраняется прежний конвейер `ACON memo` + `Drain3` + `gpuAutoDistillLogs`.

---

## 5. Волна 3 — «Sleep-Time Compute»: фоновая консолидация памяти на idle-GPU (Этап B)

- **Целевые файлы:** `core/gpu/gpu-critic-chat.mjs` (`consolidateMemoryEpisodesLocally` + реэкспорт в `core/local-gpu-engine.mjs`), `core/background-sentinel.mjs` (`sentinelSleepConsolidator: true`, запуск в `startDaemonLoop` после `LocalBugBot`), `router-state.json`, `sidecars/panel/lib/panel-state-skills.mjs`, `sidecars/panel/server.mjs`.
- **Ворота запуска:** `idle >= 60 с`, `msSinceLastForegroundGpu >= 60 с`, `!isP0LeaseActive()`, `utilPct < 20%`, cooldown `>= 45 мин`, `!isEphemeralWorkspace`, `>= 3` новых эпизода/питфолла, `AbortController` для P0 Auto-Yield (`<5 мс`), единый `resolveResidentNumCtx`.
- **Grounding & Non-Destructive контракт:** каждый кандидат проверяется через `auditLocalChatAnswerGrounding` против `RamMemoryEngine` (любой несуществующий файл/символ -> отбрасывание); сырые эпизоды и `pitfall-ledger` никогда не удаляются; `max 3` инстинкта за цикл, длина `<=160` символов, стартовый `confidence: 0.55`.

---

## 6. Волна 4 — Траекторный префетч в системной RAM (Этап B, 0 МБ VRAM)

- **Целевые файлы:** `core/background-sentinel.mjs` (`resolveSpeculativeMaxEntries(ramMaxBudgetMb)`: `16/64/128/256`, байтовый потолок `12 МБ`, idle-прогрев по `git diff`), `core/ram-memory-engine.mjs` (`speculativeSkeletonCache` до `256` записей / `18 МБ`, `scheduleTrajectoryPrefetch` до `6` соседей по `1..2-hop reverseDeps + imports + queryCoChangePartners` с debounce `50 мс` и `sha1`-инвалидацией), `core/ram-memory-mcp.mjs` (триггер на `ram_slice`).
- **Суммарный лимит RAM:** жёсткий потолок `<= 30 МБ`, `0 МБ VRAM`, защита от стагнации на проектах `>1500` файлов.

---

## 7. Волна 5 — Opt-In Native MoE-профиль GPU+RAM в Ollama (Этап C, строго Opt-In)

### Шесть обязательных предохранителей
1. **`gpuMoeOptIn: false` по умолчанию:** никогда не включается и не скачивается автоматически.
2. **100% нативная Ollama (`LLAMA_ARG_FIT`):** 0 вторых движков (`AGENTS.md` Non-Goals).
3. **Аппаратный ценз:** `gpuMaxVramMb >= 14336` + `freeRamMb >= 24000` + `freeDiskGb >= 20`.
4. **Контроль пары эмбеддера:** на 16 ГБ VRAM рекомендация пары `qwen3-embedding:0.6b` (~0.7 ГБ) под `gemma4:26b` / `qwen3.5:35b-a3b`; при `qwen3-embedding:4b` — явное предупреждение о спилле в RAM.
5. **Pre-Flight Live Benchmark (`tok/s` Gate):** при `decodeTokPerSec < 25` или `prefillTokPerSec < 120` или таймауте — автоматический откат на плотную пару.
6. **Полная изоляция:** `optInOnly: true` в `core/gpu/gpu-model-catalog.mjs` скрывает MoE из автоподбора при `gpuMoeOptIn !== true`; Волны 1–4 полностью независимы от Волны 5.

---

## 8. Финальный чек-лист после каждого этапа
- Таргетные + затронутые автотесты (`node --test ...`).
- Синхронизация плагина: `node install.js`.
- Локальный точечный `git commit` только по изменённым файлам (без `git push` и смены версии).
- Предупреждение о перезапуске Google Antigravity при правках `core/*.mjs` / MCP-демона.
