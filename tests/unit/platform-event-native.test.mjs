import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { createFlowStore, createFlowExecutor } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createNativeWorkflowBackend, createWorkflowBackend, createNativeRunStore, createBackendLocator } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { createTriggerStore, createFlowTriggerRegistry, createNativeScheduleGateway, createNativeScheduleRunner } from '../../apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs';
import { translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';
import { FLOW_CHAIN_HEADER, validateEventTrigger, createEventDeliveryHandler, createEventDeliveryStore } from '../../apps/control-plane-executor/src/runtime/flow-event-delivery.mjs';

const databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const trigger = (topic = 'beta-events', filter) => ({ kind: 'platform-event', topic, ...(filter ? { filter } : {}) });
const definition = triggers => ({ apiVersion: 'v1.0', name: 'Events', nodes: [{ id: 'wait', type: 'wait', duration: 'PT1M' }], triggers });

// Real PostgreSQL, two executor instances, and the repository's injectable Kafka consumer boundary.
// This broker double exposes redelivery and lost acknowledgements without a broker installation.
async function fixture(t, { brokerUnavailable = false } = {}) {
  const schema = `events_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools = [0, 1].map(() => new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schema},public` }));
  const identity = { tenantId: schema, workspaceId: 'Beta', actorId: 'operator', roles: ['workspace_admin'] };
  let clock = Date.now() + 10000, failSend = false, loseResponse = false, failAccept = false, failQuota = false, failOffsets = false, failStatus = false, watermark = 0;
  const acceptedDefinitions = new Map();
  const runs = new Map(), audits = [], commits = [], timers = [], registries = [], executors = [], stores = [], backends = [], handlers = [], definitionRequests = [];
  const keys = generateKeyPairSync('ed25519');
  t.after(async () => {
    await Promise.all(registries.map(registry => registry.close()));
    await Promise.all(pools.map(pool => pool.end()));
    await admin.query('DELETE FROM public.flow_execution_credentials WHERE tenant_id=$1', [schema]);
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  for (const [index, pool] of pools.entries()) {
    const store = createFlowStore({ pool }); await store.ensureSchema(); stores.push(store);
    const runStore = createNativeRunStore(pool), locator = createBackendLocator(pool);
    await runStore.ensureSchema(); await locator.ensureSchema();
    const native = createNativeWorkflowBackend({ baseUrl: 'https://engine.invalid', issuer: 'falcone', audience: 'workflow', caller: 'falcone', keyId: 'test',
      privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), runStore, now: () => clock,
      fetchImpl: async (url, request) => {
        const body = request.body ? JSON.parse(request.body) : null, path = new URL(url).pathname;
        const response = (data, status = 200) => new Response(JSON.stringify(data), { status });
        if (request.method === 'GET' && path.startsWith('/runs/')) { if (failStatus) throw new Error('Status unavailable'); const row = [...runs.values()].find(row => row.runId === path.split('/')[2]); return response({ runId: row.runId, startedAt: row.startedAt }); }
        if (request.method === 'GET') return response({ runs: [] });
        if (path === '/definitions') {
          definitionRequests.push(body);
          acceptedDefinitions.set(`${body.flowRef}:${body.definitionVersion}`, body.definition);
          return response({ flowRef: body.flowRef ?? body.flowId, compiledPlanHash: `sha256:${'a'.repeat(64)}` });
        }
        if (path.endsWith('/rerun')) return response({ runId: randomUUID(), acceptance: 'accepted', rerunOf: path.split('/')[2] }, 201);
        assert.equal(path, '/runs');
        const inputs = acceptedDefinitions.get(`${body.flowRef}:${body.definitionVersion}`)?.graph?.inputs ?? {};
        for (const name of Object.keys(body.input ?? {})) {
          if (!Object.hasOwn(inputs, name)) return response({ reason: 'invalid_input', field: name }, 422);
        }
        for (const [name, spec] of Object.entries(inputs)) {
          if (spec.required && !Object.hasOwn(spec, 'default') && !Object.hasOwn(body.input ?? {}, name)) return response({ reason: 'invalid_input', field: name }, 422);
        }
        if (failSend) throw new Error('Temporary engine outage');
        let row = runs.get(body.idempotencyKey);
        if (!row) {
          if (clock >= Date.parse(body.startBefore)) return response({ reason: 'start_expired' }, 422);
          row = { body: structuredClone(body), runId: randomUUID(), startedAt: new Date(clock).toISOString() }; runs.set(body.idempotencyKey, row);
        } else assert.deepEqual(body, row.body, 'Retries preserve the complete native start request');
        if (loseResponse) throw new Error('Accepted response lost');
        return response({ runId: row.runId, acceptance: 'accepted' }, 201);
      },
    });
    const backend = createWorkflowBackend({ nativeAlpha: true, temporalAvailable: false, native, locator, cohort: () => false }); backends.push(backend);
    const executor = createFlowExecutor({ store, now: () => clock, logger: { error() {} }, auditSink: event => audits.push(event),
      quotaGate: { async enforce() { if (failQuota) throw Object.assign(new Error('Quota unavailable'), { statusCode: 503, code: 'QUOTA_EXCEEDED' }); } },
    }); executors.push(executor);
    const eventStore = createTriggerStore({ pool });
    const gateway = createNativeScheduleGateway({ pool, runner: createNativeScheduleRunner({ pool }), now: () => clock });
    const registry = createFlowTriggerRegistry({ store: eventStore, nativeScheduleGateway: gateway, getTopicOffsets: async () => { if (failOffsets) throw new Error('Broker offsets unavailable'); return { 0: String(watermark) }; }, now: () => clock, logger: { error() {}, info() {} },
      timers: { setTimeout(callback, delay) { const timer = { callback, delay }; timers.push(timer); return timer; }, clearTimeout(timer) { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); } },
      kafkaConsumerFactory: async () => { if (brokerUnavailable) throw new Error('Broker unavailable'); return ({ async subscribe() {}, async run(options) { handlers[index] = options.eachMessage; }, async stop() {}, async disconnect() {},
        async commitOffsets([position]) { commits.push({ index, ...position }); }, seek() {} }); },
      prepareEventStart: args => executor.prepareEventStart(args, backend),
      sendEventStart: args => backend.sendEventStart(args, params => executor.startTriggeredExecution(params)),
      acceptEventStart: async (prepared, receipt) => { if (failAccept) throw new Error('Receipt write unavailable'); await executor.acceptEventStart(prepared, receipt, backend); },
    });
    executor.setTriggerRegistry(registry); registries.push(registry);
  }
  await pools[0].query('CREATE TABLE workspace_topics (id text, tenant_id text, workspace_id text, topic_name text, physical_topic_name text)');
  await pools[0].query('INSERT INTO workspace_topics VALUES ($1,$2,$3,$4,$5)', ['beta', identity.tenantId, 'Beta', 'beta-events', 'evt.Beta.beta-events']);
  await pools[0].query('INSERT INTO workspace_topics VALUES ($1,$2,$3,$4,$5)', ['foreign', 'other-tenant', 'Alpha', 'foreign-topic', 'evt.Alpha.foreign-topic']);
  async function publish(flowId = 'flow', triggers = [trigger()], nodes) {
    const publishedDefinition = { ...definition(triggers), ...(nodes ? { nodes } : {}) };
    if (!await stores[0].getDefinition({ ...identity, flowId })) await stores[0].createDefinition({ ...identity, flowId, name: flowId, definition: publishedDefinition });
    else await stores[0].updateDefinition({ ...identity, flowId, changes: { definition: publishedDefinition } });
    const result = await executors[0].executeFlows({ operation: 'publish_version', identity, flowId }, { workflowBackend: backends[0] });
    if (!brokerUnavailable) await Promise.all(registries.map(registry => registry.refreshConsumerSubscriptions()));
    return result;
  }
  async function deliver(offset = '0', value = { order: 1 }, headers = {}, index = 0, timestamp = clock, topic = 'evt.Beta.beta-events', key = Buffer.from('order-1')) {
    await handlers[index]({ topic, partition: 0, message: { offset, value: Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)), key, timestamp: String(timestamp), headers }, pause: () => () => {} });
  }
  const outcomes = async () => (await pools[0].query('SELECT * FROM flow_event_deliveries ORDER BY delivery_key')).rows;
  return { pools, stores, registries, executors, backends, identity, publish, deliver, runs, audits, commits, timers, outcomes, definitionRequests,
    failStatus(value) { failStatus = value; },
    failOffsets(value) { failOffsets = value; },
    watermark(value) { watermark = value; },
    advance(ms) { clock += ms; }, now: () => clock,
    failSend(value) { failSend = value; }, loseResponse(value) { loseResponse = value; }, failAccept(value) { failAccept = value; }, failQuota(value) { failQuota = value; } };
}

