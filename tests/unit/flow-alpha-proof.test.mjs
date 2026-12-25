import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeCohort } from '../../apps/control-plane-executor/src/runtime/flow-native-cohort.mjs';
import { flowEvidence, writeFlowEvidence, requiredSteps } from '../support/flow-alpha-evidence.mjs';
import { runFlowStaging, nativeRefusedCodes } from '../support/flow-alpha-staging.mjs';

const identity = { tenantId: 'tenant', workspaceId: 'workspace', actorId: 'operator', platformCaller: true };
test('Workspace publication reports refusals and admits only accepted definitions', async () => {
  const cohort = createNativeCohort({ definitions: { getVersion: async () => ({ definition: { apiVersion: 'v1.0', nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: {} } }] } }) },
    acceptDefinition: async (_, flow) => {
      if (flow.flowId === 'unsupported') throw Object.assign(new Error('Unsupported node: approval'), { code: 'NATIVE_DEFINITION_REJECTED' });
      return { compiledPlanHash: `sha256:${'a'.repeat(64)}` };
    } });
  const result = await cohort.publish({ identity, entries: ['unsupported', 'supported'].map(flowId => ({ flowId, version: 1 })),
    reason: 'test', priorVersion: 0, reportRefusals: true });
  assert.deepEqual(result.report, [
    { flowId: 'unsupported', version: 1, result: 'refused', reason: 'Unsupported node: approval' },
    { flowId: 'supported', version: 1, result: 'accepted' },
  ]);
  assert.equal(await cohort.resolve(identity, 'unsupported'), undefined);
  assert.equal((await cohort.resolve(identity, 'supported')).version, 1);
  await cohort.publish({ identity, entries: [], reason: 'rollback', priorVersion: 1 });
  assert.equal(await cohort.resolve(identity, 'supported'), undefined);
});
test('Workspace publication preserves the active cohort when the definition API is unavailable', async () => {
  const cohort = createNativeCohort({ definitions: { getVersion: async () => ({ definition: { apiVersion: 'v1.0', nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: {} } }] } }) },
    acceptDefinition: async (_, flow) => {
      if (flow.flowId === 'unavailable') throw new Error('Definition API unavailable');
      return { compiledPlanHash: `sha256:${'a'.repeat(64)}` };
    } });
  await cohort.publish({ identity, entries: [{ flowId: 'original', version: 1 }], reason: 'initial', priorVersion: 0 });
  await assert.rejects(cohort.publish({ identity,
    entries: [{ flowId: 'replacement', version: 1 }, { flowId: 'unavailable', version: 1 }],
    reason: 'replacement', priorVersion: 1, reportRefusals: true }), /Definition API unavailable/);
  assert.equal((await cohort.resolve(identity, 'original')).cohortVersion, 1);
  assert.equal(await cohort.resolve(identity, 'replacement'), undefined);
});
test('Evidence refuses every skipped step before creating a file and strips secrets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'flow-proof-'));
  try {
    const path = join(directory, 'evidence.json');
    const report = { commit: 'a'.repeat(40), time: new Date().toISOString(), workspaceId: 'workspace', cohortVersion: 1,
      steps: Object.fromEntries(requiredSteps.map(step => [step, 'passed'])),
      functionSelection: { previous: 'knative', selected: 'native', restored: 'knative' }, warmup: { attempts: 1, durationMs: 100 },
      native: { status: 'Completed', backend: 'native', executionId: 'native', runId: 'engine' },
      temporal: { status: 'Completed', backend: 'temporal', executionId: 'temporal', runId: 'temporal-run' }, activationId: 'activation', token: 'secret' };
    for (const step of [...requiredSteps, 'extra']) {
      await assert.rejects(writeFlowEvidence(path, { ...report, steps: { ...report.steps, [step]: 'skipped' } }));
      await assert.rejects(access(path));
    }
    await writeFlowEvidence(path, report);
    const evidence = await readFile(path, 'utf8');
    assert.ok(!evidence.includes('secret'));
    assert.ok(JSON.parse(evidence).notTested.includes('parity'));
    assert.equal(evidence, JSON.stringify({ commit: report.commit, time: report.time,
      workspaceId: 'workspace', cohortVersion: 1, steps: report.steps,
      native: { executionId: 'native', runId: 'engine', status: 'Completed', backend: 'native' },
      temporal: { executionId: 'temporal', runId: 'temporal-run', status: 'Completed', backend: 'temporal' },
      functionSelection: report.functionSelection, warmup: report.warmup, activationId: 'activation',
      notTested: ['timers', 'approvals', 'schedules', 'SSE history', 'in-flight migration', 'parity', 'production readiness'],
    }, null, 2) + '\n');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('Staging journey fails explicitly when the switch is off', async () => {
  await assert.rejects(runFlowStaging({}, { FLOWS_NATIVE_ALPHA: 'false' }), /ALPHA_NOT_ENABLED/);
});

test('Workspace command enumerates current published versions and reports drafts', async () => {
  const { publishNativeCohort } = await import('../../apps/control-plane-executor/src/runtime/flow-native-cohort-cli.mjs');
  const { createFlowStore } = await import('../../apps/control-plane-executor/src/runtime/flow-executor.mjs');
  const store = createFlowStore();
  for (const flowId of ['supported', 'unsupported', 'draft']) await store.createDefinition({ ...identity, flowId, name: flowId });
  for (const flowId of ['supported', 'unsupported']) await store.insertVersion({ ...identity, flowId, definition: { apiVersion: 'v1.0', nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: {} } }] } });
  await store.insertVersion({ ...identity, flowId: 'supported', definition: { apiVersion: 'v1.0', nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: {} } }] } });
  const calls = [];
  const cohort = createNativeCohort({ definitions: store, acceptDefinition: async (_, flow) => {
    calls.push([flow.flowId, flow.version]);
    if (flow.flowId === 'unsupported') throw Object.assign(new Error('Unsupported node: parallel'), { code: 'NATIVE_DEFINITION_REJECTED' });
    return { compiledPlanHash: `sha256:${'b'.repeat(64)}` };
  } });
  const report = await publishNativeCohort({ args: [identity.workspaceId, '0', 'test', '--workspace'], token: 'runtime-only',
    verifier: { verify: async () => identity }, definitionStore: store, env: { FLOWS_NATIVE_ALPHA: 'true' },
    backendFactory: () => ({ ensureSchema: async () => {}, cohort }) });
  assert.deepEqual(calls, [['supported', 2], ['unsupported', 1]]);
  assert.equal(report.report.length, 3);
  assert.deepEqual(report.report.find(row => row.flowId === 'draft'), { flowId: 'draft', result: 'refused', reason: 'NO_PUBLISHED_VERSION' });
  assert.deepEqual(report.entries.map(row => row.flowId), ['supported']);
});

