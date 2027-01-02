import { recordFunctionCall, recordFunctionPoolResponse } from './metrics-registry.mjs';
import { nativeCallOutcome } from './native-function-settings.mjs';
import { secretNamesOfGrants, SECRET_UNAVAILABLE_MESSAGE } from './function-secret-refs.mjs';
// Standalone native dispatch boundary. Production invocation does not import it.
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';

function platformFailure(code, message = `Native dispatch failed: ${code.toLowerCase().replaceAll('_', ' ')}.`) {
  return { status: 'failure', outcome: 'platform', error: { kind: 'platform', type: code, message } };
}

const root = new URL('../../', import.meta.url);
const load = path => JSON.parse(readFileSync(new URL(path, root)));
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addFormat('date-time', value => /^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value)));
for (const file of load('docs/contracts/worker-execution-api.manifest.json').files.filter(file => file.schema_id)) {
  const bytes = readFileSync(new URL(file.path, root));
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`Worker schema pin mismatch: ${file.path}`);
  ajv.addSchema(JSON.parse(bytes));
}
ajv.addSchema(load('docs/contracts/serverless/revision-record/revision-record.v1.schema.json'));
const internal = ajv.compile(load('docs/contracts/serverless/dispatch-envelope/dispatch-envelope.v1.schema.json'));
const resultSchema = ajv.getSchema('urn:falcone:contracts:worker-execution-api:1:result');
const refusalSchema = ajv.compile({ $ref: 'urn:falcone:contracts:worker-execution-api:1:common#/$defs/failure' });
const fail = code => { throw Object.assign(new Error(code), { code }); };

// The execute envelope has no caller claim: a native Function reads identity from the
// x-falcone-* entries of params.__ow_headers, the names the Knative runtime headers use. Those
// names are reserved, so entries supplied in the parameters are always dropped.
function withCallerHeaders(params, caller) {
  const supplied = params.__ow_headers;
  const isHeaderMap = Boolean(supplied) && typeof supplied === 'object' && !Array.isArray(supplied);
  if (!caller && !isHeaderMap) return params;
  const headers = Object.fromEntries(Object.entries(isHeaderMap ? supplied : {})
    .filter(([name]) => !name.toLowerCase().startsWith('x-falcone-')));
  for (const [name, value] of [
    ['x-falcone-tenant-id', caller?.tenantId], ['x-falcone-workspace-id', caller?.workspaceId],
    ['x-falcone-principal', caller?.principal], ['x-falcone-actor-type', caller?.actorType],
    ['x-falcone-roles', caller?.roles?.filter(Boolean).join(',')],
  ]) if (typeof value === 'string' && value.length) headers[name] = value;
  return { ...params, __ow_headers: headers };
}

// Claims are verified execution authorization supplied by the future caller,
// never claims decoded from the dispatcher service token.
export function buildNativeDispatch(snapshot, input, context) {
  const { revision, projection } = structuredClone(snapshot);
  const { credential, activation_id, attempt_id, attempt_number = 1, deadline, invocation, signed_credential } = structuredClone(context);
  if (!Number.isSafeInteger(snapshot.selection_generation) || snapshot.selection_generation < 0) fail('INVALID_PINNED_SNAPSHOT');
  if (projection.revision !== revision.revision_id || projection.runtime_mode !== revision.runtime_mode ||
      credential.revision !== revision.revision_id || credential.tenant !== revision.tenant_id ||
      credential.workspace !== revision.workspace_id || credential.activation !== activation_id || credential.attempt !== attempt_id) fail('INVALID_DISPATCH_IDENTITY');
  const execute = {
    version: '1', type: 'execute', activation_id, attempt_id, attempt_number, deadline, invocation,
    credential, projection,
    params: withCallerHeaders({ __ow_path: '/', ...structuredClone(input.parameters ?? {}) }, input.caller),
    execution_kind: 'http', admitted_revision: revision.revision_id, workspace: revision.workspace_id,
  };
  // Only a revision that names secrets carries these: an older worker refuses unknown fields.
  const secretNames = secretNamesOfGrants(projection.grants);
  if (secretNames.length) {
    execute.secrets = { version: '1', refs: secretNames.map(name => ({ name })) };
    if (signed_credential) execute.signed_credential = signed_credential;
  }
  const envelope = { version: '1', revision, verified_identity: credential, execute, verified_projection: projection };
  if (!internal(envelope)) fail('INVALID_DISPATCH_ENVELOPE');
  return envelope;
}

