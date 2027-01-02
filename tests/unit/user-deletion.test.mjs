// A tenant's administrator can delete a user; an approval only that user could decide passes to an
// administrator of the workspace (#2535). The identity service and the database are in-memory fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';
import { approvalOrphaned } from '../../apps/control-plane/approval-roles.mjs';
import { routes } from '../../apps/control-plane/routes.mjs';
import { matchApprover, ORPHANED_APPROVER_MATCH } from '../../apps/control-plane-executor/src/runtime/approval-policy.mjs';
import { createApprovalOverrideReader } from '../../apps/control-plane-executor/src/runtime/approval-role-reader.mjs';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = id(1), ADMIN = id(2), DEV = id(3), WSADMIN = id(4), OTHER_ADMIN = id(5), OFF = id(6), ROBOT = id(7);
const TENANTS = [
  { id: 'acme', iam_realm: 'acme', display_name: 'Acme' },
  { id: 'globex', iam_realm: 'globex', display_name: 'Globex' },
];

function identityService(users) {
  const realms = { acme: new Map(), globex: new Map(), 'in-falcone-platform': new Map() };
  for (const { realm = 'acme', roles = [], inherited = [], workspace, ...user } of users) {
    realms[realm].set(user.id, { enabled: true, username: `user-${user.id.slice(-2)}@example.test`, ...user, roles, inherited, attributes: workspace ? { workspace_id: [workspace] } : {} });
  }
  const missing = () => Object.assign(new Error('not found'), { kcStatus: 404 });
  const down = () => Object.assign(new Error('unreachable'), { kcStatus: 503 });
  const kc = {
    fail: new Set(), deleted: [],
    async getUser(realm, userId) {
      if (kc.fail.has('getUser')) throw down();
      const user = realms[realm]?.get(userId);
      if (!user) throw missing();
      return user;
    },
    // Effective roles include those from groups and composite roles; the role-members lookup does not.
    async listEffectiveRealmRoles(realm, userId) { const user = await kc.getUser(realm, userId); return [...user.roles, ...user.inherited].map(name => ({ name })); },
    async listUsers(realm, { first = 0, max = 100 } = {}) { return [...realms[realm].values()].slice(first, first + max); },
    async listRealmRoleUsers(realm, role) { return [...realms[realm].values()].filter(user => user.roles.includes(role)); },
    async findUsersByUsername(realm, username) { return [...realms[realm].values()].filter(user => user.username === username); },
    async findClient() { return null; },
    async getAccessTokenLifespan() { return 300; },
    async deleteUser(realm, userId) {
      if (kc.fail.has('before-removal')) throw down();
      if (realms[realm].delete(userId)) kc.deleted.push(userId);
      if (kc.fail.has('after-removal')) throw down();
    },
  };
  return kc;
}

const people = () => identityService([
  { id: OWNER, roles: ['tenant_owner'] }, { id: ADMIN, roles: ['tenant_admin'] },
  { id: DEV, roles: ['tenant_developer', 'workspace_developer'], workspace: 'ws-1' },
  { id: WSADMIN, roles: ['workspace_admin'], workspace: 'ws-1' },
  { id: OTHER_ADMIN, realm: 'globex', roles: ['tenant_owner'] },
]);

function database({ serviceAccounts = [] } = {}) {
  const db = {
    records: new Map(), audits: [],
    async query(sql, args = []) {
      if (/FROM tenants WHERE iam_realm/i.test(sql)) return { rows: TENANTS.filter(t => t.iam_realm === args[0]) };
      if (/FROM workspaces/i.test(sql) && !/service_accounts/.test(sql)) return { rows: [{ id: 'ws-1', tenant_id: 'acme', display_name: 'Billing' }] };
      if (/FROM service_accounts/i.test(sql)) return { rows: serviceAccounts.filter(row => row.tenant_id === args[0] && row.created_by === args[1]) };
      const key = `${args[0]}/${args[1]}`;
      if (/^SELECT actor_id/.test(sql)) return { rows: db.records.has(key) ? [db.records.get(key)] : [] };
      if (/INSERT INTO user_deletions/.test(sql)) {
        if (!db.records.get(key)?.completed_at) db.records.set(key, { tenant_id: args[2], actor_id: args[3], completed_at: null });
      }
      if (/UPDATE user_deletions/.test(sql)) {
        const record = db.records.get(key);
        if (!record || record.completed_at) return { rows: [] };
        record.completed_at = new Date();
        return { rows: [record] };
      }
      return { rows: [] };
    },
  };
  return db;
}

