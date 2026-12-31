import { expect, test } from 'vitest'
import { getConsolePermissions } from '../src/permissions'
import catalog from '../../internal-contracts/src/public-route-catalog.json'

test('Flow run permission matches every public run action audience without a platform bypass', () => {
 const routes = catalog.routes
 const operations = routes.filter(route => 'requiredAction' in route && route.requiredAction === 'flow.run')
 expect(operations.length).toBeGreaterThanOrEqual(8)
 const roles = ['superadmin', 'platform_admin', 'platform_operator', 'platform_team', 'tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_viewer', 'unrecognized']
 for (const role of roles) for (const operation of operations) expect(getConsolePermissions([role]).can('flow.run'), `${operation.operationId}: ${role}`).toBe(operation.audiences.includes(role))
 expect(getConsolePermissions([]).can('flow.run')).toBe(false)
})

for (const role of ['tenant_viewer', 'tenant_developer', 'workspace_viewer']) test(`${role} can decide approvals but cannot run flows`, () => {
 expect(getConsolePermissions([role]).can('flow.run')).toBe(false)
 expect(getConsolePermissions([role]).can('flow.approval.decide')).toBe(true)
})
