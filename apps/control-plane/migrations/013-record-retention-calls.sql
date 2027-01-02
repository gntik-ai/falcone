-- Terminal-call scans are scoped before age ordering; open calls are outside this index.
CREATE INDEX IF NOT EXISTS fn_activations_retention_finished_idx
  ON fn_activations (tenant_id, workspace_id, finished_at, activation_id)
  WHERE finished_at IS NOT NULL
    AND status NOT IN ('accepted','running','pending')
    AND payload->'flow'->>'runId' IS NULL;
CREATE INDEX IF NOT EXISTS activation_dedup_retention_activation_idx
  ON activation_dedup (tenant_id, workspace_id, activation_id, created_at);
CREATE INDEX IF NOT EXISTS activation_outbox_retention_activation_idx
  ON activation_outbox (tenant_id, workspace_id, activation_id);
