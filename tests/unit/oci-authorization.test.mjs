import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as handlers from '../../apps/control-plane/oci-authorization.mjs';
import { startMetricsServer, TENANT } from './helpers/control-plane-metrics-server.mjs';

const none = { version: 1, mode: 'none', workspaces: [], acknowledgedRiskVersion: '', revocationGraceSeconds: 0 };
const workspace = { workspaceId: 'workspace-a', byoEnabled: false, registeredSigningKeys: [] };
function database(riskVersion = '') {
  const state = { setting: null, queries: [] };
  const pool = {
    async connect() { return this; }, release() {},
    async query(sql, values = []) {
      state.queries.push([sql, values]);
      if (sql.includes('current_risk_version')) return { rows: [{ current_risk_version: riskVersion }] };
      if (sql.includes('SELECT setting')) return { rows: state.setting ? [{ setting: state.setting }] : [] };
      if (sql.includes('SELECT id FROM tenants')) return { rows: values[0] === TENANT ? [{ id: TENANT }] : [] };
      if (sql.includes('SELECT id FROM workspaces')) return { rows: values[0] === 'workspace-a' && values[1] === TENANT ? [{ id: 'workspace-a' }] : [] };
      if (sql.includes('INSERT INTO tenant_oci_authorizations')) state.setting = values[1];
      return { rows: [] };
    },
  };
  return { pool, state };
}
const rawPath = `/v1/tenants/${TENANT}/oci-authorization`;
const effectivePath = '/v1/tenant/serverless/oci-authorization';

test('OCI HTTP personas: raw access is superadmin only; effective view is tenant admin only', async t => {
  const { pool, state } = database();
  const server = await startMetricsServer({ databasePool: pool, localHandlers: handlers });
  for (const [role, platform, rawStatus, effectiveStatus] of [
    ['superadmin', true, 200, 403], ['platform_admin', true, 200, 403],
    ['superadmin', false, 403, 403], ['platform_admin', false, 403, 403],
    ['platform_operator', true, 403, 403], ['platform_auditor', true, 403, 403], ['tenant_admin', false, 403, 200],
    ['tenant_owner', false, 403, 200], ['tenant_developer', false, 403, 403],
    ['tenant_viewer', false, 403, 403], ['workspace_owner', false, 403, 403],
    ['workspace_admin', false, 403, 403], ['workspace_developer', false, 403, 403],
    ['workspace_operator', false, 403, 403], ['workspace_auditor', false, 403, 403],
    ['workspace_viewer', false, 403, 403], ['workspace_service_account', false, 403, 403],
    [null, false, 401, 401],
  ]) {
    await t.test(role ?? 'anonymous', async () => {
      const bearer = role ? server.token({ ...(platform ? { iss: 'http://fixture/realms/platform' } : {}), realm_access: { roles: [role] } }) : null;
      assert.equal((await server.request(rawPath, { bearer })).status, rawStatus);
      assert.equal((await server.request(rawPath, { bearer, method: 'PUT', body: none })).status, rawStatus);
      assert.equal((await server.request(effectivePath, { bearer })).status, effectiveStatus);
    });
  }
  assert.deepEqual(state.setting, none);
  const bearer = server.token({ realm_access: { roles: ['tenant_admin'] } });
  assert.equal((await server.request(`${effectivePath}?tenantId=other`, { bearer })).status, 403);
  for (const claims of [
    { actor_type: 'superadmin', realm_access: { roles: [] } },
    { iss: 'http://fixture/realms/platform', actor_type: 'superadmin', realm_access: { roles: [] } },
  ]) {
    const forged = server.token(claims);
    assert.equal((await server.request(rawPath, { bearer: forged })).status, 403);
    assert.equal((await server.request(rawPath, { bearer: forged, method: 'PUT', body: none })).status, 403);
  }
  const bound = server.token({ realm_access: { roles: ['tenant_admin'] }, workspace_id: 'workspace-a' });
  assert.equal((await server.request(effectivePath, { bearer: bound })).status, 200);
});

test('OCI refuses enabling without the current risk version and validates persisted workspace scope', async () => {
  for (const [risk, patch, status] of [
    ['', {}, 409], ['risk-v1', { acknowledgedRiskVersion: 'old' }, 409],
    ['risk-v1', {}, 200], ['risk-v1', { workspaces: [{ ...workspace, workspaceId: 'foreign-workspace' }] }, 400],
    ['risk-v1', { workspaces: [workspace, workspace] }, 400],
    ['risk-v1', { workspaces: [{ ...workspace, byoEnabled: true }] }, 400],
    ['risk-v1', { revocationGraceSeconds: 86401 }, 400],
  ]) {
    const { pool, state } = database(risk);
    const result = await handlers.putOciAuthorization({ pool, identity: { actorType: 'superadmin', trustKind: 'platform', roles: ['superadmin'] }, params: { tenantId: TENANT },
      body: { ...none, mode: 'selected', acknowledgedRiskVersion: 'risk-v1', workspaces: [workspace], ...patch } });
    assert.equal(result.statusCode, status);
    assert.equal(Boolean(state.setting), status === 200);
  }
});

test('OCI registers only public signing keys and redacts raw state from the effective view', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { pool, state } = database('risk-v1');
  const setting = { ...none, mode: 'all', acknowledgedRiskVersion: 'risk-v1', workspaces: [{ ...workspace, byoEnabled: true,
    registeredSigningKeys: [{ keyId: 'signer-1', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) }] }] };
  const ctx = { pool, identity: { actorType: 'superadmin', trustKind: 'platform', roles: ['superadmin'] }, params: { tenantId: TENANT }, body: setting };
  assert.equal((await handlers.putOciAuthorization(ctx)).statusCode, 200);
  const effective = await handlers.getEffectiveOciAuthorization({ pool, identity: { tenantId: TENANT, roles: ['tenant_admin'] } });
  assert.deepEqual(effective.body, { version: 1, mode: 'all', revocationGraceSeconds: 0, workspaces: [{ workspaceId: 'workspace-a', byoEnabled: true }] });
  ctx.body = structuredClone(setting);
  ctx.body.workspaces[0].registeredSigningKeys[0].publicKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal((await handlers.putOciAuthorization(ctx)).statusCode, 400);
  assert.deepEqual(state.setting, setting);
  ctx.body.workspaces[0].registeredSigningKeys[0].publicKeyPem = setting.workspaces[0].registeredSigningKeys[0].publicKeyPem
    + privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal((await handlers.putOciAuthorization(ctx)).statusCode, 400);
  const emptyRisk = database();
  emptyRisk.state.setting = setting;
  assert.equal((await handlers.getEffectiveOciAuthorization({ pool: emptyRisk.pool, identity: { tenantId: TENANT, roles: ['tenant_admin'] } })).body.mode, 'none');
});


for (const role of ['tenant_owner', 'tenant_admin']) test(`${role} retains the effective OCI view with a workspace grant`, async () => {
  const { pool } = database();
  const result = await handlers.getEffectiveOciAuthorization({ pool, params: {}, query: {}, identity: {
    sub: 'actor', actorType: role, tenantId: TENANT, workspaceId: 'workspace-a', workspaceIds: ['workspace-a'], roles: [role, 'workspace_developer']
  } });
  assert.equal(result.statusCode, 200);
});
