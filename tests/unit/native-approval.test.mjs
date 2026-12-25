import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';
import { translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

const decidedAt = '2026-12-25T10:00:00.000Z';
const secret = 'PRIVATE-COMMENT-TEXT';
const people = {
  verified: identity,
  second: { ...identity, actorId: 'actor-b' },
  elsewhere: { ...identity, actorId: 'actor-c', credentialWorkspaceId: 'workspace-b' },
  foreign: { ...identity, tenantId: 'tenant-b' },
  sibling: { ...identity, workspaceId: 'workspace-sibling' },
};

// Follows the engine's decision route (falcone-workflow #468): a repeated key replays the receipt,
// another key after a decision is `already_decided`, and everything not waiting is `not_waiting`.
function fakeEngine({ timedOut } = {}) {
  const state = { waiting: !timedOut, cancelled: false, decision: timedOut === 'reject' ? { approved: false, comment: null, decidedBy: null, decidedAt } : null, receipts: new Map() };
  const handler = call => {
    const path = call.path.split('?')[0];
    if (path === '/runs') return { status: 201, body: { runId, acceptance: 'accepted' } };
    const node = /\/nodes\/([^/]+)\/decision$/.exec(path)?.[1];
    if (node) {
      if (node !== 'review') return { status: 404, body: { reason: 'not_found' } };
      const { idempotencyKey, approved, comment, decidedBy } = call.body;
      if (decidedBy !== call.claims.actorSubject) return { status: 400, body: { reason: 'invalid_request' } };
      if (state.receipts.has(idempotencyKey)) return { status: 200, body: state.receipts.get(idempotencyKey) };
      if (state.decision) return { status: 409, body: { reason: 'already_decided', decidedBy: state.decision.decidedBy, decidedAt: state.decision.decidedAt } };
      if (!state.waiting) return { status: 409, body: { reason: 'not_waiting' } };
      state.decision = { approved, comment: comment ?? null, decidedBy, decidedAt };
      state.waiting = false;
      state.receipts.set(idempotencyKey, state.decision);
      return { status: 200, body: state.decision };
    }
    if (path.endsWith('/cancel')) { state.waiting = false; state.cancelled = true; return { status: 200, body: { runId, status: 'terminal', outcome: 'cancelled' } }; }
    const events = [{ sequence: 1, kind: 'node.started', nodeId: 'review' }, { sequence: 2, kind: 'node.waiting', nodeId: 'review' },
      ...(state.decision ? [{ sequence: 3, kind: 'node.decided', nodeId: 'review', output: state.decision }] : [])];
    if (path.endsWith('/events')) return { status: 200, body: { events, nextAfter: events.at(-1).sequence, terminal: false } };
    const { comment, ...decision } = state.decision ?? {};
    if (path.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'review', status: state.waiting ? 'waiting' : state.cancelled ? 'cancelled' : 'done', ...(state.decision ? { decision } : {}) }] } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: state.waiting ? 'waiting' : 'running', terminalOutcome: 'none' } };
  };
  return { state, handler };
}

async function started(t, options) {
  const audit = [];
  const h = await harness(t, { verifiedIdentities: people, auditSink: event => audit.push(event) });
  const engine = fakeEngine(options);
  h.respond(engine.handler);
  const run = await h.request();
  assert.equal(run.status, 201);
  const id = run.body.executionId;
  const base = `/v1/flows/workspaces/${identity.workspaceId}/flows/${flowId}/executions/${encodeURIComponent(id)}`;
  const decide = (body, { token = 'verified', node = 'review', path = base } = {}) => h.request('POST', '', body, { authorization: `Bearer ${token}` }, `${path}/signals/${node}`);
  return { h, engine, audit, id, base, decide, sent: () => h.calls.filter(call => call.path.endsWith('/decision')), decisions: () => audit.filter(event => event.eventType === 'flow.signal_sent') };
}

test('translation sends an approval node with its time limit, without the unenforced approvers', () => {
  const nodes = [{ id: 'review', type: 'approval', approvers: ['role:workspace_admin'], timeout: 'P2D', next: 'publish' },
    { id: 'publish', type: 'task', taskType: 'functions.invoke', input: { actionId: 'publish', params: {} } }];
  const translated = translateNativeDefinition({ flowId: 'flow', version: 3, definition: { apiVersion: 'v1.0', name: 'approval', nodes } });
  assert.deepEqual(translated.definition.graph.nodes, [{ id: 'review', type: 'approval', timeout: 'P2D', next: 'publish' }, nodes[1]]);
  const explicit = [{ id: 'review', type: 'approval', timeout: 'PT1H', onTimeout: 'reject' }];
  assert.deepEqual(translateNativeDefinition({ flowId: 'flow', version: 1, definition: { apiVersion: 'v1.0', nodes: explicit } }).definition.graph.nodes, explicit);
  for (const bad of [{ onTimeout: 'approve' }, { timeout: 5 }, { duration: 'PT1S' }]) {
    assert.throws(() => translateNativeDefinition({ flowId: 'flow', version: 1, definition: { apiVersion: 'v1.0', nodes: [{ id: 'review', type: 'approval', ...bad }] } }), { code: 'NATIVE_DEFINITION_REJECTED' });
  }
});

