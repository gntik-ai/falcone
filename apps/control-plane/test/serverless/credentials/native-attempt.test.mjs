import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { nativeFixture, workerResult, identity, tokenResponse } from '../../../../../tests/support/native-dispatch-fixture.mjs';
import { buildNativeDispatch, createNativeDispatcher } from '../../../serverless-native-dispatch.mjs';
import { createNativeAttemptContext } from '../../../serverless/credentials/native-attempt.mjs';
import { createIssuer, verify, verifyNoHostOperation } from '../../../serverless/credentials/index.mjs';

function setup() {
  const { snapshot, context } = nativeFixture();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const input = { snapshot, ...context, scope: { tenantId: snapshot.revision.tenant_id,
    workspaceId: snapshot.revision.workspace_id, resourceId: snapshot.revision.function_id },
  pool_profile: context.credential.pool_profile };
  delete input.credential;
  let keyReads = 0;
  const configuration = { env: { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true' },
    audience: 'fixture-worker', maxLifetimeSeconds: 30, clock: () => 1800000000,
    keySource: { getSigningKey: () => { keyReads++; return { kid: 'test', key: privateKey }; } },
    keySet: new Map([['test', publicKey]]) };
  return { input, configuration, keyReads: () => keyReads };
}

test('empty pinned grants produce an unchanged adapter context with capped authenticated scope', async () => {
  for (const maximum of [30, 600]) {
    const s = setup();
    s.configuration.maxLifetimeSeconds = maximum;
    const result = await createNativeAttemptContext(s.input, s.configuration);
    assert.equal(result.verdict, 'accept');
    assert.deepEqual(result.stand_ins, ['caller-identity', 'authorization', 'quota-reservation']);
    const claims = result.context.credential;
    assert.deepEqual(claims.allowed_capabilities, []);
    assert.equal(claims.tenant, s.input.scope.tenantId);
    assert.equal(claims.workspace, s.input.scope.workspaceId);
    for (const [field, expected] of Object.entries({ pool_profile: s.input.pool_profile,
      revision: s.input.snapshot.revision.revision_id, activation: s.input.activation_id, attempt: s.input.attempt_id })) {
      assert.equal(claims[field], expected);
    }
    assert.equal(claims.exp, Math.min(1800000000 + maximum, Date.parse(s.input.deadline) / 1000));
    const envelope = buildNativeDispatch(s.input.snapshot, {}, result.context);
    assert.deepEqual(envelope.execute.credential, claims);
    assert.equal(s.keyReads(), 1);
  }
});

test('installation refusals and unmappable grants never access a key', async () => {
  for (const change of [{ FUNCTIONS_INSTALLATION_SCOPE: 'production' },
    { FUNCTIONS_INSTALLATION_SCOPE: undefined }, { FUNCTIONS_INSTALLATION_SCOPE: 'staging' },
    { FUNCTIONS_NATIVE_ALPHA: 'false' }]) {
    const s = setup();
    Object.assign(s.configuration.env, change);
    assert.deepEqual(await createNativeAttemptContext(s.input, s.configuration),
      { verdict: 'reject', reason: 'native-alpha-disabled' });
    assert.equal(s.keyReads(), 0);
  }
  const s = setup();
  s.input.snapshot.projection.grants = [{ arbitrary: 'nonempty' }];
  assert.deepEqual(await createNativeAttemptContext(s.input, s.configuration),
    { verdict: 'reject', reason: 'pinned-grant-without-v1-counterpart' });
  assert.equal(s.keyReads(), 0);
});

test('guest assertions cannot change scope and mismatched authorized scope refuses before signing', async () => {
  const s = setup();
  Object.assign(s.input, { body: { tenant: 'foreign' }, headers: { workspace: 'foreign' },
    parameters: { tenant: 'foreign', workspace: 'foreign' } });
  const result = await createNativeAttemptContext(s.input, s.configuration);
  assert.equal(result.context.credential.tenant, s.input.scope.tenantId);
  assert.equal(result.context.credential.workspace, s.input.scope.workspaceId);
  for (const field of ['tenantId', 'workspaceId', 'resourceId']) {
    const other = setup();
    other.input.scope[field] = 'foreign';
    assert.equal((await createNativeAttemptContext(other.input, other.configuration)).verdict, 'reject');
    assert.equal(other.keyReads(), 0);
  }
});

test('missing key, issuer refusal and verification failure return fixed reasons without context or logs', async t => {
  const logs = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args));
  for (const [change, reason] of [
    [{ keySource: { getSigningKey() { throw new Error('private-material-sentinel'); } } }, 'native-credential-issuance-failed'],
    [{ maxLifetimeSeconds: 0 }, 'native-credential-issuance-failed'],
    [{ keySet: new Map() }, 'native-credential-verification-failed'],
  ]) {
    const s = setup();
    assert.deepEqual(await createNativeAttemptContext(s.input, { ...s.configuration, ...change }), { verdict: 'reject', reason });
  }
  assert.deepEqual(logs, []);
});

