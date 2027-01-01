import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';

const limitBytes = 4_000_000;
const flowPath = '/v1/flows/workspaces/workspace-a/flows';

function post(port, path, body, headers = {}) {
  return new Promise(resolve => {
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json',
        'content-length': body.length, ...headers },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        text: Buffer.concat(chunks).toString() }));
      res.on('error', error => resolve({ error: error.code }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('Request timed out')));
    req.on('error', error => resolve({ error: error.code ?? error.message }));
    req.end(body);
  });
}

function jsonBytes(size) {
  return Buffer.from(`{"text":"${'x'.repeat(size - 11)}"}`);
}

test('executor body readers return JSON 413 instead of resetting oversized requests', { timeout: 30000 }, async t => {
  const calls = [];
  const server = createControlPlaneServer({
    registry: {},
    jwtVerifier: { verify: async () => ({ tenantId: 'tenant-a', actorId: 'actor-a', roles: ['tenant_owner'] }) },
    flowExecutor: { executeFlows: async params => { calls.push(params); return { accepted: true }; } },
    logger: { error() {} },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;
  const small = jsonBytes(limitBytes - 1);
  const oversized = jsonBytes(5_000_000);
  assert.equal(small.length, limitBytes - 1);
  assert.equal(oversized.length, 5_000_000);

  for (const reader of [
    { name: 'JSON flow body', path: flowPath, status: 201 },
    { name: 'raw webhook body', path: '/v1/flows/workspaces/workspace-a/triggers/webhooks/trigger-a', status: 202 },
    { name: 'byte body for idempotent flow creation', path: flowPath,
      headers: { 'idempotency-key': 'body-limit-regression' }, status: 503 },
  ]) {
    await t.test(reader.name, async () => {
      const before = calls.length;
      const accepted = await post(port, reader.path, small, reader.headers);
      assert.equal(accepted.status, reader.status, JSON.stringify(accepted));
      if (reader.headers) {
        // No persistence dependency: reaching reservation proves the byte reader completed.
        assert.equal(JSON.parse(accepted.text).code, 'IDEMPOTENCY_UNAVAILABLE');
      } else {
        assert.equal(calls.length, before + 1);
        if (reader.status === 202) assert.deepEqual(Buffer.from(calls.at(-1).rawBody), small);
        else assert.equal(calls.at(-1).body.text.length, small.length - 11);
      }
      const processed = calls.length;
      const response = await post(port, reader.path, oversized, reader.headers);
      assert.equal(response.status, 413,
        `${reader.name}: expected HTTP 413 BODY_TOO_LARGE on an open connection; received ${JSON.stringify(response)}`);
      assert.match(response.headers['content-type'], /application\/json/);
      assert.deepEqual(JSON.parse(response.text), {
        code: 'BODY_TOO_LARGE', message: 'BODY_TOO_LARGE', limitBytes,
      });
      assert.equal(calls.length, processed, 'Oversized bodies must not reach the flow executor');
    });
  }
});
