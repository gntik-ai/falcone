import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { createRevisionRouteStore, REVISION_STORAGE_PIN, revisionIdentity } from '../../revision-route-store.mjs';
import { forwardMigration, GOVERNANCE_MIGRATIONS } from '../../governance-schema.mjs';
import { revisionIdentity as referenceIdentity } from '../../../../docs/contracts/serverless/pool-desired-state/reference.mjs';

const root = new URL('../../../../', import.meta.url);
const path = 'packages/provisioning-orchestrator/src/migrations/126-revision-route-storage.sql';
const sql = readFileSync(new URL(path, root), 'utf8');
const fixtures = JSON.parse(readFileSync(new URL('docs/contracts/serverless/revision-record/fixtures.v2.json', root)));
const legacy = JSON.parse(readFileSync(new URL('docs/contracts/serverless/revision-record/fixtures/wasm.json', root)));
const scope = fixtures.valid['wasm-catalog'];
const target = revision_id => ({ revision_id, weight: 100 });

test('storage pins the merged v2 schema and fixtures and is in migration discovery', () => {
  assert.equal(REVISION_STORAGE_PIN.commit, '23b0b5f2cf4495931762fc49c042d7c10df78256');
  for (const [file, hash] of Object.entries(REVISION_STORAGE_PIN.files)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL(file, root))).digest('hex'), hash);
  }
  assert.ok(GOVERNANCE_MIGRATIONS.includes(path));
  for (const version of ['v1', 'v2']) {
    const schema = JSON.parse(readFileSync(new URL(`docs/contracts/serverless/revision-record/revision-record.${version}.schema.json`, root)));
    assert.ok(sql.includes(JSON.stringify(schema)), `SQL must embed the exact ${version} contract`);
  }
  for (const record of Object.values(fixtures.valid)) assert.equal(revisionIdentity(record), referenceIdentity(record));
});

test('all incomplete and malformed v2 fixtures are rejected before database access', async () => {
  const store = createRevisionRouteStore({ query() { assert.fail('invalid record reached storage'); } });
  for (const record of Object.values(fixtures.invalid)) {
    await assert.rejects(store.insertRevision(record), { code: 'INVALID_REVISION' });
  }
});

async function database(run) {
  const schema = `revision_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public`, max: 8 });
    await pool.query(forwardMigration(sql));
    await run(pool, createRevisionRouteStore(pool));
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}
const postgres = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, () => database(fn));

postgres('v2 identity round trips with tenant, workspace and function isolation', async (db, store) => {
  for (const [index, record] of Object.values(fixtures.valid).entries()) {
    const input = { ...record, revision_id: `rev-${index}` };
    const row = await store.insertRevision(input);
    assert.deepEqual(row.record, input);
    assert.equal(row.identity_digest, referenceIdentity(input));
    assert.equal(row.contract_version, 'v2');
    assert.equal(row.contract_sha256, REVISION_STORAGE_PIN.files['docs/contracts/serverless/revision-record/revision-record.v2.schema.json']);
    assert.deepEqual((await store.getRevision(input, input.revision_id)).record, input);
    for (const field of ['tenant_id', 'workspace_id', 'function_id']) {
      const other = { ...input, [field]: 'other' };
      assert.equal(await store.getRevision(other, input.revision_id), null);
      assert.deepEqual((await store.insertRevision(other)).record, other);
    }
  }
  await assert.rejects(store.getRevision({}, 'rev-0'), { code: 'INVALID_SCOPE' });
});

postgres('v1 records survive upgrade, migration rerun and additive rollback unchanged', async (db, store) => {
  await store.preserveV1(legacy);
  const before = await store.getRevision(legacy, legacy.revision_id);
  await db.query(forwardMigration(sql));
  await db.query(sql.split(/^-- down$/m)[1]);
  assert.deepEqual(await store.getRevision(legacy, legacy.revision_id), before);
  assert.deepEqual(before.record, legacy);
  assert.equal(before.identity_digest, null);
  assert.equal(before.contract_version, 'v1');
  assert.equal('artifact_digest' in before.record, false);
  await assert.rejects(store.insertRevision(legacy), { code: 'INVALID_REVISION' });
  await assert.rejects(store.compareAndSetRoute(legacy, {
    expected_generation: 0, targets: [target(legacy.revision_id)], cross_mode_opt_in: false,
  }), { code: 'INVALID_REVISION' });
  await assert.rejects(db.query('UPDATE function_revisions SET record=record'), { code: '23514' });
  await assert.rejects(db.query('DELETE FROM function_revisions'), { code: '23514' });
});

postgres('immutable v2 records and SQL contract checks reject missing fields', async (db, store) => {
  const row = await store.insertRevision(scope);
  await assert.rejects(store.insertRevision({ ...scope, profile: 'changed' }), { code: '23505' });
  await assert.rejects(db.query("UPDATE function_revisions SET identity_digest=repeat('b',64)"), { code: '23514' });
  for (const record of Object.values(fixtures.invalid)) {
    const malformed = { ...record, revision_id: randomUUID() };
    // Missing scope/id fixtures must remain missing to exercise schema checks too.
    if (!('revision_id' in record)) delete malformed.revision_id;
    await assert.rejects(db.query(`INSERT INTO function_revisions
      (tenant_id,workspace_id,function_id,revision_id,contract_version,contract_uri,contract_sha256,producer_commit,identity_digest,record)
      VALUES ($7,$8,$9,$1,'v2',$2,$3,$4,$5,$6)`,
    [malformed.revision_id ?? randomUUID(), row.contract_uri, row.contract_sha256, row.producer_commit, row.identity_digest, malformed,
      malformed.tenant_id ?? 'tenant', malformed.workspace_id ?? 'workspace', malformed.function_id ?? 'function']), { code: '23514' });
  }
});

