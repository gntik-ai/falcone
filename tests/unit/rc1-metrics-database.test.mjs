import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createRequire } from 'node:module';
const controlPlanePg = createRequire(new URL('../../apps/control-plane/package.json', import.meta.url))('pg');
import { createMetricsReader } from '../../packages/observability/operational-metrics.mjs';
import { createNativeRunStore } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { setImmediate } from 'node:timers/promises';
import { configureFunctionBuildMetrics, renderMetrics } from '../../apps/control-plane/metrics-registry.mjs';
import { deleteFnAction } from '../../apps/control-plane/tenant-store.mjs';
import { readFileSync } from 'node:fs';

const databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
test('metrics counts have usable partial indexes and separate time-limited connections', { skip: !databaseUrl, timeout: 10000 }, async t => {
  const schema = `metrics_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new controlPlanePg.Pool({ connectionString: databaseUrl, password: process.env.PGPASSWORD, max: 1, options: `-c search_path=${schema},public` });
  const reader = createMetricsReader(pool);
  assert.notEqual(reader, pool);
  assert.equal(Object.keys(pool.options).includes('password'), false);
  assert.equal(reader.options.password, pool.options.password);
  t.after(async () => { await reader.end(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await createNativeRunStore(pool).ensureSchema();
  await pool.query(readFileSync(new URL('../../apps/control-plane/migrations/004-function-builds.sql', import.meta.url), 'utf8'));
  await pool.query(readFileSync(new URL('../../apps/control-plane/migrations/011-function-build-metrics.sql', import.meta.url), 'utf8'));
  await pool.query(readFileSync(new URL('../../apps/control-plane/migrations/005-function-builds-cleanup.sql', import.meta.url), 'utf8'));
  const migration = readFileSync(new URL('../../apps/control-plane/migrations/012-function-build-metric-totals.sql', import.meta.url), 'utf8');
  await pool.query(migration);
  await pool.query(`CREATE TABLE fn_actions (resource_id text, tenant_id text);
    CREATE TABLE fn_activations (activation_id text, resource_id text, workspace_id text);
    CREATE TABLE activation_dedup (activation_id text, workspace_id text);
    CREATE TABLE activation_outbox (activation_id text, workspace_id text);
    CREATE TABLE fn_action_versions (resource_id text, tenant_id text);`);
  await pool.query(readFileSync(new URL('../../apps/control-plane/migrations/006-native-function-settings.sql', import.meta.url), 'utf8'));
  await pool.query(readFileSync(new URL('../../apps/control-plane/migrations/011-function-background-calls.sql', import.meta.url), 'utf8'));
  const build = async (id, status = 'queued') => pool.query(`INSERT INTO function_builds
    (build_id,tenant_id,workspace_id,function_id,source_digest,entrypoint,status,finished_at)
    VALUES ($1,'tenant-private','workspace-private','function-private','digest','main',$2,
      CASE WHEN $2='failed' THEN NOW() END)`, [id, status]);
  let clock = 0;
  configureFunctionBuildMetrics({ query: options => pool.query(options) }, { now: () => clock });
  const total = async () => {
    clock += 30000;
    renderMetrics();
    // Queue behind the asynchronous refresh on the single connection.
    await setImmediate();
    const rows = (await pool.query('SELECT total FROM function_build_metric_totals ORDER BY result')).rows;
    await setImmediate();
    const text = renderMetrics();
    assert.match(text, new RegExp(`falcone_function_builds_ended_total\\{language="python",result="failed"\\} ${rows[0].total}(?:\\n|$)`));
    assert.doesNotMatch(text, /tenant-private|workspace-private|function-private/);
    return rows.map(row => Number(row.total));
  };
  await build('first');
  await pool.query("UPDATE function_builds SET status='failed',finished_at=NOW() WHERE build_id='first'");
  await pool.query("UPDATE function_builds SET finished_at=NOW() WHERE build_id='first'");
  assert.deepEqual(await total(), [1]);
  await build('deleted-between-scrapes', 'failed');
  await build('unfinished');
  await pool.query("INSERT INTO fn_actions VALUES ('function-private','tenant-private')");
  await deleteFnAction(pool, { resource_id: 'function-private', tenant_id: 'tenant-private', workspace_id: 'workspace-private' });
  assert.deepEqual(await total(), [2, 1]); // Two failures and one unfinished build ended by deletion.
  await pool.query("DELETE FROM function_builds");
  assert.deepEqual(await total(), [2, 1]);
  await pool.query(migration); // Service restarts must not seed the same events again.
  assert.deepEqual(await total(), [2, 1]);
  await pool.query('BEGIN');
  await build('rolled-back', 'failed');
  await pool.query('ROLLBACK');
  assert.deepEqual(await total(), [2, 1]);
  const client = await pool.connect();
  try {
    await client.query('SET enable_seqscan=off');
    const active = await client.query('EXPLAIN SELECT count(*), min(metrics_started_at) FROM flow_native_runs WHERE finished_at IS NULL');
    assert.match(JSON.stringify(active.rows), /flow_native_runs_metrics_active/);
    const builds = await client.query('EXPLAIN SELECT total FROM function_build_metric_totals WHERE language=\'python\' AND result=\'failed\'');
    assert.match(JSON.stringify(builds.rows), /function_build_metric_totals_pkey/);
    // The only application connection is held. The count still has a separate connection.
    const settings = await reader.query('SHOW statement_timeout');
    assert.equal(settings.rows[0].statement_timeout, '1s');
    const slow = assert.rejects(reader.query('SELECT pg_sleep(5)'), /statement timeout|Query read timeout/);
    assert.equal((await client.query('SELECT 1 AS ok')).rows[0].ok, 1);
    await slow;
    await assert.rejects(reader.query('SELECT 1 FROM missing_metrics_table'), /does not exist/);
    assert.equal((await client.query('SELECT 1 AS ok')).rows[0].ok, 1);
  } finally { client.release(); }
});

test('build metric classification preserves records and existing totals across restart', { skip: !databaseUrl, timeout: 10000 }, async t => {
  const schema = `build_results_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const name of ['004-function-builds', '005-function-builds-cleanup', '008-function-preparations']) {
    await pool.query(readFileSync(new URL(`../../apps/control-plane/migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  await pool.query(`CREATE TABLE function_route_generations
    (tenant_id text, workspace_id text, function_id text, generation bigint, targets jsonb)`);
  const migration = readFileSync(new URL('../../apps/control-plane/migrations/012-function-build-metric-totals.sql', import.meta.url), 'utf8');
  await pool.query(migration);
  await pool.query("INSERT INTO function_build_metric_totals VALUES ('javascript','failed',38)");
  await pool.query(`INSERT INTO function_route_generations VALUES
    ('tenant','workspace','function',1,'[{"revision_id":"old","weight":100}]'),
    ('tenant','workspace','function',2,'[{"revision_id":"serving","weight":100}]')`);
  const cases = [
    ['queued', 'FUNCTION_DELETED', null, 'other'],
    ['building', 'FUNCTION_DELETED', null, 'other'],
    ['preparing', 'FUNCTION_DELETED', 'old', 'other'],
    ['preparing', 'FUNCTION_DELETED', 'serving', 'succeeded'],
    ['queued', 'SUPERSEDED', null, 'other'],
    ['building', 'SUPERSEDED', null, 'other'],
    ['preparing', 'SUPERSEDED', 'old', 'other'],
    ['preparing', 'PREPARE_TIMEOUT', 'old', 'failed'],
    ['preparing', 'compile_failed', 'serving', 'failed'],
  ];
  const expected = { failed: 38, other: 0, succeeded: 0 };
  for (const [index, [status, code, revision, result]] of cases.entries()) {
    await pool.query(`INSERT INTO function_builds
      (build_id,tenant_id,workspace_id,function_id,language,source_digest,entrypoint,status,revision_id)
      VALUES ($1,'tenant','workspace','function','javascript','digest','main',$2,$3)`, [String(index), status, revision]);
    await pool.query("UPDATE function_builds SET status='failed',code=$2,message='original',finished_at=NOW() WHERE build_id=$1", [String(index), code]);
    assert.deepEqual((await pool.query('SELECT status,code,message FROM function_builds WHERE build_id=$1', [String(index)])).rows,
      [{ status: 'failed', code, message: 'original' }]);
    await pool.query('UPDATE function_builds SET finished_at=NOW() WHERE build_id=$1', [String(index)]);
    expected[result]++;
  }
  const totals = async () => Object.fromEntries((await pool.query('SELECT result,total::integer FROM function_build_metric_totals')).rows.map(row => [row.result, row.total]));
  assert.deepEqual(await totals(), expected);
  await pool.query(migration);
  assert.deepEqual(await totals(), expected);

  await pool.query(`CREATE TABLE fn_actions (resource_id text, tenant_id text);
    CREATE TABLE fn_activations (activation_id text, resource_id text, workspace_id text);
    CREATE TABLE activation_dedup (activation_id text, workspace_id text);
    CREATE TABLE activation_outbox (activation_id text, workspace_id text);
    CREATE TABLE fn_action_versions (resource_id text, tenant_id text);`);
  for (const name of ['006-native-function-settings', '011-function-background-calls']) {
    await pool.query(readFileSync(new URL(`../../apps/control-plane/migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  await pool.query("INSERT INTO fn_actions VALUES ('function','tenant')");
  await pool.query(`INSERT INTO function_builds
    (build_id,tenant_id,workspace_id,function_id,language,source_digest,entrypoint,status,revision_id)
    VALUES ('routed-deletion','tenant','workspace','function','javascript','digest','main','preparing','serving')`);
  await deleteFnAction(pool, { resource_id: 'function', tenant_id: 'tenant', workspace_id: 'workspace' });
  expected.succeeded++;
  assert.deepEqual(await totals(), expected);
  assert.deepEqual((await pool.query("SELECT status,code,message FROM function_builds WHERE build_id='routed-deletion'")).rows,
    [{ status: 'failed', code: 'FUNCTION_DELETED', message: 'The Function was deleted.' }]);
});


test('build metric seed classifies existing finished records without reseeding totals', { skip: !databaseUrl, timeout: 10000 }, async t => {
  const schema = `build_seed_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await pool.query(readFileSync(new URL('../../apps/control-plane/migrations/004-function-builds.sql', import.meta.url), 'utf8'));
  for (const [id, status, code] of [
    ['deleted', 'failed', 'FUNCTION_DELETED'],
    ['superseded', 'failed', 'SUPERSEDED'],
    ['failed', 'failed', 'compile_failed'],
    ['succeeded', 'succeeded', null],
  ]) {
    await pool.query(`INSERT INTO function_builds
      (build_id,tenant_id,workspace_id,function_id,language,source_digest,entrypoint,status,code,finished_at)
      VALUES ($1,'tenant','workspace','function','javascript','digest','main',$2,$3,NOW())`, [id, status, code]);
  }
  const migration = readFileSync(new URL('../../apps/control-plane/migrations/012-function-build-metric-totals.sql', import.meta.url), 'utf8');
  const totals = async () => (await pool.query('SELECT result,total::integer FROM function_build_metric_totals ORDER BY result')).rows;
  const expected = [{ result: 'failed', total: 1 }, { result: 'other', total: 2 }, { result: 'succeeded', total: 1 }];
  await pool.query(migration);
  assert.deepEqual(await totals(), expected);
  await pool.query(migration);
  assert.deepEqual(await totals(), expected);
});