export function validateNativeResult(result, request) {
  if (!resultSchema(result) || (result.status === 'failure' && result.result.retryable !== (result.class === 'retryable'))) fail('INVALID_WORKER_RESULT');
  const p = request.projection;
  const expected = {
    function_revision: p.revision, runtime_mode: p.runtime_mode, artifact_digest: p.artifact_digest,
    wasmtime_version: p.engine_version, language_profile: p.language_profile, interface_version: p.interface_version,
    ...(p.base ? { base_digest: p.base.kind === 'byo' ? p.base.image_digest : p.base.digest } : {}),
  };
  if (result.activation_id !== request.activation_id || result.attempt_id !== request.attempt_id ||
      result.attempt_number !== request.attempt_number || !isDeepStrictEqual(result.identity, expected)) fail('WORKER_IDENTITY_MISMATCH');
  return result;
}

// Audiences come from the pinned platform-service-identity v2 table. The
// dispatcher token must never be requested for the admission audience or a
// reserved OCI audience.
const v2Audiences = (() => {
  const text = readFileSync(new URL('docs/contracts/platform-service-identity-v2.md', root), 'utf8');
  const block = text.match(/service-identity:audiences:start -->([\s\S]*?)<!-- service-identity:audiences:end/)?.[1] ?? '';
  return Object.fromEntries([...block.matchAll(/^\|\s*([\w-]+)\s*\|\s*(\S+)\s*\|$/gm)].map(m => [m[1], m[2]]));
})();
const forbiddenAudiences = new Set(['admission', 'oci-shim', 'image-intake', 'image-assembler'].map(name => v2Audiences[name]).filter(Boolean));
export const isForbiddenWorkerAudience = audience => forbiddenAudiences.has(audience);

// Reads dispatcher configuration only when the alpha switch is on. Returns null
// when it is off (nothing is read). Missing values fail closed.
export const RESERVED_AUDIENCE_SETTINGS = [['admission', 'NATIVE_ADMISSION_AUDIENCE'], ['oci-shim', 'NATIVE_OCI_SHIM_AUDIENCE'],
  ['image-intake', 'NATIVE_IMAGE_INTAKE_AUDIENCE'], ['image-assembler', 'NATIVE_IMAGE_ASSEMBLER_AUDIENCE']];

export function readNativeDispatcherConfig(env = process.env) {
  if (env.FUNCTIONS_NATIVE_ALPHA !== 'true') return null;
  const read = name => (typeof env[name] === 'string' ? env[name].trim() : undefined);
  const config = { workerUrl: read('NATIVE_WORKER_URL'), identity: {
    tokenUrl: read('NATIVE_DISPATCHER_TOKEN_URL'), clientId: read('NATIVE_DISPATCHER_CLIENT_ID'),
    clientSecretFile: read('NATIVE_DISPATCHER_SECRET_FILE'), audience: read('NATIVE_WORKER_AUDIENCE'),
    // Deployment bindings of the admission and reserved OCI audiences, by role; all four are required.
    reservedAudiences: RESERVED_AUDIENCE_SETTINGS.map(([, setting]) => env[setting]?.trim() ?? '') } };
  if (![config.workerUrl, ...Object.values(config.identity).filter(v => !Array.isArray(v)), ...config.identity.reservedAudiences].every(Boolean) ||
      config.identity.reservedAudiences.includes(config.identity.audience)) fail('INVALID_DISPATCHER_CONFIGURATION');
  return config;
}

// Functions pools for named workspaces (non-production beta), mounted by the chart.
const POOL_FIELDS = ['tenantId', 'workspaceId', 'workerUrl', 'audience', 'poolProfile'];
export const MAX_WORKER_POOLS = 8;
const loadedPools = new WeakMap();

