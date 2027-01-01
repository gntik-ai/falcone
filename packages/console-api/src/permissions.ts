// Single client-side permission source for tenant-tier roles (change: #761,
// add-console-permission-aware-tenant-roles).
//
// The console session principal already carries the effective role bag
// (`ConsoleSessionPrincipal.platformRoles` — @/lib/console-auth.ts) and the authoritative role
// intents live server-side in `packages/internal-contracts/src/authorization-model.json`
// (`permission_matrix.tenant`). Before this change, permission logic was scattered and
// incomplete across the console: `useWizardPermissionCheck` (console-wizards.ts) only modeled
// `superadmin`/`platform_operator`/`tenant_owner`/`workspace_admin`; `ConsoleQuotasPage` hand-rolled
// an `isSuperadmin` check; nothing modeled `tenant_viewer`/`tenant_developer` at all. This module is
// the ONE place that mirrors the matrix at the granularity the UI needs, so every call site can
// delegate here instead of re-deriving its own role logic.
//
// This is a pure, client-side read with NO new backend call — and it stays defense-in-depth only:
// the server continues to enforce the real authorization decision (403). Hiding/disabling an
// affordance here shapes the experience so a role never has to "try and fail" to discover what it
// cannot do; it does not, by itself, secure anything.
import model from '../../internal-contracts/src/authorization-model.json'
import { readConsoleShellSession } from './session'

// Actions the console UI actually renders affordances for. Kept deliberately coarse — mirroring
// every leaf action in authorization-model.json's `permission_matrix` would add drift risk for no
// UI value (the console never renders per-leaf-action controls); each `PermissionAction` below maps
// to one or more leaf actions in the model (see the comment above each entry in `ACTION_ALLOWED_ROLES`).
export type PermissionAction =
  | 'tenant.plan.read'
  | 'tenant.allocation.read'
  | 'tenant.members.read'
  | 'tenant.quota.read'
  | 'tenant.auth-config.read'
  | 'tenant.auth-config.manage'
  | 'tenant.create'
  | 'tenant.workspaces.create'
  | 'tenant.members.manage'
  | 'iam.clients.manage'
  | 'workspace.write'
  | 'workspace.functions.invoke'
  | 'function.invoke'
  | 'function.deploy'
  | 'function.update'
  | 'function.delete'
  | 'function.rollback'
  | 'tenant.audit.read'
  | 'flow.approval.decide'
  | 'flow.run'
  | WorkspaceDataAction

/** Bucket and topic affordances. `bucket.manage` is deleting or exporting a whole bucket. */
export type WorkspaceDataAction = 'bucket.read' | 'bucket.write' | 'bucket.admin' | 'bucket.manage' | 'topic.publish'

export type ConsoleRoleTone = 'read-only' | 'write-capable' | 'unknown'

interface RoleCatalogEntry {
  id: string
  label: string
  tone: ConsoleRoleTone
  // Shown by `denyReason()` when this is the principal's highest-ranked role and the requested
  // action is denied. `null` for roles that are write-capable in the common case (they still fall
  // back to a generic reason for the rarer narrowly-denied action, e.g. `iam.clients.manage`).
  reason: string | null
}

// Ordered by descending privilege — the first entry present in `platformRoles` wins for
// `highestRoleLabel`/`highestRoleTone`. Platform-tier roles are a superset bypass (see
// `PLATFORM_BYPASS_ROLES`), except actions with explicit server role gates.
const ROLE_CATALOG: RoleCatalogEntry[] = [
  { id: 'superadmin', label: 'Superadmin', tone: 'write-capable', reason: null },
  { id: 'platform_admin', label: 'Admin de plataforma', tone: 'write-capable', reason: null },
  { id: 'platform_operator', label: 'Operador de plataforma', tone: 'write-capable', reason: null },
  { id: 'platform_team', label: 'Equipo de plataforma', tone: 'write-capable', reason: null },
  { id: 'tenant_owner', label: 'Propietario', tone: 'write-capable', reason: null },
  { id: 'tenant_admin', label: 'Administrador', tone: 'write-capable', reason: null },
  { id: 'workspace_owner', label: 'Propietario de área de trabajo', tone: 'write-capable', reason: null },
  { id: 'workspace_admin', label: 'Administrador de área de trabajo', tone: 'write-capable', reason: null },
  { id: 'workspace_developer', label: 'Developer de área de trabajo', tone: 'write-capable', reason: null },
  {
    id: 'tenant_developer',
    label: 'Developer · solo lectura',
    tone: 'read-only',
    reason:
      'Tu rol (Developer · solo lectura) permite consultar el contexto de la organización y del área de trabajo, pero no crear, modificar ni eliminar recursos. Contacta con un administrador de la organización si necesitas este acceso.'
  },
  {
    id: 'tenant_viewer',
    label: 'Viewer · solo lectura',
    tone: 'read-only',
    reason:
      'Tu rol (Viewer · solo lectura) permite consultar dashboards, auditoría y permisos efectivos, pero no crear, modificar ni eliminar recursos. Contacta con un administrador de la organización si necesitas este acceso.'
  }
]

