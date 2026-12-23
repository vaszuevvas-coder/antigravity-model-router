/**
 * @file hook-runner.mjs
 * @description Единый отказоустойчивый раннер хуков жизненного цикла Antigravity.
 * Поддерживает события SessionStart, PreInvocation, PostInvocation, PreToolUse, PostToolUse, Stop.
 * Гарантирует код выхода 0 и корректный JSON при любых сбоях; тяжёлые async-стадии подгружаются лениво.
 */

import * as nodeModule from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendDebugLog } from './debug-logger.mjs';
import {
  PLUGIN_ROOT,
  applyHookProfileOverrides,
  getCacheDir,
  loadRouterState,
  pickLiveRamDaemon,
  queryRamDaemon,
  rankLiveRamDaemons,
  readStdin,
  resolveUserLanguage,
} from './hooks/hook-context.mjs';
import {
  SESSION_START_MAX_CHARS,
  buildCacheAlignedInjection,
  buildLocalScoutDirective,
  buildZeroTokenUserBadgeStep,
  checkInstalledPluginDrift,
  handlePostInvocation,
  isGenericBoilerplateAskOptions,
  isPathAllowedByWorkflowLease,
  recordTurnCriticalCheck,
  resolveActiveWorkflowWaveLease,
  resolveTestPitfallsFromCommand,
} from './hooks/hook-pure-helpers.mjs';

try {
  if (!process.env.NODE_TEST_CONTEXT && process.env.TUNNEL_DISABLE_COMPILE_CACHE !== '1' && typeof nodeModule.enableCompileCache === 'function') {
    nodeModule.enableCompileCache(join(getCacheDir(), 'v8-compile-cache'));
  }
} catch {}

export {
  applyHookProfileOverrides,
  loadRouterState,
  pickLiveRamDaemon,
  queryRamDaemon,
  rankLiveRamDaemons,
  readStdin,
  resolveUserLanguage,
  SESSION_START_MAX_CHARS,
  buildCacheAlignedInjection,
  buildLocalScoutDirective,
  buildZeroTokenUserBadgeStep,
  checkInstalledPluginDrift,
  handlePostInvocation,
  isGenericBoilerplateAskOptions,
  isPathAllowedByWorkflowLease,
  recordTurnCriticalCheck,
  resolveActiveWorkflowWaveLease,
  resolveTestPitfallsFromCommand,
};

/**
 * Обработчик события SessionStart (ленивая подгрузка стадии).
 * @param {object} [payload={}]
 * @param {object} [rawState={}]
 * @returns {Promise<object>}
 */
export async function handleSessionStart(payload = {}, rawState = {}) {
  const mod = await import('./hooks/session-lifecycle.mjs');
  return mod.handleSessionStart(payload, rawState);
}

/**
 * Обработчик события PreInvocation (ленивая подгрузка стадии).
 * @param {object} [payload={}]
 * @param {object} [rawState={}]
 * @returns {Promise<object>}
 */
export async function handlePreInvocation(payload = {}, rawState = {}) {
  const mod = await import('./hooks/pre-invocation.mjs');
  return mod.handlePreInvocation(payload, rawState);
}

/**
 * Обработчик события PreToolUse (ленивая подгрузка стадии).
 * @param {object} [payload={}]
 * @param {object} [rawState={}]
 * @returns {Promise<object>}
 */
export async function handlePreToolUse(payload = {}, rawState = {}) {
  const mod = await import('./hooks/pre-tool.mjs');
  return mod.handlePreToolUse(payload, rawState);
}

/**
 * Обработчик события PostToolUse (ленивая подгрузка стадии).
 * @param {object} [payload={}]
 * @param {object} [rawState={}]
 * @param {object} [opts={}]
 * @returns {Promise<object>}
 */
export async function handlePostToolUse(payload = {}, rawState = {}, opts = {}) {
  const mod = await import('./hooks/post-tool.mjs');
  return mod.handlePostToolUse(payload, rawState, opts);
}

/**
 * Обработчик события Stop (ленивая подгрузка стадии).
 * @param {object} [payload={}]
 * @param {object} [rawState={}]
 * @returns {Promise<object>}
 */
export async function handleStop(payload = {}, rawState = {}) {
  const mod = await import('./hooks/session-lifecycle.mjs');
  return mod.handleStop(payload, rawState);
}

// Запуск при прямом вызове через CLI (node ./core/hook-runner.mjs EventName)
const isMain =
  process.argv[1] &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    process.argv[1].replace(/\\/g, '/').endsWith('core/hook-runner.mjs'));

if (isMain) {
  const eventName = process.argv[2] || '';
  const hookStartMs = Date.now();
  try {
    const payload = await readStdin();
    const state = loadRouterState();
    let result = {};

    switch (eventName) {
      case 'SessionStart':
        result = await handleSessionStart(payload, state);
        try { nodeModule.flushCompileCache?.(); } catch {}
        break;
      case 'PreInvocation':
        result = await handlePreInvocation(payload, state);
        break;
      case 'PostInvocation':
        result = handlePostInvocation(payload, state);
        break;
      case 'PreToolUse':
        result = await handlePreToolUse(payload, state);
        break;
      case 'PostToolUse':
        result = await handlePostToolUse(payload, state, { hookStartMs });
        break;
      case 'Stop':
        result = await handleStop(payload, state);
        break;
      default:
        result = {};
        break;
    }

    appendDebugLog({
      level: 'info',
      source: 'hook-runner',
      event: eventName || 'unknown',
      message: 'Hook completed',
      durationMs: Date.now() - hookStartMs,
      meta: {
        resultKeys: Object.keys(result || {}),
        decision: result?.decision || '',
      },
    }, { state, pluginRoot: PLUGIN_ROOT });

    const flushAndExit = (jsonPayload) => {
      const safetyTimer = setTimeout(() => process.exit(0), 250);
      if (typeof safetyTimer.unref === 'function') safetyTimer.unref();
      process.stdout.write(`${jsonPayload}\n`, () => {
        clearTimeout(safetyTimer);
        process.exit(0);
      });
    };

    flushAndExit(JSON.stringify(result || {}));
  } catch (err) {
    appendDebugLog({
      level: 'error',
      source: 'hook-runner',
      event: eventName || 'unknown',
      message: err?.message || String(err),
      durationMs: Date.now() - hookStartMs,
      meta: {
        name: err?.name || 'Error',
        stack: String(err?.stack || '').slice(0, 1200),
      },
    }, { pluginRoot: PLUGIN_ROOT });
    console.error('[hook] Critical error in hook-runner:', err);
    const fallbackOut = eventName === 'PreToolUse'
      ? (process.env.TUNNEL_SECURITY_FAIL_OPEN === '1'
          ? JSON.stringify({ decision: 'allow' })
          : JSON.stringify({ decision: 'deny', reason: '🔒 [Security Guard · Fail-Closed] Critical error in PreToolUse hook runner.' }))
      : JSON.stringify({});
    const safetyTimer = setTimeout(() => process.exit(0), 250);
    if (typeof safetyTimer.unref === 'function') safetyTimer.unref();
    process.stdout.write(`${fallbackOut}\n`, () => {
      clearTimeout(safetyTimer);
      process.exit(0);
    });
  }
}
