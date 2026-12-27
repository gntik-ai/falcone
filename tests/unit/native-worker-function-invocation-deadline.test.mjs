import test from 'node:test';
import assert from 'node:assert/strict';
import { functionsInvoke } from '../../apps/workflow-worker/src/activities/functions-invoke.mjs';
import { createFunctionInvoker } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';

test('Function invoker waits 90 seconds and returns a success arriving after 60 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const activation = { status: 'success', activationId: 'act_slow', result: { ok: true }, error: null };
  let waitMs;
  const invoke = createFunctionInvoker(
    { invokeOrigin: 'https://unused.invalid', invokeAudience: 'functions' },
    () => 'unused',
    { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
    { rootRunId: 'run-a', operationId: 'op-a', attemptId: 'attempt-a' },
    undefined,
    async (_url, { signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve({ status: 200, json: async () => activation });
      }, 60_000);
      function onAbort() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }),
    ms => {
      waitMs = ms;
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('Invocation deadline elapsed')), ms);
      return controller.signal;
    },
  );

  const outcome = invoke({ name: 'slow-function', payload: {} }).then(
    result => ({ result }),
    error => ({ error: error.code }),
  );
  t.mock.timers.tick(60_000);

  assert.deepEqual(
    { waitMs, outcome: await outcome },
    { waitMs: 90_000, outcome: { result: activation } },
    'A Function using its full 60-second deadline must return its real result within the 90-second invocation wait',
  );
});

test('Function route timeout becomes a retryable step timeout through the native invoker', async () => {
  const tenant = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
  const invoke = createFunctionInvoker(
    { invokeOrigin: 'https://unused.invalid', invokeAudience: 'functions' },
    () => 'unused', tenant,
    { rootRunId: 'run-a', operationId: 'op-a', attemptId: 'attempt-a' },
    undefined,
    async () => Response.json({ status: 'timeout', activationId: 'act_timeout', result: null, error: 'deadline exceeded' }),
  );
  await assert.rejects(
    functionsInvoke({ params: { actionId: 'slow-function' }, tenant }, { nativeFunctionsInvoke: invoke }),
    error => error.type === 'FUNCTION_TIMEOUT' && error.nonRetryable === false,
  );
});

for (const reason of ['Lease lost', 'Worker shutdown']) {
  test(`Function invocation aborts immediately with an unknown outcome on ${reason.toLowerCase()}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const tenant = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
    let requestSignal;
    const invoke = createFunctionInvoker(
      { invokeOrigin: 'https://unused.invalid', invokeAudience: 'functions' },
      () => 'unused', tenant,
      { rootRunId: 'run-a', operationId: 'op-a', attemptId: 'attempt-a' },
      controller.signal,
      async (_url, { signal }) => new Promise((_resolve, reject) => {
        requestSignal = signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
      ms => {
        const deadline = new AbortController();
        setTimeout(() => deadline.abort(), ms);
        return deadline.signal;
      },
    );
    const outcome = assert.rejects(
      functionsInvoke({ params: { actionId: 'slow-function' }, tenant }, { nativeFunctionsInvoke: invoke }),
      error => error.code === 'FUNCTION_INVOKE_OUTCOME_UNKNOWN' && error.nonRetryable === true,
    );
    controller.abort(new Error(reason));
    assert.equal(requestSignal.aborted, true);
    await outcome;
  });
}