const ROLE_CATALOG_BY_ID = new Map(ROLE_CATALOG.map((entry) => [entry.id, entry]))

// Platform-tier roles bypass coarse console actions. Scoped Function capabilities and explicit
// server role gates do not use this bypass. `superadmin`/`platform_admin`/`platform_operator` mirror
// console-principal.ts::hasPlatformInventoryAccess exactly. `platform_team` is NOT part of that
// function (nor does it appear anywhere in
// packages/internal-contracts/src/authorization-model.json) — its only precedent in this codebase is
// workspace-secrets-access.ts::SECRETS_PRIVILEGED_ROLES, which already treats it as a
// tenant-admin-equivalent platform role for the Workspace Secrets gate. Included here for consistency
// with that precedent; behavior for the other three roles is unchanged.
const PLATFORM_BYPASS_ROLES = new Set(['superadmin', 'platform_admin', 'platform_operator', 'platform_team'])

// Tenant/workspace-tier roles that are write-capable at the console's coarse granularity. A
// principal with none of these and no scoped Function capability is treated as read-only —
// this INCLUDES an empty or unrecognized role list (fail-closed for writes), matching the fail-safe
// idiom already established by `workspace-secrets-access.ts` and `structural-write-access.ts`.
export const WORKSPACE_WRITE_CAPABLE_ROLES = new Set([
  ...PLATFORM_BYPASS_ROLES,
  'tenant_owner',
  'tenant_admin',
  'workspace_owner',
  'workspace_admin'
])

// The console's `structural-write-access.ts::canPerformStructuralWrites` gate — used by pages that
// mirror a genuine BACKEND role gate (e.g. `ConsoleEventsDataPage`'s create-topic/publish controls) —
// must match the backend's role set EXACTLY, not the broader `WORKSPACE_WRITE_CAPABLE_ROLES` above.
// `WORKSPACE_WRITE_CAPABLE_ROLES` includes `platform_operator`/`platform_team` (platform-tier roles
// treated as a console-wide bypass everywhere else — see `PLATFORM_BYPASS_ROLES`), but the backend's
// `WRITE_CAPABLE_ADMIN_ROLES` (`apps/control-plane-executor/src/runtime/auth-roles.mjs`) does NOT: a
// `platform_operator`/`platform_team` caller gets a real `403` from a structural write there. Round-2
// review (#761): reusing `WORKSPACE_WRITE_CAPABLE_ROLES` for this gate caused the console to enable
// controls the backend then 403s for those two roles — the exact "enabled-then-403" anti-pattern this
// change exists to remove. Kept as a literal, explicit list (not derived from
// `WORKSPACE_WRITE_CAPABLE_ROLES` minus platform roles) so it stays trivially diffable against
// `auth-roles.mjs` if that set ever changes.
export const STRUCTURAL_WRITE_ADMIN_ROLES = new Set([
  'tenant_owner',
  'tenant_admin',
  'workspace_owner',
  'workspace_admin',
  'platform_admin',
  'superadmin'
])

// These are explicit API gates, with no platform or tenant administration bypass.
const FUNCTION_MUTATION_ROLES = new Set(['workspace_owner', 'workspace_admin', 'workspace_developer'])
const FUNCTION_INVOKE_ROLES = new Set(['workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_operator', 'service_account', 'workspace_service_account', 'developer_external'])

