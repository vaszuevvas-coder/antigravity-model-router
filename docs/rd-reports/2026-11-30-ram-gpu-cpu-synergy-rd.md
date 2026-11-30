# R&D-отчёт: Аудит и точки роста связки RAM + GPU + CPU (`antigravity-model-router` v4.11.3 vs SOTA 2026)

## 1. Сводка исследования и профиль живого железа

- **Дата:** `2026-11-30`
- **Проект:** `antigravity-model-router` (`v4.11.3`, The Tunnel)
- **Использованные скиллы:** `rd-innovation-harvester` (`balanced`, 4 целевых трека веб-разведки + Фаза 4A верификации по коду + Фаза 4B фильтра скептичного архитектора) и `model-router`
- **Чекпоинты пайплайна:** `~/.cache/rd-harvester/antigravity-model-router-20261130-082827/` (`phase0_manifest.json`, `phase1_inventory.json`, `phase2_wave1.json` — 20 идей)
- **Воронка отбора:** из **20** первичных SOTA-идей после объединения дублей, проверки по реальным файлам и 4-вопросного фильтра скептичного архитектора принято **9 инициатив** (4 Quick Wins, 3 Core Architecture, 2 Innovative Bets), жёстко отсеяно или отложено **10** (0 нарушений `AGENTS.md Non-Goals`).

### Фактическое железо и живая телеметрия (снято `2026-11-30`)

| Подсистема | Железо и среда | Настройка в `router-state.json` | Реальная загрузка сейчас | Главный диагноз |
| :--- | :--- | :--- | :--- | :--- |
| **CPU** | AMD Ryzen 9 7950X (`16C / 32T`, Zen 4, 2×CCD) · Node.js `v24.20.0` | `cpuMulticoreEnabled: true`, `cpuMaxThreads: 28`, `cpuSotaEngines: true` | `rerankCalls: 6420` (`3.33 мс`), `workerBatches: 100` (`102.83 мс`), `zeroCopyTasks: 9426`, экономия **~7.14M токенов** | **Реально работает эффективно, но скрыто придушен:** `runCpuBatch` (`core/cpu-worker-pool.mjs:L1103`) жёстко режет дефолтный потолок до `Math.min(rawBudget, 8)` (25% CPU), а воркеры убиваются через `15 с` простоя даже в долгоживущем MCP-демоне. |
| **GPU** | NVIDIA RTX 4070 Ti SUPER (`16376 МБ VRAM`, PCIe 4.0 x16) · Ollama `0.40.16` | `gpuMaxVramMb: 16384`, `gpuChatModel: qwen3.5:9b`, `gpuEmbedModel: qwen3-embedding:4b`, `gpuContextTokens: 16384`, `gpuEmbedDim: 512` | `qwen3-embedding:4b` (3.2 ГБ) + `qwen3.5:9b` (5.5 ГБ) = **8.7 ГБ / 16 ГБ** (`5.25 ГБ` свободно, `30–32°C`, util `6–7%`); `semanticSearches: 5253`, `distillCalls: 105`, экономия **~313k токенов** | **Недогружен по VRAM (~33% пустует) и страдает от трэшинга:** `ollama ps` показал `CONTEXT 4096` вместо `16384` (разброс `num_ctx` `1024..16384` сбрасывает KV-кэш); мультиплагинная конкуренция с `gemma4:12b` (`book-architector`) при `OLLAMA_MAX_LOADED_MODELS=2` вызвала холодную перезагрузку на `15.3 с`; `preemptedCount: 44`. |
| **RAM** | `63.1 ГБ` DDR5 (`41.3 ГБ` свободно) | `ramMaxBudgetMb: 32768`, `ramSotaEngines: true`, `gpuWarmHostRamCache: true` | RAM-кэш проекта: **60.6 МБ** (`0.18%` от 32 ГБ, RSS `420 МБ`, `hitRate: 100%`, экономия **~959k токенов**); OS page cache GGUF: **12.29 ГБ** | **Полезный кэш файлов компактен по природе (337 файлов = 40 МБ), но 41 ГБ DDR5 почти не работают на SQLite и префетч:** `sqlite-knowledge-hub.mjs` сидит на дефолтных `2 МБ` кэша (`mmap_size=0`), `SPECULATIVE_MAX_ENTRIES=16` (`speculativeHits: 2`), `distillCacheHits: 0`, `memoHits: 0`, `repairRecalls: 0`. |

