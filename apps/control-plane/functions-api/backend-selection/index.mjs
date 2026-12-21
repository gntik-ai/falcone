import { nativeAlphaAllowList } from '../../native-alpha-allowlist.mjs';
export const alphaEnabled = (env = process.env) => env.FUNCTIONS_NATIVE_ALPHA === 'true';
const failure = (statusCode, code) => ({ statusCode, body: { code, message: code } });

// Scope arguments are constructed from verified identity or an authorized function row.
async function scoped(pool, scope, operation, repeatableRead = false) {
  const client = await pool.connect();
  try {
    await client.query(repeatableRead ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $2, true)", [scope.tenantId, scope.workspaceId]);
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
export async function readSelection(pool, scope, env = process.env, accept = selection => selection) {
  const initial = { backend: 'knative', generation: 0, target_mode: null };
  if (!alphaEnabled(env)) return accept(initial, null);
  // Synchronous admission can pin the immutable revision in this same database
  // snapshot. Existing callers still receive only the selection record.
  return scoped(pool, scope, async (db) => accept((await db.query(
    'SELECT backend, target_mode, generation, actor, selected_at FROM function_backend_selections WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3',
    [scope.tenantId, scope.workspaceId, scope.resourceId])).rows[0] ?? initial, db), true);
}
export async function selectionHandler(ctx) {
  const env = ctx.env ?? process.env;
  if (!alphaEnabled(env)) return failure(404, 'NO_ROUTE');
  const identity = ctx.identity;
  if ((identity?.trustKind ?? identity?.trust?.kind) !== 'platform'
      || !Array.isArray(identity?.roles) || !identity.roles.some(role => ['platform_operator', 'platform_admin', 'superadmin'].includes(role))) return failure(403, 'FORBIDDEN');
  if (!identity.tenantId || !identity.workspaceId || !identity.sub) return failure(403, 'VERIFIED_SCOPE_REQUIRED');
  const scope = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, resourceId: ctx.params.actionId };
  return scoped(ctx.pool, scope, async db => {
    const args = [scope.tenantId, scope.workspaceId, scope.resourceId];
    const found = await db.query('SELECT resource_id FROM fn_actions WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3', args);
    if (!found.rows.length) return failure(404, 'ACTION_NOT_FOUND');
    if (ctx.req.method === 'GET') {
      const record = (await db.query('SELECT backend, target_mode, generation, actor, selected_at FROM function_backend_selections WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3', args)).rows[0];
      return { statusCode: 200, body: record ?? { backend: 'knative', generation: 0, target_mode: null } };
    }
    const body = ctx.body ?? {};
    if (env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production') return failure(403, 'INSTALLATION_SCOPE_REJECTED');
    // Eligibility withdrawal must never prevent an operator returning to Knative.
    if (body.backend !== 'knative' && !(await nativeAlphaAllowList(env)).includes(scope.resourceId)) return failure(403, 'FUNCTION_NOT_ALLOWLISTED');
    if (body.targetMode !== 'wasm') return failure(400, body.targetMode == null ? 'TARGET_MODE_REQUIRED' : 'TARGET_MODE_UNSUPPORTED');
    if (!['knative', 'native'].includes(body.backend)) return failure(400, 'BACKEND_UNSUPPORTED');
    if (!Number.isSafeInteger(body.generation) || body.generation < 0 || body.generation >= 2147483647) return failure(400, 'GENERATION_REQUIRED');
    const result = await db.query(`INSERT INTO function_backend_selections
      (tenant_id, workspace_id, resource_id, backend, target_mode, generation, actor)
      SELECT $1,$2,$3,$4,'wasm',1,$5 WHERE $6::integer=0
      ON CONFLICT (tenant_id, workspace_id, resource_id) DO UPDATE
      SET backend=$4, target_mode='wasm', generation=function_backend_selections.generation+1, actor=$5, selected_at=NOW()
      WHERE function_backend_selections.generation=$6
      RETURNING backend, target_mode, generation, actor, selected_at`, [...args, body.backend, identity.sub, body.generation]);
    // Existing records need an UPDATE even when the expected generation is nonzero.
    if (!result.rows.length && body.generation > 0) {
      const updated = await db.query(`UPDATE function_backend_selections SET backend=$4, target_mode='wasm', generation=generation+1, actor=$5, selected_at=NOW()
        WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 AND generation=$6 RETURNING backend, target_mode, generation, actor, selected_at`, [...args, body.backend, identity.sub, body.generation]);
      result.rows = updated.rows;
    }
    return result.rows.length ? { statusCode: 200, body: result.rows[0], auditScope: { tenantId: scope.tenantId, workspaceId: scope.workspaceId, resourceId: scope.resourceId } } : failure(409, 'STALE_GENERATION');
  });
}
export const BACKEND_SELECTION_HANDLERS = { functionBackendSelection: selectionHandler };
