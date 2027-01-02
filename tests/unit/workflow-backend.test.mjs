import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowBackend, workflowBackendFromEnv } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';

const databaseUrl = process.env.DATABASE_URL ?? process.env.HTTP_IDEMPOTENCY_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;

test('WorkflowBackend switch off preserves legacy operation arguments by identity', async () => {
  const backend = createWorkflowBackend({ nativeAlpha: false, native: { execute() { assert.fail('native must remain disabled'); } }, cohort: () => true });
  const operations = ['start_execution', 'get_execution', 'list_executions', 'cancel_execution', 'terminate_execution', 'retry_execution', 'send_signal', 'create_definition', 'list_definitions', 'get_definition', 'update_definition', 'delete_definition', 'validate', 'publish_version', 'list_versions', 'get_version', 'webhook_trigger', 'list_schedules', 'get_schedule', 'pause_schedule', 'resume_schedule', 'trigger_schedule'];
  for (const operation of operations) {
    const params = { operation, identity, flowId, ...(operation === 'list_executions' ? {} : { version: 7 }), input: { original: true }, executionId: 'original', query: 'original', payload: { original: true } };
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
  assert.deepEqual(args.args[0].definition, (await h.store.getVersion({ ...identity, flowId, version: 1, includeDefinition: true })).definition);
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

test('WorkflowBackend native routing records survive adapter recreation', { skip: !databaseUrl }, async t => {
  const { default: pg } = await import('pg');
  const { randomUUID } = await import('node:crypto');
  const { createNativeRunStore } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const schema = 'native_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const first = createNativeRunStore(pool);
  await first.ensureSchema();
  const row = { ...identity, flowId, runId, version: 1, input: { amount: 42 }, flowRef: 'published-order', parentExecutionId: 'parent-example', continuedFrom: 'source-example' };
  const executionId = 'tenant-a:workspace-a:order:native-example';
  await first.set(executionId, row);
  const restored = await createNativeRunStore(pool).get(executionId);
  assert.deepEqual(restored, { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, version: 1, runId, input: row.input, flowRef: row.flowRef, parentExecutionId: row.parentExecutionId, continuedFrom: row.continuedFrom });
  assert.deepEqual(await first.unfinished(), [{ executionId, tenantId: identity.tenantId, workspaceId: identity.workspaceId, runId, parentExecutionId: row.parentExecutionId }]);
  assert.equal(await first.get("' OR true --"), undefined);
  await first.finish(executionId, { ...row, workspaceId: 'foreign' });
  assert.equal((await pool.query('SELECT finished_at FROM flow_native_runs')).rows[0].finished_at, null);
  await first.finish(executionId, row);
  const finished = (await pool.query('SELECT finished_at FROM flow_native_runs')).rows[0].finished_at;
  assert.ok(finished instanceof Date);
  assert.deepEqual(await first.get(executionId), { ...restored, finishedAt: finished });
  assert.deepEqual(await first.unfinished(), []);
  await first.finish(executionId, row);
  await first.ensureSchema();
  assert.deepEqual((await pool.query('SELECT finished_at FROM flow_native_runs')).rows[0].finished_at, finished);
});

test('WorkflowBackend locator ignores syntax and keeps native reads pinned with the switch off', async () => {
  const { createBackendLocator } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const locator = createBackendLocator();
  await locator.record(identity, 'tenant-a:workspace-a:order:native-recorded', { backend: 'temporal', flowId, result: {} });
  await locator.record(identity, 'ordinary', { backend: 'native', flowId, result: {} });
  let temporalCalls = 0;
  const backend = createWorkflowBackend({ locator, native: { get() { throw Object.assign(new Error('down'), { statusCode: 503 }); } } });
  const dispatch = () => { temporalCalls++; return 'temporal'; };
  for (const executionId of ['tenant-a:workspace-a:order:native-recorded', 'tenant-a:workspace-a:order:native-unrecorded']) {
    assert.equal(await backend.get({ operation: 'get_execution', identity, executionId }, dispatch), 'temporal');
  }
  await assert.rejects(backend.get({ operation: 'get_execution', identity, executionId: 'ordinary' }, dispatch), { code: 'WORKFLOW_BACKEND_UNAVAILABLE', statusCode: 503 });
  assert.equal(temporalCalls, 2);
  assert.equal((await locator.list({ ...identity, tenantId: 'other' }, flowId)).length, 0);
  assert.equal((await locator.list({ ...identity, workspaceId: 'other' }, flowId)).length, 0);
  await assert.rejects(locator.record(identity, 'ordinary', { backend: 'temporal' }));
});

test('WorkflowBackend PostgreSQL rolls back the start receipt when locator insertion fails', { skip: !databaseUrl }, async t => {
  const { default: pg } = await import('pg');
  const { randomUUID } = await import('node:crypto');
  const { createBackendLocator } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const schema = 'locator_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query('DELETE FROM public.http_idempotency_records WHERE principal_id=$1', [schema]).catch(() => {});
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const locator = createBackendLocator(pool);
  await locator.ensureSchema();
  await assert.rejects(locator.record(identity, 'failed', { backend: 'invalid', flowId, result: {} }));
  assert.equal((await pool.query('SELECT * FROM flow_start_receipts')).rowCount, 0);
  const { httpIdempotencyContext, reserveHttpRequest } = await import('../../packages/internal-contracts/src/http-idempotency.mjs');
  const { readFileSync } = await import('node:fs');
  await pool.query(readFileSync(new URL('../../packages/provisioning-orchestrator/src/migrations/124-http-idempotency.sql', import.meta.url), 'utf8'));
  const args = { pool, identity, principalId: schema, key: 'crash-test-key', method: 'POST', url: '/v1/flows/executions', rawBody: Buffer.from('{}') };
  const crashed = await reserveHttpRequest(args);
  await assert.rejects(httpIdempotencyContext.run({ async complete(...values) {
    await crashed.complete(...values);
    throw new Error('Simulated crash before acknowledgement');
  } }, () => locator.record(identity, 'crashed', { backend: 'native', flowId, result: { runId } })));
  assert.equal((await pool.query('SELECT state FROM public.http_idempotency_records WHERE principal_id=$1', [schema])).rows[0].state, 'in_progress');
  assert.equal((await pool.query('SELECT * FROM flow_start_receipts')).rowCount, 0);
  assert.equal(await locator.get(identity, 'crashed'), undefined);
  const successful = await reserveHttpRequest({ ...args, key: 'successful-test-key' });
  await httpIdempotencyContext.run(successful, () => locator.record(identity, 'committed', { backend: 'native', flowId, result: { runId } }));
  assert.deepEqual((await reserveHttpRequest({ ...args, key: 'successful-test-key' })).response.body, { runId });
  await assert.rejects(pool.query("UPDATE flow_backend_locators SET backend='temporal'"), /immutable/);
  assert.equal((await pool.query('SELECT * FROM flow_start_receipts')).rowCount, 1);
  assert.equal((await createBackendLocator(pool).get(identity, 'committed')).backend, 'native');
  assert.equal((await locator.list({ ...identity, workspaceId: 'other' }, flowId)).length, 0);
});

test('WorkflowBackend explicit native lists apply tenant and workspace scope independently of the cohort', async () => {
  const { createBackendLocator } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const locator = createBackendLocator();
  for (const [scope, executionId] of [[identity, 'own'], [{ ...identity, tenantId: 'other' }, 'foreign-tenant'], [{ ...identity, workspaceId: 'other' }, 'foreign-workspace']]) {
    await locator.record(scope, executionId, { backend: 'native', flowId, result: {} });
  }
  const calls = [];
  const backend = createWorkflowBackend({ locator, native: { list(params, rows) { calls.push(...rows.map(row => row.executionId)); return { items: rows.map(row => row.executionId) }; } } });
  const params = { operation: 'list_executions', identity, flowId };
  assert.equal(await backend.execute(params, () => 'temporal-list'), 'temporal-list');
  assert.deepEqual(await backend.execute({ ...params, backend: 'native' }, () => assert.fail('Temporal must not be called')), { items: ['own'] });
  assert.deepEqual(calls, ['own']);
});

test('WorkflowBackend environment enables direct admission only for alpha with an absent or empty Temporal address', async t => {
  const fs = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const { generateKeyPairSync, randomUUID } = await import('node:crypto');
  const privateKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const read = fs.default.readFileSync;
  const mockedRead = t.mock.method(fs.default, 'readFileSync', (path, ...args) => path === 'unit-native-signing-key' ? privateKey : read(path, ...args));
  syncBuiltinESMExports();
  t.after(() => { mockedRead.mock.restore(); syncBuiltinESMExports(); });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url.pathname);
    if (url.pathname === '/runs' && options.method === 'GET') return { status: 200, json: async () => ({ runs: [] }) };
    if (options.method === 'GET') return { status: 200, json: async () => ({ runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {} }) };
    return { status: 201, json: async () => url.pathname === '/definitions'
      ? { compiledPlanHash: `sha256:${'a'.repeat(64)}` } : { runId, acceptance: 'accepted' } };
  });
  for (const [alpha, address, expected] of [['true', undefined, 'native'], ['true', '', 'native'], ['true', 'temporal:7233', 'temporal'], ['false', undefined, 'temporal']]) {
    const backend = workflowBackendFromEnv({ FLOWS_NATIVE_ALPHA: alpha, TEMPORAL_ADDRESS: address,
      FLOWS_NATIVE_URL: 'http://127.0.0.1:1', FLOWS_NATIVE_ISSUER: 'facade', FLOWS_NATIVE_AUDIENCE: 'engine',
      FLOWS_NATIVE_CALLER: 'falcone', FLOWS_NATIVE_KEY_ID: 'alpha', FLOWS_NATIVE_PRIVATE_KEY_FILE: 'unit-native-signing-key' });
    const start = calls.length;
    await backend.start({ operation: 'start_execution', identity, flowId }, () => ({ executionId: randomUUID() }), {
      prepareNativeStart: async () => ({ version: 1, workflowId: randomUUID(), definition: { apiVersion: 'v1.0', nodes: [
        { id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'function', params: {} } },
      ] } }), acceptNativeStart: async () => {},
    });
    assert.deepEqual(calls.slice(start), expected === 'native' ? ['/definitions', '/runs'] : []);
    const listed = await backend.execute({ operation: 'list_executions', identity, flowId }, () => 'temporal-list');
    if (address) assert.equal(listed, 'temporal-list');
    else assert.equal(listed.items.length, 0);
  }
});

