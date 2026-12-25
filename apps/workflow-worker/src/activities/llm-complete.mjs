import { TaskError } from './task-context.mjs';
// llm.complete activity (change: add-llm-agent-flow-task / #640).
//
// Runs a BYOK LLM chat completion via the injected LLM executor (`deps.executeLlmComplete`), which
// resolves the per-workspace provider config + key from the secret store, ENFORCES the model
// allow-list, calls the configured provider, and METERS token usage per tenant/workspace. The
// activity carries the workspace-scoped execution context so the completion + metering are
// tenant-isolated. Mirrors functions-invoke.mjs: a thin activity over an injected executor.
//
// Workspace binding (security, #663): the workspace is the execution-token-bound
// `tenant.workspaceId` (validated by catalog.mjs::dispatchTask). A `workspaceId` smuggled in via
// the task `input` may NOT override it — a value differing from the token workspace fails closed
// (non-retryable FORBIDDEN) so a flow author cannot redirect the BYOK provider/key/metering to a
// sibling workspace (cross-workspace resource theft). See workspace-binding.mjs.
//
// Error mapping (via classifyExecutorError): a disallowed model surfaces from the executor as a
// 422 `MODEL_NOT_ALLOWED` → non-retryable; a missing provider (422 `LLM_PROVIDER_MISSING`) and an
// unresolved secret (500 `LLM_PROVIDER_SECRET_UNRESOLVED`) are likewise non-retryable; transient
// provider 5xx/429 are retryable.
import { assertPayloadSize, MAX_OUTPUT_BYTES } from './limits.mjs';
import { toNonRetryable, classifyExecutorError } from './errors.mjs';
import { resolveActivityWorkspaceId } from './workspace-binding.mjs';

/**
 * @param {{ params: object, tenant: object, credential?: object }} input
 *   params: { model, connectionId?, messages?, prompt?, system?, maxTokens?, temperature?, promptCache? }
 * @param {{ executeLlmComplete?: Function }} deps
 */
export async function llmComplete(input, deps = {}) {
  assertPayloadSize(input, 'input');

  const params = input.params ?? {};
  const tenant = input.tenant ?? {};
  if (!tenant.tenantId) throw toNonRetryable('UNAUTHENTICATED', 'llm.complete requires a tenant context');
  const workspaceId = resolveActivityWorkspaceId(params, tenant);
  if (!workspaceId) throw toNonRetryable('UNAUTHENTICATED', 'llm.complete requires a workspaceId');
  if (!params.model) throw toNonRetryable('VALIDATION_ERROR', 'llm.complete requires a model');

  if (typeof deps.executeLlmComplete !== 'function') {
    throw toNonRetryable('CAPABILITY_UNAVAILABLE', 'LLM executor not wired into llm.complete activity');
  }

  let result;
  try {
    result = await deps.executeLlmComplete({
      ...(input.context?.stepSignal ? { signal: input.context.stepSignal } : {}),
      workspaceId,
      tenantId: tenant.tenantId,
      invocation: input.invocation,
      connectionId: params.connectionId,
      model: params.model,
      messages: params.messages,
      prompt: params.prompt,
      system: params.system,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      responseFormat: params.responseFormat,
      promptCache: params.promptCache,
    });
  } catch (err) {
    if (err instanceof TaskError || err?.name === 'ApplicationFailure') throw err;
    throw classifyExecutorError(err);
  }

  const output = {
    status: 'success',
    content: result?.content ?? '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, ...result?.usage },
    model: result?.model ?? params.model,
    finishReason: result?.finishReason ?? null,
  };
  assertPayloadSize(output, 'output', MAX_OUTPUT_BYTES);
  return output;
}

export const llmCompleteInputSchema = Object.freeze({
  $id: 'flows/activity/llm.complete/input',
  type: 'object',
  required: ['model'],
  properties: {
    model: { type: 'string' },
    connectionId: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
    messages: {
      type: 'array',
      items: {
        type: 'object',
        properties: { role: { type: 'string' }, content: { type: 'string', 'x-falcone-expression': true } },
      },
    },
    prompt: { type: 'string', 'x-falcone-expression': true },
    system: { type: 'string', 'x-falcone-expression': true },
    maxTokens: { type: 'integer', minimum: 1 },
    temperature: { type: 'number', minimum: 0, maximum: 2 },
    promptCache: { type: 'string', enum: ['system'] },
    responseFormat: {
      type: 'object', required: ['type', 'name', 'schema'],
      properties: { type: { const: 'json_schema' }, name: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' }, schema: { type: 'object' } },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
});

export const llmCompleteOutputSchema = Object.freeze({
  $id: 'flows/activity/llm.complete/output',
  type: 'object',
  required: ['status', 'content', 'usage', 'model', 'finishReason'],
  properties: {
    status: { type: 'string', const: 'success' },
    content: { type: 'string' },
    usage: {
      type: 'object',
      required: ['promptTokens', 'completionTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'],
      properties: {
        promptTokens: { type: 'integer' },
        completionTokens: { type: 'integer' },
        totalTokens: { type: 'integer' },
        cacheReadTokens: { type: ['integer', 'null'] },
        cacheWriteTokens: { type: ['integer', 'null'] },
        reasoningTokens: { type: ['integer', 'null'] },
      },
    },
    model: { type: 'string' },
    finishReason: { enum: ['stop', 'length', 'content_filter', 'tool_calls', 'other', null] },
  },
  additionalProperties: false,
});
