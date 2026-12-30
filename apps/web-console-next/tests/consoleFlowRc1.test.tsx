import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import { Inspector } from '../src/pages/consoleFlowRun/Inspector'
import { FlowSettings } from '../src/pages/consoleFlowDesigner/panels/FlowSettings'
import { NodePropertyPanel, SubFlowPanel } from '../src/pages/consoleFlowDesigner/panels/NodePropertyPanel'
import { ExpressionField } from '../src/pages/consoleFlowDesigner/panels/ExpressionField'
import { MapPanel } from '../src/pages/consoleFlowDesigner/panels/MapPanel'
import { definitionToEdges, definitionToNodes, nodesToDefinition } from '../src/pages/consoleFlowDesigner/flowGraphModel'
import { parseYamlToFlow, serializeFlowToYaml } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
// @ts-expect-error The runtime catalog has no adjacent TypeScript declaration.
import { buildTaskTypeCatalog } from '../../../apps/control-plane-executor/src/runtime/flow-task-types.mjs'
import type { FlowDefinition, TaskNode, TaskTypeDescriptor } from '../src/pages/consoleFlowDesigner/flows'
import designerEn from '../src/locales/en/pages.console-flow-designer-page.json'
import designerEs from '../src/locales/es/pages.console-flow-designer-page.json'
import runEn from '../src/locales/en/pages.console-flow-run-page.json'
import runEs from '../src/locales/es/pages.console-flow-run-page.json'

for (const [locale, designer, run] of [['en', designerEn, runEn], ['es', designerEs, runEs]] as const) {
  i18n.addResourceBundle(locale, 'pages.console-flow-designer-page', designer, true, true)
  i18n.addResourceBundle(locale, 'pages.console-flow-run-page', run, true, true)
}
afterEach(cleanup)
const definition: FlowDefinition = {
  apiVersion: 'v1.1', name: 'RC 1', timeout: 'PT1H',
  onFailure: { id: 'handler', type: 'task', taskType: 'http.request', input: { url: '${error.message}' } },
  nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' },
    body: { id: 'child', type: 'sub-flow', flowId: 'published-child', input: { item: '${item}', index: '${index}' } } }],
}

test('canvas and YAML preserve all native RC 1 controls', () => {
  const parsed = parseYamlToFlow(serializeFlowToYaml(definition))
  const projected = nodesToDefinition(parsed, definitionToNodes(parsed), definitionToEdges(parsed))
  const { canvasMetadata: _positions, ...actual } = projected
  expect(actual).toEqual(definition)
})

