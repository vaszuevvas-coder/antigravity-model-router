import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const GUARD_DOCK_PATH = path.resolve(REPO_ROOT, 'sidecars/panel/ui-src/js/04b-guard-dock.js');

function readGuardDockSource() {
  return fs.readFileSync(GUARD_DOCK_PATH, 'utf8');
}

function createGuardDockSandbox(overrides = {}) {
  const src = readGuardDockSource();
  const listeners = new Map();
  const elements = new Map();
  const doc = {
    body: { getAttribute: () => 'full' },
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => listeners.set(ev, fn),
  };

  const sandbox = {
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    Date,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    console: { error: () => {}, warn: () => {}, log: () => {} },
    document: doc,
    _lastNormalizedSentinelFindings: [],
    _lastSentinelAlertCounts: { errs: 0, warns: 0, bugbot: 0 },
    _latestWiretapFault: null,
    _sentinelActionBusy: false,
    currentState: {},
    lastPayloadCache: {},
    L: (_ru, en) => en,
    isRu: () => false,
    flashStatus: () => {},
    renderSentinelStatus: () => {},
    renderWiretapAndQuota: () => {},
    renderProjectInstinctsList: () => {},
    syncFullLeftRailStickyOffset: () => {},
    refreshAll: () => {},
    panelFetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    ...overrides,
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    src +
      '\n' +
      'this.__gd = {\n' +
      '  gdApplyBadge,\n' +
      '  gdGetComputedBuckets,\n' +
      '  gdBuildTabTooltip,\n' +
      '  gdBuildDrawerModel,\n' +
      '  renderGuardDock,\n' +
      '  resetGuardDockTransientState,\n' +
      '  runGuardAudit,\n' +
      '  refreshGuardPulseSilent,\n' +
      '  evolveAllInstinctsFromDock,\n' +
      '  getLastPulse: () => _lastGuardPulse,\n' +
      '  setLastPulse: (p) => { _lastGuardPulse = p; },\n' +
      '  getActiveTab: () => _gdActiveTab,\n' +
      '  getPulseReqSeq: () => _gdPulseReqSeq,\n' +
      '  getAuditBusy: () => _gdAuditBusy,\n' +
      '  getEvolveBusy: () => (typeof _gdEvolveBusy !== "undefined" ? _gdEvolveBusy : undefined),\n' +
      '};',
    ctx,
  );

  return { ctx, gd: ctx.__gd, elements };
}

test('AUD-1026: gdApplyBadge shows is-warn/is-err with "!" when count is 0 and severity is warn/err', () => {
  const { gd, elements } = createGuardDockSandbox();

  const warnEl = { className: 'gd-rail-badge is-ok', textContent: '' };
  gd.gdApplyBadge(warnEl, 0, 'warn');
  assert.match(warnEl.className, /\bis-warn\b/);
  assert.doesNotMatch(warnEl.className, /\bis-ok\b/);
  assert.equal(warnEl.textContent, '!');

  const errEl = { className: 'gd-rail-badge is-ok', textContent: '' };
  gd.gdApplyBadge(errEl, 0, 'err');
  assert.match(errEl.className, /\bis-err\b/);
  assert.doesNotMatch(errEl.className, /\bis-ok\b/);
  assert.equal(errEl.textContent, '!');

  const okEl = { className: 'gd-rail-badge is-warn', textContent: '!' };
  gd.gdApplyBadge(okEl, 0, 'ok');
  assert.match(okEl.className, /\bis-ok\b/);
  assert.equal(okEl.textContent, '');

  const infoZeroEl = { className: 'gd-rail-badge is-warn', textContent: '!' };
  gd.gdApplyBadge(infoZeroEl, 0, 'info');
  assert.match(infoZeroEl.className, /\bis-ok\b/);
  assert.equal(infoZeroEl.textContent, '');

  // End-to-end renderGuardDock with failed Shield & Env collectors
  const shieldBadge = { className: 'gd-rail-badge is-ok', textContent: '' };
  const envBadge = { className: 'gd-rail-badge is-ok', textContent: '' };
  elements.set('gdFullBadge-shield', shieldBadge);
  elements.set('gdFullBadge-env', envBadge);

  gd.renderGuardDock({
    shield: { checked: false, score: 0, grade: '?', count: 0, criticalHighCount: 0, severity: 'warn', error: 'AgentShield crashed', findings: [] },
    env: { count: 0, severity: 'warn', doctorCount: 0, doctorScore: 0, doctorError: true, error: 'Health-Doctor crashed', doctorIssues: [], gatesExists: false, gatesTotal: 0, gatesUnmetCount: 0, gatesItems: [], debtTotal: 0, debtNoTriggerCount: 0, debtItems: [] },
  });

  assert.match(shieldBadge.className, /\bis-warn\b/, 'Failed Shield check must render is-warn badge, not is-ok');
  assert.equal(shieldBadge.textContent, '!');
  assert.match(envBadge.className, /\bis-warn\b/, 'Failed Env check must render is-warn badge, not is-ok');
  assert.equal(envBadge.textContent, '!');
});

