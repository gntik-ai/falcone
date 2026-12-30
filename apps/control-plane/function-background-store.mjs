// The database side of background Function calls (issue #2435): how one ends, and what happens to the
// open ones when their Function is deleted. No imports from the handlers, so tenant-store can use it.
import { endSecretAttempt } from './function-secret-attempts.mjs';

export const FUNCTION_DELETED = { kind: 'platform', type: 'FUNCTION_DELETED',
  message: 'The Function was deleted before the call was sent.' };

export async function setActivationScope(client, tenantId, workspaceId) {
  await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $2, true)",
    [tenantId, workspaceId]);
}

export async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

// Writes the end of a call on its activation. The caller holds the queue row's lock and has set the scope.
export async function writeCallEnd(client, row, end) {
  const { status, statusCode = null, result = null, logs = [], durationMs = 0, error = null, metadata = {} } = end;
  await client.query(`UPDATE fn_activations SET status=$2, status_code=$3, result=$4::jsonb, logs=$5::jsonb,
      duration_ms=$6, finished_at=clock_timestamp(), call_metadata=COALESCE(call_metadata,'{}'::jsonb) || $7::jsonb
    WHERE activation_id=$1`,
  [row.activation_id, status, statusCode, result == null ? null : JSON.stringify(result), JSON.stringify(logs ?? []),
    Math.max(0, Math.round(durationMs ?? 0)), JSON.stringify({ ...metadata, ...(error ? { error } : {}) })]);
  await client.query('UPDATE activation_outbox SET delivery_state=$2 WHERE activation_id=$1',
    [row.activation_id, status === 'not_started' ? 'failed' : 'delivered']);
  await endSecretAttempt(client, row.activation_id);
}

// Runs in the transaction that deletes a Function, with its scope set. Unsent calls end as "not
// started" and are never sent. Open calls keep their activation; the ids returned must not be deleted.
export async function closeCallsOfDeletedFunction(client, { tenantId, workspaceId, functionId }) {
  const { rows } = await client.query(`SELECT activation_id, sent_at, closed_at FROM function_background_calls
    WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 FOR UPDATE`, [tenantId, workspaceId, functionId]);
  for (const row of rows ?? []) {
    if (row.sent_at || row.closed_at) continue;
    await writeCallEnd(client, row, { status: 'not_started', error: FUNCTION_DELETED });
    await client.query(`UPDATE function_background_calls SET closed_at=clock_timestamp(), input_sealed=NULL,
      invocation=NULL, claimed_by=NULL, claim_expires_at=NULL WHERE activation_id=$1`, [row.activation_id]);
  }
  return (rows ?? []).map(row => row.activation_id);
}
