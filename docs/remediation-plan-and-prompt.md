# План устранения проблем и промпты для исполнения (`The Tunnel v4.12.2`)

> **Источники аудита:**
> 1. Внешнее техническое ревью на чистом macOS-клоне (кросс-платформенные тесты, позиционирование `README.md`, размах vs глубина, 16 скиллов в одном репо, прозрачность выбора модели).
> 2. Внутренний аудит механик (`Анализ Механик Расширения И Оценка`, 2026-12-02): налог обвязки в хуках, ложный `[Semantic Skill Match]`, утечка протухшего контекста в `SessionStart`, монолиты, диета по телеметрии.
>
> **Принцип исполнения:** строго последовательными волнами. **Не смешивать** очистку логики, правки тестов/CI, вынос скиллов и распил монолитов в одном проходе. После каждой волны — прогон проверок, `node install.js` (при изменении кода плагина) и отдельный локальный коммит (`git add <files>`, без `git push`).

---

## 1. Верифицированная карта проблем

| # | Проблема | Источник | Подтверждённые точки в коде | Приоритет | Волна |
| :---: | :--- | :--- | :--- | :---: | :---: |
| 1 | `npm test` падает/отменяется на чистом macOS-клоне (`ERR_TEST_FAILURE: Promise resolution is still pending`, незакрытые хендлы/таймеры/серверы под `--test-concurrency=8`) | Внешнее ревью | `package.json` (`L9`), `tests/` (152 файла: 58 без `router-test-env.mjs`, 50 с HTTP-серверами, 36 с `RamMemoryEngine`/демоном, 16 с `fs.watch`/`setInterval`) | **P0** | Волна 1 |
| 2 | Отсутствует кросс-платформенный CI (`macOS` + `Linux` + `Windows`) | Внешнее ревью | `.github/workflows/` (сейчас только `update-models-catalog.yml`) | **P0** | Волна 1 |
| 3 | Дрейф `ui.html` ↔ `ui-src/*` ловится только падением теста до запуска `install.js` | Внутренний аудит | `package.json` (нет `build:ui` / `check:ui`), `scripts/build-panel-ui.mjs`, `core/panel-ui-builder.mjs` *(в `install.js:1240` вызов уже есть)* | **P0** | Волна 1 |
| 4 | Ложные `[Semantic Skill Match]` на `read_only`-запросах и несовместимом стеке (пример: слово «механики» в Node.js-репо триггерит `game-systems-architect`) | Внутренний аудит | `core/tool-pruner.mjs` (`L792-L816`) | **P0** | Волна 2 |
| 5 | Протухшие `[WAVE_LEASE:...]` и чужие задачи (`Shared Task Blackboard`) пролезают в `SessionStart` нового чата; нет жёсткого лимита на пролог | Внутренний аудит | `core/session-handoff.mjs` (`L1343-L1348`, TTL отключён при `hasPassport=true`), `core/execution-tracker.mjs` (`L689-L700`, cross-chat fallback), `core/hook-runner.mjs` (`L1445-L1520`) | **P0** | Волна 2 |
| 6 | Непрозрачность выбора модели со стороны пользователя (ощущение «4 конкурирующих слоёв»: `tool-pruner`, `bayesian-router`, `quota-pacer`, `circuit-breaker`) | Внешнее ревью | `core/tool-pruner.mjs` (`L1865-L1905`), `core/hook-runner.mjs` (`L1868-L1915`) | **P1** | Волна 2 |
| 7 | Жёсткий вынос 5 нишевых скиллов за пределы основного репозитория (вместо хранения в `skills/`) | Внешнее ревью + решение автора | `skills/` (`vj-video-fx-studio`, `programmatic-video-studio`, `binary-app-localizer`, `game-systems-architect`, `rd-innovation-harvester`), `core/tool-pruner.mjs`, `core/project-setup-recommender.mjs`, `sidecars/panel/lib/panel-state-skills.mjs`, `install.js`, 5 рендер-скриптов в `scripts/`, ~26 тест-файлов в `tests/` | **P1** | Волна 3 |
| 8 | Маркетинговый шум в `README.md` / `plugin.json`, рассинхрон счётчиков (`109` / `107` vs реальное число сьютов), не раскрыты ToS-безопасность и причина `zero-deps` | Внешнее ревью | `README.md` (`L6-L165`), `plugin.json` (`L5`) | **P1** | Волна 3 |
| 9 | Два переросших монолита затрудняют поддержку и ревью | Внутренний аудит | `core/hook-runner.mjs` (~5 415 L), `sidecars/panel/server.mjs` (~4 887 L) | **P2** | Волна 4 |
| 10 | Нет данных о реальной частоте срабатывания 74 модулей в `core/` за 30 дней | Внутренний аудит | `core/router-cli.mjs`, локальная телеметрия в `.cache` | **P2** | Волна 5 |

