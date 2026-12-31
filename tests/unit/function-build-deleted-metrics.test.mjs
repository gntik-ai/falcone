import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { deleteFnAction } from '../../apps/control-plane/tenant-store.mjs';

const databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
test('deleting a queued JavaScript Function counts its build once as other, not failed', { skip: !databaseUrl, timeout: 10000 }, async t => {
  const connection = { connectionString: databaseUrl, connectionTimeoutMillis: 2000, max: 1 };
  const schema = `deleted_build_metrics_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool(connection);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const migrate = async name => pool.query(readFileSync(
    new URL(`../../apps/control-plane/migrations/${name}.sql`, import.meta.url), 'utf8'));
  await migrate('004-function-builds');
  await migrate('005-function-builds-cleanup');
  await pool.query(`CREATE TABLE fn_actions (resource_id text, tenant_id text);
    CREATE TABLE fn_activations (activation_id text, resource_id text, workspace_id text);
    CREATE TABLE activation_dedup (activation_id text, workspace_id text);
    CREATE TABLE activation_outbox (activation_id text, workspace_id text);
    CREATE TABLE fn_action_versions (resource_id text, tenant_id text);`);
  await migrate('006-native-function-settings');
  await migrate('011-function-background-calls');
  await migrate('012-function-build-metric-totals');

  const action = { resource_id: 'queued-function', tenant_id: 'tenant', workspace_id: 'workspace' };
  await pool.query('INSERT INTO fn_actions VALUES ($1,$2)', [action.resource_id, action.tenant_id]);
  await pool.query(`INSERT INTO function_builds
    (build_id,tenant_id,workspace_id,function_id,language,source_digest,entrypoint,status)
    VALUES ('queued-build',$1,$2,$3,'javascript','digest','main','queued')`,
  [action.tenant_id, action.workspace_id, action.resource_id]);
  assert.equal((await pool.query('SELECT count(*) FROM function_build_metric_totals')).rows[0].count, '0');

  await deleteFnAction(pool, action);
  const record = (await pool.query('SELECT status,code,message,finished_at FROM function_builds')).rows[0];
  assert.equal(record.status, 'failed');
  assert.equal(record.code, 'FUNCTION_DELETED');
  assert.equal(record.message, 'The Function was deleted.');
  assert.ok(record.finished_at);
  // Repeated deletion must not count the same terminal transition again.
  await deleteFnAction(pool, action);
  const totals = (await pool.query(
    'SELECT language,result,total::integer FROM function_build_metric_totals ORDER BY language,result')).rows;
  assert.deepEqual(totals, [{ language: 'javascript', result: 'other', total: 1 }],
    'Deleting a queued Function is not a build failure: count exactly one other result and no failed result');
});