postgres('concurrent route CAS has exactly one winner, preserves history and rejects stale generations', async (db, store) => {
  await store.insertRevision(scope);
  const change = { expected_generation: 0, targets: [target(scope.revision_id)], cross_mode_opt_in: false };
  for (let generation = 0; generation < 3; generation++) {
    const results = await Promise.all(Array.from({ length: 8 }, () => store.compareAndSetRoute(scope, { ...change, expected_generation: generation })));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(results.find(Boolean).generation, generation + 1);
  }
  assert.equal(await store.compareAndSetRoute(scope, change), null);
  const history = await store.listRouteGenerations(scope);
  assert.equal(history.length, 3);
  assert.deepEqual(history[0].previous_targets, []);
  assert.deepEqual(history[1].previous_targets, change.targets);
  await db.query(forwardMigration(sql));
  await db.query(sql.split(/^-- down$/m)[1]);
  assert.deepEqual(await store.listRouteGenerations(scope), history);
  for (const field of ['tenant_id', 'workspace_id', 'function_id']) {
    assert.equal(await store.getRouteState({ ...scope, [field]: 'other' }), null);
    await assert.rejects(store.compareAndSetRoute({ ...scope, [field]: 'other' }, change), { code: 'INVALID_REVISION' });
  }
  await assert.rejects(db.query('UPDATE function_route_generations SET targets=targets'), { code: '23514' });
  await assert.rejects(db.query('DELETE FROM function_route_generations'), { code: '23514' });
});

postgres('route negatives and explicit cross-mode opt-in cover both target sets and mode transitions', async (db, store) => {
  await store.insertRevision(scope);
  const oci = { ...fixtures.valid['oci-byo'], revision_id: 'oci' };
  await store.insertRevision(oci);
  const change = { expected_generation: 0, targets: [target(scope.revision_id)], cross_mode_opt_in: false };
  for (const input of [
    { ...change, expected_generation: -1 }, { ...change, expected_generation: 0.5 },
    { ...change, expected_generation: Number.MAX_SAFE_INTEGER },
  ]) await assert.rejects(store.compareAndSetRoute(scope, input), { code: 'INVALID_GENERATION' });
  for (const targets of [[{ revision_id: 'x' }], [target('x'), target('x')], [{ revision_id: 'x', weight: 1 }]]) {
    await assert.rejects(store.compareAndSetRoute(scope, { ...change, targets }), { code: 'INVALID_ROUTE' });
  }
  await assert.rejects(store.compareAndSetRoute(scope, { ...change, cross_mode_opt_in: undefined }), { code: 'INVALID_ROUTE' });
  await assert.rejects(store.compareAndSetRoute(scope, { ...change, targets: [target('absent')] }), { code: 'INVALID_REVISION' });
  const mixed = { ...change, targets: [{ revision_id: scope.revision_id, weight: 50 }, { revision_id: 'oci', weight: 50 }] };
  await assert.rejects(store.compareAndSetRoute(scope, mixed), { code: 'CROSS_MODE_OPT_IN_REQUIRED' });
  await store.compareAndSetRoute(scope, change);
  const transition = { ...change, expected_generation: 1, targets: [target('oci')] };
  await assert.rejects(store.compareAndSetRoute(scope, transition), { code: 'CROSS_MODE_OPT_IN_REQUIRED' });
  const result = await store.compareAndSetRoute(scope, { ...transition, cross_mode_opt_in: true });
  assert.deepEqual(result.previous_targets, change.targets);
  assert.deepEqual(result.targets, transition.targets);
  assert.equal(result.cross_mode_opt_in, true);
});

postgres('Functions API deploys persist immutable revisions through the v2 storage contract', async (db, store) => {
  const { createRevisions } = await import('../../functions-api/revisions/index.mjs');
  const api = createRevisions(db);
  const { revision_id, ...input } = fixtures.valid['oci-byo'];
  const first = await api.deploy(scope, input);
  const stored = await store.getRevision(scope, first.revision_id);
  await api.deploy(scope, { ...input, artifact_digest: `sha256:${'b'.repeat(64)}` });
  await assert.rejects(api.update(scope, first.revision_id, { runtime_mode: 'wasm' }), { code: 'IMMUTABLE_REVISION' });
  assert.deepEqual(await store.getRevision(scope, first.revision_id), stored);
  assert.deepEqual(await createRevisions(db).get(scope, first.revision_id), first);
  await store.preserveV1(legacy);
  assert.deepEqual(await api.get(legacy, legacy.revision_id), legacy);
  assert.equal('artifact_digest' in await api.get(legacy, legacy.revision_id), false);
});
