import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowBackend, workflowBackendFromEnv } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';

test('WorkflowBackend switch off preserves every operation and argument by identity', async () => {
  const backend = createWorkflowBackend({ nativeAlpha: false, native: { execute() { assert.fail('native must remain disabled'); } }, cohort: () => true });
  const operations = ['start_execution', 'get_execution', 'list_executions', 'cancel_execution', 'terminate_execution', 'retry_execution', 'send_signal', 'create_definition', 'list_definitions', 'get_definition', 'update_definition', 'delete_definition', 'validate', 'publish_version', 'list_versions', 'get_version', 'webhook_trigger', 'list_schedules', 'get_schedule', 'pause_schedule', 'resume_schedule', 'trigger_schedule'];
  for (const operation of operations) {
    const params = { operation, identity, flowId, version: 7, input: { original: true }, executionId: 'original', query: 'original', payload: { original: true } };
    const result = {};
    assert.equal(await backend.execute(params, received => { assert.equal(received, params); return result; }), result);
  }
  assert.doesNotThrow(() => workflowBackendFromEnv({ FLOWS_NATIVE_ALPHA: 'false' }));
});

test('WorkflowBackend public server switch off calls the Temporal gateway with legacy arguments', async t => {
  const calls = [];
  const handle = {
    firstExecutionRunId: runId,
    async describe() { calls.push(['describe']); return { status: { name: 'RUNNING' }, searchAttributes: { flowVersion: ['1'] } }; },
    async fetchHistory() { calls.push(['fetchHistory']); return { events: [{ eventId: '42', activityTaskScheduledEventAttributes: { activityId: 'task#2' } }] }; },
    async cancel() { calls.push(['cancel']); },
  };
  const temporalClient = { workflow: {
    async start(...args) { calls.push(['start', ...args]); return handle; },
    getHandle(...args) { calls.push(['getHandle', ...args]); return handle; },
    async *list(...args) { calls.push(['list', ...args]); },
  } };
  const h = await harness(t, { nativeAlpha: false, temporalClient });
  const started = await h.request('POST', '', { input: { amount: 42 } });
  assert.equal(started.status, 201);
  assert.equal(h.calls.length, 0);
  const start = calls.find(c => c[0] === 'start');
  assert.equal(start[1], 'DslInterpreterWorkflow');
  const args = start[2];
  assert.equal(args.workflowId, started.body.workflowId);
  assert.equal(args.taskQueue, 'flows-main');
  assert.deepEqual(args.searchAttributes, { tenantId: ['tenant-a'], workspaceId: ['workspace-a'], flowId: ['order'], flowVersion: ['1'], triggerType: ['manual'] });
  assert.deepEqual(args.args[0].state, { amount: 42 });
  assert.deepEqual(args.args[0].definition, { apiVersion: 'v1.0' });
  assert.equal(args.args[0].tenant.tenantId, identity.tenantId);
  assert.equal(args.args[0].tenant.workspaceId, identity.workspaceId);
  assert.ok(args.args[0].tenant.executionTokenRef);
  assert.ok(args.memo.falconeCredentialAttempt);
  const suffix = '/' + encodeURIComponent(started.body.executionId);
  const read = await h.request('GET', suffix);
  assert.equal(read.status, 200);
  assert.equal(read.body.status, 'Running');
  assert.deepEqual(read.body.events, [{ nodeId: 'task', eventId: '42', type: 'ActivityScheduled' }]);
  assert.deepEqual(calls.find(c => c[0] === 'getHandle'), ['getHandle', started.body.workflowId]);
  assert.equal((await h.request('GET')).status, 200);
  assert.equal((await h.request('POST', suffix + '/cancellations')).status, 202);
  assert.equal((await h.request('POST', suffix + '/retries')).status, 201);
  assert.equal(h.calls.length, 0);
});

test('WorkflowBackend native cohort does not redirect an existing Temporal execution', async () => {
  const backend = createWorkflowBackend({ nativeAlpha: true, native: { isNative: () => false, execute() { assert.fail('legacy get must use Temporal'); } }, cohort: () => true });
  const params = { operation: 'get_execution', identity, flowId, executionId: 'tenant-a:workspace-a:order:legacy' };
  assert.equal(await backend.execute(params, received => received), params);
});

test('WorkflowBackend native routing records survive adapter recreation', { skip: !process.env.DATABASE_URL }, async t => {
  const { default: pg } = await import('pg');
  const { randomUUID } = await import('node:crypto');
  const { createNativeRunStore } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const schema = 'native_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const first = createNativeRunStore(pool);
  await first.ensureSchema();
  const row = { ...identity, flowId, runId, version: 1 };
  const executionId = 'tenant-a:workspace-a:order:native-example';
  await first.set(executionId, row);
  const restored = await createNativeRunStore(pool).get(executionId);
  assert.deepEqual(restored, { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, version: 1, runId });
  assert.equal(await first.get("' OR true --"), undefined);
});
