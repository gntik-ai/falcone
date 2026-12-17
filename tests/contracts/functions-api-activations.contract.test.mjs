import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { schemaValidator } from './functions-api/support.mjs';
const base = new URL('../../docs/contracts/serverless/', import.meta.url);
const json = path => JSON.parse(fs.readFileSync(new URL(path, base)));
const revision = YAML.parse(fs.readFileSync(new URL('functions-api/openapi.v1.2.yaml', base), 'utf8'));
const fixtures = json('functions-api/activations.v1.2.json');

test('1.2 preserves every existing 1.1 operation and schema', () => {
  const previous = YAML.parse(fs.readFileSync(new URL('functions-api/openapi.v1.1.yaml', base), 'utf8'));
  for (const [path, value] of Object.entries(previous.paths)) assert.deepEqual(revision.paths[path], value);
  for (const [name, value] of Object.entries(previous.components.schemas)) assert.deepEqual(revision.components.schemas[name], value);
});

test('all frozen legacy sync and error fixtures validate unchanged and required fields cannot be removed or retyped', () => {
  const validate = schemaValidator(revision, 'LegacyInvocationResponse');
  for (const item of json('contract-inventory/v1/index.json').fixtures) {
    const body = json(`contract-inventory/v1/${item.path}`).response.body;
    assert.equal(validate(body), true, item.id);
    if (!('status' in body)) continue;
    for (const field of ['status', 'result', 'logs']) {
      const missing = structuredClone(body);
      delete missing[field];
      assert.equal(validate(missing), false, `${item.id} missing ${field}`);
      const invalid = structuredClone(body);
      invalid[field] = field === 'status' ? 1 : field === 'logs' ? {} : undefined;
      assert.equal(validate(invalid), false, `${item.id} invalid ${field}`);
    }
  }
});

test('async acceptance requires an activation ID and retrieval excludes non-terminal results', () => {
  const accepted = schemaValidator(revision, 'CommittedActivationAccepted');
  assert.equal(accepted(fixtures.accepted), true);
  assert.equal(accepted({}), false);
  assert.equal(accepted({ activationId: '' }), false);
  const result = schemaValidator(revision, 'ScopedActivationResult');
  assert.equal(result(fixtures.terminal), true);
  assert.equal(result(fixtures.pending), true);
  assert.equal(result({ ...fixtures.pending, result: null }), false);
  const missing = { ...fixtures.terminal };
  delete missing.result;
  assert.equal(result(missing), false);
});

test('handler errors retain the public API error envelope', async () => {
  const { createActivationHandlers } = await import('../../apps/control-plane/src/functions/activation-handlers.mjs');
  const handlers = createActivationHandlers();
  const context = { tenant_id: 'tenant', workspace_id: 'workspace' };
  const validate = schemaValidator(revision, 'ErrorResponse');
  for (const response of [
    await handlers.submit({ resourceId: 'function' }, context),
    await handlers.retrieve({ activationId: 'missing' }, context),
    await handlers.retrieve({ activationId: 'missing' }, {}),
  ]) assert.equal(validate(response.body), true, JSON.stringify(validate.errors));
});

test('all refusal fixtures retain the unchanged error envelope in 1.2', () => {
  const validate = schemaValidator(revision, 'ErrorResponse');
  for (const body of Object.values(json('functions-api/refusals.v1.1.json').cases)) {
    assert.equal(validate(body), true);
  }
});
