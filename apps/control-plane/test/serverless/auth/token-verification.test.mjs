import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { config, identity, invoke, now, otherPair, token } from './fixtures.mjs';

async function denied(value, overrides) {
  const { response, calls } = await invoke(value, overrides);
  assert.equal(response.status, 401);
  assert.deepEqual(calls, []);
}

test('token-verification.test.mjs: valid RS256 token supplies verified identity', async () => {
  const { response, calls } = await invoke(`Bearer ${token()}`);
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [identity]);
});

for (const [name, changes] of [
  ['expires now', { exp: now }], ['expired', { exp: now - 1 }],
  ['not yet valid', { nbf: now + 1 }], ['wrong issuer', { iss: 'https://evil.invalid/realms/platform-example' }],
  ['wrong audience', { aud: ['other-audience'] }], ['untrusted realm', { realm: 'untrusted' }],
  ['missing tenant', { tenant: undefined }], ['missing workspace', { workspace: undefined }],
  ['missing subject', { sub: undefined }], ['missing expiration', { exp: undefined }],
  ['missing not-before', { nbf: undefined }], ['string expiration', { exp: String(now + 300) }],
  ['empty tenant', { tenant: '' }], ['invalid audience type', { aud: 42 }],
]) {
  test(`token-verification.test.mjs: rejects ${name}`, () => denied(`Bearer ${token(changes)}`));
}

test('token-verification.test.mjs: rejects unknown kid', () => denied(`Bearer ${token({}, { kid: 'unknown' })}`));
test('token-verification.test.mjs: rejects another signing key', () => denied(`Bearer ${token({}, {}, otherPair.privateKey)}`));
test('token-verification.test.mjs: rejects tampered payload', () => {
  const parts = token().split('.');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url'));
  payload.tenant = 'tenant-b';
  parts[1] = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return denied(`Bearer ${parts.join('.')}`);
});

for (const alg of ['none', 'HS256', 'HS384', 'HS512', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA']) {
  test(`token-verification.test.mjs: rejects ${alg}`, () => denied(`Bearer ${token({}, { alg })}`));
}
test('token-verification.test.mjs: rejects RSA public key HMAC confusion', () => {
  const parts = token({}, { alg: 'HS256' }).split('.');
  parts[2] = createHmac('sha256', config.keySet.get('known').export({ type: 'spki', format: 'pem' }))
    .update(parts.slice(0, 2).join('.')).digest('base64url');
  return denied(`Bearer ${parts.join('.')}`);
});
for (const value of [undefined, 'Basic abc', 'Bearer ', 'Bearer not.a.jwt', 'Bearer a.b.c', `Bearer ${token()} extra`]) {
  test(`token-verification.test.mjs: rejects malformed authorization ${value?.split(' ')[0] ?? 'missing'}`, () => denied(value));
}
for (const field of ['issuer', 'audience', 'realms', 'tenantClaim', 'workspaceClaim', 'keySet']) {
  for (const value of [undefined, field === 'realms' ? [] : '']) {
    test(`token-verification.test.mjs: fails closed for missing or empty ${field}`, () => denied(`Bearer ${token()}`, { [field]: value }));
  }
}
test('token-verification.test.mjs: rejects realm outside configured allow-list', () => denied(`Bearer ${token()}`, { realms: ['other'] }));
test('token-verification.test.mjs: catches key set exceptions', () => denied(`Bearer ${token()}`, { keySet: { get() { throw new Error('unavailable'); } } }));
test('token-verification.test.mjs: catches asynchronous key set exceptions', () => denied(`Bearer ${token()}`, { keySet: { async get() { throw new Error('unavailable'); } } }));
test('token-verification.test.mjs: accepts audience containing configured audience', async () => {
  assert.equal((await invoke(`Bearer ${token({ aud: [config.audience] })}`)).response.status, 200);
});
