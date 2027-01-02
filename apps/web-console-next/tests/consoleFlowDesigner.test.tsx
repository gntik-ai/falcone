import { hasTriggerAliases } from '../src/pages/flowStarts/model'
import { inputDialogCases } from './flowRunInput-cases'
import { StrictMode, useEffect, useRef, type ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import ConsoleFlowDesignerPage from '../src/pages/consoleFlowDesigner'
import { NodePropertyPanel } from '../src/pages/consoleFlowDesigner/panels/NodePropertyPanel'
import { getFlow, listTaskTypes, updateFlowDraft, publishFlow, startFlowExecution } from '../src/pages/consoleFlowDesigner/api'
import { flowRecord, flowPath, taskTypesPath, taskTypes, versionPath, triggerPath, serverErrors } from './parity/pages/console-flow-designer-page.manifest'
import { FLOW_PALETTE_DRAG_MIME } from '../src/pages/consoleFlowDesigner/chrome'
import { nodesToDefinition, definitionToNodes, definitionToEdges } from '../src/pages/consoleFlowDesigner/flowGraphModel'
import * as graphModel from '../src/pages/consoleFlowDesigner/flowGraphModel'
import { serializeFlowToYaml, parseYamlToFlow } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
import { evaluateConnection } from '../src/pages/consoleFlowDesigner/connectionRules'
import { describeFlowValidationError } from '../src/pages/consoleFlowDesigner/validation-errors'
import { runFlowSemantics } from '../src/pages/consoleFlowDesigner/semantic-validation-core'
import { chooseOption, login, strictFetch } from './shell-support'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-flow-designer-page.json'
import en from '../src/locales/en/pages.console-flow-designer-page.json'
const context = vi.hoisted(() => ({ value: {} as Record<string, unknown>, canRun: true }))
const canvas = vi.hoisted(() => ({ ariaLabelConfig: {} as Partial<import('@xyflow/react').AriaLabelConfig>, nodes: [] as import('@xyflow/react').Node[], nodeKeyDown: vi.fn(), changeNodes: (_changes: import('@xyflow/react').NodeChange[]) => {}, connect: (_connection: import('@xyflow/react').Connection) => {} }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => ({ can: (action: string) => action === 'flow.run' && context.canRun }) }))
vi.mock('../src/pages/consoleFlowDesigner/MonacoYamlSurface', () => ({ default: ({ value, onChange }: { value: string; onChange: (text: string) => void }) => {
  const previousValue = useRef(value)
  useEffect(() => {
    if (previousValue.current !== value) {
      previousValue.current = value
      // Match Monaco setValue echoing a programmatic replacement through onChange.
      onChange(value)
    }
  }, [value, onChange])
  return <textarea aria-label={i18n.t('yamlLabel', { ns: 'pages.console-flow-designer-page' })} value={value} onChange={(event) => {
    previousValue.current = event.target.value
    onChange(event.target.value)
  }} />
} }))
const flowStoreState = { nodesDraggable: true, snapToGrid: false, snapGrid: [15, 15] as [number, number], ariaLabelConfig: {} as import('@xyflow/react').AriaLabelConfig }
const flowStore = { getState: () => flowStoreState, setState: vi.fn() }
vi.mock('@xyflow/react', async (original) => {
  const real = await original<typeof import('@xyflow/react')>()
  return { ...real, ReactFlowProvider: ({ children }: { children: ReactNode }) => children, Handle: () => null,
    ReactFlow: ({ children, nodes, edges, nodeTypes, ariaLabelConfig, onConnect, onNodeClick, onNodesChange }: { children: ReactNode; nodes: import('@xyflow/react').Node[]; edges: import('@xyflow/react').Edge[]; nodeTypes: Record<string, React.ComponentType<any>>; ariaLabelConfig: import('@xyflow/react').AriaLabelConfig; onNodesChange: (changes: import('@xyflow/react').NodeChange[]) => void; onConnect: (connection: import('@xyflow/react').Connection) => void; onNodeClick: (event: React.MouseEvent, node: import('@xyflow/react').Node) => void }) => {
      canvas.changeNodes = onNodesChange; canvas.connect = onConnect; canvas.ariaLabelConfig = ariaLabelConfig; canvas.nodes = nodes; flowStoreState.ariaLabelConfig = ariaLabelConfig
      return <div data-testid="react-flow-stub">{nodes.map((node) => { const Component = nodeTypes[node.type!]; return <div key={node.id} role="button" tabIndex={0} className="react-flow__node" data-id={node.id} aria-label={node.ariaLabel} onKeyDown={canvas.nodeKeyDown} onClick={(event) => onNodeClick(event, node)} {...node.domAttributes}><Component data={node.data} selected={node.selected} /></div> })}<output data-testid="edges">{edges.length}</output>{children}</div>
    },
    Background: () => null, Controls: () => null, useReactFlow: () => ({ screenToFlowPosition: (point: { x: number; y: number }) => point }), useStoreApi: () => flowStore }
})
let requests: ReturnType<typeof strictFetch>
const calls = () => requests.mock.mock.calls.filter(([url]) => !/\/(schedule|webhooks)$/.test(String(url))).map(([url, init]) => ({ path: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined }))
function setup(routes: Record<string, unknown> = {}) {
  requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/schedule': { paused: false, cron: [], nextActionTimes: [], starts: [] },
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1/webhooks': { items: [] }, [`GET ${versionPath}/1`]: { definition: {} }, [`GET ${flowPath}`]: flowRecord, [`GET ${taskTypesPath}`]: { items: taskTypes }, [`PATCH ${flowPath}`]: flowRecord, [`POST ${versionPath}`]: { flowId: 'f1', version: 2 }, [`POST ${triggerPath}`]: { executionId: 'synthetic-execution' }, ...routes })
}
function Probe() { const location = useLocation(); return <output data-testid="location">{location.pathname}{JSON.stringify(location.state)}</output> }
function open(path = '/console/flows/f1') { return render(<StrictMode><MemoryRouter initialEntries={[path]}><Routes><Route path="/console/flows/:flowId" element={<ConsoleFlowDesignerPage />} /><Route path="/missing" element={<ConsoleFlowDesignerPage />} /><Route path="/console/flows/:flowId/runs" element={<Probe />} /></Routes></MemoryRouter></StrictMode>) }
async function ready() { await screen.findByRole('heading', { name: flowRecord.name }); await screen.findByTestId('flow-palette-item-synthetic-task') }
beforeEach(() => { context.canRun = true; Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] }); login(); context.value = { activeWorkspaceId: 'synthetic-workspace', loading: false, workspaces: [], selectWorkspace: vi.fn() }; Object.assign(flowStoreState, { nodesDraggable: true, snapToGrid: false, snapGrid: [15, 15] }); flowStore.setState.mockClear(); canvas.nodeKeyDown.mockClear() })
afterEach(() => requests?.verify())

test.each(['es', 'en'] as const)('ports the legacy header, all node kinds and history navigation in %s', async (locale) => {
  await i18n.changeLanguage(locale); setup(); open(); await ready()
  const copy = locale === 'es' ? es : en
  expect(screen.getByRole('tablist', { name: copy.view })).toBeVisible()
  expect(screen.getByRole('tab', { name: copy.canvas })).toBeVisible()
  expect(screen.getByRole('region', { name: copy.notifications })).toBeInTheDocument()
  expect(screen.getAllByTestId('flow-node-shell')).toHaveLength(7)
  expect(screen.getByTestId('edges')).toHaveTextContent('9')
  expect(screen.getByRole('link', { name: i18n.t('historyNamed', { ns: 'pages.console-flow-designer-page', name: flowRecord.name }) })).toHaveAttribute('href', '/console/flows/f1/runs')
  expect(calls()).toEqual([{ path: flowPath, method: 'GET', body: undefined }, { path: taskTypesPath, method: 'GET', body: undefined }])
  expect(screen.getByTestId('flow-run-now-button')).toBeDisabled()
})

test.each(['es', 'en'] as const)('localizes every React Flow accessible label in %s', async (locale) => {
  await i18n.changeLanguage(locale); setup(); open(); await ready()
  const copy = locale === 'es' ? es : en
  expect(canvas.ariaLabelConfig).toEqual({
    'node.a11yDescription.default': copy.nodeDescription,
    'node.a11yDescription.keyboardDisabled': copy.nodeDescription,
    'node.a11yDescription.ariaLiveMessage': expect.any(Function),
    'edge.a11yDescription.default': copy.edgeDescription,
    'controls.ariaLabel': copy.controls.ariaLabel,
    'controls.zoomIn.ariaLabel': copy.zoomIn,
    'controls.zoomOut.ariaLabel': copy.zoomOut,
    'controls.fitView.ariaLabel': copy.fitView,
    'controls.interactive.ariaLabel': copy.toggleInteractive,
    'handle.ariaLabel': copy.handle.ariaLabel,
    'minimap.ariaLabel': copy.minimap.ariaLabel,
  })
  expect(canvas.ariaLabelConfig['node.a11yDescription.ariaLiveMessage']!({ direction: 'right', x: 10, y: 20 }))
    .toBe(i18n.t('nodeMoved', { ns: 'pages.console-flow-designer-page', direction: copy.directions.right, x: 10, y: 20 }))
})

test('keeps graph projection, every edge kind and YAML round trips identical to legacy', () => {
  const definition = flowRecord.definition!
  const projected = nodesToDefinition(definition, definitionToNodes(definition), definitionToEdges(definition))
  expect(projected).toEqual(definition)
  expect(parseYamlToFlow(serializeFlowToYaml(projected))).toEqual(projected)
  expect(new Set(definitionToEdges(definition).map((edge) => edge.data?.kind))).toEqual(new Set(['next', 'step', 'branch', 'arm', 'default']))
  expect(runFlowSemantics({ yaml: serializeFlowToYaml(definition), taskTypeCatalog: ['synthetic-task'] }).markers).toEqual([])
})

