import { recordFunctionCall } from './metrics-registry.mjs';
import { normalizeFunctionHosts, hostChanges, httpGrants } from './function-egress.mjs';
import { FUNCTION_LANGUAGES, languageForRuntime, readsSecrets } from './function-builds/languages.mjs';
import { readSelection } from './functions-api/backend-selection/index.mjs';
import { nativeFunctionSettings } from './native-function-settings.mjs';
import { listPythonComponents } from './functions-api/revisions/component-list.mjs';
import { nativeAlphaFetchIdentity } from './native-alpha-fetch-identity.mjs';
// Console Functions page (/console/functions) handlers — REAL execution.
//
// Wires the repo's /v1/functions/* surface to the real Kubernetes function
// executor (function-executor.mjs): deploy stores the nodejs source; invoke runs
// it in an ephemeral Job and records a real activation (result + logs). Shapes
// match what ConsoleFunctionsPage consumes (FunctionAction / FunctionActivation /
// FunctionInvocationAccepted / GatewayMutationAccepted).
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pinSynchronousInvoke, dispatchPinnedNative, invokeRefusal, functionsPoolFor } from './synchronous-native-invoke.mjs';
import { deployPythonComponent, fetchPythonComponent } from './functions-api/revisions/python-component.mjs';
import { activeBuildRunner } from './function-builds/runner.mjs';
import { isSourceBuildTester, preparationEnabled, sourceBuildEnabled } from './function-builds/mode.mjs';
import { buildOut, changeFunction, getBuild, listBuilds, queueBuild, servingRevisionId, sourceDigestOf, supersedeBuilds } from './function-builds/store.mjs';
import { activePreparer, publishPrebuilt, servingState, servingVersionRestorable } from './function-builds/preparer.mjs';
import { withFunctionSecretLock } from './function-secret-lock.mjs';
import { normalizeFunctionSecretRefs, normalizeNativeSecretRefs, functionSecretRefs, secretValueLongEnough, usesSecretHelper, secretHelperCall,
  MAX_FUNCTION_SECRETS, MIN_SECRET_VALUE_CHARS } from './function-secret-refs.mjs';
import * as store from './tenant-store.mjs';
import { acceptBackgroundCall, activeBackgroundRunner } from './function-background.mjs';
import { invalidIdempotencyKeyResponse } from '../../packages/internal-contracts/src/http-idempotency.mjs';
import { deployKnativeService, deleteKnativeService, readKnativeDefinition, invokeKnative, waitKsvcReady, ksvcNameForWorkspace, ksvcHost, isReservedFunctionEnvName, pruneInlineFunctionRevisions, resolveKnativeRevision } from './function-executor.mjs';
import { getSharedVaultStore, vaultStoreHealthSnapshot } from './vault-secrets.mjs';
import { canManageTenant } from './tenant-scope.mjs';
import { canAccessWorkspace, WORKSPACE_ACTIONS } from './workspace-authz.mjs';
import { functionsDisabledResponse, knativeUnavailableResponse } from './knative-runtime.mjs';
import { createRuntimeCleanupRepository } from './runtime-cleanup-repository.mjs';
import { recordKnativeDependencyEvent } from './metrics-registry.mjs';
import { checkDimensionQuota, quotaDenial } from './dimension-quota.mjs';

// Scope-validation builder for function definition import (#683). It lives in apps/control-plane-executor
// (vendored into the CP image at /repo/apps/control-plane-executor, alongside packages/internal-contracts
// which it imports) but is LAZILY loaded so this module also imports cleanly in the blackbox test
// harness (which runs from the repo root, where `/repo` does not exist). The image path is tried
// first; the repo-relative path is the test fallback. Cached after first resolution.
const IMPORT_ERROR_CODES = Object.freeze({
  COLLISION: 'IMPORT_COLLISION', POLICY_CONFLICT: 'IMPORT_POLICY_CONFLICT',
  SCOPE_VIOLATION: 'IMPORT_SCOPE_VIOLATION', UNSUPPORTED_BUNDLE: 'IMPORT_UNSUPPORTED_BUNDLE'
});
let _validateImportBundle = null;
async function loadValidateImportBundle() {
  if (_validateImportBundle) return _validateImportBundle;
  const candidates = [
    '/repo/apps/control-plane-executor/src/functions-import-export.mjs',
    new URL('../control-plane-executor/src/functions-import-export.mjs', import.meta.url).href
  ];
  for (const c of candidates) {
    try { const m = await import(c); if (m?.validateImportBundle) { _validateImportBundle = m.validateImportBundle; return _validateImportBundle; } }
    catch { /* try the next candidate */ }
  }
  // Last-resort inline fallback (keeps imports working even if neither path resolves): enforce the
  // same tenant/workspace scope guard the product builder enforces.
  _validateImportBundle = (bundle = {}, context = {}) => {
    for (const r of Array.isArray(bundle.resources) ? bundle.resources : []) {
      const t = r.tenantId ?? bundle.tenantId ?? context.tenantId;
      const w = r.workspaceId ?? bundle.workspaceId ?? context.workspaceId;
      if ((context.tenantId && t && t !== context.tenantId) || (context.workspaceId && w && w !== context.workspaceId)) {
        return { valid: false, code: IMPORT_ERROR_CODES.SCOPE_VIOLATION, violations: ['import bundle references a resource outside the caller scope.'] };
      }
    }
    return { valid: true, code: null, violations: [] };
  };
  return _validateImportBundle;
}

const ok = (statusCode, body) => ({ statusCode, body });
const err = (statusCode, code, message) => ({ statusCode, body: { code, message } });

// OpenBao-backed workspace-secret store (add-vault-secret-consumption, #612). Null when OpenBao is not
// configured (BAO_ADDR/BAO_TOKEN or compatible VAULT_* env unset) — the secrets API reports the backend disabled and
// deployments declaring secret refs fail closed with 501.
const vaultStore = getSharedVaultStore();

// Read-only process health for the same store used by secret routes.
export function secretBackendHealth() {
  return vaultStoreHealthSnapshot(vaultStore);
}

// Resolve the caller's workspace, returning null without verified workspace authority so a
// secret read/write cannot reach an unauthorized workspace. Superadmin/internal may operate
// cross-tenant (callerTenantId → null). The Postgres store is taken from ctx.store ?? store so tests
// can inject a fake (repo DI seam, parity with b-handlers.mjs).
async function ownedWorkspace(ctx, workspaceId) {
  if (!workspaceId) return null;
  const st = ctx.store ?? store;
  const ws = await st.getWorkspace(ctx.pool, workspaceId);
  if (!ws) return null;
  const t = callerTenantId(ctx.identity);
  if (t && ws.tenant_id !== t) return null;
  if (!canAccessWorkspace(ctx.identity, { tenant_id: ws.tenant_id, workspace_id: ws.id },
    WORKSPACE_ACTIONS.function)) return null;
  return ws;
}

function lockedSecretOperation(ctx, ws, operation) {
  return withFunctionSecretLock(ctx.pool, ws.tenant_id, ws.id,
    (pool) => operation({ ...ctx, pool, functionSecretLockHeld: true }));
}

// Registry reads are tenant- and workspace-scoped; failures cannot silently under-count consumers.
async function secretConsumers(ctx, ws, secretName) {
  const rows = await (ctx.store ?? store).listFnActions(ctx.pool, ws.id, ws.tenant_id);
  return rows.filter((r) => (!r.tenant_id || r.tenant_id === ws.tenant_id)
    && (!r.workspace_id || r.workspace_id === ws.id)
    && functionSecretRefs(r).some((ref) => (typeof ref === 'string' ? ref : ref?.name ?? ref?.secretName) === secretName));
}

async function resolvedRefCount(ctx, ws, secretName) {
  return (await secretConsumers(ctx, ws, secretName)).length;
}

function normalizedSecretRefs(row) {
  return normalizeFunctionSecretRefs(functionSecretRefs(row));
}

async function resolveDeclaredFunctionSecrets(ctx, tenantId, workspaceId, refs) {
  if (!refs.length) return { secretEnv: [] };
  const vault = ctx.vaultStore ?? vaultStore;
  if (!vault) return { error: err(501, 'SECRETS_BACKEND_DISABLED', 'workspace secrets require the OpenBao backend (not configured)') };
  let secretEnv;
  try { secretEnv = await vault.resolveEnv(tenantId, workspaceId, refs); }
  catch { return { error: err(502, 'SECRET_RESOLVE_FAILED', 'Workspace secrets could not be resolved.') }; }
  if (secretEnv.length !== refs.length) return { error: err(400, 'SECRET_NOT_FOUND', 'A declared workspace secret is missing') };
  return { secretEnv };
}

// The secrets a native version may name: at most 16 of its workspace, each present and long enough
// for the worker to redact. Refusals carry the name, never anything of the value.
async function checkNativeSecrets(ctx, ws, language, refs) {
  if (!language || !readsSecrets(language)) {
    return err(400, 'SECRETS_NOT_SUPPORTED', 'Workspace secrets require a Function built from source.');
  }
  if (refs.length > MAX_FUNCTION_SECRETS) {
    return err(400, 'TOO_MANY_SECRETS', `A Function may name at most ${MAX_FUNCTION_SECRETS} secrets; "${refs[MAX_FUNCTION_SECRETS].name}" is one too many.`);
  }
  const vault = ctx.vaultStore ?? vaultStore;
  if (!vault) return err(501, 'SECRETS_BACKEND_DISABLED', 'workspace secrets require the OpenBao backend (not configured)');
  for (const { name } of refs) {
    let value;
    try { value = await vault.getValue(ws.tenant_id, ws.id, name); }
    catch { return err(502, 'SECRET_RESOLVE_FAILED', 'Workspace secrets could not be resolved.'); }
    if (value == null) return err(400, 'SECRET_NOT_FOUND', `Workspace secret "${name}" does not exist.`);
    if (!secretValueLongEnough(value)) {
      return err(400, 'SECRET_TOO_SHORT', `Workspace secret "${name}" must be at least ${MIN_SECRET_VALUE_CHARS} characters long.`);
    }
  }
  return null;
}

// The native Functions a secret cannot be deleted under: those whose definition, active version or
// unfinished build names it.
async function liveSecretUsers(ctx, ws, name) {
  if ((ctx.env ?? process.env).FUNCTIONS_NATIVE_ALPHA !== 'true' || typeof ctx.pool?.query !== 'function') return [];
  const { rows } = await ctx.pool.query(`SELECT a.resource_id, a.action_name FROM fn_actions a
    WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND a.lifecycle_status IS DISTINCT FROM 'deletion_pending'
      AND EXISTS (SELECT 1 FROM function_builds b WHERE b.tenant_id=a.tenant_id AND b.workspace_id=a.workspace_id
        AND b.function_id=a.resource_id AND NOT b.prebuilt)
      AND (a.secret_refs @> $3::jsonb
        OR EXISTS (SELECT 1 FROM fn_action_versions v WHERE v.tenant_id=a.tenant_id AND v.resource_id=a.resource_id
          AND v.status='active' AND v.secret_refs @> $3::jsonb)
        OR EXISTS (SELECT 1 FROM function_builds b WHERE b.tenant_id=a.tenant_id AND b.workspace_id=a.workspace_id
          AND b.function_id=a.resource_id AND b.status IN ('queued','building','preparing') AND b.secret_names ? $4))
    ORDER BY a.action_name`, [ws.tenant_id, ws.id, JSON.stringify([{ name }]), name]);
  return rows ?? [];
}

// A Function that has builds may keep a Knative Service of an earlier definition: it still answers
// while the first build is pending, and again when the Function is switched back. What that Service
// runs, not the current definition, says whether a secret change reaches it.
async function knativeSecretTargets(ctx, ws, name, consumers) {
  if ((ctx.env ?? process.env).FUNCTIONS_NATIVE_ALPHA !== 'true' || typeof ctx.pool?.query !== 'function') return consumers;
  const { rows } = await ctx.pool.query(`SELECT a.* FROM fn_actions a
    WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND a.ksvc_name IS NOT NULL AND a.lifecycle_status IS DISTINCT FROM 'deletion_pending'
      AND EXISTS (SELECT 1 FROM function_builds b WHERE b.tenant_id=a.tenant_id AND b.workspace_id=a.workspace_id
        AND b.function_id=a.resource_id)
      AND (a.secret_refs @> $3::jsonb OR EXISTS (SELECT 1 FROM fn_action_versions v
        WHERE v.tenant_id=a.tenant_id AND v.resource_id=a.resource_id AND v.secret_refs @> $3::jsonb))`,
  [ws.tenant_id, ws.id, JSON.stringify([{ name }])]);
  const built = new Set((rows ?? []).map((row) => row.resource_id));
  return [...consumers.filter((row) => !built.has(row.resource_id)),
    ...(rows ?? []).map((row) => ({ ...row, readDeployed: true }))];
}

