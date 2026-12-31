import type { ReactNode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import ConsoleFlowDesignerPage from '../src/pages/consoleFlowDesigner'
import { parseYamlToFlow } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
import { flowRecord, flowPath, taskTypesPath, taskTypes } from './parity/pages/console-flow-designer-page.manifest'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({ useConsoleContext: () => ({ activeWorkspaceId: 'synthetic-workspace' }) }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => ({ can: () => false }) }))
vi.mock('../src/pages/consoleFlowDesigner/MonacoYamlSurface', () => ({
  default: ({ value, onChange }: { value: string; onChange: (text: string) => void }) =>
    <textarea aria-label="Flow YAML" value={value} onChange={event => onChange(event.target.value)} />,
}))
// Keep the real graph model and view switching; canvas layout is irrelevant in jsdom.
vi.mock('@xyflow/react', async (original) => ({
  ...await original<typeof import('@xyflow/react')>(),
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: ({ children }: { children: ReactNode }) => <div data-testid="flow-canvas">{children}</div>,
  Background: () => null,
  Controls: () => null,
  useReactFlow: () => ({ screenToFlowPosition: (point: { x: number; y: number }) => point }),
  useStoreApi: () => ({ getState: () => ({}), setState: vi.fn() }),
}))

let requests: ReturnType<typeof strictFetch>
afterEach(() => requests?.verify())

test('switching from canvas to YAML and back without editing leaves the flow without unsaved changes', async () => {
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] })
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
  expect(screen.queryByTestId('unsaved-changes-indicator')).not.toBeInTheDocument()

  fireEvent.click(screen.getByTestId('view-mode-yaml'))
  const yaml = await screen.findByRole('textbox', { name: 'Flow YAML' })
  expect(parseYamlToFlow((yaml as HTMLTextAreaElement).value)).toEqual(flowRecord.definition)
  expect(screen.queryByTestId('unsaved-changes-indicator')).not.toBeInTheDocument()

  fireEvent.click(screen.getByTestId('view-mode-canvas'))
  expect(await screen.findByTestId('flow-canvas')).toBeInTheDocument()
  expect(screen.queryByTestId('unsaved-changes-indicator'), 'Returning to canvas without editing must not report unsaved changes').not.toBeInTheDocument()
})
