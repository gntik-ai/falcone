// Offline contract checks only. This module is never exported or used by runtime handlers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { Ajv } from 'ajv';
const root = new URL('../../../', import.meta.url);
const base = 'packages/engine-api/contracts/engine-run-v1-alpha2/';
const bytes = p => readFileSync(new URL(p, root));
const read = p => JSON.parse(bytes(p));
const hash = b => createHash('sha256').update(b).digest('hex');
const manifest = read(base + 'manifest.json');
assert.equal(hash(bytes(base + 'manifest.json')), '248173577dafc4cdaeb2d8dd14908b264bca6231fc18bc65f943a16b400900eb');
function pins(m) {
  assert.equal(m.version, 'v1-alpha2');
  for (const [path, digest] of Object.entries(m.files)) assert.equal(hash(bytes(path)), digest, path);
}
pins(manifest);
const changed = structuredClone(manifest);
changed.files[base + 'fixtures.json'] = '0'.repeat(64);
assert.throws(() => pins(changed));
const schema = read(base + 'schema.json');
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(schema);
for (const name of Object.keys(schema.definitions)) ajv.compile({ $ref: `${schema.$id}#/definitions/${name}` });
const cases = read(base + 'fixtures.json');
const facade = read('packages/contract-fixtures/fixtures/runs/alpha2/get-unavailable.json');
function check(cs, f) {
  assert.deepEqual(cs.slice(0, -1), read('packages/engine-api/contracts/engine-run-v1/fixtures.json'));
  const c = cs.at(-1);
  assert.equal(c.id, 'get-unavailable');
  assert.equal(c.method, 'GET');
  assert.equal(c.path, cs.find(x => x.id === 'not-found').path);
  assert.equal(c.status, 503);
  assert.equal(c.responseSchema, 'GetUnavailable');
  assert.match(c.retry, /bounded exponential backoff and jitter/);
  assert.match(c.retry, /No conclusion.*POST commit/);
  for (const entry of cs) assert.ok(ajv.validate({ $ref: `${schema.$id}#/definitions/${entry.responseSchema}` }, entry.response));
  assert.equal(f.classification, 'NEW ALPHA FACADE RESPONSE');
  assert.equal(f.evidence.kind, 'new-alpha');
  assert.equal(f.evidence.approval, 'falcone-workflow #431');
  assert.deepEqual(f.nativeResponse, c.response);
  assert.equal(f.status, 503);
  assert.equal(f.retry, c.retry);
  assert.deepEqual(f.response, { code: 'WORKFLOW_BACKEND_UNAVAILABLE', message: 'Recorded workflow backend is temporarily unavailable.' });
  const legacy = read(f.evidence.inspectedArtifact);
  assert.ok(legacy.fixture.statusCodes.errors.includes(503));
  assert.equal(legacy.fixture.response, undefined);
  assert.equal(legacy.evidence.commit, f.evidence.legacyRevision);
}
check(cases, facade);
assert.throws(() => check(cases.slice(0, -1), facade));
for (const mutation of [c => delete c.retry, c => c.response = { reason: 'commit_not_performed' }, c => c.response = { reason: 'not_found' }]) {
  const copy = structuredClone(cases); mutation(copy.at(-1)); assert.throws(() => check(copy, facade));
}
assert.throws(() => check(cases, { ...facade, classification: 'preserved' }));
assert.throws(() => check(cases, { ...facade, evidence: { ...facade.evidence, kind: 'repository' } }));
assert.throws(() => check(cases, { ...facade, retry: undefined }));

