import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { putWorkspaceAccess, deleteWorkspaceAccess } from '../../apps/control-plane/tenant-user-handlers.mjs';

test('workspace access commits a real audit chain and compensates an audit database failure', { skip: !process.env.DATABASE_URL }, async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const schema = `workspace_access_test_${randomUUID().replaceAll('-', '')}`;
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE plan_audit_events (
      id TEXT PRIMARY KEY, action_type TEXT, actor_id TEXT, tenant_id TEXT, plan_id TEXT,
      previous_state JSONB, new_state JSONB, outcome TEXT, correlation_id TEXT,
      created_at TIMESTAMPTZ, prev_hash TEXT, row_hash TEXT)`);
    let attributes = { tenant_id: ['tenant'], other: ['preserved'] }, roles = ['tenant_admin'];
    const pool = { query: (...args) => client.query(...args), connect: async () => ({ query: (...args) => client.query(...args), release() {} }) };
    const ctx = { pool, params: { tenantId: 'tenant', userId: 'user' }, identity: { actorType: 'tenant_admin', tenantId: 'tenant', sub: 'actor' },
      body: { workspaceId: 'workspace', role: 'workspace_developer' },
      store: { async getTenant() { return { id: 'tenant', iam_realm: 'realm' }; }, async getWorkspaceInTenant() { return { id: 'workspace', tenant_id: 'tenant' }; } },
      kcAdmin: {
        async getUser() { return { id: 'user', attributes: structuredClone(attributes) }; },
        async listUserRealmRoles() { return roles.map(name => ({ name })); },
        async updateUser(_realm, _user, patch) { attributes = structuredClone(patch.attributes); },
        async removeRealmRoles(_realm, _user, names) { roles = roles.filter(role => !names.includes(role)); },
        async assignRealmRoles(_realm, _user, names) { roles.push(...names); }
      }
    };
    assert.equal((await putWorkspaceAccess(ctx)).statusCode, 200);
    ctx.body = {};
    assert.equal((await deleteWorkspaceAccess(ctx)).statusCode, 200);
    const events = (await client.query('SELECT * FROM plan_audit_events ORDER BY created_at')).rows;
    assert.equal(events.length, 2);
    assert.equal(events[0].actor_id, 'actor');
    assert.equal(events[0].tenant_id, 'tenant');
    assert.deepEqual(events[0].new_state, { userId: 'user', workspaceId: 'workspace', role: 'workspace_developer' });
    assert.equal(events[1].action_type, 'tenant.user.workspace-access.remove');
    assert.equal(events[1].prev_hash, events[0].row_hash);
    await client.query('DROP TABLE plan_audit_events');
    ctx.body = { workspaceId: 'workspace', role: 'workspace_admin' };
    assert.equal((await putWorkspaceAccess(ctx)).statusCode, 502);
    assert.deepEqual(attributes, { tenant_id: ['tenant'], other: ['preserved'] });
    assert.deepEqual(roles, ['tenant_admin']);
    assert.equal((await client.query('SELECT 1 AS healthy')).rows[0].healthy, 1);
  } finally {
    await client.query('ROLLBACK');
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    await client.end();
  }
});