test('AUD-1027: Env tab tooltip and drawer primary action handle doctorError/error instead of reporting clean or offering + GATES.md', () => {
  const { gd } = createGuardDockSandbox();

  gd.setLastPulse({
    env: {
      count: 0,
      severity: 'warn',
      doctorCount: 0,
      doctorScore: 0,
      doctorError: true,
      error: 'Health check failed',
      doctorIssues: [],
      gatesExists: false,
      gatesTotal: 0,
      gatesUnmetCount: 0,
      gatesItems: [],
      debtTotal: 0,
      debtNoTriggerCount: 0,
      debtItems: [],
    },
  });

  const failedBuckets = gd.gdGetComputedBuckets();
  const failedTip = gd.gdBuildTabTooltip('env', failedBuckets);
  assert.match(failedTip, /failed|retry/i, 'Tooltip must signal Health-Doctor failure');
  assert.doesNotMatch(failedTip, /clean/i, 'Tooltip must not claim Env is clean on doctorError');

  const failedModel = gd.gdBuildDrawerModel('env', 'full', failedBuckets);
  assert.equal(failedModel.tone, 'warn');
  assert.match(failedModel.primaryBtn, /data-action="runGuardAudit"/, 'Primary button must trigger Check (runGuardAudit)');
  assert.match(failedModel.primaryBtn, /data-arg="env"/);
  assert.doesNotMatch(failedModel.primaryBtn, /initGatesFromDock/, 'Primary button must not offer + GATES.md when collector errored');

  // Healthy Env without GATES.md must still offer + GATES.md and clean tooltip
  gd.setLastPulse({
    env: {
      count: 0,
      severity: 'ok',
      doctorCount: 0,
      doctorScore: 100,
      doctorIssues: [],
      gatesExists: false,
      gatesTotal: 0,
      gatesUnmetCount: 0,
      gatesItems: [],
      debtTotal: 0,
      debtNoTriggerCount: 0,
      debtItems: [],
    },
  });
  const okBuckets = gd.gdGetComputedBuckets();
  assert.match(gd.gdBuildTabTooltip('env', okBuckets), /clean/i);
  const okModel = gd.gdBuildDrawerModel('env', 'full', okBuckets);
  assert.match(okModel.primaryBtn, /data-action="initGatesFromDock"/);
});

