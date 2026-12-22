import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requiredSteps, workloadNames, writeEvidence } from '../support/python-alpha-evidence.mjs';
import { runPythonAlphaJourney } from '../support/python-alpha-journey.mjs';
import { runPythonAlphaProof as runAlphaProof } from '../../scripts/lib/python-alpha-proof.mjs';
import { runStaging, readOwnerWorkloads, verifySmokeOutput, stagingApiFailure } from '../support/python-alpha-staging.mjs';

const hash = `sha256:${'a'.repeat(64)}`;
function report() {
  return { commit: 'a'.repeat(40), time: new Date().toISOString(), steps: Object.fromEntries(requiredSteps.map(name => [name, 'passed'])),
    functions: workloadNames.map((workload, i) => ({ workload, expected: { answer: i }, sourceDigest: hash, artifactDigest: hash,
      revisionId: `revision-${i}`, before: { functionId: `fn-${i}`, derivedInvocationUrl: `https://staging.example/functions/${i}`, backend: 'knative',
        status: 'success', activationId: `before-${i}`, generation: 1, result: { answer: i } },
      after: { functionId: `fn-${i}`, derivedInvocationUrl: `https://staging.example/functions/${i}`, backend: 'native', status: 'success',
        activationId: `after-${i}`, generation: 2, result: { answer: i } } })),
    namedFunctions: [{ functionId: 'named', result: 'refused', codes: ['FUNCTION_NOT_ALLOWLISTED'] }] };
}
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'python-alpha-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'evidence.json');
}

test('evidence writer refuses every skipped, failed or missing required step before creating a file', async t => {
  const path = await directory(t);
  for (const step of requiredSteps) {
    for (const status of ['skipped', 'failed', undefined]) {
      const data = report(); data.steps[step] = status;
      await assert.rejects(writeEvidence(path, data), /EVIDENCE_STEP_NOT_PASSED/);
      await assert.rejects(access(path), { code: 'ENOENT' });
    }
  }
  const extra = report(); extra.steps.extra = 'skipped';
  await assert.rejects(writeEvidence(path, extra), /EVIDENCE_STEP_SKIPPED/);
});

test('evidence writer rejects a wrong native backend, result, identity or generation', async t => {
  const path = await directory(t);
  for (const patch of [{ backend: 'knative' }, { result: {} }, { functionId: 'other' }, { generation: 1 }]) {
    const data = report(); Object.assign(data.functions[0].after, patch);
    await assert.rejects(writeEvidence(path, data));
  }
  await assert.rejects(access(path), { code: 'ENOENT' });
});

test('successful evidence retains provenance and refusals, excludes outputs and never overwrites a recorded run', async t => {
  const path = await directory(t);
  await writeEvidence(path, report());
  const saved = JSON.parse(await readFile(path));
  assert.equal(saved.functions[0].after.backend, 'native');
  assert.equal(saved.functions[0].resultsMatch, true);
  assert.equal('result' in saved.functions[0].after, false);
  assert.equal('expected' in saved.functions[0], false);
  assert.deepEqual(saved.namedFunctions, report().namedFunctions);
  assert.ok(saved.notTested.includes('production readiness'));
  for (const name of ['text-regex', 'hash-sha256']) {
    assert.ok(saved.notTested.includes(`${name}: Python source not published`));
  }
  await assert.rejects(writeEvidence(path, report()), { code: 'EEXIST' });
});

