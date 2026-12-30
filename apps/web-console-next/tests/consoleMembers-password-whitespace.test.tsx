import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import { CreateUser } from '../src/pages/consoleMembers/CreateUser'
import { usePermissions } from '../src/shell/permissions'
import es from '../src/locales/es/pages.console-members-page.json'

vi.mock('@in-falcone/console-api/session', () => ({ requestConsoleSessionJson: vi.fn() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: vi.fn() }))

test('creating a user preserves leading and trailing password spaces so the accepted password can sign in unchanged', async () => {
  vi.mocked(usePermissions).mockReturnValue(getConsolePermissions(['tenant_admin']))
  vi.mocked(requestConsoleSessionJson).mockResolvedValue({})
  const onCreated = vi.fn()
  const password = `  ${'synthetic'.repeat(2)}  `
  render(<CreateUser tenantId="tenant_example" roles={[]} onCreated={onCreated} />)

  fireEvent.change(screen.getByRole('textbox', { name: new RegExp(es.username) }), { target: { value: 'new-user' } })
  fireEvent.change(screen.getByLabelText(new RegExp(es.password)), { target: { value: password } })
  fireEvent.click(screen.getByRole('button', { name: es.create }))

  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce())
  expect(requestConsoleSessionJson).toHaveBeenCalledExactlyOnceWith(
    '/v1/tenants/tenant_example/users',
    { method: 'POST', body: { username: 'new-user', password, roles: ['tenant_developer'] } },
  )
})