test('broker outage does not block manual, cron or webhook publication with another tenant event registration', { skip: !databaseUrl }, async t => {
  const previousKey = process.env.FLOW_TRIGGER_SECRET_KEY;
  process.env.FLOW_TRIGGER_SECRET_KEY = randomBytes(32).toString('base64');
  t.after(() => { if (previousKey === undefined) delete process.env.FLOW_TRIGGER_SECRET_KEY; else process.env.FLOW_TRIGGER_SECRET_KEY = previousKey; });
  const f = await fixture(t, { brokerUnavailable: true });
  await f.pools[0].query(`INSERT INTO flow_trigger_registrations (tenant_id, workspace_id, flow_id, trigger_id, trigger_type, topic_ref, version)
    VALUES ('other-tenant', 'Alpha', 'other-flow', 'event', 'platform_event', 'evt.Alpha.foreign-topic', 1)`);
  for (const [flowId, triggers] of [['manual', []], ['cron', [{ kind: 'cron', schedule: '* * * * *' }]], ['webhook', [{ kind: 'webhook', path: 'receive' }]]]) {
    const result = await f.publish(flowId, triggers);
    assert.equal(result.version, 1);
    if (flowId === 'webhook') assert.ok(result.triggers.publicWebhooks[0].secret);
  }
  assert.equal((await f.pools[0].query('SELECT * FROM flow_versions')).rowCount, 3);
  await assert.rejects(f.registries[0].refreshConsumerSubscriptions(), /Broker unavailable/);
});

