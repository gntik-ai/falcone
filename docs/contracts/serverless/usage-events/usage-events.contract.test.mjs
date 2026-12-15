import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Ajv2020 from 'ajv/dist/2020.js';

const require = createRequire(import.meta.url);
const addFormats = createRequire(require.resolve('ajv'))('ajv-formats');
const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strictRequired: false });
addFormats(ajv, { mode: 'full' });
const validate = ajv.compile(read('./ctr-usage-events.v1.schema.json'));
const fixtures = read('./fixtures.json');
const expected = read('./expected-totals.json');
const ms = Date.parse;
const fail = message => { throw new Error(message); };
const canonical = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
const scope = event => JSON.stringify([event.tenant_id, event.workspace_id, event.pod_uid]);

// Half-open intervals are clipped before merging; touching intervals share no time.
function union(intervals, start, end) {
  const clipped = intervals.map(([a, b]) => [Math.max(a, start), Math.min(b, end)])
    .filter(([a, b]) => a < b).sort(([a], [b]) => a - b);
  let total = 0;
  let cursor = start;
  for (const [a, b] of clipped) {
    total += Math.max(0, b - Math.max(a, cursor));
    cursor = Math.max(cursor, b);
  }
  return total;
}

// This reference fold is contract evidence only, not a production aggregator.
function fold(input) {
  const unique = new Map();
  // Detect delivery conflicts before validation or calculation; never expose partial totals.
  for (const event of input.events) {
    if (event.event_id && unique.has(event.event_id)) {
      if (canonical(unique.get(event.event_id)) !== canonical(event)) fail(`conflicting event_id ${event.event_id}`);
    } else unique.set(event.event_id || Symbol(), event);
  }
  const events = [...unique.values()];
  for (const event of events) {
    if (!validate(event)) fail(ajv.errorsText(validate.errors));
  }
  const pods = new Map();
  for (const event of events.filter(e => e.unit === 'oci.pod_seconds')) {
    const key = scope(event);
    if (pods.has(key)) fail(`duplicate pod ${event.pod_uid}`);
    const start = ms(event.ready_at);
    const end = ms(event.terminated_at);
    if (end < start) fail(`pod interval ${event.pod_uid}`);
    pods.set(key, { event, start, end, intervals: [] });
  }
  const attempts = new Map();
  for (const attempt of input.attempts) {
    if (attempts.has(attempt.attempt_id)) fail(`duplicate attempt ${attempt.attempt_id}`);
    const candidates = [...pods.values()].filter(p => p.event.pod_uid === attempt.pod_uid);
    if (candidates.length !== 1) fail(`missing or ambiguous pod ${attempt.pod_uid}`);
    const start = ms(attempt.started_at);
    const end = ms(attempt.ended_at);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) fail(`attempt interval ${attempt.attempt_id}`);
    candidates[0].intervals.push([start, end]);
    attempts.set(attempt.attempt_id, { attempt, pod: candidates[0] });
  }
  // Resolve references before arithmetic so missing IDs are always reported.
  for (const event of events.filter(e => e.unit.startsWith('oci.') && e.unit !== 'oci.image_storage_byte_seconds')) {
    const pod = pods.get(scope(event));
    if (!pod) fail(`missing pod ${event.pod_uid}`);
    if (event.unit === 'oci.cold_start') {
      const found = attempts.get(event.attempt_id);
      if (!found || found.pod !== pod) fail(`missing or cross-pod attempt ${event.attempt_id}`);
    }
  }
  const totals = { pod_seconds: 0, idle_warm_seconds: 0, cold_start: 0, image_storage_byte_seconds: 0 };
  const diagnostics = {};
  for (const [key, pod] of pods) {
    const pod_ms = pod.end - pod.start;
    const busy_ms = union(pod.intervals, pod.start, pod.end);
    diagnostics[key] = { pod_ms, busy_ms, idle_ms: pod_ms - busy_ms };
  }
  const images = new Map();
  const idlePods = new Set();
  const coldAttempts = new Set();
  for (const event of events) {
    const unit = event.unit.replace(/^oci\./, '');
    if (!event.unit.startsWith('oci.')) continue;
    let quantity;
    if (unit === 'image_storage_byte_seconds') {
      const start = ms(event.window_start);
      const end = ms(event.window_end);
      if (start % 3600000 || end - start !== 3600000) fail('image window must be one UTC hour');
      const a = ms(event.retained_at);
      const b = ms(event.released_at);
      if (a < start || b > end || a > b) fail('image retention outside window');
      const key = JSON.stringify([event.tenant_id, event.digest, event.window_start]);
      const group = images.get(key) || { bytes: event.image_bytes, intervals: [], start, end };
      if (group.bytes !== event.image_bytes) fail(`image bytes conflict ${event.digest}`);
      group.intervals.push([a, b]);
      images.set(key, group);
      quantity = Number(BigInt(event.image_bytes) * BigInt(b - a) / 1000n);
    } else {
      const key = scope(event);
      const pod = pods.get(key);
      if (!pod) fail(`missing pod ${event.pod_uid}`);
      if (unit === 'cold_start') {
        const found = attempts.get(event.attempt_id);
        if (!found || found.pod !== pod) fail(`missing or cross-pod attempt ${event.attempt_id}`);
        if (coldAttempts.has(event.attempt_id)) fail(`duplicate cold start ${event.attempt_id}`);
        coldAttempts.add(event.attempt_id);
        quantity = 1;
      } else if (unit === 'pod_seconds') quantity = Math.floor(diagnostics[key].pod_ms / 1000);
      else {
        if (idlePods.has(key)) fail(`duplicate idle pod ${event.pod_uid}`);
        idlePods.add(key);
        quantity = Math.floor(diagnostics[key].idle_ms / 1000);
      }
      totals[unit] += quantity;
    }
    if (event.quantity !== quantity) fail(`wrong quantity ${event.event_id}`);
  }
  for (const group of images.values()) {
    totals.image_storage_byte_seconds += Number(BigInt(group.bytes) * BigInt(union(group.intervals, group.start, group.end)) / 1000n);
  }
  if (input.expected && canonical(input.expected) !== canonical(totals)) fail('incorrect aggregate totals');
  return { totals, diagnostics };
}

