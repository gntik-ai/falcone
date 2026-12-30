-- Issue #2435: calls with responseMode "accepted" run in the background. fn_activations holds the call
-- and activation_dedup its idempotency key; this table holds only what an open call still needs: the
-- encrypted input, the version it was accepted with and which control plane has claimed it. The row is
-- deleted when the call ends. It stays, closed and without input, only when the Function was deleted
-- while the call was open, so that the call can still be found. Additive: older control planes ignore it.
CREATE TABLE IF NOT EXISTS function_background_calls (
  activation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  function_id TEXT NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  input_key_id TEXT,
  input_sealed BYTEA,
  invocation TEXT,
  claimed_by TEXT,
  claim_expires_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ,
  wait_reason TEXT,
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS function_background_calls_open_idx
  ON function_background_calls (workspace_id, accepted_at, activation_id) WHERE closed_at IS NULL;