test('AUD-1028: runGuardAudit invalidates in-flight telemetry polls and blocks mid-flight refreshGuardPulseSilent from overwriting fresh audit', async () => {
  let resolveAudit;
  let resolveSilent;
  const auditPending = new Promise((r) => { resolveAudit = r; });
  const silentPending = new Promise((r) => { resolveSilent = r; });

  const freshPulse = { shield: { checked: true, score: 100, grade: 'A', count: 0, severity: 'ok', findings: [] } };
  const stalePulse = { shield: { checked: true, score: 40, grade: 'F', count: 5, severity: 'err', findings: [] } };

  let invalidateCalls = 0;
  const { ctx, gd } = createGuardDockSandbox({
    invalidateInFlightTelemetryPoll: () => { invalidateCalls += 1; },
    panelFetch: async (url) => {
      if (String(url).startsWith('/api/guard-audit')) {
        await auditPending;
        return { ok: true, json: async () => ({ ok: true, guardPulse: freshPulse }) };
      }
      if (String(url).startsWith('/api/guard-pulse')) {
        await silentPending;
        return { ok: true, json: async () => ({ ok: true, guardPulse: stalePulse }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  // Start runGuardAudit first
  const pAudit = gd.runGuardAudit('shield');
  assert.ok(invalidateCalls >= 1, 'runGuardAudit must invalidate in-flight telemetry polls on start');
  const invalidateAfterStart = invalidateCalls;

  // A silent guard-pulse fetch starts WHILE /api/guard-audit is in-flight (acquires a newer reqSeq)
  const pSilent = gd.refreshGuardPulseSilent(false);

  // Audit finishes first and applies freshPulse
  resolveAudit();
  await pAudit;
  assert.ok(invalidateCalls > invalidateAfterStart, 'runGuardAudit must invalidate in-flight telemetry polls again before applying result');
  assert.deepEqual(gd.getLastPulse(), freshPulse);
  assert.deepEqual(ctx.lastPayloadCache.guardPulse, freshPulse);

  // Slower mid-flight silent pulse resolves afterwards with stale pre-audit data
  resolveSilent();
  await pSilent;
  assert.deepEqual(gd.getLastPulse(), freshPulse, 'Mid-flight refreshGuardPulseSilent must not overwrite fresh audit pulse');
  assert.deepEqual(ctx.lastPayloadCache.guardPulse, freshPulse, 'Mid-flight refreshGuardPulseSilent must not overwrite lastPayloadCache.guardPulse');
});

test('AUD-1030: evolveAllInstinctsFromDock guards double-clicks, invalidates telemetry/pulse races, and resets busy state', async () => {
  let resolveEvolve;
  let resolveSilent;
  let evolveCalls = 0;
  let invalidateCalls = 0;
  const evolvePending = new Promise((r) => { resolveEvolve = r; });
  const silentPending = new Promise((r) => { resolveSilent = r; });

  const cleanInstinctsPulse = { instincts: { total: 2, readyCount: 0, count: 0, severity: 'ok', items: [] } };
  const staleInstinctsPulse = { instincts: { total: 2, readyCount: 2, count: 2, severity: 'info', items: [] } };

  const { ctx, gd } = createGuardDockSandbox({
    invalidateInFlightTelemetryPoll: () => { invalidateCalls += 1; },
    panelFetch: async (url) => {
      if (String(url).startsWith('/api/instincts/evolve-all')) {
        evolveCalls += 1;
        await evolvePending;
        return { ok: true, json: async () => ({ ok: true, promotedCount: 2, guardPulse: cleanInstinctsPulse }) };
      }
      if (String(url).startsWith('/api/guard-pulse')) {
        await silentPending;
        return { ok: true, json: async () => ({ ok: true, guardPulse: staleInstinctsPulse }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  // Double-click evolveAllInstinctsFromDock concurrently
  const p1 = gd.evolveAllInstinctsFromDock();
  const p2 = gd.evolveAllInstinctsFromDock();
  assert.equal(evolveCalls, 1, 'Double-click must not dispatch duplicate /api/instincts/evolve-all POSTs');
  assert.equal(gd.getEvolveBusy(), true, 'Busy flag must be true while evolve-all is in-flight');
  assert.ok(invalidateCalls >= 1, 'evolveAllInstinctsFromDock must invalidate in-flight telemetry polls on start');

  // Drawer model while busy should render disabled button
  gd.setLastPulse(staleInstinctsPulse);
  const busyModel = gd.gdBuildDrawerModel('instincts', 'full', gd.gdGetComputedBuckets());
  assert.match(busyModel.primaryBtn, /\bdisabled\b/, 'Instincts primary button must be disabled while evolve-all is busy');

  // Mid-flight silent guard-pulse starts before evolve finishes
  const pSilent = gd.refreshGuardPulseSilent(false);
  const invalidateBeforeResolve = invalidateCalls;

  resolveEvolve();
  await Promise.all([p1, p2]);
  assert.equal(gd.getEvolveBusy(), false, 'Busy flag must reset after evolve-all completes');
  assert.ok(invalidateCalls > invalidateBeforeResolve, 'evolveAllInstinctsFromDock must invalidate telemetry again before applying result');
  assert.deepEqual(gd.getLastPulse(), cleanInstinctsPulse);

  // Stale silent pulse resolves after evolve -> must be discarded
  resolveSilent();
  await pSilent;
  assert.deepEqual(gd.getLastPulse(), cleanInstinctsPulse, 'Stale refreshGuardPulseSilent must not restore pre-evolution instincts');
  assert.deepEqual(ctx.lastPayloadCache.guardPulse, cleanInstinctsPulse);

  // Verify resetGuardDockTransientState clears busy flag mid-flight and old request cannot clear new workspace's busy flag
  let resolveWsA;
  let resolveWsB;
  let wsCall = 0;
  const { gd: gd2 } = createGuardDockSandbox({
    panelFetch: async (url) => {
      if (String(url).startsWith('/api/instincts/evolve-all')) {
        wsCall += 1;
        if (wsCall === 1) {
          await new Promise((r) => { resolveWsA = r; });
        } else {
          await new Promise((r) => { resolveWsB = r; });
        }
        return { ok: true, json: async () => ({ ok: true, promotedCount: 1, guardPulse: cleanInstinctsPulse }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  const pWsA = gd2.evolveAllInstinctsFromDock();
  assert.equal(gd2.getEvolveBusy(), true);
  gd2.resetGuardDockTransientState();
  assert.equal(gd2.getEvolveBusy(), false, 'resetGuardDockTransientState must reset evolve busy flag');

  const pWsB = gd2.evolveAllInstinctsFromDock();
  assert.equal(gd2.getEvolveBusy(), true);
  resolveWsA();
  await pWsA;
  assert.equal(gd2.getEvolveBusy(), true, 'Stale workspace evolve completion must not clear new workspace busy flag');
  resolveWsB();
  await pWsB;
  assert.equal(gd2.getEvolveBusy(), false);
});
