import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import * as store from '../../tenant-store.mjs';
import { FN_HANDLERS } from '../../fn-handlers.mjs';
import { createRuntimeCleanupRepository } from '../../runtime-cleanup-repository.mjs';
import { createProductionRuntimeAdapter, createRuntimeTeardownCoordinator } from '../../runtime-teardown-coordinator.mjs';

const knativeRuntime = {
  functionsEnabled: true,
  status: () => ({ mode: 'managed', state: 'degraded', reason: 'CONTROL_PLANE_NOT_READY' }),
  canServeWorkloads: () => false,
};

async function database(run) {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const name = `native_delete_${randomUUID().replaceAll('-', '')}`;
  let pool;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    await store.ensureSchema(pool);
    await pool.query("INSERT INTO tenants (id,tenant_id,display_name) VALUES ('ta','ta','test'),('tb','tb','other')");
    await pool.query("INSERT INTO workspaces (id,tenant_id,display_name) VALUES ('wa','ta','test'),('wa2','ta','other'),('wb','tb','other')");
    await pool.query(`INSERT INTO fn_actions (resource_id,workspace_id,tenant_id,action_name,source_code)
      VALUES ('fa','wa','ta','hello','test')`);
    await pool.query(`INSERT INTO fn_action_versions (version_id,resource_id,workspace_id,tenant_id,action_name,version_number,source_code)
      VALUES ('version','fa','wa','ta','hello',1,'test')`);
    await pool.query(`INSERT INTO fn_activations (activation_id,tenant_id,workspace_id,resource_id,status,payload)
      VALUES ('activation','ta','wa','fa','accepted','{}')`);
    await run(pool);
  } finally {
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.end();
  }
}

const defer = pool => createRuntimeCleanupRepository(pool).deferFunctionDeletion({
  tenantId: 'ta', workspaceId: 'wa', resourceId: 'fa', runtimeResourceName: null, correlationId: 'test',
});
const remove = (pool, tenantId = 'ta', workspaceId = 'wa') => FN_HANDLERS.fnDelete({
  pool, params: { actionId: 'fa' }, functionSecretLockHeld: true, knativeRuntime,
  identity: { sub: 'developer', tenantId, workspaceId, workspaceIds: [workspaceId], actorType: 'tenant_member', roles: ['workspace_owner'], scopes: [] },
  deleteKnativeService: async () => assert.fail('native deletion must not contact Knative'),
});
async function counts(pool) {
  const result = {};
  for (const table of ['fn_actions', 'fn_action_versions', 'fn_activations']) {
    result[table] = (await pool.query(`SELECT * FROM ${table}`)).rowCount;
  }
  return result;
}

for (const pending of [false, true]) {
  test(`native deletion is atomic with Knative closed, pending=${pending}`, { skip: !process.env.DATABASE_URL }, async () => database(async pool => {
    if (pending) await defer(pool);
    for (const [id, status, cleanup] of [['queued', 'queued', false], ['building', 'building', false], ['done', 'succeeded', false], ['cleanup', 'succeeded', true]]) {
      await pool.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,source_digest,entrypoint,status,cleanup_pending,environment)
        VALUES ($1,'ta','wa','fa','digest','main',$2,$3,'{"SETTING":"value"}')`, [id, status, cleanup]);
    }
    await pool.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,source_digest,entrypoint,status)
      VALUES ('other','ta','wa2','fa','digest','main','queued')`);
    const result = await remove(pool);
    assert.equal(result.statusCode, 202);
    assert.equal(result.body.status, 'accepted');
    assert.deepEqual(await counts(pool), { fn_actions: 0, fn_action_versions: 0, fn_activations: 0 });
    const obligations = (await pool.query('SELECT status FROM runtime_cleanup_obligations')).rows;
    assert.deepEqual(obligations, pending ? [{ status: 'completed' }] : []);
    const builds = (await pool.query(`SELECT build_id,status,cleanup_pending,upload_token_hash,environment FROM function_builds WHERE workspace_id='wa' ORDER BY build_id`)).rows;
    assert.deepEqual(builds, [
      { build_id: 'building', status: 'failed', cleanup_pending: true, upload_token_hash: null, environment: {} },
      { build_id: 'cleanup', status: 'succeeded', cleanup_pending: true, upload_token_hash: null, environment: {} },
      { build_id: 'queued', status: 'failed', cleanup_pending: false, upload_token_hash: null, environment: {} },
    ]);
    assert.equal((await pool.query("SELECT status FROM function_builds WHERE build_id='other'")).rows[0].status, 'queued');
    const deployed = await FN_HANDLERS.fnDeploy({
      pool, params: {}, functionSecretLockHeld: true, knativeRuntime,
      env: { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production' },
      identity: { sub: 'developer', tenantId: 'ta', workspaceId: 'wa', workspaceIds: ['wa'], actorType: 'tenant_member', roles: ['workspace_owner'], scopes: [] },
      body: { workspaceId: 'wa', actionName: 'hello', source: { inlineCode: 'def handle(params): return params' },
        execution: { runtime: 'python:3.12', entrypoint: 'handle' } },
      deployKnativeService: async () => assert.fail('native deployment must not contact Knative'),
    });
    assert.equal(deployed.statusCode, 202, JSON.stringify(deployed.body));
    assert.equal((await store.listFnActions(pool, 'wa', 'ta'))[0].resource_id, deployed.body.resourceId);
  }));
}

