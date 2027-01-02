import frozenHistory from './frozen-legacy/flow-history.json'
import { StrictMode, useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import ConsoleFlowHistoryPage from '../src/pages/consoleFlowHistory'
import { emptyFilters, executionsPath, historyDateInput, listExecutions } from '../src/pages/consoleFlowHistory/api'
import { firstPage, lastPage, executionId, historyPath, historyResponse } from './parity/pages/console-flow-history-page.manifest'
import { login, strictFetch } from './shell-support'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-flow-history-page.json'
import en from '../src/locales/en/pages.console-flow-history-page.json'
import { readConsoleShellSession } from '@in-falcone/console-api/session'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
// @ts-expect-error Browser helpers intentionally use native JavaScript modules.
import { installSession } from './browser-session.mjs'
// @ts-expect-error Browser helpers intentionally use native JavaScript modules.
import { seedHistoryPrincipal } from './parity/pages/console-flow-history-page.session.mjs'

const context = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
let canCreate = true
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions([canCreate ? 'superadmin' : 'tenant_viewer']) }))
let requests: ReturnType<typeof strictFetch>
const path = (filters = {}, token?: string) => executionsPath('synthetic-workspace', 'f1', { ...emptyFilters, ...filters }, token)
const calls = () => requests.mock.mock.calls.filter(([url]) => String(url).includes('/executions') || !String(url).includes('/flows/f1')).map(([url, options]) => ({ url: String(url), method: options?.method, body: options?.body }))
function setup(routes: Record<string, unknown> = {}) {
  requests = strictFetch({ [`GET ${historyPath.replace('/executions', '')}`]: { flowId: 'f1', name: 'Readable flow', nativeFlow: false }, [`GET ${historyPath}`]: firstPage, ...routes })
}
function open(state?: unknown, route = '/console/flows/f1/runs') {
  return render(<StrictMode><MemoryRouter initialEntries={[{ pathname: route.split('?')[0], search: route.includes('?') ? route.slice(route.indexOf('?')) : '', state }]}><Routes>
    <Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} />
    <Route path="/missing" element={<ConsoleFlowHistoryPage />} />
  </Routes></MemoryRouter></StrictMode>)
}
async function ready(id = executionId) { await screen.findByTitle(id) }
async function select(label: string, option: string) {
  const control = screen.getByRole('combobox', { name: label })
  control.focus(); fireEvent.click(control)
  const item = await screen.findByRole('option', { name: option })
  fireEvent.pointerDown(item); fireEvent.click(item)
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}
beforeEach(() => {
  login(); canCreate = true
  context.value = { activeWorkspaceId: 'synthetic-workspace', loading: false, error: null, workspaces: [], selectWorkspace: vi.fn(), reloadTenants: vi.fn() }
})
afterEach(() => requests?.verify())

test.each(['before', 'after'])('browser principal overrides survive harness seeding %s their registration', (order) => {
  const key = 'in-falcone.console-shell-session'
  const readyState = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
  const seed = () => { login(['superadmin'], ['synthetic-tenant'], ['synthetic-workspace']) }
  if (order === 'before') seed()
  seedHistoryPrincipal({ workspaceIds: ['synthetic-workspace', 'synthetic-other'], platformRoles: ['tenant_viewer'] })
  if (order === 'after') seed()
  expect(JSON.parse(sessionStorage.getItem(key)!).principal.workspaceIds).toEqual(['synthetic-workspace'])
  readyState.mockReturnValue('interactive')
  document.dispatchEvent(new Event('readystatechange'))
  const principal = JSON.parse(sessionStorage.getItem(key)!).principal
  expect(principal.workspaceIds).toEqual(['synthetic-workspace', 'synthetic-other'])
  expect(principal.platformRoles).toEqual(['tenant_viewer'])
  expect(principal.tenantIds).toEqual(['synthetic-tenant'])
})

