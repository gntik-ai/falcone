import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { deployPythonComponent } from '../../functions-api/revisions/python-component.mjs';
import { createActiveRevisionBinding, ActiveRevisionNotFound } from '../../functions-api/revisions/active-binding.mjs';
import { createRevisionRuntimeReader } from '../../revision-runtime-manifest.mjs';
import { createRevisionRouteStore } from '../../revision-route-store.mjs';
import { forwardMigration } from '../../governance-schema.mjs';
import { scope, source, clock, env, fixture, memoryObjects, readSigningKey } from '../../../../tests/support/python-component.mjs';

async function database(run) {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const schema = `active_deploy_${randomUUID().replaceAll('-', '')}`;
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public` });
    for (const name of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await pool.query(forwardMigration(readFileSync(`packages/provisioning-orchestrator/src/migrations/${name}.sql`, 'utf8')));
    }
    await pool.query('CREATE TABLE fn_actions (tenant_id text,workspace_id text,resource_id text,source_code text,runtime text,entrypoint text)');
    await pool.query('INSERT INTO fn_actions VALUES ($1,$2,$3,$4,$5,$6)', [...Object.values(scope), source, 'python:3.12', 'handle']);
    await run(pool);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}
const postgres = (name, run) => test(name, { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(run));
// Synthetic component headers exercise storage and transactions, never Python execution.
const options = () => ({ env, clock, objects: memoryObjects(), readSigningKey });
async function deploy(pool, input, config = options()) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await deployPythonComponent(db, scope, input, config);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}
const changed = value => fixture(Buffer.from([0, 97, 115, 109, 13, 0, 1, 0, value]));

postgres('native deploy atomically activates revisions, preserves identical redeploys and isolates reads', async pool => {
  const binding = createActiveRevisionBinding(pool);
  await assert.rejects(binding.read(scope), ActiveRevisionNotFound);
  const config = options();
  const first = await deploy(pool, fixture(), config);
  const active = await binding.read(scope);
  assert.deepEqual(active, { revision_id: first.revision.revision_id, generation: 1 });
  assert.deepEqual(await createRevisionRuntimeReader(pool)(scope, active.revision_id), first);
  const original = await createRevisionRouteStore(pool).getRevision(scope, active.revision_id);
  await deploy(pool, fixture(), config);
  assert.deepEqual(await binding.read(scope), active);
  const second = await deploy(pool, changed(1));
  assert.deepEqual(await binding.read(scope), { revision_id: second.revision.revision_id, generation: 2 });
  assert.deepEqual(await createRevisionRouteStore(pool).getRevision(scope, active.revision_id), original);
  for (const field of ['tenant_id', 'workspace_id', 'function_id']) {
    await assert.rejects(binding.read({ ...scope, [field]: 'other' }), ActiveRevisionNotFound);
  }
  const before = await createRevisionRouteStore(pool).listRouteGenerations(scope);
  await assert.rejects(deploy(pool, changed(2), { ...options(), env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' } }), { code: 'PYTHON_ALPHA_REFUSED' });
  assert.deepEqual(await createRevisionRouteStore(pool).listRouteGenerations(scope), before);
});

for (const table of ['function_revisions', 'function_route_generations']) {
  postgres(`failed ${table} write rolls back both revision and active binding`, async pool => {
    await pool.query(`CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected write failure'; END $$`);
    await pool.query(`CREATE TRIGGER refuse_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_write()`);
    await assert.rejects(deploy(pool, fixture()), /injected write failure/);
    for (const name of ['function_revisions', 'function_route_generations']) {
      assert.equal((await pool.query(`SELECT count(*) FROM ${name}`)).rows[0].count, '0');
    }
  });
}

postgres('concurrent native deploys serialize generations and identical retries do not reactivate old revisions', async pool => {
  const inputs = [changed(1), changed(2), changed(3)];
  const configs = inputs.map(options);
  await Promise.all(inputs.map((input, index) => deploy(pool, input, configs[index])));
  const store = createRevisionRouteStore(pool);
  const history = await store.listRouteGenerations(scope);
  assert.deepEqual(history.map(row => row.generation), [1, 2, 3]);
  assert.equal(new Set(history.map(row => row.targets[0].revision_id)).size, 3);
  const active = await createActiveRevisionBinding(pool).read(scope);
  await Promise.all(inputs.map((input, index) => deploy(pool, input, configs[index])));
  assert.deepEqual(await createActiveRevisionBinding(pool).read(scope), active);
  assert.deepEqual(await store.listRouteGenerations(scope), history);
});