---

## 2. Что осознанно ОТСЕЯНО (Non-Goals — НЕ делать)

1. **Никаких npm-зависимостей, TypeScript, бандлеров, `ripgrep`/`tree-sitter` бинарников.** Zero-deps на Node.js `>=22` ESM — ключевое инженерное преимущество; вместо замены его нужно честно объяснить в `README.md`.
2. **Не дублировать вызов `buildPanelUi` в `install.js`.** Проверка кода показала, что `install.js:1240` уже вызывает `buildPanelUi({ repoRoot: resolvedSrc })`. Пробел только в `package.json` (`build:ui` / `check:ui`) и CI.
3. **Не вырезать хуки/роутинг из-за «риска ToS».** Плагин использует штатный API расширений Antigravity и работает в advisory-режиме (не обходит квоты и не подменяет запросы) — достаточно явно и спокойно зафиксировать это в `README.md`.
4. **Не резать превентивно `core/repo-mapper.mjs` и `core/task-progress.mjs`.** Распиливать их только по правилу бойскаута при следующей функциональной задаче в них.
5. **Не переписывать `sidecars/panel/ui-src/styles.css` и `08-mascot-tour.js`.** Перевести их в режим *bugfix-only*.
6. **Не удалять без бэкапа 5 выносимых скиллов.** Сначала перенести их (вместе с их выделенными тестами и рендер-скриптами) в отдельный соседний каталог-пакет `../antigravity-extra-skills/`, и только после верификации удалить из основного репо.
7. **Не трогать пользовательские настройки в `~/.gemini/config/plugins/antigravity-model-router/router-state.json`.** Дефолты менять только в шаблоне `./router-state.json` в корне репо.

---

## 3. Детальный план действий по волнам

### Волна 1 (P0): Кросс-платформенные зелёные тесты + CI + контроль сборки `ui.html`
- **Объём и модель:** `L` · `Neon · Высокий` или `Orchestrator (Neon · Высокий)`.
- **Задачи:**
  1. **Диагностика и починка висящих промисов и незакрытых хендлов в `tests/` и runtime:**
     - Прогнать `npm test` и провести аудит всех тест-файлов, оставляющих открытые `http.Server`, `fs.watch`, `setInterval`/`setTimeout`, `RamMemoryEngine` (фоновые вотчеры/таймеры) или не-await'нутые промисы (источник `ERR_TEST_FAILURE: Promise resolution is still pending` в Node 22/24 на macOS/Linux).
     - Проверить, что фоновые таймеры в `core/` и `sidecars/panel/server.mjs` корректно вызывают `.unref()` и очищаются в `close()`/`stop()`.
     - Подключить `tests/helpers/router-test-env.mjs` (`registerSuiteLifecycle`) ко всем тест-файлам из оставшихся `58`, которые касаются кэша, `process.env`, SQLite или временных директорий, чтобы исключить гонки под `--test-concurrency=8` на чистом клоне.
     - Убрать Windows-only допущения в кросс-платформенных тестах (`path.join`/`path.sep`, нормализация `\r\n`, отсутствие жёсткой завязки на PowerShell без fallback).
  2. **Скрипты сборки/проверки UI в `package.json`:**
     - Добавить `"build:ui": "node scripts/build-panel-ui.mjs"` и `"check:ui": "node scripts/build-panel-ui.mjs --check"` (добавить поддержку флага `--check` в `scripts/build-panel-ui.mjs`, вызывающего `buildPanelUi({ checkOnly: true })` с ненулевым exit code при дрейфе).
  3. **GitHub Actions CI (`.github/workflows/ci.yml`):**
     - Матрица ОС: `ubuntu-latest`, `macos-latest`, `windows-latest`; Node.js `22` (и `24` на `ubuntu-latest`).
     - Шаги: `npm run check:ui`, `npm test`, `npm run lint:skills`, `npm run audit:github`.
     - Триггеры: `push` (`main`), `pull_request`, `workflow_dispatch`.
