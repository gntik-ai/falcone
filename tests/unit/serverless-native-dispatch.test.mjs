import { nativeCallOutcome } from '../../apps/control-plane/native-function-settings.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildNativeDispatch, createNativeDispatcher, acquireDispatcherToken, validateNativeResult } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture, workerResult, identity, tokenResponse, makeToken, testToken, trustedIssuer } from '../support/native-dispatch-fixture.mjs';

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
  let clock = Date.parse(context.deadline) - 60000;
  const refusal = { status: 503, code: 'busy', message: 'At capacity', detail: { reason: 'at_capacity' }, retryable: true };
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, now: () => clock, sleep: async ms => { clock += ms; }, fetchImpl: async (url, options) => {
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

import { readNativeDispatcherConfig, createNativeDispatcherFromEnv, createDispatcherTokenSource, isForbiddenWorkerAudience } from '../../apps/control-plane/serverless-native-dispatch.mjs';

const v2 = readFileSync(new URL('../../docs/contracts/platform-service-identity-v2.md', import.meta.url), 'utf8');
const v2Audience = name => v2.match(new RegExp(`^\\| ${name} \\| (\\S+) \\|$`, 'm'))[1];
const envOn = { FUNCTIONS_NATIVE_ALPHA: 'true', NATIVE_WORKER_URL: 'http://worker/execute', NATIVE_DISPATCHER_TOKEN_URL: identity.tokenUrl,
  NATIVE_DISPATCHER_CLIENT_ID: identity.clientId, NATIVE_DISPATCHER_SECRET_FILE: identity.clientSecretFile, NATIVE_WORKER_AUDIENCE: identity.audience,
  NATIVE_ADMISSION_AUDIENCE: 'https://admission.staging.example.test', NATIVE_OCI_SHIM_AUDIENCE: 'https://oci-shim.staging.example.test',
  NATIVE_IMAGE_INTAKE_AUDIENCE: 'https://image-intake.staging.example.test', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'https://image-assembler.staging.example.test' };
const reservedSettings = ['NATIVE_ADMISSION_AUDIENCE', 'NATIVE_OCI_SHIM_AUDIENCE', 'NATIVE_IMAGE_INTAKE_AUDIENCE', 'NATIVE_IMAGE_ASSEMBLER_AUDIENCE'];

test('configuration is not read with the switch off and fails closed when incomplete', () => {
  let reads = [];
  const spy = new Proxy({}, { get(_, key) { reads.push(key); return undefined; } });
  assert.equal(readNativeDispatcherConfig(spy), null);
  assert.deepEqual(reads, ['FUNCTIONS_NATIVE_ALPHA']);
  reads = [];
  assert.equal(createNativeDispatcherFromEnv(spy, { fetchImpl: () => assert.fail('Switch off must not fetch') }), null);
  assert.deepEqual(reads, ['FUNCTIONS_NATIVE_ALPHA']);
  assert.equal(createNativeDispatcherFromEnv({ ...envOn, FUNCTIONS_NATIVE_ALPHA: 'false' }), null);
  assert.deepEqual(readNativeDispatcherConfig(envOn).identity, { tokenUrl: identity.tokenUrl, clientId: identity.clientId, clientSecretFile: identity.clientSecretFile, audience: identity.audience, reservedAudiences: reservedSettings.map(k => envOn[k]) });
  for (const key of Object.keys(envOn).filter(k => k !== 'FUNCTIONS_NATIVE_ALPHA')) {
    for (const value of ['', undefined]) {
      let calls = 0;
      const env = { ...envOn, [key]: value };
      assert.throws(() => readNativeDispatcherConfig(env), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
      assert.throws(() => createNativeDispatcherFromEnv(env, { fetchImpl: () => { calls++; } }), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
      assert.equal(calls, 0);
    }
  }
});

test('audience is the worker audience; admission and reserved OCI audiences are refused with no calls', async () => {
  assert.equal(isForbiddenWorkerAudience(v2Audience('worker')), false);
  for (const name of ['admission', 'oci-shim', 'image-intake', 'image-assembler']) {
    let calls = 0;
    await assert.rejects(acquireDispatcherToken({ ...identity, audience: v2Audience(name) }, async () => { calls++; return tokenResponse(); }), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
    assert.equal(calls, 0);
  }
});

test('each admission/OCI audience binding is required, by role, and none may be blank', () => {
  for (const key of reservedSettings) {
    for (const value of [undefined, '', '   ']) {
      const env = { ...envOn, [key]: value };
      if (value === undefined) delete env[key];
      assert.throws(() => readNativeDispatcherConfig(env), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
    }
  }
  assert.throws(() => readNativeDispatcherConfig({ ...envOn, NATIVE_RESERVED_AUDIENCES: 'a,b,c,d', NATIVE_ADMISSION_AUDIENCE: '' }), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
});

test('a worker audience equal to any deployment admission or OCI binding is refused with zero issuer and worker calls', async () => {
  for (const key of reservedSettings) {
    let calls = 0;
    const fetchImpl = async () => { calls++; return tokenResponse(); };
    const env = { ...envOn, NATIVE_WORKER_AUDIENCE: envOn[key] };
    assert.throws(() => readNativeDispatcherConfig(env), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
    assert.throws(() => createNativeDispatcherFromEnv(env, { fetchImpl }), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
    assert.equal(calls, 0);
  }
});

test('renewal deadline counts from the request start, so slow issuer responses cannot extend it', async () => {
  let clock = 0, tokens = 0;
  const source = createDispatcherTokenSource(identity, async () => {
    clock += 50_000; // simulated acquisition latency
    return Response.json({ access_token: makeToken({ jti: `s${++tokens}` }), token_type: 'Bearer', expires_in: 60 });
  }, () => clock);
  const first = await source();       // requested at 0, response at 50 s; renew at 0 + 48 s
  assert.notEqual(await source(), first);
  assert.equal(tokens, 2);
});

test('token is cached until shortly before expiry, then renewed, and sent on every execute', async () => {
  let clock = 0, tokens = 0;
  const source = createDispatcherTokenSource(identity, async () => Response.json({ access_token: makeToken({ jti: `t${++tokens}` }), token_type: 'Bearer', expires_in: 100 }), () => clock);
  const first = await source();
  clock = 79_000; assert.equal(await source(), first);
  clock = 81_000; assert.notEqual(await source(), first);
  assert.equal(tokens, 2);
  const { snapshot, input, context } = nativeFixture();
  const seen = []; let issued = 0;
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url, options) => {
    if (String(url) === identity.tokenUrl) { issued++; return tokenResponse(); }
    seen.push(options.headers.authorization);
    return Response.json(workerResult(JSON.parse(options.body)));
  } });
  await invoke(snapshot, input, context); await invoke(snapshot, input, context);
  assert.deepEqual(seen, [`Bearer ${testToken}`, `Bearer ${testToken}`]);
  assert.equal(issued, 1);
});

for (const mode of ['refusal', 'unreachable', 'timeout']) {
  test(`issuer ${mode} means zero worker calls and a complete sanitized failure`, async () => {
    const { snapshot, input, context } = nativeFixture();
    let issuerCalls = 0, workerCalls = 0;
    const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async url => {
      if (String(url) === identity.tokenUrl) {
        issuerCalls++;
        if (mode === 'refusal') return Response.json({ error: testToken }, { status: 503 });
        if (mode === 'timeout') throw new DOMException(testToken, 'TimeoutError');
        throw new TypeError(testToken);
      }
      workerCalls++; throw new Error('unexpected');
    } });
    const response = await invoke(snapshot, input, context);
    assert.ok(Number.isFinite(response.durationMs) && response.durationMs >= 0);
    assert.equal(response.error.kind, 'platform');
    assert.equal(response.error.type, response.result.error);
    assert.deepEqual(response, mode === 'timeout'
      ? { outcome: 'platform', error: { kind: 'platform', type: 'NATIVE_DISPATCH_FAILED', message: 'Native dispatch failed: native dispatch failed.' }, status: 'failure', result: { error: 'NATIVE_DISPATCH_FAILED' }, logs: [], durationMs: response.durationMs, statusCode: 504 }
      : { outcome: 'platform', error: { kind: 'platform', type: 'DISPATCHER_TOKEN_UNAVAILABLE', message: 'Native dispatch failed: dispatcher token unavailable.' }, status: 'failure', class: 'retryable', result: { error: 'DISPATCHER_TOKEN_UNAVAILABLE', retryable: true },
        logs: [], durationMs: response.durationMs, statusCode: 503 });
    assert.equal(issuerCalls, 1);
    assert.equal(workerCalls, 0);
    assert.ok(!JSON.stringify(response).includes(testToken));
    assert.ok(!JSON.stringify(response).includes(readFileSync(identity.clientSecretFile, 'utf8').trim()));
  });
}

for (const invalid of [
  { clientId: '' }, { audience: '' }, { clientSecretFile: 'relative' },
  ...['admission', 'oci-shim', 'image-intake', 'image-assembler'].map(name => ({ audience: v2Audience(name) })),
  { reservedAudiences: [identity.audience] }, { tokenUrl: 'invalid' },
  { tokenUrl: identity.tokenUrl.replace('https:', 'http:') },
  { tokenUrl: identity.tokenUrl.replace('https://', 'https://user:password@') },
  { tokenUrl: 'https://identity.example.invalid/token' },
  { tokenUrl: identity.tokenUrl + '?query=1' }, { tokenUrl: identity.tokenUrl + '#fragment' },
]) {
  test(`configuration refusal ${JSON.stringify(invalid)} is non-retryable with zero issuer and worker calls`, async () => {
    let calls = 0;
    const { snapshot, input, context } = nativeFixture();
    const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity: { ...identity, ...invalid },
      fetchImpl: async () => { calls++; return tokenResponse(); } });
    const response = await invoke(snapshot, input, context);
    assert.ok(Number.isFinite(response.durationMs) && response.durationMs >= 0);
    assert.deepEqual(response, { outcome: 'platform', error: { kind: 'platform', type: 'INVALID_DISPATCHER_CONFIGURATION', message: 'Native dispatch failed: invalid dispatcher configuration.' }, status: 'failure', result: { error: 'INVALID_DISPATCHER_CONFIGURATION' },
      logs: [], durationMs: response.durationMs, statusCode: 502 });
    assert.equal(calls, 0);
  });
}

test('requests the worker audience only and the issuer iss follows the token endpoint realm', async () => {
  let form;
  await acquireDispatcherToken(identity, async (url, options) => { form = options.body; return tokenResponse(); });
  assert.deepEqual([...form.getAll('audience')], [identity.audience]);
  assert.notEqual(identity.audience, v2Audience('admission'));
});

test('the issued token iss must equal the trusted issuer and realm (v2 issuer rule)', async () => {
  assert.equal(await acquireDispatcherToken(identity, async () => tokenResponse()), testToken);
  const mismatches = [trustedIssuer + '-other', 'https://identity.example.invalid/realms/other', 'https://identity.example.invalid',
    trustedIssuer + '/', 'https://evil.example.invalid/realms/platform-example', '*', undefined];
  for (const iss of mismatches) {
    await assert.rejects(acquireDispatcherToken(identity, async () => tokenResponse({ iss })), { code: 'INVALID_DISPATCHER_TOKEN' }, String(iss));
  }
  await assert.rejects(acquireDispatcherToken(identity, async () => Response.json({ access_token: 'opaque', token_type: 'Bearer', expires_in: 60 })), { code: 'INVALID_DISPATCHER_TOKEN' });
  await assert.rejects(acquireDispatcherToken({ ...identity, tokenUrl: 'https://identity.example.invalid/token' }, async () => tokenResponse()), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
  assert.match(v2, /wildcards, discovery from untrusted token URLs/);
});

test('whitespace-only values for every required setting are refused with zero issuer and worker calls', async () => {
  for (const key of Object.keys(envOn).filter(k => k !== 'FUNCTIONS_NATIVE_ALPHA')) {
    let calls = 0;
    const fetchImpl = async () => { calls++; return tokenResponse(); };
    const env = { ...envOn, [key]: '   ' };
    assert.throws(() => readNativeDispatcherConfig(env), { code: 'INVALID_DISPATCHER_CONFIGURATION' }, key);
    assert.throws(() => createNativeDispatcherFromEnv(env, { fetchImpl }), { code: 'INVALID_DISPATCHER_CONFIGURATION' }, key);
    assert.equal(calls, 0);
  }
  for (const field of ['clientId', 'audience']) {
    let calls = 0;
    await assert.rejects(acquireDispatcherToken({ ...identity, [field]: '  ' }, async () => { calls++; return tokenResponse(); }), { code: 'INVALID_DISPATCHER_CONFIGURATION' });
    assert.equal(calls, 0);
  }
});

for (const answerMs of [65000, 122000]) {
  test(`dispatcher bounds a worker answer at ${answerMs} ms by its attempt deadline plus margin`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const waits = [];
    t.mock.method(AbortSignal, 'timeout', milliseconds => {
      waits.push(milliseconds);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), milliseconds);
      return controller.signal;
    });
    const { snapshot, input, context } = nativeFixture();
    const now = Date.parse(context.deadline) - 120000;
    let ready;
    const workerStarted = new Promise(resolve => { ready = resolve; });
    const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, now: () => now,
      maxAttemptLifetimeMs: 180000, fetchImpl: async (url, options) => {
        if (String(url) === identity.tokenUrl) return tokenResponse();
        ready();
        return new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          setTimeout(() => resolve(Response.json(workerResult(JSON.parse(options.body)))), answerMs);
        });
      } });
    const pending = invoke(snapshot, input, context);
    await workerStarted;
    t.mock.timers.tick(answerMs);
    assert.equal((await pending).statusCode, answerMs === 65000 ? 200 : 504);
    assert.equal(waits.at(-1), 121000);
  });
}