test.each(['es', 'en'] as const)('renders the legacy fields, links and localized controls in %s without sample copy', async (locale) => {
  await i18n.changeLanguage(locale); setup(); open(); await ready()
  const copy = locale === 'es' ? es : en
  expect(await screen.findByText('Readable flow')).toBeVisible()
  expect(calls()).toEqual([{ url: historyPath, method: 'GET', body: undefined }])
  expect(screen.getByRole('heading', { name: copy.title })).toBeVisible()
  const table = screen.getByRole('table', { name: copy.caption })
  const row = within(table).getAllByRole('row')[1]
  expect(row).toHaveTextContent('…' + executionId.slice(-32))
  expect(row).toHaveTextContent(copy.status.Completed)
  expect(row).toHaveTextContent(copy.trigger.manual)
  expect(row).toHaveTextContent(new Date('2026-01-01T00:00:00Z').toLocaleString(locale))
  expect(within(row).getByRole('link', { name: i18n.t('openExecution', { ns: 'pages.console-flow-history-page', id: executionId }) })).toHaveAttribute('href', `/console/flows/f1/runs/${encodeURIComponent(executionId)}`)
  for (const name of [copy.version, copy.statusLabel, copy.triggerLabel, copy.startedAfter, copy.startedBefore]) expect(screen.getByLabelText(name, { exact: false })).toBeVisible()
  expect(screen.getByText(locale === 'es' ? '1 ejecución' : '1 execution')).toBeVisible()
  expect(document.documentElement.lang).toBe(locale)
})

test('keeps a single query per filter change, omits empties and resets the token stack for all five filters', async () => {
  const filters = { flowVersion: '2', status: 'Failed', triggerType: 'webhook', startedAfter: '2026-01-01T00:00', startedBefore: '2026-01-02T00:00' }
  const routes: Record<string, unknown> = { [`GET ${path({}, 'tok-2')}`]: lastPage }
  const current: Record<string, string> = {}
  for (const [key, value] of Object.entries(filters)) { current[key] = value; routes[`GET ${path(current)}`] = firstPage }
  setup(routes); open(); await ready()
  fireEvent.click(screen.getByRole('button', { name: es.next })); await ready('synthetic-run-page2')
  fireEvent.change(screen.getByLabelText(es.version), { target: { value: '2' } }); fireEvent.blur(screen.getByLabelText(es.version)); await ready()
  await select(es.statusLabel, es.status.Failed)
  await select(es.triggerLabel, es.trigger.webhook)
  fireEvent.change(screen.getByLabelText(es.startedAfter, { exact: false }), { target: { value: filters.startedAfter } })
  fireEvent.blur(screen.getByLabelText(es.startedAfter, { exact: false }))
  await waitFor(() => expect(calls()).toHaveLength(6))
  fireEvent.change(screen.getByLabelText(es.startedBefore, { exact: false }), { target: { value: filters.startedBefore } })
  fireEvent.blur(screen.getByLabelText(es.startedBefore, { exact: false }))
  await waitFor(() => expect(calls()).toHaveLength(7))
  expect(calls().slice(2).every(({ url }) => !url.includes('page%5Bafter%5D'))).toBe(true)
  expect(calls().at(-1)?.url).toBe(path(filters))
  expect(screen.getByRole('button', { name: es.previous })).toHaveAttribute('aria-disabled', 'true')
})

test('pages forward and backward, retains the pressed control and refreshes the current token', async () => {
  setup({ [`GET ${path({}, 'tok-2')}`]: lastPage }); open({ flowTrigger: { flowId: 'f1', scheduleId: 'synthetic-schedule' } }); await ready()
  const previous = screen.getByRole('button', { name: es.previous }), next = screen.getByRole('button', { name: es.next })
  expect(previous).toHaveAttribute('aria-disabled', 'true')
  next.focus(); fireEvent.click(next); await ready('synthetic-run-page2')
  expect(next).toHaveFocus(); expect(next).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(screen.getByRole('button', { name: es.refresh })); await waitFor(() => expect(calls()).toHaveLength(3))
  expect(calls().slice(-2).map(({ url }) => url)).toEqual([path({}, 'tok-2'), path({}, 'tok-2')])
  await waitFor(() => expect(previous).not.toHaveAttribute('aria-disabled', 'true'))
  previous.focus(); fireEvent.click(previous); await ready()
  expect(previous).toHaveFocus(); expect(previous).toHaveAttribute('aria-disabled', 'true')
  expect(calls().at(-1)?.url).toBe(historyPath)
})

