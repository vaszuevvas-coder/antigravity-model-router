# R&D-отчёт: Инновации и улучшения для antigravity-model-router (2026-11-29)

## 1. Сводка прогона

- **Проект:** `antigravity-model-router` (`v4.11.3`, The Tunnel)
- **Дата прогона:** `2026-11-29`
- **Профиль:** `deep` (5 направлений, 2 волны веб-поиска, проверка по кодовой базе + двойной фильтр скептичного архитектора)
- **Фокус:** полный архитектурный и UX-обзор всех подсистем (`core/`, `sidecars/panel/`, `skills/`, `hooks.json`)
- **Папка чекпоинтов:** `~/.cache/rd-harvester/antigravity-model-router-20261129-142016`
- **Итоговый файл:** `docs/rd-reports/2026-11-29-rd-innovations.md`

### Воронка отбора
1. **Фаза 1 (Инвентаризация кода):** проанализированы 3 подсистемы (`core_and_hooks`, `sidecars_panel_ui`, `skills_and_automation`) и зафиксированы 4 жёстких ограничения `Non-Goals` из `AGENTS.md`.
2. **Фаза 2 (Волна 1 веб-поиска, 2025–2026):** собрано **30 первичных идей** по 5 трекам (`core_routing_economy`, `mcp_agent_protocols`, `local_ram_gpu_indexing`, `panel_ui_ux`, `skills_dx_automation`).
3. **Фаза 3 (Волна 2 Deep-Dive):** проведена углублённая проработка **15 топ-кандидатов** с проверкой бенчмарков, крайних случаев Windows/Node.js ESM/KV-кэша и межтрековых синергий.
4. **Фаза 4A + 4B (Проверка по RAM-индексу + Фильтр скептичного архитектора):** принято **10 идей (33.3%)**, жёстко отсеяно или объединено **20 идей (66.7%)**. Нарушений `AGENTS.md Non-Goals` среди принятых идей: **0**.

> [!NOTE]
> **Техническая заметка по прогону пайплайна:** перед запуском в `skills/rd-innovation-harvester/scripts/run-rd-harvester.py` исправлена ошибка сигнатуры `save_checkpoint` (недостающий аргумент `checkpoint_dir` во всех 6 фазах) и добавлена AST-проверка арности вызовов в `tests/rd-innovation-harvester.test.mjs` (коммит `5e68f54`). При запуске `run_workflow` из сессии `Оркестратор` дочерние субагенты Фаз 4–5 с `model="inherit"` унаследовали `plan_execute_protocol` и завершили ход без вызова `finish`; итоговые Фазы 4A, 4B и 5 были доведены и верифицированы напрямую по сохранённым чекпоинтам `phase1_inventory.json`, `phase2_wave1.json` и `phase3_wave2.json` с перекрёстной проверкой через `ram_search`/`ram_slice`. На перспективу в `safe_run_agent` (`run-rd-harvester.py:L220-L240`) стоит добавить явный фолбэк `attempt == 1 -> model="flash"` и напоминание об обязательном вызове `finish`.

---

## 2. Текущая карта возможностей и границы Non-Goals (Фаза 1)

### Уже реализовано в кодовой базе (дублирование запрещено)
- **Ядро, хуки и экономия токенов (`core/`):** пайплайн хуков (`core/hook-runner.mjs`), байесовский контекстный роутер с Beta-приорами и EKF (`core/bayesian-router.mjs`), трекер квот и стабильности префикса (`core/quota-pacer.mjs`), маскирование вывода и RTK-компрессия (`core/obs-masker.mjs`, `core/cpu-log-json-compressor.mjs`), дедупликация чтений с Myers-дельтой (`core/read-dedup.mjs`), компактор истории эпох (`core/history-compactor.mjs`), предохранитель циклов и защита от мутаций (`core/circuit-breaker.mjs`, `core/cpu-mutation-guard.mjs`), SQLite WAL-хаб знаний (`core/sqlite-knowledge-hub.mjs`).
- **In-RAM индекс и локальный GPU (`core/ram/`, `core/gpu/`):** тёплый демон индексации (`core/ram-memory-engine.mjs`), гибридный BM25F + Trigram + RRF поиск (`core/ram/ram-search.mjs`), AST-слайсер (`core/ram/ram-slicer.mjs`), граф вызовов и двудольный Symbol PPR (`core/cpu-ast-graph-compressor.mjs`, `core/cpu-graph-contracts.mjs`), локальная дистилляция и `i8bin-v2` векторный поиск через Ollama (`core/gpu/gpu-distill.mjs`, `core/gpu/gpu-vector-skills.mjs`).
- **Боковая панель (`sidecars/panel/`):** HTTP-сервер с loopback-защитой (`server.mjs`, `lib/panel-security.mjs`), живой RU/EN i18n (`00-i18n.js`), Smart Composer с `@`-токенами, телеметрия и Guard Dock (`02-telemetry-cards.js`, `04b-guard-dock.js`, `05-progress-hud.js`), граф зависимостей с кластерами Лувена, Edge Bundling, Quadtree и WebGL2 Instanced рендерером (`07-project-graph.js`, `07c-project-graph-visuals.js`, `07d-project-graph-spatial.js`).
- **Скиллы и DX (`skills/`):** 16 специализированных скиллов с детерминированным аудитором и оценкой коллизий триггеров (`skills/skill-architect/scripts/audit-skill.mjs`), A/B-харнесом (`eval-skill-benchmark.mjs`), минимизатором входов (`ddmin-runner.mjs`), стресс-аудитором (`run-stress-audit.mjs`) и проверкой CLI-обёрток (`scaffold-cli-harness.mjs`).

### Неприкосновенные Non-Goals (`AGENTS.md`)
1. Никакого 3-го GPU-реранкера (`qwen3-reranker`) поверх Ollama (`BM25F + qwen3-embedding + RRF + core/cpu-reranker.mjs` закрывают задачу за `<15 мс` и `0 VRAM`).
2. Никакого второго локального LLM-демона рядом с Ollama (`llama-server`, `KTransformers` и т.п.).
3. Никакого исполнения агентских запросов через `node:vm` или `eval`.
4. Никакой авто-перезаписи `CommandLine` в PowerShell через `PreToolUse.overwrite`.

