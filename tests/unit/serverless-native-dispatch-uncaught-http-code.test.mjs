import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

// Issue #2436: the worker (0.2.5) answers a failed handler with a fixed message. The
// handler's own message arrives only as the "handler error: " guest log line.
test('an uncaught falcone.http refusal gives the failed activation its HTTP code as error.type', async () => {
  const { snapshot, context } = nativeFixture();
  const failure = { status: 500, code: 'execution_failed', message: 'The execution failed.',
    detail: { reason: 'handler_failed' }, retryable: false };
  const logs = ['handler error: Error: HTTP_DENIED'];
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker.invalid/execute', identity,
    fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      const result = workerResult(JSON.parse(options.body), failure);
      Object.assign(result, { status: 'failure', class: 'non_retryable', logs });
      return Response.json(result);
    } });

  const activation = await invoke(snapshot, {}, context);

  // The answer was accepted as the worker's own handler failure, not a dispatch error.
  assert.equal(activation.status, 'failure');
  assert.deepEqual(activation.error.worker, failure);
  assert.deepEqual(activation.logs, logs);
  assert.equal(activation.error.type, 'HTTP_DENIED',
    'the console explains outside calls from error.type, which must be the HTTP code from the "handler error: " log line');
});