// What the Knative Service of this Function runs, with the secret mapping it was deployed with; null
// when there is no Service.
async function deployedDefinition(ctx, ws, row) {
  const live = await readKnativeDefinition(row.ksvc_name, { tenantId: ws.tenant_id,
    functionResourceId: row.resource_id, request: ctx.functionKubernetesRequest });
  if (!live) return null;
  if (live.secretRefs || !live.envNames.length) {
    return { source_code: live.source, secret_refs: live.secretRefs ?? [],
      memory_mb: live.memoryMb, timeout_ms: live.timeoutMs };
  }
  // A Service deployed before the mapping was recorded: the kept versions with its source and env
  // names must all map them alike. Versions can differ only in the names, so none is picked then.
  const aliases = (names) => [...names].sort().join(',');
  const mapping = (v) => JSON.stringify(normalizedSecretRefs(v).map(({ name, env }) => [env, name]).sort());
  const matches = (await (ctx.store ?? store).listFnActionVersions(ctx.pool, row.resource_id))
    .filter((v) => v.source_code === live.source
      && aliases(normalizedSecretRefs(v).map((ref) => ref.env)) === aliases(live.envNames));
  if (new Set(matches.map(mapping)).size !== 1) {
    throw new Error('The secret mapping of the deployed Function cannot be determined');
  }
  return matches[0];
}

async function propagateSecret(ctx, ws, consumers, deletedName = null) {
  const vault = ctx.vaultStore ?? vaultStore;
  const pendingResources = [];
  for (const row of consumers) {
    if (!row.ksvc_name) continue; // Imported definitions have no materialized runtime.
    try {
      if (row.lifecycle_status === 'deletion_pending') {
        await deleteKnativeService(row.ksvc_name, { tenantId: ws.tenant_id, functionResourceId: row.resource_id,
          request: ctx.functionKubernetesRequest, verifyAbsence: true });
        continue;
      }
      const definition = row.readDeployed ? await deployedDefinition(ctx, ws, row) : row;
      if (!definition) continue;
      const refs = normalizedSecretRefs(definition);
      const retained = refs.filter((ref) => ref.name !== deletedName);
      const secretEnv = await vault.resolveEnv(ws.tenant_id, ws.id, retained);
      await deployKnativeService(row.ksvc_name, definition.source_code, {
        tenantId: ws.tenant_id, workspaceId: ws.id, functionResourceId: row.resource_id,
        memoryMb: definition.memory_mb, timeoutMs: definition.timeout_ms, secretEnv, secretRefs: refs,
        rotateSecrets: true, request: ctx.functionKubernetesRequest,
      });
      const cleanup = await pruneInlineFunctionRevisions(row.ksvc_name, {
        tenantId: ws.tenant_id, functionResourceId: row.resource_id, request: ctx.functionKubernetesRequest,
      });
      pendingResources.push(...cleanup.pending.map((item) => ({ resourceId: row.resource_id, ...item })));
    } catch {
      // Continue revoking other consumers; raw upstream exceptions can contain values.
      pendingResources.push({ resourceId: row.resource_id, reason: 'projection_or_cleanup_failed' });
    }
  }
  if (pendingResources.length) {
    throw Object.assign(new Error('Function secret propagation is pending'), {
      affectedFunctions: consumers.map((row) => row.resource_id), pendingResources,
    });
  }
}

function secretMutationError(code, error) {
  // Keep the existing backend-unavailable response without ever forwarding upstream messages.
  // Propagation failures additionally report value-free, retryable cleanup obligations.
  const message = error?.pendingResources
    ? 'Workspace secret propagation could not be completed; retry the operation.' : 'vault unavailable';
  return { statusCode: 502, body: { code, message,
    ...(error?.pendingResources ? { affectedFunctions: error.affectedFunctions, pendingResources: error.pendingResources } : {}) } };
}

// Stamp the published FunctionWorkspaceSecret metadata onto a store meta object: tenantId/workspaceId
// come from the VERIFIED workspace (never the body), resolvedRefCount counts persisted consumers. The store already
// supplies { secretName, name (alias), timestamps, description? } and NEVER a value or KV version.
function secretMetaOut(meta, ws, refCount) {
  return {
    secretName: meta.secretName ?? meta.name,
    name: meta.name ?? meta.secretName, // backward-compat alias
    tenantId: ws.tenant_id,
    workspaceId: ws.id,
    resolvedRefCount: refCount ?? 0,
    timestamps: meta.timestamps ?? { createdAt: null, updatedAt: null },
    ...(meta.description !== undefined ? { description: meta.description } : {}),
  };
}

// Audit attribution comes from the verified workspace, including bodyless and error responses.
function auditedSecretResult(result, ws) {
  return { ...result, auditScope: { tenantId: ws.tenant_id, workspaceId: ws.id } };
}

// Resolve the function's invocation input from the request body. The documented body is the
// `{ parameters: {...} }` envelope (OpenAPI FunctionInvocationWriteRequest); a bare top-level
// input map is also accepted so a body like {n:21} is honored, not silently dropped. Envelope-only
// fields are never passed to the function as input.
export function invocationInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  if (body.parameters && typeof body.parameters === 'object' && !Array.isArray(body.parameters)) {
    return body.parameters;
  }
  const { parameters, responseMode, triggerContext, idempotencyScope, versionId, execution, ...rest } = body;
  return rest;
}

// Returns the caller's tenantId to use as a scope predicate on fn_actions queries,
// or null for superadmin/internal callers (they may operate cross-tenant).
function callerTenantId(identity) {
  if (!identity) return null;
  if (identity.actorType === 'superadmin' || identity.actorType === 'internal') return null;
  return identity.tenantId ?? null;
}

const FUNCTION_WORKSPACE_MUTATION_ROLES = new Set([
  'workspace_owner',
  'workspace_admin',
  'workspace_developer',
]);

// Function writes are workspace mutations, not merely same-tenant operations. Tenant/platform
// control-plane identities have no administrative bypass: every caller must carry both a
// write-capable workspace role and a verified binding for the target workspace.
// The workspace is always resolved from persisted state (or the create target), never trusted from
// a caller-supplied Function body alone.
export function canMutateFunctionWorkspace(identity, workspace) {
  if (!identity || !workspace?.id || !workspace?.tenant_id) return false;
  const roles = new Set(Array.isArray(identity.roles) ? identity.roles : []);
  if (identity.tenantId !== workspace.tenant_id) return false;
  if (![...roles].some((role) => FUNCTION_WORKSPACE_MUTATION_ROLES.has(role))) return false;

  const claimedWorkspaceIds = new Set(
    [identity.workspaceId, ...(Array.isArray(identity.workspaceIds) ? identity.workspaceIds : [])]
      .filter(Boolean)
      .map(String),
  );
  return claimedWorkspaceIds.has(String(workspace.id));
}

const FUNCTION_READ_ROLES = new Set([
  'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_operator',
  'workspace_viewer', 'workspace_auditor', 'service_account', 'workspace_service_account', 'developer_external',
]);
const FUNCTION_PLATFORM_READ_ROLES = new Set([
  'platform_operator', 'platform_auditor', 'platform_admin', 'superadmin',
]);
const FUNCTION_INVOKE_ROLES = new Set([
  'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_operator',
  'service_account', 'workspace_service_account', 'developer_external',
]);
export function canAccessFunctionWorkspace(identity, workspace, mode = 'read') {
  if (!identity || !workspace?.id || !workspace?.tenant_id) return false;
  const roles = new Set(Array.isArray(identity.roles) ? identity.roles : []);
  const trustedPlatformReader = (identity.trustKind ?? identity.trust?.kind) === 'platform'
    && [...roles].some((role) => FUNCTION_PLATFORM_READ_ROLES.has(role));
  if (mode === 'read' && trustedPlatformReader) return true;
  if (identity.tenantId !== workspace.tenant_id) return false;
  const actions = mode === 'invoke' ? WORKSPACE_ACTIONS.functionInvoke : WORKSPACE_ACTIONS.function;
  if (!canAccessWorkspace(identity, { tenant_id: workspace.tenant_id, workspace_id: workspace.id }, actions)) return false;
  if (mode === 'read' && (roles.has('tenant_owner') || roles.has('tenant_admin'))) return true;
  const allowed = mode === 'invoke' ? FUNCTION_INVOKE_ROLES : FUNCTION_READ_ROLES;
  return [...roles].some((role) => allowed.has(role));
}

function functionVisible(ctx, row, mode = 'read') {
  return row && canAccessFunctionWorkspace(ctx.identity, { id: row.workspace_id, tenant_id: row.tenant_id }, mode);
}

function functionAuditScope(row) {
  return { tenantId: row.tenant_id, workspaceId: row.workspace_id, resourceId: row.resource_id };
}

function auditedFunctionOk(statusCode, body, row, functionEgressAudit) {
  return { ...ok(statusCode, body), auditScope: functionAuditScope(row), ...(functionEgressAudit ? { functionEgressAudit } : {}) };
}

// Public dispatch always injects this source. Requiring it at the handler boundary prevents a
// direct call from silently bypassing the dependency gate; focused tests inject a deterministic
// ready/unavailable source explicitly.
function runtimeFor(ctx) {
  if (!ctx.knativeRuntime || typeof ctx.knativeRuntime.status !== 'function'
      || typeof ctx.knativeRuntime.canServeWorkloads !== 'function') {
    throw new Error('knativeRuntime dependency is required');
  }
  return ctx.knativeRuntime;
}

function nativeFunctionRuntime(ctx, runtime) {
  const env = ctx.env ?? process.env;
  return env.FUNCTIONS_NATIVE_ALPHA === 'true'
    && env.FUNCTIONS_INSTALLATION_SCOPE === 'non-production'
    && (runtime === 'python:3.12' || (sourceBuildEnabled(env) && !!languageForRuntime(runtime)));
}

async function functionRuntimeStatus(ctx, row) {
  const language = languageForRuntime(row.runtime);
  if (sourceBuildEnabled(ctx.env ?? process.env) && language && language.matrixProfile !== 'python') {
    const { rows } = await ctx.pool.query('SELECT 1 FROM function_builds WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 LIMIT 1',
      [row.tenant_id, row.workspace_id, row.resource_id]);
    if (rows.length) return null;
  }
  return (row.runtime === 'python:3.12' && nativeFunctionRuntime(ctx, row.runtime)) ? null : runtimeFor(ctx).status();
}

function functionDependencyGate(ctx, operation, scope, requiresKnative = true) {
  const runtime = runtimeFor(ctx);
  const correlationId = ctx.callerContext?.correlationId ?? randomUUID();
  if (!runtime.functionsEnabled) {
    return { statusCode: 501, body: functionsDisabledResponse(correlationId), auditScope: scope };
  }
  if (!requiresKnative) return null;
  const status = runtime.status();
  if (!runtime.canServeWorkloads(status)) {
    (ctx.recordKnativeDependencyEvent ?? recordKnativeDependencyEvent)({
      capability: 'function', operation, mode: status.mode, state: status.state,
      reason: status.reason, result: 'unavailable',
    });
    return {
      statusCode: 503,
      body: knativeUnavailableResponse(status, correlationId),
      auditScope: scope,
      knativeEvidence: {
        capability: 'function', operation, mode: status.mode, state: status.state,
        reason: status.reason, result: 'unavailable',
      },
    };
  }
  return null;
}

// A background call keeps its own states: accepted, running, completed, failed, not_started, result_unknown.
const OPEN_CALL_STATES = new Set(['accepted', 'running']);

function activationOut(r) {
  return {
    activationId: r.activation_id, resourceId: r.resource_id,
    status: r.payload?.background ? r.status
      : r.status === 'success' ? 'succeeded' : r.call_metadata?.outcome === 'refused' ? 'refused' : 'failed',
    startedAt: r.started_at, ...(r.payload?.background && !r.finished_at ? {} : { finishedAt: r.finished_at }),
    durationMs: r.duration_ms ?? 0,
    triggerKind: 'manual', statusCode: r.status_code ?? undefined,
    ...r.call_metadata,
    ...(r.payload?.flow ? { caller: { kind: 'flow_run', id: null, ...(r.payload.flow.flowId ? { flowId: r.payload.flow.flowId } : {}),
      ...(r.payload.flow.rootFlowId ? { rootFlowId: r.payload.flow.rootFlowId } : {}),
      ...(r.payload.flow.rootRunId ? { rootRunId: r.payload.flow.rootRunId } : {}), runId: r.payload.flow.runId, operationId: r.payload.flow.operationId, attemptId: r.payload.flow.attemptId } } : {})
  };
}

function jsonObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function activationPolicyOut() {
  return {
    logsAccess: 'workspace_developers',
    resultAccess: 'workspace_developers',
    rerunPolicy: 'manual_only',
    retentionHours: 168
  };
}

function sourceOut(r) {
  return { kind: 'inline_code', language: 'javascript', inlineCode: r.source_code, entryFile: 'index.js' };
}

function actionExecutionOut(r) {
  return {
    entrypoint: r.entrypoint,
    runtime: r.runtime,
    parameters: jsonObject(r.parameters),
    secrets: normalizedSecretRefs(r),
    allowedHosts: r.allowed_hosts ?? [],
    ...(r.plain_settings ? { environment: r.plain_settings } : {}),
    limits: { timeoutMs: r.timeout_ms, memoryMb: r.memory_mb }
  };
}

