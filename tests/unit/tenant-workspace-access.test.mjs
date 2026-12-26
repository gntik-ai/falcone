import test from 'node:test';
import assert from 'node:assert/strict';
import { putWorkspaceAccess, deleteWorkspaceAccess, listTenantUsers } from '../../apps/control-plane/tenant-user-handlers.mjs';
import { canMutateFunctionWorkspace } from '../../apps/control-plane/fn-handlers.mjs';

function fixture() {
  const state = { attributes: { tenant_id: ['tenant'], other: ['preserved'] }, profile: { username: 'member', email: 'member@example.test', firstName: 'First', lastName: 'Last', enabled: true, emailVerified: true }, roles: ['tenant_admin', 'custom'], events: [], writes: 0 };
  const ctx = {
    params: { tenantId: 'tenant', userId: 'user' }, body: { workspaceId: 'workspace', role: 'workspace_developer' },
    identity: { actorType: 'tenant_owner', tenantId: 'tenant', sub: 'actor' }, pool: {},
    store: {
      async getTenant(_pool, id) { return id === 'tenant' ? { id, iam_realm: 'tenant-realm' } : null; },
      async getWorkspaceInTenant(_pool, tenantId, id) { return ['workspace', 'second'].includes(id) && tenantId === 'tenant' ? { id, tenant_id: tenantId } : null; }
    },
    kcAdmin: {
      async getUser(realm, id) { assert.equal(realm, 'tenant-realm'); return id === 'user' ? { id, ...state.profile, attributes: structuredClone(state.attributes) } : null; },
      async listUsers() { return [{ id: 'user', attributes: structuredClone(state.attributes) }]; },
      async listUserRealmRoles() { return state.roles.map(name => ({ name })); },
      async updateUser(_realm, _id, patch) { state.writes++; state.attributes = structuredClone(patch.attributes);
        for (const key of Object.keys(state.profile)) state.profile[key] = patch[key] ?? null; },
      async removeRealmRoles(_realm, _id, roles) { state.writes++; state.roles = state.roles.filter(role => !roles.includes(role)); },
      async assignRealmRoles(_realm, _id, roles) { state.writes++; state.roles = [...new Set([...state.roles, ...roles])]; }
    },
    async recordAuditEvent(_pool, event) { state.events.push(event); }
  };
  return { ctx, state };
}

test('grant, change and removal preserve unrelated attributes and roles and record the actor and membership', async () => {
  const { ctx, state } = fixture();
  const profile = structuredClone(state.profile);
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 200);
  assert.deepEqual(state.profile, profile);
  assert.deepEqual(state.attributes, { tenant_id: ['tenant'], other: ['preserved'], workspace_id: ['workspace'] });
  assert.deepEqual(state.roles, ['tenant_admin', 'custom', 'workspace_developer']);
  const listed = await listTenantUsers(ctx);
  assert.equal(listed.body.items[0].workspaceId, 'workspace');
  assert.equal(listed.body.items[0].workspaceRole, 'workspace_developer');
  const identity = { actorType: 'tenant_owner', tenantId: 'tenant', roles: state.roles, workspaceId: 'workspace' };
  assert.equal(canMutateFunctionWorkspace(identity, { id: 'workspace', tenant_id: 'tenant' }), true);
  assert.equal(canMutateFunctionWorkspace(identity, { id: 'second', tenant_id: 'tenant' }), false);
  ctx.body.role = 'workspace_admin';
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 200);
  assert.deepEqual(state.roles, ['tenant_admin', 'custom', 'workspace_admin']);
  ctx.body = {};
  assert.equal((await deleteWorkspaceAccess(ctx)).statusCode, 200);
  assert.deepEqual(state.attributes, { tenant_id: ['tenant'], other: ['preserved'] });
  assert.deepEqual(state.roles, ['tenant_admin', 'custom']);
  assert.deepEqual(state.profile, profile);
  assert.deepEqual(state.events.map(event => [event.actionType, event.actorId, event.tenantId, event.workspaceId, event.newState.userId, event.newState.role]), [
    ['tenant.user.workspace-access.grant', 'actor', 'tenant', 'workspace', 'user', 'workspace_developer'],
    ['tenant.user.workspace-access.grant', 'actor', 'tenant', 'workspace', 'user', 'workspace_admin'],
    ['tenant.user.workspace-access.remove', 'actor', 'tenant', 'workspace', 'user', 'workspace_admin']
  ]);
});

