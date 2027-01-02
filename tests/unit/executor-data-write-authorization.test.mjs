import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRoutes, executorRouteAction, createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';

const pg = '/v1/postgres/workspaces/workspace/data/db/schemas/public/tables/items';
const mongo = '/v1/mongo/workspaces/workspace/data/db/collections/items/documents';
// Include optional families so new routes cannot escape the coverage check below.
const routes = buildRoutes(...Array(21).fill({}));
const writes = routes
  .filter(([method, , template]) => ['database.write', 'function.deploy', 'function.invoke'].includes(executorRouteAction(method, template))
    && (template.startsWith('/v1/postgres/') || template.startsWith('/v1/mongo/') || template.startsWith('/v1/functions/')))
  .map(([method, , template]) => [method, template.replace(/\{([^}]+)\}/g, (_, key) => ({
    workspaceId: 'workspace', db: 'db', schema: 'public', table: 'items',
    collection: 'items', documentId: 'item', actionId: 'action',
  })[key])]);
// Both public spellings share one registered route and authorization policy.
writes.push(['POST', `${pg}/rows/bulk/insert`]);
const reads = [['GET', `${pg}/rows`], ['POST', `${pg}/search`], ['GET', mongo]];

for (const role of ['workspace_viewer', 'workspace_operator', 'workspace_developer', 'workspace_admin', 'workspace_owner', 'tenant_admin', 'platform_admin', 'superadmin']) {
  test(`executor data mutations enforce database permissions for ${role}`, async (t) => {
    let calls = 0;
    const reached = () => {
      calls++;
      throw Object.assign(new Error('Handler reached'), { statusCode: 418, code: 'HANDLER_REACHED' });
    };
    const server = createControlPlaneServer({
      registry: { withWorkspaceClient: reached },
      mongoExecutor: { executeMongoData: reached },
      functionsExecutor: { executeFunctions: reached },
      jwtVerifier: { verify: async () => ({
        tenantId: 'tenant', actorId: 'actor',
        roles: ['tenant_developer', role], workspaceIds: ['workspace'],
      }) },
      resolveWorkspaceTenant: async () => 'tenant',
      logger: { error() {} },
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const [method, path] of [...writes, ...reads]) {
      const before = calls;
      const response = await fetch(base + path, {
        method,
        headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
        ...(method !== 'GET' ? { body: '{}' } : {}),
      });
      const denied = (role === 'workspace_viewer' || (role === 'workspace_operator' && !path.endsWith('/invocations')))
        && writes.some(([m, p]) => m === method && p === path);
      assert.equal(response.status, denied ? 403 : 418, `${method} ${path}`);
      assert.equal((await response.json()).code, denied ? 'FORBIDDEN' : 'HANDLER_REACHED');
      assert.equal(calls - before, denied ? 0 : 1);
    }
  });
}

test('every registered mutation has an explicit authorization policy', () => {
  for (const [method, , template] of routes) {
    assert.ok(executorRouteAction(method, template), `${method} ${template}`);
  }
  assert.equal(executorRouteAction('POST', '/unclassified'), undefined);
});

for (const role of ['workspace_viewer', null]) {
  test(`all declared writes deny ${role ?? 'membership without workspace role'} before dispatch`, async (t) => {
    let calls = 0;
    const backend = new Proxy({}, { get: () => () => { calls++; throw new Error('Handler reached'); } });
    const server = createControlPlaneServer({
      registry: backend, mongoExecutor: backend, functionsExecutor: backend,
      llmExecutor: backend, flowExecutor: backend, mcpEngine: backend,
      publicFlowHooks: backend,
      jwtVerifier: { verify: async () => ({ tenantId: 'tenant', actorId: 'actor',
        roles: ['tenant_developer', ...(role ? [role] : [])],
        workspaceId: 'workspace', workspaceIds: ['workspace'],
      }) },
      resolveWorkspaceTenant: async () => 'tenant', logger: { error() {} },
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    for (const [method, , template] of routes) {
      const action = executorRouteAction(method, template);
      if (['read', 'delegated'].includes(action)) continue;
      const path = template.replace(/\{([^}]+)\}/g, (_, key) => key === 'workspaceId' ? 'workspace' : 'item');
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method, headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: '{}',
      });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal((await response.json()).code, 'FORBIDDEN', `${method} ${path}`);
    }
    assert.equal(calls, 0);
  });
}
