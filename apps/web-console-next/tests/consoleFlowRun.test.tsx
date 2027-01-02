import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { formatStepId } from '../src/pages/consoleFlowRun/formatStepId'
import ConsoleFlowRunPage from '../src/pages/consoleFlowRun'
import { PAYLOAD_DISPLAY_CAP, renderCappedPayload } from '../src/pages/consoleFlowRun/status'
import { cancelPath, executionPath, executionVariants, eventsPath, flowPath, flowRecord, retryPath, signalPath, sse } from './parity/pages/console-flow-run-page.manifest'
import { animations, canvas, openStream, sseResponse, xyflowStub } from './consoleFlowRun-support'
import { login, strictFetch } from './shell-support'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-flow-run-page.json'
import en from '../src/locales/en/pages.console-flow-run-page.json'

const context = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
const access = vi.hoisted(() => ({ decide: true }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => ({ can: (action: string) => action === 'flow.run' || (action === 'flow.approval.decide' && access.decide) }) }))
vi.mock('@xyflow/react', async (original) => (await import('./consoleFlowRun-support')).xyflowStub(await original<typeof import('@xyflow/react')>()))

let requests: ReturnType<typeof strictFetch>
const calls = () => requests.mock.mock.calls.map(([url, init]) => ({ path: String(url), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined }))
const count = (path: string, method = 'GET') => calls().filter((call) => call.path === path && call.method === method).length
function setup(variant: keyof typeof executionVariants = 'completed', routes: Record<string, unknown> = {}) {
  requests = strictFetch({ [`GET ${flowPath}`]: flowRecord, [`GET ${executionPath}`]: executionVariants[variant], ...routes })
}
function Probe() { const location = useLocation(); return <output data-testid="location">{location.pathname}</output> }
function open(path = '/console/flows/f1/runs/e1') {
  return render(<StrictMode><MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/console/flows/:flowId/runs/:executionId" element={<><ConsoleFlowRunPage /><Probe /></>} />
    <Route path="/missing" element={<ConsoleFlowRunPage />} />
  </Routes></MemoryRouter></StrictMode>)
}
const node = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!
async function ready() { await screen.findByTestId('react-flow-stub') }
beforeEach(() => {
  access.decide = true
  animations(); login()
  context.value = { activeWorkspaceId: 'synthetic-workspace', loading: false, error: null, workspaces: [], selectWorkspace: vi.fn() }
})
afterEach(() => requests?.verify())

