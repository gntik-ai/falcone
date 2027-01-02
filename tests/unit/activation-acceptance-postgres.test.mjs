import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { ensureSchema, insertFnActivation, purgeTenant, purgeWorkspace, getFnAction, getFnActionVersion,
  activateFnActionVersion, deleteFnAction, listFnActivations } from '../../apps/control-plane/tenant-store.mjs';
import { retainFunctionCallsBatch } from '../../apps/control-plane/record-retention-calls.mjs';
import { retainFunctionBuildsBatch } from '../../apps/control-plane/record-retention-builds.mjs';
import { auditRecordRetentionDay } from '../../apps/control-plane/record-retention-audit.mjs';
import { createRecordRetentionWorker } from '../../apps/control-plane/record-retention-worker.mjs';
import { createActivationAcceptanceStore } from '../../apps/control-plane/src/adapters/postgres/activation-acceptance-store.mjs';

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
  await client.query(readFileSync(new URL('../../apps/control-plane/migrations/015-record-retention-audit.sql', import.meta.url), 'utf8'));
  await client.query("INSERT INTO record_retention_days(day) VALUES (CURRENT_DATE)");
  await client.query(`INSERT INTO record_retention_counts(day,mode,tenant_id,workspace_id,table_name,count)
    VALUES (CURRENT_DATE,'report','ta','wa2','fn_activations',1),
      (CURRENT_DATE,'report','tb','wb','fn_activations',1)`);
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
  assert.deepEqual((await client.query('SELECT tenant_id,workspace_id FROM record_retention_counts')).rows,
    [{ tenant_id: 'tb', workspace_id: 'wb' }], 'tenant purge removes retention accounting without touching another tenant');
  assert.deepEqual((await client.query('SELECT * FROM workspaces')).rows, [{ id: 'wb', tenant_id: 'tb' }]);
}));

