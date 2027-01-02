// Approval forms and reminders in the console (#2540).
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-flow-run-page.json'
import en from '../src/locales/en/pages.console-flow-run-page.json'
import designerEs from '../src/locales/es/pages.console-flow-designer-page.json'
import designerEn from '../src/locales/en/pages.console-flow-designer-page.json'
import { Actions } from '../src/pages/consoleFlowRun/Actions'
import { Decisions } from '../src/pages/consoleFlowRun/Decisions'
import { sendApprovalSignal } from '../src/pages/consoleFlowRun/api'
import { ApprovalExtensions } from '../src/pages/consoleFlowDesigner/panels/ApprovalExtensions'
import { approvalValueExpressions } from '../src/pages/consoleFlowDesigner/approvalSuggestions'
import { describeFlowValidationError } from '../src/pages/consoleFlowDesigner/validation-errors'
import { validateFlowSemantics } from '../src/pages/consoleFlowDesigner/semanticValidation'
import { parseYamlToFlow, serializeFlowToYaml } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
import type { ApprovalNode, FlowDefinition } from '../src/pages/consoleFlowDesigner/flows'
import { parseNumber, readValues, type ApprovalField } from '../src/pages/flowApprovalForm/values'

vi.mock('../src/pages/consoleFlowRun/api', async (original) => ({ ...await original<object>(), sendApprovalSignal: vi.fn() }))
vi.mock('../src/pages/consoleFlowRun/notify', () => ({ useNotify: () => vi.fn(), useActionError: () => () => 'Request failed' }))
vi.mock('../src/pages/consoleFlowRun/useUserNames', () => ({ useUserNames: () => new Map() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => ({ can: () => true }) }))

for (const [language, run, designer] of [['es', es, designerEs], ['en', en, designerEn]] as const) {
  i18n.addResourceBundle(language, 'pages.console-flow-run-page', run)
  i18n.addResourceBundle(language, 'pages.console-flow-designer-page', designer)
}
const send = vi.mocked(sendApprovalSignal)
beforeEach(async () => { send.mockReset(); send.mockResolvedValue({ executionId: 'e', signal: 'review', delivered: true }); await i18n.changeLanguage('en') })
afterEach(async () => { await i18n.changeLanguage('en') })

const form: ApprovalField[] = [
  { name: 'amount', label: 'Amount', type: 'number', required: true },
  { name: 'reason', label: 'Reason', type: 'text', required: true, maxLength: 10 },
  { name: 'urgent', label: 'Urgent', type: 'boolean' },
  { name: 'needed', label: 'Needed by', type: 'date' },
  { name: 'in', label: 'Team', type: 'choice', options: ['sales', ''] },
]
const toolbar = (fields?: ApprovalField[]) => <Actions workspaceId="w" flowId="f" executionId="e" status="Running"
  waitingApproval={{ nodeId: 'review', signalName: 'review', form: fields }} onCancelled={vi.fn()} onSignalSent={vi.fn()} onRetried={vi.fn()} />
const field = (label: RegExp) => screen.getByLabelText(label)
async function openApproval() {
  click(screen.getByTestId('run-approve-button'))
  return screen.findByTestId('confirm-action-dialog')
}
const confirm = () => fireEvent.click(screen.getByTestId('confirm-action-confirm'))
const click = (element: Element) => fireEvent.click(element)
const type = (element: Element, value: string) => fireEvent.change(element, { target: { value } })

test('numbers are read in the style of the language and refused in the other', () => {
  expect([parseNumber('1,234.5', 'en'), parseNumber('1.234,5', 'es'), parseNumber('-7', 'es'), parseNumber('1234,5', 'es')]).toEqual([1234.5, 1234.5, -7, 1234.5])
  for (const [text, language] of [['1.234,5', 'en'], ['3.5', 'es'], ['1,23', 'en'], ['ten', 'en'], ['1e3', 'en'], ['', 'en']]) expect(parseNumber(text, language)).toBeNull()
})

test('each type is checked, and empty optional fields are left out', () => {
  expect(readValues(form, { 0: 'x', 1: 'far too long', 2: 'false', 3: '2027-02-30', 4: '7' }, 'en').errors).toEqual({ 0: 'invalid_type', 1: 'too_long', 3: 'invalid_date', 4: 'invalid_choice' })
  expect(readValues(form, {}, 'en').errors).toEqual({ 0: 'required', 1: 'required' })
  expect(readValues(form, { 0: '2', 1: 'ok' }, 'en')).toEqual({ values: { amount: 2, reason: 'ok' }, errors: {} })
  const odd = readValues([{ name: '__proto__', label: 'P', type: 'text' }], { 0: 'v' }, 'en').values
  expect(JSON.stringify(odd)).toBe('{"__proto__":"v"}')
})

