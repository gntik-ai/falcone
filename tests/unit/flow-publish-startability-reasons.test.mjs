// Issue #2398: publishing accepts a flow that can never work, and the refusal does not say why.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFlowExecutor,
  createFlowStore,
} from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createWorkflowBackend } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';

const identity = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  actorId: 'owner',
  roles: ['tenant_owner'],
};

// A storage.get step as the designer leaves it when bucket and object key are not filled in.
const emptyStep = (id) => ({ id, type: 'task', taskType: 'storage.get', input: {} });

// Saves the nodes as a draft of a flow on the native engine, then tries to publish it.
async function publishDraft(t, flowId, nodes) {
  const executor = createFlowExecutor({ store: createFlowStore(), temporalClient: { workflow: {} } });
  t.after(() => executor.close());
  const workflowBackend = createWorkflowBackend({
    nativeAlpha: true, temporalAvailable: false, native: { acceptDefinition: async () => ({}) },
  });
  const execute = (operation, extra = {}) =>
    executor.executeFlows({ operation, identity, flowId, ...extra }, { workflowBackend });
  // An incomplete draft must still be saved.
  await execute('create_definition', { body: { name: 'draft', definition: { apiVersion: 'v1.0', name: 'draft', nodes } } });
  let refusal = null;
  try {
    await execute('publish_version');
  } catch (error) {
    refusal = error;
  }
  const { items } = await execute('list_versions');
  return { refusal, versions: items };
}

// Each reason the refusal gives, with the step it is attached to.
const reasons = (error) => [error.message, ...(error.errors ?? []).map((entry) => `${entry.nodeId ?? ''} ${entry.message}`)];

function assertRefusedBecause({ refusal, versions }, step, reason) {
  assert.ok(refusal, `publishing must be refused for ${step}, but it was accepted`);
  assert.equal(refusal.statusCode, 422, refusal.message);
  assert.deepEqual(versions, [], 'a refused publication must not store a version');
  const given = reasons(refusal);
  assert.ok(
    given.some((text) => text.includes(step) && reason.test(text)),
    `the refusal must name ${step} and the reason ${reason}; got ${JSON.stringify(given)}`,
  );
}

test('publishing refuses a flow that cannot work and names the step and the reason', async (t) => {
  // One step with its required fields empty.
  const incomplete = await publishDraft(t, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', [emptyStep('storage-get-1')]);
  assertRefusedBecause(incomplete, 'storage-get-1', /bucket|object ?key/i);

  // A second step that nothing leads to, also with its required fields empty.
  const unconnected = await publishDraft(t, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', [emptyStep('storage-get-1'), emptyStep('storage-get-2')]);
  assertRefusedBecause(unconnected, 'storage-get-2', /not connected|not reachable|unreachable|nothing leads/i);
});
