// #2400: a signed-in workspace or tenant administrator deletes a PostgreSQL table, under the same
// scope rule as creating one. The last test runs only with a real PostgreSQL in DATABASE_URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { deriveIdentityFromClaims } from '../../apps/control-plane-executor/src/runtime/jwt-verify.mjs';
import { createConnectionRegistry } from '../../apps/control-plane-executor/src/runtime/connection-registry.mjs';
import {
  createDatabaseOwnerResolver, createWorkspaceDsnResolver, createWorkspaceTenantResolver,
} from '../../apps/control-plane-executor/src/runtime/workspace-dsn-resolver.mjs';
import { ensureSchema } from '../../apps/control-plane/tenant-store.mjs';
import { auditActionCategoryForType, recordAuditEvent } from '../../apps/control-plane/audit-store.mjs';
import { ensureDataApiRoles } from '../env/executor/data-api-roles.mjs';

const OWNERS = {
  wsdb_a: { tenantId: 'tenant-a', workspaceId: 'ws-a' },
  wsdb_other: { tenantId: 'tenant-b', workspaceId: 'ws-b' },
};
const claims = (tenant, role, workspace) => ({
  sub: `user-${role}`, tenant_id: tenant, realm_access: { roles: [role] }, ...(workspace ? { workspace_id: workspace } : {}),
});
const CLAIMS = {
  'workspace.admin.a': claims('tenant-a', 'workspace_admin', 'ws-a'),
  'tenant.admin.a': claims('tenant-a', 'tenant_admin'),
  'tenant.owner.a': claims('tenant-a', 'tenant_owner'),
  'sibling.admin.a': claims('tenant-a', 'workspace_admin', 'ws-a2'),
  'developer.a.x': claims('tenant-a', 'workspace_developer', 'ws-a'),
  'viewer.a.x': claims('tenant-a', 'workspace_viewer', 'ws-a'),
  'tenant.viewer.a': claims('tenant-a', 'tenant_viewer'),
};
const jwtVerifier = { verify: async (token, pathWorkspaceId) => deriveIdentityFromClaims(CLAIMS[token], pathWorkspaceId) };

