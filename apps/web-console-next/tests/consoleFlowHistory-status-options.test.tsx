import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFlowHistoryPage from '../src/pages/consoleFlowHistory'
import { emptyFilters, executionsPath } from '../src/pages/consoleFlowHistory/api'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-flow-history-page.json'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({
  useConsoleContext: () => ({
    activeWorkspaceId: 'synthetic-workspace', loading: false, error: null,
    workspaces: [], selectWorkspace: vi.fn(), reloadTenants: vi.fn(),
  }),
}))
vi.mock('../src/shell/permissions', () => ({
  usePermissions: () => getConsolePermissions(['superadmin']),
}))

afterEach(() => vi.unstubAllGlobals())

test('history offers only native run states as filters while retaining the legacy Timed out record label', async () => {
  login()
  await i18n.changeLanguage('en')
  const requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1': { flowId: 'f1', name: 'History regression', nativeFlow: true },
    [`GET ${executionsPath('synthetic-workspace', 'f1', emptyFilters, undefined, 'native')}`]: {
      items: [{ executionId: 'legacy-timed-out-run', workflowId: 'f1', status: 'TimedOut' }],
    },
  })
  render(<MemoryRouter initialEntries={['/console/flows/f1/runs']}><Routes>
    <Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} />
  </Routes></MemoryRouter>)

  await screen.findByTitle('legacy-timed-out-run')
  expect(screen.getByRole('table')).toHaveTextContent(en.status.TimedOut)
  const status = screen.getByRole('combobox', { name: en.statusLabel })
  status.focus()
  fireEvent.click(status)
  const options = await screen.findAllByRole('option')
  requests.verify()
  expect(options.map(option => option.textContent)).toEqual([
    en.anyStatus,
    en.status.Running,
    en.status.Completed,
    en.status.Failed,
    en.status.Canceled,
    en.status.Terminated,
  ])
})
