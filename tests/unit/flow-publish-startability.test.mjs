// Issue #2398: what publication accepts, the native start path accepts too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity } from '../support/workflow-backend.mjs';
import { compileDefinition } from '../support/published-flow-guide.mjs';
import { createFlowExecutor, createFlowStore } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createWorkflowBackend } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { assertNativeStepsAvailable, translateNativeDefinition, NATIVE_TASK_TYPES } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

const writer = { ...identity, workspaceIds: [identity.workspaceId], roles: ['tenant_owner'] };
// The repository's snapshot of the engine compiler, fed exactly what the start path sends it.
const scope = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, actorSubject: 'owner' };
const compile = (flowId, definition) => compileDefinition(scope, translateNativeDefinition({ flowId, version: 1, definition }));
const get = (id, extra = {}) => ({ id, type: 'task', taskType: 'storage.get', input: { bucketId: 'b', objectKey: 'k' }, ...extra });

function setup(t, { temporalAvailable = false } = {}) {
  const executor = createFlowExecutor({ store: createFlowStore(), temporalClient: { workflow: {} } });
  t.after(() => executor.close());
  const workflowBackend = createWorkflowBackend({ nativeAlpha: true, temporalAvailable, cohort: () => true,
    native: { acceptDefinition: async (_, body) => compileDefinition(scope, translateNativeDefinition(body)) } });
  const run = (operation, flowId, extra = {}) => executor.executeFlows({ operation, identity: writer, flowId, ...extra }, { workflowBackend });
  return { run, async publish(flowId, nodes, apiVersion = 'v1.0') {
    await run('create_definition', flowId, { body: { name: flowId, definition: { apiVersion, name: flowId, nodes } } });
    return run('publish_version', flowId);
  } };
}

const refused = [
  ['an unreachable step', [get('a'), get('b')], 'b', 'unreachable'],
  ['a missing required field', [get('a', { input: { bucketId: 'b', objectKey: '' } })], 'a', 'missing_fields'],
  ['a type the native engine cannot run', [{ id: 'a', type: 'task', taskType: 'llm.batch', input: {} }], 'a', 'unsupported_type'],
];
for (const [name, nodes, step, reason] of refused) {
  test(`publishing refuses ${name}`, async t => {
    const { publish, run } = setup(t);
    await assert.rejects(publish('flow', nodes), error => {
      assert.equal(error.statusCode, 422);
      const found = error.errors.find(entry => entry.nodeId === step && entry.params?.reason === reason);
      assert.ok(found, JSON.stringify(error.errors));
      assert.match(found.message, new RegExp(`Step "${step}"`));
      return true;
    });
    assert.deepEqual((await run('list_versions', 'flow')).items, []);
  });
}

test('publishing refuses a cycle and names a step in it', async t => {
  const { publish } = setup(t);
  await assert.rejects(publish('flow', [get('a', { next: 'b' }), get('b', { next: 'a' })]), error =>
    error.statusCode === 422 && error.errors.some(entry => entry.code === 'FLW-E002' && ['a', 'b'].includes(entry.nodeId)));
});

test('each translation refusal gives its own reason on its step', () => {
  const refusal = nodes => {
    try { translateNativeDefinition({ flowId: 'f', version: 1, definition: { apiVersion: 'v1.0', nodes } }); } catch (error) { return error.errors.map(entry => [entry.nodeId, entry.params.reason]); }
    return null;
  };
  assert.deepEqual(refusal([get('a'), get('b')]), [['b', 'unreachable']]);
  assert.deepEqual(refusal([get('a', { next: 'b' }), get('b', { next: 'a' })]), [['a', 'cycle']]);
  assert.deepEqual(refusal([get('a', { next: 'gone' })]), [['gone', 'missing_step']]);
  assert.deepEqual(refusal([{ id: 'a', type: 'task', taskType: 'llm.batch' }]), [['a', 'unsupported_type']]);
  assert.deepEqual(refusal([get('a', { retries: 1 })]), [['a', 'unsupported_step']]);
});