test('five API operations preserve encoded paths, methods, payloads and normalized PATCH and publish 422', async () => {
  const encoded = '/v1/flows/workspaces/synthetic%2Fworkspace/flows/f%2F1'
  setup({ [`GET ${encoded}`]: flowRecord, 'GET /v1/flows/workspaces/synthetic%2Fworkspace/task-types': { items: taskTypes }, [`PATCH ${encoded}`]: () => Response.json({ errors: serverErrors }, { status: 422 }), [`POST ${encoded}/versions`]: () => Response.json({ errors: serverErrors }, { status: 422 }), [`POST ${encoded}/executions`]: { executionId: 'synthetic-execution' } })
  await getFlow('synthetic/workspace', 'f/1'); await listTaskTypes('synthetic/workspace')
  await expect(updateFlowDraft('synthetic/workspace', 'f/1', { definition: flowRecord.definition! })).rejects.toMatchObject({ status: 422, body: { errors: serverErrors } })
  await expect(publishFlow('synthetic/workspace', 'f/1')).rejects.toMatchObject({ status: 422, body: { errors: serverErrors } })
  await startFlowExecution('synthetic/workspace', 'f/1')
  expect(calls().map(({ method }) => method)).toEqual(['GET', 'GET', 'PATCH', 'POST', 'POST'])
  expect(calls()[2].body).toEqual({ definition: flowRecord.definition })
  expect(calls()[3].body).toBeUndefined(); expect(calls()[4].body).toEqual({})
})

test('keyboard palette insertion is focused and persisted in the next PATCH, then save is announced', async () => {
  setup(); open(); await ready()
  const palette = screen.getByTestId('flow-palette-item-synthetic-task'); palette.focus(); fireEvent.click(palette)
  await waitFor(() => expect(screen.getAllByTestId('flow-node-shell')).toHaveLength(8))
  await waitFor(() => expect(document.activeElement).toHaveAttribute('data-id', 'synthetic-task-1'))
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('saved-indicator')
  expect(calls().find(({ method }) => method === 'PATCH')?.body.definition.nodes).toContainEqual({ id: 'synthetic-task-1', type: 'task', taskType: 'synthetic-task', input: {} })
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull()
  expect(screen.getAllByText(es.saved).length).toBeGreaterThan(1)
})

test('drag palette insertion uses the legacy MIME and canvas coordinates', async () => {
  setup(); open(); await ready()
  const data = new Map<string, string>(); const dataTransfer = { types: [FLOW_PALETTE_DRAG_MIME], setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) ?? '', effectAllowed: '' }
  fireEvent.dragStart(screen.getByTestId('flow-palette-item-synthetic-task'), { dataTransfer })
  expect(JSON.parse(data.get(FLOW_PALETTE_DRAG_MIME)!)).toEqual(taskTypes[0])
  fireEvent.drop(screen.getByRole('region', { name: es.canvas }), { dataTransfer, clientX: 45, clientY: 60 })
  await waitFor(() => expect(screen.getAllByTestId('flow-node-shell')).toHaveLength(8))
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
})

test('node Enter focuses the inspector, editing marks dirty, Escape returns focus, and revert re-GETs', async () => {
  setup(); open(); await ready()
  const node = screen.getByRole('button', { name: 'Tarea: synthetic-task' }); node.focus(); fireEvent.keyDown(node, { key: 'Enter' })
  const heading = await screen.findByRole('heading', { name: 'Propiedades del nodo: Tarea' })
  await waitFor(() => expect(heading).toHaveFocus())
  fireEvent.change(screen.getByLabelText(es.name), { target: { value: 'Renamed' } })
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
  fireEvent.keyDown(screen.getByLabelText(es.name), { key: 'Escape' }); await waitFor(() => expect(node).toHaveFocus())
  fireEvent.click(screen.getByRole('button', { name: es.revert }))
  await waitFor(() => expect(calls().filter(({ path, method }) => path === flowPath && method === 'GET')).toHaveLength(2))
  await waitFor(() => expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull())
})

function overrideTaskNode(overrides: Partial<Pick<import('@xyflow/react').Node, 'draggable' | 'position'>>) {
  const project = graphModel.definitionToNodes
  vi.spyOn(graphModel, 'definitionToNodes').mockImplementation((definition) => project(definition).map((node) => node.id === 'task' ? { ...node, ...overrides } : node))
}

test.each((['es', 'en'] as const).flatMap((locale) => [
  { key: 'ArrowRight', dx: 5, dy: 0 }, { key: 'ArrowLeft', dx: -5, dy: 0 },
  { key: 'ArrowUp', dx: 0, dy: -5 }, { key: 'ArrowDown', dx: 0, dy: 5 }
].map((direction) => ({ locale, ...direction }))))('$key moves a focused unselected node and announces it in $locale', async ({ locale, key, dx, dy }) => {
  await i18n.changeLanguage(locale); setup(); open(); await ready()
  const copy = locale === 'es' ? es : en
  const node = screen.getByRole('button', { name: `${copy.nodeTypes.task}: synthetic-task` })
  const other = document.querySelector<HTMLElement>('.react-flow__node[data-id="sequence"]')!
  fireEvent.keyDown(other, { key: 'Enter' }); await waitFor(() => expect(document.getElementById('flow-inspector-heading')).toHaveFocus())
  const before = canvas.nodes.map((candidate) => ({ id: candidate.id, position: { ...candidate.position } }))
  const position = before.find(({ id }) => id === 'task')!.position
  node.focus(); expect(fireEvent.keyDown(node, { key })).toBe(false)
  expect(canvas.nodes.find(({ id }) => id === 'task')!.position).toEqual({ x: position.x + dx, y: position.y + dy })
  expect(canvas.nodes.filter(({ selected }) => selected).map(({ id }) => id)).toEqual(['task'])
  expect(canvas.nodes.filter(({ id }) => id !== 'task').map(({ id, position }) => ({ id, position }))).toEqual(before.filter(({ id }) => id !== 'task'))
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
  expect(flowStore.setState).toHaveBeenCalledExactlyOnceWith({ ariaLiveMessage: i18n.t('nodeMoved', { ns: 'pages.console-flow-designer-page', direction: copy.directions[key.replace('Arrow', '').toLowerCase() as keyof typeof copy.directions], x: Math.trunc(position.x), y: Math.trunc(position.y) }) })
  expect(canvas.nodeKeyDown).not.toHaveBeenCalled()
})

test.each([
  { key: 'ArrowLeft', shiftKey: true, snapToGrid: false, start: { x: 10, y: 20 }, expected: { x: -10, y: 20 } },
  { key: 'ArrowDown', shiftKey: false, snapToGrid: true, start: { x: 24, y: 48 }, expected: { x: 24, y: 72 } },
  { key: 'ArrowUp', shiftKey: true, snapToGrid: true, start: { x: 24, y: 48 }, expected: { x: 24, y: -48 } },
  { key: 'ArrowRight', shiftKey: false, snapToGrid: true, start: { x: 11.75, y: -19.25 }, expected: { x: 24, y: -24 } }
])('$key uses React Flow step, grid snapping and Shift rules ($shiftKey, $snapToGrid)', async ({ key, shiftKey, snapToGrid, start, expected }) => {
  overrideTaskNode({ position: start }); Object.assign(flowStoreState, { snapToGrid, snapGrid: [12, 24] })
  setup(); open(); await ready()
  const node = screen.getByRole('button', { name: 'Tarea: synthetic-task' }); node.focus()
  expect(fireEvent.keyDown(node, { key, shiftKey })).toBe(false)
  expect(canvas.nodes.find(({ id }) => id === 'task')!.position).toEqual(expected)
  expect(canvas.nodes.filter(({ selected }) => selected).map(({ id }) => id)).toEqual(['task'])
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
  expect(flowStore.setState).toHaveBeenCalledExactlyOnceWith({ ariaLiveMessage: i18n.t('nodeMoved', { ns: 'pages.console-flow-designer-page', direction: es.directions[key.replace('Arrow', '').toLowerCase() as keyof typeof es.directions], x: Math.trunc(start.x), y: Math.trunc(start.y) }) })
  expect(canvas.nodeKeyDown).not.toHaveBeenCalled()
})

test.each([
  { draggable: false, nodesDraggable: true }, { draggable: undefined, nodesDraggable: false }, { draggable: false, nodesDraggable: false }
])('a locked node leaves arrow keys, selection and dirty state untouched ($draggable, $nodesDraggable)', async ({ draggable, nodesDraggable }) => {
  overrideTaskNode({ draggable }); flowStoreState.nodesDraggable = nodesDraggable
  setup(); open(); await ready()
  const other = document.querySelector<HTMLElement>('.react-flow__node[data-id="sequence"]')!
  fireEvent.keyDown(other, { key: 'Enter' }); await waitFor(() => expect(document.getElementById('flow-inspector-heading')).toHaveFocus())
  const before = canvas.nodes
  const node = screen.getByRole('button', { name: 'Tarea: synthetic-task' }); node.focus()
  expect(fireEvent.keyDown(node, { key: 'ArrowRight' })).toBe(true)
  expect(canvas.nodes).toEqual(before); expect(canvas.nodes.filter(({ selected }) => selected).map(({ id }) => id)).toEqual(['sequence'])
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull(); expect(flowStore.setState).not.toHaveBeenCalled()
  expect(canvas.nodeKeyDown).toHaveBeenCalledOnce()
})

test('a draggable node override permits movement when the global lock is off', async () => {
  overrideTaskNode({ draggable: true }); flowStoreState.nodesDraggable = false
  setup(); open(); await ready()
  const position = { ...canvas.nodes.find(({ id }) => id === 'task')!.position }
  const node = screen.getByRole('button', { name: 'Tarea: synthetic-task' }); node.focus()
  expect(fireEvent.keyDown(node, { key: 'ArrowRight' })).toBe(false)
  expect(canvas.nodes.find(({ id }) => id === 'task')!).toMatchObject({ selected: true, position: { x: position.x + 5, y: position.y } })
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible(); expect(flowStore.setState).toHaveBeenCalledOnce()
})

test('an already selected node leaves movement and the event to React Flow without a second move', async () => {
  setup(); open(); await ready()
  const node = screen.getByRole('button', { name: 'Tarea: synthetic-task' })
  fireEvent.keyDown(node, { key: 'Enter' }); await waitFor(() => expect(document.getElementById('flow-inspector-heading')).toHaveFocus())
  const before = canvas.nodes; node.focus()
  expect(fireEvent.keyDown(node, { key: 'ArrowRight' })).toBe(true)
  expect(canvas.nodes).toEqual(before); expect(flowStore.setState).not.toHaveBeenCalled()
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull(); expect(canvas.nodeKeyDown).toHaveBeenCalledOnce()
})

