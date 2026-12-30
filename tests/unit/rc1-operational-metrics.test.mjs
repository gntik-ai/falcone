import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createMetricRefresh } from '../../packages/observability/operational-metrics.mjs';
import { harness, runId } from '../support/workflow-backend.mjs';
import * as executor from '../../apps/control-plane-executor/src/runtime/metrics-registry.mjs';
import * as control from '../../apps/control-plane/metrics-registry.mjs';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

const sample = (text, name, labels = '') => Number(text.split('\n').find(line => line.startsWith(`${name}${labels} `))?.split(' ').at(-1) ?? 0);
const delta = (registry, name, labels, action) => {
  const before = sample(registry.renderMetrics(), name, labels);
  action();
  assert.equal(sample(registry.renderMetrics(), name, labels), before + 1);
};

test('executor events change only their bounded series and never expose identifiers', () => {
  for (const type of ['manual', 'cron', 'webhook', 'platform_event', 'retry', 'other']) {
    delta(executor, 'falcone_flow_runs_started_total', `{start_type="${type}"}`, () => executor.recordFlowRunStarted(type));
  }
  for (const result of ['succeeded', 'failed', 'cancelled', 'terminated', 'timed_out', 'other']) {
    delta(executor, 'falcone_flow_runs_ended_total', `{result="${result}"}`, () => executor.recordFlowRunEnded(result));
  }
  delta(executor, 'falcone_flow_starts_rejected_total', '{start_type="cron",reason="overlap"}', () => executor.recordFlowStartRejected('cron', 'overlap'));
  executor.recordFlowRunStarted('tenant-secret-id');
  executor.recordFlowRunEnded('run-secret-id');
  executor.recordFlowStartRejected('flow-secret-id', 'user-secret-id');
  executor.recordScheduledStartDelay(12);
  executor.recordFlowEngineResponse(true);
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_scheduled_start_delay_seconds'), 12);
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_engine_last_request_success'), 1);
  executor.recordFlowEngineResponse(false);
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_engine_last_request_success'), 0);
  assert.doesNotMatch(executor.renderMetrics(), /secret-id/);
});

test('Function outcomes, full pools and duration are independent and bounded', () => {
  const before = sample(control.renderMetrics(), 'falcone_function_pool_full_total');
  for (const [outcome, result] of Object.entries({ success: 'success', user: 'function_error', timeout: 'time_limit', refused: 'refused', platform: 'platform_error' })) {
    delta(control, 'falcone_function_calls_ended_total', `{result="${result}"}`, () => control.recordFunctionCall({ outcome }, 0.125));
  }
  assert.equal(sample(control.renderMetrics(), 'falcone_function_pool_full_total'), before);
  delta(control, 'falcone_function_pool_full_total', '', () => control.recordFunctionCall({ outcome: 'refused', poolFull: true, result: { code: 'busy', detail: { reason: 'at_capacity' } } }, 30));
  control.recordFunctionCall({ outcome: 'Function-secret-id' }, Infinity);
  control.recordFunctionPoolResponse('workspace-secret-id', true);
  assert.doesNotMatch(control.renderMetrics(), /secret-id|Infinity|NaN/);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_pool_last_request_success', '{pool="other"}'), 1);
  const count = sample(control.renderMetrics(), 'falcone_function_call_duration_seconds_count');
  assert.equal(sample(control.renderMetrics(), 'falcone_function_call_duration_seconds_bucket', '{le="+Inf"}'), count);
});

test('refreshes allow one read per 30 seconds, retain good data on failure and never overlap stalled reads', async () => {
  let now = 0, reads = 0, value = 0, resolve;
  let mode = 'good';
  const refresh = createMetricRefresh(() => {
    reads++;
    if (mode === 'failed') throw new Error('database unavailable');
    if (mode === 'slow') return new Promise(done => { resolve = done; });
    return 7;
  }, next => { value = next; }, { now: () => now });
  refresh(); refresh(); await setImmediate();
  assert.equal(reads, 1); assert.equal(value, 7);
  now = 29999; refresh(); await setImmediate(); assert.equal(reads, 1);
  now = 30000; mode = 'failed'; refresh(); await setImmediate();
  assert.equal(reads, 2); assert.equal(value, 7);
  now = 60000; mode = 'slow'; refresh(); await setImmediate();
  now = 1000000; refresh(); await setImmediate(); assert.equal(reads, 3);
  resolve(8); await setImmediate(); assert.equal(value, 8);
});

