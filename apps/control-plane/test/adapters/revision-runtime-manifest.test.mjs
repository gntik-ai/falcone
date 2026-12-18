import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import Ajv2020 from 'ajv/dist/2020.js';
import { createRevisions } from '../../functions-api/revisions/index.mjs';
import { createRevisionRuntimeReader } from '../../revision-runtime-manifest.mjs';
import { forwardMigration } from '../../governance-schema.mjs';

const root = new URL('../../../../', import.meta.url);
const read = path => JSON.parse(readFileSync(new URL(path, root)));
const record = read('docs/contracts/serverless/revision-record/fixtures.v2.json').valid['wasm-catalog'];
record.base.id = 'standard@1.0.0';
const inputs = structuredClone(record);
for (const key of ['revision_id', 'tenant_id', 'workspace_id', 'function_id']) delete inputs[key];
const digest = record.artifact_digest;
const manifest = {
  manifestVersion: '1', artifactDigest: digest, languageProfile: { name: record.profile, version: 'declared' },
  engineVersion: record.engine_version, wasiVersion: record.wasi_version, interfaceVersion: '0.2.0',
  imports: [], budgets: { fuel: 1000, memoryBytes: 65536, timeoutMs: 1000, maxHostCalls: 10 }, grants: [],
  effectiveConfiguration: {}, provenance: { ref: record.provenance_ref, digest }, sbom: { ref: record.sbom_ref, digest },
};
async function database(run) {
  const schema = `runtime_test_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema},public`);
    for (const name of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await db.query(forwardMigration(readFileSync(new URL(`packages/provisioning-orchestrator/src/migrations/${name}.sql`, root), 'utf8')));
    }
    // Boot applies governance migrations repeatedly.
    await db.query(forwardMigration(readFileSync(new URL('packages/provisioning-orchestrator/src/migrations/127-revision-runtime-manifest.sql', root), 'utf8')));
    await run(db, createRevisions(db), createRevisionRuntimeReader(db));
  } finally {
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
}
const postgres = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, () => database(fn));

postgres('revision and validated manifest are inserted atomically and invalid manifests create no revision', async (db, api, reader) => {
  const callerManifest = structuredClone(manifest);
  const pending = api.deploy(record, inputs, callerManifest);
  callerManifest.imports.push('caller-mutation');
  const created = await pending;
  const runtime = await reader(record, created.revision_id);
  assert.deepEqual(runtime.manifest, manifest);
  runtime.manifest.imports.push('reader-mutation');
  assert.deepEqual((await reader(record, created.revision_id)).manifest, manifest);
  for (const invalid of [{}, { ...manifest, budgets: { fuel: 0 } }, { ...manifest, unexpected: true }]) {
    await assert.rejects(api.deploy(record, inputs, invalid), { code: 'INVALID_RUNTIME_MANIFEST' });
  }
  await assert.rejects(api.deploy(record, inputs, { ...manifest, artifactDigest: `sha256:${'0'.repeat(64)}` }), { code: 'RUNTIME_DIGEST_MISMATCH' });
  assert.equal((await db.query('SELECT count(*) FROM function_revisions')).rows[0].count, '1');
  // Invalid revision inputs cannot persist a manifest either.
  await assert.rejects(api.deploy(record, { ...inputs, profile: '' }, manifest), { code: 'INVALID_REVISION' });
  assert.equal((await db.query('SELECT count(runtime_manifest) FROM function_revisions')).rows[0].count, '1');
});

postgres('stored manifest cannot be changed or attached later and duplicate revision is refused', async (db, api, reader) => {
  const created = await api.deploy(record, inputs, manifest);
  for (const value of [null, { ...manifest, imports: ['changed'] }, manifest]) {
    await assert.rejects(db.query('UPDATE function_revisions SET runtime_manifest=$1 WHERE revision_id=$2', [value, created.revision_id]), { code: '23514' });
  }
  await assert.rejects(db.query('INSERT INTO function_revisions SELECT * FROM function_revisions'), { code: '23505' });
  assert.deepEqual((await reader(record, created.revision_id)).manifest, manifest);
  const historical = await api.deploy(record, inputs);
  await assert.rejects(db.query('UPDATE function_revisions SET runtime_manifest=$1 WHERE revision_id=$2', [manifest, historical.revision_id]), { code: '23514' });
  assert.deepEqual(await api.get(record, historical.revision_id), historical);
});

for (const [name, scope] of [
  ['unknown revision', record],
  ['another tenant', { ...record, tenant_id: 'another' }],
  ['another function', { ...record, function_id: 'another' }],
  ['another workspace', { ...record, workspace_id: 'another' }],
]) {
  postgres(`reader refuses ${name} without projection`, async (_db, api, reader) => {
    const created = await api.deploy(record, inputs, manifest);
    await assert.rejects(reader(scope, name === 'unknown revision' ? 'unknown' : created.revision_id), { code: 'RUNTIME_REVISION_NOT_FOUND' });
  });
}
postgres('reader refuses missing manifest without defaults', async (_db, api, reader) => {
  const created = await api.deploy(record, inputs);
  await assert.rejects(reader(record, created.revision_id), { code: 'RUNTIME_MANIFEST_MISSING' });
});