test.each(['es', 'en'] as const)('renders a completed run statically with its persisted statuses in %s', async (locale) => {
  await i18n.changeLanguage(locale); setup(); open(); await ready()
  const copy = locale === 'es' ? es : en
  expect(calls().map(({ method, path }) => `${method} ${path}`).sort()).toEqual([`GET ${flowPath}`, `GET ${executionPath}`].sort())
  expect(screen.getByRole('heading', { name: 'Synthetic flow' })).toBeVisible()
  expect(screen.getByTestId('run-status-badge')).toHaveTextContent(copy.status.Completed)
  expect(screen.getByTestId('run-static-indicator')).toHaveTextContent(copy.staticIndicator)
  expect(screen.queryByTestId('run-streaming-indicator')).toBeNull()
  expect(screen.queryByTestId('run-apikey-input')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(count(eventsPath)).toBe(0)
  expect(node('start')).toHaveAccessibleName(`${copy.nodeTypes.task}: synthetic-task, ${locale === 'es' ? 'estado' : 'status'} ${copy.nodeStatus.completed}`)
  expect(within(node('start')).getByTestId('node-status-badge')).toHaveTextContent(copy.nodeStatus.completed)
  expect(screen.getByRole('link', { name: copy.flows })).toHaveAttribute('href', '/console/flows')
  expect(screen.getByRole('link', { name: copy.runs })).toHaveAttribute('href', '/console/flows/f1/runs')
  expect(canvas.ariaLabelConfig).toMatchObject({ 'controls.ariaLabel': copy.controls.ariaLabel, 'controls.zoomIn.ariaLabel': copy.zoomIn, 'controls.fitView.ariaLabel': copy.fitView })
})

test('selecting a node shows its payloads in code-blocks, its attempts in a timeline, and moves focus to the heading', async () => {
  setup('failed'); open(); await ready()
  fireEvent.click(node('done'))
  const heading = await screen.findByRole('heading', { name: 'done' })
  await waitFor(() => expect(heading).toHaveFocus())
  const panel = screen.getByTestId('run-node-detail-panel')
  expect(within(screen.getByTestId('run-node-error')).getByText('synthetic failure')).toBeVisible()
  expect(screen.queryByTestId('run-node-error-explanation')).toBeNull()
  expect(within(screen.getByTestId('run-node-error')).getByRole('region', { name: es.stack })).toHaveTextContent('Error: synthetic failure')
  const attempts = within(screen.getByTestId('run-node-attempts')).getByRole('list', { name: es.attempts })
  expect(within(attempts).getAllByRole('listitem')).toHaveLength(1)
  expect(within(panel).getByTestId('run-node-entrada-empty')).toHaveTextContent(es.payloadEmpty.replace('{name}', es.input))
  fireEvent.click(node('start'))
  await screen.findByRole('heading', { name: 'start' })
  expect(within(screen.getByTestId('run-node-payload-entrada')).getByRole('region', { name: es.input })).toHaveTextContent('"synthetic": "input"')
  expect(within(screen.getByTestId('run-node-payload-salida')).getByRole('region', { name: es.output })).toHaveTextContent('"synthetic": "output"')
  expect(within(screen.getByTestId('run-node-attempts')).getAllByRole('listitem')).toHaveLength(2)
  expect(screen.queryByTestId('run-node-entrada-truncated')).toBeNull()
})

test.each(['es', 'en'] as const)('a failed step says in words what each code means in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  // The AI step's refusals keep a sentence of their own (#2417).
  expect(Object.keys(copy.stepError)).toEqual(expect.arrayContaining(['LLM_BUDGET_EXCEEDED', 'LLM_PRICE_MISSING', 'LLM_CONNECTION_NOT_FOUND']))
  const codes = [...Object.keys(copy.stepError).filter((code) => code !== 'unknown'), 'SYNTHETIC_UNLISTED']
  const failed = { ...executionVariants.failed, nodes: executionVariants.failed.nodes!.map((entry) => entry.nodeId === 'done' ? { ...entry, error: { code: codes[0], message: codes[0] } } : entry) }
  setup('failed', { [`GET ${executionPath}`]: () => Response.json(failed) })
  for (const code of codes) {
    failed.nodes = failed.nodes.map((entry) => entry.nodeId === 'done' ? { ...entry, error: { code, message: code } } : entry)
    const view = open(); await ready()
    fireEvent.click(node('done'))
    const section = await screen.findByTestId('run-node-error')
    expect(within(section).getByText(code)).toBeVisible()
    expect(within(section).getByTestId('run-node-error-explanation').textContent)
      .toBe((copy.stepError as Record<string, string>)[code] ?? copy.stepError.unknown)
    view.unmount()
  }
}, 60_000)

test.each([['payload-4095', false], ['payload-4096', false], ['payload-4097', true]] as const)('the display cap at %s truncates only past 4096 characters', async (variant, truncated) => {
  setup(variant); open(); await ready(); fireEvent.click(node('start')); await screen.findByRole('heading', { name: 'start' })
  const output = screen.getByTestId('run-node-payload-salida')
  const full = JSON.stringify(executionVariants[variant].nodes![0].output, null, 2)
  expect(full.length).toBe(Number(variant.slice(-4)))
  const text = Array.from(output.querySelectorAll('[data-line]')).map((line) => line.textContent).join('\n')
  if (truncated) {
    expect(text).toBe(`${full.slice(0, PAYLOAD_DISPLAY_CAP)}…`)
    expect(screen.getByTestId('run-node-salida-truncated')).toHaveTextContent(es.truncated)
    expect(within(output).getByRole('region', { name: es.payloadTruncated.replace('{name}', es.output) })).toBeVisible()
  } else {
    expect(text).toBe(full); expect(screen.queryByTestId('run-node-salida-truncated')).toBeNull()
  }
  expect(screen.queryByTestId('run-node-entrada-truncated')).toBeNull()
})

test('the truncation badge is translated and the full payload stays in memory', async () => {
  await i18n.changeLanguage('en'); setup('payload-4097'); open(); await ready(); fireEvent.click(node('start'))
  expect(await screen.findByTestId('run-node-salida-truncated')).toHaveTextContent('truncated · 4 KB display limit')
  const value = executionVariants['payload-4097'].nodes![0].output as { value: string }
  expect(renderCappedPayload(value as never).text.length).toBe(PAYLOAD_DISPLAY_CAP + 1)
  expect(JSON.stringify(value, null, 2).length).toBe(4097)
})

test('a string payload renders unquoted and a null payload shows the muted dash', () => {
  expect(renderCappedPayload('plain')).toEqual({ text: 'plain', truncated: false })
  expect(renderCappedPayload(null)).toEqual({ text: '', truncated: false })
  expect(renderCappedPayload({ a: [1] })).toEqual({ text: '{\n  "a": [\n    1\n  ]\n}', truncated: false })
})

test('string and null payloads in the inspector, and a node with no attempts', async () => {
  setup('payload-string-and-null'); open(); await ready(); fireEvent.click(node('start')); await screen.findByRole('heading', { name: 'start' })
  expect(within(screen.getByTestId('run-node-payload-entrada')).getByRole('region', { name: es.input })).toHaveTextContent(/^plain synthetic text/)
  expect(screen.getByTestId('run-node-salida-empty')).toHaveTextContent('—')
  expect(within(screen.getByTestId('run-node-attempts')).getByText(es.noAttempts)).toBeVisible()
})

test('Cancelar is disabled on a terminal run, Reintentar is hidden on a running one, approval buttons need a waiting node', async () => {
  setup('completed'); const first = open(); await ready()
  expect(screen.getByTestId('run-cancel-button')).toBeDisabled()
  expect(screen.getByTestId('run-retry-button')).toBeVisible()
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
  first.unmount()
  setup('running', { [`GET ${eventsPath}`]: () => sseResponse() }); open(); await ready()
  expect(screen.getByTestId('run-cancel-button')).toBeEnabled()
  expect(screen.queryByTestId('run-retry-button')).toBeNull()
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
  expect(screen.queryByTestId('run-reject-button')).toBeNull()
})

test('Cancelar confirms, POSTs the cancellation, reloads and announces the result', async () => {
  setup('running', { [`GET ${eventsPath}`]: () => sseResponse(), [`POST ${cancelPath}`]: { executionId: 'e1', status: 'Canceled' } }); open(); await ready()
  fireEvent.click(screen.getByTestId('run-cancel-button'))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent(es.dialog.cancel.description)
  expect(count(cancelPath, 'POST')).toBe(0)
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(count(cancelPath, 'POST')).toBe(1))
  expect(calls().find((call) => call.path === cancelPath)!.body).toBeUndefined()
  await waitFor(() => expect(count(executionPath)).toBe(2))
  expect(count(flowPath)).toBe(2)
  expect((await screen.findAllByText(es.cancelledResult)).length).toBeGreaterThan(0)
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(screen.getByTestId('run-cancel-button')).toHaveFocus()
})

test('dismissing a confirmation sends nothing and returns focus to its button', async () => {
  setup('failed'); open(); await ready()
  fireEvent.click(screen.getByTestId('run-retry-button')); await screen.findByRole('alertdialog')
  fireEvent.click(screen.getByTestId('confirm-action-cancel'))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(count(retryPath, 'POST')).toBe(0)
  await waitFor(() => expect(screen.getByTestId('run-retry-button')).toHaveFocus())
})

