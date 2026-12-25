import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRuntimeServer } from '../../../fn-runtime/server.mjs';
import { invokeKnative } from '../../function-executor.mjs';
import { createNativeDispatcher } from '../../serverless-native-dispatch.mjs';
import { invocationFixture, installInvocationFixture } from '../../../../tests/helpers/function-invocation-fixture.mjs';
import { nativeFixture, workerResult, identity, tokenResponse } from '../../../../tests/support/native-dispatch-fixture.mjs';

const base = new URL('../../../../docs/contracts/serverless/contract-inventory/v1/', import.meta.url);
const bytes = path => readFileSync(new URL(path, base));
const read = path => JSON.parse(bytes(path));

test('native and production invokeKnative replay every pinned #2143 case', async t => {
  assert.equal(createHash('sha256').update(bytes('manifest.json')).digest('hex'), 'e6513ab854838f4096a19672430b5621288cb77e8bff8e3bc04d919d11599fc8');
  for (const [path, digest] of Object.entries(read('manifest.json').files)) {
    assert.equal(createHash('sha256').update(bytes(path)).digest('hex'), digest);
  }
  const signing = invocationFixture();
  installInvocationFixture(t, signing);
  const previous = process.env.FN_SRC;
  t.after(() => { if (previous === undefined) delete process.env.FN_SRC; else process.env.FN_SRC = previous; });
  t.mock.method(console, 'error', () => {});
  const target = { audience: 'fixture', tenantId: 'tenant', workspaceId: 'workspace' };
  const caller = { ...target, principal: 'fixture', actorType: 'tenant_member', roles: [] };
  // Only redirect the production transport's fixed Service port to this listener.
  const request = http.request;
  let port;
  let authorizationMode;
  t.mock.method(http, 'request', (options, callback) => {
    const headers = { ...options.headers };
    if (authorizationMode === 'absent') delete headers.authorization;
    return request({ ...options, headers, host: '127.0.0.1', port }, callback);
  });
  for (const entry of read('index.json').fixtures) {
    await t.test(entry.id, async () => {
      const fixture = read(entry.path);
      authorizationMode = fixture.request.authorizationMode;
      process.env.FN_SRC = fixture.handler;
      const server = createRuntimeServer({ ...signing.env, K_SERVICE: target.audience,
        FN_TENANT_ID: target.tenantId, FN_WORKSPACE_ID: target.workspaceId });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      port = server.address().port;
      try {
        const authorized = fixture.request.authorizationMode === 'signed';
        const knative = await invokeKnative('fixture', fixture.request.body, {
          ...target, caller, audience: authorized ? target.audience : 'other',
        });
        const { snapshot, context } = nativeFixture();
        const native = createNativeDispatcher({ workerUrl: 'http://worker/execute', identity, fetchImpl: async (url, options) => {
          if (String(url) === identity.tokenUrl) return tokenResponse();
          assert.deepEqual(JSON.parse(options.body).params, { __ow_path: '/', ...fixture.request.body });
          if (!authorized) return Response.json(fixture.response.body, { status: 401 });
          const legacy = fixture.response.body;
          const result = workerResult(JSON.parse(options.body), {
            statusCode: 200, ...(legacy.result == null ? {} : { body: legacy.result }),
          });
          result.logs = legacy.logs;
          if (legacy.status === 'failure') Object.assign(result, {
            status: 'failure', class: 'non_retryable', result: {
              status: 500, code: 'execution_failed', message: legacy.result.error,
              detail: { reason: 'handler_failed' }, retryable: false,
            },
          });
          return Response.json(result);
        } });
        const actual = await native(snapshot, { parameters: fixture.request.body }, context);
        const stable = ({ durationMs, workerStatus, outcome, error, ...envelope }) => envelope;
        assert.deepEqual(stable(actual), stable(knative));
        assert.equal(knative.status, authorized ? fixture.response.body.status : 'failure');
      } finally { await new Promise(resolve => server.close(resolve)); }
    });
  }
});
