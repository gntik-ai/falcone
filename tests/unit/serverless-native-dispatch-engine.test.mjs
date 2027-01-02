import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMetrics } from '../../apps/control-plane/metrics-registry.mjs';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerEngineRefusal, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

let sequence = 0;
function setup(answer, stored = '49.0.5', options = {}) {
  const { snapshot, input, context } = nativeFixture();
  snapshot.projection.engine_version = stored;
  let time = Date.now();
  context.deadline = new Date(time + 60000).toISOString();
  const requests = [];
  const sentAt = [];
  const workerUrl = options.workerUrl ?? `http://engine-${++sequence}/execute`;
  const invoke = createNativeDispatcher({ workerUrl, identity, now: () => time, random: () => 0,
    sleep: async ms => { time += ms; },
    fetchImpl: async (url, init) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      const request = JSON.parse(init.body);
      requests.push(request);
      sentAt.push(time);
      return answer(request, requests.length);
    },
  });
  return { snapshot, input, context, requests, sentAt, workerUrl, invoke: opts => invoke(snapshot, input, context, opts), advance: ms => { time += ms; }, time: () => time };
}

for (const [stored, worker] of [['49.0.5', '48.0.12'], ['48.0.12', '49.0.5']]) {
  test(`stored ${stored} calls worker ${worker} and preserves the stored snapshot`, async () => {
    const world = setup(request => request.projection.engine_version === worker ? Response.json(workerResult(request)) : workerEngineRefusal(request), stored);
    const before = JSON.stringify(world.snapshot);
    assert.equal((await world.invoke()).status, 'success');
    assert.equal(world.requests.length, 2);
    assert.deepEqual(world.requests.map(request => request.projection.engine_version), [stored, worker]);
    const [first, second] = structuredClone(world.requests);
    second.projection.engine_version = first.projection.engine_version;
    assert.deepEqual(first, second);
    assert.equal(JSON.stringify(world.snapshot), before);
    assert.equal((await world.invoke()).status, 'success');
    assert.equal(world.requests.length, 3);
    assert.equal(world.requests[2].projection.engine_version, worker);
  });
}

function assertSameCall(requests) {
  const first = structuredClone(requests[0]);
  for (const request of requests) {
    const copy = structuredClone(request);
    copy.projection.engine_version = first.projection.engine_version;
    assert.deepEqual(copy, first);
  }
  assert.deepEqual(requests.map(request => request.projection.engine_version),
    requests.map((_, index) => index % 2 === 0 ? '49.0.5' : '48.0.12'));
}

test('mixed pods refuse for three seconds then accept; later calls follow pool changes', async () => {
  let worker = '48.0.12';
  let start;
  const world = setup(request => world.time() - start < 3000 || request.projection.engine_version !== worker
    ? workerEngineRefusal(request) : Response.json(workerResult(request)));
  start = world.time();
  assert.equal((await world.invoke()).status, 'success');
  assert.ok(world.time() - start >= 3000);
  assert.ok(world.time() - start < 10000);
  assertSameCall(world.requests);
  const count = world.requests.length;
  assert.equal((await world.invoke()).status, 'success');
  assert.equal(world.requests.length, count + 1);
  worker = '49.0.5';
  assert.equal((await world.invoke()).status, 'success');
  assert.equal(world.requests.length, count + 3);
});

for (const limit of [10000, 2350]) test(`engine refusals end at ${limit} ms as retryable and not dispatched`, async () => {
  const world = setup(request => workerEngineRefusal(request));
  const start = world.time();
  if (limit < 10000) world.context.deadline = new Date(start + limit).toISOString();
  const result = await world.invoke();
  assert.equal(world.time() - start, limit);
  assert.equal(result.statusCode, 503);
  assert.equal(result.result.code, 'NATIVE_WORKER_ENGINE_UNAVAILABLE');
  assert.equal(result.notDispatched, true);
  assert.ok(world.requests.length > 2);
  assert.ok(world.sentAt.every(time => time < start + limit));
  assertSameCall(world.requests);
  assert.equal(result.outcome, 'refused');
  assert.equal(result.error.kind, 'refused');
});

