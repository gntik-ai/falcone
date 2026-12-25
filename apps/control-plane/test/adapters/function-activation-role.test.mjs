import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import * as store from '../../tenant-store.mjs';
import { FN_HANDLERS } from '../../fn-handlers.mjs';
import { forwardMigration } from '../../governance-schema.mjs';
import { createRevisions } from '../../functions-api/revisions/index.mjs';
import { createActiveRevisionBinding } from '../../functions-api/revisions/active-binding.mjs';
import { workerResult, tokenResponse, identity } from '../../../../tests/support/native-dispatch-fixture.mjs';

const read = path => readFileSync(new URL(path, new URL('../../../../', import.meta.url)), 'utf8');

test('ordinary database owner records and isolates native and Knative activations', {
  skip: !process.env.DATABASE_URL,
}, async t => {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const name = `activation_role_${randomUUID().replaceAll('-', '')}`;
  const password = randomUUID();
  let pool;
  try {
    await admin.query(`CREATE ROLE ${name} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await admin.query(`CREATE DATABASE ${name} OWNER ${name}`);
    const url = new URL(process.env.DATABASE_URL);
    url.username = name;
    url.password = password;
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    const role = (await pool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
    assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
    await store.ensureSchema(pool);
    for (const migration of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await pool.query(forwardMigration(read(`packages/provisioning-orchestrator/src/migrations/${migration}.sql`)));
    }
    const record = JSON.parse(read('docs/contracts/serverless/revision-record/fixtures.v2.json')).valid['wasm-catalog'];
    const action = { tenant_id: record.tenant_id, workspace_id: record.workspace_id, resource_id: record.function_id };
    await pool.query("INSERT INTO workspaces (id,tenant_id,display_name) VALUES ($1,$2,'test'), ('other-workspace',$2,'other'), ('foreign-workspace','foreign-tenant','foreign')", [action.workspace_id, action.tenant_id]);
    await pool.query(`INSERT INTO fn_actions (resource_id,workspace_id,tenant_id,action_name,source_code,ksvc_name)
      VALUES ($1,$2,$3,'test','test','test-service')`, [action.resource_id, action.workspace_id, action.tenant_id]);
    const inputs = { ...record, base: { ...record.base, id: 'standard@1.0.0' } };
    for (const key of ['revision_id', 'tenant_id', 'workspace_id', 'function_id']) delete inputs[key];
    const manifest = { manifestVersion: '1', artifactDigest: record.artifact_digest,
      languageProfile: { name: record.profile, version: '1' }, engineVersion: '1',
      wasiVersion: 'p2', interfaceVersion: '0.2.0',
      imports: [], grants: [], budgets: { fuel: 1000, memoryBytes: 65536, timeoutMs: 1000, maxHostCalls: 10 },
      effectiveConfiguration: {}, provenance: { ref: 'artifact://provenance', digest: record.artifact_digest },
      sbom: { ref: 'artifact://sbom', digest: record.artifact_digest } };
    const scope = { tenant_id: action.tenant_id, workspace_id: action.workspace_id, function_id: action.resource_id };
    const revision = await createRevisions(pool).deploy(scope, inputs, manifest);
    await createActiveRevisionBinding(pool).record(scope, revision.revision_id, { expected_generation: 0 });
    const env = { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
      FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: action.resource_id, NATIVE_WORKER_URL: 'http://worker/execute',
      NATIVE_DISPATCHER_TOKEN_URL: identity.tokenUrl, NATIVE_DISPATCHER_CLIENT_ID: identity.clientId,
      NATIVE_DISPATCHER_SECRET_FILE: identity.clientSecretFile, NATIVE_WORKER_AUDIENCE: identity.audience,
      NATIVE_ADMISSION_AUDIENCE: 'urn:admission', NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim',
      NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler',
      NATIVE_EXECUTION_KEY_ID: 'test-key', NATIVE_EXECUTION_KEY_PATH: '/unused/test-key',
      NATIVE_EXECUTION_POOL_PROFILE: 'test-pool', NATIVE_EXECUTION_MAX_LIFETIME_SECONDS: '60' };
    const { privateKey } = generateKeyPairSync('ed25519');
    const assertReleased = () => assert.equal(pool.idleCount, pool.totalCount, 'no client held while executing a Function');
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assertReleased();
      if (String(url) === identity.tokenUrl) return tokenResponse();
      return Response.json(workerResult(JSON.parse(options.body), { statusCode: 200, body: { answer: 42 } }));
    });
    const ctx = { pool, env, identity: { tenantId: action.tenant_id, roles: ['workspace_owner'], workspaceIds: [action.workspace_id] },
      params: { actionId: action.resource_id }, body: { tenantId: 'foreign-tenant', workspaceId: 'foreign-workspace' },
      nativeExecutionKeySource: { getSigningKey: async () => ({ kid: 'test-key', key: privateKey }) },
      knativeRuntime: { functionsEnabled: true, status: () => ({}), canServeWorkloads: () => true },
      waitKsvcReady: async () => { assertReleased(); return true; },
      invokeKnative: async () => { assertReleased(); return { status: 'success', result: { answer: 42 }, logs: ['test log'], statusCode: 200, durationMs: 1 }; } };
    for (const [index, backend] of ['native', 'knative'].entries()) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", [action.tenant_id, action.workspace_id]);
        await client.query(`INSERT INTO function_backend_selections (tenant_id,workspace_id,resource_id,backend,target_mode,generation,actor)
          VALUES ($1,$2,$3,$4,'wasm',1,'test') ON CONFLICT (tenant_id,workspace_id,resource_id)
          DO UPDATE SET backend=EXCLUDED.backend, generation=function_backend_selections.generation+1`,
        [action.tenant_id, action.workspace_id, action.resource_id, backend]);
        await client.query('COMMIT');
      } finally { client.release(); }
      const invoked = await FN_HANDLERS.fnInvoke(ctx);
      assert.equal(invoked.statusCode, 202, JSON.stringify(invoked.body));
      const activationId = invoked.body.invocationId;
      const request = { ...ctx, params: { ...ctx.params, activationId } };
      const saved = await store.getFnActivation(pool, activationId, action);
      assert.equal(saved.backend, backend);
      if (backend === 'native') {
        assert.equal(saved.call_metadata.revisionId, revision.revision_id);
        assert.equal(saved.call_metadata.outcome, 'success');
        assert.equal((await FN_HANDLERS.fnActivation(request)).body.revisionId, revision.revision_id);
      }
      assert.equal(saved.tenant_id, action.tenant_id);
      assert.equal(saved.workspace_id, action.workspace_id);
      assert.deepEqual(saved.result, { answer: 42 });
      assert.equal((await store.listFnActivations(pool, action.resource_id, 50, action)).length, index + 1);
      assert.equal(await store.countFnActivations(pool, action.resource_id, action), index + 1);
      assert.equal((await store.latestFnActivation(pool, action.resource_id, action)).activation_id, activationId);
      assert.equal((await FN_HANDLERS.fnActivations(request)).body.page.total, index + 1);
      assert.equal((await FN_HANDLERS.fnActionDetail(request)).statusCode, 200);
      assert.deepEqual((await FN_HANDLERS.fnActivationResult(request)).body.result, { answer: 42 });
      assert.deepEqual((await FN_HANDLERS.fnActivationLogs(request)).body.lines, saved.logs);
      for (const handler of ['fnActivation', 'fnActivationResult', 'fnActivationLogs']) {
        assert.equal((await FN_HANDLERS[handler](request)).statusCode, 200);
      }
      for (const foreign of [
        { ...action, tenant_id: 'foreign-tenant', workspace_id: 'foreign-workspace' },
        { ...action, workspace_id: 'other-workspace' },
      ]) {
        assert.deepEqual(await store.listFnActivations(pool, action.resource_id, 50, foreign), []);
        assert.equal(await store.countFnActivations(pool, action.resource_id, foreign), 0);
        assert.equal(await store.latestFnActivation(pool, action.resource_id, foreign), null);
        assert.equal(await store.getFnActivation(pool, activationId, foreign), null);
        const denied = { ...request, identity: { tenantId: foreign.tenant_id, roles: ['workspace_owner'], workspaceIds: [foreign.workspace_id] } };
        for (const handler of ['fnActivations', 'fnActivation', 'fnActivationResult', 'fnActivationLogs', 'fnActivationRerun']) {
          assert.equal((await FN_HANDLERS[handler](denied)).statusCode, 404);
        }
      }
      const unknown = { ...request, params: { ...request.params, activationId: 'unknown' } };
      for (const handler of ['fnActivation', 'fnActivationResult', 'fnActivationLogs', 'fnActivationRerun']) {
        assert.equal((await FN_HANDLERS[handler](unknown)).statusCode, 404);
      }
      assert.equal((await pool.query('SELECT * FROM fn_activations')).rowCount, 0, 'local scope does not leak to the next borrower');
    }
    const latest = await store.latestFnActivation(pool, action.resource_id, action);
    await pool.query(`INSERT INTO fn_actions (resource_id,workspace_id,tenant_id,action_name,source_code)
      VALUES ('adjacent-action',$1,$2,'adjacent','test')`, [action.workspace_id, action.tenant_id]);
    for (const handler of ['fnActivation', 'fnActivationResult', 'fnActivationLogs', 'fnActivationRerun']) {
      assert.equal((await FN_HANDLERS[handler]({ ...ctx, params: { actionId: 'adjacent-action', activationId: latest.activation_id } })).statusCode, 404);
    }
    const rerun = await FN_HANDLERS.fnActivationRerun({ ...ctx, params: { ...ctx.params, activationId: latest.activation_id } });
    assert.equal(rerun.statusCode, 202);
    assert.ok(await store.getFnActivation(pool, rerun.body.rerunInvocationId, action));
    const policy = (await pool.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='fn_activations'::regclass")).rows[0];
    assert.deepEqual(policy, { relrowsecurity: true, relforcerowsecurity: true });
  } finally {
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`DROP ROLE IF EXISTS ${name}`);
    await admin.end();
  }
});
