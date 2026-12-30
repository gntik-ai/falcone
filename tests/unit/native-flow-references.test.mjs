import test from 'node:test';
import assert from 'node:assert/strict';
import { pinNativeSubFlows } from '../../apps/control-plane-executor/src/runtime/native-flow-references.mjs';

const identity = { tenantId: 'tenant', workspaceId: 'workspace' };
const task = { id: 'task', type: 'task', taskType: 'http.request', input: { url: 'https://example.com' } };
const definition = nodes => ({ apiVersion: 'v1.1', name: 'Flow', nodes });
const reference = extra => ({ id: 'child', type: 'sub-flow', flowId: 'child-flow', ...extra });
const hash = `sha256:${'a'.repeat(64)}`;
function fixture(childDefinition = definition([task])) {
  const calls = [];
  return { calls, identity, flowId: 'parent',
    store: {
      async getDefinition(scope) { assert.equal(scope.workspaceId, identity.workspaceId); return { publishedVersion: 2 }; },
      async getVersion(scope) { calls.push(scope); return { definition: childDefinition }; },
    },
    async acceptDefinition(_identity, body) { assert.deepEqual(_identity, identity); calls.push(body); return { compiledPlanHash: hash }; },
  };
}
test('publication pins the latest child version and hash without changing the draft', async () => {
  const draft = definition([reference({ compiledPlanHash: `sha256:${'b'.repeat(64)}` })]);
  const f = fixture();
  const pinned = await pinNativeSubFlows({ ...f, definition: draft });
  assert.equal(pinned.nodes[0].flowVersion, '2');
  assert.equal(pinned.nodes[0].compiledPlanHash, hash);
  assert.equal(draft.nodes[0].flowVersion, undefined);
  assert.equal(f.calls[0].version, 2);
});
test('publication honors an explicit child version inside a map', async () => {
  const draft = definition([{ id: 'loop', type: 'map', collection: '${inputs.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' }, body: reference({ flowVersion: '1' }) }]);
  const f = fixture();
  const pinned = await pinNativeSubFlows({ ...f, definition: draft });
  assert.equal(pinned.nodes[0].body.flowVersion, '1');
  assert.equal(f.calls[0].version, 1);
});
test('publication rejects unpublished or foreign children with the step name', async () => {
  const f = fixture(); f.store.getDefinition = async () => null;
  await assert.rejects(pinNativeSubFlows({ ...f, definition: definition([reference({ name: 'Load child' })]) }), /Load child.*no published version/);
});
test('publication rejects direct and transitive self references', async () => {
  await assert.rejects(pinNativeSubFlows({ ...fixture(), definition: definition([reference({ flowId: 'parent' })]) }), /contain the calling flow/);
  await assert.rejects(pinNativeSubFlows({ ...fixture(definition([reference({ flowId: 'parent' })])), definition: definition([reference()]) }), /contain the calling flow/);
});
test('executor publication pins stored versions and protects deletion without rewriting drafts', async () => {
  const { createFlowExecutor, createFlowStore } = await import('../../apps/control-plane-executor/src/runtime/flow-executor.mjs');
  const store = createFlowStore();
  const executor = createFlowExecutor({ store });
  const actor = { ...identity, actorId: 'operator', roles: ['workspace_admin'] };
  const workflowBackend = { execute(params, dispatch) { return dispatch(params, { nativeFlow: true, acceptNativeDefinition: async () => ({ compiledPlanHash: hash }) }); } };
  const execute = (operation, flowId, body) => executor.executeFlows({ operation, flowId, body, identity: actor }, { workflowBackend });
  try {
    await execute('create_definition', 'child-flow', { name: 'Child', definition: definition([task]) });
    await execute('publish_version', 'child-flow');
    const draft = definition([reference()]);
    await execute('create_definition', 'parent', { name: 'Parent', definition: draft });
    await execute('publish_version', 'parent');
    const pinned = await store.getVersion({ ...identity, flowId: 'parent', version: 1, includeDefinition: true });
    assert.equal(pinned.definition.nodes[0].flowVersion, '1');
    assert.equal(pinned.definition.nodes[0].compiledPlanHash, hash);
    assert.deepEqual((await store.getDefinition({ ...identity, flowId: 'parent' })).definition, draft);
    await assert.rejects(execute('delete_definition', 'child-flow'), error => error.code === 'FLOW_IN_USE' && error.message.includes('Parent (parent@1)'));
    await execute('update_definition', 'parent', { definition: definition([task]) });
    await execute('publish_version', 'parent');
    await assert.rejects(execute('delete_definition', 'child-flow'), { code: 'FLOW_IN_USE' });
  } finally { await executor.close(); }
});

test('deletion groups published users across map bodies and older versions within the workspace', async () => {
  const { createFlowStore } = await import('../../apps/control-plane-executor/src/runtime/flow-executor.mjs');
  const store = createFlowStore();
  await store.createDefinition({ ...identity, flowId: 'parent', name: 'Parent' });
  for (const nodes of [[{ type: 'map', body: reference() }], [reference()], [task]]) {
    await store.insertVersion({ ...identity, flowId: 'parent', definition: definition(nodes) });
  }
  assert.deepEqual(await store.publishedFlowUsers({ ...identity, flowId: 'child-flow' }), [{ flowId: 'parent', name: 'Parent', version: 2 }]);
  assert.deepEqual(await store.publishedFlowUsers({ ...identity, workspaceId: 'other', flowId: 'child-flow' }), []);
});

