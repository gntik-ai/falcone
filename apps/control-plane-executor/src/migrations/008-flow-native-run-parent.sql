-- Child routing retains its verified parent independently of the public execution ID.
ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS parent_execution_id text;
