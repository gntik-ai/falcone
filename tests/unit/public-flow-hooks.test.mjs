import { renderMetrics } from '../../apps/control-plane-executor/src/runtime/metrics-registry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import Ajv from 'ajv';
import { createFlowStore, createFlowExecutor } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { createPublicFlowHooks, reconcilePublicHooks, ensurePublicHookSchema } from '../../apps/control-plane-executor/src/runtime/public-flow-hooks.mjs';
import { purgeWorkspace } from '../../apps/control-plane/tenant-store.mjs';
import { createTriggerStore, createFlowTriggerRegistry } from '../../apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs';
import { createNativeWorkflowBackend, createWorkflowBackend, createNativeRunStore, createBackendLocator } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';

const databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const definition = { apiVersion: 'v1.0', name: 'Public hook', inputs: { message: { type: 'string', required: true } },
  nodes: [{ id: 'wait', type: 'wait', duration: 'PT1M' }], triggers: [{ kind: 'webhook', path: 'receive' }] };

async function fixture(t) {
  const schema = `hooks_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools = [0, 1].map(() => new pg.Pool({ connectionString: databaseUrl, max: 4, options: `-c search_path=${schema},public` }));
  const previousKey = process.env.FLOW_TRIGGER_SECRET_KEY;
  let servers = [];
  t.after(async () => {
    if (previousKey === undefined) delete process.env.FLOW_TRIGGER_SECRET_KEY; else process.env.FLOW_TRIGGER_SECRET_KEY = previousKey;
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await Promise.all(pools.map(pool => pool.end()));
    await admin.query('DELETE FROM public.flow_execution_credentials WHERE tenant_id=$1', [schema]);
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });

  process.env.FLOW_TRIGGER_SECRET_KEY = randomBytes(32).toString('base64url');
  const identity = { tenantId: schema, workspaceId: 'workspace', actorId: 'owner', roles: ['workspace_admin'] };
  const stores = pools.map(pool => createFlowStore({ pool }));
  await stores[0].ensureSchema();
  let clock = Date.parse('2026-12-29T00:00:00Z'), mode, failedAcceptance = false, quotaCalls = 0;
  const now = () => clock;
  const runs = new Map(), calls = [], audits = [], logs = [];
  const runStore = createNativeRunStore(pools[0]), locator = createBackendLocator(pools[0]);
  await runStore.ensureSchema(); await locator.ensureSchema();
  const record = locator.record.bind(locator);
  locator.record = async (...args) => {
    if (mode === 'locator-failure' && !failedAcceptance) { failedAcceptance = true; throw new Error('Locator write unavailable'); }
    return record(...args);
  };
  for (const store of stores) {
    const claim = store.executionCredentials.claim.bind(store.executionCredentials);
    store.executionCredentials.claim = async (...args) => {
      if (mode === 'claim-failure' && !failedAcceptance) { failedAcceptance = true; throw new Error('Credential claim unavailable'); }
      return claim(...args);
    };
  }
  const keys = generateKeyPairSync('ed25519');
  const native = createNativeWorkflowBackend({ baseUrl: 'http://127.0.0.1:1234', issuer: 'falcone', audience: 'workflow', caller: 'falcone', keyId: 'test',
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), runStore, now,
    fetchImpl: async (url, request) => {
      const body = request.body ? JSON.parse(request.body) : undefined;
      calls.push({ path: new URL(url).pathname, body });
      if (request.method === 'GET' && new URL(url).pathname.startsWith('/runs/')) { if (mode === 'status-failure') throw new Error('Status unavailable'); const row = [...runs.values()].find(row => row.runId === new URL(url).pathname.split('/')[2]); return Response.json({ runId: row.runId, startedAt: row.startedAt }); }
      if (new URL(url).pathname === '/runs' && request.method === 'GET') return Response.json({ runs: [] });
      if (new URL(url).pathname === '/definitions') return Response.json({ flowRef: body.flowRef ?? body.flowId, compiledPlanHash: `sha256:${'a'.repeat(64)}` });
      assert.equal(new URL(url).pathname, '/runs');
      const caller = JSON.parse(Buffer.from(request.headers.authorization.split('.')[1], 'base64url').toString());
      assert.equal(caller.tenantId, identity.tenantId);
      assert.equal(caller.workspaceId, identity.workspaceId);
      assert.equal(caller.actorSubject, identity.actorId);
      const engineKey = JSON.stringify([caller.tenantId, caller.workspaceId, body.flowRef, body.idempotencyKey]);
      let row = runs.get(engineKey);
      if (row) assert.deepEqual(row.body, body);
      else { row = { runId: randomUUID(), body, startedAt: new Date(now()).toISOString() }; runs.set(engineKey, row); }
      if (mode === 'timeout') throw new Error('Connection lost after acceptance');
      return Response.json({ runId: row.runId, acceptance: 'accepted' }, { status: 201 });
    } });
  const backend = createWorkflowBackend({ nativeAlpha: true, temporalAvailable: false, native, locator, cohort: () => false });
  const executors = stores.map(store => createFlowExecutor({ store, now, auditSink: event => audits.push(event),
    quotaGate: { enforce: async () => { quotaCalls++; if (mode === 'quota') throw Object.assign(new Error('Quota exceeded'), { statusCode: 429, code: 'QUOTA_EXCEEDED' }); } },
    logger: { error: (...args) => logs.push(args) } }));
  const hooks = pools.map((pool, index) => createPublicFlowHooks({ pool, now,
    prepare: params => executors[index].prepareWebhookStart(params, backend),
    send: prepared => backend.sendWebhookStart(prepared, params => executors[index].startTriggeredExecution(params)),
    accept: async (prepared, receipt) => {
      return executors[index].acceptWebhookStart(prepared, receipt, backend);
    } }));
  servers = hooks.map((publicFlowHooks, index) => createControlPlaneServer({ registry: {}, publicFlowHooks, flowExecutor: executors[index], workflowBackend: backend,
    logger: { error: (...args) => logs.push(args) } }));
  for (const server of servers) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = i => `http://127.0.0.1:${servers[i].address().port}`;
  async function publish(flowId = 'flow', def = definition) {
    if (!await stores[0].getDefinition({ ...identity, flowId })) await stores[0].createDefinition({ ...identity, flowId, createdBy: identity.actorId, name: def.name, definition: def });
    else await stores[0].updateDefinition({ ...identity, flowId, changes: { definition: def } });
    return executors[0].executeFlows({ operation: 'publish_version', identity, flowId }, { workflowBackend: backend });
  }
  function signed(secret, body = '{"message":"private input"}', delivery = 'delivery-1', extra = {}) {
    const timestamp = String(Math.floor(now() / 1000));
    return { body, headers: { 'content-type': 'application/json', 'x-falcone-timestamp': timestamp,
      'x-falcone-signature': createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex'),
      ...(delivery === undefined ? {} : { 'x-falcone-delivery': delivery }), ...extra } };
  }
  function signedV2(secret, body = '{"message":"private input"}', delivery = 'delivery-1') {
    const request = signed(secret, body, delivery);
    request.headers['x-falcone-signature-v2'] = createHmac('sha256', secret)
      .update(`${request.headers['x-falcone-timestamp']}.${delivery}.`).update(body).digest('hex');
    delete request.headers['x-falcone-signature'];
    return request;
  }
  async function post(address, request, pod = 0) {
    const response = await fetch(base(pod) + address, { method: 'POST', ...request });
    return { status: response.status, body: await response.json(), retryAfter: response.headers.get('retry-after') };
  }
  async function restartPod(index) {
    await new Promise(resolve => servers[index].close(resolve));
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 4, options: `-c search_path=${schema},public` });
    pools.push(pool);
    hooks[index] = createPublicFlowHooks({ pool, now,
      prepare: params => executors[index].prepareWebhookStart(params, backend),
      send: prepared => backend.sendWebhookStart(prepared, params => executors[index].startTriggeredExecution(params)),
      accept: (prepared, receipt) => executors[index].acceptWebhookStart(prepared, receipt, backend) });
    servers[index] = createControlPlaneServer({ registry: {}, publicFlowHooks: hooks[index], logger: { error: (...args) => logs.push(args) } });
    await new Promise(resolve => servers[index].listen(0, '127.0.0.1', resolve));
  }
  return { restartPod, pools, stores, executors, hooks, identity, publish, signed, signedV2, post, base, runs, calls, audits, logs,
    now, advance: ms => { clock += ms; }, mode: value => { mode = value; }, quotaCalls: () => quotaCalls };
}

