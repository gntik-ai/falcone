-- Routing metadata only. Older workers safely ignore this additive column.
ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS finished_at timestamptz;
CREATE INDEX IF NOT EXISTS flow_native_runs_active_scope_idx
  ON flow_native_runs (tenant_id, workspace_id) WHERE finished_at IS NULL;