test('native deletion rejects foreign scopes and rolls back if obligation completion fails', { skip: !process.env.DATABASE_URL }, async () => database(async pool => {
  await defer(pool);
  for (const [tenant, workspace] of [['tb', 'wb'], ['ta', 'wa2']]) {
    assert.ok([403, 404].includes((await remove(pool, tenant, workspace)).statusCode));
    assert.deepEqual(await counts(pool), { fn_actions: 1, fn_action_versions: 1, fn_activations: 1 });
    assert.equal((await pool.query('SELECT status FROM runtime_cleanup_obligations')).rows[0].status, 'pending');
  }
  await pool.query(`INSERT INTO function_builds (build_id,tenant_id,workspace_id,function_id,source_digest,entrypoint,status,environment)
    VALUES ('rollback-build','ta','wa','fa','digest','main','building','{"SETTING":"value"}')`);
  await pool.query(`CREATE FUNCTION reject_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'completion failed'; END $$`);
  await pool.query(`CREATE TRIGGER reject_completion BEFORE UPDATE ON runtime_cleanup_obligations
    FOR EACH ROW EXECUTE FUNCTION reject_completion()`);
  await assert.rejects(remove(pool), /completion failed/);
  assert.deepEqual(await counts(pool), { fn_actions: 1, fn_action_versions: 1, fn_activations: 1 });
  assert.equal((await pool.query('SELECT status FROM runtime_cleanup_obligations')).rows[0].status, 'pending');
  assert.equal((await store.getFnAction(pool, 'fa', 'ta')).lifecycle_status, 'deletion_pending');
  assert.deepEqual((await pool.query('SELECT status,cleanup_pending,environment FROM function_builds')).rows,
    [{ status: 'building', cleanup_pending: false, environment: { SETTING: 'value' } }]);
}));

for (const parent of ['Workspace', 'Tenant']) {
  for (const kind of ['native', 'service-obligation', 'service-action', 'mcp']) {
    test(`${parent} teardown with Knative closed handles ${kind} obligations`, { skip: !process.env.DATABASE_URL }, async () => database(async pool => {
      await defer(pool);
      if (kind === 'service-obligation') await pool.query("UPDATE runtime_cleanup_obligations SET runtime_resource_name='service'");
      if (kind === 'service-action') await pool.query("UPDATE fn_actions SET ksvc_name='service'");
      if (kind === 'mcp') await pool.query("UPDATE runtime_cleanup_obligations SET resource_type='mcp'");
      const coordinator = createRuntimeTeardownCoordinator({ store, runtime: createProductionRuntimeAdapter({ knativeRuntime }) });
      const result = await coordinator[`purge${parent}`](pool, parent === 'Workspace' ? 'wa' : 'ta', 'test');
      assert.equal(result.pending, kind !== 'native');
      if (kind !== 'native') {
        assert.equal(result.statusCode, 202);
        assert.equal((await pool.query('SELECT status FROM runtime_cleanup_obligations')).rows[0].status, 'pending');
        return;
      }
      await store[`purge${parent}`](pool, parent === 'Workspace' ? 'wa' : 'ta');
      assert.deepEqual(await counts(pool), { fn_actions: 0, fn_action_versions: 0, fn_activations: 0 });
      assert.deepEqual((await pool.query('SELECT status FROM runtime_cleanup_obligations')).rows,
        parent === 'Workspace' ? [{ status: 'completed' }] : []);
    }));
  }
}
