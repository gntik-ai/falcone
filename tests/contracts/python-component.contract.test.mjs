import { pullAlphaProofComponent, deriveAlphaProofComponent } from '../../scripts/lib/alpha-proof-component.mjs';
import { recordedComponent } from '../support/alpha-proof-oci.mjs';
import { readOwnerWorkloads, readSeededAlphaComponent } from '../support/python-alpha-staging.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID, verify } from 'node:crypto';
import pg from 'pg';
import { deployPythonComponent, fetchPythonComponent, PYTHON_COMPONENT_LIMIT } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { createRevisionRuntimeReader, validateRuntimeProjection } from '../../apps/control-plane/revision-runtime-manifest.mjs';
import { forwardMigration } from '../../apps/control-plane/governance-schema.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';
import { createActiveRevisionBinding } from '../../apps/control-plane/functions-api/revisions/active-binding.mjs';
import { scope, source, clock, env, worker, fixture, memoryObjects, hash, readSigningKey, signingKeys } from '../support/python-component.mjs';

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
    for (const name of ['003-function-backend-selection', '004-function-builds', '005-function-builds-cleanup',
      '006-native-function-settings', '007-function-build-quota-wait', '008-function-preparations']) {
      // 006 also alters the activations table of the Function store.
      if (name.startsWith('006')) {
        await db.query('CREATE TABLE fn_activations (activation_id text)');
        await db.query('CREATE TABLE fn_action_versions (version_id text,resource_id text,tenant_id text,version_number integer,status text)');
      }
      await db.query(readFileSync(`apps/control-plane/migrations/${name}.sql`, 'utf8'));
    }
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
  const options = { env, clock, objects, readSigningKey };
  const first = await deployPythonComponent(db, scope, input, options);
  assert.equal(objects.entries.size, 4);
  assert.equal([...objects.entries.keys()].filter(key => key.endsWith('.signature.json')).length, 2);
  const firstWrites = objects.writes.length;
  const again = await deployPythonComponent(db, scope, input, options);
  assert.deepEqual(again, first);
  assert.equal(objects.writes.length, firstWrites);
  const signatureKey = [...objects.entries.keys()].find(key => key.endsWith('.signature.json'));
  const signedBytes = Buffer.from(objects.entries.get(signatureKey));
  const signed = JSON.parse(signedBytes);
  assert.equal(signed.key_id, env.FUNCTIONS_NATIVE_SIGNING_KEY_ID);
  assert.equal(signed.signature.length, 64);
  assert.ok(signed.signature.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255));
  assert.deepEqual(Object.keys(signed.provenance), ['version', 'revision', 'artifact_digest', 'source_digest', 'builder']);
  assert.deepEqual(signed.provenance, { version: 1, revision: first.revision.revision_id,
    artifact_digest: input.artifactDigest, source_digest: input.sourceDigest, builder: env.FUNCTIONS_NATIVE_SIGNING_BUILDER });
  const verifies = provenance => verify(null, Buffer.concat([Buffer.from('falcone.function-artifact.v1\0'),
    Buffer.from(JSON.stringify(provenance))]), signingKeys.publicKey, Buffer.from(signed.signature));
  assert.ok(verifies(signed.provenance));
  for (const field of ['revision', 'artifact_digest', 'source_digest', 'builder']) {
    assert.equal(verifies({ ...signed.provenance, [field]: field.endsWith('digest') ? hash('other') : 'other' }), false);
  }
  await deployPythonComponent(db, scope, input, options);
  assert.deepEqual(objects.entries.get(signatureKey), signedBytes);
  assert.deepEqual(await fetchPythonComponent(db, worker, scope, `${input.artifactDigest}.signature.json`, options), signedBytes);
  // Simulate #2167 storage: the revision exists with only the old artifact object.
  const componentKey = signatureKey.replace(/\.signature.json$/, '.wasm');
  const legacyKey = componentKey.slice(0, componentKey.lastIndexOf('/'));
  objects.entries.set(legacyKey, objects.entries.get(componentKey));
  objects.entries.delete(componentKey);
  objects.entries.delete(signatureKey);
  await deployPythonComponent(db, scope, input, options);
  assert.deepEqual(objects.entries.get(signatureKey), signedBytes);
  assert.ok(objects.entries.has(componentKey));
  const privateBytes = (await readSigningKey()).toString();
  assert.equal(JSON.stringify(first).includes(privateBytes), false);
  assert.equal(JSON.stringify((await db.query('SELECT record FROM function_revisions')).rows).includes(privateBytes), false);
  assert.equal((await db.query('SELECT count(*) FROM function_revisions')).rows[0].count, '1');
  const stored = await createRevisionRuntimeReader(db)(scope, first.revision.revision_id);
  validateRuntimeProjection(stored.projection);
  assert.equal(stored.projection.language_profile.name, 'python');
  assert.equal(stored.projection.grants.length, 4);
  const record = (await db.query('SELECT record FROM function_revisions')).rows[0].record;
  assert.equal(record.code_digest, hash(source));
  assert.equal(record.artifact_digest, input.artifactDigest);
  const evidence = [...objects.entries.values()].map(bytes => { try { return JSON.parse(bytes); } catch { return null; } }).find(value => value?.allowance);
  assert.equal(evidence.allowance.sourceCommit, readPythonOwnerImport().provenance.commit);
  assert.equal(evidence.build.compilerImage, readPythonOwnerImport().allowance.compiler.image);
  assert.equal(evidence.productionQualified, false);
  assert.equal(evidence.build.cpython, '3.14.0');
  assert.deepEqual(await fetchPythonComponent(db, worker, scope, input.artifactDigest, options), Buffer.from(input.componentBase64, 'base64'));
  for (const field of ['tenant_id', 'workspace_id', 'function_id']) {
    const foreign = { ...scope, [field]: 'other' };
    const identity = { ...worker, tenantId: foreign.tenant_id, workspaceId: foreign.workspace_id };
    for (const requested of [input.artifactDigest, `${input.artifactDigest}.signature.json`]) {
      await assert.rejects(fetchPythonComponent(db, identity, foreign, requested, options), { code: 'ARTIFACT_NOT_FOUND' });
    }
  }
  const artifactKey = [...objects.entries.keys()].find(key => key.endsWith(`${input.artifactDigest.slice(7)}.wasm`));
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
  const activeSignature = JSON.parse(await fetchPythonComponent(db, worker, scope, `${input.artifactDigest}.signature.json`, options));
  assert.equal(activeSignature.provenance.revision, newSource.revision.revision_id);
  assert.equal(activeSignature.provenance.source_digest, updated.sourceDigest);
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
  const snapshot = await deployPythonComponent(db, scope, input, { env, clock, objects, readSigningKey });
  assert.equal(snapshot.projection.artifact_digest, owner.allowance.compiler.componentDigest);
  assert.deepEqual(await fetchPythonComponent(db, worker, scope, input.artifactDigest, { env, clock, objects, readSigningKey }), bytes);
}));


