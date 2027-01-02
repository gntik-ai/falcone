import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeLoopProgress } from '../../apps/control-plane-executor/src/runtime/native-loop-progress.mjs';

test('running loop counts observed indexes without inventing a total', () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'started', maxItems: 200 }, [
    { nodeId: 'loop', itemIndex: 0, kind: 'task.completed' },
    { nodeId: 'loop', itemIndex: 0, kind: 'node.ended' },
    { parentNodeId: 'loop', itemIndex: 1, kind: 'node.ended', error: { code: 'FAILED' } },
    { nodeId: 'other', itemIndex: 2, kind: 'node.ended' },
  ]);
  assert.equal(progress.done, 1);
  assert.equal(progress.failed, 1);
  assert.equal(progress.items.length, 2);
  assert.deepEqual(nativeLoopProgress({ nodeId: 'loop', status: 'started' }), { ended: false, done: 0, failed: 0, items: [] });
});
test('completed loop reads its total and item results only from the output', () => {
  assert.deepEqual(nativeLoopProgress({ status: 'completed', output: { items: [7, { error: { code: 'FAILED' } }, null] } }), {
    ended: true, done: 2, failed: 1, total: 3, items: [
      { index: 0, status: 'completed', result: 7, error: null },
      { index: 1, status: 'failed', result: null, error: { code: 'FAILED' } },
      { index: 2, status: 'completed', result: null, error: null },
    ],
  });
});
test('loop item list is bounded to 200 and fail-fast preserves the failing index', () => {
  assert.equal(nativeLoopProgress({ status: 'completed', output: { items: Array(250).fill(1) } }).items.length, 200);
  assert.equal(nativeLoopProgress({ status: 'failed', error: { index: 4 } }).failingIndex, 4);
  assert.equal(nativeLoopProgress({ status: 'failed', error: { itemIndex: 4 }, output: { items: [{ error: 'failed' }] } }).failingIndex, 4);
});

test('nested task semantics check loop bodies and failure tasks against the task catalog', async () => {
  const { validateFlowDefinition } = await import('../../packages/internal-contracts/src/flow-definition-validator.mjs');
  const task = { id: 'handler', type: 'task', taskType: 'unknown.task' };
  for (const definition of [
    { apiVersion: 'v1.1', nodes: [{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 2, maxConcurrency: 1, failurePolicy: { mode: 'continue' }, body: task }] },
    { apiVersion: 'v1.1', nodes: [{ id: 'first', type: 'task', taskType: 'http.request' }], onFailure: task },
  ]) {
    assert.ok(validateFlowDefinition(definition, { taskTypeCatalog: ['http.request'], nativeFlow: true }).errors.some(error => error.nodeId === 'handler' && error.code === 'FLW-E006'));
  }
});


test('running loop counts indexed child nodes and operation events without a total', () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'started' }, [
    { operationId: '["loop",0]', itemIndex: 0, kind: 'task.completed' },
  ], [{ parentNodeId: 'loop', itemIndex: 1, status: 'failed' }, { parentNodeId: 'other', itemIndex: 2, status: 'done' }]);
  assert.equal(progress.done, 1);
  assert.equal(progress.failed, 1);
  assert.equal(progress.items.length, 2);
});

test('fail-fast loops retain indexed results and errors after ending without output', () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'failed' }, [
    ...[0, 1, 2].map(itemIndex => ({ nodeId: 'loop', itemIndex, kind: 'task.completed', output: itemIndex })),
    { nodeId: 'loop', itemIndex: 3, kind: 'task.failed', error: { message: 'Item failed' } },
  ]);
  assert.equal(progress.ended, true);
  assert.equal(progress.total, undefined);
  assert.equal(progress.done, 3);
  assert.equal(progress.failed, 1);
  assert.equal(progress.items[2].result, 2);
  assert.deepEqual(progress.items[3].error, { message: 'Item failed' });
});

test('successful item retry replaces the earlier failure', () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'started' }, [
    { nodeId: 'loop', itemIndex: 0, kind: 'task.failed', error: { message: 'Temporary' } },
    { nodeId: 'loop', itemIndex: 0, kind: 'task.completed', output: 'Recovered' },
    { nodeId: 'loop', itemIndex: 0, kind: 'node.ended' },
  ]);
  assert.deepEqual(progress.items, [{ index: 0, status: 'completed', result: 'Recovered', error: null }]);
  assert.equal(progress.failed, 0);
});

