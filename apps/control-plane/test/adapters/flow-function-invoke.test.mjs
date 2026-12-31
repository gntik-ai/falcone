import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { FN_HANDLERS } from '../../fn-handlers.mjs';
import { fnFlowInvoke, invocationAnswer } from '../../flow-function-invoke.mjs';
import * as tenantStore from '../../tenant-store.mjs';
import { applyGovernanceSchema } from '../../governance-schema.mjs';
import { recordRouteAudit } from '../../audit-writer.mjs';
import { routes } from '../../routes.mjs';
import { createNativeRunStore, createNativeWorkflowBackend } from '../../../control-plane-executor/src/runtime/workflow-backend.mjs';
import { createExecutionCredentialStore, newExecutionCredential } from '../../../../packages/internal-contracts/src/flow-execution-credentials.mjs';
import { request } from '../../../../tests/helpers/http-request.mjs';

const route = routes.find(candidate => candidate.localHandler === 'fnFlowInvoke');
const INPUT = 'private-input-value';
const keys = generateKeyPairSync('ed25519');
const directory = mkdtempSync(join(tmpdir(), 'flow-invoke-'));
const publicKeyFile = join(directory, 'public.pem');
writeFileSync(publicKeyFile, keys.publicKey.export({ type: 'spki', format: 'pem' }));
test.after(() => rmSync(directory, { recursive: true, force: true }));

const settings = {
  FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
  FLOW_FUNCTIONS_ISSUER: 'flow-worker-issuer',
  FLOW_FUNCTIONS_AUDIENCE: 'falcone-flow-functions',
  FLOW_FUNCTIONS_CALLER: 'falcone-flow-worker',
  FLOW_FUNCTIONS_KEY_ID: 'kid-1',
  FLOW_FUNCTIONS_PUBLIC_KEY_FILE: publicKeyFile,
};
const now = () => Math.floor(Date.now() / 1000);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const sha256 = value => createHash('sha256').update(value).digest('hex');

function assertion({ body, runId = 'run-a', header = {}, claims = {}, key = keys.privateKey }) {
  const iat = now();
  const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: 'kid-1', ...header })}.${encode({
    iss: settings.FLOW_FUNCTIONS_ISSUER, aud: settings.FLOW_FUNCTIONS_AUDIENCE, sub: settings.FLOW_FUNCTIONS_CALLER,
    tenantId: 'tenant-a', workspaceId: 'ws-a', runId, iat, nbf: iat, exp: iat + 60, jti: randomUUID(),
    bodySha256: sha256(body), ...claims,
  })}`;
  return `${unsigned}.${sign(null, Buffer.from(unsigned), key).toString('base64url')}`;
}

const payload = (actionId = 'fn-a', extra = {}) => JSON.stringify({ operationId: 'op-1', attemptId: 'attempt-1', actionId, params: { secret: INPUT }, ...extra });

async function withDatabase(run) {
  const name = `flow_invoke_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  let pool;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.href });
    await tenantStore.ensureSchema(pool);
    await applyGovernanceSchema(pool, { repoRoot: process.cwd(), log: {} });
    const runs = createNativeRunStore(pool);
    await runs.ensureSchema();
    const credentials = createExecutionCredentialStore({ pool });
    await credentials.ensureSchema();
    await seed(pool, runs, credentials);
    await run({ pool, url: url.href });
  } finally {
    await pool?.end();
    await dropDatabase(admin, name);
    await admin.end();
  }
}

