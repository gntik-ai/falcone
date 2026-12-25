// POST /v1/internal/flow-runs/{runId}/function-invocations — a step of a published flow, running on
// the native flow worker, calls a Function of the flow's own workspace. A run acts with its
// workspace's authority; the control plane decides that from its own tables, never from the request.
// Never log the assertion, the body or an error message: they can carry credentials or input.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runAuthorizedFunction } from './fn-handlers.mjs';
import * as store from './tenant-store.mjs';

const MAX_LIFETIME_SECONDS = 60;
// Tolerated clock difference for "not yet valid" only; expiry has no tolerance.
const CLOCK_SKEW_SECONDS = 5;
const MAX_ID_LENGTH = 256;
// A start is recorded as active only after the engine accepts it, so its first step can arrive
// earlier. Longer than the 10 s the native backend gives the engine to accept a run.
const START_WAIT_MS = 15_000;
const START_POLL_MS = 100;
const SETTINGS = {
  issuer: 'FLOW_FUNCTIONS_ISSUER',
  audience: 'FLOW_FUNCTIONS_AUDIENCE',
  caller: 'FLOW_FUNCTIONS_CALLER',
  keyId: 'FLOW_FUNCTIONS_KEY_ID',
  publicKeyFile: 'FLOW_FUNCTIONS_PUBLIC_KEY_FILE',
};

// null means the route does not exist: a setting is missing or the installation is not non-production.
export function flowFunctionInvocationSettings(env = process.env) {
  if (env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production') return null;
  const settings = Object.fromEntries(Object.entries(SETTINGS).map(([key, name]) => [key, env[name]?.trim()]));
  return Object.values(settings).every(Boolean) ? settings : null;
}

const refuse = (statusCode, code, message, retryable = false) => ({ statusCode, body: { code, message, retryable } });
const unauthenticated = () => refuse(401, 'INVALID_FLOW_ASSERTION', 'The flow run assertion is not valid.');
const isId = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Read on every request so a rotated key takes effect.
function publicKey(file) {
  const key = createPublicKey(readFileSync(file, 'utf8'));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 key');
  return key;
}

// Returns the verified claims, or null for every kind of invalid assertion.
function verifyAssertion(authorization, { settings, key, rawBody, runId, now }) {
  const parts = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(String(authorization ?? ''));
  if (!parts) return null;
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[2], 'base64url').toString('utf8'));
  } catch { return null; }
  if (header?.alg !== 'EdDSA' || header.typ !== 'JWT' || header.kid !== settings.keyId || header.crit !== undefined) return null;
  if (!verify(null, Buffer.from(`${parts[1]}.${parts[2]}`), key, Buffer.from(parts[3], 'base64url'))) return null;
  if (!isObject(claims) || claims.iss !== settings.issuer || claims.aud !== settings.audience || claims.sub !== settings.caller) return null;
  if (![claims.tenantId, claims.workspaceId, claims.runId, claims.jti].every(isId)) return null;
  const { iat, nbf, exp } = claims;
  if (![iat, nbf, exp].every(Number.isSafeInteger)) return null;
  if (exp - Math.min(iat, nbf) > MAX_LIFETIME_SECONDS) return null;
  if (exp <= now || Math.max(iat, nbf) > now + CLOCK_SKEW_SECONDS) return null;
  if (claims.runId !== runId) return null;
  if (claims.bodySha256 !== createHash('sha256').update(rawBody).digest('hex')) return null;
  return claims;
}

function parseRequest(rawBody) {
  let body;
  try { body = JSON.parse(rawBody.toString('utf8')); } catch { return null; }
  if (!isObject(body)) return null;
  const { operationId, attemptId, actionId, params = {}, ...unknown } = body;
  if (Object.keys(unknown).length || ![operationId, attemptId, actionId].every(isId) || !isObject(params)) return null;
  return { operationId, attemptId, actionId, params };
}

