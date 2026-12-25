import { nativeFunctionSettings } from './native-function-settings.mjs';
import { nativeEligible } from './function-builds/mode.mjs';
import { createPublicKey, randomUUID } from 'node:crypto';
import { readSelection } from './functions-api/backend-selection/index.mjs';
import { createActiveRevisionBinding } from './functions-api/revisions/active-binding.mjs';
import { createRevisionRuntimeReader } from './revision-runtime-manifest.mjs';
import { createRevisionRouteStore } from './revision-route-store.mjs';
import { createNativeDispatcherFromEnv } from './serverless-native-dispatch.mjs';
import { createNativeAttemptContext } from './serverless/credentials/native-attempt.mjs';
import { createMountedKeySource } from './serverless/credentials/key-source.mjs';

export function invokeRefusal(ctx, row, kind) {
  const errors = {
    starting: [503, 'REVISION_STARTING', 'The selected function revision is starting.', 'artifact_unavailable'],
    revision: [404, 'GW_REVISION_UNAVAILABLE', 'The selected function revision is unavailable.', 'revision_unavailable'],
    mode: [403, 'GW_OCI_NOT_AUTHORIZED', 'OCI execution is not authorized for this workspace.', 'oci_not_authorized'],
    // Admission failures retain the existing default ErrorResponse.
    admission: [500, 'GW_ADMISSION_UNAVAILABLE', 'Activation admission is unavailable.', null],
  };
  const [status, code, message, reason] = errors[kind];
  const requestId = randomUUID();
  return { auditScope: { tenantId: row.tenant_id, workspaceId: row.workspace_id, resourceId: row.resource_id },
    auditRefusalCode: code, statusCode: status, body: { status, code, message, detail: reason ? { reason } : {},
    retryable: ['admission', 'starting'].includes(kind), requestId,
    correlationId: ctx.callerContext?.correlationId ?? requestId, timestamp: new Date().toISOString(),
    resource: { type: 'function_action', id: row.resource_id,
      path: `/v1/functions/actions/${row.resource_id}/invocations` } } };
}

// Called only after function invoke authorization. Nothing here accepts scope,
// revision identity, mode, selection or execution claims from the request body.
export async function pinSynchronousInvoke(ctx, row) {
  const env = ctx.env ?? process.env;
  if (env.FUNCTIONS_NATIVE_ALPHA !== 'true') return { backend: 'knative' };
  const scope = { tenantId: row.tenant_id, workspaceId: row.workspace_id, resourceId: row.resource_id };
  try {
    return await readSelection(ctx.pool, scope, env, async (selected, db) => {
      const selection = structuredClone(selected);
      if (!['knative', 'native'].includes(selection.backend)
        || !Number.isSafeInteger(selection.generation) || selection.generation < 0
        || (selection.backend === 'native' && selection.target_mode !== 'wasm')) {
        return { refusal: invokeRefusal(ctx, row, 'admission') };
      }
      if (selection.backend !== 'native') return { backend: 'knative', generation: selection.generation, alphaEnabled: true };
      if (env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production'
        || !(await nativeEligible(db, env, scope))) {
        return { refusal: invokeRefusal(ctx, row, 'mode') };
      }
      const revisionScope = { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, function_id: scope.resourceId };
      let runtime;
      try {
        const active = await createActiveRevisionBinding(db).read(revisionScope);
        const stored = await createRevisionRouteStore(db).getRevision(revisionScope, active.revision_id);
        const record = stored?.record;
        if (!record || record.revision_id !== active.revision_id
          || Object.entries(revisionScope).some(([field, value]) => record[field] !== value)) {
          return { refusal: invokeRefusal(ctx, row, 'revision') };
        }
        // Refuse OCI before requiring a Wasm manifest. This is the immutable
        // record, never the mutable function row. Only the reader maps legacy mode.
        if (record.runtime_mode !== undefined && record.runtime_mode !== 'wasm') {
          return { refusal: invokeRefusal(ctx, row, 'mode') };
        }
        runtime = await createRevisionRuntimeReader(db)(revisionScope, active.revision_id);
        if (runtime.revision.revision_id !== active.revision_id
          || Object.entries(revisionScope).some(([field, value]) => runtime.revision[field] !== value)) {
          return { refusal: invokeRefusal(ctx, row, 'revision') };
        }
      } catch (error) {
        return { refusal: invokeRefusal(ctx, row, error.code === 'INVALID_RUNTIME_PROJECTION' ? 'mode' : 'revision') };
      }
      if (runtime.revision.runtime_mode !== 'wasm' || runtime.projection.runtime_mode !== 'wasm') {
        return { refusal: invokeRefusal(ctx, row, 'mode') };
      }
      const storedLimitsOutOfRange = (Number.isInteger(row.timeout_ms) && (row.timeout_ms < 1000 || row.timeout_ms > 60000))
        || (Number.isInteger(row.memory_mb) && (row.memory_mb < 64 || row.memory_mb > 512));
      if (row.plain_settings != null || storedLimitsOutOfRange) {
        const limits = nativeFunctionSettings({}, row, env);
        runtime.projection.budgets.timeout_ms = limits.timeoutMs;
        runtime.projection.budgets.memory_bytes = limits.memoryMb * 1048576;
      }
      // Owned copy survives operator changes and caller mutation across awaits.
      return structuredClone({ backend: 'native', alphaEnabled: true, scope,
        snapshot: { ...runtime, selection_generation: selection.generation } });
    });
  } catch { return { refusal: invokeRefusal(ctx, row, 'admission') }; }
}

export async function dispatchPinnedNative(ctx, row, pinned, activationId) {
  const env = ctx.env ?? process.env;
  try {
    const dispatcher = createNativeDispatcherFromEnv(env);
    const kid = env.NATIVE_EXECUTION_KEY_ID;
    const path = env.NATIVE_EXECUTION_KEY_PATH;
    const pool_profile = env.NATIVE_EXECUTION_POOL_PROFILE;
    const maxLifetimeSeconds = Number(env.NATIVE_EXECUTION_MAX_LIFETIME_SECONDS);
    if (!dispatcher || !kid || !path?.startsWith('/') || !pool_profile
      || !Number.isFinite(maxLifetimeSeconds) || maxLifetimeSeconds <= 0) throw new Error('Missing execution configuration');
    const keySource = ctx.nativeExecutionKeySource ?? createMountedKeySource({ kid, path });
    const signingKey = await keySource.getSigningKey();
    const keySet = new Map([[signingKey.kid, createPublicKey(signingKey.key)]]);
    const deadline = new Date(Date.now() + Math.min(pinned.snapshot.projection.budgets.timeout_ms, maxLifetimeSeconds * 1000)).toISOString();
    const issued = await createNativeAttemptContext({ snapshot: pinned.snapshot, scope: pinned.scope, pool_profile,
      activation_id: activationId, attempt_id: randomUUID(), deadline,
      invocation: { invocation_key: activationId } }, {
      env, keySource: { getSigningKey: async () => signingKey }, keySet, maxLifetimeSeconds,
      audience: env.NATIVE_WORKER_AUDIENCE,
    });
    if (issued.verdict !== 'accept') throw new Error('Execution credential refused');
    return { invoke: (parameters, caller) => dispatcher(pinned.snapshot, { parameters, caller }, issued.context) };
  } catch { return { refusal: invokeRefusal(ctx, row, 'admission') }; }
}
