import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import * as store from '../../tenant-store.mjs';
import { createRuntimeCleanupRepository } from '../../runtime-cleanup-repository.mjs';

const tables = ['activation_dedup', 'activation_outbox', 'fn_activations'];
for (const operation of ['deleteFnAction', 'completeFunctionDeletion', 'purgeWorkspace', 'purgeTenant']) {
  test(`ordinary database owner ${operation} removes activation records and preserves other scopes`, {
    skip: !process.env.DATABASE_URL,
  }, async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    const name = `activation_role_${randomUUID().replaceAll('-', '')}`;
    const password = randomUUID();
    let pool;
    try {
      await admin.query(`CREATE ROLE ${name} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
      await admin.query(`CREATE DATABASE ${name} OWNER ${name}`);
      const url = new URL(process.env.DATABASE_URL);
      url.username = name;
      url.password = password;
      url.pathname = `/${name}`;
      pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
      const role = (await pool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
      assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
      await store.ensureSchema(pool);

      await pool.query("INSERT INTO tenants (id,tenant_id,display_name) VALUES ('ta','ta','test'), ('tb','tb','other')");
      const scopes = [
        { tenant_id: 'ta', workspace_id: 'wa', resource_id: 'fa' },
        { tenant_id: 'ta', workspace_id: 'wa2', resource_id: 'fa2' },
        { tenant_id: 'tb', workspace_id: 'wb', resource_id: 'fb' },
        { tenant_id: 'ta', workspace_id: 'wa', resource_id: 'adjacent' },
      ];
      for (const action of scopes) {
        await pool.query(`INSERT INTO workspaces (id,tenant_id,display_name) VALUES ($1,$2,'test') ON CONFLICT DO NOTHING`,
          [action.workspace_id, action.tenant_id]);
        await pool.query(`INSERT INTO fn_actions (resource_id,workspace_id,tenant_id,action_name,source_code)
          VALUES ($1,$2,$3,$1,'test')`, [action.resource_id, action.workspace_id, action.tenant_id]);
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", [action.tenant_id, action.workspace_id]);
          await client.query(`INSERT INTO fn_activations (activation_id,tenant_id,workspace_id,resource_id,status,payload)
            VALUES ($1,$2,$3,$1,'accepted','{}')`, [action.resource_id, action.tenant_id, action.workspace_id]);
          await client.query(`INSERT INTO activation_dedup (tenant_id,workspace_id,idempotency_key,activation_id)
            VALUES ($1,$2,$3,$3)`, [action.tenant_id, action.workspace_id, action.resource_id]);
          await client.query(`INSERT INTO activation_outbox (outbox_id,tenant_id,workspace_id,activation_id,event_type,payload)
            VALUES ($3,$1,$2,$3,'activation.accepted','{}')`, [action.tenant_id, action.workspace_id, action.resource_id]);
          await client.query('COMMIT');
        } finally { client.release(); }
      }
      if (operation === 'deleteFnAction') {
        const client = await pool.connect();
        try {
          await store.deleteFnAction(client, scopes[0]);
          await client.query('SELECT 1'); // The caller still owns the locked client.
        } finally { client.release(); }
      }
      if (operation === 'completeFunctionDeletion') {
        const repository = createRuntimeCleanupRepository(pool);
        const obligation = await repository.deferFunctionDeletion({ tenantId: 'ta', workspaceId: 'wa', resourceId: 'fa', runtimeResourceName: 'service', correlationId: 'test' });
        const completed = await repository.completeFunctionDeletion({ obligationId: obligation.obligationId, tenantId: 'ta', resourceId: 'fa' });
        assert.equal(completed.status, 'completed');
      }
      if (operation === 'purgeWorkspace') await store.purgeWorkspace(pool, 'wa');
      if (operation === 'purgeTenant') await store.purgeTenant(pool, 'ta');
      for (const action of scopes) {
        const removed = operation === 'purgeTenant' ? action.tenant_id === 'ta'
          : operation === 'purgeWorkspace' ? action.workspace_id === 'wa' : action.resource_id === 'fa';
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", [action.tenant_id, action.workspace_id]);
          for (const table of tables) {
            const result = await client.query(`SELECT * FROM ${table} WHERE activation_id=$1`, [action.resource_id]);
            assert.equal(result.rowCount, removed ? 0 : 1, `${table}: ${action.resource_id}`);
          }
          await client.query('COMMIT');
        } finally { client.release(); }
      }
      for (const table of tables) assert.equal((await pool.query(`SELECT * FROM ${table}`)).rowCount, 0, 'scope must not leak');
      if (operation === 'purgeTenant') {
        assert.deepEqual((await pool.query('SELECT id FROM workspaces ORDER BY id')).rows, [{ id: 'wb' }]);
        assert.deepEqual((await pool.query('SELECT id FROM tenants ORDER BY id')).rows, [{ id: 'tb' }]);
      }
      if (operation === 'purgeWorkspace') assert.equal((await pool.query("SELECT * FROM workspaces WHERE id='wa'")).rowCount, 0);
    } finally {
      await pool?.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.query(`DROP ROLE IF EXISTS ${name}`);
      await admin.end();
    }
  });
}
