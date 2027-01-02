import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { httpIdempotencyContext } from '../../packages/internal-contracts/src/http-idempotency.mjs';
import { harness as baseHarness, identity, flowId, runId } from '../support/workflow-backend.mjs';

async function harness(t, options) {
  const h = await baseHarness(t, options);
  await h.store.createDefinition({ ...identity, flowId, name: 'Continuation test flow' });
  return h;
}

// Small, unmodified schemas from the administrator's supplied engine contract.
const contract = JSON.parse(readFileSync(new URL('../fixtures/workflow-continuation-contract.json', import.meta.url)));
const ajv = new Ajv({ strict: false });
const validators = Object.fromEntries(Object.entries(contract.schemas).map(([name, schema]) => [name, ajv.compile(schema)]));
function valid(name, body) {
  assert.equal(validators[name](body), true, JSON.stringify(validators[name].errors));
  return body;
}
const retry = (h, executionId, options = {}) => h.executor.executeFlows({ operation: 'retry_execution', identity, flowId, executionId, ...options }, { workflowBackend: h.workflowBackend });

for (const repeatUnknown of [undefined, false, true]) test(`native continuation forwards consent ${repeatUnknown} with the pinned version and current caller`, async t => {
  const h = await harness(t);
  const started = await h.request();
  await h.store.insertVersion({ ...identity, flowId, definition: { apiVersion: 'v1.0', nodes: [] } });
  h.respond(call => {
    assert.equal(call.path, `/runs/${runId}/rerun`);
    valid('RerunRequest', call.body);
    assert.deepEqual({ ...call.body, idempotencyKey: 'key' }, { idempotencyKey: 'key', from: 'failed', repeatUnknown: repeatUnknown ?? false });
    assert.equal(call.claims.actorSubject, identity.actorId);
    return { status: 201, body: valid('RerunReceipt', { runId: 'continued', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['first', 'parallel.left', 'loop'] }) };
  });
  const result = await retry(h, started.body.executionId, { from: 'failed', ...(repeatUnknown === undefined ? {} : { repeatUnknown }) });
  assert.equal(result.version, 1);
  assert.equal(result.continued, true);
  assert.equal(result.retriedFrom, started.body.executionId);
  assert.deepEqual(result.resumedFrom, ['first', 'parallel.left', 'loop']);
  assert.equal((await h.runStore.get(result.executionId)).triggerType, 'manual');
});

for (const [reason, code] of [
  ['run_not_failed', 'RUN_NOT_FAILED'], ['child_run', 'RUN_IS_CHILD'],
  ['state_unavailable', 'RUN_NOT_RESUMABLE'], ['start_request_unavailable', 'RUN_NOT_RESUMABLE'],
  ['unsupported_plan', 'RUN_NOT_RESUMABLE'], ['outcome_unknown', 'RUN_OUTCOME_UNKNOWN'],
  ['idempotency_conflict', 'WORKFLOW_START_CONFLICT'],
]) test(`native continuation maps engine ${reason} without recording a run`, async t => {
  const h = await harness(t);
  const started = await h.request();
  const body = valid('RerunUnavailable', { reason, ...(reason === 'outcome_unknown' ? { stepIds: ['pay', 'email'] } : {}) });
  h.reply(409, body);
  await assert.rejects(retry(h, started.body.executionId, { from: 'failed' }), error => {
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, code);
    if (reason === 'outcome_unknown') assert.deepEqual(error.stepIds, ['pay', 'email']);
    return true;
  });
  assert.equal(h.runStore.size, 1);
});

test('native continuation reports an older engine refusal without starting from the beginning', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.reply(400, { reason: 'invalid_request' });
  await assert.rejects(retry(h, started.body.executionId, { from: 'failed' }), { statusCode: 400, code: 'RUN_CONTINUATION_UNSUPPORTED' });
  assert.equal(h.calls.at(-1).body.from, 'failed');
  assert.equal(h.runStore.size, 1);
});

