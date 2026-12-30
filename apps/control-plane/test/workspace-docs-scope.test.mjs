import test from 'node:test';
import assert from 'node:assert/strict';
import { invokeRoute } from '../route-invoke.mjs';
import { routes } from '../routes.mjs';
import { main } from '../../../packages/workspace-docs-service/actions/workspace-docs.mjs';

async function invoke({ role = 'tenant_admin', actorType = 'user', isServiceAccount = false,
  method = 'GET', owned = true, workspaceId = 'ws-b' } = {}) {
  const route = routes.find(route => route.method === method && route.path.endsWith(
    method === 'GET' ? '/docs' : method === 'POST' ? '/docs/notes' : '/docs/notes/{noteId}'));
  const queries = [];
  const db = { async query(sql, values) {
    queries.push(sql);
    if (sql.includes('FROM workspaces')) {
      assert.deepEqual(values, [workspaceId, 'tenant-t']);
      return { rows: owned ? [{ id: workspaceId }] : [] };
    }
    if (sql.includes('FROM workspace_databases')) {
      assert.deepEqual(values, [workspaceId, 'tenant-t']);
      return { rows: [] };
    }
    if (sql.includes('workspace_doc_notes') || sql.includes('workspace_doc_access_log')) {
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const result = await invokeRoute(route, main, {
    method, path: `/v1/workspaces/${workspaceId}/docs${method === 'GET' ? '' : '/notes'}${['PUT', 'DELETE'].includes(method) ? '/note-1' : ''}`,
    workspaceId, body: { content: 'A note' }
  }, {}, { sub: 'user-1', tenantId: 'tenant-t', workspaceId: 'ws-a',
    roles: [role, 'workspace_admin'], actorType, isServiceAccount }, db);
  return { result, queries };
}

for (const role of ['tenant_admin', 'tenant_owner']) {
  test(`bound ${role} reads another workspace in the same tenant through invokeRoute`, async () => {
    const { result, queries } = await invoke({ role, actorType: role });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.workspaceId, 'ws-b');
    assert.ok(queries[0].includes('FROM workspaces'));
  });
  test(`bound ${role} cannot read a foreign or unknown workspace through invokeRoute`, async () => {
    for (const workspaceId of ['foreign', 'unknown']) {
      const { result, queries } = await invoke({ role, owned: false, workspaceId });
      assert.equal(result.statusCode, 404);
      assert.equal(queries.length, 1);
    }
  });
  for (const method of ['POST', 'PUT', 'DELETE']) {
    test(`bound ${role} with workspace_admin cannot ${method} notes in another workspace`, async () => {
      const { result, queries } = await invoke({ role, method });
      assert.equal(result.statusCode, 403);
      assert.equal(queries.length, 0);
    });
  }
}

for (const identity of [
  { role: 'workspace_admin' },
  { isServiceAccount: true },
  { actorType: 'service_account' },
  { role: 'workspace_service_account' }
]) {
  test(`workspace-bound identity ${JSON.stringify(identity)} cannot read another workspace`, async () => {
    const { result, queries } = await invoke(identity);
    assert.equal(result.statusCode, 403);
    assert.equal(queries.length, 0);
  });
}
