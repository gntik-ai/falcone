import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import Ajv from 'ajv';
import { routes } from '../../apps/control-plane/routes.mjs';
import { loadRoutes, matchRoute } from '../../apps/control-plane/route-table.mjs';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';

const inventory = JSON.parse(readFileSync(new URL('../../apps/web-console-next/tests/fixtures/overview-inventory.json', import.meta.url)));

const contract = JSON.parse(readFileSync(new URL('../../apps/control-plane-executor/openapi/families/tenants.openapi.json', import.meta.url)));
const validate = new Ajv({ strict: false, formats: { 'date-time': (value) => !Number.isNaN(Date.parse(value)) } }).compile({
  ...contract.components.schemas.TenantInventoryResponse, components: contract.components
});
function validateInventory(body) {
  assert.ok(validate(body), JSON.stringify(validate.errors));
  assert.equal(body.lastConsistentAt, body.generatedAt);
  return { ...body, generatedAt: inventory.generatedAt, lastConsistentAt: inventory.lastConsistentAt };
}
assert.ok(validate(inventory), JSON.stringify(validate.errors));

test('registered tenant inventory handler returns real counts matching the page fixture', { skip: !process.env.DATABASE_URL }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // Temporary tables exercise the production query without changing the shared database.
    await db.query('CREATE TEMP TABLE tenants (id text, tenant_id text, slug text, display_name text, status text, iam_realm text, created_at timestamptz, created_by text)');
    await db.query("CREATE TEMP TABLE workspaces (id text, tenant_id text, slug text, environment text NOT NULL DEFAULT 'dev', status text)");
    for (const table of ['external_applications', 'service_accounts', 'workspace_databases', 'workspace_mongo_databases', 'workspace_buckets', 'workspace_topics', 'workspace_functions', 'fn_actions']) {
      const stateColumn = {
        workspace_databases: ", status text NOT NULL DEFAULT 'active'",
        workspace_functions: ", status text NOT NULL DEFAULT 'registered'",
        fn_actions: ", lifecycle_status text NOT NULL DEFAULT 'active'"
      }[table] ?? '';
      await db.query(`CREATE TEMP TABLE ${table} (workspace_id text, tenant_id text${stateColumn})`);
    }
    await db.query('INSERT INTO tenants (id) VALUES ($1)', [inventory.tenantId]);
    await db.query("INSERT INTO workspaces VALUES ('synthetic-workspace', $1, 'production', 'dev', 'active'), ('foreign-workspace', 'foreign', 'foreign', 'dev', 'active')", [inventory.tenantId]);
    for (const [table, count] of [['external_applications', 2], ['service_accounts', 4], ['workspace_databases', 1], ['workspace_mongo_databases', 1], ['workspace_buckets', 1]]) {
      await db.query(`INSERT INTO ${table} (workspace_id, tenant_id) SELECT 'synthetic-workspace', $1 FROM generate_series(1, $2::int)`, [inventory.tenantId, count]);
      await db.query(`INSERT INTO ${table} (workspace_id, tenant_id) VALUES ('foreign-workspace', 'foreign'), ('synthetic-workspace', 'foreign')`);
    }
    const matched = matchRoute(loadRoutes([], routes), 'GET', `/v1/tenants/${inventory.tenantId}/inventory`);
    assert.equal(matched.route.auth, 'authenticated');
    const handler = LOCAL_HANDLERS[matched.route.localHandler];
    for (const actorType of ['superadmin', 'internal', 'tenant_owner', 'tenant_admin', 'tenant_developer', 'tenant_viewer']) {
      const response = await handler({ params: matched.params, identity: { actorType, tenantId: inventory.tenantId }, pool: db });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(validateInventory(response.body), inventory);
    }
    for (const table of ['workspace_topics', 'workspace_functions', 'fn_actions']) {
      await db.query(`INSERT INTO ${table} (workspace_id, tenant_id) VALUES ('synthetic-workspace', $1)`, [inventory.tenantId]);
    }
    const expanded = await handler({ params: matched.params, identity: { actorType: 'tenant_viewer', tenantId: inventory.tenantId }, pool: db });
    validateInventory(expanded.body);
    assert.deepEqual(expanded.body.resourcesByKind, { postgresql: 1, mongodb: 1, bucket: 1, topic: 1, function: 1, action: 1 });
    assert.deepEqual(expanded.body.resourcesByState, { active: 2, registered: 1, unknown: 3 });
    assert.equal(expanded.body.managedResourceCount, 6);
    assert.equal(expanded.body.workspaces[0].managedResourceCount, 6);
    const foreign = await handler({ params: matched.params, identity: { actorType: 'tenant_admin', tenantId: 'foreign' }, pool: { query() { throw new Error('must authorize before querying'); } } });
    assert.equal(foreign.statusCode, 403);
    const empty = await handler({ params: { tenantId: 'foreign' }, identity: { actorType: 'superadmin' }, pool: db });
    assert.equal(empty.statusCode, 404);
    await db.query("INSERT INTO tenants (id) VALUES ('empty')");
    assert.deepEqual(validateInventory((await handler({ params: { tenantId: 'empty' }, identity: { actorType: 'tenant_viewer', tenantId: 'empty' }, pool: db })).body),
      { generatedAt: inventory.generatedAt, lastConsistentAt: inventory.lastConsistentAt, sharedResourceCount: 0, resourcesByKind: {}, resourcesByState: {}, tenantId: 'empty', workspaceCount: 0, applicationCount: 0, serviceAccountCount: 0, managedResourceCount: 0, workspaces: [] });
  } finally {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  }
});
