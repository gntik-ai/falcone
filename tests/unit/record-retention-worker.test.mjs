import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecordRetentionWorker } from '../../apps/control-plane/record-retention-worker.mjs';
import { recordRetentionRemoval, renderMetrics } from '../../apps/control-plane/metrics-registry.mjs';

function fixture(mode = 'report', batch) {
  const visits = [];
  const logs = [];
  const queries = [];
  const pool = { async query(sql, values) {
    queries.push({ sql, values });
    return { rows: ['wa', 'wb'].filter(id => id > values[0]).slice(0, 1)
      .map(id => ({ id, tenant_id: id === 'wa' ? 'ta' : 'tb' })) };
  } };
  const worker = createRecordRetentionWorker({ pool,
    env: { RECORD_RETENTION_DAYS: '7', RECORD_RETENTION_MODE: mode },
    log: line => logs.push(JSON.parse(line)), auditDay: async () => {},
    batches: [async options => {
      visits.push([options.tenantId, options.workspaceId]);
      return batch ? batch(options) : { counts: { fn_activations: 500 }, busy: false };
    }],
  });
  return { worker, visits, logs, queries };
}

test('report visits each workspace once per sweep even when eligible rows remain', async () => {
  const { worker, visits, logs, queries } = fixture();
  for (let i = 0; i < 4; i++) await worker.tick();
  assert.deepEqual(visits, [['ta', 'wa'], ['tb', 'wb'], ['ta', 'wa']]);
  assert.ok(queries.every(query => query.sql.includes('LIMIT 1')));
  assert.deepEqual(logs[0], { event: 'record-retention-round', mode: 'report',
    counts: { fn_activations: 500 }, busy: false, notCovered: ['flow_runs', 'flow_run_calls'] });
  assert.ok(logs.every(log => !JSON.stringify(log).includes('wa')));
});

test('delete serves later tenants despite newly eligible rows on every first-workspace visit', async () => {
  const { worker, visits } = fixture('delete', ({ workspaceId }) => ({
    counts: { fn_activations: workspaceId === 'wa' ? 1 : 0 }, busy: false,
  }));
  for (let i = 0; i < 9; i++) await worker.tick();
  assert.deepEqual(visits, Array.from({ length: 3 }, () => [['ta', 'wa'], ['tb', 'wb']]).flat());
});

test('delete revisits bounded backlog batches on subsequent sweeps until empty', async () => {
  let remaining = 501;
  const counts = [];
  const { worker, visits } = fixture('delete', ({ workspaceId }) => {
    const count = workspaceId === 'wa' ? Math.min(500, remaining) : 0;
    remaining -= count;
    counts.push(count);
    return { counts: { fn_activations: count }, busy: false };
  });
  for (let i = 0; i < 9; i++) await worker.tick();
  assert.deepEqual(visits, Array.from({ length: 3 }, () => [['ta', 'wa'], ['tb', 'wb']]).flat());
  assert.deepEqual(counts, [500, 0, 1, 0, 0, 0]);
  assert.equal(remaining, 0);
});

test('persistent failures advance to later workspaces and retry on the next sweep', async () => {
  const { worker, visits, logs } = fixture('delete', ({ workspaceId }) => {
    if (workspaceId === 'wa') throw Object.assign(new Error('private identifier'), { code: '57014' });
    return { counts: { fn_activations: 0 }, busy: false };
  });
  for (let i = 0; i < 6; i++) await worker.tick();
  assert.deepEqual(visits, [['ta', 'wa'], ['tb', 'wb'], ['ta', 'wa'], ['tb', 'wb']]);
  assert.deepEqual(logs[0], { event: 'record-retention-round', mode: 'delete',
    counts: {}, busy: false, notCovered: ['flow_runs', 'flow_run_calls'], errors: ['57014'] });
  assert.ok(logs.every(log => !JSON.stringify(log).includes('private identifier')));
});

test('a failed batch preserves earlier committed counts and allows later batches', async () => {
  const logs = [];
  const removed = [];
  const worker = createRecordRetentionWorker({
    pool: { query: async () => ({ rows: [{ id: 'wa', tenant_id: 'ta' }] }) },
    env: { RECORD_RETENTION_DAYS: '7', RECORD_RETENTION_MODE: 'delete' },
    auditDay: async () => {}, log: line => logs.push(JSON.parse(line)),
    onRemoved: counts => removed.push(counts),
    batches: [async () => ({ counts: { fn_activations: 3 }, busy: false }),
      async () => { throw new Error('private identifier'); },
      async () => ({ counts: { function_builds: 2 }, busy: false })],
  });
  await worker.tick();
  assert.deepEqual(logs[0].counts, { fn_activations: 3, function_builds: 2 });
  assert.deepEqual(logs[0].errors, ['batch_failed']);
  assert.equal(removed.length, 2);
});

test('overlapping ticks share one round and stop waits for work in progress', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { worker, visits } = fixture('report', async () => {
    await gate;
    return { counts: {}, busy: false };
  });
  const first = worker.tick();
  assert.equal(first, worker.tick());
  let stopped = false;
  const stopping = worker.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  release();
  await stopping;
  assert.equal(visits.length, 1);
});

test('zero retention performs no query or batch work', async () => {
  const worker = createRecordRetentionWorker({
    pool: { query() { assert.fail('database touched'); } },
    env: { RECORD_RETENTION_DAYS: '0' },
    batches: [() => assert.fail('batch invoked')],
  });
  worker.start();
  await worker.tick();
  await worker.stop();
});

test('removal counters count committed delete batches and ignore reports and unbounded labels', async () => {
  const value = () => Number(renderMetrics().match(/falcone_records_removed_total\{table="fn_activations"\} (\d+)/)[1]);
  const before = value();
  const report = fixture();
  await report.worker.tick();
  assert.equal(value(), before);
  const deletion = fixture('delete');
  await deletion.worker.tick();
  assert.equal(value(), before + 500);
  recordRetentionRemoval({ fn_activations: -1, private_identifier: 10, function_builds: NaN });
  assert.equal(value(), before + 500);
  assert.ok(!renderMetrics().includes('private_identifier'));
});