---

## 3. Сводная матрица приоритетов и межтрековые синергии

| ID | Категория | Идея | Эффект | Объём | Риск | Ключевые файлы |
| :--- | :--- | :--- | :---: | :---: | :---: | :--- |
| `core_routing_economy-4` | Quick Wins | Гистерезис тёплого KV-кэша, подключение `resolveScoreDrivenComboTarget` и очистка `Timestamp` из дайджестов | High | S | Low | `core/quota-pacer.mjs`, `core/hook-runner.mjs`, `core/swarm-controller.mjs`, `core/history-compactor.mjs` |
| `core_routing_economy-2` | Quick Wins | Доменный прунинг MCP-групп (`prunedGroups`) с Tail-Pinned разблокировкой и фиксацией effort на входе в ход | High | M | Low | `core/tool-pruner.mjs`, `core/hook-runner.mjs`, `core/quota-pacer.mjs`, `core/model-profile.mjs` |
| `skills_dx_automation-4` | Quick Wins | Live Black-Box фаззер CLI-контрактов (JSON stdout, stderr, коды возврата `0`/`2`) | Medium | S | Low | `skills/cli-anything-harness/scripts/verify-cli-contract.mjs`, `scaffold-cli-harness.mjs` |
| `mcp_agent_protocols-3` | Core Architecture | Гибридный OCC (SHA-1 последнего чтения) и TTL-лизы файлов с `fence_token` для воркеров Роя | High | M | Medium | `core/swarm-file-lease.mjs`, `core/hook-runner.mjs`, `core/read-dedup.mjs`, `core/swarm-controller.mjs` |
| `local_ram_gpu_indexing-3` | Core Architecture | Query-Adaptive Multi-Channel RRF с графовым каналом `computeBipartiteSymbolPPR` и Co-Change (0 VRAM) | High | M | Low | `core/ram/ram-search.mjs`, `core/cpu-graph-contracts.mjs`, `core/ram/ram-context-packs.mjs` |
| `mcp_agent_protocols-1` | Core Architecture | Схемы `outputSchema` / `structuredContent` (MCP `2025-11-25`) и read-only ресурсы `ram://` | Medium | M | Medium | `core/ram-memory-mcp.mjs`, `mcp_config.json` |
| `panel_ui_ux-4` | UI/UX | Семантический зум (LOD) и сворачивание кластеров Лувена в интерактивные супер-узлы с гистерезисом | High | L | Medium | `core/project-graph-builder.mjs`, `07-project-graph.js`, `07c-project-graph-visuals.js`, `07d-project-graph-spatial.js` |
| `panel_ui_ux-5` | UI/UX | Клавиатурная навигация графа (WCAG 2.2 APG), ARIA-live мост и адаптивный SSE-поток `/api/telemetry/stream` | Medium | M | Low | `sidecars/panel/server.mjs`, `02-telemetry-cards.js`, `07-project-graph.js`, `styles.css` |
| `local_ram_gpu_indexing-5` | Innovative Bets | Межпроцедурный 1-hop Data-Flow Slicer (`interproceduralDepth: 1`) с привязкой аргументов в `ram_slice` | High | L | Medium | `core/ram/ram-slicer.mjs`, `core/cpu-ast-graph-compressor.mjs`, `core/cpu-sbfl-healer.mjs`, `core/ram-memory-mcp.mjs` |
| `skills_dx_automation-2` | Innovative Bets | Синтаксически-ориентированный Hierarchical Delta Debugging (`--mode hdd`) и абляция промптов (`--mode prompt-ablate`) | Medium | M | Low | `skills/delta-bug-minimizer/scripts/ddmin-runner.mjs`, `skills/delta-bug-minimizer/SKILL.md` |

### Ключевые межтрековые синергии (Фаза 3)
1. **Конвейер стабильности KV-префикса Gemini 4 (`>=4096` токенов):** связка `core_routing_economy-4` + `core_routing_economy-2` + перенос волатильной строки `- Timestamp:` из текста `buildCompactionDigest` (`core/history-compactor.mjs:L630`) в метаданные исключает случайный сброс тёплого префикса при переключении моделей, доменном прунинге и дозагрузке дайджеста.
2. **Бесконфликтное шардирование Роя:** кластеры Лувена из `core/project-graph-builder.mjs` (`panel_ui_ux-4`) задают слабосвязанные границы владения файлами, `core/swarm-file-lease.mjs` (`mcp_agent_protocols-3`) защищает общие точки входа от потерянных перезаписей (Lost Update), а Myers line-delta в `core/read-dedup.mjs` позволяет перечитывать при конфликте только изменённый дифф.
3. **Нуль-токенная навигация по графу кода:** выдача `ram://repo-map`, `ram://handoff/latest` и `ram://ccr/{hash}` через MCP Resources (`mcp_agent_protocols-1`) снижает налоговую нагрузку на контекст, графовый RRF с `computeBipartiteSymbolPPR` (`local_ram_gpu_indexing-3`) находит скрытые 2–3-хоповые мосты, а 1-hop межпроцедурный слайсер (`local_ram_gpu_indexing-5`) извлекает точные ветви вызываемых функций в рамках `maxChars`.

---

## 4. Детальные инженерные карточки принятых идей

### Quick Wins

