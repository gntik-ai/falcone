import { renderHook } from '@testing-library/react'
import { expect, test } from 'vitest'
import { buildConsoleLoginSessionFixture } from '@in-falcone/console-api/fixtures'
import type { ConsoleShellSession } from '@in-falcone/console-api/session'
import { SessionProvider } from '../src/shell/session'
import { useFunctionPermissions } from '../src/shell/permissions'

function permissions(roles: string[], workspaceIds: string[], tenantId = 'synthetic-tenant', sessionTenantId?: string, principalTenantIds = ['synthetic-tenant']) {
  const session: ConsoleShellSession = buildConsoleLoginSessionFixture()
  session.tenantId = sessionTenantId
  session.principal = { ...session.principal!, platformRoles: roles, workspaceIds, tenantIds: principalTenantIds }
  return renderHook(() => useFunctionPermissions(tenantId, 'synthetic-workspace'), {
    wrapper: ({ children }) => <SessionProvider value={session}>{children}</SessionProvider>,
  }).result.current
}
test('requires a workspace mutation role and a verified workspace binding', () => {
  expect(permissions(['tenant_admin'], ['synthetic-workspace'])).toEqual({ canMutate: false, canInvoke: false })
  expect(permissions(['workspace_developer'], [])).toEqual({ canMutate: false, canInvoke: false })
  expect(permissions(['workspace_developer'], ['synthetic-workspace'])).toEqual({ canMutate: true, canInvoke: true })
  expect(permissions(['workspace_admin'], ['synthetic-workspace'], 'other-tenant')).toEqual({ canMutate: false, canInvoke: false })
})
test('authorizes slug sign-ins using the token-derived tenant binding', () => {
  expect(permissions(['workspace_admin'], ['synthetic-workspace'], 'synthetic-tenant', 'acme')).toEqual({ canMutate: true, canInvoke: true })
})
test('refuses foreign token tenants even when the sign-in tenant matches the workspace', () => {
  expect(permissions(['workspace_admin'], ['synthetic-workspace'], 'synthetic-tenant', 'synthetic-tenant', ['foreign-tenant'])).toEqual({ canMutate: false, canInvoke: false })
  expect(permissions(['workspace_admin'], ['synthetic-workspace'], 'synthetic-tenant', 'acme', ['foreign-tenant'])).toEqual({ canMutate: false, canInvoke: false })
})
test('keeps invocation separate from workspace mutation authority', () => {
  expect(permissions(['workspace_operator'], ['synthetic-workspace'])).toEqual({ canMutate: false, canInvoke: true })
  expect(permissions(['workspace_viewer'], ['synthetic-workspace'])).toEqual({ canMutate: false, canInvoke: false })
})
