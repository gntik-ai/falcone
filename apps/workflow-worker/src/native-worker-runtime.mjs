import { createOperationalMetrics } from '../../../packages/observability/operational-metrics.mjs';
import { canRepeatMongoQuery, MONGO_UNAVAILABLE_MESSAGE } from '../../../packages/internal-contracts/src/flow-mongo.mjs';
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import timers from 'node:timers/promises';
import pg from 'pg';
import { runTask } from './activities/run-task.mjs';
import { consoleUrlSetting, isApprovalReminder, reminderMail } from './activities/approval-reminder.mjs';
import { emailSend } from './activities/email-send.mjs';
import { TaskError } from './activities/task-context.mjs';
import { assertExecutionToken } from './activities/execution-token.mjs';
import { loadSmtpSettings } from './activities/smtp-settings.mjs';
import { withPostgresSsl } from '../../../packages/internal-contracts/src/transport-security.mjs';
import { buildDataDsn, wireActivityDeps } from './worker-deps.mjs';

export const NATIVE_TASK_TYPES = Object.freeze(['http.request', 'db.query', 'storage.put', 'storage.get',
  'events.publish', 'email.send', 'llm.complete', 'functions.invoke']);
// Metrics failures cannot escape into execution or reporting.
const record = action => { try { action(); } catch {} };
export function createNativeMetrics({ now = Date.now } = {}) {
  const registry = createOperationalMetrics();
  const kinds = { step_kind: [...NATIVE_TASK_TYPES, 'other'] };
  const duration = registry.histogram('falcone_flow_step_duration_seconds', 'Step execution time excluding credentials and reports.',
    { ...kinds, result: ['success', 'error', 'timeout', 'cancelled'] });
  const running = registry.define('falcone_flow_steps_running', 'gauge', 'Executing steps.', kinds);
  const errors = registry.define('falcone_flow_step_errors_total', 'counter', 'Unsuccessful attempts.',
    { ...kinds, error_class: ['user', 'platform', 'timeout', 'cancelled', 'unknown outcome'] });
  const claims = registry.define('falcone_flow_worker_claims_total', 'counter', 'Claim answers and failures.', { result: ['task', 'empty', 'refused', 'error'] });
  const retries = registry.define('falcone_flow_worker_report_retries_total', 'counter', 'Repeated completion or failure reports.');
  const age = registry.define('falcone_flow_worker_last_claim_age_seconds', 'gauge', 'Time since a claim answer or an empty workspace lookup.');
  const capacity = registry.define('falcone_flow_worker_capacity', 'gauge', 'Configured places.');
  const inUse = registry.define('falcone_flow_worker_in_use', 'gauge', 'Reserved places including credentials and claims.');
  const counts = new Map();
  let lastClaim = now();
  return { claims, retries, errors, capacity, inUse,
    answered() { lastClaim = now(); },
    start(type) {
      const step_kind = NATIVE_TASK_TYPES.includes(type) ? type : 'other';
      const started = now();
      counts.set(step_kind, (counts.get(step_kind) ?? 0) + 1);
      running.set({ step_kind }, counts.get(step_kind));
      let endedAt, recorded = false;
      const end = () => {
        if (endedAt !== undefined) return;
        endedAt = now();
        counts.set(step_kind, counts.get(step_kind) - 1);
        running.set({ step_kind }, counts.get(step_kind));
      };
      const finish = (result, error_class) => {
        if (recorded) return;
        recorded = true;
        end();
        duration((endedAt - started) / 1000, { step_kind, result });
        if (error_class) errors.add({ step_kind, error_class });
      };
      finish.end = end;
      return finish;
    },
    render() { age.set({}, (now() - lastClaim) / 1000); return registry.render(); },
  };
}
// Keep known step codes in one table; unrecognized remote codes remain platform errors.
export const STEP_ERROR_CLASSES = Object.freeze({
  VALIDATION_ERROR: 'user',
  SSRF_BLOCKED: 'user',
  FUNCTION_ERROR: 'user',
  FUNCTION_NOT_FOUND: 'user',
  ACTION_NOT_FOUND: 'user',
  FORBIDDEN: 'user',
  OBJECT_NOT_FOUND: 'user',
  BUCKET_NOT_FOUND: 'user',
  TOPIC_NOT_FOUND: 'user',
  SCHEMA_ERROR: 'user',
  RESPONSE_TOO_LARGE: 'user',
  OUTPUT_TOO_LARGE: 'user',
  PAYLOAD_TOO_LARGE: 'user',
  EMPTY_PUBLISH: 'user',
  MODEL_NOT_ALLOWED: 'user',
  INVALID_REQUEST: 'user',
  UNSUPPORTED_OPERATION: 'user',
  MONGO_QUERY_REJECTED: 'user',
  MONGO_CONFLICT: 'user',
  TABLE_NOT_FOUND: 'user',
  UNIQUE_VIOLATION: 'user',
  FOREIGN_KEY_VIOLATION: 'user',
  NOT_NULL_VIOLATION: 'user',
  CHECK_VIOLATION: 'user',
  DATA_EXCEPTION: 'user',
  SYNTAX_OR_ACCESS: 'user',
  LLM_PROVIDER_MISSING: 'user',
  DEPENDENT_OBJECTS: 'user',
  UNDEFINED_COLUMN: 'user',
  DUPLICATE_SCHEMA: 'user',
  DUPLICATE_TABLE: 'user',
  DUPLICATE_OBJECT: 'user',
  UNDEFINED_TABLE: 'user',
  PLAN_REJECTED: 'user',
  INVALID_SCHEMA: 'user',
  INVALID_TOPIC: 'user',
  EMAIL_REJECTED: 'user',
  INVALID_CONNECTION_ID: 'user',
  INVALID_DISPLAY_NAME: 'user',
  INVALID_MODEL_SNAPSHOT: 'user',
  INVALID_PROMPT_CACHE: 'user',
  INVALID_RESPONSE_FORMAT: 'user',
  LLM_BATCH_UNSUPPORTED: 'user',
  LLM_CONNECTION_EXISTS: 'user',
  LLM_CONNECTION_LIMIT_REACHED: 'user',
  LLM_CONNECTION_NOT_FOUND: 'user',
  LLM_DEFAULT_MODEL_NOT_SELECTABLE: 'user',
  LLM_DEFAULT_REQUIRED: 'user',
  LLM_STRUCTURED_OUTPUT_UNSUPPORTED: 'user',
  MODEL_CAPABILITY_UNAVAILABLE: 'user',
  MODEL_RETIRED: 'user',
  EMBEDDING_PROVIDER_MISSING: 'user',
  INSUFFICIENT_PRIVILEGE: 'platform',
  CAPABILITY_UNAVAILABLE: 'platform',
  UNAUTHENTICATED: 'platform',
  UPSTREAM_UNAVAILABLE: 'platform',
  UPSTREAM_ERROR: 'platform',
  CLIENT_ERROR: 'platform',
  DATABASE_UNAVAILABLE: 'platform',
  DB_CONNECTION_ERROR: 'platform',
  DB_UNAVAILABLE: 'platform',
  INTERNAL_ERROR: 'platform',
  IDENTITY_MISSING: 'platform',
  INVALID_WORKSPACE: 'platform',
  WORKSPACE_MISSING: 'platform',
  WORKSPACE_DB_UNRESOLVED: 'platform',
  MONGO_ERROR: 'platform',
  KAFKA_ERROR: 'platform',
  BROKER_UNAVAILABLE: 'platform',
  EMAIL_DEFERRED: 'platform',
  EMAIL_UNAVAILABLE: 'platform',
  LLM_PROVIDER_AUTH_FAILED: 'platform',
  LLM_PROVIDER_RESPONSE_INVALID: 'platform',
  LLM_PROVIDER_SECRET_UNRESOLVED: 'platform',
  GW_ADMISSION_UNAVAILABLE: 'platform',
  INVOCATION_FAILED: 'platform',
  KNATIVE_UNAVAILABLE: 'platform',
  POOL_AT_CAPACITY: 'platform',
  SECRET_UNAVAILABLE: 'platform',
  NATIVE_MONGO_UNAVAILABLE: 'platform',
  RESOURCE_STEP_DISABLED: 'platform',
  RESOURCE_STEP_FAILED: 'platform',
  FUNCTION_INVOKE_DISABLED: 'platform',
  FUNCTION_INVOKE_FAILED: 'platform',
  FUNCTION_INVOKE_INVALID_RESPONSE: 'platform',
  RUN_SCOPE_MISMATCH: 'platform',
  EXECUTION_CREDENTIAL_MISSING_OR_MISMATCHED: 'platform',
  EXECUTION_TOKEN_EXPIRED: 'platform',
  EXECUTION_TOKEN_INVALID: 'platform',
  EXECUTION_TOKEN_SECRET_UNCONFIGURED: 'platform',
  EXECUTION_TOKEN_TENANT_MISMATCH: 'platform',
  TASK_FAILED: 'platform',
  AMBIGUOUS_INVOKE: 'unknown outcome',
  FUNCTION_INVOKE_OUTCOME_UNKNOWN: 'unknown outcome',
  LLM_COMPLETION_OUTCOME_UNKNOWN: 'unknown outcome',
  MONGO_OUTCOME_UNKNOWN: 'unknown outcome',
  EMAIL_OUTCOME_UNKNOWN: 'unknown outcome',
  HTTP_REQUEST_OUTCOME_UNKNOWN: 'unknown outcome',
  DB_QUERY_OUTCOME_UNKNOWN: 'unknown outcome',
  STORAGE_PUT_OUTCOME_UNKNOWN: 'unknown outcome',
  STORAGE_GET_OUTCOME_UNKNOWN: 'unknown outcome',
  EVENTS_PUBLISH_OUTCOME_UNKNOWN: 'unknown outcome',
  EMAIL_SEND_OUTCOME_UNKNOWN: 'unknown outcome',
  LLM_COMPLETE_OUTCOME_UNKNOWN: 'unknown outcome',
  FUNCTIONS_INVOKE_OUTCOME_UNKNOWN: 'unknown outcome',
  REQUEST_TIMEOUT: 'timeout',
  FUNCTION_TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  ABORT_ERR: 'cancelled',
  INVALID_OBJECT_KEY: 'user',
  STORAGE_RANGE_NOT_SATISFIABLE: 'user',
  STORAGE_INVALID_BODY: 'user',
  QUOTA_EXCEEDED: 'user',
  LLM_PROVIDER_REQUEST_REJECTED: 'user',
  FLOW_RUN_NOT_ACTIVE: 'platform',
  FLOW_RUN_SCOPE_MISMATCH: 'platform',
  INVALID_FLOW_ASSERTION: 'platform',
  LLM_CONFIG: 'platform',
  LLM_PROVIDER_ERROR: 'platform',
  LLM_PROVIDER_RATE_LIMITED: 'platform',
  LLM_PROVIDER_UNAVAILABLE: 'platform',
  NO_ROUTE: 'platform',
  PUBLISH_FAILED: 'platform',
  STORAGE_GET_FAILED: 'platform',
  STORAGE_PUT_FAILED: 'platform',
  INVALID_LLM_PROVIDER_AUTH: 'user',
  LLM_IDENTITY_PROFILE_NOT_ALLOWED: 'user',
  BYOK_SECRET_REF_NOT_ALLOWED: 'user',
  BYOK_WORKSPACE_SECRET_NOT_FOUND: 'user',
  BYOK_ENDPOINT_BLOCKED: 'user',
  BYOK_WORKSPACE_SECRET_UNRESOLVED: 'platform',
  HOST_NOT_FOUND: 'user',
});
function classifyStepError(error) {
  const explicit = error?.errorClass ?? error?.class;
  if (['user', 'platform', 'timeout', 'cancelled', 'unknown outcome'].includes(explicit)) return explicit;
  if (error?.name === 'TimeoutError') return 'timeout';
  if (error?.name === 'AbortError') return 'cancelled';
  if (error?.code === 'HOST_NOT_FOUND' && error.retryable === true) return 'platform';
  return Object.hasOwn(STEP_ERROR_CLASSES, error?.code) ? STEP_ERROR_CLASSES[error.code] : 'platform';
}
const text = value => typeof value === 'string' && value.trim().length > 0;
const identity = task => Object.fromEntries(['runId', 'operationId', 'attemptId', 'fencingToken', 'expectedRevision'].map(k => [k, task[k]]));
const scopeKey = scope => JSON.stringify([scope.tenantId, scope.workspaceId]);
const fail = (code, retryable = false) => new TaskError(code, code === 'NATIVE_MONGO_UNAVAILABLE' ? MONGO_UNAVAILABLE_MESSAGE : code, retryable);
// Start admission may bind routing and the credential this long after the engine accepts a run
// (the window of docs/contracts/flow-function-invocation.md).
const METADATA_WAIT_MS = 15000;

