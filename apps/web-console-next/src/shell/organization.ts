import type { ConsoleShellSession } from '@in-falcone/console-api/session'

const organizationKey = 'in-falcone.console-login-organization'

export function readLoginOrganization(): string {
  try {
    const organization = sessionStorage.getItem(organizationKey)
    if (organization !== null) return organization
  } catch { /* Tab storage disabled. */ }
  try { return localStorage.getItem(organizationKey) ?? '' } catch { return '' }
}

export function rememberLoginOrganization(organization: string): void {
  try { sessionStorage.setItem(organizationKey, organization.trim()) } catch { /* Storage disabled. */ }
  try { localStorage.setItem(organizationKey, organization.trim()) } catch { /* Storage disabled. */ }
}

export function sessionOrganization(session: ConsoleShellSession | null): string {
  if (session?.tenantId) return session.tenantId
  const roles = session?.principal?.platformRoles ?? []
  if (roles.some((role) => role === 'superadmin' || role.startsWith('platform_'))) return ''
  return session?.principal?.tenantIds?.[0] ?? ''
}