test('public no-operation verification preserves bindings and cannot authorize any host operation', async () => {
  const s = setup();
  const authorization = { tenant: s.input.scope.tenantId, workspace: s.input.scope.workspaceId,
    pool_profile: s.input.pool_profile, revision: s.input.snapshot.revision.revision_id,
    activation: s.input.activation_id, attempt: s.input.attempt_id, audience: s.configuration.audience,
    attempt_deadline: Date.parse(s.input.deadline) / 1000, pinned_grants: [] };
  const issued = await createIssuer({ ...s.configuration, authenticateCaller: () => true,
    authorize: () => authorization, reserveContext: () => authorization })({
    serviceIdentity: {}, authorization: {}, quotaReservation: {}, lifetimeSeconds: 60 });
  assert.equal(issued.verdict, 'accept', issued.reason);
  const context = { ...authorization, now: s.configuration.clock(), max_lifetime_seconds: 30,
    attempt_state: 'active', holder: 'wasm-host-binding', presented_handle: 'handle',
    handle_registry: [{ handle: 'handle', attempt: s.input.attempt_id, state: 'active' }] };
  assert.equal(verifyNoHostOperation(issued.credential, context, s.configuration.keySet).verdict, 'accept');
  assert.equal(verify(issued.credential, context, s.configuration.keySet).verdict, 'reject');
  for (const change of [{ tenant: 'foreign' }, { workspace: 'foreign' }, { pool_profile: 'foreign' },
    { revision: 'foreign' }, { activation: 'foreign' }, { attempt: 'foreign' }, { audience: 'foreign' },
    { attempt_state: 'completed' }, { now: 1800000030 }, { attempt_deadline: 1800000001 },
    { max_lifetime_seconds: 1 }, { requested_capability: {} }, { presented_handle: 'foreign' }]) {
    assert.equal(verifyNoHostOperation(issued.credential, { ...context, ...change }, s.configuration.keySet).verdict, 'reject');
  }
  assert.equal(verifyNoHostOperation(`${issued.credential}x`, context, s.configuration.keySet).verdict, 'reject');
});

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const ajv = new Ajv2020({ strict: false });
ajv.addFormat('date-time', value => Number.isFinite(Date.parse(value)));
for (const file of load('../../../../../docs/contracts/worker-execution-api.manifest.json').files.filter(file => file.schema_id)) {
  ajv.addSchema(load(`../../../../../${file.path}`));
}
const grantsSchema = load('../../../../../docs/contracts/serverless/capability-grants/capability-grants.v1.schema.json');
if (!ajv.getSchema(grantsSchema.$id)) ajv.addSchema(grantsSchema);
const validClaims = ajv.getSchema('https://falcone.dev/contracts/serverless/execution-credential/v1/claims');
const validGrants = ajv.getSchema(grantsSchema.$id);
const validRequest = ajv.getSchema('urn:falcone:contracts:worker-execution-api:1:execute');

// The Python function world imports all four scoped interfaces.
const sampleGrants = [
  { family: 'storage', interface: 'falcone:host/storage@0.2.0', scope: { prefixes: ['alpha/', 'shared/'] } },
  { family: 'http', interface: 'falcone:host/http@0.2.0', scope: { hosts: ['api.example.invalid'] } },
  { family: 'event', interface: 'falcone:host/events@0.2.0', scope: { topics: ['alpha.created'] } },
  { family: 'workflow', interface: 'falcone:host/workflows@0.2.0', scope: { targets: ['alpha-flow'] } },
];