test('every definition accepted at publish is accepted at start', async t => {
  const { publish, run } = setup(t);
  const task = (taskType, input) => [{ id: 'a', type: 'task', taskType, input }];
  const accepted = [
    task('functions.invoke', { actionId: 'fn', params: {} }),
    task('http.request', { url: 'https://example.com' }),
    task('db.query', {}),
    task('storage.put', { bucketId: 'b', objectKey: 'k', body: '' }),
    task('events.publish', { topic: 't', messages: [{ value: 1 }] }),
    task('email.send', { to: ['a@example.com'], subject: '' }),
    task('llm.complete', { model: 'm' }),
    [get('a', { next: 'b' }), get('b')],
    [{ id: 'all', type: 'parallel', branches: ['a', 'b'] }, get('a'), get('b')],
    [{ id: 'pick', type: 'branch', arms: [{ when: 'true', next: 'a' }], default: 'b' }, get('a'), get('b')],
    // Alternatives may meet again, and so may a parallel step and what follows it.
    [{ id: 'pick', type: 'branch', arms: [{ when: 'input.x == 1', next: 'a' }], default: 'b' }, get('a', { next: 'b' }), get('b')],
    [{ id: 'all', type: 'parallel', branches: ['a', 'b'], next: 'c' }, get('a'), get('b'), get('c')],
    [{ id: 'a', type: 'wait', duration: 'P30D' }],
    [{ id: 'a', type: 'wait', duration: '${input.delay}' }],
    [{ id: 'all', type: 'parallel', branches: ['a', 'b'], next: 'a' }, get('a'), get('b')],
    [{ id: 'a', type: 'approval', timeout: 'P90D', next: 'b' }, get('b')],
    [get('a', { retryPolicy: { maxAttempts: 20, initialInterval: 'PT0S', timeouts: { startToClose: 'PT1M', heartbeat: 'PT1M' } } })],
  ];
  for (const [index, nodes] of accepted.entries()) {
    const flowId = `flow-${index}`;
    await publish(flowId, nodes);
    const { definition } = await run('get_version', flowId, { version: 1 });
    assert.doesNotThrow(() => assertNativeStepsAvailable(definition));
    assert.doesNotThrow(() => compile(flowId, definition), flowId);
  }
});

// Definitions the flow schema and semantic validation let through, and the engine compiler does not.
const wait = duration => [{ id: 'a', type: 'wait', duration }];
const retry = retryPolicy => [get('a', { retryPolicy })];
const fanOut = Array.from({ length: 33 }, (_, index) => `s${index}`);
const uncompilable = [
  ['a wait longer than 30 days', wait('P31D'), 'a', 'wait_duration'],
  ['a wait in months', wait('P1M'), 'a', 'wait_duration'],
  ['parallel branches that lead to the same step', [{ id: 'all', type: 'parallel', branches: ['a', 'b'] }, get('a', { next: 'c' }), get('b', { next: 'c' }), get('c', { next: 'd' }), get('d')], 'c', 'shared_step'],
  ['a parallel branch listed twice', [{ id: 'all', type: 'parallel', branches: ['a', 'a'] }, get('a')], 'a', 'shared_step'],
  ['more than 32 parallel branches', [{ id: 'all', type: 'parallel', branches: fanOut }, ...fanOut.map(id => get(id))], 'all', 'too_many_branches'],
  ['more than 20 attempts', retry({ maxAttempts: 21 }), 'a', 'retry_policy'],
  ['an unreadable retry interval', retry({ initialInterval: '1s' }), 'a', 'retry_policy'],
  ['a zero time limit', retry({ timeouts: { startToClose: 'PT0S' } }), 'a', 'retry_policy'],
  ['a heartbeat above the time limit', retry({ timeouts: { startToClose: 'PT1S', heartbeat: 'PT2S' } }), 'a', 'retry_policy'],
  ['a branch condition with an unknown character', [{ id: 'pick', type: 'branch', arms: [{ when: 'true @', next: 'a' }], default: 'b' }, get('a'), get('b')], 'pick', 'invalid_expression'],
  ['an input over 1 MiB', [get('a', { input: { bucketId: 'b', objectKey: 'k'.repeat(1024 * 1024) } })], 'a', 'input_too_large'],
];
for (const [name, nodes, step, reason] of uncompilable) {
  test(`publishing refuses ${name}, as the engine compiler does`, async t => {
    const { publish, run } = setup(t);
    assert.throws(() => compile('flow', { apiVersion: 'v1.0', name: 'flow', nodes }), /unsupported_node|NATIVE|Unsupported|invalid_request/);
    await assert.rejects(publish('flow', nodes), error => {
      assert.equal(error.statusCode, 422);
      assert.deepEqual(error.errors.map(entry => [entry.nodeId, entry.params?.reason]), [[step, reason]]);
      return true;
    });
    assert.deepEqual((await run('list_versions', 'flow')).items, []);
  });
}