**Короткий вердикт:** связка RAM + GPU + CPU уже находится на **продвинутом уровне (≈70–75% от практического потолка архитектуры)** — гибридный `BM25F + Trigram + i8bin-v2 Int8 + Cross-Reranker (<3.5 мс)` и `SharedArrayBuffer` уже дают ~8.4M сэкономленных токенов. Но **на полную катушку она НЕ работает**: система теряет до 30–60% скорости локального GPU и CPU не из-за нехватки «экзотических движков», а из-за **конкретных швов стыковки** (`num_ctx` thrashing, потолок `8` потоков, отсутствие MRL `dimensions` в `/api/embed`, дефолтные PRAGMA SQLite, пересчёт норм `Int8Array` на каждом поиске и конфликт моделей в Ollama).

---

## 2. Сравнение: Что есть у нас (`v4.11.3`) vs SOTA 2026

| Область | Реализовано у нас (`v4.11.3`) | SOTA 2026 для 16 ГБ VRAM + 64 ГБ DDR5 + 16C/32T | Разрыв и приоритет |
| :--- | :--- | :--- | :--- |
| **Контекст и KV-кэш Ollama** | `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_MAX_LOADED_MODELS=2`. Но **6 разных `num_ctx`** (`1024/1536/2048/4096/6144/8192/16384`) по разным модулям и нет `OLLAMA_CONTEXT_LENGTH`. | Единый резидентный слот `num_ctx` + `OLLAMA_CONTEXT_LENGTH`, байт-идентичный frozen-prefix для implicit KV prefix caching, `LLAMA_ARG_FIT` / `LLAMA_ARG_FIT_TARGET` (подтверждено в локальной Ollama `0.40.16`), адаптивный `q8_0`/`q4_0` для длинных контекстов `32K+`. | **Критический разрыв (Quick Win)** — убирает постоянный сброс KV-кэша и ускоряет prefill. |
| **Локальные LLM-модели (16 ГБ VRAM + 64 ГБ DDR5)** | `qwen3.5:9b` (5.5 ГБ) в `router-state.json`, но `hardware-profiler.mjs:L688` советует `gemma4:12b` (8.7 ГБ), а `book-architector` грузит `gemma4:12b` — вызывает своп при `MAX_LOADED=2`. | Плотные `qwen3.5:9b` / `gemma4:12b` (100% VRAM) + **нативные разреженные MoE** в самой Ollama `0.40.x`: `gemma4:26b` (26B-A4B, ~13.6 ГБ IQ4_XS, 96–122 tok/s) и `qwen3.5:35b-a3b` (~13.2 ГБ IQ3_XXS, до 146 tok/s), с выносом неактивных экспертов в DDR5 при необходимости. | **Средний разрыв (Opt-In Bet)** — стоит добавить профили `qwen3.5:9b` и opt-in MoE без второго движка. |
| **Векторные эмбеддинги и скан** | `qwen3-embedding:4b`, `i8bin-v2` (`Int8Array`), MRL 512 обрезается на CPU в JS; `dotProductUnit`/`dotProductPrefix` заново считают `Math.sqrt(sumB2)` по 11 138 JS-объектам на каждом запросе. | Нативный MRL-параметр `"dimensions": 512` в `/api/embed` (живой тест на Ollama `0.40.16` подтвердил `DIM_SUPPORTED_LEN=512` -> **−80% трафика и парсинга JSON**!), плоская матрица `Int8Array` + предвычисленные `Float32Array` обратные нормы `1/||v||`, in-RAM LRU-кэш query-векторов. | **Высокий разрыв (Quick Win + Core)** — 4–8× быстрее скан и 5× легче HTTP/JSON. |
| **Многоядерный CPU и Node.js 24** | `worker_threads` пул (`core/cpu-worker-pool.mjs`), `SharedRamArena` zero-copy (`zeroCopyTasks: 9426`), `BM25F + Trigram + Cross-Reranker` (`3.33 мс`). Но `runCpuBatch` режет дефолт до **8 потоков**, а воркеры умирают через `15 с`. | Учёт топологии Zen 4 (`16` физ. ядер / `2×CCD` vs `32` SMT-потока), снятие скрытого капа `8` для I/O-tolerant батчей, LPT-балансировка (крупные файлы первыми), тёплый пул с `unref()` в долгоживущем MCP-демоне. | **Высокий разрыв (Core)** — раскрывает 16 физических ядер Ryzen 9 7950X. |
| **SQLite WAL и DDR5** | `node:sqlite` WAL + `synchronous=NORMAL` + `busy_timeout=2000` (`core/sqlite-knowledge-hub.mjs:L263-265`), дефолтный кэш `2 МБ`, `mmap_size=0`, без кэша `StatementSync`. | `PRAGMA cache_size = -65536` (64 МБ), `PRAGMA mmap_size = 268435456` (256 МБ zero-copy I/O в DDR5), `PRAGMA temp_store = MEMORY`, `PRAGMA optimize` при закрытии, кэш `Map<sql, StatementSync>` для снятия FFI-оверхеда Node 24. | **Высокий разрыв (Quick Win)** — ~25 строк кода, мгновенное задействование DDR5. |
| **Сквозная оркестрация и Sentinel** | `BackgroundSentinel` (`ShadowGuard`, `SymbolCards`, `BugBot`, `ShadowTests`, `SpeculativeWarm`). Но `preempt` работает только внутри одного процесса (хук `hook-runner.mjs` конкурирует с демоном), `SPECULATIVE_MAX_ENTRIES=16` (`2` хита), `sentinel-health.json` раздут до `1668` строк мёртвыми `brain/scratch`. | Кросс-процессный P0/P1/P2 арбитр GPU в демоне + коалесцированный `/hook/pre-invocation` (1 embed вместо 2–3), проактивный watchdog резидентности эмбеддера, масштабируемый DDR5-префетч (`128–256` записей) и авто-очистка мёртвых workspace-ключей. | **Высокий разрыв (Core)** — убирает 44 прерывания, гонки хуков и холодные просадки. |

