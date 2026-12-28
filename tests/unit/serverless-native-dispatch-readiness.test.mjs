import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

async function dispatch(sequence, deadlineMs = 60000) {
  const { snapshot, input, context } = nativeFixture();
  let clock = Date.parse(context.deadline) - deadlineMs;
  const start = clock;
  const requests = [];
  const invoke = createNativeDispatcher({
    workerUrl: 'http://worker/execute', identity, now: () => clock, random: () => 0,
    sleep: async ms => { clock += ms; },
    fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      const request = JSON.parse(options.body);
      requests.push(request);
      const kind = sequence[Math.min(requests.length - 1, sequence.length - 1)];
      if (kind === 'connection') throw Object.assign(new TypeError('Connection refused'), { cause: { code: 'ECONNREFUSED' } });
      const result = workerResult(request);
      if (kind !== 'success') Object.assign(result, {
        status: 'failure', class: kind === 'busy' ? 'retryable' : 'non_retryable',
        result: { status: kind === 'busy' ? 503 : kind === 'timeout' ? 504 : 500,
          code: kind === 'busy' ? 'busy' : kind === 'timeout' ? 'timeout' : 'execution_failed',
          message: kind, retryable: kind === 'busy',
          detail: { reason: kind === 'busy' ? 'at_capacity' : kind === 'timeout' ? 'deadline_exceeded' : kind } },
      });
      return Response.json(result);
    },
  });
  const response = await invoke(snapshot, input, context);
  for (const request of requests) assert.deepEqual(request, requests[0]);
  return { response, requests, elapsed: clock - start };
}

for (const deadline of [60000, 450]) {
  test(`artifact readiness wait respects the shared bound with a ${deadline} ms deadline`, async () => {
    const { response, requests, elapsed } = await dispatch(['artifact_unavailable'], deadline);
    assert.deepEqual(response, { revisionStarting: true });
    assert.equal(elapsed, Math.min(30000, deadline));
    assert.ok(requests.length > 1);
  });
}

for (const sequence of [
  ['busy', 'artifact_unavailable', 'success'],
  ['artifact_unavailable', 'busy', 'success'],
  ['busy', 'connection', 'artifact_unavailable', 'success'],
]) {
  test(`${sequence.join(', ')} uses the same attempt`, async () => {
    const { response, requests } = await dispatch(sequence);
    assert.equal(response.status, 'success');
    assert.equal(requests.length, sequence.length);
  });
}

for (const last of ['busy', 'connection', 'artifact_unavailable']) {
  test(`the last ${last} refusal determines the exhausted response`, async () => {
    const { response, elapsed } = await dispatch(['artifact_unavailable', 'busy', last], 450);
    assert.equal(elapsed, 450);
    if (last === 'artifact_unavailable') assert.deepEqual(response, { revisionStarting: true });
    else {
      assert.equal(response.result.detail.reason, 'at_capacity');
      assert.equal(response.notDispatched, true);
    }
  });
}

for (const failure of ['handler_failed', 'timeout']) {
  test(`${failure} is never dispatched twice`, async () => {
    const { response, requests, elapsed } = await dispatch([failure]);
    assert.equal(response.status, 'failure');
    assert.equal(requests.length, 1);
    assert.equal(elapsed, 0);
  });
}