test('native rerun keeps the legacy engine request when continuation is absent', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.reply(201, valid('RerunReceipt', { runId: 'fresh', acceptance: 'accepted', rerunOf: runId }));
  const result = await retry(h, started.body.executionId);
  assert.deepEqual(Object.keys(h.calls.at(-1).body), ['idempotencyKey']);
  assert.equal(result.continued, undefined);
  assert.equal(result.resumedFrom, undefined);
});

for (const options of [{ repeatUnknown: true }, { repeatUnknown: false }, { from: 'start' }, { from: 'failed', repeatUnknown: 'true' }]) test(`native rerun rejects invalid internal options ${JSON.stringify(options)}`, async t => {
  const h = await harness(t);
  const started = await h.request();
  const before = h.calls.length;
  await assert.rejects(retry(h, started.body.executionId, options), { statusCode: 400, code: 'INVALID_WORKFLOW_REQUEST' });
  assert.equal(h.calls.length, before);
});

test('native continuation preserves the HTTP operation key after a lost engine answer', async t => {
  const h = await harness(t);
  const started = await h.request();
  let first = true;
  const keys = new Set();
  h.respond(call => {
    keys.add(call.body.idempotencyKey);
    const cut = first; first = false;
    return { status: cut ? 201 : 200, cut, body: valid('RerunReceipt', { runId: 'one-run', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['first'] }) };
  });
  const send = () => httpIdempotencyContext.run({ requestKey: 'same-operation' }, () => retry(h, started.body.executionId, { from: 'failed' }));
  await assert.rejects(send(), { statusCode: 503 });
  assert.equal((await send()).runId, 'one-run');
  assert.deepEqual([...keys], ['falcone-http:same-operation']);
});

for (const malformed of [undefined, null, 'first', [null], ['']]) test(`native continuation rejects malformed resumedFrom ${JSON.stringify(malformed)}`, async t => {
  const h = await harness(t);
  const started = await h.request();
  h.reply(201, { runId: 'new-run', acceptance: 'accepted', rerunOf: runId, resumedFrom: malformed });
  await assert.rejects(retry(h, started.body.executionId, { from: 'failed' }), { statusCode: 502, code: 'WORKFLOW_BACKEND_INVALID_RESPONSE' });
  assert.equal(h.runStore.size, 1);
});

test('native run reader accepts engine continuation metadata with the existing run shape', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'FAILED' }, rerunOf: 'source', resumedFrom: ['first'] });
  const read = await h.request('GET', '/' + encodeURIComponent(started.body.executionId));
  assert.equal(read.status, 200);
  assert.equal(read.body.status, 'Failed');
});

for (const metadata of [{ rerunOf: 12 }, { resumedFrom: null }, { resumedFrom: [''] }, { resumedFrom: [12] }]) test(`compatible run reader rejects malformed continuation metadata ${JSON.stringify(metadata)}`, async t => {
  const h = await harness(t);
  const started = await h.request();
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'FAILED' }, ...metadata });
  const read = await h.request('GET', '/' + encodeURIComponent(started.body.executionId));
  assert.equal(read.status, 502);
  assert.equal(read.body.code, 'WORKFLOW_BACKEND_INVALID_RESPONSE');
});

for (const stepIds of [undefined, null, 'payment', [null], ['']]) test(`native continuation rejects malformed unknown-outcome steps ${JSON.stringify(stepIds)}`, async t => {
  const h = await harness(t);
  const started = await h.request();
  h.reply(409, { reason: 'outcome_unknown', stepIds });
  await assert.rejects(retry(h, started.body.executionId, { from: 'failed' }), { statusCode: 502, code: 'WORKFLOW_BACKEND_INVALID_RESPONSE' });
});

test('native continuation retains scope isolation before sending options to the engine', async t => {
  const h = await harness(t);
  const started = await h.request();
  const before = h.calls.length;
  for (const scope of [{ ...identity, tenantId: 'foreign' }, { ...identity, workspaceId: 'foreign' }]) {
    await assert.rejects(h.executor.executeFlows({ operation: 'retry_execution', identity: scope, flowId, executionId: started.body.executionId, from: 'failed' }, { workflowBackend: h.workflowBackend }), { statusCode: 404 });
  }
  assert.equal(h.calls.length, before);
});