#### 1. `core_routing_economy-4` — Гистерезис тёплого KV-кэша, подключение `resolveScoreDrivenComboTarget` и очистка `Timestamp` из дайджестов
- **Проблема (верифицировано по коду):** в `core/quota-pacer.mjs` уже реализованы `computeCacheWarmthStatus` (`L624-L660`) и `resolveScoreDrivenComboTarget` (`L665-L733`), однако по результатам `ram_search` функция `resolveScoreDrivenComboTarget` вообще не имеет боевых вызывающих узлов в `core/hook-runner.mjs` и `core/swarm-controller.mjs`. Кроме того, `buildCompactionDigest` (`core/history-compactor.mjs:L630`) вставляет волатильный `- Timestamp: <ISO>` прямо внутрь Markdown-дайджеста, ломая байтовую идентичность префикса при повторной подаче в контекст. В результате роутер рекомендует смену тира при тёплом кэше (`remainingSeconds > 60`), вызывая холодный prefill (`TTFT 10ms -> 2000ms`) и потерю скидки на чтение кэша.
- **Решение и узлы интеграции:**
  1. `core/quota-pacer.mjs`: сохранять `warmTier` и `estimatedPrefixTokens` в `prefix-stability.json`; добавить чистую функцию `evaluateCacheBreakHysteresis({ cacheWarmth, activeTier, candidateTier, grade, isCriticalBlast })`, удерживающую текущий тёплый тир при `status === 'warm'` (`remainingSeconds > 60`), `warmPrefixTokens >= 1500` и отсутствии `429`/критического риска.
  2. `core/hook-runner.mjs` (`handlePreInvocation`, `L1612+`) и `core/swarm-controller.mjs` (`evaluateSwarmRoutingDirective`, `L387, L441`): передавать `cacheWarmth` и `domainScores` в `resolveScoreDrivenComboTarget` (вместо статического `resolveComboFailoverTarget`) и подавлять необязательные `💡 Совет по режиму` на пограничных `M`-задачах при тёплом префиксе.
  3. `core/history-compactor.mjs` (`L630`): перенести `generatedAt` в `compaction-state.json`, удалив `- Timestamp:` из текста Markdown-дайджеста.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Предотвращает скрытую потерю 50–90% скидки тёплого префиксного кэша и лишние задержки холодного prefill при переключении моделей между смежными ходами.
  - *Аналоги в `core/` и `skills/`:* логика скоринга и тёплого окна уже написана и покрыта тестами в `core/quota-pacer.mjs`, но фактически остаётся «мёртвым кодом» без подключения к `hook-runner.mjs` и `swarm-controller.mjs`.
  - *Скрытая цена:* `+1–2 мс` на чтение `prefix-stability.json` в `PreInvocation`; требует аккуратного обхода гистерезиса при `429`/cooldown и `Critical-Blast`/`XL`.
  - *Главный аргумент ПРОТИВ:* если пользователь часто меняет задачи внутри одного диалога, удержание старого тира в окне `60 с` может отложить переключение на более подходящую модель на 1 ход.
- **Как проверить:** добавить тест в `tests/quota-pacer.test.mjs` и `tests/v331-sota-4waves.test.mjs` на удержание тёплого тира при `remainingSeconds > 60` и снятие блокировки при `onCooldown` / `Critical-Blast`, прогнать `node --test tests/quota-pacer.test.mjs`.
- **Источники (2025–2026):** *CacheScout: Agent-Aware KV-Cache Runtimes* (arXiv), *llm-d Distributed KV-Cache-Aware Routing*, анализ стоимости холодной записи кэша Anthropic/OpenAI/Gemini.

#### 2. `core_routing_economy-2` — Доменный прунинг MCP-групп (`prunedGroups`) с Tail-Pinned разблокировкой и фиксацией `effort` на входе в ход
- **Проблема (верифицировано по коду):** в `core/tool-pruner.mjs:L873` функция `classifyTaskAndPruneTools` возвращает заглушку `prunedGroups: []` и отсекает только вручную отключённые скиллы (`skillModes`). При этом функция `resolveStatelessTurnEffort` (`core/quota-pacer.mjs:L597`) не подключена в `core/hook-runner.mjs`, хотя смена глубины мышления или перечня активных инструментов посреди хода способна инвалидировать KV-кэш префикса.
- **Решение и узлы интеграции:**
  1. `core/tool-pruner.mjs`: заменить `prunedGroups: []` в `classifyTaskAndPruneTools` (`L684-L881`) декларативной картой доменной аффинности `MCP_GROUP_AFFINITY` (на основе объединения всех активных доменов `scores[d] > 0` и `matchedSkills`), отсеивающей нерелевантные пространства вроде `book-architector`, `chrome-devtools`, `gemini-api-docs` на профильных ходах и формирующей компактную tail-pinned подсказку для разблокировки по требованию.
  2. `core/hook-runner.mjs` (`PreInvocation` + `buildCacheAlignedInjection`): вызывать `resolveStatelessTurnEffort` строго на входе в новый ход (`!isContinuationMetaTurn`), сохранять `pinnedEffort` в `pre-invocation-turn.json`, оставляя блок `SessionStart` (`buildStaticSessionStartHeader`) полностью неизменным, а подсказки по разблокировке инструментов помещать в динамический хвост `ephemeralMessage`.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Снижает «налог схем» нерелевантных MCP-инструментов и защищает KV-кэш от дрейфа `effort`/инструментов внутри цикла вызовов.
  - *Аналоги в `core/` и `skills/`:* `mcp_config.json` регулирует только статический флаг `eager` при старте, а `estimateMcpSchemaTaxTokens` в `panel-telemetry-collectors.mjs` только измеряет налог, но не управляет доменным отбором в `classifyTaskAndPruneTools`.
  - *Скрытая цена:* риск ложно скрыть инструмент на гибридном промпте (например, «поправь CSS и сними скриншот в браузере»), поэтому объединение доменов `scores[d] > 0` и tail-pinned подсказка обязательны.
  - *Главный аргумент ПРОТИВ:* часть IDE-клиентов статически фиксирует доступные MCP-схемы на старте сессии, поэтому эффект в основном проявится через сокращение контекстного шума в системных подсказках и выборных рекомендациях роутера.
- **Как проверить:** расширить `tests/panel-full-ui-e2e.test.mjs` и `tests/v331-sota-4waves.test.mjs` проверками заполнения `prunedGroups` для `docs`/`algo_refactor` против гибридных промптов и неизменности `pinnedEffort` на продолжениях хода.
- **Источники (2025–2026):** *Anthropic Tool Search Tool (`defer_loading`)*, *Spring AI Dynamic Tool Discovery*, *ScaleMCP / RAG-MCP* (arXiv).

