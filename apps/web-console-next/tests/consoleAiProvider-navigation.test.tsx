import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { buildConsoleSignupPolicyFixture, buildTenantCollectionFixture, buildWorkspaceCollectionFixture, buildWorkspaceFixture } from '@in-falcone/console-api/fixtures'
import { App } from '../src/App'
import { changeLocale } from '../src/i18n'
import { usageRoutes } from './ai-provider-support'
import { login, tenantUrl, workspaceUrl } from './shell-support'

// Issue #2365: the API can configure a workspace's AI provider, but no console page does.
const { workspaceId } = buildWorkspaceFixture()
const provider = {
  workspaceId,
  tenantId: 'synthetic-tenant',
  connectionId: 'default',
  providerType: 'openai',
  endpoint: 'https://models.example.test/v1',
  secretRef: 'model_provider_key',
  allowedModels: ['synthetic-model'],
  defaultModel: 'synthetic-model',
}

// In-memory answers only; anything the page asks for beyond these is a 404.
function serve() {
  const routes: Record<string, unknown> = {
    [tenantUrl]: buildTenantCollectionFixture(),
    '/v1/tenants/synthetic-tenant': buildTenantCollectionFixture().items[0],
    [workspaceUrl('synthetic-tenant')]: buildWorkspaceCollectionFixture(),
    '/v1/auth/signups/policy': buildConsoleSignupPolicyFixture(),
    [`/v1/functions/workspaces/${workspaceId}/secrets`]: { items: [{ secretName: provider.secretRef }], page: { size: 25 } },
    [`/v1/workspaces/${workspaceId}/llm-provider`]: provider,
    ...Object.fromEntries(Object.entries(usageRoutes(workspaceId)).map(([key, value]) => [key.slice('GET '.length), typeof value === 'function' ? null : value])),
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input)
    return (init.method ?? 'GET') === 'GET' && path in routes
      ? Response.json(routes[path])
      : Response.json({ code: 'NOT_FOUND' }, { status: 404 })
  }))
}

test('a tenant owner opens AI provider from the navigation and sees the saved default provider', async () => {
  await changeLocale('en')
  login(['tenant_owner'], ['synthetic-tenant'], [workspaceId])
  serve()
  render(<MemoryRouter initialEntries={['/console/profile']}><App /></MemoryRouter>)

  // The neighbouring destination proves that the navigation has rendered for this role.
  expect(await screen.findByRole('link', { name: /Workspace secrets/ }, { timeout: 5000 })).toBeVisible()
  const link = screen.queryByRole('link', { name: /AI provider/i })
  expect(link, 'the console navigation has no "AI provider" entry next to Workspace secrets').not.toBeNull()

  fireEvent.click(link!)
  expect(await screen.findByRole('heading', { level: 1, name: /AI provider/i }, { timeout: 5000 })).toBeVisible()
  expect(await screen.findByDisplayValue(provider.endpoint, {}, { timeout: 5000 })).toBeVisible()
})
