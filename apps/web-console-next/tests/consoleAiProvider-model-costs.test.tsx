import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { ModelCosts } from '../src/pages/consoleAiProvider/ModelCosts'
import { Spending } from '../src/pages/consoleAiProvider/Spending'
import { changeLocale } from '../src/i18n'
import { login } from './shell-support'
import en from '../src/locales/en/pages.console-ai-provider-page.json'
import es from '../src/locales/es/pages.console-ai-provider-page.json'

const originalTimeZone = process.env.TZ
beforeAll(() => { process.env.TZ = 'America/Los_Angeles' })
afterAll(() => { if (originalTimeZone === undefined) delete process.env.TZ; else process.env.TZ = originalTimeZone })

test.each([['en', en, '0.000003 USD'], ['es', es, '0,000003 USD']] as const)('uses the same exact summary for table and total in %s, across UTC years', async (locale, copy, total) => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-01-01T00:30:00Z'))
  login(); await changeLocale(locale)
  const periods: string[][] = []
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    const url = new URL(String(input), 'https://example.test')
    if (url.pathname.endsWith('/budget')) return Response.json(null)
    if (url.pathname.endsWith('/prices')) return Response.json({ currency: 'USD', catalogCurrency: 'USD', entries: [] })
    if (url.pathname.endsWith('/ledger')) return Response.json({ items: [], nextCursor: null })
    expect(url.searchParams.get('groupBy')).toBe('model')
    periods.push([url.searchParams.get('from')!, url.searchParams.get('to')!])
    return Response.json({ items: [
      { model: 'one', requests: 12345, promptTokens: 20000, completionTokens: 30000, costMicros: { USD: '1' } },
      { model: 'two', requests: 1, promptTokens: 3, completionTokens: 4, costMicros: { USD: '2' } },
      { model: 'unpriced', requests: 1, promptTokens: 5, completionTokens: 6, costMicros: {} },
    ] })
  }))
  render(<Spending workspaceId="w" writable={false} onLimitChange={() => {}} />)
  expect(await screen.findByTestId('ai-spending-spent')).toHaveTextContent(total)
  const table = await screen.findByRole('table')
  expect(within(table).getByText('unpriced').closest('tr')).toHaveTextContent(copy.prices.missing)
  expect(within(table).getByText(new Intl.NumberFormat(locale).format(12345))).toBeVisible()
  const months = screen.getByRole('combobox', { name: copy.spending.month })
  expect(within(months).getAllByRole('option').map((option) => (option as HTMLOptionElement).value)).toEqual(['2027-01', '2026-12', '2026-11', '2026-10', '2026-09', '2026-08'].map((month) => `${month}-01T00:00:00.000Z`))
  expect(periods[0]).toEqual(['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'])
  fireEvent.change(months, { target: { value: '2026-12-01T00:00:00.000Z' } })
  await waitFor(() => expect(periods.at(-1)).toEqual(['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']))
  await screen.findByRole('heading', { name: /2026/ })
  expect(within(screen.getByTestId('ai-spending')).getByRole('region', { name: /2026/ })).toHaveAccessibleName(/2026/)
  expect(screen.getByRole('table').querySelector('caption')).toHaveTextContent('2026')
})

