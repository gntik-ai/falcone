import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { canAccessFunctionWorkspace, canMutateFunctionWorkspace } from '../../apps/control-plane/fn-handlers.mjs';
import assert from 'node:assert/strict';
import { createAlphaProofOperator } from '../../apps/control-plane/alpha-proof-operator.mjs';
import { createSaRevocationCheck } from '../../apps/control-plane/sa-revocation.mjs';
import { createSaRevocationCheck as createExecutorRevocationCheck } from '../../apps/control-plane-executor/src/runtime/sa-revocation.mjs';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';

function context() {
  const writes = [], rows = [];
  const ws = { id: 'workspace', tenant_id: 'tenant', slug: 'alpha-functions', environment: 'staging' };
  const tenant = { id: 'tenant', slug: 'alpha-proofs', status: 'active', iam_realm: 'tenant' };
  return { writes, rows, ws, tenant, params: { workspaceId: ws.id }, body: { alphaProofOperator: true },
    identity: { trustKind: 'platform', actorType: 'superadmin', sub: 'administrator' },
    env: { ALPHA_PROOF_SCOPE: 'falcone-staging', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
      KEYCLOAK_ISSUER: 'https://identity.example/realms/platform', KEYCLOAK_AUDIENCE: 'console' },
    store: { getWorkspace: async () => ws, getTenant: async () => tenant, listServiceAccounts: async () => ({ items: rows }),
      insertServiceAccount: async (_pool, sa) => { rows.push({ id: sa.id, kc_client_id: sa.kcClientId }); writes.push(sa); return sa; } },
    kcAdmin: { listUserRealmRoles: async () => [{ name: 'workspace_admin' }], createRealmRole: async () => {}, findClient: async (_realm, clientId) => rows.some(row => row.kc_client_id === clientId) ? { id: 'client' } : null, createConfidentialClient: async (realm, options) => { writes.push({ realm, options }); return 'client'; },
      getServiceAccountUser: async (realm, uuid) => { assert.equal(realm, 'platform'); assert.equal(uuid, 'client'); return { id: 'user' }; }, assignRealmRoles: async (...args) => writes.push(args),
      setClientEnabled: async (...args) => writes.push(args), ensureClientDefaultScope: async () => {} },
  };
}

test('only a staging platform administrator can provision proof operators in dedicated workspaces', async () => {
  for (const change of [ctx => { delete ctx.env.ALPHA_PROOF_SCOPE; }, ctx => { ctx.env.FUNCTIONS_INSTALLATION_SCOPE = 'production'; },
    ctx => { ctx.identity.trustKind = 'tenant'; }, ctx => { ctx.identity.actorType = 'tenant_owner'; },
    ctx => { ctx.ws.slug = 'customer'; }, ctx => { ctx.tenant.slug = 'customer'; }, ctx => { ctx.ws.environment = 'prod'; }]) {
    const ctx = context(); change(ctx);
    assert.equal((await createAlphaProofOperator(ctx)).statusCode, 403);
    assert.equal(ctx.writes.length, 0);
  }
});

test('proof operator has fixed tenant/workspace claims and workspace write role and is reused without writes', async () => {
  const ctx = context();
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 201);
  const client = ctx.writes[0];
  assert.equal(client.realm, 'platform');
  assert.equal(client.options.enabled, false);
  assert.equal(client.options.protocolMappers.find(m => m.name === 'tenant_id').config['claim.value'], 'tenant');
  assert.equal(client.options.protocolMappers.find(m => m.name === 'workspace_id').config['claim.value'], 'workspace');
  assert.deepEqual(ctx.writes[1], ['platform', 'user', ['platform_operator', 'workspace_admin']]);
  assert.deepEqual(ctx.writes.at(-1), ['platform', 'client', true]);
  const count = ctx.writes.length;
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 200);
  assert.equal(ctx.writes.length, count);
});

