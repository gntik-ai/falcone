import { act, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import { calls, open, setup, settle, typeInto } from './consolePostgresData-support'
import { keysPath, rowsPath, rowsUrl } from './parity/pages/console-postgres-data-page.manifest'

test('typing a table name loads only the finished name, loads workspace keys once, and shows no error while typing', async () => {
  const table = 'customerorders'
  const urlFor = (name: string) => rowsUrl({ base: rowsPath.replace('/accounts/', `/${name}/`) })
  const routes: Parameters<typeof setup>[0] = {
    [`GET ${keysPath}`]: { items: [] },
  }
  for (let length = 1; length <= table.length; length++) {
    const name = table.slice(0, length)
    routes[`GET ${urlFor(name)}`] = () => name === table
      ? Response.json({ items: [], count: 0, page: {} })
      : Response.json({ code: 'HTTP_404', message: 'Table not found' }, { status: 404 })
  }
  const server = setup(routes)
  open()
  typeInto('Base de datos', 'app_db')
  await settle()

  const errorsWhileTyping: string[] = []
  for (let length = 1; length <= table.length; length++) {
    typeInto('Tabla', table.slice(0, length))
    await settle()
    if (screen.queryByTestId('pgdata-failure-rows')) errorsWhileTyping.push(table.slice(0, length))
  }
  await screen.findByText('Todavía no hay filas.')
  await settle()

  server.verify()
  const requests = calls(server)
  const rowsRequests = requests.filter(({ path }) => path.includes('/rows?'))
  expect.soft(rowsRequests.map(({ path }) => path), 'Only the finished table name should trigger a rows request').toEqual([urlFor(table)])
  expect.soft(requests.filter(({ path }) => path === keysPath), 'Typing must not reload workspace API keys').toHaveLength(1)
  expect.soft(errorsWhileTyping, 'No table-not-found error should appear while the name is still being typed').toEqual([])
})


test('clearing and retyping a loaded table never reloads the stale target or workspace keys', async () => {
  const orders = rowsUrl({ base: rowsPath.replace('/accounts/', '/orders/') })
  const server = setup({ [`GET ${orders}`]: { items: [], count: 0, page: {} } })
  open()
  typeInto('Base de datos', 'app_db'); typeInto('Tabla', 'accounts')
  await screen.findByText('acc_01')
  typeInto('Tabla', '')
  for (const name of ['o', 'or', 'ord', 'orde', 'order', 'orders']) {
    typeInto('Tabla', name)
    expect(screen.queryByTestId('pgdata-editor')).toBeNull()
    await settle()
  }
  await screen.findByText('Todavía no hay filas.')
  expect(calls(server).filter(({ path }) => path.includes('/rows?')).map(({ path }) => path)).toEqual([rowsUrl(), orders])
  typeInto('Tabla', '')
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)) })
  typeInto('Tabla', 'accounts')
  await screen.findByText('acc_01')
  expect(calls(server).filter(({ path }) => path === keysPath)).toHaveLength(1)
  server.verify()
})

test('resuming typing after a partial table fails immediately hides the failure and old mutation controls', async () => {
  const partial = rowsUrl({ base: rowsPath.replace('/accounts/', '/acc/') })
  const server = setup({ [`GET ${partial}`]: () => Response.json({ code: 'HTTP_404', message: 'Table not found' }, { status: 404 }) })
  open()
  typeInto('Base de datos', 'app_db'); typeInto('Tabla', 'acc')
  await screen.findByTestId('pgdata-failure-rows')
  for (const name of ['acco', 'accou', 'accoun', 'account', 'accounts']) {
    typeInto('Tabla', name)
    expect(screen.queryByTestId('pgdata-failure-rows')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Insertar' })).toBeNull()
    await settle()
  }
  await screen.findByText('acc_01')
  expect(calls(server).filter(({ path }) => path.includes('/rows?')).map(({ path }) => path)).toEqual([partial, rowsUrl()])
  expect(calls(server).filter(({ path }) => path === keysPath)).toHaveLength(1)
  server.verify()
})


test('retyping through a previously failed prefix waits for the finished name', async () => {
  const partial = rowsUrl({ base: rowsPath.replace('/accounts/', '/acc/') })
  const server = setup({ [`GET ${partial}`]: () => Response.json({ message: 'Table not found' }, { status: 404 }) })
  open()
  typeInto('Base de datos', 'app_db'); typeInto('Tabla', 'acc')
  await screen.findByTestId('pgdata-failure-rows')
  typeInto('Tabla', '')
  for (const name of ['a', 'ac', 'acc', 'acco', 'accou', 'accoun', 'account', 'accounts']) {
    typeInto('Tabla', name)
    expect(screen.queryByTestId('pgdata-failure-rows')).toBeNull()
    await settle()
    expect(calls(server).filter(({ path }) => path.includes('/rows?'))).toHaveLength(1)
    expect(screen.queryByTestId('pgdata-failure-rows')).toBeNull()
  }
  await screen.findByText('acc_01')
  expect(calls(server).filter(({ path }) => path.includes('/rows?')).map(({ path }) => path)).toEqual([partial, rowsUrl()])
  expect(calls(server).filter(({ path }) => path === keysPath)).toHaveLength(1)
  server.verify()
})
