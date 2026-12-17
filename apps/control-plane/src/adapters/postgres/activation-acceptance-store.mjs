import { randomUUID } from 'node:crypto';
import { DuplicateActivationError, requireActivationContext } from '../../admission/activation-acceptance.mjs';

export function createActivationAcceptanceStore(pool) {
  return {
    async accept(record) {
      requireActivationContext(record);
      const { activation_id, tenant_id, workspace_id, idempotency_key, payload } = record;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $2, true)", [tenant_id, workspace_id]);
        await client.query(`INSERT INTO fn_activations
          (activation_id, tenant_id, workspace_id, status, payload)
          VALUES ($1, $2, $3, 'accepted', $4::jsonb)`,
        [activation_id, tenant_id, workspace_id, JSON.stringify(payload)]);
        try {
          await client.query(`INSERT INTO activation_dedup
            (tenant_id, workspace_id, idempotency_key, activation_id)
            VALUES ($1, $2, $3, $4)`, [tenant_id, workspace_id, idempotency_key, activation_id]);
        } catch (error) {
          if (error.code === '23505') throw new DuplicateActivationError();
          throw error;
        }
        await client.query(`INSERT INTO activation_outbox
          (outbox_id, tenant_id, workspace_id, activation_id, event_type, payload)
          VALUES ($1, $2, $3, $4, 'activation.accepted', $5::jsonb)`,
        [randomUUID(), tenant_id, workspace_id, activation_id, JSON.stringify(payload)]);
        await client.query('COMMIT');
      } catch (error) {
        // Preserve the acceptance failure even if the connection also rejects rollback.
        try { await client.query('ROLLBACK'); } catch { /* The original error is authoritative. */ }
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
