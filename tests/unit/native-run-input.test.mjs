import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';

const startBody = calls => calls.find(c => c.path === '/runs' && c.method === 'POST')?.body;

// Mirrors the pinned engine: alpha-sequence plans answer 400 invalid_request to any run input, even {}.
const engineLike = h => h.respond(call => call.path === '/definitions'
  ? { status: 201, body: { flowRef: 'graphflow', compiledPlanHash: `sha256:${'b'.repeat(64)}` } }
  : call.body && 'input' in call.body && call.body.compiledPlanHash === `sha256:${'a'.repeat(64)}`
    ? { status: 400, body: { reason: 'invalid_request' } } : { status: 201, body: { runId, acceptance: 'accepted' } });
const graphRoute = '/v1/flows/workspaces/workspace-a/flows/graphflow/executions';
async function graphHarness(t) {
  const h = await harness(t, { temporalAvailable: false });
  await h.store.insertVersion({ ...identity, flowId: 'graphflow', definition: { apiVersion: 'v1.0', inputs: { amount: { type: 'number' } }, nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'f', params: { v: '${input.amount}' } } }] } });
  engineLike(h);
  return h;
}

test('Native start passes valid run input of a graph flow to POST /runs', async t => {
  const h = await graphHarness(t);
  const res = await h.request('POST', '', { input: { amount: 42 } }, {}, graphRoute);
  assert.equal(res.status, 201);
  assert.deepEqual(startBody(h.calls).input, { amount: 42 });
});

test('Legacy alpha-sequence flow: empty input is dropped, non-empty input is INVALID_INPUT, neither is an outage', async t => {
  const h = await harness(t);
  engineLike(h);
  const empty = await h.request('POST', '', { input: {} });
  assert.equal(empty.status, 201);
  assert.equal(Object.hasOwn(startBody(h.calls), 'input'), false);
  h.calls.length = 0;
  const given = await h.request('POST', '', { input: { amount: 1 } });
  assert.equal(given.status, 422);
  assert.equal(given.body.code, 'INVALID_INPUT');
  assert.equal(startBody(h.calls), undefined);
});

test('Native start without input sends none, as before', async t => {
  const h = await harness(t);
  assert.equal((await h.request('POST', '', {})).status, 201);
  assert.equal(Object.hasOwn(startBody(h.calls), 'input'), false);
});

test('Native start maps engine invalid_input to INVALID_INPUT naming the field, never the value', async t => {
  const h = await graphHarness(t);
  h.respond(call => call.path === '/definitions' ? { status: 201, body: { flowRef: 'graphflow', compiledPlanHash: `sha256:${'b'.repeat(64)}` } } : { status: 422, body: { reason: 'invalid_input', field: 'amount' } });
  const res = await h.request('POST', '', { input: { amount: 'SECRET-VALUE' } }, {}, graphRoute);
  assert.equal(res.status, 422);
  assert.equal(res.body.code, 'INVALID_INPUT');
  assert.match(JSON.stringify(res.body), /amount/);
  assert.doesNotMatch(JSON.stringify(res.body), /SECRET-VALUE/);
});

test('Native start refuses oversized or non-object input before calling the engine', async t => {
  const h = await harness(t);
  for (const input of [{ blob: 'x'.repeat(256 * 1024) }, 'secret-string', [1], null]) {
    const res = await h.request('POST', '', { input });
    assert.equal(res.status, 422);
    assert.equal(res.body.code, 'INVALID_INPUT');
    assert.doesNotMatch(JSON.stringify(res.body), /secret-string|xxxx/);
  }
  assert.equal(startBody(h.calls), undefined);
});

test('get_execution maps input, result, error code with node id and and nulls where RunView lacks them', async t => {
  const h = await harness(t);
  const started = await h.request('POST', '', {});
  const suffix = '/' + encodeURIComponent(started.body.executionId);
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'running', terminalOutcome: 'none' });
  let read = await h.request('GET', suffix);
  assert.equal(read.status, 200);
  assert.deepEqual([read.body.input, read.body.result, read.body.startedAt, read.body.closedAt], [null, null, null, null]);
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'succeeded', output: { ok: 1 } });
  read = await h.request('GET', suffix);
  assert.deepEqual([read.body.input, read.body.result, read.body.startedAt, read.body.closedAt], [null, { ok: 1 }, null, null]);
  h.reply(200, { runId, acceptance: 'accepted', executionStatus: 'terminal', terminalOutcome: 'failed', error: { code: 'TASK_FAILED', nodeId: 'p1' } });
  read = await h.request('GET', suffix);
  assert.equal(read.body.status, 'Failed');
  assert.deepEqual(read.body.error, { code: 'TASK_FAILED', nodeId: 'p1' });
});

test('get_execution of another tenant or a sibling workspace is 404', async t => {
  const h = await harness(t);
  const started = await h.request('POST', '', {});
  const executionId = started.body.executionId;
  for (const other of [{ ...identity, tenantId: 'other' }, { ...identity, workspaceId: 'sibling' }]) {
    await assert.rejects(h.native.get({ operation: 'get_execution', identity: other, flowId, executionId }, null, {}), { statusCode: 404 });
  }
});

