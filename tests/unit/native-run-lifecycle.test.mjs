import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';
import { nativeNodes, nativeNodeStatus, nativeEventFrame } from '../../apps/control-plane-executor/src/runtime/native-run-observability.mjs';
import { createFlowMonitoringExecutor } from '../../apps/control-plane-executor/src/runtime/flow-monitoring-executor.mjs';

const pathFor = id => '/' + encodeURIComponent(id);
const at = '2026-12-25T01:00:00Z';
const later = '2026-12-25T01:00:01Z';
const events = [
  { sequence: 1, kind: 'run.started', at },
  { sequence: 2, kind: 'node.started', nodeId: 'invoke', at, input: { amount: 42 } },
  { sequence: 3, kind: 'task.failed', nodeId: 'invoke', at: later, error: { code: 'TIMEOUT', message: 'Timed out' } },
  { sequence: 4, kind: 'task.retry_scheduled', nodeId: 'invoke', attempt: 2, at: later },
  { sequence: 5, kind: 'task.scheduled', nodeId: 'invoke', operationId: '["invoke",2]', attempt: 2, at: later },
  { sequence: 6, kind: 'node.ended', nodeId: 'invoke', at: later, output: { answer: 42 } },
];
function fake(outcome = 'none') {
  return call => {
    const url = new URL(call.path, 'http://engine');
    const body = url.pathname === '/runs' ? { runs: [{ runId, outcome, status: outcome === 'none' ? 'running' : 'terminal', startedAt: new Date().toISOString() }] } : url.pathname.endsWith('/nodes') ? { runId, nodes: [{ nodeId: 'invoke', status: outcome === 'none' ? 'running' : outcome === 'succeeded' ? 'done' : outcome === 'failed' ? 'failed' : 'cancelled', attempt: 2, startedAt: at, endedAt: later }, { nodeId: 'unreached', status: outcome === 'none' ? 'pending' : 'skipped' }] }
      : url.pathname.endsWith('/events') ? { events: events.filter(e => e.sequence > Number(url.searchParams.get('after') ?? 0)), nextAfter: 6, terminal: outcome !== 'none' }
      : url.pathname.endsWith('/cancel') ? outcome === 'none' ? { runId, executionStatus: 'terminal', terminalOutcome: 'cancelled' } : { reason: 'already_terminal', runId }
      : url.pathname.endsWith('/rerun') ? { runId: 'rerun-new-id', acceptance: 'accepted', rerunOf: runId }
      : { runId, acceptance: 'accepted', executionStatus: outcome === 'none' ? 'running' : 'terminal', terminalOutcome: outcome, ...(outcome === 'succeeded' ? { output: { answer: 42 } } : {}), ...(outcome === 'failed' ? { error: { code: 'TIMEOUT' } } : {}) };
    return { status: url.pathname.endsWith('/cancel') && outcome !== 'none' ? 409 : 200, body };
  };
}

for (const [outcome, status] of [['none', 'Running'], ['succeeded', 'Completed'], ['failed', 'Failed'], ['cancelled', 'Cancelled']]) {
  test(`native ${status} run can be read, cancelled and rerun through public routes`, async t => {
    const audit = [], quotas = [];
    const h = await harness(t, { auditSink: event => audit.push(event), quotaGate: { enforce: (...args) => quotas.push(args) } });
    const credentials = [];
    const insert = h.store.executionCredentials.insert;
    h.store.executionCredentials.insert = async row => { credentials.push(row); return insert(row); };
    const started = await h.request();
    h.respond(fake(outcome));
    const suffix = pathFor(started.body.executionId);
    const read = await h.request('GET', suffix);
    assert.equal(read.status, 200);
    assert.equal(read.body.status, status);
    assert.equal(read.body.nodes[0].attempts.length, 2);
    assert.equal(read.body.nodes[0].input.amount, 42);
    assert.equal(read.body.nodes[0].output.answer, 42);
    assert.equal(read.body.nodes[0].error.code, 'TIMEOUT');
    assert.equal(read.body.nodes[1].status, outcome === 'none' ? 'scheduled' : 'skipped');
    const listed = await h.request('GET', '?backend=native');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items[0].status, status);
    assert.equal(listed.body.items[0].startedActor, identity.actorId);
    const cancel = await h.request('POST', suffix + '/cancellations');
    assert.equal(cancel.status, outcome === 'none' ? 202 : 404);
    const retried = await h.request('POST', suffix + '/retries');
    assert.equal(retried.status, 201);
    assert.notEqual(retried.body.executionId, started.body.executionId);
    assert.equal(retried.body.version, started.body.version);
    assert.equal((await h.locator.get(identity, retried.body.executionId)).backend, 'native');
    assert.equal(credentials.length, 2);
    assert.notEqual(credentials[0].ref_hash, credentials[1].ref_hash);
    assert.equal(quotas.length, 4);
    assert.equal(quotas[2][1].currentUsage, 1);
    assert.equal(quotas[3][1].currentUsage, outcome === 'none' ? 1 : 0);
    assert.equal(audit.filter(event => event.eventType === 'flow.execution_started').length, 2);
    assert.equal(h.calls.at(-1).path, `/runs/${runId}/rerun`);
    await assert.rejects(h.workflowBackend.execute({ operation: 'terminate_execution', identity, flowId, executionId: started.body.executionId }), { statusCode: 400, code: 'NATIVE_TERMINATE_UNSUPPORTED' });
  });
}

