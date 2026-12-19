import test from 'node:test';
import assert from 'node:assert/strict';
import { routes } from '../../apps/control-plane/routes.mjs';
import { BACKEND_SELECTION_HANDLERS } from '../../apps/control-plane/functions-api/backend-selection/index.mjs';

const path = '/v1/platform/functions/{actionId}/backend-selection';

test('operator selection routes expose GET and PUT with stable response and refusal contracts', async () => {
  const selectedRoutes = routes.filter(route => route.path === path);
  assert.deepEqual(selectedRoutes.map(route => route.method).sort(), ['GET', 'PUT']);
  assert.equal(selectedRoutes.find(route => route.method === 'PUT').audit, 'workspace.function.backend.select');
  let record;
  const pool = { connect: async () => ({
    release() {},
    async query(sql, args) {
      if (sql.startsWith('SELECT resource_id')) return { rows: [{ resource_id: 'f' }] };
      if (sql.startsWith('SELECT backend')) return { rows: record ? [record] : [] };
      if (sql.startsWith('INSERT INTO')) {
        if (record || args[5] !== 0) return { rows: [] };
        record = { backend: args[3], target_mode: 'wasm', generation: 1, actor: args[4], selected_at: '2026-12-17T00:00:00.000Z' };
        return { rows: [record] };
      }
      return { rows: [] };
    },
  }) };
  const ctx = { pool, env: { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'f' },
    identity: { trustKind: 'platform', roles: ['platform_operator'], tenantId: 't', workspaceId: 'w', sub: 'operator' },
    params: { actionId: 'f' } };
  const request = (method, body, overrides = {}) => {
    const route = selectedRoutes.find(route => route.method === method);
    assert.equal(route.auth, 'authenticated');
    return BACKEND_SELECTION_HANDLERS[route.localHandler]({ ...ctx, req: { method }, body, ...overrides });
  };
  const refusal = (statusCode, code) => ({ statusCode, body: { code, message: code } });
  for (const method of ['GET', 'PUT']) {
    assert.deepEqual(await request(method, {}, { env: {} }), refusal(404, 'NO_ROUTE'));
  }
  assert.deepEqual(await request('GET'), { statusCode: 200, body: { backend: 'knative', target_mode: null, generation: 0 } });
  const body = { backend: 'native', targetMode: 'wasm', generation: 0 };
  assert.deepEqual(await request('PUT', body, { env: { ...ctx.env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '' } }), refusal(403, 'FUNCTION_NOT_ALLOWLISTED'));
  assert.deepEqual(await request('PUT', { ...body, targetMode: undefined }), refusal(400, 'TARGET_MODE_REQUIRED'));
  assert.deepEqual(await request('PUT', { ...body, targetMode: 'oci' }), refusal(400, 'TARGET_MODE_UNSUPPORTED'));
  for (const scope of ['production', undefined]) {
    assert.deepEqual(await request('PUT', body, { env: { ...ctx.env, FUNCTIONS_INSTALLATION_SCOPE: scope } }), refusal(403, 'INSTALLATION_SCOPE_REJECTED'));
  }
  const accepted = await request('PUT', body);
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.body, { backend: 'native', target_mode: 'wasm', generation: 1, actor: 'operator', selected_at: '2026-12-17T00:00:00.000Z' });
  assert.deepEqual(await request('GET'), { statusCode: 200, body: accepted.body });
  assert.deepEqual(await request('PUT', body), refusal(409, 'STALE_GENERATION'));
});
