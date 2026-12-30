import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test } from 'vitest'
import { buildConsoleSignupPolicyFixture, buildTenantCollectionFixture, buildWorkspaceCollectionFixture, buildWorkspaceFixture } from '@in-falcone/console-api/fixtures'
import { App } from '../src/App'
import { changeLocale } from '../src/i18n'
import { usageRoutes } from './ai-provider-support'
import { chooseOption, login, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

test('endpoint guidance follows every provider and only hints for unexpected paths', async () => {
  await changeLocale('en')
  const { workspaceId } = buildWorkspaceFixture()
  const providerPath = `/v1/workspaces/${workspaceId}/llm-provider`
  const endpoint = 'https://openrouter.ai/api/v1'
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
      return Response.json(body)
    },
  })
  login(['tenant_admin'], ['synthetic-tenant'], [workspaceId])
  render(<MemoryRouter initialEntries={['/console/ai-provider']}><App /></MemoryRouter>)

  const endpointInput = await screen.findByRole('textbox', { name: 'Endpoint' })
  for (const [label, ending] of [
    ['OpenAI', '/chat/completions'],
    ['OpenAI-compatible', '/chat/completions'],
    ['OpenAI Responses', '/v1/responses'],
    ['Anthropic', '/v1/messages'],
    ['Google Gemini', '/models'],
  ]) {
    await chooseOption(screen.getByRole('combobox', { name: 'Provider type' }), label)
    fireEvent.change(endpointInput, { target: { value: endpoint } })
    expect(endpointInput).toHaveAccessibleDescription(expect.stringContaining(ending))
    const hint = screen.getByText(/^Expected ending:/)
    expect(hint).toBeVisible()
    expect(hint).toHaveTextContent(ending)
    expect(endpointInput.parentElement).toContainElement(hint)
    expect(endpointInput).not.toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(endpointInput, { target: { value: `https://models.example.test${ending}` } })
    expect(screen.queryByText(/^Expected ending:/)).toBeNull()
    expect(endpointInput).toHaveAccessibleDescription(expect.stringContaining(ending))
  }
  expect(screen.getByText(/The server adds the model name/)).toBeVisible()
  requests.verify()
})
