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

for (const file of ['families/functions.openapi.json', 'control-plane.openapi.json']) {
  for (const state of ['never built', 'queued', 'building', 'failed', 'healthy']) {
    test(`real Function detail and inventory match complete schemas: ${state} in ${file}`, async () => {
      const { FN_HANDLERS } = await import('../../apps/control-plane/fn-handlers.mjs');
      const document = JSON.parse(readFileSync(`apps/control-plane-executor/openapi/${file}`));
      const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
      ajv.addSchema({ $id: 'functions', components: document.components });
      const now = '2026-12-26T00:00:00Z';
      const row = {
        resource_id: 'fn_12345678-abc', tenant_id: 'tenant-123', workspace_id: 'workspace-123', action_name: 'hello',
        runtime: 'python:3.12', entrypoint: 'main', source_code: 'def main(params): return params',
        memory_mb: 256, timeout_ms: 60000, created_at: now, updated_at: now,
        secret_refs: [{ name: 'workspace-secret', env: 'WORKSPACE_SECRET' }], allowed_hosts: ['api.example.com'],
      };
      const serving = state === 'healthy' ? 'rev_123' : null;
      const build = state === 'never built' ? null : {
        build_id: 'bld_123', function_id: row.resource_id, language: 'python',
        status: serving ? 'succeeded' : state, source_digest: 'sha256:abc', entrypoint: 'main',
        created_at: now, revision_id: serving, code: state === 'failed' ? 'SYNTAX_ERROR' : null,
        message: state === 'failed' ? 'Invalid syntax' : null, line: state === 'failed' ? 1 : null,
      };
      const ctx = {
        params: { actionId: row.resource_id, workspaceId: row.workspace_id },
        identity: { sub: 'owner', tenantId: row.tenant_id, workspaceIds: [row.workspace_id], roles: ['workspace_owner'] },
        env: { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_SOURCE_BUILD: 'beta' },
        store: {
          getWorkspace: async () => ({ id: row.workspace_id, tenant_id: row.tenant_id }),
          getFnAction: async () => row, listFnActions: async () => [row], latestFnActivation: async () => null,
          getFnActionVersionSummary: async () => ({ activeVersionId: 'fnv_123', versionCount: 1, rollbackAvailable: false }),
        },
        pool: { query: async (sql) => {
          if (sql.includes('FROM function_route_generations')) return { rows: serving ? [{ generation: 1, targets: [{ revision_id: serving, weight: 100 }] }] : [] };
          if (sql.includes('FROM function_builds')) return { rows: build ? [build] : [] };
          throw new Error(`Unexpected query: ${sql}`);
        } },
      };
      for (const [handler, schema] of [['fnActionDetail', 'FunctionAction'], ['fnInventory', 'FunctionInventory']]) {
        const response = await FN_HANDLERS[handler](ctx);
        assert.equal(response.statusCode, 200);
        const body = JSON.parse(JSON.stringify(response.body));
        const action = schema === 'FunctionAction' ? body : body.actions[0];
        assert.equal(action.status, serving ? 'active' : state === 'failed' ? 'build_failed' : 'building');
        assert.equal(action.activeVersionId, serving ? 'fnv_123' : null);
        assert.equal(action.servingRevisionId, serving);
        assert.deepEqual(action.latestBuild, build ? buildOut(build, serving) : null);
        assert.deepEqual(action.execution.allowedHosts, ['api.example.com']);
        assert.deepEqual(action.execution.secrets, [{ name: 'workspace-secret', env: 'WORKSPACE_SECRET' }]);
        const validate = ajv.compile({ $ref: `functions#/components/schemas/${schema}` });
        assert.ok(validate(body), JSON.stringify(validate.errors));
      }
    });
  }
}
