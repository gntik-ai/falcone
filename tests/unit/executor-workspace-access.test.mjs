import test from 'node:test';
import assert from 'node:assert/strict';
import { createControlPlaneServer, buildRoutes, executorRouteScope } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { canAccessWorkspace } from '../../apps/control-plane/workspace-authz.mjs';

const own = 'workspace-a', other = 'workspace-b', foreign = 'workspace-foreign';
const roles = [undefined, 'workspace_viewer', 'workspace_developer', 'workspace_admin', 'workspace_owner',
  'tenant_developer', 'tenant_viewer', 'tenant_admin', 'tenant_owner', 'platform_admin', 'superadmin'];
const flow = w => `/v1/flows/workspaces/${w}/flows/flow`;
const routes = [
  ['GET', w => `/v1/flows/workspaces/${w}/flows`],
  ['GET', w => `${flow(w)}/versions`],
  ['GET', w => `${flow(w)}/executions`],
  ['GET', w => `${flow(w)}/executions/run`],
  ['POST', w => `${flow(w)}/executions`, 'run'],
  ['POST', w => `${flow(w)}/executions/run/cancellations`, 'run'],
  ['POST', w => `${flow(w)}/executions/run/retries`, 'run'],
  ['POST', w => `${flow(w)}/executions/run/signals/approve`],
  ['GET', w => `${flow(w)}/schedule`],
  ['POST', w => `${flow(w)}/schedule/pause`, 'run'],
  ['POST', w => `${flow(w)}/schedule/resume`, 'run'],
  ['POST', w => `${flow(w)}/schedule/trigger`, 'run'],
  ['GET', w => `${flow(w)}/webhooks`],
  ['POST', w => `${flow(w)}/webhooks/hook/rotate-secret`, 'run'],
  ['POST', w => `${flow(w)}/webhooks/hook/pause`, 'run'],
  ['POST', w => `${flow(w)}/webhooks/hook/resume`, 'run'],
  ['GET', w => `/v1/flows/workspaces/${w}/task-types`],
  ['GET', w => `/v1/workspaces/${w}/llm-providers`],
  ['GET', w => `/v1/workspaces/${w}/embedding-providers`],
  ['GET', w => `/v1/functions/workspaces/${w}/actions`],
  ['GET', w => `/v1/workspaces/${w}/llm-usage/summary`],
  ['GET', w => `/v1/mongo/workspaces/${w}/data/db/collections/items/documents`],
  ['GET', w => `/v1/postgres/workspaces/${w}/data/db/schemas/public/tables/items/rows`],
  ['GET', w => `/v1/mcp/workspaces/${w}/servers`],
  ['POST', w => `/v1/mcp/workspaces/${w}/servers/server/rpc`],
  ['GET', w => `/v1/events/workspaces/${w}/topics`],
  ['GET', w => `/v1/realtime/workspaces/${w}/data/db/collections/items/changes`],
  ['GET', w => `/v1/realtime/workspaces/${w}/data/db/schemas/public/tables/items/changes`],
  ['GET', w => `/v1/flows/workspaces/${w}/executions/run/events`],
];

// A sentinel proves authorized requests cross the gate without opening streams or dependencies.
function fixture(identity) {
  const calls = [];
  function reached(...args) {
    calls.push(args);
    throw Object.assign(new Error('Handler reached'), { statusCode: 418, code: 'HANDLER_REACHED' });
  }
  const executor = new Proxy({}, { get: () => reached });
  const server = createControlPlaneServer({
    registry: executor, mongoExecutor: executor, eventsExecutor: executor, functionsExecutor: executor, llmExecutor: executor, embeddingExecutor: executor,
    flowExecutor: executor, flowMonitoringExecutor: executor, mcpEngine: executor,
    realtimeExecutor: executor, pgRealtimeExecutor: executor,
    publicFlowHooks: { list: reached, manage: reached },
    resolveWorkspaceTenant: async w => w === foreign ? 'foreign-tenant' : 'tenant',
    jwtVerifier: { verify: async () => identity },
    apiKeyStore: { verifyKey: async () => ({ ...identity, keyType: 'anon', keyId: 'fixture-key', dbRole: 'anon' }) },
    logger: { error() {} },
  });
  return { server, calls };
}
async function serve(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

for (const role of roles) for (const workspaceIds of [undefined, [own]]) {
  test(`workspace gate: ${role ?? 'no role'}, ${workspaceIds ? 'listed' : 'no workspace claim'}`, async t => {
    const identity = { tenantId: 'tenant', actorId: 'named-approver', roles: role ? [role] : [], workspaceIds,
      ...(role === 'superadmin' ? { actorType: 'superadmin' } : {}) };
    const { server, calls } = fixture(identity), base = await serve(t, server);
    for (const workspaceId of [own, other, foreign]) for (const [method, path, action] of routes) {
      const access = workspaceId !== foreign && Boolean(role) && (['tenant_admin', 'tenant_owner', 'platform_admin', 'superadmin'].includes(role)
        || workspaceIds?.includes(workspaceId));
      if (workspaceId !== foreign) assert.equal(canAccessWorkspace(identity,
        { tenant_id: 'tenant', workspace_id: workspaceId }, ['flow.read']), Boolean(access));
      const previousCalls = calls.length;
      const mayRun = ['workspace_developer', 'workspace_admin', 'workspace_owner', 'tenant_admin', 'tenant_owner', 'platform_admin', 'superadmin'].includes(role);
      const mcpBindingDenied = path(workspaceId).includes('/mcp/') && workspaceIds
        && !workspaceIds.includes(workspaceId) && !['tenant_admin', 'tenant_owner'].includes(role);
      const denied = !access || mcpBindingDenied || (action === 'run' && !mayRun);
      const response = await fetch(base + path(workspaceId), {
        method, headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({ workspaceId: own }) } : {}),
      });
      const raw = await response.text();
      const body = raw && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : { stream: raw };
      const label = `${method} ${path(workspaceId)}: ${JSON.stringify(body)}`;
      if (denied) {
        assert.equal(response.status, 403, label);
        assert.equal(calls.length, previousCalls, 'Denied requests must not reach a handler or open a stream');
        assert.equal(body.code, workspaceId === foreign && !mcpBindingDenied ? 'CROSS_TENANT_VIOLATION' : 'FORBIDDEN', label);
      } else {
        assert.notEqual(response.status, 403, label);
        assert.notEqual(response.status, 404, label);
      }
    }
  });
}

