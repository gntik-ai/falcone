import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleWorkspacesPage from '../src/pages/consoleWorkspaces'
import { useConsoleContext } from '../src/shell/context'
import { usePermissions } from '../src/shell/permissions'
import i18n from '../src/i18n'
import { login, strictFetch, workspaceUrl } from './shell-support'
import { available, overviewPath, quotasPath, tenant, tenantId } from './parity/pages/console-workspaces-page.manifest'

vi.mock('../src/shell/context', () => ({ useConsoleContext: vi.fn() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: vi.fn() }))

test('lists an existing organization workspace in Inventory with a link to its dashboard', async () => {
  await i18n.changeLanguage('en')
  const workspace = {
    workspaceId: 'inventory-workspace', tenantId, displayName: 'Inventory regression workspace',
    slug: 'inventory-regression', environment: 'development', state: 'active',
  }
  login(['tenant_admin'], [tenantId], [workspace.workspaceId])
  vi.mocked(usePermissions).mockReturnValue(getConsolePermissions(['tenant_admin']))
  vi.mocked(useConsoleContext).mockReturnValue({
    tenants: [tenant], workspaces: [workspace], activeTenantId: tenantId,
    activeWorkspaceId: null, loading: false, error: null,
    selectTenant: vi.fn(), selectWorkspace: vi.fn(),
  })
  const requests = strictFetch({
    [`GET ${quotasPath}`]: available,
    [`GET ${overviewPath}`]: { hardLimitDimensions: [] },
    [`GET ${workspaceUrl(tenantId)}`]: { items: [workspace] },
  })

  render(<MemoryRouter initialEntries={['/console/workspaces']}><ConsoleWorkspacesPage /></MemoryRouter>)

  expect(screen.getByRole('heading', { name: 'Inventory' })).toBeVisible()
  try {
    const dashboard = await screen.findByRole('link', { name: workspace.displayName })
    expect(dashboard).toBeVisible()
    expect(dashboard).toHaveAttribute('href', `/console/workspaces/${workspace.workspaceId}`)
  } finally {
    requests.verify()
  }
})