for (const [service, registry, configure] of [
  ['executor', executor, executor.configureFlowRunMetrics],
  ['control plane', control, control.configureFunctionBuildMetrics],
]) {
  test(`${service} renders cached Prometheus metrics during database outage and stalled reads`, async () => {
    let reads = 0;
    configure({ query(options) { reads++; assert.equal(options.query_timeout, 1000); throw new Error('offline'); } });
    registry.renderMetrics(); await setImmediate();
    for (let i = 0; i < 10; i++) assert.match(registry.renderMetrics(), /# TYPE falcone_http_requests_total counter/);
    await setImmediate(); assert.equal(reads, 1);
    configure({ query() { reads++; return new Promise(() => {}); } });
    registry.renderMetrics(); await setImmediate();
    const before = reads;
    for (let i = 0; i < 10; i++) registry.renderMetrics();
    await setImmediate(); assert.equal(reads, before);
  });
}

test('native start replay and repeated terminal reads count each run exactly once during a stalled metrics read', { timeout: 2000 }, async t => {
  const h = await harness(t);
  executor.configureFlowRunMetrics({ query: () => new Promise(() => {}) });
  executor.renderMetrics();
  const beforeStart = sample(executor.renderMetrics(), 'falcone_flow_runs_started_total', '{start_type="manual"}');
  const started = await h.request();
  assert.equal(started.status, 201);
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_runs_started_total', '{start_type="manual"}'), beforeStart + 1);
  const beforeEnd = sample(executor.renderMetrics(), 'falcone_flow_runs_ended_total', '{result="failed"}');
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'FAILED' } });
  for (let i = 0; i < 2; i++) assert.equal((await h.request('GET', '/' + started.body.executionId)).status, 200);
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_runs_ended_total', '{result="failed"}'), beforeEnd + 1);
  const response = await fetch(h.publicUrl + '/metrics');
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.doesNotMatch(text, new RegExp(runId));
});

test('dispatch counts one call after busy retries and keeps pool health independent of the call result', { timeout: 2000 }, async () => {
  const { snapshot, input, context } = nativeFixture();
  let clock = Date.now(), requests = 0;
  const before = sample(control.renderMetrics(), 'falcone_function_calls_ended_total', '{result="success"}');
  const beforeFull = sample(control.renderMetrics(), 'falcone_function_pool_full_total');
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, metricPool: 'pool_1', now: () => clock,
    sleep: async ms => { clock += ms; }, fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      if (++requests < 3) return Response.json({ status: 503, code: 'busy', message: 'At capacity', detail: { reason: 'at_capacity' }, retryable: true }, { status: 503 });
      return Response.json(workerResult(JSON.parse(options.body)));
    } });
  control.configureFunctionBuildMetrics({ query: () => new Promise(() => {}) });
  control.renderMetrics();
  assert.equal((await invoke(snapshot, input, context)).status, 'success');
  assert.equal(requests, 3);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_calls_ended_total', '{result="success"}'), before + 1);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_pool_full_total'), beforeFull);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_pool_last_request_success', '{pool="pool_1"}'), 1);
});

test('build snapshots fold unknown database values without leaking ids and update each language/result exactly', async () => {
  let now = 0, reads = 0;
  const rows = [{ language: 'python', result: 'succeeded', total: '1' }, { language: 'java', result: 'failed', total: '2' },
    { language: 'tenant-secret-id', result: 'run-secret-id', total: '1' }, { language: 'Function-secret-id', result: 'workspace-secret-id', total: '2' }];
  control.configureFunctionBuildMetrics({ query: async () => { reads++; return { rows }; } }, { now: () => now });
  control.renderMetrics(); await setImmediate();
  assert.equal(sample(control.renderMetrics(), 'falcone_function_builds_ended_total', '{language="python",result="succeeded"}'), 1);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_builds_ended_total', '{language="java",result="failed"}'), 2);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_builds_ended_total', '{language="other",result="other"}'), 3);
  rows[0].total = '2'; now = 29999;
  control.renderMetrics(); await setImmediate(); assert.equal(reads, 1);
  now = 30000; control.renderMetrics(); await setImmediate();
  assert.equal(sample(control.renderMetrics(), 'falcone_function_builds_ended_total', '{language="python",result="succeeded"}'), 2);
  assert.doesNotMatch(control.renderMetrics(), /secret-id/);
});

test('active run snapshot uses one query and reports count and elapsed oldest age', async () => {
  let reads = 0;
  executor.configureFlowRunMetrics({ query: async options => { assert.match(options.text, /parent_execution_id IS NULL/); reads++; return { rows: [{ active: '3', oldest: new Date(Date.now() - 60000) }] }; } });
  executor.renderMetrics(); await setImmediate();
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_runs_active'), 3);
  assert.ok(sample(executor.renderMetrics(), 'falcone_flow_oldest_active_run_age_seconds') >= 60);
  assert.equal(reads, 1);
});

test('both services expose valid Prometheus text with consistent histogram counts', async () => {
  const { parsePrometheusText } = await import('../support/prometheus-text.mjs');
  for (const registry of [executor, control]) assert.ok(parsePrometheusText(registry.renderMetrics()).size > 10);
});


test('control plane /metrics answers during a database outage and a stalled count', { timeout: 3000 }, async () => {
  const { startMetricsServer } = await import('./helpers/control-plane-metrics-server.mjs');
  const server = await startMetricsServer({ databasePool: { query() { throw new Error('offline'); } } });
  for (const query of [() => Promise.reject(new Error('offline')), () => new Promise(() => {})]) {
    control.configureFunctionBuildMetrics({ query });
    const response = await server.request('/metrics');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /version=0.0.4/);
    assert.match(response.body, /falcone_function_call_duration_seconds_count/);
    await setImmediate();
  }
});


