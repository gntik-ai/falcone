import test from 'node:test';
import assert from 'node:assert/strict';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { deriveIdentityFromClaims } from '../../apps/control-plane-executor/src/runtime/jwt-verify.mjs';
import { createApiKeyStore } from '../../apps/control-plane-executor/src/runtime/api-keys.mjs';
import { createLlmExecutor } from '../../apps/control-plane-executor/src/runtime/llm-executor.mjs';
import { createEmbeddingExecutor } from '../../apps/control-plane-executor/src/runtime/embedding-executor.mjs';
import { request } from '../helpers/http-request.mjs';

const W = 'fixture-workspace';
const TENANT = 'fixture-tenant';

test('verified SA claims cannot administer its workspace or access another workspace API keys', async () => {
  const server = createControlPlaneServer({ registry: {},
    apiKeyStore: createApiKeyStore({ pool: { query: async () => assert.fail('SA must not reach API-key storage') } }),
    llmExecutor: createLlmExecutor(), embeddingExecutor: createEmbeddingExecutor(),
    resolveWorkspaceTenant: async () => TENANT,
    jwtVerifier: { verify: async (_token, pathWorkspaceId) => deriveIdentityFromClaims({
      tenant_id: TENANT, sub: 'service-account-sa-worker',
      realm_access: { roles: ['workspace_service_account'] }, workspace_id: W,
    }, pathWorkspaceId) },
    logger: { error() {} },
  });
  const routes = [
    ['POST', `/v1/workspaces/${W}/api-keys`],
    ['DELETE', `/v1/workspaces/${W}/api-keys/fixture-key`],
    ['PUT', `/v1/workspaces/${W}/llm-provider`],
    ['DELETE', `/v1/workspaces/${W}/llm-provider`],
    ['PUT', `/v1/workspaces/${W}/embedding-provider`],
    ['DELETE', `/v1/workspaces/${W}/embedding-provider`],
    ['GET', `/v1/workspaces/${W}/api-keys`],
    ['GET', '/v1/workspaces/OTHER/api-keys'],
  ];
  for (const [method, path] of routes) {
    const result = await request(server, { method, path, headers: { authorization: 'Bearer fixture' },
      body: JSON.stringify({ providerType: 'mock', keyType: 'anon' }) });
    assert.equal(result.status, 403, `${method} ${path}`);
    assert.equal(result.body.code, 'FORBIDDEN');
  }
});

for (const role of ['tenant_owner', 'tenant_admin']) {
  for (const transport of ['jwt', 'headers']) test(`${role} user with a workspace role reaches another owned workspace via ${transport}`, async () => {
    const roles = [role, 'workspace_developer'];
    const headers = transport === 'jwt' ? { authorization: 'Bearer fixture' } : {
      'x-tenant-id': TENANT, 'x-auth-subject': 'fixture-user', 'x-actor-roles': roles.join(','),
      'x-workspace-id': W, 'x-actor-workspace-ids': W,
    };
    const server = createControlPlaneServer({ registry: {},
      apiKeyStore: createApiKeyStore({ pool: { query: async () => ({ rows: [] }) } }),
      eventsExecutor: { async executeEvents(params) {
        assert.equal(params.identity.workspaceId, 'second');
        return { topics: [] };
      } },
      resolveWorkspaceTenant: async id => id === 'foreign' ? 'other-tenant' : TENANT,
      ...(transport === 'jwt' ? { jwtVerifier: { verify: async (_token, pathWorkspaceId) => deriveIdentityFromClaims({
        tenant_id: TENANT, sub: 'fixture-user', realm_access: { roles }, workspace_id: W, workspace_ids: [W],
      }, pathWorkspaceId) } } : {}), logger: { error() {} },
    });
    for (const path of ['/v1/workspaces/second/api-keys', '/v1/events/workspaces/second/topics']) {
      assert.equal((await request(server, { method: 'GET', path, headers })).status, 200);
      const denied = await request(server, { method: 'GET', path: path.replace('second', 'foreign'), headers });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'CROSS_TENANT_VIOLATION');
    }
  });
  test(`${role} service account remains bound to its workspace`, async () => {
    const server = createControlPlaneServer({ registry: {},
      jwtVerifier: { verify: async (_token, pathWorkspaceId) => deriveIdentityFromClaims({
        tenant_id: TENANT, sub: 'service-account-worker', realm_access: { roles: [role, 'workspace_service_account'] }, workspace_id: W,
      }, pathWorkspaceId) }, resolveWorkspaceTenant: async () => TENANT,
    });
    const denied = await request(server, { method: 'GET', path: '/v1/events/workspaces/second/topics', headers: { authorization: 'Bearer fixture' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.message, 'Credential workspace does not match the requested workspace');
  });
}

test('a verified service-account identity with tenant roles retains its credential binding', async () => {
  const server = createControlPlaneServer({ registry: {}, jwtVerifier: { async verify() {
    return { tenantId: TENANT, workspaceId: W, credentialWorkspaceId: W, actorType: 'service_account', roles: ['tenant_admin'] };
  } } });
  const result = await request(server, { method: 'GET', path: '/v1/events/workspaces/second/topics', headers: { authorization: 'Bearer fixture' } });
  assert.equal(result.status, 403);
  assert.equal(result.body.message, 'Credential workspace does not match the requested workspace');
});

test('API keys retain their credential workspace binding', async () => {
  const server = createControlPlaneServer({ registry: {}, apiKeyStore: { async verifyKey() {
    return { tenantId: TENANT, workspaceId: W, keyId: 'fixture-key', keyType: 'service', dbRole: 'service_role' };
  } } });
  const result = await request(server, { method: 'GET', path: '/v1/events/workspaces/second/topics', headers: { apikey: 'flc_fixture' } });
  assert.equal(result.status, 403);
  assert.equal(result.body.message, 'Credential workspace does not match the requested workspace');
});