const remove = (kc, db, identity, userId, realm = 'acme') => LOCAL_HANDLERS.iamDeleteUser({
  identity, pool: db, kcAdmin: kc, params: { realmId: realm, userId },
  recordAuditEventInTransaction: async (_client, event) => { db.audits.push(event); },
});
const preview = (kc, db, identity, userId, realm = 'acme') => LOCAL_HANDLERS.iamGetUser({
  identity, pool: db, kcAdmin: kc, params: { realmId: realm, userId }, query: { view: 'deletion-preview' },
});

const caller = (actorType, extra = {}) => ({ sub: id(90), actorType, tenantId: 'acme', trustKind: 'tenant', roles: [actorType], ...extra });
const superadmin = caller('superadmin', { trustKind: 'platform', tenantId: null });

for (const [name, identity] of [
  ['superadmin', superadmin],
  ['platform_admin', { ...superadmin, roles: ['platform_admin'] }],
  ['tenant_owner', caller('tenant_owner')],
  ['tenant_admin', caller('tenant_owner', { roles: ['tenant_admin'] })],
]) {
  test(`${name} deletes a user, with one audit entry of ids only`, async () => {
    const kc = people(), db = database();
    const response = await remove(kc, db, identity, DEV);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(kc.deleted, [DEV]);
    assert.equal(db.audits.length, 1);
    assert.deepEqual(db.audits[0], { actionType: 'iam.user.delete', actorId: id(90), tenantId: 'acme', correlationId: undefined, newState: { userId: DEV, realmId: 'acme' } });
    assert.doesNotMatch(JSON.stringify(db.audits), /@/);
  });
}

for (const [name, identity] of [
  ['workspace_admin', caller('workspace_admin')],
  ['workspace developer', caller('tenant_member', { roles: ['workspace_developer'] })],
  ['tenant viewer', caller('tenant_member', { roles: ['tenant_viewer'] })],
  ['service account', caller('tenant_owner', { isServiceAccount: true })],
  ['platform operator', caller('internal', { trustKind: 'platform', tenantId: null })],
  ['tenant token carrying superadmin', caller('superadmin')],
  ['tenant token carrying platform_operator', caller('internal', { roles: ['platform_operator'] })],
]) {
  test(`${name} is refused and nothing changes`, async () => {
    const kc = people(), db = database();
    const response = await remove(kc, db, identity, DEV);
    assert.equal(response.statusCode, 403);
    assert.deepEqual([kc.deleted, db.audits, db.records.size], [[], [], 0]);
  });
}

test('another tenant\'s user answers like one that does not exist, also for platform role names in a tenant token', async () => {
  const kc = people(), db = database();
  for (const identity of [caller('tenant_owner'), caller('superadmin'), caller('superadmin', { roles: ['superadmin', 'tenant_owner'] })]) {
    const foreign = await remove(kc, db, identity, OTHER_ADMIN, 'globex');
    const unknown = await remove(kc, db, identity, id(99), 'globex');
    const noRealm = await remove(kc, db, identity, id(99), 'no-such-realm');
    assert.deepEqual([foreign, noRealm], [unknown, unknown]);
    assert.equal(foreign.statusCode, 404);
    assert.equal((await preview(kc, db, identity, OTHER_ADMIN, 'globex')).statusCode, 404);
  }
  // Its own realm never holds the other tenant's user.
  assert.equal((await remove(kc, db, caller('tenant_owner'), OTHER_ADMIN)).statusCode, 404);
  assert.deepEqual(kc.deleted, []);
});

test('a tenant token with platform role names does not reach another tenant\'s realm routes', async () => {
  const route = await LOCAL_HANDLERS.iamSetUserStatus({
    identity: caller('superadmin'), pool: database(), body: { enabled: false }, params: { realmId: 'globex', userId: OTHER_ADMIN },
    kcAdmin: { async setUserEnabled() { assert.fail('reached the identity service'); } },
  });
  assert.equal(route.statusCode, 403);
});

test('oneself is refused', async () => {
  const kc = people(), db = database();
  const response = await remove(kc, db, caller('tenant_owner', { sub: OWNER }), OWNER);
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, 'USER_DELETE_SELF');
  assert.deepEqual(kc.deleted, []);
});