const pgTest = (name, fn) => test(name, { skip: !databaseUrl }, fn);

pgTest('Public addresses are random, durable across versions, encrypted, and removed with their trigger or flow', async t => {
  const f = await fixture(t), published = await f.publish();
  const hook = published.triggers.webhooks[0], hookId = hook.address.split('/').at(-1);
  assert.match(hookId, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!hookId.includes(f.identity.workspaceId));
  const row = (await f.pools[0].query('SELECT * FROM flow_public_hooks')).rows[0];
  assert.ok(!JSON.stringify(row).includes(hook.secret));
  const next = await f.publish();
  assert.ok(!JSON.stringify(next).includes(hook.secret));
  assert.equal((await f.hooks[0].list({ identity: f.identity, flowId: 'flow' })).items[0].address, hook.address);
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 202);
  await f.publish('flow', { ...definition, triggers: [] });
  assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, 'deleted-trigger'))).status, 401);
  const replacement = (await f.publish()).triggers.webhooks[0];
  assert.notEqual(replacement.address, hook.address);
  await f.executors[0].executeFlows({ operation: 'delete_definition', identity: f.identity, flowId: 'flow' }, { workflowBackend: undefined });
  assert.equal((await f.post(replacement.address, f.signed(replacement.secret))).status, 401);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
});

pgTest('Two pods accept one delivery once, ignore forged scope headers, and audit through native admission', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const request = f.signed(hook.secret, undefined, 'external-id', { 'x-tenant-id': 'foreign', 'x-workspace-id': 'foreign', 'x-actor-id': 'attacker' });
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => f.post(hook.address + '?tenantId=foreign&workspaceId=foreign', request, i % 2)));
  assert.deepEqual(results.map(result => result.status), Array(8).fill(202));
  assert.deepEqual(results[0].body, results[1].body);
  assert.deepEqual(Object.keys(results[0].body), ['executionId']);
  assert.equal(f.runs.size, 1); assert.equal([...f.runs.values()][0].body.idempotencyKey, createHash('sha256').update(JSON.stringify([hook.address.split('/').at(-1), 'external-id'])).digest('hex')); assert.ok(f.quotaCalls() > 0);
  const prepared = (await f.pools[0].query('SELECT prepared FROM flow_hook_deliveries')).rows[0].prepared;
  assert.deepEqual(prepared, {}, 'Accepted inputs are erased');
  const audit = f.audits.filter(event => event.triggerType === 'webhook');
  assert.equal(audit.length, 1);
  assert.equal((await f.pools[0].query('SELECT started_actor FROM flow_native_runs')).rows[0].started_actor, hook.triggerId);
  assert.ok(!JSON.stringify(audit).includes('private input')); assert.ok(!JSON.stringify(audit).includes(hook.secret));
  assert.ok(!JSON.stringify(f.logs).includes('private input')); assert.ok(!JSON.stringify(f.logs).includes(hook.secret));
});

pgTest('Signature uses exact raw bytes and timestamp, rejecting unknown, paused, stale and invalid signatures uniformly', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const good = f.signed(hook.secret, ' { "message" : "signed bytes" } ');
  const unknown = await f.post('/v1/flow-hooks/unknown', good);
  const wrong = await f.post(hook.address, { ...good, body: '{"message":"signed bytes"}' });
  assert.equal(wrong.status, 401); assert.deepEqual(wrong.body, unknown.body);
  f.advance(300001);
  assert.deepEqual((await f.post(hook.address, good)).body, wrong.body);
  const fresh = f.signed(hook.secret);
  const id = hook.address.split('/').at(-1);
  await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId: id, action: 'pause' });
  assert.deepEqual((await f.post(hook.address, fresh)).body, wrong.body);
  await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId: id, action: 'resume' });
  assert.equal((await f.post(hook.address, fresh)).status, 202);
  assert.equal(f.runs.size, 1);
});