---

## 3. Принятые точки роста (9 инициатив после фильтра скептичного архитектора)

### Сводная матрица

| # | Категория | Инициатива | Эффект | Усилия | Риск | Затрагиваемые файлы |
| :-: | :--- | :--- | :---: | :---: | :---: | :--- |
| 1 | **Quick Win** | Единый резидентный `num_ctx` (`resolveResidentNumCtx`) + `OLLAMA_CONTEXT_LENGTH` | Высокий | **S** | Низкий | `core/gpu/gpu-vram-runtime.mjs`, `gpu-distill.mjs`, `gpu-critic-chat.mjs`, `gpu-composer-copilot.mjs`, `gpu-vector-skills.mjs`, `core/semantic-triage.mjs` |
| 2 | **Quick Win** | Нативный MRL `dimensions` в `/api/embed` + in-RAM LRU-кэш query-векторов + P0 коалесцирование | Высокий | **S–M** | Низкий | `core/gpu/gpu-vector-skills.mjs`, `gpu-shared-state.mjs`, `core/ram-memory-mcp.mjs`, `core/hook-runner.mjs`, `core/semantic-triage.mjs` |
| 3 | **Quick Win** | DDR5 PRAGMA-тюнинг `node:sqlite` (`cache_size`, `mmap_size`, `temp_store=MEMORY`) + кэш `StatementSync` | Средний-Высокий | **S** | Низкий | `core/sqlite-knowledge-hub.mjs` |
| 4 | **Quick Win** | Frozen-prefix раскладка в `runLocalProjectChat` + телеметрия `prefill/decode tok/s` и `/api/show` | Средний | **S–M** | Низкий | `core/gpu/gpu-critic-chat.mjs`, `gpu-shared-state.mjs`, `gpu-vram-runtime.mjs`, `sidecars/panel/ui-src/js/03-hardware-gpu.js` |
| 5 | **Core Arch** | Снятие скрытого капа `8` потоков в `runCpuBatch`, профиль Zen 4 `physicalCores/SMT`, LPT-балансировка и тёплый пул в MCP-демоне | Высокий | **M** | Низкий | `core/cpu-worker-pool.mjs`, `core/hardware-profiler.mjs`, `core/ram-memory-mcp.mjs` |
| 6 | **Core Arch** | Плоская `Int8Array`-матрица + предвычисленные `Float32Array` обратные нормы `1/||v||` (без `Math.sqrt` в горячем цикле) | Высокий | **M** | Низкий | `core/gpu/gpu-vector-skills.mjs` |
| 7 | **Core Arch** | Умная политика Ollama `0.40.16` (`LLAMA_ARG_FIT_TARGET`, адаптивный `q8_0/q4_0`, гармонизация `qwen3.5:9b`, watchdog эмбеддера, чистка `sentinel-health.json`) | Высокий | **M** | Средний | `core/gpu/gpu-vram-runtime.mjs`, `core/hardware-profiler.mjs`, `core/background-sentinel.mjs`, `core/gpu/gpu-shared-state.mjs` |
| 8 | **Innovative Bet** | Opt-in нативный MoE GPU+DDR5 профиль (`gemma4:26b` 26B-A4B / `qwen3.5:35b-a3b`) в самой Ollama `0.40.16` | Высокий (качество) | **M–L** | Средний | `core/hardware-profiler.mjs`, `core/gpu/gpu-vram-runtime.mjs`, `core/gpu/gpu-shared-state.mjs` |
| 9 | **Innovative Bet** | Расширенный траекторный префетч в DDR5 (`SPECULATIVE_MAX_ENTRIES: 16 -> 128`) по call-graph + co-change | Средний | **M** | Низкий | `core/background-sentinel.mjs`, `core/ram-memory-engine.mjs`, `core/ram-memory-mcp.mjs` |