test('shows the trigger notice only for this flow and preserves its schedule id', async () => {
  setup(); const view = open({ flowTrigger: { flowId: 'another', scheduleId: 'hidden-schedule' } }); await ready()
  expect(screen.queryByTestId('flow-trigger-success')).toBeNull(); view.unmount()
  open({ flowTrigger: { flowId: 'f1', scheduleId: 'synthetic-schedule' } }); await ready()
  expect(screen.getByTestId('flow-trigger-success')).toHaveAttribute('role', 'status')
  expect(screen.getByTestId('flow-trigger-success')).toHaveTextContent('synthetic-schedule')
})

test('first-run opens the designer, filtered empty clears filters and restores the first query', async () => {
  setup({ [`GET ${historyPath}`]: { items: [] }, [`GET ${path({ status: 'Failed' })}`]: { items: [] } }); open()
  expect(await screen.findByRole('link', { name: es.designer })).toHaveAttribute('href', '/console/flows/f1')
  await select(es.statusLabel, es.status.Failed)
  expect(screen.getByRole('heading', { name: es.noResults })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: es.clear }))
  expect(await screen.findByRole('link', { name: es.designer })).toBeVisible()
  expect(calls().map(({ url }) => url)).toEqual([historyPath, path({ status: 'Failed' }), historyPath])
  expect(screen.getByLabelText(es.version)).toHaveFocus()
})

test.each(['403', '404', '500', 'network'])('renders the %s state with safe copy, diagnostics and recovery', async (variant) => {
  const response = historyResponse(variant)
  setup({ [`GET ${historyPath}`]: () => { if (response.network) throw new TypeError('Do not render this raw network error'); return Response.json(response.body, { status: response.status }) } }); open()
  const title = variant === '403' ? es.noAccess : variant === '404' ? es.notFound : es.errorTitle
  expect(await screen.findByRole('heading', { name: title })).toBeVisible()
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.queryByText('Do not render this raw network error')).toBeNull()
  expect(screen.queryByText('Request access')).toBeNull()
  if (variant === '403') expect(screen.getByText('synthetic-backend-reason')).toBeVisible()
  if (variant === '404') expect(screen.getByRole('link', { name: es.back })).toHaveAttribute('href', '/console/flows')
  if (variant === '500') { expect(screen.getByText('req_synthetic_history')).toBeVisible(); expect(screen.getByText('500')).toBeVisible() }
})

test.each(['500', 'network'])('keeps old rows while loading, drops stale rows on %s and retries the exact token', async (variant) => {
  let resolve!: (response: Response) => void
  let reject!: (cause: unknown) => void
  let count = 0
  setup({ [`GET ${path({}, 'tok-2')}`]: () => ++count === 1 ? new Promise<Response>((release, fail) => { resolve = release; reject = fail }) : Response.json(lastPage) })
  open(); await ready(); fireEvent.click(screen.getByRole('button', { name: es.next }))
  await waitFor(() => expect(calls()).toHaveLength(2))
  expect(screen.getByTitle(executionId)).toBeVisible()
  expect(screen.getByText(es.loadingCount)).toBeVisible()
  for (const label of [es.previous, es.next]) expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-disabled', 'true')
  await act(async () => {
    if (variant === 'network') reject(new TypeError('Synthetic network failure'))
    else resolve(Response.json({ requestId: 'req_synthetic_history' }, { status: 500 }))
  })
  expect(screen.queryByTitle(executionId)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: es.retry })); await ready('synthetic-run-page2')
  expect(calls().slice(-2).map(({ url }) => url)).toEqual([path({}, 'tok-2'), path({}, 'tok-2')])
})

test('labels the initial skeleton and ignores an obsolete filter response', async () => {
  let resolve!: (response: Response) => void
  setup({ [`GET ${historyPath}`]: () => new Promise<Response>((release) => { resolve = release }), [`GET ${path({ flowVersion: '2' })}`]: lastPage })
  open(); expect(screen.getByRole('status', { name: es.loading })).toBeVisible()
  await waitFor(() => expect(calls()).toHaveLength(1))
  fireEvent.change(screen.getByLabelText(es.version), { target: { value: '2' } }); fireEvent.blur(screen.getByLabelText(es.version)); await ready('synthetic-run-page2')
  await act(async () => resolve(Response.json(firstPage)))
  expect(screen.queryByTitle(executionId)).toBeNull()
})

