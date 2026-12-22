import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createNativeCohort } from '../../apps/control-plane-executor/src/runtime/flow-native-cohort.mjs';
import { harness, identity, flowId, runId } from './workflow-backend.mjs';

export function cohortCases() {
  const operator = { ...identity, platformCaller: true };
  const hash = `sha256:${'a'.repeat(64)}`;
  async function setup(t, options = {}) {
    let cohort;
    const h = await harness(t, { ...options, cohort: (scope, flow) => cohort.resolve(scope, flow) });
    cohort = createNativeCohort({ definitions: h.store, acceptDefinition: h.native.acceptDefinition });
    const publish = (entries, priorVersion = 0) => cohort.publish({ identity: operator, entries, priorVersion, reason: 'Staging alpha verification' });
    h.reply(201, { compiledPlanHash: hash, flowRef: flowId });
    await publish([{ flowId, version: 1 }]);
    h.reply(201, { runId, acceptance: 'accepted' });
    return { h, cohort, publish };
  }
  test('Native cohort admits accepted definitions using verified scope and routes later starts back', async t => {
    const { h, cohort, publish } = await setup(t, { temporalClient: { workflow: { start: async () => ({ firstExecutionRunId: 'temporal-run' }), async *list() {} } } });
    assert.equal(h.calls[0].path, '/definitions');
    assert.equal(h.calls[0].body.definition.sequence[0].target, 'json-transform');
    assert.deepEqual(Object.keys(h.calls[0].body), ['flowRef', 'definitionVersion', 'definition']);
    assert.equal(await cohort.resolve({ ...identity, workspaceId: 'other' }, flowId), undefined);
    assert.equal(await cohort.resolve({ ...identity, tenantId: 'other' }, flowId), undefined);
    const foreign = { operation: 'start_execution', identity: { ...identity, workspaceId: 'other' }, flowId };
    assert.equal((await h.workflowBackend.start(foreign, () => ({ executionId: 'foreign-temporal' }))).executionId, 'foreign-temporal');
    const started = await h.request();
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(h.calls.at(-1).path, '/runs');
    for (const operation of ['webhook_trigger', 'trigger_schedule']) {
      assert.equal(await h.workflowBackend.execute({ operation, identity, flowId }, () => 'temporal-trigger'), 'temporal-trigger');
    }
    const returned = await publish([], 1);
    assert.equal(returned.actor, identity.actorId);
    assert.equal(returned.priorVersion, 1);
    assert.equal(returned.version, 2);
    const later = await h.request();
    assert.equal(later.status, 201);
    assert.equal(later.body.runId, 'temporal-run');
    assert.equal(h.calls.length, 2, 'Later starts reach Temporal');
    h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {} });
    assert.equal((await h.request('GET', '/' + encodeURIComponent(started.body.executionId))).body.status, 'Completed');
    h.reply(503, { reason: 'read_unavailable' });
    assert.equal((await h.request('GET', '/' + encodeURIComponent(started.body.executionId))).status, 503);
  });
  test('Native cohort tells operators to re-admit a newly published flow version', async t => {
    const { h } = await setup(t);
    await h.store.insertVersion({ ...identity, flowId, definition: { apiVersion: 'v1.0' } });
    const response = await h.request();
    assert.equal(response.status, 422);
    assert.match(JSON.stringify(response.body), /Flow version 2.*re-admit/);
    assert.equal(h.calls.filter(call => call.path === '/runs').length, 0);
  });
  test('Native cohort refuses unsupported nodes and does not publish an invalid version', async t => {
    const { h, cohort, publish } = await setup(t);
    h.reply(422, { unsupportedNode: 'approval-42' });
    await assert.rejects(publish([{ flowId, version: 1 }], 1), { code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: approval-42' });
    assert.equal((await cohort.active()).version, 1);
    await assert.rejects(cohort.publish({ identity, entries: [], reason: 'test', priorVersion: 1 }), { statusCode: 403 });
    await assert.rejects(publish([], 0), { code: 'COHORT_VERSION_CONFLICT' });
  });
  test('Native cohort switch off bypasses membership for every start', async t => {
    const { h } = await setup(t, { nativeAlpha: false, temporalClient: { workflow: { start: async () => ({ firstExecutionRunId: 'temporal-off' }), async *list() {} } } });
    const response = await h.request();
    assert.equal(response.status, 201);
    assert.equal(response.body.runId, 'temporal-off');
    assert.equal(h.calls.length, 1, 'Only definition acceptance reaches native');
  });
  test('Native cohort retries replay the original native receipt after rollback', { skip: !process.env.DATABASE_URL }, async t => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const key = randomUUID();
    t.after(async () => { await pool.query('DELETE FROM public.http_idempotency_records WHERE idempotency_key=$1', [key]); await pool.end(); });
    await pool.query(readFileSync(new URL('../../packages/provisioning-orchestrator/src/migrations/124-http-idempotency.sql', import.meta.url), 'utf8'));
    const { h, publish } = await setup(t, { idempotencyPool: pool });
    const first = await h.request('POST', '', {}, { 'idempotency-key': key });
    assert.equal(first.status, 201);
    await publish([], 1);
    const retried = await h.request('POST', '', {}, { 'idempotency-key': key });
    assert.equal(retried.status, 201);
    assert.deepEqual(retried.body, first.body);
    assert.equal(h.calls.filter(call => call.path === '/runs').length, 1);
  });
}
