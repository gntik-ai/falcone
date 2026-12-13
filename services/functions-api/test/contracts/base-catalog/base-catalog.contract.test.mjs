import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const root = new URL('../../../../../docs/contracts/serverless/base-catalog/', import.meta.url);
const read = (name) => JSON.parse(readFileSync(new URL(name, root), 'utf8'));
const schema = read('entry.v1.schema.json');
const fixtures = read('fixtures.json');
const operations = read('operations.v1.json');
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validate = ajv.compile(schema);
const validateOperation = ajv.compile({ ...schema.$defs.operation });

for (const [name, entry] of Object.entries(fixtures.valid)) {
  test(`base catalog accepts ${name} with all entry fields`, () => {
    assert.deepEqual(Object.keys(entry).sort(), Object.keys(schema.properties).sort());
    assert.equal(validate(entry), true, JSON.stringify(validate.errors));
  });
}
for (const [name, entry] of Object.entries(fixtures.invalid)) {
  test(`base catalog rejects ${name}`, () => assert.equal(validate(entry), false));
}
test('base catalog fixtures cover every required field', () => {
  for (const field of ['kind', 'name', 'version', 'digest', 'source', 'verification', 'status', 'visibility']) {
    assert.ok(fixtures.invalid[`missing-${field}`]);
    assert.ok(schema.required.includes(field));
  }
});
for (const fixture of fixtures.sets) {
  test(`base catalog published set ${fixture.name}`, () => {
    const pins = new Map();
    const valid = fixture.entries.every((entry) => {
      if (!validate(entry)) return false;
      const key = JSON.stringify([entry.name, entry.version]);
      const digest = entry.digest.toLowerCase();
      if (pins.has(key) && pins.get(key) !== digest) return false;
      pins.set(key, digest);
      return true;
    });
    assert.equal(valid, fixture.valid);
  });
}
test('base catalog operations restrict every mutation to superadmin', () => {
  assert.deepEqual(operations.map(({ name }) => name).sort(),
    ['create', 'update', 'delete', 'set-default-alias', 'remove-default-alias', 'get', 'list', 'resolve-default-alias'].sort());
  for (const operation of operations) {
    assert.equal(validateOperation(operation), true, JSON.stringify(validateOperation.errors));
    assert.equal(operation.effect, ['get', 'list', 'resolve-default-alias'].includes(operation.name) ? 'read' : 'mutation');
  }
  assert.equal(validateOperation(fixtures.invalid_operation), false);
});

// Reference predicate only: production read enforcement is a later task.
const visible = (entry, caller) => !entry.visibility.allowlist ||
  entry.visibility.allowlist.some((grant) => grant.tenant_id === caller.tenant_id &&
    (!grant.workspace_id || grant.workspace_id === caller.workspace_id));

test('base catalog visibility grants are tenant scoped and default to global', () => {
  const entry = fixtures.valid['oci-base'];
  assert.equal(visible(fixtures.valid['wasm-profile'], { tenant_id: 'any' }), true);
  assert.equal(visible(entry, { tenant_id: 'tenant-a', workspace_id: 'any' }), true);
  assert.equal(visible(entry, { tenant_id: 'tenant-b', workspace_id: 'workspace-b' }), true);
  assert.equal(visible(entry, { tenant_id: 'tenant-b', workspace_id: 'other' }), false);
  assert.equal(visible(entry, { tenant_id: 'other', workspace_id: 'workspace-b' }), false);
  assert.equal(visible({ visibility: { allowlist: [] } }, { tenant_id: 'tenant-a' }), false);
});
test('base catalog invisible and absent reads have identical status and body', () => {
  assert.deepEqual(fixtures.reads.map(({ name }) => name), ['absent', 'invisible']);
  for (const fixture of fixtures.reads) {
    assert.ok(!fixture.entry || !visible(fixture.entry, fixture.caller));
    assert.deepEqual(fixture.response, { status: 404, body: { code: 'BASE_CATALOG_NOT_FOUND' } });
  }
  assert.deepEqual(fixtures.reads[0].response, fixtures.reads[1].response);
});
