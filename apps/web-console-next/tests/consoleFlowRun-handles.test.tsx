import { cleanup, render } from '@testing-library/react'
import { ReactFlowProvider, type NodeProps } from '@xyflow/react'
import { afterEach, expect, test } from 'vitest'
import { RunNode } from '../src/pages/consoleFlowRun/RunNode'
import { definitionToEdges } from '../src/pages/consoleFlowRun/flowGraphModel'

afterEach(cleanup)
test('the real run node resolves an implicit normal edge to next when both exits share a target', () => {
  const dsl = { id: 'pay', type: 'task' as const, taskType: 'payment', next: 'notify', onError: { next: 'notify' } }
  const { container } = render(<ReactFlowProvider><RunNode {...{ id: 'pay', data: { dsl, label: 'pay', typeLabel: 'Task', pendingLabel: 'Pending', status: null }, selected: false } as unknown as NodeProps} /></ReactFlowProvider>)
  const handles = [...container.querySelectorAll('.react-flow__handle.source')]
  expect(handles.map(handle => handle.getAttribute('data-handleid'))).toEqual(['next', 'onError'])
  const edges = definitionToEdges({ apiVersion: 'v1.0', name: 'Payment', nodes: [dsl, { id: 'notify', type: 'task', taskType: 'notification' }] })
  const normal = edges.find(edge => edge.data?.kind === 'next')!
  // React Flow resolves an omitted sourceHandle to the first source handle.
  const resolved = normal.sourceHandle ? handles.find(handle => handle.getAttribute('data-handleid') === normal.sourceHandle) : handles[0]
  expect(resolved).toHaveAttribute('data-handleid', 'next')
  expect(handles[1]).toHaveClass('react-flow__handle-right')
  expect(resolved).toHaveClass('react-flow__handle-bottom')
})
