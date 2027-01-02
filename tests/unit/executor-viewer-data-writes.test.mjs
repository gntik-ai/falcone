import test from 'node:test';
import assert from 'node:assert/strict';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';

test('a tenant developer with only workspace_viewer membership cannot insert rows or documents', async (t) => {
  const rows = [];
  const documents = [];
  const client = {
    async query(sql) {
      if (sql.includes('FROM information_schema.columns')) {
        return { rowCount: 1, rows: [{ column_name: 'value', data_type: 'text', udt_name: 'text' }] };
      }
      if (sql.includes('FROM pg_index')) return { rowCount: 1, rows: [{ column_name: 'value' }] };
      if (sql.startsWith('SELECT set_config')) return { rowCount: 1, rows: [] };
      if (/^INSERT INTO/i.test(sql)) {
        rows.push({ value: 'viewer write' });
        return { rowCount: 1, rows: [rows.at(-1)] };
      }
      throw new Error(`Unexpected PostgreSQL query: ${sql}`);
    },
  };
  const server = createControlPlaneServer({
    registry: { withWorkspaceClient: async (_workspaceId, _context, run) => run(client) },
    mongoExecutor: {
      async executeMongoData(params) {
        assert.equal(params.operation, 'insert');
        documents.push(params.payload.document);
        return { item: params.payload.document, affected: 1 };
      },
    },
    jwtVerifier: {
      verify: async () => ({
        tenantId: 'tenant', actorId: 'viewer',
        roles: ['tenant_developer', 'workspace_viewer'], workspaceIds: ['workspace'],
      }),
    },
    resolveWorkspaceTenant: async () => 'tenant',
    logger: { error() {} },
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const outcomes = [];
  for (const [path, body] of [
    ['/v1/postgres/workspaces/workspace/data/db/schemas/public/tables/items/rows', { value: 'viewer write' }],
    ['/v1/mongo/workspaces/workspace/data/db/collections/items/documents', {}],
  ]) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    outcomes.push({ path, status: response.status, code: result.code });
  }
  assert.deepEqual({ outcomes, rows, documents }, {
    outcomes: outcomes.map(({ path }) => ({ path, status: 403, code: 'FORBIDDEN' })),
    rows: [], documents: [],
  }, 'Workspace viewers must receive 403 FORBIDDEN on both data inserts and leave storage unchanged');
});
