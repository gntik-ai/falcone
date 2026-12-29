import { Alert, Text } from '@gntik-ai/ui'
import { buildInProgress, isSourceRuntime, preparationMessage, type FunctionBuild } from './api'
import { useCopy } from './copy'
import type { Fn } from './useFunctions'

type Tone = 'success' | 'warning' | 'destructive' | 'info'
const toneOf = (build: FunctionBuild): Tone => (build.status === 'succeeded' ? 'success' : build.status === 'failed' ? 'destructive' : 'info')

// The state of the latest source build of a Function: running, failed with its line, or published,
// and whether the previous version keeps serving meanwhile. Nothing shows for Functions without builds.
export function BuildPanel({ s }: { s: Fn }) {
  const { t } = useCopy()
  const action = s.detail.data
  const items = s.builds.data?.items ?? (action?.latestBuild ? [action.latestBuild] : [])
  if (!action || !isSourceRuntime(action) || !items.length) return null
  const latest = items[0]!
  const serving = latest.previousVersionServing
  const preparation = latest.status === 'preparing'
    ? preparationMessage(latest, s.builds.data?.activeVersionNumber ?? action.activeVersionNumber) : null
  const detail = preparation
    ? <span data-testid="functions-build-serving">{t(`builds.${preparation.key}`, preparation.values)}</span>
    : latest.status === 'failed'
    ? <span className="flex min-w-0 flex-col gap-1">
      <span data-testid="functions-build-message" className="break-words">{latest.message || t('builds.noMessage')}</span>
      {typeof latest.line === 'number' && <span data-testid="functions-build-line" className="font-mono">{t('builds.line', { line: latest.line })}</span>}
      <span data-testid="functions-build-serving">{serving ? t('builds.previousServes') : t('builds.nothingServes')}</span>
    </span>
    : buildInProgress(latest)
      ? <span data-testid="functions-build-serving">{serving ? t('builds.previousServes') : t('builds.nothingServes')}</span>
      : <span className="break-all">{t('builds.active', { revision: latest.revisionId ?? '—' })}</span>
  return <section aria-label={t('builds.title')} className="min-w-0 space-y-3" data-testid="functions-builds" data-build-status={latest.status}>
    <h3 className="text-sm font-medium text-foreground">{t('builds.title')}</h3>
    <Alert tone={toneOf(latest)} title={latest.status === 'failed' ? t('builds.failedTitle', { code: latest.code ?? 'BUILD_FAILED' }) : t(`builds.state.${latest.status}`)}
      actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={detail} />
    {latest.noFunctionsPool && <Text as="p" variant="body" tone="muted" data-testid="functions-build-no-pool">{t('builds.noPool')}</Text>}
    {items.length > 1 && <ul aria-label={t('builds.recent')} className="list-disc space-y-1 pl-5 text-sm text-muted-foreground" data-testid="functions-build-recent">
      {items.slice(1, 6).map((build) => <li key={build.buildId}><Text as="span" variant="supporting" tone="muted">{t(`builds.state.${build.status}`)}{build.code ? ` · ${build.code}` : ''}{build.createdAt ? ` · ${build.createdAt}` : ''}</Text></li>)}
    </ul>}
  </section>
}
