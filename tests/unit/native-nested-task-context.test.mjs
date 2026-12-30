import test from 'node:test';
import assert from 'node:assert/strict';
import { executeNativeTask } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';

const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
for (const nodeId of ['loop-body', 'failure-handler']) {
  test(`${nodeId} uses the normal credential, scope and task execution path`, async () => {
    const task = { ...scope, type: 'http.request', nodeId, runId: nodeId === 'loop-body' ? 'child' : 'root', rootRunId: 'root', operationId: nodeId,
      attemptId: 'attempt', fencingToken: '1', expectedRevision: '0', leaseUntil: new Date(Date.now() + 10000).toISOString(), input: { method: 'GET' } };
    const checked = [], reports = [];
    let executions = 0;
    const store = {
      async owns(identity, claimed) { checked.push('scope'); assert.deepEqual(identity, scope); assert.equal(claimed.rootRunId, 'root'); return true; },
      async credential(identity, claimed) { checked.push('credential'); assert.deepEqual(identity, scope); assert.equal(claimed.rootRunId, 'root'); return 'synthetic-credential'; },
    };
    const options = { scope, task, store, config: {}, log() {},
      engine: async (_scope, operation, report) => { if (operation === 'complete' || operation === 'fail') reports.push({ operation, report }); return { accepted: true }; },
      run: async input => {
        executions++;
        assert.deepEqual(input.tenant, { ...scope, executionToken: 'synthetic-credential' });
        assert.equal(input.context.nodeId, nodeId);
        assert.equal(input.context.rootRunId, 'root');
        assert.equal(input.context.runId, task.runId);
        return { result: 42 };
      },
    };
    await executeNativeTask(options);
    assert.deepEqual(checked, ['scope', 'credential']);
    assert.equal(executions, 1);
    assert.equal(reports[0].operation, 'complete');
    store.owns = async () => false;
    await executeNativeTask({ ...options, metadataWaitMs: 0 });
    assert.equal(executions, 1);
    assert.equal(reports.at(-1).operation, 'fail');
    assert.equal(reports.at(-1).report.error.code, 'RUN_SCOPE_MISMATCH');
  });
}
