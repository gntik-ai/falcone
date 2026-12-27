import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

test('bare HTTP 503 busy refusals are retried twice before completing the same Function attempt', async () => {
  const { snapshot, input, context } = nativeFixture();
  let clock = Date.now();
  context.deadline = new Date(clock + 30_000).toISOString();
  const workerUrl = 'http://worker/execute';
  const requests = [];
  const invoke = createNativeDispatcher({
    now: () => clock,
    sleep: async ms => { clock += ms; },
    workerUrl,
    identity,
    fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      assert.equal(String(url), workerUrl);
      const request = JSON.parse(options.body);
      requests.push(request);
      if (requests.length <= 2) {
        return Response.json({
          status: 503,
          code: 'busy',
          message: 'At capacity',
          detail: { reason: 'at_capacity' },
          retryable: true,
        }, { status: 503 });
      }
      return Response.json(workerResult(request));
    },
  });

  const response = await invoke(snapshot, input, context);

  assert.equal(response.status, 'success',
    `Two busy / at_capacity refusals mean nothing ran and must be retried, rather than returning ${JSON.stringify(response.result)}`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.result, { n: 42 });
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.activation_id, context.activation_id);
    assert.equal(request.attempt_id, context.attempt_id);
    assert.equal(request.attempt_number, context.attempt_number);
    assert.deepEqual(request, requests[0]);
  }
});
