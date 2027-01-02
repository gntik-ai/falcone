import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity, flowId } from '../support/workflow-backend.mjs';
import { idempotencyDatabase } from '../helpers/idempotency-database.mjs';

const UNAVAILABLE = { code: 'WORKFLOW_BACKEND_UNAVAILABLE', message: 'Recorded workflow backend is temporarily unavailable.' };
// The event stream answers a failure before it opens with the generic 5xx sentence.
const STREAM_UNAVAILABLE = { code: 'WORKFLOW_BACKEND_UNAVAILABLE', message: 'Internal server error' };
const CLIENT_TIMEOUT_MS = 10_000;

// A stateful engine: one run per idempotency key, with an approval step waiting for a decision.
function statefulEngine() {
  const runs = new Map();
  const byKey = new Map();
  const handler = call => {
    const { pathname } = new URL(call.path, 'http://engine');
    const [, , runId, action] = pathname.split('/');
    if (pathname === '/runs' && call.method === 'POST') {
      let id = byKey.get(call.body.idempotencyKey);
      const replay = Boolean(id);
      if (!replay) {
        id = `00000000-0000-4000-8000-${String(byKey.size + 1).padStart(12, '0')}`;
        byKey.set(call.body.idempotencyKey, id);
        runs.set(id, { flowRef: call.body.flowRef });
      }
      return { status: replay ? 200 : 201, body: { runId: id, acceptance: 'accepted' } };
    }
    if (pathname === '/runs') return { status: 200, body: { runs: [...runs.keys()].map(id => ({ runId: id, status: 'waiting', outcome: 'none' })) } };
    if (!runs.has(runId)) return { status: 404, body: { reason: 'not_found' } };
    if (action === 'cancel') return { status: 200, body: { runId, executionStatus: 'terminal', terminalOutcome: 'cancelled' } };
    if (action === 'nodes' && pathname.endsWith('/decision')) return { status: 200, body: { approved: call.body.approved, decidedBy: call.body.decidedBy, decidedAt: '2027-01-01T00:00:00Z' } };
    if (action === 'nodes') return { status: 200, body: { runId, nodes: [{ nodeId: 'review', status: 'waiting' }] } };
    if (action === 'events') return { status: 200, body: { events: [{ sequence: 1, kind: 'node.waiting', nodeId: 'review' }], nextAfter: 1, terminal: true } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'waiting', terminalOutcome: 'none' } };
  };
  return { runs, handler };
}

async function setup(t, options = {}) {
  // Every request the client tries to send, including the ones a closed listener never receives.
  const attempts = [];
  const clock = { now: Date.parse('2027-01-01T00:00:00Z') };
  const pool = idempotencyDatabase({ clock: () => clock.now });
  const temporalUses = [];
  // Start quotas always count the other engine's visibility listing; any start or read there is a fallback.
  const refuse = name => () => { temporalUses.push(name); throw new Error('The other engine must not be used'); };
  const temporalClient = { workflow: { async *list() {}, start: refuse('start'), getHandle: refuse('getHandle') } };
  const h = await harness(t, {
    definition: { apiVersion: 'v1.0', nodes: [{ id: 'review', type: 'approval' }] },
    idempotencyPool: pool,
    temporalClient,
    fetchImpl: (url, init) => { attempts.push({ method: init.method, path: url.pathname }); return fetch(url, init); },
    ...options,
  });
  const engine = statefulEngine();
  h.respond(engine.handler);
  const base = `/v1/flows/workspaces/${identity.workspaceId}/flows/${flowId}/executions`;
  const path = id => `${base}/${encodeURIComponent(id)}`;
  const start = headers => h.request('POST', '', {}, headers);
  const first = await start();
  assert.equal(first.status, 201);
  const id = first.body.executionId;
  const stream = async () => {
    const response = await fetch(`${h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/executions/${encodeURIComponent(id)}/events`, { headers: { authorization: 'Bearer verified' } });
    return { status: response.status, text: await response.text() };
  };
  const operations = [
    { name: 'list', run: () => h.request('GET', '?backend=native'), ok: 200 },
    { name: 'start', run: () => start(), ok: 201 },
    { name: 'signal', run: () => h.request('POST', '', { approved: true }, {}, `${path(id)}/signals/review`), ok: 202 },
    { name: 'cancel', run: () => h.request('POST', '', {}, {}, `${path(id)}/cancellations`), ok: 202 },
    { name: 'history', run: () => h.request('GET', '', {}, {}, path(id)), ok: 200 },
    { name: 'history stream', run: async () => { const { status, text } = await stream(); return { status, body: status === 200 ? text : JSON.parse(text) }; }, ok: 200, unavailable: STREAM_UNAVAILABLE },
  ];
  // Lets the next assertions count only what one request sends.
  const during = async operation => {
    const from = attempts.length;
    const result = await operation();
    return { result, sent: attempts.slice(from) };
  };
  return { h, engine, pool, clock, attempts, temporalUses, operations, during, start, first, id, path };
}

