import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import { loadContract, schemaValidator, readFixture } from './functions-api/support.mjs';

const directory = new URL('../../docs/contracts/serverless/functions-api/', import.meta.url);
const revision = YAML.parse(fs.readFileSync(new URL('openapi.v1.1.yaml', directory), 'utf8'));
const { version, cases } = JSON.parse(fs.readFileSync(new URL('refusals.v1.1.json', directory), 'utf8'));
const expected = {
  catalog_absent: [404, 'base_unavailable'],
  catalog_invisible: [404, 'base_unavailable'],
  d8_ineligible: [409, 'base_ineligible'],
  byo_authorization_missing: [403, 'byo_not_authorized'],
  oci_authorization_missing: [403, 'oci_not_authorized'],
  catalog_disabled: [409, 'base_disabled'],
  digest_mismatch: [409, 'base_mismatch'],
};

test('1.1.0 changes only extensible failure reasons and retains the frozen contract', () => {
  const original = loadContract();
  assert.equal(original.info.version, '1.0.0');
  assert.equal(version, '1.1.0');
  assert.equal(revision.info.version, version);
  const normalized = structuredClone(revision);
  normalized.info.version = original.info.version;
  const reasons = normalized.components.schemas.FunctionProvisioningState.properties.failureReason;
  assert.deepEqual(reasons.enum, [...original.components.schemas.FunctionProvisioningState.properties.failureReason.enum,
    'base_unavailable', 'base_ineligible', 'byo_not_authorized']);
  reasons.enum = original.components.schemas.FunctionProvisioningState.properties.failureReason.enum;
  assert.deepEqual(normalized, original);
});

test('every manifest refusal has a schema-valid non-retryable response and provisioning reason', () => {
  assert.deepEqual(Object.keys(cases), Object.keys(expected));
  for (const [name, [status, reason]] of Object.entries(expected)) {
    const body = cases[name];
    assert.equal(schemaValidator(revision, 'ErrorResponse')(body), true, name);
    assert.equal(body.status, status);
    assert.equal(body.code, `GW_${reason.toUpperCase()}`);
    assert.deepEqual(body.detail, { reason });
    assert.equal(body.retryable, false);
    const reasonSchema = revision.components.schemas.FunctionProvisioningState.properties.failureReason;
    assert.ok(reasonSchema.enum.includes(reason));
    assert.equal(reasonSchema['x-extensible-enum'], true);
  }
});

test('absence and invisibility publish identical serialized bodies without catalog metadata', () => {
  assert.equal(JSON.stringify(cases.catalog_absent), JSON.stringify(cases.catalog_invisible));
  assert.equal(cases.catalog_absent.message, 'The selected base is unavailable.');
  assert.deepEqual(cases.catalog_absent.resource, readFixture('errors/base_mismatch').resource);
});

test('the existing three refusal bodies, including digest mismatch, remain unchanged', () => {
  for (const [name, reason] of [['oci_authorization_missing', 'oci_not_authorized'],
    ['catalog_disabled', 'base_disabled'], ['digest_mismatch', 'base_mismatch']]) {
    assert.deepEqual(cases[name], readFixture(`errors/${reason}`));
  }
});

test('lifecycle boundary fixtures map D8 outcomes without redefining eligibility policy', () => {
  const boundaries = JSON.parse(fs.readFileSync(new URL('refusal-boundaries.v1.1.json', directory), 'utf8'));
  for (const operation of ['new_manifest', 'existing_pin']) {
    for (const offset of [-1, 0, 1]) {
      const pair = boundaries.filter((item) => item.operation === operation && item.offset_ms === offset);
      assert.deepEqual(pair.map((item) => item.d8_eligible), [true, false]);
      assert.deepEqual(pair.map((item) => item.refusal), [null, 'd8_ineligible']);
      assert.ok(pair.every((item) => Number.isFinite(Date.parse(item.window_end) + offset)));
    }
  }
  for (const item of boundaries) {
    if (item.d8_eligible) assert.equal(item.refusal, null);
    else {
      const body = cases[item.refusal];
      assert.equal(body.detail.reason, item.status === 'disabled' ? 'base_disabled' : 'base_ineligible');
      assert.equal(schemaValidator(revision, 'ErrorResponse')(body), true);
      assert.equal(body.retryable, false);
    }
  }
  assert.deepEqual(boundaries.filter((item) => item.status).map((item) => item.status),
    ['draft', 'deprecated', 'retired', 'disabled']);
});
