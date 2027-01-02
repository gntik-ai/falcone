// Approval forms and email reminders (#2540): contract, translation and decision route.
import { nativeNodes } from '../../apps/control-plane-executor/src/runtime/native-run-observability.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';
import { assertNativeStartable, translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';
import { validateFlowDefinition, validateApprovalExtensions, isReminderAddress } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';
import { validateFlowDefinitionSchema } from '../../packages/internal-contracts/src/flow-definition-schema-validator.mjs';
import { isEmailAddress } from '../../apps/workflow-worker/src/activities/email-address.mjs';

const form = [
  { name: 'amount', label: 'Amount', type: 'number', required: true },
  { name: 'reason', label: 'Reason', type: 'text', maxLength: 500 },
  { name: 'urgent', label: 'Urgent', type: 'boolean' },
  { name: 'due', label: 'Due', type: 'date' },
  { name: 'in', label: 'Team', type: 'choice', options: ['a', 'b'] },
];
const reminders = { to: ['ops@example.org'], subject: 'Please look', text: 'One purchase waits.', onStart: true, after: 'PT5M', every: 'PT1H', max: 3 };
const approval = extra => ({ apiVersion: 'v1.0', name: 'Purchase', nodes: [{ id: 'review', name: 'Check it', type: 'approval', ...extra }] });
const translate = definition => translateNativeDefinition({ flowId: 'purchase', version: 1, definition }).definition.graph.nodes;

test('a complete form and reminders are valid', () => {
  const definition = approval({ form, reminders, timeout: 'P1D' });
  assert.deepEqual(validateFlowDefinitionSchema(definition).errors, []);
  assert.deepEqual(validateFlowDefinition(definition, { nativeFlow: true }).errors, []);
  assertNativeStartable(definition);
});

const invalid = [
  ['no fields', { form: [] }, 'form'],
  ['21 fields', { form: Array.from({ length: 21 }, (_, i) => ({ name: `f${i}`, label: 'F', type: 'text' })) }, 'form'],
  ['unknown field setting', { form: [{ ...form[0], hint: 'x' }] }, 'form.0 ("amount")'],
  ['no name', { form: [{ label: 'A', type: 'text' }] }, 'form.0.name'],
  ['double name', { form: [form[0], form[0]] }, 'form.1.name ("amount")'],
  ['no label', { form: [{ name: 'a', label: '', type: 'text' }] }, 'form.0.label ("a")'],
  ['wrong type', { form: [{ name: 'a', label: 'A', type: 'integer' }] }, 'form.0.type ("a")'],
  ['required as text', { form: [{ ...form[0], required: 'yes' }] }, 'form.0.required ("amount")'],
  ['maxLength on a number', { form: [{ ...form[0], maxLength: 3 }] }, 'form.0.maxLength ("amount")'],
  ['maxLength zero', { form: [{ ...form[1], maxLength: 0 }] }, 'form.0.maxLength ("reason")'],
  ['choice without options', { form: [{ name: 'c', label: 'C', type: 'choice' }] }, 'form.0.options ("c")'],
  ['51 options', { form: [{ name: 'c', label: 'C', type: 'choice', options: Array.from({ length: 51 }, (_, i) => `${i}`) }] }, 'form.0.options ("c")'],
  ['double option', { form: [{ name: 'c', label: 'C', type: 'choice', options: ['x', 'x'] }] }, 'form.0.options ("c")'],
  ['options on text', { form: [{ ...form[1], options: ['x'] }] }, 'form.0.options ("reason")'],
  ['no recipient', { reminders: { to: [] } }, 'reminders.to'],
  ['11 recipients', { reminders: { to: Array(11).fill('a@example.org') } }, 'reminders.to'],
  ['bad address', { reminders: { to: ['a@example.org', 'Name <b@example.org>'] } }, 'reminders.to.1'],
  ['expression as address', { reminders: { to: ['${a}@example.org'] } }, 'reminders.to.0'],
  ['expression in subject', { reminders: { ...reminders, subject: 'About ${input.amount}' } }, 'reminders.subject'],
  ['expression in text', { reminders: { ...reminders, text: '${nodes.x.output}' } }, 'reminders.text'],
  ['line break in subject', { reminders: { ...reminders, subject: 'a\r\nBcc: x@example.org' } }, 'reminders.subject'],
  ['long subject', { reminders: { ...reminders, subject: 'x'.repeat(251) } }, 'reminders.subject'],
  ['long text', { reminders: { ...reminders, text: 'x'.repeat(16001) } }, 'reminders.text'],
  ['onStart as text', { reminders: { ...reminders, onStart: 'yes' } }, 'reminders.onStart'],
  ['after under five minutes', { reminders: { ...reminders, after: 'PT4M' } }, 'reminders.after'],
  ['every under five minutes', { reminders: { ...reminders, every: 'PT1S' } }, 'reminders.every'],
  ['max 11', { reminders: { ...reminders, max: 11 } }, 'reminders.max'],
  ['max without after', { reminders: { to: reminders.to, max: 1 } }, 'reminders.after'],
  ['every without max', { reminders: { to: reminders.to, after: 'PT5M', every: 'PT5M' } }, 'reminders.max'],
  ['max without every', { reminders: { to: reminders.to, after: 'PT5M', max: 2 } }, 'reminders.every'],
  ['first reminder after the time limit', { timeout: 'PT1H', reminders: { to: reminders.to, after: 'PT1H' } }, 'reminders.after'],
  ['unknown reminder setting', { reminders: { ...reminders, cc: [] } }, 'reminders'],
];
for (const [title, extra, field] of invalid) test(`publication refuses ${title} and names step and field`, () => {
  const errors = validateApprovalExtensions(approval(extra));
  assert.ok(errors.length, title);
  assert.equal(errors[0].nodeId, 'review');
  assert.equal(errors[0].params.field, field);
  assert.ok(errors[0].message.startsWith(`Step "Check it", ${field}:`), errors[0].message);
  assert.equal(validateFlowDefinition(approval(extra), { nativeFlow: true }).ok, false);
});

test('the address rule is the one of the email step', () => {
  for (const address of ['a@example.org', 'a.b+c@mail.example.org', 'a@@b', 'a b@c', '<a@b>', '.a@b', `${'a'.repeat(65)}@b`, 'a@b\r\n', '']) {
    assert.equal(isReminderAddress(address), isEmailAddress(address), address);
  }
});

test('a definition without the new parts translates byte for byte as before', () => {
  const nodes = [{ id: 'review', type: 'approval', approvers: ['user:x'], timeout: 'P1D', next: 'send' },
    { id: 'send', type: 'task', taskType: 'email.send', input: { to: ['a@example.org'], subject: 's' } }];
  assert.equal(JSON.stringify(translateNativeDefinition({ flowId: 'f', version: 1, definition: { apiVersion: 'v1.0', name: 'Old', nodes } })),
    '{"flowRef":"f","definitionVersion":"1","definition":{"apiVersion":"v1.0","graph":{"nodes":[{"id":"review","type":"approval","timeout":"P1D","next":"send"},{"id":"send","type":"task","taskType":"email.send","input":{"to":["a@example.org"],"subject":"s"}}]}}}');
});

test('reminders become the notices of the engine and the form passes unchanged', () => {
  const [node] = translate(approval({ form, reminders, timeout: 'P1D', approvers: ['user:x'] }));
  assert.equal(node.reminders, undefined);
  assert.deepEqual(node.form, form);
  const { approvalReminder, ...input } = node.notices.task.input;
  assert.deepEqual({ ...node.notices, task: { ...node.notices.task, input } }, {
    task: { taskType: 'email.send', input: { to: reminders.to, subject: reminders.subject, text: reminders.text } },
    onStart: true, remindAfter: 'PT5M', repeatEvery: 'PT1H', maxReminders: 3,
  });
  assert.equal(Buffer.from(approvalReminder.flow, 'base64url').toString(), 'Purchase');
  assert.equal(Buffer.from(approvalReminder.step, 'base64url').toString(), 'Check it');
  assert.deepEqual([approvalReminder.labelFrom, approvalReminder.timeoutMs], [1, 86400000]);
  // The engine evaluates every "${" of a task input: names that hold one must not reach it as text.
  const hostile = { ...approval({ reminders: { to: reminders.to, after: 'PT5M' } }), name: '${input.secret}' };
  assert.ok(!JSON.stringify(translate(hostile)).includes('${'));
});

test('a later step may read the values, also of a field called like an expression word', () => {
  const definition = { apiVersion: 'v1.0', name: 'x', nodes: [{ id: 'review', type: 'approval', form, next: 'choose' },
    { id: 'choose', type: 'branch', arms: [{ when: 'nodes.review.output.values.amount > 5', next: 'a' }, { when: 'nodes.review.output.values["in"] == "a"', next: 'a' }] },
    { id: 'a', type: 'task', taskType: 'http.request', input: { url: 'https://example.org', body: '${nodes.review.output.values["in"]}' } }] };
  assert.deepEqual(validateFlowDefinition(definition, { nativeFlow: true }).errors, []);
});

test('the docs example passes Falcone\'s own validation', () => {
  const guide = readFileSync(new URL('../../docs-site/guide/flows.md', import.meta.url), 'utf8');
  const section = guide.slice(guide.indexOf('### Forms and email reminders'));
  const definition = parse(/```yaml\n([\s\S]*?)```/.exec(section)[1]);
  assert.deepEqual(validateFlowDefinitionSchema(definition).errors, []);
  assert.deepEqual(validateFlowDefinition(definition, { nativeFlow: true }).errors, []);
  assertNativeStartable(definition);
  assert.equal(translate(definition)[0].notices.remindAfter, 'P1D');
});

// ---- reminder status ----
test('only accepted reminder mails count as sent: not failed, pending, dropped or the first mail', () => {
  const notice = (kind, number, noticeKind = 'reminder') => ({ kind, nodeId: 'review', number, noticeKind });
  const read = (issued, events) => nativeNodes([{ nodeId: 'review', status: 'waiting', remindersSent: issued }], events)[0].reminders;
  assert.deepEqual(read(3, [notice('notice.sent', 0, 'requested'), notice('notice.sent', 1), notice('notice.failed', 2)]), { sent: 1, failed: true });
  // The third occurrence was issued and then dropped by a decision or a cancellation: no event at all.
  assert.deepEqual(read(1, []), { sent: 0, failed: false });
});

// ---- decision route ----
const decidedAt = '2027-01-02T10:00:00.000Z';
const ANSWER = 'PRIVATE-FORM-ANSWER';
const definition = { apiVersion: 'v1.0', nodes: [{ id: 'review', type: 'approval', approvers: ['user:actor-a', 'user:actor-b'], form, reminders }] };
const people = { verified: identity, second: { ...identity, actorId: 'actor-b' }, outsider: { ...identity, actorId: 'actor-z' } };

// Follows the engine's decision route (falcone-workflow #492).
function fakeEngine({ refuse } = {}) {
  const state = { decision: null, key: null };
  return call => {
    const url = new URL(call.path, 'http://engine');
    if (url.pathname === '/runs') return { status: 201, body: { runId, acceptance: 'accepted' } };
    if (url.pathname.endsWith('/decision')) {
      if (refuse) return refuse;
      const { idempotencyKey, approved, comment, decidedBy, values } = call.body;
      if (state.decision && state.key !== idempotencyKey) return { status: 409, body: { reason: 'already_decided', decidedBy: state.decision.decidedBy, decidedAt } };
      if (values && typeof values.amount !== 'number') return { status: 422, body: { reason: 'invalid_values', field: 'amount', detail: 'invalid_type' } };
      state.key = idempotencyKey;
      state.decision = { values: values ?? {}, approved, comment: comment ?? null, decidedBy, decidedAt };
      return { status: 200, body: state.decision };
    }
    const decided = state.decision;
    if (url.pathname.endsWith('/events')) {
      const events = [{ sequence: 1, kind: 'node.waiting', nodeId: 'review' }, { sequence: 2, kind: 'notice.failed', nodeId: 'review', number: 0, noticeKind: 'requested', code: 'NOTICE_FAILED' },
        ...(decided ? [{ sequence: 3, kind: 'node.decided', nodeId: 'review', output: decided }] : [])];
      return { status: 200, body: { events, nextAfter: events.length, terminal: false } };
    }
    if (url.pathname.endsWith('/nodes')) {
      const decision = decided && { ...decided };
      if (decision && url.searchParams.get('include') !== 'data') { delete decision.comment; delete decision.values; }
      return { status: 200, body: { runId, nodes: [{ nodeId: 'review', status: decided ? 'done' : 'waiting', remindersSent: 1, ...(decided ? { decision } : { nextReminderAt: decidedAt }) }] } };
    }
    return { status: 200, body: { runId, acceptance: 'accepted', executionStatus: decided ? 'running' : 'waiting', terminalOutcome: 'none' } };
  };
}

async function started(t, options) {
  const audit = [], logged = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => logged.push(args));
  const h = await harness(t, { definition, verifiedIdentities: people, auditSink: event => audit.push(event) });
  h.respond(fakeEngine(options));
  const run = await h.request();
  assert.equal(run.status, 201);
  const base = `/v1/flows/workspaces/${identity.workspaceId}/flows/${flowId}/executions/${encodeURIComponent(run.body.executionId)}`;
  return {
    h, audit, logged, base,
    decide: (body, token = 'verified') => h.request('POST', '', body, { authorization: `Bearer ${token}` }, `${base}/signals/review`),
    read: (token = 'verified') => h.request('GET', '', {}, { authorization: `Bearer ${token}` }, base),
    sent: () => h.calls.filter(call => call.path.endsWith('/decision')),
  };
}