- **Критерии приёмки:**
  - `npm test` проходит с `0 fail`, `0 cancelled` и завершается чисто без зависания процесса.
  - `npm run check:ui`, `npm run lint:skills`, `npm run audit:github` зелёные.
  - Валидный `.github/workflows/ci.yml`.

---

### Волна 2 (P0/P1): Снятие «налога обвязки» в хуках + прозрачность решений роутера
- **Объём и модель:** `M` · `Neon · Высокий` *(плотные файлы `>1500L`, прямое выполнение оптимально)*.
- **Задачи:**
  1. **Закрыть ложные `[Semantic Skill Match]` (`core/tool-pruner.mjs`):**
     - На `signals.isReadOnlyQuestion === true` подавлять автоматический `confidentSemanticSkills` (оставлять срабатывание только при явном упоминании slug/имени скилла в запросе).
     - Добавить легковесную проверку совместимости узкодоменных скиллов с паспортом проекта (`projectPassport.stack` / явные маркеры домена в промпте), чтобы нерелевантные скиллы не срабатывали на общих словах.
  2. **TTL и изоляция контекста в `SessionStart` (`core/session-handoff.mjs`, `core/execution-tracker.mjs`, `core/hook-runner.mjs`):**
     - В `core/session-handoff.mjs` (`L1343-L1348`): отделить постоянный `Project Passport` от динамического состояния предыдущего чата (`recentGoals`, `touchedFiles`, `rationales`, `anchoredLedger`). Применять жёсткий TTL (30 мин для `recentGoals`/`touchedFiles`) **независимо** от `hasPassport`.
     - Фильтровать служебные маркеры автономных прогонов (`[WAVE_LEASE:...]`, `Autonomous Fix Wave ...`) при сохранении и форматировании `recentGoals` и `Blackboard`, чтобы внутренние лизы воркеров не утекали в обычные пользовательские чаты.
     - В `core/execution-tracker.mjs` (`formatBlackboardForSubagent`, `L689-L700`): запретить подмешивать чужой `Shared Task Blackboard` в свежий `standalone`-чат (cross-chat workspace fallback разрешить только для `subagent`/`swarm_worker` и с TTL ≤ 30 мин).
     - В `core/hook-runner.mjs`: ввести жёсткий суммарный потолок символов на весь пролог `SessionStart` с приоритетом секций (правила → паспорт → актуальные pitfalls → свежий handoff → repoMap).
  3. **Единая 1-строчная объяснимость выбора модели (`core/tool-pruner.mjs`, `core/hook-runner.mjs`):**
     - Сформировать компактное поле `decisionWhy` (1 строка, например: `Why: 2 files, max 1509L (dense), fragile 75/100, risk=high -> Neon · High`), объединяющее вклад `3D Tensor`, `Bayesian fragility`, `QuotaPacer` и `CircuitBreaker` без дублирующего шума.
     - Пробросить `decisionWhy` в вывод `3D Triage` и рекомендацию модели.
- **Критерии приёмки:**
  - Регрессионные тесты в `tests/` подтверждают:
    - `read_only`-запрос с общими словами не триггерит ложный `[Semantic Skill Match]`;
    - при `hasPassport=true` протухший `Auto-Handoff` не инжектит старые задачи, а `[WAVE_LEASE:...]` отфильтровывается;
    - чужой `Shared Task Blackboard` не попадает в свежий `standalone`-чат;
    - пролог `SessionStart` не превышает лимит символов;
    - `decisionWhy` детерминированно объясняет выбор модели.
  - `npm test` зелёный.

---