test.each(['loading', 'error', 'picker', 'create', 'denied'])('keeps the workspace %s state actionable without executions requests', async (state) => {
  setup(); context.value.activeWorkspaceId = null
  context.value.loading = state === 'loading'
  context.value.error = state === 'error' ? { status: 500 } : null
  context.value.workspaces = state === 'picker' ? [{ workspaceId: 'synthetic-workspace', displayName: 'Synthetic Workspace' }] : []
  canCreate = state !== 'denied'
  open()
  if (state === 'loading') expect(screen.getByRole('status', { name: es.workspaceLoading })).toBeVisible()
  if (state === 'error') { fireEvent.click(screen.getByRole('button', { name: es.retry })); expect(context.value.reloadTenants).toHaveBeenCalledTimes(1) }
  if (state === 'picker') { await select(es.workspaceLabel, 'Synthetic Workspace'); expect(context.value.selectWorkspace).toHaveBeenCalledWith('synthetic-workspace') }
  if (state === 'create') expect(screen.getByRole('link', { name: es.createWorkspace })).toHaveAttribute('href', '/console/workspaces')
  if (state === 'denied') { expect(screen.getByText(es.workspaceDenied)).toBeVisible(); expect(screen.queryByRole('link', { name: es.createWorkspace })).toBeNull() }
  expect(calls()).toHaveLength(0)
})

