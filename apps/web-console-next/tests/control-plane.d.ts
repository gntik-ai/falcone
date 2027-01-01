declare module '*metrics-handlers.mjs' {
  export const METRICS_HANDLERS: Record<string, (context: Record<string, unknown>) => Promise<{ statusCode: number }>>
}
declare module '*tenant-user-handlers.mjs' {
  export function listTenantUsers(context: Record<string, unknown>): Promise<{ statusCode: number }>
}
declare module '*tenant-scope.mjs' {
  export function canManageTenant(identity: unknown, tenantId: string): boolean
}
declare module '*tenant-effective-entitlements-get.mjs' {
  export function main(context: Record<string, unknown>): Promise<{ statusCode: number }>
}
declare module '*tenant-workspace-allocation-summary-get.mjs' {
  export function main(context: Record<string, unknown>): Promise<{ statusCode: number }>
}
declare module '*workspace-authz.mjs' {
  export function canAccessWorkspace(identity: unknown, record: unknown, actions: readonly string[]): boolean
}
