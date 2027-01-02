import { Suspense, useEffect, type ComponentPropsWithRef } from 'react'
import { ConsoleShell } from '@gntik-ai/templates'
import { Alert, Button, Breadcrumbs, LinkProvider, useThemeOptions, type NavGroup } from '@gntik-ai/ui'
import { Link, Outlet, useLocation, matchRoutes, type RouteObject } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { canManageWorkspaceSecrets } from '@in-falcone/console-api/workspace-secrets-access'
import { PermissionsProvider, usePermissions } from './permissions'
import { ShellErrorBoundary } from './RouteState'
import { StatusPage } from '../StatusPage'
import { ConsoleContextProvider, useConsoleContext } from './context'
import { pendingConsoleRoutes } from './routes'
import { useSession } from './session'
import { useAccountMenu } from './AccountMenu'
import { LocaleMenu } from '../i18n/LocaleMenu'
import { isNavigationVisible, isMigratedRoute, navigation, navigationGroups } from './navigation'
import './layout.css'
import { FlowNameProvider, usePublishedFlowName } from './useFlowName'
import { buildBreadcrumbs } from './breadcrumbs'

// Unmigrated pages deliberately hand off to the legacy SPA in the same tab.
// Their root-relative href must not inherit /next/ from the new router basename.
function LegacyLink(props: ComponentPropsWithRef<'a'>) { return <a {...props} /> }

function ShellLink({ href, children, ...props }: ComponentPropsWithRef<'a'>) {
  return href && isMigratedRoute(href)
    ? <Link to={href} {...props}><>{children}</></Link>
    : <LegacyLink href={href} {...props}>{children}</LegacyLink>
}

function ContentLink(props: ComponentPropsWithRef<'a'>) {
  // Preserve existing workspace inventory handoffs in page content and breadcrumbs.
  // The sidebar separately opts into the migrated workspace creation page.
  return props.href === '/console/workspaces' ? <LegacyLink {...props} /> : <ShellLink {...props} />
}

const shellRoutes: RouteObject[] = [{ path: '/console', children: pendingConsoleRoutes }]

export function Shell() {
  const location = useLocation()
  const matches = matchRoutes(shellRoutes, location) ?? []
  // A run link from a reminder mail names the run's workspace, which may not be the selected one.
  const linkedWorkspaceId = matches.at(-1)?.params.executionId ? new URLSearchParams(location.search).get('workspaceId') : null
  const routeWorkspaceId = matches.at(-1)?.params.workspaceId ?? linkedWorkspaceId
  const platformGlobal = matches.some((match) => match.route.handle?.platformGlobal)
  return <ConsoleContextProvider routeWorkspaceId={routeWorkspaceId}><PermissionsProvider><FlowNameProvider><ShellContent platformGlobal={platformGlobal} flowId={matches.at(-1)?.params.flowId} /></FlowNameProvider></PermissionsProvider></ConsoleContextProvider>
}