test('event publication rejects foreign, internal and physical topics and filters beyond five fields', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  for (const topic of ['foreign-topic', '__internal', 'evt.Alpha.foreign-topic', 'pg-changes']) await assert.rejects(f.publish(`invalid-${topic}`, [trigger(topic)]), error => ['INVALID_EVENT_TOPIC', 'FLOW_DEFINITION_INVALID'].includes(error.code));
  assert.throws(() => validateEventTrigger(trigger('beta-events', { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 })), { code: 'INVALID_EVENT_FILTER' });
  assert.equal(validateEventTrigger(trigger('beta-events', { nested: { value: 1 } })), 'beta-events');
  assert.equal((await f.pools[0].query('SELECT * FROM flow_versions')).rowCount, 0);
});

test('two native consumers start Beta exactly once with the event envelope, quota, audit and credential', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await Promise.all([f.deliver('1', { order: 42 }, { origin: Buffer.from('test') }, 0), f.deliver('1', { order: 42 }, { origin: Buffer.from('test') }, 1)]);
  assert.equal(f.runs.size, 1);
  const run = [...f.runs.values()][0];
  assert.deepEqual(run.body.input, { event: { topic: 'evt.Beta.beta-events', key: 'order-1', headers: { origin: 'test' }, value: { order: 42 }, timestamp: String(f.now()) } });
  assert.equal(f.audits.filter(event => event.triggerType === 'platform_event').length, 1);
  assert.equal((await f.pools[0].query('SELECT * FROM public.flow_execution_credentials WHERE tenant_id=$1 AND run_id=$2', [f.identity.tenantId, run.runId])).rowCount, 1);
  assert.equal((await f.outcomes())[0].state.result, 'started');
});

test('publication boundary, exact filters, text and 256 KiB refusal are durable', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); f.watermark(2); await f.publish('filtered', [trigger('beta-events', { kind: 'placed', count: 1 })]);
  await f.deliver('1', { kind: 'placed', count: 1 }, {}, 0, f.now() + 60000);
  await f.deliver('2', { kind: 'placed', count: '1' });
  await f.deliver('3', { kind: 'placed', count: 1 });
  await f.publish('plain');
  await f.deliver('4', Buffer.from('plain text'));
  await f.deliver('5', Buffer.alloc(256 * 1024 + 1));
  assert.equal(f.runs.size, 2);
  assert.equal([...f.runs.values()].at(-1).body.input.event.value, 'plain text');
  assert.ok((await f.outcomes()).some(row => row.state.result === 'EVENT_TOO_LARGE'));
  await f.publish('plain', []);
  assert.equal((await f.pools[0].query("SELECT * FROM flow_trigger_registrations WHERE flow_id='plain'")).rowCount, 0);
});

