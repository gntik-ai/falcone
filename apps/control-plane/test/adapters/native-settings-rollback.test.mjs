import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { forwardMigration } from '../../governance-schema.mjs';
import { FN_HANDLERS } from '../../fn-handlers.mjs';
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

for (const backend of ['native', 'knative', 'native-invalid-settings']) test(`PostgreSQL ${backend} rollback validates its target under the secret lock with native alpha enabled`, { skip: !process.env.DATABASE_URL }, async t => {
  const schema = `rollback_lock_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await ensureSchema(pool);
  // The route tables are applied at boot, before any rollback can run.
  await pool.query(forwardMigration(readFileSync(new URL('../../../../packages/provisioning-orchestrator/src/migrations/126-revision-route-storage.sql', import.meta.url), 'utf8')));
  const definition = { resourceId: 'fn-settings', workspaceId: 'ws-settings', tenantId: 'tenant-settings', actionName: 'settings',
    runtime: 'python:3.12', entrypoint: 'main', sourceCode: 'def main(args): return args', memoryMb: 128, timeoutMs: 1000,
    ksvcName: 'fn-settings-service' };
  await upsertFnAction(pool, { ...definition, plainSettings: backend === 'native-invalid-settings' ? { '1COLOR': 'blue' } : { COLOR: 'blue' } });
  const target = (await listFnActionVersions(pool, definition.resourceId))[0];
  await upsertFnAction(pool, { ...definition, sourceCode: 'def main(args): return {}', plainSettings: { COLOR: 'red' } });
  await pool.query(`INSERT INTO function_backend_selections (tenant_id, workspace_id, resource_id, backend, target_mode, generation, actor)
    VALUES ($1,$2,$3,$4,'wasm',1,'operator')`, [definition.tenantId, definition.workspaceId, definition.resourceId, backend === 'native-invalid-settings' ? 'native' : backend]);
  let deployments = 0;
  const result = await FN_HANDLERS.fnRollback({
    pool, params: { actionId: definition.resourceId }, body: { versionId: target.version_id },
    identity: { sub: 'developer', username: 'developer', tenantId: definition.tenantId, workspaceId: definition.workspaceId,
      workspaceIds: [definition.workspaceId], roles: ['workspace_owner'], actorType: 'tenant_owner', scopes: [] },
    env: { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
      FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_SOURCE_BUILD_TESTERS: 'developer' },
    knativeRuntime: { functionsEnabled: true, canServeWorkloads: () => true, status: () => ({ state: 'ready' }) },
    deployKnativeService: async name => { assert.equal(name, definition.ksvcName); deployments++; },
    functionBuildRunner: { cancel: async () => {}, kick() {} },
  });
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM pg_locks WHERE locktype=\'advisory\' AND pid=pg_backend_pid()')).rows[0].count, 0);
  if (backend === 'native-invalid-settings') {
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.code, 'SETTING_NOT_ALLOWED');
    assert.equal((await pool.query('SELECT plain_settings FROM fn_actions WHERE resource_id=$1', [definition.resourceId])).rows[0].plain_settings.COLOR, 'red');
    assert.equal((await pool.query('SELECT * FROM function_builds')).rows.length, 0);
    return;
  }
  assert.equal(result.statusCode, 202);
  assert.equal(deployments, backend === 'knative' ? 1 : 0);
  const builds = (await pool.query('SELECT * FROM function_builds')).rows;
  assert.equal(builds.length, backend === 'native' ? 1 : 0);
  if (backend === 'native') {
    assert.equal(result.body.buildId, builds[0].build_id);
    assert.deepEqual(builds[0].environment, { COLOR: 'blue' });
    assert.equal(builds[0].timeout_ms, 1000);
  }
});
