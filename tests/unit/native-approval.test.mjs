import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';
import { translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

const decidedAt = '2026-12-25T10:00:00.000Z';
const secret = 'PRIVATE-COMMENT-TEXT';
const people = {
  verified: identity,
  writer: { ...identity, workspaceIds: [identity.workspaceId] },
  second: { ...identity, actorId: 'actor-b' },
  elsewhere: { ...identity, actorId: 'actor-c', credentialWorkspaceId: 'workspace-b' },
  foreign: { ...identity, tenantId: 'tenant-b' },
  sibling: { ...identity, workspaceId: 'workspace-sibling', workspaceIds: ['workspace-sibling'] },
  service: { ...identity, serviceAccount: true },
  viewer: { ...identity, roles: ['workspace_viewer'] },
  unlistedViewer: { ...identity, roles: ['workspace_viewer'], workspaceIds: undefined },
  tenantAdmin: { ...identity, roles: ['tenant_admin'], workspaceIds: undefined },
  named: { ...identity, username: 'release-reviewer' },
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
    if (new URL(path, 'http://engine').pathname.endsWith('/nodes')) return { status: 200, body: { runId, nodes: [{ nodeId: 'review', status: state.waiting ? 'waiting' : state.cancelled ? 'cancelled' : 'done', ...(state.decision ? { decision } : {}) }] } };
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: state.waiting ? 'waiting' : 'running', terminalOutcome: 'none' } };
  };
  return { state, handler };
}

async function started(t, options) {
  const audit = [];
  const h = await harness(t, { definition: { apiVersion: 'v1.0', nodes: [{ id: 'review', type: 'approval' }, { id: 'invoke', type: 'approval' }] }, ...options, verifiedIdentities: people, auditSink: event => audit.push(event) });
  const engine = fakeEngine(options);
  h.respond(engine.handler);
  const run = await h.request();
  assert.equal(run.status, 201);
  const id = run.body.executionId;
  const base = `/v1/flows/workspaces/${identity.workspaceId}/flows/${flowId}/executions/${encodeURIComponent(id)}`;
  const decide = (body, { token = 'verified', node = 'review', path = base } = {}) => h.request('POST', '', body, { authorization: `Bearer ${token}` }, `${path}/signals/${node}`);
  return { h, engine, audit, id, base, decide, sent: () => h.calls.filter(call => call.path.endsWith('/decision')), decisions: () => audit.filter(event => event.eventType === 'flow.signal_sent') };
}