test('an earlier running child snapshot does not erase observed completion', () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'started' }, [
    { parentNodeId: 'loop', itemIndex: 0, kind: 'task.completed', output: 'Done' },
  ], [{ parentNodeId: 'loop', itemIndex: 0, status: 'running' }]);
  assert.equal(progress.done, 1);
  assert.deepEqual(progress.items, [{ index: 0, status: 'completed', result: 'Done', error: null }]);
});

test('null and undefined error fields preserve successful item results', () => {
  const values = [{ error: null, data: 1 }, { error: undefined, data: 2 }];
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'completed', output: { items: values } });
  assert.equal(progress.done, 2);
  assert.equal(progress.failed, 0);
  assert.deepEqual(progress.items.map(item => item.result), values);
});

test('observed item status takes precedence over an error property in output', () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'completed', output: { items: [{ error: 'Application data' }, { error: null }] } }, [
    { nodeId: 'loop', itemIndex: 0, kind: 'task.completed' },
  ], [{ parentNodeId: 'loop', itemIndex: 1, status: 'failed', error: 'Actual failure' }]);
  assert.equal(progress.done, 1);
  assert.equal(progress.failed, 1);
  assert.deepEqual(progress.items[0].result, { error: 'Application data' });
  assert.equal(progress.items[1].error, 'Actual failure');
});

for (const kind of ['task.retry_scheduled', 'task.scheduled']) test(`${kind} clears a loop item's transient failure`, () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'started' }, [
    { nodeId: 'loop', itemIndex: 0, kind: 'task.failed', error: 'Temporary' },
    { nodeId: 'loop', itemIndex: 0, kind: 'task.retry_scheduled' },
    ...(kind === 'task.scheduled' ? [{ nodeId: 'loop', itemIndex: 0, kind }] : []),
  ]);
  assert.equal(progress.failed, 0);
  assert.equal(progress.items[0].status, kind === 'task.scheduled' ? 'started' : 'retrying');
  assert.equal(progress.items[0].error, null);
});

test('loop children normalize every engine node status', () => {
  const statuses = { pending: 'scheduled', ready: 'scheduled', running: 'started', waiting: 'started', done: 'completed', failed: 'failed', skipped: 'skipped', cancelled: 'skipped' };
  for (const [status, expected] of Object.entries(statuses)) {
    const progress = nativeLoopProgress({ nodeId: 'loop', status: 'started' }, [], [{ parentNodeId: 'loop', itemIndex: 0, status }]);
    assert.equal(progress.items[0].status, expected, status);
  }
});

test('continued loop items retain their reused output and original times', () => {
  const progress = nativeLoopProgress({ nodeId: 'loop', status: 'started' }, [], [
    { parentNodeId: 'loop', itemIndex: 0, status: 'done', reused: true, output: { token: '***' }, startedAt: '2027-01-01T10:00:00Z', endedAt: '2027-01-01T10:01:00Z' },
    { parentNodeId: 'loop', itemIndex: 1, status: 'ready' },
  ]);
  assert.equal(progress.done, 1);
  assert.deepEqual(progress.items[0], { index: 0, status: 'completed', result: { token: '***' }, error: null, reused: true, startedAt: '2027-01-01T10:00:00Z', endedAt: '2027-01-01T10:01:00Z' });
  assert.equal(progress.items[1].reused, undefined);
});

test('engine item closures distinguish aborted and unfinished items from completed items', () => {
  const progress = nativeLoopProgress({ nodeId: 'm', status: 'failed' }, [
    { parentNodeId: 'm', itemIndex: 0, engineItem: true, kind: 'node.started' },
    { parentNodeId: 'm', itemIndex: 0, engineItem: true, kind: 'node.ended', output: null },
    { parentNodeId: 'm', itemIndex: 1, engineItem: true, kind: 'node.started' },
    { parentNodeId: 'm', itemIndex: 1, engineItem: true, kind: 'node.ended' },
    { parentNodeId: 'm', itemIndex: 2, engineItem: true, kind: 'node.started' },
  ]);
  assert.deepEqual(progress.items.map(item => item.status), ['completed', 'skipped', 'started']);
});