#### 3. `skills_dx_automation-4` — Live Black-Box фаззер CLI-контрактов (`verify-cli-contract.mjs`)
- **Проблема (верифицировано по коду):** `skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs` проверяет сгенерированные CLI-обёртки только статическим поиском регулярных выражений (`JSON_CONTRACT_RE`, `HELP_CONTRACT_RE`). Это не отлавливает загрязнение `stdout` логами отладки рядом с JSON, неверные коды возврата при невалидных флагах или зависания без `exitCode`.
- **Решение и узлы интеграции:**
  1. Создать `skills/cli-anything-harness/scripts/verify-cli-contract.mjs` (и флаг `--verify-live <cmd>` в `scaffold-cli-harness.mjs`): в безопасном прогоне запускать сгенерированный CLI на наборе граничных аргументов (`--help`, валидная `--json` команда, неизвестный флаг `--nonexistent-flag-xyz`, пустой вызов).
  2. Проверять разделение потоков (`stdout` парсится чистым `JSON.parse` в `--json` режиме, диагностика идёт только в `stderr`), паритет кодов возврата (`0` для `--help`/успеха, ненулевой для ошибки флагов) и генерировать шаблон регрессионного теста `*.contract.test.mjs`.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Гарантирует, что любой CLI-харнесс от `cli-anything-harness` реально пригоден для парсинга агентами, а не только проходит формальный regex-чек.
  - *Аналоги в `core/` и `skills/`:* в `skills/cli-anything-harness/` есть только статический `validateCliHarness`; `deep-stress-auditor` проверяет исходный код репозитория, но не протокол чёрного ящика произвольных CLI-обёрток.
  - *Скрытая цена:* `100–400 мс` на запуск дочерних процессов при явном вызове `--verify-live`; на Windows команды должны вызываться через `execFile` с `windowsHide: true` и тайм-аутом, без `shell: true`.
  - *Главный аргумент ПРОТИВ:* нужен только при работе со скиллом `cli-anything-harness`; при редком использовании окупается за счёт минимального объёма кода (~150 строк) и нулевого влияния на основной runtime хуков.
- **Как проверить:** `node --test tests/wave3f1-p2-regressions.test.mjs` с добавленным тестом на «грязный stdout» (текст до JSON) и корректный `--help` / ошибочный флаг.
- **Источники (2025–2026):** *Layer-1 Tool Contract Testing for AI Agent Interfaces*, практики детерминированных CLI-харнессов для кодинг-агентов.

---

### Core Architecture

#### 4. `mcp_agent_protocols-3` — Гибридный OCC (SHA-1) и TTL-лизы файлов с `fence_token` для параллельных воркеров Роя
- **Проблема (верифицировано по коду):** `core/read-dedup.mjs` уже вычисляет и сохраняет `sha1` и `mtimeMs` прочитанного файла на уровне `convoKey`, а `markFileEditedForDelta` помечает `editedSinceRead = true`. Однако `handlePreToolUse` в `core/hook-runner.mjs` перед `edit_file`/`write_file` не проверяет, изменился ли файл на диске с момента последнего чтения этим агентом (Stale-Read / Lost Update), и не координирует эксклюзивные краткосрочные лизы между параллельными воркерами в одном workspace.
- **Решение и узлы интеграции:**
  1. Создать `core/swarm-file-lease.mjs` с операциями `verifyOccAndAcquireLease({ filePath, absPath, convoKey, toolName, ttlMs = 60000 })`, `refreshLeaseAfterEdit(...)` и `releaseAllConvoLeases({ convoKey })`.
  2. **OCC-проверка:** сверять текущий SHA-1 на диске с последним снимком `(convoKey, normPath)` из `read-dedup-state.json` (допуская создание нового файла через `write_file` при `!existsSync(absPath)`). При расхождении возвращать `{ decision: 'deny' }` с подсказкой дочитать только изменившийся диапазон через `ram_slice` или Myers-дельту.
  3. **TTL-лизы с `fence_token`:** хранить `{ holderConvoKey, pid, fenceToken, expiresAt, lastSha1 }` и монотонный счётчик в `.cache/swarm-leases.json` через `updateJsonAtomicSync` (используя `isPidAlive` из `core/cache-dir.mjs` и `normPath` в нижнем регистре на `win32`, чтобы изолированные worktree `Workspace:"share"` не блокировали друг друга). Обязательно обновлять `lastSha1` держателя лиза в `PostToolUse` и освобождать все лизы в `handleStop` и `swarm{action:"kill"}`.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Исключает «тихую перезапись» чужих правок (Lost Update) при параллельных субагентах и фоновых правках пользователя в одном рабочем дереве.
  - *Аналоги в `core/` и `skills/`:* `core/safe-json.mjs` защищает только кэш-файлы самого роутера (`withFileLockSync`), а `core/read-dedup.mjs` оптимизирует повторное чтение, но не блокирует запись поверх устаревшего чтения.
  - *Скрытая цена:* дополнительное чтение SHA-1 и атомарная запись лиза на каждый `edit_file`/`write_file` (`~2–6 мс`); на Windows при промахе с обновлением `lastSha1` после правки воркер мог бы заблокировать сам себя, поэтому обновление в `PostToolUse` и тест на серию правок критичны.
  - *Главный аргумент ПРОТИВ:* если все пишущие воркеры строго используют `Workspace: "share"`/`"branch"`, межворкерные коллизии редки, но OCC против фоновых правок и субагентов с `Workspace: "inherit"` по-прежнему остаётся ценным.
- **Как проверить:** юнит- и интеграционные тесты в `tests/` на сценарии: (а) фоновая модификация файла между `read_file` и `edit_file` -> `deny`; (б) серия из 2 правок одним воркером -> `allow`; (в) конкуренция двух `convoKey` с истёкшим TTL и проверкой `fence_token`.
- **Источники (2025–2026):** *Deadlock-Free Lease Locking & Fencing Tokens in Agent Swarms*, паттерны Optimistic Concurrency Control (OCC) для мультиагентных сред.

