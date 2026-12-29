import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import { getWorkspaceConsumption } from '@in-falcone/console-api/clients'
import ConsoleWorkspacesPage from '../src/pages/consoleWorkspaces'
import ConsoleWorkspaceDashboard from '../src/pages/consoleWorkspaceDashboard'
import { useConsoleContext } from '../src/shell/context'
import { usePermissions } from '../src/shell/permissions'
import i18n from '../src/i18n'

vi.mock('../src/shell/context', () => ({ useConsoleContext: vi.fn() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: vi.fn() }))
vi.mock('../src/pages/consoleWorkspaces/useQuota', () => ({ useQuota: vi.fn(() => ({})) }))
vi.mock('@in-falcone/console-api/clients', async (original) => ({
  ...await original<typeof import('@in-falcone/console-api/clients')>(), getWorkspaceConsumption: vi.fn(),
}))
const tenantId = 'inventory-tenant'
const workspaces = ['First workspace', 'Second workspace'].map((displayName, index) => ({
  workspaceId: `workspace-${index}`, tenantId, displayName, slug: `workspace-${index}`,
  environment: index ? 'production' : 'development', state: index ? 'provisioning' : 'active',
}))
beforeEach(async () => {
  await i18n.changeLanguage('en')
  vi.mocked(usePermissions).mockReturnValue(getConsolePermissions(['tenant_admin']))
  vi.mocked(useConsoleContext).mockReturnValue({
    tenants: [], workspaces, activeTenantId: tenantId, activeWorkspaceId: null,
    loading: false, error: null, selectTenant: vi.fn(), selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn().mockResolvedValue(undefined),
  })
  vi.mocked(getWorkspaceConsumption).mockResolvedValue({
    workspaceId: workspaces[0].workspaceId, tenantId, snapshotAt: '2026-12-22T00:00:00Z', dimensions: [],
  })
})
function open() {
  return render(<MemoryRouter initialEntries={['/console/workspaces']}><Routes>
    <Route path="/console/workspaces" element={<ConsoleWorkspacesPage />} />
    <Route path="/console/workspaces/:workspaceId" element={<ConsoleWorkspaceDashboard />} />
    <Route path="/console/workspaces/:workspaceId/docs" element={<h1>Documentation destination</h1>} />
    <Route path="/console/workspaces/:workspaceId/realtime" element={<h1>Realtime destination</h1>} />
  </Routes></MemoryRouter>)
}
test('lists multiple workspaces with environment and status, excluding other organizations', () => {
  const context = vi.mocked(useConsoleContext).getMockImplementation()!()
  vi.mocked(useConsoleContext).mockReturnValue({ ...context, workspaces: [...workspaces, { ...workspaces[0], tenantId: 'other', workspaceId: 'other', displayName: 'Other workspace' }] })
  open()
  for (const workspace of workspaces) {
    expect(screen.getByRole('link', { name: workspace.displayName })).toHaveAttribute('href', `/console/workspaces/${workspace.workspaceId}`)
    expect(screen.getByText(workspace.environment)).toBeVisible()
    expect(screen.getByText(workspace.state === 'active' ? 'Active' : 'Provisioning')).toBeVisible()
  }
  expect(screen.queryByText('Other workspace')).toBeNull()
})
test.each([
  { loading: false, error: null, message: 'No workspaces' },
  { loading: true, error: null, message: 'Loading workspaces…' },
  { loading: false, error: { status: 500 }, message: 'Workspaces could not be loaded.' },
])('shows the inventory state: $message', ({ loading, error, message }) => {
  const context = vi.mocked(useConsoleContext).getMockImplementation()!()
  vi.mocked(useConsoleContext).mockReturnValue({ ...context, workspaces: [], loading, error })
  open()
  expect(screen.getByText(message)).toBeVisible()
})
test.each([
  ['Documentation', 'Documentation destination'], ['Realtime', 'Realtime destination'],
])('reaches %s from Inventory through the dashboard', async (link, destination) => {
  open()
  fireEvent.click(screen.getByRole('link', { name: workspaces[0].displayName }))
  await screen.findByRole('heading', { name: 'Workspace dashboard' })
  fireEvent.click(screen.getByRole('link', { name: link }))
  expect(await screen.findByRole('heading', { name: destination })).toBeVisible()
})

test('retries loading the inventory after an error', () => {
  const context = vi.mocked(useConsoleContext).getMockImplementation()!()
  vi.mocked(useConsoleContext).mockReturnValue({ ...context, error: { status: 500 } })
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(context.reloadWorkspaces).toHaveBeenCalledOnce()
})
test.each(['tenant_developer', 'tenant_viewer'])('shows a neutral empty description for %s', (role) => {
  const context = vi.mocked(useConsoleContext).getMockImplementation()!()
  vi.mocked(useConsoleContext).mockReturnValue({ ...context, workspaces: [] })
  vi.mocked(usePermissions).mockReturnValue(getConsolePermissions([role]))
  open()
  expect(screen.getByText('This organization has no workspaces yet.')).toBeVisible()
  expect(screen.queryByText('Create a workspace to get started.')).toBeNull()
})
test('translates known workspace states and preserves unknown states in Spanish', async () => {
  await i18n.changeLanguage('es')
  const context = vi.mocked(useConsoleContext).getMockImplementation()!()
  vi.mocked(useConsoleContext).mockReturnValue({ ...context, workspaces: [workspaces[0], { ...workspaces[1], state: 'future_state' }] })
  open()
  expect(screen.getByText('Activa')).toBeVisible()
  expect(screen.getByText('future_state')).toBeVisible()
})
