import test from 'node:test';
import assert from 'node:assert/strict';
import { upsertFnAction, activateFnActionVersion, ensureSchema } from '../../apps/control-plane/tenant-store.mjs';

test('version snapshots retain settings and rollback restores them including legacy absence', async () => {
  const action = { resource_id: 'fn-a', tenant_id: 'tenant-a', workspace_id: 'ws-a', plain_settings: { COLOR: 'blue' } };
  const writes = [];
  const pool = { query: async (sql, params = []) => {
    writes.push({ sql, params });
    if (sql.includes('INSERT INTO fn_actions')) return { rows: [action] };
    return { rows: [] };
  } };
  await ensureSchema(pool);
  assert.ok(writes.some(({ sql }) => sql === 'ALTER TABLE fn_action_versions ADD COLUMN IF NOT EXISTS plain_settings JSONB'));
  await upsertFnAction(pool, { resourceId: 'fn-a', plainSettings: { COLOR: 'red' } });
  const snapshot = writes.find(({ sql }) => sql.includes('INSERT INTO fn_action_versions'));
  assert.equal(snapshot.params[17], '{"COLOR":"red"}');
  await activateFnActionVersion(pool, action, { ...action, plain_settings: { COLOR: 'blue' } });
  assert.equal(writes.at(-1).params[10], '{"COLOR":"blue"}');
  assert.match(writes.at(-1).sql, /plain_settings=\$11/);
  await activateFnActionVersion(pool, action, { ...action, plain_settings: null });
  assert.equal(writes.at(-1).params[10], null);
});
