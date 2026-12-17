import test from 'node:test';
import assert from 'node:assert/strict';
import { createActivationAcceptanceStore } from '../../src/adapters/postgres/activation-acceptance-store.mjs';

const record = { activation_id: 'activation', tenant_id: 'tenant-secret-scope', workspace_id: 'workspace-secret-scope', idempotency_key: 'key', payload: { value: 1 } };
function fixture(failAt, error = new Error('injected'), rollbackFails = false) {
  const calls = [];
  let released = 0;
  let connected = 0;
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (calls.length === failAt || (rollbackFails && sql === 'ROLLBACK')) throw error;
    },
    release() { released++; },
  };
  return { calls, store: createActivationAcceptanceStore({ async connect() { connected++; return client; } }),
    check() { assert.equal(released, 1); assert.equal(connected, 1); } };
}

test('acceptance commits three inserts in order on one released client with bound scope', async () => {
  const f = fixture();
  await f.store.accept(record);
  assert.deepEqual(f.calls.map(c => c.sql.split(/\s+/).slice(0, 3).join(' ')), [
    'BEGIN', "SELECT set_config('app.tenant_id', $1,", 'INSERT INTO fn_activations',
    'INSERT INTO activation_dedup', 'INSERT INTO activation_outbox', 'COMMIT',
  ]);
  for (const call of f.calls.slice(1, -1)) {
    assert.ok(call.params.includes(record.tenant_id));
    assert.ok(call.params.includes(record.workspace_id));
    assert.ok(!call.sql.includes(record.tenant_id));
    assert.ok(!call.sql.includes(record.workspace_id));
  }
  assert.deepEqual(f.calls[1].params, [record.tenant_id, record.workspace_id]);
  assert.match(f.calls[1].sql, /true/);
  assert.equal(f.calls[2].params[0], record.activation_id);
  assert.equal(f.calls[3].params[3], record.activation_id);
  assert.equal(f.calls[4].params[3], record.activation_id);
  f.check();
});

for (const [phase, failAt] of [['begin', 1], ['scope', 2], ['activation', 3], ['dedup', 4], ['outbox', 5], ['commit', 6]]) {
  test(`${phase} failure rolls back, preserves the error and releases the client`, async () => {
    const error = new Error(phase);
    const f = fixture(failAt, error);
    await assert.rejects(f.store.accept(record), e => e === error && !('activation_id' in e));
    assert.equal(f.calls.at(-1).sql, 'ROLLBACK');
    assert.equal(f.calls.length, failAt + 1);
    assert.equal(f.calls.some(c => c.sql === 'COMMIT'), phase === 'commit');
    f.check();
  });
}

test('dedup uniqueness failure rejects with a typed duplicate and performs no lookup', async () => {
  const f = fixture(4, Object.assign(new Error('unique'), { code: '23505' }));
  await assert.rejects(f.store.accept(record), { name: 'DuplicateActivationError', code: 'duplicate_activation' });
  assert.equal(f.calls.length, 5);
  assert.equal(f.calls.at(-1).sql, 'ROLLBACK');
  f.check();
});

test('uniqueness errors outside the dedup insert are not classified as duplicates', async () => {
  const error = Object.assign(new Error('unique'), { code: '23505' });
  const f = fixture(3, error, true);
  await assert.rejects(f.store.accept(record), e => e === error);
  f.check();
});
