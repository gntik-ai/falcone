import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import Overview from '../src/pages/overview'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-overview-page.json'
import en from '../src/locales/en/pages.console-overview-page.json'
import { overviewTenant } from './parity/fixtures/overview'

const state = vi.hoisted(() => ({ context: {} as ReturnType<typeof import('../src/shell/context').useConsoleContext> }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => state.context }))
beforeEach(() => {
  state.context = { tenants: [structuredClone(overviewTenant)], workspaces: [], activeTenantId: 'synthetic-tenant', activeWorkspaceId: null,
    loading: false, error: null, selectTenant: vi.fn(), selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn() }
})
const quickLinks = ['/console/workspaces', '/console/members', '/console/flows', '/console/my-plan']
function assertLinks() {
  expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(quickLinks)
  for (const link of screen.getAllByRole('link')) expect(link.parentElement?.parentElement?.querySelectorAll('a, button, [tabindex="0"]')).toHaveLength(1)
}

test.each(['es', 'en'] as const)('renders translated legacy data, locale counts, accessible meters and working disclosures in %s without requests', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  render(<Overview />)
  expect(screen.getByRole('heading', { name: copy.title, level: 1 })).toBeVisible()
  assertLinks()
  for (const severity of ['nominal', 'warning', 'blocked'] as const) expect(screen.getByText(copy.quota.total[severity].replace('{total}', '1'))).toBeVisible()
  expect(screen.queryByText(copy.quota.total.unavailable.replace('{total}', '1'))).not.toBeInTheDocument()
  const kpis = screen.getAllByRole('definition')[0].closest('dl')!
  expect(kpis.querySelectorAll('dt')).toHaveLength(4)
  expect(Array.from(kpis.querySelectorAll('dd'), (item) => item.textContent)).toEqual([2, 12345, 19876, 4321].map((value) => new Intl.NumberFormat(locale).format(value)))
  expect(kpis.querySelector('svg')).toBeNull()
  for (const label of [copy.quota.disclosure, copy.inventory.disclosure]) {
    const trigger = screen.getByRole('button', { name: label })
    trigger.focus(); expect(trigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(trigger); expect(trigger).toHaveAttribute('aria-expanded', 'true'); expect(trigger).toHaveFocus()
  }
  expect(screen.getAllByRole('meter')).toHaveLength(3)
  for (const meter of screen.getAllByRole('meter')) expect(meter).toHaveAttribute('aria-valuetext', expect.stringContaining(locale === 'es' ? 'restante' : 'remaining'))
  expect(screen.getByText('workspace-prod')).toBeVisible()
  expect(screen.getByText('workspace-dev')).toBeVisible()
  expect(screen.getByText('invocations_per_minute')).toBeVisible()
  for (const label of [copy.quota.disclosure, copy.inventory.disclosure]) {
    const trigger = screen.getByRole('button', { name: label }); trigger.focus(); fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false'); expect(trigger).toHaveFocus()
  }
  expect(fetch).not.toHaveBeenCalled()
})

test.each(['es', 'en'] as const)('empty states and tenant switcher action are translated in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  state.context.activeTenantId = null
  const view = render(<div><aside><button type="button" role="combobox" aria-expanded="false" aria-label="Tenant fixture" /></aside><Overview /></div>)
  const select = screen.getByRole('combobox')
  expect(screen.getByRole('heading', { name: copy.empty.tenant.title })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: copy.empty.tenant.action }))
  expect(select).toHaveFocus(); assertLinks()
  state.context.activeTenantId = 'synthetic-tenant'
  state.context.tenants = [{ ...overviewTenant, quotaProfile: undefined, inventorySummary: undefined }]
  view.rerender(<Overview />)
  for (const kind of ['quota', 'inventory'] as const) expect(screen.getByRole('heading', { name: copy.empty[kind].title })).toBeVisible()
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  state.context.tenants = [{ ...overviewTenant, quotaProfile: { limits: [] }, inventorySummary: { ...overviewTenant.inventorySummary, workspaces: [] } }]
  view.rerender(<Overview />)
  expect(screen.getByText(copy.empty.quotaItems.description)).toBeVisible()
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

