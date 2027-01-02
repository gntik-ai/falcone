import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import { NodePropertyPanel } from '../src/pages/consoleFlowDesigner/panels/NodePropertyPanel'
import { Inspector } from '../src/pages/consoleFlowRun/Inspector'
import { mergeStatuses, staticStatusesFromDetail } from '../src/pages/consoleFlowRun/status'
import { definitionToEdges, definitionToNodes, nodesToDefinition } from '../src/pages/consoleFlowDesigner/flowGraphModel'
import { evaluateConnection } from '../src/pages/consoleFlowDesigner/connectionRules'
import { parseYamlToFlow, serializeFlowToYaml } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
import type { FlowDefinition } from '../src/pages/consoleFlowDesigner/flows'
import en from '../src/locales/en/pages.console-flow-designer-page.json'
import es from '../src/locales/es/pages.console-flow-designer-page.json'
import runEn from '../src/locales/en/pages.console-flow-run-page.json'
import runEs from '../src/locales/es/pages.console-flow-run-page.json'

for (const [locale, designer, run] of [['en', en, runEn], ['es', es, runEs]] as const) {
  i18n.addResourceBundle(locale, 'pages.console-flow-designer-page', designer, true, true)
  i18n.addResourceBundle(locale, 'pages.console-flow-run-page', run, true, true)
}
afterEach(cleanup)
const definition: FlowDefinition = { apiVersion: 'v1.0', name: 'Catch failure', nodes: [
  { id: 'pay', type: 'task', taskType: 'functions.invoke', next: 'notify', onError: { next: 'notify' } },
  { id: 'notify', type: 'task', taskType: 'email.send' },
] }
test('error exits round trip through canvas and YAML, independently of next, and deleting the target removes both', () => {
  const parsed = parseYamlToFlow(serializeFlowToYaml(definition))
  const nodes = definitionToNodes(parsed), edges = definitionToEdges(parsed)
  expect(edges.map(edge => edge.data?.kind)).toEqual(['onError', 'next'])
  expect(edges[0].style?.strokeDasharray).toBe('6 4')
  expect(nodesToDefinition(parsed, nodes, edges).nodes).toEqual(definition.nodes)
  expect(nodesToDefinition(parsed, nodes, edges.filter(edge => edge.data?.kind !== 'onError')).nodes[0]).not.toHaveProperty('onError')
  expect(nodesToDefinition(parsed, nodes.filter(node => node.id !== 'notify'), []).nodes[0]).not.toHaveProperty('next')
  expect(nodesToDefinition(parsed, nodes.filter(node => node.id !== 'notify'), []).nodes[0]).not.toHaveProperty('onError')
})
test('normal and error exits may share a target but each exit is singular and participates in cycle checks', () => {
  const nodes = definitionToNodes(definition), edges = definitionToEdges(definition)
  expect(evaluateConnection({ source: 'pay', target: 'notify', sourceHandle: 'onError' }, nodes, edges.filter(edge => edge.data?.kind === 'next')).ok).toBe(true)
  expect(evaluateConnection({ source: 'pay', target: 'notify', sourceHandle: 'onError' }, nodes, edges).ok).toBe(false)
  expect(evaluateConnection({ source: 'notify', target: 'pay', sourceHandle: 'onError' }, nodes, edges).code).toBe('FLW-E002')
})
for (const [locale, copy, run] of [['en', en, runEn], ['es', es, runEs]] as const) {
  test(`side panel sets and removes the error exit with a labelled native keyboard control in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const onChange = vi.fn()
    const node = definitionToNodes(definition)[0]
    const props = { node, taskTypes: [], stepIds: ['pay', 'notify'], errorStepIds: ['pay'], onChangeDsl: onChange }
    const view = render(<NodePropertyPanel {...props} />)
    const select = screen.getByRole('combobox', { name: copy.ifStepFails })
    expect(select).toHaveAccessibleDescription(copy.errorExitHelp)
    fireEvent.change(select, { target: { value: '' } })
    expect(onChange.mock.calls.at(-1)?.[1]).not.toHaveProperty('onError')
    view.rerender(<NodePropertyPanel {...props} node={{ ...node, data: { ...node.data, dsl: onChange.mock.calls.at(-1)?.[1] } }} />)
    fireEvent.change(screen.getByRole('combobox', { name: copy.ifStepFails }), { target: { value: 'notify' } })
    expect(onChange.mock.calls.at(-1)?.[1].onError).toEqual({ next: 'notify' })
  })
  test(`run inspector names a handled failure and its path in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    render(<MemoryRouter><Inspector nodeId="pay" detail={{ nodeId: 'pay', status: 'failed', handledNext: 'notify', error: { code: 'TASK_TIMEOUT', message: 'TASK_TIMEOUT' } }} liveStatus={null} onClose={vi.fn()} /></MemoryRouter>)
    expect(screen.getByText(run.failedHandled)).toBeVisible()
    expect(screen.getByTestId('handled-error-path')).toHaveTextContent('notify')
  })
}

test('expression help offers only the error codes of steps with error exits and uses raw CEL for branches', async () => {
  await i18n.changeLanguage('en')
  const branch: FlowDefinition = { ...definition, nodes: [{ id: 'check', type: 'branch', arms: [{ when: 'true', next: 'notify' }], default: 'notify' }] }
  const props = { node: definitionToNodes(branch)[0], taskTypes: [], stepIds: ['pay', 'notify', 'check'], onChangeDsl: vi.fn() }
  const view = render(<NodePropertyPanel {...props} errorStepIds={['pay']} />)
  const options = [...document.querySelectorAll('datalist option')].map(option => option.getAttribute('value'))
  expect(options).toContain('nodes.pay.error.code')
  expect(options).not.toContain('nodes.notify.error.code')
  expect(options).not.toContain('nodes.pay.error.message')
  view.rerender(<NodePropertyPanel {...props} errorStepIds={[]} />)
  expect(document.querySelector('datalist')).toBeNull()
})