test('unstorable event text is permanently refused before preparation and releases the partition', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  const requestsBefore = f.definitionRequests.length;
  const invalid = [
    { value: Buffer.from([65, 0, 66]) },
    { value: { a: 'x\u0000y' } },
    { value: { a: '\ud800' } },
    { value: { nested: [{ '\udfff': 'value' }] } },
    { value: { nested: { 'x\u0000y': true } } },
    { key: Buffer.from([65, 0, 66]) },
    { key: '\ud800' },
    { headers: { 'x\u0000y': Buffer.from('value') } },
    { headers: { '\udfff': Buffer.from('value') } },
    { headers: { name: Buffer.from([65, 0, 66]) } },
    { headers: { name: ['valid', '\ud800'] } },
  ];
  for (const [index, item] of invalid.entries()) {
    const offset = String(index);
    for (const pod of [0, 1]) await f.deliver(offset, item.value ?? {}, item.headers ?? {}, pod, f.now(), 'evt.Beta.beta-events', item.key);
    assert.equal(f.commits.at(-1).offset, String(index + 1));
  }
  assert.equal(f.runs.size, 0);
  assert.equal(f.definitionRequests.length, requestsBefore);
  assert.equal((await f.pools[0].query('SELECT * FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId])).rowCount, 0);
  const rows = await f.outcomes();
  assert.equal(rows.length, invalid.length);
  for (const { state } of rows) {
    assert.equal(state.result, 'INVALID_EVENT_INPUT');
    assert.equal(state.attempts, 0);
    assert.equal(state.prepared, undefined);
    assert.equal(state.retryAt, undefined);
    assert.equal(typeof state.acknowledgedAt, 'number');
  }
  await f.deliver(String(invalid.length), { text: 'Valid supplementary Unicode: 😀' });
  assert.equal(f.runs.size, 1);
  assert.equal([...f.runs.values()][0].body.input.event.value.text, 'Valid supplementary Unicode: 😀');
});

test('accepted response loss and receipt persistence recover across pods with one immutable request', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); f.loseResponse(true);
  await f.deliver('1'); assert.equal(f.runs.size, 1);
  await f.registries[0].close();
  assert.equal(f.commits.at(-1).offset, '1', 'unsettled start holds its Kafka offset');
  f.loseResponse(false); f.advance(1000); f.failAccept(true);
  await f.deliver('1', { order: 1 }, {}, 1);
  f.failAccept(false); f.advance(2000); await f.deliver('1', { order: 1 }, {}, 1);
  assert.equal(f.runs.size, 1);
  assert.equal((await f.outcomes())[0].state.result, 'started');
  assert.equal(f.commits.at(-1).offset, '2');
});

test('transient admission and engine failures retry to ten minutes while another workspace starts', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); f.failQuota(true);
  await f.deliver('1'); assert.equal(f.runs.size, 0); f.failQuota(false);
  f.advance(1000); f.failSend(true); await f.deliver('1', { order: 1 }, {}, 1);
  f.failSend(false); await f.deliver('2'); assert.equal(f.runs.size, 1);
  f.failSend(true); f.advance(599000); await f.deliver('1');
  assert.ok((await f.outcomes()).some(row => row.state.result === 'missed'));
});

test('self-publishing chain starts five times and then records FLOW_CHAIN_LIMIT', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  for (let length = 0; length < 7; length++) await f.deliver(String(length), { chain: length }, { [FLOW_CHAIN_HEADER]: Buffer.from(String(length)) });
  assert.equal(f.runs.size, 5);
  const chains = (await f.pools[0].query('SELECT chain_length FROM flow_event_run_chains ORDER BY chain_length')).rows;
  assert.deepEqual(chains.map(row => row.chain_length), [1, 2, 3, 4, 5]);
  assert.equal((await f.outcomes()).filter(row => row.state.result === 'FLOW_CHAIN_LIMIT').length, 2);
});

test('the sixty-first start waits in Kafka and resumes in the next minute across pods', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  for (let n = 0; n < 61; n++) await f.deliver(String(n), { n }, {}, n % 2);
  assert.equal(f.runs.size, 60); assert.equal(f.commits.at(-1).offset, '60');
  f.watermark(61);
  await f.executors[0].executeFlows({ operation: 'resume_schedule', identity: f.identity, flowId: 'flow' }, { workflowBackend: f.backends[0] });
  f.advance(60001); await f.deliver('60', { n: 60 }, {}, 1);
  assert.equal(f.runs.size, 61); assert.equal(f.commits.at(-1).offset, '61');
});

