import test from 'node:test';
import assert from 'node:assert/strict';
import { createActivationHandlers } from '../../../src/functions/activation-handlers.mjs';
import { acceptActivation } from '../../../src/admission/activation-acceptance.mjs';
const context = { tenant_id: 'tenant', workspace_id: 'workspace' };
const request = { resourceId: 'function', activationId: 'activation', idempotencyKey: 'key' };
const fixed = { now: () => new Date('2026-12-17T00:00:00Z'), requestId: () => 'request-123' };
const record = { ...context, activation_id: 'activation', status: 'succeeded', result: { value: 7 } };

test('submit waits for committed acceptance and returns the exact port ID', async () => {
  let commit;
  const barrier = new Promise(resolve => { commit = resolve; });
  let stored;
  const handlers = createActivationHandlers({ admission: args => acceptActivation({ ...args, store: {
    async accept(value) { stored = value; await barrier; },
  } }) });
  let settled = false;
  const response = handlers.submit(request, context).then(value => { settled = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  commit();
  assert.deepEqual(await response, { statusCode: 202, body: { activationId: stored.activation_id } });
});

for (const mode of ['unconfigured', 'commit failure', 'rejection', 'false success', 'empty ID']) {
  test(`submit fails closed on ${mode} without exposing an activation ID`, async () => {
    const admission = mode === 'unconfigured' ? undefined : async () => {
      if (mode === 'false success') return { committed: false, activationId: 'secret' };
      if (mode === 'empty ID') return '';
      throw Object.assign(new Error(mode), { activationId: 'secret' });
    };
    const response = await createActivationHandlers({ admission }).submit(request, context);
    assert.ok(response.statusCode >= 400);
    assert.equal('activationId' in response.body, false);
    assert.equal(JSON.stringify(response).includes('secret'), false);
  });
}

test('retrieval uses only verified scope and projects terminal result', async () => {
  const handlers = createActivationHandlers({ activations: { async find(query) {
    assert.deepEqual(query, { ...context, activation_id: 'activation' });
    return record;
  } } });
  assert.deepEqual(await handlers.retrieve({ ...request, tenant_id: 'forged', workspace_id: 'forged' }, context),
    { statusCode: 200, body: { activationId: 'activation', status: 'succeeded', result: { value: 7 } } });
});

for (const field of ['tenant_id', 'workspace_id']) {
  test(`cross-scope ${field} and forged request fields have the same response as absence`, async () => {
    const handlers = createActivationHandlers({ ...fixed, activations: { async find() { return record; } } });
    const missing = await createActivationHandlers(fixed).retrieve(request, context);
    const forged = { ...request, ...context, params: context, query: context, body: context, headers: context };
    assert.deepEqual(await handlers.retrieve(forged, { ...context, [field]: 'other' }), missing);
  });
}

test('non-terminal retrieval never includes a stored result', async () => {
  const handlers = createActivationHandlers({ activations: { async find() { return { ...record, status: 'running' }; } } });
  assert.deepEqual((await handlers.retrieve(request, context)).body, { activationId: 'activation', status: 'running' });
});

test('missing verified context refuses before accessing either port', async () => {
  const fail = () => { assert.fail('port must not be called'); };
  const handlers = createActivationHandlers({ admission: fail, activations: { find: fail } });
  assert.equal((await handlers.submit({ ...request, ...context }, {})).statusCode, 401);
  assert.equal((await handlers.retrieve({ ...request, ...context }, {})).statusCode, 401);
});
