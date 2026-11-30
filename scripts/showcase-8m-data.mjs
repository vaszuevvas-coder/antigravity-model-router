/**
 * @file showcase-8m-data.mjs
 * @description Декларативный сценарий, раскадровка, реплики озвучки (RU, 1.00x),
 *   траектории 4-слойной камеры, действия курсора мыши и выноски для 8-минутного
 *   горизонтального видео «The Tunnel v4.11.3» на реальном репозитории D:\ag-mega-bench\vite.
 */

export const SHOWCASE_META = Object.freeze({
  compositionId: 'tunnel-showcase-8m',
  version: '4.11.3',
  width: 1920,
  height: 1080,
  fps: 30,
  repoName: 'vite',
  repoPath: 'D:\\ag-mega-bench\\vite',
  repoTotalFiles: 3018,
  repoCachedFiles: 2655,
  warmMs: 2299,
  sliceMs: 1.0,
  graphNodes15k: 1500,
  graphEdges15k: 2059,
  cyclesCount: 23,
  cockpitCaptureSize: { width: 920, height: 820 },
  mapCaptureSize: { width: 1440, height: 840 },
  // 2x Retina 1840x1640 & 2880x1680 placement inside 1920x1080 liveStage
  heroCockpitStageRect: { x: 408, y: 48, w: 1104, h: 984 },
  cockpitStageRect: { x: 824, y: 68, w: 1058, h: 943 },
  mapStageRect: { x: 108, y: 48, w: 1704, h: 994 },
});

export const CHAPTERS_SPEC = [
  {
    id: 'ch01',
    num: '01',
    title: 'Проблема и живой старт на Vite',
    shortTitle: 'Старт на Vite',
    accent: '#ef4444',
    accentAlt: '#14b8a6',
    musicAct: 0,
  },
  {
    id: 'ch02',
    num: '02',
    title: 'Кокпит Crimson Rail и языки',
    shortTitle: 'Пульт 7 вкладок',
    accent: '#14b8a6',
    accentAlt: '#2dd4bf',
    musicAct: 1,
  },
  {
    id: 'ch03',
    num: '03',
    title: 'Умный Композер 2.0 и 3D-роутинг',
    shortTitle: 'Композер и 3D-роутинг',
    accent: '#2dd4bf',
    accentAlt: '#f59e0b',
    musicAct: 2,
  },
  {
    id: 'ch04',
    num: '04',
    title: 'Живая Карта Проекта (WebGL2)',
    shortTitle: 'Карта проекта',
    accent: '#14b8a6',
    accentAlt: '#38bdf8',
    musicAct: 3,
  },
  {
    id: 'ch05',
    num: '05',
    title: 'Сопроцессор RAM + CPU + GPU',
    shortTitle: 'RAM + CPU + GPU',
    accent: '#f59e0b',
    accentAlt: '#14b8a6',
    musicAct: 4,
  },
  {
    id: 'ch06',
    num: '06',
    title: '59 защитных контуров и Time-Machine',
    shortTitle: '59 защит и откат',
    accent: '#10b981',
    accentAlt: '#14b8a6',
    musicAct: 5,
  },
  {
    id: 'ch07',
    num: '07',
    title: 'Для кого подходит и реальная выгода',
    shortTitle: 'Плюсы и сценарии',
    accent: '#2dd4bf',
    accentAlt: '#f59e0b',
    musicAct: 6,
  },
  {
    id: 'ch08',
    num: '08',
    title: 'Обновления и быстрый старт',
    shortTitle: 'Финал и установка',
    accent: '#14b8a6',
    accentAlt: '#f59e0b',
    musicAct: 7,
  },
];

/**
 * 24 сцены (по 3 в каждой главе), ~48–52 слова на сцену.
 * Важно: в `ttsText` все числа и латинские термины даны в естественно произносимом русском виде
 * с обязательной буквой «ё», а в `displayTerms` / субтитрах показаны оригинальные числа и названия UI.
 */
