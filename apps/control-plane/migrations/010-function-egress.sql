-- Host names belong to the saved definition, its versions and the build queued for that version.
ALTER TABLE fn_actions ADD COLUMN IF NOT EXISTS allowed_hosts JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE fn_action_versions ADD COLUMN IF NOT EXISTS allowed_hosts JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS allowed_hosts JSONB NOT NULL DEFAULT '[]'::jsonb;
