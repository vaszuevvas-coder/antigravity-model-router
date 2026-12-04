    // =========================================================================
    // 09. APPEARANCE & FULL COLOR PALETTE CUSTOMIZER (Dark / Light Separate)
    // =========================================================================
    const PANEL_CUSTOM_COLORS_STORAGE_KEY = 'tunnel.panelCustomColors';
    const PANEL_COLOR_KEYS = [
      'bgCanvas',
      'shellBg',
      'cardBg',
      'textMain',
      'textSub',
      'borderColor',
      'accent',
      'activeBg',
      'statusOk',
      'statusWarn',
      'statusErr',
      'statusInfo',
    ];
    const PANEL_HEX6_RE = /^#[0-9a-f]{6}$/i;

    const PANEL_DEFAULT_PALETTES = {
      dark: {
        bgCanvas: '#0a0b0d',
        shellBg: '#0f1014',
        cardBg: '#121316',
        textMain: '#f3f4f6',
        textSub: '#b4bcc8',
        borderColor: '#2c303a',
        accent: '#2dd4bf',
        activeBg: '#272a33',
        statusOk: '#38b2ac',
        statusWarn: '#d48c57',
        statusErr: '#f04848',
        statusInfo: '#5ea2ff',
      },
      light: {
        bgCanvas: '#e4e4e7',
        shellBg: '#f4f4f5',
        cardBg: '#ffffff',
        textMain: '#09090b',
        textSub: '#3f3f46',
        borderColor: '#c4c4cc',
        accent: '#0d7368',
        activeBg: '#18181b',
        statusOk: '#0d7368',
        statusWarn: '#b45309',
        statusErr: '#dc2626',
        statusInfo: '#0284c7',
      },
    };

    const PANEL_COLOR_PRESETS = {
      dark: [
        {
          id: 'default',
          ru: 'Swiss Teal',
          en: 'Swiss Teal',
          dots: ['#0a0b0d', '#121316', '#2dd4bf'],
          colors: {},
        },
        {
          id: 'cobalt',
          ru: 'Кобальт',
          en: 'Cobalt',
          dots: ['#090d16', '#131a29', '#3b82f6'],
          colors: {
            bgCanvas: '#090d16',
            shellBg: '#0e1422',
            cardBg: '#131a29',
            borderColor: '#293752',
            accent: '#3b82f6',
            activeBg: '#1d4ed8',
            statusOk: '#10b981',
            statusInfo: '#38bdf8',
          },
        },
        {
          id: 'emerald',
          ru: 'Изумруд',
          en: 'Emerald',
          dots: ['#070e0c', '#101b17', '#10b981'],
          colors: {
            bgCanvas: '#070e0c',
            shellBg: '#0c1512',
            cardBg: '#101b17',
            borderColor: '#223a31',
            accent: '#10b981',
            activeBg: '#065f46',
            statusOk: '#34d399',
            statusInfo: '#38bdf8',
          },
        },
        {
          id: 'amber',
          ru: 'Янтарь',
          en: 'Amber',
          dots: ['#0e0c0a', '#181411', '#f59e0b'],
          colors: {
            bgCanvas: '#0e0c0a',
            shellBg: '#13100d',
            cardBg: '#181411',
            textMain: '#fafaf9',
            textSub: '#b8b0a8',
            borderColor: '#3a3128',
            accent: '#f59e0b',
            activeBg: '#92400e',
            statusOk: '#22c55e',
            statusWarn: '#fbbf24',
          },
        },
        {
          id: 'violet',
          ru: 'Аметист',
          en: 'Amethyst',
          dots: ['#0b0a11', '#14121f', '#a78bfa'],
          colors: {
            bgCanvas: '#0b0a11',
            shellBg: '#100e19',
            cardBg: '#14121f',
            borderColor: '#312c47',
            accent: '#a78bfa',
            activeBg: '#5b21b6',
            statusOk: '#34d399',
            statusInfo: '#60a5fa',
          },
        },
        {
          id: 'oled',
          ru: 'OLED Ночь',
          en: 'OLED Black',
          dots: ['#000000', '#0c0e12', '#22d3ee'],
          colors: {
            bgCanvas: '#000000',
            shellBg: '#06070a',
            cardBg: '#0c0e12',
            borderColor: '#232732',
            accent: '#22d3ee',
            activeBg: '#164e63',
            statusOk: '#2dd4bf',
            statusInfo: '#38bdf8',
          },
        },
      ],
      light: [
        {
          id: 'default',
          ru: 'Swiss Light',
          en: 'Swiss Light',
          dots: ['#e4e4e7', '#ffffff', '#0d7368'],
          colors: {},
        },
        {
          id: 'scandi_blue',
          ru: 'Сканди Синий',
          en: 'Nordic Blue',
          dots: ['#e5ecf4', '#ffffff', '#2563eb'],
          colors: {
            bgCanvas: '#e5ecf4',
            shellBg: '#f3f7fb',
            textMain: '#0f172a',
            textSub: '#475569',
            borderColor: '#cbd5e1',
            accent: '#2563eb',
            activeBg: '#1d4ed8',
            statusOk: '#059669',
          },
        },
        {
          id: 'sage',
          ru: 'Шалфей',
          en: 'Sage',
          dots: ['#e4ece7', '#fbfdfb', '#047857'],
          colors: {
            bgCanvas: '#e4ece7',
            shellBg: '#f1f6f3',
            cardBg: '#fbfdfb',
            textMain: '#111c17',
            textSub: '#3f5349',
            borderColor: '#c2d3c9',
            accent: '#047857',
            activeBg: '#065f46',
            statusOk: '#059669',
          },
        },
        {
          id: 'warm_paper',
          ru: 'Тёплая бумага',
          en: 'Warm Paper',
          dots: ['#eae3d6', '#fffdf8', '#b45309'],
          colors: {
            bgCanvas: '#eae3d6',
            shellBg: '#f5f0e6',
            cardBg: '#fffdf8',
            textMain: '#1c1917',
            textSub: '#57534e',
            borderColor: '#d4cab9',
            accent: '#b45309',
            activeBg: '#292524',
            statusOk: '#0f766e',
            statusWarn: '#c2410c',
          },
        },
        {
          id: 'lavender',
          ru: 'Лаванда',
          en: 'Lavender',
          dots: ['#eae6f4', '#ffffff', '#6d28d9'],
          colors: {
            bgCanvas: '#eae6f4',
            shellBg: '#f5f2fb',
            textMain: '#171126',
            textSub: '#4c4363',
            borderColor: '#cfc8e2',
            accent: '#6d28d9',
            activeBg: '#5b21b6',
            statusInfo: '#2563eb',
          },
        },
        {
          id: 'graphite',
          ru: 'Графит',
          en: 'Graphite',
          dots: ['#dadbdf', '#f8f9fb', '#18181b'],
          colors: {
            bgCanvas: '#dadbdf',
            shellBg: '#eceef1',
            cardBg: '#f8f9fb',
            textMain: '#111318',
            textSub: '#454a54',
            borderColor: '#b9bec8',
            accent: '#18181b',
            statusOk: '#047857',
          },
        },
      ],
    };

    let _activeCustomColors = {};
    let _appliedCustomVarNames = [];
    let _colorSaveTimer = 0;
    let _colorSaveInFlight = 0;
    let _colorSaveSeq = 0;
    let _panelThemeSaveSeq = 0;
    let _colorRedrawRaf = 0;

    function isPanelCustomColorsSavePending() {
      return Boolean(_colorSaveTimer || _colorSaveInFlight > 0);
    }

    function panelColorHexToRgb(hex) {
      if (typeof hex !== 'string' || !PANEL_HEX6_RE.test(hex.trim())) return null;
      const h = hex.trim().slice(1);
      return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
      ];
    }

    function panelColorRgbToHex(r, g, b) {
      const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
      return '#' + [clamp(r), clamp(g), clamp(b)].map((c) => c.toString(16).padStart(2, '0')).join('');
    }

    function panelColorMixHex(hexA, hexB, weightA) {
      const a = panelColorHexToRgb(hexA);
      const b = panelColorHexToRgb(hexB);
      if (!a || !b) return hexA || hexB || '#000000';
      const w = Math.max(0, Math.min(1, Number(weightA)));
      return panelColorRgbToHex(
        a[0] * w + b[0] * (1 - w),
        a[1] * w + b[1] * (1 - w),
        a[2] * w + b[2] * (1 - w)
      );
    }

    function panelColorRgba(hex, alpha) {
      const rgb = panelColorHexToRgb(hex);
      if (!rgb) return '';
      return 'rgba(' + rgb[0] + ', ' + rgb[1] + ', ' + rgb[2] + ', ' + alpha + ')';
    }

    function panelColorRelLuminance(hex) {
      const rgb = panelColorHexToRgb(hex);
      if (!rgb) return 0;
      const lin = rgb.map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    }

    function panelColorContrastRatio(hexA, hexB) {
      const l1 = panelColorRelLuminance(hexA);
      const l2 = panelColorRelLuminance(hexB);
      const hi = Math.max(l1, l2);
      const lo = Math.min(l1, l2);
      return (hi + 0.05) / (lo + 0.05);
    }

    function panelColorPickReadableInk(bgHex) {
      const cDark = panelColorContrastRatio(bgHex, '#09090b');
      const cLight = panelColorContrastRatio(bgHex, '#ffffff');
      return cDark >= cLight ? '#09090b' : '#ffffff';
    }

    function sanitizeClientCustomColors(raw) {
      const out = {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
      for (const mode of ['dark', 'light']) {
        const bucket = raw[mode];
        if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
        const defaults = PANEL_DEFAULT_PALETTES[mode] || {};
        const clean = {};
        let count = 0;
        for (let i = 0; i < PANEL_COLOR_KEYS.length; i++) {
          const k = PANEL_COLOR_KEYS[i];
          const val = typeof bucket[k] === 'string' ? bucket[k].trim() : '';
          if (PANEL_HEX6_RE.test(val)) {
            const lower = val.toLowerCase();
            if (typeof defaults[k] === 'string' && lower === defaults[k].toLowerCase()) {
              continue;
            }
            clean[k] = lower;
            count += 1;
          }
        }
        if (count > 0) out[mode] = clean;
      }
      return out;
    }

    function getActiveColorThemeMode(rawTheme) {
      const t = rawTheme || (typeof _activePanelTheme === 'string' ? _activePanelTheme : 'glass_teal');
      return t === 'swiss_mono_light' ? 'light' : 'dark';
    }

    function buildPanelColorCssVars(overrides, isLight) {
      if (!overrides || typeof overrides !== 'object') return {};
      const keys = Object.keys(overrides);
      if (keys.length === 0) return {};
      const vars = {};
      const mode = isLight ? 'light' : 'dark';
      const def = PANEL_DEFAULT_PALETTES[mode];
      const effCard = overrides.cardBg || def.cardBg;

      if (overrides.bgCanvas) {
        const c = overrides.bgCanvas;
        const rgb = panelColorHexToRgb(c);
        vars['--bg-canvas'] = c;
        vars['--glass-inset'] = isLight ? panelColorMixHex(c, '#000000', 0.96) : panelColorMixHex(c, '#000000', 0.82);
        vars['--glass-pill-track'] = isLight ? c : panelColorMixHex(c, '#ffffff', 0.96);
        vars['--c-surface-deep'] = c;
        if (rgb) vars['--bg-canvas-rgb'] = rgb.join(', ');
      }

      if (overrides.shellBg) {
        const c = overrides.shellBg;
        const rgb = panelColorHexToRgb(c);
        vars['--shell-bg'] = c;
        vars['--c-surface-alt'] = c;
        vars['--c-surface-slate'] = panelColorMixHex(c, isLight ? '#000000' : '#ffffff', 0.96);
        if (rgb) vars['--shell-bg-rgb'] = rgb.join(', ');
      }

      if (overrides.cardBg) {
        const c = overrides.cardBg;
        const rgb = panelColorHexToRgb(c);
        vars['--glass-card'] = c;
        vars['--glass-card-active'] = panelColorMixHex(c, isLight ? '#000000' : '#ffffff', 0.94);
        vars['--bento-tile-bg'] = c;
        vars['--c-surface-elev'] = c;
        vars['--c-surface-card'] = panelColorMixHex(c, isLight ? '#000000' : '#ffffff', 0.95);
        vars['--c-surface-dim'] = panelColorMixHex(c, isLight ? '#000000' : '#ffffff', 0.92);
        if (rgb) vars['--card-bg-rgb'] = rgb.join(', ');
      }

      if (overrides.textMain) {
        const c = overrides.textMain;
        const rgb = panelColorHexToRgb(c);
        vars['--text-main'] = c;
        vars['--text-primary'] = c;
        vars['--ui-subhead'] = c;
        vars['--accent-primary'] = c;
        vars['--c-offwhite'] = c;
        if (rgb) vars['--text-rgb'] = rgb.join(', ');
      }

      if (overrides.textSub) {
        const c = overrides.textSub;
        vars['--text-sub'] = c;
        vars['--text-secondary'] = c;
        vars['--text-muted'] = panelColorMixHex(c, effCard, 0.82);
        vars['--c-slate'] = c;
        vars['--c-slate-mid'] = panelColorMixHex(c, effCard, 0.78);
      }

      if (overrides.borderColor) {
        const c = overrides.borderColor;
        const rgb = panelColorHexToRgb(c);
        if (rgb) {
          vars['--border-rgb'] = rgb.join(', ');
          vars['--border-subtle'] = panelColorRgba(c, isLight ? 0.55 : 0.45);
          vars['--border-strong'] = panelColorRgba(c, isLight ? 0.85 : 0.78);
          vars['--border-hairline'] = panelColorRgba(c, isLight ? 0.34 : 0.28);
          vars['--bento-tile-border'] = panelColorRgba(c, isLight ? 0.48 : 0.42);
          vars['--glass-hover'] = panelColorRgba(c, isLight ? 0.14 : 0.16);
        }
      }

      if (overrides.accent) {
        const c = overrides.accent;
        const rgb = panelColorHexToRgb(c);
        const soft = isLight ? c : panelColorMixHex(c, '#ffffff', 0.52);
        const muted = panelColorMixHex(c, effCard, isLight ? 0.88 : 0.78);
        vars['--accent-cyan'] = c;
        vars['--accent-blue'] = muted;
        vars['--accent-green'] = muted;
        vars['--progress-ok'] = c;
        vars['--swiss-teal-bright'] = c;
        vars['--swiss-teal-soft'] = soft;
        vars['--ui-switch-bg'] = isLight ? c : panelColorRgba(c, 0.30);
        vars['--ui-switch-border'] = isLight ? panelColorMixHex(c, '#000000', 0.88) : panelColorRgba(c, 0.75);
        vars['--ui-switch-knob'] = isLight ? panelColorPickReadableInk(c) : '#f8fafc';
        vars['--pg-accent'] = c;
        vars['--pg-accent-ink'] = panelColorPickReadableInk(c);
        vars['--pg-accent-soft'] = panelColorRgba(c, isLight ? 0.12 : 0.16);
        vars['--pg-accent-border'] = panelColorRgba(c, isLight ? 0.42 : 0.48);
        if (rgb) {
          vars['--accent-rgb'] = rgb.join(', ');
          vars['--pg-accent-rgb'] = rgb.join(', ');
        }
      }

      if (overrides.activeBg) {
        const c = overrides.activeBg;
        const ink = panelColorPickReadableInk(c);
        const activeBorder = panelColorMixHex(c, isLight ? '#000000' : '#ffffff', 0.76);
        vars['--ui-active-bg'] = c;
        vars['--ui-active-border'] = activeBorder;
        vars['--ui-active-ink'] = ink;
        vars['--glass-pill-active'] = c;
        vars['--rail-pill-bg'] = c;
        vars['--rail-pill-border'] = activeBorder;
        vars['--active-surface-tint'] = panelColorRgba(c, isLight ? 0.12 : 0.24);
      }

      if (overrides.statusOk) {
        const c = overrides.statusOk;
        const rgb = panelColorHexToRgb(c);
        const soft = isLight ? panelColorMixHex(c, '#000000', 0.88) : panelColorMixHex(c, '#ffffff', 0.56);
        const deep = panelColorMixHex(c, '#000000', 0.72);
        vars['--status-ok'] = c;
        vars['--c-emerald'] = c;
        vars['--c-emerald-bright'] = c;
        vars['--c-emerald-ios'] = c;
        vars['--c-emerald-glow'] = c;
        vars['--c-emerald-rich'] = c;
        vars['--c-emerald-mint'] = soft;
        vars['--c-emerald-soft'] = soft;
        vars['--c-emerald-pale'] = soft;
        vars['--c-emerald-light'] = soft;
        vars['--c-emerald-deep'] = deep;
        vars['--c-emerald-forest'] = deep;
        vars['--c-teal'] = c;
        vars['--c-teal-soft'] = soft;
        if (rgb) {
          vars['--ok-rgb'] = rgb.join(', ');
          vars['--ok-tint-rgb'] = rgb.join(', ');
        }
      }

      if (overrides.statusWarn) {
        const c = overrides.statusWarn;
        const rgb = panelColorHexToRgb(c);
        const soft = isLight ? panelColorMixHex(c, '#000000', 0.86) : panelColorMixHex(c, '#ffffff', 0.60);
        const deep = panelColorMixHex(c, '#000000', 0.72);
        vars['--status-warn'] = c;
        vars['--swiss-sand-soft'] = soft;
        vars['--c-amber'] = c;
        vars['--c-amber-soft'] = soft;
        vars['--c-amber-pale'] = soft;
        vars['--c-amber-cream'] = soft;
        vars['--c-amber-warm'] = c;
        vars['--c-amber-terra'] = c;
        vars['--c-amber-ochre'] = deep;
        vars['--c-amber-dark'] = deep;
        vars['--c-amber-deep'] = deep;
        vars['--c-amber-rust'] = deep;
        vars['--c-gold'] = c;
        vars['--c-gold-soft'] = soft;
        vars['--c-orange'] = c;
        vars['--c-sand'] = soft;
        if (rgb) {
          vars['--warn-rgb'] = rgb.join(', ');
          vars['--warn-tint-rgb'] = rgb.join(', ');
        }
      }

      if (overrides.statusErr) {
        const c = overrides.statusErr;
        const rgb = panelColorHexToRgb(c);
        const soft = isLight ? panelColorMixHex(c, '#000000', 0.84) : panelColorMixHex(c, '#ffffff', 0.56);
        const pale = isLight ? panelColorMixHex(c, '#000000', 0.74) : panelColorMixHex(c, '#ffffff', 0.36);
        const deep = panelColorMixHex(c, '#000000', 0.65);
        vars['--status-err'] = c;
        vars['--c-crimson'] = c;
        vars['--c-crimson-bright'] = c;
        vars['--c-crimson-400'] = c;
        vars['--c-crimson-soft'] = soft;
        vars['--c-crimson-pale'] = pale;
        vars['--c-crimson-mid'] = deep;
        vars['--c-crimson-dark'] = deep;
        vars['--c-crimson-deep'] = deep;
        vars['--c-rose'] = c;
        vars['--c-rose-soft'] = soft;
        vars['--c-coral'] = c;
        vars['--c-coral-soft'] = soft;
        vars['--c-coral-pale'] = pale;
        vars['--c-brick'] = c;
        if (rgb) vars['--err-rgb'] = rgb.join(', ');
      }

      if (overrides.statusInfo) {
        const c = overrides.statusInfo;
        const rgb = panelColorHexToRgb(c);
        const soft = isLight ? panelColorMixHex(c, '#000000', 0.86) : panelColorMixHex(c, '#ffffff', 0.62);
        vars['--gd-info'] = c;
        vars['--gd-info-deep'] = panelColorMixHex(c, '#000000', 0.74);
        vars['--gd-info-ink'] = panelColorPickReadableInk(c);
        vars['--gd-info-tint'] = panelColorRgba(c, isLight ? 0.14 : 0.16);
        vars['--gd-info-border'] = panelColorRgba(c, isLight ? 0.42 : 0.44);
        if (!overrides.accent) {
          vars['--pg-accent'] = c;
          vars['--pg-accent-ink'] = panelColorPickReadableInk(c);
          vars['--pg-accent-soft'] = panelColorRgba(c, isLight ? 0.12 : 0.16);
          vars['--pg-accent-border'] = panelColorRgba(c, isLight ? 0.42 : 0.48);
          if (rgb) vars['--pg-accent-rgb'] = rgb.join(', ');
        }
        vars['--gpu-chart-accent'] = c;
        vars['--gpu-chart-soft'] = soft;
        vars['--c-sky'] = soft;
        if (rgb) vars['--info-rgb'] = rgb.join(', ');
      }

      return vars;
    }

    function scheduleColorDependentRedraws() {
      if (typeof requestAnimationFrame !== 'function') return;
      if (_colorRedrawRaf) cancelAnimationFrame(_colorRedrawRaf);
      _colorRedrawRaf = requestAnimationFrame(function () {
        _colorRedrawRaf = 0;
        if (typeof _lastRoiTimeline !== 'undefined' && _lastRoiTimeline && typeof renderRoiTimeline === 'function') {
          try { renderRoiTimeline(_lastRoiTimeline, _lastQuotaPacerSnap, true); } catch {}
        }
        if (typeof pgState === 'object' && pgState && pgState.open) {
          try {
            if (typeof pgRenderClusterPills === 'function') pgRenderClusterPills();
            if (typeof pgDrawGraph === 'function') pgDrawGraph();
          } catch {}
        }
      });
    }

    function applyPanelCustomColorsDom(rawColors, rawTheme, syncStorage) {
      const clean = sanitizeClientCustomColors(rawColors !== undefined ? rawColors : _activeCustomColors);
      _activeCustomColors = clean;
      const mode = getActiveColorThemeMode(rawTheme);
      const isLight = mode === 'light';
      const bucket = clean[mode] || {};
      const nextVars = buildPanelColorCssVars(bucket, isLight);
      const targets = [document.documentElement, document.body].filter(function (el) {
        return el && el.style && typeof el.style.setProperty === 'function';
      });

      for (let i = 0; i < _appliedCustomVarNames.length; i++) {
        const oldVar = _appliedCustomVarNames[i];
        if (!Object.prototype.hasOwnProperty.call(nextVars, oldVar)) {
          for (let t = 0; t < targets.length; t++) {
            targets[t].style.removeProperty(oldVar);
          }
        }
      }

      const nextNames = Object.keys(nextVars);
      for (let i = 0; i < nextNames.length; i++) {
        const varName = nextNames[i];
        const varVal = nextVars[varName];
        for (let t = 0; t < targets.length; t++) {
          targets[t].style.setProperty(varName, varVal);
        }
      }
      _appliedCustomVarNames = nextNames;

      if (document.body) {
        if (nextNames.length > 0 && typeof document.body.setAttribute === 'function') {
          document.body.setAttribute('data-custom-colors', 'on');
        } else if (nextNames.length === 0 && typeof document.body.removeAttribute === 'function') {
          document.body.removeAttribute('data-custom-colors');
        }
      }

      if (syncStorage) {
        try {
          if (Object.keys(clean).length > 0) {
            localStorage.setItem(PANEL_CUSTOM_COLORS_STORAGE_KEY, JSON.stringify(clean));
          } else {
            localStorage.removeItem(PANEL_CUSTOM_COLORS_STORAGE_KEY);
          }
        } catch {}
      }

      syncColorPaletteUi(clean, rawTheme);
      scheduleColorDependentRedraws();
      return clean;
    }

    function isPresetMatchingBucket(presetColors, bucket) {
      const pKeys = Object.keys(presetColors || {});
      const bKeys = Object.keys(bucket || {});
      if (pKeys.length !== bKeys.length) return false;
      for (let i = 0; i < pKeys.length; i++) {
        const k = pKeys[i];
        if ((bucket[k] || '').toLowerCase() !== (presetColors[k] || '').toLowerCase()) return false;
      }
      return true;
    }

    function syncColorPaletteUi(colorsObj, rawTheme) {
      const card = document.getElementById('panelAppearanceCard');
      if (!card) return;
      const mode = getActiveColorThemeMode(rawTheme);
      const isLight = mode === 'light';
      const themeId = isLight ? 'swiss_mono_light' : 'glass_teal';
      const clean = colorsObj || _activeCustomColors || {};
      const bucket = clean[mode] || {};
      const defaults = PANEL_DEFAULT_PALETTES[mode];
      const customCount = Object.keys(bucket).length;
      const totalCustomCount = Object.keys(clean.dark || {}).length + Object.keys(clean.light || {}).length;

      card.querySelectorAll('#colorPaletteThemeGroup button[data-color-mode]').forEach(function (btn) {
        const active = btn.getAttribute('data-color-mode') === themeId;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });

      const badge = document.getElementById('colorPaletteModeBadge');
      if (badge) {
        const modeTitle = isLight ? L('Светлая тема', 'Light theme') : L('Тёмная тема', 'Dark theme');
        badge.textContent = customCount > 0
          ? modeTitle + ' · ' + L('изменено: ' + customCount, 'customized: ' + customCount)
          : modeTitle + ' · ' + L('по умолчанию', 'default');
      }

      const resetThemeBtn = document.getElementById('btnResetThemeColors');
      if (resetThemeBtn) resetThemeBtn.disabled = customCount === 0;
      const resetAllBtn = document.getElementById('btnResetAllColors');
      if (resetAllBtn) resetAllBtn.disabled = totalCustomCount === 0;

      const presetsRow = document.getElementById('colorPalettePresetsRow');
      if (presetsRow) {
        const presets = PANEL_COLOR_PRESETS[mode] || [];
        const lang = typeof getUiLanguage === 'function' && getUiLanguage() === 'en' ? 'en' : 'ru';
        const presetSig = mode + ':' + lang + ':' + presets.map(function (p) { return p.id; }).join(',');
        const existingBtns = typeof presetsRow.querySelectorAll === 'function'
          ? presetsRow.querySelectorAll('button[data-action="applyPanelColorPreset"][data-arg]')
          : null;
        if (presetsRow._presetsSig === presetSig && existingBtns && existingBtns.length === presets.length) {
          for (let i = 0; i < existingBtns.length; i++) {
            const btn = existingBtns[i];
            const pid = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-arg') : '';
            const p = presets[i] && presets[i].id === pid
              ? presets[i]
              : presets.find(function (item) { return item.id === pid; });
            const active = p ? isPresetMatchingBucket(p.colors, bucket) : false;
            if (btn.classList && typeof btn.classList.toggle === 'function') {
              btn.classList.toggle('active', active);
            }
            if (typeof btn.setAttribute === 'function') {
              btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            }
            const checkEl = typeof btn.querySelector === 'function'
              ? btn.querySelector('.color-preset-check')
              : null;
            if (active && !checkEl && typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof btn.appendChild === 'function') {
              const span = document.createElement('span');
              span.className = 'color-preset-check';
              span.setAttribute('aria-hidden', 'true');
              span.textContent = '✓';
              btn.appendChild(span);
            } else if (!active && checkEl) {
              if (typeof checkEl.remove === 'function') {
                checkEl.remove();
              } else if (checkEl.parentNode && typeof checkEl.parentNode.removeChild === 'function') {
                checkEl.parentNode.removeChild(checkEl);
              }
            }
          }
        } else {
          let html = '';
          for (let i = 0; i < presets.length; i++) {
            const p = presets[i];
            const active = isPresetMatchingBucket(p.colors, bucket);
            const lbl = lang === 'en' ? p.en : p.ru;
            html +=
              '<button type="button" class="win-btn color-preset-chip' + (active ? ' active' : '') + '"' +
              ' data-action="applyPanelColorPreset" data-arg="' + p.id + '"' +
              ' aria-pressed="' + (active ? 'true' : 'false') + '">' +
              '<span class="color-preset-chip-main">' +
              '<span class="color-preset-dots" aria-hidden="true">' +
              '<i style="background:' + p.dots[0] + '"></i>' +
              '<i style="background:' + p.dots[1] + '"></i>' +
              '<i style="background:' + p.dots[2] + '"></i>' +
              '</span>' +
              '<span class="color-preset-name">' + lbl + '</span>' +
              '</span>' +
              (active ? '<span class="color-preset-check" aria-hidden="true">✓</span>' : '') +
              '</button>';
          }
          presetsRow.innerHTML = html;
          presetsRow._presetsSig = presetSig;
        }
      }

      for (let i = 0; i < PANEL_COLOR_KEYS.length; i++) {
        const k = PANEL_COLOR_KEYS[i];
        const isCustom = Boolean(bucket[k]);
        const effVal = bucket[k] || defaults[k];
        const picker = document.getElementById('clr-' + k);
        if (picker && picker.value.toLowerCase() !== effVal.toLowerCase()) {
          picker.value = effVal;
        }
        const hexInp = document.getElementById('hex-' + k);
        if (hexInp && document.activeElement !== hexInp && hexInp.value.toLowerCase() !== effVal.toLowerCase()) {
          hexInp.value = effVal;
        }
        const row = card.querySelector('.color-token-row[data-color-row="' + k + '"]');
        if (row) row.classList.toggle('is-customized', isCustom);
        const resetOne = card.querySelector('.color-reset-one-btn[data-color-reset="' + k + '"]');
        if (resetOne) resetOne.disabled = !isCustom;
      }

      const effCard = bucket.cardBg || defaults.cardBg;
      const effText = bucket.textMain || defaults.textMain;
      const ratio = panelColorContrastRatio(effText, effCard);
      const rStr = ratio.toFixed(1) + ':1';

      const wcagBadge = document.getElementById('colorPaletteWcagBadge');
      if (wcagBadge) {
        const grade = ratio >= 7 ? 'AAA' : (ratio >= 4.5 ? 'AA' : L('Низкий', 'Low'));
        wcagBadge.textContent = rStr + ' · ' + grade;
        wcagBadge.classList.toggle('is-aaa', ratio >= 7);
        wcagBadge.classList.toggle('is-aa', ratio >= 4.5 && ratio < 7);
        wcagBadge.classList.toggle('is-low', ratio < 4.5);
      }

      const warnEl = document.getElementById('colorPaletteContrastWarn');
      const warnTxt = document.getElementById('colorPaletteContrastText');
      if (warnEl && warnTxt) {
        if (ratio < 4.5) {
          warnEl.hidden = false;
          warnTxt.textContent = L(
            'Низкий контраст текста и карточек (' + rStr + ', норма ≥ 4.5:1)',
            'Low text-to-card contrast (' + rStr + ', WCAG min 4.5:1)'
          );
        } else {
          warnEl.hidden = true;
        }
      }
    }

    function persistPanelCustomColors(nextColors, opts) {
      const clean = sanitizeClientCustomColors(nextColors);
      const immediate = Boolean(opts && opts.immediate);
      const statusMsg = opts && opts.statusMsg ? String(opts.statusMsg) : '';
      const mySeq = ++_colorSaveSeq;
      applyPanelCustomColorsDom(clean, _activePanelTheme, true);

      const commit = function () {
        _colorSaveTimer = 0;
        _colorSaveInFlight += 1;
        Promise.resolve()
          .then(function () {
            return updateState({ panelCustomColors: clean });
          })
          .then(function (ok) {
            _colorSaveInFlight = Math.max(0, _colorSaveInFlight - 1);
            if (ok) {
              if (mySeq === _colorSaveSeq && statusMsg) {
                flashStatus(statusMsg);
              }
            } else if (mySeq === _colorSaveSeq && !isPanelCustomColorsSavePending()) {
              const fallbackColors = currentState && typeof currentState === 'object' ? (currentState.panelCustomColors || {}) : {};
              applyPanelCustomColorsDom(fallbackColors, _activePanelTheme, true);
            }
          })
          .catch(function () {
            _colorSaveInFlight = Math.max(0, _colorSaveInFlight - 1);
            if (mySeq === _colorSaveSeq && !isPanelCustomColorsSavePending()) {
              const fallbackColors = currentState && typeof currentState === 'object' ? (currentState.panelCustomColors || {}) : {};
              applyPanelCustomColorsDom(fallbackColors, _activePanelTheme, true);
            }
          });
      };

      if (_colorSaveTimer) {
        clearTimeout(_colorSaveTimer);
        _colorSaveTimer = 0;
      }
      if (immediate) {
        commit();
      } else {
        _colorSaveTimer = setTimeout(commit, 220);
      }
    }

    function setSinglePanelColor(colorKey, rawHex, immediate) {
      if (PANEL_COLOR_KEYS.indexOf(colorKey) === -1) return;
      const hex = String(rawHex || '').trim().toLowerCase();
      if (!PANEL_HEX6_RE.test(hex)) return;
      const mode = getActiveColorThemeMode(_activePanelTheme);
      const defaults = PANEL_DEFAULT_PALETTES[mode];
      const next = sanitizeClientCustomColors(_activeCustomColors);
      const bucket = Object.assign({}, next[mode] || {});
      if (hex === defaults[colorKey].toLowerCase()) {
        delete bucket[colorKey];
      } else {
        bucket[colorKey] = hex;
      }
      if (Object.keys(bucket).length > 0) next[mode] = bucket;
      else delete next[mode];
      persistPanelCustomColors(next, { immediate: Boolean(immediate) });
    }

    function resetSinglePanelColor(colorKey) {
      if (PANEL_COLOR_KEYS.indexOf(colorKey) === -1) return;
      const mode = getActiveColorThemeMode(_activePanelTheme);
      const next = sanitizeClientCustomColors(_activeCustomColors);
      if (!next[mode] || !next[mode][colorKey]) return;
      const bucket = Object.assign({}, next[mode]);
      delete bucket[colorKey];
      if (Object.keys(bucket).length > 0) next[mode] = bucket;
      else delete next[mode];
      persistPanelCustomColors(next, {
        immediate: true,
        statusMsg: L('Цвет сброшен к стандартному ✓', 'Color reset to default ✓'),
      });
    }

    function applyPanelColorPreset(presetId) {
      const mode = getActiveColorThemeMode(_activePanelTheme);
      const defaults = PANEL_DEFAULT_PALETTES[mode] || {};
      const presets = PANEL_COLOR_PRESETS[mode] || [];
      const found = presets.find(function (p) { return p.id === presetId; });
      if (!found) return;
      const next = sanitizeClientCustomColors(_activeCustomColors);
      const pColors = found.colors || {};
      const bucket = {};
      const keys = Object.keys(pColors);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const val = typeof pColors[k] === 'string' ? pColors[k].trim().toLowerCase() : '';
        if (!PANEL_HEX6_RE.test(val)) continue;
        if (typeof defaults[k] === 'string' && val === defaults[k].toLowerCase()) continue;
        bucket[k] = val;
      }
      if (Object.keys(bucket).length > 0) {
        next[mode] = bucket;
      } else {
        delete next[mode];
      }
      const lbl = typeof getUiLanguage === 'function' && getUiLanguage() === 'en' ? found.en : found.ru;
      persistPanelCustomColors(next, {
        immediate: true,
        statusMsg: L('Палитра: ' + lbl + ' ✓', 'Palette: ' + lbl + ' ✓'),
      });
    }

    function resetPanelColorsTheme() {
      const mode = getActiveColorThemeMode(_activePanelTheme);
      const next = sanitizeClientCustomColors(_activeCustomColors);
      if (!next[mode]) return;
      delete next[mode];
      persistPanelCustomColors(next, {
        immediate: true,
        statusMsg: L('Цвета текущей темы сброшены ✓', 'Current theme colors reset ✓'),
      });
    }

    function resetPanelColorsAll() {
      if (Object.keys(_activeCustomColors || {}).length === 0) return;
      persistPanelCustomColors({}, {
        immediate: true,
        statusMsg: L('Все пользовательские цвета сброшены ✓', 'All custom colors reset ✓'),
      });
    }

    function fixPanelColorContrast() {
      const mode = getActiveColorThemeMode(_activePanelTheme);
      const defaults = PANEL_DEFAULT_PALETTES[mode];
      const next = sanitizeClientCustomColors(_activeCustomColors);
      const bucket = Object.assign({}, next[mode] || {});
      const effCard = bucket.cardBg || defaults.cardBg;
      const bestInk = panelColorPickReadableInk(effCard).toLowerCase();
      const bestSub = bestInk === '#ffffff' ? '#cbd5e1' : '#3f3f46';
      if (bestInk === defaults.textMain.toLowerCase()) {
        delete bucket.textMain;
      } else {
        bucket.textMain = bestInk;
      }
      if (panelColorContrastRatio(bucket.textSub || defaults.textSub, effCard) < 3.5) {
        if (bestSub === defaults.textSub.toLowerCase()) {
          delete bucket.textSub;
        } else {
          bucket.textSub = bestSub;
        }
      }
      if (Object.keys(bucket).length > 0) {
        next[mode] = bucket;
      } else {
        delete next[mode];
      }
      persistPanelCustomColors(next, {
        immediate: true,
        statusMsg: L('Контраст текста выровнен по WCAG ✓', 'Text contrast fixed to WCAG ✓'),
      });
    }

    function setPanelThemeMode(rawTheme) {
      const target = rawTheme === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal';
      const cur = (currentState && currentState.panelTheme) || _activePanelTheme;
      const validCur = typeof normalizeUiTheme === 'function'
        ? normalizeUiTheme(cur)
        : (cur === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal');
      if (validCur === target) return;
      const mySeq = ++_panelThemeSaveSeq;
      applyPanelThemeDom(target, false);
      const rollbackThemeDom = function () {
        if (mySeq !== _panelThemeSaveSeq) return;
        const rawFallback = (currentState && currentState.panelTheme) || validCur;
        const fallbackTheme = typeof normalizeUiTheme === 'function'
          ? normalizeUiTheme(rawFallback)
          : (rawFallback === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal');
        applyPanelThemeDom(fallbackTheme, true);
      };
      let saveReq;
      try {
        saveReq = Promise.resolve(updateState({ panelTheme: target }));
      } catch (err) {
        saveReq = Promise.reject(err);
      }
      void saveReq
        .then(function (ok) {
          if (mySeq !== _panelThemeSaveSeq) return;
          if (ok) {
            applyPanelThemeDom(target, true);
            flashStatus(
              target === 'swiss_mono_light'
                ? L('Тема: Светлая (Монохром) ✓', 'Theme: Light (Mono) ✓')
                : L('Тема: Тёмная ✓', 'Theme: Dark ✓')
            );
          } else {
            rollbackThemeDom();
          }
        })
        .catch(function () {
          rollbackThemeDom();
        });
    }

    // Delegated input & change listeners for native color swatches and HEX text inputs (CSP-clean)
    (function bindPanelColorPaletteInputs() {
      if (typeof document === 'undefined' || !document.addEventListener) return;
      document.addEventListener('input', function (ev) {
        const el = ev.target;
        if (!el || !el.getAttribute) return;
        const cKey = el.getAttribute('data-color-key');
        if (cKey) {
          const hexInp = document.getElementById('hex-' + cKey);
          if (hexInp) hexInp.value = String(el.value || '').toLowerCase();
          setSinglePanelColor(cKey, el.value, false);
          return;
        }
        const hKey = el.getAttribute('data-color-hex');
        if (hKey) {
          let raw = String(el.value || '').trim();
          if (raw && raw[0] !== '#') raw = '#' + raw;
          if (PANEL_HEX6_RE.test(raw)) {
            setSinglePanelColor(hKey, raw, false);
          }
        }
      });
      document.addEventListener('change', function (ev) {
        const el = ev.target;
        if (!el || !el.getAttribute) return;
        const cKey = el.getAttribute('data-color-key');
        if (cKey) {
          setSinglePanelColor(cKey, el.value, true);
          return;
        }
        const hKey = el.getAttribute('data-color-hex');
        if (hKey) {
          let raw = String(el.value || '').trim();
          if (raw && raw[0] !== '#') raw = '#' + raw;
          if (PANEL_HEX6_RE.test(raw)) {
            el.value = raw.toLowerCase();
            setSinglePanelColor(hKey, raw, true);
          } else {
            const mode = getActiveColorThemeMode(_activePanelTheme);
            const defaults = PANEL_DEFAULT_PALETTES[mode] || PANEL_DEFAULT_PALETTES.dark;
            const activeBucket = _activeCustomColors && _activeCustomColors[mode];
            const effHex = (activeBucket && activeBucket[hKey]) || defaults[hKey];
            if (effHex) el.value = effHex;
            syncColorPaletteUi(_activeCustomColors, _activePanelTheme);
          }
        }
      });
    })();

    // Fast-boot restore from localStorage before first /api/state response (zero flash)
    try {
      const savedColorsRaw = localStorage.getItem(PANEL_CUSTOM_COLORS_STORAGE_KEY);
      if (savedColorsRaw) {
        const parsedColors = JSON.parse(savedColorsRaw);
        applyPanelCustomColorsDom(parsedColors, _activePanelTheme, false);
      } else {
        syncColorPaletteUi({}, _activePanelTheme);
      }
    } catch {}
