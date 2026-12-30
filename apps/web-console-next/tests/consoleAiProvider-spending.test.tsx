import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { buildConsoleSignupPolicyFixture, buildTenantCollectionFixture, buildWorkspaceCollectionFixture, buildWorkspaceFixture } from '@in-falcone/console-api/fixtures'
import { App } from '../src/App'
import { changeLocale } from '../src/i18n'
import en from '../src/locales/en/pages.console-ai-provider-page.json'
import es from '../src/locales/es/pages.console-ai-provider-page.json'
import { amountText, formatAmount, monthBounds, parseAmount } from '../src/pages/consoleAiProvider/amounts'
import { chooseOption, login, tenantUrl, workspaceUrl } from './shell-support'

// Issue #2417: spending, limit, prices and connections of a workspace.
const { workspaceId } = buildWorkspaceFixture()
const base = `/v1/workspaces/${workspaceId}`
const flows = `/v1/flows/workspaces/${workspaceId}/flows`
const main = { connectionId: 'default', displayName: null, isDefault: true, providerType: 'openai', endpoint: 'https://models.example.test/v1/chat/completions', secretRef: { workspaceSecret: 'model_key' }, allowedModels: ['priced-model', 'unpriced-model'], defaultModel: 'priced-model' }
const second = { connectionId: 'second', displayName: 'Second', isDefault: false, providerType: 'anthropic', endpoint: 'https://other.example.test/v1/messages', secretRef: { workspaceSecret: 'other_key' }, allowedModels: ['claude-model'], defaultModel: 'claude-model' }
type Connection = typeof main | (Omit<typeof second, 'displayName'> & { displayName: string | null })

let connections: Connection[]
let budget: { currency: string; limitMicros: string; period: string } | null
let spent: string[]
let ledgerCurrency: string | null
let writes: { method: string; path: string; body?: Record<string, unknown> }[]
let requests: string[]
let flowsFail: boolean
// While set, reads of the connections wait for it, as on a slow network.
let held: Promise<void> | null

beforeEach(() => {
  connections = [main, second]
  budget = null
  spent = []
  ledgerCurrency = null
  writes = []
  requests = []
  flowsFail = false
  held = null
  const step = (connectionId?: string) => ({ nodes: [{ id: 'all', type: 'sequence', steps: ['ask'] }, { id: 'ask', type: 'task', taskType: 'llm.complete', input: { model: 'm', ...(connectionId ? { connectionId } : {}) } }] })
  const reads: Record<string, unknown> = {
    [tenantUrl]: buildTenantCollectionFixture(),
    '/v1/tenants/synthetic-tenant': buildTenantCollectionFixture().items[0],
    [workspaceUrl('synthetic-tenant')]: buildWorkspaceCollectionFixture(),
    '/v1/auth/signups/policy': buildConsoleSignupPolicyFixture(),
    [`/v1/functions/workspaces/${workspaceId}/secrets`]: { items: [{ secretName: 'model_key' }, { secretName: 'other_key' }], page: { size: 25 } },
    [flows]: { items: [{ flowId: 'f1', name: 'Uses second', publishedVersion: null }, { flowId: 'f2', name: 'Published uses second', publishedVersion: 3 }, { flowId: 'f3', name: 'Uses default', publishedVersion: null }] },
    [`${flows}/f1`]: { definition: step('second') },
    [`${flows}/f2`]: { definition: step() },
    [`${flows}/f2/versions/3`]: { definition: step('second') },
    [`${flows}/f3`]: { definition: step() },
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://console.example.test')
    const path = url.pathname
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    requests.push(`${method} ${path}`)
    if (method !== 'GET') writes.push({ method, path, body })
    if (held && method === 'GET' && (path === `${base}/llm-provider` || path === `${base}/llm-providers`)) await held
    if (flowsFail && path.startsWith(flows)) return Response.json({ code: 'FLOWS_DISABLED' }, { status: 501 })
    if (path === `${base}/llm-usage/budget`) {
      if (method === 'PUT') { budget = body; ledgerCurrency = body.currency }
      if (method === 'DELETE') { budget = null; return Response.json({ removed: true }) }
      return Response.json(budget)
    }
    if (path === `${base}/llm-usage/prices`) return Response.json({ currency: ledgerCurrency, catalogCurrency: 'USD', entries: [{ providerType: 'openai', model: 'priced-model', mode: 'sync', input_micros_per_mtok: 150000, output_micros_per_mtok: 3 }] })
    if (path === `${base}/llm-usage/summary`) {
      expect([url.searchParams.get('from'), url.searchParams.get('to')]).toEqual([monthBounds().from.toISOString(), monthBounds().to.toISOString()])
      return Response.json({ items: spent.map((cost) => ({ costMicros: { USD: cost } })) })
    }
    if (path === `${base}/llm-providers`) {
      if (method === 'POST') connections = [...connections, { isDefault: false, ...body }]
      return Response.json(method === 'POST' ? body : { items: connections }, { status: method === 'POST' ? 201 : 200 })
    }
    if (path.startsWith(`${base}/llm-providers/`)) {
      const id = path.split('/').at(-1)
      if (method === 'DELETE') { connections = connections.filter((item) => item.connectionId !== id); return Response.json({ removed: true }) }
      connections = connections.map((item) => item.connectionId === id ? { ...item, ...body } : body.isDefault ? { ...item, isDefault: false } : item)
      return Response.json(connections.find((item) => item.connectionId === id))
    }
    if (path === `${base}/llm-provider`) {
      const current = connections.find((item) => item.isDefault)
      return current ? Response.json(current) : Response.json({ code: 'LLM_PROVIDER_NOT_FOUND' }, { status: 404 })
    }
    const key = String(input) in reads ? String(input) : path
    return key in reads ? Response.json(reads[key]) : Response.json({ code: 'NOT_FOUND' }, { status: 404 })
  }))
})