test('partial operator state is refused and provisioning failure leaves the client disabled', async () => {
  const ctx = context(); ctx.kcAdmin.findClient = async () => ({ id: 'client' });
  assert.equal((await createAlphaProofOperator(ctx)).body.code, 'ALPHA_PROOF_OPERATOR_PARTIAL');
  assert.equal(ctx.writes.length, 0);
  ctx.kcAdmin.findClient = async () => null;
  ctx.kcAdmin.assignRealmRoles = async () => { throw new Error('untrusted upstream error'); };
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 502);
  assert.deepEqual(ctx.writes.at(-1), ['platform', 'client', false]);
});

test('platform proof revocation is enabled only explicitly and rejects absent, revoked and stale state', async () => {
  let row = { status: 'active', credentials_invalidated_at: null };
  const store = { getServiceAccountAuthStateByClientId: async (_pool, clientId, realm) => {
    assert.equal(clientId, 'sa-alpha-proof-workspace'); assert.equal(realm, 'platform'); return row;
  } };
  const claims = { azp: 'sa-alpha-proof-workspace', iat: 1 };
  const options = { pool: {}, store, platformRealm: 'platform', cacheMs: 0, logger: null };
  assert.equal(await createSaRevocationCheck(options)(claims, { kind: 'platform' }), true);
  const check = createSaRevocationCheck({ ...options, alphaProofScope: 'falcone-staging' });
  assert.equal(await check(claims, { kind: 'platform' }), false);
  for (const state of [null, { status: 'revoked' }, { status: 'active', credentials_invalidated_at: new Date(10000) }]) {
    row = state; assert.equal(await check(claims, { kind: 'platform' }), true);
  }
});

test('tenant administrators cannot issue, rotate, revoke or delete platform proof credentials', async () => {
  for (const operation of ['issueCredential', 'rotateCredential', 'revokeCredential', 'deleteServiceAccount']) {
    const ctx = context(); ctx.identity = { actorType: 'tenant_owner', tenantId: 'tenant', trustKind: 'tenant' };
    ctx.store.getServiceAccount = async () => ({ id: 'operator', workspace_id: 'workspace', kc_client_id: 'sa-alpha-proof-workspace' });
    assert.equal((await LOCAL_HANDLERS[operation](ctx)).statusCode, 403);
    assert.equal(ctx.writes.length, 0);
  }
});


test('executor and control plane agree on opt-in staging operator revocation', async () => {
  const claims = { azp: 'sa-alpha-proof-workspace', iat: 1 };
  for (const alphaProofScope of [undefined, 'production', 'falcone-staging']) {
    for (const row of [null, { status: 'active' }, { status: 'revoked' }]) {
      const options = { pool: {}, platformRealm: 'platform', cacheMs: 0, logger: null, alphaProofScope };
      const control = createSaRevocationCheck({ ...options, store: { getServiceAccountAuthStateByClientId: async () => row } });
      const executor = createExecutorRevocationCheck({ ...options, lookupAuthState: async () => row });
      for (const trust of [{ kind: 'platform' }, undefined]) {
        assert.equal(await executor(claims, trust), await control(claims, trust));
      }
    }
  }
});

test('invoker uses the supplied secret, scoped invocation role and existing revocation registration', async () => {
  const ctx = context();
  ctx.ws.slug = 'alpha-functions';
  ctx.body = { alphaProofInvoker: true, clientSecret: randomBytes(32).toString('hex') };
  assert.equal((await LOCAL_HANDLERS.createServiceAccount(ctx)).statusCode, 201);
  const { options } = ctx.writes[0];
  assert.equal(options.clientId, 'sa-alpha-proof-invoker-workspace');
  assert.equal(options.secret, ctx.body.clientSecret);
  assert.equal(options.enabled, false);
  assert.equal(options.attributes['access.token.signed.response.alg'], 'RS256');
  assert.equal(options.protocolMappers.find(m => m.name === 'alpha-proof-audience').config['included.custom.audience'], 'console');
  assert.deepEqual(ctx.writes[1], ['platform', 'user', ['workspace_operator']]);
  assert.equal(ctx.writes[2].kcClientId, options.clientId);
  assert.deepEqual(ctx.writes[3], ['platform', 'client', true]);
  const count = ctx.writes.length;
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 200);
  assert.equal(ctx.writes.length, count);
  const identity = { trustKind: 'platform', tenantId: 'tenant', workspaceId: 'workspace', workspaceIds: ['workspace'], roles: ['workspace_operator'] };
  assert.equal(canAccessFunctionWorkspace(identity, { id: 'workspace', tenant_id: 'tenant' }, 'invoke'), true);
  assert.equal(canAccessFunctionWorkspace(identity, { id: 'other', tenant_id: 'tenant' }, 'invoke'), false);
  assert.equal(canAccessFunctionWorkspace(identity, { id: 'workspace', tenant_id: 'other' }, 'invoke'), false);
  assert.equal(canMutateFunctionWorkspace(identity, { id: 'workspace', tenant_id: 'tenant' }), false);
  const check = createSaRevocationCheck({ pool: {}, platformRealm: 'platform', alphaProofScope: 'falcone-staging', cacheMs: 0,
    store: { getServiceAccountAuthStateByClientId: async () => null }, logger: null });
  assert.equal(await check({ azp: options.clientId }, { kind: 'platform' }), true);
});

