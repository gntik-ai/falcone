import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleMembersPage from '../src/pages/consoleMembers'
import { useConsoleContext } from '../src/shell/context'
import { usePermissions } from '../src/shell/permissions'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-members-page.json'
import { chooseOption, login, strictFetch } from './shell-support'
import { collection, firstUsers, invitationsPath, roles, rolesGet, tenant, tenantId, users, workspace, workspaceId } from './parity/pages/console-members-page.manifest'

vi.mock('../src/shell/context', () => ({ useConsoleContext: vi.fn() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: vi.fn() }))

let requests: ReturnType<typeof strictFetch>
afterEach(() => requests?.verify())

test.each(['grant', 'remove', 'remove without role', 'remove without workspace'] as const)('workspace access confirmation survives reload after %s', async (action) => {
  await i18n.changeLanguage('en')
  login(['tenant_admin'], [tenantId])
  vi.stubGlobal('PointerEvent', MouseEvent)
  vi.mocked(usePermissions).mockReturnValue(getConsolePermissions(['tenant_admin']))
  vi.mocked(useConsoleContext).mockReturnValue({
    tenants: [tenant], workspaces: [workspace], activeTenantId: tenantId,
    activeWorkspaceId: workspaceId, loading: false, error: null,
    selectTenant: vi.fn(), selectWorkspace: vi.fn(),
  })
  const removing = action !== 'grant'
  let granted = removing
  let membershipLoads = 0
  const accessPath = `/v1/tenants/${tenantId}/users/${users[0].userId}/workspace-access`
  requests = strictFetch({
    [`GET ${firstUsers}`]: collection([users[0]]),
    [`GET ${rolesGet}`]: collection(roles),
    [`GET ${invitationsPath}`]: { items: [] },
    [`GET /v1/tenants/${tenantId}/users?max=100`]: () => {
      membershipLoads++
      return Response.json({ items: [{ id: users[0].userId, workspaceId: granted && action !== 'remove without workspace' ? workspaceId : null, workspaceRole: granted && action !== 'remove without role' ? 'workspace_viewer' : null }] })
    },
    // Only a bound user is looked up before the removal.
    ...(removing && action !== 'remove without workspace' ? { [`GET /v1/iam/realms/synthetic-realm/users/${users[0].userId}?view=deletion-preview`]: { lastAdministratorOfWorkspace: null } } : {}),
    [`${removing ? 'DELETE' : 'PUT'} ${accessPath}`]: () => { granted = !removing; return Response.json({}, { status: 200 }) },
  })
  render(<MemoryRouter><ConsoleMembersPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: en.giveWorkspaceAccessNamed.replace('{user}', users[0].username) }))
  if (removing) {
    await chooseOption(screen.getByRole('combobox', { name: en.workspaceRole }), en.workspaceRoles.workspace_admin)
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    fireEvent.click(screen.getByRole('button', { name: en.removeWorkspaceAccessNamed.replace('{user}', users[0].username) }))
    await waitFor(() => expect(screen.getByRole('button', { name: en.confirmRemoval })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: en.confirmRemoval }))
  } else {
    await chooseOption(screen.getByRole('combobox', { name: en.workspace }), workspace.displayName)
    await chooseOption(screen.getByRole('combobox', { name: en.workspaceRole }), en.workspaceRoles.workspace_viewer)
    fireEvent.click(screen.getByRole('button', { name: en.saveWorkspaceAccess }))
  }
  await waitFor(() => expect(membershipLoads).toBe(2))
  await waitFor(() => expect(screen.queryByRole('button', { name: en.removeWorkspaceAccessNamed.replace('{user}', users[0].username) }) !== null).toBe(!removing))
  const table = screen.getByRole('table', { name: en.usersTable })
  if (!removing) {
    expect(within(table).getByText(workspace.displayName)).toBeVisible()
    expect(within(table).getByText(en.workspaceRoles.workspace_viewer)).toBeVisible()
    expect(JSON.parse(String(requests.mock.mock.calls.find(([, init]) => init?.method === 'PUT')?.[1]?.body))).toEqual({ workspaceId, role: 'workspace_viewer' })
  }

  await waitFor(() => {
    const toast = within(screen.getByRole('region', { name: en.notifications })).getByRole('dialog')
    for (const confirmation of [toast, screen.getAllByRole('status').find(node => node.textContent?.trim())]) {
      expect(confirmation).toBeVisible()
      expect(confirmation, 'The saved workspace access confirmation must identify the user after the list reloads').toHaveTextContent(users[0].username)
      expect(confirmation).toHaveTextContent(action === 'remove without workspace' ? en.unknownWorkspace : workspace.displayName)
      expect(confirmation).toHaveTextContent(action === 'remove without role' ? en.unknownWorkspaceRole : en.workspaceRoles.workspace_viewer)
      expect(confirmation).toHaveTextContent(en.sessionRefreshNotice)
    }
  })
})
