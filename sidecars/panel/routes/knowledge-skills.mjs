/**
 * @file knowledge-skills.mjs
 * @description Sidecar panel API routes for Knowledge Hub recipes/federation/episodes,
 * Setup Doctor recommendations, Health Doctor diagnostics/auto-fix, Skills registry,
 * and Instincts crystallization/evolution.
 */

import { lstatSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { normalizeLang, pickLang } from '../../../core/i18n.mjs';
import { withFileLockSync } from '../../../core/safe-json.mjs';
import { isValidWorkspaceDir } from '../lib/panel-security.mjs';
import {
  discoverSkills,
  getKnowledgeHubMod,
  getLocalGpuMod,
  getShadowWorktreeMod,
  loadState,
  panelRuntime,
  postRamDaemonJson,
  saveState,
} from '../lib/panel-state-skills.mjs';
import {
  invalidateGpuStatusPanelCache,
  invalidateGuardPulseCache,
  invalidateRamCacheStatusCache,
  safeGetGpuStatus,
  safeGetGuardPulse,
  safeGetRamCacheStatus,
  safeListShadowWorktrees,
} from '../lib/panel-telemetry-collectors.mjs';

/**
 * Registers the 14 knowledge, setup-recommendations, health-doctor, skills & instincts routes on ctx.app.
 * @param {ReturnType<import('../lib/panel-route-context.mjs').createPanelRouteContext>} ctx
 */
export function registerKnowledgeSkillsRoutes(ctx) {
  const {
    app,
    clampFiniteInt,
    hasRequestContext,
    invalidateReadCaches,
    isRouteAuthorized,
    logServerErr,
    resolvePanelWorkspaceFromRequest,
  } = ctx;

  app.api('/api/knowledge/recipes', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub) return { ok: false, error: 'Knowledge hub unavailable' };
      return { ok: true, recipes: hub.listVictoryRecipes(activeWs, 15), stats: hub.getStats(activeWs) };
    } catch (err) {
      logServerErr('api_knowledge_recipes_get_failed', err);
      return { ok: false, recipes: [], error: err?.message || pickLang(lang, 'Ошибка чтения рецептов побед', 'Failed to read victory recipes') };
    }
  }, 'GET');

  app.api('/api/knowledge/recipes', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub) return { ok: false, error: 'Knowledge hub unavailable' };
      let opRes = null;
      if (data?.action === 'clear') {
        opRes = hub.clearVictoryRecipes(activeWs);
      } else if (data?.fixSummary || data?.errorExcerpt) {
        opRes = hub.recordVictoryRecipe({
          workspaceRoot: activeWs,
          errorExcerpt: data.errorExcerpt || '',
          touchedFiles: Array.isArray(data.touchedFiles) ? data.touchedFiles : [],
          fixSummary: data.fixSummary || '',
        });
      }
      if (opRes && opRes.ok === false) {
        return {
          ok: false,
          error: opRes.error || pickLang(lang, 'Ошибка обновления рецептов побед', 'Failed to update victory recipes'),
          ...(opRes.transient ? { transient: true } : {}),
          recipes: hub.listVictoryRecipes(activeWs, 15),
          stats: hub.getStats(activeWs),
        };
      }
      invalidateReadCaches?.();
      return { ok: true, recipes: hub.listVictoryRecipes(activeWs, 15), stats: hub.getStats(activeWs) };
    } catch (err) {
      logServerErr('api_knowledge_recipes_post_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка обновления рецептов побед', 'Failed to update victory recipes') };
    }
  }, 'POST');

  app.api('/api/knowledge/federation', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub) return { ok: false, error: 'Knowledge hub unavailable' };
      const normPeer = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      const activeNorm = normPeer(resolve(activeWs));
      let targetPeers = null;
      if (Array.isArray(data?.peers)) {
        const seenPeers = new Set();
        targetPeers = [];
        for (const rawPeer of data.peers.slice(0, 24)) {
          if (typeof rawPeer !== 'string' || !rawPeer.trim()) continue;
          const rawTrimmed = rawPeer.trim();
          if (/^[\\/]{2}/.test(rawTrimmed) || /^[A-Za-z]:(?![\\/])/.test(rawTrimmed)) continue;
          const candAbs = isAbsolute(rawTrimmed) ? resolve(rawTrimmed) : resolve(activeWs, rawTrimmed);
          const candNorm = normPeer(candAbs);
          if (candNorm === activeNorm || seenPeers.has(candNorm)) continue;
          let isDir = false;
          try {
            isDir = isValidWorkspaceDir(candAbs);
          } catch {
            isDir = false;
          }
          if (isDir) {
            seenPeers.add(candNorm);
            targetPeers.push(candAbs);
          }
        }
      }
      if (!targetPeers && typeof data?.addPeer === 'string' && data.addPeer.trim()) {
        const rawAdd = data.addPeer.trim();
        const unsafeRawAdd = /^[\\/]{2}/.test(rawAdd) || /^[A-Za-z]:(?![\\/])/.test(rawAdd);
        const candAbs = unsafeRawAdd ? '' : (isAbsolute(rawAdd) ? resolve(rawAdd) : resolve(activeWs, rawAdd));
        let isDir = false;
        if (candAbs) {
          try {
            isDir = isValidWorkspaceDir(candAbs);
          } catch {
            isDir = false;
          }
        }
        if (!isDir || normPeer(candAbs) === activeNorm) {
          return {
            ok: false,
            error: pickLang(lang, 'Папка репозитория не найдена или совпадает с текущим проектом', 'Repository folder not found or matches current workspace'),
            peers: hub.getFederatedWorkspaces(activeWs),
            stats: hub.getStats(activeWs),
          };
        }
        const existing = hub.getFederatedWorkspaces(activeWs).map((p) => p.path);
        const candNorm = normPeer(candAbs);
        const alreadyLinked = existing.some((p) => normPeer(resolve(activeWs, p)) === candNorm);
        targetPeers = alreadyLinked ? existing : [...existing, candAbs];
      } else if (!targetPeers && typeof data?.removePeer === 'string' && data.removePeer.trim()) {
        const rawRm = data.removePeer.trim();
        const rmAbs = isAbsolute(rawRm) ? resolve(rawRm) : resolve(activeWs, rawRm);
        const rmRawNorm = normPeer(rawRm);
        const rmAbsNorm = normPeer(rmAbs);
        targetPeers = hub
          .getFederatedWorkspaces(activeWs)
          .map((p) => p.path)
          .filter((p) => {
            const pn = normPeer(resolve(activeWs, p));
            return pn !== rmAbsNorm && normPeer(p) !== rmRawNorm;
          });
      }
      if (!targetPeers) targetPeers = hub.getFederatedWorkspaces(activeWs).map((p) => p.path);
      const res = hub.setFederatedWorkspaces(activeWs, targetPeers);
      if (!res || res.ok === false) {
        return {
          ok: false,
          error: res?.error || pickLang(lang, 'Ошибка обновления федерации репозиториев', 'Failed to update repository federation'),
          peers: hub.getFederatedWorkspaces(activeWs),
          stats: hub.getStats(activeWs),
        };
      }
      const nextState = saveState({
        federatedWorkspaces: Array.isArray(res.peers) ? res.peers.map((p) => p.path) : [],
      });
      invalidateReadCaches?.();
      return { ok: true, peers: res.peers, state: nextState, stats: hub.getStats(activeWs) };
    } catch (err) {
      logServerErr('api_knowledge_federation_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка обновления федерации репозиториев', 'Failed to update repository federation') };
    }
  }, 'POST');

  app.api('/api/setup-recommendations', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { recommendProjectSetup } = await import('../../../core/project-setup-recommender.mjs');
      return recommendProjectSetup({ workspaceRoot: activeWs, currentState: curState });
    } catch (err) {
      logServerErr('api_setup_recommendations_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка диагностики стека проекта', 'Setup Doctor analysis failed') };
    }
  }, 'GET');

  app.api('/api/setup-recommendations/apply', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const kind = typeof data?.kind === 'string' ? data.kind.trim().toLowerCase() : '';
      const { recommendProjectSetup } = await import('../../../core/project-setup-recommender.mjs');
      const rec = recommendProjectSetup({ workspaceRoot: activeWs, currentState: curState });
      let applied = false;
      let detail = '';

      let alreadyExists = false;
      if (kind === 'hook_profile') {
        const patch = {
          hookProfile: rec.recommendedHookProfile || 'standard',
          ...(rec.recommendedToggles && typeof rec.recommendedToggles === 'object' ? rec.recommendedToggles : {}),
        };
        saveState(patch);
        applied = true;
        detail = pickLang(lang, `Применён профиль хуков ${patch.hookProfile}`, `Applied hook profile ${patch.hookProfile}`);
      } else if (kind === 'agentignore') {
        const outPath = join(activeWs, '.agentignore');
        try {
          withFileLockSync(outPath, () => {
            try {
              if (lstatSync(outPath).isSymbolicLink()) {
                throw new Error(pickLang(lang, 'Отказ перезаписи символической ссылки .agentignore', 'Refusing symlink overwrite for .agentignore'));
              }
            } catch (statErr) {
              if (statErr?.code !== 'ENOENT') throw statErr;
            }
            writeFileSync(outPath, '.env*\nsecrets/\n*.pem\n*.key\n', {
              encoding: 'utf8',
              flag: data?.overwrite ? 'w' : 'wx',
            });
          });
        } catch (wErr) {
          if (wErr?.code !== 'EEXIST') throw wErr;
          alreadyExists = true;
        }
        applied = true;
        detail = alreadyExists
          ? pickLang(lang, '.agentignore уже существует (без перезаписи)', '.agentignore already exists (not overwritten)')
          : pickLang(lang, 'Создан файл .agentignore (UTF-8)', 'Created .agentignore (UTF-8)');
      } else if (kind === 'design_md') {
        const { generateDesignMdFromCode } = await import('../../../skills/ui-ux-design-system/scripts/extract-design-md.mjs');
        const mdRes = generateDesignMdFromCode(activeWs, { write: true, overwrite: Boolean(data?.overwrite) });
        applied = Boolean(mdRes?.ok);
        detail = mdRes?.ok
          ? pickLang(lang, 'Сгенерирован DESIGN.md', 'Generated DESIGN.md')
          : (mdRes?.reason || mdRes?.error || pickLang(lang, 'Не удалось создать DESIGN.md', 'Failed to generate DESIGN.md'));
      } else if (kind === 'gates_md') {
        const { initAcceptanceGatesMarkdown } = await import('../../../core/completion-gates.mjs');
        const gRes = initAcceptanceGatesMarkdown(activeWs, { overwrite: Boolean(data?.overwrite), lang });
        applied = Boolean(gRes?.ok || gRes?.exists);
        detail = gRes?.ok
          ? pickLang(lang, 'Создан журнал GATES.md', 'Created GATES.md checklist')
          : (gRes?.reason || pickLang(lang, 'GATES.md уже существует', 'GATES.md already exists'));
      } else {
        return { ok: false, error: pickLang(lang, 'Неизвестный тип рекомендации Setup Doctor', 'Unknown Setup Doctor recommendation kind') };
      }

      if (applied) invalidateReadCaches?.();
      const freshRec = recommendProjectSetup({ workspaceRoot: activeWs, currentState: loadState() });
      return {
        ok: applied,
        applied,
        kind,
        detail,
        ...(kind === 'agentignore' ? { exists: true, alreadyExists } : {}),
        recommendation: freshRec,
        state: loadState(),
      };
    } catch (err) {
      logServerErr('api_setup_recommendations_apply_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка применения рекомендации Setup Doctor', 'Failed to apply Setup Doctor recommendation') };
    }
  }, 'POST');

  app.api('/api/health-doctor', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { diagnoseRuntimeHealth } = await import('../../../core/health-doctor.mjs');
      const [gpuStatus, ramStatus, worktrees] = await Promise.all([
        safeGetGpuStatus({ force: true, autoStartIfOffline: true }),
        safeGetRamCacheStatus(curState),
        safeListShadowWorktrees(activeWs),
      ]);
      return diagnoseRuntimeHealth({
        workspaceRoot: activeWs,
        state: curState,
        gpuStatus,
        ramStatus,
        worktrees,
      });
    } catch (err) {
      logServerErr('api_health_doctor_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка Health-Doctor', 'Health-Doctor diagnostics failed') };
    }
  }, 'GET');

  app.api('/api/health-doctor/fix', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const fixAction = typeof data?.fixAction === 'string' ? data.fixAction.trim() : 'fix_all';
      const { diagnoseRuntimeHealth, applyHealthDoctorFix } = await import('../../../core/health-doctor.mjs');
      const [gpuStatus, ramStatus, worktrees] = await Promise.all([
        safeGetGpuStatus({ force: true }),
        safeGetRamCacheStatus(curState),
        safeListShadowWorktrees(activeWs),
      ]);
      const fixRes = await applyHealthDoctorFix({
        fixAction,
        workspaceRoot: activeWs,
        state: curState,
        gpuStatus,
        ramStatus,
        worktrees,
        saveStateFn: (patch) => saveState(patch),
        startOllamaFn: async () => {
          const mod = await getLocalGpuMod();
          if (!mod || typeof mod.ensureOllamaRunning !== 'function') return { ok: false, error: 'GPU module unavailable' };
          invalidateGpuStatusPanelCache();
          return mod.ensureOllamaRunning();
        },
        warmRamFn: async (wsRoot) => {
          const targetWs = wsRoot || activeWs;
          const daemonRes = await postRamDaemonJson('/warm', { wsPath: targetWs }, 20000);
          if (daemonRes && daemonRes.ok) return daemonRes;
          return {
            ok: false,
            filesLoaded: 0,
            filesCached: 0,
            error: daemonRes?.error || 'daemon-offline',
          };
        },
        pruneWorktreesFn: async (orphans) => {
          const mod = await getShadowWorktreeMod();
          if (!mod || typeof mod.discardShadowWorktree !== 'function') return { pruned: 0 };
          let pruned = 0;
          for (const ow of orphans) {
            try {
              const r = mod.discardShadowWorktree({ id: ow.id, workspaceRoot: activeWs, lang });
              if (r?.ok) pruned += 1;
            } catch (pruneErr) {
              logServerErr('health_doctor_prune_worktree_failed', pruneErr);
            }
          }
          return { pruned };
        },
      });
      if (!fixRes.ok) return fixRes;
      invalidateGpuStatusPanelCache();
      invalidateRamCacheStatusCache();
      invalidateGuardPulseCache('', ['env']);
      invalidateReadCaches?.();
      const afterState = loadState();
      const freshGpu = await safeGetGpuStatus({ force: Boolean(afterState?.gpuEnabled) });
      const [freshRam, freshWts] = await Promise.all([
        safeGetRamCacheStatus(afterState, { timeoutMs: 2500 }),
        safeListShadowWorktrees(activeWs),
      ]);
      const health = diagnoseRuntimeHealth({
        workspaceRoot: activeWs,
        state: afterState,
        gpuStatus: freshGpu,
        ramStatus: freshRam,
        worktrees: freshWts,
      });
      return { ...fixRes, health, state: afterState };
    } catch (err) {
      logServerErr('api_health_doctor_fix_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка авто-исправления Health-Doctor', 'Health-Doctor auto-fix failed') };
    }
  }, 'POST');

  app.api('/api/skills/search', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { searchSkillsCatalog } = await import('../../../core/skill-registry-bridge.mjs');
      return await searchSkillsCatalog({
        query: typeof data?.query === 'string' ? data.query : '',
        workspaceRoot: activeWs,
        includeRemote: data?.includeRemote !== false,
        limit: clampFiniteInt(data?.limit, 1, 50, 8),
        lang,
      });
    } catch (err) {
      logServerErr('api_skills_search_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка поиска навыков', 'Skill search failed'), localMatches: [], remoteMatches: [] };
    }
  }, 'POST');

  app.api('/api/skills/import', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { importSkillFromSource } = await import('../../../core/skill-registry-bridge.mjs');
      const res = await importSkillFromSource({
        source: typeof data?.source === 'string' ? data.source : '',
        slug: typeof data?.slug === 'string' ? data.slug : '',
        force: Boolean(data?.force),
        dryRun: Boolean(data?.dryRun),
        lang,
      });
      if (panelRuntime?.discoverSkillsCache) {
        panelRuntime.discoverSkillsCache.ts = 0;
      }
      invalidateReadCaches?.();
      return {
        ...res,
        skills: discoverSkills(activeWs),
      };
    } catch (err) {
      logServerErr('api_skills_import_failed', err);
      return { ok: false, installed: false, error: err?.message || pickLang(lang, 'Ошибка карантинного импорта навыка', 'Skill quarantine import failed') };
    }
  }, 'POST');

  app.api('/api/instincts', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub || typeof hub.listInstincts !== 'function') {
        return { ok: false, error: 'Knowledge hub unavailable', items: [] };
      }
      const includePromoted = data?.all === '1' || data?.all === true || data?.all === 'true';
      const listed = hub.listInstincts({ workspaceRoot: activeWs, includePromoted, minConfidence: 0.1, limit: 30 });
      return { ok: true, items: listed.items || [], stats: hub.getStats(activeWs) };
    } catch (err) {
      logServerErr('api_instincts_get_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка чтения инстинктов', 'Failed to read instincts'), items: [] };
    }
  }, 'GET');

  app.api('/api/instincts/promote', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub) return { ok: false, error: 'Knowledge hub unavailable' };
      const { promoteInstinctToSkill } = await import('../../../core/skill-crystallizer.mjs');
      const res = promoteInstinctToSkill({
        instinctId: typeof data?.id === 'string' ? data.id : '',
        workspaceRoot: activeWs,
        skillSlug: typeof data?.skillSlug === 'string' ? data.skillSlug : '',
        hub,
        lang,
      });
      if (!res.ok) return res;
      invalidateGuardPulseCache(activeWs, ['fast']);
      if (panelRuntime?.discoverSkillsCache) {
        panelRuntime.discoverSkillsCache.ts = 0;
      }
      invalidateReadCaches?.();
      const listed = hub.listInstincts({ workspaceRoot: activeWs, includePromoted: false, minConfidence: 0.1, limit: 30 });
      return { ...res, items: listed.items || [], stats: hub.getStats(activeWs) };
    } catch (err) {
      logServerErr('api_instincts_promote_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка повышения инстинкта в навык', 'Failed to promote instinct to skill') };
    }
  }, 'POST');

  app.api('/api/instincts/evolve-all', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub) return { ok: false, error: 'Knowledge hub unavailable' };
      const { evolveReadyInstincts } = await import('../../../core/skill-crystallizer.mjs');
      const res = evolveReadyInstincts({
        workspaceRoot: activeWs,
        hub,
        lang,
      });
      invalidateGuardPulseCache(activeWs, ['fast']);
      if (panelRuntime?.discoverSkillsCache) {
        panelRuntime.discoverSkillsCache.ts = 0;
      }
      invalidateReadCaches?.();
      const listed = hub.listInstincts({ workspaceRoot: activeWs, includePromoted: false, minConfidence: 0.1, limit: 30 });
      const guardPulse = await safeGetGuardPulse(activeWs, curState, { forceFast: true });
      return {
        ...res,
        promotedCount: Array.isArray(res?.promoted) ? res.promoted.length : 0,
        items: listed.items || [],
        stats: hub.getStats(activeWs),
        guardPulse,
      };
    } catch (err) {
      logServerErr('api_instincts_evolve_all_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка пакетного создания навыков из инстинктов', 'Failed to evolve ready instincts') };
    }
  }, 'POST');

  app.api('/api/instincts/delete', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub || typeof hub.deleteInstinct !== 'function') {
        return { ok: false, error: 'Knowledge hub unavailable', items: [] };
      }
      const delRes = hub.deleteInstinct({
        id: typeof data?.id === 'string' ? data.id : '',
        workspaceRoot: activeWs,
      });
      invalidateGuardPulseCache(activeWs, ['fast']);
      invalidateReadCaches?.();
      const listed = hub.listInstincts({ workspaceRoot: activeWs, includePromoted: false, minConfidence: 0.1, limit: 30 });
      return { ...delRes, ok: Boolean(delRes?.ok), items: listed.items || [], stats: hub.getStats(activeWs) };
    } catch (err) {
      logServerErr('api_instincts_delete_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка удаления инстинкта', 'Failed to delete instinct'), items: [] };
    }
  }, 'POST');

  app.api('/api/knowledge/episodes', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getKnowledgeHubMod();
      const hub = mod?.knowledgeHub;
      if (!hub || typeof hub.searchSessionEpisodes !== 'function') {
        return { ok: false, error: 'Knowledge hub unavailable', items: [] };
      }
      const res = hub.searchSessionEpisodes({
        workspaceRoot: activeWs,
        query: typeof data?.query === 'string' ? data.query : '',
        limit: clampFiniteInt(data?.limit, 1, 100, 15),
      });
      return { ok: true, items: res.items || [], stats: hub.getStats(activeWs) };
    } catch (err) {
      logServerErr('api_knowledge_episodes_failed', err);
      const lang = normalizeLang(loadState()?.uiLanguage, 'en');
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка чтения эпизодов памяти', 'Failed to read memory episodes'), items: [] };
    }
  }, 'GET');
}