test('invoker refuses wrong workspace and malformed secret before writes', async () => {
  for (const change of [ctx => { ctx.ws.slug = 'alpha-flows'; }, ctx => { ctx.body.clientSecret += '\n'; },
    ctx => { delete ctx.body.clientSecret; }, ctx => { ctx.identity.trustKind = 'tenant'; }]) {
    const ctx = context(); ctx.ws.slug = 'alpha-functions';
    ctx.body = { alphaProofInvoker: true, clientSecret: randomBytes(32).toString('hex') };
    change(ctx);
    assert.ok((await createAlphaProofOperator(ctx)).statusCode >= 400);
    assert.equal(ctx.writes.length, 0);
  }
});

test('fetcher has no realm roles and remains disabled until its revocation handle is stored', async () => {
  const ctx = context();
  ctx.env.FUNCTIONS_NATIVE_ALPHA = 'true';
  ctx.body = { alphaProofFetcher: true, clientSecret: randomBytes(32).toString('hex') };
  assert.equal((await LOCAL_HANDLERS.createServiceAccount(ctx)).statusCode, 201);
  const { options } = ctx.writes[0];
  assert.equal(options.clientId, 'sa-alpha-proof-fetcher-workspace');
  assert.equal(options.serviceAccountsEnabled, true);
  assert.equal(options.standardFlowEnabled, false);
  assert.equal(options.secret, ctx.body.clientSecret);
  assert.equal(options.enabled, false);
  assert.equal(options.attributes['access.token.signed.response.alg'], 'RS256');
  assert.deepEqual(options.defaultClientScopes, []);
  assert.equal(ctx.writes[1].kcClientId, options.clientId);
  assert.deepEqual(ctx.writes[2], ['platform', 'client', true]);
  const count = ctx.writes.length;
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 200);
  assert.equal(ctx.writes.length, count);
});

test('fetcher refuses unsafe scope, identity, workspace and secret without writes', async () => {
  for (const change of [ctx => { delete ctx.env.ALPHA_PROOF_SCOPE; }, ctx => { delete ctx.env.FUNCTIONS_NATIVE_ALPHA; },
    ctx => { ctx.env.FUNCTIONS_INSTALLATION_SCOPE = 'production'; }, ctx => { ctx.identity.trustKind = 'tenant'; },
    ctx => { ctx.identity.actorType = 'tenant_owner'; }, ctx => { ctx.ws.slug = 'alpha-flows'; },
    ctx => { ctx.tenant.slug = 'customer'; }, ctx => { ctx.ws.environment = 'production'; },
    ctx => { ctx.body.clientSecret += '\n'; }, ctx => { delete ctx.body.clientSecret; },
    ctx => { ctx.body.alphaProofInvoker = true; }]) {
    const ctx = context(); ctx.env.FUNCTIONS_NATIVE_ALPHA = 'true';
    ctx.body = { alphaProofFetcher: true, clientSecret: randomBytes(32).toString('hex') };
    change(ctx);
    assert.ok((await createAlphaProofOperator(ctx)).statusCode >= 400);
    assert.deepEqual(ctx.writes, []);
  }
});

