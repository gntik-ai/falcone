// Engine sequences are the public SSE ids; never renumber filtered events.
export const nativeRunStatus = view => ({ succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled', terminated: 'Terminated' }[view.terminalOutcome ?? view.outcome] ?? 'Running');

export function nativeNodeStatus(status, event = {}) {
  if (status === 'waiting') return event.kind === 'task.retry_scheduled' ? 'retrying' : (event.kind === 'node.waiting' || event.waitingFor === 'approval') ? 'waiting-approval' : 'started';
  return { pending: 'scheduled', ready: 'scheduled', running: 'started', done: 'completed', failed: 'failed', skipped: 'skipped', cancelled: 'skipped', 'waiting-approval': 'waiting-approval' }[status] ?? 'scheduled';
}

export function nativeOperationNodeId(operationId) {
  try { const id = JSON.parse(operationId); if (Array.isArray(id) && typeof id[0] === 'string') return id[0]; } catch { /* First activation uses the node id verbatim. */ }
  return operationId;
}

function eventNodeId(event) {
  return event.nodeId ?? nativeOperationNodeId(event.operationId);
}

export function nativeEventFrame(source, nodeStatus) {
  const event = { ...source, nodeId: eventNodeId(source) };
  if (Number.isInteger(event.itemIndex)) return (event.parentNodeId ?? event.nodeId) ? { type: 'node-progress', id: String(event.sequence), nodeId: event.parentNodeId ?? event.nodeId } : null;
  const status = { 'node.started': 'started', 'node.waiting': 'waiting-approval', 'node.ended': nodeStatus ?? (event.outcome === 'cancelled' ? 'skipped' : event.error ? 'failed' : 'completed'),
    'task.scheduled': 'scheduled', 'task.failed': 'failed', 'task.retry_scheduled': 'retrying', 'task.completed': 'completed' }[event.kind];
  if (event.kind === 'log-line' || (event.kind === 'unknown' && typeof event.message === 'string')) return { type: 'log-line', id: String(event.sequence), nodeId: event.nodeId, level: event.level ?? 'info', message: event.message ?? '', timestamp: event.at ?? null };
  if (!event.nodeId || !status) return null;
  // Preserve an absent message so live consumers can retain an earlier worker message.
  return { type: 'node-status', id: String(event.sequence), nodeId: event.nodeId, status, attemptNumber: event.attempt ?? 1,
    startedAt: event.kind === 'node.started' || event.kind === 'task.scheduled' ? event.at ?? null : null,
    completedAt: ['node.ended', 'task.failed', 'task.completed'].includes(event.kind) ? event.at ?? null : null,
    ...(event.error ? { error: typeof event.error === 'object' ? { ...event.error } : normaliseError(event.error) } : {}) };
}

function normaliseError(error) {
  return typeof error === 'object' && error ? { ...error, message: error.message ?? error.code ?? 'Step failed' } : { message: String(error) };
}

export function nativeNodes(nodes, events, runError) {
  return nodes.map(node => {
    const history = events.filter(event => eventNodeId(event) === node.nodeId && !Number.isInteger(event.itemIndex));
    const attempts = [];
    let input = node.input, output = node.output ?? node.result, error = node.error ? normaliseError(node.error) : undefined, operationId;
    for (const event of history) {
      const frame = nativeEventFrame({ ...event, nodeId: node.nodeId });
      if (Object.hasOwn(event, 'input')) input = event.input;
      if (Object.hasOwn(event, 'output') || Object.hasOwn(event, 'result')) output = event.output ?? event.result;
      if (event.error) {
        const message = event.error.code && event.error.code === error?.code && event.error.message == null ? error.message : undefined;
        error = normaliseError(message == null ? event.error : { ...event.error, message });
      }
      if (event.operationId) operationId = event.operationId;
      if (!frame) continue;
      const number = event.attempt ?? attempts.at(-1)?.attemptNumber ?? 1;
      let attempt = attempts.at(-1);
      if (!attempt || attempt.attemptNumber !== number || (event.kind === 'node.started' && attempt.completedAt)) {
        attempt = { attemptNumber: number, status: frame.status, startedAt: null, completedAt: null };
        attempts.push(attempt);
      }
      attempt.status = frame.status;
      if (frame.startedAt) attempt.startedAt ??= frame.startedAt;
      if (frame.completedAt) attempt.completedAt = frame.completedAt;
    }
    const waiting = history.findLast(event => ['node.waiting', 'node.decided', 'task.retry_scheduled'].includes(event.kind));
    const status = nativeNodeStatus(node.status, { ...history.at(-1), ...(waiting ?? {}), ...(node.waitingFor ? { waitingFor: node.waitingFor } : {}) });
    if (!error && node.status === 'failed' && runError && (!runError.nodeId || runError.nodeId === node.nodeId)) error = normaliseError(runError);
    if (!attempts.length && (node.startedAt || node.attempt)) attempts.push({ attemptNumber: node.attempt ?? 1, startedAt: node.startedAt ?? null, completedAt: node.endedAt ?? null, status });
    if (attempts.length) attempts.at(-1).status = status;
    // The comment is left out here: only the decision, who decided and when.
    // Form values come only with the run's data (include=data).
    const decision = node.decision ? { approved: node.decision.approved, decidedBy: node.decision.decidedBy, decidedAt: node.decision.decidedAt, ...(node.decision.values ? { values: node.decision.values } : {}) } : null;
    // The engine's remindersSent counts reminders that fell due, also pending, failed and dropped ones.
    // Only notice.sent says a mail was accepted; the first mail (`requested`) is not a reminder.
    const sent = history.filter(event => event.kind === 'notice.sent' && event.noticeKind !== 'requested').length;
    const reminders = Number.isInteger(node.remindersSent) ? { sent, failed: history.some(event => event.kind === 'notice.failed'), ...(node.nextReminderAt ? { nextAt: node.nextReminderAt } : {}) } : null;
    return { nodeId: node.nodeId, status, attempts, ...(node.reused === true ? { reused: true } : {}), ...(decision ? { decision } : {}), ...(reminders ? { reminders } : {}), input: input ?? null, output: output ?? null, ...(error ? { error } : {}), ...(operationId ? { operationId } : {}) };
  });
}
