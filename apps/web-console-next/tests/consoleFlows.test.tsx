import type { EndpointResponse } from './parity/manifest'
import { inputDialogCases } from './flowRunInput-cases'
import frozenRequests from './frozen-legacy/flow-requests.json'
import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFlowsPage from '../src/pages/consoleFlows'
import { createFlowDraft, designerNavigation, flowsPath as pathFor, listFlows, startFlowExecution } from '../src/pages/consoleFlows/api'
import { flowRows, flowsPath, triggerPath, flowsEndpoints } from './parity/pages/console-flows-page.manifest'
import { login, strictFetch } from './shell-support'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-flows-page.json'
import en from '../src/locales/en/pages.console-flows-page.json'
const context = vi.hoisted(() => ({ value: {} as Record<string, unknown>, roles: ['superadmin'] }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions(context.roles) }))
let requests: ReturnType<typeof strictFetch>
const calls = () => requests.mock.mock.calls.filter(([url]) => !/\/(schedule|webhooks)$/.test(String(url))).map(([url, init]) => ({ method: init?.method, path: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined }))
function setup(routes: Record<string, unknown> = {}) { requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] }, [`GET ${flowsPath}/f1/versions/1`]: { definition: {} }, [`GET ${flowsPath}`]: flowRows, ...routes }) }
function Probe() { const location = useLocation(); return <output data-testid="location">{JSON.stringify(location)}</output> }
function open() { return render(<StrictMode><MemoryRouter initialEntries={['/console/flows']}><ConsoleFlowsPage /><Probe /></MemoryRouter></StrictMode>) }
async function ready() { await screen.findByTitle(flowRows.items[0].name) }
async function confirm() { fireEvent.click(screen.getByRole('button', { name: 'Ejecutar ahora Synthetic published flow' })); const dialog = await screen.findByRole('alertdialog'); await waitFor(() => expect(within(dialog).getByRole('button', { name: es.run })).toBeEnabled()); fireEvent.click(within(dialog).getByRole('button', { name: es.run })) }
beforeEach(() => { login(); context.roles = ['superadmin']; context.value = { activeWorkspaceId: 'synthetic-workspace', loading: false, error: null, workspaces: [], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn() } })
afterEach(() => requests?.verify())

test.each(['es', 'en'] as const)('renders all unpaged flows and localized controls in %s without a capability gate', async (locale) => {
  await i18n.changeLanguage(locale); setup(); open(); await ready()
  const copy = locale === 'es' ? es : en
  expect(calls()).toEqual([{ method: 'GET', path: flowsPath, body: undefined }])
  expect(screen.getByRole('heading', { name: copy.title })).toBeVisible()
  expect(screen.getAllByRole('rowheader')).toHaveLength(2)
  for (const [index, header] of screen.getAllByRole('rowheader').entries()) {
    expect(header.tagName).toBe('TD')
    expect(header.parentElement?.tagName).toBe('TR')
    expect(header).toBe(header.parentElement?.firstElementChild)
    expect(header).toHaveTextContent(flowRows.items[index].name)
    expect(header.querySelector('[role="rowheader"]')).toBeNull()
  }
  expect(screen.getByRole('table')).toHaveTextContent(copy.publishedVersion.replace('{version}', '1'))
  expect(screen.getByRole('table')).toHaveTextContent(copy.status.draft)
  expect(screen.getAllByRole('group', { name: /Synthetic/ })).toHaveLength(2)
  expect(screen.getByLabelText(copy.newName)).toBeVisible()
  expect(screen.getByRole('link', { name: i18n.t('designerNamed', { ns: 'pages.console-flows-page', name: flowRows.items[1].name }) })).toHaveAttribute('href', '/console/flows/draft%2F1')
  const dates = screen.getByRole('table').querySelectorAll('time')
  expect(dates[0]).toHaveAttribute('datetime', new Date(flowRows.items[0].updatedAt!).toISOString())
  expect(dates[1]).toHaveAttribute('datetime', new Date(flowRows.items[1].createdAt!).toISOString())
  expect(document.documentElement.lang).toBe(locale)
})