async function retentionFixture(run) {
  return fixture(async (admin, schema, role) => {
    await base(admin);
    await admin.query(migration);
    await admin.query(readFileSync(new URL('../../apps/control-plane/migrations/011-function-background-calls.sql', import.meta.url), 'utf8'));
    await admin.query(readFileSync(new URL('../../apps/control-plane/migrations/013-record-retention-calls.sql', import.meta.url), 'utf8'));
    await admin.query(readFileSync(new URL('../../apps/control-plane/migrations/015-record-retention-audit.sql', import.meta.url), 'utf8'));
    await admin.query(`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
    const connections = new pg.Pool({ connectionString, max: 2 });
    const pool = { async connect() {
      const client = await connections.connect();
      await client.query(`SET ROLE ${role}`);
      await client.query(`SET search_path TO ${schema}, public`);
      return client;
    } };
    const seed = async (id, { tenant = 'ta', workspace = 'wa', age = '8 days', status = 'completed', flow = false, freshKey = false, background = null } = {}) => {
      await insert(admin, id, tenant, workspace);
      await admin.query(`UPDATE fn_activations SET status=$2, finished_at=CASE WHEN $3::text IS NULL THEN NULL
        ELSE transaction_timestamp() - $3::interval END, payload=$4::jsonb WHERE activation_id=$1`,
      [id, status, age, JSON.stringify(flow ? { flow: { runId: 'run-still-present' } } : {})]);
      if (!freshKey) await admin.query("UPDATE activation_dedup SET created_at=transaction_timestamp() - interval '8 days' WHERE activation_id=$1", [id]);
      if (background) await admin.query(`INSERT INTO function_background_calls
        (activation_id,tenant_id,workspace_id,function_id,closed_at) VALUES ($1,$2,$3,'function',
        CASE WHEN $4 THEN transaction_timestamp() - interval '8 days' ELSE NULL END)`, [id, tenant, workspace, background === 'closed']);
    };
    const batch = (env = {}, scope = {}) => retainFunctionCallsBatch({ pool, tenantId: 'ta', workspaceId: 'wa',
      env: { RECORD_RETENTION_DAYS: '7', ...env }, ...scope });
    try {
      const client = await pool.connect();
      try {
        assert.deepEqual((await client.query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0],
          { rolsuper: false, rolbypassrls: false });
        for (const table of tables) assert.equal((await client.query(`DELETE FROM ${table}`)).rowCount, 0, 'unscoped RLS deletes nothing');
      } finally { client.release(); }
      await run({ admin, pool, seed, batch });
    } finally { await connections.end(); }
  });
}

postgresTest('build retention preserves versions, newest builds, open work, cleanup obligations and metric totals', async () => retentionFixture(async ({ admin, pool }) => {
  await ensureSchema(admin);
  await admin.query(readFileSync(new URL('../../packages/provisioning-orchestrator/src/migrations/126-revision-route-storage.sql', import.meta.url), 'utf8'));
  await admin.query(`INSERT INTO fn_actions
    (resource_id,tenant_id,workspace_id,action_name,source_code)
    VALUES ('function','ta','wa','function','')`);
  await admin.query(`INSERT INTO function_route_generations
    (tenant_id,workspace_id,function_id,generation,targets,previous_targets,cross_mode_opt_in)
    VALUES ('ta','wa','function',1,'[{"revision_id":"serving-revision","weight":100}]','[]',false)`);
  await admin.query(`INSERT INTO fn_action_versions
    (version_id,tenant_id,workspace_id,resource_id,action_name,version_number,source_code)
    VALUES ('kept-version','ta','wa','function','function',1,'')`);
  // The fixture creates the ordinary role before these additional tables exist.
  const role = (await (async () => { const client = await pool.connect();
    try { return (await client.query('SELECT current_user AS role')).rows[0].role; }
    finally { client.release(); } })());
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON function_builds, function_build_metric_totals, fn_action_versions, fn_actions, function_route_generations TO ${role}`);
  const seed = async (id, { tenant = 'ta', workspace = 'wa', age = '8 days', status = 'succeeded', version = null, cleanup = false, created = '9 days' } = {}) => {
    await admin.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,
      source_digest,entrypoint,status,finished_at,created_at,version_id,cleanup_pending)
      VALUES ($1,$2,$3,'function','digest','main',$4,
        CASE WHEN $5::text IS NULL THEN NULL ELSE NOW()-$5::interval END,
        NOW()-$6::interval,$7,$8)`, [id, tenant, workspace, status, age, created, version, cleanup]);
  };
  await seed('old');
  await seed('version', { version: 'kept-version' });
  await seed('cleanup', { cleanup: true });
  await seed('running', { status: 'building', age: null });
  await seed('preparing', { status: 'preparing', age: null });
  await seed('recent', { age: '6 days' });
  await seed('newest', { created: '1 day' });
  await seed('serving');
  await admin.query("UPDATE function_builds SET revision_id='serving-revision' WHERE build_id='serving'");
  await seed('other-tenant', { tenant: 'tb', workspace: 'wb' });
  const batch = (env = {}) => retainFunctionBuildsBatch({ pool, tenantId: 'ta', workspaceId: 'wa',
    env: { RECORD_RETENTION_DAYS: '7', ...env } });
  const metrics = (await admin.query('SELECT * FROM function_build_metric_totals ORDER BY language,result')).rows;
  assert.equal((await batch({ RECORD_RETENTION_DAYS: '0', RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 0);
  assert.equal((await batch()).counts.function_builds, 1);
  assert.equal((await admin.query('SELECT count(*)::int AS count FROM function_builds')).rows[0].count, 9);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 1);
  assert.deepEqual((await admin.query('SELECT build_id FROM function_builds ORDER BY build_id')).rows.map(row => row.build_id),
    ['cleanup', 'newest', 'other-tenant', 'preparing', 'recent', 'running', 'serving', 'version']);
  assert.deepEqual((await admin.query('SELECT * FROM function_build_metric_totals ORDER BY language,result')).rows, metrics);
  assert.equal((await batch()).counts.function_builds, 0);
  await admin.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,
    source_digest,entrypoint,status,finished_at,created_at)
    SELECT 'bulk-' || n,'ta','wa','function','digest','main','failed',NOW()-interval '8 days',
      NOW()-interval '9 days' FROM generate_series(1,501) n`);
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('falcone-record-retention',0))");
    assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).busy, true);
  } finally { await holder.query('ROLLBACK'); holder.release(); }
  const mutation = await pool.connect();
  try {
    await mutation.query('BEGIN');
    await mutation.query("SELECT 1 FROM fn_actions WHERE resource_id='function' FOR UPDATE");
    assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 0);
  } finally { await mutation.query('ROLLBACK'); mutation.release(); }
  assert.equal((await batch()).counts.function_builds, 501);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 500);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 1);
  assert.equal((await batch()).counts.function_builds, 0);
  // A deleted Function's sole build is eligible once its runtime cleanup ends.
  await admin.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,
    source_digest,entrypoint,status,finished_at,created_at,cleanup_pending)
    VALUES ('sole-orphan','ta','wa','deleted-single','digest','main','failed',
      NOW()-interval '99 days',NOW()-interval '100 days',true)`);
  assert.equal((await batch()).counts.function_builds, 0);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 0);
  await admin.query("UPDATE function_builds SET cleanup_pending=false WHERE build_id='sole-orphan'");
  assert.equal((await batch()).counts.function_builds, 1);
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM function_builds WHERE build_id='sole-orphan'")).rows[0].count, 1);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 1);
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM function_builds WHERE build_id='sole-orphan'")).rows[0].count, 0);
  // More than a batch of orphaned builds must neither stay forever nor hide live builds.
  await admin.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,
    source_digest,entrypoint,status,finished_at,created_at)
    SELECT 'orphan-' || n,'ta','wa','deleted-function','digest','main','failed',NOW()-interval '8 days',
      NOW()-interval '9 days' FROM generate_series(1,503) n`);
  for (let n = 0; n < 9; n++) await seed(`live-${n}`);
  assert.equal((await batch()).counts.function_builds, 512);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 500);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 12);
  assert.equal((await batch()).counts.function_builds, 0);
  await admin.query(`INSERT INTO fn_actions
    (resource_id,tenant_id,workspace_id,action_name,source_code)
    VALUES ('available','ta','wa','available','')`);
  await admin.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,
    source_digest,entrypoint,status,finished_at,created_at)
    SELECT 'busy-' || n,'ta','wa','function','digest','main','failed',NOW()-interval '10 days',
      NOW()-interval '11 days' FROM generate_series(1,501) n`);
  await admin.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,
    source_digest,entrypoint,status,finished_at,created_at)
    SELECT 'available-' || n,'ta','wa','available','digest','main','failed',NOW()-interval '8 days',
      NOW()-interval '9 days' FROM generate_series(1,10) n`);
  const busy = await pool.connect();
  try {
    await busy.query('BEGIN');
    await busy.query("SELECT 1 FROM fn_actions WHERE resource_id='function' FOR UPDATE");
    assert.equal((await batch()).counts.function_builds, 510);
    assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 9);
  } finally { await busy.query('ROLLBACK'); busy.release(); }
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 500);
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.function_builds, 1);
  assert.equal((await batch()).counts.function_builds, 0);

  const scopedStore = { ...pool, async query(sql, params) {
    const client = await pool.connect();
    try { return await client.query(sql, params); }
    finally { client.release(); }
  } };
  const action = await getFnAction(scopedStore, 'function', 'ta');
  assert.ok(action, 'build cleanup preserves the Function');
  await createActivationAcceptanceStore(pool).accept({ activation_id: 'after-build-cleanup',
    tenant_id: action.tenant_id, workspace_id: action.workspace_id, idempotency_key: 'after-build-cleanup',
    payload: {}, row: { resource_id: action.resource_id } });
  assert.equal((await listFnActivations(pool, action.resource_id, 20, action))[0].activation_id, 'after-build-cleanup');
  const version = await getFnActionVersion(scopedStore, 'function', 'kept-version', 'ta');
  const restored = await activateFnActionVersion(scopedStore, action, version);
  assert.equal(restored.source_code, version.source_code, 'a version can be restored after unrelated builds are removed');
  assert.equal((await deleteFnAction(pool, restored)).resource_id, 'function');
  assert.equal(await getFnAction(scopedStore, 'function', 'ta'), null);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM fn_activations WHERE resource_id='function'")).rows[0].n, 0);
  assert.deepEqual((await admin.query("SELECT build_id FROM function_builds WHERE function_id='function' AND cleanup_pending ORDER BY build_id")).rows.map(row => row.build_id), ['cleanup', 'running'],
    'deleting a Function still preserves pending runtime cleanup');

}));

