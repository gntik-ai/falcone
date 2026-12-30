import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleWorkspaceDocs } from '../../packages/workspace-docs-service/src/doc-assembler.mjs';

const ctx = { workspaceId: 'ws1', tenantId: 'tenant1' };
async function generate(record) {
  return assembleWorkspaceDocs(ctx, {
    async query(sql, values) {
      if (sql.includes('FROM workspace_databases')) {
        assert.match(sql, /workspace_id = \$1 AND tenant_id = \$2/);
        assert.deepEqual(values, ['ws1', 'tenant1']);
        return { rows: record ? [record] : [] };
      }
      if (sql.includes('FROM workspace_mongo_databases')) {
        return { rows: [{ database_name: 'actual_mongo' }] };
      }
      return { rows: [] };
    }
  }, {
    async getApiSurface() { return { workspaceId: 'ws1', baseUrl: 'https://gw.example.test' }; },
    async getEffectiveCapabilities() {
      return { capabilities: ['mongo-collection', 'storage-bucket', 'serverless-function', 'realtime-subscription', 'webhooks', 'scheduling'].map(key => ({ key })).concat([{ key: 'postgres-database', endpoint: 'https://gw.example.test/v1/postgres/workspaces/ws1', name: 'workspace data' }]) };
    }
  });
}

test('provisioned workspace snippets use the scoped database record', async () => {
  process.env.WORKSPACE_POSTGRES_PUBLIC_HOST = 'pg.example.test';
  process.env.WORKSPACE_POSTGRES_PUBLIC_PORT = '5543';
  let docs;
  try {
    docs = await generate({ host: 'falcone-postgresql', port: 5432, database_name: 'actual_database', mode: 'dedicated_role' });
  } finally {
    delete process.env.WORKSPACE_POSTGRES_PUBLIC_HOST;
    delete process.env.WORKSPACE_POSTGRES_PUBLIC_PORT;
  }
  assert.equal(docs.authInstructions.consoleRef, 'credentialLocation');
  const service = docs.enabledServices.find(item => item.serviceKey === 'postgres-database');
  const mongo = docs.enabledServices.find(item => item.serviceKey === 'mongo-collection');
  assert.deepEqual(mongo.snippets.map(item => item.id), ['mongo-http']);
  assert.match(mongo.snippets[0].code, /data\/actual_mongo\/collections/);
  assert.equal(service.endpoint, 'https://gw.example.test/v1/postgres/workspaces/ws1');
  assert.equal(service.port, 5543);
  const uris = docs.enabledServices.flatMap(item => item.snippets).flatMap(({ code }) => [...code.matchAll(/(?:postgresql|mongodb):\/\/[^'\"\s]+/g)].map(([code]) => ({ code })));
  assert.ok(uris.length > 0, 'Public PostgreSQL access must include a URI example');
  for (const { code } of uris) {
    const uri = new URL(code);
    assert.equal(uri.hostname, 'pg.example.test');
    assert.equal(uri.port, '5543');
    assert.equal(uri.pathname, '/actual_database');
  }
  const node = service.snippets.find(({ id }) => id === 'postgres-node-pg').code;
  const python = service.snippets.find(({ id }) => id === 'postgres-python-psycopg2').code;
  assert.match(node, /host: 'pg.example.test'/);
  assert.match(node, /port: 5543/);
  assert.match(node, /database: 'actual_database'/);
  assert.match(python, /host='pg.example.test', port=5543, dbname='actual_database'/);
});

for (const record of [null, { host: '', port: 5432, database_name: 'actual_database' }, { host: 'https://gateway', port: 443, database_name: 'actual_database' }, { host: 'falcone-postgresql', port: 5432, database_name: 'actual_database', mode: 'dedicated_role' }, { host: 'pg.example.test', port: 5432, database_name: 'actual_database', mode: 'shared' }]) {
  test(`HTTP fallback without a direct database host: ${record?.host ?? 'missing record'}`, async () => {
    const docs = await generate(record);
    const service = docs.enabledServices.find(item => item.serviceKey === 'postgres-database');
    assert.deepEqual(service.snippets.map(({ id }) => id), ['postgres-http']);
    assert.match(service.snippets[0].code, /https:\/\/gw.example.test\/v1\/postgres\/workspaces\/ws1\/data\//);
    assert.match(service.snippets[0].code, /Authorization: Bearer <ACCESS_TOKEN>/);
    assert.ok(service.snippets[0].code.includes(`/data/${record ? 'actual_database' : '<DATABASE>'}/schemas/<SCHEMA>/tables/<TABLE>/rows`));
  });
}

test('shared databases use HTTP even when a public endpoint is configured', async () => {
  process.env.WORKSPACE_POSTGRES_PUBLIC_HOST = 'pg.example.test';
  process.env.WORKSPACE_POSTGRES_PUBLIC_PORT = '5543';
  try {
    const docs = await generate({ host: 'falcone-postgresql', port: 5432, database_name: 'platform', mode: 'shared' });
    const service = docs.enabledServices.find(item => item.serviceKey === 'postgres-database');
    assert.deepEqual(service.snippets.map(item => item.id), ['postgres-http']);
  } finally {
    delete process.env.WORKSPACE_POSTGRES_PUBLIC_HOST;
    delete process.env.WORKSPACE_POSTGRES_PUBLIC_PORT;
  }
});
