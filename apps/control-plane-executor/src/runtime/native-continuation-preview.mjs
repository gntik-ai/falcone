// This is an estimate from the saved public node snapshot, not an engine admission decision.
// resumedFrom in the accepted run remains authoritative, particularly after history retention.
export function nativeContinuationPreview(definition, rawNodes, nodes) {
  const steps = definition?.nodes ?? [];
  const raw = new Map(rawNodes.map(node => [node.nodeId, node]));
  const details = new Map(nodes.map(node => [node.nodeId, node]));
  const kept = new Set(), restarted = new Set();
  const occurrenceId = (parent, index) => {
    let id = JSON.stringify(['map', parent, index]);
    while (steps.some(step => step.id === id) || definition?.onFailure?.id === id) id = JSON.stringify([id]);
    return id;
  };
  for (const step of steps) {
    const node = raw.get(step.id), detail = details.get(step.id);
    if (!node) continue;
    if (node.status === 'done' || detail?.handledNext) {
      kept.add(step.id);
      for (const item of detail?.loop?.items ?? []) kept.add(occurrenceId(step.id, item.index));
      continue;
    }
    if (!['failed', 'cancelled'].includes(node.status)) continue;
    if (step.type === 'map' && detail?.loop?.items.length) {
      for (const item of detail.loop.items) {
        const consumed = item.index !== detail.loop.failingIndex && (item.status === 'completed' || (item.status === 'failed' && step.failurePolicy?.mode === 'continue'));
        (consumed ? kept : restarted).add(occurrenceId(step.id, item.index));
      }
    } else if (!['sequence', 'parallel', 'branch'].includes(step.type) || node.error) {
      restarted.add(step.id);
    }
    // A synchronous failure can stop a parallel before a later branch was even visited.
    // The engine restarts that branch's first step, rather than all of its descendants.
    if (step.type === 'parallel') for (const id of step.branches ?? []) {
      if (raw.get(id)?.status === 'skipped') restarted.add(id);
    }
  }
  return { kept: [...kept], restarted: [...restarted] };
}
