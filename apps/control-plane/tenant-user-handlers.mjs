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

// ---- user deletion (#2535) --------------------------------------------------------------------
// The caller has already been authorized for the realm; `tenant` is null for the platform realm.
const TENANT_ADMIN_ROLES = ['tenant_owner', 'tenant_admin'];
const WORKSPACE_ADMIN_ROLES = ['workspace_owner', 'workspace_admin'];
// Tolerance of the token verifier (jwt-trust-policy `clockToleranceSec`), added to the realm's
// access token lifespan: how long an already issued token keeps working.
const TOKEN_CLOCK_TOLERANCE_SECONDS = 60;
const ADMINISTRATOR_SCAN_PAGE = 100;

const userNotFound = () => err(404, 'USER_NOT_FOUND', 'User not found');
const isServiceAccountUser = user => Boolean(user.serviceAccountClientId)
  || Boolean(user.username?.startsWith('service-account-'));
const countsAsAdministrator = user => user.enabled !== false && !isServiceAccountUser(user);
const roleNames = async (kc, realm, userId) => (await (kc.listEffectiveRealmRoles ?? kc.listUserRealmRoles).call(kc, realm, userId))
  .map(role => role.name);

async function findUser(kc, realm, userId) {
  try { return await kc.getUser(realm, userId) ?? null; }
  catch (error) { if (Number(error?.kcStatus) === 404) return null; throw error; }
}

// Whether anybody else who counts holds one of the roles, directly or through a group or a composite
// role. Keycloak's role-members lookup lists direct mappings only, so it is just the quick answer:
// without one, each remaining candidate's effective roles are read until a holder is found.
async function hasOtherAdministrator(kc, realm, userId, roles, matches = () => true) {
  const candidate = other => other.id !== userId && countsAsAdministrator(other) && matches(other);
  for (const role of roles) if ((await kc.listRealmRoleUsers(realm, role)).some(candidate)) return true;
  const holds = async other => {
    try { return (await roleNames(kc, realm, other.id)).some(name => roles.includes(name)); }
    catch (error) { if (Number(error?.kcStatus) === 404) return false; throw error; }
  };
  for (let first = 0; ; first += ADMINISTRATOR_SCAN_PAGE) {
    const page = await kc.listUsers(realm, { first, max: ADMINISTRATOR_SCAN_PAGE });
    const candidates = page.filter(candidate);
    for (let offset = 0; offset < candidates.length; offset += ROLE_READ_CONCURRENCY) {
      if ((await Promise.all(candidates.slice(offset, offset + ROLE_READ_CONCURRENCY).map(holds))).includes(true)) return true;
    }
    if (page.length < ADMINISTRATOR_SCAN_PAGE) return false;
  }
}

async function isLastTenantAdministrator(kc, realm, user, roles) {
  if (!countsAsAdministrator(user) || !roles.some(role => TENANT_ADMIN_ROLES.includes(role))) return false;
  return !await hasOtherAdministrator(kc, realm, user.id, TENANT_ADMIN_ROLES);
}

// The workspace this user is the only administrator of, or null.
// Decision on #2535 (2 January 2027): a warning with the workspace's name, never a refusal, both when
// deleting the user and when removing their workspace access; a tenant administrator can give the role
// to somebody else. Only the last administrator of a tenant is refused.
async function soleAdministeredWorkspace(kc, pool, st, tenant, user, roles) {
  const workspaceId = attribute(user.attributes?.workspace_id);
  if (!workspaceId || !countsAsAdministrator(user) || !roles.some(role => WORKSPACE_ADMIN_ROLES.includes(role))) return null;
  const bound = other => attribute(other.attributes?.workspace_id) === workspaceId;
  if (await hasOtherAdministrator(kc, tenant.iam_realm, user.id, WORKSPACE_ADMIN_ROLES, bound)) return null;
  const workspace = await st.getWorkspaceInTenant(pool, tenant.id, workspaceId);
  return workspace ? { workspaceId, name: workspace.display_name ?? workspace.slug ?? workspaceId } : null;
}

// API keys do not record who created them, so only service accounts can be listed.
async function serviceAccountsMadeBy(pool, tenantId, userId) {
  const { rows } = await pool.query(
    `SELECT s.id, s.workspace_id, s.display_name, s.kc_client_id, w.display_name AS workspace_name
       FROM service_accounts s LEFT JOIN workspaces w ON w.id = s.workspace_id
      WHERE s.tenant_id = $1 AND s.created_by = $2 ORDER BY s.created_at, s.id`,
    [tenantId, userId]);
  return rows.map(row => ({
    serviceAccountId: row.id, name: row.display_name ?? row.kc_client_id ?? row.id,
    workspaceId: row.workspace_id, workspaceName: row.workspace_name ?? row.workspace_id,
  }));
}

const deletionRecord = async (db, realm, userId) => (await db.query(
  'SELECT actor_id, tenant_id, completed_at FROM user_deletions WHERE realm = $1 AND user_id = $2', [realm, userId])).rows[0] ?? null;