test('binding to a second workspace returns a conflict without changes', async () => {
  const { ctx, state } = fixture();
  await putWorkspaceAccess(ctx); const before = structuredClone(state);
  ctx.body.workspaceId = 'second';
  const response = await putWorkspaceAccess(ctx);
  assert.equal(response.statusCode, 409); assert.equal(response.body.code, 'USER_BOUND_TO_OTHER_WORKSPACE');
  assert.deepEqual(state, before);
});

for (const action of [putWorkspaceAccess, deleteWorkspaceAccess]) {
  for (const actorType of ['tenant_member', 'tenant_developer', 'workspace_admin', 'workspace_developer']) test(`${action.name}: denies ${actorType}`, async () => {
    const { ctx, state } = fixture(); ctx.identity.actorType = actorType;
    assert.equal((await action(ctx)).statusCode, 403); assert.equal(state.writes, 0);
  });
  for (const foreign of ['tenant', 'user', 'user-attribute']) test(`${action.name}: hides foreign or unknown ${foreign}`, async () => {
    const { ctx, state } = fixture(); if (action === deleteWorkspaceAccess) ctx.body = {};
    if (foreign === 'tenant') ctx.params.tenantId = 'foreign';
    if (foreign === 'user') ctx.params.userId = 'foreign';
    if (foreign === 'user-attribute') state.attributes.tenant_id = ['foreign'];
    assert.deepEqual(await action(ctx), { statusCode: 404, body: { code: 'NOT_FOUND', message: 'Tenant, user or workspace not found' } });
    assert.equal(state.writes, 0);
  });
}
for (const workspaceId of ['foreign', 'unknown']) test(`hides ${workspaceId} workspace`, async () => {
  const { ctx, state } = fixture(); ctx.body.workspaceId = workspaceId;
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 404); assert.equal(state.writes, 0);
});
for (const role of ['tenant_owner', 'tenant_admin', 'superadmin', 'platform_admin', 'workspace_owner', '', null]) test(`rejects unsupported role ${role}`, async () => {
  const { ctx, state } = fixture(); ctx.body.role = role;
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 400); assert.equal(state.writes, 0);
});
for (const failure of ['update', 'remove', 'assign', 'audit']) test(`rolls back after a partial ${failure} failure`, async () => {
  const { ctx, state } = fixture();
  state.attributes.workspace_id = ['workspace']; state.roles.push('workspace_viewer');
  const before = structuredClone(state);
  const target = failure === 'audit' ? ctx : ctx.kcAdmin;
  const key = { update: 'updateUser', remove: 'removeRealmRoles', assign: 'assignRealmRoles', audit: 'recordAuditEvent' }[failure];
  const original = target[key]; let failed = false;
  target[key] = async (...args) => { if (!failed) { failed = true; if (failure !== 'audit') await original(...args); throw new Error('injected failure'); } return original(...args); };
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 502);
  assert.deepEqual(state.profile, before.profile); assert.deepEqual(state.attributes, before.attributes); assert.deepEqual(new Set(state.roles), new Set(before.roles)); assert.deepEqual(state.events, []);
});

test('removal cannot accept a tenant or platform role', async () => {
  const { ctx, state } = fixture(); ctx.body = { role: 'superadmin' };
  assert.equal((await deleteWorkspaceAccess(ctx)).statusCode, 400); assert.equal(state.writes, 0);
});

test('workspace viewer grants and removal preserve existing platform and workspace owner roles', async () => {
  const { ctx, state } = fixture(); state.roles.push('platform_admin', 'workspace_owner'); ctx.body.role = 'workspace_viewer';
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 200);
  assert.deepEqual(state.roles, ['tenant_admin', 'custom', 'platform_admin', 'workspace_owner', 'workspace_viewer']);
  ctx.body = {};
  assert.equal((await deleteWorkspaceAccess(ctx)).statusCode, 200);
  assert.deepEqual(state.roles, ['tenant_admin', 'custom', 'platform_admin', 'workspace_owner']);
});

test('concurrent grants cannot silently replace the single workspace binding', async () => {
  const { ctx, state } = fixture();
  const responses = await Promise.all([putWorkspaceAccess(ctx), putWorkspaceAccess({ ...ctx, body: { ...ctx.body, workspaceId: 'second' } })]);
  assert.deepEqual(responses.map(response => response.statusCode), [200, 409]);
  assert.deepEqual(state.attributes.workspace_id, ['workspace']);
  assert.equal(state.events.length, 1);
});