test('native list joins recorded runs, preserves newest order and follows pages with no row requests', async t => {
  const h = await harness(t);
  const ids = [];
  for (const id of [runId, 'older']) { h.reply(201, { runId: id, acceptance: 'accepted' }); ids.push((await h.request()).body.executionId); }
  const before = h.calls.length;
  h.respond(call => {
    const url = new URL(call.path, 'http://engine');
    assert.equal(url.pathname, '/runs');
    return { status: 200, body: url.searchParams.has('cursor') ? { runs: [{ runId: 'older', outcome: 'failed', startedAt: at, finishedAt: later }] }
      : { runs: [{ runId: 'unrecorded' }, { runId, outcome: 'succeeded', startedAt: later, finishedAt: later }], nextCursor: 'page-two' } };
  });
  const listed = await h.request('GET', '?backend=native');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.nextPageToken, undefined);
  const items = listed.body.items;
  assert.deepEqual(items.map(row => row.executionId), ids);
  assert.deepEqual(items.map(row => row.status), ['Completed', 'Failed']);
  assert.equal(listed.body.items[0].version, '1');
  assert.equal(listed.body.items[0].closedAt, later);
  assert.equal(h.calls.length - before, 2);
});

test('native ownership denies another tenant, sibling workspace and another flow before engine access', async t => {
  const h = await harness(t);
  const started = await h.request();
  const before = h.calls.length;
  for (const scope of [{ ...identity, tenantId: 'other' }, { ...identity, workspaceId: 'sibling' }, identity]) {
    const otherFlow = scope === identity ? 'other-flow' : flowId;
    for (const operation of ['get_execution', 'cancel_execution', 'retry_execution', 'terminate_execution']) {
      await assert.rejects(h.workflowBackend.execute({ operation, identity: scope, flowId: otherFlow, executionId: started.body.executionId }), { statusCode: 404 });
    }
    await assert.rejects(h.workflowBackend.nativeMonitoring({ identity: scope, flowId: otherFlow, executionId: started.body.executionId }), { statusCode: 404 });
  }
  assert.equal(h.calls.length, before);
});

test('native node mapping includes retry waits, approval waits and retained attempt times', () => {
  for (const [state, expected] of [['ready', 'scheduled'], ['running', 'started'], ['done', 'completed'], ['failed', 'failed'], ['skipped', 'skipped']]) assert.equal(nativeNodeStatus(state), expected);
  assert.equal(nativeNodeStatus('waiting', { kind: 'task.retry_scheduled' }), 'retrying');
  assert.equal(nativeNodeStatus('waiting', { kind: 'node.waiting' }), 'waiting-approval');
  const [node] = nativeNodes([{ nodeId: 'invoke', status: 'done' }], events);
  assert.equal(node.attempts[0].startedAt, at);
  assert.equal(node.attempts[0].completedAt, later);
  assert.equal(node.attempts[1].startedAt, later);
  assert.equal(node.attempts[1].completedAt, later);
});

test('native retry applies quotas before starting engine work or issuing another credential', async t => {
  const h = await harness(t, { quotaGate: { enforce(_dimension, { currentUsage }) { if (currentUsage >= 1) throw Object.assign(new Error('Quota exceeded'), { statusCode: 429, code: 'QUOTA_EXCEEDED' }); } } });
  const started = await h.request();
  const before = h.calls.length;
  h.respond(fake());
  h.store.executionCredentials.insert = () => assert.fail('A blocked rerun must not issue a credential');
  assert.equal((await h.request('POST', pathFor(started.body.executionId) + '/retries')).status, 429);
  assert.equal(h.calls.slice(before).filter(call => call.method === 'POST').length, 0);
});

test('native engine outages return 503 for lifecycle and events routes', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.respond(call => ({ status: 503, body: call.method === 'GET' ? { reason: 'read_unavailable' } : { reason: 'commit_not_performed' } }));
  for (const [method, suffix] of [['GET', '?backend=native'], ['GET', pathFor(started.body.executionId)], ['POST', pathFor(started.body.executionId) + '/cancellations'], ['POST', pathFor(started.body.executionId) + '/retries']]) assert.equal((await h.request(method, suffix)).status, 503);
  const response = await fetch(`${h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/executions/${encodeURIComponent(started.body.executionId)}/events`, { headers: { authorization: 'Bearer verified' } });
  assert.equal(response.status, 503);
});

test('native stream resumes at engine sequences without repeats or gaps and emits log and end frames', async t => {
  const h = await harness(t);
  const started = await h.request();
  const source = [...events, { sequence: 7, kind: 'unknown', message: 'Step finished', nodeId: 'invoke', at: later }];
  let releaseOld, waiting;
  const oldWaiting = new Promise(resolve => { waiting = resolve; });
  h.respond(call => {
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'invoke', status: 'done' }] } };
    if (!call.path.includes('/events?')) return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {} } };
    const after = Number(new URL(call.path, 'http://engine').searchParams.get('after'));
    if (after === 2 && call.path.includes('wait=20') && !releaseOld) {
      return new Promise(resolve => { releaseOld = resolve; waiting(); });
    }
    if (after === 2 && call.path.includes('wait=0')) releaseOld?.({ status: 200, body: { events: [], nextAfter: 2, terminal: false } });
    const page = source.filter(e => e.sequence > after).slice(0, 2);
    return { status: 200, body: { events: page, nextAfter: page.at(-1)?.sequence ?? after, terminal: page.at(-1)?.sequence === 7 } };
  });
  const url = `${h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/executions/${encodeURIComponent(started.body.executionId)}/events`;
  const first = await fetch(url, { headers: { authorization: 'Bearer verified' } });
  const reader = first.body.getReader();
  const chunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(chunk, /id: 2\n/);
  await oldWaiting;
  await reader.cancel();
  const resumed = await fetch(url, { headers: { authorization: 'Bearer verified', 'last-event-id': '2' } });
  const text = await resumed.text();
  assert.deepEqual([...text.matchAll(/^id: (\d+)/gm)].map(match => Number(match[1])), [3, 4, 5, 6, 7]);
  assert.match(text, /event: log-line/);
  assert.match(text, /event: stream-end/);
  assert.ok(h.calls.some(call => call.path.includes('wait=20')));
});