test('arrow keys outside a node are ignored', async () => {
  setup(); open(); await ready()
  const before = canvas.nodes
  expect(fireEvent.keyDown(screen.getByRole('region', { name: es.canvas }), { key: 'ArrowRight' })).toBe(true)
  expect(canvas.nodes).toEqual(before); expect(flowStore.setState).not.toHaveBeenCalled()
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull()
})

test.each(['Enter', ' '])('%s and Escape keep node selection and focus behavior before an arrow move', async (key) => {
  setup(); open(); await ready()
  const node = screen.getByRole('button', { name: 'Tarea: synthetic-task' }); node.focus(); fireEvent.keyDown(node, { key })
  await waitFor(() => expect(document.getElementById('flow-inspector-heading')).toHaveFocus())
  expect(canvas.nodes.find(({ id }) => id === 'task')!.selected).toBe(true)
  fireEvent.keyDown(screen.getByLabelText(es.name), { key: 'Escape' }); await waitFor(() => expect(node).toHaveFocus())
  expect(canvas.nodes.every(({ selected }) => !selected)).toBe(true)
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull()
  fireEvent.keyDown(node, { key }); await waitFor(() => expect(document.getElementById('flow-inspector-heading')).toHaveFocus())
  node.focus(); fireEvent.keyDown(node, { key: 'Escape' })
  expect(node).toHaveFocus(); expect(canvas.nodes.every(({ selected }) => !selected)).toBe(true)
  const position = { ...canvas.nodes.find(({ id }) => id === 'task')!.position }
  fireEvent.keyDown(node, { key: 'ArrowRight' })
  expect(canvas.nodes.find(({ id }) => id === 'task')!).toMatchObject({ selected: true, position: { x: position.x + 5, y: position.y } })
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
})

test.each(['yaml', 'side-by-side'] as const)('revert clears local edits in %s despite the Monaco value echo and subsequent typing marks dirty', async (mode) => {
  setup(); open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: es[mode] }))
  const editor = await screen.findByRole('textbox', { name: es.yamlLabel })
  const persisted = serializeFlowToYaml(flowRecord.definition!)
  fireEvent.change(editor, { target: { value: `${persisted}\n# local edit` } })
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: es.revert }))
  await waitFor(() => expect(editor).toHaveValue(persisted))
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull()
  expect(calls().filter(({ path, method }) => path === flowPath && method === 'GET')).toHaveLength(2)
  expect(calls().some(({ method }) => method === 'PATCH')).toBe(false)
  fireEvent.change(editor, { target: { value: `${persisted}\n# another edit` } })
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
})

test('publish saves first, then posts versions and announces the pinned version', async () => {
  setup(); open(); await ready(); fireEvent.click(screen.getByTestId('publish-button'))
  expect(await screen.findByTestId('published-version-badge')).toHaveTextContent('v2 publicada')
  expect(calls().slice(-2).map(({ method, path }) => [method, path])).toEqual([['PATCH', flowPath], ['POST', versionPath]])
  expect(screen.getByTestId('flow-run-now-button')).toBeEnabled()
})

test.each([403, 422, 500, 0])('publish %s retains the saved draft indicator after the successful PATCH', async (status) => {
  setup({ [`POST ${versionPath}`]: () => { if (!status) throw new TypeError('synthetic network'); return Response.json({ errors: serverErrors }, { status }) } }); open(); await ready()
  fireEvent.click(screen.getByTestId('flow-palette-item-synthetic-task'))
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
  fireEvent.click(screen.getByTestId('publish-button'))
  expect(await screen.findByTestId('designer-error-banner')).toBeVisible()
  expect(screen.getByTestId('saved-indicator')).toBeVisible()
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull()
  expect(screen.queryByTestId('published-version-badge')).toBeNull()
  expect(screen.getAllByTestId('flow-node-shell')).toHaveLength(8)
  expect(calls().slice(-2).map(({ method, path }) => [method, path])).toEqual([['PATCH', flowPath], ['POST', versionPath]])
})

test('PATCH 422 keeps dirty state, shows validation problems and never publishes', async () => {
  setup({ [`PATCH ${flowPath}`]: () => Response.json({ errors: serverErrors }, { status: 422 }) }); open(); await ready()
  fireEvent.click(screen.getByTestId('flow-palette-item-synthetic-task')); fireEvent.click(screen.getByTestId('publish-button'))
  expect(await screen.findByTestId('designer-error-banner')).toHaveTextContent(es.validationFailed)
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
  expect(screen.getByTestId('flow-node-error-badge')).toBeVisible()
  expect(calls().some(({ path }) => path === versionPath)).toBe(false)
})

test('publish 422 merges structured node errors and safe flow-level Problems with accessible descriptions', async () => {
  setup({ [`POST ${versionPath}`]: () => Response.json({ errors: serverErrors }, { status: 422 }) }); open(); await ready(); fireEvent.click(screen.getByTestId('publish-button'))
  expect(await screen.findByTestId('flow-problems-panel')).toHaveTextContent('FLW-E007')
  expect(screen.getByTestId('flow-node-error-badge')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Tarea: synthetic-task' })).toHaveAttribute('aria-description', expect.stringContaining('Tipo de tarea desconocido'))
  expect(screen.getByTestId('designer-error-banner')).toHaveTextContent(es.validationFailed)
  expect(screen.getAllByText('Never display raw backend diagnostics')).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: 'Seleccionar nodo task' }))
  await waitFor(() => expect(document.activeElement).toHaveAttribute('data-id', 'task'))
})

test.each((['es', 'en'] as const).flatMap((locale) => (['save', 'publish'] as const).map((action) => [locale, action] as const)))('a refused mongo step is explained at that step in %s on %s', async (locale, action) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const refusal = () => Response.json({ code: 'FLOW_VALIDATION_FAILED', errors: [{ code: 'NATIVE_MONGO_UNAVAILABLE', nodeId: 'task', message: 'This installation has no document database', params: { nodeId: 'task' } }] }, { status: 422 })
  setup({ [action === 'save' ? `PATCH ${flowPath}` : `POST ${versionPath}`]: refusal }); open(); await ready()
  fireEvent.click(screen.getByTestId(action === 'save' ? 'save-draft-button' : 'publish-button'))
  const sentence = copy.validationParams.NATIVE_MONGO_UNAVAILABLE.replace('{nodeId}', 'task')
  expect(await screen.findByTestId('flow-problems-panel')).toHaveTextContent(sentence)
  expect(screen.getByTestId('flow-node-error-badge')).toBeVisible()
  expect(document.querySelector('.react-flow__node[data-id="task"]')).toHaveAttribute('aria-description', expect.stringContaining(sentence))
})

test.each(['es', 'en'] as const)('unsupported document operations have a localized step explanation in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  setup({ [`POST ${versionPath}`]: () => Response.json({ code: 'FLOW_VALIDATION_FAILED', errors: [{ code: 'UNSUPPORTED_OPERATION', nodeId: 'task', message: 'Backend diagnostics', params: { nodeId: 'task' } }] }, { status: 422 }) }); open(); await ready()
  fireEvent.click(screen.getByTestId('publish-button'))
  expect(await screen.findByTestId('flow-problems-panel')).toHaveTextContent(copy.validationParams.UNSUPPORTED_OPERATION.replace('{nodeId}', 'task'))
})

test('invalid YAML prevents PATCH and canvas switching and shows the degradation banner', async () => {
  setup(); open(); await ready(); fireEvent.click(screen.getByRole('tab', { name: es.yaml }))
  const editor = await screen.findByRole('textbox', { name: es.yamlLabel }); fireEvent.change(editor, { target: { value: 'nodes:\n  - id: broken\n    type: task\n  bad indentation' } })
  await screen.findByTestId('designer-yaml-degraded-banner'); fireEvent.click(screen.getByTestId('save-draft-button'))
  expect(await screen.findByTestId('designer-error-banner')).toHaveTextContent(es.invalidYaml)
  fireEvent.click(screen.getByRole('tab', { name: es.canvas })); expect(screen.getByRole('tab', { name: es.yaml })).toHaveAttribute('aria-selected', 'true')
  expect(calls().some(({ method }) => method === 'PATCH')).toBe(false)
})

test('fresh draft, empty catalogue and loading skeleton have explicit states', async () => {
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition: {} }, [`GET ${taskTypesPath}`]: { items: [] } }); open()
  expect(screen.getByRole('status', { name: es.loading })).toBeVisible()
  expect(await screen.findByText(es.paletteEmpty)).toBeVisible(); expect(screen.getByRole('heading', { name: es.emptyCanvas })).toBeVisible()
})

test.each([403, 404, 500, 0])('load %s renders an appropriate state with retry and request diagnostics', async (status) => {
  let attempt = 0
  setup({ [`GET ${flowPath}`]: () => { if (++attempt > 1) return Response.json(flowRecord); if (!status) throw new TypeError('synthetic network'); return Response.json({ requestId: 'req_synthetic_designer', message: 'raw server text' }, { status }) } }); open()
  if (status === 403) await screen.findByRole('heading', { name: es.noAccess })
  else if (status === 404) { await screen.findByRole('heading', { name: es.notFound }); expect(screen.getByRole('link', { name: es.back })).toHaveAttribute('href', '/console/flows') }
  else { await screen.findByRole('heading', { name: es.errorTitle }); if (status) expect(screen.getByText('req_synthetic_designer')).toBeVisible(); fireEvent.click(screen.getByRole('button', { name: es.retry })); await ready() }
  expect(screen.queryByText('raw server text')).toBeNull()
})