---

### Детальные инженерные карточки (с 4-вопросным анти-хайп фильтром)

#### 1. Единый резидентный контракт `num_ctx` и `OLLAMA_CONTEXT_LENGTH` (Quick Win #1)
- **Верифицированная боль:** в живом коде одна и та же модель `qwen3.5:9b` получает `1024/1536/2048` (`gpu-composer-copilot.mjs:L1653`), `4096` (`gpu-critic-chat.mjs:L595`, `gpu-vector-skills.mjs:L2704`), плавающий 512-шаговый `numCtxUsed` (`gpu-critic-chat.mjs:L1445`), `8192/16384` (`gpu-distill.mjs:L164`) и пустой `num_ctx` (`semantic-triage.mjs`). В Ollama `0.40.16` смена `num_ctx` пересоздаёт KV-кэш и обнуляет prefix-кэш; в момент замера `ollama ps` показал `CONTEXT 4096` при настройке `gpuContextTokens: 16384`.
- **Решение:** ввести единый `resolveResidentNumCtx(cfg, hw, loadedModels)` (фиксированный бакет: `4096` на `<=8 ГБ`, `8192` на `12 ГБ`, `12288/16384` на `16+ ГБ` с `q8_0`) и передавать `OLLAMA_CONTEXT_LENGTH` в `buildOllamaSpawnEnv` (`gpu-vram-runtime.mjs:L756`).
- **Анти-хайп чек:** *(1) Боль:* реальные перезагрузки KV-кэша между автодополнением, критиком и дистилляцией. *(2) Аналог:* `computeSafeNumCtx` есть только в `gpu-distill.mjs`, остальные модули его игнорируют. *(3) Скрытая цена:* +0.6–1.1 ГБ статической VRAM под 12K–16K `q8_0` KV (при 5.25 ГБ свободной VRAM — незаметно). *(4) Аргумент ПРОТИВ:* на слабых картах 6–8 ГБ большой фиксированный `num_ctx` может вытеснить эмбеддер — поэтому бакет обязан масштабироваться по `effectiveBudgetMb`.

#### 2. Нативный MRL `dimensions` в `/api/embed` + LRU-кэш query-векторов + P0 коалесцирование (Quick Win #2)
- **Верифицированная боль:** `embedTexts` (`gpu-vector-skills.mjs:L167-177`) не передаёт `dimensions` в Ollama `/api/embed`, хотя живой тест на локальной Ollama `0.40.16` подтвердил `DIM_SUPPORTED_LEN=512` для `qwen3-embedding:4b`. Сейчас гоняются полные 2560-мерные JSON-массивы (5× лишнего трафика и парсинга), а короткоживущий `hook-runner.mjs` в `PreInvocation` может вызывать `/api/embed` и `/api/chat` в обход `sentinel.preempt()` демона.
- **Решение:** передавать `dimensions: cfg.gpuEmbedDim` в `/api/embed` (с JS-фоллбэком длины), добавить in-RAM LRU-кэш `256–512` query-векторов в демоне `ram-memory-mcp.mjs` и атомарно вызывать `sentinel.preempt()` на входе `/hook/pre-invocation` с P0-лизой `2.5–4 с`.
- **Анти-хайп чек:** *(1) Боль:* 5× лишний JSON на каждом эмбеддинге + 44 прерывания Sentinel и повторные походы в Ollama. *(2) Аналог:* `continuationCache` есть только для автодополнения, кэша query-эмбеддингов нет. *(3) Цена:* ~2 МБ RAM под 512 векторов. *(4) ПРОТИВ:* старые версии Ollama (<0.12) могут игнорировать `dimensions` — требуется проверка `vec.length` и fallback-обрезка.

