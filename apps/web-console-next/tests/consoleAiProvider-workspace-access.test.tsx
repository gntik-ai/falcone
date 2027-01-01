import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test } from 'vitest'
import { buildConsoleSignupPolicyFixture, buildTenantCollectionFixture, buildWorkspaceCollectionFixture, buildWorkspaceFixture } from '@in-falcone/console-api/fixtures'
import { App } from '../src/App'
import { changeLocale } from '../src/i18n'
import enAccess from '../src/locales/en/workspace-access.json'
import esAccess from '../src/locales/es/workspace-access.json'
import enPage from '../src/locales/en/pages.console-ai-provider-page.json'
import esPage from '../src/locales/es/pages.console-ai-provider-page.json'
import { login, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

test('AI provider explains a refused read without a workspace role in English and Spanish, while a workspace member can retry', async () => {
  const { workspaceId } = buildWorkspaceFixture()
  const providerPath = `/v1/workspaces/${workspaceId}/llm-provider`
  for (const [locale, access, page] of [['en', enAccess, enPage], ['es', esAccess, esPage]] as const) {
    for (const hasWorkspaceRole of [true, false]) {
      await changeLocale(locale)
      login(['tenant_developer'], ['synthetic-tenant'], hasWorkspaceRole ? [workspaceId] : [])
      const requests = strictFetch({
        [`GET ${tenantUrl}`]: buildTenantCollectionFixture(),
        'GET /v1/tenants/synthetic-tenant': buildTenantCollectionFixture().items[0],
        [`GET ${workspaceUrl('synthetic-tenant')}`]: buildWorkspaceCollectionFixture(),
        'GET /v1/auth/signups/policy': buildConsoleSignupPolicyFixture(),
        [`GET ${providerPath}`]: () => Response.json({ code: 'FORBIDDEN', message: 'Workspace read refused' }, { status: 403 }),
        [`GET /v1/workspaces/${workspaceId}/llm-providers`]: { items: [] },
      })
      const view = render(<MemoryRouter initialEntries={['/console/ai-provider']}><App /></MemoryRouter>)
      try {
        await waitFor(() => expect(requests.mock.mock.calls.some(([path]) => path === providerPath)).toBe(true))
        // Wait for the refused read to settle before checking either failure presentation.
        await waitFor(() => expect(screen.queryByRole('heading', { level: 2 })).not.toBeNull())
        expect(screen.getByRole('heading', { level: 1, name: page.title })).toBeVisible()
        expect(screen.getByText(page.description)).toBeVisible()
        if (hasWorkspaceRole) {
          expect(screen.getByRole('button', { name: page.errorPanel.retry })).toBeVisible()
          expect(screen.queryByText(access.description)).not.toBeInTheDocument()
        } else {
          expect.soft(screen.queryByRole('heading', { level: 2, name: access.title }), `${locale}: a user without a workspace role sees the shared No access heading`).toBeVisible()
          expect.soft(screen.queryByText(access.description), `${locale}: explain how an organization owner or administrator can grant a role`).toBeVisible()
          expect.soft(screen.queryByRole('button', { name: page.errorPanel.retry }), `${locale}: a refused workspace read without a role has no Retry action`).not.toBeInTheDocument()
        }
        requests.verify()
      } finally {
        view.unmount()
      }
    }
  }
})
