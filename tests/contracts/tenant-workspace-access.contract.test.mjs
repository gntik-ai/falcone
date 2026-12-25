import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { routes } from '../../apps/control-plane/routes.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const document = read('apps/control-plane-executor/openapi/control-plane.openapi.json');
const family = read('apps/control-plane-executor/openapi/families/tenants.openapi.json');
const catalog = read('packages/internal-contracts/src/public-route-catalog.json').routes;
const gateway = read('deploy/gateway-config/public-route-catalog.json');
const users = '/v1/tenants/{tenantId}/users';
const access = `${users}/{userId}/workspace-access`;

for (const [method, path, operationId] of [['GET', users, 'listTenantUsers'], ['PUT', access, 'putWorkspaceAccess'], ['DELETE', access, 'deleteWorkspaceAccess']]) {
  test(`${operationId} is published consistently in the API, route catalogue, gateway and runtime`, () => {
    assert.equal(document.paths[path][method.toLowerCase()].operationId, operationId);
    assert.deepEqual(family.paths[path][method.toLowerCase()], document.paths[path][method.toLowerCase()]);
    assert.ok(catalog.some(route => route.method === method && route.path === path && route.operationId === operationId));
    assert.ok(gateway.some(route => route.method === method && route.path === path));
    assert.ok(routes.some(route => route.method === method && route.path === path && route.localHandler === operationId && route.auth === 'authenticated'));
  });
}

test('workspace access contract accepts only the three workspace roles and exposes membership fields', () => {
  const schema = document.components.schemas.TenantUserWorkspaceAccessWrite;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['workspaceId', 'role']);
  assert.deepEqual(schema.properties.role.enum, ['workspace_viewer', 'workspace_developer', 'workspace_admin']);
  assert.ok(document.components.schemas.TenantUserMembership.required.includes('workspaceId'));
  assert.ok(document.components.schemas.TenantUserMembership.required.includes('workspaceRole'));
  assert.match(document.paths[access].put.responses['409'].description, /USER_BOUND_TO_OTHER_WORKSPACE/);
});
