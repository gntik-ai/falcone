import { warmNativeInvocation } from '../../scripts/lib/python-invocation-warmup.mjs';
import assert from 'node:assert/strict';
import { workloadNames, writeEvidence } from './python-alpha-evidence.mjs';

// The live driver and unit doubles share the same fail-closed orchestration.
export async function runPythonAlphaJourney(config, driver, options = {}) {
  const report = { commit: config.commit, time: new Date().toISOString(), tenantId: config.tenantId,
    workspaceId: config.workspaceId, namedWorkspaceId: config.namedWorkspaceId, steps: {}, functions: [], namedFunctions: [] };
  const step = async (name, operation) => {
    options.onStep?.(name);
    const value = await operation();
    report.steps[name] = 'passed';
    return value;
  };
  await step('preflight', () => driver.preflight());
  const workloads = await step('owner-workloads', () => driver.workloads());
  assert.deepEqual(workloads.map(w => w.name).sort(), [...workloadNames].sort(), 'OWNER_WORKLOAD_EVIDENCE_MISSING');
  const knativeAvailable = config.knativeAvailable !== false;
  report.legacyBaseline = knativeAvailable ? 'knative' : 'absent: installation declares no Knative';
  report.comparison = knativeAvailable ? 'knative-and-owner-expected' : 'owner-expected';
  let mutated = false;
  let primaryFailure;
  try {
    mutated = true;
    await step(knativeAvailable ? 'knative' : 'no-legacy-baseline', async () => {
      await driver.moveBack();
      for (const workload of workloads) {
        const fn = await driver.deploySource(workload);
        report.functions.push({ workload: workload.name, ...fn, expected: workload.expected,
          before: knativeAvailable ? await driver.invoke(fn, workload.input) : null });
      }
    });
    await step('deploy-components', async () => {
      for (const fn of report.functions) Object.assign(fn, await driver.deployComponent(fn));
    });
    report.move = await step('move', () => driver.move());
    await step('native', async () => {
      for (const fn of report.functions) {
        const warmed = await warmNativeInvocation(() => driver.invoke(fn, workloads.find(w => w.name === fn.workload).input));
        fn.after = warmed.value; fn.warmup = warmed.warmup;
        assert.equal(fn.after.backend, 'native', 'NATIVE_ACTIVATION_REQUIRED');
        assert.equal(fn.after.status, 'success', 'NATIVE_ACTIVATION_FAILED');
        if (knativeAvailable) assert.deepEqual(fn.after.result, fn.before.result, 'NATIVE_RESULT_MISMATCH');
        assert.deepEqual(fn.after.result, fn.expected, 'OWNER_EXPECTED_RESULT_MISMATCH');
      }
    });
    report.namedFunctions = await step('named-dry-run', () => driver.namedDryRun());
    await step('function-smoke', () => driver.smoke('function'));
    await step('workflow-smoke', () => driver.smoke('workflow'));
  } catch (error) {
    options.onFailure?.();
    primaryFailure = error;
    throw error;
  } finally {
    if (mutated) {
      try {
        report.rollback = await step('move-back', () => driver.moveBack());
        report.rollbackVerification = knativeAvailable ? 'invocation' : 'selection-only';
      } catch (rollbackFailure) {
        if (primaryFailure) {
          throw new AggregateError([primaryFailure, rollbackFailure],
            `${primaryFailure.message}; MOVE_BACK_FAILED: ${rollbackFailure.message}`, { cause: primaryFailure });
        }
        throw rollbackFailure;
      }
    }
  }
  if (!options.inMemory) await writeEvidence(config.evidencePath, report);
  return report;
}
