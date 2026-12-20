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
  let mutated = false;
  let primaryFailure;
  try {
    mutated = true;
    await step('knative', async () => {
      await driver.moveBack();
      for (const workload of workloads) {
        const fn = await driver.deploySource(workload);
        report.functions.push({ workload: workload.name, ...fn, expected: workload.expected,
          before: await driver.invoke(fn, workload.input) });
      }
    });
    await step('deploy-components', async () => {
      for (const fn of report.functions) Object.assign(fn, await driver.deployComponent(fn));
    });
    await step('move', () => driver.move());
    await step('native', async () => {
      for (const fn of report.functions) {
        fn.after = await driver.invoke(fn, workloads.find(w => w.name === fn.workload).input);
        assert.equal(fn.after.backend, 'native', 'NATIVE_ACTIVATION_REQUIRED');
        assert.deepEqual(fn.after.result, fn.before.result, 'NATIVE_RESULT_MISMATCH');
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
