/**
 * @file i18n.mjs
 * @description Shared bilingual (EN/RU) locale resolution and text helpers for The Tunnel core, CLI, and installers.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeReadJsonSync } from './safe-json.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');

function parseLangTag(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  const base = clean.split(/[.@]/)[0];
  if (!base) return null;
  if (base === 'ru' || base.startsWith('ru-') || base.startsWith('ru_')) return 'ru';
  if (base === 'en' || base.startsWith('en-') || base.startsWith('en_')) return 'en';
  return null;
}

/**
 * Normalizes a language tag or preference string to `'ru'` or `'en'`.
 * @param {unknown} raw
 * @param {'en'|'ru'} [fallback='en']
 * @returns {'en'|'ru'}
 */
export function normalizeLang(raw, fallback = 'en') {
  const fb = parseLangTag(fallback) === 'ru' ? 'ru' : 'en';
  return parseLangTag(raw) ?? fb;
}

/**
 * Detects CLI/env/OS locale (`'ru'` on Russian OS or explicit override, `'en'` everywhere else).
 * Priority: `--lang=en|ru` argv (last valid flag wins) -> `TUNNEL_LANG` -> `LC_ALL`/`LC_MESSAGES`/`LANG` -> `Intl` OS locale.
 * @param {Record<string, string | undefined>} [env=process.env]
 * @param {string[]} [argv=process.argv]
 * @returns {'en'|'ru'}
 */
export function detectOsLocale(env = process.env, argv = process.argv) {
  const args = Array.isArray(argv) ? argv : [];
  let cliLang = null;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || '').trim();
    const m = /^--lang=(.+)$/i.exec(a);
    if (m) {
      const parsed = parseLangTag(m[1]);
      if (parsed) cliLang = parsed;
      continue;
    }
    if (a.toLowerCase() === '--lang' && i + 1 < args.length) {
      const next = String(args[i + 1] || '').trim();
      if (next && !next.startsWith('-')) {
        const parsed = parseLangTag(next);
        if (parsed) cliLang = parsed;
        i++;
      }
    }
  }
  if (cliLang) return cliLang;

  const envObj = env && typeof env === 'object' ? env : {};
  const tunnelLang = parseLangTag(envObj.TUNNEL_LANG);
  if (tunnelLang) return tunnelLang;

  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const val = typeof envObj[key] === 'string' ? envObj[key].trim().toLowerCase() : '';
    const baseLocale = val.split(/[.@]/)[0];
    if (!baseLocale || baseLocale === 'c' || baseLocale === 'posix') continue;
    return parseLangTag(baseLocale) === 'ru' ? 'ru' : 'en';
  }

  try {
    const intlLocale = String(Intl.DateTimeFormat().resolvedOptions().locale || '').trim();
    if (intlLocale) {
      return parseLangTag(intlLocale) === 'ru' ? 'ru' : 'en';
    }
  } catch {}

  return 'en';
}

/**
 * Resolves the active user language from router state, preserving legacy fallback when `uiLanguage` is absent.
 * @param {Record<string, any> | null | undefined} state
 * @param {'en'|'ru'} [fallback='ru']
 * @returns {'en'|'ru'}
 */
export function resolveStateLanguage(state, fallback = 'ru') {
  return normalizeLang(state?.uiLanguage, normalizeLang(fallback, 'ru'));
}

/**
 * Picks Russian or English text according to `lang`.
 * @template T
 * @param {unknown} lang
 * @param {T} ruText
 * @param {T} enText
 * @returns {T}
 */
export function pickLang(lang, ruText, enText) {
  return normalizeLang(lang, 'en') === 'ru' ? ruText : enText;
}

/**
 * Infers language from free-form text (`'ru'` if Cyrillic count >= 3 or exceeds Latin letters, else `'en'`).
 * @param {unknown} text
 * @param {'en'|'ru'} [fallback='en']
 * @returns {'en'|'ru'}
 */
export function detectTextLanguage(text, fallback = 'en') {
  const str = typeof text === 'string' ? text : '';
  if (!str.trim()) return normalizeLang(fallback, 'en');
  const cyrMatches = str.match(/[А-Яа-яЁё]/g);
  const cyrCount = cyrMatches ? cyrMatches.length : 0;
  if (cyrCount >= 3) return 'ru';
  const latMatches = str.match(/[A-Za-z]/g);
  const latCount = latMatches ? latMatches.length : 0;
  if (cyrCount > 0 && cyrCount > latCount) return 'ru';
  return latCount > 0 ? 'en' : normalizeLang(fallback, 'en');
}

function sameResolvedPath(a, b) {
  const pa = path.resolve(a || '');
  const pb = path.resolve(b || '');
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

/**
 * Reads `uiLanguage` from `router-state.json` under `pluginRoot` (defaults to `'en'` when missing).
 * @param {string} [pluginRoot=DEFAULT_PLUGIN_ROOT]
 * @returns {'en'|'ru'}
 */
export function readActiveUiLanguage(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  const resolvedRoot = path.resolve(pluginRoot || DEFAULT_PLUGIN_ROOT);
  const isDefaultRoot = sameResolvedPath(resolvedRoot, DEFAULT_PLUGIN_ROOT);
  const envTestState = isDefaultRoot && typeof process.env.TUNNEL_TEST_STATE_PATH === 'string'
    ? process.env.TUNNEL_TEST_STATE_PATH.trim()
    : '';
  const statePath = envTestState ? path.resolve(envTestState) : path.join(resolvedRoot, 'router-state.json');

  let parsed = null;
  try {
    if (fs.existsSync(statePath)) {
      const raw = safeReadJsonSync(statePath, () => null, { selfHeal: false });
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw;
      }
    }
  } catch {
    parsed = null;
  }

  if (
    isDefaultRoot &&
    !envTestState &&
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1' &&
    (!parsed || (parsed.onboardingCompleted === false && parsed.hardwareProfiled === false))
  ) {
    try {
      const installedState = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
      if (!sameResolvedPath(installedState, statePath) && fs.existsSync(installedState)) {
        const instParsed = safeReadJsonSync(installedState, () => null, { selfHeal: false });
        const instLang = parseLangTag(instParsed?.uiLanguage);
        if (instLang) {
          return instLang;
        }
      }
    } catch {}
  }

  const localLang = parseLangTag(parsed?.uiLanguage);
  if (localLang) {
    return localLang;
  }
  return 'en';
}
