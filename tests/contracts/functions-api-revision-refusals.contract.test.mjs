import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import { schemaValidator } from './functions-api/support.mjs';

const directory = new URL('../../docs/contracts/serverless/functions-api/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, directory), 'utf8');
const contract = YAML.parse(read('openapi.v1.3.yaml'));
const fixtures = JSON.parse(read('refusals.v1.3.json'));
const route = '/v1/functions/actions/{resourceId}/invocations';

test('1.3.0 preserves 1.2.0 except version and the synchronous 404 description', () => {
  const previous = YAML.parse(read('openapi.v1.2.yaml'));
  assert.equal(fixtures.version, '1.3.0');
  assert.equal(contract.info.version, fixtures.version);
  const normalized = structuredClone(contract);
  normalized.info.version = previous.info.version;
  const response = normalized.paths[route].post.responses['404'];
  assert.match(response.description, /GW_REVISION_UNAVAILABLE/);
  response.description = previous.paths[route].post.responses['404'].description;
  assert.deepEqual(normalized, previous);
});

test('missing and cross-scope revisions have identical schema-valid non-retryable 404 bodies', () => {
  const validate = schemaValidator(contract, 'ErrorResponse');
  for (const name of ['revision_missing', 'revision_cross_scope']) {
    const body = fixtures.cases[name];
    assert.equal(validate(body), true, JSON.stringify(validate.errors));
    assert.deepEqual(body, {
      status: 404,
      code: 'GW_REVISION_UNAVAILABLE',
      message: 'The selected function revision is unavailable.',
      detail: { reason: 'revision_unavailable' },
      retryable: false,
      requestId: 'req-fixture-0001',
      correlationId: 'corr-fixture-0001',
      timestamp: '2026-11-03T00:00:00Z',
      resource: {
        path: '/v1/functions/actions/res_abc123/invocations',
        type: 'function_action',
        id: 'res_abc123',
      },
    });
  }
  assert.equal(JSON.stringify(fixtures.cases.revision_missing), JSON.stringify(fixtures.cases.revision_cross_scope));
  assert.equal(contract.paths[route].post.responses['404'].content['application/json'].schema.$ref,
    '#/components/schemas/ErrorResponse');
});

test('1.3.0 retains every 1.1.0 refusal fixture without repurposing catalog base errors', () => {
  const previous = JSON.parse(read('refusals.v1.1.json'));
  const { revision_missing, revision_cross_scope, ...retained } = fixtures.cases;
  assert.ok(revision_missing && revision_cross_scope);
  assert.deepEqual(retained, previous.cases);
  const validate = schemaValidator(contract, 'ErrorResponse');
  for (const body of Object.values(retained)) assert.equal(validate(body), true);
  assert.equal(retained.catalog_absent.code, 'GW_BASE_UNAVAILABLE');
  assert.deepEqual(retained.catalog_absent.detail, { reason: 'base_unavailable' });
  assert.deepEqual(retained.catalog_invisible, retained.catalog_absent);
});