test.each([403, 422, 500, 0])('save %s uses localized copy and retains dirty canvas state', async (status) => {
  setup({ [`PATCH ${flowPath}`]: () => { if (!status) throw new TypeError('synthetic network'); return Response.json({ message: 'requires superadmin' }, { status }) } }); open(); await ready()
  const node = screen.getByRole('button', { name: 'Tarea: synthetic-task' }); fireEvent.keyDown(node, { key: 'Enter' })
  fireEvent.change(screen.getByLabelText(es.name), { target: { value: 'Renamed' } })
  fireEvent.click(screen.getByTestId('save-draft-button'))
  const banner = await screen.findByTestId('designer-error-banner')
  expect(banner).toHaveTextContent(status === 403 ? es.errors['403'] : status === 500 ? es.errors.server : es.requestFailed)
  expect(screen.getAllByTestId('flow-node-shell')).toHaveLength(7); expect(screen.getByTestId('unsaved-changes-indicator')).toBeVisible()
  expect(screen.queryByText('requires superadmin')).toBeNull()
})

test.each([403, 422, 500, 0])('save %s preserves clean state before and after a successful save', async (status) => {
  let reject = true
  setup({ [`PATCH ${flowPath}`]: () => { if (!reject) return Response.json(flowRecord); if (!status) throw new TypeError('synthetic network'); return Response.json({ errors: serverErrors }, { status }) } }); open(); await ready()
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('designer-error-banner')
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull()
  expect(screen.queryByTestId('saved-indicator')).toBeNull()
  reject = false; fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('saved-indicator')
  reject = true; fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('designer-error-banner')
  expect(screen.queryByTestId('unsaved-changes-indicator')).toBeNull()
  expect(screen.getByTestId('saved-indicator')).toBeVisible()
  expect(screen.getAllByTestId('flow-node-shell')).toHaveLength(7)
  expect(calls().filter(({ method }) => method === 'PATCH')).toHaveLength(3)
})

test.each(['/console/flows/f1', '/missing'])('no workspace or missing flowId makes zero page requests for %s', (route) => {
  context.value.activeWorkspaceId = null; setup(); open(route)
  expect(screen.getByRole('heading', { name: es.blocked })).toBeVisible()
  expect(calls()).toEqual([])
})

test('run-now requires confirmation, cancel restores focus, and success offers the execution link', async () => {
  setup({ [`GET ${flowPath}`]: { ...flowRecord, status: 'draft', publishedVersion: 1 } }); open(); await ready()
  const trigger = screen.getByRole('button', { name: 'Ejecutar ahora Synthetic flow' }); trigger.focus(); fireEvent.click(trigger)
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByTestId('confirm-action-cancel'))
  await waitFor(() => expect(trigger).toHaveFocus()); expect(calls().some(({ path }) => path === triggerPath)).toBe(false)
  fireEvent.click(trigger); await waitFor(() => expect(screen.getByTestId('confirm-action-confirm')).toBeEnabled()); fireEvent.click(screen.getByTestId('confirm-action-confirm'))
  expect(await screen.findByRole('link', { name: es.viewRun })).toHaveAttribute('href', '/console/flows/f1/runs/synthetic-execution')
  expect(calls().filter(({ method }) => method === 'POST')).toEqual([{ method: 'POST', path: triggerPath, body: {} }])
  expect(calls().some(({ path }) => path.includes('/schedule/trigger'))).toBe(false)
})

test('post-blueprint formatter keeps interaction details and safely localizes unknown or incomplete diagnostics', () => {
  const nodes = definitionToNodes(flowRecord.definition!), edges = definitionToEdges(flowRecord.definition!)
  expect(evaluateConnection({ source: 'task', target: 'task' }, nodes, edges).code).toBe('SELF_LOOP')
  expect(evaluateConnection({ source: 'wait', target: 'parallel' }, nodes, edges).code).toBe('FLW-E002')
  expect(describeFlowValidationError(serverErrors[0], 'es')).toContain('"synthetic-task"')
  expect(describeFlowValidationError({ code: 'FLW-E006', nodeId: null }, 'en')).toBe(en.validation['FLW-E006'])
  expect(describeFlowValidationError({ code: 'UNKNOWN', nodeId: null }, 'en')).toBe(en.validationUnknown)
  expect(describeFlowValidationError({ code: 'WEBHOOK_PATH_DUPLICATE', nodeId: null }, 'en')).toBe(en.validation.WEBHOOK_PATH_DUPLICATE)
  expect(describeFlowValidationError({ code: 'WEBHOOK_PATH_DUPLICATE', nodeId: null }, 'es')).toBe(es.validation.WEBHOOK_PATH_DUPLICATE)
})


test('locale changes preserve unsaved graph edits without issuing another load', async () => {
  setup(); open(); await ready()
  fireEvent.click(screen.getByTestId('flow-palette-item-synthetic-task'))
  await act(async () => { await i18n.changeLanguage('en') })
  expect(screen.getAllByTestId('flow-node-shell')).toHaveLength(8)
  expect(screen.getByTestId('unsaved-changes-indicator')).toHaveTextContent(en.unsaved)
  expect(screen.getByRole('region', { name: en.notifications })).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: es.notifications })).toBeNull()
  expect(calls().filter(({ method, path }) => method === 'GET' && path === flowPath)).toHaveLength(1)
})

test('palette failures keep localized fallback copy and retry only the catalogue request', async () => {
  let attempt = 0
  setup({ [`GET ${taskTypesPath}`]: () => ++attempt === 1 ? Response.json({ message: 'raw palette backend message' }, { status: 500 }) : Response.json({ items: taskTypes }) }); open()
  const palette = await screen.findByTestId('flow-palette-error')
  expect(palette).toHaveTextContent(es.paletteError); expect(palette).toHaveTextContent(es.paletteErrorFallback); expect(screen.queryByText('raw palette backend message')).toBeNull()
  fireEvent.click(within(palette).getByRole('button', { name: es.retry })); await screen.findByTestId('flow-palette-item-synthetic-task')
  expect(calls().filter(({ path }) => path === taskTypesPath)).toHaveLength(2)
  expect(calls().filter(({ path }) => path === flowPath)).toHaveLength(1)
})

test.each(['es', 'en'] as const)('palette preserves legacy Error.message details in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  setup({ [`GET ${taskTypesPath}`]: () => { throw new Error('Synthetic catalogue connection failure') } }); open()
  const palette = await screen.findByTestId('flow-palette-error')
  expect(palette).toHaveTextContent(locale === 'es' ? es.paletteError : en.paletteError)
  expect(palette).toHaveTextContent('Synthetic catalogue connection failure')
  expect(calls().filter(({ path }) => path === taskTypesPath)).toHaveLength(1)
})

test('semantic YAML markers block publish and reverting drops the edited YAML buffer', async () => {
  setup(); open(); await ready(); fireEvent.click(screen.getByRole('tab', { name: es.yaml }))
  const editor = await screen.findByRole('textbox', { name: es.yamlLabel })
  fireEvent.change(editor, { target: { value: 'apiVersion: v1.0\nname: Synthetic\nnodes:\n  - id: unknown\n    type: task\n    taskType: missing' } })
  await waitFor(() => expect(screen.getByTestId('publish-button')).toBeDisabled())
  fireEvent.click(screen.getByRole('button', { name: es.revert }))
  await waitFor(() => expect(editor).toHaveValue(serializeFlowToYaml(flowRecord.definition!)))
  expect(calls().filter(({ method }) => method === 'PATCH')).toHaveLength(0)
})


test('workspace loading and errors keep the legacy retry action without page traffic', async () => {
  setup(); context.value.activeWorkspaceId = null; context.value.loading = true
  const view = open(); expect(screen.getByRole('status', { name: es.workspaceLoading })).toBeVisible(); expect(calls()).toEqual([])
  view.unmount(); context.value.loading = false; context.value.error = { status: 500 }; context.value.reloadWorkspaces = vi.fn()
  open(); await screen.findByRole('heading', { name: es.workspaceError })
  fireEvent.click(screen.getByRole('button', { name: es.retry })); expect(context.value.reloadWorkspaces).toHaveBeenCalledOnce(); expect(calls()).toEqual([])
})

test.each([422, 503])('run-now handles %s without exposing raw diagnostics or calling schedules', async (status) => {
  setup({ [`GET ${flowPath}`]: { ...flowRecord, publishedVersion: 1 }, [`POST ${triggerPath}`]: () => Response.json({ code: 'NATIVE_DEFINITION_REJECTED', reason: 'Unsupported node: parallel-control', message: 'raw secret diagnostics' }, { status }) });
  open(); await ready(); fireEvent.click(screen.getByTestId('flow-run-now-button'));
  await waitFor(() => expect(screen.getByTestId('confirm-action-confirm')).toBeEnabled()); fireEvent.click(screen.getByTestId('confirm-action-confirm'));
  expect(await screen.findByTestId('flow-run-now-error')).toHaveTextContent(status === 422 ? 'parallel-control' : es.engineUnavailable);
  expect(screen.queryByText('raw secret diagnostics')).toBeNull();
  expect(calls().filter(({ method }) => method === 'POST')).toEqual([{ method: 'POST', path: triggerPath, body: {} }]);
  expect(calls().some(({ path }) => path.includes('/schedule/trigger'))).toBe(false);
});