pgTest('JSON, input descriptors, delivery bounds and 256 KiB are checked before starting', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  for (const body of ['{', 'null', '[]', '{}', '{"message":1}', '{"message":"ok","extra":true}', Buffer.concat([Buffer.from('{"message":"'), Buffer.from([255]), Buffer.from('"}')])]) {
    assert.equal((await f.post(hook.address, f.signed(hook.secret, body))).status, 400);
  }
  for (const delivery of ['', 'a'.repeat(129)]) assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, delivery))).status, 400);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, 'text', { 'content-type': 'text/plain' }))).status, 400);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, JSON.stringify({ message: 'x'.repeat(256 * 1024) })))).status, 400);
  assert.equal((await f.post('/v1/flow-hooks/unknown', f.signed(hook.secret, JSON.stringify({ message: 'x'.repeat(256 * 1024) })))).status, 400);
  assert.equal(f.runs.size, 0);
  const rejected = await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId: hook.address.split('/').at(-1) });
  assert.equal(rejected.lastResult, 'invalid_input');
  const exact = JSON.stringify({ message: 'x'.repeat(256 * 1024 - Buffer.byteLength('{"message":""}')) });
  assert.equal(Buffer.byteLength(exact), 256 * 1024);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, exact, 'boundary'))).status, 202);
});

pgTest('Missing delivery headers use timestamp and body hashes; persisted requests recover engine timeouts', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const request = f.signed(hook.secret); delete request.headers['x-falcone-delivery'];
  f.mode('timeout'); assert.equal((await f.post(hook.address, request)).status, 503);
  f.mode(undefined); const retried = await f.post(hook.address, request, 1);
  assert.equal(retried.status, 202); assert.equal(f.runs.size, 1);
  assert.deepEqual((await f.post(hook.address, request)).body, retried.body);
  assert.ok(!JSON.stringify(f.logs).includes('private input'));
  assert.ok(!JSON.stringify(f.logs).includes(hook.secret));
});

pgTest('PostgreSQL limits accepted starts per trigger and refused attempts per address, with Retry-After', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  for (let i = 0; i < 60; i++) assert.equal((await f.post(hook.address, f.signedV2(hook.secret, undefined, `delivery-${i}`), i % 2)).status, 202);
  const limited = await f.post(hook.address, f.signedV2(hook.secret, undefined, 'over-limit'));
  assert.equal(limited.status, 429); assert.ok(Number(limited.retryAfter) > 0); assert.equal(f.runs.size, 60);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, 'delivery-0'))).status, 202);
  const wrong = f.signed('wrong');
  for (let i = 0; i < 30; i++) assert.equal((await f.post(hook.address, wrong, i % 2)).status, 401);
  assert.equal((await f.post(hook.address, wrong)).status, 429);
  f.advance(60001);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, 'next-minute'))).status, 202);
});

pgTest('Management requires authentication and scope; rotation discloses once and retains the old secret for ten minutes', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0], hookId = hook.address.split('/').at(-1);
  const path = `/v1/flows/workspaces/workspace/flows/flow/webhooks/${hookId}`;
  for (const [method, suffix] of [['GET', ''], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/rotate-secret']]) {
    assert.equal((await fetch(f.base(0) + path + suffix, { method })).status, 401);
  }
  assert.equal((await fetch(f.base(0) + '/v1/flows/workspaces/workspace/flows')).status, 401);
  await assert.rejects(f.hooks[0].manage({ identity: { ...f.identity, tenantId: 'other' }, flowId: 'flow', hookId }), { statusCode: 404 });
  const access = { 'x-tenant-id': f.identity.tenantId, 'x-auth-subject': 'runner', 'x-workspace-id': 'workspace', 'x-actor-roles': 'workspace_developer' };
  const paused = await f.post(path + '/pause', { headers: access });
  assert.equal(paused.status, 200); assert.equal(paused.body.paused, true);
  assert.equal((await f.post(path + '/resume', { headers: access })).status, 200);
  assert.equal((await fetch(f.base(0) + path, { headers: { ...access, 'x-tenant-id': 'foreign' } })).status, 404);
  const rotated = await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId, action: 'rotate' });
  assert.ok(rotated.secret); assert.notEqual(rotated.secret, hook.secret);
  const newest = await f.hooks[1].manage({ identity: f.identity, flowId: 'flow', hookId, action: 'rotate' });
  const description = await f.hooks[1].manage({ identity: f.identity, flowId: 'flow', hookId });
  assert.ok(!description.secret);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, 'old'))).status, 202);
  assert.equal((await f.post(hook.address, f.signed(rotated.secret, undefined, 'new'))).status, 202);
  f.advance(600000);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, 'expired'))).status, 401);
  assert.equal((await f.post(hook.address, f.signed(newest.secret, undefined, 'current'))).status, 202);
  const last = await f.hooks[1].manage({ identity: f.identity, flowId: 'flow', hookId });
  assert.equal(last.lastDelivery, 'current'); assert.equal(last.lastResult, 'started'); assert.ok(last.lastExecutionId);
});

pgTest('Publishing without the trigger encryption key refuses before a version or audit is committed', async t => {
  const f = await fixture(t);
  delete process.env.FLOW_TRIGGER_SECRET_KEY;
  const previousEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (previousEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnvironment; });
  await assert.rejects(f.publish(), { code: 'TRIGGER_SECRET_KEY_UNCONFIGURED' });
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_versions')).rows[0].count, '0');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_audit_outbox')).rows[0].count, '0');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_public_hooks')).rows[0].count, '0');
});

pgTest('Webhook starts enforce the shared flow quota and cannot start when admission refuses', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  f.mode('quota');
  const response = await f.post(hook.address, f.signed(hook.secret));
  assert.equal(response.status, 429); assert.ok(Number(response.retryAfter) > 0);
  assert.equal(f.runs.size, 0);
});

pgTest('Boot backfills old published flows without replacing existing addresses or encrypted secrets', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const triggerStore = createTriggerStore({ pool: f.pools[0] }); await triggerStore.ensureSchema();
  const row = (await f.pools[0].query('SELECT * FROM flow_public_hooks')).rows[0];
  await triggerStore.upsertSecret({ ...f.identity, flowId: 'flow', triggerId: row.trigger_id, cipher: row.cipher, iv: row.iv });
  await f.pools[0].query('DELETE FROM flow_public_hooks');
  await reconcilePublicHooks(f.pools[0]);
  const backfilled = (await f.hooks[0].list({ identity: f.identity, flowId: 'flow' })).items[0];
  assert.equal((await f.post(backfilled.address, f.signed(hook.secret))).status, 202);
  await reconcilePublicHooks(f.pools[1]);
  assert.equal((await f.hooks[1].list({ identity: f.identity, flowId: 'flow' })).items[0].address, backfilled.address);
  assert.equal((await f.pools[0].query('SELECT cipher FROM flow_public_hooks')).rows[0].cipher, row.cipher);
});

