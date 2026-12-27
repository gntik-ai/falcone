import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { invocationAnswer } from '../../apps/control-plane/flow-function-invoke.mjs';
import { nativeFixture, workerResult, identity, tokenResponse, makeToken } from '../support/native-dispatch-fixture.mjs';

const refusal = { status: 503, code: 'busy', message: 'At capacity', detail: { reason: 'at_capacity' }, retryable: true };
function setup(worker, { remaining = 60000, issuer = () => tokenResponse() } = {}) {
  const { snapshot, input, context } = nativeFixture();
  const start = Date.parse(context.deadline) - remaining;
  let clock = start;
  const requests = [], pauses = [], authorizations = [];
  let tokens = 0;
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, now: () => clock,
    sleep: async ms => { pauses.push(ms); clock += ms; }, random: () => 0,
    fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return issuer(++tokens);
      assert.ok(clock < Date.parse(context.deadline));
      const request = JSON.parse(options.body);
      requests.push(request);
      authorizations.push(options.headers.authorization);
      return worker(request, requests.length);
    } });
  return { run: () => invoke(snapshot, input, context), requests, pauses, authorizations,
    elapsed: () => clock - start, tokenCount: () => tokens };
}

for (const remaining of [60000, 450]) test(`busy retries end at the smaller of 30 seconds and ${remaining} ms remaining`, async () => {
  const fixture = setup(() => Response.json(refusal, { status: 503 }), { remaining });
  const run = await fixture.run();
  assert.equal(fixture.elapsed(), Math.min(30000, remaining));
  assert.deepEqual(run.result, refusal);
  assert.equal(run.statusCode, 503);
  assert.equal(run.notDispatched, true);
  assert.equal(run.outcome, 'refused');
  assert.ok(fixture.pauses.every(ms => ms <= 1000));
  assert.deepEqual(fixture.pauses.slice(0, 2), [100, 200]);
  for (const request of fixture.requests) assert.deepEqual(request, fixture.requests[0]);
  assert.deepEqual(invocationAnswer({ backend: 'native', run }).body,
    { code: 'POOL_AT_CAPACITY', message: 'The function worker pool is full.', retryable: true });
});

for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']) {
  test(`${code} before connection retries the same attempt`, async () => {
    const fixture = setup((request, count) => {
      if (count === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
      return Response.json(workerResult(request));
    });
    assert.equal((await fixture.run()).status, 'success');
    assert.equal(fixture.requests.length, 2);
    assert.deepEqual(fixture.requests[0], fixture.requests[1]);
  });
}

test('an unreachable worker exhausts as retryable capacity refusal', async () => {
  const fixture = setup(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
  const run = await fixture.run();
  assert.equal(run.result.code, 'busy');
  assert.equal(run.notDispatched, true);
  assert.equal(invocationAnswer({ backend: 'native', run }).body.code, 'POOL_AT_CAPACITY');
});

for (const kind of ['reset', 'timeout', 'invalid', 'wrong-identity', 'other-busy']) test(`${kind} is never dispatched again`, async () => {
  const fixture = setup(request => {
    if (kind === 'reset') throw Object.assign(new TypeError('reset'), { cause: { code: 'ECONNRESET' } });
    if (kind === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    if (kind === 'invalid') return Response.json({});
    if (kind === 'other-busy') return Response.json({ ...refusal, detail: { reason: 'other' } }, { status: 503 });
    return Response.json({ ...workerResult(request), attempt_id: 'wrong' });
  });
  const run = await fixture.run();
  assert.equal(run.status, 'failure');
  assert.equal(run.statusCode, kind === 'timeout' ? 504 : 502);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.pauses.length, 0);
});

test('expired dispatcher tokens renew during a wait and all issued tokens are redacted', async () => {
  const issued = [];
  const fixture = setup((request, count) => count < 6
    ? Response.json(refusal, { status: 503 })
    : Response.json({ ...workerResult(request), logs: issued.slice() }), {
    issuer: count => {
      const token = makeToken({ jti: String(count) });
      issued.push(token);
      return Response.json({ access_token: token, token_type: 'Bearer', expires_in: 1 });
    },
  });
  const run = await fixture.run();
  assert.equal(run.status, 'success');
  assert.ok(fixture.tokenCount() > 1);
  assert.ok(new Set(fixture.authorizations).size > 1);
  assert.deepEqual(run.logs, issued.map(() => '[REDACTED]'));
  for (const token of issued) assert.ok(!JSON.stringify(run).includes(token));
});

test('failed renewal stops without another worker request or credential exposure', async () => {
  const fixture = setup(() => Response.json(refusal, { status: 503 }), {
    issuer: count => count === 1
      ? Response.json({ access_token: makeToken(), token_type: 'Bearer', expires_in: 1 })
      : Promise.reject(new Error('issuer secret diagnostic')),
  });
  const run = await fixture.run();
  assert.equal(run.result.error, 'DISPATCHER_TOKEN_UNAVAILABLE');
  assert.equal(run.notDispatched, true);
  assert.equal(fixture.tokenCount(), 2);
  assert.equal(fixture.requests.length, 4);
  assert.ok(!JSON.stringify(run).includes('secret diagnostic'));
});
