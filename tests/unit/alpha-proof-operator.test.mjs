import test from 'node:test';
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
    kcAdmin: { findClient: async () => null, createConfidentialClient: async (realm, options) => { writes.push({ realm, options }); return 'client'; },
      getServiceAccountUser: async () => ({ id: 'user' }), assignRealmRoles: async (...args) => writes.push(args),
      setClientEnabled: async (...args) => writes.push(args) },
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

test('proof operator has fixed tenant/workspace claims and platform role and is reused without writes', async () => {
  const ctx = context();
  assert.equal((await createAlphaProofOperator(ctx)).statusCode, 201);
  const client = ctx.writes[0];
  assert.equal(client.realm, 'platform');
  assert.equal(client.options.enabled, false);
  assert.equal(client.options.protocolMappers.find(m => m.name === 'tenant_id').config['claim.value'], 'tenant');
  assert.equal(client.options.protocolMappers.find(m => m.name === 'workspace_id').config['claim.value'], 'workspace');
  assert.deepEqual(ctx.writes[1], ['platform', 'user', ['platform_operator']]);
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