pgTest('Temporal flows retain the shared manual start path behind the public address', async t => {
  const f = await fixture(t);
  await f.stores[0].createDefinition({ ...f.identity, flowId: 'flow', createdBy: f.identity.actorId, name: definition.name, definition });
  const temporalRuns = new Map(), audits = [];
  const notFound = () => Object.assign(new Error('Not found'), { name: 'WorkflowNotFoundError' });
  const temporalClient = { workflow: {
    getHandle: id => ({ describe: async () => { if (!temporalRuns.has(id)) throw notFound(); return { status: { name: 'Running' }, startTime: new Date(f.now()) }; } }),
    start: async (_type, options) => { const runId = randomUUID(); temporalRuns.set(options.workflowId, options); return { firstExecutionRunId: runId }; },
    list: async function* () {},
  } };
  const executor = createFlowExecutor({ store: f.stores[0], temporalClient, now: f.now, auditSink: event => audits.push(event) });
  const backend = createWorkflowBackend({ temporalAvailable: true, nativeAlpha: false });
  const triggerStore = createTriggerStore({ pool: f.pools[0] }); await triggerStore.ensureSchema();
  executor.setTriggerRegistry(createFlowTriggerRegistry({ store: triggerStore, temporalClient, secretMasterKey: process.env.FLOW_TRIGGER_SECRET_KEY }));
  const published = await executor.executeFlows({ operation: 'publish_version', identity: f.identity, flowId: 'flow' }, { workflowBackend: backend });
  const hook = published.triggers.publicWebhooks[0];
  assert.ok(hook.address);
  for (let i = 0; i < 2; i++) {
    const publication = i === 0 ? published : await executor.executeFlows({ operation: 'publish_version', identity: f.identity, flowId: 'flow' }, { workflowBackend: backend });
    if (i === 1) assert.deepEqual(publication.triggers.publicWebhooks, [], 'Existing public secrets remain unchanged');
    const legacy = publication.triggers.webhooks[0];
    assert.ok(legacy.secret);
    const rawBody = JSON.stringify({ message: 'legacy input' });
    const result = await executor.executeFlows({ operation: 'webhook_trigger', identity: f.identity,
      triggerId: legacy.triggerId, rawBody, payload: JSON.parse(rawBody), deliveryId: `legacy-${i}`,
      signatureHeader: `sha256=${createHmac('sha256', legacy.secret).update(rawBody).digest('hex')}` });
    assert.equal(result.accepted, true);
  }
  temporalRuns.clear(); audits.length = 0;
  const hooks = createPublicFlowHooks({ pool: f.pools[0], now: f.now,
    prepare: params => executor.prepareWebhookStart(params, backend),
    send: prepared => backend.sendWebhookStart(prepared, params => executor.startTriggeredExecution(params)),
    accept: (prepared, receipt) => executor.acceptWebhookStart(prepared, receipt, backend),
  });
  const request = f.signed(hook.secret), hookId = hook.address.split('/').at(-1);
  const params = { hookId, headers: request.headers, rawBody: Buffer.from(request.body) };
  assert.deepEqual(await hooks.deliver(params), await hooks.deliver(params));
  assert.equal(temporalRuns.size, 1);
  assert.equal([...temporalRuns.values()][0].searchAttributes.triggerType[0], 'webhook');
  assert.equal(audits.filter(event => event.triggerType === 'webhook').length, 1);
});

pgTest('Hook creation and removal roll back with failed publication audit', async t => {
  const f = await fixture(t);
  await f.stores[0].createDefinition({ ...f.identity, createdBy: f.identity.actorId, flowId: 'flow', name: definition.name, definition });
  await assert.rejects(f.stores[0].withMutationAudit(tx => tx.insertVersion({ ...f.identity, flowId: 'flow', definition, nativeScheduling: true }), () => { throw new Error('Audit unavailable'); }));
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_public_hooks')).rows[0].count, '0');
  const hook = (await f.publish()).triggers.webhooks[0];
  await assert.rejects(f.stores[0].withMutationAudit(tx => tx.insertVersion({ ...f.identity, flowId: 'flow', definition: { ...definition, triggers: [] }, nativeScheduling: true }), () => { throw new Error('Audit unavailable'); }));
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 202);
});


pgTest('Refusal limits follow the peer address across unknown hooks and ignore forged forwarding headers', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  for (let i = 0; i < 30; i++) {
    const result = await f.post(`/v1/flow-hooks/unknown-${i}`, f.signed('incorrect', undefined, 'delivery', { 'x-forwarded-for': `192.0.2.${i + 1}`, 'x-real-ip': `192.0.2.${i + 1}` }), i % 2);
    assert.equal(result.status, 401);
  }
  assert.equal((await f.post('/v1/flow-hooks/unknown-other', f.signed('incorrect'))).status, 429);
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 202);
  f.advance(60001);
  assert.equal((await f.post('/v1/flow-hooks/unknown-again', f.signed('incorrect'))).status, 401);
});


pgTest('Workspace purge removes public addresses and cascades delivery records', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 202);
  await f.pools[0].query('CREATE TABLE workspaces (id text PRIMARY KEY, tenant_id text)');
  await f.pools[0].query('INSERT INTO workspaces VALUES ($1,$2)', [f.identity.workspaceId, f.identity.tenantId]);
  await purgeWorkspace(f.pools[0], f.identity.workspaceId);
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 401);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '0');
});

pgTest('Hook-scoped engine keys isolate triggers and replacement addresses', async t => {
  const f = await fixture(t);
  const hooks = (await f.publish('flow', { ...definition, triggers: [...definition.triggers, { kind: 'webhook', path: 'other' }] })).triggers.webhooks;
  const first = await f.post(hooks[0].address, f.signed(hooks[0].secret, '{"message":"one"}', 'shared'));
  const second = await f.post(hooks[1].address, f.signed(hooks[1].secret, '{"message":"two"}', 'shared'));
  assert.equal(first.status, 202); assert.equal(second.status, 202);
  assert.notEqual(first.body.executionId, second.body.executionId);
  assert.equal(f.runs.size, 2);
  assert.deepEqual((await f.post(hooks[0].address, f.signed(hooks[0].secret, '{"message":"one"}', 'shared'))).body, first.body);
  await f.publish('flow', { ...definition, triggers: [] });
  const replacement = (await f.publish()).triggers.webhooks[0];
  assert.equal((await f.post(replacement.address, f.signed(replacement.secret, undefined, 'shared'))).status, 202);
  assert.equal(f.runs.size, 3);
});