function versionExecutionOut(r) {
  return {
    entrypoint: r.entrypoint,
    runtime: r.runtime,
    parameters: jsonObject(r.parameters),
    secrets: normalizedSecretRefs(r),
    allowedHosts: r.allowed_hosts ?? [],
    environment: {},
    limits: { timeoutSeconds: Math.max(1, Math.ceil((Number(r.timeout_ms) || 60000) / 1000)), memoryMb: r.memory_mb },
    webAction: { enabled: false, requireAuthentication: true, rawHttpResponse: false }
  };
}

function timestampsOut(r) {
  return { createdAt: r.created_at, updatedAt: r.updated_at ?? r.created_at, ...(r.activated_at ? { activatedAt: r.activated_at } : {}) };
}

function legacyVersionOut(action) {
  return {
    versionId: store.syntheticFnVersionId(action),
    resourceId: action.resource_id,
    tenantId: action.tenant_id,
    workspaceId: action.workspace_id,
    versionNumber: Number(action.version ?? 1) || 1,
    status: 'active',
    originType: 'publish',
    rollbackEligible: false,
    source: sourceOut(action),
    execution: versionExecutionOut(action),
    activationPolicy: activationPolicyOut(),
    timestamps: timestampsOut(action)
  };
}

function versionOut(r, activeVersionNumber, servingRestorable) {
  const versionNumber = Number(r.version_number ?? 1) || 1;
  const active = r.status === 'active';
  return {
    versionId: r.version_id,
    resourceId: r.resource_id,
    tenantId: r.tenant_id,
    workspaceId: r.workspace_id,
    versionNumber,
    status: active ? 'active' : 'historical',
    originType: r.origin_type === 'rollback_restore' ? 'rollback_restore' : 'publish',
    ...(r.origin_version_id ? { originVersionId: r.origin_version_id } : {}),
    rollbackEligible: active ? servingRestorable : versionNumber < activeVersionNumber,
    source: sourceOut(r),
    execution: versionExecutionOut(r),
    activationPolicy: activationPolicyOut(),
    timestamps: timestampsOut(r)
  };
}

function activeVersionNumber(versions, action) {
  const active = versions.find((row) => row.status === 'active') ?? versions[0];
  return Number(active?.version_number ?? action?.version ?? 1) || 1;
}

// Only the native engine leaves an older version active behind a newer definition.
async function restorableVersion(ctx, r, versionId) {
  if ((ctx.env ?? process.env).FUNCTIONS_NATIVE_ALPHA !== 'true' || typeof ctx.pool?.query !== 'function') return false;
  return servingVersionRestorable(ctx.pool, { tenantId: r.tenant_id, workspaceId: r.workspace_id, functionId: r.resource_id }, versionId);
}

async function knativeVersionServing(ctx, r) {
  if (!r.ksvc_name) return false;
  const selection = await readSelection(ctx.pool, {
    tenantId: r.tenant_id, workspaceId: r.workspace_id, resourceId: r.resource_id,
  }, ctx.env ?? process.env);
  return selection.backend === 'knative';
}

// Does a native version answer for this locked Function? A Knative deployment does not replace it.
async function nativeAnswers(ctx, client, scope, action) {
  if (!action || (ctx.env ?? process.env).FUNCTIONS_NATIVE_ALPHA !== 'true') return false;
  return (await servingState(client, scope, action)).routedNative;
}

async function actionWithBuild(ctx, r, latest, versionState, runtimeStatus) {
  const action = actionOut(r, latest, versionState, runtimeStatus);
  if (!action.rollbackAvailable && versionState?.hasHistory) {
    action.rollbackAvailable = await restorableVersion(ctx, r, versionState.activeVersionId);
  }
  const env = ctx.env ?? process.env;
  // Injected stores without a database have no build records.
  if (runtimeStatus !== null || !preparationEnabled(env) || typeof ctx.pool?.query !== 'function') return action;
  const scope = { tenantId: r.tenant_id, workspaceId: r.workspace_id, functionId: r.resource_id };
  const builds = await listBuilds(ctx.pool, scope, 1);
  // With source builds off, only the preparation of a prebuilt component is shown.
  if (!sourceBuildEnabled(env) && !builds[0]?.prebuilt) return action;
  const serving = await servingRevisionId(ctx.pool, scope);
  const knativeServing = await knativeVersionServing(ctx, r);
  const state = action.status === 'deletion_pending' ? action.status
    : serving || knativeServing ? 'active' : builds[0]?.status === 'failed' ? 'build_failed' : 'building';
  const latestBuild = builds[0] ? buildOut(builds[0], serving, knativeServing) : null;
  return { ...action, status: state, provisioning: { ...action.provisioning, state }, servingRevisionId: serving,
    latestBuild,
    activeVersionId: serving || knativeServing ? action.activeVersionId : null,
    ...versionNumbers(latestBuild, versionState, serving || knativeServing) };
}

// "Version 4 is being prepared, version 3 answers": a first deployment has no answering version yet.
// A new component for the version that already answers keeps that number in both.
function versionNumbers(latestBuild, versionState, answers) {
  const preparing = latestBuild?.status === 'preparing' ? latestBuild.versionNumber : null;
  const active = answers ? versionState?.activeVersionNumber ?? null : null;
  const first = active === preparing && !latestBuild?.previousVersionServing;
  return { preparingVersionNumber: preparing, activeVersionNumber: first ? null : active };
}

function actionOut(r, latest, versionState = null, runtimeStatus = null) {
  const effectiveVersionState = versionState ?? {
    activeVersionId: store.syntheticFnVersionId(r),
    versionCount: 1,
    rollbackAvailable: false
  };
  const deletionPending = r.lifecycle_status === 'deletion_pending';
  const runtimeReady = runtimeStatus?.state === 'ready';
  const publicState = deletionPending ? 'deletion_pending'
    : (runtimeStatus && !runtimeReady ? 'unavailable' : 'active');
  return {
    resourceId: r.resource_id, tenantId: r.tenant_id, workspaceId: r.workspace_id,
    actionName: r.action_name, namespaceName: r.workspace_id, status: publicState,
    activeVersionId: effectiveVersionState.activeVersionId,
    rollbackAvailable: Boolean(effectiveVersionState.rollbackAvailable),
    versionCount: Number(effectiveVersionState.versionCount ?? 1),
    execution: actionExecutionOut(r),
    ...(runtimeStatus === null ? { nativeEngine: true } : {}),
    source: sourceOut(r),
    activationPolicy: activationPolicyOut(),
    secretReferences: normalizedSecretRefs(r).map(({ name, env }) => ({
      secretName: name, mountAlias: env, required: true,
    })),
    unresolvedSecretRefs: 0,
    provisioning: { state: publicState },
    ...(runtimeStatus ? {
      // Deliberately omit owner/version/cluster identity from tenant-scoped metadata. Developers
      // need an honest dependency state, while operator-only detail remains on the platform route.
      runtimeDependency: {
        mode: runtimeStatus.mode,
        state: runtimeStatus.state,
        reason: runtimeStatus.reason,
        ready: runtimeReady,
      },
    } : {}),
    timestamps: { createdAt: r.created_at, updatedAt: r.updated_at },
    latestActivation: latest ? activationOut(latest) : undefined
  };
}

