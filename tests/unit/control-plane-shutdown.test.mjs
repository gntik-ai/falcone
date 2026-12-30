import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { server, closeControlPlaneServer } from '../../apps/control-plane/server.mjs';

test('shutdown drains an in-flight request without the normal keep-alive wait', { timeout: 5000 }, async (t) => {
  const keepAliveTimeout = server.keepAliveTimeout;
  t.after(() => { server.keepAliveTimeout = keepAliveTimeout; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const accepted = once(server, 'connection');
  const socket = net.connect(server.address().port, '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  let response = '';
  socket.on('data', chunk => { response += chunk; });
  const [serverSocket] = await accepted;
  const received = once(serverSocket, 'data');
  // Metrics responds without a database; this test only exercises HTTP draining.
  socket.write('GET /metrics HTTP/1.1\r\nHost: localhost\r\n');
  // Wait until the server has received the partial request before starting shutdown.
  await received;
  const closed = closeControlPlaneServer();
  const ended = once(socket, 'end');
  socket.write('Connection: keep-alive\r\n\r\n');
  await ended;
  await closed;
  assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(response, /\r\n0\r\n\r\n$/, 'the chunked response is complete');
});