test('partial fetcher state refuses adoption and failed handle storage leaves it disabled', async () => {
  const ctx = context(); ctx.env.FUNCTIONS_NATIVE_ALPHA = 'true';
  ctx.body = { alphaProofFetcher: true, clientSecret: randomBytes(32).toString('hex') };
  ctx.kcAdmin.findClient = async () => ({ id: 'existing' });
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 409);
  assert.deepEqual(ctx.writes, []);
  ctx.kcAdmin.findClient = async () => null;
  ctx.store.insertServiceAccount = async () => { throw new Error('store unavailable'); };
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 502);
  assert.deepEqual(ctx.writes.at(-1), ['platform', 'client', false]);
});

test('existing proof operator receives the missing workspace write role without credential rotation', async () => {
  const ctx = context();
  ctx.rows.push({ id: 'existing', kc_client_id: 'sa-alpha-proof-workspace' });
  ctx.kcAdmin.listUserRealmRoles = async () => [{ name: 'platform_operator' }];
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 200);
  assert.deepEqual(ctx.writes, [['platform', 'user', ['workspace_admin']]]);
  const identity = { tenantId: 'tenant', workspaceId: 'workspace', roles: ['platform_operator', 'workspace_admin'] };
  assert.equal(canMutateFunctionWorkspace(identity, ctx.ws), true);
  assert.equal(canMutateFunctionWorkspace({ ...identity, tenantId: 'other' }, ctx.ws), false);
});

test('existing operator role reconciliation fails closed without rotating credentials', async () => {
  const ctx = context();
  ctx.rows.push({ id: 'existing', kc_client_id: 'sa-alpha-proof-workspace' });
  ctx.kcAdmin.listUserRealmRoles = async () => { throw new Error('role lookup failed'); };
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 502);
  assert.deepEqual(ctx.writes, []);
});

for (const failedStep of ['findClient', 'ensureClientDefaultScope', 'getServiceAccountUser', 'listUserRealmRoles', 'createRealmRole', 'assignRealmRoles']) {
  test(`existing operator logs ${failedStep} without exposing upstream details`, async t => {
    const ctx = context();
    ctx.rows.push({ id: 'existing', kc_client_id: 'sa-alpha-proof-workspace' });
    ctx.kcAdmin.listUserRealmRoles = async () => [{ name: 'platform_operator' }];
    ctx.kcAdmin[failedStep] = async () => { throw Object.assign(new Error('sensitive upstream details'), { kcStatus: 404 }); };
    const messages = [];
    t.mock.method(console, 'error', message => messages.push(message));
    assert.equal((await createAlphaProofOperator(ctx)).body.code, 'ALPHA_PROOF_OPERATOR_FAILED');
    assert.deepEqual(messages, [`[control-plane] createAlphaProofOperator failed step=${failedStep}: Keycloak status 404`]);
    assert.deepEqual(ctx.writes, []);
  });
}

test('existing operator refuses a missing Keycloak client before requesting its user', async t => {
  const ctx = context();
  ctx.rows.push({ id: 'existing', kc_client_id: 'sa-alpha-proof-workspace' });
  ctx.kcAdmin.findClient = async () => null;
  const userLookup = t.mock.method(ctx.kcAdmin, 'getServiceAccountUser');
  t.mock.method(console, 'error', () => {});
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 502);
  assert.equal(userLookup.mock.callCount(), 0);
});

