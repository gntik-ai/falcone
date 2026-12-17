CREATE UNIQUE INDEX IF NOT EXISTS fn_actions_backend_scope ON fn_actions (tenant_id, workspace_id, resource_id);
CREATE TABLE IF NOT EXISTS function_backend_selections (
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  backend TEXT NOT NULL CHECK (backend IN ('knative', 'native')),
  target_mode TEXT NOT NULL CHECK (target_mode = 'wasm'),
  generation INTEGER NOT NULL CHECK (generation > 0),
  actor TEXT NOT NULL,
  selected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, workspace_id, resource_id),
  FOREIGN KEY (tenant_id, workspace_id, resource_id)
    REFERENCES fn_actions (tenant_id, workspace_id, resource_id) ON DELETE CASCADE
);
ALTER TABLE function_backend_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE function_backend_selections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS backend_scope ON function_backend_selections;
CREATE POLICY backend_scope ON function_backend_selections
  USING (tenant_id = current_setting('app.tenant_id', true) AND workspace_id = current_setting('app.workspace_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) AND workspace_id = current_setting('app.workspace_id', true));
