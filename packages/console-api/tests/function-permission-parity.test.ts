import { expect, test } from 'vitest'
import { canPerformFunctionAction, getConsolePermissions } from '../src/permissions'
// Exercise the real API predicates so changes to either side expose authorization drift.
// @ts-expect-error The API is JavaScript without declarations.
import { canMutateFunctionWorkspace, canAccessFunctionWorkspace } from '../../../apps/control-plane/fn-handlers.mjs'

const workspace = { id: 'ws-a', tenant_id: 'tenant-a' }
const roles = ['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor', 'platform_team',
  'tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_admin',
  'workspace_developer', 'workspace_operator', 'workspace_viewer', 'workspace_auditor',
  'service_account', 'workspace_service_account', 'developer_external', 'unknown']
for (const role of roles) {
  for (const binding of [undefined, 'ws-a', 'ws-other']) {
    for (const tenantId of ['tenant-a', 'tenant-other', undefined]) {
      test(`Function permission parity for ${role}, ${binding}, ${tenantId}`, () => {
        for (const actorType of ['tenant_member', 'superadmin', 'internal']) {
          for (const roleBag of [[role], [role, 'tenant_admin'], [role, 'platform_admin']]) {
            for (const singleClaim of [false, true]) {
              const identity = { roles: roleBag, actorType, tenantId,
                ...(singleClaim ? { workspaceId: binding } : { workspaceIds: binding ? [binding] : [] }) }
              const permissions = getConsolePermissions(roleBag, { identity, workspace })
              for (const action of ['deploy', 'update', 'delete', 'rollback', 'invoke'] as const) {
                const expected = action === 'invoke' ? canAccessFunctionWorkspace(identity, workspace, 'invoke') : canMutateFunctionWorkspace(identity, workspace)
                expect(canPerformFunctionAction(identity, workspace, action)).toBe(expected)
                expect(permissions.can(`function.${action}`)).toBe(expected)
              }
              expect(permissions.can('workspace.functions.invoke')).toBe(canAccessFunctionWorkspace(identity, workspace, 'invoke'))
            }
          }
        }
      })
    }
  }
}
test('Function capabilities fail closed without verified scope', () => {
  for (const role of roles) for (const action of ['deploy', 'update', 'delete', 'rollback', 'invoke'] as const) {
    expect(getConsolePermissions([role]).can(`function.${action}`)).toBe(false)
  }
})

test('missing identity and incomplete workspace scope fail closed', () => {
  expect(canPerformFunctionAction(null, workspace, 'deploy')).toBe(false)
  const identity = { roles: ['workspace_admin'], tenantId: workspace.tenant_id, workspaceIds: [workspace.id] }
  expect(canPerformFunctionAction(identity, { ...workspace, id: '' }, 'deploy')).toBe(false)
  expect(canPerformFunctionAction(identity, { ...workspace, tenant_id: '' }, 'invoke')).toBe(false)
})
