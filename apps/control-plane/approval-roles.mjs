import { kcAdmin } from './kc-admin.mjs';

// Read only the authenticated subject's roles, never a caller-supplied realm or user.
export async function approvalRoles({ identity }, admin = kcAdmin) {
  if (!identity) return { statusCode: 401, body: { code: 'UNAUTHENTICATED' } };
  if (identity.trustKind !== 'tenant' || identity.isServiceAccount) return { statusCode: 200, body: { roles: [] } };
  try {
    const roles = await admin.listEffectiveRealmRoles(identity.tenantId, identity.sub);
    return { statusCode: 200, body: { roles: roles.map(role => role.name) } };
  } catch (error) {
    if ((error.statusCode ?? error.status) === 404) return { statusCode: 200, body: { roles: [] } };
    return { statusCode: 503, body: { code: 'APPROVER_IDENTITY_UNAVAILABLE_RETRY', message: 'Cannot check approval roles; please retry' } };
  }
}

const SERVICE_ACCOUNT_PREFIX = 'service-account-';
const attribute = value => Array.isArray(value) ? value[0] : value;

async function userById(admin, realm, id) {
  try { return await admin.getUser(realm, id) ?? null; }
  catch (error) { if ((error.kcStatus ?? error.statusCode) === 404) return null; throw error; }
}

// An approver entry may name a user of the tenant by id or user name, a service account, or a
// platform user by id. Every entry is looked up as an id, whatever its form: Keycloak ids need not
// be UUIDs (federated users are `f:<provider>:<external id>`). A failed lookup throws.
async function approverExists(admin, realm, platformRealm, name) {
  if (await userById(admin, realm, name) || await userById(admin, platformRealm, name)) return true;
  if ((await admin.findUsersByUsername(realm, name)).length) return true;
  return name.startsWith(SERVICE_ACCOUNT_PREFIX)
    && Boolean(await admin.findClient(realm, name.slice(SERVICE_ACCOUNT_PREFIX.length)));
}

// The one exception to named approvers (#2535): an administrator of the workspace may decide a step
// whose approvers all name users and none of them exists. Answers for the authenticated subject only.
export async function approvalOrphaned({ identity, body }, admin = kcAdmin, platformRealm = 'in-falcone-platform') {
  if (!identity) return { statusCode: 401, body: { code: 'UNAUTHENTICATED' } };
  const { workspaceId, users } = body ?? {};
  if (typeof workspaceId !== 'string' || !workspaceId || !Array.isArray(users) || !users.length || users.length > 20
    || !users.every(name => typeof name === 'string' && name)) {
    return { statusCode: 400, body: { code: 'VALIDATION_ERROR', message: 'workspaceId and users are required' } };
  }
  const refused = { statusCode: 200, body: { eligible: false } };
  if (identity.trustKind !== 'tenant' || identity.isServiceAccount) return refused;
  const realm = identity.tenantId;
  try {
    const subject = await userById(admin, realm, identity.sub);
    if (!subject || attribute(subject.attributes?.workspace_id) !== workspaceId) return refused;
    const roles = await admin.listEffectiveRealmRoles(realm, identity.sub);
    if (!roles.some(role => role.name === 'workspace_admin' || role.name === 'workspace_owner')) return refused;
    for (const name of users) if (await approverExists(admin, realm, platformRealm, name)) return refused;
    return { statusCode: 200, body: { eligible: true } };
  } catch {
    return { statusCode: 503, body: { code: 'APPROVER_IDENTITY_UNAVAILABLE_RETRY', message: 'Cannot check approvers; please retry' } };
  }
}
