import { expect, test, vi } from 'vitest'
import { getConsolePermissions, type PermissionAction } from '@in-falcone/console-api/permissions'
import { METRICS_HANDLERS } from '../../control-plane/metrics-handlers.mjs'
import { canOpenNavigationPath, navigation } from '../src/shell/navigation'

// The deployment-only quota loader uses absolute /repo imports. Authorization
// remains real; no quota dimensions or external data are needed for this test.
vi.mock('../../control-plane/dimension-quota.mjs', () => ({ ENFORCED_DIMENSION_KEYS: [] }))

test('tenant_developer can read Quotas when it appears outside the restricted menu', async () => {
  const roles = ['tenant_developer']
  const permissions = getConsolePermissions(roles)
  const unrestrictedQuotas = navigation.filter((item) => {
    if (item.path !== '/console/quotas' || String(item.group) === 'restricted') return false
    if (!canOpenNavigationPath(item.path, roles)) return false
    // Apply the same permission grouping as ShellContent.
    if ('restrictedForAnyAction' in item && Array.isArray(item.restrictedForAnyAction)) return item.restrictedForAnyAction.some((action: PermissionAction) => permissions.can(action))
    if ('restrictedForAction' in item) return permissions.can(item.restrictedForAction)
    return true
  })

  const deniedDestinations: string[] = []
  for (const item of unrestrictedQuotas) {
    const result = await METRICS_HANDLERS.metricsTenantQuotas({
      params: { tenantId: 'tenant-developer-menu' },
      query: {},
      body: {},
      identity: {
        sub: 'developer-menu-user', tenantId: 'tenant-developer-menu',
        actorType: 'tenant_developer', roles, scopes: [],
      },
      callerContext: {
        actor: { id: 'developer-menu-user', type: 'tenant_developer' },
        tenantId: 'tenant-developer-menu',
      },
      // Keep repository handler reads local if developer quota reads are enabled.
      pool: {
        query: async () => ({ rows: [] }),
        connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
      },
    })
    if (result.statusCode !== 200) deniedDestinations.push(`${item.path}: HTTP ${result.statusCode}`)
  }

  expect(deniedDestinations,
    'Every unrestricted developer menu entry must open readable content; denied pages belong in the restricted group or must be hidden',
  ).toEqual([])
})