// Coarse action allow-lists and explicit Function role gates. Function capabilities additionally
// enforce the API workspace scope in canPerformFunctionAction.
const ACTION_ALLOWED_ROLES: Record<Exclude<PermissionAction, WorkspaceDataAction>, Set<string>> = {
  // server.mjs maps platform_admin/operator to superadmin/internal and tenant_admin to tenant_owner.
  'tenant.plan.read': new Set(['superadmin', 'platform_admin', 'platform_operator', 'tenant_owner', 'tenant_admin']),
  'tenant.allocation.read': new Set(['superadmin', 'platform_admin', 'platform_operator', 'tenant_owner', 'tenant_admin']),
  'tenant.members.read': new Set(['superadmin', 'platform_admin', 'platform_operator', 'tenant_owner', 'tenant_admin']),
  // Metrics reads use an explicit tenant administration or trusted platform gate.
  'tenant.quota.read': new Set(['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor', 'tenant_owner', 'tenant_admin']),
  'function.invoke': FUNCTION_INVOKE_ROLES,
  'function.deploy': FUNCTION_MUTATION_ROLES,
  'function.update': FUNCTION_MUTATION_ROLES,
  'function.delete': FUNCTION_MUTATION_ROLES,
  'function.rollback': FUNCTION_MUTATION_ROLES,
  // Mirrors FUNCTION_INVOKE_ROLES in fn-handlers.mjs; platform read access grants no invocation bypass.
  'workspace.functions.invoke': FUNCTION_INVOKE_ROLES,
  'tenant.auth-config.read': new Set(['superadmin', 'platform_admin', 'platform_operator', 'tenant_owner', 'tenant_admin']),
  'tenant.auth-config.manage': new Set(['superadmin', 'tenant_owner', 'tenant_admin']),
  // No tenant-tier role can create a NEW tenant (that is a platform-tier action, absent from
  // `permission_matrix.tenant` entirely) — only the platform bypass applies.
  'tenant.create': new Set(),
  // `tenant.workspaces.create` — allowed for tenant_owner/tenant_admin in the model; workspace_owner/
  // workspace_admin included for parity with the coarse workspace-tier gates used elsewhere.
  'tenant.workspaces.create': new Set(['tenant_owner', 'tenant_admin', 'workspace_owner', 'workspace_admin']),
  // `tenant.members.manage` — allowed for tenant_owner/tenant_admin in the model.
  'tenant.members.manage': new Set(['tenant_owner', 'tenant_admin', 'workspace_owner', 'workspace_admin']),
  // IAM client management (Auth surface) — narrower than the other tenant-tier actions: the route
  // itself is superadmin-gated (RequireSuperadminRoute in router.tsx), so this extends the ORIGINAL
  // `useWizardPermissionCheck('manage_iam')` behavior (workspace_owner/workspace_admin only;
  // tenant_owner/tenant_admin excluded) — behavior unchanged.
  'iam.clients.manage': new Set(['workspace_owner', 'workspace_admin']),
  // Workspace runtime writes — `database.write/admin`, `bucket.write/admin`, `topic.publish`,
  // `service_account.rotate/credentials.issue/revoke`, and (until flows
  // gain a dedicated leaf action — see companion bug #760) flow drafting: ALL denied for
  // tenant_viewer/tenant_developer in the model, allowed for tenant_owner/tenant_admin at the
  // console's coarse, defense-in-depth granularity (the session carries no per-workspace role).
  // Function mutations and invocation use the separate scoped capabilities above.
  'workspace.write': new Set(['tenant_owner', 'tenant_admin', 'workspace_owner', 'workspace_admin']),
  // `tenant.audit.read` — allowed for tenant_viewer, DENIED for tenant_developer in the model. This
  // is the one action where the viewer has strictly MORE read access than the developer.
  'tenant.audit.read': new Set(['tenant_owner', 'tenant_admin', 'tenant_viewer', 'workspace_owner', 'workspace_admin']),
  // Deciding a waiting approval step: the audiences of `signalFlowExecution` in the public route
  // catalog, so it is exactly who may send that signal (viewers and developers included).
  'flow.run': new Set(['superadmin', 'platform_admin', 'tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer',
    'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_viewer']),
  'flow.approval.decide': new Set(['tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer',
    'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_viewer'])
}

const FAIL_CLOSED_REASON =
  'Tu sesión actual no tiene un rol con permisos de escritura reconocido. Contacta con un administrador de la organización si crees que esto es un error.'