test('WorkflowBackend monitoring of a recorded native run without its adapter returns unavailable', async () => {
  const { createBackendLocator } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const locator = createBackendLocator();
  await locator.record(identity, 'native-run', { backend: 'native', flowId, result: {} });
  const backend = createWorkflowBackend({ locator });
  await assert.rejects(backend.nativeMonitoring({ identity, flowId, executionId: 'native-run' }), { statusCode: 503, code: 'WORKFLOW_BACKEND_UNAVAILABLE' });
});

test('native backend records finished routing metadata only after an authoritative terminal response', async () => {
  const { createNativeWorkflowBackend } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const { generateKeyPairSync } = await import('node:crypto');
  const row = { ...identity, flowId, runId, version: 1 }, finished = [];
  let terminal = false;
  const native = createNativeWorkflowBackend({ baseUrl: 'http://127.0.0.1:1', issuer: 'facade', audience: 'engine',
    caller: 'falcone', keyId: 'key', privateKey: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    runStore: { get: async () => row, finish: async (...args) => finished.push(args) },
    fetchImpl: async url => ({ status: 200, json: async () => url.pathname.endsWith('/nodes') ? { runId, nodes: [] }
      : url.pathname.endsWith('/events') ? { events: [], nextAfter: 0, terminal } : ({ runId, acceptance: 'accepted',
      executionStatus: terminal ? 'terminal' : 'running', terminalOutcome: terminal ? 'succeeded' : 'none', ...(terminal ? { output: {} } : {}) }) }),
  });
  const params = { operation: 'get_execution', identity, flowId, executionId: 'execution' };
  assert.equal((await native.execute(params)).status, 'Running'); assert.deepEqual(finished, []);
  terminal = true;
  assert.equal((await native.execute(params)).status, 'Completed');
  assert.deepEqual(finished, [['execution', row]]);
});