for (const approved of [true, false]) test(`a native ${approved ? 'approval' : 'rejection'} reaches the engine as the verified caller and is audited without the comment`, async t => {
  const run = await started(t);
  const waiting = await run.h.request('GET', '', {}, {}, run.base);
  assert.equal(waiting.body.nodes[0].status, 'waiting-approval');
  assert.equal(waiting.body.nodes[0].decision, undefined);
  const answer = await run.decide({ approved, comment: secret, actor: 'forged', decidedBy: 'forged' });
  assert.equal(answer.status, 202);
  assert.deepEqual(answer.body, { executionId: run.id, workflowId: run.id, signal: 'review', delivered: true });
  const [call] = run.sent();
  assert.equal(call.path, `/runs/${runId}/nodes/review/decision`);
  assert.deepEqual({ ...call.body, idempotencyKey: undefined }, { idempotencyKey: undefined, approved, comment: secret, decidedBy: 'actor-a' });
  assert.equal(call.claims.actorSubject, 'actor-a');
  const [event] = run.decisions();
  assert.equal(run.decisions().length, 1);
  assert.deepEqual([event.actorId, event.nodeId, event.decision, event.executionId], ['actor-a', 'review', approved ? 'approved' : 'rejected', run.id]);
  assert.ok(!JSON.stringify(run.audit).includes(secret));
  const read = await run.h.request('GET', '', {}, {}, run.base);
  assert.deepEqual(read.body.nodes[0].decision, { approved, decidedBy: 'actor-a', decidedAt });
  assert.equal(read.body.nodes[0].status, 'completed');
});

test('the same decision twice answers the same; a different one says who decided and when', async t => {
  const run = await started(t);
  const first = await run.decide({ approved: true, comment: 'ok' });
  const again = await run.decide({ approved: true, comment: 'ok' });
  assert.deepEqual(again, first);
  assert.equal(new Set(run.decisions().map(event => event.eventId)).size, 1);
  for (const [body, token] of [[{ approved: false, comment: 'ok' }, 'verified'], [{ approved: true, comment: 'changed' }, 'verified'], [{ approved: true, comment: 'ok' }, 'second']]) {
    const other = await run.decide(body, { token });
    assert.equal(other.status, 409);
    assert.deepEqual([other.body.code, other.body.decidedBy, other.body.decidedAt], ['ALREADY_DECIDED', 'actor-a', decidedAt]);
  }
  assert.equal(run.decisions().length, 2);
});

test('of two deciders at once exactly one decides', async t => {
  const run = await started(t);
  const answers = await Promise.all([run.decide({ approved: true }), run.decide({ approved: false }, { token: 'second' })]);
  assert.deepEqual(answers.map(answer => answer.status).sort(), [202, 409]);
  assert.equal(answers.find(answer => answer.status === 409).body.code, 'ALREADY_DECIDED');
  assert.equal(run.decisions().length, 1);
});

for (const onTimeout of ['fail', 'reject']) test(`after the time limit with onTimeout ${onTimeout} a decision is refused and not audited`, async t => {
  const run = await started(t, { timedOut: onTimeout });
  const late = await run.decide({ approved: true });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, onTimeout === 'fail' ? 'NOT_WAITING' : 'ALREADY_DECIDED');
  if (onTimeout === 'reject') assert.deepEqual([late.body.decidedBy, late.body.decidedAt], [null, decidedAt]);
  assert.equal(run.decisions().length, 0);
});

test('a node that does not wait, and a run cancelled while waiting, answer NOT_WAITING', async t => {
  const run = await started(t);
  assert.equal((await run.decide({ approved: true }, { node: 'invoke' })).body.code, 'NOT_WAITING');
  assert.equal((await run.h.request('POST', '', {}, {}, `${run.base}/cancellations`)).status, 202);
  const late = await run.decide({ approved: true });
  assert.deepEqual([late.status, late.body.code], [409, 'NOT_WAITING']);
  assert.equal(run.decisions().length, 0);
});

test('a refused caller, another tenant and a sibling workspace never reach the engine', async t => {
  const run = await started(t);
  const before = run.h.calls.length;
  assert.equal((await run.decide({ approved: true }, { token: 'elsewhere' })).status, 403);
  assert.equal((await run.decide({ approved: true }, { token: 'unknown' })).status, 401);
  assert.equal((await run.decide({ approved: true }, { token: 'foreign' })).status, 404);
  const siblingPath = run.base.replace(`/workspaces/${identity.workspaceId}/`, '/workspaces/workspace-sibling/');
  assert.equal((await run.decide({ approved: true }, { token: 'sibling', path: siblingPath })).status, 404);
  assert.equal(run.h.calls.length, before);
  assert.equal(run.decisions().length, 0);
});

test('a comment over 1,000 characters or a decision without approved is refused before the engine', async t => {
  const run = await started(t);
  const before = run.h.calls.length;
  for (const body of [{ approved: true, comment: 'x'.repeat(1001) }, { approved: true, comment: 7 }, { approved: true, comment: 'a\u0000b' }, { comment: 'no answer' }, { approved: 'yes' }]) {
    assert.equal((await run.decide(body)).status, 400);
  }
  assert.equal(run.h.calls.length, before);
  // Characters, not UTF-16 units: 1,000 emoji are accepted.
  assert.equal((await run.decide({ approved: true, comment: '🙂'.repeat(1000) })).status, 202);
});