test('mapped capabilities validate unchanged v1 contracts and dispatch with unchanged 0.2.0 projection grants', async () => {
  const s = setup();
  const python = load('../../../../../docs/contracts/python-wasm/upstream/docs/contracts/language-profile-matrix.json').profiles.python;
  for (const grant of sampleGrants) assert.ok(python.evidence.januaryAlphaAllowance.imports.includes(grant.interface));
  s.input.snapshot.projection.grants = structuredClone(sampleGrants);
  const result = await createNativeAttemptContext(s.input, s.configuration);
  assert.equal(result.verdict, 'accept', result.reason);
  assert.equal(result.reason, null);
  const claims = result.context.credential;
  assert.equal(validClaims(claims), true, JSON.stringify(validClaims.errors));
  assert.equal(validGrants(claims.allowed_capabilities), true);
  assert.deepEqual(claims.allowed_capabilities, sampleGrants.map(grant => ({ ...grant,
    interface: grant.interface.replace('@0.2.0', '@0.1.0') })));
  const request = buildNativeDispatch(s.input.snapshot, {}, result.context).execute;
  assert.equal(validRequest(request), true, JSON.stringify(validRequest.errors));
  assert.deepEqual(request.projection.grants, sampleGrants);
  assert.deepEqual(s.input.snapshot.projection.grants, sampleGrants);
  // Worker scope intersection compares family and scope members across the two versions.
  for (const [family, field] of [['storage', 'prefixes'], ['http', 'hosts'], ['event', 'topics'], ['workflow', 'targets']]) {
    const projected = request.projection.grants.filter(grant => grant.family === family).flatMap(grant => grant.scope[field]);
    const allowed = claims.allowed_capabilities.filter(grant => grant.family === family).flatMap(grant => grant.scope[field]);
    const intersection = projected.filter(value => allowed.includes(value));
    assert.ok(intersection.length > 0);
    assert.deepEqual(intersection, projected);
  }
  assert.equal(s.keyReads(), 1);
});

test('invalid versions, families and scopes refuse before key access', async () => {
  for (const grant of [
    { ...sampleGrants[0], interface: 'falcone:host/storage@0.1.0' },
    { ...sampleGrants[0], family: 'unknown' },
    { ...sampleGrants[0], scope: { prefixes: ['*'] } },
    { ...sampleGrants[0], scope: { prefixes: ['alpha/'], hosts: ['extra.invalid'] } },
    { ...sampleGrants[0], extra: true },
  ]) {
    const s = setup();
    s.input.snapshot.projection.grants = [grant];
    assert.deepEqual(await createNativeAttemptContext(s.input, s.configuration),
      { verdict: 'reject', reason: 'pinned-grant-without-v1-counterpart' });
    assert.equal(s.keyReads(), 0);
  }
});

test('every mapped grant requires successful public signature verification', async () => {
  const s = setup();
  s.input.snapshot.projection.grants = structuredClone(sampleGrants);
  const publicKey = s.configuration.keySet.get('test');
  let verifications = 0;
  s.configuration.keySet = { get: () => ++verifications === 2 ? undefined : publicKey };
  assert.deepEqual(await createNativeAttemptContext(s.input, s.configuration),
    { verdict: 'reject', reason: 'native-credential-verification-failed' });
  assert.equal(verifications, sampleGrants.length);
});


test('native adapter transports mapped credentials and pinned projection unchanged', async () => {
  const s = setup();
  s.input.snapshot.projection.grants = structuredClone(sampleGrants);
  const result = await createNativeAttemptContext(s.input, s.configuration);
  assert.equal(result.verdict, 'accept');
  let workerCalls = 0;
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker.invalid/execute', identity,
    fetchImpl: async (url, options) => {
      if (url === identity.tokenUrl) return tokenResponse();
      workerCalls++;
      const request = JSON.parse(options.body);
      assert.equal(validRequest(request), true, JSON.stringify(validRequest.errors));
      assert.deepEqual(request.credential, result.context.credential);
      assert.deepEqual(request.projection.grants, sampleGrants);
      return Response.json(workerResult(request));
    } });
  const response = await invoke(s.input.snapshot, {}, result.context);
  assert.equal(response.status, 'success');
  assert.equal(workerCalls, 1);
});