for (const [status, code] of [[422, 'invalid_request'], [400, 'execution_failed']]) {
  test(`mismatch reason with HTTP status ${status} and code ${code} does not retry`, async () => {
    const world = setup(async request => {
      const body = await workerEngineRefusal(request).json();
      body.result.code = code;
      return Response.json(body, { status });
    });
    const result = await world.invoke();
    assert.equal(result.status, 'failure');
    if (code === 'execution_failed') assert.equal(result.error.type, 'INVALID_WORKER_RESULT');
    assert.equal(world.requests.length, 1);
    const next = setup(request => Response.json(workerResult(request)), '48.0.12', { workerUrl: world.workerUrl });
    await next.invoke();
    assert.equal(next.requests[0].projection.engine_version, '48.0.12');
  });
}

test('successful guest output containing an engine mismatch is not retried', async () => {
  const world = setup(request => Response.json(workerResult(request, { statusCode: 400,
    body: { status: 400, code: 'invalid_request', detail: { reason: 'engine_version_mismatch' } } })));
  assert.equal((await world.invoke()).status, 'success');
  assert.equal(world.requests.length, 1);
});

test('refused engines leave the previously accepted pool memory unchanged', async () => {
  const first = setup(request => Response.json(workerResult(request)));
  await first.invoke();
  const refused = setup(request => workerEngineRefusal(request), '48.0.12', { workerUrl: first.workerUrl });
  await refused.invoke();
  const next = setup(request => Response.json(workerResult(request)), '48.0.12', { workerUrl: first.workerUrl });
  await next.invoke();
  assert.equal(next.requests[0].projection.engine_version, '49.0.5');
});

test('an engine refusal with an untrusted identity is not retried or remembered', async () => {
  const world = setup(async request => {
    const body = await workerEngineRefusal(request).json();
    body.identity.wasmtime_version = '48.0.12';
    return Response.json(body, { status: 400 });
  });
  assert.equal((await world.invoke()).error.type, 'WORKER_IDENTITY_MISMATCH');
  assert.equal(world.requests.length, 1);
  const next = setup(request => Response.json(workerResult(request)), '48.0.12', { workerUrl: world.workerUrl });
  await next.invoke();
  assert.equal(next.requests[0].projection.engine_version, '48.0.12');
});

test('deadline and mayStart are checked before a second send', async () => {
  const world = setup(request => workerEngineRefusal(request));
  world.context.deadline = new Date(world.time() + 50).toISOString();
  assert.equal((await world.invoke()).notDispatched, true);
  assert.equal(world.requests.length, 1);
  const stopped = setup(request => workerEngineRefusal(request));
  let checks = 0;
  assert.equal((await stopped.invoke({ mayStart: () => ++checks === 1 })).notDispatched, true);
  assert.equal(stopped.requests.length, 1);
});

test('engine negotiation rechecks its window after asynchronous mayStart', async () => {
  const world = setup(request => workerEngineRefusal(request));
  let checks = 0;
  const result = await world.invoke({ mayStart: async () => {
    if (++checks === 2) world.advance(10000);
    return true;
  } });
  assert.equal(result.notDispatched, true);
  assert.equal(world.requests.length, 1);
});

test('pool addresses do not share remembered engines', async () => {
  const first = setup(request => request.projection.engine_version === '48.0.12' ? Response.json(workerResult(request)) : workerEngineRefusal(request));
  assert.equal((await first.invoke()).status, 'success');
  const second = setup(request => Response.json(workerResult(request)));
  assert.equal((await second.invoke()).status, 'success');
  assert.equal(second.requests[0].projection.engine_version, '49.0.5');
});

test('unknown stored engines keep their existing dispatch behavior', async () => {
  const world = setup(request => workerEngineRefusal(request), 'unknown');
  await world.invoke();
  assert.equal(world.requests.length, 1);
  assert.equal(world.requests[0].projection.engine_version, 'unknown');
});

for (const order of ['busy-first', 'mismatch-first']) test(`${order} preserves the busy wait limit`, async () => {
  const busy = () => Response.json({ status: 503, code: 'busy', message: 'Full', detail: { reason: 'at_capacity' }, retryable: true }, { status: 503 });
  const world = setup((request, n) => order === 'busy-first' && n === 1 ? busy()
    : n === (order === 'busy-first' ? 2 : 1) ? workerEngineRefusal(request) : busy());
  const start = world.time();
  const result = await world.invoke();
  assert.equal(world.time() - start, 30000);
  assert.equal(result.result.code, 'busy');
  assert.equal(result.notDispatched, true);
});