test('Reintentar POSTs the retry, announces it and navigates to the returned execution', async () => {
  setup('failed', { [`POST ${retryPath}`]: { executionId: 'e2', status: 'Running' }, 'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/executions/e2': executionVariants.completed })
  open(); await ready()
  fireEvent.click(screen.getByTestId('run-retry-button')); await screen.findByRole('alertdialog')
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/console/flows/f1/runs/e2'))
  expect(calls().find((call) => call.path === retryPath)).toEqual({ path: retryPath, method: 'POST', body: undefined })
  expect((await screen.findAllByText(es.retriedResult.replace('{id}', 'e2'))).length).toBeGreaterThan(0)
  await waitFor(() => expect(count('/v1/flows/workspaces/synthetic-workspace/flows/f1/executions/e2')).toBe(1))
})

test.each([['approve', true], ['reject', false]] as const)('%s signals the waiting node with {approved, nodeId} and reloads', async (action, approved) => {
  setup('waiting-approval', { [`GET ${eventsPath}`]: () => sseResponse(), [`POST ${signalPath}`]: { executionId: 'e1', signal: 'review', delivered: true } }); open(); await ready()
  fireEvent.click(screen.getByTestId(`run-${action}-button`))
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent(es.dialog[action].title)
  expect(dialog).toHaveTextContent('review')
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(count(signalPath, 'POST')).toBe(1))
  expect(calls().find((call) => call.path === signalPath)!.body).toEqual({ approved, nodeId: 'review' })
  await waitFor(() => expect(count(executionPath)).toBe(2))
  expect((await screen.findAllByText(es[approved ? 'approvedResult' : 'rejectedResult'].replace('{node}', 'review'))).length).toBeGreaterThan(0)
})

const waiting = executionVariants['waiting-approval']
const decidedRun = (decision: { approved: boolean; decidedBy: string | null; decidedAt: string }) => ({ ...waiting, nodes: waiting.nodes!.map((step) => step.nodeId === 'review' ? { ...step, status: 'completed' as const, decision } : step) })
const decisionText = (key: keyof typeof es.approval, person: string) => {
  const [before, after] = es.approval[key].replace('{node}', 'review').replace('{person}', person).split('{time}')
  return new RegExp(`${before}.+2026.+${after.replace('.', '\\.')}`)
}

test('a waiting step is named; its buttons show only to someone who may decide', async () => {
  access.decide = false
  setup('waiting-approval', { [`GET ${eventsPath}`]: () => sseResponse() }); open(); await ready()
  expect(screen.getByTestId('run-approval-waiting')).toHaveTextContent(es.approval.waiting.replace('{node}', 'review'))
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
  expect(screen.queryByTestId('run-reject-button')).toBeNull()
})

test.each([
  ['approved', true, 'synthetic-person'], ['rejected', false, 'synthetic-person'], ['rejectedByTimeLimit', false, null],
] as const)('a decided step shows %s, the person and the time', async (key, approved, decidedBy) => {
  setup('completed', { [`GET ${executionPath}`]: { ...decidedRun({ approved, decidedBy, decidedAt: '2026-01-01T00:00:02Z' }), status: 'Completed' } }); open(); await ready()
  expect(screen.getByTestId('run-approval-decision')).toHaveTextContent(decisionText(key, decidedBy ?? ''))
  expect(screen.queryByTestId('run-approval-waiting')).toBeNull()
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
})

test('a decision refused because someone else decided first reloads and shows theirs', async () => {
  let reads = 0
  setup('waiting-approval', {
    [`GET ${executionPath}`]: () => Response.json(reads++ ? decidedRun({ approved: false, decidedBy: 'synthetic-person', decidedAt: '2026-01-01T00:00:02Z' }) : waiting),
    [`GET ${eventsPath}`]: () => sseResponse(),
    [`POST ${signalPath}`]: () => Response.json({ code: 'ALREADY_DECIDED', message: 'synthetic-backend-reason' }, { status: 409 }),
  }); open(); await ready()
  fireEvent.click(screen.getByTestId('run-approve-button')); await screen.findByRole('alertdialog')
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  expect(await screen.findByTestId('run-approval-decision')).toHaveTextContent(decisionText('rejected', 'synthetic-person'))
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
})

test('a failed action keeps the view, shows the message beside the toolbar and announces it', async () => {
  setup('running', { [`GET ${eventsPath}`]: () => sseResponse(), [`POST ${cancelPath}`]: () => Response.json({ code: 'FORBIDDEN', message: 'synthetic-backend-reason' }, { status: 403 }) }); open(); await ready()
  fireEvent.click(screen.getByTestId('run-cancel-button')); await screen.findByRole('alertdialog')
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  expect(await screen.findByTestId('run-action-error')).toHaveTextContent(`${es.errors['403']} synthetic-backend-reason`)
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(count(executionPath)).toBe(1)
  expect(screen.getByTestId('react-flow-stub')).toBeVisible()
  expect(screen.getByTestId('run-status-badge')).toHaveTextContent(es.status.Running)
})

test('no definition replaces the canvas and hides the toolbar', async () => {
  setup('completed', { [`GET ${flowPath}`]: { ...flowRecord, definition: undefined } }); open()
  expect(await screen.findByRole('heading', { name: es.noDefinition })).toBeVisible()
  expect(screen.queryByTestId('react-flow-stub')).toBeNull()
  expect(screen.queryByTestId('run-action-toolbar')).toBeNull()
})

test('the loading state shows a skeleton while the definition and execution load', async () => {
  let release!: () => void
  setup('completed', { [`GET ${executionPath}`]: () => new Promise<Response>((resolve) => { release = () => resolve(Response.json(executionVariants.completed)) }) }); open()
  expect(await screen.findByTestId('run-loading')).toHaveAttribute('aria-busy', 'true')
  release(); await ready()
})

test('without a workspace the blocked state renders and nothing is requested', async () => {
  context.value = { ...context.value, activeWorkspaceId: null }; setup(); open()
  expect(await screen.findByRole('heading', { name: es.blocked })).toBeVisible()
  expect(screen.getByText(es.workspaceDescription)).toBeVisible()
  expect(calls()).toEqual([])
})

test('a missing identifier shows the blocked state with Volver a Flujos', async () => {
  setup(); open('/missing')
  expect(await screen.findByRole('heading', { name: es.blocked })).toBeVisible()
  expect(screen.getByRole('link', { name: es.backToFlows })).toHaveAttribute('href', '/console/flows')
  expect(calls()).toEqual([])
})

