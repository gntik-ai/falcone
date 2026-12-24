import { registerActivity, resolveActivity, taskTypeNames, listTaskTypes, hasTaskType } from './registry.mjs';
import { TASK_TYPE_NAMES } from './catalog-names.mjs';
import { toNonRetryable } from './errors.mjs';
import { assertPayloadSize } from './limits.mjs';
import { assertExecutionToken } from './execution-token.mjs';
import { resolveExecutionTokenRef } from './execution-token-ref.mjs';

import { largeTaskRunInputSchema, largeTaskRunOutputSchema } from './large-task-schema.mjs';

import { dbQuery, dbQueryInputSchema, dbQueryOutputSchema } from './db-query.mjs';
import { storagePut, storagePutInputSchema, storagePutOutputSchema } from './storage-put.mjs';
import { storageGet, storageGetInputSchema, storageGetOutputSchema } from './storage-get.mjs';
import { functionsInvoke, functionsInvokeInputSchema, functionsInvokeOutputSchema } from './functions-invoke.mjs';
import { eventsPublish, eventsPublishInputSchema, eventsPublishOutputSchema } from './events-publish.mjs';
import { httpRequest, httpRequestInputSchema, httpRequestOutputSchema } from './http-request.mjs';
import { emailSend, emailSendInputSchema, emailSendOutputSchema } from './email-send.mjs';
import { llmBatchInputSchema, llmBatchOutputSchema } from './llm-batch-schema.mjs';
import { llmComplete, llmCompleteInputSchema, llmCompleteOutputSchema } from './llm-complete.mjs';

// Keep Temporal-only implementations out of the native catalog import graph.
const largeTaskRun = async (...args) => (await import('./large-task-run.mjs')).largeTaskRun(...args);
const llmBatch = async (...args) => (await import('./llm-batch.mjs')).llmBatch(...args);

// Register once at module load. Each entry carries the activity plus its input/output
// JSON Schemas (the palette/docs contract). Names MUST equal catalog-names.mjs.
registerActivity('largeTask.run', { activity: largeTaskRun, inputSchema: largeTaskRunInputSchema, outputSchema: largeTaskRunOutputSchema });
registerActivity('db.query', { activity: dbQuery, inputSchema: dbQueryInputSchema, outputSchema: dbQueryOutputSchema });
registerActivity('storage.put', { activity: storagePut, inputSchema: storagePutInputSchema, outputSchema: storagePutOutputSchema });
registerActivity('storage.get', { activity: storageGet, inputSchema: storageGetInputSchema, outputSchema: storageGetOutputSchema });
registerActivity('functions.invoke', { activity: functionsInvoke, inputSchema: functionsInvokeInputSchema, outputSchema: functionsInvokeOutputSchema });
registerActivity('events.publish', { activity: eventsPublish, inputSchema: eventsPublishInputSchema, outputSchema: eventsPublishOutputSchema });
registerActivity('http.request', { activity: httpRequest, inputSchema: httpRequestInputSchema, outputSchema: httpRequestOutputSchema });
registerActivity('email.send', { activity: emailSend, inputSchema: emailSendInputSchema, outputSchema: emailSendOutputSchema });
registerActivity('llm.complete', { activity: llmComplete, inputSchema: llmCompleteInputSchema, outputSchema: llmCompleteOutputSchema });

registerActivity('llm.batch', { activity: llmBatch, inputSchema: llmBatchInputSchema, outputSchema: llmBatchOutputSchema });

// Self-check: the registered names MUST equal the Temporal-free canonical list the
// control-plane validate endpoint consumes. A mismatch is a load-time bug.
{
  const registered = new Set(taskTypeNames());
  const canonical = new Set(TASK_TYPE_NAMES);
  for (const n of canonical) {
    if (!registered.has(n)) throw new Error(`catalog: canonical task type "${n}" was not registered`);
  }
  for (const n of registered) {
    if (!canonical.has(n)) throw new Error(`catalog: registered task type "${n}" missing from catalog-names.mjs`);
  }
}

/**
 * Dispatch an interpreter ActivityInput envelope to the matching catalog activity.
 *
 *   input: { nodeId, taskType, node, params, tenant }   (src/shared/types.ts ActivityInput)
 *   deps:  the injected platform surfaces + the per-execution tenant-scoped credential
 *
 * The activity receives `{ params, tenant, credential }`. Result is wrapped back into the
 * ActivityResult envelope ({ nodeId, taskType, output }).
 *
 * Payload-size + tenant guards run for EVERY task type (including unregistered ones) so the
 * limits are enforced before any work.
 *
 */
export async function dispatchTask(input, deps = {}, context = {}) {
  if (!input?.tenant?.tenantId) {
    throw toNonRetryable('UNAUTHENTICATED', 'activity dispatch requires a tenant context');
  }
  // Enforce the input payload cap for every task type before any dispatch decision.
  assertPayloadSize(input, 'input');

  const entry = hasTaskType(input.taskType) ? resolveActivity(input.taskType) : undefined;
  if (!entry || (input.taskType === 'llm.batch' && input.batchPhase === undefined)) {
    // Preserve the Temporal echo for unregistered tasks and pre-patch, phase-less llm.batch histories.
    // Native runTask rejects unknown types before dispatch.
    // No tenant data store is touched on this compatibility path.
    return {
      nodeId: input.nodeId,
      taskType: input.taskType,
      output: { executed: true, taskType: input.taskType, params: input.params ?? {} },
    };
  }
  // Per-execution credential gate (change: add-flows-tenancy-isolation-limits). A REGISTERED
  // (first-party) activity touches a tenant data store, so before it runs the short-lived token
  // the control-plane minted at execution start MUST validate against the execution's tenant +
  // workspace. A missing / expired / cross-tenant token fails the activity NON-RETRYABLY and no
  // tenant data is accessed. New envelopes carry a ref resolved using server ancestry; legacy
  // histories still carry an inline token. Missing credentials fail closed, including cron runs.
  const token = input.tenant?.executionTokenRef !== undefined
    ? await resolveExecutionTokenRef(input.tenant, deps, context)
    : input.tenant?.executionToken;
  const credentialPayload = assertExecutionToken(token, input.tenant?.tenantId, input.tenant?.workspaceId);
  const executionId = context.executionId ?? context.rootRunId ?? context.runId;
  const invocation = input.taskType === 'llm.complete' && executionId ? {
    executionId, runId: context.runId, nodeId: context.nodeId ?? input.nodeId,
    activityId: context.activityId ?? context.nodeId, attempt: context.attempt,
  } : undefined;
  const taskInput = {
    params: input.params ?? {}, tenant: input.tenant, credential: deps.credential, invocation,
    ...(input.taskType === 'llm.batch' ? { batchPhase: input.batchPhase, credentialExpiresAt: credentialPayload.expiresAt } : {}),
  };
  // Engine metadata is available to steps but is not part of their payload-size budget.
  Object.defineProperty(taskInput, 'context', { value: context });
  const output = await entry.activity(taskInput, deps);
  return { nodeId: input.nodeId, taskType: input.taskType, output };
}

export { registerActivity, resolveActivity, taskTypeNames, listTaskTypes, hasTaskType };
