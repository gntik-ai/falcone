import { accountRecordRetention } from './record-retention-audit.mjs';
import { inTransaction, setActivationScope } from './function-background-store.mjs';
import { readRecordRetentionSettings } from '../../packages/internal-contracts/src/record-retention.mjs';

// Build metadata is independent of engine retention. Runtime cleanup remains the build
// runner's responsibility; retention must not erase its pending obligations.
export async function retainFunctionBuildsBatch({ pool, tenantId, workspaceId, env = process.env }) {
  const settings = readRecordRetentionSettings(env);
  if (!tenantId || !workspaceId) throw new Error('Retention requires a tenant and workspace');
  const empty = { counts: { function_builds: 0 }, busy: false };
  if (settings.recordDays === 0) return empty;
  return inTransaction(pool, async client => {
    await client.query("SET LOCAL lock_timeout = '250ms'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('falcone-record-retention', 0)) AS acquired");
    if (!lock.rows[0].acquired) return { ...empty, busy: true };
    await setActivationScope(client, tenantId, workspaceId);
    const accounted = async counts => {
      await accountRecordRetention(client, { tenantId, workspaceId, mode: settings.mode, counts });
      return { counts, busy: false };
    };
    const eligibility = `b.tenant_id=$1 AND b.workspace_id=$2
        AND b.finished_at < transaction_timestamp() - make_interval(days => $3)
        AND b.status IN ('succeeded','failed') AND NOT b.cleanup_pending
        AND (NOT EXISTS (SELECT 1 FROM fn_actions f
          WHERE f.tenant_id=b.tenant_id AND f.workspace_id=b.workspace_id
            AND f.resource_id=b.function_id)
          OR EXISTS (SELECT 1 FROM function_builds newer
          WHERE newer.tenant_id=b.tenant_id AND newer.workspace_id=b.workspace_id
            AND newer.function_id=b.function_id
            AND (newer.created_at, newer.build_id) > (b.created_at, b.build_id)))
        AND NOT EXISTS (SELECT 1 FROM fn_action_versions v
          WHERE v.tenant_id=b.tenant_id AND v.workspace_id=b.workspace_id
            AND v.resource_id=b.function_id AND v.version_id=b.version_id)
        AND NOT COALESCE((SELECT r.targets FROM function_route_generations r
          WHERE r.tenant_id=b.tenant_id AND r.workspace_id=b.workspace_id
            AND r.function_id=b.function_id ORDER BY r.generation DESC LIMIT 1), '[]'::jsonb)
          @> jsonb_build_array(jsonb_build_object('revision_id', b.revision_id))`;
    const scope = [tenantId, workspaceId, settings.recordDays];
    if (settings.mode === 'report') {
      const { rows } = await client.query(`SELECT count(*)::int AS function_builds
        FROM function_builds b WHERE ${eligibility}`, scope);
      return accounted(rows[0]);
    }
    // Lock each existing Function before its builds, as Function mutations do.
    // Apply availability before LIMIT so busy Functions do not hide later work.
    // Orphaned builds have no parent to lock and can be removed directly.
    const candidates = await client.query(`SELECT b.build_id FROM function_builds b
      LEFT JOIN LATERAL (
        SELECT f.resource_id FROM fn_actions f
        WHERE f.tenant_id=b.tenant_id AND f.workspace_id=b.workspace_id
          AND f.resource_id=b.function_id FOR UPDATE OF f SKIP LOCKED
      ) parent ON true
      WHERE ${eligibility}
        AND (parent.resource_id IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM fn_actions f WHERE f.tenant_id=b.tenant_id
            AND f.workspace_id=b.workspace_id AND f.resource_id=b.function_id))
      ORDER BY b.finished_at, b.build_id LIMIT 500 FOR UPDATE OF b SKIP LOCKED`, scope);
    // Use a fresh READ COMMITTED snapshot after acquiring the parent locks: a
    // version or route committed during selection must still protect its build.
    const { rows } = await client.query(`SELECT b.build_id FROM function_builds b
      WHERE ${eligibility} AND b.build_id=ANY($4::text[])
      ORDER BY b.finished_at, b.build_id FOR UPDATE OF b SKIP LOCKED`,
    [...scope, candidates.rows.map(row => row.build_id)]);
    if (settings.mode === 'delete' && rows.length) {
      await client.query(`DELETE FROM function_builds
        WHERE tenant_id=$1 AND workspace_id=$2 AND build_id=ANY($3::text[])`,
      [tenantId, workspaceId, rows.map(row => row.build_id)]);
    }
    return accounted({ function_builds: rows.length });
  });
}