pgTest('Unauthenticated refusals preserve the last authenticated delivery', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  await f.post(hook.address, f.signed(hook.secret));
  const params = { identity: f.identity, flowId: 'flow', hookId: hook.address.split('/').at(-1) };
  const before = await f.hooks[0].manage(params);
  assert.equal((await f.post(hook.address, f.signed('wrong'))).status, 401);
  assert.deepEqual(await f.hooks[0].manage(params), before);
});

pgTest('Accepted delivery retention erases inputs immediately and expires replay rows after thirty days', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const first = await f.post(hook.address, f.signed(hook.secret));
  assert.deepEqual((await f.pools[0].query('SELECT prepared FROM flow_hook_deliveries')).rows[0].prepared, {});
  f.advance(29 * 86400000);
  assert.deepEqual((await f.post(hook.address, f.signed(hook.secret))).body, first.body);
  f.advance(2 * 86400000);
  assert.equal((await f.post(hook.address, f.signed(hook.secret, undefined, 'new'))).status, 202);
  assert.deepEqual((await f.pools[0].query('SELECT delivery_id FROM flow_hook_deliveries')).rows.map(row => row.delivery_id), ['new']);
  f.advance(31 * 86400000);
  await f.hooks[0].prune();
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
});

pgTest('Development publishing, verification and rotation share the trigger key fallback', async t => {
  const previousEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  t.after(() => { if (previousEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnvironment; });
  const f = await fixture(t);
  delete process.env.FLOW_TRIGGER_SECRET_KEY;
  const hook = (await f.publish()).triggers.webhooks[0];
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 202);
  const rotated = await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId: hook.address.split('/').at(-1), action: 'rotate' });
  assert.equal((await f.post(hook.address, f.signed(rotated.secret, undefined, 'rotated'))).status, 202);
});

pgTest('A slow hook does not delay a different hook', async t => {
  const f = await fixture(t);
  const slow = (await f.publish('slow')).triggers.webhooks[0];
  const fast = (await f.publish('fast')).triggers.webhooks[0];
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  t.after(() => release());
  const hooks = createPublicFlowHooks({ pool: f.pools[0], now: f.now,
    prepare: async ({ flowId }) => ({ workflowId: randomUUID(), body: { flowId } }),
    send: async prepared => { if (prepared.body.flowId === 'slow') { entered(); await blocked; } return {}; },
    accept: async (_prepared, receipt) => { receipt.startedAt = new Date(f.now()).toISOString(); },
  });
  const deliver = (hook, id) => { const request = f.signed(hook.secret, undefined, id); return hooks.deliver({ hookId: hook.address.split('/').at(-1), headers: request.headers, rawBody: Buffer.from(request.body) }); };
  const pending = deliver(slow, 'first');
  await started;
  const waiting = deliver(slow, 'second');
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; release(); }, 2000);
  try { await deliver(fast, 'fast'); assert.equal(timedOut, false, 'The fast hook must finish while the slow hook is blocked'); }
  finally { clearTimeout(timeout); release(); }
  await Promise.all([pending, waiting]);
});

pgTest('Repeated input validation releases Ajv schema cache entries', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const original = Ajv.prototype.removeSchema;
  const sizes = [];
  Ajv.prototype.removeSchema = function(schema) {
    const result = original.call(this, schema);
    sizes.push(this._cache.size);
    return result;
  };
  t.after(() => { Ajv.prototype.removeSchema = original; });
  for (let i = 0; i < 20; i++) assert.equal((await f.post(hook.address, f.signedV2(hook.secret, undefined, `cache-${i}`))).status, 202);
  assert.equal(sizes.length, 20);
  assert.equal(new Set(sizes).size, 1);
  assert.ok(sizes[0] <= 1);
});

pgTest('Cross-pod lock contention bounds waiting deliveries and leaves metadata connections available', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const other = (await f.publish('other')).triggers.webhooks[0];
  const lock = await f.pools[1].connect();
  const key = `flow-hook:${hook.address.split('/').at(-1)}`;
  await lock.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]);
  let released = false;
  const release = async () => { if (!released) { released = true; await lock.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); lock.release(); } };
  t.after(release);
  const pending = Array.from({ length: 32 }, (_, i) => f.post(hook.address, f.signed(hook.secret, undefined, `waiting-${i}`)));
  // Wait until admission is full, without assuming network requests arrive in order.
  let saturated;
  const quotaCount = () => Number(renderMetrics().split('\n').find(line => line.startsWith('falcone_flow_starts_rejected_total{start_type="webhook",reason="quota"} '))?.split(' ').at(-1) ?? 0);
  const beforeQuota = quotaCount();
  for (let i = 0; i < 100; i++) {
    saturated = await f.post(other.address, f.signed(other.secret, undefined, `probe-${i}`));
    if (saturated.status === 429) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(saturated.status, 429);
  assert.equal(quotaCount(), beforeQuota + 1);
  assert.equal((await f.post(hook.address, f.signed('wrong'))).status, 401);
  assert.equal((await f.pools[0].query('SELECT 1 AS available')).rows[0].available, 1);
  await release();
  assert.ok((await Promise.all(pending)).every(result => result.status === 202));
});

pgTest('Escaped NULs in values and nested keys are rejected before quota or credential preparation', async t => {
  const f = await fixture(t), hook = (await f.publish('flow', { ...definition, inputs: { ...definition.inputs, nested: { type: 'object' } } })).triggers.webhooks[0];
  const quotaBefore = f.quotaCalls();
  for (const input of [{ message: 'a\0b' }, { message: 'ok', nested: { value: 'a\0b' } }, { message: 'ok', nested: { items: [{ ['a\0b']: 'value' }] } }]) {
    const response = await f.post(hook.address, f.signed(hook.secret, JSON.stringify(input)));
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'INVALID_INPUT');
  }
  assert.equal(f.quotaCalls(), quotaBefore);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId])).rows[0].count, '0');
  assert.equal(f.runs.size, 0);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
});

