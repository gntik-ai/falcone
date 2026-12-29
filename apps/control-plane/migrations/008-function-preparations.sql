-- A successful build of an update is "preparing" until the workers of its pool say they have prepared
-- it; the route keeps the previous revision meanwhile. The build row holds everything a restarted
-- control plane needs to finish the work. Additive: older control planes ignore the new status.
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS version_id TEXT;
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS version_number INTEGER;
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS prepare_started_at TIMESTAMPTZ;
-- A prebuilt component waits like a build, but grants no native eligibility and never selects the engine.
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS prebuilt BOOLEAN NOT NULL DEFAULT FALSE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'function_builds'::regclass
      AND conname = 'function_builds_status_check' AND pg_get_constraintdef(oid) LIKE '%preparing%') THEN
    ALTER TABLE function_builds DROP CONSTRAINT IF EXISTS function_builds_status_check;
    ALTER TABLE function_builds ADD CONSTRAINT function_builds_status_check
      CHECK (status IN ('queued', 'building', 'preparing', 'succeeded', 'failed'));
  END IF;
END $$;
