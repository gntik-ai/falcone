// What an expression can read from the values of the approval steps.
// @ts-expect-error The shared ESM validator has no adjacent TypeScript declaration.
import { defaultExpressionEngine } from '../../../../../packages/internal-contracts/src/flow-definition-validator.mjs'
import type { FlowNode } from './flows'

const IDENTIFIER = /^[A-Za-z_]\w*$/

// `.name` where expressions can read it as a name, `["name"]` otherwise (`in`, `total amount`, `approval-1`).
function member(owner: string, name: string): string {
  return IDENTIFIER.test(name) && defaultExpressionEngine.parse(`value.${name}`).ok ? `${owner}.${name}` : `${owner}[${JSON.stringify(name)}]`
}

export function approvalValueExpressions(nodes: FlowNode[], selectedId: string): string[] {
  return nodes.flatMap((node) => node.type === 'approval' && node.id !== selectedId && Array.isArray(node.form)
    ? node.form.filter((field) => typeof field?.name === 'string' && field.name)
      .map((field) => member(`${member('nodes', node.id)}.output.values`, field.name))
    : [])
}
