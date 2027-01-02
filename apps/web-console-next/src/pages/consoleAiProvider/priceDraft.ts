import { parseAmount } from './amounts'
import type { Price, Prices } from './api'

export const rates = ['input_micros_per_mtok', 'output_micros_per_mtok', 'cache_read_micros_per_mtok', 'cache_write_micros_per_mtok'] as const
export type Rate = typeof rates[number]
export type Draft = Partial<Record<Rate, string>>
export const priceKey = (price: Pick<Price, 'providerType' | 'model' | 'mode'>) => JSON.stringify([price.providerType, price.model, price.mode])
export const sameList = (a: Prices, b: Prices) => a.currency === b.currency && a.activeList?.priceListId === b.activeList?.priceListId
export const ownEntries = (list: Prices) => list.activeList?.entries ?? []
export class PriceAmountError extends Error {
  constructor(public key: string, public rate: Rate) { super('amount') }
}
export function mergePrices(list: Prices, models: Price[], drafts: Record<string, Draft>, removed: Set<string>, currency: string, locale: string) {
  const entries = ownEntries(list).filter((entry) => !removed.has(priceKey(entry))).map((entry) => ({ ...entry }))
  for (const model of models) {
    const key = priceKey(model), draft = drafts[key]
    if (!draft) continue
    const base = list.entries.find((entry) => priceKey(entry) === key && (entry.source !== 'platform' || currency === list.catalogCurrency))
    const clearedCache = rates.slice(2).some((rate) => draft[rate] === '' && base?.[rate] != null)
    if (!base && !Object.values(draft).some((value) => value !== '') && (!clearedCache || rates.every((rate) => draft[rate] === ''))) continue
    const next: Price = { providerType: model.providerType, model: model.model, mode: 'sync', input_micros_per_mtok: 0, output_micros_per_mtok: 0 }
    for (const [index, rate] of rates.entries()) {
      const typed = draft[rate]
      if (typed !== undefined && typed !== '' && parseAmount(typed, locale) === null) throw new PriceAmountError(key, rate)
      const value = typed === undefined ? base?.[rate] ?? null : typed === '' && index >= 2 ? null : parseAmount(typed, locale)
      if (value === null && index < 2 || value !== null && BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) throw new PriceAmountError(key, rate)
      if (rate === 'input_micros_per_mtok' || rate === 'output_micros_per_mtok') next[rate] = Number(value)
      else next[rate] = value === null ? null : Number(value)
    }
    const old = entries.findIndex((entry) => priceKey(entry) === key)
    if (old < 0 && base && rates.every((rate) => (next[rate] ?? null) === (base[rate] ?? null))) continue
    if (old < 0) entries.push(next); else entries[old] = next
  }
  return entries
}
export type SaveState = 'none' | 'sending' | 'refused' | 'unknown' | 'saved'
export function saveReducer(_state: SaveState, next: SaveState): SaveState { return next }
export const equalEntries = (a: Price[], b: Price[]) => {
  const canonical = (entries: Price[]) => JSON.stringify(entries.map((entry) => [priceKey(entry), ...rates.map((rate) => entry[rate] ?? null)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
  return canonical(a) === canonical(b)
}