function stagingHarness(overrides = {}) {
  const config = { tenantId: 'tenant', workspaceId: 'workspace', nativeFlowId: 'supported', refusedFlowId: 'unsupported',
    functionId: 'function', commit: 'a'.repeat(40), evidencePath: 'docs/flow-alpha-unit-evidence.json' };
  // Runtime-only placeholders: no staging credentials are needed by these dependencies.
  const env = { FLOWS_NATIVE_ALPHA: 'true', FLOW_ALPHA_OPERATOR_TOKEN: 'unit-placeholder', FLOW_ALPHA_API_TOKEN: 'unit-placeholder',
    DATABASE_URL: 'postgresql://localhost/unit', FLOW_ALPHA_API_URL: 'https://staging.invalid' };
  const commands = [], requests = [], evidence = [], activationQueries = [];
  let rehearsal = false, nativeOnly = false;
  let ended = false, auditReads = 0, clock = 0, warmCalls = 0;
  const audit = { id: 'new-audit', actor_id: 'invoker-sub', new_state: { workspaceId: config.workspaceId,
    serviceAccountClientId: `sa-alpha-proof-invoker-${config.workspaceId}`, status: 404, code: 'GW_REVISION_UNAVAILABLE' } };
  const definition = { nodes: [{ type: 'sequence' }, { type: 'task', taskType: 'functions.invoke', input: { actionId: config.functionId } }] };
  const dependencies = {
    verifier: {}, now: () => clock, delay: async () => { clock += overrides.clockIncrement ?? 180000; },
    store: { listDefinitions: async () => [{ flowId: 'supported' }, { flowId: 'unsupported' }],
      getLatestVersion: async ({ flowId }) => ({ definition: flowId === config.refusedFlowId
        ? (overrides.controlDefinition ?? { nodes: [{ type: 'parallel' }, { type: 'wait' }] }) : overrides.definition ?? definition }) },
    pool: {
      query: async (sql, values) => {
        if (sql.includes('flow_native_cohort_versions')) return { rows: overrides.activeCohort ? [{ record: overrides.activeCohort }] : [] };
        if (nativeOnly && sql.includes('flow_backend_locators') && values[2] === config.refusedFlowId) return { rows: [] };
        if (nativeOnly && sql.includes('flow_backend_locators')) return { rows: [{ backend: 'native', cohort_version: null }] };
        if (sql.includes('flow_backend_locators')) return { rows: [{ backend: values[2] === 'native-execution' ? (overrides.backend ?? 'native') : (overrides.temporalBackend ?? 'temporal'), cohort_version: overrides.cohortVersion ?? '5' }] };
        if (sql.includes('flow_native_runs')) return { rows: values[2] === 'native-execution' && !overrides.noEngineRun ? [{ run_id: 'engine-run' }] : [] };
        throw new Error(`Unexpected query: ${sql}`);
      },
      connect: async () => ({ query: async (sql, values) => {
        if (sql.includes('FROM fn_actions')) return { rows: [overrides.functionFixture ??
          { action_name: 'json-transform', runtime: 'python:3.12', ksvc_name: null, has_revision: false }] };
        if (sql.includes('plan_audit_events')) {
          if (overrides.auditThrows) throw new Error('sensitive-value');
          auditReads++;
          assert.deepEqual(values, [config.tenantId, config.functionId]);
          assert.match(sql, /action_type='workspace.function.invoke'/);
          assert.match(sql, /new_state->>'resourceId'=\$2/);
          return { rows: auditReads <= (overrides.auditDelay ?? 1) ? [{ ...audit, id: 'old-audit' }] :
            [{ ...audit, id: 'old-audit' }, ...(overrides.audits ?? [audit])] };
        }
        if (sql.includes('fn_activations')) {
          if (sql.includes('SELECT backend,status')) return { rows: [overrides.warmActivations?.[warmCalls - 1] ?? { backend: 'native', status: 'success' }] };
          activationQueries.push({ sql, values });
          return { rows: sql.includes('NOT') ? (overrides.activations ?? [{ activation_id: 'new-activation' }]) : [{ activation_id: 'old-activation' }, { activation_id: 'warm-activation' }] };
        }
        assert.ok(sql === 'BEGIN' || sql === 'ROLLBACK' || sql.includes('set_config'));
        return { rows: [] };
      }, release() {} }),
      end: async () => { ended = true; },
    },
    publishNativeCohort: async ({ args }) => {
      commands.push(args);
      if (overrides.moveBackThrows && !args.includes('--workspace')) throw new Error(overrides.moveBackThrows);
      if (overrides.publishThrows && args.includes('--workspace')) throw new Error(overrides.publishThrows);
      return { version: 5, report: overrides.publication ?? [
        { flowId: 'supported', result: 'accepted' }, { flowId: 'unsupported', result: 'refused', reason: 'Unsupported node: approval' },
      ] };
    },
    fetch: async (url, options) => {
      requests.push([url.pathname, options.method, options.body ? JSON.parse(options.body) : undefined]);
      if (nativeOnly && url.pathname.includes('/unsupported/') && options.method === 'POST') return { ok: false, status: overrides.refusalStatus ?? 422, json: async () => ({ code: 'NATIVE_DEFINITION_REJECTED', message: `Unsupported node: ${overrides.refusalNode ?? 'root'}` }) };
      if (nativeOnly && url.pathname.endsWith('/executions') && options.method === 'GET') return { ok: true, json: async () => ({ items: [{ executionId: 'native-execution' }] }) };
      if (url.pathname.endsWith('/backend-selection')) {
        if (options.method === 'GET') return { ok: true, json: async () => ({ backend: overrides.previousBackend ?? 'knative', generation: 4 }) };
        const body = JSON.parse(options.body);
        if (body.generation === 5 && overrides.restoreFails) throw new Error('restore unavailable');
        return { ok: true, json: async () => ({ backend: body.backend, generation: body.generation + 1 }) };
      }
      if (url.pathname.endsWith('/invocations')) {
        warmCalls++;
        if (overrides.warmTimeout && warmCalls === 1) throw new DOMException('Timed out', 'TimeoutError');
        assert.equal(options.headers.authorization, `Bearer ${env.FLOW_ALPHA_OPERATOR_TOKEN}`);
        assert.equal(activationQueries.length, 0, 'Activation baseline must follow warm-up');
        const status = overrides.warmStatuses?.[warmCalls - 1] ?? 200;
        return { ok: status === 200, status, json: async () => ({ status: status === 200 && overrides.warmActivations?.[warmCalls - 1]?.status !== 'failure' ? 'completed' : 'failed', invocationId: 'warm-activation' }) };
      }
      if (overrides.pollThrows && url.pathname.includes('/supported/') && options.method === 'GET') throw new Error('sensitive-value');
      if (overrides.throws) throw new Error('run unavailable');
      const native = url.pathname.includes('/supported/');
      if (native && overrides.startRefused && options.method === 'POST') return { ok: false, status: 403 };
      return { ok: true, json: async () => options.method === 'POST'
        ? (native && overrides.missingReceipt ? {} : { executionId: native ? 'native-execution' : 'temporal-execution', runId: 'temporal-run' })
        : { status: native ? (overrides.nativeStatus ?? overrides.status ?? (rehearsal ? 'Failed' : 'Completed')) : (overrides.status ?? 'Completed') } };
    },
    writeFlowEvidence: async (_, report) => { evidence.push(report); },
  };
  return { config, env, commands, requests, evidence, activationQueries, ended: () => ended,
    run: (options = {}) => { rehearsal = options.rehearsal === true; nativeOnly = options.nativeOnly === true; return runFlowStaging(config, env, { dependencies, ...options }); } };
}

