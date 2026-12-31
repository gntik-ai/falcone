import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import ConsoleFlowDesignerPage from '../src/pages/consoleFlowDesigner'
import { definitionToEdges } from '../src/pages/consoleFlowDesigner/flowGraphModel'
import * as graphModel from '../src/pages/consoleFlowDesigner/flowGraphModel'
import { runFlowSemantics } from '../src/pages/consoleFlowDesigner/semantic-validation-core'
import { parseYamlToFlow } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
import { flowRecord, flowPath, taskTypesPath, taskTypes } from './parity/pages/console-flow-designer-page.manifest'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({ useConsoleContext: () => ({ activeWorkspaceId: 'synthetic-workspace' }) }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => ({ can: () => false }) }))
vi.mock('../src/pages/consoleFlowDesigner/MonacoYamlSurface', () => ({
  default: ({ value, onChange }: { value: string; onChange: (text: string) => void }) =>
    <textarea aria-label="Flow YAML" value={value} onChange={event => onChange(event.target.value)} />,
}))
let requests: ReturnType<typeof strictFetch>
afterEach(() => { requests?.verify(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

test.each(['task', 'subflow', 'parallel', 'approval'].flatMap(id =>
  ['Delete', 'Backspace', 'button', 'side-by-side button'].map(action => ({ id, action }))
))('deletes $id with $action without leaving references in canvas or YAML', async ({ id, action }) => {
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const project = vi.spyOn(graphModel, 'nodesToDefinition')
  login()
  requests = strictFetch({
    [`GET ${flowPath}`]: flowRecord,
    [`GET ${taskTypesPath}`]: { items: taskTypes },
    [`GET ${flowPath}/schedule`]: { paused: false, cron: [], nextActionTimes: [], starts: [] },
    [`GET ${flowPath}/webhooks`]: { items: [] },
  })
  render(<MemoryRouter initialEntries={['/console/flows/f1']}><Routes>
    <Route path="/console/flows/:flowId" element={<ConsoleFlowDesignerPage />} />
  </Routes></MemoryRouter>)
  await screen.findByRole('heading', { name: flowRecord.name })
  await screen.findByTestId('flow-palette-item-synthetic-task')
  if (action === 'side-by-side button') fireEvent.click(screen.getByTestId('view-mode-side-by-side'))
  const node = await waitFor(() => {
    const element = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)
    expect(element).not.toBeNull()
    return element!
  })
  fireEvent.click(node)
  if (action.endsWith('button')) fireEvent.click(await screen.findByRole('button', { name: /Eliminar paso|Delete step/ }))
  else {
    node.focus()
    fireEvent.keyDown(document, { key: action, code: action })
    fireEvent.keyUp(document, { key: action, code: action })
  }
  await waitFor(() => expect(document.querySelector(`.react-flow__node[data-id="${id}"]`)).toBeNull())
  await waitFor(() => {
    const canvasNodes = project.mock.calls.at(-1)![1]
    expect(canvasNodes.some(node => node.id === id)).toBe(false)
    expect(definitionToEdges({ nodes: canvasNodes.map(node => node.data.dsl) }).some(edge => edge.target === id)).toBe(false)
  })
  expect(screen.getByTestId('unsaved-changes-indicator')).toBeInTheDocument()
  expect(document.body).not.toHaveTextContent('FLW-E003')
  fireEvent.click(screen.getByTestId('view-mode-yaml'))
  const yaml = await screen.findByRole('textbox', { name: 'Flow YAML' })
  const text = (yaml as HTMLTextAreaElement).value
  const definition = parseYamlToFlow(text)
  expect(definition.nodes.some(node => node.id === id)).toBe(false)
  expect(definitionToEdges(definition).some(edge => edge.target === id || edge.source === id)).toBe(false)
  expect(runFlowSemantics({ yaml: text, taskTypeCatalog: ['synthetic-task'] }).markers.filter(marker => marker.code === 'FLW-E003')).toEqual([])
  fireEvent.click(screen.getByTestId('view-mode-canvas'))
  expect(document.querySelector(`.react-flow__node[data-id="${id}"]`)).toBeNull()
  expect(document.body).not.toHaveTextContent('FLW-E003')
})
