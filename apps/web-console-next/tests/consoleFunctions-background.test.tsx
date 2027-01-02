// A call accepted in the background (issue #2435): the page reads it again until it ends, in both languages.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFunctionsPage from '../src/pages/consoleFunctions'
import { action, actionPath, inventory, inventoryPath, query, versions3 } from './parity/pages/console-functions-page.manifest'
import { login, strictFetch } from './shell-support'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-functions-page.json'
import en from '../src/locales/en/pages.console-functions-page.json'

const context = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions(['workspace_admin']), useFunctionPermissions: () => ({ canMutate: true, canInvoke: true }) }))

const detailPath = actionPath(1)
const id = 'act_1234abcd-9f0'
const activationPath = `${detailPath}/activations/${id}`
const base = { activationId: id, resourceId: 'synthetic-function-1', startedAt: '2026-06-01T12:00:00Z', durationMs: 0, triggerKind: 'manual' }
// Responses by attempt: the last one repeats.
const sequence = (...bodies: unknown[]) => { let attempt = 0; return () => Response.json(bodies[Math.min(attempt++, bodies.length - 1)]) }
let requests: ReturnType<typeof strictFetch>

beforeEach(() => {
  login()
  context.value = { activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace', loading: false, error: null, workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Workspace one' }], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn() }
})
afterEach(() => requests?.verify())

// failOnce names the part whose first read after the end fails.
async function invoke(locale: 'en' | 'es', states: Record<string, unknown>[], pending: { logs: unknown; result: unknown }, ended: { logs: unknown; result: unknown }, failOnce?: 'logs' | 'result', overrides: Record<string, () => Response> = {}) {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const activations = states.map((state) => ({ ...base, ...state }))
  const part = (name: 'logs' | 'result') => {
    let attempt = 0
    return () => {
      const current = attempt++
      if (current === 0) return Response.json(pending[name])
      return current === 1 && failOnce === name ? Response.json({ message: 'unavailable' }, { status: 503 }) : Response.json(ended[name])
    }
  }
  requests = strictFetch({
    [`GET ${inventoryPath}`]: inventory({ limit: 50, used: 3, remaining: 47 }),
    ['GET /v1/functions/workspaces/synthetic-workspace/secrets']: { items: [], page: { size: 0 } },
    [`GET ${detailPath}`]: action(1, 'synthetic-hello'),
    [`GET ${detailPath}/versions${query}`]: versions3,
    [`POST ${detailPath}/invocations`]: () => Response.json({ invocationId: id, resourceId: 'synthetic-function-1', status: 'accepted', acceptedAt: base.startedAt }, { status: 202 }),
    [`GET ${detailPath}/activations${query}`]: sequence(...activations.map((item) => ({ items: [item], page: { total: 1 } }))),
    [`GET ${activationPath}`]: sequence(...activations),
    [`GET ${activationPath}/logs`]: part('logs'),
    [`GET ${activationPath}/result`]: part('result'),
    ...overrides,
  })
  render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  await screen.findByRole('table', { name: copy.inventory.caption })
  fireEvent.click(screen.getByRole('radio', { name: 'synthetic-hello' }))
  await screen.findByTestId('functions-detail')
  fireEvent.click(screen.getByRole('tab', { name: copy.tabs.invoke }))
  fireEvent.click(await screen.findByRole('button', { name: copy.invoke.action }))
  return { copy, section: await screen.findByTestId('functions-activations') }
}

const nothingYet = { logs: { activationId: id, lines: [], truncated: false }, result: { activationId: id, status: 'pending' } }

test.each(['en', 'es'] as const)('an accepted call is read again until it completes, in %s', async (locale) => {
  const { copy, section } = await invoke(locale, [{ status: 'accepted' }, { status: 'running' }, { status: 'completed', finishedAt: '2026-06-01T12:00:05Z' }],
    nothingYet, { logs: { activationId: id, lines: ['background log line'], truncated: false }, result: { activationId: id, status: 'available', result: { done: 'yes' }, contentType: 'application/json' } })
  expect((await within(section).findAllByText(copy.status.accepted)).length).toBeGreaterThan(0)
  expect(await within(section).findByText(copy.activations.resultRunning)).toBeVisible()
  await waitFor(() => expect(within(section).getAllByText(copy.status.completed).length).toBeGreaterThan(0), { timeout: 8000 })
  expect(await within(section).findByText('background log line', undefined, { timeout: 4000 })).toBeVisible()
  expect(await within(section).findByTestId('functions-activation-result')).toHaveTextContent('done')
  await waitFor(() => expect(within(section).queryByText(copy.status.running)).toBeNull(), { timeout: 4000 })
}, 20000)