test.each([['en', '1,234.5'], ['es', '1.234,5']])('in %s the dialog sends numbers and dates in one fixed form', async (language, typed) => {
  await i18n.changeLanguage(language)
  render(toolbar(form))
  await openApproval()
  type(field(/Amount/), typed)
  type(field(/Reason/), 'laptops')
  type(field(/Urgent/), 'true')
  type(field(/Needed by/), '2027-03-01')
  type(field(/Team/), '0')
  confirm()
  await waitFor(() => expect(send).toHaveBeenCalled())
  expect(send.mock.calls[0][4]).toEqual({ approved: true, nodeId: 'review', values: { amount: 1234.5, reason: 'laptops', urgent: true, needed: '2027-03-01', in: 'sales' } })
})

test('the first wrong field gets the focus, typed values stay, and a server refusal marks its field', async () => {
  render(toolbar(form))
  await openApproval()
  type(field(/Amount/), '5')
  confirm()
  expect(send).not.toHaveBeenCalled()
  await waitFor(() => expect(field(/Reason/)).toHaveFocus())
  expect(field(/Reason/)).toHaveAttribute('aria-invalid', 'true')
  expect(field(/Reason/)).toHaveAccessibleDescription(/This field is required/)
  expect(field(/Amount/)).toHaveValue('5')
  type(field(/Reason/), 'ok')
  send.mockRejectedValueOnce({ status: 422, code: 'APPROVAL_VALUES_INVALID', field: 'amount', reason: 'invalid_type' })
  confirm()
  await waitFor(() => expect(field(/Amount/)).toHaveFocus())
  expect(field(/Amount/)).toHaveAttribute('aria-invalid', 'true')
  expect(screen.getByTestId('confirm-action-dialog')).toBeInTheDocument()
  // Closing and opening again keeps what was typed.
  click(screen.getByTestId('confirm-action-cancel'))
  await openApproval()
  expect(field(/Reason/)).toHaveValue('ok')
})

test('rejecting asks for no values, and a step without a form sends what it always did', async () => {
  const view = render(toolbar(form))
  click(screen.getByTestId('run-reject-button'))
  await screen.findByTestId('confirm-action-dialog')
  expect(screen.queryByTestId('approval-form')).not.toBeInTheDocument()
  confirm()
  await waitFor(() => expect(send).toHaveBeenCalled())
  expect(send.mock.calls[0][4]).toEqual({ approved: false, nodeId: 'review' })
  view.unmount()
  send.mockClear()
  render(toolbar())
  await openApproval()
  expect(screen.queryByTestId('approval-form')).not.toBeInTheDocument()
  confirm()
  await waitFor(() => expect(send).toHaveBeenCalled())
  expect(send.mock.calls[0][4]).toStrictEqual({ approved: true, nodeId: 'review', comment: undefined })
})

test.each([['en', '1,200.5', 'Yes', '2 reminders sent', 'could not be sent'], ['es', '1200,5', 'Sí', '2 recordatorios enviados', 'no se pudo enviar']])(
  'in %s the run page shows the recorded values and the reminder status', async (language, amount, yes, sent, failed) => {
    await i18n.changeLanguage(language)
    render(<Decisions waitingNodeId={null} nodes={[{ nodeId: 'review', reminders: { sent: 2, failed: true, nextAt: '2027-01-03T10:00:00.000Z' },
      decision: { approved: true, decidedBy: 'u', decidedAt: '2027-01-02T10:00:00.000Z', values: { amount: 1200.5, urgent: true }, fields: [{ name: 'amount', label: 'Amount', type: 'number' }] } }]} />)
    const values = screen.getByTestId('run-approval-values')
    expect(within(values).getByText(amount)).toBeInTheDocument()
    expect(within(values).getByText(yes)).toBeInTheDocument()
    expect(within(values).getByText('urgent:')).toBeInTheDocument()
    expect(screen.getByTestId('run-approval-reminders').textContent).toContain(sent)
    expect(screen.getByTestId('run-approval-reminders').textContent).toContain(failed)
  })

const base: FlowDefinition = { apiVersion: 'v1.0', name: 'f', nodes: [{ id: 'approval-1', type: 'approval' }] }
let current: ApprovalNode
function Editor({ initial }: { initial: ApprovalNode }) {
  const [node, setNode] = useState(initial)
  current = node
  return <ApprovalExtensions node={node} onChange={setNode} />
}
const yaml = () => serializeFlowToYaml({ ...base, nodes: [current] })

