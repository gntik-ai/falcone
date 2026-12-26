import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { RuntimeState } from '../src/pages/consoleFunctions/RuntimeState'
import { FunctionStatus, FailurePanel } from '../src/pages/consoleFunctions/States'
import { failureOf, functionState } from '../src/pages/consoleFunctions/api'
import { action } from './parity/pages/console-functions-page.manifest'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-functions-page.json'

beforeEach(async () => { await i18n.changeLanguage('en') })
const states = { disabled: 'Disabled', unavailable: 'Unavailable', deploying: 'Deploying', active: 'Active', deletion_pending: 'Deletion pending' }
test.each(Object.entries(states))('renders only the %s status and offers retry only when unavailable', (state, label) => {
  const fn = { ...action(1, 'function'), status: state, provisioning: { state } }
  const retry = vi.fn()
  render(<><FunctionStatus value={functionState(fn)} /><RuntimeState action={fn} retry={retry} /></>)
  expect(screen.getByText(label)).toBeVisible()
  for (const other of Object.values(states).filter((value) => value !== label)) expect(screen.queryByText(other)).toBeNull()
  if (state === 'unavailable') {
    const button = screen.getByRole('button', { name: 'Retry' })
    expect(button.tagName).toBe('BUTTON')
    expect(button).not.toHaveAttribute('tabindex', '-1')
    button.focus(); expect(button).toHaveFocus()
    fireEvent.click(button); expect(retry).toHaveBeenCalledTimes(1)
  } else expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})
test.each(['wasm', 'oci'] as const)('shows %s runtime mode from the API provisioning contract', (runtimeMode) => {
  render(<RuntimeState action={{ ...action(1, 'function'), provisioning: { runtimeMode } }} retry={vi.fn()} />)
  expect(screen.getByText(runtimeMode === 'wasm' ? 'Wasm' : 'OCI')).toBeVisible()
})
test.each(['oci_not_authorized', 'base_disabled', 'base_mismatch'])('shows %s and the API error message as accessible text', (reason) => {
  render(<FailurePanel section="detail" failure={failureOf({ status: 409, code: `GW_${reason.toUpperCase()}`, detail: { reason }, message: 'Fixture failure message' })} retry={vi.fn()} />)
  expect(screen.getByText(reason)).toBeVisible()
  expect(screen.getByText('Fixture failure message')).toBeVisible()
})
test.each(['oci_not_authorized', 'base_disabled', 'base_mismatch'])('shows the %s provisioning reason as visible text', (failureReason) => {
  render(<RuntimeState action={{ ...action(1, 'function'), provisioning: { failureReason } }} retry={vi.fn()} />)
  expect(screen.getByText(failureReason)).toBeVisible()
  expect(screen.getByText(en.runtimeFailure[failureReason as keyof typeof en.runtimeFailure])).toBeVisible()
})


test('disabled dependency takes precedence over unavailable action status', () => {
  expect(functionState({ ...action(1, 'function'), status: 'unavailable', runtimeDependency: { state: 'disabled' } })).toBe('disabled')
})

test('pending deletion takes precedence over a disabled dependency', () => {
  expect(functionState({ ...action(1, 'function'), status: 'deletion_pending', runtimeDependency: { state: 'disabled' } })).toBe('deletion_pending')
})

test.each(['deploy', 'rollback', 'delete', 'invoke'] as const)('a %s 403 exposes the API reason and removes retry', (section) => {
  const reason = 'requires a write-capable role bound to this workspace'
  render(<FailurePanel section={section} failure={failureOf({ status: 403, detail: { reason }, message: 'Forbidden' })} retry={vi.fn()} />)
  expect(screen.getByText(reason)).toBeVisible()
  expect(screen.queryByRole('button', { name: en.retry })).toBeNull()
})