test('run-now shows the step and the reason of a refused start', async () => {
  setup({ [`GET ${flowPath}`]: { ...flowRecord, publishedVersion: 1 }, [`POST ${triggerPath}`]: () => Response.json({ code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: storage-get-2', errors: [{ code: 'NATIVE_DEFINITION_REJECTED', nodeId: 'storage-get-2', params: { reason: 'unreachable', nodeId: 'storage-get-2' } }] }, { status: 422 }) });
  open(); await ready(); fireEvent.click(screen.getByTestId('flow-run-now-button'));
  await waitFor(() => expect(screen.getByTestId('confirm-action-confirm')).toBeEnabled()); fireEvent.click(screen.getByTestId('confirm-action-confirm'));
  expect(await screen.findByTestId('flow-run-now-error')).toHaveTextContent('El paso "storage-get-2" no está conectado');
});

test('no published version prevents starting and explains publication is required', async () => {
  setup(); open(); await ready();
  expect(screen.getByTestId('flow-run-now-button')).toBeDisabled();
  expect(screen.getByText(es.runBlocked)).toBeVisible(); fireEvent.click(screen.getByTestId('flow-run-now-button'));
  expect(calls().filter(({ method }) => method === 'POST')).toEqual([]);
  expect(calls().some(({ path }) => path.includes('/schedule/trigger'))).toBe(false);
});

test('saving a draft preserves the published version loaded from the API', async () => {
  setup({ [`GET ${flowPath}`]: { ...flowRecord, publishedVersion: 3 } }); open(); await ready();
  expect(screen.getByTestId('published-version-badge')).toHaveTextContent('3');
  expect(screen.getByTestId('flow-run-now-button')).toBeEnabled();
  fireEvent.click(screen.getByTestId('save-draft-button'));
  await screen.findByTestId('saved-indicator');
  expect(screen.getByTestId('flow-run-now-button')).toBeEnabled();
  expect(screen.getByTestId('published-version-badge')).toHaveTextContent('3');
});

inputDialogCases(async (inputs, failure) => {
  sessionStorage.removeItem('falcone:run-input:synthetic-user:synthetic-workspace:f1:1')
  setup({
    [`GET ${flowPath}`]: { ...flowRecord, publishedVersion: 1 },
    [`GET ${versionPath}/1`]: { definition: { inputs } },
    [`POST ${triggerPath}`]: failure ? () => Response.json({ code: 'INVALID_INPUT', reason: failure === 'whole' ? 'Run input is too large' : 'Invalid run input: title', message: 'private server value' }, { status: 422 }) : { executionId: 'input-run' },
  })
  open(); await ready()
}, () => calls().find(({ method }) => method === 'POST')?.body)

const gateFlow = (stepId: string, when: string) => ({ apiVersion: 'v1.0', name: 'Synthetic flow', nodes: [
  { id: stepId, type: 'approval', next: 'route' },
  { id: 'route', type: 'branch', arms: [{ when, next: 'done' }], default: 'done' },
  { id: 'done', type: 'wait', duration: 'PT1S' },
] }) as import('../src/pages/consoleFlowDesigner/flows').FlowDefinition

test.each(['yaml', 'side-by-side'] as const)('a wrong expression corrected in the %s view clears the problem and publishes without a reload', async (mode) => {
  const wrong = gateFlow('review', 'nodes.review.output.approved &&'), corrected = gateFlow('review', 'nodes.review.output.approved')
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition: wrong } }); open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: es[mode] }))
  const editor = await screen.findByRole('textbox', { name: es.yamlLabel })
  const publish = screen.getByTestId('publish-button')
  expect(publish).toBeDisabled()
  fireEvent.change(editor, { target: { value: serializeFlowToYaml(corrected) } })
  await waitFor(() => expect(publish).toBeEnabled())
  expect(screen.queryByText(/FLW-E005|no puede analizarse/)).toBeNull()
  fireEvent.change(editor, { target: { value: 'nodes:\n  - id: broken\n  bad indentation' } })
  await waitFor(() => expect(publish).toBeDisabled())
  fireEvent.change(editor, { target: { value: serializeFlowToYaml(corrected) } })
  await waitFor(() => expect(publish).toBeEnabled())
  fireEvent.click(publish)
  await waitFor(() => expect(calls().filter(({ method, path }) => method === 'POST' && path === versionPath)).toHaveLength(1))
  expect(calls().find(({ method }) => method === 'PATCH')?.body).toEqual({ definition: corrected, definition_yaml: serializeFlowToYaml(corrected) })
})

test('a refused save no longer blocks once the YAML text is edited', async () => {
  let attempt = 0
  setup({ [`PATCH ${flowPath}`]: () => ++attempt === 1 ? Response.json({ errors: serverErrors }, { status: 422 }) : Response.json(flowRecord) }); open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: es.yaml }))
  const editor = await screen.findByRole('textbox', { name: es.yamlLabel })
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await waitFor(() => expect(screen.getByTestId('publish-button')).toBeDisabled())
  fireEvent.change(editor, { target: { value: serializeFlowToYaml(gateFlow('review', 'nodes.review.output.approved')) } })
  await waitFor(() => expect(screen.getByTestId('publish-button')).toBeEnabled())
})

test('RC2 saves ask, format and index expressions unchanged', async () => {
  const definition = { apiVersion: 'v1.0', name: flowRecord.name, nodes: [
    { id: 'ask', type: 'task', taskType: 'synthetic-task', next: 'format' },
    { id: 'format', type: 'task', taskType: 'synthetic-task', input: { value: '${nodes.ask.output.text}' }, next: 'index' },
    { id: 'index', type: 'task', taskType: 'synthetic-task', input: { value: '${nodes.format.output.text}' }, next: 'route' },
    { id: 'route', type: 'branch', arms: [{ when: 'nodes.index.output.text == "ask format index" // ask format index', next: 'done' }], default: 'done' },
    { id: 'done', type: 'task', taskType: 'synthetic-task' },
  ] } as import('../src/pages/consoleFlowDesigner/flows').FlowDefinition
  expect(runFlowSemantics({ yaml: serializeFlowToYaml(definition), nativeFlow: true }).markers).toEqual([])
  setup({ [`GET ${flowPath}`]: { ...flowRecord, nativeFlow: true, definition } }); open(); await ready()
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('saved-indicator')
  expect(calls().find(({ method }) => method === 'PATCH')?.body.definition.nodes).toEqual(definition.nodes)
})

test.each(['es', 'en'] as const)('a failing expression that names the step "as" says to rename it in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const definition = gateFlow('as', 'nodes.as.output.approved')
  const expected = copy.validationStepName.replace('{expression}', 'nodes.as.output.approved').replace('{stepName}', 'as')
  expect(runFlowSemantics({ yaml: serializeFlowToYaml(definition), locale }).markers[0].message).toContain(expected)
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition } }); open(); await ready()
  expect(screen.getByText(expected, { exact: false })).toBeInTheDocument()
  const route = document.querySelector<HTMLElement>('.react-flow__node[data-id="route"]')!
  fireEvent.keyDown(route, { key: 'Enter' })
  expect(await screen.findByTestId('expression-field-error')).toHaveTextContent(copy.expressionStepNameError.replace('{stepName}', 'as'))
})

test('the approval panel offers the time limit rule, fail by default, and saves reject', async () => {
  const definition = gateFlow('review', 'nodes.review.output.approved')
  Object.assign(definition.nodes[0], { timeout: 'PT1H' })
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition } }); open(); await ready()
  fireEvent.keyDown(document.querySelector<HTMLElement>('.react-flow__node[data-id="review"]')!, { key: 'Enter' })
  const select = await screen.findByRole('combobox', { name: es.onTimeout })
  expect(select).toHaveTextContent(es.onTimeoutFail)
  await chooseOption(select, es.onTimeoutReject)
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('saved-indicator')
  expect(calls().find(({ method }) => method === 'PATCH')?.body.definition.nodes[0]).toEqual({ id: 'review', type: 'approval', timeout: 'PT1H', onTimeout: 'reject', next: 'route' })
})

test.each([400, 422].flatMap((status) => ['save-draft-button', 'publish-button'].map((button) => ({ status, button }))))('save and publish list each server validation message and location for $status with $button', async ({ status, button }) => {
  const errors = [
    { code: 'FLW-E000', path: '/inputs/count/type', message: '<b>Count type is invalid</b>' },
    { code: 'FLW-E001', nodeId: 'start', message: 'Start needs a target' },
  ]
  const rejection = button === 'save-draft-button' ? `PATCH ${flowPath}` : `POST ${versionPath}`
  setup({ [rejection]: () => Response.json({ code: 'FLOW_DEFINITION_INVALID', errors }, { status }) })
  open(); await ready()
  fireEvent.click(screen.getByTestId(button))
  const panel = await screen.findByTestId('flow-problems-panel')
  expect(panel).toHaveTextContent('/inputs/count/type')
  expect(panel).toHaveTextContent('<b>Count type is invalid</b>')
  expect(panel).toHaveTextContent('start')
  expect(panel).toHaveTextContent('Start needs a target')
  expect(panel.querySelector('b')).toBeNull()
  expect(panel).toBeVisible()
  if (button === 'save-draft-button') {
    fireEvent.click(screen.getByRole('button', { name: i18n.t('problems', { ns: 'pages.console-flow-designer-page', count: 2 }) }))
    expect(panel).not.toBeVisible()
    fireEvent.click(screen.getByTestId(button))
    await waitFor(() => expect(panel).toBeVisible())
  }
})


test('editing after a refused publish save allows Publish again without a separate Save draft', async () => {
  let reject = true
  setup({ [`PATCH ${flowPath}`]: () => reject
    ? Response.json({ errors: serverErrors }, { status: 422 })
    : Response.json(flowRecord) })
  open(); await ready()
  fireEvent.click(screen.getByTestId('flow-palette-item-synthetic-task'))
  fireEvent.click(screen.getByTestId('publish-button'))
  await screen.findByTestId('designer-error-banner')
  expect(screen.getByTestId('publish-button')).toBeDisabled()
  reject = false
  fireEvent.click(screen.getByTestId('flow-palette-item-synthetic-task'))
  await waitFor(() => expect(screen.getByTestId('publish-button')).toBeEnabled())
  fireEvent.click(screen.getByTestId('publish-button'))
  await waitFor(() => expect(calls().some(({ path }) => path === versionPath)).toBe(true))
})

test.each(['es', 'en'] as const)('task input template problems identify their owning step in %s', (locale) => {
  const definition = { apiVersion: 'v1.0', name: 'Template flow', nodes: [
    { id: 'summary', type: 'task', taskType: 'llm.complete', input: { prompt: '${input.text}' }, next: 'save' },
    { id: 'save', type: 'task', taskType: 'db.query', input: { values: [{ name: '${nodes.summary.output.as}' }] } },
  ] } as import('../src/pages/consoleFlowDesigner/flows').FlowDefinition
  const yaml = serializeFlowToYaml(definition)
  const markers = runFlowSemantics({ yaml, locale, nativeFlow: true }).markers
  expect(markers).toHaveLength(1)
  expect(markers[0].nodeId).toBe('save')
  expect(yaml.split('\n')[markers[0].line - 1]).toContain('save')
  const copy = locale === 'es' ? es : en
  expect(markers[0].message).toContain(copy.validationPropertyName
    .replace('{expression}', 'nodes.summary.output.as').replaceAll('{propertyName}', 'as'))
})