// The workspace the NATIVE_WORKER_URL pool serves, from the alpha ids file; null when unknown.
// Synchronous: it is also part of validating the pools file at start.
export function legacyWorkspace(env = process.env) {
  if (!env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE) return null;
  try {
    const { tenantId, workspaceId } = JSON.parse(readFileSync(env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, 'utf8'));
    return tenantId && workspaceId ? { tenantId, workspaceId } : null;
  } catch { return null; }
}

function parseWorkerPools(env) {
  const refuse = reason => { throw Object.assign(new Error(`INVALID_WORKER_POOLS: NATIVE_WORKER_POOLS_FILE ${reason}`), { code: 'INVALID_WORKER_POOLS' }); };
  let entries;
  try { entries = JSON.parse(readFileSync(env.NATIVE_WORKER_POOLS_FILE, 'utf8')); } catch { refuse('cannot be read as JSON'); }
  if (!Array.isArray(entries)) refuse('must hold a JSON array');
  if (entries.length > MAX_WORKER_POOLS) refuse(`lists more than ${MAX_WORKER_POOLS} pools`);
  const reserved = RESERVED_AUDIENCE_SETTINGS.map(([, setting]) => env[setting]?.trim()).filter(Boolean);
  const workspaces = new Set();
  const addresses = new Set();
  // The NATIVE_WORKER_URL pool already has its workspace and its address: no entry may take either.
  const legacyWorkspaceId = legacyWorkspace(env)?.workspaceId;
  let legacyAddress;
  try { legacyAddress = new URL(env.NATIVE_WORKER_URL?.trim()).href; } catch { /* no legacy pool */ }
  return entries.map((entry, index) => {
    const at = `entry ${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || !isDeepStrictEqual(Object.keys(entry).sort(), [...POOL_FIELDS].sort())
      || !POOL_FIELDS.every(field => typeof entry[field] === 'string' && entry[field] && entry[field].trim() === entry[field])) {
      refuse(`${at} must hold exactly the non-empty strings ${POOL_FIELDS.join(', ')}`);
    }
    let url;
    try { url = new URL(entry.workerUrl); } catch { refuse(`${at} workerUrl is not an address`); }
    const clusterInternal = /\.svc(\.cluster\.local)?$/.test(url.hostname);
    if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && clusterInternal))) {
      refuse(`${at} workerUrl must be HTTPS, or HTTP to a cluster-internal .svc host, without credentials`);
    }
    if (isForbiddenWorkerAudience(entry.audience) || reserved.includes(entry.audience)) refuse(`${at} audience is reserved`);
    // A pool serves exactly one workspace.
    if (workspaces.has(entry.workspaceId)) refuse(`${at} repeats a workspace`);
    if (addresses.has(url.href)) refuse(`${at} repeats a workerUrl`);
    if (entry.workspaceId === legacyWorkspaceId) refuse(`${at} repeats the workspace NATIVE_WORKER_URL serves`);
    if (url.href === legacyAddress) refuse(`${at} repeats NATIVE_WORKER_URL`);
    workspaces.add(entry.workspaceId);
    addresses.add(url.href);
    return Object.freeze({ ...entry });
  });
}

// null without a file (or with the alpha switch off: nothing is read). Loaded once per environment,
// at startup; a wrong file throws INVALID_WORKER_POOLS.
export function readNativeWorkerPools(env = process.env) {
  if (env.FUNCTIONS_NATIVE_ALPHA !== 'true' || !env.NATIVE_WORKER_POOLS_FILE) return null;
  if (!loadedPools.has(env)) loadedPools.set(env, parseWorkerPools(env));
  return loadedPools.get(env);
}

// Reads the iss claim of the issued JWT. Signature verification is the worker's
// job (v2); here the claim only guards against a token from an untrusted issuer.
export function tokenIssuer(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).iss; } catch { return undefined; }
}

// The deployment owns an External Secrets/OpenBao Secret mounted read-only here.
// Read for each token request so rotations take effect; never retain or log the secret.
async function requestDispatcherToken({ tokenUrl, clientId, clientSecretFile, audience, reservedAudiences = [], timeoutMs = 10000 }, fetchImpl, now = Date.now) {
  if (!clientId?.trim() || !audience?.trim() || !clientSecretFile?.startsWith('/') || isForbiddenWorkerAudience(audience) ||
      reservedAudiences.includes(audience)) fail('INVALID_DISPATCHER_CONFIGURATION');
  let endpoint;
  try { endpoint = new URL(tokenUrl); } catch { fail('INVALID_DISPATCHER_CONFIGURATION'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) fail('INVALID_DISPATCHER_CONFIGURATION');
  // v2: the issuer is the exact allow-listed realm URL, never a wildcard or a discovered value.
  const realm = endpoint.pathname.match(/^(\/(?:.*\/)?realms\/[^/]+)\/protocol\/openid-connect\/token$/);
  if (!realm || endpoint.search || endpoint.hash) fail('INVALID_DISPATCHER_CONFIGURATION');
  const trustedIssuer = endpoint.origin + realm[1];
  const secret = await readFile(clientSecretFile);
  const startedAt = now();
  try {
    if (!secret.toString('utf8').trim()) fail('INVALID_DISPATCHER_CONFIGURATION');
    let response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId,
          client_secret: secret.toString('utf8').trim(), audience }),
      });
    } catch (error) {
      if (error.name === 'TimeoutError') throw error;
      fail('DISPATCHER_TOKEN_UNAVAILABLE');
    }
    if (!response.ok) fail('DISPATCHER_TOKEN_UNAVAILABLE');
    const body = await response.json();
    if (body.token_type?.toLowerCase() !== 'bearer' || typeof body.access_token !== 'string' || !body.access_token ||
        !Number.isFinite(body.expires_in) || body.expires_in <= 0 || body.expires_in > 300) fail('INVALID_DISPATCHER_TOKEN');
    if (tokenIssuer(body.access_token) !== trustedIssuer) fail('INVALID_DISPATCHER_TOKEN');
    return { token: body.access_token, expiresIn: body.expires_in, startedAt };
  } finally { secret.fill(0); }
}

export async function acquireDispatcherToken(identity, fetchImpl = fetch) {
  return (await requestDispatcherToken(identity, fetchImpl)).token;
}

// Caches the token in memory until shortly before it expires (at most 20% of
// its lifetime or 30 s, whichever is smaller, kept as margin).
export function createDispatcherTokenSource(identity, fetchImpl = fetch, now = Date.now) {
  let cached = null;
  let pending = null;
  return async function dispatcherToken(refresh = false) {
    if (refresh) {
      // Let an in-flight renewal settle before bypassing its cached token.
      if (pending) await pending;
      cached = null;
    }
    if (cached && now() < cached.renewAt) return cached.token;
    pending ??= requestDispatcherToken(identity, fetchImpl, now).then(({ token, expiresIn, startedAt }) => {
      // Count the lifetime from the request start so slow issuer responses cannot extend it.
      cached = { token, renewAt: startedAt + (expiresIn - Math.min(30, expiresIn * 0.2)) * 1000 };
      return token;
    }).finally(() => { pending = null; });
    return pending;
  };
}

// Non-enumerable, so the recorded and public result shapes do not change.
const notDispatched = result => Object.defineProperty(result, 'notDispatched', { value: true });
// Sent, or possibly sent, and no answer came back.
const unanswered = result => Object.defineProperty(result, 'unanswered', { value: true });

// Only these owner revisions are interchangeable. Cache accepted versions per pool address,
// bounded independently of the lifetime or number of dispatcher instances.
const workerEngineVersions = ['49.0.5', '48.0.12'];
const acceptedWorkerEngines = new Map();
function rememberWorkerEngine(address, version) {
  acceptedWorkerEngines.delete(address);
  acceptedWorkerEngines.set(address, version);
  if (acceptedWorkerEngines.size > 64) acceptedWorkerEngines.delete(acceptedWorkerEngines.keys().next().value);
}

export function createNativeDispatcher({ workerUrl, identity, maxAttemptLifetimeMs = 300000, metricPool = 'default', fetchImpl = fetch, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), random = Math.random }) {
  if (!Number.isSafeInteger(maxAttemptLifetimeMs) || maxAttemptLifetimeMs < 60000) fail('INVALID_DISPATCHER_CONFIGURATION');
  const url = new URL(workerUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail('INVALID_WORKER_ADDRESS');
  const dispatcherToken = createDispatcherTokenSource(identity, fetchImpl, now);
  // The adapter has no cancel call; if one is added it must send this same bearer token.
  // startWithinMs: how long after this call an attempt may still be sent to the worker.
  // mayStart: asked before every attempt, once its token is there; false ends the call as not dispatched.
  const invokeNative = async function (snapshot, input, context, { startWithinMs = Infinity, mayStart } = {}) {
    const started = now();
    const startBy = started + startWithinMs;
    const retryUntil = Math.min(started + 30000, Date.parse(context.deadline), startBy);
    let engineRetryUntil = Infinity;
    let engineMismatch = false;
    let authRetryUntil = Infinity;
    let authFailure;
    let refreshToken = false;
    let delay = 100;
    let busy = { status: 503, code: 'busy', message: 'The worker has no free execution capacity.',
      detail: { reason: 'at_capacity' }, retryable: true };
    let busyLogs = [];
    let poolFull = false;
    let revisionStarting = false;
    const exhausted = () => engineMismatch ? notDispatched({ status: 'failure', outcome: 'refused', error: { kind: 'refused', type: 'NATIVE_WORKER_ENGINE_UNAVAILABLE', message: 'No worker accepted the engine version.' },
      class: 'retryable', result: { code: 'NATIVE_WORKER_ENGINE_UNAVAILABLE', retryable: true },
      logs: [], durationMs: now() - started, statusCode: 503 }) : authFailure ? { ...authFailure, durationMs: now() - started } : revisionStarting ? { revisionStarting: true } : notDispatched({ status: 'failure', ...nativeCallOutcome({ status: 'failure', result: busy }),
      class: 'retryable', workerStatus: 'failure', result: busy, logs: busyLogs, poolFull,
      durationMs: now() - started, statusCode: 503 });
    const pause = async () => {
      const until = Math.min(retryUntil, authRetryUntil, engineMismatch ? engineRetryUntil : Infinity);
      const remaining = until - now();
      if (remaining <= 0) return false;
      await sleep(Math.min(remaining, Math.min(1000, Math.floor(delay * (1 + random() * 0.2)))));
      delay = Math.min(1000, delay * 2);
      return now() < until;
    };
    const envelope = buildNativeDispatch(snapshot, input, context);
    const negotiateEngine = workerEngineVersions.includes(envelope.execute.projection.engine_version);
    if (negotiateEngine) envelope.execute.projection.engine_version = acceptedWorkerEngines.get(url.href) ?? envelope.execute.projection.engine_version;
    let token;
    let sent = false;
    // Everything that must not survive a worker that echoes its request.
    const tokens = new Set(envelope.execute.signed_credential ? [envelope.execute.signed_credential] : []);
    try {
      for (;;) {
        token = undefined;
        if (authFailure && now() >= Math.min(retryUntil, authRetryUntil)) return exhausted();
        token = await dispatcherToken(refreshToken);
        refreshToken = false;
        tokens.add(token);
        if ((engineMismatch && now() >= engineRetryUntil) || now() >= startBy || (delay > 100 && now() >= Math.min(retryUntil, authRetryUntil)) || (mayStart && !await mayStart())
          || (sent && now() >= Math.min(startBy, Date.parse(context.deadline)))
          || (engineMismatch && now() >= Math.min(engineRetryUntil, retryUntil))) return exhausted();
        // Allow the worker one second to report a deadline result, within the configured lifetime bound.
        let response;
        try {
          sent = true;
          response = await fetchImpl(url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(maxAttemptLifetimeMs,
            Math.max(60000, Date.parse(context.deadline) - now() + 1000))),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify(envelope.execute),
        });
          recordFunctionPoolResponse(metricPool, true);
        } catch (error) {
          recordFunctionPoolResponse(metricPool, false);
          poolFull = false;
          if (!['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code)) throw error;
          authFailure = undefined;
          authRetryUntil = Infinity;
          engineMismatch = false;
          revisionStarting = false;
          if (await pause()) continue;
          return exhausted();
        }
        // Protocol refusals carry identity too, even on non-2xx responses.
        const text = [...tokens].reduce((text, value) => text.split(value).join('[REDACTED]'), await response.text());
        let body;
        try { body = JSON.parse(text); } catch (error) {
          if (![401, 403].includes(response.status)) throw error;
        }
        // Authentication can be refused before the worker has a protocol request.
        // Never use this transport mapping for a purported protocol result.
        if ([401, 403].includes(response.status) && body?.type !== 'result') {
          engineMismatch = false;
          const reason = ['service_identity_denied', 'pool_scope_mismatch'].includes(body?.reason) ? body.reason : undefined;
          console.warn(JSON.stringify({ event: 'native_worker_auth_refused', pool: metricPool, status: response.status, ...(reason ? { reason } : {}) }));
          authFailure = { ...platformFailure('NATIVE_WORKER_AUTH_FAILED', `Native worker authentication failed (HTTP ${response.status}).`), result: { error: `runtime HTTP ${response.status}` },
            logs: [], durationMs: now() - started, statusCode: 502 };
          if (authRetryUntil === Infinity) authRetryUntil = now() + 10000;
          refreshToken = true;
          if (await pause()) continue;
          return exhausted();
        }
        authFailure = undefined;
        authRetryUntil = Infinity;
        const protocolResult = body?.type === 'result' ? validateNativeResult(body, envelope.execute) : undefined;
        const engineRefusal = protocolResult?.status === 'failure'
          && protocolResult.result.status === 400 && protocolResult.result.code === 'invalid_request'
          && protocolResult.result.detail?.reason === 'engine_version_mismatch';
        if (negotiateEngine && response.status === 400 && engineRefusal) {
          engineMismatch = true;
          poolFull = false;
          revisionStarting = false;
          // Keep the first refusal as the fixed negotiation window, even across other refusals.
          if (engineRetryUntil === Infinity) engineRetryUntil = now() + 10000;
          envelope.execute.projection.engine_version = workerEngineVersions.find(version => version !== envelope.execute.projection.engine_version);
          if (await pause()) continue;
          return exhausted();
        }
        engineMismatch = false;
        const isBusy = value => value?.status === 503 && value.code === 'busy'
          && value.detail?.reason === 'at_capacity' && value.retryable === true
          && typeof value.message === 'string';
        if (response.status === 503 && body?.type !== 'result' && refusalSchema(body) && isBusy(body)) {
          busy = body;
          poolFull = true;
          revisionStarting = false;
          if (await pause()) continue;
          return exhausted();
        }
        const result = protocolResult ?? validateNativeResult(body, envelope.execute);
        if (result.status === 'failure' && isBusy(result.result)) {
          busy = result.result;
          poolFull = true;
          busyLogs = result.logs;
          revisionStarting = false;
          if (await pause()) continue;
          return exhausted();
        }
        if (negotiateEngine && (result.status === 'success' || ['execution_failed', 'timeout'].includes(result.result.code))) rememberWorkerEngine(url.href, envelope.execute.projection.engine_version);
        if (result.status === 'failure' && result.result.code === 'execution_failed'
          && result.result.detail.reason === 'artifact_unavailable') {
          revisionStarting = true;
          if (await pause()) continue;
          return exhausted();
        }
        // No guest code ran. The worker's own text and log lines are not passed on.
        if (result.status === 'failure' && result.result.code === 'SECRET_UNAVAILABLE') {
          const failure = { status: 503, code: 'SECRET_UNAVAILABLE', message: SECRET_UNAVAILABLE_MESSAGE,
            detail: { reason: 'secret_unavailable' }, retryable: true };
          return { status: 'failure', result: failure, logs: [], ...nativeCallOutcome({ status: 'failure', result: failure }),
            class: 'retryable', workerStatus: 'failure', durationMs: now() - started, statusCode: 503 };
        }
        // The worker's failure message is fixed text: the handler's own message is only in its
        // "handler error: " log line. The worker writes it after the guest's lines, so the last one is its own.
        const handlerFailed = result.status === 'failure' && result.result.code === 'execution_failed'
          && result.result.detail.reason === 'handler_failed';
        const httpCode = handlerFailed
          && /^handler error: (?:RuntimeError: |Error: )?(HTTP_(?:DENIED|TIMEOUT|LIMIT|FAILED))(?=:|$)/
            .exec(result.logs.findLast(line => line.startsWith('handler error: ')) ?? '')?.[1];
        const outcome = nativeCallOutcome(result);
        if (httpCode) outcome.error.type = httpCode;
        const output = result.status === 'success' ? (result.result.body ?? {})
          : handlerFailed ? { error: result.result.message } : result.result;
        return { status: result.status, result: output, logs: result.logs, ...outcome, workerStatus: result.status,
          durationMs: now() - started, statusCode: result.status === 'success' ? 200 : 502,
        };
      }
    } catch (error) {
      if (error.code === 'DISPATCHER_TOKEN_UNAVAILABLE') {
        return notDispatched({ ...platformFailure('DISPATCHER_TOKEN_UNAVAILABLE'), class: 'retryable',
          result: { error: 'DISPATCHER_TOKEN_UNAVAILABLE', retryable: true },
          logs: [], durationMs: now() - started, statusCode: 503 });
      }
      const code = ['INVALID_DISPATCHER_CONFIGURATION', 'INVALID_DISPATCHER_TOKEN', 'INVALID_WORKER_RESULT', 'WORKER_IDENTITY_MISMATCH'].includes(error.code) ? error.code : 'NATIVE_DISPATCH_FAILED';
      const failure = { ...platformFailure(code), result: { error: code },
        logs: [], durationMs: now() - started, statusCode: error.name === 'TimeoutError' ? 504 : 502 };
      // A timeout or transport failure while acquiring the token: the worker was never called.
      // A refused configuration or issued token is not transient and is not marked.
      // With a token in hand the envelope may have reached the worker, and an answer that cannot be trusted is none.
      return token === undefined && !['INVALID_DISPATCHER_CONFIGURATION', 'INVALID_DISPATCHER_TOKEN'].includes(error.code)
        ? notDispatched(failure) : ['NATIVE_DISPATCH_FAILED', 'INVALID_WORKER_RESULT', 'WORKER_IDENTITY_MISMATCH'].includes(code)
          ? unanswered(failure) : failure;
    }
  };
  return async (snapshot, input, context, options) => {
    const started = now();
    let result;
    try {
      result = await invokeNative(snapshot, input, context, options);
      return result;
    } finally { if (options?.recordCall !== false) recordFunctionCall(result, (now() - started) / 1000); }
  };
}

// Returns null (nothing read, nothing created) while the alpha switch is off.
// pool is a listed Functions pool; without one the call goes to NATIVE_WORKER_URL.
export function createNativeDispatcherFromEnv(env = process.env, options = {}, pool) {
  const config = readNativeDispatcherConfig(env);
  const slot = pool ? readNativeWorkerPools(env)?.findIndex(entry => entry.workerUrl === pool.workerUrl && entry.audience === pool.audience) : -1;
  return config && createNativeDispatcher({ ...config,
    ...(pool ? { metricPool: slot >= 0 ? `pool_${slot + 1}` : 'other', workerUrl: pool.workerUrl, identity: { ...config.identity, audience: pool.audience } } : {}), ...(env.NATIVE_EXECUTION_MAX_LIFETIME_SECONDS !== undefined
    ? { maxAttemptLifetimeMs: Number(env.NATIVE_EXECUTION_MAX_LIFETIME_SECONDS) * 1000 } : {}), ...options });
}
