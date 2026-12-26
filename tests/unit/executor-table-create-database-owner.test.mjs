// #2326: a signed-in workspace or tenant administrator creates a PostgreSQL table. The workspace
// comes from the named database's owner record; the last test proves the table is usable by a
// native flow's db.query step (runs only with a real PostgreSQL in DATABASE_URL).
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { deriveIdentityFromClaims } from '../../apps/control-plane-executor/src/runtime/jwt-verify.mjs';
import { createConnectionRegistry } from '../../apps/control-plane-executor/src/runtime/connection-registry.mjs';
import {
  createDatabaseOwnerResolver, createWorkspaceDsnResolver, createWorkspaceTenantResolver,
} from '../../apps/control-plane-executor/src/runtime/workspace-dsn-resolver.mjs';
import { createNativeRunStore } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { createExecutionCredentialStore, newExecutionCredential } from '../../packages/internal-contracts/src/flow-execution-credentials.mjs';
import { createNativeStore, executeNativeTask } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';
import { wireActivityDeps } from '../../apps/workflow-worker/src/worker-deps.mjs';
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
const TABLE = { tableName: 'orders', columns: [
  { columnName: 'id', dataType: 'uuid', nullable: false, defaultExpression: 'gen_random_uuid()', constraints: { primaryKey: true } },
  { columnName: 'label', dataType: 'text', nullable: true },
] };