#### 5. `local_ram_gpu_indexing-3` — Query-Adaptive Multi-Channel RRF с веткой `computeBipartiteSymbolPPR` и Co-Change (HippoRAG-паттерн)
- **Проблема (верифицировано по коду):** в `core/ram/ram-search.mjs:L60-L155` (`mergeHybridSourcesIntoMap`) используется жёсткая константа `RRF_K = 60` и смешиваются только два типа источников: dense-эмбеддинги (`semList`) и лексические списки (`lexLists`). При этом в `core/cpu-graph-contracts.mjs:L51` уже реализованы `computeBipartiteSymbolPPR` (двудольный Personalized PageRank по символам) и `mineGitCoChangeGraph`, которые не участвуют как отдельные каналы RRF в `ram_search` и `ram_context_pack`. На концептуальных и межмодульных запросах без прямых совпадений идентификаторов такие мосты теряются.
- **Решение и узлы интеграции:**
  1. Добавить в `core/ram/ram-search.mjs` детерминированный классификатор запроса (`exact_identifier`, `conceptual_nl`, `architectural_multihop`) для адаптации `RRF_K` и весов `weightScale` каналов.
  2. Для запросов класса `architectural_multihop` и `conceptual_nl` от top-3 лексических/семантических seed-файлов запускать быстрый 1-шаговый `computeBipartiteSymbolPPR` (и при наличии git-кэша — `queryCoChangePartners`), подавая полученные файлы в `mergeHybridSourcesIntoMap` как 3-й и 4-й ранжирующие списки RRF с ограниченным весом (`0.55–0.70`) до этапа `rerankCandidates`.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Поднимает полноту поиска структурно связанных файлов на многошаговых архитектурных вопросах без увеличения VRAM и без вызова LLM.
  - *Аналоги в `core/` и `skills/`:* сами алгоритмы `computeBipartiteSymbolPPR` и `mineGitCoChangeGraph` уже написаны и протестированы в `core/cpu-graph-contracts.mjs`, но оторваны от основного конвейера `ram_search` / `ram_context_pack`.
  - *Скрытая цена:* `+3–12 мс` CPU-времени на `architectural_multihop` запросах; риск зашумления точного поиска идентификаторов, поэтому графовый канал отключается на `exact_identifier` и получает умеренный `weightScale`.
  - *Главный аргумент ПРОТИВ:* на узких запросах по точному имени функции графовый канал не нужен (и легко вносит шум) — требуется строгий роутинг по типу запроса и регрессионный замер Recall@10.
- **Как проверить:** расширить `tests/cpu-sota-suite.test.mjs` и `tests/ram-memory-engine.test.mjs` сравнением `MRR`/`Recall@5` на многошаговых запросах без точного имени мостового файла.
- **Источники (2025–2026):** *HippoRAG: Knowledge Graphs + Personalized PageRank for Multi-Hop Retrieval* (OSU-NLP-Group), гибридный Reciprocal Rank Fusion в кодовых индексах.

#### 6. `mcp_agent_protocols-1` — Структурированные ответы `outputSchema` / `structuredContent` (MCP `2025-11-25`) и ресурсы `ram://`
- **Проблема (верифицировано по коду):** в `core/ram-memory-mcp.mjs:L2561-L2633` сервер в `initialize` объявляет только `capabilities: { tools: {} }`, а все инструменты возвращают неструктурированный текст `content: [{ type: 'text' }]`. Стандартные read-only срезы (`RepoMap`, `handoff`, `pitfalls`, CCR-блоки) недоступны через протокол MCP Resources (`ram://`), хотя ресурсы позволяют клиентам читать артефакты без раздувания схем инструментов и без риска ломки KV-кэша от динамических изменений `tools/list`.
- **Решение и узлы интеграции:**
  1. Добавить `type: 'object'` схемы `outputSchema` в определения ключевых инструментов `MCP_TOOLS` (`ram_search`, `ram_slice`, `ram_context_pack`, `ram_ccr_retrieve`, `ram_graph_query`) и возвращать в `tools/call` одновременно текстовый `content` (для совместимости со старыми клиентами) и машиночитаемый `structuredContent` (строго корневой объект, без верхнеуровневых массивов).
  2. Объявить `capabilities.resources` в `initialize` (`core/ram-memory-mcp.mjs`) и реализовать `resources/list`, `resources/templates/list` и `resources/read` для `ram://repo-map`, `ram://handoff/latest`, `ram://pitfalls/ledger` и `ram://ccr/{hash}` с жёсткой валидацией URI/хэша (`^[a-f0-9]{8,64}$`), проверкой границ workspace и прогоном через `redactSecretsInText`.
  3. Не включать нестабильные динамические уведомления `notifications/tools/list_changed` и черновой `MCP Tasks` state machine в первую итерацию, чтобы не провоцировать сброс KV-кэша и несовместимость с клиентами уровня Cursor/Claude Desktop.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Даёт вызывающим агентам и внешним оркестраторам строгие JSON-контракты (`hash`, `lineRange`, `truncated`) для автоматического восстановления маскированных блоков и чтения состояния по URI.
  - *Аналоги в `core/` и `skills/`:* в `core/ram-memory-mcp.mjs` сейчас нет ни одного `outputSchema` и обработчика `resources/read`.
  - *Скрытая цена:* дублирование полезной нагрузки в `content` + `structuredContent` на стороне MCP-ответа и необходимость поддерживать строгую схему `type: 'object'` в `MCP_TOOLS`.
  - *Главный аргумент ПРОТИВ:* если сам IDE-хост Antigravity на данном этапе читает только `content[0].text`, прямой прирост от `structuredContent` проявится главным образом при подключении совместимых MCP `2025-11-25` агентов, CLI-раннеров и автотестов.
- **Как проверить:** юнит-тесты в `tests/v320-mechanics.test.mjs` (или отдельный тест MCP JSON-RPC) на валидацию `outputSchema` (`type === 'object'`), чтение `ram://repo-map` и блокировку path-traversal в `ram://ccr/...`.
- **Источники (2025–2026):** *Model Context Protocol (MCP) 2025-11-25 Specification* (Structured Tool Outputs, Resources & URI Templates).

---

### UI/UX