### Волна 3 (P1): Жёсткий вынос 5 нишевых скиллов + де-хайп `README.md` и `plugin.json`
- **Объём и модель:** `L` · `Neon · Высокий` или `Orchestrator (Neon · Высокий)` *(высокий радиус связей: 5 папок скиллов + 4 core/sidecar файла + 5 скриптов + ~26 тест-файлов)*.
- **Список 5 выносимых скиллов (остаётся 11 чистых Core-скиллов):**
  - Выносим: `vj-video-fx-studio`, `programmatic-video-studio`, `binary-app-localizer`, `game-systems-architect`, `rd-innovation-harvester`.
  - Оставляем в ядре (11): `model-router`, `context-fork`, `deep-stress-auditor`, `ast-codemod-refactor`, `program-slicer-ocd`, `delta-bug-minimizer`, `skill-architect`, `github-publish-guard`, `ui-ux-design-system`, `playwright-cli`, `cli-anything-harness`.
- **Задачи:**
  1. **Безопасный экспорт в отдельный пакет-компаньон `../antigravity-extra-skills/`:**
     - Создать соседнюю папку `../antigravity-extra-skills/` (с минимальным `plugin.json`, `package.json`, `README.md`, `skills/`, `scripts/`, `tests/`), перенести туда 5 скиллов, привязанные к `programmatic-video-studio` рендер-скрипты (`scripts/render-promo-video.mjs`, `scripts/render-shorts-ru.mjs`, `scripts/render-showcase-8m-ru.mjs`, `scripts/showcase-8m-audio.mjs`, `scripts/lib/studio-sfx-library.mjs` — перепроверить, что не используются в основном CI/release-паке) и сугубо видео/R&D-тесты (например, `director-storyboard.test.mjs`, `motion-rig-kit.test.mjs`, `programmatic-video-studio-refactor.test.mjs`, `rd-innovation-harvester.test.mjs`, `shorts-20s-vo-sfx.test.mjs`, `showcase-8m-pipeline.test.mjs`, `video-pipeline-hardening.test.mjs`, `video-qa-preview.test.mjs`, `video-wave4-hybrid-showreel.test.mjs`, `wave-01..03/08/09-skills-*` — предварительно проверив каждый файл, чтобы не забрать тесты core-скиллов!).
     - Убедиться, что в `antigravity-model-router` после удаления папок из `skills/` не осталось битых импортов.
  2. **Очистка ссылок в коде и смешанных тестах основного репо:**
     - `core/tool-pruner.mjs`: убрать лексические правила для 5 вынесенных скиллов.
     - `core/project-setup-recommender.mjs` и `sidecars/panel/lib/panel-state-skills.mjs`: убрать хардкод-ссылки на 5 вынесенных скиллов (при этом панель по-прежнему динамически подхватывает любые установленные пользователем внешние скиллы).
     - `install.js`: проверить `purgeDuplicateGlobalSkills` / очистку осиротевших файлов — при обновлении плагина старые копии 5 скиллов из `plugins/antigravity-model-router/skills/` корректно удаляются, но **не трогаются**, если пользователь установил их в глобальный `~/.gemini/config/skills/` или отдельный плагин `antigravity-extra-skills`.
     - Обновить смешанные тесты (`tests/auto-skills.test.mjs`, `tests/router-gpu.test.mjs`, `tests/skills-audit-regressions.test.mjs`, `tests/skills-wave2f-p1-regressions.test.mjs`, `tests/swarm-skills-*.test.mjs`, `tests/v328-ecosystem-integrations.test.mjs`, `tests/v329-wave3.test.mjs`, `tests/wave1-skills-sec.test.mjs`, `tests/wave3f2-p2-regressions.test.mjs`, `tests/wave4-audit-regressions.test.mjs`, `tests/wave5-skills-scripts-media.test.mjs`, `tests/scripts-wave2g-p1-regressions.test.mjs`, `tests/wave1-scripts-p1-regressions.test.mjs`, `tests/wave2-scripts-p1-regressions.test.mjs`) — удалить проверки удалённых скиллов/скриптов, сохранив все проверки core-скиллов.
  3. **Перефокусировка `README.md` и `plugin.json`:**
     - На первый экран — **3 главные инженерные опоры**: (1) **In-RAM MCP Context Engine**, (2) **Shadow Worktree & Turn Time-Machine**, (3) **WebGL2 Interactive Project Map**, затем **Advisory Model Routing**.
     - Убрать маркетинговый шум и надутые ярлыки (`59 active guardrails`, `5-Contour Hybrid Guard Dock`, `Graphify v2`, `QuotaPacer v2` заменить на честные инженерные формулировки).
     - Синхронизировать реальное число скиллов (`11 built-in core skills`) и тест-сьютов (по факту после Волны 3; сверить с правилами `npm run audit:github`).
     - Добавить короткую секцию **«Architecture, Trade-offs & Safety»**:
       - **100% ToS-safe advisory layer:** работает через штатный API плагинов/хуков/MCP Antigravity, не обходит лимиты и не подменяет запросы.
       - **Why zero-deps instead of `ripgrep` / `tree-sitter`:** установка одной командой на Windows/macOS/Linux без сборки C++/Rust + `<1ms` RAM-срезы без спавна подпроцессов.
       - **Known trade-off:** API плагинов/sidecar Antigravity быстро развивается, поэтому ключевые контракты закрыты тестами и кросс-платформенным CI.
     - Упростить `description` в `plugin.json`.
