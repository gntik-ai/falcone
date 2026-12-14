import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verify } from '../../../docs/contracts/serverless/execution-credential/reference-verifier.mjs';

const load = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const fixtures = load('./fixtures.json');
const document = readFileSync(new URL('../../../docs/contracts/host-event-publish-api.md', import.meta.url), 'utf8');
const base = load('../../../docs/contracts/serverless/execution-credential/fixtures/v1-valid.json')[0];
const grant = { family: 'event', interface: 'falcone:host/events@0.1.0', scope: { topics: ['orders'] } };
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};
const errors = new Map(fixtures.errors.map((response) => [response.body.error.code, response]));
function setup() {
  const { claims, context } = structuredClone(base);
  claims.allowed_capabilities = [structuredClone(grant)];
  context.pinned_grants = [structuredClone(grant)];
  context.requested_capability = structuredClone(grant);
  return { claims, context, logicalInvocationKey: 'invocation-a', resource: { tenant: 'tenant-a', workspace: 'workspace-a' }, available: true };
}

// Pure contract model: no HTTP endpoint, credential issuance or destination writes.
function publisher() {
  const records = new Map();
  function publish(request, state) {
    const fields = ['destination', 'type', 'payload', 'sequence', 'tenant', 'workspace', 'tenantid', 'workspaceid'];
    if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some((key) => !fields.includes(key))
      || !['destination', 'type'].every((key) => typeof request[key] === 'string' && request[key].length > 0)
      || !Object.hasOwn(request, 'payload') || !Number.isSafeInteger(request.sequence) || request.sequence < 1) return errors.get('invalid-request');
    if (Buffer.byteLength(JSON.stringify(request)) > 270336) return errors.get('payload-too-large');
    if (!state.available) return errors.get('unavailable');
    const result = verify(state.claims, state.context);
    if (result.verdict !== 'accept') {
      return errors.get(['capabilities-outside-grants', 'requested-capability-not-allowed'].includes(result.reason)
        ? 'denied-destination' : 'expired-or-stale-credential');
    }
    if (!state.logicalInvocationKey) return errors.get('expired-or-stale-credential');
    const { claims, context, resource } = state;
    if (context.requested_capability.family !== 'event'
      || context.requested_capability.interface !== 'falcone:host/events@0.1.0'
      || !context.requested_capability.scope.topics.includes(request.destination)
      || resource.tenant !== claims.tenant || resource.workspace !== claims.workspace) return errors.get('denied-destination');
    if (Buffer.byteLength(JSON.stringify(request.payload)) > 262144) return errors.get('payload-too-large');
    const key = canonical([claims.tenant, claims.workspace, state.logicalInvocationKey, claims.attempt, request.sequence]);
    const content = canonical([request.destination, request.type, request.payload]);
    const prior = records.get(key);
    if (prior) return prior.content === content ? prior.response : errors.get('publication-conflict');
    const response = { status: 202, body: { eventId: records.size === 0 ? 'event-a' : `event-${records.size + 1}` } };
    records.set(key, { tenant: claims.tenant, workspace: claims.workspace, logicalInvocationKey: state.logicalInvocationKey,
      attempt: claims.attempt, revision: claims.revision, destination: request.destination, sequence: request.sequence, content, response });
    return response;
  }
  return { publish, records };
}

test('v1 pins endpoint, byte limits, scope source, deduplication and error fixtures', () => {
  for (const text of ['Version: 1.', 'POST /internal/v1/host/events/publish', '262144 bytes', '270336 bytes',
    'serverless/execution-credential/README.md', 'scope.topics', 'allowed_capabilities', 'pinned_grants',
    '(tenant, workspace, logical invocation key, attempt id, sequence)', 'MUST NOT select scope']) assert.ok(document.includes(text), text);
  const expected = [[400, 'invalid-request'], [401, 'expired-or-stale-credential'], [403, 'denied-destination'],
    [409, 'publication-conflict'], [413, 'payload-too-large'], [503, 'unavailable']];
  assert.deepEqual(fixtures.errors, expected.map(([status, code]) => ({ status, body: { error: { code } } })));
  for (const [status, code] of expected) assert.ok(document.includes(`| ${status} | \`${code}\` |`));
});

test('forged request and payload scope fields cannot change recorded destination scope', () => {
  const { publish, records } = publisher();
  assert.deepEqual(publish(fixtures.request, setup()), fixtures.accepted);
  const record = [...records.values()][0];
  assert.deepEqual([record.tenant, record.workspace, record.logicalInvocationKey, record.attempt, record.revision, record.destination, record.sequence],
    ['tenant-a', 'workspace-a', 'invocation-a', 'attempt-a', 'revision-a', 'orders', 1]);
});