test('native concurrent continuation refusals leave engine-derived quota usage unchanged', async t => {
  const quotas = [], audit = [];
  const h = await harness(t, { quotaGate: { enforce: (dimension, context) => quotas.push({ dimension, usage: context.currentUsage }) }, auditSink: event => audit.push(event) });
  const started = await h.request();
  quotas.length = 0;
  h.respond(call => call.method === 'GET'
    ? { status: 200, body: { runs: [] } }
    : { status: 409, body: valid('RerunUnavailable', { reason: 'state_unavailable' }) });
  const results = await Promise.allSettled([retry(h, started.body.executionId, { from: 'failed' }), retry(h, started.body.executionId, { from: 'failed' })]);
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.code, 'RUN_NOT_RESUMABLE');
  }
  assert.equal(quotas.length, 4);
  assert.ok(quotas.every(check => check.usage === 0));
  assert.equal(h.runStore.size, 1);
  assert.equal(audit.filter(event => event.eventType === 'flow.execution_started').length, 1);
});

test('native continuation permits another continuation and continuation of a continued run', async t => {
  const h = await harness(t);
  const started = await h.request();
  let number = 0;
  const keys = new Set();
  h.respond(call => {
    keys.add(call.body.idempotencyKey);
    return { status: 201, body: valid('RerunReceipt', { runId: `continued-${++number}`, acceptance: 'accepted', rerunOf: decodeURIComponent(call.path.split('/')[2]), resumedFrom: ['failed-step'] }) };
  });
  const first = await retry(h, started.body.executionId, { from: 'failed' });
  const second = await retry(h, started.body.executionId, { from: 'failed' });
  const third = await retry(h, first.executionId, { from: 'failed' });
  assert.notEqual(first.executionId, second.executionId);
  assert.equal(third.retriedFrom, first.executionId);
  assert.equal(h.calls.at(-1).path, '/runs/continued-1/rerun');
  assert.equal(keys.size, 3);
});

for (const options of [{ extra: true }, { from: 'start' }, { from: null }, { from: 'failed', repeatUnknown: 'true' }, { repeatUnknown: true }, { repeatUnknown: false }, null, []]) test(`public retry validates its contract ${JSON.stringify(options)}`, async t => {
  const h = await harness(t);
  const started = await h.request();
  const before = h.calls.length;
  const result = await h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, options);
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'INVALID_WORKFLOW_REQUEST');
  assert.equal(h.calls.length, before);
});

test('public continuation forwards options and exposes unknown outcome step IDs', async t => {
  const h = await harness(t);
  const started = await h.request();
  const suffix = `/${encodeURIComponent(started.body.executionId)}/retries`;
  h.reply(409, valid('RerunUnavailable', { reason: 'outcome_unknown', stepIds: ['pay', 'email'] }));
  const refused = await h.request('POST', suffix, { from: 'failed' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'RUN_OUTCOME_UNKNOWN');
  assert.deepEqual(refused.body.stepIds, ['pay', 'email']);
  h.reply(201, valid('RerunReceipt', { runId: 'continued', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['first'] }));
  const accepted = await h.request('POST', suffix, { from: 'failed', repeatUnknown: true });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.body.continued, true);
  assert.deepEqual(accepted.body.resumedFrom, ['first']);
  assert.deepEqual({ ...h.calls.at(-1).body, idempotencyKey: 'key' }, { idempotencyKey: 'key', from: 'failed', repeatUnknown: true });
});

