import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createIssuer, verify } from '../../../serverless/credentials/index.mjs';
import { createMountedKeySource } from '../../../serverless/credentials/key-source.mjs';

const fixtures = JSON.parse(readFileSync(new URL('../../../../../docs/contracts/serverless/execution-credential/fixtures/v1-valid.json', import.meta.url)));
const invalid = JSON.parse(readFileSync(new URL('../../../../../docs/contracts/serverless/execution-credential/fixtures/v1-invalid.json', import.meta.url)));
const base = fixtures[0];
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function setup() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = new Map([['current', publicKey]]);
  const authorization = { ...base.context };
  const request = { serviceIdentity: 'authenticated-test-caller', authorization: 'authorized-test-context',
    quotaReservation: 'reserved-test-context', lifetimeSeconds: 10000 };
  const configuration = {
    authenticateCaller: async (identity) => identity === request.serviceIdentity ? { subject: 'dispatcher' } : null,
    authorize: async (_, context) => context === request.authorization ? authorization : null,
    reserveContext: async (_, context) => context === request.quotaReservation ? authorization : null,
    keySource: { getSigningKey: async () => ({ kid: 'current', key: privateKey }) },
    maxLifetimeSeconds: 60, clock: () => 1000,
  };
  const signed = (claims, kid = 'current') => {
    const input = `${encode({ alg: 'EdDSA', typ: 'JWT', kid })}.${encode(claims)}`;
    return `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
  };
  return { privateKey, keys, request, configuration, signed };
}

test('issuer caps lifetime, emits only contract claims and verifies the control operation', async () => {
  const s = setup();
  const result = await createIssuer(s.configuration)(s.request);
  assert.equal(result.verdict, 'accept');
  const verified = verify(result.credential, base.context, s.keys);
  assert.equal(verified.verdict, 'accept');
  assert.deepEqual(verified.claims, base.claims);
});

test('issuer refuses missing authentication, authorization and reservation before signing', async () => {
  for (const [field, reason] of [['serviceIdentity', 'unauthenticated-caller'], ['authorization', 'missing-authorization'], ['quotaReservation', 'missing-quota-reservation']]) {
    const s = setup();
    s.configuration.keySource.getSigningKey = () => assert.fail('must not access signing keys');
    const request = { ...s.request };
    delete request[field];
    assert.deepEqual(await createIssuer(s.configuration)(request), { verdict: 'reject', reason });
  }
});

test('public verification implements every prerequisite accepting and rejecting fixture', () => {
  const s = setup();
  for (const fixture of [...fixtures, ...invalid]) {
    const result = verify(s.signed(fixture.claims), fixture.context, s.keys);
    assert.deepEqual({ verdict: result.verdict, reason: result.reason }, fixture.expected, fixture.name);
  }
});

test('signature tampering and removed or unknown key IDs fail with distinct sanitized reasons', () => {
  const s = setup();
  const token = s.signed(base.claims);
  const parts = token.split('.');
  parts[1] = encode({ ...base.claims, tenant: 'tenant-b' });
  assert.equal(verify(parts.join('.'), base.context, s.keys).reason, 'invalid-signature');
  assert.equal(verify(s.signed(base.claims, 'unknown'), base.context, s.keys).reason, 'unknown-or-retired-key');
  s.keys.delete('current');
  assert.equal(verify(token, base.context, s.keys).reason, 'unknown-or-retired-key');
});

test('foreign objects, attempts and guest scope cannot extend verified grants', () => {
  const s = setup();
  const token = s.signed(base.claims);
  assert.equal(verify(token, base.context, s.keys).verdict, 'accept');
  const foreign = structuredClone(base.context.requested_capability);
  foreign.scope.prefixes = ['tenant-b/object-o2/'];
  for (const change of [{ requested_capability: foreign }, { attempt: 'attempt-y' },
    { guest_scope: { tenant: 'tenant-b' } }, { guest_scope: { workspace: 'workspace-b' } },
    { tenant: 'tenant-b' }, { workspace: 'workspace-b' }]) {
    assert.equal(verify(token, { ...base.context, ...change }, s.keys).verdict, 'reject');
  }
});

test('an operation is accepted only when its complete scoped grant is allowed', () => {
  const s = setup();
  const operation = structuredClone(base.context.requested_capability);
  operation.scope.prefixes = ['other-object/'];
  const context = { ...base.context, pinned_grants: [...base.context.pinned_grants, operation],
    requested_capability: operation };
  assert.equal(verify(s.signed(base.claims), context, s.keys).reason, 'requested-capability-not-allowed');
  const claims = { ...base.claims, allowed_capabilities: [...base.claims.allowed_capabilities, operation] };
  assert.equal(verify(s.signed(claims), context, s.keys).verdict, 'accept');
});

test('issuance rejects mismatched quota scope, malformed grants and invalid lifetime bounds', async () => {
  for (const change of [
    { maxLifetimeSeconds: 0 },
    { reserveContext: async () => ({ ...base.context, tenant: 'tenant-b' }) },
    { authorize: async () => ({ ...base.context, pinned_grants: [{ family: 'unrecognized' }] }) },
    { authorize: async () => ({ ...base.context, attempt_deadline: 999 }) },
  ]) {
    const s = setup();
    const issued = await createIssuer({ ...s.configuration, ...change })(s.request);
    assert.equal(issued.verdict, 'reject');
    assert.equal(issued.credential, undefined);
  }
});

test('verification refuses unsigned envelopes, private keys and malformed inputs', () => {
  const s = setup();
  for (const token of [null, '', 'not-a-credential', `${encode({ alg: 'none', kid: 'current', typ: 'JWT' })}.${encode(base.claims)}.eA`]) {
    assert.equal(verify(token, base.context, s.keys).verdict, 'reject');
  }
  assert.equal(verify(s.signed(base.claims), base.context, new Map([['current', s.privateKey]])).reason,
    'invalid-verification-key');
});

test('private key sentinel never appears in credentials, errors, exceptions or logs', async (t) => {
  const s = setup();
  const sentinel = s.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const logs = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args));
  const result = await createIssuer(s.configuration)(s.request);
  const errors = [verify(result.credential, { ...base.context, attempt: 'other' }, s.keys)];
  s.configuration.keySource.getSigningKey = () => { throw new Error(sentinel); };
  errors.push(await createIssuer(s.configuration)(s.request));
  s.configuration.authenticateCaller = () => { throw new Error(sentinel); };
  errors.push(await createIssuer(s.configuration)(s.request));
  await assert.rejects(createMountedKeySource({ path: '/nonexistent/credential-key' }).getSigningKey(),
    (error) => { errors.push(error.message); return error.message === 'Signing key unavailable'; });
  assert.ok(!JSON.stringify({ result, errors, logs }).includes(sentinel));
  assert.deepEqual(logs, []);
});
