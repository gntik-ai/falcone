/**
 * Plan factory — idempotent creation and assignment of test plans.
 */

import { ALL_TEST_PLANS } from '../config/test-plans.mjs';
import { env } from '../config/test-env.mjs';
import { getSuperadminToken } from './auth.mjs';
import { controlPlaneRequest } from './api-client.mjs';

async function getPlan(token, slug) {
  const { status, body } = await controlPlaneRequest('GET', `/v1/plans/${slug}`, { token });
  if (status !== 200 || !body?.id) {
    throw new Error(`Failed to look up plan "${slug}": HTTP ${status}`);
  }
  return body;
}

/**
 * Ensure all three test plans exist in the platform. Idempotent.
 */
export async function ensureTestPlans() {
  const token = await getSuperadminToken();
  for (const plan of ALL_TEST_PLANS) {
    const { status, body } = await controlPlaneRequest(
      'POST',
      '/v1/plans',
      {
        token,
        body: {
          slug: plan.slug,
          displayName: plan.displayName,
          capabilities: plan.capabilities,
          quotaDimensions: Object.fromEntries(
            Object.entries(plan.quotas).map(([dimension, quota]) => [dimension, quota.limit]),
          ),
        },
      },
    );
    const alreadyExists = status === 409 && body?.code === 'PLAN_SLUG_CONFLICT';
    if (status !== 201 && !alreadyExists) {
      throw new Error(`Failed to ensure plan "${plan.slug}": HTTP ${status}`);
    }
    const created = alreadyExists ? await getPlan(token, plan.slug) : body;
    if (!created?.id || !['draft', 'active'].includes(created.status)) {
      throw new Error(`Expected a draft or active plan for "${plan.slug}"`);
    }
    if (created.status === 'active') continue;

    const planPath = `/v1/plans/${created.id}`;
    for (const [dimension, quota] of Object.entries(plan.quotas)) {
      if (quota.type === 'hard') continue;
      const limit = await controlPlaneRequest('PUT', `${planPath}/limits/${dimension}`, {
        token,
        body: { value: quota.limit, quotaType: quota.type, graceMargin: quota.graceMargin },
      });
      if (limit.status < 200 || limit.status >= 300) {
        throw new Error(`Failed to configure "${plan.slug}" limit "${dimension}": HTTP ${limit.status}`);
      }
    }
    const activation = await controlPlaneRequest('POST', `${planPath}/lifecycle`, {
      token, body: { targetStatus: 'active' },
    });
    // Other suite processes may have activated the same draft concurrently.
    if (activation.status === 409 && (await getPlan(token, plan.slug)).status === 'active') continue;
    if (activation.status < 200 || activation.status >= 300) {
      throw new Error(`Failed to activate plan "${plan.slug}": HTTP ${activation.status}`);
    }
  }
}

/**
 * Assign a plan to a tenant.
 * @param {string} tenantId
 * @param {string} planSlug
 */
export async function assignPlan(tenantId, planSlug) {
  const token = await getSuperadminToken();
  const { id: planId } = await getPlan(token, planSlug);
  const { status, body } = await controlPlaneRequest(
    'POST',
    `/v1/tenants/${tenantId}/plan`,
    { token, body: { planId, assignedBy: env.SUPERADMIN_CLIENT_ID } },
  );
  if (status >= 400) {
    throw new Error(`Failed to assign plan "${planSlug}" to tenant ${tenantId}: ${status} ${JSON.stringify(body)}`);
  }
}

/**
 * Change a tenant's plan (upgrade or downgrade).
 * @param {string} tenantId
 * @param {string} newPlanSlug
 */
export async function changePlan(tenantId, newPlanSlug) {
  return assignPlan(tenantId, newPlanSlug);
}