test('Staging journey accepts pg bigint strings, proves activation and keeps the refused flow on Temporal', async () => {
  const harness = stagingHarness();
  const report = await harness.run();
  assert.deepEqual(report.steps, Object.fromEntries(requiredSteps.map(step => [step, 'passed'])));
  assert.equal(report.native.runId, 'engine-run');
  assert.equal(report.temporal.backend, 'temporal');
  assert.equal(report.temporal.executionId, 'temporal-execution');
  assert.equal(report.activationId, 'new-activation');
  assert.deepEqual(report.functionSelection, { previous: 'knative', selected: 'native', restored: 'knative' });
  const methods = harness.requests.map(([, method]) => method);
  assert.ok(methods.indexOf('PUT') < methods.indexOf('POST'));
  assert.equal(methods.at(-1), 'PUT');
  assert.deepEqual(harness.activationQueries[1].values[3], ['old-activation', 'warm-activation']);
  assert.match(harness.activationQueries[1].sql, /status='success'/);
  assert.equal(harness.requests.filter(([, method]) => method === 'POST').length, 3);
  assert.deepEqual(harness.commands.map(args => args.slice(1)), [
    ['0', 'Staging flow alpha proof', '--workspace'], ['5', 'Staging flow alpha proof'],
  ]);
  assert.equal(harness.evidence.length, 1);
  assert.equal(harness.ended(), true);
});

