import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFunctionsDataPage from '../src/pages/consoleFunctionsData'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-functions-data-page.json'
import { actions2 } from './parity/pages/console-functions-data-page.manifest'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({
  useConsoleContext: () => ({
    activeTenantId: 't1', activeWorkspaceId: 'ws-1', loading: false, error: null,
    workspaces: [{ workspaceId: 'ws-1', displayName: 'Workspace one' }],
    selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn(),
  }),
}))
vi.mock('../src/shell/permissions', () => ({
  usePermissions: () => getConsolePermissions(['workspace_admin']),
  useFunctionPermissions: () => ({ canMutate: true, canInvoke: true }),
}))

test('quick deploy sections do not display the UI kit default deployment description', async () => {
  await i18n.changeLanguage('en')
  login()
  const requests = strictFetch({ 'GET /v1/functions/workspaces/ws-1/actions': actions2 })
  try {
    render(<MemoryRouter><ConsoleFunctionsDataPage /></MemoryRouter>)
    await screen.findByRole('table', { name: en.listLegend })
    for (const title of [en.deployTitle, en.invokeTitle, en.resultTitle, en.activationsTitle]) {
      expect(screen.getByRole('heading', { name: title })).toBeVisible()
    }
    expect(screen.queryAllByText('Guardrails applied to every deployment in this project.')).toHaveLength(0)
  } finally {
    requests.verify()
  }
})
