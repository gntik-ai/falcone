-- Maintenance accounting is kept separately from immutable security audit events.
CREATE TABLE IF NOT EXISTS record_retention_days (
  day date PRIMARY KEY,
  audited_at timestamptz
);
CREATE TABLE IF NOT EXISTS record_retention_counts (
  day date NOT NULL REFERENCES record_retention_days(day),
  mode text NOT NULL CHECK (mode IN ('report', 'delete')),
  tenant_id text NOT NULL,
  workspace_id text NOT NULL,
  table_name text NOT NULL,
  count bigint NOT NULL CHECK (count >= 0),
  PRIMARY KEY (day, mode, tenant_id, workspace_id, table_name)
);
CREATE INDEX IF NOT EXISTS record_retention_days_pending_idx
  ON record_retention_days(day) WHERE audited_at IS NULL;
