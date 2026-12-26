import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFunctionsPage from '../src/pages/consoleFunctions'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-functions-page.json'
import { actionPath, inventoryPath, pythonAction, query } from './parity/pages/console-functions-page.manifest'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({ useConsoleContext: () => ({
  activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace',
  loading: false, error: null, workspaces: [], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn(),
}) }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions(['workspace_admin']), useFunctionPermissions: () => ({ canMutate: true, canInvoke: true }) }))

test('a failed first build is not Active or invokable, and a new input after a failed invocation gets a new key', async () => {
  await i18n.changeLanguage('en')
  login()
  const path = actionPath(1)
  // Exercise both an unbuilt Function and a Function whose older version still serves.
  for (const previousVersionServing of [false, true]) {
    const fn = { ...pythonAction, actionName: 'beta-greet',
      activeVersionId: 'fnv_saved_source', versionCount: 1,
      servingRevisionId: previousVersionServing ? 'python-previous' : null,
      latestBuild: { buildId: 'failed-build', status: 'failed', message: 'invalid syntax', line: 1, previousVersionServing },
    }
    const attempts: { key: string | null; body: unknown }[] = []
    const requests = strictFetch({
      [`GET ${inventoryPath}`]: { workspaceId: fn.workspaceId, actions: [fn], counts: { actions: 1 } },
      [`GET ${path}`]: fn,
      [`GET ${path}/versions${query}`]: { items: [] },
      [`GET ${path}/builds`]: { servingRevisionId: previousVersionServing ? 'python-previous' : null, items: [{
        buildId: 'failed-build', status: 'failed', revisionId: null,
        code: 'SYNTAX_ERROR', message: 'invalid syntax', line: 1, previousVersionServing,
      }] },
      [`POST ${path}/invocations`]: (init: RequestInit) => {
        attempts.push({ key: new Headers(init.headers).get('Idempotency-Key'), body: JSON.parse(String(init.body)) })
        return Response.json({ status: 404, code: 'GW_REVISION_UNAVAILABLE', message: 'The requested resource was not found.' }, { status: 404 })
      },
    })
    const view = render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
    const radio = await screen.findByRole('radio', { name: 'beta-greet' })
    expect(radio.closest('tr')).toHaveTextContent(previousVersionServing ? en.builds.previousServes : 'Build failed')
    expect(radio.closest('tr')).toHaveTextContent('invalid syntax')
    fireEvent.click(radio)
    await screen.findByTestId('functions-build-message')
    expect(screen.getByTestId('functions-build-message')).toHaveTextContent('invalid syntax')
    expect(screen.getByTestId('functions-build-line')).toHaveTextContent('1')
    if (!previousVersionServing) {
      expect.soft(radio.closest('tr'), 'an unbuilt Function must not be Active in the list').not.toHaveTextContent(/\bActive\b/)
      expect.soft(within(screen.getByTestId('functions-detail-pane')).queryByText('Active'), 'an unbuilt Function must not be Active in Detail').toBeNull()
    }
    fireEvent.click(screen.getByRole('tab', { name: en.tabs.invoke }))
    const invoke = screen.getByRole('button', { name: en.invoke.action })
    if (!previousVersionServing) {
      expect.soft(invoke, 'Invoke must be disabled when the first build failed and no version serves').toBeDisabled()
    } else {
      expect(screen.getByTestId('functions-detail-pane')).toHaveTextContent(en.builds.previousServes)
      expect(radio.closest('tr')).toHaveTextContent(en.builds.previousServes)
      expect(invoke).toBeEnabled()
      fireEvent.change(screen.getByRole('textbox', { name: en.invoke.payload }), { target: { value: '{"name":"first"}' } })
      fireEvent.click(invoke)
      await screen.findByText(en.errors['404'])
      await waitFor(() => expect(invoke).toBeEnabled())
      fireEvent.change(screen.getByRole('textbox', { name: en.invoke.payload }), { target: { value: '{"name":"second"}' } })
      fireEvent.click(screen.getByRole('button', { name: en.retry }))
      await waitFor(() => expect(attempts).toHaveLength(2))
      expect(attempts[1]).toEqual(attempts[0])
      await waitFor(() => expect(invoke).toBeEnabled())
      fireEvent.click(invoke)
      await waitFor(() => expect(attempts).toHaveLength(3))
      expect(attempts[0].body).not.toEqual(attempts[2].body)
      expect(attempts[0].key).toBeTruthy()
      expect.soft(attempts[2].key, 'pressing Invoke with a different input after a failed call must mint a new idempotency key').not.toBe(attempts[0].key)
    }
    requests.verify()
    view.unmount()
  }
})

test.each(['queued', 'building', 'failed', 'succeeded'] as const)('first source build %s uses serving state in every view', async (status) => {
  await i18n.changeLanguage('en')
  login()
  const servingRevisionId = status === 'succeeded' ? 'rev_built' : null
  const latestBuild = { buildId: 'build-first', status, message: status === 'failed' ? 'Syntax error in source' : null, line: status === 'failed' ? 7 : null, revisionId: servingRevisionId, previousVersionServing: false }
  const fn = { ...pythonAction, actionName: 'first-build', activeVersionId: 'fnv_saved_source', versionCount: 1, servingRevisionId, latestBuild }
  const path = actionPath(1)
  const requests = strictFetch({
    [`GET ${inventoryPath}`]: { workspaceId: fn.workspaceId, actions: [fn] },
    [`GET ${path}`]: fn,
    [`GET ${path}/versions${query}`]: { items: [] },
    [`GET ${path}/builds`]: { servingRevisionId, items: [latestBuild] },
  })
  const view = render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  const radio = await screen.findByRole('radio', { name: 'first-build' })
  const expected = status === 'succeeded' ? 'Active' : status === 'failed' ? 'Build failed' : 'Building'
  expect(radio.closest('tr')).toHaveTextContent(expected)
  if (!servingRevisionId) expect(radio.closest('tr')).not.toHaveTextContent('fnv_saved_source')
  fireEvent.click(radio)
  await screen.findByTestId('functions-builds')
  expect(screen.getByTestId('functions-detail-pane')).toHaveTextContent(expected)
  if (status === 'failed') {
    expect(radio.closest('tr')).toHaveTextContent('Syntax error in source')
    expect(screen.getByTestId('functions-build-line')).toHaveTextContent('7')
  }
  fireEvent.click(screen.getByRole('tab', { name: en.tabs.invoke }))
  const invoke = screen.getByRole('button', { name: en.invoke.action })
  if (servingRevisionId) expect(invoke).toBeEnabled()
  else {
    expect(invoke).toBeDisabled()
    expect(document.getElementById('functions-invoke-unavailable')).toHaveTextContent(en.builds.state[status])
    if (status === 'failed') expect(document.getElementById('functions-invoke-unavailable')).toHaveTextContent('Syntax error in source')
  }
  requests.verify()
  view.unmount()
})