test('activating a workspace makes exactly one executions request', async () => {
  setup()
  function Activation() {
    const [activeWorkspaceId, selectWorkspace] = useState<string | null>(null)
    context.value = { ...context.value, activeWorkspaceId, selectWorkspace, workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Synthetic Workspace' }] }
    return <ConsoleFlowHistoryPage />
  }
  render(<MemoryRouter initialEntries={['/console/flows/f1/runs']}><Routes><Route path="/console/flows/:flowId/runs" element={<Activation />} /></Routes></MemoryRouter>)
  expect(calls()).toHaveLength(0); await select(es.workspaceLabel, 'Synthetic Workspace'); await ready()
  expect(calls()).toHaveLength(1)
})

test('defensively blocks a missing flow id before fetching', () => {
  setup(); open(undefined, '/missing')
  expect(screen.getByRole('heading', { name: es.blocked })).toBeVisible()
  expect(screen.getByText(es.missingFlow)).toBeVisible(); expect(calls()).toHaveLength(0)
})

test('encodes identifiers and converts local datetimes to RFC 3339', async () => {
  const url = executionsPath('synthetic/ws', 'f/1', { flowVersion: "x'", status: '', triggerType: '', startedAfter: '2026-01-01T01:23', startedBefore: '' }, 'a+/=')
  setup({ [`GET ${url}`]: firstPage })
  await listExecutions('synthetic/ws', 'f/1', { ...emptyFilters, flowVersion: "x'", startedAfter: '2026-01-01T01:23' }, 'a+/=')
  const query = new URL(url, 'http://console').searchParams
  expect(query.get('version')).toBe("x'")
  expect(query.get('startedAfter')).toBe(new Date('2026-01-01T01:23').toISOString())
  expect(query.has('query')).toBe(false)
  expect(query.get('page[after]')).toBe('a+/=')
  expect(calls()).toEqual([{ url, method: 'GET', body: undefined }])
})

test('CSP bootstrap fixtures accept only the on-load executions GET and reject all other requests', async () => {
  setup(); let handle!: (route: unknown) => Promise<void>
  const unmatched = await installSession({ addInitScript: vi.fn(), route: vi.fn((_pattern, callback) => { handle = callback }) })
  for (const [method, path] of [['GET', historyPath], ['GET', historyPath + '?status=Failed'], ['POST', historyPath], ['GET', historyPath + '/run']]) {
    const route = { request: () => ({ method: () => method, url: () => 'http://localhost' + path, postDataJSON: () => undefined }), fulfill: vi.fn(), abort: vi.fn() }
    await handle(route)
    expect(route.fulfill).toHaveBeenCalledTimes(method === 'GET' && path === historyPath ? 1 : 0)
  }
  expect(unmatched).toEqual([`GET ${historyPath}?status=Failed`, `POST ${historyPath}`, `GET ${historyPath}/run`])
})

test('Flow C: existing filters retain their meaning with the dedicated trigger filter', async () => {
  expect(frozenHistory).toHaveLength(12)
  for (const fixture of frozenHistory) {
    const url = executionsPath('synthetic-workspace', 'f1', { ...emptyFilters, ...fixture.filters }, fixture.pageToken)
    setup({ [`GET ${url}`]: firstPage })
    const next = await listExecutions('synthetic-workspace', 'f1', { ...emptyFilters, ...fixture.filters }, fixture.pageToken)
    expect(next).toEqual(fixture.response)
    expect(calls()).toEqual([{ url, method: fixture.request.method, body: undefined }])
    requests.verify()
  }
})

test('legacy status aliases, missing statuses and unknown backend values do not become raw translation keys', async () => {
  setup({ [`GET ${historyPath}`]: { items: ['Cancelled', null, 'NewBackendStatus'].map((status, index) => ({ executionId: 'synthetic-run-' + index, workflowId: 'synthetic-workflow', status })) } })
  open(); await ready('synthetic-run-0')
  expect(screen.getByRole('table')).toHaveTextContent(es.status.Cancelled)
  expect(screen.getByRole('table')).toHaveTextContent(es.status.unknown)
  expect(screen.getByRole('table')).toHaveTextContent('NewBackendStatus')
})

test('walks a multi-page cursor stack back through the previous tokens', async () => {
  setup({
    [`GET ${path({}, 'tok-2')}`]: { ...lastPage, nextPageToken: 'tok-3' },
    [`GET ${path({}, 'tok-3')}`]: { items: [{ ...firstPage.items[0], executionId: 'synthetic-run-page3' }] },
  })
  open(); await ready()
  fireEvent.click(screen.getByRole('button', { name: es.next })); await ready('synthetic-run-page2')
  fireEvent.click(screen.getByRole('button', { name: es.next })); await ready('synthetic-run-page3')
  fireEvent.click(screen.getByRole('button', { name: es.previous })); await ready('synthetic-run-page2')
  fireEvent.click(screen.getByRole('button', { name: es.previous })); await ready()
  expect(calls().map(({ url }) => url)).toEqual([historyPath, path({}, 'tok-2'), path({}, 'tok-3'), path({}, 'tok-2'), historyPath])
})

test.each(['en', 'es'] as const)('native history stays on its engine when Temporal is also available in %s', async locale => {
  await i18n.changeLanguage(locale)
  const nativePath = executionsPath('synthetic-workspace', 'f1', emptyFilters, undefined, 'native')
  const filtered = executionsPath('synthetic-workspace', 'f1', { ...emptyFilters, triggerType: 'cron' }, undefined, 'native')
  setup({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1': { flowId: 'f1', nativeFlow: true },
    [`GET ${historyPath}`]: { items: [{ executionId: 'temporal-only', triggerType: 'manual' }] },
    [`GET ${nativePath}`]: firstPage,
    [`GET ${filtered}`]: lastPage,
  })
  open(); await ready()
  const copy = locale === 'en' ? en : es
  await select(copy.triggerLabel, copy.trigger.cron)
  await ready('synthetic-run-page2')
  expect(screen.queryByTitle('temporal-only')).toBeNull()
  expect(calls().map(call => call.url)).toEqual([nativePath, filtered])
  const triggerHeader = screen.getByRole('columnheader', { name: copy.triggerLabel })
  expect(triggerHeader.className).not.toContain('hidden')
})

test('History retries a failed backend lookup before requesting runs', async () => {
 let lookup = 0
 setup({ 'GET /v1/flows/workspaces/synthetic-workspace/flows/f1': () => ++lookup === 1 ? Response.json({ code: 'UNAVAILABLE' }, { status: 500 }) : Response.json({ nativeFlow: false, name: 'Readable flow' }) })
 open(); await screen.findByRole('heading', { name: es.errorTitle })
 expect(calls()).toEqual([])
 fireEvent.click(screen.getByRole('button', { name: es.retry }))
 await ready()
 expect(lookup).toBe(2)
 expect(screen.getByText('Readable flow')).toBeVisible()
})

test.each(['en', 'es'] as const)('rejects invalid version input without requesting or replacing rows in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup({ [`GET ${path({ flowVersion: '2' })}`]: lastPage })
  open(); await ready()
  const input = screen.getByLabelText(copy.version)
  for (const value of ['0', '01', 'abc', '1.5', '-2', '2e3', ' ']) {
    fireEvent.change(input, { target: { value } }); fireEvent.blur(input)
    expect(screen.getByText(copy.invalidVersion)).toBeVisible()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(calls()).toHaveLength(1)
    expect(screen.getByTitle(executionId)).toBeVisible()
  }
  fireEvent.change(input, { target: { value: '2' } }); fireEvent.blur(input)
  await ready('synthetic-run-page2')
  expect(screen.queryByText(copy.invalidVersion)).toBeNull()
  expect(calls().map(({ url }) => url)).toEqual([historyPath, path({ flowVersion: '2' })])
})

