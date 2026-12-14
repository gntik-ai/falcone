-- Falcone owns OCI authorization. Missing tenant rows mean mode none.
CREATE TABLE IF NOT EXISTS oci_platform_settings (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  current_risk_version TEXT NOT NULL DEFAULT ''
);
INSERT INTO oci_platform_settings (singleton) VALUES (TRUE) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS tenant_oci_authorizations (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  setting JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (setting->>'mode' IN ('none', 'all', 'selected'))
);