test('native streams reserve at most four slots per user and release them on client abort', async () => {
  const pending = [];
  const executor = createFlowMonitoringExecutor({ workflowBackend: { async nativeMonitoring() { return { async events({ signal }) {
    if (!signal.aborted) await new Promise(resolve => { pending.push(resolve); signal.addEventListener('abort', resolve, { once: true }); });
    return { events: [], nextAfter: 0, terminal: false };
  } }; } } });
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const streams = controllers.map(controller => executor.subscribe({ identity, executionId: 'run', signal: controller.signal }));
  while (pending.length < 4) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(executor.subscribe({ identity, executionId: 'run' }), { statusCode: 429 });
  controllers.forEach(controller => controller.abort());
  await Promise.all(streams);
  const controller = new AbortController();
  const next = executor.subscribe({ identity, executionId: 'run', signal: controller.signal });
  while (pending.length < 5) await new Promise(resolve => setImmediate(resolve));
  controller.abort(); await next;
});

test('native rerun uses the present caller and retains the original input', async t => {
  const h = await harness(t, { temporalAvailable: false });
  await h.store.insertVersion({ ...identity, flowId, definition: { apiVersion: 'v1.0', inputs: { original: { type: 'string' } }, nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'function', params: { value: '${input.original}' } } }] } });
  h.respond(call => ({ status: 201, body: call.path === '/definitions' ? { flowRef: flowId, compiledPlanHash: `sha256:${'b'.repeat(64)}` } : { runId, acceptance: 'accepted' } }));
  const started = await h.request('POST', '', { input: { original: 'input' } });
  assert.equal(started.status, 201);
  h.respond(fake('succeeded'));
  assert.deepEqual((await h.request('GET', pathFor(started.body.executionId))).body.input, { original: 'input' });
  const result = await h.executor.executeFlows({ operation: 'retry_execution', identity: { ...identity, actorId: 'new-caller' }, flowId, executionId: started.body.executionId }, { workflowBackend: h.workflowBackend });
  assert.deepEqual((await h.runStore.get(result.executionId)).input, { original: 'input' });
  assert.equal(h.calls.at(-1).claims.actorSubject, 'new-caller');
  assert.deepEqual(Object.keys(h.calls.at(-1).body), ['idempotencyKey']);
  h.respond(call => ({ ...fake('succeeded')(call), body: { ...fake('succeeded')(call).body, ...(call.path.includes('rerun-new-id') && !call.path.includes('/events?') ? { runId: 'rerun-new-id' } : {}) } }));
  assert.deepEqual((await h.request('GET', pathFor(result.executionId))).body.input, { original: 'input' });
});

test('native page cursor is returned using the route pagination fields', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    assert.equal(query.get('limit'), '1');
    return { status: 200, body: query.get('cursor') ? { runs: [] } : { runs: [{ runId, outcome: 'cancelled' }], nextCursor: 'engine-cursor' } };
  });
  const first = await h.request('GET', '?backend=native&page[size]=1');
  assert.equal(first.body.items[0].executionId, started.body.executionId);
  assert.equal(first.body.nextPageToken, 'engine-cursor');
  const next = await h.request('GET', '?backend=native&page[size]=1&page[after]=engine-cursor');
  assert.deepEqual(next.body, { items: [] });
});

test('native node details link only calls of the matching operation', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.respond(fake('succeeded'));
  h.runStore.functionCalls = async (scope, id) => {
    assert.equal(scope.workspaceId, identity.workspaceId); assert.equal(id, runId);
    return [{ operationId: '["invoke",2]', resourceId: 'function-id', activationId: 'call-id' }];
  };
  const detail = await h.request('GET', pathFor(started.body.executionId));
  assert.deepEqual(detail.body.nodes[0].functionCall, { resourceId: 'function-id', activationId: 'call-id' });
  assert.equal(detail.body.nodes[1].functionCall, undefined);
});

