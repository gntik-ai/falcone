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
    const rows = (await pool.query('SELECT total FROM function_build_metric_totals')).rows;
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
  assert.deepEqual(await total(), [3]); // Two completed builds plus the unfinished build failed by deletion.
  await pool.query("DELETE FROM function_builds");
  assert.deepEqual(await total(), [3]);
  await pool.query(migration); // Service restarts must not seed the same events again.
  assert.deepEqual(await total(), [3]);
  await pool.query('BEGIN');
  await build('rolled-back', 'failed');
  await pool.query('ROLLBACK');
  assert.deepEqual(await total(), [3]);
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
