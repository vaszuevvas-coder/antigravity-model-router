# R&D-отчёт: ИИ-графика, тренды анимации и режиссура видео для `programmatic-video-studio` (2026-11-29)

## 1. Сводка прогона

- **Спецификация задачи:** [2026-11-29-ai-video-animation-SPEC.md](./2026-11-29-ai-video-animation-SPEC.md)
- **Режим:** `deep` (5 специализированных треков, 2 волны веб-поиска, сверка с реальной кодовой базой и фильтр Скептичного Архитектора).
- **Воронка отбора:**
  - **30** первичных идей собрано (Wave 1, по 6 на каждый из 5 треков);
  - **15** приоритетных кандидатов углублено с бенчмарками, синергиями и краевыми случаями (Wave 2);
  - **10** консолидированных инженерных карточек принято (**33%**);
  - **20** отсеяно (**16** кросс-трековых дубликатов объединено в принятые карточки + **4** идеи жёстко отклонено фильтром анти-хайпа).
- **Техническая пометка по чекпоинтам:** Фазы 1–3 выполнены пайплайном `skills/rd-innovation-harvester/scripts/run-rd-harvester.py` (чекпоинты сохранены в `C:\Users\Vasili\.cache\rd-harvester\antigravity-model-router-20261129-230621`); Фазы 4–5 (сверка с кодом, двойная критика и синтез отчёта) проведены напрямую по сохранённым чекпоинтам после отказа агентов на `model="inherit"` в режиме Оркестратора.
- **2 реальных бага, выявленных при аудите текущего кода:**
  1. **`skills/programmatic-video-studio/scripts/motion-rig-kit.mjs` (`L754`, `L834`)**: несмотря на правило World-Space в `references/cinema-live-motion-playbook.md`, скаффолд до сих пор вычисляет координаты HUD через наивную 2D-формулу `targetX * z + tx` (`L754`) и рисует `rippleEl` на Layer 4 HUD (`L834`) вместо World-Space `#liveStage` + `#cursorAnchorPin.getBoundingClientRect()`. Из-за этого при 3D-наклонах `rotateX/rotateY` и отъездах камеры обводки и клики съезжают с кнопок.
  2. **`skills/programmatic-video-studio/scripts/lint-video-composition.mjs` (`L473–474`)**: функция `captureHtmlTimelineSnapshots()` запускает Chromium/Edge с флагами `--headless --disable-gpu` (в Chromium 130+ на Windows это даёт чёрные кадры для WebGL2/Three.js-шейдеров), открывает отдельный процесс браузера на каждый таймкод и не дожидается `window.__seekAsync(t)` для синхронизации `<video>` и шейдеров.

---

## 2. Текущая карта возможностей и двухуровневая матрица стека (Tier 1 vs Tier 2)

### Что уже есть в репозитории (не дублируем)
- В `skills/programmatic-video-studio/` уже работают: архитектура 4-слойного рига `#liveStage`, бесплатные плагины GSAP 3, бюджет кадров `40 / 35 / 25`, интеграция с `scripts/lib/gemini-media-engine.mjs` (`gemini-3.8-flash-tts` single-take с `atempo = 1.000`, `lyria-3.5`), а также `compose-video-sfx.mjs` (3D-панорамирование, round-robin вариативность, микширование FFmpeg `-16/-14 LUFS`, безопасный Windows-резолвер `.cmd/.bat` без `shell: true`).
- В соседних модулях есть готовые узлы для переиспользования:
  - `skills/ui-ux-design-system/scripts/audit-ui.mjs`: zero-dep CDP WebSocket-драйвер (`auditUiViewports`, Windows `taskkill /PID /T /F`), `auditUiContent`, `computeWcagContrastRatio` и стоп-лист «ИИ-пластика» (`cliche-ai-gradient`, `legacy-preset-clone`, `motion-scale-zero`).
  - `skills/ui-ux-design-system/scripts/build-showroom.mjs`: `findHeadlessBrowserExecutable`, изолированный `<iframe sandbox="allow-scripts" srcdoc="...">`, `escapeSrcdoc`, `safeJsonForScript`, контракт `postMessage` (`REPLAY` / `SPEED`).
  - `core/hardware-profiler.mjs` и `core/gpu/gpu-shared-state.mjs`: профилирование GPU (`16 ГБ VRAM`) и механизм выгрузки/прерывания фоновой GPU-нагрузки (`preemptBackgroundGpuWork`), критичный при запуске локального рендера рядом с Ollama.

### Двухуровневая матрица производства видео (Tier 1 vs Tier 2)