pgTest('Uncertain deliveries expire within 24 hours even after retries; definite refusals erase inputs immediately', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const hooks = createPublicFlowHooks({ pool: f.pools[0], now: f.now,
    prepare: async () => ({ workflowId: randomUUID(), body: { input: 'private input' } }),
    send: async () => { throw Object.assign(new Error('Engine refusal'), { code: 'INVALID_WORKFLOW_REQUEST', statusCode: 400 }); },
    accept: async (_prepared, receipt) => { receipt.startedAt = new Date(f.now()).toISOString(); },
  });
  const request = f.signed(hook.secret);
  await assert.rejects(hooks.deliver({ hookId: hook.address.split('/').at(-1), headers: request.headers, rawBody: Buffer.from(request.body) }), { code: 'INVALID_WORKFLOW_REQUEST' });
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
  f.mode('timeout');
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 503);
  f.advance(23 * 3600000);
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 503);
  await f.hooks[0].prune();
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '1');
  f.advance(3600000);
  await f.hooks[0].prune();
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
});

for (const mode of ['claim-failure', 'locator-failure']) {
  pgTest(`Webhook acceptance recovers after recordStart at ${mode} across pods`, async t => {
    const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
    const request = f.signed(hook.secret);
    f.mode(mode);
    assert.equal((await f.post(hook.address, request)).status, 500);
    assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_native_runs')).rows[0].count, '1');
    const pending = (await f.pools[0].query('SELECT execution_id, accepted FROM flow_hook_deliveries')).rows[0];
    assert.equal(pending.accepted, false);
    const retry = await f.post(hook.address, request, 1);
    assert.equal(retry.status, 202);
    assert.deepEqual(retry.body, { executionId: pending.execution_id });
    assert.deepEqual(await f.post(hook.address, request), retry);
    assert.equal(f.runs.size, 1);
    assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_native_runs')).rows[0].count, '1');
    const credentials = (await f.pools[0].query('SELECT run_id FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId])).rows;
    assert.equal(credentials.length, 1);
    assert.equal(credentials[0].run_id, [...f.runs.values()][0].runId);
    const auditEvents = f.audits.filter(event => event.triggerType === 'webhook');
    assert.equal(new Set(auditEvents.map(event => event.eventId)).size, 1, 'Audit retries retain one stable event identity');
  });
}

pgTest('Two pods initialize public hook tables concurrently in an empty schema', async t => {
  const f = await fixture(t);
  await f.pools[0].query('DROP TABLE flow_hook_digests, flow_hook_deliveries, flow_hook_refusals, flow_public_hooks');
  await Promise.all(f.pools.map(pool => ensurePublicHookSchema(pool)));
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_public_hooks')).rows[0].count, '0');
});

pgTest('Publication rejects duplicate webhook paths, including missing and default paths', async t => {
  const f = await fixture(t);
  for (const paths of [[undefined, undefined], ['receive', 'receive'], [undefined, 'default']]) {
    const triggers = paths.map(path => ({ kind: 'webhook', ...(path === undefined ? {} : { path }) }));
    await assert.rejects(f.publish('flow', { ...definition, triggers }), error => {
      assert.equal(error.code, 'FLOW_VALIDATION_FAILED');
      assert.ok(error.errors.some(item => item.code === 'WEBHOOK_PATH_DUPLICATE'));
      return true;
    });
  }
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_versions')).rows[0].count, '0');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_public_hooks')).rows[0].count, '0');
});

for (const scenario of ['lost-answer', 'before-engine', 'acceptance-failure']) {
  pgTest(`Webhook last run uses engine creation time across ${scenario} and survives delivery retention`, async t => {
    const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
    const hookId = hook.address.split('/').at(-1);
    if (scenario === 'before-engine') f.mode('quota');
    else f.mode(scenario === 'lost-answer' ? 'timeout' : 'claim-failure');
    const first = await f.post(hook.address, f.signed(hook.secret, undefined, 'A'));
    assert.notEqual(first.status, 202);
    const aStarted = [...f.runs.values()][0]?.startedAt;
    f.mode(undefined); f.advance(1000);
    const b = await f.post(hook.address, f.signed(hook.secret, undefined, 'B'));
    assert.equal(b.status, 202);
    const bStarted = [...f.runs.values()].at(-1).startedAt;
    f.advance(2000);
    const a = await f.post(hook.address, f.signed(hook.secret, undefined, 'A'), 1);
    assert.equal(a.status, 202);
    const expected = scenario === 'before-engine' ? a.body.executionId : b.body.executionId;
    const state = await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId });
    assert.equal(state.lastExecutionId, expected);
    assert.equal(state.lastStartedAt, scenario === 'before-engine' ? new Date(f.now()).toISOString() : bStarted);
    if (aStarted) assert.notEqual(state.lastStartedAt, aStarted);
    // An authenticated refused delivery is a diagnostic only, never a run replacement.
    assert.equal((await f.post(hook.address, f.signed(hook.secret, '{}', 'refused'))).status, 400);
    assert.equal((await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId })).lastExecutionId, expected);
    f.advance(31 * 86400000); await f.hooks[0].prune();
    assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
    assert.equal((await f.hooks[1].manage({ identity: f.identity, flowId: 'flow', hookId })).lastExecutionId, expected);
    assert.equal((await f.pools[0].query("SELECT relrowsecurity FROM pg_class WHERE oid='flow_trigger_last_runs'::regclass")).rows[0].relrowsecurity, true);
  });
}

pgTest('Existing hooks retain their last execution before last-run tracking was deployed', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const hookId = hook.address.split('/').at(-1);
  await f.pools[0].query('UPDATE flow_public_hooks SET last_execution_id=$1 WHERE hook_id=$2', ['legacy-run', hookId]);
  assert.equal((await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId })).lastExecutionId, 'legacy-run');
});

pgTest('A failed display status read leaves an accepted webhook recorded and visible', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const previous = await f.post(hook.address, f.signed(hook.secret, undefined, 'first'));
  assert.equal(previous.status, 202);
  f.advance(1000); f.mode('status-failure');
  const response = await f.post(hook.address, f.signed(hook.secret, undefined, 'second'));
  assert.equal(response.status, 202);
  assert.notEqual(response.body.executionId, previous.body.executionId);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_native_runs')).rowCount, 2);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_hook_deliveries WHERE accepted=true')).rowCount, 2);
  assert.equal((await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId: hook.address.split('/').at(-1) })).lastExecutionId, response.body.executionId);
});