- **Критерии приёмки:**
  - `../antigravity-extra-skills/` содержит все 5 вынесенных скиллов без потери файлов.
  - В основном репо `npm test`, `npm run lint:skills` (все 11 core-скиллов), `npm run audit:github`, `npm run check:ui` — **0 ошибок**.

---

### Волна 4 (P2): Strangler Fig распил 2 главных монолитов (строго 2 отдельных прохода!)
- **Объём и модель:** `L` на каждый подшаг · `Neon · Высокий` или `Orchestrator (Neon · Высокий)`.
- **Строгое правило:** чистый структурный рефакторинг с **нулевым** изменением поведения и 100% сохранением всех экспортируемых сигнатур.
- **Подшаг 4A — `core/hook-runner.mjs` (~5 415 L):**
  - Вынести обработчики хуков по естественным границам в `core/hooks/`:
    - `core/hooks/session-start.mjs`
    - `core/hooks/pre-invocation.mjs`
    - `core/hooks/pre-tool-use.mjs`
    - `core/hooks/post-tool-use.mjs`
    - `core/hooks/stop.mjs`
    - (при необходимости `core/hooks/shared.mjs` для общих хелперов/кэшей).
  - Оставить в `core/hook-runner.mjs` тонкий диспетчер и реэкспорт всех существующих функций (`handleSessionStart`, `handlePreInvocation`, `handlePreToolUse`, `handlePostToolUse`, `handleStop`, и т.д.).
- **Подшаг 4B — `sidecars/panel/server.mjs` (~4 887 L):**
  - Вынести HTTP-обработчики по доменам в `sidecars/panel/routes/` (`telemetry.mjs`, `config.mjs`, `gpu.mjs`, `skills.mjs`, `graph.mjs`, `composer.mjs`), оставив в `server.mjs` bootstrap, loopback/token/CSP middleware и таблицу маршрутов.
- **Критерии приёмки:** полный `npm test` зелёный отдельно после 4A и отдельно после 4B.

---

### Волна 5 (P2): «Диета по телеметрии» (учёт реальной пользы модулей за 30 дней)
- **Объём и модель:** `M` · `Hydrogen · Высокий` или `Neon · Высокий`.
- **Задачи:**
  1. Добавить лёгкий счётчик срабатываний фич/гардов (буферизация в памяти + редкий сброс в `.cache/feature-usage.json` через `atomicWriteJsonSync`, 0 новых зависимостей, 0 заметной задержки).
  2. Добавить команду `node core/router-cli.mjs usage-audit [--days 30] [--json]`, выводящую статистику срабатываний и кандидатов на отключение по умолчанию (всегда исключая защитные модули `security-guard.mjs`, `circuit-breaker.mjs`, `safe-json.mjs`, `shadow-guard.mjs`).
  3. Зафиксировать в `AGENTS.md` политику *bugfix-only* для `sidecars/panel/ui-src/styles.css` и `sidecars/panel/ui-src/js/08-mascot-tour.js`.
- **Критерии приёмки:** unit-тесты на счётчик и `usage-audit`, полный `npm test` зелёный.

---

## 4. Готовые промпты для запуска