for (const [name, event] of Object.entries(fixtures.valid)) {
  test(`usage-events.contract.test.mjs: ${name}`, () => assert.equal(validate(event), true, ajv.errorsText(validate.errors)));
}
for (const [name, event] of Object.entries(fixtures.invalid)) {
  test(`usage-events.contract.test.mjs: ${name}`, () => {
    assert.equal(validate(event), false);
    if (['oci-missing-mode', 'oci-mode-wasm', 'wasm-mode-native'].includes(name)) {
      assert.ok(validate.errors.some(e => `${e.instancePath}/${e.params.missingProperty || ''}`.includes('runtime_mode')));
    }
  });
}
for (const [name, input] of Object.entries(fixtures.sets)) {
  test(`usage-events.contract.test.mjs: ${name}`, () => {
    const result = fold(input);
    assert.deepEqual(result.totals, expected[name === 'dup-identical' ? 'base-600s' : name]);
    for (const pod of Object.values(result.diagnostics)) assert.equal(pod.busy_ms + pod.idle_ms, pod.pod_ms);
    if (name === 'overlap') {
      assert.deepEqual(Object.values(result.diagnostics), [{ pod_ms: 10500, busy_ms: 3750, idle_ms: 6750 }]);
    }
  });
}
for (const [name, fixture] of Object.entries(fixtures.reject)) {
  test(`usage-events.contract.test.mjs: ${name}`, () => {
    let result;
    assert.throws(() => { result = fold(fixture.set); }, error => error.message.includes(fixture.error));
    assert.equal(result, undefined, 'rejection returns no totals');
  });
}

test('usage-events.contract.test.mjs: interval clipping and empty intervals', () => {
  assert.equal(union([[-1000, 1000], [9000, 12000], [4000, 4000]], 0, 10500), 2500);
  assert.equal(union([], 0, 10500), 0);
});

test('usage-events.contract.test.mjs: image grouping floors once and spans workspaces', () => {
  const image = fixtures.valid['valid-oci-image-storage'];
  const event = (id, tenant, workspace, start, end) => ({
    ...image, event_id: id, tenant_id: tenant, workspace_id: workspace, image_bytes: 1,
    retained_at: `2026-01-01T10:00:0${start}Z`, released_at: `2026-01-01T10:00:0${end}Z`, quantity: 0
  });
  const result = fold({ attempts: [], events: [
    event('first', 'tenant', 'a', '0.000', '0.600'),
    event('second', 'tenant', 'b', '0.600', '1.200'),
    event('third', 'other', 'a', '1.200', '2.100')
  ] });
  assert.equal(result.totals.image_storage_byte_seconds, 1);
});

test('usage-events.contract.test.mjs: duplicate payload equality ignores property order', () => {
  const input = structuredClone(fixtures.sets['base-600s']);
  input.events.push(Object.fromEntries(Object.entries(input.events[0]).reverse()));
  assert.deepEqual(fold(input).totals, expected['base-600s']);
});