test('403 renders the no-access state with the backend reason and no request-access action', async () => {
  setup('completed', { [`GET ${executionPath}`]: () => Response.json({ code: 'FORBIDDEN', message: 'synthetic-backend-reason' }, { status: 403 }) }); open()
  expect(await screen.findByRole('heading', { name: es.noAccess })).toBeVisible()
  expect(screen.getByText('synthetic-backend-reason')).toBeVisible()
  expect(screen.queryByRole('button', { name: /acceso|access/i })).toBeNull()
})

test('404 renders not-found with a link back to the run history', async () => {
  setup('completed', { [`GET ${executionPath}`]: () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }) }); open()
  expect(await screen.findByRole('heading', { name: es.notFound })).toBeVisible()
  expect(screen.getByRole('link', { name: es.backToRuns })).toHaveAttribute('href', '/console/flows/f1/runs')
})

test.each([[500, 'req_synthetic_run'], [undefined, '']] as const)('status %s renders the error panel with its request id and a working retry', async (status, requestId) => {
  let attempt = 0
  setup('completed', { [`GET ${executionPath}`]: () => {
    if (++attempt === 1) { if (status) return Response.json({ code: 'HTTP_500', requestId }, { status }); throw new TypeError('network') }
    return Response.json(executionVariants.completed)
  } }); open()
  expect(await screen.findByRole('heading', { name: es.errorTitle })).toBeVisible()
  if (requestId) expect(screen.getByText(requestId)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: es.retry })); await ready()
  expect(count(executionPath)).toBe(2)
})

test('a failure while reloading keeps the rendered run and shows an inline notice', async () => {
  let loads = 0
  setup('running', { [`GET ${eventsPath}`]: () => sseResponse(), [`GET ${executionPath}`]: () => ++loads === 1 ? Response.json(executionVariants.running) : Response.json({ code: 'HTTP_500' }, { status: 500 }), [`POST ${cancelPath}`]: { executionId: 'e1', status: 'Canceled' } }); open(); await ready()
  fireEvent.click(screen.getByTestId('run-cancel-button')); await screen.findByRole('alertdialog'); fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  expect(await screen.findByTestId('run-reload-error')).toHaveTextContent(es.loadFailed)
  expect(screen.getByTestId('react-flow-stub')).toBeVisible()
})

test('an execution id with reserved characters is requested encoded', async () => {
  const path = '/v1/flows/workspaces/synthetic-workspace/flows/f1/executions/a%3Ab%2Fc'
  setup('completed', { [`GET ${path}`]: executionVariants.completed }); requests.mock.mockClear()
  vi.stubGlobal('fetch', requests.mock)
  open(`/console/flows/f1/runs/${encodeURIComponent('a:b/c')}`); await ready()
  expect(count(path)).toBe(1)
})

test('both catalogs expose the same keys and the Spanish copy is the default', () => {
  const keys = (value: Record<string, unknown>, prefix = ''): string[] => Object.entries(value).flatMap(([key, child]) => typeof child === 'string' ? [prefix + key] : keys(child as Record<string, unknown>, `${prefix}${key}.`))
  expect(keys(es).sort()).toEqual(keys(en).sort())
  expect(i18n.getFixedT('es', 'pages.console-flow-run-page')('actions.cancel')).toBe('Cancelar')
})


test('run page shows input and result and explains that running again uses the same input', async () => {
  await i18n.changeLanguage('en')
  setup('completed', { [`GET ${executionPath}`]: { ...executionVariants.completed, input: { title: 'Tester input' }, result: { answer: 42 } }, [`POST ${retryPath}`]: { executionId: 'again' }, [`GET ${flowPath}/executions/again`]: { ...executionVariants.completed, executionId: 'again' } })
  open(); await ready()
  expect(screen.getByTestId('run-input')).toHaveTextContent('Tester input')
  expect(screen.getByTestId('run-result')).toHaveTextContent('42')
  fireEvent.click(screen.getByTestId('run-retry-button'))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('The same input and flow version are used')
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(calls().filter(({ method }) => method === 'POST')).toEqual([{ method: 'POST', path: retryPath, body: undefined }]))
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/runs/again'))
})

test.each([{}, null])('running again preserves an empty native input %j with its original published version', async (input) => {
  await i18n.changeLanguage('en')
  setup('completed', { [`GET ${flowPath}/versions/2`]: { definition: { inputs: {} } }, [`GET ${executionPath}`]: { ...executionVariants.completed, version: '2', input, result: null }, [`POST ${retryPath}`]: { executionId: 'again' }, [`GET ${flowPath}/executions/again`]: { ...executionVariants.completed, executionId: 'again' } })
  open(); await ready()
  fireEvent.click(screen.getByTestId('run-retry-button'))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('The same input and flow version are used')
  fireEvent.click(await screen.findByTestId('confirm-action-confirm'))
  await waitFor(() => expect(calls().filter(({ method }) => method === 'POST')).toEqual([{ method: 'POST', path: retryPath, body: undefined }]))
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/runs/again'))
})

test('unknown Temporal input keeps the retry route without promising the same input', async () => {
  await i18n.changeLanguage('en')
  setup('completed', { [`GET ${flowPath}/versions/2`]: { definition: { inputs: { title: { type: 'string' } } } }, [`GET ${executionPath}`]: { ...executionVariants.completed, version: '2', input: null }, [`POST ${retryPath}`]: { executionId: 'again' }, [`GET ${flowPath}/executions/again`]: { ...executionVariants.completed, executionId: 'again' } })
  open(); await ready()
  fireEvent.click(screen.getByTestId('run-retry-button'))
  expect(await screen.findByRole('alertdialog')).not.toHaveTextContent('The same input and flow version are used')
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(calls().filter(({ method }) => method === 'POST')).toEqual([{ method: 'POST', path: retryPath, body: undefined }]))
})

