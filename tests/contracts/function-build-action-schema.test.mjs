import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv/dist/2020.js';
import { buildOut } from '../../apps/control-plane/function-builds/store.mjs';

for (const file of ['families/functions.openapi.json', 'control-plane.openapi.json']) {
  test(`source build action fields match the published schema in ${file}`, () => {
    const document = JSON.parse(readFileSync(`apps/control-plane-executor/openapi/${file}`));
    const schemas = document.components.schemas;
    const properties = schemas.FunctionAction.properties;
    const ajv = new Ajv({ strict: false, validateFormats: false });
    const validate = ajv.compile({ type: 'object', additionalProperties: false, properties: {
      status: properties.status,
      provisioning: { type: 'object', properties: { state: schemas.FunctionLifecycleState } },
      activeVersionId: properties.activeVersionId,
      servingRevisionId: properties.servingRevisionId,
      latestBuild: schemas.FunctionBuildSummary,
    } });
    for (const status of ['queued', 'building', 'failed', 'succeeded']) {
      for (const serving of [null, 'rev_123']) {
        const build = buildOut({ build_id: 'bld_123', function_id: 'fn_123', language: 'python', status,
          source_digest: 'sha256:abc', entrypoint: 'main', created_at: '2026-12-26T00:00:00Z' }, serving);
        const state = serving || status === 'succeeded' ? 'active' : status === 'failed' ? 'build_failed' : 'building';
        assert.ok(validate({ status: state, provisioning: { state }, activeVersionId: serving ? 'fnv_123' : null,
          servingRevisionId: serving, latestBuild: build }), JSON.stringify(validate.errors));
      }
    }
    assert.ok(validate({ latestBuild: null }));
    assert.match(document.paths['/v1/functions/actions/{resourceId}/invocations'].post.responses['409'].description, /FUNCTION_NOT_BUILT/);
  });
}
