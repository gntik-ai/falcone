import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { validateQuotaPolicy, quotaPolicySchema } from '../../apps/control-plane/quota-policy.mjs';
const fixture = (name = 'default-plan') => JSON.parse(readFileSync(new URL(`../../docs/contracts/serverless/quota-policy/fixtures/${name}.json`, import.meta.url)));
for (const name of ['default-plan', 'overridden-tenant', 'disabled-tenant', 'oci-tenant', 'v1.1-unlimited-invocations', 'v1.1-limited-invocations']) {
  test(`${name} conforms to v1.1`, () => assert.equal(validateQuotaPolicy(fixture(name)), true));
}
test('default plan has 20 shared slots and independent WebSocket quotas', () => {
  const policy = fixture();
  assert.equal(policy.slots.total, 20);
  policy.websocket.connections = 100000;
  policy.websocket.messages_per_minute = 1;
  assert.equal(validateQuotaPolicy(policy), true);
});
const mutations = {
  'negative invocation rate': p => p.invocations_per_second = -1,
  'non-numeric invocation rate': p => p.invocations_per_second = '37',
  'null invocation rate': p => p.invocations_per_second = null,
  'fractional invocation rate': p => p.invocations_per_second = 1.5,
  'missing total': p => delete p.slots.total,
  'negative value': p => p.storage.bytes = -1,
  'missing queue': p => delete p.fair_queue.batch,
  'unbounded queue': p => p.fair_queue.interactive = null,
  'infinite queue': p => p.fair_queue.batch = Infinity,
  'excess reservations': p => p.slots.batch = 20,
  'interactive starvation': p => p.slots.interactive = 0,
  'OCI cap': p => p.oci_caps = {},
  'unknown field': p => p.unknown = true,
  'nested unknown field': p => p.websocket.unknown = 1,
};
for (const [name, mutate] of Object.entries(mutations)) test(`rejects ${name}`, () => {
  const policy = fixture(); mutate(policy); assert.equal(validateQuotaPolicy(policy), false);
});
const categories = ['failed_attempt', 'retry', 'cold_start', 'warm_idle'];
test('usage vocabulary is exact and contains no monetary properties', () => {
  assert.deepEqual(quotaPolicySchema.properties.usage.items.properties.category.enum, categories);
  function scan(node) {
    if (!node || typeof node !== 'object') return;
    for (const key of Object.keys(node.properties ?? {})) assert.doesNotMatch(key, /price|rate|cost|currency/i);
    Object.values(node).forEach(scan);
  }
  scan(quotaPolicySchema);
  const policy = fixture(); policy.usage[0] = policy.usage[1];
  assert.equal(validateQuotaPolicy(policy), false);
});
for (const category of categories) for (const value of [undefined, '', 12, 'external:bad']) {
  test(`rejects ${category} identifier ${String(value)}`, () => {
    const policy = fixture(); const rule = policy.usage.find(item => item.category === category);
    if (value === undefined) delete rule.charging_rule_id; else rule.charging_rule_id = value;
    assert.equal(validateQuotaPolicy(policy), false);
  });
}

const malformed = new URL('../../docs/contracts/serverless/quota-policy/fixtures/malformed/', import.meta.url);
for (const name of readdirSync(malformed)) test(`malformed fixture ${name} is rejected`, () => {
  assert.equal(validateQuotaPolicy(JSON.parse(readFileSync(new URL(name, malformed)))), false);
});

test('v1.1 adds only an optional independent invocation limit to v1', () => {
  const previous = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/quota-policy/quota-policy.v1.schema.json', import.meta.url)));
  const current = structuredClone(quotaPolicySchema);
  assert.deepEqual(current.properties.invocations_per_second.type, 'integer');
  assert.equal(current.required.includes('invocations_per_second'), false);
  assert.equal(Object.hasOwn(current.properties.invocations_per_second, 'default'), false);
  delete current.properties.invocations_per_second;
  current.$id = previous.$id;
  assert.deepEqual(current, previous);
  const policy = fixture('v1.1-limited-invocations');
  assert.deepEqual([policy.invocations_per_second, policy.slots.total,
    policy.websocket.connections, policy.websocket.messages_per_minute], [37, 20, 100, 10000]);
  assert.equal(validateQuotaPolicy(policy), true);
});