test('native PostgreSQL mappings persist input, scope Function calls and release connections before event waits', { skip: !process.env.DATABASE_URL }, async t => {
  const { default: pg } = await import('pg');
  const { randomUUID } = await import('node:crypto');
  const { createNativeRunStore } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const schema = 'native_observe_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const store = createNativeRunStore(pool);
  await store.ensureSchema();
  await store.set('execution', { ...identity, flowId, flowRef: 'accepted-order', runId, version: 1, input: { original: 42 } });
  assert.equal((await createNativeRunStore(pool).get('execution')).flowRef, 'accepted-order');
  assert.equal((await store.list(identity, flowId))[0].flowRef, 'accepted-order');
  assert.deepEqual((await createNativeRunStore(pool).get('execution')).input, { original: 42 });
  await pool.query(`CREATE TABLE fn_activations (tenant_id text, workspace_id text, resource_id text, activation_id text, started_at timestamptz, payload jsonb)`);
  const { readFileSync } = await import('node:fs');
  await pool.query(readFileSync(new URL('../../apps/control-plane/migrations/006-function-flow-run-index.sql', import.meta.url), 'utf8'));
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM pg_indexes WHERE schemaname=$1 AND indexname='fn_activations_flow_run'", [schema])).rows[0].count, 1);
  for (const [scope, id] of [[identity, 'own'], [{ ...identity, tenantId: 'other' }, 'foreign'], [{ ...identity, workspaceId: 'sibling' }, 'sibling']]) {
    await pool.query('INSERT INTO fn_activations VALUES ($1,$2,$3,$4,now(),$5)', [scope.tenantId, scope.workspaceId, 'function', id, JSON.stringify({ flow: { runId, operationId: 'invoke' } })]);
  }
  assert.deepEqual(await store.functionCalls(identity, runId), [{ resourceId: 'function', activationId: 'own', operationId: 'invoke' }]);
  assert.equal(pool.idleCount, 1);
  const h = await harness(t, { pool });
  const started = await h.request();
  const controller = new AbortController();
  let waiting;
  const inWait = new Promise(resolve => { waiting = resolve; });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  h.respond(async call => {
    if (new URL(call.path, 'http://engine').searchParams.get('wait') === '20') {
      assert.equal(pool.idleCount, 1);
      waiting();
      await held;
      return { status: 200, body: { events: [], nextAfter: 0, terminal: true } };
    }
    return { status: 200, body: { events: [], nextAfter: 0, terminal: false } };
  });
  const monitor = createFlowMonitoringExecutor({ workflowBackend: h.workflowBackend });
  const sub = await monitor.subscribe({ identity, flowId, executionId: started.body.executionId, signal: controller.signal });
  await inWait;
  await pool.query('SELECT 1');
  controller.abort(); sub.close(); release();
});

test('native public lifecycle and events routes enforce stored ownership despite workspace input overrides', async t => {
  const scopes = { verified: identity, foreign: { ...identity, tenantId: 'other' }, sibling: { ...identity, workspaceId: 'sibling', workspaceIds: ['sibling'] } };
  const h = await harness(t, { verifiedIdentities: scopes });
  const started = await h.request();
  const before = h.calls.length;
  for (const [token, scope, requestedFlow] of [['foreign', scopes.foreign, flowId], ['sibling', scopes.sibling, flowId], ['verified', identity, 'another-flow']]) {
    const base = `/v1/flows/workspaces/${scope.workspaceId}/flows/${requestedFlow}/executions/${encodeURIComponent(started.body.executionId)}`;
    for (const [method, suffix] of [['GET', ''], ['POST', '/cancellations'], ['POST', '/retries']]) {
      const response = await h.request(method, '', { workspaceId: identity.workspaceId }, { authorization: `Bearer ${token}` }, base + suffix);
      assert.equal(response.status, suffix === '/retries' ? 400 : 404);
      if (suffix === '/retries') {
        const valid = await h.request(method, '', { from: 'failed' }, { authorization: `Bearer ${token}` }, base + suffix);
        assert.equal(valid.status, 404);
      }
    }
    if (token !== 'verified') {
      const response = await fetch(`${h.publicUrl}/v1/flows/workspaces/${scope.workspaceId}/executions/${encodeURIComponent(started.body.executionId)}/events`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.status, 404);
    }
  }
  assert.equal(h.calls.length, before);
});

test('native repeated Function steps link the latest call when node events omit operation ids', async t => {
  const h = await harness(t);
  const started = await h.request();
  const history = [
    { sequence: 1, kind: 'node.started', nodeId: 'invoke', at },
    { sequence: 2, kind: 'node.ended', nodeId: 'invoke', at: later },
    { sequence: 3, kind: 'node.started', nodeId: 'invoke', at: later },
    { sequence: 4, kind: 'node.ended', nodeId: 'invoke', at: later },
  ];
  h.respond(call => call.path.includes('/events?') ? { status: 200, body: { events: history, nextAfter: 4, terminal: true } } : fake('succeeded')(call));
  h.runStore.functionCalls = async () => [
    { operationId: '["invoke",2]', resourceId: 'function-id', activationId: 'latest-call' },
    { operationId: 'invoke', resourceId: 'function-id', activationId: 'first-call' },
  ];
  const detail = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(detail.body.nodes[0].attempts.length, 2);
  assert.equal(detail.body.nodes[0].functionCall.activationId, 'latest-call');
});

test('native approval state uses node.waiting events from the engine', () => {
  const history = [{ sequence: 1, kind: 'node.started', nodeId: 'approval' }, { sequence: 2, kind: 'node.waiting', nodeId: 'approval' }];
  assert.equal(nativeNodes([{ nodeId: 'approval', status: 'waiting' }], history)[0].status, 'waiting-approval');
  assert.equal(nativeEventFrame(history[1]).status, 'waiting-approval');
  assert.equal(nativeNodes([{ nodeId: 'approval', status: 'done' }], [...history, { sequence: 3, kind: 'node.decided', nodeId: 'approval' }])[0].status, 'completed');
});

test('native failed parallel closing events reconcile node states including on resume', async t => {
  const h = await harness(t);
  const started = await h.request();
  const history = [
    { sequence: 1, kind: 'node.started', nodeId: 'par' },
    { sequence: 2, kind: 'node.started', nodeId: 'a' },
    { sequence: 3, kind: 'node.started', nodeId: 'b' },
    { sequence: 4, kind: 'task.failed', operationId: 'a', error: { code: 'FAILED' } },
    ...['par', 'a', 'b'].map((nodeId, index) => ({ sequence: index + 5, kind: 'node.ended', nodeId })),
  ];
  h.respond(call => {
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'par', status: 'failed' }, { nodeId: 'a', status: 'failed' }, { nodeId: 'b', status: 'cancelled' }] } };
    if (call.path.includes('/events?')) {
      const after = Number(new URL(call.path, 'http://engine').searchParams.get('after'));
      return { status: 200, body: { events: history.filter(event => event.sequence > after), nextAfter: 7, terminal: true } };
    }
    return fake('failed')(call);
  });
  for (const after of [0, 4]) {
    const response = await fetch(`${h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/executions/${encodeURIComponent(started.body.executionId)}/events`, { headers: { authorization: 'Bearer verified', 'last-event-id': String(after) } });
    const text = await response.text();
    const frames = [...text.matchAll(/^data: (.*)$/gm)].map(match => JSON.parse(match[1]));
    assert.deepEqual(frames.filter(frame => Number(frame.id) >= 5).map(frame => [frame.nodeId, frame.status]), [['par', 'failed'], ['a', 'failed'], ['b', 'skipped']]);
    assert.equal(frames.at(-1).status, 'Failed');
  }
});