### Вариант A — Мастер-промпт (Волны 1 → 2 → 3 последовательно с гейтами проверки)
> Рекомендуемая модель для запуска в новом чате: **`Neon · Высокий`** (или **`Orchestrator (Neon · Высокий)`**).

```markdown
Выполни план устранения проблем из `@docs/remediation-plan-and-prompt.md` — строго **Волны 1, 2 и 3** последовательно (Волны 4 и 5 в этом запуске НЕ трогать).

Жёсткие правила выполнения:
1. Соблюдай все инварианты из `AGENTS.md`: zero-deps Node.js >=22 ESM, никаких новых npm-зависимостей, не трогать боевой `~/.gemini/config/plugins/antigravity-model-router/router-state.json`, строго соблюдать раздел 2 «Отсеяно (Non-Goals)» из плана.
2. Иди строго по волнам (`1 -> 2 -> 3`). Не начинай следующую волну, пока текущая не прошла все проверки и не зафиксирована локальным коммитом.
3. **Волна 1 (Кросс-платформенные тесты + CI + `check:ui`):**
   - Прогони `npm test`, найди и устрани причины `ERR_TEST_FAILURE: Promise resolution is still pending`, незакрытых HTTP-серверов, `fs.watch`, `RamMemoryEngine`, `setInterval`/`setTimeout` и кросс-платформенных гонок под `--test-concurrency=8`.
   - Подключи `tests/helpers/router-test-env.mjs` везде, где тесты касаются кэша/env/SQLite/temp-директорий; проверь `.unref()` и `close()`/`stop()` в `after`/`finally`.
   - Добавь `build:ui` и `check:ui` в `package.json` (и `--check` в `scripts/build-panel-ui.mjs`, если отсутствует).
   - Создай `.github/workflows/ci.yml` для `ubuntu-latest`, `macos-latest`, `windows-latest` (`check:ui`, `npm test`, `lint:skills`, `audit:github`).
   - Проверь `npm test` (`0 fail`, `0 cancelled`), `npm run check:ui`. Сделай локальный коммит только по файлам Волны 1.
4. **Волна 2 (Гигиена хуков + TTL `SessionStart` + 1-строчная трасса `decisionWhy`):**
   - `core/tool-pruner.mjs`: подави авто-матч `confidentSemanticSkills` на `signals.isReadOnlyQuestion` (кроме явного упоминания скилла), добавь проверку совместимости доменных скиллов с паспортом проекта, добавь компактное 1-строчное объяснение `decisionWhy` в `3D Triage`.
   - `core/session-handoff.mjs`: применяй TTL к динамическому handoff (`recentGoals`, `touchedFiles`, `rationales`, `anchoredLedger`) независимо от `hasPassport`; фильтруй служебные префиксы `[WAVE_LEASE:...]`.
   - `core/execution-tracker.mjs` и `core/hook-runner.mjs`: запрети подмешивать чужой `Shared Task Blackboard` в свежий `standalone`-чат; введи жёсткий лимит символов на весь пролог `SessionStart`.
   - Напиши регрессионные тесты, прогони `npm test`, сделай локальный коммит только по файлам Волны 2.
5. **Волна 3 (Жёсткий вынос 5 нишевых скиллов + де-хайп `README.md` / `plugin.json`):**
   - Безопасно перенеси 5 скиллов (`vj-video-fx-studio`, `programmatic-video-studio`, `binary-app-localizer`, `game-systems-architect`, `rd-innovation-harvester`), их выделенные тесты и зависимые рендер-скрипты в отдельный соседний пакет `../antigravity-extra-skills/` (без потери кода!), затем удали из основного репо.
   - Очисти ссылки в `core/tool-pruner.mjs`, `core/project-setup-recommender.mjs`, `sidecars/panel/lib/panel-state-skills.mjs`, `install.js` (безопасная очистка осиротевших скиллов без удаления внешнего пакета) и в смешанных тестах из `tests/` (сохранив все проверки 11 core-скиллов).
   - Перефокусируй `README.md` и `plugin.json`: на первый экран — In-RAM MCP, Shadow Worktree / Time Machine, WebGL2 Project Map; убери маркетинговые счётчики; синхронизируй число скиллов (11) и сьютов; добавь честный блок «Architecture, Trade-offs & Safety» (ToS-safe advisory, причина zero-deps, эволюция API IDE).
   - Проверь `npm test`, `npm run lint:skills`, `npm run audit:github`, `npm run check:ui`, синхронизируй плагин через `node install.js` и сделай локальный коммит только по файлам Волны 3.
6. `git push` НЕ делать. В конце выдай краткий отчёт по каждой волне с результатами проверок и хешами коммитов.
```