pgTest('Authenticated webhook admission refusals increment exactly one bounded series', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const snapshot = () => new Map(renderMetrics().split('\n').filter(line => line.startsWith('falcone_flow_starts_rejected_total{')).map(line => {
    const [key, value] = line.split(' '); return [key, Number(value)];
  }));
  async function check(reason, action, status) {
    const before = snapshot();
    assert.equal((await action()).status, status);
    const after = snapshot();
    const key = `falcone_flow_starts_rejected_total{start_type="webhook",reason="${reason}"}`;
    assert.equal(after.get(key), (before.get(key) ?? 0) + 1);
    for (const [series, value] of after) if (series !== key) assert.equal(value, before.get(series) ?? 0);
  }
  for (const body of ['{', '{}']) await check('invalid_input', () => f.post(hook.address, f.signed(hook.secret, body)), 400);
  const hookId = hook.address.split('/').at(-1);
  await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId, action: 'pause' });
  await check('paused', () => f.post(hook.address, f.signed(hook.secret)), 401);
  await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId, action: 'resume' });
  for (let i = 0; i < 60; i++) await f.post(hook.address, f.signedV2(hook.secret, undefined, `metric-${i}`));
  await check('quota', () => f.post(hook.address, f.signedV2(hook.secret, undefined, 'metric-limited')), 429);
  f.advance(60001); f.mode('quota');
  await check('quota', () => f.post(hook.address, f.signed(hook.secret, undefined, 'backend-quota')), 429);
});

pgTest('Legacy signatures share the first run across ids, pods, concurrency and restart', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const request = f.signed(hook.secret);
  const other = structuredClone(request); other.headers['x-falcone-delivery'] = 'other';
  const absent = structuredClone(request); delete absent.headers['x-falcone-delivery'];
  const [first, second] = await Promise.all([f.post(hook.address, request), f.post(hook.address, other, 1)]);
  assert.equal(first.status, 202); assert.deepEqual(second, first);
  assert.deepEqual(await f.post(hook.address, absent, 1), first);
  await f.restartPod(0);
  assert.deepEqual(await f.post(hook.address, other), first);
  assert.equal(f.runs.size, 1);
  const rows = (await f.pools[0].query('SELECT * FROM flow_hook_digests')).rows;
  assert.equal(rows.length, 1);
  assert.match(rows[0].digest, /^[a-f0-9]{64}$/);
  const stored = JSON.stringify(rows) + JSON.stringify(f.logs) + JSON.stringify(f.audits);
  for (const sensitive of [hook.secret, request.headers['x-falcone-signature'], 'private input']) assert.ok(!stored.includes(sensitive));
});

pgTest('Every accepted legacy retry records its new timestamp digest, including absent ids and future timestamps', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const request = f.signed(hook.secret); delete request.headers['x-falcone-delivery'];
  const first = await f.post(hook.address, request);
  const withId = structuredClone(request); withId.headers['x-falcone-delivery'] = 'later-id';
  assert.deepEqual(await f.post(hook.address, withId, 1), first);
  const originalId = createHash('sha256').update(request.headers['x-falcone-timestamp'] + '.').update(request.body).digest('hex');
  // Sign almost five minutes ahead, then return the verifier to the original clock.
  f.advance(299000);
  const future = f.signed(hook.secret, request.body, originalId);
  f.advance(-299000);
  assert.deepEqual(await f.post(hook.address, future), first);
  await f.restartPod(1);
  future.headers['x-falcone-delivery'] = 'captured-future';
  f.advance(590000);
  assert.deepEqual(await f.post(hook.address, future, 1), first);
  assert.equal(f.runs.size, 1);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '2');
});

pgTest('V2 binds ids, permits independent deliveries, and takes precedence over legacy authentication', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const request = f.signedV2(hook.secret, undefined, 'one.with.dots');
  const changed = structuredClone(request); changed.headers['x-falcone-delivery'] = 'changed';
  const unknown = await f.post('/v1/flow-hooks/unknown', request);
  assert.deepEqual(await f.post(hook.address, changed), unknown);
  delete changed.headers['x-falcone-delivery'];
  assert.deepEqual(await f.post(hook.address, changed), unknown);
  const first = await f.post(hook.address, request);
  const second = await f.post(hook.address, f.signedV2(hook.secret, undefined, 'two'), 1);
  assert.equal(first.status, 202); assert.equal(second.status, 202);
  assert.notEqual(first.body.executionId, second.body.executionId);
  assert.deepEqual(await f.post(hook.address, request, 1), first);
  const legacy = f.signed(hook.secret, undefined, 'downgrade');
  assert.deepEqual(await f.post(hook.address, legacy), first);
  legacy.headers['x-falcone-signature-v2'] = '0'.repeat(64);
  assert.deepEqual(await f.post(hook.address, legacy), unknown);
  assert.equal(f.runs.size, 2);
});

pgTest('Both accepted headers prevent legacy replay and signature forms cannot be exchanged', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const legacy = f.signed(hook.secret), v2 = f.signedV2(hook.secret);
  const both = { ...v2, headers: { ...legacy.headers, ...v2.headers } };
  const first = await f.post(hook.address, both);
  assert.equal(first.status, 202);
  legacy.headers['x-falcone-delivery'] = 'replay';
  assert.deepEqual(await f.post(hook.address, legacy, 1), first);
  const exchanged = f.signedV2(hook.secret);
  exchanged.headers['x-falcone-signature-v2'] = legacy.headers['x-falcone-signature'];
  assert.equal((await f.post(hook.address, exchanged)).status, 401);
  delete exchanged.headers['x-falcone-signature-v2'];
  exchanged.headers['x-falcone-signature'] = v2.headers['x-falcone-signature-v2'];
  assert.equal((await f.post(hook.address, exchanged)).status, 401);
  // Moving the delimiter from an id containing a dot into the body preserves the signed
  // bytes, but cannot create another valid JSON-object delivery.
  const dotted = f.signedV2(hook.secret, undefined, 'prefix.suffix');
  dotted.headers['x-falcone-delivery'] = 'prefix'; dotted.body = 'suffix.' + dotted.body;
  assert.equal((await f.post(hook.address, dotted)).status, 400);
  assert.equal(f.runs.size, 1);
});