test('Staging journey rolls back and emits no evidence after a failed published step', async t => {
  for (const [name, overrides, error] of [
    ['terminal failure', { status: 'Failed' }, /FLOW_NOT_SUCCESSFUL/],
    ['run throws', { throws: true }, /STAGING_API_UNAVAILABLE/],
    ['run and restore fail', { status: 'Failed', restoreFails: true }, /FLOW_NOT_SUCCESSFUL[\s\S]*Cleanup failed/],
    ['wrong locator', { backend: 'temporal' }, /LOCATOR_BACKEND_MISMATCH/],
    ['refused flow routed natively', { temporalBackend: 'native' }, /LOCATOR_BACKEND_MISMATCH/],
    ['wrong cohort version', { cohortVersion: '4' }, /strictly equal/],
    ['no new activation', { activations: [] }, /NEW_FUNCTION_ACTIVATION_REQUIRED/],
    ['accepted flow refused', { publication: [{ flowId: 'supported', result: 'refused' }] }, /accepted/],
    ['refused flow accepted', { publication: [{ flowId: 'supported', result: 'accepted' }, { flowId: 'unsupported', result: 'accepted' }] }, /refused/],
    ['missing refusal reason', { publication: [{ flowId: 'supported', result: 'accepted' }, { flowId: 'unsupported', result: 'refused' }] }, /assert/],
  ]) await t.test(name, async () => {
    const harness = stagingHarness(overrides);
    await assert.rejects(harness.run(), failure => {
      assert.match(failure.message, error);
      if (failure.report.functionSelection) {
        assert.equal(failure.report.functionSelection.selected, 'native');
        if (!overrides.restoreFails) assert.equal(failure.report.functionSelection.restored, 'knative');
        else {
          assert.equal(failure.report.steps['restore-selection'], 'failed');
          assert.match(failure.cause.message, /FLOW_NOT_SUCCESSFUL/);
        }
        assert.deepEqual(harness.requests.at(-1)[2], { backend: 'knative', targetMode: 'wasm', generation: 5 });
      }
      return true;
    });
    assert.equal(harness.commands.length, 2);
    assert.deepEqual(harness.commands[1], ['workspace', '5', 'Staging flow alpha proof']);
    assert.equal(harness.evidence.length, 0);
    if (harness.requests.some(([, method]) => method === 'POST')) assert.equal(harness.requests.at(-1)[1], 'PUT');
    assert.equal(harness.ended(), true);
  });
});