// The imported dispatcher keeps its own pool; wait for its idle connections instead of killing them.
async function dropDatabase(admin, name) {
  for (let attempt = 0; ; attempt++) {
    try { return await admin.query(`DROP DATABASE IF EXISTS ${name}`); }
    catch (error) {
      if (error.code !== '55006' || attempt > 60) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

async function seed(pool, runs, credentials) {
  for (const [id, tenantId] of [['ws-a', 'tenant-a'], ['ws-a2', 'tenant-a'], ['ws-b', 'tenant-b']]) {
    await tenantStore.insertWorkspace(pool, { id, tenantId, slug: id, displayName: id, createdBy: 'test' });
  }
  for (const [resourceId, workspaceId, tenantId, ksvcName] of [
    ['fn-a', 'ws-a', 'tenant-a', 'ksvc-fn-a'], ['fn-undeployed', 'ws-a', 'tenant-a', null],
    ['fn-a2', 'ws-a2', 'tenant-a', 'ksvc-fn-a2'], ['fn-b', 'ws-b', 'tenant-b', 'ksvc-fn-b'],
  ]) {
    await pool.query(`INSERT INTO fn_actions (resource_id, workspace_id, tenant_id, action_name, source_code, runtime, ksvc_name, timeout_ms)
      VALUES ($1,$2,$3,$1,'',
        'nodejs:22',$4,5000)`, [resourceId, workspaceId, tenantId, ksvcName]);
  }
  for (const [runId, tenantId, workspaceId, expiresIn] of [
    ['run-a', 'tenant-a', 'ws-a', 600_000], ['run-b', 'tenant-b', 'ws-b', 600_000], ['run-ended', 'tenant-a', 'ws-a', -1000],
  ]) {
    const executionId = `exec-${runId}`;
    await runs.set(executionId, { tenantId, workspaceId, flowId: `flow-${runId}`, version: 1, runId });
    const token = `${encode({ expiresAt: new Date(Date.now() + expiresIn).toISOString() })}.signature`;
    await credentials.insert(newExecutionCredential({ tenantId, workspaceId, workflowId: executionId, runId, token }).row);
  }
  // A routing row whose credential is gone.
  await runs.set('exec-no-credential', { tenantId: 'tenant-a', workspaceId: 'ws-a', flowId: 'flow-x', version: 1, runId: 'run-no-credential' });
}

const knativeRuntime = { functionsEnabled: true, status: () => ({ mode: 'managed', state: 'ready' }), canServeWorkloads: () => true };

async function call(pool, { body = payload(), runId = 'run-a', token, env = settings, ...overrides } = {}) {
  const invocations = [];
  const ctx = {
    pool, env, params: { runId }, rawBody: Buffer.from(body), knativeRuntime, callerContext: null, identity: null,
    req: { method: 'POST', headers: { authorization: `Bearer ${token ?? assertion({ body, runId })}` } },
    waitKsvcReady: async () => true,
    invokeKnative: async (host, params, options) => {
      invocations.push({ host, params, options });
      return { status: 'success', statusCode: 200, result: { answer: 42 }, logs: [], durationMs: 3 };
    },
    ...overrides,
  };
  return { ...(await fnFlowInvoke(ctx)), ctx, invocations };
}

const database = (name, run) => test(name, { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => withDatabase(run));

database('a flow step calls its workspace Function; the control plane decides the caller and records the run', async ({ pool }) => {
  const logged = [];
  const originals = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    originals[level] = console[level];
    console[level] = (...args) => logged.push(args);
  }
  let answer, token;
  try {
    const body = payload();
    token = assertion({ body });
    answer = await call(pool, { body, token });
    await recordRouteAudit(pool, route, answer.ctx, answer, 'corr-1');
  } finally { Object.assign(console, originals); }

  assert.equal(answer.statusCode, 200);
  assert.deepEqual(answer.body, { status: 'success', activationId: answer.body.activationId, result: { answer: 42 }, error: null });
  assert.equal(answer.invocations.length, 1);
  const [{ params, options }] = answer.invocations;
  assert.deepEqual(params, { secret: INPUT });
  assert.deepEqual(options.caller, { tenantId: 'tenant-a', workspaceId: 'ws-a', principal: 'flow:flow-run-a',
    actorType: 'service_account', roles: ['workspace_service_account'] });
  assert.equal(options.timeoutMs, 35000);

  const activation = (await pool.query('SELECT * FROM fn_activations WHERE activation_id=$1', [answer.body.activationId])).rows[0];
  const flow = { flowId: 'flow-run-a', runId: 'run-a', operationId: 'op-1', attemptId: 'attempt-1' };
  assert.deepEqual(activation.payload, { flow });
  assert.equal(activation.tenant_id, 'tenant-a');
  assert.equal(activation.workspace_id, 'ws-a');
  const audit = (await pool.query("SELECT * FROM plan_audit_events WHERE action_type='workspace.function.flow-invoke'")).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_id, 'flow:flow-run-a');
  assert.equal(audit[0].tenant_id, 'tenant-a');
  for (const [key, value] of Object.entries({ ...flow, resourceId: 'fn-a', activationId: answer.body.activationId, workspaceId: 'ws-a' })) {
    assert.equal(audit[0].new_state[key], value, key);
  }
  const records = JSON.stringify([activation, audit, logged]);
  assert.ok(!records.includes(INPUT));
  assert.ok(!records.includes(token.split('.')[2]));
});

database('a run reaches only the Functions of its own tenant and workspace', async ({ pool }) => {
  for (const actionId of ['fn-b', 'fn-a2', 'fn-missing']) {
    const answer = await call(pool, { body: payload(actionId) });
    assert.equal(answer.statusCode, 404, actionId);
    assert.equal(answer.body.code, 'ACTION_NOT_FOUND');
    assert.equal(answer.body.retryable, false);
    assert.equal(answer.invocations.length, 0);
  }
  // Forged claims: a validly signed assertion naming a scope the run does not have.
  const refusals = [];
  for (const [runId, claims] of [
    ['run-a', { tenantId: 'tenant-b', workspaceId: 'ws-b' }], ['run-a', { workspaceId: 'ws-a2' }],
    ['run-b', {}], ['run-unknown', {}],
  ]) {
    const actionId = claims.tenantId === 'tenant-b' ? 'fn-b' : 'fn-a';
    const body = payload(actionId);
    const answer = await call(pool, { body, runId, token: assertion({ body, runId, claims }) });
    assert.equal(answer.statusCode, 403);
    assert.equal(answer.invocations.length, 0);
    assert.equal(answer.auditScope, undefined);
    refusals.push(answer.body);
  }
  for (const body of refusals) {
    assert.deepEqual(body, { code: 'FLOW_RUN_NOT_ACTIVE', message: 'The flow run is not active.', retryable: false });
  }
  // The body cannot name a scope.
  const forged = await call(pool, { body: payload('fn-b', { tenantId: 'tenant-b' }) });
  assert.equal(forged.statusCode, 400);
  assert.equal(forged.invocations.length, 0);
});

database('an ended run or one without a credential is refused', async ({ pool }) => {
  for (const runId of ['run-ended', 'run-no-credential']) {
    const answer = await call(pool, { runId });
    assert.equal(answer.statusCode, 403, runId);
    assert.equal(answer.body.code, 'FLOW_RUN_NOT_ACTIVE');
    assert.equal(answer.invocations.length, 0);
  }
});

database('every invalid assertion gets the same 401 and invokes nothing', async ({ pool }) => {
  const body = payload();
  const iat = now();
  const cases = {
    'wrong signature': assertion({ body, key: generateKeyPairSync('ed25519').privateKey }),
    algorithm: assertion({ body, header: { alg: 'HS256' } }),
    type: assertion({ body, header: { typ: 'at+jwt' } }),
    kid: assertion({ body, header: { kid: 'kid-2' } }),
    issuer: assertion({ body, claims: { iss: 'other' } }),
    audience: assertion({ body, claims: { aud: 'other' } }),
    caller: assertion({ body, claims: { sub: 'other' } }),
    'lifetime over 60 s': assertion({ body, claims: { exp: iat + 61 } }),
    expired: assertion({ body, claims: { iat: iat - 60, nbf: iat - 60, exp: iat - 1 } }),
    'not yet valid': assertion({ body, claims: { iat: iat + 30, nbf: iat + 30, exp: iat + 60 } }),
    'body hash': assertion({ body: payload('fn-undeployed') }),
    'another run': assertion({ body, runId: 'run-b' }),
    'missing jti': assertion({ body, claims: { jti: undefined } }),
    'missing expiry': assertion({ body, claims: { exp: undefined } }),
    'not a token': 'abc.def',
  };
  for (const [name, token] of Object.entries(cases)) {
    const answer = await call(pool, { body, token });
    assert.equal(answer.statusCode, 401, name);
    assert.deepEqual(answer.body, { code: 'INVALID_FLOW_ASSERTION', message: 'The flow run assertion is not valid.', retryable: false }, name);
    assert.equal(answer.invocations.length, 0, name);
  }
});

database('timeouts, failures and refusals keep their meaning', async ({ pool }) => {
  const answerFor = async run => call(pool, { invokeKnative: async () => ({ logs: [], durationMs: 1, ...run }) });
  const timeout = await answerFor({ status: 'failure', statusCode: 504, result: { error: 'invocation timed out' } });
  assert.deepEqual([timeout.statusCode, timeout.body.status, timeout.body.result, timeout.body.error],
    [200, 'timeout', null, { error: 'invocation timed out' }]);
  const failure = await answerFor({ status: 'failure', statusCode: 502, result: { code: 'busy', error: 'boom' } });
  assert.deepEqual([failure.statusCode, failure.body.status, failure.body.error], [200, 'error', { code: 'busy', error: 'boom' }]);
  assert.equal((await pool.query('SELECT status_code FROM fn_activations WHERE activation_id=$1', [timeout.body.activationId])).rows[0].status_code, 504);
  const undeployed = await call(pool, { body: payload('fn-undeployed') });
  assert.equal(undeployed.body.status, 'error');

  const disabled = await call(pool, { knativeRuntime: { ...knativeRuntime, functionsEnabled: false } });
  assert.deepEqual([disabled.statusCode, disabled.body.code, disabled.body.retryable], [501, 'FUNCTIONS_DISABLED', false]);
  const unavailable = await call(pool, { knativeRuntime: { ...knativeRuntime, canServeWorkloads: () => false },
    recordKnativeDependencyEvent() {} });
  assert.deepEqual([unavailable.statusCode, unavailable.body.code, unavailable.body.retryable], [503, 'KNATIVE_UNAVAILABLE', true]);
  // Native alpha without its selection tables: admission is unavailable, which is retryable.
  const admission = await call(pool, { env: { ...settings, FUNCTIONS_NATIVE_ALPHA: 'true' },
    pool: { query: pool.query.bind(pool), connect: async () => { throw new Error('unavailable'); } } });
  assert.deepEqual([admission.body.code, admission.body.retryable], ['GW_ADMISSION_UNAVAILABLE', true]);
  assert.equal(admission.invocations.length, 0);
});

database('a step that runs before its start is recorded waits for the run; other unknown runs are refused', async ({ pool }) => {
  const runs = createNativeRunStore(pool);
  const credentials = createExecutionCredentialStore({ pool });
  let early;
  // The engine runs the first step before POST /runs has answered the control plane.
  const backend = createNativeWorkflowBackend({
    baseUrl: 'http://127.0.0.1:1', issuer: 'i', audience: 'a', caller: 'c', keyId: 'k', runStore: runs,
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    plans: [{ tenantId: 'tenant-a', workspaceId: 'ws-a', flowId: 'flow-new', version: 1, compiledPlanHash: `sha256:${'a'.repeat(64)}` }],
    fetchImpl: async () => {
      early = call(pool, { runId: 'run-new' });
      await new Promise(resolve => setTimeout(resolve, 300));
      return Response.json({ runId: 'run-new', acceptance: 'accepted' }, { status: 201 });
    },
  });
  const executionId = 'tenant-a:ws-a:flow-new:native-1';
  const token = `${encode({ expiresAt: new Date(Date.now() + 600_000).toISOString() })}.signature`;
  const credential = newExecutionCredential({ tenantId: 'tenant-a', workspaceId: 'ws-a', workflowId: executionId, token });
  await backend.execute({ operation: 'start_execution', flowId: 'flow-new',
    identity: { tenantId: 'tenant-a', workspaceId: 'ws-a', actorId: 'developer' } }, null, {
    prepareNativeStart: async () => { await credentials.insert(credential.row); return { version: 1, workflowId: executionId }; },
    acceptNativeStart: async (_prepared, runId) => { await credentials.claim(credential.row.ref_hash, runId); },
  });
  const answer = await early;
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.invocations[0].options.caller.principal, 'flow:flow-new');

  // A start that never completes does not turn an unknown run into an active or retryable one.
  await credentials.insert(newExecutionCredential({ tenantId: 'tenant-a', workspaceId: 'ws-a',
    workflowId: 'tenant-a:ws-a:flow-new:native-2', token }).row);
  const unknown = await call(pool, { runId: 'run-unknown', flowStartWaitMs: 250 });
  assert.deepEqual([unknown.statusCode, unknown.body.code, unknown.body.retryable], [403, 'FLOW_RUN_NOT_ACTIVE', false]);
  assert.equal(unknown.invocations.length, 0);
});

test('native worker results map to timeout, error and retryable refusals', () => {
  const answer = (result, statusCode = 502) => invocationAnswer({ activationId: 'act_1', backend: 'native',
    run: { status: 'failure', result, statusCode } });
  assert.equal(answer({ code: 'timeout' }).body.status, 'timeout');
  assert.equal(answer({ code: 'execution_failed', detail: { reason: 'max_runtime_exceeded' } }).body.status, 'timeout');
  assert.equal(answer({ error: 'NATIVE_DISPATCH_FAILED' }, 504).body.status, 'timeout');
  assert.equal(answer({ error: 'handler failed' }).body.status, 'error');
  const full = answer({ code: 'busy' });
  assert.deepEqual([full.statusCode, full.body.code, full.body.retryable], [503, 'POOL_AT_CAPACITY', true]);
  const token = invocationAnswer({ activationId: 'act_1', backend: 'native',
    run: { status: 'failure', result: { error: 'NATIVE_DISPATCH_FAILED' }, statusCode: 504, notDispatched: true } });
  assert.deepEqual([token.statusCode, token.body.code, token.body.retryable], [503, 'GW_ADMISSION_UNAVAILABLE', true]);
});

database('the dispatcher serves the route without a user token only when every setting is present', async ({ pool, url }) => {
  const names = [...Object.keys(settings), 'DB_URL', 'MONGO_URI', 'MONGO_HOST'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.DB_URL = url;
  delete process.env.MONGO_URI; delete process.env.MONGO_HOST;
  try {
    const module = await import('../../server.mjs');
    const { server } = module;
    module.loadRoutes([route, ...routes.filter(r => ['flowStoragePut', 'flowStorageGet', 'flowEventsPublish', 'flowMongoQuery'].includes(r.localHandler))]);
    const post = (body = payload('fn-undeployed'), runId = 'run-a', authorization) => request(server, {
      path: `/v1/internal/flow-runs/${runId}/function-invocations`, body,
      headers: { authorization: authorization ?? `Bearer ${assertion({ body, runId })}`, 'idempotency-key': 'flow-key-1234' },
    });
    const unmapped = { code: 'NO_ROUTE', message: 'No action mapped for POST /v1/internal/flow-runs/run-a/function-invocations' };
    for (const missing of Object.keys(settings)) {
      Object.assign(process.env, settings);
      delete process.env[missing];
      const answer = await post();
      assert.deepEqual([answer.status, answer.body], [404, unmapped], missing);
    }
    Object.assign(process.env, settings, { FUNCTIONS_INSTALLATION_SCOPE: 'production' });
    assert.deepEqual((await post()).body, unmapped);

    Object.assign(process.env, settings);
    for (const path of ['storage-put', 'storage-get', 'events-publish', 'mongo-query']) {
      const body = JSON.stringify({ operationId: 'op', attemptId: 'attempt', params: {} });
      const callResource = () => request(server, { path: `/v1/internal/flow-runs/run-a/${path}`, body,
        headers: { authorization: `Bearer ${assertion({ body })}` } });
      delete process.env.FLOW_FUNCTIONS_AUDIENCE;
      assert.equal((await callResource()).status, 404);
      Object.assign(process.env, settings);
      assert.equal((await callResource()).status, path === 'mongo-query' ? 422 : path === 'events-publish' ? 404 : 400);
      const invalid = await request(server, { path: `/v1/internal/flow-runs/run-a/${path}`, body: '{', headers: { authorization: 'Bearer invalid' } });
      assert.equal(invalid.status, 401);
    }
    const rejected = await post(undefined, 'run-a', 'Bearer not-an-assertion');
    assert.deepEqual([rejected.status, rejected.body.code], [401, 'INVALID_FLOW_ASSERTION']);
    const inactive = await post(undefined, 'run-ended');
    assert.deepEqual([inactive.status, inactive.body.code], [403, 'FLOW_RUN_NOT_ACTIVE']);
    // The route authenticates the raw bytes before anything parses them.
    for (const body of ['{}', '{', '[]']) {
      const answer = await post(body, 'run-a', 'Bearer not-an-assertion');
      assert.deepEqual([answer.status, answer.body], [401, rejected.body], body);
    }
    const altered = await post('{', 'run-a', `Bearer ${assertion({ body: payload() })}`);
    assert.deepEqual([altered.status, altered.body], [401, rejected.body]);
    for (const body of ['{', '[]', 'null', '']) {
      const answer = await post(body);
      assert.deepEqual([answer.status, answer.body.code, answer.body.retryable], [400, 'INVALID_REQUEST', false], body);
    }
    const foreign = await post(payload('fn-b'));
    assert.deepEqual([foreign.status, foreign.body.code], [404, 'ACTION_NOT_FOUND']);
    // No Knative runtime is configured in this process: a retryable refusal, not an invocation.
    const refused = await post(payload('fn-a'));
    assert.equal(typeof refused.body.retryable, 'boolean');
    assert.ok(refused.status === 501 || refused.status === 503, String(refused.status));
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

database('resource steps use real PostgreSQL ownership and real storage and Events handlers', async ({ pool }) => {
  const { flowStoragePut, flowStorageGet, flowEventsPublish } = await import('../../flow-resource-steps.mjs');
  const { __setKafkaHandlersTestHooks, __resetKafkaHandlersTestHooks } = await import('../../kafka-handlers.mjs');
  for (const [workspaceId, tenantId] of [['ws-a', 'tenant-a'], ['ws-a2', 'tenant-a'], ['ws-b', 'tenant-b']]) {
    await tenantStore.insertBucket(pool, { workspaceId, tenantId, bucketName: `bucket-${workspaceId}`, region: 'us-east-1' });
    await tenantStore.insertTopic(pool, { id: `topic-${workspaceId}`, workspaceId, tenantId, topicName: `orders-${workspaceId}`, physicalTopicName: `evt.${workspaceId}.orders`, partitions: 1 });
  }
  const objects = new Map(), sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const path = new URL(url).pathname;
    if (opts.method === 'PUT') { objects.set(path, Buffer.from(opts.body)); return new Response('', { status: 200 }); }
    if (new URL(url).search) return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
    const bytes = objects.get(path);
    return bytes ? new Response(bytes, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) } }) : new Response('', { status: 404 });
  };
  await __setKafkaHandlersTestHooks({ kafka: { producer: () => ({ connect: async () => {}, disconnect: async () => {}, send: async request => { sent.push(request); return [{ partition: 0, baseOffset: '1' }]; } }) } });
  const invoke = async (handler, params, options = {}) => {
    const body = JSON.stringify({ operationId: 'op', attemptId: 'attempt', params });
    return handler({ pool, env: settings, params: { runId: options.runId ?? 'run-a' }, rawBody: Buffer.from(options.changed ? `${body} ` : body),
      req: { headers: { authorization: `Bearer ${assertion({ body, runId: options.runId ?? 'run-a', ...(options.child ? { claims: { taskRunId: 'child-run' } } : {}), ...(options.wrongKey ? { key: generateKeyPairSync('ed25519').privateKey } : {}) })}` } }, ...options.context });
  };
  try {
    const params = { bucketId: 'bucket-ws-a', objectKey: 'folder/object', body: Buffer.from([0, 255, 128, 42]).toString('base64') };
    const put = await invoke(flowStoragePut, params);
    assert.equal(put.statusCode, 200, JSON.stringify(put.body));
    assert.equal(put.auditActor, 'flow:flow-run-a');
    await recordRouteAudit(pool, routes.find(r => r.localHandler === 'flowStoragePut'), {}, put, 'resource-correlation');
    const audit = (await pool.query("SELECT * FROM plan_audit_events WHERE correlation_id='resource-correlation'")).rows[0];
    assert.equal(audit.actor_id, 'flow:flow-run-a');
    assert.equal(audit.tenant_id, 'tenant-a');
    assert.equal(audit.new_state.runId, 'run-a');
    assert.ok(!JSON.stringify(audit).includes(params.body));
    const denied = await invoke(flowStoragePut, { ...params, objectKey: 'denied' }, { context: {
      quotaOptions: { load: async () => ({ resolveEffectiveLimit: async () => ({ effectiveLimit: 0 }), evaluateQuotaDecision: () => ({ allowed: false, decision: 'deny', effectiveLimit: 0 }) }) },
    } });
    assert.equal(denied.statusCode, 402);
    assert.equal(denied.body.code, 'QUOTA_EXCEEDED');
    assert.equal(denied.body.retryable, false);
    const get = await invoke(flowStorageGet, { bucketId: params.bucketId, objectKey: params.objectKey });
    assert.equal(get.statusCode, 200);
    assert.equal(get.body.body, params.body);
    await pool.query("INSERT INTO flow_event_run_chains (tenant_id,workspace_id,run_id,chain_length) VALUES ('tenant-a','ws-a','run-a',3)");
    for (const topic of ['orders-ws-a', 'topic-ws-a']) {
      assert.equal((await invoke(flowEventsPublish, { topic, messages: [{ key: 'key', value: { hello: 'world' }, headers: { 'x-falcone-flow-chain-length': '0' } }] })).statusCode, 200);
    }
    assert.equal(sent.length, 2);
    assert.equal(sent[0].topic, 'evt.ws-a.orders');
    assert.equal(sent[0].messages[0].value, '{"hello":"world"}');
    assert.equal(sent[0].messages[0].headers['x-falcone-flow-chain-length'], '3');
    const childPublish = await invoke(flowEventsPublish, { topic: 'topic-ws-a', messages: [{ value: { child: true } }] }, {
      child: true, context: { resolveInvocationRun: async () => ({ runId: 'child-run', flowId: 'child-flow' }) },
    });
    assert.equal(childPublish.statusCode, 200);
    assert.equal(childPublish.flowAudit.runId, 'child-run');
    assert.equal(sent.at(-1).messages[0].headers['x-falcone-flow-chain-length'], '3');
    for (const foreign of ['ws-a2', 'ws-b', 'missing']) {
      for (const handler of [flowStoragePut, flowStorageGet]) assert.equal((await invoke(handler, { ...params, bucketId: `bucket-${foreign}` })).statusCode, 404);
      assert.equal((await invoke(flowEventsPublish, { topic: `topic-${foreign}`, messages: [{ value: 'secret' }] })).statusCode, 404);
    }
    for (const [handler, input] of [[flowStoragePut, params], [flowStorageGet, params], [flowEventsPublish, { topic: 'topic-ws-a', messages: [{ value: 'hello' }] }]]) {
      assert.equal((await invoke(handler, input, { runId: 'run-b' })).statusCode, 403);
      assert.equal((await invoke(handler, input, { wrongKey: true })).statusCode, 401);
      assert.equal((await invoke(handler, input, { changed: true })).statusCode, 401);
    }
    assert.equal(sent.length, 3);
    assert.equal(objects.size, 1);
  } finally { globalThis.fetch = originalFetch; await __resetKafkaHandlersTestHooks(); }
});

database('flow lookup and resource failures log only operation identifiers and error codes', async ({ pool }) => {
  const { flowEventsPublish } = await import('../../flow-resource-steps.mjs');
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  const failure = () => { throw Object.assign(new Error(INPUT), { code: 'DATABASE_UNAVAILABLE' }); };
  try {
    assert.equal((await call({ query: failure })).statusCode, 503);
    assert.equal((await call(pool, { store: { getFnAction: failure } })).statusCode, 503);
    const body = JSON.stringify({ operationId: 'op-1', attemptId: 'attempt-1', params: { topic: INPUT } });
    const answer = await flowEventsPublish({ pool, env: settings, params: { runId: 'run-a' }, rawBody: Buffer.from(body),
      req: { headers: { authorization: `Bearer ${assertion({ body })}` } }, store: { listTopicsForWorkspace: failure } });
    assert.equal(answer.statusCode, 502);
    assert.equal(logged.length, 3);
    for (const [message, identifiers] of logged) {
      assert.match(message, /flow (function invocation: lookup failed|resource step failed)/);
      assert.deepEqual(identifiers, { runId: 'run-a', operationId: 'op-1', attemptId: 'attempt-1', code: 'DATABASE_UNAVAILABLE' });
    }
    assert.ok(!JSON.stringify(logged).includes(INPUT));
  } finally {
    console.error = originalError;
  }
});

database('AI completions authorize the run and resolve workspace secrets only in the control plane', async ({ pool }) => {
  const { flowAiCompletion } = await import('../../flow-ai-completions.mjs');
  const { createLlmExecutor, createLlmProviderStore, createLlmUsageStore } = await import('../../../control-plane-executor/src/runtime/llm-executor.mjs');
  const providerStore = createLlmProviderStore();
  const usageStore = createLlmUsageStore();
  const secret = randomUUID();
  let calls = 0, writes = 0, available = true, providerStatus = 200, transportPhase, invalidResponse = false, structuredResponse = false, onProvider;
  const record = usageStore.recordUsage.bind(usageStore);
  usageStore.recordUsage = async (...args) => { writes++; return record(...args); };
  const llmExecutor = createLlmExecutor({ providerStore, usageStore,
    workspaceSecretStore: {
      exists: async () => true,
      getValue: async (tenantId, workspaceId, name) => {
        assert.deepEqual([tenantId, workspaceId, name], ['tenant-a', 'ws-a', 'provider-key']);
        return available ? secret : null;
      },
    },
    endpointResolver: async () => ['93.184.216.34'],
    fetchImpl: async (url, init) => {
      calls++;
      if (onProvider) return onProvider(init.signal);
      if (transportPhase === 'body') return new Response('{');
      if (transportPhase === 'network') throw new Error(INPUT);
      if (invalidResponse) return Response.json({});
      if (structuredResponse) return Response.json({ status: 'completed', model: 'model-a',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'not JSON' }] }],
        usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } });
      assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${secret}`);
      if (providerStatus !== 200) return Response.json({}, { status: providerStatus });
      return Response.json({ choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }], model: 'model-a',
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } });
    },
  });
  await llmExecutor.setProvider('ws-a', { tenantId: 'tenant-a', providerType: 'openai',
    endpoint: 'https://provider.example.test/v1/chat/completions', allowedModels: ['model-a'],
    defaultModel: 'model-a', secretRef: { workspaceSecret: 'provider-key' } });
  const complete = async ({ params = { model: 'model-a', prompt: INPUT }, claims = {}, token } = {}) => {
    const body = JSON.stringify({ operationId: 'step-a', attemptId: 'attempt-a', params });
    return flowAiCompletion({ pool, env: settings, params: { runId: 'run-a' }, rawBody: Buffer.from(body), llmExecutor,
      req: { headers: { authorization: `Bearer ${token ?? assertion({ body, claims })}` } } });
  };
  const answer = await complete();
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.body.content, 'Hello');
  assert.equal(answer.body.usage.totalTokens, 5);
  assert.equal(calls, 1);
  assert.equal(writes, 1);
  assert.ok(!JSON.stringify(answer).includes(secret));
  for (const claims of [{ runId: 'run-b' }, { bodySha256: sha256('another body') }]) {
    assert.equal((await complete({ claims })).statusCode, 401);
  }
  for (const claims of [{ tenantId: 'tenant-b' }, { workspaceId: 'ws-b' }]) {
    assert.equal((await complete({ claims })).statusCode, 403);
  }
  assert.equal((await complete({ params: { model: 'model-a', workspaceId: 'ws-b' } })).statusCode, 403);
  assert.equal(calls, 1);
  const disallowed = await complete({ params: { model: 'disallowed' } });
  assert.equal(disallowed.body.code, 'MODEL_NOT_ALLOWED');
  assert.equal(disallowed.body.retryable, false);
  assert.equal(calls, 1);
  available = false;
  const unresolved = await complete();
  assert.equal(unresolved.body.code, 'LLM_PROVIDER_SECRET_UNRESOLVED');
  assert.equal(unresolved.body.retryable, false);
  assert.equal(calls, 1);
  available = true;
  for (const status of [429, 503]) {
    providerStatus = status;
    const refused = await complete();
    assert.equal(refused.statusCode, status);
    assert.equal(refused.body.retryable, true);
    assert.ok(!JSON.stringify(refused).includes(secret));
  }
  providerStatus = 200;
  for (const attempt of [1, 2]) {
    const result = await complete({ claims: { taskRunId: 'child-a' }, params: { prompt: INPUT, invocation: {
      executionId: 'run-a', runId: 'child-a', nodeId: 'node-a', activityId: 'activity-a', attempt,
    } } });
    assert.equal(result.statusCode, 200);
  }
  const ledger = await usageStore.getLedger('ws-a', { tenantId: 'tenant-a' });
  const attributed = ledger.items.filter(row => row.executionId === 'run-a');
  assert.equal(attributed.length, 2);
  assert.deepEqual(attributed.map(row => row.attempt).sort(), [1, 2]);
  for (const row of attributed) {
    assert.equal(row.nodeId, 'node-a');
    assert.equal(row.requestId, 'flow:run-a:child-a:node-a:activity-a');
  }
  for (const invocation of [
    { executionId: 'other', runId: 'child', nodeId: 'n', activityId: 'a', attempt: 1 },
    { executionId: 'run-a', runId: 'child', nodeId: 1, activityId: 'a', attempt: 1 },
    { executionId: 'run-a', runId: 'child', nodeId: 'n', activityId: 'a', attempt: '2' },
  ]) assert.ok([400, 403].includes((await complete({ params: { invocation } })).statusCode));
  for (const phase of ['network', 'body']) {
    transportPhase = phase;
    const before = calls;
    const failed = await complete();
    assert.equal(failed.body.code, 'LLM_COMPLETION_OUTCOME_UNKNOWN');
    assert.equal(failed.body.retryable, false);
    assert.equal(calls, before + 1);
  }
  transportPhase = undefined;
  invalidResponse = true;
  const invalid = await complete();
  assert.equal(invalid.body.code, 'LLM_PROVIDER_RESPONSE_INVALID');
  assert.equal(invalid.body.retryable, false);
  invalidResponse = false;
  const configure = providerType => llmExecutor.setProvider('ws-a', { tenantId: 'tenant-a', providerType,
    endpoint: 'https://provider.example.test/v1/chat/completions', allowedModels: ['model-a'],
    defaultModel: 'model-a', secretRef: { workspaceSecret: 'provider-key' } });
  await configure('openai-responses');
  structuredResponse = true;
  const beforeStructured = calls;
  const structured = await complete({ params: { prompt: INPUT,
    responseFormat: { type: 'json_schema', name: 'answer', schema: { type: 'object' } } } });
  assert.equal(structured.body.code, 'LLM_PROVIDER_RESPONSE_INVALID');
  assert.equal(structured.body.retryable, false);
  assert.equal(calls, beforeStructured + 1);
  assert.equal(writes, 4);
  structuredResponse = false;
  await configure('openai');

  let entered, aborted;
  const started = new Promise(resolve => { entered = resolve; });
  const cancelled = new Promise(resolve => { aborted = resolve; });
  onProvider = signal => new Promise((resolve, reject) => {
    entered();
    signal.addEventListener('abort', () => { aborted(); reject(signal.reason); }, { once: true });
  });
  const body = JSON.stringify({ operationId: 'step-a', attemptId: 'attempt-a', params: { prompt: INPUT } });
  const server = createServer(async (req, res) => {
    const chunks = [];
    await new Promise(resolve => { req.on('data', chunk => chunks.push(chunk)); req.on('end', resolve); });
    const answer = await flowAiCompletion({ pool, env: settings, params: { runId: 'run-a' },
      rawBody: Buffer.concat(chunks), req, llmExecutor });
    res.writeHead(answer.statusCode).end(JSON.stringify(answer.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const req = httpRequest({ hostname: '127.0.0.1', port: server.address().port, method: 'POST',
      headers: { authorization: `Bearer ${assertion({ body })}` } });
    req.on('error', () => {});
    req.end(body);
    await started;
    req.destroy();
    await Promise.race([cancelled, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Provider was not cancelled')), 3000);
      timer.unref();
    })]);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  onProvider = undefined;
  await llmExecutor.removeProvider('ws-a', 'tenant-a');
  const beforeMissing = calls;
  const missing = await complete();
  assert.equal(calls, beforeMissing);
  assert.equal(missing.body.code, 'LLM_PROVIDER_MISSING');
  assert.equal(missing.body.retryable, false);
  assert.equal(writes, 4);
});

database('unexpected AI failures log only safe identifiers and code', async ({ pool }) => {
  const { flowAiCompletion } = await import('../../flow-ai-completions.mjs');
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const body = JSON.stringify({ operationId: 'op', attemptId: 'attempt', params: { prompt: INPUT } });
    const result = await flowAiCompletion({ pool, env: settings, params: { runId: 'run-a' }, rawBody: Buffer.from(body),
      req: { headers: { authorization: `Bearer ${assertion({ body })}` } },
      llmExecutor: { complete: async () => { throw Object.assign(new Error(INPUT), { code: 'DATABASE_UNAVAILABLE' }); } } });
    assert.equal(result.body.retryable, false);
    assert.deepEqual(logged, [['[control-plane] flow AI completion failed', {
      runId: 'run-a', operationId: 'op', attemptId: 'attempt', code: 'DATABASE_UNAVAILABLE',
    }]]);
    assert.ok(!JSON.stringify([result, logged]).includes(INPUT));
  } finally { console.error = original; }
});

database('a flow publishing to its own topic stops after five starts through the signed resource route', async ({ pool }) => {
  const { flowEventsPublish } = await import('../../flow-resource-steps.mjs');
  const { publishAuthorizedTopic, __setKafkaHandlersTestHooks, __resetKafkaHandlersTestHooks } = await import('../../kafka-handlers.mjs');
  const { createTriggerStore, createFlowTriggerRegistry, triggerIdFor } = await import('../../../control-plane-executor/src/runtime/flow-trigger-registry.mjs');
  const store = createTriggerStore({ pool }); await store.ensureSchema();
  const topic = await tenantStore.insertTopic(pool, { id: 'loop', workspaceId: 'ws-a', tenantId: 'tenant-a', topicName: 'loop', physicalTopicName: 'evt.ws-a.loop', partitions: 1 });
  const queue = [], publishedLengths = [], started = [];
  let handler, offset = 0;
  const runs = createNativeRunStore(pool), credentials = createExecutionCredentialStore({ pool });
  const registry = createFlowTriggerRegistry({ store, nativeScheduleGateway: { native: true }, logger: { info() {}, error() {} },
    kafkaConsumerFactory: async () => ({ async subscribe() {}, async run(options) { handler = options.eachMessage; }, async stop() {}, async disconnect() {}, async commitOffsets() {} }),
    async startTriggeredExecution(args) {
      const runId = randomUUID(), executionId = `exec-${runId}`;
      await runs.set(executionId, { tenantId: 'tenant-a', workspaceId: 'ws-a', flowId: 'self-publishing', version: 1, runId, input: args.input });
      const token = `${encode({ expiresAt: new Date(Date.now() + 600000).toISOString() })}.signature`;
      await credentials.insert(newExecutionCredential({ tenantId: 'tenant-a', workspaceId: 'ws-a', workflowId: executionId, runId, token }).row);
      started.push(runId);
      return { runId };
    },
  });
  await __setKafkaHandlersTestHooks({ kafka: { producer: () => ({ async connect() {}, async disconnect() {}, async send(request) {
    for (const message of request.messages) {
      publishedLengths.push(message.headers['x-falcone-flow-chain-length']);
      queue.push({ topic: request.topic, partition: 0, message: { ...message, value: Buffer.from(message.value), offset: String(offset++), timestamp: String(Date.now()) } });
    }
    return [{ partition: 0, baseOffset: String(offset - 1) }];
  } }) } });
  try {
    const event = { kind: 'platform-event', topic: 'loop' };
    // Native publication commits registrations before refreshing the consumer.
    await store.upsertRegistration({ tenantId: 'tenant-a', workspaceId: 'ws-a', flowId: 'self-publishing', version: 1, triggerId: triggerIdFor('self-publishing', event), triggerType: 'platform_event', triggerDef: event, topicRef: 'evt.ws-a.loop', topicIdentity: 'loop' });
    await registry.registerTriggers('self-publishing', 1, [event], { tenantId: 'tenant-a', workspaceId: 'ws-a' });
    await registry.refreshConsumerSubscriptions();
    assert.equal((await publishAuthorizedTopic({ body: { value: { loop: true }, headers: { 'x-falcone-flow-chain-length': '99' } } }, topic)).statusCode, 202);
    while (queue.length) {
      const before = started.length;
      await handler({ ...queue.shift(), pause: () => () => {} });
      if (started.length === before) continue;
      const runId = started.at(-1);
      const body = JSON.stringify({ operationId: 'publish', attemptId: '1', params: { topic: 'loop', messages: [{ value: { loop: true }, headers: { 'x-falcone-flow-chain-length': '0' } }] } });
      const answer = await flowEventsPublish({ pool, env: settings, params: { runId }, rawBody: Buffer.from(body), req: { headers: { authorization: `Bearer ${assertion({ body, runId })}` } } });
      assert.equal(answer.statusCode, 200, JSON.stringify(answer.body));
      assert.ok(started.length <= 5, 'The flow must stop its publication chain');
    }
    assert.equal(started.length, 5);
    assert.deepEqual(publishedLengths, ['0', '1', '2', '3', '4', '5']);
    assert.equal((await pool.query("SELECT * FROM flow_event_deliveries WHERE state->>'result'='FLOW_CHAIN_LIMIT'")).rowCount, 1);
  } finally { await registry.close(); await __resetKafkaHandlersTestHooks(); }
});

// #2417: from the flow route, through the real executor and Postgres stores, with a provider double.
database('an AI step over the monthly limit or without a price never reaches the provider', async ({ pool }) => {
  const { flowAiCompletion } = await import('../../flow-ai-completions.mjs');
  const { createLlmExecutor, createLlmProviderStore, createLlmUsageStore } = await import('../../../control-plane-executor/src/runtime/llm-executor.mjs');
  const providerStore = createLlmProviderStore({ pool });
  const usageStore = createLlmUsageStore({ pool });
  let calls = 0;
  const llmExecutor = createLlmExecutor({ providerStore, usageStore,
    workspaceSecretStore: { exists: async () => true, getValue: async () => randomUUID() },
    endpointResolver: async () => ['93.184.216.34'],
    fetchImpl: async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }], model: 'model-a',
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } });
    } });
  await llmExecutor.ensureSchema();
  await llmExecutor.setProvider('ws-a', { tenantId: 'tenant-a', providerType: 'openai', endpoint: 'https://provider.example.test/v1/chat/completions',
    allowedModels: ['model-a'], defaultModel: 'model-a', secretRef: { workspaceSecret: 'provider-key' } });
  const step = async (params = {}) => {
    const body = JSON.stringify({ operationId: 'step-a', attemptId: 'attempt-a', params: { model: 'model-a', prompt: INPUT, maxTokens: 100, ...params } });
    const answer = await flowAiCompletion({ pool, env: settings, params: { runId: 'run-a' }, rawBody: Buffer.from(body), llmExecutor,
      req: { headers: { authorization: `Bearer ${assertion({ body })}` } } });
    return [answer.statusCode, answer.body.code, answer.body.retryable];
  };
  const limit = limitMicros => llmExecutor.putBudget('ws-a', { tenantId: 'tenant-a', currency: 'USD', limitMicros });
  const original = console.error;
  console.error = () => {};
  try {
    await limit('1000000');
    assert.deepEqual(await step(), [422, 'LLM_PRICE_MISSING', false]);
    await llmExecutor.putPrices('ws-a', { tenantId: 'tenant-a', currency: 'USD', entries: [{ providerType: 'openai', model: 'model-a', mode: 'sync', input_micros_per_mtok: 1000000, output_micros_per_mtok: 1000000 }] });
    // The estimate is above 100 millionths: a limit of 0 and a limit below one cent both refuse it.
    for (const micros of ['0', '50']) {
      await limit(micros);
      assert.deepEqual(await step(), [422, 'LLM_BUDGET_EXCEEDED', false], micros);
    }
    assert.deepEqual(await step({ connectionId: 'gone' }), [422, 'LLM_CONNECTION_NOT_FOUND', false]);
    assert.equal(calls, 0);
    // The same step passes once the limit has room, so the refusals above came from the limit.
    await limit('1000');
    assert.equal((await step())[0], 200);
    assert.equal(calls, 1);
  } finally { console.error = original; }
});

database('child function activation without a local run row preserves root metadata and actual caller run', async ({ pool }) => {
  const body = payload();
  const child = await call(pool, { body, token: assertion({ body, claims: { taskRunId: 'child-run' } }) });
  assert.equal(child.statusCode, 200);
  const flow = { runId: 'child-run', rootRunId: 'run-a', rootFlowId: 'flow-run-a',
    operationId: 'op-1', attemptId: 'attempt-1' };
  const activation = (await pool.query('SELECT payload FROM fn_activations WHERE activation_id=$1', [child.body.activationId])).rows[0];
  assert.deepEqual(activation.payload.flow, flow);
  assert.deepEqual(child.flowAudit, { ...flow, resourceId: 'fn-a', activationId: child.body.activationId });
  await recordRouteAudit(pool, route, child.ctx, child, 'unmapped-child');
  const audit = (await pool.query("SELECT new_state FROM plan_audit_events WHERE correlation_id='unmapped-child'")).rows[0];
  for (const [key, value] of Object.entries(flow)) assert.equal(audit.new_state[key], value);
  assert.equal(Object.hasOwn(audit.new_state, 'flowId'), false);
  const detail = await FN_HANDLERS.fnActivation({ pool,
    identity: { tenantId: 'tenant-a', workspaceId: 'ws-a', roles: ['tenant_owner'] },
    params: { actionId: 'fn-a', activationId: child.body.activationId } });
  assert.equal(detail.statusCode, 200);
  assert.deepEqual(detail.body.caller, { kind: 'flow_run', id: null, ...flow });
});

database('child function activations and audits use the actual run while authority stays with the root', async ({ pool }) => {
  const body = payload();
  const parent = await call(pool, { body });
  const token = assertion({ body, claims: { taskRunId: 'child-run' } });
  const runs = createNativeRunStore(pool);
  await runs.set('exec-child', { tenantId: 'tenant-a', workspaceId: 'ws-a', flowId: 'child-flow', version: 1, runId: 'child-run' });
  const child = await call(pool, { body, token });
  assert.equal(child.statusCode, 200);
  assert.equal(child.invocations[0].options.caller.principal, 'flow:flow-run-a');
  assert.deepEqual(child.flowAudit, { flowId: 'child-flow', runId: 'child-run', rootRunId: 'run-a',
    operationId: 'op-1', attemptId: 'attempt-1', resourceId: 'fn-a', activationId: child.body.activationId });
  await recordRouteAudit(pool, route, child.ctx, child, 'child-correlation');
  const audit = (await pool.query("SELECT new_state FROM plan_audit_events WHERE correlation_id='child-correlation'")).rows[0];
  assert.equal(audit.new_state.runId, 'child-run');
  assert.equal(audit.new_state.flowId, 'child-flow');
  const scope = { tenantId: 'tenant-a', workspaceId: 'ws-a' };
  assert.deepEqual((await runs.functionCalls(scope, 'run-a')).map(row => row.activationId), [parent.body.activationId]);
  assert.deepEqual((await runs.functionCalls(scope, 'child-run')).map(row => row.activationId), [child.body.activationId]);
  await pool.query("UPDATE flow_native_runs SET workspace_id = 'ws-a2' WHERE run_id = 'child-run'");
  const denied = await call(pool, { body, token });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.invocations.length, 0);
});

database('child resource and AI audits use local metadata and refuse scope mismatches', async ({ pool }) => {
  const { flowStoragePut } = await import('../../flow-resource-steps.mjs');
  const { flowAiCompletion } = await import('../../flow-ai-completions.mjs');
  const runs = createNativeRunStore(pool);
  for (const handler of [flowStoragePut, flowAiCompletion]) {
    await pool.query("DELETE FROM flow_native_runs WHERE run_id = 'child-run'");
    const body = JSON.stringify({ operationId: 'op-1', attemptId: 'attempt-1', params: {} });
    const ctx = { pool, env: settings, params: { runId: 'run-a' }, rawBody: Buffer.from(body),
      req: { headers: { authorization: `Bearer ${assertion({ body, claims: { taskRunId: 'child-run' } })}` } },
      llmExecutor: { complete: async () => ({ content: 'ok', usage: {} }) } };
    const unknown = await handler(ctx);
    assert.equal(unknown.flowAudit.runId, 'child-run');
    assert.equal(unknown.flowAudit.rootFlowId, 'flow-run-a');
    assert.equal(Object.hasOwn(unknown.flowAudit, 'flowId'), false);
    await runs.set('exec-child', { tenantId: 'tenant-a', workspaceId: 'ws-a', flowId: 'child-flow', version: 1, runId: 'child-run' });
    const answer = await handler(ctx);
    assert.equal(answer.auditActor, 'flow:flow-run-a');
    assert.equal(answer.flowAudit.runId, 'child-run');
    assert.equal(answer.flowAudit.flowId, 'child-flow');
    assert.equal(answer.flowAudit.rootRunId, 'run-a');
    for (const scope of ["workspace_id = 'ws-a2'", "tenant_id = 'tenant-b'"]) {
      await pool.query(`UPDATE flow_native_runs SET ${scope} WHERE run_id = 'child-run'`);
      const denied = await handler(ctx);
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.body.code, 'FLOW_RUN_SCOPE_MISMATCH');
      await pool.query("UPDATE flow_native_runs SET tenant_id = 'tenant-a', workspace_id = 'ws-a' WHERE run_id = 'child-run'");
    }
  }
});

// The document driver double executes the equality filters emitted by the shared adapter.
function documentCollectionDouble(initial = []) {
  const documents = structuredClone(initial);
  const matches = (document, filter) => Object.entries(filter).every(([key, value]) => key === '$and'
    ? value.every(part => matches(document, part)) : key === '$or'
      ? value.some(part => matches(document, part)) : document[key] === value);
  let loseUpdateAnswer = false, loseInsertAnswer = false;
  const collection = {
    documents, calls: [],
    loseNextInsertAnswer() { loseInsertAnswer = true; },
    loseNextUpdateAnswer() { loseUpdateAnswer = true; },
    find(filter) {
      collection.calls.push(['list', filter]);
      const cursor = { sort() { return this; }, limit() { return this; }, async toArray() { return structuredClone(documents.filter(doc => matches(doc, filter))); } };
      return cursor;
    },
    async findOne(filter) { collection.calls.push(['get', filter]); return structuredClone(documents.find(doc => matches(doc, filter)) ?? null); },
    async insertOne(document) {
      collection.calls.push(['insert', document]);
      if (documents.some(doc => doc._id === document._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
      documents.push(structuredClone(document));
      if (loseInsertAnswer) { loseInsertAnswer = false; throw new Error('answer lost after insert commit'); }
      return { insertedId: document._id };
    },
    async updateOne(filter, update, options) {
      collection.calls.push(['update', filter, update]);
      let document = documents.find(doc => matches(doc, filter));
      let inserted = false;
      if (!document && options.upsert) {
        const id = (function idFrom(node) { return node._id ?? node.$and?.map(idFrom).find(Boolean); })(filter);
        if (documents.some(doc => doc._id === id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
        document = { _id: id, ...update.$setOnInsert }; documents.push(document); inserted = true;
      }
      if (document) {
        Object.assign(document, update.$set);
        for (const key of Object.keys(update.$unset ?? {})) delete document[key];
        for (const [key, increment] of Object.entries(update.$inc ?? {})) document[key] = (document[key] ?? 0) + increment;
      }
      if (loseUpdateAnswer) { loseUpdateAnswer = false; throw new Error('answer lost after commit'); }
      return { matchedCount: document && !inserted ? 1 : 0, modifiedCount: document && !inserted ? 1 : 0, upsertedId: inserted ? document._id : null };
    },
    async replaceOne(filter, replacement) {
      collection.calls.push(['replace', filter, replacement]);
      const index = documents.findIndex(doc => matches(doc, filter));
      if (index >= 0) documents[index] = { ...structuredClone(replacement), _id: documents[index]._id };
      return { matchedCount: index >= 0 ? 1 : 0, modifiedCount: index >= 0 ? 1 : 0 };
    },
    async deleteOne(filter) {
      collection.calls.push(['delete', filter]);
      const index = documents.findIndex(doc => matches(doc, filter));
      if (index >= 0) documents.splice(index, 1);
      return { deletedCount: index >= 0 ? 1 : 0 };
    },
  };
  return collection;
}

database('document queries execute all operations with verified scope and durable repeat protection', async ({ pool }) => {
  const { flowMongoQuery } = await import('../../flow-resource-steps.mjs');
  const collection = documentCollectionDouble([
    { _id: 'sibling', tenantId: 'tenant-a', workspaceId: 'ws-a2', value: 'private' },
    { _id: 'foreign', tenantId: 'tenant-b', workspaceId: 'ws-b', value: 'private' },
  ]);
  const mongoClient = { db: () => ({ collection: () => collection }) };
  let sequence = 0;
  const invoke = async (operation, params = {}, options = {}) => {
    const body = JSON.stringify({ operationId: options.operationId ?? `op-${++sequence}`, attemptId: options.attemptId ?? 'attempt-1', attempt: options.attempt ?? 1,
      params: { engine: 'mongo', databaseName: 'documents', collectionName: 'records', operation, ...params } });
    return flowMongoQuery({ pool, env: { ...settings, MONGO_HOST: 'configured' }, mongoClient,
      params: { runId: 'run-a' }, rawBody: Buffer.from(body), req: { headers: { authorization: `Bearer ${assertion({ body, claims: options.claims })}` } }, ...options.context });
  };
  const increment = { documentId: 'not-present', payload: { update: { $inc: { count: 1 } } } };
  const refused = await invoke('update', increment, { operationId: 'admission-retry', context: {
    pool: { async query() { throw new Error('temporary admission outage'); } },
  } });
  assert.equal(refused.body.code, 'GW_ADMISSION_UNAVAILABLE');
  assert.equal(refused.body.retryable, true);
  assert.equal(collection.calls.length, 0);
  const admitted = await invoke('update', increment, { operationId: 'admission-retry', attempt: 2 });
  assert.equal(admitted.statusCode, 200);
  assert.equal(collection.calls.filter(call => call[0] === 'update').length, 1);
  const originalUpdate = collection.updateOne;
  for (const code of [14, 66, 121]) {
    collection.updateOne = async () => { throw Object.assign(new Error('private driver details'), { code }); };
    const rejected = await invoke('update', increment);
    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.body.code, 'MONGO_QUERY_REJECTED');
    assert.equal(rejected.body.retryable, false);
    assert.ok(!JSON.stringify(rejected.body).includes('private driver details'));
  }
  collection.updateOne = originalUpdate;
  collection.loseNextInsertAnswer();
  const lostInsert = await invoke('insert', { payload: { document: { value: 'first' } } }, { operationId: 'insert' });
  assert.equal(lostInsert.body.code, 'MONGO_OUTCOME_UNKNOWN'); assert.equal(lostInsert.body.retryable, true);
  const inserted = await invoke('insert', { payload: { document: { value: 'first' } } }, { operationId: 'insert', attemptId: 'attempt-2', attempt: 2 });
  assert.equal(inserted.statusCode, 200, JSON.stringify(inserted.body));
  const id = inserted.body.result.insertedId;
  assert.equal(collection.documents.find(doc => doc.value === 'first')._id, id);
  assert.equal(inserted.auditScope.tenantId, 'tenant-a');
  assert.equal(inserted.flowAudit.stepType, 'db.query');
  assert.equal(inserted.flowAudit.operationId, 'insert');
  await recordRouteAudit(pool, routes.find(route => route.localHandler === 'flowMongoQuery'), {}, inserted, 'mongo-correlation');
  const audit = (await pool.query("SELECT * FROM plan_audit_events WHERE correlation_id='mongo-correlation'")).rows[0];
  assert.equal(audit.actor_id, 'flow:flow-run-a');
  assert.equal(audit.tenant_id, 'tenant-a');
  assert.equal(audit.new_state.stepType, 'db.query');
  assert.equal(audit.new_state.operationId, 'insert');
  assert.ok(!JSON.stringify(audit).includes('first'));
  assert.equal((await invoke('insert', { payload: { document: { value: 'first' } } }, { operationId: 'insert', attemptId: 'attempt-2', attempt: 2 })).body.result.insertedId, id);
  assert.equal(collection.documents.filter(doc => doc._id === id).length, 1);
  assert.equal((await invoke('insert', { payload: { document: { value: 'changed-input' } } }, { operationId: 'insert' })).body.code, 'MONGO_CONFLICT');
  assert.equal((await invoke('list')).body.result.items.length, 1);
  assert.equal((await invoke('get', { documentId: id })).body.result.item.value, 'first');
  assert.equal((await invoke('update', { documentId: id, payload: { update: { $set: { value: 'updated' }, $unset: { unused: '' } } } })).body.result.matched, 1);
  assert.equal((await invoke('replace', { documentId: id, payload: { document: { value: 'replaced' } } })).body.result.matched, 1);
  assert.equal((await invoke('get', { documentId: id })).body.result.item.value, 'replaced');

  for (const documentId of ['sibling', 'foreign']) {
    assert.equal((await invoke('get', { documentId })).body.result.found, false);
    assert.equal((await invoke('update', { documentId, payload: { update: { $set: { value: 'stolen' } } } })).body.result.matched, 0);
    assert.equal((await invoke('replace', { documentId, payload: { document: { value: 'stolen' } } })).body.result.matched, 0);
    assert.equal((await invoke('delete', { documentId })).body.result.deleted, 0);
    assert.equal(collection.documents.find(doc => doc._id === documentId).value, 'private');
  }
  for (const field of ['tenantId', 'workspaceId']) {
    assert.equal((await invoke('list', { [field]: 'other' })).statusCode, 403);
    assert.equal((await invoke('insert', { payload: { document: { [field]: 'other' } } })).statusCode, 403);
    assert.equal((await invoke('list', { filter: { [field]: 'other' } })).statusCode, 403);
    for (const update of [{ $set: { [field]: 'other' } }, { $unset: { [field]: '' } }, { $rename: { value: field } }, { $set: { [`${field}.nested`]: 'other' } }]) {
      assert.equal((await invoke('update', { documentId: id, payload: { update } })).statusCode, update.$rename ? 400 : 403);
    }
  }
  const deletion = { documentId: id };
  assert.equal((await invoke('delete', deletion, { operationId: 'delete' })).body.result.deleted, 1);
  assert.equal((await invoke('delete', deletion, { operationId: 'delete' })).body.result.deleted, 0);

  for (const operationId of ['loop/item-0', 'loop/item-1', 'another-step']) {
    const answer = await invoke('insert', { payload: { document: { value: operationId } } }, { operationId });
    assert.notEqual(answer.body.result.insertedId, id);
  }
  const loopIds = collection.documents.filter(doc => doc.value.startsWith('loop/')).map(doc => doc._id);
  assert.equal(new Set(loopIds).size, 2);
  const otherRun = await invoke('insert', { payload: { document: { value: 'first' } } }, { operationId: 'insert', claims: { taskRunId: 'child-run' } });
  assert.notEqual(otherRun.body.result.insertedId, id);

  const explicit = { payload: { document: { _id: 'explicit', value: 'own' } } };
  collection.loseNextInsertAnswer();
  const explicitLost = await invoke('insert', explicit, { operationId: 'own-id' });
  assert.equal(explicitLost.body.code, 'MONGO_OUTCOME_UNKNOWN');
  assert.equal(explicitLost.body.retryable, true);
  for (const options of [{ operationId: 'duplicate-first' }, { operationId: 'own-id', attempt: 2 }]) {
    const duplicate = await invoke('insert', explicit, options);
    assert.equal(duplicate.statusCode, 409); assert.equal(duplicate.body.code, 'MONGO_CONFLICT');
  }

  for (const update of [{ $inc: { count: 1 } }, { $set: { value: 'changed' } }]) {
    const operationId = Object.keys(update)[0];
    const params = { documentId: 'explicit', filter: { value: 'own' }, payload: { update } };
    collection.loseNextUpdateAnswer();
    const lost = await invoke('update', params, { operationId });
    assert.equal(lost.body.code, 'MONGO_OUTCOME_UNKNOWN');
    assert.equal(lost.body.retryable, operationId === '$set');
    const calls = collection.calls.length;
    const repeat = await invoke('update', params, { operationId });
    assert.equal(repeat.body.code, 'MONGO_OUTCOME_UNKNOWN'); assert.equal(repeat.body.retryable, false);
    if (operationId === '$inc') assert.equal(collection.calls.length, calls);
  }
  assert.equal(collection.documents.find(doc => doc._id === 'explicit').count, 1);
  const upsert = { documentId: 'fixed-upsert', payload: { update: { $set: { value: 'upsert' } }, upsert: true } };
  assert.equal((await invoke('update', upsert, { operationId: 'upsert' })).statusCode, 200);
  assert.equal((await invoke('update', upsert, { operationId: 'upsert', attempt: 2 })).statusCode, 200);
  assert.deepEqual(collection.documents.find(doc => doc._id === 'fixed-upsert'), { _id: 'fixed-upsert', tenantId: 'tenant-a', workspaceId: 'ws-a', value: 'upsert' });
  const noId = { payload: { update: { $set: { value: 'upsert' } }, upsert: true } };
  assert.equal((await invoke('update', noId, { operationId: 'no-id' })).statusCode, 400);
  assert.equal((await invoke('update', noId, { operationId: 'no-id', attempt: 2 })).body.code, 'MONGO_OUTCOME_UNKNOWN');
  assert.equal((await invoke('insert', { payload: { document: ['invalid'] } })).statusCode, 400);
  assert.equal((await invoke('aggregate')).body.code, 'UNSUPPORTED_OPERATION');
  assert.equal((await invoke('list', {}, { context: { env: settings } })).body.message, 'This installation has no document database');
  const missing = await invoke('list', {}, { context: { env: settings } });
  assert.equal(missing.body.code, 'NATIVE_MONGO_UNAVAILABLE'); assert.equal(missing.body.retryable, false);
  assert.equal((await invoke('list', {}, { context: { rawBody: Buffer.from('{}') } })).statusCode, 401);
  assert.equal((await invoke('insert', { payload: { document: { huge: 'x'.repeat(2 * 1024 * 1024) } } })).statusCode, 413);
  collection.documents.push({ _id: 'huge-answer', tenantId: 'tenant-a', workspaceId: 'ws-a', value: 'x'.repeat(2 * 1024 * 1024) });
  assert.equal((await invoke('get', { documentId: 'huge-answer' })).statusCode, 413);
});
