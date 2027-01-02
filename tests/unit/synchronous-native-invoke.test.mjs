import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import { buildNativeDispatch } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { fnFlowInvoke } from '../../apps/control-plane/flow-function-invoke.mjs';
import { pinSynchronousInvoke, invokeRefusal, readNativeWorkerPools } from '../../apps/control-plane/synchronous-native-invoke.mjs';
import { compileSchema } from '../contracts/functions-api/support.mjs';
import { nativeFixture, workerResult, workerEngineRefusal, tokenResponse, identity } from '../support/native-dispatch-fixture.mjs';

import { auditEventForRoute, recordRouteAudit } from '../../apps/control-plane/audit-writer.mjs';

const contract = YAML.parse(readFileSync(new URL('../../docs/contracts/serverless/functions-api/openapi.v1.5.yaml', import.meta.url), 'utf8'));
const refusalResponses = contract.paths['/v1/functions/actions/{resourceId}/invocations'].post.responses;
const validateError = body => compileSchema(contract,
  (refusalResponses[body.status] ?? refusalResponses.default).content['application/json'].schema)(body);

function fixture(t, changes = {}) {
  const { snapshot } = nativeFixture();
  const record = { ...snapshot.revision, ...changes.scope, artifact_digest: snapshot.projection.artifact_digest };
  const projection = snapshot.projection;
  const manifest = { manifestVersion: '1', artifactDigest: record.artifact_digest,
    languageProfile: projection.language_profile, engineVersion: projection.engine_version,
    wasiVersion: projection.wasi_version, interfaceVersion: projection.interface_version,
    imports: [], grants: [], budgets: { fuel: 1000, memoryBytes: 65536, timeoutMs: 1000, maxHostCalls: 10 },
    effectiveConfiguration: {}, provenance: { ref: 'artifact://provenance', digest: record.artifact_digest },
    sbom: { ref: 'artifact://sbom', digest: record.artifact_digest } };
  const row = { resource_id: record.function_id, tenant_id: record.tenant_id,
    workspace_id: record.workspace_id, ksvc_name: 'fixture', timeout_ms: 1000 };
  const calls = { knative: [], worker: [], activations: [], queries: [], urls: [], audiences: [], readiness: 0, tokens: 0 };
  const state = { selection: { backend: 'native', generation: 7, target_mode: 'wasm' }, active: record.revision_id };
  const query = async (sql, args) => {
    calls.queries.push([sql, args]);
    if (sql.includes('FROM function_backend_selections')) {
      if (changes.selectionFailure) throw new Error('Unavailable');
      return { rows: state.selection ? [state.selection] : [] };
    }
    if (sql.includes('FROM function_route_generations')) {
      assert.deepEqual(args, [record.tenant_id, record.workspace_id, record.function_id]);
      return { rows: changes.missingActive ? [] : [{ generation: 2, targets: [{ revision_id: state.active, weight: 100 }] }] };
    }
    if (sql.includes('FROM function_revisions')) {
      assert.deepEqual(args.slice(0, 3), [row.tenant_id, row.workspace_id, row.resource_id]);
      assert.equal(args[3], record.revision_id);
      if (changes.missingRevision) return { rows: [] };
      if (changes.crossScope) return { rows: [{ record: { ...record, [changes.crossScope]: 'foreign' }, runtime_manifest: manifest }] };
      return { rows: [{ record, runtime_manifest: changes.missingManifest ? null : manifest }] };
    }
    return { rows: [] };
  };
  const { privateKey } = generateKeyPairSync('ed25519');
  const env = { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
    FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: row.resource_id, NATIVE_WORKER_URL: 'http://worker/execute',
    NATIVE_DISPATCHER_TOKEN_URL: identity.tokenUrl, NATIVE_DISPATCHER_CLIENT_ID: identity.clientId,
    NATIVE_DISPATCHER_SECRET_FILE: identity.clientSecretFile, NATIVE_WORKER_AUDIENCE: identity.audience,
    NATIVE_ADMISSION_AUDIENCE: 'urn:admission', NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim',
    NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler',
    NATIVE_EXECUTION_KEY_ID: 'test-key', NATIVE_EXECUTION_KEY_PATH: '/unused/test-key',
    NATIVE_EXECUTION_POOL_PROFILE: 'test-pool', NATIVE_EXECUTION_MAX_LIFETIME_SECONDS: '60' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === identity.tokenUrl) { calls.tokens++; calls.audiences.push(options.body.get('audience')); return tokenResponse(); }
    const request = JSON.parse(options.body);
    calls.urls.push(String(url));
    calls.worker.push(request);
    assert.match(options.headers.authorization, /^Bearer /);
    const result = workerResult(request, { statusCode: 200, body: { answer: 42 } });
    result.logs = ['before call'];
    if (changes.workerFailure) Object.assign(result, { status: 'failure', class: changes.workerFailure.class ?? 'non_retryable', result: changes.workerFailure.result });
    if (changes.artifactUnavailable) Object.assign(result, { status: 'failure', class: 'non_retryable',
      result: { status: 500, code: 'execution_failed', message: 'Component not loaded',
        detail: { reason: 'artifact_unavailable' }, retryable: false } });
    return Response.json(result);
  });
  const ctx = { env, pool: { query, connect: async () => ({ query, release() {} }) },
    identity: { tenantId: row.tenant_id, workspaceId: row.workspace_id, workspaceIds: [row.workspace_id],
      sub: 'developer', roles: ['workspace_owner'] },
    params: { actionId: row.resource_id }, body: { parameters: { answer: 21 } },
    nativeExecutionKeySource: { getSigningKey: async () => {
      if (changes.beforeDispatch) changes.beforeDispatch(state);
      return { kid: 'test-key', key: privateKey };
    } },
    knativeRuntime: { functionsEnabled: true, status: () => ({}), canServeWorkloads: () => true },
    waitKsvcReady: async () => { calls.readiness++; return true; },
    invokeKnative: async (...args) => { calls.knative.push(args); return { status: 'success', result: { answer: 42 }, logs: [], statusCode: 200, durationMs: 1 }; },
    store: { getFnAction: async () => row, insertFnActivation: async (_pool, activation, action) => {
      assert.equal(action, row);
      calls.activations.push(activation);
    } } };
  return { ctx, row, calls, state, record, manifest };
}