test('the last tenant administrator is refused; disabled users and service accounts do not count', async () => {
  const kc = identityService([
    { id: OWNER, roles: ['tenant_owner'] }, { id: OFF, roles: ['tenant_admin'], enabled: false },
    { id: ROBOT, roles: ['tenant_admin'], username: 'service-account-robot' },
  ]);
  const db = database();
  const response = await remove(kc, db, superadmin, OWNER);
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, 'LAST_TENANT_ADMIN');
  assert.equal((await preview(kc, db, superadmin, OWNER)).body.refusal, 'LAST_TENANT_ADMIN');
  assert.deepEqual([kc.deleted, db.records.size], [[], 0]);
  // A disabled administrator can go: the number of administrators who count does not change.
  assert.equal((await remove(kc, db, superadmin, OFF)).statusCode, 200);
});

for (const role of ['tenant_owner', 'tenant_admin']) {
  test(`an administrator who inherits ${role} counts`, async () => {
    // Past the first page of users, so the whole realm is looked through.
    const others = Array.from({ length: 120 }, (_, n) => ({ id: id(100 + n) }));
    const kc = identityService([{ id: OWNER, roles: ['tenant_owner'] }, ...others, { id: ADMIN, inherited: [role] }]);
    const db = database();
    assert.equal((await preview(kc, db, superadmin, OWNER)).body.refusal, null);
    assert.equal((await remove(kc, db, superadmin, OWNER)).statusCode, 200);
    // Now the inheriting user is the last one.
    assert.equal((await remove(kc, db, superadmin, ADMIN)).body.code, 'LAST_TENANT_ADMIN');
  });
}

test('a disabled user who inherits an administrator role does not count', async () => {
  const kc = identityService([{ id: OWNER, roles: ['tenant_owner'] }, { id: OFF, inherited: ['tenant_admin'], enabled: false }]);
  assert.equal((await remove(kc, database(), superadmin, OWNER)).body.code, 'LAST_TENANT_ADMIN');
});

test('the workspace warning counts inherited roles of the same workspace only', async () => {
  const sole = async (...others) => {
    const kc = identityService([{ id: WSADMIN, inherited: ['workspace_admin'], workspace: 'ws-1' }, ...others]);
    return (await preview(kc, database(), caller('tenant_owner'), WSADMIN)).body.lastAdministratorOfWorkspace?.workspaceId ?? null;
  };
  assert.equal(await sole(), 'ws-1');
  assert.equal(await sole({ id: DEV, inherited: ['workspace_owner'], workspace: 'ws-2' }), 'ws-1');
  assert.equal(await sole({ id: DEV, inherited: ['workspace_owner'], workspace: 'ws-1' }), null);
});

for (const [name, identity] of [
  ['a platform service account with superadmin', { ...superadmin, isServiceAccount: true }],
  ['a platform service account known by its user name', { ...superadmin, username: 'service-account-automation' }],
  ['a platform service account with platform_operator', caller('internal', { trustKind: 'platform', tenantId: null, isServiceAccount: true })],
  ['a tenant service account with tenant_admin', caller('tenant_owner', { roles: ['tenant_admin'], isServiceAccount: true })],
]) {
  test(`${name} neither previews nor deletes`, async () => {
    const kc = people(), db = database();
    assert.equal((await remove(kc, db, identity, DEV)).statusCode, 403);
    assert.equal((await preview(kc, db, identity, DEV)).statusCode, 403);
    assert.deepEqual([kc.deleted, db.audits, db.records.size], [[], [], 0]);
  });
}

test('the preview states the realm\'s own token lifetime, and fails when it cannot be read', async () => {
  const kc = people(), db = database();
  kc.getAccessTokenLifespan = async () => 3600;
  assert.equal((await preview(kc, db, superadmin, DEV)).body.tokenValiditySeconds, 3660);
  for (const lookup of [async () => { throw new Error('down'); }, async () => null]) {
    kc.getAccessTokenLifespan = lookup;
    const response = await preview(kc, db, superadmin, DEV);
    assert.equal(response.statusCode, 502);
    assert.equal(response.body.code, 'TOKEN_LIFETIME_UNAVAILABLE');
    assert.equal(response.body.tokenValiditySeconds, undefined);
  }
});

