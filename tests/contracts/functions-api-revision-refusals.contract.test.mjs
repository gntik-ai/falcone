import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import { invokeRefusal } from '../../apps/control-plane/synchronous-native-invoke.mjs';
import { compileSchema, schemaValidator } from './functions-api/support.mjs';

const directory = new URL('../../docs/contracts/serverless/functions-api/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, directory), 'utf8');
const contract = YAML.parse(read('openapi.v1.3.yaml'));
const fixtures = JSON.parse(read('refusals.v1.3.json'));
const route = '/v1/functions/actions/{resourceId}/invocations';

test('1.3.0 preserves 1.2.0 except version and the documented synchronous revision refusals', () => {
  const previous = YAML.parse(read('openapi.v1.2.yaml'));
  assert.equal(fixtures.version, '1.3.0');
  assert.equal(contract.info.version, fixtures.version);
  const normalized = structuredClone(contract);
  normalized.info.version = previous.info.version;
  const response = normalized.paths[route].post.responses['404'];
  assert.match(response.description, /GW_REVISION_UNAVAILABLE/);
  response.description = previous.paths[route].post.responses['404'].description;
  normalized.paths[route].post.responses['503'] = previous.paths[route].post.responses['503'];
  assert.equal(normalized.components.schemas.ErrorResponse.properties.code.pattern, '^(GW_[A-Z0-9_]+|REVISION_STARTING)$');
  normalized.components.schemas.ErrorResponse.properties.code.pattern = previous.components.schemas.ErrorResponse.properties.code.pattern;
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
  const { revision_missing, revision_cross_scope, revision_starting, ...retained } = fixtures.cases;
  assert.ok(revision_missing && revision_cross_scope && revision_starting);
  assert.deepEqual(retained, previous.cases);
  const validate = schemaValidator(contract, 'ErrorResponse');
  for (const body of Object.values(retained)) assert.equal(validate(body), true);
  assert.equal(retained.catalog_absent.code, 'GW_BASE_UNAVAILABLE');
  assert.deepEqual(retained.catalog_absent.detail, { reason: 'base_unavailable' });
  assert.deepEqual(retained.catalog_invisible, retained.catalog_absent);
});

test('synchronous 503 documents and validates the runtime readiness refusal and existing Knative body', () => {
  const response = contract.paths[route].post.responses['503'];
  const validate = compileSchema(contract, response.content['application/json'].schema);
  const result = invokeRefusal({ callerContext: { correlationId: 'corr-fixture-0001' } },
    { resource_id: 'res_abc123', tenant_id: 'tenant-fixture', workspace_id: 'workspace-fixture' }, 'starting');
  assert.equal(result.statusCode, 503);
  assert.equal(validate(result.body), true, JSON.stringify(validate.errors));
  assert.deepEqual({ ...result.body, requestId: 'req-fixture-0001', timestamp: '2026-11-03T00:00:00Z' },
    fixtures.cases.revision_starting);
  assert.equal(validate(fixtures.cases.revision_starting), true, JSON.stringify(validate.errors));
  assert.equal(validate({ code: 'KNATIVE_UNAVAILABLE', message: 'Knative runtime is unavailable.',
    mode: 'managed', state: 'unavailable', reason: 'NOT_READY', correlationId: 'corr-fixture-0001' }), true,
  JSON.stringify(validate.errors));
  assert.match(response.description, /REVISION_STARTING/);
  assert.match(response.description, /artifact_unavailable/);
  assert.equal(response.headers['Retry-After'].schema.const, '2');
});

test('1.4.0 preserves 1.3.0 except version and the Functions pool refusal', () => {
  const next = YAML.parse(read('openapi.v1.4.yaml'));
  const cases = JSON.parse(read('refusals.v1.4.json'));
  assert.equal(next.info.version, '1.4.0');
  assert.equal(cases.version, next.info.version);
  const { no_functions_pool, ...retained } = cases.cases;
  assert.ok(no_functions_pool);
  assert.deepEqual(retained, fixtures.cases);
  const normalized = structuredClone(next);
  normalized.info.version = contract.info.version;
  normalized.paths[route].post.responses['409'].description = contract.paths[route].post.responses['409'].description;
  normalized.components.schemas.ErrorResponse.properties.code.pattern = contract.components.schemas.ErrorResponse.properties.code.pattern;
  assert.deepEqual(normalized, contract);
});

test('the pool refusal the runtime sends validates against the published 409 response', () => {
  const next = YAML.parse(read('openapi.v1.4.yaml'));
  const response = next.paths[route].post.responses['409'];
  assert.match(response.description, /NO_FUNCTIONS_POOL/);
  const validate = compileSchema(next, response.content['application/json'].schema);
  const result = invokeRefusal({ callerContext: { correlationId: 'corr-fixture-0001' } },
    { resource_id: 'res_abc123', tenant_id: 'tenant-fixture', workspace_id: 'workspace-fixture' }, 'pool');
  assert.equal(result.statusCode, 409);
  assert.equal(validate(result.body), true, JSON.stringify(validate.errors));
  assert.deepEqual({ ...result.body, requestId: 'req-fixture-0001', timestamp: '2026-11-03T00:00:00Z' },
    JSON.parse(read('refusals.v1.4.json')).cases.no_functions_pool);
});


test('an unbuilt Function has a schema-valid plain 409 refusal', () => {
  const next = YAML.parse(read('openapi.v1.5.yaml'));
  const response = next.paths[route].post.responses['409'];
  assert.match(response.description, /FUNCTION_NOT_BUILT/);
  const validate = compileSchema(next, response.content['application/json'].schema);
  const result = invokeRefusal({ callerContext: { correlationId: 'corr-fixture-0001' } },
    { resource_id: 'res_abc123', tenant_id: 'tenant-fixture', workspace_id: 'workspace-fixture' }, 'unbuilt');
  assert.equal(result.statusCode, 409);
  assert.equal(validate(result.body), true, JSON.stringify(validate.errors));
  assert.deepEqual({ ...result.body, requestId: 'req-fixture-0001', timestamp: '2026-11-03T00:00:00Z' },
    JSON.parse(read('refusals.v1.5.json')).cases.function_not_built);
});

test('native capacity runtime refusal validates against the versioned and generated public 503 contracts', () => {
  const next = YAML.parse(read('openapi.v1.6.yaml'));
  const published = JSON.parse(fs.readFileSync(new URL('../../apps/control-plane-executor/openapi/families/functions.openapi.json', import.meta.url)));
  const unified = JSON.parse(fs.readFileSync(new URL('../../apps/control-plane-executor/openapi/control-plane.openapi.json', import.meta.url)));
  const runtime = invokeRefusal({ callerContext: { correlationId: 'corr-fixture-0001' } },
    { resource_id: 'res_abc123', tenant_id: 'tenant-fixture', workspace_id: 'workspace-fixture' }, 'busy');
  assert.equal(runtime.statusCode, 503);
  for (const document of [next, published, unified]) {
    const validate = compileSchema(document, document.paths[route].post.responses['503'].content['application/json'].schema);
    assert.equal(validate(runtime.body), true, JSON.stringify(validate.errors));
  }
  assert.deepEqual({ ...runtime.body, requestId: 'req-fixture-0001', timestamp: '2026-11-03T00:00:00Z' },
    JSON.parse(read('refusals.v1.6.json')).cases.worker_busy);
  const { worker_busy, ...retained } = JSON.parse(read('refusals.v1.6.json')).cases;
  assert.ok(worker_busy);
  assert.deepEqual(retained, JSON.parse(read('refusals.v1.5.json')).cases);
});
