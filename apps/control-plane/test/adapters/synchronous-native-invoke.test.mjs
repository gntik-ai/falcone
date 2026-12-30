import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pinSynchronousInvoke } from '../../synchronous-native-invoke.mjs';
import { createRevisions } from '../../functions-api/revisions/index.mjs';
import { createActiveRevisionBinding } from '../../functions-api/revisions/active-binding.mjs';
import { forwardMigration } from '../../governance-schema.mjs';
import { insertFnActivation } from '../../tenant-store.mjs';

const root = new URL('../../../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

test('synchronous acceptance pins selection and immutable revision in one PostgreSQL snapshot', {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const schema = `sync_pin_${randomUUID().replaceAll('-', '')}`;
  const reader = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const writer = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await reader.connect();
  await writer.connect();
  try {
    await writer.query(`CREATE SCHEMA ${schema}`);
    for (const client of [reader, writer]) await client.query(`SET search_path TO ${schema},public`);
    for (const name of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await writer.query(forwardMigration(read(`packages/provisioning-orchestrator/src/migrations/${name}.sql`)));
    }
    await writer.query('CREATE TABLE fn_actions (tenant_id TEXT, workspace_id TEXT, resource_id TEXT)');
    await writer.query(read('apps/control-plane/migrations/003-function-backend-selection.sql'));
    await writer.query('CREATE TABLE fn_action_versions (resource_id TEXT, tenant_id TEXT, status TEXT, timeout_ms INTEGER, memory_mb INTEGER, plain_settings JSONB)');
    // Recording a native activation also ends the right of its attempt to read secrets.
    await writer.query('CREATE TABLE function_builds (tenant_id TEXT)');
    await writer.query(read('apps/control-plane/migrations/009-function-secrets.sql'));
    const record = JSON.parse(read('docs/contracts/serverless/revision-record/fixtures.v2.json')).valid['wasm-catalog'];
    const scope = { tenant_id: record.tenant_id, workspace_id: record.workspace_id, function_id: record.function_id };
    const inputs = { ...record, base: { ...record.base, id: 'standard@1.0.0' } };
    for (const field of ['revision_id', 'tenant_id', 'workspace_id', 'function_id']) delete inputs[field];
    const digest = record.artifact_digest;
    const manifest = { manifestVersion: '1', artifactDigest: digest,
      languageProfile: { name: record.profile, version: '1' }, engineVersion: '1', wasiVersion: 'p2',
      interfaceVersion: '0.2.0', imports: [], grants: [],
      budgets: { fuel: 1, memoryBytes: 65536, timeoutMs: 1000, maxHostCalls: 1 },
      effectiveConfiguration: {}, provenance: { ref: 'artifact://provenance', digest }, sbom: { ref: 'artifact://sbom', digest } };
    const revisions = createRevisions(writer);
    const original = await revisions.deploy(scope, inputs, manifest);
    const next = await revisions.deploy(scope, inputs, manifest);
    const binding = createActiveRevisionBinding(writer);
    await binding.record(scope, original.revision_id, { expected_generation: 0 });
    await writer.query('INSERT INTO fn_actions VALUES ($1,$2,$3)', Object.values(scope));
    await writer.query(`INSERT INTO function_backend_selections
      (tenant_id, workspace_id, resource_id, backend, target_mode, generation, actor)
      VALUES ($1,$2,$3,'native','wasm',7,'operator')`, Object.values(scope));
    const unboundPool = { connect: async () => ({ release() {}, async query(sql, values) {
      if (sql.includes('function_route_generations')) return { rows: [] };
      return reader.query(sql, values);
    } }) };
    const unboundEnv = { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
      FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: scope.function_id };
    const unbuilt = await pinSynchronousInvoke({ pool: unboundPool, env: unboundEnv }, {
      tenant_id: scope.tenant_id, workspace_id: scope.workspace_id, resource_id: scope.function_id,
    });
    assert.equal(unbuilt.refusal.statusCode, 409);
    assert.equal(unbuilt.refusal.body.message, 'This Function has no built version yet.');
    let changed = false;
    const pool = { connect: async () => ({ release() {}, async query(sql, values) {
      const result = await reader.query(sql, values);
      if (sql.includes('FROM function_backend_selections')) {
        changed = true;
        await binding.record(scope, next.revision_id, { expected_generation: 1 });
        await writer.query("UPDATE function_backend_selections SET backend='knative', generation=8");
      }
      return result;
    } }) };
    const env = { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
      FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: scope.function_id };
    const pinned = await pinSynchronousInvoke({ pool, env }, {
      tenant_id: scope.tenant_id, workspace_id: scope.workspace_id, resource_id: scope.function_id,
    });
    assert.equal(changed, true);
    assert.equal(pinned.backend, 'native');
    assert.equal(pinned.snapshot.selection_generation, 7);
    assert.equal(pinned.snapshot.revision.revision_id, original.revision_id);
    assert.equal(pinned.snapshot.projection.revision, original.revision_id);
    assert.equal(pinned.snapshot.revision.runtime_mode, 'wasm');
    assert.equal((await binding.read(scope)).revision_id, next.revision_id);
    const future = await pinSynchronousInvoke({ pool: { connect: async () => ({
      query: reader.query.bind(reader), release() {},
    }) }, env }, { ...scope, resource_id: scope.function_id });
    assert.deepEqual(future, { backend: 'knative', generation: 8, alphaEnabled: true });

    const oci = await revisions.deploy(scope, { ...inputs, runtime_mode: 'oci', function_image_digest: digest });
    await binding.record(scope, oci.revision_id, { expected_generation: 2, cross_mode_opt_in: true });
    await writer.query("UPDATE function_backend_selections SET backend='native', generation=9");
    const refused = await pinSynchronousInvoke({ pool: { connect: async () => ({
      query: reader.query.bind(reader), release() {},
    }) }, env }, { ...scope, resource_id: scope.function_id });
    assert.equal(refused.refusal.statusCode, 403);
    assert.equal(refused.refusal.body.code, 'GW_OCI_NOT_AUTHORIZED');
    assert.equal(refused.refusal.body.retryable, false);

    await writer.query(`CREATE TABLE fn_activations (
      activation_id TEXT PRIMARY KEY, resource_id TEXT, workspace_id TEXT, status TEXT, status_code INTEGER,
      result JSONB, logs JSONB, duration_ms INTEGER, started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ,
      backend TEXT CHECK (backend IN ('native','knative')))`);
    for (const backend of ['native', 'knative', undefined]) {
      const saved = await insertFnActivation({ connect: async () => ({ query: writer.query.bind(writer), release() {} }) }, { activationId: randomUUID(), resourceId: scope.function_id,
        workspaceId: scope.workspace_id, status: 'success', statusCode: 200, result: { ok: true }, logs: [],
        durationMs: 1, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), backend }, { ...scope, resource_id: scope.function_id });
      assert.equal(saved.backend, backend ?? null);
      assert.deepEqual(saved.result, { ok: true });
    }
  } finally {
    await writer.query(`DROP SCHEMA ${schema} CASCADE`);
    await reader.end();
    await writer.end();
  }
});
