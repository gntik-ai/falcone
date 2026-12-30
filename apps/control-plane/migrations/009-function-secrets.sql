-- Native Functions read named workspace secrets at run time. A build carries the names of the version
-- it was queued for (never values), and an attempt that may fetch them has one row. It may fetch while
-- ended_at is null and its deadline has not passed; deleting the row afterwards only tidies up.
-- Additive: older control planes ignore both.
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS secret_names JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS function_secret_attempts (
  attempt_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  function_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  pool_profile TEXT NOT NULL,
  deadline TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS function_secret_attempts_deadline_idx ON function_secret_attempts (deadline);
CREATE INDEX IF NOT EXISTS function_secret_attempts_activation_idx ON function_secret_attempts (activation_id);
