import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import { Inspector } from '../src/pages/consoleFlowRun/Inspector'
import { FlowSettings } from '../src/pages/consoleFlowDesigner/panels/FlowSettings'
import { MapPanel } from '../src/pages/consoleFlowDesigner/panels/MapPanel'
import { definitionToEdges, definitionToNodes, nodesToDefinition } from '../src/pages/consoleFlowDesigner/flowGraphModel'
import { parseYamlToFlow, serializeFlowToYaml } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
import type { FlowDefinition } from '../src/pages/consoleFlowDesigner/flows'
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
  nodes: [{ id: 'loop', type: 'map', collection: '${inputs.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' },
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
