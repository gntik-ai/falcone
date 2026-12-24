import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createFlowStore } from '../../../apps/control-plane-executor/src/runtime/flow-executor.mjs';

test('Postgres flow get and list report the latest scoped publication independently of draft edits', async () => {
  const client = new pg.Client();
  await client.connect();
  const schema = `published_version_${process.pid}`;
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    const store = createFlowStore({ pool: { query: (...args) => client.query(...args) } });
    // Only the two tables used by definition reads are needed for this isolated store test.
    await client.query(`CREATE TABLE flow_definitions (tenant_id text, workspace_id text, flow_id text,
      name text, status text DEFAULT 'draft', definition_json jsonb, created_at timestamptz DEFAULT now())`);
    await client.query(`CREATE TABLE flow_versions (tenant_id text, workspace_id text, flow_id text, version integer)`);
    await client.query(`INSERT INTO flow_definitions (tenant_id, workspace_id, flow_id, name) VALUES
      ('tenant', 'workspace', 'published', 'Edited draft'), ('tenant', 'workspace', 'unpublished', 'Draft')`);
    await client.query(`INSERT INTO flow_versions VALUES
      ('tenant', 'workspace', 'published', 1), ('tenant', 'workspace', 'published', 2),
      ('foreign', 'workspace', 'published', 99), ('tenant', 'foreign', 'published', 98)`);
    const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
    assert.equal((await store.getDefinition({ ...scope, flowId: 'published' })).publishedVersion, 2);
    assert.equal((await store.getDefinition({ ...scope, flowId: 'unpublished' })).publishedVersion, null);
    const list = await store.listDefinitions(scope);
    assert.equal(list.find(flow => flow.flowId === 'published').publishedVersion, 2);
    assert.equal(list.find(flow => flow.flowId === 'published').status, 'draft');
    assert.equal(list.find(flow => flow.flowId === 'unpublished').publishedVersion, null);
  } finally {
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    await client.end();
  }
});
