import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useConsoleContext } from '../src/shell/context'
import { copy, created, current, open, setup, table, writes } from './consoleIamAccess-support'
import { usersPath } from './parity/pages/console-iam-access-page.manifest'

vi.mock('../src/shell/context', () => ({ useConsoleContext: vi.fn() }))
afterEach(() => current()?.verify())

test('IAM user creation omits blank passwords and preserves leading and trailing spaces in sign-in passwords', async () => {
  setup({ [`POST ${usersPath}`]: created({}) })
  open()
  await table()

  const labels = copy.es.forms.user
  const form = within(screen.getByTestId('iam-create-user-form'))
  const username = form.getByRole('textbox', { name: new RegExp(`^${labels.username}`) })
  const password = form.getByLabelText(labels.password, { selector: 'input' })

  // These values are synthetic form inputs, never credentials for a real account.
  const inputs = ['   ', ' synthetic-sign-in-password ']
  for (const [index, value] of inputs.entries()) {
    fireEvent.change(username, { target: { value: ' grace ' } })
    fireEvent.change(password, { target: { value } })
    fireEvent.click(form.getByRole('button', { name: labels.submit }))
    await waitFor(() => expect(writes()).toHaveLength(index + 1))
    await waitFor(() => expect(username).toHaveFocus())

    expect(writes()[index]).toEqual({
      method: 'POST',
      path: usersPath,
      body: {
        enabled: true,
        emailVerified: true,
        username: 'grace',
        ...(index === 0 ? {} : { bootstrapCredentials: { temporaryPassword: value } }),
      },
    })
  }
})