test('synchronous native invoke pins identity, mode and generation once and records one activation', async t => {
  const f = fixture(t, { beforeDispatch(state) {
    state.selection = { backend: 'knative', generation: 8, target_mode: 'wasm' };
    state.active = 'new-revision';
  } });
  const accepted = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(accepted.statusCode, 202);
  assert.equal(accepted.body.status, 'completed');
  assert.equal(f.calls.worker.length, 1);
  assert.equal(f.calls.knative.length, 0);
  assert.equal(f.calls.readiness, 0);
  const request = f.calls.worker[0];
  assert.equal(request.admitted_revision, f.record.revision_id);
  assert.equal(request.projection.revision, f.record.revision_id);
  assert.equal(request.projection.runtime_mode, 'wasm');
  assert.equal(request.credential.activation, accepted.body.invocationId);
  assert.equal(request.activation_id, accepted.body.invocationId);
  assert.equal(f.calls.activations.length, 1);
  assert.equal(f.calls.activations[0].activationId, accepted.body.invocationId);
  assert.equal(f.calls.activations[0].backend, 'native');
  assert.deepEqual(f.calls.activations[0].result, { answer: 42 });
  for (const table of ['function_backend_selections', 'function_route_generations']) {
    assert.equal(f.calls.queries.filter(([sql]) => sql.includes(`FROM ${table}`)).length, 1);
  }
  // The immutable record supplies admission mode; the imported reader consumes
  // runtime metadata for that same already pinned ID, without resolving again.
  assert.equal(f.calls.queries.filter(([sql]) => sql.includes('FROM function_revisions')).length, 2);
});

test('acceptance returns an owned snapshot with the selected generation', async t => {
  const f = fixture(t);
  const pinned = await pinSynchronousInvoke(f.ctx, f.row);
  f.state.selection.generation = 8;
  f.record.runtime_mode = 'oci';
  f.manifest.engineVersion = 'changed';
  const context = nativeFixture().context;
  const envelope = buildNativeDispatch(pinned.snapshot, { parameters: {} }, context);
  const root = new URL('../../', import.meta.url);
  const read = path => JSON.parse(readFileSync(new URL(path, root)));
  const ajv = new Ajv2020({ strict: false });
  ajv.addFormat('date-time', value => Number.isFinite(Date.parse(value)));
  for (const file of read('docs/contracts/worker-execution-api.manifest.json').files.filter(file => file.schema_id)) ajv.addSchema(read(file.path));
  ajv.addSchema(read('docs/contracts/serverless/revision-record/revision-record.v1.schema.json'));
  const internal = ajv.compile(read('docs/contracts/serverless/dispatch-envelope/dispatch-envelope.v1.schema.json'));
  const upstream = ajv.getSchema('urn:falcone:contracts:worker-execution-api:1:execute');
  assert.equal(internal(envelope), true, JSON.stringify(internal.errors));
  assert.equal(upstream(envelope.execute), true, JSON.stringify(upstream.errors));
  assert.equal(envelope.revision.revision_id, envelope.execute.admitted_revision);
  assert.equal(envelope.revision.revision_id, envelope.execute.projection.revision);
  assert.equal(envelope.revision.runtime_mode, envelope.execute.projection.runtime_mode);
  assert.equal(pinned.snapshot.selection_generation, 7);
  assert.equal(pinned.snapshot.revision.runtime_mode, 'wasm');
  assert.equal(pinned.snapshot.projection.engine_version, 'fixture-engine');
});

test('legacy absent mode is mapped by the imported reader and executes as wasm', async t => {
  const f = fixture(t);
  delete f.record.runtime_mode;
  assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).statusCode, 202);
  assert.equal(f.calls.worker[0].projection.runtime_mode, 'wasm');
});

for (const mode of ['oci', 'unknown', null, '']) {
  test(`native selection refuses mode ${String(mode)} before any adapter call`, async t => {
    const f = fixture(t);
    f.record.runtime_mode = mode;
    const response = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(response.body.code, 'GW_OCI_NOT_AUTHORIZED');
    assert.equal(response.body.retryable, false);
    assert.equal(validateError(response.body), true, JSON.stringify(validateError.errors));
    assert.equal(f.calls.worker.length + f.calls.knative.length + f.calls.readiness + f.calls.tokens + f.calls.activations.length, 0);
  });
}

test('OCI without a Wasm runtime manifest still receives the contracted mode refusal', async t => {
  const f = fixture(t, { missingManifest: true });
  f.record.runtime_mode = 'oci';
  const response = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(response.body.code, 'GW_OCI_NOT_AUTHORIZED');
  assert.equal(response.body.retryable, false);
  assert.equal(validateError(response.body), true);
  assert.equal(f.calls.worker.length + f.calls.knative.length + f.calls.tokens + f.calls.activations.length, 0);
});

for (const changes of [{ missingActive: true }, { missingRevision: true },
  { crossScope: 'tenant_id' }, { crossScope: 'workspace_id' }, { crossScope: 'function_id' }, { selectionFailure: true }]) {
  test(`synchronous refusal fails closed for ${JSON.stringify(changes)}`, async t => {
    const f = fixture(t, changes);
    const response = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(response.body.code, changes.selectionFailure ? 'GW_ADMISSION_UNAVAILABLE' : changes.missingActive ? 'FUNCTION_NOT_BUILT' : 'GW_REVISION_UNAVAILABLE');
    assert.equal(validateError(response.body), true, JSON.stringify(validateError.errors));
    assert.equal(f.calls.worker.length + f.calls.knative.length + f.calls.readiness + f.calls.tokens + f.calls.activations.length, 0);
  });
}

for (const selection of [null, { backend: 'knative', generation: 9, target_mode: 'wasm' }]) {
  test(`non-native selection preserves the Knative call and envelope: ${JSON.stringify(selection)}`, async t => {
    const f = fixture(t);
    f.state.selection = selection;
    const result = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(result.statusCode, 202);
    assert.equal(result.body.status, 'completed');
    assert.equal(f.calls.worker.length, 0);
    assert.equal(f.calls.knative.length, 1);
    assert.deepEqual(f.calls.knative[0].slice(0, 2), ['fixture.falcone.svc.cluster.local', { answer: 21 }]);
    assert.equal(f.calls.activations[0].backend, 'knative');
    assert.equal(f.calls.queries.filter(([sql]) => sql.includes('function_revisions')).length, 0);
  });
}