// POST /v1/functions/actions  (create/deploy) | PATCH /v1/functions/actions/{actionId} (update)
// PATCH matches the published `updateFunctions` contract (public-route-catalog.json,
// control-plane.openapi.json); the console's "Actualizar función" submits PATCH (#785).
async function fnDeploy(ctx) {
  const st = ctx.store ?? store;
  const b = ctx.body ?? {};
  const actionId = ctx.params.actionId ?? ctx.params.resourceId ?? null;
  const actionName = b.actionName ?? b.name;
  if (!actionName) return err(400, 'VALIDATION_ERROR', 'workspaceId and actionName are required');
  // Preserve the create/update no-oracle behavior for an explicitly supplied foreign or unknown
  // workspace before looking up the Function path id. The persisted Function still remains the
  // authoritative update scope below.
  const requestedWorkspace = actionId && b.workspaceId != null
    ? await ownedWorkspace(ctx, b.workspaceId)
    : null;
  // Native configuration writes resolve the scoped target first, so foreign and sibling targets return 404.
  const nativeConfigurationWrite = nativeFunctionRuntime(ctx, b.execution?.runtime)
    && (b.execution?.environment !== undefined || b.execution?.limits !== undefined);
  if (actionId && b.workspaceId != null && !requestedWorkspace && !nativeConfigurationWrite) {
    return err(403, 'FORBIDDEN', 'not authorized for this workspace');
  }
  // On update, the persisted Function determines the authorization workspace. A body.workspaceId
  // cannot move an existing Function or substitute a same-tenant workspace the caller does own.
  let existing = actionId
    ? await st.getFnAction(ctx.pool, actionId, callerTenantId(ctx.identity))
    : null;
  if (actionId && !existing) return err(404, 'ACTION_NOT_FOUND', `action ${actionId} not found`);
  if (existing && !functionVisible(ctx, existing)) return err(404, 'ACTION_NOT_FOUND', `action ${actionId} not found`);
  const workspaceId = existing?.workspace_id ?? b.workspaceId ?? ctx.params.workspaceId;
  if (!workspaceId) return err(400, 'VALIDATION_ERROR', 'workspaceId and actionName are required');
  if (existing && b.workspaceId != null && String(b.workspaceId) !== String(existing.workspace_id)) {
    return err(403, 'FORBIDDEN', 'not authorized for this workspace');
  }
  // Tenant isolation (#869, the write twin of #784): resolve + own-check the workspace BEFORE any
  // write or Knative deploy side effect. Missing, foreign and unbound workspaces
  // retain the documented uniform 403 envelope. The mutation-role gate remains mandatory.
  const ws = requestedWorkspace?.id === workspaceId
    ? requestedWorkspace
    : await ownedWorkspace(ctx, workspaceId);
  if (!ws) return err(403, 'FORBIDDEN', 'not authorized for this workspace');
  if (!canMutateFunctionWorkspace(ctx.identity, ws)) {
    return err(403, 'FORBIDDEN', 'requires a write-capable role bound to this workspace');
  }
  if (!ctx.functionSecretLockHeld) return lockedSecretOperation(ctx, ws, fnDeploy);
  if (!actionId && typeof st.getFnActionByName === 'function') {
    existing = await st.getFnActionByName(ctx.pool, ws.id, actionName, ws.tenant_id);
  }
  if (existing?.lifecycle_status === 'deletion_pending') return err(409, 'FUNCTION_CLEANUP_PENDING', 'Function cleanup must complete before deployment');
  if (existing?.action_name && existing.action_name !== actionName) return err(400, 'VALIDATION_ERROR', 'Function actionName cannot change during redeployment');
  let allowedHosts;
  try { allowedHosts = normalizeFunctionHosts(b.execution?.allowedHosts, ctx.env ?? process.env); }
  catch (error) { return err(400, error.code, error.message); }
  if (b.prebuiltComponent && allowedHosts.length) return err(400, 'HTTP_NOT_SUPPORTED', 'Internet access requires a Function built from source.');
  if (b.prebuiltComponent && (ctx.env ?? process.env).FUNCTIONS_NATIVE_ALPHA === 'true') {
    if (!existing) return err(400, 'EXISTING_FUNCTION_REQUIRED', 'Prebuilt deploy requires an existing Python function');
    // The workspace secret lock supplies a dedicated client; source cannot change during validation.
    try {
      const scope = { tenantId: ws.tenant_id, workspaceId: ws.id, functionId: existing.resource_id };
      const env = ctx.env ?? process.env;
      // Prebuilt uploads replace the artifact of an existing version, never its Internet permissions.
      const versionHosts = normalizeFunctionHosts(existing.allowed_hosts ?? [], env);
      const component = structuredClone(b.prebuiltComponent);
      if (Array.isArray(component.manifest?.grants)) component.manifest.grants = [
        ...component.manifest.grants.filter(grant => grant?.family !== 'http' || grant.secretRef),
        ...httpGrants(versionHosts),
      ];
      // An update of an answering Function takes over only when the worker has prepared it.
      const snapshot = await changeFunction(ctx.pool, scope, async (client, action) => {
        await supersedeBuilds(client, scope);
        const deployed = await deployPythonComponent(client, {
          tenant_id: ws.tenant_id, workspace_id: ws.id, function_id: existing.resource_id,
        }, component, { env, clock: ctx.pythonAlphaClock, objects: ctx.pythonComponentObjects, readSigningKey: ctx.pythonSigningKeyReader, bind: false });
        await publishPrebuilt(client, env, scope, action, {
          revisionId: deployed.revision.revision_id, requestedBy: ctx.identity?.sub ?? null,
          // Both digests were checked against the source and the component bytes by the deploy.
          sourceDigest: b.prebuiltComponent.sourceDigest, artifactDigest: b.prebuiltComponent.artifactDigest,
        });
        return deployed;
      });
      void activePreparer()?.tick();
      return auditedFunctionOk(200, snapshot, existing, hostChanges(versionHosts, versionHosts));
    } catch (error) {
      if (!error.code || !/^[A-Z_]+$/.test(error.code)) throw error;
      return err(error.code === 'COMPONENT_TOO_LARGE' ? 413 : error.statusCode ?? 400, error.code, error.message);
    }
  }
  const code = b.source?.inlineCode ?? b.source?.code;
  if (!code) return err(400, 'VALIDATION_ERROR', 'source.inlineCode is required');
  const declared = b.execution?.secrets ?? b.secrets ?? b.secretReferences ?? [];
  if (Array.isArray(declared) && declared.some((ref) => ref?.workspaceId && ref.workspaceId !== ws.id)) {
    return err(403, 'FORBIDDEN', 'not authorized for this workspace');
  }
  const runtime = b.execution?.runtime ?? 'nodejs:22';
  const registerNative = nativeFunctionRuntime(ctx, runtime);
  let secretRefs;
  try {
    secretRefs = registerNative ? normalizeNativeSecretRefs(declared, isReservedFunctionEnvName)
      : normalizeFunctionSecretRefs(declared);
  } catch { return err(400, 'VALIDATION_ERROR', 'Invalid workspace secret references'); }
  // Only the Knative engine projects secrets into environment variables.
  if (!registerNative && secretRefs.some((ref) => isReservedFunctionEnvName(ref.env))) {
    return err(400, 'VALIDATION_ERROR', 'Workspace secret env name is reserved for Function runtime configuration; use a different env mapping');
  }
  // Ownership and validation precede dependency status, but the gate precedes secret resolution,
  // registry writes, and every Kubernetes call. An adjacent tenant therefore gets no status oracle.
  const dependencyError = functionDependencyGate(ctx, ctx.params.actionId ? 'update' : 'deploy', {
    tenantId: ws.tenant_id, workspaceId: ws.id,
  }, !registerNative);
  if (dependencyError) return dependencyError;
  if (!existing) {
    const decision = await checkDimensionQuota(ctx.pool, ws.tenant_id, 'max_functions',
      () => st.countTenantFunctions(ctx.pool, ws.tenant_id), ctx.quotaOptions);
    const denial = await quotaDenial(ctx, ws, decision, 'function.create');
    if (denial) return denial;
  }
  // Source builds: workspace, write role and quota are already decided above. The installation
  // policy is checked before saving anything or creating a build.
  if (!registerNative && b.execution?.environment && Object.keys(b.execution.environment).length > 0) {
    return err(400, 'SETTINGS_REQUIRE_NATIVE_ENGINE', 'Plain settings are supported only for native Functions.');
  }
  const buildSource = registerNative && sourceBuildEnabled(ctx.env ?? process.env);
  const language = languageForRuntime(runtime);
  if (allowedHosts.length && (!buildSource || !Array.isArray(language?.allowance.httpHelperImports))) {
    return err(400, 'HTTP_NOT_SUPPORTED', 'Internet access requires a Function built from source.');
  }
  const fixedEntryPoint = buildSource && language.fixedEntryPoint ? language.entryPoint : null;
  if (fixedEntryPoint && (b.execution?.entrypoint ?? fixedEntryPoint) !== fixedEntryPoint) {
    return err(400, 'VALIDATION_ERROR', `The entry point of this language is ${fixedEntryPoint}.`);
  }
  if (registerNative && b.execution?.environment !== undefined && !buildSource
    && !isDeepStrictEqual(b.execution.environment, existing?.plain_settings ?? {})) {
    return err(400, 'SOURCE_BUILD_DISABLED', 'Plain settings require source builds on this installation.');
  }
  if (buildSource && !isSourceBuildTester(ctx.identity, ctx.env ?? process.env)) {
    return err(403, 'SOURCE_BUILD_NOT_ALLOWED', 'Building a Function from source is limited to the testers named for this installation. Ask the administrator to add your user name.');
  }
  const resourceId = existing?.resource_id ?? `fn_${randomUUID().slice(0, 12)}`;
  const limits = b.execution?.limits ?? {};
  let nativeSettings;
  if (registerNative) {
    try { nativeSettings = nativeFunctionSettings(b.execution, existing ?? {}, ctx.env ?? process.env); }
    catch (error) { return err(400, error.code, error.message); }
  }
  const memoryMb = nativeSettings?.memoryMb ?? (Number(limits.memoryMb) || 256);
  const timeoutMs = nativeSettings?.timeoutMs ?? (Number(limits.timeoutMs) || 60000);
  // Per-(tenant, workspace) ksvc name so two tenants' same-named workspaces never
  // collide on a shared Knative Service (P0 ISO-FUNCTIONS).
  // Native registration creates no Service; retain an older Service identity for cleanup.
  const name = registerNative ? (existing?.ksvc_name ?? null)
    : existing?.ksvc_name ?? ksvcNameForWorkspace(ws, actionName);
  if (registerNative && secretRefs.length) {
    const refusal = await checkNativeSecrets(ctx, ws, buildSource ? language : null, secretRefs);
    if (refusal) return refusal;
  }
  // Resolve declared references from OpenBao for the owned Secret projection.
  // Values are read from THIS workspace's own KV path,
  // so a function only ever sees its own tenant/workspace secrets.
  // A native version holds names only: its values are read when it runs.
  const { secretEnv, error: resolutionError } = registerNative ? { secretEnv: [] }
    : await resolveDeclaredFunctionSecrets(ctx, ws.tenant_id, ws.id, secretRefs);
  if (resolutionError) return resolutionError;
  const saveAction = (db = ctx.pool, options = {}) => st.upsertFnAction(db, {
    ...options,
    resourceId, workspaceId: ws.id, tenantId: ws.tenant_id, actionName,
    runtime, entrypoint: fixedEntryPoint ?? b.execution?.entrypoint ?? 'main',
    sourceCode: code, parameters: b.execution?.parameters ?? null, memoryMb, timeoutMs,
    ksvcName: name, createdBy: ctx.identity?.sub, secretRefs, allowedHosts,
    ...(nativeSettings ? { plainSettings: nativeSettings.environment } : {})
  });
  // Deploy/update the function's Knative Service (new revision on code change).
  try {
    if (!registerNative) await (ctx.deployKnativeService ?? deployKnativeService)(name, code, {
      tenantId: ws.tenant_id,
      workspaceId: ws.id,
      functionResourceId: resourceId,
      memoryMb,
      timeoutMs,
      secretEnv, secretRefs,
      request: ctx.functionKubernetesRequest,
    });
  } catch (e) {
    if (e.code === 'FN_SECRET_CLEANUP_PENDING') {
      // An unsuccessful update must not publish rejected code or turn a working
      // Function into a deletion obligation. Its existing identity remains retryable.
      if (existing) {
        return err(502, 'FN_DEPLOY_FAILED', 'Function deployment failed; retry deployment to reconcile the owned secret projection.');
      }
      const rec = await saveAction();
      const repository = ctx.runtimeCleanupRepository ?? createRuntimeCleanupRepository(ctx.pool);
      const obligation = await repository.deferFunctionDeletion({ tenantId: ws.tenant_id, workspaceId: ws.id,
        resourceId: rec.resource_id, runtimeResourceName: name, correlationId: ctx.callerContext?.correlationId ?? randomUUID() });
      return { ...err(502, 'FN_DEPLOY_FAILED', 'Function deployment failed; owned runtime cleanup is pending.'),
        body: { code: 'FN_DEPLOY_FAILED', message: 'Function deployment failed; retry cleanup through Function DELETE.',
          status: 'cleanup_pending', resourceId: rec.resource_id, obligations: [obligation] } };
    }
    return err(e.statusCode && e.statusCode < 500 ? e.statusCode : 502, 'FN_DEPLOY_FAILED', 'Function runtime deployment could not be completed.');
  }
  // Source, version and build are saved together; what answers today is read under the Function lock.
  const scope = { tenantId: ws.tenant_id, workspaceId: ws.id, functionId: resourceId };
  const { rec, buildId, superseded } = await changeFunction(ctx.pool, scope, async (client, action) => {
    if (!buildSource) {
      const keepActiveVersion = await nativeAnswers(ctx, client, scope, action);
      // A Function that does not exist yet has no builds to replace.
      const replaced = action ? await supersedeBuilds(client, scope) : [];
      return { rec: await saveAction(client, { keepActiveVersion }), superseded: replaced };
    }
    const keepActiveVersion = action ? (await servingState(client, scope, action)).answers : false;
    const rec = await saveAction(client, { keepActiveVersion });
    const version = (await client.query('SELECT version_id, version_number FROM fn_action_versions WHERE resource_id=$1 AND version_number=$2',
      [rec.resource_id, rec.version]))?.rows[0];
    const { build, superseded } = await queueBuild(client, { ...scope, functionId: rec.resource_id }, {
      language: language.builderLanguage, environment: nativeSettings?.environment ?? {}, timeoutMs, memoryMb,
      sourceDigest: sourceDigestOf(code), entrypoint: rec.entrypoint ?? b.execution?.entrypoint ?? 'main', requestedBy: ctx.identity?.sub ?? null,
      versionId: version?.version_id ?? null, versionNumber: version?.version_number ?? null,
      secretNames: [...new Set(secretRefs.map(ref => ref.name))], allowedHosts,
    });
    return { rec, buildId: build.build_id, superseded };
  });
  // Fire and forget: the secret lock is held here, and the runner's own tick retries on any failure.
  if (buildSource || superseded.length) {
    const runner = ctx.functionBuildRunner ?? activeBuildRunner();
    void Promise.resolve(runner?.cancel(superseded)).then(() => runner?.kick()).catch(() => {});
  }
  return auditedFunctionOk(202, {
    requestId: randomUUID(), correlationId: ctx.callerContext?.correlationId ?? randomUUID(),
    family: 'functions', resourceType: 'function_action',
    resourceId: rec.resource_id, status: 'accepted', acceptedAt: new Date().toISOString(),
    ...(buildId ? { buildId } : {}),
    ...(buildSource && !secretRefs.length && readsSecrets(language) && usesSecretHelper(language.builderLanguage, code)
      ? { warnings: [{ code: 'NO_SECRET_NAMED', message: `The source calls ${secretHelperCall(language.builderLanguage)}, but the Function names no workspace secret, so that call will fail.` }] } : {})
  }, rec, hostChanges(existing?.allowed_hosts, allowedHosts));
}

function sourceBuildPermissions(ctx, workspace) {
  const env = ctx.env ?? process.env;
  return sourceBuildEnabled(env) ? {
    canBuildFromSource: canMutateFunctionWorkspace(ctx.identity, workspace) && isSourceBuildTester(ctx.identity, env),
    sourceLanguages: FUNCTION_LANGUAGES.map(({ runtimeIds, builderLanguage, entryPoint, fixedEntryPoint, plainSettings, starterExample }) => ({ runtimeIds, language: builderLanguage, entryPoint, fixedEntryPoint, plainSettings, starterExample })),
  } : {};
}

