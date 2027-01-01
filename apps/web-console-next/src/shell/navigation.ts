import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import { hasWorkspaceSecretsPrivilegedRole } from '@in-falcone/console-api/workspace-secrets-access'
import { matchPath } from 'react-router-dom'
import { pendingConsoleRoutes } from './routes'
import { hasAiProviderAccess } from './aiProviderAccess'
import { Activity, Database, FolderKanban, Gauge, KeyRound, KeySquare, LayoutDashboard, LogIn, PieChart, Rocket, Server, Settings, Shield, Sparkles, Users, Workflow } from 'lucide-react'

// Application destinations and role visibility for the console shell.
export const navigation = [
  { path: '/console/runtime', key: 'runtime', requiresObserverAccess: true, group: 'main', icon: Activity },
  { path: '/console/overview', key: 'overview', group: 'main', icon: LayoutDashboard },
  { path: '/console/my-plan', key: 'my-plan', exactActive: true, group: 'main', icon: Gauge, hiddenForAction: 'tenant.plan.read' },
  { path: '/console/my-plan/allocation', key: 'my-plan-allocation', group: 'main', icon: PieChart, hiddenForAction: 'tenant.allocation.read' },
  { path: '/console/tenants', key: 'tenants', group: 'main', icon: Shield, requiresPlatformInventoryAccess: true },
  { path: '/console/workspaces', key: 'workspaces', group: 'main', icon: FolderKanban, restrictedForAction: 'tenant.workspaces.create' },
  { path: '/console/database', key: 'database', group: 'workspace', icon: Database, restrictedForAction: 'workspace.write' },
  { path: '/console/mcp/servers', key: 'mcp-servers', group: 'functions', icon: Server },
  { path: '/console/flows', key: 'flows', group: 'functions', icon: Workflow },
  { path: '/console/functions-registry', key: 'functions-registry', group: 'functions', icon: Settings, restrictedForAction: 'workspace.write' },
  { path: '/console/functions', key: 'functions', exactActive: true, group: 'functions', icon: Workflow, restrictedForAnyAction: ['function.deploy', 'function.invoke'] },
  { path: '/console/functions/data', key: 'functions-data', group: 'functions', icon: Rocket, restrictedForAnyAction: ['function.deploy', 'function.invoke'] },
  { path: '/console/iam-access', key: 'iam-access', group: 'administration', icon: Shield, requiresSuperadminAccess: true },
  { path: '/console/members', key: 'members', group: 'administration', icon: Users, hiddenForAction: 'tenant.members.read' },
  { path: '/console/plans', key: 'plans', group: 'administration', icon: FolderKanban, requiresSuperadminAccess: true },
  { path: '/console/auth', key: 'auth', group: 'administration', icon: Shield, requiresSuperadminAccess: true },
  { path: '/console/auth-config', key: 'auth-config', group: 'administration', icon: LogIn, hiddenForAction: 'tenant.auth-config.read' },
  { path: '/console/postgres', key: 'postgres', group: 'dataPlane', icon: Database },
  { path: '/console/mongo', key: 'mongo', group: 'dataPlane', icon: Database },
  { path: '/console/kafka', key: 'kafka', group: 'dataPlane', icon: Activity },
  { path: '/console/postgres/data', key: 'postgres-data', group: 'dataPlane', icon: Database },
  { path: '/console/mongo/data', key: 'mongo-data', group: 'dataPlane', icon: Database },
  { path: '/console/events/data', key: 'events-data', group: 'dataPlane', icon: Activity },
  { path: '/console/realtime/changes', key: 'realtime-changes', group: 'dataPlane', icon: Activity },
  { path: '/console/operations', key: 'operations', group: 'operations', icon: Activity },
  { path: '/console/storage', key: 'storage', group: 'dataPlane', icon: Database },
  { path: '/console/observability', key: 'observability', group: 'operations', icon: Activity },
  { path: '/console/service-accounts', key: 'service-accounts', group: 'operations', icon: KeySquare, restrictedForAction: 'workspace.write' },
  { path: '/console/workspace-secrets', key: 'workspace-secrets', group: 'operations', icon: KeyRound, requiresWorkspaceSecretsAccess: true, restrictedForAction: 'workspace.write' },
  { path: '/console/ai-provider', key: 'ai-provider', group: 'operations', icon: Sparkles, requiresAiProviderAccess: true },
  { path: '/console/quotas', key: 'quotas', group: 'operations', icon: Activity, restrictedForAction: 'tenant.quota.read', hiddenForAction: 'tenant.quota.read' }
] as const

export const navigationGroups = ['main', 'workspace', 'functions', 'administration', 'dataPlane', 'operations', 'restricted'] as const

export function isMigratedRoute(href: string) {
  if (!href.startsWith('/console/')) return false
  const pathname = href.split(/[?#]/, 1)[0]
  // Settings is a migrated lazy route declared separately from pending pages.
  if (pathname === '/console/settings') return true
  // Prefer the most specific route (including unmarked child routes).
  const routes = [...pendingConsoleRoutes].sort((a, b) =>
    b.path.split('/').length - a.path.split('/').length ||
    a.path.split(':').length - b.path.split(':').length)
  return routes.find((route) => matchPath(`/console/${route.path}`, pathname))?.migrated === true
}

export function canOpenNavigationPath(path: string, roles: readonly string[], workspaceIds: readonly string[] = []): boolean {
  path = path.split(/[?#]/, 1)[0]
  const item = [...navigation].sort((a, b) => b.path.length - a.path.length)
    .find((item) => path === item.path || path.startsWith(item.path + '/'))
  if (!item) {
    if (path === '/console/settings') return true
    const route = pendingConsoleRoutes.find((route) => matchPath(`/console/${route.path}`, path))
    if (!route) return false
    if (route.guard === 'superadmin') return roles.includes('superadmin')
    if (route.guard === 'observer') return roles.some((role) => ['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor'].includes(role))
    if (route.guard === 'ai-provider') return hasAiProviderAccess(roles)
    return route.guard !== 'secrets' || hasWorkspaceSecretsPrivilegedRole(roles) || workspaceIds.length > 0
  }
  if ('requiresWorkspaceSecretsAccess' in item && !hasWorkspaceSecretsPrivilegedRole(roles) && workspaceIds.length === 0) return false
  if ('requiresAiProviderAccess' in item && !hasAiProviderAccess(roles)) return false
  if ('requiresSuperadminAccess' in item && !roles.includes('superadmin')) return false
  if ('requiresPlatformInventoryAccess' in item && !roles.some((role) => ['superadmin', 'platform_admin', 'platform_operator'].includes(role))) return false
  if ('requiresObserverAccess' in item && !roles.some((role) => ['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor'].includes(role))) return false
  if (item.key === 'observability' && !roles.some((role) => ['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor', 'tenant_owner', 'tenant_admin'].includes(role))) return false
  return true
}
export function firstPermittedConsolePath(roles: readonly string[]): string {
  return pendingConsoleRoutes.map((route) => `/console/${route.path}`).find((path) => canOpenNavigationPath(path, roles)) ?? '/console/overview'
}

/** Visibility only: direct routes retain their own access-denied state. */
export function isNavigationVisible(path: string, roles: readonly string[], workspaceIds: readonly string[] = []): boolean {
  const item = navigation.find((entry) => entry.path === path)
  return canOpenNavigationPath(path, roles, workspaceIds)
    && (!item || !('hiddenForAction' in item) || getConsolePermissions(roles).can(item.hiddenForAction))
}