test('a native Function step links to the operation call address', async () => {
  setup('completed', { [`GET ${executionPath}`]: { ...executionVariants.completed, nodes: [{ nodeId: 'start', status: 'completed', functionCall: { resourceId: 'function/id', activationId: 'call/id' } }] } })
  open(); await ready()
  fireEvent.click(document.querySelector('.react-flow__node[data-id="start"]')!)
  expect(await screen.findByTestId('run-function-call')).toHaveAttribute('href', '/console/functions?function=function%2Fid&activation=call%2Fid')
})

const realm = 'synthetic-realm'
const usersPath = `/v1/iam/realms/${realm}/users?page%5Bsize%5D=100`
const users = { items: [{ userId: 'synthetic-person', username: 'synthetic-name', enabled: true }] }

test.each((['es', 'en'] as const).flatMap((locale) => ([
  ['a known person by user name', 'synthetic-person', () => Response.json(users), () => 'synthetic-name', 1],
  ['an unknown person by id', 'synthetic-stranger', () => Response.json(users), () => 'synthetic-stranger', 1],
  ['the signed-in person as you', 'synthetic-user', () => Response.json(users), (you: string) => you, 0],
  ['the id when the users cannot be read', 'synthetic-person', () => Response.json({}, { status: 403 }), () => 'synthetic-person', 1],
] as const).map((row) => [locale, ...row] as const)))('%s: a decided step shows %s', async (locale, _name, decidedBy, reply, shown, reads) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  context.value = { ...context.value, activeTenantId: 'synthetic-tenant', tenants: [{ tenantId: 'synthetic-tenant', identityContext: { consoleUserRealm: realm } }] }
  setup('completed', { [`GET ${executionPath}`]: { ...decidedRun({ approved: true, decidedBy, decidedAt: '2026-01-01T00:00:02Z' }), status: 'Completed' }, [`GET ${usersPath}`]: reply })
  open(); await ready()
  const expected = copy.approval.approved.replace('{node}', 'review').replace('{person}', shown(copy.approval.you)).split('{time}')[0]
  await waitFor(() => expect(screen.getByTestId('run-approval-decision')).toHaveTextContent(expected))
  if (reads) await waitFor(() => expect(count(usersPath)).toBeGreaterThan(0))
  else expect(count(usersPath)).toBe(0)
})

test.each([['approve', true], ['reject', false]] as const)('the %s dialog sends its optional comment', async (action, approved) => {
  setup('waiting-approval', { [`GET ${eventsPath}`]: () => sseResponse(), [`POST ${signalPath}`]: { executionId: 'e1', signal: 'review', delivered: true } }); open(); await ready()
  fireEvent.click(screen.getByTestId(`run-${action}-button`))
  const field = within(await screen.findByRole('alertdialog')).getByRole('textbox', { name: es.commentLabel })
  expect(field).toHaveAttribute('maxlength', '1000')
  fireEvent.change(field, { target: { value: '  Checked with the owner  ' } })
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(count(signalPath, 'POST')).toBe(1))
  expect(calls().find((call) => call.path === signalPath)!.body).toEqual({ approved, nodeId: 'review', comment: 'Checked with the owner' })
})

test.each(['en', 'es'] as const)('shows the pinned approvers and hides decision buttons for other callers in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const detail = { ...waiting, nodes: waiting.nodes!.map(step => step.nodeId === 'review' ? { ...step, approvalPolicy: { approvers: ['user:release-reviewer', 'role:workspace_admin'], canDecide: false } } : step) }
  setup('waiting-approval', { [`GET ${executionPath}`]: detail, [`GET ${eventsPath}`]: () => sseResponse() }); open(); await ready()
  expect(screen.getByText(copy.approval.allowed.replace('{approvers}', 'user:release-reviewer, role:workspace_admin'))).toBeVisible()
  expect(screen.getByText(copy.approval.notAllowed)).toBeVisible()
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
  expect(screen.queryByTestId('run-reject-button')).toBeNull()
})

test.each([['en', true], ['en', false], ['es', true], ['es', false]] as const)('shows decision buttons for a matching approver in %s with console permission %s', async (locale, permission) => {
  access.decide = permission
  await i18n.changeLanguage(locale)
  const detail = { ...waiting, nodes: waiting.nodes!.map(step => step.nodeId === 'review' ? { ...step, approvalPolicy: { approvers: ['user:release-reviewer'], canDecide: true } } : step) }
  setup('waiting-approval', { [`GET ${executionPath}`]: detail, [`GET ${eventsPath}`]: () => sseResponse() }); open(); await ready()
  expect(screen.getByTestId('run-approve-button')).toBeVisible()
  expect(screen.getByTestId('run-reject-button')).toBeVisible()
  expect(screen.queryByText((locale === 'es' ? es : en).approval.notAllowed)).toBeNull()
})

test('a live approval refreshes eligibility before exposing decision buttons', async () => {
  const stream = openStream()
  let reads = 0
  let finishRefresh!: (value: Response) => void
  const refreshed = new Promise<Response>(resolve => { finishRefresh = resolve })
  setup('running', { [`GET ${executionPath}`]: () => reads++ === 0 ? Response.json(executionVariants.running) : refreshed, [`GET ${eventsPath}`]: () => stream.response })
  open(); await ready()
  stream.push(sse.waitingLive)
  await waitFor(() => expect(reads).toBe(2))
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
  expect(screen.queryByTestId('run-reject-button')).toBeNull()
  finishRefresh(Response.json({ ...waiting, nodes: waiting.nodes!.map(step => step.nodeId === 'review' ? { ...step, approvalPolicy: { approvers: ['user:someone-else'], canDecide: false } } : step) }))
  await screen.findByText(/user:someone-else/)
  expect(screen.queryByTestId('run-approve-button')).toBeNull()
  stream.end()
})

