import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { executeNativeTask } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';
import { llmComplete } from '../../apps/workflow-worker/src/activities/llm-complete.mjs';
import { createLlmExecutor, createLlmProviderStore, createLlmUsageStore } from '../../apps/control-plane-executor/src/runtime/llm-executor.mjs';

test('native llm.complete uses a control-plane workspace secret and records usage once', async () => {
  const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
  const key = randomBytes(24).toString('hex');
  const providerStore = createLlmProviderStore();
  const usageStore = createLlmUsageStore();
  let providerCalls = 0;
  let usageWrites = 0;
  const recordUsage = usageStore.recordUsage.bind(usageStore);
  usageStore.recordUsage = async (...args) => { usageWrites++; return recordUsage(...args); };
  const options = {
    providerStore, usageStore,
    endpointResolver: async () => ['93.184.216.34'],
    fetchImpl: async (_url, init) => {
      assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${key}`);
      providerCalls++;
      return Response.json({ choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
        model: 'model-a', usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } });
    },
  };
  const controlPlane = createLlmExecutor({ ...options, workspaceSecretStore: {
    exists: async () => true,
    getValue: async (tenantId, workspaceId, name) => {
      assert.deepEqual({ tenantId, workspaceId, name }, { ...scope, name: 'provider-key' });
      return key;
    },
  } });
  await controlPlane.setProvider(scope.workspaceId, { tenantId: scope.tenantId, providerType: 'openai',
    endpoint: 'https://provider.example.test/v1/chat/completions', allowedModels: ['model-a'],
    defaultModel: 'model-a', secretRef: { workspaceSecret: 'provider-key' } });

  // Match worker-deps.mjs: provider and usage stores are available, but secrets belong to the control plane.
  const workerExecutor = createLlmExecutor(options);
  const reports = [];
  await executeNativeTask({
    scope,
    task: { ...scope, type: 'llm.complete', runId: 'run-a', rootRunId: 'run-a',
      operationId: 'step-a', attemptId: 'attempt-a', fencingToken: '1', expectedRevision: '0',
      leaseUntil: new Date(Date.now() + 30_000).toISOString(), input: { model: 'model-a', prompt: 'Hi' } },
    config: { invokeOrigin: 'https://control-plane.example.test', invokeAudience: 'internal-invoke', excludeFunctions: [] },
    assertion: () => randomBytes(16).toString('hex'),
    store: { owns: async () => true, credential: async () => null },
    deps: { executeLlmComplete: request => workerExecutor.complete(request.workspaceId, request) },
    run: (input, deps) => llmComplete(input, deps),
    engine: async (_scope, operation, body) => {
      if (operation === 'begin') return { accepted: true };
      reports.push({ operation, body });
      return { accepted: true };
    },
    // In-memory control-plane transport: never contact a host or expose its secret to the worker.
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).pathname, '/v1/internal/flow-runs/run-a/ai-completions');
      const body = JSON.parse(init.body);
      return Response.json(await controlPlane.complete(scope.workspaceId, {
        ...(body.params ?? body), ...scope, signal: init.signal,
      }));
    },
  });

  assert.equal(reports[0]?.operation, 'complete',
    `A native AI text step with a workspace secret must succeed; received ${reports[0]?.body.error?.code}`);
  assert.equal(reports[0].body.output.content, 'Hello');
  assert.equal(reports[0].body.output.usage.totalTokens, 5);
  assert.equal(providerCalls, 1);
  assert.equal(usageWrites, 1);
  assert.ok(!JSON.stringify(reports).includes(key));
});