function origin(value, cluster = false) {
  const url = new URL(value);
  const clusterHost = cluster && !url.hostname.includes(':') && (!url.hostname.includes('.') || url.hostname.endsWith('.svc') || url.hostname.endsWith('.svc.cluster.local'));
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
    (url.protocol !== 'https:' && !clusterHost && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw fail('NATIVE_CONFIG_INVALID');
  return url.origin;
}
export async function loadConfig(env = process.env) {
  const file = env.NATIVE_WORKER_CONFIG_FILE ? JSON.parse(await readFile(env.NATIVE_WORKER_CONFIG_FILE, 'utf8')) : {};
  const value = name => env[`NATIVE_WORKER_${name}`] ?? file[name];
  const integer = (name, fallback) => {
    const n = Number(value(name) ?? fallback);
    if (!Number.isSafeInteger(n) || n < 1) throw fail('NATIVE_CONFIG_INVALID');
    return n;
  };
  const config = {
    engineOrigin: origin(value('ENGINE_URL')), engineHealthOrigin: origin(value('ENGINE_HEALTH_URL') ?? value('ENGINE_URL')), issuer: value('ISSUER'), audience: value('AUDIENCE'),
    caller: value('CALLER'), keyId: value('KEY_ID'), actorSubject: value('ACTOR_SUBJECT'),
    signingKeyFile: value('SIGNING_KEY_FILE'), invokeOrigin: value('INVOKE_URL') ? origin(value('INVOKE_URL'), true) : undefined,
    invokeAudience: value('INVOKE_AUDIENCE'), concurrency: integer('CONCURRENCY', 8),
    workspaceConcurrency: integer('WORKSPACE_CONCURRENCY', 2), graceMs: integer('GRACE_MS', 30000),
    requestTimeoutMs: integer('REQUEST_TIMEOUT_MS', 10000),
    excludeFunctions: String(value('EXCLUDE_FUNCTIONS_WORKSPACES') ?? '').split(',').map(s => s.trim()).filter(Boolean),
    healthPort: Number(env.WORKER_HEALTH_PORT ?? 8080),
    metricsPort: Number(value('METRICS_PORT') ?? 9465),
    // Environment only; without settings email.send fails with CAPABILITY_UNAVAILABLE.
    smtp: await loadSmtpSettings(env),
  };
  // Optional: without it a reminder mail names the run instead of linking to it.
  try { config.consoleUrl = consoleUrlSetting(value('CONSOLE_URL')); } catch { throw fail('NATIVE_CONFIG_INVALID'); }
  if (![config.issuer, config.audience, config.caller, config.keyId, config.actorSubject, config.signingKeyFile].every(text) ||
    (config.invokeOrigin && !text(config.invokeAudience)) || !Number.isInteger(config.healthPort) || config.healthPort < 0 || config.healthPort > 65535) throw fail('NATIVE_CONFIG_INVALID');
  return config;
}
export function createAssertionSigner(config, key) {
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'private') throw fail('NATIVE_WORKER_KEY_INVALID');
  return (scope, audience = config.audience, extra = {}) => {
    const iat = Math.floor(Date.now() / 1000);
    const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
    const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: config.keyId })}.${encode({
      iss: config.issuer, aud: audience, sub: config.caller, tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      actorSubject: config.actorSubject, iat, nbf: iat, exp: iat + 60, ...extra,
    })}`;
    return `${unsigned}.${sign(null, Buffer.from(unsigned), key).toString('base64url')}`;
  };
}

export function nativePoolConfig(config, env = process.env) {
  return withPostgresSsl({ connectionString: buildDataDsn(env), max: 4, connectionTimeoutMillis: config.requestTimeoutMs, query_timeout: config.requestTimeoutMs }, env);
}

// Only the platform routing table supplies scope. No tenant or credential comes from task input.
export function createNativeStore(pool) {
  return {
    async scopes() {
      return (await pool.query(`SELECT DISTINCT tenant_id AS "tenantId", workspace_id AS "workspaceId"
        FROM flow_native_runs WHERE finished_at IS NULL ORDER BY tenant_id, workspace_id`)).rows;
    },
    async probeScope() {
      return (await pool.query(`SELECT tenant_id AS "tenantId", workspace_id AS "workspaceId"
        FROM flow_native_runs ORDER BY execution_id LIMIT 1`)).rows[0];
    },
    async credential(scope, task) {
      const runs = await pool.query(`SELECT run_id FROM flow_native_runs
        WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND finished_at IS NULL`, [task.rootRunId, scope.tenantId, scope.workspaceId]);
      if (!runs.rows.length) throw fail('RUN_SCOPE_MISMATCH');
      const { rows } = await pool.query(`SELECT * FROM flow_execution_credentials WHERE run_id=$1
        AND tenant_id=$2 AND workspace_id=$3`, [task.rootRunId, scope.tenantId, scope.workspaceId]);
      if (rows.length !== 1) throw fail('EXECUTION_CREDENTIAL_MISSING_OR_MISMATCHED');
      const row = rows[0];
      if (!(new Date(row.expires_at).getTime() > Date.now())) throw fail('EXECUTION_CREDENTIAL_EXPIRED');
      assertExecutionToken(row.token, scope.tenantId, scope.workspaceId);
      return row.token;
    },
    async owns(scope, task) {
      return (await pool.query(`SELECT 1 FROM flow_native_runs WHERE run_id=$1
        AND tenant_id=$2 AND workspace_id=$3 AND finished_at IS NULL`, [task.rootRunId, scope.tenantId, scope.workspaceId])).rows.length === 1;
    },
    // The console addresses a run by its own execution id, not by the engine's run id. A step of a
    // sub-flow is decided in the child run, so this is the task's run and not the root run.
    async runLink(scope, task) {
      return (await pool.query(`SELECT execution_id AS "executionId", flow_id AS "flowId" FROM flow_native_runs
        WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3`, [task.runId, scope.tenantId, scope.workspaceId])).rows[0];
    },
    async probe() { await pool.query('SELECT 1'); },
  };
}

export function createEngineClient(config, assertion, fetchImpl = fetch, answered = () => {}) {
  return async (scope, operation, body, signal) => {
    try {
      const response = await fetchImpl(`${config.engineOrigin}/worker/${operation}`, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)]) : AbortSignal.timeout(config.requestTimeoutMs),
        headers: { authorization: `Bearer ${assertion(scope)}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw fail('ENGINE_UNAVAILABLE', response.status >= 500);
      }
      const result = await response.json();
      answered(true);
      return result;
    } catch (error) {
      answered(false);
      throw error instanceof TaskError ? error : fail('ENGINE_UNAVAILABLE', true);
    }
  };
}
export function createFunctionInvoker(config, assertion, scope, task, signal, fetchImpl = fetch, timeoutSignal = AbortSignal.timeout) {
  return async ({ name, payload }) => {
    const body = JSON.stringify({ operationId: task.operationId, attemptId: task.attemptId, actionId: name, params: payload ?? {} });
    let response;
    try {
      // Allow 15 s admission, 60 s execution, 1 s reporting, and a response margin.
      const deadline = timeoutSignal(90000);
      response = await fetchImpl(`${config.invokeOrigin}/v1/internal/flow-runs/${encodeURIComponent(task.rootRunId)}/function-invocations`, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${assertion(scope, config.invokeAudience, {
          runId: task.rootRunId, taskRunId: task.runId, jti: randomUUID(), bodySha256: createHash('sha256').update(body).digest('hex'),
        })}` }, body,
      });
    } catch { throw fail('FUNCTION_INVOKE_OUTCOME_UNKNOWN'); }
    let result;
    try { result = await response.json(); } catch { throw fail('FUNCTION_INVOKE_OUTCOME_UNKNOWN'); }
    if (response.status !== 200) {
      // Preserve the internal route's classification, never its potentially sensitive text.
      throw fail(typeof result?.code === 'string' && /^[A-Z][A-Z0-9_]{0,80}$/.test(result.code) ? result.code : 'FUNCTION_INVOKE_FAILED', result?.retryable === true);
    }
    if (!['success', 'error', 'timeout'].includes(result?.status) || typeof result.activationId !== 'string' || !Object.hasOwn(result, 'result') || !Object.hasOwn(result, 'error')) throw fail('FUNCTION_INVOKE_INVALID_RESPONSE');
    return result;
  };
}

export function createAiCompletionInvoker(config, assertion, scope, task, signal, fetchImpl = fetch) {
  return async request => {
    if (!config.invokeOrigin) throw fail('CAPABILITY_UNAVAILABLE');
    const { signal: ignoredSignal, tenantId, workspaceId, ...params } = request;
    if (tenantId !== scope.tenantId || workspaceId !== scope.workspaceId) throw fail('FORBIDDEN');
    const body = JSON.stringify({ operationId: task.operationId, attemptId: task.attemptId, params });
    let response, result;
    try {
      // AI completions follow the task lease and cancellation signal; model latency varies.
      response = await fetchImpl(`${config.invokeOrigin}/v1/internal/flow-runs/${encodeURIComponent(task.rootRunId)}/ai-completions`, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${assertion(scope, config.invokeAudience, {
          runId: task.rootRunId, taskRunId: task.runId, jti: randomUUID(), bodySha256: createHash('sha256').update(body).digest('hex'),
        })}` }, body,
      });
      result = await response.json();
    } catch { throw fail('LLM_COMPLETION_OUTCOME_UNKNOWN'); }
    if (response.status !== 200) {
      throw fail(typeof result?.code === 'string' && /^[A-Z][A-Z0-9_]{0,80}$/.test(result.code) ? result.code : 'LLM_COMPLETION_OUTCOME_UNKNOWN', result?.retryable === true);
    }
    if (typeof result?.content !== 'string' || !result.usage || typeof result.usage !== 'object') throw fail('LLM_COMPLETION_OUTCOME_UNKNOWN');
    return result;
  };
}

