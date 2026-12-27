import test from 'node:test';
import assert from 'node:assert/strict';

import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';

test('deleting a native Function while Knative is closed accepts deletion immediately without a cleanup obligation', async () => {
  const action = {
    resource_id: 'fn-native', tenant_id: 'tenant-a', workspace_id: 'ws-a',
    action_name: 'hello', runtime: 'nodejs:22', entrypoint: 'main',
    source_code: 'export function main() { return {}; }',
    ksvc_name: null, lifecycle_status: 'active',
  };
  const deleted = [];
  const obligations = [];
  const result = await FN_HANDLERS.fnDelete({
    params: { actionId: action.resource_id },
    identity: {
      sub: 'developer-a', tenantId: action.tenant_id,
      workspaceId: action.workspace_id, workspaceIds: [action.workspace_id],
      actorType: 'tenant_member', roles: ['workspace_owner'], scopes: [],
    },
    callerContext: { correlationId: 'native-delete-regression' },
    pool: {},
    functionSecretLockHeld: true,
    store: {
      getFnAction: async (_pool, id, tenantId) => (
        id === action.resource_id && tenantId === action.tenant_id ? action : null
      ),
      deleteFnAction: async (_pool, row) => {
        deleted.push(row);
        return row;
      },
    },
    knativeRuntime: {
      functionsEnabled: true,
      status: () => ({ mode: 'managed', state: 'degraded', reason: 'CONTROL_PLANE_NOT_READY' }),
      canServeWorkloads: () => false,
    },
    runtimeCleanupRepository: {
      deferFunctionDeletion: async input => {
        obligations.push(input);
        return { ...input, status: 'pending' };
      },
    },
    recordKnativeDependencyEvent: () => {},
    deleteKnativeService: async () => assert.fail('A native Function has no Knative service to delete'),
  });

  assert.equal(result.statusCode, 202);
  assert.equal(result.body.status, 'accepted',
    'A Function with ksvc_name null must be deleted immediately, not left deletion_pending while Knative is closed');
  assert.deepEqual(deleted, [action], 'The native Function must reach persistent deletion');
  assert.deepEqual(obligations, [], 'Native deletion must not leave a Knative cleanup obligation');
});