test('one client instance reports every operation unavailable while the engine is closed and recovers on the same port', async t => {
  const s = await setup(t);
  for (const operation of s.operations) assert.equal((await operation.run()).status, operation.ok, operation.name);
  const runsBefore = s.engine.runs.size;
  const recordedBefore = [...s.h.runStore.keys()];
  await s.h.closeEngine();
  assert.equal(s.h.engineListening(), false);
  const receivedBefore = s.h.calls.length;
  for (const operation of s.operations) {
    const begun = performance.now();
    const { result, sent } = await s.during(operation.run);
    assert.ok(performance.now() - begun < CLIENT_TIMEOUT_MS, operation.name);
    assert.deepEqual(result, { status: 503, body: operation.unavailable ?? UNAVAILABLE }, operation.name);
    // The cap is one attempt for each public request: no resend, and no fallback.
    assert.equal(sent.length, 1, operation.name);
  }
  assert.equal(s.h.calls.length, receivedBefore);
  assert.deepEqual([...s.h.runStore.keys()], recordedBefore);
  await s.h.reopenEngine();
  for (const operation of s.operations) assert.equal((await operation.run()).status, operation.ok, operation.name);
  assert.equal(s.engine.runs.size, runsBefore + 1);
  assert.deepEqual(s.temporalUses, []);
});

test('an answer cut off midway does not make an unkeyed start, signal or cancel resend', async t => {
  const s = await setup(t);
  for (const operation of s.operations.filter(operation => ['start', 'signal', 'cancel'].includes(operation.name))) {
    s.h.respond(call => ({ ...s.engine.handler(call), cut: true }));
    const runs = s.engine.runs.size;
    const received = s.h.calls.length;
    const { result, sent } = await s.during(operation.run);
    assert.deepEqual(result, { status: 503, body: UNAVAILABLE }, operation.name);
    assert.equal(sent.length, 1, operation.name);
    assert.equal(sent[0].method, 'POST', operation.name);
    assert.equal(s.h.calls.length, received + 1, operation.name);
    assert.equal(s.engine.runs.size, runs + (operation.name === 'start' ? 1 : 0), operation.name);
  }
  assert.deepEqual(s.temporalUses, []);
});

