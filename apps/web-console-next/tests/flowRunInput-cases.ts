import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import { buildConsoleLoginSessionFixture } from '@in-falcone/console-api/fixtures'
import { clearConsoleShellSession, persistConsoleShellSession, readConsoleShellSession } from '@in-falcone/console-api/session'

export const declaredInputs = {
  title: { type: 'string', required: true, description: 'A useful description' },
  count: { type: 'number', default: 3 },
  enabled: { type: 'boolean', default: false },
  mode: { type: 'string', enum: ['fast', 'slow'], default: 'fast' },
  settings: { type: 'object', default: { nested: true } },
  items: { type: 'array', default: [1, 2] },
}
const expected = { title: 'Tester input', count: 3, enabled: false, mode: 'fast', settings: { nested: true }, items: [1, 2] }
export function inputDialogCases(prepare: (inputs: unknown, failure?: boolean | 'whole') => Promise<void>, submitted: () => unknown) {
  async function dialog(inputs: unknown = declaredInputs, failure: boolean | 'whole' = false) {
    await i18n.changeLanguage('en'); await prepare(inputs, failure)
    fireEvent.click(screen.getAllByRole('button', { name: /^Run now / }).find((button) => !button.hasAttribute('disabled'))!)
    const panel = await screen.findByRole('alertdialog')
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Run now' })).toBeEnabled())
    return panel
  }
  test('published inputs render every field type, required marks, defaults and descriptions and submit typed values', async () => {
    const panel = await dialog()
    expect(screen.getByLabelText('title *')).toHaveAttribute('aria-required', 'true')
    expect(screen.getByText('A useful description')).toBeVisible()
    expect(screen.getByLabelText('count')).toHaveValue(3)
    expect(screen.getByLabelText('enabled')).toHaveValue('false')
    expect(screen.getByLabelText('mode')).toHaveValue('"fast"')
    expect(screen.getByLabelText('settings')).toHaveValue(JSON.stringify({ nested: true }, null, 2))
    expect(screen.getByLabelText('items')).toHaveValue(JSON.stringify([1, 2], null, 2))
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    expect(screen.getByLabelText('title *')).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(screen.getByLabelText('title *'), { target: { value: 'Tester input' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(submitted()).toEqual({ input: expected }))
  })
  test('editing number, yes/no, choice, object and list fields preserves their JSON types', async () => {
    const panel = await dialog()
    fireEvent.change(screen.getByLabelText('title *'), { target: { value: 'Typed values' } })
    fireEvent.change(screen.getByLabelText('count'), { target: { value: '2.5' } })
    fireEvent.change(screen.getByLabelText('enabled'), { target: { value: 'true' } })
    fireEvent.change(screen.getByLabelText('mode'), { target: { value: '\"slow\"' } })
    fireEvent.change(screen.getByLabelText('settings'), { target: { value: '{"nested":false}' } })
    fireEvent.change(screen.getByLabelText('items'), { target: { value: '["entry"]' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(submitted()).toEqual({ input: { title: 'Typed values', count: 2.5, enabled: true, mode: 'slow', settings: { nested: false }, items: ['entry'] } }))
  })
  test('unfinished JSON blocks submission with one accessible error and never persists a string', async () => {
    const panel = await dialog()
    fireEvent.change(screen.getByLabelText('title *'), { target: { value: 'Tester input' } })
    fireEvent.change(screen.getByLabelText('settings'), { target: { value: '{"a":' } })
    const field = screen.getByLabelText('settings')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    const errorId = field.getAttribute('aria-describedby')!.split(' ').at(-1)!
    expect(document.getElementById(errorId)).toHaveTextContent('Enter a valid JSON object or list')
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    expect(within(panel).getAllByRole('alert')).toHaveLength(1)
    expect(submitted()).toBeUndefined()
    fireEvent.click(screen.getByRole('switch'))
    expect(screen.getByRole('switch')).not.toBeChecked()
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(screen.getAllByRole('button', { name: /^Run now / }).find((button) => !button.hasAttribute('disabled'))!)
    await waitFor(() => expect(screen.getByLabelText('settings')).toHaveValue(JSON.stringify({ nested: true }, null, 2)))
    fireEvent.click(screen.getByRole('switch'))
    expect(JSON.parse((screen.getByLabelText('Run input (JSON)') as HTMLTextAreaElement).value).settings).toEqual({ nested: true })
  })
  test('invalid JSON drafts never steal focus while editing another field', async () => {
    const panel = await dialog()
    fireEvent.change(screen.getByLabelText('settings'), { target: { value: '{"a":' } })
    const title = screen.getByLabelText('title *')
    act(() => title.focus())
    fireEvent.change(title, { target: { value: 'T' } })
    expect(title).toHaveFocus()
    const items = screen.getByLabelText('items')
    act(() => items.focus())
    fireEvent.change(items, { target: { value: '[' } })
    expect(items).toHaveFocus()
    fireEvent.change(items, { target: { value: '[1,' } })
    expect(items).toHaveFocus()
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    expect(screen.getByLabelText('settings')).toHaveFocus()
  })
  test('cleared defaults stay cleared when reopening the saved input', async () => {
    const panel = await dialog()
    fireEvent.change(screen.getByLabelText('count'), { target: { value: '' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(screen.getAllByRole('button', { name: /^Run now / }).find((button) => !button.hasAttribute('disabled'))!)
    await waitFor(() => expect(screen.getByLabelText('count')).toHaveValue(null))
  })
  test('input names matching inherited properties use their declared values', async () => {
    const panel = await dialog({ constructor: { type: 'number', default: 1.05 }, toString: { type: 'object', default: { nested: true } } })
    expect(screen.getByLabelText('constructor')).toHaveValue(1.05)
    expect(screen.getByLabelText('toString')).toHaveValue(JSON.stringify({ nested: true }, null, 2))
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(submitted()).toEqual({ input: { constructor: 1.05, toString: { nested: true } } }))
  })
  test('JSON mode validates syntax, round trips typed values and starts with its edited input', async () => {
    const panel = await dialog()
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.change(screen.getByLabelText('Run input (JSON)'), { target: { value: '{broken' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    expect(screen.getByLabelText('Run input (JSON)')).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(screen.getByLabelText('Run input (JSON)'), { target: { value: JSON.stringify(expected) } })
    fireEvent.click(screen.getByRole('switch'))
    expect(screen.getByLabelText('title *')).toHaveValue('Tester input')
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(submitted()).toEqual({ input: expected }))
  })
  test('INVALID_INPUT marks its named field and keeps the dialog and values available', async () => {
    const panel = await dialog(declaredInputs, true)
    fireEvent.change(screen.getByLabelText('title *'), { target: { value: 'Tester input' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(screen.getByLabelText('title *')).toHaveAttribute('aria-invalid', 'true'))
    await waitFor(() => expect(screen.getByLabelText('title *')).toHaveFocus())
    expect(panel).toBeVisible(); expect(screen.getByLabelText('title *')).toHaveValue('Tester input')
    expect(document.body).not.toHaveTextContent('private server value')
  })
  test.each([{ inputs: {}, failure: true }, { inputs: { count: { type: 'number' } }, failure: 'whole' }] as const)('unmatched INVALID_INPUT is visible and focuses the whole-input message', async ({ inputs, failure }) => {
    const panel = await dialog(inputs, failure)
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    const error = await within(panel).findByRole('alert')
    expect(error).toHaveTextContent('Check the run input as a whole and try again.')
    await waitFor(() => expect(error).toHaveFocus())
    expect(panel).toBeVisible()
  })
  test('flows without inputs keep the short confirmation and send the existing empty body', async () => {
    const panel = await dialog({})
    expect(within(panel).queryByRole('switch')).toBeNull()
    expect(within(panel).queryByRole('textbox')).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(submitted()).toEqual({}))
  })
  test('sign-out removes all saved run inputs and another user sees only defaults', async () => {
    const panel = await dialog()
    const session = readConsoleShellSession()!
    fireEvent.change(screen.getByLabelText('title *'), { target: { value: 'User A private input' } })
    sessionStorage.setItem('falcone:run-input:old-unscoped-entry', '{}')
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    clearConsoleShellSession()
    expect(Object.keys(sessionStorage).filter((key) => key.startsWith('falcone:run-input:'))).toEqual([])
    persistConsoleShellSession({ ...buildConsoleLoginSessionFixture(), principal: { ...session.principal!, userId: 'user-b' } })
    fireEvent.click(screen.getAllByRole('button', { name: /^Run now / }).find((button) => !button.hasAttribute('disabled'))!)
    await waitFor(() => expect(screen.getByLabelText('title *')).toHaveValue(''))
    expect(screen.getByLabelText('count')).toHaveValue(3)
  })
  test('last input survives reopening in sessionStorage without writes to localStorage', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem')
    const panel = await dialog()
    writes.mockClear()
    fireEvent.change(screen.getByLabelText('title *'), { target: { value: 'Tab input' } })
    expect(writes.mock.instances.every((storage) => storage === sessionStorage)).toBe(true)
    expect(sessionStorage.getItem('falcone:run-input:synthetic-user:synthetic-workspace:f1:1')).toContain('Tab input')
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(screen.getAllByRole('button', { name: /^Run now / }).find((button) => !button.hasAttribute('disabled'))!)
    expect(await screen.findByLabelText('title *')).toHaveValue('Tab input')
  })
}