test('dispatcher wait has a 60 second floor and the configured maximum lifetime ceiling', async t => {
  const waits = [];
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    waits.push(milliseconds);
    return new AbortController().signal;
  });
  for (const [remainingMs, maximumMs, expected] of [[1000, 180000, 60000], [240000, 180000, 180000]]) {
    const { snapshot, input, context } = nativeFixture();
    const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity,
      now: () => Date.parse(context.deadline) - remainingMs, maxAttemptLifetimeMs: maximumMs,
      fetchImpl: async (url, options) => String(url) === identity.tokenUrl ? tokenResponse()
        : Response.json(workerResult(JSON.parse(options.body))) });
    assert.equal((await invoke(snapshot, input, context)).statusCode, 200);
    assert.equal(waits.at(-1), expected);
  }
  assert.throws(() => createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, maxAttemptLifetimeMs: 59999 }),
    { code: 'INVALID_DISPATCHER_CONFIGURATION' });
});

test('schema-valid Python traceback logs supply a user error line through the dispatcher', async () => {
  const { snapshot, input, context } = nativeFixture();
  const logs = ['Traceback (most recent call last):', '  File "main.py", line 7, in main', 'ValueError: broken'];
  const failure = { status: 500, code: 'execution_failed', message: 'ValueError: broken', detail: { reason: 'handler_failed' }, retryable: false };
  const invoke = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url, options) => {
    if (String(url) === identity.tokenUrl) return tokenResponse();
    const result = workerResult(JSON.parse(options.body));
    Object.assign(result, { status: 'failure', class: 'non_retryable', result: failure, logs });
    return Response.json(result, { status: 500 });
  } });
  const actual = await invoke(snapshot, input, context);
  assert.equal(actual.outcome, 'user');
  assert.equal(actual.error.type, 'ValueError');
  assert.equal(actual.error.message, 'broken');
  assert.equal(actual.error.line, 7);
  assert.deepEqual(actual.error.worker, failure);
  assert.deepEqual(actual.logs, logs);
  assert.equal(nativeCallOutcome({ status: 'failure', result: failure, logs: [] }).error.line, undefined);
});
