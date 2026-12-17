import { randomUUID } from 'node:crypto';
import { requireActivationContext } from '../admission/activation-acceptance.mjs';

const terminalStatuses = new Set(['succeeded', 'failed', 'timed_out', 'cancelled']);

// The caller supplies verified context separately from all untrusted request fields.
// admission({context, idempotencyKey, payload}) resolves to an ID only after commit,
// matching acceptActivation. A rejection or exception must never return that ID.
export function createActivationHandlers({ admission, activations, now = () => new Date(), requestId = randomUUID } = {}) {
  function error(statusCode, code, message, request, resource) {
    const id = requestId();
    return { statusCode, body: { status: statusCode, code, message, detail: {},
      requestId: id, correlationId: request.correlationId ?? id,
      timestamp: now().toISOString(), resource, retryable: statusCode === 503 } };
  }
  return {
    async submit(request, verifiedContext) {
      const resource = { type: 'function', path: `/v1/functions/actions/${request.resourceId}/async-invocations` };
      try { requireActivationContext(verifiedContext); }
      catch { return error(401, 'GW_UNAUTHENTICATED', 'Verified scope is required.', request, resource); }
      if (!admission) return error(503, 'GW_ADMISSION_UNAVAILABLE', 'Activation admission is unavailable.', request, resource);
      if (typeof request.idempotencyKey !== 'string' || !request.idempotencyKey.trim()) {
        return error(400, 'GW_INVALID_REQUEST', 'An idempotency key is required.', request, resource);
      }
      try {
        const activationId = await admission({
          context: { tenant_id: verifiedContext.tenant_id, workspace_id: verifiedContext.workspace_id },
          idempotencyKey: request.idempotencyKey,
          payload: { resourceId: request.resourceId, parameters: request.body ?? {} },
        });
        if (typeof activationId !== 'string' || !activationId.trim()) throw new Error('Invalid acceptance');
        return { statusCode: 202, body: { activationId } };
      } catch {
        return error(503, 'GW_ADMISSION_UNAVAILABLE', 'Activation admission is unavailable.', request, resource);
      }
    },
    async retrieve(request, verifiedContext) {
      const resource = { type: 'activation', path: `/v1/functions/activations/${request.activationId}` };
      try { requireActivationContext(verifiedContext); }
      catch { return error(401, 'GW_UNAUTHENTICATED', 'Verified scope is required.', request, resource); }
      const scope = { tenant_id: verifiedContext.tenant_id, workspace_id: verifiedContext.workspace_id };
      let record;
      try { record = await activations?.find({ ...scope, activation_id: request.activationId }); }
      catch { return error(503, 'GW_ACTIVATION_UNAVAILABLE', 'Activation retrieval is unavailable.', request, resource); }
      // Defense in depth: even a faulty port cannot return another scope's result.
      if (!record || record.tenant_id !== scope.tenant_id || record.workspace_id !== scope.workspace_id
          || record.activation_id !== request.activationId) {
        return error(404, 'GW_ACTIVATION_NOT_FOUND', 'Activation not found.', request, resource);
      }
      const body = { activationId: record.activation_id, status: record.status };
      if (terminalStatuses.has(record.status)) body.result = record.result ?? null;
      return { statusCode: 200, body };
    },
  };
}
