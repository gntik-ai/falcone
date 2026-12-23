import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { ensureSchema, insertFnActivation, purgeTenant, purgeWorkspace } from '../../apps/control-plane/tenant-store.mjs';

const connectionString = process.env.DATABASE_URL ?? process.env.HTTP_IDEMPOTENCY_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const required = process.env.HTTP_IDEMPOTENCY_TEST_REQUIRED === '1';
const postgresTest = (name, fn) => test(name, { skip: !connectionString && !required }, fn);
const migration = readFileSync(new URL('../../apps/control-plane/migrations/002-activation-acceptance.sql', import.meta.url), 'utf8');
const legacyTable = readFileSync(new URL('../../apps/control-plane/tenant-store.mjs', import.meta.url), 'utf8')
  .match(/CREATE TABLE IF NOT EXISTS fn_activations \([\s\S]*?\)`/)[0].slice(0, -1);
const tables = ['fn_activations', 'activation_dedup', 'activation_outbox'];
const columns = [
  ['activation_id', 'tenant_id', 'workspace_id', 'status', 'payload', 'created_at'],
  ['tenant_id', 'workspace_id', 'idempotency_key', 'activation_id', 'created_at'],
  ['outbox_id', 'tenant_id', 'workspace_id', 'activation_id', 'event_type', 'payload', 'created_at', 'delivery_state'],
];

async function fixture(run) {
  // The existing required PostgreSQL CI entry point must never silently skip.
  assert.ok(connectionString, 'A real PostgreSQL connection is required for activation schema regression tests');
  const client = new pg.Client({ connectionString });
  await client.connect();
  const schema = `activation_test_${randomUUID().replaceAll('-', '')}`;
  const role = `${schema}_app`;
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}, public`);
    await run(client, schema, role);
  } finally {
    await client.query('ROLLBACK');
    await client.query('RESET ROLE');
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    await client.query(`DROP ROLE IF EXISTS ${role}`);
    await client.end();
  }
}
async function base(client) {
  await client.query('CREATE TABLE workspaces (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)');
  await client.query("INSERT INTO workspaces VALUES ('wa','ta'), ('wa2','ta'), ('wb','tb')");
  await client.query(legacyTable);
}
async function insert(client, id, tenant = 'ta', workspace = 'wa', key = id) {
  await client.query(`INSERT INTO fn_activations (activation_id,tenant_id,workspace_id,status,payload)
    VALUES ($1,$2,$3,'accepted','{}')`, [id, tenant, workspace]);
  await client.query('INSERT INTO activation_dedup (tenant_id,workspace_id,idempotency_key,activation_id) VALUES ($1,$2,$3,$4)', [tenant, workspace, key, id]);
  await client.query(`INSERT INTO activation_outbox (outbox_id,tenant_id,workspace_id,activation_id,event_type,payload)
    VALUES ($1,$2,$3,$1,'activation.accepted','{}')`, [id, tenant, workspace]);
}

for (const upgrade of [false, true]) {
  postgresTest(`activation schema ${upgrade ? 'upgrade' : 'fresh'} and rerun through the owner`, async () => fixture(async (client, schema) => {
    if (upgrade) {
      await base(client);
      await client.query("INSERT INTO fn_activations (activation_id,resource_id,workspace_id,status,started_at,result,logs,duration_ms) VALUES ('old','resource','wa','done','2026-01-01','{\"ok\":true}','[\"legacy log\"]',42)");
      await ensureSchema(client);
      await ensureSchema(client);
      const { rows: [old] } = await client.query("SELECT * FROM fn_activations WHERE activation_id='old'");
      assert.equal(old.tenant_id, 'ta');
      assert.equal(old.created_at.toISOString(), old.started_at.toISOString());
      assert.equal(old.status, 'done');
      assert.equal(old.resource_id, 'resource');
      assert.deepEqual(old.result, { ok: true });
      assert.deepEqual(old.logs, ['legacy log']);
      assert.equal(old.duration_ms, 42);
      assert.deepEqual(old.payload, {});
      await insertFnActivation({ connect: async () => ({ query: client.query.bind(client), release() {} }) }, { activationId: 'legacy-new', resourceId: 'resource', workspaceId: 'wa', status: 'success', startedAt: new Date() }, { tenant_id: 'ta', workspace_id: 'wa', resource_id: 'resource' });
    } else {
      await ensureSchema(client);
      await ensureSchema(client);
    }
    for (const [i, table] of tables.entries()) {
      const { rows } = await client.query('SELECT column_name,is_nullable,data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', [schema, table]);
      for (const column of columns[i]) {
        const field = rows.find(row => row.column_name === column);
        assert.equal(field?.is_nullable, 'NO', `${table}.${column}`);
        assert.equal(field.data_type, column === 'payload' ? 'jsonb' : column === 'created_at' ? 'timestamp with time zone' : 'text');
      }
      const { rows: [rls] } = await client.query('SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass', [table]);
      assert.deepEqual(rls, { relrowsecurity: true, relforcerowsecurity: true });
    }
    const { rows: keys } = await client.query(`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid IN ('activation_dedup'::regclass,'activation_outbox'::regclass)`);
    assert.equal(keys.find(k => k.conname === 'activation_dedup_scope_key').definition, 'UNIQUE (tenant_id, workspace_id, idempotency_key)');
    for (const name of ['activation_dedup_activation_fk', 'activation_outbox_activation_fk']) {
      assert.equal(keys.find(k => k.conname === name).definition, 'FOREIGN KEY (tenant_id, workspace_id, activation_id) REFERENCES fn_activations(tenant_id, workspace_id, activation_id)');
    }
  }));
}

