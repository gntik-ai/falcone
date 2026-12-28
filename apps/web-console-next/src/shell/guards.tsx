import type { ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { canManageWorkspaceSecrets } from '@in-falcone/console-api/workspace-secrets-access'
import { RouteState } from './RouteState'
import { hasAiProviderAccess } from './aiProviderAccess'
import { useConsoleContext } from './context'
import { useSession } from './session'
import { firstPermittedConsolePath } from './navigation'
import type { GuardKind } from './routes'

export function Guard({ kind, children, denialTitle, denialDescription }: { kind: GuardKind; children: ReactNode; denialTitle?: string; denialDescription?: string }) {
  const session = useSession()
  const { activeWorkspaceId } = useConsoleContext()
  const roles = session?.principal?.platformRoles ?? []
  const allowed = kind === 'superadmin' ? roles.includes('superadmin') : kind === 'observer'
    ? roles.some((role) => ['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor'].includes(role))
    : kind === 'ai-provider' ? hasAiProviderAccess(roles)
    : canManageWorkspaceSecrets(session, activeWorkspaceId)
  return allowed ? children : <RouteState state="forbidden" title={denialTitle} description={denialDescription} />
}
export function ConsoleIndexRedirect() {
  const session = useSession()
  return <Navigate replace to={firstPermittedConsolePath(session?.principal?.platformRoles ?? [])} />
}
