// Node detail for the run view (ported from the legacy RunNodeDetailPanel onto kit components).
//
// Entrada and Salida are code-blocks holding the page-computed text, capped for display only.
// A cut payload is no longer valid JSON, which is why this is not a json-viewer.
import { Link as RouterLink } from 'react-router-dom'
import type { KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge, CodeBlock, Heading, Link, ScrollArea, StatusTag, Text, VisuallyHidden } from '@gntik-ai/ui'
import { StatusTimeline, type StatusEvent } from '@gntik-ai/blocks'
import type { JsonValue } from '@in-falcone/console-api/http'
import type { ExecutionNodeDetail } from './api'
import { RunButton as Button } from './controls'
import { attemptDotTones, formatDuration, nodeStatusTones, renderCappedPayload, stepErrorCode, type NodeStatusSnapshot } from './status'

export const inspectorHeadingId = 'run-inspector-heading'
// The muted placeholder for an absent payload; its accessible text is translated.
const emptyMark = '\u2014'

function PayloadBlock({ name, id, value }: { name: string; id: 'entrada' | 'salida'; value: JsonValue | null | undefined }) {
  const { t } = useTranslation('pages.console-flow-run-page')
  const { text, truncated } = renderCappedPayload(value)
  return <section className="space-y-2" data-testid={`run-node-payload-${id}`} aria-label={name}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <Heading level={3} size="2xs" tone="muted">{name}</Heading>
      {truncated && <Badge tone="neutral" variant="outline" size="sm" shape="rounded" dot={false} onRemove={undefined} removeLabel="" data-testid={`run-node-${id}-truncated`}>{t('truncated')}</Badge>}
    </div>
    {text
      ? <CodeBlock code={text} language={undefined} filename={undefined} showLineNumbers={false} highlightLines={[]} defaultWrap={true} wrapToggle={false} copyable={true} maxHeight={192} highlight={undefined}
        label={truncated ? t('payloadTruncated', { name }) : t('payloadNamed', { name })} className="min-w-0" />
      : <Text variant="supporting" tone="muted" data-testid={`run-node-${id}-empty`}><span aria-hidden={true}>{emptyMark}</span><VisuallyHidden focusable={false}>{t('payloadEmpty', { name })}</VisuallyHidden></Text>}
  </section>
}

