import RealtimeChanges from '../src/pages/consoleRealtimeChanges'
import { LoadFailure as DesignerFailure } from '../src/pages/consoleFlowDesigner/chrome'
import { FailureView as PostgresWorkspaceFailure } from '../src/pages/consolePostgresData/parts'
import { FailureView as MongoWorkspaceFailure } from '../src/pages/consoleMongoData/parts'
import FlowHistory from '../src/pages/consoleFlowHistory'
import FlowRun from '../src/pages/consoleFlowRun'
import { LoadFailure as RunFailure } from '../src/pages/consoleFlowRun/chrome'
import runCopy from '../src/locales/en/pages.console-flow-run-page.json'
import McpServerDetail from '../src/pages/consoleMcpServerDetail'
import Docs from '../src/pages/consoleDocs'
import WorkspaceDashboard from '../src/pages/consoleWorkspaceDashboard'
import WorkspaceDatabase from '../src/pages/consoleWorkspaceDatabase'
import { PermissionRefusalState, WorkspaceFailureState } from '../src/shell/WorkspaceRoleGate'
import Mongo from '../src/pages/consoleMongo'
import PostgresData from '../src/pages/consolePostgresData'
import MongoData from '../src/pages/consoleMongoData'
import Flows from '../src/pages/consoleFlows'
import FunctionRegistry from '../src/pages/consoleFunctionRegistry'
import Functions from '../src/pages/consoleFunctions'
import FunctionsData from '../src/pages/consoleFunctionsData'
import ServiceAccounts from '../src/pages/consoleServiceAccounts'
import McpServers from '../src/pages/consoleMcpServers'
import { render, screen } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import Kafka from '../src/pages/consoleKafka'
import Events from '../src/pages/consoleEventsData'
import Storage from '../src/pages/consoleStorage'
import Postgres from '../src/pages/consolePostgres'
import Overview from '../src/pages/overview'
import i18n from '../src/i18n'
import en from '../src/locales/en/workspace-access.json'
import es from '../src/locales/es/workspace-access.json'
import { overviewTenant } from './parity/fixtures/overview'
import { hasConsoleWorkspaceRole } from '@in-falcone/console-api/permissions'

vi.mock('react-router-dom', async (original) => ({
  ...await original<typeof import('react-router-dom')>(),
  useParams: () => ({ workspaceId: 'workspace', flowId: 'flow', executionId: 'execution', mcpServerId: 'server' }),
}))

const state = vi.hoisted(() => ({ role: 'tenant_developer', empty: false, status: 404, workspaceIds: [] as string[] }))
vi.mock('@in-falcone/console-api/session', async (original) => ({
  ...await original<typeof import('@in-falcone/console-api/session')>(),
  requestConsoleSessionJson: async () => {
    if (state.empty) return { items: [] }
    throw Object.assign(new Error('Workspace unavailable'), { status: state.status })
  },
}))
vi.mock('../src/shell/session', () => ({ useSession: () => ({ principal: { platformRoles: [state.role], workspaceIds: state.workspaceIds, tenantIds: ['synthetic-tenant'] } }) }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => ({
  tenants: [overviewTenant], workspaces: [{ workspaceId: 'workspace', displayName: 'Workspace' }],
  activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'workspace', loading: false, error: null,
  selectTenant: vi.fn(), selectWorkspace: vi.fn(),
}) }))
beforeEach(() => { state.role = 'tenant_developer'; state.empty = false; state.status = 404; state.workspaceIds = [] })

for (const [name, Component] of [
  ['Realtime changes', RealtimeChanges],
  ['Kafka', Kafka],
  ['Data: events', Events],
  ['Storage', Storage],
  ['PostgreSQL', Postgres],
  ['Mongo', Mongo],
  ['PostgresData', PostgresData],
  ['MongoData', MongoData],
  ['Flows', Flows],
  ['Functions', Functions],
  ['FunctionRegistry', FunctionRegistry],
  ['FunctionsData', FunctionsData],
  ['ServiceAccounts', ServiceAccounts],
  ['McpServers', McpServers],
  ['FlowHistory', FlowHistory],
  ['FlowRun', FlowRun],
  ['McpServerDetail', McpServerDetail],
  ['Docs', Docs],
  ['WorkspaceDashboard', WorkspaceDashboard],
  ['WorkspaceDatabase', WorkspaceDatabase],
  ['Flow designer', () => <DesignerFailure error={{ status: state.status }} retry={vi.fn()} />],
  ['PostgreSQL workspace failure', () => <PostgresWorkspaceFailure error={{ status: state.status }} section="workspace" retry={vi.fn()} />],
  ['MongoDB workspace failure', () => <MongoWorkspaceFailure error={{ status: state.status }} section="workspace" retry={vi.fn()} />],
] as const) {
  test.each([['en', 403], ['en', 404], ['es', 403], ['es', 404]] as const)(`${name} explains missing membership in %s (HTTP %s) without Retry or resource creation`, async (locale, status) => {
    state.status = status
    await i18n.changeLanguage(locale)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: state.status })))
    render(<MemoryRouter><Component /></MemoryRouter>)
    const copy = locale === 'en' ? en : es
    expect(await screen.findByText(copy.description)).toBeVisible()
    if (name === 'Realtime changes') expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /retry|reintentar|new database|nueva base/i })).not.toBeInTheDocument()
  })
}

