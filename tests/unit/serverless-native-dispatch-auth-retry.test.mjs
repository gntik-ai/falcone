import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

test('a single worker authentication refusal retries the Function call and runs the guest once', async () => {
  const { snapshot, input, context } = nativeFixture();
  let clock = Date.parse(context.deadline) - 30_000;
  const workerUrl = 'http://worker/execute';
  const requests = [];
  let guestRuns = 0;
  const invoke = createNativeDispatcher({
    workerUrl,
    identity,
    now: () => clock,
    random: () => 0,
    sleep: async ms => { clock += ms; },
    fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      assert.equal(String(url), workerUrl);
      const request = JSON.parse(options.body);
      requests.push(request);
      if (requests.length === 1) {
        return Response.json({ code: 'unauthorized', reason: 'service_identity_denied' }, { status: 401 });
      }
      guestRuns += 1;
      return Response.json(workerResult(request));
    },
  });

  const response = await invoke(snapshot, input, context);

  assert.equal(response.status, 'success',
    `A worker authentication refusal before execution must be retried; received ${JSON.stringify(response)}`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.result, { n: 42 });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(guestRuns, 1);
});