test('alpha off reads no selection, revision, dispatcher or execution settings', async t => {
  const f = fixture(t, { selectionFailure: true });
  f.ctx.env = new Proxy({ FUNCTIONS_NATIVE_ALPHA: 'false' }, { get(target, key) {
    assert.equal(key, 'FUNCTIONS_NATIVE_ALPHA');
    return target[key];
  } });
  const result = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(result.statusCode, 202);
  assert.equal(f.calls.queries.length + f.calls.worker.length, 0);
  assert.equal(f.calls.knative.length, 1);
  assert.equal(Object.hasOwn(f.calls.activations[0], 'backend'), false);
});

test('native invocation does not depend on Knative availability or a Knative service', async t => {
  const f = fixture(t);
  f.row.ksvc_name = null;
  f.ctx.knativeRuntime.canServeWorkloads = () => false;
  const result = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(result.body.status, 'completed');
  assert.equal(f.calls.worker.length, 1);
  assert.equal(f.calls.readiness + f.calls.knative.length, 0);
});

test('a Knative attempt stays on its pinned adapter after a native selection change', async t => {
  const f = fixture(t);
  f.state.selection = { backend: 'knative', generation: 7, target_mode: 'wasm' };
  f.ctx.waitKsvcReady = async () => {
    f.state.selection = { backend: 'native', generation: 8, target_mode: 'wasm' };
    return true;
  };
  const result = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(result.body.status, 'completed');
  assert.equal(f.calls.knative.length, 1);
  assert.equal(f.calls.worker.length + f.calls.tokens, 0);
  assert.equal(f.calls.activations[0].backend, 'knative');
});

test('worker failure makes one attempt with no retry or Knative fallback', async t => {
  const f = fixture(t);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url) === identity.tokenUrl) return tokenResponse();
    requests++;
    throw new Error('Worker unavailable');
  });
  const result = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(result.body.status, 'failed');
  assert.equal(requests, 1);
  assert.equal(f.calls.knative.length + f.calls.readiness, 0);
  assert.equal(f.calls.activations.length, 1);
  assert.equal(f.calls.activations[0].backend, 'native');
});

test('dispatcher issuer failure retains the merged retryable 503 result without scheduling retries', async t => {
  const f = fixture(t);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return new Response('', { status: 503 }); });
  const result = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(result.body.status, 'failed');
  assert.equal(requests, 1);
  assert.equal(f.calls.knative.length + f.calls.worker.length, 0);
  assert.equal(f.calls.activations[0].statusCode, 503);
  assert.deepEqual(f.calls.activations[0].result, { error: 'DISPATCHER_TOKEN_UNAVAILABLE', retryable: true });
});

for (const setting of ['NATIVE_WORKER_URL', 'NATIVE_EXECUTION_KEY_ID', 'NATIVE_EXECUTION_KEY_PATH',
  'NATIVE_EXECUTION_POOL_PROFILE', 'NATIVE_EXECUTION_MAX_LIFETIME_SECONDS']) {
  test(`missing host configuration ${setting} refuses before transport`, async t => {
    const f = fixture(t);
    delete f.ctx.env[setting];
    const result = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(result.body.code, 'GW_ADMISSION_UNAVAILABLE');
    assert.equal(validateError(result.body), true);
    assert.equal(f.calls.knative.length + f.calls.worker.length + f.calls.tokens + f.calls.activations.length, 0);
  });
}

test('request fields cannot replace verified scope, pinned identity or selection', async t => {
  const f = fixture(t);
  f.ctx.body = { parameters: { answer: 21 }, tenantId: 'foreign', workspaceId: 'foreign',
    revision_id: 'foreign', backend: 'knative', selection_generation: 99,
    credential: { tenant: 'foreign' }, runtime_mode: 'oci' };
  const result = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(result.body.status, 'completed');
  const request = f.calls.worker[0];
  assert.equal(request.credential.tenant, f.row.tenant_id);
  assert.equal(request.credential.workspace, f.row.workspace_id);
  assert.equal(request.credential.revision, f.record.revision_id);
  assert.equal(request.projection.runtime_mode, 'wasm');
  assert.deepEqual(request.params, { __ow_path: '/', answer: 21 });
});

const spoofed = { 'content-type': 'application/json', 'X-Falcone-Principal': 'forged', 'x-falcone-roles': 'superadmin' };