test('live failed frames retain the persisted handled path while the run is still running', () => {
  const persisted = staticStatusesFromDetail({ executionId: 'run', workflowId: 'run', status: 'Running', nodes: [{ nodeId: 'pay', status: 'failed', handledNext: 'notify' }] })
  const live = new Map([['pay', { nodeId: 'pay', status: 'failed' as const, attemptNumber: 1 }]])
  expect(mergeStatuses(persisted, live).get('pay')?.handledNext).toBe('notify')
  expect(mergeStatuses(persisted, new Map([['pay', { nodeId: 'pay', status: 'started' as const, attemptNumber: 2 }]])).get('pay')?.handledNext).toBeUndefined()
})


test('a newer handled path wins over the persisted path', () => {
  const persisted = staticStatusesFromDetail({ executionId: 'run', workflowId: 'run', status: 'Running', nodes: [{ nodeId: 'pay', status: 'failed', handledNext: 'notify' }] })
  const live = new Map([['pay', { nodeId: 'pay', status: 'failed' as const, attemptNumber: 2, handledNext: 'review' }]])
  expect(mergeStatuses(persisted, live).get('pay')?.handledNext).toBe('review')
})

for (const status of ['started', 'completed', 'failed'] as const) test(`a ${status} retry does not show the previous attempt's error path`, async () => {
  await i18n.changeLanguage('en')
  render(<MemoryRouter><Inspector nodeId="pay" detail={{ nodeId: 'pay', status: 'failed', handledNext: 'notify' }} liveStatus={{ nodeId: 'pay', status, attemptNumber: 2 }} onClose={vi.fn()} /></MemoryRouter>)
  expect(screen.queryByTestId('handled-error-path')).toBeNull()
  expect(screen.queryByText(runEn.failedHandled)).toBeNull()
})

for (const node of [
  { id: 'step', type: 'task', taskType: 'functions.invoke' },
  { id: 'step', type: 'sub-flow', flowId: 'child' },
  { id: 'step', type: 'approval' },
  { id: 'step', type: 'map', collection: '${input.items}', maxItems: 10, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: { id: 'item', type: 'task', taskType: 'functions.invoke' } },
] satisfies FlowDefinition['nodes']) test(`${node.type} keeps its error exit across graph edits without changing its normal exit`, () => {
  const flow: FlowDefinition = { ...definition, nodes: [{ ...node, next: 'notify' }, definition.nodes[1]] }
  const before = nodesToDefinition(flow, definitionToNodes(flow), definitionToEdges(flow))
  expect(before.nodes[0]).not.toHaveProperty('onError')
  const changed: FlowDefinition = { ...flow, nodes: [{ ...flow.nodes[0], onError: { next: 'notify' } }, flow.nodes[1]] }
  const after = nodesToDefinition(changed, definitionToNodes(changed), definitionToEdges(changed))
  expect(after.nodes[0]).toMatchObject({ next: 'notify', onError: { next: 'notify' } })
  const removed = nodesToDefinition(changed, definitionToNodes(changed), definitionToEdges(changed).filter(edge => edge.data?.kind !== 'onError'))
  expect(removed.nodes[0]).toEqual(before.nodes[0])
})


test('a retried caught failure retains its path when the terminal engine event has no attempt', async () => {
  // @ts-expect-error The executor runtime is a JavaScript module without declarations.
  const { nativeEventFrame, nativeNodes } = await import('../../control-plane-executor/src/runtime/native-run-observability.mjs')
  const events = [
    { kind: 'task.failed', nodeId: 'pay', sequence: 1, attempt: 1, error: { code: 'TASK_FAILED' } },
    { kind: 'task.retry_scheduled', nodeId: 'pay', sequence: 2, attempt: 2 },
    { kind: 'task.failed', nodeId: 'pay', sequence: 3, attempt: 2, error: { code: 'TASK_FAILED' } },
    { kind: 'node.ended', nodeId: 'pay', sequence: 4, outcome: 'failed', error: { code: 'TASK_FAILED' } },
  ]
  const nodes = nativeNodes([{ nodeId: 'pay', status: 'failed' }], events)
  // Start admission's immutable plan supplies this marker after the terminal event.
  nodes[0].handledNext = 'notify'
  expect(nodes[0].attempts.at(-1).attemptNumber).toBe(2)
  const persisted = staticStatusesFromDetail({ executionId: 'run', workflowId: 'run', status: 'Running', nodes })
  const live = new Map<string, import('../src/pages/consoleFlowRun/status').NodeStatusSnapshot>()
  for (const event of events) {
    const frame = nativeEventFrame(event)
    live.set(frame.nodeId, frame)
  }
  expect(live.get('pay')?.attemptNumber).toBe(1)
  const merged = mergeStatuses(persisted, live)
  expect(merged.get('pay')?.handledNext).toBe('notify')
})

for (const [locale, copy] of [['en', en], ['es', es]] as const) test(`a missing error target stays selected and can be cleared in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  const onChange = vi.fn()
  render(<NodePropertyPanel node={definitionToNodes(definition)[0]} taskTypes={[]} stepIds={['pay']} onChangeDsl={onChange} />)
  const select = screen.getByRole('combobox', { name: copy.ifStepFails })
  expect(select).toHaveValue('notify')
  expect(screen.getByRole('option', { name: copy.missingErrorTarget.replace('{target}', 'notify') })).toBeVisible()
  fireEvent.change(select, { target: { value: '' } })
  expect(onChange.mock.calls.at(-1)?.[1]).not.toHaveProperty('onError')
})
