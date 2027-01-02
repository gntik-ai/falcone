import { useEffect, useId, useReducer, useRef, useState } from 'react'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Field, FieldLabel, Input, Text } from '@gntik-ai/ui'
import { amountText, formatAmount } from './amounts'
import { readPrices, savePrices, type Price, type Prices } from './api'
import { useCopy } from './copy'
import { errorKey, failureOf } from './failure'
import { PriceAmountError, equalEntries, mergePrices, ownEntries, priceKey, rates, sameList, saveReducer, type Draft } from './priceDraft'

export function PriceEditor({ workspaceId, prices, models, onRead }: { workspaceId: string; prices: Prices; models: Price[]; onRead: (prices: Prices) => void }) {
  const { t, i18n } = useCopy()
  const id = useId()
  const [baseline, setBaseline] = useState(prices)
  const [currency, setCurrency] = useState(prices.currency ?? prices.catalogCurrency)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [removed, setRemoved] = useState<Set<string>>(new Set())
  const [state, dispatch] = useReducer(saveReducer, 'none')
  const [message, setMessage] = useState('')
  const [conflict, setConflict] = useState<Prices | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [currencyAcknowledgement, setCurrencyAcknowledgement] = useState(false)
  const [fieldError, setFieldError] = useState<PriceAmountError | 'currency' | null>(null)
  const [freePrices, setFreePrices] = useState<string[]>([])
  const [replaced, setReplaced] = useState(false)
  const sending = useRef(false)
  useEffect(() => {
    // The parent receives the settled list only after save reconciliation finishes.
    if (sending.current || sameList(baseline, prices) || conflict) return
    if (!Object.keys(drafts).length && !removed.size) {
      setBaseline(prices); setCurrency(prices.currency ?? prices.catalogCurrency)
    } else { setReplaced(false); setConflict(prices); setConfirm(false) }
  }, [baseline, prices, drafts, removed, conflict])
  const trigger = useRef<HTMLElement | null>(null)
  const code = baseline.currency ?? currency.trim().toUpperCase()
  const button = (label: string, action: () => void, disabled = false) => <Button type="button" variant="secondary" size="md" disabled={disabled} loading={false} iconOnly={false} icon={undefined} trailingIcon={undefined} onClick={action}>{label}</Button>
  async function save(confirmed = false) {
    if (sending.current) return
    dispatch('none'); setMessage(''); setConflict(null); setFieldError(null); setReplaced(false)
    let entries: Price[]
    try { entries = mergePrices(baseline, models, drafts, removed, code, i18n.language) }
    catch (error) { if (error instanceof PriceAmountError) setFieldError(error); setMessage(t('validation.amount')); return }
    if (equalEntries(entries, ownEntries(baseline))) { setMessage(t(!baseline.currency && code !== baseline.catalogCurrency ? 'prices.needPrices' : 'prices.unchanged')); return }
    if (!/^[A-Z]{3}$/.test(code)) { setFieldError('currency'); setMessage(t('validation.currency')); return }
    const free = entries.flatMap((entry) => {
      const previous = ownEntries(baseline).find((own) => priceKey(own) === priceKey(entry))
      return rates.flatMap((rate, index) => entry[rate] === 0 && previous?.[rate] !== 0
        ? [t('prices.freeEntry', { model: entry.model, provider: entry.providerType, price: t(`prices.${['input', 'output', 'cacheRead', 'cacheWrite'][index]}`) })] : [])
    })
    setFreePrices(free)
    if (!confirmed && (!baseline.currency || currencyAcknowledgement || free.length > 0 || removed.size > 0)) { trigger.current = document.activeElement as HTMLElement; setConfirm(true); return }
    setConfirm(false)
    sending.current = true; dispatch('sending')
    let settled: Prices | undefined
    try {
      const fresh = await readPrices(workspaceId)
      settled = fresh
      if (!sameList(baseline, fresh)) { setConflict(fresh); dispatch('none'); return }
      let saved
      try { saved = await savePrices(workspaceId, code, entries) }
      catch (cause) {
        const failure = failureOf(cause)
        const refused = failure.status !== undefined && failure.status >= 400 && failure.status < 500
        dispatch(refused ? 'refused' : 'unknown')
        setMessage(t(refused ? errorKey(failure) : 'prices.unknown'))
        try {
          const next = await readPrices(workspaceId); settled = next
          if (!sameList(baseline, next)) setConflict(next)
          if (!refused && next.currency === code && equalEntries(ownEntries(next), entries)) {
            setCurrencyAcknowledgement(false); setMessage(t('prices.recovered')); setBaseline(next); setDrafts({}); setRemoved(new Set()); setConflict(null)
          } else if (!refused) setMessage(t('prices.notCurrent'))
        } catch { /* Keep the PUT outcome when reconciliation is unavailable. */ }
        return
      }
      setCurrencyAcknowledgement(false); dispatch('saved'); setMessage(t('prices.saved')); setDrafts({}); setRemoved(new Set())
      const committed: Prices = { ...baseline, currency: code, activeList: saved, entries: [...baseline.entries.filter((entry) => entry.source === 'platform' && code === baseline.catalogCurrency && !entries.some((own) => priceKey(own) === priceKey(entry))), ...entries.map((entry) => ({ ...entry, source: 'workspace' }))] }
      setBaseline(committed); settled = committed
      try {
        const next = await readPrices(workspaceId); settled = next
        if (next.activeList?.priceListId !== saved.priceListId) { setReplaced(true); setConflict(next) }
        else setBaseline(next)
      } catch { setMessage(t('prices.savedRefreshFailed')) }
    } catch (cause) { dispatch('none'); setMessage(t(errorKey(failureOf(cause)))) }
    finally { sending.current = false; if (settled) onRead(settled) }
  }
  return <form className="min-w-0 space-y-4" onSubmit={(event) => { event.preventDefault(); void save() }} data-testid="ai-price-form">
    <Text as="p" variant="supporting">{t('prices.prospective')}</Text>
    <Field invalid={fieldError === 'currency'} disabled={false}><FieldLabel htmlFor={`${id}-currency`}>{t('spending.currency')}</FieldLabel><Input id={`${id}-currency`} aria-invalid={fieldError === 'currency'} aria-describedby={`${id}-currency-help${fieldError === 'currency' ? ` ${id}-currency-error` : ''}`} value={prices.currency ?? baseline.currency ?? currency} readOnly={prices.currency !== null || baseline.currency !== null || state === 'sending'} onChange={(event) => setCurrency(event.target.value)} /><Text as="p" variant="supporting" id={`${id}-currency-help`}>{t(prices.currency || baseline.currency ? 'prices.currencyLocked' : 'spending.currencyHelp')}</Text>{fieldError === 'currency' && <p id={`${id}-currency-error`}>{t('validation.currency')}</p>}</Field>
    {models.map((model, index) => {
      const key = priceKey(model)
      const base = baseline.entries.find((entry) => priceKey(entry) === key && (entry.source !== 'platform' || code === baseline.catalogCurrency))
      const field = (rate: typeof rates[number], n: number) => <Field key={rate} invalid={fieldError instanceof PriceAmountError && fieldError.key === key && fieldError.rate === rate} disabled={false} className="min-w-0"><FieldLabel htmlFor={`${id}-${index}-${n}`}>{t(`prices.${['input', 'output', 'cacheRead', 'cacheWrite'][n]}`)}</FieldLabel>
        <Input id={`${id}-${index}-${n}`} inputMode="decimal" disabled={removed.has(key)} aria-invalid={fieldError instanceof PriceAmountError && fieldError.key === key && fieldError.rate === rate} aria-describedby={fieldError instanceof PriceAmountError && fieldError.key === key && fieldError.rate === rate ? `${id}-${index}-${n}-error` : undefined} value={removed.has(key) ? '' : drafts[key]?.[rate] ?? (base?.[rate] == null ? '' : amountText(String(base[rate]), i18n.language))} onChange={(event) => { const value = event.target.value; setDrafts((old) => ({ ...old, [key]: { ...old[key], [rate]: value } })); setRemoved((old) => new Set([...old].filter((item) => item !== key))) }} />{fieldError instanceof PriceAmountError && fieldError.key === key && fieldError.rate === rate && <p id={`${id}-${index}-${n}-error`}>{t('prices.fieldError', { model: model.model, price: t(`prices.${['input', 'output', 'cacheRead', 'cacheWrite'][n]}`) })}</p>}</Field>
      return <fieldset key={key} disabled={state === 'sending'} className="min-w-0 space-y-2"><legend className="max-w-full wrap-anywhere">{t('prices.namedModel', { model: model.model, provider: model.providerType })}</legend>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">{rates.slice(0, 2).map(field)}</div>
        <details open={fieldError instanceof PriceAmountError && fieldError.key === key && rates.slice(2).includes(fieldError.rate) ? true : undefined}><summary>{t('prices.cache')}</summary><Text as="p" variant="supporting">{t('prices.cacheHelp')}</Text>{rates.slice(2).map((rate, n) => field(rate, n + 2))}</details>
        {ownEntries(baseline).some((entry) => priceKey(entry) === key) && button(t(removed.has(key) ? 'prices.undoReset' : 'prices.reset'), () => { if (removed.has(key)) { setRemoved((old) => new Set([...old].filter((item) => item !== key))); return }; setRemoved((old) => new Set([...old, key])); setDrafts((old) => { const next = { ...old }; delete next[key]; return next }) })}
        {removed.has(key) && <Text as="p" variant="supporting">{t('prices.resetWarning')}</Text>}
      </fieldset>
    })}
    {message && <p role="status">{message}</p>}
    {conflict && <div role="alert" className="space-y-2"><p>{t(replaced ? 'prices.replaced' : 'prices.conflict')}</p>
      {[baseline, conflict].map((list, index) => <div key={index}><p>{t('prices.listCurrency', { label: t(index ? 'prices.current' : replaced ? 'prices.savedList' : 'prices.previous'), currency: list.currency ?? list.catalogCurrency })}</p>{models.map((model) => {
        const entry = list.entries.find((entry) => priceKey(entry) === priceKey(model))
        return <p key={priceKey(model)}>{t('prices.compareLine', { provider: model.providerType, model: model.model, prices: entry ? rates.map((rate, index) => t('prices.labelValue', { label: t(`prices.${['input', 'output', 'cacheRead', 'cacheWrite'][index]}`), value: entry[rate] == null ? t('prices.cacheHelp') : formatAmount(entry[rate]!, list.currency ?? list.catalogCurrency, i18n.language) })).join(' / ') : t('prices.missing') })}</p>
      })}</div>)}
      {button(t('prices.accept'), () => { if (!replaced && conflict.currency && conflict.currency !== code) { setMessage(t('prices.newCurrency')); setCurrencyAcknowledgement(true) }; setRemoved((old) => new Set([...old].filter((key) => ownEntries(conflict).some((entry) => priceKey(entry) === key)))); setReplaced(false); setBaseline(conflict); setCurrency(conflict.currency ?? conflict.catalogCurrency); setConflict(null) })}
    </div>}
    <Button type="submit" variant="primary" size="md" disabled={state === 'sending' || conflict !== null} loading={state === 'sending'} iconOnly={false} icon={undefined} trailingIcon={undefined}>{t('prices.save')}</Button>
    {confirm && <AlertDialog open={true} onOpenChange={(open) => { if (!open) setConfirm(false) }}><AlertDialogContent size="md" aria-modal="true" container={undefined} initialFocus={undefined} finalFocus={() => trigger.current}>
      <AlertDialogHeader tone="warning" icon={undefined}><AlertDialogTitle>{t('prices.confirmTitle')}</AlertDialogTitle><AlertDialogDescription>
        {!baseline.currency && t('prices.confirmCurrency', { currency: code })} {baseline.currency && currencyAcknowledgement && t('prices.confirmFixedCurrency', { currency: code })} {!baseline.currency && code !== baseline.catalogCurrency && t('prices.foreignCurrency')} {freePrices.length > 0 && <span>{t('prices.confirmFree')} {freePrices.join('; ')}</span>} {removed.size > 0 && t('prices.resetWarning')}
      </AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t('connections.cancel')}</AlertDialogCancel>{button(t('prices.confirm'), () => { void save(true) })}</AlertDialogFooter>
    </AlertDialogContent></AlertDialog>}
  </form>
}
