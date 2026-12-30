import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { Route, Routes } from 'react-router-dom'
import ConsoleTenantsPage from '../src/pages/consoleTenants'
import { ConsoleContextProvider } from '../src/shell/context'
import { Shell } from '../src/shell/Shell'
import { changeLocale } from '../src/i18n'
import { login, renderWithSession, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

let requests: ReturnType<typeof strictFetch>
afterEach(() => {
  requests?.verify()
  vi.unstubAllGlobals()
})

function setup(role: string) {
  login([role])
  requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: [
      { tenantId: 'active', displayName: 'Active organization', slug: 'active', state: 'active' },
      { tenantId: 'deleted', displayName: 'Deleted organization', slug: 'deleted', state: 'deleted' },
    ] },
    [`GET ${workspaceUrl('active')}`]: { items: [] },
    'GET /v1/tenant/effective-capabilities': { capabilities: {} },
    'GET /v1/metrics/tenants/platform/quotas': {},
    'GET /v1/metrics/tenants/platform/overview': {},
  })
}

test.each(['superadmin', 'platform_admin'])('inventory keeps deleted organizations without activation for %s', async role => {
  await changeLocale('en')
  setup(role)
  renderWithSession(<ConsoleContextProvider><ConsoleTenantsPage /></ConsoleContextProvider>)
  const row = (await screen.findByRole('rowheader', { name: 'Deleted organization' })).closest('tr')!
  expect(within(row).getByText('Deleted', { exact: true })).toBeVisible()
  expect(within(row).queryByRole('button')).toBeNull()
  expect(within(row).queryByRole('link')).toBeNull()
  expect(await screen.findByRole('rowheader', { name: /Active organization/ })).toBeVisible()
})

test('shell organization picker omits deleted organizations while inventory still lists them', async () => {
  await changeLocale('en')
  setup('superadmin')
  renderWithSession(<Routes><Route element={<Shell />}><Route path="/console/tenants" element={<ConsoleTenantsPage />} /></Route></Routes>, { route: '/console/tenants' })
  await screen.findByRole('rowheader', { name: 'Deleted organization' })
  fireEvent.click(screen.getByRole('combobox', { name: 'Active organization' }))
  expect(await screen.findByRole('option', { name: 'Active organization' })).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Deleted organization' })).toBeNull()
})
