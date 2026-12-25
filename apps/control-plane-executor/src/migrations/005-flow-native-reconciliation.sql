-- Rotate unfinished runs through terminal-state reconciliation.
ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS reconciled_at timestamptz;