postgresTest('retention reports the same scoped call families it deletes, preserving open calls and recent keys', async () => retentionFixture(async ({ admin, seed, batch }) => {
  await seed('ended', { background: 'closed' });
  await seed('open', { age: null, status: 'running', background: 'open' });
  await seed('inconsistent-open', { background: 'open' });
  await seed('running-with-end', { status: 'running' });
  await seed('at-border', { age: '6 days 23 hours 59 minutes' });
  await seed('past-border', { age: '7 days 1 minute' });
  await seed('recent-key', { freshKey: true });
  await seed('flow-call', { flow: true });
  await seed('other-workspace', { workspace: 'wa2' });
  await seed('other-tenant', { tenant: 'tb', workspace: 'wb' });
  const report = await batch();
  assert.deepEqual(report, { busy: false, counts: { activation_dedup: 2, activation_outbox: 2, function_background_calls: 1, fn_activations: 2 } });
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 10);
  assert.deepEqual(await batch({ RECORD_RETENTION_DAYS: '0', RECORD_RETENTION_MODE: 'delete' }), {
    busy: false, counts: { activation_dedup: 0, activation_outbox: 0, function_background_calls: 0, fn_activations: 0 },
  });
  const deleted = await batch({ RECORD_RETENTION_MODE: 'delete' });
  assert.deepEqual(deleted, report);
  for (const table of tables) {
    assert.deepEqual((await admin.query(`SELECT activation_id FROM ${table} ORDER BY activation_id`)).rows.map(row => row.activation_id),
      ['at-border', 'flow-call', 'inconsistent-open', 'open', 'other-tenant', 'other-workspace', 'recent-key', 'running-with-end']);
  }
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.fn_activations, 0);
}));