test.each(['es', 'en'] as const)('unclosed native templates explain the missing brace in %s', (locale) => {
  const yaml = serializeFlowToYaml({ apiVersion: 'v1.0', name: 'Unclosed template', nodes: [
    { id: 'save', type: 'task', taskType: 'db.query', input: { value: '${input.text' } },
  ] })
  const markers = runFlowSemantics({ yaml, locale, nativeFlow: true }).markers
  expect(markers).toHaveLength(1)
  expect(markers[0].nodeId).toBe('save')
  expect(markers[0].message).toContain((locale === 'es' ? es : en).validationUnclosedTemplate.replace('{expression}', 'input.text'))
  expect(runFlowSemantics({ yaml, locale, nativeFlow: false }).markers).toHaveLength(0)
})

test.each([true, false])('the designer uses the flow engine for task templates (native=%s)', async (nativeFlow) => {
  const definition = { apiVersion: 'v1.0', name: flowRecord.name, nodes: [
    { id: 'save', type: 'task', taskType: 'synthetic-task', input: { value: '${input.as}' } },
  ] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, nativeFlow, definition } })
  open(); await ready()
  await waitFor(() => expect(screen.getByTestId('publish-button').hasAttribute('disabled')).toBe(nativeFlow))
  if (nativeFlow) expect(canvas.nodes.find(({ id }) => id === 'save')?.data.validationErrors).toEqual([
    expect.objectContaining({ code: 'FLW-E005', nodeId: 'save' }),
  ])
})

test.each(['en', 'es'] as const)('explains and preserves named user and role approvers in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const definition = gateFlow('review', 'nodes.review.output.approved')
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition } }); open(); await ready()
  fireEvent.keyDown(document.querySelector<HTMLElement>('.react-flow__node[data-id="review"]')!, { key: 'Enter' })
  const input = await screen.findByRole('textbox', { name: copy.approvers })
  expect(input).toHaveAccessibleDescription(copy.approversHint)
  const value = 'user:release reviewer, role:workspace_admin'
  for (const character of value) {
    fireEvent.change(input, { target: { value: (input as HTMLInputElement).value + character } })
  }
  expect(input).toHaveValue(value)
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('saved-indicator')
  expect(calls().find(({ method }) => method === 'PATCH')?.body.definition.nodes[0].approvers).toEqual(['user:release reviewer', 'role:workspace_admin'])
})

test.each(['en', 'es'] as const)('invalid approvers from the server identify the step in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  setup({ [`PATCH ${flowPath}`]: () => Response.json({ code: 'INVALID_APPROVERS', errors: [{ code: 'INVALID_APPROVERS', nodeId: 'task', path: 'nodes.task.approvers', message: 'Invalid approvers for step "Release review"', params: { nodeId: 'task', stepName: 'Release review' } }] }, { status: 422 }) }); open(); await ready()
  fireEvent.click(screen.getByTestId('save-draft-button'))
  expect(await screen.findByTestId('flow-problems-panel')).toHaveTextContent(copy.validationParams.INVALID_APPROVERS.replace('{stepName}', 'Release review'))
  expect(screen.getByTestId('flow-node-error-badge')).toBeVisible()
})

test('resets the approver draft when selection or external approvers change', async () => {
  await i18n.changeLanguage('en')
  const nodes = definitionToNodes({
    ...gateFlow('review', 'nodes.review.output.approved'),
    nodes: [
      { id: 'review', type: 'approval', approvers: ['user:ana'] },
      { id: 'other', type: 'approval', approvers: ['role:qa'] },
    ],
  })
  const onChangeDsl = vi.fn()
  const panel = (node: typeof nodes[number]) => <NodePropertyPanel node={node} taskTypes={[]} stepIds={[]} onChangeDsl={onChangeDsl} />
  const view = render(panel(nodes[0]))
  const input = screen.getByRole('textbox', { name: en.approvers })
  fireEvent.change(input, { target: { value: 'user:ana, ' } })
  expect(input).toHaveValue('user:ana, ')
  view.rerender(panel(nodes[1]))
  expect(input).toHaveValue('role:qa')
  view.rerender(panel({ ...nodes[1], data: { ...nodes[1].data, dsl: { id: 'other', type: 'approval', approvers: ['user:ben'] } } }))
  expect(input).toHaveValue('user:ben')
})

test.each(['en', 'es'] as const)('native RC 1 settings survive editing from YAML and canvas in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup({ [`GET ${flowPath}`]: { ...flowRecord, nativeFlow: true } })
  open(); await ready()
  const definition: import('../src/pages/consoleFlowDesigner/flows').FlowDefinition = {
    apiVersion: 'v1.1', name: flowRecord.name, timeout: 'PT2H',
    onFailure: { id: 'handler', type: 'task', taskType: 'synthetic-task', input: {} },
    nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' },
      body: { id: 'child', type: 'sub-flow', flowId: 'published-child', input: { item: '${item}', index: '${index}' } } }],
  }
  fireEvent.click(screen.getByRole('tab', { name: copy.yaml }))
  fireEvent.change(await screen.findByRole('textbox', { name: copy.yamlLabel }), { target: { value: serializeFlowToYaml(definition) } })
  fireEvent.click(screen.getByRole('tab', { name: copy.canvas }))
  fireEvent.change(await screen.findByDisplayValue('PT2H'), { target: { value: 'PT3H' } })
  fireEvent.click(screen.getByRole('tab', { name: copy.yaml }))
  expect(parseYamlToFlow(String((screen.getByRole('textbox', { name: copy.yamlLabel }) as HTMLTextAreaElement).value))).toMatchObject({ ...definition, timeout: 'PT3H' })
})

test.each(['en', 'es'] as const)('incomplete YAML loop renders editable invalid fields in %s', async locale => {
  await i18n.changeLanguage(locale)
  const nodes = definitionToNodes({ apiVersion: 'v1.1', name: 'Incomplete', nodes: [{ id: 'loop', type: 'map' }] } as Parameters<typeof definitionToNodes>[0])
  render(<NodePropertyPanel node={nodes[0]} taskTypes={[]} stepIds={[]} onChangeDsl={vi.fn()} />)
  expect(screen.getAllByRole('spinbutton')).toHaveLength(2)
  for (const field of screen.getAllByRole('spinbutton')) {
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveValue(null)
  }
})

test.each(['en', 'es'] as const)('a loop inserted from the palette uses the native input namespace in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup({ [`GET ${flowPath}`]: { ...flowRecord, nativeFlow: true } })
  open(); await ready()
  fireEvent.click(within(screen.getByTestId('flow-palette')).getByRole('button', { name: copy.nodeTypes.map }))
  fireEvent.click(screen.getByRole('tab', { name: copy.yaml }))
  const definition = parseYamlToFlow((await screen.findByRole('textbox', { name: copy.yamlLabel }) as HTMLTextAreaElement).value)
  expect(definition.nodes.find(node => node.type === 'map')).toMatchObject({ collection: '${input.items}' })
})

test.each(['drawn connection', 'YAML edit'] as const)('side-by-side panel edits preserve a %s in the saved draft', async source => {
  await i18n.changeLanguage('en')
  const definition = { apiVersion: 'v1.1' as const, name: 'Panel edits', nodes: [
    { id: 'a', type: 'sub-flow' as const, flowId: 'child' },
    { id: 'b', type: 'sub-flow' as const, flowId: 'other' },
  ] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, nativeFlow: true, definition } })
  open(); await ready()
  if (source === 'drawn connection') act(() => canvas.connect({ source: 'a', target: 'b', sourceHandle: 'next', targetHandle: null }))
  fireEvent.click(screen.getByRole('tab', { name: en['side-by-side'] }))
  const editor = await screen.findByRole('textbox', { name: en.yamlLabel }) as HTMLTextAreaElement
  if (source === 'YAML edit') fireEvent.change(editor, { target: { value: serializeFlowToYaml({ ...definition, nodes: [{ ...definition.nodes[0], name: 'Typed name', next: 'b' }, definition.nodes[1]] }) } })
  fireEvent.click(document.querySelector<HTMLElement>('.react-flow__node[data-id="a"]')!)
  fireEvent.change(screen.getByDisplayValue('child'), { target: { value: 'updated-child' } })
  const expected = { id: 'a', next: 'b', flowId: 'updated-child', ...(source === 'YAML edit' ? { name: 'Typed name' } : {}) }
  expect(parseYamlToFlow(editor.value).nodes[0]).toMatchObject(expected)
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body).toMatchObject({ definition: { nodes: [expect.objectContaining(expected), expect.anything()] } }))
})

test('side-by-side clearing a sub-flow version removes it from YAML and the saved draft', async () => {
  await i18n.changeLanguage('en')
  const definition = { apiVersion: 'v1.1' as const, name: 'Clear version', nodes: [
    { id: 'a', type: 'sub-flow' as const, flowId: 'child', flowVersion: '7' },
    { id: 'b', type: 'sub-flow' as const, flowId: 'other' },
  ] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, nativeFlow: true, definition } })
  open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: en['side-by-side'] }))
  const editor = await screen.findByRole('textbox', { name: en.yamlLabel }) as HTMLTextAreaElement
  fireEvent.change(editor, { target: { value: serializeFlowToYaml({ ...definition, nodes: [{ ...definition.nodes[0], name: 'Typed name', next: 'b' }, definition.nodes[1]] }) } })
  fireEvent.click(document.querySelector<HTMLElement>('.react-flow__node[data-id="a"]')!)
  fireEvent.change(screen.getByDisplayValue('7'), { target: { value: '' } })
  const expected = { id: 'a', type: 'sub-flow', flowId: 'child', name: 'Typed name', next: 'b' }
  expect(parseYamlToFlow(editor.value).nodes[0]).toEqual(expected)
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body.definition.nodes[0]).toEqual(expected))
})

test.each(['en', 'es'] as const)('Unpublished changes explain that starts use the published version in %s', async locale => {
  await i18n.changeLanguage(locale)
  setup({ [`GET ${flowPath}`]: { ...flowRecord, publishedVersion: 1, hasUnpublishedChanges: true } })
  open(); await ready()
  expect(screen.getByText((locale === 'en' ? en : es).starts.published)).toBeVisible()
})