test('native resumed waiting stream opens headers before another event arrives', async t => {
  const h = await harness(t);
  const started = await h.request();
  let release;
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    if (query.get('wait') === '20') return new Promise(resolve => { release = () => resolve({ status: 200, body: { events: [], nextAfter: 2, terminal: true } }); });
    return { status: 200, body: { events: [], nextAfter: 2, terminal: false } };
  });
  const controller = new AbortController();
  try {
    const response = await fetch(`${h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/executions/${encodeURIComponent(started.body.executionId)}/events`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]), headers: { authorization: 'Bearer verified', 'last-event-id': '2' } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    assert.match(new TextDecoder().decode((await response.body.getReader().read()).value), /retry: 3000/);
  } finally { controller.abort(); release?.(); }
});

test('native cancelled filter uses engine spelling and rejects unsupported history queries', async t => {
  const h = await harness(t);
  await h.request();
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    assert.equal(query.get('status'), 'cancelled');
    assert.equal(query.get('flowRef'), flowId);
    return fake('cancelled')(call);
  });
  for (const status of ['Canceled', 'Cancelled']) {
    const result = await h.request('GET', `?backend=native&status=${status}`);
    assert.equal(result.status, 200);
    assert.equal(result.body.items.length, 1);
  }
  const before = h.calls.length;
  const result = await h.request('GET', '?backend=native&query=version%3D1');
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'NATIVE_QUERY_UNSUPPORTED');
  assert.equal(h.calls.length, before);
});

test('native lists fill pages using remaining batch sizes and a filtered plan flow reference without losing cursor rows', async t => {
  const h = await harness(t, { cohort: () => ({ version: 1, flowRef: 'accepted-order', compiledPlanHash: `sha256:${'a'.repeat(64)}` }) });
  const recorded = [];
  for (let index = 0; index < 39; index++) {
    h.reply(201, { runId: `run-${index}`, acceptance: 'accepted' });
    recorded.push((await h.request()).body.executionId);
  }
  const before = h.calls.length;
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    assert.equal(query.get('flowRef'), 'accepted-order');
    const limit = Number(query.get('limit'));
    const offset = Number(query.get('cursor') ?? 0);
    const workspaceRuns = [
      { runId: 'unrecorded', flowRef: 'accepted-order' },
      ...Array.from({ length: 39 }, (_, index) => ({ runId: `run-${index}`, flowRef: 'accepted-order' })),
      ...Array.from({ length: 300 }, (_, index) => ({ runId: `other-${index}`, flowRef: 'another-flow' })),
    ];
    const all = workspaceRuns.filter(row => row.flowRef === query.get('flowRef'));
    return { status: 200, body: { runs: all.slice(offset, offset + limit).map(row => ({ ...row, outcome: 'succeeded' })), ...(offset + limit < all.length ? { nextCursor: String(offset + limit) } : {}) } };
  });
  const first = await h.request('GET', '?backend=native&page[size]=20');
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 20);
  const second = await h.request('GET', `?backend=native&page[size]=20&page[after]=${encodeURIComponent(first.body.nextPageToken)}`);
  assert.deepEqual([...first.body.items, ...second.body.items].map(row => row.executionId), recorded);
  assert.equal(h.calls.length - before, 3);
});

test('native Function call lookup failures leave execution detail available', async t => {
  const h = await harness(t);
  const started = await h.request();
  h.respond(fake('succeeded'));
  h.runStore.functionCalls = async () => { throw Object.assign(new Error('relation fn_activations does not exist'), { code: '42P01' }); };
  const result = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(result.status, 200);
  assert.equal(result.body.nodes[0].status, 'completed');
  assert.equal(result.body.nodes[0].functionCall, undefined);
});

test('native quota usage stops old history and reads active runs with status filters', async t => {
  const h = await harness(t);
  await h.request();
  const before = h.calls.length;
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    assert.equal(query.get('limit'), '200');
    assert.equal(query.has('cursor'), false);
    if (query.has('status')) return { status: 200, body: { runs: query.get('status') === 'waiting' ? [{ runId, status: 'waiting' }] : [] } };
    return { status: 200, body: { runs: [{ runId, startedAt: new Date(Date.now() - 120_000).toISOString() }], nextCursor: 'old-history' } };
  });
  assert.deepEqual(await h.native.usage(identity), { starts: 0, running: 1 });
  assert.equal(h.calls.length - before, 4);
});


test('native Running history filter includes pending and waiting executions', async t => {
  const h = await harness(t);
  for (const id of ['pending-run', 'running-run', 'waiting-run']) {
    h.reply(201, { runId: id, acceptance: 'accepted' });
    await h.request();
  }
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    assert.equal(query.get('flowRef'), flowId);
    assert.equal(query.has('status'), false);
    return { status: 200, body: { runs: ['pending', 'running', 'waiting'].map(status => ({ runId: `${status}-run`, status, outcome: 'none' })) } };
  });
  const result = await h.request('GET', '?backend=native&status=Running');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.items.map(row => row.runId), ['pending-run', 'running-run', 'waiting-run']);
});