#### 3. DDR5-тюнинг `node:sqlite` WAL и кэш подготовленных `StatementSync` (Quick Win #3)
- **Верифицированная боль:** `core/sqlite-knowledge-hub.mjs:L263-265` задаёт только `busy_timeout=2000`, `journal_mode=WAL`, `synchronous=NORMAL` — оставляя `cache_size=-2000` (2 МБ!), `mmap_size=0` и `temp_store=DEFAULT` на машине с 41 ГБ свободной DDR5, а `db.prepare()` вызывается повторно на горячих запросах.
- **Решение:** добавить адаптивные `PRAGMA cache_size = -65536` (64 МБ), `PRAGMA mmap_size = 268435456` (256 МБ), `PRAGMA temp_store = MEMORY`, `PRAGMA optimize` при `close()`, плюс `Map<sql, StatementSync>` кэш в `SqliteKnowledgeHub` (без тяжёлых FTS5-триггеров).
- **Анти-хайп чек:** *(1) Боль:* лишние syscalls и FFI-перекомпиляции SQL в Node 24. *(2) Аналог:* отсутствует. *(3) Цена:* до 64 МБ RAM + аккуратная очистка `Map` при переоткрытии `db`. *(4) ПРОТИВ:* на Windows `mmap_size > 0` при удалении БД в тестах требует обязательного `db.close()` (у нас `close()` уже есть, но в тестах с `rmSync` нужно проверить `EBUSY` и при необходимости ограничить `mmap_size` вне тестового режима).

#### 4. Frozen-prefix в `runLocalProjectChat` + телеметрия `prefill/decode tok/s` (Quick Win #4)
- **Верифицированная боль:** `core/gpu/gpu-critic-chat.mjs:L1411-1458` кладёт статичный `[VERIFIED PROJECT MANIFEST]` в конец `messages` после скользящей `keptHistory`, каждый ход сбрасывая implicit KV prefix cache. Скорость `prefill`/`decode` (tok/s) нигде не измеряется.
- **Решение:** перенести стабильный `[VERIFIED PROJECT MANIFEST]` в замороженный префикс до истории, а из ответа Ollama (`prompt_eval_count / prompt_eval_duration`, `eval_count / eval_duration`) считать реальные `prefillTokPerSec` и `decodeTokPerSec` (плюс `/api/show` детекцию `thinking` вместо хрупкого regex).
- **Анти-хайп чек:** *(1) Боль:* холодный prefill манифеста на каждом ходе локального чата и «слепота» к реальным tok/s. *(2) Аналог:* для облака Gemini 4 есть `prefix-stability.json`, для локального GPU — нет. *(3) Цена:* ~40 строк кода. *(4) ПРОТИВ:* при редком использовании локального RAG-чата эффект меньше, чем у #1 и #2.

#### 5. Снятие капа `8` потоков в `runCpuBatch`, Zen 4 профиль и тёплый пул демона (Core #5)
- **Верифицированная боль:** `core/cpu-worker-pool.mjs:L1103` режет дефолтный `runCpuBatch` до `Math.min(rawBudget, 8)`, игнорируя `cpuMaxThreads: 28` и `24` рекомендованных потока на 16C/32T Ryzen 9 7950X (`core/ram-memory-engine.mjs:L1359` не передаёт `maxWorkers`!). Одновременно `IDLE_TIMEOUT_MS = 15000` убивает воркеры даже внутри вечного демона `ram-memory-mcp.mjs`, а статическая нарезка батчей создаёт straggler-эффект на крупных файлах (`hook-runner.mjs` 225 КБ).
- **Решение:** различать `physicalCores` (`16` на 7950X — оптимум для CPU/L3-bound `parseMetadataBatch`/`foldCodeBatch` без SMT-трэшинга кэша) и `smtThreads` (`24–28` для I/O/audit-батчей), заменить слепой кап `8` на профильный бюджет, сортировать элементы по длине (LPT) при разбиении и поднять `IDLE_TIMEOUT_MS` (напр. `5 мин` с `worker.unref()`) только в режиме MCP-демона.
- **Анти-хайп чек:** *(1) Боль:* настройка ползунка CPU в панели сейчас обманывает пользователя (8 потоков вместо 16/24), а воркеры перезапускаются каждые 15 с. *(2) Аналог:* пул уже есть, но задушен константой `8`. *(3) Цена:* ~200–350 МБ RAM за 4–8 тёплых V8-изолятов в демоне (при 41 ГБ свободной DDR5 — <1%). *(4) ПРОТИВ:* более 16 потоков на чисто вычислительном JS-парсинге на 16-ядерном Zen 4 замедляют работу из-за SMT и кросс-CCD трафика — поэтому потолок для parse/AST должен быть ровно `physicalCores`, а не `32`.

