import { useCallback, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { Badge, I18nProvider, LiveAnnouncer, Page, SimpleTooltip, ToastProvider, Toaster, useToast, useAnnounce } from '@gntik-ai/ui'
import { PageHeader, PageToolbar, type DataTableColumn } from '@gntik-ai/blocks'
import { useConsoleContext } from '../shell/context'
import { usePermissions } from '../shell/permissions'
import { listUsers, listRoles, type IamRole, type IamUser } from './consoleMembers/api'
import { useCopy, focusRing, roleKey, reasonKey } from './consoleMembers/copy'
import { Action, Empty, Heading, ListFailure, Loading, Table } from './consoleMembers/ui'
import { useList } from './consoleMembers/useList'
import { CreateUser } from './consoleMembers/CreateUser'
import { Invitations } from './consoleMembers/Invitations'
import { WorkspaceAccess } from './consoleMembers/WorkspaceAccess'
import { InviteWizard } from './consoleMembers/InviteWizard'
import { DeleteUserDialog, DeletedNotice, type Deleted } from './consoleMembers/DeleteUser'
import './consoleMembers/page.css'

function LocalizedToaster() {
  const { t } = useCopy()
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    if (!container) return
    const translate = () => {
      const viewport = container.querySelector('[role="region"]')
      if (viewport && viewport.getAttribute('aria-label') !== t('notifications')) viewport.setAttribute('aria-label', t('notifications'))
    }
    translate()
    const observer = new MutationObserver(translate)
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] })
    return () => observer.disconnect()
  }, [container, t])
  return <><div ref={setContainer} />{container && <Toaster closeLabel={t('close')} container={container} />}</>
}

