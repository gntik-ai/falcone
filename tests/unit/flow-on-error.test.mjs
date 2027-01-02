import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFlowDefinitionSchema } from '../../packages/internal-contracts/src/flow-definition-schema-validator.mjs';
import { validateFlowDefinition } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';
import { assertNativeStartable, translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

const task = id => ({ id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'pay', params: {} } });
const steps = [task('pay'), { id: 'child', type: 'sub-flow', flowId: 'child', flowVersion: '1', compiledPlanHash: `sha256:${'a'.repeat(64)}` },
  { id: 'approve', type: 'approval' }, { id: 'loop', type: 'map', collection: '${[1]}', maxItems: 1, maxConcurrency: 1, failurePolicy: { mode: 'fail-fast' }, body: task('item') }];
const flow = nodes => ({ apiVersion: 'v1.1', name: 'Error exit', nodes });
const translate = definition => translateNativeDefinition({ flowId: 'flow', version: 1, definition });
for (const step of steps) for (const catches of [false, true]) test(`${step.type} accepts ${catches ? 'an error exit' : 'no error exit'} and translates it unchanged`, () => {
  const node = { ...step, next: 'notify', ...(catches ? { onError: { next: 'notify' } } : {}) };
  const d = flow([node, task('notify')]);
  assert.equal(validateFlowDefinitionSchema(d).ok, true);
  assert.deepEqual(validateFlowDefinition(d, { nativeFlow: true }).errors, []);
  assert.doesNotThrow(() => assertNativeStartable(d));
  assert.deepEqual(translate(d).definition.graph.nodes[0].onError, node.onError);
});
for (const step of [{ id: 'wait', type: 'wait', duration: 'PT1S' }, { id: 'seq', type: 'sequence', steps: ['notify'] },
  { id: 'par', type: 'parallel', branches: ['notify', 'other'] }, { id: 'choice', type: 'branch', arms: [{ when: 'true', next: 'notify' }], default: 'other' }]) {
  test(`${step.type} refuses an error exit`, () => {
    const d = flow([{ ...step, onError: { next: 'notify' } }, task('notify'), task('other')]);
    assert.equal(validateFlowDefinitionSchema(d).ok, false);
    assert.throws(() => translate(d), { code: 'NATIVE_DEFINITION_REJECTED' });
  });
}
for (const exit of [{}, { next: 'notify', extra: true }, { next: '' }, [], null, 'notify']) test(`error exit shape is exact: ${JSON.stringify(exit)}`, () => {
  const d = flow([{ ...task('pay'), onError: exit }, task('notify')]);
  assert.equal(validateFlowDefinitionSchema(d).ok, false);
  assert.throws(() => translate(d), { code: 'NATIVE_DEFINITION_REJECTED' });
});
test('map bodies and the run failure task refuse an error exit', () => {
  for (const body of [task('item'), steps[1]]) {
    const d = flow([{ ...steps[3], body: { ...body, onError: { next: 'notify' } } }, task('notify')]);
    assert.equal(validateFlowDefinitionSchema(d).ok, false);
    assert.throws(() => translate(d), { code: 'NATIVE_DEFINITION_REJECTED' });
  }
  const d = { ...flow([task('pay')]), onFailure: { ...task('handler'), onError: { next: 'pay' } } };
  assert.equal(validateFlowDefinitionSchema(d).ok, false);
  assert.throws(() => translate(d), { code: 'NATIVE_DEFINITION_REJECTED' });
});
test('missing targets and cycles through the error exit identify the step', () => {
  const d = flow([{ ...task('pay'), onError: { next: 'missing' } }]);
  assert.deepEqual(validateFlowDefinition(d).errors.map(({ code, nodeId }) => ({ code, nodeId })), [{ code: 'FLW-E003', nodeId: 'pay' }]);
  d.nodes[0].onError.next = 'pay';
  assert.deepEqual(validateFlowDefinition(d).errors.map(({ code, nodeId }) => ({ code, nodeId })), [{ code: 'FLW-E002', nodeId: 'pay' }]);
});
test('error-only targets are reachable and concurrent branches cannot share them', () => {
  const d = flow([{ ...task('pay'), onError: { next: 'notify' } }, task('notify')]);
  assert.doesNotThrow(() => assertNativeStartable(d));
  assert.doesNotThrow(() => translate(d));
  d.nodes.unshift({ id: 'parallel', type: 'parallel', branches: ['pay', 'other'] });
  d.nodes.push({ ...task('other'), onError: { next: 'notify' } });
  assert.throws(() => assertNativeStartable(d), error => error.errors.some(e => e.nodeId === 'notify' && e.params.reason === 'shared_step'));
});

test('the documented payment example passes the product schema, semantics and startability', async () => {
  const { readFileSync } = await import('node:fs');
  const { parse } = await import('yaml');
  const text = readFileSync(new URL('../../docs-site/guide/step-error-exits.md', import.meta.url), 'utf8');
  const example = parse(text.match(/```yaml example=payment-error-exit\n([\s\S]*?)```/)[1]);
  assert.equal(validateFlowDefinitionSchema(example).ok, true);
  assert.deepEqual(validateFlowDefinition(example, { nativeFlow: true }).errors, []);
  assert.doesNotThrow(() => assertNativeStartable(example));
  assert.doesNotThrow(() => translate(example));
});

test('the previous engine refuses error exits before starting a run', async t => {
  const { harness, identity, flowId } = await import('../support/workflow-backend.mjs');
  const calls = [];
  const h = await harness(t, { nativeAlpha: false, temporalClient: { workflow: { start: async (...args) => { calls.push(args); return {}; } } } });
  await h.store.insertVersion({ ...identity, flowId, definition: flow([{ ...task('pay'), onError: { next: 'notify' } }, task('notify')]) });
  const response = await h.request();
  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'NATIVE_DEFINITION_REJECTED');
  assert.match(response.body.message, /pay.*onError/);
  assert.equal(calls.length, 0);
});

test('error fields use the engine answer for absent data and expose code but no message', async () => {
  const { evaluate } = await import('../support/published-flow-guide.mjs');
  for (const pay of [{ output: 'paid' }, undefined]) {
    const context = { nodes: pay ? { pay } : {} };
    assert.equal(evaluate('has(nodes.pay.error)', context), false);
    assert.throws(() => evaluate('nodes.pay.error', context), /INVALID_EXPRESSION/);
  }
  const context = { nodes: { pay: { error: { code: 'TASK_TIMEOUT', nodeId: 'pay' } } } };
  assert.equal(evaluate('nodes.pay.error.code', context), 'TASK_TIMEOUT');
  assert.throws(() => evaluate('nodes.pay.error.message', context), /INVALID_EXPRESSION/);
});

test('a graph without error exits keeps the existing translation bytes', () => {
  assert.equal(JSON.stringify(translate(flow([task('pay')]))), '{"flowRef":"flow","definitionVersion":"1","definition":{"apiVersion":"v1.0","graph":{"nodes":[{"id":"pay","type":"task","taskType":"functions.invoke","input":{"actionId":"pay","params":{}}}]}}}');
});
