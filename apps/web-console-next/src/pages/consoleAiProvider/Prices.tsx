import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Badge, Heading, Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow, Text } from '@gntik-ai/ui'
import { formatAmount } from './amounts'
import { readPrices, type Connection, type Prices as PriceList } from './api'
import { useCopy } from './copy'
import { failureOf, type Failure } from './failure'
import { SectionState } from './SectionState'

export function Prices({ workspaceId, connections, revision }: { workspaceId: string; connections: Connection[]; revision: number }) {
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
              <TableCell>{formatAmount(price.input_micros_per_mtok, currency, i18n.language)}</TableCell>
              <TableCell>{formatAmount(price.output_micros_per_mtok, currency, i18n.language)}</TableCell>
            </> : <TableCell colSpan={2}>
              <Badge tone="warning" variant="soft">{t('prices.missing')}</Badge>
              <Text as="p" variant="supporting">{t('prices.missingEffect')}</Text>
            </TableCell>}
          </TableRow>
        })}</TableBody>
      </Table>)}
  </section>
}