// GET /v1/iam/realms/{realmId}/users/{userId}?view=deletion-preview
export async function userDeletionPreview(ctx, { realm, tenant }) {
  const st = ctx.store ?? store, kc = ctx.kcAdmin ?? kcAdmin;
  const userId = ctx.params.userId;
  try {
    const user = await findUser(kc, realm, userId);
    const record = user ? null : await deletionRecord(ctx.pool, realm, userId);
    if (!user && !record) return userNotFound();
    const serviceAccounts = tenant ? await serviceAccountsMadeBy(ctx.pool, tenant.id, userId) : [];
    let lifespan = null;
    try { lifespan = await kc.getAccessTokenLifespan(realm); } catch { /* reported below */ }
    // Never state a bound that was not read: the realm's lifespan may be longer than any default.
    if (!(lifespan > 0)) return err(502, 'TOKEN_LIFETIME_UNAVAILABLE', 'The access token lifetime could not be read; please retry');
    const shared = {
      userId, realmId: realm, serviceAccounts, apiKeyCreatorRecorded: false,
      tokenValiditySeconds: lifespan + TOKEN_CLOCK_TOLERANCE_SECONDS,
    };
    if (!user) return ok(200, { ...shared, deleted: true });
    const roles = await roleNames(kc, realm, userId);
    const workspaceId = attribute(user.attributes?.workspace_id) ?? null;
    const workspace = tenant && workspaceId ? await st.getWorkspaceInTenant(ctx.pool, tenant.id, workspaceId) : null;
    let refusal = null;
    if (userId === ctx.identity?.sub) refusal = 'USER_DELETE_SELF';
    else if (tenant && await isLastTenantAdministrator(kc, realm, user, roles)) refusal = 'LAST_TENANT_ADMIN';
    return ok(200, {
      ...shared, deleted: false, username: user.username, refusal,
      tenantName: tenant?.display_name ?? null,
      roles: roles.filter(name => name && !name.startsWith('default-roles')),
      workspace: workspaceId ? { workspaceId, name: workspace?.display_name ?? workspaceId } : null,
      lastAdministratorOfWorkspace: tenant ? await soleAdministeredWorkspace(kc, ctx.pool, st, tenant, user, roles) : null,
    });
  } catch (error) {
    return err(502, 'IAM_GET_USER_FAILED', safeKeycloakAdminMessage(error));
  }
}

// One deletion per realm at a time, across replicas: two deletions at once must not remove both
// administrators. The session lock and every statement use one connection.
const deletions = new Map();
async function serializedPerRealm(pool, realm, run) {
  const previous = deletions.get(realm) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    if (typeof pool?.connect !== 'function') return run(pool);
    const client = await pool.connect();
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1)::int8)', [`user-delete:${realm}`]);
      locked = true;
      return await run(client);
    } finally {
      let discard;
      if (locked) {
        try { await client.query('SELECT pg_advisory_unlock(hashtext($1)::int8)', [`user-delete:${realm}`]); }
        catch (error) { discard = error; } // closing the connection releases the lock
      }
      client.release(discard);
    }
  });
  deletions.set(realm, pending);
  try { return await pending; }
  finally { if (deletions.get(realm) === pending) deletions.delete(realm); }
}

// Marks the deletion complete and writes its audit entry in one transaction, once.
async function completeDeletion(db, ctx, realm, userId) {
  await db.query('BEGIN');
  try {
    const { rows } = await db.query(
      `UPDATE user_deletions SET completed_at = NOW()
        WHERE realm = $1 AND user_id = $2 AND completed_at IS NULL RETURNING actor_id, tenant_id`, [realm, userId]);
    if (rows[0]) {
      await (ctx.recordAuditEventInTransaction ?? recordAuditEventInTransaction)(db, {
        actionType: 'iam.user.delete', actorId: rows[0].actor_id, tenantId: rows[0].tenant_id ?? null,
        correlationId: ctx.callerContext?.correlationId, newState: { userId, realmId: realm },
      });
    }
    await db.query('COMMIT');
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { /* preserve the write error */ }
    throw error;
  }
}

// DELETE /v1/iam/realms/{realmId}/users/{userId}
export async function deleteRealmUser(ctx, { realm, tenant }) {
  const kc = ctx.kcAdmin ?? kcAdmin;
  const userId = ctx.params.userId;
  if (userId === ctx.identity?.sub) return err(409, 'USER_DELETE_SELF', 'You cannot delete your own account');
  const deleted = () => ok(200, { userId, realmId: realm, deleted: true });
  try {
    return await serializedPerRealm(ctx.pool, realm, async db => {
      const user = await findUser(kc, realm, userId);
      if (!user) {
        // Gone already: succeed only if this route removed it, and finish its audit entry.
        if (!await deletionRecord(db, realm, userId)) return userNotFound();
        await completeDeletion(db, ctx, realm, userId);
        return deleted();
      }
      if (tenant && await isLastTenantAdministrator(kc, realm, user, await roleNames(kc, realm, userId))) {
        return err(409, 'LAST_TENANT_ADMIN', 'The last administrator of the organization cannot be deleted');
      }
      await db.query(
        `INSERT INTO user_deletions (realm, user_id, tenant_id, actor_id) VALUES ($1, $2, $3, $4)
         ON CONFLICT (realm, user_id) DO UPDATE SET actor_id = EXCLUDED.actor_id WHERE user_deletions.completed_at IS NULL`,
        [realm, userId, tenant?.id ?? null, ctx.identity?.sub ?? 'unknown']);
      await kc.deleteUser(realm, userId);
      await completeDeletion(db, ctx, realm, userId);
      return deleted();
    });
  } catch (error) {
    return err(502, 'DELETE_USER_FAILED', safeKeycloakAdminMessage(error));
  }
}
