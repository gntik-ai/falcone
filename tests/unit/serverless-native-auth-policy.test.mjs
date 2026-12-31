import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

function setup(worker, { remaining = 30000 } = {}) {
  const { snapshot, input, context } = nativeFixture();
  const start = Date.parse(context.deadline) - remaining;
  let clock = start;
  let issued = 0;
  const requests = [], authorizations = [], pauses = [];
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, metricPool: 'pool_1',
    now: () => clock, random: () => 0,
    sleep: async ms => { clock += ms; pauses.push(ms); },
    fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse({ jti: String(++issued) });
      const request = JSON.parse(options.body);
      requests.push(request);
      authorizations.push(options.headers.authorization);
      return worker(request, requests.length);
    },
  });
  return { run: options => invoke(snapshot, input, context, options), requests, authorizations, pauses,
    elapsed: () => clock - start, issued: () => issued };
}
const refused = (status = 401, reason = 'service_identity_denied') => Response.json({ code: 'unauthorized', reason }, { status });

for (const status of [401, 403]) test(`HTTP ${status} renews the token and retries the same envelope`, async t => {
  const logs = [];
  t.mock.method(console, 'warn', line => logs.push(JSON.parse(line)));
  const f = setup((request, count) => count === 1 ? refused(status, 'pool_scope_mismatch') : Response.json(workerResult(request)));
  assert.equal((await f.run()).status, 'success');
  assert.equal(f.issued(), 2);
  assert.notEqual(f.authorizations[0], f.authorizations[1]);
  assert.deepEqual(f.requests[0], f.requests[1]);
  assert.deepEqual(f.pauses, [100]);
  assert.deepEqual(logs, [{ event: 'native_worker_auth_refused', pool: 'pool_1', status, reason: 'pool_scope_mismatch' }]);
});

for (const remaining of [30000, 450]) test(`authentication retries respect the time bound with ${remaining} ms remaining`, async t => {
  const logs = [];
  t.mock.method(console, 'warn', line => logs.push(JSON.parse(line)));
  const f = setup(() => refused(), { remaining });
  const result = await f.run();
  assert.equal(result.error.type, 'NATIVE_WORKER_AUTH_FAILED');
  assert.equal(result.statusCode, 502);
  assert.equal(f.elapsed(), Math.min(10000, remaining));
  assert.equal(logs.length, f.requests.length);
  assert.equal(f.issued(), f.requests.length);
  assert.deepEqual(f.pauses.slice(0, 2), [100, 200]);
});

for (const gate of ['startWithinMs', 'mayStart']) test(`${gate} prevents another dispatch after authentication refusal`, async t => {
  t.mock.method(console, 'warn', () => {});
  const f = setup(() => refused());
  let checks = 0;
  const result = await f.run(gate === 'startWithinMs' ? { startWithinMs: 50 } : { mayStart: () => ++checks === 1 });
  assert.equal(result.error.type, 'NATIVE_WORKER_AUTH_FAILED');
  assert.equal(f.requests.length, 1);
});

test('authentication diagnostics exclude unknown reasons and worker body fields', async t => {
  const logs = [];
  t.mock.method(console, 'warn', line => logs.push(JSON.parse(line)));
  const f = setup((request, count) => count === 1 ? refused(401, 'arbitrary worker diagnostic') : Response.json(workerResult(request)));
  await f.run();
  assert.deepEqual(logs, [{ event: 'native_worker_auth_refused', pool: 'pool_1', status: 401 }]);
});

for (const status of [401, 403]) test(`HTTP ${status} protocol results are not retried as authentication refusals`, async t => {
  const logs = [];
  t.mock.method(console, 'warn', line => logs.push(line));
  const f = setup(request => Response.json(workerResult(request), { status }));
  assert.equal((await f.run()).status, 'success');
  assert.equal(f.requests.length, 1);
  assert.equal(f.issued(), 1);
  assert.deepEqual(logs, []);
});

test('a non-JSON authentication refusal retries without logging its body', async t => {
  const logs = [];
  t.mock.method(console, 'warn', line => logs.push(JSON.parse(line)));
  const f = setup((request, count) => count === 1 ? new Response('private diagnostic', { status: 401 }) : Response.json(workerResult(request)));
  assert.equal((await f.run()).status, 'success');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(logs, [{ event: 'native_worker_auth_refused', pool: 'pool_1', status: 401 }]);
});

const busyResponse = () => Response.json({ status: 503, code: 'busy', message: 'At capacity',
  detail: { reason: 'at_capacity' }, retryable: true }, { status: 503 });

test('authentication gets its own retry window after more than ten seconds of busy responses', async t => {
  t.mock.method(console, 'warn', () => {});
  let refusals = 0;
  const f = setup(request => {
    if (f.elapsed() < 12000) return busyResponse();
    if (++refusals === 1) return refused();
    return Response.json(workerResult(request));
  });
  assert.equal((await f.run()).status, 'success');
  assert.equal(refusals, 2);
  assert.equal(f.issued(), 2);
});

test('persistent authentication refusals get ten seconds from the first refusal after busy responses', async t => {
  t.mock.method(console, 'warn', () => {});
  let firstRefusal;
  const f = setup(() => {
    if (f.elapsed() < 12000) return busyResponse();
    firstRefusal ??= f.elapsed();
    return refused();
  });
  assert.equal((await f.run()).error.type, 'NATIVE_WORKER_AUTH_FAILED');
  assert.equal(f.elapsed(), firstRefusal + 10000);
});

for (const retry of ['busy', 'connection']) test(`a transient authentication refusal preserves the capacity window for ${retry} retries`, async t => {
  t.mock.method(console, 'warn', () => {});
  const f = setup((request, count) => {
    if (count === 1) return refused();
    if (f.elapsed() < 15000) {
      if (retry === 'connection') throw Object.assign(new Error('connect failed'), { cause: { code: 'ECONNREFUSED' } });
      return busyResponse();
    }
    return Response.json(workerResult(request));
  });
  assert.equal((await f.run()).status, 'success');
  assert.ok(f.elapsed() >= 15000);
  assert.equal(f.issued(), 2);
});