test('a removed approval role refreshes eligibility after the decision is refused', async () => {
  let reads = 0
  const detail = (canDecide: boolean) => ({ ...waiting, nodes: waiting.nodes!.map(step => step.nodeId === 'review' ? { ...step, approvalPolicy: { approvers: ['role:workspace_admin'], canDecide } } : step) })
  setup('waiting-approval', {
    [`GET ${executionPath}`]: () => Response.json(detail(reads++ === 0)),
    [`GET ${eventsPath}`]: () => sseResponse(),
    [`POST ${signalPath}`]: () => Response.json({ code: 'APPROVER_NOT_ALLOWED' }, { status: 403 }),
  })
  open(); await ready()
  fireEvent.click(screen.getByTestId('run-approve-button'))
  fireEvent.click(await screen.findByTestId('confirm-action-confirm'))
  await waitFor(() => expect(reads).toBe(2))
  await waitFor(() => expect(screen.queryByTestId('run-approve-button')).toBeNull())
  expect(screen.queryByTestId('run-reject-button')).toBeNull()
})

test.each(['en', 'es'] as const)('parallel approvals show every policy and select an eligible step in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const review = waiting.nodes!.find(step => step.nodeId === 'review')!
  const detail = { ...waiting, nodes: [
    { ...review, approvalPolicy: { approvers: ['user:ana'], canDecide: false } },
    { ...review, nodeId: 'second-review', approvalPolicy: { approvers: ['user:ben'], canDecide: true } },
  ] }
  const secondSignal = signalPath.replace('/review', '/second-review')
  setup('waiting-approval', { [`GET ${executionPath}`]: detail, [`GET ${eventsPath}`]: () => sseResponse(), [`POST ${secondSignal}`]: { delivered: true } }); open(); await ready()
  expect(screen.getByText(copy.approval.allowed.replace('{approvers}', 'user:ana'))).toBeVisible()
  expect(screen.getByText(copy.approval.allowed.replace('{approvers}', 'user:ben'))).toBeVisible()
  fireEvent.click(screen.getByTestId('run-approve-button'))
  fireEvent.click(await screen.findByTestId('confirm-action-confirm'))
  await waitFor(() => expect(calls().some(call => call.path === secondSignal)).toBe(true))
})

test.each(['en', 'es'] as const)('native run controls retain the original failure beside the failure result in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup('failed', { [`GET ${executionPath}`]: { ...executionVariants.failed,
    error: { code: 'TASK_FAILED', message: 'Original step failed' }, onFailure: { notificationSent: true },
    parentRun: { flowId: 'parent', executionId: 'parent-run' },
  } })
  open(); await ready()
  expect(screen.getByText('Original step failed')).toBeVisible()
  expect(screen.getByRole('heading', { name: copy.failureResult })).toBeVisible()
  expect(screen.getByText(/"notificationSent": true/)).toBeVisible()
  expect(screen.getByRole('link', { name: copy.parentRun })).toHaveAttribute('href', '/console/flows/parent/runs/parent-run')
})

test.each(['en', 'es'] as const)('native run explains that its time limit passed in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup('failed', { [`GET ${executionPath}`]: { ...executionVariants.failed, error: { code: 'RUN_TIMEOUT' } } })
  open(); await ready()
  expect(screen.getByText(copy.runTimeLimitPassed)).toBeVisible()
})

test.each(['en', 'es'] as const)('loop item status and child links appear in the folded inspector list in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const { Inspector } = await import('../src/pages/consoleFlowRun/Inspector')
  render(<MemoryRouter><Inspector nodeId="loop" liveStatus={null} onClose={vi.fn()} detail={{ nodeId: 'loop', status: 'completed', input: null, output: null, error: null, attempts: [],
    loop: { done: 1, failed: 0, total: 1, items: [{ index: 0, status: 'completed', result: 'ok', error: null, childRun: { flowId: 'child', executionId: 'child-run' } }] },
  }} /></MemoryRouter>)
  const summary = screen.getByText(copy.loopItems)
  expect(summary.closest('details')).not.toHaveAttribute('open')
  fireEvent.click(summary)
  expect(screen.getByText(copy.loopItemStatus.replace('{index}', '0').replace('{status}', copy.nodeStatus.completed))).toBeInTheDocument()
  expect(screen.getByRole('link', { name: copy.childRun })).toHaveAttribute('href', '/console/flows/child/runs/child-run')
})

test.each(['en', 'es'] as const)('fail-fast loop shows finished counts and item errors in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const { Inspector } = await import('../src/pages/consoleFlowRun/Inspector')
  render(<MemoryRouter><Inspector nodeId="loop" liveStatus={null} onClose={vi.fn()} detail={{ nodeId: 'loop', status: 'failed', input: null, output: null, error: null, attempts: [],
    loop: { ended: true, done: 3, failed: 1, items: [{ index: 3, status: 'failed', result: null, error: { message: 'Item failed' } }] },
  }} /></MemoryRouter>)
  expect(screen.getByText(locale === 'en' ? '3 done, 1 failed' : '3 completados, 1 fallido')).toBeVisible()
  expect(screen.queryByText(copy.loopStarted)).not.toBeInTheDocument()
  const summary = screen.getByText(copy.loopItems)
  expect(summary.closest('details')).not.toHaveAttribute('open')
  expect(screen.getByText(/Item failed/)).toBeInTheDocument()
})

test.each(['en', 'es'] as const)('terminal loop without observed items never says running in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const { Inspector } = await import('../src/pages/consoleFlowRun/Inspector')
  for (const status of ['completed', 'failed', 'skipped'] as const) {
    const view = render(<MemoryRouter><Inspector nodeId="loop" liveStatus={null} onClose={vi.fn()} detail={{ nodeId: 'loop', status, input: null, output: null, error: null, attempts: [], loop: { done: 0, failed: 0, items: [] } }} /></MemoryRouter>)
    expect(screen.getByText(locale === 'en' ? '0 done, 0 failed' : '0 completados, 0 fallidos')).toBeVisible()
    expect(screen.queryByText(copy.loopStarted)).not.toBeInTheDocument()
    view.unmount()
  }
})

