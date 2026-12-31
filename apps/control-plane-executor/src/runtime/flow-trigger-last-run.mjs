// Run identity is independent of delivery diagnostics and their thirty-day retention.
export async function ensureTriggerLastRunSchema(pool) {
  await pool.query(`DO $$ BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(current_schema() || ':flow-trigger-last-runs',0));
    CREATE TABLE IF NOT EXISTS flow_trigger_last_runs (
      tenant_id text NOT NULL, workspace_id text NOT NULL, flow_id text NOT NULL, trigger_id text NOT NULL,
      execution_id text NOT NULL, started_at timestamptz NOT NULL,
      PRIMARY KEY (tenant_id, workspace_id, flow_id, trigger_id));
    ALTER TABLE flow_trigger_last_runs ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='flow_trigger_last_runs' AND policyname='flow_trigger_last_run_scope') THEN
      CREATE POLICY flow_trigger_last_run_scope ON flow_trigger_last_runs USING
        (tenant_id=current_setting('app.tenant_id',true) AND workspace_id=current_setting('app.workspace_id',true))
        WITH CHECK (tenant_id=current_setting('app.tenant_id',true) AND workspace_id=current_setting('app.workspace_id',true));
    END IF;
    REVOKE ALL ON flow_trigger_last_runs FROM PUBLIC;
  END $$`);
}
export async function recordTriggerLastRun(pool, { tenantId, workspaceId, flowId, triggerId, executionId, startedAt }) {
  if (!executionId || typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))) throw new Error('Confirmed engine start time is unavailable');
  await pool.query(`INSERT INTO flow_trigger_last_runs (tenant_id,workspace_id,flow_id,trigger_id,execution_id,started_at)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,workspace_id,flow_id,trigger_id) DO UPDATE
    SET execution_id=EXCLUDED.execution_id,started_at=EXCLUDED.started_at
    WHERE (EXCLUDED.started_at,EXCLUDED.execution_id) > (flow_trigger_last_runs.started_at,flow_trigger_last_runs.execution_id)`,
  [tenantId, workspaceId, flowId, triggerId, executionId, startedAt]);
}
