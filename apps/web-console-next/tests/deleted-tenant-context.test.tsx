import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { ConsoleContextProvider, useConsoleContext } from '../src/shell/context'
import { login, renderWithSession, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

const contextKey = 'in-falcone.console-active-context'

function Probe() {
  const context = useConsoleContext()
  return <>
    <output aria-label="Context status">{context.loading ? 'loading' : 'ready'}</output>
    <output aria-label="Selected organization">{context.activeTenantId ?? 'none'}</output>
    {['active', 'deleted-one', 'deleted-two'].map(id =>
      <button key={id} onClick={() => context.selectTenant(id)}>Select {id}</button>)}
  </>
}

let requests: ReturnType<typeof strictFetch>
afterEach(() => {
  requests?.verify()
  vi.unstubAllGlobals()
})

test('deleted organizations cannot be selected and a stored deleted organization is cleared', async () => {
  const session = login(['superadmin'])
  const snapshot = JSON.stringify({
    userId: session.principal!.userId,
    tenantId: 'deleted-one',
    workspaceId: null,
    updatedAt: '2026-12-22T00:00:00Z',
  })
  sessionStorage.setItem(contextKey, snapshot)
  localStorage.setItem(contextKey, snapshot)
  requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: [
      { tenantId: 'active', displayName: 'Active organization', slug: 'active', state: 'active' },
      { tenantId: 'deleted-one', displayName: 'Deleted organization one', slug: 'deleted-one', state: 'deleted' },
      { tenantId: 'deleted-two', displayName: 'Deleted organization two', slug: 'deleted-two', state: 'deleted' },
    ] },
    [`GET ${workspaceUrl('active')}`]: { items: [] },
    [`GET ${workspaceUrl('deleted-one')}`]: { items: [] },
    [`GET ${workspaceUrl('deleted-two')}`]: { items: [] },
    'GET /v1/tenant/effective-capabilities': { capabilities: {} },
  })
  renderWithSession(<ConsoleContextProvider><Probe /></ConsoleContextProvider>)
  await screen.findByText('ready')

  expect.soft(screen.getByLabelText('Selected organization')).not.toHaveTextContent('deleted-one')
  for (const storage of [sessionStorage, localStorage]) {
    expect.soft(JSON.parse(storage.getItem(contextKey) ?? 'null')?.tenantId,
      'Stored selection must no longer point to the deleted organization').not.toBe('deleted-one')
  }

  fireEvent.click(screen.getByRole('button', { name: 'Select active' }))
  await waitFor(() => expect(screen.getByLabelText('Selected organization')).toHaveTextContent('active'))
  await screen.findByText('ready')
  for (const id of ['deleted-one', 'deleted-two']) {
    fireEvent.click(screen.getByRole('button', { name: `Select ${id}` }))
    await screen.findByText('ready')
    expect.soft(screen.getByLabelText('Selected organization'),
      `Selecting ${id} must not replace the active organization`).toHaveTextContent('active')
  }
})