// GET /v1/functions/workspaces/{workspaceId}/inventory
async function fnInventory(ctx) {
  const st = ctx.store ?? store;
  // Resolve verified workspace authority before registry or runtime reads. Missing,
  // foreign and unbound workspaces retain one uniform 403 envelope; the registry's tenant
  // predicate remains defense in depth.
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(403, 'FORBIDDEN', 'not authorized for this workspace');
  const rows = await st.listFnActions(ctx.pool, ws.id, callerTenantId(ctx.identity));
  const actions = [];
  for (const r of rows) {
    actions.push(await actionWithBuild(ctx,
      r,
      await st.latestFnActivation(ctx.pool, r.resource_id, r),
      await st.getFnActionVersionSummary(ctx.pool, r),
      await functionRuntimeStatus(ctx, r)
    ));
  }
  return ok(200, { workspaceId: ws.id, actions, ...sourceBuildPermissions(ctx, ws), counts: { actions: actions.length, packages: 0, rules: 0, triggers: 0, httpExposures: 0 } });
}
// GET /v1/functions/workspaces/{workspaceId}/actions
async function fnListActions(ctx) {
  const st = ctx.store ?? store;
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(403, 'FORBIDDEN', 'not authorized for this workspace');
  const rows = await st.listFnActions(ctx.pool, ws.id, callerTenantId(ctx.identity));
  const items = [];
  for (const r of rows) items.push(await actionWithBuild(ctx, r, null, await st.getFnActionVersionSummary(ctx.pool, r), await functionRuntimeStatus(ctx, r)));
  return ok(200, { items, ...sourceBuildPermissions(ctx, ws), page: { total: rows.length } });
}
// GET /v1/functions/actions/{actionId}
async function fnActionDetail(ctx) {
  const st = ctx.store ?? store;
  const r = await st.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, r, 'read')) return err(404, 'ACTION_NOT_FOUND', `action ${ctx.params.actionId} not found`);
  return ok(200, await actionWithBuild(ctx,
    r,
    await st.latestFnActivation(ctx.pool, r.resource_id, r),
    await st.getFnActionVersionSummary(ctx.pool, r),
    await functionRuntimeStatus(ctx, r)
  ));
}
// DELETE /v1/functions/actions/{actionId}
async function fnDelete(ctx) {
  const st = ctx.store ?? store;
  const actionId = ctx.params.actionId ?? ctx.params.resourceId;
  const r = await st.getFnAction(ctx.pool, actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, r, 'read')) return err(404, 'ACTION_NOT_FOUND', `action ${actionId} not found`);
  if (!canMutateFunctionWorkspace(ctx.identity, { id: r.workspace_id, tenant_id: r.tenant_id })) {
    return err(403, 'FORBIDDEN', 'requires a write-capable role bound to this workspace');
  }

  if (!ctx.functionSecretLockHeld) return lockedSecretOperation(ctx, { id: r.workspace_id, tenant_id: r.tenant_id }, fnDelete);

  const runtime = runtimeFor(ctx);
  const correlationId = ctx.callerContext?.correlationId ?? randomUUID();
  if (!runtime.functionsEnabled) {
    return { statusCode: 501, body: functionsDisabledResponse(correlationId) };
  }
  const runtimeStatus = runtime.status();
  const deferCleanup = async () => {
    // One SQL statement marks the logical Function and inserts/reuses its durable cleanup
    // obligation. No Kubernetes request is attempted while the source-of-truth gate is closed.
    const repository = ctx.runtimeCleanupRepository ?? createRuntimeCleanupRepository(ctx.pool);
    const obligation = await repository.deferFunctionDeletion({
      tenantId: r.tenant_id,
      workspaceId: r.workspace_id,
      resourceId: r.resource_id,
      runtimeResourceName: r.ksvc_name ?? null,
      correlationId,
    });
    (ctx.recordKnativeDependencyEvent ?? recordKnativeDependencyEvent)({
      capability: 'function', operation: 'delete', mode: runtimeStatus.mode,
      state: runtimeStatus.state, reason: runtimeStatus.reason, result: 'deferred',
    });
    return {
      ...ok(202, {
        requestId: randomUUID(),
        correlationId: obligation.correlationId,
        resourceId: r.resource_id,
        status: 'deletion_pending',
        acceptedAt: obligation.createdAt ?? new Date().toISOString(),
      }),
      auditScope: { tenantId: r.tenant_id, workspaceId: r.workspace_id, resourceId: r.resource_id },
      knativeEvidence: {
        capability: 'function', operation: 'delete', mode: runtimeStatus.mode,
        state: runtimeStatus.state, reason: runtimeStatus.reason, result: 'deferred',
      },
    };
  };
  if (r.ksvc_name && !runtime.canServeWorkloads(runtimeStatus)) return deferCleanup();

  if (r.ksvc_name) {
    try {
      await (ctx.deleteKnativeService ?? deleteKnativeService)(r.ksvc_name, {
        tenantId: r.tenant_id,
        functionResourceId: r.resource_id,
        verifyAbsence: true,
        ...(ctx.functionKubernetesRequest ? { request: ctx.functionKubernetesRequest } : {}),
      });
    } catch (e) {
      if (e.code === 'FN_RUNTIME_OWNERSHIP_MISMATCH' && e.reason !== 'deletion_not_observed') {
        return err(409, 'FN_DELETE_FAILED', 'Function runtime cleanup could not be verified.');
      }
      return deferCleanup();
    }
  }

  const deleted = await st.deleteFnAction(ctx.pool, r);
  if (!deleted) return err(404, 'ACTION_NOT_FOUND', `action ${actionId} not found`);

  return auditedFunctionOk(202, {
    requestId: randomUUID(),
    correlationId,
    resourceId: deleted.resource_id,
    status: 'accepted',
    acceptedAt: new Date().toISOString()
  }, deleted);
}
function nativeCallCaller(identity) {
  const kind = identity?.isServiceAccount || identity?.actorType === 'service_account'
      || identity?.roles?.some(role => ['service_account', 'workspace_service_account'].includes(role)) ? 'service_account' : 'user';
  return { kind, id: identity?.sub ?? null };
}

async function recordNativeRefusal(ctx, st, row, refusal, caller = nativeCallCaller(ctx.identity), payload,
  activationId = `act_${randomUUID().slice(0, 12)}`) {
  if (!nativeFunctionRuntime(ctx, row.runtime)) return refusal;
  const at = new Date().toISOString();
  try {
    await st.insertFnActivation(ctx.pool, {
      activationId, resourceId: row.resource_id, workspaceId: row.workspace_id,
      status: 'refused', statusCode: refusal.statusCode, result: refusal.body, logs: [], durationMs: 0,
      startedAt: at, finishedAt: at, backend: 'native', ...(payload ? { payload } : {}), callMetadata: { outcome: 'refused', revisionId: null,
        caller, error: { kind: 'refused', type: refusal.body.code, message: refusal.body.message } },
    }, row);
  } catch (error) {
    console.warn('Unable to record native refusal', { code: error.code ?? 'ACTIVATION_INSERT_FAILED', message: error.message });
  }
  return refusal;
}

async function admissionRefusal(ctx, st, r, callCaller, payload, callStarted, refusal) {
  if (nativeFunctionRuntime(ctx, r.runtime)) recordFunctionCall({ outcome: 'refused' }, (Date.now() - callStarted) / 1000);
  return { refusal: await recordNativeRefusal(ctx, st, r, refusal, callCaller, payload) };
}

// The checks before a call of an authorized Function: the pinned version and what must be there to run it.
async function admitFunctionCall(ctx, st, r, callCaller, payload, callStarted = Date.now()) {
  const pinned = await pinSynchronousInvoke(ctx, r);
  if (pinned.refusal) return admissionRefusal(ctx, st, r, callCaller, payload, callStarted, pinned.refusal);
  const awaitingNativeRevision = pinned.backend !== 'native' && !r.ksvc_name && nativeFunctionRuntime(ctx, r.runtime);
  const dependencyError = functionDependencyGate(ctx, 'invoke', {
    tenantId: r.tenant_id, workspaceId: r.workspace_id, resourceId: r.resource_id,
  }, pinned.backend !== 'native' && !awaitingNativeRevision);
  if (dependencyError) return { refusal: dependencyError };
  // Registration precedes the prebuilt revision and backend selection.
  if (awaitingNativeRevision) {
    const scope = { tenantId: r.tenant_id, workspaceId: r.workspace_id, functionId: r.resource_id };
    const served = await functionsPoolFor(ctx.env ?? process.env, scope);
    const refusalKind = !served ? 'pool' : await servingRevisionId(ctx.pool, scope) ? 'revision' : 'unbuilt';
    return admissionRefusal(ctx, st, r, callCaller, payload, callStarted, invokeRefusal(ctx, r, refusalKind));
  }
  return { pinned };
}

// Runs a Function whose caller has ALREADY been authorized for it: pin, native or Knative
// dispatch, time limit and activation record. Shared by the public invoke route and the flow-run
// route; `caller` is decided by the control plane and `payload` is stored on the activation.
// Knative always receives `caller`, in signed claims; a native Function only with `nativeCaller`.
export async function runAuthorizedFunction(ctx, r, { params, caller, payload, nativeCaller = false }) {
  const st = ctx.store ?? store;
  const callCaller = payload?.flow ? { kind: 'flow_run', id: payload.flow.runId, ...payload.flow }
    : { ...nativeCallCaller({ ...ctx.identity, ...caller }), id: caller?.principal ?? ctx.identity?.sub ?? null };
  const callStarted = Date.now();

  const { pinned, refusal } = await admitFunctionCall(ctx, st, r, callCaller, payload, callStarted);
  if (refusal) return { refusal };
  const startedAt = new Date().toISOString();
  let activationId;
  let run;
  if (pinned.backend === 'native') {
    activationId = `act_${randomUUID().slice(0, 12)}`;
    const native = await dispatchPinnedNative(ctx, r, pinned, activationId);
    if (native.refusal) return admissionRefusal(ctx, st, r, callCaller, payload, callStarted, native.refusal);
    run = await native.invoke(params, nativeCaller ? caller : undefined);
    if (run.revisionStarting) return { refusal: await recordNativeRefusal(ctx, st, r, {
      ...invokeRefusal(ctx, r, 'starting'), headers: { 'Retry-After': '2' },
    }, callCaller, payload, activationId) };
  } else if (!r.ksvc_name) {
    run = { status: 'failure', result: { error: 'function has no Knative service (redeploy it)' }, logs: [], durationMs: 0, statusCode: 502 };
  } else {
    // Cold start: the cluster-local DNS only resolves once the ksvc is Ready.
    const ready = await (ctx.waitKsvcReady ?? waitKsvcReady)(r.ksvc_name, 90000);
    run = ready
      ? await (ctx.invokeKnative ?? invokeKnative)(ksvcHost(r.ksvc_name), params, {
        timeoutMs: (r.timeout_ms || 60000) + 30000, caller,
        audience: r.ksvc_name, tenantId: r.tenant_id, workspaceId: r.workspace_id,
      })
      : { status: 'failure', result: { error: 'function (Knative service) is not ready' }, logs: [], durationMs: 0, statusCode: 503 };
  }
  activationId ??= `act_${randomUUID().slice(0, 12)}`;
  await st.insertFnActivation(ctx.pool, {
    activationId, resourceId: r.resource_id, workspaceId: r.workspace_id,
    status: run.outcome === 'refused' ? 'refused' : run.status, statusCode: run.statusCode, result: run.result, logs: run.logs,
    durationMs: run.durationMs, startedAt, finishedAt: new Date().toISOString(),
    ...(pinned.alphaEnabled ? { backend: pinned.backend } : {}),
    ...(pinned.backend === 'native' ? { callMetadata: { revisionId: pinned.snapshot.revision.revision_id,
      workerStatus: run.workerStatus, outcome: run.outcome ?? 'platform', error: run.error ?? (run.status === 'failure' ? { kind: 'platform', message: run.result?.error } : null),
      caller: callCaller } } : {}),
    ...(payload ? { payload } : {})
  }, r);
  return { activationId, run, startedAt, backend: pinned.backend };
}

// responseMode "accepted": the call is written first and answered with 202; a control plane runs it
// afterwards. Without a written record there is no 202 and no invocationId.
async function acceptInvocation(ctx, st, r, caller) {
  const idempotencyKey = ctx.req?.headers?.['idempotency-key'];
  const invalidKey = invalidIdempotencyKeyResponse('POST', idempotencyKey);
  if (invalidKey) return invalidKey;
  const callCaller = { ...nativeCallCaller({ ...ctx.identity, ...caller }), id: caller.principal };
  let outcome;
  try {
    outcome = await acceptBackgroundCall({ pool: ctx.pool, env: ctx.env ?? process.env, fn: r,
      input: invocationInput(ctx.body), caller: callCaller, idempotencyKey, maxWaiting: ctx.maxWaitingCalls,
      admit: async () => {
        const { pinned, refusal } = await admitFunctionCall(ctx, st, r, callCaller);
        if (refusal) return { refusal };
        if (pinned.backend === 'native') {
          const { pool: _pool, ...version } = pinned;
          return { invocation: { backend: 'native', pinned: version }, revisionId: pinned.snapshot.revision.revision_id };
        }
        if (!r.ksvc_name) return { refusal: err(409, 'FUNCTION_NOT_DEPLOYED', 'function has no Knative service (redeploy it)') };
        const revision = await resolveKnativeRevision(r.ksvc_name, { tenantId: r.tenant_id,
          functionResourceId: r.resource_id, source: r.source_code, request: ctx.functionKubernetesRequest });
        if (!revision) return { refusal: err(503, 'FUNCTION_VERSION_UNRESOLVED',
          'The deployed version of the Function could not be determined, so the call was not accepted. Try again.') };
        // The time limit belongs to the version: a later redeployment does not change it for this call.
        return { invocation: { backend: 'knative', revision, timeoutMs: r.timeout_ms, caller } };
      } });
  } catch (error) {
    console.warn('Unable to record a background call', { code: error.code ?? 'ACCEPTANCE_FAILED' });
    return err(503, 'INVOCATION_NOT_RECORDED', 'The call could not be recorded and was not accepted. Try again.');
  }
  if (outcome.refusal) return outcome.refusal;
  if (outcome.conflict) return err(409, 'IDEMPOTENCY_KEY_CONFLICT', 'This idempotency key was already used with another input.');
  if (outcome.full) {
    return { ...err(429, 'FUNCTION_QUEUE_FULL', 'This workspace has too many waiting calls. Try again later.'),
      headers: { 'Retry-After': '30' } };
  }
  (ctx.backgroundRunner ?? activeBackgroundRunner())?.kick();
  const { activationId, acceptedAt } = outcome.accepted ?? outcome.replayed;
  return { ...auditedFunctionOk(202, { invocationId: activationId, resourceId: r.resource_id, status: 'accepted', acceptedAt }, r),
    ...(outcome.replayed ? { headers: { 'X-Idempotency-Replayed': 'true' } } : {}) };
}

