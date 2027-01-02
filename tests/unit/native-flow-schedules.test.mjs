import { renderMetrics } from '../../apps/control-plane-executor/src/runtime/metrics-registry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import pg from 'pg';
import SwaggerParser from '@apidevtools/swagger-parser';
import Ajv from 'ajv';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { createFlowStore, createFlowExecutor } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createNativeWorkflowBackend, createWorkflowBackend, createNativeRunStore, createBackendLocator } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { createNativeScheduleRunner, createNativeScheduleGateway, createFlowTriggerRegistry, createTriggerStore, wireFlowTriggers } from '../../apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs';
import { httpIdempotencyContext } from '../../packages/internal-contracts/src/http-idempotency.mjs';
import { nextFlowCron, parseFlowCron, flowCatchupMs } from '../../packages/internal-contracts/src/flow-cron.mjs';
import { purgeWorkspace } from '../../apps/control-plane/tenant-store.mjs';
import { assertNativeStepsAvailable } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

const databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const definition = triggers => ({ apiVersion: 'v1.0', name: 'Scheduled flow', nodes: [{ id: 'wait', type: 'wait', duration: 'PT1M' }], triggers });
const cron = (schedule = '* * * * *', options = {}) => ({ kind: 'cron', schedule, options });
const unavailable = () => Object.assign(new Error('Unavailable'), { statusCode: 503 });

