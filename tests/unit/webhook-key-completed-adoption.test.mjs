import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { runWebhookLifecycle } from '../../apps/control-plane/webhook-key-lifecycle-cli.mjs';
import { deriveWebhookKeyId } from '../../packages/webhook-engine/src/webhook-master-key.mjs';

test('syncing an already completed webhook key adoption succeeds without scaling the control plane', async () => {
  const requestId = 'staging-completed-adoption';
  const keyId = deriveWebhookKeyId('falcone-staging', 'webhook-master-key', 'key');
  const completed = {
    action: 'adopt',
    requestId,
    targetKeyId: keyId,
    targetManaged: true,
    state: 'completed',
    affectedCount: 0,
    verifiedCount: 0,
  };
  const repository = {
    async authorizeQuiescedReplay(binding) {
      assert.deepEqual(binding, {
        requestId, action: 'adopt', targetKeyId: keyId, targetManaged: true,
      });
      return { ...completed };
    },
    async adopt(request) {
      assert.equal(request.requestId, requestId);
      assert.equal(request.keyId, keyId);
      assert.equal(request.managed, true);
      return { ...completed };
    },
  };
  let replicas = 2;
  const scales = [];
  const api = {
    async getDeployment(name) {
      assert.equal(name, 'falcone-control-plane');
      return {
        spec: { replicas },
        status: { replicas, availableReplicas: replicas },
      };
    },
    async scaleDeployment(name, count) {
      scales.push({ name, replicas: count });
      replicas = count;
    },
  };

  // The adoption is already recorded; this invocation represents a later full sync.
  const result = await runWebhookLifecycle({
    WEBHOOK_KEY_LIFECYCLE_ACTION: 'adopt',
    WEBHOOK_LIFECYCLE_REQUEST_ID: requestId,
    WEBHOOK_SIGNING_KEY_ID: keyId,
    WEBHOOK_SIGNING_KEY: randomBytes(32).toString('base64'),
    WEBHOOK_SIGNING_KEY_MANAGED: 'true',
    WEBHOOK_CONTROL_PLANE_DEPLOYMENT: 'falcone-control-plane',
    WEBHOOK_CONTROL_PLANE_REPLICAS: '2',
  }, {
    argv: ['node', 'webhook-key-lifecycle-cli.mjs'],
    pool: {},
    applySchema: async () => {},
    repository,
    api,
  });

  assert.equal(result.state, 'completed');
  assert.equal(result.requestId, requestId);
  assert.deepEqual(scales, [],
    'An already completed adoption must exit successfully without scaling the control plane again');
  assert.equal(replicas, 2);
});
