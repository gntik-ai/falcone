import test from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createNativeRunStore } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import assert from 'node:assert/strict';
import { harness, identity, flowId } from '../support/workflow-backend.mjs';

const types = ['manual', 'cron', 'webhook', 'platform_event'];
const publicTypes = ['manual', 'schedule', 'webhook', 'event'];
async function seed(h, count) {
  const rows = [];
  for (let index = 0; index < count; index++) {
    const executionId = `execution-${index}`;
    const row = { ...identity, executionId, flowId, runId: `run-${index}`, version: index % 3 + 1,
      triggerType: types[index % 4], startedActor: `principal-${index % 4}`,
      startedAt: new Date(Date.UTC(2026, 11, 25, 0, index)).toISOString(), outcome: index % 2 ? 'failed' : 'succeeded' };
    h.runStore.set(executionId, row);
    await h.locator.record(identity, executionId, { backend: 'native', flowId });
    rows.unshift(row);
  }
  return rows;
}
function engine(h, rows, calls = []) {
  h.respond(call => {
    const query = new URL(call.path, 'http://engine').searchParams;
    calls.push(query);
    let candidates = rows.filter(row => (!query.has('startedAfter') || Date.parse(row.startedAt) >= Date.parse(query.get('startedAfter')))
      && (!query.has('startedBefore') || Date.parse(row.startedAt) <= Date.parse(query.get('startedBefore')))
      && (!query.has('status') || row.outcome === query.get('status')));
    if (query.has('cursor')) candidates = candidates.slice(candidates.findIndex(row => row.runId === query.get('cursor')) + 1);
    const page = candidates.slice(0, Number(query.get('limit')));
    return { status: 200, body: { runs: page.map(({ runId, startedAt, outcome }) => ({ runId, startedAt, outcome })), ...(page.length < candidates.length ? { nextCursor: page.at(-1).runId } : {}) } };
  });
}

test('native history supports each filter and combined filters with inclusive engine dates', async t => {
  const h = await harness(t);
  const rows = await seed(h, 120);
  const calls = [];
  engine(h, rows, calls);
  const after = rows[100].startedAt, before = rows[10].startedAt;
  const cases = [
    [{ status: 'Completed' }, row => row.outcome === 'succeeded'],
    [{ version: '2' }, row => row.version === 2],
    ...publicTypes.map((startedBy, i) => [{ startedBy }, row => row.triggerType === types[i]]),
    [{ startedAfter: after }, row => row.startedAt >= after],
    [{ startedBefore: before }, row => row.startedAt <= before],
    [{ startedAfter: '2026-12-25T02:19:00+02:00' }, row => Date.parse(row.startedAt) >= Date.parse('2026-12-25T00:19:00Z')],
    [{ version: '2', startedBy: 'manual', status: 'Completed', startedAfter: after, startedBefore: before }, row => row.version === 2 && row.triggerType === 'manual' && row.outcome === 'succeeded' && row.startedAt >= after && row.startedAt <= before],
  ];
  for (const [filters, matches] of cases) {
    const result = await h.request('GET', '?' + new URLSearchParams({ backend: 'native', 'page[size]': '200', ...filters }));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(row => row.executionId), rows.filter(matches).map(row => row.executionId));
    assert.ok(result.body.items.every(row => row.startedActor.startsWith('principal-')));
    if (filters.startedAfter) assert.equal(calls.at(-1).get('startedAfter'), filters.startedAfter);
    if (filters.startedBefore) assert.equal(calls.at(-1).get('startedBefore'), filters.startedBefore);
  }
});

test('native history traverses 1000 runs across versions once despite new arrivals', async t => {
  const h = await harness(t);
  const rows = await seed(h, 1000);
  engine(h, rows);
  const expected = rows.filter(row => row.version === 2).map(row => row.executionId);
  const seen = [];
  let cursor;
  do {
    const result = await h.request('GET', '?' + new URLSearchParams({ backend: 'native', version: '2', 'page[size]': '23', ...(cursor ? { 'page[after]': cursor } : {}) }));
    assert.equal(result.status, 200);
    seen.push(...result.body.items.map(row => row.executionId));
    cursor = result.body.nextPageToken;
    if (cursor) assert.equal(result.body.items.length, 23);
    if (seen.length === 23) {
      const row = { ...rows[0], executionId: 'new-arrival', runId: 'new-arrival', version: 2 };
      h.runStore.set(row.executionId, row);
      await h.locator.record(identity, row.executionId, { backend: 'native', flowId });
      rows.unshift(row);
    }
  } while (cursor);
  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, seen.length);
});

test('native history caps engine reads and resumes an empty filtered page', async t => {
  const h = await harness(t);
  const rows = await seed(h, 1000);
  for (const row of rows) row.version = 1;
  rows[150].version = 2;
  const calls = [];
  engine(h, rows, calls);
  const first = await h.request('GET', '?backend=native&version=2&page[size]=10');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items, []);
  assert.ok(first.body.nextPageToken);
  assert.equal(calls.length, 10);
  const next = await h.request('GET', '?' + new URLSearchParams({ backend: 'native', version: '2', 'page[size]': '10', 'page[after]': first.body.nextPageToken }));
  assert.equal(next.body.items[0].executionId, rows[150].executionId);
  assert.ok(calls.length <= 20);
});

test('native history refuses malformed filters and legacy queries before engine access', async t => {
  const h = await harness(t);
  await seed(h, 1);
  const before = h.calls.length;
  for (const filter of [
    { version: '0' }, { version: '1.2' }, { version: '' }, { startedBy: 'cron' }, { startedBy: 'unknown' },
    { startedAfter: '2026-01-01' }, { startedBefore: 'invalid' }, { startedAfter: '2026-02-31T00:00:00Z' }, { startedBefore: '2026-01-01T24:00:00Z' }, { startedAfter: '2026-01-01T10:00:00' },
    { startedAfter: '2026-01-02T00:00:00Z', startedBefore: '2026-01-01T00:00:00Z' },
    { status: 'bogus' }, { status: '__proto__' }, { startedBy: '__proto__' }, { query: "flowVersion = '1'" }, { query: "StartTime >= '2026-01-01T00:00:00Z'" },
  ]) {
    const result = await h.request('GET', '?' + new URLSearchParams({ backend: 'native', ...filter }));
    assert.equal(result.status, 400, JSON.stringify(filter));
  }
  assert.equal(h.calls.length, before);
  const foreign = await h.native.list({ identity: { ...identity, workspaceId: 'foreign' }, flowId }, [{ executionId: 'execution-0' }]);
  assert.deepEqual(foreign, { items: [] });
  assert.equal(h.calls.length, before);
});

test('PostgreSQL run metadata retains start attribution and scopes history mappings', { skip: !process.env.DATABASE_URL }, async t => {
  const schema = `history_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}`, max: 2 });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const store = createNativeRunStore(pool);
  await store.ensureSchema();
  const row = { ...identity, flowId, runId: 'native-run', version: 3, triggerType: 'webhook', startedActor: 'hook-invoices' };
  await store.set('execution', row);
  assert.equal((await store.get('execution')).startedActor, 'hook-invoices');
  const [listed] = await store.list(identity, flowId);
  assert.equal(listed.startedActor, 'hook-invoices');
  assert.equal(listed.triggerType, 'webhook');
  assert.equal(listed.version, 3);
  assert.deepEqual(await store.list({ ...identity, workspaceId: 'foreign' }, flowId), []);
});
