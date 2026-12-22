import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

export const workloadNames = ['json-transform'];
export const requiredSteps = ['preflight', 'owner-workloads', 'knative', 'deploy-components', 'move', 'native', 'named-dry-run', 'function-smoke', 'workflow-smoke', 'move-back'];

export function validateEvidence(report) {
  const noBaseline = report.legacyBaseline === 'absent: installation declares no Knative';
  const steps = noBaseline ? requiredSteps.map(name => name === 'knative' ? 'no-legacy-baseline' : name) : requiredSteps;
  if (noBaseline) {
    assert.equal(report.steps.knative, undefined);
    assert.equal(report.comparison, 'owner-expected');
    assert.equal(report.rollbackVerification, 'selection-only');
    assert.equal(report.rollback.length, workloadNames.length);
    assert.ok(report.rollback.every(fn => fn.backend === 'knative' && fn.verification === 'selection-only'));
  }
  if (!noBaseline) {
    assert.equal(report.steps['no-legacy-baseline'], undefined);
    if (report.legacyBaseline !== undefined) assert.equal(report.legacyBaseline, 'knative');
    if (report.comparison !== undefined) assert.equal(report.comparison, 'knative-and-owner-expected');
    if (report.rollbackVerification !== undefined) assert.equal(report.rollbackVerification, 'invocation');
  }
  for (const name of steps) {
    assert.equal(report.steps?.[name], 'passed', `EVIDENCE_STEP_NOT_PASSED:${name}`);
  }
  assert.ok(Object.values(report.steps).every(value => value === 'passed'), 'EVIDENCE_STEP_SKIPPED');
  assert.match(report.commit, /^[a-f0-9]{40}$/);
  assert.ok(Number.isFinite(Date.parse(report.time)));
  assert.equal(report.functions.length, workloadNames.length);
  assert.deepEqual(report.functions.map(fn => fn.workload).sort(), [...workloadNames].sort());
  for (const fn of report.functions) {
    assert.equal(fn.after.backend, 'native');
    assert.equal(fn.after.status, 'success');
    assert.ok(fn.after.activationId);
    assert.ok(Number.isSafeInteger(fn.after.generation) && fn.after.generation > 0);
    if (noBaseline) {
      assert.equal(fn.before, null);
      assert.equal(fn.after.functionId, fn.functionId);
    } else {
      assert.equal(fn.before.functionId, fn.after.functionId);
      assert.equal(fn.before.backend, 'knative');
      assert.equal(fn.before.status, 'success');
      assert.notEqual(fn.before.activationId, fn.after.activationId);
      assert.ok(fn.after.generation > fn.before.generation);
      assert.deepEqual(fn.after.result, fn.before.result);
    }
    if (noBaseline || report.comparison) {
      assert.ok(Number.isInteger(fn.warmup?.attempts) && fn.warmup.attempts >= 1 && fn.warmup.attempts <= 3);
      assert.ok(fn.warmup.durationMs >= 0 && fn.warmup.durationMs <= 180000);
    }
    assert.deepEqual(fn.after.result, fn.expected);
    for (const key of ['sourceDigest', 'artifactDigest']) assert.match(fn[key], /^sha256:[a-f0-9]{64}$/);
    assert.ok(fn.revisionId);
  }
  assert.ok(report.namedFunctions.length > 0);
  for (const fn of report.namedFunctions) {
    assert.ok(fn.functionId);
    assert.ok(fn.result === 'pass' || (fn.result === 'refused' && fn.codes.length > 0));
  }
}

// Validate before opening a file: a partial run must never look like proof.
export async function writeEvidence(path, report) {
  validateEvidence(report);
  const { functions, ...metadata } = report;
  // Function outputs, inputs, source and authorization material are not evidence fields.
  const safe = { ...metadata, functions: functions.map(({ expected, before, after, ...fn }) => ({
    ...fn, before: omitResult(before), after: omitResult(after), ...(before ? { resultsMatch: true } : {}), ownerExpectedMatch: true,
    comparison: before ? 'knative-and-owner-expected' : 'owner-expected',
  })), notTested: ['production readiness', 'security qualification', 'load', 'isolation', 'egress',
    'asynchronous invocation', 'migration of named administrator functions',
    'public URL comparison: Functions API reports no public URL; invocation URL is derived from function id',
    'text-regex: Python source not published', 'hash-sha256: Python source not published'] };
  await writeFile(path, `${JSON.stringify(safe, null, 2)}\n`, { flag: 'wx' });
}
function omitResult(value) {
  if (value === null) return null;
  const { result, ...activation } = value;
  return activation;
}
