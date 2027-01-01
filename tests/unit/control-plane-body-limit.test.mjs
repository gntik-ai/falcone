import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { PYTHON_DEPLOY_BODY_LIMIT } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { startMetricsServer, TENANT } from './helpers/control-plane-metrics-server.mjs';

test('oversized bodies receive JSON 413 after complete uploads through the console proxy', { timeout: 60000 }, async (t) => {
  const { server, token } = await startMetricsServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const proxy = spawn(process.execPath, ['apps/web-console-next/static-server.mjs'], {
    env: { ...process.env, PORT: '0', GATEWAY_UPSTREAM: `127.0.0.1:${server.address().port}` },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => { const exited = once(proxy, 'exit'); proxy.kill(); await exited; });
  const port = await new Promise((resolve, reject) => {
    let output = '';
    proxy.on('error', reject);
    proxy.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/static server on :(\d+)/);
      if (match) resolve(Number(match[1]));
    });
    proxy.once('exit', () => reject(new Error('Proxy exited before listening')));
  });
  const cases = [
    ['GET', `/v1/tenants/${TENANT}`, 8e6, 'BODY_TOO_LARGE', [9000000, 20000000], 10],
    ['PUT', '/v1/storage/buckets/private/objects/large.bin', 8e6, 'BODY_TOO_LARGE', [9000000, 20000000], 10],
    ['POST', '/v1/internal/function-builds/test/result', PYTHON_DEPLOY_BODY_LIMIT, 'COMPONENT_TOO_LARGE', [PYTHON_DEPLOY_BODY_LIMIT + 1], 1],
  ];
  for (const [method, path, limit, code, sizes, attempts] of cases) {
    for (const size of sizes) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const response = await new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, path, method,
            headers: { authorization: `Bearer ${token()}`, 'transfer-encoding': 'chunked' } }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
          });
          req.on('error', reject);
          void (async () => {
            const chunk = Buffer.alloc(1000000, 65);
            for (let sent = 0; sent < size; sent += chunk.length) {
              if (!req.write(chunk.subarray(0, Math.min(chunk.length, size - sent)))) await once(req, 'drain');
            }
            req.end();
          })().catch(reject);
        });
        assert.equal(response.status, 413, response.body);
        assert.match(response.headers['content-type'], /application\/json/);
        const body = JSON.parse(response.body);
        assert.equal(body.code, code);
        assert.equal(body.limitBytes, limit);
      }
    }
  }
});
