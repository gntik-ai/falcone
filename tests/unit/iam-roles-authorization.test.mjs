import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';
import { routes } from '../../apps/control-plane/routes.mjs';

test('IAM role listing permits owning tenant admins and denies foreign tenants before Keycloak', async () => {
  const route = routes.find(route => route.method === 'GET' && route.path === '/v1/iam/realms/{realmId}/roles');
  assert.equal(route.auth, 'authenticated');
  for (const [identity, status] of [
    [{ actorType: 'tenant_admin', tenantId: 'own-tenant' }, 200],
    [{ actorType: 'tenant_owner', tenantId: 'own-tenant' }, 200],
    [{ actorType: 'tenant_admin', tenantId: 'foreign-tenant' }, 403],
    [{ actorType: 'tenant_user', tenantId: 'own-tenant' }, 403],
    [{ actorType: 'superadmin' }, 200],
  ]) {
    const calls = [];
    const response = await LOCAL_HANDLERS.iamListRoles({
      params: { realmId: 'own-realm' }, identity,
      pool: { async query() { return { rows: [{ id: 'own-tenant', iam_realm: 'own-realm' }] }; } },
      kcAdmin: { async listRealmRoles(realm) { calls.push(realm); return [{ id: 'role-1', name: 'tenant_developer' }]; } },
    });
    assert.equal(response.statusCode, status);
    assert.deepEqual(calls, status === 200 ? ['own-realm'] : []);
    if (status === 200) assert.equal(response.body.items[0].roleName, 'tenant_developer');
    else assert.equal(response.body.code, 'FORBIDDEN');
  }
});
