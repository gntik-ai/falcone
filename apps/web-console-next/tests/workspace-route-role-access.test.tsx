import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom'
import { afterEach, expect, test } from 'vitest'
import { buildTenantCollectionFixture, buildWorkspaceFixture } from '@in-falcone/console-api/fixtures'
import { readConsoleShellSession } from '@in-falcone/console-api/session'
import { ConsoleContextProvider, useConsoleContext } from '../src/shell/context'
import { SessionProvider } from '../src/shell/session'
import Dashboard from '../src/pages/consoleWorkspaceDashboard'
import Docs from '../src/pages/consoleDocs'
import Realtime from '../src/pages/consoleRealtime'
import copy from '../src/locales/es/workspace-access.json'
import dashboardCopy from '../src/locales/es/pages.console-workspace-dashboard-page.json'
import docsCopy from '../src/locales/es/pages.console-docs-page.json'
import realtimeCopy from '../src/locales/es/pages.console-realtime-page.json'
import { login, strictFetch, workspaceUrl } from './shell-support'

let requests: ReturnType<typeof strictFetch>
afterEach(() => requests?.verify())

function ContextSelection() {
  const context = useConsoleContext()
  return <output aria-label="Selected workspace">{context.loading ? 'loading' : context.activeWorkspaceId ?? 'none'}</output>
}
function WorkspaceRoute({ children }: { children: React.ReactNode }) {
  const { workspaceId } = useParams()
  return <ConsoleContextProvider routeWorkspaceId={workspaceId}><ContextSelection />{children}</ConsoleContextProvider>
}

for (const [suffix, endpoint, Component, title] of [
  ['', 'consumption', Dashboard, dashboardCopy.title], ['/docs', 'docs', Docs, docsCopy.title], ['/realtime', 'realtime', Realtime, realtimeCopy.title],
] as const) {
  test.each([403, 404])(`direct workspace${suffix} link explains missing role with another workspace binding (HTTP %s)`, async (status) => {
    login(['tenant_developer'], ['synthetic-tenant'], ['other-workspace'])
    const tenant = buildTenantCollectionFixture().items[0]
    const url = `/v1/workspaces/unassigned-workspace/${endpoint}`
    requests = strictFetch({
      [`GET /v1/tenants/${tenant.tenantId}`]: tenant,
      'GET /v1/tenant/effective-capabilities': { capabilities: { realtime: true } },
      [`GET ${workspaceUrl(tenant.tenantId)}`]: {
        items: [{ ...buildWorkspaceFixture(), workspaceId: 'other-workspace', canOpen: true }],
        page: { after: null },
      },
      [`GET ${url}`]: () => Response.json({}, { status }),
    })
    render(<MemoryRouter initialEntries={[`/console/workspaces/unassigned-workspace${suffix}`]}>
      <SessionProvider value={readConsoleShellSession()}><Routes>
        <Route path={`/console/workspaces/:workspaceId${suffix}`} element={<WorkspaceRoute><Component /></WorkspaceRoute>} />
      </Routes></SessionProvider>
    </MemoryRouter>)
    expect(await screen.findByText(copy.description)).toBeVisible()
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeVisible()
    if (!suffix) {
      expect(screen.getByRole('link', { name: dashboardCopy.documentation })).toBeVisible()
      expect(screen.getByRole('link', { name: dashboardCopy.realtime })).toBeVisible()
    }
    await waitFor(() => expect(screen.getByLabelText('Selected workspace')).toHaveTextContent('none'))
    expect(screen.queryByRole('button', { name: /retry|reintentar/i })).not.toBeInTheDocument()
    expect(requests.mock.mock.calls.some(([path]) => path === url)).toBe(true)
  })
}