test('two deletions at once leave one administrator', async () => {
  const kc = people(), db = database();
  const responses = await Promise.all([remove(kc, db, superadmin, OWNER), remove(kc, db, superadmin, ADMIN)]);
  assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 409]);
  assert.equal(kc.deleted.length, 1);
});

for (const failure of ['before-removal', 'after-removal']) {
  test(`an identity service failure ${failure} can be repeated and ends in the same state`, async () => {
    const kc = people(), db = database();
    kc.fail.add(failure);
    const first = await remove(kc, db, caller('tenant_owner'), DEV);
    assert.equal(first.statusCode, 502);
    assert.equal(first.body.code, 'DELETE_USER_FAILED');
    assert.equal(db.audits.length, 0);
    kc.fail.clear();
    for (let repeat = 0; repeat < 2; repeat++) assert.equal((await remove(kc, db, caller('tenant_owner'), DEV)).statusCode, 200);
    assert.deepEqual(kc.deleted, [DEV]);
    assert.equal(db.audits.length, 1);
  });
}

test('a process stopped after the removal writes its one entry on repetition; an unknown user is 404', async () => {
  const kc = people(), db = database();
  db.records.set(`acme/${DEV}`, { tenant_id: 'acme', actor_id: id(91), completed_at: null });
  await kc.deleteUser('acme', DEV);
  assert.equal((await remove(kc, db, caller('tenant_owner'), DEV)).statusCode, 200);
  assert.equal(db.audits.length, 1);
  assert.equal(db.audits[0].actorId, id(91));
  assert.equal((await remove(kc, db, caller('tenant_owner'), id(99))).statusCode, 404);
});

test('the preview names the service accounts, the sole administered workspace and the token validity', async () => {
  const kc = people();
  const db = database({ serviceAccounts: [{ id: 'sa-1', workspace_id: 'ws-1', display_name: 'nightly', workspace_name: 'Billing', tenant_id: 'acme', created_by: WSADMIN }] });
  const before = (await preview(kc, db, caller('tenant_owner'), WSADMIN)).body;
  assert.equal(before.refusal, null);
  assert.deepEqual(before.lastAdministratorOfWorkspace, { workspaceId: 'ws-1', name: 'Billing' });
  assert.deepEqual(before.serviceAccounts, [{ serviceAccountId: 'sa-1', name: 'nightly', workspaceId: 'ws-1', workspaceName: 'Billing' }]);
  assert.equal(before.apiKeyCreatorRecorded, false);
  assert.equal(before.tokenValiditySeconds, 360);
  // Decision on #2535: a warning with the workspace's name, never a refusal.
  assert.equal((await remove(kc, db, caller('tenant_owner'), WSADMIN)).statusCode, 200);
  const after = (await preview(kc, db, caller('tenant_owner'), WSADMIN)).body;
  assert.equal(after.deleted, true);
  assert.equal(after.serviceAccounts.length, 1);
});

for (const [name, roles] of [['workspace_admin', { roles: ['workspace_admin'] }], ['an inherited workspace_owner', { inherited: ['workspace_owner'] }]]) {
  // Decision on #2535 (2 January 2027): only the last administrator of a tenant is refused.
  test(`the last administrator of a workspace (${name}) is warned about by name and can be deleted`, async () => {
    const kc = identityService([{ id: OWNER, roles: ['tenant_owner'] }, { id: WSADMIN, ...roles, workspace: 'ws-1' }]);
    const db = database();
    const shown = (await preview(kc, db, superadmin, WSADMIN)).body;
    assert.equal(shown.refusal, null);
    assert.deepEqual(shown.lastAdministratorOfWorkspace, { workspaceId: 'ws-1', name: 'Billing' });
    assert.equal((await remove(kc, db, caller('tenant_owner'), WSADMIN)).statusCode, 200);
    assert.deepEqual([kc.deleted, db.audits.length], [[WSADMIN], 1]);
  });
}

const ask = (kc, users, identity = { trustKind: 'tenant', tenantId: 'acme', sub: WSADMIN }, workspaceId = 'ws-1') =>
  approvalOrphaned({ identity, body: { workspaceId, users } }, kc);

