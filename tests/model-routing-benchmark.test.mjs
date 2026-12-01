import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

registerSuiteLifecycle(test);

import {
  BENCHMARK_CASES,
  runRoutingBenchmark,
} from '../scripts/benchmark-model-routing.mjs';
import { HOLDOUT_CASES } from '../scripts/holdout-benchmark.mjs';

test('Model routing calibration benchmark: 96 RU/EN prompts, 504 selector combos, Bayesian general guard, AGENTS bias & E2E PreInvocation', async () => {
  assert.ok(BENCHMARK_CASES.length >= 90, `Expected >= 90 benchmark cases, got ${BENCHMARK_CASES.length}`);

  const categories = new Set(BENCHMARK_CASES.map((c) => c.category));
  for (const reqCat of [
    'read_only',
    'small_s',
    'routine_m',
    'wide_routine',
    'narrow_deep',
    'integrated_ml',
    'arch_critical_xl',
    'traps_edge',
  ]) {
    assert.ok(categories.has(reqCat), `Missing benchmark category: ${reqCat}`);
  }
  assert.ok(BENCHMARK_CASES.some((c) => c.lang === 'ru'));
  assert.ok(BENCHMARK_CASES.some((c) => c.lang === 'en'));

  const report = await runRoutingBenchmark();
  const { summary, selectorMatrix, rulesBias, preInvocationSpots, failures } = report;

  assert.ok(
    summary.accuracyPct >= 90,
    `Expected routing accuracy >= 90%, got ${summary.accuracyPct}% (failures: ${failures.map((f) => `${f.id}:${f.verdict}`).join(', ')})`
  );
  assert.ok(
    summary.overProvisioningPct <= 6,
    `Expected over-provisioning <= 6%, got ${summary.overProvisioningPct}%`
  );
  assert.equal(
    summary.underProvisioningPct,
    0,
    `Expected 0% under-provisioning, got ${summary.underProvisioningPct}% (${failures.filter((f) => f.verdict === 'UNDER').map((f) => f.id).join(', ')})`
  );
  assert.equal(summary.bayesianLeakCount, 0, 'Bayesian LCB must never escalate routine "general" / tests / scripts tasks');
  assert.equal(summary.orchCreepOnSMCount, 0, 'S and routine M prompts must not push Orchestrator (Neon · Средний)');

  assert.equal(
    selectorMatrix.violationCount,
    0,
    `Selector matrix must have 0 violations, got ${selectorMatrix.violationCount}: ${JSON.stringify(selectorMatrix.byKind)}`
  );
  assert.equal(selectorMatrix.tinySOrchMentions, 0, 'tiny_s must not mention Orchestrator (Neon · Средний)');
  assert.equal(selectorMatrix.routineMOrchMentions, 0, 'routine_m must not mention Orchestrator (Neon · Средний)');
  assert.equal(selectorMatrix.tipOrchAheadOfHydrogen, 0, 'Tips on S/routine M must not put Orchestrator ahead of Hydrogen');

  assert.equal(
    rulesBias.length,
    0,
    `Static rules/model-profile bias audit must be clean, got: ${rulesBias.map((b) => b.kind).join(', ')}`
  );

  // End-to-end PreInvocation spot-checks
  const byId = Object.fromEntries(preInvocationSpots.map((s) => [s.id, s]));
  assert.match(byId.e2e_01_github_release.triageLine, /~M\)/);
  assert.match(byId.e2e_01_github_release.triageLine, /Optimal: Hydrogen · Средний\/Высокий\]/);
  assert.doesNotMatch(byId.e2e_01_github_release.triageLine, /Orchestrator \(Neon · Средний/);
  assert.equal(byId.e2e_01_github_release.bayesLine, '');

  assert.match(byId.e2e_02_typo_security_guard.triageLine, /~S\)/);
  assert.match(byId.e2e_02_typo_security_guard.triageLine, /Optimal: Hydrogen · Средний/);
  assert.match(byId.e2e_02_typo_security_guard.selectorLine, /Совет по квоте/);
  assert.equal(byId.e2e_02_typo_security_guard.bayesLine, '');

  assert.equal(byId.e2e_03_show_status.isReadOnlyOut, true);
  assert.equal(byId.e2e_03_show_status.hasGate, false);
  assert.equal(byId.e2e_03_show_status.bayesLine, '');

  assert.match(byId.e2e_04_ntfs_race_safe_json.triageLine, /~L\)/);
  assert.match(byId.e2e_04_ntfs_race_safe_json.selectorLine, /Совет по режиму/);
  assert.match(byId.e2e_04_ntfs_race_safe_json.selectorLine, /прямой Neon · Сверхвысокий или Carbon · Высокий/);
});

test('Model routing blind holdout benchmark: 96 unseen RU/EN prompts across diverse stacks', async () => {
  assert.ok(HOLDOUT_CASES.length >= 90, `Expected >= 90 holdout cases, got ${HOLDOUT_CASES.length}`);

  const report = await runRoutingBenchmark({
    cases: HOLDOUT_CASES,
    includeMatrixAndSpots: false,
  });
  const { summary, failures } = report;

  assert.ok(
    summary.accuracyPct >= 90,
    `Expected holdout accuracy >= 90%, got ${summary.accuracyPct}% (failures: ${failures.map((f) => `${f.id}:${f.verdict}`).join(', ')})`
  );
  assert.ok(
    summary.overProvisioningPct <= 6,
    `Expected holdout over-provisioning <= 6%, got ${summary.overProvisioningPct}%`
  );
  assert.equal(
    summary.underProvisioningPct,
    0,
    `Expected 0% holdout under-provisioning, got ${summary.underProvisioningPct}% (${failures.filter((f) => f.verdict === 'UNDER').map((f) => f.id).join(', ')})`
  );
  assert.equal(summary.bayesianLeakCount, 0, 'Holdout Bayesian LCB must never escalate routine "general"/docs/scripts');
  assert.equal(summary.orchCreepOnSMCount, 0, 'Holdout S and routine M prompts must not push Orchestrator (Neon · Средний)');
});
