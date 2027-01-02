import test from 'node:test';
import assert from 'node:assert/strict';
import { consoleRights } from '../../apps/control-plane/console-rights.mjs';
import { canManageTenant, canReadTenantMetrics } from '../../apps/control-plane/tenant-scope.mjs';

for (const [role, actorType, manages] of [
  ['platform_admin', 'superadmin', true], ['tenant_admin', 'tenant_admin', true],
  ['workspace_developer', 'user', false], ['workspace_viewer', 'user', false],
  ['tenant_developer', 'user', false]
]) {
  test(`${role} console rights agree with the page handlers and reject another tenant`, () => {
    const identity = { actorType, roles: [role], tenantId: 'own', trustKind: 'platform' };
    for (const tenantId of ['own', 'other']) {
      const rights = consoleRights(identity, tenantId);
      assert.equal(rights.quota, canReadTenantMetrics(identity, tenantId));
      assert.equal(rights.users, canManageTenant(identity, tenantId));
      assert.equal(rights.inventory, actorType === 'superadmin' || tenantId === 'own');
      assert.equal(rights.operations, rights.inventory);
    }
    assert.equal(consoleRights(identity, 'own').users, manages);
  });
}

test('an untrusted platform role cannot advertise access to metrics', () => {
  assert.equal(consoleRights({ actorType: 'user', tenantId: 'own', roles: ['platform_admin'] }, 'own').quota, false);
});
