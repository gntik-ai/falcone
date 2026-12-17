import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { globSync } from 'glob';
import Ajv2020 from 'ajv/dist/2020.js';
import { verify } from '../execution-credential/reference-verifier.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const path of ['../capability-grants/capability-grants.v1.schema.json',
  '../execution-credential/execution-credential.v1.claims.schema.json', './v1.schema.json']) {
  ajv.addSchema(read(path));
}
const id = read('./v1.schema.json').$id;
const validate = ajv.getSchema(id);
const requestValid = ajv.compile({ $ref: `${id}#/$defs/request` });
const recordValid = ajv.compile({ $ref: `${id}#/$defs/record` });
const responseValid = ajv.compile({ $ref: `${id}#/$defs/response` });
const fixtures = read('./fixtures.json');
const denial = () => ({ verdict: 'deny', error: 'secret-access-denied' });

// Test-only adapter: upstream owns signature verification; no secret values are loaded.
function resolve({ request, context, materials }) {
  if (!requestValid(request) || verify(request.credential, context).verdict !== 'accept') return denial();
  const claims = request.credential;
  const grant = context.requested_capability;
  if (grant.secretRef?.name !== request.secret_ref) return denial();
  const material = materials.find(item => item.reference_id === request.secret_ref
    && item.tenant === claims.tenant && item.workspace === claims.workspace
    && (!grant.secretRef.version || grant.secretRef.version === item.version));
  if (!material) return denial();
  return { verdict: 'allow', version: material.version, value: `SYNTHETIC_TEST_MATERIAL:${material.version}`,
    container_response: context.holder === 'oci-shim' ? { handle: context.presented_handle } : null };
}

function check(fixture) {
  assert.equal(validate([fixture]), true, JSON.stringify(validate.errors));
  const actual = resolve(fixture);
  assert.equal(responseValid(actual), true);
  assert.deepEqual(actual, fixture.expected);
}

for (const fixture of fixtures) {
  test(`host secret grant v1: ${fixture.name}`, () => {
    check(fixture);
    const mutant = structuredClone(fixture);
    mutant.expected = fixture.expected.verdict === 'allow' ? denial()
      : { verdict: 'allow', version: 'incorrect-version', value: 'SYNTHETIC_TEST_MATERIAL:incorrect', container_response: null };
    assert.throws(() => check(mutant), assert.AssertionError, 'Every flipped expectation must fail');
    if (fixture.expected.verdict === 'deny') {
      assert.equal(JSON.stringify(resolve(fixture)), '{"verdict":"deny","error":"secret-access-denied"}');
      mutant.expected = { verdict: 'deny', error: 'reference-not-found' };
      assert.throws(() => check(mutant), assert.AssertionError);
      assert.notDeepEqual(resolve(fixture), mutant.expected);
    }
  });
}

test('host secret grant suite is discovered and required scenarios are present', () => {
  assert.ok(globSync('docs/contracts/serverless/**/*.contract.test.mjs')
    .includes('docs/contracts/serverless/host-secret-grant-api/host-secret-grant-api.contract.test.mjs'));
  for (const name of ['granted-wasm', 'oci-shim', 'ungranted', 'foreign-tenant', 'foreign-workspace',
    'completed', 'cancelled', 'expired', 'credential-wrong-attempt', 'credential-wrong-pool_profile',
    'rotation-next-attempt', 'rotation-ungranted-consumer']) {
    assert.ok(fixtures.some(fixture => fixture.name === name), `Missing scenario: ${name}`);
  }
});

test('request rejects guest scope and all ambient delivery forms', () => {
  for (const field of ['tenant', 'workspace', 'scope', 'env', 'file', 'image']) {
    const request = { ...structuredClone(fixtures[0].request), [field]: 'forbidden' };
    assert.equal(requestValid(request), false, field);
  }
  for (const delivery of ['env', 'file', 'image']) {
    assert.equal(requestValid({ ...fixtures[0].request, delivery }), false);
  }
});

test('durable records contain reference IDs only and container responses contain only handles', () => {
  for (const kind of ['manifest', 'telemetry', 'audit', 'build-output']) {
    const record = { kind, reference_ids: ['ref-a'] };
    assert.equal(recordValid(record), true);
    assert.equal(recordValid({ ...record, value: 'forbidden-placeholder' }), false);
  }
  const response = structuredClone(fixtures.find(f => f.name === 'oci-shim').expected);
  for (const field of ['credential', 'value', 'env', 'file', 'image']) {
    assert.equal(responseValid({ ...response, container_response: { ...response.container_response, [field]: 'forbidden' } }), false);
  }
});
