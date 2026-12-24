// add-llm-agent-flow-task (#640) — llm.complete first-party flow activity.
//
// Drives the activity through the public catalog surface (dispatchTask + the registry), with the
// LLM executor injected as a stub dep. Covers: registration in the catalog, a wired completion
// returning content + usage, CAPABILITY_UNAVAILABLE when the executor is not wired, and the
// non-retryable MODEL_NOT_ALLOWED classification of an executor allow-list rejection.
import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { register } from 'node:module';
register('../fixtures/flows-temporal-boundary-loader.mjs', import.meta.url);
const { setRuntime } = await import('../fixtures/flows-temporal-boundary.mjs');

const {
  dispatchTask,
  resolveActivity,
  taskTypeNames,
  llmComplete,
} = await import('../../apps/workflow-worker/src/activities/index.mjs');
import { mintExecutionToken } from '../../apps/control-plane-executor/src/runtime/execution-token.mjs';

const TENANT = { tenantId: 'ten_a', workspaceId: 'ws_llm' };
const base = { nodeId: 'n1', taskType: 'llm.complete', tenant: TENANT };

function clientError(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

test('bbx-llm-act-01: llm.complete is registered with input/output schemas', () => {
  assert.ok(taskTypeNames().includes('llm.complete'));
  const entry = resolveActivity('llm.complete');
  assert.equal(typeof entry.activity, 'function');
  assert.equal(entry.inputSchema.$id, 'flows/activity/llm.complete/input');
  assert.equal(entry.outputSchema.$id, 'flows/activity/llm.complete/output');
});

test('bbx-llm-act-02: a wired completion returns { status, content, usage, model }', async () => {
  const tenant = { ...TENANT, executionToken: await mintExecutionToken(TENANT.tenantId, TENANT.workspaceId) };
  const deps = {
    executeLlmComplete: async (req) => {
      assert.equal(req.workspaceId, 'ws_llm');
      assert.equal(req.tenantId, 'ten_a');
      assert.equal(req.model, 'gpt-allowed');
      return { content: 'hello', usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 }, model: 'gpt-allowed' };
    },
  };
  const out = await dispatchTask({ ...base, tenant, params: { model: 'gpt-allowed', messages: [{ role: 'user', content: 'hi' }] } }, deps);
  assert.equal(out.output.status, 'success');
  assert.equal(out.output.content, 'hello');
  assert.equal(out.output.model, 'gpt-allowed');
  assert.equal(out.output.usage.totalTokens, 5);
});

test('bbx-llm-act-03: missing executor → non-retryable CAPABILITY_UNAVAILABLE', async () => {
  await assert.rejects(
    () => llmComplete({ params: { model: 'gpt-allowed' }, tenant: TENANT }, {}),
    (err) => {
      assert.equal(err.type, 'CAPABILITY_UNAVAILABLE');
      assert.equal(err.nonRetryable, true);
      return true;
    },
  );
});

test('bbx-llm-act-04: executor MODEL_NOT_ALLOWED (422) → non-retryable MODEL_NOT_ALLOWED', async () => {
  const deps = { executeLlmComplete: async () => { throw clientError('not allowed', 422, 'MODEL_NOT_ALLOWED'); } };
  await assert.rejects(
    () => llmComplete({ params: { model: 'gpt-forbidden' }, tenant: TENANT }, deps),
    (err) => {
      assert.equal(err.type, 'MODEL_NOT_ALLOWED');
      assert.equal(err.nonRetryable, true);
      return true;
    },
  );
});

test('llm.complete forwards a literal connectionId with the token-bound workspace', async () => {
  const tenant = { ...TENANT, executionToken: await mintExecutionToken(TENANT.tenantId, TENANT.workspaceId) };
  let request;
  const out = await dispatchTask({ ...base, tenant, params: { model: 'gpt-allowed', connectionId: 'anthropic-main' } }, {
    executeLlmComplete: async req => { request = req; return { content: 'named' }; },
  });
  assert.equal(out.output.content, 'named');
  assert.equal(request.connectionId, 'anthropic-main');
  assert.equal(request.workspaceId, TENANT.workspaceId);
  assert.equal(request.tenantId, TENANT.tenantId);
});


test('connection selection errors are non-retryable', async () => {
  for (const [statusCode, code] of [[422, 'LLM_CONNECTION_NOT_FOUND'], [400, 'INVALID_CONNECTION_ID']]) {
    await assert.rejects(() => llmComplete({ params: { model: 'gpt-allowed', connectionId: 'anthropic-main' }, tenant: TENANT }, {
      executeLlmComplete: async () => { throw clientError('connection rejected', statusCode, code); },
    }), { type: code, nonRetryable: true });
  }
});

test('activity schema accepts an optional literal connectionId and rejects non-strings', () => {
  const schema = resolveActivity('llm.complete').inputSchema;
  const validate = new Ajv({ strict: false }).compile(schema);
  assert.deepEqual(schema.required, ['model']);
  assert.equal(validate({ model: 'gpt-allowed' }), true);
  assert.equal(validate({ model: 'gpt-allowed', connectionId: 'anthropic-main' }), true);
  for (const connectionId of [null, false, 1, {}, []]) {
    assert.equal(validate({ model: 'gpt-allowed', connectionId }), false);
  }
});


test('dispatch forwards supplied run, activity and attempt identity and ignores params invocation', async () => {
  const tenant = { ...TENANT, executionToken: await mintExecutionToken(TENANT.tenantId, TENANT.workspaceId) };
  const requests = [];
  for (const attempt of [1, 2]) {
    setRuntime({ activityInfo: { workflowExecution: { workflowId: 'workflow', runId: 'run' }, activityId: 'activity', attempt } });
    await dispatchTask({ ...base, tenant, invocation: { executionId: 'forged' }, params: { model: 'fixture', invocation: { runId: 'forged' } } }, {
      executeLlmComplete: async request => { requests.push(request); return { content: 'done' }; },
    }, { executionId: 'workflow', runId: 'run', nodeId: 'n1', activityId: 'activity', attempt });
  }
  assert.deepEqual(requests.map(r => r.invocation), [1, 2].map(attempt => ({ executionId: 'workflow', runId: 'run', nodeId: 'n1', activityId: 'activity', attempt })));
});

test('budget refusals are non-retryable activity errors', async () => {
  for (const code of ['LLM_BUDGET_EXCEEDED', 'LLM_PRICE_MISSING']) {
    await assert.rejects(llmComplete({ params: { model: 'fixture' }, tenant: TENANT }, {
      executeLlmComplete: async () => { throw clientError('refused', 422, code); },
    }), { type: code, nonRetryable: true });
  }
});