test('Staging preflight rejects an unsupported native shape before publishing or writing evidence', async () => {
  const harness = stagingHarness({ definition: { nodes: [{ type: 'sequence' }, { type: 'approval' }] } });
  await assert.rejects(harness.run(), /ALPHA_SHAPE_REQUIRED/);
  assert.equal(harness.commands.length, 0);
  assert.equal(harness.requests.length, 0);
  assert.equal(harness.evidence.length, 0);
  assert.equal(harness.ended(), true);
});

test('Staging journey restores an existing native Function selection', async () => {
  const harness = stagingHarness({ previousBackend: 'native' });
  const report = await harness.run();
  assert.deepEqual(report.functionSelection, { previous: 'native', selected: 'native', restored: 'native' });
  assert.deepEqual(harness.requests.at(-1)[2], { backend: 'native', targetMode: 'wasm', generation: 5 });
});

test('Staging journey reports a failed restore after a successful run and still removes the cohort', async () => {
  const harness = stagingHarness({ restoreFails: true });
  await assert.rejects(harness.run(), error => {
    assert.match(error.message, /Cleanup failed: STAGING_API_UNAVAILABLE/);
    assert.equal(error.report.steps.native, 'passed');
    assert.equal(error.report.steps['restore-selection'], 'failed');
    assert.equal(error.report.steps['move-back'], 'passed');
    return true;
  });
  assert.equal(harness.commands.length, 2);
  assert.equal(harness.ended(), true);
  assert.equal(harness.evidence.length, 0);
});