postgresTest('retention drains large child families in bounded rounds without starving newer calls', async () => retentionFixture(async ({ admin, seed, batch }) => {
  await seed('large-family', { age: '10 days' });
  await seed('newer-call');
  await admin.query(`INSERT INTO activation_outbox
    (outbox_id,tenant_id,workspace_id,activation_id,event_type,payload)
    SELECT 'extra-' || n,'ta','wa','large-family','activation.accepted','{}'
    FROM generate_series(1,1001) n`);
  const reported = (await batch()).counts;
  assert.equal(reported.activation_outbox, 1003);
  const totals = Object.fromEntries(Object.keys(reported).map(table => [table, 0]));
  for (let round = 0; round < 4; round++) {
    const { counts } = await batch({ RECORD_RETENTION_MODE: 'delete' });
    for (const [table, count] of Object.entries(counts)) {
      assert.ok(count <= 500);
      totals[table] += count;
    }
  }
  assert.deepEqual(totals, reported);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 0);
}));

postgresTest('retention serializes workers, bounds each table to 500, and repeats to exhaustion', async () => retentionFixture(async ({ admin, pool, seed, batch }) => {
  await seed('template');
  await admin.query(`INSERT INTO fn_activations (activation_id,tenant_id,workspace_id,status,payload,finished_at)
    SELECT 'bulk-' || i, 'ta', 'wa', 'completed', '{}', transaction_timestamp() - interval '8 days' FROM generate_series(1,700) i`);
  const report = await batch();
  assert.deepEqual(report.counts, { fn_activations: 701, activation_dedup: 1,
    activation_outbox: 1, function_background_calls: 0 });
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 701);
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('falcone-record-retention',0))");
    assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).busy, true);
  } finally { await holder.query('ROLLBACK'); holder.release(); }
  const results = await Promise.all([batch({ RECORD_RETENTION_MODE: 'delete' }), batch({ RECORD_RETENTION_MODE: 'delete' })]);
  let removed = results.reduce((sum, result) => sum + result.counts.fn_activations, 0);
  for (const result of results) for (const count of Object.values(result.counts)) assert.ok(count <= 500);
  for (;;) {
    const result = await batch({ RECORD_RETENTION_MODE: 'delete' });
    if (!result.counts.fn_activations) break;
    removed += result.counts.fn_activations;
  }
  assert.equal(removed, report.counts.fn_activations);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 0);
}));