test('the designer edits the form, previews it, and the YAML says the same', async () => {
  render(<Editor initial={{ id: 'approval-1', type: 'approval' }} />)
  click(screen.getByRole('button', { name: 'Add field' }))
  const editor = within(screen.getByTestId('approval-form-editor-0'))
  type(editor.getByLabelText('Label'), 'Team')
  type(editor.getByLabelText('Type'), 'choice')
  for (const [position, option] of ['sales', 'support'].entries()) {
    click(editor.getByRole('button', { name: 'Add option' }))
    type(editor.getByLabelText(`Option ${position + 1}`), option)
  }
  click(editor.getByLabelText('Required'))
  expect(current.form).toEqual([{ name: 'field1', label: 'Team', type: 'choice', options: ['sales', 'support'], required: true }])
  expect((parseYamlToFlow(yaml()).nodes[0] as ApprovalNode).form).toEqual(current.form)
  const preview = within(screen.getByTestId('approval-form-preview'))
  expect(preview.getAllByRole('option').map((option) => option.textContent)).toEqual(['Choose…', 'sales', 'support'])
  click(screen.getByRole('button', { name: 'Remove field 1' }))
  expect(current).toEqual({ id: 'approval-1', type: 'approval' })
})

test('choice options keep empty and blank-bearing values from YAML through the designer and back', () => {
  const options = ['sales', '', ' support ', 'two\nlines']
  const typed = serializeFlowToYaml({ ...base, nodes: [{ id: 'approval-1', type: 'approval', form: [{ name: 'team', label: 'Team', type: 'choice', options }] }] })
  render(<Editor initial={parseYamlToFlow(typed).nodes[0] as ApprovalNode} />)
  const editor = within(screen.getByTestId('approval-form-editor-0'))
  const saved = () => (parseYamlToFlow(yaml()).nodes[0] as ApprovalNode).form?.[0].options
  expect(saved()).toEqual(options)
  click(editor.getByRole('button', { name: 'Add option' }))
  expect(saved()).toEqual([...options, ''])
  type(editor.getByLabelText('Option 5'), '  hr  ')
  expect(saved()).toEqual([...options, '  hr  '])
  type(editor.getByLabelText('Option 1'), 'sales ')
  expect(saved()).toEqual(['sales ', '', ' support ', 'two\nlines', '  hr  '])
  click(editor.getByRole('button', { name: 'Remove option 1' }))
  expect(saved()).toEqual(['', ' support ', 'two\nlines', '  hr  '])
  expect(editor.getByLabelText('Option 2')).toHaveValue(' support ')
})

test('the designer edits reminders, and validation names step and field in both languages', async () => {
  render(<Editor initial={{ id: 'approval-1', type: 'approval', name: 'Review' }} />)
  click(screen.getByLabelText('Send email while the step waits'))
  type(screen.getByLabelText('Recipients'), 'a@example.org, not-an-address')
  type(screen.getByLabelText(/First reminder after/), 'PT1H')
  expect(current.reminders).toEqual({ to: ['a@example.org', 'not-an-address'], onStart: true, after: 'PT1H' })
  expect((parseYamlToFlow(yaml()).nodes[0] as ApprovalNode).reminders).toEqual(current.reminders)
  const errors = validateFlowSemantics({ ...base, nodes: [current] }, { nativeFlow: true })
  expect(errors).toHaveLength(1)
  expect(describeFlowValidationError(errors[0], 'en')).toBe('Step "Review", reminders.to.1: this is not a plain email address.')
  expect(describeFlowValidationError(errors[0], 'es')).toBe('Paso "Review", reminders.to.1: no es una dirección de correo simple.')
  click(screen.getByLabelText('Send email while the step waits'))
  expect(current.reminders).toBeUndefined()
})

test('later steps are offered the values in a form expressions can read', () => {
  const nodes: FlowDefinition['nodes'] = [{ id: 'approval-1', type: 'approval', form: [form[0], form[4]] }, { id: 'review', type: 'approval', form: [form[0]] }]
  const offered = approvalValueExpressions(nodes, 'other')
  expect(offered).toEqual(['nodes["approval-1"].output.values.amount', 'nodes["approval-1"].output.values["in"]', 'nodes.review.output.values.amount'])
  const branch = { id: 'b', type: 'branch' as const, arms: offered.map((when) => ({ when: `${when} == 1`, next: 'review' })) }
  expect(validateFlowSemantics({ ...base, nodes: [branch, ...nodes] }).filter((error) => error.code === 'FLW-E005')).toEqual([])
  expect(approvalValueExpressions(nodes, 'review')).toHaveLength(2)
})
