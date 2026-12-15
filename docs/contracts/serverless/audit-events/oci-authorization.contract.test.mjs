import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Ajv2020 from 'ajv/dist/2020.js';
import { validateOciChange } from './validate-oci-change.mjs';

const require = createRequire(import.meta.url);
const addFormats = createRequire(require.resolve('ajv'))('ajv-formats');
const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const schema = read('./v1/audit-event.schema.json');
const ajv = new Ajv2020({ strict: true, strictRequired: false, strictTypes: false, allErrors: true });
addFormats(ajv);
const validate = ajv.compile(schema);
const committed = ajv.compile({ ...schema, $id: 'urn:falcone:serverless:audit-events:v1:committed', oneOf: [{ $ref: '#/$defs/oci_committed_change' }] });
const valid = read('./v1/fixtures/oci-valid.json');
const invalid = read('./v1/fixtures/oci-invalid.json');

for (const [index, event] of valid.entries()) {
  test(`committed OCI fixture ${index}: ${event.event_type}`, () => {
    assert.equal(validate(event), true, JSON.stringify(validate.errors));
    assert.equal(committed(event), true, JSON.stringify(committed.errors));
    assert.deepEqual(validateOciChange(event), []);
    for (const path of [[], ['before'], ['after'], ['actor'], ['scope'], ['before', 'byo_flags', 0]]) {
      const copy = structuredClone(event);
      let node = copy;
      for (const key of path) node = node[key];
      node.secret_value = 'undeclared';
      assert.equal(validate(copy), false);
    }
  });
}
for (const fixture of invalid) {
  test(`invalid committed OCI fixture: ${fixture.name}`, () => {
    const schemaValid = validate(fixture.event);
    assert.ok(!schemaValid || validateOciChange(fixture.event).length > 0);
  });
}
test('committed inventory covers every authorization change', () => {
  assert.deepEqual([...new Set(valid.map(event => event.event_type))].sort(), [...schema.$defs.oci_committed_change.properties.event_type.enum].sort());
});

test('workspace ordering does not remove authorization and BYO IDs are unique', () => {
  const event = structuredClone(valid[1]);
  event.after.workspace_ids = [...event.before.workspace_ids].reverse();
  event.grace_window_seconds = null;
  assert.deepEqual(validateOciChange(event), []);
  event.after.byo_flags.push({ ...event.after.byo_flags[0], byo_enabled: true });
  assert.equal(validate(event), true);
  assert.ok(validateOciChange(event).some(error => error.includes('unique')));
});

test('every committed snapshot and envelope field is required', () => {
  for (const event of valid) {
    for (const path of [[], ['before'], ['after'], ['actor'], ['scope'], ['before', 'byo_flags', 0]]) {
      let original = event;
      for (const key of path) original = original[key];
      for (const field of Object.keys(original)) {
        const copy = structuredClone(event);
        let node = copy;
        for (const key of path) node = node[key];
        delete node[field];
        assert.equal(committed(copy), false, `${event.event_type}: ${path}/${field}`);
      }
    }
  }
});
