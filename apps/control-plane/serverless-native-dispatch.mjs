// Standalone native dispatch boundary. Production invocation does not import it.
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';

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
const fail = code => { throw Object.assign(new Error(code), { code }); };

// Claims are verified execution authorization supplied by the future caller,
// never claims decoded from the dispatcher service token.
export function buildNativeDispatch(snapshot, input, context) {
  const { revision, projection } = structuredClone(snapshot);
  const { credential, activation_id, attempt_id, attempt_number = 1, deadline, invocation } = structuredClone(context);
  if (!Number.isSafeInteger(snapshot.selection_generation) || snapshot.selection_generation < 0) fail('INVALID_PINNED_SNAPSHOT');
  if (projection.revision !== revision.revision_id || projection.runtime_mode !== revision.runtime_mode ||
      credential.revision !== revision.revision_id || credential.tenant !== revision.tenant_id ||
      credential.workspace !== revision.workspace_id || credential.activation !== activation_id || credential.attempt !== attempt_id) fail('INVALID_DISPATCH_IDENTITY');
  const execute = {
    version: '1', type: 'execute', activation_id, attempt_id, attempt_number, deadline, invocation,
    credential, projection, params: { __ow_path: '/', ...structuredClone(input.parameters ?? {}) },
    execution_kind: 'http', admitted_revision: revision.revision_id, workspace: revision.workspace_id,
  };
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

// The deployment owns an External Secrets/OpenBao Secret mounted read-only here.
// Read for each call so rotations take effect; never retain or log the secret.
export async function acquireDispatcherToken({ tokenUrl, clientId, clientSecretFile, audience, timeoutMs = 10000 }, fetchImpl = fetch) {
  const endpoint = new URL(tokenUrl);
  if (!clientId || !audience || !clientSecretFile?.startsWith('/') || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) fail('INVALID_DISPATCHER_CONFIGURATION');
  const secret = await readFile(clientSecretFile);
  try {
    if (!secret.toString('utf8').trim()) fail('INVALID_DISPATCHER_CONFIGURATION');
    const response = await fetchImpl(tokenUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId,
        client_secret: secret.toString('utf8').trim(), audience }),
    });
    if (!response.ok) fail('DISPATCHER_TOKEN_UNAVAILABLE');
    const body = await response.json();
    if (body.token_type?.toLowerCase() !== 'bearer' || typeof body.access_token !== 'string' || !body.access_token ||
        !Number.isFinite(body.expires_in) || body.expires_in <= 0 || body.expires_in > 300) fail('INVALID_DISPATCHER_TOKEN');
    return body.access_token;
  } finally { secret.fill(0); }
}

export function createNativeDispatcher({ workerUrl, identity, timeoutMs = 60000, fetchImpl = fetch }) {
  const url = new URL(workerUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail('INVALID_WORKER_ADDRESS');
  return async function invokeNative(snapshot, input, context) {
    const started = Date.now();
    const envelope = buildNativeDispatch(snapshot, input, context);
    try {
      const token = await acquireDispatcherToken(identity, fetchImpl);
      const response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(envelope.execute),
      });
      // Protocol refusals carry identity too, even on non-2xx responses.
      const body = JSON.parse((await response.text()).split(token).join('[REDACTED]'));
      // Authentication can be refused before the worker has a protocol request.
      // Never use this transport mapping for a purported protocol result.
      if ([401, 403].includes(response.status) && body?.type !== 'result') {
        return { status: 'failure', result: { error: `runtime HTTP ${response.status}` },
          logs: [], durationMs: Date.now() - started, statusCode: 502 };
      }
      const result = validateNativeResult(body, envelope.execute);
      const output = result.status === 'success' ? (result.result.body ?? {})
        : result.result.code === 'execution_failed' && result.result.detail.reason === 'handler_failed'
          ? { error: result.result.message } : result.result;
      return { status: result.status, result: output, logs: result.logs,
        durationMs: Date.now() - started, statusCode: result.status === 'success' ? 200 : 502,
      };
    } catch (error) {
      return { status: 'failure', result: { error: ['INVALID_DISPATCHER_CONFIGURATION', 'DISPATCHER_TOKEN_UNAVAILABLE', 'INVALID_DISPATCHER_TOKEN',
        'INVALID_WORKER_RESULT', 'WORKER_IDENTITY_MISMATCH'].includes(error.code) ? error.code : 'NATIVE_DISPATCH_FAILED' },
        logs: [], durationMs: Date.now() - started, statusCode: error.name === 'TimeoutError' ? 504 : 502 };
    }
  };
}
