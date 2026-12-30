import { authorizeFlowRun } from './flow-run-authority.mjs';
import { getSharedVaultStore } from './vault-secrets.mjs';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

const runtime = '/repo/apps/control-plane-executor/src/runtime/llm-executor.mjs';
const executors = new WeakMap();
const refusal = (statusCode, code, retryable = false) => ({ statusCode, body: { code, message: code, retryable } });
function parse(raw) {
  try {
    const { operationId, attemptId, params, ...extra } = JSON.parse(raw);
    if (Object.keys(extra).length || ![operationId, attemptId].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)
      || !params || typeof params !== 'object' || Array.isArray(params)) return null;
    return { operationId, attemptId, params };
  } catch { return null; }
}
async function executor(ctx) {
  if (ctx.llmExecutor) return ctx.llmExecutor;
  if (!executors.has(ctx.pool)) {
    const { createLlmExecutor, createLlmProviderStore, createLlmUsageStore } = await import(existsSync(runtime)
      ? pathToFileURL(runtime).href : '../control-plane-executor/src/runtime/llm-executor.mjs');
    executors.set(ctx.pool, createLlmExecutor({
      providerStore: createLlmProviderStore({ pool: ctx.pool }),
      usageStore: createLlmUsageStore({ pool: ctx.pool }),
      workspaceSecretStore: ctx.vaultStore === undefined ? getSharedVaultStore() : ctx.vaultStore,
    }));
  }
  return executors.get(ctx.pool);
}
export async function flowAiCompletion(ctx) {
  const authority = await authorizeFlowRun(ctx, parse, 'The body must be {operationId, attemptId, params}.');
  if (authority.statusCode) return authority;
  const { claims: { tenantId, workspaceId, runId }, flowId, request: { params, operationId, attemptId } } = authority;
  const audited = answer => ({ ...answer, auditActor: `flow:${authority.rootFlowId}`, auditScope: { tenantId, workspaceId },
    flowAudit: { ...(flowId ? { flowId } : { rootFlowId: authority.rootFlowId }), runId: authority.actualRunId, ...(authority.actualRunId !== runId ? { rootRunId: runId } : {}), operationId, attemptId, stepType: 'llm.complete' } });
  if ((params.workspaceId !== undefined && params.workspaceId !== workspaceId)
    || (params.tenantId !== undefined && params.tenantId !== tenantId)) return audited(refusal(403, 'FORBIDDEN'));
  const supplied = params.invocation;
  const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
  if (supplied !== undefined && (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)
    || ![supplied.executionId, supplied.runId, supplied.nodeId, supplied.activityId].every(isId)
    || !Number.isSafeInteger(supplied.attempt) || supplied.attempt < 1)) return audited(refusal(400, 'INVALID_REQUEST'));
  // Native executionId is the verified root run; runId can identify a child run.
  if (supplied && (supplied.executionId !== runId || supplied.runId !== authority.actualRunId)) return audited(refusal(403, 'FORBIDDEN'));
  const invocation = supplied ? { executionId: runId, runId: supplied.runId,
    nodeId: supplied.nodeId, activityId: supplied.activityId, attempt: supplied.attempt } : undefined;
  const controller = new AbortController();
  const abort = () => controller.abort();
  ctx.req?.once?.('aborted', abort);
  ctx.req?.socket?.once?.('close', abort);
  if (ctx.req?.aborted || ctx.req?.socket?.destroyed) abort();
  try {
    controller.signal.throwIfAborted();
    const llm = await executor(ctx);
    controller.signal.throwIfAborted();
    const { connectionId, model, messages, prompt, system, maxTokens, temperature, responseFormat, promptCache } = params;
    const result = await llm.complete(workspaceId, { tenantId, connectionId, model, messages, prompt, system,
      maxTokens, temperature, responseFormat, promptCache, invocation, signal: controller.signal });
    return audited({ statusCode: 200, body: result });
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,80}$/.test(error.code) ? error.code : 'LLM_COMPLETION_OUTCOME_UNKNOWN';
    console.error('[control-plane] flow AI completion failed', { runId, operationId, attemptId, code });
    // A provider may have accepted the request before its transport failed.
    if (['network', 'body'].includes(error?.phase)) return audited(refusal(502, 'LLM_COMPLETION_OUTCOME_UNKNOWN'));
    const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599 ? error.statusCode : 500;
    // Invalid successful responses may already have incurred provider charges.
    return audited(refusal(status, code, code !== 'LLM_PROVIDER_RESPONSE_INVALID' && [429, 502, 503, 504].includes(status)));
  } finally {
    ctx.req?.removeListener?.('aborted', abort);
    ctx.req?.socket?.removeListener?.('close', abort);
  }
}
