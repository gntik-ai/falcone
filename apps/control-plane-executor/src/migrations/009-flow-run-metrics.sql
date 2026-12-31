-- Older rows have unknown start times; new mappings record admission time.
ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS metrics_started_at timestamptz;
ALTER TABLE flow_native_runs ALTER COLUMN metrics_started_at SET DEFAULT now();
CREATE INDEX IF NOT EXISTS flow_native_runs_metrics_active
  ON flow_native_runs (metrics_started_at) WHERE finished_at IS NULL;
