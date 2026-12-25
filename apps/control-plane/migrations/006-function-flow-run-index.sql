CREATE INDEX IF NOT EXISTS fn_activations_flow_run ON fn_activations
  (tenant_id, workspace_id, (payload->'flow'->>'runId'));