| Уровень | Инструмент / Движок | Лучшее применение (4×4) | Цена / Лицензия | Требования к VRAM / Железу | Детерминизм и риски |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier 1 (Ядро)** | **HyperFrames / HTML + GSAP 3** | SaaS UI-промо, Bento-морфы, `editorial-doc-map`, Shorts | `$0` (Apache-2.0 / GSAP бесплатно) | `0 ГБ VRAM` (CPU + Chromium) | 100% покадровый детерминизм через `seek(t)`. Нужен фикс World-Space проекции (`QW-1`) |
| **Tier 1 (Ядро)** | **Three.js / WebGL2 (`#version 300 es`)** | Процедурные шейдеры, 3D-частицы, объёмные карты, SVG-to-3D | `$0` (MIT) | Минимально (SwiftShader или GPU) | 100% при привязке к `uTime`/`uFrame` (запрет `rAF`). В Windows headless нужен `--use-angle=swiftshader` |
| **Tier 1 (Ядро)** | **Remotion / Motion Canvas** | React UI-экосистемы, сложные диаграммы, motion blur | `$0` для индивидуалов / MIT (Motion Canvas); Remotion платный для команд >3 | CPU + Chromium/FFmpeg | У Motion Canvas штатный рендер через Vite dev-server; для headless CLI нужен Playwright-мост |
| **Tier 1 (Ядро)** | **Blender Python CLI (`-b -P`) & Manim CLI (`-t`)** | 3D-сцены, clay/depth/alpha пассы, математическая графика | `$0` (GPL / MIT) | CPU / 4–8 ГБ VRAM (Cycles/EEVEE) | 100% детерминизм (`film_transparent=True`). На Windows Manim без MiKTeX падает на `MathTex` (для текста безопаснее `Text` / SVG) |
| **Tier 1 (Медиа)** | **Gemini Media Stack (`gemini-omni-1.2-flash`, Imagen, `gemini-3.8-flash-tts`, `lyria-3.5`)** | Генеративный B-roll, иллюстрации, однодублевая озвучка, музыка | По API-ключам Google Gemini (`scripts/lib/gemini-media-engine.mjs`) | `0 ГБ VRAM` (облако) | Высокое качество без сторонних подписок; для речи строго `atempo <= 1.02` |
| **Tier 2 (Про)** | **ComfyUI (локально, 16 ГБ VRAM)** | `LTX-Video / LTX-2.x` FP8, `Wan 2.1` FP8/GGUF, `HunyuanVideo` FP8 + VAE Tiling | `$0` (OSS) | **Впритык в 16 ГБ VRAM** (~0.7–1.8 с/кадр для 720p LTX) | Конфликт VRAM с Ollama (`gemma4:12b`); длина клипа в LTX-2.x строго `(N * 8) + 1` (25, 49, 73, 97, 121), иначе OOM на 3D VAE |
| **Tier 2 (Про)** | **Rive State Machines** | Интерактивные персонажи, иконки и реактивные векторные сцены | Бесплатный рантайм / платная IDE для команд | `0 ГБ VRAM` | В оффлайн-видео требует ручного степпинга `advance(dt)` вместо внутреннего `rAF`-цикла |
| **Tier 2 (Про)** | **Облачные видео-API (Veo 3.1, Runway Gen-4.5, Kling)** | Кинематографичный B-roll сложной физики и людей | `Veo 3.1` `~$0.40/s`, `Veo 3.1 Fast` `~$0.15/s`, `Runway Gen-4.5` `~$0.12/s`, `Kling` `~$0.09–0.20+/s` | `0 ГБ VRAM` (облако) | Высокая цена за итерации; риск несогласованного стиля; обязателен предварительный расчёт бюджета (`--estimate-cost`) |

---

## 3. Сводная матрица приоритетов

| ID | Категория | Идея | Эффект | Объём | Риск | Ключевые файлы |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `QW-1` | Quick Wins | Фикс World-Space дрейфа (`L754`/`L834`) + 12 принципов физики и velocity blur | Критический | M | Низкий | `skills/programmatic-video-studio/scripts/motion-rig-kit.mjs`, `references/motion-choreography-camera.md` |
| `QW-2` | Quick Wins | Матрица стека Tier 1 vs Tier 2 (лимиты 16 ГБ VRAM, цены API, профиль железа) | Высокий | S | Низкий | `skills/programmatic-video-studio/references/tier-stack-cost-vram-matrix.md`, `SKILL.md` |
| `QW-3` | Quick Wins | Апгрейд `lint-video-composition.mjs` (SwiftShader WebGL2, `__seekAsync`, анти-ИИ-пластик из `audit-ui.mjs`, пороги удержания) | Критический | M | Низкий | `skills/programmatic-video-studio/scripts/lint-video-composition.mjs`, `references/retention-and-metaphor-rules.md` |
| `CA-1` | Core Architecture | Единый декларативный `Storyboard / Director JSON` и компилятор `16:9 + 9:16` с контролем `atempo` и J/L-cut | Критический | L | Средний | `skills/programmatic-video-studio/scripts/director-storyboard.mjs`, `references/director-storyboard-schema.md`, `compose-video-sfx.mjs` |
| `CA-2` | Core Architecture | Двухуровневый QA-контур: односессионный CDP-зонд + `node:zlib` diff + VLM-рубрика с визуальными якорями | Критический | L | Средний | `skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs`, `references/vlm-qa-rubric.md`, `lint-video-composition.mjs` |
| `CA-3` | Core Architecture | Гибридный композитинг B-roll (`RGB + Matte -> VP9 Alpha`) и Headless `--json` CLI для Blender / Manim | Высокий | M–L | Средний | `skills/programmatic-video-studio/references/hybrid-broll-compositing.md`, `references/blender-manim-cli-pipeline.md`, `skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs` |
| `UX-1` | UI/UX | Интерактивный CSP-безопасный предпросмотр анимаций прямо в чате через Generative UI (`<agent-embed>`) | Высокий | M | Низкий | `skills/programmatic-video-studio/scripts/build-video-preview.mjs`, `skills/ui-ux-design-system/scripts/build-showroom.mjs`, `SKILL.md` |
| `UX-2` | UI/UX | Библиотека модульных архетипов сцен 4×4 (`apple-bento-morph`, `editorial-doc-map`, `webgl-shader-stage`, `hybrid-broll-overlay`) | Высокий | L | Средний | `skills/programmatic-video-studio/scripts/motion-rig-kit.mjs`, `references/archetypes-catalog.md`, `references/editorial-doc-motion.md` |
| `IB-1` | Innovative Bets | Seek-детерминированные WebGL2 / Three.js шейдеры (`#version 300 es`, `uFrame`) и SVG-to-3D морфинг | Средний-высокий | M | Средний | `skills/programmatic-video-studio/references/webgl-shaders-svg-morph.md`, `tests/motion-rig-kit.test.mjs` |
| `IB-2` | Innovative Bets | Rive State Machines (`advance(dt)`) и опциональный ComfyUI-мост с координацией 16 ГБ VRAM через `gpu-shared-state.mjs` | Средний-высокий | M | Средний-высокий | `skills/cli-anything-harness/references/media-render-harnesses.md`, `core/gpu/gpu-shared-state.mjs` |

