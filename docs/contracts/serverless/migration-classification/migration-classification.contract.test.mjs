import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const schema = read('./migration-classification.schema.json');
const fixtures = read('./fixtures.json');
const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

const EXPECTED_VALID = ['valid-wasm-target', 'valid-oci-target', 'valid-both-blocked', 'valid-candidate-untargeted'];
const EXPECTED_INVALID = [
  'invalid-missing-wasm_verdict', 'invalid-missing-oci_verdict', 'invalid-missing-retirement_blocker',
  'invalid-wasm_verdict-unknown', 'invalid-oci_verdict-candidate', 'invalid-target_mode-native',
  'invalid-target_mode-auto', 'invalid-target_mode-null', 'invalid-retirement_blocker-string',
  'invalid-retirement_blocker-zero', 'invalid-retirement_blocker-null', 'invalid-oci-target-blocked',
  'invalid-wasm-target-blocked', 'invalid-both-blocked-not-blocker', 'invalid-candidate-untargeted-not-blocker'
];

test('fixtures enumerate exactly the expected cases', () => {
  assert.deepEqual(Object.keys(fixtures.valid).sort(), [...EXPECTED_VALID].sort());
  assert.deepEqual(Object.keys(fixtures.invalid).sort(), [...EXPECTED_INVALID].sort());
});

for (const [name, record] of Object.entries(fixtures.valid)) {
  test(`${name} validates`, () => {
    assert.equal(validate(record), true, JSON.stringify(validate.errors));
  });
}
for (const [name, record] of Object.entries(fixtures.invalid)) {
  test(`${name} fails validation`, () => {
    assert.equal(validate(record), false);
  });
}

test('target_mode has no default and is not applied to untargeted records', () => {
  assert.equal('default' in schema.properties.target_mode, false);
  const record = structuredClone(fixtures.valid['valid-both-blocked']);
  assert.equal(validate(record), true);
  assert.equal('target_mode' in record, false);
});