export function Inspector({ nodeId, detail, liveStatus, sourceHref, onClose }: { sourceHref?: string; nodeId: string; detail: ExecutionNodeDetail | null; liveStatus: NodeStatusSnapshot | null; onClose: () => void }) {
  const { t, i18n } = useTranslation('pages.console-flow-run-page')
  const timeRange = (start: string | null | undefined, end: string | null | undefined) => {
    if (!start || !end || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) return null
    const formatter = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'medium' })
    return t('originalTimeRange', { start: formatter.format(new Date(start)), end: formatter.format(new Date(end)) })
  }
  const status = liveStatus?.status ?? detail?.status ?? null
  const error = liveStatus?.error ?? detail?.error ?? null
  const errorCode = stepErrorCode(error)
  const handledNext = status === 'failed' ? (liveStatus ? liveStatus.handledNext : detail?.handledNext) : undefined
  const statusLabel = handledNext && status === 'failed' ? t('failedHandled') : t(`nodeStatus.${status}`, { defaultValue: status ?? '' })
  const attempts = detail?.attempts ?? []
  const duration = liveStatus ? formatDuration(liveStatus.startedAt, liveStatus.completedAt) : null
  const statusDetail = [liveStatus && liveStatus.attemptNumber > 1 ? t('attemptNumber', { number: liveStatus.attemptNumber }) : '', duration ?? ''].filter(Boolean).join(' · ')
  const events: StatusEvent[] = attempts.map((attempt, index) => ({
    id: `${attempt.attemptNumber ?? index}-${attempt.startedAt ?? index}`,
    status: t(`nodeStatus.${attempt.status}`, { defaultValue: attempt.status }),
    tone: attemptDotTones[attempt.status] ?? 'neutral',
    title: t('attemptTitle', { number: attempt.attemptNumber ?? index + 1 }),
    at: attempt.completedAt ?? attempt.startedAt ?? '',
  }))
  // Escape closes the inspector. It stays inside this subtree, so it never reaches an alert-dialog.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault(); event.stopPropagation(); onClose()
  }
  return <ScrollArea orientation="vertical" bordered={false} aria-label={t('inspector')} aria-labelledby={undefined} viewportClassName="max-h-full" contentClassName="space-y-4 p-3" viewportRef={undefined} className="h-full min-w-0">
    <div className="min-w-0 space-y-4" data-testid="run-node-detail-panel" onKeyDown={onKeyDown}>
      <header className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <Heading level={2} size="sm" tone="default" id={inspectorHeadingId} tabIndex={-1} title={nodeId} className="wrap-anywhere outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring">{nodeId}</Heading>
          {status && <span className="inline-flex flex-wrap items-center gap-1" data-testid="node-status-badge" data-status={status}>
            <StatusTag status={status} label={statusLabel} statuses={{ [status]: { label: statusLabel, tone: nodeStatusTones[status] ?? 'neutral' } }} uppercase={false} />
            {statusDetail && <Text variant="caption" tone="muted">{statusDetail}</Text>}
          </span>}
        </div>
        <Button variant="secondary" disabled={false} onClick={onClose} data-testid="run-node-detail-close">{t('close')}</Button>
      </header>
      {detail?.reused && sourceHref && <p>{t('takenOver')} <RouterLink to={sourceHref}>{t('sourceRun')}</RouterLink></p>}
      {detail?.childRun && <RouterLink to={`/console/flows/${encodeURIComponent(detail.childRun.flowId)}/runs/${encodeURIComponent(detail.childRun.executionId)}`}>{t('childRun')}</RouterLink>}
      {detail?.functionCall && <Link render={<RouterLink to={`/console/functions?function=${encodeURIComponent(detail.functionCall.resourceId)}&activation=${encodeURIComponent(detail.functionCall.activationId)}`} />} tone="primary" underline="always" external={false} externalLabel="" data-testid="run-function-call">{t('functionCall')}</Link>}
      {detail?.loop && <section data-testid="run-loop-progress">
        <p>{detail.loop.total !== undefined ? t('loopEnded', detail.loop) : detail.loop.ended || ['completed', 'failed', 'skipped'].includes(status ?? '') ? t('loopFinished', detail.loop) : detail.loop.done + detail.loop.failed > 0 ? t('loopRunning', detail.loop) : t('loopStarted')}</p>
        {detail.loop.failingIndex !== undefined && <p>{t('loopFailingIndex', { index: detail.loop.failingIndex })}</p>}
        {detail.loop.items.length > 0 && <details><summary>{t('loopItems')}</summary><ol>{detail.loop.items.slice(0, 200).map(item => <li key={item.index}><p>{t('loopItemStatus', { index: item.index, status: t(`nodeStatus.${item.status}`, { defaultValue: item.status }) })}</p>{item.reused && sourceHref && <p>{t('takenOver')} <RouterLink to={sourceHref}>{t('sourceRun')}</RouterLink> {timeRange(item.startedAt, item.endedAt)}</p>}{item.childRun && <RouterLink to={`/console/flows/${encodeURIComponent(item.childRun.flowId)}/runs/${encodeURIComponent(item.childRun.executionId)}`}>{t('childRun')}</RouterLink>}<pre className="max-h-64 overflow-auto">{renderCappedPayload({ result: item.result, error: item.error }).text}</pre></li>)}</ol></details>}
      </section>}
      <PayloadBlock name={t('input')} id="entrada" value={detail?.input ?? null} />
      <PayloadBlock name={t('output')} id="salida" value={detail?.output ?? null} />
      {handledNext && <p data-testid="handled-error-path">{t('handledNext', { next: handledNext })}</p>}
      {error && <section className="space-y-2" data-testid="run-node-error" aria-label={t('error')}>
        <Heading level={3} size="2xs" tone="muted">{t('error')}</Heading>
        <Text variant="supporting" tone="destructive" className="wrap-anywhere">{error.message}</Text>
        {errorCode && errorCode !== error.message && <Text variant="caption" tone="muted" className="wrap-anywhere">{errorCode}</Text>}
        {errorCode && <Text variant="supporting" data-testid="run-node-error-explanation">{t(`stepError.${errorCode}`, { defaultValue: t('stepError.unknown') })}</Text>}
        {error.stack && <CodeBlock code={error.stack} language={undefined} filename={undefined} showLineNumbers={false} highlightLines={[]} defaultWrap={true} wrapToggle={false} copyable={true} maxHeight={128} highlight={undefined} label={t('stack')} className="min-w-0" />}
      </section>}
      <section className="space-y-2" data-testid="run-node-attempts" aria-label={t('attempts')}>
        <Heading level={3} size="2xs" tone="muted">{t('attempts')}</Heading>
        <StatusTimeline events={events} label={t('attempts')} emptyLabel={t('noAttempts')} showFewerLabel={t('showFewer')} showEarlierLabel={(count) => t('showEarlier', { count })} actorLabel="" maxVisible={undefined} timeFormat="absolute" className="min-w-0" />
      </section>
    </div>
  </ScrollArea>
}