---

## 4. Детальные инженерные карточки принятых идей

### Quick Wins

#### `QW-1`: Фикс World-Space дрейфа и физическое ядро 12 принципов Диснея
- **Проблема:** в `skills/programmatic-video-studio/scripts/motion-rig-kit.mjs` (`L754`, `L834`) проекция курсора и клик-риплов до сих пор вычисляется линейной 2D-формулой `targetX * z + tx` на Layer 4 HUD вместо World-Space `#liveStage` и `#cursorAnchorPin.getBoundingClientRect()`. Кроме того, отсутствуют программные примитивы профессиональных принципов анимации (подготовка к действию, перелёт, затухание, сжатие-растяжение, оптический velocity-coupled blur).
- **Решение:**
  1. Перенести `#worldHoverRing` и `#worldClickRipple` внутрь `#liveStage` (Layer 3), а координаты Layer 4 курсора вычислять через `#cursorAnchorPin.getBoundingClientRect()` (математически `0.00 px` дрейфа при любых `rotateX/rotateY` и зумах).
  2. Добавить в `motion-rig-kit.mjs` детерминированные чистые функции физики по кадру `t`: `disneyAnticipationStretch(t, start, dur)` (обратный микро-откат `-6%` перед рывком + `squash & stretch` с сохранением площади `sx * sy = 1`), `underdampedSpring(t, stiffness, damping, overshoot)` (дозированный `overshoot` без бесконечной болтанки), `staggerWave(index, baseT, step)` (волновой каскад) и `computeVelocityBlurPx(prevVal, nextVal, dt)` (оптический directional blur на пике скорости `whip-pan`).
- **Ключевые файлы:** `skills/programmatic-video-studio/scripts/motion-rig-kit.mjs`, `skills/programmatic-video-studio/references/motion-choreography-camera.md`, `tests/motion-rig-kit.test.mjs`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* устраняет реальный визуальный брак (съезжающие обводки) и «роботизированную линейность» кривых движения.
  2. *Аналог:* в `references/cinema-live-motion-playbook.md` это уже описано текстом, но в коде `motion-rig-kit.mjs` до сих пор не реализовано.
  3. *Скрытая цена:* ~80–120 строк чистой математики без зависимостей; `0` мс оверхеда.
  4. *Аргумент против:* чрезмерный `squash & stretch` портит строгие корпоративные UI-кнопки в стиле Linear/Apple — поэтому в пресетах нужно ограничить деформацию для UI-элементов и включать её прежде всего в инфографике/эксплейнерах.
- **Верификация:** `node --test tests/motion-rig-kit.test.mjs` + проверка смещения курсора и рипла при `rotateX(9deg) rotateY(-11deg)` (ошибка проекции `< 1 px`).

#### `QW-2`: Авторитетная матрица стека Tier 1 vs Tier 2 (`16 ГБ VRAM` / цены API)
- **Проблема:** в `references/motion-choreography-camera.md` сравниваются только HyperFrames, Remotion и Motion Canvas — нет честной карты выбора между бесплатным детерминированным ядром (включая Blender/Manim CLI), локальным ComfyUI на 16 ГБ VRAM и платными облачными видео-моделями.
- **Решение:** создать `skills/programmatic-video-studio/references/tier-stack-cost-vram-matrix.md` с маршрутизацией по умолчанию на Tier 1 (`$0`, 100% детерминизм) и явным контролем Tier 2: таблицей стоимости за секунду генерации (`Runway Gen-4.5`, `Veo 3.1`, `Kling`), правилом кратности кадров `(N * 8) + 1` для `LTX-2.x` на 16 ГБ VRAM и требованием выгрузки моделей Ollama перед локальным диффузионным видеорендером.
- **Ключевые файлы:** `skills/programmatic-video-studio/references/tier-stack-cost-vram-matrix.md`, `skills/programmatic-video-studio/SKILL.md`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* предотвращает дорогостоящие попытки генерировать интерфейс/типографику через облачные видео-API или ловить OOM на 16 ГБ карте.
  2. *Аналог:* единой таблицы по гибридному видеостеку в `skills/` пока нет.
  3. *Скрытая цена:* один компактный справочник (~120 строк), не нагружающий контекст при пошаговом чтении.
  4. *Аргумент против:* цены и названия версий видео-API быстро устаревают — нужно помечать дату актуальности (`2026-11`) и держать формулы расчёта настраиваемыми через флаги/конфиг.
