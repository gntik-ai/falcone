import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ensureOciAuthorizationSchema, putOciAuthorization, getOciAuthorization } from '../../apps/control-plane/oci-authorization.mjs';

test('OCI migration is idempotent and PostgreSQL persists tenant-scoped settings with cascade', { skip: !process.env.DATABASE_URL }, async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const schema = `oci_test_${randomUUID().replaceAll('-', '')}`;
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query('CREATE TABLE tenants (id TEXT PRIMARY KEY)');
    await client.query('CREATE TABLE workspaces (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id))');
    await ensureOciAuthorizationSchema(client);
    await ensureOciAuthorizationSchema(client);
    await client.query("INSERT INTO tenants VALUES ('tenant-a'), ('tenant-b')");
    await client.query("INSERT INTO workspaces VALUES ('workspace-a','tenant-a'), ('workspace-b','tenant-b')");
    const pool = { query: (...args) => client.query(...args), connect: async () => ({ query: (...args) => client.query(...args), release() {} }) };
    const ctx = { pool, identity: { actorType: 'superadmin', trustKind: 'platform', roles: ['superadmin'] }, params: { tenantId: 'tenant-a' }, body: {
      version: 1, mode: 'selected', acknowledgedRiskVersion: 'risk-v1', revocationGraceSeconds: 0,
      workspaces: [{ workspaceId: 'workspace-a', byoEnabled: false, registeredSigningKeys: [] }],
    } };
    assert.equal((await getOciAuthorization(ctx)).body.mode, 'none');
    assert.equal((await putOciAuthorization(ctx)).statusCode, 409);
    await client.query("UPDATE oci_platform_settings SET current_risk_version='risk-v1'");
    assert.equal((await putOciAuthorization(ctx)).statusCode, 200);
    assert.deepEqual((await getOciAuthorization(ctx)).body, ctx.body);
    ctx.body.workspaces[0].workspaceId = 'workspace-b';
    assert.equal((await putOciAuthorization(ctx)).statusCode, 400);
    assert.equal((await getOciAuthorization(ctx)).body.workspaces[0].workspaceId, 'workspace-a');
    ctx.params.tenantId = 'tenant-b';
    assert.equal((await getOciAuthorization(ctx)).body.mode, 'none');
    await client.query("DELETE FROM workspaces WHERE tenant_id='tenant-a'");
    await client.query("DELETE FROM tenants WHERE id='tenant-a'");
    assert.equal((await client.query('SELECT * FROM tenant_oci_authorizations')).rows.length, 0);
  } finally {
    await client.query('ROLLBACK');
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    await client.end();
  }
});
