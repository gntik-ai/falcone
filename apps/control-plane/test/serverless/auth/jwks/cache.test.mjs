import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJwksCache } from '../../../../serverless/auth/jwks/cache.mjs';
import { createTokenVerifier } from '../../../../serverless/auth/token-verifier.mjs';
import { config, token, identity, otherPair } from '../fixtures.mjs';

const publicJwk = otherPair.publicKey.export({ format: 'jwk' });
const document = (...kids) => ({ keys: kids.map((kid) => ({ ...publicJwk, kid })) });
const budgets = { maxAgeMs: 100, refreshIntervalMs: 50, unknownKidRefreshIntervalMs: 20, fetchTimeoutMs: 10 };
function setup() {
  let time = 0;
  let response = document('old');
  const calls = [];
  const cache = createJwksCache({ ...budgets, clock: () => time, fetchJwks: async (issuer) => {
    calls.push(issuer);
    if (response instanceof Error) throw response;
    return response;
  } });
  return { cache, calls, at: (value) => { time = value; }, serve: (value) => { response = value; } };
}
const issuer = config.issuer;

test('rotated signing key verifies after exactly one refresh within maximum age', async () => {
  const s = setup();
  await s.cache.get(issuer, 'old');
  s.at(20);
  s.serve(document('new'));
  const verify = createTokenVerifier({ ...config, keySet: { get: (kid) => s.cache.get(issuer, kid) } });
  assert.deepEqual(await verify(token({}, { kid: 'new' }, otherPair.privateKey)), identity);
  assert.equal(s.calls.length, 2);
});

test('removed keys fail at the maximum-age boundary and after it', async () => {
  const s = setup();
  await s.cache.get(issuer, 'old');
  s.serve(document('new'));
  s.at(100);
  await assert.rejects(s.cache.get(issuer, 'old'));
  s.at(101);
  await assert.rejects(s.cache.get(issuer, 'old'));
});

for (const [index, bad] of [new Error('offline'), '{', {}, { keys: [publicJwk] },
  { keys: [{ ...publicJwk, kid: 'new' }, { kid: 'broken' }] }, document('duplicate', 'duplicate')].entries()) {
  test(`failed or malformed refresh preserves keys and original expiry: ${index}`, async () => {
    const s = setup();
    const old = await s.cache.get(issuer, 'old');
    s.at(20);
    s.serve(bad);
    await assert.rejects(s.cache.get(issuer, 'new'));
    assert.equal(await s.cache.get(issuer, 'old'), old);
    s.at(99);
    assert.equal(await s.cache.get(issuer, 'old'), old);
    s.at(100);
    await assert.rejects(s.cache.get(issuer, 'old'));
  });
}

test('timeout rejects unknown keys, preserves age, and ignores late success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 0;
  let late;
  let calls = 0;
  const cache = createJwksCache({ ...budgets, clock: () => time, fetchJwks: () => {
    calls += 1;
    return calls === 1 ? document('old') : new Promise((resolve) => { late = resolve; });
  } });
  const old = await cache.get(issuer, 'old');
  time = 20;
  const pending = assert.rejects(cache.get(issuer, 'new'));
  await Promise.resolve();
  t.mock.timers.tick(10);
  await pending;
  late(document('new'));
  await Promise.resolve();
  assert.equal(await cache.get(issuer, 'old'), old);
  time = 100;
  const expired = assert.rejects(cache.get(issuer, 'old'));
  await Promise.resolve();
  t.mock.timers.tick(10);
  await expired;
});

test('unknown kid bursts share in-flight fetches and respect per-issuer windows', async () => {
  const s = setup();
  await Promise.all(Array.from({ length: 30 }, (_, i) => assert.rejects(s.cache.get(issuer, `missing-${i}`))));
  assert.equal(s.calls.length, 1);
  s.at(19);
  await assert.rejects(s.cache.get(issuer, 'missing'));
  assert.equal(s.calls.length, 1);
  s.at(20);
  await assert.rejects(s.cache.get(issuer, 'missing'));
  assert.equal(s.calls.length, 2);
});

test('issuer key sets and refresh allowances are isolated', async () => {
  const s = setup();
  await s.cache.get(issuer, 'old');
  s.serve(document('different'));
  await assert.rejects(s.cache.get('https://other.invalid/realms/b', 'old'));
  assert.equal(s.calls.length, 2);
  assert.ok(await s.cache.get(issuer, 'old'));
});

for (const field of Object.keys(budgets)) {
  for (const value of [undefined, 0, -1, '10', NaN, Infinity, null]) {
    test(`construction rejects invalid ${field}: ${String(value)}`, () => {
      assert.throws(() => createJwksCache({ ...budgets, [field]: value, fetchJwks: async () => document() }));
    });
  }
}

test('known keys refresh at the configured interval and successful refresh removes old keys', async () => {
  const s = setup();
  await s.cache.get(issuer, 'old');
  s.serve(document('new'));
  s.at(49);
  assert.ok(await s.cache.get(issuer, 'old'));
  assert.equal(s.calls.length, 1);
  s.at(50);
  await assert.rejects(s.cache.get(issuer, 'old'));
  assert.equal(s.calls.length, 2);
  assert.ok(await s.cache.get(issuer, 'new'));
});

test('construction rejects omitted configuration', () => {
  assert.throws(() => createJwksCache());
  assert.throws(() => createJwksCache(null));
});

test('valid encryption keys do not invalidate or become signing keys', async () => {
  const s = setup();
  s.serve({ keys: [
    { ...publicJwk, kid: 'old', use: 'sig' },
    { ...publicJwk, kid: 'encryption', use: 'enc', key_ops: ['encrypt'] },
  ] });
  assert.ok(await s.cache.get(issuer, 'old'));
  await assert.rejects(s.cache.get(issuer, 'encryption'));
  assert.equal(s.calls.length, 1);
});
