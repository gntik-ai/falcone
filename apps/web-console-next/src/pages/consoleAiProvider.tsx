import { useCallback, useEffect, useRef, useState } from 'react'
import { EmptyState, Field, FieldLabel, Page, SimpleSelect } from '@gntik-ai/ui'
import { ErrorPanel, PageHeader, TableSkeleton } from '@gntik-ai/blocks'
import { canChangeAiProvider } from '../shell/aiProviderAccess'
import { useConsoleContext } from '../shell/context'
import { useSession } from '../shell/session'
import { WorkspaceFailureState } from '../shell/WorkspaceRoleGate'
import { listConnections, readProvider, readSecretNames, type Connection, type Provider } from './consoleAiProvider/api'
import { Connections } from './consoleAiProvider/Connections'
import { useCopy } from './consoleAiProvider/copy'
import { errorKey, failureOf, type Failure } from './consoleAiProvider/failure'
import { Prices } from './consoleAiProvider/Prices'
import { Spending } from './consoleAiProvider/Spending'

type Loaded = { status: 'loading' } | { status: 'failed'; failure: Failure } | { status: 'ready'; provider: Provider | null; secrets: string[]; connections: Connection[] }

function Surface({ workspaceId }: { workspaceId: string }) {
  const { t } = useCopy()
  const session = useSession()
  const writable = canChangeAiProvider(session?.principal?.platformRoles ?? [], session?.principal?.workspaceIds ?? [], workspaceId)
  const [state, setState] = useState<Loaded>({ status: 'loading' })
  const request = useRef(0)
  const [fixedCurrency, setFixedCurrency] = useState<string | null>(null)
  const [priceRevision, setPriceRevision] = useState(0)
  const [limitRevision, setLimitRevision] = useState(0)
  // `quiet` reads again after a change without clearing the page. Resolves once the read has settled.
  const load = useCallback((quiet = false) => {
    const mine = ++request.current
    if (!quiet) setState({ status: 'loading' })
    // Secret names only fill the forms, which a reader does not get.
    return Promise.all([readProvider(workspaceId), writable ? readSecretNames(workspaceId) : [], listConnections(workspaceId)]).then(
      ([provider, secrets, connections]) => { if (request.current === mine) setState({ status: 'ready', provider, secrets, connections }) },
      (cause: unknown) => { if (request.current === mine) setState({ status: 'failed', failure: failureOf(cause) }) })
  }, [workspaceId, writable])
  useEffect(() => { void load(); return () => { request.current += 1 } }, [load])

  if (state.status === 'loading') return <section role="status" aria-label={t('loading')} aria-busy={true} className="min-w-0"><TableSkeleton rows={4} columns={1} label={t('loading')} className="min-w-0" /></section>
  if (state.status === 'failed') {
    const message = t(errorKey(state.failure))
    return <WorkspaceFailureState failure={state.failure} workspaceId={workspaceId}><ErrorPanel title={t('loadError')} message={message} code={state.failure.status ?? null} requestId="" details="" secondaryAction={null} titleAs="h2" announce={true} retryLabel={t('errorPanel.retry')} retrying={false} className="min-w-0" onRetry={() => { void load() }}
      labels={{ title: t('loadError'), message, support: t('errorPanel.support'), retry: t('errorPanel.retry'), retrying: t('errorPanel.retrying'), retryingStatus: t('errorPanel.retrying'), requestId: t('errorPanel.requestId'), copyRequestId: t('errorPanel.copyRequestId'), copied: t('errorPanel.copied'), requestIdCopied: t('errorPanel.copied'), details: t('errorPanel.details') }} /></WorkspaceFailureState>
  }
  return <div className="min-w-0 space-y-8">
    <Spending fixedCurrency={fixedCurrency} revision={priceRevision} workspaceId={workspaceId} writable={writable} onLimitChange={() => setLimitRevision((value) => value + 1)} />
    <Prices writable={writable} onPricesChange={(next) => { setFixedCurrency(next.currency); setPriceRevision((value) => value + 1) }} workspaceId={workspaceId} connections={state.connections} revision={limitRevision} />
    <Connections workspaceId={workspaceId} writable={writable} provider={state.provider} secrets={state.secrets} connections={state.connections} onChanged={() => load(true)} />
  </div>
}

function WorkspaceGate() {
  const { t } = useCopy()
  const context = useConsoleContext()
  if (context.loading) return <section role="status" aria-label={t('workspace.loading')}><TableSkeleton rows={2} columns={1} label={t('workspace.loading')} className="min-w-0" /></section>
  const action = context.workspaces.length
    ? <Field invalid={false} disabled={false} className="w-full min-w-0"><FieldLabel htmlFor="ai-provider-workspace">{t('workspace.label')}</FieldLabel>
      <SimpleSelect id="ai-provider-workspace" value="" defaultValue="" placeholder={t('workspace.placeholder')} clearable={false} size="md" className="w-full min-w-0"
        items={context.workspaces.map((item) => ({ value: item.workspaceId, label: item.displayName }))} onValueChange={(value) => { if (value) context.selectWorkspace(value) }} /></Field>
    : null
  return <EmptyState icon={undefined} title={t('workspace.title')} description={t('workspace.description')} titleAs="h2" bordered={false} size="md" secondaryAction={null} className="min-w-0" primaryAction={action} />
}

export default function ConsoleAiProviderPage() {
  const { t } = useCopy()
  const context = useConsoleContext()
  const id = context.activeWorkspaceId
  const workspace = context.workspaces.find((item) => item.workspaceId === id)
  const meta = id ? [{ label: t('activeWorkspace'), value: workspace?.displayName ?? id, icon: undefined, mono: false }] : []
  return <Page width="wide" title={null} description={null} actions={null} actionBar={null} actionBarLabel={t('title')} className="console-ai-provider min-w-0 space-y-6 break-words" data-testid="console-ai-provider-page"
    header={<PageHeader as="div" wrapTitle={true} titleRef={undefined} tab="" defaultTab="" onTabChange={undefined} title={t('title')} description={t('description')} breadcrumbs={[]} status="" statuses={{}} meta={meta} tabs={null} actions={[]}
      labels={{ title: t('title'), description: t('description'), moreActions: t('title'), sections: t('title') }} />}>
    {id ? <Surface key={id} workspaceId={id} /> : <WorkspaceGate />}
  </Page>
}
