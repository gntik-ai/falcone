import { expect, test } from 'vitest'
import { getConsolePermissions } from '../src/permissions'
import catalog from '../../internal-contracts/src/public-route-catalog.json'

test('Flow run permission matches the public pause and resume audiences without a platform bypass', () => {
 const routes = catalog.routes
 const operations = routes.filter(route => ['pauseFlowSchedule', 'resumeFlowSchedule'].includes(route.operationId))
 expect(operations).toHaveLength(2)
 const roles = ['superadmin', 'platform_admin', 'platform_operator', 'platform_team', 'tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_viewer', 'unrecognized']
 for (const role of roles) for (const operation of operations) expect(getConsolePermissions([role]).can('flow.run'), `${operation.operationId}: ${role}`).toBe(operation.audiences.includes(role))
 expect(getConsolePermissions([]).can('flow.run')).toBe(false)
})
