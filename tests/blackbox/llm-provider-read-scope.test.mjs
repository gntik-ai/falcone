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

// #2417: the console also reads connections, prices, the limit and the spending.
test('a member of another workspace sees and changes no connection, price, limit or spending', async () => {
  const registry = createConnectionRegistry({ resolveConnection: () => { throw new Error('Unexpected data-plane access'); } });
  const llmExecutor = createLlmExecutor({ endpointResolver: async () => ['93.184.216.34'] });
  await llmExecutor.setProvider('shared', { ...config, tenantId: 'tenant-a' });
  await llmExecutor.putBudget('shared', { tenantId: 'tenant-a', currency: 'USD', limitMicros: '1500' });
  const server = createControlPlaneServer({ registry, llmExecutor, logger: { error() {} } });
  const usage = '/v1/workspaces/shared/llm-usage';
  const connections = '/v1/workspaces/shared/llm-providers';
  const reads = [connections, `${connections}/default`, `${connections}/default/models`, usage, `${usage}/budget`, `${usage}/prices`, `${usage}/summary`, `${usage}/ledger`];
  const writes = [['POST', connections], ['PUT', `${connections}/default`], ['DELETE', `${connections}/default`], ['PUT', `${usage}/budget`], ['DELETE', `${usage}/budget`], ['PUT', `${usage}/prices`]];
  const call = (method, path, identity) => httpRequest(server, { method, path, headers: { ...headers, ...identity }, body: JSON.stringify({ ...config, connectionId: 'intruder', currency: 'USD', limitMicros: '0', entries: [] }) });
  // A list of workspaces with no single bound one: only the workspace-scope rule can refuse it.
  const memberships = list => ({ 'x-workspace-id': '', 'x-workspace-ids': list });
  try {
    for (const role of ['workspace_admin', 'workspace_viewer', 'tenant_developer', 'tenant_viewer']) {
      for (const identity of [{ 'x-actor-roles': role, ...memberships('other') }, { 'x-actor-roles': role, 'x-workspace-id': 'other' }]) {
        for (const path of reads) assert.equal((await call('GET', path, identity)).status, 403, `${role} GET ${path}`);
        for (const [method, path] of writes) assert.equal((await call(method, path, identity)).status, 403, `${role} ${method} ${path}`);
      }
    }
    for (const path of reads) assert.equal((await call('GET', path, { 'x-actor-roles': 'tenant_viewer', ...memberships('shared') })).status, 200, path);
    assert.equal((await llmExecutor.getBudget('shared', { tenantId: 'tenant-a' })).limitMicros, '1500');
    assert.deepEqual((await llmExecutor.listConnections('shared', 'tenant-a')).map(item => item.connectionId), ['default']);
  } finally { server.close(); await registry.end(); }
});