test('a lost connection after negotiation is possibly dispatched', async () => {
  const world = setup((request, n) => {
    if (n === 1) return workerEngineRefusal(request);
    throw new Error('connection lost');
  });
  const result = await world.invoke();
  assert.equal(world.requests.length, 2);
  assert.equal(result.unanswered, true);
  assert.equal(result.notDispatched, undefined);
});

test('a result must identify the engine actually sent', async () => {
  const world = setup((request, n) => {
    if (n === 1) return workerEngineRefusal(request);
    const result = workerResult(request);
    result.identity.wasmtime_version = '49.0.5';
    return Response.json(result);
  });
  const result = await world.invoke();
  assert.equal(result.error.type, 'WORKER_IDENTITY_MISMATCH');
  assert.equal(world.requests.length, 2);
});

test('unauthorized after an engine refusal keeps the authentication failure and does not remember a version', async () => {
  const world = setup((request, n) => n === 1 ? workerEngineRefusal(request) : Response.json({ reason: 'service_identity_denied' }, { status: 401 }));
  const result = await world.invoke();
  assert.equal(result.error.type, 'NATIVE_WORKER_AUTH_FAILED');
  assert.equal(result.statusCode, 502);
  const next = setup(request => Response.json(workerResult(request)), '49.0.5', { workerUrl: world.workerUrl });
  assert.equal((await next.invoke()).status, 'success');
  assert.equal(next.requests[0].projection.engine_version, '49.0.5');
});

test('busy after an engine refusal does not teach another dispatcher a version', async () => {
  const world = setup((request, n) => n === 1 ? workerEngineRefusal(request) : Response.json({
    status: 503, code: 'busy', message: 'Full', detail: { reason: 'at_capacity' }, retryable: true,
  }, { status: 503 }));
  assert.equal((await world.invoke()).notDispatched, true);
  const next = setup(request => Response.json(workerResult(request)), '49.0.5', { workerUrl: world.workerUrl });
  assert.equal((await next.invoke()).status, 'success');
  assert.equal(next.requests[0].projection.engine_version, '49.0.5');
});

test('an accepted engine is shared by dispatcher instances for the same address', async () => {
  const first = setup(request => request.projection.engine_version === '48.0.12' ? Response.json(workerResult(request)) : workerEngineRefusal(request));
  assert.equal((await first.invoke()).status, 'success');
  const next = setup(request => Response.json(workerResult(request)), '49.0.5', { workerUrl: first.workerUrl });
  assert.equal((await next.invoke()).status, 'success');
  assert.equal(next.requests.length, 1);
  assert.equal(next.requests[0].projection.engine_version, '48.0.12');
});


test('multiple engine refusals count as one completed call and one duration observation', async () => {
  const totals = () => {
    const text = renderMetrics();
    const calls = [...text.matchAll(/^falcone_function_calls_ended_total\{[^}]*\} (\d+)$/gm)]
      .reduce((sum, match) => sum + Number(match[1]), 0);
    const durations = Number(text.match(/^falcone_function_call_duration_seconds_count (\d+)$/m)?.[1] ?? 0);
    return { calls, durations };
  };
  const before = totals();
  const refusedBefore = Number(renderMetrics().match(/falcone_function_calls_ended_total\{result="refused"\} (\d+)/)?.[1] ?? 0);
  const world = setup(request => workerEngineRefusal(request));
  assert.equal((await world.invoke()).outcome, 'refused');
  assert.ok(world.requests.length > 2);
  assert.equal(Number(renderMetrics().match(/falcone_function_calls_ended_total\{result="refused"\} (\d+)/)?.[1]), refusedBefore + 1);
  const after = totals();
  assert.equal(after.calls - before.calls, 1);
  assert.equal(after.durations - before.durations, 1);
});

for (const [status, code, reason] of [[400, 'invalid_request', 'malformed_message'], [403, 'GW_OCI_NOT_AUTHORIZED', 'oci_not_authorized'], [404, 'not_found', 'not_found']]) {
  test(`protocol ${status} ${code} does not teach a worker engine`, async () => {
    const world = setup(request => Response.json({ ...workerResult(request), status: 'failure', class: 'non_retryable',
      result: { status, code, message: 'Refused', detail: { reason }, retryable: false } }, { status }));
    assert.equal((await world.invoke()).status, 'failure');
    assert.equal(world.requests.length, 1);
    const next = setup(request => Response.json(workerResult(request)), '48.0.12', { workerUrl: world.workerUrl });
    await next.invoke();
    assert.equal(next.requests[0].projection.engine_version, '48.0.12');
  });
}