test('translation leaves approver enforcement to the executor and sends the time limit', () => {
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

const policyDefinition = approvers => ({ apiVersion: 'v1.0', nodes: [{ id: 'review', name: 'Release review', type: 'approval', ...(approvers === undefined ? {} : { approvers }) }] });

for (const [label, approvers, readApprovalRoles, status, matched] of [
  ['named user', ['user:actor-a'], undefined, 202, 'user:actor-a'],
  ['named role', ['role:workspace_admin'], async () => ['workspace_admin'], 202, 'role:workspace_admin'],
  ['neither, including a workspace admin', ['user:someone-else'], undefined, 403],
  ['no approvers retains the existing rule', undefined, undefined, 202],
  ['identity service failure refuses a role decision', ['role:workspace_admin'], async () => { throw new Error('unavailable'); }, 503],
  ['named user can decide during an identity outage', ['role:workspace_admin', 'user:actor-a'], async () => { throw new Error('unavailable'); }, 202, 'user:actor-a'],
]) test(`approval policy: ${label}`, async t => {
  const run = await started(t, { definition: policyDefinition(approvers), readApprovalRoles });
  const read = await run.h.request('GET', '', {}, {}, run.base);
  assert.deepEqual(read.body.nodes[0].approvalPolicy.approvers, approvers);
  assert.equal(read.body.nodes[0].approvalPolicy.canDecide, status === 202);
  const answer = await run.decide({ approved: false });
  assert.equal(answer.status, status);
  if (status === 202) assert.equal(run.decisions()[0].matchedApprover, matched);
  else {
    assert.equal(answer.body.code, status === 503 ? 'APPROVER_IDENTITY_UNAVAILABLE_RETRY' : 'APPROVER_NOT_ALLOWED');
    assert.equal(run.sent().length, 0);
    assert.equal(run.decisions().length, 0);
    assert.equal(run.engine.state.decision, null);
  }
});

test('removing a role after start refuses the old token that still names that role', async t => {
  let roles = ['workspace_admin'];
  const run = await started(t, { definition: policyDefinition(['role:workspace_admin']), readApprovalRoles: async () => roles });
  assert.equal((await run.h.request('GET', '', {}, {}, run.base)).body.nodes[0].approvalPolicy.canDecide, true);
  roles = [];
  assert.ok(identity.roles.includes('workspace_admin'));
  const answer = await run.decide({ approved: true });
  assert.deepEqual([answer.status, answer.body.code], [403, 'APPROVER_NOT_ALLOWED']);
  assert.equal(run.sent().length, 0);
  assert.equal(run.decisions().length, 0);
});

test('publishing a changed version while waiting preserves the original approvers', async t => {
  const run = await started(t, { definition: policyDefinition(['user:actor-a']) });
  await run.h.store.insertVersion({ ...identity, flowId, definition: policyDefinition(['user:actor-b']) });
  assert.equal((await run.decide({ approved: true }, { token: 'second' })).status, 403);
  assert.equal((await run.decide({ approved: true })).status, 202);
  assert.equal(run.decisions()[0].matchedApprover, 'user:actor-a');
});

test('an API key and service account match only their own user entries', async () => {
  const { matchApprover } = await import('../../apps/control-plane-executor/src/runtime/approval-policy.mjs');
  for (const caller of [{ ...identity, keyId: 'key-123' }, { ...identity, serviceAccount: true }]) {
    const readRoles = () => { throw new Error('must not read roles'); };
    await assert.rejects(matchApprover({ id: 'review', approvers: ['role:workspace_admin'] }, caller, readRoles), { statusCode: 403, code: 'APPROVER_NOT_ALLOWED' });
    const entry = `user:${caller.keyId ?? caller.actorId}`;
    assert.equal(await matchApprover({ id: 'review', approvers: [entry] }, caller, readRoles), entry);
  }
});

test('invalid approvers are refused with the step name', () => {
  for (const approvers of ['user:a', ['admin'], ['user:'], ['role:'], Array(21).fill('user:a'), [null]]) {
    assert.throws(() => translateNativeDefinition({ flowId, version: 1, definition: policyDefinition(approvers) }), error => error.statusCode === 422 && error.message.includes('Release review'));
  }
});

for (const [label, approvers, token, status] of [
  ['user name', ['user:release-reviewer'], 'named', 202],
  ['service account role', ['role:workspace_admin'], 'service', 403],
  ['service account user', ['user:actor-a'], 'service', 202],
]) test(`decision route matches ${label}`, async t => {
  const run = await started(t, { definition: policyDefinition(approvers), readApprovalRoles: () => { throw new Error('must not fetch roles'); } });
  assert.equal((await run.decide({ approved: true }, { token })).status, status);
  assert.equal(run.sent().length, status === 202 ? 1 : 0);
});

for (const [approvers, status] of [[['role:workspace_admin'], 403], [['user:key-123'], 202]]) test(`API key decision route returns ${status} for ${approvers[0]}`, async t => {
  const run = await started(t, { definition: policyDefinition(approvers), apiKeyStore: { verifyKey: async () => ({ ...identity, keyId: 'key-123', keyType: 'service_role', roleName: 'service_role' }) } });
  const answer = await run.h.request('POST', '', { approved: true }, { 'x-api-key': 'flc_test_fixture' }, `${run.base}/signals/review`);
  assert.equal(answer.status, status);
  assert.equal(run.sent().length, status === 202 ? 1 : 0);
  if (status === 403) assert.equal(answer.body.code, 'APPROVER_NOT_ALLOWED');
});

test('another tenant cannot inspect or decide a restricted approval', async t => {
  const run = await started(t, { definition: policyDefinition(['role:workspace_admin']), readApprovalRoles: () => { throw new Error('must not fetch foreign roles'); } });
  const before = run.h.calls.length;
  const answer = await run.decide({ approved: true }, { token: 'foreign' });
  assert.equal(answer.status, 404);
  assert.equal(run.h.calls.length, before);
  assert.equal(run.decisions().length, 0);
});

test('twenty approvers are accepted and an explicit empty list allows nobody', async () => {
  const { matchApprover } = await import('../../apps/control-plane-executor/src/runtime/approval-policy.mjs');
  const approvers = Array.from({ length: 20 }, (_, index) => `user:reviewer-${index}`);
  assert.doesNotThrow(() => translateNativeDefinition({ flowId, version: 1, definition: policyDefinition(approvers) }));
  await assert.rejects(matchApprover({ id: 'review', approvers: [] }, identity), { statusCode: 403, code: 'APPROVER_NOT_ALLOWED' });
});

test('a legacy pinned approver remains readable and matches nobody', async t => {
  const run = await started(t);
  const getVersion = run.h.store.getVersion.bind(run.h.store);
  run.h.store.getVersion = async params => ({ ...await getVersion(params), definition: policyDefinition(['ops-team']) });
  const read = await run.h.request('GET', '', {}, {}, run.base);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.nodes[0].approvalPolicy, { approvers: ['ops-team'], canDecide: false });
  const answer = await run.decide({ approved: true });
  assert.deepEqual([answer.status, answer.body.code], [403, 'APPROVER_NOT_ALLOWED']);
  assert.equal(run.sent().length, 0);
});

test('a deleted identity is denied while an identity outage explains retry', async t => {
  for (const statusCode of [404, 502]) {
    const run = await started(t, { definition: policyDefinition(['role:workspace_admin']), readApprovalRoles: async () => { throw Object.assign(new Error('lookup'), { statusCode }); } });
    const answer = await run.decide({ approved: true });
    assert.equal(answer.status, statusCode === 404 ? 403 : 503);
    if (statusCode === 502) assert.equal(answer.body.message, 'Cannot check approval roles; please retry');
    assert.equal(run.sent().length, 0);
  }
});

test('platform callers cannot match tenant usernames or tenant roles', async () => {
  const { matchApprover } = await import('../../apps/control-plane-executor/src/runtime/approval-policy.mjs');
  const caller = { ...identity, username: 'ana', platformCaller: true };
  await assert.rejects(matchApprover({ approvers: ['user:ana', 'role:workspace_admin'] }, caller, () => { throw new Error('must not query tenant'); }), { statusCode: 403, code: 'APPROVER_NOT_ALLOWED' });
  assert.equal(await matchApprover({ approvers: ['user:actor-a'] }, caller), 'user:actor-a');
});

test('decision and run reads forward caller authorization to the production role reader', async t => {
  const run = await started(t, { definition: policyDefinition(['role:workspace_admin']), readApprovalRoles: async (caller, authorization) => {
    assert.equal(caller.actorId, identity.actorId);
    assert.equal(authorization, 'Bearer verified');
    return ['workspace_admin'];
  } });
  assert.equal((await run.h.request('GET', '', {}, {}, run.base)).body.nodes[0].approvalPolicy.canDecide, true);
  assert.equal((await run.decide({ approved: true })).status, 202);
});

test('definition write refusals carry a step-scoped designer problem', async t => {
  const run = await started(t);
  await run.h.store.createDefinition({ ...identity, flowId, name: 'review', definition: policyDefinition(), dslApiVersion: 'v1.0' });
  const response = await fetch(`${run.h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/flows/${flowId}`, {
    method: 'PATCH', headers: { authorization: 'Bearer writer', 'content-type': 'application/json' },
    body: JSON.stringify({ definition: policyDefinition(['ops-team']) }),
  });
  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.code, 'INVALID_APPROVERS');
  assert.deepEqual(body.errors, [{ code: 'INVALID_APPROVERS', nodeId: 'review', path: 'nodes.review.approvers', message: body.message, params: { nodeId: 'review', stepName: 'Release review' } }]);
  assert.match(body.message, /Release review/);
});

for (const [token, expected] of [['viewer', 202], ['unlistedViewer', 403], ['tenantAdmin', 202]]) test(`a named approval enforces workspace access and tenant administrator authority: ${token}`, async t => {
  const run = await started(t, { definition: policyDefinition(['user:actor-a']) });
  const answer = await run.decide({ approved: true }, { token });
  assert.equal(answer.status, expected, JSON.stringify(answer.body));
  assert.equal(run.sent().length, expected === 202 ? 1 : 0);
  if (expected === 403) assert.equal(answer.body.code, 'FORBIDDEN');
});