// Turns the fixture context into a signed flow-run invocation of its Function.
async function asFlowStep(t, f, params) {
  const keys = generateKeyPairSync('ed25519');
  const directory = await mkdtemp(join(tmpdir(), 'flow-native-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'public.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }));
  Object.assign(f.ctx.env, { FLOW_FUNCTIONS_ISSUER: 'issuer', FLOW_FUNCTIONS_AUDIENCE: 'audience',
    FLOW_FUNCTIONS_CALLER: 'worker', FLOW_FUNCTIONS_KEY_ID: 'kid', FLOW_FUNCTIONS_PUBLIC_KEY_FILE: join(directory, 'public.pem') });
  const rawBody = Buffer.from(JSON.stringify({ operationId: 'op', attemptId: 'attempt', actionId: f.row.resource_id,
    params }));
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: 'kid' })}.${encode({ iss: 'issuer', aud: 'audience', sub: 'worker',
    tenantId: f.row.tenant_id, workspaceId: f.row.workspace_id, runId: 'run-a', iat, nbf: iat, exp: iat + 60, jti: 'jti',
    bodySha256: createHash('sha256').update(rawBody).digest('hex') })}`;
  const query = f.ctx.pool.query;
  f.ctx.pool.query = async (sql, args) => sql.includes('JOIN public.flow_execution_credentials')
    ? { rows: [{ flow_id: 'flow-a' }] } : query(sql, args);
  Object.assign(f.ctx, { identity: null, params: { runId: 'run-a' }, rawBody,
    req: { headers: { authorization: `Bearer ${unsigned}.${sign(null, Buffer.from(unsigned), keys.privateKey).toString('base64url')}` } } });
}

test('a native Function called by a flow step receives the caller the control plane decided', async t => {
  const f = fixture(t);
  await asFlowStep(t, f, { answer: 21, __ow_headers: spoofed });
  const answer = await fnFlowInvoke(f.ctx);
  assert.equal(answer.body.status, 'success', JSON.stringify(answer.body));
  const flow = { flowId: 'flow-a', runId: 'run-a', operationId: 'op', attemptId: 'attempt' };
  assert.deepEqual(f.calls.activations[0].payload, { flow });
  assert.deepEqual(f.calls.activations[0].callMetadata.caller, { kind: 'flow_run', id: 'run-a', ...flow });
  assert.equal(f.calls.activations[0].callMetadata.revisionId, f.record.revision_id);
  assert.deepEqual(f.calls.activations[0].logs, ['before call']);
  assert.deepEqual(f.calls.worker[0].params, { __ow_path: '/', answer: 21, __ow_headers: {
    'content-type': 'application/json', 'x-falcone-tenant-id': f.row.tenant_id,
    'x-falcone-workspace-id': f.row.workspace_id, 'x-falcone-principal': 'flow:flow-a',
    'x-falcone-actor-type': 'service_account', 'x-falcone-roles': 'workspace_service_account',
  } });
});

for (const stalled of ['request', 'response body']) {
  test(`a flow step whose dispatcher token ${stalled} times out is refused as retryable, not as a Function timeout`, async t => {
    const f = fixture(t);
    await asFlowStep(t, f, {});
    // Shorten the issuer deadline; the stalled issuer below ends only when its signal aborts.
    t.mock.method(AbortSignal, 'timeout', () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), 10);
      return controller.signal;
    });
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
      assert.equal(String(url), identity.tokenUrl);
      requests++;
      const expired = () => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      return stalled === 'request' ? expired() : { ok: true, json: expired };
    });
    const answer = await fnFlowInvoke(f.ctx);
    assert.equal(answer.statusCode, 503);
    assert.deepEqual(answer.body, { code: 'GW_ADMISSION_UNAVAILABLE', message: 'Activation admission is unavailable.', retryable: true });
    assert.equal(requests, 1);
    assert.deepEqual(f.calls.activations[0].result, { error: 'NATIVE_DISPATCH_FAILED' });
  });
}

test('public native parameters cannot supply caller identity headers', async t => {
  const f = fixture(t);
  f.ctx.body = { parameters: { __ow_headers: spoofed } };
  assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).body.status, 'completed');
  assert.deepEqual(f.calls.worker[0].params.__ow_headers, { 'content-type': 'application/json' });
});

for (const foreignScope of ['tenant', 'workspace']) {
  test(`invoke authorization refuses a foreign ${foreignScope} before selection or transport`, async t => {
    const f = fixture(t);
    if (foreignScope === 'tenant') f.ctx.identity.tenantId = 'foreign';
    else {
      f.ctx.identity.workspaceId = 'foreign';
      f.ctx.identity.workspaceIds = ['foreign'];
    }
    const result = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(result.statusCode, 404);
    assert.equal(f.calls.queries.length + f.calls.knative.length + f.calls.worker.length + f.calls.tokens, 0);
  });
}

for (const value of ['production', undefined]) {
  test(`native selection refuses installation scope ${String(value)}`, async t => {
    const f = fixture(t);
    f.ctx.env.FUNCTIONS_INSTALLATION_SCOPE = value;
    const result = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(result.body.code, 'GW_OCI_NOT_AUTHORIZED');
    assert.equal(result.body.retryable, false);
    assert.equal(f.calls.knative.length + f.calls.worker.length + f.calls.tokens, 0);
  });
}


test('synchronous native admission rereads the ids allow-list without a restart', async t => {
  const f = fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'invoke-ids-'));
  f.ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE = join(dir, 'ids.json');
  f.ctx.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = '';
  try {
    const refused = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.notEqual(refused.statusCode, 202);
    await writeFile(f.ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, JSON.stringify({ allowList: [f.row.resource_id] }));
    assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).statusCode, 202);
    await writeFile(f.ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, '{}');
    assert.notEqual((await FN_HANDLERS.fnInvoke(f.ctx)).statusCode, 202);
    assert.equal(f.calls.worker.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test('Revision refusal records trusted scope and a closed audit code without changing the public response', async t => {
  const f = fixture(t);
  f.state.selection = null;
  f.row.ksvc_name = null;
  f.row.runtime = 'python:3.12';
  f.ctx.env.ALPHA_PROOF_SCOPE = 'falcone-staging';
  f.ctx.identity = { ...f.ctx.identity, sub: 'invoker-sub', isServiceAccount: true,
    clientId: `sa-alpha-proof-invoker-${f.row.workspace_id}` };
  f.ctx.body = { tenantId: 'spoofed', workspaceId: 'spoofed', resourceId: 'spoofed', code: 'spoofed' };
  const result = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(result.statusCode, 404);
  const { requestId, correlationId, timestamp, ...body } = result.body;
  assert.ok(requestId && correlationId && timestamp);
  assert.deepEqual(body, { status: 404, code: 'GW_REVISION_UNAVAILABLE',
    message: 'The selected function revision is unavailable.', detail: { reason: 'revision_unavailable' }, retryable: false,
    resource: { type: 'function_action', id: f.row.resource_id,
      path: `/v1/functions/actions/${f.row.resource_id}/invocations` } });
  assert.equal(validateError(result.body), true);
  assert.deepEqual(result.auditScope, { tenantId: f.row.tenant_id, workspaceId: f.row.workspace_id, resourceId: f.row.resource_id });
  const route = { method: 'POST', path: '/v1/functions/actions/{actionId}/invocations', audit: 'workspace.function.invoke' };
  const rows = [];
  const db = { query: async (sql, values) => {
    if (!sql.includes('INSERT INTO plan_audit_events')) return { rows: [] };
    const row = { tenant_id: values[3], actor_id: values[2], action_type: values[1], new_state: JSON.parse(values[5]) };
    rows.push(row);
    return { rows: [row] };
  } };
  await recordRouteAudit(db, route, f.ctx, result, 'correlation');
  assert.deepEqual(rows[0], { tenant_id: f.row.tenant_id, actor_id: 'invoker-sub', action_type: 'workspace.function.invoke',
    new_state: { method: 'POST', path: route.path, status: 404, workspaceId: f.row.workspace_id,
      resourceId: f.row.resource_id, serviceAccountClientId: f.ctx.identity.clientId, code: 'GW_REVISION_UNAVAILABLE' } });
  f.ctx.store.getFnAction = async () => null;
  const invisible = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.deepEqual(invisible, { statusCode: 404, body: { code: 'ACTION_NOT_FOUND', message: `action ${f.row.resource_id} not found` } });
  await recordRouteAudit(db, route, f.ctx, invisible, 'correlation-2');
  assert.equal(rows[1].new_state.code, 'ACTION_NOT_FOUND');
  assert.equal(rows[1].new_state.resourceId, f.row.resource_id);
  assert.equal(rows[1].new_state.status, 404);
  assert.equal(f.calls.worker.length + f.calls.knative.length + f.calls.readiness, 0);
  assert.equal(f.calls.activations[0].status, 'refused');
  assert.doesNotMatch(JSON.stringify(rows), /spoofed/);
  for (const [kind, code] of [['unbuilt', 'FUNCTION_NOT_BUILT'], ['revision', 'GW_REVISION_UNAVAILABLE'], ['mode', 'GW_OCI_NOT_AUTHORIZED'], ['admission', 'GW_ADMISSION_UNAVAILABLE']]) {
    const event = auditEventForRoute(route, f.ctx, invokeRefusal(f.ctx, f.row, kind));
    assert.equal(event.newState.code, code);
  }
  assert.equal(auditEventForRoute(route, f.ctx, { ...result, auditRefusalCode: 'UNTRUSTED_BODY' }).newState.code, undefined);
});

for (const maximumSeconds of [60, 180]) {
  test(`native attempt uses the component budget bounded by ${maximumSeconds} seconds`, async t => {
    const f = fixture(t);
    f.manifest.budgets.timeoutMs = 120000;
    f.ctx.env.NATIVE_EXECUTION_MAX_LIFETIME_SECONDS = String(maximumSeconds);
    const started = Date.now();
    t.mock.method(Date, 'now', () => started);
    assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).body.status, 'completed');
    assert.equal(Date.parse(f.calls.worker[0].deadline), started + Math.min(120000, maximumSeconds * 1000));
  });
}

for (const [kind, workerFailure] of [
  ['success', null],
  ['user', { result: { status: 500, code: 'execution_failed', message: 'ValueError: broken', detail: { reason: 'handler_failed' }, retryable: false } }],
  ['timeout', { class: 'retryable', result: { status: 504, code: 'timeout', message: 'deadline', detail: { reason: 'deadline_exceeded' }, retryable: true } }],
  ['refused', { class: 'retryable', result: { status: 503, code: 'busy', message: 'capacity', detail: { reason: 'at_capacity' }, retryable: true } }],
]) {
  test(`native ${kind} call stores logs, revision, worker error and caller`, async t => {
    if (kind === 'refused') {
      let clock = Date.now();
      t.mock.method(Date, 'now', () => clock);
      t.mock.method(globalThis, 'setTimeout', (callback, ms) => { clock += ms; queueMicrotask(callback); });
    }
    const f = fixture(t, { workerFailure });
    const accepted = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(accepted.statusCode, kind === 'refused' ? 503 : 202);
    if (kind === 'refused') {
      assert.equal(accepted.body.code, 'busy');
      assert.equal(accepted.body.detail.reason, 'at_capacity');
      assert.equal(accepted.headers['Retry-After'], '1');
    }
    const call = f.calls.activations[0];
    assert.deepEqual(call.logs, ['before call']);
    assert.equal(call.callMetadata.revisionId, f.record.revision_id);
    assert.equal(call.callMetadata.outcome, kind);
    assert.deepEqual(call.callMetadata.caller, { kind: 'user', id: 'developer' });
    if (workerFailure) assert.deepEqual(call.callMetadata.error.worker, workerFailure.result);
    if (kind === 'refused') assert.equal(call.status, 'refused');
  });
}
for (const [actorType, kind] of [['service_account', 'service_account']]) {
  test(`native caller attribution preserves ${kind} from the verified identity`, async t => {
    const f = fixture(t);
    f.ctx.identity.actorType = actorType;
    await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(f.calls.activations[0].callMetadata.caller.kind, kind);
  });
}
test('native next call uses updated limits bounded by installation ceilings', async t => {
  const f = fixture(t);
  Object.assign(f.row, { plain_settings: {}, timeout_ms: 5000, memory_mb: 512 });
  f.ctx.env.FUNCTIONS_NATIVE_MAX_TIMEOUT_MS = '3000';
  f.ctx.env.FUNCTIONS_NATIVE_MAX_MEMORY_MB = '128';
  await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(f.calls.worker[0].projection.budgets.timeout_ms, 3000);
  assert.equal(f.calls.worker[0].projection.budgets.memory_bytes, 128 * 1048576);
});

test('a native Function without a ready revision records a refusal separately', async t => {
  const f = fixture(t, { missingActive: true });
  f.row.runtime = 'python:3.12';
  const response = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, 'FUNCTION_NOT_BUILT');
  assert.equal(response.body.message, 'This Function has no built version yet.');
  assert.equal(f.calls.worker.length, 0);
  assert.equal(f.calls.activations[0].status, 'refused');
  assert.equal(f.calls.activations[0].callMetadata.error.kind, 'refused');
});

for (const settings of [null, {}]) test(`a rolled back stored 120 second limit runs with the allowed limit with settings ${JSON.stringify(settings)}`, async t => {
  const f = fixture(t);
  Object.assign(f.row, { plain_settings: settings, timeout_ms: 120000, memory_mb: 256 });
  assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).statusCode, 202);
  assert.equal(f.calls.worker[0].projection.budgets.timeout_ms, 60000);
});
test('a refused flow Function call retains the step address for caller attribution', async t => {
  const f = fixture(t, { missingActive: true });
  f.row.runtime = 'python:3.12';
  await asFlowStep(t, f, {});
  assert.equal((await fnFlowInvoke(f.ctx)).body.code, 'FUNCTION_NOT_BUILT');
  assert.deepEqual(f.calls.activations[0].payload, {
    flow: { flowId: 'flow-a', runId: 'run-a', operationId: 'op', attemptId: 'attempt' },
  });
  assert.equal(f.calls.activations[0].status, 'refused');
});

test('refusal insert failures preserve the original refusal', async t => {
  const f = fixture(t, { missingActive: true });
  f.row.runtime = 'python:3.12';
  t.mock.method(console, 'warn', () => {});
  f.ctx.store.insertFnActivation = async () => { throw new Error('insert unavailable'); };
  assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).body.code, 'FUNCTION_NOT_BUILT');
  assert.equal(console.warn.mock.callCount(), 1);
  assert.equal(console.warn.mock.calls[0].arguments[1].message, 'insert unavailable');
});
test('dispatcher failures persist a readable platform error in the actual call record', async t => {
  const f = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unreachable'); });
  await FN_HANDLERS.fnInvoke(f.ctx);
  const error = f.calls.activations[0].callMetadata.error;
  assert.equal(error.kind, 'platform');
  assert.equal(error.type, 'DISPATCHER_TOKEN_UNAVAILABLE');
  assert.match(error.message, /dispatcher token unavailable/);
});

test('artifact unavailable waits before returning REVISION_STARTING and recording a refusal', async t => {
  const f = fixture(t, { artifactUnavailable: true });
  f.row.runtime = 'python:3.12';
  const response = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.code, 'REVISION_STARTING');
  assert.equal(response.body.retryable, true);
  assert.equal(response.headers['Retry-After'], '2');
  const audit = auditEventForRoute({ method: 'POST', path: '/v1/functions/actions/{actionId}/invocations',
    audit: 'workspace.function.invoke' }, f.ctx, response);
  assert.equal(audit.newState.code, 'REVISION_STARTING');
  assert.ok(f.calls.worker.length > 1);
  for (const request of f.calls.worker) assert.deepEqual(request, f.calls.worker[0]);
  assert.equal(f.calls.activations.length, 1);
  assert.equal(f.calls.activations[0].status, 'refused');
  assert.equal(f.calls.activations[0].callMetadata.error.kind, 'refused');
  assert.equal(f.calls.knative.length, 0);
});

for (const runtime of ['python:3.12', 'nodejs:20', 'typescript']) {
  for (const caller of ['console', 'api', 'flow']) test(`${runtime} native calls from ${caller} reach the worker with their profile`, async t => {
    const f = fixture(t);
    f.row.runtime = runtime;
    if (runtime === 'python:3.12') {
      f.record.profile = 'python';
      f.manifest.languageProfile = { name: 'python', version: '0.25.1' };
      f.manifest.wasiVersion = '0.2.0';
    } else {
      f.record.profile = 'javascript';
      f.manifest.languageProfile = { name: 'javascript', version: '1.41.0' };
      f.manifest.wasiVersion = 'none';
    }
    f.ctx.env.FUNCTIONS_SOURCE_BUILD = 'beta';
    if (caller === 'api') f.ctx.identity = { ...f.ctx.identity, sub: 'api-caller', isServiceAccount: true };
    if (caller === 'flow') await asFlowStep(t, f, { answer: 21 });
    const response = caller === 'flow' ? await fnFlowInvoke(f.ctx) : await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(response.statusCode, caller === 'flow' ? 200 : 202, JSON.stringify(response.body));
    assert.equal(f.calls.worker.length, 1);
    assert.equal(f.calls.knative.length, 0);
    assert.equal(f.calls.worker[0].projection.language_profile.name, runtime === 'python:3.12' ? 'python' : 'javascript');
  });
}

// Functions pools for named workspaces.
const poolA = { tenantId: 'tenant-a', workspaceId: 'workspace-a', audience: 'urn:worker', poolProfile: 'pool-a',
  workerUrl: 'http://pool-a.in-falcone-staging.svc:8080/v1/execute' };
const poolB = { tenantId: 'tenant-b', workspaceId: 'workspace-b', audience: 'urn:worker-b', poolProfile: 'pool-b',
  workerUrl: 'https://pool-b.example.invalid/v1/execute' };
const served = { tenantId: 'tenant-alpha', workspaceId: 'workspace-alpha' };
const inScope = ({ tenantId, workspaceId }) => ({ tenant_id: tenantId, workspace_id: workspaceId });

async function poolFiles(t, pools, ids = served) {
  const dir = await mkdtemp(join(tmpdir(), 'functions-pools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const poolsFile = join(dir, 'pools.json');
  const idsFile = join(dir, 'ids.json');
  await writeFile(poolsFile, typeof pools === 'string' ? pools : JSON.stringify(pools));
  if (ids) await writeFile(idsFile, JSON.stringify(ids));
  return { NATIVE_WORKER_POOLS_FILE: poolsFile, FUNCTIONS_NATIVE_ALPHA_IDS_FILE: idsFile };
}

async function pooled(t, scope, ids = served) {
  const f = fixture(t, { scope: inScope(scope) });
  Object.assign(f.ctx.env, await poolFiles(t, [poolA, poolB], ids && { ...ids, allowList: [f.row.resource_id] }));
  return f;
}

for (const pool of [poolA, poolB]) {
  test(`a call from ${pool.workspaceId} reaches only its own pool with that audience and profile`, async t => {
    const f = await pooled(t, pool);
    const accepted = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(accepted.body.status, 'completed');
    assert.deepEqual(f.calls.urls, [pool.workerUrl]);
    assert.deepEqual(f.calls.audiences, [pool.audience]);
    assert.equal(f.calls.worker[0].credential.aud, pool.audience);
    assert.equal(f.calls.worker[0].credential.pool_profile, pool.poolProfile);
  });
}

for (const workerUrl of [
  'http://falcone-alpha-functions-pool-beta.in-falcone-staging.svc:8080/v1/execute',
  'http://falcone-alpha-functions-pool-beta.in-falcone-staging.svc.cluster.local:8080/v1/execute',
]) {
  test(`a pool at ${workerUrl} is accepted and receives its workspace's call`, async t => {
    const pool = { ...poolA, workerUrl };
    const f = fixture(t, { scope: inScope(pool) });
    Object.assign(f.ctx.env, await poolFiles(t, [pool], { ...served, allowList: [f.row.resource_id] }));
    assert.deepEqual(readNativeWorkerPools(f.ctx.env), [pool]);
    assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).body.status, 'completed');
    assert.deepEqual(f.calls.urls, [workerUrl]);
    assert.deepEqual(f.calls.audiences, [pool.audience]);
  });
}

