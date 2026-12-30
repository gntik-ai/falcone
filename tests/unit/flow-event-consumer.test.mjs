import test from 'node:test';
import assert from 'node:assert/strict';
import { runEventConsumer } from '../../apps/control-plane-executor/src/runtime/flow-event-consumer.mjs';
import { createFlowTriggerRegistry, createTriggerStore } from '../../apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs';

async function fixture(committedOffsets = {}) {
  const seeks = [], delivered = [], resolved = [];
  let options;
  await runEventConsumer({ consumer: { async run(args) { options = args; }, seek(position) { seeks.push(position); } },
    startOffsets: { events: { 0: '500000' } }, committedOffsets,
    eachMessage: async ({ message }) => { delivered.push(message.offset); },
  });
  const batch = async offsets => options.eachBatch({ batch: { topic: 'events', partition: 0, messages: offsets.map(offset => ({ offset })) },
    resolveOffset: offset => resolved.push(offset), heartbeat: async () => {}, isRunning: () => true, isStale: () => false, pause: () => () => {},
  });
  return { batch, seeks, delivered, resolved, options };
}

test('new subscriptions skip retained history in one seek before delivering any old messages', async () => {
  const f = await fixture({ events: { 0: '-1' } });
  await f.batch(['0', '1', '2']);
  assert.deepEqual(f.seeks, [{ topic: 'events', partition: 0, offset: '500000' }]);
  assert.deepEqual(f.delivered, []);
  await f.batch(['500000', '500001']);
  assert.deepEqual(f.delivered, ['500000', '500001']);
  assert.equal(f.options.autoCommit, false);
});

test('committed retry positions survive consumer replacement without a publication seek', async () => {
  const f = await fixture({ events: { 0: '5' } });
  await f.batch(['5', '6', '7']);
  assert.deepEqual(f.seeks, []);
  assert.deepEqual(f.delivered, ['5', '6', '7']);
});

test('in-memory resume on an already running flow preserves queued publication offsets', async () => {
  const store = createTriggerStore();
  const scope = { tenantId: 'tenant', workspaceId: 'workspace', flowId: 'flow' };
  await store.upsertRegistration({ ...scope, version: 1, triggerId: 'event', triggerType: 'platform_event', startOffsets: { 0: '0' } });
  await store.pauseEvents({ ...scope, paused: false, offsets: { event: { 0: '8' } } });
  const [row] = await store.listEventRegistrations(scope);
  assert.deepEqual(row.start_offsets, { 0: '0' });
  assert.equal(row.resume_after, null);
  await store.pauseEvents({ ...scope, paused: true });
  await store.upsertRegistration({ ...scope, version: 2, triggerId: 'new-event', triggerType: 'platform_event' });
  assert.ok((await store.listEventRegistrations(scope)).every(row => row.paused));
});


test('subscription replacement uses the earliest publication offset of every topic', async () => {
  const runs = [];
  let offset = '500';
  const registry = createFlowTriggerRegistry({ getTopicOffsets: async () => ({ 0: offset }),
    kafkaConsumerFactory: async () => ({ async subscribe() {}, async run(options) { runs.push(options); }, async stop() {}, async disconnect() {} }),
  });
  const identity = { tenantId: 'tenant', workspaceId: 'workspace' };
  try {
    await registry.registerTriggers('first', 1, [{ kind: 'platform-event', topic: 'events' }], identity);
    offset = '1000';
    await registry.registerTriggers('second', 1, [{ kind: 'platform-event', topic: 'events' }], identity);
    await registry.registerTriggers('third', 1, [{ kind: 'platform-event', topic: 'other' }], identity);
    assert.deepEqual(runs.at(-1).startOffsets, { 'evt.workspace.events': { 0: '500' }, 'evt.workspace.other': { 0: '1000' } });
  } finally { await registry.close(); }
});

test('a deferred delivery holds the remainder of its batch without resolving its offset', async () => {
  const delivered = [], resolved = [];
  let options, pauses = 0;
  await runEventConsumer({ consumer: { async run(args) { options = args; } }, committedOffsets: {}, startOffsets: {},
    eachMessage: async ({ message, pause }) => { delivered.push(message.offset); pause(); },
  });
  await options.eachBatch({ batch: { topic: 'events', partition: 0, messages: ['5', '6', '7'].map(offset => ({ offset })) },
    resolveOffset: offset => resolved.push(offset), heartbeat: async () => {}, isRunning: () => true, isStale: () => false,
    pause: () => { pauses++; return () => {}; },
  });
  assert.deepEqual(delivered, ['5']);
  assert.deepEqual(resolved, []);
  assert.equal(pauses, 1);
});
