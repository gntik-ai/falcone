import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('../fixtures/flows-temporal-boundary-loader.mjs', import.meta.url);
const { setRuntime } = await import('../fixtures/flows-temporal-boundary.mjs');
const { DslInterpreterWorkflow } = await import('../../apps/workflow-worker/src/workflows/DslInterpreterWorkflow.ts');

// Issue #2322: scheduled and child runs reach the interpreter without the API's refusal.
test('bbx-approval-on-timeout: the interpreter refuses an approval step that sets onTimeout', async () => {
  setRuntime({ calls: [], sleeps: [], warnings: [], activities: {}, workflowInfo: { workflowId: 'workflow', runId: 'run', searchAttributes: {} } });
  const definition = { apiVersion: 'v1.0', name: 'gate', nodes: [{ id: 'review', type: 'approval', timeout: 'PT1H', onTimeout: 'reject' }] };
  await assert.rejects(() => DslInterpreterWorkflow({ tenant: { tenantId: 'tenant', workspaceId: 'ws' }, definition }), error => {
    assert.equal(error.type, 'APPROVAL_ON_TIMEOUT_UNSUPPORTED');
    assert.equal(error.nonRetryable, true);
    assert.match(error.message, /'review' sets onTimeout/);
    return true;
  });
});
