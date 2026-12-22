import { randomUUID } from 'node:crypto';
import { deriveRealmTopology } from './jwt-verify.mjs';
import { kcAdmin } from './kc-admin.mjs';
import * as store from './tenant-store.mjs';

// Deliberately separate from tenant IAM: tenant callers can never ask their
// realm to issue a platform identity. This branch is off in every default install.
export async function createAlphaProofOperator(ctx) {
  const env = ctx.env ?? process.env;
  const refuse = (statusCode, code) => ({ statusCode, body: { code, message: code } });
  if (env.ALPHA_PROOF_SCOPE !== 'falcone-staging' || env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production') {
    return refuse(403, 'ALPHA_PROOF_SCOPE_REFUSED');
  }
  if (ctx.identity?.trustKind !== 'platform' || ctx.identity.actorType !== 'superadmin') return refuse(403, 'FORBIDDEN');
  const st = ctx.store ?? store, kc = ctx.kcAdmin ?? kcAdmin;
  const ws = await st.getWorkspace(ctx.pool, ctx.params.workspaceId);
  const tenant = ws && await st.getTenant(ctx.pool, ws.tenant_id);
  if (tenant?.slug !== 'alpha-proofs' || !['alpha-functions', 'alpha-flows', 'alpha-dry-run'].includes(ws?.slug)
      || ws.environment !== 'staging' || tenant.status !== 'active') return refuse(403, 'ALPHA_PROOF_WORKSPACE_REFUSED');
  const { platformRealm: realm } = deriveRealmTopology(env.KEYCLOAK_ISSUER, env.KEYCLOAK_JWKS_URL);
  if (!realm || !env.KEYCLOAK_AUDIENCE) return refuse(503, 'ALPHA_PROOF_IDENTITY_CONFIGURATION_REQUIRED');
  const invoker = ctx.body?.alphaProofInvoker === true;
  const fetcher = ctx.body?.alphaProofFetcher === true;
  if (fetcher && (invoker || env.FUNCTIONS_NATIVE_ALPHA !== 'true')) return refuse(403, 'ALPHA_PROOF_SCOPE_REFUSED');
  const scopedClient = invoker || fetcher;
  if ((invoker && ws.slug !== 'alpha-functions') || (fetcher && ws.slug !== 'alpha-functions')) return refuse(403, 'ALPHA_PROOF_WORKSPACE_REFUSED');
  if (scopedClient && !/^[a-f0-9]{64}(?![\s\S])/.test(ctx.body?.clientSecret ?? '')) return refuse(400, fetcher ? 'ALPHA_PROOF_FETCHER_SECRET_REQUIRED' : 'ALPHA_PROOF_INVOKER_SECRET_REQUIRED');
  const clientId = fetcher ? `sa-alpha-proof-fetcher-${ws.id}` : invoker ? `sa-alpha-proof-invoker-${ws.id}` : `sa-alpha-proof-${ws.id}`;
  const name = fetcher ? 'alpha-proof-fetcher' : invoker ? 'alpha-proof-invoker' : 'alpha-proof-operator';
  const existing = (await st.listServiceAccounts(ctx.pool, ws.id)).items.find(sa => sa.kc_client_id === clientId);
  let failedStep;
  const step = async (name, action) => { failedStep = name; return action(); };
  const logFailure = error => {
    const status = error?.kcStatus;
    console.error(`[control-plane] createAlphaProofOperator failed step=${failedStep}: ${Number.isInteger(status) && status >= 100 && status <= 599 ? `Keycloak status ${status}` : 'Identity provisioning failed'}`);
  };
  if (existing) {
    if (!fetcher) {
      try {
        const client = await step('findClient', () => kc.findClient(realm, existing.kc_client_id));
        if (!client?.id) throw new Error('Service-account client is missing');
        // Keycloak 26 carries `sub` in the `basic` scope; clients made with ['roles'] only lack it.
        await step('ensureClientDefaultScope', () => kc.ensureClientDefaultScope(realm, client.id, 'basic'));
        if (scopedClient) return { statusCode: 200, body: { serviceAccountId: existing.id, displayName: name } };
        const user = await step('getServiceAccountUser', () => kc.getServiceAccountUser(realm, client.id));
        const roles = await step('listUserRealmRoles', () => kc.listUserRealmRoles(realm, user.id));
        if (!roles.some(role => role.name === 'workspace_admin')) {
          await step('createRealmRole', () => kc.createRealmRole(realm, 'workspace_admin'));
          await step('assignRealmRoles', () => kc.assignRealmRoles(realm, user.id, ['workspace_admin']));
        }
      } catch (error) { logFailure(error); return refuse(502, 'ALPHA_PROOF_OPERATOR_FAILED'); }
    }
    return { statusCode: 200, body: { serviceAccountId: existing.id, displayName: name } };
  }
  // A pre-existing client without the registry row is a partial seed, never an
  // invitation to adopt an unrelated privileged client. Stop for inspection.
  try {
    if (await step('findClient', () => kc.findClient(realm, clientId))) return refuse(409, 'ALPHA_PROOF_OPERATOR_PARTIAL');
  } catch (error) { logFailure(error); return refuse(502, 'ALPHA_PROOF_OPERATOR_FAILED'); }
  const claim = (name, value) => ({ name, protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper',
    config: { 'claim.name': name, 'claim.value': value, 'jsonType.label': 'String',
      'access.token.claim': 'true', 'id.token.claim': 'true', 'userinfo.token.claim': 'true' } });
  let uuid;
  try {
    failedStep = 'createConfidentialClient';
    uuid = await kc.createConfidentialClient(realm, { clientId, ...(fetcher ? { serviceAccountsEnabled: true, standardFlowEnabled: false } : {}), ...(scopedClient ? { secret: ctx.body.clientSecret } : {}), enabled: false, defaultClientScopes: fetcher ? [] : ['roles', 'basic'], optionalClientScopes: [],
      protocolMappers: [claim('tenant_id', tenant.id), claim('workspace_id', ws.id), {
        name: 'alpha-proof-audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
        config: { 'included.custom.audience': env.KEYCLOAK_AUDIENCE, 'access.token.claim': 'true' },
      }], attributes: { 'in-falcone.kind': name, ...(scopedClient ? { 'access.token.signed.response.alg': 'RS256' } : {}) } });
    failedStep = 'createRealmRole';
    if (!fetcher) await kc.createRealmRole(realm, invoker ? 'workspace_operator' : 'workspace_admin');
    failedStep = 'getServiceAccountUser';
    const user = await kc.getServiceAccountUser(realm, uuid);
    failedStep = 'assignRealmRoles';
    if (!fetcher) await kc.assignRealmRoles(realm, user.id, invoker ? ['workspace_operator'] : ['platform_operator', 'workspace_admin']);
    failedStep = 'insertServiceAccount';
    const rec = await st.insertServiceAccount(ctx.pool, { id: randomUUID(), workspaceId: ws.id, tenantId: tenant.id,
      iamRealm: realm, kcClientId: clientId, kcClientUuid: uuid, displayName: name, createdBy: ctx.identity.sub });
    failedStep = 'setClientEnabled';
    await kc.setClientEnabled(realm, uuid, true);
    return { statusCode: 201, body: { serviceAccountId: rec.id, displayName: name } };
  } catch (error) {
    logFailure(error);
    // Leave disabled unless every binding and revocation handle was persisted.
    if (uuid) { try { await kc.setClientEnabled(realm, uuid, false); } catch { /* Safe retry refuses partial state. */ } }
    return refuse(502, 'ALPHA_PROOF_OPERATOR_FAILED');
  }
}