function driver(data, calls, failure) {
  return {
    preflight: async () => calls.push('preflight'),
    workloads: async () => data.functions.map(fn => ({ name: fn.workload, input: {}, expected: fn.expected })),
    deploySource: async workload => {
      const fn = data.functions.find(fn => fn.workload === workload.name);
      return { functionId: fn.before.functionId, sourceDigest: fn.sourceDigest };
    },
    deployComponent: async () => ({ artifactDigest: hash, revisionId: 'revision' }),
    move: async () => calls.push('move'),
    moveBack: async () => calls.push('move-back'),
    invoke: async fn => {
      const row = data.functions.find(item => item.before.functionId === fn.functionId);
      if (!calls.includes('move')) return row.before;
      return { ...row.after, ...failure };
    },
    namedDryRun: async () => data.namedFunctions,
    smoke: async name => calls.push(`${name}-smoke`),
  };
}
test('journey executes both platform smoke journeys and returns to Knative before writing evidence', async t => {
  const path = await directory(t); const calls = [];
  await runPythonAlphaJourney({ commit: 'a'.repeat(40), evidencePath: path }, driver(report(), calls));
  assert.deepEqual(calls, ['preflight', 'move-back', 'move', 'function-smoke', 'workflow-smoke', 'move-back']);
  await access(path);
});
test('journey fails wrong native activations and results, restores Knative and emits no proof', async t => {
  const path = await directory(t);
  for (const patch of [{ backend: 'knative' }, { result: { wrong: true } }]) {
    const calls = [];
    await assert.rejects(runPythonAlphaJourney({ commit: 'a'.repeat(40), evidencePath: path }, driver(report(), calls, patch)), /NATIVE_/);
    assert.equal(calls.at(-1), 'move-back');
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
});
test('configured staging with alpha off fails before reading credentials or mutating functions', async () => {
  await assert.rejects(runStaging({}, { FUNCTIONS_NATIVE_ALPHA: 'false' }), /ALPHA_NOT_ENABLED/);
});

test('pinned owner workload supplies verified source, fixed input and expected result', async () => {
  const [workload] = await readOwnerWorkloads();
  assert.equal(workload.name, 'json-transform');
  assert.equal(workload.ownerCommit, '7b911fb8d266e23cbbf8f07df9298196a74a61f4');
  assert.equal(workload.fixtureFiles.length, 3);
  assert.deepEqual(workload.expected, { count: 2, names: ['a', 'b'], total: 5 });
  assert.deepEqual(workload.input, { items: [{ name: 'a', qty: 2 }, { name: 'b', qty: 3 }] });
  assert.match(workload.source, /class Handler:/);
  assert.match(workload.source, /def handle\(params\):/);
  const output = execFileSync('python3', ['-c', `${workload.source}\nprint(json.dumps(handle(json.loads(input()))))`],
    { input: JSON.stringify(workload.input), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), workload.expected);
});
test('staging smoke output must include executed tests and no skipped, pending or failed steps', () => {
  const output = 'TAP version 13\nok 1 - smoke\n1..1\n# tests 1\n# fail 0\n# skipped 0\n# todo 0\n';
  verifySmokeOutput(output);
  for (const invalid of ['', output.replace('# tests 1', '# tests 0'), output.replace('# fail 0', '# fail 1'),
    output.replace('# skipped 0', '# skipped 1'), output.replace('# todo 0', '# todo 1'),
    output.replace('ok 1 - smoke', 'ok 1 - smoke # SKIP prerequisite unavailable')]) {
    assert.throws(() => verifySmokeOutput(invalid));
  }
});
test('missing owner evidence fails before mutation and emits no proof', async t => {
  const path = await directory(t); const calls = [];
  const adapter = driver(report(), calls);
  adapter.workloads = async () => { throw new Error('OWNER_WORKLOAD_MISSING'); };
  await assert.rejects(runPythonAlphaJourney({ commit: 'a'.repeat(40), evidencePath: path }, adapter), /OWNER_WORKLOAD/);
  assert.deepEqual(calls, ['preflight']);
  await assert.rejects(access(path), { code: 'ENOENT' });
});
test('smoke and rollback failures cannot produce evidence', async t => {
  const path = await directory(t);
  for (const failure of ['smoke', 'moveBack']) {
    const calls = []; const adapter = driver(report(), calls);
    adapter[failure] = async () => { throw new Error('PREREQUISITE_FAILED'); };
    await assert.rejects(runPythonAlphaJourney({ commit: 'a'.repeat(40), evidencePath: path }, adapter), /PREREQUISITE_FAILED/);
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
});

test('a disabled deployed alpha reports not enabled even if the operator environment opts in', () => {
  assert.match(stagingApiFailure(404, 'NO_ROUTE', '/v1/platform/functions/configured/backend-selection').message, /ALPHA_NOT_ENABLED/);
  assert.doesNotMatch(stagingApiFailure(404, 'ACTION_NOT_FOUND', '/v1/platform/functions/configured/backend-selection').message, /ALPHA_NOT_ENABLED/);
  assert.doesNotMatch(stagingApiFailure(404, 'NO_ROUTE', '/v1/functions/actions/configured').message, /ALPHA_NOT_ENABLED/);
});


test('derived invocation URLs are recorded as untested even when they differ', async t => {
  const path = await directory(t);
  const data = report();
  data.functions[0].after.derivedInvocationUrl = 'https://other.example/invocations';
  await runPythonAlphaJourney({ commit: data.commit, evidencePath: path }, driver(data, []));
  const saved = JSON.parse(await readFile(path));
  assert.ok(saved.notTested.includes('public URL comparison: Functions API reports no public URL; invocation URL is derived from function id'));
  assert.equal(saved.functions[0].before.derivedInvocationUrl, data.functions[0].before.derivedInvocationUrl);
  assert.equal(saved.functions[0].after.derivedInvocationUrl, data.functions[0].after.derivedInvocationUrl);
  assert.equal('url' in saved.functions[0].before, false);
});

test('native mismatch stays primary when moving back also fails and emits no evidence', async t => {
  const path = await directory(t); const calls = [];
  const adapter = driver(report(), calls, { result: { wrong: true } });
  const rollbackFailure = new Error('ROLLBACK_UNAVAILABLE');
  adapter.moveBack = async () => {
    calls.push('move-back');
    if (calls.includes('move')) throw rollbackFailure;
  };
  await assert.rejects(runPythonAlphaJourney({ commit: 'a'.repeat(40), evidencePath: path }, adapter), error => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /^NATIVE_RESULT_MISMATCH/);
    assert.match(error.errors[0].message, /NATIVE_RESULT_MISMATCH/);
    assert.equal(error.errors[1], rollbackFailure);
    assert.equal(error.cause, error.errors[0]);
    return true;
  });
  assert.equal(calls.at(-1), 'move-back');
  await assert.rejects(access(path), { code: 'ENOENT' });
});

