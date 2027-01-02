import { nativeOperationNodeId, nativeNodeStatus } from './native-run-observability.mjs';

// A configured item limit is never a progress total. Only terminal output supplies a total.
export function nativeLoopProgress(node, events = [], children = []) {
  const ended = ['completed', 'failed', 'skipped'].includes(node.status);
  const index = node.error?.index ?? node.error?.itemIndex;
  const failure = ended && Number.isInteger(index) && index >= 0 ? { failingIndex: index } : {};
  const outputItems = ended && Array.isArray(node.output?.items) ? node.output.items : null;
  const observed = new Map();
  for (const event of events) {
    if ((event.parentNodeId ?? event.nodeId ?? nativeOperationNodeId(event.operationId)) !== node.nodeId || !Number.isInteger(event.itemIndex) || event.itemIndex < 0 || event.itemIndex >= 200) continue;
    const previous = event.kind === 'node.started' ? undefined : observed.get(event.itemIndex);
    // The engine closes aborted items with a bare node.ended, without an outcome.
    const aborted = event.engineItem && event.kind === 'node.ended' && !Object.hasOwn(event, 'output') && !event.error && !event.outcome && previous?.status !== 'completed' && event.itemIndex !== index;
    const failed = Boolean(event.error) || event.kind === 'task.failed' || (event.kind === 'node.ended' && previous?.status === 'failed');
    const retryStatus = event.kind === 'task.retry_scheduled' ? 'retrying' : event.kind === 'task.scheduled' ? 'started' : null;
    const status = retryStatus ?? (aborted ? 'skipped' : failed ? 'failed' : event.kind === 'node.ended' && event.outcome === 'cancelled' ? 'skipped' : ['node.ended', 'task.completed'].includes(event.kind) ? 'completed' : previous?.status ?? 'started');
    observed.set(event.itemIndex, { index: event.itemIndex, status, result: event.output ?? event.result ?? previous?.result ?? null, error: retryStatus || status === 'completed' ? null : event.error ?? previous?.error ?? null });
  }
  for (const child of children) {
    if (child.parentNodeId !== node.nodeId || !Number.isInteger(child.itemIndex) || child.itemIndex < 0 || child.itemIndex >= 200) continue;
    const previous = observed.get(child.itemIndex);
    const childStatus = nativeNodeStatus(child.status, child);
    const status = ['completed', 'failed', 'skipped'].includes(previous?.status) ? previous.status : childStatus;
    observed.set(child.itemIndex, { index: child.itemIndex, status, result: child.output ?? child.result ?? previous?.result ?? null, error: status === 'completed' ? null : child.error ?? previous?.error ?? null,
      ...(child.reused === true ? { reused: true, startedAt: child.startedAt ?? null, endedAt: child.endedAt ?? null } : {}) });
  }
  if (outputItems) {
    const items = outputItems.map((item, index) => {
      const observedItem = observed.get(index);
      const failed = observedItem ? observedItem.status === 'failed' : item != null && typeof item === 'object' && item.error != null;
      return { index, status: observedItem?.status ?? (failed ? 'failed' : 'completed'),
        ...(observedItem?.reused ? { reused: true, startedAt: observedItem.startedAt, endedAt: observedItem.endedAt } : {}),
        result: observedItem?.result ?? (failed ? null : item), error: failed ? observedItem?.error ?? item?.error ?? null : null };
    });
    return { ended, done: items.filter(item => item.status === 'completed').length,
      failed: items.filter(item => item.status === 'failed').length, total: items.length, ...failure, items: items.slice(0, 200) };
  }
  const items = [...observed.values()].sort((a, b) => a.index - b.index);
  const failed = items.filter(item => item.status === 'failed').length;
  const done = items.filter(item => item.status === 'completed').length;
  return { ended, done, failed, items, ...failure };
}
