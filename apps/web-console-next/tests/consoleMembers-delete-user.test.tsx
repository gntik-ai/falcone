import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleMembersPage from '../src/pages/consoleMembers'
import { useConsoleContext } from '../src/shell/context'
import { usePermissions } from '../src/shell/permissions'
import i18n from '../src/i18n'
import { login, strictFetch } from './shell-support'
import { collection, firstUsers, invitationsPath, roles, rolesGet, tenant, tenantId, users, usersPath, workspaceId } from './parity/pages/console-members-page.manifest'
import en from '../src/locales/en/pages.console-members-page.json'
import es from '../src/locales/es/pages.console-members-page.json'

vi.mock('../src/shell/context', () => ({ useConsoleContext: vi.fn() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: vi.fn() }))

const bob = users[1]
const userPath = `${usersPath}/${bob.userId}`
const previewKey = `GET ${userPath}?view=deletion-preview`
const preview = {
  userId: bob.userId, deleted: false, username: bob.username, refusal: null, tenantName: 'Acme', roles: ['tenant_developer'], workspace: null,
  lastAdministratorOfWorkspace: { workspaceId, name: 'Billing' }, tokenValiditySeconds: 360,
  serviceAccounts: [{ serviceAccountId: 'sa-1', name: 'nightly-export', workspaceId, workspaceName: 'Billing' }],
}
let requests: ReturnType<typeof strictFetch>

function signIn(role: string) {
  login([role], [tenantId])
  vi.mocked(usePermissions).mockReturnValue(getConsolePermissions([role]))
  vi.mocked(useConsoleContext).mockReturnValue({
    tenants: [tenant], workspaces: [], activeTenantId: tenantId, activeWorkspaceId: workspaceId,
    loading: false, error: null, selectTenant: vi.fn(), selectWorkspace: vi.fn(),
  })
}
function open(routes: Record<string, unknown>) {
  requests = strictFetch({
    [`GET /v1/tenants/${tenantId}/users?max=100`]: { items: [] }, [`GET ${firstUsers}`]: collection(users),
    [`GET ${invitationsPath}`]: { items: [] }, [`GET ${rolesGet}`]: collection(roles), ...routes,
  })
  return render(<MemoryRouter><ConsoleMembersPage /></MemoryRouter>)
}
const deletes = () => requests.mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
beforeEach(async () => { vi.stubGlobal('PointerEvent', MouseEvent); await i18n.changeLanguage('en') })
afterEach(() => { cleanup(); requests?.verify() })

// Decision on #2535: the last administrator of a workspace is warned about by name, never refused.
test.each(['en', 'es'] as const)('deletes a user with the name typed, after saying what goes and stays and warning about the only workspace administrator, in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  signIn('tenant_admin')
  let removed = false
  open({
    [previewKey]: () => Response.json(removed ? { ...preview, deleted: true } : preview),
    [`DELETE ${userPath}`]: () => { removed = true; return Response.json({ deleted: true }) },
  })
  const trigger = await screen.findByRole('button', { name: copy.deletion.actionNamed.replace('{user}', bob.username) })
  trigger.focus(); fireEvent.click(trigger)
  const dialog = await screen.findByRole('alertdialog')
  await within(dialog).findByText(copy.deletion.continues)
  expect(within(dialog).getByText(copy.deletion.stays)).toBeVisible()
  expect(within(dialog).getByText(copy.deletion.apiKeys)).toBeVisible()
  expect(within(dialog).getByRole('link', { name: copy.deletion.apiKeysLink })).toHaveAttribute('href', '/console/postgres/data')
  expect(within(dialog).getByText(copy.deletion.sessions.replace('{minutes}', '6'))).toBeVisible()
  expect(within(dialog).getByText(/nightly-export/)).toBeVisible()
  expect(within(dialog).getByText(copy.deletion.lastWorkspaceAdmin.replace('{workspace}', 'Billing'))).toBeVisible()
  const input = within(dialog).getByRole('textbox')
  const confirm = within(dialog).getByRole('button', { name: copy.deletion.confirm })
  await waitFor(() => expect(input).toHaveFocus())
  fireEvent.change(input, { target: { value: 'Bob' } }); fireEvent.submit(input.closest('form')!)
  expect(confirm).toBeDisabled(); expect(deletes()).toHaveLength(0)
  fireEvent.change(input, { target: { value: bob.username } })
  fireEvent.click(confirm); fireEvent.click(confirm)
  const heading = await screen.findByRole('heading', { name: copy.deletion.done.replace('{user}', bob.username) })
  await waitFor(() => expect(heading).toHaveFocus())
  expect(deletes()).toHaveLength(1)
  expect(screen.getByText(/nightly-export/)).toBeVisible()
  await screen.findByText(copy.deletion.checked)
})