test('installation without Knative records owner comparison and selection-only rollback', async t => {
  const path = await directory(t); const calls = []; const data = report();
  const adapter = driver(data, calls);
  adapter.workloads = readOwnerWorkloads;
  const [workload] = await readOwnerWorkloads();
  adapter.invoke = async (fn, input) => {
    assert.ok(calls.includes('move'), 'No legacy invocation is allowed');
    assert.deepEqual(input, workload.input);
    return { ...data.functions[0].after, result: workload.expected };
  };
  adapter.moveBack = async () => [{ functionId: 'fn-0', backend: 'knative', verification: 'selection-only' }];
  await runPythonAlphaJourney({ commit: data.commit, evidencePath: path, knativeAvailable: false }, adapter);
  const saved = JSON.parse(await readFile(path));
  assert.equal(saved.legacyBaseline, 'absent: installation declares no Knative');
  assert.equal(saved.comparison, 'owner-expected');
  assert.equal(saved.functions[0].before, null);
  assert.equal(saved.functions[0].comparison, 'owner-expected');
  assert.equal(saved.functions[0].resultsMatch, undefined);
  assert.equal(saved.functions[0].warmup.attempts, 1);
  assert.equal(saved.rollbackVerification, 'selection-only');
  assert.equal(saved.steps.knative, undefined);
});

