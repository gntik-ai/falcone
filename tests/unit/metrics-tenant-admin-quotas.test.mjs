import test from 'node:test';
import assert from 'node:assert/strict';
import { METRICS_HANDLERS } from '../../apps/control-plane/metrics-handlers.mjs';

function context(actorType, tenantId = 'tenant-a') {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('FROM quota_dimension_catalog c')) return { rows: [{
        dimension_key: 'workspaces', display_label: 'Workspaces', unit: 'count',
        effective_value: 10, source: 'plan', quota_type: 'hard',
      }] };
      return { rows: [] };
    },
    release() {},
  };
  return {
    queries,
    pool: { connect: async () => client },
    identity: { sub: 'user-a', actorType, tenantId, roles: [actorType] },
    callerContext: { actor: { id: 'user-a', type: actorType, tenantId } },
    params: { tenantId: 'tenant-a' },
  };
}

test('tenant admins receive the same real quota dimensions as tenant owners', async () => {
  const owner = context('tenant_owner');
  const admin = context('tenant_admin');
  const expected = await METRICS_HANDLERS.metricsTenantQuotas(owner);
  const actual = await METRICS_HANDLERS.metricsTenantQuotas(admin);
  assert.equal(actual.statusCode, 200);
  assert.equal(expected.body.dimensions.length, 1);
  assert.equal(expected.body.dimensions[0].hardLimit, 10);
  assert.deepEqual(actual.body.dimensions, expected.body.dimensions);
  assert.ok(admin.queries.length >= 3);
  assert.equal(admin.queries.length, owner.queries.length);
});

for (const [actorType, tenantId] of [['tenant_admin', 'tenant-b'], ['tenant_developer', 'tenant-a']]) {
  test(`${actorType} from ${tenantId} cannot read tenant-a quotas`, async () => {
    const ctx = context(actorType, tenantId);
    const result = await METRICS_HANDLERS.metricsTenantQuotas(ctx);
    assert.equal(result.statusCode, 403);
    assert.deepEqual(ctx.queries, []);
  });
}
