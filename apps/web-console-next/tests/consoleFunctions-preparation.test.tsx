import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import ConsoleFunctionsPage from '../src/pages/consoleFunctions'
import ConsoleFunctionsDataPage from '../src/pages/consoleFunctionsData'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-functions-page.json'
import { actionPath, inventoryPath, pythonAction, query } from './parity/pages/console-functions-page.manifest'
import { actions2 } from './parity/pages/console-functions-data-page.manifest'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({ useConsoleContext: () => ({
  activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace',
  loading: false, error: null, workspaces: [], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn(),
}) }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions(['workspace_admin']), useFunctionPermissions: () => ({ canMutate: true, canInvoke: true }) }))

const failureMessage = 'The worker could not compile this version (compile_failed). Deploy again to retry.'
const stages = {
  preparing: { status: 'preparing', revisionId: 'rev_4', previousVersionServing: true },
  succeeded: { status: 'succeeded', revisionId: 'rev_4', previousVersionServing: false },
  failed: { status: 'failed', revisionId: 'rev_4', previousVersionServing: true, code: 'COMPILE_FAILED', message: failureMessage },
}
function world(stage: keyof typeof stages) {
  const done = stage === 'succeeded'
  const latestBuild = { buildId: 'update', versionNumber: 4, ...stages[stage] }
  const numbers = { preparingVersionNumber: stage === 'preparing' ? 4 : null, activeVersionNumber: done ? 4 : 3 }
  const servingRevisionId = done ? 'rev_4' : 'rev_3'
  return {
    fn: { ...pythonAction, actionName: 'greet', activeVersionId: 'fnv_x', servingRevisionId, latestBuild, ...numbers },
    builds: { servingRevisionId, items: [latestBuild], ...numbers },
  }
}

test.each(['succeeded', 'failed'] as const)('an update being prepared ends %s without a reload', async (end) => {
  await i18n.changeLanguage('en')
  login()
  let stage: keyof typeof stages = 'preparing'
  const path = actionPath(1)
  const requests = strictFetch({
    [`GET ${inventoryPath}`]: () => Response.json({ workspaceId: 'synthetic-workspace', actions: [world(stage).fn] }),
    [`GET ${path}`]: () => Response.json(world(stage).fn),
    [`GET ${path}/versions${query}`]: { items: [] },
    [`GET ${path}/builds`]: () => Response.json(world(stage).builds),
  })
  const view = render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  const radio = await screen.findByRole('radio', { name: 'greet' })
  const sentence = 'Version 4 is being prepared, version 3 answers.'
  expect(radio.closest('tr')).toHaveTextContent(sentence)
  fireEvent.click(radio)
  const panel = await screen.findByTestId('functions-builds')
  expect(panel).toHaveAttribute('data-build-status', 'preparing')
  expect(panel).toHaveTextContent(sentence)
  expect(panel).not.toHaveTextContent('is active')

  stage = end
  await waitFor(() => expect(screen.getByTestId('functions-builds')).toHaveAttribute('data-build-status', end), { timeout: 6000 })
  await waitFor(() => expect(screen.getByRole('radio', { name: 'greet' }).closest('tr')).not.toHaveTextContent(sentence))
  if (end === 'succeeded') expect(screen.getByTestId('functions-builds')).toHaveTextContent('rev_4')
  else {
    expect(screen.getByTestId('functions-build-message')).toHaveTextContent(failureMessage)
    expect(screen.getByTestId('functions-build-serving')).toHaveTextContent(en.builds.previousServes)
  }
  requests.verify()
  view.unmount()
}, 15000)

test('a preparation replaced by a newer one refreshes the detail, versions and list', async () => {
  await i18n.changeLanguage('en')
  login()
  let version = 4
  const at = () => {
    const latestBuild = { buildId: `update-${version}`, versionNumber: version, ...stages.preparing }
    return { fn: { ...world('preparing').fn, latestBuild, preparingVersionNumber: version }, builds: { ...world('preparing').builds, items: [latestBuild], preparingVersionNumber: version } }
  }
  const path = actionPath(1)
  let detailReads = 0
  let versionReads = 0
  const requests = strictFetch({
    [`GET ${inventoryPath}`]: () => Response.json({ workspaceId: 'synthetic-workspace', actions: [at().fn] }),
    [`GET ${path}`]: () => { detailReads += 1; return Response.json(at().fn) },
    [`GET ${path}/versions${query}`]: () => { versionReads += 1; return Response.json({ items: [] }) },
    [`GET ${path}/builds`]: () => Response.json(at().builds),
  })
  const view = render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('radio', { name: 'greet' }))
  expect(await screen.findByTestId('functions-builds')).toHaveTextContent('Version 4 is being prepared')
  const before = [detailReads, versionReads]

  version = 5
  const sentence = 'Version 5 is being prepared, version 3 answers.'
  await waitFor(() => expect(screen.getByTestId('functions-builds')).toHaveTextContent(sentence), { timeout: 6000 })
  await waitFor(() => expect(screen.getByRole('radio', { name: 'greet' }).closest('tr')).toHaveTextContent(sentence))
  await waitFor(() => { expect(detailReads).toBeGreaterThan(before[0]); expect(versionReads).toBeGreaterThan(before[1]) })
  requests.verify()
  view.unmount()
}, 15000)