// The copied engine contract (falcone-workflow e840698) is the publication oracle: it needs cel-js and ajv, which resolve from the worker's node_modules.
const contractDir = new URL('../../docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-definition-v1/', import.meta.url);
const sandbox = mkdtempSync(fileURLToPath(new URL('../../apps/workflow-worker/node_modules/.contract-', import.meta.url)));
for (const file of ['contract.mjs', 'schema.json']) copyFileSync(new URL(file, contractDir), join(sandbox, file));
const contract = await import(join(sandbox, 'contract.mjs'));
rmSync(sandbox, { recursive: true, force: true });
const scope = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, actorSubject: identity.actorId };
const TASK_TYPES = ['functions.invoke', 'http.request', 'db.query', 'storage.put', 'storage.get', 'events.publish', 'email.send', 'llm.complete'];
const typedInput = { 'functions.invoke': { actionId: 'f', params: {} } };

// The copied schema still pins GraphNode.taskType to functions.invoke (its files are byte-identical at e840698); the engine itself admits
// the eight types of its TASK_TYPES. The stand-in therefore applies that list and runs the oracle on the request with each task type
// normalised, so structure, templates and graph shape are still checked by the contract.
const engineAdmits = new Set(TASK_TYPES);
const normalised = request => ({ ...request, definition: { ...request.definition, graph: { ...request.definition.graph,
  nodes: request.definition.graph.nodes.map(n => n.type === 'task' ? { ...n, taskType: 'functions.invoke' } : n) } } });

// An engine stand-in that publishes with the copied contract oracle and enforces declared required inputs on start.
function contractEngine(h) {
  const published = new Map();
  h.respond(call => {
    if (call.path === '/definitions') {
      const bad = call.body.definition.graph?.nodes.find(n => n.type === 'task' && !engineAdmits.has(n.taskType));
      if (bad) return { status: 422, body: { reason: 'unsupported_node', node: bad.id } };
      const result = contract.compile(scope, call.body.definition.graph ? normalised(call.body) : call.body);
      if (result.reason) return { status: 422, body: result.node ? { reason: result.reason, node: result.node } : { reason: result.reason } };
      published.set(call.body.flowRef, call.body.definition.graph ?? {});
      return { status: 201, body: { flowRef: call.body.flowRef, compiledPlanHash: result.compiledPlanHash } };
    }
    const required = Object.entries(published.get(call.body?.flowRef)?.inputs ?? {}).filter(([, spec]) => spec.required).map(([name]) => name);
    const missing = required.find(name => call.body.input?.[name] === undefined);
    return missing ? { status: 422, body: { reason: 'invalid_input', field: missing } } : { status: 201, body: { runId, acceptance: 'accepted' } };
  });
}

for (const taskType of TASK_TYPES) test(`Publication and start of a ${taskType} flow are accepted against the copied engine contract`, async t => {
  const h = await harness(t, { temporalAvailable: false });
  const definition = { apiVersion: 'v1.0', nodes: [{ id: 'step', type: 'task', taskType, input: typedInput[taskType] ?? { key: 'v' } }] };
  await h.store.insertVersion({ ...identity, flowId: 'typed', definition });
  contractEngine(h);
  const res = await h.request('POST', '', { input: {} }, {}, '/v1/flows/workspaces/workspace-a/flows/typed/executions');
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const published = h.calls.find(c => c.path === '/definitions');
  // functions.invoke-only flows keep the old sequence form; every other type is published as a graph.
  if (taskType === 'functions.invoke') assert.equal(contract.compile(scope, published.body).reason, undefined);
  else {
    assert.equal(published.body.definition.graph.nodes[0].taskType, taskType);
    assert.equal(contract.compile(scope, normalised(published.body)).reason, undefined);
  }
  assert.equal(h.calls.some(c => c.path === '/runs'), true);
});

for (const [label, input] of [['without input', undefined], ['with an empty object', {}]]) test(`A graph with a required input started ${label} is INVALID_INPUT naming the field and showing no value`, async t => {
  const h = await harness(t, { temporalAvailable: false });
  await h.store.insertVersion({ ...identity, flowId: 'needs', definition: { apiVersion: 'v1.0', inputs: { amount: { type: 'number', required: true } }, nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'f', params: { v: '${input.amount}' } } }] } });
  contractEngine(h);
  const res = await h.request('POST', '', input === undefined ? {} : { input }, {}, '/v1/flows/workspaces/workspace-a/flows/needs/executions');
  assert.equal(res.status, 422);
  assert.equal(res.body.code, 'INVALID_INPUT');
  assert.match(JSON.stringify(res.body), /amount/);
  assert.doesNotMatch(JSON.stringify(res.body), /undefined|null/);
});

test('A task type the engine does not admit is refused at publication with node id and reason', async t => {
  const h = await harness(t, { temporalAvailable: false });
  contractEngine(h);
  await assert.rejects(h.native.acceptDefinition(identity, { ...scope, flowId: 'f', version: 1, definition: { apiVersion: 'v1.0', nodes: [{ id: 'call', type: 'task', taskType: 'shell.exec' }] } }),
    { code: 'NATIVE_DEFINITION_REJECTED' });
  assert.equal(h.calls.length, 0);
});