test('native child runs without platform mappings count toward workspace quotas', async t => {
  const h = await harness(t);
  await h.request();
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    if (query.has('status')) return { status: 200, body: { runs: query.get('status') === 'running' ? [{ runId: 'engine-child', executionStatus: 'running', terminalOutcome: 'none' }] : [] } };
    return { status: 200, body: { runs: [{ runId: 'engine-child', startedAt: new Date().toISOString() }] } };
  });
  assert.deepEqual(await h.native.usage(identity), { starts: 1, running: 1 });
});

test('native sub-flow detail links a verified child run and the child links back', async t => {
  const childRunId = 'child-run';
  const h = await harness(t, { definition: { apiVersion: 'v1.1', name: 'Parent', nodes: [{ id: 'child', type: 'sub-flow', flowId: 'child-flow', flowVersion: '1', compiledPlanHash: `sha256:${'b'.repeat(64)}` }] } });
  await h.store.insertVersion({ ...identity, flowId: 'child-flow', definition: { apiVersion: 'v1.0', name: 'Child', nodes: [{ id: 'task', type: 'task', taskType: 'http.request', input: {} }] } });
  const started = await h.request();
  assert.equal(started.status, 201);
  h.respond(call => {
    const child = call.path.startsWith(`/runs/${childRunId}`);
    const id = child ? childRunId : runId;
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId: id, nodes: child ? [] : [{ nodeId: 'child', status: 'done', childRunId }] } };
    if (call.path.includes('/events?')) return { status: 200, body: { events: [], nextAfter: 0, terminal: true } };
    return { status: 200, body: { runId: id, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {}, ...(child ? { parentRunId: runId, flowRef: 'child-flow', definitionVersion: '1' } : {}) } };
  });
  const parent = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(parent.status, 200, JSON.stringify(parent.body));
  const link = parent.body.nodes[0].childRun;
  assert.equal(link.flowId, 'child-flow');
  const child = await h.request('GET', '', {}, {}, `/v1/flows/workspaces/${identity.workspaceId}/flows/child-flow/executions/${encodeURIComponent(link.executionId)}`);
  assert.equal(child.status, 200);
  assert.deepEqual(child.body.parentRun, { flowId, executionId: started.body.executionId });
  assert.equal(child.body.definition.name, 'Child');
  const { parseWorkflowId } = await import('../../apps/control-plane-executor/src/runtime/flow-executor.mjs');
  assert.equal(parseWorkflowId(link.executionId).flowId, 'child-flow');
  assert.ok(await h.workflowBackend.nativeMonitoring({ identity, flowId: 'child-flow', executionId: link.executionId }));
});


test('native failure handler result is returned beside the original error from node output', async t => {
  const h = await harness(t, { definition: { apiVersion: 'v1.1', name: 'Failure handling', nodes: [{ id: 'first', type: 'task', taskType: 'http.request', input: {} }], onFailure: { id: 'handler', type: 'task', taskType: 'http.request', input: {} } } });
  const started = await h.request();
  h.respond(call => {
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'handler', status: 'done', ...(new URL(call.path, 'http://engine').searchParams.get('include') === 'data' ? { output: { notificationSent: true } } : {}) }] } };
    if (call.path.includes('/events?')) return { status: 200, body: { events: [], nextAfter: 0, terminal: true } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'TASK_FAILED', nodeId: 'first', message: 'Original failure' } } };
  });
  const read = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.error, { code: 'TASK_FAILED', nodeId: 'first', message: 'Original failure' });
  assert.deepEqual(read.body.onFailure, { status: 'completed', result: { notificationSent: true }, error: null });
});

for (const status of [404, 403, 503]) test(`unreadable child (${status}) does not hide the parent run`, async t => {
  const h = await harness(t, { definition: { apiVersion: 'v1.1', name: 'Parent', nodes: [{ id: 'child', type: 'sub-flow', flowId: 'private-child', flowVersion: '1' }] } });
  const started = await h.request();
  h.respond(call => {
    if (call.path === '/runs/private-run') return { status, body: status === 404 ? { reason: 'not_found' } : { code: 'UNAVAILABLE' } };
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'child', status: 'done', childRunId: 'private-run' }] } };
    if (call.path.includes('/events?')) return { status: 200, body: { events: [], nextAfter: 0, terminal: true } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {} } };
  });
  const parent = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(parent.status, 200, JSON.stringify(parent.body));
  assert.equal(parent.body.nodes[0].childRun, undefined);
  assert.ok(h.calls.some(call => call.path === '/runs/private-run'));
});