function HistoryNavigation() {
  const location = useLocation()
  const navigate = useNavigate()
  return <><output data-testid="history-address">{location.search}</output><button onClick={() => navigate(-1)}>Browser back</button></>
}

test.each(['en', 'es'] as const)('history links, back, attribution and distinct empty states work in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const filtered = { ...emptyFilters, flowVersion: '2', triggerType: 'cron' }
  setup({
    [`GET ${path(filtered)}`]: { items: [{ ...firstPage.items[0], startedActor: 'schedule-invoices', triggerType: 'cron' }] },
    [`GET ${path({ ...filtered, flowVersion: '3' })}`]: { items: [] },
    [`GET ${historyPath}`]: { items: [] },
  })
  render(<MemoryRouter initialEntries={['/console/flows/f1/runs?flowVersion=2&triggerType=cron']}><HistoryNavigation /><Routes><Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} /></Routes></MemoryRouter>)
  await ready()
  expect(screen.getByLabelText(copy.version)).toHaveValue('2')
  expect(screen.getByText(locale === 'en' ? 'Scheduled · by schedule-invoices' : `${es.trigger.cron} · por schedule-invoices`)).toBeVisible()
  expect(screen.getByText(i18n.t('dateTimeZone', { ns: 'pages.console-flow-history-page', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }))).toBeVisible()
  fireEvent.change(screen.getByLabelText(copy.version), { target: { value: '3' } })
  fireEvent.blur(screen.getByLabelText(copy.version))
  await screen.findByRole('heading', { name: copy.noResults })
  expect(screen.queryByRole('heading', { name: copy.empty })).toBeNull()
  expect(screen.getByTestId('history-address')).toHaveTextContent('flowVersion=3')
  fireEvent.click(screen.getByRole('button', { name: 'Browser back' }))
  await ready()
  expect(screen.getByLabelText(copy.version)).toHaveValue('2')
  expect(screen.getByTestId('history-address')).toHaveTextContent('flowVersion=2')
  fireEvent.change(screen.getByLabelText(copy.version), { target: { value: '3' } })
  fireEvent.blur(screen.getByLabelText(copy.version))
  await screen.findByRole('heading', { name: copy.noResults })
  fireEvent.click(screen.getByRole('button', { name: copy.clear }))
  await screen.findByRole('heading', { name: copy.empty })
  expect(screen.getByTestId('history-address')).toBeEmptyDOMElement()
})

test('local date inputs honor the viewer time zone across daylight saving time', () => {
  const previous = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    for (const [local, utc] of [['2026-01-01T10:00', '2026-01-01T15:00:00.000Z'], ['2026-07-01T10:00', '2026-07-01T14:00:00.000Z']]) {
      const url = executionsPath('ws', 'flow', { ...emptyFilters, startedAfter: local })
      expect(new URL(url, 'http://console').searchParams.get('startedAfter')).toBe(utc)
      expect(historyDateInput(utc)).toBe(local)
    }
    process.env.TZ = 'Europe/Madrid'
    const shared = '2026-01-01T15:00:00.000Z'
    expect(historyDateInput(shared)).toBe('2026-01-01T16:00')
    expect(new URL(executionsPath('ws', 'flow', { ...emptyFilters, startedAfter: shared }), 'http://console').searchParams.get('startedAfter')).toBe(shared)
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})