for (const mode of ['quota', 'claim-failure', 'locator-failure', 'timeout']) {
  pgTest(`Legacy digest recovery under another id after ${mode} starts one run`, async t => {
    const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
    const request = f.signed(hook.secret);
    f.mode(mode);
    assert.notEqual((await f.post(hook.address, request)).status, 202);
    f.mode(undefined); request.headers['x-falcone-delivery'] = 'recovery';
    const recovered = await f.post(hook.address, request, 1);
    assert.equal(recovered.status, 202);
    request.headers['x-falcone-delivery'] = 'third';
    assert.deepEqual(await f.post(hook.address, request), recovered);
    assert.equal(f.runs.size, 1);
  });
}

pgTest('A rejected input does not reserve a legacy digest and cleanup removes digest records', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const request = f.signed(hook.secret, '{}');
  assert.equal((await f.post(hook.address, request)).status, 400);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '0');
  await f.publish('flow', { ...definition, inputs: {} });
  request.headers['x-falcone-delivery'] = 'valid-now';
  assert.equal((await f.post(hook.address, request, 1)).status, 202);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '1');
  f.advance(31 * 86400000); await f.hooks[1].prune();
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '0');
  assert.equal((await f.post(hook.address, f.signed(hook.secret, '{}'))).status, 202);
  await f.publish('flow', { ...definition, triggers: [] });
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '0');
});

pgTest('Both forms accept rotated secrets and legacy digest identity ignores signature spelling and secret', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const rotated = await f.hooks[0].manage({ identity: f.identity, flowId: 'flow', hookId: hook.address.split('/').at(-1), action: 'rotate' });
  const first = await f.post(hook.address, f.signed(hook.secret));
  const newer = f.signed(rotated.secret, undefined, 'new-secret');
  newer.headers['x-falcone-signature'] = newer.headers['x-falcone-signature'].toUpperCase();
  assert.deepEqual(await f.post(hook.address, newer, 1), first);
  for (const [id, secret] of [['old-v2', hook.secret], ['new-v2', rotated.secret]]) {
    assert.equal((await f.post(hook.address, f.signedV2(secret, undefined, id))).status, 202);
  }
  assert.equal(f.runs.size, 3);
  f.advance(600000);
  assert.equal((await f.post(hook.address, f.signedV2(hook.secret, undefined, 'expired'))).status, 401);
  assert.equal((await f.post(hook.address, f.signedV2(rotated.secret, undefined, 'current'))).status, 202);
});

pgTest('A fresh retry digest survives the original delivery retention boundary until its timestamp expires', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  const first = await f.post(hook.address, f.signed(hook.secret));
  f.advance(30 * 86400000 - 1000);
  const retry = f.signed(hook.secret);
  assert.deepEqual(await f.post(hook.address, retry), first);
  f.advance(2000); await f.hooks[1].prune();
  retry.headers['x-falcone-delivery'] = 'captured-near-expiry';
  assert.deepEqual(await f.post(hook.address, retry, 1), first);
  assert.equal(f.runs.size, 1);
  f.advance(300000); await f.hooks[0].prune();
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '0');
});

pgTest('A hook rate refusal reserves no digest and can recover under another legacy id', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  for (let i = 0; i < 60; i++) assert.equal((await f.post(hook.address, f.signedV2(hook.secret, undefined, `fill-${i}`))).status, 202);
  const request = f.signed(hook.secret, '{"message":"rate refusal"}', 'limited');
  assert.equal((await f.post(hook.address, request, 1)).status, 429);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '1');
  f.advance(60001); request.headers['x-falcone-delivery'] = 'allowed';
  const recovered = await f.post(hook.address, request, 1);
  assert.equal(recovered.status, 202);
  request.headers['x-falcone-delivery'] = 'replay';
  assert.deepEqual(await f.post(hook.address, request), recovered);
  assert.equal(f.runs.size, 61);
});

pgTest('Tenant purge removes digest records along with their hooks', async t => {
  const { purgeTenant } = await import('../../apps/control-plane/tenant-store.mjs');
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  assert.equal((await f.post(hook.address, f.signed(hook.secret))).status, 202);
  await f.pools[0].query('CREATE TABLE workspaces (id text PRIMARY KEY, tenant_id text)');
  await f.pools[0].query('INSERT INTO workspaces VALUES ($1,$2)', [f.identity.workspaceId, f.identity.tenantId]);
  await f.pools[0].query('CREATE TABLE tenants (id text PRIMARY KEY)');
  await f.pools[0].query('INSERT INTO tenants VALUES ($1)', [f.identity.tenantId]);
  await purgeTenant(f.pools[0], f.identity.tenantId);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '0');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_public_hooks')).rows[0].count, '0');
});

pgTest('An accepted v2 delivery takes precedence over an interrupted digest reservation for legacy replay', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  f.mode('claim-failure');
  assert.equal((await f.post(hook.address, f.signedV2(hook.secret, undefined, 'pending'))).status, 500);
  f.mode(undefined);
  const both = f.signedV2(hook.secret, undefined, 'accepted');
  both.headers['x-falcone-signature'] = f.signed(hook.secret).headers['x-falcone-signature'];
  const accepted = await f.post(hook.address, both, 1);
  assert.equal(accepted.status, 202);
  const replay = f.signed(hook.secret, undefined, 'legacy-replay');
  assert.deepEqual(await f.post(hook.address, replay), accepted);
  assert.equal(f.runs.size, 2);
});

pgTest('A failed digest insert leaves no pending delivery to start separately on retry', async t => {
  const f = await fixture(t), hook = (await f.publish()).triggers.webhooks[0];
  await f.pools[0].query(`CREATE FUNCTION reject_hook_digest() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Digest persistence interrupted'; END $$`);
  await f.pools[0].query(`CREATE TRIGGER reject_hook_digest BEFORE INSERT ON flow_hook_digests
    FOR EACH ROW EXECUTE FUNCTION reject_hook_digest()`);
  const request = f.signed(hook.secret);
  assert.notEqual((await f.post(hook.address, request)).status, 202);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_deliveries')).rows[0].count, '0');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_hook_digests')).rows[0].count, '0');
  assert.equal(f.runs.size, 0);
  await f.pools[0].query('DROP TRIGGER reject_hook_digest ON flow_hook_digests');
  request.headers['x-falcone-delivery'] = 'another-id';
  const recovered = await f.post(hook.address, request, 1);
  assert.equal(recovered.status, 202);
  assert.deepEqual(await f.post(hook.address, f.signed(hook.secret)), recovered);
  assert.equal(f.runs.size, 1);
});