test('schedule pause skips events and resume skips messages accumulated during the pause', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  const pause = await f.executors[0].executeFlows({ operation: 'pause_schedule', identity: f.identity, flowId: 'flow' }, { workflowBackend: f.backends[0] });
  assert.equal(pause.paused, true);
  await f.deliver('1'); assert.equal(f.runs.size, 0);
  f.watermark(3);
  const resumed = await f.executors[0].executeFlows({ operation: 'resume_schedule', identity: f.identity, flowId: 'flow' }, { workflowBackend: f.backends[0] });
  assert.equal(resumed.paused, false);
  await f.deliver('2', {}, {}, 1, f.now() + 60000);
  await f.deliver('3'); assert.equal(f.runs.size, 1);
});

test('independent workspace delivery is unaffected by a failing trigger', async () => {
  const store = createEventDeliveryStore(), starts = [];
  const deliver = createEventDeliveryHandler({ store, start: async args => { if (args.identity.workspaceId === 'A') throw new Error('outage'); starts.push(args); } });
  const message = { topic: 'test', partition: 0, message: { offset: '1', value: Buffer.from('{}') } };
  const reg = workspace => ({ tenant_id: 'tenant', workspace_id: workspace, flow_id: 'flow', trigger_id: 'trigger' });
  assert.equal(await deliver(reg('A'), message), 1000);
  assert.equal(await deliver(reg('B'), message), undefined);
  assert.equal(starts[0].identity.workspaceId, 'B');
});

test('event starts select native cohorts in mixed deployments and preserve Temporal trigger metadata', async () => {
  const nativeCalls = [], temporalCalls = [];
  const backend = createWorkflowBackend({ nativeAlpha: true, temporalAvailable: true,
    cohort: (_identity, flowId) => flowId === 'native' ? { version: 1 } : null,
    native: { async prepareStart(params) { nativeCalls.push(params); return { ...params, body: { input: params.input } }; }, async sendStart() { return { runId: 'native-run' }; } },
  });
  const args = { identity: { tenantId: 'tenant', workspaceId: 'workspace' }, version: 1, input: { event: {} }, triggerType: 'platform_event', workflowIdOverride: 'pe:stable' };
  const native = await backend.prepareEventStart({ ...args, flowId: 'native' }, {});
  assert.deepEqual(await backend.sendEventStart(native, () => { throw new Error('Temporal must not start a native cohort'); }), { runId: 'native-run' });
  const temporal = await backend.prepareEventStart({ ...args, flowId: 'temporal' }, {});
  await backend.sendEventStart(temporal, async params => { temporalCalls.push(params); return { runId: 'temporal-run' }; });
  assert.equal(nativeCalls.length, 1);
  assert.equal(temporalCalls[0].triggerType, 'platform_event');
  assert.equal(temporalCalls[0].workflowIdOverride, 'pe:stable');
});

test('a lost engine response is settled after pause without orphaning the accepted run', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); f.loseResponse(true);
  await f.deliver('1'); assert.equal(f.runs.size, 1);
  await f.executors[0].executeFlows({ operation: 'pause_schedule', identity: f.identity, flowId: 'flow' }, { workflowBackend: f.backends[0] });
  f.loseResponse(false); f.advance(1000);
  await f.deliver('1', { order: 1 }, {}, 1);
  const row = (await f.outcomes())[0];
  assert.equal(row.state.result, 'started');
  assert.equal(row.state.prepared, undefined);
  assert.equal(f.audits.filter(event => event.triggerType === 'platform_event').length, 1);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_event_run_chains')).rowCount, 1);
  const run = [...f.runs.values()][0];
  assert.equal((await f.pools[0].query('SELECT * FROM public.flow_execution_credentials WHERE tenant_id=$1 AND run_id=$2', [f.identity.tenantId, run.runId])).rowCount, 1);
  assert.equal(f.commits.at(-1).offset, '2');
});