const GENERIC_DENY_REASON =
  'Tu rol actual no incluye este permiso. Contacta con un administrador de la organización o del área de trabajo si necesitas este acceso.'

export interface ConsolePermissions {
  /** Raw `platformRoles` bag the decision was computed from. */
  roles: string[]
  /** True when the principal holds no coarse write role or scoped Function capability (fail-closed for
   *  an empty or unrecognized role list — never true for tenant_owner/tenant_admin/platform roles). */
  isReadOnly: boolean
  /** Humanized label for the principal's highest-ranked known role (e.g. "Viewer · solo lectura"). */
  highestRoleLabel: string
  /** Visual tone for the role badge/chip. */
  highestRoleTone: ConsoleRoleTone
  /** True when `action` is permitted for the principal's roles. */
  can(action: PermissionAction): boolean
  /** Role-aware, localized explanation for why `action` is denied — `null` when it is allowed. */
  denyReason(action: PermissionAction): string | null
}

function resolveHighestRole(roles: readonly string[]): RoleCatalogEntry | null {
  for (const entry of ROLE_CATALOG) {
    if (roles.includes(entry.id)) {
      return entry
    }
  }
  return null
}

function isActionAllowed(roles: readonly string[], action: Exclude<PermissionAction, WorkspaceDataAction>): boolean {
  // These API reads and operations use explicit role gates rather than the platform bypass.
  if (action === 'tenant.plan.read' || action === 'tenant.allocation.read' || action === 'tenant.members.read' || action === 'tenant.auth-config.read' || action === 'tenant.auth-config.manage' || action === 'tenant.quota.read' || action === 'flow.run') return roles.some((role) => ACTION_ALLOWED_ROLES[action].has(role))
  if (roles.some((role) => PLATFORM_BYPASS_ROLES.has(role))) {
    return true
  }
  const allowedRoles = ACTION_ALLOWED_ROLES[action]
  return roles.some((role) => allowedRoles.has(role))
}

/**
 * Pure computation of the effective console permissions for a `platformRoles` bag.
 * Function actions also require verified scope; without it they fail closed. Exported
 * separately from `useConsolePermissions()` so non-hook call sites (and tests) can compute the same
 * decision without depending on the console session singleton.
 */
export function getConsolePermissions(roles: readonly string[] | null | undefined, functionScope?: { identity: FunctionIdentity; workspace: FunctionWorkspace }): ConsolePermissions {
  const roleList = Array.isArray(roles) ? roles.filter((role): role is string => typeof role === 'string' && role.length > 0) : []
  const highestRole = resolveHighestRole(roleList)

  const highestRoleLabel = highestRole?.label ?? (roleList.length === 0 ? 'Sin rol asignado' : 'Rol sin permisos de escritura reconocidos')
  const highestRoleTone: ConsoleRoleTone = highestRole?.tone ?? (roleList.length === 0 ? 'unknown' : 'read-only')

  function can(action: PermissionAction): boolean {
    if (action.startsWith('function.') || action === 'workspace.functions.invoke') {
      if (!functionScope) return false
      const operation = action === 'workspace.functions.invoke' ? 'invoke' : action.slice('function.'.length)
      return canPerformFunctionAction({ ...functionScope.identity, roles: roleList }, functionScope.workspace, operation as 'deploy' | 'update' | 'delete' | 'rollback' | 'invoke')
    }
    if (isWorkspaceDataAction(action)) return canPerformWorkspaceDataAction({ ...functionScope?.identity, roles: roleList }, functionScope?.workspace, action)
    return isActionAllowed(roleList, action)
  }

  function denyReason(action: PermissionAction): string | null {
    if (can(action)) {
      return null
    }
    if (highestRole?.reason) {
      return highestRole.reason
    }
    if (roleList.length === 0 || !highestRole) {
      return FAIL_CLOSED_REASON
    }
    return GENERIC_DENY_REASON
  }

  // Invocation alone is not a mutation; scoped deploy permission also permits Function writes.
  const isReadOnly = !roleList.some((role) => WORKSPACE_WRITE_CAPABLE_ROLES.has(role))
    && !can('function.deploy')

  return { roles: roleList, isReadOnly, highestRoleLabel, highestRoleTone, can, denyReason }
}