test('engine health is absent before its first request', async () => {
  const fresh = await import('../../apps/control-plane-executor/src/runtime/metrics-registry.mjs?fresh-health');
  assert.doesNotMatch(fresh.renderMetrics(), /^falcone_flow_engine_last_request_success /m);
});

test('unreachable pools never count as full pools', { timeout: 2000 }, async () => {
  const { snapshot, input, context } = nativeFixture();
  let clock = Date.now();
  const before = sample(control.renderMetrics(), 'falcone_function_pool_full_total');
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, metricPool: 'pool_2', now: () => clock,
    sleep: async ms => { clock += ms; }, fetchImpl: async url => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      throw Object.assign(new Error('offline'), { cause: { code: 'ECONNREFUSED' } });
    } });
  await invoke(snapshot, input, context);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_pool_full_total'), before);
  assert.equal(sample(control.renderMetrics(), 'falcone_function_pool_last_request_success', '{pool="pool_2"}'), 0);
});

test('all start paths share stable refusal reasons', () => {
  for (const [code, reason] of Object.entries({ INVALID_INPUT: 'invalid_input', QUOTA_EXCEEDED: 'quota',
    WORKFLOW_START_FORBIDDEN: 'forbidden', WORKFLOW_BACKEND_UNAVAILABLE: 'unavailable',
    FLOW_CHAIN_LIMIT: 'chain_limit', EVENT_TOO_LARGE: 'invalid_event', INVALID_EVENT_INPUT: 'invalid_event',
    filtered: 'filtered', missed: 'expired', skipped: 'paused', UNKNOWN: 'refused' })) {
    assert.equal(executor.flowStartRejectionReason(code), reason);
    assert.equal(executor.flowStartRejectionReason({ code }), reason);
  }
});

test('caller cancellation and invalid JSON answers preserve engine health semantics', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { createNativeWorkflowBackend } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const { identity: callerIdentity, flowId } = await import('../support/workflow-backend.mjs');
  const keys = generateKeyPairSync('ed25519');
  const params = { identity: callerIdentity, flowId, executionId: 'parent' };
  let mode = 'abort';
  const controller = new AbortController();
  const backend = createNativeWorkflowBackend({ baseUrl: 'http://localhost', issuer: 'test', audience: 'test', caller: 'test', keyId: 'test',
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    runStore: new Map([['parent', { ...callerIdentity, flowId, runId }]]),
    fetchImpl: async () => {
      if (mode === 'abort') { controller.abort(); throw new Error('aborted'); }
      if (mode === 'offline') throw new Error('offline');
      return new Response('<html>proxy error</html>', { status: 502 });
    } });
  executor.recordFlowEngineResponse(true);
  await assert.rejects(backend.events(params, { wait: 20, signal: controller.signal }));
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_engine_last_request_success'), 1);
  mode = 'offline';
  await assert.rejects(backend.events(params));
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_engine_last_request_success'), 0);
  mode = 'html';
  await assert.rejects(backend.events(params));
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_engine_last_request_success'), 1);
});

test('retry preparation and engine refusals count once under retry', async t => {
  const h = await harness(t);
  const started = await h.request();
  const { identity: callerIdentity, flowId } = await import('../support/workflow-backend.mjs');
  const params = { identity: callerIdentity, flowId, executionId: started.body.executionId, operation: 'retry_execution' };
  for (const [reason, prepareNativeStart] of [
    ['quota', async () => { throw Object.assign(new Error('quota'), { code: 'QUOTA_EXCEEDED' }); }],
    ['refused', async () => ({ workflowId: 'retried' })],
  ]) {
    h.reply(409, {});
    const labels = `{start_type="retry",reason="${reason}"}`;
    const before = sample(executor.renderMetrics(), 'falcone_flow_starts_rejected_total', labels);
    await assert.rejects(h.native.execute(params, undefined, { prepareNativeStart }));
    assert.equal(sample(executor.renderMetrics(), 'falcone_flow_starts_rejected_total', labels), before + 1);
  }
});

test('child terminal reads do not increment top-level ended counts', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.runStore.get(started.body.executionId).parentExecutionId = 'parent';
  const before = sample(executor.renderMetrics(), 'falcone_flow_runs_ended_total', '{result="failed"}');
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'FAILED' } });
  const { identity: callerIdentity, flowId } = await import('../support/workflow-backend.mjs');
  await h.native.execute({ identity: callerIdentity, flowId, executionId: started.body.executionId, operation: 'get_execution' }, undefined, {});
  assert.ok(h.runStore.get(started.body.executionId).finishedAt);
  assert.equal(sample(executor.renderMetrics(), 'falcone_flow_runs_ended_total', '{result="failed"}'), before);
});