test.each([['en', false], ['es', false], ['en', true], ['es', true]] as const)('empty bounded scans continue to a match in %s with filters %s', async (locale, filtered) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const filters = filtered ? { flowVersion: '1' } : {}
  setup({ [`GET ${path(filters)}`]: { items: [], nextPageToken: 'continue' }, [`GET ${path(filters, 'continue')}`]: lastPage })
  render(<MemoryRouter initialEntries={['/console/flows/f1/runs' + (filtered ? '?flowVersion=1' : '')]}><Routes><Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} /></Routes></MemoryRouter>)
  await screen.findByRole('heading', { name: copy.scanEmpty })
  expect(screen.queryByRole('heading', { name: copy.empty })).toBeNull()
  expect(screen.queryByRole('heading', { name: copy.noResults })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: copy.next }))
  await ready('synthetic-run-page2')
})

test.each(['en', 'es'] as const)('later empty pages never claim the flow has not run in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup({ [`GET ${path({}, 'tok-2')}`]: { items: [] } })
  open(); await ready()
  fireEvent.click(screen.getByRole('button', { name: copy.next }))
  await screen.findByRole('heading', { name: copy.pageEmpty })
  expect(screen.queryByRole('heading', { name: copy.empty })).toBeNull()
})

test.each(['en', 'es'] as const)('manual attribution resolves self, names and unreadable ids in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const self = readConsoleShellSession()!.principal!.userId!
  context.value.activeTenantId = 'tenant'
  context.value.tenants = [{ tenantId: 'tenant', identityContext: { consoleUserRealm: 'people' } }]
  setup({
    'GET /v1/iam/realms/people/users?page%5Bsize%5D=100': { items: [{ userId: 'named', username: 'Alice', enabled: true }] },
    [`GET ${historyPath}`]: { items: [self, 'named', 'unknown'].map((startedActor, index) => ({ executionId: 'person-' + index, triggerType: 'manual', startedActor })) },
  })
  open(); await ready('person-0')
  for (const actor of [copy.you, 'Alice', 'unknown']) {
    expect(await screen.findByText(i18n.t('startAttribution', { ns: 'pages.console-flow-history-page', source: copy.trigger.manual, actor }))).toBeVisible()
  }
})

test('invalid address dates are ignored without a failing retry loop', async () => {
  expect(executionsPath('synthetic-workspace', 'f1', { ...emptyFilters, startedAfter: 'foo' })).toBe(historyPath)
  setup()
  render(<MemoryRouter initialEntries={['/console/flows/f1/runs?startedAfter=foo']}><Routes><Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} /></Routes></MemoryRouter>)
  await ready()
  expect(screen.getByLabelText(es.startedAfter, { exact: false })).toHaveValue('')
  expect(screen.queryByRole('heading', { name: es.errorTitle })).toBeNull()
})

test('typing a version commits one completed filter change to browser history', async () => {
  setup({ [`GET ${path({ flowVersion: '12' })}`]: lastPage })
  render(<MemoryRouter initialEntries={['/console/flows/f1/runs']}><HistoryNavigation /><Routes><Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} /></Routes></MemoryRouter>)
  await ready()
  const input = screen.getByLabelText(es.version)
  fireEvent.change(input, { target: { value: '1' } })
  fireEvent.change(input, { target: { value: '12' } })
  expect(calls()).toHaveLength(1)
  fireEvent.blur(input)
  await ready('synthetic-run-page2')
  fireEvent.click(screen.getByRole('button', { name: 'Browser back' }))
  await ready()
  expect(screen.getByTestId('history-address')).toBeEmptyDOMElement()
})


test('manual attribution keeps the account id when user names cannot be read', async () => {
  context.value.activeTenantId = 'tenant'
  context.value.tenants = [{ tenantId: 'tenant', identityContext: { consoleUserRealm: 'private' } }]
  setup({
    'GET /v1/iam/realms/private/users?page%5Bsize%5D=100': () => Response.json({}, { status: 403 }),
    [`GET ${historyPath}`]: { items: [{ ...firstPage.items[0], startedActor: 'unreadable-person', triggerType: 'manual' }] },
  })
  open(); await ready()
  await waitFor(() => expect(requests.mock.mock.calls.some(([url]) => String(url).includes('/realms/private/users'))).toBe(true))
  expect(screen.getByText(i18n.t('startAttribution', { ns: 'pages.console-flow-history-page', source: es.trigger.manual, actor: 'unreadable-person' }))).toBeVisible()
})

