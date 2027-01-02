import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Alert, Button, Field, FieldLabel, Heading, Input, Text } from '@gntik-ai/ui'
import { amountText, formatAmount, monthBounds, parseAmount } from './amounts'
import { readBudget, readPrices, readSummary, removeBudget, saveBudget, type Budget, type Summary } from './api'
import { useCopy } from './copy'
import { errorKey, failureOf, type Failure } from './failure'
import { focusRing } from './ProviderForm'
import { ModelCosts } from './ModelCosts'
import { SectionState } from './SectionState'

interface Data { budget: Budget | null; currency: string | null; defaultCurrency: string; spent: Record<string, bigint>; end: Date; summary: Summary }

async function readSpending(workspaceId: string, month: Date): Promise<Data> {
  const { from, to } = monthBounds(month)
  const [budget, prices, summary] = await Promise.all([readBudget(workspaceId), readPrices(workspaceId), readSummary(workspaceId, from, to)])
  const spent: Record<string, bigint> = {}
  for (const item of summary.items) {
    for (const [currency, micros] of Object.entries(item.costMicros ?? {})) spent[currency] = (spent[currency] ?? 0n) + BigInt(micros)
  }
  return { budget, currency: prices.currency, defaultCurrency: prices.catalogCurrency, spent, end: to, summary }
}

function LimitForm({ workspaceId, data, onChanged }: { workspaceId: string; data: Data; onChanged: (done: 'saved' | 'removed') => void }) {
  const { t, i18n } = useCopy()
  const id = useId()
  const [currency, setCurrency] = useState(data.budget?.currency ?? data.currency ?? data.defaultCurrency)
  useEffect(() => { if (data.currency) setCurrency(data.currency) }, [data.currency])
  const [amount, setAmount] = useState(data.budget ? amountText(data.budget.limitMicros, i18n.language) : '')
  const [errors, setErrors] = useState<{ currency?: string; amount?: string }>({})
  const [failure, setFailure] = useState<Failure | null>(null)
  const [pending, setPending] = useState<'save' | 'remove' | null>(null)
  const sending = useRef(false)

  async function send(kind: 'save' | 'remove', action: () => Promise<unknown>) {
    if (sending.current) return
    sending.current = true
    setPending(kind)
    setFailure(null)
    try {
      await action()
      if (kind === 'remove') setAmount('')
      onChanged(kind === 'save' ? 'saved' : 'removed')
    } catch (cause) {
      setFailure(failureOf(cause))
    } finally {
      sending.current = false
      setPending(null)
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    const limitMicros = parseAmount(amount, i18n.language)
    const code = currency.trim().toUpperCase()
    const invalid = {
      currency: /^[A-Z]{3}$/.test(code) ? undefined : t('validation.currency'),
      amount: limitMicros === null ? t('validation.amount') : undefined,
    }
    setErrors(invalid)
    if (limitMicros !== null && !invalid.currency) void send('save', () => saveBudget(workspaceId, { currency: code, limitMicros }))
  }
  const field = (name: 'currency' | 'amount', value: string, change: (value: string) => void, readOnly: boolean, help?: string) =>
    <Field invalid={Boolean(errors[name])} disabled={false} className="min-w-0">
      <FieldLabel htmlFor={`${id}-${name}`}>{t(`spending.${name}`)}</FieldLabel>
      <Input id={`${id}-${name}`} type="text" size="md" inputMode={name === 'amount' ? 'decimal' : 'text'} autoComplete="off" value={value} readOnly={readOnly || pending !== null}
        invalid={Boolean(errors[name])} aria-invalid={errors[name] ? true : undefined} aria-describedby={[help ? `${id}-${name}-help` : null, errors[name] ? `${id}-${name}-error` : null].filter(Boolean).join(' ') || undefined}
        className={`w-full min-w-0 ${focusRing}`} onChange={(event) => { setErrors({}); change(event.target.value) }} />
      {help && <Text as="span" variant="supporting" tone="muted" id={`${id}-${name}-help`}>{help}</Text>}
      {errors[name] && <Text as="p" variant="body" tone="destructive" id={`${id}-${name}-error`} role="alert">{errors[name]}</Text>}
    </Field>

  return <form onSubmit={submit} noValidate className="min-w-0 space-y-4" data-testid="ai-limit-form">
    {field('currency', currency, setCurrency, data.currency !== null, data.currency !== null ? t('spending.currencyLocked') : t('spending.currencyHelp'))}
    {field('amount', amount, setAmount, false, t('spending.amountHelp'))}
    {failure && <Alert tone="destructive" role="alert" title={t('spending.notSaved')} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t(errorKey(failure))} />}
    <div className="flex min-w-0 flex-wrap gap-2">
      <Button type="submit" variant="primary" size="md" loading={pending === 'save'} disabled={pending !== null} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focusRing}>{t('spending.save')}</Button>
      {data.budget && <Button type="button" variant="secondary" size="md" loading={pending === 'remove'} disabled={pending !== null} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focusRing}
        onClick={() => { setErrors({}); void send('remove', () => removeBudget(workspaceId)) }}>{t('spending.remove')}</Button>}
    </div>
  </form>
}

