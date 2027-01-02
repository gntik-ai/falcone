import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { login } from './shell-support'
import { changeLocale } from '../src/i18n'
import { Prices } from '../src/pages/consoleAiProvider/Prices'
import type { Prices as List, Price } from '../src/pages/consoleAiProvider/api'
import { equalEntries, mergePrices, priceKey } from '../src/pages/consoleAiProvider/priceDraft'
import en from '../src/locales/en/pages.console-ai-provider-page.json'
import es from '../src/locales/es/pages.console-ai-provider-page.json'

const price: Price = { providerType: 'openai', model: 'one', mode: 'sync', input_micros_per_mtok: 1000000, output_micros_per_mtok: 2000000, cache_read_micros_per_mtok: 3, cache_write_micros_per_mtok: 4 }
let list: List
let puts: { currency: string; entries: Price[] }[]
let putFailure: number | 'lost' | null
let putCode: string | null
let afterWriteRead: (() => void | Promise<void>) | null
let platformAfterRemove: boolean
let storeLost: boolean
let failRead: boolean
let beforeSave: (() => void) | null
const connection = { connectionId: 'default', providerType: 'openai', allowedModels: ['one', 'two', 'three'] }
const own = (entries: Price[], currency = 'USD', id = 'a'): List => ({ currency, catalogCurrency: 'USD', activeList: { priceListId: id, currency, entries }, entries: entries.map((entry) => ({ ...entry, source: 'workspace' })) })
beforeEach(async () => {
  await changeLocale('en'); login()
  list = own([price]); puts = []; putFailure = null; putCode = null; afterWriteRead = null; storeLost = false; platformAfterRemove = false; failRead = false; beforeSave = null
  vi.stubGlobal('fetch', vi.fn(async (_input, init: RequestInit = {}) => {
    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body)); puts.push(body)
      if (!putFailure || storeLost) {
        list = own(body.entries, body.currency, 'saved')
        if (platformAfterRemove && body.entries.length === 0) list.entries = [{ ...price, source: 'platform' }]
      }
      if (putFailure === 'lost') throw new TypeError('lost')
      if (putFailure) return Response.json({ code: putCode ?? (putFailure === 409 ? 'LLM_CURRENCY_LOCKED' : 'DENIED') }, { status: putFailure })
      return Response.json(list.activeList)
    }
    if (failRead && puts.length) throw new TypeError('read failed')
    if (puts.length) await afterWriteRead?.()
    beforeSave?.(); beforeSave = null
    return Response.json(list)
  }))
})
function open(writable = true) { return render(<Prices workspaceId="w" connections={[connection]} revision={0} writable={writable} />) }
async function input() { return within(await screen.findByTestId('ai-price-form')).findAllByRole('textbox', { name: en.prices.input }) }
async function edit(value = '3') { fireEvent.change((await input())[0], { target: { value } }) }
const save = () => fireEvent.click(screen.getByRole('button', { name: en.prices.save }))
const confirm = async () => fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: en.prices.confirm }))

test('merges 1000 entries and changes only the selected provider and fields', () => {
  const entries = [price, { ...price, providerType: 'anthropic' }, { ...price, mode: 'batch' }, ...Array.from({ length: 997 }, (_, i) => ({ ...price, model: `hidden-${i}` }))]
  const result = mergePrices(own(entries), [price], { [priceKey(price)]: { input_micros_per_mtok: '0.000001' } }, new Set(), 'USD', 'en')
  expect(result).toHaveLength(1000)
  expect(result[0]).toEqual({ ...price, input_micros_per_mtok: 1 })
  expect(result.slice(1)).toEqual(entries.slice(1))
  expect(equalEntries(result, entries)).toBe(false)
})

test.each([['en', en, '0.000001'], ['es', es, '0,000001']] as const)('saves exact small amounts in %s and keeps cache prices', async (locale, copy, amount) => {
  await changeLocale(locale); open()
  fireEvent.change((await within(await screen.findByTestId('ai-price-form')).findAllByRole('textbox', { name: copy.prices.input }))[0], { target: { value: amount } })
  fireEvent.click(screen.getByRole('button', { name: copy.prices.save }))
  await screen.findByText(copy.prices.saved)
  expect(puts).toEqual([{ currency: 'USD', entries: [{ ...price, input_micros_per_mtok: 1 }] }])
})

