import { PermissionRefusalState } from '../shell/WorkspaceRoleGate'
import { Link } from 'react-router-dom'
import { Lock } from 'lucide-react'
import { useRef, useState } from 'react'
import { Badge, I18nProvider, Page, Section, ToastProvider, VisuallyHidden } from '@gntik-ai/ui'
import { PageHeader } from '@gntik-ai/blocks'
import { useConsoleContext } from '../shell/context'
import { usePermissions } from '../shell/permissions'
import { focusRing, reasonKey, roleKey, useCopy } from './consoleWorkspaces/copy'
import { Action, Empty } from './consoleWorkspaces/ui'
import { Wizard } from './consoleWorkspaces/Wizard'
import { useQuota } from './consoleWorkspaces/useQuota'

function Workspaces({ tenantId, tenantLabel }: { tenantId: string | null; tenantLabel: string | null }) {
  const { t } = useCopy(), permissions = usePermissions()
  const context = useConsoleContext()
  const rights = context.tenants.find((tenant) => tenant.tenantId === tenantId)?.consoleRights
  const quota = useQuota(rights?.quota === false ? null : tenantId)
  const workspaces = context.workspaces.filter((workspace) => workspace.tenantId === tenantId)
  const retry = context.tenantsError ? context.reloadTenants : context.reloadWorkspaces
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  function close() { setOpen(false); requestAnimationFrame(() => trigger.current?.focus()) }
  return <Page width="wide" title={null} description={null} actions={null} actionBar={null} actionBarLabel={t('actions')} className="min-w-0 space-y-6 wrap-anywhere" data-testid="console-workspaces-page"
    header={<div className="flex min-w-0 flex-wrap items-start justify-between gap-4"><PageHeader className="min-w-0 basis-full sm:flex-1 sm:basis-auto" titleRef={undefined} tab="" defaultTab="" onTabChange={undefined} as="div" wrapTitle={true} title={t('title')} description={t('pageDescription')} breadcrumbs={[]} status="workspaces" statuses={{ workspaces: { label: t('badge'), tone: 'neutral' } }} meta={[{ label: t('activeTenant'), value: tenantLabel ?? t('noTenantSelected'), icon: undefined, mono: false }]} tabs={null}
      actions={[]} labels={{ title: t('title'), description: t('pageDescription'), moreActions: t('actions'), sections: t('actions') }} /><div className="max-w-full">{permissions.can('tenant.workspaces.create') ? <Action ref={trigger} variant="primary" onClick={() => setOpen(true)}>{t('create')}</Action> : <Badge tone="warning" variant="soft" size="sm" shape="rounded" dot={false} onRemove={undefined} removeLabel="" className={`max-w-full whitespace-normal text-left ${focusRing}`} tabIndex={0} title={t(reasonKey(permissions.roles))} data-testid="workspaces-read-only-indicator"><Lock size={14} aria-hidden={true} className="shrink-0" />{t('readOnly', { role: t(`roleLabels.${roleKey(permissions.roles)}`) })}<VisuallyHidden>{' '}{t(reasonKey(permissions.roles))}</VisuallyHidden></Badge>}</div></div>}>
    <Section variant="plain" padding="none" divided={false} headingLevel="h2" bodyClassName="min-w-0" title={t('inventory')} description={t('inventoryDescription')} actions={null} className="min-w-0 space-y-3">{context.loading ? <p role="status">{t('inventoryLoading')}</p>
      : context.error?.status === 403 ? <PermissionRefusalState />
      : context.error ? <div role="alert"><p>{t('inventoryError')}</p>{retry && <Action onClick={() => void retry()}>{t('retry')}</Action>}</div>
      : !tenantId ? <Empty title={t('noTenant')} description={t('tenantRequired')} />
      : workspaces.length === 0 ? <Empty title={t('inventoryEmpty')} description={t(permissions.can('tenant.workspaces.create') ? 'inventoryEmptyDescription' : 'inventoryEmptyReadOnlyDescription')} />
      : <ul className="min-w-0 space-y-3">{workspaces.map((workspace) => <li key={workspace.workspaceId} className="min-w-0 rounded border p-4 space-y-2">
        <Link className={`font-medium underline ${focusRing}`} to={`/console/workspaces/${encodeURIComponent(workspace.workspaceId)}`}>{workspace.displayName}</Link>
        <dl className="flex flex-wrap gap-4"><div><dt>{t('environment')}</dt><dd>{workspace.environment ?? t('notConfigured')}</dd></div><div><dt>{t('status')}</dt><dd>{workspace.state ? t(`workspaceStates.${workspace.state}`, { defaultValue: workspace.state }) : t('notConfigured')}</dd></div></dl>
      </li>)}</ul>}</Section>
    {open && <Wizard tenantId={tenantId} quota={quota} onClose={close} onCreated={() => void context.reloadWorkspaces?.()} returnFocusRef={trigger} />}
  </Page>
}
export default function ConsoleWorkspacesPage() {
  const { t, i18n } = useCopy(), context = useConsoleContext()
  const tenant = context.tenants.find((item) => item.tenantId === context.activeTenantId)
  return <I18nProvider locale={i18n.language} messages={{ 'common.close': t('close'), 'common.cancel': t('cancel') }}><ToastProvider timeout={5000} limit={3}><Workspaces key={context.activeTenantId ?? ''} tenantId={context.activeTenantId} tenantLabel={tenant?.displayName ?? context.activeTenantId} /></ToastProvider></I18nProvider>
}