test('only someone who may decide gets the form of a waiting step, and the reminder status is reported', async t => {
  const run = await started(t);
  const mine = (await run.read()).body.nodes[0];
  assert.deepEqual(mine.approvalPolicy.form, form);
  assert.deepEqual(mine.reminders, { sent: 0, failed: true, nextAt: decidedAt });
  const other = await run.read('outsider');
  assert.equal(other.body.nodes[0].approvalPolicy.canDecide, false);
  assert.ok(!JSON.stringify(other.body).includes('Amount'));
});

test('a caller who may not decide is refused before any value is looked at', async t => {
  const run = await started(t);
  const answer = await run.decide({ approved: true, values: 'x'.repeat(70_000) }, 'outsider');
  assert.deepEqual([answer.status, answer.body.code], [403, 'APPROVER_NOT_ALLOWED']);
  assert.equal(run.sent().length, 0);
});

test('values reach the engine, and stay out of the audit, the logs, the answer and the history', async t => {
  const run = await started(t);
  const values = { amount: 1200.5, reason: ANSWER };
  const answer = await run.decide({ approved: true, values });
  assert.equal(answer.status, 202);
  assert.deepEqual(run.sent()[0].body.values, values);
  const [event] = run.audit.filter(entry => entry.eventType === 'flow.signal_sent');
  assert.equal(event.valuesGiven, true);
  const history = await run.h.request('GET', '', {}, {}, `/v1/flows/workspaces/${identity.workspaceId}/flows/${flowId}/executions`);
  assert.ok(!JSON.stringify([run.audit, run.logged, answer.body, history.body]).includes(ANSWER));
  // After the decision whoever may read the run sees the values, with their labels.
  const read = (await run.read('outsider')).body.nodes[0];
  assert.deepEqual(read.decision.values, values);
  assert.deepEqual(read.decision.fields[0], { name: 'amount', label: 'Amount', type: 'number' });
});