test('public continuation replays a lost engine answer and double clicks with one accepted run', async t => {
  const { idempotencyDatabase } = await import('../helpers/idempotency-database.mjs');
  const h = await harness(t, { idempotencyPool: idempotencyDatabase() });
  const started = await h.request();
  const suffix = `/${encodeURIComponent(started.body.executionId)}/retries`;
  const keys = new Set();
  let first = true;
  h.respond(call => {
    valid('RerunRequest', call.body);
    keys.add(call.body.idempotencyKey);
    const cut = first; first = false;
    return { status: cut ? 201 : 200, cut, body: valid('RerunReceipt', { runId: 'one-continued-run', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['failed-step'] }) };
  });
  const send = () => h.request('POST', suffix, { from: 'failed' }, { 'idempotency-key': 'continuation-one' });
  assert.equal((await send()).status, 503);
  const results = await Promise.all([send(), send()]);
  assert.ok(results.some(result => result.status === 201));
  for (const result of results) assert.ok([201, 409].includes(result.status));
  const replay = await send();
  assert.equal(replay.status, 201);
  assert.equal(replay.body.runId, 'one-continued-run');
  assert.equal(keys.size, 1);
  assert.equal(h.runStore.size, 2);
});

for (const lostAnswer of [false, true]) for (const statusCode of [403, 429]) test(`public continuation recovers from preflight ${statusCode} with the same key after lost answer ${lostAnswer}`, async t => {
  const { idempotencyDatabase } = await import('../helpers/idempotency-database.mjs');
  let refused = false;
  const h = await harness(t, {
    idempotencyPool: idempotencyDatabase(),
    quotaGate: { enforce(dimension) {
      if (refused && dimension === 'flow_starts_per_minute') throw Object.assign(new Error('Start temporarily refused'), { statusCode, code: statusCode === 429 ? 'QUOTA_EXCEEDED' : 'FORBIDDEN' });
    } },
  });
  const started = await h.request();
  const engineRuns = new Map();
  const engineKeys = [];
  h.respond(call => {
    if (call.method === 'GET') return { status: 200, body: { runs: [] } };
    valid('RerunRequest', call.body);
    const key = call.body.idempotencyKey;
    engineKeys.push(key);
    const existing = engineRuns.has(key);
    if (!existing) engineRuns.set(key, valid('RerunReceipt', { runId: 'one-continued-run', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['failed-step'] }));
    return { status: existing ? 200 : 201, cut: lostAnswer && !existing, body: engineRuns.get(key) };
  });
  const send = () => h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, { from: 'failed', repeatUnknown: false }, { 'idempotency-key': 'continuation-preflight' });
  if (lostAnswer) assert.equal((await send()).status, 503);
  refused = true;
  const callsBefore = engineKeys.length;
  assert.equal((await send()).status, statusCode);
  assert.equal(engineKeys.length, callsBefore);
  assert.equal(h.runStore.size, 1);
  refused = false;
  const accepted = await send();
  assert.equal(accepted.status, 201);
  assert.equal(accepted.body.runId, 'one-continued-run');
  assert.equal(engineRuns.size, 1);
  assert.equal(new Set(engineKeys).size, 1);
  assert.equal(engineKeys.length, lostAnswer ? 2 : 1);
  assert.equal(h.runStore.size, 2);
  assert.equal((await send()).status, 201);
  assert.equal(h.runStore.size, 2);
  assert.equal(engineKeys.length, lostAnswer ? 2 : 1);
});

