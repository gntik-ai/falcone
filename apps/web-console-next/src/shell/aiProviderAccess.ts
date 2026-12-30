// Who sees the AI provider page and who gets its forms. The server still decides every read and write.
const BROAD_WRITERS = ['tenant_owner', 'tenant_admin', 'platform_admin', 'superadmin']
const WORKSPACE_WRITERS = ['workspace_owner', 'workspace_admin']
const READERS = ['tenant_developer', 'tenant_viewer', 'workspace_developer', 'workspace_viewer']

export const hasAiProviderAccess = (roles: readonly string[]) =>
  roles.some((role) => [...BROAD_WRITERS, ...WORKSPACE_WRITERS, ...READERS].includes(role))

// A workspace owner or administrator changes only the workspaces they belong to.
export const canChangeAiProvider = (roles: readonly string[], workspaceIds: readonly string[], workspaceId: string) =>
  roles.some((role) => BROAD_WRITERS.includes(role) || (WORKSPACE_WRITERS.includes(role) && workspaceIds.includes(workspaceId)))