postgresTest('retention scheduler sweeps two tenants through an ordinary role and report preserves all rows', async () => retentionFixture(async ({ admin, pool, seed }) => {
  await seed('tenant-a');
  await seed('workspace-a2', { workspace: 'wa2' });
  await seed('tenant-b', { tenant: 'tb', workspace: 'wb' });
  await seed('running', { age: null, status: 'running' });
  const scopedPool = {
    connect: () => pool.connect(),
    async query(sql, values) {
      const client = await pool.connect();
      try { return await client.query(sql, values); }
      finally { client.release(); }
    },
  };
  const logs = [];
  const worker = mode => createRecordRetentionWorker({ pool: scopedPool,
    env: { RECORD_RETENTION_DAYS: '7', RECORD_RETENTION_MODE: mode },
    batches: [retainFunctionCallsBatch], log: line => logs.push(JSON.parse(line)),
  });
  const report = worker('report');
  for (let i = 0; i < 4; i++) await report.tick();
  await report.stop();
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 4);
  assert.deepEqual(logs.map(log => log.counts.fn_activations), [1, 1, 1]);
  logs.length = 0;
  const deletion = worker('delete');
  for (let i = 0; i < 7; i++) await deletion.tick();
  await deletion.stop();
  assert.deepEqual(logs.map(log => log.counts.fn_activations), [1, 1, 1, 0, 0, 0]);
  assert.deepEqual((await admin.query('SELECT activation_id FROM fn_activations')).rows, [{ activation_id: 'running' }]);
}));

postgresTest('retention preserves committed counts and reaches later tenants despite a persistent database failure', async () => retentionFixture(async ({ admin, pool, seed }) => {
  await seed('failure-tenant-a');
  await seed('failure-tenant-b', { tenant: 'tb', workspace: 'wb' });
  const scopedPool = {
    connect: () => pool.connect(),
    async query(sql, values) {
      const client = await pool.connect();
      try { return await client.query(sql, values); }
      finally { client.release(); }
    },
  };
  const logs = [];
  const worker = createRecordRetentionWorker({ pool: scopedPool,
    env: { RECORD_RETENTION_DAYS: '7', RECORD_RETENTION_MODE: 'delete' },
    log: line => logs.push(JSON.parse(line)),
    batches: [retainFunctionCallsBatch, async ({ workspaceId }) => {
      if (workspaceId === 'wa') {
        const client = await pool.connect();
        try { await client.query('SELECT retention_missing_build_column FROM workspaces'); }
        finally { client.release(); }
      }
      return { counts: { function_builds: 0 }, busy: false };
    }],
  });
  for (let i = 0; i < 10; i++) await worker.tick();
  await worker.stop();
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 0);
  assert.ok(logs.filter(log => log.errors).length >= 2, 'failure recurs on subsequent sweeps');
  assert.equal(logs[0].counts.fn_activations, 1, 'committed call removal remains in the failed round log');
  assert.deepEqual(logs[0].errors, ['42703']);
  assert.ok(logs.some(log => !log.errors && log.counts.fn_activations === 1), 'later tenant is processed');
  assert.ok(!JSON.stringify(logs).includes('retention_missing_build_column'));
}));

postgresTest('retention rolls back child removals on failure and succeeds on the next round', async () => retentionFixture(async ({ admin, seed, batch }) => {
  await seed('retry', { background: 'closed' });
  await admin.query(`CREATE FUNCTION refuse_retention() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected interruption'; END $$`);
  await admin.query('CREATE TRIGGER refuse_retention BEFORE DELETE ON fn_activations FOR EACH ROW EXECUTE FUNCTION refuse_retention()');
  await assert.rejects(batch({ RECORD_RETENTION_MODE: 'delete' }), /injected interruption/);
  for (const table of [...tables, 'function_background_calls']) {
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 1);
  }
  await admin.query('DROP TRIGGER refuse_retention ON fn_activations');
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.fn_activations, 1);
}));

