import test from 'node:test';
import assert from 'node:assert/strict';
import { main as workspaceConsumption } from '../../../packages/provisioning-orchestrator/src/actions/workspace-consumption-get.mjs';
import { seedWorkspaceWithSubQuotas } from './fixtures/seed-workspace-with-sub-quotas.mjs';

const admin = { callerContext: { actor: { id: 'admin-1', type: 'superadmin', trustKind: 'platform' } } };
const tenantOwner = { callerContext: { actor: { id: 'owner-1', type: 'tenant_owner', tenantId: 'pro-corp' } } };

test('workspace consumption returns sub-quota source and current usage', async () => {
  const db = seedWorkspaceWithSubQuotas();
  const result = await workspaceConsumption({ ...admin, tenantId: 'pro-corp', workspaceId: 'ws-prod' }, { db });
  const entry = result.body.dimensions.find((x) => x.dimensionKey === 'max_pg_databases');
  assert.equal(entry.workspaceSource, 'workspace_sub_quota');
  assert.equal(entry.workspaceLimit, 6);
  assert.equal(entry.currentUsage, 4);
});

test('tenant owner self workspace consumption route defaults tenantId from caller context', async () => {
  const db = seedWorkspaceWithSubQuotas();
  const result = await workspaceConsumption({ ...tenantOwner, workspaceId: 'ws-prod' }, { db });
  const entry = result.body.dimensions.find((x) => x.dimensionKey === 'max_pg_databases');

  assert.equal(result.statusCode, 200);
  assert.equal(result.body.tenantId, 'pro-corp');
  assert.equal(result.body.workspaceId, 'ws-prod');
  assert.equal(entry.workspaceSource, 'workspace_sub_quota');
  assert.equal(entry.workspaceLimit, 6);
});

test('tenant owner cannot use explicit workspace consumption route for another tenant', async () => {
  const db = seedWorkspaceWithSubQuotas();

  await assert.rejects(
    workspaceConsumption({
      callerContext: { actor: { id: 'owner-2', type: 'tenant_owner', tenantId: 'other-corp' } },
      tenantId: 'pro-corp',
      workspaceId: 'ws-prod'
    }, { db }),
    { code: 'FORBIDDEN', statusCode: 403 }
  );
});

test('workspace admin consumption is scoped to the trusted workspace id', async () => {
  const db = seedWorkspaceWithSubQuotas();
  const result = await workspaceConsumption({
    callerContext: { actor: { id: 'workspace-admin-1', type: 'workspace_admin', tenantId: 'pro-corp', workspaceId: 'ws-prod' } },
    workspaceId: 'ws-prod'
  }, { db });

  assert.equal(result.statusCode, 200);
  assert.equal(result.body.tenantId, 'pro-corp');
  assert.equal(result.body.workspaceId, 'ws-prod');

  await assert.rejects(
    workspaceConsumption({
      callerContext: { actor: { id: 'workspace-admin-1', type: 'workspace_admin', tenantId: 'pro-corp', workspaceId: 'ws-dev' } },
      workspaceId: 'ws-prod'
    }, { db }),
    { code: 'FORBIDDEN', statusCode: 403 }
  );
});

test('a platform administrator self workspace consumption read resolves the owning tenant', async () => {
  const seeded = seedWorkspaceWithSubQuotas();
  const db = { ...seeded, query(sql, values) {
    if (sql === 'SELECT tenant_id FROM workspaces WHERE id = $1') {
      assert.deepEqual(values, ['ws-prod']);
      return { rows: [{ tenant_id: 'pro-corp' }] };
    }
    assert.fail(`Unexpected SQL ${sql}`);
  } };
  const result = await workspaceConsumption({ ...admin, workspaceId: 'ws-prod' }, { db });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.tenantId, 'pro-corp');
  assert.equal(result.body.workspaceId, 'ws-prod');
});

for (const role of ['workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_operator', 'workspace_auditor', 'workspace_viewer', 'workspace_service_account', 'tenant_developer', 'tenant_viewer']) {
  test(`${role} reads consumption only within its tenant and workspace memberships`, async () => {
    const db = seedWorkspaceWithSubQuotas();
    const callerContext = { actor: { id: 'member', type: 'user', tenantId: 'pro-corp', roles: [role], workspaceIds: ['ws-prod'] } };
    const result = await workspaceConsumption({ callerContext, workspaceId: 'ws-prod' }, { db });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.workspaceId, 'ws-prod');
    for (const scope of [
      { tenantId: 'other-tenant', workspaceId: 'ws-prod' },
      { tenantId: 'pro-corp', workspaceId: 'ws-other' }
    ]) {
      await assert.rejects(workspaceConsumption({ callerContext, ...scope }, {
        db: { query() { assert.fail('Denied reads must not query consumption'); } }
      }), { code: 'FORBIDDEN', statusCode: 403 });
    }
  });
}

test('platform self consumption returns 404 for an unknown workspace', async () => {
  await assert.rejects(workspaceConsumption({ ...admin, workspaceId: 'missing' }, { db: { query: async () => ({ rows: [] }) } }), { code: 'WORKSPACE_NOT_FOUND', statusCode: 404 });
});

for (const type of ['superadmin', 'internal']) test(`tenant issuer cannot resolve consumption tenant as ${type}`, async () => {
  await assert.rejects(workspaceConsumption({ callerContext: { actor: { id: 'attacker', type, trustKind: 'tenant', tenantId: 'attacker' } }, workspaceId: 'ws-prod' },
    { db: { query() { assert.fail('Untrusted platform actor must not resolve tenant'); } } }), { code: 'FORBIDDEN', statusCode: 403 });
});
