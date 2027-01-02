import { quotaState, quotaMeterThresholds } from './shared/quota'
import { useEffect, useState } from 'react'
import { getTenantQuotaPosture, type TenantInventoryResponse } from '@in-falcone/console-api/clients'
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import { useTranslation } from 'react-i18next'
import { Badge, Card, CardBody, ClickableCard, Collapsible, CollapsiblePanel, CollapsibleTrigger, EmptyState, I18nProvider, Meter, Page } from '@gntik-ai/ui'
import { ErrorPanel, FirstRunEmpty, KpiRow, NoAccessEmpty, PageHeader, SectionHeader, TableSkeleton } from '@gntik-ai/blocks'
import i18n from '../i18n'
import { formatValue } from './consoleQuotas/posture'
import { useConsoleContext } from '../shell/context'
import { isNavigationVisible } from '../shell/navigation'
import { useSession } from '../shell/session'
import es from '../locales/es/pages.console-overview-page.json'
import en from '../locales/en/pages.console-overview-page.json'
import { normalizeTenantInventorySummary, summarizeTenantQuotaPosture, summarizeTenantQuotaProfile } from './overview/summary'

i18n.addResourceBundle('es', 'pages.console-overview-page', es)
i18n.addResourceBundle('en', 'pages.console-overview-page', en)

const links = ['workspaces', 'members', 'flows', 'my-plan'] as const
const severities = ['nominal', 'warning', 'blocked', 'unavailable'] as const
const counts = ['workspaceCount', 'applicationCount', 'managedResourceCount', 'serviceAccountCount'] as const

function openTenantSwitcher() {
  // The tenant picker is the kit select in the shell sidebar header, or in its drawer below the lg breakpoint.
  const picker = () => Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"]'))
    .find((element) => element.closest('aside, [role="dialog"]') && element.checkVisibility?.() !== false)
  const visible = picker()
  if (visible) { visible.focus(); return }
  document.querySelector<HTMLElement>('header button[aria-haspopup="dialog"]')?.click()
  let attempts = 0
  const focusWhenMounted = () => {
    const mounted = picker()
    if (mounted) mounted.focus()
    else if (++attempts < 30) requestAnimationFrame(focusWhenMounted)
  }
  requestAnimationFrame(focusWhenMounted)
}