test('the engine\'s 422 comes back with field and reason, never the value', async t => {
  const run = await started(t);
  const answer = await run.decide({ approved: true, values: { amount: ANSWER } });
  assert.deepEqual([answer.status, answer.body.code, answer.body.field, answer.body.reason], [422, 'APPROVAL_VALUES_INVALID', 'amount', 'invalid_type']);
  assert.ok(!JSON.stringify([answer.body, run.logged]).includes(ANSWER));
  assert.equal(run.audit.filter(entry => entry.eventType === 'flow.signal_sent').length, 0);
  assert.equal((await run.decide({ approved: true, values: { amount: 2 } })).status, 202);
});

for (const [title, values, reason] of [['over 64 KiB', { reason: 'é'.repeat(33_000) }, 'too_large'], ['not an object', [1], 'expected_object']]) {
  test(`values ${title} are refused without calling the engine`, async t => {
    const run = await started(t);
    const answer = await run.decide({ approved: true, values });
    assert.deepEqual([answer.status, answer.body.code, answer.body.reason], [422, 'APPROVAL_VALUES_INVALID', reason]);
    assert.equal(run.sent().length, 0);
  });
}

test('of two decisions with values at once exactly one counts, and other values are not a repeat', async t => {
  const run = await started(t);
  const answers = await Promise.all([run.decide({ approved: true, values: { amount: 1 } }), run.decide({ approved: true, values: { amount: 2 } }, 'second')]);
  assert.deepEqual(answers.map(answer => answer.status).sort(), [202, 409]);
  assert.equal(run.audit.filter(entry => entry.eventType === 'flow.signal_sent').length, 1);
  const winner = answers[0].status === 202 ? ['verified', 1] : ['second', 2];
  assert.equal((await run.decide({ approved: true, values: { amount: winner[1] } }, winner[0])).status, 202);
  assert.equal((await run.decide({ approved: true, values: { amount: 9 } }, winner[0])).status, 409);
});

test('rejecting needs no values', async t => {
  const run = await started(t);
  assert.equal((await run.decide({ approved: false })).status, 202);
  assert.equal(Object.hasOwn(run.sent()[0].body, 'values'), false);
  assert.equal(run.audit.find(entry => entry.eventType === 'flow.signal_sent').valuesGiven, undefined);
});

test('an older engine that refuses the values is answered clearly', async t => {
  const run = await started(t, { refuse: { status: 400, body: { reason: 'invalid_request' } } });
  const answer = await run.decide({ approved: true, values: { amount: 1 } });
  assert.deepEqual([answer.status, answer.body.code], [422, 'APPROVAL_VALUES_UNSUPPORTED']);
  assert.match(answer.body.message, /older than approval forms/);
});