test.each(['Completed', 'Failed', 'TimedOut', 'Canceled'] as const)('keeps the engine run result %s when an earlier failure was handled', async status => {
  await i18n.changeLanguage('en')
  const definition = structuredClone(flowRecord.definition!)
  definition.nodes.find(node => node.id === 'start')!.onError = { next: 'done' }
  const execution = {
    ...executionVariants.completed,
    status,
    nodes: [
      { nodeId: 'start', status: 'failed', handledNext: 'done', error: { code: 'TASK_TIMEOUT', message: 'Payment outcome unknown' } },
      { nodeId: 'done', status: status === 'Failed' ? 'failed' : 'completed', ...(status === 'Failed' ? { error: { code: 'TASK_FAILED', message: 'Notification failed' } } : {}) },
    ],
  }
  setup('completed', { [`GET ${flowPath}`]: { ...flowRecord, definition }, [`GET ${executionPath}`]: execution })
  open(); await ready()
  expect(screen.getByTestId('run-status-badge')).toHaveTextContent(en.status[status])
  expect(within(node('start')).getByTestId('node-status-badge')).toHaveTextContent(en.failedHandled)
  const errorEdge = canvas.edges.find(edge => edge.data?.kind === 'onError')
  expect(errorEdge).toMatchObject({ source: 'start', target: 'done', style: { strokeDasharray: '6 4', strokeWidth: 3 } })
  fireEvent.click(node('start'))
  expect(await screen.findByTestId('handled-error-path')).toHaveTextContent('done')
  fireEvent.click(node('done'))
  await waitFor(() => expect(screen.queryByTestId('handled-error-path')).toBeNull())
  if (status === 'Failed') expect(within(node('done')).getByTestId('node-status-badge')).toHaveTextContent(en.nodeStatus.failed)
  expect(screen.getByTestId('run-status-badge')).toHaveTextContent(en.status[status])
})

test.each(['en', 'es'] as const)('announces the handled path when a live reload learns it in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const stream = openStream()
  let reads = 0
  const definition = structuredClone(flowRecord.definition!)
  definition.nodes[0].onError = { next: 'done' }
  setup('running', {
    [`GET ${flowPath}`]: { ...flowRecord, definition },
    [`GET ${eventsPath}`]: () => stream.response,
    [`GET ${executionPath}`]: () => Response.json(reads++ === 0 ? executionVariants.running : { ...executionVariants.running, nodes: [{ nodeId: 'start', status: 'failed', handledNext: 'done' }] }),
  })
  open(); await ready()
  expect(screen.queryByText(copy.handledStatusChanged.replace('{node}', 'start').replace('{next}', 'done'))).toBeNull()
  await act(async () => { stream.push('id: 1\nevent: node-status\ndata: {"nodeId":"start","status":"failed","attemptNumber":1}\n\n') })
  await waitFor(() => expect(reads).toBe(2))
  const message = copy.handledStatusChanged.replace('{node}', 'start').replace('{next}', 'done')
  expect(await screen.findByText(message)).toBeInTheDocument()
  expect(screen.getAllByText(message)).toHaveLength(1)
})

test.each(['en', 'es'] as const)('continuation has two named confirmations and sends explicit consent only after the second in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  let attempt = 0
  setup('failed', { [`POST ${retryPath}`]: () => ++attempt === 1
    ? Response.json({ code: 'RUN_OUTCOME_UNKNOWN', message: 'Unknown', stepIds: ['pay', '["map","loop",1]'] }, { status: 409 })
    : Response.json({ executionId: 'continued', status: 'Running' }),
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/executions/continued': executionVariants.completed })
  open(); await ready()
  const buttons = within(screen.getByTestId('run-action-toolbar')).getAllByRole('button')
  expect(buttons[0]).toHaveTextContent(copy.actions.continue)
  expect(buttons[1]).toHaveTextContent(copy.actions.retry)
  fireEvent.click(buttons[0])
  let dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveAccessibleName(copy.dialog.continue.title)
  expect(dialog).toHaveTextContent(copy.keptSteps.split('{')[0])
  expect(dialog).toHaveTextContent(copy.restartSteps.split('{')[0])
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveAccessibleName(copy.dialog.unknown.title))
  dialog = screen.getByRole('alertdialog')
  expect(dialog).toHaveTextContent(locale === 'en' ? 'pay, loop, item 1' : 'pay, loop, elemento 1')
  expect(calls().filter(call => call.method === 'POST').map(call => call.body)).toEqual([{ from: 'failed', repeatUnknown: false }])
  fireEvent.click(within(dialog).getByTestId('confirm-action-confirm'))
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/runs/continued'))
  expect(calls().filter(call => call.method === 'POST').map(call => call.body)).toEqual([{ from: 'failed', repeatUnknown: false }, { from: 'failed', repeatUnknown: true }])
  const keys = requests.mock.mock.calls.filter(([url, init]) => String(url) === retryPath && init?.method === 'POST').map(([, init]) => new Headers(init?.headers).get('Idempotency-Key'))
  expect(keys[0]).toBeTruthy(); expect(keys[1]).toBeTruthy(); expect(keys[0]).not.toBe(keys[1])
})

test('continued runs show source, continuation links and kept output with original attempt times', async () => {
  await i18n.changeLanguage('en')
  setup('completed', { [`GET ${executionPath}`]: { ...executionVariants.completed, continuedFrom: 'source', continuations: ['next'], resumedFrom: ['done'], nodes: [{ nodeId: 'start', status: 'completed', reused: true, output: { token: '***' }, attempts: [{ status: 'completed', startedAt: '2027-01-01T10:00:00Z', completedAt: '2027-01-01T10:01:00Z' }] }] } })
  open(); await ready()
  expect(screen.getByRole('link', { name: 'source' })).toHaveAttribute('href', '/console/flows/f1/runs/source')
  expect(screen.getByRole('link', { name: 'next' })).toHaveAttribute('href', '/console/flows/f1/runs/next')
  fireEvent.click(node('start'))
  expect(await screen.findByRole('link', { name: en.sourceRun })).toHaveAttribute('href', '/console/flows/f1/runs/source')
  expect(screen.getByTestId('run-node-payload-salida')).toHaveTextContent('***')
})