postgresTest('retention survives a terminated connection between child and parent deletions', async () => retentionFixture(async ({ admin, pool, seed, batch }) => {
  await seed('terminated', { background: 'closed' });
  const interruptedPool = { async connect() {
    const client = await pool.connect();
    const ignoreTermination = () => {};
    client.on('error', ignoreTermination);
    const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    return {
      async query(sql, params) {
        const result = await client.query(sql, params);
        if (sql.startsWith('DELETE FROM activation_dedup')) {
          await admin.query('SELECT pg_terminate_backend($1)', [pid]);
        }
        return result;
      },
      release() { client.removeListener('error', ignoreTermination); client.release(true); },
    };
  } };
  await assert.rejects(batch({ RECORD_RETENTION_MODE: 'delete' }, { pool: interruptedPool }), /terminat|Connection|closed/i);
  for (const table of [...tables, 'function_background_calls']) {
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 1);
  }
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.fn_activations, 1);
}));

postgresTest('retention uses its scoped end-time index with 100000 calls', async () => retentionFixture(async ({ admin, pool, batch }) => {
  await admin.query(`INSERT INTO fn_activations (activation_id,tenant_id,workspace_id,status,payload,finished_at)
    SELECT 'bulk-' || i, 'ta', 'wa', 'completed', '{}', transaction_timestamp() - interval '8 days' FROM generate_series(1,100000) i`);
  await admin.query('ANALYZE fn_activations');
  let scan;
  const observedPool = { async connect() {
    const client = await pool.connect();
    return {
      async query(sql, params) {
        if (sql.startsWith('SELECT a.activation_id')) scan = [sql, params];
        // Exercise the delete scan but roll back so this load fixture remains intact.
        return client.query(sql === 'COMMIT' ? 'ROLLBACK' : sql, params);
      },
      release() { client.release(); },
    };
  } };
  assert.equal((await batch()).counts.fn_activations, 100000, 'report counts the complete backlog');
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' }, { pool: observedPool })).counts.fn_activations, 500);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id','ta',true),set_config('app.workspace_id','wa',true)");
    const plan = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${scan[0]}`, scan[1]);
    assert.match(JSON.stringify(plan.rows), /fn_activations_retention_finished_idx/);
    await client.query('ROLLBACK');
  } finally { client.release(); }
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 100000, 'report keeps all calls');
}));

postgresTest('retention preserves recent idempotency keys while removing unrelated ended calls', async () => retentionFixture(async ({ admin, pool, seed, batch }) => {
  await seed('old-call-with-recent-key', { freshKey: true });
  await seed('eligible-call');
  const store = createActivationAcceptanceStore(pool);
  const replay = () => store.accept({ activation_id: 'second-call', tenant_id: 'ta', workspace_id: 'wa',
    idempotency_key: 'old-call-with-recent-key', payload: {} });
  await assert.rejects(replay(), { code: 'duplicate_activation' });
  assert.equal((await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.fn_activations, 1);
  await assert.rejects(replay(), { code: 'duplicate_activation' });
  assert.deepEqual((await admin.query('SELECT activation_id FROM fn_activations')).rows,
    [{ activation_id: 'old-call-with-recent-key' }]);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM activation_outbox')).rows[0].n, 1,
    'a replay must roll back both the second call and its outbox');
}));

postgresTest('retention allows call acceptance and lists during deletion from a 100000 call backlog', async t => retentionFixture(async ({ admin, pool, batch }) => {
  await ensureSchema(admin);
  await admin.query(`INSERT INTO fn_activations
    (activation_id,tenant_id,workspace_id,resource_id,status,payload,started_at,finished_at)
    SELECT 'load-' || i,'ta','wa','load-function','completed','{}',
      NOW()-interval '9 days',NOW()-interval '8 days' FROM generate_series(1,100000) i`);
  await admin.query('ANALYZE fn_activations');
  const requestPool = { async connect() {
    const client = await pool.connect();
    await client.query("SET statement_timeout='2s'");
    return client;
  } };
  const store = createActivationAcceptanceStore(requestPool);
  const action = { tenant_id: 'ta', workspace_id: 'wa', resource_id: 'load-function' };
  const samples = async phase => {
    const accept = [], list = [];
    for (let n = 0; n < 30; n++) {
      const id = `${phase}-${n}`;
      let start = performance.now();
      await store.accept({ activation_id: id, tenant_id: 'ta', workspace_id: 'wa',
        idempotency_key: id, payload: {}, row: { resource_id: action.resource_id, started_at: new Date() } });
      accept.push(performance.now() - start);
      start = performance.now();
      const rows = await listFnActivations(requestPool, action.resource_id, { size: 20 }, action);
      list.push(performance.now() - start);
      assert.ok(rows.some(row => row.activation_id === id), 'the accepted call remains visible during maintenance');
    }
    const summarize = values => {
      const sorted = values.toSorted((a, b) => a - b);
      return { samples: values.length, p50Ms: +sorted[14].toFixed(3), p95Ms: +sorted[28].toFixed(3), maxMs: +sorted.at(-1).toFixed(3) };
    };
    return { acceptance: summarize(accept), list: summarize(list) };
  };
  const baseline = await samples('baseline');
  let scanned;
  const selected = new Promise(resolve => { scanned = resolve; });
  let resume;
  const requestsFinished = new Promise(resolve => { resume = resolve; });
  const concurrentPool = { async connect() {
    const client = await pool.connect();
    return {
      async query(sql, params) {
        const result = await client.query(sql, params);
        if (sql.startsWith('SELECT a.activation_id')) {
          // Keep the worker's real candidate row locks while requests use the other connection.
          // If maintenance blocks an acceptance or list, its statement timeout fails this test.
          scanned();
          await requestsFinished;
        }
        return result;
      },
      release() { client.release(); },
    };
  } };
  // Both paths use the production scoped stores through the same ordinary database role.
  const maintenance = batch({ RECORD_RETENTION_MODE: 'delete' }, { pool: concurrentPool });
  const concurrentRequests = (async () => {
    await Promise.race([selected, maintenance.then(() => assert.fail('Maintenance must select an eligible batch'))]);
    try { return await samples('concurrent'); }
    finally { resume(); }
  })();
  const [removed, concurrent] = await Promise.all([maintenance, concurrentRequests]);
  assert.equal(removed.counts.fn_activations, 500);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM fn_activations WHERE status='accepted'")).rows[0].n, 60);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM fn_activations WHERE tenant_id='ta' AND workspace_id='wa'")).rows[0].n, 99560);
  const deleting = (async () => {
    let removed = 0;
    for (let round = 0; round < 6; round++) removed += (await batch({ RECORD_RETENTION_MODE: 'delete' })).counts.fn_activations;
    return removed;
  })();
  const [removedDuringRequests, concurrentDeletes] = await Promise.all([deleting, samples('deleting')]);
  assert.equal(removedDuringRequests, 3000);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM fn_activations WHERE status='accepted'")).rows[0].n, 90);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM fn_activations')).rows[0].n, 96590);
  t.diagnostic(JSON.stringify({ records: 100000, databaseRole: 'NOSUPERUSER NOBYPASSRLS', baseline,
    concurrentLocks: concurrent, concurrentDeletes }));
}));

postgresTest('retention keeps a call exactly at the end-time cutoff', async () => retentionFixture(async ({ pool, seed, batch }) => {
  for (const id of ['at-cutoff', 'before-cutoff', 'after-cutoff']) await seed(id);
  const clockedPool = { async connect() {
    const client = await pool.connect();
    return {
      async query(sql, params) {
        const result = await client.query(sql, params);
        if (sql === 'BEGIN') {
          await client.query("SELECT set_config('app.tenant_id','ta',true),set_config('app.workspace_id','wa',true)");
          await client.query(`UPDATE fn_activations SET finished_at=transaction_timestamp() - interval '7 days'
            + CASE activation_id WHEN 'before-cutoff' THEN interval '-1 microsecond'
                WHEN 'after-cutoff' THEN interval '1 microsecond' ELSE interval '0' END`);
        }
        return result;
      },
      release() { client.release(); },
    };
  } };
  assert.equal((await batch({}, { pool: clockedPool })).counts.fn_activations, 1);
}));

postgresTest('retention daily audit snapshots reports, sums committed removals and finalizes once after retry', async () => retentionFixture(async ({ admin, pool, seed, batch }) => {
  await admin.query(`CREATE TABLE plan_audit_events (
    id text PRIMARY KEY, action_type text, actor_id text, tenant_id text, plan_id text,
    previous_state jsonb, new_state jsonb, outcome text, correlation_id text,
    created_at timestamptz, prev_hash text, row_hash text)`);
  const client = await pool.connect();
  let role;
  try { role = (await client.query('SELECT current_user AS role')).rows[0].role; }
  finally { client.release(); }
  await admin.query(`GRANT SELECT, INSERT ON plan_audit_events TO ${role}`);
  await seed('audit-call');
  await seed('audit-other', { tenant: 'tb', workspace: 'wb' });
  await admin.query(`CREATE FUNCTION refuse_retention_accounting() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected accounting failure'; END $$`);
  await admin.query('CREATE TRIGGER refuse_retention_accounting BEFORE INSERT ON record_retention_counts FOR EACH ROW EXECUTE FUNCTION refuse_retention_accounting()');
  await assert.rejects(batch({ RECORD_RETENTION_MODE: 'delete' }), /injected accounting failure/);
  for (const table of tables) {
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 2,
      'accounting failure rolls back parent and child removals');
  }
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM record_retention_days')).rows[0].n, 0);
  await admin.query('DROP TRIGGER refuse_retention_accounting ON record_retention_counts');
  await batch();
  await batch();
  await batch({}, { tenantId: 'tb', workspaceId: 'wb' });
  await batch({ RECORD_RETENTION_MODE: 'delete' });
  await batch({ RECORD_RETENTION_MODE: 'delete' });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM record_retention_counts WHERE mode='delete' AND count=0")).rows[0].n, 0);
  const totals = (await admin.query(`SELECT mode, sum(count)::int AS count FROM record_retention_counts
    WHERE table_name='fn_activations' GROUP BY mode ORDER BY mode`)).rows;
  assert.deepEqual(totals, [{ mode: 'delete', count: 1 }, { mode: 'report', count: 2 }]);
  await auditRecordRetentionDay({ pool });
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM plan_audit_events')).rows[0].n, 0,
    'the current UTC day is still accumulating');
  await admin.query(`INSERT INTO record_retention_days(day) VALUES ((clock_timestamp() AT TIME ZONE 'UTC')::date - 1)`);
  await admin.query(`UPDATE record_retention_counts SET day=(clock_timestamp() AT TIME ZONE 'UTC')::date - 1`);
  await admin.query(`CREATE FUNCTION refuse_daily_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected audit failure'; END $$`);
  await admin.query('CREATE TRIGGER refuse_daily_audit BEFORE INSERT ON plan_audit_events FOR EACH ROW EXECUTE FUNCTION refuse_daily_audit()');
  await assert.rejects(auditRecordRetentionDay({ pool }), /injected audit failure/);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM record_retention_days WHERE audited_at IS NOT NULL')).rows[0].n, 0);
  await admin.query('DROP TRIGGER refuse_daily_audit ON plan_audit_events');
  await Promise.all([auditRecordRetentionDay({ pool }), auditRecordRetentionDay({ pool })]);
  await auditRecordRetentionDay({ pool });
  const events = (await admin.query('SELECT * FROM plan_audit_events')).rows;
  assert.equal(events.length, 1);
  assert.equal(events[0].action_type, 'platform.record-retention.daily');
  assert.deepEqual(events[0].new_state.notCovered, ['flow_runs', 'flow_run_calls']);
  assert.equal(events[0].new_state.reported.fn_activations, 2);
  assert.equal(events[0].new_state.removed.fn_activations, 1);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM record_retention_counts')).rows[0].n, 0,
    'audited detail rows are deleted atomically with the audit append');
  assert.ok(events[0].row_hash);
  assert.equal(events[0].tenant_id, null);
  assert.equal(JSON.stringify(events[0].new_state).includes('audit-call'), false);
}));
