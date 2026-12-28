// The roles that see the AI provider page. The server still decides every read and write.
export const hasAiProviderAccess = (roles: readonly string[]) =>
  roles.some((role) => ['tenant_owner', 'tenant_admin', 'superadmin'].includes(role))
