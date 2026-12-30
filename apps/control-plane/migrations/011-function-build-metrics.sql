CREATE INDEX IF NOT EXISTS function_builds_metrics_terminal
  ON function_builds (language, status) WHERE finished_at IS NOT NULL;