for (const [source, terminal] of [['nodes', true], ['events', true], ['nodes', false], ['events', false]]) test(`${terminal ? 'completed' : 'running'} loop sub-flow children from ${source} link each item and register child routes`, async t => {
  const h = await harness(t, { definition: { apiVersion: 'v1.1', name: 'Parent', nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 3, failurePolicy: { mode: 'continue' }, body: { id: 'body', type: 'sub-flow', flowId: 'child-flow', flowVersion: '1' } }] } });
  await h.store.insertVersion({ ...identity, flowId: 'child-flow', definition: { apiVersion: 'v1.0', name: 'Child', nodes: [] } });
  const started = await h.request();
  const children = [0, 1, 2].map(itemIndex => ({ nodeId: `body-${itemIndex}`, parentNodeId: 'loop', itemIndex, childRunId: `item-${itemIndex}`, status: 'done', kind: 'node.ended' }));
  h.respond(call => {
    const childRunId = children.find(child => call.path.startsWith(`/runs/${child.childRunId}`))?.childRunId;
    const id = childRunId ?? runId;
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId: id, nodes: childRunId ? [] : [{ nodeId: 'loop', status: terminal ? 'done' : 'running', ...(terminal ? { output: { items: ['a', 'b', 'c'] } } : {}) }, ...(source === 'nodes' ? children : [])] } };
    if (call.path.includes('/events?')) return { status: 200, body: { events: childRunId || source !== 'events' ? [] : children.map(({ parentNodeId, ...child }, seq) => ({ ...child, nodeId: 'loop', sequence: seq + 1 })), nextAfter: 3, terminal: true } };
    if (!terminal && !childRunId) return { status: 200, body: { runId: id, acceptance: 'accepted', executionStatus: 'running', terminalOutcome: 'none' } };
    return { status: 200, body: { runId: id, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {}, ...(childRunId ? { parentRunId: runId, flowRef: 'child-flow', definitionVersion: '1' } : {}) } };
  });
  const parent = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(parent.status, 200, JSON.stringify(parent.body));
  const loop = parent.body.nodes.find(node => node.nodeId === 'loop').loop;
  assert.equal(loop.items.length, 3);
  assert.equal(loop.done, 3);
  for (const item of loop.items) {
    assert.equal(item.childRun.flowId, 'child-flow');
    const child = await h.request('GET', '', {}, {}, `/v1/flows/workspaces/${identity.workspaceId}/flows/child-flow/executions/${encodeURIComponent(item.childRun.executionId)}`);
    assert.equal(child.status, 200, JSON.stringify(child.body));
    assert.deepEqual(child.body.parentRun, { flowId, executionId: started.body.executionId });
  }
});

test('loop child discovery bounds concurrent requests and reuses parent mappings', async t => {
  const h = await harness(t, { definition: { apiVersion: 'v1.1', nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' }, body: { id: 'body', type: 'sub-flow', flowId: 'child-flow', flowVersion: '1' } }] } });
  const started = await h.request();
  let active = 0, peak = 0, fetches = 0;
  h.respond(async call => {
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'loop', status: 'done' }, ...Array.from({ length: 12 }, (_, itemIndex) => ({ nodeId: `body-${itemIndex}`, parentNodeId: 'loop', itemIndex, childRunId: `item-${itemIndex}`, status: 'done' }))] } };
    if (call.path.includes('/events?')) return { status: 200, body: { events: [], nextAfter: 0, terminal: true } };
    const child = call.path.match(/^\/runs\/(item-\d+)$/)?.[1];
    if (child) {
      fetches++; active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
    }
    return { status: 200, body: { runId: child ?? runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {}, ...(child ? { parentRunId: runId, flowRef: 'child-flow', definitionVersion: '1' } : {}) } };
  });
  const first = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(fetches, 12);
  assert.ok(peak > 1 && peak <= 5, `Peak concurrency: ${peak}`);
  const second = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(fetches, 12);
  assert.equal(second.body.nodes.find(node => node.nodeId === 'loop').loop.items.filter(item => item.childRun).length, 12);
});

test('failed task loop exposes indexed results and errors without terminal output', async t => {
  const h = await harness(t, { definition: { apiVersion: 'v1.1', nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: { id: 'body', type: 'task', taskType: 'http.request', input: {} } }] } });
  const started = await h.request();
  h.respond(call => {
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'loop', status: 'failed' }] } };
    if (call.path.includes('/events?')) return { status: 200, body: { events: [
      ...[0, 1, 2].map(itemIndex => ({ sequence: itemIndex + 1, nodeId: 'loop', itemIndex, kind: 'task.completed', output: { value: itemIndex } })),
      { sequence: 4, nodeId: 'loop', itemIndex: 3, kind: 'task.failed', error: { code: 'TASK_FAILED', message: 'Item failed' } },
    ], nextAfter: 4, terminal: true } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'TASK_FAILED' } } };
  });
  const read = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const loop = read.body.nodes.find(node => node.nodeId === 'loop').loop;
  assert.equal(loop.ended, true);
  assert.equal(loop.done, 3);
  assert.equal(loop.failed, 1);
  assert.deepEqual(loop.items[2].result, { value: 2 });
  assert.equal(loop.items[3].error.message, 'Item failed');
});

for (const completed of [false, true]) test(`continue loop item events preserve ${completed ? 'completed' : 'running'} node details and stream status`, async t => {
  const definition = { apiVersion: 'v1.1', nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 2, maxConcurrency: 1, failurePolicy: { mode: 'continue' }, body: { id: 'body', type: 'task', taskType: 'http.request' } }] };
  const h = await harness(t, { definition });
  const started = await h.request();
  const output = { items: ['Success', { error: { message: 'Item failed' } }] };
  const history = [
    { sequence: 1, nodeId: 'loop', kind: 'node.started', at },
    { sequence: 2, nodeId: 'loop', itemIndex: 1, kind: 'task.failed', error: { message: 'Item failed' }, attempt: 9 },
    ...(completed ? [{ sequence: 3, nodeId: 'loop', kind: 'node.ended', output, at: later }] : []),
    { sequence: 4, nodeId: 'loop', itemIndex: 0, kind: 'task.completed', output: 'Success', attempt: 7 },
  ];
  h.respond(call => {
    if (new URL(call.path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'loop', status: completed ? 'done' : 'running', ...(completed ? { output } : {}) }] } };
    if (call.path.includes('/events?')) return { status: 200, body: { events: history.filter(event => event.sequence > Number(new URL(call.path, 'http://engine').searchParams.get('after'))), nextAfter: 4, terminal: true } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: completed ? 'terminal' : 'running', terminalOutcome: completed ? 'succeeded' : 'none', ...(completed ? { output } : {}) } };
  });
  const detail = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  const node = detail.body.nodes[0];
  assert.equal(node.status, completed ? 'completed' : 'started');
  assert.equal(node.error, undefined);
  assert.deepEqual(node.output, completed ? output : null);
  assert.equal(node.attempts.length, 1);
  assert.equal(node.attempts[0].attemptNumber, 1);
  assert.equal(node.loop.ended, completed);
  assert.equal(node.loop.done, 1);
  assert.equal(node.loop.failed, 1);
  assert.equal(node.loop.total, completed ? 2 : undefined);
  const response = await fetch(`${h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/executions/${encodeURIComponent(started.body.executionId)}/events`, { headers: { authorization: 'Bearer verified' } });
  const stream = await response.text();
  const frames = stream.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
  assert.equal(frames.filter(frame => frame.type === 'node-progress').length, 2);
  assert.deepEqual(frames.filter(frame => frame.type === 'node-status').map(frame => frame.status), completed ? ['started', 'completed'] : ['started']);
});

