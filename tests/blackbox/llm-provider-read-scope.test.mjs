import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from '../helpers/http-request.mjs';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { createConnectionRegistry } from '../../apps/control-plane-executor/src/runtime/connection-registry.mjs';
import { createLlmExecutor } from '../../apps/control-plane-executor/src/runtime/llm-executor.mjs';
import { config, headers, singular, withLlmServer } from './helpers/llm-connections.mjs';

// #2365: the console reads the default provider; another tenant or workspace must not.
const foreignWorkspace = { 'x-actor-roles': 'workspace_admin', 'x-workspace-id': 'other' };

test('the default provider is read back without any key', async () => {
  await withLlmServer(async request => {
    await request('PUT', singular, { ...config, apiKey: 'never-stored' });
    const read = await request('GET', singular);
    assert.equal(read.status, 200);
    assert.equal(read.body.endpoint, config.endpoint);
    assert.equal(JSON.stringify(read.body).includes('never-stored'), false);
  });
});

test('a caller scoped to another workspace can neither read nor change the provider', async () => {
  const registry = createConnectionRegistry({ resolveConnection: () => { throw new Error('Unexpected data-plane access'); } });
  const llmExecutor = createLlmExecutor({ endpointResolver: async () => ['93.184.216.34'] });
  await llmExecutor.setProvider('shared', { ...config, tenantId: 'tenant-a' });
  const server = createControlPlaneServer({ registry, llmExecutor, logger: { error() {} } });
  try {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const result = await httpRequest(server, { method, path: singular, headers: { ...headers, ...foreignWorkspace }, body: JSON.stringify({ ...config, defaultModel: 'changed' }) });
      assert.equal(result.status, 403, method);
    }
    assert.equal((await llmExecutor.getProvider('shared', 'tenant-a')).defaultModel, config.defaultModel);
  } finally { server.close(); await registry.end(); }
});

test('another tenant does not see the provider of the same workspace identifier', async () => {
  await withLlmServer(async request => {
    await request('PUT', singular, config);
    const read = await request('GET', singular, undefined, { 'x-tenant-id': 'tenant-b' });
    assert.equal(read.status, 404);
    assert.equal(read.body.code, 'LLM_PROVIDER_NOT_FOUND');
  });
});
