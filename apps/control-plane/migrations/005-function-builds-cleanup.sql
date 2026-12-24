-- A build whose Job may still exist keeps a cleanup obligation until the control plane has confirmed
-- the Job is gone; it counts against the concurrency limits meanwhile.
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS cleanup_pending BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS function_builds_cleanup ON function_builds (created_at) WHERE cleanup_pending;
