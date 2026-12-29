import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import { routes } from '../../control-plane/routes.mjs'
import ConsoleMembersPage from '../src/pages/consoleMembers'
import { useConsoleContext } from '../src/shell/context'
import { usePermissions } from '../src/shell/permissions'
import { login, strictFetch } from './shell-support'
import { collection, firstUsers, invitationsPath, roles, rolesGet, tenant, tenantId, users, workspaceId } from './parity/pages/console-members-page.manifest'
import es from '../src/locales/es/pages.console-members-page.json'

vi.mock('../src/shell/context', () => ({ useConsoleContext: vi.fn() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: vi.fn() }))

test('tenant_admin visiting Members makes no IAM roles request forbidden by the route authorization', async () => {
  login(['tenant_admin'], [tenantId])
  vi.mocked(usePermissions).mockReturnValue(getConsolePermissions(['tenant_admin']))
  vi.mocked(useConsoleContext).mockReturnValue({
    tenants: [tenant], workspaces: [], activeTenantId: tenantId, activeWorkspaceId: workspaceId,
    loading: false, error: null, selectTenant: vi.fn(), selectWorkspace: vi.fn(),
  })
  const rolesRoute = routes.find(route => route.method === 'GET' && route.path === '/v1/iam/realms/{realmId}/roles')
  expect(rolesRoute, 'The IAM roles endpoint must exist in the control-plane route table').toBeDefined()
  const requests = strictFetch({
    [`GET /v1/tenants/${tenantId}/users?max=100`]: { items: [] },
    [`GET ${firstUsers}`]: collection(users),
    [`GET ${invitationsPath}`]: { items: [] },
    [`GET ${rolesGet}`]: () => rolesRoute!.auth === 'superadmin'
      ? Response.json({ code: 'FORBIDDEN' }, { status: 403 })
      : Response.json(collection(roles)),
  })

  try {
    render(<MemoryRouter><ConsoleMembersPage /></MemoryRouter>)
    await screen.findByRole('table', { name: es.usersTable })
    await waitFor(() => expect(screen.queryByRole('status', { name: es.rolesLoading })).toBeNull())

    const forbiddenRequests = requests.mock.mock.calls
      .filter(([path]) => String(path) === rolesGet && rolesRoute!.auth === 'superadmin')
      .map(([path]) => `GET ${String(path)}`)
    expect(forbiddenRequests, 'Members must not request superadmin-only IAM roles for tenant_admin').toEqual([])
  } finally {
    requests.verify()
  }
})