#### 7. `panel_ui_ux-4` — Семантический зум (LOD) и сворачивание кластеров Лувена в интерактивные супер-узлы в Графе проекта
- **Проблема (верифицировано по коду):** `core/project-graph-builder.mjs` уже рассчитывает кластеры Лувена, `godNodes` и `modularityQ`, а `07d-project-graph-spatial.js:L497` включает Quadtree и WebGL2 Instanced рендерер от `1200+` узлов. Однако при сильном отдалении камеры (`camScale < 0.45`) на больших проектах (1200–15000 файлов) на экране всё равно рисуются тысячи отдельных точек вместо агрегированной карты подсистем с межкластерным трафиком.
- **Решение и узлы интеграции:**
  1. `core/project-graph-builder.mjs`: добавить к элементам `clusters` агрегаты `godCount`, `cycleCount`, `estTokens` и список межкластерных связей `clusterEdges` (`sourceClusterId`, `targetClusterId`, `weight`, `importCount`).
  2. `sidecars/panel/ui-src/js/07-project-graph.js` + `07c-project-graph-visuals.js` + `07d-project-graph-spatial.js`: перед отрисовкой в `pgDrawGraph` при `scale < 0.42` (с гистерезисом обратного раскрытия `scale > 0.50`, чтобы избежать мерцания) заменять нераскрытые кластеры синтетическими супер-узлами (`radius ~ sqrt(size)`, бейджи `God: N`, `Q=...`, суммарные токены, агрегация активных линз `blast`/`cycles`/`hotspots`) и толстыми bundled-магистралями. Поддержать двойной клик для ручного раскрытия (`expandedClusterIds`), хлебные крошки drill-down, пост-проход разрешения пересечений супер-узлов и корректную передачу LOD-узлов в `pgBuildQuadtree` для точного клика.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Делает граф читаемым на масштабе всего репозитория (>1000 файлов), превращая «облако точек» в управляемую архитектурную карту подсистем.
  - *Аналоги в `core/` и `skills/`:* кластеры Лувена и выпуклые оболочки (`showHulls`) уже вычисляются, но не используются для LOD-агрегации геометрии и рёбер.
  - *Скрытая цена:* усложнение синхронизации состояний 2D Canvas <-> WebGL2 (`pgHideWebglCanvas()` при переходе числа активных супер-узлов ниже 1200) и конфликта с режимом слоистой раскладки (`layoutMode === 'layered'`, где LOD лучше отключать).
  - *Главный аргумент ПРОТИВ:* для маленьких репозиториев (<300 файлов) пользователь почти не уходит в `scale < 0.42`, так что фича ощутимо работает в основном на крупных кодовых базах.
- **Как проверить:** расширить `tests/project-graph-panel.test.mjs` и `tests/sidecars-wave2e-p1-regressions.test.mjs` тестами на гистерезис `0.42 / 0.50`, сохранение флагов линз на супер-узле и корректность `pgBuildQuadtree` picking.
- **Источники (2025–2026):** *Emerge: Louvain Clustering & Software Modularity Visualization*, *TU Wien Scalable Edge Bundling & Semantic Abstraction for Large Graphs*.

#### 8. `panel_ui_ux-5` (с объединением `panel_ui_ux-3`) — Клавиатурная навигация графа (WCAG 2.2), ARIA-live мост и адаптивный SSE-поток телеметрии
- **Проблема (верифицировано по коду):** `projectGraphCanvas` в `07-project-graph.js` реагирует только на указатель (`pointerdown`/`pointermove`) без клавиатурного обхода узлов и без скринридерного дерева смежности, а динамические предупреждения HUD/Guard не транслируются через `aria-live`. Одновременно `02-telemetry-cards.js:L2295` (`pollTelemetryTick`) каждые ~750 мс опрашивает `/api/telemetry` полными JSON-блоками даже при неизменном состоянии.
- **Решение и узлы интеграции:**
  1. `sidecars/panel/ui-src/js/07-project-graph.js` + `styles.css` + `head-body.html`: реализовать roving-фокус по хабам кластеров и соседям стрелками (`ArrowLeft/Right/Up/Down`, `Enter` — инспекция, `Space` — Context Cart, `+`/`-` — масштаб) с синхронизированным скрытым списком смежности (`sr-only`), троттлингом `aria-live="polite"` (`aria-atomic="false"`) и чёткими контурами `:focus-visible`.
  2. `sidecars/panel/server.mjs` + `lib/panel-security.mjs` + `ui-src/js/02-telemetry-cards.js`: добавить loopback-защищённый SSE-эндпоинт `/api/telemetry/stream` (`text/event-stream`), отправляющий только изменившиеся секции (по SHA-1/версии секции) с паузой при `document.visibilityState === 'hidden'` и прозрачным откатом на `pollTelemetryTick` при обрыве потока.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Закрывает критичный пробел доступности (WCAG 2.2) в графе и убирает фоновую трату CPU/IPC на холостой HTTP-поллинг телеметрии.
  - *Аналоги в `core/` и `skills/`:* в графе есть только тост `#pgStatusToast`, а в сервере панели вообще нет потокового SSE-транспорта.
  - *Скрытая цена:* нужно корректно закрывать SSE-соединения в `cleanupPanelResources` (`server.mjs:L4464`), учитывать 6-коннектный лимит HTTP/1.1 браузера на origin и тестировать детерминированный fallback на polling.
  - *Главный аргумент ПРОТИВ:* поллинг раз в 750 мс на localhost потребляет доли процента CPU, поэтому SSE-канал имеет смысл внедрять только компактным диффом поверх существующих коллекторов без переписывания архитектуры сервера.
- **Как проверить:** `node --test tests/panel-full-ui-e2e.test.mjs tests/project-graph-panel.test.mjs` с проверкой клавиатурного перемещения фокуса по узлам и закрытия SSE-клиентов при остановке сервера.
- **Источники (2025–2026):** *WCAG 2.2 Focus-Visible & Interactive Webview Accessibility*, *WAI-ARIA Authoring Practices Guide (Live Regions)*, паттерны SSE-телеметрии IDE-панелей.

---

### Innovative Bets