test('native reconciliation finishes unread terminal runs and isolates unavailable runs', async () => {
  const { createNativeWorkflowBackend } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const { generateKeyPairSync } = await import('node:crypto');
  const rows = ['unavailable', runId].map((id, i) => ({ ...identity, runId: id, executionId: `execution-${i}` }));
  const finished = [];
  const native = createNativeWorkflowBackend({ baseUrl: 'http://127.0.0.1:1', issuer: 'facade', audience: 'engine',
    caller: 'falcone', keyId: 'key', privateKey: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    runStore: { unfinished: async () => rows, finish: async (...args) => finished.push(args) },
    fetchImpl: async url => {
      if (url.pathname.endsWith('unavailable')) throw Error('unavailable');
      return { status: 200, json: async () => ({ runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {} }) };
    },
  });
  await native.reconcile();
  assert.deepEqual(finished, [['execution-1', rows[1]]]);
});

test('native terminal status reads tolerate a failed routing metadata update', async () => {
  const { createNativeWorkflowBackend } = await import('../../apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const { generateKeyPairSync } = await import('node:crypto');
  const native = createNativeWorkflowBackend({ baseUrl: 'http://127.0.0.1:1', issuer: 'facade', audience: 'engine',
    caller: 'falcone', keyId: 'key', privateKey: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    runStore: { get: async () => ({ ...identity, flowId, runId, version: 1 }), finish: async () => { throw Error('database unavailable'); } },
    fetchImpl: async url => ({ status: 200, json: async () => url.pathname.endsWith('/nodes') ? { runId, nodes: [] }
      : url.pathname.endsWith('/events') ? { events: [], nextAfter: 0, terminal: true }
        : ({ runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {} }) }),
  });
  assert.equal((await native.get({ operation: 'get_execution', identity, flowId, executionId: 'execution' })).status, 'Completed');
});

test('Temporal history translates typed filters to scoped visibility terms', async () => {
  const backend = createWorkflowBackend({ nativeAlpha: false });
  const params = { operation: 'list_executions', identity, flowId, version: '2', startedBy: 'schedule', startedAfter: '2026-01-01T00:00:00Z', startedBefore: '2026-02-01T00:00:00Z' };
  await backend.execute(params, received => {
    assert.equal(received.query, "flowVersion = '2' AND triggerType = 'cron' AND StartTime >= '2026-01-01T00:00:00Z' AND StartTime <= '2026-02-01T00:00:00Z'");
    assert.equal(received.identity, identity);
  });
});

test('WorkflowBackend active execution checks follow native history pages independently of cohort admission', async () => {
  const calls = [];
  let active = true;
  const backend = createWorkflowBackend({ nativeAlpha: false, cohort: () => false, native: {
    async list(params) {
      calls.push(params);
      if (!params.page.after) return { items: [], nextPageToken: 'next-page' };
      return { items: active ? [{ status: 'Running' }] : [] };
    },
  } });
  assert.equal(await backend.hasActiveExecutions({ identity, flowId }), true);
  assert.deepEqual(calls.map(params => params.page.after), [undefined, 'next-page']);
  assert.ok(calls.every(params => params.identity === identity && params.flowId === flowId && params.status === 'Running'));
  active = false;
  assert.equal(await backend.hasActiveExecutions({ identity, flowId }), false);
});

test('WorkflowBackend active execution checks propagate native outages', async () => {
  const backend = createWorkflowBackend({ native: { async list() { throw new Error('engine unavailable'); } } });
  await assert.rejects(backend.hasActiveExecutions({ identity, flowId }), /engine unavailable/);
});
