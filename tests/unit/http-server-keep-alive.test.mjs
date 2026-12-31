import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { server as controlPlane } from '../../apps/control-plane/server.mjs';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';

// Read a complete health response without closing or replacing the TCP connection.
function healthRequest(socket) {
  return new Promise((resolve, reject) => {
    let response = '';
    const timer = setTimeout(() => finish(new Error('Timed out reading /healthz')), 2000);
    function finish(error) {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', finish);
      socket.off('end', onEnd);
      if (error) reject(error);
      else resolve(response);
    }
    function onEnd() { finish(new Error('Server closed the connection before answering /healthz')); }
    function onData(chunk) {
      response += chunk.toString('latin1');
      const split = response.indexOf('\r\n\r\n');
      if (split === -1) return;
      const headers = response.slice(0, split);
      const body = response.slice(split + 4);
      const length = /content-length:\s*(\d+)/i.exec(headers);
      if ((length && Buffer.byteLength(body) >= Number(length[1])) ||
          (/transfer-encoding:\s*chunked/i.test(headers) && body.endsWith('\r\n0\r\n\r\n'))) finish();
    }
    socket.on('data', onData);
    socket.once('error', finish);
    socket.once('end', onEnd);
    socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
  });
}

test('Falcone servers keep idle proxy connections for 75 seconds and the console answers after 6.5 seconds', { timeout: 20000 }, async (t) => {
  const failures = [];
  const executor = createControlPlaneServer({ registry: {} });
  for (const [name, server] of [['control-plane', controlPlane], ['control-plane-executor', executor]]) {
    if (server.keepAliveTimeout < 75000) failures.push(`${name}: keepAliveTimeout must be >= 75000 ms; got ${server.keepAliveTimeout}`);
    if (server.headersTimeout <= server.keepAliveTimeout) failures.push(`${name}: headersTimeout must exceed keepAliveTimeout; got ${server.headersTimeout} <= ${server.keepAliveTimeout}`);
  }

  const root = await mkdtemp(join(tmpdir(), 'falcone-keep-alive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../apps/web-console-next/static-server.mjs', import.meta.url))], {
    env: { ...process.env, WEB_CONSOLE_STATIC_ROOT: root, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  });
  const port = await new Promise((resolve, reject) => {
    let output = '';
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Static server exited (${code}): ${stderr}`)));
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = /web-console static server on :(\d+)/.exec(output);
      if (match) resolve(Number(match[1]));
    });
  });
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  assert.match(await healthRequest(socket), /^HTTP\/1\.1 200 OK\r\n/, 'initial /healthz succeeds');
  await delay(6500);
  if (socket.destroyed || socket.readableEnded) {
    failures.push('web-console static server closed the idle TCP connection within 6.5 seconds; it must stay open and answer a second GET /healthz');
  } else {
    assert.match(await healthRequest(socket), /^HTTP\/1\.1 200 OK\r\n/, 'the same idle TCP connection answers a second /healthz');
  }
  assert.deepEqual(failures, [], 'Falcone must outlive the proxy idle timeout to prevent POST 502 responses');
});