test('the workspace NATIVE_WORKER_URL serves keeps its address, audience and profile', async t => {
  const f = await pooled(t, served);
  assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).body.status, 'completed');
  assert.deepEqual(f.calls.urls, ['http://worker/execute']);
  assert.deepEqual(f.calls.audiences, [identity.audience]);
  assert.equal(f.calls.worker[0].credential.pool_profile, 'test-pool');
});

for (const [name, scope, ids] of [
  ['an unlisted workspace', { tenantId: 'tenant-a', workspaceId: 'workspace-c' }, served],
  ['a listed workspace id under another tenant', { tenantId: 'tenant-b', workspaceId: 'workspace-a' }, served],
  ['the served workspace id under another tenant', { tenantId: 'tenant-a', workspaceId: served.workspaceId }, served],
  ['any unlisted workspace while the ids file is missing', served, null],
]) {
  test(`${name} gets 409 NO_FUNCTIONS_POOL and no outbound call`, async t => {
    const f = await pooled(t, scope, ids);
    // Without the ids file the operator list is empty too, so keep the environment list for that case.
    if (!ids) delete f.ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE;
    else f.ctx.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = f.row.resource_id;
    const refused = await FN_HANDLERS.fnInvoke(f.ctx);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.body.code, 'NO_FUNCTIONS_POOL');
    assert.equal(refused.body.retryable, false);
    assert.equal(refused.body.message, 'No Functions pool serves this workspace, so the function cannot run here yet.');
    assert.equal(validateError(refused.body), true);
    assert.equal(f.calls.tokens + f.calls.worker.length + f.calls.knative.length + f.calls.activations.length, 0);
    const event = auditEventForRoute({ localHandler: 'fnInvoke', method: 'POST', path: '/v1/functions/actions/{actionId}/invocations',
      audit: 'workspace.function.invoke' }, f.ctx, refused);
    assert.equal(event.newState.code, 'NO_FUNCTIONS_POOL');
  });
}

