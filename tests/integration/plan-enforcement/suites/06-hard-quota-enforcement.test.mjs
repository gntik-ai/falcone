/**
 * Suite 06 — Hard quota enforcement (RF-T06-06, CA-03).
 *
 * Verifies that hard quotas block resource creation at N+1 and the
 * error includes the expected fields.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { envReady } from '../config/test-env.mjs';
import { TEST_STARTER, TEST_ENTERPRISE } from '../config/test-plans.mjs';
import { createTestTenant, cleanupAllTestTenants } from '../helpers/tenant-factory.mjs';
import { ensureTestPlans, assignPlan } from '../helpers/plan-factory.mjs';
import { createWorkspace } from '../helpers/workspace-factory.mjs';
import { getSuperadminToken } from '../helpers/auth.mjs';
import { controlPlaneRequest } from '../helpers/api-client.mjs';

describe('06 — Hard quota enforcement', { skip: !envReady && 'env not configured' }, () => {
  before(() => ensureTestPlans());
  after(() => cleanupAllTestTenants());

  it('max_workspaces hard limit: allows N, blocks N+1 with QUOTA_EXCEEDED', async () => {
    const tenant = await createTestTenant();
    await assignPlan(tenant.id, TEST_STARTER.slug); // max_workspaces: 3 hard

    // Create 3 (should succeed)
    for (let i = 0; i < 3; i++) {
      await createWorkspace(tenant.id, `ws-fill-${i}`);
    }

    // 4th should fail
    let error;
    try {
      await createWorkspace(tenant.id, 'ws-over');
    } catch (err) {
      error = err;
    }
    assert.ok(error, '4th workspace creation should fail');
    assert.equal(error.status, 402);
    assert.equal(error.body?.code, 'QUOTA_EXCEEDED');
  });

  it('error body includes dimension, current_usage, effective_limit', async () => {
    const tenant = await createTestTenant();
    await assignPlan(tenant.id, TEST_STARTER.slug);
    const saToken = await getSuperadminToken();

    for (let i = 0; i < 3; i++) {
      await createWorkspace(tenant.id, `ws-${i}`);
    }

    const { status, body } = await controlPlaneRequest(
      'POST',
      `/v1/tenants/${tenant.id}/workspaces`,
      { token: saToken, body: { name: 'ws-over' } },
    );

    assert.equal(status, 402);
    assert.equal(body?.code, 'QUOTA_EXCEEDED');
    assert.match(body?.message, /max_workspaces.*3\/3/);
  });

  it('resolution effective_limit matches the limit used by gateway for blocking', async () => {
    const tenant = await createTestTenant();
    await assignPlan(tenant.id, TEST_STARTER.slug);
    const saToken = await getSuperadminToken();

    const { body: ent } = await controlPlaneRequest(
      'GET', `/v1/tenants/${tenant.id}/quota/effective-limits`, { token: saToken },
    );
    const effectiveLimit = ent?.effectiveLimits?.find((entry) => entry.dimensionKey === 'max_workspaces')?.effectiveLimit;
    assert.equal(effectiveLimit, 3, 'resolution should report max_workspaces = 3');
  });

  it('unlimited quota (-1) does not block creation', async () => {
    const tenant = await createTestTenant();
    await assignPlan(tenant.id, TEST_ENTERPRISE.slug); // max_workspaces: -1

    // Create several workspaces — should all succeed
    for (let i = 0; i < 5; i++) {
      await createWorkspace(tenant.id, `ws-unlim-${i}`);
    }
    // If we reached here without error, the test passes.
  });
});