test('conflict keeps typing and uses the new output only after accepting the baseline', async () => {
  open(); await edit()
  beforeSave = () => { list = own([{ ...price, output_micros_per_mtok: 9000000 }], 'USD', 'other') }
  save(); await screen.findByText(en.prices.conflict)
  expect(puts).toEqual([])
  expect((await input())[0]).toHaveValue('3')
  expect(screen.getByText(en.prices.previous + ' · USD')).toBeVisible()
  expect(screen.getByText(en.prices.current + ' · USD')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: en.prices.accept })); save()
  await screen.findByText(en.prices.saved)
  expect(puts[0]).toEqual({ currency: 'USD', entries: [{ ...price, input_micros_per_mtok: 3000000, output_micros_per_mtok: 9000000 }] })
})

test('another administrator fixes EUR while only input is typed; USD output is never reused', async () => {
  list = { currency: null, catalogCurrency: 'USD', activeList: null, entries: [{ ...price, source: 'platform' }] }
  open(); await edit(); save()
  beforeSave = () => { list = { currency: 'EUR', catalogCurrency: 'USD', activeList: null, entries: [] } }
  await confirm(); await screen.findByText(en.prices.conflict)
  fireEvent.click(screen.getByRole('button', { name: en.prices.accept }))
  expect((await input())[0]).toHaveValue('3')
  const form = await screen.findByTestId('ai-price-form')
  expect(within(form).getAllByRole('textbox', { name: en.prices.output })[0]).toHaveValue('')
  save(); expect(await screen.findByText(en.validation.amount)).toBeVisible(); expect(puts).toEqual([])
  fireEvent.change(within(form).getAllByRole('textbox', { name: en.prices.output })[0], { target: { value: '4' } })
  save(); expect(await screen.findByRole('alertdialog')).toHaveTextContent('The currency is already fixed as EUR.')
  await confirm(); await screen.findByText(en.prices.saved)
  expect(puts).toEqual([{ currency: 'EUR', entries: [{ providerType: 'openai', model: 'one', mode: 'sync', input_micros_per_mtok: 3000000, output_micros_per_mtok: 4000000, cache_read_micros_per_mtok: null, cache_write_micros_per_mtok: null }] }])
})

test.each([true, false])('removes only the own price after warning and cancellation, catalog available %s', async (catalog) => {
  platformAfterRemove = catalog
  open(); await input()
  fireEvent.click(screen.getByRole('button', { name: en.prices.reset })); save()
  const dialog = await screen.findByRole('alertdialog'); expect(dialog).toHaveTextContent(en.prices.resetWarning)
  fireEvent.click(within(dialog).getByRole('button', { name: en.connections.cancel })); expect(puts).toEqual([])
  save(); await confirm(); await screen.findByText(en.prices.saved)
  const row = screen.getAllByText('one')[0].closest('tr')!
  await waitFor(() => expect(row).toHaveTextContent(catalog ? en.prices.platform : en.prices.missing))
  expect(puts).toEqual([{ currency: 'USD', entries: [] }])
})

test.each([403, 409])('keeps the definite refusal %s even if the list changed', async (status) => {
  open(); await edit(); putFailure = status; storeLost = true; save()
  await screen.findByText(status === 409 ? en.errors.currencyLocked : en.errors.forbidden)
  await screen.findByText(en.prices.conflict)
  expect(screen.queryByText(en.prices.unknown)).toBeNull()
  expect(puts).toHaveLength(1)
})

test.each([true, false])('reconciles a lost response without another PUT, stored %s', async (stored) => {
  open(); await edit(); putFailure = 'lost'; storeLost = stored; save(); save()
  await screen.findByText(stored ? en.prices.recovered : en.prices.notCurrent)
  expect(puts).toHaveLength(1)
})

test('a successful PUT stays saved when refreshing fails', async () => {
  open(); await edit(); failRead = true; save()
  await screen.findByText(en.prices.savedRefreshFailed)
  expect(puts).toHaveLength(1)
})