test('create is click-only, trims its body and sends once while pending before a legacy document load', async () => {
  let resolve!: (response: Response) => void
  const assign = vi.spyOn(designerNavigation, 'assign').mockImplementation(() => {})
  setup({ [`POST ${flowsPath}`]: () => new Promise<Response>((done) => { resolve = done }) }); open(); await ready()
  const input = screen.getByLabelText(es.newName), create = screen.getByRole('button', { name: es.create })
  expect(create).toBeDisabled(); fireEvent.change(input, { target: { value: '  Trimmed  ' } })
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' }); expect(calls()).toHaveLength(1)
  fireEvent.click(create); fireEvent.click(create)
  await waitFor(() => expect(calls()).toHaveLength(2)); expect(create).toBeDisabled()
  expect(calls()[1]).toEqual({ method: 'POST', path: flowsPath, body: { name: 'Trimmed' } })
  await act(async () => resolve(Response.json({ flowId: 'created/1' })))
  expect(assign).toHaveBeenCalledExactlyOnceWith('/console/flows/created%2F1')
  expect(screen.queryByText('Borrador creado')).toBeNull()
})

test.each([403, 404, 409, 429, 500, 502, 418, 'network'] as const)('create %s retains the name and announces a localized failure', async (status) => {
  setup({ [`POST ${flowsPath}`]: () => { if (status === 'network') throw new TypeError('Raw transport failure'); return Response.json({ message: 'Raw backend failure' }, { status }) } }); open(); await ready()
  fireEvent.change(screen.getByLabelText(es.newName), { target: { value: 'Keep this name' } }); fireEvent.click(screen.getByRole('button', { name: es.create }))
  const expected = status === 403 ? es.createDenied : typeof status === 'number' && status >= 500 ? es.errors.server : [404, 409, 429].includes(Number(status)) ? es.errors[String(status) as '404'] : es.createError
  await waitFor(() => expect(document.body).toHaveTextContent(expected))
  expect(screen.getByLabelText(es.newName)).toHaveValue('Keep this name')
  expect(screen.getByRole('button', { name: es.create })).toBeEnabled()
  await waitFor(() => expect([...document.querySelectorAll('[aria-live="assertive"], [role="alert"]')].filter((region) => region.textContent?.includes(expected))).toHaveLength(1))
  expect(screen.queryByText('Raw backend failure')).toBeNull()
  if (status === 403) expect(screen.getByText(es.restricted)).toBeVisible()
})

test.each(['tenant_viewer', 'workspace_viewer', 'tenant_developer'])('read-only %s hides create and renders the no-CTA empty state and role reason', async (role) => {
  context.roles = [role]; setup({ [`GET ${flowsPath}`]: { items: [] } }); open()
  await screen.findByRole('heading', { name: es.empty })
  expect(screen.queryByLabelText(es.newName)).toBeNull()
  expect(screen.queryByRole('button', { name: es.emptyAction })).toBeNull()
  expect(screen.getByText(es.emptyReadOnly)).toBeVisible()
  expect(screen.getByTestId('flows-read-only-indicator')).toHaveAttribute('title', getConsolePermissions([role]).denyReason('workspace.write'))
})

test('the writer empty action focuses the name field and does not send a request', async () => {
  setup({ [`GET ${flowsPath}`]: { items: [] } }); open(); fireEvent.click(await screen.findByRole('button', { name: es.emptyAction }))
  expect(screen.getByLabelText(es.newName)).toHaveFocus(); expect(calls()).toHaveLength(1)
})

test.each([403, 404, 500, 'network'] as const)('list %s renders the approved state with diagnostics and no stale table', async (status) => {
  let attempt = 0
  setup({ [`GET ${flowsPath}`]: () => { if (++attempt > 1) return Response.json(flowRows); if (status === 'network') throw new TypeError('Do not display'); return Response.json({ message: 'synthetic-backend-reason', requestId: 'req_synthetic_flows' }, { status }) } }); open()
  await screen.findByRole('heading', { name: status === 403 ? es.noAccess : status === 404 ? es.notFound : es.errorTitle })
  expect(screen.queryByRole('table')).toBeNull()
  if (status === 403) { expect(screen.getByText('synthetic-backend-reason')).toBeVisible(); expect(screen.queryByRole('button', { name: /Solicitar acceso/ })).toBeNull() }
  if (status === 404) expect(screen.getByRole('link', { name: es.backWorkspaces })).toHaveAttribute('href', '/console/workspaces')
  if (status === 500) { expect(screen.getByText('500')).toBeVisible(); expect(screen.getByText('req_synthetic_flows')).toBeVisible() }
  if (status === 500 || status === 'network') { fireEvent.click(screen.getByRole('button', { name: es.retry })); await ready(); expect(calls()).toHaveLength(2) }
})