export function createResourceStepClient(config, assertion, scope, task, signal, fetchImpl = fetch) {
  return async (type, params) => {
    if (!config.invokeOrigin) throw fail('RESOURCE_STEP_DISABLED');
    const mongo = type === 'mongo.query';
    const attempt = task.attempt ?? Number(task.fencingToken ?? 1);
    const repeatable = mongo ? canRepeatMongoQuery(params) : type !== 'events.publish';
    const unknown = () => fail(mongo ? 'MONGO_OUTCOME_UNKNOWN' : `${type.replace('.', '_').toUpperCase()}_OUTCOME_UNKNOWN`, repeatable);
    const body = JSON.stringify({ operationId: task.operationId, attemptId: task.attemptId, params, ...(mongo ? { attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1 } : {}) });
    let response, result;
    try {
      const deadline = AbortSignal.timeout(55000);
      response = await fetchImpl(`${config.invokeOrigin}/v1/internal/flow-runs/${encodeURIComponent(task.rootRunId)}/${type.replace('.', '-')}`, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${assertion(scope, config.invokeAudience, {
          runId: task.rootRunId, taskRunId: task.runId, jti: randomUUID(), bodySha256: createHash('sha256').update(body).digest('hex'),
        })}` }, body,
      });
      result = await response.json();
    } catch { throw unknown(); }
    if (response.status >= 500 && typeof result?.retryable !== 'boolean') throw unknown();
    if (response.status !== 200) throw fail(typeof result?.code === 'string' && /^[A-Z][A-Z0-9_]{0,80}$/.test(result.code) ? result.code : 'RESOURCE_STEP_FAILED', result?.retryable === true);
    if (result?.status !== 'success' || (mongo && (!result.result || typeof result.result !== 'object')) || (type === 'storage.get' && typeof result.body !== 'string')
      || (type === 'storage.put' && typeof result.objectKey !== 'string')
      || (type === 'events.publish' && (!Number.isSafeInteger(result.published) || typeof result.topic !== 'string'))) throw unknown();
    return result;
  };
}

export async function executeNativeTask({ scope, task, engine, store, deps = {}, config, assertion, fetchImpl, signal, run = runTask, log = console.log,
  metadataWaitMs = METADATA_WAIT_MS, metrics }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let heartbeatTimer, expiryTimer, heartbeatPending, finishStep, begun = false, outcomeRecorded = false;
  const finish = (result, errorClass) => {
    if (outcomeRecorded) return;
    outcomeRecorded = true;
    record(() => finishStep?.end?.());
    if (finishStep) record(() => finishStep(result, errorClass));
    else if (begun && errorClass) record(() => metrics?.errors.add({ step_kind: task.type, error_class: errorClass }));
  };
  const countError = (step_kind, error_class) => record(() => metrics?.errors.add({ step_kind, error_class }));
  let until = Date.parse(task?.leaseUntil);
  const loseLease = () => controller.abort();
  const schedule = () => {
    clearTimeout(expiryTimer);
    clearTimeout(heartbeatTimer);
    const remaining = until - Date.now();
    if (remaining <= 0) { loseLease(); return; }
    expiryTimer = setTimeout(loseLease, remaining);
    heartbeatTimer = setTimeout(() => {
      heartbeatPending = (async () => {
        try {
          const result = await engine(scope, 'heartbeat', identity(task), controller.signal);
          if (controller.signal.aborted || result?.accepted !== true || !(Date.parse(result.leaseUntil) > Date.now())) { loseLease(); return; }
          until = Date.parse(result.leaseUntil);
          schedule();
        } catch {
          // Transport failure does not revoke a lease; retry within its original expiry.
          if (!controller.signal.aborted) schedule();
        }
      })();
    }, Math.max(1, Math.floor(remaining / 3)));
  };
  // pg and Kafka clients cannot cancel every in-flight operation. Release capacity on
  // abort even if a dependency ignores the signal; late outcomes are never reported.
  const failureReport = (code, retryable) => {
    log(JSON.stringify({ event: 'native_worker_task_failed', code, runId: task.runId, operationId: task.operationId, attemptId: task.attemptId, ...scope }));
    return { code, message: code === 'NATIVE_MONGO_UNAVAILABLE' ? MONGO_UNAVAILABLE_MESSAGE : code, reason: code, retryable };
  };
  const report = async (operation, body) => {
    let pause = 250, retry = false;
    while (!controller.signal.aborted && Date.now() < until) {
      try {
        // A refusal also ends reporting: a lost answer may have already committed it.
        if (retry) record(() => metrics?.retries.add());
        retry = true;
        await engine(scope, operation, body, controller.signal);
        return;
      } catch (error) {
        if (error?.code !== 'ENGINE_UNAVAILABLE' || error.retryable !== true) return;
        await timers.setTimeout(Math.min(until - Date.now(), pause * (0.5 + Math.random() * 0.5)), undefined, { signal: controller.signal });
        pause = Math.min(2000, pause * 2);
      }
    }
  };
  const execute = async () => {
    try {
      if (!task || task.tenantId !== scope.tenantId || task.workspaceId !== scope.workspaceId ||
        !['runId', 'rootRunId', 'operationId', 'attemptId'].every(k => text(task[k])) ||
        !/^[1-9][0-9]*$/.test(task.fencingToken) || !/^[0-9]+$/.test(task.expectedRevision) || !(until > Date.now())) return;
      if (!NATIVE_TASK_TYPES.includes(task.type)) {
        record(() => metrics?.errors.add({ step_kind: 'other', error_class: 'platform' }));
        return;
      }
      // The step of a reclaimed task may already have run. The engine refuses begin for it, so report
      // the unknown outcome instead and never execute the step.
      schedule();
      if (task.ambiguous) {
        if (controller.signal.aborted) return;
        countError(task.type, 'unknown outcome');
        await report('fail', { ...identity(task), error: failureReport('AMBIGUOUS_INVOKE', false) });
        return;
      }
      if (controller.signal.aborted || (await engine(scope, 'begin', identity(task), controller.signal))?.accepted !== true) { loseLease(); return; }
      begun = true;
      let output, failure, stepError;
      try {
        // Start admission binds routing and the credential after the engine accepts the run.
        // Keep renewing the lease while that bounded metadata window is open.
        const deadline = Date.now() + metadataWaitMs;
        // A reminder reads no tenant data, and an approval may wait longer than a run's credential lasts.
        const reminder = isApprovalReminder(task);
        let token, pause = 50;
        for (;;) {
          try {
            try {
              if (!await store.owns(scope, task)) throw fail('RUN_SCOPE_MISMATCH');
              if (!reminder) token = await store.credential(scope, task);
            } catch (error) {
              if (error instanceof TaskError) throw error;
              throw fail('DATABASE_UNAVAILABLE', true);
            }
            break;
          } catch (error) {
            if (!['RUN_SCOPE_MISMATCH', 'EXECUTION_CREDENTIAL_MISSING_OR_MISMATCHED'].includes(error?.code) || Date.now() >= deadline) throw error;
            await timers.setTimeout(Math.min(pause, Math.max(1, deadline - Date.now())), undefined, { signal: controller.signal });
            pause = Math.min(500, pause * 2);
          }
        }
        const isFunction = task.type === 'functions.invoke';
        if (isFunction && (!config.invokeOrigin || config.excludeFunctions.includes(scope.workspaceId))) throw fail('FUNCTION_INVOKE_DISABLED');
        const context = { runId: task.runId, rootRunId: task.rootRunId, nodeId: task.nodeId ?? task.operationId,
          activityId: task.operationId, attempt: task.attempt ?? Number(task.fencingToken), signal: controller.signal,
          // Only this worker asks steps to cancel their in-flight calls.
          stepSignal: controller.signal, heartbeat() {} };
        if (controller.signal.aborted) return;
        record(() => { finishStep = metrics?.start(task.type); });
        try {
          if (reminder) {
            let link;
            try { link = await store.runLink?.(scope, task); } catch { /* The mail then names the run's id. */ }
            const params = reminderMail(task.input, { consoleUrl: config.consoleUrl, run: link, runId: task.runId, workspaceId: scope.workspaceId });
            await emailSend({ params, tenant: scope, context }, deps);
          } else output = await run({ taskType: task.type, params: isFunction ? { actionId: task.target, params: task.input } : task.input,
            tenant: { ...scope, ...(token ? { executionToken: token } : {}) }, context }, {
            ...deps,
            ...(task.type === 'llm.complete' ? { executeLlmComplete: createAiCompletionInvoker(config, assertion, scope, task, controller.signal, fetchImpl) } : {}),
            nativeResourceStep: createResourceStepClient(config, assertion, scope, task, controller.signal, fetchImpl), ...(isFunction ? { nativeFunctionsInvoke: createFunctionInvoker(config, assertion, scope, task, controller.signal, fetchImpl) } : {}),
          });
        } finally {
          // Freeze execution time and release running before waiting for a heartbeat.
          record(() => finishStep?.end?.());
        }
        if (Buffer.byteLength(JSON.stringify(output) ?? '') > 1024 * 1024) throw fail('OUTPUT_TOO_LARGE');
      } catch (error) {
        if (controller.signal.aborted) { finish('cancelled', 'cancelled'); return; }
        stepError = error;
        const outputTooLarge = error?.code === 'PAYLOAD_TOO_LARGE' && error.message?.startsWith('Activity output');
        const code = outputTooLarge ? 'OUTPUT_TOO_LARGE' : error instanceof TaskError && /^[A-Z][A-Z0-9_]{0,80}$/.test(error.code) ? error.code : 'TASK_FAILED';
        failure = failureReport(code, error instanceof TaskError ? error.retryable : true);
      }
      await heartbeatPending;
      if (controller.signal.aborted || Date.now() >= until) {
        finish('cancelled', 'cancelled');
        return;
      }
      const errorClass = failure ? classifyStepError(stepError) : undefined;
      finish(errorClass ? (['timeout', 'cancelled'].includes(errorClass) ? errorClass : 'error') : 'success', errorClass);
      // Never retry the effect. Repeat only its identical report while renewing the lease.
      await report(failure ? 'fail' : 'complete', { ...identity(task), ...(failure ? { error: failure } : { output: output ?? null }) });
    } catch { loseLease(); }
  };
  let onAbort;
  try {
    await Promise.race([execute(), new Promise(resolve => {
      onAbort = resolve;
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) resolve();
    })]);
  } finally {
    finish('cancelled', 'cancelled');
    controller.signal.removeEventListener('abort', onAbort);
    clearTimeout(heartbeatTimer); clearTimeout(expiryTimer);
    controller.abort();
    signal?.removeEventListener('abort', abort);
  }
}

export function createNativeWorker({ config, store, engine, deps, assertion, fetchImpl, run, log = console.log, metrics }) {
  record(() => metrics?.capacity.set({}, config.concurrency));
  const stopping = new AbortController(), draining = new AbortController();
  const active = new Set(), counts = new Map();
  const stepDeps = config.smtp ? { ...deps, smtp: config.smtp } : deps;
  let cursor, graceTimer, wake, dbReady = false;
  const wakePoll = () => wake?.();
  const stop = () => {
    if (stopping.signal.aborted) return;
    stopping.abort();
    wakePoll();
    graceTimer = setTimeout(() => draining.abort(), config.graceMs);
  };
  const polling = (async () => {
    let idleMs = 50;
    const claiming = new Set(), nextClaim = new Map();
    while (!stopping.signal.aborted) {
      let scopes;
      try { scopes = await store.scopes(); dbReady = true; }
      catch {
        dbReady = false;
        log(JSON.stringify({ event: 'native_worker_poll_unavailable' }));
      }
      if (scopes) {
        if (!scopes.length) record(() => metrics?.answered());
        let start = scopes.findIndex(s => scopeKey(s) === cursor) + 1;
        if (start >= scopes.length) start = 0;
        for (let offset = 0; offset < scopes.length && !stopping.signal.aborted; offset++) {
          if (active.size >= config.concurrency) break;
          const scope = scopes[(start + offset) % scopes.length], key = scopeKey(scope);
          if (claiming.has(key) || (nextClaim.get(key) ?? 0) > Date.now() ||
            (counts.get(key) ?? 0) >= config.workspaceConcurrency) continue;
          cursor = key;
          const taskTypes = NATIVE_TASK_TYPES.filter(type =>
            type !== 'functions.invoke' || (config.invokeOrigin && !config.excludeFunctions.includes(scope.workspaceId)));
          // Pending claims reserve capacity too. A slow workspace cannot block a peer.
          claiming.add(key);
          counts.set(key, (counts.get(key) ?? 0) + 1);
          const work = (async () => {
            let task;
            try { task = await engine(scope, 'claim', { taskTypes }, stopping.signal); }
            catch (error) {
              if (stopping.signal.aborted) return;
              record(() => {
                const refused = error?.code === 'ENGINE_UNAVAILABLE' && error.retryable === false;
                metrics?.claims.add({ result: refused ? 'refused' : 'error' });
              });
              nextClaim.set(key, Date.now() + 2000);
              log(JSON.stringify({ event: 'native_worker_claim_unavailable', ...scope }));
              return;
            } finally { claiming.delete(key); }
            record(() => {
              if (task?.accepted !== false) metrics?.answered();
              metrics?.claims.add({ result: !task ? 'empty' : task.accepted === false ? 'refused' : 'task' });
            });
            if (task?.accepted === false) return;
            if (!task) {
              idleMs = Math.min(2000, idleMs * 2);
              nextClaim.set(key, Date.now() + idleMs);
              return;
            }
            if (stopping.signal.aborted) return;
            idleMs = 50;
            nextClaim.delete(key);
            await executeNativeTask({ scope, task, engine, store, deps: stepDeps, config, assertion, fetchImpl, run, log, metrics, signal: draining.signal });
          })().finally(() => { active.delete(work); record(() => metrics?.inUse.set({}, active.size)); counts.set(key, counts.get(key) - 1); wakePoll(); });
          active.add(work);
          record(() => metrics?.inUse.set({}, active.size));
        }
      }
      // Idle workspace deadlines must not drive database polling while all slots are occupied.
      // Completions wake this wait immediately when capacity becomes available.
      const due = active.size >= config.concurrency ? [] : scopes?.filter(s => !claiming.has(scopeKey(s)) && (counts.get(scopeKey(s)) ?? 0) < config.workspaceConcurrency)
        .map(s => Math.max(1, (nextClaim.get(scopeKey(s)) ?? Date.now() + 50) - Date.now())) ?? [];
      await new Promise(resolve => {
        const timer = setTimeout(finish, Math.min(2000, ...due));
        function finish() { clearTimeout(timer); stopping.signal.removeEventListener('abort', finish); wake = undefined; resolve(); }
        wake = finish;
        stopping.signal.addEventListener('abort', finish, { once: true });
        if (stopping.signal.aborted) finish();
      });
      // Even immediately completed tasks must yield to timers and process signals.
      await timers.setTimeout(0);
    }
  })();
  const done = (async () => {
    await Promise.race([polling, new Promise(resolve => {
      if (stopping.signal.aborted) resolve();
      else stopping.signal.addEventListener('abort', resolve, { once: true });
    })]);
    await Promise.race([Promise.allSettled([...active]), new Promise(resolve => {
      if (draining.signal.aborted) resolve();
      else draining.signal.addEventListener('abort', resolve, { once: true });
    })]);
    clearTimeout(graceTimer);
  })();
  return { stop, done, get ready() { return dbReady && !stopping.signal.aborted; } };
}

// An empty begin is authenticated, then rejected before any task or database mutation.
export function createEngineProbe(config, assertion, fetchImpl = fetch) {
  return async scope => {
    const response = await fetchImpl(scope ? `${config.engineOrigin}/worker/begin` : `${config.engineHealthOrigin ?? config.engineOrigin}/readyz`, {
      method: scope ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(config.requestTimeoutMs),
      headers: scope ? { authorization: `Bearer ${assertion(scope)}`, 'content-type': 'application/json' } : {},
      ...(scope ? { body: '{}' } : {}),
    });
    await response.body?.cancel();
    if (!(scope ? response.status === 400 : response.ok)) throw fail('ENGINE_UNAVAILABLE', true);
  };
}

export async function startNativeHost({ config, store, engine, deps, assertion, fetchImpl, run,
  metrics = createNativeMetrics(), log = console.log,
  probeEngine = createEngineProbe(config, assertion, fetchImpl), readKey = () => readFile(config.signingKeyFile) }) {
  const worker = createNativeWorker({ config, store, engine, deps, assertion, fetchImpl, run, metrics, log });
  let hostStopping = false;
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/livez') { response.end('{"status":"ok"}'); return; }
    if (request.url !== '/readyz') { response.writeHead(404); response.end('{"status":"not found"}'); return; }
    let ready = !hostStopping;
    try { await store.probe(); await readKey(); await probeEngine(await store.probeScope()); } catch { ready = false; }
    response.writeHead(ready ? 200 : 503);
    response.end(JSON.stringify({ status: ready ? 'ready' : 'starting' }));
  });
  let metricsServer;
  const stop = () => { hostStopping = true; worker.stop(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  const port = config.metricsPort ?? 9465;
  if (port !== 0) {
    try {
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port === config.healthPort) throw new Error('Invalid metrics port');
      metricsServer = createServer((request, response) => {
        if (request.method !== 'GET' || request.url !== '/metrics') { response.writeHead(404); response.end(); return; }
        try {
          response.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
          response.end(metrics.render());
        } catch { response.writeHead(500); response.end(); }
      });
      await new Promise((resolve, reject) => { metricsServer.once('error', reject); metricsServer.listen(port, resolve); });
    } catch { log(JSON.stringify({ event: 'native_worker_metrics_unavailable' })); }
  }
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.healthPort, resolve); });
  } catch (error) {
    process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
    worker.stop(); await worker.done;
    metricsServer?.closeAllConnections(); metricsServer?.close();
    throw error;
  }
  const done = worker.done.finally(() => {
    process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
    metricsServer?.closeAllConnections(); metricsServer?.close();
    server.closeAllConnections(); server.close();
  });
  return { server, metricsServer, stop, done };
}

export async function main(env = process.env) {
  const config = await loadConfig(env).catch(error => {
    // The entry point reports a bare failure; these messages name settings only, never values.
    if (error?.code === 'SMTP_CONFIG_INVALID') console.error(JSON.stringify({ event: 'native_worker_config_invalid', code: error.code, message: error.message }));
    throw error;
  });
  const key = createPrivateKey(await readFile(config.signingKeyFile));
  const assertion = createAssertionSigner(config, key);
  const pool = new pg.Pool(nativePoolConfig(config, env));
  pool.on('error', () => {});
  const store = createNativeStore(pool);
  const wired = await wireActivityDeps({ onPoolError: () => {} });
  const engine = createEngineClient(config, assertion);
  try {
    const host = await startNativeHost({ config, store, engine, deps: wired.deps, assertion });
    await host.done;
  } finally {
    // Bound cleanup as well as draining when an adapter ignores cancellation.
    await Promise.race([Promise.allSettled([wired.close(), pool.end()]), timers.setTimeout(1000)]);
  }
}