test('the approver check allows only a workspace administrator when no named user exists', async () => {
  const kc = people();
  assert.deepEqual((await ask(kc, [id(99), 'gone@example.test'])).body, { eligible: true });
  for (const users of [[DEV], [id(99), DEV], [`user-${DEV.slice(-2)}@example.test`]]) assert.equal((await ask(kc, users)).body.eligible, false);
  assert.equal((await ask(kc, [id(99)], { trustKind: 'tenant', tenantId: 'acme', sub: DEV })).body.eligible, false);
  assert.equal((await ask(kc, [id(99)], undefined, 'ws-2')).body.eligible, false);
  kc.fail.add('getUser');
  assert.equal((await ask(kc, [id(99)])).statusCode, 503);
});

test('an existing approver whose id is not a UUID is found by that id', async () => {
  const federated = 'f:ldap-provider:jdoe', imported = 'legacy-operator-7';
  const kc = identityService([
    { id: WSADMIN, roles: ['workspace_admin'], workspace: 'ws-1' },
    { id: federated }, { id: imported, realm: 'in-falcone-platform' },
  ]);
  for (const users of [[federated], [imported], [id(99), federated]]) assert.equal((await ask(kc, users)).body.eligible, false, users.join());
  assert.equal((await ask(kc, ['f:ldap-provider:gone', 'legacy-gone'])).body.eligible, true);
  const getUser = kc.getUser;
  kc.getUser = async (realm, userId) => {
    if (userId === federated) throw Object.assign(new Error('federation provider unreachable'), { kcStatus: 500 });
    return getUser(realm, userId);
  };
  assert.equal((await ask(kc, [federated])).statusCode, 503);
});

test('a service account that exists is an approver that exists', async () => {
  const kc = people();
  kc.findClient = async (_realm, clientId) => clientId === 'nightly' ? { id: 'c1' } : null;
  assert.equal((await ask(kc, ['service-account-nightly'])).body.eligible, false);
  assert.equal((await ask(kc, ['service-account-gone'])).body.eligible, true);
});

const decider = { actorId: WSADMIN, username: 'wsadmin', tenantId: 'acme', workspaceId: 'ws-1', roles: ['workspace_admin'] };
const noRoles = async () => [];

test('the executor applies the exception only to steps that name users and nothing else', async () => {
  const yes = async () => true;
  assert.equal(await matchApprover({ approvers: [`user:${DEV}`] }, decider, noRoles, 'Bearer x', yes), ORPHANED_APPROVER_MATCH);
  const refused = { statusCode: 403, code: 'APPROVER_NOT_ALLOWED' };
  await assert.rejects(matchApprover({ approvers: [`user:${DEV}`, 'role:tenant_owner'] }, decider, noRoles, 'Bearer x', yes), refused);
  await assert.rejects(matchApprover({ approvers: [] }, decider, noRoles, 'Bearer x', yes), refused);
  await assert.rejects(matchApprover({ approvers: [`user:${DEV}`] }, decider, noRoles, 'Bearer x', async () => false), refused);
  for (const identity of [{ ...decider, serviceAccount: true }, { ...decider, keyId: 'k' }, { ...decider, platformCaller: true }]) {
    await assert.rejects(matchApprover({ approvers: [`user:${DEV}`] }, identity, noRoles, 'Bearer x', yes), refused);
  }
  await assert.rejects(matchApprover({ approvers: [`user:${DEV}`] }, decider, noRoles, 'Bearer x', async () => { throw new Error('down'); }),
    { statusCode: 503, code: 'APPROVER_IDENTITY_UNAVAILABLE_RETRY' });
});

test('the executor reader asks the control plane, and counts an active API key as existing', async () => {
  assert.equal(routes.find(route => route.path === '/internal/approval-orphaned').method, 'POST');
  const requests = [];
  const read = createApprovalOverrideReader({
    upstream: 'http://control-plane', apiKeyStore: { listKeys: async () => [{ id: 'key-1', status: 'active' }, { id: 'key-2', status: 'revoked' }] },
    fetchImpl: async (url, options) => { requests.push([url.pathname, JSON.parse(options.body)]); return Response.json({ eligible: true }); },
  });
  assert.equal(await read(decider, 'Bearer x', ['key-1']), false);
  assert.equal(await read(decider, 'Bearer x', ['key-2']), true);
  assert.deepEqual(requests, [['/internal/approval-orphaned', { workspaceId: 'ws-1', users: ['key-2'] }]]);
});
