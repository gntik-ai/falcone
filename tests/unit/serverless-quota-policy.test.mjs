import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { effectiveQuotaPolicy, getEffectiveQuotaPolicy, validateQuotaPolicy, setPlanQuotaPolicy, setTenantQuotaPolicy } from '../../apps/control-plane/quota-policy.mjs';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';
import { routes } from '../../apps/control-plane/routes.mjs';
const fixture = () => JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/quota-policy/fixtures/default-plan.json', import.meta.url)));
const policy = total => ({ ...fixture(), slots: { total, interactive: 1, batch: 0 } });
for (const [name, row, total, enabled] of [
  ['enabled built-in', { enabled: true }, 20, true],
  ['plan default', { enabled: true, plan_policy: policy(30) }, 30, true],
  ['tenant override', { enabled: true, plan_policy: policy(30), tenant_policy: policy(10) }, 10, true],
  ['disabled tenant', { enabled: false, tenant_policy: policy(10) }, 0, false],
  ['missing tenant', null, 0, false],
  ['disabled policy', { enabled: true, tenant_policy: { ...policy(10), enabled: false } }, 0, false],
]) test(`resolves ${name}`, async () => {
  const result = await effectiveQuotaPolicy({ query: async (sql, args) => {
    assert.deepEqual(args, ['own']); return { rows: row ? [row] : [] };
  } }, 'own');
  assert.equal(result.slots.total, total); assert.equal(result.enabled, enabled);
  assert.equal(validateQuotaPolicy(result), true);
});
test('read uses only verified identity and refuses cross-tenant selectors before reading', async () => {
  let calls = 0;
  const ctx = { identity: { tenantId: 'own' }, pool: { query: async (sql, args) => {
    calls++; assert.deepEqual(args, ['own']); return { rows: [{ enabled: true }] };
  } } };
  const own = await getEffectiveQuotaPolicy(ctx);
  assert.equal(own.statusCode, 200); assert.equal(validateQuotaPolicy(own.body), true);
  for (const key of ['params', 'query', 'body']) for (const selector of ['tenantId', 'tenant_id']) {
    assert.deepEqual(await getEffectiveQuotaPolicy({ ...ctx, [key]: { [selector]: 'other' } }), { statusCode: 403, body: { code: 'FORBIDDEN' } });
  }
  assert.equal((await getEffectiveQuotaPolicy({ ...ctx, identity: null })).statusCode, 403);
  assert.equal(calls, 1);
  const exposed = routes.filter(r => r.localHandler === 'getEffectiveQuotaPolicy');
  assert.equal(exposed.length, 1); assert.equal(exposed[0].method, 'GET');
  assert.equal(LOCAL_HANDLERS.getEffectiveQuotaPolicy, getEffectiveQuotaPolicy);
});
test('operator writes validate policies and use distinct records', async () => {
  const calls = [];
  const pool = { query: async (...args) => calls.push(args) };
  await setPlanQuotaPolicy(pool, 'plan', policy(30));
  await setTenantQuotaPolicy(pool, 'own', { enabled: true, policy: policy(10) });
  assert.match(calls[0][0], /INSERT INTO serverless_plan_quota_policies/);
  assert.match(calls[1][0], /INSERT INTO serverless_tenant_quota_policies/);
  await assert.rejects(setPlanQuotaPolicy(pool, 'plan', {}), TypeError);
  await assert.rejects(setTenantQuotaPolicy(pool, 'own', { policy: {} }), TypeError);
  assert.equal(calls.length, 2);
});

test('invocation rate and execution, connection and message limits resolve independently', async () => {
  const resolve = async tenantPolicy => effectiveQuotaPolicy({
    query: async () => ({ rows: [{ enabled: true, tenant_policy: tenantPolicy }] }),
  }, 'own');
  const configured = { ...policy(30), invocations_per_second: 37 };
  assert.deepEqual(await resolve(configured), configured);
  assert.deepEqual(await resolve({ ...configured, invocations_per_second: 81 }),
    { ...configured, invocations_per_second: 81 });
  const changed = { ...configured, slots: { total: 15, interactive: 2, batch: 3 },
    websocket: { connections: 42, messages_per_minute: 700 } };
  assert.deepEqual(await resolve(changed), changed);
  const absent = await resolve(policy(30));
  assert.equal(Object.hasOwn(absent, 'invocations_per_second'), false);
  assert.equal(absent.slots.total, 30);
});

test('invocation rate follows selected plan or tenant policy without cross-tenant leakage', async () => {
  const records = {
    a: { enabled: true, tenant_policy: { ...policy(10), invocations_per_second: 17 } },
    b: { enabled: true, plan_policy: { ...policy(30), invocations_per_second: 93 } },
    c: { enabled: true, tenant_policy: policy(10),
      plan_policy: { ...policy(30), invocations_per_second: 93 } },
  };
  const pool = { query: async (sql, [tenantId]) => ({ rows: [records[tenantId]] }) };
  assert.equal((await effectiveQuotaPolicy(pool, 'a')).invocations_per_second, 17);
  assert.equal((await effectiveQuotaPolicy(pool, 'b')).invocations_per_second, 93);
  assert.equal(Object.hasOwn(await effectiveQuotaPolicy(pool, 'c'), 'invocations_per_second'), false);
});
