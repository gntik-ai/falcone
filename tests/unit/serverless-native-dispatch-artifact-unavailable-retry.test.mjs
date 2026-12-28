import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

test('artifact_unavailable twice waits and retries the same Function attempt until success', async () => {
  const { snapshot, input, context } = nativeFixture();
  let clock = Date.parse(context.deadline) - 60_000;
  const requests = [];
  const pauses = [];
  const workerUrl = 'http://worker/execute';
  const invoke = createNativeDispatcher({
    workerUrl,
    identity,
    now: () => clock,
    random: () => 0,
    sleep: async ms => { pauses.push(ms); clock += ms; },
    fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      assert.equal(String(url), workerUrl);
      const request = JSON.parse(options.body);
      requests.push(request);
      const result = workerResult(request);
      if (requests.length <= 2) {
        Object.assign(result, {
          status: 'failure',
          class: 'non_retryable',
          result: {
            status: 500,
            code: 'execution_failed',
            message: 'Component not loaded',
            detail: { reason: 'artifact_unavailable' },
            retryable: false,
          },
        });
      }
      return Response.json(result);
    },
  });

  const response = await invoke(snapshot, input, context);

  assert.equal(response.status, 'success',
    `artifact_unavailable must wait and retry because nothing ran; received ${JSON.stringify(response)}`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.result, { n: 42 });
  assert.equal(requests.length, 3);
  assert.deepEqual(pauses, [100, 200]);
  for (const request of requests) {
    assert.deepEqual(request, requests[0]);
    assert.equal(request.activation_id, context.activation_id);
    assert.equal(request.attempt_id, context.attempt_id);
    assert.equal(request.attempt_number, context.attempt_number);
  }
});