- **Верификация:** `node skills/skill-architect/scripts/audit-skill.mjs skills/programmatic-video-studio`.

#### `QW-3`: Апгрейд `lint-video-composition.mjs` (WebGL2 SwiftShader + анти-ИИ-пластик + пороги удержания)
- **Проблема:** текущий линтер запускает браузер с `--disable-gpu` (ломает WebGL2), не синхронизирует `window.__seekAsync(t)`, не проверяет контраст/клише «ИИ-пластика» и не ловит режиссёрские провалы удержания (статичные экраны `> 3.2с`, «слайды со стенами текста» `> 18` слов, линейные изинги).
- **Решение:**
  1. Обновить флаги Chromium в `lint-video-composition.mjs` на `--headless=new --use-angle=swiftshader --enable-unsafe-swiftshader --enable-webgl` и вызывать `await window.__seekAsync?.(t)` перед снятием кадра.
  2. Переиспользовать `auditUiContent` и `computeWcagContrastRatio` из `skills/ui-ux-design-system/scripts/audit-ui.mjs`, добавив временны́е проверки: запрет `linear` для hero-движений, запрет `scale(0)` попов, обязательный `tabular-nums` для счётчиков-одометров, лимит статичного интервала (`<= 2.2с` для `9:16` Shorts и `<= 3.2с` для `16:9`, с исключением для `essay_explainer`, если внутри сцены есть `>= 2` сдвигов камеры/DrawSVG).
  3. Зафиксировать пороги хука `0–3с`, `J/L-cut` и правила визуальных метафор в `references/retention-and-metaphor-rules.md`.
- **Ключевые файлы:** `skills/programmatic-video-studio/scripts/lint-video-composition.mjs`, `skills/ui-ux-design-system/scripts/audit-ui.mjs`, `skills/programmatic-video-studio/references/retention-and-metaphor-rules.md`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* гарантирует работоспособность WebGL2-сцен на Windows и отсекает дешёвые «слайдшоу» до дорогого рендера.
  2. *Аналог:* правила анти-пластика уже написаны в `audit-ui.mjs`, но не подключены к видеолинтеру.
  3. *Скрытая цена:* переиспользование существующего экспорта не плодит дубликатов; возможны ложные срабатывания на длинных документальных картах — решается явным исключением по наличию микро-движений камеры.
  4. *Аргумент против:* жёсткие числовые пороги ритма могут мешать намеренным «дышащим» паузам в эссе — значит, режиссёрские предупреждения должны иметь уровень `warning` или отключаться флагом `--format essay`.
- **Верификация:** `node --test tests/motion-rig-kit.test.mjs tests/skills-audit-regressions.test.mjs`.

---

### Core Architecture

#### `CA-1`: Единый декларативный `Storyboard / Director JSON` и компилятор `16:9 + 9:16`
- **Проблема:** `motion-rig-kit.mjs` собирает одиночные шаблоны по CLI-флагам, а таймкоды речи в проектных скриптах вроде `render-shorts-ru.mjs` задаются вручную. Отсутствует единое промежуточное представление (IR), которое превращает сценарий в согласованные `16:9` и `9:16` композиции, таймлайны SFX и бюджет слов под озвучку.
- **Решение:** по архитектуре `Anim-Director` (SIGGRAPH Asia 2024) и `AniMaker` (SIGGRAPH Asia 2025) ввести каноническую схему `references/director-storyboard-schema.md` и единственный CLI-компилятор `scripts/director-storyboard.mjs`:
  - Поддерживает матрицу **4 формата × 4 эстетики** (`product-demo`, `viral-shorts`, `youtube-essay`, `cinema-promo` × `apple_bento`, `vox_editorial`, `webgl_rive_3d`, `hybrid_broll`).
  - В каждой сцене хранит: `visualMetaphor` (что показываем метафорой вместо текста), `cameraPlan`, `transition` (`j-cut` / `l-cut` / `match-cut` / `whip-pan` с `audioLeadMs`/`audioTailMs`), `voiceover` с проверкой `cadenceWps` и блокировкой `atempo > 1.02`, а также `brollPrompt` (Tier 1/2) и `sfxCues` с прямым экспортом в `compose-video-sfx.mjs`.
  - Компилирует **один** JSON сразу в два адаптированных таргета (`1920×1080` и `1080×1920`) с разными `safeZone` и `zoomCeiling`, плюс поддерживает `--estimate-cost`.
- **Ключевые файлы:** `skills/programmatic-video-studio/references/director-storyboard-schema.md`, `skills/programmatic-video-studio/scripts/director-storyboard.mjs`, `skills/programmatic-video-studio/scripts/motion-rig-kit.mjs`, `skills/programmatic-video-studio/scripts/compose-video-sfx.mjs`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* объединяет сценарий, режиссуру, удержание, озвучку и SFX в одном детерминированном контракте.
  2. *Аналог:* в текущем репо раскадровки как кода нет — есть только низкоуровневый скаффолд отдельной сцены.
  3. *Скрытая цена:* добавляет новый слой абстракции (~350–450 строк компилятора + JSON-схема), который придётся поддерживать при добавлении новых архетипов.
  4. *Аргумент против:* для одноразовой 5-секундной анимации проще вызвать `motion-rig-kit.mjs` напрямую — поэтому `motion-rig-kit.mjs` остаётся базовым низкоуровневым движком, а `director-storyboard.mjs` работает поверх него для полноценных роликов.
