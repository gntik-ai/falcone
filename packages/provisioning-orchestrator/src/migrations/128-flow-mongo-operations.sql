-- Reserve a write before contacting MongoDB. A lost response must not repeat unsafe updates.
CREATE TABLE IF NOT EXISTS public.flow_mongo_operations (
  tenant_id text NOT NULL,
  workspace_id text NOT NULL,
  run_id text NOT NULL,
  operation_id text NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, workspace_id, run_id, operation_id)
);