test('native publication preserves schema and step validation errors before translation', async () => {
  const { createFlowExecutor, createFlowStore } = await import('../../apps/control-plane-executor/src/runtime/flow-executor.mjs');
  const store = createFlowStore();
  const executor = createFlowExecutor({ store, taskTypeCatalog: ['http.request'] });
  const actor = { ...identity, actorId: 'operator', roles: ['workspace_admin'] };
  const workflowBackend = { execute(params, dispatch) { return dispatch(params, { nativeFlow: true }); } };
  const cases = [
    [{}, 'FLOW_DEFINITION_INVALID'],
    [definition([{ ...task, next: 'task' }]), 'FLW-E002', 'task'],
    [definition([{ ...task, next: 'missing' }]), 'FLW-E003', 'task'],
    [definition([{ ...task, taskType: 'unknown.task' }]), 'FLW-E006', 'task'],
    [definition([task, task]), 'FLW-E001', 'task'],
    [definition([reference({ flowVersion: '1' })]), 'FLW-E004', 'child'],
    [definition([{ id: 'loop', type: 'map', collection: '${inputs.items}', maxItems: 201, maxConcurrency: 11, failurePolicy: { mode: 'min-success-count', minSuccessCount: 1 }, body: task }]), 'NATIVE_LIMIT_UNSUPPORTED', 'loop'],
    [definition([{ id: 'loop', type: 'map', next: 'task', collection: '${inputs.items}', maxItems: 2, maxConcurrency: 1, failurePolicy: { mode: 'continue' }, body: task }, task]), 'FLW-E001', 'task'],
    [{ ...definition([task]), timeout: 'P31D' }, 'NATIVE_LIMIT_UNSUPPORTED', null, '/timeout'],
    [{ ...definition([{ id: 'loop', type: 'map', collection: '${inputs.items}', maxItems: 2, maxConcurrency: 1, failurePolicy: { mode: 'continue' }, body: task }]), onFailure: task }, 'FLW-E001', 'task'],
  ];
  try {
    for (const [index, [draft, code, nodeId, path]] of cases.entries()) {
      const flowId = `invalid-${index}`;
      await store.createDefinition({ ...identity, flowId, name: flowId, definition: draft });
      for (const operation of ['validate', 'publish_version']) {
        await assert.rejects(executor.executeFlows({ operation, flowId, identity: actor }, { workflowBackend }), error => {
          if (code === 'FLOW_DEFINITION_INVALID') {
            assert.equal(error.statusCode, 400);
            return error.code === code;
          }
          assert.equal(error.statusCode, 422);
          assert.equal(error.code, 'FLOW_VALIDATION_FAILED');
          assert.ok(error.errors.some(item => item.code === code && item.nodeId === nodeId && (!path || item.path === path)), JSON.stringify(error.errors));
          return true;
        }, `${flowId} ${operation}`);
      }
    }
  } finally { await executor.close(); }
});

test('publication loads and accepts each repeated nested child version once', async () => {
  const f = fixture();
  const loaded = [], accepted = [];
  f.store.getVersion = async ({ flowId }) => {
    loaded.push(flowId);
    const level = Number(flowId.slice(1));
    return { definition: definition(level === 5 ? [task] : Array.from({ length: 5 }, (_, i) => reference({ id: `step-${i}`, ...(i < 4 ? { next: `step-${i + 1}` } : {}), flowId: `f${level + 1}` }))) };
  };
  f.acceptDefinition = async (_, { flowId }) => { accepted.push(flowId); return { compiledPlanHash: hash }; };
  await pinNativeSubFlows({ ...f, definition: definition(Array.from({ length: 5 }, (_, i) => reference({ id: `root-${i}`, ...(i < 4 ? { next: `root-${i + 1}` } : {}), flowId: 'f1' }))) });
  assert.deepEqual(loaded, ['f1', 'f2', 'f3', 'f4', 'f5']);
  assert.deepEqual(accepted, ['f5', 'f4', 'f3', 'f2', 'f1']);
});

test('publication bounds reference depth and distinct versions with the step name', async () => {
  const f = fixture();
  f.store.getVersion = async ({ flowId }) => ({ definition: definition([reference({ name: 'Deep child', flowId: `f${Number(flowId.slice(1)) + 1}` })]) });
  await assert.rejects(pinNativeSubFlows({ ...f, definition: definition([reference({ flowId: 'f1' })]) }), /Deep child.*depth exceeds 32/);
  await assert.rejects(pinNativeSubFlows({ ...fixture(), definition: definition(Array.from({ length: 101 }, (_, i) => reference({ id: `step-${i}`, flowId: `f${i}` }))) }), /step-100.*distinct references exceed 100/);
});

test('cached references still reject cycles through another version of an ancestor', async () => {
  const f = fixture();
  f.store.getVersion = async ({ flowId, version }) => ({ definition: definition(
    flowId === 'shared' ? [reference({ flowId: 'ancestor', flowVersion: '1' })]
      : version === 1 ? [task] : [reference({ name: 'Cached cycle', flowId: 'shared' })]
  ) });
  await assert.rejects(pinNativeSubFlows({ ...f, definition: definition([
    reference({ id: 'first', flowId: 'shared', next: 'second' }),
    reference({ id: 'second', flowId: 'ancestor', flowVersion: '2' }),
  ]) }), /Cached cycle.*contain the calling flow/);
});