for (const failure of ['updateUser', 'removeRealmRoles', 'recordAuditEvent']) test(`removal restores access after ${failure} fails`, async () => {
  const { ctx, state } = fixture(); state.attributes.workspace_id = ['workspace']; state.roles.push('workspace_admin'); ctx.body = {};
  const before = structuredClone(state), target = failure === 'recordAuditEvent' ? ctx : ctx.kcAdmin;
  const original = target[failure]; let failed = false;
  target[failure] = async (...args) => { if (!failed) { failed = true; throw new Error('injected removal failure'); } return original(...args); };
  assert.equal((await deleteWorkspaceAccess(ctx)).statusCode, 502);
  assert.deepEqual(state.profile, before.profile); assert.deepEqual(state.attributes, before.attributes); assert.deepEqual(state.roles, before.roles); assert.deepEqual(state.events, []);
});

test('tenant users list paginates workspace memberships without dropping role information', async () => {
  const { ctx } = fixture(); let options;
  ctx.query = { max: '1', first: '2' };
  ctx.kcAdmin.listUsers = async (_realm, page) => { options = page; return [{ id: 'user', attributes: { workspace_id: 'workspace' } }]; };
  const result = await listTenantUsers(ctx);
  assert.deepEqual(options, { max: 1, first: 2 });
  assert.equal(result.body.page.after, '3'); assert.equal(result.body.items[0].workspaceId, 'workspace');
  assert.deepEqual(result.body.items[0].roles, ['tenant_admin', 'custom']);
  ctx.query.max = '1001'; assert.equal((await listTenantUsers(ctx)).statusCode, 400);
});

for (const actorType of ['tenant_owner', 'tenant_admin']) test(`${actorType} with workspace access still lists every tenant workspace`, async () => {
  const { LOCAL_HANDLERS } = await import('../../apps/control-plane/b-handlers.mjs');
  const { ctx } = fixture();
  ctx.identity = { ...ctx.identity, actorType, roles: [actorType, 'workspace_developer'], workspaceId: 'workspace', workspaceIds: ['workspace'] };
  ctx.query = {};
  ctx.pool = { async query(sql, values) {
    assert.match(sql, /WHERE tenant_id = \$3/);
    assert.deepEqual(values, [100, 0, 'tenant']);
    return { rows: ['workspace', 'second'].map(id => ({ id, tenant_id: 'tenant', total: 2 })) };
  } };
  const response = await LOCAL_HANDLERS.listWorkspaces(ctx);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.items.map(workspace => workspace.workspaceId), ['workspace', 'second']);
});

test('foreign and unknown workspace IDs return the same not-found response', async () => {
  const { ctx, state } = fixture();
  ctx.store.getWorkspaceInTenant = async (_pool, _tenantId, id) => id === 'foreign' ? { id, tenant_id: 'other-tenant' } : null;
  ctx.body.workspaceId = 'foreign'; const foreign = await putWorkspaceAccess(ctx);
  ctx.body.workspaceId = 'unknown'; const unknown = await putWorkspaceAccess(ctx);
  assert.deepEqual(foreign, unknown); assert.equal(foreign.statusCode, 404); assert.equal(state.writes, 0);
});

test('silently discarded workspace binding fails and restores the user without a grant audit', async () => {
  const { ctx, state } = fixture(); const before = structuredClone(state);
  const update = ctx.kcAdmin.updateUser;
  ctx.kcAdmin.updateUser = async (...args) => { await update(...args); delete state.attributes.workspace_id; };
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 502);
  assert.deepEqual(state.profile, before.profile);
  assert.deepEqual(state.attributes, before.attributes);
  assert.deepEqual(state.roles, before.roles);
  assert.deepEqual(state.events, []);
});

test('removes a deleted workspace binding and then grants another workspace', async () => {
  const { ctx, state } = fixture();
  state.attributes.workspace_id = ['deleted'];
  state.roles.push('workspace_admin');
  ctx.body = {};
  ctx.store.getWorkspaceInTenant = async () => { throw new Error('removal must not look up the workspace'); };
  assert.equal((await deleteWorkspaceAccess(ctx)).statusCode, 200);
  assert.equal(state.attributes.workspace_id, undefined);
  assert.deepEqual(state.roles, ['tenant_admin', 'custom']);
  assert.equal(state.events[0].workspaceId, 'deleted');
  assert.equal(state.events[0].newState.role, 'workspace_admin');
  ctx.store = fixture().ctx.store;
  ctx.body = { workspaceId: 'second', role: 'workspace_developer' };
  assert.equal((await putWorkspaceAccess(ctx)).statusCode, 200);
  assert.deepEqual(state.attributes.workspace_id, ['second']);
  assert.deepEqual(state.roles, ['tenant_admin', 'custom', 'workspace_developer']);
});
