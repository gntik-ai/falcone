CREATE TABLE IF NOT EXISTS flow_start_receipts (
  tenant_id text NOT NULL, workspace_id text NOT NULL, execution_id text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id, execution_id)
);
CREATE TABLE IF NOT EXISTS flow_backend_locators (
  tenant_id text NOT NULL, workspace_id text NOT NULL, execution_id text NOT NULL,
  flow_id text NOT NULL, backend text NOT NULL CHECK (backend IN ('temporal', 'native')),
  PRIMARY KEY (tenant_id, workspace_id, execution_id),
  FOREIGN KEY (tenant_id, workspace_id, execution_id)
    REFERENCES flow_start_receipts (tenant_id, workspace_id, execution_id)
);
REVOKE ALL ON flow_start_receipts, flow_backend_locators FROM PUBLIC;
CREATE OR REPLACE FUNCTION reject_flow_backend_locator_update() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN
  RAISE EXCEPTION 'Workflow backend locators are immutable';
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'flow_backend_locators'::regclass AND tgname = 'flow_backend_locator_immutable') THEN
    CREATE TRIGGER flow_backend_locator_immutable BEFORE UPDATE ON flow_backend_locators
      FOR EACH ROW EXECUTE FUNCTION reject_flow_backend_locator_update();
  END IF;
END $$;
DO $$ DECLARE data_role text; table_name text; BEGIN
  FOREACH data_role IN ARRAY ARRAY['falcone_service', 'falcone_anon'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = data_role) THEN
      FOREACH table_name IN ARRAY ARRAY['flow_start_receipts', 'flow_backend_locators'] LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, data_role);
        IF has_table_privilege(data_role, table_name, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
          RAISE EXCEPTION 'FLOW_BACKEND_LOCATOR_UNSAFE';
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END $$;
