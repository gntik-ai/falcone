-- Source builds of Python Functions (non-production beta). One row per build; the one-time upload
-- token is stored only as a SHA-256 hash. Every read and write carries tenant and workspace.
CREATE TABLE IF NOT EXISTS function_builds (
  build_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  function_id TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'python',
  source_digest TEXT NOT NULL,
  entrypoint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'building', 'succeeded', 'failed')),
  code TEXT,
  message TEXT,
  line INTEGER,
  revision_id TEXT,
  artifact_digest TEXT,
  job_name TEXT,
  requested_by TEXT,
  upload_token_hash TEXT,
  upload_token_expires_at TIMESTAMPTZ,
  upload_token_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS function_builds_function ON function_builds (tenant_id, workspace_id, function_id, created_at DESC);
CREATE INDEX IF NOT EXISTS function_builds_open ON function_builds (status) WHERE status IN ('queued', 'building');
