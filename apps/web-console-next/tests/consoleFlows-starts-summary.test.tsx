import { render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFlowsPage from '../src/pages/consoleFlows'
import i18n from '../src/i18n'
import type { EndpointResponse } from './parity/manifest'
import { flowRows, flowsEndpoints, flowsPath } from './parity/pages/console-flows-page.manifest'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({
  useConsoleContext: () => ({
    activeWorkspaceId: 'synthetic-workspace', loading: false, error: null,
    workspaces: [], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn(),
  }),
}))
vi.mock('../src/shell/permissions', () => ({
  usePermissions: () => getConsolePermissions(['superadmin']),
}))

test.each(['en', 'es'])('the %s flow list summarizes published starts without the designer webhook address or signature example', async (locale) => {
  login()
  await i18n.changeLanguage(locale)
  const requests = strictFetch({
    [`GET ${flowsPath}`]: flowRows,
    [`GET ${flowsPath}/f1/schedule`]: (flowsEndpoints['flows.starts.schedule'].fixtures.success as EndpointResponse).body,
    [`GET ${flowsPath}/f1/webhooks`]: (flowsEndpoints['flows.starts.hooks'].fixtures.success as EndpointResponse).body,
  })

  render(<MemoryRouter initialEntries={['/console/flows']}><ConsoleFlowsPage /></MemoryRouter>)
  const table = await screen.findByRole('table')
  // The event appears after the published schedule and webhook responses settle.
  await within(table).findAllByText(/orders/)
  requests.verify()
  expect(within(table).queryByText(i18n.t('starts.newSecret', { ns: 'pages.console-flow-designer-page' }))).not.toBeInTheDocument()
  expect(within(table).getAllByRole('button', { name: /Pause|Pausar/ })).toHaveLength(1)

  expect.soft(table, 'Webhook addresses belong on the flow page, not in the starts summary').not.toHaveTextContent('/v1/flow-hooks/address1')
  expect.soft(within(table).queryByText(i18n.t('starts.example', { ns: 'pages.console-flow-designer-page' })),
    'Signature examples belong on the flow page, not in the starts summary').not.toBeInTheDocument()
})

test('manual published flows immediately show their summary without start requests', async () => {
  login()
  await i18n.changeLanguage('en')
  const requests = strictFetch({ [`GET ${flowsPath}`]: { items: [{ flowId: 'manual', name: 'Manual', publishedVersion: 1, publishedTriggerKinds: [] }] } })
  render(<MemoryRouter><ConsoleFlowsPage /></MemoryRouter>)
  expect(await screen.findByText('By hand')).toBeInTheDocument()
  requests.verify()
})