export const SCENES_SPEC = [
  // ======================== ГЛАВА 1 ========================
  {
    id: 's01',
    chapterIndex: 0,
    title: 'Почему в большом проекте сгорает квота',
    stageMode: 'cold_open_constellation',
    initialFrameKey: 'cockpit_auto_ws',
    ttsText:
      'Знакомая история — открываешь крупный проект на три тысячи файлов, просишь нейросеть поправить пару строк, и уже через час недельная квота сгорает почти до нуля. Всё потому, что тяжёлая модель вслепую читает гигантские модули целиком, тонет в чужом коде, путается в связях и попутно ломает соседние файлы.',
    displayReplacements: [
      ['три тысячи', '3 000'],
      ['пару строк', '2 строки'],
    ],
    leadSec: 0.08,
    tailSec: 0.14,
    viewSwitches: [
      { atP: 0.00, stageMode: 'cold_open_constellation', frameKey: 'cockpit_auto_ws', cut: false },
      { atP: 0.13, stageMode: 'hero_ide_storm', frameKey: 'cockpit_auto_ws', editorFile: 'packages/vite/src/node/config.ts', cut: true },
      { atP: 0.28, stageMode: 'quota_crash', frameKey: 'cockpit_auto_ws', cut: true },
      { atP: 0.44, stageMode: 'project_map', frameKey: 'map_lens_cycles', cut: true },
      { atP: 0.64, stageMode: 'ide_cockpit', frameKey: 'cockpit_auto_ws', editorFile: 'packages/vite/src/node/server/index.ts', laserMode: 'danger', laserLabel: 'Broken Imports · 4', cut: true },
      { atP: 0.84, stageMode: 'portal_riser', frameKey: 'cockpit_vite_ws', cut: true },
    ],
    spotlights: [
      { startP: 0.66, endP: 0.82, kicker: 'СЛЕПАЯ ПРАВКА', value: '4 модуля', label: 'Сломаны соседние импорты в server/index.ts', accent: '#ef4444', side: 'right' },
    ],
    cameraKeyframes: [
      { atP: 0.00, zoom: 1.00, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.13, zoom: 1.05, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 7.5, tiltY: -9.5, cut: true },
      { atP: 0.28, zoom: 1.00, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0, cut: true },
      { atP: 0.44, zoom: 1.72, stagePoint: { x: 920, y: 520 }, anchorX: 960, anchorY: 540, tiltX: 7.5, tiltY: 6.5, cut: true },
      { atP: 0.56, zoom: 1.24, stagePoint: { x: 960, y: 540 }, anchorX: 960, anchorY: 540, tiltX: 2.0, tiltY: -2.0 },
      { atP: 0.64, zoom: 1.76, stagePoint: { x: 420, y: 540 }, anchorX: 600, anchorY: 540, tiltX: 2.2, tiltY: 4.5, cut: true },
      { atP: 0.84, zoom: 1.00, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0, cut: true },
      { atP: 1.00, zoom: 1.14, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.15, endP: 0.25, stagePoint: { x: 640, y: 520 }, pointer: true, click: true, arc: -45, sfx: 'data_count' },
      { startP: 0.47, endP: 0.58, targetRect: 'map:hubNodeScreen', pointer: true, click: true, arc: -50, sfx: 'magnetic_snap' },
      { startP: 0.68, endP: 0.78, stagePoint: { x: 460, y: 510 }, pointer: false, click: true, arc: -40, sfx: 'data_drop' },
    ],
    callouts: [],
    metrics: { quotaDrain: true, brokenCount: 4 },
  },
  {
    id: 's02',
    chapterIndex: 0,
    title: 'Открываем реальный репозиторий Vite',
    stageMode: 'kinetic_slate',
    initialFrameKey: 'cockpit_auto_ws',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      '<breath> Чтобы не быть голословным, я прямо сейчас открою настоящий репозиторий Вайт — это три тысячи восемнадцать реальных файлов на диске. Смотри, я кликаю переключатель проекта вверху панели, выбираю Вайт, и всего за две секунды движок прогревает в оперативную память две тысячи шестьсот пятьдесят пять исходных файлов.',
    displayReplacements: [
      ['Вайт', 'Vite'],
      ['три тысячи восемнадцать', '3 018'],
      ['две секунды', '2.3 с'],
      ['две тысячи шестьсот пятьдесят пять', '2 655'],
    ],
    leadSec: 0.08,
    tailSec: 0.14,
    viewSwitches: [
      { atP: 0.00, stageMode: 'kinetic_slate', frameKey: 'cockpit_auto_ws', cut: false },
      { atP: 0.13, stageMode: 'ide_cockpit', frameKey: 'cockpit_auto_ws', editorFile: 'packages/vite/src/node/config.ts', laserMode: 'teal', laserLabel: 'packages/vite', cut: true },
      { atP: 0.28, stageMode: 'hero_cockpit', frameKey: 'cockpit_auto_ws', cut: true },
      { atP: 0.68, stageMode: 'project_map', frameKey: 'map_files_wide', cut: true },
      { atP: 0.85, stageMode: 'ide_cockpit', frameKey: 'cockpit_vite_ws', editorFile: 'packages/vite/src/node/config.ts', laserMode: 'teal', laserLabel: 'AST Slice · 1.0 мс', cut: true },
    ],
    spotlights: [
      { startP: 0.50, endP: 0.67, kicker: 'RAM ENGINE · ZERO-COPY', value: '2 655 · 2.3 с', label: 'Исходных файлов Vite прогреты в оперативную память', accent: '#2dd4bf', side: 'left' },
    ],
    cameraKeyframes: [
      { atP: 0.00, zoom: 1.00, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.13, zoom: 1.66, stagePoint: { x: 220, y: 380 }, anchorX: 520, anchorY: 460, tiltX: 2.5, tiltY: 5.0, cut: true },
      { atP: 0.28, zoom: 1.96, targetRect: 'cockpit:btnPanelWorkspace', anchorX: 980, anchorY: 360, tiltX: 3.5, tiltY: -4.5, cut: true },
      { atP: 0.48, zoom: 1.92, targetRect: 'cockpit:topRamLivePill', anchorX: 1180, anchorY: 400, tiltX: 1.5, tiltY: 3.0 },
      { atP: 0.68, zoom: 1.60, stagePoint: { x: 920, y: 540 }, anchorX: 960, anchorY: 540, tiltX: 4.5, tiltY: -4.0, cut: true },
      { atP: 0.80, zoom: 1.16, stagePoint: { x: 960, y: 540 }, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.85, zoom: 1.54, stagePoint: { x: 460, y: 560 }, anchorX: 660, anchorY: 540, tiltX: 1.8, tiltY: 3.5, cut: true },
      { atP: 1.00, zoom: 1.12, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.15, endP: 0.25, stagePoint: { x: 165, y: 345 }, pointer: true, click: false, arc: -35, sfx: 'ui_toggle' },
      { startP: 0.30, endP: 0.41, targetRect: 'cockpit:btnPanelWorkspace', pointer: true, click: true, arc: -65, sfx: 'click', nextStateKey: 'cockpit_vite_ws' },
      { startP: 0.49, endP: 0.59, targetRect: 'cockpit:topRamLivePill', pointer: true, click: true, arc: -45, sfx: 'ui_toggle' },
      { startP: 0.70, endP: 0.81, targetRect: 'map:hubNodeScreen', pointer: true, click: true, arc: -50, sfx: 'magnetic_snap' },
      { startP: 0.87, endP: 0.96, stagePoint: { x: 520, y: 520 }, pointer: true, click: true, arc: -40, sfx: 'shimmer' },
    ],
    callouts: [],
  },
  {
    id: 's03',
    chapterIndex: 0,
    title: 'Три опоры The Tunnel вокруг агента',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_vite_ws',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      '<breath> Именно эту проблему и решает расширение Таннел, которое мы построили для Антигравити. Оно работает как полноценный инженерный кокпит и держится на трёх опорах — умный подбор модели под задачу, локальный сопроцессор в памяти и на видеокарте за ноль токенов, плюс живая карта зависимостей и защита от поломок.',
    displayReplacements: [
      ['Таннел', 'The Tunnel'],
      ['Антигравити', 'Antigravity'],
      ['ноль', '0'],
    ],
    leadSec: 0.16,
    tailSec: 0.85,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.06, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.5, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.25, endP: 0.45, targetRect: 'cockpit:openProjectGraphBtn', pointer: true, click: false, badge: 'Карта связей', arc: -60 },
      { startP: 0.58, endP: 0.82, targetRect: 'cockpit:fullGuardRailWrap', pointer: true, click: false, badge: '59 защит', arc: -50 },
    ],
    callouts: [
      { startP: 0.22, endP: 0.92, stagePoint: { x: 460, y: 270 }, offset: { x: 40, y: -60 }, label: '1 · 3D-Роутинг моделей', accent: '#2dd4bf' },
      { startP: 0.42, endP: 0.92, stagePoint: { x: 460, y: 520 }, offset: { x: 40, y: 0 }, label: '2 · RAM + CPU + GPU (0 тк)', accent: '#f59e0b' },
      { startP: 0.62, endP: 0.92, stagePoint: { x: 460, y: 760 }, offset: { x: 40, y: 40 }, label: '3 · Карта WebGL2 и Guard Dock', accent: '#10b981' },
    ],
  },

  // ======================== ГЛАВА 2 ========================
  {
    id: 's04',
    chapterIndex: 1,
    title: 'Верхний HUD и пульс живых задач',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_vite_ws',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      'Давай сразу покажу, что и где здесь кликается в самом пульте. Сверху закреплён живой статус-бар — здесь я в один взгляд вижу три индикатора железа, оперативную память, видеокарту и процессор. А чуть ниже бежит прогресс всех активных чатов и запущенных субагентов, чтобы ничего не зависало в фоне.',
    displayReplacements: [
      ['статус-бар', 'Sticky HUD'],
    ],
    leadSec: 0.18,
    tailSec: 0.32,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 3.5, tiltY: 4.5 },
      { atP: 0.32, zoom: 1.68, targetRect: 'cockpit:hwLiveHeaderPills', anchorX: 1180, anchorY: 400, tiltX: 0, tiltY: 0 },
      { atP: 0.72, zoom: 1.56, targetRect: 'cockpit:agLiveProgressWrap', anchorX: 1200, anchorY: 430, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.15, x: 1180, y: 420, anchorX: 1080, anchorY: 460, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.25, endP: 0.45, targetRect: 'cockpit:topGpuLivePill', pointer: true, click: true, badge: 'GPU · qwen3.5:9b', arc: -50, sfx: 'ui_toggle' },
      { startP: 0.56, endP: 0.76, targetRect: 'cockpit:topCpuLivePill', pointer: true, click: true, badge: 'ЦП · 16 потоков', arc: -40, sfx: 'click' },
    ],
    callouts: [
      { startP: 0.30, endP: 0.90, targetRect: 'cockpit:hwLiveHeaderPills', offset: { x: -230, y: 125 }, label: 'Мгновенный тумблер RAM / GPU / CPU', accent: '#14b8a6' },
    ],
  },
  {
    id: 's05',
    chapterIndex: 1,
    title: 'Семь вкладок и Единый профиль',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_vite_ws',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      '<breath> Слева идёт вертикальный пульт на семь основных вкладок — Умный чат, Поведение, Статистика, ПК, Баги, Память и Настройки. А прямо под ними закреплён Единый профиль. Одним кликом можно переключить весь плагин из режима Эконом в Баланс или Турбо, не ковыряясь в десятках мелких галочек.',
    displayReplacements: [
      ['семь', '7'],
    ],
    leadSec: 0.16,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.48, targetRect: 'cockpit:fullTabsBar', anchorX: 1020, anchorY: 440, tiltX: 0, tiltY: 0 },
      { atP: 0.45, zoom: 1.62, targetRect: 'cockpit:unifiedPresetBar', anchorX: 1050, anchorY: 640, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.08, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.14, endP: 0.28, targetRect: 'cockpit:fullTabBtnBehavior', pointer: true, click: true, badge: 'ЛКМ · Поведение', arc: -45, sfx: 'click', nextStateKey: 'cockpit_tab_behavior' },
      { startP: 0.38, endP: 0.54, targetRect: 'cockpit:presetEcoBtn', pointer: true, click: true, badge: 'ЛКМ · Эконом', arc: -50, sfx: 'ui_toggle', nextStateKey: 'cockpit_preset_eco' },
      { startP: 0.62, endP: 0.78, targetRect: 'cockpit:presetTurboBtn', pointer: true, click: true, badge: 'ЛКМ · Турбо', arc: -38, sfx: 'magnetic_snap', nextStateKey: 'cockpit_preset_turbo' },
      { startP: 0.84, endP: 0.94, targetRect: 'cockpit:fullTabBtnCockpit', pointer: true, click: true, badge: 'ЛКМ · Умный чат', arc: -55, sfx: 'click', nextStateKey: 'cockpit_vite_ws' },
    ],
    callouts: [
      { startP: 0.50, endP: 0.92, targetRect: 'cockpit:unifiedPresetBar', offset: { x: 240, y: -40 }, label: 'Эконом · Баланс · Турбо в 1 клик', accent: '#f59e0b' },
    ],
  },
  {
    id: 's06',
    chapterIndex: 1,
    title: 'Мгновенное переключение RU / EN и масштаб',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_tab_settings',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      '<breath> Заходим в Настройки. Вот переключатель языка — один клик по ЭН, и весь интерфейс, все подсказки, карта и даже правила для агента на лету переходят на английский. Возвращаем обратно на русский, а кнопкой масштаба сверху подгоняем панель под любой экран — от компактного ноутбука до четыре К.',
    displayReplacements: [
      ['ЭН', 'EN'],
      ['четыре К', '4K'],
    ],
    leadSec: 0.16,
    tailSec: 0.85,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.15, x: 1180, y: 540, anchorX: 1120, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.30, zoom: 1.65, targetRect: 'cockpit:settingsLanguageGroup', anchorX: 1220, anchorY: 600, tiltX: 0, tiltY: 0 },
      { atP: 0.74, zoom: 1.60, targetRect: 'cockpit:panelUiScaleBtn', anchorX: 1320, anchorY: 360, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.18, endP: 0.34, targetRect: 'cockpit:langEnBtn', pointer: true, click: true, badge: 'ЛКМ · EN', arc: -55, sfx: 'ui_toggle', nextStateKey: 'cockpit_settings_en' },
      { startP: 0.44, endP: 0.58, targetRect: 'cockpit:langRuBtn', pointer: true, click: true, badge: 'ЛКМ · RU', arc: -40, sfx: 'magnetic_snap', nextStateKey: 'cockpit_tab_settings' },
      { startP: 0.68, endP: 0.86, targetRect: 'cockpit:panelUiScaleBtn', pointer: true, click: true, badge: 'Масштаб · 115%', arc: -70, sfx: 'pop', nextStateKey: 'cockpit_scale_115' },
    ],
    callouts: [
      { startP: 0.28, endP: 0.68, targetRect: 'cockpit:settingsLanguageGroup', offset: { x: -250, y: -70 }, label: 'Живой перевод без рестарта', accent: '#2dd4bf' },
    ],
  },

  // ======================== ГЛАВА 3 ========================
  {
    id: 's07',
    chapterIndex: 2,
    title: 'Умный Композер 2.0, @file и Grill-Me',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_composer_empty',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      'Теперь главная фишка для ежедневной работы — Умный Композер. Я кликаю в поле ввода, через собачку подставляю конкретный конфиг Вайт, и расширение ещё до отправки в облако дописывает мне подсказку из локальной памяти за пять миллисекунд. Плюс можно включить Грил-Ми, чтобы агент уточнил развилки заранее.',
    displayReplacements: [
      ['Умный Композер', 'Smart Composer 2.0'],
      ['собачку', '@file:'],
      ['Вайт', 'Vite'],
      ['пять миллисекунд', '<5 мс'],
      ['Грил-Ми', 'Grill-Me'],
    ],
    leadSec: 0.18,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 3.5, tiltY: -4.5 },
      { atP: 0.25, zoom: 1.60, targetRect: 'cockpit:smartComposerInput', anchorX: 1240, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.78, zoom: 1.66, targetRect: 'cockpit:btnToggleComposerGrill', anchorX: 1320, anchorY: 430, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.08, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.14, endP: 0.28, targetRect: 'cockpit:smartComposerInput', pointer: true, click: true, badge: 'ЛКМ · Композер', arc: -60, sfx: 'click', nextStateKey: 'cockpit_composer_step1' },
      { startP: 0.38, endP: 0.54, targetRect: 'cockpit:composerChipsRow', pointer: true, click: true, badge: 'Ghost Text · <5 мс', arc: -40, sfx: 'glass_ping', nextStateKey: 'cockpit_composer_ghost' },
      { startP: 0.66, endP: 0.84, targetRect: 'cockpit:btnToggleComposerGrill', pointer: true, click: true, badge: 'ЛКМ · Grill-Me ON', arc: -50, sfx: 'magnetic_snap', nextStateKey: 'cockpit_composer_grill' },
    ],
    callouts: [
      { startP: 0.48, endP: 0.92, targetRect: 'cockpit:smartComposerInput', offset: { x: -290, y: 110 }, label: 'Ghost Text из RAM + GPU = 0 тк', accent: '#2dd4bf' },
    ],
  },
  {
    id: 's08',
    chapterIndex: 2,
    title: 'Трёхмерная матрица маршрутизации моделей',
    stageMode: 'tensor_3d',
    initialFrameKey: 'cockpit_tab_behavior',
    ttsText:
      '<breath> Как роутер выбирает модель под задачу? Он оценивает её по трём осям — ширина по файлам, глубина логики и риск поломок. Рутину в паре файлов отдаёт быстрой модели Хайдроген, сложную многофайловую работу ведёт Оркестратор Неон с экономией четверти квоты, а для мегазадач поднимает параллельный Рой.',
    displayReplacements: [
      ['Хайдроген', 'Hydrogen'],
      ['Оркестратор Неон', 'Orchestrator (Neon)'],
      ['четверти', '−24%'],
      ['Рой', 'Swarm'],
    ],
    leadSec: 0.16,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.05, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 4.0, tiltY: 5.0 },
      { atP: 0.32, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.68, zoom: 1.28, x: 1360, y: 530, anchorX: 1220, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.26, endP: 0.44, stagePoint: { x: 420, y: 420 }, pointer: true, click: true, badge: 'S/M · Hydrogen', arc: -60, sfx: 'pop' },
      { startP: 0.52, endP: 0.70, stagePoint: { x: 960, y: 520 }, pointer: true, click: true, badge: 'L · Orchestrator (−24%)', arc: -55, sfx: 'chime' },
      { startP: 0.76, endP: 0.92, stagePoint: { x: 1490, y: 610 }, pointer: true, click: true, badge: 'XL · Swarm Worktrees', arc: -50, sfx: 'success' },
    ],
    callouts: [
      { startP: 0.45, endP: 0.95, stagePoint: { x: 960, y: 310 }, offset: { x: 0, y: -115 }, label: 'Breadth × Depth × Risk', accent: '#f59e0b' },
    ],
  },
  {
    id: 's09',
    chapterIndex: 2,
    title: 'Статистика экономии и страховка квоты',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_tab_economy',
    editorFile: 'packages/vite/src/node/server/index.ts',
    ttsText:
      '<breath> Заглянем во вкладку Статистика. Здесь видна честная арифметика — сколько токенов сберегли срезы из памяти, сколько забрал процессор и видеокарта. Плюс работает страховка пятичасового окна — если до сброса лимита ещё далеко, роутер сам подскажет пересесть на экономный режим без потери темпа.',
    displayReplacements: [
      ['пятичасового', '5-часового'],
    ],
    leadSec: 0.16,
    tailSec: 0.85,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.12, x: 1120, y: 540, anchorX: 1100, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.42, zoom: 1.56, targetRect: 'cockpit:economyCardCenter', anchorX: 1260, anchorY: 520, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.14, endP: 0.30, targetRect: 'cockpit:fullTabBtnEconomy', pointer: true, click: true, badge: 'ЛКМ · Статистика', arc: -50, sfx: 'click', nextStateKey: 'cockpit_tab_economy' },
      { startP: 0.56, endP: 0.78, targetRect: 'cockpit:economyCardCenter', pointer: true, click: false, badge: 'QuotaPacer v2', arc: -45 },
    ],
    callouts: [
      { startP: 0.36, endP: 0.90, targetRect: 'cockpit:economyCardCenter', offset: { x: -290, y: 120 }, label: 'Прозрачная экономия по слоям', accent: '#14b8a6' },
    ],
  },

  // ======================== ГЛАВА 4 ========================
  {
    id: 's10',
    chapterIndex: 3,
    title: 'Открываем Интерактивную Карту Vite',
    stageMode: 'project_map',
    initialFrameKey: 'map_folders',
    ttsText:
      'А теперь — моя любимая часть. Кликаем по кнопке Карта, и перед нами открывается живая архитектура репозитория Вайт прямо из памяти. Сначала видны крупные папки. Переключаемся на Файлы — и вот они, реальные связи импортов, где сразу видны главные узлы вроде конфига на шестьдесят шесть входящих связей.',
    displayReplacements: [
      ['Вайт', 'Vite'],
      ['шестьдесят шесть', '66'],
    ],
    leadSec: 0.20,
    tailSec: 0.32,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 3.6, tiltY: -4.8 },
      { atP: 0.32, zoom: 1.48, targetRect: 'map:pgLevelFilesBtn', anchorX: 960, anchorY: 320, tiltX: 0, tiltY: 0 },
      { atP: 0.74, zoom: 1.54, targetRect: 'map:hubNodeScreen', anchorX: 820, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.08, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.24, endP: 0.42, targetRect: 'map:pgLevelFilesBtn', pointer: true, click: true, badge: 'ЛКМ · Файлы', arc: -65, sfx: 'magnetic_snap', nextStateKey: 'map_files_wide' },
      { startP: 0.56, endP: 0.78, targetRect: 'map:hubNodeScreen', pointer: true, click: true, badge: 'config.ts · 66 вх.', arc: -55, sfx: 'glass_ping', nextStateKey: 'map_files_hub_tooltip' },
    ],
    callouts: [
      { startP: 0.62, endP: 0.96, targetRect: 'map:hubNodeScreen', offset: { x: 240, y: -110 }, label: 'packages/vite/src/node/config.ts', accent: '#2dd4bf' },
    ],
  },
  {
    id: 's11',
    chapterIndex: 3,
    title: 'Волна Blast & Diff и Корзина контекста',
    stageMode: 'project_map',
    initialFrameKey: 'map_files_hub_tooltip',
    ttsText:
      '<breath> Прежде чем менять такой ключевой файл, я нажимаю на линзу Бласт энд Дифф. По графу тут же расходится волна влияния на три шага вперёд — я вижу всё, что заденет моя правка. Одним кликом добавляю эту волну в Корзину контекста с точным подсчётом токенов и отправляю в чат.',
    displayReplacements: [
      ['Бласт энд Дифф', 'Blast & Diff'],
      ['три шага', '1–3 хопа'],
    ],
    leadSec: 0.16,
    tailSec: 0.32,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.12, x: 860, y: 500, anchorX: 860, anchorY: 500, tiltX: 0, tiltY: 0 },
      { atP: 0.34, zoom: 1.64, targetRect: 'map:pgLensBlastBtn', anchorX: 740, anchorY: 340, tiltX: 0, tiltY: 0 },
      { atP: 0.76, zoom: 1.56, targetRect: 'map:pgAddBlastWaveToCart', anchorX: 1260, anchorY: 640, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.04, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.18, endP: 0.34, targetRect: 'map:pgLensBlastBtn', pointer: true, click: true, badge: 'ЛКМ · Blast & Diff', arc: -60, sfx: 'sub_drop', nextStateKey: 'map_lens_blast' },
      { startP: 0.60, endP: 0.80, targetRect: 'map:pgAddBlastWaveToCart', pointer: true, click: true, badge: 'ЛКМ · Волну в пакет', arc: -70, sfx: 'success', nextStateKey: 'map_blast_cart' },
    ],
    callouts: [
      { startP: 0.36, endP: 0.70, stagePoint: { x: 640, y: 520 }, offset: { x: -160, y: -140 }, label: 'Транзитивная волна 1–3 хопа', accent: '#f59e0b' },
      { startP: 0.74, endP: 0.96, targetRect: 'map:pgAddBlastWaveToCart', offset: { x: -240, y: -80 }, label: 'Готовый @file-пакет с токенами', accent: '#14b8a6' },
    ],
  },
  {
    id: 's12',
    chapterIndex: 3,
    title: 'Циклы Tarjan SCC, Hotspots и Путь A→B',
    stageMode: 'project_map',
    initialFrameKey: 'map_blast_cart',
    ttsText:
      '<breath> Смотрим остальные инженерные линзы. Включаем Циклы — алгоритм Тарьяна мгновенно подсвечивает двадцать три реальные циклические петли импортов прямо внутри Вайт. Рядом — линза Хотспотс, которая находит файлы с частыми правками в Гит, и Путь А в Б, показывающий кратчайшую цепочку между любыми двумя модулями.',
    displayReplacements: [
      ['Тарьяна', 'Tarjan SCC'],
      ['двадцать три', '23'],
      ['Вайт', 'Vite'],
      ['Хотспотс', 'Hotspots'],
      ['Гит', 'Git'],
      ['Путь А в Б', 'Путь A→B'],
    ],
    leadSec: 0.16,
    tailSec: 0.32,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.06, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.30, zoom: 1.56, targetRect: 'map:pgLensCyclesBtn', anchorX: 820, anchorY: 360, tiltX: 0, tiltY: 0 },
      { atP: 0.68, zoom: 1.52, targetRect: 'map:pgLensHotspotsBtn', anchorX: 900, anchorY: 360, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.12, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.14, endP: 0.28, targetRect: 'map:pgLensCyclesBtn', pointer: true, click: true, badge: 'ЛКМ · 23 цикла', arc: -50, sfx: 'click', nextStateKey: 'map_lens_cycles' },
      { startP: 0.44, endP: 0.58, targetRect: 'map:pgLensHotspotsBtn', pointer: true, click: true, badge: 'ЛКМ · Hotspots', arc: -40, sfx: 'ui_toggle', nextStateKey: 'map_lens_hotspots' },
      { startP: 0.72, endP: 0.86, targetRect: 'map:pgLensPathBtn', pointer: true, click: true, badge: 'ЛКМ · Путь A→B', arc: -45, sfx: 'chime', nextStateKey: 'map_lens_path' },
    ],
    callouts: [
      { startP: 0.25, endP: 0.58, stagePoint: { x: 760, y: 540 }, offset: { x: 0, y: 150 }, label: '23 цикла импортов в Vite', accent: '#ef4444' },
    ],
  },
  {
    id: 's13',
    chapterIndex: 3,
    title: 'AST-символы и рендер 1 500+ узлов в WebGL2',
    stageMode: 'project_map',
    initialFrameKey: 'map_symbols_ast',
    ttsText:
      '<breath> Проваливаемся ещё глубже — нажимаем Символы на сервере разработки Вайт, и граф рисует внутреннюю карту вызовов функций. А если нужно увидеть весь монорепозиторий целиком, поднимаем лимит до полутора тысяч узлов и двух тысяч связей — движок Веб Джи Эль Два крутит всё плавно на шестидесяти кадрах.',
    displayReplacements: [
      ['Вайт', 'Vite'],
      ['полутора тысяч', '1 500'],
      ['двух тысяч', '2 059'],
      ['Веб Джи Эль Два', 'WebGL2'],
      ['шестидесяти', '60'],
    ],
    leadSec: 0.16,
    tailSec: 0.85,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.04, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.34, zoom: 1.56, targetRect: 'map:pgLevelSymbolsBtn', anchorX: 940, anchorY: 320, tiltX: 0, tiltY: 0 },
      { atP: 0.74, zoom: 1.48, targetRect: 'map:pgToggleWebglBtn', anchorX: 1120, anchorY: 360, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.14, endP: 0.28, targetRect: 'map:pgLevelSymbolsBtn', pointer: true, click: true, badge: 'ЛКМ · AST Символы', arc: -50, sfx: 'glass_ping', nextStateKey: 'map_symbols_zoom' },
      { startP: 0.56, endP: 0.74, targetRect: 'map:pgToggleWebglBtn', pointer: true, click: true, badge: 'ЛКМ · WebGL2 1.5k', arc: -60, sfx: 'magnetic_snap', nextStateKey: 'map_mega_1500' },
    ],
    callouts: [
      { startP: 0.65, endP: 0.96, stagePoint: { x: 640, y: 560 }, offset: { x: -120, y: 150 }, label: '1 500 узлов · 2 059 связей · 60 FPS', accent: '#38bdf8' },
    ],
  },

  // ======================== ГЛАВА 5 ========================
  {
    id: 's14',
    chapterIndex: 4,
    title: 'In-RAM MCP: срез файла за 1 миллисекунду',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_tab_hardware',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      'Теперь переходим во вкладку ПК и разберёмся, за счёт чего экономится столько квоты. Первый слой — сервер оперативной памяти. Когда агенту нужен кусок того же конфига Вайт, он не тянет тысячи лишних строк в контекст, а берёт точный срез нужной функции прямо из памяти ровно за одну миллисекунду.',
    displayReplacements: [
      ['Вайт', 'Vite'],
      ['одну миллисекунду', '1.0 мс'],
    ],
    leadSec: 0.18,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 3.4, tiltY: 4.5 },
      { atP: 0.36, zoom: 1.66, targetRect: 'cockpit:ramLiveUnitCard', anchorX: 1180, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.78, zoom: 1.48, stagePoint: { x: 460, y: 520 }, anchorX: 600, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.08, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.12, endP: 0.26, targetRect: 'cockpit:fullTabBtnHardware', pointer: true, click: true, badge: 'ЛКМ · ПК', arc: -50, sfx: 'click', nextStateKey: 'cockpit_tab_hardware' },
      { startP: 0.38, endP: 0.54, targetRect: 'cockpit:ramLiveUnitCard', pointer: true, click: false, badge: 'ram_slice · 1.0 мс', arc: -45, sfx: 'pop' },
    ],
    callouts: [
      { startP: 0.42, endP: 0.92, targetRect: 'cockpit:ramLiveUnitCard', offset: { x: -240, y: 120 }, label: 'Точный AST-срез за 1.0 мс (0 лишних строк)', accent: '#14b8a6' },
    ],
  },
  {
    id: 's15',
    chapterIndex: 4,
    title: 'Многопоточный CPU-пул и сжатие шума',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_tab_hardware',
    editorFile: 'packages/vite/src/node/server/index.ts',
    ttsText:
      '<breath> Второй слой — многопоточный пул процессора. Он на лету строит индекс триграмм, пересортировывает результаты поиска меньше чем за пятнадцать миллисекунд и сжимает длинные простыни вывода тестов перед показом агенту. Раскрываем аккордеон движков — здесь каждый локальный ускоритель включается и тонко настраивается отдельно.',
    displayReplacements: [
      ['пятнадцать миллисекунд', '<15 мс'],
    ],
    leadSec: 0.16,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.12, x: 1180, y: 540, anchorX: 1140, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.34, zoom: 1.62, targetRect: 'cockpit:cpuLiveUnitCard', anchorX: 1320, anchorY: 520, tiltX: 0, tiltY: 0 },
      { atP: 0.72, zoom: 1.54, targetRect: 'cockpit:hwEnginesSectionBtn', anchorX: 1240, anchorY: 640, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.08, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.18, endP: 0.36, targetRect: 'cockpit:cpuLiveUnitCard', pointer: true, click: false, badge: 'BM25F + Reranker', arc: -50 },
      { startP: 0.56, endP: 0.74, targetRect: 'cockpit:hwEnginesSectionBtn', pointer: true, click: true, badge: 'ЛКМ · Движки 9/9', arc: -55, sfx: 'ui_toggle', nextStateKey: 'cockpit_hw_engines' },
    ],
    callouts: [
      { startP: 0.62, endP: 0.94, targetRect: 'cockpit:hwEnginesSectionBtn', offset: { x: -270, y: -90 }, label: '0 VRAM · Cross-Reranker <15 мс', accent: '#f59e0b' },
    ],
  },
  {
    id: 's16',
    chapterIndex: 4,
    title: 'Опциональная локальная GPU Ollama и калибровка',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_hw_engines',
    editorFile: 'packages/vite/src/node/server/index.ts',
    ttsText:
      '<breath> А если на компьютере есть видеокарта с Оллама, подключается третий слой — локальный поиск по смыслу на русском и сжатие тяжёлых логов без единого облачного токена. Кнопкой Калибровка всё выставляется само под ваше железо, а без видеокарты связка памяти и процессора всё равно даёт основной прирост.',
    displayReplacements: [
      ['Оллама', 'Ollama'],
    ],
    leadSec: 0.16,
    tailSec: 0.85,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.18, x: 1240, y: 540, anchorX: 1200, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.36, zoom: 1.64, targetRect: 'cockpit:gpuLiveUnitCard', anchorX: 1240, anchorY: 500, tiltX: 0, tiltY: 0 },
      { atP: 0.72, zoom: 1.56, targetRect: 'cockpit:hwQuickActionsBar', anchorX: 1240, anchorY: 620, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.16, endP: 0.34, targetRect: 'cockpit:gpuLiveUnitCard', pointer: true, click: false, badge: 'Ollama · gemma4 + embed', arc: -50 },
      { startP: 0.56, endP: 0.74, targetRect: 'cockpit:hwCalibrateBtn', pointer: true, click: true, badge: 'ЛКМ · Калибровка', arc: -45, sfx: 'success', nextStateKey: 'cockpit_tab_hardware' },
    ],
    callouts: [
      { startP: 0.42, endP: 0.92, targetRect: 'cockpit:gpuLiveUnitCard', offset: { x: -250, y: 120 }, label: 'Сжатие логов и RAG = 0 облачных токенов', accent: '#14b8a6' },
    ],
  },

  // ======================== ГЛАВА 6 ========================
  {
    id: 's17',
    chapterIndex: 5,
    title: 'Полоса Guard Dock, AgentShield и Доктор среды',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_vite_ws',
    editorFile: 'packages/vite/src/node/plugin.ts',
    ttsText:
      'Теперь про безопасность, потому что быстрый агент без тормозов опасен. Под прогрессом закреплена полоса защиты — Щит проверяет конфиги на утечку секретов, Стек запускает Доктора среды с починкой в один клик, а кнопка Всё прогоняет локальный аудит проекта бесплатно и без облака.',
    displayReplacements: [
      ['один клик', '1 клик'],
    ],
    leadSec: 0.18,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 3.4, tiltY: -4.2 },
      { atP: 0.34, zoom: 1.68, targetRect: 'cockpit:fullGuardRailWrap', anchorX: 1220, anchorY: 410, tiltX: 0, tiltY: 0 },
      { atP: 0.76, zoom: 1.54, targetRect: 'cockpit:smartBannerDoctorBtn', anchorX: 1260, anchorY: 460, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.08, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.16, endP: 0.32, targetRect: 'cockpit:gdFullBtnShield', pointer: true, click: true, badge: 'ЛКМ · Щит AgentShield', arc: -50, sfx: 'click', nextStateKey: 'cockpit_guard_shield' },
      { startP: 0.48, endP: 0.64, targetRect: 'cockpit:smartBannerDoctorBtn', pointer: true, click: true, badge: 'ЛКМ · Стек и Доктор', arc: -45, sfx: 'glass_ping', nextStateKey: 'cockpit_guard_doctor' },
      { startP: 0.76, endP: 0.90, targetRect: 'cockpit:btnFullGuardAuditAll', pointer: true, click: true, badge: 'ЛКМ · Проверить всё', arc: -40, sfx: 'success', nextStateKey: 'cockpit_vite_ws' },
    ],
    callouts: [
      { startP: 0.30, endP: 0.92, targetRect: 'cockpit:fullGuardRailWrap', offset: { x: -240, y: 145 }, label: '5-контурный Guard Dock', accent: '#10b981' },
    ],
  },
  {
    id: 's18',
    chapterIndex: 5,
    title: 'Time-Machine, Shadow Worktree и Память SQLite',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_tab_bugs',
    editorFile: 'packages/vite/src/node/plugin.ts',
    ttsText:
      '<breath> Во вкладке Баги хранятся снимки отката буквально каждого хода — даже если агент ошибся с архитектурой, откат занимает одну секунду. Для смелых экспериментов есть изолированные Гит-песочницы и стоп-кран на трёх сбоях подряд. Во вкладке Память живёт трёхслойная база знаний и реестр грабель, чтобы не наступать на ошибки повторно.',
    displayReplacements: [
      ['Гит-песочницы', 'Git-песочницы'],
      ['трёх', '3'],
      ['трёхслойная', '3-слойная'],
    ],
    leadSec: 0.16,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.12, x: 1180, y: 540, anchorX: 1120, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.38, zoom: 1.54, targetRect: 'cockpit:bugsMainCenter', anchorX: 1260, anchorY: 520, tiltX: 0, tiltY: 0 },
      { atP: 0.78, zoom: 1.54, targetRect: 'cockpit:fullTabBtnMemory', anchorX: 1140, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.06, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.12, endP: 0.26, targetRect: 'cockpit:fullTabBtnBugs', pointer: true, click: true, badge: 'ЛКМ · Баги и откат', arc: -50, sfx: 'click', nextStateKey: 'cockpit_tab_bugs' },
      { startP: 0.56, endP: 0.72, targetRect: 'cockpit:fullTabBtnMemory', pointer: true, click: true, badge: 'ЛКМ · Память SQLite', arc: -45, sfx: 'ui_toggle', nextStateKey: 'cockpit_tab_memory' },
    ],
    callouts: [
      { startP: 0.28, endP: 0.64, targetRect: 'cockpit:bugsMainCenter', offset: { x: -270, y: -60 }, label: 'Time-Machine + Circuit Breaker', accent: '#10b981' },
      { startP: 0.70, endP: 0.96, targetRect: 'cockpit:fullTabBtnMemory', offset: { x: 240, y: 40 }, label: 'Эпизоды, Инстинкты и Грабли', accent: '#2dd4bf' },
    ],
  },
  {
    id: 's19',
    chapterIndex: 5,
    title: '59 защит и 15 встроенных инженерных скиллов',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_safety_open',
    editorFile: 'packages/vite/src/node/plugin.ts',
    ttsText:
      '<breath> В Настройках открывается вся система защиты целиком — от точных дифф-патчей и проверки синтаксиса до фаервола секретов и защиты линтеров от подгонки под ошибку. Всего пятьдесят девять активных барьеров плюс пятнадцать встроенных скиллов — от рефакторинга и поиска багов до дизайн-системы и этой самой видео-студии.',
    displayReplacements: [
      ['пятьдесят девять', '59'],
      ['пятнадцать', '15'],
    ],
    leadSec: 0.16,
    tailSec: 0.85,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.16, x: 1220, y: 560, anchorX: 1200, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.45, zoom: 1.62, targetRect: 'cockpit:safetyContoursBtn', anchorX: 1260, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.14, endP: 0.30, targetRect: 'cockpit:safetyContoursBtn', pointer: true, click: true, badge: 'ЛКМ · 12 контуров', arc: -50, sfx: 'magnetic_snap', nextStateKey: 'cockpit_safety_open' },
      { startP: 0.62, endP: 0.82, targetRect: 'cockpit:safetyPresetGroup', pointer: true, click: true, badge: 'Защита · Стандарт', arc: -45, sfx: 'chime' },
    ],
    callouts: [
      { startP: 0.35, endP: 0.94, targetRect: 'cockpit:safetyContoursBtn', offset: { x: -270, y: -80 }, label: '59 барьеров + 15 скиллов', accent: '#10b981' },
    ],
  },

  // ======================== ГЛАВА 7 ========================
  {
    id: 's20',
    chapterIndex: 6,
    title: 'Кому это расширение подойдёт лучше всего',
    stageMode: 'audience_cards',
    initialFrameKey: 'cockpit_vite_ws',
    ttsText:
      'Кому Таннел заходит лучше всего? Во-первых, соло-разработчикам на обычной подписке — квота с ним живёт ощутимо дольше. Во-вторых, тем, кто сидит в больших монорепозиториях на тысячи файлов и устал каждый раз объяснять агенту архитектуру. И в-третьих, командам на Ультра — с оркестратором и параллельным роем в песочницах.',
    displayReplacements: [
      ['Таннел', 'The Tunnel'],
      ['Ультра', 'Ultra'],
    ],
    leadSec: 0.18,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.04, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 3.5, tiltY: -4.0 },
      { atP: 0.32, zoom: 1.24, stagePoint: { x: 420, y: 520 }, anchorX: 540, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.64, zoom: 1.24, stagePoint: { x: 960, y: 520 }, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.92, zoom: 1.24, stagePoint: { x: 1500, y: 520 }, anchorX: 1380, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.18, endP: 0.34, stagePoint: { x: 410, y: 580 }, pointer: true, click: true, badge: 'Соло · Pro квота', arc: -55, sfx: 'pop' },
      { startP: 0.48, endP: 0.64, stagePoint: { x: 960, y: 580 }, pointer: true, click: true, badge: 'Крупные репо 3k–25k', arc: -60, sfx: 'pop' },
      { startP: 0.76, endP: 0.90, stagePoint: { x: 1510, y: 580 }, pointer: true, click: true, badge: 'Ultra + Swarm', arc: -55, sfx: 'success' },
    ],
    callouts: [],
  },
  {
    id: 's21',
    chapterIndex: 6,
    title: 'Инженерные плюсы и приватность без компромиссов',
    stageMode: 'benefits_matrix',
    initialFrameKey: 'cockpit_vite_ws',
    ttsText:
      '<breath> Главные инженерные плюсы под капотом простые и честные. Ноль сторонних пакетов из интернета — чистый Ноуд двадцать два без единой внешней зависимости и тяжёлых сборок. Сто процентов данных остаются локально на сто двадцать семь ноль ноль один с защитой энв-файлов, а всё ядро покрыто восемьюдесятью двумя тестовыми наборами.',
    displayReplacements: [
      ['сто двадцать семь ноль ноль один', '127.0.0.1'],
      ['восемьюдесятью двумя', '82'],
      ['Ноуд двадцать два', 'Node.js >=22 ESM'],
      ['Сто процентов', '100%'],
      ['энв-файлов', '.env'],
      ['Ноль', '0'],
    ],
    leadSec: 0.16,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.48, zoom: 1.18, x: 960, y: 500, anchorX: 960, anchorY: 520, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.24, endP: 0.42, stagePoint: { x: 540, y: 420 }, pointer: true, click: true, badge: '0 npm deps', arc: -50, sfx: 'glass_ping' },
      { startP: 0.54, endP: 0.72, stagePoint: { x: 1380, y: 420 }, pointer: true, click: true, badge: '127.0.0.1 + .env guard', arc: -55, sfx: 'click' },
      { startP: 0.78, endP: 0.92, stagePoint: { x: 960, y: 690 }, pointer: true, click: true, badge: '82 test suites', arc: -45, sfx: 'chime' },
    ],
    callouts: [],
  },
  {
    id: 's22',
    chapterIndex: 6,
    title: 'Наглядное сравнение «До и После» на Vite',
    stageMode: 'before_after',
    initialFrameKey: 'map_blast_cart',
    ttsText:
      '<breath> Посмотрим на итоговый результат в одном кадре. До — слепое чтение файлов, быстрый слив квоты и поломка соседних модулей. После — точные срезы за миллисекунду, минус треть лишних токенов за счёт роутинга и сжатия, плюс видимая волна влияния до первой правки кода. На большом проекте это экономит часы каждую неделю.',
    displayReplacements: [
      ['минус треть', '−24..35%'],
    ],
    leadSec: 0.16,
    tailSec: 0.85,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.02, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.42, zoom: 1.22, stagePoint: { x: 1340, y: 520 }, anchorX: 1220, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.30, endP: 0.56, stagePoint: { x: 960, y: 530 }, pointer: true, click: true, badge: 'Сравнение До / После', arc: -50, sfx: 'scan_sweep' },
    ],
    callouts: [],
  },

  // ======================== ГЛАВА 8 ========================
  {
    id: 's23',
    chapterIndex: 7,
    title: 'Установка за 30 секунд и обновления с GitHub',
    stageMode: 'ide_cockpit',
    initialFrameKey: 'cockpit_vite_ws',
    editorFile: 'packages/vite/src/node/config.ts',
    ttsText:
      'Поставить расширение можно буквально за полминуты — либо готовым установщиком под Виндоус, либо тремя простыми командами из репозитория через ноуд инсталл. А дальше ничего руками перекачивать уже не нужно — вот внизу кнопка быстрой проверки обновлений с Гитхаб и подробный журнал изменений по каждой версии.',
    displayReplacements: [
      ['Виндоус', 'Windows'],
      ['ноуд инсталл', 'node install.js'],
      ['Гитхаб', 'GitHub'],
    ],
    leadSec: 0.18,
    tailSec: 0.34,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 3.2, tiltY: -4.0 },
      { atP: 0.44, zoom: 1.68, targetRect: 'cockpit:checkPluginUpdateBtn', anchorX: 1320, anchorY: 660, tiltX: 0, tiltY: 0 },
      { atP: 0.80, zoom: 1.44, targetRect: 'cockpit:openChangelogBtn', anchorX: 1280, anchorY: 560, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 1.05, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.42, endP: 0.58, targetRect: 'cockpit:checkPluginUpdateBtn', pointer: true, click: true, badge: 'ЛКМ · Обновление', arc: -55, sfx: 'click', nextStateKey: 'cockpit_update_toast' },
      { startP: 0.68, endP: 0.86, targetRect: 'cockpit:openChangelogBtn', pointer: true, click: true, badge: 'ЛКМ · Что нового', arc: -40, sfx: 'glass_ping', nextStateKey: 'cockpit_changelog_modal' },
    ],
    callouts: [
      { startP: 0.56, endP: 0.94, targetRect: 'cockpit:checkPluginUpdateBtn', offset: { x: -290, y: -90 }, label: 'node install.js или Setup.exe', accent: '#14b8a6' },
    ],
  },
  {
    id: 's24',
    chapterIndex: 7,
    title: 'Живой финал — пробуй на своём проекте',
    stageMode: 'outro_finale',
    initialFrameKey: 'map_mega_1500',
    ttsText:
      '<breath> Вот такой живой и рабочий инструмент у нас получился. Ссылка на репозиторий и свежие релизы уже ждёт в описании — просто открой свой самый большой проект, покрути карту связей, проверь расход квоты и почувствуй разницу на первой же задаче. Спасибо за внимание и увидимся в коде!',
    displayReplacements: [],
    leadSec: 0.16,
    tailSec: 1.65,
    cameraKeyframes: [
      { atP: 0.0, zoom: 1.18, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 0.45, zoom: 1.0, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
      { atP: 1.0, zoom: 0.96, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 },
    ],
    cursorScript: [
      { startP: 0.25, endP: 0.55, stagePoint: { x: 960, y: 690 }, pointer: true, click: true, badge: 'The Tunnel v4.11.3', arc: -50, sfx: 'success' },
    ],
    callouts: [],
  },
];