test('continued run metadata links both ways and keeps authoritative engine step data', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.reply(201, valid('RerunReceipt', { runId: 'continued', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['pay'] }));
  const continued = await retry(h, started.body.executionId, { from: 'failed' });
  h.respond(call => call.path.includes('/nodes') ? { status: 200, body: { runId: 'continued', nodes: [{ nodeId: 'review', status: 'done', reused: true, output: { token: '***' }, decision: { approved: true, decidedBy: 'person', decidedAt: '2027-01-01T10:01:00Z' }, startedAt: '2027-01-01T10:00:00Z', endedAt: '2027-01-01T10:01:00Z' }] } }
    : call.path.includes('/events') ? { status: 200, body: { events: [], nextAfter: 0, terminal: true } }
      : { status: 200, body: { runId: 'continued', acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'FAILED' }, rerunOf: runId, resumedFrom: ['pay'] } });
  const read = await h.request('GET', `/${encodeURIComponent(continued.executionId)}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.continuedFrom, started.body.executionId);
  assert.deepEqual(read.body.resumedFrom, ['pay']);
  assert.equal(read.body.nodes[0].reused, true);
  assert.deepEqual(read.body.nodes[0].output, { token: '***' });
  assert.equal(read.body.nodes[0].decision.approved, true);
  assert.equal(read.body.nodes[0].attempts[0].startedAt, '2027-01-01T10:00:00Z');
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'FAILED' } });
  const source = await h.request('GET', `/${encodeURIComponent(started.body.executionId)}`);
  assert.deepEqual(source.body.continuations, [continued.executionId]);
});

test('Temporal continuation refuses explicitly instead of running every step', async t => {
  const h = await harness(t, { nativeAlpha: false });
  const result = await h.request('POST', '/legacy/retries', { from: 'failed' });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'RUN_CONTINUATION_UNSUPPORTED');
  assert.equal(h.calls.length, 0);
});

test('continuation refuses a deleted flow before contacting the engine', async t => {
  const h = await harness(t);
  const started = await h.request();
  await h.store.deleteDefinition({ ...identity, flowId });
  const before = h.calls.length;
  const result = await h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, { from: 'failed' });
  assert.equal(result.status, 404);
  assert.equal(result.body.code, 'FLOW_NOT_FOUND');
  assert.equal(h.calls.length, before);
});

for (const [role, allowed] of [['workspace_viewer', false], ['workspace_developer', true], ['workspace_admin', true], ['workspace_service_account', true]]) test(`public continuation enforces ${role} run rights`, async t => {
  const caller = { ...identity, actorId: `caller-${role}`, roles: [role], ...(role === 'workspace_service_account' ? { serviceAccount: true } : {}) };
  const h = await harness(t, { verifiedIdentities: { verified: identity, caller } });
  const started = await h.request();
  h.reply(201, valid('RerunReceipt', { runId: 'continued', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['failed-step'] }));
  const before = h.calls.length;
  const result = await h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, { from: 'failed' }, { authorization: 'Bearer caller' });
  assert.equal(result.status, allowed ? 201 : 403);
  if (allowed) assert.equal(h.calls.at(-1).claims.actorSubject, caller.actorId);
  else assert.equal(h.calls.length, before);
});

test('continuation enforces the four million byte HTTP body limit before engine access', async t => {
  const h = await harness(t);
  const started = await h.request();
  const before = h.calls.length;
  const result = await h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, { from: 'failed', extra: 'x'.repeat(4_000_000) });
  assert.equal(result.status, 413);
  assert.equal(h.calls.length, before);
});

const previewTask = id => ({ id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: {} } });
const recordedPreviews = JSON.parse(readFileSync(new URL('../fixtures/workflow-continuation-previews.json', import.meta.url))).fixtures;
for (const fixture of [
  ...recordedPreviews.map(fixture => ({ ...fixture, restarted: fixture.resumedFrom })),
  { name: 'sequence', steps: [{ id: 'root', type: 'sequence', steps: ['first', 'pay', 'later'] }, ...['first', 'pay', 'later'].map(previewTask)], nodes: [{ nodeId: 'root', status: 'failed' }, { nodeId: 'first', status: 'done' }, { nodeId: 'pay', status: 'failed' }, { nodeId: 'later', status: 'skipped' }], restarted: ['pay'], kept: ['first'] },
  { name: 'parallel including an unvisited branch', steps: [{ id: 'root', type: 'parallel', branches: ['first', 'pay', 'other'] }, ...['first', 'pay', 'other'].map(previewTask)], nodes: [{ nodeId: 'root', status: 'failed' }, { nodeId: 'first', status: 'done' }, { nodeId: 'pay', status: 'failed' }, { nodeId: 'other', status: 'skipped' }], restarted: ['pay', 'other'], kept: ['first'] },
  { name: 'approval with an existing decision', steps: [{ id: 'review', type: 'approval' }, previewTask('pay')], nodes: [{ nodeId: 'review', status: 'done', decision: { approved: true, decidedBy: 'person', decidedAt: '2027-01-01T10:00:00Z' } }, { nodeId: 'pay', status: 'failed' }], restarted: ['pay'], kept: ['review'] },
  { name: 'completed sub-flow', steps: [{ id: 'child', type: 'sub-flow', flowId: 'child-flow', flowVersion: '1' }, previewTask('pay')], nodes: [{ nodeId: 'child', status: 'done' }, { nodeId: 'pay', status: 'failed' }], restarted: ['pay'], kept: ['child'] },
]) test(`saved continuation preview covers ${fixture.name}`, async t => {
  const h = await harness(t, { definition: { apiVersion: 'v1.1', nodes: fixture.steps } });
  const started = await h.request();
  h.respond(call => call.path.includes('/nodes') ? { status: 200, body: { runId, nodes: fixture.nodes } }
    : call.path.includes('/events') ? { status: 200, body: { events: (fixture.events ?? []).map((event, index) => ({ ...event, sequence: index + 1 })), nextAfter: fixture.events?.length ?? 0, terminal: true } }
      : { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: fixture.error ?? { code: 'FAILED' } } });
  const saved = await h.request('GET', `/${encodeURIComponent(started.body.executionId)}`);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.continuationPreview.kept.sort(), [...fixture.kept].sort());
  const receipt = valid('RerunReceipt', { runId: 'continued', acceptance: 'accepted', rerunOf: runId, resumedFrom: fixture.restarted });
  h.reply(201, receipt);
  const continued = await h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, { from: 'failed' });
  assert.equal(continued.status, 201);
  assert.deepEqual(saved.body.continuationPreview.restarted.sort(), continued.body.resumedFrom.sort());
});

test('continuation refuses a full start quota before the engine rerun', async t => {
  let full = false;
  const h = await harness(t, { quotaGate: { enforce(dimension) { if (full && dimension === 'flow_starts_per_minute') throw Object.assign(new Error('Start quota exceeded'), { statusCode: 429, code: 'QUOTA_EXCEEDED' }); } } });
  const started = await h.request();
  full = true;
  h.respond(call => {
    assert.equal(call.method, 'GET');
    return { status: 200, body: { runs: [] } };
  });
  const result = await h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, { from: 'failed' });
  assert.equal(result.status, 429);
  assert.equal(result.body.code, 'QUOTA_EXCEEDED');
  assert.equal(h.runStore.size, 1);
});

test('kept sub-flow steps remain readable without inherited child links', async t => {
  const h = await harness(t, { definition: { apiVersion: 'v1.1', nodes: [{ id: 'child', type: 'sub-flow', flowId: 'child-flow', flowVersion: '1' }, previewTask('pay')] } });
  const started = await h.request();
  h.reply(201, valid('RerunReceipt', { runId: 'continued', acceptance: 'accepted', rerunOf: runId, resumedFrom: ['pay'] }));
  const continued = await retry(h, started.body.executionId, { from: 'failed' });
  h.respond(call => call.path.includes('/nodes') ? { status: 200, body: { runId: 'continued', nodes: [{ nodeId: 'child', status: 'done', reused: true, output: { token: '***' } }] } }
    : call.path.includes('/events') ? { status: 200, body: { events: [], nextAfter: 0, terminal: true } }
      : call.path === '/runs/child-one' ? { status: 200, body: { runId: 'child-one', acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', parentRunId: runId, flowRef: 'child-flow', definitionVersion: '1', output: {} } }
        : { status: 200, body: { runId: 'continued', acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'FAILED' }, rerunOf: runId, resumedFrom: ['pay'] } });
  const read = await h.request('GET', `/${encodeURIComponent(continued.executionId)}`);
  assert.equal(read.status, 200);
  const node = read.body.nodes.find(node => node.nodeId === 'child');
  assert.equal(node.reused, true);
  assert.deepEqual(node.output, { token: '***' });
  assert.equal(node.childRun, undefined);
});
