import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, test } from 'vitest'
import { calls, click, enterTarget, loaded, open, setup, typeInto } from './consolePostgresData-support'
import { fixtures, keysPath, rowsPath, rowsUrl } from './parity/pages/console-postgres-data-page.manifest'

function heldResponse() {
  let release!: (response: Response) => void
  return {
    route: () => new Promise<Response>((resolve) => { release = resolve }),
    finish: async (response: Response) => {
      await waitFor(() => expect(release).toBeTypeOf('function'))
      await act(async () => release(response))
    },
  }
}

test('an issued key is revealed even when its response arrives while the target is being retyped', async () => {
  const held = heldResponse()
  const server = setup({ [`POST ${keysPath}`]: held.route })
  open(); await enterTarget(); await loaded()
  click('Emitir clave anónima')
  typeInto('Tabla', 'orders')
  await held.finish(Response.json(fixtures['pg-api-key-issue-anon']))
  expect(await screen.findByTestId('pgdata-reveal')).toBeVisible()
  server.verify()
})

test('an insert failure remains visible when it arrives while the target is being retyped', async () => {
  const held = heldResponse()
  const server = setup({ [`POST ${rowsPath}`]: held.route })
  open(); await enterTarget(); await loaded()
  click('Insertar'); typeInto('Tabla', '')
  await held.finish(Response.json({ message: 'insert rejected' }, { status: 409 }))
  expect(await screen.findByText('insert rejected')).toBeVisible()
  typeInto('Tabla', 'accounts')
  await screen.findByText('acc_01')
  expect(screen.getByText('insert rejected')).toBeVisible()
  server.verify()
})

test('an insert finishing after switching away and back refreshes the visible rows', async () => {
  const held = heldResponse()
  let inserted = false
  const orders = rowsUrl({ base: rowsPath.replace('/accounts/', '/orders/') })
  const server = setup({
    [`POST ${rowsPath}`]: held.route,
    [`GET ${orders}`]: { items: [{ id: 'ord_1' }], count: 1, page: {} },
    [`GET ${rowsUrl()}`]: () => Response.json(inserted
      ? { items: [{ id: 'inserted_account' }], count: 1, page: {} }
      : fixtures['pg-rows-page1']),
  })
  open(); await enterTarget(); await loaded()
  click('Insertar'); typeInto('Tabla', 'orders'); await screen.findByText('ord_1')
  typeInto('Tabla', 'accounts'); await screen.findByText('acc_01')
  inserted = true
  await held.finish(Response.json(fixtures['pg-row-insert-ok']))
  expect(await screen.findByText('inserted_account')).toBeVisible()
  server.verify()
})

test('insert JSON and filter drafts survive correcting a target and switching tables', async () => {
  const orders = rowsUrl({ base: rowsPath.replace('/accounts/', '/orders/') })
  const server = setup({ [`GET ${orders}`]: { items: [{ id: 'ord_1' }], count: 1, page: {} } })
  open(); await enterTarget(); await loaded()
  const draft = '{"id":"draft_account","plan":"pro"}'
  typeInto('Fila nueva (JSON)', draft)
  typeInto('Columna', 'plan'); typeInto(/^Valor/, 'pro')
  typeInto('Tabla', 'account'); typeInto('Tabla', 'accounts')
  await screen.findByText('acc_01')
  expect(screen.getByLabelText('Fila nueva (JSON)')).toHaveValue(draft)
  expect(screen.getByLabelText('Columna')).toHaveValue('plan')
  expect(screen.getByLabelText(/^Valor/)).toHaveValue('pro')
  typeInto('Tabla', 'orders'); await screen.findByText('ord_1')
  expect(screen.getByLabelText('Fila nueva (JSON)')).toHaveValue(draft)
  expect(screen.getByLabelText('Columna')).toHaveValue('plan')
  expect(screen.getByLabelText(/^Valor/)).toHaveValue('pro')
  server.verify()
})

test('active filters and page size survive a target change', async () => {
  const filters: [string, string][] = [['plan', 'eq.pro']]
  const orders = rowsPath.replace('/accounts/', '/orders/')
  const server = setup({
    [`GET ${rowsUrl({ filters })}`]: fixtures['pg-rows-page1'],
    [`GET ${rowsUrl({ filters, size: 50 })}`]: fixtures['pg-rows-page1'],
    [`GET ${rowsUrl({ base: orders, filters, size: 50 })}`]: { items: [{ id: 'ord_1' }], count: 1, page: {} },
  })
  open(); await enterTarget(); await loaded()
  typeInto('Columna', 'plan'); typeInto(/^Valor/, 'pro'); click('Añadir filtro')
  await screen.findByText('plan eq pro')
  fireEvent.click(screen.getByRole('combobox', { name: 'Tamaño de página' }))
  const option = await screen.findByRole('option', { name: '50' })
  fireEvent.pointerDown(option); fireEvent.click(option)
  typeInto('Tabla', 'orders'); await screen.findByText('ord_1')
  expect(screen.getByText('plan eq pro')).toBeVisible()
  expect(screen.getByRole('combobox', { name: 'Tamaño de página' })).toHaveTextContent('50')
  server.verify()
})


test('Back after a failed filtered load resets notices, filters and the insert draft', async () => {
  const filtered = rowsUrl({ filters: [['plan', 'eq.pro']] })
  const orders = rowsUrl({ base: rowsPath.replace('/accounts/', '/orders/') })
  const server = setup({
    [`GET ${filtered}`]: () => Response.json({ message: 'Table not found' }, { status: 404 }),
    [`GET ${orders}`]: { items: [{ id: 'ord_1' }], count: 1, page: {} },
  })
  open(); await enterTarget(); await loaded()
  typeInto('Fila nueva (JSON)', '{invalid')
  typeInto('Columna', 'plan'); typeInto(/^Valor/, 'pro'); click('Añadir filtro')
  await screen.findByTestId('pgdata-failure-rows')
  click('Insertar')
  const notice = await screen.findByText(/Fila nueva: JSON/)
  click('Volver')
  expect(notice).not.toBeInTheDocument()
  expect(screen.queryByTestId('pgdata-failure-rows')).toBeNull()
  await enterTarget('app_db', 'orders'); await screen.findByText('ord_1')
  expect(screen.queryByText('plan eq pro')).toBeNull()
  expect(screen.getByLabelText('Columna')).toHaveValue('')
  expect(screen.getByLabelText(/^Valor/)).toHaveValue('')
  expect(screen.getByLabelText('Fila nueva (JSON)')).toHaveValue('{}')
  expect(calls(server).filter(({ path }) => path.includes('/rows?')).map(({ path }) => path)).toEqual([rowsUrl(), filtered, orders])
  server.verify()
})
