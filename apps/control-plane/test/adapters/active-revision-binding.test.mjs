import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createActiveRevisionBinding, ActiveRevisionConflict, ActiveRevisionNotFound } from '../../functions-api/revisions/active-binding.mjs';
import { createRevisionRouteStore } from '../../revision-route-store.mjs';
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
    await run(db, createRevisions(db), createActiveRevisionBinding(db), schema);
  } finally {
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
}
const postgres = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, () => database(fn));

postgres('active binding appends generations and supplies the scoped worker reader', async (db, revisions, binding) => {
  const first = await revisions.deploy(record, inputs, manifest);
  const second = await revisions.deploy(record, inputs, manifest);
  assert.deepEqual(await binding.record(record, first.revision_id, { expected_generation: 0 }), { revision_id: first.revision_id, generation: 1 });
  assert.deepEqual(await binding.read(record), { revision_id: first.revision_id, generation: 1 });
  const store = createRevisionRouteStore(db);
  const history = await store.listRouteGenerations(record);
  assert.deepEqual(await binding.record(record, second.revision_id, { expected_generation: 1 }), { revision_id: second.revision_id, generation: 2 });
  const active = await binding.read(record);
  assert.deepEqual(active, { revision_id: second.revision_id, generation: 2 });
  assert.deepEqual((await store.listRouteGenerations(record)).slice(0, 1), history);
  assert.deepEqual(await revisions.get(record, first.revision_id), first);
  assert.equal((await createRevisionRuntimeReader(db)(record, active.revision_id)).projection.revision, second.revision_id);
  await assert.rejects(binding.record(record, first.revision_id, { expected_generation: 1 }), ActiveRevisionConflict);
});

postgres('caller rollback removes both revision and active binding', async (db, revisions, binding) => {
  await db.query('BEGIN');
  const revision = await revisions.deploy(record, inputs, manifest);
  await binding.record(record, revision.revision_id, { expected_generation: 0 });
  await db.query('ROLLBACK');
  assert.equal(await revisions.get(record, revision.revision_id), null);
  await assert.rejects(binding.read(record), ActiveRevisionNotFound);
  assert.equal((await db.query('SELECT count(*) FROM function_route_generations')).rows[0].count, '0');
});

postgres('concurrent writers with the same expectation append exactly one generation', async (db, revisions, binding, schema) => {
  const first = await revisions.deploy(record, inputs, manifest);
  const second = await revisions.deploy(record, inputs, manifest);
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    await other.query(`SET search_path TO ${schema},public`);
    for (const expected_generation of [0, 1]) {
      const results = await Promise.allSettled([
        binding.record(record, first.revision_id, { expected_generation }),
        createActiveRevisionBinding(other).record(record, second.revision_id, { expected_generation }),
      ]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.ok(results.find(result => result.status === 'rejected').reason instanceof ActiveRevisionConflict);
      assert.equal((await createRevisionRouteStore(db).listRouteGenerations(record)).length, expected_generation + 1);
    }
  } finally { await other.end(); }
});

postgres('binding refuses foreign revisions and isolates all three scope dimensions', async (db, revisions, binding) => {
  const revision = await revisions.deploy(record, inputs, manifest);
  for (const field of ['tenant_id', 'workspace_id', 'function_id']) {
    const foreignScope = { ...record, [field]: 'other' };
    await assert.rejects(binding.record(foreignScope, revision.revision_id, { expected_generation: 0 }), { code: 'INVALID_REVISION' });
    await assert.rejects(binding.read(foreignScope), ActiveRevisionNotFound);
  }
  await assert.rejects(binding.record(record, 'unknown', { expected_generation: 0 }), { code: 'INVALID_REVISION' });
  await assert.rejects(binding.read(record), ActiveRevisionNotFound);
  assert.equal((await db.query('SELECT count(*) FROM function_route_generations')).rows[0].count, '0');
  await binding.record(record, revision.revision_id, { expected_generation: 0 });
  for (const field of ['tenant_id', 'workspace_id', 'function_id']) {
    await assert.rejects(binding.read({ ...record, [field]: 'other' }), ActiveRevisionNotFound);
  }
});