test('currency and free prices need confirmation; cancellation sends nothing', async () => {
  list = { ...list, currency: null, activeList: null }; open(); await edit('0'); save()
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent('USD'); expect(dialog).toHaveTextContent(en.prices.confirmFree)
  expect(dialog).toHaveTextContent('openai · one: ' + en.prices.input + ' will be free (0).')
  fireEvent.click(within(dialog).getByRole('button', { name: en.connections.cancel }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(puts).toEqual([])
})

test('a viewer has no editor', async () => { open(false); await screen.findByText('one'); expect(screen.queryByTestId('ai-price-form')).toBeNull() })

test('empty drafts are unchanged and invalid cache amounts are rejected', () => {
  expect(() => mergePrices(list, [price], { [priceKey(price)]: { input_micros_per_mtok: '', output_micros_per_mtok: '' } }, new Set(), 'USD', 'en')).toThrow()
  for (const text of ['-1', 'word', '0.0000001', '0,000001']) expect(() => mergePrices(list, [price], { [priceKey(price)]: { cache_read_micros_per_mtok: text } }, new Set(), 'USD', 'en')).toThrow()
  expect(mergePrices(list, [price], { [priceKey(price)]: { input_micros_per_mtok: '3', cache_read_micros_per_mtok: '' } }, new Set(), 'USD', 'en')[0].cache_read_micros_per_mtok).toBeNull()
})

test('a refresh keeps typed prices', async () => {
  const view = open(); await edit()
  view.rerender(<Prices workspaceId="w" connections={[connection]} revision={1} writable={true} />)
  await waitFor(() => expect((screen.getAllByRole('textbox', { name: en.prices.input }))[0]).toHaveValue('3'))
})

test('the real PUT preserves 997 hidden entries, other providers and batch cache prices', async () => {
  const entries = [price, { ...price, model: 'two' }, { ...price, model: 'three' }, { ...price, providerType: 'anthropic' }, { ...price, mode: 'batch' }, ...Array.from({ length: 995 }, (_, index) => ({ ...price, model: `hidden-${index}` }))]
  list = own(entries); open(); await edit(); save(); await screen.findByText(en.prices.saved)
  expect(puts).toEqual([{ currency: 'USD', entries: [{ ...price, input_micros_per_mtok: 3000000 }, ...entries.slice(1)] }])
})

for (const changed of ['unchanged', 'list', 'currency'] as const) {
  test.each([
    [400, 'INVALID_LLM_PRICES', en.errors.invalidPrices],
    [400, 'INVALID_LLM_CURRENCY', en.errors.invalidCurrency],
    [409, 'LLM_CURRENCY_LOCKED', en.errors.currencyLocked],
    [403, 'DENIED', en.errors.forbidden],
    [422, 'UNKNOWN', en.errors.failed],
  ] as const)(`refusal %s %s stays visible after ${changed} reconciliation`, async (status, code, message) => {
    open(); await edit(); putFailure = status; putCode = code
    if (changed !== 'unchanged') afterWriteRead = () => { list = own([price], changed === 'currency' ? 'EUR' : 'USD', 'other') }
    save(); await screen.findByText(message)
    if (changed !== 'unchanged') await screen.findByText(en.prices.conflict)
    expect(screen.queryByText(en.prices.unknown)).toBeNull()
    expect(screen.getByText(message)).toBeVisible(); expect(puts).toHaveLength(1)
  })
  test(`a lost response stays unknown with ${changed} reconciliation when not stored`, async () => {
    open(); await edit(); putFailure = 'lost'
    if (changed !== 'unchanged') afterWriteRead = () => { list = own([price], changed === 'currency' ? 'EUR' : 'USD', 'other') }
    save(); await screen.findByText(en.prices.notCurrent)
    if (changed !== 'unchanged') await screen.findByText(en.prices.conflict)
    expect(puts).toHaveLength(1)
  })
  test(`a successful response stays saved with ${changed} reconciliation`, async () => {
    open(); await edit()
    if (changed !== 'unchanged') afterWriteRead = () => { list = own([price], changed === 'currency' ? 'EUR' : 'USD', 'other') }
    save(); await screen.findByText(en.prices.saved)
    if (changed !== 'unchanged') await screen.findByText(en.prices.replaced)
    expect(screen.queryByText(en.prices.conflict)).toBeNull()
    if (changed === 'unchanged') expect(screen.queryByText(en.prices.conflict)).toBeNull()
    expect(screen.queryByText(en.prices.unknown)).toBeNull(); expect(puts).toHaveLength(1)
  })
}

test('a lost response remains unknown when the reconciliation read also fails', async () => {
  open(); await edit(); putFailure = 'lost'; failRead = true; save()
  await screen.findByText(en.prices.unknown)
  expect(puts).toHaveLength(1)
})

test('a limit refresh immediately shows the fixed currency without discarding typed prices', async () => {
  list = { currency: null, catalogCurrency: 'USD', activeList: null, entries: [{ ...price, source: 'platform' }] }
  const view = open(); await edit()
  list = { currency: 'EUR', catalogCurrency: 'USD', activeList: null, entries: [] }
  view.rerender(<Prices workspaceId="w" connections={[connection]} revision={1} writable={true} />)
  await screen.findByText(en.prices.conflict)
  const form = await screen.findByTestId('ai-price-form')
  expect(within(form).getByRole('textbox', { name: en.spending.currency })).toHaveValue('EUR')
  expect(within(form).getByRole('textbox', { name: en.spending.currency })).toHaveAttribute('readonly')
  expect((await input())[0]).toHaveValue('3')
  fireEvent.click(screen.getByRole('button', { name: en.prices.accept }))
  expect(within(form).getAllByRole('textbox', { name: en.prices.output })[0]).toHaveValue('')
  expect(puts).toEqual([])
})

test('no change is distinct from changing only the currency', async () => {
  list = { currency: null, catalogCurrency: 'USD', activeList: null, entries: [] }
  open(); await input(); save(); await screen.findByText(en.prices.unchanged)
  const form = await screen.findByTestId('ai-price-form')
  fireEvent.change(within(form).getByRole('textbox', { name: en.spending.currency }), { target: { value: 'EUR' } })
  save(); await screen.findByText(en.prices.needPrices)
  expect(puts).toEqual([])
})

test('an untouched price form adopts the currency fixed by a limit refresh', async () => {
  list = { currency: null, catalogCurrency: 'USD', activeList: null, entries: [{ ...price, source: 'platform' }] }
  const view = open(); await input()
  list = { ...list, currency: 'USD' }
  view.rerender(<Prices workspaceId="w" connections={[connection]} revision={1} writable={true} />)
  await waitFor(() => expect(screen.getByRole('textbox', { name: en.spending.currency })).toHaveAttribute('readonly'))
  expect(screen.queryByText(en.prices.conflict)).toBeNull()
  await edit('5'); save(); await screen.findByText(en.prices.saved)
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

test('removal can be undone and does not confirm free prices', async () => {
  open(); await input()
  fireEvent.click(screen.getByRole('button', { name: en.prices.reset }))
  expect((await input())[0]).toBeDisabled(); expect((await input())[0]).toHaveValue('')
  save(); const dialog = await screen.findByRole('alertdialog')
  expect(dialog).not.toHaveTextContent(en.prices.confirmFree)
  fireEvent.click(within(dialog).getByRole('button', { name: en.connections.cancel }))
  fireEvent.click(screen.getByRole('button', { name: en.prices.undoReset }))
  expect((await input())[0]).toHaveValue('1'); expect((await input())[0]).toBeEnabled()
})

test('invalid cache prices open the cache fields and describe the invalid input', async () => {
  open(); await input()
  const field = screen.getAllByRole('textbox', { name: en.prices.cacheRead, hidden: true })[0]
  fireEvent.change(field, { target: { value: '-1' } }); save()
  expect(field).toHaveAttribute('aria-invalid', 'true')
  expect(field).toHaveAccessibleDescription(new RegExp('one: enter a valid amount'))
  expect(field.closest('details')).toHaveAttribute('open')
  expect(puts).toEqual([])
})

test('fixing currency with a nonzero price does not mention free prices', async () => {
  list = { currency: null, catalogCurrency: 'USD', activeList: null, entries: [{ ...price, source: 'platform' }] }
  open(); await edit('5'); save()
  expect(await screen.findByRole('alertdialog')).not.toHaveTextContent(en.prices.confirmFree)
  expect(puts).toEqual([])
})

test('fixing the proposed currency preserves the meaning of typed amounts', async () => {
  list = { currency: null, catalogCurrency: 'USD', activeList: null, entries: [{ ...price, source: 'platform' }] }
  const view = open(); await edit('5')
  list = { ...list, currency: 'USD' }
  view.rerender(<Prices workspaceId="w" connections={[connection]} revision={1} writable={true} />)
  await screen.findByText(en.prices.conflict)
  fireEvent.click(screen.getByRole('button', { name: en.prices.accept }))
  expect(screen.queryByText(en.prices.newCurrency)).toBeNull()
  save(); await screen.findByText(en.prices.saved)
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

test('accepting a baseline without the removed own price leaves the row editable', async () => {
  open(); await input()
  fireEvent.click(screen.getByRole('button', { name: en.prices.reset })); save()
  beforeSave = () => { list = own([], 'USD', 'other') }
  await confirm(); await screen.findByText(en.prices.conflict)
  fireEvent.click(screen.getByRole('button', { name: en.prices.accept }))
  expect((await input())[0]).toBeEnabled()
  await edit('5')
  expect((await input())[0]).toHaveValue('5')
  expect(puts).toEqual([])
})

test('a refresh conflict after accepting a replaced list describes unsaved drafts', async () => {
  const view = open(); await edit()
  afterWriteRead = () => { list = own([price], 'USD', 'other') }
  save(); await screen.findByText(en.prices.replaced)
  fireEvent.click(screen.getByRole('button', { name: en.prices.accept }))
  await edit('5'); afterWriteRead = null
  list = own([{ ...price, output_micros_per_mtok: 9000000 }], 'USD', 'latest')
  view.rerender(<Prices workspaceId="w" connections={[connection]} revision={1} writable={true} />)
  await screen.findByText(en.prices.conflict)
  expect(screen.queryByText(en.prices.replaced)).toBeNull()
  expect(screen.queryByText(en.prices.savedList + ' · USD')).toBeNull()
  expect((await input())[0]).toHaveValue('5')
})

test.each(['en', 'es'] as const)('leaves a reverted platform price inherited when saving another model in %s', async (locale) => {
  await changeLocale(locale)
  const two = { ...price, model: 'two' }
  list = { currency: 'USD', catalogCurrency: 'USD', entries: [price, two].map((entry) => ({ ...entry, source: 'platform' })) }
  open()
  const copy = locale === 'en' ? en : es
  const fields = await within(await screen.findByTestId('ai-price-form')).findAllByRole('textbox', { name: copy.prices.input })
  fireEvent.change(fields[0], { target: { value: '5' } })
  fireEvent.change(fields[0], { target: { value: '1' } })
  fireEvent.change(fields[1], { target: { value: '3' } })
  fireEvent.click(screen.getByRole('button', { name: copy.prices.save }))
  await screen.findByText(copy.prices.saved)
  expect(puts).toEqual([{ currency: 'USD', entries: [{ ...two, input_micros_per_mtok: 3000000 }] }])
})

test('notifies spending only once after the save has settled', async () => {
  const onPricesChange = vi.fn()
  render(<Prices workspaceId="w" connections={[connection]} revision={0} writable onPricesChange={onPricesChange} />)
  await edit(); save()
  await screen.findByText(en.prices.saved)
  await waitFor(() => expect(onPricesChange).toHaveBeenCalledTimes(1))
  expect(onPricesChange.mock.calls[0][0].activeList.priceListId).toBe('saved')
})


test.each([true, false])('keeps saved values during a delayed reconciliation with currency already fixed %s', async (fixed) => {
  if (!fixed) list = { currency: null, catalogCurrency: 'USD', activeList: null, entries: [{ ...price, source: 'platform' }] }
  let releaseRead!: () => void
  const pendingRead = new Promise<void>((resolve) => { releaseRead = resolve })
  afterWriteRead = async () => {
    await pendingRead
    list = own([{ ...price, input_micros_per_mtok: 7000000 }], 'USD', 'other')
  }
  const onPricesChange = vi.fn()
  render(<Prices workspaceId="w" connections={[connection]} revision={0} writable onPricesChange={onPricesChange} />)
  await edit(); save()
  if (!fixed) await confirm()
  await screen.findByText(en.prices.saved)
  expect((await input())[0]).toHaveValue('3')
  const currency = screen.getByRole('textbox', { name: en.spending.currency })
  expect(currency).toHaveValue('USD')
  expect(currency).toHaveAttribute('readonly')
  expect(onPricesChange).not.toHaveBeenCalled()
  await act(async () => { releaseRead(); await pendingRead })
  await screen.findByText(en.prices.replaced)
  const alert = screen.getByRole('alert')
  const saved = within(alert).getByText(en.prices.savedList + ' · USD').parentElement!
  const current = within(alert).getByText(en.prices.current + ' · USD').parentElement!
  expect(saved).toHaveTextContent('Input: 3.00 USD')
  expect(saved).not.toHaveTextContent('Input: 1.00 USD')
  expect(current).toHaveTextContent('Input: 7.00 USD')
  expect((await input())[0]).toHaveValue('3')
  expect(puts).toHaveLength(1)
  expect(onPricesChange).toHaveBeenCalledTimes(1)
})
