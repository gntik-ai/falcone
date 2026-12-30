// POST /v1/internal/flow-runs/{runId}/function-invocations — a step of a published flow, running on
// the native flow worker, calls a Function of the flow's own workspace. A run acts with its
// workspace's authority; the control plane decides that from its own tables, never from the request.
// Never log the assertion, the body or an error message: they can carry credentials or input.
import { authorizeFlowRun, parseFunctionRequest } from './flow-run-authority.mjs';
export { flowFunctionInvocationSettings } from './flow-run-authority.mjs';
import { runAuthorizedFunction } from './fn-handlers.mjs';
import * as store from './tenant-store.mjs';

const refuse = (statusCode, code, message, retryable = false) => ({ statusCode, body: { code, message, retryable } });

export function invocationAnswer({ activationId, run, backend }) {
  const native = backend === 'native';
  // Nothing ran: the native worker pool was full or the dispatcher got no token in time.
  if (native && run.status !== 'success' && run.result?.code === 'busy') {
    return refuse(503, 'POOL_AT_CAPACITY', 'The function worker pool is full.', true);
  }
  if (native && run.outcome === 'refused' && run.result?.code === 'SECRET_UNAVAILABLE') {
    return refuse(503, 'SECRET_UNAVAILABLE', run.result.message, true);
  }
  if (native && run.notDispatched) {
    return refuse(503, 'GW_ADMISSION_UNAVAILABLE', 'Activation admission is unavailable.', true);
  }
  if (run.status === 'success') return { statusCode: 200, body: { status: 'success', activationId, result: run.result ?? null, error: null } };
  const timedOut = run.statusCode === 504
    || (native && (run.result?.code === 'timeout' || run.result?.detail?.reason === 'max_runtime_exceeded'));
  return { statusCode: 200, body: { status: timedOut ? 'timeout' : 'error', activationId, result: null, error: run.result ?? null } };
}

export async function fnFlowInvoke(ctx) {
  const authority = await authorizeFlowRun(ctx, parseFunctionRequest);
  if (authority.statusCode) return authority;
  const { claims: { tenantId, workspaceId, runId }, request: { operationId, attemptId, actionId, params }, flowId } = authority;
  const unavailable = () => refuse(503, 'GW_ADMISSION_UNAVAILABLE', 'Activation admission is unavailable.', true);
  const flow = { ...(flowId ? { flowId } : { rootFlowId: authority.rootFlowId }), runId: authority.actualRunId, ...(authority.actualRunId !== runId ? { rootRunId: runId } : {}), operationId, attemptId };
  let fn;
  try { fn = await (ctx.store ?? store).getFnAction(ctx.pool, actionId, tenantId); }
  catch (error) {
    console.error('[control-plane] flow function invocation: lookup failed', { runId, operationId, attemptId, code: error?.code });
    return unavailable();
  }
  const principal = `flow:${authority.rootFlowId}`;
  const audited = (answer, activationId) => ({ ...answer, auditActor: principal,
    auditScope: { tenantId, workspaceId, resourceId: actionId },
    flowAudit: { ...flow, resourceId: actionId, ...(activationId ? { activationId } : {}),
      ...(answer.body.code ? { code: answer.body.code } : {}) } });
  if (!fn || fn.tenant_id !== tenantId || fn.workspace_id !== workspaceId) {
    return audited(refuse(404, 'ACTION_NOT_FOUND', 'The action was not found.'));
  }

  let outcome;
  try {
    outcome = await runAuthorizedFunction(ctx, fn, {
      params,
      caller: { tenantId, workspaceId, principal, actorType: 'service_account', roles: ['workspace_service_account'] },
      payload: { flow },
      nativeCaller: true,
    });
  } catch (error) {
    // The Function may already have run, so this is not offered for retry.
    console.error('[control-plane] flow function invocation failed', { runId, operationId, attemptId, code: error?.code });
    return audited(refuse(500, 'INVOCATION_FAILED', 'The invocation could not be completed.'));
  }
  if (outcome.refusal) {
    const { statusCode, body, headers } = outcome.refusal;
    return audited({ ...refuse(statusCode, body.code, body.message, body.retryable ?? body.code === 'KNATIVE_UNAVAILABLE'),
      ...(headers ? { headers } : {}) });
  }
  return audited(invocationAnswer(outcome), outcome.activationId);
}