test.each(['es', 'en'] as const)('loading retains quick links and labels both skeletons in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  state.context.loading = true
  render(<Overview />)
  expect(screen.getByRole('status', { name: copy.loading.quota })).toBeVisible()
  expect(screen.getByRole('status', { name: copy.loading.inventory })).toBeVisible()
  expect(screen.queryByTestId('console-tenant-quota-summary')).not.toBeInTheDocument()
  assertLinks()
})

test.each(['es', 'en'] as const)('error states clear stale summaries and retry only recoverable reads in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const view = render(<Overview />)
  for (const status of [403, 404, 500, undefined, 401]) {
    state.context.error = { status }
    view.rerender(<Overview />)
    if (status !== 401) expect(screen.getByRole('heading', { name: status === 403 ? copy.noAccess.title : copy.error.title })).toBeVisible()
    if (status === 404 || status === 500) expect(screen.getByText(String(status), { exact: true })).toBeVisible()
    expect(screen.queryByTestId('console-tenant-quota-summary')).not.toBeInTheDocument()
    expect(screen.queryByTestId('console-tenant-inventory-summary')).not.toBeInTheDocument()
    if (status === 403) expect(screen.getByText(copy.noAccess.description)).toBeVisible()
    if (status === 403 || status === 401) expect(screen.queryByRole('button')).not.toBeInTheDocument()
    else {
      const retry = screen.getByRole('button', { name: copy.error.retry })
      fireEvent.click(retry)
      expect(state.context.reloadWorkspaces).toHaveBeenCalled()
    }
    assertLinks()
  }
})

test.each(['es', 'en'] as const)('a tenant switch hides previous summaries during loading, failure and unresolved selection in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  const view = render(<Overview />)
  const previous = screen.getByTestId('console-tenant-quota-summary')
  expect(within(previous).getByRole('button', { name: copy.quota.disclosure })).toBeVisible()
  state.context.loading = true
  view.rerender(<Overview />)
  expect(screen.getByRole('status', { name: copy.loading.quota })).toBeVisible()
  expect(screen.queryByTestId('console-tenant-quota-summary')).not.toBeInTheDocument()
  expect(screen.queryByTestId('console-tenant-inventory-summary')).not.toBeInTheDocument()
  state.context.loading = false
  state.context.error = { status: 500 }
  view.rerender(<Overview />)
  expect(screen.getByRole('heading', { name: copy.error.title })).toBeVisible()
  expect(screen.queryByTestId('console-tenant-quota-summary')).not.toBeInTheDocument()
  expect(screen.queryByTestId('console-tenant-inventory-summary')).not.toBeInTheDocument()
  state.context.error = null
  state.context.activeTenantId = 'synthetic-unavailable'
  view.rerender(<Overview />)
  expect(screen.queryByTestId('console-tenant-quota-summary')).not.toBeInTheDocument()
  expect(screen.queryByTestId('console-tenant-inventory-summary')).not.toBeInTheDocument()
  expect(screen.getByRole('heading', { name: copy.empty.tenant.title })).toBeVisible()
  assertLinks()
})

test.each(['es', 'en'] as const)('formats backend count and bytes units without redundant suffixes and warns at the limit in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  state.context.tenants = [{ ...overviewTenant, quotaProfile: { limits: [
    { metricKey: 'max_workspaces', scope: 'tenant', used: 3, limit: 3, remaining: 0, unit: 'count' },
    { metricKey: 'max_storage_bytes', scope: 'tenant', used: 5368709120, limit: 5368709120, remaining: 0, unit: 'bytes' },
  ] } }]
  render(<Overview />)
  fireEvent.click(screen.getByRole('button', { name: copy.quota.disclosure }))
  const meters = screen.getAllByRole('meter')
  expect(meters).toHaveLength(2)
  for (const meter of meters) {
    expect(meter).toHaveAttribute('data-level', 'warning')
    expect(meter).toHaveAttribute('aria-valuenow', '100')
    expect(meter.getAttribute('aria-valuetext')).not.toMatch(/count|bytes/)
  }
  expect(meters[0]).toHaveAttribute('aria-valuetext', expect.stringContaining('3 / 3'))
  expect(meters[1]).toHaveAttribute('aria-valuetext', expect.stringContaining('5.0 GB / 5.0 GB'))
})