test('cancelling returns focus to the button, and a refusal names the organization and cannot be confirmed', async () => {
  signIn('superadmin')
  open({ [previewKey]: { ...preview, refusal: 'LAST_TENANT_ADMIN' } })
  const trigger = await screen.findByRole('button', { name: en.deletion.actionNamed.replace('{user}', bob.username) })
  fireEvent.click(trigger)
  await screen.findByText(en.deletion.refusals.LAST_TENANT_ADMIN.replace('{tenant}', 'Acme'))
  const dialog = screen.getByRole('alertdialog')
  expect(within(dialog).queryByRole('textbox')).toBeNull()
  expect(within(dialog).getByRole('button', { name: en.deletion.confirm })).toBeDisabled()
  fireEvent.click(within(dialog).getByRole('button', { name: en.cancel }))
  await waitFor(() => expect(trigger).toHaveFocus())
})

test('the time to look again is rounded up to the next full minute', async () => {
  signIn('tenant_owner')
  open({ [previewKey]: preview, [`DELETE ${userPath}`]: { deleted: true } })
  fireEvent.click(await screen.findByRole('button', { name: en.deletion.actionNamed.replace('{user}', bob.username) }))
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: bob.username } })
  // Deleted at 10:00:01, valid for 360 seconds: 10:06 would be a second early.
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2027, 0, 2, 10, 0, 1).getTime())
  fireEvent.click(screen.getByRole('button', { name: en.deletion.confirm }))
  const time = new Date(2027, 0, 2, 10, 7).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' })
  await screen.findByText(en.deletion.lookAgain.replace('{time}', time))
  vi.mocked(Date.now).mockRestore()
})

test('a failed deletion keeps the typed name and can be confirmed again', async () => {
  signIn('tenant_owner')
  let attempts = 0
  open({
    [previewKey]: preview,
    [`DELETE ${userPath}`]: () => ++attempts === 1 ? Response.json({ code: 'DELETE_USER_FAILED' }, { status: 502 }) : Response.json({ deleted: true }),
  })
  fireEvent.click(await screen.findByRole('button', { name: en.deletion.actionNamed.replace('{user}', bob.username) }))
  const input = await screen.findByRole('textbox', { name: en.deletion.typedName.replace('{user}', bob.username) })
  fireEvent.change(input, { target: { value: bob.username } })
  fireEvent.click(screen.getByRole('button', { name: en.deletion.confirm }))
  await screen.findByText(en.deletion.repeat)
  expect(input).toHaveValue(bob.username)
  fireEvent.click(screen.getByRole('button', { name: en.deletion.confirm }))
  await screen.findByRole('heading', { name: en.deletion.done.replace('{user}', bob.username) })
  expect(deletes()).toHaveLength(2)
})

test.each(['platform_operator', 'tenant_viewer', 'workspace_admin'])('%s sees no delete action', async role => {
  signIn(role)
  open({})
  await screen.findByRole('table', { name: en.usersTable })
  expect(screen.queryByRole('button', { name: en.deletion.actionNamed.replace('{user}', bob.username) })).toBeNull()
})