for (const locale of ['es', 'en'] as const) test.each(['empty', 'status-text', 'missing-message', 'generic-code', 'server'])(`list 403 %s uses localized copy or a real server reason in ${locale}`, async (variant) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  setup({ [`GET ${flowsPath}`]: () => {
    if (variant === 'empty' || variant === 'status-text') {
      const fixture = flowsEndpoints['flows.list'].fixtures['403-empty'] as { status: number }
      return new Response(null, { status: fixture.status, statusText: variant === 'status-text' ? 'Forbidden' : '' })
    }
    return Response.json(variant === 'missing-message' ? {} : { message: variant === 'server' ? 'synthetic-backend-reason' : 'HTTP_403' }, { status: 403 })
  } }); open()
  await screen.findByRole('heading', { name: copy.noAccess })
  expect(screen.getByText(variant === 'server' ? 'synthetic-backend-reason' : copy.errors['403'])).toBeVisible()
  expect(screen.queryByText(/^(Forbidden|Request failed|HTTP_403)$/)).toBeNull()
  expect(screen.queryByRole('table')).toBeNull()
  expect(calls()).toEqual([{ method: 'GET', path: flowsPath, body: undefined }])
})

test('loading uses a labelled skeleton and one request even under StrictMode', async () => {
  setup({ [`GET ${flowsPath}`]: () => new Promise<Response>(() => {}) }); open()
  expect(screen.getByRole('status', { name: es.loading })).toBeVisible()
  await waitFor(() => expect(calls()).toHaveLength(1))
})

test('run-now describes draft disablement, confirms once and offers the execution link', async () => {
  setup({ [`POST ${triggerPath}`]: { executionId: 'synthetic-execution' } }); open(); await ready()
  const draft = screen.getByRole('button', { name: /Ejecutar ahora no disponible/ })
  expect(draft).toBeDisabled(); expect(draft).toHaveAttribute('title', es.disabledReason)
  expect(document.getElementById(draft.getAttribute('aria-describedby')!)).toHaveTextContent(es.disabledReason)
  fireEvent.click(screen.getByRole('button', { name: 'Ejecutar ahora Synthetic published flow' }))
  expect(calls().filter(({ method }) => method === 'POST')).toHaveLength(0)
  const dialog = await screen.findByRole('alertdialog'); await waitFor(() => expect(within(dialog).getByRole('button', { name: es.run })).toBeEnabled()); fireEvent.click(within(dialog).getByRole('button', { name: es.run })); fireEvent.click(within(dialog).getByRole('button', { name: es.run }))
  expect(await screen.findByRole('link', { name: es.viewRun })).toHaveAttribute('href', '/console/flows/f1/runs/synthetic-execution')
  expect(calls().filter(({ method }) => method === 'POST')).toEqual([{ method: 'POST', path: triggerPath, body: {} }]); expect(calls()).toHaveLength(3)
  expect(calls().some(({ path }) => path.includes('/schedule/trigger'))).toBe(false)
})

test('cancel restores focus to the run button without triggering', async () => {
  setup(); open(); await ready()
  const trigger = screen.getByRole('button', { name: 'Ejecutar ahora Synthetic published flow' }); trigger.focus(); fireEvent.click(trigger)
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: es.cancel }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull()); await waitFor(() => expect(trigger).toHaveFocus()); expect(calls().filter(({ method }) => method === 'POST')).toHaveLength(0)
})

