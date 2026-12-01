    // =========================================================================
    // 00. LOCALIZATION ENGINE (EN / RU) — Zero-dependency live DOM & JS i18n
    // =========================================================================
    let currentUiLanguage = 'en';
    const I18N_ORIG_TEXT = new WeakMap();
    const I18N_ORIG_ATTRS = new WeakMap();
    const I18N_LAST_APPLIED_ATTRS = new WeakMap();
    const I18N_ATTR_NAMES = ['title', 'placeholder', 'data-prompt', 'alt', 'aria-label'];

    function normalizeUiLanguage(raw) {
      const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      return s === 'ru' ? 'ru' : 'en';
    }

    function getUiLanguage() {
      return currentUiLanguage === 'ru' ? 'ru' : 'en';
    }

    function isRu() {
      return getUiLanguage() === 'ru';
    }

    function L(ruText, enText) {
      return isRu() ? ruText : enText;
    }

    function pickText(obj, ruKey, enKey, fallback) {
      const fb = fallback !== undefined ? fallback : '';
      if (!obj || typeof obj !== 'object') return fb;
      if (isRu()) {
        return obj[ruKey] !== undefined && obj[ruKey] !== '' ? obj[ruKey] : (obj[enKey] !== undefined && obj[enKey] !== '' ? obj[enKey] : fb);
      }
      return obj[enKey] !== undefined && obj[enKey] !== '' ? obj[enKey] : (obj[ruKey] !== undefined && obj[ruKey] !== '' ? obj[ruKey] : fb);
    }

    function Lplural(n, ruOne, ruFew, ruMany, enOne, enMany) {
      const abs = Math.abs(Math.floor(Number(n) || 0));
      if (!isRu()) {
        return abs + ' ' + (abs === 1 ? enOne : enMany);
      }
      const mod100 = abs % 100;
      const mod10 = abs % 10;
      if (mod100 >= 11 && mod100 <= 14) return abs + ' ' + ruMany;
      if (mod10 === 1) return abs + ' ' + ruOne;
      if (mod10 >= 2 && mod10 <= 4) return abs + ' ' + ruFew;
      return abs + ' ' + ruMany;
    }

    const UI_RU_TO_EN_TEXT = {
      '↺ Сброс': '↺ Reset',
      'ИИ-Пилот активен': 'AI Pilot Active',
      '· Сам анализирует контекст и подключает навыки под задачу': '· Auto-analyzes context and activates skills for your task',
      'Стек': 'Stack',
      'Настройка': 'Setup',
      'Прогресс задач': 'Task Progress',
      'Авто · Проект': 'Auto · Project',
      'Авто': 'Auto',
      '✕ Сброс': '✕ Clear',
      'RAM · Ожидание': 'RAM · Idle',
      'GPU · Ожидание': 'GPU · Idle',
      'CPU · Ожидание': 'CPU · Idle',
      'Ожидание задачи': 'Waiting for task',
      'Умный ввод в чат': 'Smart Chat Composer',
      'Опрос': 'Grill-Me',
      'RAM + GPU · 0 тк': 'RAM + GPU · 0 tok',
      'Сбой выполнения': 'Runtime fault',
      'В Композер': 'To Composer',
      'Аудит пакета ▾': 'Audit bundle ▾',
      'Найти баги и проблемы (чат)': 'Find bugs & issues (chat)',
      'Связи и риски группы (чат)': 'Group links & risks (chat)',
      'Объяснить связку модулей (чат)': 'Explain module interplay (chat)',
      'План тестов для группы (чат)': 'Test plan for bundle (chat)',
      'Аудит багов в Композер': 'Bug audit in Composer',
      'Ревью архитектуры': 'Architecture review',
      'Найти риски и баги': 'Find risks & bugs',
      'План доработки': 'Implementation plan',
      'Скриншот UI': 'UI Screenshot',
      'Разобрать UI · 0 тк': 'Audit UI · 0 tok',
      'принять': 'accept',
      'контекст': 'context',
      'локально': 'local',
      'в чат': 'to chat',
      'Очистить': 'Clear',
      '✓ Коммит · 0 тк': '✓ Commit · 0 tok',
      'Локально · 0 тк': 'Local · 0 tok',
      'В чат ↑': 'Send ↑',
      'Локальный RAG-диалог · 0 тк': 'Local RAG Chat · 0 tok',
      'Очистить чат': 'Clear chat',
      'Навыки ИИ-Пилота': 'AI Pilot Skills',
      'Умный Авто-режим': 'Smart Auto Mode',
      'Все навыки по умолчанию работают в режиме': 'All skills default to',
      '«Авто»': '"Auto"',
      '— они не загружаются заранее и активируются только под профильный запрос.': '— they are not preloaded and activate only for matching requests.',
      'Все в Авто': 'All to Auto',
      'Импорт': 'Import',
      'Пресеты:': 'Presets:',
      'Найти в каталоге': 'Search catalog',
      'Проверить и импортировать': 'Audit & import',
      'Введите запрос для поиска навыков или адрес репозитория для карантинной проверки AgentShield.': 'Enter a search query for skills or a repository URL for AgentShield quarantine inspection.',
      'Загрузка возможностей ИИ-пилота...': 'Loading AI Pilot capabilities...',
      'Режим работы агента': 'Agent Mode',
      'Тариф подписки:': 'Subscription Tier:',
      'Подписка Pro: бережёт квоту — Hydrogen на S/M и Orchestrator (Neon) на сложных задачах.': 'Pro Tier: saves quota — Hydrogen on S/M and Orchestrator (Neon) on complex tasks.',
      'Режим Pro: скрыты настройки моделей Ultra (Carbon).': 'Pro mode: Ultra (Carbon) model settings are hidden.',
      'Интерактивный советник': 'Interactive Advisor',
      'Рекомендуется': 'Recommended',
      'Агент оценивает задачу и предлагает оптимальную связку моделей и навыков перед стартом.': 'The agent evaluates the task and proposes the optimal model & skill pairing before starting.',
      'Спрашивать в чате:': 'Confirm in chat:',
      'Всегда': 'Always',
      'От M+': 'From M+',
      'Только L/XL': 'L/XL only',
      'Умная связка Orchestrator': 'Smart Orchestrator Synergy',
      '— без лишних опросов на': '— skips extra prompts on',
      'Детальный опрос (Grill-Me):': 'Deep Interview (Grill-Me):',
      'Внутреннее ТЗ (Auto-Spec):': 'Internal Spec (Auto-Spec):',
      'Вывод ТЗ-промпта:': 'Spec Prompt Output:',
      'Скрыто': 'Hidden',
      'В чат': 'In Chat',
      'Где показывать собранный ТЗ-промпт перед выполнением: скрытно в размышлениях или компактным блоком в чате.': 'Where to display the compiled spec prompt before execution: silently in thinking or as a compact block in chat.',
      'Скрытно в размышлениях, не засоряя чат': 'Silently in thinking without cluttering chat',
      'Выводить компактный детальный ТЗ-промпт в чат перед выполнением': 'Output a compact detailed spec prompt in chat before executing',
      'Выкл': 'Off',
      'Авто M+': 'Auto M+',
      'Режим «Авто M+»: предлагает детальный опрос по развилкам в стартовом окне на крупных или новых задачах.': '"Auto M+" mode: offers a decision-tree interview in the Pre-Task Gate for large or ambiguous tasks.',
      'Режим «Авто M+»: на задачах M/L/XL агент сам собирает внутренний промпт по файлам, строкам и контрактам и сразу идёт по нему.': '"Auto M+" mode: on M/L/XL tasks the agent silently compiles an internal file/line/contract prompt and executes against it.',
      'Тихий автопилот': 'Silent Autopilot',
      'Без вопросов': 'No prompts',
      'Агент сразу выполняет задачу по выбранному шаблону без промежуточных подтверждений.': 'The agent executes immediately using the chosen preset without confirmation prompts.',
      'Шаблон:': 'Preset:',
      'Авто-баланс': 'Auto-Balance',
      'Порог Neon:': 'Neon threshold:',
      'Дизайн-витрина и превью UI': 'Design Showroom & UI Preview',
      'Превью дизайна и анимаций (A/B/C)': 'Design & Animation Preview (A/B/C)',
      'Показывать': 'Show',
      'Сразу в код': 'Direct to code',
      'Перед обновлением UI агент уточняет визуальное направление и готовит 3 интерактивных примера.': 'Before editing UI, the agent clarifies visual direction and prepares 3 interactive prototypes.',
      'Источник вдохновения': 'Inspiration Source',
      'Спрашивать': 'Ask',
      'Витрина A/B/C': 'A/B/C Showroom',
      'Веб-рефы': 'Web Refs',
      'Режим «Спрашивать»: выбор между 3 прототипами A/B/C, поиском примеров в сети и гибридом.': '"Ask" mode: choose between 3 A/B/C prototypes, live web reference search, or a hybrid.',
      'Статистика чатов и Командный Рой': 'Chat Telemetry & Agent Swarm',
      'Кэш: 0%': 'Cache: 0%',
      'Авто XL': 'Auto XL',
      'Сэкономлено всего': 'Total Saved',
      '~0 ток.': '~0 tok',
      'Кэш': 'Cache',
      'Рой в дежурном режиме': 'Swarm on standby',
      'На S/M/L работает Hydrogen · На XL (4+ модулей) включается параллельный Рой': 'Hydrogen handles S/M/L · Parallel Swarm activates on XL (4+ modules)',
      'Когда включать Рой:': 'When to enable Swarm:',
      'Авто все': 'Auto All',
      'По /swarm': 'On /swarm',
      'Модель воркеров:': 'Worker model:',
      'Как в чате': 'Same as chat',
      'Авто-Ревизор (': 'Auto-Verifier (',
      '— проверка диффов и тестов': '— verifies diffs and tests',
      'Страховка квоты': 'Quota Failover',
      '— авто-пересадка воркера без сброса памяти': '— auto-switches worker model without losing context',
      'Текущий чат: ожидание первого хода · Авто-перенос контекста в новый чат активен': 'Current chat: awaiting first turn · Auto-handoff to new chats is active',
      'Квота: спокойно': 'Quota: calm',
      'Маршрут страховки (Combo): готов': 'Failover route (Combo): ready',
      'Сбросить паузы': 'Reset cooldowns',
      'Ресурсы ПК: GPU, CPU и память In-RAM': 'PC Resources: GPU, CPU & In-RAM Cache',
      'Память In-RAM': 'In-RAM Memory',
      'Ожидание': 'Idle',
      '0 / 4096 МБ': '0 / 4096 MB',
      '0 / 4 ГБ': '0 / 4 GB',
      'Готов к прогреву проекта': 'Ready to warm workspace',
      'Видеомодель GPU': 'Local GPU Model',
      'Проверка': 'Checking',
      '0.0 / 4 ГБ': '0.0 / 4 GB',
      'Ожидание данных Ollama': 'Waiting for Ollama data',
      'Потоки CPU': 'CPU Threads',
      '0 / 12 потоков': '0 / 12 threads',
      '0 / 12 пот.': '0 / 12 thr.',
      '0 тригр.': '0 trigrams',
      'Дежурит в пуле · внутренних задач сейчас нет': 'Standing by in pool · no background tasks',
      'Калибровка': 'Calibrate',
      'Подбор в чате': 'Tune in chat',
      'Индекс': 'Index',
      'Тест GPU': 'Test GPU',
      'Сброс VRAM': 'Free VRAM',
      'Чат / сжатие': 'Chat / distill',
      'Поиск (Embed)': 'Search (Embed)',
      'Поиск моделей': 'Find models',
      '↓ Каскад моделей': '↓ Model Cascade',
      'Загрузка каскада моделей...': 'Downloading model cascade...',
      'Отмена': 'Cancel',
      '✕ Отмена': '✕ Cancel',
      'Подготовка загрузки...': 'Preparing download...',
      'Нет подходящей модели для выбранного лимита VRAM': 'No compatible model for the selected VRAM limit',
      '↓ Скачать каскад под все лимиты': '↓ Download cascade for all limits',
      'Подобрать в чате': 'Pick in chat',
      'Лимит VRAM:': 'VRAM Limit:',
      'Лимит': 'Limit',
      'Потоки': 'Threads',
      'Включить GPU-помощник': 'Enable GPU copilot',
      'Включить пул потоков CPU': 'Enable CPU worker pool',
      '4 ГБ': '4 GB',
      '6 ГБ': '6 GB',
      '8 ГБ': '8 GB',
      '12 ГБ': '12 GB',
      '14 ГБ': '14 GB',
      '16 ГБ': '16 GB',
      '24 ГБ': '24 GB',
      '32 ГБ': '32 GB',
      'Лимит In-RAM:': 'In-RAM Limit:',
      '1 ГБ': '1 GB',
      '2 ГБ': '2 GB',
      'Потоки CPU-пула:': 'CPU Pool Threads:',
      'Включить GPU': 'Enable GPU',
      '— локальный помощник на видеокарте': '— local GPU copilot via Ollama',
      'Поиск по смыслу': 'Semantic Search',
      '— находит код по описанию': '— finds code by natural description',
      'Сжатие логов': 'Log Distillation',
      '— локальная выжимка длинных ошибок': '— local summary of long error traces',
      'Ревизор правок': 'Post-Edit Critic',
      '— ловит забытые переменные и баги в диффах': '— catches forgotten variables and diff bugs',
      'Пул потоков CPU': 'CPU Worker Pool',
      '— параллельный разбор AST и чанков': '— parallel AST parsing & chunking',
      'Триграммы + BM25F': 'Trigrams + BM25F',
      '— мгновенный индекс поиска в RAM': '— instant in-RAM search index',
      '— умный локальный отбор совпадений (<15 мс)': '— fast local match reranking (<15 ms)',
      'Параллельная проверка': 'Parallel Verify',
      '— быстрые микро-тесты и ddmin': '— fast micro-tests and ddmin',
      'Граф PPR, SBFL и Bitap-исцеление': 'PPR Graph, SBFL & Bitap Healing',
      '— скрытые пары Git, локализация багов Ochiai и проверка арности': '— hidden Git co-change pairs, Ochiai fault localization & arity checks',
      'SOTA-ускорители ОЗУ (Zero-Copy + RepairKV)': 'RAM SOTA Engines (Zero-Copy + RepairKV)',
      '— общая память SharedArrayBuffer, мемоизация ACON и префетч': '— SharedArrayBuffer zero-copy, ACON memoization & prefetch',
      'Прогрев моделей в DDR5 ОЗУ': 'Warm GGUF Models in Host RAM',
      '— держит веса GGUF в свободной RAM для мгновенного старта GPU': '— keeps GGUF weights warm in free RAM for instant GPU startup',
      'Фоновый Дозор · P0 Auto-Yield': 'Background Sentinel · P0 Auto-Yield',
      'Экономия токенов · Слои': 'Token Savings · Layers',
      'День': 'Day',
      'Неделя': 'Week',
      'Месяц': 'Month',
      '7 дн.': '7d',
      '4 нед.': '4w',
      'Наведите на столбец для детализации по слоям': 'Hover a bar for per-layer breakdown',
      'Окно квоты (5 ч) · Спокойно': 'Quota window (5h) · Calm',
      '0% · 0 ходов': '0% · 0 turns',
      '0% · Прогноз 0%': '0% · Est. 0%',
      'Ожидание простоя': 'Waiting for idle',
      'Тихая проверка контрактов, паспортов и git diff в паузах': 'Silent checks for contracts, symbol passports & git diff during idle pauses',
      'Проверить сейчас': 'Check now',
      'Сброс': 'Reset',
      'Контракты (CPU)': 'Contracts (CPU)',
      'Чисто': 'Clean',
      'Паспорта (GPU)': 'Passports (GPU)',
      'Локальный BugBot': 'Local BugBot',
      'Упреждение / P0': 'Prefetch / P0',
      'Префетч: 0 · Уступок: 0': 'Prefetch: 0 · Yields: 0',
      'Преф: 0 · P0: 0': 'Pref: 0 · P0: 0',
      'Фоновый Дозор (Idle Sentinel)': 'Background Sentinel (Idle)',
      '— индексация и проверка в паузах с мгновенным P0-вытеснением': '— idle indexing & checks with instant P0 preemption',
      'Теневой Дозор (CPU + RAM)': 'Shadow Guard (CPU + RAM)',
      '— контракты аргументов, импорты, пары Git Co-Change и клоны SimHash': '— argument contracts, imports, Git co-change & SimHash clones',
      'Локальный BugBot (GPU)': 'Local BugBot (GPU)',
      '— тихое ИИ-ревью': '— silent AI review of',
      'в глубоком простое': 'during deep idle',
      'Семантические паспорта модулей': 'Semantic Module Passports',
      '— карточки смысла по SHA-256 для точного поиска': '— SHA-256 summary cards for accurate search',
      'Упреждающий прогрев контекста': 'Speculative Context Warmup',
      '— сборка срезов пока вы печатаете в Композере': '— pre-slices context while you type in Composer',
      'Фоновые микро-тесты (песочница)': 'Background Micro-Tests (Sandbox)',
      '— автопрогон только в длинной паузе (по умолч. выкл)': '— auto-runs only during long idle (off by default)',
      'Живой LSP-мост (Типы <50 мс)': 'Live LSP Bridge (Types <50 ms)',
      '— мгновенная диагностика TS/Python/Go/Rust и поиск ссылок': '— instant TS/Python/Go/Rust diagnostics & references',
      'Снимки отката, Самообучение и Bayesian v2': 'Rollback Snapshots, Self-Learning & Bayesian v2',
      'Снимки и откат правок': 'Edit Snapshots & Rollback',
      'По ходам': 'By turns',
      'По файлам': 'By files',
      '↶ Откатить ход': '↶ Rollback turn',
      '↶ Файл': '↶ File',
      'Снимки файлов создаются автоматически перед правками': 'File snapshots are created automatically before edits',
      'Git-песочница (Worktree)': 'Git Sandbox (Worktree)',
      '+ Песочница': '+ Sandbox',
      'Изолированных песочниц не создано': 'No isolated sandboxes created',
      'Интеллект и самообучение': 'Intelligence & Self-Learning',
      'Активно ✓': 'Active ✓',
      'Глубокое мышление без урезания и разведка файлов активны': 'Unthrottled deep thinking and file scouting are active',
      'Память диалога: в норме · Зацикливаний: нет': 'Dialog memory: nominal · Loops: none',
      'Bayesian v2 · Хрупкость файлов': 'Bayesian v2 · File Fragility',
      'Доверие: —': 'Confidence: —',
      '↺ Хрупкость': '↺ Fragility',
      '↺ Сбросить': '↺ Reset',
      'Домены: нет накопленных запусков': 'Domains: no recorded runs yet',
      'Экспертные параметры (59 контуров защиты и диагностика)': 'Expert Settings (59 Guardrails & Diagnostics)',
      'НОРМА (0/3)': 'OK (0/3)',
      'Сбросить': 'Reset',
      'Автомат замкнут. Защита от зацикливания правок активна.': 'Circuit closed. Edit-loop protection is active.',
      'Реестр граблей (Pitfall Ledger)': 'Pitfall Ledger',
      'Пока нет зафиксированных сбоев/откатов': 'No recorded failures or rollbacks yet',
      'Рецепты побед и Кросс-репо (SQLite)': 'Win Recipes & Cross-Repo (SQLite)',
      '0 рец.': '0 rec.',
      'Эпизоды': 'Episodes',
      'NVMe-память (': 'NVMe Memory (',
      '— персистентный RepairKV, рецепты побед и кросс-репо поиск': '— persistent RepairKV, win recipes & cross-repo search',
      'Эпизоды: 0 · CCR-блобы: 0 · RepairKV: 0 · Инстинкты: 0': 'Episodes: 0 · CCR blobs: 0 · RepairKV: 0 · Instincts: 0',
      'Пока нет сохранённых рецептов побед': 'No saved win recipes yet',
      'Связать': 'Link',
      '26 контуров разведки и защиты': '26 Scout & Guardrail Contours',
      'Профиль хуков (': 'Hook Profile (',
      'Лёгкий': 'Minimal',
      'Стандарт': 'Standard',
      'Строгий': 'Strict',
      'Профиль «Стандарт»: действуют ваши индивидуальные переключатели контуров.': '"Standard" profile: uses your individual contour toggles below.',
      'Разведка и память проекта': 'Codebase Scouting & Memory',
      'Умная карта проекта': 'Smart Repo Map',
      ') — граф символов и связей': ') — symbol & dependency graph',
      'Граф PageRank': 'PageRank Graph',
      ') — приоритет ключевых модулей': ') — prioritizes central modules',
      'Точечная нарезка кода': 'Zero-Turn Code Slicing',
      ') — AST-срезы, Call-Graph и 2-Hop контракты': ') — AST slices, call graphs & 2-hop contracts',
      'Память между чатами': 'Cross-Chat Memory',
      ') — перенос цели и контекста': ') — carries goal & context across chats',
      'Память граблей': 'Pitfall Memory',
      ') — фиксация откатов и сбоев': ') — remembers rollbacks & past failures',
      '3D-Триаж, обучение и бюджет токенов': '3D Triage, Learning & Token Budget',
      '3D-Триаж и мышление': '3D Triage & Thinking',
      'Ширина × Глубина × Риск': 'Breadth × Depth × Risk',
      ') — шкала': ') — matrix',
      'Самообучение CoDyn Bayesian v2': 'CoDyn Bayesian v2 Learning',
      ') — оценка хрупкости и 1-го прохода': ') — fragility & first-pass confidence',
      'Фильтр инструментов': 'Tool Pruner',
      ') — только нужные под задачу': ') — keeps only task-relevant tools',
      'Дедупликатор чтения': 'Read Deduplicator',
      ') — защита от повторного чтения': ') — prevents duplicate file reads',
      'Сжатие шумных логов': 'Observation Masking',
      ') — компактный вывод тестов и диффов': ') — compact test & diff output',
      'Автозащита от перегруза чата': 'Context Overflow Guard',
      ') — дайджест эпох и перенос в свежий чат': ') — epoch digest & fresh-chat handoff',
      'Заполнение контекста эпохи:': 'Epoch Context Usage:',
      'Эпоха #0 · 0% от 120k': 'Epoch #0 · 0% of 120k',
      'Порог сжатия эпохи:': 'Compaction Threshold:',
      'Порог сжатия эпохи': 'Epoch Compaction Threshold',
      '80k токенов: раннее сжатие контекста для экономии входных токенов': '80k tokens: early context compaction to save input tokens',
      '120k токенов (рекомендуется): оптимальный баланс глубины памяти и стоимости кэша': '120k tokens (recommended): optimal balance of memory depth and cache cost',
      '180k токенов: длинная эпоха для масштабных многофайловых сессий': '180k tokens: extended epoch for large multi-file sessions',
      '250k токенов: максимальный буфер истории до сборки дайджеста': '250k tokens: maximum history buffer before digest compaction',
      'Безопасность и верификация правок': 'Safety & Edit Verification',
      'Безопасные Diff-патчи': 'Safe Diff Patches',
      ') — точечные правки с выравниванием отступов': ') — surgical edits with indent alignment',
      'Проверка до записи': 'Pre-Write Verification',
      ') — тест синтаксиса в RAM': ') — in-RAM syntax validation',
      'Резервные снимки': 'Shadow Checkpoints',
      ') — бэкапы для мгновенного отката': ') — backups for instant rollback',
      'Изолированная Git-песочница': 'Isolated Git Sandbox',
      ') — безопасный прогон патчей в отдельной директории': ') — safe patch testing in a separate worktree',
      'Контроль связей': 'Blast Radius Guard',
      ') — анализ обратных импортов': ') — reverse-dependency impact analysis',
      'Авто-проверка синтаксиса': 'Auto Syntax Verifier',
      ') — мгновенный разбор AST/TS': ') — instant AST/TS check',
      'Каскадная проверка': 'Cascade Verification',
      ') — сигнал при повторных сбоях': ') — escalates on repeated failures',
      'Прогон затронутых тестов': 'Test-Impact Runner',
      ') — микро-тесты по связям': ') — targeted dependency micro-tests',
      'Стоп-кран зацикливания': 'Circuit Breaker',
      ') — пауза на 3 ошибках и осцилляциях': ') — pauses after 3 errors or oscillations',
      'Фаервол команд и секретов': 'Command & Secret Firewall',
      ') — защита': ') — protects',
      'Защита конфигов линтеров': 'Linter Config Protection',
      ') — запрет ослабления правил и': ') — blocks weakening rules and',
      'Перехватчик сбоев рантайма': 'Runtime Fault Wiretap',
      ') — захват ошибок процесса в Композер': ') — captures runtime errors into Composer',
      'Предиктор квоты и префикса': 'Quota & Prefix Pacer',
      ') — контроль темпа расхода за 30/60 мин': ') — tracks 30/60-min burn rate',
      'Микрофон в Умном Композере': 'Voice Input in Smart Composer',
      ', по умолч. выкл) — Web Speech + локальная очистка промпта': ', off by default) — Web Speech + local prompt cleanup',
      'Семантический Mutation Guard': 'Semantic Mutation Guard',
      ', по умолч. выкл) — проверка стойкости тестов на мутантах': ', off by default) — checks test strength against mutants',
      'AgentShield и инстинкты проекта': 'AgentShield & Project Instincts',
      'Не проверено': 'Not checked',
      'Проверить AgentShield': 'Run AgentShield',
      'Инстинкты проекта': 'Project Instincts',
      'Аудит конфигов MCP, хуков и': 'Audits MCP configs, hooks, and',
      'на секреты и prompt-injection.': 'for secrets and prompt injection.',
      'Нажмите «Инстинкты проекта» для просмотра накопленных паттернов.': 'Click "Project Instincts" to view learned workspace patterns.',
      'Ответы и профиль': 'Responses & Profile',
      'Показывать плашку': 'Show status badge',
      '[Режим | Сложность | Исполнитель | Скиллы]': '[Mode | Scope | Executor | Skills]',
      'в ответе': 'in replies',
      'Авто-сохранение успешных паттернов (': 'Auto-save winning patterns (',
      'Контроль доведения задач и заглушек (': 'Completion & stub guard (',
      'GATES.md: не проверен': 'GATES.md: not checked',
      'Проверить': 'Check',
      'Создать GATES.md': 'Create GATES.md',
      'Резервная копия профиля:': 'Profile Backup:',
      'Сохранить': 'Backup',
      'Восстановить': 'Restore',
      'Контекст и карта кода:': 'Context & Repo Map:',
      'Сжать дайджест': 'Compact Digest',
      'Обновить карту': 'Refresh Map',
      'In-RAM кэш и локальный Ollama / GPU': 'In-RAM Cache & Local Ollama / GPU',
      'In-RAM кэш проекта': 'Project In-RAM Cache',
      ') — мгновенные срезы из памяти': ') — instant slices from memory',
      'Авто-прогрев при старте': 'Auto-warm on startup',
      'Автозапуск Ollama': 'Auto-start Ollama',
      ') — локальный сервер при обращении': ') — starts local server on demand',
      'GPU-подсказки до старта': 'Pre-task GPU hints',
      'Выгружать VRAM при выходе': 'Unload VRAM on exit',
      ') — очищать модели при закрытии Antigravity': ') — frees models when Antigravity closes',
      'Лимит In-RAM (': 'In-RAM Limit (',
      'Chat-модель (': 'Chat Model (',
      'Embed-модель (': 'Embed Model (',
      'Keep-Alive (Chat / Embed) и Контекст:': 'Keep-Alive (Chat / Embed) & Context:',
      'Папка моделей Ollama (': 'Ollama Models Folder (',
      'Применить параметры Ollama / RAM': 'Apply Ollama / RAM Settings',
      'Проверка VRAM': 'Check VRAM',
      'Каталог моделей: локальный': 'Model catalog: bundled',
      '↻ Каталог': '↻ Catalog',
      'Проверка VRAM и скорости модели': 'Model VRAM & speed check',
      'Перейти на компактную модель': 'Switch to compact model',
      'Скрыть': 'Dismiss',
      'Модели GPU': 'GPU Models',
      'Каталог': 'Catalog',
      'AI-чат': 'AI Chat',
      'Готово · Синхронизировано': 'Ready · Synced',
      'Первый запуск': 'First Run',
      'Быстрая настройка': 'Quick Setup',
      '1. Железо и Тариф': '1. Hardware & Tier',
      '2. Поведение и Защита': '2. Workflow & Safety',
      'Шаг 1 из 2 · Калибровка ПК': 'Step 1 of 2 · Hardware & Tier',
      '← Назад': '← Back',
      'Далее →': 'Next →',
      'Позже': 'Later',
      '✓ Сохранить': '✓ Save',
      '✓ Сохранить и начать': '✓ Save & Start',
      'Лестница лени (Ponytail):': 'Ladder of Laziness (Ponytail):',
      'Плотность ответа (Caveman):': 'Response Density (Caveman):',
      'Graphify v2 · Техдолг shortcut:': 'Graphify v2 · Shortcut Debt:',
      'Карта графа': 'Graph Map',
      'Техдолг': 'Tech Debt',
      'Пульс защиты': 'Guard Pulse',
      'Баги': 'Bugs',
      'Щит': 'Shield',
      'Инстинкты': 'Instincts',
      'Риски': 'Risks',
      'Среда': 'Env',
      '↻ Проверить всё': '↻ Check all',
      '↻ Всё': '↻ All',
      'Проверить всё (0 тк)': 'Check all (0 tok)',
      'Дозор и баги (BugBot)': 'Sentinel & Bugs (BugBot)',
      'Безопасность (AgentShield)': 'Security (AgentShield)',
      'Грабли, хрупкость и CB': 'Pitfalls, Fragility & CB',
      'Среда, GATES и техдолг': 'Env, GATES & Tech Debt',
      'Глубокий стресс-аудит (в чат)': 'Deep Stress Audit (to chat)',
      'Карта': 'Map',
      'Карта проекта': 'Project Map',
      'Проект': 'Project',
      '0 узлов · 0 связей': '0 nodes · 0 edges',
      'Глобальный': 'Global',
      'Локальный': 'Local',
      'Папки': 'Folders',
      'Файлы': 'Files',
      'Слои': 'Layers',
      'Облако': 'Cloud',
      'Острова': 'Islands',
      'Тесты': 'Tests',
      'Доки': 'Docs',
      'Подписи': 'Labels',
      '1 хоп': '1 hop',
      '2 хопа': '2 hops',
      '3 хопа': '3 hops',
      'Карта проекта готовится…': 'Preparing project map…',
      'Сканируем файлы и связи в оперативной памяти': 'Scanning files and dependencies in RAM',
      'God Node (хаб)': 'God Node (hub)',
      'Хрупкий файл': 'Fragile file',
      'Импорт': 'Import',
      'Входящие ←': 'Incoming ←',
      'Исходящие →': 'Outgoing →',
      'Док/конфиг': 'Doc/config',
      'Связей': 'Links',
      'Выберите узел на карте': 'Select a node on the graph',
      'Кликните по точке, чтобы увидеть Blast Radius и зависимости': 'Click a node to inspect Blast Radius and dependencies',
      'Входящие': 'Incoming',
      'Импорты': 'Imports',
      'Импорты (0)': 'Imports (0)',
      'Строк': 'Lines',
      'Надёжность': 'Reliability',
      'Обзор': 'Overview',
      'Наведите курсор для подсветки 1-шаговых связей. Двойной клик откроет локальный граф файла (1–2 хопа).': 'Hover a node to highlight 1-hop neighbors. Double-click to open local neighborhood graph.',
      'Архитектура': 'Architecture',
      'Циклы': 'Cycles',
      'Путь A→B': 'Path A→B',
      'Пакет: 0 ф. · ~0 ток.': 'Cart: 0 f. · ~0 tok.',
      'Пакет в Композер': 'Cart to Composer',
      '⇄ Путь': '⇄ Path',
      '＋ В пакет': '＋ To Cart',
      'Фокус': 'Focus',
      'Путь': 'Path',
      'Вставить @file в Композер': 'Insert @file in Composer',
      'Символы': 'Symbols',
      'Пучки': 'Bundles',
      'ƒ Символы': 'ƒ Symbols',
      '220 узл.': '220 nod.',
      'Быстрый пульт': 'Quick Controls',
      'Порог вопросов:': 'Confirm threshold:',
      'Превью дизайна (A/B/C):': 'Design preview (A/B/C):',
      'Командный Рой:': 'Agent Swarm:',
      'Локальные RAM + GPU:': 'Local RAM + GPU:',
      'Лимиты RAM / GPU / CPU:': 'RAM / GPU / CPU limits:',
      'RAM · 4 ГБ': 'RAM · 4 GB',
      'GPU · 4 ГБ': 'GPU · 4 GB',
      'CPU · 6 пот.': 'CPU · 6 thr.',
      '6 пот.': '6 thr.',
      'Активно': 'Active',
      'Пауза': 'Paused',
      'Вручную': 'Manual',
      'GPU · Выкл': 'GPU · Off',
      'RAM · Выкл': 'RAM · Off',
      'Через HuggingFace': 'Via HuggingFace',
      '↻ Повторить': '↻ Retry',
      'Зеркало HuggingFace': 'HuggingFace Mirror',
      '✕ Скрыть': '✕ Dismiss',
      'Ollama не установлена': 'Ollama not installed',
      'Установите Ollama в выбранную папку для работы локальных GPU-моделей.': 'Install Ollama into your chosen folder to run local GPU models.',
      '↓ Установить Ollama': '↓ Install Ollama',
      'Папка…': 'Browse…',
      'Зеркало Hugging Face': 'Hugging Face Mirror',
      '— скачивать GGUF-модели напрямую с': '— pull GGUF models directly from',
      'Папка программы Ollama (': 'Ollama Program Folder (',
      'ИИ-разбор файла': 'AI File Explorer',
      'GPU RAG · 0 тк': 'GPU RAG · 0 tok',
      'Спросить ИИ о файле ▾': 'Ask AI about file ▾',
      'Объяснить, за что отвечает файл': 'Explain what this file does',
      'Зависимости и риски (Blast Radius)': 'Dependencies & Risks (Blast Radius)',
      'Найти баги и слабые места': 'Find bugs & weak spots',
      'Что проверить тестами': 'What to test',
      'Задать свой вопрос…': 'Ask a custom question…',
      'Открыть вопрос в Умном Композере': 'Open question in Smart Composer',
      'Обновить': 'Update',
      'Обновление': 'Update',
      'Доступна новая версия расширения на GitHub': 'New plugin version available on GitHub',
      'Доступных обновлений нет': 'No updates available',
      'Что нового ↗': 'What\'s new ↗',
      '⬇ Обновить': '⬇ Update',
      'Да, обновить': 'Yes, update',
      'Идёт обновление расширения': 'Updating extension',
      'Подготовка загрузки с GitHub…': 'Preparing GitHub download…',
      'Проверка…': 'Checking…',
      'Закрыть': 'Close',
      'Фоновый Дозор:': 'Background Sentinel:',
      'Контракты: чисто · BugBot: чисто': 'Contracts: clean · BugBot: clean',
      'Исправить': 'Fix',
      'Субагенты': 'Subagents',
      'Фоновые': 'Tasks',
      'Пауза': 'Paused',
      'Хаб в Композер': 'Hub to Composer',
      'Агенты': 'Agents',
      'Фон': 'Bg',
      'скачивать GGUF с hf.co': 'pull GGUF from hf.co',
      'GPU-помощник': 'GPU Copilot',
      'локальная Ollama': 'local Ollama',
      'AST и чанки': 'AST & chunks',
      'Профиль ускорения:': 'Acceleration Profile:',
      'Свой': 'Custom',
      'Эконом': 'Eco',
      'Баланс': 'Balanced',
      'Максимум': 'Max',
      'Движки ускорения GPU / CPU / ОЗУ': 'GPU / CPU / RAM Acceleration Engines',
      'код по описанию': 'code by description',
      'выжимка на GPU': 'GPU distillation',
      'аудит диффов': 'diff audit',
      'индекс в RAM': 'in-RAM index',
      'отбор <15 мс': 'rerank <15 ms',
      'тесты и ddmin': 'tests & ddmin',
      'PPR, SBFL и Bitap': 'PPR, SBFL & Bitap',
      'пары Git и арность': 'Git pairs & arity',
      'Zero-Copy + RepairKV': 'Zero-Copy + RepairKV',
      'ACON и префетч': 'ACON & prefetch',
      'Прогрев в DDR5 ОЗУ': 'DDR5 RAM Warmup',
      'веса GGUF в RAM': 'GGUF weights in RAM',
      'Режим Дозора:': 'Sentinel Mode:',
      'Тихий': 'Quiet',
      'Полный': 'Full',
      'Тонкая настройка Дозора и LSP': 'Sentinel & LSP Fine-Tuning',
      'P0-вытеснение': 'P0 preemption',
      'Теневой Дозор': 'Shadow Guard',
      'контракты и клоны': 'contracts & clones',
      'ревью diff на GPU': 'GPU diff review',
      'Паспорта модулей': 'Module Passports',
      'карточки SHA-256': 'SHA-256 cards',
      'Прогрев контекста': 'Context Warmup',
      'срезы при вводе': 'pre-slice on type',
      'Микро-тесты': 'Micro-Tests',
      'в длинной паузе': 'on long idle',
      'Живой LSP-мост': 'Live LSP Bridge',
      'типы <50 мс': 'types <50 ms',
      'Wiretap рантайма': 'Runtime Wiretap',
      'сбои ag watch': 'ag watch faults',
      'Разведка и токены:': 'Intel & Tokens:',
      'Базовый': 'Basic',
      'Без экономии': 'Raw',
      'Модули разведки и бюджета': 'Intelligence & Budget Modules',
      'Карта проекта': 'Project Map',
      'RepoGraph в RAM': 'RepoGraph in RAM',
      'приоритет хабов': 'hub priority',
      'Нарезка SWE-Pruner': 'SWE-Pruner Slicing',
      'срезы и 2-Hop': 'slices & 2-Hop',
      'память между чатами': 'cross-chat memory',
      'реестр откатов': 'rollback ledger',
      '3D-Триаж S/M/L/XL': '3D Triage S/M/L/XL',
      'подбор глубины': 'depth routing',
      'хрупкость файлов': 'file fragility',
      'анти-дубли чтения': 'anti-reread guard',
      'Сжатие логов RTK': 'RTK Log Masking',
      'Защита от перегруза': 'Overflow Guard',
      'AgentDiet и эпохи': 'AgentDiet & epochs',
      'темп квоты 30/60м': '30/60m burn rate',
      'Защита правок:': 'Edit Safety:',
      'Параноик': 'Paranoid',
      'Контуры безопасности и проверок': 'Safety & Verification Contours',
      'Diff-патчи': 'Diff Patches',
      'синтаксис в RAM': 'in-RAM syntax',
      'быстрый откат': 'fast rollback',
      'Git-песочница': 'Git Sandbox',
      'авто-проверка': 'auto-verify',
      'серии правок': 'edit cascades',
      'тесты по связям': 'impact tests',
      'стоп на 3 сбоях': 'stop on 3 fails',
      'Фаервол секретов': 'Secret Firewall',
      'защита .env': 'protects .env',
      'Защита линтеров': 'Linter Guard',
      'без --no-verify': 'blocks --no-verify',
      'стойкость тестов': 'test strength',
      'Плашка в ответе': 'Reply Badge',
      'модель и скиллы': 'model & skills',
      'инстинкты в навыки': 'instincts to skills',
      'заглушки и GATES': 'stubs & GATES',
      'Микрофон Композера': 'Composer Mic',
      'In-RAM кэш': 'In-RAM Cache',
      'срезы из памяти': 'in-RAM slices',
      'Авто-прогрев': 'Auto-Warm',
      'при старте сессии': 'on session start',
      'сервер по запросу': 'on-demand server',
      'GPU-подсказки': 'GPU Hints',
      'до старта задачи': 'before task start',
      'Выгружать VRAM': 'Unload VRAM',
      'при закрытии IDE': 'on IDE close',
      'Что нового': 'What\'s new',
      'Лог': 'Debug',
      'Интерактивный гид по панели (Скан-Бот)': 'Interactive panel guide (Scan-Bot)',
      'Открыть гид по панели': 'Open panel guide',
      'История изменений': 'Changelog',
      'Диагностика и запись лога': 'Diagnostics & Debug Log',
      'Токены, ключи и пути пользователя автоматически скрываются перед сохранением и выгрузкой.': 'Tokens, keys, and user paths are automatically redacted before saving and exporting.',
      '⬇ Скачать лог (.json)': '⬇ Download Log (.json)',
      'Копировать отчёт': 'Copy Report',
      'Все события': 'All Events',
      'Только ошибки': 'Errors Only',
      '● Запись дебага': '● Record Debug',
      'Выкл': 'Off',
      'Ошибки': 'Errors',
      'Загрузка истории изменений…': 'Loading changelog…',
      '0 записей · 0 ошибок': '0 entries · 0 errors',
      'Загрузка записей…': 'Loading entries…',
      '↻ Обновить': '↻ Refresh',
      'Баги': 'Bugs',
      'Щит': 'Shield',
      'Инстинкты': 'Instincts',
      'Риски': 'Risks',
      'Среда': 'Env',
      '✓ Коммит': '✓ Commit',
      'Локально': 'Local',
      'Grill-Me': 'Grill-Me',
      'Режим «Full»: 7-ступенчатая лестница переиспользования кода и метки shortcut:.': '"Full" mode: 7-step code-reuse ladder with explicit shortcut: markers.',
      'Режим «Выкл»: стандартный лаконичный стиль ответов без жёсткого лимита слов.': '"Off" mode: standard concise replies without strict per-sentence word cap.',
      'Экспертные параметры (59 настроек и диагностика)': 'Expert Parameters (59 settings & diagnostics)',
      'Контуры разведки и защиты (24 модуля + AgentShield)': 'Intelligence & Safety Contours (24 modules + AgentShield)',
      'Умный чат': 'Smart Chat',
      'Поведение': 'Behavior',
      'Язык интерфейса:': 'Interface language:',
      '✓ Недавние': '✓ Recent',
      'Недавние задачи': 'Recent tasks',
      'Превью дизайна и анимаций (A/B/C):': 'Design & animation preview (A/B/C):',
      'Источник вдохновения:': 'Inspiration source:',
      'Командный Рой (/swarm)': 'Team Swarm (/swarm)',
      'Статистика': 'Stats',
      'ПК': 'PC',
      'Память': 'Memory',
      'Настройки': 'Settings',
      'Микрофон': 'Microphone',
      'Плашка в ответе': 'Reply Badge',
      '— модель и скиллы на': '— model & skills on',
      'Командный Рой (': 'Agent Swarm (',
      'Экономия токенов': 'Token Savings',
      'Экономия': 'Savings',
      'Субагенты 5ч': '5h Subagents',
      'Наведите на столбец для детализации · клик по слою фильтрует': 'Hover a bar for breakdown · click a layer to filter',
      'Автоматизация ОЗУ и Ollama': 'RAM & Ollama Automation',
      'Сервер и папки Ollama': 'Ollama Server & Folders',
      'Барьеры сбоев, Хрупкость и Техдолг': 'Fault Barriers, Fragility & Tech Debt',
      'Контекст эпохи и разведка кода': 'Epoch Context & Code Intelligence',
      '— превращение повторяющихся паттернов в навыки': '— turn recurring patterns into skills',
      'Инстинкты проекта': 'Project Instincts',
      'Профиль хуков и контуры безопасности': 'Hook Profile & Safety Contours',
      'Безопасность AgentShield': 'AgentShield Security',
      'Резервная копия профиля': 'Profile Backup',
      'Пульт': 'Cockpit',
      'Экон.': 'Econ.',
      'Жел.': 'HW',
      'Ядро': 'Core',
      'Все': 'All',
      'Всё': 'All',
      'Единый профиль': 'Unified Profile',
      'Турбо': 'Turbo',
      'Аудит': 'Audit',
      'Ускорение: Баланс · Дозор: Полный · Хуки: Стандарт · Разведка: Полный · Защита: Стандарт': 'Accel: Balanced · Sentinel: Full · Hooks: Standard · Intel: Full · Safety: Standard',
      'План и развилки до кода': 'Plan & forks before code',
      'Сразу в работу по шаблону': 'Execute immediately by preset',
      'Тариф подписки': 'Subscription Tier',
      'Без опросов на S/M': 'Skip S/M prompts',
      'Модель и скиллы на M+': 'Model & skills on M+',
      'Проверка диффов и тестов': 'Checks diffs & tests',
      'Пересадка без сброса памяти': 'Failover keeping memory',
      'Барьеры сбоев и диагностика': 'Fault Barriers & Diagnostics',
      'Стоп-кран': 'Circuit Breaker',
      'Надёжность ИИ': 'AI Reliability',
      'Приёмка GATES': 'GATES Acceptance',
      'Граф и Техдолг': 'Graph & Tech Debt',
      'Карта': 'Map',
      'Graphify v2 · Готов': 'Graphify v2 · Ready',
      'Снимки и откат': 'Snapshots & Rollback',
      'Хрупкие файлы': 'Fragile Files',
      'Грабли сбоев': 'Failure Pitfalls',
      'Бюджет эпохи': 'Epoch Budget',
      'Порог сжатия:': 'Compaction threshold:',
      'База опыта и память проекта': 'Experience Hub & Project Memory',
      'Постоянная база на диске': 'Persistent disk DB',
      'Авто-навыки из паттернов': 'Auto-skills from patterns',
      'Рецепты побед': 'Win Recipes',
      'Кросс-репо': 'Cross-Repo',
      'Нажмите «Обновить» для просмотра накопленных паттернов.': 'Click "Update" to view learned patterns.',
      'Профиль хуков': 'Hook Profile',
      'Защита правок': 'Edit Safety',
      'Язык и профиль': 'Language & Profile',
      'Язык интерфейса': 'Interface language',
      'Лимит': 'Limit',
      'Потоки': 'Threads',
      'Резервная копия': 'Backup',
      '+0 за 24 ч': '+0 / 24h',
      'Спокойно': 'Calm',
      'сброс: свободно': 'reset: free',
      '0 опер.': '0 ops',
      '0 сжатий': '0 comp.',
      '0 выз.': '0 calls',
      'Текущий чат: ожидание первого хода': 'Current chat: waiting for first turn',
      '~75 ходов': '~75 turns',
      '~34 ходов': '~34 turns',
      '~21 ходов': '~21 turns',
      'свободно': 'free',
      '-4ч': '-4h',
      '-3ч': '-3h',
      '-2ч': '-2h',
      '-1ч': '-1h',
      'Сейчас': 'Now',
      '0 ход.': '0 turns',
      'всего: 0': 'total: 0',
      'Временные паузы моделей после 429': 'Model cooldowns active after 429',
      'Ожидание первого хода': 'Waiting for first turn',
      'Страховка: Hydrogen': 'Failover: Hydrogen',
      'Темп квоты спокойный — можно работать в обычном режиме.': 'Quota pace is calm — you can work normally.',
      'Скан-Бот': 'Scan-Bot',
      'Знакомство с The Tunnel': 'Meet The Tunnel',
      'Язык': 'Language',
      'Тариф': 'Plan',
      'Режим': 'Mode',
      'Советник': 'Advisor',
      'Автопилот': 'Autopilot',
      'Профиль': 'Profile',
      'Применить и начать': 'Apply & start',
      'Или пройти короткий гид:': 'Or take a quick tour:',
      'Быстрый старт (9 шагов)': 'Quick Start (9 steps)',
      'Главные кнопки и разделы за полминуты': 'Key buttons and sections in 30 seconds',
      'Полный курс с нуля (22 шага)': 'Full Walkthrough (22 steps)',
      'Подробный разбор всех вкладок и понятий простыми словами': 'Every tab and concept explained simply',
      'Назад': 'Back',
      'Пропустить главу': 'Skip chapter',
      'Далее': 'Next',
      'Режим': 'Mode',
      'Контекст сессии и быстрые файлы': 'Session context & quick files',
      'Проект: авто': 'Project: auto',
      'Режим: Баланс': 'Mode: Balance',
      'Короткое интервью по спорным развилкам до правок кода': 'Short decision-tree interview before code edits',
      'Сборка карты файлов, контрактов и проверок перед кодом': 'Auto-compiles files, contracts & checks before edits',
      'Сначала переиспользовать код и stdlib · Lite мягко, Full строго, Ultra оспаривает лишнее': 'Reuse existing code & stdlib first · Lite soft, Full strict, Ultra challenges scope',
      'Убирает воду в тексте без сокращения кода · Caveman ≤20 слов, Ultra ≤12 слов': 'Cuts prose fluff without shrinking code · Caveman ≤20w, Ultra ≤12w',
      'Дозор и находки': 'Sentinel & Findings',
      'Барьеры, откаты и грабли': 'Barriers, Rollback & Pitfalls',
      'Барьеры, откаты и уроки': 'Barriers, Rollback & Pitfalls',
      'Ресурсы': 'Resources',
      'Ресурсы ПК: RAM, GPU VRAM, CPU потоки, модели Ollama и движки ускорения': 'PC Resources: RAM, GPU VRAM, CPU threads, Ollama models & acceleration engines',
      'Кнопка «Локально» открывает офлайн-ответ по индексу проекта прямо здесь (0 тк облака)': 'Local answers offline from the project index right below (0 cloud tokens)',
      'Замечаний нет · Фоновый Дозор тихо следит за контрактами, импортами и git diff в паузах': 'All clear · Background Sentinel monitors contracts, imports & git diff while idle',
      'Восстановить ранее сохранённый профиль настроек роутера (перезапишет текущие значения)': 'Restore a saved router settings profile (overwrites current settings)',
      '↺ Всё': '↺ All',
      'Контроль TODO-заглушек, свежести ui.html и GATES.md': 'Blocks TODO stubs, stale ui.html & unmet GATES.md',
      'Аудит MCP, хуков и SKILL.md на утечки и инъекции': 'Audits MCP, hooks & SKILL.md for leaks and injections',
      'Тонкая настройка диалога и промптов': 'Fine-tune dialog & prompts',
      'Авто M+ · Full': 'Auto M+ · Full',
      'Дежурный': 'Standby',
      'Разведка и токены': 'Recon & Tokens'
    };

    const UI_RU_TO_EN_ATTR = {
      'Language / Язык интерфейса': 'Interface language',
      'Язык интерфейса': 'Interface language',
      'Тариф подписки': 'Subscription plan',
      'Стиль работы агента': 'Agent work mode',
      'Единый профиль': 'Unified profile',
      'Русский': 'Russian',
      'Превью UI': 'UI Preview',
      'Переключить тему интерфейса (Тёмная / Светлая)': 'Switch interface theme (Dark / Light)',
      'Переключить тему': 'Toggle theme',
      'Вернуть исходный порядок всех блоков по умолчанию': 'Reset all cards to default order',
      'Проверить обновления расширения на GitHub': 'Check GitHub for plugin updates',
      'Скачать и установить обновление с GitHub с сохранением настроек': 'Download and install update from GitHub while preserving settings',
      'Скрыть уведомление до следующей версии': 'Dismiss notification until next version',
      'Позже': 'Later',
      'Закрыть уведомление': 'Dismiss notification',
      'Автодиагностика стека проекта, .agentignore, DESIGN.md и GATES.md': 'Auto-diagnose project stack, .agentignore, DESIGN.md & GATES.md',
      'Открыть стартовую и быструю настройку ИИ-Пилота в 4 шага': 'Open the 4-step AI Pilot Setup Wizard',
      'Переключатель проекта: управляет снимками отката, Git-песочницами, Композером, Дозором, граблями и памятью': 'Workspace switcher: controls snapshots, Git sandboxes, Composer, Sentinel, pitfalls & memory',
      'Активный проект: управляет снимками отката, Git-песочницами, Композером, Дозором, граблями и памятью': 'Active project: controls snapshots, Git sandboxes, Composer, Sentinel, pitfalls & memory',
      'Вернуться к автоопределению активного чата': 'Return to automatic active chat detection',
      'Сбросить зависшие или завершённые карточки чатов': 'Clear stale or finished chat cards',
      'Статус буфера проекта в оперативной памяти (клик — открыть блок ресурсов)': 'Project In-RAM buffer status (click to open Resources)',
      'Статус локальной видеомодели Ollama (клик — открыть блок ресурсов)': 'Local Ollama GPU model status (click to open Resources)',
      'Статус пула потоков процессора на внутренних задачах (клик — открыть блок ресурсов)': 'CPU worker pool status for background tasks (click to open Resources)',
      'Раскрыть список субагентов': 'Expand subagents list',
      'Раскрыть список фоновых задач': 'Expand background tasks list',
      'Фоновые задачи': 'Background Tasks',
      'Показать все': 'See all',
      'Свернуть': 'Collapse',
      'Включить детальный опрос по дереву решений (Grill-Me) перед выполнением следующего запроса': 'Enable detailed decision-tree interview (Grill-Me) before the next request',
      'Двухступенчатое локальное автодополнение (RAM + Ollama GPU) без затрат облачных токенов': 'Two-stage local autocomplete (RAM + Ollama GPU) with zero cloud tokens',
      'Вставить ошибку и фрагмент кода в Умный Композер': 'Insert error and code snippet into Smart Composer',
      'Очистить журнал сбоев': 'Clear runtime fault log',
      'Проведи краткое ревью архитектуры проекта и выдели слабые места': 'Run a concise architecture review of this project and highlight weak spots',
      'Ревью архитектуры проекта': 'Project architecture review',
      'Найди потенциальные баги, гонки или необработанные ошибки в ключевых модулях': 'Find potential bugs, race conditions, or unhandled errors in core modules',
      'Поиск потенциальных багов': 'Find potential bugs',
      'Составь пошаговый инженерный план реализации следующей задачи:': 'Create a step-by-step engineering implementation plan for the following task: ',
      'Шаблон пошагового плана': 'Step-by-step plan template',
      'Нажмите Tab или кликните, чтобы подставить подсказку': 'Press Tab or click to accept suggestion',
      'Начните писать мысль или @файл — серый текст подскажет продолжение, Ctrl+V вставит скриншот...': 'Start typing an idea or @file — ghost text suggests completion, Ctrl+V pastes a screenshot...',
      'Локальный визуальный аудит скриншота (Gemma 4, 0 тк облака)': 'Local visual audit of screenshot (Gemma 4, 0 cloud tokens)',
      'Удалить прикреплённый скриншот': 'Remove attached screenshot',
      'Очистить поле ввода': 'Clear input field',
      'Голосовой ввод и структурирование промпта (Web Speech + локальная очистка)': 'Voice input & prompt structuring (Web Speech + local cleanup)',
      'Локальный Pre-Commit: Shadow Guard, секреты и текст коммита (0% облачной квоты)': 'Local Pre-Commit: Shadow Guard, secret scan & commit message (0% cloud quota)',
      'Спросить локальную модель по индексу CPU+GPU+RAM без затрат облачной квоты (Ctrl+Enter)': 'Ask local model over CPU+GPU+RAM index with zero cloud quota (Ctrl+Enter)',
      'Отправить запрос в активный чат Antigravity (Enter)': 'Send prompt to active Antigravity chat (Enter)',
      'Очистить историю локального диалога': 'Clear local chat history',
      'Скрыть содержимое блока': 'Collapse card content',
      'Перетащите, чтобы изменить порядок блока': 'Drag to reorder card',
      'Найти навык (дизайн, видео, баги, игра)...': 'Search skills (design, video, bugs, game)...',
      'Вернуть все навыки под управление ИИ-автопилота': 'Reset all skills to AI Autopilot control',
      'Поиск по каталогу и безопасный карантинный импорт внешних навыков': 'Search catalog and safely quarantine-import external skills',
      'Дерево вопросов перед задачей (Matt Pocock)': 'Pre-task decision tree interview (Matt Pocock)',
      'Правила React 19 и Next.js от Vercel': 'React 19 & Next.js guidelines by Vercel',
      'Авто-звукорежиссура видео и таймлайна': 'Automated video & timeline sound design',
      'Инженерный стандарт API от Addy Osmani': 'API engineering standards by Addy Osmani',
      'Хирургические правки без раздувания кода': 'Surgical edits without code bloat',
      'Поиск или owner/repo (GitHub / ClawHub)': 'Search or owner/repo (GitHub / ClawHub)',
      'slug (опц.)': 'slug (opt.)',
      'Тариф Pro: экономия квоты — Hydrogen для S/M и типовых задач, Orchestrator (Neon) / Neon для сложных L/XL': 'Pro Tier: quota-saving — Hydrogen for S/M routine tasks, Orchestrator (Neon) / Neon for complex L/XL',
      'Тариф Ultra: повышенный лимит — раннее подключение Orchestrator (Carbon) и Carbon на сложных задачах': 'Ultra Tier: higher limits — earlier Orchestrator (Carbon) and Carbon on complex tasks',
      'Перед любой задачей (S, M, L, XL)': 'Before any task (S, M, L, XL)',
      'Мелкие задачи S делать сразу, спрашивать начиная со средних M': 'Run small S tasks immediately, ask starting from medium M',
      'Задачи S и M делать сразу, спрашивать только на крупных L/XL': 'Run S and M tasks immediately, ask only on large L/XL',
      'Когда выбран Orchestrator (Neon), штатный движок сам передаёт правки на Hydrogen (-24% квоты), поэтому на S/M лишние опросы не показываются': 'When Orchestrator (Neon) is active, native engine delegates edits to Hydrogen (-24% quota), skipping extra S/M prompts',
      'Не предлагать углублённый опрос по дереву решений': 'Do not offer deep decision-tree interview',
      'Предлагать выбор детального опроса в окне Pre-Task Gate для сложных и размытых задач': 'Offer deep interview option in Pre-Task Gate for complex or ambiguous tasks',
      'Всегда проводить детальный опрос по развилкам перед реализацией': 'Always run a detailed decision-tree interview before implementing',
      'Отключить автоматическую компиляцию внутреннего ТЗ-промпта': 'Disable automatic silent compilation of the internal spec prompt',
      'Скрытно собирать внутренний ТЗ-промпт для задач M/L/XL и сложной архитектуры': 'Silently compile an internal spec prompt for M/L/XL and deep architectural tasks',
      'Всегда скрытно собирать внутренний ТЗ-промпт перед любыми правками кода': 'Always silently compile an internal spec prompt before any code edit',
      'Где показывать собранный ТЗ-промпт перед выполнением: скрытно в размышлениях или компактным блоком в чате.': 'Where to display the compiled spec prompt before execution: silently in thinking or as a compact block in chat.',
      'Скрытно в размышлениях, не засоряя чат': 'Silently in thinking without cluttering chat',
      'Выводить компактный детальный ТЗ-промпт в чат перед выполнением': 'Output a compact detailed spec prompt in chat before executing',
      'Максимальная точность и архитектурный контроль через Orchestrator (Neon) / Neon': 'Maximum precision and architectural control via Orchestrator (Neon) / Neon',
      'Перед изменением внешнего вида ИИ спросит желаемый стиль и покажет 3 примера на выбор': 'Before changing visuals, AI asks your desired style and shows 3 preview options',
      'Делать дизайн и анимации сразу в коде без предварительной витрины вариантов': 'Implement design & animations directly in code without a preview showroom',
      'При старте UI-задачи спрашивать: сгенерировать 3 варианта A/B/C, поискать референсы в интернете или сделать гибрид': 'On UI tasks, ask whether to generate 3 A/B/C prototypes, fetch web references, or combine both',
      'Всегда сразу собирать 3 авторских варианта A/B/C в локальной интерактивной витрине': 'Always build 3 custom A/B/C variants in the local interactive showroom',
      'Всегда сначала собирать живые референсы и CSS-токены через локальный Zero-LLM экстрактор (fetch-web-refs) с кэшем — без расхода токенов на браузерного субагента': 'Always gather live references & CSS tokens first via local Zero-LLM extractor (fetch-web-refs) with cache — zero browser subagent tokens',
      'Попадания в префиксный Implicit Cache (-95% стоимости входных токенов)': 'Prefix Implicit Cache hits (-95% input token cost)',
      'Показать содержимое блока': 'Expand card content',
      'Экономия за счёт попаданий в Implicit Cache': 'Savings from Implicit Cache hits',
      'Экономия за счёт срезов и поиска в In-RAM': 'Savings from In-RAM slicing & search',
      'Экономия за счёт сжатия логов Drain3, TOON и дельт на CPU': 'Savings from CPU Drain3 log compression, TOON & deltas',
      'Экономия за счёт локальной GPU-дистилляции Ollama': 'Savings from local Ollama GPU distillation',
      'Масштаб графика экономии': 'Savings chart time scale',
      'График экономии токенов по слоям': 'Token savings breakdown chart by engine layer',
      'Показать динамику за 24 часа': 'Show rolling 24-hour trend',
      'Показать динамику за 24 часа (по 3 часа)': 'Show 24-hour trend in 3-hour buckets',
      'Показать динамику за 7 дней': 'Show rolling 7-day trend',
      'Показать динамику по дням за последние 7 суток': 'Show daily trend for the last 7 days',
      'Показать динамику за 4 недели': 'Show rolling 4-week trend',
      'Показать динамику по неделям с точными датами за 28 дней': 'Show weekly trend with exact calendar dates over 28 days',
      'Обновить статус Роя': 'Refresh Swarm status',
      'Бережёт квоту на мелких и средних задачах; предлагает Рой только на масштабных XL-задачах (4+ независимых модулей)': 'Saves quota on S/M tasks; suggests Swarm only on large XL tasks (4+ independent modules)',
      'Разрешить командный Рой начиная со средних многофайловых задач L (3+ независимых файлов)': 'Allow Swarm starting from multi-file L tasks (3+ independent files)',
      'Разрешить адаптивный Рой на любой многомодульной задаче (кроме простых вопросов)': 'Allow adaptive Swarm on any multi-module task (except simple questions)',
      'На крупных задачах L/XL предлагает Рой и ждёт подтверждения перед запуском воркеров': 'Suggests Swarm on large L/XL tasks and waits for confirmation before spawning workers',
      'Сам не предлагает Рой, но включает защиту воркеров и квот, когда вы сами пишете /swarm': 'Does not auto-suggest Swarm, but enables worker & quota protection when you type /swarm',
      'Работать только одиночным агентом или штатным Оркестратором': 'Work only with a single agent or native Orchestrator',
      'Координатор планирует на вашей основной модели (Neon), а рабочие авторы пишут код на быстром Gemini 4 Hydrogen в изолированных ветках share': 'Coordinator plans on your main model (Neon) while workers edit code on fast Gemini 4 Hydrogen in isolated share workspaces',
      'Авторы правок работают на кодинг-модели Gemini 4 Neon (Medium/High, Индекс 61) в изолированных ветках share': 'Workers edit on Gemini 4 Neon (Medium/High) in isolated share workspaces',
      'Авторы правок работают на старшей модели Gemini 4 Carbon (High) в изолированных ветках share': 'Workers edit on flagship Gemini 4 Carbon (High) in isolated share workspaces',
      'Все воркеры запускаются на той же модели, что выбрана у вас в чате': 'All workers run on the same model currently selected in chat',
      'Добавлять независимого проверочного агента @verifier на каждые 2–4 автора для проверки кода и тестов перед сдачей': 'Add an independent @verifier agent for every 2–4 workers to audit diffs and tests',
      'Если у воркера Роя закончилась квота модели, автоматически переключать его на доступную модель без потери памяти диалога': 'If a Swarm worker hits quota limits, automatically switch it to an available model without losing memory',
      'Скорость расхода квоты за 30/60 мин (Quota Burn-Rate Pacer)': 'Quota burn rate over 30/60 min (Quota Burn-Rate Pacer)',
      'Сбросить временные паузы (cooldown) моделей после ошибок 429': 'Reset temporary model cooldowns after 429 errors',
      'Сводный статус буфера In-RAM и локальной видеомодели': 'Summary status of In-RAM buffer and local GPU model',
      'Сэкономлено токенов за счёт быстрых срезов и поиска в ОЗУ': 'Tokens saved via fast In-RAM slicing & search',
      'Сэкономлено токенов локальной видеомоделью GPU': 'Tokens saved via local GPU model',
      'Индекс триграмм BM25F, батчи воркеров и скорость CPU Cross-Reranker': 'BM25F trigram index, worker batches & CPU Cross-Reranker speed',
      'Автоматически определить CPU, ОЗУ и видеокарту и выставить безопасные лимиты': 'Auto-detect CPU, RAM & GPU and apply safe limits',
      'Сформировать паспорт вашего ПК и отправить в чат ИИ для подбора моделей': 'Generate PC hardware passport and send to AI chat for model tuning',
      'Проиндексировать текущий проект для поиска по смыслу': 'Index current workspace for semantic search',
      'Проверить сжатие тестового лога на видеокарте': 'Test log distillation on local GPU',
      'Проверка VRAM': 'Check VRAM',
      'Проверить фактический VRAM (своп в ОЗУ) и скорость tok/s активной модели': 'Verify actual VRAM residency (RAM spill) and tok/s speed of active model',
      'Каталог моделей: локальный': 'Model catalog: bundled',
      '↻ Каталог': '↻ Catalog',
      'Обновить каталог рекомендуемых моделей Ollama с GitHub': 'Refresh curated Ollama model catalog from GitHub',
      'Проверка VRAM и скорости модели': 'Model VRAM & speed check',
      'Перейти на компактную модель': 'Switch to compact model',
      'Скрыть отчёт проверки VRAM': 'Dismiss VRAM reality check report',
      'Модели GPU': 'GPU Models',
      'Режим подбора моделей GPU': 'GPU model selection mode',
      'Каталог': 'Catalog',
      'AI-чат': 'AI Chat',
      'Мгновенно выгрузить нейросети из видеопамяти': 'Immediately unload models from GPU VRAM',
      'Локальная модель Ollama для сжатия логов и анализа': 'Local Ollama model for log distillation & analysis',
      'Локальная модель эмбеддингов для семантического поиска': 'Local embedding model for semantic search',
      'Собрать список установленных моделей и сразу отправить запрос в чат для поиска актуальных версий': 'Collect installed models and ask chat to check for newer versions',
      'Скачать дедуплицированный каскад моделей под все лимиты вашей видеокарты (с автофоллбэком на Hugging Face)': 'Download deduplicated model cascade for your VRAM limits (with Hugging Face fallback)',
      'Переключить на рекомендуемую GPU-модель': 'Switch to recommended GPU model',
      'Сколько оперативной памяти выделить под быстрый кэш файлов и индекс проекта (ramMaxBudgetMb)': 'RAM budget allocated for fast file cache and project index (ramMaxBudgetMb)',
      'Сколько рабочих потоков выделить пулу процессора для параллельного разбора AST, чанков и проверок (cpuMaxThreads)': 'Worker threads allocated to CPU pool for parallel AST parsing, chunking & checks (cpuMaxThreads)',
      'Сверхбыстрая проверка добавленных строк на необъявленные переменные и опциональный разбор диффа на локальной GPU': 'Ultra-fast check of added lines for undeclared variables and optional local GPU diff review',
      'Запустить мгновенную фоновую проверку контрактов и индексацию': 'Trigger immediate background contract check & indexing',
      'Сбросить накопленные предупреждения и находки Фонового Дозора': 'Clear accumulated Background Sentinel warnings & findings',
      'Текущий проект в ленте снимков': 'Current workspace in snapshot timeline',
      'Группировать правки по ходам агента': 'Group edits by agent turn',
      'Отдельные снимки каждого файла': 'Individual snapshots per file',
      'Откатить все файлы последнего хода к состоянию до начала ответа': 'Rollback all files from the last turn to pre-turn state',
      'Откатить последнюю правку файла': 'Rollback last file edit',
      'Создать изолированную копию репозитория git worktree': 'Create an isolated git worktree sandbox',
      'Сбросить список хрупких файлов только для выбранного проекта': 'Reset fragile files list for current workspace only',
      'Полный сброс глобальных весов и хрупкости': 'Full reset of global weights and fragility',
      'Показать сохранённые эпизоды прошлых сессий (SQLite FTS5)': 'Show saved episodes from past sessions (SQLite FTS5)',
      'Очистить сохранённые рецепты успешных починок': 'Clear saved winning fix recipes',
      'Путь к связанному репозиторию (напр. ../api)': 'Path to linked repository (e.g. ../api)',
      'Привязать смежный репозиторий для кросс-проектного поиска': 'Link companion repository for cross-project search',
      'Минимальные задержки для прототипов: отключает тяжёлые каскадные и мутационные проверки': 'Minimal latency for prototypes: disables heavy cascade & mutation checks',
      'Стандартный баланс: использует индивидуальные переключатели ниже': 'Standard balance: uses individual switches below',
      'Строгий аудит: принудительно включает все ключевые щиты, LSP и защиту конфигов': 'Strict audit: forces all core shields, LSP & config protection on',
      'Принудительно собрать компактный дайджест истории диалога': 'Force-build a compact dialog history digest',
      'Пересобрать AST-карту символов текущего проекта': 'Rebuild AST symbol map for current workspace',
      'Keep-Alive для Chat-модели': 'Keep-Alive for Chat model',
      'Keep-Alive для Embed-модели (gpuEmbedKeepAlive)': 'Keep-Alive for Embed model (gpuEmbedKeepAlive)',
      'Окно контекста Ollama (gpuContextTokens)': 'Ollama context window (gpuContextTokens)',
      'Авто (OLLAMA_MODELS / ~/.ollama/models)': 'Auto (OLLAMA_MODELS / ~/.ollama/models)',
      'Отложить или закрыть окно настройки (Esc)': 'Postpone or close setup wizard (Esc)',
      'Отключить правила экономии нового кода Ponytail': 'Disable Ponytail minimal-code rules',
      'Мягкий режим: подсказывать компактные альтернативы на базе существующих функций': 'Lite mode: suggest compact alternatives reusing existing functions',
      'Полная 7-ступенчатая лестница переиспользования кода и метки shortcut:': 'Full 7-rung code reuse ladder & shortcut: deferral markers',
      'Максимальная строгость: оспаривать избыточные требования до написания кода': 'Ultra strictness: push back on speculative scope before coding',
      'Стандартный лаконичный стиль ответов': 'Standard concise response style',
      'Стандарт ASD-STE100: до 20 слов в предложении без вводных фраз, код без сокращений': 'ASD-STE100 standard: <=20 words/sentence, zero filler, verbatim code',
      'Сверхплотный телеграфный ответ до 12 слов в предложении': 'Ultra-dense telegraphic replies <=12 words/sentence',
      'Построить интерактивную карту кластеров, God Nodes, мостов и теплоты кэша': 'Build interactive map of clusters, God Nodes, bridges & cache warmth',
      'Собрать реестр меток осознанного техдолга shortcut: и проверить риски no-trigger': 'Harvest deliberate shortcut: debt markers and flag no-trigger rot risks',
      'Интерактивная карта зависимостей и связей проекта': 'Interactive project dependency & architecture map',
      'Открыть карту проекта': 'Open project map',
      'Что делает: интерактивная карта зависимостей, вызовов и архитектуры проекта. Зачем: помогает быстро оценить радиус влияния правок, найти циклы импортов и выбрать точные файлы для контекста.': 'What it does: interactive map of project dependencies, calls, and architecture.\nWhy: helps you quickly assess edit blast radius, spot import cycles, and pick exact context files.',
      'Что делает: переключает рабочий проект, для которого строится карта зависимостей. Зачем: позволяет исследовать архитектуру другого репозитория без перезапуска окна.': 'What it does: switches the active project workspace used to build the dependency graph.\nWhy: lets you explore another repository without reopening the window.',
      'Что делает: открывает системный диалог выбора любой папки на диске. Зачем: строит карту проекта даже для папки, которая не открыта в активном чате.': 'What it does: opens the system folder picker for any directory on disk.\nWhy: builds a project map even for a folder not opened in the active chat.',
      'Что делает: показывает количество отображённых узлов и связей на текущем уровне карты. Зачем: позволяет контролировать полноту графа и лимит выборки.': 'What it does: shows how many nodes and edges are currently displayed on the map.\nWhy: helps you track graph completeness and sampling limits.',
      'Что делает: агрегирует файлы в крупные узлы папок и подсистем. Зачем: даёт обзорную картину архитектуры без перегруза мелкими связями.': 'What it does: aggregates files into macro folder and subsystem nodes.\nWhy: gives a high-level architectural overview without edge clutter.',
      'Что делает: показывает отдельные исходные файлы и прямые импорты между ними. Зачем: позволяет найти точные зависимости, хабы и точки входа.': 'What it does: shows individual source files and direct imports between them.\nWhy: helps pinpoint exact dependencies, hubs, and entry points.',
      'Что делает: строит внутренний граф функций, классов и вызовов выбранного файла. Зачем: помогает разобрать внутреннюю логику модуля до конкретных символов.': 'What it does: builds an internal graph of functions, classes, and calls for the selected file.\nWhy: helps trace module logic down to individual symbols.',
      'Что делает: выстраивает узлы по архитектурным ярусам слева направо (входы → логика → ядро). Зачем: сразу видна иерархия зависимостей и направление потока данных.': 'What it does: arranges nodes into architectural tiers from left to right (entries -> logic -> core).\nWhy: reveals dependency hierarchy and data flow direction at a glance.',
      'Что делает: располагает узлы в физическом силовом облаке с притяжением связанных модулей. Зачем: наглядно выделяет плотные кластеры и изолированные островки кода.': 'What it does: arranges nodes in a force-directed cluster cloud pulling linked modules together.\nWhy: highlights tight clusters and isolated code islands.',
      'Что делает: отображает весь проект целиком в пределах выбранного лимита узлов. Зачем: помогает увидеть общую структуру, главные хабы и межмодульные мосты.': 'What it does: displays the entire project within the selected node limit.\nWhy: reveals overall structure, major hubs, and cross-module bridges.',
      'Что делает: сужает граф до окрестности 1–3 шагов вокруг выбранного файла. Зачем: убирает лишний шум при анализе конкретной задачи или рефакторинге.': 'What it does: narrows the graph to a 1-3 hop neighborhood around the selected file.\nWhy: cuts noise when focusing on a specific task or refactor.',
      'Что делает: циклически меняет масштаб интерфейса и шрифтов карты (Авто / 100% / 115% / 130% / 90%). Зачем: подстраивает читаемость под разрешение 1080p, 2K или 4K.': 'What it does: cycles map UI and font scale (Auto / 100% / 115% / 130% / 90%).\nWhy: adapts readability to 1080p, 2K, or 4K displays.',
      'Что делает: заново строит граф зависимостей из актуального RAM-кэша проекта. Зачем: мгновенно отражает свежие правки файлов и новые импорты.': 'What it does: rebuilds the dependency graph from the live In-RAM project cache.\nWhy: immediately reflects recent file edits and new imports.',
      'Что делает: закрывает окно карты проекта (или по клавише Esc). Зачем: быстро возвращает в основной пульт управления.': 'What it does: closes the Project Map modal (or press Esc).\nWhy: quickly returns you to the main control panel.',
      'Что делает: ищет узлы на карте по имени файла, пути или смыслу (в режиме GPU). Зачем: быстро подсвечивает и центрирует нужный модуль в большом графе.': 'What it does: searches map nodes by filename, path, or meaning (in GPU mode).\nWhy: quickly highlights and centers the target module in a large graph.',
      'Что делает: очищает строку поиска и сбрасывает подсветку совпадений. Зачем: возвращает карту к обычному обзору.': 'What it does: clears the search input and resets match highlights.\nWhy: returns the map to normal view.',
      'Что делает: включает смысловой GPU-поиск по коду через Ollama (с лексическим фолбэком). Зачем: находит файлы по концепции или задаче на русском и английском, даже если вы не помните точное имя файла.': 'What it does: enables semantic GPU code search via Ollama (with lexical fallback).\nWhy: finds files by concept in English or Russian even without knowing exact filenames.',
      'Что делает: включает стандартную карту структуры, кластеров и импортов. Зачем: базовый режим для навигации по модулям проекта.': 'What it does: enables the default structure, cluster, and import map.\nWhy: baseline mode for navigating project modules.',
      'Что делает: показывает транзитивную волну влияния на 1–3 шага от выбранного файла или текущего git diff. Зачем: позволяет заранее увидеть все модули, которые заденет правка.': 'What it does: shows a transitive 1-3 hop impact wave from the selected file or current git diff.\nWhy: lets you see every module an edit could affect upfront.',
      'Что делает: находит циклические импорты (Tarjan SCC) и изолированные файлы без связей. Зачем: помогает выявить архитектурные петли и мёртвые модули.': 'What it does: detects circular imports (Tarjan SCC) and isolated orphan files.\nWhy: helps uncover architectural loops and dead modules.',
      'Что делает: сопоставляет частоту изменений в Git (churn) с числом зависимостей файла. Зачем: подсвечивает горячие точки риска, где правки происходят чаще всего и влияют на многое.': 'What it does: correlates Git edit frequency (churn) with file coupling.\nWhy: highlights high-risk hotspots that change often and affect many files.',
      'Что делает: строит кратчайшую цепочку зависимостей между двумя выбранными узлами (Shift+клик). Зачем: объясняет, как именно один модуль связан с другим.': 'What it does: finds the shortest dependency path between two selected nodes (Shift+click).\nWhy: shows exactly how one module connects to another.',
      'Что делает: добавляет или скрывает тестовые файлы на карте. Зачем: помогает либо очистить граф от тестов, либо проверить покрытие модулей.': 'What it does: includes or hides test files on the map.\nWhy: helps declutter the graph or inspect test coverage links.',
      'Что делает: включает связи из документации и конфигов к коду. Зачем: показывает, какие гайды и конфиги ссылаются на конкретные модули.': 'What it does: includes references from docs and config files to code.\nWhy: shows which guides and configs point to specific modules.',
      'Что делает: показывает или скрывает текстовые подписи узлов на канвасе. Зачем: убирает наложение текста в очень плотных графах.': 'What it does: shows or hides node text labels on the canvas.\nWhy: prevents label overlap in very dense graphs.',
      'Что делает: рисует полупрозрачные контуры-острова вокруг подсистем в режиме Облака. Зачем: визуально группирует связанные файлы по доменам.': 'What it does: draws translucent island hulls around subsystems in Cloud mode.\nWhy: visually groups related files by domain.',
      'Что делает: объединяет межкластерные рёбра в плавные общие пучки (Edge Bundling). Зачем: убирает визуальную «паутину» и делает потоки связей читаемыми.': 'What it does: bundles cross-cluster edges into smooth shared curves (Edge Bundling).\nWhy: eliminates visual clutter and makes dependency flows readable.',
      'Что делает: включает интерактивную миникарту в правом нижнем углу сцены. Зачем: помогает ориентироваться и быстро перетаскивать камеру по большому графу.': 'What it does: toggles the interactive minimap in the bottom-right corner.\nWhy: helps navigate and pan the camera across large graphs.',
      'Что делает: переключает рендеринг узлов на аппаратное ускорение WebGL2 Instanced (автоматически при ≥1200 узлов). Зачем: сохраняет плавные 60 FPS на огромных репозиториях.': 'What it does: switches node rendering to hardware WebGL2 Instanced acceleration (auto at >=1200 nodes).\nWhy: keeps smooth 60 FPS on massive repositories.',
      'Что делает: задаёт максимальное число узлов на карте (от 220 до 15 000). Зачем: балансирует между чистотой обзора и полнотой крупных монорепозиториев.': 'What it does: sets the maximum node cap on the map (220 to 15,000).\nWhy: balances visual clarity against completeness in large monorepos.',
      'Что делает: задаёт глубину обхода зависимостей в локальном режиме и в линзе Blast (1–3 шага). Зачем: позволяет сузить или расширить радиус анализа вокруг файла.': 'What it does: sets traversal hop depth in Local mode and Blast lens (1-3 hops).\nWhy: narrows or expands the analysis radius around a file.',
      'Что делает: копирует текущий граф или подграф в буфер обмена как диаграмму Mermaid. Зачем: удобно вставлять схему архитектуры прямо в документацию или промпт.': 'What it does: copies the current graph or subgraph to clipboard as a Mermaid diagram.\nWhy: easy to paste architecture diagrams directly into docs or prompts.',
      'Что делает: сохраняет снимок текущей видимой карты в PNG-файл. Зачем: позволяет поделиться схемой архитектуры или прикрепить её к отчёту.': 'What it does: downloads a snapshot of the visible map as a PNG image.\nWhy: lets you share architecture diagrams or attach them to reports.',
      'Что делает: уменьшает масштаб графа на канвасе. Зачем: помогает охватить взглядом больше подсистем сразу.': 'What it does: zooms out the graph canvas.\nWhy: lets you see more subsystems at once.',
      'Что делает: автоматически центрирует и масштабирует весь граф под размер окна. Зачем: возвращает потерявшийся вид одним нажатием.': 'What it does: automatically centers and fits the entire graph inside the viewport.\nWhy: recovers a lost view in one click.',
      'Что делает: выравнивает слои и возвращает вручную сдвинутые узлы в исходную сетку. Зачем: наводит порядок после ручной перестановки узлов.': 'What it does: realigns tiers and snaps manually dragged nodes back to the grid.\nWhy: restores clean layout after manual node rearrangement.',
      'Что делает: приближает граф на канвасе. Зачем: облегчает чтение подписей и клик по плотным узлам.': 'What it does: zooms in the graph canvas.\nWhy: makes labels easier to read and dense nodes easier to click.',
      'Что делает: помечает ключевой хаб проекта с наибольшим числом связей (God Node). Зачем: правки в таком файле несут повышенный риск каскадных поломок.': 'What it does: marks a high-coupling project hub (God Node).\nWhy: edits to these files carry higher risk of cascading regressions.',
      'Что делает: выделяет файл с пониженным индексом надёжности Bayesian v2 (<80%). Зачем: предупреждает о модулях, где ранее часто случались откаты или сбои тестов.': 'What it does: highlights a file with lowered Bayesian v2 reliability (<80%).\nWhy: warns about modules with frequent rollbacks or test failures.',
      'Что делает: обозначает прямую зависимость кода (import / require). Зачем: показывает реальное направление связности между модулями.': 'What it does: marks a direct code dependency (import / require).\nWhy: shows actual coupling direction between modules.',
      'Что делает: красная линия показывает входящие связи — кто импортирует выбранный узел (зона влияния / Blast Radius). Зачем: сразу видно, какие модули заденет правка этого узла.': 'What it does: red line shows incoming dependencies — modules that import the active node (Blast Radius).\nWhy: reveals at a glance what may be affected when editing this node.',
      'Что делает: зелёная линия показывает исходящие связи — кого импортирует сам выбранный узел. Зачем: помогает увидеть, от каких модулей и контрактов он зависит.': 'What it does: green line shows outgoing dependencies — modules imported by the active node.\nWhy: helps you see which modules and contracts it relies on.',
      'Что делает: обозначает связь из документации или конфигурации к файлу кода. Зачем: помогает не забыть обновить гайды и конфиги при рефакторинге.': 'What it does: marks a reference from docs or configs to a code file.\nWhy: reminds you to update guides and configs during refactoring.',
      'Что делает: пунктирная линия обозначает связь из документации или конфига к коду (сплошная — прямой import / require). Зачем: помогает не забыть обновить гайды и конфиги при рефакторинге.': 'What it does: dashed line marks a reference from docs or configs to code (solid line is a direct import / require).\nWhy: reminds you to update guides and configs during refactoring.',
      'Что делает: число на линии в режиме «Папки» показывает количество файловых связей между двумя папками (от 2 и больше); наведите на число при выбранном узле для деталей. Зачем: помогает оценить силу связности между подсистемами.': 'What it does: number pill on an edge in Folders view shows the total file-level links between two folders (2 or more); hover a number while a node is selected for details.\nWhy: helps gauge coupling strength between subsystems.',
      'Что делает: показывает число других файлов, которые импортируют этот модуль. Зачем: чем выше показатель, тем шире Blast Radius и риск при изменении контрактов.': 'What it does: shows how many other files import this module.\nWhy: higher counts mean wider Blast Radius and higher risk when changing contracts.',
      'Что делает: показывает количество модулей и зависимостей, которые импортирует сам файл. Зачем: отражает степень связанности файла с остальной кодовой базой.': 'What it does: shows how many modules and dependencies this file imports.\nWhy: reflects how tightly coupled the file is to the rest of the codebase.',
      'Что делает: отображает размер выбранного файла в строках кода. Зачем: помогает оценить объём модуля перед чтением или добавлением в контекст.': 'What it does: displays the size of the selected file in lines of code.\nWhy: helps estimate module size before reading or adding to context.',
      'Что делает: показывает индекс надёжности Bayesian v2 на основе истории правок и тестов. Зачем: сниженный процент сигнализирует, что файл требует аккуратной проверки.': 'What it does: shows the Bayesian v2 reliability score from edit and test history.\nWhy: a lower percentage warns that the file needs extra verification.',
      'Что делает: выводит зависимые файлы в 1–2 шагах от выбранного модуля. Зачем: показывает, какие части проекта нужно проверить после правки.': 'What it does: lists dependent files 1-2 hops away from the selected module.\nWhy: shows which parts of the project need verification after an edit.',
      'Что делает: показывает модули, от которых напрямую зависит выбранный файл. Зачем: помогает проследить входные контракты и утилиты.': 'What it does: lists modules directly imported by the selected file.\nWhy: helps trace incoming contracts and utilities.',
      'Что делает: отображает экспортируемые функции, классы и краткий паспорт файла. Зачем: даёт быстрое представление о назначении модуля без открытия исходника.': 'What it does: shows exported functions, classes, and a brief file passport.\nWhy: gives a quick overview of the module without opening the source.',
      'Что делает: показывает число собранных в пакет файлов и их примерный бюджет в токенах. Зачем: позволяет контролировать размер контекста перед отправкой в чат.': 'What it does: shows the number of files in the cart and their estimated token budget.\nWhy: keeps context size under control before sending to chat.',
      'Что делает: очищает текущий пакет выбранных файлов. Зачем: позволяет быстро собрать новый набор модулей для следующей задачи.': 'What it does: clears the current collected file cart.\nWhy: lets you quickly assemble a fresh set of files for the next task.',
      'Что делает: передаёт весь собранный список @file в Умный Композер. Зачем: экономит время и не даёт агенту забыть важные связанные файлы.': 'What it does: inserts the entire collected @file list into Smart Composer.\nWhy: saves time and keeps the agent from missing key linked files.',
      'Что делает: открывает меню комплексного аудита всех выделенных через Ctrl+клик файлов (баги, риски, связка модулей, тесты). Зачем: позволяет проверить сразу несколько модулей одного этапа в одном чате.': 'What it does: opens the comprehensive audit menu for all Ctrl+click selected files (bugs, risks, module interplay, tests).\nWhy: lets you audit multiple modules from one stage together in a single chat.',
      'Аудит пакета ▾': 'Audit bundle ▾',
      'Найти баги и проблемы (чат)': 'Find bugs & issues (chat)',
      'Связи и риски группы (чат)': 'Group links & risks (chat)',
      'Объяснить связку модулей (чат)': 'Explain module interplay (chat)',
      'План тестов для группы (чат)': 'Test plan for bundle (chat)',
      'Аудит багов в Композер': 'Bug audit in Composer',
      'Что делает: показывает движок локального разбора (GPU RAG) и число потраченных облачных токенов. Зачем: подтверждает, что анализ выполняется локально без траты квоты.': 'What it does: shows the local analysis engine (GPU RAG) and cloud tokens spent.\nWhy: confirms analysis runs locally with zero cloud quota usage.',
      'Что делает: очищает историю локального ИИ-разбора для выбранного файла. Зачем: освобождает панель перед новой серией вопросов.': 'What it does: clears the local AI Q&A history for the selected file.\nWhy: frees up the panel before starting a new round of questions.',
      'Что делает: сворачивает встроенную панель ИИ-разбора файла. Зачем: возвращает больше места списку зависимостей инспектора.': 'What it does: collapses the inline AI file explorer panel.\nWhy: gives more space back to the inspector dependency list.',
      'Что делает: отправляет ваш вопрос локальной ИИ-модели с учётом связей выбранного файла. Зачем: позволяет быстро разобраться в логике модуля без траты облачной квоты.': 'What it does: sends your question to the local AI model with the file\'s dependency context.\nWhy: helps understand module logic fast without spending cloud quota.',
      'Что делает: переносит текст вопроса и ссылку @file в Умный Композер. Зачем: удобно для перехода от локального разбора к задаче для облачного агента.': 'What it does: transfers your question text and @file reference into Smart Composer.\nWhy: handy for turning local research into a cloud agent prompt.',
      'Что делает: открывает меню быстрых ИИ-действий и вопросов по выбранному узлу. Зачем: позволяет в 1 клик получить разбор назначения, рисков, багов и тестов файла.': 'What it does: opens the quick AI actions and questions menu for the selected node.\nWhy: lets you inspect purpose, risks, bugs, and tests in 1 click.',
      'Что делает: запрашивает у локального ИИ краткое описание роли файла и его ключевых функций. Зачем: экономит время на ручном чтении незнакомого модуля.': 'What it does: asks local AI for a concise summary of the file\'s role and key functions.\nWhy: saves time reading an unfamiliar module manually.',
      'Что делает: анализирует входящие и исходящие связи файла и потенциальный радиус поломок. Зачем: помогает оценить риски до внесения изменений.': 'What it does: analyzes incoming and outgoing dependencies and potential Blast Radius.\nWhy: helps assess risks before making edits.',
      'Что делает: проверяет файл на потенциальные гонки, утечки и слабые места. Зачем: выявляет скрытые проблемы до коммита.': 'What it does: scans the file for potential races, leaks, and weak spots.\nWhy: catches hidden issues before committing.',
      'Что делает: предлагает конкретные сценарии и edge-кейсы для тестового покрытия файла. Зачем: помогает сфокусировать тестирование на критичных ветках.': 'What it does: suggests specific test scenarios and edge cases for the file.\nWhy: helps focus testing on critical branches.',
      'Что делает: открывает поле ввода произвольного вопроса по выбранному файлу. Зачем: позволяет задать узкоспециализированный вопрос локальному ИИ.': 'What it does: opens the input box for a custom question about the selected file.\nWhy: lets you ask targeted questions to the local AI.',
      'Что делает: открывает шаблон вопроса по этому файлу сразу в Умном Композере. Зачем: готовит контекстный промпт для облачного агента в 1 клик.': 'What it does: opens a question template for this file directly in Smart Composer.\nWhy: prepares a context-rich cloud agent prompt in 1 click.',
      'Что делает: переключает карту в локальный режим с центром на выбранном файле. Зачем: убирает несвязанные модули и оставляет 1–3 шага зависимостей.': 'What it does: switches the map to Local mode centered on the selected file.\nWhy: hides unrelated modules and keeps 1-3 dependency hops.',
      'Что делает: переводит карту на 3-й уровень детализации — AST-символы и вызовы внутри файла. Зачем: помогает изучить внутренние связи функций и классов.': 'What it does: switches the map to level 3 — AST symbols and calls inside the file.\nWhy: helps inspect internal relationships between functions and classes.',
      'Что делает: задаёт выбранный узел как начало маршрута для поиска пути A→B (или Shift+клик по цели). Зачем: показывает точную цепочку импортов до другого модуля.': 'What it does: sets the selected node as the start of an A->B path search (or Shift+click target).\nWhy: reveals the exact import chain to another module.',
      'Что делает: копирует относительный путь выбранного файла в буфер обмена. Зачем: удобно вставлять точный путь в терминал, чат или документацию.': 'What it does: copies the selected file\'s relative path to the clipboard.\nWhy: convenient for pasting exact paths into terminal, chat, or docs.',
      'Что делает: добавляет или удаляет файл из пакета контекста (быстрая клавиша Ctrl+клик на узле). Зачем: позволяет собрать несколько нужных файлов перед отправкой в Композер.': 'What it does: adds or removes the file from the context cart (shortcut: Ctrl+click node).\nWhy: lets you bundle several needed files before sending to Composer.',
      'Что делает: сразу добавляет ссылку @file: выбранного модуля в Умный Композер. Зачем: в 1 клик прикрепляет нужный файл к следующему запросу.': 'What it does: immediately inserts @file: for the selected module into Smart Composer.\nWhy: attaches the file to your next prompt in 1 click.',
      'Показать архитектурное ядро и главные связи всего проекта': 'Show global architectural core and key dependencies',
      'Показать только связи вокруг выбранного файла (1–2 шага)': 'Show only 1–2 hop neighborhood around selected file',
      'Укрупнённая карта по папкам и подсистемам проекта': 'Macro subsystem & folder architecture view',
      'Подробная карта всех отдельных файлов': 'Detailed view of individual files',
      'Слои архитектуры (слева направо: входы → модули → ядро)': 'Layered architecture (left to right: entries → modules → core)',
      'Силовое облако связей и кластеров': 'Force-directed cluster cloud',
      'Показывать мягкие контуры подсистем в режиме Облака': 'Show soft subsystem island hulls in Cloud mode',
      'Уровень детализации': 'Detail level',
      'Тип раскладки': 'Layout mode',
      'Режим графа': 'Graph scope',
      'Перестроить граф проекта из памяти RAM': 'Rebuild project graph from RAM',
      'Масштаб интерфейса и карты под 1080p / 2K / 4K (Авто / 100% / 115% / 130% / 90%)': 'UI & map scale for 1080p / 2K / 4K (Auto / 100% / 115% / 130% / 90%)',
      'Масштаб интерфейса карты': 'Map UI scale',
      'Точки входа': 'Entry Points',
      'База / Утилиты': 'Core / Utils',
      'Закрыть карту проекта (Esc)': 'Close project map (Esc)',
      'Закрыть карту проекта': 'Close project map',
      'Найти файл или модуль (напр. server.mjs)...': 'Find file or module (e.g. server.mjs)...',
      'Поиск файла на карте проекта': 'Search file in project map',
      'Очистить поиск': 'Clear search',
      'Включить или скрыть тестовые файлы': 'Include or hide test files',
      'Показывать ссылки из документации и конфигов': 'Show documentation & config references',
      'Показывать подписи имён файлов': 'Show filename labels',
      'Глубина локального обхода (хопы)': 'Local traversal depth (hops)',
      'Отдалить': 'Zoom out',
      'Уместить весь граф в экран': 'Fit graph to view',
      'Выровнять слои и вернуть сдвинутые узлы в сетку': 'Realign layers and reset manually moved nodes to grid',
      'Приблизить': 'Zoom in',
      'Показать 1–2 хопа вокруг этого файла': 'Focus 1–2 hops around this file',
      'Скопировать относительный путь': 'Copy relative path',
      'Добавить @file: в Умный Композер': 'Add @file: into Smart Composer',
      'Инженерная линза': 'Engineering lens',
      'Обычная карта структуры и связей': 'Default structure & dependency map',
      'Транзитивная волна влияния 1–3 хопа от узла или git diff': 'Transitive 1–3 hop impact wave from node or git diff',
      'Циклические импорты (Tarjan SCC) и изолированные файлы': 'Circular imports (Tarjan SCC) & isolated orphan files',
      'Кратчайший путь между двумя узлами (Shift+клик)': 'Shortest path between two nodes (Shift+click)',
      'Очистить собранный пакет файлов': 'Clear collected file cart',
      'Вставить весь собранный пакет @file в Умный Композер': 'Insert entire collected @file cart into Smart Composer',
      'Найти путь A→B от выбранного узла (или Shift+клик по цели)': 'Find path A→B from selected node (or Shift+click target)',
      'Добавить или убрать файл из пакета контекста (Ctrl+клик)': 'Add or remove file from context cart (Ctrl+click)',
      'Граф AST-символов и вызовов выбранного файла': 'AST symbol & call graph of selected file',
      'Смысловой GPU-поиск по коду (Ollama / лексический фолбэк)': 'Semantic GPU code search (Ollama / lexical fallback)',
      'Горячие точки Git: частота правок (churn) × связность': 'Git Hotspots: edit frequency (churn) × coupling',
      'Группировать рёбра в плавные пучки подсистем (Edge Bundling)': 'Bundle edges smoothly by subsystem centroids (Edge Bundling)',
      'Показывать интерактивную миникарту в правом нижнем углу': 'Show interactive minimap in bottom-right corner',
      'Скопировать текущий граф в формате Mermaid': 'Copy current graph as Mermaid flowchart',
      'Скачать снимок карты в формате PNG': 'Download graph snapshot as PNG image',
      'Открыть 3-й уровень: граф AST-символов этого файла': 'Open level 3: AST symbol graph for this file',
      'Аппаратный рендер WebGL2 Instanced (авто при ≥1200 узлов)': 'Hardware WebGL2 Instanced renderer (auto at >=1200 nodes)',
      'Максимум узлов карты (5k–25k через WebGL2)': 'Max graph nodes (5k–25k via WebGL2)',
      'Максимум узлов карты': 'Max graph nodes',
      'Выбрать проект для карты': 'Select project for map',
      'Открыть любую папку проекта на диске': 'Open any project folder from disk',
      'Открыть папку проекта': 'Open project folder',
      'Режим интерфейса панели: Краткий (Lite) или Полный (Full)': 'Panel interface mode: Compact (Lite) or Full',
      'Краткий режим: только ключевые блоки и быстрые переключатели': 'Compact mode: core blocks and quick toggles only',
      'Полный режим: все панели, телеметрия и экспертные настройки': 'Full mode: all panels, telemetry and expert settings',
      'Общий переключатель связки RAM + GPU: ставит на паузу или восстанавливает активные модули': 'Master RAM + GPU switch: pauses or restores active local acceleration modules',
      'Кликните, чтобы включить или выключить быстрый кэш кода в оперативной памяти (RAM)': 'Click to toggle fast In-RAM code cache',
      'Кликните, чтобы включить или выключить локальную видеомодель GPU (Ollama)': 'Click to toggle local GPU model (Ollama)',
      'Что делает: управляет локальным ускорением на вашем ПК — кэшем файлов в RAM, видеомоделями Ollama (GPU) и пулом потоков CPU. Зачем: переносит поиск, сжатие логов и первичный аудит на ваше железо с нулевой тратой облачных токенов.': 'What it does: manages local PC acceleration — In-RAM file cache, Ollama GPU models, and CPU worker pool.\nWhy: offloads search, log distillation, and pre-audit to your hardware at zero cloud token cost.',
      'Сводный статус буфера In-RAM и локальной видеомодели': 'Combined status of In-RAM cache and local GPU model',
      'Память In-RAM: держит разобранные файлы, AST-карту и зависимости проекта в ОЗУ для срезов <1 мс.': 'In-RAM Memory: keeps parsed files, AST map, and project dependencies in RAM for <1 ms slices.',
      'Включить или выключить быстрый кэш проекта в оперативной памяти (In-RAM)': 'Enable or disable fast In-RAM project cache',
      'Включить In-RAM кэш': 'Enable In-RAM cache',
      'Видеомодель GPU (Ollama): локальное сжатие логов, поиск по смыслу и ревью диффов без расхода облачной квоты.': 'GPU Model (Ollama): local log distillation, semantic search, and diff review at zero cloud quota.',
      'Включить или выключить локального GPU-помощника (Ollama)': 'Enable or disable local GPU assistant (Ollama)',
      'Включить GPU-помощник': 'Enable GPU assistant',
      'Потоки CPU: пул фоновых воркеров для индекса триграмм BM25F, ранжирования поиска и микро-тестов.': 'CPU Threads: background worker pool for BM25F trigram indexing, search reranking, and micro-tests.',
      'Включить или выключить многопоточный пул CPU (разбор AST, чанки, поиск)': 'Enable or disable multi-core CPU worker pool (AST parsing, chunking, search)',
      'Включить пул потоков CPU': 'Enable CPU thread pool',
      'Сколько оперативной памяти выделить под быстрый кэш файлов и индекс проекта (ramMaxBudgetMb)': 'How much system RAM to allocate for the fast file cache and project index (ramMaxBudgetMb)',
      'Сколько видеопамяти (VRAM) разрешено занимать локальным моделям Ollama, чтобы не мешать ОС, играм и рендеру': 'Maximum GPU VRAM local Ollama models may occupy so OS, games, and rendering stay responsive',
      'Сколько рабочих потоков выделить пулу процессора для параллельного разбора AST, чанков и проверок (cpuMaxThreads)': 'How many worker threads to allocate to the CPU pool for parallel AST parsing, chunking, and checks (cpuMaxThreads)',
      'Лимит оперативной памяти In-RAM': 'In-RAM cache budget limit',
      'Лимит видеопамяти GPU (VRAM)': 'GPU video memory limit (VRAM)',
      'Лимит потоков процессора (CPU-пул)': 'CPU worker pool thread limit',
      'Свернуть диагностику': 'Collapse diagnostics',
      'Масштаб интерфейса': 'Interface scale',
      'Масштаб интерфейса под 1080p / 2K / 4K (Авто / 100% / 115% / 130% / 90%)': 'Interface scale for 1080p / 2K / 4K (Auto / 100% / 115% / 130% / 90%)',
      'Скачать модели напрямую через зеркало Hugging Face (GGUF)': 'Download models directly via Hugging Face mirror (GGUF)',
      'Повторить загрузку моделей через Ollama': 'Retry model download via Ollama',
      'Скачать проблемные модели через зеркало Hugging Face (GGUF)': 'Download failed models via Hugging Face mirror (GGUF)',
      'Скрыть уведомление об ошибке загрузки': 'Dismiss download error notification',
      'Скрыть уведомление установки Ollama': 'Dismiss Ollama install notification',
      'Автоматически скачать и установить Ollama в выбранную папку': 'Automatically download and install Ollama into chosen folder',
      'Выбрать папку установки Ollama и моделей': 'Select folder for Ollama installation and models',
      'Скачать компактные модели через зеркало Hugging Face': 'Download compact models via Hugging Face mirror',
      'При скачивании моделей сразу использовать зеркало Hugging Face (GGUF), если оно доступно для модели': 'Use Hugging Face GGUF mirror first when available during model downloads',
      'По умолчанию (AppData / Program Files / PATH)': 'Default (AppData / Program Files / PATH)',
      'Выбрать папку установки Ollama': 'Select Ollama installation folder',
      'Выбрать папку хранения моделей Ollama': 'Select Ollama models storage folder',
      'Очистить ответы ИИ по файлу': 'Clear AI responses for this file',
      'Скрыть ИИ-панель': 'Hide AI panel',
      'Спросить про этот файл…': 'Ask about this file…',
      'Задать вопрос по выбранному файлу': 'Ask a question about selected file',
      'Остановить генерацию на GPU': 'Stop GPU generation',
      '■ Стоп': '■ Stop',
      'Перенести вопрос и @file в Умный Композер': 'Send question & @file to Smart Composer',
      'Раскрыть меню ИИ-действий и вопросов по выбранному узлу': 'Open AI actions and questions menu for selected node',
      'Запустить проверку Фонового Дозора сейчас': 'Run Background Sentinel check now',
      'Запустить исправление найденных ошибок Дозора в отдельном чате проекта': 'Start fixing detected Sentinel issues in a separate project chat',

      // Detailed hover tooltips (What it does + Why)
      'Что делает: панель управления роутером The Tunnel, локальным ускорением (RAM/GPU/CPU) и контурами защиты кода. Зачем: экономит квоту облачных моделей и удерживает агента от лишних чтений и ошибок.': 'What it does: control panel for The Tunnel router, local acceleration (RAM/GPU/CPU), and code safety guardrails.\nWhy: saves cloud quota and keeps the agent from redundant reads and mistakes.',
      'Что делает: показывает активный режим работы и отслеживаемый чат. Зачем: позволяет сразу видеть, работает ли сейчас автопилот или советник.': 'What it does: shows the active routing mode and tracked chat.\nWhy: lets you see at a glance whether Autopilot or Interactive Advisor is active.',
      'Что делает: перед каждым запросом автоматически оценивает сложность задачи, подбирает нужные навыки и подаёт сжатый срез кода из памяти. Зачем: избавляет от ручного выбора инструкций и экономит облачные токены.': 'What it does: evaluates task complexity before each prompt, selects matching skills, and feeds a compressed code slice from RAM.\nWhy: eliminates manual instruction switching and saves cloud tokens.',
      'Что делает: переключает текущий проект для всех модулей пульта (снимки отката, Git-песочницы, Композер, Дозор, грабли и память). Зачем: если открыто несколько проектов, позволяет управлять нужным вручную или оставить «Авто».': 'What it does: switches the active workspace across all panel modules (snapshots, Git sandboxes, Composer, Sentinel, pitfalls & memory).\nWhy: lets you pin a specific project or keep Auto detection.',
      'Что делает: проверяет стек проекта, .agentignore, DESIGN.md, GATES.md и здоровье локальных служб с починкой в 1 клик. Зачем: быстро находит проблемы окружения и настраивает профильные навыки под язык и фреймворк.': 'What it does: audits project stack, .agentignore, DESIGN.md, GATES.md, and local service health with 1-click fixes.\nWhy: quickly spots environment issues and configures stack-matched skills.',
      'Что делает: запускает пошаговый мастер настройки железа, тарифа, стиля общения ИИ и контуров защиты. Зачем: помогает за минуту откалибровать плагин под ваш ПК и привычки.': 'What it does: launches the step-by-step setup wizard for hardware, subscription tier, AI communication style, and safety guardrails.\nWhy: calibrates the plugin for your PC and workflow in one minute.',
      'Что делает: в реальном времени отслеживает ход выполнения задач, запущенных субагентов и фоновые команды во всех активных чатах. Зачем: позволяет контролировать прогресс и зависшие этапы, не переключаясь между окнами.': 'What it does: tracks live task progress, spawned subagents, and background commands across all active chats.\nWhy: lets you monitor steps and stalled tasks without switching windows.',
      'Что делает: показывает статус кэша проекта в оперативной памяти (RAM) и мгновенных AST-срезов. Зачем: агент читает нужные строки из ОЗУ за <1 мс вместо повторного чтения целых файлов. Клик включает или выключает RAM-кэш.': 'What it does: shows In-RAM project cache and instant AST-slice status.\nWhy: lets the agent read exact lines from RAM in <1 ms instead of re-reading full files. Click to toggle In-RAM cache on/off.',
      'Что делает: показывает статус локальной видеомодели Ollama (сжатие логов, смысловой поиск, ревью диффов). Зачем: берёт рутинную фильтрацию на вашу видеокарту и экономит токены облачной модели. Клик включает или выключает локальную GPU.': 'What it does: shows local Ollama GPU model status (log distillation, semantic search, diff review).\nWhy: offloads routine filtering to your GPU and saves cloud tokens. Click to toggle local GPU on/off.',
      'Что делает: показывает загрузку пула потоков процессора на разборе AST, триграмм-поиске и микро-тестах. Зачем: ускоряет поиск и проверки без тормозов интерфейса. Клик включает или выключает многопоточный пул CPU.': 'What it does: shows CPU worker pool load for AST parsing, trigram search, and micro-tests.\nWhy: speeds up indexing and checks without UI stutter. Click to toggle CPU thread pool on/off.',
      'Что делает: поле ввода с живым автодополнением из RAM (<5 мс) и локальной GPU, вставкой файлов через @ и скриншотов через Ctrl+V. Зачем: помогает точнее сформулировать запрос или получить ответ локально (0 тк) без траты квоты облака.': 'What it does: prompt box with instant RAM (<5 ms) + local GPU autocomplete, @file/@symbol mentions, and Ctrl+V screenshot paste.\nWhy: crafts precise prompts or answers locally (0 tok) without spending cloud quota.',
      'Что делает: помечает следующий запрос флагом Grill-Me — перед кодом агент проведёт короткое интервью по развилкам архитектуры. Зачем: исключает неверные догадки на сложных или новых фичах.': 'What it does: flags your next prompt for Grill-Me — a short decision-tree interview before writing code.\nWhy: prevents wrong assumptions on complex or open-ended features.',
      'Что делает: мини-чат с вашей локальной видеомоделью (Ollama) по индексу проекта в RAM и GPU. Зачем: отвечает на вопросы по коду полностью офлайн, не расходуя квоту облачных моделей.': 'What it does: mini-chat powered by your local GPU model (Ollama) over the RAM+GPU project index.\nWhy: answers code questions completely offline with zero cloud quota.',
      'Что делает: компактный пульт с самыми частыми настройками (Дозор, порог вопросов, превью UI, Рой и лимиты железа). Зачем: даёт быстрый доступ к ключевым режимам без раскрытия экспертных карточек.': 'What it does: compact control strip with the most used switches (Sentinel, confirmation threshold, UI preview, Swarm, hardware caps).\nWhy: gives fast access to core settings without expanding expert sections.',
      'Что делает: в паузах между вашими запросами тихо проверяет код на сломанные контракты, забытые импорты и баги в git diff. Зачем: находит проблемы до запуска тестов и мгновенно уступает дорогу основному чату.': 'What it does: quietly checks code during idle pauses for broken contracts, missing imports, and git diff bugs.\nWhy: catches issues before tests run and yields instantly to active chats.',
      'Текущее состояние Фонового Дозора: ожидание паузы, проверка или готовый отчёт': 'Current Background Sentinel state: waiting for idle, scanning, or report ready',
      'Что делает: задаёт минимальный масштаб задачи (S / M / L / XL), начиная с которого агент показывает план и ждёт подтверждения перед правками. Зачем: избавляет от лишних вопросов на мелочах или страхует перед крупным рефакторингом.': 'What it does: sets the minimum task grade (S / M / L / XL) where the agent shows a plan and waits for confirmation.\nWhy: skips prompts on tiny edits while guarding large refactors.',
      'Что делает: включает интерактивную витрину с 3 вариантами дизайна (A/B/C) до редактирования интерфейса. Зачем: вы выбираете стиль глазами на макетах, а не переделываете готовый код.': 'What it does: enables an interactive 3-variant design showroom (A/B/C) before editing UI code.\nWhy: lets you pick the visual direction upfront instead of rewriting finished code.',
      'Что делает: управляет автоматическим запуском нескольких параллельных агентов (/swarm) в изолированных ветках. Зачем: ускоряет большие многомодульные задачи, не тратя лишнюю квоту на простых.': 'What it does: controls automatic launching of parallel worker agents (/swarm) in isolated workspaces.\nWhy: speeds up large multi-module work without wasting quota on simple tasks.',
      'Что делает: одним кликом ставит на паузу или включает обратно локальный кэш проекта в RAM и видеомодель Ollama. Зачем: быстро освобождает память и видеокарту перед запуском тяжёлых игр или рендера.': 'What it does: pauses or resumes the local In-RAM project cache and Ollama GPU model in one click.\nWhy: quickly frees RAM and VRAM before running heavy apps or games.',
      'Что делает: ограничивает потолки оперативной памяти, видеопамяти GPU и потоков CPU для движка. Зачем: гарантирует, что индексация и локальная LLM не вызовут нехватку памяти или тормоза системы.': 'What it does: caps max RAM, GPU VRAM, and CPU worker threads used by the router.\nWhy: keeps indexing and local LLMs from starving your system.',
      'Что делает: управляет специализированными инструкциями (SKILL.md), которые подгружаются только при совпадении темы запроса. Зачем: даёт агенту экспертные рецепты (дизайн, видео, аудит, книги) без раздувания базового промпта.': 'What it does: manages specialized SKILL.md guides loaded on demand only when your request matches.\nWhy: equips the agent with domain expertise (UI, video, audits, books) without bloating every prompt.',
      'Ищет подходящие навыки среди установленных и в публичном реестре по ключевым словам': 'Searches matching skills across installed bundles and public registries by keyword',
      'Скачивает навык во временный карантин, прогоняет проверку AgentShield на вредоносные команды/инъекции и только потом устанавливает': 'Downloads the skill into quarantine, scans it with AgentShield for unsafe commands/injections, and installs only if clean',
      'Что делает: задаёт политику диалога и выбора моделей (спрашивать ли план перед правками, глубина интервью, стиль кода и лаконичность). Зачем: балансирует между скоростью работы и жёстким контролем над изменениями.': 'What it does: sets interaction and model routing policy (plan confirmation, interview depth, code reuse, and brevity).\nWhy: balances execution speed against strict oversight.',
      'Что делает: сообщает роутеру ваш уровень подписки Antigravity (Pro или Ultra). Зачем: в Pro бережёт лимиты и опирается на Hydrogen/Neon, в Ultra открывает Orchestrator (Carbon) и Carbon.': 'What it does: tells the router your Antigravity subscription tier (Pro or Ultra).\nWhy: Pro conserves quota with Hydrogen/Neon; Ultra unlocks Orchestrator (Carbon) and Carbon.',
      'Что делает: перед началом правок оценивает масштаб задачи (S/M/L/XL), подбирает модель и при необходимости задаёт уточняющие вопросы. Зачем: защищает от поспешных переделок на сложных задачах и перерасхода квоты.': 'What it does: assesses task grade (S/M/L/XL), picks the optimal model, and asks clarifying questions before major edits.\nWhy: prevents rushed rewrites and unnecessary quota burn.',
      'Что делает: выбирает, начиная с какого масштаба задачи показывать окно подтверждения плана (Pre-Task Gate). Зачем: позволяет делать мелкие правки без пауз, но спрашивать перед крупными.': 'What it does: sets the minimum task size that triggers the Pre-Task Gate confirmation prompt.\nWhy: lets tiny edits run immediately while confirming big changes.',
      'Что делает: перед написанием кода проводит короткое интервью по развилкам архитектуры и крайним случаям (метод Grill-Me). Зачем: проясняет спорные места до редактирования файлов и снижает риск переделок.': 'What it does: runs a short interview on architectural forks and edge cases (Grill-Me) before coding.\nWhy: resolves ambiguities before editing files and cuts rework.',
      'Что делает: перед планом и правками агент сам изучает файлы, строки и зависимости и скрытно собирает для себя подробное внутреннее ТЗ-промпт в размышлениях. Зачем: даёт глубину ручной команды «напиши промпт» автоматически, без вывода лишнего текста в чат.': 'What it does: scouts target files, lines, and dependencies and silently compiles an internal execution spec prompt in thinking before planning or editing.\nWhy: delivers deep prompt-engineering quality automatically without dumping raw prompts to chat.',
      'Что делает: заставляет агента сначала искать готовые функции в проекте и стандартной библиотеке, прежде чем писать новый код с нуля. Зачем: предотвращает раздувание кодовой базы, дубликаты и лишние зависимости.': 'What it does: enforces checking existing repo helpers and stdlib before writing new code.\nWhy: prevents bloat, duplicated logic, and unnecessary dependencies.',
      'Что делает: ограничивает «воду» во внутренних рассуждениях и формулировках ответов по стандарту ASD-STE100 (код не сокращается). Зачем: ускоряет генерацию и экономит выходные токены квоты.': 'What it does: trims filler prose in thinking and replies using ASD-STE100 style (code remains verbatim).\nWhy: speeds up responses and saves output token quota.',
      'Что делает: агент сразу приступает к выполнению по выбранному профилю маршрутизации без стартовых вопросов. Зачем: удобно, когда вы хотите максимальную скорость без остановок на подтверждение плана.': 'What it does: starts executing immediately using your chosen routing preset without pre-task prompts.\nWhy: ideal when you want maximum speed without confirmation pauses.',
      'Что делает: определяет приоритет скорости/экономии против максимальной глубины рассуждений в автопилоте. Зачем: позволяет выбрать жёсткую экономию квоты (Hydrogen), баланс или старшие модели (Neon).': 'What it does: sets Autopilot preference between quota speed/economy and maximum reasoning depth.\nWhy: choose strict quota saving (Hydrogen), balanced routing, or flagship accuracy (Neon).',
      'Что делает: направляет большинство задач на быстрый Gemini 4 Hydrogen, оставляя старшие модели лишь для критичных случаев. Зачем: максимальная скорость отклика и минимальный расход квоты.': 'What it does: routes most tasks to fast Gemini 4 Hydrogen, reserving heavy models only for critical cases.\nWhy: maximum speed and minimal quota usage.',
      'Что делает: автоматически подбирает модель по матрице 3D-триажа (Hydrogen для S/M, Orchestrator/Neon для сложных L/XL). Зачем: оптимальный баланс качества и квоты.': 'What it does: selects the model dynamically via 3D triage (Hydrogen for S/M, Orchestrator/Neon for complex L/XL).\nWhy: best balance of quality and quota.',
      'Что делает: задаёт порог сложности задачи, с которого автопилот переключается на старшую модель (Neon/Carbon). Зачем: не тратить тяжёлую модель на мелкие правки.': 'What it does: sets the complexity threshold where Autopilot upgrades to heavy models (Neon/Carbon).\nWhy: avoids spending heavy quota on small edits.',
      'Подключать старшую модель уже со средних задач M и выше': 'Engage heavy model starting from medium M tasks and above',
      'Подключать старшую модель на многофайловых/сложных задачах L и XL (рекомендуется)': 'Engage heavy model on multi-file/complex L and XL tasks (recommended)',
      'Подключать старшую модель только на самых масштабных задачах XL': 'Engage heavy model only on the largest XL tasks',
      'Что делает: управляет обязательным показом 3 интерактивных концептов (A/B/C) и поиском референсов до правки CSS/HTML/VFX. Зачем: исключает шаблонные интерфейсы и экономит попытки за счёт согласования стиля до кода.': 'What it does: enforces showing 3 interactive design concepts (A/B/C) and gathering references before CSS/HTML/VFX edits.\nWhy: prevents generic templates and locks visual taste before coding.',
      'Включает или отключает шаг согласования визуального стиля перед правкой интерфейса': 'Toggles the visual style preview gate before editing UI code',
      'Определяет, откуда агент берёт визуальные идеи: спрашивает вас, строит локальную A/B/C-витрину или парсит реальные веб-референсы без траты токенов': 'Chooses how AI sources visual ideas: asks you, builds a local A/B/C showroom, or extracts live web references with zero LLM tokens',
      'Что делает: показывает реальную экономию токенов локальными слоями расширения (RAM, CPU, GPU), локальную оценку 5-часового темпа квоты и управляет параллельным Командным Роем (/swarm). Зачем: помогает видеть окупаемость локального движка без примеси встроенного кэша Google и настраивать многоагентную работу.': 'What it does: displays local extension token savings per layer (RAM, CPU, GPU), local 5h quota pace estimate, and Swarm (/swarm) controls.\nWhy: shows real local engine ROI without Google built-in cache noise and configures multi-agent work.',
      'Текущий режим срабатывания Командного Роя (Авто XL, L+, Спрашивать и др.)': 'Current Team Swarm trigger policy (Auto XL, L+, Ask, etc.)',
      'Суммарное количество облачных токенов, сэкономленных локальными слоями расширения (RAM + CPU + GPU)': 'Total cloud tokens saved by local extension layers (RAM + CPU + GPU)',
      'Показывает вклад каждого локального слоя расширения (RAM, CPU, GPU) в экономию токенов за выбранный период': 'Shows each local extension layer contribution (RAM, CPU, GPU) to token savings over the selected window',
      'Что делает: локально считает ваши реальные ходы и их вес по моделям за последние 5 часов (это локальная оценка темпа, не прямой счётчик API Google). Зачем: заранее предупреждает, если темп тяжёлых моделей слишком высок и стоит переключиться на Hydrogen / Orchestrator.': 'What it does: locally counts your real user turns weighted by model over the last 5 hours (local pace estimate, not Google API quota).\nWhy: warns early if heavy model burn rate is high so you can switch to Hydrogen / Orchestrator.',
      'Что делает: отображает состояние параллельной команды агентов (/swarm) и активных воркеров с их ролями и моделями. Зачем: позволяет следить за распределённым выполнением крупных задач.': 'What it does: displays live status of the parallel agent Swarm (/swarm) and active workers with their roles and models.\nWhy: lets you monitor distributed multi-module execution.',
      'Задаёт масштаб задачи, при котором агент предлагает или автоматически запускает параллельный Рой воркеров': 'Sets the task scale at which the agent suggests or automatically spawns a parallel Swarm',
      'Выбирает модель, на которой запускаются рабочие воркеры-авторы в изолированных ветках share при работе Роя': 'Selects which model Swarm author workers run on inside isolated share workspaces',
      'Показывает состояние переключения между чатами и готовность авто-переноса цели/контекста в свежий чат при переполнении': 'Shows active chat switching state and readiness to auto-handoff goal/context into a fresh chat on overflow',
      'Что делает: при ошибке 429 или перегрузке одной модели автоматически переключает резервную модель из цепочки (Combo Failover). Зачем: работа не останавливается из-за временного лимита.': 'What it does: automatically switches to a fallback model in the chain on 429 or capacity errors (Combo Failover).\nWhy: keeps work moving without stopping on transient limits.',
      'Что делает: управляет локальным ускорением на вашем ПК — кэшем файлов в RAM, видеомоделями Ollama (GPU) и пулом потоков CPU. Зачем: переносит поиск, сжатие логов и первичный аудит на ваше железо с нулевой тратой облачных токенов.': 'What it does: manages local hardware acceleration — In-RAM file cache, Ollama GPU models, and CPU worker pool.\nWhy: offloads search, log distillation, and pre-checks to your PC with zero cloud tokens.',
      'Что делает: держит разобранные файлы, AST-карту и зависимости проекта в оперативной памяти (RAM). Зачем: даёт мгновенные точечные срезы кода (<1 мс) вместо повторных чтений с диска.': 'What it does: holds parsed files, AST maps, and dependency links in system RAM.\nWhy: delivers instant code slices (<1 ms) instead of repeated disk reads.',
      'Что делает: запускает локальные нейросети через Ollama на видеокарте для сжатия логов, поиска по смыслу и ревью диффов. Зачем: 0% расхода облачной квоты на рутинном анализе больших текстов.': 'What it does: runs local Ollama neural models on your GPU for log distillation, semantic search, and diff reviews.\nWhy: 0% cloud quota spent on routine heavy text filtering.',
      'Что делает: пул фоновых потоков процессора для индекса триграмм BM25F, ранжирования поиска и микро-тестов. Зачем: ускоряет разбор больших репозиториев в несколько раз без блокировки IDE.': 'What it does: background CPU worker pool for BM25F trigram indexing, search reranking, and micro-tests.\nWhy: speeds up large-repo analysis several-fold without freezing the IDE.',
      'Сколько видеопамяти (VRAM) разрешено занимать локальным моделям Ollama, чтобы не мешать ОС, играм и рендеру': 'Maximum GPU VRAM local Ollama models may use so OS, games, and rendering stay smooth',
      'Что делает: разрешает использовать локальную видеомодель Ollama для фоновой помощи. Зачем: переносит черновой анализ, автодополнение и фильтрацию на ваш ПК без траты облачной квоты.': 'What it does: enables local Ollama GPU model assistance.\nWhy: offloads draft analysis, autocomplete, and filtering to your PC with zero cloud quota.',
      'Что делает: строит локальные векторные эмбеддинги кода и ищет нужные файлы по смыслу (в т.ч. на русском). Зачем: агент находит нужный модуль даже без точного имени функции.': 'What it does: builds local vector embeddings and finds relevant code by meaning (including Russian queries).\nWhy: finds the right module even without knowing exact symbol names.',
      'Что делает: прогоняет длинные логи тестов, сборки и стектрейсы через локальную модель перед отправкой в облако. Зачем: превращает тысячи строк шума в краткую выжимку ошибки за 0 облачных токенов.': 'What it does: distills long test, build, and stacktrace logs on your local GPU before cloud reasoning.\nWhy: turns thousands of noisy lines into a crisp digest for 0 cloud tokens.',
      'Что делает: распределяет разбор AST, поиск и хеширование файлов по нескольким рабочим потокам CPU. Зачем: индексация крупных проектов проходит в разы быстрее без зависания панели.': 'What it does: distributes AST parsing, search, and file hashing across parallel CPU worker threads.\nWhy: indexes large repositories much faster without UI lag.',
      'Что делает: индексирует проект по 3-буквенным фрагментам (триграммам) с ранжированием BM25F прямо в RAM. Зачем: поиск идентификаторов и текста срабатывает за миллисекунды без чтения диска.': 'What it does: builds an in-RAM 3-character trigram + BM25F index across the workspace.\nWhy: searches identifiers and text in milliseconds with zero disk reads.',
      'Что делает: пересортировывает кандидатов поиска на CPU перед показом агенту (<15 мс). Зачем: убирает случайные совпадения и поднимает самые точные файлы в топ контекста.': 'What it does: reranks search candidates on CPU before handing them to the agent (<15 ms).\nWhy: filters noisy hits and pushes the most relevant files to the top.',
      'Что делает: запускает затронутые тесты и минимизацию падающих входов (ddmin) в параллельных процессах. Зачем: быстрее проверяет регрессии и сужает причину бага до минимального фрагмента.': 'What it does: runs impacted tests and delta-debugging (ddmin) in parallel worker processes.\nWhy: verifies regressions faster and shrinks failing inputs to a minimal reproducer.',
      'Что делает: включает граф взаимосвязанных правок Git (PPR), локализацию багов по тестам (Ochiai SBFL) и проверку числа аргументов при вызове (Bitap). Зачем: ловит скрытые поломки в связанных файлах и несовпадения сигнатур.': 'What it does: enables Git co-change Personalized PageRank (PPR), Ochiai SBFL fault localization, and Bitap arity checks.\nWhy: catches hidden coupled-file regressions and signature mismatches.',
      'Что делает: использует общую память SharedArrayBuffer, кэш очищенных ответов ACON (RepairKV) и фоновую подгрузку соседей. Зачем: исключает лишнее копирование данных и ускоряет повторные запросы.': 'What it does: uses zero-copy SharedArrayBuffer memory, ACON RepairKV memoization, and dependency prefetching.\nWhy: avoids redundant serialization and speeds up repeat lookups.',
      'Что делает: предварительно прогревает файлы GGUF-моделей в системном дисковом кэше RAM. Зачем: локальная видеомодель стартует почти мгновенно при первом обращении.': 'What it does: pre-warms GGUF model files into free OS RAM cache.\nWhy: local GPU models load almost instantly on first use.',
      'Что делает: запускает тихие проверки кода в паузах простоя и мгновенно ставит их на паузу (P0 Auto-Yield), как только вы начинаете писать запрос. Зачем: ловит сломанные импорты, несовпадения аргументов и баги в git diff ещё до запуска тестов.': 'What it does: runs quiet code checks during idle pauses and yields immediately (P0 Auto-Yield) as soon as a prompt starts.\nWhy: catches broken imports, signature mismatches, and git diff bugs before tests run.',
      'Показывает фазу Дозора: ожидание простоя, сканирование контрактов или уступку ресурса активному чату': 'Shows Sentinel phase: waiting for idle, scanning contracts, or yielding to an active chat',
      'Статус статической проверки импортов, экспорта и сигнатур функций (Shadow Guard на CPU)': 'Status of static import, export, and function signature checks (CPU Shadow Guard)',
      'Сколько модулей уже получили краткий смысловой паспорт от локальной GPU для точного поиска': 'How many modules have a local GPU semantic summary card for accurate search',
      'Результат локального ИИ-аудита текущих незакоммиченных изменений (git diff) через Ollama': 'Result of local Ollama AI audit on current uncommitted changes (git diff)',
      'Счётчик упреждающих прогревов контекста пока вы печатаете и сколько раз Дозор уступил CPU/GPU активному чату': 'Count of speculative context prefetches while typing and P0 yields to active chats',
      'Что делает: главный рубильник Фонового Дозора — проверяет проект только когда вы не печатаете и чат свободен. Зачем: поддерживает карту и проверки в актуальном состоянии без тормозов.': 'What it does: master switch for Background Sentinel — checks the project only while idle.\nWhy: keeps the map and diagnostics fresh with zero interference.',
      'Что делает: проверяет соответствие числа аргументов при вызовах, битые импорты, забытые связанные файлы (Git Co-Change) и похожие клоны кода. Зачем: находит поломки контрактов за миллисекунды на CPU без LLM.': 'What it does: checks call arity, broken imports, missed Git co-change pairs, and SimHash code clones.\nWhy: catches contract breaks in milliseconds on CPU without LLM calls.',
      'Что делает: в глубоком простое прогоняет свежий git diff через локальную GPU-модель Ollama. Зачем: ловит логические баги, гонки и забытые проверки до коммита с 0% траты облачной квоты.': 'What it does: reviews recent git diffs via local Ollama GPU during deep idle.\nWhy: catches logic bugs, races, and missing guards pre-commit for 0% cloud quota.',
      'Что делает: генерирует краткие карточки назначения каждого файла (кэшируются по SHA-256). Зачем: улучшает качество смыслового поиска и ответов в Умном Композере.': 'What it does: generates concise purpose cards per file (cached by SHA-256).\nWhy: boosts semantic search accuracy and Smart Composer answers.',
      'Что делает: пока вы набираете запрос в Композере, заранее собирает нужные срезы кода в RAM. Зачем: к моменту отправки промпта контекст уже готов без задержки.': 'What it does: pre-assembles relevant code slices in RAM while you type in Smart Composer.\nWhy: context is ready the moment you send your prompt.',
      'Что делает: в длинной паузе прогоняет быстрые тесты проекта в изолированном режиме. Зачем: заранее сигнализирует, если последние правки сломали тестовый сценарий.': 'What it does: runs fast project tests in a sandbox during long idle pauses.\nWhy: warns early if recent edits broke a test suite.',
      'Что делает: подключает языковые серверы (TypeScript/Python/Go/Rust) для проверки типов и поиска всех мест использования символа. Зачем: агент сразу видит ошибки компиляции и все точки вызова до окончания хода.': 'What it does: connects to language servers (TS/Python/Go/Rust) for <50 ms type diagnostics and reference lookups.\nWhy: lets the agent see compiler errors and all callers before finishing a turn.',
      'Что делает: скрывает резервные снимки файлов, изолированные Git-песочницы, телеметрию самообучения и рейтинг хрупких файлов Bayesian v2. Зачем: позволяет в 1 клик откатить неудачный ход агента и видеть, какие файлы чаще всего ломаются.': 'What it does: houses file rollback snapshots, isolated Git sandboxes, self-learning telemetry, and Bayesian v2 fragile files.\nWhy: lets you undo a bad turn in 1 click and see which files break most often.',
      'Что делает: хранит локальные резервные копии каждого изменённого агентом файла и группирует их по ходам диалога. Зачем: страховка на случай неудачной правки — можно откатить весь ход или один файл за секунду.': 'What it does: stores local backups before every agent edit, grouped by turn.\nWhy: instant safety net — roll back a whole turn or single file in one click.',
      'Что делает: создаёт отдельную рабочую копию репозитория через git worktree для рискованных экспериментов и воркеров Роя. Зачем: основная рабочая ветка остаётся чистой, пока изменения не проверены.': 'What it does: creates a separate repository working copy via git worktree for risky tests and Swarm workers.\nWhy: keeps your main working tree clean until changes pass checks.',
      'Что делает: показывает состояние памяти диалога, защиты от зацикливания и адаптивные веса моделей по статистике прошлых запусков. Зачем: роутер запоминает, где задачи проваливались, и автоматически повышает осторожность.': 'What it does: shows dialog memory health, loop protection, and adaptive model weights from past runs.\nWhy: remembers where tasks failed and automatically raises caution.',
      'Что делает: вычисляет вероятность сбоя по доменам и помечает «хрупкие» файлы, где чаще всего возникали откаты или ошибки тестов. Зачем: к хрупким файлам роутер автоматически назначает более глубокую проверку и старшую модель.': 'What it does: computes per-domain failure priors and flags "fragile" files with frequent rollbacks or test errors.\nWhy: routes fragile files to deeper verification and stronger models.',
      'Средняя оценка доверия модели по накопленной статистике успешных правок с 1-го прохода': 'Average model confidence score from historical first-pass edit success',
      'Что делает: открывает тонкие настройки всех 59 контуров защиты, Circuit Breaker, реестр граблей, базу знаний SQLite, AgentShield и параметры Ollama. Зачем: для точной диагностики и ручного тюнинга поведения роутера.': 'What it does: opens fine-grained controls for all 59 guardrails, Circuit Breaker, Pitfall Ledger, SQLite knowledge hub, AgentShield, and Ollama.\nWhy: for deep diagnostics and manual router tuning.',
      'Что делает: отслеживает повторяющиеся ошибки и «карусель» правок туда-обратно в одном файле; при 3 сбоях подряд размыкает цепь и останавливает цикл. Зачем: не даёт агенту вслепую портить код и сжигать квоту на зацикленных попытках.': 'What it does: detects repeated failures and back-and-forth edit thrashing; trips after 3 consecutive failures to stop the loop.\nWhy: keeps the agent from blindly breaking code and burning quota.',
      'Сбросить счётчик срабатываний Circuit Breaker и вернуть автомат в режим НОРМА (0/3)': 'Reset Circuit Breaker counter and return state to OK (0/3)',
      'Что делает: записывает ошибки тестов, откаты и опасные места проекта, затем автоматически подкладывает их в начало новых сессий. Зачем: агент помнит прошлые «грабли» и не наступает на те же ошибки повторно.': 'What it does: records test failures, rollbacks, and project pitfalls, injecting them at the start of future sessions.\nWhy: stops the agent from repeating the exact same mistakes.',
      'Удалить все накопленные записи об ошибках и откатах для текущего проекта': 'Clear all recorded failures and rollback pitfalls for the current workspace',
      'Что делает: локальная база знаний проекта на SQLite WAL — хранит удачные починки багов («рецепты побед»), эпизоды прошлых чатов и связи с соседними репозиториями. Зачем: позволяет мгновенно находить проверенные решения и искать код по смежным проектам.': 'What it does: local SQLite WAL knowledge base storing winning bug fixes, past session episodes, and linked companion repos.\nWhy: lets you reuse proven fixes and search across companion projects.',
      'Количество сохранённых рецептов починки и проиндексированных AST-файлов в SQLite': 'Number of saved fix recipes and AST-indexed files in SQLite',
      'Что делает: хранит на диске в SQLite эпизоды чатов, рецепты побед, сжатые блоки вывода (CCR) и кэш RepairKV. Зачем: память и найденные решения не пропадают после перезапуска IDE.': 'What it does: persists chat episodes, winning recipes, compressed CCR blobs, and RepairKV cache in SQLite.\nWhy: preserves memory and proven solutions across IDE restarts.',
      'Сводка записей в базе SQLite: эпизоды прошлых сессий, сжатые CCR-блоки, кэш RepairKV и накопленные инстинкты': 'SQLite knowledge stats: past session episodes, compressed CCR blobs, RepairKV cache, and learned instincts',
      'Что делает: включает и настраивает 26 защитных и аналитических модулей, работающих в хуках до и после каждого шага ИИ. Зачем: предотвращает чтение лишних файлов, скрытые поломки связей, утечки секретов и ошибки без проверки.': 'What it does: toggles 26 analysis and safety guardrails running in hooks before and after every AI step.\nWhy: prevents redundant reads, hidden dependency breaks, secret leaks, and unverified edits.',
      'Быстрый пресет строгости проверок: Лёгкий (минимум задержек), Стандарт (по вашим галочкам) или Строгий (принудительно включает все щиты)': 'Quick strictness preset: Minimal (lowest latency), Standard (uses your toggles), or Strict (forces all shields on)',
      'Что делает: строит структурную карту файлов, импортов, классов и функций проекта в RAM. Зачем: агент сразу видит архитектуру, а не ищет файлы наугад.': 'What it does: builds a structural map of project files, imports, classes, and functions in RAM.\nWhy: lets the agent see the architecture immediately instead of guessing paths.',
      'Что делает: ранжирует модули по количеству входящих связей (PageRank) и выделяет ключевые хабы. Зачем: в первую очередь подаёт агенту самые важные файлы проекта.': 'What it does: ranks modules by incoming dependencies (PageRank) and highlights core hubs.\nWhy: prioritizes the most important files in context.',
      'Что делает: перед началом хода собирает точные AST-срезы нужных функций, граф вызовов и контракты соседей за 1 шаг. Зачем: экономит 60–80% токенов и убирает лишние чтения файлов целиком.': 'What it does: bundles exact AST function slices, call graphs, and 2-hop neighbor contracts in one shot before a turn.\nWhy: saves 60–80% tokens and eliminates full-file reads.',
      'Что делает: сохраняет краткую сводку цели, принятых решений и изменённых файлов при завершении или переносе чата. Зачем: в новом чате агент сразу продолжает работу с того же места.': 'What it does: saves a compact summary of your goal, decisions, and touched files when ending or rolling over a chat.\nWhy: lets a fresh chat pick up seamlessly right where you left off.',
      'Что делает: автоматически фиксирует причины проваленных тестов и откатов в реестр проекта. Зачем: напоминает агенту о прошлых ловушках перед следующими правками.': 'What it does: automatically logs causes of failed tests and rollbacks into the project ledger.\nWhy: warns the agent about past traps before future edits.',
      'Что делает: оценивает задачу по 3 осям (Ширина × Глубина × Риск) и переводит в масштаб S/M/L/XL. Зачем: подбирает оптимальную модель и глубину размышления без перерасхода квоты.': 'What it does: scores tasks along 3 axes (Breadth x Depth x Risk) into S/M/L/XL.\nWhy: matches model power and thinking depth to the task without wasting quota.',
      'Что делает: ведёт байесовскую статистику успешных правок по доменам и помечает хрупкие файлы. Зачем: автоматически усиливает модель и проверки там, где код чаще всего ломается.': 'What it does: tracks Bayesian edit success stats per domain and flags fragile files.\nWhy: automatically upgrades model depth and checks where code breaks most.',
      'Что делает: подсказывает агенту использовать быстрые целевые инструменты (RAM-срезы, пакетные вызовы) вместо тяжёлых обходов. Зачем: уменьшает число ходов и время выполнения.': 'What it does: steers the agent toward fast targeted tools (RAM slices, batched calls) instead of heavy scans.\nWhy: reduces round-trips and turnaround time.',
      'Что делает: отслеживает уже прочитанные в этом диалоге диапазоны строк и блокирует повторное чтение неизменённых файлов. Зачем: не тратит токены на перечитывание того, что уже есть в контексте.': 'What it does: tracks line ranges already read in this session and blocks duplicate reads of unchanged files.\nWhy: avoids burning tokens re-reading context you already have.',
      'Что делает: сжимает длинные повторяющиеся строки в логах тестов и сборок (алгоритм Drain3), сохраняя строки с ошибками. Зачем: в контекст попадает суть сбоя, а не тысячи однотипных строк прогресса.': 'What it does: compresses repetitive test/build log lines (Drain3) while pinning fault lines.\nWhy: puts the real error in context instead of thousands of noise lines.',
      'Что делает: следит за размером контекста диалога и готовит компактный дайджест при приближении к порогу. Зачем: предотвращает деградацию внимания модели и потерю цели в длинных чатах.': 'What it does: monitors dialog context size and prepares a compact digest as it nears the threshold.\nWhy: prevents attention decay and goal drift in long chats.',
      'Показывает, насколько заполнен текущий бюджет токенов до автоматической сборки дайджеста эпохи': 'Shows how full the current token budget is before automatic epoch digest compaction',
      'Объём контекста, при достижении которого роутер формирует компактный дайджест для продолжения без потери памяти': 'Context size at which the router builds a compact digest to continue without losing memory',
      'Выберите предел токенов до сжатия контекста в дайджест (120k рекомендуется)': 'Select token limit before compacting dialog context into a digest (120k recommended)',
      'Что делает: требует точечных замен через edit_file вместо полной перезаписи больших файлов. Зачем: защищает от случайного затирания чужого кода и сокращает объём генерации.': 'What it does: enforces surgical edit_file diffs instead of overwriting large files.\nWhy: prevents accidentally wiping unrelated code and cuts output tokens.',
      'Что делает: проверяет синтаксис итогового файла в оперативной памяти до его сохранения на диск. Зачем: отсекает опечатки со скобками и синтаксические поломки ещё до записи.': 'What it does: validates resulting file syntax in RAM before writing to disk.\nWhy: catches bracket typos and syntax breaks before saving.',
      'Что делает: автоматически делает резервный снимок файла перед каждой правкой агента. Зачем: позволяет в 1 клик откатить изменения в разделе «Снимки и откат правок».': 'What it does: automatically snapshots each file before the agent edits it.\nWhy: enables 1-click rollback in Snapshots & Rollback.',
      'Что делает: разрешает изолированные рабочие копии git worktree для параллельных агентов и экспериментов. Зачем: воркеры не конфликтуют друг с другом и не портят вашу основную папку.': 'What it does: enables isolated git worktree copies for parallel workers and experiments.\nWhy: keeps workers from conflicting or touching your main folder.',
      'Что делает: перед редактированием файла находит все модули, которые его импортируют или вызывают. Зачем: агент заранее видит «радиус взрыва» и не ломает соседние файлы.': 'What it does: finds all modules importing or calling a file before editing it.\nWhy: reveals blast radius upfront so downstream files do not break.',
      'Что делает: сразу после правки запускает быструю проверку синтаксиса/типов и обновляет RAM-индекс. Зачем: ловит ошибки компиляции в тот же момент, когда они появились.': 'What it does: runs instant syntax/type checks right after each edit and refreshes the RAM index.\nWhy: catches compile errors the moment they are introduced.',
      'Что делает: следит за сериями последовательных правок и предупреждает, если фиксы вызывают новые ошибки. Зачем: вовремя тормозит лавинообразные поломки.': 'What it does: tracks consecutive edit cascades and warns when fixes trigger new failures.\nWhy: halts snowballing regressions early.',
      'Что делает: автоматически находит и запускает именно те тесты, которые связаны с изменённым файлом. Зачем: быстрая проверка регрессий без ожидания всего тестового прогона проекта.': 'What it does: finds and runs only the test suites linked to edited files.\nWhy: verifies regressions fast without waiting for the entire test suite.',
      'Что делает: срабатывает при 3 однотипных ошибках или правках туда-сюда и блокирует слепые попытки. Зачем: заставляет агента остановиться и пересмотреть подход вместо траты квоты.': 'What it does: trips after 3 repeated failures or oscillation loops and blocks blind retries.\nWhy: forces the agent to rethink the approach instead of burning quota.',
      'Что делает: блокирует опасные команды терминала (удаление системных папок, утечка ключей) и чтение файлов с секретами (.env, *.pem, токены). Зачем: защищает ваш ПК и приватные ключи от случайного доступа агентом.': 'What it does: blocks dangerous shell commands and reads of secret files (.env, *.pem, tokens).\nWhy: protects your machine and private credentials from accidental exposure.',
      'Что делает: запрещает агенту ослаблять правила ESLint/Prettier/TSConfig ради «прохождения» проверки и обходить хуки через --no-verify. Зачем: сохраняет честное качество кода вместо подгонки конфигов под ошибку.': 'What it does: blocks weakening ESLint/Prettier/TSConfig rules or bypassing hooks with --no-verify.\nWhy: enforces real code fixes instead of silencing linters.',
      'Что делает: при запуске программ через ag watch перехватывает падения и стектрейсы и выводит плашку с кнопкой «В Композер». Зачем: позволяет в 1 клик отправить живую ошибку процесса агенту на починку.': 'What it does: captures crashes and stacktraces from ag watch processes and shows a "To Composer" alert.\nWhy: lets you send live runtime errors to the agent in 1 click.',
      'Что делает: считает скорость сжигания квоты за 30 и 60 минут и отслеживает попадания в префиксный кэш. Зачем: предупреждает о высоком расходе на главной карточке телеметрии.': 'What it does: tracks 30/60 min quota burn rate and prefix cache hit ratio.\nWhy: alerts you early on the main telemetry card when burn is high.',
      'Что делает: добавляет кнопку микрофона в Умный Композер (диктовка + структурирование текста локально). Зачем: удобно надиктовывать длинные задачи голосом.': 'What it does: adds a microphone button to Smart Composer (dictation + local prompt cleanup).\nWhy: convenient for dictating detailed tasks by voice.',
      'Что делает: вносит мелкие искусственные мутации в код (инверсия условий/констант) и проверяет, поймают ли их ваши тесты. Зачем: выявляет «бутафорские» тесты, которые всегда зелёные и ничего не проверяют.': 'What it does: injects small code mutations (condition/constant flips) to test whether your test suite catches them.\nWhy: exposes weak tests that pass even when logic breaks.',
      'Что делает: объединяет сканер безопасности AgentShield (проверка MCP, хуков и SKILL.md на секреты и prompt-injection) и «Инстинкты проекта» — повторяющиеся паттерны работы, которые можно закрепить как навык. Зачем: страхует конфиги от опасных примеров/утечек и превращает частые правила проекта в постоянные навыки.': 'What it does: combines AgentShield (scans MCP configs, hooks & SKILL.md for secrets and prompt injection) with Project Instincts (repeated workspace habits you can promote to skills).\nWhy: protects configs from leaks/unsafe snippets and turns recurring habits into permanent skills.',
      'Оценка безопасности конфигов, хуков и навыков проекта от 0 до 100 (A–F)': 'Security score of project configs, hooks, and skills from 0 to 100 (A–F)',
      'Что делает: сканирует конфиги MCP, хуки, переменные окружения и файлы SKILL.md на утечки секретов, опасные команды (curl|sh) и prompt-injection. Зачем: находит уязвимости в окружении агента до их срабатывания.': 'What it does: scans MCP configs, hooks, env files, and SKILL.md for secret leaks, unsafe commands (curl|sh), and prompt injection.\nWhy: catches security issues in agent config before they trigger.',
      'Что делает: загружает список паттернов, которые агент регулярно применяет в этом проекте (уверенность в % и число повторов xN). Зачем: зрелые инстинкты можно кнопкой Promote превратить в постоянный навык SKILL.md.': 'What it does: loads learned workspace habits (confidence % and observation count xN).\nWhy: mature instincts can be promoted into a permanent SKILL.md skill with one click.',
      'Что делает: управляет оформлением ответов, автокристаллизацией навыков, контролем завершения задач (GATES.md) и бэкапом настроек. Зачем: повышает дисциплину агента и позволяет быстро переносить ваш профиль роутера.': 'What it does: controls reply badges, skill crystallization, completion gates (GATES.md), and profile backups.\nWhy: enforces agent discipline and makes your router config portable.',
      'Что делает: добавляет компактную итоговую строку о режиме, сложности, модели и подключённых навыках на крупных задачах M/L/XL. Зачем: вы всегда видите, какая модель реально выполняла работу.': 'What it does: appends a compact summary badge (mode, grade, model, active skills) on M/L/XL tasks.\nWhy: always shows which model actually executed the work.',
      'Что делает: выделяет повторяющиеся рабочие приёмы и ошибки в проекте и накапливает их как инстинкты для последующего превращения в навыки. Зачем: роутер адаптируется к правилам именно вашего репозитория.': 'What it does: extracts recurring project habits and pitfalls into instincts for promotion into skills.\nWhy: adapts the router to your specific repository conventions.',
      'Что делает: проверяет перед завершением ответа, что не оставлены TODO/FIXME-заглушки, не пересобрана панель ui.html и выполнены условия GATES.md. Зачем: не даёт агенту бросить задачу на полпути.': 'What it does: verifies before finishing that no TODO/FIXME stubs remain, ui.html is rebuilt, and GATES.md checks pass.\nWhy: stops the agent from leaving work half-finished.',
      'Файл GATES.md хранит обязательные критерии приёмки (тесты, билд, линт), которые проверяет Unlazy Gate': 'GATES.md defines mandatory completion checks (tests, build, lint) enforced by Unlazy Gate',
      'Проверить статус выполнения обязательных условий в файле GATES.md': 'Check current pass/fail status of mandatory checks in GATES.md',
      'Создать шаблон файла GATES.md в корне проекта для автоматического контроля приёмки': 'Create a template GATES.md file in project root for automated completion checks',
      'Что делает: показывает архитектурные кластеры графа кода и реестр сознательных компромиссов с метками shortcut: в комментариях. Зачем: помогает вовремя возвращаться к отложенным упрощениям и видеть перегруженные хабы.': 'What it does: shows code graph clusters and deliberate tech-debt markers (shortcut:) in comments.\nWhy: tracks deferred shortcuts and overcrowded hub modules.',
      'Экспорт и восстановление файла router-state.json со всеми вашими настройками и лимитами': 'Export and restore router-state.json with all your settings and hardware limits',
      'Сохранить копию текущих настроек роутера (router-state.json)': 'Save a backup copy of current router settings (router-state.json)',
      'Восстановить ранее сохранённый профиль настроек роутера': 'Restore a previously saved router settings profile',
      'Что делает: тонкие параметры кэша проекта в оперативной памяти (In-RAM) и подключения к локальному серверу Ollama. Зачем: позволяет указать нестандартный порт, свои модели, размер окна контекста и пути хранения весов.': 'What it does: advanced settings for In-RAM project cache and local Ollama server connection.\nWhy: lets you set custom endpoints, models, context window, and weight directories.',
      'Что делает: кэширует файлы проекта, AST-символы и граф зависимостей в оперативной памяти RAM-демона. Зачем: даёт мгновенные поиски и срезы кода (<1 мс) без чтения с диска.': 'What it does: caches project files, AST symbols, and dependency graph in the RAM daemon.\nWhy: delivers instant searches and code slices (<1 ms) with zero disk reads.',
      'Что делает: автоматически индексирует открытый проект в оперативную память при старте новой сессии. Зачем: к первому вашему запросу карта кода и срезы уже прогреты.': 'What it does: automatically warms the open workspace into RAM when a new session starts.\nWhy: repo map and slices are ready before your very first prompt.',
      'Что делает: автоматически запускает локальный процесс ollama serve, если он ещё не активен при обращении. Зачем: не нужно открывать Ollama вручную перед работой.': 'What it does: automatically launches local ollama serve if it is not running when needed.\nWhy: saves starting Ollama manually before working.',
      'Что делает: показывает в подсказках статус доступности локального GPU перед выполнением крупных задач. Зачем: напоминает, когда локальное сжатие или семантический поиск готовы помочь.': 'What it does: includes local GPU availability hints before heavy tasks.\nWhy: reminds you when local distillation or semantic search can assist.',
      'Что делает: выгружает модели Ollama из видеопамяти при закрытии Antigravity. Зачем: освобождает VRAM для других программ сразу после окончания работы.': 'What it does: unloads Ollama models from GPU VRAM when Antigravity exits.\nWhy: frees VRAM for other apps right after finishing work.',
      'Максимальный бюджет оперативной памяти (ramMaxBudgetMb), выделяемый под кэш файлов проекта': 'Max RAM budget (ramMaxBudgetMb) allocated for the project file cache',
      'Локальный адрес API Ollama (разрешены только адреса loopback: 127.0.0.1 / localhost)': 'Local Ollama API URL (loopback addresses only: 127.0.0.1 / localhost)',
      'Имя модели Ollama для сжатия логов, автодополнения и локального RAG-чата': 'Ollama model name for log distillation, autocomplete, and local RAG chat',
      'Имя модели эмбеддингов Ollama для векторного поиска по смыслу': 'Ollama embedding model name for semantic vector search',
      'Сколько времени модели остаются в VRAM после запроса (Keep-Alive) и размер контекста Ollama': 'How long models stay loaded in VRAM after a request (Keep-Alive) and Ollama context window size',
      'Сохранить изменённые параметры Ollama, моделей и лимита In-RAM в настройки плагина': 'Save updated Ollama, model, and In-RAM budget settings into plugin state',
      'Калибровка ОЗУ, потоков CPU, видеопамяти VRAM и выбор тарифа Pro / Ultra': 'Calibrate RAM, CPU threads, GPU VRAM, and choose Pro / Ultra tier',
      'Настройка языка ответов, порога вопросов, интервью Grill-Me и экономии кода': 'Configure reply language, confirmation threshold, Grill-Me interview, and code reuse',
      'Выбор темы пульта, краткого или полного режима и показа дизайн-витрины A/B/C': 'Choose panel theme, Lite/Full view mode, and A/B/C UI design showroom',
      'Профиль контуров защиты (Лёгкий / Стандарт / Строгий) и запуск Фонового Дозора': 'Choose guardrail strictness preset (Minimal / Standard / Strict) and Background Sentinel',
      'Сколько других файлов проекта импортируют этот файл (чем больше — тем выше риск поломок при правке)': 'How many other project files import this file (higher count means higher break risk on edit)',
      'Сколько модулей и зависимостей импортирует сам этот файл': 'How many modules and dependencies this file imports itself',
      'Пульс защиты и инстинктов': 'Guard & Instincts Pulse',
      'Контуры защиты': 'Guard Channels',
      'Индикаторы защиты': 'Guard Indicators',
      'Баги и Фоновый Дозор': 'Bugs & Background Sentinel',
      'Безопасность AgentShield': 'AgentShield Security',
      'Риски: грабли, хрупкость и Circuit Breaker': 'Risks: Pitfalls, Fragility & Circuit Breaker',
      'Среда, GATES.md и техдолг': 'Environment, GATES.md & Tech Debt',
      'Выбрать конкретную проверку': 'Choose a targeted check',
      'Проверить всё': 'Check all',
      'Глубокий стресс-аудит': 'Deep Stress Audit',
      'Запустить глубокий стресс-аудит безопасности, гонок, утечек и контрактов в чат': 'Run a deep stress audit for security, races, leaks, and contracts in chat',
      'Запустить все локальные проверки сразу (0 облачных токенов): Дозор, AgentShield, Инстинкты, Риски и Среда': 'Run all local offline checks at once (0 cloud tokens): Sentinel, AgentShield, Instincts, Risks, and Environment',
      'Что делает: сводит все контуры защиты, баги, AgentShield, инстинкты, хрупкость и диагностику среды в 5 кружочков-индикаторов. Зачем: все находки и действия в 1 клик без поиска по длинным экспертным спискам.': 'What it does: unifies all guardrails, bugs, AgentShield, instincts, fragility, and runtime diagnostics into 5 circular notification indicators.\nWhy: inspect findings and take 1-click actions without digging through long expert lists.',
      'Баги и Дозор: сломанные контракты, находки BugBot, клоны и сбои Wiretap. Нажмите для списка и починки в 1 клик.': 'Bugs & Sentinel: broken contracts, BugBot findings, clones, and Wiretap faults. Click for 1-click fixes.',
      'Баги и Фоновый Дозор: сломанные контракты, BugBot, SimHash-клоны и сбои Wiretap': 'Bugs & Sentinel: broken contracts, BugBot, SimHash clones, and Wiretap faults',
      'Щит (AgentShield): проверка MCP, хуков и SKILL.md на утечки секретов и prompt-injection.': 'Shield (AgentShield): audits MCP configs, hooks, and SKILL.md for secret leaks and prompt injection.',
      'Щит (AgentShield): проверка MCP, хуков и SKILL.md на секреты и prompt-injection': 'Shield (AgentShield): audits MCP configs, hooks, and SKILL.md for secrets and prompt injection',
      'Инстинкты проекта: накопленные паттерны, готовые к превращению в постоянный навык SKILL.md.': 'Project Instincts: learned patterns ready to promote into permanent SKILL.md skills.',
      'Инстинкты проекта: повторяющиеся паттерны, готовые к превращению в навык SKILL.md': 'Project Instincts: recurring patterns ready to promote into SKILL.md skills',
      'Риски: Реестр грабель, хрупкие файлы Bayesian v2 и автомат Circuit Breaker.': 'Risks: Pitfall Ledger, Bayesian v2 fragile files, and Circuit Breaker.',
      'Риски: Реестр грабель, хрупкие файлы Bayesian v2 и автомат Circuit Breaker': 'Risks: Pitfall Ledger, Bayesian v2 fragile files, and Circuit Breaker',
      'Среда и контроль: Health-Doctor, чеклист GATES.md и техдолг shortcut:.': 'Environment & Gates: Health-Doctor, GATES.md checklist, and shortcut: tech debt.',
      'Среда и контроль: Health-Doctor, чеклист GATES.md и техдолг shortcut:': 'Environment & Gates: Health-Doctor, GATES.md checklist, and shortcut: tech debt',
      'Объём файла в строках кода': 'File size in lines of code',
      'Индекс надёжности Bayesian v2: снижается, если в файле часто случаются откаты и ошибки тестов': 'Bayesian v2 reliability index: drops when rollbacks or test failures happen often in this file',
      'Список зависимых модулей в 1–2 шагах, которые может задеть изменение этого файла': 'Dependent modules within 1–2 hops that edits to this file could impact',
      'Модули, от которых зависит выбранный файл': 'Modules that the selected file depends on',
      'Ключевые экспортируемые функции, классы и краткий паспорт файла': 'Key exported functions, classes, and concise file purpose card',
      'Быстрый выбор набора локальных движков ускорения GPU, CPU и ОЗУ': 'Quick preset for local GPU, CPU, and RAM acceleration engines',
      'Выбрана ручная комбинация движков': 'Custom engine combination active',
      'Только сжатие логов на GPU и базовый триграммный индекс CPU': 'GPU log distillation and basic CPU trigram index only',
      'Поиск по смыслу, ревизор правок и все CPU-движки без агрессивного кэша в ОЗУ': 'Semantic search, diff critic, and all CPU engines without aggressive RAM caching',
      'Все 9 движков GPU, CPU и ОЗУ-ускорителей включены': 'All 9 GPU, CPU, and RAM acceleration engines enabled',
      'Тонкая настройка отдельных движков GPU, CPU и ускорителей ОЗУ': 'Fine-tune individual GPU, CPU, and RAM acceleration engines',
      'Готовые профили активности Фонового Дозора в паузах работы': 'Quick presets for Background Sentinel idle activity',
      'Выбрана ручная комбинация модулей Дозора': 'Custom Sentinel module combination active',
      'Полностью выключить фоновый Дозор': 'Disable Background Sentinel completely',
      'Только быстрые проверки CPU+RAM и LSP без запуска GPU-моделей': 'Fast CPU+RAM and LSP checks only without running GPU models',
      'Стандартный баланс: CPU-контракты, LSP, GPU BugBot и паспорта модулей': 'Standard balance: CPU contracts, LSP, GPU BugBot, and module passports',
      'Полный Дозор + фоновый автопрогон микро-тестов в песочнице': 'Full Sentinel + background sandbox micro-test runner',
      'Тонкое управление подсистемами Фонового Дозора, LSP и Wiretap': 'Fine-tune Background Sentinel, LSP, and Wiretap subsystems',
      'Набор модулей разведки кода, памяти между чатами и экономии токенов': 'Preset for codebase intelligence, cross-chat memory, and token savings',
      'Выбрана ручная комбинация модулей разведки и бюджета': 'Custom intelligence and token budget combination active',
      'Основная карта, срезы, триаж и сжатие без Bayesian/PageRank': 'Core repo map, slices, triage, and masking without Bayesian/PageRank',
      'Включены все 12 контуров разведки, памяти и экономии токенов': 'All 12 intelligence, memory, and token-saving modules enabled',
      'Только карта проекта; срезы, триаж и экономия токенов выключены': 'Project map only; slicing, triage, and token-saving guards disabled',
      'Отдельные контуры разведки проекта, памяти сессий и экономии токенов': 'Individual codebase intelligence, session memory, and token budget toggles',
      'Набор контуров безопасности, отката и автопроверки правок': 'Preset for edit safety, rollback snapshots, and auto-verification',
      'Выбрана ручная комбинация контуров безопасности': 'Custom safety contour combination active',
      'Базовые патчи, снимки отката, синтаксис, стоп-кран и фаервол без тяжёлых каскадов': 'Basic patches, checkpoints, syntax check, circuit breaker, and firewall without heavy cascades',
      'Все 11 штатных контуров защиты и тестов (без мутационного фаззинга)': 'All 11 standard safety & test contours (without mutation fuzzing)',
      'Максимум: все 12 контуров безопасности, включая Mutation Guard': 'Maximum: all 12 safety contours including Mutation Guard',
      'Тонкая настройка контуров верификации, изоляции и защиты секретов': 'Fine-tune verification, isolation, and secret protection contours',
      'Память In-RAM: держит разобранные файлы, AST-карту и зависимости проекта в ОЗУ для срезов <1 мс.': 'In-RAM Memory: keeps parsed files, AST map, and dependency graph in RAM for <1 ms slices.',
      'Видеомодель GPU (Ollama): локальное сжатие логов, поиск по смыслу и ревью диффов без расхода облачной квоты.': 'Local GPU Model (Ollama): local log distillation, semantic search, and diff review with zero cloud quota.',
      'Потоки CPU: пул фоновых воркеров для индекса триграмм BM25F, ранжирования поиска и микро-тестов.': 'CPU Threads: background worker pool for BM25F trigram indexing, search reranking, and micro-tests.',
      'Включить или выключить локального GPU-помощника (Ollama)': 'Enable or disable local GPU copilot (Ollama)',
      'Включить или выключить многопоточный пул CPU (разбор AST, чанки, поиск)': 'Enable or disable multi-core CPU worker pool (AST parsing, chunks, search)',
      'История изменений (Что нового по версиям)': 'Changelog (What\'s new by version)',
      'История изменений': 'Changelog',
      'Запись дебаг-лога и экспорт отчёта диагностики': 'Record debug log and export diagnostic report',
      'Диагностика и лог': 'Diagnostics & Debug Log',
      'Поиск по версиям и изменениям...': 'Search versions & changes...',
      'Поиск по истории изменений': 'Search changelog',
      'Открыть страницу релизов на GitHub': 'Open GitHub Releases page',
      'Полностью отключить запись диагностического лога': 'Disable diagnostic logging completely',
      'Записывать только ошибки и предупреждения без потери скорости': 'Record only errors and warnings with zero overhead',
      'Подробная запись событий хуков, обновлений и UI для отчёта о проблеме': 'Record detailed hook, updater, and UI events to diagnose issues',
      'Скачать обезличенный JSON-пакет с логом, настройками и диагностикой среды': 'Download redacted JSON bundle with logs, settings, and environment info',
      'Скопировать краткую Markdown-сводку для отправки разработчику или в GitHub Issue': 'Copy concise Markdown summary for support or GitHub Issue',
      'Удалить накопленные записи локального дебаг-лога': 'Clear local debug log entries',
      'Закрыть': 'Close',
      'Версии релиза': 'Release versions',
      'Режим записи лога': 'Debug log mode',
      'Обновить список событий дебаг-лога': 'Refresh debug log entries',
      'Стек проекта и диагностика': 'Project stack & diagnostics',
      'Квота 5-часового окна — нажмите, чтобы перейти к статистике и страховке квоты': '5-hour quota window — click to jump to stats and quota failover',
      'Заполнение контекста эпохи — нажмите, чтобы перейти к порогу сжатия': 'Epoch context fill — click to jump to compaction threshold',
      'Что делает: включает и настраивает 24 защитных и аналитических модуля плюс сканер AgentShield, работающие в хуках до и после каждого шага ИИ. Зачем: предотвращает чтение лишних файлов, скрытые поломки связей, утечки секретов и ошибки без проверки.': 'What it does: toggles 24 analysis & safety modules plus AgentShield running in pre/post AI hooks.\nWhy: prevents redundant reads, dependency breaks, secret leaks, and unverified edits.',
      'Разделы панели': 'Panel sections',
      'Ежедневный пульт: проект, пульс защиты, единый профиль и Композер': 'Daily cockpit: project, guard pulse, unified profile & Composer',
      'Экономия токенов, 5-часовая квота, Командный Рой, снимки отката и Bayesian v2': 'Token savings, 5h quota, Swarm, rollback snapshots & Bayesian v2',
      'RAM, GPU VRAM, CPU потоки, модели Ollama и движки ускорения': 'RAM, GPU VRAM, CPU threads, Ollama models & acceleration engines',
      'Режим агента, Фоновый Дозор, дизайн-витрина, навыки ИИ-Пилота и экспертные контуры защиты': 'Agent mode, Background Sentinel, UI showroom, AI Pilot skills & expert safety contours',
      'Показать все разделы панели сплошным списком': 'Show all panel sections in one continuous list',
      'Единый профиль работы': 'Unified operating profile',
      'Синхронно переключает профиль ускорения GPU/CPU, Дозор, хуки, разведку и защиту правок в 1 клик': 'Synchronously switches GPU/CPU acceleration, Sentinel, hooks, intelligence & edit safety in 1 click',
      'Выбор единого профиля': 'Select unified profile',
      'Беречь квоту и ресурсы: Ускорение Эконом · Дозор Тихий · Хуки Лёгкий · Разведка Базовый · Защита Лёгкий': 'Save quota & resources: Accel Eco · Sentinel Quiet · Hooks Minimal · Intel Basic · Safety Light',
      'Рекомендуемый режим на каждый день: Ускорение Баланс · Дозор Полный · Хуки Стандарт · Разведка Полный · Защита Стандарт': 'Recommended daily mode: Accel Balanced · Sentinel Full · Hooks Standard · Intel Full · Safety Standard',
      'Максимум защиты и скорости: Ускорение Максимум · Дозор Максимум · Хуки Строгий · Разведка Полный · Защита Параноик': 'Maximum safety & speed: Accel Max · Sentinel Max · Hooks Strict · Intel Full · Safety Paranoid',
      'Язык интерфейса, тариф Pro / Ultra и локальные ресурсы ПК (RAM, CPU, GPU)': 'Interface language, Pro / Ultra tier, and local PC resources (RAM, CPU, GPU)',
      'Режим контроля ИИ, превью дизайна UI, теневые бэкапы и Фоновый Дозор': 'AI control mode, UI design preview, shadow snapshots, and Background Sentinel',
      'Умный чат: ввод промпта с автодополнением из RAM, @файлами, скриншотами и локальным RAG': 'Smart Chat: prompt input with RAM autocomplete, @files, screenshots & local RAG',
      'Поведение агента: тариф, советник/автопилот, превью дизайна A/B/C и Командный Рой': 'Agent behavior: tier, advisor/autopilot, A/B/C design preview & Agent Swarm',
      'Статистика: экономия токенов по слоям, 5-часовое окно квоты и маршрут страховки': 'Stats: per-layer token savings, 5h quota window & failover route',
      'ПК: ресурсы RAM, GPU VRAM, CPU потоки, модели Ollama и движки ускорения': 'PC: RAM, GPU VRAM, CPU threads, Ollama models & acceleration engines',
      'Баги и Дозор: Фоновый Дозор, снимки отката, Git-песочницы, Circuit Breaker и хрупкость файлов': 'Bugs & Sentinel: Background Sentinel, rollback snapshots, Git worktrees, Circuit Breaker & file fragility',
      'Память проекта: контекст эпох, модули разведки, NVMe SQLite, реестр граблей и инстинкты': 'Project Memory: epoch context, intel modules, NVMe SQLite, pitfall ledger & instincts',
      'Настройки: навыки ИИ-Пилота, профиль хуков, контуры безопасности, AgentShield и бэкап профиля': 'Settings: AI Pilot skills, hook profile, safety contours, AgentShield & profile backup',
      'Включить или выключить быстрый кэш проекта в оперативной памяти (In-RAM)': 'Enable or disable fast In-RAM project cache',
      'Что делает: управляет параллельным Командным Роем (/swarm), моделью воркеров и проверкой диффов. Зачем: ускоряет крупные многомодульные задачи без перерасхода квоты на мелких.': 'What it does: configures parallel Agent Swarm (/swarm), worker model tier, and diff verification.\nWhy: speeds up multi-module tasks without wasting quota on small ones.',
      'Что делает: показывает реальную экономию токенов локальными слоями расширения (RAM, CPU, GPU) и локальную оценку 5-часового темпа квоты. Зачем: помогает видеть окупаемость локального движка без примеси встроенного кэша Google и вовремя контролировать темп квоты.': 'What it does: shows real cloud token savings from local layers (RAM, CPU, GPU) and local 5h quota burn-rate estimates.\nWhy: reveals local engine ROI and helps manage quota pace.',
      'Что делает: задаёт адрес локального сервера Ollama, таймауты хранения весов в VRAM, размер контекста и папки программы/моделей. Зачем: позволяет указать нестандартный порт, размер окна контекста и отдельные диски для GGUF-весов.': 'What it does: configures local Ollama endpoint, VRAM keep-alive timeouts, context size, and install/model directories.\nWhy: lets you set custom ports, context windows, and model drives.',
      'Что делает: объединяет автомат Circuit Breaker, статус автопилота, рейтинг хрупких файлов Bayesian v2, чеклист GATES.md и техдолг shortcut:. Зачем: останавливает зацикливания, подсвечивает проблемные файлы и следит за приёмкой задач.': 'What it does: combines Circuit Breaker, autopilot status, Bayesian v2 file fragility, GATES.md checklist, and shortcut: tech debt.\nWhy: stops edit loops, highlights fragile files, and enforces task completion.',
      'Что делает: отслеживает заполнение эпохи диалога, сжимает контекст и управляет 12 модулями разведки кода и памяти. Зачем: экономит 60–80% входных токенов и удерживает фокус в длинных сессиях.': 'What it does: tracks dialog epoch usage, compacts context, and manages 12 code intelligence & memory modules.\nWhy: saves 60-80% of input tokens and preserves focus in long sessions.',
      'Повторяющиеся паттерны работы в проекте, готовые к превращению в постоянный навык SKILL.md': 'Recurring project workflow patterns ready to be promoted into permanent SKILL.md skills',
      'Что делает: настраивает строгость хуков, 12 контуров безопасности, Unlazy Gate и сканер AgentShield. Зачем: предотвращает поломки, утечки секретов и ошибки без проверки.': 'What it does: configures hook strictness, 12 safety contours, Unlazy Gate, and AgentShield scanner.\nWhy: prevents regressions, secret leaks, and unverified changes.',
      'Что делает: сканер безопасности AgentShield проверяет MCP, хуки и SKILL.md на секреты и prompt-injection. Зачем: страхует конфиги от опасных примеров и утечек до их срабатывания.': 'What it does: AgentShield security scanner inspects MCP configs, hooks, and SKILL.md for secrets and prompt injection.\nWhy: protects your environment from unsafe examples and leaks.',
      'Что делает: проверяет перед завершением ответа, что не оставлены TODO/FIXME-заглушки, пересобрана панель ui.html и выполнены условия GATES.md. Зачем: не даёт агенту бросить задачу на полпути.': 'What it does: verifies before finishing that no TODO/FIXME stubs remain, ui.html is rebuilt, and GATES.md checks pass.\nWhy: stops the agent from leaving work half-finished.',
      'Сразу применить текущие изменения без перехода на вторую вкладку': 'Apply current changes immediately without switching to step 2',
      'Авторежим включён: проект определяется по активному чату': 'Auto mode is on: project is detected from the active chat',
      'Недавние выполненные задачи': 'Recently completed tasks',
      'Скрыть выполненную задачу': 'Hide completed task',
      'Перед обновлением UI агент уточняет визуальное направление и готовит 3 интерактивных примера (A/B/C).': 'Before UI updates, the agent clarifies visual direction and prepares 3 interactive examples (A/B/C).',
      '80k токенов: раннее сжатие контекста для экономии входных токенов': '80k tokens: early context compaction to save input tokens',
      '120k токенов (рекомендуется): оптимальный баланс глубины памяти и стоимости кэша': '120k tokens (recommended): optimal balance of memory depth and cache cost',
      '180k токенов: длинная эпоха для масштабных многофайловых сессий': '180k tokens: long epoch for large multi-file sessions',
      '250k токенов: максимальный буфер истории до сборки дайджеста': '250k tokens: maximum history buffer before building a digest',
      'Язык интерфейса боковой панели и уведомлений': 'Sidecar panel and notification language',
      'Списки диагностики': 'Diagnostic lists',
      'Резервные снимки файлов, откат ходов и Git-песочницы': 'File rollback snapshots, turn rollbacks, and Git sandboxes',
      'Рейтинг файлов с повторными сбоями и отказами тестов (Bayesian v2)': 'Ranking of files with repeat failures and test breaks (Bayesian v2)',
      'Журнал зафиксированных падений тестов и откатов (Pitfall Ledger)': 'Log of recorded test failures and rollbacks (Pitfall Ledger)',
      'Что делает: локальная база знаний проекта на SQLite WAL — хранит удачные починки багов («рецепты побед»), эпизоды прошлых чатов, инстинкты и связи с соседними репозиториями. Зачем: позволяет мгновенно находить проверенные решения и адаптировать навыки под проект.': 'What it does: local SQLite WAL knowledge base storing bug-fix win recipes, session episodes, instincts, and linked sibling repos.\nWhy: finds proven fixes fast and adapts skills to your project.',
      'Разделы базы опыта': 'Experience hub sections',
      'Успешные починки багов и прошлые эпизоды сессий': 'Successful bug fixes and past session episodes',
      'Связанные соседние репозитории для кросс-проектного поиска': 'Linked sibling repositories for cross-project search',
      'Автоматический прогрев памяти и управление процессом Ollama': 'Automatic RAM warmup and Ollama process management',
      'Инстинкты проекта': 'Project instincts',
      'Голосовой ввод': 'Voice input',
      'Включить In-RAM кэш': 'Enable In-RAM cache',
      'Включить GPU-помощник': 'Enable GPU copilot',
      'Включить пул потоков CPU': 'Enable CPU worker pool',
      'Порог сжатия эпохи': 'Epoch compaction threshold',
      'Версия, обновления и история изменений': 'Version, updates and changelog',
      'Проверить обновления расширения': 'Check extension updates',
      'Глубина локального обхода': 'Local traversal depth',
      'Сводка ответа ИИ на карте': 'AI response summary on map',
      'Меню действий узла': 'Node actions menu',
      'Инспектор выбранного файла': 'Selected file inspector',
      'Интерактивный гид по панели (Скан-Бот)': 'Interactive panel guide (Scan-Bot)',
      'Открыть гид по панели': 'Open panel guide',
      'Статистика: реальная экономия токенов по слоям и счётчик ходов за 5 часов': 'Stats: real token savings by layer and 5h turn activity counter',
      'Показывает реальную экономию токенов локальными слоями расширения (RAM, CPU, GPU) и счётчик ходов за 5 часов без выдуманной квоты.': 'Shows real cloud token savings from local layers (RAM, CPU, GPU) and a plain 5h turn counter without estimated quota.',
      'Ракурс статистики': 'Stats lens',
      'Закрыть гид': 'Close guide',
      'Вставить @README.md в поле ввода': 'Insert @README.md into prompt',
      'Вставить @package.json в поле ввода': 'Insert @package.json into prompt',
      'Быстрая проверка git status и диффа': 'Quick git status and diff check',
      'Покажи последние изменённые файлы (git status) и проверь дифф': 'Show recently modified files (git status) and inspect the diff',
      'Фильтровать слой RAM': 'Filter RAM layer',
      'Фильтровать слой CPU': 'Filter CPU layer',
      'Фильтровать слой GPU': 'Filter GPU layer',
      'Разделы вкладки Баги': 'Bugs tab sections',
      'Фоновый Дозор, контракты CPU, паспорта GPU, BugBot и список находок': 'Background Sentinel, CPU contracts, GPU passports, BugBot & findings list',
      'Стоп-кран, Надёжность ИИ, приёмка GATES, снимки отката, хрупкие файлы и грабли': 'Circuit Breaker, AI Reliability, GATES acceptance, rollback snapshots, fragile files & pitfalls',
      'Включить локальную GPU (Ollama)': 'Enable local GPU (Ollama)',
      'Разведка и токены': 'Recon & Tokens',
      'Тонкая настройка диалога и промптов': 'Fine-tune dialog & prompts',
      'Авто M+ · Full': 'Auto M+ · Full',
      'Дополнительные правила интервью перед кодом, компиляции внутреннего ТЗ, переиспользования кода и плотности ответов': 'Extra rules for pre-code interview, internal spec compilation, code reuse, and response density',
      'Живой статус Командного Роя (Дежурный / Активен / Откл.)': 'Live Agent Swarm status (Standby / Active / Off)',
      'Дежурный': 'Standby'
    };

    function translateUiString(raw, dict) {
      if (typeof raw !== 'string' || !raw) return raw;
      const lead = raw.match(/^\s*/)[0];
      const trail = raw.match(/\s*$/)[0];
      const core = raw.replace(/\s+/g, ' ').trim();
      if (!core) return raw;
      if (Object.prototype.hasOwnProperty.call(dict, core)) {
        return lead + dict[core] + trail;
      }
      const wizTitleMatch = core.match(/^The Tunnel · Мастер (v[\d.]+)$/);
      if (wizTitleMatch) {
        return lead + 'The Tunnel · Setup Wizard ' + wizTitleMatch[1] + trail;
      }
      return raw;
    }

    let _lastAppliedUiLang = '';
    let _uiLangReqSeq = 0;
    let _lastConfirmedUiLangSeq = 0;
    let _uiLangInFlightCount = 0;
    let _lastConfirmedUiLanguage = '';
    let _uiLangConfirmedBaseline = '';

    function syncConfirmedUiLanguageBaseline(lang) {
      if (_uiLangInFlightCount > 0) return;
      const valid = normalizeUiLanguage(lang);
      _lastConfirmedUiLanguage = valid;
      _uiLangConfirmedBaseline = valid;
    }
    const I18N_DYNAMIC_NODE_IDS = new Set([
      'ramUnitStateBadge',
      'gpuUnitStateBadge',
      'cpuUnitStateBadge',
      'ramUnitMetricVal',
      'ramUnitCapPct',
      'ramUnitOpText',
      'gpuUnitMetricVal',
      'gpuUnitGgufPill',
      'gpuUnitCapPct',
      'gpuUnitOpText',
      'cpuUnitMetricVal',
      'cpuUnitCapPct',
      'cpuUnitOpText',
      'btn-ramBudgetMain',
      'btn-gpuVramCap',
      'btn-cpuThreadsCap',
      'sel-ramBudgetMain',
      'sel-gpuVramCap',
      'sel-cpuThreadsCap',
      'ramCacheSubLine',
      'gpuRamSectionLegend',
      'sentinelLiveBadge',
      'sentinelHealthVal',
      'sentinelCardsVal',
      'sentinelBugBotVal',
      'sentinelSpecVal',
      'roiQuotaStatusLabel',
      'roiQuotaValueLabel',
      'roiQuotaAdviceText',
      'metricSavedRamPct',
      'metricSavedCpuPct',
      'metricSavedGpuPct',
      'metricTotalSaved',
      'metricSavedRamVal',
      'metricSavedCpuVal',
      'metricSavedGpuVal',
      'allChatsSummaryLabel',
      'roiHoverReadout',
      'comboFailoverText',
      'roiPeriodGainPill',
      'u3TopReserveInline',
      'metricSavedRamOps',
      'metricSavedCpuOps',
      'metricSavedGpuOps'
    ]);

    function walkAndTranslateDom(node, lang) {
      if (!node) return;
      if (node.nodeType === 3) {
        const curVal = node.nodeValue;
        if (typeof curVal !== 'string' || !curVal.trim()) return;
        let orig = I18N_ORIG_TEXT.get(node);
        if (orig === undefined) {
          if (/[А-Яа-яЁё]/.test(curVal)) {
            orig = curVal;
            I18N_ORIG_TEXT.set(node, orig);
          } else {
            return;
          }
        }
        node.nodeValue = lang === 'ru' ? orig : translateUiString(orig, UI_RU_TO_EN_TEXT);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE') return;
      if (typeof node.getAttribute === 'function' && node.getAttribute('data-i18n-dynamic') === '1') {
        return;
      }

      const lastAttrsMap = (typeof I18N_LAST_APPLIED_ATTRS !== 'undefined') ? I18N_LAST_APPLIED_ATTRS : null;
      for (let i = 0; i < I18N_ATTR_NAMES.length; i++) {
        const attrName = I18N_ATTR_NAMES[i];
        if (typeof node.getAttribute !== 'function') break;
        const val = node.getAttribute(attrName);
        if (typeof val === 'string' && val.trim()) {
          let attrBag = I18N_ORIG_ATTRS.get(node);
          let lastBag = lastAttrsMap ? lastAttrsMap.get(node) : null;
          if (attrBag && Object.prototype.hasOwnProperty.call(attrBag, attrName)) {
            const origAttr = attrBag[attrName];
            const lastApplied = lastBag ? lastBag[attrName] : undefined;
            if (val !== origAttr && (lastApplied === undefined || val !== lastApplied)) {
              delete attrBag[attrName];
              if (lastBag) delete lastBag[attrName];
              continue;
            }
          }
          if (!attrBag || !Object.prototype.hasOwnProperty.call(attrBag, attrName)) {
            if (/[А-Яа-яЁё]/.test(val)) {
              const enCandidate = translateUiString(val, UI_RU_TO_EN_ATTR);
              if (enCandidate !== val) {
                if (!attrBag) {
                  attrBag = {};
                  I18N_ORIG_ATTRS.set(node, attrBag);
                }
                attrBag[attrName] = val;
              }
            }
          }
          if (attrBag && Object.prototype.hasOwnProperty.call(attrBag, attrName)) {
            const origAttr = attrBag[attrName];
            const nextAttr = lang === 'ru' ? origAttr : translateUiString(origAttr, UI_RU_TO_EN_ATTR);
            if (val !== nextAttr) {
              node.setAttribute(attrName, nextAttr);
            }
            if (lastAttrsMap) {
              if (!lastBag) {
                lastBag = {};
                lastAttrsMap.set(node, lastBag);
              }
              lastBag[attrName] = nextAttr;
            }
          }
        }
      }

      if (node.id && I18N_DYNAMIC_NODE_IDS.has(node.id)) {
        const dynKids = node.childNodes;
        if (dynKids && dynKids.length) {
          for (let i = 0; i < dynKids.length; i++) {
            const child = dynKids[i];
            if (!child || child.nodeType !== 3 || typeof child.nodeValue !== 'string') continue;
            const curVal = child.nodeValue;
            if (!curVal.trim()) continue;
            const orig = I18N_ORIG_TEXT.get(child);
            if (orig !== undefined) {
              const enVal = translateUiString(orig, UI_RU_TO_EN_TEXT);
              if (curVal !== orig && curVal !== enVal) {
                I18N_ORIG_TEXT.delete(child);
                continue;
              }
              child.nodeValue = lang === 'ru' ? orig : enVal;
            } else if (/[А-Яа-яЁё]/.test(curVal)) {
              const enCandidate = translateUiString(curVal, UI_RU_TO_EN_TEXT);
              if (enCandidate !== curVal) {
                I18N_ORIG_TEXT.set(child, curVal);
                if (lang !== 'ru') child.nodeValue = enCandidate;
              }
            }
          }
        }
        return;
      }

      const kids = node.childNodes;
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i++) {
          walkAndTranslateDom(kids[i], lang);
        }
      }
    }

    function applyUiLanguageDom(lang, force, opts) {
      const valid = normalizeUiLanguage(lang);
      const skipChangelog = Boolean(opts && opts.skipChangelogInvalidate);
      if (valid !== currentUiLanguage && typeof hideCustomTooltip === 'function') {
        hideCustomTooltip();
      }
      const alreadyApplied = !force &&
        _lastAppliedUiLang === valid &&
        document.body &&
        document.body.getAttribute('data-ui-language') === valid;
      currentUiLanguage = valid;
      try {
        if (document.documentElement) {
          document.documentElement.setAttribute('lang', valid);
        }
        if (document.body) {
          document.body.setAttribute('data-ui-language', valid);
        }
        document.querySelectorAll('#settingsLanguageGroup .lang-pill-btn').forEach(function (btn) {
          const bLang = btn.getAttribute('data-lang') || btn.getAttribute('data-arg');
          btn.classList.toggle('active', bLang === valid);
        });
      } catch {}
      if (!alreadyApplied && document.body) {
        walkAndTranslateDom(document.body, valid);
      }
      try {
        const defaultPairs = [
          ['roiQuotaValueLabel', '0 ход.', '0 turns'],
          ['u3TopReserveInline', 'всего: 0', 'total: 0'],
          ['roiQuotaAdviceText', 'Временные паузы моделей после 429', 'Model cooldowns active after 429'],
        ];
        for (let i = 0; i < defaultPairs.length; i++) {
          const el = document.getElementById(defaultPairs[i][0]);
          if (!el) continue;
          const curText = String(el.textContent || '').trim();
          if (curText === defaultPairs[i][1] || curText === defaultPairs[i][2]) {
            el.textContent = valid === 'en' ? defaultPairs[i][2] : defaultPairs[i][1];
          }
        }
      } catch {}
      if (!alreadyApplied && !skipChangelog && typeof invalidateChangelogForLanguage === 'function') {
        invalidateChangelogForLanguage(valid);
      }
      _lastAppliedUiLang = valid;
    }

    function applyUiLanguageToRenderedPanel(validLang) {
      const valid = normalizeUiLanguage(validLang);
      applyUiLanguageDom(valid, true, { skipChangelogInvalidate: true });
      if (currentState && typeof currentState === 'object') {
        currentState.uiLanguage = valid;
      }
      if (typeof _lastSkillsDomSig !== 'undefined') {
        _lastSkillsDomSig = '';
      }
      if (typeof telemetryLastSig !== 'undefined') {
        telemetryLastSig = '';
      }
      if (typeof renderPayload === 'function' && ((typeof lastPayloadCache !== 'undefined' && lastPayloadCache) || (currentState && Object.keys(currentState).length > 0))) {
        const nextPayload = (typeof lastPayloadCache !== 'undefined' && lastPayloadCache)
          ? Object.assign({}, lastPayloadCache, { state: Object.assign({}, lastPayloadCache.state || currentState, { uiLanguage: valid }) })
          : { state: currentState };
        delete nextPayload._uiLayoutOnly;
        renderPayload(nextPayload);
      }
      if (typeof renderWorkspaceSwitcher === 'function') {
        renderWorkspaceSwitcher(lastPayloadCache);
      } else if (typeof syncWorkspaceSwitcherBadge === 'function') {
        syncWorkspaceSwitcherBadge();
      }
      if (typeof flushAllRendersForLanguageChange === 'function') {
        flushAllRendersForLanguageChange();
      }
      applyUiLanguageDom(valid, true, { skipChangelogInvalidate: true });
      if (typeof applyPanelUiScaleDom === 'function') {
        applyPanelUiScaleDom((currentState && currentState.panelUiScale) || 'auto', false);
      }
      if (typeof syncComposerGrillToggleUi === 'function') {
        syncComposerGrillToggleUi();
      }
      if (typeof renderSmartComposerChips === 'function') {
        renderSmartComposerChips();
      }
      if (typeof renderLocalRagMessages === 'function') {
        renderLocalRagMessages();
      }
      if (typeof syncLocalRagMetaHeader === 'function') {
        syncLocalRagMetaHeader();
      }
      if (typeof updateComposerEngineBadge === 'function') {
        updateComposerEngineBadge('', typeof _smartGhostText !== 'undefined' && _smartGhostText
          ? L('RAM · <5 мс', 'RAM · <5 ms')
          : L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
      }
      if (typeof flashComposerStatus === 'function' && !(typeof _localRagBusy !== 'undefined' && _localRagBusy)) {
        flashComposerStatus('', '');
      }
      if (typeof syncSmartSendButtonLabel === 'function') {
        syncSmartSendButtonLabel();
      }
      if (typeof syncComposerActionButtonsUi === 'function') {
        syncComposerActionButtonsUi();
      }
      if (typeof renderPluginUpdateBanner === 'function') {
        renderPluginUpdateBanner();
      }
      if (typeof invalidateChangelogForLanguage === 'function') {
        invalidateChangelogForLanguage(valid);
      } else {
        const chModal = document.getElementById('changelogModalOverlay');
        if (chModal && chModal.style.display === 'flex' && typeof renderChangelogModal === 'function') {
          renderChangelogModal();
        }
      }
      const dbgModal = document.getElementById('debugLogModalOverlay');
      if (dbgModal && dbgModal.style.display === 'flex' && typeof renderDebugLogModal === 'function') {
        renderDebugLogModal();
      }
      if (typeof refreshMascotTourLanguage === 'function') {
        refreshMascotTourLanguage();
      }
      if (typeof pgState === 'object' && pgState && pgState.open) {
        if (typeof pgRenderWorkspaceSelect === 'function') pgRenderWorkspaceSelect();
        if (typeof pgRenderToolbarAndStats === 'function') pgRenderToolbarAndStats();
        if (typeof pgRenderClusterPills === 'function') pgRenderClusterPills();
        if (typeof pgRenderInspector === 'function') pgRenderInspector();
        if (typeof pgDrawGraph === 'function') pgDrawGraph();
        if (typeof pgIsStandaloneView === 'function' && pgIsStandaloneView()) {
          document.title = valid === 'ru' ? 'Карта проекта · The Tunnel' : 'Project Map · The Tunnel';
        }
      }
    }

    async function setUiLanguage(lang) {
      const valid = normalizeUiLanguage(lang);
      const prevLang = normalizeUiLanguage((typeof currentState === 'object' && currentState && currentState.uiLanguage) || currentUiLanguage);
      const reqSeq = ++_uiLangReqSeq;
      if (_uiLangInFlightCount === 0) {
        _lastConfirmedUiLanguage = _lastConfirmedUiLanguage || prevLang;
        _uiLangConfirmedBaseline = _lastConfirmedUiLanguage;
      }
      _uiLangInFlightCount += 1;
      const savePromise = typeof updateState === 'function'
        ? updateState({ uiLanguage: valid }, { skipOptimistic: true })
        : Promise.resolve(true);
      applyUiLanguageToRenderedPanel(valid);
      if (typeof flashStatus === 'function') {
        flashStatus(valid === 'ru' ? 'Язык интерфейса: Русский' : 'Interface language: English');
      }
      let saved = false;
      try {
        saved = await savePromise;
      } catch {
        saved = false;
      } finally {
        _uiLangInFlightCount = Math.max(0, _uiLangInFlightCount - 1);
      }
      if (saved !== false && reqSeq >= _lastConfirmedUiLangSeq) {
        _lastConfirmedUiLangSeq = reqSeq;
        _lastConfirmedUiLanguage = valid;
        _uiLangConfirmedBaseline = valid;
      }
      if (reqSeq !== _uiLangReqSeq) {
        return saved !== false;
      }
      if (saved === false) {
        applyUiLanguageToRenderedPanel(_lastConfirmedUiLanguage || _uiLangConfirmedBaseline || prevLang);
        return false;
      }
      if (typeof flashStatus === 'function') {
        flashStatus(valid === 'ru' ? 'Язык интерфейса: Русский' : 'Interface language: English');
      }
      return true;
    }