---

### Вариант B — Автономные промпты для запуска волн по одной

#### Промпт для Волны 1 (Тесты, висящие промисы, `check:ui` и GitHub Actions CI)
> Модель: **`Neon · Высокий`** или **`Orchestrator (Neon · Высокий)`** (`L`).

```markdown
Выполни **только Волну 1** из `@docs/remediation-plan-and-prompt.md`:
1. Проведи аудит всех тест-файлов в `tests/` и runtime-модулей (`core/`, `sidecars/panel/server.mjs`) на незавершённые промисы (`ERR_TEST_FAILURE: Promise resolution is still pending`), незакрытые HTTP-серверы, `fs.watch`, `RamMemoryEngine`, `setInterval`/`setTimeout` и кросс-платформенные гонки под `node --test --test-concurrency=8`.
2. Подключи изоляцию `tests/helpers/router-test-env.mjs` везде, где тесты касаются кэша/env/SQLite/temp-директорий, и гарантируй чистый shutdown в `after`/`finally`.
3. Добавь в `package.json` скрипты `build:ui` и `check:ui` (и `--check` в `scripts/build-panel-ui.mjs` при необходимости).
4. Создай `.github/workflows/ci.yml` для `ubuntu-latest`, `macos-latest`, `windows-latest` (`check:ui`, `npm test`, `lint:skills`, `audit:github`).
5. Прогони `npm test`, `npm run check:ui`, `npm run lint:skills`, `npm run audit:github`, выполни `node install.js` и сделай локальный коммит только по изменённым файлам (без `git push`).
```

#### Промпт для Волны 2 (Ложные скиллы, TTL `SessionStart` и 1-строчная трасса роутера)
> Модель: **`Neon · Высокий`** (`M`).

```markdown
Выполни **только Волну 2** из `@docs/remediation-plan-and-prompt.md`:
1. `core/tool-pruner.mjs`: (a) отключи авто-матч `confidentSemanticSkills` на `signals.isReadOnlyQuestion` (кроме явного упоминания скилла в запросе); (b) добавь проверку совместимости доменных скиллов со стеком из `projectPassport` / маркерами промпта; (c) добавь компактную 1-строчную трассу `decisionWhy` в `3D Triage`.
2. `core/session-handoff.mjs`: отдели постоянный `Project Passport` от динамического handoff — применяй TTL к `recentGoals`/`touchedFiles`/`rationales`/`anchoredLedger` независимо от `hasPassport`, и вычищай служебные префиксы `[WAVE_LEASE:...]`.
3. `core/execution-tracker.mjs` и `core/hook-runner.mjs`: убери подмешивание чужого `Shared Task Blackboard` в свежий `standalone`-чат (cross-chat fallback только для `subagent`/`swarm_worker` с коротким TTL) и введи жёсткий лимит символов на весь пролог `SessionStart`.
4. Добавь регрессионные тесты в `tests/`, прогони их и `npm test`, выполни `node install.js` и сделай локальный коммит только по изменённым файлам (без `git push`).
```

#### Промпт для Волны 3 (Жёсткий вынос 5 нишевых скиллов + де-хайп `README.md` / `plugin.json`)
> Модель: **`Neon · Высокий`** или **`Orchestrator (Neon · Высокий)`** (`L`).

