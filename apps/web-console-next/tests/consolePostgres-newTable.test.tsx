import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { click, open, ready, selectSchema, setup, state, tab } from './consolePostgres-support'
import { pageUrl, paths } from './parity/pages/console-postgres-page.manifest'

let server: ReturnType<typeof setup>
afterEach(() => server?.verify())
const posts = () => server.mock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([path, init]) => ({ path: String(path), body: JSON.parse(String(init!.body)) }))
const listed = () => server.mock.mock.calls.filter(([path]) => String(path) === pageUrl(paths.tables)).length
const failure = (status: number, code: string, message: string) => () => Response.json({ code, message }, { status })
async function form(overrides: Parameters<typeof setup>[0] = {}) {
  server = setup(overrides); open(); await ready(); await selectSchema(); await screen.findByRole('button', { name: 'accounts' })
  click('Nueva tabla'); return within(await screen.findByRole('dialog'))
}
const type = (dialog: Awaited<ReturnType<typeof form>>, label: string, value: string) => fireEvent.change(dialog.getByLabelText(label), { target: { value } })
const submit = (dialog: Awaited<ReturnType<typeof form>>) => fireEvent.click(dialog.getByRole('button', { name: 'Crear tabla' }))

test('creates a table with the default id key and reloads the table list', async () => {
  const dialog = await form({ [`POST ${paths.tables}`]: { executed: true } })
  type(dialog, 'Nombre de la tabla', 'orders')
  fireEvent.click(dialog.getByRole('button', { name: 'Añadir columna' }))
  type(dialog, 'Nombre de la columna 1', 'label')
  submit(dialog)
  await waitFor(() => expect(screen.queryByTestId('pg-new-table')).toBeNull())
  expect(posts()).toEqual([{ path: paths.tables, body: { tableName: 'orders', columns: [
    { columnName: 'id', dataType: 'uuid', nullable: false, defaultExpression: 'gen_random_uuid()', constraints: { primaryKey: true } },
    { columnName: 'label', dataType: 'text', nullable: true },
  ] } }])
  await waitFor(() => expect(listed()).toBe(2))
})

test('invalid, reserved and duplicate names show their message at the field and send nothing', async () => {
  const dialog = await form()
  submit(dialog)
  expect(dialog.getByLabelText('Nombre de la tabla')).toHaveAccessibleDescription('El nombre de la tabla es obligatorio.')
  type(dialog, 'Nombre de la tabla', 'Bad Name')
  expect(dialog.getByLabelText('Nombre de la tabla')).toHaveAccessibleDescription('Este nombre no es válido.')
  type(dialog, 'Nombre de la tabla', 'orders')
  for (let index = 0; index < 3; index++) fireEvent.click(dialog.getByRole('button', { name: 'Añadir columna' }))
  type(dialog, 'Nombre de la columna 1', 'tenant_id'); type(dialog, 'Nombre de la columna 2', 'label'); type(dialog, 'Nombre de la columna 3', 'label')
  submit(dialog)
  expect(dialog.getByLabelText('Nombre de la columna 1')).toHaveAccessibleDescription('Este nombre está reservado por la plataforma.')
  for (const number of [2, 3]) expect(dialog.getByLabelText(`Nombre de la columna ${number}`)).toHaveAccessibleDescription('Otra columna ya tiene este nombre.')
  expect(posts()).toEqual([])
})

for (const [status, code, message, shown] of [
  [409, 'DUPLICATE_TABLE', 'Relation already exists', 'Este esquema ya tiene una tabla u otro objeto con este nombre.'],
  [400, 'DDL_INVALID', 'Invalid tableName identifier', 'Este nombre no es válido.'],
] as const) test(`a ${code} answer appears at the table name`, async () => {
  const dialog = await form({ [`POST ${paths.tables}`]: failure(status, code, message) })
  type(dialog, 'Nombre de la tabla', 'accounts'); submit(dialog)
  await waitFor(() => expect(dialog.getByLabelText('Nombre de la tabla')).toHaveAccessibleDescription(shown))
  expect(screen.getByRole('dialog')).toBeVisible()
})

test('a refusal is shown in the form and a caller without write permission has no button', async () => {
  const dialog = await form({ [`POST ${paths.tables}`]: failure(403, 'FORBIDDEN', 'raw') })
  type(dialog, 'Nombre de la tabla', 'orders'); submit(dialog)
  expect(await dialog.findByRole('alert')).toHaveTextContent('No tienes permisos para completar esta operación.')
  fireEvent.click(dialog.getByRole('button', { name: 'Cancelar' }))
  await waitFor(() => expect(screen.queryByTestId('pg-new-table')).toBeNull())
  state.allowed = false; tab('Vistas'); tab('Tablas')
  expect(screen.queryByRole('button', { name: 'Nueva tabla' })).toBeNull()
})