const wait = { timeout: 5000 }
function open(role = 'tenant_admin') {
  login([role], ['synthetic-tenant'], [workspaceId])
  return render(<MemoryRouter initialEntries={['/console/ai-provider']}><App /></MemoryRouter>)
}
const fill = (copy: string) => (values: Record<string, string>) => Object.entries(values).reduce((text, [key, value]) => text.replace(`{${key}}`, value), copy)
const spending = () => screen.findByTestId('ai-spending', {}, wait)
const shown = async (name: string) => (await screen.findByTestId(`ai-spending-${name}`, {}, wait)).querySelector('dd')!.textContent
const row = (name: string) => screen.findByRole('listitem', { name }, wait)

test('amounts keep sub-cent values and refuse ambiguous text', () => {
  expect(formatAmount('1500', 'USD', 'en')).toBe('0.0015 USD')
  expect(formatAmount('1', 'USD', 'es')).toBe('0,000001 USD')
  expect(formatAmount('0', 'EUR', 'es')).toBe('0,00 EUR')
  expect(formatAmount('12500000000', 'USD', 'en')).toBe('12,500.00 USD')
  expect(amountText('1500', 'es')).toBe('0,0015')
  expect(parseAmount('0', 'en')).toBe('0')
  expect(parseAmount('0.000001', 'en')).toBe('1')
  expect(parseAmount('0,0015', 'es')).toBe('1500')
  expect(parseAmount('0.5', 'es')).toBe('500000')
  for (const [text, locale] of [['1,000', 'en'], ['1.000', 'es'], ['-1', 'en'], ['0.0000001', 'en'], ['', 'en'], ['1e3', 'en']]) expect(parseAmount(text, locale)).toBeNull()
  expect(monthBounds(new Date('2026-12-31T23:59:59Z')).to.toISOString()).toBe('2027-01-01T00:00:00.000Z')
})