test('Saving aliased triggers persists their YAML source alongside the parsed draft', async () => {
  const trigger = { kind: 'cron', schedule: '0 * * * *' }
  const definition = { ...flowRecord.definition!, triggers: [trigger, trigger] }
  const source = serializeFlowToYaml(definition)
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition, definitionYaml: source }, [`PATCH ${flowPath}`]: { ...flowRecord, definition, definitionYaml: source } })
  open(); await ready()
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body.definition).toMatchObject(definition))
  const body = calls().find(call => call.method === 'PATCH')!.body
  expect(parseYamlToFlow(body.definition_yaml)).toEqual(body.definition)
  expect(hasTriggerAliases(body.definition_yaml)).toBe(true)
})

test.each(['en', 'es'] as const)('Published flows without draft changes hide the publish reminder in %s', async locale => {
 await i18n.changeLanguage(locale)
 setup({ [`GET ${flowPath}`]: { ...flowRecord, publishedVersion: 1, hasUnpublishedChanges: false } })
 open(); await ready()
 expect(screen.queryByText((locale === 'en' ? en : es).starts.published)).toBeNull()
})

test.each(['en', 'es'] as const)('Saving after removing aliases reloads the new starts in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const trigger = { kind: 'cron', schedule: '0 * * * *' }
  const aliased = { ...flowRecord.definition!, triggers: [trigger, trigger] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition: aliased, definitionYaml: serializeFlowToYaml(aliased) } })
  const first = open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: copy.yaml }))
  const editor = await screen.findByRole('textbox', { name: copy.yamlLabel })
  const replacement = { ...flowRecord.definition!, triggers: [{ kind: 'webhook', path: 'replacement' }] }
  fireEvent.change(editor, { target: { value: serializeFlowToYaml(replacement) } })
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body.definition.triggers).toEqual(replacement.triggers))
  const saved = calls().find(call => call.method === 'PATCH')!.body
  expect(parseYamlToFlow(saved.definition_yaml)).toEqual(saved.definition)
  first.unmount(); requests.verify()
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition: saved.definition, definitionYaml: saved.definition_yaml } })
  open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: copy.yaml }))
  const reloaded = await screen.findByRole('textbox', { name: copy.yamlLabel }) as HTMLTextAreaElement
  expect(parseYamlToFlow(reloaded.value).triggers).toEqual(replacement.triggers)
  expect(hasTriggerAliases(reloaded.value)).toBe(false)
})


test.each(['en', 'es'] as const)('Invalid event matches block Save and Publish until corrected in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const definition = { ...flowRecord.definition!, triggers: [{ kind: 'platform-event', topic: 'orders', filter: { status: 'paid', region: 'west' } }] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition }, 'GET /v1/events/workspaces/synthetic-workspace/topics': { items: [{ topicName: 'orders' }] } })
  open(); await ready()
  const save = screen.getByTestId('save-draft-button'), publish = screen.getByTestId('publish-button')
  const values = screen.getAllByRole('textbox', { name: copy.starts.value })
  fireEvent.change(values[0], { target: { value: '{' } })
  expect(save).toBeDisabled(); expect(publish).toBeDisabled()
  expect(screen.getByText(copy.starts.invalidMatches)).toBeVisible()
  expect(screen.getByText(copy.starts.jsonError)).toBeVisible()
  fireEvent.click(save); fireEvent.click(publish)
  expect(calls().filter(call => call.method === 'PATCH')).toHaveLength(0)
  expect(save).toHaveAttribute('aria-describedby', 'invalid-starts-reason')
  expect(publish).toHaveAttribute('aria-describedby', 'invalid-starts-reason')
  fireEvent.click(screen.getByRole('button', { name: copy.inspector }))
  expect(screen.getByText(copy.starts.invalidMatches)).toBeVisible()
  expect(save).toBeDisabled(); expect(publish).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: copy.inspector }))
  const node = screen.getAllByTestId('flow-node-shell')[0].closest('.react-flow__node')!
  fireEvent.click(node)
  expect(screen.queryByRole('textbox', { name: copy.starts.value })).toBeNull()
  expect(screen.getByText(copy.starts.invalidMatches)).toBeVisible()
  expect(save).toBeDisabled(); expect(publish).toBeDisabled()
  fireEvent.keyDown(screen.getByLabelText(copy.name), { key: 'Escape' })
  const restored = await screen.findAllByRole('textbox', { name: copy.starts.value })
  expect(restored[0]).toHaveValue('{')
  fireEvent.change(restored[0], { target: { value: '"ready"' } })
  expect(save).toBeEnabled(); expect(publish).toBeEnabled()
  const fields = screen.getAllByRole('textbox', { name: copy.starts.field })
  fireEvent.change(fields[1], { target: { value: 'status' } })
  expect(save).toBeDisabled(); expect(publish).toBeDisabled()
  expect(screen.getByText(copy.starts.invalidMatches)).toBeVisible()
  fireEvent.change(fields[1], { target: { value: 'country' } })
  expect(save).toBeEnabled(); expect(publish).toBeEnabled()
  fireEvent.click(save)
  await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body.definition.triggers[0].filter).toEqual({ status: 'ready', country: 'west' }))
})


test.each((['en', 'es'] as const).flatMap(locale => ['json', 'duplicate'].map(kind => ({ locale, kind }))))('Revert clears unfinished $kind matches in $locale', async ({ locale, kind }) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const definition = { ...flowRecord.definition!, triggers: [{ kind: 'platform-event', topic: 'orders', filter: { status: 'paid', region: 'west' } }] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition }, 'GET /v1/events/workspaces/synthetic-workspace/topics': { items: [{ topicName: 'orders' }] } })
  open(); await ready()
  if (kind === 'json') fireEvent.change(screen.getAllByRole('textbox', { name: copy.starts.value })[0], { target: { value: '{' } })
  else fireEvent.change(screen.getAllByRole('textbox', { name: copy.starts.field })[1], { target: { value: 'status' } })
  expect(screen.getByTestId('save-draft-button')).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: copy.revert }))
  await waitFor(() => expect(screen.getByTestId('save-draft-button')).toBeEnabled())
  expect(screen.getByTestId('publish-button')).toBeEnabled()
  expect(screen.getAllByRole('textbox', { name: copy.starts.field }).map(input => (input as HTMLInputElement).value)).toEqual(['status', 'region'])
  expect(screen.getAllByRole('textbox', { name: copy.starts.value }).map(input => (input as HTMLInputElement).value)).toEqual(['"paid"', '"west"'])
})

test.each((['en', 'es'] as const).flatMap(locale => ['json', 'duplicate'].flatMap(kind => ['correct', 'remove'].map(action => ({ locale, kind, action })))))(
  'YAML $action clears an unfinished $kind match in $locale', async ({ locale, kind, action }) => {
    await i18n.changeLanguage(locale)
    const copy = locale === 'en' ? en : es
    const definition = { ...flowRecord.definition!, triggers: [{ kind: 'platform-event', topic: 'orders', filter: { status: 'paid', region: 'west' } }] }
    setup({ [`GET ${flowPath}`]: { ...flowRecord, definition }, 'GET /v1/events/workspaces/synthetic-workspace/topics': { items: [{ topicName: 'orders' }] } })
    open(); await ready()
    fireEvent.click(screen.getByRole('tab', { name: copy['side-by-side'] }))
    const editor = await screen.findByRole('textbox', { name: copy.yamlLabel })
    if (kind === 'json') fireEvent.change(screen.getAllByRole('textbox', { name: copy.starts.value })[0], { target: { value: '{' } })
    else fireEvent.change(screen.getAllByRole('textbox', { name: copy.starts.field }).find(input => (input as HTMLInputElement).value === 'region')!, { target: { value: 'status' } })
    expect(screen.getByTestId('save-draft-button')).toBeDisabled()
    expect(screen.getByTestId('publish-button')).toBeDisabled()
    const corrected = { ...definition, triggers: action === 'remove' ? [] : [{ ...definition.triggers[0], filter: { status: 'fromyaml', region: 'east' } }] }
    fireEvent.change(editor, { target: { value: serializeFlowToYaml(corrected) } })
    expect(screen.getByTestId('save-draft-button')).toBeEnabled()
    expect(screen.getByTestId('publish-button')).toBeEnabled()
    expect(screen.queryByText(copy.starts.invalidMatches)).toBeNull()
    if (action === 'correct') expect(screen.getAllByRole('textbox', { name: copy.starts.value }).map(input => (input as HTMLInputElement).value)).toContain('"fromyaml"')
    else expect(screen.queryByRole('textbox', { name: copy.starts.value })).toBeNull()
    fireEvent.click(screen.getByTestId('save-draft-button'))
    await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body.definition.triggers).toEqual(corrected.triggers))
  }
)

test.each(['en', 'es'] as const)('Panel topic edits retain the YAML filter after an old match draft in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const definition = { ...flowRecord.definition!, triggers: [{ kind: 'platform-event', topic: 'orders', filter: { status: 'paid' } }] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition }, 'GET /v1/events/workspaces/synthetic-workspace/topics': { items: [{ topicName: 'orders' }, { topicName: 'other' }] } })
  open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: copy['side-by-side'] }))
  const editor = await screen.findByRole('textbox', { name: copy.yamlLabel })
  fireEvent.change(screen.getByRole('textbox', { name: copy.starts.value }), { target: { value: '"old"' } })
  // Leave an unfinished row as well as a previously applied match.
  fireEvent.click(screen.getByRole('button', { name: copy.starts.addMatch }))
  fireEvent.change(screen.getAllByRole('textbox', { name: copy.starts.value })[1], { target: { value: '{' } })
  fireEvent.change(editor, { target: { value: serializeFlowToYaml({ ...definition, triggers: [{ ...definition.triggers[0], filter: { status: 'fromyaml' } }] }) } })
  expect(screen.getByRole('textbox', { name: copy.starts.value })).toHaveValue('"fromyaml"')
  fireEvent.click(screen.getByRole('combobox', { name: copy.starts.topic }))
  const option = await screen.findByRole('option', { name: 'other' })
  fireEvent.pointerDown(option); fireEvent.click(option)
  expect(screen.getByRole('textbox', { name: copy.starts.value })).toHaveValue('"fromyaml"')
  expect(parseYamlToFlow((editor as HTMLTextAreaElement).value).triggers?.[0]).toMatchObject({ topic: 'other', filter: { status: 'fromyaml' } })
  fireEvent.click(screen.getByRole('button', { name: copy.starts.addMatch }))
  expect(screen.getAllByRole('textbox', { name: copy.starts.value }).map(input => (input as HTMLInputElement).value)).toContain('"fromyaml"')
  expect(parseYamlToFlow((editor as HTMLTextAreaElement).value).triggers?.[0].filter).toEqual({ status: 'fromyaml', field: '' })
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body.definition.triggers[0].filter).toEqual({ status: 'fromyaml', field: '' }))
})