// Other step kinds, and limits of the flow itself.
test('publishing refuses the other settings the engine compiler rejects', async t => {
  const { run } = setup(t);
  const cases = [
    [{ nodes: [{ id: 'a', type: 'approval', timeout: 'P1Y' }] }, 'a', 'approval_settings'],
    [{ apiVersion: 'v1.1', nodes: [{ id: 'loop', type: 'map', collection: 'input.items @', maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'continue' }, body: get('body') }] }, 'loop', 'invalid_expression'],
    [{ inputs: { count: { type: 'number', default: 'one' } }, nodes: [get('a')] }, null, 'input_default'],
    [{ nodes: Array.from({ length: 201 }, (_, index) => get(`s${index}`, index < 200 ? { next: `s${index + 1}` } : {})) }, null, 'too_many_steps'],
    [{ nodes: [get('a', { next: 'b', input: { bucketId: 'b', objectKey: 'k'.repeat(600000) } }), get('b', { input: { bucketId: 'b', objectKey: 'k'.repeat(600000) } })] }, null, 'definition_too_large'],
  ];
  for (const [index, [fields, step, reason]] of cases.entries()) {
    const flowId = `flow-${index}`;
    const definition = { apiVersion: 'v1.0', name: flowId, ...fields };
    assert.throws(() => compile(flowId, definition), /unsupported_node|invalid_request|Unsupported/, reason);
    await run('create_definition', flowId, { body: { name: flowId, definition } });
    await assert.rejects(run('publish_version', flowId), error => {
      assert.equal(error.statusCode, 422, error.message);
      assert.deepEqual(error.errors.map(entry => [entry.nodeId, entry.params?.reason]), [[step, reason]]);
      return true;
    });
  }
});

test('the task types offered are the native ones only where no other engine is installed', async t => {
  const offered = async options => (await setup(t, options).run('list_task_types')).items.map(type => type.id);
  assert.deepEqual((await offered()).sort(), [...NATIVE_TASK_TYPES].sort());
  assert.ok((await offered({ temporalAvailable: true })).includes('llm.batch'));
});

test('the HTTP refusal carries the step and the reason', async t => {
  const h = await harness(t, { cohort: () => true, verifiedIdentities: { verified: writer } });
  const base = `/v1/flows/workspaces/${identity.workspaceId}/flows`;
  const definition = { apiVersion: 'v1.0', name: 'two', nodes: [get('a'), get('b')] };
  assert.equal((await h.request('POST', '', { flowId: 'two', name: 'two', definition }, {}, base)).status, 201);
  const result = await h.request('POST', '', {}, {}, `${base}/two/versions`);
  assert.equal(result.status, 422);
  assert.match(result.body.message, /Step "b": it is not connected/);
  assert.deepEqual(result.body.errors.map(entry => [entry.nodeId, entry.params.reason]), [['b', 'unreachable']]);
});

// The engine checks a parent against its pinned child plans when the first run sends it.
test('publishing a parent applies the engine checks that depend on its child flows', async t => {
  const { publish, run } = setup(t);
  const id = level => `00000000-0000-4000-8000-00000000000${level}`;
  const call = (flowId, extra = {}) => [{ id: 'call', type: 'sub-flow', flowId, ...extra }];
  const refusedFor = (reason) => error => {
    assert.equal(error.statusCode, 422, error.message);
    assert.deepEqual(error.errors.map(entry => [entry.nodeId, entry.params?.reason]), [['call', reason]]);
    return true;
  };
  const startable = async flowId => {
    const { definition } = await run('get_version', flowId, { version: 1 });
    assert.doesNotThrow(() => compile(flowId, definition), flowId);
    return definition;
  };
  // A literal Function call is compiled to the sequence form, which accepts no input.
  await publish(id(0), [{ id: 'fn', type: 'task', taskType: 'functions.invoke', input: { actionId: 'fn', params: {} } }]);
  await assert.rejects(publish(id(1), call(id(0), { input: { foo: 'bar' } }), 'v1.1'), refusedFor('sub_flow_input'));
  assert.deepEqual((await run('list_versions', id(1))).items, []);
  await publish(id(2), call(id(0), { input: {} }), 'v1.1');
  assert.ok((await startable(id(2))).nodes[0].compiledPlanHash);
  // Five levels of child flows start; a sixth does not.
  await publish('level-0', [get('a')]);
  for (let level = 1; level <= 5; level++) await publish(`level-${level}`, call(`level-${level - 1}`), 'v1.1');
  await startable('level-5');
  await assert.rejects(publish('level-6', call('level-5'), 'v1.1'), refusedFor('sub_flow_depth'));
});

// A version published before these checks is still refused at start; the response says why.
test('starting an already published disconnected flow answers with the step and the reason', async t => {
  const definition = { apiVersion: 'v1.0', nodes: [get('storage-get-1'), get('storage-get-2')] };
  const h = await harness(t, { temporalAvailable: false, definition, cohort: () => false });
  const result = await h.request();
  assert.equal(result.status, 422);
  assert.equal(result.body.code, 'NATIVE_DEFINITION_REJECTED');
  assert.deepEqual(result.body.errors.map(entry => [entry.nodeId, entry.params.reason]), [['storage-get-2', 'unreachable']]);
  assert.deepEqual(h.calls, []);
});