const rehearsalSteps = ['preflight', 'publish', 'native-refused', 'temporal', 'move-back'];
test('Flow rehearsal verifies a native refusal and Temporal, with separate evidence', async () => {
  const harness = stagingHarness();
  const order = [];
  const report = await harness.run({ rehearsal: true, inMemory: true, onStep: name => order.push(name) });
  assert.deepEqual(order, rehearsalSteps);
  assert.deepEqual(report.steps, Object.fromEntries(rehearsalSteps.map(name => [name, 'passed'])));
  assert.equal(report.rehearsal, true);
  assert.deepEqual(report.nativeRefused, { executionId: 'native-execution', runId: 'engine-run', backend: 'native',
    cohortVersion: 5, status: 'Failed', functionId: 'function', serviceAccountClientId: 'sa-alpha-proof-invoker-workspace', auditId: 'new-audit', actorId: 'invoker-sub', code: 'GW_REVISION_UNAVAILABLE', auditStatus: 404 });
  assert.deepEqual(report.notTested, ['successful native run', 'Function result', 'proof']);
  assert.deepEqual(harness.requests.map(([path, method]) => [path, method]), [
    ['/v1/flows/workspaces/workspace/flows/supported/executions', 'POST'],
    ['/v1/flows/workspaces/workspace/flows/supported/executions/native-execution', 'GET'],
    ['/v1/flows/workspaces/workspace/flows/unsupported/executions', 'POST'],
    ['/v1/flows/workspaces/workspace/flows/unsupported/executions/temporal-execution', 'GET'],
  ]);
  assert.equal(harness.activationQueries.length, 0);
  assert.equal(harness.commands.length, 2);
  assert.equal(harness.ended(), true);
  assert.throws(() => flowEvidence(report), /REHEARSAL_IS_NOT_PROOF/);
  assert.throws(() => flowEvidence({ ...report, steps: Object.fromEntries(requiredSteps.map(name => [name, 'passed'])) }), /REHEARSAL_IS_NOT_PROOF/);
});

test('Flow rehearsal always moves back and exposes only the first failed step and a safe code', async t => {
  for (const [step, overrides, order] of [
    ['preflight', { definition: { nodes: [] } }, ['preflight', 'move-back']],
    ['preflight', { controlDefinition: { nodes: [{ type: 'task', taskType: 'functions.invoke' }] } }, ['preflight', 'move-back']],
    ...[{ has_revision: true }, { ksvc_name: 'service' }, { runtime: 'nodejs:22' }, { action_name: 'other' }].map(change =>
      ['preflight', { functionFixture: { action_name: 'json-transform', runtime: 'python:3.12', ksvc_name: null, has_revision: false, ...change } }, ['preflight', 'move-back']]),
    ['publish', { publishThrows: 'Bearer sensitive-value https://user:password@example.invalid response body' }, ['preflight', 'publish', 'move-back']],
    ['publish', { publication: [] }, ['preflight', 'publish', 'move-back']],
    ['temporal', { nativeStatus: 'Failed', status: 'Failed' }, rehearsalSteps],
    ['temporal', { nativeStatus: 'Failed', status: 'Failed', moveBackThrows: 'sensitive-value' }, rehearsalSteps],
    ['move-back', { moveBackThrows: 'sensitive-value' }, rehearsalSteps],
  ]) await t.test(step, async () => {
    const harness = stagingHarness(overrides);
    const seen = [];
    await assert.rejects(harness.run({ rehearsal: true, inMemory: true, onStep: name => seen.push(name) }), error => {
      assert.equal(error.message, `FLOW_REHEARSAL_FAILED:${step}:STEP_FAILED`);
      assert.equal(error.report.steps['move-back'], overrides.moveBackThrows ? 'failed' : 'passed');
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(JSON.stringify(error), /sensitive-value|password|response body/);
      return true;
    });
    assert.deepEqual(seen, order);
    assert.ok(!harness.commands.at(-1).includes('--workspace'));
    assert.equal(harness.ended(), true);
  });
});