for (const locale of ['en', 'es'] as const) {
  test(`loop details use terminal output and keep the bounded item list folded in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const copy = locale === 'en' ? runEn : runEs
    render(<MemoryRouter><Inspector nodeId="loop" detail={{ nodeId: 'loop', status: 'completed', loop: { done: 11, failed: 1, total: 12, items: [{ index: 0, status: 'completed', result: 42, error: null }, { index: 1, status: 'failed', result: null, error: { code: 'FAILED' } }] } }} liveStatus={null} onClose={vi.fn()} /></MemoryRouter>)
    expect(screen.getByTestId('run-loop-progress')).toHaveTextContent(locale === 'en' ? '11 of 12 done, 1 failed' : '11 de 12 completados, 1 fallido')
    expect(screen.getByText(copy.loopItems).closest('details')).not.toHaveAttribute('open')
    expect(screen.getByTestId('run-loop-progress')).toHaveTextContent('FAILED')
  })
  test(`running loop never displays a configured limit as a total in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const { rerender } = render(<MemoryRouter><Inspector nodeId="loop" detail={{ nodeId: 'loop', loop: { done: 7, failed: 1, items: [] } }} liveStatus={null} onClose={vi.fn()} /></MemoryRouter>)
    expect(screen.getByTestId('run-loop-progress')).toHaveTextContent(locale === 'en' ? '7 done, 1 failed so far' : '7 completados, 1 fallido hasta ahora')
    expect(screen.getByTestId('run-loop-progress')).not.toHaveTextContent('200')
    rerender(<MemoryRouter><Inspector nodeId="loop" detail={{ nodeId: 'loop', loop: { done: 0, failed: 0, items: [] } }} liveStatus={null} onClose={vi.fn()} /></MemoryRouter>)
    expect(screen.getByTestId('run-loop-progress')).toHaveTextContent(locale === 'en' ? runEn.loopStarted : runEs.loopStarted)
  })
  test(`designer shows flow settings and loop engine limits in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const copy = locale === 'en' ? designerEn : designerEs
    const onChange = vi.fn()
    const { unmount } = render(<FlowSettings definition={definition} taskTypes={[]} onChange={onChange} />)
    expect(screen.getByText(copy.runTimeoutHint)).toBeVisible()
    expect(screen.getByText(copy.failureExpressions)).toBeVisible()
    fireEvent.change(screen.getByDisplayValue('PT1H'), { target: { value: 'PT2H' } })
    expect(onChange).toHaveBeenLastCalledWith({ ...definition, timeout: 'PT2H' })
    unmount()
    const node = definition.nodes[0]
    if (node.type !== 'map') throw new Error('Expected map')
    render(<MapPanel node={node} taskTypes={[]} onChange={onChange} />)
    expect(screen.getByText(copy.maxItemsHint)).toBeVisible()
    expect(screen.getByText(copy.maxConcurrencyHint)).toBeVisible()
    expect(screen.getByText(copy.loopExpressions)).toBeVisible()
    expect(screen.queryByTestId('expression-field-error')).not.toBeInTheDocument()
    const item = screen.getByDisplayValue('${item}')
    const suggestions = document.getElementById(item.getAttribute('list')!)!
    expect([...suggestions.querySelectorAll('option')].map(option => option.value)).toEqual(['${item}', '${index}'])
  })
}

test.each(['en', 'es'] as const)('sub-flow detail offers the child run link in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? runEn : runEs
  render(<MemoryRouter><Inspector nodeId="child" detail={{ nodeId: 'child', childRun: { flowId: 'child-flow', executionId: 'child-run' } }} liveStatus={null} onClose={vi.fn()} /></MemoryRouter>)
  expect(screen.getByRole('link', { name: copy.childRun })).toHaveAttribute('href', '/console/flows/child-flow/runs/child-run')
})

test.each(['en', 'es'] as const)('sub-flow structured inputs remain read-only while strings can be edited in %s', async locale => {
  await i18n.changeLanguage(locale)
  const node = { id: 'child', type: 'sub-flow' as const, flowId: 'published-child', input: {
    count: 5, enabled: true, options: { a: 1 }, items: [1, 2], empty: null, text: 'hello',
  } }
  const onChange = vi.fn()
  render(<SubFlowPanel node={node} onChange={onChange} />)
  for (const value of ['5', 'true', '{"a":1}', '[1,2]', 'null']) {
    expect(screen.getByDisplayValue(value)).toHaveAttribute('readonly')
  }
  expect(onChange).not.toHaveBeenCalled()
  expect(screen.getByDisplayValue('hello')).not.toHaveAttribute('readonly')
  fireEvent.change(screen.getByDisplayValue('hello'), { target: { value: 'updated' } })
  expect(onChange).toHaveBeenLastCalledWith({ ...node, input: { ...node.input, text: 'updated' } })
})

test.each(['en', 'es'] as const)('template fields accept literals and validate template syntax in %s', async locale => {
  await i18n.changeLanguage(locale)
  const node = definition.nodes[0]
  if (node.type !== 'map' || node.body.type !== 'sub-flow') throw new Error('Expected sub-flow loop')
  const { rerender } = render(<MapPanel node={node} taskTypes={[]} onChange={vi.fn()} />)
  expect(screen.queryByTestId('expression-field-error')).not.toBeInTheDocument()
  for (const value of templateValues) {
    rerender(<MapPanel node={{ ...node, collection: value }} taskTypes={[]} onChange={vi.fn()} />)
    expect(screen.queryByTestId('expression-field-error')).not.toBeInTheDocument()
    rerender(<SubFlowPanel node={{ ...node.body, input: { value } }} onChange={vi.fn()} />)
    expect(screen.queryByTestId('expression-field-error')).not.toBeInTheDocument()
  }
  for (const value of ['${input.', '${input.}']) {
    rerender(<SubFlowPanel node={{ ...node.body, input: { value } }} onChange={vi.fn()} />)
    expect(screen.getByTestId('expression-field-error')).toHaveTextContent('FLW-E005')
    rerender(<MapPanel node={{ ...node, collection: value }} taskTypes={[]} onChange={vi.fn()} />)
    expect(screen.getByTestId('expression-field-error')).toHaveTextContent('FLW-E005')
  }
})

test.each(['en', 'es'] as const)('branch fields keep bare CEL validation in %s', async locale => {
  await i18n.changeLanguage(locale)
  const { rerender } = render(<ExpressionField label="Condition" value="input.enabled == true" onChange={vi.fn()} />)
  expect(screen.queryByTestId('expression-field-error')).not.toBeInTheDocument()
  rerender(<ExpressionField label="Condition" value="${input.enabled}" onChange={vi.fn()} />)
  expect(screen.getByTestId('expression-field-error')).toHaveTextContent('FLW-E005')
})

const taskTypes: TaskTypeDescriptor[] = buildTaskTypeCatalog()
const templateValues = ['${input.a}', '${nodes.x.output.y}', '${item}', '${index}', '${error}', '${error.message}', 'https://example.com/${item}', 'https://example.com', 'plain text']

for (const locale of ['en', 'es'] as const) {
  for (const [taskType, fields] of [['http.request', ['url', 'body']], ['storage.get', ['objectKey']], ['llm.complete', ['prompt']]] as const) {
    for (const placement of ['ordinary', 'loop', 'failure'] as const) {
      test(`${taskType} template fields validate in the ${placement} task in ${locale}`, async () => {
        await i18n.changeLanguage(locale)
        const descriptor = taskTypes.find(task => task.id === taskType)!
        const task: TaskNode = { id: 'task', type: 'task', taskType, input: {} }
        const panel = (field: string, value: string) => {
          const next = { ...task, input: { [field]: value } }
          if (placement === 'failure') return <FlowSettings definition={{ ...definition, onFailure: next }} taskTypes={taskTypes} onChange={vi.fn()} />
          if (placement === 'loop') {
            const loop = definition.nodes[0]
            if (loop.type !== 'map') throw new Error('Expected map')
            return <MapPanel node={{ ...loop, body: next }} taskTypes={taskTypes} onChange={vi.fn()} />
          }
          return <NodePropertyPanel node={definitionToNodes({ ...definition, nodes: [next] })[0]} taskTypes={taskTypes} stepIds={['task']} onChangeDsl={vi.fn()} />
        }
        const { rerender } = render(panel(fields[0], ''))
        for (const field of fields) {
          expect(descriptor.inputSchema.properties?.[field]['x-falcone-expression']).toBe(true)
          for (const value of templateValues) {
            rerender(panel(field, value))
            expect(screen.getByDisplayValue(value)).toHaveAttribute('aria-invalid', 'false')
            expect(screen.queryByTestId('expression-field-error')).not.toBeInTheDocument()
          }
          if (placement !== 'ordinary') {
            const input = screen.getByDisplayValue('plain text')
            const suggestions = document.getElementById(input.getAttribute('list')!)!
            expect([...suggestions.querySelectorAll('option')].map(option => option.value)).toEqual(placement === 'loop' ? ['${item}', '${index}'] : ['${error}'])
          }
          for (const value of ['${input.', '${input.}']) {
            rerender(panel(field, value))
            expect(screen.getByTestId('expression-field-error')).toHaveTextContent('FLW-E005')
          }
        }
      })
    }
  }
  test(`branch panel accepts bare CEL in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const nodes = definitionToNodes({ ...definition, nodes: [{ id: 'branch', type: 'branch', arms: [{ when: 'input.a > 2', next: 'end' }] }] })
    render(<NodePropertyPanel node={nodes[0]} taskTypes={taskTypes} stepIds={['branch']} onChangeDsl={vi.fn()} />)
    expect(screen.getByDisplayValue('input.a > 2')).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByTestId('expression-field-error')).not.toBeInTheDocument()
  })
}

test.each(['en', 'es'] as const)('loop item status labels cover normalized engine states in %s', async locale => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? runEn : runEs
  const statuses = ['scheduled', 'scheduled', 'started', 'started', 'completed', 'failed', 'skipped', 'skipped', 'retrying']
  render(<MemoryRouter><Inspector nodeId="loop" detail={{ nodeId: 'loop', loop: { done: 1, failed: 1, items: statuses.map((status, index) => ({ index, status, result: null, error: null })) } }} liveStatus={null} onClose={vi.fn()} /></MemoryRouter>)
  for (const status of statuses) expect(screen.getByTestId('run-loop-progress')).toHaveTextContent(copy.nodeStatus[status as keyof typeof copy.nodeStatus])
  expect(screen.getByTestId('run-loop-progress')).not.toHaveTextContent('nodeStatus.')
})
