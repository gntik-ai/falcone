import { nativeFunctionSettings } from './native-function-settings.mjs';
import { nativeEligible } from './function-builds/mode.mjs';
import { createPublicKey, randomUUID } from 'node:crypto';
import { readSelection } from './functions-api/backend-selection/index.mjs';
import { ActiveRevisionNotFound, createActiveRevisionBinding } from './functions-api/revisions/active-binding.mjs';
import { createRevisionRuntimeReader } from './revision-runtime-manifest.mjs';
import { createRevisionRouteStore } from './revision-route-store.mjs';
import { createNativeDispatcherFromEnv, legacyWorkspace, readNativeWorkerPools } from './serverless-native-dispatch.mjs';
import { createNativeAttemptContext } from './serverless/credentials/native-attempt.mjs';
import { createMountedKeySource } from './serverless/credentials/key-source.mjs';
import { closeSecretAttempt, openSecretAttempt } from './function-secret-attempts.mjs';
import { SECRET_CREDENTIAL_AUDIENCE, SECRET_UNAVAILABLE_MESSAGE, secretNamesOfGrants } from './function-secret-refs.mjs';

export { readNativeWorkerPools };

const FUEL_PER_SECOND = 2_000_000_000;

// Which pool runs this workspace's Functions: a listed pool; {} for the NATIVE_WORKER_URL settings
// (always, without a pools file); or null, when no pool serves it. Never another workspace's pool.
export async function functionsPoolFor(env, { tenantId, workspaceId }) {
  const pools = readNativeWorkerPools(env);
  if (!pools) return {};
  const served = legacyWorkspace(env);
  const listed = pools.filter(pool => pool.workspaceId === workspaceId);
  // The ids file can change after the start validated the pools: a workspace claimed by both gets none.
  if (served?.workspaceId === workspaceId) return !listed.length && served.tenantId === tenantId ? {} : null;
  // A listed workspace id under another tenant gets no pool.
  return listed.find(pool => pool.tenantId === tenantId) ?? null;
}

export function invokeRefusal(ctx, row, kind) {
  const errors = {
    engine: [503, 'NATIVE_WORKER_ENGINE_UNAVAILABLE', 'No compatible worker accepted the call during the pool update.', 'engine_version_mismatch'],
    busy: [503, 'busy', 'The worker has no free execution capacity.', 'at_capacity'],
    unbuilt: [409, 'FUNCTION_NOT_BUILT', 'This Function has no built version yet.', null],
    starting: [503, 'REVISION_STARTING', 'The selected function revision is starting.', 'artifact_unavailable'],
    revision: [404, 'GW_REVISION_UNAVAILABLE', 'The selected function revision is unavailable.', 'revision_unavailable'],
    mode: [403, 'GW_OCI_NOT_AUTHORIZED', 'OCI execution is not authorized for this workspace.', 'oci_not_authorized'],
    // Admission failures retain the existing default ErrorResponse.
    admission: [500, 'GW_ADMISSION_UNAVAILABLE', 'Activation admission is unavailable.', null],
    secret: [503, 'SECRET_UNAVAILABLE', SECRET_UNAVAILABLE_MESSAGE, 'secret_unavailable'],
    pool: [409, 'NO_FUNCTIONS_POOL', 'No Functions pool serves this workspace, so the function cannot run here yet.', null],
  };
  const [status, code, message, reason] = errors[kind];
  const requestId = randomUUID();
  return { auditScope: { tenantId: row.tenant_id, workspaceId: row.workspace_id, resourceId: row.resource_id },
    auditRefusalCode: code, statusCode: status, body: { status, code, message, detail: reason ? { reason } : {},
    retryable: ['admission', 'starting', 'busy', 'secret', 'engine'].includes(kind), requestId,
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
      if (env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production') {
        return { refusal: invokeRefusal(ctx, row, 'mode') };
      }
      if (!(await nativeEligible(db, env, scope))) {
        try {
          await createActiveRevisionBinding(db).read({ tenant_id: scope.tenantId, workspace_id: scope.workspaceId, function_id: scope.resourceId });
        } catch (error) {
          if (error instanceof ActiveRevisionNotFound) return { refusal: invokeRefusal(ctx, row, 'unbuilt') };
          throw error;
        }
        return { refusal: invokeRefusal(ctx, row, 'mode') };
      }
      const target = await functionsPoolFor(env, scope);
      if (!target) return { refusal: invokeRefusal(ctx, row, 'pool') };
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
        return { refusal: invokeRefusal(ctx, row, error instanceof ActiveRevisionNotFound ? 'unbuilt' : error.code === 'INVALID_RUNTIME_PROJECTION' ? 'mode' : 'revision') };
      }
      if (runtime.revision.runtime_mode !== 'wasm' || runtime.projection.runtime_mode !== 'wasm') {
        return { refusal: invokeRefusal(ctx, row, 'mode') };
      }
      // The row holds the newest definition; while another version answers, its own settings apply.
      const settings = (await db.query(`SELECT timeout_ms, memory_mb, plain_settings FROM fn_action_versions
        WHERE resource_id=$1 AND tenant_id=$2 AND status='active' LIMIT 1`, [scope.resourceId, scope.tenantId]))?.rows?.[0] ?? row;
      const storedLimitsOutOfRange = (Number.isInteger(settings.timeout_ms) && (settings.timeout_ms < 1000 || settings.timeout_ms > 60000))
        || (Number.isInteger(settings.memory_mb) && (settings.memory_mb < 64 || settings.memory_mb > 512));
      if (settings.plain_settings != null || storedLimitsOutOfRange) {
        const limits = nativeFunctionSettings({}, settings, env);
        runtime.projection.budgets.timeout_ms = limits.timeoutMs;
        runtime.projection.budgets.memory_bytes = limits.memoryMb * 1048576;
      }
      // The time limit decides how long a Function may compute: fuel for each started second of it, never
      // less than the revision's own budget. Set per call, so signed manifests stay as they are.
      const { budgets } = runtime.projection;
      budgets.fuel = Math.min(Number.MAX_SAFE_INTEGER,
        Math.max(budgets.fuel, Math.ceil(budgets.timeout_ms / 1000) * FUEL_PER_SECOND));
      // Owned copy survives operator changes and caller mutation across awaits.
      return structuredClone({ backend: 'native', alphaEnabled: true, scope,
        ...(target.workerUrl ? { pool: target } : {}),
        snapshot: { ...runtime, selection_generation: selection.generation } });
    });
  } catch { return { refusal: invokeRefusal(ctx, row, 'admission') }; }
}

