import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identity, invoke, token } from './fixtures.mjs';

test('header-spoofing.test.mjs: spoofed headers cannot replace verified identity', async () => {
  const { response, calls } = await invoke(`Bearer ${token()}`, {}, {
    'X-Tenant-Id': 'tenant-b', 'X-Workspace-Id': 'workspace-b',
    'X-User-Id': 'user-b', 'X-Forwarded-User': 'user-b',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [identity]);
});
test('header-spoofing.test.mjs: identity headers cannot authenticate a request', async () => {
  const { response, calls } = await invoke(undefined, {}, {
    'X-Tenant-Id': 'tenant-a', 'X-Workspace-Id': 'workspace-a',
    'X-User-Id': 'user-a', 'X-Forwarded-User': 'user-a',
  });
  assert.equal(response.status, 401);
  assert.deepEqual(calls, []);
});

test('header-spoofing.test.mjs: duplicate authorization headers fail closed', async () => {
  const { response, calls } = await invoke(`Bearer ${token()}`, {}, { authorization: `Bearer ${token()}` });
  assert.equal(response.status, 401);
  assert.deepEqual(calls, []);
});
