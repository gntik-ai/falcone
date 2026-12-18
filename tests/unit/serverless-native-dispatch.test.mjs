import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildNativeDispatch, createNativeDispatcher, acquireDispatcherToken, validateNativeResult } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../support/native-dispatch-fixture.mjs';

test('one pinned fixture produces the internal and worker fixtures', () => {
  const { snapshot, context } = nativeFixture();
  const envelope = buildNativeDispatch(snapshot, { parameters: { __ow_path: '/example' } }, context);
  for (const [file, value] of [['wasm.internal.json', envelope], ['wasm.execute.json', envelope.execute]]) {
    assert.deepEqual(value, JSON.parse(readFileSync(new URL(`../../docs/contracts/serverless/dispatch-envelope/fixtures/${file}`, import.meta.url))));
  }
  assert.deepEqual(buildNativeDispatch(snapshot, { parameters: { n: 21 } }, context).execute.params, { __ow_path: '/', n: 21 });
});

test('grants retain the distinct worker and execution credential interface versions', () => {
  const { snapshot, input, context } = nativeFixture();
  snapshot.projection.grants = [{ family: 'http', interface: 'falcone:host/http@0.2.0', scope: { hosts: ['example.com'] } }];
  const schema = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/capability-grants/fixtures/v1-valid.json', import.meta.url)));
  context.credential.allowed_capabilities = schema.find(entry => entry.name === 'http').data;
  const e = buildNativeDispatch(snapshot, input, context);
  assert.deepEqual(e.execute.projection.grants, snapshot.projection.grants);
  assert.deepEqual(e.execute.credential.allowed_capabilities, context.credential.allowed_capabilities);
  assert.equal(e.execute.projection.grants[0].interface, 'falcone:host/http@0.2.0');
  assert.equal(e.execute.credential.allowed_capabilities[0].interface, 'falcone:host/http@0.1.0');
  context.credential.allowed_capabilities[0].interface = 'falcone:host/http@0.2.0';
  assert.throws(() => buildNativeDispatch(snapshot, input, context), { code: 'INVALID_DISPATCH_ENVELOPE' });
});

for (const httpStatus of [200, 503]) {
  for (const field of ['activation_id', 'attempt_id', 'attempt_number', 'function_revision', 'runtime_mode', 'artifact_digest', 'wasmtime_version', 'language_profile', 'interface_version', 'base_digest']) {
    test(`rejects mismatched ${field} on HTTP ${httpStatus}`, async () => {
      const { snapshot, input, context } = nativeFixture();
      let calls = 0;
      const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url, options) => {
        if (++calls === 1) return tokenResponse();
        const result = workerResult(JSON.parse(options.body));
        if (field in result) result[field] = field === 'attempt_number' ? 2 : 'other';
        else result.identity[field] = field === 'language_profile' ? { name: 'other', version: '1' } : field === 'runtime_mode' ? 'oci' : field.endsWith('digest') ? 'sha256:' + 'c'.repeat(64) : field === 'interface_version' ? '0.3.0' : 'other';
        return Response.json(result, { status: httpStatus });
      } });
      const response = await invoke(snapshot, input, context);
      assert.equal(response.status, 'failure');
      assert.match(response.result.error, /WORKER_(IDENTITY_MISMATCH|RESULT)/);
      assert.equal(calls, 2);
    });
  }
}

for (const httpStatus of [200, 503]) {
test(`worker refusal code and retryability survive HTTP ${httpStatus}`, async () => {
  const { snapshot, input, context } = nativeFixture();
  const refusal = { status: 503, code: 'busy', message: 'At capacity', detail: { reason: 'at_capacity' }, retryable: true };
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url, options) => {
    if (String(url) === identity.tokenUrl) {
      assert.equal(options.body.get('audience'), identity.audience);
      assert.equal(options.body.get('grant_type'), 'client_credentials');
      assert.equal(options.body.get('client_id'), identity.clientId);
      assert.equal(options.body.get('client_secret'), readFileSync(identity.clientSecretFile, 'utf8').trim());
      return tokenResponse();
    }
    const result = workerResult(JSON.parse(options.body));
    Object.assign(result, { status: 'failure', class: 'retryable', result: refusal });
    return Response.json(result, { status: httpStatus });
  } });
  assert.deepEqual((await invoke(snapshot, input, context)).result, refusal);
});
}

test('token acquisition fails closed without leaking endpoint errors', async () => {
  await assert.rejects(acquireDispatcherToken(identity, async () => Response.json({}, { status: 401 })), { code: 'DISPATCHER_TOKEN_UNAVAILABLE' });
  await assert.rejects(acquireDispatcherToken(identity, async () => Response.json({ access_token: 'invalid' })), { code: 'INVALID_DISPATCHER_TOKEN' });
});


