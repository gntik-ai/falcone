import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';

for (const file of ['families/functions.openapi.json', 'control-plane.openapi.json']) {
  test(`${file} documents the native engine negotiation refusal`, () => {
    const document = JSON.parse(readFileSync(`apps/control-plane-executor/openapi/${file}`));
    const response = document.paths['/v1/functions/actions/{resourceId}/invocations'].post.responses['503'];
    const schema = JSON.parse(JSON.stringify({
      ...response.content['application/json'].schema, definitions: document.components.schemas,
    }).replaceAll('#/components/schemas/', '#/definitions/'));
    const validate = new Ajv({ strict: false, formats: { 'date-time': true } }).compile(schema);
    const refusal = { requestId: 'request', correlationId: 'correlation', timestamp: new Date().toISOString(),
      resource: { type: 'function_action', id: 'fn', path: '/v1/functions/actions/fn/invocations' }, status: 503, code: 'NATIVE_WORKER_ENGINE_UNAVAILABLE',
      message: 'No compatible worker accepted the call during the pool update.',
      detail: { reason: 'engine_version_mismatch' }, retryable: true };
    assert.equal(validate(refusal), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...refusal, detail: { reason: 'at_capacity' } }), false);
    assert.ok(response.headers['Retry-After'].schema.enum.includes('1'));
  });
}
