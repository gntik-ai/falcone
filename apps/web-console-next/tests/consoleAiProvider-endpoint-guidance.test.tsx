import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test } from 'vitest'
import { buildConsoleSignupPolicyFixture, buildTenantCollectionFixture, buildWorkspaceCollectionFixture, buildWorkspaceFixture } from '@in-falcone/console-api/fixtures'
import { App } from '../src/App'
import { changeLocale } from '../src/i18n'
import { usageRoutes } from './ai-provider-support'
import { chooseOption, login, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

test('OpenAI-compatible endpoint help names /chat/completions while a base address can still be saved unchanged', async () => {
  await changeLocale('en')
  const { workspaceId } = buildWorkspaceFixture()
  const providerPath = `/v1/workspaces/${workspaceId}/llm-provider`
  const endpoint = 'https://openrouter.ai/api/v1'
  const savedBodies: unknown[] = []
  const requests = strictFetch({
    ...usageRoutes(workspaceId),
    [`GET ${tenantUrl}`]: buildTenantCollectionFixture(),
    'GET /v1/tenants/synthetic-tenant': buildTenantCollectionFixture().items[0],
    [`GET ${workspaceUrl('synthetic-tenant')}`]: buildWorkspaceCollectionFixture(),
    'GET /v1/auth/signups/policy': buildConsoleSignupPolicyFixture(),
    [`GET /v1/functions/workspaces/${workspaceId}/secrets`]: { items: [{ secretName: 'model_key' }], page: { size: 25 } },
    [`GET ${providerPath}`]: () => Response.json({ code: 'LLM_PROVIDER_NOT_FOUND' }, { status: 404 }),
    [`PUT ${providerPath}`]: (init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      savedBodies.push(body)
      return Response.json(body)
    },
  })
  login(['tenant_admin'], ['synthetic-tenant'], [workspaceId])
  render(<MemoryRouter initialEntries={['/console/ai-provider']}><App /></MemoryRouter>)

  const endpointInput = await screen.findByRole('textbox', { name: 'Endpoint' })
  await chooseOption(screen.getByRole('combobox', { name: 'Provider type' }), 'OpenAI-compatible')
  fireEvent.change(endpointInput, { target: { value: endpoint } })
  await chooseOption(screen.getByRole('combobox', { name: 'Workspace secret with the key' }), 'model_key')
  fireEvent.change(screen.getByRole('textbox', { name: 'Allowed models' }), { target: { value: 'model-a' } })
  await chooseOption(screen.getByRole('combobox', { name: 'Default model' }), 'model-a')
  fireEvent.click(screen.getByRole('button', { name: 'Save provider' }))

  expect(await screen.findByText('AI provider saved.')).toBeVisible()
  expect(savedBodies).toEqual([{
    providerType: 'openai-compatible', endpoint,
    secretRef: { workspaceSecret: 'model_key' },
    allowedModels: ['model-a'], defaultModel: 'model-a',
  }])
  expect(endpointInput).toHaveValue(endpoint)
  requests.verify()
  expect(endpointInput).toHaveAccessibleDescription(/\/chat\/completions/)
})