for (const kind of ['api-key', 'service-account', 'internal']) {
  test(`${kind} keeps workspace binding on normal and query-key streams`, async t => {
    const identity = { tenantId: 'tenant', workspaceId: own, credentialWorkspaceId: own, scopes: ['data:read', 'data:write'],
      ...(kind === 'internal' ? { actorType: 'internal' } : {}),
      ...(kind === 'service-account' ? { serviceAccount: true, roles: ['workspace_service_account'] } : {}) };
    const { server, calls } = fixture(identity), base = await serve(t, server);
    for (const workspaceId of [own, other, foreign]) for (const [method, path] of routes) {
      const queryKey = kind === 'api-key' && path(workspaceId).match(/changes$|events$/);
      const response = await fetch(base + path(workspaceId) + (queryKey ? '?apikey=flc_fixture' : ''), {
        method, headers: queryKey ? {} : { authorization: kind === 'api-key' ? 'ApiKey flc_fixture' : 'Bearer fixture', 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      const raw = await response.text();
      const body = raw && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : { stream: raw };
      const rpcDenial = workspaceId === other && path(workspaceId).endsWith('/rpc');
      assert.ok((rpcDenial ? [202] : workspaceId === own ? [200, 202, 418] : [403]).includes(response.status), `${kind} ${path(workspaceId)}: ${JSON.stringify(body)}`);
    }
    assert.ok(calls.length > 0);
  });
}

test('all registered executor routes have a scope classification; unknown routes fail closed', () => {
  const enabled = {};
  const routes = buildRoutes(enabled, enabled, enabled, enabled, enabled, enabled, enabled, enabled,
    enabled, enabled, enabled, enabled, enabled, 'http://control-plane', undefined, enabled, undefined, undefined, undefined, enabled);
  assert.ok(routes.length > 100);
  assert.equal(routes.filter(([, , template]) => template.startsWith('/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks')).length, 5);
  for (const [, , template, , opts] of routes) {
    assert.ok(executorRouteScope(template, opts), template);
    if (opts?.noAuth) assert.equal(template, 'health', 'Only health routes bypass authentication');
  }
  assert.equal(executorRouteScope('/v1/new-family/{id}'), undefined);
});

test('an internal call retains access without workspace membership claims', async t => {
  const { server } = fixture({ tenantId: 'tenant', actorType: 'internal' });
  const base = await serve(t, server);
  for (const workspaceId of [own, other]) {
    const response = await fetch(base + flow(workspaceId) + '/executions', {
      method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(response.status, 418);
    await response.json();
  }
});

test('a service account cannot use a tenant administrator role to invent workspace access', async t => {
  const { server, calls } = fixture({ tenantId: 'tenant', actorType: 'service_account', roles: ['tenant_admin'] });
  const base = await serve(t, server);
  const response = await fetch(base + flow(own), { headers: { authorization: 'Bearer fixture' } });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'FORBIDDEN');
  assert.equal(calls.length, 0);
});

for (const kind of ['api-key', 'service-account', 'person']) {
  for (const notification of [false, true]) test(`hosted MCP workspace mismatch: ${kind}, notification=${notification}`, async t => {
    const identity = { tenantId: 'tenant', workspaceId: own, credentialWorkspaceId: own,
      roles: ['workspace_admin'], ...(kind === 'service-account' ? { serviceAccount: true } : {}) };
    const { server, calls } = fixture(identity), base = await serve(t, server);
    const response = await fetch(`${base}/v1/mcp/workspaces/${other}/servers/server/rpc`, {
      method: 'POST', headers: { authorization: kind === 'api-key' ? 'ApiKey flc_fixture' : 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', ...(notification ? {} : { id: 1 }) }),
    });
    assert.equal(response.status, kind === 'person' ? 403 : notification ? 202 : 200);
    if (kind === 'person') assert.equal((await response.json()).code, 'FORBIDDEN');
    else if (!notification) assert.deepEqual((await response.json()).error, { code: -32001, message: 'No such MCP server for this tenant/workspace.' });
    assert.equal(calls.length, 0);
  });
}

for (const [label, role, workspaceIds, denied] of [
  ['listed workspace administrator', 'workspace_admin', [own], false],
  ['unlisted workspace administrator', 'workspace_admin', [other], true],
  ['tenant administrator', 'tenant_admin', undefined, false],
]) {
  test(`identity-scoped column DDL: ${label}`, async t => {
    const { server, calls } = fixture({ tenantId: 'tenant', workspaceId: own, roles: [role], workspaceIds });
    const base = await serve(t, server);
    const response = await fetch(`${base}/v1/postgres/databases/db/schemas/public/tables/items/columns`, {
      method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'title', type: 'text', workspaceId: other }),
    });
    const body = await response.json();
    assert.equal(response.status, denied ? 403 : 418, JSON.stringify(body));
    assert.equal(body.code, denied ? 'FORBIDDEN' : 'HANDLER_REACHED');
    assert.equal(calls.length, denied ? 0 : 1);
  });
}
