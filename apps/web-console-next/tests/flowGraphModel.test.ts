import { expect, test } from 'vitest'
import { definitionToEdges, definitionToNodes, nodesToDefinition } from '../src/pages/consoleFlowDesigner/flowGraphModel'
import type { FlowDefinition } from '../src/pages/consoleFlowDesigner/flows'

const definition: FlowDefinition = {
  apiVersion: 'v1.0', name: 'Edge removal', nodes: [
    { id: 'sequence', type: 'sequence', steps: ['removed'], next: 'removed' },
    { id: 'parallel', type: 'parallel', branches: ['removed'], next: 'removed' },
    { id: 'branch', type: 'branch', arms: [{ when: 'true', next: 'removed' }, { when: 'false', next: 'retained' }], default: 'removed' },
    { id: 'removed', type: 'task', taskType: 'synthetic-task' },
    { id: 'retained', type: 'task', taskType: 'synthetic-task' },
  ],
}

test('removing edges clears scalar and collection targets even when no outgoing edge remains', () => {
  const nodes = definitionToNodes(definition).filter(node => node.id !== 'removed')
  const edges = definitionToEdges(definition).filter(edge => edge.target !== 'removed')
  const rebuilt = nodesToDefinition(definition, nodes, edges)
  expect(rebuilt.nodes).toEqual([
    { id: 'sequence', type: 'sequence', steps: [] },
    { id: 'parallel', type: 'parallel', branches: [] },
    { id: 'branch', type: 'branch', arms: [{ when: 'true', next: '' }, { when: 'false', next: 'retained' }] },
    { id: 'retained', type: 'task', taskType: 'synthetic-task' },
  ])
  expect(definitionToEdges(rebuilt)).toEqual(edges)
  expect(definition.nodes[0]).toHaveProperty('next', 'removed')
})
