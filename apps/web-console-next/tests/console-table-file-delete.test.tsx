// Issue #2400: tables and uploaded files can be created in the console but not deleted,
// and a file has no direct download.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import { changeLocale } from '../src/i18n'
import ConsolePostgresPage from '../src/pages/consolePostgres'
import ConsoleStoragePage from '../src/pages/consoleStorage'
import { login, strictFetch } from './shell-support'
import { metrics, pageUrl, paths, reads } from './parity/pages/console-postgres-page.manifest'
import { bucket, bucketsPath, metadataPath, mockBuckets, mockObjectMetadata, mockObjects, mockUsage, objectsPath, usagePath } from './parity/pages/console-storage-page.manifest'

const context = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
// A role with every write permission, scoped to the organization and workspace under test.
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions(['superadmin'], {
  identity: { tenantId: 'synthetic-tenant', workspaceIds: ['synthetic-workspace'] },
  workspace: { id: 'synthetic-workspace', tenant_id: 'synthetic-tenant' },
}) }))

let server: ReturnType<typeof strictFetch>
beforeEach(async () => {
  await changeLocale('en')
  vi.stubGlobal('PointerEvent', MouseEvent)
  login(['tenant_owner'], ['synthetic-tenant'])
  context.value = {
    activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace',
    tenants: [{ tenantId: 'synthetic-tenant', displayName: 'Synthetic Organization' }],
    workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Synthetic Workspace' }],
    loading: false, error: null, selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn(),
  }
})
afterEach(() => server?.verify())
const open = (page: ReactNode) => render(<MemoryRouter>{page}</MemoryRouter>)
const choose = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
const count = (method: string, path: string) => server.mock.mock.calls.filter(([url, init]) => String(url) === path && (init?.method ?? 'GET') === method).length
const deletes = () => server.mock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => String(url))

// Confirms the open dialog, typing the resource name when the dialog asks for it (as for topics and flows).
async function confirmDelete(name: string) {
  const dialog = await screen.findByRole('alertdialog')
  expect(deletes(), 'nothing is deleted before the confirmation').toEqual([])
  const input = within(dialog).queryByRole('textbox')
  if (input) fireEvent.change(input, { target: { value: name } })
  fireEvent.click(within(dialog).getByRole('button', { name: /^delete/i }))
}

test('Storage page: a single uploaded file can be downloaded in one step and deleted after confirming', async () => {
  const objectPath = `/v1/storage/buckets/${bucket.resourceId}/objects/media%2Fhero.png`
  let removed = false
  server = strictFetch({
    [`GET ${bucketsPath}`]: mockBuckets(),
    [`GET ${usagePath}`]: mockUsage(),
    [`GET ${metadataPath}`]: mockObjectMetadata(),
    [`GET ${objectsPath}`]: () => Response.json(removed ? { items: [], page: {} } : mockObjects()),
    [`DELETE ${objectPath}`]: () => { removed = true; return Response.json({}) },
  })
  open(<ConsoleStoragePage />)
  await choose(bucket.bucketName)
  await choose('media/hero.png')
  await screen.findByText('abcdef1234567890abcdef1234567890')

  expect.soft(
    [...screen.queryAllByRole('button', { name: /^download\b/i }), ...screen.queryAllByRole('link', { name: /^download\b/i })],
    'the file media/hero.png has a direct Download action',
  ).not.toHaveLength(0)

  const openers = screen.queryAllByRole('button', { name: /^delete\b.*(media\/hero\.png|file|object)/i })
  expect(openers, 'the file media/hero.png has a Delete action').not.toHaveLength(0)
  fireEvent.click(openers[0])
  await confirmDelete('media/hero.png')

  await waitFor(() => expect(deletes()).toEqual([objectPath]))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'media/hero.png' })).toBeNull())
  await waitFor(() => expect(count('GET', usagePath)).toBe(2))
})

test('PostgreSQL page: a table can be deleted after confirming', async () => {
  const tablePath = `${paths.tables}/accounts`
  let removed = false
  server = strictFetch({
    ...reads, ...metrics,
    [`GET ${pageUrl(paths.tables)}`]: () => Response.json(removed ? { items: [], page: {} } : { items: [{ tableName: 'accounts', state: 'active', columnCount: 2 }], page: {} }),
    [`DELETE ${tablePath}`]: () => { removed = true; return Response.json({}) },
  })
  open(<ConsolePostgresPage />)
  await choose('app_db')
  await choose('public')
  await choose('accounts')
  await screen.findByText('gen_random_uuid()')

  const openers = screen.queryAllByRole('button', { name: /^delete\b.*(accounts|table)/i })
  expect(openers, 'the table public.accounts has a Delete action').not.toHaveLength(0)
  fireEvent.click(openers[0])
  await confirmDelete('accounts')

  await waitFor(() => expect(deletes()).toEqual([tablePath]))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'accounts' })).toBeNull())
})
