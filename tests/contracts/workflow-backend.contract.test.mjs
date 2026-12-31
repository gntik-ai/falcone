import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { harness, identity, runId } from '../support/workflow-backend.mjs';

const schema = JSON.parse(readFileSync(new URL('../../docs/contracts/workflow/upstream/packages/engine-api/contracts/engine-run-v1-alpha2/schema.json', import.meta.url)));
const inventory = JSON.parse(readFileSync(new URL('../../docs/contracts/workflow/inventory.json', import.meta.url)));
const ajv = new Ajv({ strict: false });
ajv.addFormat('date-time', value => !Number.isNaN(Date.parse(value)));
ajv.addSchema(schema);
const valid = (name, value) => assert.equal(ajv.getSchema(`${schema.$id}#/definitions/${name}`)(value), true);

test('WorkflowBackend public routes: signed verified scope ignores forged headers and body fields', async t => {
  const h = await harness(t, { proxy: true });
  const started = await h.request('POST', '', { tenantId: 'tenant-b', workspaceId: 'workspace-b', actorId: 'actor-b', compiledPlanHash: 'forged' }, { 'x-tenant-id': 'tenant-b', 'x-workspace-id': 'workspace-b', 'x-auth-subject': 'actor-b' });
  assert.equal(started.status, 201);
  assert.equal(started.body.runId, runId);
  assert.equal(started.body.executionId, started.body.workflowId);
  assert.match(started.body.executionId, /^tenant-a:workspace-a:order:/);
  assert.equal(h.calls.length, 1);
  const call = h.calls[0];
  valid('StartRunRequest', call.body);
  assert.equal(call.claims.tenantId, identity.tenantId);
  assert.equal(call.claims.workspaceId, identity.workspaceId);
  assert.equal(call.claims.actorSubject, identity.actorId);
  assert.equal(call.claims.sub, 'falcone');
  assert.equal(call.claims.exp - call.claims.iat, 60);
  assert.equal(call.headers['x-tenant-id'], undefined);
  assert.equal((await h.request('POST', '', {}, { authorization: 'Bearer rejected', 'x-tenant-id': 'tenant-b' })).status, 401);
  assert.equal(h.calls.length, 1);
  for (const path of ['/runs', `/runs/${runId}`, '/internal/runs']) assert.equal((await h.request('GET', '', {}, {}, path)).status, 404);
  assert.equal(h.calls.length, 1);
});

