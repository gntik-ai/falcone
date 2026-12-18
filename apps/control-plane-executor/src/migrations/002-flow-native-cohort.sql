CREATE OR REPLACE FUNCTION reject_flow_native_cohort_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Native cohort versions are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS flow_native_cohort_versions (
  version bigint PRIMARY KEY,
  record jsonb NOT NULL
);
REVOKE ALL ON flow_native_cohort_versions FROM PUBLIC;
DO $$ DECLARE data_role text; BEGIN
  FOREACH data_role IN ARRAY ARRAY['falcone_service', 'falcone_anon'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = data_role) THEN
      EXECUTE format('REVOKE ALL ON flow_native_cohort_versions FROM %I', data_role);
      IF has_table_privilege(data_role, 'flow_native_cohort_versions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
        RAISE EXCEPTION 'NATIVE_COHORT_STORE_UNSAFE';
      END IF;
    END IF;
  END LOOP;
END $$;
DROP TRIGGER IF EXISTS flow_native_cohort_immutable ON flow_native_cohort_versions;
CREATE TRIGGER flow_native_cohort_immutable BEFORE UPDATE OR DELETE ON flow_native_cohort_versions
  FOR EACH ROW EXECUTE FUNCTION reject_flow_native_cohort_update();