export async function dispatchPinnedNative(ctx, row, pinned, activationId) {
  const env = ctx.env ?? process.env;
  try {
    const dispatcher = createNativeDispatcherFromEnv(env, ctx.nativeDispatcherOptions ?? {}, pinned.pool);
    const kid = env.NATIVE_EXECUTION_KEY_ID;
    const path = env.NATIVE_EXECUTION_KEY_PATH;
    const pool_profile = pinned.pool?.poolProfile ?? env.NATIVE_EXECUTION_POOL_PROFILE;
    const maxLifetimeSeconds = Number(env.NATIVE_EXECUTION_MAX_LIFETIME_SECONDS);
    if (!dispatcher || !kid || !path?.startsWith('/') || !pool_profile
      || !Number.isFinite(maxLifetimeSeconds) || maxLifetimeSeconds <= 0) throw new Error('Missing execution configuration');
    const keySource = ctx.nativeExecutionKeySource ?? createMountedKeySource({ kid, path });
    const signingKey = await keySource.getSigningKey();
    const keySet = new Map([[signingKey.kid, createPublicKey(signingKey.key)]]);
    const deadline = new Date(Date.now() + Math.min(pinned.snapshot.projection.budgets.timeout_ms, maxLifetimeSeconds * 1000)).toISOString();
    // A credential that may fetch secrets is the execution-credential profile's: its audience, 300 s.
    const usesSecrets = secretNamesOfGrants(pinned.snapshot.projection.grants).length > 0;
    const attemptId = randomUUID();
    const issued = await createNativeAttemptContext({ snapshot: pinned.snapshot, scope: pinned.scope, pool_profile,
      activation_id: activationId, attempt_id: attemptId, deadline,
      invocation: { invocation_key: activationId } }, {
      env, keySource: { getSigningKey: async () => signingKey }, keySet,
      maxLifetimeSeconds: usesSecrets ? Math.min(maxLifetimeSeconds, 300) : maxLifetimeSeconds,
      audience: usesSecrets ? SECRET_CREDENTIAL_AUDIENCE : pinned.pool?.audience ?? env.NATIVE_WORKER_AUDIENCE,
    });
    if (issued.verdict !== 'accept') throw new Error('Execution credential refused');
    const invoke = (parameters, caller, limits) => dispatcher(pinned.snapshot, { parameters, caller }, issued.context, limits);
    if (!usesSecrets) return { invoke };
    await openSecretAttempt(ctx.pool, { attemptId, tenantId: pinned.scope.tenantId, workspaceId: pinned.scope.workspaceId,
      functionId: pinned.scope.resourceId, revisionId: pinned.snapshot.revision.revision_id, activationId,
      poolProfile: pool_profile, deadline });
    return { invoke: async (parameters, caller, limits) => {
      try { return await invoke(parameters, caller, limits); }
      // Tidying: the activation's transaction ends the right, and the deadline ends it without one.
      finally { await closeSecretAttempt(ctx.pool, attemptId).catch(() => {}); }
    } };
  } catch { return { refusal: invokeRefusal(ctx, row, 'admission') }; }
}
