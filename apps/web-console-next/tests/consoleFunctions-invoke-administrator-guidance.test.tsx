import { screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import ConsoleFunctionsDataPage from '../src/pages/consoleFunctionsData'
import dataCopy from '../src/locales/en/pages.console-functions-data-page.json'
import i18n from '../src/i18n'
import { login, renderWithSession, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({
  useConsoleContext: () => ({
    activeTenantId: 'synthetic-tenant',
    activeWorkspaceId: 'synthetic-workspace',
    loading: false,
    error: null,
    workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Workspace one' }],
  }),
}))

let requests: ReturnType<typeof strictFetch>
afterEach(() => requests?.verify())

test('Quick deploy tells an organization administrator how to grant invocation access through Members', async () => {
  await i18n.changeLanguage('en')
  login(['tenant_admin'], ['synthetic-tenant'], [])
  requests = strictFetch({
    'GET /v1/functions/workspaces/synthetic-workspace/actions': { items: [] },
  })

  renderWithSession(<ConsoleFunctionsDataPage />, { route: '/console/functions/data' })
  await screen.findByText(dataCopy.listEmpty)

  const invoke = screen.getByRole('button', { name: dataCopy.invoke })
  expect(invoke).toBeDisabled()
  const notice = document.getElementById(invoke.getAttribute('aria-describedby')!)!
  expect(notice).toBeVisible()
  expect.soft(notice, 'Administrators must receive instructions to grant workspace access instead of being told to ask another administrator.').not.toHaveTextContent(/ask an organization owner or administrator/i)
  expect.soft(within(notice).queryByRole('link')?.getAttribute('href'), 'Invocation guidance must link administrators to Members to grant the required workspace role.').toBe('/console/members')
})
