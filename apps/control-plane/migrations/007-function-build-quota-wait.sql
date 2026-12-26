-- Bound quota retries from the first refusal, independently of time spent waiting for concurrency.
ALTER TABLE function_builds ADD COLUMN IF NOT EXISTS quota_refused_at TIMESTAMPTZ;