postgresTest('activation migration rejects orphaned, ambiguous and mismatched ownership atomically', async () => fixture(async client => {
  await base(client);
  await client.query("INSERT INTO fn_activations (activation_id,resource_id,workspace_id,status) VALUES ('old','r','missing','done')");
  await assert.rejects(client.query(migration), /ownership/);
  assert.equal((await client.query("SELECT count(*) FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='fn_activations' AND column_name='tenant_id'")).rows[0].count, '0');
  await client.query("UPDATE fn_activations SET workspace_id='wa'");
  await client.query('ALTER TABLE workspaces DROP CONSTRAINT workspaces_pkey');
  await client.query("INSERT INTO workspaces VALUES ('wa','tb')");
  await assert.rejects(client.query(migration), /ownership/);
  await client.query("DELETE FROM workspaces WHERE id='wa' AND tenant_id='tb'");
  await client.query("ALTER TABLE fn_activations ADD COLUMN tenant_id TEXT DEFAULT 'tb'");
  await assert.rejects(client.query(migration), /ownership/);
}));

postgresTest('atomic acceptance, concurrent deduplication, scoped foreign keys and application RLS', async () => fixture(async (client, schema, role) => {
  await base(client);
  await client.query(migration);
  await client.query('BEGIN');
  await insert(client, 'rolled-back');
  await client.query('ROLLBACK');
  for (const table of tables) assert.equal((await client.query(`SELECT count(*) FROM ${table}`)).rows[0].count, '0');
  await client.query('BEGIN');
  await insert(client, 'committed', 'ta', 'wa', 'same-key');
  await client.query('COMMIT');
  await insert(client, 'other-workspace', 'ta', 'wa2', 'same-key');
  await insert(client, 'other-tenant', 'tb', 'wb', 'same-key');
  for (const table of ['activation_dedup', 'activation_outbox']) {
    const sql = table === 'activation_dedup'
      ? "INSERT INTO activation_dedup VALUES ('tb','wb','forged','committed',now())"
      : "INSERT INTO activation_outbox VALUES ('forged','tb','wb','committed','activation.accepted','{}',now(),'pending')";
    await assert.rejects(client.query(sql), { code: '23503' });
  }
  await assert.rejects(insert(client, 'forged-owner', 'tb', 'wa'), { code: '23503' });

  const contender = new pg.Client({ connectionString });
  await contender.connect();
  try {
    await contender.query(`SET search_path TO ${schema}, public`);
    await client.query('BEGIN');
    await insert(client, 'race-winner', 'ta', 'wa', 'race');
    await contender.query('BEGIN');
    const duplicate = insert(contender, 'race-loser', 'ta', 'wa', 'race');
    // Attach the rejection handler before releasing the competing transaction lock.
    const rejected = assert.rejects(duplicate, { code: '23505' });
    const deadline = Date.now() + 5000;
    while (true) {
      await client.query('SELECT pg_stat_clear_snapshot()');
      const { rows: [activity] } = await client.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [contender.processID]);
      if (activity?.wait_event_type === 'Lock') break;
      assert.ok(Date.now() < deadline, 'competing insert must wait for the uncommitted dedup key');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await client.query('COMMIT');
    await rejected;
    await contender.query('ROLLBACK');
    assert.equal((await client.query("SELECT count(*) FROM fn_activations WHERE activation_id='race-loser'")).rows[0].count, '0');
  } finally {
    await client.query('ROLLBACK');
    await contender.query('ROLLBACK');
    await contender.end();
  }

  await client.query(`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`);
  await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables.join(',')} TO ${role}`);
  await client.query(`SET ROLE ${role}`);
  for (const table of tables) {
    assert.equal((await client.query(`SELECT count(*) FROM ${table}`)).rows[0].count, '0');
    assert.equal((await client.query(`UPDATE ${table} SET tenant_id=tenant_id`)).rowCount, 0);
    assert.equal((await client.query(`DELETE FROM ${table}`)).rowCount, 0);
  }
  await assert.rejects(insert(client, 'no-scope'), { code: '42501' });
  await assert.rejects(client.query("INSERT INTO activation_dedup VALUES ('ta','wa','no-scope','committed',now())"), { code: '42501' });
  await assert.rejects(client.query("INSERT INTO activation_outbox VALUES ('no-scope','ta','wa','committed','activation.accepted','{}',now(),'pending')"), { code: '42501' });
  await client.query("SELECT set_config('app.tenant_id','ta',false), set_config('app.workspace_id','wa',false)");
  for (const table of tables) {
    const { rows } = await client.query(`SELECT * FROM ${table}`);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.tenant_id === 'ta' && row.workspace_id === 'wa'));
    assert.equal((await client.query(`UPDATE ${table} SET tenant_id=tenant_id WHERE tenant_id='tb'`)).rowCount, 0);
    assert.equal((await client.query(`DELETE FROM ${table} WHERE tenant_id='tb'`)).rowCount, 0);
    await assert.rejects(client.query(`UPDATE ${table} SET tenant_id='tb', workspace_id='wb'`), { code: '42501' });
  }
  await client.query('BEGIN');
  await insert(client, 'app-accepted');
  await client.query('COMMIT');
  await client.query('RESET ROLE');
  await client.query(`GRANT SELECT ON workspaces TO ${role}`);
  await client.query(`SET ROLE ${role}`);
  const legacy = await insertFnActivation({ connect: async () => ({ query: client.query.bind(client), release() {} }) }, { activationId: 'legacy-app', resourceId: 'resource', workspaceId: 'wa', status: 'success', startedAt: new Date() }, { tenant_id: 'ta', workspace_id: 'wa', resource_id: 'resource' });
  assert.equal(legacy.tenant_id, 'ta');
  assert.equal(legacy.resource_id, 'resource');
  await assert.rejects(insert(client, 'cross-scope', 'tb', 'wb'), { code: '42501' });
  await assert.rejects(client.query("INSERT INTO activation_dedup VALUES ('tb','wb','cross','other-tenant',now())"), { code: '42501' });
  await assert.rejects(client.query("INSERT INTO activation_outbox VALUES ('cross','tb','wb','other-tenant','activation.accepted','{}',now(),'pending')"), { code: '42501' });
  await client.query("SELECT set_config('app.workspace_id','',false)");
  for (const table of tables) assert.equal((await client.query(`SELECT * FROM ${table}`)).rowCount, 0);
  await assert.rejects(insert(client, 'partial-scope'), { code: '42501' });
}));


postgresTest('explicit administrative purges remove activation children first and preserve other scopes', async () => fixture(async client => {
  await base(client);
  await client.query(migration);
  await insert(client, 'purge-workspace');
  await insert(client, 'purge-tenant', 'ta', 'wa2');
  await insert(client, 'keep-tenant', 'tb', 'wb');
  const pool = { query: (...args) => client.query(...args), connect: async () => ({ query: (...args) => client.query(...args), release() {} }) };
  await purgeWorkspace(pool, 'wa');
  for (const table of tables) {
    assert.equal((await client.query(`SELECT count(*) FROM ${table}`)).rows[0].count, '2');
  }
  await purgeTenant(pool, 'ta');
  for (const table of tables) {
    const { rows } = await client.query(`SELECT tenant_id,workspace_id,activation_id FROM ${table}`);
    assert.deepEqual(rows, [{ tenant_id: 'tb', workspace_id: 'wb', activation_id: 'keep-tenant' }]);
  }
  assert.deepEqual((await client.query('SELECT * FROM workspaces')).rows, [{ id: 'wb', tenant_id: 'tb' }]);
}));
