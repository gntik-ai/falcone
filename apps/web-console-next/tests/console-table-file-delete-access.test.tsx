// #2400: who is offered the file and table actions, the one-step download, and a refused table delete.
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
import { bucket, bucketsPath, mockBuckets, mockObjects, mockUsage, objectsPath, usagePath } from './parity/pages/console-storage-page.manifest'

const context = vi.hoisted(() => ({ value: {} as Record<string, unknown>, role: 'superadmin' }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions([context.role], {
  identity: { tenantId: 'synthetic-tenant', workspaceIds: ['synthetic-workspace'] },
  workspace: { id: 'synthetic-workspace', tenant_id: 'synthetic-tenant' },
}) }))

let server: ReturnType<typeof strictFetch>
beforeEach(async () => {
  await changeLocale('en')
  vi.stubGlobal('PointerEvent', MouseEvent)
  login(['tenant_owner'], ['synthetic-tenant'])
  context.role = 'superadmin'
  context.value = {
    activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace',
    tenants: [{ tenantId: 'synthetic-tenant', displayName: 'Synthetic Organization' }],
    workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Synthetic Workspace' }],
    loading: false, error: null, selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn(),
  }
})
afterEach(() => { server?.verify(); vi.restoreAllMocks() })
const open = (page: ReactNode) => render(<MemoryRouter>{page}</MemoryRouter>)
const choose = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
const storageReads = () => ({ [`GET ${bucketsPath}`]: mockBuckets(), [`GET ${usagePath}`]: mockUsage(), [`GET ${objectsPath}`]: () => Response.json(mockObjects()) })
const tableReads = () => ({ ...reads, ...metrics, [`GET ${pageUrl(paths.tables)}`]: () => Response.json({ items: [{ tableName: 'accounts', state: 'active', columnCount: 2 }], page: {} }) })

test('Download saves a private object as a named Blob in one click', async () => {
  const objectPath = `/v1/storage/buckets/${bucket.resourceId}/objects/media%2Fhero.png`
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:private-object')
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createObjectURL
    static revokeObjectURL = vi.fn()
  })
  const followed = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  server = strictFetch({ ...storageReads(), [`GET ${objectPath}`]: () => Response.json({ contentBase64: 'AP+ADQpB', contentType: 'image/png' }) })
  open(<ConsoleStoragePage />)
  await choose(bucket.bucketName)
  await choose('Download media/hero.png')
  await waitFor(() => expect(followed).toHaveBeenCalledTimes(1))
  const anchor = followed.mock.contexts[0] as HTMLAnchorElement
  expect(anchor.href).toBe('blob:private-object')
  expect(anchor.download).toBe('hero.png')
  expect(createObjectURL).toHaveBeenCalledTimes(1)
  expect(createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob)
  expect(createObjectURL.mock.calls[0][0].type).toBe('image/png')
  expect(server.mock.mock.calls.some(([path]) => String(path).endsWith('/presign'))).toBe(false)
})

test('a developer can download a file and is not offered to delete it', async () => {
  context.role = 'workspace_developer'
  server = strictFetch(storageReads())
  open(<ConsoleStoragePage />)
  await choose(bucket.bucketName)
  await screen.findByRole('button', { name: 'Download media/hero.png' })
  expect(screen.queryByRole('button', { name: 'Delete file media/hero.png' })).toBeNull()
})

test('a developer is not offered to delete a table', async () => {
  context.role = 'workspace_developer'
  server = strictFetch(tableReads())
  open(<ConsolePostgresPage />)
  await choose('app_db')
  await choose('public')
  await screen.findByRole('button', { name: 'accounts' })
  expect(screen.queryByRole('button', { name: 'Delete table accounts' })).toBeNull()
})

test('a table that others depend on stays listed and the dialog says why', async () => {
  server = strictFetch({
    ...tableReads(),
    [`DELETE ${paths.tables}/accounts`]: () => Response.json({ code: 'DEPENDENT_OBJECTS', message: 'Other objects depend on this one' }, { status: 409 }),
  })
  open(<ConsolePostgresPage />)
  await choose('app_db')
  await choose('public')
  await choose('Delete table accounts')
  const dialog = await screen.findByRole('alertdialog')
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'accounts' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Other objects depend on this table')
})