test('Native history returns and filters the recorded trigger when Temporal is available', async t => {
  const h = await harness(t);
  const started = await h.request();
  const executionId = started.body.executionId;
  h.respond(fake('succeeded'));
  const all = await h.request('GET', '?backend=native');
  assert.equal(all.body.items.find(row => row.executionId === executionId).triggerType, 'manual');
  const manual = await h.request('GET', '?backend=native&triggerType=manual');
  assert.equal(manual.body.items.length, 1);
  const scheduled = await h.request('GET', '?backend=native&triggerType=cron');
  assert.deepEqual(scheduled.body.items, []);
  const detail = await h.request('GET', pathFor(executionId));
  assert.equal(detail.body.triggerType, 'manual');
});

for (const [label, outcome, targetStatus, runError, expectedHandled] of [
  ['caught failure', 'succeeded', 'done', null, true],
  ['failure on the error path', 'failed', 'failed', { code: 'HTTP_FAILED', nodeId: 'notify' }, true],
  ['uncaught failure', 'failed', 'skipped', { code: 'PAYMENT_FAILED', nodeId: 'pay' }, false],
  ['run time limit', 'failed', 'skipped', { code: 'RUN_TIMEOUT' }, false],
  ['cancelled run', 'cancelled', 'cancelled', null, false],
]) test(`error exit run detail preserves the engine outcome for ${label}`, async t => {
  const definition = { apiVersion: 'v1.0', name: 'Caught payment', nodes: [
    { id: 'pay', type: 'task', taskType: 'functions.invoke', input: { actionId: 'pay', params: {} }, onError: { next: 'notify' } },
    { id: 'notify', type: 'task', taskType: 'email.send', input: { to: ['person@example.invalid'], subject: 'Payment' } },
  ] };
  const h = await harness(t, { definition });
  const started = await h.request();
  assert.equal(started.status, 201);
  h.respond(call => {
    const path = new URL(call.path, 'http://engine').pathname;
    if (path.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [
      { nodeId: 'pay', status: 'failed', error: { code: 'PAYMENT_FAILED', nodeId: 'pay' } },
      { nodeId: 'notify', status: targetStatus },
    ] } };
    if (path.endsWith('/events')) return { status: 200, body: { events: [{ sequence: 1, kind: 'node.ended', nodeId: 'pay', ...(expectedHandled ? { outcome: 'failed', error: { code: 'PAYMENT_FAILED', nodeId: 'pay' } } : {}) }], nextAfter: 1, terminal: true } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: outcome,
      ...(runError ? { error: runError } : {}), ...(outcome === 'succeeded' ? { output: { notified: true } } : {}) } };
  });
  const read = await h.request('GET', pathFor(started.body.executionId));
  assert.equal(read.status, 200);
  assert.equal(read.body.status, { succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled' }[outcome]);
  assert.equal(read.body.nodes[0].status, 'failed');
  assert.equal(read.body.nodes[0].handledNext, expectedHandled ? 'notify' : undefined);
  assert.deepEqual(read.body.definition, definition);
  assert.deepEqual(read.body.result, outcome === 'succeeded' ? { notified: true } : null);
});

for (const code of ['PAYMENT_FAILED', 'OTHER_FAILURE']) {
  test(`native handled failure retains its message only for the same code: ${code}`, () => {
    const history = [
      { sequence: 1, kind: 'task.failed', nodeId: 'pay', error: { code: 'PAYMENT_FAILED', message: 'Payment declined' } },
      { sequence: 2, kind: 'node.ended', nodeId: 'pay', error: { code, nodeId: 'pay' } },
    ];
    const [node] = nativeNodes([{ nodeId: 'pay', status: 'failed' }], history);
    assert.deepEqual(nativeEventFrame(history[1]).error, { code, nodeId: 'pay' });
    assert.equal(node.error.code, code);
    assert.equal(node.error.message, code === 'PAYMENT_FAILED' ? 'Payment declined' : code);
  });
}

test('native error merging honors an explicit later message', () => {
  const [node] = nativeNodes([{ nodeId: 'pay', status: 'failed' }], [
    { kind: 'task.failed', nodeId: 'pay', error: { code: 'PAYMENT_FAILED', message: 'Payment declined' } },
    { kind: 'node.ended', nodeId: 'pay', error: { code: 'PAYMENT_FAILED', message: 'New explanation' } },
  ]);
  assert.equal(node.error.message, 'New explanation');
});