// The run is active while its routing row and its unexpired execution credential both exist.
async function activeRun(pool, { runId, tenantId, workspaceId }) {
  const { rows } = await pool.query(`SELECT n.flow_id FROM flow_native_runs n
    JOIN public.flow_execution_credentials c ON c.run_id = n.run_id AND c.workflow_id = n.execution_id
      AND c.tenant_id = n.tenant_id AND c.workspace_id = n.workspace_id
    WHERE n.run_id = $1 AND n.tenant_id = $2 AND n.workspace_id = $3 AND c.expires_at > now() LIMIT 1`,
  [runId, tenantId, workspaceId]);
  return rows[0] ?? null;
}

// A native start stores its credential before it asks the engine for the run and binds the run id
// after the routing row. The age limit ignores starts that failed and left the credential unbound.
async function startPending(pool, { tenantId, workspaceId }) {
  const { rows } = await pool.query(`SELECT 1 FROM public.flow_execution_credentials
    WHERE run_id IS NULL AND tenant_id = $1 AND workspace_id = $2 AND workflow_id LIKE '%:native-%'
      AND expires_at > now() AND created_at > now() - interval '30 seconds' LIMIT 1`, [tenantId, workspaceId]);
  return rows.length > 0;
}

// Waits only while a start of this workspace is in flight; any other unknown run is refused at once.
async function awaitActiveRun(pool, scope, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    // Read first: when no start is pending, every finished binding is visible to the next query.
    const pending = await startPending(pool, scope);
    const run = await activeRun(pool, scope);
    if (run || !pending || Date.now() >= deadline) return run;
    await new Promise(resolve => setTimeout(resolve, START_POLL_MS));
  }
}

export function invocationAnswer({ activationId, run, backend }) {
  const native = backend === 'native';
  // Nothing ran: the native worker pool was full or the dispatcher got no token in time.
  if (native && run.status !== 'success' && run.result?.code === 'busy') {
    return refuse(503, 'POOL_AT_CAPACITY', 'The function worker pool is full.', true);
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
  const settings = flowFunctionInvocationSettings(ctx.env ?? process.env);
  if (!settings) return { statusCode: 404, body: { code: 'NO_ROUTE' } };
  const unavailable = () => refuse(503, 'GW_ADMISSION_UNAVAILABLE', 'Activation admission is unavailable.', true);
  let key;
  try { key = publicKey(settings.publicKeyFile); } catch {
    console.error('[control-plane] flow function invocation: the public key file cannot be used');
    return unavailable();
  }
  const rawBody = ctx.rawBody ?? Buffer.alloc(0);
  const claims = verifyAssertion(ctx.req?.headers?.authorization, {
    settings, key, rawBody, runId: ctx.params.runId, now: Math.floor((ctx.clock?.() ?? new Date()).getTime() / 1000),
  });
  if (!claims) return unauthenticated();
  const request = parseRequest(rawBody);
  if (!request) return refuse(400, 'INVALID_REQUEST', 'The body must be {operationId, attemptId, actionId, params}.');
  const { tenantId, workspaceId, runId } = claims;
  const { operationId, attemptId, actionId, params } = request;

  const st = ctx.store ?? store;
  let flow, fn;
  try {
    const run = await awaitActiveRun(ctx.pool, { runId, tenantId, workspaceId }, ctx.flowStartWaitMs ?? START_WAIT_MS);
    // One same answer for an unknown, ended or foreign run.
    if (!run) return refuse(403, 'FLOW_RUN_NOT_ACTIVE', 'The flow run is not active.');
    flow = { flowId: run.flow_id, runId, operationId, attemptId };
    fn = await st.getFnAction(ctx.pool, actionId, tenantId);
  } catch (error) {
    console.error('[control-plane] flow function invocation: lookup failed', { runId, operationId, attemptId, code: error?.code });
    return unavailable();
  }
  const principal = `flow:${flow.flowId}`;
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