test.each(['server', 'fallback', 'network'])('trigger %s failure stays inline and is announced', async (variant) => {
  setup({ [`POST ${triggerPath}`]: () => { if (variant === 'network') throw new TypeError('Raw network'); return Response.json(variant === 'server' ? { message: 'Server trigger reason' } : {}, { status: 500 }) } }); open(); await ready(); await confirm()
  const expected = variant === 'network' ? es.triggerError : es.errors.server
  expect(await screen.findByTestId('flow-run-now-error')).toHaveTextContent(expected)
  await waitFor(() => expect([...document.querySelectorAll('[aria-live="assertive"], [role="alert"]')].filter((region) => region.textContent?.includes(expected))).toHaveLength(1))
  expect(screen.getByTestId('location')).toHaveTextContent('/console/flows"')
})

test.each(['loading', 'error', 'picker', 'create', 'denied'])('workspace %s sends no flows request', async (state) => {
  setup(); context.value.activeWorkspaceId = null; context.value.loading = state === 'loading'; context.value.error = state === 'error' ? { status: 500 } : null
  context.value.workspaces = state === 'picker' ? [{ workspaceId: 'synthetic-workspace', displayName: 'Synthetic Workspace' }] : []; context.roles = state === 'denied' ? ['tenant_viewer'] : ['superadmin']
  open()
  if (state === 'loading') expect(screen.getByRole('status', { name: es.workspaceLoading })).toBeVisible()
  if (state === 'error') { fireEvent.click(screen.getByRole('button', { name: es.retry })); expect(context.value.reloadWorkspaces).toHaveBeenCalledTimes(1) }
  if (state === 'picker') { fireEvent.click(screen.getByRole('combobox', { name: es.workspaceLabel })); const option = await screen.findByRole('option', { name: 'Synthetic Workspace' }); fireEvent.pointerDown(option); fireEvent.click(option); expect(context.value.selectWorkspace).toHaveBeenCalledWith('synthetic-workspace') }
  if (state === 'create') expect(screen.getByRole('link', { name: es.createWorkspace })).toHaveAttribute('href', '/console/workspaces')
  if (state === 'denied') expect(screen.getByText(es.workspaceDenied)).toBeVisible()
  expect(screen.queryByRole('heading', { name: es.notFound })).toBeNull(); expect(calls()).toEqual([])
})

test('the client preserves encoded paths and starts executions with an empty body', async () => {
  const path = pathFor('ws/1'), trigger = `${path}/f%2F1/executions`
  setup({ [`GET ${path}`]: flowRows, [`POST ${path}`]: { flowId: 'f1' }, [`POST ${trigger}`]: { executionId: 'synthetic-execution' } })
  await listFlows('ws/1')
  await createFlowDraft('ws/1', 'Trimmed')
  await startFlowExecution('ws/1', 'f/1')
  expect(calls()).toEqual([...frozenRequests.slice(0, 2).map(({ url, method, body }) => ({ path: url, method, body: body ? JSON.parse(body) : undefined })), { path: trigger, method: 'POST', body: {} }])
})

test('missing names and statuses use legacy fallbacks while unknown statuses and invalid dates remain data', async () => {
  setup({ [`GET ${flowsPath}`]: { items: [
    { flowId: 'synthetic-unnamed', name: '', createdAt: 'invalid-date' },
    { flowId: 'synthetic-unknown', name: 'Unknown status', status: 'NewBackendStatus' },
  ] } }); open()
  const rowHeader = await screen.findByRole('rowheader', { name: /synthetic-unnamed/ })
  expect(rowHeader).toBeVisible()
  expect(rowHeader).toHaveTextContent(es.unpublished)
  expect(screen.getByRole('table')).toHaveTextContent(es.status.draft)
  expect(screen.getByRole('table')).toHaveTextContent('NewBackendStatus')
  expect(screen.getByRole('table')).toHaveTextContent('invalid-date')
})

test.each([422, 503])('run-now handles %s without exposing raw diagnostics or calling schedules', async (status) => {
  setup({ [`POST ${triggerPath}`]: () => Response.json({ code: 'NATIVE_DEFINITION_REJECTED', reason: 'Unsupported node: parallel-control', message: 'raw secret diagnostics' }, { status }) });
  open(); await ready(); await confirm();
  expect(await screen.findByTestId('flow-run-now-error')).toHaveTextContent(status === 422 ? 'parallel-control' : es.engineUnavailable);
  expect(screen.queryByText('raw secret diagnostics')).toBeNull();
  expect(calls().filter(({ method }) => method === 'POST')).toEqual([{ method: 'POST', path: triggerPath, body: {} }]);
  expect(calls().some(({ path }) => path.includes('/schedule/trigger'))).toBe(false);
});