test('a registered Python Function awaiting its revision in a workspace without a pool reports the missing pool', async t => {
  const f = await pooled(t, { tenantId: 'tenant-a', workspaceId: 'workspace-c' });
  Object.assign(f.row, { ksvc_name: null, runtime: 'python:3.12' });
  f.state.selection = null;
  f.ctx.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = f.row.resource_id;
  delete f.ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE;
  assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).body.code, 'NO_FUNCTIONS_POOL');
});

test('without a pools file the pinned invocation is unchanged', async t => {
  const f = fixture(t);
  const pinned = await pinSynchronousInvoke(f.ctx, f.row);
  assert.deepEqual(Object.keys(pinned), ['backend', 'alphaEnabled', 'scope', 'snapshot']);
  await FN_HANDLERS.fnInvoke(f.ctx);
  assert.deepEqual(f.calls.urls, ['http://worker/execute']);
  assert.deepEqual(f.calls.audiences, [identity.audience]);
});

const reserved = { NATIVE_ADMISSION_AUDIENCE: 'urn:admission' };
const numbered = count => Array.from({ length: count }, (_, i) => ({ ...poolA, workspaceId: `w${i}`, workerUrl: `https://pool-${i}.example.invalid/x` }));
for (const [name, pools, message] of [
  ['malformed JSON', '[{', /cannot be read as JSON/],
  ['not an array', { pools: [] }, /JSON array/],
  ['a non-object entry', [null], /exactly the non-empty strings/],
  ['a missing field', [{ ...poolA, poolProfile: undefined }], /exactly the non-empty strings/],
  ['an empty field', [{ ...poolA, tenantId: '' }], /exactly the non-empty strings/],
  ['an unknown field', [{ ...poolA, extra: 'x' }], /exactly the non-empty strings/],
  ['a bad address', [{ ...poolA, workerUrl: 'pool' }], /not an address/],
  ['an external HTTP address', [{ ...poolA, workerUrl: 'http://pool.example.invalid/v1/execute' }], /HTTPS, or HTTP/],
  ['a look-alike cluster host', [{ ...poolA, workerUrl: 'http://pool.svc.example.invalid/' }], /HTTPS, or HTTP/],
  ['a look-alike fully qualified cluster host', [{ ...poolA, workerUrl: 'http://pool.svc.cluster.local.example.invalid/' }], /HTTPS, or HTTP/],
  ['credentials in an HTTPS address', [{ ...poolA, workerUrl: 'https://u:p@pool.example.invalid/' }], /HTTPS, or HTTP/],
  ['credentials in a cluster-internal HTTP address', [{ ...poolA, workerUrl: 'http://u:p@pool.ns.svc/' }], /HTTPS, or HTTP/],
  ['another protocol to a cluster host', [{ ...poolA, workerUrl: 'ftp://pool.ns.svc/' }], /HTTPS, or HTTP/],
  ['a reserved audience', [{ ...poolA, audience: 'urn:admission' }], /audience is reserved/],
  ['a repeated workspace', [poolA, { ...poolB, workspaceId: poolA.workspaceId }], /entry 2 repeats a workspace/],
  ['a repeated address', [poolA, { ...poolB, workerUrl: poolA.workerUrl }], /entry 2 repeats a workerUrl/],
  ['more than 8 pools', numbered(9), /more than 8 pools/],
]) {
  test(`a pools file with ${name} is refused`, async t => {
    const env = { FUNCTIONS_NATIVE_ALPHA: 'true', ...reserved, ...await poolFiles(t, pools) };
    assert.throws(() => readNativeWorkerPools(env), error => error.code === 'INVALID_WORKER_POOLS' && message.test(error.message));
  });
}

