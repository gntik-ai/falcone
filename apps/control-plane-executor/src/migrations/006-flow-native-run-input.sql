-- Retain the original input for the run page; reruns use the engine's pinned request.
ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS input jsonb;