test('platform operator token claims authorize only its own Function workspace after reconciliation', async () => {
  const { startDenialServer } = await import('../blackbox/helpers/authorization-denial-server.mjs');
  const ctx = context();
  await createAlphaProofOperator(ctx);
  const { options } = ctx.writes[0];
  const claims = Object.fromEntries(options.protocolMappers.filter(mapper => mapper.protocolMapper === 'oidc-hardcoded-claim-mapper')
    .map(mapper => [mapper.config['claim.name'], mapper.config['claim.value']]));
  ctx.kcAdmin.listUserRealmRoles = async () => [{ name: 'platform_operator' }];
  ctx.writes.length = 0;
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 200);
  const roles = ['platform_operator', ...ctx.writes[0][2]];
  const server = await startDenialServer({ localHandlers: { getWorkspace: async ({ identity }) => {
    assert.equal(identity.trustKind, 'platform');
    assert.equal(identity.tenantId, ctx.tenant.id);
    assert.equal(identity.workspaceId, ctx.ws.id);
    assert.equal(canMutateFunctionWorkspace(identity, ctx.ws), true);
    assert.equal(canMutateFunctionWorkspace(identity, { ...ctx.ws, id: 'other' }), false);
    assert.equal(canMutateFunctionWorkspace(identity, { ...ctx.ws, tenant_id: 'other' }), false);
    return { statusCode: 200, body: {} };
  } } });
  const response = await server.request('/v1/workspaces/workspace', {
    bearer: server.token({ ...claims, iss: 'http://fixture/realms/platform', realm_access: { roles } }),
  });
  assert.equal(response.status, 200);
});

test('invoker is accepted in alpha-functions and refused in alpha-flows', async () => {
  for (const [slug, status] of [['alpha-functions', 201], ['alpha-flows', 403], ['alpha-dry-run', 403]]) {
    const ctx = context(); ctx.ws.slug = slug;
    ctx.body = { alphaProofInvoker: true, clientSecret: randomBytes(32).toString('hex') };
    assert.equal((await createAlphaProofOperator(ctx)).statusCode, status);
  }
});

// Keycloak 26 puts `sub` in the `basic` client scope: a token has it only when the client has it.
function keycloakFake() {
  const clients = new Map();
  const kc = {
    findClient: async (_realm, clientId) => clients.get(clientId) ?? null,
    createConfidentialClient: async (_realm, o) => { clients.set(o.clientId, { id: `uuid-${o.clientId}`, scopes: new Set(o.defaultClientScopes) }); return `uuid-${o.clientId}`; },
    ensureClientDefaultScope: async (_realm, uuid, scope) => { [...clients.values()].find(c => c.id === uuid).scopes.add(scope); },
    listUserRealmRoles: async () => [{ name: 'workspace_admin' }], createRealmRole: async () => {}, assignRealmRoles: async () => {},
    getServiceAccountUser: async () => ({ id: 'user' }), setClientEnabled: async () => {},
  };
  const token = clientId => { const c = clients.get(clientId); return c.scopes.has('basic') ? { sub: 'service-account' } : {}; };
  return { clients, kc, token };
}

test('new operator and invoker clients get tokens with a subject', async () => {
  for (const body of [{ alphaProofOperator: true }, { alphaProofInvoker: true, clientSecret: randomBytes(32).toString('hex') }]) {
    const ctx = context(); const fake = keycloakFake();
    Object.assign(ctx.kcAdmin, fake.kc); ctx.body = body;
    assert.equal((await createAlphaProofOperator(ctx)).statusCode, 201);
    const clientId = body.alphaProofInvoker ? 'sa-alpha-proof-invoker-workspace' : 'sa-alpha-proof-workspace';
    assert.equal(fake.token(clientId).sub, 'service-account');
  }
});

test('existing operator and invoker clients created with roles only are repaired to carry a subject', async () => {
  for (const body of [{ alphaProofOperator: true }, { alphaProofInvoker: true, clientSecret: randomBytes(32).toString('hex') }]) {
    const ctx = context(); const fake = keycloakFake();
    Object.assign(ctx.kcAdmin, fake.kc); ctx.body = body;
    const clientId = body.alphaProofInvoker ? 'sa-alpha-proof-invoker-workspace' : 'sa-alpha-proof-workspace';
    fake.clients.set(clientId, { id: 'old', scopes: new Set(['roles']) });
    ctx.rows.push({ id: 'existing', kc_client_id: clientId });
    assert.equal(fake.token(clientId).sub, undefined);
    assert.equal((await createAlphaProofOperator(ctx)).statusCode, 200);
    assert.equal(fake.token(clientId).sub, 'service-account');
    assert.equal((await createAlphaProofOperator(ctx)).statusCode, 200);
  }
});
