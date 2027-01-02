import { auditRecordRetentionDay } from './record-retention-audit.mjs';
import { readRecordRetentionSettings } from '../../packages/internal-contracts/src/record-retention.mjs';
import { retainFunctionCallsBatch } from './record-retention-calls.mjs';
import { retainFunctionBuildsBatch } from './record-retention-builds.mjs';
import { recordRetentionRemoval } from './metrics-registry.mjs';

// Visit one workspace per tick, keeping both memory use and database work bounded.
// Both modes advance after each round; later sweeps revisit any remaining backlog.
export function createRecordRetentionWorker({ pool, env = process.env,
  log = message => console.info(message), intervalMs = 30_000,
  onRemoved = recordRetentionRemoval, auditDay = auditRecordRetentionDay,
  batches = [retainFunctionCallsBatch, retainFunctionBuildsBatch] }) {
  const settings = readRecordRetentionSettings(env);
  const policy = { RECORD_RETENTION_DAYS: String(settings.recordDays),
    RECORD_RETENTION_MODE: settings.mode };
  let cursor = '';
  let timer;
  let pending;
  let stopped = true;

  const errorCode = error => /^[0-9A-Z]{5}$/.test(error?.code ?? '') ? error.code : 'batch_failed';

  async function round() {
    if (settings.recordDays === 0) return;
    try { await auditDay({ pool }); }
    catch (error) {
      log(JSON.stringify({ event: 'record-retention-audit-failed', error: errorCode(error) }));
    }
    const { rows } = await pool.query(`SELECT id, tenant_id FROM workspaces
      WHERE id > $1 ORDER BY id LIMIT 1`, [cursor]);
    if (!rows.length) { cursor = ''; return; }
    const workspace = rows[0];
    const counts = {};
    let busy = false;
    const errors = [];
    for (const batch of batches) {
      try {
        const result = await batch({ pool, tenantId: workspace.tenant_id,
          workspaceId: workspace.id, env: policy });
        busy ||= result.busy;
        if (settings.mode === 'delete' && !result.busy) onRemoved(result.counts);
        for (const [table, count] of Object.entries(result.counts)) {
          counts[table] = (counts[table] ?? 0) + count;
        }
      } catch (error) { errors.push(errorCode(error)); }
    }
    // No tenant, workspace, run, call or build identifiers in round logs.
    log(JSON.stringify({ event: 'record-retention-round', mode: settings.mode, counts, busy,
      notCovered: ['flow_runs', 'flow_run_calls'],
      ...(errors.length ? { errors } : {}) }));
    cursor = workspace.id;
  }

  function tick() {
    if (pending) return pending;
    pending = round().catch(() => {
      log(JSON.stringify({ event: 'record-retention-round', mode: settings.mode, notCovered: ['flow_runs', 'flow_run_calls'], error: 'round_failed' }));
    }).finally(() => { pending = undefined; });
    return pending;
  }

  function schedule() {
    timer = setTimeout(async () => {
      await tick();
      if (!stopped) schedule();
    }, intervalMs);
    timer.unref?.();
  }

  return {
    tick,
    start() {
      if (!stopped || settings.recordDays === 0) return;
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await pending;
    },
  };
}
