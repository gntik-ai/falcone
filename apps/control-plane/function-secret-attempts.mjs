// The attempts that may fetch workspace secrets, shared by every control-plane replica. An attempt has
// the right from its dispatch until it is marked ended or its deadline passes, whichever comes first.
// The mark is written in the transaction that records the call's activation; deleting rows only tidies up.
export async function openSecretAttempt(db, attempt) {
  // Rows left by a failed clean-up or a process that died are inert; a failure to drop them changes nothing.
  await db.query(`DELETE FROM function_secret_attempts WHERE deadline < NOW() - INTERVAL '1 hour'`).catch(() => {});
  await db.query(`INSERT INTO function_secret_attempts
    (attempt_id, tenant_id, workspace_id, function_id, revision_id, activation_id, pool_profile, deadline)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [attempt.attemptId, attempt.tenantId, attempt.workspaceId, attempt.functionId, attempt.revisionId,
    attempt.activationId, attempt.poolProfile, attempt.deadline]);
}

// Ends the right of the attempt that answers this activation. Run it on the client of the activation's
// own transaction, so the record of how the call ended and the end of the right commit together.
export async function endSecretAttempt(db, activationId) {
  await db.query('UPDATE function_secret_attempts SET ended_at=NOW() WHERE activation_id=$1 AND ended_at IS NULL', [activationId]);
}

export async function closeSecretAttempt(db, attemptId) {
  await db.query('DELETE FROM function_secret_attempts WHERE attempt_id=$1', [attemptId]);
}

// The attempt, only while it is running and its deadline has not passed.
export async function runningSecretAttempt(db, attemptId) {
  return (await db.query(`SELECT s.* FROM function_secret_attempts s
    JOIN fn_actions a ON a.tenant_id=s.tenant_id AND a.workspace_id=s.workspace_id AND a.resource_id=s.function_id
    WHERE s.attempt_id=$1 AND s.ended_at IS NULL AND s.deadline > NOW()
      AND a.lifecycle_status IS DISTINCT FROM 'deletion_pending'`, [attemptId])).rows[0] ?? null;
}