for (const [name, runtime_manifest, code] of [
  ['digest mismatch', { ...manifest, artifactDigest: `sha256:${'0'.repeat(64)}` }, 'RUNTIME_DIGEST_MISMATCH'],
  ['invalid stored manifest', { ...manifest, imports: [1] }, 'INVALID_RUNTIME_MANIFEST'],
  ['invalid worker projection', { ...manifest, languageProfile: { name: 'x'.repeat(1025), version: '1' } }, 'INVALID_RUNTIME_PROJECTION'],
]) {
  test(`reader independently refuses ${name} without projection`, async () => {
    const reader = createRevisionRuntimeReader({ async query() { return { rows: [{ record, runtime_manifest }] }; } });
    await assert.rejects(reader(record, record.revision_id), { code });
  });
}

test('reader refuses absent verified scope before storage access', async () => {
  await assert.rejects(createRevisionRuntimeReader({})(null, 'pinned'), { code: 'INVALID_SCOPE' });
});

postgres('same stored revision supplies schema-valid dispatch envelope and worker execute request', async (_db, api, reader) => {
  const created = await api.deploy(record, inputs, manifest);
  const runtime = await reader(record, created.revision_id);
  const fixture = read('docs/contracts/serverless/dispatch-envelope/fixtures/wasm.internal.json');
  const identity = { ...fixture.verified_identity, tenant: record.tenant_id, workspace: record.workspace_id, revision: created.revision_id };
  const execute = { ...fixture.execute, credential: identity, projection: runtime.projection,
    admitted_revision: created.revision_id, workspace: record.workspace_id };
  const envelope = { version: '1', revision: runtime.revision, verified_identity: identity,
    verified_projection: runtime.projection, execute };
  const ajv = new Ajv2020({ strict: false });
  ajv.addFormat('date-time', value => Number.isFinite(Date.parse(value)));
  for (const file of read('docs/contracts/worker-execution-api.manifest.json').files.filter(file => file.schema_id)) ajv.addSchema(read(file.path));
  ajv.addSchema(read('docs/contracts/serverless/revision-record/revision-record.v1.schema.json'));
  const internal = ajv.compile(read('docs/contracts/serverless/dispatch-envelope/dispatch-envelope.v1.schema.json'));
  const upstream = ajv.getSchema('urn:falcone:contracts:worker-execution-api:1:execute');
  assert.equal(internal(envelope), true, JSON.stringify(internal.errors));
  assert.equal(upstream(execute), true, JSON.stringify(upstream.errors));
  assert.equal(envelope.revision.revision_id, execute.admitted_revision);
  assert.equal(envelope.revision.revision_id, execute.projection.revision);
  assert.equal(envelope.revision.runtime_mode, execute.projection.runtime_mode);
  assert.equal(execute.projection.component_digest, created.artifact_digest);
});

postgres('reader resolves a shared revision id within each function', async (db, api, reader) => {
  const created = await api.deploy(record, inputs, manifest);
  const other = { ...created, function_id: 'fn-2', base: { ...created.base, id: 'other@2.0.0' } };
  await db.query(`INSERT INTO function_revisions
    SELECT tenant_id, workspace_id, $1, revision_id, contract_version, contract_uri,
      contract_sha256, producer_commit, identity_digest, $2::jsonb, created_at, runtime_manifest
    FROM function_revisions WHERE revision_id=$3`, [other.function_id, other, created.revision_id]);
  for (const stored of [created, other]) {
    const runtime = await reader(stored, stored.revision_id);
    assert.equal(runtime.revision.function_id, stored.function_id);
    assert.equal(runtime.projection.base.id, stored.base.id.split('@')[0]);
  }
});

postgres('reader preserves the stored BYO base in a schema-valid projection', async (_db, api, reader) => {
  const byo = read('docs/contracts/serverless/revision-record/fixtures.v2.json').valid['oci-byo'];
  const byoInputs = { ...inputs, runtime_mode: 'oci', base: byo.base, function_image_digest: byo.function_image_digest };
  const created = await api.deploy(record, byoInputs, manifest);
  const runtime = await reader(record, created.revision_id);
  assert.deepEqual(runtime.projection.base, byo.base);
  assert.equal(runtime.projection.runtime_mode, 'oci');
});

postgres('reader refuses a stored catalog base that cannot map to the worker contract', async (_db, api, reader) => {
  const created = await api.deploy(record, { ...inputs, base: { ...inputs.base, id: 'standard@1' } }, manifest);
  await assert.rejects(reader(record, created.revision_id), { code: 'INVALID_RUNTIME_PROJECTION' });
});
