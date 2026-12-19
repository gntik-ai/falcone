import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { deployPythonComponent, fetchPythonComponent, PYTHON_COMPONENT_LIMIT } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { createRevisionRuntimeReader, validateRuntimeProjection } from '../../apps/control-plane/revision-runtime-manifest.mjs';
import { forwardMigration } from '../../apps/control-plane/governance-schema.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';
import { createActiveRevisionBinding } from '../../apps/control-plane/functions-api/revisions/active-binding.mjs';
import { scope, source, clock, env, worker, fixture, memoryObjects, hash } from '../support/python-component.mjs';

async function database(run) {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const schema = `python_component_${randomUUID().replaceAll('-', '')}`;
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema},public`);
    for (const name of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await db.query(forwardMigration(readFileSync(`packages/provisioning-orchestrator/src/migrations/${name}.sql`, 'utf8')));
    }
    await db.query('CREATE TABLE fn_actions (tenant_id text,workspace_id text,resource_id text,source_code text,runtime text,entrypoint text)');
    await db.query('INSERT INTO fn_actions VALUES ($1,$2,$3,$4,$5,$6)', [...Object.values(scope), source, 'python:3.12', 'handle']);
    await db.query('BEGIN');
    await run(db);
    await db.query('ROLLBACK');
  } finally {
    await db.query('ROLLBACK');
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
}

test('Python prebuilt round trip, immutable identity, scoped worker fetch and verified projection', { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(async db => {
  // Synthetic component header tests intake/storage only, never real Python execution.
  const input = fixture();
  const objects = memoryObjects();
  const options = { env, clock, objects };
  const first = await deployPythonComponent(db, scope, input, options);
  const again = await deployPythonComponent(db, scope, input, options);
  assert.deepEqual(again, first);
  assert.equal((await db.query('SELECT count(*) FROM function_revisions')).rows[0].count, '1');
  const stored = await createRevisionRuntimeReader(db)(scope, first.revision.revision_id);
  validateRuntimeProjection(stored.projection);
  assert.equal(stored.projection.language_profile.name, 'python');
  assert.equal(stored.projection.grants.length, 4);
  const record = (await db.query('SELECT record FROM function_revisions')).rows[0].record;
  assert.equal(record.code_digest, hash(source));
  assert.equal(record.artifact_digest, input.artifactDigest);
  const evidence = [...objects.entries.values()].map(bytes => { try { return JSON.parse(bytes); } catch { return null; } }).find(Boolean);
  assert.equal(evidence.allowance.sourceCommit, readPythonOwnerImport().provenance.commit);
  assert.equal(evidence.build.compilerImage, readPythonOwnerImport().allowance.compiler.image);
  assert.equal(evidence.productionQualified, false);
  assert.equal(evidence.build.cpython, '3.14.0');
  assert.deepEqual(await fetchPythonComponent(db, worker, scope, input.artifactDigest, options), Buffer.from(input.componentBase64, 'base64'));
  for (const field of ['tenant_id', 'workspace_id', 'function_id']) {
    const foreign = { ...scope, [field]: 'other' };
    const identity = { ...worker, tenantId: foreign.tenant_id, workspaceId: foreign.workspace_id };
    await assert.rejects(fetchPythonComponent(db, identity, foreign, input.artifactDigest, options), { code: 'ARTIFACT_NOT_FOUND' });
  }
  const artifactKey = [...objects.entries.keys()].find(key => key.endsWith(input.artifactDigest.replace(':', '-')));
  objects.entries.set(artifactKey, Buffer.from('tampered'));
  await assert.rejects(fetchPythonComponent(db, worker, scope, input.artifactDigest, options), { code: 'COMPONENT_DIGEST_MISMATCH' });
  objects.entries.set(artifactKey, Buffer.from(input.componentBase64, 'base64'));
  const changed = Buffer.concat([Buffer.from(input.componentBase64, 'base64'), Buffer.from('another artifact')]);
  const second = await deployPythonComponent(db, scope, fixture(changed), options);
  assert.notEqual(second.revision.revision_id, first.revision.revision_id);
  const measured = Buffer.alloc(readPythonOwnerImport().allowance.compiler.componentSize);
  Buffer.from(input.componentBase64, 'base64').copy(measured);
  await deployPythonComponent(db, scope, fixture(measured), options);
  assert.ok(measured.length <= PYTHON_COMPONENT_LIMIT);
  await db.query('UPDATE fn_actions SET source_code=$1', [source + '# changed']);
  await assert.rejects(deployPythonComponent(db, scope, input, options), { code: 'STALE_SOURCE_DIGEST' });
  assert.equal((await db.query('SELECT count(*) FROM function_revisions')).rows[0].count, '3');
  const updated = { ...input, sourceDigest: hash(source + '# changed') };
  const newSource = await deployPythonComponent(db, scope, updated, options);
  assert.notEqual(newSource.revision.revision_id, first.revision.revision_id);
  assert.equal((await db.query('SELECT count(*) FROM function_revisions')).rows[0].count, '4');
}));

test('operator-supplied real pinned Python component is accepted by digest', {
  skip: !process.env.PYTHON_ALPHA_COMPONENT_PATH ? 'Operator-supplied Python component absent; no real component verified' : !process.env.DATABASE_URL && 'PostgreSQL unavailable',
}, () => database(async db => {
  const bytes = readFileSync(process.env.PYTHON_ALPHA_COMPONENT_PATH);
  const owner = readPythonOwnerImport();
  assert.equal(hash(bytes), owner.allowance.compiler.componentDigest);
  assert.equal(bytes.length, owner.allowance.compiler.componentSize);
  const input = fixture(bytes);
  // The operator must supply the matching example source; never assume the synthetic source matches.
  assert.ok(process.env.PYTHON_ALPHA_SOURCE_PATH, 'PYTHON_ALPHA_SOURCE_PATH is required');
  const realSource = readFileSync(process.env.PYTHON_ALPHA_SOURCE_PATH);
  input.sourceDigest = hash(realSource);
  await db.query('UPDATE fn_actions SET source_code=$1', [realSource.toString('utf8')]);
  const objects = memoryObjects();
  const snapshot = await deployPythonComponent(db, scope, input, { env, clock, objects });
  assert.equal(snapshot.projection.artifact_digest, owner.allowance.compiler.componentDigest);
  assert.deepEqual(await fetchPythonComponent(db, worker, scope, input.artifactDigest, { env, clock, objects }), bytes);
}));


test('Functions deploy uses the alpha producer and binary worker route without Knative changes', { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(async db => {
  const objects = memoryObjects();
  const ctx = { pool: db, env, pythonAlphaClock: clock, pythonComponentObjects: objects,
    identity: { sub: 'operator', tenantId: scope.tenant_id, workspaceId: scope.workspace_id,
      workspaceIds: [scope.workspace_id], roles: ['workspace_owner'] },
    params: { actionId: scope.function_id }, body: { actionName: 'example', prebuiltComponent: fixture() },
    functionSecretLockHeld: true,
    store: { getWorkspace: async () => ({ id: scope.workspace_id, tenant_id: scope.tenant_id }),
      getFnAction: async () => ({ ...scope, resource_id: scope.function_id, action_name: 'example' }) },
    deployKnativeService() { throw new Error('prebuilt deploy must not call Knative'); } };
  const before = (await db.query('SELECT * FROM fn_actions')).rows;
  const result = await FN_HANDLERS.fnDeploy(ctx);
  assert.equal(result.statusCode, 200, JSON.stringify(result.body));
  assert.equal(result.body.projection.language_profile.name, 'python');
  const active = await createActiveRevisionBinding(db).read(scope);
  assert.deepEqual(active, { revision_id: result.body.revision.revision_id, generation: 1 });
  assert.deepEqual((await db.query('SELECT * FROM fn_actions')).rows, before);
  let status, response;
  await FN_HANDLERS.fnPythonComponent({ ...ctx, identity: worker,
    params: { actionId: scope.function_id, digest: fixture().artifactDigest } }, {
    writeHead(value, headers) { status = value; assert.equal(headers['content-type'], 'application/wasm'); },
    end(bytes) { response = bytes; },
  });
  assert.equal(status, 200);
  assert.equal(hash(response), fixture().artifactDigest);
  // With the flag off this body follows the previous source-deploy validation.
  const off = await FN_HANDLERS.fnDeploy({ ...ctx, env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' } });
  assert.equal(off.statusCode, 400);
  assert.equal(off.body.message, 'source.inlineCode is required');
  assert.deepEqual(await createActiveRevisionBinding(db).read(scope), active);
}));
