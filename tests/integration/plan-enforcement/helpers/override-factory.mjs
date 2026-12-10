/**
 * Override factory — CRUD for tenant-level overrides (numeric and boolean).
 */

import { getSuperadminToken } from './auth.mjs';
import { controlPlaneRequest } from './api-client.mjs';

/**
 * Create a numeric override on a quota dimension.
 * @param {string} tenantId
 * @param {object} opts
 * @param {string} opts.dimension
 * @param {number} opts.value
 * @param {'hard'|'soft'} [opts.type]
 * @param {number} [opts.graceMargin]
 * @param {string} [opts.justification]
 * @param {string} [opts.expiresAt] ISO-8601 timestamp
 * @returns {Promise<{ id: string }>}
 */
export async function createOverride(tenantId, opts) {
  const token = await getSuperadminToken();
  const { status, body } = await controlPlaneRequest(
    'POST',
    `/v1/tenants/${tenantId}/quota/overrides`,
    {
      token,
      body: {
        dimensionKey: opts.dimension,
        overrideValue: opts.value,
        quotaType: opts.type,
        graceMargin: opts.graceMargin,
        justification: opts.justification ?? 'test-t06 automated override',
        expiresAt: opts.expiresAt,
      },
    },
  );
  if (status >= 400) {
    throw new Error(`createOverride failed: ${status} ${JSON.stringify(body)}`);
  }
  return { id: body.id ?? body.overrideId };
}

export const CAPABILITY_OVERRIDE_SKIP_REASON = 'The control plane has no capability override write route';

export async function createCapabilityOverride() {
  throw new Error(CAPABILITY_OVERRIDE_SKIP_REASON);
}

/**
 * Revoke a specific override.
 * @param {string} tenantId
 * @param {string} overrideId
 * @param {string} [justification]
 */
export async function revokeOverride(tenantId, overrideId, justification) {
  const token = await getSuperadminToken();
  const { status, body } = await controlPlaneRequest(
    'DELETE',
    `/v1/tenants/${tenantId}/quota/overrides/${overrideId}`,
    {
      token,
      body: { justification: justification ?? 'Automated test override cleanup' },
    },
  );
  if (status >= 400) {
    throw new Error(`revokeOverride failed: ${status} ${JSON.stringify(body)}`);
  }
}

/**
 * Revoke all overrides for a tenant.
 * @param {string} tenantId
 */
export async function revokeAllOverrides(tenantId) {
  const token = await getSuperadminToken();
  const { body } = await controlPlaneRequest(
    'GET',
    `/v1/tenants/${tenantId}/quota/overrides`,
    { token },
  );
  const overrides = body?.overrides ?? [];
  for (const ov of overrides) {
    try {
      await revokeOverride(tenantId, ov.id ?? ov.overrideId);
    } catch {
      // Idempotent
    }
  }
}