/**
 * Console-wide permission hook. Reads the persisted shell session once per call (the console
 * session is not a reactive store — this mirrors the existing convention in
 * `useWizardPermissionCheck`/`ConsoleQuotasPage`). No new backend request.
 */
export function useConsolePermissions(): ConsolePermissions {
  const session = readConsoleShellSession()
  return getConsolePermissions(session?.principal?.platformRoles)
}

export interface FunctionIdentity {
  roles?: readonly string[]
  tenantId?: string
  workspaceId?: string
  workspaceIds?: readonly string[]
  actorType?: string
}
export interface FunctionWorkspace { id: string; tenant_id: string }

/** Mirrors the API mutation and invoke gates, including verified workspace scope. */
export function canPerformFunctionAction(identity: FunctionIdentity | null | undefined, workspace: FunctionWorkspace, action: 'deploy' | 'update' | 'delete' | 'rollback' | 'invoke'): boolean {
  if (!identity || !workspace.id || !workspace.tenant_id || identity.tenantId !== workspace.tenant_id) return false
  const roles: readonly string[] = Array.isArray(identity.roles) ? identity.roles : []
  if (action !== 'invoke') {
    return roles.some((role) => ACTION_ALLOWED_ROLES[`function.${action}`].has(role))
      && [identity.workspaceId, ...(Array.isArray(identity.workspaceIds) ? identity.workspaceIds : [])].filter(Boolean).map(String).includes(String(workspace.id))
  }
  if (!roles.some((role) => ACTION_ALLOWED_ROLES['workspace.functions.invoke'].has(role))) return false
  if (identity.actorType === 'superadmin' || identity.actorType === 'internal') return true
  if (roles.some((role) => role === 'tenant_owner' || role === 'tenant_admin')) return true
  const bound = Array.isArray(identity.workspaceIds) && identity.workspaceIds.includes(workspace.id)
  return Object.entries(model.permission_matrix).some(([scope, entries]) => entries.some((entry) =>
    roles.includes(entry.role) && (
      (entry.allowed_actions as string[]).some((action) => action === 'function.invoke' || action === 'function.admin')
        && (scope === 'platform' ? entry.role === 'platform_admin' : scope === 'tenant' || bound)
      || scope === 'tenant' && bound
    )))
}

const WORKSPACE_DATA_ACTIONS: ReadonlySet<string> = new Set<WorkspaceDataAction>(['bucket.read', 'bucket.write', 'bucket.admin', 'bucket.manage', 'topic.publish'])
const isWorkspaceDataAction = (action: PermissionAction): action is WorkspaceDataAction => WORKSPACE_DATA_ACTIONS.has(action)

/** Mirrors the API gates of the bucket and topic routes: the model's workspace roles in a bound
 *  workspace, the tenant's owner/administrator, or a superadmin (`platform_admin` is one to the API). */
export function canPerformWorkspaceDataAction(identity: FunctionIdentity, workspace: FunctionWorkspace | undefined, action: WorkspaceDataAction): boolean {
  const roles: readonly string[] = Array.isArray(identity.roles) ? identity.roles : []
  if (roles.includes('superadmin') || roles.includes('platform_admin')) return true
  if (!workspace?.id || !workspace.tenant_id || identity.tenantId !== workspace.tenant_id) return false
  if (roles.some((role) => role === 'tenant_owner' || role === 'tenant_admin')) return true
  // Deleting and exporting a bucket stay with tenant administration.
  if (action === 'bucket.manage') return false
  if (!identity.workspaceIds?.includes(workspace.id)) return false
  const granting: string[] = action === 'bucket.read' ? ['bucket.read', 'bucket.admin'] : [action]
  return model.permission_matrix.workspace.some((entry) =>
    roles.includes(entry.role) && (entry.allowed_actions as string[]).some((allowed) => granting.includes(allowed)))
}

/** Mirrors workspace-authz: platform and tenant administrators bypass verified bindings. */
export function hasConsoleWorkspaceRole(roles: readonly string[], workspaceIds: readonly string[], workspaceId: string): boolean {
  if (roles.some((role) => ['superadmin', 'platform_admin', 'platform_operator', 'tenant_owner', 'tenant_admin'].includes(role))) return true
  return workspaceIds.includes(workspaceId) && [...model.permission_matrix.workspace, ...model.permission_matrix.tenant].some((entry) => roles.includes(entry.role))
}