test('a pools file holds up to 8 entries, accepts .svc.cluster.local and is read only with the alpha on', async t => {
  const pools = [...numbered(7), { ...poolB, workerUrl: 'http://pool.ns.svc.cluster.local/v1/execute' }];
  const files = await poolFiles(t, pools);
  assert.equal(readNativeWorkerPools({ FUNCTIONS_NATIVE_ALPHA: 'true', ...files }).length, 8);
  assert.equal(readNativeWorkerPools({ ...files }), null);
  assert.equal(readNativeWorkerPools({ FUNCTIONS_NATIVE_ALPHA: 'true' }), null);
  assert.throws(() => readNativeWorkerPools({ FUNCTIONS_NATIVE_ALPHA: 'true', NATIVE_WORKER_POOLS_FILE: '/nonexistent/pools.json' }),
    { code: 'INVALID_WORKER_POOLS' });
});

const legacyUrl = 'https://legacy.example.invalid/v1/execute';
for (const [name, entry, message] of [
  ['another workspace on the NATIVE_WORKER_URL address', { ...poolA, workerUrl: legacyUrl }, /entry 1 repeats NATIVE_WORKER_URL/],
  ['another address for the NATIVE_WORKER_URL workspace', { ...poolA, ...served }, /entry 1 repeats the workspace NATIVE_WORKER_URL serves/],
  ['the NATIVE_WORKER_URL workspace under another tenant', { ...poolA, workspaceId: served.workspaceId }, /repeats the workspace/],
]) {
  test(`a pools file assigning ${name} stops the control plane start`, async t => {
    const env = { FUNCTIONS_NATIVE_ALPHA: 'true', NATIVE_WORKER_URL: legacyUrl, ...await poolFiles(t, [entry]) };
    assert.throws(() => readNativeWorkerPools(env), error => error.code === 'INVALID_WORKER_POOLS' && message.test(error.message));
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../../apps/control-plane/server.mjs', import.meta.url))],
      { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 1);
    assert.match(run.stderr, message);
  });
}