// POST /v1/functions/actions/{actionId}/invocations  — REAL execution
async function fnInvoke(ctx) {
  const st = ctx.store ?? store;
  const r = await st.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, r, 'invoke')) return err(404, 'ACTION_NOT_FOUND', `action ${ctx.params.actionId} not found`);
  // Verified caller context (#639): tenant/principal/roles from the JWT-verified
  // ctx.identity; workspace from the resolved function row (the resource being
  // invoked), falling back to the caller's ambient workspace. Delivered to the
  // function in signed invocation claims — never from the user-controlled body.
  const caller = {
    tenantId: ctx.identity?.tenantId ?? null,
    workspaceId: r.workspace_id ?? ctx.identity?.workspaceId ?? null,
    principal: ctx.identity?.sub ?? null,
    actorType: ctx.identity?.actorType ?? null,
    roles: ctx.identity?.roles ?? [],
  };
  if (ctx.body?.responseMode === 'accepted') return acceptInvocation(ctx, st, r, caller);
  const outcome = await runAuthorizedFunction(ctx, r, { params: invocationInput(ctx.body), caller });
  if (outcome.refusal) return outcome.refusal;
  const { activationId, run, startedAt } = outcome;
  if (outcome.backend === 'native' && run.notDispatched && run.result?.code === 'NATIVE_WORKER_ENGINE_UNAVAILABLE') {
    return { ...invokeRefusal(ctx, r, 'engine'), headers: { 'Retry-After': '1' } };
  }
  if (outcome.backend === 'native' && run.notDispatched && run.result?.code === 'busy') {
    return { ...invokeRefusal(ctx, r, 'busy'), headers: { 'Retry-After': '1' } };
  }
  if (outcome.backend === 'native' && run.outcome === 'refused' && run.result?.code === 'SECRET_UNAVAILABLE') {
    return { ...invokeRefusal(ctx, r, 'secret'), headers: { 'Retry-After': '2' } };
  }
  return auditedFunctionOk(202, {
    invocationId: activationId, resourceId: r.resource_id,
    status: run.status === 'success' ? 'completed' : 'failed', acceptedAt: startedAt
  }, r);
}
// GET /v1/functions/actions/{actionId}/activations
async function fnActivations(ctx) {
  const st = ctx.store ?? store;
  // Verify the action exists and belongs to the caller's tenant before listing its activations.
  const action = await st.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, action, 'read')) return err(404, 'ACTION_NOT_FOUND', `action ${ctx.params.actionId} not found`);
  const rawSize = ctx.query?.['page[size]'] === undefined ? '50' : ctx.query['page[size]'];
  const size = Number(rawSize);
  if (typeof rawSize !== 'string' || !/^[0-9]+$/.test(rawSize) || size < 1 || size > 200) {
    return err(400, 'VALIDATION_ERROR', 'page[size] must be an integer from 1 to 200');
  }
  const rawAfter = ctx.query?.['page[after]'];
  let after;
  if (rawAfter !== undefined) {
    if (typeof rawAfter !== 'string' || rawAfter.length > 256 || !/^[A-Za-z0-9_-]+$/.test(rawAfter)) {
      return err(400, 'VALIDATION_ERROR', 'invalid page[after]');
    }
    try {
      const decoded = Buffer.from(rawAfter, 'base64url');
      const cursor = JSON.parse(decoded.toString('utf8'));
      if (decoded.toString('base64url') !== rawAfter || cursor?.v !== 1
        || cursor.actionId !== ctx.params.actionId
        || typeof cursor.startedAt !== 'string'
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.startedAt)
        || new Date(cursor.startedAt).toISOString() !== `${cursor.startedAt.slice(0, 23)}Z`
        || typeof cursor.activationId !== 'string'
        || !/^(?:act_[0-9a-f]{8}-[0-9a-f]{3}|act_[0-9a-z]{1,64})$/.test(cursor.activationId)) {
        return err(400, 'VALIDATION_ERROR', 'invalid page[after]');
      }
      after = { v: 1, actionId: cursor.actionId, startedAt: cursor.startedAt, activationId: cursor.activationId };
      if (Buffer.from(JSON.stringify(after)).toString('base64url') !== rawAfter) {
        return err(400, 'VALIDATION_ERROR', 'invalid page[after]');
      }
    } catch { return err(400, 'VALIDATION_ERROR', 'invalid page[after]'); }
  }
  const rows = await st.listFnActivations(ctx.pool, ctx.params.actionId, { size, after }, action);
  const total = await st.countFnActivations(ctx.pool, ctx.params.actionId, action);
  const items = rows.slice(0, size);
  const page = { size, total };
  if (rows.length > size) {
    const last = items.at(-1);
    page.nextCursor = Buffer.from(JSON.stringify({
      v: 1, actionId: ctx.params.actionId,
      startedAt: last.cursor_started_at, activationId: last.activation_id,
    })).toString('base64url');
  }
  return ok(200, { items: items.map(activationOut), page });
}
// One activation the caller may read, or null. A call that was open when its Function was deleted is
// still found by its id, under the access rules of the workspace it was made in.
async function readableActivation(ctx) {
  const st = ctx.store ?? store;
  let action = await st.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (action && !functionVisible(ctx, action, 'read')) return null;
  if (!action) {
    if (typeof ctx.pool?.query !== 'function') return null;
    const kept = (await ctx.pool.query(`SELECT tenant_id, workspace_id, function_id AS resource_id FROM function_background_calls
      WHERE activation_id=$1 AND function_id=$2`, [ctx.params.activationId, ctx.params.actionId])).rows?.[0];
    if (!kept || !functionVisible(ctx, kept, 'read')) return null;
    action = kept;
  }
  const r = await st.getFnActivation(ctx.pool, ctx.params.activationId, action);
  return r && r.resource_id === action.resource_id ? r : null;
}
// GET /v1/functions/actions/{actionId}/activations/{activationId}
async function fnActivation(ctx) {
  const r = await readableActivation(ctx);
  if (!r) return err(404, 'ACTIVATION_NOT_FOUND', 'activation not found');
  return ok(200, activationOut(r));
}
// GET .../activations/{activationId}/logs
async function fnActivationLogs(ctx) {
  const r = await readableActivation(ctx);
  if (!r) return err(404, 'ACTIVATION_NOT_FOUND', 'activation not found');
  return ok(200, { activationId: r.activation_id, lines: Array.isArray(r.logs) ? r.logs : [], truncated: false, policy: activationPolicyOut() });
}
// GET .../activations/{activationId}/result
async function fnActivationResult(ctx) {
  const r = await readableActivation(ctx);
  if (!r) return err(404, 'ACTIVATION_NOT_FOUND', 'activation not found');
  const pending = r.payload?.background && OPEN_CALL_STATES.has(r.status);
  return ok(200, { activationId: r.activation_id, ...(pending ? { status: 'pending' } : { status: 'available', result: r.result ?? {} }),
    contentType: 'application/json', policy: activationPolicyOut() });
}
async function fnActivationRerun(ctx) {
  const st = ctx.store ?? store;
  const action = await st.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, action, 'invoke')) return err(404, 'ACTIVATION_NOT_FOUND', 'activation not found');
  const source = await st.getFnActivation(ctx.pool, ctx.params.activationId, action);
  if (!source || source.resource_id !== action.resource_id) return err(404, 'ACTIVATION_NOT_FOUND', 'activation not found');
  const invoked = await fnInvoke({ ...ctx, store: st, params: { ...ctx.params, actionId: ctx.params.actionId }, body: ctx.body ?? {} });
  if (!invoked || invoked.statusCode !== 202) return invoked;
  const body = invoked.body ?? {};
  return { ...invoked, body: { activationId: source.activation_id, rerunInvocationId: body.invocationId, status: 'accepted', acceptedAt: body.acceptedAt } };
}
// GET /v1/functions/actions/{actionId}/versions
async function fnVersions(ctx) {
  const r = await store.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, r, 'read')) return err(404, 'ACTION_NOT_FOUND', 'action not found');
  const rows = await store.listFnActionVersions(ctx.pool, r.resource_id);
  const active = rows.find((row) => row.status === 'active');
  const restorable = active ? await restorableVersion(ctx, r, active.version_id) : false;
  const items = rows.length
    ? rows.map((row) => versionOut(row, activeVersionNumber(rows, r), restorable))
    : [legacyVersionOut(r)];
  return ok(200, { items, page: { size: items.length } });
}
// POST /v1/functions/actions/{actionId}/rollback
async function fnRollback(ctx) {
  const st = ctx.store ?? store;
  const r = await st.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, r)) return err(404, 'ACTION_NOT_FOUND', 'action not found');
  if (!canMutateFunctionWorkspace(ctx.identity, { id: r.workspace_id, tenant_id: r.tenant_id })) {
    return err(403, 'FORBIDDEN', 'requires a write-capable role bound to this workspace');
  }
  const selection = ctx.functionRollbackSelection ?? await readSelection(ctx.pool, { tenantId: r.tenant_id, workspaceId: r.workspace_id, resourceId: r.resource_id }, ctx.env ?? process.env);
  const native = selection.backend === 'native';
  const dependencyError = functionDependencyGate(ctx, 'rollback', {
    tenantId: r.tenant_id, workspaceId: r.workspace_id, resourceId: r.resource_id,
  }, !native);
  if (dependencyError) return dependencyError;
  if (!ctx.functionSecretLockHeld) return lockedSecretOperation(ctx, { id: r.workspace_id, tenant_id: r.tenant_id }, lockedCtx => fnRollback({ ...lockedCtx, functionRollbackSelection: selection }));
  if (r.lifecycle_status === 'deletion_pending') return err(409, 'FUNCTION_CLEANUP_PENDING', 'Function cleanup must complete before rollback');
  const versionId = ctx.body?.versionId;
  if (typeof versionId !== 'string' || !/^fnv_[0-9a-z]+$/.test(versionId)) {
    return err(400, 'VALIDATION_ERROR', 'versionId is required and must match fnv_[0-9a-z]+');
  }

  const rows = await st.listFnActionVersions(ctx.pool, r.resource_id);
  const target = rows.find((row) => row.version_id === versionId && row.tenant_id === r.tenant_id && row.workspace_id === r.workspace_id);
  if (!target) return err(404, 'VERSION_NOT_FOUND', 'function version not found');

  const activeNumber = activeVersionNumber(rows, r);
  const targetNumber = Number(target.version_number ?? 0);
  // The serving version is a target too while an update is waiting or has failed: restoring it cancels that update.
  if (target.status === 'active' ? !await restorableVersion(ctx, r, versionId) : targetNumber >= activeNumber) {
    return err(409, 'VERSION_NOT_ELIGIBLE', 'rollback target must be a retained prior version');
  }

  if (native && !sourceBuildEnabled(ctx.env ?? process.env)) {
    return err(400, 'SOURCE_BUILD_DISABLED', 'Native rollback requires source builds to restore the compiled settings.');
  }
  if (native && !isSourceBuildTester(ctx.identity, ctx.env ?? process.env)) {
    return err(403, 'SOURCE_BUILD_NOT_ALLOWED', 'Building a Function from source is limited to the testers named for this installation.');
  }
  let settings;
  if (native) {
    try {
      settings = nativeFunctionSettings({}, { ...target, plain_settings: target.plain_settings ?? {} }, ctx.env ?? process.env);
    } catch (error) {
      return err(400, error.code ?? 'VALIDATION_ERROR', error.message);
    }
  }
  let allowedHosts;
  try { allowedHosts = normalizeFunctionHosts(target.allowed_hosts ?? [], ctx.env ?? process.env); }
  catch (error) { return err(400, error.code, error.message); }
  const refs = normalizedSecretRefs(target);
  if (native && refs.length) {
    const refusal = await checkNativeSecrets(ctx, { id: r.workspace_id, tenant_id: r.tenant_id }, languageForRuntime(target.runtime), refs);
    if (refusal) return refusal;
  }
  const { secretEnv, error: resolutionError } = native ? { secretEnv: [] }
    : await resolveDeclaredFunctionSecrets(ctx, r.tenant_id, r.workspace_id, refs);
  if (resolutionError) return resolutionError;
  const deployName = r.ksvc_name ?? target.ksvc_name;
  if (deployName && !native) {
    try {
      await (ctx.deployKnativeService ?? deployKnativeService)(deployName, target.source_code, {
        tenantId: r.tenant_id,
        workspaceId: r.workspace_id,
        functionResourceId: r.resource_id,
        memoryMb: target.memory_mb,
        timeoutMs: target.timeout_ms,
        secretEnv, secretRefs: refs, rotateSecrets: true, request: ctx.functionKubernetesRequest,
      });
    } catch (e) {
      return err(e.statusCode && e.statusCode < 500 ? e.statusCode : 502, 'FN_ROLLBACK_DEPLOY_FAILED', 'Function runtime deployment could not be completed.');
    }
  }

  const scope = { tenantId: r.tenant_id, workspaceId: r.workspace_id, functionId: r.resource_id };
  const changed = await changeFunction(ctx.pool, scope, async (client, action) => {
    // Everything checked above is read again under the Function lock.
    if (action?.lifecycle_status === 'deletion_pending') return { failure: err(409, 'FUNCTION_CLEANUP_PENDING', 'Function cleanup must complete before rollback') };
    const conflict = { failure: err(409, 'ROLLBACK_STATE_CONFLICT', 'function version could not be activated') };
    let keepActiveVersion = false;
    if (action) {
      const current = await st.listFnActionVersions(client, r.resource_id);
      const still = current.find((row) => row.version_id === versionId);
      if (!still || (still.status === 'active' ? !await restorableVersion({ ...ctx, pool: client }, r, versionId)
        : targetNumber >= activeVersionNumber(current, action))) return conflict;
      if ((ctx.env ?? process.env).FUNCTIONS_NATIVE_ALPHA === 'true') {
        const serving = await servingState(client, scope, action);
        if (serving.native !== native) return conflict;
        keepActiveVersion = native && serving.answers;
      }
    }
    const replaced = typeof client?.query === 'function' ? await supersedeBuilds(client, scope) : [];
    const updated = await st.activateFnActionVersion(client, r, target, { keepActiveVersion });
    if (!updated) return conflict;
    if (!native) return { superseded: replaced };
    const { build } = await queueBuild(client, scope, {
      ...settings, language: languageForRuntime(target.runtime)?.builderLanguage ?? 'python', sourceDigest: sourceDigestOf(target.source_code), entrypoint: target.entrypoint ?? 'main',
      requestedBy: ctx.identity?.sub ?? null, versionId: target.version_id, versionNumber: target.version_number,
      secretNames: [...new Set(refs.map(ref => ref.name))], allowedHosts,
    });
    return { buildId: build.build_id, superseded: replaced };
  });
  if (changed.failure) return changed.failure;
  const buildId = changed.buildId;
  if (native || changed.superseded.length) {
    const runner = ctx.functionBuildRunner ?? activeBuildRunner();
    void Promise.resolve(runner?.cancel(changed.superseded)).then(() => runner?.kick()).catch(() => {});
  }
  return auditedFunctionOk(202, {
    requestId: randomUUID(),
    resourceId: r.resource_id,
    requestedVersionId: versionId,
    ...(buildId ? { buildId } : {}),
    status: 'accepted',
    correlationId: ctx.callerContext?.correlationId ?? randomUUID(),
    acceptedAt: new Date().toISOString()
  }, r, hostChanges(r.allowed_hosts, allowedHosts));
}

