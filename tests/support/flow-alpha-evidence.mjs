import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

export const requiredSteps = ['preflight', 'publish', 'select-native', 'warm-function', 'native', 'activation', 'temporal', 'restore-selection', 'move-back'];
export const deferred = ['timers', 'approvals', 'schedules', 'SSE history', 'in-flight migration', 'parity', 'production readiness'];

export const nativeRefusedCodes = new Set([
  'START_REFUSED', 'WRONG_BACKEND', 'WRONG_COHORT', 'ENGINE_RUN_MISSING',
  'NEVER_ENDED', 'UNEXPECTED_END', 'CALL_NEVER_ARRIVED', 'REFUSED_FOR_IDENTITY',
  'REFUSED_FOR_ANOTHER_REASON', 'MORE_THAN_ONE_CALL', 'CHECK_FAILED',
]);

export const rehearsalSteps = ['preflight', 'publish', 'native-refused', 'temporal', 'move-back'];
export function flowRehearsalEvidence(report, validate = true) {
  if (validate) for (const step of rehearsalSteps) assert.equal(report.steps?.[step], 'passed', `EVIDENCE_STEP_NOT_PASSED:${step}`);
  return { rehearsal: true, commit: report.commit, time: report.time, tenantId: report.tenantId,
    workspaceId: report.workspaceId, steps: Object.fromEntries(rehearsalSteps.filter(step => report.steps?.[step] !== undefined).map(step => [step, report.steps[step]])),
    ...(report.nativeRefused ? { nativeRefused: { executionId: report.nativeRefused.executionId, runId: report.nativeRefused.runId,
      backend: report.nativeRefused.backend, cohortVersion: report.nativeRefused.cohortVersion, status: report.nativeRefused.status,
      functionId: report.nativeRefused.functionId, serviceAccountClientId: report.nativeRefused.serviceAccountClientId,
      auditId: report.nativeRefused.auditId, actorId: report.nativeRefused.actorId, code: report.nativeRefused.code, auditStatus: report.nativeRefused.auditStatus } } : {}),
    notTested: ['successful native run', 'Function result', 'proof'] };
}

export function flowEvidence(report) {
  assert.notEqual(report.rehearsal, true, 'REHEARSAL_IS_NOT_PROOF');
  for (const step of requiredSteps) assert.equal(report.steps?.[step], 'passed', `EVIDENCE_STEP_NOT_PASSED:${step}`);
  assert.ok(Object.values(report.steps).every(value => value === 'passed'), 'EVIDENCE_STEP_SKIPPED');
  assert.match(report.commit, /^[a-f0-9]{40}$/);
  assert.ok(Number.isFinite(Date.parse(report.time)));
  assert.ok(Number.isInteger(report.cohortVersion) && report.cohortVersion > 0, 'COHORT_VERSION_REQUIRED');
  assert.equal(report.functionSelection?.selected, 'native', 'FUNCTION_NATIVE_SELECTION_REQUIRED');
  assert.ok(['native', 'knative'].includes(report.functionSelection?.previous), 'FUNCTION_PREVIOUS_SELECTION_REQUIRED');
  assert.equal(report.functionSelection.restored, report.functionSelection.previous, 'FUNCTION_SELECTION_RESTORE_REQUIRED');
  assert.ok(Number.isInteger(report.warmup?.attempts) && report.warmup.attempts > 0, 'WARMUP_ATTEMPTS_REQUIRED');
  assert.ok(Number.isFinite(report.warmup.durationMs) && report.warmup.durationMs >= 0
    && report.warmup.durationMs <= 180000, 'WARMUP_DURATION_INVALID');
  assert.equal(report.native.status, 'Completed');
  assert.equal(report.native.backend, 'native');
  assert.equal(report.temporal.status, 'Completed');
  assert.equal(report.temporal.backend, 'temporal');
  for (const value of [report.native.executionId, report.native.runId, report.temporal.executionId, report.temporal.runId, report.activationId]) assert.ok(value);
  // Allowlist evidence fields: never copy credentials, definitions, inputs or outputs.
  const run = value => ({ executionId: value.executionId, runId: value.runId, status: value.status, backend: value.backend });
  return { commit: report.commit, time: report.time,
    workspaceId: report.workspaceId, cohortVersion: report.cohortVersion, steps: Object.fromEntries(requiredSteps.map(step => [step, report.steps[step]])), native: run(report.native), temporal: run(report.temporal),
    functionSelection: report.functionSelection && { previous: report.functionSelection.previous, selected: report.functionSelection.selected, restored: report.functionSelection.restored },
    warmup: { attempts: report.warmup.attempts, durationMs: report.warmup.durationMs },
    activationId: report.activationId, notTested: deferred };
}

export async function writeFlowEvidence(path, report) {
  const evidence = flowEvidence(report);
  await writeFile(path, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
}

export const nativeSteps = ['preflight', 'select-native', 'warm-function', 'native', 'activation', 'refused', 'list', 'restore-selection'];
export function flowNativeEvidence(report) {
  for (const step of nativeSteps) assert.equal(report.steps?.[step], 'passed', `EVIDENCE_STEP_NOT_PASSED:${step}`);
  assert.ok(Object.values(report.steps).every(value => value === 'passed'), 'EVIDENCE_STEP_SKIPPED');
  assert.match(report.commit, /^[a-f0-9]{40}$/);
  assert.ok(Number.isFinite(Date.parse(report.time)));
  assert.ok(Number.isInteger(report.warmup?.attempts) && report.warmup.attempts > 0);
  assert.ok(Number.isFinite(report.warmup.durationMs) && report.warmup.durationMs >= 0 && report.warmup.durationMs <= 180000);
  assert.equal(report.native?.backend, 'native');
  assert.equal(report.native.status, 'Completed');
  assert.equal(report.native.cohortVersion, null);
  assert.ok(report.native.executionId && report.native.runId && report.activationId);
  assert.equal(report.refused?.status, 422);
  assert.equal(report.refused.code, 'NATIVE_DEFINITION_REJECTED');
  assert.ok(report.refused.nodeId);
  assert.equal(report.refused.executionCreated, false);
  assert.equal(report.listed, true);
  assert.equal(report.functionSelection?.selected, 'native');
  assert.ok(['native', 'knative'].includes(report.functionSelection.previous));
  if (report.functionSelection.retainedReason) assert.equal(report.functionSelection.restored, 'native');
  else assert.equal(report.functionSelection.restored, report.functionSelection.previous);
  return { commit: report.commit, time: report.time, tenantId: report.tenantId, workspaceId: report.workspaceId,
    steps: Object.fromEntries(nativeSteps.map(step => [step, report.steps[step]])),
    native: { executionId: report.native.executionId, runId: report.native.runId, backend: 'native', status: 'Completed', cohortVersion: null },
    activationId: report.activationId, refused: { status: 422, code: report.refused.code, nodeId: report.refused.nodeId, executionCreated: false },
    listed: true, functionSelection: { previous: report.functionSelection.previous, selected: 'native', restored: report.functionSelection.restored,
      ...(report.functionSelection.retainedReason ? { retainedReason: report.functionSelection.retainedReason } : {}) },
    warmup: { attempts: report.warmup.attempts, durationMs: report.warmup.durationMs }, notTested: [...deferred, 'Temporal', 'cancel', 'retry', 'signals', 'triggers'] };
}
