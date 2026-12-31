import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { WorkspaceAccess } from '../src/pages/consoleMembers/WorkspaceAccess'
import { useConsoleContext } from '../src/shell/context'
import { login, strictFetch } from './shell-support'
import { tenant, tenantId, users, workspace } from './parity/pages/console-members-page.manifest'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-members-page.json'
import es from '../src/locales/es/pages.console-members-page.json'

vi.mock('../src/shell/context', () => ({ useConsoleContext: vi.fn() }))
let requests: ReturnType<typeof strictFetch>
const path = `/v1/tenants/${tenantId}/users/${users[0].userId}/workspace-access`
const changed = vi.fn()
beforeEach(() => {
  login(['tenant_owner'], [tenantId]); changed.mockReset(); vi.stubGlobal('PointerEvent', MouseEvent)
  vi.mocked(useConsoleContext).mockReturnValue({ tenants: [tenant], workspaces: [workspace], activeTenantId: tenantId, activeWorkspaceId: workspace.workspaceId, loading: false, error: null, selectTenant: vi.fn(), selectWorkspace: vi.fn() })
})
afterEach(() => requests?.verify())
async function grant(copy: typeof en) {
  fireEvent.click(screen.getByRole('button', { name: copy.giveWorkspaceAccessNamed.replace('{user}', users[0].username) }))
  fireEvent.click(screen.getByRole('combobox', { name: copy.workspace }))
  const option = await screen.findByRole('option', { name: workspace.displayName }); fireEvent.pointerDown(option); fireEvent.click(option)
}
function open(bound = false) {
  return render(<WorkspaceAccess tenantId={tenantId} user={{ ...users[0], workspaceId: bound ? workspace.workspaceId : null, workspaceRole: bound ? 'workspace_admin' : null }} onChanged={changed} />)
}

test.each(['en', 'es'] as const)('grants workspace access with a selected role and sign-in guidance in %s', async locale => {
  await i18n.changeLanguage(locale); const copy = locale === 'en' ? en : es
  requests = strictFetch({ [`PUT ${path}`]: {} }); open(); await grant(copy)
  expect(screen.getByText(copy.sessionRefreshNotice)).toBeVisible()
  fireEvent.click(screen.getByRole('combobox', { name: copy.workspaceRole }))
  const option = await screen.findByRole('option', { name: copy.workspaceRoles.workspace_viewer }); fireEvent.pointerDown(option); fireEvent.click(option)
  fireEvent.click(screen.getByRole('button', { name: copy.saveWorkspaceAccess }))
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(requests.mock.mock.calls).toHaveLength(1)
  expect(JSON.parse(String(requests.mock.mock.calls[0][1]?.body))).toEqual({ workspaceId: workspace.workspaceId, role: 'workspace_viewer' })
  expect(screen.getByRole('status')).toHaveTextContent(copy.sessionRefreshNotice)
})

test.each(['en', 'es'] as const)('removes only after confirmation and supports cancel in %s', async locale => {
  await i18n.changeLanguage(locale); const copy = locale === 'en' ? en : es
  requests = strictFetch({ [`DELETE ${path}`]: {} }); open(true)
  const remove = () => fireEvent.click(screen.getByRole('button', { name: copy.removeWorkspaceAccessNamed.replace('{user}', users[0].username) }))
  remove(); expect(requests.mock).not.toHaveBeenCalled()
  expect(screen.getByText(copy.removeWorkspaceAccessConfirm.replace('{user}', users[0].username))).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: copy.cancel })); expect(requests.mock).not.toHaveBeenCalled()
  remove(); fireEvent.click(screen.getByRole('button', { name: copy.confirmRemoval }))
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(requests.mock.mock.calls[0][1]?.body).toBeUndefined()
  expect(screen.getByRole('status')).toHaveTextContent(copy.sessionRefreshNotice)
})

for (const mode of ['grant', 'remove'] as const) test.each([403, 404, 409, 500])(`${mode} shows a safe error for HTTP %s and allows retry`, async status => {
  await i18n.changeLanguage('en'); let attempts = 0
  requests = strictFetch({ [`${mode === 'grant' ? 'PUT' : 'DELETE'} ${path}`]: () => ++attempts === 1 ? Response.json({ code: 'USER_BOUND_TO_OTHER_WORKSPACE', message: 'raw-backend-message' }, { status }) : Response.json({}) })
  open(mode === 'remove')
  if (mode === 'grant') await grant(en)
  else fireEvent.click(screen.getByRole('button', { name: en.removeWorkspaceAccessNamed.replace('{user}', users[0].username) }))
  const submit = () => fireEvent.click(screen.getByRole('button', { name: mode === 'grant' ? en.saveWorkspaceAccess : en.confirmRemoval }))
  submit()
  const message = ({ 403: en.noAccess, 404: en.notFound, 409: en.conflict, 500: en.serviceUnavailable } as Record<number, string>)[status]
  await screen.findByText(message)
  expect(changed).not.toHaveBeenCalled(); expect(screen.queryByText('raw-backend-message')).toBeNull()
  submit(); await waitFor(() => expect(changed).toHaveBeenCalledOnce())
})

test.each(['en', 'es'] as const)('removes a workspace role without a binding in %s', async locale => {
  await i18n.changeLanguage(locale); const copy = locale === 'en' ? en : es
  requests = strictFetch({ [`DELETE ${path}`]: {} })
  render(<WorkspaceAccess tenantId={tenantId} user={{ ...users[0], workspaceId: null, workspaceRole: 'workspace_developer' }} onChanged={changed} />)
  fireEvent.click(screen.getByRole('button', { name: copy.removeWorkspaceAccessNamed.replace('{user}', users[0].username) }))
  expect(requests.mock).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: copy.confirmRemoval }))
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(screen.getByRole('status')).toHaveTextContent(copy.sessionRefreshNotice)
})