test('Native refusal rejects every failure with a fixed safe code and always moves back', async t => {
  const call = (state = {}, row = {}) => ({ id: 'new-audit', actor_id: 'invoker-sub', ...row,
    new_state: { workspaceId: 'workspace', serviceAccountClientId: 'sa-alpha-proof-invoker-workspace',
      status: 404, code: 'GW_REVISION_UNAVAILABLE', ...state } });
  const cases = [
    ['START_REFUSED', { startRefused: true }], ['START_REFUSED', { missingReceipt: true }],
    ['WRONG_BACKEND', { backend: 'temporal' }], ['WRONG_COHORT', { cohortVersion: 4 }],
    ['ENGINE_RUN_MISSING', { noEngineRun: true }], ['NEVER_ENDED', { pollThrows: true }], ['NEVER_ENDED', { nativeStatus: 'Running' }],
    ...['Completed', 'Cancelled', 'Terminated', 'TimedOut'].map(nativeStatus => ['UNEXPECTED_END', { nativeStatus }]),
    ['CALL_NEVER_ARRIVED', { audits: [] }],
    ['REFUSED_FOR_IDENTITY', { audits: [call({ code: 'ACTION_NOT_FOUND' })] }],
    ['REFUSED_FOR_IDENTITY', { audits: [call({ serviceAccountClientId: 'another-client' })] }],
    ['REFUSED_FOR_IDENTITY', { audits: [call({}, { actor_id: 'unknown' })] }],
    ['REFUSED_FOR_IDENTITY', { audits: [call({ status: 403 })] }],
    ['REFUSED_FOR_ANOTHER_REASON', { audits: [call({ code: 'GW_ADMISSION_UNAVAILABLE', status: 500 })] }],
    ['REFUSED_FOR_ANOTHER_REASON', { audits: [call({ workspaceId: 'foreign' })] }],
    ['MORE_THAN_ONE_CALL', { audits: [call(), call({}, { id: 'second-audit' })] }],
    ['CHECK_FAILED', { auditThrows: true }],
  ];
  assert.deepEqual(new Set(cases.map(([code]) => code)), nativeRefusedCodes);
  for (const [code, overrides] of cases) await t.test(code, async () => {
    const harness = stagingHarness(overrides);
    const order = [];
    await assert.rejects(harness.run({ rehearsal: true, inMemory: true, onStep: name => order.push(name) }), error => {
      assert.equal(error.message, `FLOW_REHEARSAL_FAILED:native-refused:${code}`);
      assert.equal(error.report.rehearsal, true);
      assert.equal(error.report.steps['native-refused'], 'failed');
      assert.equal(error.report.steps['move-back'], 'passed');
      assert.doesNotMatch(JSON.stringify(error), /sensitive-value/);
      return true;
    });
    assert.deepEqual(order, ['preflight', 'publish', 'native-refused', 'move-back']);
    assert.equal(harness.commands.length, 2);
    assert.ok(harness.requests.every(([path, method]) => method !== 'PUT' && !path.includes('revision')));
    assert.equal(harness.ended(), true);
  });
});


test('Native refusal waits for the audit write within its own deadline', async () => {
  const harness = stagingHarness({ auditDelay: 2, clockIncrement: 1000 });
  const report = await harness.run({ rehearsal: true, inMemory: true });
  assert.equal(report.steps['native-refused'], 'passed');
  assert.equal(report.nativeRefused.auditId, 'new-audit');
});


test('Flow warm-up retries timeout and unavailable before starting the flow', async () => {
  const harness = stagingHarness({ warmStatuses: [504, 503, 200], clockIncrement: 1000 });
  const report = await harness.run();
  assert.deepEqual(report.warmup, { attempts: 3, durationMs: 2000 });
  const calls = harness.requests.filter(([, method]) => method === 'POST');
  assert.ok(calls.slice(0, 3).every(([path]) => path.endsWith('/invocations')));
  assert.match(calls[3][0], /supported\/executions$/);
});

test('Flow warm-up stops on other failures and restores selection and cohort', async () => {
  for (const warmStatuses of [[403], [500], [503, 200]]) {
    const harness = stagingHarness({ warmStatuses });
    await assert.rejects(harness.run(), error => {
      assert.equal(error.report.steps['warm-function'], 'failed');
      assert.equal(error.report.steps['restore-selection'], 'passed');
      assert.equal(error.report.steps['move-back'], 'passed');
      assert.equal(error.report.warmup.attempts, 1);
      assert.equal(error.report.steps.native, undefined);
      return true;
    });
    assert.equal(harness.requests.filter(([path]) => path.endsWith('/invocations')).length, 1);
    assert.equal(harness.activationQueries.length, 0);
  }
});

test('Flow proof rejects multiple new successful activations after warm-up', async () => {
  const harness = stagingHarness({ activations: [{ activation_id: 'one' }, { activation_id: 'two' }] });
  await assert.rejects(harness.run(), /NEW_FUNCTION_ACTIVATION_REQUIRED/);
});