// Synthetic signer/verifier: ephemeral keys exist in memory only, no credentials on disk.
const profile = read(base + 'identity.json');
assert.equal(profile.algorithm, 'EdDSA');
assert.equal(profile.maxLifetimeSeconds, 60);
assert.equal(profile.clockSkewSeconds, 5);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const config = profile.configuration;
const now = 1800000000;
const claims = { iss: config.issuer, aud: config.audience, sub: config.caller,
  tenantId: 'synthetic-tenant', workspaceId: 'synthetic-workspace', actorSubject: 'synthetic-actor',
  iat: now, nbf: now, exp: now + 60 };
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function assertion(c, h = profile.protectedHeader) {
  const payload = `${encode(h)}.${encode(c)}`;
  return `Bearer ${payload}.${sign(null, Buffer.from(payload), privateKey).toString('base64url')}`;
}
function decode(segment) {
  assert.match(segment, /^[A-Za-z0-9_-]+$/);
  const raw = Buffer.from(segment, 'base64url');
  assert.equal(raw.toString('base64url'), segment);
  // Refuse duplicate or noncanonical JSON in this deliberately narrow test harness.
  const value = JSON.parse(raw.toString());
  assert.equal(encode(value), segment);
  return value;
}
function authenticate(carrier) {
  assert.equal(typeof carrier, 'string');
  assert.match(carrier, /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const [h, p, s] = carrier.slice(7).split('.');
  assert.deepEqual(decode(h), profile.protectedHeader);
  assert.equal(Buffer.from(s, 'base64url').toString('base64url'), s);
  assert.ok(verify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')));
  const c = decode(p);
  assert.deepEqual(Object.keys(c).sort(), [...profile.requiredClaims].sort());
  for (const name of ['iss','aud','sub','tenantId','workspaceId','actorSubject']) assert.ok(typeof c[name] === 'string' && c[name].trim());
  assert.equal(c.iss, config.issuer); assert.equal(c.aud, config.audience); assert.equal(c.sub, config.caller);
  for (const name of ['iat','nbf','exp']) assert.ok(Number.isSafeInteger(c[name]));
  assert.equal(c.nbf, c.iat);
  assert.ok(c.exp > c.iat && c.exp - c.iat <= profile.maxLifetimeSeconds);
  assert.ok(c.iat <= now + 5 && c.nbf <= now + 5 && now < c.exp + 5);
  return c;
}
let databaseCalls = 0;
function harness(headers) {
  const verified = authenticate(headers.authorization);
  databaseCalls++;
  return { tenantId: verified.tenantId, workspaceId: verified.workspaceId, actorSubject: verified.actorSubject };
}
assert.deepEqual(harness({ authorization: assertion(claims) }), { tenantId: claims.tenantId, workspaceId: claims.workspaceId, actorSubject: claims.actorSubject });
const invalid = [undefined, '', assertion({ ...claims, iat: now - 100, nbf: now - 100, exp: now - 6 }),
  ...['iss','aud','sub'].map(k => assertion({ ...claims, [k]: 'wrong' })),
  assertion({ ...claims, exp: now + 61 }), assertion({ ...claims, iat: now + 6, nbf: now + 6, exp: now + 60 }),
  assertion(claims, { ...profile.protectedHeader, alg: 'none' }),
  assertion(claims, { ...profile.protectedHeader, kid: 'wrong' }),
  ...profile.requiredClaims.map(k => { const c = { ...claims }; delete c[k]; return assertion(c); }),
  ...['tenantId','workspaceId','actorSubject'].map(k => assertion({ ...claims, [k]: '' }))];
const otherKey = generateKeyPairSync('ed25519');
const unsigned = `${encode(profile.protectedHeader)}.${encode(claims)}`;
invalid.push(`Bearer ${unsigned}.${sign(null, Buffer.from(unsigned), otherKey.privateKey).toString('base64url')}`);
const valid = assertion(claims);
const parts = valid.split('.'); parts[1] = encode({ ...claims, tenantId: 'altered' }); invalid.push(parts.join('.'));
for (const authorization of invalid) {
  databaseCalls = 0;
  assert.throws(() => harness({ authorization, 'x-tenant-id': 'forwarded', 'x-workspace-id': 'forwarded', 'x-actor': 'forwarded' }));
  assert.equal(databaseCalls, 0);
}
console.log('ctr-engine-run-api v1-alpha2: immutable pins, GET schema/provenance/retry negative controls and test-only signed identity refusals passed');
