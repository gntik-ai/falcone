import type { ConsoleShellSession } from '@in-falcone/console-api/session'
import { consoleAuthConfig } from '@in-falcone/console-api/config'

const organizationKey = 'in-falcone.console-login-organization'

export function readLoginOrganization(): string {
  try { return localStorage.getItem(organizationKey) ?? '' } catch { return '' }
}

export function rememberLoginOrganization(organization: string): void {
  try { localStorage.setItem(organizationKey, organization.trim()) } catch { /* Storage disabled. */ }
}

export function loginDestination(organization: string): string {
  const target = new URL(consoleAuthConfig.loginPath, window.location.origin)
  if (organization) target.searchParams.set('tenantId', organization)
  return target.pathname + target.search
}

export function sessionOrganization(session: ConsoleShellSession | null): string {
  if (session?.tenantId) return session.tenantId
  const roles = session?.principal?.platformRoles ?? []
  if (roles.some((role) => role === 'superadmin' || role.startsWith('platform_'))) return ''
  return session?.principal?.tenantIds?.[0] ?? ''
}
