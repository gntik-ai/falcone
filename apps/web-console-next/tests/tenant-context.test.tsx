import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { ConsoleContextProvider, useConsoleContext } from '../src/shell/context'
import { SessionProvider } from '../src/shell/session'
import { MemoryRouter } from 'react-router-dom'
import { login, renderWithSession, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

const contextKey = 'in-falcone.console-active-context'
const roles = ['tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_operator', 'workspace_auditor', 'workspace_viewer', 'workspace_service_account']
function Probe() {
  const context = useConsoleContext()
  return <><output>{context.loading ? 'loading' : `${context.activeTenantId}:${context.activeWorkspaceId}`}</output>
    <output aria-label="Available workspaces">{context.workspaces.map((workspace) => workspace.workspaceId).join(',')}</output>
    <button onClick={() => context.selectWorkspace('w2')}>Switch workspace</button>
    <button onClick={() => context.selectTenant('t2')}>Switch tenant</button>
    <button onClick={() => context.reloadWorkspaces?.()}>Reload workspaces</button></>
}
function mount() { return renderWithSession(<ConsoleContextProvider><Probe /></ConsoleContextProvider>) }
let requests: ReturnType<typeof strictFetch>
afterEach(() => { requests?.verify(); vi.unstubAllGlobals() })
function routes(role = 'tenant_developer') {
  requests = strictFetch({
    'GET /v1/tenants/t1': { tenantId: 't1', displayName: 'Tenant One' },
    [`GET ${workspaceUrl('t1')}`]: { items: ['w1', 'w2', 'unassigned'].map(workspaceId => ({ canOpen: workspaceId !== 'unassigned' || ['tenant_owner', 'tenant_admin'].includes(role), workspaceId, tenantId: 't1', displayName: workspaceId })) },
  })
}

test.each(roles)('%s loads its own organization without the platform collection', async (role) => {
  login([role], ['t1'], ['w1', 'w2'])
  routes(role); mount()
  await screen.findByText('t1:null')
  expect(screen.getByLabelText('Available workspaces')).toHaveTextContent('w1,w2')
  if (['tenant_owner', 'tenant_admin'].includes(role)) expect(screen.getByLabelText('Available workspaces')).toHaveTextContent('unassigned')
  else expect(screen.getByLabelText('Available workspaces')).not.toHaveTextContent('unassigned')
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


test('the latest workspace survives reload and session replacement and is dropped when removed', async () => {
  const session = login(['tenant_developer'], ['t1'])
  routes()
  const view = mount()
  await screen.findByText('t1:null')
  fireEvent.click(screen.getByText('Switch workspace'))
  fireEvent.click(screen.getByText('Reload workspaces'))
  await screen.findByText('t1:w2')
  view.rerender(<MemoryRouter><SessionProvider value={{ ...session }}><ConsoleContextProvider><Probe /></ConsoleContextProvider></SessionProvider></MemoryRouter>)
  await waitFor(() => expect(requests.mock.mock.calls.filter(([url]) => url === workspaceUrl('t1'))).toHaveLength(3))
  await screen.findByText('t1:w2')
  requests.verify()
  requests = strictFetch({ [`GET ${workspaceUrl('t1')}`]: { items: ['w1', 'w3'].map(workspaceId => ({ canOpen: true, workspaceId, tenantId: 't1', displayName: workspaceId })) } })
  fireEvent.click(screen.getByText('Reload workspaces'))
  await screen.findByText('t1:null')
})

test.each([true, false])('route precedence and stored fallback with deliberate tenant switch: %s', async (switchTenant) => {
  const session = login(['superadmin'])
  const snapshot = { userId: 'synthetic-user', tenantId: 't2', workspaceId: 'b2', updatedAt: '2026-01-01' }
  sessionStorage.setItem(contextKey, JSON.stringify(snapshot))
  requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: ['t1', 't2'].map(tenantId => ({ tenantId, displayName: tenantId })) },
    [`GET ${workspaceUrl('t1')}`]: { items: ['a1', 'w2'].map(workspaceId => ({ canOpen: true, workspaceId, tenantId: 't1', displayName: workspaceId })) },
    [`GET ${workspaceUrl('t2')}`]: { items: ['b1', 'b2'].map(workspaceId => ({ canOpen: true, workspaceId, tenantId: 't2', displayName: workspaceId })) },
  })
  const content = (route?: string) => <MemoryRouter><SessionProvider value={session}><ConsoleContextProvider routeWorkspaceId={route}><Probe /></ConsoleContextProvider></SessionProvider></MemoryRouter>
  const view = renderWithSession(<ConsoleContextProvider routeWorkspaceId="a1"><Probe /></ConsoleContextProvider>)
  await screen.findByText('t1:a1')
  fireEvent.click(screen.getByText('Switch workspace'))
  await screen.findByText('t1:w2')
  fireEvent.click(screen.getByText('Reload workspaces'))
  await screen.findByText('t1:a1')
  if (switchTenant) {
    fireEvent.click(screen.getByText('Switch tenant'))
    await screen.findByText('t2:null')
  }
  view.rerender(content())
  await screen.findByText(switchTenant ? 't2:null' : 't2:b2')
})


