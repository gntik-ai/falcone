// A new group skips retained history in one seek. Existing group positions, including
// deferred deliveries, remain authoritative across subscription changes and rebalances.
export async function runEventConsumer({ consumer, committedOffsets, startOffsets, eachMessage }) {
  const initialized = new Set();
  return consumer.run({
    autoCommit: false,
    eachBatchAutoResolve: false,
    partitionsConsumedConcurrently: 2,
    eachBatch: async ({ batch, resolveOffset, heartbeat, isRunning, isStale, pause }) => {
      const { topic, partition } = batch;
      const key = JSON.stringify([topic, partition]);
      if (!initialized.has(key)) {
        initialized.add(key);
        const committed = committedOffsets[topic]?.[partition];
        const start = startOffsets[topic]?.[partition];
        if ((committed == null || committed === '-1') && start != null && batch.messages.length && BigInt(batch.messages[0].offset) < BigInt(start)) {
          consumer.seek({ topic, partition, offset: start });
          return;
        }
      }
      for (const message of batch.messages) {
        if (!isRunning() || isStale()) break;
        let paused = false;
        await eachMessage({ topic, partition, message, pause: () => { paused = true; return pause(); } });
        if (paused || isStale()) break;
        resolveOffset(message.offset);
        await heartbeat();
      }
    },
  });
}