#### 9. `local_ram_gpu_indexing-5` — Межпроцедурный 1-hop Data-Flow Slicer (`interproceduralDepth: 1`) с привязкой аргументов к параметрам
- **Проблема (верифицировано по коду):** в `core/ram/ram-slicer.mjs:L395-L440` (`sliceFile`) слайсинг переменной по `symbol` ограничен телом одного файла, а флаг `callGraph: true` дописывает лишь текстовую сводку `egoGraph` в конец ответа, не извлекая ветви вызываемых или вызывающих функций, через которые проходят переданные данные. Между тем в `core/cpu-ast-graph-compressor.mjs` уже есть `buildSymbolCallGraph` с оценкой уверенности ребра (`EXTRACTED` / `INFERRED` / `AMBIGUOUS`), а в `core/cpu-sbfl-healer.mjs` — `skimAstBranchesWithBraceBalance`.
- **Решение и узлы интеграции:**
  1. `core/cpu-ast-graph-compressor.mjs`: добавить `extractCallSiteBindings(callerLines, callSiteLine, calleeSignature)` с балансировкой скобок для сопоставления позиционных аргументов вызова формальным параметрам и возвращаемому значению вызываемой функции.
  2. `core/ram/ram-slicer.mjs` + `core/ram-memory-mcp.mjs`: добавить параметр `interproceduralDepth` (`0..2`, по умолчанию `0` для обратной совместимости; `1` при явном запросе). Выделять ~60% бюджета `maxChars` на основной символ, фильтровать соседей строго по `confidence !== 'AMBIGUOUS'` (с защитой от циклов `visited` и нормализацией CRLF/BOM на Windows) и извлекать для топ-3 соседей только связанные с параметрами ветви через `skimAstBranchesWithBraceBalance`.
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* Позволяет за 1 вызов `ram_slice` увидеть сквозную цепочку преобразования данных через границу модулей, сокращая лишние переходы и чтения целых соседних файлов.
  - *Аналоги в `core/` и `skills/`:* `egoGraph` показывает только имена и номера строк соседей, а `skills/program-slicer-ocd/scripts/slice-variable.mjs` работает внутри одного файла.
  - *Скрытая цена:* динамические паттерны JS (`arr.map(fn)`, деструктуризация с алиасами, полиморфные `obj.method()`) не отслеживаются статическим графом идеально; жёсткая фильтрация `AMBIGUOUS`-рёбер и бюджет ~60/40 внутри `maxChars` обязательны.
  - *Главный аргумент ПРОТИВ:* в динамическом JS 1-hop эго-граф не всегда имеет `EXTRACTED`-связь для коллбэков, а лишние блоки соседей при неверном бюджете могут «съесть» полезные строки основного файла.
- **Как проверить:** юнит-тесты в `tests/cpu-ast-graph.test.mjs` и `tests/ram-memory-engine.test.mjs` на межфайловую передачу `foo(userPayload) -> bar(rawOpts)` с проверкой лимита `maxChars`, циклов `A -> B -> A` и фильтрации `AMBIGUOUS`.
- **Источники (2025–2026):** *SliceMate: LLM-Powered Program Slicing Without Heavy Compiler Graphs*, *AutoCodeRover & RepoGraph* (AST Call-Graph Context Extraction).

#### 10. `skills_dx_automation-2` — Синтаксически-ориентированный Hierarchical Delta Debugging (`--mode hdd`) и абляция промптов (`--mode prompt-ablate`)
- **Проблема (верифицировано по коду):** `skills/delta-bug-minimizer/scripts/ddmin-runner.mjs` выполняет только плоский построчный `ddmin`. На JS/JSON-воспроизводителях это порождает массу синтаксически невалидных обрывков (висячие скобки/запятые), впустую тратя запуски оракула, а для отладки регрессий роутинга или `SKILL.md` нет режима секционной абляции промптов и контекст-паков.
- **Решение и узлы интеграции:**
  1. `skills/delta-bug-minimizer/scripts/ddmin-runner.mjs`: добавить флаг `--mode flat|hdd|prompt-ablate` (по умолчанию `flat` для обратной совместимости) и `--pin-frontmatter`.
  2. Реализовать `minimizeHddText` (для JSON — разбор `JSON.parse` и рекурсивное удаление ключей/элементов; для JS — лексический сканер с учётом строк, шаблонов `${...}`, комментариев и regex, вырезающий сначала целые сбалансированные блоки до построчного `ddmin`) и `minimizePromptSections` (иерархическая абляция по YAML-frontmatter, заголовкам `^#{1,6}` и XML-тегам вроде `<SYSTEM_MESSAGE>`).
- **Фильтр скептичного архитектора:**
  - *Какую реальную боль чинит?* На порядок ускоряет сужение сложных JSON/JS-багов и позволяет детерминированно находить конкретную секцию `SKILL.md` или инъекции, вызвавшую ложное срабатывание роутера или тестов.
  - *Аналоги в `core/` и `skills/`:* в `ddmin-runner.mjs` есть только плоский построчный `minimizeChunksParallel`.
  - *Скрытая цена:* лексический сканер скобок JS должен аккуратно обходить regex-литералы и шаблонные строки, иначе сам разделит код с ошибкой.
  - *Главный аргумент ПРОТИВ:* плоский `ddmin` уже справляется с небольшими текстовыми входами до 200 строк, поэтому `--mode hdd` и `--mode prompt-ablate` должны оставаться опциональными режимами без усложнения базового пути.
- **Как проверить:** юнит-тесты в `tests/` на минимизацию вложенного JSON (без невалидных промежуточных строк), JS-файла со строковыми `{}` и `SKILL.md` с `--pin-frontmatter`.
- **Источники (2025–2026):** *Hierarchical Delta Debugging (Misherghi & Su)*, *Perses Syntax-Guided Reduction*, исследования ICSE по дельта-абляции промптов по семантическим маркерам.

---

## 5. Отсеянные идеи и причины отказа (20 из 30 — 66.7%)