const SCENE_SPOTLIGHTS_PRESETS = {
  s03: [
    { startP: 0.22, endP: 0.44, kicker: 'ОПОРА 1 · МОДЕЛИ', value: '3D-Роутер', label: 'Точный подбор глубины под задачу', accent: '#2dd4bf', side: 'left' },
    { startP: 0.62, endP: 0.88, kicker: 'ОПОРА 2 · СОПРОЦЕССОР', value: '0 токенов', label: 'RAM + CPU + GPU и 59 защитных барьеров', accent: '#f59e0b', side: 'left' },
  ],
  s04: [
    { startP: 0.24, endP: 0.50, kicker: 'STICKY HUD', value: 'RAM · GPU · CPU', label: 'Мгновенное состояние железа сверху', accent: '#14b8a6', side: 'left' },
    { startP: 0.64, endP: 0.90, kicker: 'МОНИТОРИНГ ЧАТОВ', value: '0 зависаний', label: 'Живой прогресс всех субагентов', accent: '#38bdf8', side: 'left' },
  ],
  s05: [
    { startP: 0.34, endP: 0.62, kicker: 'ЕДИНЫЙ ПРОФИЛЬ', value: '1 клик', label: 'Эконом · Баланс · Турбо без лишних галочек', accent: '#f59e0b', side: 'left' },
  ],
  s06: [
    { startP: 0.22, endP: 0.56, kicker: 'ДВУЯЗЫЧНОСТЬ', value: 'RU ⇄ EN', label: 'Весь интерфейс и правила на лету без рестарта', accent: '#2dd4bf', side: 'left' },
    { startP: 0.68, endP: 0.94, kicker: 'АДАПТИВНЫЙ МАСШТАБ', value: '115%', label: 'От компактного ноутбука до 4K монитора', accent: '#38bdf8', side: 'left' },
  ],
  s07: [
    { startP: 0.32, endP: 0.60, kicker: 'GHOST TEXT ИЗ RAM', value: '<5 мс', label: 'Подсказка прямо в поле ввода до отправки в облако', accent: '#2dd4bf', side: 'left' },
    { startP: 0.68, endP: 0.92, kicker: 'GRILL-ME РЕЖИМ', value: '0 догадок', label: 'Агент заранее уточняет развилки архитектуры', accent: '#f59e0b', side: 'left' },
  ],
  s08: [
    { startP: 0.42, endP: 0.72, kicker: 'ORCHESTRATOR (NEON)', value: '−24% квоты', label: 'План на Neon + точечные правки в Hydrogen', accent: '#2dd4bf', side: 'left' },
  ],
  s09: [
    { startP: 0.26, endP: 0.58, kicker: 'QUOTAPACER V2', value: '5ч окно', label: 'Автоматическая страховка лимита подписки', accent: '#14b8a6', side: 'left' },
  ],
  s10: [
    { startP: 0.52, endP: 0.88, kicker: 'ГЛАВНЫЙ ХАБ VITE', value: '66 связей', label: 'packages/vite/src/node/config.ts — узел повышенного риска', accent: '#2dd4bf', side: 'right' },
  ],
  s11: [
    { startP: 0.24, endP: 0.56, kicker: 'ВОЛНА BLAST & DIFF', value: '1–3 хопа', label: 'Видно все затронутые модули до первой правки', accent: '#f59e0b', side: 'right' },
    { startP: 0.64, endP: 0.94, kicker: 'КОРЗИНА КОНТЕКСТА', value: '−35% шума', label: 'Готовый @file-пакет с точным весом токенов', accent: '#14b8a6', side: 'right' },
  ],
  s12: [
    { startP: 0.18, endP: 0.52, kicker: 'АЛГОРИТМ TARJAN SCC', value: '23 цикла', label: 'Реальные петли импортов внутри Vite из памяти', accent: '#ef4444', side: 'right' },
    { startP: 0.60, endP: 0.90, kicker: 'HOTSPOTS + ПУТЬ A→B', value: 'Git-риск', label: 'Кратчайшая цепочка между любыми модулями', accent: '#2dd4bf', side: 'right' },
  ],
  s13: [
    { startP: 0.54, endP: 0.92, kicker: 'WEBGL2 УСКОРЕНИЕ', value: '1 500 узлов', label: '2 059 связей крутятся на стабильных 60 FPS', accent: '#38bdf8', side: 'right' },
  ],
  s14: [
    { startP: 0.34, endP: 0.72, kicker: 'IN-RAM MCP SLICE', value: '1.0 мс', label: 'Точный AST-срез функции без лишних тысяч строк', accent: '#14b8a6', side: 'left' },
  ],
  s15: [
    { startP: 0.26, endP: 0.58, kicker: 'CPU CROSS-RERANKER', value: '<15 мс', label: 'Индекс триграмм + сжатие логов · 0 VRAM', accent: '#f59e0b', side: 'left' },
  ],
  s16: [
    { startP: 0.30, endP: 0.68, kicker: 'ЛОКАЛЬНАЯ OLLAMA GPU', value: '0 тк облака', label: 'Русский RAG-поиск по смыслу и дистилляция логов', accent: '#14b8a6', side: 'left' },
  ],
  s17: [
    { startP: 0.28, endP: 0.66, kicker: 'GUARD DOCK · 5 КОНТУРОВ', value: '0 утечек', label: 'AgentShield + Доктор среды + локальный аудит', accent: '#10b981', side: 'left' },
  ],
  s18: [
    { startP: 0.22, endP: 0.54, kicker: 'TIME-MACHINE ОПТИКА', value: '1 сек откат', label: 'Снимки каждого хода и Shadow Git-песочницы', accent: '#10b981', side: 'left' },
    { startP: 0.62, endP: 0.92, kicker: 'SQLITE + РЕЕСТР ГРАБЕЛЬ', value: '3 слоя памяти', label: 'Агент запоминает уроки и не повторяет сбои', accent: '#2dd4bf', side: 'left' },
  ],
  s19: [
    { startP: 0.28, endP: 0.68, kicker: 'СИСТЕМА ЗАЩИТЫ ЯДРА', value: '59 барьеров', label: '+ 15 встроенных инженерных скиллов', accent: '#10b981', side: 'left' },
  ],
  s20: [
    { startP: 0.44, endP: 0.78, kicker: 'ДЛЯ БОЛЬШИХ КОДОВЫХ БАЗ', value: '3k–25k узлов', label: 'Экономия квоты в 1.5–2× на монорепозиториях', accent: '#2dd4bf', side: 'right' },
  ],
  s21: [
    { startP: 0.28, endP: 0.68, kicker: 'ЧИСТЫЙ NODE.JS >= 22 ESM', value: '0 npm deps', label: '100% локально на 127.0.0.1 · 82 тестовых набора', accent: '#38bdf8', side: 'right' },
  ],
  s22: [
    { startP: 0.40, endP: 0.80, kicker: 'ЭКОНОМИЯ НА VITE', value: '−24..35%', label: 'Меньше облачных токенов без потери качества', accent: '#14b8a6', side: 'left' },
  ],
  s23: [
    { startP: 0.26, endP: 0.64, kicker: 'УСТАНОВКА БЕЗ БОЛИ', value: '30 секунд', label: 'Setup.exe или git clone && node install.js', accent: '#2dd4bf', side: 'left' },
  ],
  s24: [
    { startP: 0.20, endP: 0.58, kicker: 'THE TUNNEL v4.11.3', value: 'Open Source', label: 'Открой свой большой проект и проверь на первой задаче', accent: '#2dd4bf', side: 'right' },
  ],
};

