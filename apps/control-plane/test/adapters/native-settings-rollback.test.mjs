import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ensureSchema, upsertFnAction, listFnActionVersions, activateFnActionVersion } from '../../tenant-store.mjs';

test('PostgreSQL restores the plain settings saved with a rolled back version', { skip: !process.env.DATABASE_URL }, async () => {
  const schema = `native_settings_${randomUUID().replaceAll('-', '')}`;
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema},public`);
    await ensureSchema(client);
    const definition = { resourceId: 'fn-settings', workspaceId: 'ws-settings', tenantId: 'tenant-settings', actionName: 'settings',
      runtime: 'python:3.12', entrypoint: 'main', sourceCode: 'def main(args): return args', memoryMb: 128, timeoutMs: 120000 };
    await upsertFnAction(client, { ...definition, plainSettings: { COLOR: 'blue' } });
    const first = (await listFnActionVersions(client, definition.resourceId))[0];
    assert.deepEqual(first.plain_settings, { COLOR: 'blue' });
    const updated = await upsertFnAction(client, { ...definition, timeoutMs: 1000, plainSettings: { COLOR: 'red' } });
    assert.deepEqual(updated.plain_settings, { COLOR: 'red' });
    const restored = await activateFnActionVersion(client, updated, first);
    assert.deepEqual(restored.plain_settings, { COLOR: 'blue' });
    assert.equal(restored.timeout_ms, 120000);
    await client.query('UPDATE fn_action_versions SET plain_settings=NULL WHERE version_id=$1', [first.version_id]);
    const legacy = (await listFnActionVersions(client, definition.resourceId)).find(version => version.version_id === first.version_id);
    assert.equal((await activateFnActionVersion(client, restored, legacy)).plain_settings, null);
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  }
});