- **Верификация:** юнит-тест компиляции одного `storyboard.json` в два валидных HTML (`16:9` и `9:16`) + `cues.json`, проходящих `lint-video-composition.mjs` и `compose-video-sfx.mjs`.

#### `CA-2`: Замкнутый цикл визуального QA (CDP-зонд + `node:zlib` diff + VLM-рубрика)
- **Проблема:** `lint-video-composition.mjs` сейчас открывает отдельный браузер на каждый кадр, но не проверяет реальные наложения текста/выход элементов за `safeZone`, не отфильтровывает дублирующиеся кадры и не формирует структурированный пакет для визуальной самокритики мультимодальной моделью (VLM).
- **Решение:** опираясь на данные `MotionGraphicsBench` (Stanford & Figma, arXiv Nov 2026: программные проверки дают `93.3%` совпадения с людьми против `83.3%` у голого VLM-судьи), `BIRCH` (ACL 2026: заземление VLM на программные якоря) и `ManimCode` (arXiv Nov 2026: цикл *Code-Render-Critique-Patch* даёт `96.6–97.0%` успешных рендеров), построить двухуровневый контур в `scripts/inspect-video-keyframes.mjs`:
  - **Уровень A (Детерминированный, `$0`, одна сессия CDP):** переиспользовать `sendCdpCommand` и Windows-безопасную очистку из `audit-ui.mjs`, пройти по точкам перегиба таймлайна, замерить реальные `getBoundingClientRect()` (коллизии подписей, выход за `safeZone`, `0 px` дрейфа `#cursorAnchorPin`, пустые WebGL-канвасы) и отсеять статичные кадры-дубликаты по попиксельной разнице через встроенный `node:zlib` (ноль внешних npm-пакетов!).
  - **Уровень B (VLM-рубрика для агента):** флаг `--vlm-rubric` в `lint-video-composition.mjs` упаковывает уникальные ключевые кадры + нормализованные якоря `[ymin, xmin, ymax, xmax]` + список находок Уровня A в единый промпт-пакет по рубрике `references/vlm-qa-rubric.md`, чтобы сам ведущий агент (или нативный VLM) критиковал и патчил сцену **до** кодирования MP4.
- **Ключевые файлы:** `skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs`, `skills/programmatic-video-studio/scripts/lint-video-composition.mjs`, `skills/programmatic-video-studio/references/vlm-qa-rubric.md`, `skills/ui-ux-design-system/scripts/audit-ui.mjs`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* ловит перекрытия, вылет за границы экрана, чёрные WebGL-кадры и визуальный мусор до долгого рендера MP4.
  2. *Аналог:* в `audit-ui.mjs` уже есть CDP-транспорт, но нет покадрового временного зонда и `node:zlib` дедупликации.
  3. *Скрытая цена:* парсинг PNG вручную на `node:zlib` требует аккуратной обработки фильтров PNG (`Sub/Up/Avg/Paeth`), а запуск Chromium добавляет 2–4 секунды на проверку.
  4. *Аргумент против:* запускать полную VLM-критику на каждой мелкой правке долго и дорого по токенам — поэтому Уровень A работает по умолчанию, а `--vlm-rubric` вызывается перед финальным экспортом или по запросу.
- **Верификация:** тест на синтетических сценах с намеренным выходом элемента за `safeZone` и перекрытием субтитров, плюс тест `node:zlib` дедупликации статичных кадров.

#### `CA-3`: Гибридный композитинг ИИ B-roll + вектор и Headless `--json` CLI для Blender / Manim
- **Проблема:** вставки генеративного видео (Omni / Veo / ComfyUI) часто выглядят чужеродными на фоне векторной графики и интерфейса, а вызов Blender/Manim или `FFmpeg xfade` на Windows падает из-за несовпадения VFR-частоты кадров, потери альфа-канала в VP9 и пробелов в путях.
- **Решение:**
  1. Задокументировать и поддержать в `references/hybrid-broll-compositing.md` пайплайн бесшовного композитинга: извлечение маски + `alphamerge` -> `WebM VP9` с обязательным `-pix_fmt yuva420p -auto-alt-ref 0` (без `-auto-alt-ref 0` Chromium на Windows теряет прозрачность альфы), нормализация разнородных потоков (`scale=W:H,fps=FPS,setsar=1`) перед `xfade`, цветокоррекция/зерно поверх границы стыка (`match-cut` по движению камеры).
  2. Добавить гайд `references/blender-manim-cli-pipeline.md` и профиль видео-харнесса в `skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs` для headless `blender -b --python-exit-code 1 -P ...` (`film_transparent = True`, JSON-экспорт матрицы камеры для привязки 2D HUD) и `manim -t` с Windows-безопасным `execFileSync` (без `shell: true`) и предупреждением про MiKTeX при использовании `MathTex`.
