import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Badge, Heading, Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow, Text } from '@gntik-ai/ui'
import { formatAmount } from './amounts'
import { readPrices, type Connection, type Prices as PriceList } from './api'
import { useCopy } from './copy'
import { failureOf, type Failure } from './failure'
import { rates } from './priceDraft'
import { PriceEditor } from './PriceEditor'
import { SectionState } from './SectionState'

export function Prices({ workspaceId, connections, revision, writable = false, onPricesChange }: { workspaceId: string; connections: Connection[]; revision: number; writable?: boolean; onPricesChange?: (prices: PriceList) => void }) {
  const { t, i18n } = useCopy()
  const heading = useId()
  const [prices, setPrices] = useState<PriceList | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const request = useRef(0)
  const load = useCallback(() => {
    const mine = ++request.current
    setFailure(null)
    readPrices(workspaceId).then(
      (next) => { if (request.current === mine) setPrices(next) },
      (cause: unknown) => { if (request.current === mine) setFailure(failureOf(cause)) })
  }, [workspaceId])
  // Saving a limit can fix the currency, which decides the platform prices that apply.
  useEffect(() => { load(); return () => { request.current += 1 } }, [load, revision])

  // One row per provider type and model: that pair is what a price belongs to.
  const models = [...new Map(connections.flatMap((connection) => (connection.allowedModels ?? []).map((model) =>
    [JSON.stringify([connection.providerType, model]), { providerType: connection.providerType ?? '', model }] as const))).values()]
  const currency = prices?.currency ?? prices?.catalogCurrency ?? ''

  return <section aria-labelledby={heading} className="min-w-0 space-y-4" data-testid="ai-prices">
    <Heading level={2} size="md" tone="default" id={heading}>{t('prices.title')}</Heading>
    <SectionState loading={!prices && !failure} failure={failure} onRetry={load} />
    {prices && (models.length === 0 ? <Text as="p" variant="body" tone="muted">{t('prices.empty')}</Text>
      : <Table aria-label={t('prices.caption')} containerLabel={t('prices.caption')} density="comfortable" stickyHeader={false} className="w-full" containerClassName="min-w-0 max-w-full">
        <TableCaption>{t('prices.caption')}</TableCaption>
        <TableHeader><TableRow>{['model', 'provider', 'input', 'output'].map((key) => <TableHead key={key} scope="col">{t(`prices.${key}`)}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{models.map(({ providerType, model }) => {
          const price = prices.entries.find((entry) => entry.providerType === providerType && entry.model === model && entry.mode === 'sync')
          return <TableRow key={JSON.stringify([providerType, model])}>
            <th scope="row" className="px-4 py-3 text-left font-medium wrap-anywhere">{model}</th>
            <TableCell>{t(`providerTypes.${providerType}`, { defaultValue: providerType })}</TableCell>
            {price ? <>
              <TableCell>{price.source && <Text as="p" variant="supporting">{t(price.source === 'platform' ? 'prices.platform' : 'prices.own')}</Text>}{formatAmount(price.input_micros_per_mtok, currency, i18n.language)}</TableCell>
              <TableCell>{formatAmount(price.output_micros_per_mtok, currency, i18n.language)}
                <details><summary>{t('prices.cache')}</summary>{rates.slice(2).map((rate, index) => <Text key={rate} as="p" variant="supporting">{t('prices.labelValue', { label: t(`prices.${index ? 'cacheWrite' : 'cacheRead'}`), value: price[rate] == null ? t('prices.cacheHelp') : formatAmount(price[rate]!, currency, i18n.language) })}</Text>)}</details>
              </TableCell>
            </> : <TableCell colSpan={2}>
              <Badge tone="warning" variant="soft">{t('prices.missing')}</Badge>
              <Text as="p" variant="supporting">{t('prices.missingEffect')}</Text>
            </TableCell>}
          </TableRow>
        })}</TableBody>
      </Table>)}
    {prices && prices.entries.filter((entry) => entry.mode === 'batch' && models.some((model) => model.providerType === entry.providerType && model.model === entry.model)).map((entry) => <Text key={JSON.stringify([entry.providerType, entry.model])} as="p" variant="supporting">{entry.source && <Text as="span" variant="supporting">{t(entry.source === 'platform' ? 'prices.platform' : 'prices.own')}</Text>}{' '}{t('prices.batchLine', { provider: entry.providerType, model: entry.model, label: t('prices.batch'), prices: rates.map((rate, index) => t('prices.labelValue', { label: t(`prices.${['input', 'output', 'cacheRead', 'cacheWrite'][index]}`), value: entry[rate] == null ? t('prices.cacheHelp') : formatAmount(entry[rate]!, currency, i18n.language) })).join(' / ') })}</Text>)}
    {prices && writable && <PriceEditor workspaceId={workspaceId} prices={prices} models={models.map((model) => ({ ...model, mode: 'sync', input_micros_per_mtok: 0, output_micros_per_mtok: 0 }))} onRead={(next) => { setPrices(next); onPricesChange?.(next) }} />}
  </section>
}
