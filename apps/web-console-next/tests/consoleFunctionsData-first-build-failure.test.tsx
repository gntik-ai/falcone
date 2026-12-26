import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFunctionsDataPage from '../src/pages/consoleFunctionsData'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-functions-data-page.json'
import { actions2 } from './parity/pages/console-functions-data-page.manifest'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({ useConsoleContext: () => ({
  activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace',
  loading: false, error: null, workspaces: [], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn(),
}) }))
vi.mock('../src/shell/permissions', () => ({
  usePermissions: () => getConsolePermissions(['workspace_admin']),
  useFunctionPermissions: () => ({ canMutate: true, canInvoke: true }),
}))

test('quick page disables Invoke with a reason when the first Function build failed and no version serves (#2348)', async () => {
  await i18n.changeLanguage('en')
  login()
  const fn = {
    ...actions2.items[0], status: 'build_failed',
    provisioning: { state: 'build_failed' }, activeVersionId: null, servingRevisionId: null,
    latestBuild: { buildId: 'first-build', status: 'failed', revisionId: null,
      code: 'SYNTAX_ERROR', message: 'Invalid source syntax', line: 1, previousVersionServing: false },
  }
  const requests = strictFetch({
    'GET /v1/functions/workspaces/synthetic-workspace/actions': { items: [fn] },
  })
  render(<MemoryRouter><ConsoleFunctionsDataPage /></MemoryRouter>)
  const radio = await screen.findByRole('radio', { name: `${fn.actionName} (${fn.execution.runtime})` })
  fireEvent.click(radio)
  expect(radio).toBeChecked()
  requests.verify()

  const invoke = screen.getByRole('button', { name: en.invoke })
  expect.soft(invoke, 'A Function whose first build failed has no serving version and cannot be invoked').toBeDisabled()
  expect.soft(invoke, 'Disabled Invoke must explain that the Function has no successful build').toHaveAccessibleDescription(/build|serving/i)
})


test.each([
  ['never built', null, null, null, true],
  ['queued', null, null, { status: 'queued', previousVersionServing: false }, true],
  ['building', null, null, { status: 'building', previousVersionServing: false }, true],
  ['failed', null, null, { status: 'failed', previousVersionServing: false }, true],
  ['Knative serving', 'fnv_serving', null, null, false],
  ['previous version serving', 'fnv_serving', null, { status: 'failed', previousVersionServing: true }, false],
  ['healthy built', 'fnv_serving', 'rev_serving', { status: 'succeeded', previousVersionServing: false }, false],
] as const)('quick page Invoke availability for %s', async (_name, activeVersionId, servingRevisionId, latestBuild, disabled) => {
  await i18n.changeLanguage('en')
  login()
  const fn = { ...actions2.items[0], execution: { ...actions2.items[0].execution, runtime: 'python:3.12' }, nativeEngine: true, activeVersionId, servingRevisionId, latestBuild }
  const requests = strictFetch({
    'GET /v1/functions/workspaces/synthetic-workspace/actions': { items: [fn] },
  })
  render(<MemoryRouter><ConsoleFunctionsDataPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('radio', { name: `${fn.actionName} (${fn.execution.runtime})` }))
  const invoke = screen.getByRole('button', { name: en.invoke })
  if (disabled) {
    expect(invoke).toBeDisabled()
    expect(invoke).toHaveAccessibleDescription(/build|serving/i)
  } else {
    expect(invoke).toBeEnabled()
    expect(screen.queryByText(en.invokeUnavailable)).toBeNull()
  }
  requests.verify()
})


test('quick page refreshes a queued build and enables Invoke without losing selection', async () => {
  await i18n.changeLanguage('en')
  login()
  const fn = { ...actions2.items[0], activeVersionId: null, servingRevisionId: null,
    latestBuild: { status: 'queued', previousVersionServing: false } }
  let finishPoll!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { finishPoll = resolve })
  let calls = 0
  const requests = strictFetch({
    'GET /v1/functions/workspaces/synthetic-workspace/actions': () => {
      calls += 1
      return calls === 1 ? Response.json({ items: [fn] }) : pending
    },
  })
  render(<MemoryRouter><ConsoleFunctionsDataPage /></MemoryRouter>)
  const radio = await screen.findByRole('radio', { name: `${fn.actionName} (${fn.execution.runtime})` })
  fireEvent.click(radio)
  const invoke = screen.getByRole('button', { name: en.invoke })
  expect(invoke).toBeDisabled()
  await waitFor(() => expect(calls).toBe(2), { timeout: 5000 })
  expect(radio).toBeInTheDocument()
  expect(radio).toBeChecked()
  await act(async () => {
    finishPoll(Response.json({ items: [{ ...fn, activeVersionId: 'fnv_serving', servingRevisionId: 'rev_serving',
      latestBuild: { status: 'succeeded', previousVersionServing: false } }] }))
  })
  await waitFor(() => expect(invoke).toBeEnabled())
  expect(radio).toBeChecked()
  expect(screen.queryByText(en.invokeUnavailable)).toBeNull()
  await new Promise((resolve) => setTimeout(resolve, 3200))
  expect(calls).toBe(2)
  requests.verify()
}, 12000)
