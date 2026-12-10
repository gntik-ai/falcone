import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMain } from '../../apps/fn-runtime/server.mjs';

const run = (source) => resolveMain(source, {}, {}, {});

test('tenant require denies every module outside the allow-list', async () => {
  for (const name of ['child_process', 'net', 'tls', 'fs', 'fs/promises', 'vm', 'module', 'constructor', './server.mjs']) {
    for (const specifier of [name, `node:${name}`]) {
      await assert.rejects(run(`function main() { return require(${JSON.stringify(specifier)}); }`),
        /Module is unavailable to tenant functions/);
    }
  }
});

test('tenant dynamic imports cannot load Node modules', async () => {
  for (const name of ['child_process', 'node:net', 'node:fs', 'node:path']) {
    await assert.rejects(run(`async function main() { await import(${JSON.stringify(name)}); }`), /module/i);
  }
});

test('tenant process exposes only projected environment data', async () => {
  await assert.rejects(run('function main() { return process.binding("fs"); }'), /not a function/);
  const fields = await resolveMain('function main() { return [Object.keys(process), Object.keys(process.env)]; }',
    {}, {}, {}, { APP_SETTING: 'example' });
  assert.deepEqual(fields, [['env'], ['APP_SETTING']]);
});

test('tenant functions can use allow-listed modules and return asynchronous results', async () => {
  const result = await run(`
    module.exports.main = async () => {
      const path = require('node:path');
      const querystring = require('querystring');
      return { file: path.join('a', 'b'), query: querystring.stringify({ name: 'hello world' }) };
    };
  `);
  assert.deepEqual(result, { file: 'a/b', query: 'name=hello%20world' });
});

test('tenant functions can read a fetch response through the host boundary', async () => {
  const result = await run(`
    async function main() {
      const response = await fetch('data:application/json,{"value":42}');
      return { status: response.status, type: response.headers.get('Content-Type'), body: await response.json() };
    }
  `);
  assert.deepEqual(result, { status: 200, type: 'application/json', body: { value: 42 } });
});