function OverviewContent() {
  const { t, i18n: language } = useTranslation('pages.console-overview-page')
  const context = useConsoleContext()
  const session = useSession()
  const authenticated = Boolean(session)
  const [retry, setRetry] = useState(0)
  const retrySummaries = () => {
    if (context.error) void (context.tenantsError ? context.reloadTenants?.() : context.reloadWorkspaces?.())
    else setRetry((value) => value + 1)
  }
  const [quotaOpen, setQuotaOpen] = useState(false)
  const [inventoryOpen, setInventoryOpen] = useState(false)
  const tenant = context.tenants.find((item) => item.tenantId === context.activeTenantId)
  const tenantId = tenant?.tenantId
  const canReadQuota = tenant?.consoleRights?.quota !== false
  const canReadInventory = tenant?.consoleRights?.inventory !== false
  const quotaProfile = tenant?.quotaProfile
  const inventorySummary = tenant?.inventorySummary
  const [summaries, setSummaries] = useState<{
    tenantId: string
    quota?: ReturnType<typeof summarizeTenantQuotaPosture>
    inventory?: TenantInventoryResponse
    quotaError?: { status?: number }
    inventoryError?: { status?: number }
  } | null>(null)
  useEffect(() => {
    if (!authenticated || !tenantId || context.error) return
    let active = true
    setSummaries(null)
    const fail = (kind: 'quotaError' | 'inventoryError') => (cause: unknown) => {
      if (active) setSummaries((value) => ({ ...value, tenantId, [kind]: cause as { status?: number } }))
    }
    if (canReadQuota && !quotaProfile) {
      getTenantQuotaPosture(tenantId).then((posture) => {
        if (active) setSummaries((value) => ({ ...value, tenantId, quota: summarizeTenantQuotaPosture(posture) }))
      }).catch(fail('quotaError'))
    }
    if (canReadInventory && !inventorySummary) {
      requestConsoleSessionJson<TenantInventoryResponse>(`/v1/tenants/${encodeURIComponent(tenantId)}/inventory`).then((inventory) => {
        if (active) setSummaries((value) => ({ ...value, tenantId, inventory }))
      }).catch(fail('inventoryError'))
    }
    return () => { active = false }
  }, [authenticated, tenantId, quotaProfile, inventorySummary, context.error, canReadQuota, canReadInventory, retry])
  const current = summaries?.tenantId === tenant?.tenantId ? summaries : null
  const error = context.error
  const loading = context.loading
  const quotaLoading = Boolean(authenticated && tenant && !quotaProfile && current?.quota === undefined && !current?.quotaError)
  const inventoryLoading = Boolean(authenticated && tenant && !inventorySummary && current?.inventory === undefined && !current?.inventoryError)
  const quota = tenant?.quotaProfile ? summarizeTenantQuotaProfile(tenant.quotaProfile) : current?.quota
  const inventory = normalizeTenantInventorySummary(tenant?.inventorySummary ?? current?.inventory)
  const cardState = (kind: 'quota' | 'inventory') => {
    const cardLoading = kind === 'quota' ? quotaLoading : inventoryLoading
    const cardError = kind === 'quota' ? current?.quotaError : current?.inventoryError
    if (cardLoading) return <div role="status" aria-label={t(`loading.${kind}`)}><TableSkeleton rows={2} columns={2} label={t(`loading.${kind}`)} /></div>
    if (cardError?.status === 401) return <></>
    if (cardError?.status === 403) return <NoAccessEmpty resource={t(`${kind}.title`)} owner="" showRequestAccess={false} action={undefined} defaultRequested={false} onRequestAccess={undefined}
      titleAs="h3" bordered={false} labels={{ title: () => t('noAccess.title'), description: () => t('noAccess.description'), request: '', requested: '', sent: '' }} />
    if (cardError) return <ErrorPanel icon={undefined} title={t('error.title')} message={t('error.message')} code={cardError.status ?? null} requestId="" details="" onRetry={retrySummaries}
      retrying={false} retryLabel={t('error.retry')} secondaryAction={null} titleAs="h3" announce={false} labels={{ title: t('error.title'), message: t('error.message'), support: '', retry: t('error.retry'), retrying: '', retryingStatus: '', requestId: '', copyRequestId: '', copied: '', requestIdCopied: '', details: '' }} />
    return null
  }
  const count = (value: number) => new Intl.NumberFormat(language.language).format(value)
  const empty = (kind: 'quota' | 'inventory' | 'quotaItems') => <EmptyState title={t(`empty.${kind}.title`)} description={t(`empty.${kind}.description`)}
    titleAs="h3" icon={undefined} size="md" bordered={false} primaryAction={null} secondaryAction={null} children={null} />
  const header = <div className="flex flex-wrap items-start justify-between gap-3">
    <PageHeader as="div" title={t('title')} description={t('description')} wrapTitle={true} titleRef={undefined} breadcrumbs={null} status="" statuses={{}} meta={[]} actions={[]} tabs={null}
      tab={undefined} defaultTab={undefined} onTabChange={undefined}
      labels={{ title: t('title'), description: t('description'), moreActions: t('quick.title'), sections: t('quick.title') }} />
    <Badge tone="neutral" variant="soft" size="auto" shape="rounded" dot={false} onRemove={undefined} removeLabel="">{t('badge')}</Badge>
  </div>
  return <Page width="default" header={header} title={null} description={null} actions={null} actionBar={null} actionBarLabel="" className="console-overview min-w-0 wrap-anywhere">
    <section aria-labelledby="overview-quick" className="space-y-4">
      <SectionHeader title={t('quick.title')} description={t('quick.description')} as="h2" headingId="overview-quick" count={undefined} actions={[]} bordered={false} />
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {links.filter((key) => !session || isNavigationVisible(`/console/${key}`, session.principal?.platformRoles ?? [], session.principal?.workspaceIds)).map((key) => <ClickableCard key={key} title={t(`quick.${key}.label`)} description={t(`quick.${key}.description`)} href={`/console/${key}`}
          titleAs="h3" icon={null} meta={null} chevron={true} disabled={false} onClick={undefined} children={null} />)}
      </div>
    </section>
    <section className="mt-6 space-y-6 min-w-0" aria-label={t('summaries')} aria-busy={loading}>
      {loading ? <div className="grid gap-6">
        <div role="status" aria-label={t('loading.quota')}><div aria-hidden="true"><TableSkeleton rows={3} columns={2} label={t('loading.quota')} /></div></div>
        <div role="status" aria-label={t('loading.inventory')}><div aria-hidden="true"><TableSkeleton rows={2} columns={4} label={t('loading.inventory')} /></div></div>
      </div> : error?.status === 401 ? null
        : error?.status === 403 ? <NoAccessEmpty resource={t('summaries')} owner="" showRequestAccess={false} action={undefined} defaultRequested={false} onRequestAccess={undefined}
          titleAs="h2" bordered={false} labels={{ title: () => t('noAccess.title'), description: () => t('noAccess.description'), request: '', requested: '', sent: '' }} />
        : error ? <ErrorPanel icon={undefined} title={t('error.title')} message={t('error.message')} code={error.status ?? null} requestId="" details="" onRetry={retrySummaries}
          retrying={false} retryLabel={t('error.retry')} secondaryAction={null} titleAs="h2" announce={false} labels={{ title: t('error.title'), message: t('error.message'), support: '', retry: t('error.retry'), retrying: '', retryingStatus: '', requestId: '', copyRequestId: '', copied: '', requestIdCopied: '', details: '' }} />
        : !tenant ? <FirstRunEmpty icon={undefined} title={t('empty.tenant.title')} description={t('empty.tenant.description')} actionLabel={t('empty.tenant.action')} onAction={openTenantSwitcher}
          secondary={null} steps={[]} titleAs="h2" bordered={false} labels={{ title: t('empty.tenant.title'), description: t('empty.tenant.description'), action: t('empty.tenant.action'), guide: '' }} />
        : <>
          {canReadQuota && <Card variant="default" className="min-w-0" data-testid="console-tenant-quota-summary" aria-busy={quotaLoading}><CardBody className="space-y-4">
            <SectionHeader title={t('quota.title')} description={t('quota.description')} as="h2" headingId="overview-quota" count={undefined} actions={[]} bordered={false} />
            {cardState('quota') ?? (quota ? <>
              <div className="flex flex-wrap gap-2">{severities.filter((severity) => severity !== 'unavailable' || quota.totals.unavailable).map((severity) => <Badge key={severity} tone="neutral" variant="outline" size="auto" shape="rounded" dot={false} onRemove={undefined} removeLabel="">{t(`quota.total.${severity}`, { total: count(quota.totals[severity] ?? 0) })}</Badge>)}</div>
              {quota.items.length ? <Collapsible variant="subtle" open={quotaOpen} onOpenChange={setQuotaOpen} disabled={false}>
                <CollapsibleTrigger showChevron={true} className="whitespace-normal text-start">{t('quota.disclosure')}</CollapsibleTrigger>
                <CollapsiblePanel className="space-y-4 pt-4">
                  {quota.items.map((item) => {
                    const value = (amount: number) => {
                      const formatted = formatValue(amount, { dimensionId: item.metricKey, unit: item.unit })
                      return formatted === String(amount) ? count(amount) : formatted
                    }
                    const usage = item.freshnessStatus === 'unavailable' ? t('quota.unavailableUsage') : item.limit === null ? t('quota.unlimitedUsage', { used: value(item.used), unit: item.unit && !['count', 'bytes'].includes(item.unit) ? t('quota.unit', { unit: item.unit }) : '' }) : t('quota.usage', { used: value(item.used), limit: value(item.limit), remaining: value(item.remaining ?? 0), utilization: count(item.utilizationPercent), unit: item.unit && !['count', 'bytes'].includes(item.unit) ? t('quota.unit', { unit: item.unit }) : '' })
                    return <div key={`${item.scope}-${item.metricKey}`} className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">{item.displayName || item.metricKey}</span><Badge tone="neutral" variant="soft" size="auto" shape="rounded" dot={false} onRemove={undefined} removeLabel="">{t(`quota.severity.${item.severity}`)}</Badge></div>
                      <p className="text-sm text-muted-foreground">{t('quota.scope', { scope: item.scope })}</p>
                      {item.freshnessStatus === 'unavailable' ? <p className="text-sm text-muted-foreground">{usage}</p> : <Meter value={item.utilizationPercent} min={0} max={100} size="md" label={null} aria-label={item.displayName || item.metricKey} valueLabel={usage} aria-valuetext={usage}
                        hideValue={false} thresholds={quotaMeterThresholds(quotaState(item.used, item.limit, item.freshnessStatus))} higherIsBetter={false} note={null} />}
                    </div>
                  })}
                </CollapsiblePanel>
              </Collapsible> : empty('quotaItems')}
            </> : empty('quota'))}
          </CardBody></Card>}
          {canReadInventory && <Card variant="default" className="min-w-0" data-testid="console-tenant-inventory-summary" aria-busy={inventoryLoading}><CardBody className="space-y-4">
            <SectionHeader title={t('inventory.title')} description={t('inventory.description')} as="h2" headingId="overview-inventory" count={undefined} actions={[]} bordered={false} />
            {cardState('inventory') ?? (inventory ? <>
              <KpiRow items={counts.map((key) => ({ id: key, label: t(`inventory.${key}`), value: count(inventory[key]), delta: undefined, trend: undefined, trendTone: undefined }))}
                variant="strip" showTrends={false} label={t('inventory.title')} className="min-w-0 lg:grid-cols-4! lg:[&>div:not(:last-child)]:border-e [&_dt]:whitespace-normal [&_dt]:overflow-visible" />
              {inventory.workspaces.length > 0 && <Collapsible variant="subtle" open={inventoryOpen} onOpenChange={setInventoryOpen} disabled={false}>
                <CollapsibleTrigger showChevron={true} className="whitespace-normal text-start">{t('inventory.disclosure')}</CollapsibleTrigger>
                <CollapsiblePanel className="space-y-4 pt-4">{inventory.workspaces.map((workspace) => <div key={workspace.workspaceId} className="min-w-0">
                  <p className="font-medium">{workspace.workspaceSlug}</p>
                  <p className="text-sm text-muted-foreground">{t('inventory.workspace', { applications: count(workspace.applicationCount), serviceAccounts: count(workspace.serviceAccountCount), resources: count(workspace.managedResourceCount) })}</p>
                </div>)}</CollapsiblePanel>
              </Collapsible>}
            </> : empty('inventory'))}
          </CardBody></Card>}
        </>}
    </section>
  </Page>
}

export default function Overview() {
  const { i18n: language } = useTranslation('pages.console-overview-page')
  return <I18nProvider locale={language.language}><OverviewContent /></I18nProvider>
}
