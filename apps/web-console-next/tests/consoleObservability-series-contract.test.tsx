import { screen, waitFor } from '@testing-library/react'
import { createRequire } from 'node:module'
import { expect, test, vi } from 'vitest'
import ConsoleObservabilityPage from '../src/pages/consoleObservability'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-observability-page.json'
import { firstPage, overviewMixed, usageSnapshot } from './parity/pages/console-observability-page.manifest'
import { login, renderWithSession } from './shell-support'

const context = vi.hoisted(() => ({ activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace', loading: false,
  tenants: [{ tenantId: 'synthetic-tenant', displayName: 'Synthetic Organization' }],
  workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Synthetic Workspace' }] }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context }))

const root = '/v1/metrics/workspaces/synthetic-workspace'

// Loaded by Node, not by Vite: the control plane imports image paths (/repo/...) that Vite cannot resolve.
type Answer = { statusCode: number; body: { code?: string } }
const { METRICS_HANDLERS } = createRequire(import.meta.url)('../../control-plane/metrics-handlers.mjs') as {
  METRICS_HANDLERS: { metricsWorkspaceSeries: (ctx: object) => Promise<Answer> }
}

// The series request goes to the real control-plane handler, so the metric key the console sends is checked
// against the one the API accepts. The database only has to resolve the workspace to its owning tenant.
async function answerSeries(url: URL) {
  const query = async () => ({ rows: [{ id: 'synthetic-workspace', tenant_id: 'synthetic-tenant' }] })
  return METRICS_HANDLERS.metricsWorkspaceSeries({ pool: { query }, params: { workspaceId: 'synthetic-workspace' },
    query: Object.fromEntries(url.searchParams), body: {},
    identity: { sub: 'synthetic-user', tenantId: 'synthetic-tenant', actorType: 'tenant_admin', roles: ['tenant_admin'] } })
}

test('metrics load with a workspace selected: the API accepts the series metric key the console sends', async () => {
  await i18n.changeLanguage('en')
  const seriesAnswers: Array<{ request: string; status: number; code?: string }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://console.test')
    if (url.pathname === `${root}/overview`) return Response.json(overviewMixed)
    if (url.pathname === `${root}/usage`) return Response.json(usageSnapshot)
    if (url.pathname === `${root}/audit-records`) return Response.json(firstPage)
    if (url.pathname === `${root}/series`) {
      const answer = await answerSeries(url)
      seriesAnswers.push({ request: `${url.pathname}${url.search}`, status: answer.statusCode, code: answer.body.code })
      return Response.json(answer.body, { status: answer.statusCode })
    }
    throw new Error(`Unmatched request: ${url.pathname}`)
  }))
  login(['tenant_admin'])
  renderWithSession(<ConsoleObservabilityPage />)

  // Wait until the metrics panel settles, either on the loaded dimensions or on its failure state.
  await waitFor(() => expect(
    screen.queryByText(en.metrics.errorTitle) ?? screen.queryByRole('heading', { level: 3, name: overviewMixed.dimensions[0].displayName }),
  ).not.toBeNull())

  expect.soft(seriesAnswers.map(({ status, code }) => ({ status, code })), `series requests: ${JSON.stringify(seriesAnswers)}`)
    .toEqual([{ status: 200, code: undefined }])
  expect.soft(screen.queryByText(en.metrics.errorTitle), 'the Metrics tab shows its failure state').toBeNull()
  expect(screen.queryByRole('heading', { level: 3, name: overviewMixed.dimensions[0].displayName }), 'overview dimensions are shown').not.toBeNull()
})
