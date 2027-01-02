import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test } from 'vitest'
import { App } from '../src/App'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-overview-page.json'
import inventory from './fixtures/overview-inventory.json'
import { login, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

const tenant = { tenantId: 'synthetic-tenant', displayName: 'Organization', slug: 'organization', state: 'active' }
const quota = { dimensions: [{ dimensionId: 'resources', displayName: 'Managed resources', hardLimit: null, measuredValue: 5, unit: 'GiB' }] }

test.each(['quota', 'inventory'] as const)('a pending %s request does not hold back the other card', async (pendingCard) => {
  await i18n.changeLanguage('en')
  login(['superadmin'], [tenant.tenantId])
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  const requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: [tenant] },
    [`GET ${workspaceUrl(tenant.tenantId)}`]: { items: [] },
    [`GET /v1/metrics/tenants/${tenant.tenantId}/quotas`]: pendingCard === 'quota' ? () => pending : quota,
    [`GET /v1/tenants/${tenant.tenantId}/inventory`]: pendingCard === 'inventory' ? () => pending : inventory,
  })
  try {
    render(<MemoryRouter initialEntries={['/console/overview']}><App /></MemoryRouter>)
    const other = await screen.findByTestId(`console-tenant-${pendingCard === 'quota' ? 'inventory' : 'quota'}-summary`)
    await waitFor(() => expect(within(other).queryByRole('status')).not.toBeInTheDocument())
    expect(screen.getByRole('status', { name: en.loading[pendingCard] })).toBeVisible()
    finish(Response.json(pendingCard === 'quota' ? quota : inventory))
    await waitFor(() => expect(screen.queryByRole('status', { name: en.loading[pendingCard] })).not.toBeInTheDocument())
  } finally { requests.verify() }
})

test.each([
  ['quota', 403, 'tenant_developer'], ['quota', 500, 'superadmin'],
  ['inventory', 403, 'superadmin'], ['inventory', 500, 'superadmin'],
] as const)('a %s %s response preserves the successful card for %s', async (failedCard, status, role) => {
  await i18n.changeLanguage('en')
  login([role], [tenant.tenantId])
  const failure = () => Response.json({ code: 'UNAVAILABLE' }, { status })
  const requests = strictFetch({
    [`GET ${role === 'superadmin' ? tenantUrl : `/v1/tenants/${tenant.tenantId}`}`]: role === 'superadmin' ? { items: [tenant] } : tenant,
    [`GET ${workspaceUrl(tenant.tenantId)}`]: { items: [] },
    [`GET /v1/metrics/tenants/${tenant.tenantId}/quotas`]: failedCard === 'quota' ? failure : quota,
    [`GET /v1/tenants/${tenant.tenantId}/inventory`]: failedCard === 'inventory' ? failure : inventory,
  })
  try {
    render(<MemoryRouter initialEntries={['/console/overview']}><App /></MemoryRouter>)
    const failed = await screen.findByTestId(`console-tenant-${failedCard}-summary`)
    expect(await within(failed).findByRole('heading', { name: status === 403 ? en.noAccess.title : en.error.title })).toBeVisible()
    const successful = screen.getByTestId(`console-tenant-${failedCard === 'quota' ? 'inventory' : 'quota'}-summary`)
    if (failedCard === 'quota') {
      await waitFor(() => expect(within(successful).getAllByRole('definition').map((item) => item.textContent)).toEqual(['1', '2', '3', '4']))
    } else {
      expect(await within(successful).findByText('Nominal: 1')).toBeVisible()
      fireEvent.click(within(successful).getByRole('button', { name: en.quota.disclosure }))
      expect(await within(successful).findByText('Managed resources')).toBeVisible()
      expect(within(successful).getByText('Usage 5 · unlimited · GiB')).toBeVisible()
    }
  } finally { requests.verify() }
})

test('quota details format byte values and show unavailable usage without a meter', async () => {
  await i18n.changeLanguage('en')
  login(['superadmin'], [tenant.tenantId])
  const requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: [tenant] },
    [`GET ${workspaceUrl(tenant.tenantId)}`]: { items: [] },
    [`GET /v1/metrics/tenants/${tenant.tenantId}/quotas`]: { dimensions: [
      { dimensionId: 'max_storage_bytes', displayName: 'Storage', hardLimit: 5368709120, measuredValue: 1073741824, remainingToHardLimit: 4294967296, freshnessStatus: 'fresh' },
      { dimensionId: 'unknown', displayName: 'Unknown usage', hardLimit: 0, measuredValue: 0, remainingToHardLimit: 0, freshnessStatus: 'unavailable' },
    ] },
    [`GET /v1/tenants/${tenant.tenantId}/inventory`]: inventory,
  })
  try {
    render(<MemoryRouter initialEntries={['/console/overview']}><App /></MemoryRouter>)
    const card = await screen.findByTestId('console-tenant-quota-summary')
    expect(await within(card).findByText('Unavailable: 1')).toBeVisible()
    expect(within(card).getByText('Nominal: 1')).toBeVisible()
    expect(within(card).getByText('Blocked: 0')).toBeVisible()
    fireEvent.click(within(card).getByRole('button', { name: en.quota.disclosure }))
    expect(await within(card).findByText('Usage 1.0 GB / 5.0 GB · remaining 4.0 GB · utilization 20%')).toBeVisible()
    expect(within(card).getByText('Usage unavailable')).toBeVisible()
    expect(within(card).queryByRole('meter', { name: 'Unknown usage' })).not.toBeInTheDocument()
  } finally { requests.verify() }
})

test.each([
  ['superadmin', true], ['tenant_admin', true], ['workspace_developer', false],
  ['workspace_viewer', false], ['tenant_developer', false],
] as const)('%s overview sends only the reads advertised by the server', async (role, quotaAllowed) => {
  await i18n.changeLanguage('en')
  login([role], [tenant.tenantId])
  const scopedTenant = { ...tenant, consoleRights: { quota: quotaAllowed, inventory: true, operations: true, users: quotaAllowed } }
  const requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: [scopedTenant] },
    [`GET /v1/tenants/${tenant.tenantId}`]: scopedTenant,
    [`GET ${workspaceUrl(tenant.tenantId)}`]: { items: [] },
    [`GET /v1/tenants/${tenant.tenantId}/inventory`]: inventory,
    ...(quotaAllowed ? { [`GET /v1/metrics/tenants/${tenant.tenantId}/quotas`]: quota } : {}),
  })
  try {
    render(<MemoryRouter initialEntries={['/console/overview']}><App /></MemoryRouter>)
    await screen.findByTestId('console-tenant-inventory-summary')
    await waitFor(() => expect(screen.queryByRole('status', { name: en.loading.inventory })).not.toBeInTheDocument())
    expect(Boolean(screen.queryByTestId('console-tenant-quota-summary'))).toBe(quotaAllowed)
    expect(requests.mock.mock.calls.map(([url]) => url).sort()).toEqual([
      role === 'superadmin' ? tenantUrl : `/v1/tenants/${tenant.tenantId}`,
      workspaceUrl(tenant.tenantId), `/v1/tenants/${tenant.tenantId}/inventory`,
      ...(quotaAllowed ? [`/v1/metrics/tenants/${tenant.tenantId}/quotas`] : []),
    ].sort())
  } finally { requests.verify() }
})
