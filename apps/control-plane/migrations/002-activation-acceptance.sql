-- STO-03.t1 v1. Forward only; run as the schema owner with BYPASSRLS.
-- The control-plane ensureSchema runner creates workspaces and fn_activations first.
ALTER TABLE fn_activations ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE fn_activations ADD COLUMN IF NOT EXISTS payload JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE fn_activations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;

-- Never infer tenancy from action metadata or a caller-provided payload.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM fn_activations a
    WHERE (SELECT count(*) FROM workspaces w WHERE w.id = a.workspace_id
           AND w.tenant_id IS NOT NULL AND w.tenant_id <> '') <> 1
       OR (a.tenant_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workspaces w WHERE w.id = a.workspace_id AND w.tenant_id = a.tenant_id))
  ) THEN
    RAISE EXCEPTION 'Activation ownership is missing, ambiguous or inconsistent';
  END IF;
END $$;
UPDATE fn_activations a SET tenant_id = w.tenant_id
FROM workspaces w WHERE a.workspace_id = w.id AND a.tenant_id IS NULL;
UPDATE fn_activations SET created_at = started_at WHERE created_at IS NULL;
ALTER TABLE fn_activations ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE fn_activations ALTER COLUMN created_at SET NOT NULL;
ALTER TABLE fn_activations ALTER COLUMN created_at SET DEFAULT NOW();
-- New acceptance writes do not yet have a legacy action resource.
ALTER TABLE fn_activations ALTER COLUMN resource_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS workspaces_activation_scope_key ON workspaces (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS fn_activations_scope_key ON fn_activations (tenant_id, workspace_id, activation_id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'fn_activations'::regclass AND conname = 'fn_activations_workspace_fk') THEN
    ALTER TABLE fn_activations ADD CONSTRAINT fn_activations_workspace_fk
      FOREIGN KEY (tenant_id, workspace_id) REFERENCES workspaces (tenant_id, id);
  END IF;
END $$;

-- Expand compatibility for the existing insertFnActivation column list.
-- Invoker rights preserve RLS; explicit tenancy is checked by the workspace FK.
CREATE OR REPLACE FUNCTION fn_activation_legacy_tenant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS NULL THEN
    SELECT tenant_id INTO STRICT NEW.tenant_id FROM workspaces WHERE id = NEW.workspace_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS fn_activation_legacy_tenant ON fn_activations;
CREATE TRIGGER fn_activation_legacy_tenant BEFORE INSERT ON fn_activations
FOR EACH ROW EXECUTE FUNCTION fn_activation_legacy_tenant();

CREATE TABLE IF NOT EXISTS activation_dedup (
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT activation_dedup_scope_key UNIQUE (tenant_id, workspace_id, idempotency_key),
  CONSTRAINT activation_dedup_activation_fk FOREIGN KEY (tenant_id, workspace_id, activation_id)
    REFERENCES fn_activations (tenant_id, workspace_id, activation_id)
);
CREATE TABLE IF NOT EXISTS activation_outbox (
  outbox_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivery_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending', 'delivered', 'failed')),
  CONSTRAINT activation_outbox_activation_fk FOREIGN KEY (tenant_id, workspace_id, activation_id)
    REFERENCES fn_activations (tenant_id, workspace_id, activation_id)
);
DO $$
DECLARE relation TEXT;
BEGIN
  FOREACH relation IN ARRAY ARRAY['fn_activations', 'activation_dedup', 'activation_outbox'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('DROP POLICY IF EXISTS activation_scope ON %I', relation);
    EXECUTE format('CREATE POLICY activation_scope ON %I USING (
      tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''') AND
      workspace_id = NULLIF(current_setting(''app.workspace_id'', true), '''')) WITH CHECK (
      tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''') AND
      workspace_id = NULLIF(current_setting(''app.workspace_id'', true), ''''))', relation);
  END LOOP;
END $$;