test('run-now shows the step and the reason of a refused start', async () => {
  setup({ [`POST ${triggerPath}`]: () => Response.json({ code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: storage-get-2', errors: [{ code: 'NATIVE_DEFINITION_REJECTED', nodeId: 'storage-get-2', params: { reason: 'unreachable', nodeId: 'storage-get-2' } }] }, { status: 422 }) });
  open(); await ready(); await confirm();
  expect(await screen.findByTestId('flow-run-now-error')).toHaveTextContent('El paso "storage-get-2" no está conectado');
  expect(screen.getByTestId('flow-run-now-error')).not.toHaveTextContent('storage-get-2.');
});

test('a flow without a published version cannot start even with a legacy published status', async () => {
  setup({ [`GET ${flowsPath}`]: { items: [{ flowId: 'f1', name: 'Unpublished', status: 'published', publishedVersion: null }] } }); open();
  const button = await screen.findByRole('button', { name: /Ejecutar ahora no disponible/ });
  expect(button).toBeDisabled(); expect(button).toHaveAttribute('title', es.disabledReason); fireEvent.click(button);
  expect(calls().filter(({ method }) => method === 'POST')).toEqual([]);
  expect(calls().some(({ path }) => path.includes('/schedule/trigger'))).toBe(false);
});

inputDialogCases(async (inputs, failure) => {
  sessionStorage.removeItem('falcone:run-input:synthetic-user:synthetic-workspace:f1:1')
  setup({
    [`GET ${flowsPath}/f1/versions/1`]: { definition: { inputs } },
    [`POST ${triggerPath}`]: failure ? () => Response.json({ code: 'INVALID_INPUT', reason: failure === 'whole' ? 'Run input is too large' : 'Invalid run input: title', message: 'private server value' }, { status: 422 }) : { executionId: 'input-run' },
  })
  open(); await ready()
}, () => calls().find(({ method }) => method === 'POST')?.body)

test.each(['en', 'es'] as const)('Flow list shows real starts and explains only changed drafts in %s', async locale => {
 await i18n.changeLanguage(locale)
 setup({ [`GET ${flowsPath}`]: { items: [{ ...flowRows.items[0], hasUnpublishedChanges: true }, flowRows.items[1]] },
  [`GET ${flowsPath}/f1/schedule`]: (flowsEndpoints['flows.starts.schedule'].fixtures.success as EndpointResponse).body,
  [`GET ${flowsPath}/f1/webhooks`]: (flowsEndpoints['flows.starts.hooks'].fixtures.success as EndpointResponse).body,
 })
 open(); await ready()
 expect((await screen.findAllByText(/orders/))[0]).toBeVisible()
 expect(screen.queryByText(new URL('/v1/flow-hooks/address1', window.location.origin).href)).not.toBeInTheDocument()
 expect(screen.getByText(i18n.t('starts.published', { ns: 'pages.console-flow-designer-page' }))).toBeVisible()
 expect(screen.getAllByRole('region', { name: i18n.t('starts.title', { ns: 'pages.console-flow-designer-page' }) })).toHaveLength(1)
});

test('the flows description uses the workspace display name', async () => {
  context.value.workspaces = [{ workspaceId: 'synthetic-workspace', displayName: 'Readable workspace' }]
  setup(); open(); await ready()
  expect(screen.getByText(es.description.replace('{workspaceId}', 'Readable workspace'))).toBeVisible()
  expect(screen.queryByText(es.description.replace('{workspaceId}', 'synthetic-workspace'))).toBeNull()
})

test.each(['tenant_viewer', 'workspace_viewer', 'tenant_developer'])('%s can read published flows without a Run now button', async role => {
  context.roles = [role]; setup(); open(); await ready()
  expect(screen.queryByRole('button', { name: /Ejecutar ahora|Run now/ })).toBeNull()
  expect(calls()).toEqual([{ method: 'GET', path: flowsPath, body: undefined }])
})