test('a listed workspace that the ids file later names gets no pool', async t => {
  const f = await pooled(t, poolA);
  readNativeWorkerPools(f.ctx.env);
  await writeFile(f.ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE,
    JSON.stringify({ tenantId: poolA.tenantId, workspaceId: poolA.workspaceId, allowList: [f.row.resource_id] }));
  assert.equal((await FN_HANDLERS.fnInvoke(f.ctx)).body.code, 'NO_FUNCTIONS_POOL');
  assert.equal(f.calls.worker.length, 0);
});

test('a wrong pools file stops the control plane start with a clear message', async t => {
  const files = await poolFiles(t, [{ ...poolA, workerUrl: 'http://pool.example.invalid/' }]);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../../apps/control-plane/server.mjs', import.meta.url))],
    { env: { ...process.env, FUNCTIONS_NATIVE_ALPHA: 'true', ...files }, encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /INVALID_WORKER_POOLS: NATIVE_WORKER_POOLS_FILE entry 1 workerUrl must be HTTPS/);
});

for (const unavailable of ['busy', 'unreachable']) {
  test(`a flow step receives retryable POOL_AT_CAPACITY when its worker remains ${unavailable}`, async t => {
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(globalThis, 'setTimeout', (callback, ms) => { clock += ms; queueMicrotask(callback); });
    const f = fixture(t, { workerFailure: { class: 'retryable', result: {
      status: 503, code: 'busy', message: 'At capacity', detail: { reason: 'at_capacity' }, retryable: true,
    } } });
    if (unavailable === 'unreachable') t.mock.method(globalThis, 'fetch', async url => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    await asFlowStep(t, f, { answer: 21 });
    const response = await fnFlowInvoke(f.ctx);
    assert.equal(response.statusCode, 503);
    assert.equal(response.body.code, 'POOL_AT_CAPACITY');
    assert.equal(response.body.retryable, true);
    assert.equal(f.calls.activations.length, 1);
    assert.equal(f.calls.activations[0].status, 'refused');
  });
}

// Issue #2508: fuel follows the time limit of the call, not only the budget of the revision.
for (const [name, timeoutMs, revisionFuel, expected] of [
  ['one second', 1000, 1000, 2_000_000_000],
  ['a started second', 1001, 1000, 4_000_000_000],
  ['120 seconds', 120000, 1000, 240_000_000_000],
  ['a revision with a higher budget', 1000, 3_000_000_000, 3_000_000_000],
  ['a limit whose fuel is not a safe integer', Number.MAX_SAFE_INTEGER, 1000, Number.MAX_SAFE_INTEGER],
]) {
  test(`native invoke sets the fuel from the time limit: ${name}`, async t => {
    const f = fixture(t);
    Object.assign(f.manifest.budgets, { timeoutMs, fuel: revisionFuel });
    const pinned = await pinSynchronousInvoke(f.ctx, f.row);
    assert.equal(pinned.snapshot.projection.budgets.fuel, expected);
    assert.equal(f.manifest.budgets.fuel, revisionFuel);
  });
}

test('native invoke takes the fuel of a changed time limit without a new deployment', async t => {
  const f = fixture(t);
  f.row.plain_settings = {};
  for (const seconds of [30, 5]) {
    f.row.timeout_ms = seconds * 1000;
    const pinned = await pinSynchronousInvoke(f.ctx, f.row);
    assert.equal(pinned.snapshot.projection.budgets.fuel, seconds * 2_000_000_000);
  }
});


test('engine negotiation exhaustion stores one refused activation', async t => {
  const f = fixture(t);
  f.manifest.engineVersion = '49.0.5';
  let time = Date.now();
  f.ctx.nativeDispatcherOptions = { now: () => time, sleep: async ms => { time += ms; }, random: () => 0 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === identity.tokenUrl) return tokenResponse();
    const request = JSON.parse(options.body);
    f.calls.worker.push(request);
    return workerEngineRefusal(request);
  });
  const response = await FN_HANDLERS.fnInvoke(f.ctx);
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.code, 'NATIVE_WORKER_ENGINE_UNAVAILABLE');
  assert.ok(f.calls.worker.length > 2);
  assert.equal(new Set(f.calls.worker.map(request => request.activation_id)).size, 1);
  assert.equal(new Set(f.calls.worker.map(request => request.attempt_id)).size, 1);
  assert.equal(f.calls.activations.length, 1);
  assert.equal(f.calls.activations[0].status, 'refused');
  assert.equal(f.calls.activations[0].callMetadata.error.kind, 'refused');
});