test('delivery retention excludes backlog and pending or uncommitted rows and strips settled payloads', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); f.watermark(2000); await f.publish();
  for (let offset = 0; offset < 2000; offset++) await f.deliver(String(offset));
  assert.equal((await f.outcomes()).length, 0);
  await f.deliver('2000');
  const settled = (await f.outcomes())[0];
  assert.equal(settled.state.prepared, undefined);
  assert.equal(typeof settled.state.acknowledgedAt, 'number');
  f.failSend(true); await f.deliver('2001');
  // Simulate a settled result whose Kafka acknowledgement was lost.
  await f.pools[0].query("INSERT INTO flow_event_deliveries (delivery_key,trigger_scope,tenant_id,workspace_id,state) SELECT 'uncommitted',trigger_scope,tenant_id,workspace_id,'{\"result\":\"filtered\",\"prepared\":{\"input\":\"legacy payload\"}}'::jsonb FROM flow_event_deliveries LIMIT 1");
  await f.pools[0].query(`INSERT INTO flow_event_deliveries (delivery_key,trigger_scope,tenant_id,workspace_id,state)
    SELECT 'expired-' || n, r.trigger_scope, r.tenant_id, r.workspace_id,
      jsonb_build_object('result','filtered','acknowledgedAt',$1::bigint)
    FROM (SELECT * FROM flow_event_deliveries LIMIT 1) r CROSS JOIN generate_series(1,1001) n`, [f.now()]);
  f.advance(31 * 86400000);
  await f.registries[0].refreshConsumerSubscriptions();
  const rows = await f.outcomes();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.delivery_key === 'uncommitted').state.prepared, undefined, 'legacy settled payloads are scrubbed too');
  assert.ok(rows.some(row => row.state.prepared && !row.state.result));
});

test('deleted workspace topics are ignored by discovery and delivery', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.pools[0].query("DELETE FROM workspace_topics WHERE workspace_id='Beta'");
  await f.deliver('1'); assert.equal(f.runs.size, 0);
  const store = createTriggerStore({ pool: f.pools[0] });
  assert.deepEqual(await store.listEventTopics(), []);
  await f.registries[0].refreshConsumerSubscriptions();
});

test('resuming a running flow preserves retry and queued offsets across pods', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); f.failSend(true);
  await f.deliver('5');
  f.watermark(8);
  await f.executors[0].executeFlows({ operation: 'resume_schedule', identity: f.identity, flowId: 'flow' }, { workflowBackend: f.backends[0] });
  const row = (await f.registries[0].store.listEventRegistrations())[0];
  assert.deepEqual(row.start_offsets, { 0: '0' });
  assert.equal(row.resume_after, null);
  f.failSend(false); f.advance(1000);
  for (const offset of ['5', '6', '7']) await f.deliver(offset, { order: 1 }, {}, 1);
  assert.equal(f.runs.size, 3);
  assert.ok((await f.outcomes()).every(row => row.state.result === 'started'));
});

test('publication carries flow pause state from cron to events and from events to cron', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const cron = { kind: 'cron', schedule: '* * * * *' };
  for (const [flowId, original, replacement] of [['cron-first', [cron], [trigger()]], ['events-first', [trigger()], [cron]]]) {
    await f.publish(flowId, original);
    await f.executors[0].executeFlows({ operation: 'pause_schedule', identity: f.identity, flowId }, { workflowBackend: f.backends[0] });
    await f.publish(flowId, [cron, trigger()]);
    assert.equal((await f.pools[0].query('SELECT paused FROM flow_schedules WHERE flow_id=$1', [flowId])).rows[0].paused, true);
    assert.equal((await f.pools[0].query('SELECT paused FROM flow_trigger_registrations WHERE flow_id=$1', [flowId])).rows[0].paused, true);
    await f.publish(flowId, replacement);
    const described = await f.executors[0].executeFlows({ operation: 'get_schedule', identity: f.identity, flowId }, { workflowBackend: f.backends[0] });
    assert.equal(described.paused, true);
  }
  await f.deliver('1'); assert.equal(f.runs.size, 0);
});

test('recreated workspace topics reset publication offsets and have distinct delivery identities', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.deliver('0');
  await f.pools[0].query("UPDATE flow_trigger_registrations SET start_offsets='{\"0\":\"500\"}'");
  await f.pools[0].query("DELETE FROM workspace_topics WHERE id='beta'");
  await f.pools[0].query("INSERT INTO workspace_topics VALUES ('beta-new',$1,'Beta','beta-events','evt.Beta.beta-events')", [f.identity.tenantId]);
  assert.equal((await f.registries[0].store.findRegistrationsByTopic({ topicRef: 'evt.Beta.beta-events' })).length, 0);
  f.watermark(0); await f.publish();
  for (const offset of ['0', '1', '2']) await f.deliver(offset, { order: 1 }, {}, 1);
  assert.equal(f.runs.size, 4);
  const rows = await f.outcomes();
  assert.equal(rows.length, 4);
  assert.ok(rows.every(row => row.state.result === 'started'));
});


