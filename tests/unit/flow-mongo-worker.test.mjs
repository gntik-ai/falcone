import test from 'node:test';
import assert from 'node:assert/strict';
import { createResourceStepClient, executeNativeTask } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';
import { dbQuery } from '../../apps/workflow-worker/src/activities/db-query.mjs';
import { assertNativeStepsAvailable } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
const config = { invokeOrigin: 'https://control-plane', invokeAudience: 'flow', excludeFunctions: [] };
const task = { ...scope, type: 'db.query', runId: 'child-run', rootRunId: 'root-run', operationId: 'loop/item-0', attemptId: 'attempt-1', attempt: 1,
  fencingToken: '1', expectedRevision: '0', leaseUntil: new Date(Date.now() + 10000).toISOString() };
const params = { engine: 'mongo', operation: 'insert', databaseName: 'documents', collectionName: 'records', payload: { document: { value: 'resolved-expression' } } };

for (const [operation, payload, retryable] of [
  ['list', {}, true], ['get', {}, true], ['insert', { document: {} }, true], ['replace', { document: {} }, true], ['delete', {}, true],
  ['update', { update: { $set: { value: 'done' }, $unset: { old: '' } } }, true],
  ['update', { update: { $inc: { count: 1 } } }, false],
  ['replace', { document: {}, upsert: true }, false],
  ['update', { update: { $set: { value: 'done' } }, upsert: true }, false],
]) test(`document ${operation} ${JSON.stringify(payload)} classifies a lost response`, async () => {
  let calls = 0;
  const client = createResourceStepClient(config, () => 'assertion', scope, task, undefined, async () => { calls++; throw new TypeError('lost'); });
  await assert.rejects(client('mongo.query', { ...params, operation, payload }), error => error.code === 'MONGO_OUTCOME_UNKNOWN' && error.retryable === retryable);
  assert.equal(calls, 1);
});

test('upsert with a fixed id is repeatable, and reclaimed updates consult the route', async () => {
  let calls = 0;
  const client = createResourceStepClient(config, () => 'assertion', scope, { ...task, attempt: 2 }, undefined, async () => { calls++; throw new TypeError('lost'); });
  await assert.rejects(client('mongo.query', { ...params, operation: 'update', documentId: 'fixed', payload: { update: { $set: { value: 'done' } }, upsert: true } }), error => error.retryable === true);
  assert.equal(calls, 1);
  await assert.rejects(client('mongo.query', { ...params, operation: 'update', payload: { update: { $inc: { count: 1 } } } }), error => error.code === 'MONGO_OUTCOME_UNKNOWN' && error.retryable === false);
  assert.equal(calls, 2);
});

test('a reclaimed non-repeatable update preserves admission refusal and can succeed on retry', async () => {
  const requests = [];
  const fetchImpl = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return requests.length === 1
      ? Response.json({ code: 'GW_ADMISSION_UNAVAILABLE', retryable: true }, { status: 503 })
      : Response.json({ status: 'success', result: { matched: 1, modified: 1 } });
  };
  const input = { ...params, operation: 'update', documentId: 'fixed', payload: { update: { $inc: { count: 1 } } } };
  const first = createResourceStepClient(config, () => 'assertion', scope, task, undefined, fetchImpl);
  await assert.rejects(first('mongo.query', input), error => error.code === 'GW_ADMISSION_UNAVAILABLE' && error.retryable === true);
  const retry = createResourceStepClient(config, () => 'assertion', scope, { ...task, attempt: 2 }, undefined, fetchImpl);
  assert.equal((await retry('mongo.query', input)).result.modified, 1);
  assert.deepEqual(requests.map(request => request.attempt), [1, 2]);
});

test('native document tasks use the resource route, preserve loop operation ids and report installation absence', async () => {
  const requests = [], reports = [];
  const execute = async (extra, answer) => executeNativeTask({ scope, task: { ...task, input: params, ...extra }, config, assertion: () => 'assertion', log() {},
    store: { owns: async () => true, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
    engine: async (_scope, operation, body) => { if (['complete', 'fail'].includes(operation)) reports.push({ operation, body }); return { accepted: true }; },
    fetchImpl: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return Response.json(answer, { status: answer.code ? 422 : 200 }); },
    deps: { executeMongoData() { throw new Error('worker must not connect to MongoDB'); } },
  });
  for (const operationId of ['loop/item-0', 'loop/item-1']) await execute({ operationId }, { status: 'success', result: { insertedId: operationId } });
  assert.deepEqual(requests.map(request => request.body.operationId), ['loop/item-0', 'loop/item-1']);
  assert.ok(requests.every(request => request.url.endsWith('/root-run/mongo-query')));
  assert.deepEqual(requests[0].body.params, params);
  assert.equal(reports[0].body.output.result.insertedId, 'loop/item-0');
  await execute({}, { code: 'NATIVE_MONGO_UNAVAILABLE', message: 'This installation has no document database', retryable: false });
  assert.equal(reports[2].operation, 'fail');
  assert.equal(reports[2].body.error.code, 'NATIVE_MONGO_UNAVAILABLE');
  assert.equal(reports[2].body.error.message, 'This installation has no document database');
});

test('document activity refuses forged tenant and workspace fields before dispatch', async () => {
  for (const field of ['tenantId', 'workspaceId']) await assert.rejects(dbQuery({ params: { ...params, [field]: 'other' }, tenant: scope }, {
    nativeResourceStep() { throw new Error('must not dispatch'); },
  }), error => error.code === 'FORBIDDEN');
});

test('loop bodies and failure tasks validate literal document operations and installation availability', () => {
  const body = { id: 'mongo', type: 'task', taskType: 'db.query', input: { ...params, operation: 'list', filter: { value: '${item.value}' } } };
  const definition = { nodes: [{ id: 'loop', type: 'map', body }], onFailure: { ...body, id: 'failure' } };
  assert.doesNotThrow(() => assertNativeStepsAvailable(definition, { MONGO_URI: 'configured' }));
  assert.throws(() => assertNativeStepsAvailable(definition, {}), error => error.errors.length === 2 && error.errors.every(problem => problem.code === 'NATIVE_MONGO_UNAVAILABLE'));
  body.input.operation = '${input.operation}';
  assert.throws(() => assertNativeStepsAvailable(definition, { MONGO_HOST: 'configured' }), error => error.errors[0].nodeId === 'mongo' && error.errors[0].path === '/nodes/0/body/input/operation');
});
