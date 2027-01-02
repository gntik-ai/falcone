import { canManageTenant, canReadTenantMetrics } from './tenant-scope.mjs';

// Keep page visibility beside the predicates enforced by their handlers.
export function consoleRights(identity, tenantId) {
  const ownTenant = Boolean(identity && (['superadmin', 'internal'].includes(identity.actorType)
    || identity.tenantId === tenantId));
  return {
    quota: canReadTenantMetrics(identity, tenantId),
    inventory: ownTenant,
    operations: ownTenant,
    users: canManageTenant(identity, tenantId)
  };
}
