import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createFlowExecutor, createFlowStore } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';

for (const winner of ['publish', 'delete']) test(`PostgreSQL serializes sub-flow publication against deletion (${winner} first)`, { skip: !process.env.DATABASE_URL }, async () => {
  const schema = `flow_refs_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}`, max: 2 });
  const store = createFlowStore({ pool });
  const executor = createFlowExecutor({ store });
  const identity = { tenantId: 'tenant', workspaceId: 'workspace', actorId: 'operator', roles: ['workspace_admin'] };
  const hash = `sha256:${'a'.repeat(64)}`;
  const task = { id: 'task', type: 'task', taskType: 'http.request', input: { url: 'https://example.com' } };
  const definition = nodes => ({ apiVersion: 'v1.1', name: 'Flow', nodes });
  let entered;
  let release;
  const held = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let pause = false;
  const backend = { execute(params, dispatch) { return dispatch(params, { nativeFlow: true, acceptNativeDefinition: async () => {
    if (pause) { entered(); await gate; }
    return { compiledPlanHash: hash };
  } }); } };
  const execute = (operation, flowId, body) => executor.executeFlows({ operation, flowId, body, identity }, { workflowBackend: backend });
  try {
    await store.ensureSchema();
    await execute('create_definition', 'child', { name: 'Child', definition: definition([task]) });
    await execute('publish_version', 'child');
    await execute('create_definition', 'parent', { name: 'Parent', definition: definition([{ id: 'child-step', type: 'sub-flow', flowId: 'child' }]) });
    if (winner === 'publish') {
      pause = true;
      const publishing = execute('publish_version', 'parent');
      await held;
      const lock = await pool.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [JSON.stringify(['flow-references', identity.tenantId, identity.workspaceId])]);
      assert.equal(lock.rows[0].acquired, false, 'pinning holds the workspace lock');
      for (const flowId of ['child', 'parent']) {
        await assert.rejects(pool.query('SELECT flow_id FROM flow_definitions WHERE flow_id=$1 FOR UPDATE NOWAIT', [flowId]), { code: '55P03' });
      }
      await pool.query(`INSERT INTO flow_trigger_pause_state (tenant_id, workspace_id, flow_id, paused) VALUES ('tenant', 'workspace', 'child', true)`);
      await pool.query(`INSERT INTO flow_trigger_registrations (flow_id, version, trigger_id, trigger_type, tenant_id, workspace_id) VALUES ('child', 1, 'child-event', 'platform-event', 'tenant', 'workspace')`);
      const deleting = assert.rejects(execute('delete_definition', 'child'), { code: 'FLOW_IN_USE' });
      release();
      await publishing;
      await deleting;
      assert.equal((await pool.query("SELECT paused FROM flow_trigger_pause_state WHERE flow_id='child'")).rows[0].paused, true);
      assert.equal((await pool.query("SELECT trigger_id FROM flow_trigger_registrations WHERE flow_id='child'")).rows[0].trigger_id, 'child-event');
      pause = false;
      await execute('publish_version', 'parent');
      assert.deepEqual(await store.publishedFlowUsers({ ...identity, flowId: 'child' }), [{ flowId: 'parent', name: 'Parent', version: 2 }]);
      assert.deepEqual(await store.publishedFlowUsers({ ...identity, workspaceId: 'other', flowId: 'child' }), []);
    } else {
      // Hold deletion's workspace lock until the competing publish has started.
      const deleting = store.withMutationAudit(async tx => {
        await tx.lockReferences(identity);
        entered(); await gate;
        return tx.deleteDefinition({ ...identity, flowId: 'child' });
      }, () => ({ eventId: randomUUID(), eventType: 'test.delete' }));
      await held;
      const publishing = assert.rejects(execute('publish_version', 'parent'), error => error.code === 'NATIVE_DEFINITION_REJECTED' && error.message.includes('child-step'));
      release();
      await deleting;
      await publishing;
      assert.deepEqual(await store.listVersions({ ...identity, flowId: 'parent' }), []);
    }
  } finally {
    release();
    await executor.close();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

for (const postgres of [false, true]) test(`self references do not prevent deletion in the ${postgres ? 'PostgreSQL' : 'memory'} store`, { skip: postgres && !process.env.DATABASE_URL }, async () => {
  const schema = `flow_self_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 }) : null;
  if (admin) await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = postgres ? new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}`, max: 2 }) : null;
  const store = createFlowStore({ pool });
  const executor = createFlowExecutor({ store });
  const identity = { tenantId: 'tenant', workspaceId: 'workspace', actorId: 'operator', roles: ['workspace_admin'] };
  try {
    await store.ensureSchema();
    await store.createDefinition({ ...identity, flowId: 'self', name: 'Self' });
    await store.insertVersion({ ...identity, flowId: 'self', definition: { apiVersion: 'v1.0', nodes: [] } });
    await store.insertVersion({ ...identity, flowId: 'self', definition: { apiVersion: 'v1.0', nodes: [{ id: 'old', type: 'sub-flow', flowId: 'self', flowVersion: '1' }] } });
    assert.deepEqual(await store.publishedFlowUsers({ ...identity, flowId: 'self' }), []);
    await executor.executeFlows({ operation: 'delete_definition', flowId: 'self', identity });
    assert.equal(await store.getDefinition({ ...identity, flowId: 'self' }), null);
  } finally {
    await executor.close();
    if (pool) await pool.end();
    if (admin) { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
  }
});