test('WorkflowBackend public routes: all pinned native status fixtures and unavailable GET', async t => {
  const h = await harness(t);
  const started = await h.request();
  assert.equal(started.status, 201);
  const suffix = '/' + encodeURIComponent(started.body.executionId);
  for (const fixture of inventory.nativeCases.filter(f => f.method === 'GET')) {
    h.reply(fixture.status, fixture.response);
    const result = await h.request('GET', suffix);
    assert.equal(result.status, fixture.status, fixture.id);
    if (fixture.status === 200) {
      valid('RunView', fixture.response);
      assert.equal(result.body.status, ({ succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled', terminated: 'Terminated' })[fixture.response.terminalOutcome] ?? 'Running', fixture.id);
      assert.deepEqual(result.body, { executionId: started.body.executionId, workflowId: started.body.workflowId, status: result.body.status, version: '1', triggerType: 'manual', startedAt: null, closedAt: null, input: null, result: fixture.response.terminalOutcome === 'succeeded' ? fixture.response.output ?? null : null, ...(fixture.response.error && typeof fixture.response.error === 'object' && typeof fixture.response.error.code === 'string' ? { error: { code: fixture.response.error.code, nodeId: fixture.response.error.nodeId ?? null } } : {}), events: [], nodes: [] });
    } else if (fixture.status === 503) {
      assert.deepEqual(result.body, { code: 'WORKFLOW_BACKEND_UNAVAILABLE', message: 'Recorded workflow backend is temporarily unavailable.' });
    }
    assert.ok(h.calls.some(c => c.path === `/runs/${runId}`));
  }
  const before = h.calls.length;
  assert.equal((await h.request('GET', '/' + encodeURIComponent(started.body.executionId.replace('tenant-a', 'tenant-b')))).status, 404);
  // A signal is an approval decision; one without `approved` is refused before the engine.
  const undecided = await h.request('POST', suffix + '/signals/approval');
  assert.equal(undecided.status, 400);
  assert.equal(undecided.body.code, 'INVALID_WORKFLOW_REQUEST');
  assert.equal((await h.request('GET')).status, 503);
  assert.equal(h.calls.length, before);
});

test('WorkflowBackend public routes: native start receipt and rejection fixtures', async t => {
  const h = await harness(t);
  for (const fixture of inventory.nativeCases.filter(f => f.method === 'POST')) {
    h.reply(fixture.status, fixture.response);
    const result = await h.request();
    assert.equal(result.status, fixture.status === 200 ? 201 : fixture.status, fixture.id);
    valid('StartRunRequest', h.calls.at(-1).body);
    if (fixture.status < 300) {
      assert.equal(result.body.runId, fixture.response.runId);
      assert.equal(result.body.status, 'Running');
      assert.equal(result.body.version, 1);
    }
  }
});


test('WorkflowBackend public routes: recorded native runs stay native after cohort removal', async t => {
  let selected = true;
  const h = await harness(t, { cohort: () => selected });
  const started = await h.request();
  selected = false;
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'running', terminalOutcome: 'none' });
  const read = await h.request('GET', '/' + encodeURIComponent(started.body.executionId));
  assert.equal(read.status, 200);
  assert.equal(h.calls.length, 4);
});

test('WorkflowBackend public routes: malformed and mismatched engine responses fail closed', async t => {
  const h = await harness(t);
  const started = await h.request();
  const suffix = '/' + encodeURIComponent(started.body.executionId);
  for (const body of [
    { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded' },
    { runId: 'another-run', acceptance: 'accepted', executionStatus: 'running', terminalOutcome: 'none' },
    { runId, acceptance: 'accepted', executionStatus: 'invented', terminalOutcome: 'none' },
  ]) {
    h.reply(200, body);
    const result = await h.request('GET', suffix);
    assert.equal(result.status, 502);
    assert.equal(result.body.code, 'WORKFLOW_BACKEND_INVALID_RESPONSE');
  }
  assert.equal(h.calls.filter(c => c.method === 'POST').length, 1);
});

test('WorkflowBackend CON-01 legacy start, get and unkeyed duplicate fixtures through public routes', async t => {
  const starts = [];
  const temporalClient = { workflow: {
    async *list() {},
    async start(type, options) { starts.push({ type, options }); return { firstExecutionRunId: 'temporal-attempt' }; },
    getHandle() { return {
      async describe() { return { status: { name: 'RUNNING' }, searchAttributes: { flowVersion: ['1'] } }; },
      async fetchHistory() { return { events: [] }; },
    }; },
  } };
  const h = await harness(t, { nativeAlpha: false, temporalClient });
  const startFixture = inventory.legacyFixtures.find(f => f.id === 'runs.start').fixture;
  const getFixture = inventory.legacyFixtures.find(f => f.id === 'runs.get').fixture;
  const first = await h.request();
  assert.ok(startFixture.statusCodes.success.includes(first.status));
  assert.deepEqual(Object.keys(first.body).sort(), startFixture.responseSchema.required.slice().sort());
  assert.match(first.body.executionId, new RegExp(startFixture.identifierFormat.pattern));
  assert.equal(first.body.workflowId, first.body.executionId);
  assert.equal(first.body.runId, 'temporal-attempt');
  assert.equal(first.body.status, 'Running');
  assert.equal(first.body.version, 1);
  const read = await h.request('GET', '/' + encodeURIComponent(first.body.executionId));
  assert.ok(getFixture.statusCodes.success.includes(read.status));
  assert.deepEqual(Object.keys(read.body).sort(), getFixture.responseSchema.required.slice().sort());
  assert.match(read.body.executionId, new RegExp(getFixture.identifierFormat.pattern));
  assert.deepEqual(read.body, { executionId: first.body.executionId, workflowId: first.body.executionId, status: 'Running', version: '1', startedAt: null, closedAt: null, input: null, result: null, events: [] });
  // The inventoried public start has no workflowIdOverride: each unkeyed call is fresh.
  const second = await h.request();
  assert.equal(second.status, first.status);
  assert.notEqual(second.body.executionId, first.body.executionId);
  assert.equal(starts.length, 2);
  assert.equal(h.calls.length, 0);
});


test('WorkflowBackend Temporal transport failure returns unavailable without native calls', async t => {
  const h = await harness(t, { nativeAlpha: false, temporalClient: { workflow: {
    async *list() {},
    async start() { return { firstExecutionRunId: 'temporal-attempt' }; },
    getHandle() { return { async describe() { throw Object.assign(new Error('unreachable'), { code: 14 }); } }; },
  } } });
  const started = await h.request();
  assert.equal(started.status, 201);
  const read = await h.request('GET', '/' + encodeURIComponent(started.body.executionId));
  assert.equal(read.status, 503);
  assert.deepEqual(read.body, { code: 'WORKFLOW_BACKEND_UNAVAILABLE', message: 'Recorded workflow backend is temporarily unavailable.' });
  assert.equal(h.calls.length, 0);
});


test('RC1 deadline contract validates the complete scheduled request before sending and its expiry response', async t => {
  const h = await harness(t);
  const base = new URL('../../docs/contracts/workflow/upstream-additive/', import.meta.url);
  const provenance = JSON.parse(readFileSync(new URL('PROVENANCE.json', base)));
  const deadlineFiles = provenance.files.filter(file => file.sourcePullRequest === 476);
  assert.equal(deadlineFiles.length, 2);
  for (const file of deadlineFiles) {
    assert.equal(file.sourceCommit, '41d985b9f2a0e1beb2372fa6ed86bfd7cbaae872');
    assert.equal(createHash('sha256').update(readFileSync(new URL(file.path, base))).digest('hex'), file.sha256);
  }
  const controls = JSON.parse(readFileSync(new URL('packages/engine-api/contracts/engine-run-controls-v1/schema.json', base)));
  const fixtures = JSON.parse(readFileSync(new URL('packages/engine-api/contracts/engine-run-controls-v1/start-before-fixtures.json', base)));
  const checker = new Ajv({ strict: false });
  checker.addFormat('date-time', value => !Number.isNaN(Date.parse(value)));
  checker.addSchema(controls);
  for (const fixture of fixtures) assert.equal(checker.getSchema(`${controls.$id}#/definitions/${fixture.schema}`)(fixture.value), true);
  const body = fixtures[0].value;
  h.reply(201, { runId, acceptance: 'accepted' });
  await h.native.sendStart({ identity, body });
  assert.deepEqual(h.calls.at(-1).body, body);
  const sent = h.calls.length;
  for (const invalid of [{ ...body, unknown: true }, { ...body, startBefore: 'invalid' }]) {
    await assert.rejects(h.native.sendStart({ identity, body: invalid }), { code: 'WORKFLOW_BACKEND_INVALID_RESPONSE' });
  }
  assert.equal(h.calls.length, sent);
  h.reply(422, fixtures[1].value);
  await assert.rejects(h.native.sendStart({ identity, body }), { code: 'START_EXPIRED' });
  h.reply(422, { ...fixtures[1].value, unknown: true });
  await assert.rejects(h.native.sendStart({ identity, body }), { code: 'WORKFLOW_BACKEND_INVALID_RESPONSE' });
});

for (const status of [401, 403]) {
  test(`Engine ${status} maps to start forbidden only for deadline starts`, async t => {
    const h = await harness(t);
    const started = await h.request();
    h.reply(status, {});
    assert.equal((await h.request()).body.code, 'WORKFLOW_BACKEND_UNAVAILABLE');
    assert.equal((await h.request('GET', '/' + encodeURIComponent(started.body.executionId))).body.code, 'WORKFLOW_BACKEND_UNAVAILABLE');
    const body = h.calls.find(call => call.method === 'POST' && call.path === '/runs').body;
    await assert.rejects(h.native.sendStart({ identity, body: { ...body, startBefore: '2027-01-01T00:00:00Z' } }), { code: 'WORKFLOW_START_FORBIDDEN', statusCode: status });
  });
}