test('Flow warm-up retries timeout activations returned by the synchronous API', async () => {
  const harness = stagingHarness({ clockIncrement: 1000, warmActivations: [
    { backend: 'native', status: 'failure', status_code: 502, result: { code: 'timeout', detail: { reason: 'deadline_exceeded' } } },
  ] });
  // The API returns 202 for both success and failure; the persisted activation decides.
  const report = await harness.run();
  assert.equal(report.warmup.attempts, 2);
});


test('Flow warm-up rejects completed handler failures and non-native activations without retrying', async () => {
  for (const activation of [
    { backend: 'native', status: 'failure', status_code: 502, result: { code: 'execution_failed' } },
    { backend: 'knative', status: 'success' },
  ]) {
    const harness = stagingHarness({ warmActivations: [activation] });
    await assert.rejects(harness.run(), error => {
      assert.equal(error.report.warmup.attempts, 1);
      assert.equal(error.report.steps['restore-selection'], 'passed');
      assert.equal(error.report.steps['move-back'], 'passed');
      return true;
    });
    assert.equal(harness.requests.filter(([path]) => path.endsWith('/invocations')).length, 1);
  }
});


test('Flow warm-up retries a transport timeout within the same total deadline', async () => {
  const harness = stagingHarness({ warmTimeout: true, clockIncrement: 1000 });
  const report = await harness.run();
  assert.deepEqual(report.warmup, { attempts: 2, durationMs: 1000 });
});

test('Native-only proof executes its ordered steps without publishing a cohort', async () => {
  const { nativeSteps, flowNativeEvidence } = await import('../support/flow-alpha-evidence.mjs');
  for (const available of [true, false]) {
    const h = stagingHarness({ controlDefinition: { nodes: [{ id: 'root', type: 'parallel' }, { id: 'child', type: 'sub-flow' }] }, refusalNode: 'child' });
    h.env.FUNCTIONS_KNATIVE_AVAILABLE = String(available);
    const order = [];
    const report = await h.run({ nativeOnly: true, inMemory: true, onStep: name => order.push(name) });
    assert.deepEqual(order, nativeSteps);
    assert.deepEqual(h.commands, []);
    assert.equal(report.tenantId, h.config.tenantId);
    assert.equal(report.native.cohortVersion, null);
    assert.equal(report.listed, true);
    assert.equal(report.refused.nodeId, 'child');
    assert.equal(report.functionSelection.restored, available ? 'knative' : 'native');
    assert.equal(Boolean(report.functionSelection.retainedReason), !available);
    assert.ok(flowNativeEvidence(report).notTested.includes('Temporal'));
  }
});
test('Native-only proof refuses Temporal before any publication or API request', async () => {
  const h = stagingHarness();
  h.env.TEMPORAL_ADDRESS = 'temporal:7233';
  await assert.rejects(h.run({ nativeOnly: true, inMemory: true }), /TEMPORAL_MUST_BE_ABSENT/);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.requests, []);
});

test('Native-only proof refuses a workspace cohort entry before any mutation', async () => {
  const h = stagingHarness({ activeCohort: { version: 1, entries: [{ tenantId: 'tenant', workspaceId: 'workspace', flowId: 'supported', version: 1 }] } });
  await assert.rejects(h.run({ nativeOnly: true, inMemory: true }), /TEST_WORKSPACE_MUST_START_OUTSIDE_COHORT/);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.requests, []);
});

for (const [name, overrides, reason] of [
  ['supported node named', { refusalNode: 'supported' }, /REFUSAL_NODE_REQUIRED/],
  ['start accepted', { refusalStatus: 201 }, /UNSUPPORTED_FLOW_MUST_BE_REFUSED/],
  ['no unsupported node', { controlDefinition: { nodes: [{ id: 'root', type: 'wait', duration: 'PT1S' }] } }, /CONTROL_UNSUPPORTED_NODE_REQUIRED/],
]) test(`Native-only refusal fails when ${name}`, async () => {
  const h = stagingHarness({ controlDefinition: { nodes: [{ id: 'root', type: 'sub-flow' }, { id: 'supported', type: 'parallel' }] }, ...overrides });
  h.env.FUNCTIONS_KNATIVE_AVAILABLE = 'false';
  await assert.rejects(h.run({ nativeOnly: true, inMemory: true }), reason);
});