for (const httpStatus of [200, 401, 403, 503]) {
  test(`mismatched refusal identity is rejected on HTTP ${httpStatus}`, async () => {
    const { snapshot, input, context } = nativeFixture();
    const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url, options) => {
      if (String(url) === identity.tokenUrl) return tokenResponse();
      const result = workerResult(JSON.parse(options.body));
      Object.assign(result, { attempt_id: 'wrong', status: 'failure', class: 'retryable', result: {
        status: 503, code: 'busy', message: 'At capacity', detail: { reason: 'at_capacity' }, retryable: true,
      } });
      return Response.json(result, { status: httpStatus });
    } });
    assert.equal((await invoke(snapshot, input, context)).result.error, 'WORKER_IDENTITY_MISMATCH');
  });
}

test('pinned request is detached before asynchronous token acquisition', async () => {
  const { snapshot, input, context } = nativeFixture();
  input.parameters.nested = { value: 21 };
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url, options) => {
    if (String(url) === identity.tokenUrl) {
      snapshot.projection.revision = 'mutated';
      context.credential.revision = 'mutated';
      input.parameters.nested.value = 0;
      return tokenResponse();
    }
    const request = JSON.parse(options.body);
    assert.equal(request.projection.revision, 'rev-example-1');
    assert.equal(request.credential.revision, 'rev-example-1');
    assert.equal(request.params.nested.value, 21);
    return Response.json(workerResult(request));
  } });
  assert.equal((await invoke(snapshot, input, context)).status, 'success');
});

test('unreachable worker is a failed dispatch and is never retried', async () => {
  const { snapshot, input, context } = nativeFixture();
  let calls = 0;
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url) => {
    if (String(url) === identity.tokenUrl) return tokenResponse();
    calls++;
    throw new Error('in-memory-test-token');
  } });
  const response = await invoke(snapshot, input, context);
  assert.equal(response.status, 'failure');
  assert.equal(response.result.error, 'NATIVE_DISPATCH_FAILED');
  assert.equal(calls, 1);
});


test('all non-empty grant families validate without rewriting either contract', () => {
  const grants = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/capability-grants/fixtures/v1-valid.json', import.meta.url)));
  for (const fixture of grants) {
    const { snapshot, input, context } = nativeFixture();
    context.credential.allowed_capabilities = fixture.data;
    snapshot.projection.grants = fixture.data.map(grant => ({ ...grant, interface: grant.interface.replace('@0.1.0', '@0.2.0') }));
    const envelope = buildNativeDispatch(snapshot, input, context);
    assert.deepEqual(envelope.execute.credential.allowed_capabilities, fixture.data);
    assert.deepEqual(envelope.execute.projection.grants, snapshot.projection.grants);
  }
});


for (const base of [
  { kind: 'catalog', id: 'standard', version: '1.0.0', digest: 'sha256:' + 'd'.repeat(64) },
  { kind: 'byo', image_digest: 'sha256:' + 'e'.repeat(64), signer_identity: 'test-signer', attestation_ref: 'test-attestation' },
]) {
  test(`${base.kind} base digest must be present and match the pinned request`, () => {
    const { snapshot, input, context } = nativeFixture();
    snapshot.projection.base = base;
    const request = buildNativeDispatch(snapshot, input, context).execute;
    const result = workerResult(request);
    assert.equal(result.identity.base_digest, base.kind === 'byo' ? base.image_digest : base.digest);
    assert.equal(validateNativeResult(result, request), result);
    delete result.identity.base_digest;
    assert.throws(() => validateNativeResult(result, request), { code: 'WORKER_IDENTITY_MISMATCH' });
    result.identity.base_digest = 'sha256:' + 'f'.repeat(64);
    assert.throws(() => validateNativeResult(result, request), { code: 'WORKER_IDENTITY_MISMATCH' });
  });
}


test('delivery class cannot contradict retryability', () => {
  const { snapshot, input, context } = nativeFixture();
  const request = buildNativeDispatch(snapshot, input, context).execute;
  const result = workerResult(request);
  Object.assign(result, { status: 'failure', class: 'retryable', result: {
    status: 500, code: 'execution_failed', message: 'Runtime limit exceeded',
    detail: { reason: 'max_runtime_exceeded' }, retryable: false,
  } });
  assert.throws(() => validateNativeResult(result, request), { code: 'INVALID_WORKER_RESULT' });
});