test('a row nobody selected changes from being prepared without a reload', async () => {
  await i18n.changeLanguage('en')
  login()
  let stage: keyof typeof stages = 'preparing'
  const requests = strictFetch({
    [`GET ${inventoryPath}`]: () => Response.json({ workspaceId: 'synthetic-workspace', actions: [world(stage).fn] }),
  })
  const view = render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  const radio = await screen.findByRole('radio', { name: 'greet' })
  expect(radio.closest('tr')).toHaveTextContent('Version 4 is being prepared')
  stage = 'succeeded'
  await waitFor(() => expect(screen.getByRole('radio', { name: 'greet' }).closest('tr')).toHaveTextContent(en.builds.state.succeeded), { timeout: 6000 })
  requests.verify()
  view.unmount()
}, 15000)

test('a first deployment is shown as being prepared, not as active, and stays invokable', async () => {
  await i18n.changeLanguage('en')
  login()
  const latestBuild = { buildId: 'first', versionNumber: 1, status: 'preparing', revisionId: 'rev_1', previousVersionServing: false }
  const fn = { ...pythonAction, actionName: 'greet', servingRevisionId: 'rev_1', latestBuild, preparingVersionNumber: 1, activeVersionNumber: null }
  const path = actionPath(1)
  const requests = strictFetch({
    [`GET ${inventoryPath}`]: { workspaceId: fn.workspaceId, actions: [fn] },
    [`GET ${path}`]: fn,
    [`GET ${path}/versions${query}`]: { items: [] },
    [`GET ${path}/builds`]: { servingRevisionId: 'rev_1', items: [latestBuild] },
  })
  const view = render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  const radio = await screen.findByRole('radio', { name: 'greet' })
  expect(radio.closest('tr')).toHaveTextContent(en.status.preparing)
  expect(radio.closest('tr')).not.toHaveTextContent(/\bActive\b/)
  fireEvent.click(radio)
  expect(await screen.findByTestId('functions-build-serving')).toHaveTextContent('Version 1 is being prepared. There is no earlier version')
  fireEvent.click(screen.getByRole('tab', { name: en.tabs.invoke }))
  expect(screen.getByRole('button', { name: en.invoke.action })).toBeEnabled()
  requests.verify()
  view.unmount()
})

test.each(['succeeded', 'failed'] as const)('the quick page follows a preparation until it is %s', async (end) => {
  await i18n.changeLanguage('en')
  login()
  let stage: keyof typeof stages = 'preparing'
  const fn = () => ({ ...actions2.items[0], ...world(stage).fn, resourceId: actions2.items[0].resourceId, actionName: actions2.items[0].actionName })
  const requests = strictFetch({
    'GET /v1/functions/workspaces/synthetic-workspace/actions': () => Response.json({ items: [fn()] }),
  })
  const view = render(<MemoryRouter><ConsoleFunctionsDataPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('radio', { name: new RegExp(actions2.items[0].actionName) }))
  expect(screen.getByTestId('functions-data-preparing')).toHaveTextContent('Version 4 is being prepared, version 3 answers.')
  stage = end
  await waitFor(() => expect(screen.queryByTestId('functions-data-preparing')).toBeNull(), { timeout: 6000 })
  if (end === 'failed') expect(screen.getByTestId('functions-data-build-failed')).toHaveTextContent(failureMessage)
  requests.verify()
  view.unmount()
}, 15000)

test('the serving version can be restored while an update is being prepared', async () => {
  await i18n.changeLanguage('en')
  login()
  const path = actionPath(1)
  const version = { versionId: 'fnv_3', resourceId: pythonAction.resourceId, versionNumber: 3, status: 'active', originType: 'publish', rollbackEligible: true }
  let posted: unknown
  const requests = strictFetch({
    [`GET ${inventoryPath}`]: () => Response.json({ workspaceId: 'synthetic-workspace', actions: [world('preparing').fn] }),
    [`GET ${path}`]: () => Response.json(world('preparing').fn),
    [`GET ${path}/versions${query}`]: { items: [version] },
    [`GET ${path}/builds`]: () => Response.json(world('preparing').builds),
    [`POST ${path}/rollback`]: (init: RequestInit) => {
      posted = JSON.parse(String(init.body))
      return Response.json({ requestId: 'r', resourceId: pythonAction.resourceId, requestedVersionId: 'fnv_3', status: 'accepted', correlationId: 'c', acceptedAt: '2026-01-01T00:00:00Z' }, { status: 202 })
    },
  })
  const view = render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('radio', { name: 'greet' }))
  fireEvent.click(await screen.findByRole('tab', { name: en.tabs.versions }))
  const button = await screen.findByRole('button', { name: en.versions.rollback })
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
  await screen.findByTestId('functions-rollback-result')
  expect(posted).toMatchObject({ versionId: 'fnv_3' })
  requests.verify()
  view.unmount()
})