async function serve(t, options) {
  const server = createControlPlaneServer({ jwtVerifier, logger: { error() {} }, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (database, { token, headers = {}, body = TABLE, schema = 'public' } = {}) => {
    const response = await fetch(`${base}/v1/postgres/databases/${database}/schemas/${schema}/tables`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    return { status: response.status, body: await response.json() };
  };
}

function recording() {
  const created = [], looked = [];
  const registry = { async withAdminClient(workspaceId, fn) {
    const statements = [];
    created.push({ workspaceId, statements });
    return fn({ async query(sql) { statements.push(sql); return { rows: [] }; } });
  } };
  const resolveDatabaseOwner = async (name) => { looked.push(name); return OWNERS[name]; };
  return { created, looked, options: { registry, resolveDatabaseOwner } };
}

test('workspace and tenant administrators create in the workspace that owns the database, whatever the client sends', async (t) => {
  const r = recording();
  const create = await serve(t, r.options);
  for (const token of ['workspace.admin.a', 'tenant.admin.a', 'tenant.owner.a']) {
    const response = await create('wsdb_a', { token, headers: { 'x-workspace-id': 'ws-b', 'x-tenant-id': 'tenant-b' },
      body: { ...TABLE, databaseName: 'wsdb_other', schemaName: 'elsewhere' } });
    assert.equal(response.status, 201, `${token}: ${JSON.stringify(response.body)}`);
  }
  assert.deepEqual(r.created.map((entry) => entry.workspaceId), ['ws-a', 'ws-a', 'ws-a']);
  const sql = r.created[0].statements.join('\n');
  assert.match(sql, /CREATE TABLE "public"\."orders"/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.doesNotMatch(sql, /elsewhere/);
});

test('another tenant\'s database and an unknown database get the same refusal', async (t) => {
  const r = recording();
  const create = await serve(t, r.options);
  const foreign = await create('wsdb_other', { token: 'tenant.owner.a' });
  const unknown = await create('wsdb_missing', { token: 'tenant.owner.a' });
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign, unknown);
  assert.deepEqual(r.created, []);
});

test('developers, viewers and another workspace\'s administrator get 403', async (t) => {
  const r = recording();
  const create = await serve(t, r.options);
  for (const token of ['developer.a.x', 'viewer.a.x', 'tenant.viewer.a', 'sibling.admin.a']) {
    const response = await create('wsdb_a', { token });
    assert.equal(response.status, 403, token);
    assert.equal(response.body.code, 'FORBIDDEN', token);
  }
  assert.deepEqual(r.created, []);
});

test('an API key with ddl:write is refused before the database is looked up', async (t) => {
  const r = recording();
  const apiKeyStore = { verifyKey: async () => ({ tenantId: 'tenant-a', workspaceId: 'ws-a', keyType: 'service',
    dbRole: 'falcone_service', scopes: ['data:read', 'data:write', 'ddl:write'] }) };
  const create = await serve(t, { ...r.options, apiKeyStore });
  const response = await create('wsdb_a', { headers: { apikey: 'flc_test_only' } });
  assert.equal(response.status, 403);
  assert.equal(response.body.message, 'API keys cannot perform structural writes');
  assert.deepEqual([r.looked, r.created], [[], []]);
});

test('a failing owner lookup fails closed', async (t) => {
  const r = recording();
  const create = await serve(t, { ...r.options, resolveDatabaseOwner: async () => { throw new Error('registry down'); } });
  assert.equal((await create('wsdb_a', { token: 'tenant.owner.a' })).status, 500);
  assert.deepEqual(r.created, []);
});

test('real PostgreSQL: create a table, then insert and list a row with a native flow db.query step', { skip: !process.env.DATABASE_URL }, async (t) => {
  const database = `wsdb_t2326_${process.pid}_${Date.now()}`;
  const root = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await root.query(`CREATE DATABASE ${database}`);
  const url = new URL(process.env.DATABASE_URL); url.pathname = `/${database}`;
  const pool = new pg.Pool({ connectionString: url.href, max: 4 });
  pool.on('error', () => {});
  const registry = createConnectionRegistry({ resolveConnection: createWorkspaceDsnResolver({ pool, baseDsn: process.env.DATABASE_URL }) });
  const wired = await wireActivityDeps({ registry });
  t.after(async () => {
    await wired.close(); await pool.end();
    await root.query(`DROP DATABASE ${database} WITH (FORCE)`); await root.end();
  });
  await ensureDataApiRoles(pool);
  await pool.query('CREATE TABLE workspace_databases (workspace_id text UNIQUE, tenant_id text, database_name text UNIQUE)');
  await pool.query('INSERT INTO workspace_databases VALUES ($1,$2,$3)', ['ws-a', 'tenant-a', database]);

  const create = await serve(t, { registry, resolveDatabaseOwner: createDatabaseOwnerResolver({ pool }),
    resolveWorkspaceTenant: createWorkspaceTenantResolver({ pool }) });
  const columns = [...TABLE.columns, ...['integer', 'numeric', 'boolean', 'timestamptz', 'uuid', 'jsonb']
    .map((dataType) => ({ columnName: `c_${dataType}`, dataType, nullable: true }))];
  const created = await create(database, { token: 'workspace.admin.a', body: { tableName: 'orders', columns } });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const duplicate = await create(database, { token: 'workspace.admin.a' });
  assert.deepEqual([duplicate.status, duplicate.body.code], [409, 'DUPLICATE_TABLE']);
  const invalid = await create(database, { token: 'workspace.admin.a', body: { ...TABLE, tableName: 'Bad Name' } });
  assert.deepEqual([invalid.status, invalid.body.code], [400, 'DDL_INVALID']);
  assert.match(invalid.body.message, /tableName/);

  const scope = { tenantId: 'tenant-a', workspaceId: 'ws-a' };
  const runId = 'run-2326', token = mintExecutionToken(scope.tenantId, scope.workspaceId);
  await createNativeRunStore(pool).ensureSchema();
  await createExecutionCredentialStore({ pool }).ensureSchema();
  await createNativeRunStore(pool).set('exec-2326', { ...scope, flowId: 'flow', version: 1, runId });
  await createExecutionCredentialStore({ pool }).insert(newExecutionCredential({ ...scope, workflowId: 'exec-2326', runId, token }).row);

  async function step(input) {
    let report;
    await executeNativeTask({ scope, deps: wired.deps, store: createNativeStore(pool), config: { excludeFunctions: [] },
      assertion: () => 'unused',
      engine: async (_scope, operation, body) => { if (operation === 'complete' || operation === 'fail') report = { operation, ...body }; return { accepted: true }; },
      task: { ...scope, type: 'db.query', runId, rootRunId: runId, operationId: 'op', attemptId: 'attempt', fencingToken: '1',
        expectedRevision: '0', leaseUntil: new Date(Date.now() + 30000).toISOString(), ambiguous: false,
        input: { engine: 'postgres', databaseName: database, schemaName: 'public', tableName: 'orders', ...input } } });
    assert.equal(report?.operation, 'complete', JSON.stringify(report));
    return report.output.result;
  }
  await step({ operation: 'insert', values: { label: 'first order' } });
  const listed = await step({ operation: 'list' });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].label, 'first order');
  assert.equal(listed.items[0].tenant_id, 'tenant-a');
  assert.match(listed.items[0].id, /^[0-9a-f-]{36}$/);
});