// ---- Workspace secrets (add-vault-secret-consumption, #612; console convergence,
// add-console-secrets-management) -----------------------------------------------------------------
// Tenant/workspace-scoped secrets-as-a-service backed by OpenBao KV v2. Values are write-only: a
// create/replace stores the value in the backend; GET/LIST return the published
// FunctionWorkspaceSecret metadata ONLY (secretName/name/tenantId/workspaceId/resolvedRefCount/
// timestamps/description? — NO value, NO KV version); a function deploy resolves the value
// server-side to inject as env. Every path is derived from the caller's verified tenant + the URL
// workspace (never the request body), so no tenant can read/write another's secrets.
//
// POST is CREATE-only (409 on an existing name, no overwrite); PUT is REPLACE-only (404
// SECRET_NOT_FOUND when the secret does not exist, no implicit create) and writes the new value at the
// same KV path — this matches the already-published catalog/OpenAPI (5 function_workspace_secret
// routes; the PUT op enumerates 404). The vault store is taken from ctx.vaultStore ?? vaultStore so
// tests can inject a fake KV-v2 store.

const SECRET_VALUE_MAX = 65535;

// Validate the write body's value, returning an err(...) response or null when valid.
function validateSecretValue(value) {
  if (typeof value !== 'string' || value.length === 0) return err(400, 'VALIDATION_ERROR', 'secret value is required');
  if (value.length > SECRET_VALUE_MAX) return err(413, 'VALUE_TOO_LARGE', `secret value exceeds ${SECRET_VALUE_MAX} characters`);
  return null;
}

// POST /v1/functions/workspaces/{workspaceId}/secrets  { secretName, secretValue, description? }
// CREATE-only: 409 SECRET_ALREADY_EXISTS if the name already exists (the stored value is preserved).
async function secretSet(ctx) {
  const vault = ctx.vaultStore ?? vaultStore;
  if (!vault) return err(501, 'SECRETS_BACKEND_DISABLED', 'workspace secrets require the OpenBao backend (not configured)');
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(404, 'WORKSPACE_NOT_FOUND', `workspace ${ctx.params.workspaceId} not found`);
  // Role gate (#798): mutating a workspace secret requires an admin tenant role. ownedWorkspace only
  // proves tenant membership/isolation (cross-tenant → 404 above), so a tenant_member (tenant_viewer/
  // tenant_developer) would otherwise reach this write. Gate AFTER the 404 so cross-tenant stays 404
  // (no existence leak) and own-tenant-non-admin is 403, mirroring b-handlers' canManageTenantId.
  if (!canManageTenant(ctx.identity, ws.tenant_id)) {
    return auditedSecretResult(err(403, 'FORBIDDEN', 'requires superadmin or tenant owner/admin'), ws);
  }
  const b = ctx.body ?? {};
  const name = b.secretName ?? b.name;
  const value = b.secretValue ?? b.value;
  const description = typeof b.description === 'string' ? b.description : undefined;
  if (!vault.validName(name)) return auditedSecretResult(err(400, 'VALIDATION_ERROR', 'secret name must match ^[a-z][a-z0-9_-]{0,62}$'), ws);
  const valueError = validateSecretValue(value);
  if (valueError) return auditedSecretResult(valueError, ws);
  try {
    // Create-only: do not overwrite an existing secret — the explicit PUT replace path is required
    // to change a value. The existing value is preserved.
    if (await vault.exists(ws.tenant_id, ws.id, name)) {
      return auditedSecretResult(err(409, 'SECRET_ALREADY_EXISTS', `secret ${name} already exists; use PUT to replace it`), ws);
    }
    const meta = await vault.set(ws.tenant_id, ws.id, name, value, description);
    const refCount = await resolvedRefCount(ctx, ws, name);
    return auditedSecretResult(ok(201, secretMetaOut(meta, ws, refCount)), ws);
  } catch (e) { return auditedSecretResult(secretMutationError('SECRET_WRITE_FAILED', e), ws); }
}

// PUT /v1/functions/workspaces/{workspaceId}/secrets/{secretName}  { secretValue, description? }
// REPLACE-only: the secret MUST already exist (404 SECRET_NOT_FOUND otherwise); creating a new secret
// is the explicit POST path (create-only, 409 on conflict). On replace, write at the same KV path
// (prior value superseded) → 200 with metadata (no value/version). Value validation runs BEFORE the
// existence check so an invalid PUT to a never-created name is 400/413, not 404.
async function secretReplace(ctx) {
  const vault = ctx.vaultStore ?? vaultStore;
  if (!vault) return err(501, 'SECRETS_BACKEND_DISABLED', 'workspace secrets require the OpenBao backend (not configured)');
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(404, 'WORKSPACE_NOT_FOUND', `workspace ${ctx.params.workspaceId} not found`);
  // Trusted resource ownership for dispatch audit, never request bodies (#971).
  const scoped = (result) => ({ ...result, auditScope: { tenantId: ws.tenant_id, workspaceId: ws.id } });
  // Role gate (#798): replacing a secret value requires an admin tenant role (see secretSet). After
  // the 404 so cross-tenant stays 404; own-tenant non-admin is 403, before any existence probe/write.
  if (!canManageTenant(ctx.identity, ws.tenant_id)) {
    return scoped(err(403, 'FORBIDDEN', 'requires superadmin or tenant owner/admin'));
  }
  if (!ctx.functionSecretLockHeld) return lockedSecretOperation(ctx, ws, secretReplace);
  const name = ctx.params.secretName;
  const b = ctx.body ?? {};
  const value = b.secretValue ?? b.value;
  const description = typeof b.description === 'string' ? b.description : undefined;
  if (!vault.validName(name)) return scoped(err(400, 'VALIDATION_ERROR', 'secret name must match ^[a-z][a-z0-9_-]{0,62}$'));
  const valueError = validateSecretValue(value);
  if (valueError) return scoped(valueError);
  try {
    // Replace-only: a PUT to a non-existent secret must NOT silently create it (POST is create-only).
    // Probe existence at the verified tenant/workspace path; if absent, 404 and write nothing.
    if (!(await vault.exists(ws.tenant_id, ws.id, name))) {
      return scoped(err(404, 'SECRET_NOT_FOUND', `secret ${name} not found`));
    }
    const consumers = await secretConsumers(ctx, ws, name);
    const meta = await vault.replace(ws.tenant_id, ws.id, name, value, description);
    // A native version reads the value at its next call. A Knative Service holds a copy, so it is
    // refreshed whichever engine is selected now: a later switch back must not find the old value.
    await propagateSecret(ctx, ws, await knativeSecretTargets(ctx, ws, name, consumers));
    return scoped(ok(200, { ...secretMetaOut(meta, ws, consumers.length),
      ...(consumers.length ? { affectedFunctions: consumers.map((r) => r.resource_id) } : {}) }));
  } catch (e) { return scoped(secretMutationError('SECRET_WRITE_FAILED', e)); }
}

// GET /v1/functions/workspaces/{workspaceId}/secrets  → FunctionWorkspaceSecretCollection
async function secretList(ctx) {
  const vault = ctx.vaultStore ?? vaultStore;
  if (!vault) return err(501, 'SECRETS_BACKEND_DISABLED', 'workspace secrets require the OpenBao backend (not configured)');
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(404, 'WORKSPACE_NOT_FOUND', `workspace ${ctx.params.workspaceId} not found`);
  try {
    const metas = await vault.list(ws.tenant_id, ws.id);
    const items = [];
    for (const meta of metas) {
      items.push(secretMetaOut(meta, ws, await resolvedRefCount(ctx, ws, meta.secretName ?? meta.name)));
    }
    return auditedSecretResult(ok(200, { items, page: { size: items.length } }), ws);
  } catch (e) { return auditedSecretResult(err(502, 'SECRET_LIST_FAILED', String(e.message ?? e)), ws); }
}

// GET /v1/functions/workspaces/{workspaceId}/secrets/{secretName}  (metadata only — never the value)
async function secretGet(ctx) {
  const vault = ctx.vaultStore ?? vaultStore;
  if (!vault) return err(501, 'SECRETS_BACKEND_DISABLED', 'workspace secrets require the OpenBao backend (not configured)');
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(404, 'WORKSPACE_NOT_FOUND', `workspace ${ctx.params.workspaceId} not found`);
  try {
    const meta = await vault.getMeta(ws.tenant_id, ws.id, ctx.params.secretName);
    if (!meta) return auditedSecretResult(err(404, 'SECRET_NOT_FOUND', `secret ${ctx.params.secretName} not found`), ws);
    return auditedSecretResult(ok(200, secretMetaOut(meta, ws, await resolvedRefCount(ctx, ws, ctx.params.secretName))), ws);
  } catch (e) { return auditedSecretResult(err(502, 'SECRET_READ_FAILED', String(e.message ?? e)), ws); }
}

// DELETE /v1/functions/workspaces/{workspaceId}/secrets/{secretName}
async function secretDelete(ctx) {
  const vault = ctx.vaultStore ?? vaultStore;
  if (!vault) return err(501, 'SECRETS_BACKEND_DISABLED', 'workspace secrets require the OpenBao backend (not configured)');
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(404, 'WORKSPACE_NOT_FOUND', `workspace ${ctx.params.workspaceId} not found`);
  // Role gate (#798): deleting a secret requires an admin tenant role (see secretSet). After the 404
  // so cross-tenant stays 404; own-tenant non-admin is 403, before the vault delete side effect.
  if (!canManageTenant(ctx.identity, ws.tenant_id)) {
    return auditedSecretResult(err(403, 'FORBIDDEN', 'requires superadmin or tenant owner/admin'), ws);
  }
  if (!ctx.functionSecretLockHeld) return lockedSecretOperation(ctx, ws, secretDelete);
  const name = ctx.params.secretName;
  if (!vault.validName(name)) return auditedSecretResult(err(400, 'VALIDATION_ERROR', 'secret name must match ^[a-z][a-z0-9_-]{0,62}$'), ws);
  try {
    if (!(await vault.exists(ws.tenant_id, ws.id, name))) {
      return auditedSecretResult(err(404, 'SECRET_NOT_FOUND', `secret ${name} not found`), ws);
    }
    const users = await liveSecretUsers(ctx, ws, name);
    if (users.length) {
      return auditedSecretResult({ statusCode: 409, body: { code: 'SECRET_IN_USE',
        message: `Secret ${name} is used by these Functions: ${users.map((row) => row.action_name).join(', ')}. Deploy them without it, or delete them, first.`,
        functions: users.map((row) => ({ resourceId: row.resource_id, actionName: row.action_name })) } }, ws);
    }
    const consumers = await secretConsumers(ctx, ws, name);
    // Revoke derived material first; a failed propagation leaves the source available for retry.
    await propagateSecret(ctx, ws, await knativeSecretTargets(ctx, ws, name, consumers), name);
    await vault.delete(ws.tenant_id, ws.id, name);
    const result = ok(204, null);
    if (consumers.length) result.headers = {
      'x-falcone-affected-functions': JSON.stringify(consumers.map((r) => r.resource_id)),
      'x-falcone-resolved-ref-count': String(consumers.length),
    };
    return auditedSecretResult(result, ws);
  } catch (e) { return auditedSecretResult(secretMutationError('SECRET_DELETE_FAILED', e), ws); }
}