test.each(['en', 'es'].flatMap(locale => ['canvas', 'side-by-side'].map(mode => ({ locale, mode }))))('Event match typing preserves decimals and JSON spacing in $locale $mode', async ({ locale, mode }) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const definition = { ...flowRecord.definition!, triggers: [{ kind: 'platform-event', topic: 'orders', filter: { status: 1 } }] }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition }, 'GET /v1/events/workspaces/synthetic-workspace/topics': { items: [{ topicName: 'orders' }] } })
  open(); await ready()
  fireEvent.click(screen.getByRole('tab', { name: mode === 'canvas' ? copy.canvas : copy['side-by-side'] }))
  const input = () => screen.getByRole('textbox', { name: copy.starts.value }) as HTMLInputElement
  for (const character of '.05') {
    const text = input().value + character
    fireEvent.change(input(), { target: { value: text } })
    expect(input()).toHaveValue(text)
  }
  if (mode === 'canvas') fireEvent.click(screen.getByRole('tab', { name: copy['side-by-side'] }))
  const editor = await screen.findByRole('textbox', { name: copy.yamlLabel })
  expect(parseYamlToFlow((editor as HTMLTextAreaElement).value).triggers?.[0].filter).toEqual({ status: 1.05 })
  if (mode === 'canvas') fireEvent.click(screen.getByRole('tab', { name: copy.canvas }))
  fireEvent.change(input(), { target: { value: '{' } })
  for (const character of ' "code": 1 }') {
    const text = input().value + character
    fireEvent.change(input(), { target: { value: text } })
    expect(input()).toHaveValue(text)
  }
  if (mode === 'canvas') fireEvent.click(screen.getByRole('tab', { name: copy['side-by-side'] }))
  expect(parseYamlToFlow((await screen.findByRole('textbox', { name: copy.yamlLabel }) as HTMLTextAreaElement).value).triggers?.[0].filter).toEqual({ status: { code: 1 } })
  fireEvent.change(input(), { target: { value: '1.05' } })
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await waitFor(() => expect(calls().find(call => call.method === 'PATCH')?.body.definition.triggers[0].filter).toEqual({ status: 1.05 }))
})

test('viewer permissions hide Run now and start settings in the designer', async () => {
  context.canRun = false; setup(); open(); await ready()
  expect(screen.queryByTestId('flow-run-now-button')).toBeNull()
  expect(screen.queryByRole('textbox', { name: /Cron|Schedule|Programación/ })).toBeNull()
})

test.each(['en', 'es'] as const)('preserves error exits through panel edits, naming, YAML import/export and serialized versions in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const definition = structuredClone(flowRecord.definition!)
  definition.nodes.find(node => node.id === 'task')!.onError = { next: 'subflow' }
  const errorCode = '${has(nodes.task.error) ? nodes.task.error.code : "SUCCESS"}'
  definition.nodes.find(node => node.type === 'sub-flow')!.input = { errorCode }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition } })
  open(); await ready()
  fireEvent.click(screen.getByRole('button', { name: `${copy.nodeTypes.task}: synthetic-task` }))
  expect(screen.getByRole('combobox', { name: copy.ifStepFails })).toHaveValue('subflow')
  fireEvent.change(screen.getByLabelText(copy.name), { target: { value: 'Payment' } })
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('saved-indicator')
  const saved = calls().find(({ method }) => method === 'PATCH')?.body.definition
  expect(saved.nodes.find((node: { id: string }) => node.id === 'task')).toMatchObject({ name: 'Payment', onError: { next: 'subflow' } })
  fireEvent.click(screen.getByRole('tab', { name: copy.yaml }))
  const editor = await screen.findByRole('textbox', { name: copy.yamlLabel })
  const exported = parseYamlToFlow((editor as HTMLTextAreaElement).value)
  expect(exported.nodes).toEqual(saved.nodes)
  // Import a copied document with a changed display name; edge identity stays tied to IDs.
  const imported = structuredClone(exported)
  imported.nodes.find(node => node.id === 'subflow')!.name = 'Notify a person'
  fireEvent.change(editor, { target: { value: serializeFlowToYaml(imported) } })
  fireEvent.click(screen.getByRole('tab', { name: copy.canvas }))
  fireEvent.click(screen.getByRole('button', { name: `${copy.nodeTypes.task}: Payment` }))
  expect(screen.getByRole('combobox', { name: copy.ifStepFails })).toHaveValue('subflow')
  expect(canvas.nodes.find(node => node.id === 'subflow')?.data.dsl).toMatchObject({ name: 'Notify a person', input: { errorCode } })
  // Comparing independently serialized versions must expose the new exit without mutating either.
  const before = serializeFlowToYaml(flowRecord.definition!)
  const after = serializeFlowToYaml(imported)
  expect(before).not.toContain('onError:')
  expect(after).toContain('onError:')
  expect(parseYamlToFlow(after).nodes.find(node => node.id === 'task')?.onError).toEqual({ next: 'subflow' })
})

test.each(['en', 'es'] as const)('undo and redo restore an error exit independently of next in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  setup(); open(); await ready()
  const selectTask = () => fireEvent.click(screen.getByRole('button', { name: `${copy.nodeTypes.task}: synthetic-task` }))
  selectTask()
  fireEvent.change(screen.getByRole('combobox', { name: copy.ifStepFails }), { target: { value: 'subflow' } })
  expect(screen.getByRole('combobox', { name: copy.ifStepFails })).toHaveValue('subflow')
  fireEvent.click(screen.getByRole('button', { name: copy.undo }))
  selectTask()
  expect(screen.getByRole('combobox', { name: copy.ifStepFails })).toHaveValue('')
  fireEvent.click(screen.getByRole('button', { name: copy.redo }))
  selectTask()
  expect(screen.getByRole('combobox', { name: copy.ifStepFails })).toHaveValue('subflow')
  fireEvent.change(screen.getByRole('combobox', { name: copy.ifStepFails }), { target: { value: '' } })
  const exit = screen.getByRole('combobox', { name: copy.ifStepFails })
  exit.focus()
  fireEvent.keyDown(exit, { key: 'z', ctrlKey: true })
  expect(exit).toHaveFocus()
  expect(screen.getByRole('combobox', { name: copy.ifStepFails })).toHaveValue('subflow')
  fireEvent.click(screen.getByTestId('save-draft-button'))
  await screen.findByTestId('saved-indicator')
  expect(calls().find(({ method }) => method === 'PATCH')?.body.definition.nodes.find((node: { id: string }) => node.id === 'task')).toMatchObject({ next: 'wait', onError: { next: 'subflow' } })
})

test('one undo restores a completed drag and the next removes the error exit', async () => {
  await i18n.changeLanguage('en'); setup(); open(); await ready()
  fireEvent.click(screen.getByRole('button', { name: `${en.nodeTypes.task}: synthetic-task` }))
  fireEvent.change(screen.getByRole('combobox', { name: en.ifStepFails }), { target: { value: 'subflow' } })
  const original = { ...canvas.nodes.find(node => node.id === 'wait')!.position }
  for (let index = 1; index <= 120; index++) {
    act(() => canvas.changeNodes([{ id: 'wait', type: 'position', position: { x: index, y: index }, dragging: true }]))
  }
  act(() => canvas.changeNodes([{ id: 'wait', type: 'position', position: { x: 120, y: 120 }, dragging: false }]))
  fireEvent.click(screen.getByRole('button', { name: en.undo }))
  expect(canvas.nodes.find(node => node.id === 'wait')!.position).toEqual(original)
  expect(screen.getByRole('combobox', { name: en.ifStepFails })).toHaveValue('subflow')
  fireEvent.click(screen.getByRole('button', { name: en.undo }))
  expect(screen.getByRole('combobox', { name: en.ifStepFails })).toHaveValue('')
})

test('consecutive typing in one field uses one document undo entry', async () => {
  await i18n.changeLanguage('en'); setup(); open(); await ready()
  fireEvent.click(screen.getByRole('button', { name: `${en.nodeTypes.task}: synthetic-task` }))
  fireEvent.change(screen.getByRole('combobox', { name: en.ifStepFails }), { target: { value: 'subflow' } })
  const name = screen.getByLabelText(en.name)
  const original = (name as HTMLInputElement).value
  name.focus()
  for (const value of ['P', 'Pa', 'Pay', 'Payment']) fireEvent.change(name, { target: { value } })
  fireEvent.blur(name)
  fireEvent.click(screen.getByRole('button', { name: en.undo }))
  expect(screen.getByLabelText(en.name)).toHaveValue(original)
  expect(screen.getByRole('combobox', { name: en.ifStepFails })).toHaveValue('subflow')
  fireEvent.click(screen.getByRole('button', { name: en.undo }))
  expect(screen.getByRole('combobox', { name: en.ifStepFails })).toHaveValue('')
})

test('expression help excludes the selected step and keeps other error exits', async () => {
  await i18n.changeLanguage('es')
  const definition = structuredClone(flowRecord.definition!)
  definition.nodes.find(node => node.id === 'task')!.onError = { next: 'subflow' }
  definition.nodes.find(node => node.id === 'subflow')!.onError = { next: 'wait' }
  setup({ [`GET ${flowPath}`]: { ...flowRecord, definition } })
  open(); await ready()
  fireEvent.click(screen.getByRole('button', { name: `${es.nodeTypes.task}: synthetic-task` }))
  const options = [...document.querySelectorAll('datalist option')].map(option => option.getAttribute('value'))
  expect(options).not.toContain('${nodes.task.error.code}')
  expect(options).toContain('${nodes.subflow.error.code}')
})
