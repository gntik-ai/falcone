import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { harness, identity, flowId } from '../support/workflow-backend.mjs';
import { createWorkflowBackend } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { createNativeCohort } from '../../apps/control-plane-executor/src/runtime/flow-native-cohort.mjs';

const hash = `sha256:${'b'.repeat(64)}`;
for (const postgres of [false, true]) {
  test(`Native-only admission with ${postgres ? 'PostgreSQL' : 'memory'} storage`, { skip: postgres && !process.env.DATABASE_URL }, async t => {
    let pool;
    if (postgres) {
      const schema = 'native_auto_' + randomUUID().replaceAll('-', '');
      const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      await admin.query(`CREATE SCHEMA ${schema}`);
      pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}` });
      t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    }
    let cohort;
    const h = await harness(t, { pool, temporalAvailable: false, cohort: (scope, flow) => cohort.resolve(scope, flow) });
    cohort = createNativeCohort({ pool, definitions: h.store, acceptDefinition: h.native.acceptDefinition });
    await cohort.ensureSchema();
    const nativeRuns = [];
    h.respond(call => {
      if (call.path === '/definitions') return { status: 201, body: { compiledPlanHash: hash } };
      if (call.method === 'POST') {
        const runId = randomUUID();
        nativeRuns.unshift({ runId, status: 'terminal', outcome: 'succeeded' });
        return { status: 201, body: { runId, acceptance: 'accepted' } };
      }
      if (call.path.startsWith('/runs?')) return { status: 200, body: { runs: nativeRuns } };
      return { status: 200, body: { runId: call.path.split('/').at(-1), acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: {} } };
    });
    const initial = await Promise.all([h.request(), h.request()]);
    for (const response of initial) {
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.equal((await h.locator.get(identity, response.body.executionId)).backend, 'native');
    }
    assert.equal(h.calls.filter(call => call.path === '/definitions').length, 2);
    assert.notEqual(initial[0].body.executionId, initial[1].body.executionId);
    assert.notEqual(initial[0].body.runId, initial[1].body.runId);
    assert.equal(new Set(h.calls.filter(call => call.path === '/runs').map(call => call.body.idempotencyKey)).size, 2);
    assert.equal(await cohort.active(), undefined);
    if (pool) assert.ok((await pool.query('SELECT cohort_version FROM flow_backend_locators')).rows.every(row => row.cohort_version === null));
    assert.equal(await h.workflowBackend.execute({ operation: 'list_executions', identity, flowId, backend: 'temporal' }, () => 'explicit-temporal'), 'explicit-temporal');
    const listed = await h.request('GET');
    assert.equal(listed.status, 200);
    assert.ok((listed.body.items ?? listed.body).some(row => row.executionId === initial[0].body.executionId));
    await cohort.publish({ identity: { ...identity, platformCaller: true }, entries: [{ flowId, version: 1 }], reason: 'test stale entry', priorVersion: 0 });
    const before = await cohort.active();
    const matching = await h.request('POST', '', { version: 1 });
    assert.equal(matching.status, 201);
    if (pool) assert.equal((await pool.query('SELECT cohort_version FROM flow_backend_locators WHERE execution_id=$1', [matching.body.executionId])).rows[0].cohort_version, '1');
    else assert.equal((await h.locator.get(identity, matching.body.executionId)).cohortVersion, 1);
    const published = await h.store.getVersion({ ...identity, flowId, version: 1, includeDefinition: true });
    await h.store.insertVersion({ ...identity, flowId, definition: published.definition });
    await h.store.insertVersion({ ...identity, flowId, definition: published.definition });
    const temporalBackend = createWorkflowBackend({ nativeAlpha: true, temporalAvailable: true, native: h.native,
      cohort: (scope, flow) => cohort.resolve(scope, flow), locator: h.locator });
    const params = { operation: 'start_execution', identity, flowId };
    await assert.rejects(h.executor.executeFlows(params, { workflowBackend: temporalBackend }), { statusCode: 422, code: 'WORKFLOW_START_REJECTED' });
    assert.equal(await temporalBackend.execute({ operation: 'list_executions', identity, flowId }, () => 'temporal-list'), 'temporal-list');
    for (const nativeAlpha of [true, false]) {
      const outside = createWorkflowBackend({ nativeAlpha, temporalAvailable: nativeAlpha, native: h.native, locator: h.locator });
      assert.equal((await outside.start(params, () => ({ executionId: randomUUID(), backend: 'temporal' }))).backend, 'temporal');
    }
    const stale = await h.request('POST', '', { version: 2, tenantId: 'other', workspaceId: 'other', actorId: 'other', compiledPlanHash: 'forged' });
    assert.equal(stale.status, 201, JSON.stringify(stale.body));
    assert.equal(stale.body.version, 2);
    assert.equal(h.calls.filter(call => call.path === '/definitions').at(-1).body.definitionVersion, '2');
    assert.equal(h.calls.filter(call => call.path === '/runs').at(-1).body.compiledPlanHash, hash);
    assert.deepEqual(await cohort.active(), before);
    if (pool) assert.equal((await pool.query('SELECT cohort_version FROM flow_backend_locators WHERE execution_id=$1', [stale.body.executionId])).rows[0].cohort_version, null);
    for (const scope of [{ ...identity, tenantId: 'other' }, { ...identity, workspaceId: 'other' }]) {
      await assert.rejects(h.executor.executeFlows({ operation: 'start_execution', identity: scope, flowId }, { workflowBackend: h.workflowBackend }), { statusCode: 404 });
    }
    for (const call of h.calls) {
      assert.equal(call.claims.tenantId, identity.tenantId);
      assert.equal(call.claims.workspaceId, identity.workspaceId);
      assert.equal(call.claims.actorSubject, identity.actorId);
    }
    const starts = h.calls.filter(call => call.path === '/runs').length;
    h.reply(422, { unsupportedNode: 'engine-node' });
    const refusedByEngine = await h.request();
    assert.equal(refusedByEngine.status, 422);
    assert.match(refusedByEngine.body.message, /engine-node/);
    h.reply(201, null);
    const invalidPlan = await h.request();
    assert.equal(invalidPlan.status, 502);
    assert.equal(invalidPlan.body.code, 'INVALID_NATIVE_PLAN');
    h.reply(503, {});
    assert.equal((await h.request()).status, 503);
    await h.store.insertVersion({ ...identity, flowId, definition: { apiVersion: 'v1.0', nodes: [{ id: 'parallel-control', type: 'parallel', branches: [] }] } });
    const unsupported = await h.request();
    assert.equal(unsupported.status, 422);
    assert.equal(unsupported.body.code, 'NATIVE_DEFINITION_REJECTED');
    assert.match(unsupported.body.message, /parallel-control/);
    assert.equal(h.calls.filter(call => call.path === '/runs').length, starts);
    assert.equal((await h.locator.list(identity, flowId)).length, 4);
    assert.deepEqual(await cohort.active(), before);
  });
}
