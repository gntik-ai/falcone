import { StrictMode, type ReactNode } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getConsolePermissions, canPerformFunctionAction } from '@in-falcone/console-api/permissions'
import ConsoleKafkaPage from '../src/pages/consoleKafka'
import ConsoleFunctionRegistryPage from '../src/pages/consoleFunctionRegistry'
import ConsoleFlowsPage from '../src/pages/consoleFlows'
import ConsoleFlowDesignerPage from '../src/pages/consoleFlowDesigner'
import { fixtures, paths } from './parity/pages/console-kafka-page.manifest'
import { functionRows, functionsPath } from './parity/pages/console-function-registry-page.manifest'
import { flowRows, flowsPath } from './parity/pages/console-flows-page.manifest'
import { flowRecord, flowPath, taskTypesPath, taskTypes } from './parity/pages/console-flow-designer-page.manifest'
import { login, strictFetch } from './shell-support'
import i18n from '../src/i18n'
import kafkaEs from '../src/locales/es/pages.console-kafka-page.json'
import kafkaEn from '../src/locales/en/pages.console-kafka-page.json'
import registryEs from '../src/locales/es/pages.console-function-registry-page.json'
import registryEn from '../src/locales/en/pages.console-function-registry-page.json'
import flowsEs from '../src/locales/es/pages.console-flows-page.json'
import flowsEn from '../src/locales/en/pages.console-flows-page.json'
import designerEs from '../src/locales/es/pages.console-flow-designer-page.json'
import designerEn from '../src/locales/en/pages.console-flow-designer-page.json'

const context = vi.hoisted(() => ({ value: {} as Record<string, unknown>, roles: ['superadmin'] }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions(context.roles), useFunctionPermissions: (tenantId: string, workspaceId: string) => {
  const identity = { roles: context.roles, tenantId, workspaceIds: [workspaceId] }
  return { canMutate: canPerformFunctionAction(identity, { id: workspaceId, tenant_id: tenantId }, 'deploy'), canInvoke: canPerformFunctionAction(identity, { id: workspaceId, tenant_id: tenantId }, 'invoke') }
} }))
vi.mock('../src/pages/consoleFlowDesigner/MonacoYamlSurface', () => ({ default: () => null }))
vi.mock('@xyflow/react', async (original) => {
  const real = await original<typeof import('@xyflow/react')>()
  return { ...real, ReactFlowProvider: ({ children }: { children: ReactNode }) => children, Handle: () => null, ReactFlow: () => null, Background: () => null, Controls: () => null,
    useReactFlow: () => ({ screenToFlowPosition: (point: { x: number; y: number }) => point }), useStoreApi: () => ({ getState: () => ({}), setState: () => {} }) }
})

let requests: ReturnType<typeof strictFetch>
const deletes = () => requests.mock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => String(url))
function Probe() { return <output data-testid="location">{useLocation().pathname}</output> }
function open(page: ReactNode, path = '/', pattern = '*') {
  return render(<StrictMode><MemoryRouter initialEntries={[path]}><Routes><Route path={pattern} element={page} />{pattern !== '*' && <Route path="*" element={null} />}</Routes><Probe /></MemoryRouter></StrictMode>)
}
beforeEach(async () => {
  await i18n.changeLanguage('en')
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] })
  login(); context.roles = ['superadmin']
  context.value = { activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace', loading: false, error: null, workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Synthetic Workspace' }], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn() }
})
afterEach(() => requests?.verify())

const fill = (template: string, name: string) => template.replace('{name}', name)
type Copy = { deleteImpact: string; deleteTypedName: string; delete?: string; deleteTopic?: string }
// Opens the dialog, proves only the exact name arms it, and submits.
async function confirmDelete(opener: HTMLElement, name: string, copy: Copy) {
  fireEvent.click(opener)
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent(copy.deleteImpact)
  const input = within(dialog).getByLabelText(fill(copy.deleteTypedName, name))
  const confirm = within(dialog).getByRole('button', { name: copy.deleteTopic ?? copy.delete })
  expect(confirm).toBeDisabled()
  fireEvent.change(input, { target: { value: `${name}x` } })
  expect(confirm).toBeDisabled()
  fireEvent.submit(input.closest('form')!)
  expect(deletes()).toEqual([])
  fireEvent.change(input, { target: { value: name } })
  fireEvent.click(confirm)
  return dialog
}
const gone = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
const conflict = () => Response.json({ code: 'FLOW_HAS_ACTIVE_EXECUTIONS', message: 'Flow has active executions and cannot be deleted' }, { status: 409 })