test.each(['tenant_owner', 'tenant_admin'])('%s keeps every workspace with a workspace developer grant', async role => {
  login([role, 'workspace_developer'], ['t1'], ['w1'])
  routes(role); mount()
  await screen.findByText('t1:null')
  expect(screen.getByLabelText('Available workspaces')).toHaveTextContent('w1,w2,unassigned')
  fireEvent.click(screen.getByText('Switch workspace'))
  await screen.findByText('t1:w2')
})


test.each([
  ['superadmin', true], ['tenant_admin', true], ['workspace_developer', true],
  ['workspace_viewer', true], ['tenant_developer', false],
] as const)('%s uses server access decisions and drops an inaccessible remembered workspace', async (role, canOpen) => {
  login([role], ['t1'], [])
  sessionStorage.setItem(contextKey, JSON.stringify({ userId: 'synthetic-user', tenantId: 't1', workspaceId: 'revoked', updatedAt: '2027-01-02' }))
  requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: [{ tenantId: 't1', displayName: 'Tenant' }] },
    'GET /v1/tenants/t1': { tenantId: 't1', displayName: 'Tenant' },
    [`GET ${workspaceUrl('t1')}`]: { items: [
      { workspaceId: 'revoked', displayName: 'Revoked', tenantId: 't1', canOpen: false },
      { workspaceId: 'allowed', displayName: 'Allowed', tenantId: 't1', canOpen },
    ] },
  })
  mount()
  await screen.findByText(canOpen ? 't1:allowed' : 't1:null')
  expect(screen.getByLabelText('Available workspaces').textContent).toBe(canOpen ? 'allowed' : '')
  expect(JSON.parse(sessionStorage.getItem(contextKey)!).workspaceId).toBe(canOpen ? 'allowed' : null)
})

test('an inaccessible direct link preserves the remembered workspace for the next page without selecting it on the refused page', async () => {
  const session = login(['workspace_developer'], ['t1'], ['w1', 'w2'])
  sessionStorage.setItem(contextKey, JSON.stringify({ userId: 'synthetic-user', tenantId: 't1', workspaceId: 'w2', updatedAt: '2027-01-02' }))
  requests = strictFetch({
    'GET /v1/tenants/t1': { tenantId: 't1', displayName: 'Tenant' },
    [`GET ${workspaceUrl('t1')}`]: { items: [
      { workspaceId: 'w1', tenantId: 't1', displayName: 'Allowed', canOpen: true },
      { workspaceId: 'w2', tenantId: 't1', displayName: 'Remembered', canOpen: true },
      { workspaceId: 'denied', tenantId: 't1', displayName: 'Denied', canOpen: false },
    ] },
  })
  const view = renderWithSession(<ConsoleContextProvider routeWorkspaceId="denied"><Probe /></ConsoleContextProvider>)
  await screen.findByText('t1:null')
  expect(screen.getByLabelText('Available workspaces').textContent).toBe('w1,w2')
  expect(JSON.parse(sessionStorage.getItem(contextKey)!).workspaceId).toBe('w2')
  expect(JSON.parse(localStorage.getItem(contextKey)!).workspaceId).toBe('w2')
  view.rerender(<MemoryRouter><SessionProvider value={session}><ConsoleContextProvider><Probe /></ConsoleContextProvider></SessionProvider></MemoryRouter>)
  await screen.findByText('t1:w2')
})