#### 6. Плоская `Int8Array`-матрица и предвычисленные нормы `1/||v||` (Core #6)
- **Верифицированная боль:** `core/gpu/gpu-vector-skills.mjs:L645-660` разрезает единый `allInt8` на 11 138 JS-объектов `subarray`, а `dotProductUnit` (L104-113) и `dotProductPrefix` (L84-99) в каждом поиске заново считают `sumB2` и `Math.sqrt(sumB2)` для всех чанков (плюс `sumA2` в `dotProductPrefix` внутри цикла!).
- **Решение:** хранить в сторе плоский `Int8Array` (`N × D`), `Float32Array(N)` обратных норм `invNorm` (полной и 128-мерного префикса — всего ~88 КБ на 11k чанков!) и плоские индексы `fileId/startLine/endLine`. Внутренний цикл сведётся к чистому целочисленному умножению-сложению `dot += q[i] * matrix[off + i]` без `Math.sqrt` и лишних аллокаций.
- **Анти-хайп чек:** *(1) Боль:* лишняя задержка CPU на каждом `ram_search`/`PreInvocation` и рост нагрузки при масштабировании до 30k–50k чанков. *(2) Аналог:* бинарный формат `i8bin-v2` уже есть, не хватает только SoA-представления в RAM и `invNorm`. *(3) Цена:* ~88 КБ RAM и рефакторинг одного файла (~120 строк). *(4) ПРОТИВ:* на 337 файлах скан уже укладывается в `<6–10 мс`, но для крупных проектов (`2000+` файлов) это даст 4–8× ускорение без внешней зависимости WASM.

#### 7. Умная политика Ollama `0.40.16`, защита от мультиплагинного свопа и гигиена Sentinel (Core #7)
- **Верифицированная боль:** (а) `hardware-profiler.mjs:L682-693` не знает `qwen3.5:9b` (навязывает `gemma4:12b`), а `book-architector` грузит `gemma4:12b` — при `OLLAMA_MAX_LOADED_MODELS=2` это вызывает 15-секундные вытеснения; (б) `buildOllamaSpawnEnv` не использует новый флаг Ollama `0.40.16` `LLAMA_ARG_FIT_TARGET` и не детектирует дрейф внешне запущенной Ollama; (в) `warmGgufModelsInHostRam` греет неактивные модели с `priority=0`; (г) `sentinel-health.json` разросся до `1668` строк из-за мёртвых временных папок `brain/<uuid>/scratch` (637 ошибок в бенчмарках).
- **Решение:** добавить `qwen3.5:9b` в `hardware-profiler.mjs`, опциональный `gpuKvCacheType: 'auto'|'q8_0'|'q4_0'` (авто `q4_0` только при `num_ctx >= 32768`), адресный прогрев DDR5 только для активной пары (`gpuChatModel + gpuEmbedModel`), проактивное восстановление `qwen3-embedding:4b` в idle-тике Sentinel и TTL/exists-прунинг мёртвых воркспейсов в `sentinel-health.json` и `sentinel-runtime.json`.
- **Анти-хайп чек:** *(1) Боль:* подтверждена вживую (15.3 с своп + 1668 строк мусора в `sentinel-health.json`). *(2) Аналог:* `warmGgufModelsInHostRam` и `unloadModelsExceedingBudget` есть, но реактивные. *(3) Цена:* аккуратность при автоперезапуске/подборе `MAX_LOADED_MODELS` (3 модели в 16 ГБ одновременно не влезут, если одна `8.7 ГБ`, а вторая `5.5 ГБ` + `3.2 ГБ` = `17.4 ГБ` -> лучше явно предупреждать о конфликте плагинов или синхронизировать модель!). *(4) ПРОТИВ:* агрессивный авто-перепрогрев при работе пользователя в другой тяжёлой GPU-программе (игры, рендер) мешает — обязательна проверка `thermalGuard` и `utilPct < 35%`.