// ---- Kafka -----------------------------------------------------------------
const inventory = fixtures['kafka:inventory-3-with-bridges']
const topic = inventory.items[0]
const topicPath = `/v1/events/topics/${topic.resourceId}`
function kafkaSetup(remove: () => Response) {
  let removed = false
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] },
    [`GET ${paths.inventory}`]: () => Response.json(removed ? fixtures['kafka:inventory-empty'] : inventory),
    [`GET ${paths.bridge}`]: fixtures['kafka:bridge-1'],
    [`DELETE ${topicPath}`]: () => { const response = remove(); removed = response.ok; return response },
  })
}

test.each([['es', kafkaEs], ['en', kafkaEn]] as const)('Kafka deletes a topic after typed confirmation and reloads the list in %s', async (locale, copy) => {
  await i18n.changeLanguage(locale); kafkaSetup(() => Response.json({ deleted: true })); open(<ConsoleKafkaPage />)
  await confirmDelete(await screen.findByRole('button', { name: fill(copy.deleteNamed, topic.topicName) }), topic.topicName, copy)
  expect(await screen.findByText(copy.thereAreNoTopicsInThisWorkspace)).toBeVisible()
  expect(screen.getByText(fill(copy.topicDeleted, topic.topicName))).toBeVisible()
  expect(deletes()).toEqual([topicPath])
})

test.each([[403, 'deleteForbidden'], [502, 'deleteError']] as const)('Kafka keeps the topic and explains a %s refusal', async (status, key) => {
  kafkaSetup(() => Response.json({ message: 'Raw backend failure' }, { status })); open(<ConsoleKafkaPage />)
  const dialog = await confirmDelete(await screen.findByRole('button', { name: fill(kafkaEn.deleteNamed, topic.topicName) }), topic.topicName, kafkaEn)
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(kafkaEn[key])
  expect(screen.queryByText('Raw backend failure')).toBeNull()
  expect(screen.getByText(topic.topicName, { selector: 'button' })).toBeInTheDocument()
})

// ---- Functions: registry -----------------------------------------------------
const fn = functionRows.items[0]
const functionPath = `${functionsPath}/${encodeURIComponent(fn.id)}`

test.each([['es', registryEs], ['en', registryEn]] as const)('the function registry deletes a function and updates list and count in %s', async (locale, copy) => {
  await i18n.changeLanguage(locale)
  let removed = false
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] },
    [`GET ${functionsPath}`]: () => Response.json(removed ? { items: functionRows.items.slice(1), total: functionRows.items.length - 1 } : functionRows),
    [`DELETE ${functionPath}`]: () => { removed = true; return Response.json({ deleted: true }) },
  })
  open(<ConsoleFunctionRegistryPage />)
  await confirmDelete(await screen.findByRole('button', { name: fill(copy.deleteNamed, fn.name) }), fn.name, copy)
  await gone()
  await waitFor(() => expect(screen.queryByRole('button', { name: fill(copy.deleteNamed, fn.name) })).toBeNull())
  expect(screen.getByRole('heading', { name: new RegExp(`\\b${functionRows.items.length - 1}\\b`) })).toBeVisible()
  expect(deletes()).toEqual([functionPath])
})

test('the function registry explains a missing function and reloads on close', async () => {
  let reads = 0
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] },
    [`GET ${functionsPath}`]: () => { reads += 1; return Response.json(functionRows) },
    [`DELETE ${functionPath}`]: () => Response.json({ code: 'FUNCTION_NOT_FOUND' }, { status: 404 }),
  })
  open(<ConsoleFunctionRegistryPage />)
  const dialog = await confirmDelete(await screen.findByRole('button', { name: fill(registryEn.deleteNamed, fn.name) }), fn.name, registryEn)
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(registryEn.deleteMissing)
  fireEvent.click(within(dialog).getByRole('button', { name: registryEn.cancel }))
  await waitFor(() => expect(reads).toBe(2))
})

// ---- Flows list and designer --------------------------------------------------
const flow = flowRows.items[0]
const listDeletePath = `${flowsPath}/${encodeURIComponent(flow.flowId)}`

test.each([['es', flowsEs], ['en', flowsEn]] as const)('the flow list deletes a flow, stating that run history goes, in %s', async (locale, copy) => {
  await i18n.changeLanguage(locale)
  let removed = false
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] },
    [`GET ${flowsPath}`]: () => Response.json(removed ? { items: flowRows.items.slice(1) } : flowRows),
    [`DELETE ${listDeletePath}`]: () => { removed = true; return Response.json({ removed: true }) },
  })
  open(<ConsoleFlowsPage />)
  await confirmDelete(await screen.findByRole('button', { name: fill(copy.deleteNamed, flow.name) }), flow.name, copy)
  await waitFor(() => expect(screen.queryByTitle(flow.name)).toBeNull())
  expect(await screen.findByTitle(flowRows.items[1].name)).toBeVisible()
  expect(deletes()).toEqual([listDeletePath])
})