test.each(['tenant_developer', 'tenant_viewer'])('%s overview hides refused quick links', async (role) => {
  state.role = role
  render(<MemoryRouter><Overview /></MemoryRouter>)
  expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/console/workspaces', '/console/flows'])
})

test('workspace membership accepts verified tenant and workspace bindings, with administrator and operator bypass', () => {
  expect(hasConsoleWorkspaceRole(['tenant_developer'], ['workspace'], 'workspace')).toBe(true)
  expect(hasConsoleWorkspaceRole(['workspace_developer'], [], 'workspace')).toBe(false)
  expect(hasConsoleWorkspaceRole(['workspace_developer'], ['workspace'], 'workspace')).toBe(true)
  expect(hasConsoleWorkspaceRole(['tenant_admin'], [], 'workspace')).toBe(true)
})


test('PostgreSQL explains missing membership instead of offering database creation for an empty inventory', async () => {
  state.empty = true
  await i18n.changeLanguage('en')
  render(<MemoryRouter><Postgres /></MemoryRouter>)
  expect(await screen.findByText(en.description)).toBeVisible()
  expect(screen.queryByRole('button', { name: /new database/i })).not.toBeInTheDocument()
})

for (const [name, Component] of [['PostgreSQL', Postgres], ['MongoDB', Mongo]] as const) {
  test.each(['platform_operator', 'tenant_developer'])(`${name} preserves an authorized %s empty inventory`, async (role) => {
    state.role = role
    state.workspaceIds = role === 'platform_operator' ? [] : ['workspace']
    state.empty = true
    await i18n.changeLanguage('en')
    render(<MemoryRouter><Component /></MemoryRouter>)
    await screen.findByRole('button', { name: /new database/i })
    expect(screen.queryByText(en.description)).not.toBeInTheDocument()
  })
}

test('workspace membership matches the server for every catalog role and binding', async () => {
  const { canAccessWorkspace } = await import('../../control-plane/workspace-authz.mjs')
  const { default: model } = await import('../../../packages/internal-contracts/src/authorization-model.json')
  const roles = [...Object.values(model.permission_matrix).flat().map(entry => entry.role), 'superadmin', 'platform_operator', 'unknown']
  for (const role of roles) for (const workspaceIds of [[], ['workspace']]) {
    const actorType = role === 'platform_admin' || role === 'superadmin' ? 'superadmin' : role === 'platform_operator' ? 'internal' : role
    const server = canAccessWorkspace({ actorType, roles: [role], tenantId: 'tenant', workspaceIds }, { tenant_id: 'tenant', workspace_id: 'workspace' }, ['database.read', 'database.write', 'database.admin'])
    expect(hasConsoleWorkspaceRole([role], workspaceIds, 'workspace'), `${role}: ${workspaceIds}`).toBe(server)
  }
})

test.each([500, undefined])('operational failures (%s) retain their retry action', async (status) => {
  await i18n.changeLanguage('en')
  render(<MemoryRouter><WorkspaceFailureState failure={{ status }}><button>Retry</button></WorkspaceFailureState></MemoryRouter>)
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
  expect(screen.queryByText(en.description)).not.toBeInTheDocument()
})

for (const [name, Component] of [['Kafka', Kafka], ['Data: events', Events], ['Storage', Storage], ['PostgreSQL', Postgres], ['MongoDB', Mongo]] as const) {
  test.each(['tenant_developer', 'platform_operator'])(`${name} retains Retry for %s on a server failure`, async (role) => {
    state.role = role
    state.status = 500
    await i18n.changeLanguage('en')
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })))
    render(<MemoryRouter><Component /></MemoryRouter>)
    expect((await screen.findAllByRole('button', { name: /retry/i })).length).toBeGreaterThan(0)
    expect(screen.queryByText(en.description)).not.toBeInTheDocument()
  })
}

test('MongoDB explains missing membership instead of offering database creation for an empty inventory', async () => {
  state.empty = true
  await i18n.changeLanguage('en')
  render(<MemoryRouter><Mongo /></MemoryRouter>)
  expect(await screen.findByText(en.description)).toBeVisible()
  expect(screen.queryByRole('button', { name: /new database/i })).not.toBeInTheDocument()
})

test.each([403, 404])('flow run keeps its heading when workspace membership is missing (HTTP %s)', async (status) => {
  await i18n.changeLanguage('en')
  render(<MemoryRouter><RunFailure flowId="flow" error={{ status }} retry={vi.fn()} /></MemoryRouter>)
  expect(screen.getByText(en.description)).toBeVisible()
  expect(screen.getByRole('heading', { level: 1, name: runCopy.title })).toBeVisible()
  expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
})


test.each(['en', 'es'])('a permission refusal in %s replaces retry without changing missing-role copy', async (locale) => {
  await i18n.changeLanguage(locale)
  render(<MemoryRouter><PermissionRefusalState /></MemoryRouter>)
  expect(screen.getByText(locale === 'en' ? "You don't have the right to see this" : 'No tienes permiso para ver esto')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
})
