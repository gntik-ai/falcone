import { inTransaction } from './function-background-store.mjs';
import { recordAuditEventInTransaction } from './audit-store.mjs';

// Called inside the same transaction as the batch: failed removals never enter totals.
// A report replaces that workspace's snapshot; repeated sweeps do not inflate it.
export async function accountRecordRetention(client, { tenantId, workspaceId, mode, counts }) {
  const { rows: [clock] } = await client.query("SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS day");
  await client.query('INSERT INTO record_retention_days(day) VALUES ($1) ON CONFLICT DO NOTHING', [clock.day]);
  for (const [table, count] of Object.entries(counts)) {
    if (mode === 'delete' && count === 0) continue;
    await client.query(`INSERT INTO record_retention_counts(day,mode,tenant_id,workspace_id,table_name,count)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (day,mode,tenant_id,workspace_id,table_name) DO UPDATE SET count =
        CASE WHEN EXCLUDED.mode='report' THEN EXCLUDED.count
          ELSE record_retention_counts.count + EXCLUDED.count END`,
    [clock.day, mode, tenantId, workspaceId, table, count]);
  }
}

// Finalize a completed UTC day once, including after restarts. Today's total is still
// changing; the immutable audit event is appended on the first round after midnight.
export async function auditRecordRetentionDay({ pool }) {
  return inTransaction(pool, async client => {
    await client.query("SET LOCAL lock_timeout = '250ms'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('falcone-record-retention', 0)) AS acquired");
    if (!lock.rows[0].acquired) return;
    const { rows: [day] } = await client.query(`SELECT day::text FROM record_retention_days
      WHERE audited_at IS NULL AND day < (clock_timestamp() AT TIME ZONE 'UTC')::date
      ORDER BY day LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!day) return;
    const { rows } = await client.query(`SELECT mode, table_name, sum(count)::text AS count
      FROM record_retention_counts WHERE day=$1 GROUP BY mode, table_name ORDER BY mode, table_name`, [day.day]);
    const totals = { report: {}, delete: {} };
    for (const row of rows) totals[row.mode][row.table_name] = Number(row.count);
    await recordAuditEventInTransaction(client, {
      actionType: 'platform.record-retention.daily', actorId: 'record-retention-worker',
      newState: { day: day.day, reported: totals.report, removed: totals.delete,
        notCovered: ['flow_runs', 'flow_run_calls'] },
    });
    await client.query('DELETE FROM record_retention_counts WHERE day=$1', [day.day]);
    await client.query('UPDATE record_retention_days SET audited_at=clock_timestamp() WHERE day=$1', [day.day]);
  });
}
