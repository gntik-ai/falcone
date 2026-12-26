import { createContext, useContext, type ReactNode } from 'react'
import { getConsolePermissions, canPerformFunctionAction } from '@in-falcone/console-api/permissions'
import { useSession } from './session'

const PermissionsContext = createContext(getConsolePermissions([]))
export function PermissionsProvider({ children }: { children: ReactNode }) {
  const session = useSession()
  return <PermissionsContext.Provider value={getConsolePermissions(session?.principal?.platformRoles)}>{children}</PermissionsContext.Provider>
}
export const usePermissions = () => useContext(PermissionsContext)

export function useFunctionPermissions(tenantId: string, workspaceId: string) {
  const session = useSession()
  const identity = { roles: session?.principal?.platformRoles, tenantId: session?.principal?.tenantIds?.includes(tenantId) ? tenantId : undefined,
    workspaceIds: session?.principal?.workspaceIds }
  return {
    canMutate: canPerformFunctionAction(identity, { id: workspaceId, tenant_id: tenantId }, 'deploy'),
    canInvoke: canPerformFunctionAction(identity, { id: workspaceId, tenant_id: tenantId }, 'invoke')
  }
}
