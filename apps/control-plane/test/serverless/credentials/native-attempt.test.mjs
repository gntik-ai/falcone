import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { nativeFixture } from '../../../../../tests/support/native-dispatch-fixture.mjs';
import { buildNativeDispatch } from '../../../serverless-native-dispatch.mjs';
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

test('installation refusals and nonempty grants never access a key', async () => {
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
    { verdict: 'reject', reason: 'host-grants-0.2.0-incompatible-with-credential-0.1.0' });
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
