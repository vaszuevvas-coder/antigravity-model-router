    // =========================================================================
    // Interactive Onboarding Tour ("Scan-Bot" + Dim & Blur Spotlight)
    // =========================================================================
    const MASCOT_TOUR_STORAGE_KEY = 'ag_tunnel_mascot_tour_done_v1';

    const MASCOT_TOUR_COURSES = {
      quick: [
        {
          id: 'quick-welcome',
          selector: null,
          tab: 'cockpit',
          titleRu: 'Добро пожаловать в The Tunnel',
          titleEn: 'Welcome to The Tunnel',
          bodyRu: 'Я Скан-Бот и за полминуты покажу главное: где запускать умные запросы, как беречь квоту и контролировать код',
          bodyEn: 'I am Scan-Bot and in 30 seconds I will show where to run smart prompts, save quota, and keep code safe'
        },
        {
          id: 'quick-progress',
          selector: '#agHeaderTaskTicker',
          fallbackSelector: '#fullTabBtn-tasks',
          tab: 'cockpit',
          titleRu: 'Вкладка «Задачи» и живой тикер',
          titleEn: 'Tasks tab and live ticker',
          bodyRu: 'Проект определяется автоматически, все шаги, субагенты и история собраны во вкладке «Задачи», а во время работы сверху появляется компактный тикер для быстрого перехода',
          bodyEn: 'Project detection is automatic, full steps, subagents, and recent history live in the Tasks tab, and a compact 1-row ticker appears in the header while tasks run'
        },
        {
          id: 'quick-hw-pills',
          selector: '#hwLiveHeaderPills',
          tab: 'cockpit',
          titleRu: 'Локальное ускорение RAM / GPU / CPU',
          titleEn: 'Local acceleration RAM / GPU / CPU',
          bodyRu: 'Мини-пилюли прямо в шапке показывают работу твоего ПК в реальном времени, а клик по любой из них включает или отключает нужный ускоритель',
          bodyEn: 'Inline header mini-pills show your PC accelerators live, and clicking any pill toggles RAM cache, GPU (Ollama), or CPU workers'
        },
        {
          id: 'quick-header-actions',
          selector: '.lg-header-actions',
          fallbackSelector: '.lg-header-top',
          tab: 'cockpit',
          titleRu: 'Тема, Масштаб, Карта, Лог и Гид',
          titleEn: 'Theme, Scale, Map, Log, and Guide',
          bodyRu: 'Здесь переключается светлая и тёмная тема, Авто подгоняет масштаб экрана, Карта строит граф связей проекта, Лог собирает диагностику, а кнопка ? снова открывает этот гид',
          bodyEn: 'Switch light or dark theme, use Auto to scale the UI, open the dependency Map, export Debug logs, or click ? anytime to replay this guide'
        },
        {
          id: 'quick-smart-chat',
          selector: '#smartComposerCard',
          tab: 'cockpit',
          titleRu: 'Умный чат и Композер',
          titleEn: 'Smart Chat and Composer',
          bodyRu: 'Поле для формулировки задач с подсказками из RAM, вставкой файлов через @, скриншотами по Ctrl+V, режимом интервью Grill-Me и бесплатным локальным поиском',
          bodyEn: 'Draft tasks with instant RAM autocomplete, @files, Ctrl+V screenshots, Grill-Me interview flag, and free local RAG search'
        },
        {
          id: 'quick-unified-preset',
          selector: '#unifiedPresetBar',
          tab: 'cockpit',
          titleRu: 'Единый профиль работы',
          titleEn: 'Unified work preset',
          bodyRu: 'Кнопки Эконом, Баланс и Турбо в один клик настраивают сразу все контуры ускорения, проверок и защиты',
          bodyEn: 'Eco, Balance, and Turbo configure acceleration, guards, hooks, and security contours together in one click'
        },
        {
          id: 'quick-behavior',
          selector: '#fullTabBtn-behavior',
          tab: 'cockpit',
          titleRu: 'Вкладка Поведение',
          titleEn: 'Behavior tab',
          bodyRu: 'Эта вкладка открывает настройки стиля работы агента (советник с вопросами или тихий автопилот), тарифа подписки, дизайн-витрины и Командного Роя',
          bodyEn: 'This tab opens advisor vs silent autopilot, subscription tier, A/B/C design showcase, and parallel Swarm worker settings'
        },
        {
          id: 'quick-economy',
          selector: '#fullTabBtn-economy',
          tab: 'cockpit',
          titleRu: 'Вкладка Статистика',
          titleEn: 'Stats tab',
          bodyRu: 'Эта вкладка показывает сколько токенов сэкономил твой ПК и счётчик ходов субагентов за последние 5 часов',
          bodyEn: 'This tab tracks tokens saved locally by your PC and your 5-hour subagent turn counter'
        },
        {
          id: 'quick-tabs-finish',
          selector: '#fullTabsBar',
          tab: 'cockpit',
          titleRu: 'Остальные вкладки и профили',
          titleEn: 'Remaining tabs and presets',
          bodyRu: 'Во вкладках Ресурсы, Баги, Память и Настройки лежат лимиты железа, панель проверок с бейджем тревог и откатом, память проекта и защита, а внизу меню переключается общий профиль',
          bodyEn: 'Resources, Bugs, Memory, and Settings hold hardware limits, the guard rail with alert badge and rollback snapshots, project memory, and security, with the global preset switcher at the bottom'
        }
      ],
      full: [
        {
          id: 'full-01-welcome',
          chapter: 1,
          chapterRu: 'Глава 1 из 8 Знакомство и шапка',
          chapterEn: 'Chapter 1 of 8 Basics and header',
          selector: null,
          tab: 'cockpit',
          titleRu: 'Что такое The Tunnel',
          titleEn: 'What is The Tunnel',
          bodyRu: 'Это умный штурман поверх нейросети: он ускоряет работу за счёт твоего компьютера, бережёт платный лимит и страхует файлы от случайных поломок',
          bodyEn: 'This is a smart copilot layer for your AI agent: it uses your PC to speed up lookups, save paid quota, and protect code from regressions'
        },
        {
          id: 'full-02-progress',
          chapter: 1,
          chapterRu: 'Глава 1 из 8 Знакомство и шапка',
          chapterEn: 'Chapter 1 of 8 Basics and header',
          selector: '#tasksProgressCard',
          fallbackSelector: '#fullTabBtn-tasks',
          tab: 'tasks',
          titleRu: 'Вкладка «Задачи» и тикер в шапке',
          titleEn: 'Tasks tab and live header ticker',
          bodyRu: 'Здесь отображаются все активные чаты, шаги, субагенты, фоновые команды и история недавних задач, а когда ты на другой вкладке, в шапке появляется 1-строчный тикер для быстрого возврата',
          bodyEn: 'Track active chats, steps, subagents, background tasks, and recent history here; while working on another tab, a 1-row ticker appears in the header for 1-click return'
        },
        {
          id: 'full-03-pills',
          chapter: 1,
          chapterRu: 'Глава 1 из 8 Знакомство и шапка',
          chapterEn: 'Chapter 1 of 8 Basics and header',
          selector: '#hwLiveHeaderPills',
          tab: 'cockpit',
          titleRu: 'Живые капсулы RAM / GPU / CPU',
          titleEn: 'Live RAM / GPU / CPU pills',
          bodyRu: 'RAM хранит файлы в оперативной памяти для мгновенного поиска, GPU сжимает длинные логи на видеокарте бесплатно, а CPU быстро ищет по коду — клик включает или выключает',
          bodyEn: 'RAM caches files for instant slicing, GPU compresses logs on your graphics card for free, and CPU speeds up search — click any pill to toggle'
        },
        {
          id: 'full-04-guard-rail',
          chapter: 1,
          chapterRu: 'Глава 1 из 8 Знакомство и шапка',
          chapterEn: 'Chapter 1 of 8 Basics and header',
          selector: '#fullTabBtn-bugs',
          fallbackSelector: '#fullGuardRailWrap',
          tab: 'cockpit',
          titleRu: 'Уведомления о проблемах и панель Дозора',
          titleEn: 'Issue Alerts and Guard Rail',
          bodyRu: 'При появлении багов, утечек или рисков кнопка «Баги» в боковом меню подсвечивается счётчиком без сдвига шапки, а внутри вкладки сверху живёт полная полоса проверок и починки в 1 клик',
          bodyEn: 'Whenever bugs, leaks, or risks appear, the Bugs sidebar button highlights with a count badge and zero header shift; inside the tab sits the full guard rail with 1-click fixes'
        },
        {
          id: 'full-05-smart-chat',
          chapter: 2,
          chapterRu: 'Глава 2 из 8 Главный экран',
          chapterEn: 'Chapter 2 of 8 Main screen',
          selector: '#smartComposerCard',
          tab: 'cockpit',
          titleRu: 'Умный чат и Композер',
          titleEn: 'Smart Chat and Composer',
          bodyRu: 'Главное поле для постановки задач: подсказывает имена файлов из памяти, крепит их через @, принимает скриншоты по Ctrl+V, а кнопка Grill-Me просит агента сначала уточнить детали',
          bodyEn: 'Your main prompt box with RAM autocomplete, @files, Ctrl+V screenshots, voice input, Grill-Me pre-flight questions, and free local RAG'
        },
        {
          id: 'full-06-presets',
          chapter: 2,
          chapterRu: 'Глава 2 из 8 Главный экран',
          chapterEn: 'Chapter 2 of 8 Main screen',
          selector: '#unifiedPresetBar',
          tab: 'cockpit',
          titleRu: 'Единый профиль для старта без сложных настроек',
          titleEn: 'Unified preset for effortless setup',
          bodyRu: 'Не нужно вручную крутить десятки переключателей: Эконом бережёт лимит, Баланс подходит на каждый день, а Турбо включает максимум скорости и проверок',
          bodyEn: 'Skip manual tweaking: Eco maximizes quota savings, Balance fits daily work, and Turbo turns on maximum speed and strict checks'
        },
        {
          id: 'full-07-agent-mode',
          chapter: 3,
          chapterRu: 'Глава 3 из 8 Поведение агента',
          chapterEn: 'Chapter 3 of 8 Agent behavior',
          selector: '#agentModeCard',
          tab: 'behavior',
          titleRu: 'Режим работы и тариф подписки',
          titleEn: 'Work mode and subscription tier',
          bodyRu: 'Интерактивный советник сначала показывает план и ждёт подтверждения на сложных задачах (безопасно для новичка), а Тихий автопилот сразу правит код без пауз',
          bodyEn: 'Interactive Advisor shows a plan and asks before big edits (safest for beginners), while Quiet Autopilot executes straight away'
        },
        {
          id: 'full-08-design-gate',
          chapter: 3,
          chapterRu: 'Глава 3 из 8 Поведение агента',
          chapterEn: 'Chapter 3 of 8 Agent behavior',
          selector: '#skillProfilesFieldset',
          tab: 'behavior',
          titleRu: 'Дизайн-витрина A / B / C',
          titleEn: 'Design showcase A / B / C',
          bodyRu: 'Перед изменением внешнего вида интерфейса агент сначала покажет 3 живых примера прямо в чате и перейдёт к коду только после твоего выбора',
          bodyEn: 'Before editing UI or styles, the agent shows 3 live interactive prototypes in chat and writes code only after you pick one'
        },
        {
          id: 'full-09-swarm',
          chapter: 3,
          chapterRu: 'Глава 3 из 8 Поведение агента',
          chapterEn: 'Chapter 3 of 8 Agent behavior',
          selector: '#swarmBehaviorCard',
          tab: 'behavior',
          titleRu: 'Командный Рой (/swarm)',
          titleEn: 'Team Swarm (/swarm)',
          bodyRu: 'Когда нужно переделать много разных файлов сразу, агент может позвать команду помощников в отдельных копиях проекта и проверить результат перед слиянием',
          bodyEn: 'For large multi-file tasks, the agent can spin up parallel worker copies and a verifier before merging changes'
        },
        {
          id: 'full-10-economy',
          chapter: 4,
          chapterRu: 'Глава 4 из 8 Статистика и квота',
          chapterEn: 'Chapter 4 of 8 Stats and quota',
          selector: '#swarmTelemetryCard',
          tab: 'economy',
          titleRu: 'Экономия токенов',
          titleEn: 'Token savings',
          bodyRu: 'Токены — это объём текста, который тратит облачная модель; здесь видно сколько сэкономил твой ПК и сколько ходов субагентов было за последние 5 часов',
          bodyEn: 'Tokens measure cloud model usage; see how much your local PC saved and how many subagent turns ran over the last 5 hours'
        },
        {
          id: 'full-11-hw-limits',
          chapter: 5,
          chapterRu: 'Глава 5 из 8 Ресурсы ПК',
          chapterEn: 'Chapter 5 of 8 PC resources',
          selector: '#gpuRamCard',
          tab: 'hardware',
          titleRu: 'Лимиты памяти RAM / GPU / CPU',
          titleEn: 'RAM / GPU / CPU limits',
          bodyRu: 'Здесь задаются границы, чтобы фоновые помощники не забирали всю оперативную память, видеопамять и ядра процессора у браузера и других программ',
          bodyEn: 'Set safe caps so background indexing and local models never starve your browser, games, or other apps'
        },
        {
          id: 'full-12-ollama',
          chapter: 5,
          chapterRu: 'Глава 5 из 8 Ресурсы ПК',
          chapterEn: 'Chapter 5 of 8 PC resources',
          selector: '#expertRamGpuFieldset',
          tab: 'hardware',
          accordionId: 'expertRamGpuFieldset',
          titleRu: 'Локальная нейросеть Ollama',
          titleEn: 'Local Ollama server',
          bodyRu: 'Ollama — бесплатная программа для запуска нейросетей прямо на твоей видеокарте без интернета и облачных лимитов, здесь настраивается связь и папка моделей',
          bodyEn: 'Ollama runs free local models on your GPU with zero cloud limits; configure its endpoint and model storage folder here'
        },
        {
          id: 'full-13-sentinel',
          chapter: 6,
          chapterRu: 'Глава 6 из 8 Баги и страховка',
          chapterEn: 'Chapter 6 of 8 Bugs and safety',
          selector: '#sentinelSectionCard',
          tab: 'bugs',
          titleRu: 'Фоновый Дозор',
          titleEn: 'Background Sentinel',
          bodyRu: 'Тихий охранник, который проверяет код на ошибки в паузах пока ты думаешь и мгновенно замирает как только ты начинаешь печатать запрос',
          bodyEn: 'A quiet guard that scans code while you pause and yields instantly the moment you start typing'
        },
        {
          id: 'full-14-circuit',
          chapter: 6,
          chapterRu: 'Глава 6 из 8 Баги и страховка',
          chapterEn: 'Chapter 6 of 8 Bugs and safety',
          selector: '#intelligenceBayesianCard',
          tab: 'bugs',
          bugsSubTab: 'snaps',
          titleRu: 'Предохранитель от зацикливания',
          titleEn: 'Circuit Breaker guard',
          bodyRu: 'Работает как автомат в электрощитке: если ИИ несколько раз подряд не смог починить одну ошибку и пошёл по кругу, предохранитель остановит его и спасёт квоту',
          bodyEn: 'Acts like a safety fuse: if the agent fails the same fix repeatedly, it stops the loop before burning your quota'
        },
        {
          id: 'full-15-checkpoints',
          chapter: 6,
          chapterRu: 'Глава 6 из 8 Баги и страховка',
          chapterEn: 'Chapter 6 of 8 Bugs and safety',
          selector: '#checkpointsCard',
          tab: 'bugs',
          bugsSubTab: 'snaps',
          titleRu: 'Снимки отката и Git-песочницы',
          titleEn: 'Rollback snapshots and worktrees',
          bodyRu: 'Машина времени для кода: перед каждой правкой сохраняется резервная копия, поэтому неудачный шаг или файл можно вернуть назад одной кнопкой',
          bodyEn: 'A time machine for your files: snapshots are saved before edits so you can roll back a whole turn or single file in one click'
        },
        {
          id: 'full-16-fragile',
          chapter: 6,
          chapterRu: 'Глава 6 из 8 Баги и страховка',
          chapterEn: 'Chapter 6 of 8 Bugs and safety',
          selector: '#bayesianWidget',
          fallbackSelector: '#bugsSubTabsBar',
          tab: 'bugs',
          bugsSubTab: 'fragile',
          titleRu: 'Хрупкие файлы',
          titleEn: 'Fragile files',
          bodyRu: 'Список капризных файлов проекта, где чаще всего ломаются тесты — перед правкой такого файла агент автоматически включает повышенную осторожность',
          bodyEn: 'Ranks tricky files where tests fail most often so the agent switches to extra careful verification before touching them'
        },
        {
          id: 'full-17-pitfalls',
          chapter: 6,
          chapterRu: 'Глава 6 из 8 Баги и страховка',
          chapterEn: 'Chapter 6 of 8 Bugs and safety',
          selector: '#expertPitfallsBox',
          fallbackSelector: '#bugsSubTabsBar',
          tab: 'bugs',
          bugsSubTab: 'pitfalls',
          titleRu: 'Реестр граблей',
          titleEn: 'Pitfall Ledger',
          bodyRu: 'Грабли — это прошлые сбои, откаты и опасные места проекта; пульт запоминает каждый урок и в начале нового чата предупреждает агента не наступать туда снова',
          bodyEn: 'Logs past failures and rollbacks as short lessons and reminds the agent at session start not to repeat the same mistake'
        },
        {
          id: 'full-18-memory-ctx',
          chapter: 7,
          chapterRu: 'Глава 7 из 8 Память проекта',
          chapterEn: 'Chapter 7 of 8 Project memory',
          selector: '#memoryContextCard',
          tab: 'memory',
          titleRu: 'Контекст и сжатие переписки',
          titleEn: 'Context and history compaction',
          bodyRu: 'У любой нейросети ограничена длина диалога; когда чат становится длинным, этот узел сжимает старые сообщения в краткую выжимку без потери смысла',
          bodyEn: 'Every model has a finite context window; when a chat grows long, this module compacts older turns into a crisp digest'
        },
        {
          id: 'full-19-recipes',
          chapter: 7,
          chapterRu: 'Глава 7 из 8 Память проекта',
          chapterEn: 'Chapter 7 of 8 Project memory',
          selector: '#expertKnowledgeBox',
          tab: 'memory',
          memorySubTab: 'recipes',
          titleRu: 'Рецепты побед и Кросс-репо',
          titleEn: 'Winning recipes and cross-repo',
          bodyRu: 'Локальная база опыта на твоём диске: сохраняет удачные способы починки багов и умеет подключать соседние проекты для совместного поиска',
          bodyEn: 'Local SQLite knowledge base on disk that stores verified bug-fix recipes and links companion repositories'
        },
        {
          id: 'full-20-instincts',
          chapter: 7,
          chapterRu: 'Глава 7 из 8 Память проекта',
          chapterEn: 'Chapter 7 of 8 Project memory',
          selector: '#projectInstinctsWrap',
          fallbackSelector: '#memorySubTabsBar',
          tab: 'memory',
          memorySubTab: 'instincts',
          titleRu: 'Инстинкты проекта',
          titleEn: 'Project instincts',
          bodyRu: 'Если ты регулярно просишь ИИ соблюдать одно и то же правило, пульт заметит эту привычку и предложит закрепить её в постоянный навык',
          bodyEn: 'Detects recurring habits you teach the agent and lets you promote them into permanent project skills'
        },
        {
          id: 'full-21-guardrails',
          chapter: 8,
          chapterRu: 'Глава 8 из 8 Настройки и защита',
          chapterEn: 'Chapter 8 of 8 Settings and shield',
          selector: '#expertGuardrailsCard',
          fallbackSelector: '#skillsSectionCard',
          tab: 'settings',
          titleRu: 'Хуки, контуры защиты и AgentShield',
          titleEn: 'Hooks, guardrails, and AgentShield',
          bodyRu: 'Здесь задаётся профиль хуков (Лёгкий, Стандарт или Строгий), включаются контуры безопасности правок и запускается AgentShield для поиска утечек и опасных команд',
          bodyEn: 'Choose the hook profile (Minimal, Standard, or Strict), toggle edit safety contours, and run AgentShield to scan configs for leaks and unsafe commands'
        },
        {
          id: 'full-22-profile',
          chapter: 8,
          chapterRu: 'Глава 8 из 8 Настройки и защита',
          chapterEn: 'Chapter 8 of 8 Settings and shield',
          selector: '#expertProfileCard',
          tab: 'settings',
          titleRu: 'Язык, резервная копия и финиш',
          titleEn: 'Language, backup, and finish',
          bodyRu: 'Здесь переключается язык RU / EN, а также сохраняется и восстанавливается резервная копия всех настроек пульта в одном файле',
          bodyEn: 'Switch RU / EN or save and restore a full backup of your panel settings in one file here'
        }
      ]
    };

    const _mascotTourState = {
      open: false,
      mode: 'picker', // 'picker' | 'running'
      course: 'quick',
      stepIdx: 0,
      prevTab: 'cockpit',
      prevBehaviorTopView: 'mode',
      prevBugsTopView: 'sentinel',
      prevBugsSubTab: 'snaps',
      prevMemoryTopView: 'context',
      prevMemorySubTab: 'recipes',
      prevSettingsTopView: 'profile',
      prevUiLanguage: null,
      prevBotLeft: null,
      prevFocusEl: null,
      blurredEls: [],
      autoStartChecked: false,
      autoStartTimer: 0,
      listenersBound: false,
      resizeObserver: null,
      rafId: 0,
      tiltTimer: 0,
      settleTimer: 0,
      showSetup: false,
      setupDirty: false,
      setupApplied: false,
      completionSent: false,
      gpuModeTouched: false,
      setup: {
        uiLanguage: 'en',
        subscriptionTier: 'pro',
        confirmBeforeRun: true,
        preset: 'balance',
        gpuMode: 'catalog',
        gpuAction: false
      }
    };

    function mtClearBlurTargets() {
      const list = _mascotTourState.blurredEls;
      if (!Array.isArray(list) || list.length === 0) return;
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (el && el.classList) el.classList.remove('tunnel-tour-blurred');
      }
      _mascotTourState.blurredEls = [];
    }

    function mtApplyBlurAroundTarget(targetEl) {
      mtClearBlurTargets();
      if (typeof document === 'undefined') return;
      const shell = document.querySelector('.lg-shell');
      if (!shell) return;
      if (!targetEl || !shell.contains || !shell.contains(targetEl)) {
        if (shell.classList) {
          shell.classList.add('tunnel-tour-blurred');
          _mascotTourState.blurredEls.push(shell);
        }
        return;
      }
      let cur = targetEl;
      while (cur && cur !== shell) {
        const parent = cur.parentElement;
        if (!parent || !parent.children) break;
        const kids = parent.children;
        for (let i = 0; i < kids.length; i++) {
          const sib = kids[i];
          if (!sib || sib === cur || !sib.classList) continue;
          const tag = sib.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || sib.id === 'tunnelTourOverlay') continue;
          sib.classList.add('tunnel-tour-blurred');
          _mascotTourState.blurredEls.push(sib);
        }
        cur = parent;
      }
    }

    function mtGetLang() {
      if (typeof currentState === 'object' && currentState && typeof currentState.uiLanguage === 'string' && currentState.uiLanguage.trim()) {
        if (typeof normalizeUiLanguage === 'function') {
          return normalizeUiLanguage(currentState.uiLanguage) === 'en' ? 'en' : 'ru';
        }
        return currentState.uiLanguage.trim().toLowerCase() === 'en' ? 'en' : 'ru';
      }
      if (typeof currentUiLanguage === 'string' && currentUiLanguage === 'en') return 'en';
      if (typeof document !== 'undefined' && document.body && document.body.getAttribute('data-ui-language') === 'en') return 'en';
      return 'ru';
    }

    function mtText(ruStr, enStr) {
      return mtGetLang() === 'en' ? enStr : ruStr;
    }

    function mtGetCurrentSteps() {
      return MASCOT_TOUR_COURSES[_mascotTourState.course] || MASCOT_TOUR_COURSES.quick;
    }

    function mtBuildBackdropClipPath(box, vw, vh) {
      const w = Math.max(1, Number(vw) || 0);
      const h = Math.max(1, Number(vh) || 0);
      if (!box || box.width <= 0 || box.height <= 0) {
        return 'none';
      }
      const x1 = Math.max(0, Math.round(box.left));
      const y1 = Math.max(0, Math.round(box.top));
      const x2 = Math.min(w, Math.round(box.left + box.width));
      const y2 = Math.min(h, Math.round(box.top + box.height));
      if (x2 <= x1 || y2 <= y1) return 'none';
      // Evenodd outer viewport polygon minus inner spotlight cutout hole
      return (
        'polygon(evenodd, ' +
        '0px 0px, ' + w + 'px 0px, ' + w + 'px ' + h + 'px, 0px ' + h + 'px, 0px 0px, ' +
        x1 + 'px ' + y1 + 'px, ' +
        x1 + 'px ' + y2 + 'px, ' +
        x2 + 'px ' + y2 + 'px, ' +
        x2 + 'px ' + y1 + 'px, ' +
        x1 + 'px ' + y1 + 'px)'
      );
    }

    function mtResolveStepTarget(step) {
      if (!step || !step.selector || typeof document === 'undefined') return null;
      const candidates = [step.selector, step.fallbackSelector].filter(Boolean);
      for (let i = 0; i < candidates.length; i++) {
        const el = document.querySelector(candidates[i]);
        if (!el || typeof el.getBoundingClientRect !== 'function') continue;
        const r = el.getBoundingClientRect();
        if (r && r.width >= 12 && r.height >= 12) {
          return { el, rect: r };
        }
      }
      return null;
    }

    function mtComputeHighlightBox(rect, el, vw, vh, dockTop) {
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      const pad = 8;
      const hud = document.getElementById('lgStickyHud');
      const wb = document.querySelector('.full-workspace-shell > .window-body');
      const inHud = Boolean(hud && el && typeof hud.contains === 'function' && hud.contains(el));
      const inWb = Boolean(!inHud && wb && el && typeof wb.contains === 'function' && wb.contains(el));
      const hudBottom = (!inHud && hud && typeof hud.getBoundingClientRect === 'function')
        ? Math.max(0, Math.ceil(hud.getBoundingClientRect().bottom))
        : 0;
      const wbRect = (inWb && wb && typeof wb.getBoundingClientRect === 'function')
        ? wb.getBoundingClientRect()
        : null;

      const dockLimit = (typeof dockTop === 'number' && Number.isFinite(dockTop)) ? Math.floor(dockTop - 4) : (vh - 4);
      const wbTopUnclipped = Boolean(wbRect && rect.top >= wbRect.top - 1);
      const minTop = inWb && wbRect
        ? Math.max(4, hudBottom + 2, Math.floor(wbRect.top) - (wbTopUnclipped ? pad : 2))
        : Math.max(4, hudBottom + 2);
      const maxBottom = inWb && wbRect
        ? Math.min(vh - 4, dockLimit, Math.ceil(wbRect.bottom) + 2)
        : Math.min(vh - 4, dockLimit);
      const minLeft = inWb && wbRect
        ? Math.max(4, Math.floor(wbRect.left) - 4)
        : 4;
      const maxRight = inWb && wbRect
        ? Math.min(vw - 4, Math.ceil(wbRect.right) + 4)
        : (vw - 4);

      const rawLeft = Math.max(minLeft, rect.left - pad);
      const rawTop = Math.max(minTop, rect.top - pad);
      const rawRight = Math.min(maxRight, rect.right + pad);
      const rawBottom = Math.min(maxBottom, rect.bottom + pad);
      if (rawRight - rawLeft < 14 || rawBottom - rawTop < 14) return null;
      return {
        left: rawLeft,
        top: rawTop,
        width: rawRight - rawLeft,
        height: rawBottom - rawTop
      };
    }

    function mtScrollTargetIntoView(el, dockTop) {
      if (!el || typeof document === 'undefined') return;
      const hud = document.getElementById('lgStickyHud');
      if (hud && typeof hud.contains === 'function' && hud.contains(el)) return;

      const wb = document.querySelector('.full-workspace-shell > .window-body');
      const rail = document.getElementById('fullTabsBar');
      const scroller = (wb && typeof wb.contains === 'function' && wb.contains(el))
        ? wb
        : ((rail && typeof rail.contains === 'function' && rail.contains(el)) ? rail : null);

      if (scroller && typeof scroller.getBoundingClientRect === 'function' && typeof el.getBoundingClientRect === 'function') {
        const sRect = scroller.getBoundingClientRect();
        const eRect = el.getBoundingClientRect();
        const visBottom = (typeof dockTop === 'number' && Number.isFinite(dockTop))
          ? Math.min(sRect.bottom, dockTop - 8)
          : sRect.bottom;
        const visHeight = visBottom - sRect.top;
        if (sRect && eRect && visHeight > 40 && eRect.height > 0) {
          const zoom = typeof uiGetElementZoom === 'function' ? uiGetElementZoom(el) : 1;
          const safeZoom = (Number.isFinite(zoom) && zoom > 0.25) ? zoom : 1;
          const pad = 12;
          let deltaPx = 0;
          if (eRect.height >= visHeight - pad * 2) {
            deltaPx = eRect.top - (sRect.top + pad);
          } else if (eRect.top < sRect.top + pad) {
            deltaPx = eRect.top - (sRect.top + pad);
          } else if (eRect.bottom > visBottom - pad) {
            deltaPx = eRect.bottom - (visBottom - pad);
          }
          if (Math.abs(deltaPx) > 1 && typeof scroller.scrollTop === 'number') {
            scroller.scrollTop = Math.max(0, scroller.scrollTop + deltaPx / safeZoom);
            return;
          }
        }
      }

      if (typeof el.scrollIntoView === 'function') {
        try {
          el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
        } catch {
          try { el.scrollIntoView(true); } catch {}
        }
      }
    }

    function mtPrepareStepContext(step, dockTop) {
      if (!step || typeof document === 'undefined') return;
      if (step.tab && typeof setPanelFullTab === 'function') {
        const curTab = document.body ? document.body.getAttribute('data-full-tab') : '';
        if (curTab !== step.tab) {
          setPanelFullTab(step.tab, { silent: true, preserveScroll: false });
        }
      }
      if (step.tab === 'behavior' && typeof setBehaviorTopView === 'function') {
        const sel = String(step.selector || '');
        if (sel.indexOf('swarmBehaviorCard') !== -1) setBehaviorTopView('swarm');
        else if (sel.indexOf('skillProfilesFieldset') !== -1) setBehaviorTopView('design');
        else setBehaviorTopView('mode');
      }
      if (step.bugsSubTab && typeof setBugsSubTab === 'function') {
        if (typeof setBugsTopView === 'function') setBugsTopView('barriers');
        setBugsSubTab(step.bugsSubTab);
      } else if (step.tab === 'bugs' && typeof setBugsTopView === 'function') {
        const sel = String(step.selector || '');
        if (sel.indexOf('intelligenceBayesianCard') !== -1 || sel.indexOf('checkpointsCard') !== -1 || sel.indexOf('expertPitfallsBox') !== -1 || sel.indexOf('bugsSubTabsBar') !== -1) {
          setBugsTopView('barriers');
        } else {
          setBugsTopView('sentinel');
        }
      }
      if (step.memorySubTab && typeof setMemorySubTab === 'function') {
        if (typeof setMemoryTopView === 'function') setMemoryTopView('knowledge');
        setMemorySubTab(step.memorySubTab);
      } else if (step.tab === 'memory' && typeof setMemoryTopView === 'function') {
        const sel = String(step.selector || '');
        if (sel.indexOf('expertKnowledgeBox') !== -1 || sel.indexOf('memorySubTabsBar') !== -1 || sel.indexOf('projectInstinctsWrap') !== -1) {
          setMemoryTopView('knowledge');
        } else {
          setMemoryTopView('context');
        }
      }
      if (step.tab === 'settings' && typeof setSettingsTopView === 'function') {
        const sel = String(step.selector || '');
        if (sel.indexOf('panelAppearanceCard') !== -1) setSettingsTopView('appearance');
        else if (sel.indexOf('expertGuardrailsCard') !== -1) setSettingsTopView('safety');
        else if (sel.indexOf('skillsSectionCard') !== -1) setSettingsTopView('skills');
        else setSettingsTopView('profile');
      }
      if (step.accordionId && typeof setInlineSectionOpen === 'function') {
        setInlineSectionOpen(step.accordionId, true, true);
      }
      if (step.selector || step.fallbackSelector) {
        const resolved = mtResolveStepTarget(step);
        if (resolved && resolved.el) mtScrollTargetIntoView(resolved.el, dockTop);
      }
    }

    function mtClamp(val, min, max) {
      return Math.max(min, Math.min(max, val));
    }

    function mtMeasureBubbleAndViewport() {
      const docEl = typeof document !== 'undefined' ? document.documentElement : null;
      const vw = Math.max(320, Number((docEl && docEl.clientWidth) || (typeof window !== 'undefined' && window.innerWidth) || 0) || 480);
      const vh = Math.max(320, Number((docEl && docEl.clientHeight) || (typeof window !== 'undefined' && window.innerHeight) || 0) || 640);
      const bubble = typeof document !== 'undefined' ? document.getElementById('tunnelTourBubble') : null;
      const bubbleRect = bubble && bubble.getBoundingClientRect ? bubble.getBoundingClientRect() : { width: 320, height: 180 };
      const bw = Math.min(vw - 24, Math.max(240, Math.ceil((bubble && bubble.offsetWidth) || bubbleRect.width || 320)));
      const bh = Math.min(vh - 24, Math.max(120, Math.ceil((bubble && bubble.offsetHeight) || bubbleRect.height || 180)));
      return { vw, vh, bw, bh, bubble };
    }

    function mtComputeDockLayout(vw, vh, bw, bh) {
      const margin = 12;
      const botSize = 60;
      const gap = 14;
      const bTop = Math.max(margin, vh - bh - margin);
      let bLeft = Math.round((vw - bw) / 2);
      let mLeft = bLeft - botSize - gap;
      let mTop = mtClamp(Math.round(bTop + (bh - botSize) / 2), margin, Math.max(margin, vh - botSize - margin));
      if (mLeft < margin) {
        const shiftedLeft = margin + botSize + gap;
        if (shiftedLeft + bw + margin <= vw) {
          bLeft = shiftedLeft;
          mLeft = margin;
        } else {
          mLeft = Math.max(margin, bLeft);
          mTop = Math.max(margin, bTop - botSize - 8);
        }
      }
      const dockTop = Math.min(bTop, mTop) - 10;
      return {
        bLeft: Math.round(bLeft),
        bTop: Math.round(bTop),
        mLeft: Math.round(mLeft),
        mTop: Math.round(mTop),
        dockTop: Math.round(dockTop)
      };
    }

    function mtPositionOverlay() {
      if (!_mascotTourState.open || typeof document === 'undefined') return;
      const overlay = document.getElementById('tunnelTourOverlay');
      const backdrop = document.getElementById('tunnelTourBackdrop');
      const spotlight = document.getElementById('tunnelTourSpotlight');
      const mascot = document.getElementById('tunnelTourMascot');
      if (!overlay || !backdrop || !spotlight || !mascot) return;

      const dims = mtMeasureBubbleAndViewport();
      if (!dims.bubble) return;
      const dock = mtComputeDockLayout(dims.vw, dims.vh, dims.bw, dims.bh);

      let box = null;
      let targetEl = null;
      if (_mascotTourState.mode === 'running') {
        const steps = mtGetCurrentSteps();
        const step = steps[_mascotTourState.stepIdx];
        const target = mtResolveStepTarget(step);
        if (target) {
          targetEl = target.el;
          box = mtComputeHighlightBox(target.rect, target.el, dims.vw, dims.vh, dock.dockTop);
        }
      }
      mtApplyBlurAroundTarget(box ? targetEl : null);

      if (!box) {
        backdrop.style.clipPath = 'none';
        backdrop.style.webkitClipPath = 'none';
        spotlight.classList.remove('is-visible');
        mtApplyCoords(dims.bubble, mascot, dock.bLeft, dock.bTop, dock.mLeft, dock.mTop);
        return;
      }

      const wasHidden = !spotlight.classList.contains('is-visible');
      if (wasHidden) {
        spotlight.style.transition = 'none';
      }
      const clip = mtBuildBackdropClipPath(box, dims.vw, dims.vh);
      backdrop.style.clipPath = clip;
      backdrop.style.webkitClipPath = clip;
      spotlight.style.left = Math.round(box.left) + 'px';
      spotlight.style.top = Math.round(box.top) + 'px';
      spotlight.style.width = Math.round(box.width) + 'px';
      spotlight.style.height = Math.round(box.height) + 'px';
      if (wasHidden) {
        void spotlight.offsetWidth;
        spotlight.style.transition = '';
      }
      spotlight.classList.add('is-visible');

      mtApplyCoords(dims.bubble, mascot, dock.bLeft, dock.bTop, dock.mLeft, dock.mTop);
    }

    function mtApplyCoords(bubble, mascot, bLeft, bTop, mLeft, mTop) {
      bubble.style.left = bLeft + 'px';
      bubble.style.top = bTop + 'px';
      mascot.style.transform = 'rotate(0deg)';
      _mascotTourState.prevBotLeft = mLeft;
      mascot.style.left = mLeft + 'px';
      mascot.style.top = mTop + 'px';
    }

    function mtScheduleReposition() {
      if (!_mascotTourState.open) return;
      if (_mascotTourState.rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(_mascotTourState.rafId);
      }
      if (typeof requestAnimationFrame === 'function') {
        _mascotTourState.rafId = requestAnimationFrame(function () {
          _mascotTourState.rafId = 0;
          mtPositionOverlay();
        });
      } else {
        mtPositionOverlay();
      }
    }

    function mtDetectGpuOllamaOpportunity() {
      const cacheGpu = (typeof lastPayloadCache === 'object' && lastPayloadCache && lastPayloadCache.gpu) ? lastPayloadCache.gpu : null;
      const hwProf = (typeof currentHardwareProfile === 'object' && currentHardwareProfile)
        ? currentHardwareProfile
        : ((typeof lastPayloadCache === 'object' && lastPayloadCache && lastPayloadCache.hardwareProfile) ? lastPayloadCache.hardwareProfile : null);
      const hw = (cacheGpu && cacheGpu.hardware) || (hwProf && hwProf.gpu) || null;
      const ollama = (cacheGpu && cacheGpu.ollama) || (hwProf && hwProf.ollama) || null;
      const cascade = (cacheGpu && cacheGpu.cascadeStatus) || null;
      const vramMb = hw ? Math.max(0, Number(hw.totalMb) || 0) : 0;
      const usableGpu = Boolean(hw && (hw.isDiscrete || hw.vendor === 'apple' || hw.available) && vramMb >= 4096);
      if (!usableGpu) {
        return { show: false, mode: 'none', gpuLabel: '', vramGb: 0, missingCount: 0, approxMissingDiskGb: 0 };
      }
      const vramGb = Math.max(4, Math.round(vramMb / 1024));
      const rawName = String(hw.name || hw.vendor || 'GPU').trim();
      const gpuLabel = rawName.length > 28 ? (rawName.slice(0, 27) + '…') : rawName;
      const ollamaReady = Boolean(ollama && (ollama.installed || ollama.running));
      if (!ollamaReady) {
        return { show: true, mode: 'install_ollama', gpuLabel: gpuLabel, vramGb: vramGb, missingCount: 0, approxMissingDiskGb: 0 };
      }
      const missingCount = cascade ? Math.max(0, Number(cascade.missingCount) || 0) : 0;
      const approxMissingDiskGb = cascade ? Math.max(0, Number(cascade.approxMissingDiskGb) || 0) : 0;
      if (missingCount > 0) {
        return { show: true, mode: 'pull_models', gpuLabel: gpuLabel, vramGb: vramGb, missingCount: missingCount, approxMissingDiskGb: approxMissingDiskGb };
      }
      return { show: false, mode: 'ready', gpuLabel: gpuLabel, vramGb: vramGb, missingCount: 0, approxMissingDiskGb: 0 };
    }

    function mtInitQuickSetupDraft() {
      const st = (typeof currentState === 'object' && currentState) ? currentState : null;
      const isFresh = Boolean(st && st.onboardingCompleted === false);
      _mascotTourState.showSetup = isFresh;
      _mascotTourState.setupDirty = false;
      _mascotTourState.gpuModeTouched = false;
      const detectedPreset = (typeof detectUnifiedPreset === 'function' && st) ? detectUnifiedPreset(st) : null;
      _mascotTourState.setup = {
        uiLanguage: mtGetLang(),
        subscriptionTier: (st && st.subscriptionTier === 'ultra') ? 'ultra' : 'pro',
        confirmBeforeRun: !(st && st.confirmBeforeRun === false),
        preset: (detectedPreset === 'eco' || detectedPreset === 'turbo' || detectedPreset === 'balance') ? detectedPreset : 'balance',
        gpuMode: (st && st.gpuEnabled === false && !mtDetectGpuOllamaOpportunity().show) ? 'cpu' : 'catalog',
        gpuAction: false
      };
    }

    function mtRenderQuickSetup() {
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
      const setupEl = document.getElementById('tunnelTourSetup');
      if (!setupEl) return;
      const visible = Boolean(_mascotTourState.mode === 'picker' && _mascotTourState.showSetup);
      setupEl.hidden = !visible;
      if (!visible) return;

      const draft = _mascotTourState.setup || { uiLanguage: mtGetLang(), subscriptionTier: 'pro', confirmBeforeRun: true, preset: 'balance', gpuAction: false };
      const setTxt = function (id, ru, en) {
        const el = document.getElementById(id);
        if (el) el.textContent = mtText(ru, en);
      };
      setTxt('tunnelTourSetupLangLbl', 'Язык', 'Language');
      setTxt('tunnelTourSetupTierLbl', 'Тариф', 'Plan');
      setTxt('tunnelTourSetupModeLbl', 'Режим', 'Mode');
      setTxt('tunnelTourSetupModeAdvisor', 'Советник', 'Advisor');
      setTxt('tunnelTourSetupModeAuto', 'Автопилот', 'Autopilot');
      setTxt('tunnelTourSetupPresetLbl', 'Профиль', 'Profile');
      setTxt('tunnelTourSetupPresetEco', 'Эконом', 'Eco');
      setTxt('tunnelTourSetupPresetBal', 'Баланс', 'Balance');
      setTxt('tunnelTourSetupPresetTurbo', 'Турбо', 'Turbo');
      setTxt('tunnelTourSetupGpuModeLbl', 'Модели GPU', 'GPU Models');
      setTxt('tunnelTourSetupGpuModeCatalog', 'Каталог', 'Catalog');
      setTxt('tunnelTourSetupGpuModeAi', 'AI-чат', 'AI Chat');
      setTxt('tunnelTourSetupGpuModeCpu', 'CPU+RAM', 'CPU+RAM');
      setTxt('tunnelTourSetupApplyBtn', 'Применить и начать', 'Apply & start');
      setTxt('tunnelTourSetupOrLbl', 'Или пройти короткий гид:', 'Or take a quick tour:');

      const activePairs = {
        uiLanguage: draft.uiLanguage === 'ru' ? 'ru' : 'en',
        subscriptionTier: draft.subscriptionTier === 'ultra' ? 'ultra' : 'pro',
        confirmBeforeRun: draft.confirmBeforeRun === false ? 'false' : 'true',
        preset: (draft.preset === 'eco' || draft.preset === 'turbo') ? draft.preset : 'balance',
        gpuMode: (draft.gpuMode === 'ai' || draft.gpuMode === 'cpu') ? draft.gpuMode : 'catalog'
      };
      if (typeof setupEl.querySelectorAll === 'function') {
        const btns = setupEl.querySelectorAll('[data-tour-setup]');
        for (let i = 0; i < btns.length; i++) {
          const btn = btns[i];
          const spec = String(btn.getAttribute ? (btn.getAttribute('data-tour-setup') || '') : '');
          const sep = spec.indexOf(':');
          if (sep <= 0) continue;
          const f = spec.slice(0, sep);
          const v = spec.slice(sep + 1);
          const isAct = activePairs[f] === v;
          if (btn.classList && typeof btn.classList.toggle === 'function') {
            btn.classList.toggle('active', isAct);
          }
          if (typeof btn.setAttribute === 'function') {
            btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
          }
        }
      }

      const gpuModeRow = document.getElementById('tunnelTourSetupGpuModeRow');
      const gpuRow = document.getElementById('tunnelTourSetupGpuRow');
      const gpuChk = document.getElementById('tunnelTourSetupGpuChk');
      const gpuTitle = document.getElementById('tunnelTourSetupGpuTitle');
      const gpuHint = document.getElementById('tunnelTourSetupGpuHint');
      const opp = mtDetectGpuOllamaOpportunity();
      if (gpuModeRow) {
        gpuModeRow.hidden = !(opp.vramGb >= 4);
      }
      if (gpuRow) {
        const showDownloadOpt = Boolean(opp.show && activePairs.gpuMode === 'catalog');
        gpuRow.hidden = !showDownloadOpt;
        if (showDownloadOpt) {
          if (gpuChk) gpuChk.checked = Boolean(draft.gpuAction);
          const fmtTourModel = function (rawModel) {
            const clean = String(rawModel == null ? '' : rawModel).trim();
            if (!clean) return '';
            const isDis = typeof isGpuModelDisabledValue === 'function'
              ? isGpuModelDisabledValue(clean)
              : /^(?:disabled|off|none)$/i.test(clean);
            return isDis ? mtText('Отключено', 'Disabled') : clean;
          };
          const recChat = fmtTourModel((typeof currentState === 'object' && currentState) ? currentState.gpuChatModel : '');
          const recEmbed = fmtTourModel((typeof currentState === 'object' && currentState) ? currentState.gpuEmbedModel : '');
          const pairLabel = (recChat && recEmbed) ? (recChat + ' + ' + recEmbed) : (recChat || recEmbed || '');
          if (opp.mode === 'install_ollama') {
            if (gpuTitle) gpuTitle.textContent = mtText('Установить Ollama и скачать модели в фоне', 'Install Ollama & download models in background');
            if (gpuHint) {
              gpuHint.textContent = mtText(
                opp.gpuLabel + ' · ' + opp.vramGb + ' ГБ VRAM' + (pairLabel ? (' · ' + pairLabel) : '') + ' — не блокирует работу',
                opp.gpuLabel + ' · ' + opp.vramGb + ' GB VRAM' + (pairLabel ? (' · ' + pairLabel) : '') + ' — non-blocking'
              );
            }
          } else {
            if (gpuTitle) gpuTitle.textContent = mtText('Скачать рекомендуемые модели Ollama в фоне', 'Download recommended Ollama models in background');
            if (gpuHint) {
              const gbPart = opp.approxMissingDiskGb > 0 ? (' (~' + opp.approxMissingDiskGb + (mtGetLang() === 'en' ? ' GB)' : ' ГБ)')) : '';
              gpuHint.textContent = mtText(
                'Не хватает моделей: ' + opp.missingCount + gbPart + (pairLabel ? (' · ' + pairLabel) : '') + ' — не блокирует работу',
                opp.missingCount + ' models missing' + gbPart + (pairLabel ? (' · ' + pairLabel) : '') + ' — non-blocking'
              );
            }
          }
        } else if (activePairs.gpuMode !== 'catalog') {
          draft.gpuAction = false;
        } else {
          draft.gpuAction = false;
        }
      }
    }

    function setMascotSetupField(rawSpec) {
      const spec = String(rawSpec || '');
      const sep = spec.indexOf(':');
      if (sep <= 0) return;
      const field = spec.slice(0, sep);
      const val = spec.slice(sep + 1);
      if (!_mascotTourState.setup) mtInitQuickSetupDraft();
      const draft = _mascotTourState.setup;
      if (field === 'uiLanguage') {
        const nextLang = val === 'ru' ? 'ru' : 'en';
        draft.uiLanguage = nextLang;
        _mascotTourState.setupDirty = true;
        if (typeof applyUiLanguageToRenderedPanel === 'function') {
          applyUiLanguageToRenderedPanel(nextLang);
        } else {
          if (typeof currentState === 'object' && currentState) currentState.uiLanguage = nextLang;
        }
      } else if (field === 'subscriptionTier') {
        draft.subscriptionTier = val === 'ultra' ? 'ultra' : 'pro';
        _mascotTourState.setupDirty = true;
      } else if (field === 'confirmBeforeRun') {
        draft.confirmBeforeRun = val !== 'false';
        _mascotTourState.setupDirty = true;
      } else if (field === 'preset') {
        if (val === 'eco' || val === 'balance' || val === 'turbo') {
          draft.preset = val;
          _mascotTourState.setupDirty = true;
        }
      } else if (field === 'gpuMode') {
        if (val === 'catalog' || val === 'ai' || val === 'cpu') {
          draft.gpuMode = val;
          if (val !== 'catalog') draft.gpuAction = false;
          _mascotTourState.gpuModeTouched = true;
          _mascotTourState.setupDirty = true;
        }
      }
      mtRenderUi();
    }

    function mtBuildQuickSetupPatch() {
      const draft = _mascotTourState.setup || { uiLanguage: mtGetLang(), subscriptionTier: 'pro', confirmBeforeRun: true, preset: 'balance', gpuAction: false };
      const cleanTier = draft.subscriptionTier === 'ultra' ? 'ultra' : 'pro';
      const patch = {
        onboardingCompleted: true,
        uiLanguage: draft.uiLanguage === 'ru' ? 'ru' : 'en',
        subscriptionTier: cleanTier,
        confirmBeforeRun: draft.confirmBeforeRun !== false
      };
      if (typeof currentState === 'object' && currentState) {
        if (cleanTier === 'pro' && currentState.swarmWorkerTier === 'carbon_auto') {
          patch.swarmWorkerTier = 'neon_auto';
        } else if (
          currentState.swarmWorkerTier &&
          currentState.swarmWorkerTier !== 'helium_auto' &&
          currentState.swarmWorkerTier !== 'hydrogen_auto' &&
          currentState.swarmWorkerTier !== 'neon_auto' &&
          currentState.swarmWorkerTier !== 'carbon_auto' &&
          currentState.swarmWorkerTier !== 'inherit'
        ) {
          patch.swarmWorkerTier = 'helium_auto';
        }
      }
      const presetKey = (draft.preset === 'eco' || draft.preset === 'turbo') ? draft.preset : 'balance';
      if (typeof UNIFIED_PRESETS === 'object' && UNIFIED_PRESETS && UNIFIED_PRESETS[presetKey] && typeof TOGGLE_PRESET_GROUPS === 'object' && TOGGLE_PRESET_GROUPS) {
        const def = UNIFIED_PRESETS[presetKey];
        Object.assign(
          patch,
          TOGGLE_PRESET_GROUPS.hw && TOGGLE_PRESET_GROUPS.hw.presets ? TOGGLE_PRESET_GROUPS.hw.presets[def.hw] : {},
          TOGGLE_PRESET_GROUPS.sentinel && TOGGLE_PRESET_GROUPS.sentinel.presets ? TOGGLE_PRESET_GROUPS.sentinel.presets[def.sentinel] : {},
          TOGGLE_PRESET_GROUPS.intel && TOGGLE_PRESET_GROUPS.intel.presets ? TOGGLE_PRESET_GROUPS.intel.presets[def.intel] : {},
          TOGGLE_PRESET_GROUPS.safety && TOGGLE_PRESET_GROUPS.safety.presets ? TOGGLE_PRESET_GROUPS.safety.presets[def.safety] : {},
          { hookProfile: def.hookProfile }
        );
      }
      const opp = mtDetectGpuOllamaOpportunity();
      const gpuMode = (draft.gpuMode === 'ai' || draft.gpuMode === 'cpu') ? draft.gpuMode : 'catalog';
      if (gpuMode === 'cpu') {
        patch.gpuEnabled = false;
      } else if (gpuMode === 'catalog' && ((draft.gpuAction && opp.show) || opp.mode === 'ready')) {
        patch.gpuEnabled = true;
      }
      return { patch: patch, gpuOpportunity: opp, gpuMode: gpuMode };
    }

    function applyMascotQuickSetup(nextCourse) {
      const built = mtBuildQuickSetupPatch();
      const patch = built.patch;
      const opp = built.gpuOpportunity;
      const gpuMode = built.gpuMode || 'catalog';
      const shouldRunGpu = Boolean(gpuMode === 'catalog' && _mascotTourState.setup && _mascotTourState.setup.gpuAction && opp.show);
      const shouldRunAiModelPick = Boolean(gpuMode === 'ai');

      try {
        if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
          localStorage.setItem(MASCOT_TOUR_STORAGE_KEY, '1');
        }
      } catch {}

      const prevLang = _mascotTourState.prevUiLanguage;
      const hasUpdateState = typeof updateState === 'function';
      if (hasUpdateState) {
        // Restore pre-preview language before updateState so rollback snapshots stay clean.
        if (prevLang && typeof currentState === 'object' && currentState && currentState.uiLanguage !== prevLang) {
          currentState.uiLanguage = prevLang;
        }
      } else if (typeof currentState === 'object' && currentState) {
        Object.assign(currentState, patch);
      }

      const savePromise = hasUpdateState ? Promise.resolve(updateState(patch)) : Promise.resolve(true);

      if (typeof applyUiLanguageToRenderedPanel === 'function' && patch.uiLanguage) {
        applyUiLanguageToRenderedPanel(patch.uiLanguage);
      }

      const chainPromise = savePromise.then(function (savedOk) {
        if (savedOk === false) {
          _mascotTourState.setupApplied = false;
          if (_mascotTourState.open && prevLang) {
            _mascotTourState.prevUiLanguage = prevLang;
          }
          if (prevLang && patch.uiLanguage && prevLang !== patch.uiLanguage) {
            if (typeof applyUiLanguageToRenderedPanel === 'function') {
              applyUiLanguageToRenderedPanel(prevLang);
            } else if (typeof currentState === 'object' && currentState) {
              currentState.uiLanguage = prevLang;
            }
          }
          return false;
        }
        if (shouldRunGpu) {
          if (opp.mode === 'install_ollama') {
            if (typeof installOllamaFromPanel === 'function') {
              void installOllamaFromPanel();
            } else if (typeof startOllamaInstall === 'function') {
              void startOllamaInstall({ pullModeAfter: 'cascade' });
            }
          } else if (opp.mode === 'pull_models' && typeof startGpuCascadePull === 'function') {
            void startGpuCascadePull('cascade');
          }
        } else if (shouldRunAiModelPick) {
          if (typeof prepareModelSearchPrompt === 'function') {
            void prepareModelSearchPrompt();
          } else if (typeof sendHardwareTunePrompt === 'function') {
            void sendHardwareTunePrompt();
          }
        }
        return savedOk;
      });

      _mascotTourState.showSetup = false;
      _mascotTourState.setupDirty = false;
      _mascotTourState.setupApplied = true;
      if (patch.uiLanguage) {
        _mascotTourState.prevUiLanguage = patch.uiLanguage;
      }

      if (nextCourse === 'quick' || nextCourse === 'full') {
        _mascotTourState.mode = 'running';
        _mascotTourState.course = nextCourse;
        _mascotTourState.stepIdx = 0;
        mtRenderUi();
        mtFocusIntoTourOverlay(typeof document !== 'undefined' ? document.getElementById('tunnelTourOverlay') : null);
        return chainPromise;
      }

      closeMascotTour({ skipMarkCompleted: true });
      if (typeof flashStatus === 'function') {
        flashStatus(
          shouldRunAiModelPick
            ? mtText('Настройки применены, открыт AI-подбор моделей в чате ✓', 'Settings applied; AI model pick sent to chat ✓')
            : shouldRunGpu
              ? mtText('Настройки применены, загрузка Ollama запущена в фоне ✓', 'Settings applied; background Ollama setup started ✓')
              : mtText('Стартовые настройки применены ✓', 'Quick setup applied ✓')
        );
      }
      return chainPromise;
    }

    function mtRenderUi() {
      if (typeof document === 'undefined') return;
      const progressEl = document.getElementById('tunnelTourProgress');
      const titleEl = document.getElementById('tunnelTourTitle');
      const bodyEl = document.getElementById('tunnelTourBody');
      const pickerEl = document.getElementById('tunnelTourPicker');
      const navEl = document.getElementById('tunnelTourNav');
      const prevBtn = document.getElementById('tunnelTourPrevBtn');
      const nextBtn = document.getElementById('tunnelTourNextBtn');
      const skipBtn = document.getElementById('tunnelTourSkipChapterBtn');
      const closeBtn = document.getElementById('tunnelTourCloseBtn');
      const quickBtn = document.getElementById('tunnelTourQuickBtn');
      const fullBtn = document.getElementById('tunnelTourFullBtn');
      if (!progressEl || !titleEl || !bodyEl || !pickerEl || !navEl) return;

      if (closeBtn) {
        const closeLbl = mtText('Закрыть гид', 'Close guide');
        closeBtn.setAttribute('aria-label', closeLbl);
        closeBtn.setAttribute('title', closeLbl);
      }

      if (_mascotTourState.mode === 'picker') {
        progressEl.textContent = mtText('Скан-Бот на связи', 'Scan-Bot ready');
        titleEl.textContent = mtText('Знакомство с The Tunnel', 'Welcome to The Tunnel');
        bodyEl.textContent = _mascotTourState.showSetup
          ? mtText(
              'Быстрая настройка перед стартом — всё остальное уже откалибровано под твой ПК',
              'Quick setup before you start — hardware limits are already calibrated for your PC'
            )
          : mtText(
              'Выбери короткий обзор ключевых кнопок или подробный курс с нуля без сложных терминов',
              'Pick a quick tour of key controls or a complete beginner walkthrough of every section'
            );
        if (typeof mtRenderQuickSetup === 'function') {
          mtRenderQuickSetup();
        }
        pickerEl.hidden = false;
        navEl.hidden = true;
        if (quickBtn) {
          if (quickBtn.classList && typeof quickBtn.classList.toggle === 'function') {
            quickBtn.classList.toggle('active', !_mascotTourState.showSetup);
          }
          const n = quickBtn.querySelector('.tunnel-tour-course-name');
          const d = quickBtn.querySelector('.tunnel-tour-course-desc');
          if (n) n.textContent = mtText('Быстрый старт (9 шагов)', 'Quick start (9 steps)');
          if (d) d.textContent = mtText('Главные кнопки и разделы за полминуты', 'Main controls and tabs in 30 seconds');
        }
        if (fullBtn) {
          const n = fullBtn.querySelector('.tunnel-tour-course-name');
          const d = fullBtn.querySelector('.tunnel-tour-course-desc');
          if (n) n.textContent = mtText('Полный курс с нуля (22 шага)', 'Full beginner course (22 steps)');
          if (d) d.textContent = mtText('Подробный разбор всех вкладок и понятий простыми словами', 'Every tab and feature explained in plain words');
        }
        mtPositionOverlay();
        mtScheduleReposition();
        return;
      }

      const setupEl = document.getElementById('tunnelTourSetup');
      if (setupEl) setupEl.hidden = true;

      const steps = mtGetCurrentSteps();
      const idx = mtClamp(_mascotTourState.stepIdx, 0, Math.max(0, steps.length - 1));
      _mascotTourState.stepIdx = idx;
      const step = steps[idx];
      if (!step) return;

      const stepBadge = mtText('Шаг ', 'Step ') + (idx + 1) + mtText(' из ', ' of ') + steps.length;
      const chapterLabel = step.chapterRu ? mtText(step.chapterRu, step.chapterEn) : '';
      progressEl.textContent = chapterLabel ? (chapterLabel + ' / ' + stepBadge) : stepBadge;
      titleEl.textContent = mtText(step.titleRu, step.titleEn);
      bodyEl.textContent = mtText(step.bodyRu, step.bodyEn);

      pickerEl.hidden = true;
      navEl.hidden = false;

      if (prevBtn) {
        prevBtn.textContent = mtText('Назад', 'Back');
        prevBtn.disabled = false;
      }
      if (nextBtn) {
        const isLast = idx >= steps.length - 1;
        nextBtn.textContent = isLast ? mtText('Готово', 'Done') : mtText('Далее', 'Next');
      }
      if (skipBtn) {
        const hasNextChapter = _mascotTourState.course === 'full' && typeof step.chapter === 'number' &&
          steps.some(function (s, i) { return i > idx && s.chapter > step.chapter; });
        skipBtn.hidden = !hasNextChapter;
        skipBtn.textContent = mtText('Пропустить главу', 'Skip chapter');
      }

      const dims = mtMeasureBubbleAndViewport();
      const dock = mtComputeDockLayout(dims.vw, dims.vh, dims.bw, dims.bh);
      mtPrepareStepContext(step, dock.dockTop);

      mtPositionOverlay();
      mtScheduleReposition();
      if (_mascotTourState.settleTimer && typeof clearTimeout === 'function') {
        clearTimeout(_mascotTourState.settleTimer);
        _mascotTourState.settleTimer = 0;
      }
      if (typeof setTimeout === 'function') {
        _mascotTourState.settleTimer = setTimeout(function () {
          _mascotTourState.settleTimer = 0;
          if (_mascotTourState.open && _mascotTourState.mode === 'running') {
            mtPositionOverlay();
          }
        }, 220);
      }
    }

    function mtGetFocusableTourElements(overlay) {
      if (!overlay || typeof overlay.querySelectorAll !== 'function') return [];
      const list = Array.from(overlay.querySelectorAll('button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'));
      return list.filter(function (el) {
        if (!el || el.hidden || el.disabled) return false;
        let cur = el;
        while (cur && cur !== overlay) {
          if (cur.hidden) return false;
          if (cur.style && cur.style.display === 'none') return false;
          cur = cur.parentElement;
        }
        return true;
      });
    }

    function mtFocusIntoTourOverlay(overlay) {
      if (!overlay) return;
      const focusables = mtGetFocusableTourElements(overlay);
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl && typeof overlay.contains === 'function' && overlay.contains(activeEl) && focusables.indexOf(activeEl) !== -1) {
        return;
      }
      const preferred = focusables.find(function (el) {
        return el.id === 'tunnelTourSetupApplyBtn' || el.id === 'tunnelTourQuickBtn' || el.id === 'tunnelTourNextBtn' || el.id === 'tunnelTourCloseBtn';
      }) || focusables[0] || overlay;
      if (preferred === overlay && typeof overlay.getAttribute === 'function' && !overlay.getAttribute('tabindex')) {
        if (typeof overlay.setAttribute === 'function') overlay.setAttribute('tabindex', '-1');
      }
      if (preferred && typeof preferred.focus === 'function') {
        try { preferred.focus({ preventScroll: true }); } catch { try { preferred.focus(); } catch {} }
      }
    }

    function mtBindListeners() {
      if (_mascotTourState.listenersBound || typeof window === 'undefined' || typeof document === 'undefined') return;
      _mascotTourState.listenersBound = true;

      window.addEventListener('resize', mtScheduleReposition);
      window.addEventListener('scroll', mtScheduleReposition, true);
      document.addEventListener('keydown', function (ev) {
        if (!_mascotTourState.open || !ev) return;
        const overlay = document.getElementById('tunnelTourOverlay');
        const activeEl = document.activeElement || null;
        const insideOverlay = Boolean(overlay && activeEl && typeof overlay.contains === 'function' && overlay.contains(activeEl));
        if (ev.key === 'Tab') {
          ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          const focusables = mtGetFocusableTourElements(overlay);
          if (focusables.length > 0) {
            const curIdx = focusables.indexOf(activeEl);
            const nextIdx = ev.shiftKey
              ? (curIdx <= 0 ? focusables.length - 1 : curIdx - 1)
              : (curIdx < 0 || curIdx >= focusables.length - 1 ? 0 : curIdx + 1);
            const target = focusables[nextIdx];
            if (target && typeof target.focus === 'function') {
              try { target.focus({ preventScroll: true }); } catch { try { target.focus(); } catch {} }
            }
          }
          return;
        }
        if (ev.key === 'Escape') {
          ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          closeMascotTour();
        } else if (ev.key === 'Enter') {
          const activeTag = activeEl && activeEl.tagName;
          if (insideOverlay && (activeTag === 'BUTTON' || activeTag === 'A' || activeTag === 'INPUT')) return;
          ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          if (_mascotTourState.mode === 'running') {
            nextMascotTourStep();
          }
        } else if (_mascotTourState.mode === 'running' && ev.key === 'ArrowRight') {
          ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          nextMascotTourStep();
        } else if (_mascotTourState.mode === 'running' && ev.key === 'ArrowLeft') {
          ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          prevMascotTourStep();
        }
      }, true);

      if (typeof document.getElementById === 'function') {
        const gpuChk = document.getElementById('tunnelTourSetupGpuChk');
        if (gpuChk && typeof gpuChk.addEventListener === 'function') {
          gpuChk.addEventListener('change', function () {
            if (_mascotTourState.setup) {
              _mascotTourState.setup.gpuAction = Boolean(gpuChk.checked);
              _mascotTourState.setupDirty = true;
            }
          });
        }
      }

      if (typeof ResizeObserver === 'function') {
        try {
          const hud = document.getElementById('lgStickyHud');
          const shell = document.getElementById('fullWorkspaceShell');
          _mascotTourState.resizeObserver = new ResizeObserver(mtScheduleReposition);
          if (hud) _mascotTourState.resizeObserver.observe(hud);
          if (shell) _mascotTourState.resizeObserver.observe(shell);
        } catch {}
      }
    }

    function mtMarkTourCompleted() {
      try {
        if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
          localStorage.setItem(MASCOT_TOUR_STORAGE_KEY, '1');
        }
      } catch {}
      try {
        if (typeof currentState === 'object' && currentState && currentState.onboardingCompleted !== true) {
          if (typeof updateState === 'function') {
            if (_mascotTourState.completionSent) return;
            _mascotTourState.completionSent = true;
            void Promise.resolve(updateState({ onboardingCompleted: true }, { skipOptimistic: true })).then(function (ok) {
              if (ok === false) {
                _mascotTourState.completionSent = false;
              }
            });
          } else {
            currentState.onboardingCompleted = true;
          }
        }
      } catch {}
    }

    function openMascotTour(courseArg) {
      if (typeof document === 'undefined') return;
      const overlay = document.getElementById('tunnelTourOverlay');
      if (!overlay) return;

      const wasOpen = _mascotTourState.open;
      if (!wasOpen) {
        _mascotTourState.prevFocusEl = (typeof document.activeElement === 'object' && document.activeElement) ? document.activeElement : null;
        _mascotTourState.prevTab = (document.body && document.body.getAttribute('data-full-tab')) || 'cockpit';
        _mascotTourState.prevBehaviorTopView = (document.body && document.body.getAttribute('data-behavior-view')) || 'mode';
        _mascotTourState.prevBugsTopView = (document.body && document.body.getAttribute('data-bugs-view')) || 'sentinel';
        _mascotTourState.prevBugsSubTab = (document.body && document.body.getAttribute('data-bugs-subtab')) || 'snaps';
        _mascotTourState.prevMemoryTopView = (document.body && document.body.getAttribute('data-memory-view')) || 'context';
        _mascotTourState.prevMemorySubTab = (document.body && document.body.getAttribute('data-memory-subtab')) || 'recipes';
        _mascotTourState.prevSettingsTopView = (document.body && document.body.getAttribute('data-settings-view')) || 'profile';
        const scrollBody = typeof document.querySelector === 'function'
          ? document.querySelector('.full-workspace-shell > .window-body')
          : null;
        _mascotTourState.prevScrollTop = scrollBody ? Number(scrollBody.scrollTop || 0) : null;
        _mascotTourState.prevUiLanguage = typeof mtGetLang === 'function' ? mtGetLang() : null;
        _mascotTourState.setupApplied = false;
        if (typeof mtInitQuickSetupDraft === 'function') {
          mtInitQuickSetupDraft();
        }
      }
      _mascotTourState.open = true;
      _mascotTourState.prevBotLeft = null;

      if (courseArg === 'quick' || courseArg === 'full') {
        _mascotTourState.mode = 'running';
        _mascotTourState.course = courseArg;
        _mascotTourState.stepIdx = 0;
      } else {
        _mascotTourState.mode = 'picker';
        _mascotTourState.stepIdx = 0;
      }

      overlay.hidden = false;
      overlay.setAttribute('aria-hidden', 'false');
      if (document.body && document.body.classList) {
        document.body.classList.add('is-tunnel-tour-open');
      }
      mtBindListeners();
      mtRenderUi();
      mtFocusIntoTourOverlay(overlay);
    }

    function startMascotTourCourse(courseName) {
      const course = courseName === 'full' ? 'full' : 'quick';
      if (_mascotTourState.showSetup && _mascotTourState.setupDirty && typeof applyMascotQuickSetup === 'function') {
        return applyMascotQuickSetup(course);
      }
      _mascotTourState.showSetup = false;
      mtMarkTourCompleted();
      _mascotTourState.mode = 'running';
      _mascotTourState.course = course;
      _mascotTourState.stepIdx = 0;
      if (!_mascotTourState.open) {
        openMascotTour(course);
        return;
      }
      mtRenderUi();
      mtFocusIntoTourOverlay(typeof document !== 'undefined' ? document.getElementById('tunnelTourOverlay') : null);
    }

    function nextMascotTourStep() {
      if (!_mascotTourState.open || _mascotTourState.mode !== 'running') return;
      const steps = mtGetCurrentSteps();
      if (_mascotTourState.stepIdx >= steps.length - 1) {
        closeMascotTour();
        return;
      }
      _mascotTourState.stepIdx += 1;
      mtRenderUi();
    }

    function prevMascotTourStep() {
      if (!_mascotTourState.open || _mascotTourState.mode !== 'running') return;
      if (_mascotTourState.stepIdx <= 0) {
        _mascotTourState.mode = 'picker';
        mtRenderUi();
        mtFocusIntoTourOverlay(typeof document !== 'undefined' ? document.getElementById('tunnelTourOverlay') : null);
        return;
      }
      _mascotTourState.stepIdx -= 1;
      mtRenderUi();
    }

    function skipMascotTourChapter() {
      if (!_mascotTourState.open || _mascotTourState.mode !== 'running') return;
      const steps = mtGetCurrentSteps();
      const cur = steps[_mascotTourState.stepIdx];
      if (!cur || typeof cur.chapter !== 'number') {
        nextMascotTourStep();
        return;
      }
      for (let i = _mascotTourState.stepIdx + 1; i < steps.length; i++) {
        if (steps[i].chapter !== cur.chapter) {
          _mascotTourState.stepIdx = i;
          mtRenderUi();
          return;
        }
      }
      closeMascotTour();
    }

    function closeMascotTour(opts) {
      if (typeof document === 'undefined') return;
      const skipMarkCompleted = Boolean(opts && opts.skipMarkCompleted);
      const dismissedUnappliedSetup = Boolean(_mascotTourState.showSetup && !_mascotTourState.setupApplied);
      const prevLang = _mascotTourState.prevUiLanguage;
      const wasSetupApplied = Boolean(_mascotTourState.setupApplied);
      mtClearBlurTargets();
      _mascotTourState.open = false;
      _mascotTourState.showSetup = false;
      _mascotTourState.setupDirty = false;
      _mascotTourState.prevUiLanguage = null;
      if (dismissedUnappliedSetup && prevLang && typeof mtGetLang === 'function' && mtGetLang() !== prevLang) {
        if (typeof applyUiLanguageToRenderedPanel === 'function') {
          applyUiLanguageToRenderedPanel(prevLang);
        } else if (typeof currentState === 'object' && currentState) {
          currentState.uiLanguage = prevLang;
        }
      }
      if (!skipMarkCompleted && !wasSetupApplied) {
        mtMarkTourCompleted();
      }
      _mascotTourState.setupApplied = false;
      if (_mascotTourState.rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(_mascotTourState.rafId);
        _mascotTourState.rafId = 0;
      }
      if (_mascotTourState.tiltTimer) {
        clearTimeout(_mascotTourState.tiltTimer);
        _mascotTourState.tiltTimer = 0;
      }
      if (_mascotTourState.settleTimer && typeof clearTimeout === 'function') {
        clearTimeout(_mascotTourState.settleTimer);
        _mascotTourState.settleTimer = 0;
      }
      const overlay = document.getElementById('tunnelTourOverlay');
      if (overlay) {
        overlay.hidden = true;
        overlay.setAttribute('aria-hidden', 'true');
      }
      if (document.body && document.body.classList) {
        document.body.classList.remove('is-tunnel-tour-open');
      }
      const spotlight = document.getElementById('tunnelTourSpotlight');
      if (spotlight) spotlight.classList.remove('is-visible');

      if (typeof setPanelFullTab === 'function' && _mascotTourState.prevTab) {
        setPanelFullTab(_mascotTourState.prevTab, { silent: true, preserveScroll: true });
      }
      if (typeof setBehaviorTopView === 'function' && _mascotTourState.prevBehaviorTopView) {
        setBehaviorTopView(_mascotTourState.prevBehaviorTopView);
      }
      if (typeof setBugsSubTab === 'function' && _mascotTourState.prevBugsSubTab) {
        setBugsSubTab(_mascotTourState.prevBugsSubTab);
      }
      if (typeof setBugsTopView === 'function' && _mascotTourState.prevBugsTopView) {
        setBugsTopView(_mascotTourState.prevBugsTopView);
      }
      if (typeof setMemorySubTab === 'function' && _mascotTourState.prevMemorySubTab) {
        setMemorySubTab(_mascotTourState.prevMemorySubTab);
      }
      if (typeof setMemoryTopView === 'function' && _mascotTourState.prevMemoryTopView) {
        setMemoryTopView(_mascotTourState.prevMemoryTopView);
      }
      if (typeof setSettingsTopView === 'function' && _mascotTourState.prevSettingsTopView) {
        setSettingsTopView(_mascotTourState.prevSettingsTopView);
      }
      if (typeof setInlineSectionOpen === 'function') {
        const savedMap = typeof loadBooleanMapFromStorage === 'function' && typeof INLINE_SECTIONS_STORAGE_KEY !== 'undefined' && typeof INLINE_SECTION_IDS !== 'undefined'
          ? loadBooleanMapFromStorage(INLINE_SECTIONS_STORAGE_KEY, INLINE_SECTION_IDS)
          : {};
        setInlineSectionOpen('expertRamGpuFieldset', savedMap.expertRamGpuFieldset === true, true);
      }
      const scrollBody = typeof document.querySelector === 'function'
        ? document.querySelector('.full-workspace-shell > .window-body')
        : null;
      if (scrollBody && typeof _mascotTourState.prevScrollTop === 'number') {
        scrollBody.scrollTop = _mascotTourState.prevScrollTop;
      }
      _mascotTourState.prevScrollTop = null;
      const prevFocus = _mascotTourState.prevFocusEl;
      _mascotTourState.prevFocusEl = null;
      if (prevFocus && typeof prevFocus.focus === 'function' && (prevFocus.isConnected !== false)) {
        try { prevFocus.focus({ preventScroll: true }); } catch { try { prevFocus.focus(); } catch {} }
      }
    }

    function refreshMascotTourLanguage() {
      if (_mascotTourState.open) {
        mtRenderUi();
      }
    }

    function refreshMascotTourQuickSetup() {
      if (_mascotTourState.open && _mascotTourState.mode === 'picker' && _mascotTourState.showSetup) {
        if (!_mascotTourState.gpuModeTouched && _mascotTourState.setup) {
          const st = (typeof currentState === 'object' && currentState) ? currentState : null;
          _mascotTourState.setup.gpuMode = (st && st.gpuEnabled === false && !mtDetectGpuOllamaOpportunity().show) ? 'cpu' : 'catalog';
        }
        mtRenderQuickSetup();
        mtScheduleReposition();
      }
    }

    function mtHasBlockingModalOpen() {
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
      const ch = document.getElementById('changelogModalOverlay');
      const dbg = document.getElementById('debugLogModalOverlay');
      const pg = document.getElementById('projectGraphModal');
      return Boolean(
        (document.body && document.body.classList && document.body.classList.contains('pg-standalone')) ||
        (typeof pgState === 'object' && pgState && pgState.open) ||
        (ch && ch.style && ch.style.display === 'flex') ||
        (dbg && dbg.style && dbg.style.display === 'flex') ||
        (pg && pg.classList && (pg.classList.contains('visible') || pg.classList.contains('is-open')))
      );
    }

    function maybeAutoStartMascotTour(stateObj) {
      if (_mascotTourState.autoStartChecked) return;
      const st = (stateObj && typeof stateObj === 'object')
        ? stateObj
        : (typeof currentState === 'object' && currentState ? currentState : null);
      if (!st || typeof st.onboardingCompleted !== 'boolean') return;
      _mascotTourState.autoStartChecked = true;
      if (st.onboardingCompleted === true) return;
      if (typeof window === 'undefined' || typeof document === 'undefined') return;
      if (typeof navigator !== 'undefined' && navigator.webdriver) return;
      if (typeof window.requestAnimationFrame !== 'function') return;
      if (_mascotTourState.open) return;
      if (mtHasBlockingModalOpen()) return;

      if (_mascotTourState.autoStartTimer && typeof clearTimeout === 'function') {
        clearTimeout(_mascotTourState.autoStartTimer);
      }
      if (typeof setTimeout === 'function') {
        _mascotTourState.autoStartTimer = setTimeout(function () {
          _mascotTourState.autoStartTimer = 0;
          if (_mascotTourState.open) return;
          if (typeof currentState === 'object' && currentState && currentState.onboardingCompleted === true) return;
          if (mtHasBlockingModalOpen()) return;
          openMascotTour();
        }, 320);
      } else {
        openMascotTour();
      }
    }
