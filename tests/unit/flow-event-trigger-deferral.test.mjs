import test from 'node:test';
import assert from 'node:assert/strict';
import { createFlowTriggerRegistry, createTriggerStore } from '../../apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs';

const identity = { tenantId: 'tenant', workspaceId: 'workspace' };
const trigger = { kind: 'platform-event', topic: 'orders' };
const quotaError = () => Object.assign(new Error('quota'), { code: 'QUOTA_EXCEEDED', statusCode: 429 });

async function setup({ store = createTriggerStore() } = {}) {
  let clock = Date.now() + 1000, handler, failure = quotaError(), commitFailure = false;
  const events = [], starts = [], timers = new Map(), logs = [];
  const message = { offset: '7', timestamp: String(clock), value: Buffer.from('{"order":1}') };
  const consumer = {
    async subscribe() {}, async run(options) { handler = options.eachMessage; }, async stop() {}, async disconnect() {},
    async commitOffsets([position]) { events.push(['commit', position.offset]); if (commitFailure) throw new Error('commit unavailable'); },
    seek(position) { events.push(['seek', position.offset]); },
  };
  const registry = createFlowTriggerRegistry({ store, kafkaConsumerFactory: async () => consumer, now: () => clock,
    timers: { setTimeout(callback, delay) { const id = {}; timers.set(id, { callback, delay }); return id; }, clearTimeout(id) { timers.delete(id); } },
    logger: { error(...args) { logs.push(args); }, info(...args) { logs.push(args); } },
    async startTriggeredExecution(args) { if (args.flowId === 'denied' && failure) throw failure; starts.push(args); },
  });
  await registry.registerTriggers('denied', 1, [trigger], identity);
  await registry.registerTriggers('allowed', 1, [trigger], identity);
  return { registry, events, starts, logs, timers, store,
    deliver: () => handler({ topic: 'evt.workspace.orders', partition: 0, message, pause() { events.push(['pause']); return () => events.push(['resume']); } }),
    allow() { failure = null; }, fail(error) { failure = error; },
    set commitFailure(value) { commitFailure = value; },
    advance(ms) { clock += ms; },
    fireTimer() { const [id, timer] = timers.entries().next().value; timers.delete(id); clock += timer.delay; timer.callback(); return timer.delay; },
  };
}

test('transient and quota failures checkpoint the current offset and back off for at most ten minutes', async () => {
  const h = await setup();
  try {
    await h.deliver();
    assert.deepEqual(h.starts.map(args => args.flowId), ['allowed']);
    assert.equal(typeof h.starts[0].startedActor, 'string');
    assert.deepEqual(h.events, [['commit', '7'], ['seek', '7'], ['pause']]);
    const delays = [];
    while (h.timers.size) { delays.push(h.fireTimer()); await h.deliver(); }
    assert.deepEqual(delays.slice(0, 7), [1000, 2000, 4000, 8000, 16000, 32000, 60000]);
    assert.equal(delays.reduce((sum, delay) => sum + delay, 0), 600000);
    assert.deepEqual(h.events.at(-1), ['commit', '8']);
    assert.equal(h.logs.filter(args => args[1]?.result === 'missed').length, 1);
    assert.equal(h.starts.length, 1, 'successful registrations are not started again on retry');
  } finally { await h.registry.close(); }
});

test('a passing non-quota failure holds its offset and does not skip another registration', async () => {
  const h = await setup();
  try {
    h.fail(new Error('Engine unavailable'));
    await h.deliver();
    assert.deepEqual(h.starts.map(args => args.flowId), ['allowed']);
    assert.equal(h.timers.size, 1);
    h.allow(); h.fireTimer(); await h.deliver();
    assert.deepEqual(h.starts.map(args => args.flowId), ['allowed', 'denied']);
    assert.deepEqual(h.events.at(-1), ['commit', '8']);
  } finally { await h.registry.close(); }
});

test('permanent refusal is acknowledged and replay does not repeat either start', async () => {
  const h = await setup();
  try {
    h.fail(Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'FORBIDDEN' }));
    await h.deliver(); await h.deliver();
    assert.deepEqual(h.starts.map(args => args.flowId), ['allowed']);
    assert.equal(h.timers.size, 0);
    assert.equal(h.logs.filter(args => args[1]?.result === 'FORBIDDEN').length, 1);
    assert.deepEqual(h.events.at(-1), ['commit', '8']);
  } finally { await h.registry.close(); }
});

test('failed acknowledgements replay durable results and close clears partition timers', async () => {
  const h = await setup();
  h.commitFailure = true;
  await h.deliver();
  assert.equal(h.timers.size, 1);
  h.commitFailure = false; h.allow(); h.fireTimer(); await h.deliver();
  await h.deliver();
  assert.equal(h.starts.length, 2);
  await h.registry.close();
  assert.equal(h.timers.size, 0);
});

test('production consumer disables implicit commits and processes independent partitions concurrently', async () => {
  const { readFile } = await import('node:fs/promises');
  const main = await readFile(new URL('../../apps/control-plane-executor/src/runtime/main.mjs', import.meta.url), 'utf8');
  const runner = await readFile(new URL('../../apps/control-plane-executor/src/runtime/flow-event-consumer.mjs', import.meta.url), 'utf8');
  assert.match(runner, /autoCommit: false/);
  assert.match(runner, /partitionsConsumedConcurrently: 2/);
  assert.match(main, /runEventConsumer\(/);
  assert.match(main, /fromBeginning: true/);
  assert.match(main, /seek:\s*\([^)]*\)\s*=>\s*consumer\.seek\(/);
});

test('an unavailable topic cannot poison healthy subscriptions and removal heals without restart', async () => {
  const store = createTriggerStore(), consumers = [];
  let unavailable = true, failRun = false;
  const registry = createFlowTriggerRegistry({ store, logger: { error() {} }, kafkaConsumerFactory: async () => {
    const consumer = { topics: [], running: false,
      async subscribe({ topics }) { this.topics.push(...topics); if (topics.includes('evt.workspace.missing') && unavailable) throw new Error('UNKNOWN_TOPIC_OR_PARTITION'); },
      async run() { if (failRun) throw new Error('run failed'); this.running = true; },
      async stop() { this.running = false; }, async disconnect() { this.running = false; },
    }; consumers.push(consumer); return consumer;
  } });
  try {
    await registry.registerTriggers('healthy', 1, [trigger], identity);
    await registry.registerTriggers('bad', 1, [{ kind: 'platform-event', topic: 'missing' }], identity);
    const healthy = consumers.find(c => c.running);
    assert.deepEqual(healthy.topics, ['evt.workspace.orders']);
    await registry.refreshConsumerSubscriptions();
    assert.equal(healthy.running, true, 'retrying a missing topic leaves the healthy consumer running');
    await registry.deregisterTriggers('bad', identity);
    assert.equal(healthy.running, true, 'removing the failed registration leaves a live consumer');
    await registry.registerTriggers('bad', 1, [{ kind: 'platform-event', topic: 'missing' }], identity);
    unavailable = false;
    await registry.refreshConsumerSubscriptions();
    assert.deepEqual(consumers.at(-1).topics, ['evt.workspace.orders', 'evt.workspace.missing']);
    failRun = true;
    await assert.rejects(registry.deregisterTriggers('bad', identity), /run failed/);
    failRun = false;
    await registry.refreshConsumerSubscriptions();
    assert.deepEqual(consumers.at(-1).topics, ['evt.workspace.orders']);
    assert.equal(consumers.at(-1).running, true);
    assert.equal(consumers.filter(c => c.running).length, 1);
  } finally { await registry.close(); }
});
