import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Ajv2020 from 'ajv/dist/2020.js';

// Reuse the format validator already installed alongside the repository's Ajv.
const require = createRequire(import.meta.url);
const addFormats = createRequire(require.resolve('ajv'))('ajv-formats');
const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const publishedSchema = read('./v1/audit-event.schema.json');
const schema = publishedSchema.$defs.legacy_event;
const valid = read('./v1/fixtures/valid.json');
const invalid = read('./v1/fixtures/invalid.json');
const ajv = new Ajv2020({ strict: true, strictRequired: false, strictTypes: false, allErrors: true, validateFormats: true });
addFormats(ajv, { mode: 'full' });
const validate = ajv.compile(publishedSchema);
const keys = value => Object.keys(value).sort();
const expected = {
  'oci_authorization.mode_changed': ['mode workspace_ids', 'mode workspace_ids acknowledged_risk_version'],
  'oci_authorization.revoked': ['mode workspace_ids', 'grace_window_seconds acknowledged_risk_version'],
  'oci_authorization.byo_flag_changed': ['workspace_id byo_enabled', 'workspace_id byo_enabled acknowledged_risk_version'],
  'catalog.entry_created': [null, 'entry_ref kind digest status'],
  'catalog.entry_status_changed': ['entry_ref status', 'entry_ref status'],
  'catalog.visibility_changed': ['entry_ref visibility allowlist', 'entry_ref visibility allowlist'],
  'catalog.default_alias_changed': ['mode language entry_ref', 'mode language entry_ref'],
  'security.shim_delivery_refused': [null, 'revision_id reason'],
  'host_call.denied': [null, 'capability reason'],
  'egress.denied': [null, 'destination_host destination_port reason'],
  'credential.verification_failed': [null, 'reason'],
  'credential.renewal_failed': [null, 'reason'],
  'network_isolation.qualification_recorded': [null, 'result evidence_ref'],
  'secret_grant.used': [null, 'grant_id binding_name'],
  'workflow.started': [null, 'workflow_id'],
  'workflow.signaled': [null, 'workflow_id signal_name']
};
const nested = { actor: 'kind id', scope: { platform: 'level', tenant: 'level tenant_id', workspace: 'level tenant_id workspace_id' }, allowlist: 'tenant_id workspace_id' };
const sorted = text => text.split(' ').sort();
function rejected(event, label) {
  assert.equal(validate(event), false, label);
}
function mutate(event, path, operation) {
  const copy = structuredClone(event);
  let node = copy;
  for (const key of path) node = node[key];
  operation(node);
  return copy;
}

test('v1 pins the envelope, version and complete event inventory', () => {
  assert.deepEqual([...schema.required].sort(), sorted('event_id schema_version event_type occurred_at actor scope outcome before after'));
  assert.deepEqual(keys(schema.properties), [...schema.required].sort());
  assert.deepEqual(schema.properties.schema_version, { const: '1' });
  assert.deepEqual([...schema.properties.event_type.enum].sort(), keys(expected));
  assert.deepEqual([...new Set(valid.map(e => e.event_type))].sort(), keys(expected));
});

for (const [i, event] of valid.entries()) {
  test(`valid fixture ${i}: ${event.event_type} and exact allowed keys`, () => {
    assert.equal(validate(event), true, JSON.stringify(validate.errors));
    assert.deepEqual(keys(event.actor), sorted(nested.actor));
    assert.deepEqual(keys(event.scope), sorted(nested.scope[event.scope.level]));
    const requiredPaths = [[], ['actor'], ['scope']];
    for (const [j, field] of ['before', 'after'].entries()) {
      const value = event[field];
      const table = expected[event.event_type][j];
      if (value === null) {
        assert.ok(field === 'before' && (table === null || ['oci_authorization.mode_changed', 'catalog.default_alias_changed'].includes(event.event_type)));
        continue;
      }
      assert.notEqual(table, null);
      let fields = table;
      if (event.event_type === 'catalog.entry_status_changed' && field === 'after') {
        fields += value.status === 'deprecated' ? ' window_end replacement' : ' block_invocations';
      }
      assert.deepEqual(keys(value), sorted(fields));
      requiredPaths.push([field]);
      if (value.allowlist) for (const [index, item] of value.allowlist.entries()) {
        assert.deepEqual(keys(item), sorted(nested.allowlist));
        requiredPaths.push([field, 'allowlist', index]);
      }
    }
    for (const path of requiredPaths) {
      let value = event;
      for (const key of path) value = value[key];
      for (const key of keys(value)) {
        // These are optional; deprecated metadata is conditionally required.
        if (key === 'block_invocations' || (path.includes('allowlist') && key === 'workspace_id')) continue;
        rejected(mutate(event, path, node => { delete node[key]; }), `${path}/${key} must be required`);
      }
      for (const key of ['unlisted_field', 'secret', 'token', 'password', 'private_key', 'credential']) {
        rejected(mutate(event, path, node => { node[key] = 'forbidden'; }), `${path}/${key} must be rejected`);
      }
    }
  });
}

for (const [i, fixture] of invalid.entries()) {
  test(`invalid fixture ${i}: ${fixture.path} ${fixture.name}`, () => {
    rejected(fixture.event, fixture.name);
    const parent = fixture.path.slice(0, fixture.path.lastIndexOf('/'));
    assert.ok(validate.errors.some(error => error.instancePath === fixture.path || error.instancePath === parent), JSON.stringify(validate.errors));
    if (fixture.keyword) assert.ok(validate.errors.some(error => error.instancePath === fixture.path && error.keyword === fixture.keyword), JSON.stringify(validate.errors));
  });
}

test('enabled entries reject block_invocations and scalar formats are asserted', () => {
  const event = structuredClone(valid[4]);
  event.after = { entry_ref: event.after.entry_ref, status: 'enabled', block_invocations: false };
  rejected(event, 'enabled cannot carry block_invocations');
  for (const [field, value] of [['destination_host', 'invalid host'], ['destination_port', 0], ['destination_port', 65536]]) {
    const copy = structuredClone(valid.find(e => e.event_type === 'egress.denied'));
    copy.after[field] = value;
    rejected(copy, field);
  }
});

test('all object definitions reject additional properties', () => {
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object') assert.equal(node.additionalProperties, false);
    for (const child of Object.values(node)) visit(child);
  }
  visit(schema);
});

test('null before payloads cannot be replaced with unlisted or secret fields', () => {
  for (const event of valid.filter(event => event.before === null)) {
    for (const field of ['unlisted_field', 'secret', 'token', 'password', 'private_key', 'credential']) {
      rejected({ ...structuredClone(event), before: { [field]: 'forbidden' } }, `${event.event_type}: ${field}`);
    }
  }
});

test('unselected modes, global visibility and tenant-only allowlist items validate', () => {
  for (const mode of ['none', 'all_projects']) {
    const event = structuredClone(valid[0]);
    event.after.mode = mode;
    event.after.workspace_ids = [];
    assert.equal(validate(event), true, JSON.stringify(validate.errors));
  }
  const event = structuredClone(valid[5]);
  delete event.after.allowlist[0].workspace_id;
  assert.equal(validate(event), true, JSON.stringify(validate.errors));
  event.after.visibility = 'global';
  event.after.allowlist = [];
  assert.equal(validate(event), true, JSON.stringify(validate.errors));
});