test('Functions deploy uses the alpha producer and binary worker route without Knative changes', { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(async db => {
  const objects = memoryObjects();
  const ctx = { pool: db, env, pythonAlphaClock: clock, pythonComponentObjects: objects, pythonSigningKeyReader: readSigningKey,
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
  await FN_HANDLERS.fnPythonComponent({ ...ctx, identity: worker,
    params: { actionId: scope.function_id, digest: `${fixture().artifactDigest}.signature.json` } }, {
    writeHead(value, headers) { status = value; assert.equal(headers['content-type'], 'application/json'); },
    end(bytes) { response = bytes; },
  });
  assert.equal(status, 200);
  assert.equal(JSON.parse(response).provenance.revision, result.body.revision.revision_id);
  const beforeFailure = new Map(objects.entries);
  const keyBytes = (await readSigningKey()).toString();
  const invalid = await FN_HANDLERS.fnDeploy({ ...ctx, pythonSigningKeyReader: async () => { throw new Error(keyBytes); } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.code, 'SIGNING_KEY_INVALID');
  assert.match(invalid.body.message, /FUNCTIONS_NATIVE_SIGNING_KEY_PATH/);
  for (const line of keyBytes.trim().split('\n')) assert.equal(JSON.stringify(invalid).includes(line), false);
  assert.deepEqual(objects.entries, beforeFailure);
  assert.equal((await db.query('SELECT count(*) FROM function_revisions')).rows[0].count, '1');
  // With the flag off this body follows the previous source-deploy validation.
  const off = await FN_HANDLERS.fnDeploy({ ...ctx, env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' } });
  assert.equal(off.statusCode, 400);
  assert.equal(off.body.message, 'source.inlineCode is required');
  assert.deepEqual(await createActiveRevisionBinding(db).read(scope), active);
}));


test('seed OCI payload deploys once with a stable revision and signature', { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(async db => {
  const pulled = await pullAlphaProofComponent(recordedComponent().digest, recordedComponent().request);
  const payload = deriveAlphaProofComponent(pulled.record, pulled.bytes, pulled);
  const [workload] = await readOwnerWorkloads();
  await db.query('UPDATE fn_actions SET source_code=$1', [workload.source]);
  const objects = memoryObjects();
  const options = { env, clock, objects, readSigningKey };
  const first = await deployPythonComponent(db, scope, payload, options);
  const writes = [...objects.writes];
  const entries = [...objects.entries].map(([key, value]) => [key, Buffer.from(value)]);
  const second = await deployPythonComponent(db, scope, payload, options);
  assert.deepEqual(second, first);
  assert.deepEqual(objects.writes, writes);
  assert.deepEqual([...objects.entries], entries);
  assert.deepEqual(first.manifest.budgets, payload.manifest.budgets);
  const reused = await readSeededAlphaComponent(db, scope, payload.sourceDigest, payload.artifactDigest);
  assert.equal(reused.revisionId, first.revision.revision_id);
  assert.deepEqual(await readSeededAlphaComponent(db, scope, payload.sourceDigest), reused);
  await assert.rejects(readSeededAlphaComponent(db, scope, hash('stale'), payload.artifactDigest), /ACTIVE_REVISION_SOURCE_MISMATCH/);
  await assert.rejects(readSeededAlphaComponent(db, scope, payload.sourceDigest, hash('other')), /ACTIVE_REVISION_ARTIFACT_MISMATCH/);
  assert.deepEqual(objects.writes, writes);
}));

test('native Python registration supports a following prebuilt PATCH without Knative', { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(async db => {
  await db.query('DELETE FROM fn_actions');
  let row;
  const ctx = {
    pool: db, params: {}, body: { workspaceId: scope.workspace_id, actionName: 'json-transform',
      source: { inlineCode: source }, execution: { runtime: 'python:3.12', entrypoint: 'handle' } },
    identity: { sub: 'developer', tenantId: scope.tenant_id, workspaceId: scope.workspace_id,
      workspaceIds: [scope.workspace_id], roles: ['workspace_owner'] },
    env: { ...env }, pythonAlphaClock: clock, pythonComponentObjects: memoryObjects(),
    pythonSigningKeyReader: readSigningKey, functionSecretLockHeld: true,
    knativeRuntime: { functionsEnabled: true, status() { assert.fail('Knative status read'); },
      canServeWorkloads() { assert.fail('Knative availability read'); } },
    deployKnativeService() { assert.fail('Knative deploy called'); },
    store: {
      getWorkspace: async () => ({ id: scope.workspace_id, tenant_id: scope.tenant_id }),
      countTenantFunctions: async () => 0,
      getFnAction: async () => row,
      upsertFnAction: async (_db, input) => {
        row = { tenant_id: input.tenantId, workspace_id: input.workspaceId, resource_id: input.resourceId,
          action_name: input.actionName, runtime: input.runtime, entrypoint: input.entrypoint,
          source_code: input.sourceCode, ksvc_name: input.ksvcName };
        await db.query('INSERT INTO fn_actions VALUES ($1,$2,$3,$4,$5,$6)',
          [row.tenant_id, row.workspace_id, row.resource_id, row.source_code, row.runtime, row.entrypoint]);
        return row;
      },
    },
  };
  assert.equal((await FN_HANDLERS.fnDeploy(ctx)).statusCode, 202);
  assert.equal(row.ksvc_name, null);
  ctx.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = row.resource_id;
  ctx.params.actionId = row.resource_id;
  ctx.body = { actionName: 'json-transform', prebuiltComponent: fixture() };
  const deployed = await FN_HANDLERS.fnDeploy(ctx);
  assert.equal(deployed.statusCode, 200, JSON.stringify(deployed.body));
  assert.equal(deployed.body.revision.function_id, row.resource_id);
}));

// Exercise both real pinned compiler records through storage, activation and the call projection.
for (const name of ['python', 'javascript', 'typescript', 'go', 'java', 'dotnet']) {
  test(`${name} accepts current and previous compiler records and preserves previous catalog identity`, { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(async db => {
    const { languageForBuild } = await import('../../apps/control-plane/function-builds/languages.mjs');
    const { javascriptFixture } = await import('../support/javascript-component.mjs');
    const { goFixture } = await import('../support/go-component.mjs');
    const { managedFixture } = await import('../support/managed-component.mjs');
    const language = languageForBuild(name);
    const make = () => name === 'python' ? fixture() : ['javascript', 'typescript'].includes(name)
      ? javascriptFixture(name) : name === 'go' ? goFixture() : managedFixture(name);
    const entrypoint = name === 'python' ? 'handle' : make().build.wrapper.originalEntryPoint;
    await db.query('UPDATE fn_actions SET runtime=$1,entrypoint=$2', [language.runtimeIds[0], entrypoint]);
    const options = { env: { ...env, FUNCTIONS_SOURCE_BUILD: 'beta' }, clock, objects: memoryObjects(), readSigningKey, allowSourceBuild: true, expectedLanguage: name };
    const revisions = [];
    for (const allowance of [language.previousAllowance, language.allowance]) {
      const payload = make();
      if (name === 'python') payload.build.compilerImage = allowance.compiler.image;
      else payload.build.compiler = structuredClone(allowance.compiler);
      payload.manifest.budgets.maxHostCalls = language.componentPolicy.maxHostCalls;
      const snapshot = await deployPythonComponent(db, scope, payload, options);
      revisions.push(snapshot.revision.revision_id);
      assert.equal(snapshot.projection.base.digest, allowance.compiler.digest ?? allowance.compiler.image.split('@')[1]);
      const bad = structuredClone(payload);
      if (name === 'python') bad.build.compilerImage += 'x';
      else bad.build.compiler.recipeDigest += 'x';
      await assert.rejects(deployPythonComponent(db, scope, bad, options), { code: 'COMPILER_DIGEST_MISMATCH' });
    }
    const binding = createActiveRevisionBinding(db);
    await binding.record(scope, revisions[0], { expected_generation: (await binding.read(scope)).generation });
    assert.equal((await binding.read(scope)).revision_id, revisions[0]);
    const previous = await createRevisionRuntimeReader(db)(scope, revisions[0]);
    assert.equal(previous.projection.base.digest, language.previousAllowance.compiler.digest ?? language.previousAllowance.compiler.image.split('@')[1]);
    assert.deepEqual(await fetchPythonComponent(db, worker, scope, previous.projection.artifact_digest, options), Buffer.from(make().componentBase64, 'base64'));
    if (!language.allowance.sourceImports) return;
    const http = make();
    http.manifest.imports = [...language.allowance.sourceImports, ...language.allowance.httpHelperImports];
    http.manifest.grants = [];
    http.manifest.budgets.maxHostCalls = 221;
    const accepted = await deployPythonComponent(db, scope, http, options);
    assert.equal(accepted.projection.budgets.max_host_calls, 221);
    assert.deepEqual(accepted.projection.grants, []);
    const plain = make();
    plain.manifest.budgets.maxHostCalls = 221;
    await assert.rejects(deployPythonComponent(db, scope, plain, options), { code: 'HOST_CALL_BUDGET_EXCEEDED' });
    // The secret helper adds one host call per secret a Function may name, with and without HTTPS.
    for (const [extra, maxHostCalls] of [[[], 217], [language.allowance.httpHelperImports, 237]]) {
      const secrets = make();
      secrets.manifest.imports = [...language.allowance.sourceImports, ...extra, ...language.allowance.secretsHelperImports];
      secrets.manifest.grants = [];
      secrets.manifest.budgets.maxHostCalls = maxHostCalls;
      assert.equal((await deployPythonComponent(db, scope, secrets, options)).projection.budgets.max_host_calls, maxHostCalls);
      // Revision 14 has no secret helper.
      const old = structuredClone(secrets);
      if (name === 'python') old.build.compilerImage = language.previousAllowance.compiler.image;
      else old.build.compiler = structuredClone(language.previousAllowance.compiler);
      if (JSON.stringify(language.previousAllowance.compiler) !== JSON.stringify(language.allowance.compiler)) {
        await assert.rejects(deployPythonComponent(db, scope, old, options), { code: 'UNSUPPORTED_IMPORTS' });
      }
    }
    for (const imports of [[], [...http.manifest.imports, http.manifest.imports[0]], [...language.allowance.sourceImports]]) {
      const bad = make();
      bad.manifest.imports = imports;
      await assert.rejects(deployPythonComponent(db, scope, bad, options), { code: 'UNSUPPORTED_IMPORTS' });
    }
  }));
}