test.each(['logs', 'result'] as const)('a failed first read of the %s after the end is tried again', async (failing) => {
  const { section } = await invoke('en', [{ status: 'accepted' }, { status: 'completed', finishedAt: '2026-06-01T12:00:05Z' }], nothingYet,
    { logs: { activationId: id, lines: ['background log line'], truncated: false }, result: { activationId: id, status: 'available', result: { done: 'yes' }, contentType: 'application/json' } }, failing)
  expect(await within(section).findByTestId('functions-activation-result', undefined, { timeout: 12000 })).toHaveTextContent('done')
  expect(await within(section).findByText('background log line')).toBeVisible()
}, 20000)

const finalLogs = { activationId: id, lines: ['background log line'], truncated: false }
const finalResult = { activationId: id, status: 'available', result: { done: 'yes' }, contentType: 'application/json' }
const completed = { status: 'completed', finishedAt: '2026-06-01T12:00:05Z' }

// The three first reads run together, so the call can end between them: the result then arrives complete
// while the logs are still empty, whether or not the activation was ever seen open.
test.each([
  ['the call still running', [{ status: 'running' }, completed]],
  ['the call already completed', [completed]],
])('the final logs are read when it ends between the first reads, with %s', async (_, states) => {
  const { section } = await invoke('en', states, { logs: nothingYet.logs, result: finalResult }, { logs: finalLogs, result: finalResult })
  expect(await within(section).findByText('background log line', undefined, { timeout: 8000 })).toBeVisible()
  expect(within(section).getByTestId('functions-activation-result')).toHaveTextContent('done')
}, 20000)

test.each(['logs', 'result'] as const)('a failed first read of the %s of a call that ended is tried again', async (failing) => {
  const answers = { logs: finalLogs, result: finalResult }
  const failed = () => Response.json({ message: 'unavailable' }, { status: 503 })
  let attempts = 0
  const { section } = await invoke('en', [completed], { ...answers, [failing]: null }, answers, undefined,
    { [`GET ${activationPath}/${failing}`]: () => (attempts++ === 0 ? failed() : Response.json(answers[failing])) })
  expect(await within(section).findByText('background log line', undefined, { timeout: 8000 })).toBeVisible()
  expect(await within(section).findByTestId('functions-activation-result', undefined, { timeout: 8000 })).toHaveTextContent('done')
}, 20000)

test.each([
  ['en', 'not_started', 'FUNCTION_DELETED'], ['es', 'not_started', 'POOL_FULL_TIMEOUT'],
  ['en', 'result_unknown', 'RESULT_UNKNOWN'], ['es', 'result_unknown', 'RESULT_UNKNOWN'],
] as const)('in %s a call that ends as %s says why (%s)', async (locale, status, type) => {
  const end = { status, finishedAt: '2026-06-01T12:00:05Z', error: { kind: 'platform', type, message: 'server text' } }
  const settled = { logs: nothingYet.logs, result: { activationId: id, status: 'available', result: {} } }
  const { copy, section } = await invoke(locale, [end], settled, settled)
  const title = status === 'not_started' ? copy.activations.notStarted : copy.activations.resultUnknown
  const ending = await within(section).findByRole('status', { name: title })
  expect(ending).toHaveTextContent(copy.activations.reason[type])
  expect(within(section).getAllByText(copy.status[status]).length).toBeGreaterThan(0)
})

test.each([
  ['en', 'user', 'fuel_exhausted'], ['es', 'user', 'fuel_exhausted'],
  ['en', 'timeout', 'max_runtime_exceeded'], ['es', 'timeout', 'max_runtime_exceeded'],
] as const)('in %s a %s failure with reason %s says the Function computed longer than allowed', async (locale, kind, reason) => {
  const end = { status: 'failed', finishedAt: '2026-06-01T12:00:05Z', error: { kind, type: 'execution_failed', message: 'server text', worker: { detail: { reason } } } }
  const settled = { logs: nothingYet.logs, result: { activationId: id, status: 'available', result: {} } }
  const { copy, section } = await invoke(locale, [end], settled, settled)
  const ending = await within(section).findByRole('status', { name: copy.activations.timeout })
  expect(ending).toHaveTextContent(copy.activations.overtime)
})
