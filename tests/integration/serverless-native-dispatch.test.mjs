import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildNativeDispatch, createNativeDispatcher } from '../../apps/control-plane/serverless-native-dispatch.mjs';

// The supplied fixture must name an artifact available to the real worker and
// its actual engine/profile. It contains execution claims, never bearer tokens.
const enabled = Boolean(process.env.NATIVE_WORKER_URL);
test('native dispatch executes on a real worker after acquiring a dispatcher token', {
  skip: enabled ? false : 'No worker configured; set NATIVE_WORKER_URL and the documented integration configuration',
}, async t => {
  const required = ['NATIVE_WORKER_FIXTURE', 'NATIVE_DISPATCHER_TOKEN_URL', 'NATIVE_DISPATCHER_CLIENT_ID',
    'NATIVE_DISPATCHER_SECRET_FILE', 'NATIVE_WORKER_AUDIENCE', 'NATIVE_WORKER_WRONG_AUDIENCE'];
  for (const name of required) assert.ok(process.env[name], `Missing ${name}`);
  assert.notEqual(process.env.NATIVE_WORKER_WRONG_AUDIENCE, process.env.NATIVE_WORKER_AUDIENCE);
  const fixture = JSON.parse(readFileSync(process.env.NATIVE_WORKER_FIXTURE));
  const { snapshot, input, context, expectedResult } = fixture;
  assert.ok(Object.hasOwn(fixture, 'expectedResult'), 'Fixture must specify the real function result');
  const identity = { tokenUrl: process.env.NATIVE_DISPATCHER_TOKEN_URL,
    clientId: process.env.NATIVE_DISPATCHER_CLIENT_ID, clientSecretFile: process.env.NATIVE_DISPATCHER_SECRET_FILE,
    audience: process.env.NATIVE_WORKER_AUDIENCE };
  // Failures to connect remain failures when explicitly configured. In particular,
  // a network failure must never count as a worker refusing an invalid token.
  const invoke = async (mode, serviceIdentity = identity) => {
    let workerCalls = 0;
    let tokenCalls = 0;
    let observedStatus;
    const dispatcher = createNativeDispatcher({ workerUrl: process.env.NATIVE_WORKER_URL, identity: serviceIdentity,
      fetchImpl: async (url, options) => {
        if (String(url) === serviceIdentity.tokenUrl) {
          tokenCalls++;
          const response = await fetch(url, options);
          if (mode === 'wrong-audience' && response.ok) {
            const issued = await response.clone().json();
            const parts = issued.access_token.split('.');
            assert.equal(parts.length, 3, 'Wrong-audience case requires an issued JWS');
            const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
            const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
            assert.ok(['RS256', 'ES256'].includes(header.alg));
            assert.ok(parts[2], 'Wrong-audience token must be signed');
            assert.equal(claims.aud, serviceIdentity.audience);
            assert.equal(claims.azp, serviceIdentity.clientId);
          }
          return response;
        }
        workerCalls++;
        assert.deepEqual(JSON.parse(options.body), buildNativeDispatch(snapshot, input, context).execute);
        const headers = { ...options.headers };
        if (mode === 'missing') delete headers.authorization;
        if (mode === 'malformed') headers.authorization = 'Bearer malformed';
        if (mode === 'unsigned') {
          const payload = headers.authorization.slice(7).split('.')[1];
          assert.ok(payload, 'Issuer must return a JWS for the unsigned-token case');
          headers.authorization = `Bearer ${Buffer.from('{"alg":"none"}').toString('base64url')}.${payload}.`;
        }
        const response = await fetch(url, { ...options, headers });
        observedStatus = response.status;
        return response;
      } });
    const response = await dispatcher(snapshot, input, context);
    assert.equal(tokenCalls, 1, 'Must acquire a token from the real issuer');
    assert.equal(workerCalls, 1, 'Must send exactly one request to the real worker');
    assert.ok(observedStatus, 'Must receive an HTTP response from the worker');
    return { response, observedStatus };
  };
  await t.test('valid service identity executes the configured artifact', async () => {
    const { response, observedStatus } = await invoke('valid');
    assert.ok(observedStatus >= 200 && observedStatus < 300);
    assert.equal(response.status, 'success');
    assert.deepEqual(response.result, expectedResult);
  });
  for (const mode of ['missing', 'malformed', 'unsigned', 'wrong-audience']) {
    await t.test(`${mode} token reaches the worker and is refused`, async () => {
      const { response, observedStatus } = await invoke(mode, mode === 'wrong-audience'
        ? { ...identity, audience: process.env.NATIVE_WORKER_WRONG_AUDIENCE } : identity);
      assert.ok([401, 403].includes(observedStatus), `Worker must refuse authentication, received HTTP ${observedStatus}`);
      assert.equal(response.status, 'failure');
    });
  }
});