test.each(['en', 'es'] as const)('flags mixed models across ledger pages without changing summary amounts in %s', async (locale) => {
  login(); await changeLocale(locale)
  const copy = locale === 'en' ? en : es
  const pages: URL[] = []
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    const url = new URL(String(input), 'https://example.test')
    if (url.pathname.endsWith('/budget')) return Response.json(null)
    if (url.pathname.endsWith('/prices')) return Response.json({ currency: 'USD', catalogCurrency: 'USD', entries: [] })
    if (url.pathname.endsWith('/ledger')) {
      pages.push(url)
      return Response.json(url.searchParams.has('cursor')
        ? { items: [{ model: 'mixed', status: 'succeeded', costMicros: null }], nextCursor: null }
        : { items: [{ model: 'mixed', status: 'succeeded', costMicros: '1' }, { model: 'priced', status: 'budget_refused', costMicros: null }], nextCursor: 'next' })
    }
    return Response.json({ items: ['mixed', 'priced'].map((model) => ({ model, costMicros: { USD: '1' } })) })
  }))
  render(<Spending workspaceId="w" writable={false} onLimitChange={() => {}} />)
  await screen.findByText(copy.spending.partiallyUnpriced)
  expect(screen.getByText('mixed').closest('tr')).toHaveTextContent(copy.spending.partiallyUnpriced)
  expect(screen.getByText('priced').closest('tr')).not.toHaveTextContent(copy.spending.partiallyUnpriced)
  expect(screen.getByTestId('ai-spending-spent')).toHaveTextContent(locale === 'en' ? '0.000002 USD' : '0,000002 USD')
  expect(pages).toHaveLength(2)
  expect(pages[0].searchParams.get('limit')).toBe('500')
  expect(pages[1].searchParams.get('cursor')).toBe('next')
  expect(pages[1].searchParams.get('from')).toBe(pages[0].searchParams.get('from'))
  expect(pages[1].searchParams.get('to')).toBe(pages[0].searchParams.get('to'))
})

test('ledger failure keeps the summary table and explains incomplete costs', async () => {
  login(); await changeLocale('en')
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    const url = String(input)
    if (url.includes('/ledger?')) throw new TypeError('unavailable')
    if (url.endsWith('/budget')) return Response.json(null)
    if (url.endsWith('/prices')) return Response.json({ currency: 'USD', catalogCurrency: 'USD', entries: [] })
    return Response.json({ items: [{ model: 'mixed', costMicros: { USD: '1' } }] })
  }))
  render(<Spending workspaceId="w" writable={false} onLimitChange={() => {}} />)
  expect(await screen.findByText(en.spending.ledgerUnavailable)).toBeVisible()
  expect(screen.getByRole('table')).toHaveTextContent('mixed')
  expect(screen.getByTestId('ai-spending-spent')).toHaveTextContent('0.000001 USD')
})

test.each(['unmount', 'month', 'summary'])('aborts the previous ledger walk on %s and never follows its cursor', async (change) => {
  login(); await changeLocale('en')
  const signals: AbortSignal[] = []
  const reads: string[] = []
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn((input, init: RequestInit) => {
    reads.push(String(input)); signals.push(init.signal as AbortSignal)
    if (reads.length === 1) return new Promise<Response>((resolve) => { finish = resolve })
    return Promise.resolve(Response.json({ items: [], nextCursor: null }))
  }))
  const props = { workspaceId: 'w', month: 'January', period: '2027-01-01T00:00:00.000Z', summary: { items: [] } }
  const view = render(<ModelCosts {...props} />)
  await waitFor(() => expect(reads).toHaveLength(1))
  if (change === 'unmount') view.unmount()
  else view.rerender(<ModelCosts {...props} {...(change === 'month' ? { period: '2026-12-01T00:00:00.000Z' } : { summary: { items: [] } })} />)
  expect(signals[0].aborted).toBe(true)
  await act(async () => { finish(Response.json({ items: [], nextCursor: 'old-next' })) })
  expect(reads.some((url) => url.includes('cursor='))).toBe(false)
  expect(reads).toHaveLength(change === 'unmount' ? 1 : 2)
})

test.each([['en', en], ['es', es]] as const)('caps a ledger walk at twenty pages and reports incomplete results in %s', async (locale, copy) => {
  login(); await changeLocale(locale)
  let pages = 0
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [{ model: 'mixed', status: 'succeeded', costMicros: null }], nextCursor: `page-${++pages}` })))
  render(<ModelCosts workspaceId="w" month="January" period="2027-01-01T00:00:00.000Z" summary={{ items: [{ model: 'mixed', costMicros: { USD: '1' } }] }} />)
  expect(await screen.findByText(copy.spending.ledgerIncomplete)).toBeVisible()
  expect(pages).toBe(20)
  expect(screen.getByText(copy.spending.partiallyUnpriced)).toBeVisible()
})