function ShellContent({ platformGlobal, flowId }: { platformGlobal: boolean; flowId?: string }) {
  const { t } = useTranslation('common')
  const { pathname, state, key } = useLocation()
  useEffect(() => {
    if (state?.focusMainHeading !== true) return
    // The destination may be lazy. Observe only this explicitly requested navigation.
    const focusHeading = () => {
      const heading = document.querySelector<HTMLElement>('main h1')
      if (!heading || heading.closest('[aria-busy="true"], [hidden], [inert], [style*="display: none"]')) return false
      heading.tabIndex = -1
      heading.focus()
      return true
    }
    if (focusHeading()) return
    const observer = new MutationObserver(() => { if (focusHeading()) observer.disconnect() })
    observer.observe(document.querySelector('main') ?? document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'inert', 'style', 'aria-busy'] })
    return () => observer.disconnect()
  }, [pathname, state, key])
  const session = useSession()
  const context = useConsoleContext()
  const permissions = usePermissions()
  const roles = session?.principal?.platformRoles ?? []
  const visible = navigation.filter((item) =>
    isNavigationVisible(item.path, roles, session?.principal?.workspaceIds) &&
    (!('requiresWorkspaceSecretsAccess' in item) || canManageWorkspaceSecrets(session, context.activeWorkspaceId)))
  const groups: NavGroup[] = navigationGroups.map((group) => ({
    label: t(`shell.groups.${group}`),
    items: visible.filter((item) => {
      const restricted = 'restrictedForAnyAction' in item
        ? !item.restrictedForAnyAction.some((action) => permissions.can(action))
        : 'restrictedForAction' in item && !permissions.can(item.restrictedForAction)
      const resolved = restricted ? 'restricted' : item.group
      return resolved === group
    }).map((item) => ({ label: t(`navigation.${item.key}`), href: item.path, icon: (props: { size?: number; 'aria-hidden'?: boolean; className?: string }) => <item.icon {...props} />, current: pathname === item.path || (!('exactActive' in item) && pathname.startsWith(item.path + '/')) }))
  })).filter((group) => group.items.length)
  const flowName = usePublishedFlowName(context.activeWorkspaceId, flowId)
  const breadcrumbs = buildBreadcrumbs(pathname, t, flowName)
  const account = useAccountMenu()
  const themeOptions = useThemeOptions().filter((option) => option.value === 'light' || option.value === 'dark')
  return <LinkProvider component={ShellLink}>
    {/* storageKey is omitted on purpose: no persisted collapsed state, so screenshots do not depend on it. */}
    <ConsoleShell mainLabel={t('shell.mainContent')} sidebarLabel={t('shell.navigation')} navLabel={t('shell.navigation')} nav={groups} currentHref={pathname} breadcrumbs={null}
      tenants={context.tenants.filter((tenant) => tenant.state !== 'deleted').map((tenant) => ({ id: tenant.tenantId, name: tenant.displayName }))} currentTenantId={context.activeTenantId}
      onTenantSelect={context.selectTenant} tenantLabel={t('shell.tenant')} tenantPlaceholder={t('shell.selectTenant')} tenantEmptyText={t('shell.noTenants')}
      workspaces={context.workspaces.map((workspace) => ({ id: workspace.workspaceId, name: workspace.displayName }))} currentWorkspaceId={context.activeWorkspaceId ?? ''}
      onWorkspaceChange={(workspace) => context.selectWorkspace(workspace.id)} workspaceLabel={t('shell.workspace')} workspaceEmptyText={t(context.workspaces.length || context.loading ? 'shell.selectWorkspace' : 'shell.noWorkspaces')}
      hideWorkspaceContext={platformGlobal} contextRegionLabel={t('shell.context')} contextBusy={context.loading} contextStatus={<span className="console-context-status"><ContextStatus /></span>}
      user={account.user} userMenuItems={account.userMenuItems} userMenuShowTheme={false} userMenuChildren={<LocaleMenu />} onSignOut={account.onSignOut}
      usage={null} helpHref={null}
      topbar={{ breadcrumb: <LinkProvider component={ContentLink}><Breadcrumbs items={breadcrumbs} /></LinkProvider>, environment: null, search: null, notifications: null, theme: 'cycle', themeOptions, user: null }}>
      <div className="p-4 sm:p-6">
        {context.error?.status === 401 && <Alert tone="destructive" role="alert" title={t('states.forbidden.title')} description={t('shell.requestDenied')} icon={undefined} onDismiss={undefined} dismissLabel="" className="mb-4"
          actions={<Button type="button" variant="secondary" disabled={context.loading} aria-busy={context.loading} onClick={() => void (context.tenantsError ? context.reloadTenants?.() : context.reloadWorkspaces?.())}>{t('shell.retry')}</Button>} />}
        <ShellErrorBoundary key={pathname}><Suspense fallback={<StatusPage state="loading" />}><LinkProvider component={ContentLink}><Outlet /></LinkProvider></Suspense></ShellErrorBoundary>
      </div>
    </ConsoleShell>
    {account.aboutDialog}
  </LinkProvider>
}

function ContextStatus() {
  const { t } = useTranslation('common')
  const context = useConsoleContext()
  const permissions = usePermissions()
  return <>
    {permissions.isReadOnly && <span>{t('shell.readOnly')}</span>}
    {context.error && <p role="status">{context.error.status === 401 ? t('states.forbidden.title') : context.error.status === 403 ? t('states.forbidden.body') : t('states.network.body')}</p>}
  </>
}
