import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const contract = new URL('../../docs/contracts/serverless/quota-policy/', import.meta.url);
export const quotaPolicySchema = JSON.parse(readFileSync(new URL('quota-policy.v1.1.schema.json', contract), 'utf8'));
const ajv = new Ajv2020({ allErrors: true });
// JSON Schema has no arithmetic over sibling properties. This required vocabulary
// implements the shared-slot invariant without introducing per-runtime caps.
ajv.addKeyword({ keyword: 'reservationsWithinTotal', type: 'object', schemaType: 'boolean',
  validate: (enabled, policy) => !enabled || !policy.slots ||
    policy.slots.interactive <= policy.slots.total - policy.slots.batch });
export const validateQuotaPolicy = ajv.compile(quotaPolicySchema);
const builtin = JSON.parse(readFileSync(new URL('fixtures/default-plan.json', contract), 'utf8'));

export function checkedPolicy(policy) {
  if (!validateQuotaPolicy(policy)) throw new TypeError('Invalid ctr-quota-policy v1.1');
  return structuredClone(policy);
}

export async function ensureQuotaPolicySchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS serverless_plan_quota_policies (
    plan_id TEXT PRIMARY KEY, policy JSONB NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS serverless_tenant_quota_policies (
    tenant_id TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT FALSE,
    policy JSONB)`);
}

// Operator configuration functions only; no runtime write routes expose these.
export async function setPlanQuotaPolicy(pool, planId, policy) {
  const value = checkedPolicy(policy);
  await pool.query(`INSERT INTO serverless_plan_quota_policies (plan_id, policy) VALUES ($1,$2)
    ON CONFLICT (plan_id) DO UPDATE SET policy=EXCLUDED.policy`, [planId, value]);
}

export async function setTenantQuotaPolicy(pool, tenantId, { enabled = false, policy = null } = {}) {
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean');
  const value = policy === null ? null : checkedPolicy(policy);
  await pool.query(`INSERT INTO serverless_tenant_quota_policies (tenant_id, enabled, policy) VALUES ($1,$2,$3)
    ON CONFLICT (tenant_id) DO UPDATE SET enabled=EXCLUDED.enabled, policy=EXCLUDED.policy`, [tenantId, enabled, value]);
}

export async function effectiveQuotaPolicy(pool, tenantId) {
  const { rows } = await pool.query(`SELECT t.enabled, t.policy AS tenant_policy, p.policy AS plan_policy
    FROM serverless_tenant_quota_policies t
    LEFT JOIN tenant_plan_assignments a ON a.tenant_id=t.tenant_id AND a.superseded_at IS NULL
    LEFT JOIN serverless_plan_quota_policies p ON p.plan_id=a.plan_id::text
    WHERE t.tenant_id=$1`, [tenantId]);
  const record = rows[0];
  const policy = checkedPolicy(record?.tenant_policy ?? record?.plan_policy ?? builtin);
  if (!record?.enabled || !policy.enabled) {
    policy.enabled = false;
    policy.slots = { total: 0, interactive: 0, batch: 0 };
  }
  return checkedPolicy(policy);
}

// ctx.identity is supplied by the control-plane's verified JWT dispatcher.
export async function getEffectiveQuotaPolicy(ctx) {
  const tenantId = ctx.identity?.tenantId;
  if (!tenantId) return { statusCode: 403, body: { code: 'FORBIDDEN' } };
  for (const input of [ctx.params, ctx.query, ctx.body]) {
    if (input?.tenantId !== undefined && input.tenantId !== tenantId ||
        input?.tenant_id !== undefined && input.tenant_id !== tenantId) {
      return { statusCode: 403, body: { code: 'FORBIDDEN' } };
    }
  }
  return { statusCode: 200, body: await effectiveQuotaPolicy(ctx.pool, tenantId) };
}