for (const locale of ['en', 'es'] as const) test.each([
  ['2027-01-01T10:00:00Z', '2027-01-01T10:01:00Z'],
  [null, null],
  ['2027-01-01T10:00:00Z', null],
  [null, '2027-01-01T10:01:00Z'],
])(`kept loop items show localized original times only when both exist in ${locale}: %s, %s`, async (startedAt, endedAt) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup('completed', { [`GET ${executionPath}`]: {
    ...executionVariants.completed, continuedFrom: 'source',
    nodes: [{ nodeId: 'start', status: 'completed', loop: { done: 1, failed: 0, total: 1,
      items: [{ index: 0, status: 'completed', reused: true, startedAt, endedAt, result: { token: '***' }, error: null }],
    } }],
  } })
  open(); await ready(); fireEvent.click(node('start'))
  const loop = await screen.findByTestId('run-loop-progress')
  fireEvent.click(within(loop).getByText(copy.loopItems))
  const source = within(loop).getByRole('link', { name: copy.sourceRun })
  expect(source).toHaveAttribute('href', '/console/flows/f1/runs/source')
  expect(loop).toHaveTextContent('***')
  const provenance = source.parentElement!
  if (startedAt && endedAt) {
    const formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' })
    expect(provenance).toHaveTextContent(i18n.getFixedT(locale, 'pages.console-flow-run-page')('originalTimeRange', {
      start: formatter.format(new Date(startedAt)), end: formatter.format(new Date(endedAt)),
    }))
    expect(provenance).not.toHaveTextContent(startedAt)
    expect(provenance).not.toHaveTextContent(endedAt)
  } else {
    expect(provenance.textContent?.trim()).toBe(`${copy.takenOver} ${copy.sourceRun}`)
  }
})

test.each(['en', 'es'] as const)('saved continuation step names are shown without guessing from current statuses in %s', async locale => {
  await i18n.changeLanguage(locale)
  setup('failed', { [`GET ${executionPath}`]: { ...executionVariants.failed, continuationPreview: { kept: ['review', '["map","loop",0]'], restarted: ['pay', '["map","loop",1]'] }, continuations: ['existing-run'] } })
  open(); await ready()
  fireEvent.click(screen.getByTestId('run-continue-button'))
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent(locale === 'en' ? 'review, loop, item 0' : 'review, loop, elemento 0')
  expect(dialog).toHaveTextContent(locale === 'en' ? 'pay, loop, item 1' : 'pay, loop, elemento 1')
  expect(dialog).toHaveTextContent('existing-run')
  fireEvent.keyDown(dialog, { key: 'Escape' })
  await waitFor(() => expect(screen.getByTestId('run-continue-button')).toHaveFocus())
  expect(count(retryPath, 'POST')).toBe(0)
})

for (const locale of ['en', 'es'] as const) test.each(['RUN_NOT_FAILED', 'RUN_IS_CHILD', 'RUN_NOT_RESUMABLE', 'RUN_CONTINUATION_UNSUPPORTED'] as const)(`continuation refusal %s has a clear message in ${locale}`, async code => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup('failed', { [`POST ${retryPath}`]: () => Response.json({ code, message: 'Backend message' }, { status: code === 'RUN_CONTINUATION_UNSUPPORTED' ? 400 : 409 }) })
  open(); await ready()
  fireEvent.click(screen.getByTestId('run-continue-button')); await screen.findByRole('alertdialog')
  fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  expect(await screen.findByTestId('run-action-error')).toHaveTextContent(copy.continuationErrors[code])
  expect(calls().filter(call => call.method === 'POST').map(call => call.body)).toEqual([{ from: 'failed', repeatUnknown: false }])
  expect(screen.getByTestId('location')).toHaveTextContent('/runs/e1')
})

test.each([401, 403, 429])('lost continuation answers followed by %s keep the same key and rapid confirmation clicks send one request', async status => {
  await i18n.changeLanguage('en')
  let attempts = 0
  const session = login()
  setup('failed', { [`POST ${retryPath}`]: () => {
    if (++attempts === 1) throw new TypeError('Connection lost')
    if (attempts === 2 || (status === 401 && attempts === 3)) return Response.json({ code: 'REFUSED', message: 'Try again' }, { status })
    return Response.json({ executionId: 'continued', status: 'Running' })
  }, 'POST /v1/auth/login-sessions/synthetic-session/refresh': session, 'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/executions/continued': executionVariants.completed })
  open(); await ready()
  fireEvent.click(screen.getByTestId('run-continue-button')); await screen.findByRole('alertdialog')
  const confirm = screen.getByTestId('confirm-action-confirm')
  fireEvent.click(confirm); fireEvent.click(confirm)
  await screen.findByTestId('run-action-error')
  await waitFor(() => expect(confirm).toBeEnabled())
  expect(attempts).toBe(1)
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName(en.dialog.continue.title)
  fireEvent.click(confirm)
  await waitFor(() => expect(attempts).toBe(status === 401 ? 3 : 2))
  await waitFor(() => expect(confirm).toBeEnabled())
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName(en.dialog.continue.title)
  fireEvent.click(confirm)
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/runs/continued'))
  const keys = requests.mock.mock.calls.filter(([url, init]) => String(url) === retryPath && init?.method === 'POST').map(([, init]) => new Headers(init?.headers).get('Idempotency-Key'))
  expect(keys).toHaveLength(status === 401 ? 4 : 3); expect(keys[0]).toBeTruthy(); expect(new Set(keys).size).toBe(1)
})

test.each(['en', 'es'] as const)('loop item labels unwrap engine collision ids and keep inspector numbering in %s', async locale => {
  await i18n.changeLanguage(locale)
  const t = i18n.getFixedT(locale, 'pages.console-flow-run-page')
  let id = JSON.stringify(['map', 'loop', 0])
  for (let wraps = 0; wraps < 3; wraps++) {
    expect(formatStepId(id, t)).toBe(locale === 'en' ? 'loop, item 0' : 'loop, elemento 0')
    id = JSON.stringify([id])
  }
  expect(formatStepId('pay', t)).toBe('pay')
  expect(formatStepId('["map","loop","invalid"]', t)).toBe('["map","loop","invalid"]')
})