test('schema upgrades preserve legacy delivery keys and queued publication offsets', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.pools[0].query('UPDATE flow_trigger_registrations SET topic_identity=NULL,delivery_identity=NULL');
  f.failSend(true); await f.deliver('5');
  await f.registries[0].store.ensureSchema();
  f.watermark(8); await f.publish();
  const [row] = await f.registries[0].store.listEventRegistrations();
  assert.equal(row.topic_identity, 'beta');
  assert.equal(row.delivery_identity, null);
  assert.deepEqual(row.start_offsets, { 0: '0' });
  f.failSend(false); f.advance(1000);
  await f.deliver('5', { order: 1 }, {}, 1);
  assert.equal(f.runs.size, 1);
  assert.equal((await f.outcomes()).length, 1);
  assert.equal((await f.outcomes())[0].state.result, 'started');
});

test('literal function-only flows accept exactly one event start across pods', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const nodes = [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'hello', params: { literal: true } } }];
  assert.deepEqual(translateNativeDefinition({ flowId: 'function', version: 1, definition: { ...definition([trigger()]), nodes } }).definition.graph.nodes, nodes);
  await f.publish('function', [trigger()], nodes);
  await Promise.all([f.deliver('1'), f.deliver('1', { order: 1 }, {}, 1)]);
  assert.equal(f.runs.size, 1);
  assert.deepEqual([...f.runs.values()][0].body.input.event.value, { order: 1 });
  assert.equal((await f.outcomes())[0].state.result, 'started');
});

test('late PostgreSQL publication callbacks cannot replace newer triggers or resurrect deleted flows', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const legacyRegistry = createFlowTriggerRegistry({ store: createTriggerStore({ pool: f.pools[1] }), logger: { info() {}, error() {} } });
  t.after(() => legacyRegistry.close());
  const old = [trigger('beta-events', { version: 1 })];
  await f.publish('flow', old);
  await f.publish('flow', [trigger('beta-events', { version: 2 })]);
  const before = (await f.pools[0].query('SELECT * FROM flow_trigger_registrations')).rows;
  await f.registries[1].swapTriggers('flow', null, 1, old, f.identity);
  await legacyRegistry.swapTriggers('flow', null, 1, old, f.identity);
  assert.deepEqual((await f.pools[0].query('SELECT * FROM flow_trigger_registrations')).rows, before);
  await f.executors[0].executeFlows({ operation: 'delete_definition', identity: f.identity, flowId: 'flow' }, { workflowBackend: f.backends[0] });
  await f.registries[1].registerTriggers('flow', 1, old, f.identity);
  await legacyRegistry.registerTriggers('flow', 1, old, f.identity);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_trigger_registrations')).rowCount, 0);
});

test('serialized event input boundaries include envelope and JSON escaping', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  const envelope = { event: { topic: 'evt.Beta.beta-events', key: 'order-1', headers: {}, value: '', timestamp: String(f.now()) } };
  const available = 256 * 1024 - Buffer.byteLength(JSON.stringify(envelope));
  await f.deliver('1', Buffer.from('a'.repeat(available)));
  await f.deliver('2', Buffer.from('a'.repeat(available + 1)));
  await f.deliver('3', Buffer.from('"'.repeat(140 * 1024)));
  assert.equal(f.runs.size, 1);
  assert.equal((await f.outcomes()).filter(row => row.state.result === 'EVENT_TOO_LARGE').length, 2);
});

test('native run schema retains child routing and event chain storage together', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const columns = (await f.pools[0].query("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='flow_native_runs'")).rows.map(row => row.column_name);
  for (const column of ['flow_ref', 'parent_execution_id', 'input']) assert.ok(columns.includes(column), column);
  assert.ok((await f.pools[0].query("SELECT to_regclass('flow_event_run_chains') AS name")).rows[0].name);
});

test('Native retries preserve event chain length across pods and repeated retries', { skip: !databaseUrl }, async t => {
  const h = await fixture(t);
  await h.publish();
  await h.deliver('0', { order: 1 }, { [FLOW_CHAIN_HEADER]: '4' });
  let row = (await h.pools[0].query('SELECT execution_id FROM flow_native_runs')).rows[0];
  for (const index of [1, 0]) {
    const result = await h.executors[index].executeFlows({ operation: 'retry_execution', identity: h.identity,
      flowId: 'flow', executionId: row.execution_id }, { workflowBackend: h.backends[index] });
    const chain = await h.pools[0].query('SELECT chain_length FROM flow_event_run_chains WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3',
      [h.identity.tenantId, h.identity.workspaceId, result.runId]);
    assert.equal(chain.rows[0].chain_length, 5);
    row = { execution_id: result.executionId };
  }
});


