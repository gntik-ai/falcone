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
