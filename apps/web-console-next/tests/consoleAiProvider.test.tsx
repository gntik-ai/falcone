import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import { buildConsoleSignupPolicyFixture, buildTenantCollectionFixture, buildWorkspaceCollectionFixture, buildWorkspaceFixture } from '@in-falcone/console-api/fixtures'
import { App } from '../src/App'
import { changeLocale } from '../src/i18n'
import { usageRoutes } from './ai-provider-support'
import { chooseOption, login, tenantUrl, workspaceUrl } from './shell-support'

const { workspaceId } = buildWorkspaceFixture()
const providerPath = `/v1/workspaces/${workspaceId}/llm-provider`
const secretsPath = `/v1/functions/workspaces/${workspaceId}/secrets`
const stored = { providerType: 'openai', endpoint: 'https://models.example.test/v1', secretRef: { workspaceSecret: 'model_key' }, allowedModels: ['model-a', 'model-b'], defaultModel: 'model-a' }

let provider: Record<string, unknown> | null
let refusal: { status: number; code: string } | null
let puts: unknown[]
let paths: string[]

beforeEach(async () => {
  await changeLocale('en')
  provider = null
  refusal = null
  puts = []
  paths = []
  const routes: Record<string, unknown> = {
    [tenantUrl]: buildTenantCollectionFixture(),
    '/v1/tenants/synthetic-tenant': buildTenantCollectionFixture().items[0],
    [workspaceUrl('synthetic-tenant')]: buildWorkspaceCollectionFixture(),
    '/v1/auth/signups/policy': buildConsoleSignupPolicyFixture(),
    [secretsPath]: { items: [{ secretName: 'model_key' }], page: { size: 25, nextCursor: 'next' } },
    [`${secretsPath}?page%5Bafter%5D=next`]: { items: [{ secretName: 'second_key' }], page: { size: 25 } },
    ...Object.fromEntries(Object.entries(usageRoutes(workspaceId)).map(([key, value]) => [key.slice('GET '.length), typeof value === 'function' ? null : value])),
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input)
    const method = init.method ?? 'GET'
    paths.push(`${method} ${path}`)
    if (path === providerPath && method === 'PUT') {
      const body = JSON.parse(String(init.body))
      puts.push(body)
      if (refusal) return Response.json({ code: refusal.code, message: 'raw server text' }, { status: refusal.status })
      provider = body
      return Response.json(body)
    }
    if (path === providerPath && method === 'GET') return provider ? Response.json(provider) : Response.json({ code: 'LLM_PROVIDER_NOT_FOUND' }, { status: 404 })
    return method === 'GET' && path in routes ? Response.json(routes[path]) : Response.json({ code: 'NOT_FOUND' }, { status: 404 })
  }))
})

function open(role = 'tenant_admin') {
  login([role], ['synthetic-tenant'], [workspaceId])
  return render(<MemoryRouter initialEntries={['/console/ai-provider']}><App /></MemoryRouter>)
}
const wait = { timeout: 5000 }
const endpointField = () => screen.findByRole('textbox', { name: 'Endpoint' }, wait)
const modelsField = () => screen.getByRole('textbox', { name: 'Allowed models' })
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save provider' }))

test('an admin saves a provider and sees it again after a reload, without any key field', async () => {
  const view = open()
  fireEvent.change(await endpointField(), { target: { value: stored.endpoint } })
  expect(screen.getByText('This workspace has no default provider yet.')).toBeVisible()
  await chooseOption(screen.getByRole('combobox', { name: 'Provider type' }), 'Anthropic')
  await chooseOption(screen.getByRole('combobox', { name: 'Workspace secret with the key' }), 'second_key')
  fireEvent.change(modelsField(), { target: { value: 'model-a\nmodel-b' } })
  await chooseOption(screen.getByRole('combobox', { name: 'Default model' }), 'model-b')
  expect(view.container.querySelector('input[type="password"]')).toBeNull()
  save()
  expect(await screen.findByText('AI provider saved.')).toBeVisible()
  expect(puts).toEqual([{ providerType: 'anthropic', endpoint: stored.endpoint, secretRef: { workspaceSecret: 'second_key' }, allowedModels: ['model-a', 'model-b'], defaultModel: 'model-b' }])

  view.unmount()
  open()
  expect(await screen.findByDisplayValue(stored.endpoint, {}, wait)).toBeVisible()
  expect(screen.getByRole('combobox', { name: 'Workspace secret with the key' })).toHaveTextContent('second_key')
  expect(screen.getByRole('combobox', { name: 'Default model' })).toHaveTextContent('model-b')
  expect(screen.getByRole('link', { name: 'Add a secret in Workspace secrets' })).toHaveAttribute('href', '/console/workspace-secrets')
})

test.each([
  [422, 'BYOK_WORKSPACE_SECRET_NOT_FOUND', /^Secret not found/],
  [400, 'BYOK_ENDPOINT_BLOCKED', /^Endpoint not allowed/],
])('a %s %s refusal is explained and keeps what was typed', async (status, code, text) => {
  provider = stored
  refusal = { status, code }
  open()
  fireEvent.change(await endpointField(), { target: { value: 'https://typed.example.test' } })
  fireEvent.change(modelsField(), { target: { value: 'model-a\ntyped-model' } })
  save()
  expect(await screen.findByText(text)).toBeVisible()
  expect(screen.queryByText('raw server text')).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Endpoint' })).toHaveValue('https://typed.example.test')
  expect(modelsField()).toHaveValue('model-a\ntyped-model')
})

test('an endpoint without https is not sent and takes focus', async () => {
  provider = stored
  open()
  const endpoint = await endpointField()
  fireEvent.change(endpoint, { target: { value: 'http://models.example.test' } })
  save()
  expect(await screen.findByText('Enter an address that starts with https://.')).toBeVisible()
  expect(endpoint).toHaveFocus()
  expect(puts).toEqual([])
})

test.each(['platform_auditor', 'service_account'])('%s neither sees the page nor reads anything', async (role) => {
  open(role)
  expect(await screen.findByRole('heading', { name: 'No access to the AI provider' }, wait)).toBeVisible()
  expect(screen.queryByRole('link', { name: 'AI provider' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save provider' })).toBeNull()
  await waitFor(() => expect(paths.some((path) => path.includes('llm-'))).toBe(false))
})

test('the page is in Spanish when the console is', async () => {
  await changeLocale('es')
  provider = stored
  open('superadmin')
  expect(await screen.findByRole('heading', { level: 1, name: 'Proveedor de IA' }, wait)).toBeVisible()
  expect(await screen.findByRole('button', { name: 'Guardar proveedor' }, wait)).toBeVisible()
})