for (const [name, mutate, code] of [
  ['ungranted destination', (r) => { r.destination = 'other'; }, 'denied-destination'],
  ['prefix destination', (r) => { r.destination = 'orders/other'; }, 'denied-destination'],
  ['cross-workspace resource', (r, s) => { s.resource.workspace = 'other'; }, 'denied-destination'],
  ['missing allowed grant', (r, s) => { s.claims.allowed_capabilities = []; }, 'denied-destination'],
  ['grant outside pinned revision', (r, s) => { s.context.pinned_grants[0].scope.topics = ['other']; }, 'denied-destination'],
  ['expired credential', (r, s) => { s.context.now = s.claims.exp; }, 'expired-or-stale-credential'],
  ['stale attempt', (r, s) => { s.context.attempt_state = 'completed'; }, 'expired-or-stale-credential'],
  ['wrong audience', (r, s) => { s.claims.aud = 'other'; }, 'expired-or-stale-credential'],
  ['wrong revision', (r, s) => { s.claims.revision = 'other'; }, 'expired-or-stale-credential'],
  ['credential tenant mismatch', (r, s) => { s.claims.tenant = 'forged'; }, 'expired-or-stale-credential'],
  ['credential workspace mismatch', (r, s) => { s.claims.workspace = 'forged'; }, 'expired-or-stale-credential'],
  ['missing invocation record', (r, s) => { s.logicalInvocationKey = null; }, 'expired-or-stale-credential'],
  ['unavailable state', (r, s) => { s.available = false; }, 'unavailable'],
  ['zero sequence', (r) => { r.sequence = 0; }, 'invalid-request'],
  ['unsafe sequence', (r) => { r.sequence = 9007199254740992; }, 'invalid-request'],
  ['unknown field', (r) => { r.extra = true; }, 'invalid-request'],
  ['missing payload', (r) => { delete r.payload; }, 'invalid-request'],
  ['empty event type', (r) => { r.type = ''; }, 'invalid-request'],
]) {
  test(`rejects ${name} without recording an event`, () => {
    const request = structuredClone(fixtures.request);
    const state = setup();
    mutate(request, state);
    const { publish, records } = publisher();
    assert.deepEqual(publish(request, state), errors.get(code));
    assert.equal(records.size, 0);
  });
}

test('payload size is inclusive and measured in UTF-8 bytes including JSON quotes', () => {
  for (const [payload, accepted] of [['a'.repeat(262142), true], ['a'.repeat(262143), false],
    ['é'.repeat(131071), true], ['é'.repeat(131072), false], [null, true]]) {
    const result = publisher().publish({ ...fixtures.request, payload }, setup());
    assert.equal(result.status, accepted ? 202 : 413);
  }
  assert.equal(publisher().publish({ ...fixtures.request, type: 'a'.repeat(270336) }, setup()).status, 413);
  const boundary = { ...fixtures.request, type: '' };
  boundary.type = 'a'.repeat(270336 - Buffer.byteLength(JSON.stringify(boundary)));
  assert.equal(Buffer.byteLength(JSON.stringify(boundary)), 270336);
  assert.equal(publisher().publish(boundary, setup()).status, 202);
  boundary.type += 'a';
  assert.equal(publisher().publish(boundary, setup()).status, 413);
});

test('transport retries return the original id, conflicts reject, and new attempts have separate sequence spaces', () => {
  const { publish, records } = publisher();
  const request = structuredClone(fixtures.request);
  assert.deepEqual(publish(request, setup()), fixtures.accepted);
  request.payload = { order: 42, workspaceid: 'forged', tenantid: 'forged' };
  assert.deepEqual(publish(request, setup()), fixtures.accepted);
  assert.equal(records.size, 1);
  assert.deepEqual(publish({ ...request, type: 'changed' }, setup()), errors.get('publication-conflict'));
  const expired = setup();
  expired.context.now = expired.claims.exp;
  assert.deepEqual(publish(request, expired), errors.get('expired-or-stale-credential'));
  assert.equal(publish({ ...request, sequence: 2 }, setup()).status, 202);
  const next = setup();
  next.claims.attempt = next.context.attempt = next.context.handle_registry[0].attempt = 'attempt-b';
  assert.equal(publish(request, next).status, 202);
  assert.equal(records.size, 3);
});