test('a keyed start repeated after a lost answer sends the same engine key and produces exactly one run', async t => {
  const s = await setup(t);
  const headers = { 'idempotency-key': 'start-order-0001' };
  const runs = s.engine.runs.size;
  const recorded = s.h.runStore.size;
  const from = s.h.calls.length;
  s.h.respond(call => ({ ...s.engine.handler(call), cut: true }));
  const lost = await s.during(() => s.start(headers));
  assert.deepEqual(lost.result, { status: 503, body: UNAVAILABLE });
  assert.equal(lost.sent.length, 1);
  assert.equal(s.engine.runs.size, runs + 1);
  assert.equal(s.h.runStore.size, recorded);
  s.h.respond(s.engine.handler);
  const repeated = await s.during(() => s.start(headers));
  assert.equal(repeated.result.status, 201);
  assert.equal(repeated.result.body.runId, [...s.engine.runs.keys()].at(-1));
  assert.equal(repeated.sent.length, 1);
  assert.equal(s.engine.runs.size, runs + 1);
  assert.equal(s.h.runStore.size, recorded + 1);
  const [one, two] = s.h.calls.slice(from).map(call => call.body);
  assert.deepEqual(two, one);
  // Once answered, the same key replays the receipt without reaching the engine.
  const replayed = await s.during(() => s.start(headers));
  assert.deepEqual(replayed.result, repeated.result);
  assert.equal(replayed.sent.length, 0);
  // Another caller key is another run.
  assert.equal((await s.start({ 'idempotency-key': 'start-order-0002' })).status, 201);
  assert.equal(s.engine.runs.size, runs + 2);
});

test('a keyed start refused by a closed listener is repeated into exactly one run', async t => {
  const s = await setup(t);
  const headers = { 'idempotency-key': 'start-order-0003' };
  const runs = s.engine.runs.size;
  await s.h.closeEngine();
  assert.deepEqual(await s.start(headers), { status: 503, body: UNAVAILABLE });
  await s.h.reopenEngine();
  assert.equal((await s.start(headers)).status, 201);
  assert.equal(s.engine.runs.size, runs + 1);
});

test('the engine key outlives a lost answer but not the expiry of the caller key', async t => {
  const s = await setup(t);
  const headers = { 'idempotency-key': 'start-order-0004' };
  const runs = s.engine.runs.size;
  const engineKeys = () => s.h.calls.filter(call => call.method === 'POST' && call.path === '/runs').map(call => call.body.idempotencyKey);
  s.h.respond(call => ({ ...s.engine.handler(call), cut: true }));
  assert.equal((await s.start(headers)).status, 503);
  s.h.respond(s.engine.handler);
  // Still the same operation shortly before the reservation expires.
  s.clock.now += 24 * 60 * 60 * 1000 - 1;
  const first = await s.start(headers);
  assert.equal(first.status, 201);
  assert.equal(engineKeys().at(-1), engineKeys().at(-2));
  assert.equal(s.engine.runs.size, runs + 1);
  // The completed answer lasts 24 hours; after that the same key and request are a new operation.
  s.clock.now += 24 * 60 * 60 * 1000;
  const second = await s.start(headers);
  assert.equal(second.status, 201);
  assert.notEqual(engineKeys().at(-1), engineKeys().at(-2));
  assert.notEqual(second.body.runId, first.body.runId);
  assert.notEqual(second.body.executionId, first.body.executionId);
  assert.equal(s.engine.runs.size, runs + 2);
});

test('an engine that does not answer ends at the client timeout and the same client then recovers', async t => {
  // Controlled time: the client's own deadline is fired by the test, after the engine has the request.
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    const controller = new AbortController();
    deadlines.push({ milliseconds, expire: () => controller.abort(new DOMException('Timed out', 'TimeoutError')) });
    return controller.signal;
  });
  const s = await setup(t);
  for (const operation of s.operations) {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let arrived;
    const received = new Promise(resolve => { arrived = resolve; });
    s.h.respond(async call => { arrived(); await held; return s.engine.handler(call); });
    const from = s.attempts.length;
    const pending = operation.run();
    await received;
    const deadline = deadlines.at(-1);
    assert.equal(deadline.milliseconds, operation.name === 'history stream' ? 25_000 : CLIENT_TIMEOUT_MS, operation.name);
    deadline.expire();
    assert.deepEqual(await pending, { status: 503, body: operation.unavailable ?? UNAVAILABLE }, operation.name);
    assert.equal(s.attempts.length, from + 1, operation.name);
    release();
    s.h.respond(s.engine.handler);
    assert.equal((await operation.run()).status, operation.ok, operation.name);
  }
});
