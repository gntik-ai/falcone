import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

test('immutable main script is compressed at most once across fresh and concurrent Brotli visits', { timeout: 120000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'falcone-compression-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  const script = Buffer.from('globalThis.consoleFixture = "falcone console main script";\n'.repeat(40000));
  await writeFile(join(root, 'assets/app.fixture.js'), script);
  await writeFile(join(root, 'assets/app.fixture.js.br'), 'finished Brotli copy');
  await writeFile(join(root, 'assets/app.fixture.js.gz'), 'finished gzip copy');
  await writeFile(join(root, 'assets/plain.js'), script);
  await writeFile(join(root, 'index.html'), '<!doctype html><div id="root"></div>');

  // Observe real compression calls without replacing their work or relying on wall-clock timing.
  const preload = join(root, 'observe-compression.cjs');
  await writeFile(preload, `
const zlib = require('node:zlib');
const { syncBuiltinESMExports } = require('node:module');
const original = zlib.brotliCompress;
zlib.brotliCompress = function (...args) {
  process.stdout.write('BROTLI_COMPRESSION_CALL\\n');
  process.stdout.write('BROTLI_QUALITY ' + JSON.stringify(args[1]?.params?.[zlib.constants.BROTLI_PARAM_QUALITY] ?? null) + '\\n');
  return original.apply(this, args);
};
syncBuiltinESMExports();
`);
  const child = spawn(process.execPath, [
    '--require', preload,
    fileURLToPath(new URL('../../apps/web-console-next/static-server.mjs', import.meta.url))
  ], {
    env: { ...process.env, WEB_CONSOLE_STATIC_ROOT: root, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Static server did not start: ${stderr}`)), 10000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/web-console static server on :(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Static server exited (${code}): ${stderr}`));
    });
  });

  function visit(encoding = 'br, gzip', path = '/assets/app.fixture.js') {
    return new Promise((resolve, reject) => {
      const req = http.get({
        hostname: '127.0.0.1', port, path,
        headers: { 'accept-encoding': encoding }, agent: false
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.setTimeout(30000, () => req.destroy(new Error('Asset request timed out')));
    });
  }

  const responses = [];
  for (let visitNumber = 0; visitNumber < 10; visitNumber += 1) responses.push(await visit());
  responses.push(...await Promise.all(Array.from({ length: 10 }, () => visit())));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-encoding'], 'br');
    assert.equal(response.headers.vary, 'Accept-Encoding');
    assert.equal(response.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.deepEqual(brotliDecompressSync(response.body), script);
  }
  const qualities = [...stdout.matchAll(/BROTLI_QUALITY (.+)/g)].map((match) => JSON.parse(match[1]));
  assert.ok(qualities.length > 0, 'Observe the first Brotli compression');
  for (const quality of qualities) {
    assert.equal(quality, 5, 'The first visitor must use explicit fast Brotli quality 5, never default quality 11');
  }

  for (const encoding of ['gzip', 'br', 'gzip']) {
    const response = await visit(encoding);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-encoding'], encoding);
    const decompress = encoding === 'br' ? brotliDecompressSync : gunzipSync;
    assert.deepEqual(decompress(response.body), script);
  }
  const identity = await visit('identity');
  assert.equal(identity.status, 200);
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.deepEqual(identity.body, script);
  for (const suffix of ['br', 'gz']) {
    assert.equal((await visit('identity', `/assets/app.fixture.js.${suffix}`)).status, 404);
  }

  const compressionCalls = stdout.split('BROTLI_COMPRESSION_CALL\n').length - 1;
  assert.ok(compressionCalls <= 1,
    `Immutable main script must be compressed at most once, so fresh visitors do not repeat compression; observed ${compressionCalls} Brotli calls for 20 visits`);

  const plain = await visit('br', '/assets/plain.js');
  assert.equal(plain.status, 200);
  assert.deepEqual(brotliDecompressSync(plain.body), script);
});
