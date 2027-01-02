import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@gntik-ai/ui'
import { useEffect, useState } from 'react'
import { readUnpricedModels, type Summary } from './api'
import { formatAmount, monthBounds } from './amounts'
import { useCopy } from './copy'

export function ModelCosts({ summary, month, workspaceId, period }: { summary: Summary; month: string; workspaceId: string; period: string }) {
  const { t, i18n } = useCopy()
  const [unpriced, setUnpriced] = useState<Set<string> | null>(null)
  const [ledgerFailed, setLedgerFailed] = useState(false)
  const [incomplete, setIncomplete] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setUnpriced(null); setLedgerFailed(false); setIncomplete(false)
    const { from, to } = monthBounds(new Date(period))
    readUnpricedModels(workspaceId, from, to, controller.signal).then(
      (result) => { if (!controller.signal.aborted) { setUnpriced(result.models); setIncomplete(result.incomplete) } },
      () => { if (!controller.signal.aborted) setLedgerFailed(true) })
    return () => { controller.abort() }
  }, [workspaceId, period, summary])
  const title = t('spending.modelTitle', { month })
  const count = (value: number | undefined) => value == null ? '—' : new Intl.NumberFormat(i18n.language).format(value)
  return <div role="region" aria-label={title} className="min-w-0"><Table aria-label={title} containerLabel={title} density="comfortable" stickyHeader={false}
    className="w-full" containerClassName="min-w-0 max-w-full">
    <TableCaption>{title}</TableCaption>
    <TableHeader><TableRow>
      {['model', 'calls', 'inputTokens', 'outputTokens', 'cost'].map((key) => <TableHead key={key} scope="col">{t(`spending.${key}`)}</TableHead>)}
    </TableRow></TableHeader>
    <TableBody>{summary.items.map((item, index) => <TableRow key={item.model ?? index}>
      <th scope="row" className="px-4 py-3 text-left font-medium wrap-anywhere">{item.model ?? '—'}</th>
      <TableCell>{count(item.requests)}</TableCell>
      <TableCell>{count(item.promptTokens)}</TableCell>
      <TableCell>{count(item.completionTokens)}</TableCell>
      <TableCell>{Object.entries(item.costMicros ?? {}).map(([currency, value]) => formatAmount(value, currency, i18n.language)).join(' · ') || t('prices.missing')}{item.model && unpriced?.has(item.model) && Object.keys(item.costMicros ?? {}).length > 0 && <p>{t('spending.partiallyUnpriced')}</p>}</TableCell>
    </TableRow>)}</TableBody>
  </Table>{incomplete && <p role="status">{t('spending.ledgerIncomplete')}</p>}{ledgerFailed && <p role="status">{t('spending.ledgerUnavailable')}</p>}</div>
}