function enrichSceneSpec(sc) {
  const leadSec = sc.leadSec != null ? Math.min(sc.leadSec, 0.08) : 0.08;
  const tailSec = sc.id === 's24' ? 1.45 : (sc.tailSec >= 0.7 ? 0.30 : Math.min(sc.tailSec ?? 0.16, 0.16));
  const rawKfs = Array.isArray(sc.cameraKeyframes) ? sc.cameraKeyframes : [];
  let enrichedKfs = rawKfs;

  // Automatically densify legacy 3-4 keyframe trajectories into >= 6 crisp 2-3s beats without disturbing custom scenes (s01, s02)
  if (rawKfs.length < 6) {
    const out = [];
    for (let i = 0; i < rawKfs.length; i++) {
      const k0 = rawKfs[i];
      out.push(k0);
      if (i < rawKfs.length - 1) {
        const k1 = rawKfs[i + 1];
        const gap = k1.atP - k0.atP;
        if (gap >= 0.24) {
          const midP = Number(((k0.atP + k1.atP) * 0.5).toFixed(2));
          const isMap = sc.stageMode === 'project_map';
          const driftX = (k0.x ?? 960) + (i % 2 === 0 ? -90 : 90);
          out.push({
            atP: midP,
            zoom: Number(Math.min(1.92, Math.max(1.14, (k0.zoom || 1) + 0.16)).toFixed(2)),
            targetRect: k1.targetRect || k0.targetRect,
            stagePoint: k1.stagePoint || k0.stagePoint || (isMap ? { x: 820, y: 520 } : { x: driftX, y: 500 }),
            anchorX: k1.anchorX ?? k0.anchorX ?? 960,
            anchorY: k1.anchorY ?? k0.anchorY ?? 520,
            tiltX: i % 2 === 0 ? 1.8 : -1.5,
            tiltY: i % 2 === 0 ? -2.6 : 2.6,
          });
        }
      }
    }
    // Guarantee at least 6 keyframes
    const extraAnchors = [0.16, 0.32, 0.50, 0.68, 0.84, 1.0];
    while (out.length < 6) {
      const pCand = extraAnchors[out.length % extraAnchors.length];
      if (!out.some((k) => Math.abs(k.atP - pCand) < 0.08)) {
        out.push({
          atP: pCand,
          zoom: out.length % 2 === 0 ? 1.48 : 1.24,
          x: out.length % 2 === 0 ? 1240 : 620,
          y: 520,
          anchorX: 960,
          anchorY: 540,
          tiltX: out.length % 2 === 0 ? 2.0 : -1.4,
          tiltY: out.length % 2 === 0 ? -3.0 : 3.0,
        });
      } else {
        out.push({ atP: 0.92, zoom: 1.18, x: 960, y: 540, anchorX: 960, anchorY: 540, tiltX: 0, tiltY: 0 });
      }
    }
    out.sort((a, b) => a.atP - b.atP);
    enrichedKfs = out;
  }

  const spotlights = Array.isArray(sc.spotlights) ? sc.spotlights : (SCENE_SPOTLIGHTS_PRESETS[sc.id] || []);
  let viewSwitches = Array.isArray(sc.viewSwitches) ? sc.viewSwitches : [];
  if (viewSwitches.length === 0 && sc.id === 's07') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'ide_cockpit', frameKey: sc.initialFrameKey, editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'Smart Composer 2.0', cut: false },
      { atP: 0.22, stageMode: 'hero_cockpit', frameKey: 'cockpit_composer_ghost', liveClipKey: 'clip_composer_typing', clipStartSec: 0, cut: true },
      { atP: 0.78, stageMode: 'ide_cockpit', frameKey: 'cockpit_composer_grill', editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'Grill-Me Ready', cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's10') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'project_map', frameKey: 'map_folders', cut: false },
      { atP: 0.34, stageMode: 'project_map', frameKey: 'map_files_hub_tooltip', liveClipKey: 'clip_map_orbit_blast', clipStartSec: 0, cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's11') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'project_map', frameKey: 'map_files_hub_tooltip', liveClipKey: 'clip_map_orbit_blast', clipStartSec: 3.0, cut: false },
      { atP: 0.68, stageMode: 'project_map', frameKey: 'map_blast_cart', cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's12') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'project_map', frameKey: 'map_lens_cycles', liveClipKey: 'clip_map_cycles_hotspots', clipStartSec: 0, cut: false },
      { atP: 0.74, stageMode: 'project_map', frameKey: 'map_lens_path', cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's13') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'project_map', frameKey: 'map_symbols_ast', liveClipKey: 'clip_map_mega_webgl', clipStartSec: 0, cut: false },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's14') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'ide_cockpit', frameKey: sc.initialFrameKey, editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'In-RAM MCP · 1.0 мс', cut: false },
      { atP: 0.34, stageMode: 'ast_slice_viz', frameKey: sc.initialFrameKey, cut: true },
      { atP: 0.74, stageMode: 'hero_cockpit', frameKey: sc.initialFrameKey, cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's15') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'ide_cockpit', frameKey: sc.initialFrameKey, editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'CPU Pool · 28 потоков', cut: false },
      { atP: 0.42, stageMode: 'iso_hw_stack', frameKey: 'cockpit_hw_engines', cut: true },
      { atP: 0.76, stageMode: 'hero_cockpit', frameKey: 'cockpit_hw_engines', cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's16') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'hero_cockpit', frameKey: sc.initialFrameKey, cut: false },
      { atP: 0.36, stageMode: 'iso_hw_stack', frameKey: sc.initialFrameKey, cut: true },
      { atP: 0.74, stageMode: 'ide_cockpit', frameKey: sc.initialFrameKey, editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'GPU Ollama · 0 токенов', cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's18') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'ide_cockpit', frameKey: sc.initialFrameKey, editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'Shadow Checkpoints', cut: false },
      { atP: 0.26, stageMode: 'timemachine_rewind', frameKey: 'cockpit_tab_bugs', cut: true },
      { atP: 0.66, stageMode: 'hero_cockpit', frameKey: 'cockpit_tab_memory', cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.stageMode === 'ide_cockpit') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'ide_cockpit', frameKey: sc.initialFrameKey, editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'AST Slice · 1.0 мс', cut: false },
      { atP: 0.32, stageMode: 'hero_cockpit', frameKey: sc.initialFrameKey, cut: true },
      { atP: 0.78, stageMode: 'ide_cockpit', frameKey: sc.initialFrameKey, editorFile: sc.editorFile, laserMode: 'teal', laserLabel: 'In-RAM Active', cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.stageMode === 'outro_finale') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'outro_finale', frameKey: 'map_mega_1500', liveClipKey: 'clip_map_mega_webgl', clipStartSec: 1.5, cut: false },
      { atP: 0.42, stageMode: 'project_map', frameKey: 'map_mega_1500', liveClipKey: 'clip_map_mega_webgl', clipStartSec: 2.5, cut: true },
      { atP: 0.68, stageMode: 'outro_finale', frameKey: 'cockpit_vite_ws', liveClipKey: 'clip_map_mega_webgl', clipStartSec: 4.0, cut: true },
    ];
  } else if (viewSwitches.length === 0 && sc.id === 's22') {
    viewSwitches = [
      { atP: 0.00, stageMode: 'before_after', frameKey: 'map_blast_cart', cut: false },
      { atP: 0.62, stageMode: 'project_map', frameKey: 'map_blast_cart', liveClipKey: 'clip_map_orbit_blast', clipStartSec: 3.5, cut: true },
      { atP: 0.84, stageMode: 'before_after', frameKey: 'cockpit_vite_ws', cut: true },
    ];
  }

  return {
    ...sc,
    leadSec,
    tailSec,
    cameraKeyframes: enrichedKfs,
    spotlights,
    viewSwitches,
    callouts: [],
  };
}

