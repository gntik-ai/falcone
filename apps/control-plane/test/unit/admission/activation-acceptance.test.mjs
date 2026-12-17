import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptActivation, DuplicateActivationError } from '../../../src/admission/activation-acceptance.mjs';

const context = { tenant_id: 'tenant', workspace_id: 'workspace' };
function fixture({ failure, commit = async () => {} } = {}) {
  const rows = { activation: [], dedup: [], outbox: [] };
  let calls = 0;
  let rollbacks = 0;
  const store = {
    async accept(record) {
      calls++;
      const pending = {};
      try {
        for (const phase of ['activation', 'dedup', 'outbox']) {
          if (failure === phase) throw new Error(phase);
          if (phase === 'dedup' && rows.dedup.some(row => row.tenant_id === record.tenant_id &&
            row.workspace_id === record.workspace_id && row.idempotency_key === record.idempotency_key)) {
            throw new DuplicateActivationError();
          }
          pending[phase] = { ...record };
        }
        if (failure === 'commit') throw new Error('commit');
        await commit();
        for (const phase of Object.keys(rows)) rows[phase].push(pending[phase]);
      } catch (error) {
        rollbacks++;
        throw error;
      }
    },
  };
  return { rows, accept: (overrides = {}) => acceptActivation({ store, context, idempotencyKey: 'key', payload: { value: 1 }, ...overrides }),
    calls: () => calls, rollbacks: () => rollbacks };
}

test('acceptance returns the shared activation ID only after commit resolves', async () => {
  let releaseCommit;
  const commit = new Promise(resolve => { releaseCommit = resolve; });
  const f = fixture({ commit: () => commit });
  let resolved = false;
  const accepted = f.accept().then(id => { resolved = true; return id; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, false);
  assert.ok(Object.values(f.rows).every(rows => rows.length === 0));
  releaseCommit();
  const id = await accepted;
  for (const rows of Object.values(f.rows)) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].activation_id, id);
    assert.equal(rows[0].tenant_id, context.tenant_id);
    assert.equal(rows[0].workspace_id, context.workspace_id);
  }
});

for (const failure of ['activation', 'dedup', 'outbox', 'commit']) {
  test(`${failure} failure rejects without an ID and rolls back all rows`, async () => {
    const f = fixture({ failure });
    await assert.rejects(f.accept(), error => error.message === failure && !('activation_id' in error));
    assert.equal(f.rollbacks(), 1);
    assert.ok(Object.values(f.rows).every(rows => rows.length === 0));
  });
}

test('duplicate scope and key reject without returning the original activation', async () => {
  const f = fixture();
  await f.accept();
  await assert.rejects(f.accept(), error => error instanceof DuplicateActivationError &&
    error.code === 'duplicate_activation' && !('activation_id' in error));
  assert.ok(Object.values(f.rows).every(rows => rows.length === 1));
  assert.equal(f.rollbacks(), 1);
});

for (const field of ['tenant_id', 'workspace_id']) {
  test(`the same key with a different ${field} creates a separate activation`, async () => {
    const f = fixture();
    const first = await f.accept();
    const second = await f.accept({ context: { ...context, [field]: 'other' } });
    assert.notEqual(first, second);
    assert.ok(Object.values(f.rows).every(rows => rows.length === 2));
  });
}

test('scope comes from context even when the payload claims another scope', async () => {
  const f = fixture();
  await f.accept({ payload: { tenant_id: 'forged', workspace_id: 'forged' } });
  for (const rows of Object.values(f.rows)) {
    assert.equal(rows[0].tenant_id, context.tenant_id);
    assert.equal(rows[0].workspace_id, context.workspace_id);
  }
});

test('missing or incomplete context and invalid keys reject before calling the store', async () => {
  const f = fixture();
  for (const invalid of [undefined, null, {}, { tenant_id: 'tenant' }, { ...context, workspace_id: ' ' }]) {
    await assert.rejects(f.accept({ context: invalid }), TypeError);
  }
  await assert.rejects(f.accept({ idempotencyKey: '' }), TypeError);
  assert.equal(f.calls(), 0);
});