```markdown
Выполни **только Волну 3** из `@docs/remediation-plan-and-prompt.md`:
1. Перенеси 5 нишевых скиллов (`vj-video-fx-studio`, `programmatic-video-studio`, `binary-app-localizer`, `game-systems-architect`, `rd-innovation-harvester`), их выделенные тесты и привязанные к `programmatic-video-studio` рендер-скрипты из `scripts/` в отдельный соседний пакет `../antigravity-extra-skills/` (с минимальным `plugin.json`, `package.json`, `README.md`), после чего удали их из основного репозитория.
2. Почисти ссылки в `core/tool-pruner.mjs`, `core/project-setup-recommender.mjs`, `sidecars/panel/lib/panel-state-skills.mjs`, `install.js` и смешанных тестах в `tests/`, сохранив 100% проверок для оставшихся 11 core-скиллов.
3. Обнови `README.md` и `plugin.json`: вынеси на первый экран 3 реальные опоры (In-RAM MCP, Shadow Worktree / Time Machine, WebGL2 Project Map), убери маркетинговый шум и рассинхронизированные счётчики, добавь честный блок «Architecture, Trade-offs & Safety» (ToS-safe advisory layer, почему zero-deps вместо ripgrep/tree-sitter, риск эволюции API IDE).
4. Проверь `npm test`, `npm run lint:skills`, `npm run audit:github`, `npm run check:ui`, выполни `node install.js` и сделай локальный коммит только по изменённым файлам (без `git push`).
```

#### Промпт для Волны 4A (Распил `core/hook-runner.mjs` по Strangler Fig)
> Модель: **`Neon · Высокий`** (`L`).

```markdown
Выполни **только Подшаг 4A (Волна 4)** из `@docs/remediation-plan-and-prompt.md`:
Декомпозируй `core/hook-runner.mjs` методом Strangler Fig на тонкий диспетчер + 5 модулей в `core/hooks/` (`session-start.mjs`, `pre-invocation.mjs`, `pre-tool-use.mjs`, `post-tool-use.mjs`, `stop.mjs`, при необходимости `shared.mjs`).
Инварианты:
- 0 изменений внешнего поведения и 100% сохранение всех экспортируемых функций и сигнатур из `core/hook-runner.mjs`.
- Не смешивать с правками бизнес-логики или рефакторингом `sidecars/panel/server.mjs`.
- Проверить полным прогоном `npm test`, синхронизировать `node install.js` и сделать локальный коммит только по изменённым файлам (без `git push`).
```

#### Промпт для Волны 4B (Распил `sidecars/panel/server.mjs` по Strangler Fig)
> Модель: **`Neon · Высокий`** или **`Orchestrator (Neon · Высокий)`** (`L`).

```markdown
Выполни **только Подшаг 4B (Волна 4)** из `@docs/remediation-plan-and-prompt.md`:
Декомпозируй `sidecars/panel/server.mjs` методом Strangler Fig: вынеси HTTP-обработчики по доменам в `sidecars/panel/routes/` (`telemetry.mjs`, `config.mjs`, `gpu.mjs`, `skills.mjs`, `graph.mjs`, `composer.mjs`), оставив в `server.mjs` bootstrap, loopback/token/CSP middleware и таблицу маршрутов.
Инварианты:
- 0 изменений HTTP-контрактов, статусов, заголовков безопасности и экспортов `startSidecarPanel`.
- Проверить полным прогоном `npm test`, синхронизировать `node install.js` и сделать локальный коммит только по изменённым файлам (без `git push`).
```

#### Промпт для Волны 5 (Телеметрия реальной пользы модулей за 30 дней)
> Модель: **`Hydrogen · Высокий`** или **`Neon · Высокий`** (`M`).

```markdown
Выполни **только Волну 5** из `@docs/remediation-plan-and-prompt.md`:
1. Добавь лёгкий агрегированный счётчик реальных срабатываний модулей/гардов (буферизация в памяти + редкая запись в `.cache/feature-usage.json` через `atomicWriteJsonSync`, без новых зависимостей и без заметного overhead).
2. Добавь в `core/router-cli.mjs` команду `usage-audit [--days 30] [--json]`, которая выводит статистику использования и кандидатов на отключение по умолчанию (всегда исключая защитные модули `security-guard.mjs`, `circuit-breaker.mjs`, `safe-json.mjs`, `shadow-guard.mjs`).
3. Зафиксируй политику `bugfix-only` для `sidecars/panel/ui-src/styles.css` и `sidecars/panel/ui-src/js/08-mascot-tour.js` в `AGENTS.md`.
4. Напиши unit-тесты, прогони `npm test`, выполни `node install.js` и сделай локальный коммит только по изменённым файлам (без `git push`).
```
