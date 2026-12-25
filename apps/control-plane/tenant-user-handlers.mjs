// Tenant membership read model. Identity-provider calls stay within the tenant realm.
import * as store from './tenant-store.mjs';
import { kcAdmin, safeKeycloakAdminMessage } from './kc-admin.mjs';
import { canManageTenant } from './tenant-scope.mjs';
import { recordAuditEvent, recordAuditEventInTransaction } from './audit-store.mjs';

const ok = (statusCode, body) => ({ statusCode, body });
const err = (statusCode, code, message) => ({ statusCode, body: { code, message } });
const ROLE_READ_CONCURRENCY = 8;

export async function listTenantUsers(ctx) {
  const tenant = await (ctx.store ?? store).getTenant(ctx.pool, ctx.params.tenantId);
  if (!tenant) return err(404, 'TENANT_NOT_FOUND', 'Tenant not found');
  if (!canManageTenant(ctx.identity, tenant.id)) {
    return err(403, 'FORBIDDEN', 'Requires a tenant owner or administrator');
  }
  const kc = ctx.kcAdmin ?? kcAdmin;
  try {
    const max = Number(ctx.params.max ?? ctx.query?.max ?? 100);
    const first = Number(ctx.query?.first ?? 0);
    if (!Number.isInteger(max) || max < 1 || max > 1000 || !Number.isSafeInteger(first) || first < 0)
      return err(400, 'VALIDATION_ERROR', 'Invalid user pagination');
    const users = await kc.listUsers(tenant.iam_realm, { max, first });
    const items = [];
    // Bound concurrent role reads against Keycloak while preserving list order.
    for (let offset = 0; offset < users.length; offset += ROLE_READ_CONCURRENCY) {
      const batch = await Promise.all(users.slice(offset, offset + ROLE_READ_CONCURRENCY).map(async user => ({
        id: user.id, username: user.username, email: user.email, enabled: user.enabled,
        firstName: user.firstName, lastName: user.lastName, createdTimestamp: user.createdTimestamp,
        workspaceId: attribute(user.attributes?.workspace_id) ?? null,
        roles: (await kc.listUserRealmRoles(tenant.iam_realm, user.id))
          .map(role => role.name).filter(name => name && !name.startsWith('default-roles'))
      })));
      items.push(...batch.map(user => ({ ...user, workspaceRole: user.roles.find(role => WORKSPACE_ROLES.includes(role)) ?? null })));
    }
    return ok(200, { items, total: items.length, realm: tenant.iam_realm, page: { after: users.length === max ? String(first + max) : null } });
  } catch (error) {
    const status = Number(error?.statusCode ?? error?.kcStatus);
    return err(status >= 400 && status < 500 ? status : 502, 'IAM_LIST_TENANT_USERS_FAILED', safeKeycloakAdminMessage(error));
  }
}

const WORKSPACE_ROLES = ['workspace_viewer', 'workspace_developer', 'workspace_admin'];
const attribute = value => Array.isArray(value) ? value[0] : value;
const notFound = () => err(404, 'NOT_FOUND', 'Tenant, user or workspace not found');

// Avoid occupying multiple pool connections for the same user's pending mutations.
const mutations = new Map();
async function mutateWorkspaceAccess(ctx, remove) {
  const key = JSON.stringify([ctx.params.tenantId, ctx.params.userId]);
  const previous = mutations.get(key) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(() => withWorkspaceAccessLock(ctx, key, remove));
  mutations.set(key, pending);
  try { return await pending; }
  finally { if (mutations.get(key) === pending) mutations.delete(key); }
}
// A database lock also serializes requests handled by different control-plane replicas.
async function withWorkspaceAccessLock(ctx, key, remove) {
  if (typeof ctx.pool?.connect !== 'function') return changeWorkspaceAccess(ctx, remove);
  let client, committed = false;
  try {
    client = await ctx.pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::int8)', [`workspace-access:${key}`]);
    return await changeWorkspaceAccess({ ...ctx, pool: client, recordAuditEvent: async (_db, event) => {
      await recordAuditEventInTransaction(client, event);
      await client.query('COMMIT');
      committed = true;
    } }, remove);
  } catch (error) {
    return err(502, 'WORKSPACE_ACCESS_FAILED', safeKeycloakAdminMessage(error));
  } finally {
    if (client) {
      if (!committed) { try { await client.query('ROLLBACK'); } catch { /* preserve the operation error */ } }
      client.release();
    }
  }
}
export const putWorkspaceAccess = ctx => mutateWorkspaceAccess(ctx, false);
export const deleteWorkspaceAccess = ctx => mutateWorkspaceAccess(ctx, true);