test.each([['es', flowsEs], ['en', flowsEn]] as const)('the flow list explains FLOW_HAS_ACTIVE_EXECUTIONS in %s', async (locale, copy) => {
  await i18n.changeLanguage(locale)
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] }, [`GET ${flowsPath}`]: flowRows, [`DELETE ${listDeletePath}`]: conflict })
  open(<ConsoleFlowsPage />)
  const dialog = await confirmDelete(await screen.findByRole('button', { name: fill(copy.deleteNamed, flow.name) }), flow.name, copy)
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(copy.deleteActive)
  expect(screen.getByTitle(flow.name)).toBeInTheDocument()
})

const designerRoutes = { [`GET ${flowPath}`]: flowRecord, [`GET ${taskTypesPath}`]: { items: taskTypes } }
const openDesigner = () => open(<ConsoleFlowDesignerPage />, '/console/flows/f1', '/console/flows/:flowId')

test.each([['es', designerEs], ['en', designerEn]] as const)('the designer deletes the flow and returns to the list in %s', async (locale, copy) => {
  await i18n.changeLanguage(locale)
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] }, ...designerRoutes, [`DELETE ${flowPath}`]: { removed: true } })
  openDesigner()
  await confirmDelete(await screen.findByRole('button', { name: fill(copy.deleteNamed, flowRecord.name) }), flowRecord.name, copy)
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/console\/flows$/))
  expect(deletes()).toEqual([flowPath])
})

test.each([['es', designerEs], ['en', designerEn]] as const)('the designer explains FLOW_HAS_ACTIVE_EXECUTIONS in %s', async (locale, copy) => {
  await i18n.changeLanguage(locale)
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] }, ...designerRoutes, [`DELETE ${flowPath}`]: conflict })
  openDesigner()
  const dialog = await confirmDelete(await screen.findByRole('button', { name: fill(copy.deleteNamed, flowRecord.name) }), flowRecord.name, copy)
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(copy.deleteActive)
  expect(screen.getByTestId('location')).toHaveTextContent('/console/flows/f1')
})

// ---- read-only roles -----------------------------------------------------------
test.each(['tenant_viewer', 'tenant_developer'])('%s is offered no delete action', async (role) => {
  context.roles = [role]
  kafkaSetup(() => Response.json({}))
  const kafka = open(<ConsoleKafkaPage />)
  await screen.findByText(topic.topicName, { selector: 'button' })
  expect(screen.queryByRole('button', { name: fill(kafkaEn.deleteNamed, topic.topicName) })).toBeNull()
  kafka.unmount()
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] }, [`GET ${functionsPath}`]: functionRows, [`GET ${flowsPath}`]: flowRows, ...designerRoutes })
  const registry = open(<ConsoleFunctionRegistryPage />)
  await screen.findByText(fn.name)
  expect(screen.queryByRole('button', { name: fill(registryEn.deleteNamed, fn.name) })).toBeNull()
  registry.unmount()
  const list = open(<ConsoleFlowsPage />)
  await screen.findByTitle(flow.name)
  expect(screen.queryByRole('button', { name: fill(flowsEn.deleteNamed, flow.name) })).toBeNull()
  list.unmount()
  requests.mock.mockClear()
  openDesigner()
  await screen.findByRole('heading', { name: flowRecord.name })
  expect(screen.queryByRole('button', { name: fill(designerEn.deleteNamed, flowRecord.name) })).toBeNull()
})

test.each(['en', 'es'] as const)('both flow deletion actions name published users in %s', async locale => {
  await i18n.changeLanguage(locale)
  const message = 'Parent (parent)'
  const refusal = () => Response.json({ code: 'FLOW_IN_USE', message: 'Flow is used by Parent (parent@1)', detail: { users: [{ flowId: 'parent', name: 'Parent', version: 1 }] } }, { status: 409 })
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] }, [`GET ${flowsPath}`]: flowRows, [`DELETE ${listDeletePath}`]: refusal, ...designerRoutes, [`DELETE ${flowPath}`]: refusal })
  const listCopy = locale === 'en' ? flowsEn : flowsEs
  const designerCopy = locale === 'en' ? designerEn : designerEs
  const list = open(<ConsoleFlowsPage />)
  const listDialog = await confirmDelete(await screen.findByRole('button', { name: fill(listCopy.deleteNamed, flow.name) }), flow.name, listCopy)
  expect(await within(listDialog).findByRole('alert')).toHaveTextContent(listCopy.deleteInUse.replace('{users}', message))
  list.unmount()
  requests.mock.mockClear()
  openDesigner()
  const designerDialog = await confirmDelete(await screen.findByRole('button', { name: fill(designerCopy.deleteNamed, flowRecord.name) }), flowRecord.name, designerCopy)
  expect(await within(designerDialog).findByRole('alert')).toHaveTextContent(designerCopy.deleteInUse.replace('{users}', message))
})