test('broker offset failure leaves cron and event triggers paused on resume', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.publish('flow', [{ kind: 'cron', schedule: '* * * * *' }, trigger()]);
  const args = { identity: f.identity, flowId: 'flow' };
  const context = { workflowBackend: f.backends[0] };
  await f.executors[0].executeFlows({ ...args, operation: 'pause_schedule' }, context);
  const state = async () => {
    const result = [];
    for (const table of ['flow_schedules', 'flow_trigger_pause_state', 'flow_trigger_registrations']) {
      result.push((await f.pools[0].query(`SELECT * FROM ${table} WHERE flow_id=$1`, ['flow'])).rows);
    }
    return result;
  };
  const before = await state();
  assert.ok(before.every(rows => rows.length && rows.every(row => row.paused)));
  f.failOffsets(true);
  await assert.rejects(f.executors[0].executeFlows({ ...args, operation: 'resume_schedule' }, context), /Broker offsets unavailable/);
  assert.deepEqual(await state(), before);
  await f.deliver('1');
  assert.equal(f.runs.size, 0);
  f.failOffsets(false);
  await f.executors[0].executeFlows({ ...args, operation: 'resume_schedule' }, context);
  assert.ok((await state()).every(rows => rows.every(row => !row.paused)));
});

for (const scenario of ['lost-answer', 'before-engine', 'acceptance-failure']) {
  test(`Event last run uses engine creation time across ${scenario} and survives delivery retention`, { skip: !databaseUrl }, async t => {
    const f = await fixture(t); await f.publish();
    if (scenario === 'before-engine') f.failSend(true);
    else if (scenario === 'lost-answer') f.loseResponse(true);
    else f.failAccept(true);
    await f.deliver('1');
    f.failSend(false); f.loseResponse(false); f.failAccept(false); f.advance(1000);
    await f.deliver('2');
    const b = [...f.runs.values()].at(-1);
    f.advance(2000); await f.deliver('1', { order: 1 }, {}, 1);
    const expected = scenario === 'before-engine' ? [...f.runs.values()].at(-1) : b;
    const read = async () => (await f.pools[0].query('SELECT l.execution_id,l.started_at,r.run_id FROM flow_trigger_last_runs l JOIN flow_native_runs r ON r.execution_id=l.execution_id')).rows[0];
    const last = await read();
    assert.equal(last.run_id, expected.runId);
    assert.equal(last.started_at.toISOString(), expected.startedAt);
    f.advance(31 * 86400000);
    const deliveries = createEventDeliveryStore(f.pools[0]);
    await deliveries.acknowledge((await f.outcomes()).map(row => row.delivery_key), f.now() - 31 * 86400000);
    await deliveries.cleanup(f.now()); await deliveries.close();
    assert.equal((await f.outcomes()).length, 0);
    assert.deepEqual(await read(), last);
  });
}

test('Published event starts on one topic retain distinct last runs and expose waiting rows', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [trigger('beta-events', { order: 1 }), trigger('beta-events', { order: 2 })]);
  await f.deliver('1', { order: 1 }); f.advance(1000); await f.deliver('2', { order: 2 });
  const result = await f.executors[0].executeFlows({ operation: 'get_schedule', identity: f.identity, flowId: 'flow' });
  assert.equal(result.starts.length, 2);
  assert.ok(result.starts.every(row => row.kind === 'platform-event' && row.topic === 'beta-events' && row.lastExecutionId && row.nextActionTimes.length === 0));
  assert.notEqual(result.starts[0].lastExecutionId, result.starts[1].lastExecutionId);
});

test('A failed display status read leaves an accepted event recorded and acknowledged', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.deliver('1');
  const previous = (await f.executors[0].executeFlows({ operation: 'get_schedule', identity: f.identity, flowId: 'flow' })).starts[0].lastExecutionId;
  f.advance(1000); f.failStatus(true);
  await f.deliver('2');
  assert.equal(f.runs.size, 2);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_native_runs')).rowCount, 2);
  assert.ok((await f.outcomes()).every(row => row.state.result === 'started'));
  assert.equal(f.commits.length, 2);
  const current = (await f.executors[0].executeFlows({ operation: 'get_schedule', identity: f.identity, flowId: 'flow' })).starts[0].lastExecutionId;
  assert.ok(current);
  assert.notEqual(current, previous);
  assert.equal(current, (await f.pools[0].query('SELECT execution_id FROM flow_native_runs WHERE run_id=$1', [[...f.runs.values()].at(-1).runId])).rows[0].execution_id);
});
