import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

export const requiredSteps = ['preflight', 'publish', 'native', 'activation', 'temporal', 'move-back'];
export const deferred = ['timers', 'approvals', 'schedules', 'SSE history', 'in-flight migration', 'parity', 'production readiness'];

export function flowEvidence(report) {
  for (const step of requiredSteps) assert.equal(report.steps?.[step], 'passed', `EVIDENCE_STEP_NOT_PASSED:${step}`);
  assert.ok(Object.values(report.steps).every(value => value === 'passed'), 'EVIDENCE_STEP_SKIPPED');
  assert.match(report.commit, /^[a-f0-9]{40}$/);
  assert.ok(Number.isFinite(Date.parse(report.time)));
  assert.ok(Number.isInteger(report.cohortVersion) && report.cohortVersion > 0, 'COHORT_VERSION_REQUIRED');
  assert.equal(report.native.status, 'Completed');
  assert.equal(report.native.backend, 'native');
  assert.equal(report.temporal.status, 'Completed');
  assert.equal(report.temporal.backend, 'temporal');
  for (const value of [report.native.executionId, report.native.runId, report.temporal.executionId, report.temporal.runId, report.activationId]) assert.ok(value);
  // Allowlist evidence fields: never copy credentials, definitions, inputs or outputs.
  const run = value => ({ executionId: value.executionId, runId: value.runId, status: value.status, backend: value.backend });
  return { commit: report.commit, time: report.time,
    workspaceId: report.workspaceId, cohortVersion: report.cohortVersion, steps: Object.fromEntries(requiredSteps.map(step => [step, report.steps[step]])), native: run(report.native), temporal: run(report.temporal),
    activationId: report.activationId, notTested: deferred };
}

export async function writeFlowEvidence(path, report) {
  const evidence = flowEvidence(report);
  await writeFile(path, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
}
