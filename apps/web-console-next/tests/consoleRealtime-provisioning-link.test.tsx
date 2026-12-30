import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { App } from '../src/App'
import { login, tenantUrl, workspaceUrl } from './shell-support'
import { ready, realtimePath, capabilitiesPath } from './parity/pages/console-realtime-page.manifest'
import es from '../src/locales/es/pages.console-realtime-page.json'
import common from '../src/locales/es/common.json'

// Issue #2255: "Go to provisioning" on workspace realtime leads to "Console section not found".
const dataSourcePages = ['/console/database', '/console/postgres', '/console/mongo']

afterEach(() => vi.unstubAllGlobals())

function CurrentPath() {
  return <output data-testid="current-path">{useLocation().pathname}</output>
}

test('the provisioning link on unavailable realtime opens a page where a data source can be provisioned', async () => {
  login(['superadmin'])
  const responses: Record<string, unknown> = {
    [capabilitiesPath]: { capabilities: { realtime: true } },
    [tenantUrl]: { items: [{ tenantId: 't1', displayName: 'Synthetic tenant', slug: 'synthetic' }] },
    [workspaceUrl('t1')]: { items: [{ workspaceId: 'ws-1', tenantId: 't1', displayName: 'Synthetic workspace', slug: 'synthetic' }] },
    [realtimePath]: { ...ready, dataSources: [] },
  }
  // Destination pages may request their own resources; a 404 is their "nothing provisioned yet" answer.
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const body = responses[String(input)]
    return body ? Response.json(body) : Response.json({ code: 'NOT_FOUND' }, { status: 404 })
  }))
  render(<MemoryRouter initialEntries={['/console/workspaces/ws-1/realtime']}><App /><CurrentPath /></MemoryRouter>)

  fireEvent.click(await screen.findByRole('link', { name: es.provisioning }, { timeout: 10000 }))
  await waitFor(() => expect(screen.queryByRole('heading', { name: es.emptyTitle })).not.toBeInTheDocument(), { timeout: 10000 })

  const destination = screen.getByTestId('current-path').textContent
  expect(screen.queryByRole('heading', { name: common.states.unknown.title }),
    `the provisioning link opened ${destination}, which is not a declared console route`).not.toBeInTheDocument()
  expect(dataSourcePages).toContain(destination)
}, 30000)
