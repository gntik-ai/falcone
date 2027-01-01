import { expect, test, vi } from 'vitest'
import { METRICS_HANDLERS } from '../../control-plane/metrics-handlers.mjs'
import { canManageTenant } from '../../control-plane/tenant-scope.mjs'
import { listTenantUsers } from '../../control-plane/tenant-user-handlers.mjs'
import { main as plan } from '../../../packages/provisioning-orchestrator/src/actions/tenant-effective-entitlements-get.mjs'
import { main as allocation } from '../../../packages/provisioning-orchestrator/src/actions/tenant-workspace-allocation-summary-get.mjs'
import { isNavigationVisible, navigation } from '../src/shell/navigation'

vi.mock('../../control-plane/dimension-quota.mjs', () => ({ ENFORCED_DIMENSION_KEYS: [] }))
vi.mock('../../control-plane/tenant-store.mjs', () => ({ getTenant: async () => ({ id: 'tenant', iam_realm: 'tenant' }) }))
vi.mock('../../../packages/provisioning-orchestrator/src/repositories/effective-entitlements-repository.mjs', () => ({
  resolveUnifiedEntitlements: async () => ({ capabilities: [], quantitativeLimits: [] }),
  resolveTenantConsumption: async () => ({ capabilities: [], quantitativeLimits: [] }),
}))
vi.mock('../../../packages/provisioning-orchestrator/src/repositories/workspace-sub-quota-repository.mjs', () => ({
  listSubQuotas: async () => ({ items: [], total: 0 }),
}))
const destinations = [
  ['/console/my-plan', plan],
  ['/console/my-plan/allocation', allocation],
  ['/console/members', listTenantUsers],
  // authorizeAuthConfig uses the same tenant administration predicate.
  ['/console/auth-config', async (context: Record<string, unknown>) => ({ statusCode: canManageTenant(context.identity, 'tenant') ? 200 : 403 })],
  ['/console/quotas', METRICS_HANDLERS.metricsTenantQuotas],
] as const
// These routes cannot be decided by the tenant-only context used below.
// Keep an explicit entry per route so newly added destinations require a review.
const exemptions: Record<string, string> = {
  '/console/runtime': 'Platform observer route; covered by admin-navigation tests.',
  '/console/overview': 'Authenticated landing page; no privileged tenant read required.',
  '/console/tenants': 'Platform inventory route; covered by admin-navigation tests.',
  '/console/workspaces': 'Tenant workspace discovery; workspace selection determines subsequent reads.',
  '/console/database': 'Workspace read depends on the selected workspace binding.',
  '/console/mcp/servers': 'Workspace read depends on the selected workspace binding.',
  '/console/flows': 'Workspace read depends on the selected workspace binding.',
  '/console/functions-registry': 'Workspace read depends on the selected workspace binding.',
  '/console/functions': 'Workspace read depends on the selected workspace binding.',
  '/console/functions/data': 'Workspace read depends on the selected workspace binding.',
  '/console/iam-access': 'Superadmin route; covered by admin-navigation tests.',
  '/console/plans': 'Superadmin route; covered by admin-navigation tests.',
  '/console/auth': 'Superadmin route; covered by admin-navigation tests.',
  '/console/postgres': 'Workspace read depends on the selected workspace binding.',
  '/console/mongo': 'Workspace read depends on the selected workspace binding.',
  '/console/kafka': 'Workspace read depends on the selected workspace binding.',
  '/console/postgres/data': 'Workspace read depends on the selected workspace binding.',
  '/console/mongo/data': 'Workspace read depends on the selected workspace binding.',
  '/console/events/data': 'Workspace read depends on the selected workspace binding.',
  '/console/realtime/changes': 'Workspace read depends on the selected workspace binding.',
  '/console/operations': 'Workspace operations depend on the selected workspace binding.',
  '/console/storage': 'Workspace read depends on the selected workspace binding.',
  '/console/observability': 'Observer route with tenant administrator access; covered by admin-navigation tests.',
  '/console/service-accounts': 'Workspace read depends on the selected workspace binding.',
  '/console/workspace-secrets': 'Workspace secrets depend on a binding or privileged role; covered by workspace secrets access tests.',
  '/console/ai-provider': 'Provider administration uses its own role guard; covered by consoleAiProvider-navigation tests.',
}
const actors: Record<string, string> = { platform_admin: 'superadmin', platform_operator: 'internal', tenant_admin: 'tenant_owner', workspace_owner: 'workspace_admin' }

test.each(['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor', 'platform_team', 'tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_operator', 'workspace_auditor', 'workspace_viewer', 'workspace_service_account', 'unknown'])('%s menu visibility matches the server read decision for every navigation destination', async (role) => {
  const actorType = actors[role] ?? role
  const query = async () => ({ rows: [] })
  const context = {
    params: { tenantId: 'tenant' }, tenantId: 'tenant', query: {}, body: {},
    identity: { sub: 'user', actorType, tenantId: 'tenant', roles: [role], trustKind: role.startsWith('platform_') || role === 'superadmin' ? 'platform' : 'tenant' },
    callerContext: { actor: { id: 'user', type: actorType, tenantId: 'tenant' } },
    pool: { query, connect: async () => ({ query, release() {} }) },
    kcAdmin: { listUsers: async () => [], getRealmAuthConfig: async () => ({ identityProviders: [] }) },
  }
  for (const { path } of navigation) {
    const read = destinations.find(([destination]) => destination === path)?.[1]
    expect(Boolean(read) !== Boolean(exemptions[path]), `${path} needs either a server read decision or a reasoned exemption`).toBe(true)
    if (!read) continue
    let status: number
    try { status = (await read(context)).statusCode }
    catch (error) { status = (error as { statusCode: number }).statusCode }
    expect([200, 403], path).toContain(status)
    expect(isNavigationVisible(path, [role]), path).toBe(status === 200)
    if (role === 'tenant_owner' || role === 'tenant_admin') expect(status, path).toBe(200)
  }
})
