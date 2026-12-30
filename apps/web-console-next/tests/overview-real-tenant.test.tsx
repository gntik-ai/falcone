import { render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test } from 'vitest'
import { App } from '../src/App'
import i18n from '../src/i18n'
import inventoryFixture from './fixtures/overview-inventory.json'
import en from '../src/locales/en/pages.console-overview-page.json'
import { login, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

test('Overview shows quota posture and resource counts for a populated organization using the real tenant response shape', async () => {
  await i18n.changeLanguage('en')
  login(['superadmin'], ['synthetic-tenant'])
  // tenantOut in apps/control-plane/b-handlers.mjs retains the row columns and
  // adds these aliases, but does not embed quotaProfile or inventorySummary.
  const tenant = {
    id: 'synthetic-tenant', display_name: 'Populated organization', slug: 'populated',
    status: 'active', iam_realm: 'synthetic-realm', tenantId: 'synthetic-tenant',
    displayName: 'Populated organization', state: 'active', iamRealm: 'synthetic-realm',
    identityContext: { consoleUserRealm: 'synthetic-realm' },
  }
  const workspace = {
    workspaceId: 'synthetic-workspace', tenantId: tenant.tenantId,
    displayName: 'Production', slug: 'production', state: 'active',
  }
  // All requests are intercepted; this test never contacts a server.
  const requests = strictFetch({
    [`GET ${tenantUrl}`]: { items: [tenant] },
    [`GET ${workspaceUrl(tenant.tenantId)}`]: { items: [workspace] },
    [`GET /v1/metrics/tenants/${tenant.tenantId}/quotas`]: {
      evaluatedAt: '2026-12-22T00:00:00Z', hardLimitBreaches: [],
      dimensions: [{ dimensionId: 'workspaces', displayName: 'Workspaces',
        policyMode: 'enforced', hardLimit: 10, measuredValue: 1,
        remainingToHardLimit: 9, freshnessStatus: 'fresh' }],
    },
    [`GET /v1/metrics/tenants/${tenant.tenantId}/overview`]: {
      generatedAt: '2026-12-22T00:00:00Z', overallPosture: 'nominal', hardLimitDimensions: [],
    },
    [`GET /v1/tenants/${tenant.tenantId}/inventory`]: inventoryFixture,
  })

  try {
    render(<MemoryRouter initialEntries={['/console/overview']}><App /></MemoryRouter>)
    const quota = await screen.findByTestId('console-tenant-quota-summary')
    const inventory = await screen.findByTestId('console-tenant-inventory-summary')

    await waitFor(() => {
      expect(within(quota).queryByRole('heading', { name: en.empty.quota.title }),
        'An organization with quota data must not show "No quota summary"').not.toBeInTheDocument()
      expect(within(inventory).queryByRole('heading', { name: en.empty.inventory.title }),
        'An organization with resources must not show "No inventory"').not.toBeInTheDocument()
      expect(within(quota).getByText(en.quota.total.nominal.replace('{total}', '1'))).toBeVisible()
      expect(within(inventory).getAllByRole('definition').map((item) => item.textContent))
        .toEqual(['1', '2', '3', '4'])
    })
  } finally {
    requests.verify()
  }
})