async function fixture(t, { poolSize = 4, quotaGate } = {}) {
  const schema = `schedules_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  // Each executor uses the production pool size, including quota, credential and routing writes.
  const pools = [0, 1].map(() => new pg.Pool({ connectionString: databaseUrl, max: poolSize, options: `-c search_path=${schema},public`, connectionTimeoutMillis: 2000 }));
  const identity = { tenantId: schema, workspaceId: 'Beta', actorId: 'operator', roles: ['workspace_admin'] };
  t.after(async () => {
    await Promise.all(pools.map(pool => pool.end()));
    await admin.query('DELETE FROM public.flow_execution_credentials WHERE tenant_id=$1', [schema]);
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  let clock = Date.parse('2026-12-29T00:00:00Z');
  const now = () => clock;
  const engineRuns = new Map(), calls = [], audits = [], delayed = [];
  let mode = 'normal', failAccept = 0, rejectPrepare = null, afterPrepare;
  const keys = generateKeyPairSync('ed25519');
  const store = createFlowStore({ pool: pools[0] });
  await store.ensureSchema();
  const runs = createNativeRunStore(pools[0]), locator = createBackendLocator(pools[0]);
  await runs.ensureSchema(); await locator.ensureSchema();
  const native = createNativeWorkflowBackend({ baseUrl: 'http://127.0.0.1:1234', issuer: 'falcone', audience: 'workflow', caller: 'falcone', keyId: 'test',
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), runStore: runs, now,
    fetchImpl: async (url, request) => {
      const path = new URL(url).pathname, body = request.body ? JSON.parse(request.body) : null;
      calls.push({ path, body });
      const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });
      if (path === '/definitions' && mode === 'definition-passing') return reply({}, 503);
      if (path === '/definitions') return reply({ flowRef: body.flowRef ?? body.flowId, compiledPlanHash: `sha256:${'a'.repeat(64)}` });
      if (path === '/runs' && request.method === 'POST') {
        if (mode === 'open-5xx') return reply({}, 503);
        if (mode === 'never-arrives') throw new Error('Connection lost');
        const existing = engineRuns.get(body.idempotencyKey);
        if (existing) {
          assert.deepEqual(existing.body, body, 'Engine retries must preserve the exact request');
          return reply({ runId: existing.runId, acceptance: 'accepted' });
        }
        if (mode === 'unsupported') return reply({ reason: 'invalid_request' }, 400);
        if (now() >= Date.parse(body.startBefore)) return reply({ reason: 'start_expired' }, 422);
        if (mode === 'passing') return reply({}, 503);
        if (mode === 'accepted-after-timeout') { delayed.push(structuredClone(body)); throw new Error('Caller timed out before engine acceptance'); }
        const row = { body: structuredClone(body), runId: randomUUID(), active: true };
        engineRuns.set(body.idempotencyKey, row);
        if (mode === 'answer-crosses-deadline') clock = Date.parse(body.startBefore) + 1000;
        if (mode === 'accepted-timeout') throw new Error('Caller timed out after acceptance');
        return reply({ runId: row.runId, acceptance: 'accepted' }, 201);
      }
      if (mode === 'status-passing') return reply({}, 503);
      const row = [...engineRuns.values()].find(row => path.includes(row.runId));
      assert.ok(row, `Unknown engine path ${path}`);
      if (path.endsWith('/cancel')) {
        if (!row.active) return reply({ runId: row.runId, reason: 'already_terminal' }, 409);
        row.active = false;
        if (mode === 'cancel-timeout') throw new Error('Cancellation acknowledgement lost');
        return reply({ runId: row.runId });
      }
      return reply({ runId: row.runId, acceptance: 'accepted', executionStatus: row.active ? 'running' : 'terminal', terminalOutcome: row.active ? 'none' : 'succeeded', ...(row.active ? {} : { output: {} }) });
    },
  });
  const backend = createWorkflowBackend({ nativeAlpha: true, temporalAvailable: false, native, locator, cohort: () => false });
  const executor = createFlowExecutor({ store, now, quotaGate, auditSink: event => audits.push(event), logger: { error() {} } });
  const errors = [];
  const runner = pool => createNativeScheduleRunner({ pool, now,
    prepare: async params => {
      if (rejectPrepare) throw rejectPrepare;
      const prepared = await executor.prepareScheduledStart(params, backend);
      await afterPrepare?.();
      return prepared;
    },
    send: prepared => backend.sendScheduledStart(prepared),
    accept: async (prepared, receipt) => {
      if (failAccept-- > 0) { await native.recordStart(prepared, receipt); throw unavailable(); }
      await executor.acceptScheduledStart(prepared, receipt, backend);
    },
    status: (prepared, receipt) => backend.scheduledStatus(prepared, receipt),
    cancel: (prepared, receipt) => backend.scheduledCancel(prepared, receipt),
    logger: { error(...args) { errors.push(args); } },
  });
  const runners = pools.map(runner);
  const gateway = createNativeScheduleGateway({ pool: pools[0], runner: runners[0], now });
  executor.setTriggerRegistry(createFlowTriggerRegistry({ nativeScheduleGateway: gateway }));
  async function publish(flowId = 'flow', triggers = [cron()]) {
    if (!await store.getDefinition({ ...identity, flowId })) await store.createDefinition({ ...identity, flowId, name: flowId, definition: definition(triggers) });
    return store.withMutationAudit(tx => tx.insertVersion({ ...identity, flowId, definition: definition(triggers), nativeScheduling: true, scheduleNow: now() }), () => ({ eventId: randomUUID() }));
  }
  async function due(flowId = 'flow', planned = '2026-12-29T00:01:00Z') {
    await pools[0].query('UPDATE flow_schedules SET next_run_at=$2 WHERE flow_id=$1', [flowId, planned]);
  }
  const tick = async () => { await Promise.all(runners.map(runner => runner.tick())); assert.deepEqual(errors, []); };
  return { pools, store, executor, backend, runners, gateway, identity, publish, due, tick, engineRuns, calls, audits,
    now, at: value => { clock = Date.parse(value); }, mode: value => { mode = value; }, failAccept: n => { failAccept = n; },
    rejectPrepare: value => { rejectPrepare = value; }, afterPrepare: value => { afterPrepare = value; },
    acceptDelayed: () => {
      for (const body of delayed.splice(0)) if (now() < Date.parse(body.startBefore)) engineRuns.set(body.idempotencyKey, { body, runId: randomUUID(), active: true });
    },
    finish: () => { for (const row of engineRuns.values()) row.active = false; },
    outcomes: async () => (await pools[0].query('SELECT * FROM flow_schedule_occurrences ORDER BY planned_at,flow_id')).rows,
  };
}

test('Native cron validates minute fields, time zones, catchup bounds and overlap', () => {
  for (const value of ['* * * * * *', '60 * * * *', '*/0 * * * *', '3-1 * * * *', 'hello * * * *']) assert.throws(() => parseFlowCron(value));
  assert.throws(() => parseFlowCron('* * * * *', 'Mars/Olympus'));
  assert.throws(() => parseFlowCron('* * * * *', '+01:00'));
  assert.equal(flowCatchupMs(), 60000); assert.equal(flowCatchupMs('1h'), 3600000); assert.equal(flowCatchupMs('1.5ms'), 1);
  for (const value of ['2h', '0m', '-1m', 'forever']) assert.throws(() => flowCatchupMs(value));
  for (const overlap of ['allow', 'buffer', 'cancel_other']) assert.throws(() => assertNativeStepsAvailable(definition([cron('* * * * *', { overlap })])), /only options.overlap "skip"/);
});

test('Native cron coalesces missing civil minutes and runs repeated civil minutes once', () => {
  assert.equal(nextFlowCron('30 2 * * *', 'Europe/Madrid', '2027-03-28T00:59:00Z').toISOString(), '2027-03-28T01:00:00.000Z');
  assert.equal(nextFlowCron('30 2 * * *', 'Europe/Madrid', '2027-10-31T00:00:00Z').toISOString(), '2027-10-31T00:30:00.000Z');
  assert.equal(nextFlowCron('30 2 * * *', 'Europe/Madrid', '2027-10-31T00:30:00Z').toISOString(), '2027-11-01T01:30:00.000Z');
});

test('Publishing persists default pause state before startup migrations run again', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.publish('active');
  await f.publish('paused');
  await f.gateway.pauseSchedule({ scheduleId: `${f.identity.tenantId}:Beta:paused` });
  const snapshot = async () => (await f.pools[0].query('SELECT * FROM flow_trigger_pause_state ORDER BY flow_id')).rows;
  const before = await snapshot();
  assert.deepEqual(before.map(row => [row.flow_id, row.paused]), [['active', false], ['paused', true]]);
  await f.store.ensureSchema();
  assert.deepEqual(await snapshot(), before, 'startup does not backfill rows for current publications');
  await f.publish('paused');
  assert.deepEqual(await snapshot(), before, 'republishing preserves the explicit pause');
});

test('Event publication persists pause state before startup backfill and preserves explicit pauses', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const store = createTriggerStore({ pool: f.pools[0] });
  const registration = { ...f.identity, flowId: 'event', version: 1, triggerId: 'event:orders',
    triggerType: 'platform_event', triggerDef: { kind: 'platform-event', topic: 'orders' } };
  await store.upsertRegistration(registration);
  const snapshot = async () => (await f.pools[0].query('SELECT * FROM flow_trigger_pause_state ORDER BY flow_id')).rows;
  const before = await snapshot();
  assert.deepEqual(before.map(row => [row.flow_id, row.paused]), [['event', false]]);
  await store.ensureSchema();
  assert.deepEqual(await snapshot(), before);
  await store.pauseEvents({ ...f.identity, flowId: 'event', paused: true });
  await store.upsertRegistration({ ...registration, version: 2 });
  assert.equal((await snapshot())[0].paused, true);
  assert.equal((await store.listEventRegistrations({ ...f.identity, flowId: 'event' }))[0].paused, true);
});

test('Two PostgreSQL runners start six due flows once and bind credentials and cron audit', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  for (let i = 0; i < 6; i++) { await f.publish(`flow${i}`); await f.due(`flow${i}`); }
  f.at('2026-12-29T00:01:00Z'); await f.tick();
  assert.equal(f.engineRuns.size, 6);
  assert.equal((await f.outcomes()).filter(row => row.result === 'started').length, 6);
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_native_runs')).rows[0].count, '6');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_native_runs WHERE started_actor IN (SELECT trigger_id FROM flow_schedules)')).rows[0].count, '6');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM public.flow_execution_credentials WHERE tenant_id=$1 AND run_id IS NOT NULL', [f.identity.tenantId])).rows[0].count, '6');
  assert.equal(new Set(f.audits.map(event => event.eventId)).size, 6); assert.ok(f.audits.every(event => event.triggerType === 'cron'));
  f.at('2026-12-29T00:02:00Z'); await f.tick();
  assert.equal(f.engineRuns.size, 6);
  assert.equal((await f.outcomes()).filter(row => row.result === 'skipped').length, 6);
  f.finish(); f.at('2026-12-29T00:03:00Z'); await f.tick(); assert.equal(f.engineRuns.size, 12);
});

test('Engine acceptance survives timeout and restart after the next planned time', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due();
  f.mode('accepted-timeout'); f.at('2026-12-29T00:01:00Z'); await f.runners[0].tick();
  assert.equal(f.engineRuns.size, 1);
  f.at('2026-12-29T00:02:01Z'); f.mode('normal'); await f.runners[1].tick();
  assert.equal(f.engineRuns.size, 1);
  assert.deepEqual((await f.outcomes()).map(row => row.result), ['started', 'skipped']);
  const credentials = await f.pools[0].query('SELECT run_id FROM public.flow_execution_credentials WHERE tenant_id=$1 AND run_id IS NOT NULL', [f.identity.tenantId]);
  assert.equal(credentials.rows.length, 1); assert.equal(credentials.rows[0].run_id, [...f.engineRuns.values()][0].runId);
  const schedule = await f.gateway.describeSchedule({ scheduleId: `${f.identity.tenantId}:Beta:flow` });
  assert.equal(schedule.lastRunId, credentials.rows[0].run_id); assert.equal(schedule.lastResult, 'skipped');
});

test('Crash between native mapping and credential binding is replayable', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.failAccept(1);
  f.at('2026-12-29T00:01:00Z'); await f.runners[0].tick(); await f.runners[1].tick();
  assert.equal(f.engineRuns.size, 1); assert.equal((await f.outcomes())[0].result, 'started');
  assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_backend_locators')).rows[0].count, '1');
});

test('Passing failures expire even when the next planned time is days away', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('0 0 * * 1', { catchupWindow: '1m' })]);
  await f.due('flow', '2026-12-28T00:00:00Z'); f.at('2026-12-28T00:00:00Z'); f.mode('passing'); await f.tick();
  assert.ok((await f.pools[0].query('SELECT pending FROM flow_schedule_state')).rows[0].pending.prepared.body.startBefore);
  f.at('2026-12-28T00:01:01Z'); await f.tick();
  assert.equal((await f.outcomes())[0].result, 'missed'); assert.equal(f.engineRuns.size, 0);
  f.at('2026-12-29T00:00:00Z'); f.mode('normal'); await f.tick(); assert.equal(f.engineRuns.size, 0);
});

test('A request that never reached the engine is settled as missed', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.mode('never-arrives');
  f.at('2026-12-29T00:01:00Z'); await f.tick();
  f.at('2026-12-29T00:02:01Z'); f.mode('normal'); await f.tick();
  assert.equal(f.engineRuns.size, 1); assert.deepEqual((await f.outcomes()).map(row => row.result), ['missed', 'started']);
});

test('Outage runs only the latest time within catchupWindow and records earlier times', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('* * * * *', { catchupWindow: '5m' })]); await f.due();
  f.at('2026-12-29T00:05:20Z'); await f.tick();
  assert.equal(f.engineRuns.size, 1);
  assert.deepEqual((await f.outcomes()).map(row => row.result), ['missed', 'missed', 'missed', 'missed', 'started']);
});

test('Lasting engine refusal is recorded and the next time is still attempted', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.mode('unsupported'); f.at('2026-12-29T00:01:00Z'); await f.tick();
  assert.equal((await f.outcomes())[0].result, 'INVALID_WORKFLOW_REQUEST');
  f.mode('normal'); f.at('2026-12-29T00:02:00Z'); await f.tick(); assert.equal(f.engineRuns.size, 1);
});

test('Changed expression preserves active flow overlap and delayed old sync cannot restore triggers', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); await f.tick();
  await f.publish('flow', [cron('*/2 * * * *')]); await f.due('flow', '2026-12-29T00:02:00Z');
  f.at('2026-12-29T00:02:00Z'); await f.tick(); assert.equal(f.engineRuns.size, 1); assert.equal((await f.outcomes()).at(-1).result, 'skipped');
  assert.equal((await f.gateway.describeSchedule({ scheduleId: `${f.identity.tenantId}:Beta:flow` })).lastRunId, [...f.engineRuns.values()][0].runId);
  await f.publish('flow', []);
  const registry = createFlowTriggerRegistry({ nativeScheduleGateway: f.gateway });
  await registry.registerTriggers('flow', 2, [cron('*/2 * * * *')], f.identity);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedules')).rowCount, 0);
});

test('Publish commit contains added, changed and removed schedules without a registry callback', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.publish(); assert.equal((await f.pools[1].query('SELECT version FROM flow_schedules')).rows[0].version, 1);
  await f.publish('flow', [cron('*/5 * * * *')]); assert.equal((await f.pools[1].query('SELECT cron,version FROM flow_schedules')).rows[0].cron, '*/5 * * * *');
  await f.publish('flow', []); assert.equal((await f.pools[1].query('SELECT * FROM flow_schedules')).rowCount, 0);
});

test('Preparation crossing the deadline never creates a late run', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:59Z');
  f.afterPrepare(() => f.at('2026-12-29T00:02:00Z')); await f.tick();
  // The runner considers the latest minute; the first minute cannot start late.
  assert.equal((await f.outcomes())[0].result, 'missed');
  assert.ok([...f.engineRuns.values()].every(row => !row.body.idempotencyKey.includes('00:01:00')));
});

test('Pause defers an open start until engine expiry; resume excludes paused times', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); f.mode('passing'); await f.tick();
  const scheduleId = `${f.identity.tenantId}:Beta:flow`;
  await f.gateway.pauseSchedule({ scheduleId }); const count = f.calls.length;
  f.at('2026-12-29T00:01:30Z'); await f.tick(); assert.equal(f.calls.length, count);
  f.at('2026-12-29T00:05:30Z'); f.mode('normal'); await f.tick();
  assert.equal((await f.outcomes())[0].result, 'missed');
  const resumed = await f.gateway.unpauseSchedule({ scheduleId });
  assert.equal(resumed.info.nextActionTimes.length, 5); assert.equal(resumed.info.nextActionTimes[0].toISOString(), '2026-12-29T00:06:00.000Z');
  assert.equal(f.engineRuns.size, 0);
});

test('Deleting a flow with an uncertain accepted start cancels it after replay, including interrupted cleanup', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); f.mode('accepted-timeout'); await f.runners[0].tick();
  await f.store.withMutationAudit(tx => tx.deleteDefinition({ ...f.identity, flowId: 'flow' }), () => ({ eventId: randomUUID() }));
  const before = f.calls.length; f.mode('normal'); f.at('2026-12-29T00:01:30Z'); await f.tick(); assert.equal(f.calls.length, before);
  f.mode('cancel-timeout'); f.at('2026-12-29T00:02:01Z'); await f.runners[1].tick();
  assert.ok((await f.pools[0].query('SELECT active FROM flow_schedule_state')).rows[0].active);
  f.mode('normal'); await f.runners[1].tick();
  assert.equal((await f.pools[0].query('SELECT active FROM flow_schedule_state')).rows[0].active, null);
  assert.equal([...f.engineRuns.values()].filter(row => row.active).length, 0);
});

test('Native schedule routes and RLS isolate tenants and workspaces', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); await f.tick();
  for (const identity of [{ ...f.identity, tenantId: 'other' }, { ...f.identity, workspaceId: 'other' }]) {
    for (const operation of ['get_schedule', 'pause_schedule', 'resume_schedule', 'trigger_schedule']) await assert.rejects(f.executor.executeFlows({ identity, flowId: 'flow', operation }), error => error.statusCode === 404);
    assert.deepEqual(await f.executor.executeFlows({ identity, operation: 'list_schedules' }), { items: [] });
  }
  const role = `schedule_reader_${randomUUID().replaceAll('-', '')}`;
  await f.pools[0].query(`CREATE ROLE ${role}`);
  // Drop role before pool teardown by explicitly cleaning up in the finally block.
  try {
    await f.pools[0].query(`GRANT USAGE ON SCHEMA ${f.identity.tenantId} TO ${role}`);
    for (const table of ['flow_schedules', 'flow_schedule_state', 'flow_schedule_occurrences']) {
      await f.pools[0].query(`GRANT SELECT,UPDATE,DELETE ON ${table} TO ${role}`);
      const client = await f.pools[0].connect();
      try {
        await client.query('BEGIN'); await client.query(`SET LOCAL ROLE ${role}`);
        await client.query("SELECT set_config('app.tenant_id','other',true),set_config('app.workspace_id','Beta',true)");
        assert.equal((await client.query(`SELECT * FROM ${table}`)).rowCount, 0);
        assert.equal((await client.query(`DELETE FROM ${table}`)).rowCount, 0);
        await client.query('ROLLBACK');
      } finally { client.release(); }
    }
  } finally { await f.pools[0].query(`DROP OWNED BY ${role}`); await f.pools[0].query(`DROP ROLE ${role}`); }
  const result = await f.executor.executeFlows({ identity: f.identity, operation: 'get_schedule', flowId: 'flow' });
  assert.equal(result.nextActionTimes.length, 5); assert.equal(result.lastResult, 'started');
});

test('Engine accepts after the caller timeout and returns that run after the deadline', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); f.mode('accepted-after-timeout');
  await f.runners[0].tick(); assert.equal(f.engineRuns.size, 0);
  f.at('2026-12-29T00:01:30Z'); f.acceptDelayed(); assert.equal(f.engineRuns.size, 1);
  f.at('2026-12-29T00:02:01Z'); f.mode('normal'); await f.tick();
  assert.equal(f.engineRuns.size, 1); assert.equal((await f.outcomes())[0].result, 'started');
});

test('A successful answer crossing startBefore is bound rather than guessed missed', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); f.mode('answer-crosses-deadline');
  await f.runners[0].tick(); assert.equal(f.engineRuns.size, 1); assert.equal((await f.outcomes())[0].result, 'started');
  f.mode('normal'); await f.tick(); assert.equal(f.engineRuns.size, 1);
});

test('An unresolved start stays suspended after pause and immediate resume', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); f.mode('passing'); await f.tick();
  const scheduleId = `${f.identity.tenantId}:Beta:flow`;
  await f.gateway.pauseSchedule({ scheduleId }); await f.gateway.unpauseSchedule({ scheduleId });
  f.mode('normal'); f.at('2026-12-29T00:01:30Z'); await f.tick(); assert.equal(f.engineRuns.size, 0);
  f.at('2026-12-29T00:02:01Z'); await f.tick(); assert.equal((await f.outcomes())[0].result, 'missed');
});

test('A lasting preparation refusal advances while a quota failure expires without a start', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('0 0 * * 1')]); await f.due('flow', '2026-12-28T00:00:00Z');
  f.at('2026-12-28T00:00:00Z'); f.rejectPrepare(Object.assign(new Error('Quota'), { code: 'QUOTA_EXCEEDED', statusCode: 429 })); await f.tick();
  f.at('2026-12-28T00:01:01Z'); await f.tick(); assert.equal((await f.outcomes())[0].result, 'missed');
  f.rejectPrepare(Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', statusCode: 403 }));
  await f.due('flow', '2027-01-04T00:00:00Z'); f.at('2027-01-04T00:00:00Z'); await f.tick();
  assert.equal((await f.outcomes()).at(-1).result, 'FORBIDDEN');
  f.rejectPrepare(null); await f.tick(); assert.equal(f.engineRuns.size, 0);
});

test('Ad hoc trigger works while paused and binds through the same persistent start path', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.executor.executeFlows({ operation: 'pause_schedule', identity: f.identity, flowId: 'flow' });
  let completed = 0;
  const result = await httpIdempotencyContext.run({ complete: async () => { completed++; } },
    () => f.executor.executeFlows({ operation: 'trigger_schedule', identity: f.identity, flowId: 'flow' }));
  assert.equal(completed, 0, 'The schedule route must retain its own HTTP acknowledgement');
  assert.equal(result.status, 'triggered'); assert.equal(f.engineRuns.size, 1);
  assert.equal((await f.outcomes())[0].result, 'started');
  assert.equal((await f.executor.executeFlows({ operation: 'get_schedule', identity: f.identity, flowId: 'flow' })).paused, true);
});

test('Boot reconciles existing published cron without replaying an older version', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.pools[0].query('DELETE FROM flow_schedules'); await f.runners[1].reconcilePublished();
  assert.equal((await f.pools[0].query('SELECT version FROM flow_schedules')).rows[0].version, 1);
  await f.publish('flow', []); await f.runners[0].reconcilePublished();
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedules')).rowCount, 0);
});

test('Native storage keeps one row per cron trigger and preserves pause on expression replacement', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.publish('flow', [cron('* * * * *'), cron('* * * * *', { timezone: 'Europe/Madrid' })]);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedules')).rowCount, 2);
  await f.executor.executeFlows({ operation: 'pause_schedule', identity: f.identity, flowId: 'flow' });
  await f.publish('flow', [cron('*/2 * * * *')]);
  const row = (await f.pools[0].query('SELECT * FROM flow_schedules')).rows[0];
  assert.equal(row.paused, true); assert.equal(row.version, 2);
});

test('Native scheduling never needs a second connection while holding a transaction', { skip: !databaseUrl }, async t => {
  const f = await fixture(t, { poolSize: 1 }); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z');
  await f.tick(); assert.equal(f.engineRuns.size, 1);
});

test('Scheduled admission enforces the manual start quota gate before minting credentials', { skip: !databaseUrl }, async t => {
  let denied = true; const dimensions = [];
  const f = await fixture(t, { quotaGate: { enforce(dimension) {
    dimensions.push(dimension);
    if (denied) throw Object.assign(new Error('Quota exceeded'), { statusCode: 429, code: 'QUOTA_EXCEEDED' });
  } } });
  await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); await f.tick();
  assert.equal(f.engineRuns.size, 0); assert.ok(dimensions.includes('flow_starts_per_minute'));
  assert.equal((await f.pools[0].query('SELECT count(*) FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId])).rows[0].count, '0');
  denied = false; f.at('2026-12-29T00:01:10Z'); await f.tick(); assert.equal(f.engineRuns.size, 1);
});

test('Native HTTP schedule routes work for a role allowed to start flows and hide foreign schedules', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.pools[0].query('CREATE TABLE workspace_topics (id text, tenant_id text, workspace_id text, topic_name text, physical_topic_name text)');
  await f.pools[0].query('INSERT INTO workspace_topics VALUES ($1,$2,$3,$4,$5)', ['orders', f.identity.tenantId, 'Beta', 'orders', 'evt.Beta.orders']);
  await f.publish('flow', [cron(), { kind: 'platform-event', topic: 'orders', filter: { status: 'paid' } }]);
  const documents = await Promise.all(['families/flows.openapi.json', 'control-plane.openapi.json'].map(path => SwaggerParser.dereference(`apps/control-plane-executor/openapi/${path}`)));
  const validateResponse = (name, body) => {
    for (const document of documents) {
      const schema = name === 'list' ? document.paths['/v1/flows/workspaces/{workspaceId}/flows'].get.responses['200'].content['application/json'].schema : document.components.schemas[name];
      const validate = new Ajv({ strict: false, validateFormats: false, allErrors: true }).compile(schema);
      assert.equal(validate(body), true, JSON.stringify(validate.errors));
    }
    return body;
  };
  const server = createControlPlaneServer({ registry: {}, flowExecutor: f.executor, workflowBackend: f.backend,
    jwtVerifier: { verify: async principal => ({ ...f.identity, workspaceIds: ['Beta'], roles: [principal === 'admin' ? 'workspace_admin' : 'tenant_viewer'],
      ...(principal === 'other' ? { tenantId: 'other', workspaceId: 'other' } : {}) }) }, logger: { error() {} } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/v1/flows/workspaces`;
    const request = (method, path, principal = 'viewer', body) => fetch(base + path, { method, headers: { authorization: `Bearer ${principal}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const schedule = '/Beta/flows/flow/schedule';
    let response = await request('GET', '/Beta/schedules'); assert.equal(response.status, 200); assert.equal((await response.json()).items.length, 1);
    response = await request('GET', schedule); assert.equal(response.status, 200); const scheduleBody = validateResponse('ConsoleFlowSchedule', await response.json()); assert.equal(scheduleBody.nextActionTimes.length, 5); assert.deepEqual(scheduleBody.starts.map(start => start.kind), ['cron', 'platform-event']);
    response = await request('POST', schedule + '/pause', 'admin'); assert.equal(response.status, 200); assert.equal((await response.json()).paused, true);
    response = await request('POST', schedule + '/resume', 'admin'); assert.equal(response.status, 200); assert.equal((await response.json()).paused, false);
    response = await request('POST', schedule + '/trigger', 'admin'); assert.equal(response.status, 202); assert.equal(f.engineRuns.size, 1);
    response = await request('GET', '/Beta/flows/flow'); assert.equal(response.status, 200); validateResponse('ConsoleFlowDefinition', await response.json());
    response = await request('PATCH', '/Beta/flows/flow', 'admin', { name: 'Updated name' }); assert.equal(response.status, 200); validateResponse('ConsoleFlowDefinition', await response.json());
    response = await request('GET', '/Beta/flows'); assert.equal(response.status, 200); validateResponse('list', await response.json());
    for (const [method, suffix] of [['GET', ''], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/trigger']]) {
      response = await request(method, '/other/flows/flow/schedule' + suffix, 'other'); assert.equal(response.status, 403);
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('Upgrade backfill never assigns old versions to a later unpublished draft', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.store.withMutationAudit(tx => tx.deleteDefinition({ ...f.identity, flowId: 'flow' }), () => ({ eventId: randomUUID() }));
  await f.store.createDefinition({ ...f.identity, flowId: 'flow', name: 'Unpublished replacement', definition: definition([]) });
  await f.store.ensureSchema(); await f.runners[0].reconcilePublished();
  assert.equal((await f.pools[0].query('SELECT published_version FROM flow_definitions')).rows[0].published_version, null);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedules')).rowCount, 0);
});

test('Native publication cannot leave schedules for a flow deleted before its transaction', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.store.withMutationAudit(tx => tx.insertVersion({ ...f.identity, flowId: 'deleted', definition: definition([cron()]), nativeScheduling: true }), () => ({ eventId: randomUUID() })), error => error.statusCode === 404);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedules')).rowCount, 0);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_versions')).rowCount, 0);
});

test('Native publishing rejects invalid cron options without changing PostgreSQL schedules', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  for (const trigger of [cron('* * * * * *'), cron('* * * * *', { timezone: '+01:00' }), cron('* * * * *', { catchupWindow: '2h' }), cron('* * * * *', { overlap: 'allow' })]) {
    await f.store.updateDefinition({ ...f.identity, flowId: 'flow', changes: { definition: definition([trigger]) } });
    await assert.rejects(f.executor.executeFlows({ identity: f.identity, flowId: 'flow', operation: 'publish_version' }, { workflowBackend: f.backend }), error => error.statusCode === 422 && error.code === 'FLOW_VALIDATION_FAILED');
    assert.equal((await f.pools[0].query('SELECT count(*) FROM flow_versions')).rows[0].count, '1');
    const row = (await f.pools[0].query('SELECT * FROM flow_schedules')).rows[0];
    assert.equal(row.version, 1); assert.equal(row.cron, '* * * * *'); assert.equal(row.timezone, 'UTC');
  }
});


test('Cron day steps intersect wildcard fields and restricted days use OR', () => {
  for (const [expression, expected] of [
    ['0 0 */10 * *', '2026-12-31'], ['0 0 */2 * *', '2026-12-31'],
    ['0 0 */2 * 1', '2027-01-11'], ['0 0 1 * */2', '2027-04-01'],
    ['0 0 1 * 1', '2027-01-01'],
  ]) assert.equal(nextFlowCron(expression, 'UTC', '2026-12-29').toISOString().slice(0, 10), expected);
});

test('Sparse calendar expressions compute five times within one second', () => {
  const start = performance.now();
  for (const cron of ['0 0 29 2 *', '0 0 1 1 *']) {
    let next = new Date('2026-12-29');
    for (let i = 0; i < 5; i++) next = nextFlowCron(cron, 'Europe/Madrid', next);
  }
  assert.ok(performance.now() - start < 1000);
});

test('Boot isolates invalid legacy flows and retries them beside a valid schedule', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('valid'); await f.publish('legacy');
  await f.pools[0].query(`UPDATE flow_versions SET definition_json=jsonb_set(definition_json,'{triggers}', $1::jsonb) WHERE flow_id='legacy'`, [JSON.stringify([cron('0 * * * * *')])]);
  await f.pools[0].query("UPDATE flow_definitions SET tenant_id='legacy-tenant' WHERE flow_id='legacy'");
  await f.pools[0].query("UPDATE flow_versions SET tenant_id='legacy-tenant' WHERE flow_id='legacy'");
  await f.pools[0].query('DELETE FROM flow_schedules');
  await f.runners[0].reconcilePublished();
  assert.equal(f.runners[0].reconciliationErrors.size, 1);
  assert.equal((await f.pools[0].query('SELECT flow_id FROM flow_schedules')).rows[0].flow_id, 'valid');
  f.at('2026-12-29T00:01:00Z'); await f.runners[0].tick(); assert.equal(f.engineRuns.size, 1);
  await f.pools[0].query(`UPDATE flow_versions SET definition_json=jsonb_set(definition_json,'{triggers}', $1::jsonb) WHERE flow_id='legacy'`, [JSON.stringify([cron()])]);
  await f.runners[0].reconcilePublished(); assert.equal(f.runners[0].reconciliationErrors.size, 0);
});

test('Unknown previous run status retries a due time rather than skipping it', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('0 0 * * *', { catchupWindow: '1h' })]);
  await f.due('flow', '2026-12-30T00:00:00Z'); f.at('2026-12-30T00:00:00Z'); await f.tick(); f.finish();
  f.at('2026-12-31T00:00:00Z'); f.mode('status-passing'); await f.runners[0].tick();
  assert.equal((await f.outcomes()).length, 1);
  f.at('2026-12-31T00:00:10Z'); f.mode('normal'); await f.runners[0].tick(); assert.equal(f.engineRuns.size, 2);
});

test('Ad hoc engine refusal is returned to the caller', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); f.mode('unsupported');
  await assert.rejects(f.executor.executeFlows({ operation: 'trigger_schedule', identity: f.identity, flowId: 'flow' }), error => error.code === 'INVALID_WORKFLOW_REQUEST');
});

test('Missing expired credential does not prevent accepted start recovery', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); f.mode('accepted-timeout'); await f.runners[0].tick();
  await f.pools[0].query('DELETE FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId]);
  f.mode('normal'); await f.tick(); assert.equal((await f.outcomes())[0].result, 'started');
});


test('Workspace purge followed by restart cannot recreate schedules and retains run cleanup', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due(); f.at('2026-12-29T00:01:00Z'); f.mode('accepted-timeout'); await f.runners[0].tick();
  await f.pools[0].query('CREATE TABLE workspaces (id text PRIMARY KEY, tenant_id text)');
  await f.pools[0].query('INSERT INTO workspaces VALUES ($1,$2)', [f.identity.workspaceId, f.identity.tenantId]);
  await purgeWorkspace(f.pools[0], f.identity.workspaceId);
  await f.pools[0].query('DELETE FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId]);
  for (const table of ['flow_definitions', 'flow_versions', 'flow_schedules']) assert.equal((await f.pools[0].query(`SELECT * FROM ${table}`)).rowCount, 0);
  assert.ok((await f.pools[0].query('SELECT pending FROM flow_schedule_state')).rows[0].pending);
  await f.runners[1].reconcilePublished(); f.mode('normal'); f.at('2026-12-29T00:02:01Z');
  await f.runners[1].tick(); await f.runners[1].tick();
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedules')).rowCount, 0);
  assert.equal(f.engineRuns.size, 1); assert.ok([...f.engineRuns.values()].every(row => !row.active));
});

test('Unknown status past the catchup deadline records missed and never starts late', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('0 0 * * *', { catchupWindow: '1m' })]);
  await f.due('flow', '2026-12-30T00:00:00Z'); f.at('2026-12-30T00:00:00Z'); await f.tick(); f.finish();
  f.at('2026-12-31T00:02:00Z'); f.mode('status-passing'); await f.runners[0].tick();
  assert.equal((await f.outcomes()).at(-1).result, 'missed');
  f.mode('normal'); await f.runners[0].tick(); assert.equal(f.engineRuns.size, 1);
});


test('Legacy unsupported overlap is reported without installing a skip schedule', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.pools[0].query(`UPDATE flow_versions SET definition_json=jsonb_set(definition_json,'{triggers}', $1::jsonb)`, [JSON.stringify([cron('* * * * *', { overlap: 'allow' })])]);
  await f.runners[0].reconcilePublished();
  assert.match([...f.runners[0].reconciliationErrors.values()][0].message, /only options.overlap "skip"/);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedules')).rowCount, 0);
});

test('Runner keeps serving schedules after discovery failure and retries reconciliation', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due();
  const query = f.pools[0].query.bind(f.pools[0]);
  let fail = true;
  f.pools[0].query = (...args) => {
    if (fail && args[0].startsWith('SELECT d.tenant_id,d.workspace_id,d.flow_id FROM flow_definitions')) {
      fail = false; throw unavailable();
    }
    return query(...args);
  };
  f.at('2026-12-29T00:01:00Z'); await f.runners[0].tick(); assert.equal(f.engineRuns.size, 1);
  assert.ok(await f.gateway.describeSchedule({ scheduleId: `${f.identity.tenantId}:Beta:flow` }));
  await query('DELETE FROM flow_schedules');
  f.at('2026-12-29T01:01:01Z'); await f.runners[0].tick();
  assert.equal((await query('SELECT * FROM flow_schedules')).rowCount, 1);
});


test('An outage with an open start runs the latest time and records earlier times as missed', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('* * * * *', { catchupWindow: '5m' })]); await f.due();
  f.mode('passing'); f.at('2026-12-29T00:01:00Z'); await f.tick();
  f.mode('normal'); f.at('2026-12-29T00:05:20Z'); await f.tick();
  assert.equal(f.engineRuns.size, 1);
  assert.deepEqual((await f.outcomes()).map(row => row.result), ['missed', 'missed', 'missed', 'missed', 'started']);
});

for (const mode of ['never-arrives', 'open-5xx']) {
  test(`Two runners skip every due time while a start has ${mode}`, { skip: !databaseUrl }, async t => {
    const f = await fixture(t); await f.publish(); await f.due();
    f.mode(mode); f.at('2026-12-29T00:01:00Z'); await f.tick();
    const credentialCount = async () => (await f.pools[0].query('SELECT count(*) FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId])).rows[0].count;
    assert.equal(await credentialCount(), '1');
    f.at('2026-12-29T00:02:00Z'); await f.tick();
    f.at('2026-12-29T00:05:20Z'); await f.tick();
    assert.deepEqual((await f.outcomes()).map(row => row.result), ['skipped', 'skipped', 'skipped', 'skipped']);
    assert.equal((await f.pools[0].query('SELECT next_run_at FROM flow_schedules')).rows[0].next_run_at.toISOString(), '2026-12-29T00:06:00.000Z');
    f.mode('normal'); await f.tick();
    assert.equal(f.engineRuns.size, 0);
    assert.equal(await credentialCount(), '1');
    assert.deepEqual((await f.outcomes()).map(row => row.result), ['missed', 'skipped', 'skipped', 'skipped', 'skipped']);
  });
}

for (const [secondCron, initialSkipped, totalSkipped] of [['* * * * *', 1, 7], ['*/2 * * * *', 0, 5]]) {
  test(`An open start skips another trigger with ${secondCron}, including times due in the same pass`, { skip: !databaseUrl }, async t => {
    const f = await fixture(t); await f.publish('flow', [cron('* * * * *', { catchupWindow: '5m' }), cron(secondCron, { catchupWindow: '5m' })]);
    f.mode('never-arrives'); f.at('2026-12-29T00:01:00Z'); await f.tick();
    assert.equal((await f.outcomes()).length, initialSkipped);
    f.at('2026-12-29T00:04:10Z'); await f.tick();
    assert.equal((await f.outcomes()).length, totalSkipped);
    assert.ok((await f.outcomes()).every(row => row.result === 'skipped'));
    assert.ok((await f.pools[0].query('SELECT next_run_at FROM flow_schedules')).rows.every(row => +row.next_run_at > f.now()));
    f.mode('normal'); await f.tick(); assert.equal(f.engineRuns.size, 0);
    assert.equal((await f.outcomes()).filter(row => row.result === 'skipped').length, totalSkipped);
  });
}

test('Preparation failures back off across pods and mint no credentials before definition acceptance', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due();
  f.mode('definition-passing'); f.at('2026-12-29T00:01:00Z');
  for (let second = 0; second < 20; second++) {
    f.at(`2026-12-29T00:01:${String(second).padStart(2, '0')}Z`); await f.tick();
  }
  assert.equal(f.calls.filter(call => call.path === '/definitions').length, 2);
  const count = async () => (await f.pools[0].query('SELECT count(*) FROM public.flow_execution_credentials WHERE tenant_id=$1', [f.identity.tenantId])).rows[0].count;
  assert.equal(await count(), '0');
  f.mode('normal'); f.at('2026-12-29T00:01:20Z'); await f.tick();
  assert.equal(await count(), '1'); assert.equal(f.engineRuns.size, 1);
  await f.tick(); assert.equal(await count(), '1');
});

test('Hourly bounded retention preserves the latest shown run and removes settled deleted flows', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish(); await f.due();
  f.at('2026-12-29T00:01:00Z'); await f.tick(); f.finish();
  f.at('2026-12-29T00:02:00Z'); await f.tick(); f.finish();
  const latest = [...f.engineRuns.values()].at(-1).runId;
  const previous = (await f.outcomes())[0];
  // A quarterly start must survive newer runs of the daily start in the same flow.
  await f.pools[0].query(`INSERT INTO flow_schedule_occurrences
    SELECT (jsonb_populate_record(NULL::flow_schedule_occurrences, to_jsonb(o) ||
      jsonb_build_object('trigger_id','quarterly','run_id','quarterly-run','planned_at','2026-09-01T00:00:00Z'))).*
    FROM flow_schedule_occurrences o WHERE o.run_id=$1`, [previous.run_id]);
  await f.pools[0].query('UPDATE flow_schedules SET paused=true');
  f.at('2027-02-01T00:00:00Z'); await f.tick();
  assert.deepEqual((await f.outcomes()).map(row => row.run_id), ['quarterly-run', latest]);
  await f.pools[0].query('DELETE FROM flow_definitions');
  f.at('2027-02-01T01:00:01Z'); await f.tick();
  assert.equal((await f.outcomes()).length, 0);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedule_state')).rowCount, 0);
});

test('Native trigger wiring consumes events and leaves legacy webhook ingestion disabled', async () => {
  const executor = createFlowExecutor({ logger: { error() {} } });
  let handler;
  const registry = await wireFlowTriggers({ flowExecutor: executor, nativeScheduleGateway: { native: true },
    kafkaConsumerFactory: async () => ({ async subscribe() {}, async run(options) { handler = options.eachMessage; }, async stop() {} }),
  });
  try {
    const registered = await registry.registerTriggers('flow', 1, [{ kind: 'webhook' }, { kind: 'platform-event', topic: 'orders' }], { tenantId: 'tenant', workspaceId: 'workspace' });
    assert.equal(registered.events.length, 1);
    assert.equal(typeof handler, 'function');
    await assert.rejects(executor.executeFlows({ operation: 'webhook_trigger', identity: { tenantId: 'tenant', workspaceId: 'workspace' } }), { statusCode: 501, code: 'TRIGGERS_DISABLED' });
  } finally { await registry.close(); }
});


test('Reconciliation ignores published flows without cron and does not repeat every thirty seconds', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('unscheduled', []); await f.publish();
  await f.runners[0].reconcilePublished();
  assert.equal((await f.pools[0].query("SELECT * FROM flow_schedule_state WHERE flow_id='unscheduled'")).rowCount, 0);
  await f.runners[0].tick();
  let discoveries = 0;
  const query = f.pools[0].query.bind(f.pools[0]);
  f.pools[0].query = (...args) => {
    if (args[0].startsWith('SELECT d.tenant_id,d.workspace_id,d.flow_id FROM flow_definitions')) discoveries++;
    return query(...args);
  };
  f.at('2026-12-29T00:00:31Z'); await f.runners[0].tick();
  assert.equal(discoveries, 0);
});


test('A recovered acceptance that completed during the outage does not skip the latest time', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('* * * * *', { catchupWindow: '5m' })]); await f.due();
  f.mode('accepted-timeout'); f.at('2026-12-29T00:01:00Z'); await f.runners[0].tick();
  assert.ok((await f.pools[0].query('SELECT pending FROM flow_schedule_state')).rows[0].pending);
  f.finish(); f.mode('normal'); f.at('2026-12-29T00:05:20Z'); await f.tick();
  assert.equal(f.engineRuns.size, 2);
  assert.deepEqual((await f.outcomes()).map(row => row.result), ['started', 'missed', 'missed', 'missed', 'started']);
});

test('Retention is bounded per hour and protects deleted flows with open starts', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  await f.pools[0].query(`INSERT INTO flow_schedule_occurrences (tenant_id,workspace_id,flow_id,trigger_id,planned_at,result)
    SELECT $1,'Beta','flow','old', '2026-01-01'::timestamptz + n * interval '1 minute','missed' FROM generate_series(1,1005) n`, [f.identity.tenantId]);
  await f.runners[0].tick();
  assert.equal((await f.outcomes()).length, 5);
  await f.runners[0].tick(); assert.equal((await f.outcomes()).length, 5);
  f.at('2026-12-29T01:00:01Z'); await f.runners[0].tick();
  assert.ok((await f.outcomes()).every(row => row.trigger_id !== 'old'));
  assert.equal((await f.outcomes()).filter(row => row.run_id).length, 1);
  f.finish(); f.at('2026-12-29T01:01:00Z'); f.mode('never-arrives'); await f.runners[0].tick();
  assert.ok((await f.pools[0].query('SELECT pending FROM flow_schedule_state')).rows[0].pending);
  await f.pools[0].query('DELETE FROM flow_definitions');
  f.at('2026-12-29T02:00:02Z'); await f.runners[0].tick();
  assert.ok((await f.outcomes()).length > 0);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedule_state')).rowCount, 1);
  f.mode('normal'); f.at('2026-12-29T03:00:03Z'); await f.runners[0].tick();
  assert.equal((await f.outcomes()).length, 0);
  assert.equal((await f.pools[0].query('SELECT * FROM flow_schedule_state')).rowCount, 0);
});

test('Schedule previews return five server times and identify invalid fields', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  const result = await f.executor.executeFlows({ operation: 'preview_schedule', identity: f.identity, flowId: 'flow', schedule: '0 9 * * 1-5', timezone: 'Europe/Madrid' });
  assert.equal(result.nextActionTimes.length, 5);
  assert.ok(result.nextActionTimes.every(value => Number.isFinite(Date.parse(value))));
  for (const [schedule, timezone, field] of [['invalid', 'UTC', 'schedule'], ['* * * * *', 'invalid-zone', 'timezone']]) {
    await assert.rejects(f.executor.executeFlows({ operation: 'preview_schedule', identity: f.identity, flowId: 'flow', schedule, timezone }), error => error.statusCode === 422 && error.errors[0].path === field);
  }
});

test('Each published cron has its own next times and paused schedules have no planned times', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish('flow', [cron('0 9 * * *', { timezone: 'UTC' }), cron('0 9 * * *', { timezone: 'Asia/Tokyo' })]);
  const read = () => f.executor.executeFlows({ operation: 'get_schedule', identity: f.identity, flowId: 'flow' });
  const active = await read();
  assert.equal(active.starts.length, 2);
  assert.notEqual(active.starts[0].triggerId, active.starts[1].triggerId);
  assert.equal(active.starts[0].nextActionTimes.length, 5);
  assert.equal(active.starts[1].nextActionTimes.length, 5);
  assert.notEqual(active.starts[0].nextActionTimes[0], active.starts[1].nextActionTimes[0]);
  await f.executor.executeFlows({ operation: 'pause_schedule', identity: f.identity, flowId: 'flow' });
  const paused = await read();
  assert.deepEqual(paused.nextActionTimes, []);
  assert.ok(paused.starts.every(start => start.paused && start.nextActionTimes.length === 0));
});

test('Draft changes are reported on the flow page and list only while unpublished', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  const read = () => f.executor.executeFlows({ operation: 'get_definition', identity: f.identity, flowId: 'flow' });
  assert.equal((await read()).hasUnpublishedChanges, false);
  await f.store.updateDefinition({ ...f.identity, flowId: 'flow', changes: { definition: definition([cron('0 9 * * *')]) } });
  assert.equal((await read()).hasUnpublishedChanges, true);
  const list = await f.executor.executeFlows({ operation: 'list_definitions', identity: f.identity });
  assert.equal(list.items[0].hasUnpublishedChanges, true);
  await f.publish('flow', [cron('0 9 * * *')]);
  assert.equal((await read()).hasUnpublishedChanges, false);
});

test('The list reports published trigger kinds independently of draft triggers', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.publish('flow', [cron('0 9 * * *'), cron('0 10 * * *')]);
  await f.store.updateDefinition({ ...f.identity, flowId: 'flow', changes: { definition: definition([]) } });
  const list = await f.executor.executeFlows({ operation: 'list_definitions', identity: f.identity });
  assert.deepEqual(list.items[0].publishedTriggerKinds, ['cron']);
  await f.publish('flow', []);
  const manual = await f.executor.executeFlows({ operation: 'list_definitions', identity: f.identity });
  assert.deepEqual(manual.items[0].publishedTriggerKinds, []);
});

test('Event validation errors identify their trigger and field', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  for (const [trigger, code, field] of [
    [{ kind: 'platform-event', topic: 'evt.private' }, 'INVALID_EVENT_TOPIC', 'topic'],
    [{ kind: 'platform-event', topic: 'orders', filter: Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`field${index}`, true])) }, 'FLOW_DEFINITION_INVALID', 'filter'],
  ]) {
    await f.store.createDefinition({ ...f.identity, flowId: field, name: field, definition: definition([cron(), trigger]) });
    await assert.rejects(f.executor.executeFlows({ operation: 'validate', identity: f.identity, flowId: field }), error => { assert.equal(error.code, code, JSON.stringify(error.errors)); assert.equal(error.errors[0].nodeId, field === 'topic' ? 'triggers[1]' : null); assert.equal(error.errors[0].path, `/triggers/1/${field}`); return true; });
  }
});

test('Native publication pins do not count as draft edits, including nested sub-flows', { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.publish('child', []);
  const { pinNativeSubFlows } = await import('../../apps/control-plane-executor/src/runtime/native-flow-references.mjs');
  const draft = { apiVersion: 'v1.1', name: 'Parent', nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 2, maxConcurrency: 1, failurePolicy: { mode: 'continue' }, body: { id: 'child', type: 'sub-flow', flowId: 'child' } }] };
  await f.store.createDefinition({ ...f.identity, flowId: 'parent', name: 'Parent', definition: draft });
  const pinned = await pinNativeSubFlows({ definition: draft, flowId: 'parent', identity: f.identity, store: f.store,
    acceptDefinition: async () => ({ compiledPlanHash: `sha256:${'a'.repeat(64)}` }) });
  await f.store.withMutationAudit(tx => tx.insertVersion({ ...f.identity, flowId: 'parent', definition: pinned }), () => ({ eventId: randomUUID() }));
  const read = () => f.executor.executeFlows({ operation: 'get_definition', identity: f.identity, flowId: 'parent' });
  assert.equal((await read()).hasUnpublishedChanges, false);
  await f.store.updateDefinition({ ...f.identity, flowId: 'parent', changes: { definition: { ...draft, nodes: [{ ...draft.nodes[0], body: { ...draft.nodes[0].body, flowVersion: '2' } }] } } });
  assert.equal((await read()).hasUnpublishedChanges, true);
});


test('scheduled metrics count accepted and skipped occurrences once across two runners', { skip: !databaseUrl }, async t => {
  const metric = key => Number(renderMetrics().split('\n').find(line => line.startsWith(key + ' '))?.split(' ').at(-1) ?? 0);
  const starts = 'falcone_flow_runs_started_total{start_type="cron"}';
  const skipped = 'falcone_flow_starts_rejected_total{start_type="cron",reason="overlap"}';
  const startsBefore = metric(starts), skippedBefore = metric(skipped);
  const f = await fixture(t); await f.publish(); await f.due();
  f.at('2026-12-29T00:01:07Z'); await f.tick(); await f.tick();
  assert.equal(metric(starts), startsBefore + 1);
  assert.equal(metric('falcone_flow_scheduled_start_delay_seconds'), 7);
  f.at('2026-12-29T00:02:00Z'); await f.tick(); await f.tick();
  assert.equal(metric(skipped), skippedBefore + 1);
  assert.equal(metric(starts), startsBefore + 1);
  f.finish(); await f.tick();
  f.at('2026-12-29T00:02:15Z');
  await f.executor.executeFlows({ operation: 'trigger_schedule', identity: f.identity, flowId: 'flow' });
  assert.equal(metric('falcone_flow_scheduled_start_delay_seconds'), 7);
});

test('Ad hoc schedule preparation and overlap refusals count once', { skip: !databaseUrl }, async t => {
  const f = await fixture(t); await f.publish();
  const trigger = () => f.executor.executeFlows({ operation: 'trigger_schedule', identity: f.identity, flowId: 'flow' });
  const snapshot = () => new Map(renderMetrics().split('\n').filter(line => line.startsWith('falcone_flow_starts_rejected_total{')).map(line => {
    const [key, value] = line.split(' '); return [key, Number(value)];
  }));
  async function check(code, reason) {
    const before = snapshot();
    await assert.rejects(trigger(), error => error.code === code);
    const key = `falcone_flow_starts_rejected_total{start_type="cron",reason="${reason}"}`;
    for (const [series, value] of snapshot()) assert.equal(value, (before.get(series) ?? 0) + (series === key ? 1 : 0));
    assert.equal(snapshot().get(key), (before.get(key) ?? 0) + 1);
  }
  for (const [code, reason] of [['QUOTA_EXCEEDED', 'quota'], ['INVALID_INPUT', 'invalid_input'], ['INVALID_WORKFLOW_REQUEST', 'refused']]) {
    f.rejectPrepare(Object.assign(new Error('Preparation refused'), { code, statusCode: 422 }));
    await check(code, reason);
  }
  f.rejectPrepare(null); await trigger();
  await check('SCHEDULE_RUN_ACTIVE', 'overlap');
});