export function Spending({ workspaceId, writable, onLimitChange, revision = 0, fixedCurrency }: { workspaceId: string; writable: boolean; onLimitChange: () => void; revision?: number; fixedCurrency?: string | null }) {
  const { t, i18n } = useCopy()
  const heading = useId()
  const [month, setMonth] = useState(() => monthBounds().from.toISOString())
  const months = Array.from({ length: 6 }, (_, index) => { const now = new Date(); return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1)) })
  const monthName = new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(month))
  const [data, setData] = useState<Data | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [done, setDone] = useState<'saved' | 'removed' | null>(null)
  const request = useRef(0)
  const load = useCallback(() => {
    const mine = ++request.current
    setFailure(null)
    readSpending(workspaceId, new Date(month)).then(
      (next) => { if (request.current === mine) setData(next) },
      (cause: unknown) => { if (request.current === mine) setFailure(failureOf(cause)) })
  }, [workspaceId, month])
  useEffect(() => { load(); return () => { request.current += 1 } }, [load, revision])

  const currencies = data ? Object.keys(data.spent) : []
  const fallback = data ? data.budget?.currency ?? fixedCurrency ?? data.currency ?? data.defaultCurrency : ''
  const spent = data ? (currencies.length ? currencies : [fallback]).map((currency) => formatAmount(String(data.spent[currency] ?? 0n), currency, i18n.language)).join(' · ') : ''
  const end = data ? new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }).format(data.end) : ''
  const row = (name: string, value: string) => <div className="flex min-w-0 flex-wrap gap-x-2" data-testid={`ai-spending-${name}`}>
    <dt><Text as="span" variant="body" tone="muted">{t(`spending.${name}`)}</Text></dt><dd><Text as="span" variant="body">{value}</Text></dd>
  </div>

  return <section aria-labelledby={heading} className="min-w-0 max-w-2xl space-y-4" data-testid="ai-spending">
    <Heading level={2} size="md" tone="default" id={heading}>{t('spending.monthTitle', { month: monthName })}</Heading>
    <Field invalid={false} disabled={false} className="min-w-0">
      <FieldLabel htmlFor={`${heading}-month`}>{t('spending.month')}</FieldLabel>
      <select id={`${heading}-month`} value={month} className={`max-w-full rounded-md border border-border bg-card px-3 py-2 text-foreground ${focusRing}`}
        onChange={(event) => { setData(null); setMonth(event.target.value) }}>
        {months.map((date) => <option key={date.toISOString()} value={date.toISOString()}>
          {new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date)}
        </option>)}
      </select>
    </Field>
    <SectionState loading={!data && !failure} failure={failure} onRetry={load} />
    {data && <>
      <dl className="min-w-0 space-y-1">
        {row('spent', spent)}
        {row('limit', data.budget ? formatAmount(data.budget.limitMicros, data.budget.currency, i18n.language) : t('spending.noLimit'))}
        {row('monthEnds', `${end} UTC`)}
      </dl>
      <ModelCosts summary={data.summary} month={monthName} workspaceId={workspaceId} period={month} />
      {data.budget && BigInt(data.budget.limitMicros) === 0n && <Text as="p" variant="body">{t('spending.zeroLimit')}</Text>}
      <Text as="p" variant="supporting" tone="muted">{t('spending.checkedBefore')}</Text>
      {writable && <LimitForm workspaceId={workspaceId} data={fixedCurrency ? { ...data, currency: fixedCurrency } : data} onChanged={(next) => { setDone(next); load(); onLimitChange() }} />}
      <div aria-live="polite">{done && <Alert tone="success" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t(`spending.${done}`)} />}</div>
    </>}
  </section>
}