// ---- function definition export / import (#683, data-export-import-clone) ---
// Self-contained bundle movement. Export emits both the spec `resources` reference shape AND the
// deployable `definitions` (source/runtime/entrypoint/parameters) so an export -> import round-trips
// the real function code. Import re-scopes the bundle to the caller's VERIFIED tenant/workspace and
// rejects any cross-scope bundle (IMPORT_SCOPE_VIOLATION via validateImportBundle), then upserts the
// fn_action registry row(s). Persisting the registry row IS the in-scope "import"; redeploying the
// Knative service from imported source is deferred (a separate deploy concern) and noted in the docs.

// OpenWhisk-style package convention: an action's `action_name` is `<packageName>/<actionName>`
// (or a bare action with no package). Derive both parts for the export shapes.
function splitActionName(actionName) {
  const s = String(actionName ?? '');
  const i = s.indexOf('/');
  return i > 0 ? { packageName: s.slice(0, i), shortName: s.slice(i + 1) } : { packageName: null, shortName: s };
}

// Build one export resource (spec reference shape) + its deployable payload from a fn_actions row.
function fnRowToExport(row) {
  const { packageName, shortName } = splitActionName(row.action_name);
  return {
    resource: {
      resourceType: 'function_action',
      name: row.action_name,
      actionName: shortName,
      ...(packageName ? { packageName } : {}),
      visibility: 'private'
    },
    definition: {
      actionName: row.action_name,
      ...(packageName ? { packageName } : {}),
      runtime: row.runtime,
      entrypoint: row.entrypoint,
      sourceCode: row.source_code,
      parameters: row.parameters ?? {},
      metadata: { sourceResourceId: row.resource_id, version: row.version }
    }
  };
}

function exportBundle(ws, rows) {
  const built = rows.map(fnRowToExport);
  return {
    bundleVersion: '2026-03-27',
    tenantId: ws.tenant_id,
    workspaceId: ws.id,
    scope: { tenantId: ws.tenant_id, workspaceId: ws.id },
    resources: built.map((b) => b.resource),
    definitions: built.map((b) => b.definition)
  };
}

// GET /v1/functions/actions/{resourceId}/definition-export — export ONE owned action.
async function fnDefinitionExport(ctx) {
  const row = await (ctx.store ?? store).getFnAction(ctx.pool, ctx.params.resourceId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, row)) return err(404, 'ACTION_NOT_FOUND', `action ${ctx.params.resourceId} not found`);
  const ws = await ownedWorkspace(ctx, row.workspace_id);
  if (!ws) return err(404, 'ACTION_NOT_FOUND', `action ${ctx.params.resourceId} not found`);
  return ok(200, exportBundle(ws, [row]));
}

// GET /v1/functions/workspaces/{workspaceId}/packages/{packageName}/definition-export — export every
// action in a package within an owned workspace.
async function fnPackageDefinitionExport(ctx) {
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(404, 'WORKSPACE_NOT_FOUND', `workspace ${ctx.params.workspaceId} not found`);
  const pkg = String(ctx.params.packageName ?? '');
  const rows = (await store.listFnActions(ctx.pool, ws.id))
    .filter((r) => splitActionName(r.action_name).packageName === pkg);
  return ok(200, exportBundle(ws, rows));
}

// Shared import: re-scope the bundle to the caller's verified tenant/workspace, reject cross-scope,
// then upsert every definition as a registry row. `expectPackage` (for the package-import route)
// requires every definition to carry a packageName.
async function importDefinitions(ctx, { expectPackage = false } = {}) {
  const ws = await ownedWorkspace(ctx, ctx.params.workspaceId);
  if (!ws) return err(404, 'WORKSPACE_NOT_FOUND', `workspace ${ctx.params.workspaceId} not found`);
  if (!ctx.functionSecretLockHeld) {
    return lockedSecretOperation(ctx, ws, (locked) => importDefinitions(locked, { expectPackage }));
  }
  // Trusted resource ownership for dispatch audit, never request bodies (#971).
  const scoped = (result) => ({ ...result, auditScope: { tenantId: ws.tenant_id, workspaceId: ws.id } });
  const bundle = ctx.body ?? {};
  // Scope validation (reuse the product builder): a bundle whose resources reference another
  // tenant/workspace is rejected BEFORE any write. The kind runtime keys scope on the workspace's
  // canonical tenant/workspace ids — pass those as the caller context so the gate compares against
  // the VERIFIED owner, never body-supplied ids.
  const validateImportBundle = await loadValidateImportBundle();
  const verdict = validateImportBundle(
    { ...bundle, bundleVersion: bundle.bundleVersion ?? '2026-03-27' },
    { tenantId: ws.tenant_id, workspaceId: ws.id });
  if (!verdict.valid && verdict.code === IMPORT_ERROR_CODES.SCOPE_VIOLATION) {
    return scoped(err(403, 'IMPORT_SCOPE_VIOLATION', verdict.violations?.[0] ?? 'import bundle is out of the caller scope'));
  }
  const defs = Array.isArray(bundle.definitions) ? bundle.definitions : [];
  if (defs.length === 0) return scoped(err(400, 'VALIDATION_ERROR', 'definitions (array) is required to import function code'));
  const imported = [];
  const skipped = [];
  for (const def of defs) {
    const actionName = String(def?.actionName ?? '');
    const hasPackage = actionName.includes('/') || Boolean(def?.packageName);
    if (expectPackage && !hasPackage) { skipped.push({ actionName, reason: 'NOT_A_PACKAGE_ACTION' }); continue; }
    // Normalize to the package-qualified name when a packageName is provided separately.
    const qualifiedName = def?.packageName && !actionName.includes('/') ? `${def.packageName}/${actionName}` : actionName;
    if (!qualifiedName || !def?.sourceCode) { skipped.push({ actionName: qualifiedName, reason: 'MISSING_NAME_OR_SOURCE' }); continue; }
    const found = (ctx.env ?? process.env).FUNCTIONS_NATIVE_ALPHA === 'true'
      ? await store.getFnActionByName(ctx.pool, ws.id, qualifiedName, ws.tenant_id) : null;
    const resourceId = found?.resource_id ?? `fn_${randomUUID().slice(0, 12)}`;
    const scope = { tenantId: ws.tenant_id, workspaceId: ws.id, functionId: resourceId };
    const rec = await changeFunction(ctx.pool, scope, async (client, action) => {
      const keepActiveVersion = await nativeAnswers(ctx, client, scope, action);
      if (action) await supersedeBuilds(client, scope);
      return store.upsertFnAction(client, {
        resourceId, workspaceId: ws.id, tenantId: ws.tenant_id, actionName: qualifiedName,
        runtime: def.runtime ?? 'nodejs:22', entrypoint: def.entrypoint ?? 'main',
        sourceCode: def.sourceCode, parameters: def.parameters ?? null,
        memoryMb: 256, timeoutMs: 60000, ksvcName: null, createdBy: ctx.identity?.sub, keepActiveVersion
      });
    });
    imported.push({ resourceId: rec.resource_id, actionName: qualifiedName });
  }
  return scoped(ok(200, {
    entityType: 'function_definition_import_result',
    targetTenantId: ws.tenant_id, targetWorkspaceId: ws.id,
    importedAt: new Date().toISOString(),
    totalEntries: defs.length, importedCount: imported.length, skippedCount: skipped.length,
    imported, skipped,
    // Registry rows are created; redeploying the Knative service from imported source is a separate
    // deploy step (POST /v1/functions/actions) and is intentionally not performed here.
    notDeployed: imported.length > 0 ? 'knative-service' : null
  }));
}

// POST /v1/functions/workspaces/{workspaceId}/definition-imports
async function fnDefinitionImport(ctx) { return importDefinitions(ctx, { expectPackage: false }); }
// POST /v1/functions/workspaces/{workspaceId}/package-definition-imports
async function fnPackageDefinitionImport(ctx) { return importDefinitions(ctx, { expectPackage: true }); }

// Authenticated download: only the configured, workspace-bound worker service account.
async function fnPythonComponent(ctx, res) {
  const env = ctx.env ?? process.env;
  const deny = () => { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code: 'ARTIFACT_NOT_FOUND' })); };
  if (env.FUNCTIONS_NATIVE_ALPHA !== 'true' || env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production'
    || !nativeAlphaFetchIdentity(ctx.identity, env)
    || !ctx.identity.tenantId || !ctx.identity.workspaceId) return deny();
  try {
    const bytes = await fetchPythonComponent(ctx.pool, ctx.identity, {
      tenant_id: ctx.identity.tenantId, workspace_id: ctx.identity.workspaceId, function_id: ctx.params.actionId,
    }, ctx.params.digest, { env, clock: ctx.pythonAlphaClock, objects: ctx.pythonComponentObjects });
    res.writeHead(200, { 'content-type': ctx.params.digest.endsWith('.signature.json') ? 'application/json' : 'application/wasm', 'content-length': bytes.length, 'cache-control': 'no-store' });
    res.end(bytes);
  } catch (error) {
    if (['PYTHON_ALPHA_REFUSED', 'ARTIFACT_NOT_FOUND', 'NoSuchKey'].includes(error.code)) return deny();
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'ARTIFACT_FETCH_FAILED' }));
  }
}

async function fnPythonComponents(ctx, res) {
  try {
    const answer = await listPythonComponents(ctx.pool, ctx.identity, {
      env: ctx.env ?? process.env, clock: ctx.pythonAlphaClock, objects: ctx.pythonComponentObjects,
    });
    const etag = `"${answer.generation}"`;
    const headers = { etag, 'cache-control': 'no-cache', 'content-type': 'application/json' };
    const condition = ctx.req?.headers?.['if-none-match'];
    if (condition?.split(',').some(value => value.trim().replace(/^W\//, '') === etag || value.trim() === '*')) {
      res.writeHead(304, headers); res.end(); return;
    }
    res.writeHead(200, headers); res.end(JSON.stringify(answer));
  } catch (error) {
    const denied = ['ARTIFACT_NOT_FOUND', 'PYTHON_ALPHA_REFUSED'].includes(error.code);
    res.writeHead(denied ? 404 : 502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: denied ? 'ARTIFACT_NOT_FOUND' : 'ARTIFACT_FETCH_FAILED' }));
  }
}

// GET /v1/functions/actions/{actionId}/builds (last 20) and /builds/{buildId}
async function fnBuilds(ctx) {
  const st = ctx.store ?? store;
  const r = await st.getFnAction(ctx.pool, ctx.params.actionId, callerTenantId(ctx.identity));
  if (!functionVisible(ctx, r, 'read')) return err(404, 'ACTION_NOT_FOUND', `action ${ctx.params.actionId} not found`);
  // Authorization first, so the switch is never an oracle for another tenant's Function.
  const env = ctx.env ?? process.env;
  const sourceBuild = sourceBuildEnabled(env);
  if (!sourceBuild && !preparationEnabled(env)) return err(404, 'NO_ROUTE', 'not found');
  const scope = { tenantId: r.tenant_id, workspaceId: r.workspace_id, functionId: r.resource_id };
  // With source builds off, the route exists only for the preparation of prebuilt components.
  const visible = row => sourceBuild || row.prebuilt;
  const rows = await listBuilds(ctx.pool, scope, 20);
  if (!sourceBuild && !rows[0]?.prebuilt) return err(404, 'NO_ROUTE', 'not found');
  const serving = await servingRevisionId(ctx.pool, scope);
  // A build succeeds without a pool; say that nothing runs it yet.
  const noPool = (await functionsPoolFor(ctx.env ?? process.env, scope)) === null;
  const knativeServing = await knativeVersionServing(ctx, r);
  const out = row => ({ ...buildOut(row, serving, knativeServing), ...(noPool
    ? { noFunctionsPool: true, notice: 'No Functions pool serves this workspace, so nothing runs this Function yet.' } : {}) });
  if (ctx.params.buildId) {
    const row = await getBuild(ctx.pool, scope, ctx.params.buildId);
    return row && visible(row) ? ok(200, out(row)) : err(404, 'BUILD_NOT_FOUND', `build ${ctx.params.buildId} not found`);
  }
  const answers = serving || knativeServing;
  const versionState = answers ? await st.getFnActionVersionSummary?.(ctx.pool, r) : null;
  return ok(200, { items: rows.filter(visible).map(out), servingRevisionId: serving, ...versionNumbers(rows[0] ? buildOut(rows[0], serving, knativeServing) : null, versionState, answers) });
}

export const FN_HANDLERS = {
  fnBuilds, fnPythonComponents, fnPythonComponent, fnDeploy, fnInventory, fnListActions, fnActionDetail, fnDelete, fnInvoke,
  fnActivations, fnActivation, fnActivationLogs, fnActivationResult, fnActivationRerun, fnVersions, fnRollback,
  secretSet, secretReplace, secretList, secretGet, secretDelete,
  fnDefinitionExport, fnPackageDefinitionExport, fnDefinitionImport, fnPackageDefinitionImport
};
