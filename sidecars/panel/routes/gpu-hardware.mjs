/**
 * @file gpu-hardware.mjs
 * @description Sidecar panel API routes for Local GPU Copilot, Ollama management,
 * folder picker, and hardware profiling/catalog refresh.
 */

import { join } from 'node:path';
import { isGpuModelDisabled, stopGpuLiveStream } from '../../../core/gpu/gpu-shared-state.mjs';
import { normalizeLang, pickLang } from '../../../core/i18n.mjs';
import { isSafeCreatableFolderPath, isValidWorkspaceDir } from '../lib/panel-security.mjs';
import {
  getHardwareProfilerMod,
  getLocalGpuMod,
  loadState,
  postRamDaemonJson,
  saveState,
} from '../lib/panel-state-skills.mjs';
import {
  invalidateGpuStatusPanelCache,
  invalidateGuardPulseCache,
  safeGetGpuStatus,
  writeGpuStatusPanelCache,
} from '../lib/panel-telemetry-collectors.mjs';

/**
 * Registers GPU and hardware management routes on the sidecar panel app.
 * @param {ReturnType<import('../lib/panel-route-context.mjs').createPanelRouteContext>} ctx
 */
export function registerGpuHardwareRoutes(ctx) {
  const {
    app,
    resolveUpdaterRoot,
    logServerErr,
    isRouteAuthorized,
    resolvePanelWorkspaceFromRequest,
    openNativeFolderPicker,
    invalidateReadCaches,
    registerCleanup,
  } = ctx;

  registerCleanup(() => {
    try { stopGpuLiveStream(); } catch {}
  });

  app.api('/api/gpu/pick-folder', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    const mode = data?.mode === 'models' ? 'models' : 'ollama';
    try {
      const title = mode === 'models'
        ? pickLang(lang, 'Выберите папку для хранения моделей Ollama (OLLAMA_MODELS)', 'Select folder for Ollama models (OLLAMA_MODELS)')
        : pickLang(lang, 'Выберите папку для установки Ollama и локальных моделей', 'Select folder for Ollama installation and local models');
      return await openNativeFolderPicker({
        rawPath: data && Object.prototype.hasOwnProperty.call(data, 'path') ? data.path : undefined,
        dryRun: data?.dryRun === true,
        initialDir: data?.initialDir,
        title,
        allowNewFolder: true,
        allowCreatablePath: true,
        lang,
      });
    } catch (err) {
      logServerErr('api_gpu_pick_folder_failed', err);
      return {
        ok: false,
        error: err?.message || pickLang(lang, 'Не удалось открыть диалог выбора папки', 'Failed to open folder picker'),
      };
    }
  }, 'POST');

  app.api('/api/gpu', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curGpuState = loadState();
    const lang = normalizeLang(curGpuState?.uiLanguage, 'en');
    try {
      const mod = await getLocalGpuMod();
      if (!mod) return { ok: false, error: pickLang(lang, 'Модуль GPU недоступен', 'Local GPU module unavailable') };
      const action = data?.action || 'status';
      if (action === 'unload' || action === 'warm' || action === 'enforce_cap' || action === 'warm_host_ram') {
        invalidateGpuStatusPanelCache();
      }
      const fetchFreshGpuSnap = async () => {
        const snap = await mod.getGpuStatusSnapshot({ force: true });
        if (snap) writeGpuStatusPanelCache(snap);
        invalidateGuardPulseCache('', ['env']);
        return snap;
      };
      if (action === 'enforce_cap') {
        const res = typeof mod.enforceVramCapInOllama === 'function' ? await mod.enforceVramCapInOllama() : { ok: true, unloaded: [] };
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ...res, gpu: snap };
      }
      if (action === 'warm_host_ram') {
        const res = typeof mod.warmGgufModelsInHostRam === 'function'
          ? await mod.warmGgufModelsInHostRam({ force: true })
          : { ok: false, skippedReason: 'unavailable' };
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ...res, gpu: snap };
      }
      if (action === 'pull_status') {
        const pullStatus = typeof mod.getGpuPullJobStatus === 'function' ? mod.getGpuPullJobStatus() : null;
        return { ok: true, pullStatus };
      }
      if (action === 'pull_cancel') {
        const pullStatus = typeof mod.cancelGpuPullJob === 'function' ? mod.cancelGpuPullJob() : null;
        invalidateGpuStatusPanelCache();
        invalidateReadCaches();
        return { ok: true, pullStatus };
      }
      if (action === 'pull_dismiss_error') {
        const pullStatus = typeof mod.clearGpuPullErrorStatus === 'function' ? mod.clearGpuPullErrorStatus() : null;
        invalidateGpuStatusPanelCache();
        invalidateReadCaches();
        return { ok: true, pullStatus };
      }
      if (action === 'install_status') {
        const installStatus = typeof mod.getOllamaInstallJobStatus === 'function' ? mod.getOllamaInstallJobStatus() : null;
        return { ok: true, installStatus };
      }
      if (action === 'install_dismiss') {
        const installStatus = typeof mod.clearOllamaInstallJobStatus === 'function' ? mod.clearOllamaInstallJobStatus() : null;
        invalidateGpuStatusPanelCache();
        invalidateReadCaches();
        return { ok: true, installStatus };
      }
      if (action === 'install_ollama') {
        const curState = loadState();
        const reqInstallDir = typeof data?.installDir === 'string'
          ? data.installDir.trim()
          : String(curState.gpuOllamaDir || '').trim();
        const reqModelsDir = typeof data?.modelsDir === 'string' && data.modelsDir.trim()
          ? data.modelsDir.trim()
          : (reqInstallDir ? join(reqInstallDir, 'models') : String(curState.gpuModelsDir || '').trim());
        if ((reqInstallDir && !isSafeCreatableFolderPath(reqInstallDir)) || (reqModelsDir && !isSafeCreatableFolderPath(reqModelsDir))) {
          return {
            ok: false,
            error: pickLang(lang, 'Некорректный путь установки Ollama или папки моделей', 'Invalid Ollama install or models directory path'),
          };
        }
        const nextPatch = {
          gpuEnabled: true,
          gpuOllamaDir: reqInstallDir,
          gpuModelsDir: reqModelsDir,
        };
        if (typeof data?.preferHfMirror === 'boolean') {
          nextPatch.gpuPreferHfMirror = data.preferHfMirror;
        }
        const saved = saveState(nextPatch);
        invalidateReadCaches();
        const mirrorMode = data?.mirrorMode === 'huggingface'
          ? 'huggingface'
          : (data?.mirrorMode === 'auto' ? 'auto' : (saved?.gpuPreferHfMirror ? 'huggingface' : 'auto'));
        const pullModeAfter = data?.pullModeAfter === 'cascade' || data?.pullModeAfter === 'active_only'
          ? data.pullModeAfter
          : '';
        const selectedCapMb = Number(data?.selectedCapMb) || Number(saved?.gpuMaxVramMb) || 4096;
        const installStatus = typeof mod.startOllamaInstallJob === 'function'
          ? await mod.startOllamaInstallJob({
              installDir: reqInstallDir,
              modelsDir: reqModelsDir,
              pullModeAfter,
              selectedCapMb,
              mirrorMode,
              lang: normalizeLang(saved?.uiLanguage, lang),
            })
          : { ok: false, phase: 'error', error: pickLang(lang, 'Установщик Ollama недоступен', 'Ollama installer unavailable') };
        invalidateGpuStatusPanelCache();
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return {
          ok: installStatus?.ok !== false && installStatus?.phase !== 'error',
          installStatus,
          state: saved,
          gpu: snap,
          error: installStatus?.error || '',
        };
      }
      if (action === 'pull_cascade') {
        const snap = await fetchFreshGpuSnap();
        const curState = loadState();
        const safeModelsOverride = Array.isArray(data?.models)
          ? data.models
              .map((m) => String(m || '').trim())
              .filter((m) => /^[a-z0-9._:/-]{2,128}$/i.test(m) && !isGpuModelDisabled(m))
              .slice(0, 8)
          : [];
        if (!snap?.ollama?.installed && !snap?.ollama?.running && safeModelsOverride.length === 0) {
          return {
            ok: false,
            code: 'OLLAMA_NOT_INSTALLED',
            error: pickLang(lang, 'Ollama не установлена — сначала установите Ollama', 'Ollama is not installed — install Ollama first'),
            gpu: snap,
          };
        }
        const hwMod = await getHardwareProfilerMod();
        const hwProfile = hwMod?.getHardwareProfile
          ? await hwMod.getHardwareProfile({ pluginRoot: resolveUpdaterRoot(), force: false, subscriptionTier: curState.subscriptionTier === 'ultra' ? 'ultra' : 'pro' }).catch(() => null)
          : null;
        const totalVramMb = Number(data?.totalVramMb) || Number(snap?.hardware?.totalMb) || Number(hwProfile?.gpu?.totalMb) || 0;
        const selectedCapMb = Number(data?.selectedCapMb) || Number(curState.gpuMaxVramMb) || 4096;
        const pullMode = data?.mode === 'active_only' ? 'active_only' : 'cascade';
        const mirrorMode = data?.mirrorMode === 'huggingface'
          ? 'huggingface'
          : (data?.mirrorMode === 'auto' ? 'auto' : (curState.gpuPreferHfMirror ? 'huggingface' : 'auto'));
        const downloadedModels = snap?.ollama?.downloadedModels || [];
        const bundle = hwMod?.buildGpuCascadeBundleForHardware
          ? hwMod.buildGpuCascadeBundleForHardware(totalVramMb, { mode: pullMode, selectedCapMb, downloadedModels })
          : { mode: pullMode, models: [], missingModels: [] };
        const targetModels = safeModelsOverride.length > 0 ? safeModelsOverride : bundle.models.map((m) => m.name);
        const pullStatus = typeof mod.startGpuCascadePull === 'function'
          ? await mod.startGpuCascadePull({
              models: targetModels,
              mode: pullMode,
              mirrorMode,
              totalVramMb,
              selectedCapMb,
              installedTags: downloadedModels.map((m) => m.name),
              lang: normalizeLang(curState?.uiLanguage, lang),
            })
          : null;
        invalidateGpuStatusPanelCache();
        invalidateReadCaches();
        return { ok: true, bundle, pullStatus, gpu: snap };
      }
      if (action === 'unload') {
        const u = await mod.unloadAllModels();
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ...u, gpu: snap };
      }
      if (action === 'warm') {
        const curState = loadState();
        if (isGpuModelDisabled(curState.gpuEmbedModel)) {
          return {
            ok: false,
            disabled: true,
            error: pickLang(lang, 'Модель поиска (эмбеддингов) отключена в настройках моделей', 'GPU embedding model is disabled in model settings'),
          };
        }
        const wsRoot = await resolvePanelWorkspaceFromRequest(data, req);
        if (!isValidWorkspaceDir(wsRoot)) {
          return { ok: false, status: 400, error: pickLang(lang, 'Рабочая папка не найдена или недопустима', 'Workspace directory not found or invalid') };
        }
        const daemonRes = await postRamDaemonJson('/gpu/warm', { wsPath: wsRoot, maxNewFiles: 350 }, 90000);
        if (daemonRes && typeof daemonRes.ok === 'boolean' && daemonRes.ok) {
          const snap = await fetchFreshGpuSnap();
          invalidateReadCaches();
          return { ...daemonRes, gpu: snap, viaDaemon: true };
        }
        const { RamMemoryEngine } = await import('../../../core/ram-memory-engine.mjs');
        const ram = new RamMemoryEngine({ startWatcher: false });
        try {
          const warmRes = await ram.warmWorkspaceAsync(wsRoot, { startWatcher: false });
          const ws = warmRes?.files
            ? warmRes
            : (warmRes?.ok ? ram.getOrCreateWorkspace(wsRoot) : null);
          if (!ws || !ws.files) return { ok: false, error: pickLang(lang, 'Рабочая папка не найдена', 'Workspace directory not found') };
          const idx = await mod.indexWorkspaceVectors(ws.absRoot, ws.files, { maxNewFiles: 350 });
          const snap = await fetchFreshGpuSnap();
          invalidateReadCaches();
          return { ...idx, gpu: snap, viaDaemon: false };
        } finally {
          ram.evict('all');
        }
      }
      if (action === 'test_distill') {
        const curState = loadState();
        if (isGpuModelDisabled(curState.gpuChatModel)) {
          return {
            ok: false,
            disabled: true,
            error: pickLang(lang, 'Чат-модель GPU отключена в настройках моделей', 'GPU chat model is disabled in model settings'),
          };
        }
        const res = await mod.distillText({
          text: 'ERROR: TypeError: Cannot read properties of undefined (reading "port") at C:/app/server.js:42:11\n    at Module._compile (node:internal/modules/cjs/loader:1562:14)\nStack trace noise repeated 20 times.',
          query: pickLang(lang, 'Какая причина ошибки и в какой строке?', 'What is the root cause and line number?'),
          mode: 'error_log',
          maxOutputTokens: 160,
        });
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ...res, gpu: snap };
      }
      if (action === 'reality_check') {
        const curState = loadState();
        const rawModel = typeof data?.model === 'string' && data.model.trim()
          ? data.model.trim()
          : (data?.role === 'embed' ? curState.gpuEmbedModel : curState.gpuChatModel);
        const role = data?.role === 'embed' ? 'embed' : 'chat';
        if (isGpuModelDisabled(rawModel)) {
          return {
            ok: false,
            disabled: true,
            error: role === 'embed'
              ? pickLang(lang, 'Модель поиска (эмбеддингов) отключена в настройках моделей', 'GPU embedding model is disabled in model settings')
              : pickLang(lang, 'Чат-модель GPU отключена в настройках моделей', 'GPU chat model is disabled in model settings'),
          };
        }
        if (typeof mod.verifyPulledModelRealityCheck !== 'function') {
          return { ok: false, error: pickLang(lang, 'Модуль проверки VRAM недоступен', 'VRAM reality check unavailable') };
        }
        const report = await mod.verifyPulledModelRealityCheck({
          modelName: rawModel,
          role,
          vramCapMb: Number(curState.gpuMaxVramMb) || 4096,
          lang,
        });
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ok: true, report, gpu: snap };
      }
      if (action === 'moe_guardrails') {
        const curState = loadState();
        if (typeof mod.evaluateMoeProfileGuardrails !== 'function') {
          return { ok: false, error: pickLang(lang, 'Модуль проверки MoE недоступен', 'MoE guardrails unavailable') };
        }
        const guardrails = mod.evaluateMoeProfileGuardrails({
          cfg: curState,
          chatModel: typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : curState.gpuChatModel,
          embedModel: typeof data?.embedModel === 'string' && data.embedModel.trim() ? data.embedModel.trim() : curState.gpuEmbedModel,
          vramCapMb: Number(curState.gpuMaxVramMb) || 4096,
          lang,
        });
        return { ok: true, guardrails };
      }
      if (action === 'moe_preflight') {
        const curState = loadState();
        if (typeof mod.runMoePreflightBenchmark !== 'function') {
          return { ok: false, error: pickLang(lang, 'Модуль pre-flight бенчмарка MoE недоступен', 'MoE pre-flight benchmark unavailable') };
        }
        const rawModel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : curState.gpuChatModel;
        if (isGpuModelDisabled(rawModel)) {
          return {
            ok: false,
            disabled: true,
            error: pickLang(lang, 'Чат-модель GPU отключена в настройках моделей', 'GPU chat model is disabled in model settings'),
          };
        }
        let updatedState = curState;
        const report = await mod.runMoePreflightBenchmark({
          modelName: rawModel,
          cfg: curState,
          vramCapMb: Number(curState.gpuMaxVramMb) || 4096,
          autoRollback: data?.autoRollback !== false,
          forceProbe: data?.forceProbe === true,
          onRollback: (rollbackPatch) => {
            updatedState = saveState(rollbackPatch);
            invalidateReadCaches();
          },
          lang,
        });
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ok: true, report, state: updatedState, gpu: snap };
      }
      if (action === 'dismiss_reality_check') {
        if (typeof mod.clearRealityCheckReport === 'function') {
          mod.clearRealityCheckReport();
        }
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ok: true, gpu: snap };
      }
      if (action === 'apply_downgrade') {
        const curState = loadState();
        const targetModel = String(data?.model || '').trim();
        const role = data?.role === 'embed' ? 'embed' : 'chat';
        if (isGpuModelDisabled(targetModel)) {
          return {
            ok: false,
            disabled: true,
            error: role === 'embed'
              ? pickLang(lang, 'Нельзя применить отключённую модель эмбеддингов при понижении', 'Cannot apply disabled embedding model during downgrade')
              : pickLang(lang, 'Нельзя применить отключённую чат-модель при понижении', 'Cannot apply disabled chat model during downgrade'),
          };
        }
        if (!/^[a-z0-9][a-z0-9._:/-]{1,95}$/i.test(targetModel) || targetModel.includes('..')) {
          return { ok: false, error: pickLang(lang, 'Некорректное имя модели', 'Invalid model tag') };
        }
        const patch = role === 'embed' ? { gpuEmbedModel: targetModel } : { gpuChatModel: targetModel };
        const next = saveState(patch);
        invalidateReadCaches();
        if (typeof mod.clearRealityCheckReport === 'function') {
          mod.clearRealityCheckReport();
        }
        let pullStarted = false;
        let pullStatus = null;
        const snapBefore = await fetchFreshGpuSnap();
        const installed = Array.isArray(snapBefore?.ollama?.downloadedModels) ? snapBefore.ollama.downloadedModels : [];
        const normTarget = targetModel.includes(':') ? targetModel.toLowerCase() : `${targetModel.toLowerCase()}:latest`;
        const alreadyInstalled = installed.some((m) => {
          const n = String(m?.name || '').trim().toLowerCase();
          return (n.includes(':') ? n : `${n}:latest`) === normTarget;
        });
        if (!alreadyInstalled && data?.autoPull !== false && (snapBefore?.ollama?.installed || snapBefore?.ollama?.running) && typeof mod.startGpuCascadePull === 'function') {
          pullStatus = await mod.startGpuCascadePull({
            models: [targetModel],
            mode: 'active_only',
            mirrorMode: curState.gpuPreferHfMirror ? 'huggingface' : 'auto',
            selectedCapMb: Number(next.gpuMaxVramMb) || 4096,
            installedTags: installed,
            lang,
            awaitCompletion: false,
          });
          pullStarted = true;
        }
        const snap = await fetchFreshGpuSnap();
        invalidateReadCaches();
        return { ok: true, state: next, appliedModel: targetModel, role, pullStarted, pullStatus, gpu: snap };
      }
      const snap = await fetchFreshGpuSnap();
      return { ok: true, gpu: snap };
    } catch (err) {
      logServerErr('api_gpu_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка GPU-модуля', 'GPU operation failed') };
    }
  }, 'POST');

  app.api('/api/hardware', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const mod = await getHardwareProfilerMod();
      if (!mod) return { ok: false, error: pickLang(lang, 'Модуль профилирования железа недоступен', 'Hardware profiler module unavailable') };
      const action = String(data?.action || 'scan');
      const rawTier = typeof data?.subscriptionTier === 'string' ? data.subscriptionTier.trim().toLowerCase() : '';
      const subTier = (rawTier === 'ultra' || rawTier === 'pro')
        ? rawTier
        : (curState.subscriptionTier === 'ultra' ? 'ultra' : 'pro');

      const hwCustomOpts = {
        ...(typeof curState?.gpuEndpoint === 'string' && curState.gpuEndpoint.trim() ? { endpoint: curState.gpuEndpoint.trim() } : {}),
        ...(typeof curState?.gpuOllamaDir === 'string' && curState.gpuOllamaDir.trim() ? { gpuOllamaDir: curState.gpuOllamaDir.trim() } : {}),
      };

      if (action === 'refresh_catalog') {
        const refreshRes = typeof mod.refreshModelCatalogFromRemote === 'function'
          ? await mod.refreshModelCatalogFromRemote({ pluginRoot: resolveUpdaterRoot(), force: true })
          : { ok: false, error: 'refresh_unavailable' };
        const refreshedProfile = await mod.getHardwareProfile({
          pluginRoot: resolveUpdaterRoot(),
          force: true,
          subscriptionTier: subTier,
          ...hwCustomOpts,
        });
        const gpuSnap = await safeGetGpuStatus({ force: true });
        invalidateReadCaches();
        return {
          ok: true,
          refresh: {
            ok: Boolean(refreshRes?.ok),
            refreshed: Boolean(refreshRes?.refreshed),
            changed: Boolean(refreshRes?.changed),
            skippedReason: refreshRes?.skippedReason || '',
            error: refreshRes?.error || '',
          },
          modelCatalog: refreshRes?.meta || refreshedProfile?.modelCatalog || null,
          hardwareProfile: refreshedProfile,
          gpu: gpuSnap,
        };
      }

      const force = action === 'scan' || action === 'rescan' || action === 'auto_apply' || Boolean(data?.force);
      const profile = await mod.getHardwareProfile({
        pluginRoot: resolveUpdaterRoot(),
        force,
        subscriptionTier: subTier,
        ...hwCustomOpts,
      });
      if (profile?.modelCatalog?.stale === true && typeof mod.refreshModelCatalogFromRemote === 'function') {
        void mod.refreshModelCatalogFromRemote({ pluginRoot: resolveUpdaterRoot(), force: false }).catch(() => {});
      }

      if (action === 'auto_apply') {
        const patch = {
          ...(profile?.recommendation?.recommendedPatch || {}),
          hardwareProfiled: true,
        };
        const next = saveState(patch);
        invalidateReadCaches();
        const promptText = mod.buildAiHardwareTuningPrompt(profile, next, { lang: normalizeLang(next?.uiLanguage, lang) });
        return { ok: true, state: next, hardwareProfile: profile, appliedPatch: patch, promptText };
      }

      if (action === 'model_search_prompt') {
        const gpuSnap = await safeGetGpuStatus({ force: true });
        const promptText = typeof mod.buildAiModelSearchPrompt === 'function'
          ? mod.buildAiModelSearchPrompt(profile, curState, gpuSnap, { lang })
          : mod.buildAiHardwareTuningPrompt(profile, curState, { lang });
        return { ok: true, hardwareProfile: profile, gpu: gpuSnap, promptText };
      }

      if (action === 'vram_fit_prompt') {
        const gpuSnap = await safeGetGpuStatus({ force: true });
        const promptText = typeof mod.buildVramFitModelPrompt === 'function'
          ? mod.buildVramFitModelPrompt(profile, curState, gpuSnap, { lang })
          : (typeof mod.buildAiModelSearchPrompt === 'function'
              ? mod.buildAiModelSearchPrompt(profile, curState, gpuSnap, { lang })
              : mod.buildAiHardwareTuningPrompt(profile, curState, { lang }));
        return { ok: true, isVramFitPrompt: true, hardwareProfile: profile, gpu: gpuSnap, promptText };
      }

      if (force) {
        invalidateReadCaches();
      }
      const promptText = mod.buildAiHardwareTuningPrompt(profile, curState, { lang });
      return { ok: true, hardwareProfile: profile, promptText };
    } catch (err) {
      logServerErr('api_hardware_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка профилирования железа', 'Hardware profiling failed') };
    }
  }, 'POST');
}