- **Ключевые файлы:** `skills/programmatic-video-studio/references/hybrid-broll-compositing.md`, `skills/programmatic-video-studio/references/blender-manim-cli-pipeline.md`, `skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* связывает 3D/математику/генеративный B-roll с HTML/GSAP-композициями без «пластиковых» границ и падений FFmpeg на Windows.
  2. *Аналог:* `cli-anything-harness` уже генерирует `--json` обёртки для GUI-софта, но не имеет видео-профиля под Blender/Manim.
  3. *Скрытая цена:* требует наличия установленных `blender` или `manim` у пользователя для соответствующих сцен (поэтому обязательно мягкое обнаружение через preflight с фоллбэком на Three.js/SVG).
  4. *Аргумент против:* не стоит зашивать обязательный вызов Blender/Manim в основной рантайм — это именно опциональный мост через готовый CLI-харнесс.
- **Верификация:** проверка генерации харнесса в `cli-anything-harness` и валидация FFmpeg-команд (`alphamerge` + `yuva420p` + `scale/fps/setsar`) в тестах.

---

### UI/UX

#### `UX-1`: Интерактивный CSP-безопасный предпросмотр анимаций прямо в чате (`<agent-embed>`)
- **Проблема:** чтобы увидеть, как двигается сгенерированная анимация, пользователь сейчас должен отдельно открывать локальный HTML-файл или ждать рендера MP4.
- **Решение:** создать `skills/programmatic-video-studio/scripts/build-video-preview.mjs` на базе проверенных паттернов `skills/ui-ux-design-system/scripts/build-showroom.mjs`:
  - Генерирует компактный inline-плеер строго под ограничения `<agent-embed>` (`<= 450 px` высоты, без `100vh`/`h-screen`, только разрешённый gstatic Tailwind + встроенный автономный JS, полная поддержка тем хоста через `var(--card)` / `var(--foreground)` и `themechange` для `<canvas>`).
  - Внутри изолированного `<iframe sandbox="allow-scripts" srcdoc="...">` (через `escapeSrcdoc`) крутится реальная композиция (`window.__timelines[id]`), а внешний тулбар даёт скраббер таймлайна, `Play/Pause`, скорость (`0.5x / 1x / 2x`), переключатель `16:9 ↔ 9:16` с авто-масштабированием `ResizeObserver` и показ сетки `safeZone` через строго валидированный `postMessage` (`SEEK | PLAY | PAUSE | SPEED | ASPECT | MASKS`).
- **Ключевые файлы:** `skills/programmatic-video-studio/scripts/build-video-preview.mjs`, `skills/ui-ux-design-system/scripts/build-showroom.mjs`, `skills/programmatic-video-studio/SKILL.md`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* позволяет утверждать тайминги, физику и композицию за секунды прямо в диалоге, не дожидаясь кодирования видео.
  2. *Аналог:* `build-showroom.mjs` уже решает `srcdoc` и `REPLAY/SPEED` для UI-витрин, но рассчитан на полноэкранный HTML, а не на жёсткий лимит `<= 450 px` чатового виджета.
  3. *Скрытая цена:* требуется аккуратный пересчёт масштаба `1920×1080` и `1080×1920` внутрь компактного окна, а также запрет внешних CDN для GSAP (поддержка встроенного лёгкого контроллера `window.__timelines` из `motion-rig-kit.mjs`).
  4. *Аргумент против:* нельзя ломать существующие тесты `build-showroom.mjs` — новый генератор должен жить в отдельном лёгком скрипте или расширять `postMessage`-контракт строго обратно совместимо.
- **Верификация:** генерация preview HTML и проверка соблюдения CSP/высоты (`<= 450 px`, отсутствие `100vh` и внешних CDN) + прогон существующих тестов showroom.

#### `UX-2`: Библиотека модульных архетипов сцен 4×4 (`Apple Bento`, `Vox Editorial`, `WebGL`, `B-roll`)
- **Проблема:** в `motion-rig-kit.mjs` сейчас только 3 архетипа (`ui-spotlight`, `before-after`, `feature-tour`) и 2 темы — нет готовых кирпичиков для YouTube-эссе (Vox/Kurzgesagt/Ali Abdaal), Bento-презентаций Apple/Linear/Stripe и гибридных B-roll сцен.
- **Решение:** расширить `ARCHETYPES` и `THEMES` в `motion-rig-kit.mjs` (сразу на исправленном World-Space риге из `QW-1`) и описать каталог в `references/archetypes-catalog.md` + `references/editorial-doc-motion.md`:
  1. `apple-bento-morph`: тактильные бенто-ячейки с FLIP-перестроением, анимацией осей вариативных шрифтов и деликатным зерном плёнки;
  2. `editorial-doc-map`: 3-слойная SVG-карта/таймлайн с `translate3d`-параллаксом, векторными маршрутами на `stroke-dashoffset` и бумажно-редакционной фактурой в духе Vox/Kurzgesagt;
  3. `webgl-shader-stage`: сцена с процедурным WebGL2-фоном/частицами под типографикой и UI;
  4. `hybrid-broll-overlay`: сцена-шаблон для наложения чёткой векторной графики и титров поверх `<video>`-подложки (синхронизированной через `window.__seekAsync`).
- **Ключевые файлы:** `skills/programmatic-video-studio/scripts/motion-rig-kit.mjs`, `skills/programmatic-video-studio/references/archetypes-catalog.md`, `skills/programmatic-video-studio/references/editorial-doc-motion.md`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* закрывает все 4 целевых формата и 4 эстетики переиспользуемыми проверенными шаблонами вместо генерации каждого ролика с нуля.
  2. *Аналог:* текущие 3 архетипа покрывают только SaaS UI-промо.
  3. *Скрытая цена:* раздувание одного файла `motion-rig-kit.mjs` (уже >1070 строк) — при добавлении новых архетипов стоит вынести пресеты сцен в чистый подмодуль `scripts/lib/scene-archetypes.mjs`.
  4. *Аргумент против:* шаблоны не должны превращать разные ролики в близнецов — поэтому архетипы должны принимать настраиваемую палитру, типографику, темп и данные из `Storyboard JSON` (`CA-1`).
- **Верификация:** скаффолдинг каждого нового архетипа в `16:9` и `9:16` + прогон через `lint-video-composition.mjs` и `tests/motion-rig-kit.test.mjs`.

---

### Innovative Bets

#### `IB-1`: Seek-детерминированные WebGL2 / Three.js шейдеры (`#version 300 es`) и SVG-to-3D морфинг
- **Проблема:** 3D-фоны и шейдеры, написанные через стандартный `requestAnimationFrame` и `Math.random()`, при многопоточном покадровом рендере дают рывки, мерцание и рассинхрон со звуком.
- **Решение:** создать гайд и библиотеку стартовых шаблонов `references/webgl-shaders-svg-morph.md`:
  - Жёсткий контракт: все фрагментные шейдеры (`#version 300 es`) и Three.js-сцены принимают детерминированное время `uTime` / `uFrame` от `window.__seekAsync(t)`, используют детерминированный PRNG с фиксированным `seed`, защищают UV от деления на ноль и стыкуются по uniform-соглашениям (`0.0..1.0`) со скиллом `vj-video-fx-studio`.
  - Рецепты: аврора/жидкое стекло, SDF-метаболы, 3D-сэмплинг SVG-путей в ленты и частицы (`THREE.InstancedMesh`), хроматический `whip-pan` переход.
  - В `lint-video-composition.mjs` добавить статическую проверку: если в сцене используется WebGL/Three.js, но обнаружен `requestAnimationFrame` без флага `seek`-режима или отсутствует `uTime`/`__seekAsync`, выдаётся ошибка.
