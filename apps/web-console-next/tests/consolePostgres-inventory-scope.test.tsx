import { screen, within } from '@testing-library/react'
import { expect, test } from 'vitest'
import { changeLocale } from '../src/i18n'
import { click, element, open, ready, setup, settle, state } from './consolePostgres-support'
import { dbFixture, pageUrl, paths } from './parity/pages/console-postgres-page.manifest'
import { login } from './shell-support'

test('superadmin inventory lists only databases of the selected organization and workspace, excluding platform databases', async () => {
  const server = setup({
    [`GET ${pageUrl(paths.databases)}`]: {
      items: [
        dbFixture({ databaseName: 'app_db', tenantId: 't-1', workspaceId: 'ws-1' }),
        dbFixture({ databaseName: 'other_organization_db', tenantId: 't-2', workspaceId: 'ws-2' }),
        dbFixture({ databaseName: 'other_workspace_db', tenantId: 't-1', workspaceId: 'ws-3' }),
        { ...dbFixture({ databaseName: 'in_falcone' }), tenantId: null, workspaceId: null },
      ],
      page: {},
    },
  })
  login(['superadmin'])
  await changeLocale('en')
  open()
  await ready()

  expect(screen.getByRole('heading', { name: 'Relational inventory of the active organization' })).toBeVisible()
  expect(screen.getByText('Tenant Alpha')).toBeVisible()
  expect(screen.getByText('Workspace Alpha')).toBeVisible()
  server.verify()

  const inventory = within(screen.getByRole('table'))
  expect(inventory.getAllByRole('button').map((button) => button.textContent)).toEqual(['app_db'])
})


test('without a workspace inventory lists all databases of the active organization only', async () => {
  const server = setup({
    [`GET ${pageUrl(paths.databases)}`]: {
      items: [
        dbFixture({ databaseName: 'app_db', tenantId: 't-1', workspaceId: 'ws-1' }),
        dbFixture({ databaseName: 'other_workspace_db', tenantId: 't-1', workspaceId: 'ws-3' }),
        dbFixture({ databaseName: 'other_organization_db', tenantId: 't-2', workspaceId: 'ws-2' }),
        { ...dbFixture({ databaseName: 'in_falcone' }), tenantId: null, workspaceId: null },
      ],
      page: {},
    },
  })
  login(['superadmin'])
  state.context.activeWorkspaceId = null
  open()
  await ready()

  const inventory = within(screen.getByRole('table'))
  expect(inventory.getAllByRole('button').map((button) => button.textContent)).toEqual(['app_db', 'other_workspace_db'])
  server.verify()
})

for (const selected of ['app_db', 'other_workspace_db']) test(`selecting a workspace ${selected === 'app_db' ? 'keeps its database open' : 'clears another workspace database'}`, async () => {
  const server = setup({
    [`GET ${pageUrl(paths.databases)}`]: {
      items: [
        dbFixture({ databaseName: 'app_db', tenantId: 't-1', workspaceId: 'ws-1' }),
        dbFixture({ databaseName: 'other_workspace_db', tenantId: 't-1', workspaceId: 'ws-3' }),
      ],
      page: {},
    },
  })
  state.context.activeWorkspaceId = null
  await changeLocale('en')
  const page = open()
  await ready()
  click(selected)
  expect(screen.getByRole('combobox', { name: 'Select workspace' })).toBeVisible()

  state.context.activeWorkspaceId = 'ws-1'
  page.rerender(element())
  await settle()

  expect(screen.queryByRole('button', { name: 'other_workspace_db' })).toBeNull()
  if (selected === 'app_db') {
    expect(await screen.findByRole('button', { name: 'public' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Schemas of app_db' })).toBeVisible()
  } else {
    expect(screen.queryByRole('heading', { name: 'Schemas of other_workspace_db' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'public' })).toBeNull()
    expect(screen.queryByText('Connection snippets')).toBeNull()
  }
  server.verify()
})
