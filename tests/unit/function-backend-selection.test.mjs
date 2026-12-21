import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { readFileSync } from 'node:fs';
import { selectionHandler, readSelection } from '../../apps/control-plane/functions-api/backend-selection/index.mjs';
test('alpha selection migration, refusals, isolation and unchanged function snapshots', { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  const schema = `backend_test_${process.pid}_${Date.now()}`;
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE fn_actions (tenant_id text, workspace_id text, resource_id text PRIMARY KEY, public_url text, permissions jsonb, versions jsonb, activations jsonb)`);
    await client.query(`INSERT INTO fn_actions VALUES ('t','w','f','/public/f','["invoke"]','[1,2]','["old"]'), ('other','w','foreign','/foreign','[]','[]','[]')`);
    const migration = readFileSync(new URL('../../apps/control-plane/migrations/003-function-backend-selection.sql', import.meta.url), 'utf8');
    await client.query(migration);
    await client.query(migration);
    // Keep every transaction on the isolated schema's connection.
    const scopedPool = { connect: async () => ({ query: (...args) => client.query(...args), release() {} }) };
    const env = { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'f' };
    const ctx = { pool: scopedPool, env, identity: { trustKind: 'platform', roles: ['platform_operator'], tenantId: 't', workspaceId: 'w', sub: 'operator' }, params: { actionId: 'f' }, req: { method: 'PUT' } };
    const set = body => selectionHandler({ ...ctx, body });
    const snapshot = async () => (await client.query('SELECT * FROM fn_actions ORDER BY resource_id')).rows;
    const publicContext = { ...ctx, identity: { ...ctx.identity, workspaceIds: ['w'], roles: ['workspace_owner'] },
      store: { getFnAction: async () => ({ ...(await snapshot())[0], source_code: 'function main(p) { return p; }', secret_refs: [], version: 1 }),
        latestFnActivation: async () => null, getFnActionVersionSummary: async () => ({ activeVersionId: 'v1', versionCount: 2, rollbackAvailable: true }) },
      knativeRuntime: { functionsEnabled: true, status: () => ({ state: 'ready' }), canServeWorkloads: () => true } };
    const publicRead = () => FN_HANDLERS.fnActionDetail(publicContext);
    const beforePublic = await publicRead();
    const before = await snapshot();
    assert.equal((await selectionHandler({ ...ctx, env: {} })).statusCode, 404);
    assert.equal((await selectionHandler({ ...ctx, identity: { ...ctx.identity, roles: ['platform_auditor'] } })).statusCode, 403);
    assert.equal((await selectionHandler({ ...ctx, params: { actionId: 'foreign' } })).statusCode, 404);
    assert.equal((await selectionHandler({ ...ctx, env: { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '' } })).body.code, 'FUNCTION_NOT_ALLOWLISTED');
    assert.equal((await set({ backend: 'native', generation: 0 })).body.code, 'TARGET_MODE_REQUIRED');
    assert.equal((await set({ backend: 'native', targetMode: 'oci', generation: 0 })).body.code, 'TARGET_MODE_UNSUPPORTED');
    const idsDir = await mkdtemp(join(tmpdir(), 'selection-ids-'));
    try {
      ctx.env = { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '', FUNCTIONS_NATIVE_ALPHA_IDS_FILE: join(idsDir, 'ids.json') };
      assert.equal((await set({ backend: 'native', targetMode: 'wasm', generation: 0 })).body.code, 'FUNCTION_NOT_ALLOWLISTED');
      await writeFile(ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, JSON.stringify({ allowList: ['f'] }));
      assert.equal((await set({ backend: 'native', generation: 0 })).body.code, 'TARGET_MODE_REQUIRED');
      await writeFile(ctx.env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, '{');
      assert.equal((await set({ backend: 'native', targetMode: 'wasm', generation: 0 })).body.code, 'FUNCTION_NOT_ALLOWLISTED');
    } finally { ctx.env = env; await rm(idsDir, { recursive: true, force: true }); }
    const native = await set({ backend: 'native', targetMode: 'wasm', generation: 0, tenantId: 'other', workspaceId: 'other' });
    assert.equal(native.body.generation, 1);
    assert.equal(native.body.actor, 'operator');
    assert.equal((await set({ backend: 'knative', targetMode: 'wasm', generation: 0 })).statusCode, 409);
    const scope = { tenantId: 't', workspaceId: 'w', resourceId: 'f' };
    assert.equal((await readSelection(scopedPool, scope, env)).backend, 'native');
    assert.equal((await readSelection(null, scope, {})).backend, 'knative');
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await publicRead(), beforePublic);
    // With alpha off, even CPU-bound source remains in the external Knative
    // service despite the stored native selection. Reads stay responsive.
    let finishInvocation;
    let invoked = false;
    const pending = FN_HANDLERS.fnInvoke({ ...publicContext, body: {},
      env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' },
      store: { ...publicContext.store,
        getFnAction: async () => ({ ...(await snapshot())[0], ksvc_name: 'test-function', source_code: 'function main() { while (true) {} }' }),
        insertFnActivation: async () => {} },
      waitKsvcReady: async () => true,
      invokeKnative: async () => {
        invoked = true;
        return new Promise(resolve => { finishInvocation = resolve; });
      } });
    try {
      await new Promise(resolve => setImmediate(resolve));
      // Database reads may need more than one event-loop turn.
      const deadline = Date.now() + 5000;
      while (!invoked && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(invoked, true, 'Invocation must reach the external Knative service');
      assert.deepEqual(await publicRead(), beforePublic);
      assert.equal((await selectionHandler({ ...ctx, req: { method: 'GET' } })).body.backend, 'native');
    } finally {
      finishInvocation?.({ status: 'success', statusCode: 200, result: {}, logs: [], durationMs: 1 });
      await pending;
    }
    assert.equal((await selectionHandler({ ...ctx, env: { ...env, FUNCTIONS_INSTALLATION_SCOPE: 'production' }, body: { backend: 'knative', targetMode: 'wasm', generation: 1 } })).body.code, 'INSTALLATION_SCOPE_REJECTED');
    const back = await selectionHandler({ ...ctx, env: { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '' }, body: { backend: 'knative', targetMode: 'wasm', generation: 1 } });
    assert.equal(back.body.generation, 2);
    assert.equal(back.body.backend, 'knative');
    assert.deepEqual(await publicRead(), beforePublic);
    assert.deepEqual(await snapshot(), before);
    const concurrentPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}` });
    try {
      const writes = await Promise.all(['native', 'knative'].map(backend => selectionHandler({ ...ctx, pool: concurrentPool,
        body: { backend, targetMode: 'wasm', generation: 2 } })));
      assert.deepEqual(writes.map(result => result.statusCode).sort(), [200, 409]);
      assert.equal((await readSelection(scopedPool, scope, env)).generation, 3);
    } finally { await concurrentPool.end(); }
    await client.query(readFileSync(new URL('../../apps/control-plane/migrations/003-function-backend-selection.down.sql', import.meta.url), 'utf8'));
    assert.deepEqual(await snapshot(), before);
  } finally {
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    client.release();
    await pool.end();
  }
});
