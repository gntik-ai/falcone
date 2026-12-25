ALTER TABLE fn_actions ADD COLUMN IF NOT EXISTS plain_settings JSONB;
ALTER TABLE fn_activations ADD COLUMN IF NOT EXISTS call_metadata JSONB;
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS environment JSONB;
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS timeout_ms INTEGER;
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS memory_mb INTEGER;