| ID | Суть отсеянного предложения | Причина отказа (Вердикт Фазы 4A/4B) |
| :--- | :--- | :--- |
| `core_routing_economy-1` | Pareto Primal-Dual Bandit с теневой ценой `lambda_t` и новым трекингом стоимости | Избыточная математическая надстройка над уже работающим Beta+EKF в `core/bayesian-router.mjs`; риск «разгонки» `lambda_t` на серии сложных задач; ~85% экономии даёт более простой `core_routing_economy-4`. |
| `core_routing_economy-3` | Агрессивное переписывание ранних шагов истории на каждом ходе (in-place masking) | Ломает тёплый префиксный кэш Gemini 4 (Invalidation Paradox); безопасная часть (удаление `Timestamp` в `buildCompactionDigest:L630`) перенесена в `core_routing_economy-4`, а дедупликация уже закрыта `read-dedup.mjs` + `obs-masker.mjs`. |
| `core_routing_economy-5` | Двухпроходный спекулятивный каскад `Hydrogen -> Neon` с автопереключением внутри хода | В AGY 2.35.2+ смена модели селектора применяется только со следующего хода (`Split-Turn Handoff`), а эскалация ошибок синтаксиса и микро-тестов уже закрыта `core/auto-verifier.mjs` и `cascade-state.json`. |
| `core_routing_economy-6` | Вынос 7 горячих JSON-состояний хуков в `core/state-wal-store.mjs` на `node:sqlite` | Короткоживущие CLI-процессы хуков при частом открытии/закрытии `-wal`/`-shm` на Windows создают конкуренцию дескрипторов с антивирусом и риск `EBUSY` в тестовых песочницах. |
| `mcp_agent_protocols-2` | Динамическое скрытие инструментов с `notifications/tools/list_changed` | По данным Wave 2 клиенты Cursor/Claude Desktop часто игнорируют `list_changed` поверх stdio, а динамическая мутация `tools/list` сбрасывает KV-кэш; безопасная часть с ресурсами `ram://` объединена с `mcp_agent_protocols-1`. |
| `mcp_agent_protocols-4` | `HandoffManifest` с запуском `git status` / SHA-снимков при каждом старте субагента | Ощутимая задержка `PreToolUse` (`>350 мс`) на крупных репозиториях Windows; сжатый контекст передачи уже реализован в `core/session-handoff.mjs` и `formatBlackboardForSubagent`. |
| `mcp_agent_protocols-5` | Вынос проверок из `core/hook-runner.mjs` (4595L) в новый `hook-policy-kernel.mjs` | Чрезмерный blast radius ради косметики: запись счётчиков `circuit-breaker` и `editGateWarned` даже при `deny` является намеренной защитой от зацикливания. |
| `mcp_agent_protocols-6` | Жёсткая изоляция путей воркеров Роя парсингом текста `brief` в `PreToolUse` | Парсинг путей из свободного текста `brief` хрупок и вызывает ложные блокировки на общих реэкспортах и тестах; `research`-субагенты уже изолированы хостом в read-only песочнице. |
| `local_ram_gpu_indexing-1` | Персистентное Merkle-дерево директорий поверх SQLite при прогреве RAM | `RamMemoryEngine` уже работает как тёплый демон с `fs.watch` и кэшем `ast_meta` по `sha1` в `core/sqlite-knowledge-hub.mjs`. |
| `local_ram_gpu_indexing-2` | 1-битный `RaBitQ` префильтр `Uint32Array` в `gpu-vector-skills.mjs` | Преждевременная оптимизация: текущий `Int8Array` (`i8bin-v2`) на 20 000 чанков занимает ~10 МБ ОЗУ (при бюджете 32 ГБ) и сканируется за `<4 мс` без потери Recall. |
| `local_ram_gpu_indexing-4` | Двухуровневый Parent-Child cAST-чанкинг для векторных эмбеддингов | Увеличивает число чанков и время GPU-эмбеддинга на `qwen3-embedding:4b` на 25–35%, при этом контекст родительского символа уже подаётся через `formatContextualHeader` и `ram_slice(skeleton: true)`. |
| `local_ram_gpu_indexing-6` | Многопроходный Map-Reduce дистиллятор длинных логов на локальной 9B LLM | Кратно увеличивает задержку и нагрузку на VRAM; очистка и дедупликация длинных логов уже выполняются за `0 мс / 0 VRAM` в `cpu-log-json-compressor.mjs` и `obs-masker.mjs` до одиночного вызова `gpu_distill`. |
| `panel_ui_ux-1` | 3-уровневый OpenTelemetry Span Waterfall Drawer внутри Progress HUD | Визуальный перегруз узкой боковой панели IDE (~320–420px) горизонтальными шкалами при наличии компактного трекера прогресса в `05-progress-hud.js`. |
| `panel_ui_ux-2` | Замена вкладок Guard Dock на единую ленту Management-by-Exception Digest | Дублирует уже существующее разделение режимов `Lite` / `Full` (`panelViewMode`) и сворачиваемые секции `04b-guard-dock.js`. |
| `panel_ui_ux-3` | Отдельная перестройка телеметрии на SSE в отрыве от UI-слоя | Объединена (`merge`) с `panel_ui_ux-5`, чтобы избежать разрозненных правок `server.mjs` и `02-telemetry-cards.js`. |
| `panel_ui_ux-6` | Выделение `00b-ui-store.js` pub/sub поверх vanilla JS + палитра `Ctrl+K` | Нарушает принцип `Simplicity First` (два параллельных механизма состояния в одном браузерном бандле), а сочетание `Ctrl+K` конфликтует с нативными хоткеями Antigravity / VS Code. |
| `skills_dx_automation-1` | Обёртка над внешним бинарником `ast-grep` (`sg`) в `ast-codemod-refactor` | Добавляет внешнюю бинарную зависимость в Windows-окружение, а предлагаемый JS-фолбэк дублирует `computeSymbolReplacement` в `core/diff-patcher.mjs`. |
| `skills_dx_automation-3` | Замороженный replay-бенчмарк `trace.json` с обязательным охватом всех 16 скиллов | Высокая хрупкость фикстур при изменении любых формулировок инструментов; коллизии триггеров и качество `SKILL.md` уже проверяются за `<150 мс` через `audit-skill.mjs`. |
| `skills_dx_automation-5` | Новый движок дифф-мутаций `diff-mutator.mjs` в `deep-stress-auditor` | Прямой дубль уже существующего модуля `core/cpu-mutation-guard.mjs` (391 строка, 6 мутационных операторов, Windows `junction`-песочницы, интеграция в `PostToolUse` и `mutation_guard_check`). |
| `skills_dx_automation-6` | Скрипт-прокладка `skill-task-runner.mjs` поверх `run-mega-diagnostic.mjs` | Лишняя обёртка (`shallow pass-through wrapper`); единый прогон проверок уже закрыт `scripts/run-mega-diagnostic.mjs` и `discoverImpactedTests` (`core/auto-verifier.mjs`). |