- **Ключевые файлы:** `skills/programmatic-video-studio/references/webgl-shaders-svg-morph.md`, `skills/programmatic-video-studio/scripts/lint-video-composition.mjs`, `skills/vj-video-fx-studio/SKILL.md`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* открывает «вау-графику» уровня Stripe/Vercel и 3D-промо с 100% воспроизводимостью каждого кадра.
  2. *Аналог:* в `vj-video-fx-studio` есть GLSL/ISF для живого VJ, но нет моста к покадровому оффлайн-рендеру.
  3. *Скрытая цена:* отладка шейдеров сложнее CSS, а без `--use-angle=swiftshader` (`QW-3`) Windows headless Chromium выдаст чёрный кадр.
  4. *Аргумент против:* не для каждого ролика нужен тяжёлый WebGL — для UI-демо достаточно SVG+GSAP, поэтому WebGL-слой подключается только в сценах, где нужен объём и свет.
- **Верификация:** тест-рендер ключевых кадров `webgl-shader-stage` через SwiftShader в `lint-video-composition.mjs` (проверка непустого канваса и разницы кадров `t=0` vs `t=1.5`).

#### `IB-2`: Rive State Machines (`advance(dt)`) и безопасный ComfyUI-мост с координацией 16 ГБ VRAM
- **Проблема:** для сложных персонажных/векторных реакций идеальны Rive State Machines, а для локального бесплатного B-roll на вашей видеокарте (16 ГБ VRAM) — ComfyUI (`LTX-2.x` / `Wan 2.1` FP8). Но при попытке запустить ComfyUI, когда в VRAM висит `gemma4:12b` или `qwen3.5:9b` в Ollama, видеокарта сразу ловит OOM.
- **Решение:**
  1. Зафиксировать в `references/tier-stack-cost-vram-matrix.md` и `references/hybrid-broll-compositing.md` детерминированный цикл Rive для оффлайн-рендера (отключение внутреннего `rAF`, пошаговый `stateMachine.advance(dt)` от `seek(t)`).
  2. Добавить опциональный `--json` профиль ComfyUI (`POST /prompt` + `/ws`) в `skills/cli-anything-harness/references/media-render-harnesses.md` с обязательным preflight-чеком VRAM и координацией через существующий `core/gpu/gpu-shared-state.mjs` (`preemptBackgroundGpuWork`, `127.0.0.1:11434`), чтобы Ollama освобождала память перед запуском видеодиффузии.
- **Ключевые файлы:** `skills/cli-anything-harness/references/media-render-harnesses.md`, `skills/programmatic-video-studio/references/hybrid-broll-compositing.md`, `core/gpu/gpu-shared-state.mjs`.
- **Фильтр Скептичного Архитектора:**
  1. *Боль:* позволяет безопасно задействовать локальную карту 16 ГБ и профессиональные Rive-ассеты без конфликтов с роутером.
  2. *Аналог:* `core/gpu/gpu-shared-state.mjs` уже умеет выгружать фоновую GPU-работу, остаётся только подключить preflight.
  3. *Скрытая цена:* высокая сложность настройки самого ComfyUI и строгие лимиты длины/разрешения (`720p`, формула `(N*8)+1`).
  4. *Аргумент против:* ComfyUI и Rive — сторонние инструменты, не входящие в базовую установку; поэтому они строго вынесены в Tier 2 как опциональные адаптеры.
- **Верификация:** проверка контракта preflight VRAM (имитация занятой VRAM и корректного ожидания/выгрузки в тесте) без требования установленного ComfyUI в CI.

---