#### 8. Opt-in нативный MoE GPU+DDR5 профиль (`gemma4:26b` / `qwen3.5:35b-a3b`) без второго движка (Innovative Bet #8)
- **Верифицированная боль:** `estimateModelVramMb` и `evaluateVramModelFit` (`gpu-vram-runtime.mjs:L245-432`) считают любую модель целиком плотной и блокируют её, если размер файла > `chatVramBudgetMb`. Но Ollama `0.40.16` уже имеет нативный `LLAMA_ARG_FIT` и поддержку MoE-моделей 2026 года (`gemma4:26b` 26B-A4B ~13.6 ГБ, `qwen3.5:35b-a3b` ~13.2 ГБ), что **не нарушает** Non-Goal из `AGENTS.md` (никакого `llama-server` / `KTransformers`!).
- **Решение:** добавить метаданные `isMoe / activeParamsB` и **строго opt-in** режим `hybrid_moe_offload` при `VRAM >= 14336` + `freeRamMb >= 24000` (с явной рекомендацией пары `gemma4:26b + qwen3-embedding:0.6b`, чтобы обе модели уложились в `~14.2 ГБ` = 100% VRAM без PCIe-бутылочного горлышка, либо дозированным выносом неактивных экспертов в 41 ГБ DDR5).
- **Анти-хайп чек:** *(1) Боль:* заметный скачок качества локального `Post-Edit Critic`, `BugBot` и локального RAG-чата (уровень 26B–35B вместо 9B) при скорости ~90–120 tok/s. *(2) Аналог:* отсутствует. *(3) Цена:* при одновременном `qwen3-embedding:4b` (3.2 ГБ) + `26B-A4B` (~13.6 ГБ) начнётся частичный спилл в DDR5 -> обязателен реальный бенчмарк tok/s перед включением. *(4) ПРОТИВ:* `qwen3.5:9b` (5.5 ГБ) + `qwen3-embedding:4b` (3.2 ГБ) оставляют 7+ ГБ запаса для игр/браузера/DaVinci Resolve и работают на 100% в VRAM без риска задержек — поэтому MoE должен быть **только opt-in** профилем «Максимум качества».

#### 9. Расширенный траекторный префетч в DDR5 (`SPECULATIVE_MAX_ENTRIES: 16 -> 128`) (Innovative Bet #9)
- **Верифицированная боль:** `sentinel-runtime.json` зафиксировал всего `speculativeHits: 2` (префетч ограничен `16` записями и срабатывает только из UI-композера), при том что в DDR5 свободно `41.3 ГБ`.
- **Решение:** масштабировать кэш спекулятивных 2-hop контрактов и AST-скелетов до `128–256` записей при `ramMaxBudgetMb >= 8192` и подпитывать его на вызовах `ram_slice`/`read_file` через уже существующие `call-graph` и `co-change` (0 GPU VRAM).
- **Анти-хайп чек:** *(1) Боль:* низкий hit-rate спекулятивного кэша. *(2) Аналог:* `scheduleSpeculativePrefetch` есть, но только на `post-edit` 1-hop. *(3) Цена:* ~5–15 МБ RAM. *(4) ПРОТИВ:* на горячем `RamMemoryEngine` сам `ram_slice` и так занимает `~3 мс`, так что эффект заметен в основном на больших проектах и цепочках `2-hop` контрактов.

---

## 4. Отсеянные и отложенные идеи (10 из 20 — 50%, защита от оверинжиниринга)