for (const code of [null, 'ValueError']) test(`${code ?? 'unrelated exception'} preserves guest diagnostics`, async () => {
  const { snapshot, context } = nativeFixture();
  const message = code === 'ValueError' ? 'ValueError: HTTP_FAILED' : code ? `RuntimeError: ${code}` : 'ValueError: order 17 rejected: bank said HTTP_FAILED';
  const logs = ['Function print line', `Traceback (most recent call last):\n  File "handler.py", line 7, in main\n    raise error\n${message}`];
  const failure = { status: 500, code: 'execution_failed', message, detail: { reason: 'handler_failed' }, retryable: false };
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker.invalid/execute', identity,
    fetchImpl: async (url, options) => {
      if (url === identity.tokenUrl) return tokenResponse();
      const request = JSON.parse(options.body);
      const result = workerResult(request, failure);
      Object.assign(result, { status: 'failure', class: 'non_retryable', logs });
      return Response.json(result);
    } });
  const result = await invoke(snapshot, {}, context);
  assert.deepEqual(result.result, { error: message });
  assert.deepEqual(result.logs, logs);
  assert.equal(result.error.type, code ?? 'ValueError');
  assert.equal(result.error.line, 7);
  assert.deepEqual(result.error.worker, failure);
  assert.equal(result.error.message, message.slice(message.indexOf(': ') + 2));
});

// The worker answers with a fixed message; the handler's own message is only in its log line.
for (const [code, thrown] of [['HTTP_DENIED', 'Error: HTTP_DENIED'], ['HTTP_TIMEOUT', 'RuntimeError: HTTP_TIMEOUT'],
  ['HTTP_LIMIT', 'HTTP_LIMIT'], ['HTTP_FAILED', 'Error: HTTP_FAILED: private detail']]) test(`${code} is read from the worker's handler error line`, async () => {
  const { snapshot, context } = nativeFixture();
  // A line the Function printed itself comes before the worker's own and does not win.
  const logs = ['handler error: Error: HTTP_OTHER', `handler error: ${thrown}`];
  const failure = { status: 500, code: 'execution_failed', message: 'The execution failed.', detail: { reason: 'handler_failed' }, retryable: false };
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker.invalid/execute', identity,
    fetchImpl: async (url, options) => {
      if (url === identity.tokenUrl) return tokenResponse();
      const result = workerResult(JSON.parse(options.body), failure);
      Object.assign(result, { status: 'failure', class: 'non_retryable', logs });
      return Response.json(result);
    } });
  const result = await invoke(snapshot, {}, context);
  assert.equal(result.error.type, code);
  assert.equal(result.error.message, failure.message);
  assert.deepEqual(result.result, { error: failure.message });
  assert.deepEqual(result.logs, logs);
  assert.deepEqual(result.error.worker, failure);
});

// A printed line is not the failure when the handler did not fail that way.
for (const [name, reason, logs] of [
  ['another failure reason', 'guest_trapped', ['handler error: Error: HTTP_DENIED']],
  ['a later handler error line', 'handler_failed', ['handler error: Error: HTTP_DENIED', 'handler error: Error: order rejected']],
  ['a line without the worker prefix', 'handler_failed', ['Error: HTTP_DENIED']],
]) test(`${name} gives no HTTP code`, async () => {
  const { snapshot, context } = nativeFixture();
  const failure = { status: 500, code: 'execution_failed', message: 'The execution failed.', detail: { reason }, retryable: false };
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker.invalid/execute', identity,
    fetchImpl: async (url, options) => {
      if (url === identity.tokenUrl) return tokenResponse();
      const result = workerResult(JSON.parse(options.body), failure);
      Object.assign(result, { status: 'failure', class: 'non_retryable', logs });
      return Response.json(result);
    } });
  const result = await invoke(snapshot, {}, context);
  assert.equal(result.error.type, 'execution_failed');
});
