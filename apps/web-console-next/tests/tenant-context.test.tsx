import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { ConsoleContextProvider, useConsoleContext } from '../src/shell/context'
import { login, renderWithSession, strictFetch, workspaceUrl } from './shell-support'

const contextKey = 'in-falcone.console-active-context'
const roles = ['tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_operator', 'workspace_auditor', 'workspace_viewer', 'workspace_service_account']
function Probe() {
  const context = useConsoleContext()
  return <><output>{context.loading ? 'loading' : `${context.activeTenantId}:${context.activeWorkspaceId}`}</output>
    <output aria-label="Available workspaces">{context.workspaces.map((workspace) => workspace.workspaceId).join(',')}</output>
    <button onClick={() => context.selectWorkspace('w2')}>Switch workspace</button></>
}
function mount() { return renderWithSession(<ConsoleContextProvider><Probe /></ConsoleContextProvider>) }
let requests: ReturnType<typeof strictFetch>
afterEach(() => { requests?.verify(); vi.unstubAllGlobals() })
function routes() {
  requests = strictFetch({
    'GET /v1/tenants/t1': { tenantId: 't1', displayName: 'Tenant One' },
    [`GET ${workspaceUrl('t1')}`]: { items: ['w1', 'w2', 'unassigned'].map(workspaceId => ({ workspaceId, tenantId: 't1', displayName: workspaceId })) },
  })
}

test.each(roles)('%s loads its own organization without the platform collection', async (role) => {
  login([role], ['t1'], ['w1', 'w2'])
  routes(); mount()
  await screen.findByText('t1:null')
  expect(screen.getByLabelText('Available workspaces')).toHaveTextContent('w1,w2')
  expect(screen.getByLabelText('Available workspaces')).not.toHaveTextContent('unassigned')
  fireEvent.click(screen.getByText('Switch workspace'))
  await screen.findByText('t1:w2')
  expect(requests.mock.mock.calls.map(([url]) => url)).toEqual(['/v1/tenants/t1', workspaceUrl('t1')])
})

test.each(roles)('%s with no organization ids never requests the platform collection', async (role) => {
  login([role]); requests = strictFetch({}); mount()
  await screen.findByText('null:null')
  expect(requests.mock).not.toHaveBeenCalled()
})

test('a reload uses the tab snapshot after another tab changes the browser default and account', async () => {
  login(['tenant_developer'], ['t1'])
  routes()
  localStorage.setItem(contextKey, JSON.stringify({ userId: 'synthetic-user', tenantId: 't1', workspaceId: 'w1', updatedAt: '2026-01-01' }))
  const first = mount()
  await screen.findByText('t1:w1')
  fireEvent.click(screen.getByText('Switch workspace'))
  await waitFor(() => expect(JSON.parse(sessionStorage.getItem(contextKey)!)).toMatchObject({ workspaceId: 'w2' }))
  first.unmount()
  localStorage.setItem(contextKey, JSON.stringify({ userId: 'another-account', tenantId: 'other', workspaceId: 'other', updatedAt: '2026-01-01' }))
  mount()
  await screen.findByText('t1:w2')
})

test.each(['{broken', JSON.stringify({ userId: 'synthetic-user' })])('removes an invalid browser default: %s', async (snapshot) => {
  login(['tenant_developer'], ['t1'])
  localStorage.setItem(contextKey, snapshot)
  const remove = vi.spyOn(Storage.prototype, 'removeItem')
  routes(); mount()
  await screen.findByText('t1:null')
  expect(remove.mock.calls).toContainEqual([contextKey])
  expect(remove.mock.contexts[remove.mock.calls.findIndex(([key]) => key === contextKey)]).toBe(localStorage)
})