for (let i = 0; i < SCENES_SPEC.length; i++) {
  SCENES_SPEC[i] = enrichSceneSpec(SCENES_SPEC[i]);
}

export function countSpokenWords(text = '') {
  return String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[—–.,!?;:«»"()[\]]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

export function formatReadableSubtitleText(ttsText = '', displayReplacements = []) {
  let out = String(ttsText || '')
    .replace(/<\|[^|>]+\|>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sorted = [...(displayReplacements || [])].sort((a, b) => String(b?.[0] || '').length - String(a?.[0] || '').length);
  for (const [fromStr, toStr] of sorted) {
    if (!fromStr) continue;
    const escaped = String(fromStr).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu'), () => String(toStr));
  }
  return out;
}

export function buildScriptMarkdown() {
  const totalWords = SCENES_SPEC.reduce((acc, s) => acc + countSpokenWords(s.ttsText), 0);
  const lines = [
    `# Сценарий и покадровая раскадровка 8-минутного видео «The Tunnel v${SHOWCASE_META.version}»`,
    '',
    `> Формат: **1920×1080 (16:9, 30 fps)** · Живой репозиторий: **\`${SHOWCASE_META.repoPath}\`** (\`${SHOWCASE_META.repoTotalFiles}\` файлов на диске, \`${SHOWCASE_META.repoCachedFiles}\` исходников в RAM за \`${(SHOWCASE_META.warmMs / 1000).toFixed(1)} с\`) · Озвучка: **RU от 1-го лица (\`atempo = 1.000\`)** · Суммарно **${totalWords} слов** (~7:50–8:20).`,
    '',
  ];
  for (let ci = 0; ci < CHAPTERS_SPEC.length; ci++) {
    const ch = CHAPTERS_SPEC[ci];
    lines.push('---', '', `## Глава ${ch.num} — ${ch.title}`, '');
    for (const sc of SCENES_SPEC.filter((s) => s.chapterIndex === ci)) {
      lines.push(`### \`${sc.id}\` · ${sc.title} (\`${sc.stageMode}\`)`);
      lines.push(`- **Дикторский текст (голос):** «${formatReadableSubtitleText(sc.ttsText, sc.displayReplacements)}»`);
      const clicks = (sc.cursorScript || [])
        .map((c) => `${c.click ? 'Клик' : 'Наведение'}: ${c.badge || c.targetRect || 'область'}${c.nextStateKey ? ` -> \`${c.nextStateKey}\`` : ''}`)
        .join(' → ');
      lines.push(`- **Мышка и взаимодействие:** ${clicks || 'плавное сопровождение'}`);
      const cams = (sc.cameraKeyframes || [])
        .map((k) => `${(k.zoom || 1).toFixed(2)}x${k.targetRect ? ` -> \`${k.targetRect}\`` : ''}`)
        .join(' | ');
      lines.push(`- **Камера:** ${cams}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}
