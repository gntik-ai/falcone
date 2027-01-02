// The mail of an approval reminder (#2540). The engine sends it as an email.send task of its own: the
// fixed input written at publication, plus the `notice` data the engine adds. The mail never holds run
// data, input or form values, and its addresses are never logged.

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const MAX_SUBJECT_CHARS = 300;
// Anything that could start a new line or a new header.
const LINE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/** A claimed task says nothing about notices: the engine's operation id and `notice` data do. */
export function isApprovalReminder(task) {
  if (task?.type !== 'email.send' || task.operationId === task.nodeId) return false;
  if (!isObject(task.input?.notice) || !isObject(task.input.approvalReminder)) return false;
  try { return JSON.parse(task.operationId)[0] === 'approval-notice'; } catch { return false; }
}

const decoded = (value) => Buffer.from(String(value ?? ''), 'base64url').toString('utf8').replace(LINE_UNSAFE, ' ').trim();
const minute = (time) => `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// The console address is a setting of the worker. It is never taken from a request.
export function consoleUrlSetting(value) {
  if (value === undefined || value === '') return undefined;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid console URL');
  return url.href.replace(/\/+$/, '');
}

/**
 * @param {{ to: string[], subject?: string, text?: string, notice: object, approvalReminder: object }} input
 * @param {{ consoleUrl?: string, run?: { executionId?: string, flowId?: string }, runId: string, workspaceId: string }} where
 *   `run` and `runId` are the run that holds the step (a sub-flow's own run, not its parent's)
 * @returns {{ to: string[], subject: string, body: string }} the parameters of email.send
 */
export function reminderMail({ to, subject, text, notice, approvalReminder }, { consoleUrl, run, runId, workspaceId }) {
  const flow = decoded(approvalReminder.flow);
  const step = decoded(approvalReminder.step);
  const label = notice.number >= approvalReminder.labelFrom ? `Reminder ${Number(notice.number)}` : undefined;
  const title = subject ?? `Approval waiting: ${flow} - ${step}`;
  const due = Number.isFinite(approvalReminder.timeoutMs) && Number.isFinite(Date.parse(notice.startedAt))
    ? minute(Date.parse(notice.startedAt) + approvalReminder.timeoutMs) : 'no time limit';
  const link = consoleUrl && run?.flowId && run.executionId
    ? `Open the run: ${consoleUrl}/console/flows/${encodeURIComponent(run.flowId)}/runs/${encodeURIComponent(run.executionId)}?workspaceId=${encodeURIComponent(workspaceId)}`
    : `Run: ${run?.executionId ?? runId}`;
  return {
    to,
    subject: (label ? `${label}: ${title}` : title).replace(LINE_UNSAFE, ' ').slice(0, MAX_SUBJECT_CHARS),
    body: [
      ...(label ? [label, ''] : []),
      text ?? 'A flow is waiting for a decision.', '',
      `Flow: ${flow}`, `Step: ${step}`, `Due: ${due}`, link, '',
    ].join('\n'),
  };
}