describe.each([['en', en, '0.0015 USD', '0.15 USD', '0.000003 USD', '0.00 USD', '0.0025'], ['es', es, '0,0015 USD', '0,15 USD', '0,000003 USD', '0,00 USD', '0,0025']] as const)('in %s', (locale, copy, subCent, inputPrice, outputPrice, zero, typed) => {
  beforeEach(async () => { await changeLocale(locale) })

  test('shows the spending of this month, the limit and when the month ends', async () => {
    spent = ['1000', '500']
    open()
    expect(await shown('spent')).toBe(subCent)
    expect(await shown('limit')).toBe(copy.spending.noLimit)
    expect(await shown('monthEnds')).toContain(String(monthBounds().to.getUTCFullYear()))
    expect(await shown('monthEnds')).toMatch(/00:00.*UTC$/)
    expect(within(await spending()).getByText(copy.spending.checkedBefore)).toBeVisible()
    expect(within(await spending()).queryByRole('button', { name: copy.spending.remove })).toBeNull()
  })

  test('sets a sub-cent limit and a limit of 0, and removes it', async () => {
    open()
    const section = await spending()
    const amount = await within(section).findByRole('textbox', { name: copy.spending.amount }, wait)
    const save = () => fireEvent.click(within(section).getByRole('button', { name: copy.spending.save }))

    fireEvent.change(amount, { target: { value: typed } })
    save()
    await waitFor(async () => expect(await shown('limit')).toBe(locale === 'en' ? '0.0025 USD' : '0,0025 USD'), wait)
    expect(writes.at(-1)).toEqual({ method: 'PUT', path: `${base}/llm-usage/budget`, body: { currency: 'USD', limitMicros: '2500', period: 'month' } })
    expect(within(section).getByText(copy.spending.saved)).toBeVisible()

    fireEvent.change(within(section).getByRole('textbox', { name: copy.spending.amount }), { target: { value: '0' } })
    save()
    await waitFor(async () => expect(await shown('limit')).toBe(zero), wait)
    expect(writes.at(-1)?.body?.limitMicros).toBe('0')
    expect(within(section).getByText(copy.spending.zeroLimit)).toBeVisible()
    expect(within(section).getByRole('textbox', { name: copy.spending.currency })).toHaveAttribute('readonly')

    fireEvent.click(within(section).getByRole('button', { name: copy.spending.remove }))
    await waitFor(async () => expect(await shown('limit')).toBe(copy.spending.noLimit), wait)
    expect(writes.at(-1)?.method).toBe('DELETE')
  })

  test('refuses a negative amount without sending it', async () => {
    open()
    const section = await spending()
    fireEvent.change(await within(section).findByRole('textbox', { name: copy.spending.amount }, wait), { target: { value: '-1' } })
    fireEvent.click(within(section).getByRole('button', { name: copy.spending.save }))
    expect(within(section).getByText(copy.validation.amount)).toBeVisible()
    expect(writes).toEqual([])
  })

  test('shows the prices of the allowed models and marks the one without a price', async () => {
    open()
    const section = await screen.findByTestId('ai-prices', {}, wait)
    const priced = (await within(section).findByText('priced-model', {}, wait)).closest('tr')!
    expect(priced).toHaveTextContent(inputPrice)
    expect(priced).toHaveTextContent(outputPrice)
    expect(priced).not.toHaveTextContent(copy.prices.missing)
    const unpriced = within(section).getByText('unpriced-model').closest('tr')!
    expect(unpriced).toHaveTextContent(copy.prices.missing)
    expect(unpriced).toHaveTextContent(copy.prices.missingEffect)
  })

  test('lists the connections and adds one with the name of a secret only', async () => {
    const view = open()
    expect(await row('Second')).toHaveTextContent('other_key')
    expect(await row('default')).toHaveTextContent(copy.connections.default)
    fireEvent.click(screen.getByRole('button', { name: copy.connections.add }))
    fireEvent.change(screen.getByRole('textbox', { name: copy.fields.connectionId }), { target: { value: 'third' } })
    fireEvent.change(screen.getByRole('textbox', { name: copy.fields.name }), { target: { value: 'Third' } })
    await chooseOption(screen.getByRole('combobox', { name: copy.fields.providerType }), copy.providerTypes.openai)
    fireEvent.change(screen.getByRole('textbox', { name: copy.fields.endpoint }), { target: { value: main.endpoint } })
    await chooseOption(screen.getByRole('combobox', { name: copy.fields.secret }), 'model_key')
    fireEvent.change(screen.getByRole('textbox', { name: copy.fields.models }), { target: { value: 'm1' } })
    await chooseOption(screen.getByRole('combobox', { name: copy.fields.defaultModel }), 'm1')
    expect(view.container.querySelector('input[type="password"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: copy.connections.save }))
    expect(await row('Third')).toBeVisible()
    expect(writes).toEqual([{ method: 'POST', path: `${base}/llm-providers`, body: { connectionId: 'third', displayName: 'Third', providerType: 'openai', endpoint: main.endpoint, secretRef: { workspaceSecret: 'model_key' }, allowedModels: ['m1'], defaultModel: 'm1' } }])
  })

  test('changes a connection and makes one the default', async () => {
    open()
    fireEvent.click(within(await row('Second')).getByRole('button', { name: fill(copy.connections.changeNamed)({ name: 'Second' }) }))
    fireEvent.change(screen.getByRole('textbox', { name: copy.fields.name }), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: copy.connections.save }))
    const renamed = await row('Renamed')
    expect(writes.at(-1)).toMatchObject({ method: 'PUT', path: `${base}/llm-providers/second`, body: { displayName: 'Renamed', secretRef: { workspaceSecret: 'other_key' } } })

    fireEvent.click(within(renamed).getByRole('button', { name: fill(copy.connections.makeDefaultNamed)({ name: 'Renamed' }) }))
    expect(await screen.findByText(fill(copy.connections.defaultChanged)({ name: 'Renamed' }), {}, wait)).toBeVisible()
    expect(writes.at(-1)).toMatchObject({ method: 'PUT', path: `${base}/llm-providers/second`, body: { isDefault: true, endpoint: second.endpoint, secretRef: second.secretRef, allowedModels: second.allowedModels } })
    await waitFor(async () => expect(await row('Renamed')).toHaveTextContent(copy.connections.default), wait)
  })

  test('the default form waits for the new default, and saving it keeps that connection', async () => {
    open()
    const endpoint = () => screen.queryByRole('textbox', { name: copy.fields.endpoint })
    await row('Second')
    await waitFor(() => expect(endpoint()).toHaveValue(main.endpoint), wait)
    let release = () => {}
    held = new Promise<void>((resolve) => { release = resolve })
    const button = () => screen.getByRole('button', { name: fill(copy.connections.makeDefaultNamed)({ name: 'Second' }) })
    fireEvent.click(button())
    expect(await screen.findByText(fill(copy.connections.defaultChanged)({ name: 'Second' }), {}, wait)).toBeVisible()
    // Nothing to save, and no stale row to act on, until the new default has been read.
    expect(endpoint()).toBeNull()
    expect(screen.queryByRole('button', { name: copy.save })).toBeNull()
    expect(button()).toBeDisabled()
    release()
    await waitFor(() => expect(endpoint()).toHaveValue(second.endpoint), wait)
    fireEvent.click(screen.getByRole('button', { name: copy.save }))
    expect(await screen.findByText(copy.saved, {}, wait)).toBeVisible()
    expect(writes.at(-1)).toEqual({ method: 'PUT', path: `${base}/llm-provider`, body: { providerType: second.providerType, endpoint: second.endpoint, secretRef: second.secretRef, allowedModels: second.allowedModels, defaultModel: second.defaultModel } })
  })

  test('asks before removing and names the flows that use the connection', async () => {
    open()
    fireEvent.click(within(await row('Second')).getByRole('button', { name: fill(copy.connections.removeNamed)({ name: 'Second' }) }))
    const dialog = await screen.findByRole('alertdialog', {}, wait)
    const names = new Intl.ListFormat(locale, { type: 'conjunction' }).format(['Uses second', 'Published uses second'])
    await waitFor(() => expect(dialog).toHaveTextContent(fill(copy.connections.flowsUsing)({ flows: names })), wait)
    expect(dialog).not.toHaveTextContent('Uses default')
    expect(writes).toEqual([])
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Second' } })
    fireEvent.click(within(dialog).getByRole('button', { name: copy.connections.remove }))
    expect(await screen.findByText(fill(copy.connections.removed)({ name: 'Second' }), {}, wait)).toBeVisible()
    expect(writes).toEqual([{ method: 'DELETE', path: `${base}/llm-providers/second`, body: undefined }])
    expect(screen.queryByRole('listitem', { name: 'Second' })).toBeNull()
  })

  test('removing the default warns, counts steps without a connection, and says when flows cannot be read', async () => {
    const view = open()
    const ask = async () => fireEvent.click(within(await row('default')).getByRole('button', { name: fill(copy.connections.removeNamed)({ name: 'default' }) }))
    await ask()
    const dialog = await screen.findByRole('alertdialog', {}, wait)
    expect(dialog).toHaveTextContent(copy.connections.removeDefault)
    await waitFor(() => expect(dialog).toHaveTextContent('Uses default'), wait)
    view.unmount()
    flowsFail = true
    open()
    await ask()
    await waitFor(async () => expect(await screen.findByRole('alertdialog', {}, wait)).toHaveTextContent(copy.connections.flowsUnknown), wait)
  })

  test.each(['tenant_developer', 'tenant_viewer', 'workspace_viewer'])('%s reads the numbers and gets no form', async (role) => {
    spent = ['1500']
    budget = { currency: 'USD', limitMicros: '2000', period: 'month' }
    const view = open(role)
    expect(await shown('spent')).toBe(subCent)
    expect(await row('Second')).toBeVisible()
    expect(await screen.findByText('unpriced-model', {}, wait)).toBeVisible()
    expect(view.container.querySelector('[data-testid="console-ai-provider-page"] form')).toBeNull()
    expect(screen.queryByRole('textbox', { name: copy.fields.endpoint })).toBeNull()
    for (const name of [copy.spending.save, copy.spending.remove, copy.connections.add]) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(screen.queryByRole('button', { name: fill(copy.connections.removeNamed)({ name: 'Second' }) })).toBeNull()
    expect(requests.some((request) => request.endsWith('/secrets'))).toBe(false)
  })
})