function Chip({ children }: { children: string }) {
  return <Badge tone="neutral" variant="outline" size="sm" shape="rounded" dot={false} onRemove={undefined} removeLabel="">{children}</Badge>
}
function Directory({ tenantId, realmId, tenantLabel }: { tenantId: string; realmId: string; tenantLabel: string }) {
  const { t, i18n: language } = useCopy(), permissions = usePermissions(), context = useConsoleContext()
  const manage = permissions.can('tenant.members.manage')
  const manageWorkspaceAccess = permissions.roles.some(role => ['superadmin', 'platform_admin', 'platform_operator', 'tenant_owner', 'tenant_admin'].includes(role))
  const deleteUsers = permissions.roles.some(role => ['superadmin', 'platform_admin', 'tenant_owner', 'tenant_admin'].includes(role))
  const [deleting, setDeleting] = useState<IamUser | null>(null), [deleted, setDeleted] = useState<Deleted | null>(null)
  const deleteTrigger = useRef<HTMLButtonElement | null>(null), deletedHeading = useRef<HTMLHeadingElement>(null), removed = useRef(false)
  const [usersRevision, setUsersRevision] = useState(0), [rolesRevision, setRolesRevision] = useState(0), [invitationRevision, setInvitationRevision] = useState(0)
  const toast = useToast(), announce = useAnnounce()
  const [createOpen, setCreateOpen] = useState(false), [inviteOpen, setInviteOpen] = useState(false)
  const inviteTrigger = useRef<HTMLButtonElement>(null), createTrigger = useRef<HTMLButtonElement>(null)
  const usersLoad = useCallback((signal: AbortSignal) => listUsers(realmId, signal, manageWorkspaceAccess ? tenantId : undefined), [realmId, tenantId, manageWorkspaceAccess])
  const rolesLoad = useCallback((signal: AbortSignal) => listRoles(realmId, signal), [realmId])
  const users = useList(usersLoad, usersRevision), roles = useList(rolesLoad, rolesRevision)
  const userColumns: DataTableColumn<IamUser>[] = [
    { id: 'username', header: t('username'), sortable: false, cell: (user) => user.username },
    { id: 'email', header: t('email'), sortable: false, cell: (user) => user.email ?? t('unavailable') },
    { id: 'enabled', header: t('status'), sortable: false, cell: (user) => <Chip>{t(user.enabled ? 'active' : 'disabled')}</Chip> },
    { id: 'state', header: t('lifecycle'), sortable: false, cell: (user) => user.state ? t(`lifecycleStates.${user.state}`, { defaultValue: user.state }) : t('unavailable') },
    { id: 'roles', header: t('roles'), sortable: false, cell: (user) => user.realmRoles?.length ? <div className="flex flex-wrap gap-2">{user.realmRoles.map((role) => <Chip key={role}>{role}</Chip>)}</div> : t('noRoles') },
    { id: 'workspace', header: t('workspace'), sortable: false, cell: user => context.workspaces.find(workspace => workspace.workspaceId === user.workspaceId)?.displayName ?? user.workspaceId ?? t('unavailable') },
    { id: 'workspaceRole', header: t('workspaceRole'), sortable: false, cell: user => user.workspaceRole ? t(`workspaceRoles.${user.workspaceRole}`) : t('unavailable') },
    ...(manageWorkspaceAccess ? [{ id: 'workspaceAccess', header: t('actions'), sortable: false, cell: (user: IamUser) => <WorkspaceAccess user={user} tenantId={tenantId} realmId={realmId} onChanged={message => { toast.add({ title: message, tone: 'success' }); announce(message, 'polite'); setUsersRevision(value => value + 1) }} /> }] : []),
    ...(deleteUsers ? [{ id: 'delete', header: t('deletion.column'), sortable: false, cell: (user: IamUser) => <Action aria-label={t('deletion.actionNamed', { user: user.username })} onClick={(event: MouseEvent<HTMLButtonElement>) => { deleteTrigger.current = event.currentTarget; removed.current = false; setDeleting(user) }}>{t('deletion.action')}</Action> }] : []),
    { id: 'required', header: t('requiredActions'), sortable: false, cell: (user) => user.requiredActions?.length ? <div className="flex flex-wrap gap-2">{user.requiredActions.map((action) => <Chip key={action}>{action}</Chip>)}</div> : t('noActions') },
  ]
  const roleColumns: DataTableColumn<IamRole>[] = [
    { id: 'name', header: t('roleName'), sortable: false, cell: (role) => role.roleName },
    { id: 'description', header: t('description'), sortable: false, cell: (role) => {
      const key = `roleDescriptions.${role.roleName.startsWith('default-roles') ? 'defaultRoles' : role.roleName}`
      if (language.exists(key, { ns: 'pages.console-members-page' })) return t(key)
      const description = role.description?.trim()
      return description && !description.includes('${') ? description : t('noDescription')
    } },
    { id: 'type', header: t('type'), sortable: false, cell: (role) => <Chip>{t(role.composite ? 'composite' : 'simple')}</Chip> },
    { id: 'children', header: t('childRoles'), sortable: false, cell: (role) => role.composite && role.compositeRoles.length ? <div className="flex flex-wrap gap-2">{role.compositeRoles.map((child) => <Chip key={child}>{child}</Chip>)}</div> : t('noChildRoles') },
  ]
  function closeInvite() {
    setInviteOpen(false); setInvitationRevision((value) => value + 1)
    requestAnimationFrame(() => inviteTrigger.current?.focus())
  }
  return <Page width="wide" title={null} description={null} actions={null} actionBar={null} actionBarLabel={t('actions')} className="min-w-0 space-y-6 wrap-anywhere" data-testid="console-members-page"
    header={<PageHeader as="div" wrapTitle={true} title={t('title')} description={t('realmDescription', { realm: realmId })} breadcrumbs={[]} status="" statuses={{}} meta={[{ label: t('organization'), value: tenantLabel, icon: undefined, mono: false }, { label: t('realmMeta', { realm: '' }), value: realmId, icon: undefined, mono: true }]} tabs={null} actions={[]} labels={{ title: t('title'), description: t('realmDescription', { realm: realmId }), moreActions: t('actions'), sections: t('actions') }} />}>
    <PageToolbar search="" defaultSearch="" onSearchChange={undefined} searchLabel={t('actions')} searchPlaceholder={t('actions')} views={[]} view="" defaultView="" onViewChange={undefined} primaryAction={null} aria-label={t('actions')} className="members-toolbar min-w-0" filters={manage ? <div className="flex flex-wrap gap-2"><Action ref={inviteTrigger} variant="primary" onClick={() => { setCreateOpen(false); setInviteOpen(true) }}>{t('invite')}</Action><Action ref={createTrigger} onClick={() => { setCreateOpen(!createOpen); if (createOpen) createTrigger.current?.focus() }}>{t(createOpen ? 'close' : 'create')}</Action></div> : <SimpleTooltip content={t(reasonKey(permissions.roles))} side="bottom"><Badge tone="warning" variant="soft" size="sm" shape="rounded" dot={false} onRemove={undefined} removeLabel="" className={`max-w-full whitespace-normal text-left ${focusRing}`} tabIndex={0} data-testid="members-read-only-indicator">{t('readOnly', { role: t(`roleLabels.${roleKey(permissions.roles)}`), reason: '' })}<span className="sr-only">{t(reasonKey(permissions.roles))}</span></Badge></SimpleTooltip>} />
    {manage && createOpen && <CreateUser tenantId={tenantId} roles={roles?.rows ?? []} onCreated={() => { setCreateOpen(false); setUsersRevision((value) => value + 1); requestAnimationFrame(() => createTrigger.current?.focus()) }} />}
    {manage && <Invitations tenantId={tenantId} reload={invitationRevision} />}
    <LocalizedToaster />
    {deleted && <DeletedNotice key={deleted.user.userId} deleted={deleted} realmId={realmId} headingRef={deletedHeading} onDismiss={() => { setDeleted(null); requestAnimationFrame(() => (inviteTrigger.current ?? deletedHeading.current)?.focus()) }} />}
    {deleting && <DeleteUserDialog user={deleting} realmId={realmId} onClose={stale => { setDeleting(null); if (stale) setUsersRevision(value => value + 1) }}
      finalFocus={() => removed.current ? deletedHeading.current ?? true : deleteTrigger.current ?? true}
      onDeleted={preview => {
        removed.current = true
        setDeleted({ user: deleting, preview, at: Date.now() }); setDeleting(null); setUsersRevision(value => value + 1)
        announce(t('deletion.done', { user: deleting.username }), 'polite')
        requestAnimationFrame(() => deletedHeading.current?.focus())
      }} />}
    <section aria-label={t('users')} className="min-w-0 space-y-4"><Heading title={t('users')} description={t('usersDescription')} />
      {users?.failure ? <ListFailure kind="users" failure={users.failure} retry={() => setUsersRevision((value) => value + 1)} /> : !users?.rows ? <Loading label={t('usersLoading')} /> : users.rows.length ? <Table rows={users.rows} columns={userColumns} id={(user) => user.userId} label={t('usersTable')} /> : <Empty title={t('usersEmpty')} />}
    </section>
    <section aria-label={t('roles')} className="min-w-0 space-y-4"><Heading title={t('roles')} description={t('rolesDescription')} />
      {roles?.failure ? <ListFailure kind="roles" failure={roles.failure} retry={() => setRolesRevision((value) => value + 1)} /> : !roles?.rows ? <Loading label={t('rolesLoading')} /> : roles.rows.length ? <Table rows={roles.rows} columns={roleColumns} id={(role) => role.roleName} label={t('rolesTable')} /> : <Empty title={t('rolesEmpty')} />}
    </section>
    {manage && inviteOpen && <InviteWizard returnFocusRef={inviteTrigger} key={context.activeWorkspaceId} tenantId={tenantId} workspaceId={context.activeWorkspaceId ?? ''} onClose={closeInvite} />}
  </Page>
}
export default function ConsoleMembersPage() {
  const { t, i18n: language } = useCopy(), context = useConsoleContext()
  const tenant = context.tenants.find((tenant) => tenant.tenantId === context.activeTenantId)
  const realm = tenant?.identityContext?.consoleUserRealm
  return <I18nProvider locale={language.language} messages={{ 'common.close': t('close'), 'common.cancel': t('cancel') }}><LiveAnnouncer><ToastProvider timeout={10000} limit={3}>
    {tenant && realm ? <Directory key={`${tenant.tenantId}:${realm}`} tenantId={tenant.tenantId} realmId={realm} tenantLabel={tenant.displayName} /> : <div data-testid="console-members-page"><h1 className="text-2xl font-semibold">{t('emptyTitle')}</h1><Empty title={t(tenant ? 'noRealm' : 'noTenant')} /></div>}
  </ToastProvider></LiveAnnouncer></I18nProvider>
}
