// Reuse the existing required PostgreSQL CI entry point for STO-03 schema checks.
import '../unit/activation-acceptance-postgres.test.mjs';
// Run backend locator atomicity checks in the existing required PostgreSQL CI job.
import '../unit/workflow-backend.test.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { reserveHttpRequest } from '../../packages/internal-contracts/src/http-idempotency.mjs';
import { purgeTenant } from '../../apps/control-plane/tenant-store.mjs';

test('Postgres: concurrent reservations, expiry, stale owners and tenant purge', async t => {
  const dsn = process.env.HTTP_IDEMPOTENCY_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  if (!dsn) {
    assert.notEqual(process.env.HTTP_IDEMPOTENCY_TEST_REQUIRED, '1', 'CI requires a dedicated real Postgres');
    return t.skip('HTTP_IDEMPOTENCY_TEST_DATABASE_URL and TEST_DATABASE_URL are absent; a dedicated real Postgres is required');
  }
  let pg;
  try { pg = (await import('pg')).default; }
  catch (error) { if (error.code === 'ERR_MODULE_NOT_FOUND' && process.env.HTTP_IDEMPOTENCY_TEST_REQUIRED !== '1') return t.skip('pg dependency is not installed'); throw error; }
  const pool = new pg.Pool({ connectionString: dsn });
  const tenantId = `http-idempotency-test-${randomUUID()}`;
  const otherTenant = `${tenantId}-other`;
  const args = { pool, tenantId, principalId: 'fixture-user', key: 'same-key-123', method: 'POST', url: '/v1/flows/workspaces/ws/flows', rawBody: Buffer.from('{}') };
  try {
    await pool.query(await readFile('packages/provisioning-orchestrator/src/migrations/124-http-idempotency.sql', 'utf8'));
    const sessions = await Promise.all(Array.from({ length: 20 }, () => reserveHttpRequest(args)));
    const winners = sessions.filter(session => session.complete);
    assert.equal(winners.length, 1);
    assert.ok(sessions.filter(s => s.response).every(s => s.response.statusCode === 409));
    await winners[0].complete({ statusCode: 201, body: { id: 'flow-1' } });
    assert.equal((await reserveHttpRequest(args)).response.body.id, 'flow-1');
    await pool.query("UPDATE public.http_idempotency_records SET expires_at=clock_timestamp() - interval '1 second' WHERE tenant_id=$1", [tenantId]);
    const renewed = await reserveHttpRequest(args);
    assert.equal(renewed.response, undefined);
    await winners[0].complete({ statusCode: 201, body: { id: 'stale-flow' } });
    assert.equal((await reserveHttpRequest(args)).response.body.code, 'IDEMPOTENCY_KEY_IN_PROGRESS');
    await renewed.complete({ statusCode: 201, body: { id: 'flow-2' } });
    const independent = await reserveHttpRequest({ ...args, tenantId: otherTenant });
    await independent.complete({ statusCode: 201, body: { id: 'other-flow' } });
    await purgeTenant(pool, tenantId);
    const fresh = await reserveHttpRequest(args);
    assert.equal(fresh.response, undefined);
    await fresh.release();
    // A released key can be reserved again as the same operation; an expired one is a new operation.
    const retried = await reserveHttpRequest(args);
    assert.equal(retried.requestKey, fresh.requestKey);
    await retried.release();
    // A release that commits with its reply lost leaves its handle unsettled, so a later release or
    // completion does run SQL. Neither may touch the newer claim, whether it is in progress or completed.
    for (const operation of ['release', 'complete']) {
      for (const state of ['in-progress', 'completed']) {
        const scoped = { ...args, key: `lost-${operation}-${state}` };
        const label = `stale ${operation}, successor ${state}`;
        const updates = [];
        let loseReply = true;
        const lossy = { async query(sql, values) {
          const result = await pool.query(sql, values);
          if (sql.startsWith('UPDATE')) {
            updates.push(result.rowCount);
            if (loseReply) { loseReply = false; throw new Error('fixture lost reply'); }
          }
          return result;
        } };
        const record = async () => (await pool.query('SELECT *, expires_at::text AS claim FROM public.http_idempotency_records WHERE tenant_id=$1 AND idempotency_key=$2', [tenantId, scoped.key])).rows[0];
        const stale = await reserveHttpRequest({ ...scoped, pool: lossy });
        await assert.rejects(stale.release(), /fixture lost reply/);
        const successor = await reserveHttpRequest(scoped);
        assert.equal(successor.requestKey, stale.requestKey, label);
        const finish = () => successor.complete({ statusCode: 201, body: { id: 'flow-3' } });
        if (state === 'completed') await finish();
        const before = await record();
        await (operation === 'release' ? stale.release() : stale.complete({ statusCode: 201, body: { id: 'stale-flow' } }));
        assert.deepEqual(updates, [1, 0], label);
        assert.deepEqual(await record(), before, label);
        if (state === 'in-progress') {
          assert.equal((await reserveHttpRequest(scoped)).response.body.code, 'IDEMPOTENCY_KEY_IN_PROGRESS', label);
          await finish();
        }
        assert.equal((await reserveHttpRequest(scoped)).response.body.id, 'flow-3', label);
      }
    }
    await pool.query("UPDATE public.http_idempotency_records SET expires_at=clock_timestamp() - interval '1 second' WHERE tenant_id=$1", [tenantId]);
    const expired = await reserveHttpRequest(args);
    assert.notEqual(expired.requestKey, fresh.requestKey);
    await expired.release();
    const changed = await reserveHttpRequest({ ...args, rawBody: Buffer.from('{"other":true}') });
    assert.equal(changed.response, undefined);
    await changed.release();
    assert.equal((await reserveHttpRequest({ ...args, tenantId: otherTenant })).response.body.id, 'other-flow');
  } finally {
    await pool.query('DELETE FROM public.http_idempotency_records WHERE tenant_id = ANY($1)', [[tenantId, otherTenant]]).catch(() => {});
    await pool.end();
  }
});