test('staging runner stores the real no-Knative journey without a legacy comparison', async () => {
  const data = report(); const calls = []; const adapter = driver(data, calls);
  adapter.workloads = readOwnerWorkloads;
  const [workload] = await readOwnerWorkloads();
  adapter.invoke = async (_fn, input) => {
    assert.ok(calls.includes('move'), 'No legacy invocation is allowed');
    assert.deepEqual(input, workload.input);
    return { ...data.functions[0].after, result: workload.expected };
  };
  adapter.moveBack = async () => [{ functionId: 'fn-0', backend: 'knative', verification: 'selection-only' }];
  const failures = []; const evidence = [];
  const text = await runAlphaProof({ scope: 'falcone-staging', journey: 'python-functions',
    commit: data.commit, imageDigest: hash, runId: 'no-knative', evidenceConfigMap: 'evidence' }, {
    journey: (onStep, onFailure) => runPythonAlphaJourney({ commit: data.commit, tenantId: 'tenant',
      workspaceId: 'functions', namedWorkspaceId: 'dry-run', knativeAvailable: false }, adapter,
    { inMemory: true, onStep, onFailure }),
    kube: { getConfigMap: async () => null, createConfigMap: async (...args) => evidence.push(args) },
    failure: message => failures.push(message),
  });
  assert.deepEqual(failures, []);
  assert.equal(evidence.length, 1);
  const saved = JSON.parse(text);
  assert.equal(saved.steps.knative, undefined);
  assert.equal(saved.steps['no-legacy-baseline'], 'passed');
  assert.equal(saved.legacyBaseline, 'absent: installation declares no Knative');
  assert.equal(saved.comparison, 'owner-expected');
  assert.equal(saved.functions[0].before, null);
  assert.equal(saved.functions[0].resultsMatch, undefined);
  assert.equal(saved.functions[0].ownerExpectedMatch, true);
  assert.equal(saved.functions[0].warmup.attempts, 1);
  assert.ok(saved.functions[0].warmup.durationMs >= 0);
  assert.equal(saved.rollbackVerification, 'selection-only');
  assert.equal(saved.rollback[0].verification, 'selection-only');
});

test('installation declaring Knative present fails its unavailable baseline without native fallback', async () => {
  const calls = []; const adapter = driver(report(), calls);
  adapter.invoke = async () => { throw stagingApiFailure(404, 'GW_REVISION_UNAVAILABLE', '/invocations'); };
  await assert.rejects(runPythonAlphaJourney({ knativeAvailable: true }, adapter, { inMemory: true }), /GW_REVISION_UNAVAILABLE/);
  assert.equal(calls.includes('move'), false);
});

test('native cold call retries are recorded', async () => {
  const calls = []; const adapter = driver(report(), calls); const invoke = adapter.invoke;
  let attempts = 0;
  adapter.invoke = async (...args) => {
    if (calls.includes('move') && ++attempts < 3) throw new Error('COLD');
    return invoke(...args);
  };
  const result = await runPythonAlphaJourney({}, adapter, { inMemory: true });
  assert.equal(result.functions[0].warmup.attempts, 3);
  assert.ok(result.functions[0].warmup.durationMs >= 0);
});

test('without a legacy baseline owner result mismatch still fails and restores selection', async () => {
  const calls = []; const adapter = driver(report(), calls, { result: { wrong: true } });
  let rollbacks = 0;
  adapter.moveBack = async () => { rollbacks++; return []; };
  await assert.rejects(runPythonAlphaJourney({ knativeAvailable: false }, adapter, { inMemory: true }), /OWNER_EXPECTED_RESULT_MISMATCH/);
  assert.equal(rollbacks, 2);
});

test('no-baseline evidence rejects a claimed Knative comparison or invocation rollback', async t => {
  const path = await directory(t);
  for (const patch of [{ comparison: 'knative-and-owner-expected' }, { rollbackVerification: 'invocation' }, { steps: { ...report().steps, 'no-legacy-baseline': 'passed' } }]) {
    const data = { ...report(), legacyBaseline: 'absent: installation declares no Knative', comparison: 'owner-expected',
      rollbackVerification: 'selection-only', rollback: [], ...patch };
    await assert.rejects(writeEvidence(path, data));
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
});
