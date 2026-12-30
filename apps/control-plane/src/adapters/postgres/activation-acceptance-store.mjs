import { randomUUID } from 'node:crypto';
import { DuplicateActivationError, requireActivationContext } from '../../admission/activation-acceptance.mjs';

export function createActivationAcceptanceStore(pool) {
  return {
    // before() runs first in the transaction; a value it returns is answered and nothing is written.
    // after() writes with the acceptance. record.row adds activation columns.
    async accept(record, { before, after } = {}) {
      requireActivationContext(record);
      const { activation_id, tenant_id, workspace_id, idempotency_key, payload } = record;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $2, true)", [tenant_id, workspace_id]);
        const early = await before?.(client);
        if (early !== undefined) {
          await client.query('COMMIT');
          return early;
        }
        const extra = Object.entries(record.row ?? {});
        await client.query(`INSERT INTO fn_activations
          (activation_id, tenant_id, workspace_id, status, payload${extra.map(([column]) => `, ${column}`).join('')})
          VALUES ($1, $2, $3, 'accepted', $4::jsonb${extra.map((_, index) => `, $${5 + index}`).join('')})`,
        [activation_id, tenant_id, workspace_id, JSON.stringify(payload), ...extra.map(([, value]) => value)]);
        // A call without a key is never a repeat.
        if (idempotency_key !== null) try {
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
        await after?.(client);
        await client.query('COMMIT');
        return undefined;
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