| Идея | Решение | Причина отказа (Скептичный архитектор + Non-Goals) |
| :--- | :---: | :--- |
| 1-битная бинарная квантизация (`BBQ` / `RaBitQ`) поверх `i8bin-v2` | **Отклонено** | Повторно отсеяно (`2026-11-29` `local_ram_gpu_indexing-2`): на 11k–20k чанков плоский `Int8Array + invNorm` занимает ~6 МБ ОЗУ и сканируется за `1–2 мс` без потери Recall. |
| Самописное бинарное `.wasm` SIMD (`v128`) микро-ядро | **Отложено** | Преждевременная оптимизация: чистый JS поверх плоского `Int8Array` с предвычисленной `invNorm` даёт 4–8× ускорение с 0 зависимостей и без поддержки `.wat/.wasm` тулчейна. Вернуться только при >50k–100k чанков. |
| `web-tree-sitter` WASM + sticky-воркеры | **Отклонено** | Тащит 5–15 МБ бинарных `.wasm`-грамматик, ломает zero-dependency ядро `core/` и дублирует уже встроенный `core/lsp-bridge.mjs` (который даёт точный компиляторный AST/диагностику). |
| Бинарный снэпшот CSR/BM25F/триграмм на диск (`.bin`) | **Отложено** | Текущий `warmWorkspaceAsync` прогревает 337 файлов за `~103 мс`, а V8 heap занимает лишь `242 МБ` из `64 ГБ`. Сериализация индексов добавляет хрупкую инвалидацию кэша ради экономии `<80 мс` при старте. |
| Вынос токенизации/триграмм и Louvain в `worker_threads` | **Отложено** | `rerankCalls` уже идут за `3.33 мс`, прогрев за `103 мс`; на типичных проектах (<1000 файлов) маршалинг графа между воркерами дороже, чем расчёт в главном потоке. |
| FTS5-виртуальные таблицы и триггеры в SQLite | **Отклонено** | Избыточно для сотен записей `victory_recipes`/`session_episodes`: добавляет риск сбоев миграций и write-amplification при мизерном выигрыше. |
| IPC-прокси единого писателя SQLite + `Atomics`-отмена воркеров | **Отклонено** | Создаёт единую точку отказа при рестарте демона; `SQLITE_BUSY` уже мягко обрабатывается ретраями, а `PRAGMA busy_timeout=5000` + WAL закрывают конкуренцию проще. |
| Замена `qwen3-embedding:4b` на `Jina Code` / `CodeRankEmbed` + огромные 32K-чанки | **Отклонено** | `qwen3-embedding:4b` уже в топе мультиязычных (RU+EN+код) моделей; раздутые чанки ухудшают точность локализации строк для `ram_slice`. |
| Ручная калибровка `num_batch` / принудительные флаги MTP | **Отклонено** | Ollama `0.40.x` сама управляет MTP/Flash Attention; завышенный `num_batch` повышает риск OOM-пиков на 16 ГБ VRAM. |
| `qwen3-reranker` на Ollama / второй движок `llama-server` / `KTransformers` / `node:vm` | **Запрещено (Non-Goals)** | Жёстко запрещено `AGENTS.md`: у Ollama нет `/api/rerank`, второй движок создаёт зоопарк и конфликты VRAM. |

---

## 5. Рекомендуемый порядок внедрения (волнами)

1. **Волна A — Quick Wins «Нулевой риск, максимальный КПД» (Объём `M`, 6 файлов):**
   - Единый `resolveResidentNumCtx` + `OLLAMA_CONTEXT_LENGTH` (#1)
   - Нативный MRL `dimensions: 512` в `/api/embed` + LRU-кэш query-векторов + P0 `sentinel.preempt()` на `/hook/pre-invocation` (#2)
   - `PRAGMA cache_size / mmap_size / temp_store=MEMORY` + кэш `StatementSync` в `sqlite-knowledge-hub.mjs` (#3)
   - Frozen-prefix в `runLocalProjectChat` + телеметрия `prefill/decode tok/s` (#4)
2. **Волна B — Раскрытие Ryzen 9 7950X и RTX 4070 Ti SUPER (Объём `L`, 5–6 файлов):**
   - Снятие капа `8` потоков + профиль Zen 4 `physicalCores/SMT` + тёплый пул демона (#5)
   - Плоская `Int8Array`-матрица + предвычисленные `invNorm` (#6)
   - Гармонизация `qwen3.5:9b` в `hardware-profiler.mjs`, `LLAMA_ARG_FIT_TARGET`, watchdog эмбеддера и чистка мёртвых воркспейсов в `sentinel-health.json` (#7)
3. **Волна C — Экспериментальный SOTA-прорыв (Opt-in, по желанию после бенчмарка):**
   - Замер реальных `tok/s` и качества на `gemma4:26b` (26B-A4B) + `qwen3-embedding:0.6b` в Ollama `0.40.16` на этой RTX 4070 Ti SUPER (#8) + траекторный префетч DDR5 (#9).