test('typing a local date commits on Enter and Back restores the previous range', async () => {
  const value = '2026-07-01T10:00'
  setup({ [`GET ${path({ startedAfter: value })}`]: lastPage })
  render(<MemoryRouter initialEntries={['/console/flows/f1/runs']}><HistoryNavigation /><Routes><Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} /></Routes></MemoryRouter>)
  await ready()
  const input = screen.getByLabelText(es.startedAfter, { exact: false })
  input.focus()
  fireEvent.change(input, { target: { value: '2026-07-01T01:00' } })
  fireEvent.change(input, { target: { value } })
  expect(calls()).toHaveLength(1)
  fireEvent.keyDown(input, { key: 'Enter' })
  await ready('synthetic-run-page2')
  fireEvent.click(screen.getByRole('button', { name: 'Browser back' }))
  await ready()
  expect(input).toHaveValue('')
  expect(screen.getByTestId('history-address')).toBeEmptyDOMElement()
})

test.each(['en', 'es'] as const)('rejects equal and reversed run dates at the fields and resumes after correction in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const after = '2026-02-02T00:00'
  const before = '2026-02-03T00:00'
  setup({
    [`GET ${path({ startedAfter: after })}`]: firstPage,
    [`GET ${path({ startedAfter: after, startedBefore: before })}`]: firstPage,
  })
  open(); await ready()
  const from = screen.getByLabelText(copy.startedAfter, { exact: false })
  const to = screen.getByLabelText(copy.startedBefore, { exact: false })
  fireEvent.change(from, { target: { value: after } }); fireEvent.blur(from)
  await waitFor(() => expect(calls()).toHaveLength(2))
  for (const value of ['2026-02-01T00:00', after]) {
    fireEvent.change(to, { target: { value } }); fireEvent.blur(to)
    await waitFor(() => expect(from).toHaveAttribute('aria-invalid', 'true'))
    expect(screen.getAllByText(copy.invalidDateRange)).toHaveLength(2)
    expect(calls()).toHaveLength(2)
    expect(screen.queryByRole('button', { name: copy.retry })).toBeNull()
  }
  fireEvent.change(to, { target: { value: before } }); fireEvent.blur(to)
  await waitFor(() => expect(calls()).toHaveLength(3))
  expect(from).toHaveAttribute('aria-invalid', 'false')
  expect(screen.queryByText(copy.invalidDateRange)).toBeNull()
})

test.each(['2026-02-01T00:00:00Z', '2026-02-02T00:00:00Z'])('invalid dates in a shared address send no request: %s', async (before) => {
  await i18n.changeLanguage('en'); setup()
  const search = new URLSearchParams({ startedAfter: '2026-02-02T00:00:00Z', startedBefore: before })
  open(undefined, `/console/flows/f1/runs?${search}`)
  expect(await screen.findAllByText(en.invalidDateRange)).toHaveLength(2)
  expect(requests.mock).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: en.retry })).toBeNull()
})

test('an upper run date alone sends a valid request', async () => {
  await i18n.changeLanguage('en')
  const startedBefore = '2026-02-02T00:00:00Z'
  setup({ [`GET ${path({ startedBefore })}`]: firstPage })
  open(undefined, `/console/flows/f1/runs?${new URLSearchParams({ startedBefore })}`)
  await ready()
  expect(calls().map(({ url }) => url)).toEqual([path({ startedBefore })])
})

test('shared dates within one minute remain valid in both fields and request', async () => {
  await i18n.changeLanguage('en')
  const filters = { startedAfter: '2026-02-02T10:00:10Z', startedBefore: '2026-02-02T10:00:50Z' }
  setup({ [`GET ${path(filters)}`]: firstPage })
  open(undefined, `/console/flows/f1/runs?${new URLSearchParams(filters)}`)
  await ready()
  expect(screen.queryByText(en.invalidDateRange)).toBeNull()
  expect(calls().map(({ url }) => url)).toEqual([path(filters)])
})