## 5. Отсеянные и объединённые идеи (реестр решений)

### 5.1. Объединённые кросс-трековые дубликаты (16 идей → свёрнуты в единые узлы)
Многие сильные идеи независимо всплыли в нескольких треках — вместо зоопарка дублирующих скриптов они сведены в единые канонические карточки:
- **В `CA-1` (единый Storyboard JSON):** `motion_trends_2026_aesthetics-4`, `animation_craft_physics_3d-2`, `hybrid_ai_video_gen_stack-2`, `ai_director_storyboard_json-1`, `closed_loop_vlm_qa_preview-3`.
- **В `CA-2` (двухуровневый CDP + VLM QA):** `motion_trends_2026_aesthetics-6`, `animation_craft_physics_3d-6`, `hybrid_ai_video_gen_stack-5`, `ai_director_storyboard_json-4`, `closed_loop_vlm_qa_preview-1`.
- **В `QW-2` (матрица Tier 1 vs Tier 2):** `motion_trends_2026_aesthetics-3`, `animation_craft_physics_3d-5`, `hybrid_ai_video_gen_stack-1`, `ai_director_storyboard_json-2`, `closed_loop_vlm_qa_preview-5`.
- **В `UX-1` (Generative UI превью в чате):** `motion_trends_2026_aesthetics-5`, `hybrid_ai_video_gen_stack-6`, `ai_director_storyboard_json-5`, `closed_loop_vlm_qa_preview-2`.
- **В `UX-2` (библиотека архетипов 4×4):** `motion_trends_2026_aesthetics-1`, `motion_trends_2026_aesthetics-2`, `ai_director_storyboard_json-6`, `closed_loop_vlm_qa_preview-4`.
- **В `CA-3` (Blender/Manim CLI + гибрид B-roll):** `animation_craft_physics_3d-4`, `hybrid_ai_video_gen_stack-4`.
- **В `QW-3` (анти-пластик + удержание):** `ai_director_storyboard_json-3`, `closed_loop_vlm_qa_preview-6`.

### 5.2. Жёстко отклонённые решения (4 штуки — не делать)

| Отклонённая идея / подход | Причина отказа (Скептичный Архитектор и Non-Goals) |
| :--- | :--- |
| Отдельный локальный VLM-демон или второй LLM-сервер (`llama-server` / отдельный инстанс) для критики кадров | Прямое нарушение `AGENTS.md` Non-Goals (никакого второго LLM-движка рядом с Ollama) + конфликт за 16 ГБ VRAM. Критику кадров должен делать сам ведущий мультимодальный агент по пакету `CA-2`. |
| Создание отдельных скриптов `director-compiler.mjs`, `storyboard-director.mjs`, `compile-storyboard.mjs` под разные форматы | Избыточное дублирование: единый `scripts/director-storyboard.mjs` (`CA-1`) покрывает и `16:9`, и `9:16` из одной схемы. |
| Использование стандартного Vite dev-server рендера Motion Canvas в качестве базового Tier 1 рантайма по умолчанию | Требует отдельного TS/Vite-проекта и ручного браузерного экспортера для каждой сцены; уступает `HyperFrames + GSAP 3` по скорости и нулевому порогу входа. Motion Canvas оставляем как опцию для сложных алгоритмических диаграмм. |
| Жёсткая зависимость базового видео-скаффолда от облачных видео-API (Runway/Veo/Kling) или локального ComfyUI | Делает генерацию любого ролика дорогой (`$0.12–$0.40/с`) или невозможной без тяжёлых моделей на диске; базовый пайплайн обязан выдавать 100% результата на бесплатном детерминированном Tier 1. |

---

## 6. Рекомендуемый план внедрения по волнам

1. **Волна 1 — Фундамент и быстрые победы (`QW-1` + `QW-2` + `QW-3`):**
   Исправить дрейф обводок и курсора в `motion-rig-kit.mjs`, добавить ядро 12 принципов физики и velocity blur, обновить `lint-video-composition.mjs` (SwiftShader WebGL2 + `__seekAsync` + мост анти-ИИ-пластика из `audit-ui.mjs` + правила удержания), зафиксировать матрицу Tier 1/2.
2. **Волна 2 — Режиссёрское ядро и архетипы 4×4 (`CA-1` + `UX-2`):**
   Внедрить единый `Storyboard / Director JSON`, компилятор `director-storyboard.mjs` (`16:9` + `9:16` + `compose-video-sfx.mjs`) и 4 новых архетипа сцен (`apple-bento-morph`, `editorial-doc-map`, `webgl-shader-stage`, `hybrid-broll-overlay`).
3. **Волна 3 — Замкнутый цикл качества и превью в чате (`CA-2` + `UX-1`):**
   Добавить односессионный CDP-зонд `inspect-video-keyframes.mjs` (`node:zlib` дедупликация), `--vlm-rubric` для самокритики агента до рендера и интерактивный `<agent-embed>` превью-скраббер `build-video-preview.mjs`.
4. **Волна 4 — Гибридный B-roll, WebGL2-шейдеры, Blender/Manim CLI и тестовый шоурил (`CA-3` + `IB-1` + `IB-2`):**
   Оформить гайды и `--json` харнессы под Blender/Manim/ComfyUI (с координацией 16 ГБ VRAM), библиотеку детерминированных WebGL2-шейдеров и собрать демонстрационный 15–20-секундный мини-шоурил как итоговую проверку всего конвейера.
