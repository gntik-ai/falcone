import { accountRecordRetention } from './record-retention-audit.mjs';
import { inTransaction, setActivationScope } from './function-background-store.mjs';
import { readRecordRetentionSettings } from '../../packages/internal-contracts/src/record-retention.mjs';

const TABLES = ['activation_dedup', 'activation_outbox', 'function_background_calls', 'fn_activations'];
const emptyCounts = () => Object.fromEntries(TABLES.map(table => [table, 0]));

// One bounded workspace batch. The scheduler must invoke subsequent rounds separately.
// Flow-associated calls stay until the run worker can verify that the engine removed the run.
export async function retainFunctionCallsBatch({ pool, tenantId, workspaceId, env = process.env }) {
  const settings = readRecordRetentionSettings(env);
  if (!tenantId || !workspaceId) throw new Error('Retention requires a tenant and workspace');
  if (settings.recordDays === 0) return { counts: emptyCounts(), busy: false };
  return inTransaction(pool, async client => {
    await client.query("SET LOCAL lock_timeout = '250ms'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('falcone-record-retention', 0)) AS acquired");
    if (!lock.rows[0].acquired) return { counts: emptyCounts(), busy: true };
    await setActivationScope(client, tenantId, workspaceId);
    const accounted = async counts => {
      await accountRecordRetention(client, { tenantId, workspaceId, mode: settings.mode, counts });
      return { counts, busy: false };
    };
    const scope = [tenantId, workspaceId];
    const eligibility = ` a.tenant_id=$1 AND a.workspace_id=$2
        AND a.finished_at < transaction_timestamp() - make_interval(days => $3)
        AND a.status NOT IN ('accepted','running','pending')
        AND a.payload->'flow'->>'runId' IS NULL
        AND NOT EXISTS (SELECT 1 FROM function_background_calls b
          WHERE b.activation_id=a.activation_id AND b.tenant_id=a.tenant_id
            AND b.workspace_id=a.workspace_id AND b.closed_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM activation_dedup d
          WHERE d.activation_id=a.activation_id AND d.tenant_id=a.tenant_id
            AND d.workspace_id=a.workspace_id AND d.created_at >= transaction_timestamp() - interval '24 hours')
      `;
    if (settings.mode === 'report') {
      // Count the entire eligible backlog without materializing identifiers in the worker.
      const { rows } = await client.query(`WITH eligible AS MATERIALIZED (
        SELECT a.activation_id FROM fn_activations a WHERE ${eligibility}
      ) SELECT (SELECT count(*)::int FROM eligible) AS fn_activations,
        ${TABLES.slice(0, -1).map(table => `(SELECT count(*)::int FROM ${table} c
          JOIN eligible e ON e.activation_id=c.activation_id
          WHERE c.tenant_id=$1 AND c.workspace_id=$2) AS ${table}`).join(',')} `,
      [...scope, settings.recordDays]);
      return accounted(rows[0]);
    }
    const { rows } = await client.query(`SELECT a.activation_id FROM fn_activations a
      WHERE ${eligibility}
      ORDER BY a.finished_at, a.activation_id LIMIT 500 FOR UPDATE OF a SKIP LOCKED`,
    [...scope, settings.recordDays]);
    if (!rows.length) return accounted(emptyCounts());
    const ids = rows.map(row => row.activation_id);
    // Drain large child families over bounded rounds before deleting their parent.
    // The parent locks keep concurrent retention workers from sharing a family.
    const counts = emptyCounts();
    for (const table of TABLES.slice(0, -1)) {
      const removed = await client.query(`DELETE FROM ${table} WHERE ctid IN (
        SELECT ctid FROM ${table}
        WHERE tenant_id=$1 AND workspace_id=$2 AND activation_id=ANY($3::text[])
        LIMIT 500 FOR UPDATE SKIP LOCKED)`, [...scope, ids]);
      counts[table] = removed.rowCount;
    }
    const removed = await client.query(`DELETE FROM fn_activations a
      WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND a.activation_id=ANY($3::text[])
        ${TABLES.slice(0, -1).map(table => `AND NOT EXISTS (SELECT 1 FROM ${table} c
          WHERE c.tenant_id=a.tenant_id AND c.workspace_id=a.workspace_id
            AND c.activation_id=a.activation_id)`).join('\n')}`, [...scope, ids]);
    counts.fn_activations = removed.rowCount;
    return accounted(counts);
  });
}
