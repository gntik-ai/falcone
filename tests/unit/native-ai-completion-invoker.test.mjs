import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createAiCompletionInvoker } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';

const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
const task = { rootRunId: 'run-a', operationId: 'step-a', attemptId: 'attempt-a' };
const config = { invokeOrigin: 'https://control.example', invokeAudience: 'internal' };
const request = { ...scope, model: 'model-a', prompt: 'private prompt' };

test('AI transport binds the exact body and run and carries cancellation', async () => {
  const controller = new AbortController();
  let signed, receivedSignal;
  const complete = createAiCompletionInvoker(config, (binding, audience, claims) => {
    signed = { binding, audience, claims };
    return 'assertion';
  }, scope, task, controller.signal, async (url, init) => {
    assert.equal(url, 'https://control.example/v1/internal/flow-runs/run-a/ai-completions');
    assert.deepEqual(signed.binding, scope);
    assert.equal(signed.audience, 'internal');
    assert.equal(signed.claims.runId, 'run-a');
    assert.equal(signed.claims.bodySha256, createHash('sha256').update(init.body).digest('hex'));
    assert.deepEqual(JSON.parse(init.body), { operationId: 'step-a', attemptId: 'attempt-a', params: { model: 'model-a', prompt: 'private prompt' } });
    receivedSignal = init.signal;
    return Response.json({ content: 'answer', usage: { totalTokens: 5 } });
  });
  assert.equal((await complete(request)).content, 'answer');
  controller.abort();
  assert.equal(receivedSignal.aborted, true);
});

for (const [status, code, retryable] of [
  [500, 'LLM_PROVIDER_SECRET_UNRESOLVED', false], [422, 'MODEL_NOT_ALLOWED', false],
  [422, 'LLM_PROVIDER_MISSING', false], [429, 'LLM_PROVIDER_RATE_LIMITED', true],
  [503, 'LLM_PROVIDER_UNAVAILABLE', true],
]) test(`AI transport preserves ${code} and retry classification`, async () => {
  const complete = createAiCompletionInvoker(config, () => 'assertion', scope, task, undefined,
    async () => Response.json({ code, retryable, message: 'private provider detail' }, { status }));
  await assert.rejects(complete(request), error => error.code === code && error.retryable === retryable && error.message === code);
});

test('ambiguous AI transport failures are sanitized and never retried', async () => {
  let calls = 0;
  const complete = createAiCompletionInvoker(config, () => 'assertion', scope, task, undefined, async () => {
    calls++;
    throw new Error('private provider detail');
  });
  await assert.rejects(complete(request), error => error.code === 'LLM_COMPLETION_OUTCOME_UNKNOWN'
    && error.retryable === false && error.message === error.code);
  assert.equal(calls, 1);
});
