import { expect, test } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'

test('a tenant developer who can deploy Functions in active workspace Beta is not read only', () => {
  const roles = ['tenant_developer', 'workspace_developer']
  const permissions = getConsolePermissions(roles, {
    identity: { roles, tenantId: 'default', workspaceIds: ['beta'] },
    workspace: { id: 'beta', tenant_id: 'default' },
  })

  expect(permissions.can('function.deploy')).toBe(true)
  expect(permissions.can('function.invoke')).toBe(true)
  expect(permissions.can('workspace.write')).toBe(false)
  expect(permissions.isReadOnly,
    'The workspace switcher must not show Read only when scoped Function mutations are allowed in Beta',
  ).toBe(false)
})

test('Function mutations and Read only follow the developer workspace binding', () => {
  const roles = ['tenant_developer', 'workspace_developer']
  const identity = { roles, tenantId: 'default', workspaceIds: ['beta'] }
  for (const [id, allowed] of [['beta', true], ['other', false]] as const) {
    const permissions = getConsolePermissions(roles, { identity, workspace: { id, tenant_id: 'default' } })
    expect(permissions.can('function.deploy')).toBe(allowed)
    expect(permissions.can('function.invoke')).toBe(allowed)
    expect(permissions.isReadOnly).toBe(!allowed)
  }
})
