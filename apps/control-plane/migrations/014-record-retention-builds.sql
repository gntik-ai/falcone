CREATE INDEX IF NOT EXISTS function_builds_retention_finished_idx
  ON function_builds (tenant_id, workspace_id, finished_at, build_id)
  WHERE finished_at IS NOT NULL AND status IN ('succeeded','failed') AND NOT cleanup_pending;
CREATE INDEX IF NOT EXISTS function_builds_retention_newest_idx
  ON function_builds (tenant_id, workspace_id, function_id, created_at DESC, build_id DESC);
