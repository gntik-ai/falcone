// #2247: GET /v1/secrets/inventory returns 500 on an installation whose database only holds
// what the control plane creates at boot. Boots that schema into an empty real PostgreSQL
// database, then reads the inventory as a superadmin through the real HTTP dispatch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startMetricsServer } from './helpers/control-plane-metrics-server.mjs';

// The boot migrations are read from /repo in the image; point them at this checkout. The
// default is captured at module load, hence the dynamic import below.
process.env.REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { prepareControlPlaneDatabases } = await import('../../apps/control-plane/control-plane-database-startup.mjs');

const connectionString = process.env.DATABASE_URL;

test('superadmin can load the secret inventory on a freshly booted control plane (#2247)', {
  skip: connectionString ? false : 'DATABASE_URL not set; real Postgres is required',
}, async (t) => {
  const database = `secret_inventory_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  const pool = new pg.Pool({ connectionString: url.href });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  // The real boot sequence for the control-plane database. Only the webhook steps are left
  // out: they need their own database principals and do not serve the secret inventory.
  const noop = async () => {};
  await prepareControlPlaneDatabases({
    controlPlanePool: pool,
    attempt: 1,
    dependencies: {
      verifyWebhookDatabasePrincipalSessions: noop,
      verifyWebhookDatabasePrincipalConnections: noop,
      reconcileWebhookLifecycleAuditAccess: noop,
      applyWebhookSchema: noop,
    },
  });

  // The request log does not carry the database error, so name the missing tables in the failure.
  const { rows: [store] } = await pool.query(`SELECT to_regclass('secret_metadata') AS secret_metadata,
    to_regclass('secret_version_states') AS secret_version_states`);
  const server = await startMetricsServer({ databasePool: pool });
  const bearer = server.token({ iss: 'http://fixture/realms/platform', realm_access: { roles: ['superadmin'] } });

  for (const domain of ['platform', 'tenant']) {
    await t.test(`domain=${domain} answers 200 with an empty inventory`, async () => {
      const response = await server.request(`/v1/secrets/inventory?domain=${domain}`, { bearer });
      assert.equal(response.status, 200,
        `GET /v1/secrets/inventory?domain=${domain} answered ${response.status} ${response.body}\n`
          + `inventory tables after boot (null = missing): ${JSON.stringify(store)}`);
      assert.deepEqual(JSON.parse(response.body).secrets, []);
    });
  }
});
