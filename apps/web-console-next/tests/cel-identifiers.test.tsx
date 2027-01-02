import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import fixture from '../../../packages/contract-fixtures/fixtures/cel-identifiers/v1.json'
import { identifierCases } from '../../../packages/contract-fixtures/fixtures/cel-identifiers/cases.mjs'
// @ts-expect-error The shared ESM validator has no adjacent TypeScript declaration.
import { defaultExpressionEngine, hasValidTemplateTokens } from '../../../packages/internal-contracts/src/flow-definition-validator.mjs'
import { isExpressionParseable, isTemplateParseable, unusableStepName } from '../src/pages/consoleFlowDesigner/semanticValidation'
import { ExpressionField } from '../src/pages/consoleFlowDesigner/panels/ExpressionField'

afterEach(cleanup)
for (const [source, accepted, name] of identifierCases(fixture)) {
  test(`console CEL identifier parity: ${source}`, () => {
    expect(defaultExpressionEngine.parse(source).ok).toBe(accepted)
    expect(hasValidTemplateTokens(source)).toBe(accepted)
    expect(isExpressionParseable(source)).toBe(accepted)
    expect(isTemplateParseable('${' + source + '}')).toBe(accepted)
    if (name) expect(unusableStepName(source, [name])).toBe(accepted ? undefined : name)
    const { rerender } = render(<ExpressionField label="Condition" value={source} onChange={vi.fn()} />)
    expect(screen.getByRole('textbox').getAttribute('aria-invalid')).toBe(String(!accepted))
    rerender(<ExpressionField label="Template" value={'${' + source + '}'} template onChange={vi.fn()} />)
    expect(screen.getByRole('textbox').getAttribute('aria-invalid')).toBe(String(!accepted))
  })
}

test('designer rejects lexer errors in expressions requiring keyword repair', () => {
  for (const word of ['ask', 'format']) {
    const source = `nodes.a.output.x == '${word}'`
    expect(defaultExpressionEngine.parse(source).ok).toBe(false)
    expect(hasValidTemplateTokens(source)).toBe(false)
    expect(isExpressionParseable(source)).toBe(false)
    const { unmount } = render(<ExpressionField label="Condition" value={source} onChange={vi.fn()} />)
    expect(screen.getByRole('textbox').getAttribute('aria-invalid')).toBe('true')
    unmount()
  }
  expect(isExpressionParseable("nodes.a.output.x == 'hello'")).toBe(true)
})