async function changeWorkspaceAccess(ctx, remove) {
  const st = ctx.store ?? store, kc = ctx.kcAdmin ?? kcAdmin;
  const { tenantId, userId } = ctx.params;
  const identity = ctx.identity;
  if (identity?.tenantId && identity.tenantId !== tenantId
      && !['superadmin', 'internal'].includes(identity.actorType)) return notFound();
  const tenant = await st.getTenant(ctx.pool, tenantId);
  if (!tenant) return notFound();
  if (!canManageTenant(identity, tenantId)) return err(403, 'FORBIDDEN', 'Requires a tenant owner or administrator');
  const body = ctx.body ?? {};
  if ((!remove && (!WORKSPACE_ROLES.includes(body.role) || typeof body.workspaceId !== 'string' || !body.workspaceId.trim()))
      || Object.keys(body).some(key => !(!remove && ['workspaceId', 'role'].includes(key))))
    return err(400, 'VALIDATION_ERROR', 'A workspace and a supported workspace role are required');
  let user, roles;
  try {
    user = await kc.getUser(tenant.iam_realm, userId);
    if (!user || (attribute(user.attributes?.tenant_id) && attribute(user.attributes.tenant_id) !== tenantId)) return notFound();
    roles = (await kc.listUserRealmRoles(tenant.iam_realm, userId)).map(role => role.name).filter(role => WORKSPACE_ROLES.includes(role));
  } catch (error) {
    if (Number(error?.kcStatus ?? error?.statusCode) === 404) return notFound();
    return err(502, 'WORKSPACE_ACCESS_FAILED', safeKeycloakAdminMessage(error));
  }
  const bound = attribute(user.attributes?.workspace_id);
  const workspaceId = remove ? bound : body.workspaceId;
  if (!remove) {
    const workspace = await st.getWorkspaceInTenant(ctx.pool, tenantId, workspaceId);
    if (!workspace || workspace.tenant_id !== tenantId || workspace.id !== workspaceId) return notFound();
  }
  if (!remove && bound && bound !== workspaceId)
    return err(409, 'USER_BOUND_TO_OTHER_WORKSPACE', 'Remove existing workspace access before selecting another workspace');
  const attributes = { ...(user.attributes ?? {}) };
  if (remove) delete attributes.workspace_id;
  else attributes.workspace_id = [workspaceId];
  try {
    await kc.updateUser(tenant.iam_realm, userId, { ...user, attributes });
    const stored = await kc.getUser(tenant.iam_realm, userId);
    if (!stored || (attribute(stored.attributes?.workspace_id) ?? null) !== (remove ? null : workspaceId))
      throw new Error('Workspace binding was not persisted');
    if (roles.length) await kc.removeRealmRoles(tenant.iam_realm, userId, roles);
    if (!remove) await kc.assignRealmRoles(tenant.iam_realm, userId, [body.role]);
    await (ctx.recordAuditEvent ?? recordAuditEvent)(ctx.pool, {
      actionType: `tenant.user.workspace-access.${remove ? 'remove' : 'grant'}`,
      actorId: identity.sub, tenantId, workspaceId: workspaceId ?? null,
      correlationId: ctx.callerContext?.correlationId,
      previousState: { userId, workspaceId: bound ?? null, roles },
      newState: { userId, workspaceId: workspaceId ?? null, role: remove ? roles[0] ?? null : body.role }
    });
    return ok(200, { userId, workspaceId: remove ? null : workspaceId, workspaceRole: remove ? null : body.role });
  } catch (error) {
    // Restore both independent IAM writes, including a partially applied assignment.
    const restored = await Promise.allSettled([
      kc.updateUser(tenant.iam_realm, userId, { ...user, attributes: user.attributes ?? {} }),
      (async () => {
        await kc.removeRealmRoles(tenant.iam_realm, userId, WORKSPACE_ROLES);
        if (roles.length) await kc.assignRealmRoles(tenant.iam_realm, userId, roles);
      })()
    ]);
    return err(502, restored.some(result => result.status === 'rejected') ? 'WORKSPACE_ACCESS_ROLLBACK_FAILED' : 'WORKSPACE_ACCESS_FAILED', safeKeycloakAdminMessage(error));
  }
}