async function serve(t, options) {
  const server = createControlPlaneServer({ jwtVerifier, logger: { error() {} }, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (database, { token, headers = {}, table = 'orders', schema = 'public', query = '' } = {}) => {
    const response = await fetch(`${base}/v1/postgres/databases/${database}/schemas/${schema}/tables/${table}${query}`, {
      method: 'DELETE', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    return { status: response.status, body: await response.json() };
  };
}

function recording(failure) {
  const dropped = [], audited = [];
  const registry = { async withAdminClient(workspaceId, fn) {
    const statements = [];
    dropped.push({ workspaceId, statements });
    return fn({ async query(sql) {
      statements.push(sql);
      if (failure && sql.startsWith('DROP')) throw Object.assign(new Error('driver detail'), { code: failure });
      return { rows: [] };
    } });
  } };
  const resolveDatabaseOwner = async (name) => OWNERS[name];
  const recordAudit = async (event) => { audited.push(event); };
  return { dropped, audited, options: { registry, resolveDatabaseOwner, recordAudit } };
}

test('administrators drop the table in the owning workspace, without CASCADE, and leave an audit event', async (t) => {
  const r = recording();
  const remove = await serve(t, r.options);
  for (const token of ['workspace.admin.a', 'tenant.admin.a', 'tenant.owner.a']) {
    const response = await remove('wsdb_a', { token, headers: { 'x-workspace-id': 'ws-b', 'x-correlation-id': 'corr-2400' } });
    assert.equal(response.status, 200, `${token}: ${JSON.stringify(response.body)}`);
  }
  for (const entry of r.dropped) {
    assert.equal(entry.workspaceId, 'ws-a');
    assert.deepEqual(entry.statements, ['BEGIN', 'DROP TABLE "public"."orders" RESTRICT', 'COMMIT']);
  }
  assert.equal(r.audited.length, 3);
  assert.deepEqual(r.audited[0], {
    actionType: 'workspace.postgres.table.delete', actorId: 'user-workspace_admin', tenantId: 'tenant-a',
    workspaceId: 'ws-a', correlationId: 'corr-2400',
    newState: { databaseName: 'wsdb_a', schemaName: 'public', tableName: 'orders' },
  });
  assert.equal(auditActionCategoryForType(r.audited[0].actionType), 'resource_deletion');
});

test('another organization\'s database and an unknown database get the same 404', async (t) => {
  const r = recording();
  const remove = await serve(t, r.options);
  const foreign = await remove('wsdb_other', { token: 'tenant.owner.a' });
  const unknown = await remove('wsdb_missing', { token: 'tenant.owner.a' });
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign, unknown);
  assert.deepEqual([r.dropped, r.audited], [[], []]);
});

test('developers, viewers and another workspace\'s administrator get 403', async (t) => {
  const r = recording();
  const remove = await serve(t, r.options);
  for (const token of ['developer.a.x', 'viewer.a.x', 'tenant.viewer.a', 'sibling.admin.a']) {
    const response = await remove('wsdb_a', { token });
    assert.deepEqual([response.status, response.body.code], [403, 'FORBIDDEN'], token);
  }
  assert.deepEqual([r.dropped, r.audited], [[], []]);
});

test('an API key is refused, with or without ddl:write', async (t) => {
  for (const scopes of [['data:read'], ['data:read', 'ddl:write']]) {
    const r = recording();
    const apiKeyStore = { verifyKey: async () => ({ tenantId: 'tenant-a', workspaceId: 'ws-a', keyType: 'service',
      dbRole: 'falcone_service', scopes }) };
    const remove = await serve(t, { ...r.options, apiKeyStore });
    assert.equal((await remove('wsdb_a', { headers: { apikey: 'flc_test_only' } })).status, 403);
    assert.deepEqual([r.dropped, r.audited], [[], []]);
  }
});

test('system schemas and unsafe identifiers are refused before any statement', async (t) => {
  const r = recording();
  const remove = await serve(t, r.options);
  for (const schema of ['pg_catalog', 'information_schema', 'pg_toast']) {
    const response = await remove('wsdb_a', { token: 'tenant.owner.a', schema });
    assert.deepEqual([response.status, response.body.code], [403, 'SYSTEM_SCHEMA_PROTECTED'], schema);
  }
  const unsafe = await remove('wsdb_a', { token: 'tenant.owner.a', table: 'orders%22%20CASCADE' });
  assert.deepEqual([unsafe.status, unsafe.body.code], [400, 'INVALID_IDENTIFIER']);
  assert.deepEqual([r.dropped, r.audited], [[], []]);
});

test('missing tables and dependent objects have their own answers and leave no audit event', async (t) => {
  for (const [pgCode, status, code] of [
    ['42P01', 404, 'TABLE_NOT_FOUND'], ['3F000', 404, 'TABLE_NOT_FOUND'], ['42809', 404, 'TABLE_NOT_FOUND'],
    ['2BP01', 409, 'DEPENDENT_OBJECTS'],
  ]) {
    const r = recording(pgCode);
    const remove = await serve(t, r.options);
    const response = await remove('wsdb_a', { token: 'tenant.owner.a' });
    assert.deepEqual([response.status, response.body.code], [status, code], pgCode);
    assert.doesNotMatch(response.body.message, /driver detail/);
    assert.deepEqual(r.audited, []);
  }
});

test('a preview drops and audits nothing, and a failing audit write does not undo the answer', async (t) => {
  const r = recording();
  const remove = await serve(t, r.options);
  const preview = await remove('wsdb_a', { token: 'tenant.owner.a', query: '?mode=preview' });
  assert.equal(preview.body.executed, false);
  assert.deepEqual([r.dropped, r.audited], [[], []]);

  const logged = [];
  const failing = await serve(t, { ...r.options, recordAudit: async () => { throw new Error('audit down'); },
    logger: { error: (...args) => logged.push(args) } });
  assert.equal((await failing('wsdb_a', { token: 'tenant.owner.a' })).status, 200);
  assert.equal(logged.length, 1);
});

test('real PostgreSQL: drop a table, keep one that a view depends on, and store the audit event', { skip: !process.env.DATABASE_URL }, async (t) => {
  const database = `wsdb_t2400_${process.pid}_${Date.now()}`;
  const root = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await root.query(`CREATE DATABASE ${database}`);
  const url = new URL(process.env.DATABASE_URL); url.pathname = `/${database}`;
  const pool = new pg.Pool({ connectionString: url.href, max: 4 });
  pool.on('error', () => {});
  const registry = createConnectionRegistry({ resolveConnection: createWorkspaceDsnResolver({ pool, baseDsn: process.env.DATABASE_URL }) });
  t.after(async () => {
    await registry.end(); await pool.end();
    await root.query(`DROP DATABASE ${database} WITH (FORCE)`); await root.end();
  });
  await ensureDataApiRoles(pool);
  await ensureSchema(pool);
  await pool.query('DROP TABLE IF EXISTS workspace_databases CASCADE');
  await pool.query('CREATE TABLE workspace_databases (workspace_id text UNIQUE, tenant_id text, database_name text UNIQUE)');
  await pool.query('INSERT INTO workspace_databases VALUES ($1,$2,$3)', ['ws-a', 'tenant-a', database]);
  await pool.query('CREATE TABLE orders (id int PRIMARY KEY)');
  await pool.query('CREATE TABLE accounts (id int PRIMARY KEY)');
  await pool.query('CREATE VIEW account_ids AS SELECT id FROM accounts');

  const remove = await serve(t, { registry, resolveDatabaseOwner: createDatabaseOwnerResolver({ pool }),
    resolveWorkspaceTenant: createWorkspaceTenantResolver({ pool }), recordAudit: (event) => recordAuditEvent(pool, event) });
  const token = 'workspace.admin.a';
  const exists = async (name) => (await pool.query('SELECT to_regclass($1) AS found', [`public.${name}`])).rows[0].found !== null;

  assert.equal((await remove(database, { token })).status, 200);
  assert.equal(await exists('orders'), false);
  const missing = await remove(database, { token });
  assert.deepEqual([missing.status, missing.body.code], [404, 'TABLE_NOT_FOUND']);
  const noSchema = await remove(database, { token, schema: 'nowhere' });
  assert.deepEqual([noSchema.status, noSchema.body.code], [404, 'TABLE_NOT_FOUND']);
  const view = await remove(database, { token, table: 'account_ids' });
  assert.deepEqual([view.status, view.body.code], [404, 'TABLE_NOT_FOUND']);
  const used = await remove(database, { token, table: 'accounts' });
  assert.deepEqual([used.status, used.body.code], [409, 'DEPENDENT_OBJECTS']);
  assert.equal(await exists('accounts'), true);
  assert.equal(await exists('account_ids'), true);

  const { rows } = await pool.query('SELECT action_type, tenant_id, new_state FROM plan_audit_events');
  assert.deepEqual(rows, [{ action_type: 'workspace.postgres.table.delete', tenant_id: 'tenant-a',
    new_state: { databaseName: database, schemaName: 'public', tableName: 'orders', workspaceId: 'ws-a' } }]);
});
